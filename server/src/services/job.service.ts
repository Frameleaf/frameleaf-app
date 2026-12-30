import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type {
  JobRunFailureActionDto,
  JobRunFailureActionResponseDto,
  JobRunFailuresDto,
  JobRunItemPageDto,
  JobRunItemSearchDto,
  JobRunPageDto,
  JobRunSearchDto,
} from 'src/dtos/job-run.dto.js';
import type { JobCreateDto } from 'src/dtos/job.dto.js';
import type { RunFailureCause } from 'src/queue/run-failure-cause.js';
import type { ArgOf, ArgsOf } from 'src/repositories/event.repository.js';
import type { JobItem } from 'src/types.js';
import { EYE_SCORE_VERSION } from 'src/constants.js';
import { OnEvent } from 'src/decorators.js';
import { mapAsset } from 'src/dtos/asset-response.dto.js';
import { mapJobRun } from 'src/dtos/job-run.dto.js';
import {
  AssetType,
  AssetVisibility,
  FrameleafWorker,
  IntegrityReport,
  JobName,
  JobStatus,
  LibraryScope,
  ManualJobName,
  QueueName,
} from 'src/enum.js';
import {
  afterJobCommit,
  jobFailureReason,
  jobHandedToCare,
  publishJobResult,
  queueExecution,
} from 'src/queue/context.js';
import { workerMetrics } from 'src/repositories/metrics.repository.js';
import { markHiddenByRules } from 'src/services/base/locked-assets.helper.js';
import { BaseService } from 'src/services/base.service.js';
import { hexOrBufferToBase64 } from 'src/utils/bytes.js';
import { getHiddenContentQueryOptions, getOthersRulesQueryOptions } from 'src/utils/hidden-content.js';
import { deferForLockedKey } from 'src/utils/locked-read.js';
import { getLockedVisibilityOptions } from 'src/utils/locked-visibility.js';
import { effectiveVisibilityOf, isLockedRow } from 'src/utils/locked.js';
import {
  isFacialRecognitionEnabled,
  isImageDescriptionEnabled,
  isNsfwDetectionEnabled,
  isOcrEnabled,
  isSmartSearchEnabled,
} from 'src/utils/misc.js';
import { unfinishedProcessing } from 'src/utils/unfinished-processing.js';

type MappableAsset = Parameters<typeof mapAsset>[0];

/** Maps an asset for its owner's sessions so per-viewer fields such as favorite state resolve accurately. */
const mapAssetForOwner = (asset: MappableAsset) =>
  mapAsset(asset, { auth: { user: { id: asset.ownerId } } as AuthDto });

/** FL-1349: allowed review-sheet actions per failure cause; missing/damaged files route to Library care. */
const ALLOWED_FAILURE_CAUSES: Record<'retry' | 'stop', readonly RunFailureCause[]> = {
  retry: ['drive', 'other'],
  stop: ['unsupported'],
};

/** Names older apps may still send, with the reason each is refused. */
const RETIRED_MANUAL_JOBS = new Map<ManualJobName, string>([
  // FL-413: per-account deduplication was retired in favor of automatic identical-file merging.
  [ManualJobName.PhysicalDeduplicationDryRun, 'Replaced by identical-files-check'],
  [ManualJobName.PhysicalDeduplicationApply, 'Replaced by identical-files-check'],
  // FL-2465: a missing or damaged file may still come back, so no list moves its photos to Trash at once.
  [ManualJobName.IntegrityMissingFilesDeleteAll, 'Photos are moved to Trash one at a time'],
  [ManualJobName.IntegrityChecksumFilesDeleteAll, 'Photos are moved to Trash one at a time'],
]);

