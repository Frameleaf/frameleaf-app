import type { ShallowDehydrateObject } from 'kysely';
import type { VECTOR_EXTENSIONS } from 'src/constants.js';
import type { AssetFile } from 'src/database.js';
import type { UploadFieldName } from 'src/dtos/asset-media.dto.js';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { SystemConfig } from 'src/dtos/config.dto.js';
import type { AssetEditActionItem } from 'src/dtos/editing.dto.js';
import type { HardwareCheck } from 'src/dtos/hardware-check.dto.js';
import type { HelpIndex } from 'src/dtos/help.dto.js';
import type { IdenticalFilesState } from 'src/dtos/identical-files.dto.js';
import type { SetMaintenanceModeDto } from 'src/dtos/maintenance.dto.js';
import type { PhotographyBrand, StoredShoot } from 'src/dtos/photography-workspace.dto.js';
import type { StoredPinnedCollection } from 'src/dtos/pinned-collection.dto.js';
import type { ProcessingReconcileSummary } from 'src/dtos/queue-legacy.dto.js';
import type {
  AacProfile,
  AssetOrder,
  AssetType,
  Av1Profile,
  ColorMatrix,
  ColorPrimaries,
  ColorTransfer,
  DownloadFormat,
  DvProfile,
  DvSignalCompatibility,
  ExifOrientation,
  H264Profile,
  HevcProfile,
  ImageFormat,
  IntegrityReport,
  JobName,
  MailConnectionStatus,
  MailSignInProvider,
  MemoryType,
  QueueName,
  StorageFolder,
  SyncEntityType,
  SystemMetadataKey,
  TranscodeTarget,
  UserMetadataKey,
} from 'src/enum.js';
import type { DesktopModelFailures } from 'src/repositories/desktop-ml.repository.js';
import type { PrintStoreSettings } from 'src/repositories/print.repository.js';
import type { ClientsPaymentsState } from 'src/services/clients-payments.service.js';
import type { DesktopAssistancePolicyRegistry } from 'src/services/desktop-assistance-policy.service.js';
import type { BackupSequenceState as InternalBackupSequenceState } from 'src/utils/backup-sequence.js';
import type { CloudDescriptionEstimateRecord } from 'src/utils/cloud-description-batch.js';
import type { CloudMlJobEstimateRecord, CloudMlJobUpgradeRecord } from 'src/utils/cloud-ml-job.js';
import type { ConfigHistory } from 'src/utils/config-history.js';
import type { DesktopChoices } from 'src/utils/desktop-choice.js';
import type { DuplicateKeepRule } from 'src/utils/duplicate-keep-rules.js';
import type { BackupRunReport } from 'src/utils/frameleaf-cloud-backup.js';
import type { PushNotice } from 'src/utils/frameleaf-push.js';
import type { SuppressionPreferences } from 'src/utils/hidden-content.js';
import type { HolidayShow } from 'src/utils/holiday-photos.js';
import type { NotificationLocalePreferences } from 'src/utils/notification-locale.js';
import type { OvernightState } from 'src/utils/overnight.js';
import type { Rational } from 'src/utils/rational-time.js';
import type { RecoveryMlBinding, RecoveryMlOverlay, RecoveryMlRegistry } from 'src/utils/recovery-ml-authority.js';
import type { SmartSearchScale } from 'src/utils/smart-search-copy.js';
import type { FrameleafEventOccurrence } from 'src/utils/workflow-event.js';
import type { WorkflowSource } from 'src/utils/workflow-source.js';
import type { Mocked } from 'vitest';

// ============================================================================
// Frameleaf 1.4.0 Core Server Domain Types
// ============================================================================

// ============================================================================
// 1. Utility, Reflection & JSON Schema Primitives
// ============================================================================

/** Recursive partial helper preserving `Date` values and array shapes. */
export type DeepPartial<T> = T extends Date
  ? T
  : T extends Array<infer Item>
    ? DeepPartial<Item>[]
    : T extends object
      ? { [Key in keyof T]?: DeepPartial<T[Key]> }
      : T;

/** Extracts the public property surface of a repository class. */
export type RepositoryInterface<T extends object> = Pick<T, keyof T>;

/** Accepts either a hydrated record or Kysely's shallowly dehydrated equivalent. */
export type MaybeDehydrated<T> = T | ShallowDehydrateObject<T>;

/** Extracts a constructible class signature for dependency injection and test helpers. */
export type ClassConstructor<T> = T extends new (...args: infer Args) => infer Instance
  ? new (...args: Args) => Instance
  : new (...args: any[]) => unknown;

/** Maps a tuple of class constructors to their real or Vitest-mocked instances. */
export type ClassConstructorsToInstances<T extends readonly ClassConstructor<unknown>[]> = {
  [Index in keyof T]: InstanceType<T[Index]> | Mocked<InstanceType<T[Index]>>;
};

/** Primitive JSON Schema node types supported by plugin configuration schemas. */
export type JSONSchemaType = 'string' | 'number' | 'integer' | 'boolean' | 'object';

/** Declarative property descriptor for plugin and workflow JSON schemas. */
export type JSONSchemaProperty = {
  type: JSONSchemaType;
  array?: boolean;
  default?: any;
  description?: string;
  enum?: string[];
  properties?: Record<string, JSONSchemaProperty>;
  required?: string[];
};

/** Supported PostgreSQL vector extension names. */
export type VectorExtension = (typeof VECTOR_EXTENSIONS)[number];

/** Installed and available version pair reported for a database vector extension. */
export interface ExtensionVersion {
  installedVersion: string | null;
  availableVersion: string | null;
  name: VectorExtension;
}

// ============================================================================
// 2. Uploads, Storage Assets & Synchronization Contracts
// ============================================================================

/** Multer upload file augmented with Frameleaf upload UUID and content digests. */
export interface FrameleafFile extends Express.Multer.File {
  /** Whole-file SHA-256 checksum. */
  checksum: Buffer;
  /** Optional whole-file SHA-1 checksum for legacy client pre-checks. */
  legacyChecksum?: Buffer;
  uuid: string;
}

/** Normalized uploaded file payload passed through ingestion services. */
export interface UploadFile {
  originalPath: string;
  originalName: string;
  size: number;
  uuid: string;
  checksum: Buffer;
  legacyChecksum?: Buffer;
}

/** Arbitrary multipart form fields accompanying an upload request. */
export interface UploadBody {
  [key: string]: unknown;
  filename?: string;
}

/** Authenticated upload context handed to upload pipeline handlers. */
export type UploadRequest = {
  file: UploadFile;
  body: UploadBody;
  fieldName: UploadFieldName;
  auth: AuthDto | null;
};

/** Grouped asset and sidecar file arrays parsed from a multipart upload. */
export interface UploadFiles {
  sidecarData: FrameleafFile[];
  assetData: FrameleafFile[];
}

/** Shared batch membership contract implemented by album and memory repositories. */
export interface IBulkAsset {
  addAssetIds: (id: string, assetIds: string[]) => Promise<void>;
  removeAssetIds: (id: string, assetIds: string[]) => Promise<void>;
  getAssetIds: (id: string, assetIds: string[]) => Promise<Set<string>>;
}

/** Minimum asset projection required by storage template and file migration routines. */
export type StorageAsset = {
  id: string;
  ownerId: string;
  type: AssetType;
  isExternal: boolean;
  livePhotoVideoId: string | null;
  checksum: Buffer;
  originalPath: string;
  originalFileName: string;
  /** Asset-specific library path while sharing a deduplicated physical original. */
  libraryPath?: string | null;
  physicalOriginalFileId?: string | null;
  fileSizeInByte: number | null;
  fileCreatedAt: Date;
  timeZone: string | null;
  make: string | null;
  model: string | null;
  lensModel: string | null;
  files: AssetFile[];
};

/** Client acknowledgement token returned for a delta synchronization event. */
export type SyncAck = {
  updateId: string;
  type: SyncEntityType;
  extraId?: string;
};

// ============================================================================
// 3. Still Image Decoding, Thumbnails & Video Probing/Transcoding
// ============================================================================

/** Pixel width and height pair for a decoded image or video frame. */
export interface ImageDimensions {
  height: number;
  width: number;
}

/** Raw pixel buffer layout metadata passed into libvips decoding. */
export type RawImageInfo = {
  channels: 1 | 2 | 3 | 4;
  height: number;
  width: number;
};

/**
 * Decoder rung that opened a still image: `strict`/`lenient` use libvips,
 * external fallbacks cover specialized codecs, and `embedded` uses the container preview.
 */
export type StillRung = 'strict' | 'lenient' | 'djpeg' | 'jxrlib' | 'magick' | 'ffmpeg' | 'embedded';

/** Encoding parameters for full-size still derivatives. */
export type FullsizeImageOptions = {
  enabled: boolean;
  format: ImageFormat;
  quality: number;
  progressive?: boolean;
};

/** Encoding parameters for resized still thumbnails and previews. */
export type ImageOptions = {
  size: number;
  format: ImageFormat;
  quality: number;
  progressive?: boolean;
};

type DecodeImageOptions = {
  processInvalidImages: boolean;
  colorspace: string;
  edits?: AssetEditActionItem[];
  raw?: RawImageInfo;
};

/** Options controlling still image decoding into an in-memory buffer. */
export interface DecodeToBufferOptions extends DecodeImageOptions {
  /** Limits fallback depth (`strict` stops after strict libvips; `pixels` excludes embedded previews). */
  ladder?: 'strict' | 'pixels';
  orientation?: ExifOrientation;
  fit?: 'inside';
  size?: number;
}

export type GenerateThumbnailOptions = Pick<ImageOptions, 'format' | 'quality' | 'progressive'> & DecodeToBufferOptions;
export type GenerateThumbhashOptions = DecodeImageOptions;

/** FFmpeg video signal range (`tv` limited MPEG range, `pc` full JPEG range). */
export type VideoColorRange = 'tv' | 'pc';

/** Runtime LUT conversion specification for turning camera Log video into Rec.709. */
export interface LogConversion {
  /** Human-readable Log profile label used for logging and rendition keys. */
  label: string;
  /** Absolute filesystem path to the generated `.cube` LUT. */
  lutPath: string;
  /** Source Y'CbCr matrix used during decoding. */
  inputMatrix: 'bt709' | 'bt2020';
  /** Source signal range matched by the generated LUT. */
  inputRange: 'tv' | 'pc';
}

