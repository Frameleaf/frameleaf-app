import { WorkflowTrigger } from '@frameleaf/plugin-sdk';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { type Kysely, sql } from 'kysely';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { v7 as uuidv7 } from 'uuid';
import type { SystemConfig } from 'src/config.js';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { MediaOperation } from 'src/repositories/media-operation.repository.js';
import type { DB } from 'src/schema/index.js';
import type { RawImageInfo } from 'src/types.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { OnEvent } from 'src/decorators.js';
import {
  ASSET_DEVELOP_RECIPE_VERSION,
  AssetDevelopRevisionKind,
  AssetDevelopRevisionStatus,
} from 'src/dtos/asset-develop.dto.js';
import {
  AssetRestorationMode,
  AssetRestorationRegion,
  AssetRestorationSourceType,
  AssetRestorationStatus,
  DEFAULT_RESTORATION_REGION,
} from 'src/dtos/asset-restoration.dto.js';
import { CloudCreatePrices } from 'src/dtos/cloud-create.dto.js';
import {
  CloudMlJobActivityDto,
  CloudMlJobCreateDto,
  CloudMlJobEstimateRequestDto,
  CloudMlJobEstimateResponseDto,
  CloudMlJobResponseDto,
  CloudMlJobUpgradeDto,
  CloudMlJobUpgradeEstimateDto,
} from 'src/dtos/cloud-ml-job.dto.js';
import { StudioTranscriptionResultSchema } from 'src/dtos/studio-transcription.dto.js';
import {
  AssetType,
  AssetVisibility,
  ChecksumAlgorithm,
  Colorspace,
  DatabaseLock,
  FrameleafWorker,
  ImageFormat,
  JobName,
  MediaOperationDestination,
  MediaOperationKind,
  MediaOperationStatus,
  MlAdmissionRefusal,
  MlDestinationKind,
  MlWorkload,
  Permission,
  StorageFolder,
  SystemMetadataKey,
} from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AssetDevelopRepository } from 'src/repositories/asset-develop.repository.js';
import { AssetJobRepository } from 'src/repositories/asset-job.repository.js';
import { AssetRestoration, AssetRestorationRepository } from 'src/repositories/asset-restoration.repository.js';
import {
  CloudCreatePublication,
  CloudCreateQuotaError,
  CloudCreateSourceGoneError,
} from 'src/repositories/cloud-create.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import {
  CloudMlGateway,
  CloudTransferError,
  FrameleafCloudMlRepository,
} from 'src/repositories/frameleaf-cloud-ml.repository.js';
import { FrameleafCloudRepository } from 'src/repositories/frameleaf-cloud.repository.js';
import { InstanceIdentityRepository } from 'src/repositories/instance-identity.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LockedFileRepository } from 'src/repositories/locked-file.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MachineLearningRepository } from 'src/repositories/machine-learning.repository.js';
import { MediaOperationRepository } from 'src/repositories/media-operation.repository.js';
import { MediaRepository } from 'src/repositories/media.repository.js';
import { MlDestinationRepository, MlDestinationRow } from 'src/repositories/ml-destination.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { CloudCreateService } from 'src/services/cloud-create.service.js';
import { requireAccess } from 'src/utils/access.js';
import {
  CLOUD_CREATE_DEFAULT_STRENGTH,
  CLOUD_CREATE_MAX_PHOTOS,
  CLOUD_CREATE_MAX_PIXELS,
  CLOUD_CREATE_RESULT_MAX_BYTES,
  CloudMlJobCreateOutcome,
  cents,
  cloudCreateFileName,
  cloudCreateLabel,
  cloudCreateRequest,
} from 'src/utils/cloud-create.js';
import {
  CLOUD_ML_JOB_COST_POLL_MS,
  CLOUD_ML_JOB_COST_READS,
  CLOUD_ML_JOB_ESTIMATES_KEPT,
  CLOUD_ML_JOB_INPUT_TYPES,
  CLOUD_ML_JOB_LEASE_MS,
  CLOUD_ML_JOB_MAX_ESTIMATES,
  CLOUD_ML_JOB_MAX_POLL_MS,
  CLOUD_ML_JOB_MAX_TRANSIENT_FAILURES,
  CLOUD_ML_JOB_MAX_UNAUTHORIZED_READS,
  CLOUD_ML_JOB_POLL_MS,
  CLOUD_ML_JOB_PREPARING_RETRY_SECONDS,
  CLOUD_ML_JOB_PREVIEW_SECONDS,
  CLOUD_ML_JOB_PRICE_TOLERANCE,
  CLOUD_ML_JOB_RUNTIME_CAP_MESSAGE,
  CLOUD_ML_JOB_STEPS_PER_TICK,
  CLOUD_ML_JOB_TICK_MS,
  CLOUD_PHOTO_BATCH_MAX_ASSETS,
  CLOUD_PHOTO_OPERATION_SKUS,
  CloudMlJobCost,
  CloudMlJobEstimateRecord,
  CloudMlJobGenerative,
  CloudMlJobInput,
  CloudMlJobPhase,
  CloudMlJobResult,
  CloudMlJobSnapshot,
  CloudMlJobStudioCaptions,
  CloudMlJobUpgradeRecord,
  CloudMlJobUpscale,
  CloudMlJobWorkload,
  CloudVideoClip,
  cloudDeclaredFps,
  cloudMlJobActivity,
  cloudMlJobBackoffMs,
  cloudMlJobClientRef,
  cloudMlJobCostOf,
  cloudMlJobIdempotencyKey,
  cloudMlJobMonthStart,
  cloudMlJobRecordOf,
  cloudMlJobSpentUsd,
  cloudMlJobWorkload,
  cloudPhotoOperationRequest,
  cloudRestorationLimit,
  cloudRestorationSize,
  cloudSmoothMotionRefusal,
  cloudVideoClip,
  cloudVideoClipRefusal,
  cloudVideoRequest,
  cloudVideoSettingsRefusal,
  emptyCloudMlJobResult,
  isPlainVideoStream,
  orderedOutputs,
  outputsComplete,
  parseCloudMlJobResult,
  parseCloudMlJobSnapshot,
  perUnitEstimate,
  plannedWorkers,
  safeCloudMlJobSnapshot,
} from 'src/utils/cloud-ml-job.js';
import { getConfig } from 'src/utils/config.js';
import { defaultDevelopRecipe } from 'src/utils/develop-recipe.js';
import { EditOperationTracker } from 'src/utils/edit-operation-tracker.js';
import { EditOperationEdit } from 'src/utils/edit-operation.js';
import { lockedViewerOf } from 'src/utils/file.js';
import { CLOUD_GATES } from 'src/utils/frameleaf-cloud-gates.js';
import { CloudConnectionState, CloudMlGatewayDeps, resolveCloudGateway } from 'src/utils/frameleaf-cloud-gateway.js';
import { CloudJobInputError, FrameleafCloudJobClient } from 'src/utils/frameleaf-cloud-job-client.js';
import {
  CLOUD_GENERATIVE_RESULT_MAX_BYTES,
  CLOUD_RATE_LIMIT_DEFAULT_SECONDS,
  CLOUD_RESULT_OUTPUT_ID,
  CLOUD_TRANSCRIPTION_RESULT_MAX_BYTES,
  CLOUD_UPSCALE_RESULT_MAX_BYTES,
  CLOUD_VIDEO_MIN_SIDE,
  CloudCatalogEntry,
  CloudEstimate,
  CloudJobView,
  CloudUploadTarget,
  FrameleafCloudError,
  catalogGroupKey,
  cloudCustomerCost,
  cloudErrorCode,
  cloudRateLimitOf,
  cloudUpscaleAppliedScale,
  createResultSchema,
  estimateUsable,
  generativeEditResultSchema,
  isFinalCloudJobStatus,
  isIdempotencyInFlight,
  isIdempotencyKeyReused,
  isNewWorkPaused,
  offeredCatalogModels,
  pausedException,
  photoOperationResultSchema,
  transcriptionResultSchema,
  upscaleResultSchema,
} from 'src/utils/frameleaf-cloud.js';
import { GENERATIVE_SOFTWARE, assembleCloudGenerative } from 'src/utils/generative-edit.js';
import { isLockedPath, withPlainCopy } from 'src/utils/locked-read.js';
import { queueLockedSealOf } from 'src/utils/locked-seal-queue.js';
import { AudioChannelPolicy, findAudioLayoutMismatch, findAvAlignmentMismatch } from 'src/utils/media-policy.js';
import {
  EVEN_SIDES_FILTER,
  audioReattachOffsetSeconds,
  constantRateOptions,
  fullVideoUploadOutputOptions,
  previewClipOutputOptions,
  reattachAudioOutputOptions,
  strippedStillFormat,
  uploadClipOutputOptions,
} from 'src/utils/media-privacy.js';
import { mimeTypes } from 'src/utils/mime-types.js';
import { isNsfwHidingEnabled } from 'src/utils/misc.js';
import {
  ML_BUDGET_WINDOW_DAYS,
  MlDestinationNotFoundError,
  MlDestinationRefusedError,
  STOPS_CREATED_CLOUD_JOB,
  admissionRefusalOf,
  assertLocallyAllowed,
  cloudRouteAllows,
  consentUnconfirmedOf,
  selectMlDestination,
  storedAdmission,
} from 'src/utils/ml-destination.js';
import { photoColourRefusal } from 'src/utils/photo-monochrome.js';
import {
  RESTORATION_PREVIEW_EDGE,
  STAGE_STATUSES,
  assertPreviewStartInside,
  cappedOutputSize,
  isFullRegion,
  photoOperationLabel,
  photoOperationOf,
  previewExpiryAfterDecision,
  previewExpiryAfterReady,
  previewRegionPixels,
  restorationOutputPaths,
  resultExpiryAfterAbandon,
  storedDurationSeconds,
  toPhotoOperation,
} from 'src/utils/restoration.js';
import { mapTranscript, segmentsOfVtt } from 'src/utils/studio-transcription.js';

type CloudMlSettings = SystemConfig['frameleafCloud']['cloudMl'];

type Source = NonNullable<Awaited<ReturnType<AssetJobRepository['getForGenerateThumbnailJob']>>>;

const DAY_MS = 24 * 60 * 60 * 1000;

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** A whole video prepared for Frameleaf Cloud once, kept in its own folder for every estimate of it. */
const PREPARED_INPUT_PREFIX = 'cloud_ml_input_';
/** Bumped when the way a whole video is prepared changes, so an older copy is never reused. */
// 3, 4 (FL-1725): a source is copied only when it is a plain stream (`isPlainVideoStream`); 4 when that rule
// gained real presentation times, close keyframes and even sides
const PREPARED_INPUT_VERSION = 4;
/** The record written next to a prepared copy once it is complete. */
const PREPARED_INPUT_RECORD = 'prepared.json';

type PreparedCopy = { file: string; contentType: string; bytes: number; sha256: string };

/** Why a step was stopped from outside: its claim was lost, the owner cancelled, or the server stops. */
type StepAbort = 'lost' | 'cancel' | 'shutdown';

/** Even dimensions, as yuv420p encoders require. */
const even = (value: number) => Math.max(2, value - (value % 2));

/** How a job is read again: after the cloud's `Retry-After`, else the default, never longer than the maximum. */
const POLL_TIMING = { defaultMs: CLOUD_ML_JOB_POLL_MS, maxMs: CLOUD_ML_JOB_MAX_POLL_MS };

/** A stored preview region, or the default centre half when it cannot be read. */
const regionOf = (value: unknown): AssetRestorationRegion =>
  value && typeof value === 'object' && 'x' in value && 'y' in value && 'w' in value && 'h' in value
    ? (value as AssetRestorationRegion)
    : DEFAULT_RESTORATION_REGION;

/**
 * Why a step stopped. `retry` says whether the one automatic retry may help (a cloud that did not
 * answer, a transfer that broke); a refusal of the job itself (402, a model mismatch, a price that
 * moved) is reported at once and never retried.
 */
export class CloudMlJobFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retry: boolean,
  ) {
    super(message);
    this.name = 'CloudMlJobFailure';
  }
}

/** One claimed job in hand. */
type JobRun = {
  operation: MediaOperation;
  claimToken: string;
  snapshot: CloudMlJobSnapshot;
  result: CloudMlJobResult;
  now: Date;
};

/** A published file: moved from its work path to its final path inside the publishing transaction. */
type PublishedFile = {
  tmp: string;
  final: string;
  column: 'previewBeforePath' | 'previewAfterPath' | 'resultPath' | 'resultPreviewPath';
};

/** The refusal a failed call means for this job, as a failure it reports. */
const failureOf = (error: unknown): CloudMlJobFailure | null => {
  if (error instanceof CloudMlJobFailure) {
    return error;
  }
  if (error instanceof CloudJobInputError) {
    return new CloudMlJobFailure('cloud_ml_upload_mismatch', `${error.message}; nothing more is sent`, false);
  }
  if (error instanceof CloudTransferError) {
    // a broken transfer may pass on the automatic retry, which carries on from the recorded parts
    return new CloudMlJobFailure(`cloud_ml_transfer_${error.failure.replaceAll('-', '_')}`, error.message, true);
  }
  const refusal =
    error instanceof MlDestinationRefusedError ||
    error instanceof MlDestinationNotFoundError ||
    error instanceof FrameleafCloudError
      ? error.refusal
      : null;
  if (!refusal) {
    return null;
  }
  const transient = [
    MlAdmissionRefusal.CloudUnavailable,
    MlAdmissionRefusal.DestinationUnhealthy,
    MlAdmissionRefusal.QuotaExceeded,
  ].includes(refusal);
  return new CloudMlJobFailure(`cloud_ml_${refusal.replaceAll('-', '_')}`, errorMessage(error), transient);
};

/**
 * Frameleaf Cloud restoration, upscaling and Smooth motion jobs (FL-162, `CLD-202`).
 *
 * The owner asks for an estimate (`POST /cloud/ml/jobs/estimate`): the preview clip or crop, or the
 * whole file, is prepared on this server without any metadata, digested and sealed by Frameleaf Cloud
 * as metered GPU time × rate + a start fee per worker, shown p50–p90 with a per-photo or per-minute
 * figure and the AI Wallet. Confirming it (`POST /cloud/ml/jobs`, with the consent version and the
 * acknowledgement that the file leaves this server) creates a `media_operation` of kind
 * `cloud_ml_job`, which this worker then carries through, a step per claim:
 *
 * 1. **Submit** with the confirmed sealed estimate and `Idempotency-Key` = the operation id. An
 *    estimate the queue held past its 15 minutes is sealed again and sent only within 10 % of the
 *    confirmed high end; a 402 refuses the job as it is, never with a lighter model.
 * 2. **Upload** each input inline or in 8 MiB parts, recording every part, then **start** it.
 * 3. **Poll** with `If-None-Match` and `Retry-After` until the job ends. Frameleaf Cloud cuts a long
 *    video into 20–30 s chunks over at most five workers with a checkpoint per chunk; this server
 *    reads the job's progress and, when it ends, joins the per-shard outputs in order.
 * 4. **Collect**: every output is downloaded and checked against its SHA-256, the result is
 *    published as a new version of the asset, and only then is the job acknowledged
 *    (`DELETE /v2/jobs/{id}`, so the cloud purges it). What the job cost is recorded once, from its
 *    settlement.
 *
 * The cloud side of steps 2 to 4 is `FrameleafCloudJobClient`, shared by every workload. A restart, a
 * lost claim or the automatic retry resumes from the result by the cloud job id; a job is never
 * submitted twice. A cancel stops the cloud job (the hold is released, what ran is settled) and a
 * failure on the cloud's side is refunded in full by Frameleaf Cloud. Nothing ever moves to another
 * destination, and turning Frameleaf Cloud processing off stops every job.
 */
/**
 * FL-1080: once Frameleaf Cloud has completed a Create job, its results are made and charged, so it can no longer be
 * cancelled: the save that records the completion drops a cancel asked for meanwhile, and the repository refuses
 * later ones (`requestCancelWithin`). Until that save, a step's transfer is not stopped for a cancel either.
 */
const pastCancel = (run: JobRun) => !!run.snapshot.create && run.result.job?.status === 'completed';

/** FL-955: a batch photo an earlier confirmation already queued. */
const BATCH_ITEM_QUEUED = 'batch-item-queued';
const CLOUD_PHOTO_UNAVAILABLE = "Frameleaf Cloud isn't available for this yet";

/**
 * FL-2353: a refusal with a machine-readable `code` (an admission refusal or the Cloud link's state), so
 * the job dialog offers to set Frameleaf Cloud up only when that is what stands in the way.
 */
const setUpRefusal = (message: string, code: string) =>
  new BadRequestException({ message, error: 'Bad Request', statusCode: HttpStatus.BAD_REQUEST, code });

@Injectable()
export class CloudMlJobService {
  private tickHandle?: ReturnType<typeof setInterval>;
  private cleanupHandle?: ReturnType<typeof setInterval>;
  private active?: Promise<void>;
  private cleaning?: Promise<void>;
  private stopping = false;
  private idleCleanupStep = 0;
  private cleanupSkipsRemaining = 0;
  private cleanupSawWork = false;
  /** Aborted at shutdown: stops every transfer in flight, whose lease hands the job on. */
  private shutdown = new AbortController();
  private readonly workerId = `cloud-ml-job-${randomUUID()}`;
  /** Whole videos being prepared for an estimate, by prepared-copy folder; one per person at a time. */
  private readonly preparing = new Map<string, Promise<void>>();
  private readonly preparingBy = new Map<string, string>();
  /** Why the last preparation of a folder failed, told once to the next estimate of it. */
  private readonly preparingFailed = new Map<string, string>();

  constructor(
    private logger: LoggingRepository,
    private accessRepository: AccessRepository,
    private assetJobRepository: AssetJobRepository,
    private configRepository: ConfigRepository,
    private cryptoRepository: CryptoRepository,
    private databaseRepository: DatabaseRepository,
    private eventRepository: EventRepository,
    private frameleafCloudRepository: FrameleafCloudRepository,
    private frameleafCloudMlRepository: FrameleafCloudMlRepository,
    private instanceIdentityRepository: InstanceIdentityRepository,
    private jobRepository: JobRepository,
    private machineLearningRepository: MachineLearningRepository,
    private mediaOperationRepository: MediaOperationRepository,
    private mediaRepository: MediaRepository,
    private mlDestinationRepository: MlDestinationRepository,
    private restorationRepository: AssetRestorationRepository,
    private storageRepository: StorageRepository,
    private systemMetadataRepository: SystemMetadataRepository,
    /** FL-721: a restoration of a Locked item is sealed once published. */
    private lockedFileRepository?: LockedFileRepository,
    /** FL-906: a generative edit's version is made and published through the develop versions. */
    private assetDevelopRepository?: AssetDevelopRepository,
    /** FL-1080: Animate and Restyle results are added beside their originals. */
    private cloudCreateService?: CloudCreateService,
  ) {
    this.logger.setContext(CloudMlJobService.name);
  }

  @OnEvent({ name: 'AppBootstrap', workers: [FrameleafWorker.Microservices] })
  onBootstrap() {
    this.stopping = false;
    if (this.shutdown.signal.aborted) {
      this.shutdown = new AbortController();
    }
    this.tickHandle ??= setInterval(() => this.tick(), CLOUD_ML_JOB_TICK_MS);
    // cancels, acknowledgements and settlements run on their own timer, so a long transfer in one job
    // never holds up another job's cleanup
    this.cleanupHandle ??= setInterval(() => this.cleanupTick(), CLOUD_ML_JOB_COST_POLL_MS);
  }

  /** Stop taking steps and let the one in hand land; its lease hands the job to the next worker. */
  @OnEvent({ name: 'AppShutdown' })
  async onShutdown() {
    this.stopping = true;
    this.shutdown.abort('shutdown' satisfies StepAbort);
    if (this.tickHandle) {
      clearInterval(this.tickHandle);
      this.tickHandle = undefined;
    }
    if (this.cleanupHandle) {
      clearInterval(this.cleanupHandle);
      this.cleanupHandle = undefined;
    }
    await Promise.all([this.active, this.cleaning]);
  }

  tick() {
    if (this.active || this.stopping) {
      return;
    }
    this.active = this.drain()
      .catch((error) => this.logger.warn(`Frameleaf Cloud job worker failed: ${errorMessage(error)}`))
      .finally(() => {
        this.active = undefined;
      });
  }

  cleanupTick() {
    if (this.cleaning || this.stopping) {
      return;
    }
    if (this.cleanupSkipsRemaining > 0) {
      this.cleanupSkipsRemaining--;
      return;
    }
    this.cleanupSawWork = false;
    this.cleaning = this.cleanup()
      .then(() => {
        if (this.cleanupSawWork) {
          this.idleCleanupStep = 0;
          this.cleanupSkipsRemaining = 0;
        } else {
          this.idleCleanupStep = Math.min(this.idleCleanupStep + 1, 5);
          // Back off from 15 s up to 5 min (20 * 15 s) while no Cloud ML cleanup work exists.
          this.cleanupSkipsRemaining = Math.min(2 ** this.idleCleanupStep, 20) - 1;
        }
      })
      .catch((error) => {
        this.idleCleanupStep = 0;
        this.cleanupSkipsRemaining = 0;
        this.logger.warn(`Frameleaf Cloud job cleanup failed: ${errorMessage(error)}`);
      })
      .finally(() => {
        this.cleaning = undefined;
      });
  }

  /**
   * The passes over jobs no step holds: stop cancelled and failed cloud jobs, acknowledge finished
   * ones whose acknowledgement did not land, record settled costs, and drop lapsed estimates.
   */
  async cleanup(now = new Date()): Promise<void> {
    await this.releaseUnwatched();
    await this.reconcileCancelled(now);
    await this.finishPublishedCreates();
    await this.acknowledgeFinished();
    await this.settleFinished(now);
    await this.pruneEstimates(now);
  }

  /** The next due steps. */
  async drain(): Promise<void> {
    for (let step = 0; step < CLOUD_ML_JOB_STEPS_PER_TICK && !this.stopping; step++) {
      const claim = await this.mediaOperationRepository.claimNext({
        kinds: [MediaOperationKind.CloudMlJob],
        workerId: this.workerId,
        leaseMs: CLOUD_ML_JOB_LEASE_MS,
      });
      if (!claim) {
        return;
      }
      this.idleCleanupStep = 0;
      this.cleanupSkipsRemaining = 0;
      await this.step(claim.operation, claim.claimToken, new Date());
    }
  }

  /* ------------------------------------------------------------------ */
  /* Estimate and confirm                                                */
  /* ------------------------------------------------------------------ */

  /**
   * `POST /cloud/ml/jobs/estimate`: what the job would cost, before anything is sent. The input is
   * prepared here without metadata and digested, and Frameleaf Cloud seals an estimate for exactly
   * that input, model and request. The estimate is kept on this server under the id it answers with.
   */
  async estimate(
    auth: AuthDto,
    dto: CloudMlJobEstimateRequestDto,
    now = new Date(),
    /** FL-955: a photo of a confirmed batch, whose full render runs without a preview. */
    batch?: { batchId: string },
  ): Promise<CloudMlJobEstimateResponseDto> {
    if (dto.create) {
      return this.estimateCreate(auth, dto, now);
    }
    await requireAccess(this.accessRepository, { auth, permission: Permission.AssetEditCreate, ids: [dto.assetId] });
    const source = await this.requireSource(dto.assetId);
    const video = source.type === AssetType.Video;
    const sourceType = video ? AssetRestorationSourceType.Video : AssetRestorationSourceType.Image;
    const sizes = this.sourceSize(source);
    const durationSeconds = video ? this.durationOf(source) : null;
    if (dto.purpose === 'smooth-motion' && !video) {
      throw new BadRequestException('Smooth motion is for videos');
    }

    // the preview a full render inherits its model and settings from; without one, a full-stage
    // estimate is a quote for the whole file with the given settings, which cannot be confirmed (FL-348)
    const quoteOnly = dto.stage === 'full' && !dto.restorationId && !batch;
    const preview = dto.stage === 'full' && !quoteOnly && !batch ? await this.requireReviewedPreview(auth, dto) : null;
    const smooth = dto.purpose === 'smooth-motion';
    // FL-955: repair and colourise keep the photo's size, and a full render does what its preview did
    const photoOperation = preview ? photoOperationOf(preview.provenance) : toPhotoOperation(dto.operation);
    if (preview && toPhotoOperation(dto.operation) && toPhotoOperation(dto.operation) !== photoOperation) {
      throw new BadRequestException('Render this preview as the operation it was made with');
    }
    // FL-955: "Suggest colours anyway" for a hand-tinted print; a full render keeps what its preview chose
    const allowHandTinted =
      photoOperation === 'colourise' &&
      (preview
        ? (preview.provenance as { allowHandTinted?: boolean } | null)?.allowHandTinted === true
        : !!dto.allowHandTinted);
    if (photoOperation) {
      if (video || smooth) {
        throw new BadRequestException('Repair and Suggested colours work on photos');
      }
      const refusal =
        photoOperation === 'colourise'
          ? await photoColourRefusal(
              this.mediaRepository,
              this.logger,
              dto.assetId,
              (await this.assetJobRepository.getForGenerateThumbnailJob(dto.assetId))?.files ?? [],
              allowHandTinted,
            )
          : null;
      if (refusal) {
        throw new BadRequestException(refusal);
      }
    }
    const settings = preview
      ? {
          mode: preview.mode as AssetRestorationMode,
          upscale: preview.upscale,
          keepGrain: preview.keepGrain,
          factor: preview.mode === AssetRestorationMode.SmoothMotion ? preview.upscale : null,
          region: regionOf(preview.previewRegion),
        }
      : {
          mode: smooth
            ? AssetRestorationMode.SmoothMotion
            : photoOperation
              ? AssetRestorationMode.Faithful
              : (dto.mode ?? AssetRestorationMode.Faithful),
          upscale: smooth || photoOperation ? 1 : (dto.upscale ?? 2),
          keepGrain: photoOperation ? false : (dto.keepGrain ?? false),
          factor: smooth ? (dto.factor ?? 2) : null,
          region: dto.region ?? DEFAULT_RESTORATION_REGION,
        };
    if (smooth !== (settings.mode === AssetRestorationMode.SmoothMotion)) {
      throw new BadRequestException('Estimate a Smooth motion version as Smooth motion, and a restoration as one');
    }
    if (video) {
      assertPreviewStartInside(dto.region?.startSeconds, durationSeconds, CLOUD_ML_JOB_PREVIEW_SECONDS);
    }

    const workload = cloudMlJobWorkload(dto.purpose, sourceType);
    if (workload === 'upscale' && settings.mode === AssetRestorationMode.Creative) {
      throw new BadRequestException('Frameleaf Cloud restores photos by upscaling them; choose Faithful for a photo');
    }
    if (workload === 'upscale' && !photoOperation && settings.upscale === 1) {
      throw new BadRequestException('Frameleaf Cloud enlarges a photo 2× or 4×. Choose one of those.');
    }
    const appWorkload = this.appWorkloadOf(workload, settings.mode);
    const destination = await this.requireCloudDestination(dto.destinationId, appWorkload);
    const gateway = await this.requireGateway();

    const chosen = photoOperation
      ? this.photoOperationModel(photoOperation, preview)
      : await this.chooseModel(gateway, workload, settings.mode, dto.modelSku);
    const model = chosen.model;
    if (workload === 'restoration' || workload === 'interpolation') {
      // what this model does not run is said here, before a copy is prepared or an estimate is asked for
      const refusal = cloudVideoSettingsRefusal(workload, settings, model.limits);
      if (refusal) {
        throw new BadRequestException(refusal);
      }
    }
    const storedFps = Number(source.exifInfo?.fps);
    if (workload === 'interpolation' && storedFps > 0) {
      // the frame rate stored at metadata extraction answers the factor before a copy is made; the copy's
      // own rate is checked again in `describeClip`
      const factor = settings.factor ?? 2;
      const refusal = cloudSmoothMotionRefusal(cloudDeclaredFps(storedFps, factor), factor);
      if (refusal) {
        throw new BadRequestException(refusal);
      }
    }
    // a full render runs the model reviewed in its preview: the slider is only offered for a preview
    const offered = preview ? [model] : chosen.offered;
    if (preview) {
      // FL-115: the full render runs the model the owner reviewed in the preview, at the same revision
      const reviewed = this.previewModel(preview);
      if (reviewed?.sku !== model.sku || reviewed.rev !== model.rev) {
        throw this.modelMismatch('The model changed since the preview; request a new preview');
      }
    }

    const id = this.cryptoRepository.randomUUID();
    const workDir = path.join(
      StorageCore.getNestedFolder(StorageFolder.Thumbnails, source.ownerId, source.id),
      `cloud_ml_${id}`,
    );
    // a whole video is prepared once, in the background, and reused by every estimate of it
    const copy = video && dto.stage === 'full' ? await this.preparedWholeVideo(auth, source) : null;
    this.storageRepository.mkdirSync(workDir);
    let prepared: Awaited<ReturnType<CloudMlJobService['prepareInput']>>;
    let clip: CloudVideoClip | null = null;
    try {
      prepared = copy
        ? this.fromPreparedCopy(copy, workload, sizes, durationSeconds, smooth ? 1 : settings.upscale)
        : // FL-721 (spec §8.2): a sealed original is read from a plain copy, for a viewer allowed its key
          await withPlainCopy(
            source.originalPath,
            (originalPath) =>
              this.prepareInput(originalPath === source.originalPath ? source : { ...source, originalPath }, {
                workDir,
                stage: dto.stage,
                workload,
                sourceType,
                sizes,
                durationSeconds,
                region: settings.region,
                crop: !smooth,
                upscale: smooth ? 1 : settings.upscale,
              }),
            { viewerId: lockedViewerOf(auth) },
          );
      if (workload === 'restoration' || workload === 'interpolation') {
        clip = await this.describeClip(workload, prepared.input, settings.factor);
      }
    } catch (error) {
      await this.removeWorkDir(workDir);
      throw error instanceof CloudMlJobFailure ? new BadRequestException(error.message) : error;
    }

    // FL-2419: a model that makes less than was asked for is told how large, and a preview is made at the
    // scale the finished version will have, so it shows what the version will look like
    let version: CloudMlJobEstimateRecord['version'];
    let outputMax: { width: number; height: number } | undefined;
    if (clip && workload === 'restoration') {
      const whole = dto.stage === 'full' ? { width: clip.width, height: clip.height } : sizes;
      const size = cloudRestorationSize(whole, settings.upscale, cloudRestorationLimit(model.limits));
      version = { width: size.width, height: size.height, limited: !!size.outputMax, source: whole };
      outputMax = size.outputMax;
      if (outputMax && dto.stage === 'preview') {
        const scale = outputMax.width / whole.width;
        const side = (value: number) => Math.max(CLOUD_VIDEO_MIN_SIDE, Math.round(value * scale));
        outputMax = { width: side(clip.width), height: side(clip.height) };
      }
    }

    return this.quote(
      auth,
      gateway,
      {
        id,
        ownerId: source.ownerId,
        purpose: dto.purpose,
        stage: dto.stage,
        assetId: source.id,
        restorationId: preview?.id ?? null,
        sourceChecksumHex: Buffer.from(source.checksum).toString('hex'),
        sourceType: video ? 'video' : 'image',
        destinationId: destination.id,
        workload,
        appWorkload,
        settings,
        request: photoOperation
          ? cloudPhotoOperationRequest(photoOperation, prepared.size, allowHandTinted)
          : this.requestOf(workload, { ...settings, outputMax }, prepared.size, clip),
        inputs: [prepared.input],
        workDir,
        beforePath: prepared.beforePath,
        // a photo operation answers at exactly the size it was sent, above 4K included
        output: photoOperation ? prepared.size : (outputMax ?? prepared.output),
        ...(version && { version }),
        durationSeconds: prepared.durationSeconds,
        ...(photoOperation && { photoOperation }),
        ...(batch && { batchId: batch.batchId }),
      },
      {
        model,
        offered,
        quantity: video ? { unit: 'minute', value: (prepared.durationSeconds ?? 0) / 60 } : { unit: 'photo', value: 1 },
        upscaleOf:
          workload === 'upscale' && !photoOperation
            ? (sealed) => this.upscaleQuote(sealed, settings.upscale, prepared.size)
            : undefined,
        quoteOnly,
      },
      now,
    );
  }

