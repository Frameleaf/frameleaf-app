import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type { Readable } from 'node:stream';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { MemoryExport } from 'src/database.js';
import { MemoryHighlightOptionsDto, MemoryHighlightSettings, mapMemoryHighlight } from 'src/dtos/memory.dto.js';
import {
  MediaOperationDestination,
  MemoryExportFormat,
  MemoryExportStatus,
  MemoryHighlightAudio,
  StudioExportScope,
  StudioExportVersionState,
} from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MediaOperationRepository } from 'src/repositories/media-operation.repository.js';
import { MemoryRepository } from 'src/repositories/memory.repository.js';
import { type ReadStreamResponse, StorageRepository } from 'src/repositories/storage.repository.js';
import { StudioExportRepository, StudioExportVersion } from 'src/repositories/studio-export.repository.js';
import { StudioMovieRepository } from 'src/repositories/studio-movie.repository.js';
import { StudioProjectRepository } from 'src/repositories/studio-project.repository.js';
import { StudioCatalogService } from 'src/services/studio-catalog.service.js';
import { StudioExportService } from 'src/services/studio-export.service.js';
import { StudioProjectService } from 'src/services/studio-project.service.js';
import { getHiddenContentQueryOptions } from 'src/utils/hidden-content.js';
import {
  LockedKeyUnavailableError,
  isLockedPath,
  lockedKeyHttpException,
  openLockedRead,
} from 'src/utils/locked-read.js';
import { getLockedOwnerId } from 'src/utils/locked.js';
import {
  MEMORY_HIGHLIGHT_DEFAULT_LENGTH,
  MemoryHighlightItem,
  buildMemoryHighlightGraph,
  pickMemoryHighlight,
} from 'src/utils/memory-highlight.js';
import { STUDIO_ENGINE_REVISION } from 'src/utils/studio-commands.generated.js';
import { uprightSize } from 'src/utils/studio-movie-years.js';
import { StudioMovieAsset, StudioMovieMedia, studioMovieMedia } from 'src/utils/studio-movie.js';
import { STUDIO_ENGINE, STUDIO_ENVELOPE_SCHEMA_VERSION } from 'src/utils/studio-project.js';

/**
 * The Studio export settings a highlight renders with: the prototype ExportDialog's defaults first,
 * then what a smaller worker can make (FL-690: the bundled CPU worker writes neither SDR Main10 nor
 * 2160p). The largest resolution a worker takes wins, in the first format it takes there; a
 * resolution the owner chose is kept.
 */
const HIGHLIGHT_FORMATS = ['mp4-hevc-main10', 'mp4-h264'] as const;
const HIGHLIGHT_RESOLUTIONS = ['2160p', '1440p', '1080p'] as const;
const HIGHLIGHT_COLOR = 'preserve';

const isUnsupportedOutput = (error: unknown) => {
  const response = error instanceof ConflictException ? error.getResponse() : undefined;
  return typeof response === 'object' && (response as { code?: string }).code === 'studio_export_unsupported';
};

const ACTIVE = new Set<string>([MemoryExportStatus.Pending, MemoryExportStatus.Running, MemoryExportStatus.Cancelling]);

type HighlightMemory = { id: string; title: string; assets: readonly { id: string }[] };

/** Originals read at the same time while a highlight is asked for. */
const FACTS_AT_ONCE = 4;

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * A highlight video rendered directly from a memory (FL-194, `REC-105`).
 *
 * There is no renderer here. A highlight is a `highlight` run of the memory's private export
 * (FL-62) whose work is an ordinary Studio export of a Studio project made for it: the memory's
 * items, in the memory's order, cut to the chosen length (`buildMemoryHighlightGraph`). The export
 * goes through FL-90's resolver, FL-42's admission, the qualified render workers with their
 * durable, checkpointed jobs (FL-95, FL-104) and FL-106's publication, exactly as an export from
 * Studio does. The run row mirrors the export version's state for the memory UI.
 *
 * Private by construction:
 *
 * - nothing is created, contacted or rendered until the owner asks, and it renders at home only;
 * - the result is kept with its project, out of the library, until the owner saves it there;
 * - deleting the memory (by the owner or the 30-day cleanup of unsaved memories) deletes the
 *   project, which cancels a render in flight and removes the result's file; a copy the owner
 *   saved to their library is theirs and stays.
 */