/** Probed video track metadata produced by ffprobe and consumed by playback/Studio pipelines. */
export interface VideoStreamInfo {
  index: number;
  codecName: string | null;
  profile: H264Profile | HevcProfile | Av1Profile | null;
  level: number | null;
  pixelFormat: string;
  bitrate: number;

  // Geometry & orientation
  width: number;
  height: number;
  /** Coded pixel width prior to display-aspect-ratio scaling when non-square pixels are present. */
  codedWidth?: number;
  rotation: number;
  /** True when the container display matrix mirrors the frame horizontally or vertically. */
  mirrored?: boolean;
  /** Spherical video (`sv3d`) projection identifier reported by ffprobe. */
  projection?: string | null;

  // Timing & cadence
  frameCount: number;
  frameRate: number | null;
  timeBase: number | null;
  /** Exact rational time base in seconds per tick. */
  timeBaseRational?: Rational | null;
  /** Exact rational average frame cadence. */
  frameRateRational?: Rational | null;
  /** Nominal rational frame rate for variable-frame-rate detection. */
  nominalFrameRateRational?: Rational | null;
  /** Track duration in seconds when declared by the container. */
  duration?: number | null;
  /** First presentation timestamp in seconds for audio-video alignment. */
  startTime?: number | null;

  // Colorimetry, HDR & runtime conversion directives
  colorPrimaries: ColorPrimaries;
  colorMatrix: ColorMatrix;
  colorTransfer: ColorTransfer;
  /** Signal range (`tv` or `pc`) reported by ffprobe, or null if unspecified. */
  colorRange?: VideoColorRange | null;
  dvProfile: DvProfile | null;
  dvLevel: number | null;
  dvBlSignalCompatibilityId: DvSignalCompatibility | null;
  /** Ephemeral Log-to-Rec.709 LUT configuration attached during transcode/thumbnail jobs. */
  logConversion?: LogConversion | null;
  /** Ephemeral indicator enabling libplacebo reshaping for Dolby Vision profile 5 playback copies. */
  dolbyVisionReshape?: boolean;
}

/** Probed audio track metadata including optional channel layout and timing fields. */
export interface AudioStreamInfo {
  index: number;
  codecName: string | null;
  profile: AacProfile | null;
  bitrate: number;
  /** Channel count when probed; left undefined/null when unknown to avoid implicit downmixes. */
  channels?: number | null;
  channelLayout?: string | null;
  sampleRate?: number | null;
  /** Track duration in seconds when declared by the container. */
  duration?: number | null;
  /** First audio sample presentation timestamp in seconds. */
  startTime?: number | null;
}

/** Probed container data stream (such as telemetry or timecode tracks). */
export interface DataStreamInfo {
  index: number;
  handlerName: string | null;
  codecTag: string | null;
}

/** Container-level format summary returned by ffprobe. */
export interface VideoFormat {
  duration: number;
  bitrate: number;
  formatName?: string;
  formatLongName?: string;
  /** Container start timecode (`HH:MM:SS:FF` or drop-frame `;`), or null if absent. */
  timecode?: string | null;
}

/** Aggregated probe result across container format and media/data tracks. */
export interface VideoInfo {
  format: VideoFormat;
  videoStreams: VideoStreamInfo[];
  audioStreams: AudioStreamInfo[];
  dataStreams?: DataStreamInfo[];
}

/** Packet-level video timing metadata used for exact HLS segmentation and timeline alignment. */
export interface VideoPacketInfo {
  /** Verified non-discard presentation endpoints; null/absent when unsafe to measure. */
  presentation?: { startPts: number; endPts: number } | null;
  /** Exact uniform presentation slot spacing in ticks, or null when irregular. */
  presentationCadenceTicks?: number | null;
  /** Minimum presentation timestamp in source ticks for nonzero-origin streams. */
  startPts?: number;
  /** True when scanned packet durations vary across the stream. */
  variableFrameRate?: boolean;
  /** Sum of source packet durations including pre-roll discard packets. */
  totalDuration: number;
  /** Count of post-discard packets. */
  packetCount: number;
  /** Target CFR output frame count derived from packet count and format duration. */
  outputFrames: number;
  /** All keyframe presentation timestamps in source ticks. */
  keyframePts: number[];
  /** Optional post-discard frame PTS array in presentation order. */
  framePts?: number[];
  /** Cumulative packet duration up to and including each keyframe. */
  keyframeAccDuration: number[];
  /** Individual packet duration for each keyframe. */
  keyframeOwnDuration: number[];
}

/** Prepared ffmpeg invocation options and progress tracking bounds for a transcode pass. */
export interface TranscodeCommand {
  twoPass: boolean;
  inputOptions: string[];
  outputOptions: string[];
  progress: {
    percentInterval: number;
    frameCount: number;
  };
}

/** Encoder tuning flags applied to playback transcode commands. */
export interface VideoTuning {
  lowLatency: boolean;
  strictGop: boolean;
}

/** Parameters required to assemble an adaptive HLS segment transcode command. */
export interface HlsCommandOptions {
  target: TranscodeTarget;
  inputPath: string;
  initFilename: string;
  playlistFilename: string;
  segmentFilename: string;
  segmentDuration: number;
  startSegment: number;
  packetCount: number;
  timeBase: number;
  totalDuration: number;
  seekSeconds?: number;
}

/** Target, minimum, and maximum bitrate envelope with unit label. */
export interface BitrateDistribution {
  target: number;
  min: number;
  max: number;
  unit: string;
}

/** Software or hardware codec strategy producing full-file and HLS ffmpeg commands. */
export interface VideoCodecSWConfig {
  getCommand(
    target: TranscodeTarget,
    video: VideoStreamInfo,
    audio?: AudioStreamInfo,
    format?: VideoFormat,
  ): TranscodeCommand;
  getHlsCommand(options: HlsCommandOptions, video: VideoStreamInfo, audio?: AudioStreamInfo): string[];
}

/** Options passed to ffprobe media inspection calls. */
export interface ProbeOptions {
  signal?: AbortSignal;
  countFrames: boolean;
}

/** Detected host video acceleration device nodes. */
export interface VideoInterfaces {
  mali: boolean;
  dri: string[];
}

/** Persisted hardware transcode health and latest benchmark diagnostics. */
export type VideoCardState = {
  /** Timestamp of the most recent GPU fallback to software encoding, or null when healthy. */
  failedAt: string | null;
  /** Acceleration backend active when fallback occurred (`ffmpeg.accel`). */
  accel: string | null;
  /** Measured software-vs-hardware slowdown ratio from the latest paired test. */
  slowdown?: number | null;
  /** Outcome of the latest manual GPU playback-copy self-test. */
  lastTest: {
    at: string;
    ok: boolean;
    encoder: string | null;
    speed: number | null;
    softwareSpeed: number | null;
    error: string | null;
  } | null;
};

// ============================================================================
// 4. Queue Job Payloads
// ============================================================================

/** Queues that support configurable multi-worker concurrency. */
export type ConcurrentQueueName = Exclude<
  QueueName,
  | QueueName.StorageTemplateMigration
  | QueueName.FacialRecognition
  | QueueName.DuplicateDetection
  | QueueName.BackupDatabase
>;

/** Origin context attached to entity-scoped background jobs. */
export type JobSource = 'upload' | 'sidecar-write' | 'copy' | 'edit' | 'motion-photo';

/** Aggregated queue job counts across execution buckets. */
export interface JobCounts {
  waiting: number;
  active: number;
  delayed: number;
  paused: number;
  completed: number;
  failed: number;
  /** Follow-up steps among queued jobs for items already in flight. */
  followUp?: number;
}

/** Base flags shared by queue job payloads. */
export interface IBaseJob {
  includeSetAside?: boolean;
  force?: boolean;
}

/** Job payload supporting deferred scheduling in milliseconds. */
export interface IDelayedJob extends IBaseJob {
  /** Minimum delay before execution in milliseconds. */
  delay?: number;
}

/** Standard single-entity job payload. */
export interface IEntityJob extends IBaseJob {
  id: string;
  source?: JobSource;
  notify?: boolean;
  reconcileUnfinished?: boolean;
  replacementSidecar?: string;
}

/** Entity job supporting optional deferral during high load. */
export interface IDeferrableJob extends IEntityJob {
  deferred?: boolean;
}

/** Batch job flags used for scheduled overnight runs and cluster scopes. */
export interface INightlyJob extends IBaseJob {
  clusterGroupId?: string;
  nightly?: boolean;
}

/** Thumbnail generation job payload including HDR and on-demand flags. */
export interface IGenerateThumbnailsJob extends IEntityJob {
  /** Indicates Library Care requested thumbnails after validating file readability. */
  afterCare?: boolean;
  /** Generates only HDR preview/fullsize derivatives after SDR thumbnails exist. */
  hdrCopies?: boolean;
  /** Prioritized generation triggered when viewing an on-demand external library asset. */
  onDemand?: boolean;
}

/** Permanent asset deletion job payload. */
export interface IAssetDeleteJob extends IEntityJob {
  deleteOnDisk: boolean;
}

/** Physical file removal payload with transaction-safe rollback and trash metadata. */
export interface IDeleteFilesJob extends IBaseJob {
  files: Array<string | null | undefined>;
  /** Asset identifier checked before deletion so rolled-back removals keep all files. */
  removedAssetId?: string;
  /** Owner identifier used to dispatch durable deletion listeners. */
  removedAssetOwnerId?: string;
  /** Primary original file metadata routed to file trash with hex-encoded checksum. */
  original?: {
    assetId: string;
    ownerId: string;
    path: string;
    originalFileName: string;
    checksum: string;
    sizeInBytes: number;
  };
  additionalOriginals?: NonNullable<IDeleteFilesJob['original']>[];
}

/** External library file-batch sync or removal job payload. */
export interface ILibraryFileJob {
  libraryId: string;
  paths: string[];
  progressCounter?: number;
  totalAssets?: number;
}

/** External library bulk asset-id synchronization payload. */
export interface ILibraryBulkIdsJob {
  libraryId: string;
  assetIds: string[];
  importPaths: string[];
  exclusionPatterns: string[];
  progressCounter: number;
  totalAssets: number;
}

/** Person-group-scoped job payload. */
export interface IPersonJob {
  personGroupId: string;
  ownerId: string;
}

