import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { SystemConfig } from 'src/config.js';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { AssetDuplicateResult } from 'src/repositories/search.repository.js';
import type { JobOf } from 'src/types.js';
import { OnJob } from 'src/decorators.js';
import { BulkIdErrorReason, BulkIdResponseDto, BulkIdsDto } from 'src/dtos/asset-ids.response.dto.js';
import { type MapAsset, mapAsset } from 'src/dtos/asset-response.dto.js';
import {
  DuplicateEstimateQueryDto,
  DuplicateEstimateResponseDto,
  DuplicateRecompareDto,
  DuplicateResolveDto,
  DuplicateResolveGroupDto,
  DuplicateResponseDto,
} from 'src/dtos/duplicate.dto.js';
import {
  AssetStatus,
  AssetType,
  AssetVisibility,
  JobName,
  JobStatus,
  Permission,
  QueueName,
  SystemMetadataKey,
} from 'src/enum.js';
import { deferJobAdoption, jobFailed, queueExecution } from 'src/queue/context.js';
import { deferJobUntilDependency } from 'src/queue/dependency.js';
import { publicationTransaction } from 'src/queue/transaction.js';
import { lockDuplicateOwner } from 'src/repositories/duplicate.repository.js';
import { AlbumOriginField } from 'src/repositories/partner-origin.repository.js';
import { BaseService } from 'src/services/base.service.js';
import { recordAlbumContents } from 'src/services/partner-copy.service.js';
import { DUPLICATE_DISPOSAL_REFUSALS, duplicateDisposalReasons, reviewKindOf } from 'src/utils/duplicate-review.js';
import { LOCKED_NOTE_REASON, type SuggestDuplicateOptions, suggestDuplicateKeepAssetIds } from 'src/utils/duplicate.js';
import { getHiddenContentQueryOptions } from 'src/utils/hidden-content.js';
import { effectiveVisibilityOf } from 'src/utils/locked.js';
import { isDuplicateDetectionEnabled } from 'src/utils/misc.js';
import { getPreferences } from 'src/utils/preferences.js';
import { compareVideoFingerprints, middleFrameHashes } from 'src/utils/video-fingerprint.js';

export const DUPLICATE_ESTIMATE_SAMPLE = 200;

type MergedMetadataPlan = {
  assetFields: {
    isFavorite?: boolean;
    visibility?: AssetVisibility;
  };
  exifFields: {
    rating?: number;
    latitude?: number;
    longitude?: number;
    description?: string;
  };
  albumIds: string[];
  tagIds: string[];
  tagValues: string[];
};

const VISIBILITY_PRECEDENCE: readonly AssetVisibility[] = [
  AssetVisibility.Locked,
  AssetVisibility.Archive,
  AssetVisibility.Timeline,
];

const collectDistinctLines = (inputs: Array<string | null | undefined>): string[] => {
  const seen = new Set<string>();
  for (const raw of inputs) {
    if (!raw) {
      continue;
    }
    for (const segment of raw.split(/\r?\n/)) {
      const cleaned = segment.trim();
      if (cleaned.length > 0) {
        seen.add(cleaned);
      }
    }
  }
  return [...seen];
};

const resolveSharedCoordinate = (items: MapAsset[], field: 'latitude' | 'longitude'): number | null => {
  let agreed: number | null = null;
  for (const item of items) {
    const candidate = item.exifInfo?.[field];
    if (typeof candidate !== 'number' || !Number.isFinite(candidate)) {
      continue;
    }
    if (agreed !== null && agreed !== candidate) {
      return null;
    }
    agreed = candidate === 0 ? 0 : candidate;
  }
  return agreed;
};