@Injectable()
export class MemoryHighlightService {
  constructor(
    private logger: LoggingRepository,
    private memoryRepository: MemoryRepository,
    private studioProjects: StudioProjectService,
    private studioExports: StudioExportService,
    private projectRepository: StudioProjectRepository,
    private exportRepository: StudioExportRepository,
    private operations: MediaOperationRepository,
    private assetRepository: AssetRepository,
    private accessRepository: AccessRepository,
    private storageRepository: StorageRepository,
    private movies: StudioMovieRepository,
    private catalog: StudioCatalogService,
  ) {
    this.logger.setContext(MemoryHighlightService.name);
  }

  /**
   * Start a highlight render. The run row comes first so a project it creates can always be found
   * and removed again; any refusal on the way (no qualified worker for this resolution, a source
   * this session may not render) removes both and reaches the owner with the export's own reason.
   */
  async create(auth: AuthDto, memory: HighlightMemory, options: MemoryHighlightOptionsDto = {}): Promise<MemoryExport> {
    const settings: MemoryHighlightSettings = {
      lengthSeconds: options.lengthSeconds ?? MEMORY_HIGHLIGHT_DEFAULT_LENGTH,
      resolution: options.resolution ?? '2160p',
      audio: options.audio ?? MemoryHighlightAudio.Original,
      destination: options.destination ?? MediaOperationDestination.Local,
      progress: 0,
      savedAssetId: null,
    };
    const assets = await this.usableAssets(auth, memory);

    const run = (await this.memoryRepository.createExport({
      ownerId: auth.user.id,
      memoryId: memory.id,
      format: MemoryExportFormat.Highlight,
      status: MemoryExportStatus.Pending,
      title: memory.title,
      assetIds: assets.map(({ id }) => id),
      assetCount: assets.length,
      settings,
    })) as MemoryExport;

    let projectId: string | undefined;
    try {
      const key = `memory-highlight:${run.id}`;
      const film = await this.pickItems(auth, assets, settings.lengthSeconds);
      const now = Date.now();

      // An export never enlarges its project, and an HDR one is made at exactly the project's size, so
      // every resolution tried has a project of its own; the one refused goes before the next is made.
      const resolutions = options.resolution ? [options.resolution] : HIGHLIGHT_RESOLUTIONS;
      let version: { id: string } | undefined;
      let refusal: unknown;
      for (const resolution of resolutions) {
        if (projectId) {
          await this.deleteProject(projectId);
          projectId = undefined;
        }
        const projectKey = `${key}:${resolution}`;
        const project = await this.studioProjects.create(auth, {
          name: memory.title,
          clientId: key,
          requestKey: projectKey,
          envelope: {
            schemaVersion: STUDIO_ENVELOPE_SCHEMA_VERSION,
            engine: STUDIO_ENGINE,
            engineRevision: STUDIO_ENGINE_REVISION,
            graph: buildMemoryHighlightGraph({
              ...film,
              title: memory.title,
              resolution,
              audio: settings.audio,
              seed: projectKey,
              now,
            }),
          },
        });
        projectId = project.id;
        await this.memoryRepository.updateExport(run.id, { studioProjectId: project.id });
        // Off the Studio shelf: it belongs to the memory, and archiving also drops the editor lease.
        await this.studioProjects.update(auth, project.id, { archived: true });

        // A refusal comes before the export saves anything, so the next choice can reuse the request key.
        for (const format of HIGHLIGHT_FORMATS) {
          try {
            ({ version } = await this.studioExports.create(
              auth,
              project.id,
              {
                destination: settings.destination,
                format,
                color: HIGHLIGHT_COLOR,
                resolution,
                requestKey: key,
                ...(options.timeZone && { timeZone: options.timeZone }),
              },
              { retainInProject: true },
            ));
            settings.resolution = resolution;
            break;
          } catch (error) {
            if (!isUnsupportedOutput(error)) {
              throw error;
            }
            refusal = error;
          }
        }
        if (version) {
          break;
        }
      }
      if (!version) {
        throw refusal;
      }

      const started = await this.memoryRepository.updateExport(run.id, {
        status: MemoryExportStatus.Running,
        startedAt: new Date(),
        studioExportVersionId: version.id,
        settings,
      });
      this.logger.log(`Memory highlight ${run.id} rendering as Studio export ${version.id}`);
      return (started ?? run) as MemoryExport;
    } catch (error) {
      if (projectId) {
        await this.deleteProject(projectId);
      }
      await this.memoryRepository.deleteExport(run.id, auth.user.id);
      throw error;
    }
  }

