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
import type { JobOf } from 'src/types.js';
import {
  CONTENT_CREDENTIALS_BACKFILL_PAUSE_MS,
  CONTENT_CREDENTIALS_BACKFILL_SLICE,
  LANDMARK_ICON_PACK,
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
import { ReverseGeocodeResult } from 'src/repositories/map.repository.js';
import { ImmichTags, SidecarTags } from 'src/repositories/metadata.repository.js';
import { DB } from 'src/schema/index.js';
import { AssetExifTable } from 'src/schema/tables/asset-exif.table.js';
import { AssetFaceTable } from 'src/schema/tables/asset-face.table.js';
import { BaseService } from 'src/services/base.service.js';
import { getAssetFiles } from 'src/utils/asset.util.js';
import { AUTO_STACK_VERSION } from 'src/utils/auto-stack.js';
import { resolveCameraIdentification } from 'src/utils/camera-identification.js';
import { PHOTOGRAPHY_INTAKE_CREDITS_KEY, captureDetails } from 'src/utils/capture-details.js';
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
import { rewriteThroughPlainCopy, withPlainCopy } from 'src/utils/locked-read.js';
import { isLockedRow } from 'src/utils/locked.js';
import { isUndecodableError } from 'src/utils/media-decode.js';
import { isPathWithin } from 'src/utils/media-health-roots.js';
import { detectMediaKinds } from 'src/utils/media-kinds.js';
import { mimeTypes } from 'src/utils/mime-types.js';
import { isFaceImportEnabled } from 'src/utils/misc.js';
import { isHeavyWorkWindow, nextOvernightStart } from 'src/utils/overnight.js';
import { photoGpsAccuracy } from 'src/utils/photo-locations.js';
import { getPreferences } from 'src/utils/preferences.js';
import { serverTimeZone } from 'src/utils/server-time-zone.js';
import { normalizeTagValue, upsertTags } from 'src/utils/tag.js';
import { detectVideoProjection, isStitchedVideoProjection, planVideoStitch } from 'src/utils/video-360.js';

/** FL-1284: videos the nightly capture-kind rescan reads per night. */
const MEDIA_KIND_RESCAN_BATCH = 2000;

/** Where exiftool-vendored got a zone the file does not record: its GPS position, or videos being UTC by default. */
const INFERRED_ZONE_SOURCES = new Set(['GeolocationTimeZone', 'GPSLatitude/GPSLongitude', 'defaultVideosToUTC']);

const POSTGRES_INT_MAX = 2_147_483_647;
const POSTGRES_INT_MIN = -2_147_483_648;

/** look for a date from these tags (in order) */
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
  // Undocumented, non-standard tag from insta360 in xmp.GPano namespace
  'SourceImageCreateTime' as keyof ImmichTags,
];

export function firstDateTime(tags: ImmichTags) {
  for (const tag of EXIF_DATE_TAGS) {
    const tagValue = tags?.[tag];

    if (tagValue instanceof ExifDateTime) {
      return {
        tag,
        dateTime: tagValue,
      };
    }

    if (typeof tagValue !== 'string') {
      continue;
    }

    const exifDateTime = ExifDateTime.fromEXIF(tagValue);
    if (exifDateTime) {
      return {
        tag,
        dateTime: exifDateTime,
      };
    }
  }
}

type SidecarFace = NonNullable<Awaited<ReturnType<AssetJobRepository['getForSidecarFaces']>>>['faces'][number];

/** A face the sidecar names: placed, and on a named person who is not hidden. */
const isNamedFace = (face: SidecarFace) => !!fractionBox(face) && !!face.person?.name.trim() && !face.person.isHidden;

/** MWG region types are case-insensitive in practice: some tools write `face`. A region without a type counts as a face. */
const isFaceRegion = (type?: string) => !type || type.toLowerCase() === 'face';

