import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { RunFailureCause } from 'src/queue/run-failure-cause.js';
import type { JobItem } from 'src/types.js';
import { EYE_SCORE_VERSION } from 'src/constants.js';
import { OnEvent } from 'src/decorators.js';
import { mapAsset } from 'src/dtos/asset-response.dto.js';
import {
  JobRunFailureActionDto,
  JobRunFailureActionResponseDto,
  JobRunFailuresDto,
  JobRunItemPageDto,
  JobRunItemSearchDto,
  JobRunPageDto,
  JobRunSearchDto,
  mapJobRun,
} from 'src/dtos/job-run.dto.js';
import { JobCreateDto } from 'src/dtos/job.dto.js';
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
import { type ArgOf, ArgsOf } from 'src/repositories/event.repository.js';
import { workerMetrics } from 'src/repositories/metrics.repository.js';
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

/** The event goes to the owner's own pages; without a viewer `mapAsset` reports every item as not a favorite. */
const forOwner = (asset: Parameters<typeof mapAsset>[0]) =>
  mapAsset(asset, { auth: { user: { id: asset.ownerId } } as AuthDto });

const asJobItem = (dto: JobCreateDto): JobItem => {
  switch (dto.name) {
    case ManualJobName.TagCleanup: {
      return { name: JobName.TagCleanup };
    }

    case ManualJobName.PersonCleanup: {
      return { name: JobName.PersonCleanup };
    }

    case ManualJobName.UserCleanup: {
      return { name: JobName.UserDeleteCheck };
    }

    case ManualJobName.MemoryCleanup: {
      return { name: JobName.MemoryCleanup };
    }

    case ManualJobName.MemoryCreate: {
      return { name: JobName.MemoryGenerate };
    }

    case ManualJobName.BackupDatabase: {
      return { name: JobName.DatabaseBackup };
    }

    case ManualJobName.AnalyticsCollect: {
      return { name: JobName.AnalyticsCollect };
    }

    case ManualJobName.BestPhotosBackfill: {
      return { name: JobName.BestPhotosScoreQueueAll, data: { force: true } };
    }

    case ManualJobName.PhysicalDeduplicationDryRun:
    case ManualJobName.PhysicalDeduplicationApply: {
      // FL-413: the per-account merge is retired; identical files merge automatically
      throw new BadRequestException('Replaced by identical-files-check');
    }

    case ManualJobName.IdenticalFilesCheck: {
      return { name: JobName.IdenticalFilesCheck };
    }

    case ManualJobName.IntegrityMissingFiles: {
      return { name: JobName.IntegrityMissingFilesQueueAll };
    }

    case ManualJobName.IntegrityUntrackedFiles: {
      // FL-2054: what it finds remembers that a person asked for the check
      return { name: JobName.IntegrityUntrackedFilesQueueAll, data: { manual: true } };
    }

    case ManualJobName.IntegrityChecksumFiles: {
      return { name: JobName.IntegrityChecksumFiles, data: { manual: true } };
    }

    case ManualJobName.IntegrityMissingFilesRefresh: {
      return { name: JobName.IntegrityMissingFilesQueueAll, data: { refreshOnly: true } };
    }

    case ManualJobName.IntegrityUntrackedFilesRefresh: {
      return { name: JobName.IntegrityUntrackedFilesQueueAll, data: { refreshOnly: true } };
    }

    case ManualJobName.IntegrityChecksumFilesRefresh: {
      return { name: JobName.IntegrityChecksumFiles, data: { refreshOnly: true } };
    }

    case ManualJobName.IntegrityMissingFilesDeleteAll: {
      return { name: JobName.IntegrityDeleteReportType, data: { type: IntegrityReport.MissingFile } };
    }

    case ManualJobName.IntegrityUntrackedFilesDeleteAll: {
      return { name: JobName.IntegrityDeleteReportType, data: { type: IntegrityReport.UntrackedFile } };
    }

    case ManualJobName.IntegrityChecksumFilesDeleteAll: {
      return { name: JobName.IntegrityDeleteReportType, data: { type: IntegrityReport.ChecksumFail } };
    }

    default: {
      throw new BadRequestException('Invalid job name');
    }
  }
};

