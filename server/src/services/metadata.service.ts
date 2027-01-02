import { Inject, Injectable } from '@nestjs/common';
import { ContainerDirectoryItem, ExifDateTime } from 'exiftool-vendored';
import geotz from 'geo-tz';
import { Insertable, Kysely } from 'kysely';
import { isUndefined, omitBy, pick } from 'lodash-es';
import { DateTime, Duration } from 'luxon';
import { Stats } from 'node:fs';
import { constants } from 'node:fs/promises';
import { join, parse } from 'node:path';
import type { SystemConfig } from 'src/dtos/config.dto.js';
import type { AssetJobRepository } from 'src/repositories/asset-job.repository.js';
import type { AssetRepository } from 'src/repositories/asset.repository.js';
import type { ArgOf } from 'src/repositories/event.repository.js';
import type { JobOf, SystemMetadata } from 'src/types.js';
import {
  CAMERA_DETAILS_PAUSED_DELAY_MS,
  CAMERA_DETAILS_PAUSE_MS,
  CAMERA_DETAILS_SLICE,
  COMMUNITY_MATCH_SLICE,
  CONTENT_CREDENTIALS_BACKFILL_PAUSE_MS,
  CONTENT_CREDENTIALS_BACKFILL_SLICE,
  LANDMARK_ICON_PACK,
  LANDMARK_PASS_PAUSE_MS,
  PLACE_NAME_BACKFILL_PAUSE_MS,
  PLACE_NAME_BACKFILL_SLICE,
  PLACE_NAME_PACK,
} from 'src/constants.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { Asset, AssetFile, placeProperties } from 'src/database.js';
import { OnEvent, OnJob } from 'src/decorators.js';
import { ImageEncodingSchema, unknownImageEncoding } from 'src/dtos/image-encoding.dto.js';
import {
  AssetFileType,
  AssetType,
  AssetVisibility,
  ChecksumAlgorithm,
  DatabaseLock,
  ExifOrientation,
  FrameleafEnvironment,
  FrameleafWorker,
  JobName,
  JobStatus,
  LibraryScope,
  QueueName,
  SourceType,
  StorageFolder,
  SystemMetadataKey,
} from 'src/enum.js';
import {
  PHOTO_NOT_READY,
  ReadAgainError,
  advanceJobProgress,
  afterJobCommit,
  attemptOutputPath,
  jobFailed,
  jobSignal,
  publishJobResult,
  queueExecution,
} from 'src/queue/context.js';
import { APPLE_GAIN_MAP_UNREAD, processingSetAsideOverride } from 'src/queue/processing-failure.js';
import { SharpResourceLimitError } from 'src/queue/sharp-protocol.js';
import { assertPublicationSource, lockLivePhotoPairing } from 'src/queue/transaction.js';
import { ContentCredentialRepository } from 'src/repositories/content-credential.repository.js';
import {
  CAMERA_DETAILS_TRIES,
  type CameraDetailsCandidate,
  type CameraDetailsRead,
} from 'src/repositories/internal/camera-details.js';
import { LANDMARK_INFERENCE_RULES } from 'src/repositories/landmark-inference.js';
import { ReverseGeocodeResult } from 'src/repositories/map.repository.js';
import { ImmichTags, SidecarTags } from 'src/repositories/metadata.repository.js';
import { DB } from 'src/schema/index.js';
import { AssetExifTable } from 'src/schema/tables/asset-exif.table.js';
import { AssetFaceTable } from 'src/schema/tables/asset-face.table.js';
import { BaseService } from 'src/services/base.service.js';
import { getAssetFiles } from 'src/utils/asset.util.js';
import { AUTO_STACK_VERSION } from 'src/utils/auto-stack.js';
import { resolveCameraIdentification } from 'src/utils/camera-identification.js';
import { PHOTOGRAPHY_INTAKE_CREDITS_KEY, SAME_POSITION_DEGREES, captureDetails } from 'src/utils/capture-details.js';
import {
  CONTENT_CREDENTIALS_READ_VERSION,
  contentCredentialsMimeType,
  readContentCredentialsOutcome,
} from 'src/utils/content-credentials.js';
import { dateFromFileName, namedDate } from 'src/utils/date-doctor.js';
import { mergeTimeZone } from 'src/utils/date.js';
import { isFireworksPng } from 'src/utils/design-preview.js';
import { DJI_SRT_READ_BYTES, getDjiSrtCandidates, parseDjiSrtLocation } from 'src/utils/dji-srt.js';
import { executionSignal } from 'src/utils/execution-signal.js';
import { boxIou, fractionBox, normalizedBox } from 'src/utils/face-anchor.js';
import { isLockedPath, rewriteThroughPlainCopy, withPlainCopy } from 'src/utils/locked-read.js';
import { isLockedRow } from 'src/utils/locked.js';
import { isUndecodableError } from 'src/utils/media-decode.js';
import { isPathWithin } from 'src/utils/media-health-roots.js';
import { detectMediaKinds } from 'src/utils/media-kinds.js';
import { mimeTypes } from 'src/utils/mime-types.js';
import { isFaceImportEnabled } from 'src/utils/misc.js';
import { nightWork } from 'src/utils/night-work.js';
import { isHeavyWorkWindow, nextOvernightStart } from 'src/utils/overnight.js';
import { photoGpsAccuracy } from 'src/utils/photo-locations.js';
import { getPreferences } from 'src/utils/preferences.js';
import { serverTimeZone } from 'src/utils/server-time-zone.js';
import { normalizeTagValue, upsertTags } from 'src/utils/tag.js';
import { detectVideoProjection, isStitchedVideoProjection, planVideoStitch } from 'src/utils/video-360.js';

// ============================================================================
// Constants & Pure Metadata Helpers
// ============================================================================

/** FL-1284: videos the nightly capture-kind rescan processes per run. */
const MEDIA_KIND_RESCAN_BATCH = 2000;

/** Time-zone sources inferred by exiftool-vendored rather than explicitly recorded in the file. */
const INFERRED_ZONE_SOURCES = new Set(['GeolocationTimeZone', 'GPSLatitude/GPSLongitude', 'defaultVideosToUTC']);

const POSTGRES_INT_MAX = 2_147_483_647;
const POSTGRES_INT_MIN = -2_147_483_648;

const SIDEWARDS_ORIENTATIONS = new Set<number>([
  ExifOrientation.MirrorHorizontalRotate270CW,
  ExifOrientation.Rotate90CW,
  ExifOrientation.MirrorHorizontalRotate90CW,
  ExifOrientation.Rotate270CW,
]);

const FLIP_X_ORIENTATIONS = new Set<number>([
  ExifOrientation.MirrorHorizontal,
  ExifOrientation.Rotate180,
  ExifOrientation.Rotate90CW,
  ExifOrientation.MirrorHorizontalRotate90CW,
]);

const FLIP_Y_ORIENTATIONS = new Set<number>([
  ExifOrientation.Rotate180,
  ExifOrientation.MirrorVertical,
  ExifOrientation.MirrorHorizontalRotate90CW,
  ExifOrientation.Rotate270CW,
]);

const RECOGNIZED_IMAGE_INSPECTION_ERRORS = new Set(['CORRUPT_IMAGE', 'INVALID_GAIN_MAP', 'UNSUPPORTED_IMAGE_CODEC']);
const SIDECAR_TAG_FIELDS = ['TagsList', 'HierarchicalSubject', 'Subject', 'Keywords'] as const;
/** What belongs to the position it was recorded at, and is wrong once the photo is moved. */
const MOVED_WITH_POSITION = ['GPSAltitude', 'GPSAltitudeRef', 'GPSImgDirection'] as const;
const EXIF_TIMEZONE_FIELDS = ['zone', 'tz', 'tzSource'] as const;

const HEIF_ROTATION_TO_ORIENTATION: Readonly<Record<number, ExifOrientation>> = {
  0: ExifOrientation.Horizontal,
  1: ExifOrientation.Rotate270CW,
  2: ExifOrientation.Rotate180,
  3: ExifOrientation.Rotate90CW,
};

const VIDEO_ROTATION_TO_ORIENTATION: Readonly<Record<number, ExifOrientation>> = {
  [-90]: ExifOrientation.Rotate90CW,
  0: ExifOrientation.Horizontal,
  90: ExifOrientation.Rotate270CW,
  180: ExifOrientation.Rotate180,
};

/** Ordered EXIF/XMP date tags inspected during capture-time extraction. */
const EXIF_DATE_TAGS: Array<keyof ImmichTags> = [
  'SubSecDateTimeOriginal',
  'SubSecCreateDate',
  'DateTimeOriginal',
  'CreationDate',
  'CreateDate',
  'MediaCreateDate',
  'DateTimeCreated',
  'GPSDateTime',
  'DateTimeUTC',
  'SonyDateTime2',
  // Insta360 custom tag in the xmp.GPano namespace
  'SourceImageCreateTime' as keyof ImmichTags,
];

export function firstDateTime(tags: ImmichTags) {
  for (const tag of EXIF_DATE_TAGS) {
    const tagValue = tags?.[tag];

    if (tagValue instanceof ExifDateTime) {
      return { tag, dateTime: tagValue };
    }

    if (typeof tagValue !== 'string') {
      continue;
    }

    const exifDateTime = ExifDateTime.fromEXIF(tagValue);
    if (exifDateTime) {
      return { tag, dateTime: exifDateTime };
    }
  }
}

type SidecarFace = NonNullable<Awaited<ReturnType<AssetJobRepository['getForSidecarFaces']>>>['faces'][number];
type MetadataExtractionAsset = NonNullable<Awaited<ReturnType<AssetJobRepository['getForMetadataExtraction']>>>;
type PreviousMetadataSnapshot = Awaited<ReturnType<AssetRepository['getForMetadataExtractionTags']>>;
type ImmichTagsWithFaces = ImmichTags & { RegionInfo: NonNullable<ImmichTags['RegionInfo']> };
type Dates = { dateTimeOriginal: Date; localDateTime: Date };
type ContentCredentialsOutcome =
  | Awaited<ReturnType<typeof readContentCredentialsOutcome>>
  | { status: 'failed'; reason: 'error' }
  | { status: 'none' };

/** A face serialized to XMP sidecars: placed with a non-empty, non-hidden person name. */
const isNamedFace = (face: SidecarFace) => !!fractionBox(face) && !!face.person?.name.trim() && !face.person.isHidden;

/** MWG region types are case-insensitive; an omitted type defaults to a face region. */
const isFaceRegion = (type?: string) => !type || type.toLowerCase() === 'face';

const validate = <T>(value: T): NonNullable<T> | null => {
  if (Array.isArray(value)) {
    value = value[0];
  }
  if (typeof value === 'string') {
    return null;
  }
  if (
    typeof value === 'number' &&
    (Number.isNaN(value) || !Number.isFinite(value) || value < POSTGRES_INT_MIN || value > POSTGRES_INT_MAX)
  ) {
    return null;
  }
  return value ?? null;
};

const validateRange = (value: number | undefined, min: number, max: number): NonNullable<number> | null => {
  const val = validate(value);
  if (val === null || val < min || val > max) {
    return null;
  }
  return Math.round(val);
};

const getLensModel = (exifTags: ImmichTags): string | null => {
  for (const value of [exifTags.LensID, exifTags.LensType, exifTags.LensSpec, exifTags.LensModel]) {
    const lens = String(value ?? '').trim();
    if (lens && lens.toLowerCase() !== 'n/a' && lens !== '----' && !lens.startsWith('Unknown')) {
      return lens;
    }
  }
  return null;
};

const formatErrorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ============================================================================
// Metadata Service
// ============================================================================

@Injectable()
export class MetadataService extends BaseService {
  @Inject(ContentCredentialRepository)
  private contentCredentialRepository?: ContentCredentialRepository;

  // --------------------------------------------------------------------------
  // Lifecycle & Configuration Events
  // --------------------------------------------------------------------------

  @OnEvent({ name: 'AppBootstrap', workers: [FrameleafWorker.Microservices] })
  async onBootstrap() {
    this.logger.log('Bootstrapping metadata service');
    await this.init();
  }

  @OnEvent({ name: 'AppShutdown' })
  async onShutdown() {
    await this.metadataRepository.teardown();
  }

  @OnEvent({ name: 'ConfigInit', workers: [FrameleafWorker.Microservices] })
  onConfigInit({ newConfig }: ArgOf<'ConfigInit'>) {
    this.metadataRepository.setMaxConcurrency(newConfig.job.metadataExtraction.concurrency);
  }

  @OnEvent({ name: 'ConfigUpdate', workers: [FrameleafWorker.Microservices], server: true })
  async onConfigUpdate({ newConfig }: ArgOf<'ConfigUpdate'>) {
    this.metadataRepository.setMaxConcurrency(newConfig.job.metadataExtraction.concurrency);
    if (!newConfig.reverseGeocoding.enabled) {
      // FL-2473: nothing follows a photo up while landmarks are off, so the next pass looks at every photo
      await this.mapRepository.setLandmarkPassState();
    }
  }

  private async init() {
    this.logger.log('Initializing metadata service');

    try {
      const imported = await this.databaseRepository.withLock(DatabaseLock.GeodataImport, async () => {
        await this.jobRepository.pause(QueueName.MetadataExtraction);
        try {
          return await this.mapRepository.init();
        } finally {
          // Always resume the queue so a failed startup never leaves extraction paused.
          await this.jobRepository.resume(QueueName.MetadataExtraction);
        }
      });

      if (imported) {
        await this.jobRepository.queue({ name: JobName.LandmarkMatchAll });
      } else {
        // FL-402: clear any stale restoring flag when geodata is already current.
        await this.mapRepository.setPlacesRestoring(false);
        await this.queueLandmarkInference();
      }

      // Download optional geodata packs asynchronously so worker startup is never blocked.
      void this.syncGeodataPack(
        () => this.mapRepository.installLandmarkIcons(LANDMARK_ICON_PACK),
        'Installed the landmark icon pack',
        (error) => `The landmark icon pack was not installed; the next start tries again: ${error}`,
      );
      void this.syncGeodataPack(
        () => this.mapRepository.installPlaceNames(PLACE_NAME_PACK),
        'Installed the place-name pack',
        (error) =>
          `The place-name pack was not installed; place names stay in English and the next start tries again: ${error}`,
      );

      await this.queuePlaceNameBackfill();
      await this.queueContentCredentialsBackfill();
      await this.queueCameraDetails();

      this.logger.log('Initialized local reverse geocoder');
    } catch (error: Error | any) {
      this.logger.error(`Unable to initialize reverse geocoding: ${error}`, error?.stack);
      throw new Error('Metadata service init failed', { cause: error });
    }
  }