const validate = <T>(value: T): NonNullable<T> | null => {
  // handle lists of numbers
  if (Array.isArray(value)) {
    value = value[0];
  }

  if (typeof value === 'string') {
    // string means a failure to parse a number, throw out result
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
  // reutilizes the validate function
  const val = validate(value);

  // check if the value is within the range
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

type ImmichTagsWithFaces = ImmichTags & { RegionInfo: NonNullable<ImmichTags['RegionInfo']> };

type Dates = {
  dateTimeOriginal: Date;
  localDateTime: Date;
};

@Injectable()
export class MetadataService extends BaseService {
  @Inject(ContentCredentialRepository)
  private contentCredentialRepository?: ContentCredentialRepository;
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
  onConfigUpdate({ newConfig }: ArgOf<'ConfigUpdate'>) {
    this.metadataRepository.setMaxConcurrency(newConfig.job.metadataExtraction.concurrency);
  }

  private async init() {
    this.logger.log('Initializing metadata service');

    try {
      const imported = await this.databaseRepository.withLock(DatabaseLock.GeodataImport, async () => {
        await this.jobRepository.pause(QueueName.MetadataExtraction);
        try {
          return await this.mapRepository.init();
        } finally {
          // The pause is stored in the database: a failed start must not leave details detection paused for good.
          await this.jobRepository.resume(QueueName.MetadataExtraction);
        }
      });
      if (imported) {
        await this.jobRepository.queue({ name: JobName.LandmarkMatchAll });
      } else {
        // FL-402: nothing to re-match, so the place data is complete (also clears a flag a crash left behind)
        await this.mapRepository.setPlacesRestoring(false);
        await this.queueLandmarkInference();
      }
      // Not awaited: a download of tens of megabytes must not hold up the worker's start.
      void this.syncLandmarkIcons();
      void this.syncPlaceNames();
      await this.queuePlaceNameBackfill();
      await this.queueContentCredentialsBackfill();

      this.logger.log(`Initialized local reverse geocoder`);
    } catch (error: Error | any) {
      this.logger.error(`Unable to initialize reverse geocoding: ${error}`, error?.stack);
      throw new Error('Metadata service init failed', { cause: error });
    }
  }

  /**
   * Fetches the landmark brand icon pack when this server does not have the current one (FL-355). The
   * pack is taken whole, so the request says nothing about where anyone has been. It follows the reverse
   * geocoding switch like every landmark surface, and only a production server fetches it, so test and
   * development stacks stay quiet. Without it landmarks show the icon for their kind, and the next start
   * tries again.
   */
  private async syncLandmarkIcons(): Promise<void> {
    try {
      const { reverseGeocoding } = await this.getConfig({ withCache: true });
      if (!reverseGeocoding.enabled || this.configRepository.getEnv().environment !== FrameleafEnvironment.Production) {
        return;
      }
      if (await this.mapRepository.installLandmarkIcons(LANDMARK_ICON_PACK)) {
        this.logger.log('Installed the landmark icon pack');
      }
    } catch (error) {
      this.logger.warn(`The landmark icon pack was not installed; the next start tries again: ${error}`);
    }
  }

  /**
   * Fetches the place-name pack when this server does not hold the current one (FL-987). Like the icon
   * pack it is taken whole, follows the reverse geocoding switch, and only a production server fetches it.
   * Without it every place keeps its English name, and the next start tries again.
   */
  private async syncPlaceNames(): Promise<void> {
    try {
      const { reverseGeocoding } = await this.getConfig({ withCache: true });
      if (!reverseGeocoding.enabled || this.configRepository.getEnv().environment !== FrameleafEnvironment.Production) {
        return;
      }
      if (await this.mapRepository.installPlaceNames(PLACE_NAME_PACK)) {
        this.logger.log('Installed the place-name pack');
      }
    } catch (error) {
      this.logger.warn(
        `The place-name pack was not installed; place names stay in English and the next start tries again: ${error}`,
      );
    }
  }

  private async queuePlaceNameBackfill(): Promise<void> {
    const { reverseGeocoding } = await this.getConfig({ withCache: true });
    if (reverseGeocoding.enabled) {
      await this.jobRepository.queue({ name: JobName.PlaceNameBackfill });
    }
  }

  private async queueContentCredentialsBackfill(delay?: number): Promise<void> {
    if (!this.contentCredentialRepository) {
      return;
    }
    const state = await this.systemMetadataRepository.get(SystemMetadataKey.ContentCredentialsBackfill);
    if (state?.done && state.readVersion >= CONTENT_CREDENTIALS_READ_VERSION) {
      return;
    }
    await this.jobRepository.queue({
      name: JobName.ContentCredentialsBackfill,
      ...(delay && delay > 0 ? { data: { delay } } : {}),
    });
  }

  /** FL-804: backfill existing library assets with C2PA Content Credentials during overnight windows. */
  @OnEvent({ name: 'NightlyDatabaseCleanup', workers: [FrameleafWorker.Microservices] })
  async onNightlyContentCredentialsBackfill(): Promise<void> {
    await this.queueContentCredentialsBackfill();
  }

  /**
   * Returns how many milliseconds to wait until the next overnight window opens when quiet hours
   * hold low-priority backfill work, or `null` when backfill work is allowed to run right now.
   */
  private async contentCredentialsQuietHoursDelayMs(): Promise<number | null> {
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
   * FL-804: walks existing online assets in supported C2PA containers in id order, a low-priority
   * slice at a time, respecting quiet hours before each candidate, retaining failed/offline items
   * for retry, and binding writes to each asset's original checksum and path.
   */
  @OnJob({ name: JobName.ContentCredentialsBackfill, queue: QueueName.BackgroundTask })
  async handleContentCredentialsBackfill(): Promise<JobStatus> {
    if (!this.contentCredentialRepository) {
      return JobStatus.Skipped;
    }

    const stored = await this.systemMetadataRepository.get(SystemMetadataKey.ContentCredentialsBackfill);
    if (stored?.done && stored.readVersion >= CONTENT_CREDENTIALS_READ_VERSION) {
      return JobStatus.Skipped;
    }

    const MAX_TRACKED_RETRY_IDS = 500;
    const sameVersion = stored && stored.readVersion === CONTENT_CREDENTIALS_READ_VERSION;
    let afterId: string | null = sameVersion ? stored.afterId : null;
    const retryQueue = sameVersion && Array.isArray(stored.retryIds) ? [...stored.retryIds] : [];
    const nextRetryIds = new Set<string>();

    const saveProgress = async (done: boolean, remainingRetryIds: string[]) => {
      const mergedRetries = [...new Set([...remainingRetryIds, ...nextRetryIds])].slice(0, MAX_TRACKED_RETRY_IDS);
      await this.systemMetadataRepository.set(SystemMetadataKey.ContentCredentialsBackfill, {
        readVersion: CONTENT_CREDENTIALS_READ_VERSION,
        afterId,
        done,
        ...(mergedRetries.length > 0 ? { retryIds: mergedRetries } : {}),
      });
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
          await this.contentCredentialRepository!.upsert(candidate.id, outcome.credentials, source);
          return true;
        }
        if (outcome.status === 'none') {
          await this.contentCredentialRepository!.deleteByAssetId(candidate.id, source);
          return true;
        }
        this.logger.warn(`C2PA backfill deferred ${candidate.id}: inspection ${outcome.reason}`);
        return false;
      } catch (error) {
        this.logger.warn(`C2PA backfill deferred ${candidate.id}: ${error instanceof Error ? error.message : error}`);
        return false;
      }
    };

    // First retry any specific IDs that failed in an earlier run.
    if (retryQueue.length > 0) {
      const retryCandidates = await this.contentCredentialRepository.getBackfillByIds(
        retryQueue,
        CONTENT_CREDENTIALS_READ_VERSION,
      );
      for (let i = 0; i < retryCandidates.length; i++) {
        jobSignal()?.throwIfAborted();
        const quietDelay = await this.contentCredentialsQuietHoursDelayMs();
        if (quietDelay !== null) {
          await saveProgress(
            false,
            retryCandidates.slice(i).map((item) => item.id),
          );
          if (quietDelay > 0) {
            await this.queueContentCredentialsBackfill(quietDelay);
          }
          return JobStatus.Skipped;
        }
        const candidate = retryCandidates[i];
        const ok = await inspectCandidate(candidate);
        if (!ok) {
          nextRetryIds.add(candidate.id);
        }
      }
      await saveProgress(false, []);
    }

    for (;;) {
      jobSignal()?.throwIfAborted();
      const quietDelay = await this.contentCredentialsQuietHoursDelayMs();
      if (quietDelay !== null) {
        await saveProgress(false, []);
        if (quietDelay > 0) {
          await this.queueContentCredentialsBackfill(quietDelay);
        }
        return JobStatus.Skipped;
      }

      const slice = await this.contentCredentialRepository.getBackfillSlice({
        afterId,
        limit: CONTENT_CREDENTIALS_BACKFILL_SLICE,
        readVersion: CONTENT_CREDENTIALS_READ_VERSION,
      });

      if (slice.length === 0) {
        const hasOffline = await this.contentCredentialRepository.hasOfflineBackfillCandidates(
          CONTENT_CREDENTIALS_READ_VERSION,
        );
        const done = nextRetryIds.size === 0 && !hasOffline;
        if (!done) {
          // Reset cursor so the next nightly run picks up returning-online or previously failed items.
          afterId = null;
        }
        await saveProgress(done, []);
        return JobStatus.Success;
      }

      let processed = 0;
      for (const candidate of slice) {
        jobSignal()?.throwIfAborted();
        const perItemDelay = await this.contentCredentialsQuietHoursDelayMs();
        if (perItemDelay !== null) {
          await saveProgress(false, []);
          advanceJobProgress(processed);
          if (perItemDelay > 0) {
            await this.queueContentCredentialsBackfill(perItemDelay);
          }
          return JobStatus.Skipped;
        }

        const ok = await inspectCandidate(candidate);
        if (!ok) {
          nextRetryIds.add(candidate.id);
        }
        afterId = candidate.id;
        processed += 1;
      }

      const reachedEnd = slice.length < CONTENT_CREDENTIALS_BACKFILL_SLICE;
      let done = false;
      if (reachedEnd) {
        const hasOffline = await this.contentCredentialRepository.hasOfflineBackfillCandidates(
          CONTENT_CREDENTIALS_READ_VERSION,
        );
        done = nextRetryIds.size === 0 && !hasOffline;
        if (!done) {
          afterId = null;
        }
      }
      await saveProgress(done, []);
      advanceJobProgress(processed);

      if (reachedEnd) {
        return JobStatus.Success;
      }

      await new Promise((resolve) => setTimeout(resolve, CONTENT_CREDENTIALS_BACKFILL_PAUSE_MS));
    }
  }

  /** Items that reached the library without metadata extraction (a partner's copies, an import) are linked overnight. */
  @OnEvent({ name: 'NightlyDatabaseCleanup', workers: [FrameleafWorker.Microservices] })
  async onNightlyPlaceNameBackfill(): Promise<void> {
    await this.queuePlaceNameBackfill();
  }

  /**
   * FL-987: links every located item that has no `asset_geoname` row yet to the places its stored names came
   * from. It works through the items once in id order, a slice at a time with a pause between slices, and
   * only ever adds rows, so a run that is stopped loses nothing and the next one carries on with what is
   * left. The queue keeps one run at a time.
   */
  @OnJob({ name: JobName.PlaceNameBackfill, queue: QueueName.BackgroundTask })
  async handlePlaceNameBackfill(): Promise<JobStatus> {
    const { reverseGeocoding } = await this.getConfig({ withCache: true });
    if (!reverseGeocoding.enabled) {
      return JobStatus.Skipped;
    }
    let after: string | undefined;
    for (;;) {
      jobSignal()?.throwIfAborted();
      const { count, last } = await this.mapRepository.linkAssetGeonames({ after, limit: PLACE_NAME_BACKFILL_SLICE });
      advanceJobProgress(count);
      if (count < PLACE_NAME_BACKFILL_SLICE) {
        return JobStatus.Success;
      }
      after = last;
      await new Promise((resolve) => setTimeout(resolve, PLACE_NAME_BACKFILL_PAUSE_MS));
    }
  }

  @OnJob({ name: JobName.LandmarkMatchAll, queue: QueueName.BackgroundTask })
  async handleLandmarkMatchAll(): Promise<JobStatus> {
    try {
      await this.mapRepository.matchAllLandmarks();
      await this.queueLandmarkInference();
    } finally {
      // FL-402: places are back once items are matched to them again; a failure must not leave the notice up
      await this.mapRepository.setPlacesRestoring(false);
    }
    return JobStatus.Success;
  }

  private async queueLandmarkInference(id?: string): Promise<void> {
    const { reverseGeocoding } = await this.getConfig({ withCache: true });
    if (reverseGeocoding.enabled) {
      await this.jobRepository.queue({ name: JobName.LandmarkInfer, ...(id && { data: { id, trigger: 'metadata' } }) });
    }
  }

  @OnEvent({ name: 'NightlyDatabaseCleanup', workers: [FrameleafWorker.Microservices] })
  async onNightlyLandmarkInference(): Promise<void> {
    await this.queueLandmarkInference();
  }

  /**
   * FL-1284: high frame rate videos scanned before capture kinds existed are read again, a batch a
   * night, so slow motion is told apart from real-time 120/240 fps clips by the file itself.
   */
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
    if (!reverseGeocoding.enabled) return JobStatus.Skipped;
    await this.mapRepository.inferLandmarks(id);
    return JobStatus.Success;
  }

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
      // a photo keeps the motion part it has: another file that claims the same identifier never replaces it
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
    return [
      ExifOrientation.MirrorHorizontalRotate270CW,
      ExifOrientation.Rotate90CW,
      ExifOrientation.MirrorHorizontalRotate90CW,
      ExifOrientation.Rotate270CW,
    ].includes(orientation);
  }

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
    // Snapshot before fetching the file list too: a sidecar created after that fetch must not
    // leave us applying the original file's older values against a newer EXIF revision (FL-202).
    // A tag added after this snapshot is never taken for one the file dropped.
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
    // FL-721 (spec §8.2): exiftool, ffprobe and sharp read a sealed original from one plain copy;
    // what is compared and recorded (the publication check, the asset row) stays the real path
    await withPlainCopy(asset.originalPath, (plainOriginal) =>
      this.extractMetadataFrom(data, asset, plainOriginal, metadata, reverseGeocoding, previous),
    );
    if (data.replacementSidecar && !queueExecution.getStore()) {
      await this.storageRepository.unlink(`${data.replacementSidecar}.bak`);
    }
    // a Live Photo's extracted motion part is its own asset, sealed after its own extraction
    await this.queueLockedSeal([asset.id]);
  }

  private async extractMetadataFrom(
    data: JobOf<JobName.AssetExtractMetadata>,
    asset: NonNullable<Awaited<ReturnType<AssetJobRepository['getForMetadataExtraction']>>>,
    plainOriginal: string,
    metadata: SystemConfig['metadata'],
    reverseGeocoding: SystemConfig['reverseGeocoding'],
    previous: Awaited<ReturnType<AssetRepository['getForMetadataExtractionTags']>>,
  ) {
    const source = plainOriginal === asset.originalPath ? asset : { ...asset, originalPath: plainOriginal };
    const contentCredentialsMime =
      contentCredentialsMimeType(asset.originalPath) ?? contentCredentialsMimeType(asset.originalFileName);
    const [exifResult, stats, contentCredentialsOutcome] = await Promise.all([
      this.getExifTags(source),
      // FL-721: the plain copy's size is the file's real size (a sealed file is larger), and it
      // carries the stored file's mtime; motion-photo offsets and fileSizeInByte depend on it
      this.storageRepository.stat(plainOriginal),
      contentCredentialsMime
        ? readContentCredentialsOutcome(plainOriginal, { mimeType: contentCredentialsMime }).catch((error) => {
            this.logger.warn(`C2PA read failed for ${asset.id}: ${error instanceof Error ? error.message : error}`);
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

    // FL-51: coordinates the owner set or removed are locked; the place names then stay as stored
    // instead of being read from the file's own coordinates
    const lockedProperties = (await this.assetJobRepository.getLockedPropertiesForMetadataExtraction(asset.id)) ?? [];
    // LIB-02: a time zone set in Frameleaf stays locked (the sidecar holds only an offset), and the file's
    // date is read in it rather than in the zone its GPS position suggests
    const lockedTimeZone = lockedProperties.includes('timeZone') ? previous?.timeZone : undefined;
    // FL-2092: a date that is kept without a zone is an instant (Google's), shown where the photo was taken
    const dateIsInstant = lockedProperties.includes('dateTimeOriginal') && !lockedProperties.includes('timeZone');
    const instantTimeZone = dateIsInstant
      ? this.getInstantTimeZone(originalTags, lockedProperties.includes('latitude') ? previous : exifTags)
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
    const locationLocked = lockedProperties.includes('latitude');
    if (asset.type === AssetType.Video && !locationLocked && !this.hasGeo(exifTags)) {
      await this.applyDjiSrtLocation(asset, exifTags);
    }
    // Persisted locks can include camera fields beyond the public editable-property union.
    const cameraLocked = lockedProperties.some((property: string) => property === 'make' || property === 'model');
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
    let geo: ReverseGeocodeResult = { country: null, state: null, city: null },
      latitude: number | null = null,
      longitude: number | null = null;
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
      // An import locks the source app's coordinates but brings no place names: name the place once from the
      // stored coordinates. A location the owner set already carries its place, and a removed one has none.
      geo = await this.mapRepository.reverseGeocode({ latitude: previous.latitude, longitude: previous.longitude });
    }
    const named = !!(geo.country || geo.state || geo.city);

    const tags = this.getTagList(exifTags);

    // FL-968: a raw 360° recording is recognised from its container and track layout; the layout the
    // geometry proves wins over a tag the camera may also write, since only it plays correctly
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

    let imageEncoding;
    if (mimeTypes.isDesign(asset.originalFileName)) {
      // FL-1358: a design file has no encoding to inspect; a paged one says how many pages it holds.
      const pages = Number(exifTags.PageCount);
      if (Number.isSafeInteger(pages) && pages > 0) {
        imageEncoding = { ...unknownImageEncoding(), pages };
      }
    } else if (asset.type === AssetType.Image && !mimeTypes.isRaw(asset.originalFileName)) {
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
            : error instanceof Error &&
                ['CORRUPT_IMAGE', 'INVALID_GAIN_MAP', 'UNSUPPORTED_IMAGE_CODEC'].includes(error.message)
              ? error.message.toLowerCase().replaceAll('_', '-')
              : 'inspection-unavailable';
        imageEncoding = { ...unknownImageEncoding(), inspectionStatus: 'failed' as const, fallbackReason: code };
        this.logger.warn(`Image encoding inspection unavailable: ${code}`);
      }
      // Still unread by this decoder: recorded, so catching up does not inspect it again until the original changes.
      if (imageEncoding.fallbackReason === APPLE_GAIN_MAP_UNREAD) {
        await this.assetJobRepository.setHdrInspectionGivenUp(asset.id, asset.checksum);
      }
      // FL-1358: a Fireworks PNG shows as its flat picture; Details names it so its owner knows it holds more.
      if (
        asset.originalFileName.toLowerCase().endsWith('.png') &&
        (await isFireworksPng(plainOriginal).catch(() => false))
      ) {
        imageEncoding = { ...imageEncoding, variant: 'fireworks-png' };
      }
    }

    const exifData: Insertable<AssetExifTable> = {
      assetId: asset.id,
      imageEncoding: imageEncoding ?? null,

      // dates
      dateTimeOriginal: dates.dateTimeOriginal,
      modifyDate: stats.mtime,
      timeZone: dates.timeZone,
      // FL-912: the Date & Time Doctor compares the two (`offset-mismatch`)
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

      // FL-1196: altitude, shutter count and the other details cameras record
      ...captureDetails(exifTags as Record<string, unknown>),
    };
    // FL-1284: slow motion, panorama, burst, portrait … as the file's own metadata records them
    exifData.mediaKinds = detectMediaKinds(exifTags as Record<string, unknown>, {
      type: asset.type,
      originalFileName: asset.originalFileName,
      width: exifData.exifImageWidth,
      height: exifData.exifImageHeight,
      fps: exifData.fps,
      projectionType: exifData.projectionType,
    });

    const audioData =
      format && audio?.codecName
        ? {
            assetId: asset.id,
            bitrate: audio.bitrate,
            index: audio.index,
            profile: audio.profile,
            codecName: audio.codecName,
            // FL-102: channel-aware audio. Null stays null; it means "not probed", not "stereo".
            channels: audio.channels ?? null,
            channelLayout: audio.channelLayout ?? null,
            sampleRate: audio.sampleRate ?? null,
          }
        : undefined;

    const videoData =
      format?.formatName && format.formatLongName && video?.codecName && video?.timeBase
        ? {
            assetId: asset.id,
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
            assetId: asset.id,
            totalDuration: packets.totalDuration,
            packetCount: packets.packetCount,
            outputFrames: packets.outputFrames,
            pts: packets.keyframePts,
            accDuration: packets.keyframeAccDuration,
            ownDuration: packets.keyframeOwnDuration,
          }
        : undefined;

    const isSidewards = exifTags.Orientation && this.isOrientationSidewards(exifTags.Orientation);
    // FL-968: a stitched 360° video is shown, and thumbnailed, as its 2:1 equirectangular picture
    const assetWidth = stitchPlan ? stitchPlan.width : validate(isSidewards ? height : width);
    const assetHeight = stitchPlan ? stitchPlan.height : validate(isSidewards ? width : height);

    let importedMetadataJob: boolean | undefined;
    const isImportedMetadataJob = async () =>
      (importedMetadataJob ??= await this.jobRepository.isImportedMetadataJob());

    // An imported edited video keeps the source's stored size, which older edits left at the pre-edit shape;
    // the edited file it plays is the truth.
    const editedVideoSize =
      asset.type === AssetType.Video && asset.isEdited && (await isImportedMetadataJob())
        ? await this.getEditedVideoSize(asset.id)
        : undefined;

    if (this.isMotionPhoto(asset, exifTags) && !(await isImportedMetadataJob())) {
      await this.applyMotionPhotos(source, exifTags, dates, stats);
    }
    await publishJobResult(async () => {
      await assertPublicationSource(asset.id, asset.checksum);
      // Intake takes this same asset lock: read its defaults after it commits, before the EXIF revision advances.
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
      // A video edit published since the probe has its own file and has stored its own size.
      const editedSize =
        editedVideoSize && (await this.assetRepository.getForVideo(asset.id))?.editedVideoPath === editedVideoSize.path
          ? editedVideoSize
          : undefined;
      // EXIF locks and revisions also protect the capture clocks stored on the asset row.
      const preserveCaptureTime =
        imported || lockedProperties.includes('dateTimeOriginal') || currentMetadata?.updateId !== previous?.updateId;
      const instantLocalDateTime =
        dateIsInstant && dates.timeZone && !imported && currentMetadata?.updateId === previous?.updateId
          ? DateTime.fromJSDate(current.fileCreatedAt, { zone: dates.timeZone }).setZone('UTC', { keepLocalTime: true })
          : undefined;
      // FL-2102: a photo shown as its saved version keeps that version's size, like an edited one
      const keepsSize =
        current.isEdited || ((await this.assetRepository.getSavedDevelops([asset.id]))?.length ?? 0) > 0;
      const tasks = [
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

            // Keep unedited assets in sync with the file on disk, but don't overwrite edited dimensions.
            width: editedSize?.width ?? (!keepsSize || current.width === null ? assetWidth : undefined),
            height: editedSize?.height ?? (!keepsSize || current.height === null ? assetHeight : undefined),
          }),
        async () => {
          await this.assetRepository.upsertExif({
            exif: exifData,
            cameraEvidence: cameraLocked ? undefined : cameraEvidence,
            audio: audioData,
            video: videoData,
            keyframes: keyframeData,
            lockedPropertiesBehavior: 'skip',
            // FL-202: a write can lock AND unlock a property while the file is being read. The
            // revision check is atomic with this save, so even that interleaving keeps newer values.
            expectedUpdateId: previous?.updateId ?? null,
          });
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

      if (exifData.livePhotoCID && !imported) {
        await this.linkLivePhotos(asset, exifData);
      }

      // FL-2192: read and saved together with the result, so an attempt that failed leaves the photo new
      const firstExtraction = !(await this.assetRepository.isMetadataExtracted(asset.id));
      await this.assetRepository.upsertJobStatus({ assetId: asset.id, metadataExtractedAt: new Date() });

      if (data.source === 'motion-photo') {
        // Encoding requires the EXIF/video rows accepted in this same publication.
        await this.jobRepository.queue({ name: JobName.AssetEncodeVideo, data: { id: asset.id } });
      }

      if (queueExecution.getStore()) {
        await this.jobRepository.queue({ name: JobName.AssetMetadataPostprocess, data: { ...data, firstExtraction } });
      } else {
        await this.eventRepository.emit('AssetMetadataExtracted', {
          assetId: asset.id,
          userId: asset.ownerId,
          source: data.source,
          firstExtraction,
        });
      }
    });

    // FL-804: store or clear C2PA Content Credentials in the side table only when the original checksum
    // and path still match, and preserve existing rows when inspection failed; never fail extraction.
    if (this.contentCredentialRepository && contentCredentialsMime && contentCredentialsOutcome.status !== 'failed') {
      const credentialSource = { checksum: asset.checksum, originalPath: asset.originalPath };
      try {
        if (contentCredentialsOutcome.status === 'found') {
          await this.contentCredentialRepository.upsert(
            asset.id,
            contentCredentialsOutcome.credentials,
            credentialSource,
          );
        } else {
          await this.contentCredentialRepository.deleteByAssetId(asset.id, credentialSource);
        }
      } catch (error) {
        this.logger.warn(
          `Content credentials not stored for ${asset.id}: ${error instanceof Error ? error.message : error}`,
        );
      }
    }

    // FL-987: the places behind the names just stored, for showing them in other languages. A side table:
    // a failure here must never fail the extraction. Skip when the photo neither has nor previously had coordinates/place names.
    const hasLocation = (latitude !== null && longitude !== null) || named;
    const hadLocation =
      (typeof previous?.latitude === 'number' && typeof previous?.longitude === 'number') ||
      Boolean(previous?.city || previous?.state || previous?.country);
    if ((!locationLocked || named) && (hasLocation || hadLocation)) {
      try {
        await this.mapRepository.linkAssetGeonames({ assetId: asset.id });
      } catch (error) {
        this.logger.warn(`Place names not linked for ${asset.id}: ${error instanceof Error ? error.message : error}`);
      }
    }

    // FL-1284: a burst shows as one tile, as the camera app shows it. Only the first time the scan learns
    // the file is a burst frame, so a burst the owner has unstacked or rearranged is left as they made it.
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
        // grouping is a convenience: the frame is in the library either way
        this.logger.warn(`Burst grouping skipped for ${asset.id}: ${error instanceof Error ? error.message : error}`);
      }
    }
  }

  /**
   * FL-1284: stacks this frame with the rest of its burst (same owner, same camera burst id), earliest
   * frame on top. A frame already in a stack, a Locked frame, or a burst the owner split over several
   * stacks is left alone: joining a stack that holds a Locked photo would lock this one too (FL-53).
   * FL-953: only while the owner stacks bursts automatically, never a frame they took out of a stack, and the
   * stack is automatic, so turning the setting off removes it; the nightly run puts the best frame on top.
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
    // joining a stack the owner made keeps it theirs
    const joined = frames.find((frame) => frame.stackId);
    const isAutomatic = !joined || !!joined.stackIsAutomatic;
    // the new stack replaces the joined one: it keeps its pick rule, so a top photo the owner chose stays theirs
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
    // FL-683: an item of a library being removed is going; the work this would start could only wait in the queues
    if (asset.libraryId && (await this.libraryRepository.get(asset.libraryId, true))?.deletedAt) {
      return JobStatus.Skipped;
    }
    if (replacementSidecar) await this.storageRepository.unlink(`${replacementSidecar}.bak`);
    await this.eventRepository.emit('AssetMetadataExtracted', {
      assetId: id,
      userId: asset.ownerId,
      source,
      firstExtraction,
    });
    return JobStatus.Success;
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

    let sidecarPath = null;
    const candidates = await this.getSidecarCandidates(asset);
    for (const candidate of candidates) {
      const isExists = await this.storageRepository.checkFileExists(candidate, constants.R_OK);
      if (!isExists) {
        continue;
      }

      sidecarPath = candidate;
      break;
    }

    const { sidecarFile } = getAssetFiles(asset.files);

    const isChanged = sidecarPath !== sidecarFile?.path;

    // A sidecar that cannot be read right now (a drive offline, EIO, EACCES) is not gone: forgetting it would
    // lose the only record of a replaced sidecar's path. Only "no such file" lets it go.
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
      if (sidecarFile?.path) await this.jobRepository.queue({ name: JobName.DevelopImport, data: { id: asset.id } });
      return JobStatus.Skipped;
    }

    await (sidecarPath === null
      ? this.assetRepository.deleteFile({ assetId: asset.id, type: AssetFileType.Sidecar })
      : this.assetRepository.upsertFile({ assetId: asset.id, type: AssetFileType.Sidecar, path: sidecarPath }));
    if (sidecarPath) await this.jobRepository.queue({ name: JobName.DevelopImport, data: { id: asset.id } });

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
    const status = await this.databaseRepository.withAssetSidecarLock(job.id, (kysely) =>
      this.writeSidecar(job, kysely),
    );
    if (status === JobStatus.Success) {
      // FL-721 (spec §7.2): a Locked item's rewritten sidecar is sealed again
      await this.queueLockedSeal([job.id]);
    }
    return status;
  }

  /** Every query here runs on the sidecar lock's own connection; see `withAssetSidecarLock`. */
  private async writeSidecar(job: JobOf<JobName.SidecarWrite>, kysely: Kysely<DB>): Promise<JobStatus> {
    const { id } = job;
    const asset = await this.assetJobRepository.getForSidecarWriteJob(id, kysely);
    if (!asset) {
      // An absent join result can mean a deleted asset or missing EXIF on an existing row.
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
    // FL-2140: a read-only library's photo keeps its sidecar in the upload folder once it has one there
    const sidecarPath =
      sidecarFile?.path &&
      (!asset.libraryReadOnly ||
        isPathWithin(StorageCore.getFolderLocation(StorageFolder.Upload, asset.ownerId), sidecarFile.path)) &&
      (await this.canUseExistingSidecarPath(asset, sidecarFile.path, kysely))
        ? sidecarFile.path
        : await this.getSidecarWritePath(asset, kysely);

    // An asset sharing another asset's original (a partner copy, a deduplicated upload) never reads that
    // asset's sidecar, so values its row took from there (time zone, GPS) live only in the row. Its own
    // sidecar carries every field, or the next metadata read takes the bare file's and drops them.
    const sharesOriginal =
      !!asset.physicalOriginalFileId &&
      !(await this.physicalFileRepository.isOriginalCanonical(asset.id, asset.physicalOriginalFileId, kysely));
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
    const exif = omitBy(
      <SidecarTags>{
        Description: description,
        ImageDescription: description,
        'XMP-dc:Title': title ?? (lockedProperties.includes('title') ? null : undefined),
        'XMP-dc:Creator': artist ?? (lockedProperties.includes('artist') ? null : undefined),
        'XMP-dc:Rights': copyright ?? (lockedProperties.includes('copyright') ? null : undefined),
        'XMP-tiff:Artist': artist ?? (lockedProperties.includes('artist') ? null : undefined),
        'XMP-tiff:Copyright': copyright ?? (lockedProperties.includes('copyright') ? null : undefined),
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
      // Preserve unedited source-XMP fields while applying edits only to our independent copy.
      await this.storageRepository.copyFile(copySource, sidecarPath);
    }
    // FL-721: exiftool edits a sealed sidecar through a plain copy; the result is sealed again after
    await rewriteThroughPlainCopy(sidecarPath, (path) => this.metadataRepository.writeTags(path, tagsToWrite));

    if (!sidecarFile || sidecarFile.path !== sidecarPath) {
      await this.assetRepository.upsertFile({ assetId: id, type: AssetFileType.Sidecar, path: sidecarPath }, kysely);
    }

    if (job.facesOnly) {
      return JobStatus.Success;
    }

    // FL-36 (V-24): the sidecar has no place names, so a typed city, state or country stays locked.
    // FL-51: a removed location stays locked, so the next metadata read does not bring the original
    // file's coordinates back
    const locationRemoved =
      lockedProperties.includes('latitude') && asset.exifInfo.latitude === null && asset.exifInfo.longitude === null;
    // Tags set in Frameleaf stay locked too. The sidecar is written by a job that can run behind the tag
    // edits, so the next metadata read may find an older list in it; unlocked, that read took the
    // older list as the file's and dropped the tags added since.
    // LIB-02: so does a time zone set in Frameleaf: the sidecar holds only an offset, and the next read would
    // take the zone of the GPS position instead.
    // Capture edits stay authoritative: sidecars lose source precision and may not carry the original zone.
    // FL-1299: undoing a healed date writes the restored date here, so the sidecar can't bring the healed
    // one back, and then lets it go: nobody chose this date, and the photo can be healed again.
    const released = job.releaseDateLock === true ? ['timeZone', 'dateTimeOriginal'] : job.releaseDateLock || [];
    const keptLocked = new Set<string>([
      ...placeProperties,
      'title',
      'artist',
      'copyright',
      'tags',
      ...['timeZone', 'dateTimeOriginal'].filter((property) => !released.includes(property)),
      ...(locationRemoved ? ['latitude', 'longitude'] : []),
    ]);
    await this.assetRepository.unlockProperties(
      asset.id,
      lockedProperties.filter((property) => !keptLocked.has(property)),
      kysely,
    );

    return JobStatus.Success;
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

    // Other tools also use MWG regions for things besides faces.
    const otherRegions = (previous?.RegionInfo?.RegionList ?? []).filter((region) => !isFaceRegion(region.Type));
    const dimensions =
      otherRegions.length > 0
        ? previous?.RegionInfo?.AppliedToDimensions
        : (faceRegions ?? previous?.RegionInfo)?.AppliedToDimensions;
    const regions = [...otherRegions, ...(faceRegions?.RegionList ?? [])];
    const names = [...new Set(faceRegions?.RegionList.flatMap(({ Name }) => (Name ? [Name] : [])))];
    return {
      // Keep dimensions after the last face is removed so the sidecar overrides any embedded regions.
      'XMP-mwg-rs:RegionInfo': dimensions ? { AppliedToDimensions: dimensions, RegionList: regions } : null,
      'XMP-iptcExt:PersonInImage': names.length > 0 ? names : null,
    };
  }

  /**
   * The orientation the next metadata read applies to the sidecar's face regions (`getExifTags`, then
   * `applyTaggedFaces`): the sidecar's own, else the original's, from `irot` for HEIF. The stored
   * orientation can differ, as on a copy that kept its source sidecar's orientation but not the sidecar,
   * and regions written with it would come back at the wrong place.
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
    // The stored boxes follow the displayed image. XMP uses the original image's orientation.
    const inverse =
      orientation === ExifOrientation.Rotate90CW
        ? ExifOrientation.Rotate270CW
        : orientation === ExifOrientation.Rotate270CW
          ? ExifOrientation.Rotate90CW
          : orientation;
    const oriented = this.orientRegionInfo(regions, inverse);
    // Round away floating-point noise (0.30000000000000004) so other apps read clean values.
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
    if (isCanonical) {
      return `${asset.originalPath}.xmp`;
    }

    return StorageCore.getNestedPath(StorageFolder.Upload, asset.ownerId, `${asset.id}.xmp`);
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

    return [
      // IMG_123.jpg.xmp
      `${originalPath}.xmp`,
      // IMG_123.xmp
      `${join(assetPath.dir, assetPath.name)}.xmp`,
    ];
  }

  private getImageDimensions(exifTags: ImmichTags): { width?: number; height?: number } {
    /*
     * The "true" values for width and height are a bit hidden, depending on the camera model and file format.
     * For RAW images in the CR2 or RAF format, the "ImageSize" value seems to be correct,
     * but ImageWidth and ImageHeight are not correct (they contain the dimensions of the preview image).
     */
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
      // FL-721: a sealed sidecar is read from a plain copy
      sidecarFile ? withPlainCopy(sidecarFile.path, (path) => this.metadataRepository.readTags(path)) : null,
      shouldProbe
        ? this.getVideoTags(asset.originalPath).catch((error) => {
            executionSignal()?.throwIfAborted();
            if (!mimeTypes.isCinemaRaw(asset.originalPath) || !isUndecodableError(error)) {
              throw error;
            }
            // FL-1357: cinema RAW that ffmpeg cannot open is kept with what ExifTool reads; it is not a failure
            this.logger.debug(`No video details for cinema RAW ${asset.originalPath}: ${error}`);
            return null;
          })
        : null,
    ]);

    // Resolve capture identity before merging sidecar tags or deleting any original fields.
    const cameraEvidence = resolveCameraIdentification(mediaTags, sidecarTags);
    const originalTags = { ...mediaTags };

    // prefer dates from sidecar tags
    if (sidecarTags) {
      const result = firstDateTime(sidecarTags);
      const sidecarDate = result?.dateTime;
      if (sidecarDate) {
        for (const tag of EXIF_DATE_TAGS) {
          delete mediaTags[tag];
        }

        // exiftool-vendored derives tz information from the date.
        // if the sidecar file has date information, we also assume the tz information come from there.
        //
        // this is especially important in the case of UTC+0 where exiftool-vendored does not return tz/zone fields
        // and as such the tags aren't overwritten when returning all tags.
        for (const tag of ['zone', 'tz', 'tzSource'] as const) {
          delete mediaTags[tag];
        }
      }
    }

    // prefer duration from video tags
    // don't save duration if asset is definitely not an animated image (see e.g. CR3 with Duration: 1s)
    // FL-1357: cinema RAW that ffmpeg could not open has no video tags, so what ExifTool read is all there is
    if (videoResult || (!shouldProbe && !mimeTypes.isPossiblyAnimatedImage(asset.originalPath))) {
      delete mediaTags.Duration;
    }

    // never use duration from sidecar
    delete sidecarTags?.Duration;

    // don't use Exif Orientation for HEIF based images, it's usually missing or invalid.
    // prefer irot (ExifTool QuickTime:Rotation) mapped to ExifOrientation.
    if (mimeTypes.isHeifImage(asset.originalPath)) {
      const orientation = this.getHeifOrientation(mediaTags);
      if (orientation === null) {
        delete mediaTags.Orientation;
      } else {
        mediaTags.Orientation = orientation;
      }
    }

    return {
      tags: {
        ...mediaTags,
        ...videoResult?.tags,
        ...sidecarTags,
        ...(sidecarTags &&
          ['TagsList', 'HierarchicalSubject', 'Subject', 'Keywords'].some((name) => name in sidecarTags) && {
            TagsList: this.getTagList(sidecarTags),
          }),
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

  /**
   * FL-968: a DJI drone video without GPS of its own takes the first position from the `.SRT`
   * telemetry file the drone writes next to it, found the way `.xmp` sidecars are (same name).
   */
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

  /**
   * Applies the file's tag list as a change, not a replacement: the tags it lists are added, and only
   * those it listed before (`previousTags`) and no longer does are removed. Replacing the asset's whole
   * tag set here dropped a tag added through the API between this job reading the list and writing it
   * (a photo tagged right after upload lost the tag, and with it any Locked rule that matched it).
   */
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

  private async applyMotionPhotos(asset: Asset, tags: ImmichTags, dates: Dates, stats: Stats) {
    const isMotionPhoto = tags.MotionPhoto;
    const isMicroVideo = tags.MicroVideo;
    const videoOffset = tags.MicroVideoOffset;
    const hasMotionPhotoVideo = tags.MotionPhotoVideo;
    const hasEmbeddedVideoFile = tags.EmbeddedVideoType === 'MotionPhoto_Data' && tags.EmbeddedVideoFile;
    const directory = Array.isArray(tags.ContainerDirectory)
      ? (tags.ContainerDirectory as ContainerDirectoryItem[])
      : null;

    let length = 0;
    let padding = 0;

    if (isMotionPhoto && directory) {
      for (const entry of directory) {
        if (entry?.Item?.Semantic === 'MotionPhoto') {
          length = entry.Item.Length ?? 0;
          padding = entry.Item.Padding ?? 0;
          break;
        }
      }
    }

    if (isMicroVideo && typeof videoOffset === 'number') {
      length = videoOffset;
    }

    if (!length && !hasEmbeddedVideoFile && !hasMotionPhotoVideo) {
      return;
    }

    this.logger.debug(`Starting motion photo video extraction for asset ${asset.id}: ${asset.originalPath}`);

    let video: Buffer;
    try {
      const position = stats.size - length - padding;
      // Samsung MotionPhoto video extraction
      //     HEIC-encoded
      if (hasMotionPhotoVideo) {
        video = await this.metadataRepository.extractBinaryTag(asset.originalPath, 'MotionPhotoVideo');
      }
      //     JPEG-encoded; HEIC also contains these tags, so this conditional must come second
      else if (hasEmbeddedVideoFile) {
        video = await this.metadataRepository.extractBinaryTag(asset.originalPath, 'EmbeddedVideoFile');
      }
      // Default video extraction
      else {
        // The file states this length itself: never set memory aside for more than the file holds.
        if ([length, padding].some((value) => !(Number.isSafeInteger(value) && value >= 0)) || position < 0) {
          throw new Error(`embedded video of ${length} bytes does not fit in a file of ${stats.size} bytes`);
        }
        video = await this.storageRepository.readFile(asset.originalPath, {
          buffer: Buffer.alloc(length),
          position,
          length,
        });
      }
    } catch (error) {
      // A damaged embedded video must not cost the still its metadata, as upstream.
      this.logger.error(`Failed to extract motion video for ${asset.id}: ${asset.originalPath}: ${error}`);
      return;
    }

    try {
      const checksum = this.cryptoRepository.hashSha1(video);
      const existing = await this.assetRepository.getByChecksum({
        ownerId: asset.ownerId,
        libraryId: asset.libraryId ?? undefined,
        checksum,
      });
      // What a shared link's visitor uploaded never takes another of the owner's videos as its motion part.
      const isOther = existing && existing.id !== asset.livePhotoVideoId;
      if (isOther && (await this.assetRepository.isSharedLinkUpload(asset.id))) {
        return;
      }
      if (existing) {
        if (!(await this.storageRepository.checkFileExists(existing.originalPath))) {
          // Only our own extracted copy is rewritten; a missing upload is left to media health.
          if (!StorageCore.isAndroidMotionPath(existing.originalPath)) {
            this.logger.warn(`Motion video ${existing.id} for asset ${asset.id} is missing: ${existing.originalPath}`);
            return;
          }
          // write the extracted video back, especially if the encoded-video folder has been deleted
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
          // another photo with the same video was read meanwhile: as above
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
      // A partial publication must roll back and consume the same single queue retry budget.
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
    // skip default Orientation
    if (orientation === undefined || orientation === ExifOrientation.Horizontal) {
      return regionInfo;
    }

    const isSidewards = this.isOrientationSidewards(orientation);

    const flipX = [
      ExifOrientation.MirrorHorizontal,
      ExifOrientation.Rotate180,
      ExifOrientation.Rotate90CW,
      ExifOrientation.MirrorHorizontalRotate90CW,
    ].includes(orientation);
    const flipY = [
      ExifOrientation.Rotate180,
      ExifOrientation.MirrorVertical,
      ExifOrientation.MirrorHorizontalRotate90CW,
      ExifOrientation.Rotate270CW,
    ].includes(orientation);

    // swap image dimensions in AppliedToDimensions if orientation is sidewards
    const adjustedAppliedToDimensions = isSidewards
      ? {
          ...regionInfo.AppliedToDimensions,
          W: regionInfo.AppliedToDimensions.H,
          H: regionInfo.AppliedToDimensions.W,
        }
      : regionInfo.AppliedToDimensions;

    // update area coordinates and dimensions in RegionList assuming "normalized" unit as per MWG guidelines
    const adjustedRegionList = regionInfo.RegionList.map((region) => {
      let { X, Y, W, H } = region.Area;

      // EXIF floats with >16 decimals are serialized as strings. Ensure they are numbers.
      X = Number(X);
      Y = Number(Y);
      W = Number(W);
      H = Number(H);

      if (isSidewards) {
        [X, Y, W, H] = [Y, X, H, W];
      }
      if (flipX) {
        X = 1 - X;
      }
      if (flipY) {
        Y = 1 - Y;
      }
      return {
        ...region,
        Area: { ...region.Area, X, Y, W, H },
      };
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
      faces: NonNullable<Awaited<ReturnType<AssetJobRepository['getForMetadataExtraction']>>>['faces'];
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

    for (const region of adjustedRegionInfo.RegionList) {
      if (!region.Name || !isFaceRegion(region.Type)) {
        continue;
      }

      const loweredName = region.Name.toLowerCase();
      const X = Number(region.Area.X);
      const Y = Number(region.Area.Y);
      const W = Number(region.Area.W);
      const H = Number(region.Area.H);

      if ([X, Y, W, H].some((value) => !Number.isFinite(value)) || W <= 0 || H <= 0) {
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
        // A face on a Locked photo is never a person's thumbnail (FL-53): the person is created without
        // one and takes another face of theirs later (the missing-thumbnail sweep), or keeps none.
        if (!isLockedRow(asset)) {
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

      const jobs = missingWithFaceAsset.map(
        ({ personGroupId, ownerId }) =>
          ({ name: JobName.PersonGenerateThumbnail, data: { personGroupId, ownerId } }) as const,
      );
      await this.jobRepository.queueAll(jobs);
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
    const tag = result?.tag;
    const dateTime = result?.dateTime;
    if (dateTime) {
      this.logger.verbose(
        `Date and time is ${dateTime} using exifTag ${tag} for asset ${asset.id}: ${asset.originalPath}`,
      );
    } else {
      this.logger.verbose(`No exif date time information found for asset ${asset.id}: ${asset.originalPath}`);
    }

    // timezone
    let timeZone = lockedTimeZone ?? exifTags.zone ?? null;
    if (timeZone === null && (dateTime?.rawValue?.endsWith('Z') || dateTime?.rawValue?.endsWith('+00:00'))) {
      // exiftool-vendored returns "no timezone" information even though "+00:00" might be set explicitly
      // https://github.com/photostructure/exiftool-vendored.js/issues/203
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
      // Interpret unzoned wall time as UTC before applying the selected timezone.
      const zonedDateTime = dateTime?.hasZone ? exifDateTime : exifDateTime.setZone('UTC', { keepLocalTime: true });
      dateTimeOriginal = zonedDateTime.setZone(timeZone ?? 'UTC');
      localDateTime = dateTimeOriginal.setZone('UTC', { keepLocalTime: true });
    } else if (fromFileName && (named = dateFromFileName(asset.originalFileName))) {
      // FL-912 (`metadata.dateFromFileName`): no date in the file, but its name holds the one the phone or app
      // wrote (IMG_20230512_134501, a screenshot, WhatsApp's day), which beats when the file was copied
      timeZone ??= storedTimeZone ?? null;
      const { instant, local } = namedDate(named, timeZone);
      this.logger.debug(`No exif date time found, using ${instant.toISOString()} from the name of asset ${asset.id}`);
      localDateTime = DateTime.fromJSDate(local, { zone: 'UTC' });
      dateTimeOriginal = DateTime.fromJSDate(instant);
    } else {
      // FileCreateDate is not available on linux, likely because exiftool hasn't integrated the statx syscall yet
      // birthtime is not available in Docker on macOS, so it appears as 0
      const earliestDate = DateTime.fromMillis(
        Math.min(
          asset.fileCreatedAt.getTime(),
          stats.birthtimeMs ? Math.min(stats.mtimeMs, stats.birthtimeMs) : stats.mtime.getTime(),
        ),
      );
      this.logger.debug(
        `No exif date time found, falling back on ${earliestDate.toISO()}, earliest of file creation and modification for asset ${asset.id}: ${asset.originalPath}`,
      );
      // FL-698: a file date is an instant, not a wall time. Read it in the item's zone (one a capture kept on the
      // row, or a locked or EXIF one) so its local date is where it was saved, not in UTC.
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

  /** FL-2092: the zone to show an instant in: the one the file records itself, else the one of the photo's place. */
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
      // `numericTags` doesn't parse values like '12 12 12'
    ].map((tag) => (typeof tag === 'string' ? Number.parseInt(tag) : tag));

    let bitsPerSample = validate(bitDepthTags.find((tag) => typeof tag === 'number' && !Number.isNaN(tag)));
    if (bitsPerSample && bitsPerSample >= 24 && bitsPerSample % 3 === 0) {
      bitsPerSample /= 3; // converts per-pixel bit depth to per-channel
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
    // An AVIF sequence that loops forever records an indefinite duration (ExifTool reads ~4.6e18 s).
    // asset.duration is an integer column, so a value past its range is no running time at all.
    return milliseconds <= POSTGRES_INT_MAX ? milliseconds : null;
  }

  /** The displayed size of a video's edited file and its path, or undefined when it has none or it cannot be read. */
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

      switch (video.rotation) {
        case -90: {
          tags.Orientation = ExifOrientation.Rotate90CW;
          break;
        }
        case 0: {
          tags.Orientation = ExifOrientation.Horizontal;
          break;
        }
        case 90: {
          tags.Orientation = ExifOrientation.Rotate270CW;
          break;
        }
        case 180: {
          tags.Orientation = ExifOrientation.Rotate180;
          break;
        }
      }
    }

    if (format.duration) {
      tags.Duration = format.duration;
    }

    return { tags, audio, video, packets, format, videoStreams, dataStreams };
  }

  private getHeifOrientation(exifTags: ImmichTags): ExifOrientation | null {
    // https://exiftool.org/TagNames/QuickTime.html#ItemPropCont
    const rotation = typeof exifTags.Rotation === 'number' ? exifTags.Rotation : undefined;
    switch (rotation) {
      case 0: {
        return ExifOrientation.Horizontal;
      }
      case 1: {
        return ExifOrientation.Rotate270CW;
      }
      case 2: {
        return ExifOrientation.Rotate180;
      }
      case 3: {
        return ExifOrientation.Rotate90CW;
      }
      default: {
        return null;
      }
    }
  }
}