const computeMergedMetadata = (
  items: MapAsset[],
  albumMembership: Map<string, string[]> = new Map(),
): MergedMetadataPlan => {
  const assetFields: MergedMetadataPlan['assetFields'] = {
    isFavorite: items.some((item) => item.isFavorite),
  };

  let highestVisibility = VISIBILITY_PRECEDENCE.find((level) =>
    items.some((item) => effectiveVisibilityOf(item) === level),
  );
  if (!highestVisibility && items.some((item) => item.visibility === AssetVisibility.Hidden)) {
    highestVisibility = AssetVisibility.Hidden;
  }
  if (highestVisibility) {
    assetFields.visibility = highestVisibility;
  }

  const exifFields: MergedMetadataPlan['exifFields'] = {};

  let bestRating = 0;
  for (const item of items) {
    const score = item.exifInfo?.rating ?? 0;
    if (score > bestRating) {
      bestRating = score;
    }
  }
  if (bestRating > 0) {
    exifFields.rating = bestRating;
  }

  const lines = collectDistinctLines(items.map((item) => item.exifInfo?.description));
  if (lines.length > 0) {
    exifFields.description = lines.join('\n');
  }

  const sharedLat = resolveSharedCoordinate(items, 'latitude');
  const sharedLng = resolveSharedCoordinate(items, 'longitude');
  if (sharedLat !== null && sharedLng !== null) {
    exifFields.latitude = sharedLat;
    exifFields.longitude = sharedLng;
  }

  const uniqueAlbums = new Set<string>();
  for (const ids of albumMembership.values()) {
    for (const albumId of ids) {
      uniqueAlbums.add(albumId);
    }
  }

  const combinedTags = items.flatMap((item) => item.tags ?? []);
  const tagIds = [...new Set(combinedTags.map((t) => t.id).filter((id): id is string => Boolean(id)))];
  const tagValues = [...new Set(combinedTags.map((t) => t.value).filter((v): v is string => Boolean(v)))];

  return {
    assetFields,
    exifFields,
    albumIds: [...uniqueAlbums],
    tagIds: tagIds.length > 0 ? tagIds : [],
    tagValues: tagIds.length > 0 ? tagValues : [],
  };
};

const hasLifecycleWork = (effects: JobOf<JobName.DuplicateResolutionLifecycle>): boolean =>
  effects.sidecarIds.length > 0 ||
  effects.lockedIds.length > 0 ||
  effects.trashIds.length > 0 ||
  (effects.placed ?? []).length > 0;

/** Why a merge that keeps several copies is refused (FL-2490); the review page has it in its own words. */
export const LOCKED_NOTE_MESSAGE = `${LOCKED_NOTE_REASON}. Keep that copy too, or keep only one copy`;

@Injectable()
export class DuplicateService extends BaseService {
  async getDuplicates(
    auth: AuthDto,
    page?: { take: number; after?: string } | { ids: string[] },
  ): Promise<DuplicateResponseDto[]> {
    const isInitialOrFullRead = !page || ('take' in page && !page.after);
    if (isInitialOrFullRead) {
      await this.duplicateRepository.cleanupSingletonGroups(auth.user.id);
    }

    const hiddenOpts = this.hiddenQueryOptions(auth);
    const groups = page
      ? await this.duplicateRepository.getAll(auth.user.id, hiddenOpts, page)
      : await this.duplicateRepository.getAll(auth.user.id, hiddenOpts);

    const allAssetIds = groups.flatMap((group) => group.assets.map((asset) => asset.id));

    const [historyOutcome, damagedOutcome, contentsOutcome] = await Promise.allSettled([
      this.assetDevelopRepository.getAssetIdsWithHistory(allAssetIds),
      this.duplicateRepository.getDamagedIds(allAssetIds),
      this.duplicateRepository.getFileContents(allAssetIds),
    ]);

    const editedSet = historyOutcome.status === 'fulfilled' ? historyOutcome.value : undefined;
    const damagedSet = damagedOutcome.status === 'fulfilled' ? damagedOutcome.value : undefined;
    const contentDigestByAsset =
      contentsOutcome.status === 'fulfilled' ? contentsOutcome.value : new Map<string, string>();

    const suggestionOpts: SuggestDuplicateOptions = {
      ...(await this.loadKeepSuggestionOptions(auth, groups, editedSet)),
      damagedIds: damagedSet,
    };

    const evaluated = groups.map(({ duplicateId, assets }) => {
      const mapped = assets.map((asset) => mapAsset(asset, { auth }));
      const firstDigest = contentDigestByAsset.get(assets[0]?.id);
      const allIdentical =
        Boolean(firstDigest) &&
        assets.length > 1 &&
        assets.every((asset) => contentDigestByAsset.get(asset.id) === firstDigest);

      const suggestedKeepAssetIds =
        damagedSet && reviewKindOf(mapped, allIdentical) === 'copies'
          ? suggestDuplicateKeepAssetIds(mapped, suggestionOpts)
          : [];

      return { duplicateId, assets, mapped, suggestedKeepAssetIds, allIdentical };
    });

    const motionLookup = await this.resolveBatchMotionTransfers(auth.user.id, evaluated);

    return evaluated.map(({ duplicateId, mapped, suggestedKeepAssetIds, allIdentical }) => {
      const transferredMotionId =
        suggestedKeepAssetIds.length === 1 ? motionLookup.get(suggestedKeepAssetIds[0]) : undefined;
      const simulated = mapped.map((asset) =>
        transferredMotionId && suggestedKeepAssetIds.includes(asset.id)
          ? { ...asset, livePhotoVideoId: transferredMotionId }
          : asset,
      );

      const reasons =
        editedSet && damagedSet
          ? duplicateDisposalReasons(simulated, suggestedKeepAssetIds, editedSet, damagedSet)
          : ['evidence-unavailable'];

      return {
        duplicateId,
        assets: mapped,
        ...(allIdentical ? { identical: true } : {}),
        suggestedKeepAssetIds,
        ...(reasons.length > 0 ? { reviewRequiredReasons: reasons } : {}),
      };
    });
  }

