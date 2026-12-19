import { ShallowDehydrateObject } from 'kysely';
import { Mocked } from 'vitest';
import type { HardwareCheck } from 'src/dtos/hardware-check.dto.js';
import type { HelpIndex } from 'src/dtos/help.dto.js';
import type { IdenticalFilesState } from 'src/dtos/identical-files.dto.js';
import type { CloudDescriptionEstimateRecord } from 'src/utils/cloud-description-batch.js';
import type { CloudMlJobEstimateRecord, CloudMlJobUpgradeRecord } from 'src/utils/cloud-ml-job.js';
import type { ConfigHistory } from 'src/utils/config-history.js';
import type { BackupRunReport } from 'src/utils/frameleaf-cloud-backup.js';
import type { PushNotice } from 'src/utils/frameleaf-push.js';
import type { SuppressionPreferences } from 'src/utils/hidden-content.js';
import type { Rational } from 'src/utils/rational-time.js';
import { VECTOR_EXTENSIONS } from 'src/constants.js';
import { AssetFile } from 'src/database.js';
import { UploadFieldName } from 'src/dtos/asset-media.dto.js';
import { AuthDto } from 'src/dtos/auth.dto.js';
import { SystemConfig } from 'src/dtos/config.dto.js';
import { AssetEditActionItem } from 'src/dtos/editing.dto.js';
import { SetMaintenanceModeDto } from 'src/dtos/maintenance.dto.js';
import {
  AacProfile,
  AssetOrder,
  AssetType,
  Av1Profile,
  ColorMatrix,
  ColorPrimaries,
  ColorTransfer,
  DvProfile,
  DvSignalCompatibility,
  ExifOrientation,
  H264Profile,
  HevcProfile,
  ImageFormat,
  IntegrityReport,
  JobName,
  MemoryType,
  QueueName,
  StorageFolder,
  SyncEntityType,
  SystemMetadataKey,
  TranscodeTarget,
  UserMetadataKey,
} from 'src/enum.js';

export type DeepPartial<T> = T extends Date
  ? T
  : T extends Array<infer R>
    ? DeepPartial<R>[]
    : T extends object
      ? { [K in keyof T]?: DeepPartial<T[K]> }
      : T;

export type RepositoryInterface<T extends object> = Pick<T, keyof T>;

export type FullsizeImageOptions = {
  format: ImageFormat;
  quality: number;
  enabled: boolean;
  progressive?: boolean;
};

export type ImageOptions = {
  format: ImageFormat;
  quality: number;
  size: number;
  progressive?: boolean;
};

export type RawImageInfo = {
  width: number;
  height: number;
  channels: 1 | 2 | 3 | 4;
};

type DecodeImageOptions = {
  colorspace: string;
  processInvalidImages: boolean;
  raw?: RawImageInfo;
  edits?: AssetEditActionItem[];
};

/**
 * FL-1356: which decoder opened a still. `strict` and `lenient` are libvips; `djpeg`, `jxrlib`, `magick` and
 * `ffmpeg` are the other decoders tried when libvips cannot open the file; `embedded` is the small preview
 * stored inside the file, shown when nothing can decode the picture itself.
 */
export type StillRung = 'strict' | 'lenient' | 'djpeg' | 'jxrlib' | 'magick' | 'ffmpeg' | 'embedded';

export interface DecodeToBufferOptions extends DecodeImageOptions {
  size?: number;
  fit?: 'inside';
  orientation?: ExifOrientation;
  /**
   * FL-1356: how far down the still ladder a decode may go. Left out, every rung is tried. `strict` stops
   * after the strict decode (the file check wants to hear the complaint); `pixels` stops before the embedded
   * preview, for callers that need the picture itself.
   */
  ladder?: 'strict' | 'pixels';
}

export type GenerateThumbnailOptions = Pick<ImageOptions, 'format' | 'quality' | 'progressive'> & DecodeToBufferOptions;
export type GenerateThumbhashOptions = DecodeImageOptions;

/** A video signal range as ffmpeg names it: `tv` is limited (MPEG) range, `pc` full (JPEG) range. */
export type VideoColorRange = 'tv' | 'pc';

export interface VideoStreamInfo {
  index: number;
  height: number;
  width: number;
  /**
   * The stream's own pixel width as ffprobe reports it. `width` above is the display width (the height
   * times the display aspect ratio), which differs for non-square pixels. Optional and additive.
   */
  codedWidth?: number;
  rotation: number;
  /** Set when the display matrix also flips the picture, which `rotation` alone cannot say. */
  mirrored?: boolean;
  codecName: string | null;
  profile: H264Profile | HevcProfile | Av1Profile | null;
  level: number | null;
  frameCount: number;
  frameRate: number | null;
  timeBase: number | null;
  /**
   * FL-93: the exact source time base, in seconds per tick, as ffprobe reported it
   * (`1/30000`). `timeBase` above keeps only the denominator, which is enough for the HLS
   * playlist maths and loses a numerator when a container has one. Optional and additive: a
   * stream that came from persisted metadata rather than a fresh probe does not carry it.
   */
  timeBaseRational?: Rational | null;
  /**
   * FL-93: the exact average cadence as a rational (`30000/1001`). `frameRate` above is that
   * fraction already flattened into a float, which is not a cadence a timeline can be built on.
   */
  frameRateRational?: Rational | null;
  /** Nominal cadence from ffprobe. Comparing it to the average detects variable cadence. */
  nominalFrameRateRational?: Rational | null;
  /**
   * FL-102: this stream's own duration in seconds, when the container states one. Optional and
   * additive, like the fields above: persisted metadata does not carry it.
   */
  duration?: number | null;
  /**
   * CLD-202: when this stream's first picture is presented, in seconds, as ffprobe states it. Optional
   * and additive: a re-attached audio track is kept in step with the picture from it.
   */
  startTime?: number | null;
  bitrate: number;
  pixelFormat: string;
  colorPrimaries: ColorPrimaries;
  colorMatrix: ColorMatrix;
  colorTransfer: ColorTransfer;
  /**
   * FL-102: the signal range ffprobe reported (`color_range`): `tv` is limited range, `pc` full
   * range. Null when the stream does not say. Optional and additive like the rationals above: a
   * stream from persisted metadata or an older probe stub does not carry it.
   */
  colorRange?: VideoColorRange | null;
  dvProfile: DvProfile | null;
  dvLevel: number | null;
  dvBlSignalCompatibilityId: DvSignalCompatibility | null;
  /**
   * FL-968: the projection a spherical-video (`sv3d`) box declares, as ffprobe names it
   * (`equirectangular`, `cubemap`). Optional and additive: persisted metadata does not carry it.
   */
  projection?: string | null;
  /**
   * FL-1285: set only by the playback-copy and thumbnail jobs, after they read the file's Log
   * markers: the generated LUT that turns this Log stream into Rec.709. Never persisted.
   */
  logConversion?: LogConversion | null;
  /**
   * FL-1357: set only by the playback-copy job, for a Dolby Vision profile 5 stream on a server whose
   * ffmpeg can run libplacebo: the copy is reshaped and tone mapped by that filter. Never persisted.
   */
  dolbyVisionReshape?: boolean;
}

/** FL-1285: how a Log stream is converted to Rec.709 in an ffmpeg filter chain. */
export interface LogConversion {
  /** For logs and the rendition identity, e.g. "S-Log3 / S-Gamut3.Cine". */
  label: string;
  /** Absolute path of the generated `.cube` LUT. */
  lutPath: string;
  /** The Y'CbCr matrix to decode the source with. */
  inputMatrix: 'bt709' | 'bt2020';
  /** The source's signal range, which the LUT was generated for. */
  inputRange: 'tv' | 'pc';
}

/** FL-968: a data track (telemetry, timecode), identified by its codec tag and handler name. */
export interface DataStreamInfo {
  index: number;
  codecTag: string | null;
  handlerName: string | null;
}

export interface AudioStreamInfo {
  index: number;
  codecName: string | null;
  profile: AacProfile | null;
  bitrate: number;
  /**
   * FL-102 (VID-104): channel-aware audio. Optional and additive so every existing construction
   * site — probe stubs, fixtures, the upstream transcode paths — keeps compiling unchanged, and
   * so an absent value stays distinguishable from a known one. A render never guesses these:
   * when they are unknown it emits no channel argument at all rather than a silent downmix.
   * Populated by `MediaRepository.probe` and persisted on `asset_audio`.
   */
  channels?: number | null;
  channelLayout?: string | null;
  sampleRate?: number | null;
  /** FL-102: this stream's own duration in seconds, when the container states one. */
  duration?: number | null;
  /** CLD-202: when this stream's first sample is presented, in seconds, as ffprobe states it. */
  startTime?: number | null;
}

/** Packet-derived video data needed for accurate HLS playlists. */
export interface VideoPacketInfo {
  /** FL-16: non-discard presentation endpoints, independent of decode order and duration sums.
   * Absent/null means packet timing could not be measured safely; never infer it from fps.
   */
  presentation?: { startPts: number; endPts: number } | null;
  /** FL-105: exact duration/spacing of every sorted non-discard presentation slot.
   * Null/absent means slots are unknown, duplicated, gapped, off-grid or unequal in duration.
   */
  presentationCadenceTicks?: number | null;
  /** Sum of source packet duration across all packets (includes discard). */
  totalDuration: number;
  /** Post-discard packet count. */
  packetCount: number;
  /** Output CFR frame count at `packetCount / format.duration`. */
  outputFrames: number;
  /** All keyframe PTS in source ticks, including pre-roll discard keyframes. */
  keyframePts: number[];
  /** FL-1444: every post-discard frame's PTS in presentation order; only when asked for. */
  framePts?: number[];
  /** Cumulative packet duration through each keyframe, inclusive. */
  keyframeAccDuration: number[];
  /** Each keyframe's own packet duration (needed for VFR). */
  keyframeOwnDuration: number[];
  /**
   * FL-93: the smallest presentation timestamp in the stream, in source ticks. A container
   * whose first frame is not at zero (an edit list, a recording that starts mid-stream, a
   * burst with a pre-roll) has a nonzero origin, and an export that assumes zero shifts every
   * frame. Optional and additive; `keyframePts[0]` is the persisted fallback.
   */
  startPts?: number;
  /**
   * FL-93: true when the scanned packets do not all carry the same duration, i.e. the source
   * is genuinely variable frame rate. Recorded rather than inferred, because coercing a VFR
   * source to a nominal fps is exactly what this story forbids.
   */
  variableFrameRate?: boolean;
}

export interface VideoFormat {
  formatName?: string;
  formatLongName?: string;
  /** FL-1930: the file's own start timecode (`HH:MM:SS:FF`, `;` before drop-frame frames); null when none. */
  timecode?: string | null;
  duration: number;
  bitrate: number;
}

export interface ImageDimensions {
  width: number;
  height: number;
}

export interface VideoInfo {
  format: VideoFormat;
  videoStreams: VideoStreamInfo[];
  audioStreams: AudioStreamInfo[];
  /** FL-968: data tracks, e.g. GoPro's GPMF telemetry. Optional and additive, like the fields above. */
  dataStreams?: DataStreamInfo[];
}

