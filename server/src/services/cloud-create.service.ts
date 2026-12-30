import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { AssetCreationDto, AssetCreationsDto, CloudCreationJobDto } from 'src/dtos/cloud-create.dto.js';
import { JobName, NotificationLevel, NotificationType, Permission } from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AssetChecksumRepository } from 'src/repositories/asset-checksum.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { CloudCreateOperationRow, CloudCreateRepository } from 'src/repositories/cloud-create.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { NotificationRepository } from 'src/repositories/notification.repository.js';
import { PhysicalFileRepository } from 'src/repositories/physical-file.repository.js';
import { TrashRepository } from 'src/repositories/trash.repository.js';
import { checkAccess, requireAccess } from 'src/utils/access.js';
import { CloudCreateKind, CloudMlJobCreate, cloudCreateLabel } from 'src/utils/cloud-create.js';
import { cloudMlJobActivity, parseCloudMlJobResult, safeCloudMlJobSnapshot } from 'src/utils/cloud-ml-job.js';
import { getHiddenContentQueryOptions } from 'src/utils/hidden-content.js';
import { queueLockedSealFor } from 'src/utils/locked-seal-queue.js';
import { getLockedOwnerId } from 'src/utils/locked.js';
import { TrashReviewAction } from 'src/utils/trash-review.js';

/** A published result, as the job that made it hands it over. */
export type CloudCreatePublished = {
  ownerId: string;
  operationId: string;
  kind: CloudCreateKind;
  locked: boolean;
  overQuota?: boolean;
  results: Array<{ assetId: string; path: string; sha1: Buffer; sha256: Buffer; sizeInBytes: number }>;
  sourceAssetIds: string[];
};

type ParsedCreation = {
  row: CloudCreateOperationRow;
  create: CloudMlJobCreate;
  modelSku: string;
  outcome: Map<
    string,
    { status: string; resultAssetId: string | null; refusal: { reason: string; message: string } | null }
  >;
  chargedUsd: number | null;
};

const RECENT_RESULTS = 60;

/**
 * FL-1080: Animate and Restyle results beside their originals. The jobs themselves run in `CloudMlJobService`; this
 * service finishes what a published result needs (checksums, metadata, Locked sealing, the notification) and lists
 * results with the access each caller has: partners may create from photos they can see, the result is the
 * requester's own, and a result the caller cannot see is never listed.
 */
@Injectable()
export class CloudCreateService {
  constructor(
    private logger: LoggingRepository,
    private access: AccessRepository,
    private assets: AssetRepository,
    private checksums: AssetChecksumRepository,
    private events: EventRepository,
    private jobs: JobRepository,
    private notifications: NotificationRepository,
    private physicalFiles: PhysicalFileRepository,
    private repository: CloudCreateRepository,
    private trash: TrashRepository,
  ) {
    this.logger.setContext(CloudCreateService.name);
  }

  get createRepository(): CloudCreateRepository {
    return this.repository;
  }