const MANUAL_JOB_MAP = new Map<ManualJobName, () => JobItem>([
  [ManualJobName.TagCleanup, () => ({ name: JobName.TagCleanup })],
  [ManualJobName.PersonCleanup, () => ({ name: JobName.PersonCleanup })],
  [ManualJobName.UserCleanup, () => ({ name: JobName.UserDeleteCheck })],
  [ManualJobName.MemoryCleanup, () => ({ name: JobName.MemoryCleanup })],
  [ManualJobName.MemoryCreate, () => ({ name: JobName.MemoryGenerate })],
  [ManualJobName.BackupDatabase, () => ({ name: JobName.DatabaseBackup })],
  [ManualJobName.AnalyticsCollect, () => ({ name: JobName.AnalyticsCollect })],
  [ManualJobName.BestPhotosBackfill, () => ({ name: JobName.BestPhotosScoreQueueAll, data: { force: true } })],
  [ManualJobName.HolidayMessagePrepare, () => ({ name: JobName.HolidayMessagePrepare, data: { force: true } })],
  [ManualJobName.IdenticalFilesCheck, () => ({ name: JobName.IdenticalFilesCheck })],
  [ManualJobName.IntegrityMissingFiles, () => ({ name: JobName.IntegrityMissingFilesQueueAll })],
  // FL-2054: manual checks mark their findings as user-initiated.
  [
    ManualJobName.IntegrityUntrackedFiles,
    () => ({
      name: JobName.IntegrityUntrackedFilesQueueAll,
      data: { manual: true },
    }),
  ],
  [
    ManualJobName.IntegrityChecksumFiles,
    () => ({
      name: JobName.IntegrityChecksumFiles,
      data: { manual: true },
    }),
  ],
  [
    ManualJobName.IntegrityMissingFilesRefresh,
    () => ({
      name: JobName.IntegrityMissingFilesQueueAll,
      data: { refreshOnly: true },
    }),
  ],
  [
    ManualJobName.IntegrityUntrackedFilesRefresh,
    () => ({
      name: JobName.IntegrityUntrackedFilesQueueAll,
      data: { refreshOnly: true },
    }),
  ],
  [
    ManualJobName.IntegrityChecksumFilesRefresh,
    () => ({
      name: JobName.IntegrityChecksumFiles,
      data: { refreshOnly: true },
    }),
  ],
  [
    ManualJobName.IntegrityUntrackedFilesDeleteAll,
    () => ({
      name: JobName.IntegrityDeleteReportType,
      data: { type: IntegrityReport.UntrackedFile },
    }),
  ],
]);

const resolveManualJob = (dto: JobCreateDto): JobItem => {
  const retired = RETIRED_MANUAL_JOBS.get(dto.name);
  if (retired) {
    throw new BadRequestException(retired);
  }

  const factory = MANUAL_JOB_MAP.get(dto.name);
  if (!factory) {
    throw new BadRequestException('Invalid job name');
  }

  return factory();
};

const buildRealtimeAssetPayload = (asset: {
  id: string;
  ownerId: string;
  originalFileName: string;
  thumbhash: Buffer | string | null;
  checksum: Buffer | string;
  fileCreatedAt: Date;
  fileModifiedAt: Date;
  createdAt: Date;
  localDateTime: Date;
  duration: number | null;
  type: AssetType;
  deletedAt: Date | null;
  isFavorite: boolean;
  visibility: AssetVisibility;
  isLocked?: boolean;
  livePhotoVideoId: string | null;
  stackId: string | null;
  libraryId: string | null;
  width: number | null;
  height: number | null;
  isEdited: boolean;
}) => ({
  id: asset.id,
  ownerId: asset.ownerId,
  originalFileName: asset.originalFileName,
  thumbhash: asset.thumbhash ? hexOrBufferToBase64(asset.thumbhash) : null,
  checksum: hexOrBufferToBase64(asset.checksum),
  fileCreatedAt: asset.fileCreatedAt,
  fileModifiedAt: asset.fileModifiedAt,
  createdAt: asset.createdAt,
  localDateTime: asset.localDateTime,
  duration: asset.duration,
  type: asset.type,
  deletedAt: asset.deletedAt,
  isFavorite: asset.isFavorite,
  visibility: effectiveVisibilityOf(asset),
  livePhotoVideoId: asset.livePhotoVideoId,
  stackId: asset.stackId,
  libraryId: asset.libraryId,
  width: asset.width,
  height: asset.height,
  isEdited: asset.isEdited,
});

const buildRealtimeExifPayload = (exif: NonNullable<MappableAsset['exifInfo']>) => ({
  assetId: exif.assetId,
  description: exif.description,
  exifImageWidth: exif.exifImageWidth,
  exifImageHeight: exif.exifImageHeight,
  fileSizeInByte: exif.fileSizeInByte,
  orientation: exif.orientation,
  dateTimeOriginal: exif.dateTimeOriginal ? new Date(exif.dateTimeOriginal) : null,
  modifyDate: exif.modifyDate ? new Date(exif.modifyDate) : null,
  timeZone: exif.timeZone,
  latitude: exif.latitude,
  longitude: exif.longitude,
  projectionType: exif.projectionType,
  city: exif.city,
  state: exif.state,
  country: exif.country,
  make: exif.make,
  model: exif.model,
  lensModel: exif.lensModel,
  fNumber: exif.fNumber,
  focalLength: exif.focalLength,
  iso: exif.iso,
  exposureTime: exif.exposureTime,
  profileDescription: exif.profileDescription,
  rating: exif.rating,
  fps: exif.fps,
});