  /**
   * FL-355 / FL-987: fetches an optional offline geodata pack in production when reverse geocoding
   * is enabled. Failures are non-fatal and retried on the next worker boot.
   */
  private async syncGeodataPack(
    install: () => Promise<boolean>,
    successMessage: string,
    failureMessage: (error: unknown) => string,
  ): Promise<void> {
    try {
      const { reverseGeocoding } = await this.getConfig({ withCache: true });
      if (!reverseGeocoding.enabled || this.configRepository.getEnv().environment !== FrameleafEnvironment.Production) {
        return;
      }
      if (await install()) {
        this.logger.log(successMessage);
      }
    } catch (error) {
      this.logger.warn(failureMessage(error));
    }
  }

  // --------------------------------------------------------------------------
  // Overnight Backfills & Landmark Jobs
  // --------------------------------------------------------------------------

  private async queuePlaceNameBackfill(delay?: number): Promise<void> {
    const { reverseGeocoding } = await this.getConfig({ withCache: true });
    if (reverseGeocoding.enabled) {
      await this.jobRepository.queue({
        name: JobName.PlaceNameBackfill,
        ...(delay && delay > 0 ? { data: { delay } } : {}),
      });
    }
  }

  private async queueContentCredentialsBackfill(delay?: number): Promise<void> {
    if (!this.contentCredentialRepository) {
      return;
    }
    const state = await this.systemMetadataRepository.get(SystemMetadataKey.ContentCredentialsBackfill);
    if (await this.isContentCredentialsBackfillDone(this.contentCredentialRepository, state)) {
      return;
    }
    await this.jobRepository.queue({
      name: JobName.ContentCredentialsBackfill,
      ...(delay && delay > 0 ? { data: { delay } } : {}),
    });
  }

  private async isContentCredentialsBackfillDone(
    repository: ContentCredentialRepository,
    state: SystemMetadata[SystemMetadataKey.ContentCredentialsBackfill] | null,
  ): Promise<boolean> {
    if (!state?.done || state.readVersion < CONTENT_CREDENTIALS_READ_VERSION) {
      return false;
    }
    return !!state.keepsPassedOver || !(await repository.hasRetries(CONTENT_CREDENTIALS_READ_VERSION));
  }

  /** FL-804: backfill existing library assets with C2PA Content Credentials during overnight windows. */
  @OnEvent({ name: 'NightlyDatabaseCleanup', workers: [FrameleafWorker.Microservices] })
  async onNightlyContentCredentialsBackfill(): Promise<void> {
    await this.queueContentCredentialsBackfill();
  }

  /**
   * Returns milliseconds until the next overnight window when quiet hours hold low-priority backfill
   * work, `-1` when no schedule exists, or `null` when backfill may execute immediately.
   */
  private async quietHoursDelayMs(): Promise<number | null> {
    const config = await this.getConfig({ withCache: true });
    const quietHours =
      config.nightlyTasks.quietHours && this.configRepository.getEnv().environment !== FrameleafEnvironment.Testing;
    if (!quietHours) {
      return null;
    }
    const zone = serverTimeZone(config.server);
    const overnight = await this.systemMetadataRepository.get(SystemMetadataKey.OvernightSequence);
    if (isHeavyWorkWindow(DateTime.now(), config.nightlyTasks, zone, overnight?.quiet?.caughtUpAt)) {
      return null;
    }
    const nextStart = nextOvernightStart(config.nightlyTasks, zone);
    if (!nextStart) {
      return -1;
    }
    return Math.max(1000, nextStart.getTime() - Date.now());
  }

  /**
   * FL-804 / FL-2192: scans existing online C2PA-capable assets in id order in low-priority slices,
   * honouring quiet hours before every candidate and keeping unreadable/offline files for nightly retry.
   */
  @OnJob({ name: JobName.ContentCredentialsBackfill, queue: QueueName.BackgroundTask })
  async handleContentCredentialsBackfill({
    cameraDetails,
  }: JobOf<JobName.ContentCredentialsBackfill> = {}): Promise<JobStatus> {
    if (cameraDetails) {
      // FL-2502: the same kind of work, so it shares the job: a job name of its own needs a schema catalog change
      return this.fillCameraDetails();
    }
    const repository = this.contentCredentialRepository;
    if (!repository) {
      return JobStatus.Skipped;
    }

    const stored = await this.systemMetadataRepository.get(SystemMetadataKey.ContentCredentialsBackfill);
    if (await this.isContentCredentialsBackfillDone(repository, stored)) {
      return JobStatus.Skipped;
    }

    const readVersion = CONTENT_CREDENTIALS_READ_VERSION;
    let afterId: string | null =
      stored?.readVersion === readVersion && (stored.keepsPassedOver || stored.done) ? stored.afterId : null;

    const saveProgress = (done: boolean) =>
      this.systemMetadataRepository.set(SystemMetadataKey.ContentCredentialsBackfill, {
        readVersion,
        afterId,
        done,
        keepsPassedOver: true,
      });

    const pausedForQuietHours = async (): Promise<boolean> => {
      jobSignal()?.throwIfAborted();
      const delay = await this.quietHoursDelayMs();
      if (delay === null) {
        return false;
      }
      await saveProgress(false);
      if (delay > 0) {
        await this.queueContentCredentialsBackfill(delay);
      }
      return true;
    };

    const inspectCandidate = async (candidate: {
      id: string;
      originalPath: string;
      originalFileName: string;
      checksum: Buffer;
    }): Promise<boolean> => {
      const mimeType =
        contentCredentialsMimeType(candidate.originalPath) ?? contentCredentialsMimeType(candidate.originalFileName);
      if (!mimeType) {
        return true;
      }
      const source = { checksum: candidate.checksum, originalPath: candidate.originalPath };
      try {
        const outcome = await withPlainCopy(candidate.originalPath, (plainOriginal) =>
          readContentCredentialsOutcome(plainOriginal, { mimeType }),
        );
        if (outcome.status === 'found') {
          return await repository.upsert(candidate.id, outcome.credentials, source);
        }
        if (outcome.status === 'none') {
          return await repository.deleteByAssetId(candidate.id, source);
        }
        this.logger.warn(`C2PA backfill deferred ${candidate.id}: inspection ${outcome.reason}`);
        return false;
      } catch (error) {
        this.logger.warn(`C2PA backfill deferred ${candidate.id}: ${formatErrorMessage(error)}`);
        return false;
      }
    };

    // Process previously deferred retries first, then advance the forward cursor.
    let retries = true;
    let retryAfterId: string | null = null;
    for (;;) {
      if (await pausedForQuietHours()) {
        return JobStatus.Skipped;
      }

      const slice = await repository.getBackfillSlice({
        afterId: retries ? retryAfterId : afterId,
        limit: CONTENT_CREDENTIALS_BACKFILL_SLICE,
        readVersion,
        retries,
      });
      const reachedEnd = slice.length < CONTENT_CREDENTIALS_BACKFILL_SLICE;
      if (!retries) {
        await repository.keepPassedOver({
          afterId,
          lastId: reachedEnd ? null : slice.at(-1)!.id,
          sliceIds: slice.map(({ id }) => id),
          readVersion,
        });
      }

      let processed = 0;
      for (const candidate of slice) {
        if (await pausedForQuietHours()) {
          advanceJobProgress(processed);
          return JobStatus.Skipped;
        }

        const ok = await inspectCandidate(candidate);
        if (retries) {
          retryAfterId = candidate.id;
          if (ok) {
            await repository.stopRetry(candidate.id);
          }
        } else {
          if (!ok) {
            await repository.keepForRetry([candidate.id]);
          }
          afterId = candidate.id;
        }
        processed += 1;
      }

      const finished = reachedEnd && !retries;
      await saveProgress(finished && !(await repository.hasRetries(readVersion)));
      advanceJobProgress(processed);
      if (finished) {
        return JobStatus.Success;
      }
      if (reachedEnd) {
        retries = false;
        continue;
      }

      await sleep(CONTENT_CREDENTIALS_BACKFILL_PAUSE_MS);
    }
  }

  private async queueCameraDetails(delay?: number): Promise<void> {
    const pass = await this.assetJobRepository.getCameraDetailsPass();
    if (pass?.done && !(await this.assetJobRepository.hasCameraDetailsRetries(pass.since))) {
      return;
    }
    await this.jobRepository.queue({
      name: JobName.ContentCredentialsBackfill,
      data: { cameraDetails: true, ...(delay && { delay }) },
    });
  }

  @OnEvent({ name: 'NightlyDatabaseCleanup', workers: [FrameleafWorker.Microservices] })
  async onNightlyCameraDetails(): Promise<void> {
    // not part of the night's tidy-up, which waits for the work it started
    await nightWork.exit(() => this.queueCameraDetails());
  }

  /** How long the pass must wait before it reads another file (-1: until it is asked for again), or null to go on. */
  private async cameraDetailsDelayMs(): Promise<number | null> {
    const quietHours = await this.quietHoursDelayMs();
    if (quietHours !== null) {
      return quietHours;
    }
    // the queue this runs in cannot be paused; reading metadata can, by itself or with everything else
    return (await this.jobRepository.isPaused(QueueName.MetadataExtraction)) ? CAMERA_DETAILS_PAUSED_DELAY_MS : null;
  }

  private async deferCameraDetails(delay: number): Promise<JobStatus> {
    if (delay > 0) {
      await this.queueCameraDetails(delay);
    }
    return JobStatus.Skipped;
  }

  /**
   * FL-2502: before 1.4.14 the scan of an uploaded photo left altitude, direction and fourteen camera details out of
   * its row. This reads those files once more, one at a time in quiet hours, and writes only what is missing. A photo
   * is behind the cursor once it was looked at, whether its file had details or not; only a file that could not be
   * read is tried again, on a later night.
   */
  private async fillCameraDetails(): Promise<JobStatus> {
    const { since, ...pass } =
      (await this.assetJobRepository.getCameraDetailsPass()) ??
      (await this.assetJobRepository.startCameraDetailsPass());
    let retries = pass.done;
    let afterId = pass.done ? null : pass.afterId;

    for (;;) {
      let delay = await this.cameraDetailsDelayMs();
      if (delay !== null) {
        return this.deferCameraDetails(delay);
      }
      const slice = await this.assetJobRepository.getCameraDetailsSlice({
        since,
        afterId,
        retries,
        limit: CAMERA_DETAILS_SLICE,
      });
      const reads: CameraDetailsRead[] = [];
      for (const candidate of slice) {
        jobSignal()?.throwIfAborted();
        delay = await this.cameraDetailsDelayMs();
        if (delay !== null) {
          break;
        }
        reads.push(await this.readCameraDetails(candidate));
        afterId = candidate.id;
        advanceJobProgress(1);
      }
      // a stopped job may not write any longer; the next one reads this slice once more
      jobSignal()?.throwIfAborted();
      const isLast = reads.length === slice.length && slice.length < CAMERA_DETAILS_SLICE;
      await this.assetJobRepository.saveCameraDetails(reads, retries ? undefined : { afterId, done: isLast });

      if (delay !== null) {
        return this.deferCameraDetails(delay);
      }
      if (slice.length < CAMERA_DETAILS_SLICE) {
        if (retries) {
          return JobStatus.Success;
        }
        retries = true;
        afterId = null;
        continue;
      }
      await sleep(CAMERA_DETAILS_PAUSE_MS);
    }
  }

  /** What the scan would keep, except for a video's details that are only in the tracks it recorded along the way. */
  private async readCameraDetails(candidate: CameraDetailsCandidate): Promise<CameraDetailsRead> {
    const { originalPath, sidecarPath, attempts, isAway } = candidate;
    // an encrypted Locked file is not opened for this: it is read when it has left Locked
    if (isAway || (await isLockedPath(originalPath)) || (sidecarPath && (await isLockedPath(sidecarPath)))) {
      return { ...candidate, result: 'away' };
    }
    try {
      const fileTags = await this.metadataRepository.readTags(originalPath, { embeddedTracks: false });
      // what a sidecar says goes before the file, so one that cannot be read holds the photo back, but not for ever
      const isLastTry = attempts >= CAMERA_DETAILS_TRIES - 1;
      const sidecarTags = sidecarPath
        ? await this.metadataRepository.readTags(sidecarPath).catch((error) => {
            if (isLastTry) {
              return null;
            }
            throw error;
          })
        : null;
      this.dropMovedAltitude(fileTags, sidecarTags);
      // Before FL-2502 a photo moved here kept the altitude of its old place in a sidecar from other software. So the
      // sidecar's is used only where the file has no position, or the same one. That leaves two things: a photo that
      // other software placed elsewhere than its file says goes without, and where the file has no position, an old
      // altitude beside a moved one cannot be told from a good one and is kept.
      if (sidecarTags && this.hasGeo(fileTags)) {
        this.dropMovedAltitude(sidecarTags, fileTags);
      }
      const tags = { ...fileTags, ...sidecarTags } as ImmichTags;
      return {
        ...candidate,
        result: 'read',
        details: captureDetails(tags as Record<string, unknown>),
        position: this.hasGeo(tags)
          ? { latitude: Number(tags.GPSLatitude), longitude: Number(tags.GPSLongitude) }
          : null,
      };
    } catch {
      const isThere = await this.storageRepository.checkFileExists(originalPath, constants.R_OK);
      return { ...candidate, result: isThere ? 'unreadable' : 'away' };
    }
  }