  getReviewGroupMembers(auth: AuthDto): Promise<{ duplicateId: string; assetIds: string[] }[]> {
    return this.duplicateRepository.getReviewGroupMembers(auth.user.id, this.hiddenQueryOptions(auth));
  }

  async getKeepRulesKey(auth: AuthDto): Promise<string> {
    const metadata = (await this.userRepository.getMetadata(auth.user.id)) ?? [];
    const rules = getPreferences(metadata).duplicates.keepRules;
    return JSON.stringify(rules);
  }

  async delete(auth: AuthDto, id: string): Promise<void> {
    await this.requireAccess({ auth, permission: Permission.DuplicateDelete, ids: [id] });
    await this.duplicateRepository.delete(auth.user.id, id);
  }

  async deleteAll(auth: AuthDto, dto: BulkIdsDto): Promise<void> {
    await this.requireAccess({ auth, permission: Permission.DuplicateDelete, ids: dto.ids });
    await this.duplicateRepository.deleteAll(auth.user.id, dto.ids);
  }

  async resolve(auth: AuthDto, dto: DuplicateResolveDto): Promise<BulkIdResponseDto[]> {
    const groupIds = dto.groups.map((item) => item.duplicateId);
    await this.requireAccess({ auth, permission: Permission.DuplicateDelete, ids: groupIds });

    const outcomes: BulkIdResponseDto[] = [];
    for (const item of dto.groups) {
      try {
        outcomes.push(await this.resolveSingleGroup(auth, item));
      } catch (error: any) {
        this.logger.error(`Error resolving duplicate group ${item.duplicateId}: ${error}`, error?.stack);
        outcomes.push({
          id: item.duplicateId,
          success: false,
          error: BulkIdErrorReason.UNKNOWN,
        });
      }
    }

    return outcomes;
  }

  @OnJob({ name: JobName.DuplicateResolutionLifecycle, queue: QueueName.BackgroundTask })
  async handleResolutionLifecycle(effects: JobOf<JobName.DuplicateResolutionLifecycle>): Promise<JobStatus> {
    const tasks: Array<() => Promise<unknown>> = [];

    if (effects.sidecarIds.length > 0) {
      tasks.push(() =>
        this.jobRepository.queueAll(effects.sidecarIds.map((id) => ({ name: JobName.SidecarWrite, data: { id } }))),
      );
    }

    if (effects.lockedIds.length > 0) {
      tasks.push(async () => {
        await this.afterAssetsLocked(effects.lockedIds);
        const stackSiblings = (await this.assetRepository.getStackSiblingIds(effects.lockedIds)) ?? [];
        await this.notifyAssetsUpdated([...effects.lockedIds, ...stackSiblings], effects.userId);
      });
    }

    if (effects.successor) {
      const { keptId, trashedAt } = effects.successor;
      tasks.push(() =>
        this.duplicateRepository.recordICloudSuccessor(effects.userId, keptId, effects.trashIds, new Date(trashedAt)),
      );
    }

    if (effects.trashIds.length > 0) {
      const eventName = effects.force ? 'AssetDeleteAll' : 'AssetTrashAll';
      tasks.push(() =>
        this.eventRepository.emit(eventName, {
          assetIds: effects.trashIds,
          userId: effects.userId,
        }),
      );
    }

    const placed = effects.placed ?? [];
    for (const albumId of new Set(placed.map((row) => row.albumId))) {
      const assetIds = placed.filter((row) => row.albumId === albumId).map((row) => row.assetId);
      tasks.push(() =>
        recordAlbumContents(
          { partnerOrigin: this.partnerOriginRepository, job: this.jobRepository },
          albumId,
          assetIds,
        ),
      );
    }

    const settled = await Promise.allSettled(tasks.map((fn) => fn()));
    if (settled.some((entry) => entry.status === 'rejected')) {
      throw new Error('Duplicate lifecycle work requires retry');
    }

    return JobStatus.Success;
  }