  /**
   * What every new item needs once its row is committed; a failure here is logged, never undoes the result.
   * Returns `true` when every step succeeded so the caller can mark post-publish complete, or `false` so the
   * cleanup sweep retries after a crash or transient error (FL-2041).
   */
  async afterPublish(published: CloudCreatePublished): Promise<boolean> {
    let ok = true;
    let active: CloudCreatePublished['results'];
    try {
      const existing = await this.repository.getAssets(published.results.map(({ assetId }) => assetId));
      active = published.results.filter(({ assetId }) => existing.has(assetId));
    } catch (error) {
      this.logger.warn(
        `Could not check published assets for Create job ${published.operationId}; will retry: ${error}`,
      );
      return false;
    }
    for (const result of active) {
      try {
        await this.checksums.recordAssetChecksums({
          assetId: result.assetId,
          sha1: result.sha1,
          sha256: result.sha256,
          sizeInBytes: result.sizeInBytes,
          path: result.path,
          source: 'upload',
        });
        await this.physicalFiles.ensureOriginalPhysicalFile(result.assetId);
        await this.jobs.queue({ name: JobName.AssetExtractMetadata, data: { id: result.assetId, source: 'upload' } });
        // no `file`: the quota was charged when the results were added
        await this.events.emit('AssetCreate', { asset: { id: result.assetId, ownerId: published.ownerId } });
      } catch (error) {
        ok = false;
        this.logger.warn(`Result ${result.assetId} of Create job ${published.operationId} is finished later: ${error}`);
      }
    }
    if (published.locked && active.length > 0) {
      // FL-721: files written for Locked items are plain until sealed. This runs after the commit; should the server
      // stop first, both the post-publish sweep (FL-2041) and the hourly Locked sweep pick them up.
      try {
        await queueLockedSealFor(
          { asset: this.assets, job: this.jobs, logger: this.logger },
          active.map(({ assetId }) => assetId),
        );
      } catch (error) {
        ok = false;
        this.logger.warn(`Could not queue Locked seal for Create job ${published.operationId}: ${error}`);
      }
    }
    if (active.length === 0) {
      return ok;
    }
    const count = active.length;
    const title =
      published.kind === 'animate'
        ? 'Your clip is ready'
        : count === 1
          ? 'Your new photo is ready'
          : `Your ${count} new photos are ready`;
    const description = published.overQuota
      ? 'It is saved beside the original, made with Frameleaf Cloud. Your storage is now full, so free up space before uploading more.'
      : 'It is saved beside the original, made with Frameleaf Cloud. Open Create to see it.';
    await this.notifications
      .create({
        userId: published.ownerId,
        type: NotificationType.Custom,
        level: NotificationLevel.Success,
        title,
        description,
        data: {
          assetId: active[0]?.assetId,
          sourceAssetId: published.sourceAssetIds[0],
          creation: published.kind,
          operationId: published.operationId,
          ...(published.overQuota && { overQuota: true }),
        },
      })
      .catch((error: unknown) => {
        ok = false;
        this.logger.warn(`Could not tell ${published.ownerId} a Create result is ready: ${error}`);
      });
    return ok;
  }

  /** `GET /assets/{id}/creations`: what this item was made from, and what was made from it, as the caller may see. */
  async getForAsset(auth: AuthDto, id: string): Promise<AssetCreationsDto> {
    await requireAccess(this.access, { auth, permission: Permission.AssetRead, ids: [id] });
    const self = (await this.repository.getAssets([id])).get(id);
    if (!self || !this.revealed(auth, self)) {
      return { madeFrom: null, results: [] };
    }
    // the results the caller made, the original of one of the owner's, and any partner sharing with the caller (FL-2041)
    const rows = await this.repository.getForAsset(id, [auth.user.id, self.ownerId], auth.user.id);
    const listed = await this.listResults(
      auth,
      rows.flatMap((row) => this.parse(row) ?? []),
    );
    const madeFrom = listed.find((entry) => entry.assetId === id) ?? null;
    return {
      madeFrom,
      results: listed.filter((entry) => entry.sourceAssetId === id),
    };
  }

  /** The results the requester made, newest first, and their Create jobs still running. */
  async getForOwner(auth: AuthDto): Promise<{ inProgress: CloudCreationJobDto[]; recent: AssetCreationDto[] }> {
    const creations = (await this.repository.getForOwner(auth.user.id)).flatMap((row) => this.parse(row) ?? []);
    const running = creations.filter((creation) => {
      const stage = this.stageOf(creation.row);
      return stage !== 'done' && stage !== 'failed' && stage !== 'cancelled';
    });
    const names = await this.visibleNames(
      auth,
      running.flatMap((creation) => creation.create.items.map((item) => item.assetId)),
    );
    const recent = await this.listResults(auth, creations);
    const results = await this.visibleResults(auth, running);
    return {
      inProgress: running.map((creation) => this.jobOf(creation, names, results)),
      recent: recent.slice(0, RECENT_RESULTS),
    };
  }

  /** `GET /cloud/ml/creations/{id}`: one of the caller's Create jobs. */
  async getJob(auth: AuthDto, id: string): Promise<CloudCreationJobDto> {
    const row = await this.repository.getOne(id, auth.user.id);
    const creation = row ? this.parse(row) : null;
    if (!creation) {
      throw new NotFoundException('Create job not found');
    }
    const names = await this.visibleNames(
      auth,
      creation.create.items.map((item) => item.assetId),
    );
    return this.jobOf(creation, names, await this.visibleResults(auth, [creation]));
  }