  /** Links partner copies and imports that bypassed metadata extraction during overnight maintenance. */
  @OnEvent({ name: 'NightlyDatabaseCleanup', workers: [FrameleafWorker.Microservices] })
  async onNightlyPlaceNameBackfill(): Promise<void> {
    await this.queuePlaceNameBackfill();
  }

  /**
   * FL-987: links located assets lacking `asset_geoname` rows in id order with pauses between slices.
   */
  @OnJob({ name: JobName.PlaceNameBackfill, queue: QueueName.BackgroundTask })
  async handlePlaceNameBackfill(): Promise<JobStatus> {
    const { reverseGeocoding } = await this.getConfig({ withCache: true });
    if (!reverseGeocoding.enabled) {
      return JobStatus.Skipped;
    }
    const defer = async (delay: number): Promise<JobStatus> => {
      if (delay > 0) {
        await this.queuePlaceNameBackfill(delay);
      }
      return JobStatus.Skipped;
    };
    const communitiesDelay = await this.matchCommunities();
    if (communitiesDelay !== null) {
      return defer(communitiesDelay);
    }
    let after: string | undefined;
    for (;;) {
      jobSignal()?.throwIfAborted();
      const delay = await this.quietHoursDelayMs();
      if (delay !== null) {
        return defer(delay);
      }
      const { count, last } = await this.mapRepository.linkAssetGeonames({ after, limit: PLACE_NAME_BACKFILL_SLICE });
      advanceJobProgress(count);
      if (count < PLACE_NAME_BACKFILL_SLICE) {
        return JobStatus.Success;
      }
      after = last;
      await sleep(PLACE_NAME_BACKFILL_PAUSE_MS);
    }
  }

  /**
   * FL-2487: finds the community of every photo taken before the current place data arrived. How far it has come is
   * kept with that place data, so a stopped pass goes on where it was, and a finished one is not repeated.
   * Returns a quiet-hours delay if deferred, or null when finished.
   */
  private async matchCommunities(): Promise<number | null> {
    for (;;) {
      jobSignal()?.throwIfAborted();
      const state = await this.systemMetadataRepository.get(SystemMetadataKey.CommunityState);
      if (state?.after === undefined) {
        return null;
      }
      const delay = await this.quietHoursDelayMs();
      if (delay !== null) {
        return delay;
      }
      const { count, last } = await this.mapRepository.matchCommunities(state.after, COMMUNITY_MATCH_SLICE);
      await this.mapRepository.advanceCommunityState(state, count < COMMUNITY_MATCH_SLICE ? undefined : last);
      advanceJobProgress(count);
      await sleep(PLACE_NAME_BACKFILL_PAUSE_MS);
    }
  }

  @OnJob({ name: JobName.LandmarkMatchAll, queue: QueueName.BackgroundTask })
  async handleLandmarkMatchAll(): Promise<JobStatus> {
    try {
      // FL-2473: matching again removes what was inferred too, and may leave every located photo as it was. The
      // pass state is forgotten before (a server stopped half way still looks at every photo afterwards) and again
      // after, before the next pass is asked for: a pass that began meanwhile has looked at photos too early.
      await this.mapRepository.setLandmarkPassState();
      try {
        await this.mapRepository.matchAllLandmarks();
      } finally {
        await this.mapRepository.setLandmarkPassState();
      }
    } finally {
      // FL-402: always clear the restoring indicator even if matching fails.
      await this.mapRepository.setPlacesRestoring(false);
    }
    // after the indicator is cleared: a pass over the whole library does not begin while it is set
    await this.queueLandmarkInference();
    return JobStatus.Success;
  }

  private async queueLandmarkInference(id?: string): Promise<void> {
    const { reverseGeocoding } = await this.getConfig({ withCache: true });
    if (reverseGeocoding.enabled) {
      await this.jobRepository.queue({ name: JobName.LandmarkInfer, ...(id && { data: { id, trigger: 'metadata' } }) });
    } else {
      // FL-2473: nothing follows a photo up while landmarks are off, so the next pass looks at every photo
      await this.mapRepository.setLandmarkPassState();
    }
  }

  /** Whether quiet hours hold the pass over the whole library; then it is asked for again when they end. */
  private async landmarkPassHeld(): Promise<boolean> {
    const delay = await this.quietHoursDelayMs();
    if (delay === null) {
      return false;
    }
    if (delay > 0) {
      await this.jobRepository.queue({ name: JobName.LandmarkInfer, data: { delay } });
    }
    return true;
  }

  @OnEvent({ name: 'NightlyDatabaseCleanup', workers: [FrameleafWorker.Microservices] })
  async onNightlyLandmarkInference(): Promise<void> {
    await this.queueLandmarkInference();
  }

  /** FL-1284: re-scans legacy high-frame-rate videos in nightly batches to classify slow-motion clips. */
  @OnEvent({ name: 'NightlyDatabaseCleanup', workers: [FrameleafWorker.Microservices] })
  async onNightlyMediaKindRescan(): Promise<void> {
    const pending = await this.assetRepository.getVideosAwaitingKindScan(MEDIA_KIND_RESCAN_BATCH);
    if (pending.length > 0) {
      await this.jobRepository.queueAll(
        pending.map(({ id }) => ({ name: JobName.AssetExtractMetadata, data: { id } })),
      );
    }
  }

  @OnEvent({ name: 'AssetMetadataExtracted', workers: [FrameleafWorker.Microservices] })
  async onLandmarkMetadataExtracted({ assetId }: ArgOf<'AssetMetadataExtracted'>): Promise<void> {
    await this.queueLandmarkInference(assetId);
  }

  @OnJob({ name: JobName.LandmarkInfer, queue: QueueName.BackgroundTask })
  async handleLandmarkInfer({ id }: JobOf<JobName.LandmarkInfer> = {}): Promise<JobStatus> {
    const { reverseGeocoding } = await this.getConfig({ withCache: true });
    if (!reverseGeocoding.enabled) {
      return JobStatus.Skipped;
    }
    if (id) {
      await this.mapRepository.inferLandmarks(id);
      return JobStatus.Success;
    }
    const places = await this.systemMetadataRepository.get(SystemMetadataKey.ReverseGeocodingState);
    if (places?.restoring) {
      // every landmark is being matched again, or is about to be: what a pass finds now may be removed, and the
      // matching asks for a pass itself when it ends
      return JobStatus.Skipped;
    }
    // FL-2529: the whole library is looked at once. From then on a photo is looked at when it is new, its metadata or
    // its location changes, or it gets an embedding. A changed located photo used to start the whole pass again, so
    // in a library that grows it never ended. The job is still asked for at every start and every night, to go on with
    // a pass that was stopped.
    const state = await this.mapRepository.landmarkPassState();
    // before FL-2529 a fingerprint of the located photos followed the version
    const last = state?.signature.split(':', 1)[0] === `${LANDMARK_INFERENCE_RULES}` ? state : undefined;
    if (last && last.after === undefined) {
      return JobStatus.Success;
    }
    if (await this.landmarkPassHeld()) {
      return JobStatus.Skipped;
    }
    let held = false;
    const resumed = last?.after !== undefined && !!last.since;
    const pass = resumed
      ? { signature: last.signature, since: last.since! }
      : { signature: `${LANDMARK_INFERENCE_RULES}`, since: new Date().toISOString() };
    const after = resumed ? last.after! : '';
    if (!resumed) {
      await this.mapRepository.setLandmarkPassState({ ...pass, after });
    }
    await this.mapRepository.inferLandmarks(undefined, {
      after,
      onPage: async (after) => {
        await this.mapRepository.advanceLandmarkPass(pass, { ...pass, after });
        held = await this.landmarkPassHeld();
        if (!held) {
          await sleep(LANDMARK_PASS_PAUSE_MS);
        }
        return !held;
      },
    });
    if (held) {
      return JobStatus.Skipped;
    }
    await this.mapRepository.advanceLandmarkPass(pass, pass);
    return JobStatus.Success;
  }

  // --------------------------------------------------------------------------
  // Metadata Extraction Pipeline
  // --------------------------------------------------------------------------

  @OnJob({ name: JobName.AssetExtractMetadataQueueAll, queue: QueueName.MetadataExtraction })
  async handleQueueMetadataExtraction(job: JobOf<JobName.AssetExtractMetadataQueueAll>): Promise<JobStatus> {
    const { force, includeSetAside } = job;
    await this.jobRepository.queueSelection(
      JobName.AssetExtractMetadata,
      this.assetJobRepository.selectionForMetadataExtraction(force, true),
      ...processingSetAsideOverride(force, includeSetAside),
    );
    return JobStatus.Success;
  }

  @OnJob({ name: JobName.AssetExtractMetadata, queue: QueueName.MetadataExtraction })
  async handleMetadataExtraction(data: JobOf<JobName.AssetExtractMetadata>) {
    // Snapshot prior tags/revision before fetching asset files so concurrent edits or sidecars
    // cannot race against stale extraction values (FL-202).
    const [{ metadata, reverseGeocoding }, previous] = await Promise.all([
      this.getConfig({ withCache: true }),
      this.assetRepository.getForMetadataExtractionTags(data.id),
    ]);
    const asset = await this.assetJobRepository.getForMetadataExtraction(data.id);
    if (!asset) {
      return;
    }

    if (
      asset.libraryScope === LibraryScope.Design &&
      asset.type === AssetType.Other &&
      mimeTypes.isBoardOriginal(asset.originalFileName)
    ) {
      await publishJobResult(async () => {
        const firstExtraction = !(await this.assetRepository.isMetadataExtracted(asset.id));
        await this.assetRepository.upsertJobStatus({ assetId: asset.id, metadataExtractedAt: new Date() });
        await this.jobRepository.queue({ name: JobName.AssetMetadataPostprocess, data: { ...data, firstExtraction } });
      });
      await this.queueLockedSeal([asset.id]);
      return;
    }

    // FL-721: read sealed originals via a single plain copy while preserving stored paths in DB records.
    await withPlainCopy(asset.originalPath, (plainOriginal) =>
      this.extractMetadataFrom(data, asset, plainOriginal, metadata, reverseGeocoding, previous),
    );
    if (data.replacementSidecar && !queueExecution.getStore()) {
      await this.storageRepository.unlink(`${data.replacementSidecar}.bak`);
    }
    await this.queueLockedSeal([asset.id]);
  }