  async estimateLookAlikes(query: DuplicateEstimateQueryDto): Promise<DuplicateEstimateResponseDto> {
    const startMs = Date.now();
    const nearestDistances = await this.duplicateRepository.sampleNearestDistances(DUPLICATE_ESTIMATE_SAMPLE);
    const durationMs = Date.now() - startMs;

    const { comparable, groups, grouped } = await this.duplicateRepository.countComparable();
    const avgGroupSize = groups > 0 && grouped > groups ? grouped / groups : 2;
    const sampleSize = nearestDistances.length;

    const estimatedSeconds = sampleSize > 0 ? Math.ceil(((durationMs / sampleSize) * comparable) / 1000) : 0;

    return {
      comparable,
      groups,
      sampled: sampleSize,
      seconds: estimatedSeconds,
      choices: query.maxDistances.map((maxDistance) => {
        const withinThreshold = nearestDistances.filter((dist) => dist <= maxDistance).length;
        const estimatedGroups =
          sampleSize > 0 ? Math.round(((withinThreshold / sampleSize) * comparable) / avgGroupSize) : 0;
        return { maxDistance, groups: estimatedGroups };
      }),
    };
  }

  async recompare(dto: DuplicateRecompareDto): Promise<void> {
    if (dto.when === 'now') {
      await this.jobRepository.queue({
        name: JobName.AssetDetectDuplicatesQueueAll,
        data: { force: true },
      });
      await this.systemMetadataRepository.delete(SystemMetadataKey.DuplicateRecompare);
      return;
    }

    await this.systemMetadataRepository.set(SystemMetadataKey.DuplicateRecompare, {
      requestedAt: new Date().toISOString(),
    });
  }

  @OnJob({ name: JobName.AssetDetectDuplicatesQueueAll, queue: QueueName.DuplicateDetection })
  async handleQueueSearchDuplicates(job: JobOf<JobName.AssetDetectDuplicatesQueueAll>): Promise<JobStatus> {
    const { machineLearning, libraryCare } = await this.getConfig({ withCache: false });
    if (!isDuplicateDetectionEnabled(machineLearning) || !libraryCare.duplicateReview) {
      deferJobUntilDependency('workload-disabled');
      return JobStatus.Skipped;
    }

    await this.jobRepository.queueSelection(
      JobName.AssetDetectDuplicates,
      this.assetJobRepository.selectionForSearchDuplicates(job.force),
    );
    return JobStatus.Success;
  }

  @OnJob({ name: JobName.AssetVideoFingerprintQueueAll, queue: QueueName.VideoDuplicateDetection })
  async handleQueueVideoFingerprints(job: JobOf<JobName.AssetVideoFingerprintQueueAll>): Promise<JobStatus> {
    const { machineLearning } = await this.getConfig({ withCache: false });
    if (!isDuplicateDetectionEnabled(machineLearning)) {
      deferJobUntilDependency('workload-disabled');
      return JobStatus.Skipped;
    }
    if (!machineLearning.duplicateDetection.enhancedVideo.enabled) {
      return JobStatus.Skipped;
    }

    await this.jobRepository.queueSelection(
      JobName.AssetVideoFingerprint,
      this.assetJobRepository.selectionForVideoFingerprint(job.force),
    );
    return JobStatus.Success;
  }

  @OnJob({ name: JobName.AssetGenerateVideoDuplicateFramesQueueAll, queue: QueueName.VideoDuplicateDetection })
  handleQueueGenerateVideoDuplicateFrames(): Promise<JobStatus> {
    return Promise.resolve(JobStatus.Skipped);
  }

  @OnJob({ name: JobName.AssetGenerateVideoDuplicateFrames, queue: QueueName.VideoDuplicateDetection })
  handleGenerateVideoDuplicateFrames(): Promise<JobStatus> {
    return Promise.resolve(JobStatus.Skipped);
  }

  @OnJob({ name: JobName.AssetDetectDuplicates, queue: QueueName.DuplicateDetection })
  async handleSearchDuplicates(job: JobOf<JobName.AssetDetectDuplicates>): Promise<JobStatus> {
    const assetId = job.id;
    const { machineLearning, libraryCare } = await this.getConfig({ withCache: true });
    if (!isDuplicateDetectionEnabled(machineLearning) || !libraryCare.duplicateReview) {
      deferJobUntilDependency('workload-disabled');
      return JobStatus.Skipped;
    }

    const clipRead = await this.machineLearningRepository.captureClipRead();
    const executePublication = (): Promise<JobStatus> =>
      clipRead.publish(() => this.detectAndRecordDuplicates(assetId, machineLearning.duplicateDetection));

    const deferred = deferJobAdoption(async () => {
      const outcome = await executePublication();
      if (outcome === JobStatus.Failed) {
        throw new Error('Duplicate matching could not be published');
      }
    });

    return deferred ? JobStatus.Success : executePublication();
  }