  /**
   * FL-1304: what Studio captions would cost, before anything is sent. The clip's audio was extracted
   * into `input.workDir` on this server; Frameleaf Cloud seals an estimate for exactly that audio.
   */
  async estimateCaptions(
    auth: AuthDto,
    input: {
      destinationId: string;
      modelSku?: string;
      language: string | null;
      audioPath: string;
      workDir: string;
      durationSeconds: number;
      assetId: string | null;
      revisionId: string;
      studio: CloudMlJobStudioCaptions;
    },
    now = new Date(),
  ): Promise<CloudMlJobEstimateResponseDto> {
    try {
      const gateway = await this.requireGateway();
      const { model, offered } = await this.chooseModel(
        gateway,
        'transcription',
        AssetRestorationMode.Faithful,
        input.modelSku,
      );
      const destination = await this.requireCloudDestination(input.destinationId, MlWorkload.StudioAi, model);
      const { sha256, sizeInBytes } = await this.cryptoRepository.hashFileDigests(input.audioPath);
      return await this.quote(
        auth,
        gateway,
        {
          id: this.cryptoRepository.randomUUID(),
          ownerId: auth.user.id,
          purpose: 'transcription',
          stage: 'full',
          assetId: input.assetId ?? '',
          restorationId: input.revisionId,
          sourceChecksumHex: '',
          sourceType: 'audio',
          destinationId: destination.id,
          workload: 'transcription',
          appWorkload: MlWorkload.StudioAi,
          settings: { mode: 'captions', upscale: 1, keepGrain: false, factor: null, region: null },
          request: {
            language: input.language ?? 'auto',
            items: [{ inputId: 'a1', durationSec: input.durationSeconds, captions: { format: 'vtt' } }],
          },
          inputs: [
            {
              inputId: 'a1',
              contentType: 'audio/wav',
              bytes: sizeInBytes,
              sha256: sha256.toString('hex'),
              path: input.audioPath,
            },
          ],
          workDir: input.workDir,
          beforePath: null,
          // ponytail: a caption job has no picture, and only restorations read this
          output: { width: 1, height: 1 },
          durationSeconds: input.durationSeconds,
          studio: input.studio,
        },
        { model, offered, quantity: { unit: 'minute', value: input.durationSeconds / 60 }, quoteOnly: false },
        now,
      );
    } catch (error) {
      await this.removeWorkDir(input.workDir);
      throw error instanceof CloudMlJobFailure ? new BadRequestException(error.message) : error;
    }
  }

  /**
   * FL-906: what a generative edit would cost on Frameleaf Cloud, before anything is sent. The photo, its mask,
   * reference and words were prepared in `input.workDir` on this server without metadata; Frameleaf Cloud seals an
   * estimate for exactly those inputs. Confirming it (`POST /cloud/ml/jobs`) makes the version; nothing is made or
   * sent before that.
   */
  async estimateGenerative(
    auth: AuthDto,
    input: {
      assetId: string;
      ownerId: string;
      destinationId: string;
      modelSku?: string;
      workDir: string;
      inputs: CloudMlJobInput[];
      request: Record<string, unknown>;
      generative: NonNullable<CloudMlJobEstimateRecord['generative']>;
    },
    now = new Date(),
  ): Promise<CloudMlJobEstimateResponseDto> {
    try {
      const destination = await this.requireCloudDestination(
        input.destinationId,
        MlWorkload.RestorationCreative,
        undefined,
        true,
      );
      const gateway = await this.requireGateway();
      const { model, offered } = await this.chooseModel(
        gateway,
        'generative-edit',
        AssetRestorationMode.Creative,
        input.modelSku,
      );
      return await this.quote(
        auth,
        gateway,
        {
          id: this.cryptoRepository.randomUUID(),
          ownerId: input.ownerId,
          purpose: 'generative',
          stage: 'full',
          assetId: input.assetId,
          restorationId: null,
          sourceChecksumHex: input.generative.request.sourceChecksumHex,
          sourceType: 'image',
          destinationId: destination.id,
          workload: 'generative-edit',
          appWorkload: MlWorkload.RestorationCreative,
          settings: { mode: input.generative.mode, upscale: 1, keepGrain: false, factor: null, region: null },
          request: input.request,
          inputs: input.inputs,
          workDir: input.workDir,
          beforePath: null,
          output: input.generative.plan.canvas,
          durationSeconds: null,
          generative: input.generative,
        },
        { model, offered, quantity: { unit: 'photo', value: 1 }, quoteOnly: false },
        now,
      );
    } catch (error) {
      await this.removeWorkDir(input.workDir);
      throw error instanceof CloudMlJobFailure ? new BadRequestException(error.message) : error;
    }
  }

  /**
   * FL-906: whether a generative edit can go to Frameleaf Cloud now, from the last check (never a new one): set up,
   * turned on, allowed there under Where each job runs, and admitted (linked, entitled, consented, AI credit left and
   * under today's cap).
   */
  async generativeDestination(): Promise<{ destinationId: string | null; available: boolean; reason: string | null }> {
    const destination = (await this.mlDestinationRepository.getAll()).find(
      (row) => row.kind === MlDestinationKind.FrameleafCloud,
    );
    if (!destination) {
      return { destinationId: null, available: false, reason: 'not-set-up' };
    }
    const settings = await this.cloudMlSettings();
    if (!settings.enabled) {
      return { destinationId: destination.id, available: false, reason: 'turned-off' };
    }
    if (!cloudRouteAllows(settings, MlWorkload.RestorationCreative)) {
      return { destinationId: destination.id, available: false, reason: 'kept-on-this-server' };
    }
    const verdict = storedAdmission({
      destination,
      workload: MlWorkload.RestorationCreative,
      spentUsd:
        destination.budgetLimitUsd === null
          ? 0
          : await this.mlDestinationRepository.getSpend(
              destination.id,
              new Date(Date.now() - ML_BUDGET_WINDOW_DAYS * 24 * 60 * 60 * 1000),
            ),
      choices: {},
      generative: true,
    });
    return verdict.admitted
      ? { destinationId: destination.id, available: true, reason: null }
      : { destinationId: destination.id, available: false, reason: verdict.refusal };
  }

  /**
   * FL-1080: what an Animate or Restyle would cost, before anything is sent: a fixed price per result, nothing held,
   * and only results made are charged. Partners may create from photos they can see; the result is the requester's.
   * Each photo is prepared here as a JPEG without metadata; the hint, when given, is its own text input.
   */
  private async estimateCreate(
    auth: AuthDto,
    dto: CloudMlJobEstimateRequestDto,
    now: Date,
  ): Promise<CloudMlJobEstimateResponseDto> {
    const create = dto.create!;
    if (auth.sharedLink) {
      throw new ForbiddenException('Create is not available from a shared link');
    }
    const ids = [...new Set(create.kind === 'restyle' && create.assetIds ? create.assetIds : [dto.assetId])];
    if (!ids.includes(dto.assetId)) {
      throw new BadRequestException('The photos to restyle include the one named first');
    }
    if (ids.length > CLOUD_CREATE_MAX_PHOTOS) {
      throw new BadRequestException(`Restyle takes at most ${CLOUD_CREATE_MAX_PHOTOS} photos at once`);
    }
    if (create.kind === 'animate') {
      if (!create.movement || !create.lengthSeconds) {
        throw new BadRequestException('Choose a movement and a length to animate a photo');
      }
      if (create.style || create.strength !== undefined || (create.assetIds && create.assetIds.length > 1)) {
        throw new BadRequestException('Animate works on one photo at a time, with a movement and a length');
      }
    } else {
      if (!create.style) {
        throw new BadRequestException('Choose a style to restyle a photo');
      }
      if (create.movement || create.lengthSeconds || create.hint) {
        throw new BadRequestException('Restyle takes a style and a strength');
      }
    }
    await requireAccess(this.accessRepository, { auth, permission: Permission.AssetRead, ids });
    // the photos of others in the selection (a partner's, an album's, a space's) are left out
    const { own, known } = await this.ownCreatePhotos(auth, ids);
    const sources: Source[] = [];
    for (const id of own) {
      const source = await this.requireSource(id);
      if (source.type !== AssetType.Image) {
        throw new BadRequestException('Create works on photos; leave videos out');
      }
      if (!known.get(id) || known.get(id)!.trashed) {
        throw new BadRequestException('A photo in the trash is not sent to Frameleaf Cloud');
      }
      sources.push(source);
    }
    const destination = await this.requireCloudDestination(
      dto.destinationId,
      MlWorkload.RestorationCreative,
      undefined,
      true,
    );
    const gateway = await this.requireGateway();
    const { model, offered } = await this.chooseModel(
      gateway,
      create.kind,
      AssetRestorationMode.Creative,
      dto.modelSku,
    );

    const id = this.cryptoRepository.randomUUID();
    const workDir = path.join(
      StorageCore.getNestedFolder(StorageFolder.Thumbnails, auth.user.id, sources[0].id),
      `cloud_ml_${id}`,
    );
    this.storageRepository.mkdirSync(workDir);
    const inputs: CloudMlJobInput[] = [];
    const photos: Array<{ inputId: string; width: number; height: number }> = [];
    const items: Array<{ assetId: string; inputId: string; fileName: string }> = [];
    const hint = create.kind === 'animate' ? create.hint?.trim() || undefined : undefined;
    let hintId: string | null = null;
    try {
      for (const [index, source] of sources.entries()) {
        const inputId = `p${index + 1}`;
        // FL-721: a Locked original is read from a plain copy, for a viewer allowed its key
        const prepared = await withPlainCopy(
          source.originalPath,
          (originalPath) =>
            this.prepareCreatePhoto(
              originalPath === source.originalPath ? source : { ...source, originalPath },
              workDir,
              inputId,
            ),
          { viewerId: lockedViewerOf(auth) },
        );
        inputs.push(prepared.input);
        photos.push({ inputId, width: prepared.width, height: prepared.height });
        items.push({ assetId: source.id, inputId, fileName: source.originalFileName });
      }
      if (hint) {
        const file = path.join(workDir, 'hint.txt');
        await this.storageRepository.createFile(file, Buffer.from(hint, 'utf8'));
        const { sha256, sizeInBytes } = await this.cryptoRepository.hashFileDigests(file);
        hintId = 'h1';
        inputs.push({
          inputId: hintId,
          contentType: 'text/plain',
          bytes: sizeInBytes,
          sha256: sha256.toString('hex'),
          path: file,
        });
      }
    } catch (error) {
      await this.removeWorkDir(workDir);
      throw error instanceof CloudMlJobFailure ? new BadRequestException(error.message) : error;
    }
    this.requireCreateQuota(auth, create.kind === 'animate' ? (create.lengthSeconds ?? 10) : null, inputs);
    const settings = {
      kind: create.kind,
      ...(create.kind === 'animate'
        ? { movement: create.movement, lengthSeconds: create.lengthSeconds, ...(hint && { hint }) }
        : { style: create.style, strength: create.strength ?? CLOUD_CREATE_DEFAULT_STRENGTH }),
    };

    return this.quote(
      auth,
      gateway,
      {
        id,
        ownerId: auth.user.id,
        purpose: 'create',
        stage: 'full',
        assetId: sources[0].id,
        restorationId: null,
        sourceChecksumHex: Buffer.from(sources[0].checksum).toString('hex'),
        sourceType: 'image',
        destinationId: destination.id,
        workload: create.kind,
        appWorkload: MlWorkload.RestorationCreative,
        settings: { mode: create.kind, upscale: 1, keepGrain: false, factor: null, region: null },
        request: cloudCreateRequest(settings, photos, hintId),
        inputs,
        workDir,
        beforePath: null,
        output: { width: photos[0].width, height: photos[0].height },
        durationSeconds: null,
        // the prices are filled in from the sealed estimate
        create: { ...settings, items, unitUsd: 0, totalUsd: 0, sample: true, lockReason: null },
      },
      { model, offered, quantity: { unit: 'photo', value: sources.length }, quoteOnly: false },
      now,
    );
  }

  /**
   * FL-1080 (owner decision, December 11, 2026): Create sends a photo to Frameleaf Cloud and makes a copy its requester
   * owns, so it works only on the requester's own photos, whoever else can see them. Every entry point (estimate,
   * confirm) asks here; publication checks the same again. Forbidden when none of `ids` is theirs.
   */
  private async ownCreatePhotos(auth: AuthDto, ids: string[]) {
    const known = await this.createService().createRepository.getAssets(ids);
    const own = ids.filter((id) => known.get(id)?.ownerId === auth.user.id);
    if (own.length === 0) {
      throw new ForbiddenException('Create works only on your own photos');
    }
    return { own, known };
  }

  /** FL-1080: one photo for Animate or Restyle: a JPEG of its pixels, upright, without metadata, at most 64 MP. */
  private async prepareCreatePhoto(source: Source, workDir: string, inputId: string) {
    const { image } = await this.getConfig();
    const decoded = await this.decodeSource(source, image);
    const file = path.join(workDir, `${inputId}.jpg`);
    const pixels = decoded.info.width * decoded.info.height;
    const longest = Math.max(decoded.info.width, decoded.info.height);
    // the contract takes at most 64 MP; a larger photo is sent smaller, its shape kept
    const size =
      pixels > CLOUD_CREATE_MAX_PIXELS ? Math.floor(longest * Math.sqrt(CLOUD_CREATE_MAX_PIXELS / pixels)) : undefined;
    await this.mediaRepository.encodeDevelopOutput(
      decoded.data,
      decoded.info,
      {
        detail: { median: 0 },
        colorspace: decoded.colorspace,
        format: ImageFormat.Jpeg,
        quality: 95,
        ...(size && { size }),
      },
      file,
    );
    const meta = await this.mediaRepository.getImageMetadata(file);
    const { sha256, sizeInBytes } = await this.cryptoRepository.hashFileDigests(file);
    return {
      input: { inputId, contentType: 'image/jpeg', bytes: sizeInBytes, sha256: sha256.toString('hex'), path: file },
      width: meta.width,
      height: meta.height,
    };
  }

  /** FL-1080: the fixed price Frameleaf Cloud quotes for these results; an estimate without one is refused. */
  private fixedPrice(sealed: CloudEstimate, items: number): NonNullable<CloudMlJobEstimateResponseDto['perResult']> {
    if (!sealed.perResult) {
      throw new CloudMlJobFailure(
        'cloud_ml_estimate_unstable',
        'Frameleaf Cloud did not give a price per result for this; nothing was sent',
        false,
      );
    }
    if (sealed.perResult.items !== items) {
      throw new CloudMlJobFailure(
        'cloud_ml_estimate_unstable',
        'Frameleaf Cloud priced another number of photos; estimate again',
        false,
      );
    }
    return { ...sealed.perResult };
  }

  /**
   * FL-1080: refuse, before anything is sent or charged, results that would not fit in the requester's storage
   * quota: a clip counted at 2 MB a second, a restyled photo at the size of the photo sent.
   */
  private requireCreateQuota(
    auth: AuthDto,
    lengthSeconds: number | null,
    inputs: Array<{ bytes: number; contentType: string }>,
  ) {
    const { quotaSizeInBytes, quotaUsageInBytes } = auth.user;
    const photos = inputs.filter((input) => input.contentType === 'image/jpeg');
    const expected =
      lengthSeconds === null
        ? photos.reduce((sum, input) => sum + input.bytes, 0)
        : photos.length * lengthSeconds * 2_000_000;
    if (quotaSizeInBytes !== null && quotaSizeInBytes < quotaUsageInBytes + expected) {
      throw new BadRequestException('Quota has been exceeded!');
    }
  }

  /** FL-1080: the hub's state: whether Create can go to Frameleaf Cloud now and the AI Wallet, from the last check. */
  async createAvailability(): Promise<{
    destinationId: string | null;
    available: boolean;
    reason: string | null;
    availableUsd: number | null;
  }> {
    const verdict = await this.generativeDestination();
    const destination = verdict.destinationId
      ? await this.mlDestinationRepository.getById(verdict.destinationId)
      : null;
    const facts = destination?.lastProbeCloud ?? null;
    return {
      ...verdict,
      availableUsd: facts ? Math.max(0, cents(facts.balanceUsd - facts.heldUsd)) : null,
    };
  }

  private createPricesCache?: { at: number; prices: CloudCreatePrices | null };

  /**
   * FL-1080: the fixed prices Frameleaf Cloud quotes for Create, for the hub and menus before a photo is chosen.
   * Asked for with a declared stand-in photo (estimates read only what inputs declare; nothing is uploaded),
   * kept for ten minutes. Null when Create is not available or the cloud does not answer.
   */
  async createPrices(now = Date.now()): Promise<CloudCreatePrices | null> {
    if (this.createPricesCache && now - this.createPricesCache.at < 10 * 60 * 1000) {
      return this.createPricesCache.prices;
    }
    let prices: CloudCreatePrices | null = null;
    try {
      const { available } = await this.createAvailability();
      if (available) {
        const gateway = await this.requireGateway();
        const photo = { inputId: 'p1', contentType: 'image/jpeg', bytes: 1_000_000, sha256: 'a'.repeat(64) };
        const price = async (kind: 'animate' | 'restyle', lengthSeconds?: 5 | 10) => {
          const { model } = await this.chooseModel(gateway, kind, AssetRestorationMode.Creative, undefined);
          const sealed = await this.frameleafCloudMlRepository.createEstimate(gateway, {
            workload: kind,
            modelSku: model.sku,
            inputs: [photo],
            request: cloudCreateRequest(
              kind === 'animate'
                ? { kind, movement: 'gentle', lengthSeconds }
                : { kind, style: 'watercolour', strength: CLOUD_CREATE_DEFAULT_STRENGTH },
              [{ inputId: 'p1', width: 1000, height: 1000 }],
              null,
            ),
          } as Parameters<FrameleafCloudMlRepository['createEstimate']>[1]);
          return this.fixedPrice(sealed, 1);
        };
        const [five, ten, restyle] = await Promise.all([price('animate', 5), price('animate', 10), price('restyle')]);
        prices = {
          animate5Usd: five.unitUsd,
          animate10Usd: ten.unitUsd,
          restyleUsd: restyle.unitUsd,
          sample: five.sample || ten.sample || restyle.sample,
        };
      }
    } catch (error) {
      this.logger.warn(`The Create prices could not be read from Frameleaf Cloud: ${errorMessage(error)}`);
    }
    this.createPricesCache = { at: now, prices };
    return prices;
  }

  private createService(): CloudCreateService {
    if (!this.cloudCreateService) {
      throw new Error('Create needs its results service');
    }
    return this.cloudCreateService;
  }

  /** Seal an estimate of a prepared job with Frameleaf Cloud, keep it, and answer it as the dialog shows it. */
  private async quote(
    auth: AuthDto,
    gateway: CloudMlGateway,
    draft: Omit<
      CloudMlJobEstimateRecord,
      | 'createdBy'
      | 'createdAt'
      | 'expiresAt'
      | 'model'
      | 'computeSku'
      | 'sealed'
      | 'approved'
      | 'consent'
      | 'operationId'
    >,
    options: {
      model: CloudCatalogEntry;
      offered: CloudCatalogEntry[];
      quantity: { unit: 'minute' | 'photo'; value: number };
      upscaleOf?: (sealed: CloudEstimate) => CloudMlJobUpscale;
      quoteOnly: boolean;
    },
    now: Date,
  ): Promise<CloudMlJobEstimateResponseDto> {
    const { id, workDir, workload, appWorkload, request } = draft;
    const { offered, quantity, upscaleOf, quoteOnly } = options;
    let model = options.model;
    let sealed: CloudEstimate;
    let wallet: Awaited<ReturnType<FrameleafCloudMlRepository['getWallet']>>;
    let consent: Awaited<ReturnType<FrameleafCloudMlRepository['getConsent']>>;
    try {
      sealed = await this.frameleafCloudMlRepository.createEstimate(gateway, {
        workload,
        modelSku: model.sku,
        inputs: draft.inputs.map((input) => this.toCloudInput(input)),
        request,
      } as Parameters<FrameleafCloudMlRepository['createEstimate']>[1]);
      if (draft.photoOperation) {
        // not in the catalogue: the sealed estimate is what names its revision, compute and rate
        if (!sealed.routing) {
          throw this.photoOperationUnavailable();
        }
        model = {
          ...model,
          rev: model.rev || sealed.modelRev,
          computeSku: sealed.computeSku,
          rate: { ...model.rate, perSecondUsd: sealed.routing.perSecondUsd, startFeeUsd: sealed.routing.startFeeUsd },
        };
      }
      if (sealed.modelSku !== model.sku || sealed.modelRev !== model.rev) {
        throw this.modelMismatch('Frameleaf Cloud estimated another revision of this model; choose the model again');
      }
      [wallet, consent] = await Promise.all([
        this.frameleafCloudMlRepository.getWallet(gateway),
        this.frameleafCloudMlRepository.getConsent(gateway),
      ]);
    } catch (error) {
      await this.removeWorkDir(workDir);
      // FL-961: no approved price or pinned model yet. Nothing was held, and no cost is shown.
      if (
        draft.photoOperation &&
        error instanceof FrameleafCloudError &&
        error.refusal === MlAdmissionRefusal.ModelMismatch
      ) {
        throw this.photoOperationUnavailable();
      }
      throw this.clientError(error);
    }

    let upscale: CloudMlJobUpscale | undefined;
    try {
      upscale = upscaleOf?.(sealed);
    } catch (error) {
      await this.removeWorkDir(workDir);
      throw error instanceof CloudMlJobFailure ? new BadRequestException(error.message) : error;
    }
    // the version is the photo times the factor it really gets, never capped again here
    const output = upscale
      ? { width: upscale.input.width * upscale.appliedScale, height: upscale.input.height * upscale.appliedScale }
      : draft.output;
    const workers = sealed.routing?.plannedWorkers ?? plannedWorkers(sealed, model.rate.startFeeUsd);
    const availableUsd = Math.max(0, wallet.balanceUsd - wallet.heldUsd);
    // FL-1080: Animate and Restyle are a fixed price per delivered result; nothing is held
    let fixed: CloudMlJobEstimateResponseDto['perResult'] | null;
    try {
      fixed = draft.create ? this.fixedPrice(sealed, draft.create.items.length) : null;
    } catch (error) {
      await this.removeWorkDir(workDir);
      throw error instanceof CloudMlJobFailure ? new BadRequestException(error.message) : error;
    }
    const record: CloudMlJobEstimateRecord = {
      ...draft,
      createdBy: auth.user.id,
      createdAt: now.toISOString(),
      expiresAt: sealed.expiresAt,
      model: { sku: model.sku, rev: model.rev, label: model.label },
      computeSku: sealed.computeSku,
      output,
      ...(upscale && { upscale }),
      sealed: sealed.estimate,
      approved: {
        estimateId: id,
        p50Usd: cloudCustomerCost(sealed).p50,
        p90Usd: cloudCustomerCost(sealed).p90,
        holdUsd: cloudCustomerCost(sealed).hold,
        startupUsd: sealed.cost.startup,
        minimumUsd: sealed.cost.minimum,
        startFeeUsd: sealed.routing?.startFeeUsd ?? model.rate.startFeeUsd,
        perSecondUsd: sealed.routing?.perSecondUsd ?? model.rate.perSecondUsd,
        ...(sealed.routing && { approvedMaximumUsd: sealed.routing.approvedMaximumUsd }),
        plannedWorkers: workers,
        coldStartSeconds: sealed.seconds.coldStart,
        runSeconds: sealed.seconds.run,
        basis: sealed.basis,
      },
      consent: { version: consent.requiredVersion, textSha256: consent.textSha256 },
      operationId: null,
      ...(draft.create &&
        fixed && {
          create: { ...draft.create, unitUsd: fixed.unitUsd, totalUsd: fixed.totalUsd, sample: fixed.sample },
        }),
    };
    await this.keepEstimate(record, now);
    const quotedModel = {
      ...this.modelOf(model),
      perSecondUsd: record.approved.perSecondUsd,
      startFeeUsd: record.approved.startFeeUsd,
      ...(sealed.routing && sealed.computeSku !== model.computeSku && { gpu: 'Higher GPU tier' }),
    };

    return {
      estimateId: id,
      expiresAt: sealed.expiresAt,
      workload: appWorkload,
      model: quotedModel,
      models: offered
        .toSorted((a, b) => a.rank - b.rank)
        .map((entry) => (entry.sku === quotedModel.sku ? quotedModel : this.modelOf(entry))),
      basis: sealed.basis,
      p50Usd: cloudCustomerCost(sealed).p50,
      p90Usd: cloudCustomerCost(sealed).p90,
      startupUsd: sealed.cost.startup,
      startFeeUsd: record.approved.startFeeUsd,
      perSecondUsd: record.approved.perSecondUsd,
      ...(sealed.routing && { approvedMaximumUsd: sealed.routing.approvedMaximumUsd }),
      holdUsd: cloudCustomerCost(sealed).hold,
      minimumUsd: sealed.cost.minimum,
      plannedWorkers: workers,
      coldStartSeconds: sealed.seconds.coldStart,
      runSeconds: sealed.seconds.run,
      perUnit: {
        ...perUnitEstimate({ cost: cloudCustomerCost(sealed) }, quantity),
        quantity: Math.round(quantity.value * 100) / 100,
      },
      availableUsd,
      dailyCapUsd: wallet.dailyCapUsd,
      spentTodayUsd: wallet.spentTodayUsd,
      consent: { version: consent.requiredVersion, summary: consent.summary, documentUrl: consent.documentUrl },
      refusal: this.walletRefusal(wallet, availableUsd, fixed ? fixed.totalUsd : cloudCustomerCost(sealed).hold),
      // everyone may see what a job would cost; only those allowed may confirm it
      permission: await this.spendPermission(
        auth,
        fixed ? fixed.totalUsd : (sealed.routing?.approvedMaximumUsd ?? cloudCustomerCost(sealed).hold),
        now,
        {
          exactHold: !!sealed.routing,
        },
      ),
      upscale: upscale
        ? {
            requestedScale: upscale.requestedScale,
            appliedScale: upscale.appliedScale,
            lowered: upscale.lowered,
            outputWidth: output.width,
            outputHeight: output.height,
          }
        : null,
      ...(draft.version && {
        versionSize: {
          width: draft.version.width,
          height: draft.version.height,
          sourceWidth: draft.version.source.width,
          sourceHeight: draft.version.source.height,
          // an odd side is rounded down to an even one: that is not a smaller video
          smaller: draft.version.width < draft.version.source.width - 1,
        },
      }),
      quoteOnly,
      ...(fixed && { perResult: fixed }),
    };
  }