/** FL-1349: the one action the review sheet offers per cause; missing and damaged files go to Library care. */
const RUN_FAILURE_ACTIONS: Record<'retry' | 'stop', readonly RunFailureCause[]> = {
  retry: ['drive', 'other'],
  stop: ['unsupported'],
};

@Injectable()
export class JobService extends BaseService {
  async getRuns({ take, skip, foldNightly }: JobRunSearchDto): Promise<JobRunPageDto> {
    const rows = await this.jobRepository.listRuns(take + 1, skip, foldNightly ?? false);
    // FL-1430: Recent work's first page also shows Library care's file checks
    const fileCheck = foldNightly && skip === 0 ? await this.jobRepository.recentFileCheck() : undefined;
    return {
      items: rows.slice(0, take).map((row) => mapJobRun(row)),
      hasNextPage: rows.length > take,
      ...(fileCheck && {
        fileCheck: {
          ...fileCheck,
          startedAt: fileCheck.startedAt.toISOString(),
          finishedAt: fileCheck.finishedAt?.toISOString() ?? null,
        },
      }),
    };
  }

  async getRunItems(id: string, { take, skip }: JobRunItemSearchDto): Promise<JobRunItemPageDto> {
    const rows = await this.jobRepository.listRunItems(id, take + 1, skip);
    if (!rows) {
      throw new NotFoundException('Job run not found');
    }
    return {
      items: rows.slice(0, take).map((row) => ({
        id: row.id,
        outcome: row.outcome,
        stageTotals: row.stageTotals,
        lastProgressAt: row.lastProgressAt?.toISOString() ?? null,
        lastStage: row.lastStage,
        reasons: row.reasons,
      })),
      hasNextPage: rows.length > take,
    };
  }

