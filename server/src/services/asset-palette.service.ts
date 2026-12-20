import { Injectable, NotFoundException } from '@nestjs/common';
import type { ArgOf } from 'src/repositories/event.repository.js';
import type { JobOf } from 'src/types.js';
import { OnEvent, OnJob } from 'src/decorators.js';
import { AssetDevelopRevisionStatus } from 'src/dtos/asset-develop.dto.js';
import { AssetPaletteDto } from 'src/dtos/asset-palette.dto.js';
import { AuthDto } from 'src/dtos/auth.dto.js';
import { AssetEditsCreateDto } from 'src/dtos/editing.dto.js';
import {
  AssetFileType,
  AssetType,
  Colorspace,
  FrameleafWorker,
  JobName,
  JobStatus,
  Permission,
  QueueName,
} from 'src/enum.js';
import { deferJobAdoption, deferJobFailure } from 'src/queue/context.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AssetPaletteRepository } from 'src/repositories/asset-palette.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { MediaRepository } from 'src/repositories/media.repository.js';
import { requireAccess } from 'src/utils/access.js';
import { executionSignal } from 'src/utils/execution-signal.js';
import { takeInlinePalette } from 'src/utils/inline-media-cache.js';
import { isLockedKeyUnavailable, withPlainCopy } from 'src/utils/locked-read.js';
import { mimeTypes } from 'src/utils/mime-types.js';

type Source = NonNullable<Awaited<ReturnType<AssetPaletteRepository['source']>>>;
const representative = (source: Pick<Source, 'type' | 'originalFileName'>) =>
  source.type === AssetType.Video || source.originalFileName.toLowerCase().endsWith('.gif')
    ? ('frame' as const)
    : ('image' as const);
const RESTORE_BATCH_SIZE = 200;

@Injectable()
export class AssetPaletteService {
  constructor(
    private palettes: AssetPaletteRepository,
    private media: MediaRepository,
    private jobs: JobRepository,
    private access: AccessRepository,
  ) {}

  @OnEvent({ name: 'AppBootstrap', workers: [FrameleafWorker.Microservices] })
  async onBootstrap() {
    await this.jobs.queue({ name: JobName.AssetPaletteQueueAll, data: {} });
  }

  @OnEvent({ name: 'NightlyDatabaseCleanup', workers: [FrameleafWorker.Microservices] })
  async onNightlyCleanup() {
    await this.onBootstrap();
  }

  @OnEvent({ name: 'JobSuccess', workers: [FrameleafWorker.Microservices] })
  async onJobSuccess({ job, response }: ArgOf<'JobSuccess'>) {
    if (response !== JobStatus.Success) return;
    switch (job.name) {
      case JobName.AssetGenerateThumbnails:
      case JobName.AssetEditThumbnailGeneration:
      case JobName.AssetVideoEditGeneration: {
        await this.enqueue(job.data.id);
        break;
      }
      case JobName.AssetDevelopRender: {
        const assetId = await this.palettes.currentDevelopAssetId(job.data.id);
        if (assetId) await this.enqueue(assetId);
        break;
      }
      default: {
        return;
      }
    }
  }

  @OnEvent({ name: 'AssetDevelopCurrentChanged', workers: [FrameleafWorker.Microservices] })
  async onDevelopCurrentChanged({ assetId }: ArgOf<'AssetDevelopCurrentChanged'>) {
    await this.enqueue(assetId);
  }

  @OnEvent({ name: 'AssetMetadataExtracted', workers: [FrameleafWorker.Microservices] })
  async onMetadataExtracted({ assetId }: ArgOf<'AssetMetadataExtracted'>) {
    const source = await this.palettes.source(assetId);
    if (source?.files.some((file) => file.type === AssetFileType.Preview)) await this.enqueue(assetId, source);
  }