  private async extractMetadataFrom(
    data: JobOf<JobName.AssetExtractMetadata>,
    asset: MetadataExtractionAsset,
    plainOriginal: string,
    metadata: SystemConfig['metadata'],
    reverseGeocoding: SystemConfig['reverseGeocoding'],
    previous: PreviousMetadataSnapshot,
  ) {
    const source = plainOriginal === asset.originalPath ? asset : { ...asset, originalPath: plainOriginal };
    const contentCredentialsMime =
      contentCredentialsMimeType(asset.originalPath) ?? contentCredentialsMimeType(asset.originalFileName);

    const [exifResult, stats, contentCredentialsOutcome] = await Promise.all([
      this.getExifTags(source),
      // FL-721: stat the plain copy so fileSizeInByte and motion-photo offsets reflect true plaintext size.
      this.storageRepository.stat(plainOriginal),
      contentCredentialsMime
        ? readContentCredentialsOutcome(plainOriginal, { mimeType: contentCredentialsMime }).catch((error) => {
            this.logger.warn(`C2PA read failed for ${asset.id}: ${formatErrorMessage(error)}`);
            return { status: 'failed' as const, reason: 'error' as const };
          })
        : Promise.resolve({ status: 'none' as const }),
    ]);

    const {
      tags: exifTags,
      originalTags,
      cameraEvidence,
      audio,
      video,
      packets,
      format,
      videoStreams,
      dataStreams,
    } = exifResult;
    this.logger.verbose('Exif Tags', exifTags);

    const lockedProperties = (await this.assetJobRepository.getLockedPropertiesForMetadataExtraction(asset.id)) ?? [];
    const lockedSet = new Set<string>(lockedProperties);
    const locationLocked = lockedSet.has('latitude');
    const cameraLocked = lockedSet.has('make') || lockedSet.has('model');

    // LIB-02 / FL-2092: honor locked time zones and infer capture zones for instant-only locked dates.
    const lockedTimeZone = lockedSet.has('timeZone') ? previous?.timeZone : undefined;
    const dateIsInstant = lockedSet.has('dateTimeOriginal') && !lockedSet.has('timeZone');
    const instantTimeZone = dateIsInstant
      ? this.getInstantTimeZone(originalTags, locationLocked ? previous : exifTags)
      : undefined;

    const dates = this.getDates(
      asset,
      exifTags,
      stats,
      lockedTimeZone ?? instantTimeZone,
      previous?.timeZone,
      metadata.dateFromFileName ?? true,
    );

    const { width, height } = this.getImageDimensions(exifTags);

    if (asset.type === AssetType.Video && !locationLocked && !this.hasGeo(exifTags)) {
      await this.applyDjiSrtLocation(asset, exifTags);
    }
    if (
      !cameraLocked &&
      asset.type === AssetType.Image &&
      originalTags.FileType === 'JPEG' &&
      !cameraEvidence.recorded
    ) {
      try {
        cameraEvidence.suggestion = await this.metadataRepository.readJpegSignature(plainOriginal);
      } catch (error) {
        this.logger.warn(`Unable to read optional JPEG encoding clue for ${asset.id}: ${error}`);
      }
    }

    const { geo, latitude, longitude, named } = await this.resolveLocationAndGeocode(
      exifTags,
      previous,
      locationLocked,
      reverseGeocoding,
    );

    const tags = this.getTagList(exifTags);

    // FL-968: container/track-verified 360° projection overrides camera tags so playback stitches accurately.
    const detectedProjection =
      asset.type === AssetType.Video
        ? detectVideoProjection({
            fileName: asset.originalFileName,
            videoStreams,
            dataStreams,
            containerProjection: video?.projection,
          })
        : null;
    const projectionType = isStitchedVideoProjection(detectedProjection)
      ? detectedProjection
      : exifTags.ProjectionType
        ? exifTags.ProjectionType.toUpperCase()
        : detectedProjection;
    const stitchPlan = planVideoStitch({
      projectionType,
      make: exifTags.Make,
      model: exifTags.Model,
      videoStreams,
    });

    const imageEncoding = await this.resolveImageEncoding(asset, plainOriginal, exifTags);

    const exifData: Insertable<AssetExifTable> = {
      assetId: asset.id,
      imageEncoding: imageEncoding ?? null,

      // dates
      dateTimeOriginal: dates.dateTimeOriginal,
      modifyDate: stats.mtime,
      timeZone: dates.timeZone,
      // FL-912: retained for Date & Time Doctor offset-mismatch detection.
      offsetTimeOriginal: exifTags.OffsetTimeOriginal ?? null,
      offsetTime: exifTags.OffsetTime ?? null,

      // gps
      latitude,
      longitude,
      gpsAccuracyM: locationLocked ? null : photoGpsAccuracy(exifTags.GPSHPositioningError),
      ...((!locationLocked || named) && { country: geo.country, state: geo.state, city: geo.city }),

      // image/file
      fileSizeInByte: stats.size,
      exifImageHeight: validate(height),
      exifImageWidth: validate(width),
      orientation: validate(exifTags.Orientation)?.toString() ?? null,
      projectionType,
      bitsPerSample: this.getBitsPerSample(exifTags),
      colorspace: exifTags.ColorSpace === undefined ? null : String(exifTags.ColorSpace),

      // camera
      make: cameraEvidence.recorded?.make ?? null,
      model: cameraEvidence.recorded?.model ?? null,
      fps: video?.frameRate ?? validate(Number(exifTags.VideoFrameRate!)),
      iso: validate(exifTags.ISO) as number,
      exposureTime: exifTags.ExposureTime ?? null,
      lensModel: getLensModel(exifTags),
      fNumber: validate(exifTags.FNumber),
      focalLength: validate(exifTags.FocalLength),

      // comments
      description: String(exifTags.ImageDescription || exifTags.Description || '').trim(),
      profileDescription: exifTags.ProfileDescription || null,
      rating:
        Number.isSafeInteger(exifTags.Rating) && exifTags.Rating !== 0 ? validateRange(exifTags.Rating, -1, 5) : null,

      // grouping
      livePhotoCID: (exifTags.ContentIdentifier || exifTags.MediaGroupUUID) ?? null,
      autoStackId: this.getAutoStackId(exifTags),
      tags: tags.length > 0 ? tags : null,

      // FL-1196: extended camera capture details
      ...captureDetails(exifTags as Record<string, unknown>),
    };

    // FL-1284: classify capture kinds from file metadata
    exifData.mediaKinds = detectMediaKinds(exifTags as Record<string, unknown>, {
      type: asset.type,
      originalFileName: asset.originalFileName,
      width: exifData.exifImageWidth,
      height: exifData.exifImageHeight,
      fps: exifData.fps,
      projectionType: exifData.projectionType,
    });

    const { audioData, videoData, keyframeData } = this.buildStreamMetadata(
      asset.id,
      audio,
      video,
      packets ?? null,
      format,
    );

    const isSidewards = exifTags.Orientation && this.isOrientationSidewards(exifTags.Orientation);
    // FL-968: stitched 360° videos display and thumbnail at their 2:1 equirectangular resolution.
    const assetWidth = stitchPlan ? stitchPlan.width : validate(isSidewards ? height : width);
    const assetHeight = stitchPlan ? stitchPlan.height : validate(isSidewards ? width : height);

    let importedMetadataJob: boolean | undefined;
    const isImportedMetadataJob = async () =>
      (importedMetadataJob ??= await this.jobRepository.isImportedMetadataJob());

    const editedVideoSize =
      asset.type === AssetType.Video && asset.isEdited && (await isImportedMetadataJob())
        ? await this.getEditedVideoSize(asset.id)
        : undefined;

    if (this.isMotionPhoto(asset, exifTags) && !(await isImportedMetadataJob())) {
      await this.applyMotionPhotos(source, exifTags, dates, stats);
    }

    await publishJobResult(async () => {
      await assertPublicationSource(asset.id, asset.checksum);
      const creditDefaults = await this.assetRepository.getMetadataByKey(asset.id, PHOTOGRAPHY_INTAKE_CREDITS_KEY);
      const { artist: defaultArtist, copyright: defaultCopyright } = creditDefaults?.value ?? {};
      if (exifData.artist === null && typeof defaultArtist === 'string') exifData.artist = defaultArtist;
      if (exifData.copyright === null && typeof defaultCopyright === 'string') exifData.copyright = defaultCopyright;

      const current = await this.assetJobRepository.getForMetadataExtraction(asset.id);
      if (!current || !current.checksum.equals(asset.checksum) || current.originalPath !== asset.originalPath) {
        throw new Error('Metadata source changed before publication');
      }

      const currentMetadata = await this.assetRepository.getForMetadataExtractionTags(asset.id);
      const imported = await isImportedMetadataJob();
      // FL-2215: external library files whose mtime changed on disk trigger full upload processing.
      const sourceTrigger =
        !data.source && !imported && current.isExternal && current.fileModifiedAt.valueOf() !== stats.mtime.valueOf()
          ? ('upload' as const)
          : data.source;
      const editedSize =
        editedVideoSize && (await this.assetRepository.getForVideo(asset.id))?.editedVideoPath === editedVideoSize.path
          ? editedVideoSize
          : undefined;
      const preserveCaptureTime =
        imported || lockedSet.has('dateTimeOriginal') || currentMetadata?.updateId !== previous?.updateId;
      const instantLocalDateTime =
        dateIsInstant && dates.timeZone && !imported && currentMetadata?.updateId === previous?.updateId
          ? DateTime.fromJSDate(current.fileCreatedAt, { zone: dates.timeZone }).setZone('UTC', { keepLocalTime: true })
          : undefined;
      // FL-2102: assets showing a saved develop version preserve that version's dimensions.
      const keepsSize =
        current.isEdited || ((await this.assetRepository.getSavedDevelops([asset.id]))?.length ?? 0) > 0;

      let isOutdated = false;
      const tasks: Array<() => Promise<unknown>> = [
        () =>
          this.assetRepository.update({
            id: asset.id,
            duration: this.getDuration(exifTags),
            ...(!preserveCaptureTime && {
              localDateTime: dates.localDateTime,
              fileCreatedAt: dates.dateTimeOriginal ?? undefined,
            }),
            ...(instantLocalDateTime?.isValid && { localDateTime: instantLocalDateTime.toJSDate() }),
            fileModifiedAt: imported ? undefined : stats.mtime,
            width: editedSize?.width ?? (!keepsSize || current.width === null ? assetWidth : undefined),
            height: editedSize?.height ?? (!keepsSize || current.height === null ? assetHeight : undefined),
          }),
        async () => {
          const isWritten = await this.assetRepository.upsertExif({
            exif: exifData,
            cameraEvidence: cameraLocked ? undefined : cameraEvidence,
            audio: audioData,
            video: videoData,
            keyframes: keyframeData,
            lockedPropertiesBehavior: 'skip',
            // FL-202: atomic revision guard prevents stale reads from clobbering concurrent edits.
            expectedUpdateId: previous?.updateId ?? null,
          });
          if (isWritten === false) {
            isOutdated = true;
            return;
          }
          await this.applyTagList(asset, previous?.tags ?? []);
        },
      ];

      if (
        current.libraryScope !== LibraryScope.Design &&
        isFaceImportEnabled(metadata) &&
        this.hasTaggedFaces(exifTags) &&
        !imported
      ) {
        tasks.push(() => this.applyTaggedFaces(current, exifTags));
      }

      await Promise.all(tasks.map((task) => task()));
      if (isOutdated) {
        // FL-2502: nothing of this scan was kept, so it is not recorded either. The same job reads the photo again
        // after a short pause; if it is changed during each of its reads, the queue's retry is next. The end of this message keeps
        // the photo from being counted as damaged (see `recordProcessingFailure`).
        throw new ReadAgainError('The details of this photo or its source changed before publication');
      }

      if (exifData.livePhotoCID && !imported) {
        await this.linkLivePhotos(asset, exifData);
      }

      // FL-2192: record extraction completion atomically with the metadata publication.
      const firstExtraction = !(await this.assetRepository.isMetadataExtracted(asset.id));
      await this.assetRepository.upsertJobStatus({ assetId: asset.id, metadataExtractedAt: new Date() });

      if (sourceTrigger === 'motion-photo') {
        await this.jobRepository.queue({ name: JobName.AssetEncodeVideo, data: { id: asset.id } });
      }

      if (queueExecution.getStore()) {
        await this.jobRepository.queue({
          name: JobName.AssetMetadataPostprocess,
          data: { ...data, source: sourceTrigger, firstExtraction },
        });
      } else {
        await this.eventRepository.emit('AssetMetadataExtracted', {
          assetId: asset.id,
          userId: asset.ownerId,
          source: sourceTrigger,
          firstExtraction,
        });
      }
    });

    await this.persistContentCredentials(asset, contentCredentialsMime, contentCredentialsOutcome);
    await this.linkAssetPlaceNames(asset.id, locationLocked, named, latitude, longitude, previous);
    await this.maybeGroupBurst(asset, exifData, previous, isImportedMetadataJob);
  }

  private async resolveLocationAndGeocode(
    exifTags: ImmichTags,
    previous: PreviousMetadataSnapshot,
    locationLocked: boolean,
    reverseGeocoding: SystemConfig['reverseGeocoding'],
  ): Promise<{ geo: ReverseGeocodeResult; latitude: number | null; longitude: number | null; named: boolean }> {
    let geo: ReverseGeocodeResult = { country: null, state: null, city: null };
    let latitude: number | null = null;
    let longitude: number | null = null;

    if (this.hasGeo(exifTags) && !locationLocked) {
      latitude = Number(exifTags.GPSLatitude);
      longitude = Number(exifTags.GPSLongitude);
      if (reverseGeocoding.enabled) {
        geo = await this.mapRepository.reverseGeocode({ latitude, longitude });
      }
    } else if (
      locationLocked &&
      reverseGeocoding.enabled &&
      typeof previous?.latitude === 'number' &&
      typeof previous.longitude === 'number' &&
      !previous.city &&
      !previous.state &&
      !previous.country
    ) {
      // Populate place names once when an import locked coordinates without supplying place labels.
      geo = await this.mapRepository.reverseGeocode({ latitude: previous.latitude, longitude: previous.longitude });
    }

    const named = !!(geo.country || geo.state || geo.city);
    return { geo, latitude, longitude, named };
  }

  private async resolveImageEncoding(asset: MetadataExtractionAsset, plainOriginal: string, exifTags: ImmichTags) {
    if (mimeTypes.isDesign(asset.originalFileName)) {
      // FL-1358: design originals carry page counts rather than photo encoding details.
      const pages = Number(exifTags.PageCount);
      return Number.isSafeInteger(pages) && pages > 0 ? { ...unknownImageEncoding(), pages } : undefined;
    }

    if (asset.type !== AssetType.Image || mimeTypes.isRaw(asset.originalFileName)) {
      return;
    }

    let imageEncoding;
    try {
      imageEncoding = ImageEncodingSchema.parse({
        ...(await this.mediaRepository.inspectImageEncoding(plainOriginal)),
        inspectionStatus: 'identified',
      });
    } catch (error) {
      jobSignal()?.throwIfAborted();
      const code =
        error instanceof SharpResourceLimitError
          ? 'resource-limit'
          : error instanceof Error && RECOGNIZED_IMAGE_INSPECTION_ERRORS.has(error.message)
            ? error.message.toLowerCase().replaceAll('_', '-')
            : 'inspection-unavailable';
      imageEncoding = { ...unknownImageEncoding(), inspectionStatus: 'failed' as const, fallbackReason: code };
      this.logger.warn(`Image encoding inspection unavailable: ${code}`);
    }

    if (imageEncoding.fallbackReason === APPLE_GAIN_MAP_UNREAD) {
      await this.assetJobRepository.setHdrInspectionGivenUp(asset.id, asset.checksum);
    }

    // FL-1358: flag Adobe Fireworks PNGs so the UI surfaces their layered origin.
    if (
      asset.originalFileName.toLowerCase().endsWith('.png') &&
      (await isFireworksPng(plainOriginal).catch(() => false))
    ) {
      imageEncoding = { ...imageEncoding, variant: 'fireworks-png' };
    }

    return imageEncoding;
  }