export interface TranscodeCommand {
  inputOptions: string[];
  outputOptions: string[];
  twoPass: boolean;
  progress: {
    frameCount: number;
    percentInterval: number;
  };
}

export interface VideoTuning {
  strictGop: boolean;
  lowLatency: boolean;
}

export interface HlsCommandOptions {
  initFilename: string;
  inputPath: string;
  packetCount: number;
  playlistFilename: string;
  seekSeconds?: number;
  segmentDuration: number;
  segmentFilename: string;
  startSegment: number;
  target: TranscodeTarget;
  timeBase: number;
  totalDuration: number;
}

export interface BitrateDistribution {
  max: number;
  target: number;
  min: number;
  unit: string;
}

export interface VideoCodecSWConfig {
  getCommand(
    target: TranscodeTarget,
    video: VideoStreamInfo,
    audio?: AudioStreamInfo,
    format?: VideoFormat,
  ): TranscodeCommand;
  getHlsCommand(options: HlsCommandOptions, video: VideoStreamInfo, audio?: AudioStreamInfo): string[];
}

export interface ProbeOptions {
  countFrames: boolean;
  signal?: AbortSignal;
}

export interface VideoInterfaces {
  dri: string[];
  mali: boolean;
}

export type ConcurrentQueueName = Exclude<
  QueueName,
  | QueueName.StorageTemplateMigration
  | QueueName.FacialRecognition
  | QueueName.DuplicateDetection
  | QueueName.BackupDatabase
>;

export type Jobs = { [K in JobItem['name']]: (JobItem & { name: K })['data'] };
export type JobOf<T extends JobName> = Jobs[T];

export interface IBaseJob {
  force?: boolean;
  includeSetAside?: boolean;
}

/**
 * FL-413: `resume` carries on the run in progress; without it (the manual job) a fresh run starts.
 * FL-414: `importRunId` is an Immich import's derived run: its own run starts once, after activation.
 */
export interface IIdenticalFilesCheckJob {
  resume?: boolean;
  importRunId?: string;
  id?: string;
}

/** Retried independently after a duplicate decision commits; no original media is carried. */
export type IDuplicateResolutionLifecycleJob = {
  id: string;
  userId: string;
  sidecarIds: string[];
  lockedIds: string[];
  trashIds: string[];
  force: boolean;
  /** FL-1958: the one photo kept, recorded for the trashed copies' iCloud items once the merge commits. */
  successor?: { keptId: string; trashedAt: string };
};

/** FL-79: `attempt` is 1 for the one automatic retry a failed collection gets. */
export interface IAnalyticsCollectJob {
  attempt?: number;
}

export interface IDelayedJob extends IBaseJob {
  /** The minimum time to wait to execute this job, in milliseconds. */
  delay?: number;
}

export type JobSource = 'upload' | 'sidecar-write' | 'copy' | 'edit' | 'motion-photo';
export interface IPersonJob {
  ownerId: string;
  personGroupId: string;
}

/** FL-43: the `media_operation` row an edit render runs under, when it was recorded as a job. */
export interface IEditOperationJob {
  operationId?: string;
}

/**
 * FL-57: face or person changes that may make generated text name the wrong people. The owner's assets
 * showing `personGroupIds`, and `assetIds`, have their stale generated descriptions regenerated and
 * their stale generated video captions withdrawn.
 */
export interface IPersonIdentityRefreshJob {
  ownerId: string;
  personGroupIds?: string[];
  assetIds?: string[];
}

/** FL-326: one partnership's backfill. */
export interface IPartnerBackfillJob {
  sharedById: string;
  sharedWithId: string;
}

/** FL-326: copy `sourceAssetId` into `targetOwnerId`'s library because `partnerSharedById` shares with them. */
export interface IPartnerCopyAssetJob {
  sourceAssetId: string;
  targetOwnerId: string;
  partnerSharedById: string;
}

/** FL-326: copy `sourceAlbumId` into `targetOwnerId`'s library because `partnerSharedById` shares with them. */
export interface IPartnerCopyAlbumJob {
  sourceAlbumId: string;
  targetOwnerId: string;
  partnerSharedById: string;
}

/** FL-326: push `fields` of a changed source into its following copies (and theirs, onward). */
export interface IPartnerPropagateJob {
  kind: 'asset' | 'album';
  sourceId: string;
  fields: string[];
}

/** FL-923: one print on a scan: its corners in the scan's displayed pixels and the quarter turns to apply. */
export type ScanCropJobItem = { quad: [number, number][]; rotation: number };

export interface IEntityJob extends IBaseJob {
  id: string;
  source?: JobSource;
  notify?: boolean;
  reconcileUnfinished?: boolean;
  replacementSidecar?: string;
}

export interface IGenerateThumbnailsJob extends IEntityJob {
  /**
   * FL-1337: Library care asked for these previews after it found the file opens. A photo that still won't make a
   * preview then fails the job, to be retried, instead of going back to Library care (which would ask again).
   */
  afterCare?: boolean;
  /** FL-2080: make only the HDR copies. Queued once the ordinary thumbnails are published, so a photo shows first. */
  hdrCopies?: boolean;
  /** FL-980: someone is looking at a photo of an on-demand library, so its thumbnails are made now. */
  onDemand?: boolean;
}

export interface IAssetDeleteJob extends IEntityJob {
  deleteOnDisk: boolean;
}

export interface ILibraryFileJob {
  libraryId: string;
  paths: string[];
  progressCounter?: number;
  totalAssets?: number;
}

export interface ILibraryBulkIdsJob {
  libraryId: string;
  importPaths: string[];
  exclusionPatterns: string[];
  assetIds: string[];
  progressCounter: number;
  totalAssets: number;
}

export interface IDeleteFilesJob extends IBaseJob {
  files: Array<string | null | undefined>;
  /**
   * FL-169: set when the removal of this asset queued the job inside its transaction. Its files go
   * only once the asset no longer exists: if the removal rolled back after the job was queued, every
   * file is kept, including ones no remaining row is counted as referencing.
   */
  removedAssetId?: string;
  /** Accepted queued deletion's owner; its cleanup runs deletion listeners durably. */
  removedAssetOwnerId?: string;
  /**
   * Universal storage: the removed asset's original, so it goes to the file trash with its history
   * even when it was never registered as a physical file. The checksum is hex encoded.
   */
  original?: {
    path: string;
    ownerId: string;
    assetId: string;
    originalFileName: string;
    checksum: string;
    sizeInBytes: number;
  };
  additionalOriginals?: NonNullable<IDeleteFilesJob['original']>[];
}

export interface IDeferrableJob extends IEntityJob {
  deferred?: boolean;
}

export interface IMediaHealthScanJob extends IBaseJob {
  runId?: string;
  missingRunId?: string;
  corruptRunId?: string;
  assetIds?: string[];
  userId?: string;
}

export interface IMediaHealthLocateJob extends IBaseJob {
  runId?: string;
  ids?: string[];
  userId?: string;
  /**
   * FL-1337: the owner's shared search for the fixes waiting on it (`userId` required). Its first step
   * claims them as `ids`; when the walk is complete it feeds each fix again.
   */
  pending?: boolean;
  /** FL-1337: which shared search a step carries on: the job that started it claimed its findings as this. */
  searchId?: string;
  /** FL-1534: how long the owner's shared search waits before it looks again for a scan that is still running. */
  delay?: number;
  managedSearch?: {
    cursor: Array<{ path: string; after?: string }>;
    matches: Record<string, Record<string, Array<'sha1' | 'sha256'>>>;
    /** FL-1534: files the walk already passed that the step had no reading budget left for. */
    pending?: string[];
  };
}

export interface IMediaHealthDeleteCorruptJob extends IBaseJob {
  ids: string[];
  userId: string;
}

/** FL-1472: the bytes uploaded for a damaged photo, waiting to take its damaged file's place. */
export interface IMediaHealthPutBackUploadJob extends IEntityJob {
  /** The uploaded file, in the owner's upload storage; the job removes it once it is done with it. */
  path: string;
  /** The phone or tablet that sent it, for the file's history. */
  device?: string;
}

/** FL-1337: check one damaged or missing file and fix it by itself where it can, recording each step. */
export interface IMediaHealthFixAssetJob extends IEntityJob {
  /** What asked: a preview that failed, a file check, an import, or a person's Try again. */
  from: 'preview' | 'check' | 'import' | 'person';
  /** The decoder's own words, when a failed preview asked. */
  message?: string;
  /** How many busy checks it has had; it stops after three. */
  attempt?: number;
  /** Undo a repair an older repair engine made, then fix the kept file again (`REPAIR_ENGINE`). */
  redoRepair?: boolean;
  /** Milliseconds before it may run (an `availableAt` in the future). */
  delay?: number;
  /** How many times this fix has put itself back. Its key changes with it, so the store never drops it. */
  requeue?: number;
  /** How many times it has waited for an unplugged drive; it stops after a day. */
  waits?: number;
  /** How many times it has waited for Cloud Backup to be free; after a day it carries on without it. */
  backupWaits?: number;
  /** The owner's shared search by contents is complete: decide from what it found, without walking. */
  searched?: boolean;
  /**
   * Where a fix that put itself back carries on: `backups` once the search is recorded, `treat` once the
   * search and the backups are, straight to what is wrong with the file.
   */
  stage?: 'backups' | 'treat';
  /**
   * When this fix began its work (ISO time), carried by every put-back. A Keep as it is or a Try again since
   * then settles a fix that is carrying on (FL-1337).
   */
  startedAt?: string;
  /** A person's Try again, one id per request: its fix's put-backs are keyed by it (FL-1337). */
  retry?: string;
}

export interface INightlyJob extends IBaseJob {
  nightly?: boolean;
  clusterGroupId?: string;
}

export type EmailImageAttachment = {
  filename: string;
  path: string;
  cid: string;
};

export interface IEmailJob {
  /** Current authority for newly generated album mail; never credentials or stored permissions. */
  albumMailContext?: { albumId: string; recipientId: string; kind: 'invite' | 'update'; senderName?: string };
  to: string;
  subject: string;
  html: string;
  text: string;
  imageAttachments?: EmailImageAttachment[];
}

export interface INotifySignupJob extends IEntityJob {
  /** @deprecated FL-1769: only jobs queued by an older version carry it, and it is never emailed. */
  password?: string;
}

export interface INotifyAlbumInviteJob extends IEntityJob {
  recipientId: string;
  senderName: string;
}

export interface INotifyAlbumUpdateJob extends IEntityJob, IDelayedJob {
  recipientId: string;
  /** Who added the items last; absent for an upload through a shared link. */
  senderName?: string;
}

/** FL-228: a push notice; tokens and keys are read at delivery, never carried in the job. */
export interface IPushDeliverJob extends IBaseJob {
  notice: PushNotice;
}

export interface IIntegrityJob {
  refreshOnly?: boolean;
  /** Run now: read every original, including ones a recent pass already matched (FL-1686). */
  manual?: boolean;
  /** Combine untracked-file and missing-file checks into one sorted disk walk (FL-2205). */
  includeMissing?: boolean;
  /** Skip external libraries whose LibraryScan completed at or after this ISO timestamp. */
  skipExternalLibrariesSince?: string;
}