  @OnEvent({ name: 'PartnerCopyPreviewsLinked', workers: [FrameleafWorker.Microservices] })
  async onPartnerCopyPreviewsLinked({ sourceAssetId }: ArgOf<'PartnerCopyPreviewsLinked'>) {
    const copyIds = await this.palettes.partnerCopyIdsNeedingPalette(sourceAssetId);
    for (const copyId of copyIds) {
      await this.enqueue(copyId);
    }
  }

  @OnEvent({ name: 'AssetRestoreAll', workers: [FrameleafWorker.Microservices] })
  async onRestore({ assetIds }: ArgOf<'AssetRestoreAll'>) {
    if (assetIds.length === 0) return;
    const unique = [...new Set(assetIds)];
    for (let offset = 0; offset < unique.length; offset += RESTORE_BATCH_SIZE) {
      const batch = unique.slice(offset, offset + RESTORE_BATCH_SIZE);
      const pending = await this.palettes.pendingForEnqueue(batch);
      if (pending.length === 0) continue;
      const published = await this.palettes.publishPendingBatch(
        pending.map((item) => ({
          id: item.id,
          sourceRevision: item.sourceRevision,
          ownerOnly: item.hasDevelop,
          state: this.state(item, 'pending'),
        })),
      );
      if (published.length > 0) {
        await this.jobs.queueAll(
          published.map(({ id, sourceRevision }) => ({
            name: JobName.AssetPaletteExtract,
            data: { id, sourceRevision },
          })),
        );
      }
    }
  }

  async get(auth: AuthDto, id: string): Promise<AssetPaletteDto> {
    await requireAccess(this.access, { auth, permission: Permission.AssetRead, ids: [id] });
    const state = await this.palettes.get(id, auth.sharedLink ? null : auth.user.id);
    if (!state) throw new NotFoundException('Palette unavailable');
    if (state.status === 'pending') await this.enqueue(id);
    return state;
  }

  async retry(auth: AuthDto, id: string): Promise<void> {
    await requireAccess(this.access, { auth, permission: Permission.AssetUpdate, ids: [id] });
    await this.enqueue(id);
  }

  private async enqueue(id: string, preloadedSource?: Source) {
    const source = preloadedSource ?? (await this.palettes.source(id));
    if (!source) return;
    const previous = await this.palettes.get(id, undefined, source);
    // An image whose colors are known is never decoded again for them, Retry and the nightly pass included.
    // Taken before the early return, so a leftover entry is dropped and not kept for a later edit.
    const inline = takeInlinePalette(id, source.isEdited ? source.edits : []);
    if (previous?.status === 'ready' && previous.sourceRevision === source.sourceRevision) return;
    if (inline && !source.develop && source.type !== AssetType.Video) {
      const ready = { ...this.state(source, 'ready'), ...inline };
      if (await this.palettes.publish(id, source.sourceRevision, ready)) {
        return;
      }
    }
    await this.palettes.publish(id, source.sourceRevision, this.state(source, 'pending'));
    await this.jobs.queue({ name: JobName.AssetPaletteExtract, data: { id, sourceRevision: source.sourceRevision } });
  }

  @OnJob({ name: JobName.AssetPaletteQueueAll, queue: QueueName.ThumbnailGeneration })
  async handleBackfill({ afterId }: JobOf<JobName.AssetPaletteQueueAll>): Promise<JobStatus> {
    const page = await this.palettes.page(afterId);
    if (page.length > 0) {
      const pending = await this.palettes.pendingForEnqueue(
        page.map(({ id }) => id),
        { skipTerminal: true },
      );
      if (pending.length > 0) {
        const published = await this.palettes.publishPendingBatch(
          pending.map((item) => ({
            id: item.id,
            sourceRevision: item.sourceRevision,
            ownerOnly: item.hasDevelop,
            state: this.state(item, 'pending'),
          })),
          { skipTerminal: true },
        );
        if (published.length > 0) {
          await this.jobs.queueAll(
            published.map(({ id, sourceRevision }) => ({
              name: JobName.AssetPaletteExtract,
              data: { id, sourceRevision },
            })),
          );
        }
      }
    }
    if (page.length === 100)
      await this.jobs.queue({ name: JobName.AssetPaletteQueueAll, data: { afterId: page.at(-1)!.id } });
    return JobStatus.Success;
  }