  /**
   * FC-46 (owner decision 2026-09-27): the factor a photo upscale really gets. The 64 MP output cap
   * stays, so the cloud lowers the factor of a photo the requested one would take over it and says so
   * in `EstimateResponse.upscale`; the owner sees it before confirming, since it changes what is made
   * and paid for. The cloud's answer is checked against the same rule it decides with.
   */
  private upscaleQuote(
    sealed: CloudEstimate,
    requested: number,
    size: { width: number; height: number },
  ): CloudMlJobUpscale {
    const requestedScale = requested === 4 ? 4 : 2;
    const quoted = sealed.upscale?.items.find((item) => item.inputId === 'v1')?.scale;
    const expected = cloudUpscaleAppliedScale(size.width, size.height, requestedScale);
    if (expected === null) {
      throw new CloudMlJobFailure(
        'cloud_ml_input_too_large',
        'This photo is too large to upscale on Frameleaf Cloud: even 2× would go over the 64 MP limit',
        false,
      );
    }
    if (quoted !== undefined && quoted !== expected) {
      throw new CloudMlJobFailure(
        'cloud_ml_estimate_unstable',
        `Frameleaf Cloud quoted ${quoted}× for a photo this server expected at ${expected}×; request a new estimate`,
        false,
      );
    }
    const appliedScale = quoted ?? expected;
    return {
      requestedScale,
      appliedScale,
      lowered: appliedScale < requestedScale || (sealed.upscale?.lowered.includes('v1') ?? false),
      input: { width: size.width, height: size.height },
    };
  }