export interface IIntegrityDeleteReportTypeJob {
  type?: IntegrityReport;
}

export interface IIntegrityDeleteReportsJob {
  reports: {
    id: string;
    assetId: string | null;
    fileAssetId: string | null;
    path: string;
  }[];
}

export interface IIntegrityUntrackedFilesJob {
  type: 'asset' | 'asset_file';
  paths: string[];
  /** FL-81: the full run this batch belongs to; its last batch records "Last run". */
  runId?: string;
  /** FL-2054: a person pressed Check now; otherwise the overnight schedule asked for it. */
  manual?: boolean;
}

export interface IIntegrityMissingFilesJob {
  items: ({ path: string; reportId: string | null } & (
    { assetId: string; fileAssetId: null } | { assetId: null; fileAssetId: string }
  ))[];
  /** FL-81: the full run this batch belongs to; its last batch records "Last run". */
  runId?: string;
}

export interface IIntegrityPathWithReportJob {
  items: { path: string; reportId: string | null }[];
  runId?: string;
}

export interface IIntegrityPathWithChecksumJob {
  items: { path: string; reportId: string | null; checksum?: string | null; checksumAlgorithm?: string | null }[];
}

export interface JobCounts {
  active: number;
  completed: number;
  failed: number;
  delayed: number;
  waiting: number;
  paused: number;
  /** FL-1272: of the waiting, delayed and paused jobs, the later steps of items already started (some queues only). */
  followUp?: number;
}