  @OnJob({ name: JobName.AssetPaletteExtract, queue: QueueName.ThumbnailGeneration })
  async handleExtract({ id, sourceRevision }: JobOf<JobName.AssetPaletteExtract>): Promise<JobStatus> {
    await this.jobs.guardAssetSource(id, { derivatives: true });
    const source = await this.palettes.source(id);
    if (!source || source.sourceRevision !== sourceRevision) return JobStatus.Skipped;
    const state = this.state(source, 'unavailable');
    const input = this.input(source);
    try {
      if (input) {
        // FL-721: an encrypted Locked file is read through a plain copy; without the key the job waits
        const palette = await withPlainCopy(input.path, (path) => this.media.extractAssetPalette(path, input.options));
        Object.assign(state, palette, { status: 'ready' });
      }
      if (
        deferJobAdoption(async (tx) => {
          if (!(await this.palettes.publish(id, sourceRevision, state, tx)))
            throw new Error('Palette source changed before publication');
        })
      )
        return JobStatus.Success;
      return (await this.palettes.publish(id, sourceRevision, state)) ? JobStatus.Success : JobStatus.Skipped;
    } catch (error) {
      executionSignal()?.throwIfAborted();
      if (isLockedKeyUnavailable(error)) {
        // waiting for the owner's key is not a failure: the job is deferred and runs again
        throw error;
      }
      const failed = this.state(source, 'failed');
      if (
        !deferJobFailure(async (tx) => {
          await this.palettes.publish(id, sourceRevision, failed, tx);
        })
      ) {
        await this.palettes.publish(id, sourceRevision, failed);
      }
      throw error;
    }
  }

  private state(
    source: Pick<Source, 'sourceRevision' | 'type' | 'originalFileName'>,
    status: AssetPaletteDto['status'],
  ): AssetPaletteDto {
    return {
      version: 1,
      sourceRevision: source.sourceRevision,
      status,
      swatches: [],
      hasTransparency: false,
      representative: representative(source),
    };
  }

  private input(source: Source) {
    const options = { colorspace: Colorspace.Srgb, processInvalidImages: false };
    if (source.develop)
      return source.develop.status === AssetDevelopRevisionStatus.Rendered && source.develop.masterPath
        ? { path: source.develop.masterPath, options }
        : undefined;
    const preview = source.files.find(
      (file) => file.type === AssetFileType.Preview && file.isEdited === source.isEdited,
    );
    // The preview already shows the edits and orientation and lives on the server's own storage: decoding every
    // original instead read a 1M-photo library end to end off the array. Only a transparent image keeps its
    // original, because the preview is flattened and would lose the alpha.
    // No preview yet: wait for one (a finished thumbnail job queues this again). A photo whose thumbnail failed
    // would only fail here too, with no decoder ladder, as "Input buffer has corrupt header" noise.
    if (!preview) return;
    if (!preview.isTransparent) {
      return { path: preview.path, options };
    }
    const video = source.type === AssetType.Video;
    const hdr = source.exif?.imageEncoding?.dynamicRange === 'hdr';
    const raw = mimeTypes.isRaw(source.originalFileName);
    const complexEdits = source.edits.some(({ action }) => !['crop', 'rotate', 'mirror'].includes(action));
    if (video || hdr || raw || complexEdits) {
      return { path: preview.path, options };
    }
    return {
      path: source.originalPath,
      options: {
        ...options,
        edits: source.edits.length > 0 ? AssetEditsCreateDto.schema.parse({ edits: source.edits }).edits : [],
        orientation: source.exif?.orientation ? Number(source.exif.orientation) : undefined,
      },
    };
  }
}