  /**
   * The memory's items that may go in a film, in the memory's order: the same rule as Make a movie, so
   * Locked items, and hidden ones while the session is not unlocked, are left out.
   */
  private async usableAssets(auth: AuthDto, { assets }: HighlightMemory): Promise<StudioMovieAsset[]> {
    const ids = assets.map(({ id }) => id);
    const usable = await this.movies.getMovieAssets(
      ids,
      auth.user.id,
      getHiddenContentQueryOptions(auth),
      Math.max(1, ids.length),
    );
    if (usable.length === 0) {
      throw new BadRequestException('There are no photos or videos here to make a highlight video from');
    }
    const byId = new Map(usable.map((asset) => [asset.id, asset]));
    return ids.flatMap((id) => byId.get(id) ?? []);
  }

  /** What the film shows. An item whose original cannot be read is left out, and the pick is made again. */
  private async pickItems(
    auth: AuthDto,
    assets: StudioMovieAsset[],
    lengthSeconds: number,
  ): Promise<{ slot: number; items: MemoryHighlightItem[] }> {
    const media = new Map<string, StudioMovieMedia | null>();
    for (;;) {
      const usable = assets.filter(({ id }) => media.get(id) !== null);
      if (usable.length === 0) {
        throw new BadRequestException('None of these photos or videos can be placed in a highlight video');
      }
      const { slot, picked } = pickMemoryHighlight(usable, lengthSeconds);
      const unread = picked.filter(({ id }) => !media.has(id));
      if (unread.length === 0) {
        return { slot, items: picked.map((asset) => ({ asset, media: media.get(asset.id)! })) };
      }
      const rows = new Map(
        (await this.assetRepository.getByIds(unread.map(({ id }) => id))).map((row) => [row.id, row]),
      );
      for (let from = 0; from < unread.length; from += FACTS_AT_ONCE) {
        await Promise.all(
          unread.slice(from, from + FACTS_AT_ONCE).map(async (asset) => {
            media.set(asset.id, await this.mediaOf(auth, asset, rows.get(asset.id)));
          }),
        );
      }
    }
  }

  private async mediaOf(
    auth: AuthDto,
    asset: StudioMovieAsset,
    row?: { width: number | null; height: number | null },
  ): Promise<StudioMovieMedia | null> {
    try {
      const media = studioMovieMedia(asset, await this.catalog.getMediaFacts(auth, asset.id));
      // A photo's facts are its stored pixels; the asset row has the picture the right way up.
      return media && { ...media, ...uprightSize(media, row?.width && row.height ? row.width / row.height : 0) };
    } catch (error) {
      this.logger.warn(`Memory highlight: ${asset.id} cannot be placed: ${errorMessage(error)}`);
      return null;
    }
  }