export type JobItem =
  | { name: JobName.MediaImport; data: IEntityJob }
  | { name: JobName.ICloudSync; data: IEntityJob }
  | { name: JobName.ICloudRelations; data: { id: string; ownerId: string } }

  // Audit
  | { name: JobName.AuditTableCleanup; data?: IBaseJob }

  // Backups
  | { name: JobName.DatabaseBackup; data?: IBaseJob }
  | { name: JobName.BackupSequence; data?: IBaseJob }
  | { name: JobName.OvernightSequence; data?: { manual?: boolean } }

  // Transcoding
  | { name: JobName.AssetEncodeVideoQueueAll; data: IBaseJob }
  | { name: JobName.AssetEncodeVideo; data: IEntityJob }
  | { name: JobName.AssetWarmFilmstrip; data: IEntityJob }
  | { name: JobName.StudioHdrProxyGenerate; data: IEntityJob }
  | { name: JobName.AssetVideoEditGeneration; data: IEntityJob & IEditOperationJob & { versionId?: string } }

  // Thumbnails
  | { name: JobName.AssetGenerateThumbnailsQueueAll; data: IBaseJob }
  | { name: JobName.AssetGenerateThumbnails; data: IGenerateThumbnailsJob }
  | { name: JobName.AssetPaletteExtract; data: IEntityJob & { sourceRevision: string } }
  | { name: JobName.AssetPaletteQueueAll; data: IBaseJob & { afterId?: string } }

  // Best Photos
  // FL-1827: `limit` and `after`: one share of the paced scan; `force` on a score: Recalculate, the one way to score again
  | { name: JobName.BestPhotosScoreQueueAll; data: IBaseJob & { limit?: number; after?: string } }
  | { name: JobName.BestPhotosScore; data: IEntityJob & { force?: boolean } }

  // Media Health
  | { name: JobName.MediaHealthScanMissing; data: IMediaHealthScanJob }
  | { name: JobName.MediaHealthLocateMissing; data: IMediaHealthLocateJob }
  | { name: JobName.MediaHealthScanCorrupt; data: IMediaHealthScanJob }
  | { name: JobName.MediaHealthDeleteCorrupt; data: IMediaHealthDeleteCorruptJob }
  | { name: JobName.MediaHealthFixAsset; data: IMediaHealthFixAssetJob }
  | { name: JobName.MediaHealthPutBackUpload; data: IMediaHealthPutBackUploadJob }

  // User
  | { name: JobName.UserDeleteCheck; data?: IBaseJob }
  | { name: JobName.UserAccessEnd; data?: IBaseJob }
  | { name: JobName.UserDelete; data: IEntityJob }
  | { name: JobName.UserSyncUsage; data?: IBaseJob }

  // Analytics (FL-79)
  | { name: JobName.AnalyticsCollect; data?: IAnalyticsCollectJob }

  // Storage Template
  | { name: JobName.StorageTemplateMigration; data?: IBaseJob }
  | { name: JobName.StorageTemplateMigrationSingle; data: IEntityJob }
  | { name: JobName.PhysicalDeduplicationMigrationDryRun; data?: IBaseJob }
  | { name: JobName.PhysicalDeduplicationMigrationApply; data?: IBaseJob }
  | { name: JobName.IdenticalFilesCheck; data?: IIdenticalFilesCheckJob }

  // Migration
  | { name: JobName.FileMigrationQueueAll; data?: IBaseJob }
  | { name: JobName.AssetFileMigration; data: IEntityJob }
  | { name: JobName.PersonFileMigration; data: IPersonJob }

  // Metadata Extraction
  | { name: JobName.AssetExtractMetadataQueueAll; data: IBaseJob }
  | { name: JobName.AssetExtractMetadata; data: IEntityJob }

  // Notifications
  | { name: JobName.NotificationsCleanup; data?: IBaseJob }
  | { name: JobName.PhotographyCampaignSend; data?: IBaseJob }

  // Sidecar Scanning
  | { name: JobName.SidecarQueueAll; data: IBaseJob }
  | { name: JobName.SidecarCheck; data: IEntityJob }
  | {
      name: JobName.SidecarWrite;
      /**
       * `releaseDateLock`: FL-1299's Undo. The date goes into the sidecar, then stops being locked. FL-930 names the
       * properties to let go of when only one of the date and zone had been set by hand.
       */
      data: IEntityJob & { releaseDateLock?: boolean | Array<'dateTimeOriginal' | 'timeZone'>; facesOnly?: boolean };
    }
  | { name: JobName.DuplicateResolutionLifecycle; data: IDuplicateResolutionLifecycleJob }

  // Facial Recognition
  | { name: JobName.AssetDetectFacesQueueAll; data: IBaseJob }
  | {
      name: JobName.AssetDetectFaces;
      /** `onThisServer` (FL-455): a Frameleaf Cloud result was refused, so this run never goes to the cloud. */
      data: IEntityJob & { preserveImportedFaces?: boolean; onThisServer?: boolean };
    }
  // FL-863: eyes open and eye sharpness for faces already found
  | { name: JobName.FaceEyeScoreQueueAll; data: IBaseJob }
  | { name: JobName.FaceEyeScore; data: IEntityJob }
  | { name: JobName.FacialRecognitionQueueAll; data: INightlyJob }
  | { name: JobName.FacialRecognition; data: IDeferrableJob & { force?: boolean } }
  | { name: JobName.ProfileImageRepair; data: Record<string, never> }
  | { name: JobName.PersonGenerateThumbnail; data: IPersonJob }
  | { name: JobName.PersonIdentityRefresh; data: IPersonIdentityRefreshJob }

  // Smart Search
  | { name: JobName.SmartSearchQueueAll; data: IBaseJob }
  | { name: JobName.SmartSearch; data: IEntityJob & { onThisServer?: boolean } }
  | { name: JobName.SmartSearchPostprocess; data: IEntityJob }
  /** `firstExtraction`: the photo's details were read for the first time; a job queued before FL-2192 does not say */
  | { name: JobName.AssetMetadataPostprocess; data: IEntityJob & { firstExtraction?: boolean } }
  | {
      name: JobName.ImageEnrichmentPostprocess;
      data: IEntityJob & {
        lockedIds?: string[];
        description?: boolean;
        cloudDescription?: boolean;
        videoMomentCaptions?: boolean;
        searchDestinationId?: string;
        planRun?: boolean;
      };
    }
  | { name: JobName.AssetEmptyTrash; data?: IBaseJob }

  // Duplicate Detection
  | { name: JobName.AssetDetectDuplicatesQueueAll; data: IBaseJob }
  | { name: JobName.AssetDetectDuplicates; data: IEntityJob & { recheckAfter?: string } }
  | { name: JobName.AssetGenerateVideoDuplicateFramesQueueAll; data: IBaseJob }
  | { name: JobName.AssetGenerateVideoDuplicateFrames; data: IEntityJob }
  | { name: JobName.AssetVideoFingerprintQueueAll; data: IBaseJob }
  | { name: JobName.AssetVideoFingerprint; data: IEntityJob }

  // Memories
  | { name: JobName.MemoryCleanup; data?: IBaseJob }
  | { name: JobName.MemoryGenerate; data?: IBaseJob }
  | { name: JobName.LandmarkMatchAll; data?: IBaseJob }
  | { name: JobName.LandmarkInfer; data?: IBaseJob & { id?: string; trigger?: 'metadata' | 'embedding' } }
  | { name: JobName.PlaceNameBackfill; data?: IBaseJob }
  | { name: JobName.ContentCredentialsBackfill; data?: IBaseJob & { delay?: number } }
  | { name: JobName.AlbumSuggestionAutoAdd; data: IEntityJob }
  | { name: JobName.AlbumSuggestionOutfit; data: IEntityJob }
  | { name: JobName.AlbumCleanupScan; data: { userId: string } }
  | { name: JobName.DateDoctorScan; data: { userId: string } }
  | { name: JobName.DateDoctorScanQueueAll; data?: IBaseJob }
  // FL-925: `id` is the location history source
  | { name: JobName.LocationHistoryImport; data: IEntityJob }
  // FL-964: `id` is the location fill run
  | { name: JobName.LocationFillPropose; data: IEntityJob }
  | { name: JobName.LocationFillApply; data: IEntityJob }
  | { name: JobName.LocationFillUndo; data: IEntityJob }
  | { name: JobName.AlbumCleanupApply; data: { id: string } }
  | { name: JobName.MemoryExport; data: IEntityJob }

  // Filesystem
  | { name: JobName.FileDelete; data: IDeleteFilesJob }

  // Locked encryption
  | { name: JobName.LockedSeal; data: { id: string } }
  | { name: JobName.LockedUnseal; data: { id: string } }
  | { name: JobName.LockedRewrap; data: { id: string } }
  /** `delay`: a later check that turning on or off has finished, kept apart from the immediate sweeps */
  | { name: JobName.LockedSweep; data: { userId?: string; delay?: number } }
  | { name: JobName.LegacyClaimRelease; data?: IBaseJob }
  | { name: JobName.PrintOrderRender; data: IEntityJob }
  | { name: JobName.PrintOrderSync; data?: IBaseJob }

  // Cleanup
  | { name: JobName.SessionCleanup; data?: IBaseJob }
  | { name: JobName.HlsSessionCleanup; data?: IBaseJob }

  // Tags
  | { name: JobName.TagCleanup; data?: IBaseJob }
  | { name: JobName.DescriptionFillerTagCleanup; data?: IBaseJob }

  // Asset Deletion
  // FL-1790: with `mergeCandidatesOwnerId`, only that owner's merge suggestions are worked out again
  | { name: JobName.PersonCleanup; data?: IBaseJob & { mergeCandidatesOwnerId?: string } }
  | { name: JobName.AssetDelete; data: IAssetDeleteJob }
  | { name: JobName.AssetDeleteCheck; data?: IBaseJob }

  // Library Management
  | { name: JobName.LibrarySyncFiles; data: ILibraryFileJob }
  | { name: JobName.LibrarySyncFilesQueueAll; data: IEntityJob }
  | { name: JobName.LibrarySyncAssetsQueueAll; data: IEntityJob }
  | { name: JobName.LibrarySyncAssets; data: ILibraryBulkIdsJob }
  | { name: JobName.LibraryRemoveAsset; data: ILibraryFileJob }
  | { name: JobName.LibraryDelete; data: IEntityJob }
  | { name: JobName.LibraryScanQueueAll; data?: IBaseJob }
  | { name: JobName.LibraryScanRun; data?: IBaseJob }
  // FL-838: `id` is the library
  | { name: JobName.LibraryFolderAlbumSync; data: IEntityJob }
  | { name: JobName.LibraryDeleteCheck; data: IBaseJob }

  // Notification
  | { name: JobName.SendMail; data: IEmailJob }
  | { name: JobName.NotifyAlbumInvite; data: INotifyAlbumInviteJob }
  | { name: JobName.NotifyAlbumUpdate; data: INotifyAlbumUpdateJob }
  | { name: JobName.NotifyUserSignup; data: INotifySignupJob }

  // Version check
  | { name: JobName.VersionCheck; data: IBaseJob }

  // Frameleaf Cloud (FL-155, FL-156)
  | { name: JobName.FrameleafHeartbeat; data: IBaseJob }
  | { name: JobName.FrameleafLicenseRefresh; data: IBaseJob }
  // FL-163: one pass over Frameleaf Cloud description batches
  | { name: JobName.CloudMlDescriptionBatch; data: IBaseJob }
  | { name: JobName.CloudMlLibraryBatch; data: IBaseJob }
  // FL-164: the cloud backup schedule and the verification check
  | { name: JobName.CloudBackupSchedule; data: IBaseJob }
  | { name: JobName.CloudBackupVerify; data: IBaseJob }
  // FL-228: push delivery through the Frameleaf push gateway, and the nightly stale-backup wake-up
  | { name: JobName.PushDeliver; data: IPushDeliverJob }
  | { name: JobName.PushBackupStaleCheck; data?: IBaseJob }
  // FL-326: partner sharing v2 copies
  | { name: JobName.PartnerBackfill; data: IPartnerBackfillJob }
  | { name: JobName.PartnerCopyAsset; data: IPartnerCopyAssetJob }
  | { name: JobName.PartnerCopyAlbum; data: IPartnerCopyAlbumJob }
  | { name: JobName.PartnerPropagate; data: IPartnerPropagateJob }

  // OCR
  | { name: JobName.OcrQueueAll; data: IBaseJob }
  | { name: JobName.Ocr; data: IEntityJob }

  // Image enrichment
  | { name: JobName.ImageDescriptionQueueAll; data: IBaseJob }
  | {
      name: JobName.ImageDescription;
      /** `onlyAffected`: a full rerun under Library care's "Reprocess only affected outputs" (FL-69). */
      data: IEntityJob & { onlyAffected?: boolean };
    }
  /** FL-59: caption a newly described video's reusable frames, when "Describe video moments" is on. */
  | { name: JobName.VideoMomentCaptions; data: IEntityJob }
  /** FL-1022 / FL-1044: `force` reads a video again even when it was read from the same original. */
  | { name: JobName.VideoUnderstandingQueueAll; data?: IBaseJob }
  | { name: JobName.VideoUnderstanding; data: IEntityJob }
  /**
   * After a face is named: the owner's unmatched video faces near that person in this video become them. With
   * `ownerId` in place of a video, near the person's faces in that owner's photos.
   */
  | { name: JobName.VideoUnderstandingRematch; data: { personGroupId: string; id?: string; ownerId?: string } }
  | { name: JobName.NsfwDetectionQueueAll; data: IBaseJob }
  | { name: JobName.NsfwDetection; data: IEntityJob }

  // Pet recognition (FL-58). A queue-all without `userId` is the administrator's run over every
  // library; with one it is that owner's run, and `runId` ties its per-asset jobs to the owner's
  // `pet_recognition_run` so a cancel stops them.
  | { name: JobName.PetRecognitionQueueAll; data: IBaseJob & { userId?: string } }
  // FL-953: each account's automatic burst stacks made, picked again, or removed to match its setting
  | { name: JobName.AutoStackQueueAll; data?: IBaseJob }
  | { name: JobName.AutoStack; data: { userId: string; assetId?: string } }
  | { name: JobName.PetRecognition; data: IEntityJob & { runId?: string } }
  | { name: JobName.PetRecognitionNearest; data: { petId: string; assetId: string } }

  // Smart albums. Optional `kind` scopes the re-evaluate to a single built-in
  // kind (one of the SystemConfig['smartAlbums']['builtIn'] keys); omit/undefined
  // means "all kinds".
  | {
      name: JobName.SmartAlbumReevaluateAll;
      data?: IBaseJob & { kind?: keyof SystemConfig['smartAlbums']['builtIn'] };
    }
  | { name: JobName.SmartAlbumReevaluate; data: IEntityJob & { kind?: keyof SystemConfig['smartAlbums']['builtIn'] } }

  // Workflow
  | {
      name: JobName.WorkflowAssetTrigger;
      data: {
        workflowId: string;
        assetId: string;
        batchId?: string;
        source?: import('src/utils/workflow-source.js').WorkflowSource;
        embedding?: string;
        embeddingKey?: string;
        causation?: string[];
        /**
         * The run this job belongs to and which attempt it is (FL-82). Set when the run is queued, so a
         * replay of a stalled job logs to the same run; a job queued before that gets a new run id.
         */
        runId?: string;
        attempt?: number;
        /**
         * FL-179: identifies this queued job. Completed steps are recorded under it, so a replay of the
         * same job after its worker stopped skips them. Every newly queued run and retry has its own.
         */
        executionId?: string;
        /** The automatic retry starts at the step that failed; earlier steps already applied. */
        fromStepId?: string;
        /** FL-1977: the path an earlier attempt took at each block; a retry takes the same ones. */
        path?: Array<{ blockId: string; pathId: string | null }>;
        /** FL-1977: values the run already knows: `album` from the trigger, and what it remembered before a retry. */
        values?: Record<string, string>;
        /**
         * FL-1976: the run stopped at this block (Wait, Ask me first, At most) and carries on after it;
         * `waitId` is its `workflow_run_wait` row.
         */
        resume?: { waitId: string; blockId: string };
        /** FL-2192: the "Which photos" condition the photo met before it stopped there (its hash). */
        sourceSha256?: string;
        /** The complete definition at failure; continuation is refused if it has changed. */
        definitionSha256?: string;
        /** A manual retry is never retried automatically. */
        manual?: boolean;
        /**
         * FL-1970: a photo of a one-time run on the library, or a manual retry of one, which an automation
         * that is off can start. Every other run of an automation that is off is skipped.
         */
        runsWhileOff?: boolean;
      };
    }
  /** FL-819: a Frameleaf event, handed to each of its owner's workflows that start on it */
  | {
      name: JobName.WorkflowEventDispatch;
      data: { event: import('src/utils/workflow-event.js').FrameleafEventOccurrence };
    }
  /** FL-819: one workflow run for one Frameleaf event; the same event and workflow always share its ids */
  | {
      name: JobName.WorkflowEventTrigger;
      data: {
        workflowId: string;
        event: import('src/utils/workflow-event.js').FrameleafEventOccurrence;
        runId: string;
        executionId: string;
        attempt?: number;
        /** The automatic retry starts at the step that failed. */
        fromStepId?: string;
        /** The complete definition when the run was queued; a changed workflow does not run it. */
        definitionSha256?: string;
      };
    }

  // Integrity
  | { name: JobName.IntegrityUntrackedFilesQueueAll; data?: IIntegrityJob }
  | { name: JobName.IntegrityUntrackedFiles; data: IIntegrityUntrackedFilesJob }
  | { name: JobName.IntegrityUntrackedFilesRefresh; data: IIntegrityPathWithReportJob }
  | { name: JobName.IntegrityMissingFilesQueueAll; data?: IIntegrityJob }
  | { name: JobName.IntegrityMissingFiles; data: IIntegrityPathWithReportJob }
  | { name: JobName.IntegrityMissingFilesRefresh; data: IIntegrityPathWithReportJob }
  | { name: JobName.IntegrityChecksumFiles; data?: IIntegrityJob }
  | { name: JobName.IntegrityChecksumFilesRefresh; data?: IIntegrityPathWithChecksumJob }
  | { name: JobName.IntegrityDeleteReportType; data: IIntegrityDeleteReportTypeJob }
  | { name: JobName.IntegrityDeleteReports; data: IIntegrityDeleteReportsJob }
  | { name: JobName.PhotographyWorkflowRender; data: IEntityJob & IDelayedJob }
  | {
      name: JobName.PhotographyBulkGallery;
      data: IEntityJob & IDelayedJob & { ownerId: string; batchId: string; retryPublication?: boolean };
    }

  // Editor
  | { name: JobName.AssetEditThumbnailGeneration; data: IEntityJob & IEditOperationJob }
  | { name: JobName.DevelopImport; data: IEntityJob & IDelayedJob }
  | { name: JobName.ScanSplit; data: IEntityJob & { crops: ScanCropJobItem[] } }
  | { name: JobName.AssetDevelopRender; data: IEntityJob & IDelayedJob & IEditOperationJob };

export type VectorExtension = (typeof VECTOR_EXTENSIONS)[number];

export interface ExtensionVersion {
  name: VectorExtension;
  availableVersion: string | null;
  installedVersion: string | null;
}

export interface FrameleafFile extends Express.Multer.File {
  uuid: string;
  /** sha256 hash of file */
  checksum: Buffer;
  /** sha1 hash of the same bytes, for upstream Immich clients that pre-check with sha1 */
  legacyChecksum?: Buffer;
}

export interface UploadFile {
  uuid: string;
  checksum: Buffer;
  legacyChecksum?: Buffer;
  originalPath: string;
  originalName: string;
  size: number;
}

export interface UploadBody {
  filename?: string;
  [key: string]: unknown;
}

export type UploadRequest = {
  auth: AuthDto | null;
  fieldName: UploadFieldName;
  file: UploadFile;
  body: UploadBody;
};

export interface UploadFiles {
  assetData: FrameleafFile[];
  sidecarData: FrameleafFile[];
}

export interface IBulkAsset {
  getAssetIds: (id: string, assetIds: string[]) => Promise<Set<string>>;
  addAssetIds: (id: string, assetIds: string[]) => Promise<void>;
  removeAssetIds: (id: string, assetIds: string[]) => Promise<void>;
}

export type SyncAck = {
  type: SyncEntityType;
  updateId: string;
  extraId?: string;
};