  private async resolveBatchMotionTransfers(
    userId: string,
    groups: Array<{ assets: MapAsset[]; suggestedKeepAssetIds: string[] }>,
  ): Promise<Map<string, string>> {
    const candidates = groups
      .filter(
        ({ assets, suggestedKeepAssetIds }) =>
          suggestedKeepAssetIds.length === 1 && assets.some((asset) => asset.livePhotoVideoId),
      )
      .map(({ assets, suggestedKeepAssetIds }) => ({
        keeperId: suggestedKeepAssetIds[0],
        trashIds: assets.filter((asset) => !suggestedKeepAssetIds.includes(asset.id)).map((asset) => asset.id),
      }));

    if (candidates.length === 0) {
      return new Map();
    }

    try {
      return (await this.duplicateRepository.findMotionTransfers(userId, candidates)) ?? new Map();
    } catch {
      return new Map();
    }
  }

  private async loadKeepSuggestionOptions(
    auth: AuthDto,
    groups: Array<{ assets: MapAsset[] }>,
    editedIds: Set<string> | undefined,
  ): Promise<SuggestDuplicateOptions> {
    if (groups.length === 0) {
      return {};
    }

    const metadata = (await this.userRepository.getMetadata(auth.user.id)) ?? [];
    const rules = getPreferences(metadata).duplicates.keepRules;
    const options: SuggestDuplicateOptions = { rules, editedIds };

    if (rules.includes('inAlbum')) {
      const ids = groups.flatMap((group) => group.assets.map((asset) => asset.id));
      const albumMap = await this.albumRepository.getByAssetIds(auth.user.id, ids);
      options.inAlbumIds = new Set(
        albumMap
          .entries()
          .filter(([, albumIds]) => albumIds.length > 0)
          .map(([id]) => id),
      );
    }

    return options;
  }

  private async resolveSingleGroup(auth: AuthDto, group: DuplicateResolveGroupDto): Promise<BulkIdResponseDto> {
    const lifecycleJob: JobOf<JobName.DuplicateResolutionLifecycle> = {
      id: randomUUID(),
      userId: auth.user.id,
      sidecarIds: [],
      lockedIds: [],
      trashIds: [],
      force: false,
    };

    const outcome = await this.duplicateRepository.withResolutionLock(group.duplicateId, async (tx) => {
      const innerOutcome = await this.applyGroupResolution(auth, group, lifecycleJob);
      if (innerOutcome.success && hasLifecycleWork(lifecycleJob)) {
        await this.jobRepository.queueInTransaction(tx, {
          name: JobName.DuplicateResolutionLifecycle,
          data: lifecycleJob,
        });
      }
      return innerOutcome;
    });

    if (outcome.success && hasLifecycleWork(lifecycleJob)) {
      try {
        await queueExecution.exit(() => this.handleResolutionLifecycle(lifecycleJob));
        await this.jobRepository.removeJob(JobName.DuplicateResolutionLifecycle, lifecycleJob.id);
      } catch {
        this.logger.warn('Duplicate resolution committed; lifecycle work retained for retry');
      }
    }

    return outcome;
  }