/** Refreshes generated descriptions and video captions after person or face identity edits. */
export interface IPersonIdentityRefreshJob {
  ownerId: string;
  personGroupIds?: string[];
  assetIds?: string[];
}

/** Associates an edit render job with a tracked `media_operation` record. */
export interface IEditOperationJob {
  operationId?: string;
}

/** Single print region and quarter-turn rotation extracted during scan splitting. */
export type ScanCropJobItem = {
  quad: [number, number][];
  rotation: number;
};

/** Identical-files check job payload supporting resume and import-derived runs. */
export interface IIdenticalFilesCheckJob {
  importRunId?: string;
  resume?: boolean;
  id?: string;
}

/** Post-commit follow-up job for duplicate resolution sidecars, locks, and trash state. */
export type IDuplicateResolutionLifecycleJob = {
  id: string;
  userId: string;
  force: boolean;
  sidecarIds: string[];
  lockedIds: string[];
  trashIds: string[];
  /** Retained photo reference recorded for trashed iCloud copies after merge commit. */
  successor?: { keptId: string; trashedAt: string };
  /** Kept photos newly put in an album, for the copies other people have of it. */
  placed?: { albumId: string; assetId: string }[];
};

/** Local analytics collector payload tracking automatic retry attempts. */
export interface IAnalyticsCollectJob {
  attempt?: number;
}

/** Partner-sharing v2 backfill job payload. */
export interface IPartnerBackfillJob {
  sharedWithId: string;
  sharedById: string;
}

/** Copies a shared source asset into a partner's library. */
export interface IPartnerCopyAssetJob {
  /** Set when the job waits for the deletion of a copy removed before. */
  delay?: number;
  partnerSharedById: string;
  targetOwnerId: string;
  sourceAssetId: string;
}

/** Copies a shared source album into a partner's library. */
export interface IPartnerCopyAlbumJob {
  partnerSharedById: string;
  targetOwnerId: string;
  sourceAlbumId: string;
}

/** Propagates edited fields from a source asset or album to active partner copies. */
export interface IPartnerPropagateJob {
  fields: string[];
  sourceId: string;
  kind: 'asset' | 'album';
}

/** Removes all copies owned by `ownerId` that came from `partnerSharedById`. */
export interface IPartnerRemoveCopiesJob {
  ownerId: string;
  partnerSharedById: string;
}

/** Resumable backfill of eligible assets (and linked albums) from a shared space into a member's library. */
export interface ISharedSpaceSyncBackfillJob {
  spaceId: string;
  userId: string;
}

/** Copies one eligible asset from a shared space into a synced member's library. */
export interface ISharedSpaceCopyAssetJob {
  /** As in `IPartnerCopyAssetJob`. */
  delay?: number;
  spaceId: string;
  sourceAssetId: string;
  targetOwnerId: string;
}

/** Copies one linked album from a shared space into a synced member's library. */
export interface ISharedSpaceCopyAlbumJob {
  spaceId: string;
  sourceAlbumId: string;
  targetOwnerId: string;
}

/** Removes all copies owned by `ownerId` that came from `sharedSpaceId`. */
export interface ISharedSpaceRemoveCopiesJob {
  ownerId: string;
  sharedSpaceId: string;
}

/** Media Health missing or corrupt scan job payload. */
export interface IMediaHealthScanJob extends IBaseJob {
  runId?: string;
  missingRunId?: string;
  corruptRunId?: string;
  assetIds?: string[];
  userId?: string;
}

/** Resumable search job locating replacements for missing or damaged media files. */
export interface IMediaHealthLocateJob extends IBaseJob {
  runId?: string;
  ids?: string[];
  userId?: string;
  pending?: boolean;
  searchId?: string;
  delay?: number;
  managedSearch?: {
    cursor: Array<{ path: string; after?: string }>;
    matches: Record<string, Record<string, Array<'sha1' | 'sha256'>>>;
    pending?: string[];
  };
}

/** Bulk deletion job for confirmed corrupt assets. */
export interface IMediaHealthDeleteCorruptJob extends IBaseJob {
  userId: string;
  ids: string[];
}

/** Replaces a confirmed damaged asset file with freshly uploaded bytes, or with a copy of a file found on the drive. */
export interface IMediaHealthPutBackUploadJob extends IEntityJob {
  path: string;
  device?: string;
  /** FL-2458: the file at `path` was found on the drive and is never removed. */
  keepSource?: boolean;
}

/** Automated per-asset Library Care inspection and self-repair job payload. */
export interface IMediaHealthFixAssetJob extends IEntityJob {
  /** `found`: a missing photo whose contents Frameleaf has a copy of (FL-2458). */
  from: 'preview' | 'check' | 'import' | 'person' | 'found';
  message?: string;
  attempt?: number;
  redoRepair?: boolean;
  delay?: number;
  requeue?: number;
  waits?: number;
  backupWaits?: number;
  searched?: boolean;
  stage?: 'backups' | 'treat';
  startedAt?: string;
  retry?: string;
}

/** Inline CID image attachment embedded in outbound HTML emails. */
export type EmailImageAttachment = {
  cid: string;
  path: string;
  filename: string;
};

/** Outbound email delivery payload. */
export interface IEmailJob {
  to: string;
  subject: string;
  html: string;
  text: string;
  imageAttachments?: EmailImageAttachment[];
  /** Authorization context re-verified when rendering album notification mail. */
  albumMailContext?: {
    albumId: string;
    recipientId: string;
    kind: 'invite' | 'update';
    senderName?: string;
  };
}

/** Welcome email job payload for newly created accounts. */
export interface INotifySignupJob extends IEntityJob {
  /** @deprecated Ignored; retained only for deserializing older queued payloads. */
  password?: string;
}

/** Album invitation email notification job payload. */
export interface INotifyAlbumInviteJob extends IEntityJob {
  /** FL-2491: who shared it, so the notification can show their face. Absent on jobs queued before that. */
  senderId?: string;
  senderName: string;
  recipientId: string;
}

/** Batched album update email notification job payload. */
export interface INotifyAlbumUpdateJob extends IEntityJob, IDelayedJob {
  recipientId: string;
  senderId?: string;
  senderName?: string;
}

/** Encrypted mobile push delivery payload. */
export interface IPushDeliverJob extends IBaseJob {
  notice: PushNotice;
}

/** Top-level file integrity verification job flags. */
export interface IIntegrityJob {
  refreshOnly?: boolean;
  manual?: boolean;
  includeMissing?: boolean;
  skipExternalLibrariesSince?: string;
}

/** Deletes all integrity findings matching an optional report category. */
export interface IIntegrityDeleteReportTypeJob {
  type?: IntegrityReport;
}

/** Deletes a specific set of integrity findings by identifier and path. */
export interface IIntegrityDeleteReportsJob {
  reports: {
    id: string;
    path: string;
    assetId: string | null;
    fileAssetId: string | null;
  }[];
}

/** Batch check for untracked files discovered on disk. */
export interface IIntegrityUntrackedFilesJob {
  type: 'asset' | 'asset_file';
  paths: string[];
  runId?: string;
  manual?: boolean;
}

/** Batch check for expected asset or derivative paths missing from storage. */
export interface IIntegrityMissingFilesJob {
  runId?: string;
  items: ({ path: string; reportId: string | null } & (
    { assetId: string; fileAssetId: null } | { assetId: null; fileAssetId: string }
  ))[];
}

/** Path batch linked to optional existing integrity report rows. */
export interface IIntegrityPathWithReportJob {
  items: { path: string; reportId: string | null }[];
  runId?: string;
}

/** Checksum re-verification batch for tracked asset files. */
export interface IIntegrityPathWithChecksumJob {
  items: {
    path: string;
    reportId: string | null;
    checksum?: string | null;
    checksumAlgorithm?: string | null;
  }[];
}

// ============================================================================
// 5. Job Dispatch Registry (`JobItem`, `Jobs`, `JobOf`)
// ============================================================================

type JobEntry<TName extends JobName, TData> = { name: TName; data: TData };
type OptionalJobEntry<TName extends JobName, TData = IBaseJob> = { name: TName; data?: TData };

type MediaProcessingJobItem =
  | JobEntry<JobName.MediaImport, IEntityJob>
  | JobEntry<JobName.ICloudSync, IEntityJob>
  | JobEntry<JobName.ICloudRelations, { id: string; ownerId: string }>
  | JobEntry<JobName.AssetEncodeVideoQueueAll, IBaseJob>
  | JobEntry<JobName.AssetEncodeVideo, IEntityJob>
  | JobEntry<JobName.AssetWarmFilmstrip, IEntityJob>
  | JobEntry<JobName.StudioHdrProxyGenerate, IEntityJob>
  | JobEntry<JobName.AssetVideoEditGeneration, IEntityJob & IEditOperationJob & { versionId?: string }>
  | JobEntry<JobName.AssetGenerateThumbnailsQueueAll, IBaseJob>
  | JobEntry<JobName.AssetGenerateThumbnails, IGenerateThumbnailsJob>
  | JobEntry<JobName.AssetPaletteExtract, IEntityJob & { sourceRevision: string }>
  | JobEntry<JobName.AssetPaletteQueueAll, IBaseJob & { afterId?: string }>
  | JobEntry<JobName.BestPhotosScoreQueueAll, IBaseJob & { limit?: number; after?: string }>
  | JobEntry<JobName.BestPhotosScore, IEntityJob & { force?: boolean }>
  | JobEntry<JobName.FrameDepthMap, IEntityJob>
  | JobEntry<JobName.AssetExtractMetadataQueueAll, IBaseJob>
  | JobEntry<JobName.AssetExtractMetadata, IEntityJob>
  | JobEntry<JobName.SidecarQueueAll, IBaseJob>
  | JobEntry<JobName.SidecarCheck, IEntityJob>
  | JobEntry<
      JobName.SidecarWrite,
      IEntityJob & { releaseDateLock?: boolean | Array<'dateTimeOriginal' | 'timeZone'>; facesOnly?: boolean }
    >;

