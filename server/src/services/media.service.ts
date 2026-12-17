import { BadRequestException, Injectable } from '@nestjs/common';
import { sql } from 'kysely';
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
import { getAssetFile, getDimensions } from 'src/utils/asset.util.js';
import { DesignPreviewUnavailableError } from 'src/utils/design-preview.js';
import { desktopAssistancePolicySchema } from 'src/utils/desktop-assistance-policy.js';
import { DESKTOP_TELEMETRY_METADATA_KEY, DesktopHardwareProfileSchema } from 'src/utils/desktop-gpu-policy.js';
import {
  DESKTOP_TRANSCODE_FALLBACK_MS,
  DESKTOP_TRANSCODE_PRESENCE_KEY,
  type DesktopTranscodeExpectation,
  type DesktopTranscodePresence,
  type DesktopTranscodeSource,
  desktopTranscodeOutputProblem,
  desktopTranscodeRefusal,
  desktopTranscodeStagingFolder,
  hasDesktopForTranscode,
  selectDesktopHardwareVideoEncoder,
  validateDesktopHardwareTranscodeArgs,
} from 'src/utils/desktop-transcode.js';
import { straightenScale } from 'src/utils/develop-recipe.js';
import { EditOperationRun, EditOperationTracker } from 'src/utils/edit-operation-tracker.js';
import { checkFaceVisibility, checkOcrVisibility } from 'src/utils/editor.js';
import { readAliasedEnv } from 'src/utils/env-aliases.js';
import { executionSignal, executionTimeout } from 'src/utils/execution-signal.js';
import { faceLooksSideways } from 'src/utils/face-quality.js';
import { isBusy } from 'src/utils/file-problem.js';
import { FONT_PARSE_LIMIT, fontFactsFromName } from 'src/utils/font-file.js';
import { FONT_SPECIMEN } from 'src/utils/font-specimen.js';
import { HDR_RENDITION_RENDERER_VERSION, imageRenditionIdentity } from 'src/utils/image-rendition.js';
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
import { previewIsRead, thumbnailsWaitForView } from 'src/utils/thumbnail-mode.js';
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

/**
 * Decimal places in a generated ffmpeg filter argument. Four has always been this service's
 * precision; FL-93 names it so the rational path and the remaining float path round the same way.
 */
const FILTER_DECIMAL_PLACES = 4;

/** FL-1324: once the thumbnails drive was full, this much room lets thumbnails carry on. */
const THUMBNAIL_ROOM_TO_RESUME_BYTES = 1_000_000_000;
// A RAW the renderer could open the file for but not read. Missing tools, limits and I/O trouble retry instead.
/**
 * FL-1355: the RAW decoder the server last started with.
 * ponytail: a plain key, not a SystemMetadataKey member, because src/enum.ts is pinned by the schema catalog;
 * move it into the enum with the next catalog capture.
 */
export const RAW_DECODER_VERSION_KEY = 'raw-decoder-version' as SystemMetadataKey;
const DECODE_RAW_REASONS: ReadonlySet<RawRenderFailure> = new Set(['unsupported', 'damaged', 'decode_failed']);
const DRIVE_FULL_CODES = new Set(['ENOSPC', 'EDQUOT']);
/** Sharp and ffmpeg run in child processes, so a full drive often reaches here only as their message. */
const DRIVE_FULL_MESSAGE = /\b(ENOSPC|EDQUOT)\b|no space left on device|disk quota exceeded/i;

/** FL-1324: a write that failed because its drive (or the owner's quota on it) is full, anywhere in the cause chain. */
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

/** A persisted format carries asset.duration in milliseconds; a probe, and everything here, uses seconds. */
const fromStoredFormat = (format: VideoFormat | null) =>
  format && { ...format, duration: (format.duration ?? 0) / 1000 };