export type StorageAsset = {
  id: string;
  ownerId: string;
  livePhotoVideoId: string | null;
  type: AssetType;
  isExternal: boolean;
  checksum: Buffer;
  timeZone: string | null;
  fileCreatedAt: Date;
  originalPath: string;
  /** FL-417: the photo's own path while it shares a file kept elsewhere */
  libraryPath?: string | null;
  physicalOriginalFileId?: string | null;
  originalFileName: string;
  fileSizeInByte: number | null;
  files: AssetFile[];
  make: string | null;
  model: string | null;
  lensModel: string | null;
};

export type OnThisDayData = { year: number };

export interface MemoryData {
  [MemoryType.OnThisDay]: OnThisDayData;
}

export type VersionCheckMetadata = {
  checkedAt: string;
  releaseVersion: string;
  /** FL-142: this server's random, never-sent place in staged rollouts; kept across checks. */
  rolloutSeed?: string;
};
export type SystemFlags = { mountChecks: Record<StorageFolder, boolean> };
export type MaintenanceModeState =
  { isMaintenanceMode: true; secret: string; action?: SetMaintenanceModeDto } | { isMaintenanceMode: false };
/** FL-360: the pause a Frameleaf Manager library move holds; `queues` are the ones it paused. */
export type LibraryMovePauseState = {
  operationId: string;
  pausedAt: string;
  leaseExpiresAt: string;
  queues: string[];
  /** FL-2031: when the Manager last paused or renewed, or the server last started; absent on older pauses. */
  lastContactAt?: string;
};
export type MemoriesState = {
  /** memories have already been created through this date */
  lastOnThisDayDate: string;
  /** event stories have already been generated for local days through this date (FL-62) */
  lastEventStoryDate?: string;
  /** the most recent calendar year a year-in-review recap was generated for (FL-62) */
  lastYearInReviewYear?: number;
  /** the most recent calendar year person and pet recaps were generated for (FL-62) */
  lastPersonRecapYear?: number;
  /** the Monday ('yyyy-MM-dd') of the most recent week weekly recaps were generated for (FL-970) */
  lastWeeklyRecapWeek?: string;
};
export type MediaLocation = { location: string };

/**
 * FL-159: the Frameleaf Cloud link as written by linking the server (FL-155, CLD-002). Cloud processing
 * only reads it: without `status: 'linked'` and an `instanceId`, nothing is contacted and every Frameleaf
 * Cloud admission is refused with `cloud-unavailable`.
 */
export type FrameleafCloudLink = {
  status: 'unlinked' | 'pending' | 'linked' | 'revoked';
  /** The cloud base address this link was made against; a different FRAMELEAF_CLOUD_URL voids it. */
  cloudUrl: string;
  instanceId?: string;
  accountId?: string;
  accountLabel?: string;
  /** The account's data region (`eu`, `na`); it selects the regional processing gateway. */
  dataRegion?: string;
  linkedAt?: string;
  lastContactAt?: string;
  revoked?: { at: string; reason: string };
  lastError?: string;
  /** FL-155: an RFC 8628 device authorization waiting for approval. Cleared once it ends. */
  pending?: {
    deviceCode: string;
    userCode: string;
    verificationUri: string;
    verificationUriComplete: string;
    expiresAt: string;
    intervalSeconds: number;
    nextPollAt: string;
    /** The administrator who started linking. */
    startedBy?: string;
  };
  /** FC-18: the regions of the last `region-mismatch` refusal of the headless `FRAMELEAF_LINK_TOKEN`. */
  lastRegionMismatch?: { accountRegion: string; requestedRegion?: string };
  /** FL-155: how the last device authorization ended. */
  lastLinkResult?: 'approved' | 'denied' | 'expired';
  /** FL-177: why Frameleaf Cloud refused the last registration, when it said (shown with its own help). */
  lastLinkRefusal?: FrameleafCloudLinkRefusal;
  /**
   * FC-18: an approved device-flow link token Frameleaf Cloud refused with 409 `region-mismatch`. The
   * cloud wrote nothing and did not spend the token, so it is kept (never returned) until the
   * administrator links in the account's region (`accountRegion`) or cancels, or a new attempt starts.
   */
  heldLink?: {
    linkToken: string;
    accountRegion: string;
    requestedRegion?: string;
    /** The administrator who started linking. */
    startedBy?: string;
  };
  /** FL-155: what Frameleaf Cloud may ask this server to do. */
  permissions?: FrameleafCloudPermissions;
  /**
   * FL-155: the OpenID client Frameleaf Cloud registered for this server (no secret is kept). Since
   * FL-177 the cloud registers it itself; `registrationEndpoint` only survives on older link records.
   */
  oidc?: {
    issuer: string;
    clientId: string;
    registrationEndpoint?: string;
    scope: string;
    roleClaim: string;
    storageLabelClaim: string;
  };
  /** FL-155: service descriptors the cloud returned when the server registered. */
  services?: Record<string, unknown>;
  /** FL-177: the account site's store from discovery, as last seen when linking or checking in. */
  store?: string;
  /**
   * FL-155: desired state of cloud-connected features the cloud may change by command. Unlink and
   * revoke set every flag false; the features that read them never turn on without a link.
   */
  desired?: { remoteAccess: boolean; cloudBackup: boolean };
  /** FL-155: check-in bookkeeping. */
  heartbeat?: {
    nextAt?: string;
    failures: number;
    lastFailureAt?: string;
    cloneSuspected?: boolean;
    relinkRequested?: boolean;
    /**
     * FL-177/FL-178: why the relink was asked for. `key` (every instance route answered `key_retired`)
     * lets later `key_retired` check-ins stay quiet; a relink the cloud commanded does not.
     */
    relinkReason?: 'command' | 'key';
    /**
     * FL-175: the recovery rotation after a damaged key. `nextAttemptAt` spaces retries (at least 20
     * minutes, or the cloud's Retry-After); `closed` means the previous key's window closed and the
     * server must be linked again.
     */
    keyRecovery?: { nextAttemptAt?: string; closed?: boolean };
    /**
     * FL-167: the address the last check-in came from, as Frameleaf Cloud saw it; the edge worker
     * compares it with the router's public address to tell carrier-grade NAT.
     */
    observedIp?: string | null;
    /**
     * FC-62: the notice ids (`fc-notice-<uuid>`, or `fc-notice-<uuid>-<yyyymmdd>` for one that cannot be
     * dismissed) already shown to the administrators, with when, so a notice the cloud keeps sending for
     * up to 90 days is shown once, however soon a dismissed notification is cleaned up.
     */
    shownNotices?: Record<string, string>;
    /**
     * FC-27: the custom hostname failure episode already announced to administrators. A verified
     * hostname clears this, so a later failure is announced once for the new episode.
     */
    customHostnameFailure?: {
      host: string;
      state: 'failing' | 'failed' | 'caa_blocked' | 'missing';
      noticedAt: string;
    };
  };
  /** FL-155: sha256 of headless link tokens already used, so a token never links twice. */
  usedLinkTokens?: string[];
  /**
   * FL-433: the link token (sha256) this server is sending to Frameleaf Cloud, saved before it is sent. A token is
   * spent (`usedLinkTokens`) only when Frameleaf Cloud accepts it or refuses it as used, so a start that stops
   * earlier sends it again; finding this marker then means an earlier start may have been accepted unheard.
   */
  pendingLinkToken?: { hash: string; startedAt: string };
};

/**
 * FL-177: a registration Frameleaf Cloud refused for a reason an administrator can act on:
 * `instance-limit` (402, the plan allows no more servers), `server-refused` (403, the server was
 * removed or the account is suspended), `instance-id-taken` (409, this server's id is registered with
 * another key) and `key-already-linked` (409 `jwk_already_bound`, a copied identity directory).
 */
export type FrameleafCloudLinkRefusal =
  'instance-limit' | 'server-refused' | 'instance-id-taken' | 'key-already-linked' | 'region-mismatch';

/** FL-177: one boot id per server start, shared by every worker (as-built decision #14). */
export type FrameleafBoot = { bootId: string; startedAt: string };

/**
 * FL-185: cloud processing paused because Frameleaf Cloud suspects a copy of this server. It belongs
 * to the link it was recorded for (`cloudUrl`, `instanceId`); a record for another link is ignored.
 */
export type FrameleafMlSuspension = {
  reason: 'clone-suspected';
  cloudUrl: string;
  instanceId: string;
  since: string;
};

/**
 * FL-379: the Gmail or Microsoft account this server sends email from. `sealedRefreshToken` is the
 * provider's refresh token sealed with the server's own secret (`utils/frameleaf-mail.ts`); it never
 * leaves the server except to Frameleaf Cloud's token and revoke endpoints.
 */
export type FrameleafMailConnection = {
  id: string;
  provider: import('src/enum.js').MailSignInProvider;
  email: string;
  status: import('src/enum.js').MailConnectionStatus;
  sealedRefreshToken: string;
  connectedAt: string;
  /** When the provider refused to renew access. */
  needsSignInSince?: string;
};

/**
 * FL-379: a mail sign-in in progress. `sealed` holds the state value and the PKCE verifier, which
 * are checked and used on this server only.
 */
export type FrameleafMailSignIn = {
  signInId: string;
  provider: import('src/enum.js').MailSignInProvider;
  userId: string;
  sealed: string;
  expiresAt: string;
};

/** FL-160: who generated a cloud backup bucket key and where it is kept. */
export type CloudBackupKeyMode = 'server' | 'own-stored' | 'own-memory';

/** FL-160: where cloud backups are stored. FL-164: `managed` is a Frameleaf Cloud backup grant (FC-33). */
export type CloudBackupTarget = 'managed' | 'byo-s3';

/** FL-160: how the last cloud backup run went. Counts are files, not assets. */
export type FrameleafCloudBackupRun = {
  operationId: string;
  status: 'running' | 'waiting-for-key' | 'completed' | 'failed' | 'cancelled';
  startedAt: string;
  finishedAt?: string;
  uploaded: number;
  skipped: number;
  missing: number;
  /** Files that could not be read: the backup holds them as the one before did. Runs from before this have none. */
  kept?: number;
  bytesUploaded: number;
  manifestKey?: string;
  error?: string;
};

/**
 * FL-160: this server's cloud backup claim. Never holds the key: `keyFingerprint` only lets a key file
 * be matched to the bucket. The key is a 0600 file under the identity directory (`server`,
 * `own-stored`) or held in memory only (`own-memory`).
 */