  private async applyGroupResolution(
    auth: AuthDto,
    group: DuplicateResolveGroupDto,
    lifecycleJob: JobOf<JobName.DuplicateResolutionLifecycle>,
  ): Promise<BulkIdResponseDto> {
    const { duplicateId, keepAssetIds, trashAssetIds } = group;
    await this.requireAccess({ auth, permission: Permission.DuplicateDelete, ids: [duplicateId] });

    const existingGroup = await this.duplicateRepository.get(duplicateId, this.hiddenQueryOptions(auth));
    if (!existingGroup) {
      return { id: duplicateId, success: false, error: BulkIdErrorReason.NOT_FOUND };
    }

    const memberIds = new Set(existingGroup.assets.map((asset) => asset.id));
    const partitionError = this.validateGroupPartition(duplicateId, memberIds, keepAssetIds, trashAssetIds);
    if (partitionError) {
      return partitionError;
    }

    if (trashAssetIds.length > 0) {
      const deletable = await this.checkAccess({
        auth,
        permission: Permission.AssetDelete,
        ids: trashAssetIds,
      });
      if (deletable.size !== trashAssetIds.length) {
        return {
          id: duplicateId,
          success: false,
          error: BulkIdErrorReason.NO_PERMISSION,
          errorMessage: 'No permission to delete assets',
        };
      }
    }

    let motionTransferId: string | undefined;
    if (keepAssetIds.length > 0) {
      const editedTrash = await this.assetDevelopRepository.getAssetIdsWithHistory(trashAssetIds);
      const hasLivePhoto = existingGroup.assets.some((asset) => asset.livePhotoVideoId);
      motionTransferId =
        keepAssetIds.length === 1 && hasLivePhoto
          ? await this.duplicateRepository.findMotionTransfer(auth.user.id, keepAssetIds[0], trashAssetIds)
          : undefined;

      const prospectiveAssets = existingGroup.assets.map((asset) =>
        motionTransferId && keepAssetIds.includes(asset.id) ? { ...asset, livePhotoVideoId: motionTransferId } : asset,
      );
      const damagedIds = await this.duplicateRepository.getDamagedIds([...memberIds]);
      const disposalReasons = duplicateDisposalReasons(prospectiveAssets, keepAssetIds, editedTrash, damagedIds);
      if (disposalReasons.length > 0) {
        const errorMessage = disposalReasons.includes('damaged-keeper')
          ? DUPLICATE_DISPOSAL_REFUSALS.damagedKeeper
          : DUPLICATE_DISPOSAL_REFUSALS.protectedCopy;
        return {
          id: duplicateId,
          success: false,
          error: BulkIdErrorReason.VALIDATION,
          errorMessage,
        };
      }
    }

    // Whichever copies stay, a private note on one that goes is not lost with it. Several stay as they are, so a note
    // that needs the PIN may have nowhere to go; nothing has been changed yet then.
    if (keepAssetIds.length > 1 && !(await this.assetRepository.carryNotes(trashAssetIds, keepAssetIds))) {
      return {
        id: duplicateId,
        success: false,
        error: BulkIdErrorReason.VALIDATION,
        errorMessage: LOCKED_NOTE_MESSAGE,
      };
    }

    if (motionTransferId) {
      const updatable = await this.checkAccess({
        auth,
        permission: Permission.AssetUpdate,
        ids: keepAssetIds,
      });
      if (!updatable.has(keepAssetIds[0])) {
        return { id: duplicateId, success: false, error: BulkIdErrorReason.NO_PERMISSION };
      }
      await this.assetRepository.update({ id: keepAssetIds[0], livePhotoVideoId: motionTransferId });
    }

    if (keepAssetIds.length === 1 && trashAssetIds.length > 0) {
      await this.mergeMetadataIntoKeeper(auth, existingGroup.assets, [...memberIds], keepAssetIds, lifecycleJob);
      // The keeper is Locked by now when a copy was. A copy only hidden by a Locked rule may have left it open: then
      // the keeper is locked, as for any other Locked copy, before it takes the note.
      if (!(await this.assetRepository.carryNotes(trashAssetIds, keepAssetIds))) {
        await this.assetRepository.updateAll(keepAssetIds, { visibility: AssetVisibility.Locked });
        lifecycleJob.lockedIds = keepAssetIds;
        await this.assetRepository.carryNotes(trashAssetIds, keepAssetIds);
      }
    } else if (keepAssetIds.length > 0) {
      await this.assetRepository.updateAll(keepAssetIds, { duplicateId: null });
    }

    if (trashAssetIds.length > 0) {
      const { trash } = await this.getConfig({ withCache: true });
      const forceDelete = !trash.enabled;
      const now = new Date();

      await this.assetRepository.updateAll(trashAssetIds, {
        deletedAt: now,
        status: forceDelete ? AssetStatus.Deleted : AssetStatus.Trashed,
        duplicateId: null,
      });

      if (keepAssetIds.length === 1) {
        lifecycleJob.successor = { keptId: keepAssetIds[0], trashedAt: now.toISOString() };
      }
      lifecycleJob.trashIds = trashAssetIds;
      lifecycleJob.force = forceDelete;
    }

    return { id: duplicateId, success: true };
  }

  private validateGroupPartition(
    duplicateId: string,
    memberIds: Set<string>,
    keepIds: string[],
    trashIds: string[],
  ): BulkIdResponseDto | undefined {
    const unknown = [...keepIds, ...trashIds].filter((id) => !memberIds.has(id));
    if (unknown.length > 0) {
      return {
        id: duplicateId,
        success: false,
        error: BulkIdErrorReason.NOT_FOUND,
        errorMessage: 'One or more assetIds are not part of this duplicate group',
      };
    }

    for (const memberId of memberIds) {
      if (keepIds.includes(memberId) && trashIds.includes(memberId)) {
        return {
          id: duplicateId,
          success: false,
          error: BulkIdErrorReason.VALIDATION,
          errorMessage: 'An asset cannot be in both keepAssetIds and trashAssetIds',
        };
      }
    }

    for (const memberId of memberIds) {
      if (!keepIds.includes(memberId) && !trashIds.includes(memberId)) {
        return {
          id: duplicateId,
          success: false,
          error: BulkIdErrorReason.VALIDATION,
          errorMessage: 'Every asset must be in either keepAssetIds or trashAssetIds',
        };
      }
    }

    return undefined;
  }

