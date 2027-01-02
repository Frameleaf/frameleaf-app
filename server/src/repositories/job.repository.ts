import { Injectable } from '@nestjs/common';
import { ModuleRef, Reflector } from '@nestjs/core';
import { Kysely, type SelectQueryBuilder, type Transaction, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { MessageChannel, Worker, parentPort } from 'node:worker_threads';
import type { ImportConfig, ImportDatabase } from 'src/immich-import/types.js';
import type { QueueProblemCause, RunFailureCause } from 'src/queue/run-failure-cause.js';
import type { DB } from 'src/schema/index.js';
import type { JobCounts, JobItem, JobOf } from 'src/types.js';
import { JOBS_NOT_RETRIED, JOBS_UNSAFE_TO_RERUN_AFTER_STOP, JOBS_WITH_SENSITIVE_DATA } from 'src/constants.js';
import { JobConfig } from 'src/decorators.js';
import { QueueJobResponseDto, QueueJobSearchDto } from 'src/dtos/queue.dto.js';
import {
  JobName,
  JobNameSchema,
  JobStatus,
  MediaOperationKind,
  MetadataKey,
  QueueCleanType,
  QueueJobStatus,
  QueueName,
} from 'src/enum.js';
import { transferImportedWork } from 'src/immich-import/derived-work.js';
import { validatePreparedLibraryImportWork } from 'src/library-import/activation-work.js';
import { type ManagerLibrarySetup, prepareLibraryImportWork } from 'src/library-import/derived-work.js';
import { ReviewedImportContext } from 'src/library-import/reviewed-inputs.js';
import { queueAdmission } from 'src/queue/admission.js';
import { isLockContention, retryLockContention } from 'src/queue/catalogue.js';
import {
  automaticJobCapacity,
  clampJobCapacity,
  readDatabasePoolSize,
  readJobCapacity,
} from 'src/queue/configuration.js';
import { NO_FAILURE_REASON, ReadAgainError, deferJobAdoption, queueExecution } from 'src/queue/context.js';
import { deferJobUntilDependency } from 'src/queue/dependency.js';
import { deliverJobObservers } from 'src/queue/observers.js';
import {
  countQueueProblemItems,
  listQueueProblems,
  queueHolds,
  queueProblemJobs,
  queueProgress,
} from 'src/queue/queue-problems.js';
import { recentFileCheck, recentWorkScope } from 'src/queue/recent-work.js';
import { causeRank, queueProblemCause } from 'src/queue/run-failure-cause.js';
import { type RunFailurePrivacy, reviewRunFailures } from 'src/queue/run-failures.js';
import { failureRoots, needsLook, ownerJobs, reportedQueueJobs } from 'src/queue/run-query.js';
import { jobSettled } from 'src/queue/settled.js';
import { SqlQueueStore } from 'src/queue/store.js';
import { assertPublicationSource, publicationTransaction } from 'src/queue/transaction.js';
import {
  JobDependencyReason,
  type LibrarySourceIdentity,
  QUEUE_BATCH,
  QUEUE_TIMING,
  QueueClaim,
  QueueDispatch,
  QueueExecution,
  QueueIntent,
  QueueOptions,
  type RunHolds,
  type RunOrigin,
  UPLOAD_RUN_KIND,
  toJobItem,
} from 'src/queue/types.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { albumCleanupScanKey } from 'src/utils/album-cleanup.js';
import { ANALYTICS_AUTO_RETRY_DELAY_MS } from 'src/utils/analytics.js';
import { assertAssetSource, readAssetSource } from 'src/utils/asset-source-authority.js';
import { recordStoppedAttempt } from 'src/utils/attempt-evidence.js';
import { AUTO_STACK_SOON_DELAY_MS } from 'src/utils/auto-stack.js';
import { DATABASE_POOL_SIZE, DATABASE_QUEUE_FULL } from 'src/utils/execution-database.js';
import { FIX_SEARCH_DELAY_MS } from 'src/utils/file-fix.js';
import { forgetLockedClaim, lockedKeyLoadedSinceDeferral } from 'src/utils/locked-read.js';
import { FrameleafStartupError, getKeyByValue } from 'src/utils/misc.js';
import { NIGHT_DATA_KEY, nightWork, withNight } from 'src/utils/night-work.js';
import { PausableWork } from 'src/utils/overnight.js';
import { isServerStrain, noteServerStrain } from 'src/utils/server-strain.js';
import { inheritWorkflowCausation } from 'src/utils/workflow-context.js';

/** Delay before refreshing merge candidates so bursts of face updates coalesce into one pass. */
export const MERGE_CANDIDATES_DELAY_MS = 60_000;

export type QueueJobRow = Omit<QueueJobResponseDto, 'name' | 'account' | 'worker'> & {
  name: JobName;
  status: QueueJobStatus;
};

export type QueueRun = Awaited<ReturnType<SqlQueueStore['observeQueueRun']>>;

type RegisteredJobHandler = {
  jobName: JobName;
  queueName: QueueName;
  handler: (job: JobOf<any>) => Promise<JobStatus>;
  label: string;
};

type ActiveExecutionEntry = {
  abort: AbortController;
  finished: Promise<void>;
};

const SELECTION_PAGE_SIZE = 2000;
const DEFERRAL_WARN_COOLDOWN_MS = 10 * 60_000;
const LONG_SCAN_DEADLINE_MS = 12 * 60 * 60 * 1000;
const ROLLING_WINDOW_SIZE = 100;
const UUID_PATTERN = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const SQL_STATE_PATTERN = /^[0-9A-Z]{5}$/;

const activeRunIdStorage = new AsyncLocalStorage<string>();
const runAdmissionStorage = new AsyncLocalStorage<{ intents: QueueIntent[]; open: boolean }>();

const STRAIN_SENSITIVE_QUEUES = new Set<string>([
  QueueName.ThumbnailGeneration,
  QueueName.MetadataExtraction,
  QueueName.VideoConversion,
]);

const ML_QUEUES = new Set<QueueName>([
  QueueName.SmartSearch,
  QueueName.FaceDetection,
  QueueName.ImageDescription,
  QueueName.ImageEnrichment,
  QueueName.NsfwDetection,
  QueueName.Ocr,
  QueueName.PetRecognition,
]);

const PUBLICATION_FAILURE_CODES = new Map<string, string>([
  ['Prepared output source changed', 'prepared_output_source_changed'],
  ['Thumbnail source changed before publication', 'thumbnail_source_changed'],
  ['Video version changed before publication', 'video_version_changed'],
  ['video_version_invalid_paths', 'video_version_invalid_paths'],
  ['Edit operation lost its claim before publication', 'edit_operation_claim_lost'],
  ['Publication lease expired before commit', 'publication_lease_expired'],
  ['The details of this photo or its source changed before publication', 'photo_changed_during_scan'],
]);

const TRANSACTIONAL_EFFECT_JOBS = new Set<JobName>([
  JobName.SendMail,
  JobName.DuplicateResolutionLifecycle,
  JobName.SidecarWrite,
  JobName.PartnerPropagate,
]);

/** Audited idempotent jobs safe to retry after an ambiguous worker stop. */
const IDEMPOTENT_JOBS = new Set<JobName>([
  JobName.PhotographyCampaignSend,
  JobName.MediaImport,
  JobName.PhotographyBulkGallery,
  JobName.DevelopImport,
  JobName.AlbumCleanupScan,
  JobName.PersonReset,
  JobName.AlbumCleanupApply,
  JobName.LibraryFolderAlbumSync,
  JobName.DateDoctorScan,
  JobName.DateDoctorScanQueueAll,
  JobName.HolidayMessagePrepare,
  JobName.LocationHistoryImport,
  JobName.LocationFillPropose,
  JobName.LocationFillApply,
  JobName.LocationFillUndo,
  JobName.DuplicateResolutionLifecycle,
  JobName.DatabaseBackup,
  JobName.AssetGenerateThumbnails,
  JobName.AssetGenerateThumbnailsQueueAll,
  JobName.AssetPaletteExtract,
  JobName.AssetPaletteQueueAll,
  JobName.AssetEditThumbnailGeneration,
  JobName.OcrQueueAll,
  JobName.PetRecognitionQueueAll,
  JobName.AutoStack,
  JobName.AutoStackQueueAll,
  JobName.PetRecognitionNearest,
  JobName.SmartSearchPostprocess,
  JobName.ImageEnrichmentPostprocess,
  JobName.ImageDescriptionQueueAll,
  JobName.NsfwDetectionQueueAll,
  JobName.AssetEncodeVideo,
  JobName.AssetWarmFilmstrip,
  JobName.SmartSearch,
  JobName.Ocr,
  JobName.BestPhotosScore,
  JobName.FrameDepthMap,
  JobName.AssetExtractMetadata,
  JobName.AssetDetectFaces,
  JobName.FacialRecognition,
  JobName.FacialRecognitionQueueAll,
  JobName.PersonGenerateThumbnail,
  JobName.AssetDetectFacesQueueAll,
  JobName.FaceEyeScore,
  JobName.FaceEyeScoreQueueAll,
  JobName.AssetDetectDuplicates,
  JobName.AssetGenerateVideoDuplicateFrames,
  JobName.AssetDetectDuplicatesQueueAll,
  JobName.AssetGenerateVideoDuplicateFramesQueueAll,
  JobName.AssetVideoFingerprint,
  JobName.AssetVideoFingerprintQueueAll,
  JobName.PetRecognition,
  JobName.VideoMomentCaptions,
  JobName.VideoUnderstanding,
  JobName.VideoUnderstandingQueueAll,
  JobName.VideoUnderstandingRematch,
  JobName.ImageDescription,
  JobName.NsfwDetection,
  JobName.AssetEncodeVideoQueueAll,
  JobName.SmartSearchQueueAll,
  JobName.AssetExtractMetadataQueueAll,
  JobName.SmartAlbumReevaluateAll,
  JobName.SmartAlbumReevaluate,
  JobName.LandmarkMatchAll,
  JobName.LandmarkInfer,
  JobName.PlaceNameBackfill,
  JobName.ContentCredentialsBackfill,
  JobName.AlbumSuggestionOutfit,
  JobName.IdenticalFilesCheck,
  JobName.PartnerBackfill,
  JobName.PartnerPropagate,
  JobName.PartnerRemoveCopies,
  JobName.SharedSpaceSyncBackfill,
  JobName.SharedSpaceRemoveCopies,
  JobName.DescriptionFillerTagCleanup,
  JobName.AutomaticTagCleanup,
  JobName.LockedSeal,
  JobName.LockedUnseal,
  JobName.LockedRewrap,
  JobName.LockedSweep,
  JobName.LegacyClaimRelease,
  JobName.PrintOrderRender,
  JobName.PrintOrderSync,
  JobName.MediaHealthFixAsset,
  JobName.MediaHealthPutBackUpload,
]);

const SINGLE_ASSET_QUEUES: readonly QueueName[] = [
  QueueName.ThumbnailGeneration,
  QueueName.MetadataExtraction,
  QueueName.VideoConversion,
  QueueName.Sidecar,
  QueueName.FaceDetection,
  QueueName.SmartSearch,
  QueueName.Ocr,
  QueueName.DuplicateDetection,
  QueueName.VideoDuplicateDetection,
  QueueName.ImageEnrichment,
  QueueName.ImageDescription,
  QueueName.NsfwDetection,
  QueueName.PetRecognition,
];

const SIMPLE_DEDUP_JOBS = new Set<JobName>([
  JobName.ImageDescriptionQueueAll,
  JobName.DescriptionFillerTagCleanup,
  JobName.VersionCheck,
  JobName.FrameleafHeartbeat,
  JobName.FrameleafLicenseRefresh,
  JobName.CloudMlLibraryBatch,
  JobName.BackupSequence,
  JobName.CloudBackupSchedule,
  JobName.CloudBackupVerify,
  JobName.PushBackupStaleCheck,
  JobName.DatabaseBackup,
]);

const KEEP_LAST_DEDUP_JOBS = new Set<JobName>([
  JobName.LegacyClaimRelease,
  JobName.PrintOrderSync,
  JobName.VideoUnderstandingQueueAll,
  JobName.IdenticalFilesCheck,
  JobName.LibraryScanRun,
  JobName.PhotographyCampaignSend,
  JobName.CloudMlDescriptionBatch,
]);

/**
 * FL-2502: how often one attempt reads a photo that keeps changing (`ReadAgainError`) before the queue's retry, which
 * is half a minute away. The pause before each read grows by `READ_AGAIN_PAUSE_MS`, two seconds in all: one edit often
 * comes with others, and with the writing of its sidecar, within the time a few reads take.
 */
const READS_PER_ATTEMPT = 5;
const READ_AGAIN_PAUSE_MS = 200;

/** A result that is not saved makes the whole job run again, so a momentarily full connection pool is waited out too. */
const retryOutcome = <T>(action: () => Promise<T>, signal?: AbortSignal, reset?: () => void): Promise<T> =>
  retryLockContention(
    signal,
    action,
    reset,
    (error) => isLockContention(error) || (error as { code?: unknown } | undefined)?.code === DATABASE_QUEUE_FULL,
  );

const isIdempotentRequest = (item: JobItem): boolean =>
  (item.name === JobName.MediaHealthLocateMissing && item.data?.pending === true) ||
  (item.name === JobName.SidecarWrite && !item.data.releaseDateLock);

const buildEditOperationOptions = (operationId?: string): QueueOptions | null =>
  operationId ? { deduplication: { id: `edit-operation:${operationId}` } } : null;

const sha256Hex = (value: string): string => createHash('sha256').update(value).digest('hex');

/** One copy job per item and target; a later try has its own key, and may ask for the next one while it runs. */
const copyOptions = (id: string, delay?: number): QueueOptions =>
  delay ? { delay, deduplication: { id: `${id}/later`, keepLastIfActive: true } } : { deduplication: { id } };

const resolveNamedJobOptions = (item: JobItem): QueueOptions | null => {
  if (SIMPLE_DEDUP_JOBS.has(item.name)) {
    return { deduplication: { id: item.name } };
  }
  if (KEEP_LAST_DEDUP_JOBS.has(item.name)) {
    return { deduplication: { id: item.name, keepLastIfActive: true } };
  }

  switch (item.name) {
    case JobName.LandmarkInfer: {
      return item.data?.id
        ? null
        : {
            deduplication: { id: JobName.LandmarkInfer, keepLastIfActive: true },
            ...(item.data?.delay ? { delay: item.data.delay } : {}),
          };
    }
    case JobName.SidecarWrite: {
      if (item.data.releaseDateLock) {
        return null;
      }
      return {
        deduplication: {
          id: item.data.facesOnly
            ? `${JobName.SidecarWrite}:faces:${item.data.id}`
            : `${JobName.SidecarWrite}:${item.data.id}`,
          keepLastIfActive: true,
        },
      };
    }
    case JobName.AssetGenerateThumbnails: {
      if (item.data.onDemand) {
        return { deduplication: { id: `${JobName.AssetGenerateThumbnails}:onDemand:${item.data.id}` } };
      }
      return item.data.hdrCopies ? { jobId: `${item.data.id}/hdr`, delay: 1 } : null;
    }
    case JobName.FacialRecognitionQueueAll: {
      // a group's "Regenerate people" is not the nightly pass, nor another group's
      return {
        deduplication: { id: `${item.name}:${item.data.clusterGroupId ?? 'all'}:${item.data.force ? 'force' : 'new'}` },
      };
    }
    case JobName.PrintOrderRender: {
      return { deduplication: { id: `${JobName.PrintOrderRender}:${item.data.id}`, keepLastIfActive: true } };
    }
    case JobName.VideoUnderstanding: {
      return { deduplication: { id: `${JobName.VideoUnderstanding}:${item.data.id}` } };
    }
    case JobName.VideoUnderstandingRematch: {
      const { id, ownerId, personGroupId } = item.data;
      return {
        deduplication: { id: `${JobName.VideoUnderstandingRematch}:${id ?? ownerId}:${personGroupId}` },
      };
    }
    case JobName.AutomaticTagCleanup:
    case JobName.PlaceNameBackfill: {
      return {
        deduplication: { id: item.name, keepLastIfActive: true },
        ...(item.data?.delay ? { delay: item.data.delay } : {}),
      };
    }
    case JobName.ContentCredentialsBackfill: {
      return {
        deduplication: {
          id: item.data?.cameraDetails
            ? `${JobName.ContentCredentialsBackfill}:camera-details`
            : JobName.ContentCredentialsBackfill,
          keepLastIfActive: true,
        },
        ...(item.data?.delay ? { delay: item.data.delay } : {}),
      };
    }
    case JobName.AlbumSuggestionOutfit: {
      return { deduplication: { id: `${JobName.AlbumSuggestionOutfit}:${item.data.id}`, keepLastIfActive: true } };
    }
    case JobName.AlbumCleanupScan: {
      return { deduplication: { id: albumCleanupScanKey(item.data.userId), keepLastIfActive: true } };
    }
    case JobName.LibraryFolderAlbumSync: {
      return { deduplication: { id: `${JobName.LibraryFolderAlbumSync}:${item.data.id}`, keepLastIfActive: true } };
    }
    case JobName.DateDoctorScan: {
      return { deduplication: { id: `${JobName.DateDoctorScan}:${item.data.userId}`, keepLastIfActive: true } };
    }
    case JobName.PartnerPropagate: {
      const { kind, sourceId, fields } = item.data;
      return kind === 'asset' && fields.length === 1 && fields[0] === 'faces'
        ? { deduplication: { id: `${JobName.PartnerPropagate}:faces:${sourceId}`, keepLastIfActive: true } }
        : null;
    }
    case JobName.HolidayMessagePrepare: {
      // Ready before its owner opens the library: ahead of everything that waits, quiet hours or not. One at a time
      // for each account; only a preparation an administrator asked for again runs after one that is under way.
      return {
        deduplication: {
          id: `${JobName.HolidayMessagePrepare}:${item.data.id ?? 'all'}`,
          keepLastIfActive: item.data.force,
        },
        startedByHand: true,
      };
    }
    case JobName.OvernightSequence: {
      // FL-2543: the night starts at its time, ahead of photos that keep coming in
      return { deduplication: { id: item.name }, startedByHand: true };
    }
    case JobName.PersonReset: {
      return { deduplication: { id: `${JobName.PersonReset}:${item.data.id}:${item.data.undo ? 'undo' : 'run'}` } };
    }
    case JobName.AlbumCleanupApply: {
      return { deduplication: { id: `${JobName.AlbumCleanupApply}:${item.data.id}` } };
    }
    case JobName.MediaImport: {
      return { deduplication: { id: `${JobName.MediaImport}:${item.data.id}` } };
    }
    case JobName.ICloudSync: {
      return { deduplication: { id: `${JobName.ICloudSync}:${item.data.id}`, keepLastIfActive: true } };
    }
    case JobName.NotifyAlbumUpdate: {
      return {
        jobId: `${item.data.id}/${item.data.recipientId}`,
        delay: item.data?.delay,
      };
    }
    case JobName.StorageTemplateMigrationSingle: {
      const owesPreviews = item.data.source === 'upload' || item.data.source === 'copy';
      return { jobId: owesPreviews ? `${item.data.id}/previews` : item.data.id };
    }
    case JobName.MediaHealthFixAsset: {
      const jobId = item.data.requeue
        ? item.data.from === 'person'
          ? `fix-${item.data.id}/p${item.data.retry ?? ''}-${item.data.requeue}`
          : `fix-${item.data.id}/r${item.data.requeue}`
        : item.data.searched
          ? `fix-${item.data.id}/searched`
          : `fix-${item.data.id}`;
      if (item.data.from === 'person' && !item.data.requeue && !item.data.searched) {
        return { jobId, deduplication: { id: jobId, keepLastIfActive: true } };
      }
      return item.data.delay ? { jobId, delay: item.data.delay } : { jobId };
    }
    case JobName.MediaHealthPutBackUpload: {
      // FL-2458: every check offers a found file again; one live job per photo and file is enough. An upload is
      // its own file, which its job has to remove.
      return item.data.keepSource
        ? { deduplication: { id: `${item.name}:${item.data.id}:${sha256Hex(item.data.path)}` } }
        : null;
    }
    case JobName.MediaHealthLocateMissing: {
      return item.data.pending && !item.data.ids
        ? {
            delay: item.data.delay ?? FIX_SEARCH_DELAY_MS,
            deduplication: {
              id: `${JobName.MediaHealthLocateMissing}:pending:${item.data.userId}`,
              keepLastIfActive: true,
            },
          }
        : null;
    }
    case JobName.AssetDetectDuplicates: {
      return item.data.recheckAfter ? { jobId: `${item.data.id}/after/${item.data.recheckAfter}` } : null;
    }
    case JobName.StudioHdrProxyGenerate: {
      return { deduplication: { id: `${JobName.StudioHdrProxyGenerate}:${item.data.id}` } };
    }
    case JobName.WorkflowAssetTrigger: {
      return item.data.executionId ? { jobId: `workflow-${item.data.executionId}` } : null;
    }
    case JobName.WorkflowEventTrigger: {
      return { jobId: `workflow-${item.data.executionId}` };
    }
    case JobName.WorkflowEventDispatch: {
      return { deduplication: { id: `${JobName.WorkflowEventDispatch}:${item.data.event.deliveryId}` } };
    }
    case JobName.DevelopImport:
    case JobName.PhotographyBulkGallery:
    case JobName.PhotographyWorkflowRender: {
      return {
        delay: item.data.delay ?? 0,
        deduplication: { id: `${item.name}:${item.data.id}`, keepLastIfActive: true },
      };
    }
    case JobName.AssetPaletteExtract: {
      return { deduplication: { id: `${item.name}:${item.data.id}:${item.data.sourceRevision}` } };
    }
    case JobName.AssetPaletteQueueAll: {
      return { deduplication: { id: `${item.name}:${item.data.afterId ?? 'root'}:${!!item.data.force}` } };
    }
    case JobName.AssetEditThumbnailGeneration: {
      return buildEditOperationOptions(item.data.operationId);
    }
    case JobName.AssetVideoEditGeneration: {
      // FL-2234: a video edit or export the owner saved runs on the video conversion queue, which quiet hours close
      // until the night. Like Start now, it is not background work: it runs at once. A rebuild with no edit row is.
      const options = buildEditOperationOptions(item.data.operationId);
      return options ? { ...options, startedByHand: true } : options;
    }
    case JobName.AssetDevelopRender: {
      const options = buildEditOperationOptions(item.data.operationId);
      return item.data.delay ? { ...options, delay: item.data.delay } : options;
    }
    case JobName.SmartAlbumReevaluateAll: {
      const kind = (item.data as { kind?: string } | undefined)?.kind;
      const dedupId = kind ? `${JobName.SmartAlbumReevaluateAll}:${kind}` : JobName.SmartAlbumReevaluateAll;
      return { deduplication: { id: dedupId } };
    }
    case JobName.SmartAlbumReevaluate: {
      return { deduplication: { id: `${item.name}:${item.data.id}:${item.data.kind ?? 'all'}` } };
    }
    case JobName.AnalyticsCollect: {
      return item.data?.attempt
        ? { delay: ANALYTICS_AUTO_RETRY_DELAY_MS }
        : { deduplication: { id: JobName.AnalyticsCollect } };
    }
    case JobName.PushDeliver: {
      const { dedupeKey, delayMs } = item.data.notice;
      if (!dedupeKey && !delayMs) {
        return null;
      }
      return { ...(dedupeKey && { jobId: `push/${dedupeKey}` }), ...(delayMs && { delay: delayMs }) };
    }
    case JobName.PartnerBackfill: {
      // each batch queues the next one while it still runs: that request must be kept, not dropped as a duplicate
      return {
        deduplication: {
          id: `partner-backfill/${item.data.sharedById}/${item.data.sharedWithId}`,
          keepLastIfActive: true,
        },
      };
    }
    case JobName.PartnerCopyAsset: {
      return copyOptions(`partner-copy/${item.data.sourceAssetId}/${item.data.targetOwnerId}`, item.data.delay);
    }
    case JobName.PartnerCopyAlbum: {
      return { deduplication: { id: `partner-album/${item.data.sourceAlbumId}/${item.data.targetOwnerId}` } };
    }
    case JobName.PartnerRemoveCopies: {
      return {
        deduplication: {
          id: `partner-remove-copies/${item.data.ownerId}/${item.data.partnerSharedById}`,
          keepLastIfActive: true,
        },
      };
    }
    case JobName.SharedSpaceSyncBackfill: {
      // a restart while a batch runs (an album was linked) must not be dropped
      return {
        deduplication: { id: `space-sync-backfill/${item.data.spaceId}/${item.data.userId}`, keepLastIfActive: true },
      };
    }
    case JobName.SharedSpaceCopyAsset: {
      return copyOptions(
        `space-copy/${item.data.spaceId}/${item.data.sourceAssetId}/${item.data.targetOwnerId}`,
        item.data.delay,
      );
    }
    case JobName.SharedSpaceCopyAlbum: {
      return {
        deduplication: { id: `space-album/${item.data.spaceId}/${item.data.sourceAlbumId}/${item.data.targetOwnerId}` },
      };
    }
    case JobName.SharedSpaceRemoveCopies: {
      return {
        deduplication: {
          id: `space-remove-copies/${item.data.ownerId}/${item.data.sharedSpaceId}`,
          keepLastIfActive: true,
        },
      };
    }
    case JobName.AssetDelete: {
      // Emptying the trash asks again for every item still waiting. A request that also removes the file stays apart.
      return { deduplication: { id: `${JobName.AssetDelete}:${item.data.id}:${item.data.deleteOnDisk}` } };
    }
    case JobName.LockedSeal:
    case JobName.LockedUnseal:
    case JobName.LockedRewrap: {
      return { deduplication: { id: `${item.name}:${item.data.id}`, keepLastIfActive: true } };
    }
    case JobName.LockedSweep: {
      const baseId = `${item.name}:${item.data.userId ?? 'all'}`;
      return item.data.delay
        ? { delay: item.data.delay, deduplication: { id: `${baseId}:later`, keepLastIfActive: true } }
        : { deduplication: { id: baseId, keepLastIfActive: true } };
    }
    case JobName.PersonCleanup: {
      const ownerId = item.data?.mergeCandidatesOwnerId;
      return ownerId
        ? {
            delay: MERGE_CANDIDATES_DELAY_MS,
            deduplication: { id: `${JobName.PersonCleanup}:merge-candidates:${ownerId}`, keepLastIfActive: true },
          }
        : null;
    }
    case JobName.AutoStack: {
      return item.data.assetId
        ? { jobId: `${JobName.AutoStack}:${item.data.assetId}`, delay: AUTO_STACK_SOON_DELAY_MS }
        : null;
    }
    default: {
      return null;
    }
  }
};

@Injectable()
export class JobRepository {
  private readonly handlers: Partial<Record<JobName, RegisteredJobHandler>> = {};
  private coordinator?: Worker;
  private stopping?: Promise<void>;
  private readonly active = new Map<string, ActiveExecutionEntry>();
  private readonly observerDeliveries = new Set<Promise<void>>();
  private readonly durationSamples: Partial<Record<JobName, number[]>> = {};
  private readonly deferralLogTimestamps = new Map<string, number>();
  private readonly store: SqlQueueStore;
  /** Configured `job.capacity` value; 0 means automatic sizing. */
  private configuredCapacity = 0;

  constructor(
    private moduleRef: ModuleRef,
    private configRepository: ConfigRepository,
    private eventRepository: EventRepository,
    private logger: LoggingRepository,
    @InjectKysely() db: Kysely<DB>,
  ) {
    this.logger.setContext(JobRepository.name);
    this.store = new SqlQueueStore(db);
  }

  setup(services: (new (...args: any[]) => unknown)[]) {
    const reflector = this.moduleRef.get(Reflector, { strict: false });

    for (const ServiceClass of services) {
      const instance = this.moduleRef.get<any>(ServiceClass);
      const prototype = Object.getPrototypeOf(instance);

      for (const propertyName of Object.getOwnPropertyNames(prototype)) {
        const descriptor = Object.getOwnPropertyDescriptor(prototype, propertyName);
        if (!descriptor || descriptor.get || descriptor.set) {
          continue;
        }
        const candidate = instance[propertyName];
        if (typeof candidate !== 'function') {
          continue;
        }
        const metadata = reflector.get<JobConfig>(MetadataKey.JobConfig, candidate);
        if (!metadata) {
          continue;
        }

        const { name: jobName, queue: queueName } = metadata;
        const label = `${ServiceClass.name}.${candidate.name}`;

        if (Object.hasOwn(this.handlers, jobName)) {
          const enumKey = getKeyByValue(JobName, jobName);
          const errorMessage = `Failed to add job handler for ${label}`;
          this.logger.error(
            `${errorMessage}. JobName.${enumKey} is already handled by ${this.handlers[jobName]!.label}.`,
          );
          throw new FrameleafStartupError(errorMessage);
        }

        this.handlers[jobName] = {
          label,
          jobName,
          queueName,
          handler: candidate.bind(instance),
        };
        this.logger.verbose(`Added job handler: ${jobName} => ${label}`);
      }
    }

    for (const [enumKey, jobName] of Object.entries(JobName)) {
      if (!this.handlers[jobName]) {
        const errorMessage = `Failed to find job handler for Job.${enumKey} ("${jobName}")`;
        this.logger.error(
          `${errorMessage}. Make sure to add the @OnJob({ name: JobName.${enumKey}, queue: QueueName.XYZ }) decorator for the new job.`,
        );
        throw new FrameleafStartupError(errorMessage);
      }
    }
  }

  startWorkers() {
    if (this.coordinator) {
      return;
    }
    if (!parentPort) {
      throw new Error('Job execution requires the supervised microservices worker');
    }

    const { port1, port2 } = new MessageChannel();
    const workerId = randomUUID();
    parentPort.postMessage({ type: 'queue-watchdog-port', workerId, port: port1 }, [port1]);

    const capacity = this.getExecutionCapacity();
    this.logger.log(
      `Queue execution capacity: ${capacity.value} jobs across all queues (${capacity.source}; up to ${readDatabasePoolSize() ?? DATABASE_POOL_SIZE} database sessions)`,
    );

    this.coordinator = new Worker(new URL('../workers/queue-coordinator.js', import.meta.url), {
      workerData: {
        workerId,
        capacity: capacity.value,
        queues: Object.values(QueueName),
        connection: this.configRepository.getEnv().database.config,
        supervisor: port2,
      },
      transferList: [port2],
    });

    this.coordinator.on('message', (message: QueueDispatch | { type: 'unavailable' }) => {
      switch (message.type) {
        case 'execute': {
          const abortController = new AbortController();
          const finished = this.execute(message.claim, abortController).finally(() => {
            this.active.delete(message.claim.id);
            this.coordinator?.postMessage({ type: 'settled', id: message.claim.id });
          });
          this.active.set(message.claim.id, { abort: abortController, finished });
          break;
        }
        case 'cancel': {
          this.active.get(message.id)?.abort.abort(new Error('Job deadline or lease expired'));
          break;
        }
        case 'holdsFailing': {
          const dbCodeSuffix = message.code ? ` (database error ${message.code})` : '';
          this.logger.warn(
            `Held and released jobs are not being updated: ${message.failures} failed attempts in a row${dbCodeSuffix}`,
          );
          break;
        }
        case 'heartbeatFailing': {
          const dbCodeSuffix = message.code ? ` (database error ${message.code})` : '';
          this.logger.warn(`Could not renew running jobs' leases${dbCodeSuffix}`);
          break;
        }
        case 'unavailable': {
          break;
        }
      }
    });

    this.coordinator.on('error', () => {
      this.logger.error('Queue coordinator failed; supervisor will recover the worker');
    });
  }

  private async execute(claim: QueueClaim, abortController: AbortController) {
    const admission = queueAdmission(this.store.db);
    let releaseExecutionSlot: (() => void) | undefined;
    let releaseObserverSlot: (() => void) | undefined;
    let handlerStarted = false;
    let claimSettled = false;

    const newContext = (progressUnits = 0): QueueExecution => ({
      claim,
      signal: abortController.signal,
      followups: [],
      adoptions: [],
      buffering: false,
      progressUnits,
      progress: (units) => this.coordinator?.postMessage({ type: 'progress', id: claim.id, units }),
    });
    let context = newContext();

    let stopEvidencePersisted = false;
    const persistStopEvidence = async () => {
      if (stopEvidencePersisted) {
        return;
      }
      stopEvidencePersisted = true;
      try {
        await retryOutcome(() => recordStoppedAttempt(this.store.db, claim.id, claim.token));
      } catch {
        this.logger.warn('Could not persist stopped-attempt evidence; output cleanup will retain it');
      }
    };

    try {
      if (this.stopping) {
        abortController.abort(new Error('Worker stopped'));
      }

      releaseObserverSlot = await deliverJobObservers.reserve(abortController.signal);
      releaseExecutionSlot = await admission.execution.acquire(abortController.signal);
      abortController.signal.throwIfAborted();

      handlerStarted = true;
      for (let reads = 1; ; reads++) {
        try {
          await queueExecution.run(context, () =>
            this.eventRepository.emit('JobRun', claim.queue as QueueName, toJobItem(claim)),
          );

          if (!claim.safeToRetry || claim.data?.operationId) {
            await persistStopEvidence();
          }
          abortController.signal.throwIfAborted();

          if (context.dependencyReason) {
            await persistStopEvidence();
            this.logThrottledDeferral(claim, context.dependencyReason);
            claimSettled = await retryOutcome(
              () => this.store.defer(claim, context.dependencyReason!),
              abortController.signal,
            );
            await this.wakeIfLockedKeyArrived(claim, context.dependencyReason, claimSettled);
            return;
          }

          if (context.outcome === 'failed') {
            throw new Error(context.lastProblem ?? NO_FAILURE_REASON);
          }

          const initialFollowupCount = context.followups.length;
          const initialAfterCommitCount = context.afterCommit?.length ?? 0;

          claimSettled = await retryOutcome(
            () =>
              queueExecution.run(context, () =>
                this.store.complete(claim, context.followups, async (tx) => {
                  await publicationTransaction.run(tx, async () => {
                    context.buffering = true;
                    for (const adopt of context.adoptions) {
                      await adopt(tx);
                    }
                    abortController.signal.throwIfAborted();
                  });
                }),
              ),
            abortController.signal,
            () => {
              context.followups.length = initialFollowupCount;
              if (context.afterCommit) {
                context.afterCommit.length = initialAfterCommitCount;
              }
            },
          );
          break;
        } catch (error) {
          // a refused publication was rolled back whole, and what this read collected goes with its context
          if (!(error instanceof ReadAgainError) || reads >= READS_PER_ATTEMPT || stopEvidencePersisted) {
            throw error;
          }
          await sleep(reads * READ_AGAIN_PAUSE_MS, undefined, { signal: abortController.signal }).catch(() => {});
          abortController.signal.throwIfAborted();
          context = newContext(context.progressUnits);
        }
      }

      if (claimSettled) {
        const releaseCallback = releaseObserverSlot;
        releaseObserverSlot = undefined;
        const drainHandle = Promise.withResolvers<void>();
        this.observerDeliveries.add(drainHandle.promise);

        void deliverJobObservers(
          context.afterCommit ?? [],
          () => this.logger.warn('Accepted job observer delivery unavailable'),
          () => {
            releaseCallback();
            this.observerDeliveries.delete(drainHandle.promise);
            drainHandle.resolve();
          },
        ).catch(() => {});

        this.recordDurationSample(claim.name as JobName, Date.now() - new Date(claim.startedAt).getTime());
      }
    } catch (error) {
      await persistStopEvidence();

      if (context.dependencyReason) {
        this.logThrottledDeferral(claim, context.dependencyReason);
      } else {
        const strainCause = abortController.signal.aborted ? abortController.signal.reason : error;
        if (STRAIN_SENSITIVE_QUEUES.has(claim.queue) && isServerStrain(strainCause)) {
          noteServerStrain();
        }
        this.logStructuredExecutionFailure(claim, context, abortController, error);
      }

      try {
        if (!handlerStarted || context.dependencyReason) {
          claimSettled = await retryOutcome(() =>
            this.store.defer(claim, context.dependencyReason ?? 'local-capacity'),
          );
          await this.wakeIfLockedKeyArrived(claim, context.dependencyReason, claimSettled);
          return;
        }

        claimSettled = await retryOutcome(() =>
          this.store.fail(
            claim,
            error instanceof Error ? error.message : 'Job failed',
            context.failureDiagnostics?.length
              ? async (tx) =>
                  publicationTransaction.run(tx, async () => {
                    for (const publishDiagnostic of context.failureDiagnostics!) {
                      await publishDiagnostic(tx);
                    }
                  })
              : undefined,
            {
              settlements: context.failureSettlements,
              interrupted: !!this.stopping && abortController.signal.aborted,
            },
          ),
        );
      } catch {
        this.logger.error('Could not persist job outcome; lease recovery is pending');
      }
    } finally {
      if (!claimSettled) {
        await persistStopEvidence();
        try {
          await retryOutcome(() =>
            this.store.fail(claim, 'Job deadline or cancellation requested', undefined, {
              stopRequestedOnly: !context.failureSettlements?.length,
              interrupted: !!this.stopping && abortController.signal.aborted,
              settlements: context.failureSettlements,
            }),
          );
        } catch {
          this.logger.error('Could not persist stopped job outcome; lease recovery is pending');
        }
      }

      forgetLockedClaim(claim.id);
      jobSettled(claim.queue);
      releaseExecutionSlot?.();
      releaseObserverSlot?.();
    }
  }

  private recordDurationSample(jobName: JobName, durationMs: number) {
    const samples = (this.durationSamples[jobName] ??= []);
    samples.push(durationMs);
    if (samples.length > ROLLING_WINDOW_SIZE) {
      samples.shift();
    }
  }

  private logStructuredExecutionFailure(
    claim: QueueClaim,
    context: QueueExecution,
    abortController: AbortController,
    error: unknown,
  ) {
    try {
      const code =
        error && typeof error === 'object' ? Object.getOwnPropertyDescriptor(error, 'code')?.value : undefined;
      const message =
        error && typeof error === 'object' ? Object.getOwnPropertyDescriptor(error, 'message')?.value : undefined;
      const sqlState = typeof code === 'string' && SQL_STATE_PATTERN.test(code) ? code : null;

      this.logger.error('Queue execution failed', {
        jobName: Object.values(JobName).includes(claim.name as JobName) ? claim.name : 'unknown',
        queue: Object.values(QueueName).includes(claim.queue as QueueName) ? claim.queue : 'unknown',
        attempt: Number.isSafeInteger(claim.attempt) && claim.attempt >= 0 ? claim.attempt : null,
        jobId: UUID_PATTERN.test(claim.id) ? claim.id : null,
        phase: context.buffering ? 'deferred_publication' : 'handler',
        category: sqlState ? 'database' : error instanceof Error ? 'error' : 'unknown',
        reasonCode:
          typeof message === 'string' ? (PUBLICATION_FAILURE_CODES.get(message) ?? 'other_error') : 'other_error',
        sqlState,
        aborted: abortController.signal.aborted,
      });
    } catch {
      // Never allow diagnostic logging errors to override the durable outcome.
    }
  }

  private async wakeIfLockedKeyArrived(claim: QueueClaim, reason: JobDependencyReason | undefined, settled: boolean) {
    if (reason !== 'locked-key-unavailable' || !lockedKeyLoadedSinceDeferral(claim.id) || !settled) {
      return;
    }
    try {
      await this.store.wakeDeferred([claim.id], 'locked-key-unavailable');
    } catch {
      this.logger.warn('Could not wake a job whose Locked key loaded while it ran; it runs within the hour');
    }
  }

  private logThrottledDeferral(claim: QueueClaim, reason: JobDependencyReason) {
    const queue = Object.values(QueueName).includes(claim.queue as QueueName) ? claim.queue : 'unknown';
    const throttleKey = `${queue}:${reason}`;
    const now = Date.now();
    if (now - (this.deferralLogTimestamps.get(throttleKey) ?? 0) < DEFERRAL_WARN_COOLDOWN_MS) {
      return;
    }
    this.deferralLogTimestamps.set(throttleKey, now);
    try {
      this.logger.warn(`Jobs in the ${queue} queue are waiting (${reason}); they retry automatically`);
    } catch {
      // Never allow diagnostic logging errors to disrupt deferral handling.
    }
  }

  stopWorkers(graceMs: number): Promise<void> {
    this.stopping ??= this.shutdownCoordinator(graceMs);
    return this.stopping;
  }

  private async shutdownCoordinator(graceMs: number) {
    this.coordinator?.postMessage({ type: 'stop' });

    const allSettled = Promise.allSettled(this.active.values().map(({ finished }) => finished)).then(() =>
      Promise.allSettled(this.observerDeliveries),
    );
    await Promise.race([allSettled, sleep(graceMs)]);

    for (const { abort } of this.active.values()) {
      abort.abort(new Error('Worker stopped'));
    }

    if (this.active.size === 0) {
      await this.coordinator?.terminate();
      this.coordinator = undefined;
    }
  }

  teardown() {}

  watchWorkers() {}

  async run({ name, data }: JobItem) {
    const registered = this.handlers[name];
    if (!registered) {
      throw new Error(`No handler for ${name}`);
    }

    const result = await registered.handler(data);
    const context = queueExecution.getStore();
    if (context) {
      context.outcome = result === JobStatus.Failed ? 'failed' : 'completed';
      context.skipped = result === JobStatus.Skipped;
    }

    return result;
  }

  /** Reports whether the currently executing metadata extraction job belongs to an import-derived run. */
  async isImportedMetadataJob(): Promise<boolean> {
    const claim = queueExecution.getStore()?.claim;
    if (!claim || claim.name !== JobName.AssetExtractMetadata) {
      return false;
    }

    const executor = publicationTransaction.getStore() ?? this.store.db;
    const {
      rows: [row],
    } = await sql<{ preserve: boolean }>`
      select exists (
        select 1 from job_run r
        where r.id = ${claim.runId}::uuid
          and r.kind in ('immich-import-derived', 'library-import-derived')
      ) as preserve
    `.execute(executor);

    if (typeof row?.preserve !== 'boolean') {
      throw new Error('Imported metadata context unavailable');
    }
    return row.preserve;
  }

  async collectFollowups(action: () => Promise<void>) {
    const context = queueExecution.getStore();
    if (!context) {
      return action();
    }

    const tracker = (context.followupCollection ??= { active: 0, buffering: context.buffering });
    tracker.active++;
    context.buffering = true;
    try {
      await action();
    } finally {
      if (--tracker.active === 0) {
        context.buffering = tracker.buffering;
        delete context.followupCollection;
      }
    }
  }

  getRollingAvgMs(name: JobName) {
    const samples = this.durationSamples[name];
    if (!samples?.length) {
      return null;
    }
    const total = samples.reduce((acc, value) => acc + value, 0);
    return total / samples.length;
  }

  setConcurrency(name: QueueName, concurrency: number) {
    void this.store
      .setConcurrency(name, concurrency)
      .catch(() => this.logger.error(`Unable to configure queue ${name}`));
  }

  isActive(name: QueueName) {
    return this.store.hasActiveWork(name);
  }

  isPaused(name: PausableWork) {
    return this.store.isPaused(name);
  }

  pause(name: PausableWork) {
    return this.store.pause(name, true);
  }

  /** Clears a manual queue pause without altering quiet hours or run holds. */
  resume(name: PausableWork) {
    return this.store.pause(name, false);
  }

  /** Sets or clears a queue's quiet-hours closure deadline. */
  setQueueSchedule(name: PausableWork, closedUntil: Date | null) {
    return this.store.setSchedule(name, closedUntil);
  }

  getQueueSchedule(name: PausableWork) {
    return this.store.getSchedule(name);
  }

  /** Whether it is paused, and until when quiet hours close it, in one read. */
  getQueueHold(name: PausableWork) {
    return this.store.hold(name);
  }

  /** Resolves effective worker execution capacity from environment, system setting, or auto-sizing. */
  getExecutionCapacity(): { value: number; source: 'environment' | 'setting' | 'automatic' } {
    const envCapacity = readJobCapacity();
    if (envCapacity !== undefined) {
      return { value: envCapacity, source: 'environment' };
    }
    if (this.configuredCapacity > 0) {
      return { value: clampJobCapacity(this.configuredCapacity), source: 'setting' };
    }
    return { value: automaticJobCapacity(), source: 'automatic' };
  }

  /** Updates worker execution capacity dynamically without requiring a restart. */
  setExecutionCapacity(setting: number) {
    this.configuredCapacity = Number.isFinite(setting) && setting > 0 ? setting : 0;
    const { value } = this.getExecutionCapacity();
    queueAdmission(this.store.db).execution.resize(value);
    this.coordinator?.postMessage({ type: 'capacity', value });
  }

  empty(name: QueueName) {
    return this.store.clear(name, ['pending', 'waiting']);
  }

  /** Cancels pending/waiting single-asset and facial-recognition jobs for removed assets. */
  async cancelAssetJobs(assetIds: string[]) {
    if (assetIds.length === 0) {
      return;
    }

    for (const queue of SINGLE_ASSET_QUEUES) {
      await this.store.clear(queue, ['pending', 'waiting'], assetIds);
    }

    const { rows: faces } = await sql<{ id: string }>`
      select id from asset_face
      where "assetId" = any(${assetIds}::uuid[])
    `.execute(this.store.db);

    await this.store.clear(
      QueueName.FacialRecognition,
      ['pending', 'waiting'],
      faces.map((face) => face.id),
    );
  }

  clear(name: QueueName, _type: QueueCleanType) {
    return this.store.clear(name, ['failed', 'needs_attention', 'blocked']);
  }

  retryImportedWork(runId: string, db: Kysely<DB>) {
    return this.store.retryRun(runId, db);
  }

  setRunHolds(runId: string, holds: RunHolds, db: Kysely<DB> = this.store.db) {
    return this.store.setRunHolds(runId, holds, db);
  }

  releaseRun(runId: string) {
    return this.store.releaseRun(runId);
  }

  runHasLiveWork(runId: string, options?: { ignoreParked?: boolean }, db?: Kysely<DB>) {
    return this.store.runHasLiveWork(runId, options, db);
  }

  async getRunStageProgress(
    runId: string,
  ): Promise<Array<{ name: JobName; queue: QueueName; total: number; done: number }>> {
    const stages = await this.store.runStageProgress(runId);
    const result: Array<{ name: JobName; queue: QueueName; total: number; done: number }> = [];
    for (const { name, total, done } of stages) {
      const registered = this.handlers[name as JobName];
      if (registered) {
        result.push({ name: name as JobName, queue: registered.queueName, total, done });
      }
    }
    return result;
  }

  forgetRunReads() {
    this.store.forgetRunReads();
  }

  retryFailed(name: QueueName, jobId?: string) {
    return this.store.retryFailed(name, jobId);
  }

  startNow(name: QueueName, jobId: string) {
    return this.store.startNow(name, jobId);
  }

  findOpenJob(queue: QueueName, name: JobName, itemId: string) {
    return this.store.findOpenJob(queue, name, itemId);
  }

  wakeLockedDeferrals(ids: string[]) {
    return this.store.wakeDeferred(ids, 'locked-key-unavailable');
  }

  async wakeDestinationDeferrals(queues?: readonly QueueName[]): Promise<number> {
    const unavailable = await this.store.wakeDeferredByReason('destination-unavailable', queues);
    const capacity = await this.store.wakeDeferredByReason('destination-capacity', queues);
    return unavailable + capacity;
  }

  nightHasLiveWork(name: QueueName, startedAt: string): Promise<boolean> {
    return this.store.nightHasLiveWork(name, startedAt);
  }

  getJobCounts(name: QueueName, ownerId?: string): Promise<JobCounts> {
    return this.store.counts(name, ownerId);
  }

  getJobCountsForDisplay(name: QueueName): Promise<JobCounts> {
    return this.store.countsForDisplay(name);
  }

  getAttentionCounts(
    pausedQueues: readonly QueueName[] = [],
  ): Promise<Map<QueueName, { failed: number; paused: number }>> {
    return this.store.attentionCounts(pausedQueues);
  }

  hasUnfinishedWork(name: QueueName, options: { includeHeld?: boolean } = {}): Promise<boolean> {
    return this.store.hasUnfinishedWork(name, options.includeHeld ?? true);
  }

  getPausedQueues(): Promise<Set<string>> {
    return this.store.pausedQueues();
  }

  async getQueuesWithUnfinishedWork(names: readonly QueueName[]): Promise<Set<string>> {
    return new Set(await this.store.queuesWithUnfinishedWork(names));
  }

  /** Reports whether any matching job in `queue` is actively running or immediately runnable. */
  async hasRunnableJobs(queue: QueueName, names: JobName[]): Promise<boolean> {
    const {
      rows: [row],
    } = await sql<{ live: boolean }>`
      select exists (
        select 1 from job
        where queue = ${queue}
          and state in ('pending', 'waiting', 'active')
          and name = any(${names}::text[])
          and (state = 'active' or ("dependencyReason" is null and "availableAt" <> 'infinity'::timestamptz))
      ) live
    `.execute(this.store.db);

    return row.live;
  }

  hasDedupJob(name: QueueName, id: string) {
    return this.store.hasDedup(name, id);
  }

  getQueueName(name: JobName): QueueName {
    return (this.handlers[name] as RegisteredJobHandler).queueName;
  }

  observeQueueRun(name: QueueName): Promise<QueueRun> {
    return this.store.observeQueueRun(name);
  }

  /** Collects `queue`/`queueAll` intents outside a transaction, then admits the run atomically. */
  async createRun(kind: string, selection: Record<string, unknown>, enqueue: () => Promise<void>) {
    if (runAdmissionStorage.getStore()) {
      throw new Error('Run admission cannot be nested');
    }

    const candidateRunId = randomUUID();
    const admissionBuffer = { intents: [] as QueueIntent[], open: true };
    try {
      await activeRunIdStorage.run(candidateRunId, () => runAdmissionStorage.run(admissionBuffer, enqueue));
    } finally {
      admissionBuffer.open = false;
    }

    const context = queueExecution.getStore();
    context?.signal.throwIfAborted();

    const admit = (tx: Transaction<DB>) =>
      this.store.admitRun(candidateRunId, kind, withNight(selection), admissionBuffer.intents, tx);

    if (context?.buffering) {
      context.adoptions.push(async (tx) => {
        await admit(tx);
      });
      return candidateRunId;
    }

    const { runId } = await this.runFenced(context, admit);
    this.store.forgetRunReads();
    return runId;
  }

  private runFenced<T>(
    context: QueueExecution | undefined,
    work: (tx: Transaction<DB>) => Promise<T>,
    leaseMs = QUEUE_TIMING.lease,
  ): Promise<T> {
    context?.signal.throwIfAborted();

    const verifyClaim = (tx: Transaction<DB>, lockRow: boolean) =>
      sql`select id from job where id = ${context!.claim.id}::uuid and token = ${context!.claim.token}::uuid
        and state = 'active' and "leaseExpiresAt" > clock_timestamp() and "cancelRequestedAt" is null
        ${lockRow ? sql`for update` : sql``}`.execute(tx);

    return this.store.db.transaction().execute(async (tx) => {
      if (context) {
        if ((await verifyClaim(tx, true)).rows.length === 0) {
          throw new Error('Producer lost its claim');
        }
        await sql`update job set "leaseExpiresAt" = greatest("leaseExpiresAt", clock_timestamp() + ${leaseMs} * interval '1 millisecond')
          where id = ${context.claim.id}::uuid`.execute(tx);
      }

      const result = await work(tx);

      if (context) {
        context.signal.throwIfAborted();
        if ((await verifyClaim(tx, false)).rows.length === 0) {
          throw new Error('Producer lost its claim');
        }
      }

      return result;
    });
  }

  listRuns(take: number, skip: number, foldNightly = false) {
    return this.store.listRuns(take, skip, foldNightly);
  }

  getRun(runId: string) {
    return this.store.getRun(runId);
  }

  recentFileCheck() {
    return recentFileCheck(this.store.db);
  }

  listRunItems(runId: string, take: number, skip: number) {
    return this.store.listRunItems(runId, take, skip);
  }

  reviewRunFailures(runId: string, privacy: RunFailurePrivacy, foldNightly = false) {
    return reviewRunFailures(this.store.db, runId, privacy, foldNightly);
  }

  /** Retries or stops failed items for `cause` within a run or folded overnight scope. */
  async actOnRunFailures(runId: string, cause: RunFailureCause, action: 'retry' | 'stop', foldNightly = false) {
    if (!foldNightly) {
      return action === 'retry' ? this.store.retryRunFailures(runId, cause) : this.store.stopRunFailures(runId, cause);
    }

    const resolved = await recentWorkScope(this.store.db, runId);
    if (!resolved) {
      return;
    }

    const matchingRoots = (await failureRoots(this.store.db, resolved.scope)).filter(
      (entry) => needsLook(entry) && entry.rank === causeRank(cause),
    );
    const supersededJobs = matchingRoots.flatMap(({ takenJobs }) => takenJobs);
    const affectedRoots = new Set<string>();
    let matchedAnyRun = false;

    for (const run of resolved.scope.runs) {
      if (action === 'stop' && !run.countsPhotos) {
        continue;
      }
      const runRoots = matchingRoots.filter(
        (entry) => entry.runIds.includes(run.id) && entry.rooted === run.countsPhotos,
      );
      if (runRoots.length === 0) {
        continue;
      }

      const scopeFilter = { items: runRoots.map(({ root }) => root), exclude: supersededJobs };
      const count =
        action === 'retry'
          ? await this.store.retryRunFailures(run.id, cause, scopeFilter)
          : await this.store.stopRunFailures(run.id, cause, scopeFilter);

      if (count === undefined) {
        continue;
      }
      matchedAnyRun = true;
      if (count > 0) {
        for (const { root } of runRoots) {
          affectedRoots.add(root);
        }
      }
    }

    return matchedAnyRun || matchingRoots.length === 0 ? affectedRoots.size : 0;
  }

  listQueueProblems(privacy: RunFailurePrivacy) {
    return listQueueProblems(this.store.db, privacy);
  }

  countQueueProblemItems() {
    return countQueueProblemItems(this.store.db);
  }

  clearRepeatedFailures(name: JobName) {
    return this.store.clearRepeatedFailures(this.getQueueName(name), name);
  }

  getQueueHolds() {
    return queueHolds(this.store.db);
  }

  getQueueProgress() {
    return queueProgress(this.store.db);
  }

  async actOnQueueProblem(cause: QueueProblemCause, action: 'retry' | 'stop') {
    let totalAffected = 0;
    const grouped = await queueProblemJobs(this.store.db, cause);

    for (const { queue, ids } of grouped) {
      for (let offset = 0; offset < ids.length; offset += 1000) {
        const batch = ids.slice(offset, offset + 1000);
        totalAffected +=
          action === 'retry'
            ? await this.store.retryFailed(queue, batch)
            : await this.store.stopFailedJobs(batch, cause === 'unsupported' ? 'unsupported' : 'unreadable');
      }
    }

    return totalAffected;
  }

  private intent(item: JobItem): QueueIntent {
    const context = queueExecution.getStore();
    const runId = activeRunIdStorage.getStore() ?? context?.claim.runId ?? undefined;

    const { [NIGHT_DATA_KEY]: _strippedNight, ...payloadWithoutNight } = (item.data ?? {}) as Record<string, unknown>;
    const causalPayload = inheritWorkflowCausation(payloadWithoutNight);
    const activeNight = nightWork.getStore();
    const data = activeNight ? { ...causalPayload, [NIGHT_DATA_KEY]: activeNight } : causalPayload;

    const queue = this.getQueueName(item.name);
    const options = resolveNamedJobOptions(item) ?? undefined;
    const subjectKey = String(data.id ?? data.assetId ?? sha256Hex(JSON.stringify(data)));
    const identityKey =
      options?.deduplication?.id ??
      options?.jobId ??
      (item.name === JobName.LandmarkInfer ? item.data?.trigger : undefined);

    const publicationSuffix =
      item.name === JobName.LockedSeal && context
        ? `/publication/${sha256Hex(JSON.stringify([context.claim.id, context.claim.token]))}`
        : '';

    const isUnsafeEnrichmentPostprocess =
      item.name === JobName.ImageEnrichmentPostprocess &&
      (data.cloudDescription || (Array.isArray(data.lockedIds) && data.lockedIds.length > 0));

    const safeToRetry =
      !data.operationId &&
      !isUnsafeEnrichmentPostprocess &&
      (IDEMPOTENT_JOBS.has(item.name) || isIdempotentRequest(item)) &&
      !JOBS_UNSAFE_TO_RERUN_AFTER_STOP.has(item.name) &&
      !JOBS_NOT_RETRIED.has(item.name);

    const deadlineMs =
      item.name === JobName.MediaImport || item.name === JobName.LibraryScanRun
        ? LONG_SCAN_DEADLINE_MS
        : ML_QUEUES.has(queue)
          ? QUEUE_TIMING.mlDeadline
          : QUEUE_TIMING.opaqueDeadline;

    const itemKey = runId
      ? subjectKey +
        (identityKey && identityKey !== subjectKey ? `/${identityKey}` : '') +
        publicationSuffix +
        (item.name === JobName.FacialRecognition && data.deferred ? '/deferred' : '')
      : undefined;

    // `onDemand`: someone is looking at the result now (a first view, a person photo they just chose), so the job
    // does not wait behind a library-wide thumbnail backlog.
    const prioritizeFront =
      item.name === JobName.MediaImport ||
      ((item.name === JobName.AssetGenerateThumbnails || item.name === JobName.PersonGenerateThumbnail) &&
        item.data.onDemand) ||
      // FL-2543: the night's own clean-up, which the rest of the night waits for
      (!!activeNight && queue === QueueName.BackgroundTask);

    return {
      name: item.name,
      data,
      queue,
      options,
      safeToRetry,
      sensitive: JOBS_WITH_SENSITIVE_DATA.has(item.name),
      deadlineMs,
      runId,
      itemKey,
      rootItemKey: context?.claim.rootItemKey ?? null,
      parentId: context?.buffering ? context.claim.id : undefined,
      ...(prioritizeFront && { front: true }),
    };
  }

  /** Ensures the current producer job has an associated `job_run` row and returns its ID. */
  async ensureProducerRun(): Promise<string | undefined> {
    const context = queueExecution.getStore();
    if (!context) {
      return undefined;
    }
    if (context.claim.runId) {
      return context.claim.runId;
    }

    const runId = randomUUID();
    const itemKey = `producer/${context.claim.id}`;
    await this.runFenced(context, async (tx) => {
      await sql`insert into job_run(id, kind, selection, "enumerationDone")
        values (${runId}::uuid, ${context.claim.name}, ${JSON.stringify(withNight({}))}::text::jsonb, true)`.execute(
        tx,
      );
      await sql`update job set "runId" = ${runId}::uuid, "itemKey" = ${itemKey}
        where id = ${context.claim.id}::uuid and token = ${context.claim.token}::uuid`.execute(tx);
    });

    context.claim.runId = runId;
    context.claim.itemKey = itemKey;
    return runId;
  }

  /** Runs a database-only setup callback once per producer claim and checkpoints its result in job data. */
  async prepareCheckpoint<T>(key: string, prepare: () => Promise<T>): Promise<T> {
    const context = queueExecution.getStore();
    if (!context) {
      return prepare();
    }

    const { claim } = context;
    return this.store.db.transaction().execute(async (tx) => {
      const {
        rows: [job],
      } = await sql<{ checkpoints: Record<string, T> | null }>`select data->'_producerCheckpoints' checkpoints
        from job where id = ${claim.id}::uuid and token = ${claim.token}::uuid and state = 'active'
        and "leaseExpiresAt" > clock_timestamp() and "cancelRequestedAt" is null for update`.execute(tx);

      if (!job) {
        throw new Error('Producer checkpoint lost its claim');
      }
      if (job.checkpoints && Object.hasOwn(job.checkpoints, key)) {
        return job.checkpoints[key];
      }

      const value = await publicationTransaction.run(tx, prepare);
      const { rows } = await sql`update job set data = jsonb_set(data, '{_producerCheckpoints}',
        coalesce(data->'_producerCheckpoints', '{}'::jsonb) || jsonb_build_object(${key}::text, ${JSON.stringify(value)}::text::jsonb))
        where id = ${claim.id}::uuid and token = ${claim.token}::uuid and "leaseExpiresAt" > clock_timestamp()
          and "cancelRequestedAt" is null returning id`.execute(tx);

      if (rows.length === 0) {
        throw new Error('Producer checkpoint lost its claim');
      }
      return value;
    });
  }

  /** Attaches an uploaded asset's job to an active burst run for the same owner, origin, and label. */
  async queueUpload(
    item: JobItem,
    origin: { ownerId: string; origin: RunOrigin; label: string | null; count: number },
  ) {
    if (queueExecution.getStore() || runAdmissionStorage.getStore()) {
      return this.queue(item);
    }

    const lockKey = `${origin.ownerId}/${origin.origin}/${origin.label ?? ''}`;
    await retryLockContention(undefined, () =>
      this.store.db.transaction().execute(async (tx) => {
        await sql`select pg_advisory_xact_lock(-1459, hashtext(${lockKey}))`.execute(tx);

        const {
          rows: [existingRun],
        } = await sql<{ id: string }>`
          select id from job_run
          where "ownerId" = ${origin.ownerId}::uuid
            and origin = ${origin.origin}
            and kind = ${UPLOAD_RUN_KIND}
            and label is not distinct from ${origin.label}
            and "createdAt" > now() - interval '12 hours'
            and ("finishedAt" is null or "finishedAt" > now() - interval '15 minutes')
          order by "createdAt" desc
          limit 1
        `.execute(tx);

        const runId = existingRun?.id ?? randomUUID();
        if (!existingRun) {
          await sql`
            insert into job_run(id, kind, selection, "enumerationDone", "ownerId", origin, label, "itemCount")
            values (
              ${runId}::uuid,
              ${UPLOAD_RUN_KIND},
              ${JSON.stringify(withNight({}))}::text::jsonb,
              true,
              ${origin.ownerId}::uuid,
              ${origin.origin},
              ${origin.label},
              0
            )
          `.execute(tx);
        }

        const intent = activeRunIdStorage.run(runId, () => this.intent(item));
        const inserted = await this.store.enqueue(
          [{ ...intent, rootItemKey: (item.data as { id: string }).id }],
          tx,
          existingRun ? undefined : runId,
        );

        if (inserted > 0 && origin.count > 0) {
          await sql`
            update job_run set "itemCount" = coalesce("itemCount", 0) + ${origin.count}
            where id = ${runId}::uuid
          `.execute(tx);
        } else if (inserted === 0 && !existingRun) {
          await sql`
            delete from job_run r
            where r.id = ${runId}::uuid
              and not exists (select 1 from job where "runId" = r.id)
          `.execute(tx);
        }
      }),
    );
  }

  private async ensureLibraryScanRunRow(tx: Transaction<DB>, identity: LibrarySourceIdentity) {
    await sql`insert into job_run(id, kind, selection, "enumerationDone", origin, "ownerId", "itemCount")
      values (${identity.operationId}::uuid, ${MediaOperationKind.LibraryScan},
        ${JSON.stringify(withNight({ libraryId: identity.libraryId }))}::text::jsonb, false, 'library',
        (select "ownerId" from library where id = ${identity.libraryId}::uuid), 0)
      on conflict do nothing`.execute(tx);
  }

  async prepareLibraryScanSource<T>(
    libraryId: string,
    create: (tx: Transaction<DB>) => Promise<{ operationId: string; value: T }>,
  ): Promise<T> {
    if (runAdmissionStorage.getStore() || publicationTransaction.getStore()) {
      throw new Error('Library submission requires its own fenced transaction');
    }

    return this.runFenced(queueExecution.getStore(), async (tx) => {
      const { operationId, value } = await create(tx);
      await this.ensureLibraryScanRunRow(tx, { operationId, libraryId });
      return value;
    });
  }

  async ensureLibraryScanSource(identity: LibrarySourceIdentity, _attachOrigin = true): Promise<void> {
    if (runAdmissionStorage.getStore() || publicationTransaction.getStore()) {
      throw new Error('Library source setup requires its own fenced transaction');
    }

    await this.runFenced(queueExecution.getStore(), async (tx) => {
      const { rows } = await sql`
        select id from media_operation
        where id = ${identity.operationId}::uuid
          and kind = ${MediaOperationKind.LibraryScan}
          and snapshot->>'libraryId' = ${identity.libraryId}
          and status not in ('completed', 'failed', 'cancelled')
        for update
      `.execute(tx);
      if (rows.length === 0) {
        throw new Error('Library source operation is no longer active');
      }
      await this.ensureLibraryScanRunRow(tx, identity);
    });
  }

  async commitLibraryScanBatch<T>(
    identity: LibrarySourceIdentity,
    examined: number,
    work: (
      tx: Transaction<DB>,
    ) => Promise<{ value: T; assetIds: string[]; metadataOnlyIds?: string[]; accepted: boolean }>,
    close = false,
    leaseMs?: number,
  ): Promise<T> {
    if (!Number.isSafeInteger(examined) || examined < 0 || examined > QUEUE_BATCH) {
      throw new Error('Library acceptance is limited to 250 examined items');
    }
    if (runAdmissionStorage.getStore() || publicationTransaction.getStore()) {
      throw new Error('Library acceptance cannot nest publication transactions');
    }

    const context = queueExecution.getStore();
    return retryLockContention(context?.signal, () =>
      this.runFenced(
        context,
        async (tx) => {
          const { value, assetIds, metadataOnlyIds = [], accepted } = await work(tx);
          if (!accepted) {
            return value;
          }

          const totalCount = assetIds.length + metadataOnlyIds.length;
          if (totalCount > QUEUE_BATCH) {
            throw new Error('Library acceptance is limited to 250 source intents');
          }

          await this.ensureLibraryScanRunRow(tx, identity);

          const payloads = [
            ...assetIds.map((id) => ({ id, source: 'upload' as const })),
            ...metadataOnlyIds.map((id) => ({ id })),
          ];
          const intents = payloads.map((data) => ({
            ...this.intent({ name: JobName.SidecarCheck, data }),
            runId: identity.operationId,
            itemKey: data.id,
            rootItemKey: data.id,
            parentId: undefined,
          }));

          await this.store.enqueue(intents, tx, identity.operationId);

          if (totalCount > 0) {
            await sql`
              update job_run set "itemCount" = coalesce("itemCount", 0) + ${totalCount}
              where id = ${identity.operationId}::uuid
            `.execute(tx);
          }

          if (close && value) {
            await this.store.finishEnumeration(identity.operationId, tx);
          }
          return value;
        },
        leaseMs,
      ),
    );
  }

  async settleLibraryScanSource<T>(
    operationId: string,
    update: (tx: Transaction<DB>) => Promise<T>,
    ended: (outcome: T) => boolean = () => true,
  ): Promise<T> {
    return this.store.db.transaction().execute(async (tx) => {
      const outcome = await update(tx);
      if (ended(outcome)) {
        await this.store.finishEnumeration(operationId, tx);
      }
      return outcome;
    });
  }

  settleTerminalLibrarySources(): Promise<number> {
    return this.store.settleTerminalLibrarySources();
  }

  /** Enqueues jobs from a keyset-paginated SQL selection, checkpointing cursor progress when inside a producer. */
  async queueSelection(
    name: JobName,
    selection:
      | SelectQueryBuilder<any, any, { id: string }>
      | ((after: string | null) => SelectQueryBuilder<any, any, { id: string }>),
    data: Record<string, unknown> = {},
    pageSize = SELECTION_PAGE_SIZE,
    cursorKey: string = name,
  ): Promise<{ runId: string; inserted: number }> {
    if (runAdmissionStorage.getStore()) {
      throw new Error('Run admission supports queue/queueAll, not queueSelection');
    }

    const context = queueExecution.getStore();
    const submittedRunId = activeRunIdStorage.getStore();
    const producerRunId = submittedRunId ?? (await this.ensureProducerRun());
    const baseIntent = this.intent({ name, data } as JobItem);
    const buildPageQuery = (after: string | null) => (typeof selection === 'function' ? selection(after) : selection);

    if (!context) {
      return retryLockContention(undefined, () =>
        this.store.db.transaction().execute(async (tx) => {
          const runId = producerRunId ?? randomUUID();
          if (!producerRunId) {
            await sql`
              insert into job_run(id, kind, selection, "enumerationDone")
              values (${runId}::uuid, ${name}, ${JSON.stringify(withNight({}))}::text::jsonb, true)
            `.execute(tx);
          }

          let totalInserted = 0;
          let cursor: string | null = null;
          while (true) {
            const page = await this.store.insertSelectionPage(
              { ...baseIntent, runId },
              buildPageQuery(cursor),
              cursor,
              pageSize,
              tx,
            );
            totalInserted += page.inserted;
            cursor = page.last;
            if (cursor === null) {
              return { runId, inserted: totalInserted };
            }
          }
        }),
      );
    }

    const runId = producerRunId!;
    const savedCursors = context.claim.data._selectionCursor as
      Record<string, { after: string | null; done: boolean; inserted?: number }> | undefined;
    const saved = savedCursors?.[cursorKey];

    let totalInserted = saved?.inserted ?? 0;
    if (saved?.done) {
      return { runId, inserted: totalInserted };
    }

    let cursor = saved?.after ?? null;
    do {
      const page = await retryLockContention(context.signal, () =>
        this.runFenced(context, async (tx) => {
          const batchResult = await this.store.insertSelectionPage(
            { ...baseIntent, runId },
            buildPageQuery(cursor),
            cursor,
            pageSize,
            tx,
          );
          await sql`
            update job
            set data = jsonb_set(
              data,
              '{_selectionCursor}',
              coalesce(data->'_selectionCursor', '{}'::jsonb) ||
                jsonb_build_object(
                  ${cursorKey}::text,
                  jsonb_build_object(
                    'after', ${batchResult.last}::text,
                    'done', ${batchResult.last === null},
                    'inserted', ${totalInserted + batchResult.inserted}::int
                  )
                )
            )
            where id = ${context.claim.id}::uuid and token = ${context.claim.token}::uuid
          `.execute(tx);
          return batchResult;
        }),
      );

      totalInserted += page.inserted;
      cursor = page.last;
      context.progress(++context.progressUnits);
    } while (cursor !== null);

    return { runId, inserted: totalInserted };
  }

  /** Captures an asset's source authority before I/O and registers an adoption check for commit time. */
  async guardAssetSource(assetId: string, { derivatives = true }: { derivatives?: boolean } = {}) {
    const context = queueExecution.getStore();
    if (!context) {
      return;
    }

    const source = await readAssetSource(publicationTransaction.getStore() ?? this.store.db, assetId, derivatives);
    if (!source) {
      return;
    }

    const assertCurrent = (tx?: Transaction<DB>) =>
      assertAssetSource(tx ?? publicationTransaction.getStore() ?? this.store.db, source);

    (context.sourceAuthorities ??= new Map()).set(assetId, {
      ownerId: source.ownerId,
      snapshot: source,
      assertCurrent,
    });

    deferJobAdoption(async () => {
      await assertPublicationSource(assetId, Buffer.from(source.checksum, 'hex'));
      await assertCurrent();
    });
  }

  /** Checks whether a thumbnail job in the same run can still produce a preview for `assetId`. */
  async previewMayArrive(assetId: string): Promise<boolean> {
    const runId = queueExecution.getStore()?.claim.runId;
    if (!runId) {
      return true;
    }

    const executor = publicationTransaction.getStore() ?? this.store.db;
    const { rows } = await sql<{ live: boolean }>`
      select state in ('pending', 'waiting', 'active') live
      from job
      where "runId" = ${runId}::uuid
        and "itemKey" = ${assetId}
        and name = ${JobName.AssetGenerateThumbnails}
    `.execute(executor);

    return rows[0]?.live ?? true;
  }

  /** Returns the destination ID previously pinned for `workload` on the active job claim, if any. */
  async pinnedDestination(workload: string): Promise<string | null> {
    const context = queueExecution.getStore();
    if (!context) {
      return null;
    }
    context.signal.throwIfAborted();

    const {
      rows: [row],
    } = await sql<{ destination: string | null }>`
      select data->'_queueDestinations'->>${workload}::text as destination
      from job
      where id = ${context.claim.id}::uuid and token = ${context.claim.token}::uuid
    `.execute(this.store.db);

    return row?.destination ?? null;
  }

  async pinDestination(workload: string, destinationId: string): Promise<string> {
    const context = queueExecution.getStore();
    if (!context) {
      return destinationId;
    }
    context.signal.throwIfAborted();

    const {
      rows: [row],
    } = await sql<{ destination: string }>`
      update job
      set data = jsonb_set(
        data,
        '{_queueDestinations}',
        coalesce(data->'_queueDestinations', '{}'::jsonb) ||
          jsonb_build_object(${workload}::text, coalesce(data->'_queueDestinations'->>${workload}, ${destinationId}))
      )
      where id = ${context.claim.id}::uuid
        and token = ${context.claim.token}::uuid
        and state = 'active'
        and "leaseExpiresAt" > clock_timestamp()
        and "cancelRequestedAt" is null
      returning data->'_queueDestinations'->>${workload} as destination
    `.execute(this.store.db);

    if (!row) {
      throw new Error('Destination admission lost its claim');
    }
    return row.destination;
  }

  /** Lets this job choose a computer again on its next try: the one it was tied to cannot do the work. */
  async unpinDestination(workload: string): Promise<void> {
    const context = queueExecution.getStore();
    if (!context) {
      return;
    }
    await sql`
      update job set data = data #- array['_queueDestinations', ${workload}]::text[]
      where id = ${context.claim.id}::uuid and token = ${context.claim.token}::uuid and state = 'active'
    `.execute(this.store.db);
  }

  async queueInTransaction(tx: Transaction<DB>, item: JobItem, runId?: string): Promise<void> {
    if (runAdmissionStorage.getStore()) {
      throw new Error('Run admission cannot use an independent transaction');
    }

    const context = queueExecution.getStore();
    const isCommittedEffect = TRANSACTIONAL_EFFECT_JOBS.has(item.name);
    if (context && !isCommittedEffect) {
      throw new Error('Queue-owned producers must use their completion transaction');
    }

    if (context) {
      context.signal.throwIfAborted();
      const { rows } =
        await sql`select id from job where id = ${context.claim.id}::uuid and token = ${context.claim.token}::uuid and state = 'active' and "leaseExpiresAt" > clock_timestamp() and "cancelRequestedAt" is null for update`.execute(
          tx,
        );
      if (rows.length === 0) {
        throw new Error('Duplicate decision lost its claim');
      }
    }

    const intent = isCommittedEffect
      ? queueExecution.exit(() => activeRunIdStorage.exit(() => this.intent(item)))
      : runId
        ? activeRunIdStorage.run(runId, () => this.intent(item))
        : this.intent(item);

    await this.store.enqueue([intent], tx);
  }

  async queueAllInTransaction(tx: Transaction<DB>, items: JobItem[]): Promise<void> {
    if (items.length === 0) {
      return;
    }
    if (queueExecution.getStore() || runAdmissionStorage.getStore()) {
      throw new Error('Queued work and run admission queue through their own transaction');
    }

    await this.store.enqueue(
      items.map((item) => this.intent(item)),
      tx,
    );
  }

  async queueAll(items: JobItem[]): Promise<void> {
    const intents = items.map((item) => this.intent(item));
    const context = queueExecution.getStore();
    context?.signal.throwIfAborted();

    const admission = runAdmissionStorage.getStore();
    if (admission) {
      if (!admission.open) {
        throw new Error('Run admission callback has already returned');
      }
      if (admission.intents.length + intents.length > QUEUE_BATCH) {
        throw new Error('Run admission is limited to 250 initial intents; use a manifest for bulk selections');
      }
      admission.intents.push(...(JSON.parse(JSON.stringify(intents)) as QueueIntent[]));
      return;
    }

    if (context?.buffering) {
      context.followups.push(...intents);
      return;
    }

    if (context) {
      for (let offset = 0; offset < intents.length; offset += QUEUE_BATCH) {
        const batch = intents.slice(offset, offset + QUEUE_BATCH);
        await this.runFenced(context, (tx) => this.store.enqueueFollowups(context.claim, batch, tx));
      }
      return;
    }

    await this.store.enqueue(intents);
  }

  queue(item: JobItem): Promise<void> {
    return this.queueAll([item]);
  }

  /** Enqueues standalone jobs outside any ambient run, committing in the active completion tx when buffering. */
  async queueOutsideRun(items: JobItem[]): Promise<void> {
    if (runAdmissionStorage.getStore()) {
      throw new Error('Run admission cannot queue work outside its run');
    }

    const intents = queueExecution.exit(() => activeRunIdStorage.exit(() => items.map((item) => this.intent(item))));
    const completionTx = queueExecution.getStore()?.buffering ? publicationTransaction.getStore() : undefined;
    await this.store.enqueue(intents, completionTx);
  }

  async waitForQueueCompletion(...queues: QueueName[]): Promise<void> {
    while ((await Promise.all(queues.map((queue) => this.store.hasUnfinishedWork(queue, false)))).some(Boolean)) {
      deferJobUntilDependency('source-unavailable');
      queueExecution.getStore()?.signal.throwIfAborted();
      await sleep(QUEUE_TIMING.scan);
    }
  }

  /** `isPublic` keeps only the jobs with a public name (true) or only the internal ones (false); omit it for both. */
  async searchJobs(name: QueueName, dto: QueueJobSearchDto, limit = 1000, isPublic?: boolean): Promise<QueueJobRow[]> {
    const statuses = dto.status ?? Object.values(QueueJobStatus);
    const { rows } = await sql<QueueJobRow>`
      select * from (
        select
          j.id,
          j.name,
          case when j.sensitive then '{}'::jsonb else j.data end data,
          (extract(epoch from j."createdAt") * 1000)::bigint::float8 timestamp,
          j.attempt "attemptsMade",
          j.error "failedReason",
          case
            when j.state in ('failed', 'needs_attention', 'blocked') then 'failed'
            when j."operationPaused" then 'paused'
            when j.state in ('pending', 'waiting') and j."availableAt" = 'infinity'::timestamptz then 'paused'
            when j.state in ('pending', 'waiting') and j."availableAt" > now() then 'delayed'
            when j.state in ('pending', 'waiting') and q.paused then 'paused'
            when j.state in ('pending', 'waiting') and coalesce(q."closedUntil" > now(), false) then 'delayed'
            when j.state = 'pending' then 'waiting'
            else j.state
          end status
        from (${reportedQueueJobs(name)}) j
        join job_queue q on q.name = j.queue
        ${dto.ownerId ? ownerJobs(dto.ownerId) : sql``}
      ) jobs
      where status = any(${statuses}::text[])
        ${isPublic === undefined ? sql`` : sql`and (name = any(${JobNameSchema.options}::text[])) = ${isPublic}::boolean`}
      order by timestamp desc, id
      limit ${limit}
    `.execute(this.store.db);

    const failedRows = rows.filter((row) => row.status === QueueJobStatus.Failed && row.id);
    if (failedRows.length > 0) {
      const { rows: diagnostics } = await sql<{
        id: string;
        asset: boolean;
        external: boolean;
        offline: boolean;
        finding: 'missing' | 'corrupt' | null;
        deadline: boolean;
      }>`
        select
          j.id,
          a.id is not null asset,
          a."libraryId" is not null external,
          coalesce(a."isOffline", false) offline,
          h.finding,
          coalesce(j."cancelReason" = 'deadline', false) deadline
        from job j
        left join asset a
          on a.id = case when pg_input_is_valid(j."rootItemKey", 'uuid') then j."rootItemKey"::uuid end
        left join lateral (
          select h.category::text finding
          from asset_health h
          where h."assetId" = a.id
            and h.category in ('missing', 'corrupt')
            and h."resolvedAt" is null
            and h."dismissedAt" is null
          order by h.category = 'missing' desc
          limit 1
        ) h on true
        where j.id = any(${failedRows.map((row) => row.id)}::uuid[])
      `.execute(this.store.db);

      const diagnosticsById = new Map(diagnostics.map((entry) => [entry.id, entry]));
      for (const row of failedRows) {
        const entry = diagnosticsById.get(row.id!);
        if (entry) {
          row.cause = queueProblemCause({ ...entry, error: row.failedReason ?? null });
        }
      }
    }

    return rows;
  }

  /** Returns `${jobId}/${token}` keys for attempts proven to have completed or recorded stop evidence. */
  async getStoppedClaims(claims: { jobId: string; token: string }[]): Promise<Set<string>> {
    if (claims.length === 0) {
      return new Set();
    }

    const jobIds = claims.map((entry) => entry.jobId);
    const tokens = claims.map((entry) => entry.token);

    const { rows } = await sql<{ jobId: string; token: string }>`
      select a."jobId", a.token
      from job_attempt a
      join unnest(${jobIds}::uuid[], ${tokens}::uuid[]) as c("jobId", token)
        on a."jobId" = c."jobId" and a.token = c.token
      where (a.outcome = 'completed' and a."finishedAt" is not null)
        or exists (
          select 1 from system_metadata m
          where m.key = 'frameleaf-attempt-evidence:' || a.token::text
            and m.value->>'jobId' = a."jobId"::text
            and m.value ? 'stoppedAt'
        )
        or exists (
          select 1 from system_metadata m
          where m.key = 'frameleaf-worker-stopped:' || a."workerId"::text
            and m.value->>'workerId' = a."workerId"::text
            and m.value ? 'stoppedAt'
        )
    `.execute(this.store.db);

    return new Set(rows.map((row) => `${row.jobId}/${row.token}`));
  }

  removeJob(name: JobName, jobID: string): Promise<void> {
    return this.store.cancelQueued(this.getQueueName(name), jobID);
  }

  async cancelWaitingFixes(assetId: string): Promise<void> {
    const queue = this.getQueueName(JobName.MediaHealthFixAsset);
    await this.store.cancelQueuedWithPrefix(queue, `fix-${assetId}/r`);
    await this.store.cancelQueuedWithPrefix(queue, `fix-${assetId}/searched`);
  }

  /** Checks whether an earlier active fix job is already running for `assetId`. */
  async isOtherFixRunning(assetId: string): Promise<boolean> {
    const currentJobId = queueExecution.getStore()?.claim.id ?? null;
    const { rows } = await sql`
      select 1 from job j
      where j.queue = ${this.getQueueName(JobName.MediaHealthFixAsset)}
        and j.name = ${JobName.MediaHealthFixAsset}
        and j.state = 'active'
        and j.data->>'id' = ${assetId}
        and (
          ${currentJobId}::uuid is null
          or (j."startedAt", j.id) < (
            select coalesce(o."startedAt", now()), o.id from job o where o.id = ${currentJobId}::uuid
          )
        )
      limit 1
    `.execute(this.store.db);

    return rows.length > 0;
  }

  async dispatchImportedWork(config?: ImportConfig): Promise<string> {
    const runId = await transferImportedWork(
      this.store.db,
      (name) => this.intent({ name, data: {} } as JobItem),
      config,
    );
    await this.store.finishEnumeration(runId);
    return runId;
  }

  prepareImportedLibraryWork(context: ReviewedImportContext, manager?: ManagerLibrarySetup): Promise<string> {
    return prepareLibraryImportWork(
      this.store.db,
      (name) => this.intent({ name, data: {} } as JobItem),
      context,
      manager,
    );
  }

  async dispatchImportedLibraryWork(context: ReviewedImportContext, manager?: ManagerLibrarySetup): Promise<string> {
    const runId = await this.prepareImportedLibraryWork(context, manager);
    await this.store.finishEnumeration(runId);
    return runId;
  }

  validateImportedLibraryWork(
    tx: ImportDatabase,
    context: ReviewedImportContext,
    manager?: ManagerLibrarySetup,
  ): Promise<string> {
    return validatePreparedLibraryImportWork(
      tx,
      (name) => this.intent({ name, data: {} } as JobItem),
      context,
      manager,
    );
  }
}