  /**
   * `POST /assets/{id}/creation/discard`: a result goes to the trash for 30 days, where it can be put back. Nothing
   * is deleted for good from here, and the price stays taken (the confirmation said so).
   */
  async discard(auth: AuthDto, id: string): Promise<void> {
    await requireAccess(this.access, { auth, permission: Permission.AssetDelete, ids: [id] });
    const made = (await this.repository.getForAsset(id, [auth.user.id]))
      .flatMap((row) => this.parse(row) ?? [])
      .some(
        (creation) =>
          creation.row.ownerId === auth.user.id && creation.outcome.values().some((item) => item.resultAssetId === id),
      );
    if (!made) {
      throw new BadRequestException('Only a result made with Create can be discarded here');
    }
    let sequenced: string[] = [];
    const changed = await this.trash.applyReviewed(
      auth.user.id,
      TrashReviewAction.Trash,
      [id],
      { lockedOwnerId: getLockedOwnerId(auth), privacy: getHiddenContentQueryOptions(auth) },
      () => true,
      auth,
      (value) => {
        sequenced = value;
      },
    );
    if (sequenced.length > 0) {
      await this.trash.enqueueLocalEffects();
    }
    const ordinary = (changed ?? []).filter((assetId) => !sequenced.includes(assetId));
    if (ordinary.length > 0) {
      await this.events.emit('AssetTrashAll', { assetIds: ordinary, userId: auth.user.id });
    }
  }

  private parse(row: CloudCreateOperationRow): ParsedCreation | null {
    const snapshot = safeCloudMlJobSnapshot(row.snapshot);
    if (!snapshot?.create) {
      return null;
    }
    const result = parseCloudMlJobResult(row.result);
    return {
      row,
      create: snapshot.create,
      modelSku: snapshot.model.sku,
      outcome: new Map((result.create?.items ?? []).map((item) => [item.inputId, item])),
      chargedUsd: result.cost?.totalUsd ?? null,
    };
  }

  private stageOf(row: CloudCreateOperationRow) {
    return cloudMlJobActivity({ kind: 'cloud_ml_job', ...row })?.activityStage ?? 'queued';
  }

  /** Whether the caller sees this item now: a Locked one only in its owner's unlocked session (FL-34). */
  private revealed(auth: AuthDto, asset: { ownerId: string; locked: boolean }): boolean {
    return !asset.locked || getLockedOwnerId(auth) === asset.ownerId;
  }