type LibraryAndStorageJobItem =
  | OptionalJobEntry<JobName.StorageTemplateMigration>
  | JobEntry<JobName.StorageTemplateMigrationSingle, IEntityJob>
  | OptionalJobEntry<JobName.PhysicalDeduplicationMigrationDryRun>
  | OptionalJobEntry<JobName.PhysicalDeduplicationMigrationApply>
  | OptionalJobEntry<JobName.IdenticalFilesCheck, IIdenticalFilesCheckJob>
  | OptionalJobEntry<JobName.FileMigrationQueueAll>
  | JobEntry<JobName.AssetFileMigration, IEntityJob>
  | JobEntry<JobName.PersonFileMigration, IPersonJob>
  | JobEntry<JobName.FileDelete, IDeleteFilesJob>
  | JobEntry<JobName.AssetDelete, IAssetDeleteJob>
  | OptionalJobEntry<JobName.AssetDeleteCheck>
  | OptionalJobEntry<JobName.AssetEmptyTrash>
  | JobEntry<JobName.LibrarySyncFiles, ILibraryFileJob>
  | JobEntry<JobName.LibrarySyncFilesQueueAll, IEntityJob>
  | JobEntry<JobName.LibrarySyncAssetsQueueAll, IEntityJob>
  | JobEntry<JobName.LibrarySyncAssets, ILibraryBulkIdsJob>
  | JobEntry<JobName.LibraryRemoveAsset, ILibraryFileJob>
  | JobEntry<JobName.LibraryDelete, IEntityJob>
  | OptionalJobEntry<JobName.LibraryScanQueueAll>
  | OptionalJobEntry<JobName.LibraryScanRun>
  | JobEntry<JobName.LibraryFolderAlbumSync, IEntityJob>
  | JobEntry<JobName.LibraryDeleteCheck, IBaseJob>;

type PeopleAndEnrichmentJobItem =
  | JobEntry<JobName.AssetDetectFacesQueueAll, IBaseJob>
  | JobEntry<JobName.AssetDetectFaces, IEntityJob & { preserveImportedFaces?: boolean; onThisServer?: boolean }>
  | JobEntry<JobName.FaceEyeScoreQueueAll, IBaseJob>
  | JobEntry<JobName.FaceEyeScore, IEntityJob>
  | JobEntry<JobName.FacialRecognitionQueueAll, INightlyJob>
  | JobEntry<JobName.FacialRecognition, IDeferrableJob & { force?: boolean }>
  | JobEntry<JobName.ProfileImageRepair, Record<string, never>>
  | JobEntry<JobName.PersonGenerateThumbnail, IPersonJob & { onDemand?: boolean }>
  | JobEntry<JobName.PersonIdentityRefresh, IPersonIdentityRefreshJob>
  | JobEntry<JobName.PersonReset, { id: string; undo?: boolean }>
  | OptionalJobEntry<JobName.PersonCleanup, IBaseJob & { mergeCandidatesOwnerId?: string }>
  | JobEntry<JobName.SmartSearchQueueAll, IBaseJob>
  | JobEntry<JobName.SmartSearch, IEntityJob & { onThisServer?: boolean }>
  | JobEntry<JobName.SmartSearchPostprocess, IEntityJob>
  | JobEntry<JobName.AssetMetadataPostprocess, IEntityJob & { firstExtraction?: boolean }>
  | JobEntry<
      JobName.ImageEnrichmentPostprocess,
      IEntityJob & {
        lockedIds?: string[];
        description?: boolean;
        cloudDescription?: boolean;
        videoMomentCaptions?: boolean;
        searchDestinationId?: string;
        planRun?: boolean;
      }
    >
  | JobEntry<JobName.AssetDetectDuplicatesQueueAll, IBaseJob>
  | JobEntry<JobName.AssetDetectDuplicates, IEntityJob & { recheckAfter?: string }>
  | JobEntry<JobName.DuplicateResolutionLifecycle, IDuplicateResolutionLifecycleJob>
  | JobEntry<JobName.AssetGenerateVideoDuplicateFramesQueueAll, IBaseJob>
  | JobEntry<JobName.AssetGenerateVideoDuplicateFrames, IEntityJob>
  | JobEntry<JobName.AssetVideoFingerprintQueueAll, IBaseJob>
  | JobEntry<JobName.AssetVideoFingerprint, IEntityJob>
  | JobEntry<JobName.OcrQueueAll, IBaseJob>
  | JobEntry<JobName.Ocr, IEntityJob>
  | JobEntry<JobName.ImageDescriptionQueueAll, IBaseJob>
  | JobEntry<JobName.ImageDescription, IEntityJob & { onlyAffected?: boolean }>
  | JobEntry<JobName.VideoMomentCaptions, IEntityJob>
  | OptionalJobEntry<JobName.VideoUnderstandingQueueAll>
  | JobEntry<JobName.VideoUnderstanding, IEntityJob>
  | JobEntry<JobName.VideoUnderstandingRematch, { personGroupId: string; id?: string; ownerId?: string }>
  | JobEntry<JobName.NsfwDetectionQueueAll, IBaseJob>
  | JobEntry<JobName.NsfwDetection, IEntityJob>
  | JobEntry<JobName.PetRecognitionQueueAll, IBaseJob & { userId?: string }>
  | JobEntry<JobName.PetRecognition, IEntityJob & { runId?: string }>
  | JobEntry<JobName.PetRecognitionNearest, { petId: string; assetId: string }>
  | OptionalJobEntry<JobName.AutoStackQueueAll>
  | JobEntry<JobName.AutoStack, { userId: string; assetId?: string }>
  | OptionalJobEntry<
      JobName.SmartAlbumReevaluateAll,
      IBaseJob & { kind?: keyof SystemConfig['smartAlbums']['builtIn'] }
    >
  | JobEntry<JobName.SmartAlbumReevaluate, IEntityJob & { kind?: keyof SystemConfig['smartAlbums']['builtIn'] }>;

type MaintenanceAndIntegrityJobItem =
  | OptionalJobEntry<JobName.AuditTableCleanup>
  | OptionalJobEntry<JobName.DatabaseBackup>
  | OptionalJobEntry<JobName.BackupSequence>
  | OptionalJobEntry<JobName.OvernightSequence, { manual?: boolean }>
  | OptionalJobEntry<JobName.AnalyticsCollect, IAnalyticsCollectJob>
  | OptionalJobEntry<JobName.UserDeleteCheck>
  | OptionalJobEntry<JobName.UserAccessEnd>
  | JobEntry<JobName.UserDelete, IEntityJob>
  | OptionalJobEntry<JobName.UserSyncUsage>
  | OptionalJobEntry<JobName.SessionCleanup>
  | OptionalJobEntry<JobName.HlsSessionCleanup>
  | OptionalJobEntry<JobName.TagCleanup>
  | OptionalJobEntry<JobName.DescriptionFillerTagCleanup>
  | OptionalJobEntry<JobName.AutomaticTagCleanup, IBaseJob & { delay?: number }>
  | JobEntry<JobName.VersionCheck, IBaseJob>
  | JobEntry<JobName.MediaHealthScanMissing, IMediaHealthScanJob>
  | JobEntry<JobName.MediaHealthLocateMissing, IMediaHealthLocateJob>
  | JobEntry<JobName.MediaHealthScanCorrupt, IMediaHealthScanJob>
  | JobEntry<JobName.MediaHealthDeleteCorrupt, IMediaHealthDeleteCorruptJob>
  | JobEntry<JobName.MediaHealthFixAsset, IMediaHealthFixAssetJob>
  | JobEntry<JobName.MediaHealthPutBackUpload, IMediaHealthPutBackUploadJob>
  | JobEntry<JobName.LockedSeal, { id: string }>
  | JobEntry<JobName.LockedUnseal, { id: string }>
  | JobEntry<JobName.LockedRewrap, { id: string }>
  | JobEntry<JobName.LockedSweep, { userId?: string; delay?: number }>
  | OptionalJobEntry<JobName.LegacyClaimRelease>
  | JobEntry<JobName.PrintOrderRender, IEntityJob>
  | OptionalJobEntry<JobName.PrintOrderSync>
  | OptionalJobEntry<JobName.IntegrityUntrackedFilesQueueAll, IIntegrityJob>
  | JobEntry<JobName.IntegrityUntrackedFiles, IIntegrityUntrackedFilesJob>
  | JobEntry<JobName.IntegrityUntrackedFilesRefresh, IIntegrityPathWithReportJob>
  | OptionalJobEntry<JobName.IntegrityMissingFilesQueueAll, IIntegrityJob>
  | JobEntry<JobName.IntegrityMissingFiles, IIntegrityPathWithReportJob>
  | JobEntry<JobName.IntegrityMissingFilesRefresh, IIntegrityPathWithReportJob>
  | OptionalJobEntry<JobName.IntegrityChecksumFiles, IIntegrityJob>
  | OptionalJobEntry<JobName.IntegrityChecksumFilesRefresh, IIntegrityPathWithChecksumJob>
  | JobEntry<JobName.IntegrityDeleteReportType, IIntegrityDeleteReportTypeJob>
  | JobEntry<JobName.IntegrityDeleteReports, IIntegrityDeleteReportsJob>;