  private buildStreamMetadata(
    assetId: string,
    audio: Awaited<ReturnType<MetadataService['getVideoTags']>>['audio'] | undefined,
    video: Awaited<ReturnType<MetadataService['getVideoTags']>>['video'] | undefined,
    packets: Awaited<ReturnType<MetadataService['getVideoTags']>>['packets'],
    format: Awaited<ReturnType<MetadataService['getVideoTags']>>['format'] | null,
  ) {
    const audioData =
      format && audio?.codecName
        ? {
            assetId,
            bitrate: audio.bitrate,
            index: audio.index,
            profile: audio.profile,
            codecName: audio.codecName,
            // FL-102: null denotes unprobed metadata, never assumed stereo.
            channels: audio.channels ?? null,
            channelLayout: audio.channelLayout ?? null,
            sampleRate: audio.sampleRate ?? null,
          }
        : undefined;

    const videoData =
      format?.formatName && format.formatLongName && video?.codecName && video?.timeBase
        ? {
            assetId,
            bitrate: video.bitrate,
            frameCount: video.frameCount,
            timeBase: video.timeBase,
            index: video.index,
            profile: video.profile,
            level: video.level,
            colorPrimaries: video.colorPrimaries,
            colorTransfer: video.colorTransfer,
            colorMatrix: video.colorMatrix,
            dvProfile: video.dvProfile,
            dvLevel: video.dvLevel,
            dvBlSignalCompatibilityId: video.dvBlSignalCompatibilityId,
            codecName: video.codecName,
            formatName: format.formatName,
            formatLongName: format.formatLongName,
            pixelFormat: video.pixelFormat,
            sourceTimecode: format.timecode ?? null,
          }
        : undefined;

    const keyframeData =
      packets && packets.keyframePts.length > 0
        ? {
            assetId,
            totalDuration: packets.totalDuration,
            packetCount: packets.packetCount,
            outputFrames: packets.outputFrames,
            pts: packets.keyframePts,
            accDuration: packets.keyframeAccDuration,
            ownDuration: packets.keyframeOwnDuration,
          }
        : undefined;

    return { audioData, videoData, keyframeData };
  }

  /** FL-804: persist or remove C2PA credentials best-effort without failing metadata extraction. */
  private async persistContentCredentials(
    asset: Pick<MetadataExtractionAsset, 'id' | 'checksum' | 'originalPath'>,
    mimeType: string | null | undefined,
    outcome: ContentCredentialsOutcome,
  ) {
    if (!this.contentCredentialRepository || !mimeType || outcome.status === 'failed') {
      return;
    }
    const credentialSource = { checksum: asset.checksum, originalPath: asset.originalPath };
    try {
      if (outcome.status === 'found') {
        await this.contentCredentialRepository.upsert(asset.id, outcome.credentials, credentialSource);
      } else {
        await this.contentCredentialRepository.deleteByAssetId(asset.id, credentialSource);
      }
    } catch (error) {
      this.logger.warn(`Content credentials not stored for ${asset.id}: ${formatErrorMessage(error)}`);
    }
  }

  /** FL-987: link localized geonames for assets that have or previously had geographic metadata. */
  private async linkAssetPlaceNames(
    assetId: string,
    locationLocked: boolean,
    named: boolean,
    latitude: number | null,
    longitude: number | null,
    previous: PreviousMetadataSnapshot,
  ) {
    const hasLocation = (latitude !== null && longitude !== null) || named;
    const hadLocation =
      (typeof previous?.latitude === 'number' && typeof previous?.longitude === 'number') ||
      Boolean(previous?.city || previous?.state || previous?.country);
    if ((!locationLocked || named) && (hasLocation || hadLocation)) {
      try {
        await this.mapRepository.linkAssetGeonames({ assetId });
      } catch (error) {
        this.logger.warn(`Place names not linked for ${assetId}: ${formatErrorMessage(error)}`);
      }
    }
  }

  /** FL-1284: automatically stack newly detected burst frames on their initial capture-kind scan. */
  private async maybeGroupBurst(
    asset: { id: string; ownerId: string },
    exifData: Insertable<AssetExifTable>,
    previous: PreviousMetadataSnapshot,
    isImportedMetadataJob: () => Promise<boolean>,
  ) {
    const firstKindScan = previous?.mediaKinds === null || previous?.mediaKinds === undefined;
    if (
      firstKindScan &&
      exifData.autoStackId &&
      exifData.mediaKinds?.includes('burst') &&
      !(await isImportedMetadataJob())
    ) {
      try {
        await this.groupBurst(asset, exifData.autoStackId);
      } catch (error) {
        this.logger.warn(`Burst grouping skipped for ${asset.id}: ${formatErrorMessage(error)}`);
      }
    }
  }

  /**
   * FL-1284 / FL-953: groups frames sharing a camera burst ID into an automatic stack while
   * respecting unstacked items, Locked items (FL-53), and manually split bursts.
   */
  private async groupBurst(asset: { id: string; ownerId: string }, autoStackId: string) {
    if (!getPreferences(await this.userRepository.getMetadata(asset.ownerId)).autoStack.enabled) {
      return;
    }
    const all = await this.assetRepository.getBurstFrames(asset.ownerId, autoStackId);
    const unstacked = new Set(await this.stackRepository.getUnstackedAssetIds(all.map(({ id }) => id)));
    const frames = all.filter((frame) => frame.stackId || !unstacked.has(frame.id));
    const self = frames.find((frame) => frame.id === asset.id);
    if (!self || self.stackId || self.isLocked || frames.some((frame) => frame.stackId && frame.isLocked)) {
      return;
    }

    const stacks = new Map(
      frames.filter((frame) => frame.stackId).map((frame) => [frame.stackId!, frame.stackPrimaryAssetId]),
    );
    if (stacks.size > 1) {
      return;
    }

    const existingPrimary = stacks.values().next().value;
    const joined = frames.find((frame) => frame.stackId);
    const isAutomatic = !joined || !!joined.stackIsAutomatic;
    const autoVersion = joined ? (joined.stackAutoVersion ?? null) : AUTO_STACK_VERSION;
    const assetIds = existingPrimary
      ? [existingPrimary, asset.id]
      : frames.filter((frame) => !frame.stackId && !frame.isLocked).map((frame) => frame.id);
    if (assetIds.length < 2) {
      return;
    }

    let sequenced = false;
    const stack = await this.stackRepository.create(
      { ownerId: asset.ownerId, ...(isAutomatic && { isAutomatic, autoVersion }) },
      assetIds,
      undefined,
      (value) => {
        sequenced = value;
      },
    );
    if (sequenced) {
      await this.stackRepository.enqueueLocalEffects();
    } else {
      await this.eventRepository.emit('StackCreate', { stackId: stack.id, userId: asset.ownerId });
    }
  }

  @OnJob({ name: JobName.AssetMetadataPostprocess, queue: QueueName.MetadataExtraction })
  async handleMetadataPostprocess({
    id,
    source,
    replacementSidecar,
    firstExtraction,
  }: JobOf<JobName.AssetMetadataPostprocess>) {
    const asset = await this.assetRepository.getById(id);
    if (!asset) {
      return JobStatus.Skipped;
    }
    // FL-683: do not fan out downstream jobs for assets belonging to a deleted library.
    if (asset.libraryId && (await this.libraryRepository.get(asset.libraryId, true))?.deletedAt) {
      return JobStatus.Skipped;
    }
    if (replacementSidecar) {
      await this.storageRepository.unlink(`${replacementSidecar}.bak`);
    }
    await this.eventRepository.emit('AssetMetadataExtracted', {
      assetId: id,
      userId: asset.ownerId,
      source,
      firstExtraction,
    });
    return JobStatus.Success;
  }

  // --------------------------------------------------------------------------
  // Live Photos & Sidecar Discovery / Writing
  // --------------------------------------------------------------------------

  private async linkLivePhotos(
    asset: {
      id: string;
      type: AssetType;
      ownerId: string;
      libraryId: string | null;
      livePhotoVideoId: string | null;
    },
    exifInfo: Insertable<AssetExifTable>,
  ): Promise<void> {
    if (!exifInfo.livePhotoCID) {
      return;
    }

    await lockLivePhotoPairing(asset.ownerId, exifInfo.livePhotoCID);
    const otherType = asset.type === AssetType.Video ? AssetType.Image : AssetType.Video;
    const match = await this.assetRepository.findLivePhotoMatch({
      livePhotoCID: exifInfo.livePhotoCID,
      ownerId: asset.ownerId,
      libraryId: asset.libraryId,
      otherAssetId: asset.id,
      type: otherType,
    });
    if (!match) {
      return;
    }

    const [photoAsset, motionAsset] = asset.type === AssetType.Image ? [asset, match] : [match, asset];
    if (photoAsset.livePhotoVideoId && photoAsset.livePhotoVideoId !== motionAsset.id) {
      return;
    }
    await this.assetRepository.update({ id: photoAsset.id, livePhotoVideoId: motionAsset.id });
    await this.assetRepository.update({ id: motionAsset.id, visibility: AssetVisibility.Hidden });
    await this.albumRepository.removeAssetsFromAll([motionAsset.id]);
    await afterJobCommit(() =>
      this.eventRepository.emit('AssetHide', { assetId: motionAsset.id, userId: motionAsset.ownerId }),
    );
  }

  private isOrientationSidewards(orientation: ExifOrientation | number): boolean {
    return SIDEWARDS_ORIENTATIONS.has(orientation);
  }

  @OnJob({ name: JobName.SidecarQueueAll, queue: QueueName.Sidecar })
  async handleQueueSidecar({ force }: JobOf<JobName.SidecarQueueAll>): Promise<JobStatus> {
    await this.jobRepository.queueSelection(JobName.SidecarCheck, this.assetJobRepository.selectionForSidecar(force));
    return JobStatus.Success;
  }

  @OnJob({ name: JobName.SidecarCheck, queue: QueueName.Sidecar })
  async handleSidecarCheck({ id }: JobOf<JobName.SidecarCheck>): Promise<JobStatus | undefined> {
    const asset = await this.assetJobRepository.getForSidecarCheckJob(id);
    if (!asset) {
      return;
    }

    let sidecarPath: string | null = null;
    const candidates = await this.getSidecarCandidates(asset);
    for (const candidate of candidates) {
      if (await this.storageRepository.checkFileExists(candidate, constants.R_OK)) {
        sidecarPath = candidate;
        break;
      }
    }

    const { sidecarFile } = getAssetFiles(asset.files);
    const isChanged = sidecarPath !== sidecarFile?.path;

    // Only drop an existing sidecar on explicit ENOENT/ENOTDIR; transient I/O or offline mounts keep the record.
    if (isChanged && sidecarFile?.path && candidates.includes(sidecarFile.path)) {
      const isGone = await this.storageRepository
        .stat(sidecarFile.path)
        .then(() => false)
        .catch((error: NodeJS.ErrnoException) => error?.code === 'ENOENT' || error?.code === 'ENOTDIR');
      if (!isGone) {
        this.logger.warn(`Keeping sidecar ${sidecarFile.path} of asset ${asset.id}: it cannot be read right now`);
        return JobStatus.Skipped;
      }
    }

    if (sidecarFile?.path || sidecarPath) {
      this.logger.debug(
        `Sidecar check found old=${sidecarFile?.path}, new=${sidecarPath} will ${isChanged ? 'update' : 'do nothing for'} asset ${asset.id}: ${asset.originalPath}`,
      );
    } else {
      this.logger.verbose(`No sidecars found for asset ${asset.id}: ${asset.originalPath}`);
    }

    if (!isChanged) {
      if (sidecarFile?.path) {
        await this.jobRepository.queue({ name: JobName.DevelopImport, data: { id: asset.id } });
      }
      return JobStatus.Skipped;
    }

    await (sidecarPath === null
      ? this.assetRepository.deleteFile({ assetId: asset.id, type: AssetFileType.Sidecar })
      : this.assetRepository.upsertFile({ assetId: asset.id, type: AssetFileType.Sidecar, path: sidecarPath }));
    if (sidecarPath) {
      await this.jobRepository.queue({ name: JobName.DevelopImport, data: { id: asset.id } });
    }

    return JobStatus.Success;
  }

  @OnEvent({ name: 'AssetTag' })
  async handleTagAsset({ assetId }: ArgOf<'AssetTag'>) {
    await this.jobRepository.queue({ name: JobName.SidecarWrite, data: { id: assetId } });
  }

  @OnEvent({ name: 'AssetUntag' })
  async handleUntagAsset({ assetId }: ArgOf<'AssetUntag'>) {
    await this.jobRepository.queue({ name: JobName.SidecarWrite, data: { id: assetId } });
  }

  @OnJob({ name: JobName.SidecarWrite, queue: QueueName.Sidecar })
  async handleSidecarWrite(job: JobOf<JobName.SidecarWrite>): Promise<JobStatus> {
    if (job.facesOnly && (await this.getConfig({ withCache: true })).metadata.faces.write === false) {
      return JobStatus.Skipped;
    }
    const status = await this.databaseRepository.withAssetSidecarSessionLock(job.id, (kysely) =>
      this.writeSidecar(job, kysely),
    );
    if (status === JobStatus.Success) {
      // FL-721: re-seal rewritten sidecars for Locked items.
      await this.queueLockedSeal([job.id]);
    }
    return status;
  }