  /**
   * The run as its render stands now. Pending work follows its export version: progress from the
   * render job, `ready` once published, `failed` or `cancelled` as the version ended. A run that
   * ended without a result lets its project go, which removes whatever the render left.
   */
  async refresh(run: MemoryExport): Promise<MemoryExport> {
    if (run.format !== MemoryExportFormat.Highlight || !ACTIVE.has(run.status)) {
      return run;
    }

    const settings = mapMemoryHighlight(run.settings);
    const version = run.studioExportVersionId
      ? await this.exportRepository.getById(run.studioExportVersionId)
      : undefined;

    if (!version) {
      // Still being set up by `create`, or its version is gone with its project.
      if (run.status === MemoryExportStatus.Pending && !run.studioExportVersionId) {
        return run;
      }
      return this.finish(run, MemoryExportStatus.Failed, 'The render of this highlight is gone');
    }

    switch (version.state) {
      case StudioExportVersionState.Rendering:
      case StudioExportVersionState.Staged: {
        const operation = version.renderOperationId
          ? await this.operations.getForOwner(version.renderOperationId, run.ownerId)
          : undefined;
        const progress =
          version.state === StudioExportVersionState.Staged ? 99 : Math.min(99, Math.round(operation?.progress ?? 0));
        const status = run.cancelRequestedAt ? MemoryExportStatus.Cancelling : MemoryExportStatus.Running;
        if (status === run.status && progress === settings.progress) {
          return run;
        }
        return this.update(run, { status, settings: { ...settings, progress } });
      }
      case StudioExportVersionState.Published: {
        return this.update(run, {
          status: MemoryExportStatus.Ready,
          path: version.outputPath,
          sizeInBytes: version.outputSizeInBytes === null ? null : Number(version.outputSizeInBytes),
          finishedAt: new Date(),
          error: null,
          settings: {
            ...settings,
            progress: 100,
            savedAssetId: version.scope === StudioExportScope.Library ? version.resultAssetId : null,
          },
        });
      }
      case StudioExportVersionState.Cancelled: {
        return this.finish(
          run,
          MemoryExportStatus.Cancelled,
          run.cancelRequestedAt ? null : (version.error ?? 'The render was cancelled'),
        );
      }
      default: {
        return this.finish(run, MemoryExportStatus.Failed, version.error ?? 'The render failed');
      }
    }
  }

  /** Stop a render. A finished run answers with its final state. */
  async cancel(auth: AuthDto, run: MemoryExport): Promise<MemoryExport> {
    if (!ACTIVE.has(run.status)) {
      return run;
    }
    const requested = (await this.memoryRepository.requestExportCancel(run.id, auth.user.id)) ?? run;
    const version = run.studioExportVersionId
      ? await this.exportRepository.getById(run.studioExportVersionId)
      : undefined;
    if (version) {
      await this.studioExports.cancelVersion(version, 'cancelled', 'Cancelled by the owner');
    }
    return this.refresh({
      ...(requested as MemoryExport),
      cancelRequestedAt: requested.cancelRequestedAt ?? new Date(),
    });
  }

  /** Delete a run: its render stops, and its project and the private result go with it. */
  async remove(auth: AuthDto, run: MemoryExport): Promise<void> {
    await this.release(run);
    await this.memoryRepository.deleteExport(run.id, auth.user.id);
  }

  /** The result, as a download, re-checked like any Studio export result. */
  async download(auth: AuthDto, run: MemoryExport): Promise<ReadStreamResponse> {
    const version = await this.requireResult(auth, run);
    let path: string;
    let contentType = version.outputContentType ?? 'video/mp4';
    if (version.scope === StudioExportScope.Library) {
      // Saved to the library: the asset is served while it is the owner's and not in the trash.
      const assetId = version.resultAssetId;
      const allowed = assetId
        ? await this.accessRepository.asset.checkOwnerAccess(auth.user.id, new Set([assetId]), !!getLockedOwnerId(auth))
        : new Set<string>();
      const [asset] = assetId && allowed.has(assetId) ? await this.assetRepository.getByIds([assetId]) : [];
      if (!asset || asset.deletedAt) {
        throw new NotFoundException('Highlight not found');
      }
      path = asset.originalPath;
    } else {
      const file = await this.studioExports.download(auth, version.id);
      path = file.path;
      contentType = file.contentType;
    }

    const extension = contentType === 'video/webm' ? 'webm' : contentType === 'video/quicktime' ? 'mov' : 'mp4';
    const disposition = `attachment; filename*=UTF-8''${encodeURIComponent(run.title || 'highlight')}.${extension}`;
    if (await isLockedPath(path)) {
      try {
        const { stream, plaintextLength } = await openLockedRead(path, auth.user.id);
        return { stream: stream as Readable, type: contentType, length: plaintextLength, disposition };
      } catch (error) {
        throw error instanceof LockedKeyUnavailableError ? lockedKeyHttpException(error) : error;
      }
    }

    const stream = await this.storageRepository.createReadStream(path, contentType);
    return { ...stream, disposition };
  }