type CloudAndNotificationsJobItem =
  | OptionalJobEntry<JobName.MemoryCleanup>
  | OptionalJobEntry<JobName.MemoryGenerate>
  | JobEntry<JobName.HolidayMessagePrepare, { id?: string; force?: boolean }>
  | OptionalJobEntry<JobName.LandmarkMatchAll>
  | OptionalJobEntry<
      JobName.LandmarkInfer,
      IBaseJob & { id?: string; trigger?: 'metadata' | 'embedding'; delay?: number }
    >
  | OptionalJobEntry<JobName.PlaceNameBackfill, IBaseJob & { delay?: number }>
  | OptionalJobEntry<JobName.ContentCredentialsBackfill, IBaseJob & { delay?: number; cameraDetails?: true }>
  | JobEntry<JobName.AlbumSuggestionAutoAdd, IEntityJob>
  | JobEntry<JobName.AlbumSuggestionOutfit, IEntityJob>
  | JobEntry<JobName.AlbumCleanupScan, { userId: string }>
  | JobEntry<JobName.AlbumCleanupApply, { id: string }>
  | JobEntry<JobName.DateDoctorScan, { userId: string }>
  | OptionalJobEntry<JobName.DateDoctorScanQueueAll>
  | JobEntry<JobName.AssetDetectRotation, IEntityJob>
  | OptionalJobEntry<JobName.AssetDetectRotationQueueAll, { userId?: string; force?: boolean }>
  | JobEntry<JobName.LocationHistoryImport, IEntityJob>
  | JobEntry<JobName.LocationFillPropose, IEntityJob>
  | JobEntry<JobName.LocationFillApply, IEntityJob>
  | JobEntry<JobName.LocationFillUndo, IEntityJob>
  | JobEntry<JobName.MemoryExport, IEntityJob>
  | OptionalJobEntry<JobName.NotificationsCleanup>
  | OptionalJobEntry<JobName.PhotographyCampaignSend>
  | JobEntry<JobName.SendMail, IEmailJob>
  | JobEntry<JobName.NotifyAlbumInvite, INotifyAlbumInviteJob>
  | JobEntry<JobName.NotifyAlbumUpdate, INotifyAlbumUpdateJob>
  | JobEntry<JobName.NotifyUserSignup, INotifySignupJob>
  | JobEntry<JobName.FrameleafHeartbeat, IBaseJob>
  | JobEntry<JobName.FrameleafLicenseRefresh, IBaseJob>
  | JobEntry<JobName.CloudMlDescriptionBatch, IBaseJob>
  | JobEntry<JobName.CloudMlLibraryBatch, IBaseJob>
  | JobEntry<JobName.CloudBackupSchedule, IBaseJob>
  | JobEntry<JobName.CloudBackupVerify, IBaseJob>
  | JobEntry<JobName.PushDeliver, IPushDeliverJob>
  | OptionalJobEntry<JobName.PushBackupStaleCheck>
  | JobEntry<JobName.PartnerBackfill, IPartnerBackfillJob>
  | JobEntry<JobName.PartnerCopyAsset, IPartnerCopyAssetJob>
  | JobEntry<JobName.PartnerCopyAlbum, IPartnerCopyAlbumJob>
  | JobEntry<JobName.PartnerPropagate, IPartnerPropagateJob>
  | JobEntry<JobName.PartnerRemoveCopies, IPartnerRemoveCopiesJob>
  | JobEntry<JobName.SharedSpaceSyncBackfill, ISharedSpaceSyncBackfillJob>
  | JobEntry<JobName.SharedSpaceCopyAsset, ISharedSpaceCopyAssetJob>
  | JobEntry<JobName.SharedSpaceCopyAlbum, ISharedSpaceCopyAlbumJob>
  | JobEntry<JobName.SharedSpaceRemoveCopies, ISharedSpaceRemoveCopiesJob>;

type WorkflowAndEditorJobItem =
  | JobEntry<
      JobName.WorkflowAssetTrigger,
      {
        workflowId: string;
        assetId: string;
        batchId?: string;
        source?: WorkflowSource;
        embedding?: string;
        embeddingKey?: string;
        causation?: string[];
        runId?: string;
        attempt?: number;
        executionId?: string;
        fromStepId?: string;
        path?: Array<{ blockId: string; pathId: string | null }>;
        values?: Record<string, string>;
        resume?: { waitId: string; blockId: string };
        sourceSha256?: string;
        definitionSha256?: string;
        manual?: boolean;
        runsWhileOff?: boolean;
      }
    >
  | JobEntry<JobName.WorkflowEventDispatch, { event: FrameleafEventOccurrence }>
  | JobEntry<
      JobName.WorkflowEventTrigger,
      {
        workflowId: string;
        event: FrameleafEventOccurrence;
        runId: string;
        executionId: string;
        attempt?: number;
        fromStepId?: string;
        definitionSha256?: string;
      }
    >
  | JobEntry<JobName.PhotographyWorkflowRender, IEntityJob & IDelayedJob>
  | JobEntry<
      JobName.PhotographyBulkGallery,
      IEntityJob & IDelayedJob & { ownerId: string; batchId: string; retryPublication?: boolean }
    >
  | JobEntry<JobName.AssetEditThumbnailGeneration, IEntityJob & IEditOperationJob>
  | JobEntry<JobName.DevelopImport, IEntityJob & IDelayedJob>
  | JobEntry<JobName.ScanSplit, IEntityJob & { crops: ScanCropJobItem[] }>
  | JobEntry<JobName.AssetDevelopRender, IEntityJob & IDelayedJob & IEditOperationJob>;

/** Discriminated union of every queue job name and its typed payload. */
export type JobItem =
  | MediaProcessingJobItem
  | LibraryAndStorageJobItem
  | PeopleAndEnrichmentJobItem
  | MaintenanceAndIntegrityJobItem
  | CloudAndNotificationsJobItem
  | WorkflowAndEditorJobItem;

/** Lookup table mapping each `JobName` to its payload type. */
export type Jobs = { [K in JobItem['name']]: (JobItem & { name: K })['data'] };

/** Extracts the payload type for a specific `JobName`. */
export type JobOf<T extends JobName> = Jobs[T];

// ============================================================================
// 6. Frameleaf Cloud Identity, Licensing, Wallet & Outbound Mail
// ============================================================================

/** Actionable refusal codes returned by Frameleaf Cloud during server link registration. */
export type FrameleafCloudLinkRefusal =
  'instance-limit' | 'server-refused' | 'instance-id-taken' | 'key-already-linked' | 'region-mismatch';

/** Remote command permissions granted by the server administrator to Frameleaf Cloud. */
export type FrameleafCloudPermissions = {
  allowRemoteEnable: boolean;
  allowBackupTrigger: boolean;
  allowEntitlementRefresh: boolean;
};

/** Persisted Frameleaf Cloud link record, device-flow state, OIDC registration, and heartbeat bookkeeping. */
export type FrameleafCloudLink = {
  status: 'unlinked' | 'pending' | 'linked' | 'revoked';
  /** Base URL of the Frameleaf Cloud environment this link belongs to. */
  cloudUrl: string;
  instanceId?: string;
  accountId?: string;
  accountLabel?: string;
  /** Account data region (`eu`, `na`) selecting the regional processing gateway. */
  dataRegion?: string;
  linkedAt?: string;
  lastContactAt?: string;
  revoked?: { at: string; reason: string };
  lastError?: string;
  /** Active RFC 8628 device authorization session awaiting user approval. */
  pending?: {
    deviceCode: string;
    userCode: string;
    verificationUri: string;
    verificationUriComplete: string;
    expiresAt: string;
    intervalSeconds: number;
    nextPollAt: string;
    startedBy?: string;
  };
  /** Region pair recorded after a headless link token region-mismatch refusal. */
  lastRegionMismatch?: { accountRegion: string; requestedRegion?: string };
  lastLinkResult?: 'approved' | 'denied' | 'expired';
  lastLinkRefusal?: FrameleafCloudLinkRefusal;
  /** Unspent approved device-flow link token held across a region-mismatch retry. */
  heldLink?: {
    linkToken: string;
    accountRegion: string;
    requestedRegion?: string;
    startedBy?: string;
  };
  permissions?: FrameleafCloudPermissions;
  /** Public OIDC client configuration provisioned by Frameleaf Cloud. */
  oidc?: {
    issuer: string;
    clientId: string;
    registrationEndpoint?: string;
    scope: string;
    roleClaim: string;
    storageLabelClaim: string;
  };
  services?: Record<string, unknown>;
  store?: string;
  /** Desired cloud-controlled feature switches; cleared on unlink or revoke. */
  desired?: { remoteAccess: boolean; cloudBackup: boolean };
  heartbeat?: {
    nextAt?: string;
    failures: number;
    lastFailureAt?: string;
    cloneSuspected?: boolean;
    relinkRequested?: boolean;
    relinkReason?: 'command' | 'key';
    keyRecovery?: { nextAttemptAt?: string; closed?: boolean };
    observedIp?: string | null;
    shownNotices?: Record<string, string>;
    customHostnameFailure?: {
      host: string;
      state: 'failing' | 'failed' | 'caa_blocked' | 'missing';
      noticedAt: string;
    };
  };
  /** SHA-256 hashes of consumed headless link tokens. */
  usedLinkTokens?: string[];
  /** SHA-256 marker persisted before submitting a headless link token to prevent ambiguous retries. */
  pendingLinkToken?: { hash: string; startedAt: string };
};

/** Shared boot identifier written on startup and reported on cloud heartbeats. */
export type FrameleafBoot = {
  bootId: string;
  startedAt: string;
};

/** Public half of this server's Ed25519 identity (private keys reside in 0600 files). */
export type FrameleafInstanceIdentity = {
  instanceId: string;
  kid: string;
  publicJwk: { kty: 'OKP'; crv: 'Ed25519'; x: string };
  keyFile: string;
  createdAt: string;
  retiring?: { kid: string; keyFile: string; until: string; rotationId: string };
  candidate?: { kid: string; keyFile: string; since: string };
  rotationNeeded?: { since: string; until: string };
};

/** Cached `/.well-known/frameleaf-services` endpoint discovery document. */
export type FrameleafServiceDiscovery = {
  fetchedAt: string;
  validUntil: string;
  cloudUrl: string;
  document: {
    version: number;
    issuer: string;
    api: string;
    ml: Record<string, string>;
  };
};

/** Verified JWS claims inside a Frameleaf licence certificate (epoch seconds). */
export type FrameleafLicenseClaims = {
  iss: string;
  aud: string;
  sub: string;
  iid: string;
  cnf?: { jkt?: string };
  lic?: { id?: string; last4?: string; kind?: string };
  ent: string[];
  lim?: Record<string, number>;
  lic_exp: number | null;
  upd?: { after?: number; url?: string };
  grace_days?: number;
  iat: number;
  nbf?: number;
  exp: number;
  jti?: string;
};

/** Verified Frameleaf licence certificate record and scheduled refresh metadata. */
export type FrameleafLicense = {
  certificate: string;
  kind: 'server' | 'individual' | 'plan';
  source: 'key' | 'file' | 'account';
  kid: string;
  keyHint?: string;
  activationId?: string;
  claims: FrameleafLicenseClaims;
  verifiedAt: string;
  refreshedAt?: string;
  nextRefreshAt?: string;
  lastRefreshError?: string;
};

/** Server licence store separating supporter keys from Frameleaf Cloud plan certificates. */
export type FrameleafLicenseStore = {
  key: FrameleafLicense | null;
  plan: FrameleafLicense | null;
  noticeState?: 'active' | 'grace' | 'expired';
  planDeclined?: { accountId: string | null; linkedAt: string | null };
  pendingKeyRemovals?: { licenseId: string | null; activationId: string | null; user?: string }[];
};

/** Plan discount schedule published by Frameleaf Cloud heartbeats. */
export type FrameleafPricing = {
  pricesVersion: string;
  licensedDiscountPercent: number;
  individualDiscountPercent?: number;
  effectiveFrom: string;
};