const canTriggerFollowUps = (job: JobItem, outcome: JobStatus | undefined): outcome is JobStatus => {
  if (typeof outcome !== 'string') {
    return false;
  }
  if (outcome !== JobStatus.Success && outcome !== JobStatus.Skipped) {
    return false;
  }
  return !(job.name === JobName.AssetVideoFingerprint && outcome === JobStatus.Skipped);
};

@Injectable()
export class JobService extends BaseService {
  async getRuns({ take, skip, foldNightly }: JobRunSearchDto): Promise<JobRunPageDto> {
    const folded = foldNightly ?? false;
    const rows = await this.jobRepository.listRuns(take + 1, skip, folded);
    // FL-1430: first page of Recent work includes Library care's latest file check summary.
    const latestFileCheck = foldNightly && skip === 0 ? await this.jobRepository.recentFileCheck() : undefined;

    return {
      items: rows.slice(0, take).map((row) => mapJobRun(row)),
      hasNextPage: rows.length > take,
      ...(latestFileCheck && {
        fileCheck: {
          ...latestFileCheck,
          startedAt: latestFileCheck.startedAt.toISOString(),
          finishedAt: latestFileCheck.finishedAt?.toISOString() ?? null,
        },
      }),
    };
  }

  async getRunItems(runId: string, { take, skip }: JobRunItemSearchDto): Promise<JobRunItemPageDto> {
    const rows = await this.jobRepository.listRunItems(runId, take + 1, skip);
    if (!rows) {
      throw new NotFoundException('Job run not found');
    }

    return {
      items: rows.slice(0, take).map((entry) => ({
        id: entry.id,
        outcome: entry.outcome,
        stageTotals: entry.stageTotals,
        lastProgressAt: entry.lastProgressAt?.toISOString() ?? null,
        lastStage: entry.lastStage,
        reasons: entry.reasons,
      })),
      hasNextPage: rows.length > take,
    };
  }

  /**
   * FL-1349: summarizes remaining failures for a run grouped by cause while respecting
   * Library care privacy rules for samples and cross-account thumbnails.
   */
  async getRunFailures(auth: AuthDto, runId: string, foldNightly?: boolean): Promise<JobRunFailuresDto> {
    const visibilityOptions = {
      ...getHiddenContentQueryOptions(auth),
      ...getLockedVisibilityOptions(auth),
      ...getOthersRulesQueryOptions(auth),
    };
    const summary = await this.jobRepository.reviewRunFailures(runId, visibilityOptions, foldNightly ?? false);
    if (!summary) {
      throw new NotFoundException('Job run not found');
    }

    return {
      photos: summary.photos,
      countsPhotos: summary.countsPhotos,
      causes: summary.causes.map((group) => ({
        cause: group.cause,
        count: group.count,
        stopped: group.stopped,
        repaired: group.repaired,
        libraries: group.libraries,
        queues: group.queues as QueueName[],
        message: group.message,
        samples: group.samples.map((sample) => ({
          assetId: sample.assetId,
          fileName: sample.fileName,
          ownerName: sample.ownerName,
          pictureAllowed: sample.ownerId === auth.user.id,
        })),
      })),
      ...(foldNightly && { superseded: summary.superseded }),
    };
  }

  /** FL-1349: retries transient failures or stops unsupported items for a job run. */
  async actOnRunFailures(
    runId: string,
    { cause, action }: JobRunFailureActionDto,
    foldNightly?: boolean,
  ): Promise<JobRunFailureActionResponseDto> {
    if (!ALLOWED_FAILURE_CAUSES[action].includes(cause)) {
      throw new BadRequestException(`Photos left over for this reason can't be handled with ${action}`);
    }

    const affected = await this.jobRepository.actOnRunFailures(runId, cause, action, foldNightly ?? false);
    if (affected === undefined) {
      throw new NotFoundException('Job run not found');
    }

    return { count: affected };
  }