export type FrameleafCloudBackup = {
  target: CloudBackupTarget;
  /** Managed storage uses its stable storage ID; BYO uses `<endpoint>/<bucket>`. The object index key. */
  bucketRef: string;
  endpoint: string;
  region: string;
  bucket: string;
  instanceId: string;
  claimedAt: string;
  keyMode: CloudBackupKeyMode;
  keyFingerprint: string;
  /** Set once the first run filled the object index from the bucket listing. */
  reconciledAt?: string;
  lastRun?: FrameleafCloudBackupRun;
  lastSuccessAt?: string;
  lastManifestKey?: string;
  /** The last run's checks of the bucket (listing and claim) that reached the provider. */
  lastCheckAt?: string;
  /** FL-164: the last verification of the bucket, sampled (weekly) or full (monthly). */
  lastVerify?: FrameleafCloudBackupVerification;
  /** FL-164: the last full verification, which decides when the next monthly one is due. */
  lastFullVerifyAt?: string;
  /** FL-164: the last clean-up of runs past their retention, or its dry run. */
  lastPrune?: FrameleafCloudBackupPrune;
  /**
   * FL-164, Frameleaf-managed storage only: what the grant and usage last said. Never a credential: the
   * bucket-scoped key is rotated at the start of every operation and held in memory for that operation.
   */
  managed?: FrameleafCloudBackupManaged;
  /** FL-164: a passphrase-wrapped copy of the bucket key is stored with Frameleaf Cloud (server key mode). */
  /** `keyVersion`: the client root that was current when the copy was stored (absent: version 1). */
  escrow?: { storedAt: string; keyVersion?: number };
  /** FL-164: how the last restore from this bucket ended. */
  lastRestore?: FrameleafCloudBackupRestore;
  /** FL-164: a scheduled run found the bucket busy; it starts when the operation holding it ends. */
  scheduledRunDueAt?: string;
  /** FL-1677: the backup run the upload hours paused; the hourly check carries it on when they open. */
  uploadHoursPausedRunId?: string;
  /** FL-879: a scheduled restore drill found the bucket busy; it starts once the operation holding it ends. */
  drillDueAt?: string;
  /**
   * FL-1769: run reports Frameleaf Cloud has not accepted yet, newest last; the hourly check sends them
   * again (Cloud's run report is an upsert on the run id, so a resend is safe).
   */
  unreportedRuns?: BackupRunReport[];
};

/** FL-164: one restore from a manifest. Counts are files; `databaseFile` is the dump's name in `<media>/backups`. */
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
  /** Deleted items made again, and items whose details came back (manifest v2). */
  recreated?: number;
  detailsRestored?: number;
  /** FL-721: restored encrypted items that this server's Locked key file for their owner does not open. */
  encryptedWithOlderKey?: number;
  /** FL-721: backed-up key files kept in the replaced folder because a live key file was there. */
  lockedKeysKept?: number;
  error?: string;
};

/** FL-164: one verification of the bucket's objects against their SHA-256 names. */
export type FrameleafCloudBackupVerification = {
  operationId: string;
  depth: 'sample' | 'full';
  at: string;
  status: 'passed' | 'degraded' | 'failed';
  checked: number;
  missing: number;
  mismatched: number;
  /** Manifests marked degraded because they name a missing or damaged object. */
  degradedManifests: number;
  error?: string;
};

/** FL-164: one clean-up of manifests past retention and the objects only they referenced. */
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

/** FL-164: Frameleaf-managed storage as the grant and the usage report last described it. */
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
  /** Why the last grant request was refused, in words an administrator can act on. */
  refusal?: string;
};

export type FrameleafCloudPermissions = {
  allowRemoteEnable: boolean;
  allowBackupTrigger: boolean;
  allowEntitlementRefresh: boolean;
};

/**
 * FL-156: the verified claims of a Frameleaf licence certificate (instance contract, "License
 * certificate"). Dates are seconds since the epoch, as in the JWS.
 */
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

/** FL-156: this server's licence certificate and its refresh bookkeeping. */
export type FrameleafLicense = {
  certificate: string;
  /** `server` or `individual` for a supporter key, `plan` for a subscription certificate. */
  kind: 'server' | 'individual' | 'plan';
  /** How it arrived: activated by key, installed from an offline file, or delivered to the linked account. */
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

/**
 * FL-156: the licences held by this server, kept apart so each can be removed on its own: the
 * supporter key's certificate (`key`) and the Frameleaf Cloud plan's (`plan`). `noticeState` is the
 * last state administrators were told about, so grace and expiry notices are sent once.
 */
export type FrameleafLicenseStore = {
  key: FrameleafLicense | null;
  plan: FrameleafLicense | null;
  noticeState?: 'active' | 'grace' | 'expired';
  /**
   * FL-1769: an administrator stopped using the plan on this server while linked as this account at
   * this link time. Refreshes leave plan certificates out until a checkout, a plan file, an explicit
   * refresh or a new link.
   */
  planDeclined?: { accountId: string | null; linkedAt: string | null };
  /**
   * FL-1769: supporter keys removed here that Frameleaf Cloud was not told about yet. Each refresh
   * retries the deactivation first and never restores a key listed here.
   */
  /** `user`: a member's personal supporter key (its binding), not the server's */
  pendingKeyRemovals?: { licenseId: string | null; activationId: string | null; user?: string }[];
};

/**
 * Plan pricing Frameleaf Cloud publishes on the heartbeat: the prices version and the percentages
 * taken off the Frameleaf Cloud plans (never AI credit or extra backup) by a Server licence
 * (`licensedDiscountPercent`) and by an Individual licence (FL-369). An older Frameleaf Cloud
 * publishes no `individualDiscountPercent`: its one rate is for both.
 */
export type FrameleafPricing = {
  pricesVersion: string;
  licensedDiscountPercent: number;
  individualDiscountPercent?: number;
  effectiveFrom: string;
};

/**
 * The published pricing kept in system metadata: the last good value already in force (`current`)
 * and a newer one waiting for its `effectiveFrom` (`pending`). Which one applies is decided when it
 * is read, with the server clock.
 */
export type FrameleafPricingState = {
  current: FrameleafPricing | null;
  pending?: FrameleafPricing;
};

/** FL-159: the public half of this server's identity; the private key stays in a 0600 file. */
export type FrameleafInstanceIdentity = {
  instanceId: string;
  kid: string;
  publicJwk: { kty: 'OKP'; crv: 'Ed25519'; x: string };
  keyFile: string;
  createdAt: string;
  /** FL-155: the key replaced by the last rotation; the cloud keeps accepting it until `until`. */
  retiring?: { kid: string; keyFile: string; until: string; rotationId: string };
  /**
   * FL-155: a new key whose registration with the cloud may or may not have landed (the answer was
   * lost). Kept for at most a day; tried when the cloud stops accepting the current key.
   */
  candidate?: { kid: string; keyFile: string; since: string };
  /**
   * FL-175: the key the cloud accepted in the last rotation could not be read and was set aside, so
   * this server still uses its previous key, which the cloud only accepts for a while. The next
   * check-in rotates again; a finished rotation clears this. The cloud keeps the previous key's
   * original retire deadline (never extended), so recovery must finish by `until`, an upper bound.
   */
  rotationNeeded?: { since: string; until: string };
};

/** FL-159: the cached discovery document (`/.well-known/frameleaf-services`). */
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

/** FL-159: the last AI Wallet read (USD display). `topUpUrl` only when the cloud returned one. */
/** FL-1825: the sealed Hugging Face key, when it was saved, and what Hugging Face last said about it. */
export type ModelDownloadKeyState = {
  sealed: string;
  savedAt: string;
  state: 'accepted' | 'refused';
  checkedAt: string;
};

export type FrameleafMlWallet = {
  balanceUsd: number;
  heldUsd: number;
  dailyCapUsd: number | null;
  spentTodayUsd: number;
  topUpUrl: string | null;
  /** Automatic top-up is on for the account (read from Frameleaf Cloud). */
  autoTopUp?: boolean;
  /**
   * FL-177: the account-app page where the daily cap is raised and automatic top-up turned on (both
   * need the owner there), from the wallet read or the last `step-up-required` answer.
   */
  settingsUrl?: string | null;
  updatedAt: string;
};

/** FL-159: what migration 2100000000620 removed, so administrators are told once in plain language. */
export type FrameleafCloudMigrationNotice = {
  removedDestinations: Array<{ name: string; workloads: string[] }>;
  cancelledOperations: number;
  revokedRenderWorkers?: number;
  createdAt: string;
};

/**
 * FL-163: photos whose description job reached the Frameleaf Cloud route while "Describe new photos
 * automatically" collects them, oldest first, and when each owner's last automatic batch was made.
 */
export type FrameleafCloudDescriptionQueue = {
  items: Array<{ assetId: string; ownerId: string; queuedAt: string }>;
  lastBatchAt: Record<string, string>;
};

/**
 * FL-455: photos whose smart search or face job reached the Frameleaf Cloud route, oldest first, per kind of
 * work; batched into one cloud job per owner and kind.
 */
export type FrameleafCloudLibraryQueue = {
  items: Array<{ assetId: string; ownerId: string; workload: 'clip' | 'face'; queuedAt: string }>;
};

/**
 * FL-165: the enrolment Frameleaf Cloud answered `POST /v1/remote/enroll` with (contract
 * `remote/enroll.ts`), kept with the link it belongs to. `domain` is the direct domain the cloud uses
 * now; it is never assumed.
 */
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
  /** The link this enrolment was made for (`FrameleafCloudLink.linkedAt`): a new link enrols again. */
  linkedAt?: string;
  enrolledAt: string;
};

/** FL-165: facts about one certificate the edge worker holds. Its private key is a 0600 file that never leaves the host. */
export type FrameleafEdgeCertificate = {
  names: string[];
  serial: string;
  issuer: string;
  notBefore: string;
  notAfter: string;
  /** Reported to Frameleaf Cloud (`POST /v1/remote/certs`) as the Certificate Transparency baseline. */
  reported: boolean;
};

/**
 * FL-165: when a certificate is next checked for renewal (daily, with 0–6 h of jitter) and how its
 * issuance is failing: retries wait 1 h, doubling up to 24 h.
 */
export type FrameleafEdgeIssuance = {
  failures: number;
  lastError?: string;
  lastAttemptAt?: string;
  nextAttemptAt?: string;
  nextCheckAt?: string;
};

/** FL-165: one connection candidate, in the shape of the cloud's `connections[]` (contract `instance/connections.ts`). */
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

/** FL-165: the last remote access self-check an administrator ran (`POST admin/cloud/remote/test`). */
/**
 * FL-1197: this server's chosen name on frameleaf.net (Frameleaf Cloud's `ServerNameState`), kept for the
 * link it was read for. While `routed`, the name is the address links use; each previous name keeps
 * routing, and the edge worker redirects it to the current one, until its `redirectUntil`.
 */
export type FrameleafRemoteName = {
  instanceId: string;
  name: string | null;
  /** `taylor-home.frameleaf.net` */
  address: string | null;
  /** `r.<label>.frameleaf.net`; never changes */
  relayAddress: string | null;
  routed: boolean;
  previous: Array<{ name: string; address: string; redirectUntil: string }>;
  checkedAt: string;
};

export type FrameleafRemoteAccessTest = {
  at: string;
  ok: boolean;
  checks: Array<{ id: string; ok: boolean; detail: string }>;
};

/**
 * FL-165: what the edge worker is doing for remote access, written by the edge worker that holds
 * `DatabaseLock.FrameleafEdge` and read by the API. No key or secret is ever part of it.
 */