/** Active and scheduled pricing records persisted in system metadata. */
export type FrameleafPricingState = {
  current: FrameleafPricing | null;
  pending?: FrameleafPricing;
};

/** Cloud ML token suspension record scoped to a specific cloud link. */
export type FrameleafMlSuspension = {
  reason: 'clone-suspected';
  cloudUrl: string;
  instanceId: string;
  since: string;
};

/** Cached Frameleaf AI Wallet balance snapshot in USD. */
export type FrameleafMlWallet = {
  balanceUsd: number;
  heldUsd: number;
  dailyCapUsd: number | null;
  spentTodayUsd: number;
  topUpUrl: string | null;
  autoTopUp?: boolean;
  settingsUrl?: string | null;
  updatedAt: string;
};

/** Sealed Hugging Face model-download key and latest validation result. */
export type ModelDownloadKeyState = {
  sealed: string;
  savedAt: string;
  state: 'accepted' | 'refused';
  checkedAt: string;
};

/** Sealed server-generated C2PA signing keypair and certificate chain (FL-913). */
export type ContentCredentialSigningKeyState = {
  sealed: string;
  createdAt: string;
  fingerprint: string;
};

/** One-time administrator notice summarizing migrated cloud ML destinations. */
export type FrameleafCloudMigrationNotice = {
  removedDestinations: Array<{ name: string; workloads: string[] }>;
  cancelledOperations: number;
  revokedRenderWorkers?: number;
  createdAt: string;
};

/** Pending photos collected for automatic Frameleaf Cloud description batches. */
export type FrameleafCloudDescriptionQueue = {
  items: Array<{ assetId: string; ownerId: string; queuedAt: string }>;
  lastBatchAt: Record<string, string>;
};

/** Pending photos collected for Frameleaf Cloud CLIP or face recognition batches. */
export type FrameleafCloudLibraryQueue = {
  items: Array<{ assetId: string; ownerId: string; workload: 'clip' | 'face'; queuedAt: string }>;
};

/** Sealed OAuth outbound email account connection (Gmail or Microsoft). */
export type FrameleafMailConnection = {
  id: string;
  provider: MailSignInProvider;
  email: string;
  status: MailConnectionStatus;
  sealedRefreshToken: string;
  connectedAt: string;
  needsSignInSince?: string;
};

/** Ephemeral in-flight mail OAuth authorization state with sealed PKCE verifier. */
export type FrameleafMailSignIn = {
  signInId: string;
  provider: MailSignInProvider;
  userId: string;
  sealed: string;
  expiresAt: string;
};

// ============================================================================
// 7. Cloud Backup & Remote Access Edge State
// ============================================================================

/** Key custody mode for a cloud backup bucket encryption key. */
export type CloudBackupKeyMode = 'server' | 'own-stored' | 'own-memory';

/** Storage backend kind for cloud backups. */
export type CloudBackupTarget = 'managed' | 'byo-s3';

/** Summary of a cloud backup run measured in individual uploaded files. */
export type FrameleafCloudBackupRun = {
  operationId: string;
  status: 'running' | 'waiting-for-key' | 'completed' | 'failed' | 'cancelled';
  startedAt: string;
  finishedAt?: string;
  uploaded: number;
  skipped: number;
  missing: number;
  kept?: number;
  bytesUploaded: number;
  manifestKey?: string;
  error?: string;
};

/** Outcome summary of a cloud backup restore operation. */
export type FrameleafCloudBackupRestore = {
  operationId: string;
  scope: 'files' | 'asset' | 'album' | 'database' | 'library';
  manifestKey: string;
  status: 'completed' | 'failed' | 'cancelled';
  at: string;
  files: number;
  bytes: number;
  skipped: number;
  replaced: number;
  destination?: string;
  databaseFile?: string;
  recreated?: number;
  detailsRestored?: number;
  encryptedWithOlderKey?: number;
  lockedKeysKept?: number;
  error?: string;
};

/** Outcome summary of a sampled or full cloud backup integrity verification. */
export type FrameleafCloudBackupVerification = {
  operationId: string;
  depth: 'sample' | 'full';
  at: string;
  status: 'passed' | 'degraded' | 'failed';
  checked: number;
  missing: number;
  mismatched: number;
  degradedManifests: number;
  error?: string;
};

/** Outcome summary of a cloud backup retention pruning run. */
export type FrameleafCloudBackupPrune = {
  operationId: string;
  dryRun: boolean;
  at: string;
  manifestsKept: number;
  manifestsRemoved: number;
  objectsRemoved: number;
  bytesRemoved: number;
  dumpsRemoved: number;
};

/** Latest grant and storage usage report for Frameleaf-managed backup storage. */
export type FrameleafCloudBackupManaged = {
  storageId?: string;
  location?: {
    locationId: string;
    cityId: string;
    city: string;
    country: string;
    countryCode: string;
  };
  readOnly: boolean;
  readOnlyReason: string | null;
  quotaBytes: number;
  usage?: {
    measuredAt: string | null;
    bytesCurrent: number;
    objects: number;
    allowanceBytes: number;
    extraBlocks: number;
  };
  checkedAt: string;
  refusal?: string;
};

/** Persisted cloud backup claim, key fingerprint, schedules, and recent operational results. */
export type FrameleafCloudBackup = {
  target: CloudBackupTarget;
  bucketRef: string;
  endpoint: string;
  region: string;
  bucket: string;
  instanceId: string;
  claimedAt: string;
  keyMode: CloudBackupKeyMode;
  keyFingerprint: string;
  reconciledAt?: string;
  lastRun?: FrameleafCloudBackupRun;
  lastSuccessAt?: string;
  lastManifestKey?: string;
  /** FL-2020: bytes saved in the newest completed backup (`sum(size - storedSize)`). */
  bytesSaved?: number;
  lastCheckAt?: string;
  lastVerify?: FrameleafCloudBackupVerification;
  lastFullVerifyAt?: string;
  lastPrune?: FrameleafCloudBackupPrune;
  managed?: FrameleafCloudBackupManaged;
  escrow?: { storedAt: string; keyVersion?: number };
  lastRestore?: FrameleafCloudBackupRestore;
  scheduledRunDueAt?: string;
  uploadHoursPausedRunId?: string;
  drillDueAt?: string;
  unreportedRuns?: BackupRunReport[];
};

/** Remote-access enrolment descriptor returned by Frameleaf Cloud. */
export type FrameleafRemoteEnrollment = {
  cloudUrl: string;
  instanceId: string;
  label: string;
  domain: string;
  names: { relay: string; lanPattern: string; ipv6Pattern: string };
  relay: { id: string; host: string; port: number };
  caa: { issue: string; validationMethods: string; accountUri: string | null };
  certProfile: string;
  renewBeforeDays: number;
  cloneSuspected: boolean;
  linkedAt?: string;
  enrolledAt: string;
};

/** Public certificate metadata managed by the Frameleaf edge worker. */
export type FrameleafEdgeCertificate = {
  names: string[];
  serial: string;
  issuer: string;
  notBefore: string;
  notAfter: string;
  reported: boolean;
};

/** Renewal schedule and exponential backoff tracking for edge TLS certificate issuance. */
export type FrameleafEdgeIssuance = {
  failures: number;
  lastError?: string;
  lastAttemptAt?: string;
  nextAttemptAt?: string;
  nextCheckAt?: string;
};

/** Advertised connection candidate reported to Frameleaf Cloud and clients. */
export type FrameleafRemoteConnection = {
  kind: 'local' | 'wan' | 'relay' | 'ipv6';
  uri: string;
  protocol: 'http' | 'https';
  address: string;
  port: number;
  local: boolean;
  relay: boolean;
  ipv6: boolean;
  custom: boolean;
  dnsRebindingProtection: boolean;
  httpsRequired: boolean;
  verified: boolean;
};

/** Chosen `*.frameleaf.net` server name and active redirect history. */
export type FrameleafRemoteName = {
  instanceId: string;
  name: string | null;
  address: string | null;
  relayAddress: string | null;
  routed: boolean;
  previous: Array<{ name: string; address: string; redirectUntil: string }>;
  checkedAt: string;
};

/** Result of an administrator-initiated remote access diagnostic test. */
export type FrameleafRemoteAccessTest = {
  at: string;
  ok: boolean;
  checks: Array<{ id: string; ok: boolean; detail: string }>;
};

/** FL-2371: the home-network enrolment (`POST /v1/local/enroll`): the label, its LAN names and CAA parameters only. */
export type FrameleafLocalEnrollment = {
  cloudUrl: string;
  instanceId: string;
  label: string;
  domain: string;
  names: { lanPattern: string };
  caa: { issue: string; validationMethods: string; accountUri: string | null };
  certProfile: string;
  renewBeforeDays: number;
  enrolledAt: string;
};

/**
 * FL-2371: the secure address on the home network (`https://<a-b-c-d>.<label>.<domain>:<port>`), as the
 * edge worker last saw it. Free for every server; never a key.
 */
export type FrameleafLocalHttps = {
  /** `waiting`: Frameleaf Cloud rations new certificates and has not admitted this server yet. */
  status: 'off' | 'waiting' | 'issuing' | 'ready' | 'error';
  reason: string | null;
  /** `<label>.<domain>`, once enrolled. */
  suffix: string | null;
  port: number;
  certificateExpiresAt: string | null;
  /** The home addresses the listener answers names for; a name for any other address is refused. */
  addresses: string[];
  /** While `waiting`: when Frameleaf Cloud is asked again. */
  retryAt?: string;
  /** The home-mode enrolment; absent in remote mode, whose enrolment covers the same names. */
  enrollment?: FrameleafLocalEnrollment;
};