  /** Releases held work on a run once eligible; imports must be activated first. */
  async releaseRun(runId: string): Promise<void> {
    const status = await this.jobRepository.releaseRun(runId);
    if (status === 'not_found') {
      throw new NotFoundException('Job run not found');
    }
    if (status === 'import_not_activated') {
      throw new BadRequestException("This import hasn't finished yet; its work can be released once it has");
    }
  }

  async create(dto: JobCreateDto): Promise<void> {
    await this.jobRepository.queue(resolveManualJob(dto));
  }

  /** FL-2104: notifies open pages when a develop revision becomes the active asset picture. */
  @OnEvent({
    name: 'AssetDevelopCurrentChanged',
    priority: 100,
    workers: [FrameleafWorker.Api, FrameleafWorker.Microservices],
  })
  async onDevelopCurrentChanged({ assetId }: ArgOf<'AssetDevelopCurrentChanged'>): Promise<void> {
    const record = await this.assetRepository.getById(assetId);
    if (record) {
      await this.notifyAssetsUpdated([assetId], record.ownerId);
    }
  }

  @OnEvent({ name: 'JobRun' })
  async onJobRun(...[queueName, job]: ArgsOf<'JobRun'>): Promise<void> {
    try {
      await this.eventRepository.emit('JobStart', queueName, job);
      const outcome = await this.jobRepository.run(job);

      // Explicit Failed status always propagates as a durable failure.
      if (outcome === JobStatus.Failed) {
        await this.notifyVideoEditFailureIfApplicable(job);
        throw new Error(jobFailureReason());
      }

      await this.jobRepository.collectFollowups(() => this.handleJobSucceeded(job, outcome));
    } catch (error: unknown) {
      // FL-721: waiting on a Locked key converts into a deferral.
      deferForLockedKey(error);

      // Dependency deferrals are tracked by the queue rather than reported as failures.
      if (!queueExecution.getStore()?.dependencyReason) {
        workerMetrics?.observeJob(job.name, 'failed');
        await this.emitJobErrorSafely(job, error);
      }
      throw error;
    } finally {
      try {
        await afterJobCommit(() => this.eventRepository.emit('JobComplete', queueName, job));
      } catch {
        this.logger.warn(`Unable to notify completion of ${job.name}`);
      }
    }
  }

  private async notifyVideoEditFailureIfApplicable(job: JobItem): Promise<void> {
    if (job.name !== JobName.AssetVideoEditGeneration) {
      return;
    }

    const asset = await this.assetRepository.getById(job.data.id);
    if (!asset) {
      return;
    }

    const audience = await this.getOwnAssetAudience(asset.ownerId, [asset]);
    this.websocketRepository.clientSend(
      'VideoEditVersionFailedV1',
      audience.withheld.has(asset.id) ? audience.elevatedSessionIds : asset.ownerId,
      {
        assetId: asset.id,
        versionId: job.data.versionId ?? null,
      },
    );
  }

  /** Emits JobError without letting a listener error mask the original handler error. */
  private async emitJobErrorSafely(job: JobItem, error: unknown): Promise<void> {
    try {
      await this.eventRepository.emit('JobError', { job, error });
    } catch (listenerError: unknown) {
      const stack = listenerError instanceof Error ? listenerError.stack : undefined;
      this.logger.error(`Unable to report the error of job ${job.name}: ${listenerError}`, stack);
    }
  }

  private async handleJobSucceeded(job: JobItem, outcome: JobStatus | undefined): Promise<void> {
    try {
      await afterJobCommit(async () => {
        if (outcome === JobStatus.Success || outcome === undefined) {
          workerMetrics?.observeJob(job.name, 'completed');
        }
        await this.eventRepository.emit('JobSuccess', { job, response: outcome });
      });
    } catch {
      this.logger.error(`Unable to notify success of ${job.name}`);
    }

    if (canTriggerFollowUps(job, outcome)) {
      await this.dispatchFollowUpJobs(job, outcome);
    }
  }

  /** Broadcasts edit settlement details to the owner's eligible sessions. */
  private async broadcastAssetEditReady(assetId: string) {
    const asset = await this.assetRepository.getById(assetId);
    if (!asset) {
      return;
    }
    if (asset.libraryScope === LibraryScope.Design) {
      return asset;
    }

    const editPayload = await this.assetEditRepository.getWithSyncInfo(assetId);
    // FL-1767: Locked items are delivered strictly to the owner's unlocked sessions.
    const audience = await this.getOwnAssetAudience(asset.ownerId, [asset]);
    this.sendOwnAssetEvent(audience, 'AssetEditReadyV2', asset.id, {
      asset: buildRealtimeAssetPayload(asset),
      edit: editPayload,
    });

    return asset;
  }