  /** File names of the originals the caller can see; the others are left out. */
  private async visibleNames(auth: AuthDto, ids: string[]): Promise<Map<string, string>> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) {
      return new Map();
    }
    const [assets, allowed] = await Promise.all([
      this.repository.getAssets(unique),
      checkAccess(this.access, { auth, permission: Permission.AssetRead, ids: unique }),
    ]);
    return new Map(
      assets
        .values()
        .filter((asset) => allowed.has(asset.id) && !asset.trashed && this.revealed(auth, asset))
        .map((asset): [string, string] => [asset.id, asset.originalFileName]),
    );
  }

  /** The results of these jobs the caller can see now, by the same test as the lists. */
  private async visibleResults(auth: AuthDto, creations: ParsedCreation[]): Promise<Set<string>> {
    const ids = [
      ...new Set(
        creations.flatMap((creation) =>
          creation.outcome
            .values()
            .flatMap((item) => (item.resultAssetId ? [item.resultAssetId] : []))
            .toArray(),
        ),
      ),
    ];
    if (ids.length === 0) {
      return new Set();
    }
    const [assets, allowed] = await Promise.all([
      this.repository.getAssets(ids),
      checkAccess(this.access, { auth, permission: Permission.AssetRead, ids }),
    ]);
    return new Set(
      ids.filter((id) => {
        const asset = assets.get(id);
        return !!asset && !asset.trashed && allowed.has(id) && this.revealed(auth, asset);
      }),
    );
  }

  /**
   * Every made result of these jobs the caller can see now: not in the trash, and Locked only in its owner's unlocked
   * session. The original is named, and the price given, only to a caller who can see the original.
   */
  private async listResults(auth: AuthDto, creations: ParsedCreation[]): Promise<AssetCreationDto[]> {
    const made = creations.flatMap((creation) =>
      creation.create.items.flatMap((item) => {
        const outcome = creation.outcome.get(item.inputId);
        return outcome?.status === 'done' && outcome.resultAssetId
          ? [{ creation, sourceAssetId: item.assetId, resultAssetId: outcome.resultAssetId }]
          : [];
      }),
    );
    if (made.length === 0) {
      return [];
    }
    const resultIds = made.map((entry) => entry.resultAssetId);
    const [assets, allowed, names] = await Promise.all([
      this.repository.getAssets(resultIds),
      checkAccess(this.access, { auth, permission: Permission.AssetRead, ids: [...new Set(resultIds)] }),
      this.visibleNames(
        auth,
        made.map((entry) => entry.sourceAssetId),
      ),
    ]);
    return made.flatMap(({ creation, sourceAssetId, resultAssetId }) => {
      const asset = assets.get(resultAssetId);
      if (!asset || asset.trashed || !allowed.has(resultAssetId) || !this.revealed(auth, asset)) {
        return [];
      }
      const done = creation.outcome
        .values()
        .filter((item) => item.status === 'done')
        .toArray().length;
      const sourceFileName = names.get(sourceAssetId);
      const seen = sourceFileName !== undefined;
      return [
        {
          assetId: resultAssetId,
          sourceAssetId: seen ? sourceAssetId : null,
          ...(seen && { sourceFileName }),
          kind: creation.create.kind,
          label: cloudCreateLabel(creation.create),
          modelSku: creation.modelSku,
          operationId: creation.row.id,
          createdAt: new Date(creation.row.createdAt).toISOString(),
          chargedUsd:
            !seen || creation.row.ownerId !== auth.user.id || creation.chargedUsd === null || done === 0
              ? null
              : Math.round((creation.chargedUsd / done) * 100) / 100,
        },
      ];
    });
  }

  /** A job as the caller may see it now: an original or a result they cannot see (Locked, say) is left out. */
  private jobOf(creation: ParsedCreation, names: Map<string, string>, results: Set<string>): CloudCreationJobDto {
    const { row, create } = creation;
    const result = parseCloudMlJobResult(row.result);
    const stage = this.stageOf(row);
    const ended = ['done', 'failed', 'cancelled'].includes(stage);
    const firstName = names.get(create.items[0].assetId);
    return {
      operationId: row.id,
      kind: create.kind,
      activityStage: stage,
      progress: stage === 'done' ? 100 : Number(row.progress) || 0,
      etaSeconds: result.job?.progress?.etaSeconds ?? null,
      createdAt: new Date(row.createdAt).toISOString(),
      sourceAssetIds: create.items.filter((item) => names.has(item.assetId)).map((item) => item.assetId),
      ...(firstName !== undefined && { sourceFileName: firstName }),
      settings: {
        ...(create.movement && { movement: create.movement }),
        ...(create.lengthSeconds && { lengthSeconds: create.lengthSeconds }),
        ...(create.hint && { hint: create.hint }),
        ...(create.style && { style: create.style }),
        ...(create.strength !== undefined && { strength: create.strength }),
      },
      unitUsd: create.unitUsd,
      quotedTotalUsd: create.totalUsd,
      sample: create.sample,
      chargedUsd: creation.chargedUsd,
      items: create.items.map((item) => {
        const outcome = creation.outcome.get(item.inputId);
        return {
          sourceAssetId: names.has(item.assetId) ? item.assetId : null,
          status: (outcome?.status ?? (ended ? 'failed' : 'waiting')) as CloudCreationJobDto['items'][number]['status'],
          resultAssetId: outcome?.resultAssetId && results.has(outcome.resultAssetId) ? outcome.resultAssetId : null,
          refusal: outcome?.refusal ?? null,
        };
      }),
      error:
        stage === 'failed' || stage === 'cancelled'
          ? {
              code:
                row.errorCode ?? result.waiting?.code ?? (stage === 'cancelled' ? 'cancelled' : 'cloud_ml_job_failed'),
              message: row.error ?? result.waiting?.detail ?? '',
            }
          : null,
    };
  }
}