/** Live operational snapshot published by the active remote-access edge worker. */
export type FrameleafRemoteAccess = {
  status: 'off' | 'idle' | 'starting' | 'ready' | 'error';
  bootId: string;
  updatedAt: string;
  reason: string | null;
  names?: FrameleafRemoteEnrollment;
  acmeAccountUri?: string;
  certificate?: FrameleafEdgeCertificate | null;
  certificateIssuance?: FrameleafEdgeIssuance;
  customCertificate?: (FrameleafEdgeCertificate & { host: string }) | null;
  customCertificateIssuance?: FrameleafEdgeIssuance & { host: string };
  nameCertificate?: (FrameleafEdgeCertificate & { hosts: string[] }) | null;
  nameCertificateIssuance?: FrameleafEdgeIssuance & { hosts: string[] };
  relay: {
    connected: boolean;
    relayId?: string;
    host?: string;
    latencyMs?: number;
    connectedAt?: string;
    bytesIn?: number;
    bytesOut?: number;
    lastError?: string;
    lastErrorAt?: string;
    disconnectedSince?: string | null;
    revoked?: boolean;
    needsPlan?: boolean;
  };
  direct: {
    listening: boolean;
    port: number;
    mapping?: { externalPort: number; method: 'manual' | 'upnp' | 'nat-pmp' } | null;
    cgnatSuspected: boolean;
    allowWan?: boolean;
    externalIp?: string | null;
    mappingError?: string | null;
    guidance?: 'bridge' | null;
    wan?: { key: string; uri: string | null; verified: boolean; reason: string | null; checkedAt: string } | null;
  };
  candidates: FrameleafRemoteConnection[];
  /** FL-2371: the secure address on the home network; absent in a state written before it existed. */
  localHttps?: FrameleafLocalHttps;
};

/** Home LAN address reported by the container LAN discovery sidecar. */
export type FrameleafHomeAddress = {
  updatedAt: string;
  url: string;
};

// ============================================================================
// 8. Server Operational State & `SystemMetadata`
// ============================================================================

/** Metadata payload for an `OnThisDay` memory record. */
export type OnThisDayData = {
  year: number;
};

/** Typed metadata payloads keyed by `MemoryType`. */
export interface MemoryData {
  [MemoryType.OnThisDay]: OnThisDayData;
}

/** Watermarks tracking completed memory generation runs across memory categories. */
export type MemoriesState = {
  lastOnThisDayDate: string;
  lastEventStoryDate?: string;
  lastYearInReviewYear?: number;
  lastPersonRecapYear?: number;
  lastWeeklyRecapWeek?: string;
};

/** Cached version check result and stable local rollout seed. */
export type VersionCheckMetadata = {
  checkedAt: string;
  releaseVersion: string;
  rolloutSeed?: string;
};

/** Per-folder mount check toggles stored in system flags. */
export type SystemFlags = {
  mountChecks: Record<StorageFolder, boolean>;
};

/** Active or inactive maintenance mode record. */
export type MaintenanceModeState =
  { isMaintenanceMode: true; secret: string; action?: SetMaintenanceModeDto } | { isMaintenanceMode: false };

/** Lease state held while Frameleaf Manager relocates the media library. */
export type LibraryMovePauseState = {
  operationId: string;
  pausedAt: string;
  leaseExpiresAt: string;
  queues: string[];
  lastContactAt?: string;
};

/** Recorded canonical path of the Frameleaf media directory. */
export type MediaLocation = {
  location: string;
};

/** First-run setup flow variant selected for a new or existing library. */
export type FrameleafSetupFlow = 'new' | 'existing';

/** Password-free persisted progress for the first-run setup wizard. */
export type FrameleafSetupState = {
  completed: boolean;
  completedAt: string | null;
  flow: FrameleafSetupFlow | null;
  progress: Record<string, unknown> | null;
  updatedAt: string | null;
};

/** Re-exported backup sequence state stored under `SystemMetadataKey.BackupSequence`. */
export type BackupSequenceState = InternalBackupSequenceState;

/** Recorded restore verification timestamps for database metadata and original media. */
export type BackupRestoreVerification = {
  metadataVerifiedAt?: string | null;
  originalsVerifiedAt?: string | null;
  verifiedBy?: string | null;
  drillReportId?: string | null;
};

/** Active integrity check progress counters. */
export type IntegrityCheckRun = {
  runId: string;
  startedAt: string;
  batches: number | null;
  done: number;
};

/** Per-report-type last completion timestamps and in-flight run trackers. */
export type IntegrityCheckRuns = Partial<Record<IntegrityReport, { lastRunAt?: string; current?: IntegrityCheckRun }>>;

/** Historical record of a completed, paused, or stopped file integrity check. */
export type IntegrityCheckHistoryEntry = {
  type: IntegrityReport;
  startedAt: string;
  finishedAt: string;
  outcome: 'completed' | 'paused' | 'stopped';
  found: number;
  checked: number | null;
  encrypted?: number;
};

/** Metadata key for learned embedding dimensions of user-specified CLIP models. */
export const CUSTOM_CLIP_MODELS_KEY = 'custom-clip-models' as SystemMetadataKey;

/** Metadata key for household Frame display settings. */
export const FRAMES_SETTINGS_KEY = 'frames-settings' as SystemMetadataKey;

/** Metadata key for the LAN address reported by the home discovery sidecar. */
export const FRAMELEAF_HOME_ADDRESS_KEY = 'frameleaf-home-address' as SystemMetadataKey;

/** Typed schema map for every persisted key in `system_metadata`. */
/** `after` is the last photo matched against this place data, '' before the first; absent once every photo is. */
export type CommunityState = { lastUpdate: string; after?: string };

export interface SystemMetadata extends Record<SystemMetadataKey, Record<string, any>> {
  // Desktop assistance, onboarding & core server state
  [SystemMetadataKey.FrameleafDesktopAssistance]: DesktopAssistancePolicyRegistry;
  [SystemMetadataKey.FrameleafDesktopModelFailures]: DesktopModelFailures;
  [SystemMetadataKey.AdminOnboarding]: { isOnboarded: boolean };
  [SystemMetadataKey.MaintenanceMode]: MaintenanceModeState;
  [SystemMetadataKey.FrameleafLibraryMovePause]: LibraryMovePauseState;
  [SystemMetadataKey.MediaLocation]: MediaLocation;
  [SystemMetadataKey.IdenticalFiles]: IdenticalFilesState;
  [SystemMetadataKey.FrameleafSetup]: FrameleafSetupState;
  [SystemMetadataKey.SystemConfig]: DeepPartial<SystemConfig>;
  [SystemMetadataKey.SystemFlags]: DeepPartial<SystemFlags>;
  [SystemMetadataKey.SystemConfigHistory]: ConfigHistory;
  [SystemMetadataKey.EffectiveConfigEpoch]: {
    format: 1;
    epoch: number;
    sourceKind: 'database' | 'file';
    digest: string;
    trashEnabled: boolean;
    recoveryMl?: RecoveryMlOverlay;
    recoveryMlBinding?: RecoveryMlBinding;
  };
  [SystemMetadataKey.FrameleafRecoveryMlAuthority]: RecoveryMlRegistry;

  // Geodata, faces, people care & memories
  [SystemMetadataKey.FacialRecognitionState]: { lastRun?: string };
  [SystemMetadataKey.FaceModelState]: { modelName: string };
  [SystemMetadataKey.SmartSearchScale]: SmartSearchScale;
  [SystemMetadataKey.PeopleCareState]: {
    uprightPassAt?: string;
    mergeCandidatesAt?: string;
    mergeCandidatesDistance?: number;
    splitCandidatesAt?: string;
    splitCandidatesDistance?: number;
    /** When names were first shared within recognition groups made before names were shared. */
    familyNamesAt?: string;
  };
  [SystemMetadataKey.PlaceNamesState]: { sha256?: string };
  [SystemMetadataKey.CommunityState]: CommunityState;
  [SystemMetadataKey.ReverseGeocodingState]: {
    lastUpdate?: string;
    lastImportFileName?: string;
    restoring?: boolean;
  };
  [SystemMetadataKey.MemoriesState]: MemoriesState;
  [SystemMetadataKey.VersionCheckState]: VersionCheckMetadata;

  // Frameleaf Cloud link, identity, licensing, billing & mail
  [SystemMetadataKey.FrameleafCloudLink]: FrameleafCloudLink;
  [SystemMetadataKey.FrameleafInstance]: FrameleafInstanceIdentity;
  [SystemMetadataKey.FrameleafServerId]: { id: string; createdAt: string };
  [SystemMetadataKey.FrameleafServiceDiscovery]: FrameleafServiceDiscovery;
  [SystemMetadataKey.FrameleafMlWallet]: FrameleafMlWallet;
  [SystemMetadataKey.ModelDownloadKey]: ModelDownloadKeyState;
  [SystemMetadataKey.ContentCredentialSigningKey]: ContentCredentialSigningKeyState;
  [SystemMetadataKey.ClientsPayments]: ClientsPaymentsState;
  [SystemMetadataKey.FrameleafLicense]: FrameleafLicenseStore;
  [SystemMetadataKey.FrameleafPricing]: FrameleafPricingState;
  [SystemMetadataKey.FrameleafBoot]: FrameleafBoot;
  [SystemMetadataKey.FrameleafMlSuspension]: FrameleafMlSuspension;
  [SystemMetadataKey.FrameleafCloudBackup]: FrameleafCloudBackup;
  [SystemMetadataKey.FrameleafRemoteAccess]: FrameleafRemoteAccess;
  [SystemMetadataKey.FrameleafRemoteName]: FrameleafRemoteName;
  [SystemMetadataKey.FrameleafRemoteAccessTest]: FrameleafRemoteAccessTest;
  [SystemMetadataKey.FrameleafMailConnection]: FrameleafMailConnection;
  [SystemMetadataKey.FrameleafMailSignIn]: FrameleafMailSignIn;
  [SystemMetadataKey.FrameleafCloudMigrationNotice]: FrameleafCloudMigrationNotice;
  [SystemMetadataKey.FrameleafCloudDescriptionQueue]: FrameleafCloudDescriptionQueue;
  [SystemMetadataKey.FrameleafCloudLibraryQueue]: FrameleafCloudLibraryQueue;
  [SystemMetadataKey.FrameleafCloudDescriptionEstimates]: { records: CloudDescriptionEstimateRecord[] };
  [SystemMetadataKey.FrameleafCloudMlJobEstimates]: {
    records: CloudMlJobEstimateRecord[];
    upgrades?: CloudMlJobUpgradeRecord[];
    prepared?: { dir: string; ownerId: string; at: string }[];
  };