  private async mergeMetadataIntoKeeper(
    auth: AuthDto,
    groupAssets: MapAsset[],
    memberIds: string[],
    keepAssetIds: string[],
    lifecycleJob: JobOf<JobName.DuplicateResolutionLifecycle>,
  ): Promise<void> {
    const albumMembership = await this.albumRepository.getByAssetIds(auth.user.id, memberIds);
    const plan = computeMergedMetadata(groupAssets, albumMembership);

    if (plan.albumIds.length > 0) {
      const allowedAlbums = await this.checkAccess({
        auth,
        permission: Permission.AlbumAssetCreate,
        ids: plan.albumIds,
      });
      const shareableKeepers = await this.checkAccess({
        auth,
        permission: Permission.AssetShare,
        ids: keepAssetIds,
      });

      if (allowedAlbums.size > 0 && shareableKeepers.size > 0) {
        const pairs = [...allowedAlbums].flatMap((albumId) =>
          [...shareableKeepers].map((assetId) => ({ albumId, assetId })),
        );
        // passed on after the commit: a copy job that ran before it would not see the item in the album
        const placed = await this.albumRepository.addAssetIdsToAlbums(pairs);
        lifecycleJob.placed = placed;
        // with the merge itself, so a sync of a followed album can't take the item out before the job runs
        const albumIds = placed.map(({ albumId }) => albumId);
        await this.partnerOriginRepository.markOverridden('album', albumIds, [AlbumOriginField.Membership]);
      }
    }

    let exifPayload: MergedMetadataPlan['exifFields'] & { tags?: string[] } = plan.exifFields;

    if (plan.tagIds.length > 0) {
      const allowedTags = await this.checkAccess({
        auth,
        permission: Permission.TagAsset,
        ids: plan.tagIds,
      });

      if (allowedTags.size > 0) {
        const tagIdList = [...allowedTags];
        await Promise.all(keepAssetIds.map((assetId) => this.tagRepository.replaceAssetTags(assetId, tagIdList)));
        exifPayload = { ...plan.exifFields, tags: plan.tagValues };
      }
    }

    const modifiedExif = Object.keys(plan.exifFields).length > 0;
    const modifiedTags = plan.tagIds.length > 0;

    if (Object.keys(exifPayload).length > 0) {
      await this.assetRepository.updateAllExif(keepAssetIds, exifPayload);
    }

    if (modifiedExif || modifiedTags) {
      lifecycleJob.sidecarIds = keepAssetIds;
    }

    await this.assetRepository.updateAll(keepAssetIds, { duplicateId: null, ...plan.assetFields });
    if (plan.assetFields.visibility === AssetVisibility.Locked) {
      lifecycleJob.lockedIds = keepAssetIds;
    }
  }

  private async detectAndRecordDuplicates(
    assetId: string,
    duplicateConfig: SystemConfig['machineLearning']['duplicateDetection'],
  ): Promise<JobStatus> {
    const activeTx = publicationTransaction.getStore();
    if (activeTx) {
      const ownerRow = await activeTx
        .selectFrom('asset')
        .select('ownerId')
        .where('id', '=', assetId)
        .executeTakeFirst();
      if (ownerRow) {
        await lockDuplicateOwner(activeTx, ownerRow.ownerId);
      }
    }

    const asset = await this.assetJobRepository.getForSearchDuplicatesJob(assetId);
    if (!asset) {
      this.logger.error(`Asset ${assetId} not found`);
      return JobStatus.Failed;
    }

    const ineligibleStatus = this.checkAssetEligibility(assetId, asset);
    if (ineligibleStatus !== undefined) {
      return ineligibleStatus;
    }

    let matches = await this.duplicateRepository.search({
      assetId: asset.id,
      embedding: asset.embedding!,
      maxDistance: duplicateConfig.maxDistance,
      type: asset.type,
      userIds: [asset.ownerId],
    });

    if (asset.type === AssetType.Video) {
      const refined = await this.matchVideoDuplicates(asset, matches, duplicateConfig);
      if (refined === 'pending') {
        return JobStatus.Success;
      }
      matches = refined;
    }

    let touchedAssetIds = [asset.id];
    if (matches.length > 0) {
      const suffix = matches.length === 1 ? '' : 's';
      this.logger.debug(`Found ${matches.length} duplicate${suffix} for asset ${asset.id}`);
      touchedAssetIds = await this.mergeDuplicateMatches(asset, matches);
    } else if (asset.duplicateId) {
      this.logger.debug(`No duplicates found for asset ${asset.id}, removing duplicateId`);
      await this.assetRepository.update({ id: asset.id, duplicateId: null });
    }

    const timestamp = new Date();
    await this.assetRepository.upsertJobStatus(
      ...touchedAssetIds.map((id) => ({ assetId: id, duplicatesDetectedAt: timestamp })),
    );

    return JobStatus.Success;
  }