  /** Evaluates and enqueues any remaining unfinished processing steps after commit. */
  private async enqueueUnfinishedFollowups(assetId: string, includeThumbnails: boolean): Promise<void> {
    const config = await this.getConfig({ withCache: true });
    if (!config.nightlyTasks.reprocessUnfinished) {
      return;
    }

    const { selections, options } = unfinishedProcessing(config);
    const { thumbnails, video, search, faces, text } = selections;
    const candidateSteps = includeThumbnails ? [thumbnails, video, search, faces, text] : [video, search, faces, text];

    await publishJobResult(async () => {
      const followUps: JobItem[] = [];
      for (const [jobName, enabled] of candidateSteps) {
        if (!enabled) {
          continue;
        }
        const queue = this.jobRepository.getQueueName(jobName);
        const match = await this.assetJobRepository
          .selectionForUnfinished(jobName, { ...options, queue })
          .where('asset.id', '=', assetId)
          .executeTakeFirst();
        if (match) {
          const data =
            jobName === JobName.AssetGenerateThumbnails ? { id: assetId, reconcileUnfinished: true } : { id: assetId };
          followUps.push({ name: jobName, data });
        }
      }

      await this.jobRepository.queueAll(followUps);
    });
  }

  private async dispatchFollowUpJobs(job: JobItem, outcome: JobStatus): Promise<void> {
    switch (job.name) {
      case JobName.SidecarCheck: {
        await this.jobRepository.queue({ name: JobName.AssetExtractMetadata, data: job.data });
        break;
      }

      case JobName.SidecarWrite: {
        if (!job.data.facesOnly && outcome === JobStatus.Success) {
          await this.jobRepository.queue({
            name: JobName.AssetExtractMetadata,
            data: { id: job.data.id, source: 'sidecar-write' },
          });
        }
        break;
      }

      case JobName.AssetMetadataPostprocess: {
        if (job.data.reconcileUnfinished && outcome === JobStatus.Success) {
          await this.enqueueUnfinishedFollowups(job.data.id, true);
        }
        break;
      }

      case JobName.StorageTemplateMigrationSingle: {
        if (job.data.source === 'upload' || job.data.source === 'copy') {
          if (await this.assetRepository.getForOnDemandThumbnail(job.data.id)) {
            await this.handleThumbnailsGenerated(job.data, JobStatus.Skipped);
          } else {
            await this.jobRepository.queue({ name: JobName.AssetGenerateThumbnails, data: job.data });
          }
        }
        break;
      }

      case JobName.PersonGenerateThumbnail: {
        const { ownerId, personGroupId } = job.data;
        await afterJobCommit(() => {
          this.websocketRepository.clientSend('on_person_thumbnail', ownerId, personGroupId);
          return Promise.resolve();
        });
        break;
      }

      case JobName.AssetEditThumbnailGeneration: {
        await this.broadcastAssetEditReady(job.data.id);
        break;
      }

      case JobName.AssetEncodeVideo: {
        // FL-650: seek-bar filmstrips are derived from the encoded playback asset.
        await this.jobRepository.queue({ name: JobName.AssetWarmFilmstrip, data: { id: job.data.id } });
        break;
      }

      case JobName.AssetVideoEditGeneration: {
        await this.handleVideoEditSettled(job.data.id, job.data.versionId);
        break;
      }

      case JobName.AssetDevelopRender: {
        await afterJobCommit(async () => {
          const revision = await this.assetDevelopRepository.get(job.data.id);
          if (revision?.isCurrent) {
            await this.notifyAssetsUpdated([revision.assetId], revision.ownerId);
          }
        });
        break;
      }

      case JobName.AssetGenerateThumbnails: {
        await this.handleThumbnailsGenerated(job.data, outcome);
        break;
      }

      case JobName.SmartSearchPostprocess: {
        await this.handleSmartSearchPostprocessed(job.data.id, outcome);
        break;
      }

      case JobName.SmartSearch: {
        await this.handleSmartSearchFinished(job.data, outcome);
        break;
      }

      case JobName.AssetDetectFaces: {
        await this.handleFacesDetected(job.data.id, outcome);
        break;
      }

      case JobName.AssetVideoFingerprint: {
        await this.handleVideoFingerprinted(job.data.id);
        break;
      }

      default: {
        break;
      }
    }
  }