  /** Runs on the sidecar lock's dedicated connection so DB reads and writes serialize per asset. */
  private async writeSidecar(job: JobOf<JobName.SidecarWrite>, kysely: Kysely<DB>): Promise<JobStatus> {
    const { id } = job;
    const asset = await this.assetJobRepository.getForSidecarWriteJob(id, kysely);
    if (!asset) {
      return (await this.assetJobRepository.getForSidecarCheckJob(id, kysely))
        ? jobFailed(PHOTO_NOT_READY)
        : JobStatus.Skipped;
    }

    const faceData = job.facesOnly ? await this.assetJobRepository.getForSidecarFaces(id, kysely) : undefined;
    if (job.facesOnly && !faceData) {
      return JobStatus.Skipped;
    }
    const lockedProperties = job.facesOnly
      ? []
      : await this.assetJobRepository.getLockedPropertiesForMetadataExtraction(id, kysely);

    const { sidecarFile } = getAssetFiles(asset.files);
    // FL-2140: read-only library assets store managed sidecars under the user's upload folder.
    const sidecarPath =
      sidecarFile?.path &&
      (!asset.libraryReadOnly ||
        isPathWithin(StorageCore.getFolderLocation(StorageFolder.Upload, asset.ownerId), sidecarFile.path)) &&
      (await this.canUseExistingSidecarPath(asset, sidecarFile.path, kysely))
        ? sidecarFile.path
        : await this.getSidecarWritePath(asset, kysely);

    const sharesOriginal =
      !!asset.physicalOriginalFileId &&
      !(await this.physicalFileRepository.isOriginalCanonical(asset.id, asset.physicalOriginalFileId, kysely));

    const exif = this.buildSidecarExifTags(asset, lockedProperties, sharesOriginal);

    const copySource =
      asset.libraryReadOnly &&
      sidecarFile?.path &&
      sidecarFile.path !== sidecarPath &&
      (await this.canUseExistingSidecarPath(asset, sidecarFile.path, kysely))
        ? sidecarFile.path
        : undefined;

    const tagsToWrite = faceData
      ? await this.getSidecarFaceTags(faceData.faces, asset, copySource ?? sidecarPath)
      : exif;
    if (!tagsToWrite || Object.keys(tagsToWrite).length === 0) {
      return JobStatus.Skipped;
    }

    this.storageCore.ensureFolders(sidecarPath);
    if (copySource) {
      await this.storageRepository.copyFile(copySource, sidecarPath);
    }
    // FL-721: edit sealed sidecars via a plain copy; re-sealing happens after lock release.
    await rewriteThroughPlainCopy(sidecarPath, async (path) =>
      this.metadataRepository.writeTags(path, {
        ...tagsToWrite,
        ...(await this.getMovedAltitudeTags(path, tagsToWrite)),
      }),
    );

    if (!sidecarFile || sidecarFile.path !== sidecarPath) {
      await this.assetRepository.upsertFile({ assetId: id, type: AssetFileType.Sidecar, path: sidecarPath }, kysely);
    }

    if (job.facesOnly) {
      return JobStatus.Success;
    }

    const keptLocked = this.resolveKeptLockedProperties(lockedProperties, asset, job.releaseDateLock);
    const unlocked = await this.assetRepository.unlockProperties(
      asset.id,
      lockedProperties.filter((property) => !keptLocked.has(property)),
      kysely,
      asset.exifInfo.updateId,
    );
    if (unlocked === false) {
      // Edited while the file was being written: the locks stay, so the newer values are written too, not read over.
      await this.jobRepository.queue({ name: JobName.SidecarWrite, data: job });
    }

    return JobStatus.Success;
  }

  private buildSidecarExifTags(
    asset: NonNullable<Awaited<ReturnType<AssetJobRepository['getForSidecarWriteJob']>>>,
    lockedProperties: string[],
    sharesOriginal: boolean,
  ): Partial<SidecarTags> {
    const lockedSet = new Set(lockedProperties);
    const values = {
      description: asset.exifInfo.description,
      title: asset.exifInfo.title,
      artist: asset.exifInfo.artist,
      copyright: asset.exifInfo.copyright,
      dateTimeOriginal: asset.exifInfo.dateTimeOriginal,
      latitude: asset.exifInfo.latitude,
      longitude: asset.exifInfo.longitude,
      rating: asset.exifInfo.rating ?? 0,
      tags: asset.exifInfo.tags,
      timeZone: asset.exifInfo.timeZone,
    };
    const { description, title, artist, copyright, dateTimeOriginal, latitude, longitude, rating, tags, timeZone } =
      sharesOriginal ? values : pick(values, lockedProperties);

    const sidecarTimeZone = timeZone ?? asset.exifInfo.timeZone;
    return omitBy(
      <SidecarTags>{
        Description: description,
        ImageDescription: description,
        'XMP-dc:Title': title ?? (lockedSet.has('title') ? null : undefined),
        'XMP-dc:Creator': artist ?? (lockedSet.has('artist') ? null : undefined),
        'XMP-dc:Rights': copyright ?? (lockedSet.has('copyright') ? null : undefined),
        'XMP-tiff:Artist': artist ?? (lockedSet.has('artist') ? null : undefined),
        'XMP-tiff:Copyright': copyright ?? (lockedSet.has('copyright') ? null : undefined),
        DateTimeOriginal: dateTimeOriginal
          ? sidecarTimeZone
            ? mergeTimeZone(dateTimeOriginal, sidecarTimeZone)?.toISO()
            : asset.localDateTime.toISOString().slice(0, -1)
          : undefined,
        GPSLatitude: latitude,
        GPSLongitude: longitude,
        Rating: rating,
        TagsList: tags,
      },
      isUndefined,
    );
  }

  private resolveKeptLockedProperties(
    lockedProperties: string[],
    asset: NonNullable<Awaited<ReturnType<AssetJobRepository['getForSidecarWriteJob']>>>,
    releaseDateLock: JobOf<JobName.SidecarWrite>['releaseDateLock'],
  ): Set<string> {
    // FL-36 / FL-51 / LIB-02 / FL-1299: retain locks on fields sidecars cannot represent losslessly.
    const locationRemoved =
      lockedProperties.includes('latitude') && asset.exifInfo.latitude === null && asset.exifInfo.longitude === null;
    const released = releaseDateLock === true ? ['timeZone', 'dateTimeOriginal'] : releaseDateLock || [];
    return new Set<string>([
      ...placeProperties,
      'title',
      'artist',
      'copyright',
      'tags',
      ...['timeZone', 'dateTimeOriginal'].filter((property) => !released.includes(property)),
      ...(locationRemoved ? ['latitude', 'longitude'] : []),
    ]);
  }

  private async getSidecarFaceTags(
    faces: SidecarFace[],
    asset: { originalPath: string; exifInfo: Pick<AssetExifTable, 'exifImageWidth' | 'exifImageHeight'> },
    path: string,
  ): Promise<SidecarTags | undefined> {
    const previous = (await this.storageRepository.checkFileExists(path))
      ? await withPlainCopy(path, (plain) => this.metadataRepository.readTags(plain))
      : undefined;
    const named = faces.filter((face) => isNamedFace(face));
    if (named.length === 0 && !previous?.RegionInfo && !previous?.PersonInImage) {
      return;
    }

    const faceRegions =
      named.length > 0
        ? this.sidecarFaceRegions(
            named,
            asset.exifInfo,
            await this.getFaceImportOrientation(asset.originalPath, previous),
          )
        : undefined;

    // Preserve non-face MWG regions written by third-party editors.
    const otherRegions = (previous?.RegionInfo?.RegionList ?? []).filter((region) => !isFaceRegion(region.Type));
    const dimensions =
      otherRegions.length > 0
        ? previous?.RegionInfo?.AppliedToDimensions
        : (faceRegions ?? previous?.RegionInfo)?.AppliedToDimensions;
    const regions = [...otherRegions, ...(faceRegions?.RegionList ?? [])];
    const names = [...new Set(faceRegions?.RegionList.flatMap(({ Name }) => (Name ? [Name] : [])))];

    return {
      // Keep AppliedToDimensions even when clearing the last face so the sidecar shadows embedded regions.
      'XMP-mwg-rs:RegionInfo': dimensions ? { AppliedToDimensions: dimensions, RegionList: regions } : null,
      'XMP-iptcExt:PersonInImage': names.length > 0 ? names : null,
    };
  }

  /**
   * Computes the orientation `getExifTags` will apply when reading the sidecar back so written MWG
   * face coordinates round-trip without drift.
   */
  private async getFaceImportOrientation(
    originalPath: string,
    sidecarTags: ImmichTags | undefined,
  ): Promise<ExifOrientation | undefined> {
    if (sidecarTags?.Orientation !== undefined) {
      return Number(sidecarTags.Orientation) as ExifOrientation;
    }
    const mediaTags = await withPlainCopy(originalPath, (path) => this.metadataRepository.readTags(path));
    if (mimeTypes.isHeifImage(originalPath)) {
      return this.getHeifOrientation(mediaTags) ?? undefined;
    }
    return mediaTags.Orientation === undefined ? undefined : (Number(mediaTags.Orientation) as ExifOrientation);
  }

  private sidecarFaceRegions(
    faces: SidecarFace[],
    exif: Pick<AssetExifTable, 'exifImageWidth' | 'exifImageHeight'>,
    orientation: ExifOrientation | undefined,
  ): ImmichTags['RegionInfo'] {
    const [first] = faces;
    const sidewards = orientation !== undefined && this.isOrientationSidewards(orientation);
    const rawWidth = exif.exifImageWidth || (sidewards ? first.imageHeight : first.imageWidth);
    const rawHeight = exif.exifImageHeight || (sidewards ? first.imageWidth : first.imageHeight);
    const regions: ImmichTagsWithFaces['RegionInfo'] = {
      AppliedToDimensions: { W: sidewards ? rawHeight : rawWidth, H: sidewards ? rawWidth : rawHeight, Unit: 'pixel' },
      RegionList: faces.flatMap((face) => {
        const box = fractionBox(face);
        if (!box || !face.person) {
          return [];
        }
        return [
          {
            Type: 'Face',
            Name: face.person.name,
            Area: {
              X: box.x + box.width / 2,
              Y: box.y + box.height / 2,
              W: box.width,
              H: box.height,
              Unit: 'normalized',
            },
          },
        ];
      }),
    };

    // Stored boxes follow displayed orientation; XMP MWG regions use unrotated image coordinates.
    const inverse =
      orientation === ExifOrientation.Rotate90CW
        ? ExifOrientation.Rotate270CW
        : orientation === ExifOrientation.Rotate270CW
          ? ExifOrientation.Rotate90CW
          : orientation;
    const oriented = this.orientRegionInfo(regions, inverse);
    const round = (value: string | number) => Math.round(Number(value) * 1e6) / 1e6;
    return {
      ...oriented,
      RegionList: oriented.RegionList.map((region) => ({
        ...region,
        Area: {
          ...region.Area,
          X: round(region.Area.X),
          Y: round(region.Area.Y),
          W: round(region.Area.W),
          H: round(region.Area.H),
        },
      })),
    };
  }

  private async getSidecarWritePath(
    asset: {
      id: string;
      ownerId: string;
      originalPath: string;
      physicalOriginalFileId?: string | null;
      libraryReadOnly: boolean | null;
    },
    kysely?: Kysely<DB>,
  ) {
    if (asset.libraryReadOnly) {
      return StorageCore.getNestedPath(StorageFolder.Upload, asset.ownerId, `${asset.id}.xmp`);
    }
    if (!asset.physicalOriginalFileId) {
      return `${asset.originalPath}.xmp`;
    }
    const isCanonical = await this.physicalFileRepository.isOriginalCanonical(
      asset.id,
      asset.physicalOriginalFileId,
      kysely,
    );
    return isCanonical
      ? `${asset.originalPath}.xmp`
      : StorageCore.getNestedPath(StorageFolder.Upload, asset.ownerId, `${asset.id}.xmp`);
  }

  private async canUseExistingSidecarPath(
    asset: { id: string; originalPath: string; physicalOriginalFileId?: string | null },
    path: string,
    kysely?: Kysely<DB>,
  ) {
    if (!asset.physicalOriginalFileId) {
      return true;
    }
    if (await this.physicalFileRepository.isOriginalCanonical(asset.id, asset.physicalOriginalFileId, kysely)) {
      return true;
    }
    return !this.getOriginalPathSidecarCandidates(asset.originalPath).includes(path);
  }

  private async getSidecarCandidates({
    files,
    id,
    ownerId,
    originalPath,
    physicalOriginalFileId,
  }: {
    files: AssetFile[];
    id: string;
    ownerId: string;
    originalPath: string;
    physicalOriginalFileId?: string | null;
  }) {
    const candidates: string[] = [];
    const { sidecarFile } = getAssetFiles(files);

    if (
      sidecarFile?.path &&
      (await this.canUseExistingSidecarPath({ id, originalPath, physicalOriginalFileId }, sidecarFile.path))
    ) {
      candidates.push(sidecarFile.path);
    }

    if (physicalOriginalFileId) {
      const isCanonical = await this.physicalFileRepository.isOriginalCanonical(id, physicalOriginalFileId);
      if (!isCanonical) {
        candidates.push(StorageCore.getNestedPath(StorageFolder.Upload, ownerId, `${id}.xmp`));
        return candidates;
      }
    }

    candidates.push(...this.getOriginalPathSidecarCandidates(originalPath));
    return candidates;
  }

  private getOriginalPathSidecarCandidates(originalPath: string) {
    const assetPath = parse(originalPath);
    return [`${originalPath}.xmp`, `${join(assetPath.dir, assetPath.name)}.xmp`];
  }

  // --------------------------------------------------------------------------
  // EXIF, Video, Tag, Motion Photo & Face Parsing Helpers
  // --------------------------------------------------------------------------

  private getImageDimensions(exifTags: ImmichTags): { width?: number; height?: number } {
    // Prefer ImageSize over ImageWidth/ImageHeight so RAW formats report full sensor dimensions.
    let [width, height] =
      exifTags.ImageSize?.toString()
        ?.split('x')
        ?.map((dim) => Number.parseInt(dim) || undefined) ?? [];
    if (!width || !height) {
      [width, height] = [exifTags.ImageWidth, exifTags.ImageHeight];
    }
    return { width, height };
  }