  /** Save the result to the owner's library, on their request only. */
  async saveToLibrary(auth: AuthDto, run: MemoryExport): Promise<MemoryExport> {
    const version = await this.requireResult(auth, run);
    const saved = await this.studioExports.saveToLibrary(auth, version.id);
    const settings = mapMemoryHighlight(run.settings);
    return this.update(run, { settings: { ...settings, savedAssetId: saved.resultAssetId } });
  }

  /** Before a memory is deleted: every highlight of it stops and its project and result go. */
  async removeForMemory(ownerId: string, memoryId: string): Promise<void> {
    const runs = await this.memoryRepository.searchExports(ownerId, { memoryId });
    for (const run of runs) {
      if (run.format === MemoryExportFormat.Highlight) {
        await this.release(run as MemoryExport);
      }
    }
  }

  /**
   * Before the 30-day cleanup deletes unsaved memories, which takes their runs by cascade: their
   * highlight projects are deleted first, or they would outlive the memory.
   */
  async removeForExpiredMemories(): Promise<void> {
    for (const run of await this.memoryRepository.getHighlightsOfExpiredMemories()) {
      await this.release(run as MemoryExport);
    }
  }

  private async requireResult(auth: AuthDto, run: MemoryExport): Promise<StudioExportVersion> {
    const current = await this.refresh(run);
    const version = current.studioExportVersionId
      ? await this.exportRepository.getForOwner(current.studioExportVersionId, auth.user.id, {
          ...getHiddenContentQueryOptions(auth),
          revealed: !!getLockedOwnerId(auth),
        })
      : undefined;
    if (current.status !== MemoryExportStatus.Ready || version?.state !== StudioExportVersionState.Published) {
      throw new BadRequestException('Highlight is not ready');
    }
    return version;
  }

  /** Stop the render, delete the project and remove a result that was not saved to the library. */
  private async release(run: Pick<MemoryExport, 'studioProjectId' | 'studioExportVersionId'>) {
    const version = run.studioExportVersionId
      ? await this.exportRepository.getById(run.studioExportVersionId)
      : undefined;
    if (version) {
      await this.studioExports.cancelVersion(version, 'project-unavailable', 'The memory was deleted');
      if (version.scope === StudioExportScope.Project && version.outputPath && !version.outputRemovedAt) {
        // Studio's retention sweep records it as removed once the project is gone.
        await this.storageRepository.unlink(version.outputPath).catch(() => {});
      }
    }
    if (run.studioProjectId) {
      await this.deleteProject(run.studioProjectId);
    }
  }

  private async deleteProject(projectId: string) {
    try {
      this.studioProjects.forgetResolutions([projectId]);
      await this.projectRepository.delete(projectId);
    } catch (error) {
      this.logger.warn(`Unable to delete the highlight project ${projectId}: ${errorMessage(error)}`);
    }
  }

  private async finish(run: MemoryExport, status: MemoryExportStatus, error: string | null) {
    const finished = await this.update(run, { status, error, finishedAt: new Date() });
    if (run.studioProjectId) {
      await this.deleteProject(run.studioProjectId);
    }
    return finished;
  }

  private async update(run: MemoryExport, patch: Partial<MemoryExport>): Promise<MemoryExport> {
    const updated = await this.memoryRepository.updateExport(run.id, patch as never);
    return (updated ?? { ...run, ...patch }) as MemoryExport;
  }
}