  private checkAssetEligibility(
    assetId: string,
    asset: {
      stackId: string | null;
      deletedAt: Date | null;
      visibility: AssetVisibility;
      embedding: unknown;
    },
  ): JobStatus | undefined {
    if (asset.stackId) {
      this.logger.debug(`Asset ${assetId} is part of a stack, skipping`);
      return JobStatus.Skipped;
    }
    if (asset.deletedAt) {
      this.logger.debug(`Asset ${assetId} is in the trash, skipping`);
      return JobStatus.Skipped;
    }
    if (asset.visibility === AssetVisibility.Hidden) {
      this.logger.debug(`Asset ${assetId} is not visible, skipping`);
      return JobStatus.Skipped;
    }
    if (asset.visibility === AssetVisibility.Locked) {
      this.logger.debug(`Asset ${assetId} is locked, skipping`);
      return JobStatus.Skipped;
    }
    if (!asset.embedding) {
      this.logger.debug(`Asset ${assetId} is missing embedding`);
      return jobFailed('This photo has not been prepared for search yet, so it cannot be compared');
    }
    return undefined;
  }

  private async matchVideoDuplicates(
    asset: { id: string; ownerId: string },
    clipCandidates: AssetDuplicateResult[],
    duplicateConfig: SystemConfig['machineLearning']['duplicateDetection'],
  ): Promise<AssetDuplicateResult[] | 'pending'> {
    const { enabled, minMatchFraction, maxHashDistance } = duplicateConfig.enhancedVideo;
    if (!enabled) {
      return clipCandidates;
    }

    const [ownFingerprint] = await this.duplicateRepository.getVideoFingerprints([asset.id]);
    if (!ownFingerprint) {
      await this.jobRepository.queue({ name: JobName.AssetVideoFingerprint, data: { id: asset.id } });
      return 'pending';
    }

    const hashCandidates = await this.duplicateRepository.searchVideoFingerprints({
      assetId: asset.id,
      hashes: middleFrameHashes(ownFingerprint),
      maxBits: maxHashDistance,
      userIds: [asset.ownerId],
    });

    const uniqueByAssetId = new Map<string, AssetDuplicateResult>();
    for (const match of [...hashCandidates, ...clipCandidates]) {
      uniqueByAssetId.set(match.assetId, match);
    }
    const combinedCandidates = uniqueByAssetId.values().toArray();

    const fetchedFingerprints = await this.duplicateRepository.getVideoFingerprints(
      combinedCandidates.map((candidate) => candidate.assetId),
    );
    const fingerprintById = new Map(fetchedFingerprints.map((fp) => [fp.assetId, fp]));

    const missingFingerprints = combinedCandidates.filter((c) => !fingerprintById.has(c.assetId));
    if (missingFingerprints.length > 0) {
      await this.jobRepository.queueAll(
        missingFingerprints.map((c) => ({ name: JobName.AssetVideoFingerprint, data: { id: c.assetId } })),
      );
    }

    const verified = combinedCandidates.filter((candidate) => {
      const peer = fingerprintById.get(candidate.assetId);
      if (!peer) {
        return false;
      }
      return compareVideoFingerprints(ownFingerprint, peer, {
        maxBits: maxHashDistance,
        minMatchFraction,
      }).isDuplicate;
    });

    return verified.length === 0 && missingFingerprints.length > 0 ? 'pending' : verified;
  }

  private async mergeDuplicateMatches(
    anchor: { id: string; duplicateId: string | null },
    matches: AssetDuplicateResult[],
  ): Promise<string[]> {
    let resolvedGroupId = anchor.duplicateId;
    const absorbedGroupIds = new Set<string>();
    const reassignedAssetIds: string[] = [];

    for (const match of matches) {
      resolvedGroupId ??= match.duplicateId || null;
      if (resolvedGroupId === null || match.duplicateId !== resolvedGroupId) {
        reassignedAssetIds.push(match.assetId);
        if (match.duplicateId) {
          absorbedGroupIds.add(match.duplicateId);
        }
      }
    }

    resolvedGroupId ??= this.cryptoRepository.randomUUID();
    reassignedAssetIds.push(anchor.id);

    await this.duplicateRepository.merge({
      targetId: resolvedGroupId,
      assetIds: reassignedAssetIds,
      sourceIds: [...absorbedGroupIds],
    });

    return reassignedAssetIds;
  }

  private hiddenQueryOptions(auth: AuthDto) {
    return getHiddenContentQueryOptions(auth);
  }
}