  private async handleVideoEditSettled(assetId: string, versionId?: string): Promise<void> {
    const asset = await this.broadcastAssetEditReady(assetId);
    if (!asset) {
      return;
    }

    // Export completions update history only; ready save/revert edits refresh subscribed viewers.
    const version = versionId ? await this.assetEditRepository.getVideoVersion(assetId, versionId) : undefined;
    const shouldBroadcastUpdate = !versionId || (version?.status === 'ready' && version.purpose !== 'export');
    if (!shouldBroadcastUpdate) {
      return;
    }

    const [hydrated] = await this.assetRepository.getByIdsWithAllRelationsButStacks([asset.id]);
    if (!hydrated) {
      return;
    }

    const audience = await this.getOwnAssetAudience(hydrated.ownerId, [hydrated]);
    const eventName = hydrated.libraryScope === LibraryScope.Design ? 'LibraryAssetUpdateV1' : 'on_asset_update';
    const enriched = await this.withNamedPlace(await this.withLandmarks(mapAssetForOwner(hydrated)), hydrated.ownerId);
    this.sendOwnAssetEvent(audience, eventName, hydrated.id, enriched);
  }

  @OnEvent({ name: 'OnDemandAssetReady' })
  async onOnDemandAssetReady(data: ArgOf<'OnDemandAssetReady'>): Promise<void> {
    await this.handleThumbnailsGenerated(data, JobStatus.Skipped);
  }

  private async handleThumbnailsGenerated(
    data: Extract<JobItem, { name: JobName.AssetGenerateThumbnails }>['data'],
    outcome: JobStatus,
  ): Promise<void> {
    // FL-2080: HDR side-copy completion notifies open viewers without re-announcing the upload.
    if (data.hdrCopies) {
      if (outcome === JobStatus.Success) {
        await afterJobCommit(async () => {
          const record = await this.assetRepository.getById(data.id);
          if (record) {
            const audience = await this.getOwnAssetAudience(record.ownerId, [record]);
            this.websocketRepository.clientSend(
              'AssetHdrReadyV1',
              audience.withheld.has(record.id) ? audience.elevatedSessionIds : record.ownerId,
              record.id,
            );
          }
        });
      }
      return;
    }

    // FL-1337: assets handed to Library care skip downstream work until repaired, while still announcing upload.
    const handedToCare = outcome === JobStatus.Skipped && jobHandedToCare();
    if (data.reconcileUnfinished && !handedToCare) {
      await this.enqueueUnfinishedFollowups(data.id, false);
    }
    if (!data.notify && data.source !== 'upload') {
      return;
    }

    const asset = await this.assetRepository.getById(data.id);
    if (!asset) {
      this.logger.warn(`Could not find asset ${data.id} after generating thumbnails`);
      return;
    }

    const { machineLearning } = await this.getConfig({ withCache: true });
    const nextJobs: JobItem[] = [];
    // FL-1359: non-picture assets (such as fonts) skip search, face detection, and OCR.
    const isVisualAsset = asset.type !== AssetType.Other;

    if (isVisualAsset && isSmartSearchEnabled(machineLearning)) {
      nextJobs.push({ name: JobName.SmartSearch, data });
    }
    if (isVisualAsset && asset.libraryScope !== LibraryScope.Design && isFacialRecognitionEnabled(machineLearning)) {
      nextJobs.push({ name: JobName.AssetDetectFaces, data });
    }
    if (isVisualAsset && isOcrEnabled(machineLearning)) {
      nextJobs.push({ name: JobName.Ocr, data });
    }

    // FL-1827: Best Photos scoring is paced separately via BestPhotosService.queueNextShare.
    if (asset.type === AssetType.Video) {
      nextJobs.push({ name: JobName.AssetEncodeVideo, data });
    }
    if (asset.type === AssetType.Image) {
      if (isImageDescriptionEnabled(machineLearning)) {
        nextJobs.push({ name: JobName.ImageDescription, data });
      } else if (isNsfwDetectionEnabled(machineLearning)) {
        nextJobs.push({ name: JobName.NsfwDetection, data });
      }
    }

    await this.jobRepository.queueAll(handedToCare ? [] : nextJobs);
    await afterJobCommit(() => this.announceUploadedAsset(data.id));
  }