  // Diagnostics, integrity, schedules & cleanup markers
  [SystemMetadataKey.HardwareCheck]: HardwareCheck;
  [SystemMetadataKey.HelpIndex]: { index: HelpIndex; etag: string | null; fetchedAt: string };
  [SystemMetadataKey.IntegrityChecksumCheckpoint]: { date?: string };
  [SystemMetadataKey.IntegrityCheckRuns]: IntegrityCheckRuns;
  [SystemMetadataKey.IntegrityCheckHistory]: { entries: IntegrityCheckHistoryEntry[] };
  [SystemMetadataKey.IntegrityCheckStop]: { requestedAt: string };
  [SystemMetadataKey.LibraryProgressSamples]: { samples: { at: string; done: Record<string, number> }[] };
  [SystemMetadataKey.OvernightRedo]: { queues: string[]; bestPhotos?: boolean };
  [SystemMetadataKey.VideoCardState]: VideoCardState;
  [SystemMetadataKey.VideoCardAuto]: { at: string };
  [SystemMetadataKey.MlUnavailableBehaviour]: {
    whenUnavailable: 'wait' | 'fallback' | 'stop';
    notified?: Record<string, string>;
  };
  [SystemMetadataKey.DesktopWorkChoice]: { workloads?: DesktopChoices };
  [SystemMetadataKey.DuplicateRecompare]: { requestedAt: string };
  [SystemMetadataKey.BackupRestoreVerification]: BackupRestoreVerification;
  [SystemMetadataKey.BackupSequence]: BackupSequenceState;
  [SystemMetadataKey.ApiKeyLastUsed]: Record<string, string>;
  [SystemMetadataKey.ProcessingReconcileLastRun]: ProcessingReconcileSummary;
  [SystemMetadataKey.QueuePausedAt]: Record<string, string>;
  [SystemMetadataKey.OvernightSequence]: OvernightState;
  [SystemMetadataKey.ContentCredentialsBackfill]: {
    readVersion: number;
    afterId: string | null;
    done: boolean;
    keepsPassedOver?: boolean;
  };
  [SystemMetadataKey.OverviewDismissed]: { ids: string[] };
  [SystemMetadataKey.FileFixSourceRoots]: string[];
  [SystemMetadataKey.DescriptionFillerTagCleanup]: { completedAt: string; assets: number; deletedTags: number };
  [SystemMetadataKey.AutomaticTagCleanup]: {
    completedAt?: string;
    afterAssetId?: string;
    assets: number;
    deletedTags: number;
  };
}

// ============================================================================
// 9. User Preferences & `UserMetadata`
// ============================================================================

/** Which design the web app shows: `classic` is the original one, `v2` is Frameleaf 2.0. */
export const LOOK_DESIGNS = ['classic', 'v2'] as const;
/** The two views of Frameleaf 2.0. */
export const LOOK_VIEWS = ['everyday', 'advanced'] as const;
/** How large the photo at the top of Everyday's pages is. */
export const LIBRARY_COVERS = ['full', 'compact', 'off'] as const;
/** The workspaces that join the Everyday menu once they have been opened. */
export const LOOK_WORKSPACES = ['boards', 'studio', 'clients'] as const;

/** Every page the Frameleaf 2.0 sidebar and top bar can show. Library and Settings are always there, so they are not listed. */
export const LOOK_FEATURES = [
  'favorites',
  'bestPhotos',
  'recentlyAdded',
  'memories',
  'people',
  'places',
  'explore',
  'documents',
  'tags',
  'folders',
  'feed',
  'allShared',
  'sharedLinks',
  'boards',
  'studio',
  'clients',
  'create',
  'prints',
  'sentOut',
  'tidy',
  'libraryCare',
  'activity',
  'automations',
  'support',
  'locked',
  'archive',
  'trash',
] as const;
export type LookFeature = (typeof LOOK_FEATURES)[number];

/** Where a feature can appear: the parts of the sidebar, the top bar, or only in search (`hidden`). */
export const LOOK_SPOTS = ['main', 'shared', 'explore', 'foot', 'bar', 'used', 'hidden'] as const;
export type LookSpot = (typeof LOOK_SPOTS)[number];

/** Reorderable Library sidebar section identifiers. */
export const SIDEBAR_SECTIONS = ['shared', 'explore', 'albums'] as const;

/** Union of configurable Library sidebar section keys. */
export type SidebarSection = (typeof SIDEBAR_SECTIONS)[number];

/** How one Frameleaf 2.0 view is arranged. */
export type LookLayout = {
  lists: Record<LookSpot, LookFeature[]>;
  sectionOrder: SidebarSection[];
  /** 0 lists none, -1 lists every one. */
  albumsCount: number;
  recentAlbumsCount: number;
  spacesCount: number;
  allAlbums: boolean;
};

/** Named search preset stored on a user's preference document. */
export type SavedSearch = {
  name: string;
  query: Record<string, unknown>;
  pinned?: boolean;
};

/** Full per-account preferences document synced across Frameleaf clients. */
export type UserPreferences = {
  develop?: { importXmpEdits: boolean };
  notifications?: NotificationLocalePreferences;
  albums: {
    defaultAssetOrder: AssetOrder;
    showPartnerAlbums: boolean;
    cleanupBannerDismissed: boolean;
    pinned: string[];
    pinnedCustomOrder: boolean;
  };
  folders: {
    enabled: boolean;
    sidebarWeb: boolean;
  };
  clients: {
    enabled: boolean;
  };
  boards: {
    showInPhotos: boolean;
    downloadsPaused: boolean;
  };
  memories: {
    enabled: boolean;
    duration: number;
    sidebarWeb: boolean;
    occasions: boolean;
    occasionRegion: string;
    weeklyRecapPush: boolean;
    onThisDayPush: boolean;
    pushTime: string;
    pushTimeZone: string;
    autoMovies: boolean;
  };
  people: {
    enabled: boolean;
    sidebarWeb: boolean;
    minimumFaces: number;
    suggestInSpaces: boolean;
    includeArchived: boolean;
  };
  ratings: {
    enabled: boolean;
  };
  autoStack: {
    enabled: boolean;
    ask: boolean;
    rawJpeg: boolean;
    rawJpegPrimary: 'jpeg' | 'raw';
    filenameSuffixes: string[];
    preferSuffixOnTop: boolean;
  };
  cloudProcessing: {
    enabled: boolean;
  };
  sharedLinks: {
    enabled: boolean;
    sidebarWeb: boolean;
    defaultExpiryDays: number | null;
  };
  tags: {
    enabled: boolean;
    sidebarWeb: boolean;
  };
  emailNotifications: {
    enabled: boolean;
    albumInvite: boolean;
    albumUpdate: boolean;
    newSignIn: boolean;
  };
  download: {
    archiveSize: number;
    includeEmbeddedVideos: boolean;
    includeSidecar: boolean;
    defaultFormat: DownloadFormat;
  };
  search: {
    includeArchived: boolean;
    classic: boolean;
    cloudConsent: boolean;
  };
  display: {
    dateFormat: 'auto' | 'iso' | 'dmy' | 'mdy';
    hourCycle: 'auto' | 'h12' | 'h23';
  };
  purchase: {
    showSupportBadge: boolean;
    hideBuyButtonUntil: string;
  };
  trash: {
    reuploadUntil: string;
  };
  backup: {
    skipDeleted: {
      enabled: boolean;
      since: string;
    };
  };
  cast: {
    gCastEnabled: boolean;
  };
  privacy: {
    suppression: SuppressionPreferences;
  };
  recentlyAdded: {
    sidebarWeb: boolean;
  };
  libraryView: {
    scrubber: boolean;
    crop: boolean;
    groupBy: string;
    stacksTogether: boolean;
    partnerPhotos: boolean;
    archived: boolean;
    ratings: boolean;
    favorites: boolean;
    badges: boolean;
    timelineTime: boolean;
    timelineNames: boolean;
    browseTime: boolean;
    browseNames: boolean;
    workTime: boolean;
    workNames: boolean;
    quickFilters: boolean;
    quickFilterButtons: string[];
    highlights: boolean;
    cover: (typeof LIBRARY_COVERS)[number];
  };
  pets: {
    sidebarWeb: boolean;
  };
  bestPhotos: {
    enabled: boolean;
    sidebarWeb: boolean;
  };
  sidebar: {
    favorites: boolean;
    archive: boolean;
    locked: boolean;
    explore: boolean;
    places: boolean;
    documents: boolean;
    libraryCare: boolean;
    trash: boolean;
    support: boolean;
    allAlbums: boolean;
    allShared: boolean;
    sharedSpaces: boolean;
    recentAlbums: boolean;
    recentAlbumsCount: number;
    tidy: boolean;
    create: boolean;
    automations: boolean;
    feed: boolean;
    albumsCount: number;
    spacesCount: number;
    sectionOrder: SidebarSection[];
  };
  look: {
    design: (typeof LOOK_DESIGNS)[number];
    view: (typeof LOOK_VIEWS)[number];
    used: (typeof LOOK_WORKSPACES)[number][];
    /** Null until the account arranges that view. */
    layouts: Record<(typeof LOOK_VIEWS)[number], LookLayout | null>;
    /** Whether this account knows about Frameleaf 2.0: it chose a look, or it was created with 2.0 as the default. */
    noteSeen: boolean;
  };
  topNav: {
    boards: boolean;
    clients: boolean;
    studio: boolean;
  };
  lockedPin: {
    relockMinutes: number;
  };
  savedSearches: SavedSearch[];
  duplicates: {
    keepRules: DuplicateKeepRule[];
  };
};

/** Key-value pair referencing a single entry in `UserMetadata`. */
export type UserMetadataItem<T extends keyof UserMetadata = UserMetadataKey> = {
  key: T;
  value: UserMetadata[T];
};

/** Typed schema map for every persisted key in `user_metadata`. */
export interface UserMetadata extends Record<UserMetadataKey, Record<string, any>> {
  [UserMetadataKey.PhotographyWorkspace]: {
    shoots: StoredShoot[];
    brand?: PhotographyBrand;
    printStore?: PrintStoreSettings;
  };
  [UserMetadataKey.PinnedCollections]: { pins: StoredPinnedCollection[] };
  [UserMetadataKey.Preferences]: DeepPartial<UserPreferences>;
  [UserMetadataKey.License]: { kind: 'individual'; keyHint: string; activatedAt: string };
  [UserMetadataKey.Onboarding]: { isOnboarded: boolean };
  [UserMetadataKey.FrameleafCloudTour]: {
    seenAt: string;
    ending: 'finished' | 'skipped' | 'opened-settings' | 'setup';
  };
  [UserMetadataKey.PartnerLockedNotice]: { flaggedAt: string; dismissedAt: string | null };
  [UserMetadataKey.HolidayMessage]: { year: number; playAgain: boolean };
  [UserMetadataKey.HolidayShow]: HolidayShow;
}