  /**
   * Whether this person may confirm a job that holds `holdUsd` (FL-162 owner decision, 2026-09-26).
   * Administrators always may. Anyone else only when an administrator allowed them
   * (`frameleafCloud.cloudMl.spenders`), and, with a monthly limit, only while this month's settled
   * charges plus the holds of their unsettled jobs plus this job's hold stay within it.
   */
  async spendPermission(
    auth: AuthDto,
    holdUsd: number,
    now: Date,
    options?: { exactHold?: boolean; excludeLocationScanId?: string },
  ): Promise<CloudMlJobEstimateResponseDto['permission']> {
    if (auth.user.isAdmin) {
      return { canConfirm: true, reason: null, monthlyCapUsd: null, spentThisMonthUsd: null };
    }
    const { spenders } = await this.cloudMlSettings();
    const spender = spenders.find((entry) => entry.userId === auth.user.id);
    if (!spender) {
      return { canConfirm: false, reason: 'not-allowed', monthlyCapUsd: null, spentThisMonthUsd: null };
    }
    if (spender.monthlyCapUsd === null) {
      return { canConfirm: true, reason: null, monthlyCapUsd: null, spentThisMonthUsd: null };
    }
    const rows = options?.excludeLocationScanId
      ? await this.mediaOperationRepository.listCloudMlJobSpend(
          auth.user.id,
          cloudMlJobMonthStart(now),
          options.excludeLocationScanId,
        )
      : await this.mediaOperationRepository.listCloudMlJobSpend(auth.user.id, cloudMlJobMonthStart(now));
    const store = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafCloudMlJobEstimates);
    const reservations = new Map<string, { maximum: number; operationId: string; attemptedAt: string }>();
    for (const upgrade of store?.upgrades ?? []) {
      if (
        upgrade.createdBy === auth.user.id &&
        upgrade.attemptedAt &&
        upgrade.operationId !== options?.excludeLocationScanId
      ) {
        reservations.set(upgrade.quote.jobId, {
          maximum: Math.max(
            reservations.get(upgrade.quote.jobId)?.maximum ?? 0,
            upgrade.quote.routing.approvedMaximumUsd,
          ),
          operationId: upgrade.operationId,
          attemptedAt: upgrade.attemptedAt,
        });
      }
    }
    const reserved = rows.map((row) => {
      if (!('result' in row)) return row;
      const result = parseCloudMlJobResult(row.result);
      const jobId = result.job?.jobId ?? row.remoteJobId ?? '';
      const reservation = reservations.get(jobId);
      reservations.delete(jobId);
      return !reservation || row.settledUsd !== null || result.cost
        ? row
        : { reservedUsd: Math.max(cloudMlJobSpentUsd([row]), reservation.maximum), settledUsd: null };
    });
    // An owner can approve an upgrade to a job originally confirmed by another permitted person.
    for (const reservation of reservations.values()) {
      const operation = await this.mediaOperationRepository.getForOwner(reservation.operationId, auth.user.id);
      if (this.keepUpgradeReservation(operation, reservation.attemptedAt, now)) {
        const result = parseCloudMlJobResult(operation!.result);
        reserved.push({ reservedUsd: reservation.maximum, settledUsd: result.cost?.totalUsd ?? null });
      }
    }
    const spent = cloudMlJobSpentUsd(reserved);
    // a job the queue held past its estimate may be resealed up to 10 % higher: the limit keeps room for it
    const within =
      spent + holdUsd * (options?.exactHold ? 1 : CLOUD_ML_JOB_PRICE_TOLERANCE) <= spender.monthlyCapUsd + 1e-9;
    return {
      canConfirm: within,
      reason: within ? null : 'monthly-cap',
      monthlyCapUsd: spender.monthlyCapUsd,
      spentThisMonthUsd: spent,
    };
  }

  private keepUpgradeReservation(operation: MediaOperation | undefined, attemptedAt: string, now: Date): boolean {
    if (!operation) return false;
    const result = parseCloudMlJobResult(operation.result);
    const open =
      !result.cost &&
      ![MediaOperationStatus.Completed, MediaOperationStatus.Failed, MediaOperationStatus.Cancelled].includes(
        operation.status as MediaOperationStatus,
      );
    return open || Date.parse(attemptedAt) >= cloudMlJobMonthStart(now).getTime();
  }

  /** Refuse a confirmation this person may not make, in plain words; never left to the web app. */
  private async requireSpendPermission(auth: AuthDto, holdUsd: number, now: Date, exactHold = false) {
    const permission = await this.spendPermission(auth, holdUsd, now, { exactHold });
    if (permission.canConfirm) {
      return;
    }
    const message =
      permission.reason === 'monthly-cap'
        ? `This job would take you past your monthly Frameleaf Cloud limit of $${(permission.monthlyCapUsd ?? 0).toFixed(2)} ($${(permission.spentThisMonthUsd ?? 0).toFixed(2)} used). An administrator can raise it.`
        : 'Only administrators, and people an administrator allows, can run jobs on Frameleaf Cloud. An administrator can allow you.';
    throw new ForbiddenException({
      message,
      error: 'Forbidden',
      statusCode: HttpStatus.FORBIDDEN,
      code: permission.reason,
    });
  }

  /**
   * `POST /cloud/ml/jobs`: confirm a kept estimate. Only its id, the consent version it was shown with
   * and the acknowledgement are read from the request; everything else is what the server kept. A
   * repeated confirmation answers with the job the first one created. An estimate past its expiry is
   * refused with 409 `estimate-expired`: the owner estimates again, and an old estimate is never sent.
   */
  async create(auth: AuthDto, dto: CloudMlJobCreateDto, now = new Date()): Promise<CloudMlJobResponseDto> {
    const admitted = await this.admitEstimate(auth, dto, now);
    return this.databaseRepository.withLock(DatabaseLock.FrameleafCloudMlJobEstimates, async () => {
      const store = (await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafCloudMlJobEstimates)) ?? {
        records: [],
      };
      const record = store.records.find((entry) => entry.id === dto.estimateId);
      if (!record || record.createdBy !== auth.user.id) {
        throw new NotFoundException('This estimate is not known any more; estimate again');
      }
      if (record.operationId && record.restorationId) {
        return {
          operationId: record.operationId,
          restorationId: record.restorationId,
          stage: record.stage,
          ...this.createEcho(record),
        };
      }
      if (record.stage === 'full' && !record.restorationId && !record.batchId && !record.generative && !record.create) {
        // FL-115: a full render runs only what the owner reviewed in a preview; a quote is not a job
        throw new ConflictException({
          message: 'This is a quote for the whole file; preview it first, then estimate the reviewed preview in full',
          error: 'Conflict',
          statusCode: HttpStatus.CONFLICT,
          code: 'quote-only',
        });
      }
      // a confirmation whose job was created but not written back to the estimate answers with that job
      const [existing] = await this.mediaOperationRepository.getLatestBySubject(
        MediaOperationKind.CloudMlJob,
        'estimateId',
        [record.id],
      );
      if (existing?.revisionId) {
        await this.linkEstimate(store, record.id, existing.id, existing.revisionId);
        return {
          operationId: existing.id,
          restorationId: existing.revisionId,
          stage: record.stage,
          ...this.createEcho(record),
        };
      }
      if (Date.parse(record.expiresAt) <= now.getTime()) {
        throw new ConflictException({
          message: 'This estimate expired; estimate again. An old estimate is never sent.',
          error: 'Conflict',
          statusCode: HttpStatus.CONFLICT,
          code: 'estimate-expired',
        });
      }
      if (dto.consentVersion !== record.consent.version) {
        throw new ConflictException({
          message: 'The Frameleaf Cloud terms changed since the estimate; review them and estimate again',
          error: 'Conflict',
          statusCode: HttpStatus.CONFLICT,
          code: 'consent-version-outdated',
        });
      }

      if (record.create) {
        return this.confirmCreate(auth, store, record, dto, now, admitted);
      }
      if (record.generative) {
        return this.confirmGenerative(auth, store, record, dto, now, admitted);
      }

      if (record.studio) {
        await this.requireSpendPermission(
          auth,
          record.approved.approvedMaximumUsd ?? record.approved.holdUsd,
          now,
          record.approved.approvedMaximumUsd !== undefined,
        );
        const destination = await admitted();
        const restorationId = record.restorationId!;
        const operation = await this.mediaOperationRepository.create(
          this.jobOf(auth, record, destination, { label: 'Captions', restorationId }, dto, now),
        );
        await this.linkEstimate(store, record.id, operation.id, restorationId);
        return { operationId: operation.id, restorationId, stage: record.stage };
      }

      await requireAccess(this.accessRepository, {
        auth,
        permission: Permission.AssetEditCreate,
        ids: [record.assetId],
      });
      // checked under the estimates lock, so two confirmations at once cannot both fit one monthly limit
      await this.requireSpendPermission(
        auth,
        record.approved.approvedMaximumUsd ?? record.approved.holdUsd,
        now,
        record.approved.approvedMaximumUsd !== undefined,
      );
      const source = await this.requireSource(record.assetId);
      if (Buffer.from(source.checksum).toString('hex') !== record.sourceChecksumHex) {
        throw new ConflictException('The original changed since the estimate; estimate again');
      }
      const destination = await admitted();

      // the version, the job and the version's link to the job land together, or not at all
      const { operation, value: restoration } = await this.mediaOperationRepository.createWithin(
        async (trx) => {
          const bound = await this.bindRestoration(auth, record, destination, source, now, trx);
          return {
            operation: this.jobOf(
              auth,
              record,
              destination,
              { label: source.originalFileName, restorationId: bound.id },
              dto,
              now,
            ),
            value: bound,
          };
        },
        async (trx, created, bound) => {
          await this.restorationRepository.update(
            bound.id,
            record.stage === 'preview' ? { previewOperationId: created.id } : { fullOperationId: created.id },
            trx,
          );
        },
      );
      await this.linkEstimate(store, record.id, operation.id, restoration.id);
      this.logger.log(`Frameleaf Cloud ${record.purpose} ${record.stage} of ${record.assetId} is job ${operation.id}`);
      return { operationId: operation.id, restorationId: restoration.id, stage: record.stage };
    });
  }

  /**
   * FL-2211: admission asks Frameleaf Cloud, so it runs before the estimates lock: every other estimate and
   * confirmation waits for that lock. The refusal, if any, is thrown where the confirmation uses the answer, after
   * everything it checks first under the lock; this server's own settings are read again there.
   */
  private async admitEstimate(
    auth: AuthDto,
    dto: CloudMlJobCreateDto,
    now: Date,
  ): Promise<() => Promise<MlDestinationRow>> {
    const store = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafCloudMlJobEstimates);
    const record = store?.records.find((entry) => entry.id === dto.estimateId && entry.createdBy === auth.user.id);
    if (
      !record ||
      record.operationId ||
      Date.parse(record.expiresAt) <= now.getTime() ||
      dto.consentVersion !== record.consent.version
    ) {
      // answered or refused under the lock without asking the cloud
      return () => Promise.reject(new ConflictException('This estimate changed; estimate again'));
    }
    const refusal = await this.requireCloudDestination(
      record.destinationId,
      record.appWorkload,
      record.studio ? record.model : undefined,
      !!(record.generative || record.create),
    )
      .then(() => null)
      .catch((error: unknown) => ({ error }));
    return () => {
      if (refusal) {
        throw refusal.error;
      }
      return this.allowedCloudDestination(record.destinationId, record.appWorkload);
    };
  }

  /**
   * FL-906: confirm a generative edit's estimate: its version and edit are recorded (made by Frameleaf Cloud, so no
   * local render is queued for it) and its job created. A version whose job could not be created is removed again.
   */
  private async confirmGenerative(
    auth: AuthDto,
    store: { records: CloudMlJobEstimateRecord[]; prepared?: { dir: string; ownerId: string; at: string }[] },
    record: CloudMlJobEstimateRecord,
    dto: CloudMlJobCreateDto,
    now: Date,
    admitted: () => Promise<MlDestinationRow>,
  ): Promise<CloudMlJobResponseDto> {
    const develop = this.develop();
    const generative = record.generative!;
    await requireAccess(this.accessRepository, { auth, permission: Permission.AssetEditCreate, ids: [record.assetId] });
    await this.requireSpendPermission(
      auth,
      record.approved.approvedMaximumUsd ?? record.approved.holdUsd,
      now,
      record.approved.approvedMaximumUsd !== undefined,
    );
    const source = await this.requireSource(record.assetId);
    if (Buffer.from(source.checksum).toString('hex') !== record.sourceChecksumHex) {
      throw new ConflictException('The original changed since the estimate; estimate again');
    }
    const { request } = generative;
    // checked again now: the photo may have been Locked, or the reference stopped being shared, since the estimate
    await this.requireGenerativeSources(record.assetId, request.referenceAssetId, auth);
    const destination = await admitted();
    const revision = await develop.create({
      assetId: record.assetId,
      ownerId: record.ownerId,
      recipe: defaultDevelopRecipe(),
      recipeVersion: ASSET_DEVELOP_RECIPE_VERSION,
      label: request.label,
      status: AssetDevelopRevisionStatus.Saved,
      kind: AssetDevelopRevisionKind.External,
      sourceChecksum: Buffer.from(request.revisionChecksumHex, 'hex'),
      software: GENERATIVE_SOFTWARE,
    });
    let operationId: string | null = null;
    try {
      const edit = await develop.createGenerativeEdit(
        {
          assetId: record.assetId,
          ownerId: record.ownerId,
          revisionId: revision.id,
          mode: generative.mode,
          prompt: request.prompt,
          params: request.params,
          seed: request.seed,
          referenceAssetId: request.referenceAssetId,
          destination: 'cloud',
        },
        request.masks,
      );
      if (!edit) {
        throw new BadRequestException('A mask of this edit is no longer available; make the edit again');
      }
      const operation = await this.mediaOperationRepository.create(
        this.jobOf(
          auth,
          { ...record, generative: { ...generative, editId: edit.id } },
          destination,
          { label: request.label || 'Generative edit', restorationId: revision.id },
          dto,
          now,
        ),
      );
      operationId = operation.id;
      await this.linkEstimate(store, record.id, operation.id, revision.id);
      this.logger.log(`Frameleaf Cloud generative edit of ${record.assetId} is job ${operation.id}`);
      return { operationId: operation.id, restorationId: revision.id, stage: record.stage };
    } catch (error) {
      // a version a created job points at stays: a repeated confirmation answers with that job
      if (!operationId) {
        await develop.discardUnstartedRevision(revision.id);
      }
      throw error;
    }
  }

  /** FL-1080: what a confirmation of Animate or Restyle answers besides the job. */
  private createEcho(record: CloudMlJobEstimateRecord) {
    return record.create ? { create: { kind: record.create.kind, items: record.create.items.length } } : {};
  }

  /**
   * FL-1080: confirm an Animate or Restyle estimate. Nothing is held: the spending limit is checked against the
   * total if every result is made. The job's `restorationId` is the creation's own id; its results are new items,
   * added when the job is done.
   */
  private async confirmCreate(
    auth: AuthDto,
    store: { records: CloudMlJobEstimateRecord[]; prepared?: { dir: string; ownerId: string; at: string }[] },
    record: CloudMlJobEstimateRecord,
    dto: CloudMlJobCreateDto,
    now: Date,
    admitted: () => Promise<MlDestinationRow>,
  ): Promise<CloudMlJobResponseDto> {
    const create = record.create!;
    const asked = dto.create;
    if (
      asked &&
      (asked.kind !== create.kind ||
        asked.movement !== create.movement ||
        asked.lengthSeconds !== create.lengthSeconds ||
        asked.style !== create.style)
    ) {
      throw new ConflictException({
        message: 'These are not the settings that were priced; estimate again',
        error: 'Conflict',
        statusCode: HttpStatus.CONFLICT,
        code: 'estimate-mismatch',
      });
    }
    const itemIds = create.items.map((item) => item.assetId);
    await requireAccess(this.accessRepository, { auth, permission: Permission.AssetRead, ids: itemIds });
    if ((await this.ownCreatePhotos(auth, itemIds)).own.length !== itemIds.length) {
      throw new ForbiddenException('A photo is no longer yours; estimate again');
    }
    await this.requireSpendPermission(auth, create.totalUsd, now);
    this.requireCreateQuota(auth, create.kind === 'animate' ? (create.lengthSeconds ?? 10) : null, record.inputs);
    const source = await this.requireSource(record.assetId);
    if (Buffer.from(source.checksum).toString('hex') !== record.sourceChecksumHex) {
      throw new ConflictException('The original changed since the estimate; estimate again');
    }
    const destination = await admitted();
    const creationId = uuidv7();
    const label =
      create.items.length === 1
        ? `${cloudCreateLabel(create)} · ${source.originalFileName}`
        : `${cloudCreateLabel(create)} · ${create.items.length} photos`;
    const operation = await this.mediaOperationRepository.create(
      this.jobOf(auth, record, destination, { label, restorationId: creationId }, dto, now),
    );
    await this.linkEstimate(store, record.id, operation.id, creationId);
    this.logger.log(`Frameleaf Cloud ${create.kind} of ${create.items.length} photo(s) is job ${operation.id}`);
    return { operationId: operation.id, restorationId: creationId, stage: record.stage, ...this.createEcho(record) };
  }

  /**
   * FL-906: a generative edit's photo is never Locked when it leaves for Frameleaf Cloud, and a transfer's second
   * photo is still one its owner can see, not Locked. Checked at confirmation and again before anything is uploaded.
   */
  private async requireGenerativeSources(assetId: string, referenceAssetId: string | null, auth: AuthDto) {
    const photo = await this.assetJobRepository.getForGenerateThumbnailJob(assetId);
    if (!photo || photo.visibility === AssetVisibility.Locked || (await isLockedPath(photo.originalPath))) {
      throw new BadRequestException('Locked photos are only edited on this server, never on Frameleaf Cloud');
    }
    if (!referenceAssetId) {
      return;
    }
    await requireAccess(this.accessRepository, { auth, permission: Permission.AssetRead, ids: [referenceAssetId] });
    const reference = await this.assetJobRepository.getForGenerateThumbnailJob(referenceAssetId);
    if (
      !reference ||
      reference.type !== AssetType.Image ||
      reference.visibility === AssetVisibility.Locked ||
      (await isLockedPath(reference.originalPath))
    ) {
      throw new BadRequestException('The photo to take the subject from is not available, or it is Locked');
    }
  }

  private develop(): AssetDevelopRepository {
    if (!this.assetDevelopRepository) {
      throw new Error('Generative edits need the develop versions');
    }
    return this.assetDevelopRepository;
  }

  /** Write a confirmed estimate's job back to it, so a repeated confirmation answers the same. */
  private async linkEstimate(
    store: { records: CloudMlJobEstimateRecord[]; prepared?: { dir: string; ownerId: string; at: string }[] },
    estimateId: string,
    operationId: string,
    restorationId: string,
  ) {
    await this.systemMetadataRepository.set(SystemMetadataKey.FrameleafCloudMlJobEstimates, {
      ...store,
      records: store.records.map((entry) =>
        entry.id === estimateId ? { ...entry, operationId, restorationId } : entry,
      ),
    });
  }

  /** The job a confirmed estimate creates: its immutable snapshot and its first result. */
  private jobOf(
    auth: AuthDto,
    record: CloudMlJobEstimateRecord,
    destination: MlDestinationRow,
    bound: { label: string; restorationId: string },
    dto: CloudMlJobCreateDto,
    now: Date,
  ): Parameters<MediaOperationRepository['create']>[0] {
    const snapshot: CloudMlJobSnapshot = {
      version: 1,
      purpose: record.purpose,
      stage: record.stage,
      restorationId: bound.restorationId,
      assetId: record.assetId,
      ownerId: record.ownerId,
      sourceChecksumHex: record.sourceChecksumHex,
      sourceType: record.sourceType,
      destinationId: record.destinationId,
      workload: record.workload,
      appWorkload: record.appWorkload,
      model: record.model,
      request: record.request,
      inputs: record.inputs,
      workDir: record.workDir,
      beforePath: record.beforePath,
      output: record.output,
      durationSeconds: record.durationSeconds,
      approved: record.approved,
      estimateId: record.id,
      ...(record.upscale && { upscale: record.upscale }),
      ...(record.studio && { studio: record.studio }),
      ...(record.photoOperation && { photoOperation: record.photoOperation }),
      ...(record.generative && {
        generative: {
          editId: record.generative.editId,
          mode: record.generative.mode,
          basePath: record.generative.basePath,
          maskPath: record.generative.maskPath,
          plan: record.generative.plan,
        } satisfies CloudMlJobGenerative,
      }),
      ...(record.create && { create: record.create }),
      consent: {
        version: record.consent.version,
        textSha256: record.consent.textSha256,
        acknowledgeDataLeaves: dto.acknowledgeDataLeaves,
        acceptedBy: auth.user.id,
        acceptedAt: now.toISOString(),
      },
    };
    const result: CloudMlJobResult = {
      ...emptyCloudMlJobResult(),
      submission: {
        idempotencyKey: null,
        estimate: record.sealed,
        expiresAt: record.expiresAt,
        modelRev: record.model.rev,
        computeSku: record.computeSku,
        p50Usd: record.approved.p50Usd,
        p90Usd: record.approved.p90Usd,
        holdUsd: record.approved.holdUsd,
        startupUsd: record.approved.startupUsd,
        attemptedAt: null,
      },
    };

    return {
      ownerId: record.ownerId,
      kind: MediaOperationKind.CloudMlJob,
      destination: MediaOperationDestination.FrameleafCloud,
      destinationDetail: destination.name,
      label: bound.label,
      assetId: record.assetId || null,
      resultAssetId: null,
      retryOfId: null,
      projectId: record.studio?.projectId ?? null,
      revisionId: bound.restorationId,
      snapshot: snapshot as unknown as Record<string, unknown>,
      settings: this.settingsOf(record, destination.name),
      estimate: {
        seconds: record.approved.coldStartSeconds + record.approved.runSeconds,
        sizeBytes: null,
        cloudCost: {
          p50Usd: record.approved.p50Usd,
          p90Usd: record.approved.p90Usd,
          holdUsd: record.approved.holdUsd,
          startupUsd: record.approved.startupUsd,
          plannedWorkers: record.approved.plannedWorkers,
          basis: record.approved.basis,
        },
      },
      result: result as unknown as Record<string, unknown>,
      totalUnits: null,
    };
  }

  /** `GET /cloud/ml/jobs/{id}`: one of the owner's cloud jobs, as Activity shows it. */
  async get(auth: AuthDto, id: string): Promise<CloudMlJobActivityDto> {
    const operation = await this.mediaOperationRepository.getForOwner(id, auth.user.id);
    const activity = operation ? cloudMlJobActivity(operation) : null;
    if (!activity) {
      throw new NotFoundException('Frameleaf Cloud job not found');
    }
    return activity;
  }

  /** Quote only the unfinished work; reading this never changes the existing job. */
  async estimateUpgrade(auth: AuthDto, id: string, now = new Date()): Promise<CloudMlJobUpgradeEstimateDto> {
    const { snapshot, job } = await this.requireUpgradeJob(auth, id);
    await this.requireCloudDestination(snapshot.destinationId, snapshot.appWorkload);
    const gateway = await this.requireGateway();
    try {
      const client = new FrameleafCloudJobClient(this.frameleafCloudMlRepository, gateway);
      const current = await client.read(job.jobId, null, POLL_TIMING);
      if (!current.view?.routing?.upgradeAvailable || isFinalCloudJobStatus(current.view.status)) {
        throw new ConflictException('No GPU upgrade is available for this job; it keeps trying at its approved price');
      }
      const quote = await client.estimateUpgrade(job.jobId);
      if (
        quote.modelSku !== snapshot.model.sku ||
        quote.modelRev !== snapshot.model.rev ||
        quote.pricingRevision !== current.view.routing.pricingRevision
      ) {
        throw new ConflictException('The job changed while its upgrade was estimated; estimate again');
      }
      const estimateId = this.cryptoRepository.randomUUID();
      await this.databaseRepository.withLock(DatabaseLock.FrameleafCloudMlJobEstimates, async () => {
        const store = (await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafCloudMlJobEstimates)) ?? {
          records: [],
        };
        const upgrades = (store.upgrades ?? []).filter(
          (entry) => entry.attemptedAt || Date.parse(entry.quote.expiresAt) > now.getTime(),
        );
        const theirs = upgrades.filter((entry) => entry.createdBy === auth.user.id && !entry.attemptedAt);
        const drop = new Set(
          theirs.slice(0, Math.max(0, theirs.length - CLOUD_ML_JOB_ESTIMATES_KEPT + 1)).map((entry) => entry.id),
        );
        await this.systemMetadataRepository.set(SystemMetadataKey.FrameleafCloudMlJobEstimates, {
          ...store,
          upgrades: [
            ...upgrades.filter((entry) => !drop.has(entry.id)),
            { id: estimateId, operationId: id, createdBy: auth.user.id, quote, attemptedAt: null },
          ],
        });
      });
      const wallet = await this.frameleafCloudMlRepository.getWallet(gateway);
      return {
        estimateId,
        expiresAt: quote.expiresAt,
        computeSku: quote.computeSku,
        pricingRevision: quote.pricingRevision,
        incurredUsd: quote.incurredUsd,
        remainingP50Usd: cloudCustomerCost(quote).p50,
        remainingP90Usd: cloudCustomerCost(quote).p90,
        approvedMaximumUsd: quote.routing.approvedMaximumUsd,
        perSecondUsd: quote.perSecondUsd,
        startFeeUsd: quote.startFeeUsd,
        plannedWorkers: quote.plannedWorkers,
        permission: await this.spendPermission(auth, quote.routing.approvedMaximumUsd, now, {
          exactHold: true,
          excludeLocationScanId: id,
        }),
        refusal: this.walletRefusal(
          wallet,
          Math.max(0, wallet.balanceUsd - wallet.heldUsd) + current.view.charges.holdUsd,
          quote.routing.approvedMaximumUsd,
        ),
      };
    } catch (error) {
      throw error instanceof HttpException ? error : this.clientError(error);
    }
  }

  /** Confirm the kept quote without replacing the operation's snapshot, result or checkpoints. */
  async upgrade(
    auth: AuthDto,
    id: string,
    dto: CloudMlJobUpgradeDto,
    now = new Date(),
  ): Promise<CloudMlJobActivityDto> {
    const preflight = await this.requireUpgradeJob(auth, id);
    // Admission and token exchanges can wait on the network; unrelated estimates must stay usable.
    await this.requireCloudDestination(preflight.snapshot.destinationId, preflight.snapshot.appWorkload);
    const gateway = await this.requireGateway();
    const pending = await this.databaseRepository.withLock(DatabaseLock.FrameleafCloudMlJobEstimates, async () => {
      const { operation, snapshot, job } = await this.requireUpgradeJob(auth, id);
      if (
        snapshot.destinationId !== preflight.snapshot.destinationId ||
        snapshot.appWorkload !== preflight.snapshot.appWorkload
      )
        throw new ConflictException('This job changed; refresh Activity');
      const store = (await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafCloudMlJobEstimates)) ?? {
        records: [],
      };
      const record = store.upgrades?.find(
        (entry) => entry.id === dto.estimateId && entry.operationId === id && entry.createdBy === auth.user.id,
      );
      if (!record || record.quote.jobId !== job.jobId)
        throw new NotFoundException('This upgrade estimate is not known; estimate again');
      if (!dto.acknowledgeMaximum) throw new BadRequestException('Approve the new maximum before upgrading');
      if (!record.attemptedAt && !estimateUsable(record.quote, now.getTime())) {
        throw new ConflictException({
          message: 'This estimate expired; estimate again',
          code: 'estimate-expired',
          statusCode: HttpStatus.CONFLICT,
        });
      }
      const permission = await this.spendPermission(auth, record.quote.routing.approvedMaximumUsd, now, {
        exactHold: true,
        excludeLocationScanId: id,
      });
      if (!permission.canConfirm)
        throw new ForbiddenException({
          message: 'This upgrade exceeds your Frameleaf Cloud spending permission',
          code: permission.reason,
        });
      const attempted: CloudMlJobUpgradeRecord = {
        ...record,
        attemptedAt: record.attemptedAt ?? now.toISOString(),
        attemptRevision: (record.attemptRevision ?? 0) + 1,
      };
      const upgrades = store.upgrades!.map((entry) => (entry.id === record.id ? attempted : entry));
      await this.systemMetadataRepository.set(SystemMetadataKey.FrameleafCloudMlJobEstimates, { ...store, upgrades });
      return { operation, job, record, attempted };
    });
    const { operation, job, record, attempted } = pending;
    try {
      const upgraded = await new FrameleafCloudJobClient(this.frameleafCloudMlRepository, gateway).upgrade(
        job.jobId,
        record.quote.estimate,
        `gpu-upgrade-${record.id}`,
      );
      const activity = cloudMlJobActivity({
        ...operation,
        result: { ...parseCloudMlJobResult(operation.result), job: cloudMlJobRecordOf(upgraded, job, null) },
      });
      if (!activity) throw new ConflictException('This job changed; refresh Activity');
      return activity;
    } catch (error) {
      // A previous or uncertain attempt retains its reservation and key. A definitive rejection
      // may release only this fresh attempt, without overwriting concurrent estimates or retries.
      if (
        !record.attemptedAt &&
        error instanceof FrameleafCloudError &&
        error.status &&
        error.status >= 400 &&
        error.status < 500 &&
        error.status !== 429 &&
        !isIdempotencyInFlight(error)
      ) {
        await this.databaseRepository.withLock(DatabaseLock.FrameleafCloudMlJobEstimates, async () => {
          const store = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafCloudMlJobEstimates);
          if (!store?.upgrades) return;
          const current = store.upgrades.find(
            (entry) =>
              entry.id === record.id &&
              entry.operationId === id &&
              entry.createdBy === auth.user.id &&
              entry.quote.jobId === job.jobId,
          );
          if (
            !current ||
            current.attemptRevision !== attempted.attemptRevision ||
            current.attemptedAt !== attempted.attemptedAt
          )
            return;
          await this.systemMetadataRepository.set(SystemMetadataKey.FrameleafCloudMlJobEstimates, {
            ...store,
            upgrades: store.upgrades.map((entry) => (entry === current ? { ...entry, attemptedAt: null } : entry)),
          });
        });
      }
      throw error instanceof HttpException ? error : this.clientError(error);
    }
  }

  private async requireUpgradeJob(auth: AuthDto, id: string) {
    const operation = await this.mediaOperationRepository.getForOwner(id, auth.user.id);
    const snapshot =
      operation?.kind === MediaOperationKind.CloudMlJob ? parseCloudMlJobSnapshot(operation.snapshot) : null;
    if (!operation || !snapshot) throw new NotFoundException('Frameleaf Cloud job not found');
    // a Studio captions job has no version to edit: its owner, found above, is who may upgrade it
    if (!snapshot.studio) {
      await requireAccess(this.accessRepository, {
        auth,
        permission: Permission.AssetEditCreate,
        ids: [snapshot.assetId],
      });
    }
    const { job } = parseCloudMlJobResult(operation.result);
    if (
      !job ||
      [MediaOperationStatus.Completed, MediaOperationStatus.Failed, MediaOperationStatus.Cancelled].includes(
        operation.status as MediaOperationStatus,
      ) ||
      operation.cancelRequestedAt
    ) {
      throw new ConflictException('This job cannot be upgraded');
    }
    return { operation, snapshot, job };
  }

  /** What Activity shows under the job title. Customer words, not enum values. */
  private settingsOf(record: CloudMlJobEstimateRecord, destinationName: string): Record<string, unknown> {
    if (record.studio) {
      return {
        mode: 'Captions',
        language: record.studio.language,
        model: record.model.label,
        destination: destinationName,
      };
    }
    const smooth = record.purpose === 'smooth-motion';
    return {
      mode: smooth
        ? 'Smooth motion'
        : record.photoOperation
          ? photoOperationLabel(record.photoOperation)
          : this.modeLabel(record.settings.mode),
      ...(smooth
        ? { factor: record.settings.factor }
        : { upscale: record.upscale?.appliedScale ?? record.settings.upscale }),
      preview: record.stage === 'preview',
      model: record.model.label,
      destination: destinationName,
    };
  }

  /**
   * The restoration row a confirmed job renders into: a new version for a preview, or the reviewed
   * preview itself, accepted, for the full render (guarded, so a decision made from another tab wins).
   */
  private async bindRestoration(
    auth: AuthDto,
    record: CloudMlJobEstimateRecord,
    destination: MlDestinationRow,
    source: Source,
    now: Date,
    trx: Kysely<DB>,
  ): Promise<AssetRestoration> {
    const photo = record.photoOperation
      ? {
          operation: record.photoOperation,
          ...(record.request.allowHandTinted === true && { allowHandTinted: true }),
        }
      : {};
    if (record.stage === 'full' && record.batchId && !record.restorationId) {
      // FL-955: under this lock, so a confirmation repeated after a restart cannot queue or charge a photo twice
      if (await this.restorationRepository.hasBatchItem(record.batchId, record.assetId, trx)) {
        throw new ConflictException({
          message: 'This batch already has this photo',
          error: 'Conflict',
          statusCode: HttpStatus.CONFLICT,
          code: BATCH_ITEM_QUEUED,
        });
      }
      const sizes = this.sourceSize(source);
      return this.restorationRepository.create(
        {
          assetId: record.assetId,
          ownerId: record.ownerId,
          status: AssetRestorationStatus.Accepted,
          mode: record.settings.mode,
          upscale: 1,
          keepGrain: false,
          workload: record.appWorkload,
          destinationId: destination.id,
          destinationKind: MlDestinationKind.FrameleafCloud,
          destinationName: destination.name,
          sourceType: record.sourceType,
          sourceChecksum: Buffer.from(record.sourceChecksumHex, 'hex'),
          sourceWidth: sizes.width,
          sourceHeight: sizes.height,
          sourceDurationSeconds: null,
          previewRegion: record.settings.region as unknown as Record<string, unknown>,
          estimate: null,
          reviewedAt: now,
          provenance: {
            requestedBy: auth.user.id,
            sessionElevated: !!auth.session?.hasElevatedPermission,
            ...photo,
            batchId: record.batchId,
          },
        },
        trx,
      );
    }
    if (record.stage === 'full') {
      const accepted = record.restorationId
        ? await this.restorationRepository.transition(
            record.restorationId,
            [AssetRestorationStatus.PreviewReady],
            {
              status: AssetRestorationStatus.Accepted,
              reviewedAt: now,
              previewExpiresAt: previewExpiryAfterDecision(now),
              error: null,
            },
            trx,
          )
        : undefined;
      if (!accepted) {
        throw new ConflictException('This preview was already decided');
      }
      return accepted;
    }
    const sizes = this.sourceSize(source);
    const smooth = record.purpose === 'smooth-motion';
    return this.restorationRepository.create(
      {
        assetId: record.assetId,
        ownerId: record.ownerId,
        status: AssetRestorationStatus.PreviewQueued,
        mode: record.settings.mode,
        // a Smooth motion version keeps its frame-rate factor where a restoration keeps its upscale
        upscale: smooth ? (record.settings.factor ?? 2) : (record.upscale?.appliedScale ?? record.settings.upscale),
        keepGrain: record.settings.keepGrain,
        workload: record.appWorkload,
        destinationId: destination.id,
        destinationKind: MlDestinationKind.FrameleafCloud,
        destinationName: destination.name,
        sourceType: record.sourceType,
        sourceChecksum: Buffer.from(record.sourceChecksumHex, 'hex'),
        sourceWidth: sizes.width,
        sourceHeight: sizes.height,
        sourceDurationSeconds: record.sourceType === 'video' ? this.durationOf(source) : null,
        // FL-2419: the size the finished version will have, when the model's limit decides it
        ...(record.version?.limited && { outputWidth: record.version.width, outputHeight: record.version.height }),
        previewRegion: record.settings.region as unknown as Record<string, unknown>,
        estimate: null,
        provenance: { requestedBy: auth.user.id, sessionElevated: !!auth.session?.hasElevatedPermission, ...photo },
      },
      trx,
    );
  }

  /** Keep an estimate for confirmation, dropping lapsed unconfirmed ones (and their prepared files). */
  private keepEstimate(record: CloudMlJobEstimateRecord, now: Date) {
    return this.pruneEstimates(now, record);
  }

  /**
   * Drop unconfirmed estimates that lapsed, keep at most `CLOUD_ML_JOB_ESTIMATES_KEPT` per person, and
   * remove the files only they used: their work folders, and prepared whole-video copies no kept
   * estimate or unfinished job refers to (a copy nobody estimated with is dropped after a day).
   */
  async pruneEstimates(now: Date, add?: CloudMlJobEstimateRecord): Promise<void> {
    const removed: string[] = [];
    await this.databaseRepository.withLock(DatabaseLock.FrameleafCloudMlJobEstimates, async () => {
      const store = (await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafCloudMlJobEstimates)) ?? {
        records: [],
      };
      // a confirmed estimate is kept for a day, so a repeated confirmation answers the same
      const confirmed = store.records.filter(
        (entry) => entry.operationId && now.getTime() - Date.parse(entry.createdAt) < DAY_MS,
      );
      const waiting = store.records.filter((entry) => !entry.operationId);
      const live = waiting.filter((entry) => Date.parse(entry.expiresAt) > now.getTime());
      const kept: CloudMlJobEstimateRecord[] = [];
      for (const person of new Set(live.map((entry) => entry.createdBy))) {
        const theirs = live.filter((entry) => entry.createdBy === person);
        const room = CLOUD_ML_JOB_ESTIMATES_KEPT - (add?.createdBy === person ? 1 : 0);
        kept.push(...theirs.slice(-room));
      }
      const records = [...confirmed, ...kept, ...(add ? [add] : [])];
      // An unfinished job owns its files even if writing its estimate link failed after creation.
      const jobs = await this.mediaOperationRepository.listUnfinishedCloudMlJobSnapshots();
      if (store.records.length > 0 || jobs.length > 0) {
        this.cleanupSawWork = true;
      }
      const jobWorkDirs = jobs.flatMap((snapshot) => {
        const workDir = (snapshot as { workDir?: unknown } | null)?.workDir;
        return typeof workDir === 'string' ? [workDir] : [];
      });
      const jobInputs = jobs.flatMap((snapshot) => {
        const inputs = (snapshot as { inputs?: unknown } | null)?.inputs;
        return Array.isArray(inputs) ? inputs.map((input) => String((input as { path?: unknown })?.path ?? '')) : [];
      });
      const inUse = new Set([
        ...jobWorkDirs,
        ...[...records.flatMap((entry) => entry.inputs.map((input) => input.path)), ...jobInputs].map((file) =>
          path.dirname(file),
        ),
      ]);
      for (const entry of waiting) {
        if (!kept.includes(entry) && !inUse.has(entry.workDir)) {
          removed.push(entry.workDir);
        }
      }
      const prepared = (store.prepared ?? []).filter((entry) => {
        const keep =
          inUse.has(entry.dir) || this.preparing.has(entry.dir) || now.getTime() - Date.parse(entry.at) < DAY_MS;
        if (!keep) {
          removed.push(entry.dir);
        }
        return keep;
      });
      const upgrades: CloudMlJobUpgradeRecord[] = [];
      for (const entry of store.upgrades ?? []) {
        if (!entry.attemptedAt) {
          if (Date.parse(entry.quote.expiresAt) > now.getTime()) upgrades.push(entry);
          continue;
        }
        const operation = await this.mediaOperationRepository.getForOwner(entry.operationId, entry.createdBy);
        if (this.keepUpgradeReservation(operation, entry.attemptedAt, now)) upgrades.push(entry);
      }
      if (
        records.length !== store.records.length ||
        prepared.length !== (store.prepared ?? []).length ||
        upgrades.length !== (store.upgrades ?? []).length ||
        add
      ) {
        await this.systemMetadataRepository.set(SystemMetadataKey.FrameleafCloudMlJobEstimates, {
          ...store,
          records,
          prepared,
          ...(store.upgrades && { upgrades }),
        });
      }
    });
    for (const dir of removed) {
      await this.removeWorkDir(dir);
    }
  }

  /* ------------------------------------------------------------------ */
  /* One step                                                            */
  /* ------------------------------------------------------------------ */

  async step(operation: MediaOperation, claimToken: string, now: Date): Promise<void> {
    let snapshot: CloudMlJobSnapshot;
    try {
      snapshot = parseCloudMlJobSnapshot(operation.snapshot);
    } catch (error) {
      await this.mediaOperationRepository.fail(
        operation.id,
        claimToken,
        { error: errorMessage(error), errorCode: 'cloud_ml_snapshot_invalid' },
        { retry: false },
      );
      return;
    }
    const run: JobRun = { operation, claimToken, snapshot, result: parseCloudMlJobResult(operation.result), now };
    // a transfer in flight stops when the claim is lost, the owner cancels, or the server shuts down
    const abort = new AbortController();
    const signal = AbortSignal.any([abort.signal, this.shutdown.signal]);
    const keepAlive = setInterval(
      () => void this.watchStep(operation.id, claimToken, abort, () => pastCancel(run)),
      CLOUD_ML_JOB_LEASE_MS / 4,
    );

    try {
      if (!(await this.markRunning(run))) {
        return;
      }
      const gateway = await this.gatewayFor(run);
      if (!gateway) {
        return;
      }
      const client = new FrameleafCloudJobClient(this.frameleafCloudMlRepository, gateway, { signal });
      switch (run.result.phase) {
        case CloudMlJobPhase.Queued: {
          await this.submit(run, gateway, client, signal);
          break;
        }
        case CloudMlJobPhase.Uploading: {
          // FL-201: a job resumed later sends the owner's files only under the consent in force now
          await this.readmit(run, client);
          await this.upload(run, client, null, signal);
          break;
        }
        case CloudMlJobPhase.Started: {
          await this.poll(run, client);
          break;
        }
        case CloudMlJobPhase.Ending: {
          await this.end(run, client, null);
          break;
        }
        case CloudMlJobPhase.Finished: {
          await this.mediaOperationRepository.fail(
            operation.id,
            claimToken,
            { error: 'This job had already ended', errorCode: 'cloud_ml_job_ended' },
            { retry: false },
          );
          break;
        }
      }
    } catch (error) {
      if (signal.aborted) {
        await this.afterAbort(run, signal);
        return;
      }
      const failure = failureOf(error);
      if (await this.waitOut(run, error, failure)) {
        return;
      }
      if (!failure) {
        this.logger.error(`Frameleaf Cloud job ${operation.id} failed: ${errorMessage(error)}`);
      }
      await this.stop(run, failure ?? new CloudMlJobFailure('cloud_ml_job_failed', errorMessage(error), true));
    } finally {
      clearInterval(keepAlive);
    }
  }

  /** Renew a step's lease; stop its transfer when the claim is gone or the owner asked to cancel. */
  private async watchStep(id: string, claimToken: string, abort: AbortController, finishing: () => boolean) {
    try {
      if (!(await this.mediaOperationRepository.heartbeat(id, claimToken, CLOUD_ML_JOB_LEASE_MS))) {
        abort.abort('lost' satisfies StepAbort);
        return;
      }
      const current = await this.mediaOperationRepository.getForWorker(id);
      if (current?.cancelRequestedAt && !finishing()) {
        abort.abort('cancel' satisfies StepAbort);
      }
    } catch {
      // the next beat tries again; the lease covers a missed one
    }
  }

  /**
   * A step whose transfer was stopped from outside. A cancel is handled now (the cloud job is stopped
   * and settled); a lost claim or a shutdown leaves the job to whichever worker claims it next.
   */
  private async afterAbort(run: JobRun, signal: AbortSignal) {
    if ((signal.reason as StepAbort) === 'cancel') {
      await this.save(run);
    }
  }

  /**
   * A failure that may pass, once a cloud job exists, is waited out instead of spending the job's one
   * automatic retry: a running job keeps being read until it ends (a cloud that does not answer, a 5xx
   * or a 429 only delays the next read, never sooner than its `Retry-After`), and an upload or a
   * result collection is tried again up to `CLOUD_ML_JOB_MAX_TRANSIENT_FAILURES` times in a row.
   * False when the failure is the job's own (then it stops as before).
   */
  private async waitOut(run: JobRun, error: unknown, failure: CloudMlJobFailure | null): Promise<boolean> {
    if (!run.result.job && error instanceof FrameleafCloudError && isIdempotencyInFlight(error)) {
      // FC-43: the cloud is still processing this key's first request; the same key and body are sent
      // again after `Retry-After` (the submission is recorded, so the replay is identical)
      return this.waitForAdmission(run, error, failure);
    }
    if (!run.result.job && isNewWorkPaused(error)) {
      // FC-62: the region takes no new jobs for now (503 `capacity`, the cloud's own words in the message):
      // the job waits for it as asked (`Retry-After`) a limited number of times, then fails with that message
      return this.waitForAdmission(run, error, failure);
    }
    const { phase } = run.result;
    const counted = phase === CloudMlJobPhase.Uploading || phase === CloudMlJobPhase.Ending;
    if (!run.result.job || failure?.retry === false || (!counted && phase !== CloudMlJobPhase.Started)) {
      return false;
    }
    // a 4xx other than a timeout or a rate limit (the job is unknown, the request refused) never passes
    const status = error instanceof FrameleafCloudError ? error.status : null;
    if (status !== null && status >= 400 && status < 500 && ![401, 408, 429].includes(status)) {
      return false;
    }
    // FL-2414: a rate limit is this server's own pace, not a failure of the job, so it is never counted
    const limited = cloudRateLimitOf(error);
    const failures = run.result.transientFailures + (limited ? 0 : 1);
    // FL-1080: the results of a completed Create job are paid for; collecting them is tried again however often it
    // fails (with the usual backoff), a refused access token included
    if (counted && failures > CLOUD_ML_JOB_MAX_TRANSIENT_FAILURES && !pastCancel(run)) {
      return false;
    }
    // a refused access token is signed again on the next read; one refused for a day will not pass
    if (status === 401 && failures > CLOUD_ML_JOB_MAX_UNAUTHORIZED_READS && !pastCancel(run)) {
      return false;
    }
    const retryAfter = limited
      ? limited.retryAfterSeconds || CLOUD_RATE_LIMIT_DEFAULT_SECONDS
      : error instanceof FrameleafCloudError
        ? error.retryAfterSeconds
        : null;
    run.result = {
      ...run.result,
      transientFailures: failures,
      waiting: { code: failure?.code ?? 'cloud_ml_waiting', detail: errorMessage(error), at: run.now.toISOString() },
    };
    this.logger.warn(`Frameleaf Cloud job ${run.operation.id} waits after a failure: ${errorMessage(error)}`);
    if (await this.save(run)) {
      await this.wait(run, cloudMlJobBackoffMs(failures, retryAfter));
    }
    return true;
  }

  private async waitForAdmission(
    run: JobRun,
    error: FrameleafCloudError,
    failure: CloudMlJobFailure | null,
  ): Promise<boolean> {
    const failures = run.result.transientFailures + 1;
    if (failures > CLOUD_ML_JOB_MAX_TRANSIENT_FAILURES) {
      return false;
    }
    run.result = {
      ...run.result,
      transientFailures: failures,
      waiting: { code: failure?.code ?? 'cloud_ml_waiting', detail: errorMessage(error), at: run.now.toISOString() },
    };
    this.logger.warn(`Frameleaf Cloud job ${run.operation.id} waits to be admitted: ${errorMessage(error)}`);
    if (await this.save(run)) {
      await this.wait(run, cloudMlJobBackoffMs(failures, error.retryAfterSeconds));
    }
    return true;
  }

  /** Put the restoration row in its running state the first time a step runs. False: it was decided meanwhile. */
  private async markRunning(run: JobRun): Promise<boolean> {
    // ponytail: Studio captions have no restoration row, so the transitions elsewhere in this file match nothing
    if (run.snapshot.studio || run.snapshot.create) {
      return true;
    }
    if (run.snapshot.generative) {
      // FL-906: the version waits for its master; one cancelled or removed meanwhile stops the job
      const revision = await this.develop().get(run.snapshot.restorationId);
      if (revision?.status === AssetDevelopRevisionStatus.Saved && !revision.masterPath) {
        if ([CloudMlJobPhase.Queued, CloudMlJobPhase.Uploading].includes(run.result.phase)) {
          const edit = await this.develop().getGenerativeEdit(run.snapshot.generative.editId);
          try {
            await this.requireGenerativeSources(run.snapshot.assetId, edit?.referenceAssetId ?? null, {
              user: { id: run.snapshot.ownerId },
            } as AuthDto);
          } catch (error) {
            await this.stop(
              run,
              new CloudMlJobFailure(
                'cloud_ml_source_unavailable',
                `${errorMessage(error)}; nothing more is sent`,
                false,
              ),
            );
            return false;
          }
        }
        return true;
      }
      await this.stop(
        run,
        new CloudMlJobFailure(
          'cloud_ml_restoration_decided',
          'This edit was cancelled or removed; nothing more is sent',
          false,
        ),
      );
      return false;
    }
    const statuses = STAGE_STATUSES[run.snapshot.stage];
    const row = await this.restorationRepository.get(run.snapshot.restorationId);
    if (!row) {
      const failure = new CloudMlJobFailure('cloud_ml_restoration_missing', 'This version no longer exists', false);
      await this.stop(run, failure);
      return false;
    }
    if ((run.snapshot.stage === 'preview' ? row.previewOperationId : row.fullOperationId) !== run.operation.id) {
      await this.stop(
        run,
        new CloudMlJobFailure(
          'cloud_ml_restoration_decided',
          'Another operation owns this version now; nothing more is sent',
          false,
        ),
      );
      return false;
    }
    if (row.status === statuses.running) {
      return true;
    }
    const from =
      run.snapshot.stage === 'preview'
        ? [AssetRestorationStatus.PreviewQueued, AssetRestorationStatus.PreviewFailed]
        : [AssetRestorationStatus.Accepted, AssetRestorationStatus.RestoreFailed];
    const moved = await this.databaseRepository.withAssetMetadataLock(run.snapshot.assetId, (trx) =>
      this.restorationRepository.transition(row.id, from, { status: statuses.running, error: null }, trx, {
        stage: run.snapshot.stage,
        id: run.operation.id,
      }),
    );
    if (!moved) {
      const detail = `This version is ${row.status.replaceAll('_', ' ')} now; nothing more is sent`;
      await this.stop(run, new CloudMlJobFailure('cloud_ml_restoration_decided', detail, false));
      return false;
    }
    return true;
  }

  /**
   * The gateway for a step, or null when the step already ended. Turning processing off, or keeping the
   * work on this server, stops the job (a started cloud job is cancelled). A cloud that does not answer
   * leaves a started job to be read again later; an unsent one fails and gets its automatic retry.
   */
  private async gatewayFor(run: JobRun): Promise<CloudMlGateway | null> {
    const settings = await this.cloudMlSettings();
    if (!settings.enabled || !cloudRouteAllows(settings, run.snapshot.appWorkload)) {
      if (run.result.job) {
        const resolution = await resolveCloudGateway(this.gatewayDeps());
        if (resolution.state === CloudConnectionState.Ready) {
          await this.sendCancel(run, new FrameleafCloudJobClient(this.frameleafCloudMlRepository, resolution.gateway));
        }
      }
      const detail =
        'Frameleaf Cloud processing is turned off, or Where each job runs keeps this work on this server. The job stopped; nothing more is sent.';
      await this.stop(run, new CloudMlJobFailure('cloud_ml_turned_off', detail, false));
      return null;
    }
    const resolution = await resolveCloudGateway(this.gatewayDeps());
    if (resolution.state === CloudConnectionState.Ready) {
      return resolution.gateway;
    }
    if (run.result.job && resolution.state === CloudConnectionState.Unavailable) {
      // a cloud job already running is read again later rather than given up on
      run.result = {
        ...run.result,
        waiting: { code: 'cloud_ml_unavailable', detail: resolution.detail, at: run.now.toISOString() },
      };
      if (await this.save(run)) {
        await this.wait(run, CLOUD_ML_JOB_MAX_POLL_MS);
      }
      return null;
    }
    const transient = resolution.state === CloudConnectionState.Unavailable;
    throw new CloudMlJobFailure('cloud_ml_unavailable', resolution.detail, transient);
  }

  /* ------------------------------------------------------------------ */
  /* Submit                                                              */
  /* ------------------------------------------------------------------ */

  /**
   * Admit and submit the job. The attempt is recorded before `POST /v2/jobs`, so a retry after a lost
   * answer or a crash replays the same key and body and is answered with the same admission. An
   * estimate the queue held past its expiry is sealed again first, and sent only within 10 % of what
   * the owner confirmed; a changed model, a price above that, or a 402 stops the job as it is.
   */
  private async submit(
    run: JobRun,
    gateway: CloudMlGateway,
    client: FrameleafCloudJobClient,
    signal: AbortSignal | null,
  ) {
    const { operation, snapshot } = run;
    await this.checkInputs(run);
    await this.admit(snapshot, snapshot.approved.holdUsd, operation.id);

    let submission = run.result.submission;
    const expired = !!submission && !estimateUsable({ expiresAt: submission.expiresAt }, run.now.getTime());
    if (!submission || (!submission.attemptedAt && expired)) {
      submission = await this.reestimate(run, gateway);
    }
    if (!submission.attemptedAt || !submission.idempotencyKey) {
      submission = {
        ...submission,
        idempotencyKey: submission.idempotencyKey ?? cloudMlJobIdempotencyKey(operation.id, run.result.estimates),
        attemptedAt: submission.attemptedAt ?? run.now.toISOString(),
      };
      run.result = { ...run.result, submission };
      if (!(await this.save(run))) {
        return;
      }
    }

    let admitted: Awaited<ReturnType<FrameleafCloudMlRepository['createJob']>>;
    try {
      admitted = await this.frameleafCloudMlRepository.createJob(
        gateway,
        {
          estimate: submission.estimate,
          workload: snapshot.workload,
          modelSku: snapshot.model.sku,
          modelRev: submission.modelRev,
          clientRef: cloudMlJobClientRef(operation.id),
          inputs: snapshot.inputs.map((input) => this.toCloudInput(input)),
          request: snapshot.request,
        } as Parameters<FrameleafCloudMlRepository['createJob']>[1],
        submission.idempotencyKey!,
      );
    } catch (error) {
      const code = cloudErrorCode(error);
      // an expired sealed estimate (409) created no job under this key: seal it again. A used or
      // mismatched one is not resealed: it may belong to a job this key already created
      if (code === 'estimate-expired' && run.result.estimates < CLOUD_ML_JOB_MAX_ESTIMATES) {
        run.result = { ...run.result, submission: null };
        if (await this.save(run)) {
          await this.wait(run, 0);
        }
        return;
      }
      throw this.submitFailure(error);
    }

    const held = await this.mediaOperationRepository.setRemoteJobId(operation.id, run.claimToken, admitted.jobId);
    if (!held) {
      // the claim is gone: keep the job's id on the row first so the cleanup pass can always find it,
      // then stop it rather than leave it holding the wallet unwatched
      this.logger.warn(
        `Frameleaf Cloud job ${operation.id}: claim lost after cloud job ${admitted.jobId} was admitted`,
      );
      await this.mediaOperationRepository.recordRemoteJobId(operation.id, admitted.jobId);
      await client.cancel(admitted.jobId, admitted.status).catch(() => {});
    }
    // one accounting row per cloud job, which its settlement fills once; a replay adds none. A job whose
    // claim was lost was stopped above, and its row says so; what it cost is settled all the same
    await this.mlDestinationRepository.recordCloudJobAccounting({
      destinationId: snapshot.destinationId,
      destinationKind: MlDestinationKind.FrameleafCloud,
      workload: snapshot.appWorkload,
      jobId: operation.id,
      jobName: MediaOperationKind.CloudMlJob,
      bytesSent: snapshot.inputs.reduce((sum, input) => sum + input.bytes, 0),
      bytesReceived: 0,
      durationMs: 0,
      outcome: held ? 'success' : 'failure',
      costUsd: null,
      startedAt: run.now,
      finishedAt: run.now,
      cloudJobId: admitted.jobId,
    });
    if (!held) {
      return;
    }
    run.result = {
      ...run.result,
      phase: CloudMlJobPhase.Uploading,
      job: {
        jobId: admitted.jobId,
        status: admitted.status,
        holdUsd: admitted.hold.amountUsd,
        ceilingUsd: admitted.hold.ceilingUsd,
        meteredUsd: 0,
        meteredSeconds: 0,
        workers: 0,
        startFees: 0,
        progress: null,
        etag: null,
        admittedAt: admitted.createdAt,
        startedAt: null,
        error: null,
      },
      waiting: null,
      // waits before admission (FC-62) never count against the job's uploads
      transientFailures: 0,
    };
    if (await this.save(run)) {
      await this.upload(run, client, admitted.uploads ?? null, signal);
    }
  }

  /** What a refused submission means: a 402 or a model mismatch stops the job as it is, never downgraded. */
  private submitFailure(error: unknown): unknown {
    if (!(error instanceof FrameleafCloudError)) {
      return error;
    }
    if (isIdempotencyKeyReused(error)) {
      // FC-43: one key per job and one body per key, so this is a bug here: fail, never send again
      this.logger.error(`Frameleaf Cloud job refused as a reused idempotency key: ${error.message}`);
      return new CloudMlJobFailure(
        'cloud_ml_idempotency_key_reused',
        'Frameleaf Cloud refused this job because this server sent it twice with different details. Nothing was sent again; estimate it again.',
        false,
      );
    }
    switch (error.refusal) {
      case MlAdmissionRefusal.WalletInsufficient: {
        return new CloudMlJobFailure(
          'cloud_ml_insufficient_credits',
          'The AI Wallet cannot hold this job. Nothing was sent, and the job does not run with a lighter model; add credit and estimate again.',
          false,
        );
      }
      case MlAdmissionRefusal.BudgetExceeded: {
        return new CloudMlJobFailure(
          'cloud_ml_daily_cap',
          "This job would go over today's AI Wallet limit. Nothing was sent, and the job does not run with a lighter model.",
          false,
        );
      }
      case MlAdmissionRefusal.ModelMismatch: {
        return new CloudMlJobFailure(
          'cloud_ml_model_mismatch',
          'Frameleaf Cloud no longer runs this model or revision. Choose the model again and estimate again; nothing was sent.',
          false,
        );
      }
      default: {
        return error;
      }
    }
  }

  /**
   * Seal the job's estimate again (the queue held it past 15 minutes). Sent only while the new high end
   * stays within `CLOUD_ML_JOB_PRICE_TOLERANCE` of what the owner confirmed.
   */
  private async reestimate(run: JobRun, gateway: CloudMlGateway): Promise<NonNullable<CloudMlJobResult['submission']>> {
    const { snapshot, operation } = run;
    if (run.result.estimates >= CLOUD_ML_JOB_MAX_ESTIMATES) {
      throw new CloudMlJobFailure(
        'cloud_ml_estimate_unstable',
        'Frameleaf Cloud could not hold an estimate for this job. Nothing was sent; estimate it again.',
        false,
      );
    }
    const sealed = await this.frameleafCloudMlRepository.createEstimate(gateway, {
      workload: snapshot.workload,
      modelSku: snapshot.model.sku,
      inputs: snapshot.inputs.map((input) => this.toCloudInput(input)),
      request: snapshot.request,
    } as Parameters<FrameleafCloudMlRepository['createEstimate']>[1]);
    if (sealed.modelSku !== snapshot.model.sku || sealed.modelRev !== snapshot.model.rev) {
      throw new CloudMlJobFailure(
        'cloud_ml_model_mismatch',
        'Frameleaf Cloud now runs another revision of this model. Nothing was sent; choose the model and estimate again.',
        false,
      );
    }
    if (
      snapshot.upscale &&
      this.upscaleQuote(sealed, snapshot.upscale.requestedScale, snapshot.upscale.input).appliedScale !==
        snapshot.upscale.appliedScale
    ) {
      throw new CloudMlJobFailure(
        'cloud_ml_estimate_unstable',
        'Frameleaf Cloud changed the upscale factor after confirmation. Nothing was sent; estimate again.',
        false,
      );
    }
    if (
      (snapshot.approved.approvedMaximumUsd !== undefined &&
        (!sealed.routing ||
          sealed.routing.perSecondUsd !== snapshot.approved.perSecondUsd ||
          sealed.routing.startFeeUsd !== snapshot.approved.startFeeUsd)) ||
      cloudCustomerCost(sealed).p90 > snapshot.approved.p90Usd * CLOUD_ML_JOB_PRICE_TOLERANCE ||
      cloudCustomerCost(sealed).hold >
        (snapshot.approved.approvedMaximumUsd ?? snapshot.approved.holdUsd * CLOUD_ML_JOB_PRICE_TOLERANCE)
    ) {
      throw new CloudMlJobFailure(
        'cloud_ml_estimate_increased',
        `Frameleaf Cloud now estimates this job at up to $${cloudCustomerCost(sealed).p90.toFixed(2)}, above the $${snapshot.approved.p90Usd.toFixed(2)} you confirmed. Nothing was sent; estimate again.`,
        false,
      );
    }
    const estimates = run.result.estimates + 1;
    const submission = {
      idempotencyKey: cloudMlJobIdempotencyKey(operation.id, estimates),
      estimate: sealed.estimate,
      expiresAt: sealed.expiresAt,
      modelRev: sealed.modelRev,
      computeSku: sealed.computeSku,
      p50Usd: cloudCustomerCost(sealed).p50,
      p90Usd: cloudCustomerCost(sealed).p90,
      holdUsd: cloudCustomerCost(sealed).hold,
      startupUsd: sealed.cost.startup,
      attemptedAt: null,
    };
    run.result = { ...run.result, estimates, submission };
    return submission;
  }

  /* ------------------------------------------------------------------ */
  /* Upload and start                                                    */
  /* ------------------------------------------------------------------ */

  /**
   * Upload every input (resuming from the recorded parts), then start the job. A cancel or a pause
   * lands between two parts. A job that no longer takes uploads was started already: it is polled.
   */
  private async upload(
    run: JobRun,
    client: FrameleafCloudJobClient,
    given: CloudUploadTarget[] | null,
    signal: AbortSignal | null,
  ) {
    const job = run.result.job!;
    const uploads = structuredClone(run.result.uploads);
    const outcome = await client.upload(job.jobId, run.snapshot.inputs, uploads, {
      given,
      now: run.now,
      record: async (state) => {
        run.result = { ...run.result, uploads: structuredClone(state) };
        if (!(await this.save(run))) {
          return false;
        }
        await this.readmit(run, client);
        return true;
      },
    });
    if (outcome === 'stopped') {
      if (signal?.aborted) {
        await this.afterAbort(run, signal);
      }
      return;
    }
    if (outcome === 'uploaded') {
      try {
        // metering can only begin once every input is uploaded and the job is started
        await this.readmit(run, client);
        const view = await client.start(job.jobId);
        run.result = { ...run.result, job: cloudMlJobRecordOf(view, job, null) };
      } catch (error) {
        if (cloudErrorCode(error) !== 'inputs-missing') {
          throw error;
        }
        // an input is not complete in storage: the next attempt uploads what is missing again
        const reset = Object.fromEntries(
          Object.entries(run.result.uploads).map(([id, state]) => [id, { ...state, done: false }]),
        );
        run.result = { ...run.result, uploads: reset };
        await this.save(run, { quiet: true });
        throw new CloudMlJobFailure('cloud_ml_inputs_missing', 'Frameleaf Cloud did not have every input yet', true);
      }
    }
    run.result = { ...run.result, phase: CloudMlJobPhase.Started, waiting: null, transientFailures: 0 };
    if (await this.save(run)) {
      await this.wait(run, CLOUD_ML_JOB_POLL_MS);
    }
  }

  /* ------------------------------------------------------------------ */
  /* Poll                                                                */
  /* ------------------------------------------------------------------ */

  /**
   * Read the job, conditionally: a 304 means nothing changed, and the next read waits for the cloud's
   * `Retry-After` (or `CLOUD_ML_JOB_POLL_MS`). Progress (items, seconds or segments of a chunked video)
   * is shown as the cloud reports it. An ended job is collected in the same step.
   */
  private async poll(run: JobRun, client: FrameleafCloudJobClient) {
    const job = run.result.job!;
    const read = await client.read(job.jobId, job.etag, POLL_TIMING);
    const view = read.view;
    if (!view) {
      if (run.result.transientFailures > 0) {
        run.result = { ...run.result, transientFailures: 0, waiting: null };
        if (!(await this.save(run))) {
          return;
        }
      }
      await this.wait(run, read.delayMs);
      return;
    }
    run.result = {
      ...run.result,
      job: cloudMlJobRecordOf(view, job, read.etag),
      waiting: null,
      transientFailures: 0,
    };
    if (isFinalCloudJobStatus(view.status)) {
      run.result = { ...run.result, phase: CloudMlJobPhase.Ending };
      if (await this.save(run)) {
        await this.end(run, client, view);
      }
      return;
    }
    if (!(await this.save(run))) {
      return;
    }
    const progress = view.progress;
    const counted = !!progress && progress.total > 0;
    await this.mediaOperationRepository.reportProgress(run.operation.id, run.claimToken, {
      status: view.status === 'running' ? MediaOperationStatus.Rendering : MediaOperationStatus.Preparing,
      processedUnits: progress?.done ?? 0,
      totalUnits: counted ? progress.total : null,
      progress: counted ? Math.min(99, Math.round((progress.done / progress.total) * 100)) : 0,
    });
    await this.wait(run, read.delayMs);
  }

  /* ------------------------------------------------------------------ */
  /* Collect                                                             */
  /* ------------------------------------------------------------------ */

  /**
   * An ended job. A completed job (or one stopped at its hold, which keeps its completed outputs) is
   * downloaded and every output checked against its SHA-256, and the result is published. Only once
   * the publication is committed is the job acknowledged, so the cloud purges it: until then the
   * cloud keeps the result and a failed or interrupted publication downloads it again. A job that
   * failed or expired is acknowledged and reported with its fixed reason; its hold went back in full.
   * The cost is recorded once, when settled.
   */
  private async end(run: JobRun, client: FrameleafCloudJobClient, known: CloudJobView | null) {
    const job = run.result.job!;
    let view = known;
    if (!view) {
      const read = await client.read(job.jobId, null, POLL_TIMING);
      if (!read.view) {
        await this.wait(run, read.delayMs);
        return;
      }
      view = read.view;
      run.result = { ...run.result, job: cloudMlJobRecordOf(view, job, read.etag) };
    }
    this.recordCost(run, view);

    // FC-46/FC-47: a job's result document (output `result`) describes its media outputs; it is never one
    const all = view.result?.outputs ?? [];
    const document_ = all.find((output) => output.outputId === CLOUD_RESULT_OUTPUT_ID);
    const outputs = orderedOutputs(all.filter((output) => output.outputId !== CLOUD_RESULT_OUTPUT_ID));
    if (run.snapshot.create) {
      await this.endCreate(run, client, view, outputs, document_ ?? null);
      return;
    }
    const budgetStopped = view.status === 'cancelled_budget';
    const delivered = view.status === 'completed' || budgetStopped;
    if (delivered && outputs.length > 0 && !outputsComplete(outputs, view.progress, budgetStopped)) {
      // shards missing (a job stopped at its hold part-way, or a gap): not a whole version
      throw budgetStopped
        ? new CloudMlJobFailure(
            'cloud_ml_budget_reached',
            'The job reached its AI Wallet hold before every part was done, so nothing was published',
            false,
          )
        : new CloudMlJobFailure('cloud_ml_output_incomplete', 'Frameleaf Cloud did not return every part', false);
    }
    if (!delivered || outputs.length === 0) {
      await this.acknowledge(run, client);
      await this.settleAccounting(run);
      const unreadable = delivered && run.snapshot.workload === 'transcription';
      // FL-906 (owner decision 2026-12-04): an edit that made no picture is still charged for the time it ran
      const ran = view.run.workers > 0 || view.run.meteredSeconds > 0 || (view.cost?.totalUsd ?? 0) > 0;
      const reason = run.snapshot.generative
        ? ran
          ? 'Frameleaf Cloud couldn’t make this edit. Frameleaf Cloud still charged for the time it worked on it; Activity shows the amount.'
          : 'Frameleaf Cloud didn’t make this edit, and nothing was charged.'
        : view.error?.code === 'runtime-cap'
          ? CLOUD_ML_JOB_RUNTIME_CAP_MESSAGE
          : unreadable
            ? 'Frameleaf Cloud could not read this audio, so no captions were made.'
            : (view.error?.message ?? `Frameleaf Cloud ended this job (${view.status.replaceAll('_', ' ')}).`);
      const code = `cloud_ml_job_${(view.error?.code ?? view.status).replaceAll('-', '_')}`;
      run.result = { ...run.result, phase: CloudMlJobPhase.Finished };
      await this.stop(run, new CloudMlJobFailure(code, reason, false));
      return;
    }

    // an upscale is written at the factor its result document says the photo really got (FC-46)
    const document = ['upscale', 'transcription', 'generative-edit'].includes(run.snapshot.workload)
      ? (document_ ?? null)
      : null;
    let files: string[] | null;
    try {
      files = await client.download(view, document ? [...outputs, document] : outputs, run.snapshot.workDir, {
        done: run.result.downloaded,
        exists: async (file, output) => {
          try {
            const { sha256, sizeInBytes } = await this.cryptoRepository.hashFileDigests(file);
            return sizeInBytes === output.bytes && sha256.toString('hex') === output.sha256;
          } catch (error) {
            if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
            throw error;
          }
        },
        remove: (file) => this.storageRepository.unlink(file).catch(() => {}),
        fileName: (output) => `out-${output.outputId}${this.extensionOf(output.contentType)}`,
        record: (outputId) => {
          run.result = { ...run.result, downloaded: [...new Set([...run.result.downloaded, outputId])] };
          return this.save(run);
        },
      });
    } catch (error) {
      if (error instanceof CloudTransferError && error.failure === 'sha256-mismatch') {
        // nothing was kept; the job is read again after a wait, with fresh addresses
        throw new CloudMlJobFailure(
          'cloud_ml_output_sha256_mismatch',
          'A result from Frameleaf Cloud did not match its SHA-256 and was not kept',
          true,
        );
      }
      throw error;
    }
    if (!files) {
      return;
    }
    if (document && run.snapshot.studio) {
      run.result = { ...run.result, transcript: await this.readTranscript(run, files[0], files.at(-1)!) };
      files = files.slice(0, -1);
    } else if (run.snapshot.generative) {
      if (!document) {
        throw new CloudMlJobFailure(
          'cloud_ml_output_invalid',
          'Frameleaf Cloud did not describe this edit, so nothing was saved',
          false,
        );
      }
      await this.readGenerativeResult(run, files.at(-1)!);
      files = files.slice(0, -1);
      // the one picture published is the one named by the edit's photo, as the document says
      if (outputs.length !== 1 || outputs[0].outputId !== run.snapshot.inputs[0]?.inputId) {
        throw new CloudMlJobFailure(
          'cloud_ml_output_invalid',
          'Frameleaf Cloud returned another picture than the one it described, so nothing was saved',
          false,
        );
      }
    } else if (run.snapshot.photoOperation) {
      if (!document) {
        throw new CloudMlJobFailure(
          'cloud_ml_output_invalid',
          'Frameleaf Cloud did not describe this photo, so nothing was published',
          false,
        );
      }
      await this.readPhotoOperationResult(run, files.at(-1)!);
      files = files.slice(0, -1);
    } else if (document) {
      const upscaleScale = await this.readUpscaleResult(run, files.at(-1)!);
      files = files.slice(0, -1);
      run.result = { ...run.result, upscaleScale };
    } else if (run.snapshot.studio) {
      throw new CloudMlJobFailure(
        'cloud_ml_output_invalid',
        'Frameleaf Cloud did not describe this transcript, so no captions were made',
        false,
      );
    } else if (run.snapshot.workload === 'upscale' && run.snapshot.upscale) {
      throw new CloudMlJobFailure(
        'cloud_ml_output_invalid',
        'Frameleaf Cloud did not say which factor it upscaled this photo by, so nothing was published',
        false,
      );
    }
    run.result = { ...run.result, transientFailures: 0, waiting: null };
    if (!(await this.save(run))) {
      return;
    }
    const published = await this.publish(run, files);
    if (published !== 'lost') {
      // the version is committed (or was discarded): the cloud may purge the job now
      await this.releaseFinished(run, client);
    }
  }

  /**
   * FL-1080: an ended Animate or Restyle job. Only a completed job made anything, and it is charged only for the
   * photos it made (the cloud settles that). Its result document says what became of each photo: each one made is
   * checked against its SHA-256 and added beside its original; a declined or failed one costs nothing. A job that
   * made nothing ends failed, with `cloud_create_refused` when every photo was declined.
   */
  private async endCreate(
    run: JobRun,
    client: FrameleafCloudJobClient,
    view: CloudJobView,
    outputs: ReturnType<typeof orderedOutputs>,
    document: ReturnType<typeof orderedOutputs>[number] | null,
  ) {
    const create = run.snapshot.create!;
    const nothing = async (code: string, message: string) => {
      await this.acknowledge(run, client);
      await this.settleAccounting(run);
      run.result = { ...run.result, phase: CloudMlJobPhase.Finished };
      await this.stop(run, new CloudMlJobFailure(code, message, false));
    };
    if (view.status !== 'completed') {
      const code = `cloud_ml_job_${(view.error?.code ?? view.status).replaceAll('-', '_')}`;
      await nothing(code, `${view.error?.message ?? 'Frameleaf Cloud could not make this.'} No money was taken.`);
      return;
    }
    if (!document) {
      throw new CloudMlJobFailure(
        'cloud_ml_output_invalid',
        'Frameleaf Cloud did not describe what it made, so nothing was saved',
        false,
      );
    }
    const files = await client
      .download(view, [...outputs, document], run.snapshot.workDir, {
        done: run.result.downloaded,
        exists: async (file, output) => {
          try {
            const { sha256, sizeInBytes } = await this.cryptoRepository.hashFileDigests(file);
            return sizeInBytes === output.bytes && sha256.toString('hex') === output.sha256;
          } catch (error) {
            if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
            throw error;
          }
        },
        remove: (file) => this.storageRepository.unlink(file).catch(() => {}),
        fileName: (output) => `out-${output.outputId}${this.extensionOf(output.contentType)}`,
        record: (outputId) => {
          run.result = { ...run.result, downloaded: [...new Set([...run.result.downloaded, outputId])] };
          // the job is done and its results charged: a cancel now no longer drops them
          return this.save(run, { quiet: true });
        },
      })
      .catch((error: unknown) => {
        if (error instanceof CloudTransferError && error.failure === 'sha256-mismatch') {
          throw new CloudMlJobFailure(
            'cloud_ml_output_sha256_mismatch',
            'A result from Frameleaf Cloud did not match its SHA-256 and was not kept',
            true,
          );
        }
        throw error;
      });
    if (!files) {
      return;
    }
    const byOutput = new Map(outputs.map((output, index) => [output.outputId, { output, file: files[index] }]));
    const { outcome, delivered } = await this.readCreateResult(run, files.at(-1)!, byOutput);
    run.result = { ...run.result, create: outcome, transientFailures: 0, waiting: null };
    const made = outcome.items.filter((item) => item.status === 'done');
    if (made.length === 0) {
      const declined = outcome.items.filter((item) => item.status === 'refused').length;
      const all = declined === outcome.items.length;
      const noun = create.kind === 'animate' || outcome.items.length === 1 ? 'this photo' : 'these photos';
      await nothing(
        all ? 'cloud_create_refused' : 'cloud_create_failed',
        all
          ? `Frameleaf Cloud declined ${noun}. No money was taken.`
          : `Frameleaf Cloud could not make this. No money was taken; you pay only when a result is ready.`,
      );
      return;
    }
    if (!(await this.save(run, { quiet: true }))) {
      return;
    }
    if ((await this.publishCreate(run, made, delivered)) === 'completed') {
      await this.releaseFinished(run, client);
    }
  }

  /**
   * FL-1080: the result document, checked against the job: the model it was sealed for, and each photo it sent. Also
   * answers the downloaded file of each photo made, by the photo's input id (the document names its output).
   */
  private async readCreateResult(
    run: JobRun,
    file: string,
    byOutput: Map<string, { output: { contentType: string }; file: string }>,
  ): Promise<{ outcome: CloudMlJobCreateOutcome; delivered: Map<string, string> }> {
    const { snapshot } = run;
    const create = snapshot.create!;
    const invalid = (detail: string) =>
      new CloudMlJobFailure('cloud_ml_output_invalid', `The result from Frameleaf Cloud ${detail}`, false);
    const body = await this.storageRepository.readFile(file);
    if (body.length > CLOUD_CREATE_RESULT_MAX_BYTES) {
      throw invalid('is larger than the contract allows');
    }
    let parsed: ReturnType<typeof createResultSchema.safeParse>;
    try {
      parsed = createResultSchema.safeParse(JSON.parse(body.toString('utf8')));
    } catch {
      throw invalid('is not JSON');
    }
    if (!parsed.success || parsed.data.schema !== `frameleaf.${create.kind}/v1`) {
      throw invalid('does not match the contract');
    }
    if (parsed.data.model.sku !== snapshot.model.sku || parsed.data.model.rev !== snapshot.model.rev) {
      throw invalid('names another model');
    }
    const expected = create.kind === 'animate' ? 'video/' : 'image/';
    const delivered = new Map<string, string>();
    const outcome = {
      items: create.items.map((item) => {
        const entry = parsed.data.items.find((candidate) => candidate.photo === item.inputId);
        const output = entry?.status === 'done' && entry.output ? byOutput.get(entry.output) : undefined;
        const taken = !!output && delivered.values().some((file) => file === output.file);
        if (entry?.status === 'done' && (!output?.output.contentType.startsWith(expected) || taken)) {
          // the cloud charges an item it calls done; one whose file did not come back cannot be added, so it is
          // recorded as failed (its charge shows in Activity)
          return { inputId: item.inputId, status: 'failed' as const, resultAssetId: null, refusal: null };
        }
        if (output) {
          delivered.set(item.inputId, output.file);
        }
        return {
          inputId: item.inputId,
          status: entry?.status ?? 'failed',
          resultAssetId: null,
          refusal:
            entry?.status === 'refused'
              ? {
                  reason: entry.refusal?.reason ?? 'content-policy',
                  message: entry.refusal?.message ?? 'Frameleaf Cloud declined this photo',
                }
              : null,
        };
      }),
    };
    return { outcome, delivered };
  }

  /**
   * FL-1080: each result made becomes a new item of the requester's, beside its original, in the transaction that
   * completes the job. The original is never changed. Its file goes where an upload's goes; the storage template
   * moves it once its metadata is read.
   */
  private async publishCreate(
    run: JobRun,
    made: CloudMlJobCreateOutcome['items'],
    delivered: Map<string, string>,
  ): Promise<'completed' | 'rejected' | 'lost'> {
    const { snapshot, operation, claimToken } = run;
    const create = snapshot.create!;
    const ownerId = snapshot.ownerId;
    const now = new Date();
    const files: Array<CloudCreatePublication & { tmp: string; path: string; sha1: Buffer; sha256: Buffer }> = [];
    for (const item of made) {
      const source = create.items.find((entry) => entry.inputId === item.inputId)!;
      const downloaded = { file: delivered.get(item.inputId)! };
      const assetId = this.cryptoRepository.randomUUID();
      const animate = create.kind === 'animate';
      const target = StorageCore.getNestedPath(StorageFolder.Upload, ownerId, `${assetId}.${animate ? 'mp4' : 'jpg'}`);
      const { sha1, sha256, sizeInBytes } = await this.cryptoRepository.hashFileDigests(downloaded.file);
      let width = snapshot.output.width;
      let height = snapshot.output.height;
      if (animate) {
        const stream = (await this.mediaRepository.probe(downloaded.file)).videoStreams[0];
        width = stream?.width || width;
        height = stream?.height || height;
      } else {
        const meta = await this.mediaRepository.getImageMetadata(downloaded.file);
        width = meta.width;
        height = meta.height;
      }
      files.push({
        tmp: downloaded.file,
        path: target,
        sha1,
        sha256,
        sourceAssetId: source.assetId,
        sizeInBytes,
        width,
        height,
        asset: {
          id: assetId,
          ownerId,
          libraryId: null,
          type: animate ? AssetType.Video : AssetType.Image,
          originalPath: target,
          originalFileName: cloudCreateFileName(source.fileName, create),
          checksum: sha256,
          checksumAlgorithm: ChecksumAlgorithm.sha256File,
          // the original's date and time are set as the result is added
          fileCreatedAt: now,
          fileModifiedAt: now,
          localDateTime: now,
          visibility: AssetVisibility.Timeline,
          isFavorite: false,
        },
      });
    }
    const { machineLearning } = await this.getConfig();
    if (!(await this.mediaOperationRepository.beginValidation(operation.id, claimToken))) {
      return 'lost';
    }
    const placed: string[] = [];
    let locked = false;
    let overQuota = false;
    let added: typeof files = [];
    let recorded = run.result;
    let outcome: Awaited<ReturnType<MediaOperationRepository['publishValidated']>>;
    try {
      outcome = await this.mediaOperationRepository.publishValidated(operation.id, claimToken, async (trx) => {
        const published = await this.createService().createRepository.publish(
          trx as unknown as Kysely<DB>,
          ownerId,
          files,
          { nsfwHiding: isNsfwHidingEnabled(machineLearning) },
        );
        locked = published.locked;
        overQuota = Boolean(published.overQuota);
        added = files.filter((file) => published.added.includes(file));
        // recorded on the job in the same transaction: the link from each original to what it made,
        // plus postPublishDone=false so a crash right after commit is picked up by the cleanup sweep (FL-2041)
        recorded = {
          ...run.result,
          create: {
            items: (run.result.create?.items ?? []).map((item) => {
              const file = added.find((entry) => entry.tmp === delivered.get(item.inputId));
              return file
                ? {
                    ...item,
                    resultAssetId: file.asset.id,
                    sha1: file.sha1.toString('hex'),
                    sha256: file.sha256.toString('hex'),
                    sizeInBytes: file.sizeInBytes,
                    path: file.path,
                  }
                : item;
            }),
            ...(overQuota && { overQuota: true }),
            locked,
            postPublishDone: false,
          },
        };
        await trx
          .updateTable('media_operation')
          .set({ result: recorded as unknown as Record<string, unknown> })
          .where('id', '=', operation.id)
          .execute();
        for (const file of added) {
          this.storageRepository.mkdirSync(path.dirname(file.path));
          await this.storageRepository.rename(file.tmp, file.path);
          placed.push(file.path);
        }
        return true;
      });
    } catch (error) {
      for (const file of placed) {
        await this.storageRepository.unlink(file).catch(() => {});
      }
      if (error instanceof CloudCreateSourceGoneError) {
        throw new CloudMlJobFailure(
          'cloud_ml_source_missing',
          'The original was deleted, moved to the trash or stopped being shared with you while this was being made, so nothing was saved',
          false,
        );
      }
      if (error instanceof CloudCreateQuotaError) {
        throw new CloudMlJobFailure(
          'cloud_create_quota',
          'Your storage is full, so the results Frameleaf Cloud made were not saved. They were still charged.',
          false,
        );
      }
      throw error;
    }
    if (outcome !== 'completed') {
      for (const file of placed) {
        await this.storageRepository.unlink(file).catch(() => {});
      }
      if (outcome === 'rejected') {
        await this.mediaOperationRepository.fail(
          operation.id,
          claimToken,
          { error: 'This was cancelled while Frameleaf Cloud was working on it', errorCode: 'cloud_ml_discarded' },
          { retry: false },
        );
        await this.removeJobFiles(snapshot);
      }
      return outcome;
    }
    run.result = recorded;
    await this.removeJobFiles(snapshot);
    this.logger.log(
      `Frameleaf Cloud job ${operation.id} added ${added.length} of ${files.length} ${create.kind} result(s)`,
    );
    const postPublished = await this.createService().afterPublish({
      ownerId,
      operationId: operation.id,
      kind: create.kind,
      locked,
      overQuota,
      results: added.map((file) => ({
        assetId: file.asset.id,
        path: file.path,
        sha1: file.sha1,
        sha256: file.sha256,
        sizeInBytes: file.sizeInBytes,
      })),
      sourceAssetIds: [...new Set(added.map((file) => file.sourceAssetId))],
    });
    if (postPublished && run.result.create) {
      run.result = { ...run.result, create: { ...run.result.create, postPublishDone: true } };
      await this.mediaOperationRepository
        .setFinishedResult(operation.id, run.result as unknown as Record<string, unknown>)
        .catch((error: unknown) =>
          this.logger.warn(
            `Could not mark Create post-publish done for job ${operation.id}: ${errorMessage(error)}`,
          ),
        );
    }
    await this.queueJobCompleted(operation, snapshot);
    return outcome;
  }

  /**
   * Acknowledge and settle a job whose step already finished it. A failure here is only logged: the
   * cleanup pass (`acknowledgeFinished`) acknowledges any finished job that is still unacknowledged.
   */
  /** After publication: the result is committed, so the cloud job is acknowledged (and may be purged). */
  private async releaseFinished(run: JobRun, client: FrameleafCloudJobClient) {
    try {
      await this.acknowledge(run, client, true);
      // the settle pass may have recorded the cost since this step read the job: keep it
      const stored = await this.mediaOperationRepository.getForWorker(run.operation.id);
      const kept = stored ? parseCloudMlJobResult(stored.result) : null;
      if (!run.result.cost && kept?.cost) {
        run.result = { ...run.result, cost: kept.cost, costReads: Math.max(run.result.costReads, kept.costReads) };
      }
      await this.settleAccounting(run);
      await this.mediaOperationRepository.setFinishedResult(
        run.operation.id,
        run.result as unknown as Record<string, unknown>,
      );
    } catch (error) {
      this.logger.warn(`Frameleaf Cloud job ${run.operation.id} is acknowledged later: ${errorMessage(error)}`);
    }
  }

  /** Record the job's settled cost the first time it is seen; never overwritten afterwards. */
  private recordCost(run: Pick<JobRun, 'result'>, view: Pick<CloudJobView, 'cost'>) {
    if (!run.result.cost && view.cost) {
      run.result = { ...run.result, cost: cloudMlJobCostOf(view) };
    }
  }

  /** `ml_workload_accounting` is settled once, from the job's own settlement (FC-43). */
  private async settleAccounting(run: Pick<JobRun, 'result'>) {
    const { job, cost } = run.result;
    if (job && cost) {
      await this.mlDestinationRepository.applySettlements([
        { cloudJobId: job.jobId, costUsd: cost.totalUsd, credits: null },
      ]);
    }
  }

  /**
   * Tell the cloud this server is done with the job, which lets it purge the job's results. FL-1080: a Create job's
   * results are paid for, so they are acknowledged only once they are saved (`committed`, after publication); from a
   * cancel, a failure or a sweep the cloud is not told, and it keeps them. Locally the job is still released, so the
   * sweeps do not come back to it.
   */
  private async acknowledge(
    run: Pick<JobRun, 'result' | 'operation'>,
    client: FrameleafCloudJobClient,
    committed = false,
  ) {
    if (run.result.acknowledged || !run.result.job) {
      return;
    }
    if (!committed && safeCloudMlJobSnapshot(run.operation.snapshot)?.create) {
      await this.mediaOperationRepository.markRemoteReleased(run.operation.id);
      return;
    }
    await client.acknowledge(run.result.job.jobId);
    await this.mediaOperationRepository.markRemoteReleased(run.operation.id);
    run.result = { ...run.result, acknowledged: true };
  }

  /* ------------------------------------------------------------------ */
  /* Publish                                                             */
  /* ------------------------------------------------------------------ */

  /**
   * Assemble the downloaded outputs into the version's files and publish them with the restoration
   * row's change and the job's completion in one transaction (FL-43). A chunked video's outputs are
   * joined in shard order and the original's audio is put back.
   */
  private async publish(run: JobRun, outputs: string[]): Promise<'completed' | 'rejected' | 'lost'> {
    const { snapshot, operation, claimToken } = run;
    if (snapshot.studio) {
      // the cues were saved with the result; the client applies them with `captions.set`
      if (!(await this.mediaOperationRepository.beginValidation(operation.id, claimToken))) {
        return 'lost';
      }
      const outcome = await this.mediaOperationRepository.publishValidated(operation.id, claimToken, () =>
        Promise.resolve(true),
      );
      if (outcome === 'completed') {
        await this.removeJobFiles(snapshot);
        await this.queueJobCompleted(operation, snapshot);
      }
      return outcome;
    }
    if (snapshot.generative) {
      return this.publishGenerative(run, outputs[0]);
    }
    const statuses = STAGE_STATUSES[snapshot.stage];
    const row = await this.restorationRepository.get(snapshot.restorationId);
    const source = await this.assetJobRepository.getForGenerateThumbnailJob(snapshot.assetId);
    if (!row || !source) {
      throw new CloudMlJobFailure(
        'cloud_ml_source_missing',
        'The original or its version is no longer available',
        false,
      );
    }
    const base = StorageCore.getNestedFolder(StorageFolder.Thumbnails, row.ownerId, row.assetId);
    const paths = restorationOutputPaths(base, row.assetId, row.id);
    const original = snapshot.stage === 'preview' ? null : source.originalPath;
    const output =
      snapshot.sourceType === 'video'
        ? original
          ? // FL-721: the audio is put back from a plain copy of a sealed original
            await withPlainCopy(original, (plain) => this.assembleVideo(run, outputs, plain))
          : await this.assembleVideo(run, outputs, null)
        : await this.assembleImage(run, outputs[0]);

    const files: PublishedFile[] = [];
    if (snapshot.stage === 'preview') {
      const extension = snapshot.sourceType === 'video' ? '.mp4' : '.jpg';
      files.push(
        { tmp: snapshot.beforePath!, final: `${paths.before}${extension}`, column: 'previewBeforePath' },
        { tmp: output.file, final: `${paths.after}${path.extname(output.file)}`, column: 'previewAfterPath' },
      );
    } else {
      files.push({ tmp: output.file, final: `${paths.result}${path.extname(output.file)}`, column: 'resultPath' });
      if (output.preview) {
        files.push({ tmp: output.preview, final: paths.resultPreview, column: 'resultPreviewPath' });
      }
    }

    if (!(await this.mediaOperationRepository.beginValidation(operation.id, claimToken))) {
      return 'lost';
    }
    const now = new Date();
    const provenance = {
      ...(typeof row.provenance === 'object' && row.provenance),
      [snapshot.stage]: {
        operationId: operation.id,
        destinationId: snapshot.destinationId,
        destinationKind: MlDestinationKind.FrameleafCloud,
        workload: snapshot.appWorkload,
        cloudJobId: run.result.job?.jobId ?? null,
        modelSku: snapshot.model.sku,
        modelRev: snapshot.model.rev,
        modelName: snapshot.model.label,
        consentVersion: snapshot.consent.version,
        sourceChecksumHex: snapshot.sourceChecksumHex,
        finishedAt: now.toISOString(),
      },
    };
    const placed: string[] = [];
    const columns: Partial<Record<PublishedFile['column'], string>> = {};
    for (const file of files) columns[file.column] = file.final;
    let outcome: Awaited<ReturnType<MediaOperationRepository['publishValidated']>>;
    try {
      outcome = await this.mediaOperationRepository.publishValidated(operation.id, claimToken, async (trx) => {
        // Share retention's asset lock without opening a second transaction inside publication.
        await sql`SELECT pg_advisory_xact_lock(-1, hashtext(${snapshot.assetId})::int)`.execute(trx);
        const updated = await this.restorationRepository.transition(
          row.id,
          [statuses.running],
          {
            status: statuses.done,
            ...columns,
            modelName: snapshot.model.label,
            modelVersion: snapshot.model.rev,
            provenance,
            error: null,
            ...(snapshot.stage === 'preview'
              ? { previewReadyAt: now, previewExpiresAt: previewExpiryAfterReady(now) }
              : { restoredAt: now, outputWidth: output.width, outputHeight: output.height }),
            // FC-46: the version records the factor its photo really got
            ...(run.result.upscaleScale !== null && { upscale: run.result.upscaleScale }),
          },
          trx,
          { stage: snapshot.stage, id: operation.id },
        );
        if (!updated) return false;
        for (const file of files) {
          this.storageRepository.mkdirSync(path.dirname(file.final));
          await this.storageRepository.rename(file.tmp, file.final);
          placed.push(file.final);
        }
        return true;
      });
    } catch (error) {
      for (const file of placed) {
        await this.storageRepository.unlink(file).catch(() => {});
      }
      throw error;
    }
    if (outcome === 'rejected') {
      await this.jobRepository.queue({ name: JobName.FileDelete, data: { files: placed } });
      await this.mediaOperationRepository.fail(
        operation.id,
        claimToken,
        { error: 'The version was discarded while Frameleaf Cloud was working on it', errorCode: 'cloud_ml_discarded' },
        { retry: false },
      );
      await this.removeJobFiles(snapshot);
      return 'rejected';
    }
    if (outcome === 'completed') {
      await this.removeJobFiles(snapshot);
      this.logger.log(`Frameleaf Cloud job ${operation.id} published ${snapshot.purpose} ${snapshot.stage} ${row.id}`);
      // FL-721 (spec §7.2): the restoration files of a Locked item are sealed
      await queueLockedSealOf({ lockedFile: this.lockedFileRepository, job: this.jobRepository, logger: this.logger }, [
        snapshot.assetId,
      ]);
      await this.queueJobCompleted(operation, snapshot);
    }
    return outcome;
  }

  /**
   * FL-906: a generative edit's result becomes its version's master: put back at full size here (the untouched pixels
   * are the photo's own), attached in the transaction that completes the job, and the version queued for its preview
   * like a local result (FL-871). A version cancelled or removed meanwhile keeps nothing.
   */
  private async publishGenerative(run: JobRun, output: string): Promise<'completed' | 'rejected' | 'lost'> {
    const { snapshot, operation, claimToken } = run;
    const generative = snapshot.generative!;
    const develop = this.develop();
    const revision = await develop.get(snapshot.restorationId);
    if (!revision) {
      throw new CloudMlJobFailure('cloud_ml_source_missing', 'This version no longer exists', false);
    }
    const kept = (file: string) =>
      this.storageRepository.readFile(file).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
          // what was prepared for this edit is gone, so the result cannot be put back; retrying cannot help
          throw new CloudMlJobFailure(
            'cloud_ml_input_missing',
            'The picture prepared for this edit is gone, so the result could not be saved',
            false,
          );
        }
        throw error;
      });
    const master = await assembleCloudGenerative({
      output: await this.storageRepository.readFile(output),
      plan: generative.plan,
      base: await kept(generative.basePath),
      mask: generative.maskPath ? await kept(generative.maskPath) : null,
    });
    const masterPath = path.join(
      StorageCore.getNestedFolder(StorageFolder.Thumbnails, revision.ownerId, revision.assetId),
      `${revision.assetId}_develop_generative_${randomUUID()}.png`,
    );
    this.storageRepository.mkdirSync(path.dirname(masterPath));
    let outcome: Awaited<ReturnType<MediaOperationRepository['publishValidated']>> | 'lost' = 'lost';
    try {
      // the name is new to this attempt, so a part-written file is this attempt's to remove
      await this.storageRepository.createFile(masterPath, master);
      const renditionChecksum = await this.cryptoRepository.hashFile(masterPath, 'sha256');
      if (await this.mediaOperationRepository.beginValidation(operation.id, claimToken)) {
        outcome = await this.mediaOperationRepository.publishValidated(operation.id, claimToken, (trx) =>
          develop.attachCloudGenerativeMaster(
            {
              revisionId: revision.id,
              editId: generative.editId,
              masterPath,
              renditionChecksum,
              model: snapshot.model.label,
            },
            trx as unknown as Kysely<DB>,
          ),
        );
      }
    } finally {
      if (outcome !== 'completed') {
        await this.storageRepository.unlink(masterPath).catch(() => {});
      }
    }
    if (outcome === 'rejected') {
      await this.mediaOperationRepository.fail(
        operation.id,
        claimToken,
        { error: 'The edit was cancelled while Frameleaf Cloud was working on it', errorCode: 'cloud_ml_discarded' },
        { retry: false },
      );
      await this.removeJobFiles(snapshot);
      return 'rejected';
    }
    if (outcome === 'completed') {
      await this.removeJobFiles(snapshot);
      // the version's preview is rendered like any generative version's; a lost queue is put back at start-up
      await new EditOperationTracker(this.mediaOperationRepository, this.jobRepository, this.logger)
        .queue({
          ownerId: revision.ownerId,
          edit: EditOperationEdit.PhotoVersion,
          assetId: revision.assetId,
          label: revision.label ?? 'Generative edit',
          revisionId: revision.id,
          job: { name: JobName.AssetDevelopRender, data: { id: revision.id } },
        })
        .catch((error: unknown) =>
          this.logger.warn(
            `The preview of generative version ${revision.id} is queued at start-up: ${errorMessage(error)}`,
          ),
        );
      this.logger.log(`Frameleaf Cloud job ${operation.id} made generative version ${revision.id}`);
      await this.queueJobCompleted(operation, snapshot);
    }
    return outcome;
  }

  /** FL-906: the generative edit's result document says its one edit succeeded, with the model it was sealed for. */
  private async readGenerativeResult(run: JobRun, file: string): Promise<void> {
    const { snapshot } = run;
    const invalid = (detail: string) =>
      new CloudMlJobFailure('cloud_ml_output_invalid', `The result from Frameleaf Cloud ${detail}`, false);
    const body = await this.storageRepository.readFile(file);
    if (body.length > CLOUD_GENERATIVE_RESULT_MAX_BYTES) {
      throw invalid('is larger than the contract allows');
    }
    let parsed: ReturnType<typeof generativeEditResultSchema.safeParse>;
    try {
      parsed = generativeEditResultSchema.safeParse(JSON.parse(body.toString('utf8')));
    } catch {
      throw invalid('is not JSON');
    }
    if (!parsed.success) {
      throw invalid('does not match the contract');
    }
    if (parsed.data.modelSku !== snapshot.model.sku || parsed.data.modelRev !== snapshot.model.rev) {
      throw invalid('names another model');
    }
    const photo = snapshot.inputs[0]?.inputId;
    const item = parsed.data.items.find((entry) => entry.photo === photo);
    if (!item || item.outputs[0]?.outputId !== photo) {
      throw invalid(`says the edit was not made (${item?.warnings.join(', ') || 'no item'})`);
    }
  }

  /**
   * FL-819: workflows that start when a Frameleaf Cloud job finishes. The message says what kind of job
   * it was; never which photo. While that photo is Locked, hidden or sensitive nothing is sent at all.
   * Never fails the job.
   */
  private async queueJobCompleted(operation: MediaOperation, snapshot: JobRun['snapshot']) {
    const names: Record<string, string> = {
      restoration: 'Restoration',
      'smooth-motion': 'Smooth motion',
      transcription: 'Captions',
      generative: 'Generative edit',
      create: snapshot.create?.kind === 'animate' ? 'Animate' : 'Restyle',
    };
    try {
      await this.jobRepository.queue({
        name: JobName.WorkflowEventDispatch,
        data: {
          event: {
            trigger: WorkflowTrigger.CloudJobCompleted,
            ownerId: operation.ownerId,
            deliveryId: `cloud-job:${operation.id}`,
            occurredAt: new Date().toISOString(),
            subject: { kind: 'cloud-job', id: operation.id, name: names[snapshot.purpose] ?? snapshot.purpose },
            detail: { job: snapshot.purpose, stage: snapshot.stage },
            privacyAssetIds: snapshot.assetId ? [snapshot.assetId] : [],
          },
        },
      });
    } catch (error) {
      this.logger.warn(`Could not start the workflows for Frameleaf Cloud job ${operation.id}: ${error}`);
    }
  }

  /**
   * A video version: the per-shard outputs joined in order, with audio put back (the preview's own
   * clip, or the original for a full render) and no metadata. It must fit its size cap and keep the
   * source's length; a job stopped at its hold before every part was done is not a whole video.
   */
  private async assembleVideo(run: JobRun, outputs: string[], original: string | null) {
    const { snapshot, operation } = run;
    const joined = outputs.length === 1 ? outputs[0] : await this.join(snapshot.workDir, outputs);
    const audioFrom = snapshot.stage === 'preview' ? snapshot.beforePath : original;
    // CLD-202: the audio never went to the cloud; it is put back from this server's own copy, in step
    // with the picture as it was there (its start offset against the first frame kept)
    const audioSource = audioFrom ? await this.mediaRepository.probe(audioFrom) : null;
    const sourceAudio = audioSource?.audioStreams[0];
    const offset = audioReattachOffsetSeconds(audioSource?.videoStreams[0]?.startTime, sourceAudio?.startTime);
    const file = path.join(snapshot.workDir, `version-${operation.id}.mp4`);
    await this.storageRepository.unlink(file).catch(() => {});
    await this.mediaRepository.transcode(joined, file, {
      inputOptions: [],
      outputOptions: reattachAudioOutputOptions(sourceAudio ? audioFrom : null, offset),
      twoPass: false,
      progress: { frameCount: 0, percentInterval: 5 },
    });
    const probe = await this.mediaRepository.probe(file);
    const stream = probe.videoStreams[0];
    // FL-102: verified with ffprobe: the source's audio is there with its layout, and ends with the picture
    const audioProblem = sourceAudio
      ? (findAudioLayoutMismatch(
          {
            policy: AudioChannelPolicy.Preserve,
            channels: sourceAudio.channels ?? null,
            channelLayout: sourceAudio.channelLayout ?? null,
            sampleRate: sourceAudio.sampleRate ?? null,
          },
          probe.audioStreams[0],
        ) ?? findAvAlignmentMismatch(stream, probe.audioStreams[0]))
      : probe.audioStreams.length > 0
        ? 'it carries audio its source never had'
        : null;
    if (audioProblem) {
      throw new CloudMlJobFailure(
        'cloud_ml_audio_invalid',
        `The video's own audio could not be put back in step: ${audioProblem}`,
        false,
      );
    }
    const cap = snapshot.output;
    if (!stream || stream.width > cap.width + 1 || stream.height > cap.height + 1) {
      throw new CloudMlJobFailure(
        'cloud_ml_output_invalid',
        'The video from Frameleaf Cloud does not fit this version',
        false,
      );
    }
    if (snapshot.durationSeconds && probe.format.duration < snapshot.durationSeconds * 0.9) {
      throw new CloudMlJobFailure(
        'cloud_ml_output_invalid',
        'The video from Frameleaf Cloud is shorter than its source',
        false,
      );
    }
    return { file, preview: null, width: stream.width, height: stream.height };
  }

  /**
   * FC-46: read the upscale job's result document and answer the factor this photo was really upscaled
   * by (`UpscaleItem.scale`). The document must be the contract's, name this job's model, describe the
   * photo that was declared, and give it an output; each output is its input times its own item's
   * factor, never the document's requested one.
   */
  /** FL-1304: the transcript of a Studio captions job, as cues on the sequence, from its caption file. */
  private async readTranscript(run: JobRun, captionFile: string, documentFile: string) {
    const { snapshot } = run;
    const invalid = (detail: string) =>
      new CloudMlJobFailure('cloud_ml_output_invalid', `The transcript from Frameleaf Cloud ${detail}`, false);
    const body = await this.storageRepository.readFile(documentFile);
    if (body.length > CLOUD_TRANSCRIPTION_RESULT_MAX_BYTES) {
      throw invalid('is larger than the contract allows');
    }
    let parsed: ReturnType<typeof transcriptionResultSchema.safeParse>;
    try {
      parsed = transcriptionResultSchema.safeParse(JSON.parse(body.toString('utf8')));
    } catch {
      throw invalid('is not JSON');
    }
    if (!parsed.success) {
      throw invalid('does not match the contract');
    }
    if (parsed.data.model.sku !== snapshot.model.sku) {
      throw invalid('names another model');
    }
    const item = parsed.data.items.find((entry) => entry.inputId === snapshot.inputs[0]?.inputId);
    if (!item?.captions || !item.language) {
      throw invalid(`says the audio was not transcribed (${item?.warnings.join(', ') || 'no item'})`);
    }
    try {
      const vtt = await this.storageRepository.readFile(captionFile);
      const { cues, words } = mapTranscript(snapshot.studio!.clip, segmentsOfVtt(vtt.toString('utf8')));
      return StudioTranscriptionResultSchema.parse({
        language: item.language,
        languageProbability: item.languageDetected ? item.confidence : 1,
        model: snapshot.model.label,
        cues,
        words,
      });
    } catch {
      throw invalid('has a caption file this server cannot read');
    }
  }

  private async readUpscaleResult(run: JobRun, file: string): Promise<2 | 4> {
    const { snapshot } = run;
    const invalid = (detail: string) =>
      new CloudMlJobFailure('cloud_ml_output_invalid', `The upscale result from Frameleaf Cloud ${detail}`, false);
    const body = await this.storageRepository.readFile(file);
    if (body.length > CLOUD_UPSCALE_RESULT_MAX_BYTES) {
      throw invalid('is larger than the contract allows');
    }
    let parsed: ReturnType<typeof upscaleResultSchema.safeParse>;
    try {
      parsed = upscaleResultSchema.safeParse(JSON.parse(body.toString('utf8')));
    } catch {
      throw invalid('is not JSON');
    }
    if (!parsed.success) {
      throw invalid('does not match the contract');
    }
    const result = parsed.data;
    if (result.modelSku !== snapshot.model.sku) {
      throw invalid('names another model');
    }
    const input = snapshot.inputs[0];
    const item = result.items.find((entry) => entry.inputId === input?.inputId);
    if (!item || item.scale === null || item.outputs.length === 0) {
      throw invalid(`says the photo was not upscaled (${item?.warnings.join(', ') || 'no item'})`);
    }
    const declared = snapshot.upscale?.input;
    if (declared && (item.input?.width !== declared.width || item.input?.height !== declared.height)) {
      throw invalid('describes another photo than the one sent');
    }
    if (snapshot.upscale && item.scale !== snapshot.upscale.appliedScale) {
      throw invalid(`says ${item.scale}×, but the owner approved ${snapshot.upscale.appliedScale}×`);
    }
    return item.scale;
  }

  /** FL-961: the result document of a repair or colourise, held to the job that was confirmed. */
  private async readPhotoOperationResult(run: JobRun, file: string): Promise<void> {
    const { snapshot } = run;
    const invalid = (detail: string) =>
      new CloudMlJobFailure('cloud_ml_output_invalid', `The result from Frameleaf Cloud ${detail}`, false);
    const body = await this.storageRepository.readFile(file);
    if (body.length > CLOUD_UPSCALE_RESULT_MAX_BYTES) {
      throw invalid('is larger than the contract allows');
    }
    let parsed: ReturnType<typeof photoOperationResultSchema.safeParse>;
    try {
      parsed = photoOperationResultSchema.safeParse(JSON.parse(body.toString('utf8')));
    } catch {
      throw invalid('is not JSON');
    }
    if (!parsed.success) {
      throw invalid('does not match the contract');
    }
    const result = parsed.data;
    if (
      result.operation !== snapshot.photoOperation ||
      result.modelSku !== snapshot.model.sku ||
      result.modelRev !== snapshot.model.rev
    ) {
      throw invalid('names another operation or model');
    }
    const item = result.items.find((entry) => entry.inputId === snapshot.inputs[0]?.inputId);
    if (!item || item.outputs.length === 0) {
      throw invalid(`says the photo was not finished (${item?.warnings.join(', ') || 'no item'})`);
    }
    if (item.input?.width !== snapshot.output.width || item.input?.height !== snapshot.output.height) {
      throw invalid('describes another photo than the one sent');
    }
  }

  /** A photo version, checked against its size cap; a full render also gets a preview-sized copy. */
  private async assembleImage(run: JobRun, file: string) {
    const { snapshot, operation } = run;
    const cap = snapshot.output;
    const meta = await this.mediaRepository.getImageMetadata(file);
    const upscale = snapshot.upscale;
    const scale = run.result.upscaleScale;
    if (snapshot.photoOperation) {
      if (meta.width !== cap.width || meta.height !== cap.height) {
        throw new CloudMlJobFailure(
          'cloud_ml_output_invalid',
          `The photo from Frameleaf Cloud is ${meta.width}×${meta.height}, not the ${cap.width}×${cap.height} that was sent`,
          false,
        );
      }
    } else if (upscale && scale !== null) {
      // FC-46: exactly the declared photo times the factor its own item was upscaled by
      if (meta.width !== upscale.input.width * scale || meta.height !== upscale.input.height * scale) {
        throw new CloudMlJobFailure(
          'cloud_ml_output_invalid',
          `The photo from Frameleaf Cloud is ${meta.width}×${meta.height}, not ${scale}× the photo that was sent`,
          false,
        );
      }
    } else if (!(meta.width > 0 && meta.height > 0) || meta.width > cap.width + 1 || meta.height > cap.height + 1) {
      throw new CloudMlJobFailure(
        'cloud_ml_output_invalid',
        'The photo from Frameleaf Cloud does not fit this version',
        false,
      );
    }
    let preview: string | null = null;
    if (snapshot.stage === 'full') {
      const { image } = await this.getConfig();
      preview = path.join(snapshot.workDir, `version-preview-${operation.id}.jpg`);
      await this.mediaRepository.generateThumbnail(
        file,
        {
          format: ImageFormat.Jpeg,
          quality: image.preview.quality,
          size: image.preview.size,
          colorspace: image.colorspace,
          processInvalidImages: false,
        },
        preview,
      );
    }
    return { file, preview, width: meta.width, height: meta.height };
  }

  /** Join a chunked video's per-shard outputs, in order, with a stream copy. */
  private async join(workDir: string, outputs: string[]): Promise<string> {
    const list = path.join(workDir, 'concat.txt');
    await this.storageRepository.createOrOverwriteFile(
      list,
      Buffer.from(outputs.map((file) => `file '${file.replaceAll("'", String.raw`'\''`)}'`).join('\n') + '\n'),
    );
    const joined = path.join(workDir, 'joined.mp4');
    await this.storageRepository.unlink(joined).catch(() => {});
    await this.mediaRepository.transcode(list, joined, {
      inputOptions: ['-f', 'concat', '-safe', '0'],
      outputOptions: ['-c', 'copy'],
      twoPass: false,
      progress: { frameCount: 0, percentInterval: 5 },
    });
    return joined;
  }

  /* ------------------------------------------------------------------ */
  /* Stop, cancel, wait                                                  */
  /* ------------------------------------------------------------------ */

  /**
   * A step met a failure. A job whose failure may pass gets its one automatic retry (FL-104); anything
   * else fails at once. The restoration row follows a failure that is reported, and a started cloud
   * job is left to the cleanup pass, which cancels and acknowledges it.
   */
  private async stop(run: JobRun, failure: CloudMlJobFailure) {
    const { operation, claimToken, snapshot } = run;
    const statuses = STAGE_STATUSES[snapshot.stage];
    run.result = { ...run.result, waiting: { code: failure.code, detail: failure.message, at: run.now.toISOString() } };
    await this.save(run, { quiet: true });
    const outcome = await this.mediaOperationRepository.fail(
      operation.id,
      claimToken,
      { error: failure.message, errorCode: failure.code },
      { retry: failure.retry },
    );
    if (outcome === 'failed' && snapshot.generative) {
      await this.develop().settleCloudGenerative(
        snapshot.restorationId,
        AssetDevelopRevisionStatus.Failed,
        failure.message.slice(0, 500),
      );
      await this.removeJobFiles(snapshot);
      this.logger.warn(`Frameleaf Cloud job ${operation.id} failed (${failure.code}): ${failure.message}`);
    } else if (outcome === 'failed') {
      // FL-1080: a Create job has no restoration row; its failure lives on the job alone
      if (!snapshot.create) {
        await this.restorationRepository.transition(
          snapshot.restorationId,
          [statuses.running, this.queuedStatus(run)],
          {
            status: statuses.failed,
            error: failure.message.slice(0, 500),
            ...(snapshot.stage === 'full' && { resultExpiresAt: resultExpiryAfterAbandon(new Date()) }),
          },
          undefined,
          { stage: snapshot.stage, id: operation.id },
        );
      }
      // the prepared copies and anything downloaded are of no use to a job that will not run again
      await this.removeJobFiles(snapshot);
      this.logger.warn(`Frameleaf Cloud job ${operation.id} failed (${failure.code}): ${failure.message}`);
    }
  }

  private queuedStatus(run: Pick<JobRun, 'snapshot'>): AssetRestorationStatus {
    return run.snapshot.stage === 'preview' ? AssetRestorationStatus.PreviewQueued : AssetRestorationStatus.Accepted;
  }

  /**
   * Write the result. False when the claim is gone, or a cancel or pause arrived (then handled here):
   * a cancel stops the cloud job; a pause lands only before the cloud job was started, since a started
   * job keeps running (and metering) on Frameleaf Cloud whether this server watches it or not.
   */
  private async save(run: JobRun, options: { quiet?: boolean } = {}): Promise<boolean> {
    const progress = run.result.job?.progress;
    const counted = !!progress && progress.total > 0;
    const written = await this.mediaOperationRepository.setBulkResult(run.operation.id, run.claimToken, {
      result: run.result as unknown as Record<string, unknown>,
      processedUnits: progress?.done ?? 0,
      totalUnits: progress?.total ?? 0,
      progress: counted ? Math.min(99, Math.round((progress.done / progress.total) * 100)) : 0,
      leaseMs: CLOUD_ML_JOB_LEASE_MS,
      dropCancel: pastCancel(run),
    });
    if (!written) {
      if (!options.quiet) {
        this.logger.warn(`Frameleaf Cloud job ${run.operation.id}: claim lost, stopping`);
      }
      return false;
    }
    if (options.quiet) {
      return true;
    }
    if (written.status === MediaOperationStatus.Cancelling || written.cancelRequestedAt) {
      await this.cancel(run);
      return false;
    }
    if (written.pauseRequestedAt) {
      // an admitted job holds the AI Wallet while it uploads, so only one not yet sent can pause
      const sent = run.result.phase !== CloudMlJobPhase.Queued;
      if (!sent && (await this.mediaOperationRepository.settlePause(run.operation.id, run.claimToken))) {
        this.logger.log(`Frameleaf Cloud job ${run.operation.id} paused by its owner before it started`);
        return false;
      }
      // a started job cannot pause on Frameleaf Cloud: the request is withdrawn and the job carries on
      await this.mediaOperationRepository.resume(run.operation.id, run.operation.ownerId);
    }
    return true;
  }

  /**
   * The owner cancelled a job this worker holds. A cloud job it started is cancelled (the cloud releases
   * the hold, or settles what already ran); the cancel is acknowledged as released once the ended job
   * is acknowledged too, otherwise the cleanup pass finishes it. The version is marked cancelled.
   */
  private async cancel(run: JobRun) {
    const { operation, claimToken, snapshot } = run;
    const statuses = STAGE_STATUSES[snapshot.stage];
    if (snapshot.generative) {
      // FL-906: settled first, so a cancel that is acknowledged never leaves its version waiting
      await this.develop().settleCloudGenerative(snapshot.restorationId, AssetDevelopRevisionStatus.Cancelled, null);
    }
    // put right here, so the cleanup pass never reconciles it again (and never touches a later job)
    run.result = { ...run.result, reconciled: true };
    let released = !run.result.job;
    if (run.result.job) {
      const resolution = await resolveCloudGateway(this.gatewayDeps());
      if (resolution.state === CloudConnectionState.Ready) {
        const client = new FrameleafCloudJobClient(this.frameleafCloudMlRepository, resolution.gateway);
        const finished = await this.finishStopped(operation, run.result, client);
        run.result = finished.result;
        released = finished.released;
      }
    }
    await this.save(run, { quiet: true });
    await this.mediaOperationRepository.acknowledgeCancel(operation.id, claimToken, { released });
    const now = new Date();
    if (snapshot.generative) {
      // settled above
    } else if (snapshot.stage === 'full' && !run.result.job) {
      // nothing was sent: the reviewed preview is back to be decided, as if it had not been accepted
      await this.restorationRepository.transition(
        snapshot.restorationId,
        [statuses.running, this.queuedStatus(run)],
        {
          status: AssetRestorationStatus.PreviewReady,
          reviewedAt: null,
          fullOperationId: null,
          previewExpiresAt: previewExpiryAfterReady(now),
        },
        undefined,
        { stage: snapshot.stage, id: operation.id },
      );
    } else {
      await this.restorationRepository.transition(
        snapshot.restorationId,
        [statuses.running, this.queuedStatus(run)],
        {
          status: statuses.cancelled,
          ...(snapshot.stage === 'full' && { resultExpiresAt: resultExpiryAfterAbandon(now) }),
        },
        undefined,
        { stage: snapshot.stage, id: operation.id },
      );
    }
    await this.removeJobFiles(snapshot);
    this.logger.log(`Frameleaf Cloud job ${operation.id} cancelled by its owner`);
  }

  /** Ask the cloud to stop the job, once; an ended job is left as it is. */
  private async sendCancel(run: Pick<JobRun, 'result'>, client: FrameleafCloudJobClient) {
    const job = run.result.job;
    if (!job || run.result.cancelSent) {
      return;
    }
    await client.cancel(job.jobId, job.status);
    run.result = { ...run.result, cancelSent: true };
  }

  /**
   * Stop a job's cloud job and, once it ended, record its cost, settle it and acknowledge it. `released`
   * is true when the cloud confirmed the acknowledgement; until then the cleanup pass comes back to it.
   */
  private async finishStopped(
    operation: MediaOperation,
    result: CloudMlJobResult,
    client: FrameleafCloudJobClient,
  ): Promise<{ released: boolean; result: CloudMlJobResult }> {
    const holder = { operation, result: { ...result } };
    try {
      await this.sendCancel(holder, client);
      const job = holder.result.job!;
      const read = await client.read(job.jobId, null, POLL_TIMING);
      if (!read.view || !isFinalCloudJobStatus(read.view.status)) {
        return { released: false, result: holder.result };
      }
      holder.result = { ...holder.result, job: cloudMlJobRecordOf(read.view, job, read.etag) };
      this.recordCost(holder, read.view);
      await this.acknowledge(holder, client);
      await this.settleAccounting(holder);
      holder.result = { ...holder.result, phase: CloudMlJobPhase.Finished };
      return { released: true, result: holder.result };
    } catch (error) {
      if (error instanceof FrameleafCloudError && error.status === 404) {
        // the cloud no longer knows the job: nothing is held or kept for it any more
        return { released: true, result: { ...holder.result, phase: CloudMlJobPhase.Finished, acknowledged: true } };
      }
      this.logger.warn(`Frameleaf Cloud job ${operation.id} was not released yet: ${errorMessage(error)}`);
      return { released: false, result: holder.result };
    }
  }

  /** Hand the job back to the queue until its next step is due. */
  private async wait(run: JobRun, delayMs: number) {
    await this.mediaOperationRepository.requeue(run.operation.id, run.claimToken, { delayMs, returnAttempt: true });
  }

  /* ------------------------------------------------------------------ */
  /* Passes over jobs no worker holds                                    */
  /* ------------------------------------------------------------------ */

  /**
   * Cloud jobs whose operation was cancelled while no step held it (a cancel between two reads is
   * immediate), or that failed after they started: each is cancelled, and once it has ended its cost is
   * recorded and it is acknowledged. Until the cloud confirms, the job stays on the list.
   */
  async releaseUnwatched(): Promise<void> {
    const operations = await this.mediaOperationRepository.getUnreleasedRemoteOperations(20, [
      MediaOperationKind.CloudMlJob,
    ]);
    const unwatched = operations.filter((operation) => !operation.claimToken);
    if (unwatched.length === 0) {
      return;
    }
    this.cleanupSawWork = true;
    const resolution = await resolveCloudGateway(this.gatewayDeps());
    if (resolution.state !== CloudConnectionState.Ready) {
      return;
    }
    const client = new FrameleafCloudJobClient(this.frameleafCloudMlRepository, resolution.gateway);
    for (const operation of unwatched) {
      const result = parseCloudMlJobResult(operation.result);
      const jobId = result.job?.jobId ?? operation.remoteJobId!;
      const known: CloudMlJobResult = {
        ...result,
        job: result.job ?? { ...this.unknownJob(jobId), admittedAt: new Date().toISOString() },
      };
      const finished = await this.finishStopped(operation, known, client);
      await this.mediaOperationRepository.setFinishedResult(
        operation.id,
        finished.result as unknown as Record<string, unknown>,
      );
      if (!finished.released) {
        continue;
      }
      const generative = safeCloudMlJobSnapshot(operation.snapshot);
      if (generative?.generative) {
        // FL-906: a Cloud edit stopped while no step held it no longer waits for its master. Released only once
        // settled, so a failure here is tried again on the next pass.
        const failed = operation.status === MediaOperationStatus.Failed;
        try {
          await this.develop().settleCloudGenerative(
            generative.restorationId,
            failed ? AssetDevelopRevisionStatus.Failed : AssetDevelopRevisionStatus.Cancelled,
            failed ? (operation.error ?? 'Frameleaf Cloud stopped this edit').slice(0, 500) : null,
          );
          await this.removeJobFiles(generative);
        } catch (error) {
          this.logger.warn(`Frameleaf Cloud job ${operation.id} is settled later: ${errorMessage(error)}`);
          continue;
        }
        await this.mediaOperationRepository.markRemoteReleased(operation.id);
        continue;
      }
      // idempotent; covers a job the cloud no longer knows (404), which no acknowledgement recorded
      await this.mediaOperationRepository.markRemoteReleased(operation.id);
      try {
        const snapshot = parseCloudMlJobSnapshot(operation.snapshot);
        const statuses = STAGE_STATUSES[snapshot.stage];
        const failed = operation.status === MediaOperationStatus.Failed;
        await this.restorationRepository.transition(
          snapshot.restorationId,
          [statuses.running, this.queuedStatus({ snapshot })],
          { status: failed ? statuses.failed : statuses.cancelled },
          undefined,
          { stage: snapshot.stage, id: operation.id },
        );
        await this.removeJobFiles(snapshot);
      } catch {
        // a job without a readable snapshot has no version to update and no files it names
      }
    }
  }

  /**
   * Jobs cancelled before anything was sent while no step held them (the cancel lands at once, without
   * a worker): a full render's reviewed preview is put back up for review, a preview's version is
   * marked cancelled, and the job's own files are removed. Each is reconciled once.
   */
  async reconcileCancelled(now: Date): Promise<void> {
    const operations = await this.mediaOperationRepository.listUnreconciledCancelledCloudMlJobs({
      limit: 20,
      since: new Date(now.getTime() - 7 * DAY_MS),
    });
    if (operations.length > 0) {
      this.cleanupSawWork = true;
    }
    for (const operation of operations) {
      const result = parseCloudMlJobResult(operation.result);
      try {
        const snapshot = parseCloudMlJobSnapshot(operation.snapshot);
        if (snapshot.generative) {
          // FL-906: marked reconciled only once its version is settled; a failure is tried again next pass
          try {
            await this.develop().settleCloudGenerative(
              snapshot.restorationId,
              AssetDevelopRevisionStatus.Cancelled,
              null,
            );
            await this.removeJobFiles(snapshot);
          } catch (error) {
            this.logger.warn(`Frameleaf Cloud job ${operation.id} was not reconciled: ${errorMessage(error)}`);
            continue;
          }
          await this.mediaOperationRepository.setFinishedResult(operation.id, {
            ...result,
            reconciled: true,
          } as unknown as Record<string, unknown>);
          continue;
        }
        const statuses = STAGE_STATUSES[snapshot.stage];
        const from = [statuses.running, this.queuedStatus({ snapshot })];
        // only the version this job still owns: a later accept or preview has its own job
        const row = await this.restorationRepository.get(snapshot.restorationId);
        const owner = snapshot.stage === 'full' ? row?.fullOperationId : row?.previewOperationId;
        if (owner !== operation.id) {
          await this.removeJobFiles(snapshot);
          await this.mediaOperationRepository.setFinishedResult(operation.id, {
            ...result,
            reconciled: true,
          } as unknown as Record<string, unknown>);
          continue;
        }
        await (snapshot.stage === 'full'
          ? this.restorationRepository.transition(
              snapshot.restorationId,
              from,
              {
                status: AssetRestorationStatus.PreviewReady,
                reviewedAt: null,
                fullOperationId: null,
                previewExpiresAt: previewExpiryAfterReady(now),
              },
              undefined,
              { stage: snapshot.stage, id: operation.id },
            )
          : this.restorationRepository.transition(
              snapshot.restorationId,
              from,
              { status: statuses.cancelled },
              undefined,
              { stage: snapshot.stage, id: operation.id },
            ));
        await this.removeJobFiles(snapshot);
      } catch (error) {
        this.logger.warn(`Frameleaf Cloud job ${operation.id} was not reconciled: ${errorMessage(error)}`);
      }
      await this.mediaOperationRepository.setFinishedResult(operation.id, {
        ...result,
        reconciled: true,
      } as unknown as Record<string, unknown>);
    }
  }

  /**
   * FL-2041: completed Create jobs whose post-publish steps (checksums, physical file, metadata extraction,
   * Locked seal queue, notification) did not finish after publication committed (for example, a server crash
   * right after commit). Each is re-run idempotently here until every step succeeds.
   */
  async finishPublishedCreates(): Promise<void> {
    if (!this.cloudCreateService) {
      return;
    }
    const operations = await this.mediaOperationRepository.listCreateJobsAwaitingPostPublish(20);
    if (operations.length === 0) {
      return;
    }
    this.cleanupSawWork = true;
    for (const operation of operations) {
      const snapshot = safeCloudMlJobSnapshot(operation.snapshot);
      const result = parseCloudMlJobResult(operation.result);
      if (!snapshot?.create || !result.create) {
        if (result.create) {
          await this.mediaOperationRepository.setFinishedResult(operation.id, {
            ...result,
            create: { ...result.create, postPublishDone: true },
          } as unknown as Record<string, unknown>);
        }
        continue;
      }
      await this.removeJobFiles(snapshot).catch(() => {});
      const sourceByInput = new Map(snapshot.create.items.map((item) => [item.inputId, item.assetId]));
      const results: Array<{ assetId: string; path: string; sha1: Buffer; sha256: Buffer; sizeInBytes: number }> = [];
      const sourceAssetIds = new Set<string>();
      for (const item of result.create.items) {
        if (!item.resultAssetId || !item.sha1 || !item.sha256 || item.sizeInBytes === undefined || !item.path) {
          continue;
        }
        results.push({
          assetId: item.resultAssetId,
          path: item.path,
          sha1: Buffer.from(item.sha1, 'hex'),
          sha256: Buffer.from(item.sha256, 'hex'),
          sizeInBytes: item.sizeInBytes,
        });
        const sourceId = sourceByInput.get(item.inputId);
        if (sourceId) {
          sourceAssetIds.add(sourceId);
        }
      }
      const done = await this.cloudCreateService.afterPublish({
        ownerId: snapshot.ownerId,
        operationId: operation.id,
        kind: snapshot.create.kind,
        locked: Boolean(result.create.locked),
        overQuota: Boolean(result.create.overQuota),
        results,
        sourceAssetIds: [...sourceAssetIds],
      });
      if (!done) {
        continue;
      }
      await this.queueJobCompleted(operation, snapshot).catch((error: unknown) =>
        this.logger.warn(`Could not emit completion for Create job ${operation.id}: ${errorMessage(error)}`),
      );
      const stored = await this.mediaOperationRepository.getForWorker(operation.id);
      const latest = stored ? parseCloudMlJobResult(stored.result) : result;
      if (latest.create) {
        await this.mediaOperationRepository.setFinishedResult(operation.id, {
          ...latest,
          create: { ...latest.create, postPublishDone: true },
        } as unknown as Record<string, unknown>);
      }
    }
  }

  /**
   * Finished jobs whose acknowledgement did not land after their result was published (a crash, or a
   * `DELETE` that failed): each is acknowledged now, so the cloud purges it, and its cost recorded.
   */
  async acknowledgeFinished(): Promise<void> {
    const operations = await this.mediaOperationRepository.listUnacknowledgedCloudMlJobs(20);
    if (operations.length === 0) {
      return;
    }
    this.cleanupSawWork = true;
    const resolution = await resolveCloudGateway(this.gatewayDeps());
    if (resolution.state !== CloudConnectionState.Ready) {
      return;
    }
    const client = new FrameleafCloudJobClient(this.frameleafCloudMlRepository, resolution.gateway);
    for (const operation of operations) {
      const result = parseCloudMlJobResult(operation.result);
      const jobId = result.job?.jobId ?? operation.remoteJobId!;
      const holder = {
        operation,
        result: { ...result, job: result.job ?? { ...this.unknownJob(jobId), admittedAt: new Date().toISOString() } },
      };
      try {
        // only completed jobs are listed: their result was committed with them
        await this.acknowledge(holder, client, true);
        await this.settleAccounting(holder);
      } catch (error) {
        this.logger.warn(`Frameleaf Cloud job ${operation.id} was not acknowledged yet: ${errorMessage(error)}`);
        // counted, so a job the cloud keeps refusing never holds up the others (least-tried first)
        holder.result = { ...holder.result, ackAttempts: holder.result.ackAttempts + 1 };
      }
      await this.mediaOperationRepository.setFinishedResult(
        operation.id,
        holder.result as unknown as Record<string, unknown>,
      );
    }
  }

  /** A cloud job only known by its id: read in full on the next call. */
  private unknownJob(jobId: string): Omit<NonNullable<CloudMlJobResult['job']>, 'admittedAt'> {
    return {
      jobId,
      status: 'admitted',
      holdUsd: 0,
      ceilingUsd: 0,
      meteredUsd: 0,
      meteredSeconds: 0,
      workers: 0,
      startFees: 0,
      progress: null,
      etag: null,
      startedAt: null,
      error: null,
    };
  }

  /**
   * Finished jobs whose cost was not settled when they ended: the job is read again (it survives the
   * acknowledgement) and its cost recorded once, with `ml_workload_accounting`. A job whose cost never
   * comes is asked about `CLOUD_ML_JOB_COST_READS` times; the usage report still settles its row.
   */
  async settleFinished(now: Date): Promise<void> {
    const pending = await this.mediaOperationRepository.listCloudMlJobsAwaitingCost({
      limit: 20,
      maxReads: CLOUD_ML_JOB_COST_READS,
      since: new Date(now.getTime() - 7 * DAY_MS),
    });
    if (pending.length === 0) {
      return;
    }
    this.cleanupSawWork = true;
    const resolution = await resolveCloudGateway(this.gatewayDeps());
    if (resolution.state !== CloudConnectionState.Ready) {
      return;
    }
    for (const operation of pending) {
      const result = parseCloudMlJobResult(operation.result);
      const jobId = result.job?.jobId ?? operation.remoteJobId;
      if (!jobId) {
        continue;
      }
      let cost: CloudMlJobCost | null = null;
      try {
        const answer = await this.frameleafCloudMlRepository.getJobView(resolution.gateway, jobId, null);
        cost = answer.notModified ? null : cloudMlJobCostOf(answer.data);
      } catch (error) {
        this.logger.warn(`The cost of Frameleaf Cloud job ${jobId} was not read: ${errorMessage(error)}`);
      }
      const next: CloudMlJobResult = { ...result, cost, costReads: result.costReads + 1 };
      await this.mediaOperationRepository.setFinishedResult(operation.id, next as unknown as Record<string, unknown>);
      if (cost && result.job) {
        await this.settleAccounting({ result: next });
      }
    }
  }

  /* ------------------------------------------------------------------ */
  /* Inputs                                                              */
  /* ------------------------------------------------------------------ */

  /**
   * Prepare the input that is uploaded, and the preview's before file that is kept here. Nothing that
   * leaves the server carries metadata: a video clip or copy keeps the first video stream only with no
   * container, stream or chapter tags; a still is re-encoded from its pixels (its ICC profile kept).
   */
  private async prepareInput(
    source: Source,
    options: {
      workDir: string;
      stage: 'preview' | 'full';
      workload: CloudMlJobWorkload;
      sourceType: AssetRestorationSourceType;
      sizes: { width: number; height: number };
      durationSeconds: number | null;
      region: AssetRestorationRegion;
      crop: boolean;
      upscale: number;
    },
  ): Promise<{
    input: CloudMlJobInput;
    beforePath: string | null;
    /** The prepared input's own pixel size (what an upscale declares). */
    size: { width: number; height: number };
    output: { width: number; height: number };
    durationSeconds: number | null;
  }> {
    const { stage, sourceType } = options;
    let prepared: { file: string; contentType: string; beforePath: string | null; width: number; height: number };
    let durationSeconds = options.durationSeconds;
    if (sourceType === AssetRestorationSourceType.Video && stage === 'preview') {
      const clip = await this.prepareVideoClip(source, options);
      prepared = clip;
      durationSeconds = clip.durationSeconds;
    } else if (sourceType === AssetRestorationSourceType.Video) {
      prepared = { ...(await this.prepareFullVideo(source, options.workDir)), beforePath: null, ...options.sizes };
    } else if (stage === 'preview') {
      prepared = await this.preparePhotoCrop(source, options);
    } else {
      prepared = { ...(await this.prepareFullPhoto(source, options.workDir)), beforePath: null, ...options.sizes };
    }

    if (!CLOUD_ML_JOB_INPUT_TYPES[options.workload].includes(prepared.contentType)) {
      throw new CloudMlJobFailure(
        'cloud_ml_prepare_failed',
        `Frameleaf Cloud does not take ${prepared.contentType} for this work`,
        false,
      );
    }
    const { sha256, sizeInBytes } = await this.cryptoRepository.hashFileDigests(prepared.file);
    return {
      input: {
        inputId: 'v1',
        contentType: prepared.contentType,
        bytes: sizeInBytes,
        sha256: sha256.toString('hex'),
        path: prepared.file,
      },
      beforePath: prepared.beforePath,
      size: { width: prepared.width, height: prepared.height },
      output: cappedOutputSize(prepared.width, prepared.height, options.upscale),
      durationSeconds,
    };
  }

  /**
   * A preview clip of a video: a few seconds from where the owner chose (the preview area cropped for a
   * restoration). The before clip keeps its audio for the comparison and stays on this server; what is
   * uploaded is the same clip without audio, both without metadata.
   */
  private async prepareVideoClip(
    source: Source,
    options: {
      workDir: string;
      sizes: { width: number; height: number };
      durationSeconds: number | null;
      region: AssetRestorationRegion;
      crop: boolean;
    },
  ) {
    const { workDir, sizes, region } = options;
    const duration = options.durationSeconds ?? 0;
    const clip = duration > 0 ? Math.min(CLOUD_ML_JOB_PREVIEW_SECONDS, duration) : CLOUD_ML_JOB_PREVIEW_SECONDS;
    const latest = Math.max(0, duration - clip);
    const start = Math.max(0, Math.min(region.startSeconds ?? latest / 2, latest));
    const rect = previewRegionPixels(region, sizes.width, sizes.height);
    const crop =
      options.crop && !isFullRegion(region)
        ? ['-vf', `crop=${even(rect.width)}:${even(rect.height)}:${rect.left}:${rect.top}`]
        : // the whole frame: an odd side cannot be encoded (FL-1725)
          ['-vf', EVEN_SIDES_FILTER];
    const beforePath = path.join(workDir, 'before.mp4');
    await this.mediaRepository.transcode(source.originalPath, beforePath, {
      inputOptions: ['-ss', start.toFixed(3), '-t', clip.toFixed(3)],
      // FL-1725: constant-rate at the source's average, so the clip that is uploaded has one frame rate
      outputOptions: [...previewClipOutputOptions(crop), ...constantRateOptions(await this.averageRate(source))],
      twoPass: false,
      progress: { frameCount: 0, percentInterval: 5 },
    });
    const file = path.join(workDir, 'input.mp4');
    await this.mediaRepository.transcode(beforePath, file, {
      inputOptions: [],
      outputOptions: uploadClipOutputOptions(),
      twoPass: false,
      progress: { frameCount: 0, percentInterval: 5 },
    });
    await this.requireSilentUpload(file);
    const probe = await this.mediaRepository.probe(file);
    const stream = probe.videoStreams[0];
    if (!stream) {
      throw new CloudMlJobFailure('cloud_ml_prepare_failed', 'The preview clip has no video stream', false);
    }
    return {
      file,
      contentType: 'video/mp4',
      beforePath,
      width: stream.width,
      height: stream.height,
      durationSeconds: probe.format.duration || clip,
    };
  }

  /**
   * The whole video, copied without metadata: the first video stream only, stream-copied into a
   * container Frameleaf Cloud takes when its codec allows it, otherwise re-encoded at high quality.
   */
  private async prepareFullVideo(source: Source, workDir: string): Promise<{ file: string; contentType: string }> {
    const probe = await this.mediaRepository.probe(source.originalPath);
    const codec = probe.videoStreams[0]?.codecName ?? null;
    const extension = path.extname(source.originalFileName).toLowerCase();
    const copyable: Record<string, { container: string; contentType: string; codecs: string[] }> = {
      '.mov': { container: 'mov', contentType: 'video/quicktime', codecs: ['h264', 'hevc', 'prores', 'mjpeg'] },
      '.webm': { container: 'webm', contentType: 'video/webm', codecs: ['vp8', 'vp9', 'av1'] },
    };
    const plan = copyable[extension] ?? { container: 'mp4', contentType: 'video/mp4', codecs: ['h264', 'hevc', 'av1'] };
    const stream = probe.videoStreams[0];
    // FL-1725: only a plain stream is copied. A rotation, packets the edit list hides or a variable frame
    // rate are settled by the re-encode: upright pixels, exactly the frames the video shows, one rate
    const facts = await this.plainFacts(source.originalPath);
    let copy = !!codec && plan.codecs.includes(codec) && facts.plain;
    // a stream copy keeps the stream's SEI messages, where cameras put their own data (serial numbers,
    // GPS, settings). Every SEI message is dropped (H.264 type 6, HEVC prefix and suffix types 39 and 40),
    // HDR mastering metadata carried there included; the colour description in the stream header stays
    const sei: Record<string, string> = {
      h264: 'filter_units=remove_types=6',
      hevc: 'filter_units=remove_types=39|40',
    };
    const rate = stream?.frameRateRational;
    const write = async () => {
      const container = copy ? plan.container : 'mp4';
      const file = path.join(workDir, `input.${container}`);
      await this.mediaRepository.transcode(source.originalPath, file, {
        inputOptions: [],
        outputOptions: fullVideoUploadOutputOptions({
          copy,
          bsf: copy && codec ? sei[codec] : undefined,
          webm: container === 'webm',
          constantRate: rate ? `${rate.num}/${rate.den}` : null,
          renumber: facts.unordered,
        }),
        twoPass: false,
        progress: { frameCount: 0, percentInterval: 5 },
      });
      return file;
    };
    let file = await write();
    if (copy && !(await this.plainFacts(file)).plain) {
      // the copy itself is what is uploaded: a container can hide packets its source did not (a transport
      // stream cut inside a group of pictures). It is made again by re-encoding, never sent as it is
      await this.storageRepository.unlink(file).catch(() => {});
      copy = false;
      file = await write();
    }
    await this.requireSilentUpload(file);
    return { file, contentType: copy ? plan.contentType : 'video/mp4' };
  }

  /** The source's average frame rate as a fraction (`30000/1001`), or null when the probe has none. */
  private async averageRate(source: Source): Promise<string | null> {
    const rate = (await this.mediaRepository.probe(source.originalPath)).videoStreams[0]?.frameRateRational;
    return rate ? `${rate.num}/${rate.den}` : null;
  }

  /** Whether this file's first video stream can be uploaded packet for packet (`isPlainVideoStream`), and whether its times are only decode order. */
  private async plainFacts(file: string): Promise<{ plain: boolean; unordered: boolean }> {
    const stream = (await this.mediaRepository.probe(file)).videoStreams[0];
    if (!stream) {
      return { plain: false, unordered: false };
    }
    const packets = await this.mediaRepository.countPackets(file, stream.index);
    return { plain: isPlainVideoStream(stream, packets), unordered: !!packets.unordered };
  }

  /**
   * FC-47, FC-48: the clip a restoration or Smooth motion request describes, measured from the file that
   * is uploaded (its packets counted), and refused here by name when Frameleaf Cloud does not take it.
   */
  private async describeClip(workload: 'restoration' | 'interpolation', input: CloudMlJobInput, factor: number | null) {
    const probe = await this.mediaRepository.probe(input.path, { countFrames: true });
    const stream = probe.videoStreams[0];
    // what is uploaded is a plain stream: the cloud's worker would otherwise turn the picture against its
    // declared size, decode fewer frames than were counted, or find the wrong frames, after the job is admitted
    if (stream && !isPlainVideoStream(stream, await this.mediaRepository.countPackets(input.path, stream.index))) {
      throw new CloudMlJobFailure(
        'cloud_ml_prepare_failed',
        'The copy prepared for Frameleaf Cloud is still not a plain stream (a rotation, hidden frames, an uneven frame rate, keyframes far apart or an odd size), so nothing was sent',
        false,
      );
    }
    const clip = cloudVideoClip(input.inputId, stream, workload === 'interpolation' ? (factor ?? 2) : null);
    if (!clip) {
      throw new CloudMlJobFailure(
        'cloud_ml_prepare_failed',
        'The copy prepared for Frameleaf Cloud has no readable frame rate or frame count, so it cannot be estimated',
        false,
      );
    }
    const refusal = cloudVideoClipRefusal(workload, clip, factor);
    if (refusal) {
      throw new CloudMlJobFailure('cloud_ml_prepare_failed', refusal, false);
    }
    return clip;
  }

  /**
   * FC-47 (owner decision 2026-09-27): audio is never sent to Frameleaf Cloud, and its worker refuses a
   * clip that still carries an audio stream. What is uploaded is probed first, and refused here when
   * ffprobe finds any audio stream in it; the audio stays on this server and is put back afterwards.
   */
  private async requireSilentUpload(file: string) {
    const probe = await this.mediaRepository.probe(file);
    if (probe.audioStreams.length > 0) {
      throw new CloudMlJobFailure(
        'cloud_ml_input_has_audio',
        'The copy prepared for Frameleaf Cloud still carries audio, so nothing was sent. Audio never leaves this server.',
        false,
      );
    }
  }

  /**
   * A preview crop of a photo, encoded from its decoded pixels, so it carries no EXIF, XMP, IPTC or
   * GPS. It is both the before side of the comparison and what is uploaded.
   */
  private async preparePhotoCrop(source: Source, options: { workDir: string; region: AssetRestorationRegion }) {
    const { image } = await this.getConfig();
    const decoded = await this.decodeSource(source, image);
    const rect = previewRegionPixels(options.region, decoded.info.width, decoded.info.height);
    const cropped = isFullRegion(options.region)
      ? decoded
      : {
          ...(await this.mediaRepository.renderDevelopGeometry(decoded.data, decoded.info, {
            rotation: 0,
            flipHorizontal: false,
            flipVertical: false,
            oriented: { width: decoded.info.width, height: decoded.info.height },
            straighten: 0,
            extract: rect,
            output: { width: rect.width, height: rect.height },
          })),
          colorspace: decoded.colorspace,
        };
    const file = path.join(options.workDir, 'before.jpg');
    await this.mediaRepository.encodeDevelopOutput(
      cropped.data,
      cropped.info,
      {
        detail: { median: 0 },
        colorspace: decoded.colorspace,
        format: ImageFormat.Jpeg,
        quality: 95,
        size: RESTORATION_PREVIEW_EDGE,
      },
      file,
    );
    const meta = await this.mediaRepository.getImageMetadata(file);
    return { file, contentType: 'image/jpeg', beforePath: file, width: meta.width, height: meta.height };
  }

  /**
   * The whole photo: a web-native original re-encoded without EXIF, XMP, IPTC or GPS (its ICC profile
   * kept); RAW, HEIC or TIFF decoded once into a JPEG made from its pixels, which carries none either.
   */
  private async prepareFullPhoto(source: Source, workDir: string): Promise<{ file: string; contentType: string }> {
    if (mimeTypes.isWebSupportedImage(source.originalFileName)) {
      const format = strippedStillFormat(source.originalFileName);
      const file = path.join(workDir, format === 'jpeg' ? 'input.jpg' : 'input.png');
      await this.mediaRepository.writeStrippedStill(source.originalPath, file, format);
      return { file, contentType: format === 'jpeg' ? 'image/jpeg' : 'image/png' };
    }
    const { image } = await this.getConfig();
    const decoded = await this.decodeSource(source, image);
    const file = path.join(workDir, 'input.jpg');
    await this.mediaRepository.encodeDevelopOutput(
      decoded.data,
      decoded.info,
      { detail: { median: 0 }, colorspace: decoded.colorspace, format: ImageFormat.Jpeg, quality: 100 },
      file,
    );
    return { file, contentType: 'image/jpeg' };
  }

  /** The prepared inputs must still be what was estimated: the original unchanged, the copy's size the same. */
  private async checkInputs(run: JobRun) {
    // Studio captions upload the audio extracted at the estimate; the size check below covers it
    if (!run.snapshot.studio) {
      const source = await this.assetJobRepository.getForGenerateThumbnailJob(run.snapshot.assetId);
      if (!source) {
        throw new CloudMlJobFailure(
          'cloud_ml_source_missing',
          'The original is no longer available; nothing was sent',
          false,
        );
      }
      if (Buffer.from(source.checksum).toString('hex') !== run.snapshot.sourceChecksumHex) {
        throw new CloudMlJobFailure(
          'cloud_ml_source_changed',
          'The original changed since the estimate; nothing was sent. Estimate it again.',
          false,
        );
      }
    }
    for (const input of run.snapshot.inputs) {
      const stat = await this.storageRepository.stat(input.path).catch(() => null);
      if (stat?.size !== input.bytes) {
        throw new CloudMlJobFailure(
          'cloud_ml_input_missing',
          'The prepared copy of this file is gone or changed; nothing was sent. Estimate it again.',
          false,
        );
      }
      if (run.snapshot.sourceType === 'video') {
        // checked again before anything is sent: a copy prepared by an older version is never uploaded with audio
        await this.requireSilentUpload(input.path);
      }
    }
  }

  private toCloudInput(input: CloudMlJobInput) {
    return { inputId: input.inputId, contentType: input.contentType, bytes: input.bytes, sha256: input.sha256 };
  }

  private requestOf(
    workload: CloudMlJobWorkload,
    settings: {
      mode: AssetRestorationMode;
      upscale: number;
      factor: number | null;
      outputMax?: { width: number; height: number };
    },
    size?: { width: number; height: number },
    clip?: CloudVideoClip | null,
  ): Record<string, unknown> {
    switch (workload) {
      case 'interpolation':
      case 'restoration': {
        if (!clip) {
          // an estimate without the clip is refused by the cloud (a video is not priced blind)
          throw new BadRequestException('The copy prepared for Frameleaf Cloud was not measured; estimate it again');
        }
        return cloudVideoRequest(workload, clip, {
          creative: settings.mode === AssetRestorationMode.Creative,
          upscale: settings.upscale,
          factor: settings.factor,
          outputMax: settings.outputMax,
        });
      }
      case 'upscale': {
        // FC-46: the declared size prices the photo at the factor it really gets, and binds it
        return size
          ? { scale: settings.upscale, items: [{ inputId: 'v1', width: size.width, height: size.height }] }
          : { scale: settings.upscale };
      }
      case 'transcription': {
        throw new BadRequestException('Estimate captions from their Studio clip');
      }
      case 'generative-edit': {
        throw new BadRequestException('Estimate generative edits from the photo editor');
      }
      case 'animate':
      case 'restyle': {
        throw new BadRequestException('Estimate Animate and Restyle with their create settings');
      }
    }
  }

  private extensionOf(contentType: string): string {
    switch (contentType) {
      case 'image/png': {
        return '.png';
      }
      case 'image/jpeg': {
        return '.jpg';
      }
      case 'image/webp': {
        return '.webp';
      }
      case 'video/quicktime': {
        return '.mov';
      }
      case 'video/webm': {
        return '.webm';
      }
      default: {
        return contentType.startsWith('video/') ? '.mp4' : '.bin';
      }
    }
  }

  private async decodeSource(source: Source, image: SystemConfig['image']) {
    const isRaw = mimeTypes.isRaw(source.originalFileName);
    const extracted = isRaw && image.extractEmbedded ? await this.mediaRepository.extract(source.originalPath) : null;
    const colorspace = this.isSRGB(source.exifInfo) ? Colorspace.Srgb : image.colorspace;
    const input = extracted ? extracted.buffer : source.originalPath;
    const orientation = extracted && source.exifInfo.orientation ? Number(source.exifInfo.orientation) : undefined;
    const { data, info } = await this.mediaRepository.decodeImage(input, {
      colorspace,
      processInvalidImages: false,
      orientation,
    });
    return { data, info: info as RawImageInfo, colorspace };
  }

  private isSRGB(exifInfo: {
    colorspace?: string | null;
    profileDescription?: string | null;
    bitsPerSample?: number | null;
  }) {
    const { colorspace, profileDescription, bitsPerSample } = exifInfo;
    if (colorspace || profileDescription) {
      return [colorspace, profileDescription].some((value) => value?.toLowerCase().includes('srgb'));
    }
    if (bitsPerSample) {
      return bitsPerSample === 8;
    }
    return true;
  }

  /* ------------------------------------------------------------------ */
  /* Checks                                                              */
  /* ------------------------------------------------------------------ */

  private async requireSource(assetId: string): Promise<Source> {
    // no visibility filter: the owner may send a Locked photo they unlocked (access was checked)
    const source = await this.assetJobRepository.getForGenerateThumbnailJob(assetId);
    if (!source) {
      throw new NotFoundException('Asset not found');
    }
    if (source.type !== AssetType.Image && source.type !== AssetType.Video) {
      throw new BadRequestException('Only photos and videos can be sent to Frameleaf Cloud');
    }
    // FL-721 (spec §8): a job's prepared inputs and results are kept on disk beside the thumbnails, up
    // to a day for a whole video, so an encrypted Locked item is refused before anything is prepared,
    // as Cloud ML batches refuse it; restoring it on this server keeps its work in the Locked folder
    if (await isLockedPath(source.originalPath)) {
      throw new BadRequestException(
        'Frameleaf Cloud can’t work on an encrypted Locked item; restore it on this server instead',
      );
    }
    return source;
  }

  private sourceSize(source: Source): { width: number; height: number } {
    let width = Number(source.exifInfo?.exifImageWidth ?? 0);
    let height = Number(source.exifInfo?.exifImageHeight ?? 0);
    if (['5', '6', '7', '8'].includes(source.exifInfo?.orientation ?? '')) {
      [width, height] = [height, width];
    }
    if (!(width > 0 && height > 0)) {
      throw new BadRequestException('The dimensions of this file are not known yet; run metadata extraction first');
    }
    return { width, height };
  }

  private durationOf(source: Source): number {
    const seconds = storedDurationSeconds(source.format?.duration);
    if (seconds === null) {
      throw new BadRequestException('The length of this video is not known yet; run metadata extraction first');
    }
    return seconds;
  }

  /** The reviewed preview a full render inherits from: the owner's, on Frameleaf Cloud, ready for review. */
  private async requireReviewedPreview(auth: AuthDto, dto: CloudMlJobEstimateRequestDto): Promise<AssetRestoration> {
    if (!dto.restorationId) {
      throw new BadRequestException('Name the reviewed preview to render in full');
    }
    const row = await this.restorationRepository.getForOwner(dto.restorationId, dto.assetId, auth.user.id);
    if (!row) {
      throw new NotFoundException('Restoration not found');
    }
    if (row.status !== AssetRestorationStatus.PreviewReady) {
      throw new BadRequestException('Only a preview that is ready for review can be rendered in full');
    }
    if (row.destinationKind !== MlDestinationKind.FrameleafCloud || row.destinationId !== dto.destinationId) {
      throw new BadRequestException('This preview did not run on Frameleaf Cloud; render it where it ran');
    }
    return row;
  }

  /** The model and revision the reviewed preview ran, from its provenance. */
  private previewModel(row: AssetRestoration): { sku: string; rev: string } | null {
    const provenance = (row.provenance ?? {}) as Record<string, unknown>;
    const preview = provenance.preview as Record<string, unknown> | undefined;
    const sku = typeof preview?.modelSku === 'string' ? preview.modelSku : null;
    const rev = typeof preview?.modelRev === 'string' ? preview.modelRev : null;
    return sku && rev ? { sku, rev } : null;
  }

  private appWorkloadOf(workload: CloudMlJobWorkload, mode: AssetRestorationMode): MlWorkload {
    switch (workload) {
      case 'interpolation': {
        return MlWorkload.Interpolation;
      }
      case 'upscale': {
        return MlWorkload.Upscale;
      }
      case 'restoration': {
        return mode === AssetRestorationMode.Creative ? MlWorkload.RestorationCreative : MlWorkload.RestorationFaithful;
      }
      case 'transcription': {
        return MlWorkload.StudioAi;
      }
      case 'generative-edit':
      case 'animate':
      case 'restyle': {
        return MlWorkload.RestorationCreative;
      }
    }
  }

  private modeLabel(mode: string): string {
    return mode === AssetRestorationMode.Creative ? 'Creative' : 'Faithful';
  }

  /**
   * The Frameleaf Cloud destination, admitted for this work now: processing on and the work allowed
   * there (never a silent move to the cloud), consent recorded, entitlement, budget and health.
   */
  private async requireCloudDestination(
    destinationId: string,
    workload: MlWorkload,
    /** Set for Studio captions, whose model was chosen on the slider or from the catalogue default. */
    captionsModel?: { sku: string },
    /** FL-906: a generative edit, admitted under the creative restoration workload. */
    generative = false,
  ): Promise<MlDestinationRow> {
    const destination = await this.allowedCloudDestination(destinationId, workload);
    try {
      await this.admit(
        { destinationId, appWorkload: workload, studio: !!captionsModel, model: captionsModel, generative },
        null,
        null,
      );
    } catch (error) {
      throw this.clientError(error);
    }
    return destination;
  }

  /** The Frameleaf Cloud destination, when this server's own settings allow the work there; asks nothing remote. */
  private async allowedCloudDestination(destinationId: string, workload: MlWorkload): Promise<MlDestinationRow> {
    const destination = await this.mlDestinationRepository.getById(destinationId);
    if (destination?.kind !== MlDestinationKind.FrameleafCloud) {
      throw setUpRefusal('Choose the Frameleaf Cloud destination for this work', MlAdmissionRefusal.DestinationMissing);
    }
    const settings = await this.cloudMlSettings();
    if (!settings.enabled) {
      throw setUpRefusal('Frameleaf Cloud processing is turned off', MlAdmissionRefusal.DestinationDisabled);
    }
    if (!cloudRouteAllows(settings, workload)) {
      throw setUpRefusal(
        'Where each job runs keeps this work on this server; nothing is sent to Frameleaf Cloud',
        MlAdmissionRefusal.WorkloadNotRouted,
      );
    }
    await assertLocallyAllowed(this.mlDestinationRepository, destination, workload);
    return destination;
  }

  /**
   * FL-201: before a created job's inputs leave this server, admission runs again. Only a refusal that
   * means the files may no longer be sent (`STOPS_CREATED_CLOUD_JOB`: consent missing or older than the
   * version the cloud now requires, destination gone or off, work no longer allowed, entitlement lost)
   * cancels the cloud job, releasing its hold, and fails this one with that refusal; nothing more is sent.
   * Wallet, daily cap and model refusals do not stop a job the cloud already accepted and holds funds for,
   * and a cloud that does not answer leaves the job for its retry.
   */
  private async readmit(run: JobRun, client: FrameleafCloudJobClient) {
    try {
      await this.admit(run.snapshot, null, run.operation.id, true);
    } catch (error) {
      const refusal = admissionRefusalOf(error);
      if (refusal && STOPS_CREATED_CLOUD_JOB.has(refusal)) {
        try {
          await this.sendCancel(run, client);
        } catch (cancelError) {
          // the refusal is what the job reports; the cancel is tried again when the job is cleaned up
          this.logger.warn(
            `Could not cancel Frameleaf Cloud job for ${run.operation.id}: ${errorMessage(cancelError)}`,
          );
        }
        throw error;
      }
      if (failureOf(error)?.retry) {
        throw error;
      }
      if (!refusal || consentUnconfirmedOf(error)) {
        // An incomplete admission check cannot authorize another upload.
        throw new CloudMlJobFailure(
          'cloud_ml_consent_unconfirmed',
          `The consent in force could not be confirmed (${errorMessage(error)}); nothing was sent, it is tried again`,
          true,
        );
      }
      // any other refusal (wallet, cap, model), checked after consent, is for new work only: this job goes on
    }
  }

  private async admit(
    target: Pick<CloudMlJobSnapshot, 'destinationId' | 'appWorkload'> & {
      studio?: unknown;
      model?: { sku: string };
      generative?: unknown;
      create?: unknown;
    },
    holdUsd: number | null,
    jobId: string | null,
    createdCloudJob = false,
  ) {
    await selectMlDestination(
      {
        mlDestinationRepository: this.mlDestinationRepository,
        machineLearningRepository: this.machineLearningRepository,
        cloudMlSettings: () => this.cloudMlSettings(),
      },
      {
        workload: target.appWorkload,
        destinationId: target.destinationId,
        jobId,
        jobName: MediaOperationKind.CloudMlJob,
        holdUsd,
        createdCloudJob,
        ...(target.studio ? { studioFeature: 'captions' as const, modelSku: target.model?.sku } : {}),
        // FL-1080: Create runs under the creative restoration workload's allow-list, route and consent too
        ...(target.generative || target.create ? { generative: true } : {}),
      },
    );
  }

  /**
   * The model on the slider: the one the owner chose, else the one an administrator chose for this
   * kind of work, else the one the catalogue recommends. It must be offered now for exactly this
   * group; otherwise the owner goes back to the slider (`model-mismatch`).
   */
  private async chooseModel(
    gateway: CloudMlGateway,
    workload: CloudMlJobWorkload,
    mode: AssetRestorationMode,
    requested: string | undefined,
  ): Promise<{ model: CloudCatalogEntry; offered: CloudCatalogEntry[] }> {
    let catalog: Awaited<ReturnType<FrameleafCloudMlRepository['getCatalog']>>;
    try {
      catalog = ['generative-edit', 'animate', 'restyle'].includes(workload)
        ? await this.frameleafCloudMlRepository.getCatalog(gateway, [workload])
        : await this.frameleafCloudMlRepository.getCatalog(gateway);
    } catch (error) {
      throw this.clientError(error);
    }
    const group =
      workload === 'restoration'
        ? catalogGroupKey('restoration', mode === AssetRestorationMode.Creative ? 'creative' : 'faithful')
        : catalogGroupKey(workload, null);
    const offered = offeredCatalogModels(catalog).filter(
      (entry) => catalogGroupKey(entry.workload, entry.mode) === group,
    );
    const chosen = requested ?? (await this.mlDestinationRepository.getCloudModelChoice(group));
    const model = chosen ? offered.find((entry) => entry.sku === chosen) : offered.find((entry) => entry.default);
    if (!model) {
      throw this.modelMismatch(
        chosen
          ? 'This model is not offered for this work any more; choose another on the slider'
          : 'Frameleaf Cloud recommends no model for this work here; choose one on the slider',
      );
    }
    return { model, offered };
  }

  /**
   * FL-961: the model of a photo operation, named directly because it is not in the catalogue. Its
   * revision and rate come from the sealed estimate; a full render stays on the revision its preview ran.
   */
  private photoOperationModel(
    operation: 'repair' | 'colourise',
    preview: AssetRestoration | null,
  ): { model: CloudCatalogEntry; offered: CloudCatalogEntry[] } {
    const sku = CLOUD_PHOTO_OPERATION_SKUS[operation];
    const reviewed = preview ? this.previewModel(preview) : null;
    if (preview && reviewed?.sku !== sku) {
      throw this.modelMismatch('The model changed since the preview; request a new preview');
    }
    const model = {
      sku,
      rev: reviewed?.rev ?? '',
      label: photoOperationLabel(operation),
      rank: 1,
      computeSku: '',
      display: { gpu: 'Frameleaf Cloud' },
      rate: { perSecondUsd: 0, startFeeUsd: 0 },
    } as unknown as CloudCatalogEntry;
    return { model, offered: [model] };
  }

  /** FL-961: Cloud has no approved price or pinned model for this yet. Nothing is queued or charged. */
  private photoOperationUnavailable() {
    return new ConflictException({
      message: CLOUD_PHOTO_UNAVAILABLE,
      error: 'Conflict',
      statusCode: HttpStatus.CONFLICT,
      code: 'photo-operation-unavailable',
    });
  }

  /**
   * FL-955: what a batch would cost on Frameleaf Cloud, each photo estimated on its own. The first
   * refusal ends it, so while Cloud has no price this asks once and shows no cost.
   */
  async quotePhotoBatch(
    auth: AuthDto,
    operation: 'repair' | 'colourise',
    assetIds: string[],
    destinationId: string,
    now = new Date(),
    allowHandTinted = false,
  ): Promise<{ p50Usd: number; p90Usd: number; consentVersion: string; consentSummary: string } | { refusal: string }> {
    if (assetIds.length > CLOUD_PHOTO_BATCH_MAX_ASSETS) {
      return { refusal: `Frameleaf Cloud takes up to ${CLOUD_PHOTO_BATCH_MAX_ASSETS} photos at a time` };
    }
    let p50Usd = 0;
    let p90Usd = 0;
    let consent: { version: string; summary: string } | null = null;
    for (const assetId of assetIds) {
      try {
        const quote = await this.estimate(
          auth,
          {
            assetId,
            destinationId,
            purpose: 'restoration',
            stage: 'full',
            operation: operation as never,
            ...(operation === 'colourise' && allowHandTinted && { allowHandTinted: true }),
          },
          now,
        );
        if (quote.refusal) {
          return { refusal: quote.refusal.message };
        }
        p50Usd += quote.p50Usd;
        p90Usd += quote.p90Usd;
        consent = quote.consent;
      } catch (error) {
        if (error instanceof HttpException && error.getStatus() < 500) {
          return { refusal: error.message };
        }
        throw error;
      }
    }
    return consent
      ? { p50Usd, p90Usd, consentVersion: consent.version, consentSummary: consent.summary }
      : { refusal: CLOUD_PHOTO_UNAVAILABLE };
  }

  /**
   * FL-955: run a confirmed batch on Frameleaf Cloud, one estimated and confirmed job per photo. It stops
   * before going over what the person approved. A repeated confirmation skips what is already queued.
   */
  async startPhotoBatch(
    auth: AuthDto,
    batch: {
      batchId: string;
      operation: 'repair' | 'colourise';
      assetIds: string[];
      destinationId: string;
      maxCostUsd: number;
      consentVersion: string;
      allowHandTinted?: boolean;
    },
    now = new Date(),
  ): Promise<number> {
    let approved = 0;
    let queued = 0;
    for (const assetId of batch.assetIds) {
      if (await this.restorationRepository.hasBatchItem(batch.batchId, assetId)) {
        continue;
      }
      try {
        const quote = await this.estimate(
          auth,
          {
            assetId,
            destinationId: batch.destinationId,
            purpose: 'restoration',
            stage: 'full',
            operation: batch.operation as never,
            ...(batch.operation === 'colourise' && batch.allowHandTinted && { allowHandTinted: true }),
          },
          now,
          { batchId: batch.batchId },
        );
        if (quote.consent.version !== batch.consentVersion) {
          throw new ConflictException('The Frameleaf Cloud terms changed since the estimate; estimate again');
        }
        if (quote.refusal || !quote.permission.canConfirm) {
          throw new BadRequestException(quote.refusal?.message ?? 'You cannot start Frameleaf Cloud jobs');
        }
        if (approved + quote.p90Usd > batch.maxCostUsd) {
          throw new ConflictException('This batch now costs more than the estimate you approved; estimate again');
        }
        await this.create(
          auth,
          { estimateId: quote.estimateId, consentVersion: quote.consent.version, acknowledgeDataLeaves: true },
          now,
        );
        approved += quote.p90Usd;
        queued++;
      } catch (error) {
        if (
          error instanceof ConflictException &&
          (error.getResponse() as { code?: string }).code === BATCH_ITEM_QUEUED
        ) {
          continue;
        }
        if (queued === 0) {
          throw error;
        }
        // what was queued stays queued and is reported; nothing further is sent or charged
        this.logger.warn(`Frameleaf Cloud batch ${batch.batchId} stopped after ${queued}: ${errorMessage(error)}`);
        break;
      }
    }
    return queued;
  }

  /** A catalogue model as the slider shows it: name, GPU class and price, never a model identity. */
  private modelOf(model: CloudCatalogEntry) {
    return {
      sku: model.sku,
      rev: model.rev,
      label: model.label,
      gpu: model.display.gpu,
      rank: model.rank,
      perSecondUsd: model.rate.perSecondUsd,
      startFeeUsd: model.rate.startFeeUsd,
    };
  }

  private modelMismatch(message: string) {
    return new ConflictException({
      message,
      error: 'Conflict',
      statusCode: HttpStatus.CONFLICT,
      code: 'model-mismatch',
    });
  }

  /** Why the AI Wallet cannot hold the job now, or null. Nothing is sent, and no lighter model is tried. */
  private walletRefusal(
    wallet: { dailyCapUsd: number | null; spentTodayUsd: number; topUpUrl?: string | null },
    availableUsd: number,
    holdUsd: number,
  ): { code: string; message: string; topUpUrl: string | null } | null {
    // FL-544: the refusal carries the page that fixes it, so a gate shows one button instead of a sentence
    const topUpUrl = wallet.topUpUrl ?? null;
    if (availableUsd < holdUsd) {
      return { code: 'insufficient-credits', message: CLOUD_GATES.creditShort(holdUsd, availableUsd), topUpUrl };
    }
    if (wallet.dailyCapUsd !== null && wallet.spentTodayUsd + holdUsd > wallet.dailyCapUsd) {
      return { code: 'daily-cap', message: CLOUD_GATES.dailyCap(wallet.dailyCapUsd), topUpUrl };
    }
    return null;
  }

  /** A cloud or admission refusal as an answer the dialog can act on: 402 for money, 409 for the model. */
  private clientError(error: unknown): unknown {
    if (!(error instanceof FrameleafCloudError)) {
      return error;
    }
    switch (error.refusal) {
      case MlAdmissionRefusal.WalletInsufficient:
      case MlAdmissionRefusal.BudgetExceeded: {
        return new HttpException(
          {
            message: error.message,
            error: 'Payment Required',
            statusCode: HttpStatus.PAYMENT_REQUIRED,
            code: cloudErrorCode(error) ?? 'insufficient-credits',
          },
          HttpStatus.PAYMENT_REQUIRED,
        );
      }
      case MlAdmissionRefusal.ModelMismatch: {
        return this.modelMismatch(error.message);
      }
      default: {
        // FC-62: new jobs are paused in this region; the dialog shows Frameleaf Cloud's own words, and
        // (FL-2419) those of a job over the model's limits
        return (
          pausedException(error) ??
          setUpRefusal(error.message, error.envelope?.detail === 'limits' ? 'limits' : error.refusal)
        );
      }
    }
  }

  private async requireGateway(): Promise<CloudMlGateway> {
    const resolution = await resolveCloudGateway(this.gatewayDeps());
    if (resolution.state !== CloudConnectionState.Ready) {
      throw setUpRefusal(resolution.detail, resolution.state);
    }
    return resolution.gateway;
  }

  private async removeWorkDir(workDir: string) {
    await this.storageRepository.unlinkDir(workDir, { recursive: true, force: true }).catch(() => {});
  }

  /**
   * Remove a job's own files once it will not run again. A prepared whole-video copy is shared by
   * every estimate of that video, so it is left to `pruneEstimates`, which drops it once unused.
   */
  private async removeJobFiles(snapshot: Pick<CloudMlJobSnapshot, 'workDir'>) {
    await this.removeWorkDir(snapshot.workDir);
  }

  /**
   * The whole video, prepared for Frameleaf Cloud once and kept for every estimate of it (by the
   * original's checksum). Preparing a long video takes a while, so it runs in the background: until
   * the copy is ready, the estimate answers 409 `input-preparing` with `retryAfterSeconds`, and asking
   * again picks up the finished copy. One person prepares one video at a time (429 otherwise).
   */
  private async preparedWholeVideo(auth: AuthDto, source: Source): Promise<PreparedCopy> {
    const checksumHex = Buffer.from(source.checksum).toString('hex');
    const key = createHash('sha256').update(`${checksumHex}:${PREPARED_INPUT_VERSION}`).digest('hex').slice(0, 32);
    const dir = path.join(
      StorageCore.getNestedFolder(StorageFolder.Thumbnails, source.ownerId, source.id),
      `${PREPARED_INPUT_PREFIX}${key}`,
    );
    const ready = await this.readPreparedCopy(dir);
    if (ready) {
      return ready;
    }
    if (this.preparingFailed.has(dir)) {
      this.preparingFailed.delete(dir);
      throw new BadRequestException(
        'This video could not be prepared for Frameleaf Cloud. Nothing was sent; try again.',
      );
    }
    if (!this.preparing.has(dir)) {
      if (this.preparingBy.has(auth.user.id)) {
        throw new HttpException(
          {
            message: 'Another video is still being prepared for an estimate. Ask again once it is ready.',
            error: 'Too Many Requests',
            statusCode: HttpStatus.TOO_MANY_REQUESTS,
            code: 'estimate-busy',
          },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      this.startPreparing(auth.user.id, source, dir);
    }
    throw new ConflictException({
      message: 'The video is being prepared for its estimate. A long video takes a moment.',
      error: 'Conflict',
      statusCode: HttpStatus.CONFLICT,
      code: 'input-preparing',
      retryAfterSeconds: CLOUD_ML_JOB_PREPARING_RETRY_SECONDS,
    });
  }

  private startPreparing(userId: string, source: Source, dir: string) {
    this.preparingBy.set(userId, dir);
    const work = (async () => {
      await this.removeWorkDir(dir);
      this.storageRepository.mkdirSync(dir);
      await this.notePrepared(dir, source.ownerId);
      // FL-721 (spec §8.2): a sealed original is read from a plain copy
      const { file, contentType } = await withPlainCopy(
        source.originalPath,
        (originalPath) =>
          this.prepareFullVideo(originalPath === source.originalPath ? source : { ...source, originalPath }, dir),
        { viewerId: userId },
      );
      const { sha256, sizeInBytes } = await this.cryptoRepository.hashFileDigests(file);
      const copy: PreparedCopy = { file, contentType, bytes: sizeInBytes, sha256: sha256.toString('hex') };
      // written last: a copy without its record is never used
      await this.storageRepository.createOrOverwriteFile(
        path.join(dir, PREPARED_INPUT_RECORD),
        Buffer.from(JSON.stringify(copy)),
      );
    })()
      .catch(async (error) => {
        this.logger.warn(`Preparing ${source.id} for a Frameleaf Cloud estimate failed: ${errorMessage(error)}`);
        this.preparingFailed.set(dir, error instanceof CloudMlJobFailure ? error.code : 'cloud_ml_prepare_failed');
        await this.removeWorkDir(dir);
      })
      .finally(() => {
        this.preparing.delete(dir);
        if (this.preparingBy.get(userId) === dir) {
          this.preparingBy.delete(userId);
        }
      });
    this.preparing.set(dir, work);
  }

  /** A finished prepared copy, or null when there is none, it is incomplete, or its file changed size. */
  private async readPreparedCopy(dir: string): Promise<PreparedCopy | null> {
    try {
      const copy = await this.storageRepository.readJsonFile<PreparedCopy>(path.join(dir, PREPARED_INPUT_RECORD));
      if (
        typeof copy?.file !== 'string' ||
        path.dirname(copy.file) !== dir ||
        typeof copy.contentType !== 'string' ||
        !Number.isSafeInteger(copy.bytes) ||
        !/^[\da-f]{64}$/.test(copy.sha256)
      ) {
        return null;
      }
      const stat = await this.storageRepository.stat(copy.file);
      return stat.size === copy.bytes ? copy : null;
    } catch {
      return null;
    }
  }

  /** Record a prepared-copy folder, so `pruneEstimates` removes it once nothing uses it. */
  private async notePrepared(dir: string, ownerId: string) {
    await this.databaseRepository.withLock(DatabaseLock.FrameleafCloudMlJobEstimates, async () => {
      const store = (await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafCloudMlJobEstimates)) ?? {
        records: [],
      };
      const prepared = (store.prepared ?? []).filter((entry) => entry.dir !== dir);
      await this.systemMetadataRepository.set(SystemMetadataKey.FrameleafCloudMlJobEstimates, {
        ...store,
        prepared: [...prepared, { dir, ownerId, at: new Date().toISOString() }],
      });
    });
  }

  /** An estimate's input from a prepared whole-video copy: what `prepareInput` answers for a full video. */
  private fromPreparedCopy(
    copy: PreparedCopy,
    workload: CloudMlJobWorkload,
    sizes: { width: number; height: number },
    durationSeconds: number | null,
    upscale: number,
  ): Awaited<ReturnType<CloudMlJobService['prepareInput']>> {
    if (!CLOUD_ML_JOB_INPUT_TYPES[workload].includes(copy.contentType)) {
      throw new CloudMlJobFailure(
        'cloud_ml_prepare_failed',
        `Frameleaf Cloud does not take ${copy.contentType} for this work`,
        false,
      );
    }
    return {
      input: { inputId: 'v1', contentType: copy.contentType, bytes: copy.bytes, sha256: copy.sha256, path: copy.file },
      beforePath: null,
      size: sizes,
      output: cappedOutputSize(sizes.width, sizes.height, upscale),
      durationSeconds,
    };
  }

  /** The saved Frameleaf Cloud processing settings, read fresh: the kill switch is never stale. */
  private async cloudMlSettings(): Promise<CloudMlSettings> {
    const { frameleafCloud } = await this.getConfig();
    return frameleafCloud.cloudMl;
  }

  private getConfig() {
    return getConfig(
      { configRepo: this.configRepository, metadataRepo: this.systemMetadataRepository, logger: this.logger },
      { withCache: false },
    );
  }

  private gatewayDeps(): CloudMlGatewayDeps {
    return {
      configRepository: this.configRepository,
      databaseRepository: this.databaseRepository,
      systemMetadataRepository: this.systemMetadataRepository,
      instanceIdentityRepository: this.instanceIdentityRepository,
      frameleafCloudRepository: this.frameleafCloudRepository,
      eventRepository: this.eventRepository,
      logger: this.logger,
    };
  }
}
