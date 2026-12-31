import { BadRequestException, Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { DateTime } from 'luxon';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { availableParallelism, tmpdir } from 'node:os';
import path from 'node:path';
import type { ThumbnailOutput } from 'src/queue/sharp-operations.js';
import type { AssetEditRepository, VideoEditVersion } from 'src/repositories/asset-edit.repository.js';
import type { DesktopTranscodeResult } from 'src/repositories/desktop-transcode.repository.js';
import type { BoundingBox } from 'src/repositories/machine-learning.repository.js';
import type {
  AudioStreamInfo,
  DecodeToBufferOptions,
  GenerateThumbnailOptions,
  ImageDimensions,
  JobOf,
  TranscodeCommand,
  VideoFormat,
  VideoInfo,
  VideoInterfaces,
  VideoStreamInfo,
} from 'src/types.js';
import { FACE_THUMBNAIL_SIZE, FACE_UPRIGHT_PROBE_SIZE, FACE_UPRIGHT_PROBE_TIMEOUT_MS } from 'src/constants.js';
import { ImagePathOptions, StorageCore, ThumbnailPathEntity } from 'src/cores/storage.core.js';
import { AssetFile } from 'src/database.js';
import { OnEvent, OnJob } from 'src/decorators.js';
import { ConfigFFmpegDto, SystemConfig } from 'src/dtos/config.dto.js';
import {
  AssetEditAction,
  AssetEditActionItem,
  CropParameters,
  TextOverlayPosition,
  VideoAdjustModel,
} from 'src/dtos/editing.dto.js';
import {
  AssetFileType,
  AssetType,
  AssetVisibility,
  AudioCodec,
  ChecksumAlgorithm,
  ColorMatrix,
  Colorspace,
  DatabaseLock,
  DvProfile,
  FrameleafWorker,
  ImageFormat,
  JobName,
  JobStatus,
  LibraryThumbnailMode,
  MediaOperationDestination,
  MediaOperationKind,
  MediaOperationStatus,
  MlWorkload,
  PhysicalFileType,
  QueueName,
  RawExtractedFormat,
  StorageFolder,
  SystemMetadataKey,
  TranscodeHardwareAcceleration,
  TranscodePolicy,
  TranscodeTarget,
  VideoCodec,
  VideoContainer,
} from 'src/enum.js';
import {
  PHOTO_NOT_READY,
  advanceJobProgress,
  afterJobCommit,
  attemptOutputPath,
  deferJobAdoption,
  jobFailed,
  jobSignal,
  noteJobHandedToCare,
  publishJobDiagnostic,
  publishJobResult,
  queueExecution,
} from 'src/queue/context.js';
import { deferJobUntilDependency } from 'src/queue/dependency.js';
import { processingSetAsideOverride } from 'src/queue/processing-failure.js';
import { SharpOperationError } from 'src/queue/sharp-pool.js';
import { SharpResourceLimitError } from 'src/queue/sharp-protocol.js';
import { assertPublicationSource } from 'src/queue/transaction.js';
import { AssetJobRepository } from 'src/repositories/asset-job.repository.js';
import { lockFilePath } from 'src/repositories/physical-file.repository.js';
import { BaseService } from 'src/services/base.service.js';
import { PartnerPeopleService } from 'src/services/partner-people.service.js';
import { getAssetFile, getDimensions } from 'src/utils/asset.util.js';
import { DesignPreviewUnavailableError } from 'src/utils/design-preview.js';
import { JXL_VARIANT_FORMAT, encodeJxlVariant, jxlVariantPath } from 'src/utils/jxl-variant.js';
import { isHeavyWorkWindow } from 'src/utils/overnight.js';
import { serverTimeZone } from 'src/utils/server-time-zone.js';
import { desktopAssistancePolicySchema } from 'src/utils/desktop-assistance-policy.js';
import { desktopHardwareCommands } from 'src/utils/desktop-hardware-encode.js';
import {
  DESKTOP_TRANSCODE_FALLBACK_MS,
  DESKTOP_TRANSCODE_PRESENCE_KEY,
  type DesktopTranscodeCommand,
  type DesktopTranscodeExpectation,
  type DesktopTranscodePresence,
  type DesktopTranscodeSource,
  desktopTranscodeCommandAllowed,
  desktopTranscodeOutputProblem,
  desktopTranscodeRefusal,
  desktopTranscodeStagingFolder,
  hasDesktopForTranscode,
} from 'src/utils/desktop-transcode.js';
import { straightenScale } from 'src/utils/develop-recipe.js';
import { EditOperationRun, EditOperationTracker } from 'src/utils/edit-operation-tracker.js';
import { checkFaceVisibility, checkOcrVisibility } from 'src/utils/editor.js';
import { executionSignal, executionTimeout } from 'src/utils/execution-signal.js';
import { faceLooksSideways } from 'src/utils/face-quality.js';
import { isBusy } from 'src/utils/file-problem.js';
import { FONT_PARSE_LIMIT, fontFactsFromName } from 'src/utils/font-file.js';
import { FONT_SPECIMEN } from 'src/utils/font-specimen.js';
import { HDR_RENDITION_RENDERER_VERSION, imageRenditionIdentity } from 'src/utils/image-rendition.js';
import {
  type InlinePaletteResult,
  type InlineQualityResult,
  stashInlinePalette,
  stashInlineQuality,
} from 'src/utils/inline-media-cache.js';
import { isLockedKeyUnavailable, isLockedPath, isPlainCopyPath, withPlainCopy } from 'src/utils/locked-read.js';
import { DJI_SRT_HEAD_BYTES, getDjiSrtCandidates, parseDjiSrtColorMode } from 'src/utils/log-video-srt.js';
import {
  VENDORED_LUTS,
  buildLogLut,
  detectLogVideo,
  getLogLutFileName,
  getLogProfileLabel,
  getVendoredLutFileName,
  isHdrTransfer,
  readVendoredLut,
} from 'src/utils/log-video.js';
import {
  DAMAGED_CONTAINER,
  type DecodeQualification,
  DecodeSupport,
  assertDecodeQualified,
  isUndecodableError,
  qualifySourceDecode,
  selectDecodeAcceleration,
} from 'src/utils/media-decode.js';
import {
  EncoderPixelFormatPlan,
  applyFloatEncodePixelFormat,
  requiresFloatIntermediate,
  selectEncoderPixelFormat,
} from 'src/utils/media-encode.js';
import { TERMINAL_MEDIA_OPERATION_STATUSES } from 'src/utils/media-operation.js';
import {
  EditedMasterColorDecision,
  EditedMasterColorPolicy,
  MediaPolicyError,
  MediaPolicyViolation,
  applyEditedMasterAudioPolicy,
  applyEditedMasterPixelFormatPolicy,
  assertOriginalPreserved,
  assertRenderSourceIsOriginal,
  buildEditedMasterLineage,
  getEditedMasterColorArgs,
  getEditedMasterColorRange,
  getEditedMasterFfmpegConfig,
  getEditedMasterLineagePath,
  getEditedMasterTimingArgs,
  getSpeedTimescale,
  measuredVideoDuration,
  qualifyMetadataOnlyRotation,
  qualifyStreamCopyTrim,
  readableAudioTracks,
  resolveEditedMasterColorPolicy,
  serializeEditedMasterLineage,
  validateAudioMaster,
  validateFullClipMasterTiming,
  validateVideoMaster,
} from 'src/utils/media-policy.js';
import { BaseConfig, ThumbnailConfig, isSafeFilterPath } from 'src/utils/media.js';
import { mimeTypes } from 'src/utils/mime-types.js';
import { batched, clamp, isFacialRecognitionEnabled } from 'src/utils/misc.js';
import { homeMlDestinationId, selectMlDestination } from 'src/utils/ml-destination.js';
import { isOfficePreviewFile, withOfficePreview } from 'src/utils/office-preview.js';
import { withSoftwareFallback } from 'src/utils/playback-self-test.js';
import { rational, toDisplaySeconds } from 'src/utils/rational-time.js';
import { RawRenderError, type RawRenderFailure } from 'src/utils/raw-renderer.js';
import { openRenderArtifact } from 'src/utils/render-artifact.js';
import { getStudioHdrProxyCommand, planStudioHdrProxy } from 'src/utils/studio-hdr-proxy.js';
import { thumbnailsWaitForView } from 'src/utils/thumbnail-mode.js';
import { getOutputDimensions } from 'src/utils/transform.js';
import {
  STITCHED_PLAYBACK_MAX_HEIGHT,
  VideoStitchPlan,
  getStitchGraph,
  getStitchedSize,
  isStitchedVideoProjection,
  planVideoStitch,
  toStitchedStream,
} from 'src/utils/video-360.js';
import { videoDevelopFilters } from 'src/utils/video-develop.js';
import { videoProcessingPolicy } from 'src/utils/video-processing-policy.js';

// ============================================================================
// Constants, Types & Pure Predicates
// ============================================================================

/** FL-93: decimal places emitted in generated FFmpeg filter arguments. */
const FILTER_DECIMAL_PLACES = 4;

/** FL-1324: free bytes required on the thumbnails volume before resuming thumbnail jobs after ENOSPC. */
const THUMBNAIL_ROOM_TO_RESUME_BYTES = 1_000_000_000;

/** FL-1355: system metadata key recording the last libraw version booted by this server. */
export const RAW_DECODER_VERSION_KEY = 'raw-decoder-version' as SystemMetadataKey;

const DECODE_RAW_REASONS: ReadonlySet<RawRenderFailure> = new Set(['unsupported', 'damaged', 'decode_failed']);
const DRIVE_FULL_CODES = new Set(['ENOSPC', 'EDQUOT']);
const DRIVE_FULL_MESSAGE = /\b(ENOSPC|EDQUOT)\b|no space left on device|disk quota exceeded/i;

const STAGED_FILE_JOB_NAMES = new Set<JobName>([
  JobName.AssetGenerateThumbnails,
  JobName.AssetEditThumbnailGeneration,
  JobName.AssetVideoEditGeneration,
]);

const VIDEO_THUMBNAIL_FILE_TYPES = new Set<AssetFileType>([AssetFileType.Preview, AssetFileType.Thumbnail]);

const DEDUPLICATED_GENERATED_FILE_TYPES = new Set<AssetFileType>([
  AssetFileType.Thumbnail,
  AssetFileType.Preview,
  AssetFileType.FullSize,
  AssetFileType.HdrPreview,
  AssetFileType.HdrFullSize,
  AssetFileType.EncodedVideo,
]);

const DISPLAY_RASTER_EDIT_ACTIONS = new Set<AssetEditAction>([
  AssetEditAction.Crop,
  AssetEditAction.Rotate,
  AssetEditAction.Straighten,
  AssetEditAction.Stabilize,
]);

const SWAP_DIMENSION_ROTATION_ANGLES = new Set([90, 270]);

const CPU_VIDEO_EDIT_ACTIONS = new Set<AssetEditAction>([
  AssetEditAction.Crop,
  AssetEditAction.Rotate,
  AssetEditAction.Straighten,
  AssetEditAction.Mirror,
  AssetEditAction.Stabilize,
  AssetEditAction.AutoEnhance,
  AssetEditAction.Adjust,
  AssetEditAction.Filter,
  AssetEditAction.Effect,
  AssetEditAction.TextOverlay,
  AssetEditAction.Speed,
]);

const FORMAT_LONG_NAME_TO_CONTAINER: Readonly<Record<string, VideoContainer>> = {
  'QuickTime / MOV': VideoContainer.Mov,
  'Matroska / WebM': VideoContainer.Webm,
};

const ASSET_FILE_TO_PHYSICAL_TYPE: Readonly<Partial<Record<AssetFileType, PhysicalFileType>>> = {
  [AssetFileType.Thumbnail]: PhysicalFileType.Thumbnail,
  [AssetFileType.HdrPreview]: PhysicalFileType.HdrPreview,
  [AssetFileType.HdrFullSize]: PhysicalFileType.HdrFullSize,
  [AssetFileType.Preview]: PhysicalFileType.Preview,
  [AssetFileType.FullSize]: PhysicalFileType.FullSize,
  [AssetFileType.EncodedVideo]: PhysicalFileType.EncodedVideo,
};

/** FL-1324: returns true if an error or its cause chain indicates a full drive or exceeded disk quota. */
export const isDriveFullError = (error: unknown): boolean => {
  for (let current = error, depth = 0; current && depth < 5; current = (current as Error).cause, depth++) {
    const { code, message } = current as NodeJS.ErrnoException;
    if ((code && DRIVE_FULL_CODES.has(code)) || (typeof message === 'string' && DRIVE_FULL_MESSAGE.test(message))) {
      return true;
    }
  }
  return false;
};

interface UpsertFileOptions {
  assetId: string;
  type: AssetFileType;
  path: string;
  physicalFileId?: string | null;
  renditionIdentity?: string | null;
  isEdited: boolean;
  isProgressive: boolean;
  isTransparent: boolean;
}

type ExistingAssetFile = Omit<AssetFile, 'physicalFileId'> & {
  physicalFileId?: string | null;
  isProgressive: boolean;
  isTransparent: boolean;
};

type ThumbnailAsset = NonNullable<Awaited<ReturnType<AssetJobRepository['getForGenerateThumbnailJob']>>>;

type VideoThumbnailAsset = ThumbnailPathEntity & {
  originalPath: string;
  checksum: Buffer;
  videoStream: VideoStreamInfo;
  format: VideoFormat;
};

type SpeedInterval = {
  startMs: number;
  endMs: number;
  rate: number;
};

type VideoEditTimeline = {
  startMs: number;
  endMs: number;
  intervals: SpeedInterval[];
};

enum VideoEditAccelerationMode {
  Software = 'Software',
  HardwareNative = 'HardwareNative',
  HybridHardwareEncode = 'HybridHardwareEncode',
  SoftwareFallback = 'SoftwareFallback',
}

type VideoEditCommandPlan = {
  command: TranscodeCommand;
  config: ConfigFFmpegDto;
  hasCpuVideoFilters: boolean;
  mode: VideoEditAccelerationMode;
  fallbackReason?: string;
};

type EncodedAsset = { exifInfo: Pick<ThumbnailAsset['exifInfo'], 'imageEncoding'> };

/** Persisted video formats store `asset.duration` in milliseconds; probes and FFmpeg helpers use seconds. */
const fromStoredFormat = (format: VideoFormat | null) =>
  format && { ...format, duration: (format.duration ?? 0) / 1000 };

const isEditAction =
  <T extends AssetEditAction>(action: T) =>
  (edit: AssetEditActionItem): edit is Extract<AssetEditActionItem, { action: T }> =>
    edit.action === action;

const isHdrCopy = (file: { type: AssetFileType; isEdited: boolean }) =>
  !file.isEdited && (file.type === AssetFileType.HdrPreview || file.type === AssetFileType.HdrFullSize);

const isReconstructableHdr = ({ exifInfo: { imageEncoding } }: EncodedAsset) =>
  imageEncoding?.dynamicRange === 'hdr' && imageEncoding.reconstructionAvailable;

const hasGainMap = ({ exifInfo: { imageEncoding } }: EncodedAsset) =>
  !!imageEncoding && imageEncoding.gainMap !== 'none';

/** FL-2080: whether HDR copies are built in a follow-up job after ordinary thumbnails. */
const hdrCopiesFollow = (asset: EncodedAsset & { type: AssetType; originalFileName: string }) =>
  asset.type === AssetType.Image &&
  !asset.originalFileName.toLowerCase().endsWith('.gif') &&
  isReconstructableHdr(asset) &&
  hasGainMap(asset);

const assetFileSlotKey = (file: { type: AssetFileType; isEdited: boolean }) => `${file.type}:${file.isEdited}`;

// ============================================================================
// Media Service
// ============================================================================

@Injectable()
export class MediaService extends BaseService {
  videoInterfaces: VideoInterfaces = { dri: [], mali: false };
  /** FL-1324: timestamp when a thumbnail write last hit ENOSPC/EDQUOT, or null while space is available. */
  private thumbnailDriveFullSince: number | null = null;
  /** FL-537: cached process-level flag indicating whether hardware video encoding has failed. */
  private videoCardFailed?: boolean;
  private editTracker?: EditOperationTracker;

  private get editOperations() {
    return (this.editTracker ??= new EditOperationTracker(
      this.mediaOperationRepository,
      this.jobRepository,
      this.logger,
    ));
  }

  // --------------------------------------------------------------------------
  // Lifecycle, Migration & Queue Dispatch
  // --------------------------------------------------------------------------

  @OnEvent({ name: 'AppBootstrap', workers: [FrameleafWorker.Microservices] })
  async onBootstrap() {
    this.videoInterfaces = await this.storageCore.getVideoInterfaces();
    await this.retryRawAfterDecoderUpdate().catch((error) =>
      this.logger.warn(`Could not check for a RAW decoder update: ${error}`),
    );
  }

  /** FL-1355: re-queues RAW fallback assets when the server boots with a different libraw version. */
  private async retryRawAfterDecoderUpdate() {
    const version = (await this.serverInfoRepository.getBuildVersions()).libraw;
    if (!version) {
      return;
    }
    const last = (await this.systemMetadataRepository.get(RAW_DECODER_VERSION_KEY)) as { version?: string } | null;
    if (last?.version === version) {
      return;
    }
    if (last) {
      const ids = await this.assetJobRepository.getRawRungAssetIds();
      this.logger.log(`RAW decoder changed to ${version}: trying ${ids.length} files again`);
      await this.jobRepository.queueAll(ids.map((id) => ({ name: JobName.AssetGenerateThumbnails, data: { id } })));
    }
    await this.systemMetadataRepository.set(RAW_DECODER_VERSION_KEY, { version } as never);
  }

  @OnJob({ name: JobName.AssetGenerateThumbnailsQueueAll, queue: QueueName.ThumbnailGeneration })
  async handleQueueGenerateThumbnails({
    force,
    includeSetAside,
  }: JobOf<JobName.AssetGenerateThumbnailsQueueAll>): Promise<JobStatus> {
    const config = await this.getConfig({ withCache: true });

    const selected = this.assetJobRepository.selectionForThumbnailJob({
      force,
      fullsizeEnabled: config.image.fullsize.enabled,
      hdrBackfill: true,
    });
    await this.jobRepository.queueSelection(
      JobName.AssetGenerateThumbnails,
      force ? selected : selected.where('asset.isEdited', '=', false),
      ...processingSetAsideOverride(force, includeSetAside),
    );
    await this.jobRepository.queueSelection(
      JobName.AssetEditThumbnailGeneration,
      selected.where('asset.isEdited', '=', true),
    );
    await this.jobRepository.queueSelection(
      JobName.PersonGenerateThumbnail,
      this.personRepository.selectionForThumbnails(!!force),
    );
    await this.jobRepository.collectFollowups(() =>
      this.jobRepository.queue({ name: JobName.ProfileImageRepair, data: {} }),
    );

    return JobStatus.Success;
  }

  @OnJob({ name: JobName.ProfileImageRepair, queue: QueueName.ThumbnailGeneration })
  async handleProfileImageRepair(): Promise<JobStatus> {
    await this.replaceLockedProfileImages();
    return JobStatus.Success;
  }

  @OnJob({ name: JobName.FileMigrationQueueAll, queue: QueueName.Migration })
  async handleQueueMigration(): Promise<JobStatus> {
    const { active, waiting } = await this.jobRepository.getJobCounts(QueueName.Migration);
    if (active === 1 && waiting === 0) {
      await this.storageCore.removeEmptyDirs(StorageFolder.Thumbnails);
      await this.storageCore.removeEmptyDirs(StorageFolder.EncodedVideo);
    }

    for await (const assets of batched(this.assetJobRepository.streamForMigrationJob())) {
      await this.jobRepository.queueAll(
        assets.map((asset) => ({ name: JobName.AssetFileMigration, data: { id: asset.id } })),
      );
      advanceJobProgress(assets.length);
    }

    for await (const people of batched(this.personRepository.getAll())) {
      await this.jobRepository.queueAll(
        people.map(({ ownerId, personGroupId }) => ({
          name: JobName.PersonFileMigration,
          data: { ownerId, personGroupId },
        })),
      );
      advanceJobProgress(people.length);
    }

    return JobStatus.Success;
  }

  @OnJob({ name: JobName.AssetFileMigration, queue: QueueName.Migration })
  async handleAssetMigration({ id }: JobOf<JobName.AssetFileMigration>): Promise<JobStatus> {
    const { image } = await this.getConfig({ withCache: true });
    const asset = await this.assetJobRepository.getForMigrationJob(id);
    if (!asset) {
      return (await this.assetJobRepository.isGone(id)) ? JobStatus.Skipped : jobFailed(PHOTO_NOT_READY);
    }

    // Shared generated files remain under their canonical primary asset's storage folder.
    const shared = await this.getSharedGeneratedFileTypes(asset);
    for (const [type, format] of [
      [AssetFileType.FullSize, image.fullsize.format],
      [AssetFileType.Preview, image.preview.format],
      [AssetFileType.HdrPreview, ImageFormat.Jpeg],
      [AssetFileType.HdrFullSize, ImageFormat.Jpeg],
      [AssetFileType.Thumbnail, image.thumbnail.format],
    ] as const) {
      if (!shared.has(type)) {
        await this.storageCore.moveAssetImage(asset, type, format);
      }
    }
    if (!shared.has(AssetFileType.EncodedVideo)) {
      await this.storageCore.moveAssetVideo(asset);
    }

    return JobStatus.Success;
  }

  @OnJob({ name: JobName.AssetEncodeVideoQueueAll, queue: QueueName.VideoConversion })
  async handleQueueVideoConversion(job: JobOf<JobName.AssetEncodeVideoQueueAll>): Promise<JobStatus> {
    const { force, includeSetAside } = job;
    const { ffmpeg } = await this.getConfig({ withCache: true });

    await this.jobRepository.queueSelection(
      JobName.AssetEncodeVideo,
      this.assetJobRepository.selectionForVideoConversion(force, force ? undefined : videoProcessingPolicy(ffmpeg)),
      ...processingSetAsideOverride(force, includeSetAside),
    );
    // FL-650: full reruns also regenerate seek-bar filmstrips for every video.
    if (force) {
      await this.jobRepository.queueSelection(
        JobName.AssetWarmFilmstrip,
        this.assetJobRepository.selectionForVideoConversion(true),
      );
    }

    return JobStatus.Success;
  }

  // --------------------------------------------------------------------------
  // Image, RAW, HDR & Font Thumbnail Pipeline
  // --------------------------------------------------------------------------

  @OnJob({ name: JobName.AssetEditThumbnailGeneration, queue: QueueName.Editor })
  async handleAssetEditThumbnailGeneration({
    id,
    operationId,
  }: JobOf<JobName.AssetEditThumbnailGeneration>): Promise<JobStatus> {
    return this.editOperations.execute(operationId, (run) => this.renderEditThumbnails(id, run));
  }

  private async renderEditThumbnails(id: string, run?: EditOperationRun): Promise<JobStatus> {
    await this.jobRepository.guardAssetSource(id);
    const asset = await this.assetJobRepository.getForGenerateThumbnailJob(id);
    const config = await this.getConfig({ withCache: true });

    if (!asset) {
      this.logger.warn(`Thumbnail generation failed for asset ${id}: not found in database or missing metadata`);
      return JobStatus.Failed;
    }

    // FL-721: read sealed originals via a plain copy; seal newly produced files afterward.
    const status = await withPlainCopy(asset.originalPath, (originalPath) =>
      this.renderEditThumbnailsFrom(
        originalPath === asset.originalPath ? asset : { ...asset, originalPath },
        config,
        run,
      ),
    );
    if (status === JobStatus.Success) {
      await this.jobRepository.collectFollowups(() => this.queueLockedSeal([asset.id]));
    }
    return status;
  }

  private async renderEditThumbnailsFrom(
    asset: ThumbnailAsset,
    config: SystemConfig,
    run?: EditOperationRun,
  ): Promise<JobStatus> {
    const generated = await this.generateEditedThumbnails(asset, config, run);
    if (run && !(await run.validate())) {
      return JobStatus.Skipped;
    }
    await this.syncFiles(
      asset.files.filter((file) => file.isEdited),
      generated?.files ?? [],
    );

    // FL-2102: retain the saved develop version's dimensions and thumbhash while active.
    if ((await this.assetRepository.getSavedDevelops([asset.id]))?.length) {
      return JobStatus.Success;
    }

    const thumbhash =
      generated?.thumbhash ??
      (
        await this.extractOriginalImage(
          asset,
          config.image,
          false,
          undefined,
          undefined,
          config.job.thumbnailGeneration.concurrency,
        )
      ).thumbhash;

    if (
      (!asset.thumbhash || Buffer.compare(asset.thumbhash, thumbhash) !== 0) &&
      !deferJobAdoption(async (tx) => {
        await sql`update asset set thumbhash = ${thumbhash} where id = ${asset.id}::uuid`.execute(tx);
      })
    ) {
      await this.assetRepository.update({ id: asset.id, thumbhash });
    }

    const fullsizeDimensions = generated?.fullsizeDimensions ?? getDimensions(asset.exifInfo!);
    await publishJobResult(() => this.assetRepository.update({ id: asset.id, ...fullsizeDimensions }).then(() => {}));

    return JobStatus.Success;
  }

  @OnJob({ name: JobName.AssetGenerateThumbnails, queue: QueueName.ThumbnailGeneration })
  async handleGenerateThumbnails({
    id,
    afterCare,
    hdrCopies,
    includeSetAside,
    onDemand,
  }: JobOf<JobName.AssetGenerateThumbnails>): Promise<JobStatus> {
    const asset = await this.assetJobRepository.getForGenerateThumbnailJob(id);
    const config = await this.getConfig({ withCache: true });

    if (!asset) {
      if (await this.assetJobRepository.isGone(id)) {
        return JobStatus.Skipped;
      }
      this.logger.warn(`Thumbnail generation failed for asset ${id}: not found in database or missing metadata`);
      return JobStatus.Failed;
    }

    // FL-967: paired print backs stay hidden from timelines but still generate previews and OCR.
    if (asset.visibility === AssetVisibility.Hidden && !asset.isPrintBack) {
      this.logger.verbose(`Thumbnail generation skipped for asset ${id}: not visible`);
      return JobStatus.Skipped;
    }

    // FL-980 / FL-2033: on-demand libraries defer thumbnail generation until first view.
    if (thumbnailsWaitForView(asset, { onDemand })) {
      this.logger.verbose(`Thumbnail generation skipped for asset ${id}: made when first viewed`);
      return JobStatus.Skipped;
    }
    const hasFile = (type: AssetFileType) => asset.files.some((file) => file.type === type);
    if (onDemand && asset.thumbhash && hasFile(AssetFileType.Thumbnail) && hasFile(AssetFileType.Preview)) {
      return JobStatus.Skipped;
    }

    // FL-1287: partner copies reuse their live source's generated renditions.
    const sourceId = await this.partnerOriginRepository.getLiveSourceId(id);
    if (sourceId) {
      this.logger.verbose(`Thumbnail generation skipped for asset ${id}: shares the files of ${sourceId}`);
      await this.shareFilesWithCopies(sourceId);
      return JobStatus.Skipped;
    }

    deferJobAdoption(async () => {
      await assertPublicationSource(asset.id, asset.checksum);
      const current = await this.assetJobRepository.getForGenerateThumbnailJob(asset.id);
      if (
        !current ||
        current.originalPath !== asset.originalPath ||
        current.coverTimestampMs !== asset.coverTimestampMs ||
        JSON.stringify(current.edits) !== JSON.stringify(asset.edits)
      ) {
        throw new Error('Thumbnail source changed before publication');
      }
    });

    // FL-1324: defer work when the thumbnails volume is still full rather than failing each asset.
    if (await this.thumbnailDriveStillFull()) {
      deferJobUntilDependency('local-capacity');
    }

    let status: JobStatus;
    try {
      // FL-721: read sealed originals via a plain copy; seal generated derivatives afterward.
      status = await withPlainCopy(asset.originalPath, (originalPath) => {
        const source = originalPath === asset.originalPath ? asset : { ...asset, originalPath };
        return hdrCopies
          ? this.generateHdrCopiesFrom(source, config)
          : this.generateThumbnailsFrom(source, config, asset.originalPath, { handOffDamage: !afterCare });
      });
    } catch (error) {
      if (isDriveFullError(error)) {
        this.noteThumbnailDriveFull(error);
        deferJobUntilDependency('local-capacity');
      }
      throw error;
    }

    if (status === JobStatus.Success) {
      await this.jobRepository.collectFollowups(() => this.queueLockedSeal([asset.id]));
      await this.shareFilesWithCopies(asset.id);
      if (!hdrCopies && hdrCopiesFollow(asset)) {
        await this.jobRepository.collectFollowups(() =>
          this.jobRepository.queue({
            name: JobName.AssetGenerateThumbnails,
            data: { id: asset.id, hdrCopies: true, ...(includeSetAside && { includeSetAside }) },
          }),
        );
      }
    }
    return status;
  }

  /** FL-2080: builds HDR renditions for a gain-map photo whose SDR thumbnails are already published. */
  private async generateHdrCopiesFrom(
    asset: ThumbnailAsset & { type: AssetType },
    { image }: SystemConfig,
  ): Promise<JobStatus> {
    if (!hdrCopiesFollow(asset)) {
      return JobStatus.Skipped;
    }
    const copies = await this.makeHdrCopies(asset, image);
    if (copies) {
      await this.syncFiles(
        asset.files.filter((file) => isHdrCopy(file)),
        copies.files,
      );
    }
    return JobStatus.Success;
  }

  /** FL-1324: checks whether the thumbnails volume has recovered enough free space to resume. */
  private async thumbnailDriveStillFull(): Promise<boolean> {
    if (this.thumbnailDriveFullSince === null) {
      return false;
    }
    try {
      const { available } = await this.storageRepository.checkDiskUsage(
        StorageCore.getBaseFolder(StorageFolder.Thumbnails),
      );
      if (available >= THUMBNAIL_ROOM_TO_RESUME_BYTES) {
        this.logger.log('The thumbnails drive has room again: thumbnails carry on');
        this.thumbnailDriveFullSince = null;
        return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  private noteThumbnailDriveFull(error: unknown) {
    if (this.thumbnailDriveFullSince === null) {
      this.logger.warn(
        `The thumbnails drive is full, so new thumbnails wait until there is room on it (${(error as Error)?.message ?? error})`,
      );
    }
    this.thumbnailDriveFullSince = Date.now();
  }

  /** FL-1287: publishes newly created renditions to partner copies linked to this source asset. */
  private shareFilesWithCopies(assetId: string, ...types: [AssetFileType[]?]) {
    return publishJobResult(async () => {
      const files = await this.partnerOriginRepository.shareGeneratedFiles(assetId, ...types);
      if (files.length > 0) {
        await this.jobRepository.queue({ name: JobName.FileDelete, data: { files } });
      }
      const sharedTypes = types[0];
      if (!sharedTypes || sharedTypes.includes(AssetFileType.Preview)) {
        await this.eventRepository?.emit('PartnerCopyPreviewsLinked', { sourceAssetId: assetId });
      }
    });
  }

  private async generateThumbnailsFrom(
    asset: ThumbnailAsset,
    config: SystemConfig,
    storedOriginalPath = asset.originalPath,
    { handOffDamage = true }: { handOffDamage?: boolean } = {},
  ): Promise<JobStatus> {
    const id = asset.id;
    let generated: Omit<Awaited<ReturnType<MediaService['generateImageThumbnails']>>, 'palette' | 'quality'> & {
      palette?: InlinePaletteResult;
      quality?: InlineQualityResult;
    };

    if (asset.type === AssetType.Video || asset.originalFileName.toLowerCase().endsWith('.gif')) {
      this.logger.verbose(`Thumbnail generation for video ${id} ${asset.originalPath}`);
      let videoStream: VideoStreamInfo | null = asset.videoStream;
      let format = fromStoredFormat(asset.format);
      const cinemaRaw = mimeTypes.isCinemaRaw(asset.originalPath);

      if (!videoStream || !format) {
        this.logger.warn(`Missing persisted video metadata for asset ${asset.id}; probing ${asset.originalPath}`);
        if (!(await this.storageRepository.checkFileExists(asset.originalPath))) {
          throw new Error(
            `Cannot probe video metadata for asset ${asset.id}: original file missing at ${asset.originalPath}`,
          );
        }
        let videoInfo;
        try {
          videoInfo = await this.mediaRepository.probe(asset.originalPath);
        } catch (error) {
          executionSignal()?.throwIfAborted();
          if (cinemaRaw && isUndecodableError(error)) {
            this.logger.log(`No thumbnail for cinema RAW ${asset.id}: this server has no decoder for it`);
            return this.noPicture(asset);
          }
          if (handOffDamage && DAMAGED_CONTAINER.test((error as Error).message.replaceAll(asset.originalPath, ''))) {
            this.logger.warn(`Sending asset ${id} to Library care: its video container could not be opened`);
            await this.jobRepository.queue({ name: JobName.MediaHealthFixAsset, data: { id, from: 'preview' } });
            noteJobHandedToCare();
            return JobStatus.Skipped;
          }
          throw new Error(`Failed to probe video metadata for asset ${asset.id}: ${(error as Error).message}`, {
            cause: error,
          });
        }
        if (videoInfo.videoStreams.length === 0) {
          this.logger.log(`No thumbnail for ${asset.id}: the file has no picture track`);
          return this.noPicture(asset);
        }
        videoStream = videoInfo?.videoStreams[0] ?? null;
        format = videoInfo?.format ?? null;
      }

      if (!videoStream || !format || !videoStream.timeBase) {
        if (cinemaRaw) {
          this.logger.log(`No thumbnail for cinema RAW ${asset.id}: this server has no decoder for it`);
          return this.noPicture(asset);
        }
        throw new Error(`Missing video metadata for asset ${asset.id}`);
      }

      const stitch = await this.planVideoStitch(asset.originalPath, {
        id: asset.id,
        projectionType: asset.exifInfo.projectionType,
        make: asset.exifInfo.make,
        model: asset.exifInfo.model,
      });

      try {
        generated = await this.generateVideoThumbnails(
          {
            id: asset.id,
            ownerId: asset.ownerId,
            originalPath: asset.originalPath,
            checksum: asset.checksum,
            videoStream,
            format,
          },
          config,
          {
            coverSeconds: typeof asset.coverTimestampMs === 'number' ? asset.coverTimestampMs / 1000 : undefined,
            stitch,
            sidecarOriginal: storedOriginalPath,
          },
        );
      } catch (error) {
        executionSignal()?.throwIfAborted();
        if (!cinemaRaw || isLockedKeyUnavailable(error) || !isUndecodableError(error)) {
          throw error;
        }
        this.logger.log(`No thumbnail for cinema RAW ${asset.id}: this server has no decoder for it`);
        return this.noPicture(asset);
      }
    } else if (asset.type === AssetType.Image) {
      this.logger.verbose(`Thumbnail generation for image ${id} ${asset.originalPath}`);
      try {
        generated = await this.generateImageThumbnails(asset, config);
      } catch (error) {
        executionSignal()?.throwIfAborted();
        if (error instanceof DesignPreviewUnavailableError) {
          this.logger.verbose(`No preview for design file ${id}: ${error.message}`);
          return this.noPicture(asset);
        }
        if (handOffDamage && this.isDecodeError(error)) {
          this.logger.warn(`Sending asset ${id} to Library care: thumbnail generation failed: ${error}`);
          await this.jobRepository.queue({
            name: JobName.MediaHealthFixAsset,
            data: { id: asset.id, from: 'preview', message: error.message },
          });
          noteJobHandedToCare();
          return JobStatus.Skipped;
        }
        if (error instanceof RawRenderError && error.ladderExhausted) {
          this.logger.warn(`No picture yet for RAW asset ${id}: ${error.reason}`);
          return JobStatus.Skipped;
        }
        throw error;
      }
    } else if (isOfficePreviewFile(asset.originalFileName)) {
      const preview = await withOfficePreview(asset.originalPath, asset.originalFileName, (pdf) =>
        this.generateImageThumbnails({ ...asset, originalPath: pdf }, config),
      );
      if (!preview) {
        return JobStatus.Skipped;
      }
      generated = preview;
    } else if (mimeTypes.isFont(asset.originalFileName)) {
      generated = await this.generateFontThumbnails(asset, config);
    } else {
      this.logger.warn(`Skipping thumbnail generation for asset ${id}: ${asset.type} is not an image or video`);
      return JobStatus.Skipped;
    }

    const editedGenerated = await this.generateEditedThumbnails(asset, config);
    if (editedGenerated) {
      generated.files.push(...editedGenerated.files);
    }

    // FL-2080: preserve existing HDR copies owned by the separate HDR follow-up job.
    const madeHdrCopies = generated.files.some((file) => isHdrCopy(file));
    const latest =
      asset.libraryThumbnailMode === LibraryThumbnailMode.OnDemand
        ? await this.assetJobRepository.getForGenerateThumbnailJob(asset.id)
        : undefined;
    await this.syncFiles(
      (latest?.files ?? asset.files).filter((file) => madeHdrCopies || !isHdrCopy(file)),
      generated.files,
    );

    if (config.image.preview.jxlVariant || config.image.thumbnail.jxlVariant) {
      await this.generateJxlVariantsForFiles(generated.files, config);
    }

    const thumbhash = editedGenerated?.thumbhash || generated.thumbhash;
    if (
      (!asset.thumbhash || Buffer.compare(asset.thumbhash, thumbhash) !== 0) &&
      // FL-2104: keep the active saved develop version's thumbhash when present.
      !(asset.thumbhash && (await this.assetRepository.getSavedDevelops([asset.id]))?.length)
    ) {
      await publishJobResult(async () => {
        await this.assetRepository.update({ id: asset.id, thumbhash });
      });
    }

    const activePalette = editedGenerated ? editedGenerated.palette : generated.palette;
    const activeQuality = editedGenerated?.quality ?? generated.quality;
    if (activePalette) {
      stashInlinePalette(asset.id, editedGenerated ? asset.edits : [], activePalette);
    }
    if (activeQuality) {
      stashInlineQuality(asset.id, activeQuality);
    }

    return JobStatus.Success;
  }

  private async extractImage(originalPath: string, minSize: number) {
    let extracted = await this.mediaRepository.extract(originalPath);
    if (extracted && !(await this.shouldUseExtractedImage(extracted.buffer, minSize))) {
      extracted = null;
    }
    return extracted;
  }

  /** FL-1355: renders a RAW original through the sensor ladder, reserving half-size for preview-only paths. */
  private async renderRawImage(
    asset: ThumbnailAsset,
    image: SystemConfig['image'],
    { fullsize, useEdits, concurrency }: { fullsize: boolean; useEdits: boolean; concurrency: number },
  ) {
    const signal = executionSignal();
    signal?.throwIfAborted();
    const { exifImageWidth: width, exifImageHeight: height } = asset.exifInfo;
    const rendered = await this.mediaRepository.renderRaw(asset.originalPath, {
      signal,
      pixels: width && height ? width * height : undefined,
      halfSize: !fullsize && !!width && !!height && Math.min(width, height) / 2 >= image.preview.size,
      threads: Math.max(1, Math.floor(availableParallelism() / Math.max(1, concurrency))),
    });
    if (rendered.rung === 'preview' && useEdits && rendered.failure) {
      throw rendered.failure;
    }
    return rendered;
  }

  /** Identifies file-level decode failures eligible for Library care handoff (excluding I/O, busy, or ENOSPC). */
  private isDecodeError(error: unknown): error is SharpOperationError | RawRenderError {
    if (isDriveFullError(error)) {
      return false;
    }
    if (error instanceof RawRenderError) {
      return DECODE_RAW_REASONS.has(error.reason) && !isBusy(error.message);
    }
    return error instanceof SharpOperationError && error.decodeFailure && !isBusy(error.message);
  }

  private async extractOriginalImage(
    asset: ThumbnailAsset,
    image: SystemConfig['image'],
    useEdits = false,
    outputs?: Record<'thumbnail' | 'preview' | 'fullsize', ThumbnailOutput>,
    sdrBase?: string,
    concurrency = 1,
  ) {
    const isRaw = mimeTypes.isRaw(asset.originalFileName);
    const generateFullsize =
      isReconstructableHdr(asset) ||
      (mimeTypes.isWebSupportedImage(asset.originalPath) && asset.exifInfo.imageEncoding?.dynamicRange !== 'sdr') ||
      ((image.fullsize.enabled || asset.exifInfo.projectionType === 'EQUIRECTANGULAR') &&
        !mimeTypes.isWebSupportedImage(asset.originalPath)) ||
      useEdits;

    // Embedded previews accelerate non-fullsize, unedited RAW thumbnails; fullsize/edits always decode sensor data.
    let extracted =
      isRaw && image.extractEmbedded && !generateFullsize
        ? await this.extractImage(asset.originalPath, image.preview.size).catch((error: unknown) => {
            executionSignal()?.throwIfAborted();
            if (!(error instanceof SharpOperationError)) {
              throw error;
            }
            return null;
          })
        : null;
    let sensorRendered = false;
    let ladder: { failure?: RawRenderError } | undefined;

    const climbLadder = async () => {
      const rendered = await this.renderRawImage(asset, image, { fullsize: generateFullsize, useEdits, concurrency });
      extracted = { buffer: rendered.buffer, format: RawExtractedFormat.Tiff };
      sensorRendered = rendered.rung !== 'preview';
      ladder = { failure: sensorRendered ? undefined : rendered.failure };
    };

    const colorspace = this.isSRGB(asset.exifInfo) ? Colorspace.Srgb : image.colorspace;
    const decodeSource = () => {
      const convertFullsize = generateFullsize && (!extracted || sensorRendered);
      const decodeOptions: DecodeToBufferOptions = {
        colorspace,
        processInvalidImages: process.env.FRAMELEAF_PROCESS_INVALID_IMAGES === 'true',
        size: convertFullsize ? undefined : image.preview.size,
        orientation:
          extracted && !sensorRendered && asset.exifInfo.orientation ? Number(asset.exifInfo.orientation) : undefined,
      };
      return this.mediaRepository
        .generateImageThumbnails(extracted ? extracted.buffer : (sdrBase ?? asset.originalPath), decodeOptions, {
          outputs: outputs ? [outputs.thumbnail, outputs.preview, ...(convertFullsize ? [outputs.fullsize] : [])] : [],
          edits: useEdits ? asset.edits : [],
          checkTransparency: !extracted && mimeTypes.canBeTransparent(asset.originalPath),
          qualityFrom: outputs?.preview.path,
        })
        .then((decoded) => ({ ...decoded, convertFullsize }));
    };

    const decodeLadder = async () => {
      await climbLadder();
      try {
        return await decodeSource();
      } catch (error) {
        executionSignal()?.throwIfAborted();
        if (!(error instanceof SharpOperationError) || !error.decodeFailure) {
          throw error;
        }
        let failure = ladder?.failure;
        if (!failure && !useEdits) {
          failure = new RawRenderError('decode_failed', 'ERR_RAW_DECODE', error);
          const embedded = await this.mediaRepository.extract(asset.originalPath);
          if (embedded) {
            extracted = embedded;
            sensorRendered = false;
            ladder = { failure };
            return await decodeSource().catch((innerError: unknown) => {
              if (!(innerError instanceof SharpOperationError) || !innerError.decodeFailure) {
                throw innerError;
              }
              failure!.ladderExhausted = true;
              throw failure;
            });
          }
        }
        if (!failure) {
          throw error;
        }
        failure.ladderExhausted = true;
        throw failure;
      }
    };

    let decoded: Awaited<ReturnType<typeof decodeSource>>;
    try {
      try {
        decoded = await (isRaw && !extracted ? decodeLadder() : decodeSource());
      } catch (error) {
        executionSignal()?.throwIfAborted();
        if (!(error instanceof SharpOperationError) || !error.decodeFailure || !isRaw || ladder) {
          throw error;
        }
        decoded = await decodeLadder();
      }
    } catch (error) {
      if (error instanceof RawRenderError && error.ladderExhausted && !useEdits) {
        const rung = `placeholder/${error.reason}`;
        await publishJobResult(() => this.assetJobRepository.setRawRung(asset.id, rung));
      }
      throw error;
    }

    if (ladder && !useEdits) {
      const { failure } = ladder as { failure?: RawRenderError };
      const rung = failure ? `embedded/${failure.reason}` : null;
      await publishJobResult(() => this.assetJobRepository.setRawRung(asset.id, rung));
    }

    return decoded;
  }

  /**
   * Builds preview-size and full-size HDR copies for an HDR original. Returns `undefined` when the
   * codec rejects the source permanently, recording that verdict so catch-up skips it until changed.
   */
  private async makeHdrCopies(
    asset: ThumbnailAsset,
    image: SystemConfig['image'],
  ): Promise<{ files: UpsertFileOptions[]; master?: string } | undefined> {
    const files: UpsertFileOptions[] = [AssetFileType.HdrPreview, AssetFileType.HdrFullSize].map((fileType) =>
      this.getImageFile(asset, {
        fileType,
        format: ImageFormat.Jpeg,
        isEdited: false,
        isProgressive: false,
        isTransparent: false,
      }),
    );
    for (const file of files) {
      assertOriginalPreserved({ originalPath: asset.originalPath, outputPath: file.path });
    }
    this.storageCore.ensureFolders(files[0].path);

    const contentChecksum =
      asset.checksumAlgorithm === ChecksumAlgorithm.sha1Path
        ? await this.cryptoRepository.hashFile(asset.originalPath, 'sha256')
        : asset.checksum;

    let outputs: Awaited<ReturnType<typeof this.mediaRepository.generateHdrRenditions>>;
    try {
      outputs = await this.mediaRepository.generateHdrRenditions(
        asset.originalPath,
        [
          { path: files[0].path, size: image.preview.size, fit: true },
          { path: files[1].path, fit: true },
        ],
        undefined,
        undefined,
        contentChecksum,
      );
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const isFinalVerdict = error instanceof SharpResourceLimitError || /^[A-Z][A-Z0-9_]+$/.test(reason);
      if (!isFinalVerdict || reason === 'IMAGE_SOURCE_CHANGED') {
        throw error;
      }
      this.logger.warn(`No HDR copies for asset ${asset.id} (${reason}); it keeps its ordinary thumbnails`);
      await publishJobResult(() => this.assetJobRepository.setHdrRenditionGivenUp(asset.id, asset.checksum));
      const missing: ThumbnailAsset['files'] = [];
      for (const file of asset.files) {
        if (isHdrCopy(file) && !(await this.storageRepository.checkFileExists(file.path))) {
          missing.push(file);
        }
      }
      if (missing.length > 0) {
        await this.syncFiles(missing, []);
      }
      return;
    }

    for (const [index, file] of files.entries()) {
      const output = outputs[index];
      file.renditionIdentity = imageRenditionIdentity({
        sourceChecksum: contentChecksum,
        editRevision: 0,
        rendererVersion: HDR_RENDITION_RENDERER_VERSION,
        width: output.width,
        height: output.height,
        gamut: output.gamut,
        dynamicRange: 'hdr',
      });
    }

    return { files, master: (outputs[1] as { fitted?: boolean }).fitted ? undefined : files[1].path };
  }

  private async generateImageThumbnails(asset: ThumbnailAsset, { image, job }: SystemConfig, useEdits = false) {
    const previewFile = this.getImageFile(asset, {
      fileType: AssetFileType.Preview,
      format: image.preview.format,
      isEdited: useEdits,
      isProgressive: !!image.preview.progressive && image.preview.format !== ImageFormat.Webp,
      isTransparent: false,
    });
    const thumbnailFile = this.getImageFile(asset, {
      fileType: AssetFileType.Thumbnail,
      format: image.thumbnail.format,
      isEdited: useEdits,
      isProgressive: !!image.thumbnail.progressive && image.thumbnail.format !== ImageFormat.Webp,
      isTransparent: false,
    });
    const fullsizeFile = this.getImageFile(asset, {
      fileType: AssetFileType.FullSize,
      format: image.fullsize.format,
      isEdited: useEdits,
      isProgressive: !!image.fullsize.progressive && image.fullsize.format !== ImageFormat.Webp,
      isTransparent: false,
    });

    for (const file of [previewFile, thumbnailFile, fullsizeFile]) {
      assertOriginalPreserved({ originalPath: asset.originalPath, outputPath: file.path });
    }
    this.storageCore.ensureFolders(previewFile.path);

    if (useEdits && !mimeTypes.isRaw(asset.originalFileName)) {
      const stored = asset.exifInfo.imageEncoding;
      const encoding =
        !stored || stored.dynamicRange === 'unknown'
          ? await this.mediaRepository.inspectImageEncoding(asset.originalPath)
          : stored;
      if (encoding?.dynamicRange === 'hdr') {
        throw new BadRequestException(
          'This edit requires the HDR-preserving Develop renderer; the previous rendition is retained',
        );
      }
    }

    // FL-2080: PQ/HLG HDR photos without a gain map decode HDR copies first to supply the SDR base.
    const hdrCopies =
      !useEdits && isReconstructableHdr(asset) && !hasGainMap(asset)
        ? await this.makeHdrCopies(asset, image)
        : undefined;

    const { info, thumbhash, convertFullsize, isTransparent, palette, quality } = await this.extractOriginalImage(
      asset,
      image,
      useEdits,
      {
        thumbnail: { path: thumbnailFile.path, options: image.thumbnail },
        preview: { path: previewFile.path, options: image.preview },
        fullsize: {
          path: fullsizeFile.path,
          options: {
            format: image.fullsize.format,
            quality: image.fullsize.quality,
            progressive: image.fullsize.progressive,
          },
        },
      },
      hdrCopies?.master,
      job.thumbnailGeneration.concurrency,
    );

    const files = convertFullsize ? [previewFile, thumbnailFile, fullsizeFile] : [previewFile, thumbnailFile];
    files.push(...(hdrCopies?.files ?? []));
    for (const file of files) {
      file.isTransparent = isTransparent;
    }

    this.warnOnTransparencyLoss(isTransparent, image.preview.format, asset.id);
    this.warnOnTransparencyLoss(isTransparent, image.thumbnail.format, asset.id);
    if (convertFullsize) {
      this.warnOnTransparencyLoss(isTransparent, image.fullsize.format, asset.id);
    }

    if (asset.exifInfo.projectionType === 'EQUIRECTANGULAR') {
      await Promise.all([
        this.mediaRepository.copyTagGroup('XMP-GPano', asset.originalPath, previewFile.path),
        convertFullsize
          ? this.mediaRepository.copyTagGroup('XMP-GPano', asset.originalPath, fullsizeFile.path)
          : Promise.resolve(),
      ]);
    }

    const decodedDimensions = { width: info.width, height: info.height };
    const fullsizeDimensions = useEdits ? getOutputDimensions(asset.edits, decodedDimensions) : decodedDimensions;

    return { files, thumbhash, fullsizeDimensions, palette, quality };
  }

  private async generateEditedThumbnails(asset: ThumbnailAsset, config: SystemConfig, run?: EditOperationRun) {
    if (asset.type !== AssetType.Image || (asset.files.length === 0 && asset.edits.length === 0)) {
      return;
    }

    const generated = asset.edits.length > 0 ? await this.generateImageThumbnails(asset, config, true) : undefined;

    // FL-39: record lineage beside the highest-fidelity edited still rendition.
    const editedMaster =
      generated?.files.find((file) => file.isEdited && file.type === AssetFileType.FullSize) ??
      generated?.files.find((file) => file.isEdited && file.type === AssetFileType.Preview);
    if (editedMaster) {
      await this.writeEditedMasterLineage({
        masterPath: editedMaster.path,
        assetId: asset.id,
        originalPath: asset.originalPath,
        checksum: asset.checksum,
        edits: asset.edits,
        colorDecision: {
          policy: EditedMasterColorPolicy.Preserve,
          reason: `Still develop recipe rendered from the original into ${config.image.fullsize.format}.`,
        },
      });
    }

    const crop = asset.edits.find((edit) => edit.action === AssetEditAction.Crop);
    const cropBox = crop
      ? {
          x1: crop.parameters.x,
          y1: crop.parameters.y,
          x2: crop.parameters.x + crop.parameters.width,
          y2: crop.parameters.y + crop.parameters.height,
        }
      : undefined;

    if (run && !(await run.validate())) {
      return;
    }
    await publishJobResult(async () => {
      const originalDimensions = getDimensions(asset.exifInfo!);
      const assetFaces = await this.personRepository.getFaces(asset.id, { viewingUserId: asset.ownerId });
      const ocrData = await this.ocrRepository.getByAssetId(asset.id, {});

      const faceStatuses = checkFaceVisibility(assetFaces, originalDimensions, cropBox);
      await this.personRepository.updateVisibility(faceStatuses.visible, faceStatuses.hidden);

      const ocrStatuses = checkOcrVisibility(ocrData, originalDimensions, cropBox);
      await this.ocrRepository.updateOcrVisibilities(asset.id, ocrStatuses.visible, ocrStatuses.hidden);
    });

    return generated;
  }

  /** FL-1359: reads font metadata and renders a specimen thumbnail/preview, falling back to a plain tile. */
  private async generateFontThumbnails(asset: ThumbnailAsset, { image }: SystemConfig) {
    const name = asset.originalFileName;
    let facts = fontFactsFromName(name);
    let sample = facts.family;
    let readable = false;

    try {
      const { size } = await this.storageRepository.stat(asset.originalPath);
      if (size <= FONT_PARSE_LIMIT) {
        readable = true;
        if (/\.pf[ab]$/i.test(name)) {
          const tags = (await this.metadataRepository.readTags(asset.originalPath)) as Record<string, unknown>;
          const text = (key: string) => (typeof tags[key] === 'string' ? (tags[key] as string).slice(0, 300) : '');
          const weight = text('Weight');
          facts = fontFactsFromName(text('FamilyName') || text('FullName') || text('FontName') || name, {
            style: weight || 'Regular',
            italic: Number(tags.ItalicAngle) !== 0 && Number.isFinite(Number(tags.ItalicAngle)),
          });
          facts.license = text('Notice') || text('Copyright') || null;
          sample = 'Aa Bb Cc\nHandgloves 0123';
        } else {
          ({ facts, sample } = await this.mediaRepository.readFontFacts(asset.originalPath, name));
        }
      }
    } catch (error) {
      executionSignal()?.throwIfAborted();
      this.logger.warn(`Font ${asset.id} could not be read, keeping its name only: ${error}`);
    }

    await publishJobResult(() => this.assetRepository.upsertFont(asset.id, facts));

    const files = ([AssetFileType.Preview, AssetFileType.Thumbnail] as const).map((fileType) => {
      const { format, quality, size } = fileType === AssetFileType.Preview ? image.preview : image.thumbnail;
      const file = this.getImageFile(asset, {
        fileType,
        format,
        isEdited: false,
        isProgressive: false,
        isTransparent: false,
      });
      assertOriginalPreserved({ originalPath: asset.originalPath, outputPath: file.path });
      return { file, output: { path: file.path, size, format, quality } };
    });
    this.storageCore.ensureFolders(files[0].file.path);

    const outputs = files.map(({ output }) => output);
    let thumbhash: Buffer;
    try {
      if (!readable) {
        throw new Error('The font file was not read');
      }
      thumbhash = await this.mediaRepository.renderFontSpecimen(
        asset.originalPath,
        { family: facts.family, text: sample },
        outputs,
      );
    } catch (error) {
      executionSignal()?.throwIfAborted();
      this.logger.warn(`Font ${asset.id} gets a plain tile: its specimen could not be drawn: ${error}`);
      thumbhash = await this.mediaRepository.renderFontSpecimen(
        null,
        { family: facts.family, text: facts.family },
        outputs,
      );
    }

    return { files: files.map(({ file }) => file), thumbhash, fullsizeDimensions: FONT_SPECIMEN };
  }

  // --------------------------------------------------------------------------
  // Person Thumbnail & Upright Orientation Pipeline
  // --------------------------------------------------------------------------

  @OnJob({ name: JobName.PersonGenerateThumbnail, queue: QueueName.ThumbnailGeneration })
  async handleGeneratePersonThumbnail({
    ownerId,
    personGroupId,
    selectionFaceId,
  }: JobOf<JobName.PersonGenerateThumbnail> & { selectionFaceId?: string }): Promise<JobStatus> {
    // a copied person shows their source's picture until the recipient picks another face
    const copies = BaseService.create(PartnerPeopleService, this);
    if ((await copies.shareSourceThumbnails(ownerId, [personGroupId])).shared.length > 0) {
      this.logger.debug(`Skipping person thumbnail for ${personGroupId}: shares the file of its source`);
      return JobStatus.Skipped;
    }

    const { image } = await this.getConfig({ withCache: true });
    const person = queueExecution.getStore()
      ? await this.personRepository.getByGroupId({ personGroupId, ownerId })
      : undefined;
    if (selectionFaceId && person?.faceAssetId && person.faceAssetId !== selectionFaceId) {
      return JobStatus.Skipped;
    }

    const sourceFaceId = person?.faceAssetId ?? selectionFaceId;
    const sourceFace = sourceFaceId
      ? await this.personRepository.getFaceById(sourceFaceId, { viewingUserId: ownerId })
      : undefined;
    if (sourceFace) {
      await this.jobRepository.guardAssetSource(sourceFace.assetId);
    }

    const data = await this.personRepository.getDataForThumbnailGenerationJob(
      { ownerId, personGroupId },
      person?.faceAssetId ? undefined : selectionFaceId,
    );
    if (!data) {
      this.logger.debug(`Skipping person thumbnail for ${personGroupId}: source is ineligible`);
      return JobStatus.Skipped;
    }

    const { x1, y1, x2, y2, oldWidth, oldHeight, exifOrientation, previewPath } = data;
    if (data.type === AssetType.Video && !previewPath) {
      this.logger.error(`Could not generate person thumbnail for video ${personGroupId}: missing preview path`);
      return JobStatus.Failed;
    }

    const source = data.type === AssetType.Video ? previewPath! : data.originalPath;
    const thumbnailPath = attemptOutputPath(StorageCore.getPersonThumbnailPath({ ownerId, personGroupId }));
    this.storageCore.ensureFolders(thumbnailPath);

    const sideways = faceLooksSideways({ x1, y1, x2, y2 });
    const decoded = await withPlainCopy(source, async (originalPath) => {
      const sealedSource = isPlainCopyPath(originalPath);
      let inputImage: string | Buffer;
      if (data.type === AssetType.Video) {
        inputImage = originalPath;
      } else if (image.extractEmbedded && mimeTypes.isRaw(originalPath)) {
        const extracted = await this.extractImage(originalPath, image.preview.size);
        inputImage = extracted ? extracted.buffer : originalPath;
      } else {
        inputImage = originalPath;
      }

      const decodeOptions: DecodeToBufferOptions = {
        colorspace: image.colorspace,
        processInvalidImages: process.env.FRAMELEAF_PROCESS_INVALID_IMAGES === 'true',
        orientation: Buffer.isBuffer(inputImage) && exifOrientation ? Number(exifOrientation) : undefined,
      };

      // Single Sharp IPC round-trip whenever no sideways upright-rotation ML probe is needed.
      if (!sideways || sealedSource) {
        await this.mediaRepository.generatePersonThumbnail(
          inputImage,
          decodeOptions,
          {
            box: { x1, y1, x2, y2 },
            oldWidth,
            oldHeight,
            format: ImageFormat.Jpeg,
            quality: image.thumbnail.quality,
            size: FACE_THUMBNAIL_SIZE,
          },
          thumbnailPath,
        );
        return null;
      }

      return this.mediaRepository.decodeImage(inputImage, decodeOptions);
    });

    if (decoded) {
      const { data: decodedImage, info } = decoded;
      const dims = { old: { width: oldWidth, height: oldHeight }, new: { width: info.width, height: info.height } };
      const baseOptions = {
        colorspace: image.colorspace,
        format: ImageFormat.Jpeg,
        raw: info,
        quality: image.thumbnail.quality,
        progressive: false,
        processInvalidImages: false,
      };
      // FL-1383: probe 90°/270° rotations for sideways faces (never for sealed sources).
      const turn = await this.getUprightTurn(decodedImage, baseOptions, this.getCrop(dims, { x1, y1, x2, y2 }, 2));
      const thumbnailOptions: GenerateThumbnailOptions = {
        ...baseOptions,
        size: FACE_THUMBNAIL_SIZE,
        edits: [
          { action: AssetEditAction.Crop, parameters: this.getCrop(dims, { x1, y1, x2, y2 }) },
          ...(turn ? [{ action: AssetEditAction.Rotate as const, parameters: { angle: turn } }] : []),
        ],
      };

      await this.mediaRepository.generateThumbnail(decodedImage, thumbnailOptions, thumbnailPath);
    }

    if (
      !deferJobAdoption(async (tx) => {
        await lockFilePath(tx, thumbnailPath);
        await tx
          .selectFrom('person')
          .select('personGroupId')
          .where('ownerId', '=', ownerId)
          .where('personGroupId', '=', personGroupId)
          .forUpdate()
          .execute();
        const currentPerson = await this.personRepository.getByGroupId({ personGroupId, ownerId });
        const current = await this.personRepository.getDataForThumbnailGenerationJob(
          { ownerId, personGroupId },
          person?.faceAssetId ? undefined : selectionFaceId,
        );
        if (
          !sourceFace ||
          currentPerson?.faceAssetId !== person?.faceAssetId ||
          JSON.stringify(current) !== JSON.stringify(data)
        ) {
          throw new Error('Person thumbnail source changed before publication');
        }
        await tx
          .updateTable('person')
          .set({
            thumbnailPath,
            ...(sourceFaceId && { faceAssetId: sourceFaceId }),
            ...(sourceFaceId && !person?.faceAssetId && { isFeaturedFaceManual: false }),
          })
          .where('ownerId', '=', ownerId)
          .where('personGroupId', '=', personGroupId)
          .execute();
        const oldPath = currentPerson?.thumbnailPath;
        if (oldPath && oldPath !== thumbnailPath) {
          await this.jobRepository.queue({ name: JobName.FileDelete, data: { files: [oldPath] } });
        }
      })
    ) {
      await this.personRepository.update({ ownerId, personGroupId, thumbnailPath });
    }
    await publishJobResult(() => copies.passOnThumbnail(ownerId, personGroupId));

    return JobStatus.Success;
  }

  /** FL-1383: determines the quarter turn (90° or 270°) that stands a sideways face upright, or 0 if inconclusive. */
  private async getUprightTurn(
    decodedImage: Buffer,
    options: Omit<GenerateThumbnailOptions, 'size' | 'edits'>,
    crop: CropParameters,
  ): Promise<0 | 90 | 270> {
    let folder: string | undefined;
    try {
      const { machineLearning } = await this.getConfig({ withCache: true });
      if (!isFacialRecognitionEnabled(machineLearning)) {
        return 0;
      }
      const destinationId = await homeMlDestinationId(this.mlDestinationRepository, MlWorkload.Face);
      const selection = await selectMlDestination(
        {
          mlDestinationRepository: this.mlDestinationRepository,
          machineLearningRepository: this.machineLearningRepository,
        },
        {
          workload: MlWorkload.Face,
          destinationId,
          jobId: null,
          jobName: JobName.PersonGenerateThumbnail,
          homeOnly: true,
        },
      );
      const { modelName, minScore } = machineLearning.facialRecognition;
      folder = await fs.mkdtemp(path.join(tmpdir(), 'frameleaf-person-'));
      let best: { turn: 0 | 90 | 270; score: number } = { turn: 0, score: 0 };

      for (const turn of [90, 270] as const) {
        const probePath = path.join(folder, `${turn}.jpeg`);
        await this.mediaRepository.generateThumbnail(
          decodedImage,
          {
            ...options,
            size: FACE_UPRIGHT_PROBE_SIZE,
            edits: [
              { action: AssetEditAction.Crop, parameters: crop },
              { action: AssetEditAction.Rotate, parameters: { angle: turn } },
            ],
          },
          probePath,
        );
        const { faces } = await this.machineLearningRepository.detectFaces(
          selection,
          probePath,
          { modelName, minScore },
          executionTimeout(FACE_UPRIGHT_PROBE_TIMEOUT_MS),
        );
        for (const { boundingBox, score } of faces) {
          if (!faceLooksSideways(boundingBox) && score > best.score) {
            best = { turn, score };
          }
        }
      }
      return best.turn;
    } catch (error) {
      executionSignal()?.throwIfAborted();
      this.logger.debug(`Person thumbnail left as it is, no upright check: ${(error as Error)?.message ?? error}`);
      return 0;
    } finally {
      if (folder) {
        await fs
          .rm(folder, { recursive: true, force: true })
          .catch((error) => this.logger.warn(`Could not remove ${folder}: ${error}`));
      }
    }
  }

  /** Computes a square crop around a face bounding box clamped to image boundaries. */
  private getCrop(
    dims: { old: ImageDimensions; new: ImageDimensions },
    { x1, y1, x2, y2 }: BoundingBox,
    zoom = 1.1,
  ): CropParameters {
    const clampedX1 = clamp(x1, 0, dims.old.width);
    const clampedY1 = clamp(y1, 0, dims.old.height);
    const clampedX2 = clamp(x2, 0, dims.old.width);
    const clampedY2 = clamp(y2, 0, dims.old.height);

    const widthScale = dims.new.width / dims.old.width;
    const heightScale = dims.new.height / dims.old.height;

    const halfWidth = (widthScale * (clampedX2 - clampedX1)) / 2;
    const halfHeight = (heightScale * (clampedY2 - clampedY1)) / 2;

    const middleX = Math.round(widthScale * clampedX1 + halfWidth);
    const middleY = Math.round(heightScale * clampedY1 + halfHeight);
    const targetHalfSize = Math.floor(Math.max(halfWidth, halfHeight) * zoom);

    const newHalfSize = Math.min(
      middleX - Math.max(0, middleX - targetHalfSize),
      middleY - Math.max(0, middleY - targetHalfSize),
      Math.min(dims.new.width - 1, middleX + targetHalfSize) - middleX,
      Math.min(dims.new.height - 1, middleY + targetHalfSize) - middleY,
    );

    return {
      x: middleX - newHalfSize,
      y: middleY - newHalfSize,
      width: newHalfSize * 2,
      height: newHalfSize * 2,
    };
  }

  // --------------------------------------------------------------------------
  // Video Thumbnail Extraction Pipeline
  // --------------------------------------------------------------------------

  private getVideoThumbnailDurationSeconds(videoStream: VideoStreamInfo, format: VideoFormat) {
    const durationFromFormat = format.duration;
    const durationFromFrames =
      videoStream.frameCount > 0 && videoStream.frameRate && videoStream.frameRate > 0
        ? videoStream.frameCount / videoStream.frameRate
        : null;

    if (!durationFromFrames || !Number.isFinite(durationFromFrames) || durationFromFrames <= 0) {
      return durationFromFormat;
    }
    if (!Number.isFinite(durationFromFormat) || durationFromFormat <= 0) {
      return durationFromFrames;
    }

    const durationRatio =
      Math.max(durationFromFormat, durationFromFrames) / Math.min(durationFromFormat, durationFromFrames);
    return durationRatio >= 100 ? durationFromFrames : durationFromFormat;
  }

  private getVideoThumbnailCandidateTimestamps(videoStream: VideoStreamInfo, format: VideoFormat) {
    const duration = this.getVideoThumbnailDurationSeconds(videoStream, format);
    if (!Number.isFinite(duration) || duration <= 1) {
      return [];
    }

    // Reserve a trailing buffer so keyframe-only selection always has frames left to emit.
    const tail = Math.min(Math.max(duration * 0.1, 0.5), 5);
    const latest = Math.max(duration - tail, 0);

    const fractions = duration >= 30 ? [0.35, 0.55, 0.75] : [0.2, 0.5, 0.8];
    const candidates = fractions.map((fraction) => duration * fraction);
    if (duration >= 30 && 30 < latest) {
      candidates.unshift(30);
    }

    return [
      ...new Set(
        candidates
          .map((timestamp) => Number(Math.min(timestamp, latest).toFixed(3)))
          .filter((timestamp) => Number.isFinite(timestamp) && timestamp > 0),
      ),
    ];
  }

  /** FL-59: clamps a user-chosen video cover timestamp clear of the final keyframe tail. */
  private getVideoCoverStartTime(videoStream: VideoStreamInfo, format: VideoFormat, seconds: number) {
    const duration = this.getVideoThumbnailDurationSeconds(videoStream, format);
    if (!Number.isFinite(duration) || duration <= 1 || !Number.isFinite(seconds) || seconds < 0) {
      return;
    }
    const tail = Math.min(Math.max(duration * 0.1, 0.5), 5);
    return Number(Math.min(seconds, Math.max(duration - tail, 0)).toFixed(3));
  }

  private getVideoThumbnailCandidatePath(output: string, index: number) {
    const { dir, ext, name } = path.parse(output);
    return path.join(dir, `${name}_candidate_${index}${ext}`);
  }

  private async pickVideoThumbnailStartTime(
    input: string,
    output: string,
    videoStream: VideoStreamInfo,
    format: VideoFormat,
    getOptions: (timestamp: number) => TranscodeCommand,
  ) {
    const timestamps = this.getVideoThumbnailCandidateTimestamps(videoStream, format);
    if (timestamps.length === 0) {
      return 0;
    }

    let selected = 0;
    let bestScore = -Infinity;
    const candidates: string[] = [];

    try {
      for (const [index, timestamp] of timestamps.entries()) {
        const candidate = this.getVideoThumbnailCandidatePath(output, index);
        candidates.push(candidate);

        try {
          await this.mediaRepository.transcode(input, candidate, getOptions(timestamp));
          const score = await this.mediaRepository.scoreThumbnailCandidate(candidate);
          if (score > bestScore) {
            bestScore = score;
            selected = timestamp;
          }
        } catch (error: any) {
          this.logger.warn(`Could not score thumbnail candidate at ${timestamp}s: ${error?.message ?? error}`);
        }
      }
    } finally {
      await Promise.all(candidates.map((candidate) => fs.rm(candidate, { force: true })));
    }

    return Number.isFinite(bestScore) ? selected : 0;
  }

  private async generateVideoThumbnails(
    asset: VideoThumbnailAsset,
    { ffmpeg, image }: SystemConfig,
    options: {
      sourcePath?: string;
      isEdited?: boolean;
      fullsizeDimensions?: ImageDimensions;
      pathSuffix?: string;
      candidates?: string[];
      coverSeconds?: number;
      stitch?: VideoStitchPlan;
      sidecarOriginal?: string | null;
    } = {},
  ) {
    const sourcePath = options.sourcePath ?? asset.originalPath;
    const isEdited = options.isEdited ?? false;
    const previewFile = this.getImageFile(asset, {
      fileType: AssetFileType.Preview,
      format: image.preview.format,
      isEdited,
      isProgressive: false,
      isTransparent: false,
    });
    const thumbnailFile = this.getImageFile(asset, {
      fileType: AssetFileType.Thumbnail,
      format: image.thumbnail.format,
      isEdited,
      isProgressive: false,
      isTransparent: false,
    });
    if (options.pathSuffix) {
      for (const file of [previewFile, thumbnailFile]) {
        const parsed = path.parse(file.path);
        file.path = path.join(parsed.dir, `${parsed.name}_${options.pathSuffix}${parsed.ext}`);
      }
    }

    const { videoStream: sourceStream, format } = asset;
    if (!sourceStream || !format) {
      throw new Error(`Missing video metadata for asset ${asset.id}`);
    }

    // FL-101: qualify decode before creating directories or touching disk.
    assertDecodeQualified(qualifySourceDecode(sourceStream, ffmpeg));

    // FL-968: stitch raw 360° video once at preview resolution before thumbnail scaling.
    const stitchSize = options.stitch ? getStitchedSize(options.stitch, image.preview.size) : undefined;
    const stitchGraph = options.stitch && stitchSize ? getStitchGraph(options.stitch, stitchSize) : undefined;
    const stitchedStream =
      options.stitch && stitchSize ? toStitchedStream(sourceStream, options.stitch, stitchSize) : sourceStream;

    // FL-1285: apply Rec.709 LUT conversion for Log footage on original sources.
    const videoStream = await this.attachLogConversion(
      sourcePath,
      stitchedStream,
      options.sidecarOriginal === undefined
        ? sourcePath === asset.originalPath
          ? asset.originalPath
          : null
        : options.sidecarOriginal,
    );

    this.storageCore.ensureFolders(previewFile.path);

    const previewConfig = { ...ffmpeg, targetResolution: image.preview.size.toString() };
    const thumbConfig = { ...ffmpeg, targetResolution: image.thumbnail.size.toString() };
    const cover =
      options.coverSeconds === undefined
        ? undefined
        : this.getVideoCoverStartTime(videoStream, format, options.coverSeconds);
    const startTime =
      cover ??
      (await this.pickVideoThumbnailStartTime(sourcePath, previewFile.path, videoStream, format, (timestamp) =>
        new ThumbnailConfig(previewConfig, timestamp, stitchGraph).getCommand(
          TranscodeTarget.Video,
          videoStream,
          undefined,
          format,
        ),
      ));

    const previewOptions = new ThumbnailConfig(previewConfig, startTime, stitchGraph).getCommand(
      TranscodeTarget.Video,
      videoStream,
      undefined,
      format,
    );
    const thumbnailOptions = new ThumbnailConfig(thumbConfig, startTime, stitchGraph).getCommand(
      TranscodeTarget.Video,
      videoStream,
      undefined,
      format,
    );

    if (!isEdited) {
      // Isolate cover renditions by content hash so shared copies never clobber one another.
      const renditionIdentity = createHash('sha256')
        .update(
          JSON.stringify(['frameleaf-video-cover/1', asset.checksum.toString('hex'), previewOptions, thumbnailOptions]),
        )
        .digest('hex');
      for (const file of [previewFile, thumbnailFile]) {
        const parsed = path.parse(file.path);
        Object.assign(file, {
          renditionIdentity,
          path: path.join(parsed.dir, `${parsed.name}_${renditionIdentity}${parsed.ext}`),
        });
      }
    }
    options.candidates?.push(previewFile.path, thumbnailFile.path);

    await this.mediaRepository.transcode(sourcePath, previewFile.path, previewOptions);
    await this.mediaRepository.transcode(sourcePath, thumbnailFile.path, thumbnailOptions);

    const thumbhash = await this.mediaRepository.generateThumbhash(previewFile.path, {
      colorspace: image.colorspace,
      processInvalidImages: process.env.FRAMELEAF_PROCESS_INVALID_IMAGES === 'true',
    });

    return {
      files: [previewFile, thumbnailFile],
      thumbhash,
      fullsizeDimensions:
        options.fullsizeDimensions ??
        (options.stitch
          ? { width: options.stitch.width, height: options.stitch.height }
          : { width: videoStream.width, height: videoStream.height }),
    };
  }

  // --------------------------------------------------------------------------
  // Studio HDR Proxy & Video Playback Transcoding Pipeline
  // --------------------------------------------------------------------------

  /** FL-97: generates a Studio HDR intermediate once for a decodable BT.2020 PQ/HLG video. */
  @OnJob({ name: JobName.StudioHdrProxyGenerate, queue: QueueName.VideoConversion })
  async handleStudioHdrProxy({ id }: JobOf<JobName.StudioHdrProxyGenerate>): Promise<JobStatus> {
    const asset = await this.assetJobRepository.getForVideoConversion(id);
    if (!asset) {
      return (await this.assetJobRepository.isGone(id)) ? JobStatus.Skipped : jobFailed(PHOTO_NOT_READY);
    }
    if (getAssetFile(asset.files, AssetFileType.EncodedVideo, { isEdited: true })) {
      return JobStatus.Skipped;
    }

    const sourceFingerprint = await this.assetRepository.getStudioHdrSourceFingerprint(asset.id);
    if (!sourceFingerprint) {
      return jobFailed('The original video could not be read');
    }

    const current = (await this.assetRepository.getCurrentStudioHdrIntermediates([asset.id])).get(asset.id);
    if (current && (await this.storageRepository.checkFileExists(current))) {
      return JobStatus.Skipped;
    }

    const releaseFiles = async (...files: Array<string | undefined>) => {
      const paths = files.filter((file): file is string => !!file);
      if (paths.length > 0) {
        await this.jobRepository.queue({ name: JobName.FileDelete, data: { files: paths } });
      }
    };
    const refuse = async (status: 'ineligible' | 'failed', reason: string) => {
      this.logger.warn(`No Studio HDR intermediate for asset ${asset.id}: ${reason}`);
      const { replacedPath } = await this.assetRepository.recordStudioHdrIntermediate({
        assetId: asset.id,
        ownerId: asset.ownerId,
        sourceFingerprint,
        status,
      });
      await releaseFiles(replacedPath);
    };

    const { videoStream } = asset;
    if (!videoStream) {
      await refuse('ineligible', 'no video stream was probed');
      return JobStatus.Skipped;
    }
    const plan = planStudioHdrProxy(videoStream);
    if (!plan.eligible) {
      await refuse('ineligible', plan.reason);
      return JobStatus.Skipped;
    }

    const { ffmpeg } = await this.getConfig({ withCache: true });
    const qualification = qualifySourceDecode(videoStream, ffmpeg);
    if (qualification.support === DecodeSupport.Refused) {
      await refuse('ineligible', qualification.reason);
      return JobStatus.Skipped;
    }

    const output = StorageCore.getStudioHdrProxyPath(asset, randomUUID());
    const discard = () => this.storageRepository.unlink(output).catch(() => {});
    this.storageCore.ensureFolders(output);

    try {
      await withPlainCopy(asset.originalPath, (input) =>
        this.mediaRepository.transcode(
          input,
          output,
          getStudioHdrProxyCommand(videoStream, plan.transfer, ffmpeg.threads),
        ),
      );
    } catch (error: any) {
      await discard();
      executionSignal()?.throwIfAborted();
      if (isLockedKeyUnavailable(error)) {
        throw error;
      }
      await refuse('failed', `the transcode failed: ${error.message}`);
      return JobStatus.Failed;
    }

    const { recorded, replacedPath } = await this.assetRepository.recordStudioHdrIntermediate({
      assetId: asset.id,
      ownerId: asset.ownerId,
      sourceFingerprint,
      status: 'ready',
      path: output,
    });
    if (!recorded) {
      await discard();
      return JobStatus.Skipped;
    }
    await releaseFiles(replacedPath);
    this.logger.log(`Made the Studio HDR intermediate of asset ${asset.id}`);
    await this.queueLockedSeal([asset.id]);
    return JobStatus.Success;
  }

  /** Marks an asset with no decodable picture track so catch-up skips it until its original changes. */
  private async noPicture(asset: { id: string; checksum: Buffer }): Promise<JobStatus> {
    await publishJobResult(() => this.assetJobRepository.setNoPicture(asset.id, asset.checksum));
    return JobStatus.Skipped;
  }

  @OnJob({ name: JobName.AssetEncodeVideo, queue: QueueName.VideoConversion })
  async handleVideoConversion({ id }: JobOf<JobName.AssetEncodeVideo>): Promise<JobStatus> {
    const asset = await this.assetJobRepository.getForVideoConversion(id);
    if (!asset) {
      return (await this.assetJobRepository.isGone(id)) ? JobStatus.Skipped : jobFailed(PHOTO_NOT_READY);
    }

    // FL-1487: partner copies share their live source's playback transcode.
    const sourceId = await this.partnerOriginRepository.getLiveSourceId(id);
    if (sourceId) {
      this.logger.verbose(`Video conversion skipped for asset ${id}: shares the files of ${sourceId}`);
      await this.shareFilesWithCopies(sourceId, [AssetFileType.EncodedVideo]);
      return JobStatus.Skipped;
    }

    deferJobAdoption(async () => {
      await assertPublicationSource(asset.id, asset.checksum);
      const current = await this.assetJobRepository.getForVideoConversion(asset.id);
      if (!current || current.originalPath !== asset.originalPath) {
        throw new Error('Video source changed before publication');
      }
    });

    const output = attemptOutputPath(StorageCore.getEncodedVideoPath(asset));
    const discardOutput = () => this.storageRepository.unlink(output).catch(() => {});

    const { videoStream } = asset;
    const format = fromStoredFormat(asset.format);
    const audioStream = asset.audioStream ?? undefined;
    const cinemaRaw = mimeTypes.isCinemaRaw(asset.originalPath);

    if (cinemaRaw && (!videoStream || !format || !videoStream.height || !videoStream.width)) {
      this.logger.log(`No playback copy for cinema RAW ${asset.id}: this server has no decoder for it`);
      return this.noPicture(asset);
    }
    if (format && !videoStream) {
      this.logger.log(`No playback copy for asset ${asset.id}: the file has no picture track`);
      return this.noPicture(asset);
    }
    if (!videoStream || !format) {
      this.logger.warn(`Skipped transcoding for asset ${asset.id}: missing metadata; re-run extraction first`);
      return JobStatus.Failed;
    }
    if (!videoStream.height || !videoStream.width) {
      this.logger.warn(`Skipped transcoding for asset ${asset.id}: no video dimensions`);
      return JobStatus.Failed;
    }

    let { ffmpeg } = await this.getConfig({ withCache: true });
    const processingPolicy = videoProcessingPolicy(ffmpeg);

    // FL-977: fall back to CPU encoding for video profiles that failed the GPU self-test.
    const fallback = withSoftwareFallback(ffmpeg, videoStream);
    if (fallback.fallback) {
      this.logger.log(
        `Transcoding video ${asset.id} on the processor: the playback self-test failed ${fallback.fallback}`,
      );
      ffmpeg = fallback.ffmpeg;
    }

    // FL-101 / FL-1357: qualify source decode before touching output directories.
    const qualification = qualifySourceDecode(videoStream, ffmpeg, {
      baseLayerOnly: true,
      libplacebo: videoStream.dvProfile === DvProfile.Dvhe05 && (await this.mediaRepository.hasLibplacebo()),
    });
    if (qualification.support === DecodeSupport.Refused) {
      this.logger.warn(`Skipped transcoding for asset ${asset.id}: ${qualification.reason}`);
      return JobStatus.Skipped;
    }

    const decodeAcceleration = selectDecodeAcceleration(ffmpeg, qualification);
    if (ffmpeg.accelDecode && !decodeAcceleration.accelDecode) {
      this.logger.debug(`Asset ${asset.id}: ${decodeAcceleration.reason}`);
    }
    ffmpeg = decodeAcceleration.config;

    // FL-968: raw 360° originals always require software stitching via v360.
    const stitched = isStitchedVideoProjection(asset.projectionType);
    if (stitched) {
      ffmpeg = { ...ffmpeg, accel: TranscodeHardwareAcceleration.Disabled, accelDecode: false };
    }

    // FL-1285: detect Log color profiles so Log footage receives a Rec.709 playback copy.
    const checkLog = stitched || ffmpeg.transcode !== TranscodePolicy.Disabled;
    const lockedOriginal = await isLockedPath(asset.originalPath);
    let stream =
      checkLog && !lockedOriginal ? await this.attachLogConversion(asset.originalPath, videoStream) : videoStream;
    if (qualification.reshapeDolbyVision) {
      stream = { ...stream, dolbyVisionReshape: true };
    }
    if (stream.logConversion) {
      ffmpeg = this.withSoftwareDecodeForLog(ffmpeg, asset.id);
    }

    const target = stitched
      ? this.getStitchedTranscodeTarget(ffmpeg, audioStream)
      : this.getTranscodeTarget(ffmpeg, stream, audioStream);

    if (target === TranscodeTarget.None && !this.isRemuxRequired(ffmpeg, format)) {
      const encodedVideo = getAssetFile(asset.files, AssetFileType.EncodedVideo, { isEdited: false });
      if (encodedVideo) {
        this.logger.log(`Transcoded video exists for asset ${asset.id}, but is no longer required. Deleting...`);
        await publishJobResult(async () => {
          await this.assetRepository.deleteFiles([encodedVideo]);
          await this.jobRepository.queue({ name: JobName.FileDelete, data: { files: [encodedVideo.path] } });
        });
      } else {
        this.logger.verbose(`Asset ${asset.id} does not require transcoding based on current policy, skipping`);
      }

      await publishJobResult(() =>
        this.assetRepository.upsertJobStatus({
          assetId: asset.id,
          transcodeSkippedFor: `${asset.checksum.toString('hex')}:${processingPolicy}`,
        }),
      );
      return JobStatus.Skipped;
    }

    // FL-1758: offer eligible encodes to a connected desktop worker or adopt its validated output.
    const madeOnDesktop = await this.waitForDesktopTranscode(
      asset,
      output,
      () => {
        const software = BaseConfig.create(
          { ...ffmpeg, accel: TranscodeHardwareAcceleration.Disabled, accelDecode: false },
          this.videoInterfaces,
        ) as BaseConfig;
        const videoChanges = target === TranscodeTarget.All || target === TranscodeTarget.Video;
        const audioChanges = target === TranscodeTarget.All || target === TranscodeTarget.Audio;
        const short = Math.min(stream.width, stream.height);
        return {
          command: software.getCommand(target, stream, audioStream),
          hardware: desktopHardwareCommands(ffmpeg, target, stream, audioStream),
          expected: {
            durationSeconds: format.duration,
            videoCodec: videoChanges ? ffmpeg.targetVideoCodec : stream.codecName,
            shortSide: videoChanges && software.shouldScale(stream) ? software.getTargetResolution(stream) : short,
            aspect: Math.max(stream.width, stream.height) / short,
            hasAudio: !!audioStream,
            audioCodec: audioChanges
              ? ffmpeg.targetAudioCodec.replace(/^libopus$/, 'opus')
              : (audioStream?.codecName ?? null),
          },
        };
      },
      {
        locked: lockedOriginal,
        spherical: !!asset.projectionType,
        cinemaRaw,
        dolbyVision: videoStream.dvProfile !== null && videoStream.dvProfile !== undefined,
        logConversion: !!stream.logConversion,
      },
    );

    this.storageCore.ensureFolders(output);

    const getCommand = (config: ConfigFFmpegDto) =>
      BaseConfig.create(config, this.videoInterfaces).getCommand(target, stream, audioStream);

    if (stitched) {
      this.logger.log(`Stitching 360° video ${asset.id} to equirectangular without hardware acceleration`);
    } else if (ffmpeg.accel === TranscodeHardwareAcceleration.Disabled) {
      this.logger.log(`Transcoding video ${asset.id} without hardware acceleration`);
    } else {
      this.logger.log(
        `Transcoding video ${asset.id} with ${ffmpeg.accel.toUpperCase()}-accelerated encoding and${ffmpeg.accelDecode ? '' : ' software'} decoding`,
      );
    }

    const accel = ffmpeg.accel;
    const encodeHere = () =>
      withPlainCopy(asset.originalPath, async (input) => {
        if (checkLog && lockedOriginal && (target === TranscodeTarget.All || target === TranscodeTarget.Video)) {
          stream = await this.attachLogConversion(input, stream, asset.originalPath);
          if (stream.logConversion) {
            ffmpeg = this.withSoftwareDecodeForLog(ffmpeg, asset.id);
          }
        }
        const command =
          (stitched && (await this.getStitchedVideoCommand(input, asset, ffmpeg, target, stream, audioStream))) ||
          getCommand(ffmpeg);

        try {
          await this.mediaRepository.transcode(input, output, command);
          if (accel !== TranscodeHardwareAcceleration.Disabled) {
            await this.noteVideoCard(true, accel);
          }
        } catch (error: any) {
          executionSignal()?.throwIfAborted();
          this.logger.error(`Error occurred during transcoding: ${error.message}`);
          if (ffmpeg.accel === TranscodeHardwareAcceleration.Disabled) {
            if (cinemaRaw && !isUndecodableError(error)) {
              throw error;
            }
            return false;
          }

          let isPartialFallbackSuccess = false;
          if (ffmpeg.accelDecode) {
            try {
              this.logger.error(
                `Retrying with ${ffmpeg.accel.toUpperCase()}-accelerated encoding and software decoding`,
              );
              ffmpeg = { ...ffmpeg, accelDecode: false };
              await this.mediaRepository.transcode(input, output, getCommand(ffmpeg));
              isPartialFallbackSuccess = true;
            } catch (retryError: any) {
              this.logger.error(`Error occurred during transcoding: ${retryError.message}`);
            }
          }

          if (isPartialFallbackSuccess) {
            await this.noteVideoCard(true, accel);
          } else {
            this.logger.error(`Retrying with ${ffmpeg.accel.toUpperCase()} acceleration disabled`);
            ffmpeg = { ...ffmpeg, accel: TranscodeHardwareAcceleration.Disabled };
            await this.mediaRepository.transcode(input, output, getCommand(ffmpeg));
            await this.noteVideoCard(false, accel);
          }
        }
        return true;
      }).catch(async (error) => {
        await discardOutput();
        executionSignal()?.throwIfAborted();
        if (!cinemaRaw || isLockedKeyUnavailable(error) || !isUndecodableError(error)) {
          throw error;
        }
        return false;
      });

    // FL-1985: treat concurrent storage moves of the original as a source-change retry rather than an encode failure.
    const throwIfSourceMoved = async () => {
      const current = await this.assetJobRepository.getForVideoConversion(asset.id);
      if (current?.originalPath !== asset.originalPath) {
        throw new Error('Video source changed before publication');
      }
    };

    let encoded: boolean;
    try {
      encoded = madeOnDesktop || (await encodeHere());
    } catch (error) {
      await throwIfSourceMoved();
      throw error;
    }

    if (!encoded) {
      await discardOutput();
      await throwIfSourceMoved();
      if (cinemaRaw) {
        this.logger.log(`No playback copy for cinema RAW ${asset.id}: this server has no decoder for it`);
        return JobStatus.Skipped;
      }
      return JobStatus.Failed;
    }

    this.logger.log(`Successfully encoded ${asset.id}`);

    const encodedFileOptions: UpsertFileOptions = {
      assetId: asset.id,
      type: AssetFileType.EncodedVideo,
      path: output,
      isEdited: false,
      isProgressive: false,
      isTransparent: false,
    };

    if (queueExecution.getStore()) {
      await this.stageGeneratedFiles(
        this.toExistingAssetFiles(
          asset.files.filter((file) => file.type === AssetFileType.EncodedVideo && !file.isEdited),
        ),
        [encodedFileOptions],
      );
      await this.shareFilesWithCopies(asset.id, [AssetFileType.EncodedVideo]);
      await this.jobRepository.collectFollowups(() => this.queueLockedSeal([asset.id]));
      return JobStatus.Success;
    }

    const { file: encodedVideo, pathToDelete } =
      await this.applyPhysicalDeduplicationToGeneratedFile(encodedFileOptions);
    await this.assetRepository.upsertFile(encodedVideo);
    if (pathToDelete) {
      await this.jobRepository.queue({ name: JobName.FileDelete, data: { files: [pathToDelete] } });
    }
    await this.shareFilesWithCopies(asset.id, [AssetFileType.EncodedVideo]);
    await this.queueLockedSeal([asset.id]);

    return JobStatus.Success;
  }

  /** FL-1758: coordinates offloading playback transcode work to connected desktop assistants. */
  private async waitForDesktopTranscode(
    asset: { id: string; ownerId: string; originalPath: string; checksum: Buffer },
    output: string,
    plan: () => {
      command: TranscodeCommand;
      hardware?: Record<string, DesktopTranscodeCommand>;
      expected: DesktopTranscodeExpectation;
    },
    source: DesktopTranscodeSource,
  ): Promise<boolean> {
    const context = queueExecution.getStore();
    if (!context || context.claim.data.operationId) {
      return false;
    }

    const kind = MediaOperationKind.PlaybackTranscode;
    const [latest] = await this.mediaOperationRepository.getLatestBySubject(kind, 'assetId', [asset.id]);
    if (latest?.status === MediaOperationStatus.Validating) {
      return this.adoptDesktopTranscode(asset, latest, output);
    }

    const finished = !!latest && TERMINAL_MEDIA_OPERATION_STATUSES.includes(latest.status);
    if (finished) {
      await this.storageRepository.unlinkDir(desktopTranscodeStagingFolder(asset.ownerId, latest.id), {
        recursive: true,
        force: true,
      });
      const endedAt = latest.finishedAt ? new Date(latest.finishedAt as unknown as string).getTime() : 0;
      if (Date.now() - endedAt < DESKTOP_TRANSCODE_FALLBACK_MS) {
        return false;
      }
    }

    const [presence, stored] = await Promise.all([
      this.systemMetadataRepository.get(DESKTOP_TRANSCODE_PRESENCE_KEY),
      this.systemMetadataRepository.get(SystemMetadataKey.FrameleafDesktopAssistance),
    ]);
    const policy = desktopAssistancePolicySchema.safeParse(stored ?? { version: 1, accounts: {} });
    const available = hasDesktopForTranscode(
      presence as DesktopTranscodePresence | null,
      policy.success ? policy.data : null,
      asset.ownerId,
    );
    const locked = source.locked || (await this.mediaOperationRepository.isAssetLocked(asset.id));

    if (latest && !finished) {
      if (
        latest.status === MediaOperationStatus.Queued &&
        (!available || locked) &&
        (await this.mediaOperationRepository.failUnclaimedDesktopTranscode(latest.id))
      ) {
        return false;
      }
      deferJobUntilDependency('destination-capacity');
      return false;
    }

    if (!available || desktopTranscodeRefusal({ ...source, locked })) {
      return false;
    }

    const {
      command: { inputOptions, outputOptions, twoPass, progress },
      hardware,
      expected,
    } = plan();
    const command = { inputOptions, outputOptions, twoPass, frameCount: progress.frameCount };
    if (!desktopTranscodeCommandAllowed(command)) {
      return false;
    }

    const { size } = await this.storageRepository.stat(asset.originalPath);
    await this.mediaOperationRepository.createUnlessActive(
      {
        ownerId: asset.ownerId,
        kind,
        destination: MediaOperationDestination.Lan,
        label: 'Playback copy',
        assetId: asset.id,
        snapshot: {
          assetId: asset.id,
          checksum: asset.checksum.toString('hex'),
          sourceBytes: size,
          command,
          ...(hardware && Object.keys(hardware).length > 0 && { hardware }),
          expected,
        },
        settings: {},
      },
      { key: 'assetId', value: asset.id, lock: DatabaseLock.DesktopTranscode },
    );
    deferJobUntilDependency('destination-capacity');
    return false;
  }

  /** FL-1759: validates and stages a desktop-produced playback transcode before publication. */
  private async adoptDesktopTranscode(
    asset: { id: string; ownerId: string; checksum: Buffer },
    operation: { id: string; claimToken: string | null; result: unknown; snapshot: unknown },
    output: string,
  ): Promise<boolean> {
    const folder = desktopTranscodeStagingFolder(asset.ownerId, operation.id);
    const staged = operation.result as DesktopTranscodeResult | null;
    const snapshot = operation.snapshot as { checksum: string; expected: DesktopTranscodeExpectation };
    const removeStaged = () => this.storageRepository.unlinkDir(folder, { recursive: true, force: true });
    const claimToken = operation.claimToken;
    if (!claimToken) {
      return false;
    }

    let problem: string | undefined;
    if (!staged) {
      problem = 'missing';
    } else if (snapshot.checksum !== asset.checksum.toString('hex')) {
      problem = 'source-changed';
    } else if (await this.mediaOperationRepository.isAssetLocked(asset.id)) {
      problem = 'locked';
    } else {
      try {
        const verified = await openRenderArtifact(
          folder,
          {
            outputPath: staged.outputPath,
            outputChecksum: Buffer.from(staged.checksum, 'hex'),
            sizeInBytes: staged.sizeInBytes,
          },
          () => Promise.resolve(),
        );
        verified.destroy();
        problem = desktopTranscodeOutputProblem(await this.mediaRepository.probe(staged.outputPath), snapshot.expected);
      } catch (error) {
        executionSignal()?.throwIfAborted();
        this.logger.warn(`Could not read the desktop conversion of ${asset.id}: ${error}`);
        problem = 'unreadable';
      }
    }

    if (problem || !staged) {
      this.logger.warn(`Refused the desktop conversion of ${asset.id} (${problem}); encoding it here`);
      await this.mediaOperationRepository.fail(
        operation.id,
        claimToken,
        { error: `The converted video was refused (${problem})`, errorCode: `desktop_transcode_${problem}` },
        { retry: false, requireActiveClaim: true },
      );
      await removeStaged();
      return false;
    }

    this.storageCore.ensureFolders(output);
    await this.storageRepository.copyFile(staged.outputPath, output);
    try {
      deferJobAdoption(async (tx) => {
        if (await this.mediaOperationRepository.isAssetLockedForPublication(asset.id, tx)) {
          await this.storageRepository.unlink(output).catch(() => {});
          throw new Error('Video was locked before the desktop conversion was published');
        }
        const completed = await this.mediaOperationRepository.complete(
          operation.id,
          claimToken,
          { resultAssetId: null },
          tx,
          true,
        );
        if (!completed) {
          await this.storageRepository.unlink(output).catch(() => {});
          throw new Error('Desktop conversion ended before it was published');
        }
      });
    } catch (error) {
      await this.storageRepository.unlink(output).catch(() => {});
      throw error;
    }

    await afterJobCommit(removeStaged);
    return true;
  }

  /** FL-537: persists GPU encode fallback state transitions only when state changes. */
  private async noteVideoCard(worked: boolean, accel: TranscodeHardwareAcceleration) {
    if (worked && this.videoCardFailed === false) {
      return;
    }
    try {
      const state = await this.systemMetadataRepository.get(SystemMetadataKey.VideoCardState);
      if (worked && state?.failedAt) {
        await this.systemMetadataRepository.set(SystemMetadataKey.VideoCardState, {
          ...state,
          failedAt: null,
          accel: null,
        });
      } else if (!worked && !state?.failedAt) {
        await this.systemMetadataRepository.set(SystemMetadataKey.VideoCardState, {
          ...state,
          lastTest: state?.lastTest ?? null,
          failedAt: new Date().toISOString(),
          accel,
        });
      }
      this.videoCardFailed = !worked;
    } catch (error) {
      this.logger.warn(`Could not record the graphics card state: ${error}`);
    }
  }

  // --------------------------------------------------------------------------
  // Video Edit Rendering & Retained Version Publication Pipeline
  // --------------------------------------------------------------------------

  @OnJob({ name: JobName.AssetVideoEditGeneration, queue: QueueName.VideoConversion })
  async handleAssetVideoEditGeneration({
    id,
    versionId,
    operationId,
  }: JobOf<JobName.AssetVideoEditGeneration>): Promise<JobStatus> {
    const status = await this.editOperations.execute(operationId, (run) => this.renderVideoEdit(id, versionId, run));
    if (status === JobStatus.Success) {
      await this.jobRepository.collectFollowups(() => this.queueLockedSeal([id]));
    }
    return status;
  }

  private async renderVideoEdit(id: string, versionId: string | undefined, run?: EditOperationRun): Promise<JobStatus> {
    let version: VideoEditVersion | undefined;
    let versionError: any;
    try {
      version = versionId
        ? await this.assetEditRepository.getVideoVersion(id, versionId)
        : await this.assetEditRepository.getRequestedVideoVersion(id);
    } catch (error: any) {
      versionError = error ?? new Error('Video version is unavailable');
    }

    await this.jobRepository.guardAssetSource(id, { derivatives: !version });
    const asset = await this.assetJobRepository.getForVideoConversion(id);
    if (!asset) {
      return jobFailed(PHOTO_NOT_READY);
    }

    const { videoStream } = asset;
    const format = fromStoredFormat(asset.format);
    const audioStream = asset.audioStream ?? undefined;
    if (!videoStream || !format) {
      this.logger.warn(`Skipped video edit generation for asset ${asset.id}: missing metadata`);
      return JobStatus.Failed;
    }

    return withPlainCopy(asset.originalPath, (plainOriginal) =>
      this.renderVideoEditFrom(
        asset,
        plainOriginal,
        { videoStream, format, audioStream },
        id,
        versionId,
        version,
        versionError,
        run,
      ),
    );
  }

  private async renderVideoEditFrom(
    asset: NonNullable<Awaited<ReturnType<AssetJobRepository['getForVideoConversion']>>>,
    plainOriginal: string,
    {
      videoStream,
      format,
      audioStream,
    }: { videoStream: VideoStreamInfo; format: VideoFormat; audioStream?: AudioStreamInfo },
    id: string,
    versionId: string | undefined,
    version: VideoEditVersion | undefined,
    versionError: any,
    run?: EditOperationRun,
  ): Promise<JobStatus> {
    const thumbnailAsset = {
      id: asset.id,
      ownerId: asset.ownerId,
      originalPath: plainOriginal,
      checksum: asset.checksum,
      videoStream,
      format,
    };
    const config = await this.getConfig({ withCache: true });

    if (versionError) {
      this.logger.error(
        `Refusing to render a video version for asset ${asset.id}: ${versionError?.message ?? versionError}`,
      );
      return JobStatus.Failed;
    }
    if (versionId && !version) {
      return JobStatus.Skipped;
    }
    if (version) {
      if (version.status === 'ready') {
        return JobStatus.Skipped;
      }
      return this.renderVideoVersion(
        version,
        { ...thumbnailAsset, files: asset.files },
        config,
        run,
        asset.originalPath,
      );
    }

    const edits = (await this.assetEditRepository.getAll(id)) as AssetEditActionItem[];
    const editedFiles = this.toExistingAssetFiles(asset.files.filter((file) => file.isEdited));
    deferJobAdoption(async () => {
      await assertPublicationSource(asset.id, asset.checksum);
      const current = await this.assetEditRepository.getAll(id);
      if (
        JSON.stringify(current) !== JSON.stringify(edits) ||
        (await this.assetEditRepository.getRequestedVideoVersion(id))
      ) {
        throw new Error('Video edit changed before publication');
      }
    });

    if (edits.length === 0) {
      if (run && !(await run.validate())) {
        return JobStatus.Skipped;
      }
      await this.syncFiles(editedFiles, []);
      const generated = await this.generateVideoThumbnails(thumbnailAsset, config, {
        sidecarOriginal: asset.originalPath,
      });
      await this.syncFiles(
        this.toExistingAssetFiles(asset.files.filter((file) => !file.isEdited && this.isVideoThumbnailFile(file.type))),
        generated.files,
      );
      await publishJobResult(() =>
        this.assetRepository
          .update({
            id: asset.id,
            thumbhash: generated.thumbhash,
            duration: Math.round(format.duration * 1000),
            ...generated.fullsizeDimensions,
          })
          .then(() => {}),
      );
      return JobStatus.Success;
    }

    const output = attemptOutputPath(this.getEditedEncodedVideoPath(thumbnailAsset));

    let colorDecision: EditedMasterColorDecision;
    try {
      colorDecision = this.qualifyEditedMasterRender({
        videoStream,
        config: config.ffmpeg,
        originalPath: asset.originalPath,
        sourcePath: asset.originalPath,
        outputPaths: [output],
        derivedPaths: asset.files.map((file) => file.path),
      });
    } catch (error) {
      if (error instanceof MediaPolicyError) {
        this.logger.error(`Refusing to render an edited master for asset ${asset.id}: ${error.message}`);
        return JobStatus.Failed;
      }
      throw error;
    }

    this.storageCore.ensureFolders(output);

    const rendered = await this.transcodeEditedMaster({
      assetId: asset.id,
      input: plainOriginal,
      output,
      config: config.ffmpeg,
      edits,
      videoStream,
      audioStream,
      format,
      colorDecision,
    });
    if (!rendered) {
      run?.noteError('The edited video could not be encoded');
      return jobFailed('The edited video could not be encoded');
    }

    if (run && !(await run.validate())) {
      return JobStatus.Skipped;
    }

    await this.writeEditedMasterLineage({
      masterPath: output,
      assetId: asset.id,
      originalPath: asset.originalPath,
      checksum: asset.checksum,
      edits,
      colorDecision,
      decode: qualifySourceDecode(videoStream, config.ffmpeg),
    });

    const encodedFile: UpsertFileOptions = {
      assetId: asset.id,
      type: AssetFileType.EncodedVideo,
      path: output,
      isEdited: true,
      isProgressive: false,
      isTransparent: false,
    };

    const fullsizeDimensions = this.getVideoEditDimensions(edits, videoStream);
    const generated = await this.generateVideoThumbnails(thumbnailAsset, config, {
      sourcePath: output,
      isEdited: true,
      fullsizeDimensions,
    });
    await this.syncFiles(editedFiles, [encodedFile, ...generated.files]);

    const duration = await this.getRenderedVideoDurationMs(edits, { videoStream, audioStream, format }, output);
    await publishJobResult(() =>
      this.assetRepository
        .update({
          id: asset.id,
          thumbhash: generated.thumbhash,
          duration,
          ...fullsizeDimensions,
        })
        .then(() => {}),
    );

    return JobStatus.Success;
  }

  /** FL-39 / FL-101 / FL-102: validates provenance, decode support, and encoder pixel-format compatibility. */
  private qualifyEditedMasterRender({
    videoStream,
    config,
    originalPath,
    sourcePath,
    outputPaths,
    derivedPaths,
  }: {
    videoStream: VideoStreamInfo;
    config: ConfigFFmpegDto;
    originalPath: string;
    sourcePath: string;
    outputPaths: string[];
    derivedPaths: string[];
  }): EditedMasterColorDecision {
    for (const outputPath of outputPaths) {
      assertOriginalPreserved({ originalPath, outputPath });
    }
    assertRenderSourceIsOriginal({ originalPath, sourcePath, derivedPaths });

    const qualification = qualifySourceDecode(videoStream, config);
    assertDecodeQualified(qualification);
    const colorDecision = resolveEditedMasterColorPolicy(videoStream, config);

    if (qualification.layout && requiresFloatIntermediate(qualification.layout, qualification.transfer)) {
      const masterConfig = getEditedMasterFfmpegConfig(config, videoStream);
      selectEncoderPixelFormat({
        codec: masterConfig.targetVideoCodec,
        accel: masterConfig.accel,
        layout: qualification.layout,
        policy: colorDecision.policy,
        colorMatrix: videoStream.colorMatrix,
        range: getEditedMasterColorRange(videoStream, colorDecision),
      });
    }
    return colorDecision;
  }

  /** Renders an edited master with a single software fallback when hardware acceleration fails. */
  private async transcodeEditedMaster({
    assetId,
    input,
    output,
    config,
    edits,
    videoStream,
    audioStream,
    extraAudio,
    format,
    colorDecision,
  }: {
    assetId: string;
    input: string;
    output: string;
    config: ConfigFFmpegDto;
    edits: AssetEditActionItem[];
    videoStream: VideoStreamInfo;
    audioStream: AudioStreamInfo | undefined;
    extraAudio?: AudioStreamInfo[];
    format: VideoFormat;
    colorDecision: EditedMasterColorDecision;
  }): Promise<boolean> {
    const plan = this.getVideoEditCommandPlan(
      config,
      edits,
      videoStream,
      audioStream,
      format,
      colorDecision,
      extraAudio,
    );
    this.logVideoEditCommandPlan(assetId, plan);

    try {
      await this.mediaRepository.transcode(input, output, plan.command);
      return true;
    } catch (error: any) {
      jobSignal()?.throwIfAborted();
      const message = error?.message ?? error;
      this.logger.error(`Error occurred during video edit generation: ${message}`);

      if (plan.config.accel === TranscodeHardwareAcceleration.Disabled) {
        return false;
      }

      const fallbackPlan = this.getVideoEditSoftwareFallbackCommandPlan(
        config,
        edits,
        videoStream,
        audioStream,
        format,
        String(message),
        colorDecision,
        extraAudio,
      );
      this.logVideoEditCommandPlan(assetId, fallbackPlan);

      try {
        await this.mediaRepository.transcode(input, output, fallbackPlan.command);
        return true;
      } catch (fallbackError: any) {
        this.logger.error(
          `Error occurred during software video edit generation fallback: ${fallbackError?.message ?? fallbackError}`,
        );
        return false;
      }
    }
  }

  /** FL-39: renders one retained video version into independent master, proxy, and thumbnail artifacts. */
  private async renderVideoVersion(
    version: VideoEditVersion,
    asset: VideoThumbnailAsset & { files: Array<{ path: string; type: AssetFileType; isEdited: boolean }> },
    config: SystemConfig,
    run?: EditOperationRun,
    currentOriginalPath?: string,
  ): Promise<JobStatus> {
    if (currentOriginalPath && version.sourcePath === currentOriginalPath) {
      return this.renderVideoVersionFrom(version, asset, config, asset.originalPath, run);
    }
    return withPlainCopy(version.sourcePath, (sourcePath) =>
      this.renderVideoVersionFrom(version, asset, config, sourcePath, run),
    );
  }

  private async renderVideoVersionFrom(
    version: VideoEditVersion,
    asset: VideoThumbnailAsset & { files: Array<{ path: string; type: AssetFileType; isEdited: boolean }> },
    config: SystemConfig,
    sourcePath: string,
    run?: EditOperationRun,
  ): Promise<JobStatus> {
    const suffix = `${version.id}_${randomUUID()}`;
    const mayPublish = async () => !run || (await run.validate());
    const { dir, name } = path.parse(this.getEditedEncodedVideoPath(asset));
    const master = attemptOutputPath(path.join(dir, `${name}.${suffix}.master.mp4`));
    const proxy = attemptOutputPath(path.join(dir, `${name}.${suffix}.proxy.mp4`));
    const candidates: string[] = [];
    let published = false;

    try {
      const original = await this.mediaRepository.probe(sourcePath);
      const videoStream = original.videoStreams[0];
      if (!videoStream) {
        throw new Error('Original video metadata is unavailable');
      }

      const [audioStream, ...others] = readableAudioTracks(original.audioStreams);
      const extraAudio = others.sort((a, b) => a.index - b.index);
      const source = { ...asset, videoStream, format: original.format };
      const edits = version.recipe;

      if (edits.length === 0 && version.purpose !== 'export') {
        const originalPreview = asset.files.find((file) => file.type === AssetFileType.Preview && !file.isEdited);
        if (!(await mayPublish())) {
          return JobStatus.Skipped;
        }
        published = await this.publishVideoVersion(
          version,
          {
            files: [],
            masterPath: null,
            thumbhash: originalPreview
              ? await this.mediaRepository.generateThumbhash(originalPreview.path, {
                  colorspace: config.image.colorspace,
                  processInvalidImages: process.env.FRAMELEAF_PROCESS_INVALID_IMAGES === 'true',
                })
              : null,
            ...this.getVideoEditDimensions([], videoStream),
            duration: Math.round(original.format.duration * 1000),
          },
          run,
          candidates,
        );
        return published ? JobStatus.Success : JobStatus.Skipped;
      }

      const unreadable = original.audioStreams.length - extraAudio.length - (audioStream ? 1 : 0);
      if (unreadable > 0) {
        if (!audioStream) {
          throw new MediaPolicyError(
            MediaPolicyViolation.UnsupportedPreservation,
            'The audio of this video cannot be read; the original is preserved unchanged.',
          );
        }
        this.logger.warn(
          `Video version ${version.id} of asset ${asset.id} leaves out ${unreadable} audio track(s) that cannot be read; the original keeps them`,
        );
      }

      const colorDecision = this.qualifyEditedMasterRender({
        videoStream,
        config: config.ffmpeg,
        originalPath: version.sourcePath,
        sourcePath: version.sourcePath,
        outputPaths: [master, proxy],
        derivedPaths: asset.files.map((file) => file.path),
      });

      candidates.push(master, getEditedMasterLineagePath(master), proxy);
      this.storageCore.ensureFolders(master);

      const copySource = { edits, videoStream, audioStream, extraAudio, format: original.format };
      const metadataRotation = qualifyMetadataOnlyRotation(copySource);
      const packetCopy = !!metadataRotation || !!qualifyStreamCopyTrim(copySource);
      const dimensions = metadataRotation
        ? this.getDisplayRaster({ ...videoStream, rotation: metadataRotation.displayRotation })
        : this.getVideoEditDimensions(edits, videoStream);

      const renderMaster = async (ffmpeg: ConfigFFmpegDto) => {
        const rendered = await this.transcodeEditedMaster({
          assetId: asset.id,
          input: sourcePath,
          output: master,
          config: ffmpeg,
          edits,
          videoStream,
          audioStream,
          extraAudio,
          format: original.format,
          colorDecision,
        });
        if (!rendered) {
          throw new Error('Edited master render failed');
        }

        const masterInfo = await this.mediaRepository.probe(master);
        const masterVideo = masterInfo.videoStreams[0];
        validateVideoMaster({
          source: videoStream,
          output: masterVideo,
          dimensions,
          expectedRotation: metadataRotation?.displayRotation ?? (packetCopy ? videoStream.rotation : 0),
          colorDecision,
          packetCopy,
        });

        const masterPackets = await this.mediaRepository.probePackets(master, masterVideo.index);
        const outputVideo = packetCopy
          ? masterVideo
          : { ...masterVideo, duration: measuredVideoDuration(masterVideo, masterPackets) };
        const masterAudio = masterInfo.audioStreams.toSorted((a, b) => a.index - b.index);
        const slowest = Math.min(
          1,
          ...edits.filter(isEditAction(AssetEditAction.Speed)).map((edit) => edit.parameters.rate),
        );
        const muted = edits.some((edit) => edit.action === AssetEditAction.Audio && !!edit.parameters.muted);

        for (const [track, trackSource] of (audioStream ? [audioStream, ...extraAudio] : []).entries()) {
          validateAudioMaster({
            source: trackSource,
            output: masterAudio[track],
            outputVideo,
            muted,
            sourceGap:
              trackSource.duration && videoStream.duration
                ? (trackSource.duration - videoStream.duration) / slowest
                : 0,
          });
        }

        if (edits.every((edit) => edit.action !== AssetEditAction.Trim && edit.action !== AssetEditAction.Speed)) {
          const sourcePackets = await this.mediaRepository.probePackets(sourcePath, videoStream.index);
          const sourceCount = sourcePackets?.presentation
            ? undefined
            : (await this.mediaRepository.probe(sourcePath, { countFrames: true })).videoStreams.find(
                ({ index }) => index === videoStream.index,
              )?.frameCount;
          validateFullClipMasterTiming(videoStream, masterVideo, sourcePackets, masterPackets, sourceCount);
        }
        return masterInfo;
      };

      let masterInfo: VideoInfo;
      try {
        masterInfo = await renderMaster(config.ffmpeg);
      } catch (error) {
        // FL-2136: retry once in software when hardware encoding violates master validation invariants.
        const accelerated = config.ffmpeg.accel !== TranscodeHardwareAcceleration.Disabled;
        if (!(error instanceof MediaPolicyError) || !accelerated || packetCopy) {
          throw error;
        }
        this.logger.warn(`Video version ${version.id} is rendered again in software: ${error.message}`);
        masterInfo = await renderMaster({
          ...config.ffmpeg,
          accel: TranscodeHardwareAcceleration.Disabled,
          accelDecode: false,
        });
      }
      const masterVideo = masterInfo.videoStreams[0];

      await this.writeEditedMasterLineage({
        masterPath: master,
        assetId: asset.id,
        originalPath: version.sourcePath,
        checksum: version.sourceChecksum,
        edits,
        colorDecision,
        decode: qualifySourceDecode(videoStream, config.ffmpeg),
      });

      await this.transcodePlaybackProxy(master, proxy, masterInfo, config.ffmpeg);
      const proxyInfo = await this.mediaRepository.probe(proxy);
      if (!proxyInfo.videoStreams[0]?.width || !proxyInfo.videoStreams[0]?.height) {
        throw new Error('Video version playback proxy is invalid');
      }

      const proxyFile = {
        assetId: version.assetId,
        type: AssetFileType.EncodedVideo,
        path: proxy,
        isEdited: true,
        isProgressive: false,
        isTransparent: false,
      };
      const duration = await this.getRenderedVideoDurationMs(
        edits,
        { videoStream, audioStream, extraAudio, format: original.format },
        masterInfo,
      );

      if (version.purpose === 'export') {
        if (!(await mayPublish())) {
          return JobStatus.Skipped;
        }
        published = await this.publishVideoVersion(
          version,
          { masterPath: master, files: [proxyFile], ...dimensions, duration },
          run,
          candidates,
        );
        return published ? JobStatus.Success : JobStatus.Skipped;
      }

      const generated = await this.generateVideoThumbnails(
        { ...source, videoStream: masterVideo, format: masterInfo.format },
        config,
        { sourcePath: master, isEdited: true, fullsizeDimensions: dimensions, pathSuffix: suffix, candidates },
      );
      if (!(await mayPublish())) {
        return JobStatus.Skipped;
      }
      published = await this.publishVideoVersion(
        version,
        {
          masterPath: master,
          files: [proxyFile, ...generated.files],
          ...dimensions,
          duration,
          thumbhash: generated.thumbhash,
        },
        run,
        candidates,
      );
      return published ? JobStatus.Success : JobStatus.Skipped;
    } catch (error: any) {
      jobSignal()?.throwIfAborted();
      this.logger.error(`Video version ${version.id} render failed for asset ${asset.id}: ${error?.message ?? error}`);
      await publishJobDiagnostic(() => this.assetEditRepository.failVideoVersion(version.assetId, version.id));
      run?.noteError(error);
      return JobStatus.Failed;
    } finally {
      if (!published) {
        await Promise.all(candidates.map((candidate) => this.storageRepository.unlink(candidate)));
      }
    }
  }

  private async publishVideoVersion(
    version: VideoEditVersion,
    result: Parameters<AssetEditRepository['publishVideoVersion']>[1],
    run?: EditOperationRun,
    candidates: string[] = [],
  ): Promise<boolean> {
    let adopted = false;
    if (
      deferJobAdoption(async () => {
        const publication = await this.assetEditRepository.publishVideoVersion(version, result);
        adopted = publication.published;
        if (!adopted) {
          if (!publication.superseded) {
            throw new Error('Video version changed before publication');
          }
          if (candidates.length > 0) {
            await afterJobCommit(async () => {
              await Promise.all(candidates.map((candidate) => this.storageRepository.unlink(candidate)));
            });
          }
          return;
        }
        const { releasedPaths } = publication;
        if (releasedPaths.length > 0) {
          await this.jobRepository.queue({ name: JobName.FileDelete, data: { files: releasedPaths } });
        }
      })
    ) {
      if (run && !(await run.complete(() => (adopted ? version.assetId : null)))) {
        throw new Error('Edit operation lost its claim before publication');
      }
      return true;
    }

    const { published, releasedPaths } = await this.assetEditRepository.publishVideoVersion(version, result);
    if (releasedPaths.length > 0) {
      await this.jobRepository.queue({ name: JobName.FileDelete, data: { files: releasedPaths } });
    }
    return published;
  }

  private async transcodePlaybackProxy(input: string, output: string, master: VideoInfo, config: ConfigFFmpegDto) {
    const video = master.videoStreams[0];
    const proxyConfig = video.rotation === 0 ? config : { ...config, accelDecode: false };
    const command = BaseConfig.create(proxyConfig, this.videoInterfaces).getCommand(
      TranscodeTarget.All,
      video,
      master.audioStreams[0],
      master.format,
    );
    try {
      await this.mediaRepository.transcode(input, output, command);
    } catch (error: any) {
      jobSignal()?.throwIfAborted();
      if (proxyConfig.accel === TranscodeHardwareAcceleration.Disabled) {
        throw error;
      }
      this.logger.error(
        `Error occurred during playback proxy transcode, retrying in software: ${error?.message ?? error}`,
      );
      const software = BaseConfig.create(
        { ...proxyConfig, accel: TranscodeHardwareAcceleration.Disabled, accelDecode: false },
        this.videoInterfaces,
      ).getCommand(TranscodeTarget.All, video, master.audioStreams[0], master.format);
      await this.mediaRepository.transcode(input, output, software);
    }
  }

  private isVideoThumbnailFile(type: AssetFileType) {
    return VIDEO_THUMBNAIL_FILE_TYPES.has(type);
  }

  private toExistingAssetFiles(
    files: Array<
      Pick<ExistingAssetFile, 'id' | 'path' | 'type' | 'isEdited'> &
        Partial<Pick<ExistingAssetFile, 'physicalFileId' | 'isProgressive' | 'isTransparent'>>
    >,
  ): ExistingAssetFile[] {
    return files.map(
      (file) =>
        ({
          ...file,
          isProgressive: file.isProgressive ?? false,
          isTransparent: file.isTransparent ?? false,
        }) as ExistingAssetFile,
    );
  }

  private getEditedEncodedVideoPath(asset: ThumbnailPathEntity) {
    const { dir, ext, name } = path.parse(StorageCore.getEncodedVideoPath(asset));
    return path.join(dir, `${name}_edited${ext}`);
  }

  /** FL-39: writes the provenance sidecar beside an edited master (best-effort, non-fatal). */
  private async writeEditedMasterLineage({
    masterPath,
    assetId,
    originalPath,
    checksum,
    edits,
    colorDecision,
    decode,
  }: {
    masterPath: string;
    assetId: string;
    originalPath: string;
    checksum?: Buffer | null;
    edits: AssetEditActionItem[];
    colorDecision: EditedMasterColorDecision;
    decode?: DecodeQualification;
  }) {
    const lineage = buildEditedMasterLineage({
      sourceAssetId: assetId,
      sourceOriginalPath: originalPath,
      sourceChecksum: checksum ? checksum.toString('base64') : null,
      edits,
      color: colorDecision,
      decode,
    });

    try {
      await this.storageRepository.createOrOverwriteFile(
        getEditedMasterLineagePath(masterPath),
        serializeEditedMasterLineage(lineage),
      );
    } catch (error: any) {
      this.logger.warn(`Failed to record edited-master lineage for asset ${assetId}: ${error?.message ?? error}`);
    }

    return lineage;
  }

  // --------------------------------------------------------------------------
  // Video Edit Filter Graph & Timeline Builders
  // --------------------------------------------------------------------------

  private getVideoEditCommandPlan(
    config: ConfigFFmpegDto,
    edits: AssetEditActionItem[],
    videoStream: VideoStreamInfo,
    audioStream: AudioStreamInfo | undefined,
    format: VideoFormat,
    colorDecision: EditedMasterColorDecision,
    extraAudio: AudioStreamInfo[] = [],
  ): VideoEditCommandPlan {
    const hasCpuVideoFilters = this.hasCpuVideoEditFilters(edits) || videoStream.rotation !== 0;
    const decodeAcceleration = selectDecodeAcceleration(config, qualifySourceDecode(videoStream, config));
    const planConfig =
      config.accel === TranscodeHardwareAcceleration.Disabled || !hasCpuVideoFilters
        ? decodeAcceleration.config
        : { ...config, accelDecode: false };
    const mode =
      config.accel === TranscodeHardwareAcceleration.Disabled
        ? VideoEditAccelerationMode.Software
        : hasCpuVideoFilters
          ? VideoEditAccelerationMode.HybridHardwareEncode
          : VideoEditAccelerationMode.HardwareNative;

    return {
      command: this.getVideoEditCommand(planConfig, edits, videoStream, audioStream, format, colorDecision, extraAudio),
      config: planConfig,
      hasCpuVideoFilters,
      mode,
    };
  }

  private getVideoEditSoftwareFallbackCommandPlan(
    config: ConfigFFmpegDto,
    edits: AssetEditActionItem[],
    videoStream: VideoStreamInfo,
    audioStream: AudioStreamInfo | undefined,
    format: VideoFormat,
    fallbackReason: string,
    colorDecision: EditedMasterColorDecision,
    extraAudio: AudioStreamInfo[] = [],
  ): VideoEditCommandPlan {
    const fallbackConfig = {
      ...config,
      accel: TranscodeHardwareAcceleration.Disabled,
      accelDecode: false,
    };

    return {
      command: this.getVideoEditCommand(
        fallbackConfig,
        edits,
        videoStream,
        audioStream,
        format,
        colorDecision,
        extraAudio,
      ),
      config: fallbackConfig,
      hasCpuVideoFilters: this.hasCpuVideoEditFilters(edits),
      mode: VideoEditAccelerationMode.SoftwareFallback,
      fallbackReason,
    };
  }

  private logVideoEditCommandPlan(assetId: string, plan: VideoEditCommandPlan) {
    this.logger.debug(
      `Video edit acceleration plan: ${JSON.stringify({
        assetId,
        mode: plan.mode,
        accel: plan.config.accel,
        accelDecode: plan.config.accelDecode,
        hasCpuVideoFilters: plan.hasCpuVideoFilters,
        fallbackReason: plan.fallbackReason,
      })}`,
    );
  }

  private hasCpuVideoEditFilters(edits: AssetEditActionItem[]) {
    return edits.some((edit) => CPU_VIDEO_EDIT_ACTIONS.has(edit.action));
  }

  private getVideoEditTimeline(edits: AssetEditActionItem[], format: VideoFormat): VideoEditTimeline {
    const trim = edits.find(isEditAction(AssetEditAction.Trim));
    const knownDurationMs = Math.round(format.duration * 1000);
    const speedEdits = edits.filter(isEditAction(AssetEditAction.Speed));
    const lastSegmentEndMs = Math.max(0, ...speedEdits.map((edit) => edit.parameters.endMs ?? 0));
    const startMs = trim?.parameters.startMs ?? 0;
    const endMs = trim?.parameters.endMs ?? Math.max(knownDurationMs, lastSegmentEndMs);
    const globalSpeed = speedEdits.find(
      (edit) => edit.parameters.startMs === undefined && edit.parameters.endMs === undefined,
    );
    const intervals = this.getSpeedIntervals(edits, startMs, endMs, globalSpeed?.parameters.rate ?? 1);
    return { startMs, endMs, intervals };
  }

  private getRenderedTimelineMs(timeMs: number, timeline: VideoEditTimeline) {
    let elapsedMs = 0;
    for (const interval of timeline.intervals) {
      if (timeMs <= interval.startMs) {
        return Math.round(elapsedMs);
      }
      if (timeMs <= interval.endMs) {
        return Math.round(elapsedMs + (timeMs - interval.startMs) / interval.rate);
      }
      elapsedMs += (interval.endMs - interval.startMs) / interval.rate;
    }
    return Math.round(elapsedMs);
  }

  private getVideoEditCommand(
    config: ConfigFFmpegDto,
    edits: AssetEditActionItem[],
    videoStream: VideoStreamInfo,
    audioStream: AudioStreamInfo | undefined,
    format: VideoFormat,
    colorDecision: EditedMasterColorDecision,
    extraAudio: AudioStreamInfo[] = [],
  ): TranscodeCommand {
    const videoFilters: string[] = [];
    const audioFilters: string[] = [];
    const masterConfig = getEditedMasterFfmpegConfig(config, videoStream);
    const transcodeConfig = BaseConfig.create(masterConfig, this.videoInterfaces) as BaseConfig;
    const tracks = audioStream ? [audioStream, ...extraAudio] : [];

    // FL-39: packet-preserving right-angle rotation via display matrix when eligible.
    const metadataRotation = qualifyMetadataOnlyRotation({ edits, videoStream, audioStream, extraAudio, format });
    if (metadataRotation) {
      return this.getMetadataOnlyRotationCommand(metadataRotation, videoStream, tracks);
    }

    // FL-113: keyframe-snapped fast trim via stream copy when eligible.
    const streamCopyTrim = qualifyStreamCopyTrim({ edits, videoStream, audioStream, extraAudio, format });
    if (streamCopyTrim) {
      return this.getStreamCopyTrimCommand(streamCopyTrim, videoStream, tracks);
    }

    const inputOptions = [...transcodeConfig.getBaseInputOptions(videoStream, format)];
    let transcodeFilters = applyEditedMasterPixelFormatPolicy(
      transcodeConfig.getFilterOptions({
        ...videoStream,
        ...this.getVideoEditDimensions(edits, videoStream),
        rotation: 0,
      }),
      videoStream,
      colorDecision,
    );

    // FL-102: explicit float intermediate and encoder pixel-format plan for high-bit-depth preservation.
    const qualification = qualifySourceDecode(videoStream, config);
    let encodePlan: EncoderPixelFormatPlan | null = null;
    if (qualification.layout && requiresFloatIntermediate(qualification.layout, qualification.transfer)) {
      encodePlan = selectEncoderPixelFormat({
        codec: masterConfig.targetVideoCodec,
        accel: masterConfig.accel,
        layout: qualification.layout,
        policy: colorDecision.policy,
        colorMatrix: videoStream.colorMatrix,
        range: getEditedMasterColorRange(videoStream, colorDecision),
      });
      if (colorDecision.policy === EditedMasterColorPolicy.Preserve) {
        transcodeFilters = applyFloatEncodePixelFormat(transcodeFilters, encodePlan);
      }
    }

    const trim = edits.find(isEditAction(AssetEditAction.Trim));
    const speedEdits = edits.filter(isEditAction(AssetEditAction.Speed));
    const speedSegments = speedEdits.filter(
      (edit) => edit.parameters.startMs !== undefined && edit.parameters.endMs !== undefined,
    );
    const timeline = this.getVideoEditTimeline(edits, format);
    if (trim && speedSegments.length === 0) {
      inputOptions.push('-ss', this.msToSeconds(trim.parameters.startMs));
    }

    const globalSpeed = speedEdits.find(
      (edit) =>
        edit.parameters.startMs === undefined && edit.parameters.endMs === undefined && edit.parameters.rate !== 1,
    );
    const speedTimescale = globalSpeed || speedSegments.length > 0 ? getSpeedTimescale(videoStream) : null;

    if (globalSpeed && speedSegments.length === 0) {
      if (
        !trim &&
        audioStream &&
        typeof videoStream.duration === 'number' &&
        Number.isFinite(videoStream.duration) &&
        videoStream.duration > 0 &&
        Number.isFinite(format.duration) &&
        format.duration > videoStream.duration
      ) {
        videoFilters.push(
          `tpad=stop_mode=clone:stop_duration=${this.roundFilterNumber(format.duration - videoStream.duration)}`,
        );
      }
      videoFilters.push(
        ...(speedTimescale ? [`settb=1/${speedTimescale}`] : []),
        `setpts=${this.roundFilterNumber(1 / globalSpeed.parameters.rate)}*PTS`,
      );
      audioFilters.push(...this.getAudioTempoFilters(globalSpeed.parameters.rate));
    }

    if (this.needsDisplayRaster(edits, videoStream)) {
      const { width, height } = this.getDisplayRaster(videoStream);
      videoFilters.push(`scale=${this.toEvenDimension(width)}:${this.toEvenDimension(height)}`, 'setsar=1');
    }

    const crop = edits.find(isEditAction(AssetEditAction.Crop));
    if (crop) {
      const { x, y, width, height } = crop.parameters;
      videoFilters.push(`crop=${this.toEvenDimension(width)}:${this.toEvenDimension(height)}:${x}:${y}`);
    }

    const rotate = edits.find(isEditAction(AssetEditAction.Rotate));
    if (rotate) {
      switch (rotate.parameters.angle) {
        case 90: {
          videoFilters.push('transpose=1');
          break;
        }
        case 180: {
          videoFilters.push('transpose=1', 'transpose=1');
          break;
        }
        case 270: {
          videoFilters.push('transpose=2');
          break;
        }
      }
    }

    const straighten = edits.find(isEditAction(AssetEditAction.Straighten));
    if (straighten && straighten.parameters.angle !== 0) {
      videoFilters.push(`rotate=${this.roundFilterNumber(straighten.parameters.angle)}*PI/180:fillcolor=black`);
      const { width, height } = this.getVideoEditDimensions(edits, videoStream);
      const cover = straightenScale(width, height, straighten.parameters.angle);
      if (straighten.parameters.fill && cover > 1) {
        videoFilters.push(
          `scale=trunc(iw*${this.roundFilterNumber(cover)}/2)*2:trunc(ih*${this.roundFilterNumber(cover)}/2)*2`,
          `crop=${width}:${height}`,
          'setsar=1',
        );
      }
    }

    for (const edit of edits) {
      if (edit.action === AssetEditAction.Mirror) {
        videoFilters.push(edit.parameters.axis === 'horizontal' ? 'hflip' : 'vflip');
      }
    }

    const stabilize = edits.find(isEditAction(AssetEditAction.Stabilize));
    if (stabilize?.parameters.enabled) {
      videoFilters.push('deshake');
      if (stabilize.parameters.cropEdges) {
        const { width, height } = this.getVideoEditDimensions(edits, videoStream);
        videoFilters.push('crop=trunc(iw*0.96/2)*2:trunc(ih*0.96/2)*2', `scale=${width}:${height}`, 'setsar=1');
      }
    }

    if (edits.some((edit) => edit.action === AssetEditAction.AutoEnhance && edit.parameters.enabled)) {
      videoFilters.push('eq=contrast=1.08:saturation=1.08:gamma=1.02');
    }

    const adjust = edits.find(isEditAction(AssetEditAction.Adjust));
    if (adjust) {
      videoFilters.push(
        ...(adjust.parameters.model === VideoAdjustModel.Develop
          ? videoDevelopFilters(adjust.parameters)
          : this.getAdjustmentFilters(adjust.parameters)),
      );
    }

    for (const edit of edits) {
      if (edit.action !== AssetEditAction.Filter && edit.action !== AssetEditAction.Effect) {
        continue;
      }
      const filter = this.getLookFilter(edit.parameters.name, edit.parameters.intensity);
      if (filter) {
        videoFilters.push(filter);
      }
    }

    const overlays = edits.filter(isEditAction(AssetEditAction.TextOverlay));
    const outputDimensions = overlays.length > 0 ? this.getVideoEditDimensions(edits, videoStream) : null;
    for (const overlay of overlays) {
      videoFilters.push(this.getTextOverlayFilter(overlay.parameters, timeline, outputDimensions!));
    }

    videoFilters.push(...transcodeFilters);

    const audioEdit = edits.find(isEditAction(AssetEditAction.Audio));
    const muted = !!audioEdit?.parameters.muted;
    if (audioEdit?.parameters.volume !== undefined && !muted) {
      audioFilters.push(`volume=${this.roundFilterNumber(audioEdit.parameters.volume)}`);
      if (audioEdit.parameters.limit && audioEdit.parameters.volume > 1) {
        audioFilters.push('alimiter=limit=0.98');
      }
    }

    let outputOptions = [
      ...transcodeConfig.getBaseOutputOptions(TranscodeTarget.All, videoStream, muted ? undefined : audioStream),
    ];
    if (!muted) {
      outputOptions.push(...extraAudio.flatMap((track) => ['-map', `0:${track.index}`]));
    }

    const audioPolicy = applyEditedMasterAudioPolicy(outputOptions, {
      audioStream,
      extraAudio,
      hasAudioFilters: audioFilters.length > 0 || speedSegments.length > 0,
      muted,
    });

    if (speedSegments.length > 0) {
      const { filters, maps } = this.getSegmentedSpeedFilterGraph(
        timeline.intervals,
        videoStream,
        muted ? [] : tracks,
        videoFilters,
        audioFilters,
        speedTimescale,
      );
      outputOptions.push('-filter_complex', filters);
      outputOptions = this.replaceOutputMaps(outputOptions, maps);
    } else if (trim) {
      outputOptions.unshift('-t', this.msToSeconds(trim.parameters.endMs - trim.parameters.startMs));
    }

    if (speedSegments.length === 0 && videoFilters.length > 0) {
      outputOptions.push('-vf', videoFilters.join(','));
    }

    if (muted) {
      outputOptions.push('-an');
    } else if (speedSegments.length === 0 && audioFilters.length > 0) {
      outputOptions.push('-filter:a', audioFilters.join(','));
    }

    outputOptions.push(
      ...transcodeConfig.getPresetOptions(),
      ...transcodeConfig.getOutputThreadOptions(),
      ...transcodeConfig.getBitrateOptions(),
      ...audioPolicy.args,
      ...(encodePlan?.args ?? []),
      ...getEditedMasterTimingArgs(
        speedTimescale ? { timeBase: speedTimescale, timeBaseRational: { num: 1, den: speedTimescale } } : videoStream,
      ),
      ...getEditedMasterColorArgs(
        videoStream,
        colorDecision,
        colorDecision.policy === EditedMasterColorPolicy.Preserve ? (encodePlan?.statedRange ?? null) : null,
      ),
    );

    return {
      inputOptions,
      outputOptions,
      twoPass: false,
      progress: { frameCount: videoStream.frameCount, percentInterval: 10 },
    };
  }

  private getMetadataOnlyRotationCommand(
    rotation: { angle: number; displayRotation: number },
    videoStream: VideoStreamInfo,
    tracks: AudioStreamInfo[],
  ): TranscodeCommand {
    const outputOptions = ['-c', 'copy', '-map', `0:${videoStream.index}`, '-map_metadata', '-1'];
    for (const track of tracks) {
      outputOptions.push('-map', `0:${track.index}`);
    }
    outputOptions.push('-movflags', 'faststart');

    return {
      inputOptions: ['-display_rotation', String(rotation.displayRotation)],
      outputOptions,
      twoPass: false,
      progress: { frameCount: videoStream.frameCount, percentInterval: 10 },
    };
  }

  private getStreamCopyTrimCommand(
    trim: { startMs: number; endMs: number },
    videoStream: VideoStreamInfo,
    tracks: AudioStreamInfo[],
  ): TranscodeCommand {
    const outputOptions = [
      '-t',
      this.msToSeconds(trim.endMs - trim.startMs),
      '-c',
      'copy',
      '-map',
      `0:${videoStream.index}`,
      '-map_metadata',
      '-1',
    ];
    for (const track of tracks) {
      outputOptions.push('-map', `0:${track.index}`);
    }
    outputOptions.push('-avoid_negative_ts', 'make_zero', '-movflags', 'faststart');

    return {
      inputOptions: ['-ss', this.msToSeconds(trim.startMs)],
      outputOptions,
      twoPass: false,
      progress: { frameCount: videoStream.frameCount, percentInterval: 10 },
    };
  }

  private getSegmentedSpeedFilterGraph(
    intervals: SpeedInterval[],
    videoStream: VideoStreamInfo,
    tracks: AudioStreamInfo[],
    videoFilters: string[],
    audioFilters: string[],
    timescale: number | null,
  ) {
    const filters: string[] = [];
    const suffix = (track: number) => (track === 0 ? '' : `t${track}`);

    for (const [index, interval] of intervals.entries()) {
      const start = this.msToSeconds(interval.startMs);
      const end = this.msToSeconds(interval.endMs);
      filters.push(
        `[0:${videoStream.index}]trim=start=${start}:end=${end},${timescale ? `settb=1/${timescale},` : ''}setpts=${this.roundFilterNumber(1 / interval.rate)}*(PTS-STARTPTS)[v${index}]`,
      );

      const tempoFilters = interval.rate === 1 ? [] : this.getAudioTempoFilters(interval.rate);
      for (const [track, { index: stream }] of tracks.entries()) {
        filters.push(
          `[0:${stream}]atrim=start=${start}:end=${end},asetpts=PTS-STARTPTS${tempoFilters.length > 0 ? `,${tempoFilters.join(',')}` : ''}[a${index}${suffix(track)}]`,
        );
      }
    }

    const concatInput = intervals
      .map((_, index) => `[v${index}]${tracks.map((_, track) => `[a${index}${suffix(track)}]`).join('')}`)
      .join('');
    const videoLabel = videoFilters.length > 0 ? 'vconcat' : 'vout';
    const audioLabel = audioFilters.length > 0 ? 'aconcat' : 'aout';
    const audioLabels = tracks.map((_, track) => `[${audioLabel}${suffix(track)}]`).join('');
    filters.push(`${concatInput}concat=n=${intervals.length}:v=1:a=${tracks.length}[${videoLabel}]${audioLabels}`);

    if (videoFilters.length > 0) {
      filters.push(`[${videoLabel}]${videoFilters.join(',')}[vout]`);
    }
    if (audioFilters.length > 0) {
      for (const track of tracks.keys()) {
        filters.push(`[${audioLabel}${suffix(track)}]${audioFilters.join(',')}[aout${suffix(track)}]`);
      }
    }

    return { filters: filters.join(';'), maps: ['[vout]', ...tracks.map((_, track) => `[aout${suffix(track)}]`)] };
  }

  private getSpeedIntervals(
    edits: AssetEditActionItem[],
    startMs: number,
    endMs: number,
    baseRate = 1,
  ): SpeedInterval[] {
    const speedSegments = edits
      .filter(isEditAction(AssetEditAction.Speed))
      .filter((edit) => edit.parameters.startMs !== undefined && edit.parameters.endMs !== undefined)
      .sort((a, b) => a.parameters.startMs! - b.parameters.startMs!);

    const intervals: SpeedInterval[] = [];
    let cursorMs = startMs;
    for (const segment of speedSegments) {
      const segmentStartMs = clamp(segment.parameters.startMs!, startMs, endMs);
      const segmentEndMs = clamp(segment.parameters.endMs!, startMs, endMs);
      if (segmentEndMs <= segmentStartMs) {
        continue;
      }
      if (segmentStartMs > cursorMs) {
        intervals.push({ startMs: cursorMs, endMs: segmentStartMs, rate: baseRate });
      }
      intervals.push({ startMs: segmentStartMs, endMs: segmentEndMs, rate: segment.parameters.rate });
      cursorMs = segmentEndMs;
    }

    if (cursorMs < endMs) {
      intervals.push({ startMs: cursorMs, endMs, rate: baseRate });
    }
    return intervals;
  }

  private replaceOutputMaps(outputOptions: string[], maps: string[]) {
    const filteredOptions: string[] = [];
    for (let index = 0; index < outputOptions.length; index++) {
      if (outputOptions[index] === '-map') {
        index++;
        continue;
      }
      filteredOptions.push(outputOptions[index]);
    }
    return [...filteredOptions, ...maps.flatMap((map) => ['-map', map])];
  }

  private getAdjustmentFilters(adjust: Extract<AssetEditActionItem, { action: AssetEditAction.Adjust }>['parameters']) {
    const filters: string[] = [];
    const eqOptions: string[] = [];

    if (adjust.brightness) {
      eqOptions.push(`brightness=${this.roundFilterNumber(adjust.brightness / 100)}`);
    }
    if (adjust.contrast) {
      eqOptions.push(`contrast=${this.roundFilterNumber(1 + adjust.contrast / 100)}`);
    }
    if (adjust.saturation) {
      eqOptions.push(`saturation=${this.roundFilterNumber(1 + adjust.saturation / 100)}`);
    }
    if (adjust.highlights || adjust.shadows || adjust.whitePoint || adjust.blackPoint || adjust.hdr) {
      const gamma =
        1 +
        ((adjust.shadows ?? 0) -
          (adjust.highlights ?? 0) +
          (adjust.hdr ?? 0) +
          (adjust.blackPoint ?? 0) -
          (adjust.whitePoint ?? 0)) /
          500;
      eqOptions.push(`gamma=${this.roundFilterNumber(gamma)}`);
    }
    if (eqOptions.length > 0) {
      filters.push(`eq=${eqOptions.join(':')}`);
    }

    const warmth = adjust.warmth ?? 0;
    const tint = adjust.tint ?? 0;
    const skinTone = adjust.skinTone ?? 0;
    const blueTone = adjust.blueTone ?? 0;
    if (warmth || tint || skinTone || blueTone) {
      filters.push(
        `colorbalance=rm=${this.roundFilterNumber((warmth + skinTone) / 350)}:gm=${this.roundFilterNumber(tint / 350)}:bm=${this.roundFilterNumber((blueTone - warmth) / 350)}`,
      );
    }

    if (adjust.vignette) {
      filters.push(`vignette=angle=${this.roundFilterNumber((Math.PI / 4) * (Math.abs(adjust.vignette) / 100))}`);
    }

    return filters;
  }

  private getLookFilter(name: string, intensity = 100) {
    const amount = clamp(intensity / 100, 0, 1);
    switch (name.trim().toLowerCase()) {
      case 'vivid': {
        return `eq=saturation=${this.roundFilterNumber(1 + 0.3 * amount)}:contrast=${this.roundFilterNumber(1 + 0.12 * amount)}`;
      }
      case 'warm': {
        return `colorbalance=rm=${this.roundFilterNumber(0.12 * amount)}:bm=${this.roundFilterNumber(-0.1 * amount)}`;
      }
      case 'cool': {
        return `colorbalance=rm=${this.roundFilterNumber(-0.08 * amount)}:bm=${this.roundFilterNumber(0.12 * amount)}`;
      }
      case 'black_white':
      case 'black-and-white':
      case 'black and white':
      case 'bw': {
        return 'hue=s=0';
      }
      case 'fade': {
        return `eq=contrast=${this.roundFilterNumber(1 - 0.18 * amount)}:saturation=${this.roundFilterNumber(1 - 0.25 * amount)}`;
      }
      case 'vignette': {
        return `vignette=angle=${this.roundFilterNumber((Math.PI / 4) * amount)}`;
      }
      default: {
        return null;
      }
    }
  }

  private getTextOverlayFilter(
    parameters: Extract<AssetEditActionItem, { action: AssetEditAction.TextOverlay }>['parameters'],
    timeline: VideoEditTimeline,
    output: ImageDimensions,
  ) {
    const color = parameters.color.replace('#', '0x');
    const escapedComma = `${String.fromCodePoint(92)},`;
    const startMs =
      parameters.startMs === undefined ? undefined : this.getRenderedTimelineMs(parameters.startMs, timeline);
    const endMs = parameters.endMs === undefined ? undefined : this.getRenderedTimelineMs(parameters.endMs, timeline);
    const enable =
      startMs !== undefined && endMs !== undefined
        ? `:enable='between(t${escapedComma}${this.msToSeconds(startMs)}${escapedComma}${this.msToSeconds(endMs)})'`
        : '';
    const { x, y } = parameters.position
      ? this.getTextOverlayAnchor(parameters.position)
      : { x: `w*${this.roundFilterNumber(parameters.x)}`, y: `h*${this.roundFilterNumber(parameters.y)}` };
    const shadow = parameters.shadow
      ? `:shadowcolor=black@0.7:shadowx=0:shadowy=${Math.max(1, Math.round(output.height / 360))}`
      : '';
    return `drawtext=text='${this.escapeFfmpegText(parameters.text)}':x=${x}:y=${y}:fontsize=h*${this.roundFilterNumber(parameters.size)}:fontcolor=${color}${shadow}${enable}`;
  }

  private getTextOverlayAnchor(position: TextOverlayPosition) {
    const margin = 'w*0.04';
    const column = position.endsWith('left') ? 0 : position.endsWith('right') ? 2 : 1;
    const row = position.startsWith('top') ? 0 : position.startsWith('bottom') ? 2 : 1;
    return {
      x: [margin, '(w-text_w)/2', `w-text_w-${margin}`][column],
      y: [margin, '(h-text_h)/2', `h-text_h-${margin}`][row],
    };
  }

  /** FL-2136: normalizes non-square-pixel video to display raster before spatial edit filters. */
  private needsDisplayRaster(edits: AssetEditActionItem[], { codedWidth, width }: VideoStreamInfo) {
    return !!codedWidth && codedWidth !== width && edits.some(({ action }) => DISPLAY_RASTER_EDIT_ACTIONS.has(action));
  }

  private getDisplayRaster({ width, height, rotation }: VideoStreamInfo): ImageDimensions {
    return Math.abs(rotation) === 90 ? { width: height, height: width } : { width, height };
  }

  private getVideoEditDimensions(edits: AssetEditActionItem[], videoStream: VideoStreamInfo): ImageDimensions {
    let { width, height } = this.getDisplayRaster(videoStream);
    if (this.needsDisplayRaster(edits, videoStream)) {
      [width, height] = [this.toEvenDimension(width), this.toEvenDimension(height)];
    }

    const crop = edits.find(isEditAction(AssetEditAction.Crop));
    if (crop) {
      width = this.toEvenDimension(crop.parameters.width);
      height = this.toEvenDimension(crop.parameters.height);
    }

    const rotate = edits.find(isEditAction(AssetEditAction.Rotate));
    if (rotate && SWAP_DIMENSION_ROTATION_ANGLES.has(rotate.parameters.angle)) {
      [width, height] = [height, width];
    }

    return { width, height };
  }

  private async getRenderedVideoDurationMs(
    edits: AssetEditActionItem[],
    source: {
      videoStream: VideoStreamInfo;
      audioStream?: AudioStreamInfo;
      extraAudio?: AudioStreamInfo[];
      format: VideoFormat;
    },
    output: string | VideoInfo,
  ): Promise<number> {
    if (qualifyStreamCopyTrim({ edits, ...source })) {
      const info = typeof output === 'string' ? await this.mediaRepository.probe(output) : output;
      const probed = Math.round((info.format.duration ?? 0) * 1000);
      if (probed > 0) {
        return probed;
      }
    }
    return this.getVideoEditDurationMs(edits, source.format);
  }

  private getVideoEditDurationMs(edits: AssetEditActionItem[], format: VideoFormat) {
    const timeline = this.getVideoEditTimeline(edits, format);
    return Math.round(
      timeline.intervals.reduce(
        (durationMs, interval) => durationMs + (interval.endMs - interval.startMs) / interval.rate,
        0,
      ),
    );
  }

  private getAudioTempoFilters(rate: number) {
    const filters: string[] = [];
    let remaining = rate;
    while (remaining < 0.5) {
      filters.push('atempo=0.5');
      remaining /= 0.5;
    }
    while (remaining > 2) {
      filters.push('atempo=2');
      remaining /= 2;
    }
    filters.push(`atempo=${this.roundFilterNumber(remaining)}`);
    return filters;
  }

  private escapeFfmpegText(value: string) {
    const escape = String.fromCodePoint(92);
    return value
      .replaceAll(escape, () => escape + escape)
      .replaceAll(':', () => `${escape}:`)
      .replaceAll("'", () => `${escape}'`)
      .replaceAll(',', () => `${escape},`);
  }

  /**
   * FL-93: formats filter time arguments using exact rational expansion to microsecond precision
   * with pinned half-away-from-zero rounding.
   */
  private msToSeconds(milliseconds: number) {
    return toDisplaySeconds(rational(Math.round(milliseconds * 1000), 1_000_000), FILTER_DECIMAL_PLACES);
  }

  private roundFilterNumber(value: number) {
    return Number(value.toFixed(FILTER_DECIMAL_PLACES)).toString();
  }

  private toEvenDimension(value: number) {
    return Math.max(2, value - (value % 2));
  }

  // --------------------------------------------------------------------------
  // Log Color Conversion, 360° Stitching & Transcode Policy Helpers
  // --------------------------------------------------------------------------

  /** FL-1285: attaches a Rec.709 LUT conversion to detected Log video streams (best-effort). */
  private async attachLogConversion(
    filePath: string,
    videoStream: VideoStreamInfo,
    sidecarOriginal: string | null = filePath,
  ): Promise<VideoStreamInfo> {
    if (videoStream.logConversion || isHdrTransfer(videoStream.colorTransfer)) {
      return videoStream;
    }
    try {
      const readTags = async () => {
        try {
          return await this.metadataRepository.readLogVideoTags(filePath);
        } catch (error) {
          this.logger.debug(`Could not read camera tags of ${filePath} for Log detection: ${error}`);
          return null;
        }
      };

      const [container, tags, djiColorMode] = await Promise.all([
        this.mediaRepository.readContainerLogSignals(filePath),
        readTags(),
        sidecarOriginal ? this.readDjiColorMode(sidecarOriginal) : null,
      ]);

      const detection = detectLogVideo({
        colorPrimaries: videoStream.colorPrimaries,
        colorTransfer: videoStream.colorTransfer,
        colorMatrix: videoStream.colorMatrix,
        ...container,
        djiColorMode,
        tags,
      });
      if (!detection) {
        return videoStream;
      }

      let colorRange = videoStream.colorRange;
      if (colorRange === undefined) {
        try {
          const probed = await this.mediaRepository.probe(filePath);
          colorRange = probed?.videoStreams?.find((stream) => stream.index === videoStream.index)?.colorRange ?? null;
        } catch {
          colorRange = null;
        }
      }
      const inputRange = colorRange === 'pc' ? 'pc' : 'tv';
      const vendored = detection.vendoredLut;
      const lutPath = vendored
        ? await this.mediaRepository.ensureColorLut(getVendoredLutFileName(vendored), () => readVendoredLut(vendored))
        : await this.mediaRepository.ensureColorLut(getLogLutFileName(detection.profile, inputRange), () =>
            buildLogLut(detection.profile, inputRange),
          );

      if (!isSafeFilterPath(lutPath)) {
        this.logger.warn(`Not converting Log video ${filePath}: the LUT folder ${lutPath} cannot be used in ffmpeg`);
        return videoStream;
      }

      const label = vendored ? VENDORED_LUTS[vendored].label : getLogProfileLabel(detection.profile);
      this.logger.log(
        `${filePath} is ${label} Log video (${detection.signal}, ${detection.confidence} confidence); converting to Rec.709`,
      );

      let inputMatrix: 'bt709' | 'bt2020' = detection.profile.curve === 'apple-log' ? 'bt2020' : 'bt709';
      if (videoStream.colorMatrix === ColorMatrix.Bt709) {
        inputMatrix = 'bt709';
      } else if (videoStream.colorMatrix === ColorMatrix.Bt2020Nc || videoStream.colorMatrix === ColorMatrix.Bt2020C) {
        inputMatrix = 'bt2020';
      }

      return { ...videoStream, logConversion: { label, lutPath, inputMatrix, inputRange } };
    } catch (error) {
      executionSignal()?.throwIfAborted();
      this.logger.warn(`Could not check whether ${filePath} is Log video: ${error}`);
      return videoStream;
    }
  }

  /** FL-1285: extracts `color_md` from a sibling DJI `.SRT` telemetry sidecar if present. */
  private async readDjiColorMode(originalPath: string): Promise<string | null> {
    for (const candidate of getDjiSrtCandidates(originalPath)) {
      try {
        const head = await this.storageRepository.readFile(candidate, {
          buffer: Buffer.alloc(DJI_SRT_HEAD_BYTES),
          length: DJI_SRT_HEAD_BYTES,
          position: 0,
        });
        if (Buffer.isBuffer(head)) {
          return parseDjiSrtColorMode(head.toString('utf8'));
        }
      } catch {
        // Sidecar absent under this candidate name.
      }
    }
    return null;
  }

  private withSoftwareDecodeForLog(ffmpeg: ConfigFFmpegDto, assetId: string): ConfigFFmpegDto {
    if (!ffmpeg.accelDecode) {
      return ffmpeg;
    }
    this.logger.debug(`Asset ${assetId}: decoding in software for the Log to Rec.709 conversion`);
    return { ...ffmpeg, accelDecode: false };
  }

  private getTranscodeTarget(
    config: ConfigFFmpegDto,
    videoStream: VideoStreamInfo,
    audioStream?: AudioStreamInfo,
  ): TranscodeTarget {
    const isAudioTranscodeRequired = this.isAudioTranscodeRequired(config, audioStream);
    const isVideoTranscodeRequired = this.isVideoTranscodeRequired(config, videoStream);

    if (isAudioTranscodeRequired && isVideoTranscodeRequired) {
      return TranscodeTarget.All;
    }
    if (isAudioTranscodeRequired) {
      return TranscodeTarget.Audio;
    }
    if (isVideoTranscodeRequired) {
      return TranscodeTarget.Video;
    }
    return TranscodeTarget.None;
  }

  private getStitchedTranscodeTarget(config: ConfigFFmpegDto, audioStream?: AudioStreamInfo): TranscodeTarget {
    const audioRequired =
      !!audioStream &&
      (this.isAudioTranscodeRequired(config, audioStream) ||
        !config.acceptedAudioCodecs.includes(audioStream.codecName as AudioCodec));
    return audioRequired ? TranscodeTarget.All : TranscodeTarget.Video;
  }

  private async planVideoStitch(
    input: string,
    asset: { id: string; projectionType: string | null; make: string | null; model: string | null },
  ): Promise<VideoStitchPlan | undefined> {
    if (!isStitchedVideoProjection(asset.projectionType)) {
      return;
    }
    const { videoStreams } = await this.mediaRepository.probe(input);
    const plan = planVideoStitch({ ...asset, videoStreams });
    if (!plan) {
      this.logger.warn(
        `Asset ${asset.id} is recorded as ${asset.projectionType} 360° video, but its video tracks do not match that layout`,
      );
      return;
    }
    return plan;
  }

  private async getStitchedVideoCommand(
    input: string,
    asset: { id: string; projectionType: string | null; make: string | null; model: string | null },
    ffmpeg: ConfigFFmpegDto,
    target: TranscodeTarget,
    videoStream: VideoStreamInfo,
    audioStream?: AudioStreamInfo,
  ): Promise<TranscodeCommand | undefined> {
    const plan = await this.planVideoStitch(input, asset);
    if (!plan) {
      return;
    }
    const maxHeight =
      ffmpeg.targetResolution === 'original'
        ? undefined
        : Math.max(STITCHED_PLAYBACK_MAX_HEIGHT, Number.parseInt(ffmpeg.targetResolution) || 0);
    const size = getStitchedSize(plan, maxHeight);
    return BaseConfig.createStitched(
      { ...ffmpeg, targetResolution: 'original' },
      getStitchGraph(plan, size),
    ).getCommand(target, toStitchedStream(videoStream, plan, size), audioStream);
  }

  private isAudioTranscodeRequired(ffmpegConfig: ConfigFFmpegDto, stream?: AudioStreamInfo): boolean {
    if (!stream) {
      return false;
    }
    switch (ffmpegConfig.transcode) {
      case TranscodePolicy.Disabled: {
        return false;
      }
      case TranscodePolicy.All: {
        return true;
      }
      case TranscodePolicy.Required:
      case TranscodePolicy.Optimal:
      case TranscodePolicy.Bitrate: {
        return !ffmpegConfig.acceptedAudioCodecs.includes(stream.codecName as AudioCodec);
      }
      default: {
        throw new Error(`Unsupported transcode policy: ${ffmpegConfig.transcode}`);
      }
    }
  }

  private isVideoTranscodeRequired(ffmpegConfig: ConfigFFmpegDto, stream: VideoStreamInfo): boolean {
    const isScalingEnabled = ffmpegConfig.targetResolution !== 'original';
    const targetRes = Number.parseInt(ffmpegConfig.targetResolution);
    const isLargerThanTargetRes = isScalingEnabled && Math.min(stream.height, stream.width) > targetRes;
    const maxBitrate = this.parseBitrateToBps(ffmpegConfig.maxBitrate);
    const isLargerThanTargetBitrate = maxBitrate > 0 && stream.bitrate > maxBitrate;

    const isTargetVideoCodec = ffmpegConfig.acceptedVideoCodecs.includes(stream.codecName as VideoCodec);
    const isRequired =
      !isTargetVideoCodec ||
      !stream.pixelFormat.endsWith('420p') ||
      !!stream.logConversion ||
      !!stream.dolbyVisionReshape;

    switch (ffmpegConfig.transcode) {
      case TranscodePolicy.Disabled: {
        return false;
      }
      case TranscodePolicy.All: {
        return true;
      }
      case TranscodePolicy.Required: {
        return isRequired;
      }
      case TranscodePolicy.Optimal: {
        return isRequired || isLargerThanTargetRes;
      }
      case TranscodePolicy.Bitrate: {
        return isRequired || isLargerThanTargetBitrate;
      }
      default: {
        throw new Error(`Unsupported transcode policy: ${ffmpegConfig.transcode}`);
      }
    }
  }

  private isRemuxRequired(ffmpegConfig: ConfigFFmpegDto, { formatName, formatLongName }: VideoFormat): boolean {
    if (ffmpegConfig.transcode === TranscodePolicy.Disabled) {
      return false;
    }
    const name =
      (formatLongName ? FORMAT_LONG_NAME_TO_CONTAINER[formatLongName] : undefined) ?? (formatName as VideoContainer);
    return name !== VideoContainer.Mp4 && !ffmpegConfig.acceptedContainers.includes(name);
  }

  isSRGB({
    colorspace,
    profileDescription,
    bitsPerSample,
  }: {
    colorspace: string | null;
    profileDescription: string | null;
    bitsPerSample: number | null;
  }): boolean {
    if (colorspace || profileDescription) {
      return [colorspace, profileDescription].some((value) => value?.toLowerCase().includes('srgb'));
    }
    if (bitsPerSample) {
      return bitsPerSample === 8;
    }
    return true;
  }

  private parseBitrateToBps(bitrateString: string) {
    const bitrateValue = Number.parseInt(bitrateString);
    if (Number.isNaN(bitrateValue)) {
      this.logger.log(`Maximum bitrate '${bitrateString} is not a number and will be ignored.`);
      return 0;
    }
    const lower = bitrateString.toLowerCase();
    if (lower.endsWith('k')) {
      return bitrateValue * 1000;
    }
    if (lower.endsWith('m')) {
      return bitrateValue * 1_000_000;
    }
    return bitrateValue;
  }

  private async shouldUseExtractedImage(extractedPathOrBuffer: string | Buffer, targetSize: number) {
    const { width, height } = await this.mediaRepository.getImageMetadata(extractedPathOrBuffer);
    return Math.min(width, height) >= targetSize;
  }

  // --------------------------------------------------------------------------
  // Generated File Sync & Physical Deduplication
  // --------------------------------------------------------------------------

  private async getSharedGeneratedFileTypes(asset: { id: string; files: AssetFile[] }): Promise<Set<AssetFileType>> {
    const shared = new Set<AssetFileType>();
    for (const file of asset.files ?? []) {
      if (file.isEdited) {
        continue;
      }
      if (!file.physicalFileId) {
        const primaryAssetId = await this.physicalFileRepository.getGeneratedPathPrimaryAssetId(file.path);
        if (primaryAssetId && primaryAssetId !== asset.id) {
          shared.add(file.type);
        }
        continue;
      }
      const physicalFile = await this.physicalFileRepository.getPhysicalFile(file.physicalFileId);
      if (physicalFile && physicalFile.canonicalAssetId !== asset.id) {
        shared.add(file.type);
      }
    }
    return shared;
  }

  private async syncFiles(oldFiles: ExistingAssetFile[], newFiles: UpsertFileOptions[]) {
    if (STAGED_FILE_JOB_NAMES.has(queueExecution.getStore()?.claim.name as JobName)) {
      await this.stageGeneratedFiles(oldFiles, newFiles);
      return;
    }

    const toUpsert: UpsertFileOptions[] = [];
    const pathsToDelete: string[] = [];
    const toDelete = new Set(oldFiles);
    const existingBySlot = new Map<string, ExistingAssetFile>();
    for (const file of oldFiles) {
      const slot = assetFileSlotKey(file);
      if (!existingBySlot.has(slot)) {
        existingBySlot.set(slot, file);
      }
    }

    for (const inputFile of newFiles) {
      const { file: newFile, pathToDelete } = await this.applyPhysicalDeduplicationToGeneratedFile(inputFile);
      if (pathToDelete) {
        pathsToDelete.push(pathToDelete);
      }
      const existingFile = existingBySlot.get(assetFileSlotKey(newFile));
      if (existingFile) {
        toDelete.delete(existingFile);
      }

      if (
        existingFile?.path !== newFile.path ||
        existingFile.isProgressive !== newFile.isProgressive ||
        existingFile.isTransparent !== newFile.isTransparent ||
        (existingFile.renditionIdentity ?? null) !== (newFile.renditionIdentity ?? null)
      ) {
        toUpsert.push(newFile);
        if (existingFile && existingFile.path !== newFile.path) {
          this.logger.debug(
            `Deleting old ${newFile.type} image for asset ${newFile.assetId} in favor of a replacement`,
          );
          pathsToDelete.push(existingFile.path);
        }
      }
    }

    if (toUpsert.length > 0) {
      await this.assetRepository.upsertFiles(toUpsert);
    }

    if (toDelete.size > 0) {
      const toDeleteArray = [...toDelete];
      for (const file of toDeleteArray) {
        pathsToDelete.push(file.path);
      }
      await this.assetRepository.deleteFiles(toDeleteArray);
    }

    if (pathsToDelete.length > 0) {
      const variantPaths = (await this.assetFileRepository.getVariantPathsByAssetFilePaths(pathsToDelete)) ?? [];
      const allPaths = [...new Set([...pathsToDelete, ...variantPaths])];
      await this.jobRepository.queue({ name: JobName.FileDelete, data: { files: allPaths } });
    }
  }

  /** Performs hashing and stat outside DB transactions; only accepted outputs commit inside `deferJobAdoption`. */
  private async stageGeneratedFiles(oldFiles: ExistingAssetFile[], newFiles: UpsertFileOptions[]) {
    const prepared: Array<{
      file: UpsertFileOptions;
      physical: { id: string; checksum: Buffer; size: number; type: PhysicalFileType } | undefined;
    }> = [];
    const discarded: string[] = [];

    for (const input of newFiles) {
      const original = await this.physicalFileRepository.getOriginalPhysicalFile(input.assetId);
      const canonical =
        !input.isEdited && original?.canonicalAssetId !== input.assetId
          ? await this.physicalFileRepository.getCanonicalGeneratedFile(
              input.assetId,
              input.type,
              input.renditionIdentity,
            )
          : undefined;
      if (canonical) {
        prepared.push({ file: { ...input, path: canonical.path, physicalFileId: canonical.id }, physical: undefined });
        if (input.path !== canonical.path) {
          discarded.push(input.path);
        }
      } else {
        const physical =
          !input.isEdited && original?.canonicalAssetId === input.assetId
            ? {
                id: randomUUID(),
                checksum: await this.cryptoRepository.hashFile(input.path),
                size: (await this.storageRepository.stat(input.path)).size,
                type: this.toPhysicalFileType(input.type),
              }
            : undefined;
        prepared.push({ file: { ...input, physicalFileId: physical?.id ?? null }, physical });
      }
    }

    const retained = new Set(prepared.map(({ file }) => file.path));
    const replacedSlots = new Set(prepared.map(({ file }) => assetFileSlotKey(file)));
    const obsolete = oldFiles.filter((file) => !retained.has(file.path));

    deferJobAdoption(async (tx) => {
      for (const { file, physical } of prepared) {
        if (physical) {
          await sql`insert into physical_file(id, type, checksum, "sizeInBytes", path, "canonicalAssetId")
            values (${physical.id}::uuid, ${physical.type}, ${physical.checksum}, ${physical.size}, ${file.path}, ${file.assetId}::uuid)
            on conflict (path) do nothing`.execute(tx);
        }
        await sql`insert into asset_file("assetId", type, path, "isEdited", "isProgressive", "isTransparent", "physicalFileId", "renditionIdentity")
          values (${file.assetId}::uuid, ${file.type}, ${file.path}, ${file.isEdited}, ${file.isProgressive}, ${file.isTransparent}, ${file.physicalFileId}::uuid, ${file.renditionIdentity ?? null})
          on conflict ("assetId", type, "isEdited") do update set path = excluded.path,
            "isProgressive" = excluded."isProgressive", "isTransparent" = excluded."isTransparent",
            "physicalFileId" = excluded."physicalFileId", "renditionIdentity" = excluded."renditionIdentity"`.execute(
          tx,
        );
      }
      for (const file of obsolete) {
        if (!replacedSlots.has(assetFileSlotKey(file))) {
          await sql`delete from asset_file where id = ${file.id}::uuid and type = ${file.type}
            and "isEdited" = ${file.isEdited} and path = ${file.path}`.execute(tx);
        }
      }
    });

    const paths = [...discarded, ...obsolete.map((file) => file.path)];
    if (paths.length > 0) {
      const obsoletePaths = obsolete.map((file) => file.path);
      const variantPaths =
        obsoletePaths.length > 0
          ? ((await this.assetFileRepository.getVariantPathsByAssetFilePaths(obsoletePaths)) ?? [])
          : [];
      const allPaths = [...new Set([...paths, ...variantPaths])];
      await this.jobRepository.collectFollowups(() =>
        this.jobRepository.queue({ name: JobName.FileDelete, data: { files: allPaths } }),
      );
    }
  }

  /**
   * FL-1031: generate sibling JPEG XL variants (`<path>.jxl`) for preview/thumbnail files when enabled,
   * recording each variant in `asset_file_variant`.
   */
  private async generateJxlVariantsForFiles(files: UpsertFileOptions[], config: SystemConfig): Promise<void> {
    const staged = STAGED_FILE_JOB_NAMES.has(queueExecution.getStore()?.claim.name as JobName);
    const created: Array<{ assetFilePath: string; path: string; size: number; sourceSize: number }> = [];

    for (const file of files) {
      executionSignal()?.throwIfAborted();
      const enabled =
        (file.type === AssetFileType.Preview && Boolean(config.image.preview.jxlVariant)) ||
        (file.type === AssetFileType.Thumbnail && Boolean(config.image.thumbnail.jxlVariant));
      if (!enabled) {
        continue;
      }

      const quality =
        file.type === AssetFileType.Preview ? config.image.preview.quality : config.image.thumbnail.quality;
      const encoded = await encodeJxlVariant(file.path, { quality, targetPath: jxlVariantPath(file.path) });
      if (encoded) {
        created.push({
          assetFilePath: file.path,
          path: encoded.path,
          size: encoded.size,
          sourceSize: encoded.sourceSize,
        });
      }
    }

    if (created.length === 0) {
      return;
    }

    if (staged) {
      deferJobAdoption(async (tx) => {
        for (const variant of created) {
          await sql`
            INSERT INTO public.asset_file_variant ("assetFileId", format, path, size, "sourceSize")
            SELECT af.id, ${JXL_VARIANT_FORMAT}, ${variant.path}, ${variant.size}, ${variant.sourceSize}
            FROM public.asset_file af
            WHERE af.path = ${variant.assetFilePath}
            ON CONFLICT ("assetFileId", format) DO UPDATE
            SET path = EXCLUDED.path,
                size = EXCLUDED.size,
                "sourceSize" = EXCLUDED."sourceSize",
                "updatedAt" = now()
          `.execute(tx);
        }
      });
    } else {
      for (const variant of created) {
        await this.assetFileRepository.upsertVariantByAssetFilePath({
          assetFilePath: variant.assetFilePath,
          format: JXL_VARIANT_FORMAT,
          path: variant.path,
          size: variant.size,
          sourceSize: variant.sourceSize,
        });
      }
    }
  }

  /**
   * FL-1031: on nightly cleanup, delete JPEG XL variants whose setting is turned off, and during
   * quiet hours backfill existing preview/thumbnail files that are missing a JPEG XL variant.
   */
  @OnEvent({ name: 'NightlyDatabaseCleanup', workers: [FrameleafWorker.Microservices] })
  async handleNightlyJxlVariants(): Promise<void> {
    const config = await this.getConfig({ withCache: false });
    const previewOn = Boolean(config.image.preview.jxlVariant);
    const thumbnailOn = Boolean(config.image.thumbnail.jxlVariant);

    // 1. Clean up variants for any type whose setting is off.
    const disabledTypes: AssetFileType[] = [];
    if (!previewOn) {
      disabledTypes.push(AssetFileType.Preview);
    }
    if (!thumbnailOn) {
      disabledTypes.push(AssetFileType.Thumbnail);
    }
    if (disabledTypes.length > 0) {
      let totalRemoved = 0;
      while (true) {
        const removedPaths = await this.assetFileRepository.deleteDisabledVariants(
          disabledTypes,
          JXL_VARIANT_FORMAT,
          1000,
        );
        if (removedPaths.length === 0) {
          break;
        }
        totalRemoved += removedPaths.length;
        await this.jobRepository.queue({ name: JobName.FileDelete, data: { files: removedPaths } });
        if (removedPaths.length < 1000) {
          break;
        }
      }
      if (totalRemoved > 0) {
        this.logger.log(`Removed ${totalRemoved} disabled JPEG XL preview/thumbnail variants`);
      }
    }

    // 2. Backfill missing JXL variants for enabled types during quiet hours.
    const enabledTypes: AssetFileType[] = [];
    if (previewOn) {
      enabledTypes.push(AssetFileType.Preview);
    }
    if (thumbnailOn) {
      enabledTypes.push(AssetFileType.Thumbnail);
    }
    if (enabledTypes.length === 0) {
      return;
    }

    const zone = serverTimeZone();
    const quietState = await this.systemMetadataRepository.get(SystemMetadataKey.OvernightSequence);
    const isWindowOpen = () =>
      !config.nightlyTasks.quietHours ||
      isHeavyWorkWindow(DateTime.now(), config.nightlyTasks, zone, quietState?.quiet?.caughtUpAt);

    if (!isWindowOpen()) {
      return;
    }

    const missing = await this.assetFileRepository.getAssetFilesMissingVariant(enabledTypes, JXL_VARIANT_FORMAT, 200);
    let createdCount = 0;
    for (const file of missing) {
      if (!isWindowOpen()) {
        break;
      }
      const quality =
        file.type === AssetFileType.Preview ? config.image.preview.quality : config.image.thumbnail.quality;
      const encoded = await encodeJxlVariant(file.path, { quality, targetPath: jxlVariantPath(file.path) });
      if (encoded) {
        await this.assetFileRepository.upsertVariant({
          assetFileId: file.id,
          format: JXL_VARIANT_FORMAT,
          path: encoded.path,
          size: encoded.size,
          sourceSize: encoded.sourceSize,
        });
        createdCount += 1;
      }
    }
    if (createdCount > 0) {
      this.logger.log(`Backfilled ${createdCount} JPEG XL preview/thumbnail variants during quiet hours`);
    }
  }

  private async applyPhysicalDeduplicationToGeneratedFile(
    file: UpsertFileOptions,
  ): Promise<{ file: UpsertFileOptions; pathToDelete?: string }> {
    if (file.isEdited || !this.isPhysicalDeduplicationGeneratedFile(file.type)) {
      return { file };
    }

    const canonical = await this.physicalFileRepository.getCanonicalGeneratedFile(
      file.assetId,
      file.type,
      file.renditionIdentity,
    );
    if (canonical) {
      return {
        file: { ...file, path: canonical.path, physicalFileId: canonical.id },
        pathToDelete: file.path === canonical.path ? undefined : file.path,
      };
    }

    const originalPhysical = await this.physicalFileRepository.getOriginalPhysicalFile(file.assetId);
    if (originalPhysical?.canonicalAssetId !== file.assetId) {
      return { file };
    }

    const stat = await this.storageRepository.stat(file.path);
    const physicalFile = await this.physicalFileRepository.upsertPhysicalFile({
      canonicalAssetId: file.assetId,
      checksum: await this.cryptoRepository.hashFile(file.path),
      path: file.path,
      sizeInBytes: stat.size,
      type: this.toPhysicalFileType(file.type),
    });

    return { file: { ...file, physicalFileId: physicalFile.id } };
  }

  private isPhysicalDeduplicationGeneratedFile(type: AssetFileType) {
    return DEDUPLICATED_GENERATED_FILE_TYPES.has(type);
  }

  private toPhysicalFileType(type: AssetFileType): PhysicalFileType {
    const physicalType = ASSET_FILE_TO_PHYSICAL_TYPE[type];
    if (!physicalType) {
      throw new Error(`Unsupported physical file type: ${type}`);
    }
    return physicalType;
  }

  private warnOnTransparencyLoss(isTransparent: boolean, format: ImageFormat, assetId: string) {
    if (isTransparent && format === ImageFormat.Jpeg) {
      this.logger.warn(
        `Asset ${assetId} has transparency but the configured format is ${format} which does not support it, consider using a format that does, such as ${ImageFormat.Webp}`,
      );
    }
  }

  private getImageFile(
    asset: ThumbnailPathEntity,
    options: ImagePathOptions & { isProgressive: boolean; isTransparent: boolean },
  ) {
    const originalPath = StorageCore.getImagePath(asset, options);
    const outputPath = STAGED_FILE_JOB_NAMES.has(queueExecution.getStore()?.claim.name as JobName)
      ? attemptOutputPath(originalPath)
      : originalPath;
    return {
      assetId: asset.id,
      type: options.fileType,
      path: outputPath,
      isEdited: options.isEdited,
      isProgressive: options.isProgressive,
      isTransparent: options.isTransparent,
    };
  }
}