export type FrameleafRemoteAccess = {
  status: 'off' | 'idle' | 'starting' | 'ready' | 'error';
  /** A new id every time an edge worker starts serving. */
  bootId: string;
  updatedAt: string;
  /** Why it is off, idle or failing, in plain words. */
  reason: string | null;
  /** The enrolment: label, direct domain, names, relay assignment and CAA parameters. */
  names?: FrameleafRemoteEnrollment;
  acmeAccountUri?: string;
  certificate?: FrameleafEdgeCertificate | null;
  certificateIssuance?: FrameleafEdgeIssuance;
  customCertificate?: (FrameleafEdgeCertificate & { host: string }) | null;
  customCertificateIssuance?: FrameleafEdgeIssuance & { host: string };
  /** FL-1197: the certificate for the frameleaf.net name and the previous names still redirecting. */
  nameCertificate?: (FrameleafEdgeCertificate & { hosts: string[] }) | null;
  nameCertificateIssuance?: FrameleafEdgeIssuance & { hosts: string[] };
  /** The relay tunnel (FL-166): which relay, its round trip, since when, bytes and the last problem. */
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
    /** Since when there is no tunnel while remote access serves (the admin notice waits 15 minutes). */
    disconnectedSince?: string | null;
    /** Frameleaf Cloud revoked or suspended the tunnel; it is tried again once the server is linked again. */
    revoked?: boolean;
    /**
     * FL-437: no relay without a Frameleaf Cloud plan: this server has none, or Frameleaf Cloud refused the
     * relay (`entitlement-missing`). The direct name and certificate keep working.
     */
    needsPlan?: boolean;
  };
  direct: {
    listening: boolean;
    port: number;
    mapping?: { externalPort: number; method: 'manual' | 'upnp' | 'nat-pmp' } | null;
    cgnatSuspected: boolean;
    /**
     * FL-437: the listener takes connections from the internet (the mode actually served). Buddy-only and
     * licence-only (no plan) servers serve direct whatever the saved connection mode says.
     */
    allowWan?: boolean;
    /** FL-167: the router's public address (automatic mapping) or the check-in's (manual port). */
    externalIp?: string | null;
    /** FL-167: why the router did not open the port. */
    mappingError?: string | null;
    /** FL-167: `bridge`: in a container no router answered (use host networking or a manual port). */
    guidance?: 'bridge' | null;
    /** FL-167: Frameleaf Cloud's reachability probe of the WAN candidate (`POST /v1/remote/wan-probe`). */
    wan?: { key: string; uri: string | null; verified: boolean; reason: string | null; checkedAt: string } | null;
  };
  candidates: FrameleafRemoteConnection[];
};

// Embedding size of each person-entered Hugging Face search model, learned when it was saved. Not a
// `SystemMetadataKey` member: `enum.ts` is hashed into the schema catalog, and this adds no schema.
export const CUSTOM_CLIP_MODELS_KEY = 'custom-clip-models' as SystemMetadataKey;

// FL-2021: the household's frame settings: what frames show, what they leave out and how they look. Not a
// member of the enum either, for the same reason.
export const FRAMES_SETTINGS_KEY = 'frames-settings' as SystemMetadataKey;

// FL-2187: the home address the LAN discovery sidecar reported, for a server in a container (written by the API).
// Not a member of the enum either, for the same reason.
export const FRAMELEAF_HOME_ADDRESS_KEY = 'frameleaf-home-address' as SystemMetadataKey;
export type FrameleafHomeAddress = { url: string; updatedAt: string };

export interface SystemMetadata extends Record<SystemMetadataKey, Record<string, any>> {
  [SystemMetadataKey.FrameleafDesktopAssistance]: import('src/services/desktop-assistance-policy.service.js').DesktopAssistancePolicyRegistry;
  [SystemMetadataKey.FrameleafDesktopModelFailures]: import('src/repositories/desktop-ml.repository.js').DesktopModelFailures;
  [SystemMetadataKey.AdminOnboarding]: { isOnboarded: boolean };
  [SystemMetadataKey.FacialRecognitionState]: { lastRun?: string };
  [SystemMetadataKey.FaceModelState]: { modelName: string };
  [SystemMetadataKey.PeopleCareState]: {
    uprightPassAt?: string;
    mergeCandidatesAt?: string;
    /** The recognition distance the stored merge candidates were kept under. */
    mergeCandidatesDistance?: number;
    splitCandidatesAt?: string;
    /** The recognition distance the split candidates were worked out with. */
    splitCandidatesDistance?: number;
  };
  [SystemMetadataKey.MaintenanceMode]: MaintenanceModeState;
  [SystemMetadataKey.FrameleafLibraryMovePause]: LibraryMovePauseState;
  [SystemMetadataKey.MediaLocation]: MediaLocation;
  [SystemMetadataKey.IdenticalFiles]: IdenticalFilesState;
  /** FL-987: the SHA-256 of the place-name pack whose names are in `geodata_place_name`. */
  [SystemMetadataKey.PlaceNamesState]: { sha256?: string };
  [SystemMetadataKey.ReverseGeocodingState]: {
    lastUpdate?: string;
    lastImportFileName?: string;
    /** FL-402: set while the place data is being put back (first boot or after a restore), until items are re-matched */
    restoring?: boolean;
  };
  [SystemMetadataKey.SystemConfig]: DeepPartial<SystemConfig>;
  [SystemMetadataKey.EffectiveConfigEpoch]: {
    format: 1;
    epoch: number;
    sourceKind: 'database' | 'file';
    digest: string;
    trashEnabled: boolean;
    recoveryMl?: import('src/utils/recovery-ml-authority.js').RecoveryMlOverlay;
    recoveryMlBinding?: import('src/utils/recovery-ml-authority.js').RecoveryMlBinding;
  };
  [SystemMetadataKey.FrameleafRecoveryMlAuthority]: import('src/utils/recovery-ml-authority.js').RecoveryMlRegistry;
  [SystemMetadataKey.SystemFlags]: DeepPartial<SystemFlags>;
  [SystemMetadataKey.VersionCheckState]: VersionCheckMetadata;
  [SystemMetadataKey.MemoriesState]: MemoriesState;
  [SystemMetadataKey.FrameleafCloudLink]: FrameleafCloudLink;
  [SystemMetadataKey.FrameleafInstance]: FrameleafInstanceIdentity;
  [SystemMetadataKey.FrameleafServerId]: { id: string; createdAt: string };
  [SystemMetadataKey.FrameleafServiceDiscovery]: FrameleafServiceDiscovery;
  [SystemMetadataKey.FrameleafMlWallet]: FrameleafMlWallet;
  [SystemMetadataKey.ModelDownloadKey]: ModelDownloadKeyState;
  [SystemMetadataKey.ClientsPayments]: import('src/services/clients-payments.service.js').ClientsPaymentsState;
  [SystemMetadataKey.FrameleafLicense]: FrameleafLicenseStore;
  [SystemMetadataKey.FrameleafPricing]: FrameleafPricingState;
  [SystemMetadataKey.FrameleafBoot]: FrameleafBoot;
  [SystemMetadataKey.FrameleafMlSuspension]: FrameleafMlSuspension;
  [SystemMetadataKey.FrameleafCloudBackup]: FrameleafCloudBackup;
  [SystemMetadataKey.FrameleafRemoteAccess]: FrameleafRemoteAccess;
  [SystemMetadataKey.FrameleafRemoteName]: FrameleafRemoteName;
  [SystemMetadataKey.FrameleafRemoteAccessTest]: FrameleafRemoteAccessTest;
  [SystemMetadataKey.HardwareCheck]: HardwareCheck;
  [SystemMetadataKey.HelpIndex]: { index: HelpIndex; etag: string | null; fetchedAt: string };
  [SystemMetadataKey.FrameleafCloudMigrationNotice]: FrameleafCloudMigrationNotice;
  [SystemMetadataKey.FrameleafCloudDescriptionQueue]: FrameleafCloudDescriptionQueue;
  [SystemMetadataKey.FrameleafCloudLibraryQueue]: FrameleafCloudLibraryQueue;
  [SystemMetadataKey.FrameleafCloudDescriptionEstimates]: { records: CloudDescriptionEstimateRecord[] };
  [SystemMetadataKey.FrameleafCloudMlJobEstimates]: {
    records: CloudMlJobEstimateRecord[];
    upgrades?: CloudMlJobUpgradeRecord[];
    /** FL-162: whole videos prepared once for their estimates, dropped a day after nothing uses them. */
    prepared?: { dir: string; ownerId: string; at: string }[];
  };
  [SystemMetadataKey.IntegrityChecksumCheckpoint]: { date?: string };
  [SystemMetadataKey.SystemConfigHistory]: ConfigHistory;
  [SystemMetadataKey.IntegrityCheckRuns]: IntegrityCheckRuns;
  [SystemMetadataKey.LibraryProgressSamples]: { samples: { at: string; done: Record<string, number> }[] };
  [SystemMetadataKey.OvernightRedo]: { queues: string[]; bestPhotos?: boolean };
  [SystemMetadataKey.VideoCardState]: VideoCardState;
  [SystemMetadataKey.VideoCardAuto]: { at: string };
  [SystemMetadataKey.IntegrityCheckHistory]: { entries: IntegrityCheckHistoryEntry[] };
  [SystemMetadataKey.IntegrityCheckStop]: { requestedAt: string };
  [SystemMetadataKey.MlUnavailableBehaviour]: {
    whenUnavailable: 'wait' | 'fallback' | 'stop';
    notified?: Record<string, string>;
  };
  [SystemMetadataKey.DuplicateRecompare]: { requestedAt: string };
  [SystemMetadataKey.BackupRestoreVerification]: BackupRestoreVerification;
  [SystemMetadataKey.BackupSequence]: BackupSequenceState;
  [SystemMetadataKey.ApiKeyLastUsed]: Record<string, string>;
  [SystemMetadataKey.ProcessingReconcileLastRun]: import('src/dtos/queue-legacy.dto.js').ProcessingReconcileSummary;
  [SystemMetadataKey.QueuePausedAt]: Record<string, string>;
  [SystemMetadataKey.OvernightSequence]: import('src/utils/overnight.js').OvernightState;
  [SystemMetadataKey.ContentCredentialsBackfill]: {
    readVersion: number;
    afterId: string | null;
    done: boolean;
    /** Set since FL-2192: files passed over or not readable are kept per asset (`CONTENT_CREDENTIALS_STEP`). */
    keepsPassedOver?: boolean;
  };
  [SystemMetadataKey.OverviewDismissed]: { ids: string[] };
  [SystemMetadataKey.FileFixSourceRoots]: string[];
  [SystemMetadataKey.FrameleafSetup]: FrameleafSetupState;
  [SystemMetadataKey.FrameleafMailConnection]: FrameleafMailConnection;
  [SystemMetadataKey.FrameleafMailSignIn]: FrameleafMailSignIn;
  /** FL-667: the finished clean-up; once it is set the clean-up never runs again. */
  [SystemMetadataKey.DescriptionFillerTagCleanup]: { completedAt: string; assets: number; deletedTags: number };
}

/** FL-176: which first-run setup flow an administrator sees. */
export type FrameleafSetupFlow = 'new' | 'existing';