  private async getExifTags(asset: { originalPath: string; files: AssetFile[]; type: AssetType }) {
    const { sidecarFile } = getAssetFiles(asset.files);
    const shouldProbe = asset.type === AssetType.Video || asset.originalPath.toLowerCase().endsWith('.gif');

    const [mediaTags, sidecarTags, videoResult] = await Promise.all([
      this.metadataRepository.readTags(asset.originalPath),
      // FL-721: read sealed sidecars via a plain copy
      sidecarFile ? withPlainCopy(sidecarFile.path, (path) => this.metadataRepository.readTags(path)) : null,
      shouldProbe
        ? this.getVideoTags(asset.originalPath).catch((error) => {
            executionSignal()?.throwIfAborted();
            if (!mimeTypes.isCinemaRaw(asset.originalPath) || !isUndecodableError(error)) {
              throw error;
            }
            // FL-1357: cinema RAW without an FFmpeg decoder retains ExifTool metadata without failing.
            this.logger.debug(`No video details for cinema RAW ${asset.originalPath}: ${error}`);
            return null;
          })
        : null,
    ]);

    const cameraEvidence = resolveCameraIdentification(mediaTags, sidecarTags);
    const originalTags = { ...mediaTags };

    // Prefer capture dates and derived time-zone fields from the sidecar when present.
    if (sidecarTags && firstDateTime(sidecarTags)?.dateTime) {
      for (const tag of EXIF_DATE_TAGS) {
        delete mediaTags[tag];
      }
      for (const tag of EXIF_TIMEZONE_FIELDS) {
        delete mediaTags[tag];
      }
    }

    this.dropMovedAltitude(mediaTags, sidecarTags);

    // Prefer probed duration for video/GIF and strip spurious durations on static images.
    if (videoResult || (!shouldProbe && !mimeTypes.isPossiblyAnimatedImage(asset.originalPath))) {
      delete mediaTags.Duration;
    }
    delete sidecarTags?.Duration;

    // For HEIF containers, derive orientation from QuickTime irot (`Rotation`) rather than EXIF Orientation.
    if (mimeTypes.isHeifImage(asset.originalPath)) {
      const orientation = this.getHeifOrientation(mediaTags);
      if (orientation === null) {
        delete mediaTags.Orientation;
      } else {
        mediaTags.Orientation = orientation;
      }
    }

    const sidecarDefinesTags = !!sidecarTags && SIDECAR_TAG_FIELDS.some((name) => name in sidecarTags);
    return {
      tags: {
        ...mediaTags,
        ...videoResult?.tags,
        ...sidecarTags,
        ...(sidecarDefinesTags && { TagsList: this.getTagList(sidecarTags) }),
      },
      originalTags,
      cameraEvidence,
      audio: videoResult?.audio,
      video: videoResult?.video,
      packets: videoResult?.packets,
      format: videoResult?.format ?? null,
      videoStreams: videoResult?.videoStreams ?? [],
      dataStreams: videoResult?.dataStreams ?? [],
    };
  }

  /** FL-968: reads initial GPS coordinates from an adjacent DJI `.SRT` telemetry sidecar when absent in video metadata. */
  private async applyDjiSrtLocation(asset: { originalPath: string; originalFileName: string }, exifTags: ImmichTags) {
    const isDji = /dji/i.test(exifTags.Make ?? '') || /^dji_/i.test(asset.originalFileName);
    if (!isDji) {
      return;
    }
    for (const candidate of getDjiSrtCandidates(asset.originalPath)) {
      if (!(await this.storageRepository.checkFileExists(candidate, constants.R_OK))) {
        continue;
      }
      try {
        const buffer = await this.storageRepository.readFile(candidate, {
          buffer: Buffer.alloc(DJI_SRT_READ_BYTES),
          position: 0,
          length: DJI_SRT_READ_BYTES,
        });
        const location = parseDjiSrtLocation(buffer.toString('utf8'));
        if (location) {
          exifTags.GPSLatitude = location.latitude;
          exifTags.GPSLongitude = location.longitude;
        }
      } catch (error) {
        this.logger.warn(`Unable to read DJI telemetry ${candidate}: ${error}`);
      }
      return;
    }
  }

  private getTagList(exifTags: ImmichTags): string[] {
    if (exifTags.TagsList) {
      return exifTags.TagsList.map(String);
    }
    if (exifTags.HierarchicalSubject) {
      return exifTags.HierarchicalSubject.map((tag) => {
        if (typeof tag === 'number') {
          return String(tag);
        }
        let converted = '';
        let start = 0;
        for (let index = 0; index < tag.length; index++) {
          const separator = tag[index];
          if (separator === '|' || separator === '/') {
            converted += tag.slice(start, index) + (separator === '|' ? '/' : '|');
            start = index + 1;
          }
        }
        return converted + tag.slice(start);
      });
    }
    const keywords = exifTags.Subject ?? exifTags.Keywords;
    return keywords ? (Array.isArray(keywords) ? keywords : [keywords]).map(String) : [];
  }

  /** Applies extracted tags incrementally so API-added tags racing with extraction are preserved. */
  private async applyTagList({ id, ownerId }: { id: string; ownerId: string }, previousTags: string[]) {
    const asset = await this.assetRepository.getForMetadataExtractionTags(id);
    const tags = asset?.tags ?? [];
    const results = await upsertTags(this.tagRepository, { userId: ownerId, tags });

    const current = new Set(tags.map((tag) => normalizeTagValue(tag)));
    const dropped = [...new Set(previousTags.map((tag) => normalizeTagValue(tag)))].filter(
      (value) => value && !current.has(value),
    );
    await this.tagRepository.removeAssetTagValues(id, ownerId, dropped);
    await this.tagRepository.upsertAssetIds(results.map((tag) => ({ tagId: tag.id, assetId: id })));
  }

  private isMotionPhoto(asset: { type: AssetType }, tags: ImmichTags): boolean {
    return asset.type === AssetType.Image && !!(tags.MotionPhoto || tags.MicroVideo);
  }

  private async extractMotionPhotoVideoBytes(asset: Asset, tags: ImmichTags, stats: Stats): Promise<Buffer | null> {
    const hasMotionPhotoVideo = tags.MotionPhotoVideo;
    const hasEmbeddedVideoFile = tags.EmbeddedVideoType === 'MotionPhoto_Data' && tags.EmbeddedVideoFile;
    const directory = Array.isArray(tags.ContainerDirectory)
      ? (tags.ContainerDirectory as ContainerDirectoryItem[])
      : null;

    let length = 0;
    let padding = 0;
    if (tags.MotionPhoto && directory) {
      const motionEntry = directory.find((entry) => entry?.Item?.Semantic === 'MotionPhoto');
      if (motionEntry?.Item) {
        length = motionEntry.Item.Length ?? 0;
        padding = motionEntry.Item.Padding ?? 0;
      }
    }
    if (tags.MicroVideo && typeof tags.MicroVideoOffset === 'number') {
      length = tags.MicroVideoOffset;
    }

    if (!length && !hasEmbeddedVideoFile && !hasMotionPhotoVideo) {
      return null;
    }

    this.logger.debug(`Starting motion photo video extraction for asset ${asset.id}: ${asset.originalPath}`);

    try {
      // Samsung HEIC motion photos expose MotionPhotoVideo; JPEG uses EmbeddedVideoFile.
      if (hasMotionPhotoVideo) {
        return await this.metadataRepository.extractBinaryTag(asset.originalPath, 'MotionPhotoVideo');
      }
      if (hasEmbeddedVideoFile) {
        return await this.metadataRepository.extractBinaryTag(asset.originalPath, 'EmbeddedVideoFile');
      }

      const position = stats.size - length - padding;
      if (
        !Number.isSafeInteger(length) ||
        length < 0 ||
        !Number.isSafeInteger(padding) ||
        padding < 0 ||
        position < 0
      ) {
        throw new Error(`embedded video of ${length} bytes does not fit in a file of ${stats.size} bytes`);
      }
      return await this.storageRepository.readFile(asset.originalPath, {
        buffer: Buffer.alloc(length),
        position,
        length,
      });
    } catch (error) {
      // A damaged embedded video must not prevent saving metadata for the still image.
      this.logger.error(`Failed to extract motion video for ${asset.id}: ${asset.originalPath}: ${error}`);
      return null;
    }
  }

  private async applyMotionPhotos(asset: Asset, tags: ImmichTags, dates: Dates, stats: Stats) {
    const video = await this.extractMotionPhotoVideoBytes(asset, tags, stats);
    if (!video) {
      return;
    }

    try {
      const checksum = this.cryptoRepository.hashSha1(video);
      const existing = await this.assetRepository.getByChecksum({
        ownerId: asset.ownerId,
        libraryId: asset.libraryId ?? undefined,
        checksum,
      });
      // Shared-link uploads never link against an unrelated existing video owned by the library owner.
      const isOther = existing && existing.id !== asset.livePhotoVideoId;
      if (isOther && (await this.assetRepository.isSharedLinkUpload(asset.id))) {
        return;
      }
      if (existing) {
        if (!(await this.storageRepository.checkFileExists(existing.originalPath))) {
          if (!StorageCore.isAndroidMotionPath(existing.originalPath)) {
            this.logger.warn(`Motion video ${existing.id} for asset ${asset.id} is missing: ${existing.originalPath}`);
            return;
          }
          this.storageCore.ensureFolders(existing.originalPath);
          await this.storageRepository.createFile(existing.originalPath, video);
          this.logger.log(`Wrote motion photo video to ${existing.originalPath}`);
          if (existing.id === asset.livePhotoVideoId) {
            await this.jobRepository.queue({
              name: JobName.AssetExtractMetadata,
              data: { id: existing.id, source: 'motion-photo' },
            });
            return;
          }
        } else if (existing.id === asset.livePhotoVideoId) {
          return;
        }
      }

      const motionAssetId = this.cryptoRepository.randomUUID();
      const outputPath = attemptOutputPath(StorageCore.getAndroidMotionPath(asset, motionAssetId));
      this.storageCore.ensureFolders(outputPath);
      await this.storageRepository.createFile(outputPath, video);

      await publishJobResult(async () => {
        await assertPublicationSource(asset.id, asset.checksum);
        const checksumQuery = { ownerId: asset.ownerId, libraryId: asset.libraryId ?? undefined, checksum };
        let motionAsset = await this.assetRepository.getByChecksum(checksumQuery);
        const created = !motionAsset;

        if (
          motionAsset &&
          motionAsset.id !== asset.livePhotoVideoId &&
          (await this.assetRepository.isSharedLinkUpload(asset.id))
        ) {
          await this.jobRepository.queue({ name: JobName.FileDelete, data: { files: [outputPath] } });
          return;
        }

        if (!motionAsset) {
          motionAsset = await this.assetRepository.create({
            id: motionAssetId,
            libraryId: asset.libraryId,
            type: AssetType.Video,
            fileCreatedAt: dates.dateTimeOriginal,
            fileModifiedAt: stats.mtime,
            localDateTime: dates.localDateTime,
            checksum,
            checksumAlgorithm: ChecksumAlgorithm.sha1File,
            ownerId: asset.ownerId,
            originalPath: outputPath,
            originalFileName: `${parse(asset.originalFileName).name}.mp4`,
            visibility: AssetVisibility.Hidden,
          });
          if (!asset.isExternal) {
            await this.userRepository.updateUsage(asset.ownerId, video.byteLength);
          }
        }
        if (!created && motionAsset.originalPath !== outputPath) {
          await this.jobRepository.queue({ name: JobName.FileDelete, data: { files: [outputPath] } });
        }

        await this.assetRepository.update({ id: asset.id, livePhotoVideoId: motionAsset.id });
        await this.assetRepository.update({ id: motionAsset.id, visibility: AssetVisibility.Hidden });
        if (asset.livePhotoVideoId && asset.livePhotoVideoId !== motionAsset.id) {
          await this.jobRepository.queue({
            name: JobName.AssetDelete,
            data: { id: asset.livePhotoVideoId, deleteOnDisk: true },
          });
        }
        await this.jobRepository.queue({
          name: JobName.AssetExtractMetadata,
          data: { id: motionAsset.id, source: 'motion-photo' },
        });
      });
    } catch (error) {
      this.logger.error(`Motion extraction failed for asset ${asset.id}`);
      throw error;
    }
  }

  private hasTaggedFaces(tags: ImmichTags): tags is ImmichTagsWithFaces {
    return (
      tags.RegionInfo !== undefined && tags.RegionInfo.AppliedToDimensions && tags.RegionInfo.RegionList?.length > 0
    );
  }

  private orientRegionInfo(
    regionInfo: ImmichTagsWithFaces['RegionInfo'],
    orientation: ExifOrientation | undefined,
  ): ImmichTagsWithFaces['RegionInfo'] {
    if (orientation === undefined || orientation === ExifOrientation.Horizontal) {
      return regionInfo;
    }

    const isSidewards = this.isOrientationSidewards(orientation);
    const flipX = FLIP_X_ORIENTATIONS.has(orientation);
    const flipY = FLIP_Y_ORIENTATIONS.has(orientation);

    const adjustedAppliedToDimensions = isSidewards
      ? {
          ...regionInfo.AppliedToDimensions,
          W: regionInfo.AppliedToDimensions.H,
          H: regionInfo.AppliedToDimensions.W,
        }
      : regionInfo.AppliedToDimensions;

    const adjustedRegionList = regionInfo.RegionList.map((region) => {
      let X = Number(region.Area.X);
      let Y = Number(region.Area.Y);
      let W = Number(region.Area.W);
      let H = Number(region.Area.H);

      if (isSidewards) {
        [X, Y, W, H] = [Y, X, H, W];
      }
      if (flipX) {
        X = 1 - X;
      }
      if (flipY) {
        Y = 1 - Y;
      }
      return { ...region, Area: { ...region.Area, X, Y, W, H } };
    });

    return {
      ...regionInfo,
      AppliedToDimensions: adjustedAppliedToDimensions,
      RegionList: adjustedRegionList,
    };
  }