  /**
   * FL-1349: what a run left over, by cause. The counts cover every account's photos; the samples and the raw message
   * follow Library care's privacy, and another account's photo is listed without its picture.
   */
  async getRunFailures(auth: AuthDto, id: string, foldNightly?: boolean): Promise<JobRunFailuresDto> {
    const review = await this.jobRepository.reviewRunFailures(
      id,
      {
        ...getHiddenContentQueryOptions(auth),
        ...getLockedVisibilityOptions(auth),
        ...getOthersRulesQueryOptions(auth),
      },
      foldNightly ?? false,
    );
    if (!review) {
      throw new NotFoundException('Job run not found');
    }
    return {
      photos: review.photos,
      countsPhotos: review.countsPhotos,
      causes: review.causes.map((group) => ({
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
      ...(foldNightly && { superseded: review.superseded }),
    };
  }

  /** FL-1349: Try again now (a drive that can't be reached, or other causes) or Stop trying (unsupported files). */
  async actOnRunFailures(
    id: string,
    { cause, action }: JobRunFailureActionDto,
    foldNightly?: boolean,
  ): Promise<JobRunFailureActionResponseDto> {
    if (!RUN_FAILURE_ACTIONS[action].includes(cause)) {
      throw new BadRequestException(`Photos left over for this reason can't be handled with ${action}`);
    }
    const count = await this.jobRepository.actOnRunFailures(id, cause, action, foldNightly ?? false);
    if (count === undefined) {
      throw new NotFoundException('Job run not found');
    }
    return { count };
  }

  /** Release a run's held work (first setup or a paused setup); an import only once it is activated. */
  async releaseRun(id: string): Promise<void> {
    const result = await this.jobRepository.releaseRun(id);
    if (result === 'not_found') {
      throw new NotFoundException('Job run not found');
    }
    if (result === 'import_not_activated') {
      throw new BadRequestException("This import hasn't finished yet; its work can be released once it has");
    }
  }

  async create(dto: JobCreateDto): Promise<void> {
    await this.jobRepository.queue(asJobItem(dto));
  }

  /** FL-2104: after `AssetDevelopService` gave the photo its version's size and thumbhash, open pages load the new picture. */
  @OnEvent({
    name: 'AssetDevelopCurrentChanged',
    priority: 100,
    workers: [FrameleafWorker.Api, FrameleafWorker.Microservices],
  })
  async onDevelopCurrentChanged({ assetId }: ArgOf<'AssetDevelopCurrentChanged'>) {
    const asset = await this.assetRepository.getById(assetId);
    if (asset) {
      await this.notifyAssetsUpdated([assetId], asset.ownerId);
    }
  }

  @OnEvent({ name: 'JobRun' })
  async onJobRun(...[queueName, job]: ArgsOf<'JobRun'>) {
    try {
      await this.eventRepository.emit('JobStart', queueName, job);
      const response = await this.jobRepository.run(job);
      // Explicit Failed is a durable failed outcome, never a successful worker callback.
      if (response === JobStatus.Failed) {
        if (job.name === JobName.AssetVideoEditGeneration) {
          const asset = await this.assetRepository.getById(job.data.id);
          if (asset) {
            this.websocketRepository.clientSend('VideoEditVersionFailedV1', asset.ownerId, {
              assetId: asset.id,
              versionId: job.data.versionId ?? null,
            });
          }
        }
        throw new Error(jobFailureReason());
      }
      await this.jobRepository.collectFollowups(() => this.onSuccess(job, response));
    } catch (error: unknown) {
      // FL-721: waiting for a Locked key is a deferral too (spec §8)
      deferForLockedKey(error);
      // A dependency refusal defers the job rather than failing it; the queue warns about it once.
      if (!queueExecution.getStore()?.dependencyReason) {
        workerMetrics?.observeJob(job.name, 'failed');
        await this.reportJobError(job, error);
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

  /** Reports a handler error; a failing listener is logged and never replaces the handler's error. */
  private async reportJobError(job: JobItem, error: any) {
    try {
      await this.eventRepository.emit('JobError', { job, error });
    } catch (listenerError: any) {
      this.logger.error(`Unable to report the error of job ${job.name}: ${listenerError}`, listenerError?.stack);
    }
  }

  private async onSuccess(job: JobItem, response: JobStatus | undefined) {
    try {
      await afterJobCommit(async () => {
        if (response === JobStatus.Success || response === undefined) workerMetrics?.observeJob(job.name, 'completed');
        await this.eventRepository.emit('JobSuccess', { job, response });
      });
    } catch {
      this.logger.error(`Unable to notify success of ${job.name}`);
    }
    const shouldRunFollowUp =
      response &&
      typeof response === 'string' &&
      [JobStatus.Success, JobStatus.Skipped].includes(response) &&
      !(job.name === JobName.AssetVideoFingerprint && response === JobStatus.Skipped);
    if (shouldRunFollowUp) {
      await this.onDone(job, response);
    }
  }

  /** Tells the owner's clients that a video edit job settled, whatever its outcome. */
  private async sendAssetEditReady(id: string) {
    const asset = await this.assetRepository.getById(id);
    if (!asset) {
      return;
    }
    if (asset.libraryScope === LibraryScope.Design) return asset;
    const edits = await this.assetEditRepository.getWithSyncInfo(id);
    // FL-1767: a Locked item's details reach the owner's unlocked sessions only
    this.sendOwnAssetEvent(await this.getOwnAssetAudience(asset.ownerId, [asset]), 'AssetEditReadyV2', asset.id, {
      asset: {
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
      },
      edit: edits,
    });
    return asset;
  }

  /** Check eligibility after the accepted job publishes its metadata or preview. */
  private async queueUnfinishedFollowups(id: string, afterMetadata: boolean) {
    const config = await this.getConfig({ withCache: true });
    if (!config.nightlyTasks.reprocessUnfinished) return;
    const { selections, options } = unfinishedProcessing(config);
    const { thumbnails, video, search, faces, text } = selections;
    const steps = afterMetadata ? [thumbnails, video, search, faces, text] : [video, search, faces, text];
    await publishJobResult(async () => {
      const jobs: JobItem[] = [];
      for (const [name, enabled] of steps) {
        if (!enabled) continue;
        const queue = this.jobRepository.getQueueName(name);
        const eligible = await this.assetJobRepository
          .selectionForUnfinished(name, { ...options, queue })
          .where('asset.id', '=', id)
          .executeTakeFirst();
        if (eligible) {
          const data = name === JobName.AssetGenerateThumbnails ? { id, reconcileUnfinished: true } : { id };
          jobs.push({ name, data });
        }
      }
      await this.jobRepository.queueAll(jobs);
    });
  }

  /**
   * Queue follow up jobs
   */
  private async onDone(item: JobItem, response: JobStatus) {
    switch (item.name) {
      case JobName.SidecarCheck: {
        await this.jobRepository.queue({ name: JobName.AssetExtractMetadata, data: item.data });
        break;
      }

      case JobName.SidecarWrite: {
        if (item.data.facesOnly || response !== JobStatus.Success) break;
        await this.jobRepository.queue({
          name: JobName.AssetExtractMetadata,
          data: { id: item.data.id, source: 'sidecar-write' },
        });
        break;
      }

      case JobName.AssetMetadataPostprocess: {
        if (item.data.reconcileUnfinished && response === JobStatus.Success) {
          await this.queueUnfinishedFollowups(item.data.id, true);
        }
        break;
      }

      case JobName.StorageTemplateMigrationSingle: {
        if (item.data.source === 'upload' || item.data.source === 'copy') {
          await this.jobRepository.queue({ name: JobName.AssetGenerateThumbnails, data: item.data });
        }
        break;
      }

      case JobName.PersonGenerateThumbnail: {
        const { ownerId, personGroupId } = item.data;
        await afterJobCommit(() => {
          this.websocketRepository.clientSend('on_person_thumbnail', ownerId, personGroupId);
          return Promise.resolve();
        });
        break;
      }

      case JobName.AssetEditThumbnailGeneration: {
        await this.sendAssetEditReady(item.data.id);
        break;
      }

      case JobName.AssetEncodeVideo: {
        // FL-650: seek-bar previews come from the copy playback serves, so they follow the encode
        await this.jobRepository.queue({ name: JobName.AssetWarmFilmstrip, data: { id: item.data.id } });
        break;
      }

      case JobName.AssetVideoEditGeneration: {
        const asset = await this.sendAssetEditReady(item.data.id);
        if (asset) {
          // Export completion updates history only. A ready save/revert also refreshes
          // viewers and caches through the application-wide asset update subscription.
          const version = item.data.versionId
            ? await this.assetEditRepository.getVideoVersion(item.data.id, item.data.versionId)
            : undefined;
          if (!item.data.versionId || (version?.status === 'ready' && version.purpose !== 'export')) {
            const [updatedAsset] = await this.assetRepository.getByIdsWithAllRelationsButStacks([asset.id]);
            if (updatedAsset) {
              this.sendOwnAssetEvent(
                await this.getOwnAssetAudience(updatedAsset.ownerId, [updatedAsset]),
                updatedAsset.libraryScope === LibraryScope.Design ? 'LibraryAssetUpdateV1' : 'on_asset_update',
                updatedAsset.id,
                await this.withNamedPlace(await this.withLandmarks(forOwner(updatedAsset)), updatedAsset.ownerId),
              );
            }
          }
        }

        break;
      }

      case JobName.AssetDevelopRender: {
        // the version becomes the current one as the job commits, so it is read after that
        await afterJobCommit(async () => {
          const revision = await this.assetDevelopRepository.get(item.data.id);
          if (revision?.isCurrent) {
            await this.notifyAssetsUpdated([revision.assetId], revision.ownerId);
          }
        });
        break;
      }

      case JobName.AssetGenerateThumbnails: {
        // FL-2080: the photo is already announced; an open viewer swaps in the HDR copy that has just been made
        if (item.data.hdrCopies) {
          if (response === JobStatus.Success) {
            await afterJobCommit(async () => {
              const asset = await this.assetRepository.getById(item.data.id);
              if (asset) {
                this.websocketRepository.clientSend('AssetHdrReadyV1', asset.ownerId, asset.id);
              }
            });
          }
          break;
        }
        // FL-1337: a photo handed to Library care has no picture to work from yet. Thumbnails are queued again
        // after a fix and the follow-up work runs then, so the overnight check (FL-811) queues none of it either.
        // The upload is still announced. The hand-off is this attempt's own: it is read from this job's execution.
        const handedToCare = response === JobStatus.Skipped && jobHandedToCare();
        if (item.data.reconcileUnfinished && !handedToCare) {
          await this.queueUnfinishedFollowups(item.data.id, false);
        }
        if (!item.data.notify && item.data.source !== 'upload') {
          break;
        }

        // only its type and library are read here; the full item is read for the announcement after commit
        const asset = await this.assetRepository.getById(item.data.id);
        if (!asset) {
          this.logger.warn(`Could not find asset ${item.data.id} after generating thumbnails`);
          break;
        }

        const { machineLearning } = await this.getConfig({ withCache: true });
        const jobs: JobItem[] = [];
        // FL-1359: a font's thumbnail is its specimen; search, faces and text reading are for pictures
        const picture = asset.type !== AssetType.Other;
        if (picture && isSmartSearchEnabled(machineLearning)) {
          jobs.push({ name: JobName.SmartSearch, data: item.data });
        }
        if (picture && asset.libraryScope !== LibraryScope.Design && isFacialRecognitionEnabled(machineLearning)) {
          jobs.push({ name: JobName.AssetDetectFaces, data: item.data });
        }
        if (picture && isOcrEnabled(machineLearning)) {
          jobs.push({ name: JobName.Ocr, data: item.data });
        }

        // FL-1827: Best Photos is no longer scored here, or after faces, search or an edit: a paced scan scores each
        // photo once, when it is ready (`BestPhotosService.queueNextShare`)
        if (asset.type === AssetType.Video) {
          jobs.push({ name: JobName.AssetEncodeVideo, data: item.data });
        }

        if (asset.type === AssetType.Image) {
          if (isImageDescriptionEnabled(machineLearning)) {
            jobs.push({ name: JobName.ImageDescription, data: item.data });
          } else if (isNsfwDetectionEnabled(machineLearning)) {
            jobs.push({ name: JobName.NsfwDetection, data: item.data });
          }
        }

        await this.jobRepository.queueAll(handedToCare ? [] : jobs);
        await afterJobCommit(async () => {
          const [asset] = await this.assetRepository.getByIdsWithAllRelationsButStacks([item.data.id]);
          if (!asset) {
            return;
          }
          // a locked upload (FL-34) stays out of every open timeline; the Locked view fetches it itself
          if (
            (asset.visibility === AssetVisibility.Timeline || asset.visibility === AssetVisibility.Archive) &&
            !isLockedRow(asset) &&
            asset.libraryScope !== LibraryScope.Design
          ) {
            // FL-169: an upload trashed before its thumbnails were ready is not announced as a new timeline
            // item. Clients treat `on_upload_success` as "add this to the timeline", so a trashed (or
            // permanently deleted, still awaiting removal) asset would reappear in every open timeline.
            // The v2 event below carries `deletedAt`, so its clients place the asset correctly.
            // FL-1767: an upload its owner's Locked rules hide is announced to their unlocked sessions only
            const audience = await this.getOwnAssetAudience(asset.ownerId, [asset]);
            const uploadRoom = audience.withheld.has(asset.id) ? audience.elevatedSessionIds : asset.ownerId;
            if (!asset.deletedAt) {
              this.websocketRepository.clientSend('on_upload_success', uploadRoom, forOwner(asset));
            }
            if (asset.exifInfo) {
              const exif = asset.exifInfo;
              this.websocketRepository.clientSend('AssetUploadReadyV2', uploadRoom, {
                // TODO remove `on_upload_success` and then modify the query to select only the required fields)
                asset: {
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
                },
                exif: {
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
                },
              });
            }
          }
        });

        break;
      }

      case JobName.SmartSearchPostprocess: {
        // Every stored embedding comes through here, this server's own and a Frameleaf Cloud result alike, so the
        // work that reads it follows from here. A Skipped SmartSearch (routed to Frameleaf Cloud, or no preview yet)
        // has no embedding to read.
        if (response !== JobStatus.Success) break;
        // FL-58: a fresh CLIP embedding is read by pet recognition only when the owner has confirmed pets or
        // this photo still has stale pet detections to clear.
        const asset = await this.assetRepository.getById(item.data.id);
        if (
          asset &&
          asset.libraryScope !== LibraryScope.Design &&
          (await this.assetJobRepository.hasPetRecognitionWork(asset.ownerId, asset.id))
        ) {
          await this.jobRepository.queue({ name: JobName.PetRecognition, data: { id: item.data.id } });
        }
        break;
      }

      case JobName.SmartSearch: {
        // The duplicate check compares embeddings: it would fail on one that is not stored yet
        if (response !== JobStatus.Success) break;
        const asset = await this.assetRepository.getById(item.data.id);
        if (item.data.source === 'upload') {
          // FL-651: a video is fingerprinted first, unless video comparison is off
          const fingerprint =
            asset?.type === AssetType.Video &&
            (await this.getConfig({ withCache: true })).machineLearning.duplicateDetection.enhancedVideo.enabled;
          await this.jobRepository.queue({
            name: fingerprint ? JobName.AssetVideoFingerprint : JobName.AssetDetectDuplicates,
            data: item.data,
          });
        }
        break;
      }

      case JobName.AssetDetectFaces: {
        const { machineLearning } = await this.getConfig({ withCache: true });
        const asset = await this.assetRepository.getById(item.data.id);
        // FL-863: the faces just found get their eye scores (skip photos with no unscored faces);
        // defer into publishJobResult so hasUnscoredFaces reads after publishDetectedFaces inserts new faces.
        if (
          asset &&
          asset.libraryScope !== LibraryScope.Design &&
          isFacialRecognitionEnabled(machineLearning) &&
          response === JobStatus.Success &&
          machineLearning.eyeScores.enabled
        ) {
          await publishJobResult(async () => {
            if (await this.personRepository.hasUnscoredFaces(item.data.id, EYE_SCORE_VERSION)) {
              await this.jobRepository.queue({ name: JobName.FaceEyeScore, data: { id: item.data.id } });
            }
          });
        }
        break;
      }

      case JobName.AssetVideoFingerprint: {
        // FL-651: its group mates too, whose check may have waited on this fingerprint
        const mates = await this.duplicateRepository.getGroupMateIds(item.data.id);
        await this.jobRepository.queueAll([
          // its own check, a new run item beside the one that found it without a fingerprint
          { name: JobName.AssetDetectDuplicates, data: { id: item.data.id, recheckAfter: item.data.id } },
          ...mates.map((id) => ({
            name: JobName.AssetDetectDuplicates as const,
            data: { id, recheckAfter: item.data.id },
          })),
        ]);
        break;
      }

      // no default
    }
  }
}