const cpuVideoEditActions = new Set<AssetEditAction>([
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

const isEditAction =
  <T extends AssetEditAction>(action: T) =>
  (edit: AssetEditActionItem): edit is Extract<AssetEditActionItem, { action: T }> =>
    edit.action === action;

const isHdrCopy = (file: { type: AssetFileType; isEdited: boolean }) =>
  !file.isEdited && (file.type === AssetFileType.HdrPreview || file.type === AssetFileType.HdrFullSize);
type EncodedAsset = { exifInfo: Pick<ThumbnailAsset['exifInfo'], 'imageEncoding'> };
const isReconstructableHdr = ({ exifInfo: { imageEncoding } }: EncodedAsset) =>
  imageEncoding?.dynamicRange === 'hdr' && imageEncoding.reconstructionAvailable;
const hasGainMap = ({ exifInfo: { imageEncoding } }: EncodedAsset) =>
  !!imageEncoding && imageEncoding.gainMap !== 'none';
/** FL-2080: whether this photo's HDR copies are made by a job of their own, after its ordinary thumbnails. */
const hdrCopiesFollow = (asset: EncodedAsset & { type: AssetType; originalFileName: string }) =>
  asset.type === AssetType.Image &&
  !asset.originalFileName.toLowerCase().endsWith('.gif') &&
  isReconstructableHdr(asset) &&
  hasGainMap(asset);

@Injectable()
export class MediaService extends BaseService {
  videoInterfaces: VideoInterfaces = { dri: [], mali: false };
  /** FL-1324: when a thumbnail write last found its drive full; null while there is room. */
  private thumbnailDriveFullSince: number | null = null;

  @OnEvent({ name: 'AppBootstrap', workers: [FrameleafWorker.Microservices] })
  async onBootstrap() {
    this.videoInterfaces = await this.storageCore.getVideoInterfaces();
    await this.retryRawAfterDecoderUpdate().catch((error) =>
      this.logger.warn(`Could not check for a RAW decoder update: ${error}`),
    );
  }

  /**
   * FL-1355: files showing the camera's preview, or nothing, because the decoder could not render them get
   * another try when the server starts with a different decoder. The first start only notes the version.
   */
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

    const isFullsizeEnabled = config.image.fullsize.enabled;
    const selected = this.assetJobRepository.selectionForThumbnailJob({
      force,
      fullsizeEnabled: isFullsizeEnabled,
      hdrBackfill: true,
      previewsRead: previewIsRead(config.machineLearning),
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

  /** The generated file types this asset shares with a different primary asset (or one awaiting handover). */
  private async getSharedGeneratedFileTypes(asset: { id: string; files: AssetFile[] }): Promise<Set<AssetFileType>> {
    const shared = new Set<AssetFileType>();
    for (const file of asset.files ?? []) {
      if (file.isEdited) {
        continue;
      }
      if (!file.physicalFileId) {
        // no physical file yet (pre-upgrade, or a partner copy of such an asset that shares its path):
        // the file belongs to the oldest asset naming the path, never to a later copy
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

  @OnJob({ name: JobName.AssetFileMigration, queue: QueueName.Migration })
  async handleAssetMigration({ id }: JobOf<JobName.AssetFileMigration>): Promise<JobStatus> {
    const { image } = await this.getConfig({ withCache: true });
    const asset = await this.assetJobRepository.getForMigrationJob(id);
    if (!asset) {
      return (await this.assetJobRepository.isGone(id)) ? JobStatus.Skipped : jobFailed(PHOTO_NOT_READY);
    }

    // universal storage: a generated file shared with other assets lives where its primary asset put
    // it; only the primary moves it, so another owner's job never pulls it into their own folder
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

  @OnJob({ name: JobName.AssetEditThumbnailGeneration, queue: QueueName.Editor })
  async handleAssetEditThumbnailGeneration({
    id,
    operationId,
  }: JobOf<JobName.AssetEditThumbnailGeneration>): Promise<JobStatus> {
    // FL-43: a saved edit's render runs under its Activity job, when it was queued with one.
    return this.editOperations.execute(operationId, (run) => this.renderEditThumbnails(id, run));
  }

  private editTracker?: EditOperationTracker;

  private get editOperations() {
    return (this.editTracker ??= new EditOperationTracker(
      this.mediaOperationRepository,
      this.jobRepository,
      this.logger,
    ));
  }

  private async renderEditThumbnails(id: string, run?: EditOperationRun): Promise<JobStatus> {
    await this.jobRepository.guardAssetSource(id);
    const asset = await this.assetJobRepository.getForGenerateThumbnailJob(id);
    const config = await this.getConfig({ withCache: true });

    if (!asset) {
      this.logger.warn(`Thumbnail generation failed for asset ${id}: not found in database or missing metadata`);
      return JobStatus.Failed;
    }

    // FL-721 (spec §8.2): a sealed original is read from a plain copy; the new files are sealed after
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
    asset: NonNullable<Awaited<ReturnType<AssetJobRepository['getForGenerateThumbnailJob']>>>,
    config: SystemConfig,
    run?: EditOperationRun,
  ): Promise<JobStatus> {
    const generated = await this.generateEditedThumbnails(asset, config, run);
    // FL-43: the asset's files change only under the job's claim; a stale or cancelled run stops here.
    if (run && !(await run.validate())) {
      return JobStatus.Skipped;
    }
    await this.syncFiles(
      asset.files.filter((file) => file.isEdited),
      generated?.files ?? [],
    );

    // FL-2102: while a saved version is shown, the photo keeps that version's size and thumbhash
    if ((await this.assetRepository.getSavedDevelops([asset.id]))?.length) {
      return JobStatus.Success;
    }

    let thumbhash: Buffer | undefined = generated?.thumbhash;
    if (!thumbhash) {
      thumbhash = (
        await this.extractOriginalImage(
          asset,
          config.image,
          false,
          undefined,
          undefined,
          config.job.thumbnailGeneration.concurrency,
        )
      ).thumbhash;
    }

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

    // FL-967: the back of a print is hidden but is shown under its front and read for text
    if (asset.visibility === AssetVisibility.Hidden && !asset.isPrintBack) {
      this.logger.verbose(`Thumbnail generation skipped for asset ${id}: not visible`);
      return JobStatus.Skipped;
    }

    // FL-980: an on-demand library's photo gets its thumbnails when someone first scrolls to it. Its follow-up work
    // (search, faces) is still queued; while any of it reads the preview, the preview is made now as before.
    if (thumbnailsWaitForView(asset, config.machineLearning, { onDemand })) {
      this.logger.verbose(`Thumbnail generation skipped for asset ${id}: made when first viewed`);
      return JobStatus.Skipped;
    }
    // asked for by a view, and an earlier request's job has made everything since
    const has = (type: AssetFileType) => asset.files.some((file) => file.type === type);
    if (onDemand && asset.thumbhash && has(AssetFileType.Thumbnail) && has(AssetFileType.Preview)) {
      return JobStatus.Skipped;
    }

    // FL-1287: a partner copy shares its live source's files; the source's own job hands over any it lacks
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

    // FL-1324: while the thumbnails drive is still full, wait for room instead of trying (and failing) again
    if (await this.thumbnailDriveStillFull()) {
      deferJobUntilDependency('local-capacity');
    }

    let status: JobStatus;
    try {
      // FL-721 (spec §8.2): a sealed original is read from a plain copy; the new files are sealed after
      status = await withPlainCopy(asset.originalPath, (originalPath) => {
        const source = originalPath === asset.originalPath ? asset : { ...asset, originalPath };
        return hdrCopies
          ? this.generateHdrCopiesFrom(source, config)
          : this.generateThumbnailsFrom(
              source,
              config,
              // FL-1285: the stored path, where a DJI sidecar sits; `originalPath` may be a plain copy
              asset.originalPath,
              { handOffDamage: !afterCare },
            );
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

  /** FL-2080: the HDR copies of a gain-map photo whose ordinary thumbnails are already published. */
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

  /**
   * FL-1324: after a thumbnail write found its drive full, each later job first checks there is room again,
   * so a full drive is one warning and waiting work, not a failure for every photo. Room clears the note.
   */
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
      // Could not read the drive: try the job, whose own write says whether there is room.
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

  /** FL-1287: published with the job's own files, so partner copies made before them get them too. */
  private shareFilesWithCopies(assetId: string, ...types: [AssetFileType[]?]) {
    return publishJobResult(async () => {
      const files = await this.partnerOriginRepository.shareGeneratedFiles(assetId, ...types);
      if (files.length > 0) {
        await this.jobRepository.queue({ name: JobName.FileDelete, data: { files } });
      }
    });
  }

  private async generateThumbnailsFrom(
    asset: NonNullable<Awaited<ReturnType<AssetJobRepository['getForGenerateThumbnailJob']>>>,
    config: SystemConfig,
    /** The original's stored library path, when `asset.originalPath` is a plain copy of it. */
    storedOriginalPath = asset.originalPath,
    /**
     * FL-1337: whether a photo that won't open goes to Library care. Not when Library care itself asked for
     * these previews after it found the file opens: the failure is then the job's, and it fails to be retried.
     */
    { handOffDamage = true }: { handOffDamage?: boolean } = {},
  ): Promise<JobStatus> {
    const id = asset.id;
    let generated: Awaited<ReturnType<MediaService['generateImageThumbnails']>>;
    if (asset.type === AssetType.Video || asset.originalFileName.toLowerCase().endsWith('.gif')) {
      this.logger.verbose(`Thumbnail generation for video ${id} ${asset.originalPath}`);
      let videoStream: VideoStreamInfo | null = asset.videoStream;
      let format = fromStoredFormat(asset.format);
      // FL-1357: cinema RAW has no open decoder. It is tried once; what fails is "can't play here yet", not an error.
      const cinemaRaw = mimeTypes.isCinemaRaw(asset.originalPath);
      if (!videoStream || !format) {
        this.logger.warn(`Missing persisted video metadata for asset ${asset.id}; probing ${asset.originalPath}`);
        const exists = await this.storageRepository.checkFileExists(asset.originalPath);
        if (!exists) {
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
          // A video that won't open goes to Library care like a photo. Care checks the file itself and words the
          // cause, so no message is passed. The path is left out of the test: a folder name must not decide this.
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
          // FL-1357: sound only (a voice memo saved as .mp4, say). Nothing to picture, and nothing wrong with it.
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
      // FL-968: a raw 360° original is thumbnailed from its stitched, equirectangular picture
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
          // FL-59: a cover the owner chose from the video's moments is where its thumbnail is cut.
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
          // FL-1358: a design file with no picture inside is kept as it is and shown by the plain tile. Nothing is
          // wrong with it, so it is not sent to Library care.
          this.logger.verbose(`No preview for design file ${id}: ${error.message}`);
          return this.noPicture(asset);
        }
        if (handOffDamage && this.isDecodeError(error)) {
          // FL-1337: a photo that won't open goes to Library care, which names the cause and repairs what it can.
          // Thumbnails are queued again after a fix, and their follow-up work runs then.
          this.logger.warn(`Sending asset ${id} to Library care: thumbnail generation failed: ${error}`);
          await this.jobRepository.queue({
            name: JobName.MediaHealthFixAsset,
            data: { id: asset.id, from: 'preview', message: error.message },
          });
          noteJobHandedToCare();
          return JobStatus.Skipped;
        }
        if (error instanceof RawRenderError && error.ladderExhausted) {
          // FL-1355: a RAW file is kept and listed under RAW support; out of time or memory is not a reason to
          // set it aside. It is tried again when the decoder is updated.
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

    // FL-2080: HDR copies this job did not make belong to their own job, which may be replacing them right now
    const madeHdrCopies = generated.files.some((file) => isHdrCopy(file));
    // FL-980: a first view may have saved a file of its own since this job read them; it is replaced like any other
    const latest =
      asset.libraryThumbnailMode === LibraryThumbnailMode.OnDemand
        ? await this.assetJobRepository.getForGenerateThumbnailJob(asset.id)
        : undefined;
    await this.syncFiles(
      (latest?.files ?? asset.files).filter((file) => madeHdrCopies || !isHdrCopy(file)),
      generated.files,
    );
    const thumbhash = editedGenerated?.thumbhash || generated.thumbhash;

    if (
      (!asset.thumbhash || Buffer.compare(asset.thumbhash, thumbhash) !== 0) &&
      // FL-2104: while a saved version is shown, the photo keeps that version's thumbhash
      !(asset.thumbhash && (await this.assetRepository.getSavedDevelops([asset.id]))?.length)
    ) {
      await publishJobResult(async () => {
        await this.assetRepository.update({ id: asset.id, thumbhash });
      });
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

  /**
   * FL-1355: a RAW original through the ladder (`mediaRepository.renderRaw`). Without a full-size rendition to
   * make, the sensor is rendered at half size when that still covers the preview. Edits are drawn on the sensor
   * picture, so they never take the camera's preview.
   */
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
      // the preview size is measured on the short edge (`shouldUseExtractedImage`)
      halfSize: !fullsize && !!width && !!height && Math.min(width, height) / 2 >= image.preview.size,
      // The processors are shared between the thumbnail jobs running at once.
      threads: Math.max(1, Math.floor(availableParallelism() / Math.max(1, concurrency))),
    });
    if (rendered.rung === 'preview' && useEdits && rendered.failure) {
      throw rendered.failure;
    }
    return rendered;
  }

  /**
   * A decoder said the file will not open. Timeouts, worker exits and I/O trouble are not the file's fault, so they
   * retry. FL-1337: only the image worker's own decode failure counts (`decodeFailure`); a preview it could not write
   * (a thumbnails folder it may not write to, a colour transform) is the job's failure, not the photo's.
   */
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
    // Embedded camera images are fast previews only. Fullsize and edit input always comes from the sensor.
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
    // Set once the ladder has run: the decoder's failure when it ended on the camera's preview.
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
        processInvalidImages: readAliasedEnv('FRAMELEAF_PROCESS_INVALID_IMAGES') === 'true',
        size: convertFullsize ? undefined : image.preview.size,
        // Embedded previews take the asset's orientation. LibRaw and original-file decoders already apply it.
        orientation:
          extracted && !sensorRendered && asset.exifInfo.orientation ? Number(asset.exifInfo.orientation) : undefined,
      };
      return this.mediaRepository
        .generateImageThumbnails(extracted ? extracted.buffer : (sdrBase ?? asset.originalPath), decodeOptions, {
          outputs: outputs ? [outputs.thumbnail, outputs.preview, ...(convertFullsize ? [outputs.fullsize] : [])] : [],
          edits: useEdits ? asset.edits : [],
          checkTransparency: !extracted && mimeTypes.canBeTransparent(asset.originalPath),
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
          // A sensor render the image worker cannot open is a failed rung too: the camera's picture is next.
          failure = new RawRenderError('decode_failed', 'ERR_RAW_DECODE', error);
          const embedded = await this.mediaRepository.extract(asset.originalPath);
          if (embedded) {
            extracted = embedded;
            sensorRendered = false;
            ladder = { failure };
            return await decodeSource().catch((error: unknown) => {
              if (!(error instanceof SharpOperationError) || !error.decodeFailure) {
                throw error;
              }
              failure!.ladderExhausted = true;
              throw failure;
            });
          }
        }
        if (!failure) {
          throw error;
        }
        // The ladder's last rung, the camera's preview, does not open either.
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
        // An unreadable embedded preview gets one trip down the ladder, never a repeated repository/CLI fallback.
        decoded = await decodeLadder();
      }
    } catch (error) {
      if (error instanceof RawRenderError && error.ladderExhausted && !useEdits) {
        // with the job's own result, so a run that is not accepted leaves the record as it was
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
   * The preview-size and full-size HDR copies of an HDR original. `undefined` when they cannot be made from it, which
   * is recorded. `master` is the full-size copy when it kept its size, for the ordinary thumbnails of a PQ or HLG photo.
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
    for (const file of files) assertOriginalPreserved({ originalPath: asset.originalPath, outputPath: file.path });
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
      // Only the HDR codec's own verdict on the file (an UPPER_SNAKE code) is final. Changed bytes, a full drive,
      // a busy or crashed worker and a timeout may pass on another try: the job fails and is tried again.
      // A photo too large for the HDR memory budget will not fit on another try either.
      const final = error instanceof SharpResourceLimitError || /^[A-Z][A-Z0-9_]+$/.test(reason);
      if (!final || reason === 'IMAGE_SOURCE_CHANGED') throw error;
      // The HDR copies cannot be made from this original. It keeps its ordinary thumbnails, and catching up leaves
      // the HDR copies out until the original changes.
      this.logger.warn(`No HDR copies for asset ${asset.id} (${reason}); it keeps its ordinary thumbnails`);
      await publishJobResult(() => this.assetJobRepository.setHdrRenditionGivenUp(asset.id, asset.checksum));
      // Earlier HDR copies are kept only while their files are there.
      const missing: ThumbnailAsset['files'] = [];
      for (const file of asset.files) {
        if (isHdrCopy(file) && !(await this.storageRepository.checkFileExists(file.path))) missing.push(file);
      }
      if (missing.length > 0) await this.syncFiles(missing, []);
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
    // A full-size HDR copy that had to shrink to fit the memory budget is not the source of the ordinary ones.
    return { files, master: (outputs[1] as { fitted?: boolean }).fitted ? undefined : files[1].path };
  }

  private async generateImageThumbnails(
    asset: ThumbnailAsset,
    { image, job }: SystemConfig,
    useEdits: boolean = false,
  ) {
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
    // Validate every possible output before the child opens any path for writing.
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
    // FL-2080: the base picture of a gain-map photo is its ordinary one, so its HDR copies wait for a job of their own.
    // Without a gain map (PQ or HLG) the ordinary picture exists only once the HDR one has been decoded.
    const hdrCopies =
      !useEdits && isReconstructableHdr(asset) && !hasGainMap(asset)
        ? await this.makeHdrCopies(asset, image)
        : undefined;

    const { info, thumbhash, convertFullsize, isTransparent } = await this.extractOriginalImage(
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
      const promises = [
        this.mediaRepository.copyTagGroup('XMP-GPano', asset.originalPath, previewFile.path),
        convertFullsize
          ? this.mediaRepository.copyTagGroup('XMP-GPano', asset.originalPath, fullsizeFile.path)
          : Promise.resolve(),
      ];
      await Promise.all(promises);
    }

    const decodedDimensions = { width: info.width, height: info.height };
    const fullsizeDimensions = useEdits ? getOutputDimensions(asset.edits, decodedDimensions) : decodedDimensions;

    return { files, thumbhash, fullsizeDimensions };
  }

  @OnJob({ name: JobName.PersonGenerateThumbnail, queue: QueueName.ThumbnailGeneration })
  async handleGeneratePersonThumbnail({
    ownerId,
    personGroupId,
    selectionFaceId,
  }: JobOf<JobName.PersonGenerateThumbnail> & { selectionFaceId?: string }): Promise<JobStatus> {
    const { image } = await this.getConfig({ withCache: true });
    const person = queueExecution.getStore()
      ? await this.personRepository.getByGroupId({ personGroupId, ownerId })
      : undefined;
    if (selectionFaceId && person?.faceAssetId && person.faceAssetId !== selectionFaceId) return JobStatus.Skipped;
    const sourceFaceId = person?.faceAssetId ?? selectionFaceId;
    const sourceFace = sourceFaceId
      ? await this.personRepository.getFaceById(sourceFaceId, { viewingUserId: ownerId })
      : undefined;
    if (sourceFace) await this.jobRepository.guardAssetSource(sourceFace.assetId);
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
    // FL-721 (spec §8.2): a sealed source is decoded from a plain copy
    const source = data.type === AssetType.Video ? previewPath! : data.originalPath;
    const thumbnailPath = attemptOutputPath(StorageCore.getPersonThumbnailPath({ ownerId, personGroupId }));
    this.storageCore.ensureFolders(thumbnailPath);

    const sideways = faceLooksSideways({ x1, y1, x2, y2 });
    const decoded = await withPlainCopy(source, async (originalPath) => {
      // a sealed source arrives as a plain copy in the Locked scratch folder (it was sealed after the
      // eligibility check above: a Locked photo is never a person's thumbnail)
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
        processInvalidImages: readAliasedEnv('FRAMELEAF_PROCESS_INVALID_IMAGES') === 'true',
        // if this is an extracted image, it may not have orientation metadata
        orientation: Buffer.isBuffer(inputImage) && exifOrientation ? Number(exifOrientation) : undefined,
      };

      // Crop and encode inside a single Sharp worker call whenever no upright-rotation ML probe is needed,
      // avoiding transferring an uncompressed decoded image buffer across Node IPC twice.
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
      // FL-1383: a face that is sideways in its photo (a scan, someone lying down) is turned upright.
      // Never for a sealed source: the check writes crops to a scratch folder and shows them to the
      // face detector, and nothing decrypted from a Locked file may reach a disk (FL-721).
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
            // FL-1383: a face this job chose for a person left without one is not the owner's pick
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

    return JobStatus.Success;
  }

  /**
   * FL-1383: the quarter turn that stands a sideways face upright, or 0 to leave it. The face detector
   * on this network reads the face turned each way, with room around it (it does not find a face that
   * fills the frame): turned the right way the face is upright and scores highest. Measured with
   * buffalo_l: upright 0.85, a quarter turn off 0.68 to 0.72 with a box 1.7 times wider than tall.
   * Without a detector (faces turned off, or processed away from home) the thumbnail stays as it is.
   */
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
        // a detector that does not answer must not hold the thumbnail for the job's whole deadline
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
      // a cancelled job stops here; a detector that failed or timed out only costs the turn
      executionSignal()?.throwIfAborted();
      this.logger.debug(`Person thumbnail left as it is, no upright check: ${(error as Error)?.message ?? error}`);
      return 0;
    } finally {
      if (folder) {
        // a scratch folder that will not go must not cost the thumbnail its turn
        await fs
          .rm(folder, { recursive: true, force: true })
          .catch((error) => this.logger.warn(`Could not remove ${folder}: ${error}`));
      }
    }
  }

  /** The square around a face: 10% wider than the face for the thumbnail, `zoom` 2 leaves room around it. */
  private getCrop(
    dims: { old: ImageDimensions; new: ImageDimensions },
    { x1, y1, x2, y2 }: BoundingBox,
    zoom = 1.1,
  ): CropParameters {
    // face bounding boxes can spill outside the image dimensions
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

    // get the longest distance from the center of the image without overflowing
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

    // Keep candidates clear of the final stretch of the clip. The frame-selection
    // chain (fps + thumbnail, decoding only keyframes via -skip_frame nointra)
    // needs a run of trailing frames to emit one; a timestamp inside that tail
    // produces zero frames and ffmpeg aborts the whole transcode with "Nothing
    // was written into output file". Reserve a proportional tail, but never less
    // than the historical 0.5s (so very short clips keep their existing spread).
    const tail = Math.min(Math.max(duration * 0.1, 0.5), 5);
    const latest = Math.max(duration - tail, 0);

    // Sample a few spread-out points. For long clips, also anchor an early fixed
    // sample (~30s, past typical intros) -- but only when it sits safely before
    // the tail. The previous implementation instead mapped every long-clip
    // candidate through Math.max(30, timestamp), which collapsed them all onto
    // ~30s for clips of roughly 30-43s; for a clip barely over 30s that single
    // value then clamped into the dead zone above and failed the transcode (e.g.
    // rotating a ~30s video, which regenerates its thumbnails from the edit).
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

  /**
   * FL-59: the owner's chosen cover time, kept clear of the clip's final stretch like the automatic
   * candidates are; undefined when the clip is too short to seek in.
   */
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
      /** FL-39: a retained version's thumbnails get unique paths, so history keeps its own files. */
      pathSuffix?: string;
      /** FL-39: receives every path this call may create, for cleanup if the version is not published. */
      candidates?: string[];
      /** FL-59: the owner's chosen cover, in seconds; the automatic pick is skipped. */
      coverSeconds?: number;
      /** FL-968: the original is a raw 360° recording, thumbnailed as its stitched picture. */
      stitch?: VideoStitchPlan;
      /**
       * FL-1285: the stored library original whose DJI `.SRT` sidecar describes the source, when the
       * source is that original or its plain copy (a Locked original); null for an edited render.
       * Defaults to `asset.originalPath` when the source is it.
       */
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

    // FL-101: qualify the source before anything is created on disk. A refused source must not
    // reach the point where an existing, valid preview has already been cleared out of the way.
    assertDecodeQualified(qualifySourceDecode(sourceStream, ffmpeg));

    // FL-968: stitched once at preview size; the thumbnail scales that picture down
    const stitchSize = options.stitch ? getStitchedSize(options.stitch, image.preview.size) : undefined;
    const stitchGraph = options.stitch && stitchSize ? getStitchGraph(options.stitch, stitchSize) : undefined;
    const stitchedStream =
      options.stitch && stitchSize ? toStitchedStream(sourceStream, options.stitch, stitchSize) : sourceStream;

    // FL-1285: Log footage gets its thumbnail and preview in normal Rec.709 colour, after any stitch.
    // A DJI .SRT sidecar describes the original only, never an edited render made from it.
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
      // A later cover choice must never overwrite a rendition another asset still shares.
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
      processInvalidImages: readAliasedEnv('FRAMELEAF_PROCESS_INVALID_IMAGES') === 'true',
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

  @OnJob({ name: JobName.AssetEncodeVideoQueueAll, queue: QueueName.VideoConversion })
  async handleQueueVideoConversion(job: JobOf<JobName.AssetEncodeVideoQueueAll>): Promise<JobStatus> {
    const { force, includeSetAside } = job;
    const { ffmpeg } = await this.getConfig({ withCache: true });

    await this.jobRepository.queueSelection(
      JobName.AssetEncodeVideo,
      this.assetJobRepository.selectionForVideoConversion(force, force ? undefined : videoProcessingPolicy(ffmpeg)),
      ...processingSetAsideOverride(force, includeSetAside),
    );
    // FL-650: a full rerun makes every video's seek-bar previews too; catching up leaves them to each encode's
    // follow-up (`JobService`) and to the player, which makes a missing one when it is first needed
    if (force) {
      await this.jobRepository.queueSelection(
        JobName.AssetWarmFilmstrip,
        this.assetJobRepository.selectionForVideoConversion(true),
      );
    }

    return JobStatus.Success;
  }

  /**
   * FL-97: the Studio HDR intermediate of one placed HDR video (see utils/studio-hdr-proxy.ts). Made
   * from the original once, and skipped for anything that is not a decodable BT.2020 PQ/HLG video.
   */
  @OnJob({ name: JobName.StudioHdrProxyGenerate, queue: QueueName.VideoConversion })
  async handleStudioHdrProxy({ id }: JobOf<JobName.StudioHdrProxyGenerate>): Promise<JobStatus> {
    const asset = await this.assetJobRepository.getForVideoConversion(id);
    if (!asset) {
      return (await this.assetJobRepository.isGone(id)) ? JobStatus.Skipped : jobFailed(PHOTO_NOT_READY);
    }
    // Everyone but the owner's quick editor plays the edited master, so the unedited original's
    // intermediate would show them what the owner cut away.
    if (getAssetFile(asset.files, AssetFileType.EncodedVideo, { isEdited: true })) {
      return JobStatus.Skipped;
    }
    // Taken before the transcode: an original replaced or rewritten meanwhile is not recorded.
    const sourceFingerprint = await this.assetRepository.getStudioHdrSourceFingerprint(asset.id);
    if (!sourceFingerprint) {
      return jobFailed('The original video could not be read');
    }
    const current = (await this.assetRepository.getCurrentStudioHdrIntermediates([asset.id])).get(asset.id);
    if (current && (await this.storageRepository.checkFileExists(current))) {
      return JobStatus.Skipped;
    }
    // Deleted by FileDelete, under the path lock and only while no row references the file.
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

    // A new name per generation, recorded only once the file is complete: the row never names a
    // half-written or older file, and nothing queued earlier can name this one.
    const output = StorageCore.getStudioHdrProxyPath(asset, randomUUID());
    const discard = () => this.storageRepository.unlink(output).catch(() => {});
    this.storageCore.ensureFolders(output);
    try {
      // FL-721 (spec §8.2): a sealed original is read from a plain copy
      await withPlainCopy(asset.originalPath, (input) =>
        this.mediaRepository.transcode(
          input,
          output,
          getStudioHdrProxyCommand(videoStream, plan.transfer, ffmpeg.threads),
        ),
      );
    } catch (error: any) {
      await discard();
      // A pause, shutdown or lost lease is not a failed transcode: recording it would block the proxy for a day
      executionSignal()?.throwIfAborted();
      // FL-721: waiting for the Locked key is not a failed transcode
      if (isLockedKeyUnavailable(error)) {
        throw error;
      }
      // Recorded, so the next project read does not start the same failing transcode again.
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

  /**
   * An original with no picture to render: recorded, so catching up leaves it alone until the original changes
   * (`NO_PICTURE_STEP`). A full rerun tries it again, for a decoder that has learned it since.
   */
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

    // FL-1487: a partner copy plays its live source's converted video; the source's own job hands it over when
    // it finishes. The overnight check leaves such a copy out (`selectionForUnfinished`) and picks it up again
    // once its source is trashed or deleted, so nothing is recorded on the copy here.
    // ponytail: "Missing" by hand still queues copies whose source needed no conversion; each ends here at once.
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
    // The attempt owns this path: a failed or cancelled encode removes its partial file at once instead of
    // leaving it (often gigabytes) for the background sweep, which can take weeks to reach it on a big library.
    const discardOutput = () => this.storageRepository.unlink(output).catch(() => {});

    const { videoStream } = asset;
    const format = fromStoredFormat(asset.format);
    const audioStream = asset.audioStream ?? undefined;
    // FL-1357: cinema RAW has no open decoder, and a file with sound only has no picture to copy. Neither is
    // an error: there is no playback copy, the original stays as it is, and nothing is retried or set aside.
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

    // FL-977: a kind of video the playback self-test found the graphics card gets wrong (dark HDR, say)
    // is converted on the processor; every other kind keeps the card.
    const fallback = withSoftwareFallback(ffmpeg, videoStream);
    if (fallback.fallback) {
      this.logger.log(
        `Transcoding video ${asset.id} on the processor: the playback self-test failed ${fallback.fallback}`,
      );
      ffmpeg = fallback.ffmpeg;
    }

    // FL-101: classify the source before the output directory exists, so a refusal leaves any
    // existing proxy untouched and the original is never the thing that changes.
    // FL-1357: a playback copy may show the HDR10 base layer of profile 7 by itself. Profile 5 is the one
    // source that needs libplacebo, so only it asks whether that runs here.
    const qualification = qualifySourceDecode(videoStream, ffmpeg, {
      baseLayerOnly: true,
      libplacebo: videoStream.dvProfile === DvProfile.Dvhe05 && (await this.mediaRepository.hasLibplacebo()),
    });
    if (qualification.support === DecodeSupport.Refused) {
      this.logger.warn(`Skipped transcoding for asset ${asset.id}: ${qualification.reason}`);
      return JobStatus.Skipped;
    }

    // FL-101: hardware decoding is used only where the fixed-function path can hand back the
    // source's own planes. This narrows `accelDecode`; it never changes `accel`, so hardware
    // encoding is unaffected.
    const decodeAcceleration = selectDecodeAcceleration(ffmpeg, qualification);
    if (ffmpeg.accelDecode && !decodeAcceleration.accelDecode) {
      this.logger.debug(`Asset ${asset.id}: ${decodeAcceleration.reason}`);
    }
    ffmpeg = decodeAcceleration.config;

    // FL-968: a raw 360° original always gets a stitched playback copy, whatever the policy says,
    // since only that copy plays as 360°. `v360` runs in software, so the whole encode does.
    const stitched = isStitchedVideoProjection(asset.projectionType);
    if (stitched) {
      ffmpeg = { ...ffmpeg, accel: TranscodeHardwareAcceleration.Disabled, accelDecode: false };
    }

    // FL-1285: a Log clip is re-encoded into normal Rec.709 colour even when its codec could be
    // played as it is. A sealed (Locked) original is checked on its plain copy inside the encode
    // below, so that it is not decrypted twice; it is converted whenever it is re-encoded anyway.
    // With playback copies switched off nothing is encoded, so the file is not read for Log at all;
    // a raw 360° original is always encoded (see above), and converted after its projection.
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
        // The row goes first and with the delete request: FileDelete keeps any path a row still names.
        await publishJobResult(async () => {
          await this.assetRepository.deleteFiles([encodedVideo]);
          await this.jobRepository.queue({ name: JobName.FileDelete, data: { files: [encodedVideo.path] } });
        });
      } else {
        this.logger.verbose(`Asset ${asset.id} does not require transcoding based on current policy, skipping`);
      }

      // A playable original is complete even without an encoded file. A source or policy change
      // invalidates the decision so the overnight check can try it again.
      await publishJobResult(() =>
        this.assetRepository.upsertJobStatus({
          assetId: asset.id,
          transcodeSkippedFor: `${asset.checksum.toString('hex')}:${processingPolicy}`,
        }),
      );
      return JobStatus.Skipped;
    }

    // FL-1758: throws to wait, without a job slot, while a desktop has this video. True: its file is at `output`.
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
    // FL-721 (spec §8.2): a sealed original is read from a plain copy for the whole encode
    const encodeHere = () =>
      withPlainCopy(asset.originalPath, async (input) => {
        if (checkLog && lockedOriginal && [TranscodeTarget.All, TranscodeTarget.Video].includes(target)) {
          stream = await this.attachLogConversion(input, stream, asset.originalPath);
          if (stream.logConversion) {
            ffmpeg = this.withSoftwareDecodeForLog(ffmpeg, asset.id);
          }
        }
        // FL-968: planned from the original's own tracks; tracks that no longer fit encode as ordinary video
        const command =
          (stitched && (await this.getStitchedVideoCommand(input, asset, ffmpeg, target, stream, audioStream))) ||
          getCommand(ffmpeg);
        try {
          await this.mediaRepository.transcode(input, output, command);
          if (accel !== TranscodeHardwareAcceleration.Disabled) {
            await this.noteVideoCard(true, accel);
          }
        } catch (error: any) {
          // a cancelled encode is not a failed one, and no fallback encode should start after it
          executionSignal()?.throwIfAborted();
          this.logger.error(`Error occurred during transcoding: ${error.message}`);
          if (ffmpeg.accel === TranscodeHardwareAcceleration.Disabled) {
            if (cinemaRaw && !isUndecodableError(error)) {
              // a full drive or a read error is not a missing decoder: fail, so the copy is tried again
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
            } catch (error: any) {
              this.logger.error(`Error occurred during transcoding: ${error.message}`);
            }
          }

          if (isPartialFallbackSuccess) {
            await this.noteVideoCard(true, accel);
          } else {
            this.logger.error(`Retrying with ${ffmpeg.accel.toUpperCase()} acceleration disabled`);
            ffmpeg = { ...ffmpeg, accel: TranscodeHardwareAcceleration.Disabled };
            await this.mediaRepository.transcode(input, output, getCommand(ffmpeg));
            // FL-537: the copy was made on the processor because the card failed; Video playback copies says so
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
    // FL-1985: a storage template move (the still of a Live Photo moving its motion part, a Library care relink) can
    // take the file from the path this encode read. That is not the video failing: it is tried again, from where the
    // file is now, as a publication whose source changed is (never counted toward setting the step aside).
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

    if (queueExecution.getStore()) {
      await this.stageGeneratedFiles(
        this.toExistingAssetFiles(
          asset.files.filter((file) => file.type === AssetFileType.EncodedVideo && !file.isEdited),
        ),
        [
          {
            assetId: asset.id,
            type: AssetFileType.EncodedVideo,
            path: output,
            isEdited: false,
            isProgressive: false,
            isTransparent: false,
          },
        ],
      );
      await this.shareFilesWithCopies(asset.id, [AssetFileType.EncodedVideo]);
      await this.jobRepository.collectFollowups(() => this.queueLockedSeal([asset.id]));
      return JobStatus.Success;
    }

    const { file: encodedVideo, pathToDelete } = await this.applyPhysicalDeduplicationToGeneratedFile({
      assetId: asset.id,
      type: AssetFileType.EncodedVideo,
      path: output,
      isEdited: false,
      isProgressive: false,
      isTransparent: false,
    });
    await this.assetRepository.upsertFile(encodedVideo);
    if (pathToDelete) {
      await this.jobRepository.queue({ name: JobName.FileDelete, data: { files: [pathToDelete] } });
    }
    await this.shareFilesWithCopies(asset.id, [AssetFileType.EncodedVideo]);
    await this.queueLockedSeal([asset.id]);

    return JobStatus.Success;
  }

  /**
   * FL-1758: offers a video to a desktop and keeps its job waiting while one has it. True means a validated
   * desktop file is at `output`; false means the server encodes: no desktop can take it, or the last attempt
   * ended. A software command, since the desktop's hardware is not this server's.
   */
  private async waitForDesktopTranscode(
    asset: { id: string; ownerId: string; originalPath: string; checksum: Buffer },
    output: string,
    plan: () => { command: TranscodeCommand; expected: DesktopTranscodeExpectation },
    source: DesktopTranscodeSource,
  ): Promise<boolean> {
    const context = queueExecution.getStore();
    if (!context || context.claim.data.operationId) return false;

    const kind = MediaOperationKind.PlaybackTranscode;
    const [latest] = await this.mediaOperationRepository.getLatestBySubject(kind, 'assetId', [asset.id]);
    if (latest?.status === MediaOperationStatus.Validating) return this.adoptDesktopTranscode(asset, latest, output);
    const finished = !!latest && TERMINAL_MEDIA_OPERATION_STATUSES.includes(latest.status);
    if (finished) {
      await this.storageRepository.unlinkDir(desktopTranscodeStagingFolder(asset.ownerId, latest.id), {
        recursive: true,
        force: true,
      });
      // ponytail: a fixed window, so a video a desktop just failed is not offered straight back to it
      const endedAt = latest.finishedAt ? new Date(latest.finishedAt as unknown as string).getTime() : 0;
      if (Date.now() - endedAt < DESKTOP_TRANSCODE_FALLBACK_MS) return false;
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
    // FL-1761: an item is Locked from its lock record; its file is only sealed later, by its own job.
    const locked = source.locked || (await this.mediaOperationRepository.isAssetLocked(asset.id));

    if (latest && !finished) {
      // A desktop that holds it still has its lease; one that went away is recovered by the lease sweep.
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

    if (!available || desktopTranscodeRefusal({ ...source, locked })) return false;
    const {
      command: { inputOptions, outputOptions, twoPass, progress },
      expected,
    } = plan();
    let plannedInputOptions = [...inputOptions];
    let plannedOutputOptions = [...outputOptions];
    const rawTelemetry = (await this.systemMetadataRepository
      .get(DESKTOP_TELEMETRY_METADATA_KEY as SystemMetadataKey)
      .catch(() => null)) as { devices?: Record<string, { hardwareProfile?: unknown }> } | null;
    const reportedEncoders = new Set<string>();
    for (const entry of Object.values(rawTelemetry?.devices ?? {})) {
      const parsed = entry?.hardwareProfile ? DesktopHardwareProfileSchema.safeParse(entry.hardwareProfile) : null;
      if (parsed?.success) {
        for (const enc of parsed.data.hardwareEncoders) reportedEncoders.add(enc);
      }
    }
    const preferredHwEncoder = selectDesktopHardwareVideoEncoder(expected.videoCodec, [...reportedEncoders]);
    if (preferredHwEncoder) {
      const hwOutputOptions = [...plannedOutputOptions];
      const codecFlagIdx = hwOutputOptions.findIndex((token) => token === '-c:v' || token === '-vcodec');
      if (codecFlagIdx !== -1 && codecFlagIdx + 1 < hwOutputOptions.length) {
        hwOutputOptions[codecFlagIdx + 1] = preferredHwEncoder;
        const validation = validateDesktopHardwareTranscodeArgs(
          [...plannedInputOptions, ...hwOutputOptions],
          [...reportedEncoders],
        );
        if (validation.ok) {
          plannedOutputOptions = hwOutputOptions;
        }
      }
    }
    const baseValidation = validateDesktopHardwareTranscodeArgs([...plannedInputOptions, ...plannedOutputOptions]);
    if (!baseValidation.ok) {
      plannedInputOptions = [...inputOptions];
      plannedOutputOptions = [...outputOptions];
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
          command: {
            inputOptions: plannedInputOptions,
            outputOptions: plannedOutputOptions,
            twoPass,
            frameCount: progress.frameCount,
          },
          expected,
        },
        settings: {},
      },
      { key: 'assetId', value: asset.id, lock: DatabaseLock.DesktopTranscode },
    );
    deferJobUntilDependency('destination-capacity');
    return false;
  }

  /**
   * FL-1759: a desktop's upload becomes the playback copy only if it is intact, was made from this exact original
   * and matches the plan. Anything else is failed and removed, and the server encodes the video itself.
   */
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
    if (!claimToken) return false;

    let problem: string | undefined;
    if (!staged) {
      problem = 'missing';
    } else if (snapshot.checksum !== asset.checksum.toString('hex')) {
      problem = 'source-changed';
    } else if (await this.mediaOperationRepository.isAssetLocked(asset.id)) {
      // Moved to Locked while the desktop worked: its copy is not published.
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
    // A copy: the staging and playback folders can be on different drives.
    await this.storageRepository.copyFile(staged.outputPath, output);
    try {
      deferJobAdoption(async (tx) => {
        if (await this.mediaOperationRepository.isAssetLockedForPublication(asset.id, tx)) {
          // Locked since the check above. The retried job refuses this result and encodes under Locked rules.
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
      // The job was cancelled: nothing will publish this video-sized copy.
      await this.storageRepository.unlink(output).catch(() => {});
      throw error;
    }
    await afterJobCommit(removeStaged);
    return true;
  }

  @OnJob({ name: JobName.AssetVideoEditGeneration, queue: QueueName.VideoConversion })
  async handleAssetVideoEditGeneration({
    id,
    versionId,
    operationId,
  }: JobOf<JobName.AssetVideoEditGeneration>): Promise<JobStatus> {
    // FL-43: a video edit or export runs under its Activity job, when it was queued with one.
    const status = await this.editOperations.execute(operationId, (run) => this.renderVideoEdit(id, versionId, run));
    if (status === JobStatus.Success) {
      // FL-721 (spec §7.2): the new master, proxy and thumbnails of a Locked item are sealed
      await this.jobRepository.collectFollowups(() => this.queueLockedSeal([id]));
    }
    return status;
  }

  private async renderVideoEdit(id: string, versionId: string | undefined, run?: EditOperationRun): Promise<JobStatus> {
    // Every save, revert and export is a retained version. The
    // job renders the requested (or the named export) version into its own master and proxy, and
    // publication decides — transactionally — whether it is still the one to show. A version is an
    // immutable row, so it is read before the entry guard: its render is not refused because a later
    // save changed the recipe or another job replaced a thumbnail while it was encoding.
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

    // FL-721 (spec §8.2): tools read a sealed original from a plain copy; what is recorded (the
    // lineage's original path) stays the real path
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
      // FL-1285: thumbnailAsset names the plain copy; a DJI sidecar sits beside the stored original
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

    // FL-39: an edit never overwrites the original, and a new master is always rendered from the
    // original plus its recipe — never from a playback proxy or from an earlier, already lossy,
    // edited master. Both are checked before the encoder is started, so a failure here leaves any
    // existing valid edited master in place.
    let colorDecision: EditedMasterColorDecision;
    try {
      colorDecision = this.qualifyEditedMasterRender({
        videoStream,
        config: config.ffmpeg,
        originalPath: asset.originalPath,
        // provenance is checked on the stored path; only the tools get the plain copy (FL-721)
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

    // FL-43: the edited master is adopted only under the job's claim; a stale run leaves the last one.
    if (run && !(await run.validate())) {
      return JobStatus.Skipped;
    }

    // FL-39: an edited master is a new file that records where it came from — the source asset and
    // its original, the exact recipe revision, the renderer identity and the colour decision — so a
    // stale or unreproducible master can always be recognised and re-rendered from the original.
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

  /**
   * The checks every edited-master render passes before anything is created on disk (FL-39,
   * FL-101, FL-102). Throws a {@link MediaPolicyError} when the render must not start.
   */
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
    // FL-101: the source has to be one this renderer can decode honestly before anything
    // else is decided. Dolby Vision profile 5, an undescribable pixel format or a bit depth
    // beyond what can be delivered all stop here — before ensureFolders, so an existing valid
    // edited master survives the refusal untouched.
    const qualification = qualifySourceDecode(videoStream, config);
    assertDecodeQualified(qualification);
    const colorDecision = resolveEditedMasterColorPolicy(videoStream, config);
    // FL-102: reject an incompatible output option here too — a 10-bit source aimed at an
    // encoder with no qualified 10-bit path is refused rather than quietly flattened. This is
    // the same call, under the same condition, that `getVideoEditCommand` makes; doing it here
    // as well keeps the refusal ahead of ensureFolders, where nothing has been disturbed yet.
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

  /** FL-537: whether the graphics card is known to have failed, read once per process. */
  private videoCardFailed?: boolean;

  /**
   * FL-537: keep when the graphics card stopped helping the video converter (a copy had to be made on
   * the processor), and clear it once a copy is made on the card again. Written only when it changes.
   */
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

  /** Renders an edited master, falling back to software once when a hardware plan fails. */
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
      } catch (error: any) {
        this.logger.error(`Error occurred during software video edit generation fallback: ${error?.message ?? error}`);
        return false;
      }
    }
  }

  /**
   * FL-39: renders one retained video version. The master is rendered from the version's own
   * original with the current media policy, validated by probing it, and a separate playback
   * proxy is transcoded from it — so master and proxy have independent paths and qualities.
   * Nothing is referenced until {@link AssetEditRepository.publishVideoVersion} accepts the result;
   * every file this render created is removed when it does not.
   */
  private async renderVideoVersion(
    version: VideoEditVersion,
    asset: VideoThumbnailAsset & { files: Array<{ path: string; type: AssetFileType; isEdited: boolean }> },
    config: SystemConfig,
    run?: EditOperationRun,
    currentOriginalPath?: string,
  ): Promise<JobStatus> {
    // FL-721 (spec §8.2): the version's source is the original it was saved against; when that is
    // the current original, its plain copy (asset.originalPath here) is already open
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
    // FL-43: a version is published only under its job's claim. A run that lost its claim, or whose
    // job was cancelled, stops before publishing: its files are removed below and the version that
    // is current stays current.
    const mayPublish = async () => !run || (await run.validate());
    const { dir, name } = path.parse(this.getEditedEncodedVideoPath(asset));
    const master = attemptOutputPath(path.join(dir, `${name}.${suffix}.master.mp4`));
    const proxy = attemptOutputPath(path.join(dir, `${name}.${suffix}.proxy.mp4`));
    const candidates: string[] = [];
    let published = false;
    try {
      // Bounds, orientation and audio come from the original this version was saved against,
      // never from the current (possibly edited) asset metadata.
      const original = await this.mediaRepository.probe(sourcePath);
      const videoStream = original.videoStreams[0];
      if (!videoStream) {
        throw new Error('Original video metadata is unavailable');
      }
      // The main track, then the others in the order the file has them.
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
                  processInvalidImages: readAliasedEnv('FRAMELEAF_PROCESS_INVALID_IMAGES') === 'true',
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
      // a copied picture keeps its own pixels, so only its orientation changes the size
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

        // FL-39: probe the master before anything can reference it.
        const masterInfo = await this.mediaRepository.probe(master);
        const masterVideo = masterInfo.videoStreams[0];
        validateVideoMaster({
          source: videoStream,
          output: masterVideo,
          dimensions,
          // a copied trim keeps the orientation the original carries (FL-2136)
          expectedRotation: metadataRotation?.displayRotation ?? (packetCopy ? videoStream.rotation : 0),
          colorDecision,
          packetCopy,
        });
        // FL-102: the audio survives too: every track, same layout and rate, and ending with the
        // picture as closely as the original's does.
        const masterPackets = await this.mediaRepository.probePackets(master, masterVideo.index);
        // A copied trim also holds pictures past its end that the container hides, so only a re-encode
        // is measured by its packets.
        const outputVideo = packetCopy
          ? masterVideo
          : { ...masterVideo, duration: measuredVideoDuration(masterVideo, masterPackets) };
        const masterAudio = masterInfo.audioStreams.toSorted((a, b) => a.index - b.index);
        // Slowing a video down stretches the gap its streams end with.
        const slowest = Math.min(
          1,
          ...edits.filter(isEditAction(AssetEditAction.Speed)).map((edit) => edit.parameters.rate),
        );
        for (const [track, source] of (audioStream ? [audioStream, ...extraAudio] : []).entries()) {
          validateAudioMaster({
            source,
            output: masterAudio[track],
            outputVideo,
            muted: edits.some((edit) => edit.action === AssetEditAction.Audio && !!edit.parameters.muted),
            sourceGap: source.duration && videoStream.duration ? (source.duration - videoStream.duration) / slowest : 0,
          });
        }
        // Only full-clip timing-preserving recipes: trim/speed retain their separate semantics.
        if (edits.every((edit) => !(edit.action === AssetEditAction.Trim || edit.action === AssetEditAction.Speed))) {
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
        // FL-2136: a graphics card can finish a file that does not pass these checks. Software gets one
        // try before the edit fails; a copied picture used no encoder, so it would only fail again.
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

      // The playback proxy follows the playback policy. A packet-preserving master keeps its
      // rotation in the display matrix, which hardware decoders do not apply, so it is decoded in
      // software and auto-rotated into the proxy.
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
          {
            masterPath: master,
            files: [proxyFile],
            ...dimensions,
            duration,
          },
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

  /**
   * Publishes a rendered version and queues any edited files it released (a pre-history edit's
   * proxy, thumbnails and lineage) for deletion. FileDelete re-checks references under the path lock.
   */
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
          if (!publication.superseded) throw new Error('Video version changed before publication');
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
      // Keep private candidates until the enclosing queue and operation claims accept them.
      // A rejected transaction leaves no canonical references and cannot delete prior output.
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
    return [AssetFileType.Preview, AssetFileType.Thumbnail].includes(type);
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

  /**
   * Writes the lineage sidecar that identifies an edited master (FL-39). A failure to write it is
   * logged and does not fail the job: the master itself is already on disk and the original is
   * untouched either way.
   */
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
    /** FL-101: the source's decode qualification, recorded for video masters. */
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
    // FL-101: a CPU filter graph forces software decoding, and so does a source the
    // fixed-function decoder cannot hand back faithfully. The qualification is recomputed from
    // the stream rather than passed in, so no caller of this helper can skip it.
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
    return edits.some((edit) => cpuVideoEditActions.has(edit.action));
  }

  private getVideoEditTimeline(edits: AssetEditActionItem[], format: VideoFormat): VideoEditTimeline {
    const trim = edits.find(isEditAction(AssetEditAction.Trim));
    const knownDurationMs = Math.round(format.duration * 1000);
    const lastSegmentEndMs = Math.max(
      0,
      ...edits.filter(isEditAction(AssetEditAction.Speed)).map((edit) => edit.parameters.endMs ?? 0),
    );
    const startMs = trim?.parameters.startMs ?? 0;
    const endMs = trim?.parameters.endMs ?? Math.max(knownDurationMs, lastSegmentEndMs);
    const globalSpeed = edits
      .filter(isEditAction(AssetEditAction.Speed))
      .find((edit) => edit.parameters.startMs === undefined && edit.parameters.endMs === undefined);
    // The whole-clip rate plays everywhere a speed range does not (FL-113, `develop.mjs` speedAt).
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
    // FL-39: the general playback transcode settings describe a proxy. They must not cap the
    // edited master's resolution, quality target, bitrate or bit depth.
    const masterConfig = getEditedMasterFfmpegConfig(config, videoStream);
    const transcodeConfig = BaseConfig.create(masterConfig, this.videoInterfaces) as BaseConfig;

    const tracks = audioStream ? [audioStream, ...extraAudio] : [];

    // FL-39: a recipe that only turns the picture by a right angle needs no re-encode at all. When
    // it qualifies, every packet is preserved and the rotation lives in the container's display
    // matrix instead. This is a fidelity choice, never a change of what the edit means.
    const metadataRotation = qualifyMetadataOnlyRotation({ edits, videoStream, audioStream, extraAudio, format });
    if (metadataRotation) {
      return this.getMetadataOnlyRotationCommand(metadataRotation, videoStream, tracks);
    }

    // FL-113: a fast trim with nothing else in the recipe copies the packets between keyframes.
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

    // FL-102: the render graph works in floating point, and the step back to integer planes is
    // stated rather than left to swscale's defaults — a named intermediate, an explicit colour
    // matrix and range, an explicit dither, and a pixel format chosen for *this* encoder.
    //
    // The conversion is inserted only for a preserving render on a software encoder. A
    // tone-mapped render already ends in `tonemapx=…:format=yuv420p`, which is the deliberate
    // reduction FL-39 chose; re-expanding that to float and quantising again would add dither
    // noise to a picture that is already 8-bit. A hardware render's own filter chain owns the
    // conversion and the device upload, so the plan there only names the surface format and
    // supplies the refusal. `-pix_fmt` is still stated on every software command.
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

    const trim = edits.find((edit) => edit.action === AssetEditAction.Trim);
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
    // With speed ranges the segmented graph carries the whole-clip rate in its gaps (FL-113), so
    // the whole-clip rate is applied here only when there are no ranges.
    if (globalSpeed && speedSegments.length === 0) {
      // The recipe spans the container timeline, including audio after the last picture.
      // Hold that picture before changing speed so the source audio tail survives.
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

    const crop = edits.find((edit) => edit.action === AssetEditAction.Crop);
    if (crop) {
      const { x, y, width, height } = crop.parameters;
      videoFilters.push(`crop=${this.toEvenDimension(width)}:${this.toEvenDimension(height)}:${x}:${y}`);
    }

    const rotate = edits.find((edit) => edit.action === AssetEditAction.Rotate);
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

    const straighten = edits.find((edit) => edit.action === AssetEditAction.Straighten);
    if (straighten && straighten.parameters.angle !== 0) {
      videoFilters.push(`rotate=${this.roundFilterNumber(straighten.parameters.angle)}*PI/180:fillcolor=black`);
      // `fill` (FL-113 quick editor): scale the straightened picture to cover its own frame, as the
      // prototype and the still renderer do (`straightenScale`). Recipes without it keep their
      // black corners, so an earlier save re-renders exactly as it did.
      const { width, height } = this.getVideoEditDimensions(edits, videoStream);
      const cover = straightenScale(width, height, straighten.parameters.angle);
      if (straighten.parameters.fill && cover > 1) {
        videoFilters.push(
          `scale=trunc(iw*${this.roundFilterNumber(cover)}/2)*2:trunc(ih*${this.roundFilterNumber(cover)}/2)*2`,
          `crop=${width}:${height}`,
          // the even-sized zoom above leaves the pixels very slightly non-square
          'setsar=1',
        );
      }
    }

    const mirrors = edits.filter((edit) => edit.action === AssetEditAction.Mirror);
    for (const mirror of mirrors) {
      videoFilters.push(mirror.parameters.axis === 'horizontal' ? 'hflip' : 'vflip');
    }

    const stabilize = edits.find(isEditAction(AssetEditAction.Stabilize));
    if (stabilize?.parameters.enabled) {
      videoFilters.push('deshake');
      // `cropEdges` (FL-113, `Editor.jsx` Stabilize: "Edges are cropped slightly to hide the
      // correction"): crop 4% and scale back to the frame. Earlier recipes render as before.
      if (stabilize.parameters.cropEdges) {
        const { width, height } = this.getVideoEditDimensions(edits, videoStream);
        videoFilters.push('crop=trunc(iw*0.96/2)*2:trunc(ih*0.96/2)*2', `scale=${width}:${height}`, 'setsar=1');
      }
    }

    if (edits.some((edit) => edit.action === AssetEditAction.AutoEnhance && edit.parameters.enabled)) {
      videoFilters.push('eq=contrast=1.08:saturation=1.08:gamma=1.02');
    }

    const adjust = edits.find((edit) => edit.action === AssetEditAction.Adjust);
    if (adjust) {
      videoFilters.push(
        ...(adjust.parameters.model === VideoAdjustModel.Develop
          ? videoDevelopFilters(adjust.parameters)
          : this.getAdjustmentFilters(adjust.parameters)),
      );
    }

    const looks = edits.filter(
      (edit) => edit.action === AssetEditAction.Filter || edit.action === AssetEditAction.Effect,
    );
    for (const look of looks) {
      const filter = this.getLookFilter(look.parameters.name, look.parameters.intensity);
      if (filter) {
        videoFilters.push(filter);
      }
    }

    const overlays = edits.filter((edit) => edit.action === AssetEditAction.TextOverlay);
    const outputDimensions = overlays.length > 0 ? this.getVideoEditDimensions(edits, videoStream) : null;
    for (const overlay of overlays) {
      videoFilters.push(this.getTextOverlayFilter(overlay.parameters, timeline, outputDimensions!));
    }

    videoFilters.push(...transcodeFilters);

    const audioEdit = edits.find((edit) => edit.action === AssetEditAction.Audio);
    const muted = !!audioEdit?.parameters.muted;
    if (audioEdit?.parameters.volume !== undefined && !muted) {
      audioFilters.push(`volume=${this.roundFilterNumber(audioEdit.parameters.volume)}`);
      // `limit` (FL-113, `Editor.jsx` Audio): gain above 100% is limited so it cannot clip.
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

    // FL-16: the shared playback output options force a stereo downmix, which is acceptable for a
    // proxy and never for a master. Strip it, and stream-copy the source track when the recipe
    // leaves audio alone so the channel layout and sample rate survive exactly.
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
      // FL-102: the encoder's input pixel format, stated on the command for a software encoder.
      ...(encodePlan?.args ?? []),
      // FL-16: rational timing and any variable-frame-rate mapping survive the render.
      ...getEditedMasterTimingArgs(
        speedTimescale ? { timeBase: speedTimescale, timeBaseRational: { num: 1, den: speedTimescale } } : videoStream,
      ),
      // FL-16: the master's colour intent is tagged explicitly, never inferred.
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

  /**
   * The packet-preserving master for a qualified right-angle rotation (FL-39): the picture is not
   * decoded at all, so quality, timing, variable frame rate and audio are preserved exactly, and
   * the rotation is written into the container's display matrix.
   */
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
      // `-display_rotation` is an input option: it replaces the stream's display matrix and turns
      // off the decoder's auto-rotation, so the packets are copied through untouched.
      inputOptions: ['-display_rotation', String(rotation.displayRotation)],
      outputOptions,
      twoPass: false,
      progress: { frameCount: videoStream.frameCount, percentInterval: 10 },
    };
  }

  /**
   * The keyframe-snapped fast trim (FL-113): the input is opened at the keyframe at or before the in
   * point and every packet up to the out point is copied, so nothing is decoded or re-encoded.
   */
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
    // The first track keeps the plain labels; every further one is numbered.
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
    // The prototype's shadow is `0 2px 6px` at its preview size; drawtext has no blur, so it is an
    // offset shadow of the same proportion.
    const shadow = parameters.shadow
      ? `:shadowcolor=black@0.7:shadowx=0:shadowy=${Math.max(1, Math.round(output.height / 360))}`
      : '';
    return `drawtext=text='${this.escapeFfmpegText(parameters.text)}':x=${x}:y=${y}:fontsize=h*${this.roundFilterNumber(parameters.size)}:fontcolor=${color}${shadow}${enable}`;
  }

  /**
   * Text aligned on the prototype's 3 × 3 grid (`Editor.jsx` `.ed-text-layer`, padding 4% of the
   * width on every side).
   */
  private getTextOverlayAnchor(position: TextOverlayPosition) {
    const margin = 'w*0.04';
    const column = position.endsWith('left') ? 0 : position.endsWith('right') ? 2 : 1;
    const row = position.startsWith('top') ? 0 : position.startsWith('bottom') ? 2 : 1;
    const x = [margin, '(w-text_w)/2', `w-text_w-${margin}`][column];
    const y = [margin, '(h-text_h)/2', `h-text_h-${margin}`][row];
    return { x, y };
  }

  /**
   * FL-2136: crop, rotate, straighten and stabilize work in the display raster the editor shows, so a
   * source with non-square pixels is brought to it (at an even size the encoders take) before them.
   */
  private needsDisplayRaster(edits: AssetEditActionItem[], { codedWidth, width }: VideoStreamInfo) {
    return (
      !!codedWidth &&
      codedWidth !== width &&
      edits.some(({ action }) =>
        [AssetEditAction.Crop, AssetEditAction.Rotate, AssetEditAction.Straighten, AssetEditAction.Stabilize].includes(
          action,
        ),
      )
    );
  }

  /** The source's picture size as it is shown: square pixels, the right way up. */
  private getDisplayRaster({ width, height, rotation }: VideoStreamInfo): ImageDimensions {
    return Math.abs(rotation) === 90 ? { width: height, height: width } : { width, height };
  }

  private getVideoEditDimensions(edits: AssetEditActionItem[], videoStream: VideoStreamInfo): ImageDimensions {
    let { width, height } = this.getDisplayRaster(videoStream);
    if (this.needsDisplayRaster(edits, videoStream)) {
      [width, height] = [this.toEvenDimension(width), this.toEvenDimension(height)];
    }

    const crop = edits.find((edit) => edit.action === AssetEditAction.Crop);
    if (crop) {
      width = this.toEvenDimension(crop.parameters.width);
      height = this.toEvenDimension(crop.parameters.height);
    }

    const rotate = edits.find((edit) => edit.action === AssetEditAction.Rotate);
    if (rotate && [90, 270].includes(rotate.parameters.angle)) {
      [width, height] = [height, width];
    }

    return { width, height };
  }

  /**
   * The rendered length to record. A stream-copied fast trim starts at the keyframe at or before
   * the in point, so it runs longer than out minus in (FL-113): its length is read from the file
   * that was written. Every other render is exactly the recipe's timeline.
   */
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
      timeline.intervals.reduce((durationMs, interval) => {
        return durationMs + (interval.endMs - interval.startMs) / interval.rate;
      }, 0),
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
   * FL-93: a filter's time argument is produced by an exact decimal expansion of the
   * millisecond value rather than by `toFixed` on a float division. For whole milliseconds the
   * two agree exactly, so no existing command changes; what it buys is that a boundary derived
   * from a cadence — a speed segment, a trim snapped to a frame — is rounded once, by the
   * pinned half-away-from-zero rule, instead of inheriting whatever the float landed on. A
   * fractional input is taken to microsecond precision, which is finer than any time base the
   * fork encodes to.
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

  /**
   * FL-1285: when the file says it was recorded in Log, return the stream with a Rec.709 conversion
   * attached (a generated LUT); otherwise return it unchanged. Reads only the file's own markers
   * (see `detectLogVideo`). Best effort: a file that cannot be read for this is left as it is, and
   * the job carries on exactly as before.
   */
  private async attachLogConversion(
    path: string,
    videoStream: VideoStreamInfo,
    /** The library original whose `.SRT` sidecar may name the DJI colour mode; null when `path` is not it. */
    sidecarOriginal: string | null = path,
  ): Promise<VideoStreamInfo> {
    if (videoStream.logConversion || isHdrTransfer(videoStream.colorTransfer)) {
      return videoStream;
    }
    try {
      const readTags = async () => {
        try {
          return await this.metadataRepository.readLogVideoTags(path);
        } catch (error) {
          this.logger.debug(`Could not read camera tags of ${path} for Log detection: ${error}`);
          return null;
        }
      };
      const [container, tags, djiColorMode] = await Promise.all([
        this.mediaRepository.readContainerLogSignals(path),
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

      // Persisted streams do not carry the range; Log is rare, so ask ffprobe only now.
      let colorRange = videoStream.colorRange;
      if (colorRange === undefined) {
        try {
          const probed = await this.mediaRepository.probe(path);
          colorRange = probed?.videoStreams?.find((stream) => stream.index === videoStream.index)?.colorRange ?? null;
        } catch {
          colorRange = null;
        }
      }
      const inputRange = colorRange === 'pc' ? 'pc' : 'tv';
      const vendored = detection.vendoredLut;
      // a maker LUT works on full-scale RGB, which ffmpeg hands lut3d for either input range
      const lutPath = vendored
        ? await this.mediaRepository.ensureColorLut(getVendoredLutFileName(vendored), () => readVendoredLut(vendored))
        : await this.mediaRepository.ensureColorLut(getLogLutFileName(detection.profile, inputRange), () =>
            buildLogLut(detection.profile, inputRange),
          );
      if (!isSafeFilterPath(lutPath)) {
        this.logger.warn(`Not converting Log video ${path}: the LUT folder ${lutPath} cannot be used in ffmpeg`);
        return videoStream;
      }
      const label = vendored ? VENDORED_LUTS[vendored].label : getLogProfileLabel(detection.profile);
      this.logger.log(
        `${path} is ${label} Log video (${detection.signal}, ${detection.confidence} confidence); converting to Rec.709`,
      );
      // The stream's own Y'CbCr matrix when it states one; otherwise BT.2020 for Apple Log (what
      // iPhone writes) and BT.709 for every other camera.
      let inputMatrix: 'bt709' | 'bt2020' = detection.profile.curve === 'apple-log' ? 'bt2020' : 'bt709';
      if (videoStream.colorMatrix === ColorMatrix.Bt709) {
        inputMatrix = 'bt709';
      } else if (videoStream.colorMatrix === ColorMatrix.Bt2020Nc || videoStream.colorMatrix === ColorMatrix.Bt2020C) {
        inputMatrix = 'bt2020';
      }
      return { ...videoStream, logConversion: { label, lutPath, inputMatrix, inputRange } };
    } catch (error) {
      executionSignal()?.throwIfAborted();
      this.logger.warn(`Could not check whether ${path} is Log video: ${error}`);
      return videoStream;
    }
  }

  /** FL-1285: the `color_md` of a DJI `.SRT` sidecar beside the original, when there is one. */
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
        // no sidecar under this name
      }
    }
    return null;
  }

  /**
   * FL-1285: the Log conversion runs on the CPU, so a Log clip is decoded in software. Hardware
   * encoding is kept: frames are uploaded after the conversion, as they are after `tonemapx`.
   */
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

  /**
   * FL-968: a stitched copy always re-encodes the picture; the sound is copied when the policy would
   * keep it and the container can carry it, so even a disabled policy yields a playable file.
   */
  private getStitchedTranscodeTarget(config: ConfigFFmpegDto, audioStream?: AudioStreamInfo): TranscodeTarget {
    const audioRequired =
      !!audioStream &&
      (this.isAudioTranscodeRequired(config, audioStream) ||
        !config.acceptedAudioCodecs.includes(audioStream.codecName as AudioCodec));
    return audioRequired ? TranscodeTarget.All : TranscodeTarget.Video;
  }

  /**
   * FL-968: how a raw 360° original is stitched, from a fresh probe of every video track (the stored
   * metadata keeps only the first). Undefined when the asset is not one or its tracks do not fit.
   */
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

  /** FL-968: the encode of a stitched playback copy, at most 3840×1920 unless the target is Original. */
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
    // FL-1285: Log footage played as it is looks flat and grey, so its playback copy is always made
    // (unless playback copies are switched off altogether).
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

    const formatLongNameMapping: Record<string, VideoContainer> = {
      'QuickTime / MOV': VideoContainer.Mov,
      'Matroska / WebM': VideoContainer.Webm,
    };

    const name = (formatLongName ? formatLongNameMapping[formatLongName] : undefined) ?? (formatName as VideoContainer);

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
      return [colorspace, profileDescription].some((s) => s?.toLowerCase().includes('srgb'));
    }
    if (bitsPerSample) {
      // assume sRGB for 8-bit images with no color profile or colorspace metadata
      return bitsPerSample === 8;
    }
    // assume sRGB for images with no relevant metadata
    return true;
  }

  private parseBitrateToBps(bitrateString: string) {
    const bitrateValue = Number.parseInt(bitrateString);

    if (Number.isNaN(bitrateValue)) {
      this.logger.log(`Maximum bitrate '${bitrateString} is not a number and will be ignored.`);
      return 0;
    }

    if (bitrateString.toLowerCase().endsWith('k')) {
      return bitrateValue * 1000; // Kilobits per second to bits per second
    }
    if (bitrateString.toLowerCase().endsWith('m')) {
      return bitrateValue * 1_000_000; // Megabits per second to bits per second
    }
    return bitrateValue;
  }

  private async shouldUseExtractedImage(extractedPathOrBuffer: string | Buffer, targetSize: number) {
    const { width, height } = await this.mediaRepository.getImageMetadata(extractedPathOrBuffer);
    const extractedSize = Math.min(width, height);
    return extractedSize >= targetSize;
  }

  private async syncFiles(oldFiles: ExistingAssetFile[], newFiles: UpsertFileOptions[]) {
    if (
      [
        JobName.AssetGenerateThumbnails,
        JobName.AssetEditThumbnailGeneration,
        JobName.AssetVideoEditGeneration,
      ].includes(queueExecution.getStore()?.claim.name as JobName)
    ) {
      await this.stageGeneratedFiles(oldFiles, newFiles);
      return;
    }

    const toUpsert: UpsertFileOptions[] = [];
    const pathsToDelete: string[] = [];
    const toDelete = new Set(oldFiles);

    for (const inputFile of newFiles) {
      const { file: newFile, pathToDelete } = await this.applyPhysicalDeduplicationToGeneratedFile(inputFile);
      if (pathToDelete) {
        pathsToDelete.push(pathToDelete);
      }
      const existingFile = oldFiles.find((file) => file.type === newFile.type && file.isEdited === newFile.isEdited);
      if (existingFile) {
        toDelete.delete(existingFile);
      }

      // upsert new file path
      if (
        existingFile?.path !== newFile.path ||
        existingFile.isProgressive !== newFile.isProgressive ||
        existingFile.isTransparent !== newFile.isTransparent ||
        (existingFile.renditionIdentity ?? null) !== (newFile.renditionIdentity ?? null)
      ) {
        toUpsert.push(newFile);

        // delete old file from disk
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
      await this.jobRepository.queue({ name: JobName.FileDelete, data: { files: pathsToDelete } });
    }
  }

  /** Hash/stat happen without a connection. Only accepted output references enter the final SQL commit. */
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
        if (
          prepared.every(
            ({ file: replacement }) => replacement.type !== file.type || replacement.isEdited !== file.isEdited,
          )
        ) {
          await sql`delete from asset_file where id = ${file.id}::uuid and type = ${file.type}
            and "isEdited" = ${file.isEdited} and path = ${file.path}`.execute(tx);
        }
      }
    });
    const paths = [...discarded, ...obsolete.map((file) => file.path)];
    if (paths.length > 0) {
      await this.jobRepository.collectFollowups(() =>
        this.jobRepository.queue({ name: JobName.FileDelete, data: { files: paths } }),
      );
    }
  }

  private async applyPhysicalDeduplicationToGeneratedFile(
    file: UpsertFileOptions,
  ): Promise<{ file: UpsertFileOptions; pathToDelete?: string }> {
    if (file.isEdited || !this.isPhysicalDeduplicationGeneratedFile(file.type)) {
      return { file };
    }

    // universal storage is always on: a copy linked to another asset's original shares its generated files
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
    return [
      AssetFileType.Thumbnail,
      AssetFileType.Preview,
      AssetFileType.FullSize,
      AssetFileType.HdrPreview,
      AssetFileType.HdrFullSize,
      AssetFileType.EncodedVideo,
    ].includes(type);
  }

  private toPhysicalFileType(type: AssetFileType) {
    switch (type) {
      case AssetFileType.Thumbnail: {
        return PhysicalFileType.Thumbnail;
      }
      case AssetFileType.HdrPreview: {
        return PhysicalFileType.HdrPreview;
      }
      case AssetFileType.HdrFullSize: {
        return PhysicalFileType.HdrFullSize;
      }
      case AssetFileType.Preview: {
        return PhysicalFileType.Preview;
      }
      case AssetFileType.FullSize: {
        return PhysicalFileType.FullSize;
      }
      case AssetFileType.EncodedVideo: {
        return PhysicalFileType.EncodedVideo;
      }
      default: {
        throw new Error(`Unsupported physical file type: ${type}`);
      }
    }
  }

  private async generateEditedThumbnails(asset: ThumbnailAsset, config: SystemConfig, run?: EditOperationRun) {
    if (asset.type !== AssetType.Image || (asset.files.length === 0 && asset.edits.length === 0)) {
      return;
    }

    const generated = asset.edits.length > 0 ? await this.generateImageThumbnails(asset, config, true) : undefined;

    // FL-39: a still edited master records the same lineage as a video one. The highest-fidelity
    // edited output is the master; the smaller renditions beside it are replaceable previews.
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

    const crop = asset.edits.find((e) => e.action === AssetEditAction.Crop);
    const cropBox = crop
      ? {
          x1: crop.parameters.x,
          y1: crop.parameters.y,
          x2: crop.parameters.x + crop.parameters.width,
          y2: crop.parameters.y + crop.parameters.height,
        }
      : undefined;

    // A cancelled/lost edit returns Skipped. It must not leave visibility changes queued for
    // the enclosing job's successful completion after the operation itself refused publication.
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

  private warnOnTransparencyLoss(isTransparent: boolean, format: ImageFormat, assetId: string) {
    if (isTransparent && format === ImageFormat.Jpeg) {
      this.logger.warn(
        `Asset ${assetId} has transparency but the configured format is ${format} which does not support it, consider using a format that does, such as ${ImageFormat.Webp}`,
      );
    }
  }

  /**
   * FL-1359: a font in Boards. Its facts are read once and kept, and its thumbnail and preview are a
   * specimen picture set in the font. A font that cannot be read or drawn keeps its name and gets a
   * plain tile: it is never reported as damaged, and the job never fails on what the file holds.
   */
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
          // Type 1: ExifTool reads its header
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
    // kept only if the job's result is: a file that changed underneath it leaves no facts behind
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
      if (!readable) throw new Error('The font file was not read');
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
    // The asset's size is its specimen picture's: a font has no size of its own.
    return { files: files.map(({ file }) => file), thumbhash, fullsizeDimensions: FONT_SPECIMEN };
  }

  private getImageFile(
    asset: ThumbnailPathEntity,
    options: ImagePathOptions & { isProgressive: boolean; isTransparent: boolean },
  ) {
    const originalPath = StorageCore.getImagePath(asset, options);
    const path = [
      JobName.AssetGenerateThumbnails,
      JobName.AssetEditThumbnailGeneration,
      JobName.AssetVideoEditGeneration,
    ].includes(queueExecution.getStore()?.claim.name as JobName)
      ? attemptOutputPath(originalPath)
      : originalPath;
    return {
      assetId: asset.id,
      type: options.fileType,
      path,
      isEdited: options.isEdited,
      isProgressive: options.isProgressive,
      isTransparent: options.isTransparent,
    };
  }
}