/** FL-176: the saved first-run setup state. `progress` is the validated, password-free step payload. */
export type FrameleafSetupState = {
  completed: boolean;
  completedAt: string | null;
  flow: FrameleafSetupFlow | null;
  progress: Record<string, unknown> | null;
  updatedAt: string | null;
};

/** FL-362: see `src/utils/backup-sequence.ts`. */
export type BackupSequenceState = import('src/utils/backup-sequence.js').BackupSequenceState;

/** FL-71: the last recorded restore test of each part of a backup (ISO date-times), and who recorded it. */
export type BackupRestoreVerification = {
  metadataVerifiedAt?: string | null;
  originalsVerifiedAt?: string | null;
  verifiedBy?: string | null;
  /** FL-879: the passing restore drill that recorded this, rather than an administrator by hand. */
  drillReportId?: string | null;
};

/**
 * FL-81: per integrity check, when its last full run completed (ISO date-time), and the run in
 * progress: its batches once all are queued (null until then) and how many have finished.
 */
export type IntegrityCheckRun = { runId: string; startedAt: string; batches: number | null; done: number };
export type IntegrityCheckRuns = Partial<Record<IntegrityReport, { lastRunAt?: string; current?: IntegrityCheckRun }>>;

/**
 * FL-520: one file check in "Recent checks". `completed`: it went through everything it had to look at;
 * `paused`: the damage check reached its time or share limit and carries on next night; `stopped`: an
 * administrator pressed Stop. `found` is how many findings its list held when it ended.
 */
export type IntegrityCheckHistoryEntry = {
  type: IntegrityReport;
  startedAt: string;
  finishedAt: string;
  outcome: 'completed' | 'paused' | 'stopped';
  found: number;
  /** Files looked at in this run, when the check counts them. */
  checked: number | null;
  /** FL-721: encrypted Locked files the damage check passed over ("encrypted, not checked"). */
  encrypted?: number;
};

/** FL-2069: the Library sidebar's sections whose order a person chooses. */
export const SIDEBAR_SECTIONS = ['shared', 'explore', 'albums'] as const;
export type SidebarSection = (typeof SIDEBAR_SECTIONS)[number];

export type UserPreferences = {
  develop?: { importXmpEdits: boolean };
  /** FL-329: origin-rendered system text; device overrides are scoped to signed-in sessions. */
  notifications?: import('src/utils/notification-locale.js').NotificationLocalePreferences;
  albums: {
    defaultAssetOrder: AssetOrder;
    showPartnerAlbums: boolean;
    cleanupBannerDismissed: boolean;
    /** FL-1836: albums pinned to the sidebar, in the order last saved. */
    pinned: string[];
    /** FL-1836: false lists the pinned albums A to Z; true keeps the order the person dragged them into. */
    pinnedCustomOrder: boolean;
  };
  folders: {
    enabled: boolean;
    sidebarWeb: boolean;
  };
  clients: {
    enabled: boolean;
  };
  /** FL-1986 */
  boards: {
    showInPhotos: boolean;
    /** FL-1745: "Pause all" on the Downloads page; set only through the media imports API */
    downloadsPaused: boolean;
  };
  memories: {
    enabled: boolean;
    duration: number;
    sidebarWeb: boolean;
    /** FL-880: Mother's Day and Father's Day memories */
    occasions: boolean;
    /** FL-880: a region from `OCCASION_REGIONS`, or `auto` to follow the account's locale */
    occasionRegion: string;
    /** FL-970: a push when the weekly recap is ready; off unless the person turns it on */
    weeklyRecapPush: boolean;
    /** FL-2019: whether the On this day notification is sent at all */
    onThisDayPush: boolean;
    /** FL-873: when the On this day notification arrives, HH:mm on the owner's clock */
    pushTime: string;
    /** FL-873: the IANA time zone for `pushTime` on a device that has not said its own (FL-2019); empty follows the server's */
    pushTimeZone: string;
  };
  people: {
    enabled: boolean;
    sidebarWeb: boolean;
    minimumFaces: number;
    /** ACCOUNT-P2: in a Space shared with me, suggest who is who from the people I have named */
    suggestInSpaces: boolean;
    /** FL-795: archived photos appear on person pages and count in People (off: timeline photos only) */
    includeArchived: boolean;
  };
  ratings: {
    enabled: boolean;
  };
  /** FL-953: bursts, quick retakes, RAW+JPEG pairs and suffix variants stack themselves; `ask` shows the one-time question to accounts from before it. */
  autoStack: {
    enabled: boolean;
    ask: boolean;
    rawJpeg: boolean;
    rawJpegPrimary: 'jpeg' | 'raw';
    filenameSuffixes: string[];
    preferSuffixOnTop: boolean;
  };
  /** FL-1484: false keeps AI work on this person's photos at home, never on Frameleaf Cloud */
  cloudProcessing: {
    enabled: boolean;
  };
  sharedLinks: {
    enabled: boolean;
    sidebarWeb: boolean;
    /** FL-922: days a new link lasts when its form asks for the default expiry; null falls back to the server's */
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
    /** ACCOUNT-P5: put each photo's details file (XMP sidecar) beside it in a download */
    includeSidecar: boolean;
    /** FL-826: the format downloads use unless one is chosen */
    defaultFormat: import('src/enum.js').DownloadFormat;
  };
  /** ACCOUNT-P3: the search screens show archived photos; the client sends the visibility, the server stores it only */
  search: {
    includeArchived: boolean;
    /** FL-918: search questions go to classic search instead of the Library Assistant */
    classic: boolean;
  };
  /** FL-783: how dates and times appear, independent of the language; auto follows the region */
  display: {
    dateFormat: 'auto' | 'iso' | 'dmy' | 'mdy';
    hourCycle: 'auto' | 'h12' | 'h23';
  };
  purchase: {
    showSupportBadge: boolean;
    hideBuyButtonUntil: string;
  };
  /** FL-556: until this time (at most a day ahead), uploading a photo that is in the Trash brings it back; '' is off */
  trash: {
    reuploadUntil: string;
  };
  /**
   * FL-813: while on, an item this account permanently deleted is not accepted as an upload again. `since`
   * is when it was last turned on ('' while off); only deletions from then on count.
   */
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
  /**
   * FL-1398: the Library View menu's choices, kept with the account so they follow the person between
   * devices. Clients apply every one of them; the server only stores them.
   */
  libraryView: {
    scrubber: boolean;
    crop: boolean;
    /** `none`, `day`, `month` or `year` */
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
    /** The quick filters row above the library toolbar; switched in Your preferences, not in the menu. */
    quickFilters: boolean;
    /** The row's buttons by id; a client leaves out an id it does not know. */
    quickFilterButtons: string[];
  };
  pets: {
    sidebarWeb: boolean;
  };
  /** FL-1886: off, the person's photos are not scored and Best Photos leaves their sidebar. */
  bestPhotos: {
    enabled: boolean;
    sidebarWeb: boolean;
  };
  /** FL-1886: the Library sidebar's other entries, each shown or hidden. Display choices only, never permissions. */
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
    /** FL-2069 */
    tidy: boolean;
    create: boolean;
    automations: boolean;
    feed: boolean;
    /** Top-level albums listed: 0 lists none, -1 every one. */
    albumsCount: number;
    /** Shared spaces listed while `sharedSpaces` is on: -1 lists every one. */
    spacesCount: number;
    sectionOrder: SidebarSection[];
  };
  /** Whether optional workspaces appear in the top navigation bar. Display choices only, never permissions. */
  topNav: {
    boards: boolean;
    clients: boolean;
    studio: boolean;
  };
  /** FL-517: how long Locked photos stay open after the PIN unlocks them (5, 15 or 60 minutes). */
  lockedPin: {
    relockMinutes: number;
  };
  /** FL-49: named searches from the search palette; `query` is the client's own search body */
  savedSearches: SavedSearch[];
  /**
   * FL-832: the person's ordered rules for which copy in a duplicate group is suggested as the keeper.
   * Empty is Frameleaf's own order (RAW, HEIC, largest file, most details).
   */
  duplicates: {
    keepRules: import('src/utils/duplicate-keep-rules.js').DuplicateKeepRule[];
  };
};

export type SavedSearch = { name: string; query: Record<string, unknown>; pinned?: boolean };

export type UserMetadataItem<T extends keyof UserMetadata = UserMetadataKey> = {
  key: T;
  value: UserMetadata[T];
};

export interface UserMetadata extends Record<UserMetadataKey, Record<string, any>> {
  [UserMetadataKey.PhotographyWorkspace]: {
    shoots: import('src/dtos/photography-workspace.dto.js').StoredShoot[];
    brand?: import('src/dtos/photography-workspace.dto.js').PhotographyBrand;
    /** FL-1069: see `PrintStoreSettings`. */
    printStore?: import('src/repositories/print.repository.js').PrintStoreSettings;
  };
  [UserMetadataKey.PinnedCollections]: { pins: import('src/dtos/pinned-collection.dto.js').StoredPinnedCollection[] };
  [UserMetadataKey.Preferences]: DeepPartial<UserPreferences>;
  /** FL-156: a mirror of the person's supporter key summary (`public.frameleaf_user_license`). */
  [UserMetadataKey.License]: { kind: 'individual'; keyHint: string; activatedAt: string };
  [UserMetadataKey.Onboarding]: { isOnboarded: boolean };
  /** FL-196: the first time this administrator ended the linked-server tour. */
  [UserMetadataKey.FrameleafCloudTour]: {
    seenAt: string;
    ending: 'finished' | 'skipped' | 'opened-settings' | 'setup';
  };
  /** FL-326: when Locked partner copies first reached this account without a PIN, and when it was dismissed. */
  [UserMetadataKey.PartnerLockedNotice]: { flaggedAt: string; dismissedAt: string | null };
}

export type MaybeDehydrated<T> = T | ShallowDehydrateObject<T>;

export type JSONSchemaType = 'string' | 'number' | 'integer' | 'boolean' | 'object';

export type JSONSchemaProperty = {
  type: JSONSchemaType;
  description?: string;
  default?: any;
  enum?: string[];
  array?: boolean;
  properties?: Record<string, JSONSchemaProperty>;
  required?: string[];
};

export type ClassConstructor<T> = T extends new (...args: infer R) => infer L
  ? new (...args: R) => L
  : new (...args: any[]) => unknown;

export type ClassConstructorsToInstances<T extends readonly ClassConstructor<unknown>[]> = {
  [K in keyof T]: InstanceType<T[K]> | Mocked<InstanceType<T[K]>>;
};

/** FL-537: the video converter's graphics card, as Video playback copies says it. */
export type VideoCardState = {
  /** When a copy last had to be made on the processor because the card failed; null once it works again. */
  failedAt: string | null;
  /** The kind of card that failed (`ffmpeg.accel`). */
  accel: string | null;
  /** About how many times slower the processor is than the card, from the last test that measured both. */
  slowdown?: number | null;
  /** The last "Test it": the card's encoder, how fast the card and the processor each were, and why it failed. */
  lastTest: {
    at: string;
    ok: boolean;
    encoder: string | null;
    speed: number | null;
    softwareSpeed: number | null;
    error: string | null;
  } | null;
};