  private async announceUploadedAsset(assetId: string): Promise<void> {
    const [asset] = await this.assetRepository.getByIdsWithAllRelationsButStacks([assetId]);
    if (!asset) {
      return;
    }

    const isTimelineOrArchive =
      asset.visibility === AssetVisibility.Timeline || asset.visibility === AssetVisibility.Archive;
    // FL-34: locked uploads remain isolated from standard timeline broadcasts.
    if (!isTimelineOrArchive || isLockedRow(asset) || asset.libraryScope === LibraryScope.Design) {
      return;
    }

    // FL-1767: uploads withheld by owner Locked rules target only unlocked sessions.
    const audience = await this.getOwnAssetAudience(asset.ownerId, [asset]);
    const withheld = audience.withheld.has(asset.id);
    const targetRoom = withheld ? audience.elevatedSessionIds : asset.ownerId;

    // FL-169: trashed uploads omit legacy on_upload_success so clients do not re-add them to timelines.
    if (!asset.deletedAt) {
      const uploaded = mapAssetForOwner(asset);
      this.websocketRepository.clientSend(
        'on_upload_success',
        targetRoom,
        withheld ? markHiddenByRules(uploaded) : uploaded,
      );
    }

    if (asset.exifInfo) {
      this.websocketRepository.clientSend('AssetUploadReadyV2', targetRoom, {
        asset: buildRealtimeAssetPayload(asset),
        exif: buildRealtimeExifPayload(asset.exifInfo),
      });
    }
  }

  private async handleSmartSearchPostprocessed(assetId: string, outcome: JobStatus): Promise<void> {
    if (outcome !== JobStatus.Success) {
      return;
    }

    // FL-58: queue pet recognition only when confirmed pets exist or stale detections need clearing.
    const asset = await this.assetRepository.getById(assetId);
    if (
      asset &&
      asset.libraryScope !== LibraryScope.Design &&
      (await this.assetJobRepository.hasPetRecognitionWork(asset.ownerId, asset.id))
    ) {
      await this.jobRepository.queue({ name: JobName.PetRecognition, data: { id: assetId } });
    }
  }

  private async handleSmartSearchFinished(
    data: Extract<JobItem, { name: JobName.SmartSearch }>['data'],
    outcome: JobStatus,
  ): Promise<void> {
    if (outcome !== JobStatus.Success) {
      return;
    }

    const asset = await this.assetRepository.getById(data.id);
    if (data.source !== 'upload') {
      return;
    }

    // FL-651: videos are fingerprinted before duplicate detection when enhanced video matching is enabled.
    const shouldFingerprint =
      asset?.type === AssetType.Video &&
      (await this.getConfig({ withCache: true })).machineLearning.duplicateDetection.enhancedVideo.enabled;

    await this.jobRepository.queue({
      name: shouldFingerprint ? JobName.AssetVideoFingerprint : JobName.AssetDetectDuplicates,
      data,
    });
  }

  private async handleFacesDetected(assetId: string, outcome: JobStatus): Promise<void> {
    const { machineLearning } = await this.getConfig({ withCache: true });
    const asset = await this.assetRepository.getById(assetId);

    // FL-863: defer unscored-face check until publishJobResult commits newly detected faces.
    if (
      asset &&
      asset.libraryScope !== LibraryScope.Design &&
      isFacialRecognitionEnabled(machineLearning) &&
      outcome === JobStatus.Success &&
      machineLearning.eyeScores.enabled
    ) {
      await publishJobResult(async () => {
        if (await this.personRepository.hasUnscoredFaces(assetId, EYE_SCORE_VERSION)) {
          await this.jobRepository.queue({ name: JobName.FaceEyeScore, data: { id: assetId } });
        }
      });
    }
  }

  private async handleVideoFingerprinted(assetId: string): Promise<void> {
    // FL-651: recheck both this video and any duplicate-group mates waiting on its fingerprint.
    const groupMates = await this.duplicateRepository.getGroupMateIds(assetId);
    const recheckJobs: JobItem[] = [
      { name: JobName.AssetDetectDuplicates, data: { id: assetId, recheckAfter: assetId } },
      ...groupMates.map((mateId) => ({
        name: JobName.AssetDetectDuplicates as const,
        data: { id: mateId, recheckAfter: assetId },
      })),
    ];

    await this.jobRepository.queueAll(recheckJobs);
  }
}