  private async applyTaggedFaces(
    asset: {
      id: string;
      ownerId: string;
      clusterGroupId: string;
      faces: MetadataExtractionAsset['faces'];
      originalPath: string;
      visibility: AssetVisibility;
      isLocked?: boolean | null;
    },
    tags: ImmichTags,
  ) {
    if (!tags.RegionInfo?.AppliedToDimensions || !tags.RegionInfo.RegionList?.length) {
      return;
    }

    const facesToAdd: (Insertable<AssetFaceTable> & { assetId: string })[] = [];
    const existingNames = await this.personRepository.getDistinctNames(asset.ownerId, { withHidden: true });
    const existingNameMap = new Map(
      existingNames.map(({ personGroupId, name }) => [name.toLowerCase(), personGroupId]),
    );
    const matchedFaces = new Set<string>();
    const missing: { name: string; ownerId: string; personGroupId: string; clusterGroupId: string }[] = [];
    const missingWithFaceAsset: { personGroupId: string; ownerId: string; faceAssetId: string }[] = [];

    const adjustedRegionInfo = this.orientRegionInfo(tags.RegionInfo, tags.Orientation);
    const imageWidth = adjustedRegionInfo.AppliedToDimensions.W;
    const imageHeight = adjustedRegionInfo.AppliedToDimensions.H;
    const lockedAsset = isLockedRow(asset);

    for (const region of adjustedRegionInfo.RegionList) {
      if (!region.Name || !isFaceRegion(region.Type)) {
        continue;
      }

      const loweredName = region.Name.toLowerCase();
      const X = Number(region.Area.X);
      const Y = Number(region.Area.Y);
      const W = Number(region.Area.W);
      const H = Number(region.Area.H);

      if (
        !Number.isFinite(X) ||
        !Number.isFinite(Y) ||
        !Number.isFinite(W) ||
        !Number.isFinite(H) ||
        W <= 0 ||
        H <= 0
      ) {
        continue;
      }

      const box = { x1: X - W / 2, y1: Y - H / 2, x2: X + W / 2, y2: Y + H / 2 };
      const existing = asset.faces.find(
        (face) => face.person?.name.toLowerCase() === loweredName && boxIou(box, normalizedBox(face)) > 0.8,
      );
      if (existing) {
        matchedFaces.add(existing.id);
        continue;
      }

      const personGroupId = existingNameMap.get(loweredName) || this.cryptoRepository.randomUUID();
      const face = {
        id: this.cryptoRepository.randomUUID(),
        personGroupId,
        assetId: asset.id,
        imageWidth,
        imageHeight,
        boundingBoxX1: Math.floor((X - W / 2) * imageWidth),
        boundingBoxY1: Math.floor((Y - H / 2) * imageHeight),
        boundingBoxX2: Math.floor((X + W / 2) * imageWidth),
        boundingBoxY2: Math.floor((Y + H / 2) * imageHeight),
        sourceType: SourceType.Exif,
      };

      facesToAdd.push(face);
      if (!existingNameMap.has(loweredName)) {
        existingNameMap.set(loweredName, personGroupId);
        missing.push({
          personGroupId,
          ownerId: asset.ownerId,
          clusterGroupId: asset.clusterGroupId,
          name: region.Name,
        });
        // FL-53: faces on Locked photos never become a person's cover thumbnail.
        if (!lockedAsset) {
          missingWithFaceAsset.push({ personGroupId, ownerId: asset.ownerId, faceAssetId: face.id });
        }
      }
    }

    if (missing.length > 0) {
      this.logger.debugFn(() => `Creating missing persons: ${missing.map((p) => `${p.name}/${p.personGroupId}`)}`);
      await this.personRepository.createGroups(
        missing.map((item) => ({ id: item.personGroupId, clusterGroupId: asset.clusterGroupId })),
      );
      await this.personRepository.createAll(
        missing.map(({ name, ownerId, personGroupId }) => ({ name, ownerId, personGroupId })),
      );
      await this.jobRepository.queueAll(
        missingWithFaceAsset.map(
          ({ personGroupId, ownerId }) =>
            ({ name: JobName.PersonGenerateThumbnail, data: { personGroupId, ownerId } }) as const,
        ),
      );
    }

    const facesToRemove = asset.faces
      .filter((face) => face.sourceType === SourceType.Exif && !matchedFaces.has(face.id))
      .map((face) => face.id);
    if (facesToRemove.length > 0) {
      this.logger.debug(`Removing ${facesToRemove.length} faces for asset ${asset.id}: ${asset.originalPath}`);
    }
    if (facesToAdd.length > 0) {
      this.logger.debug(
        `Creating ${facesToAdd.length} faces from metadata for asset ${asset.id}: ${asset.originalPath}`,
      );
    }

    if (facesToRemove.length > 0 || facesToAdd.length > 0) {
      await this.personRepository.refreshFaces(facesToAdd, facesToRemove);
    }
    if (missingWithFaceAsset.length > 0) {
      await this.personRepository.updateAll(missingWithFaceAsset);
    }
  }

  private getDates(
    asset: { id: string; originalPath: string; originalFileName: string; fileCreatedAt: Date },
    exifTags: ImmichTags,
    stats: Stats,
    lockedTimeZone?: string | null,
    storedTimeZone?: string | null,
    fromFileName = false,
  ) {
    const result = firstDateTime(exifTags);
    const dateTime = result?.dateTime;
    if (dateTime) {
      this.logger.verbose(
        `Date and time is ${dateTime} using exifTag ${result.tag} for asset ${asset.id}: ${asset.originalPath}`,
      );
    } else {
      this.logger.verbose(`No exif date time information found for asset ${asset.id}: ${asset.originalPath}`);
    }

    let timeZone = lockedTimeZone ?? exifTags.zone ?? null;
    if (timeZone === null && (dateTime?.rawValue?.endsWith('Z') || dateTime?.rawValue?.endsWith('+00:00'))) {
      timeZone = 'UTC+0';
    }

    if (timeZone) {
      this.logger.verbose(
        `Found timezone ${timeZone} via ${exifTags.zoneSource} for asset ${asset.id}: ${asset.originalPath}`,
      );
    } else {
      this.logger.debug(`No timezone information found for asset ${asset.id}: ${asset.originalPath}`);
    }

    const exifDateTime = dateTime?.toDateTime();
    let dateTimeOriginal: DateTime;
    let localDateTime: DateTime;
    let named: ReturnType<typeof dateFromFileName>;

    if (exifDateTime) {
      const zonedDateTime = dateTime?.hasZone ? exifDateTime : exifDateTime.setZone('UTC', { keepLocalTime: true });
      dateTimeOriginal = zonedDateTime.setZone(timeZone ?? 'UTC');
      localDateTime = dateTimeOriginal.setZone('UTC', { keepLocalTime: true });
    } else if (fromFileName && (named = dateFromFileName(asset.originalFileName))) {
      // FL-912: fall back to timestamp embedded in filename when EXIF lacks capture date.
      timeZone ??= storedTimeZone ?? null;
      const { instant, local } = namedDate(named, timeZone);
      this.logger.debug(`No exif date time found, using ${instant.toISOString()} from the name of asset ${asset.id}`);
      localDateTime = DateTime.fromJSDate(local, { zone: 'UTC' });
      dateTimeOriginal = DateTime.fromJSDate(instant);
    } else {
      const earliestDate = DateTime.fromMillis(
        Math.min(
          asset.fileCreatedAt.getTime(),
          stats.birthtimeMs ? Math.min(stats.mtimeMs, stats.birthtimeMs) : stats.mtime.getTime(),
        ),
      );
      this.logger.debug(
        `No exif date time found, falling back on ${earliestDate.toISO()}, earliest of file creation and modification for asset ${asset.id}: ${asset.originalPath}`,
      );
      // FL-698: interpret filesystem instants in the asset's known zone for localDateTime.
      timeZone ??= storedTimeZone ?? null;
      const zoned = timeZone ? earliestDate.setZone(timeZone) : undefined;
      dateTimeOriginal = earliestDate;
      localDateTime = zoned?.isValid ? zoned.setZone('UTC', { keepLocalTime: true }) : earliestDate;
    }

    this.logger.verbose(`Found local date time ${localDateTime.toISO()} for asset ${asset.id}: ${asset.originalPath}`);

    return {
      timeZone,
      localDateTime: localDateTime.toJSDate(),
      dateTimeOriginal: dateTimeOriginal.toJSDate(),
    };
  }

  /** FL-2092: resolves the display time zone for a locked instant from explicit file tags or GPS coordinates. */
  private getInstantTimeZone(
    originalTags: ImmichTags,
    place?: { GPSLatitude?: unknown; GPSLongitude?: unknown; latitude?: number | null; longitude?: number | null },
  ): string | undefined {
    if (originalTags.zone && !INFERRED_ZONE_SOURCES.has(originalTags.zoneSource ?? '')) {
      return originalTags.zone;
    }
    const GPSLatitude = Number(place?.latitude ?? place?.GPSLatitude ?? NaN);
    const GPSLongitude = Number(place?.longitude ?? place?.GPSLongitude ?? NaN);
    // eslint-disable-next-line import-x/no-named-as-default-member
    return this.hasGeo({ GPSLatitude, GPSLongitude }) ? geotz.find(GPSLatitude, GPSLongitude)[0] : undefined;
  }

  private hasGeo(tags: Pick<ImmichTags, 'GPSLatitude' | 'GPSLongitude'>) {
    const lat = Number(tags.GPSLatitude);
    const lng = Number(tags.GPSLongitude);
    return !Number.isNaN(lat) && !Number.isNaN(lng) && (lat !== 0 || lng !== 0);
  }

  /** A pin moved by hand is in the sidecar: the file's altitude and direction belong to where it was before. */
  private dropMovedAltitude(mediaTags: ImmichTags, sidecarTags: ImmichTags | null) {
    if (sidecarTags && this.hasGeo(sidecarTags) && !this.isSamePosition(sidecarTags, mediaTags)) {
      for (const tag of MOVED_WITH_POSITION) {
        delete mediaTags[tag];
      }
    }
  }

  /** FL-2502: what to clear in a sidecar whose position is moved or removed: other software's values of the old place. */
  private async getMovedAltitudeTags(path: string, tags: SidecarTags): Promise<SidecarTags | undefined> {
    if (!('GPSLatitude' in tags || 'GPSLongitude' in tags) || !(await this.storageRepository.checkFileExists(path))) {
      return;
    }
    const before = await this.metadataRepository.readTags(path);
    const after = { ...before, ...tags } as ImmichTags;
    const isKept = this.hasGeo(before) ? this.isSamePosition(before, after) : !this.hasGeo(after);
    // the prefix makes null remove the tag (see `writeTags`)
    return isKept ? undefined : Object.fromEntries(MOVED_WITH_POSITION.map((tag) => [`XMP-exif:${tag}`, null]));
  }

  private isSamePosition(a: ImmichTags, b: ImmichTags) {
    return (['GPSLatitude', 'GPSLongitude'] as const).every(
      (tag) => Math.abs(Number(a[tag]) - Number(b[tag])) < SAME_POSITION_DEGREES,
    );
  }

  private getAutoStackId(tags: ImmichTags | null): string | null {
    if (!tags) {
      return null;
    }
    return tags.BurstID ?? tags.BurstUUID ?? tags.CameraBurstID ?? tags.MediaUniqueID ?? null;
  }

  private getBitsPerSample(tags: ImmichTags): number | null {
    const bitDepthTags = [
      tags.BitsPerSample,
      tags.ComponentBitDepth,
      tags.ImagePixelDepth,
      tags.BitDepth,
      tags.ColorBitDepth,
    ].map((tag) => (typeof tag === 'string' ? Number.parseInt(tag) : tag));

    let bitsPerSample = validate(bitDepthTags.find((tag) => typeof tag === 'number' && !Number.isNaN(tag)));
    if (bitsPerSample && bitsPerSample >= 24 && bitsPerSample % 3 === 0) {
      bitsPerSample /= 3;
    }
    return bitsPerSample;
  }

  private getDuration(tags: ImmichTags): number | null {
    const duration = tags.Duration;
    // eslint-disable-next-line unicorn/prefer-number-coercion
    const seconds = typeof duration === 'number' ? duration : Number.parseFloat(duration as string);
    if (!Number.isFinite(seconds) || seconds < 0) {
      return null;
    }
    const milliseconds = Math.round(Duration.fromObject({ seconds }).toMillis());
    return milliseconds <= POSTGRES_INT_MAX ? milliseconds : null;
  }

  /** Probes displayed dimensions for an imported edited video, returning undefined if absent or unreadable. */
  private async getEditedVideoSize(id: string): Promise<{ path: string; width: number; height: number } | undefined> {
    const path = (await this.assetRepository.getForVideo(id))?.editedVideoPath;
    if (!path) {
      return;
    }
    try {
      const [video] = (await this.mediaRepository.probe(path)).videoStreams;
      if (!video?.width || !video?.height) {
        return;
      }
      const sidewards = Math.abs(video.rotation ?? 0) % 180 === 90;
      return sidewards
        ? { path, width: video.height, height: video.width }
        : { path, width: video.width, height: video.height };
    } catch (error) {
      this.logger.warn(`Could not read the edited video of asset ${id}; keeping its stored size: ${error}`);
      return;
    }
  }

  private async getVideoTags(originalPath: string) {
    const { videoStreams, audioStreams, format, dataStreams = [] } = await this.mediaRepository.probe(originalPath);
    const video = videoStreams[0];
    const audio = audioStreams[0];
    let packets = null;

    if (video?.timeBase) {
      try {
        packets = await this.mediaRepository.probePackets(originalPath, video.index);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
          this.logger.warn(`Skipping packet scan for ${originalPath}: ffprobe stdout maxBuffer exceeded`);
        } else {
          throw error;
        }
      }
    }

    const tags: Pick<ImmichTags, 'Duration' | 'Orientation' | 'ImageWidth' | 'ImageHeight'> = {};
    if (video) {
      if (video.width) {
        tags.ImageWidth = video.width;
      }
      if (video.height) {
        tags.ImageHeight = video.height;
      }
      const orientation = video.rotation === undefined ? undefined : VIDEO_ROTATION_TO_ORIENTATION[video.rotation];
      if (orientation !== undefined) {
        tags.Orientation = orientation;
      }
    }
    if (format.duration) {
      tags.Duration = format.duration;
    }

    return { tags, audio, video, packets, format, videoStreams, dataStreams };
  }

  private getHeifOrientation(exifTags: ImmichTags): ExifOrientation | null {
    const rotation = typeof exifTags.Rotation === 'number' ? exifTags.Rotation : undefined;
    return rotation === undefined ? null : (HEIF_ROTATION_TO_ORIENTATION[rotation] ?? null);
  }
}
