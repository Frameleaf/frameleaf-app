import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { IAnalyticsCollectJob } from 'src/types.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { OnJob } from 'src/decorators.js';
import {
  ANALYTICS_FOCAL_BUCKETS,
  ANALYTICS_ORIENTATIONS,
  ANALYTICS_PHOTO_FORMATS,
  ANALYTICS_VIDEO_RESOLUTIONS,
  AnalyticsBucketDto,
  AnalyticsInsightsDto,
  AnalyticsQueryDto,
  AnalyticsReportResponseDto,
  AnalyticsScopeOption,
  AnalyticsScopesResponseDto,
  AnalyticsVolumeBreakdownDto,
} from 'src/dtos/analytics.dto.js';
import {
  AnalyticsSampleGrain,
  AnalyticsScopeKind,
  AnalyticsSeriesId,
  AnalyticsState,
  JobName,
  JobStatus,
  QueueName,
  StorageFolder,
} from 'src/enum.js';
import {
  AnalyticsInsightRows,
  AnalyticsRepository,
  AnalyticsScopeTargets,
} from 'src/repositories/analytics.repository.js';
import { AssetChecksumRepository } from 'src/repositories/asset-checksum.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { SeenLabelsService } from 'src/services/seen-labels.service.js';
import {
  ANALYTICS_AUTO_RETRIES,
  ANALYTICS_DAY_RETENTION_DAYS,
  ANALYTICS_LENS_LIMIT,
  ANALYTICS_PLACE_LIMIT,
  ANALYTICS_SERIES,
  ANALYTICS_STALE_AFTER_HOURS,
  AnalyticsSampleInsert,
  AnalyticsScope,
  GROWTH_SERIES,
  addDays,
  analyticsScopeKey,
  analyticsScopeValue,
  analyticsWindow,
  backfillGrowth,
  bindGrowth,
  cameraName,
  collectedSeriesFor,
  fixedBuckets,
  groupCameras,
  groupNamed,
  historyState,
  isoDay,
  parseAnalyticsScope,
  parseIsoDay,
  sumIntoBuckets,
  windowDays,
} from 'src/utils/analytics.js';
import { getConfig } from 'src/utils/config.js';
import { getHiddenContentQueryOptions } from 'src/utils/hidden-content.js';

/** ThumbHash's average colour (L, P and Q, each 0-63) as #rrggbb (thumbhash.js `thumbHashToAverageRGBA`). */
const thumbhashColour = ({ l, p, q }: { l: number; p: number; q: number }) => {
  const lum = l / 63;
  const pp = p / 31.5 - 1;
  const qq = q / 31.5 - 1;
  const b = lum - (2 / 3) * pp;
  const r = (3 * lum - b + qq) / 2;
  const g = r - qq;
  const hex = (value: number) =>
    Math.round(Math.max(0, Math.min(1, value)) * 255)
      .toString(16)
      .padStart(2, '0');
  return `#${hex(r)}${hex(g)}${hex(b)}`;
};

const SEASON_OF_MONTH = [
  'winter',
  'winter',
  'spring',
  'spring',
  'spring',
  'summer',
  'summer',
  'summer',
  'autumn',
  'autumn',
  'autumn',
  'winter',
] as const;

const mapMagic = (
  magic: NonNullable<AnalyticsInsightRows['magic']>,
  isAdmin: boolean,
): NonNullable<AnalyticsInsightsDto['magic']> => {
  // Items without a place follow the hemisphere most located items were taken in.
  const located = magic.months.filter((row) => row.south !== null);
  const south = located.filter((row) => row.south).reduce((n, row) => n + row.count, 0);
  const north = located.filter((row) => !row.south).reduce((n, row) => n + row.count, 0);
  const seasons = { spring: 0, summer: 0, autumn: 0, winter: 0 };
  for (const row of magic.months) {
    const southern = row.south ?? south > north;
    // the south's seasons run six months apart from the north's
    const month = southern ? ((row.month + 5) % 12) + 1 : row.month;
    seasons[SEASON_OF_MONTH[month - 1]] += row.count;
  }
  return {
    colourByMonth: magic.colour.map((row) => ({ month: row.month, colour: thumbhashColour(row), photos: row.photos })),
    light: magic.light,
    seasons,
    topTags: magic.topTags,
    farAndWide: magic.farAndWide,
    // FL-1243: the whole server's row count is the administrator's to know
    underTheHood: {
      searchVectors: magic.underTheHood.searchVectors,
      faceVectors: magic.underTheHood.faceVectors,
      previews: magic.underTheHood.previews,
      databaseRows: isAdmin ? magic.underTheHood.databaseRows : 0,
      ...(isAdmin
        ? {
            jxlVariants: magic.underTheHood.jxlVariants,
            jxlAverageBytesSaved: magic.underTheHood.jxlAverageBytesSaved,
            jxlTotalBytesSaved: magic.underTheHood.jxlTotalBytesSaved,
          }
        : {}),
    },
    shutter: magic.shutter.map((row) => ({
      camera: cameraName(row.make, row.model) ?? row.make ?? '',
      count: row.count,
    })),
    seen: magic.seen as NonNullable<AnalyticsInsightsDto['magic']>['seen'],
  };
};

const mapInsights = (rows: AnalyticsInsightRows, items: number, isAdmin: boolean): AnalyticsInsightsDto => {
  const punch = new Map(rows.punchcard.map((cell) => [`${cell.weekday}:${cell.hour}`, cell.count]));
  const keyed = <T extends string>(values: readonly T[], list: Array<{ count: number }>, field: string) =>
    fixedBuckets(
      values,
      list.map((row) => ({ key: (row as Record<string, unknown>)[field] as string, count: row.count })),
    ) as Array<{ key: T; count: number }>;
  const { oldest, largest, longest, videoDurationMs } = rows.records;
  const people = rows.people;

  return {
    hiddenItems: Math.max(0, items - rows.items),
    capturesByYear: rows.years,
    punchcard: Array.from({ length: 7 * 24 }, (_, index) => {
      const weekday = Math.floor(index / 24) + 1;
      const hour = index % 24;
      return { weekday, hour, count: punch.get(`${weekday}:${hour}`) ?? 0 };
    }),
    lenses: groupNamed(rows.lenses, ANALYTICS_LENS_LIMIT),
    focalLengths: keyed(ANALYTICS_FOCAL_BUCKETS, rows.focalLengths, 'bucket'),
    photoFormats: keyed(ANALYTICS_PHOTO_FORMATS, rows.photoFormats, 'format'),
    videoResolutions: keyed(ANALYTICS_VIDEO_RESOLUTIONS, rows.videoResolutions, 'resolution'),
    orientation: keyed(ANALYTICS_ORIENTATIONS, rows.orientation, 'orientation'),
    livePhotos: rows.livePhotos,
    // HDR is only known from a read video stream; with none read the breakdown is left out
    hdr: rows.hdr.probedVideos > 0 ? rows.hdr : null,
    coverage: rows.coverage,
    peopleAndPlaces: people
      ? {
          faces: people.faces,
          itemsWithFaces: people.itemsWithFaces,
          itemsWithoutFaces: Math.max(0, rows.items - people.itemsWithFaces),
          namedPeople: people.namedPeople,
          pets: people.pets,
          topPeople: people.topPeople,
          geotagged: people.geotagged,
          countries: people.countries,
          cities: people.cities,
          places: groupNamed(people.places, ANALYTICS_PLACE_LIMIT),
        }
      : null,
    records: {
      oldestCapture: oldest ? { date: isoDay(oldest.localDateTime), name: oldest.name || null } : null,
      largestFile: largest ? { bytes: largest.bytes, name: largest.name || null } : null,
      longestVideo: longest ? { durationMs: longest.durationMs, name: longest.name || null } : null,
      videoDurationMs,
      videoHours: Math.round(videoDurationMs / 360_000) / 10,
    },
    ...(rows.magic && { magic: mapMagic(rows.magic, isAdmin) }),
  };
};

type ResolvedScope = { scope: AnalyticsScope; label: string; ownerId: string | null };
/** A report without the volume, which is read on every visit. */
type KeptReport = Omit<AnalyticsReportResponseDto, 'host'>;

/**
 * FL-1336: how long one reader's report is reused. Owner's call (2026-11-09): five minutes, with the
 * real reading time shown, so a change made meanwhile shows on the next reading.
 */
const REPORT_REUSE_MS = 5 * 60_000;
/** FL-2205: re-measure generated folder sizes weekly instead of lstatting every thumbnail every night. */
const GENERATED_FOLDER_RECHECK_MS = 7 * 86_400_000;

/**
 * Scoped library analytics (FL-79): the report behind the command center's Library analytics
 * page, and the nightly local collector that gives it history.
 *
 * Who may read what:
 * - `all`, the whole server: administrators.
 * - `account:<id>`: administrators, and the account itself.
 * - `library:<id>`: administrators, and the library's owner.
 * Anybody else gets 403, and a library the reader does not own reads as forbidden whether or not it
 * exists, so the answer never says which ids are real.
 *
 * Nothing here talks to anything but this server's database and library volume, except that "What the AI
 * sees" asks the computer that encodes search text for its labels once per model (`SeenLabelsService`).
 */
/**
 * How long a report waits for "What the AI sees" labels. The first encoding on a server can take a while;
 * it carries on and is cached, so a later report has the panel, and this one is never held up.
 */
const SEEN_LABELS_WAIT_MS = 3000;

@Injectable()
export class AnalyticsService {
  // ponytail: one process's memory, a handful of entries per reader; expired ones go when a new one is read.
  private reports = new Map<string, { report: KeptReport; readAt: number }>();
  private pendingReports = new Map<string, Promise<{ report: KeptReport; settled: boolean }>>();

  constructor(
    private logger: LoggingRepository,
    private analyticsRepository: AnalyticsRepository,
    private storageRepository: StorageRepository,
    private jobRepository: JobRepository,
    private configRepository: ConfigRepository,
    private systemMetadataRepository: SystemMetadataRepository,
    private forkSchemaRepository: AssetChecksumRepository,
    private seenLabels: SeenLabelsService,
  ) {
    this.logger.setContext(AnalyticsService.name);
  }

  /**
   * The labels if they are ready within `ms`, otherwise none for this report (see SEEN_LABELS_WAIT_MS).
   * `settled` is false when they were late or failed, so the report is not kept for the next visit.
   */
  private seenLabelsWithin(ms: number) {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<{ labels: undefined; settled: false }>((resolve) => {
      timer = setTimeout(() => resolve({ labels: undefined, settled: false }), ms);
    });
    // a config lookup that fails must not take the whole report with it
    const labels = this.seenLabels
      .labels()
      .then((labels) => ({ labels, settled: true }))
      .catch((error: unknown) => {
        this.logger.warn(`"What the AI sees" labels are unavailable: ${error}`);
        return { labels: undefined, settled: false };
      });
    return Promise.race([labels, late]).finally(() => clearTimeout(timer));
  }

  /**
   * FL-71: the administrator's "Collect local metrics" and "Keep analytics history for" settings
   * (`analytics` in the system configuration). Daily readings are kept for at most
   * `ANALYTICS_DAY_RETENTION_DAYS`, weekly ones for the chosen history.
   */
  private async getRetention() {
    const { analytics } = await getConfig(
      {
        configRepo: this.configRepository,
        metadataRepo: this.systemMetadataRepository,
        logger: this.logger,
      },
      { withCache: true },
    );
    return {
      enabled: analytics.enabled,
      dayRetentionDays: Math.min(ANALYTICS_DAY_RETENTION_DAYS, analytics.historyDays),
      weekRetentionDays: analytics.historyDays,
    };
  }

  async getScopes(auth: AuthDto): Promise<AnalyticsScopesResponseDto> {
    const targets = await this.analyticsRepository.getScopeTargets();
    const isAdmin = auth.user.isAdmin;
    const scopes: AnalyticsScopeOption[] = [];
    if (isAdmin) {
      scopes.push({
        value: 'all',
        kind: AnalyticsScopeKind.Host,
        label: '',
        userId: null,
        libraryId: null,
        removed: false,
      });
    }
    for (const user of targets.users) {
      if (isAdmin || user.id === auth.user.id) {
        scopes.push({
          value: analyticsScopeValue({ kind: AnalyticsScopeKind.Account, userId: user.id }),
          kind: AnalyticsScopeKind.Account,
          label: user.name,
          userId: user.id,
          libraryId: null,
          removed: !!user.deletedAt,
        });
      }
    }
    for (const library of targets.libraries) {
      if (isAdmin || library.ownerId === auth.user.id) {
        scopes.push({
          value: analyticsScopeValue({ kind: AnalyticsScopeKind.Library, libraryId: library.id }),
          kind: AnalyticsScopeKind.Library,
          label: library.name,
          userId: library.ownerId,
          libraryId: library.id,
          removed: !!library.deletedAt,
        });
      }
    }
    return { scopes };
  }

  /**
   * FL-1336: a report takes seconds on a large library, so the same reader gets the same reading back
   * for `REPORT_REUSE_MS`. It is read again sooner when the collector records a new reading ("Count now",
   * the nightly run). "Library read" stays the time it was read; free space is read live every time.
   */
  async getReport(auth: AuthDto, dto: AnalyticsQueryDto): Promise<AnalyticsReportResponseDto> {
    const now = new Date();
    const resolved = await this.resolveScope(auth, dto.scope);
    const scopeKey = analyticsScopeKey(resolved.scope);
    const isHost = resolved.scope.kind === AnalyticsScopeKind.Host;
    const summaryOnly = dto.summaryOnly === true;
    // Everything that decides what this reader may see: a Locked session's hidden people, pets and tags,
    // an unlocked session's revealed Locked items, sensitive content, administrator or not.
    const fullKey = JSON.stringify([
      auth.user.id,
      auth.user.isAdmin,
      getHiddenContentQueryOptions(auth),
      scopeKey,
      dto.range,
    ]);
    const key = summaryOnly ? `${fullKey}:summary` : fullKey;
    const lastObservedAt = await this.analyticsRepository.getLatestObservation(scopeKey);
    const observedIso = lastObservedAt?.toISOString() ?? null;
    const isFresh = (entry: { report: KeptReport; readAt: number } | undefined) =>
      !!entry && now.getTime() - entry.readAt < REPORT_REUSE_MS && entry.report.history.lastObservedAt === observedIso;

    // A fresh full report already satisfies a summary-only request with zero database work.
    const summaryEntry = this.reports.get(`${fullKey}:summary`);
    let kept = summaryOnly && isFresh(this.reports.get(fullKey)) ? this.reports.get(fullKey) : this.reports.get(key);
    if (!isFresh(kept)) {
      const pendingKey = `${key}:${observedIso ?? 'none'}`;
      let pending = this.pendingReports.get(pendingKey);
      if (!pending) {
        const reusableSummary = !summaryOnly && isFresh(summaryEntry) ? summaryEntry!.report : undefined;
        pending = this.readReport(auth, dto, resolved, now, lastObservedAt, reusableSummary).finally(() => {
          if (this.pendingReports.get(pendingKey) === pending) {
            this.pendingReports.delete(pendingKey);
          }
        });
        this.pendingReports.set(pendingKey, pending);
      }
      const { report, settled } = await pending;
      kept = { report, readAt: now.getTime() };
      for (const [other, entry] of this.reports) {
        if (now.getTime() - entry.readAt >= REPORT_REUSE_MS) {
          this.reports.delete(other);
        }
      }
      if (settled) {
        this.reports.set(key, kept);
      }
    }

    const host = await this.readHost(now);
    // FL-79: what uses the volume, for the administrator's whole-server report only
    // Only against a live volume reading: a stale or unknown volume is never mixed with the live
    // originals and database sizes.
    host.breakdown =
      isHost && host.state === AnalyticsState.Measured
        ? await this.readVolumeBreakdown(host.volumeUsedBytes, kept!.report.summary)
        : null;
    return { ...kept!.report, host };
  }

  private async readReport(
    auth: AuthDto,
    dto: AnalyticsQueryDto,
    { scope, label, ownerId }: ResolvedScope,
    now: Date,
    lastObservedAt: Date | null,
    cachedSummary?: KeptReport,
  ): Promise<{ report: KeptReport; settled: boolean }> {
    const window = analyticsWindow(dto.range, now);
    const scopeKey = analyticsScopeKey(scope);
    const isHost = scope.kind === AnalyticsScopeKind.Host;
    const summaryOnly = dto.summaryOnly === true;
    const reuseSummary =
      !summaryOnly &&
      cachedSummary &&
      cachedSummary.from === window.from &&
      cachedSummary.through === window.through &&
      cachedSummary.series.length === window.buckets.length
        ? cachedSummary
        : undefined;

    // FL-79: people, places and file names are the owner's own; nobody else (an administrator, the
    // whole server) is told them, and Locked people and pets stay unnamed while the session is locked
    const readsOwnScope = !!ownerId && ownerId === auth.user.id;
    let settled = true;
    // Only scan asset additions when the collected growth series has leading gaps to rebuild.
    const growthPromise = reuseSummary
      ? Promise.resolve(null)
      : this.analyticsRepository.getSamples(scopeKey, GROWTH_SERIES, parseIsoDay(window.from)).then(async (samples) => {
          const bound = bindGrowth(window.buckets, samples);
          const firstRead = bound.findIndex((row) => row.observedAt !== null);
          if (firstRead <= 0) {
            return bound;
          }
          const added = await this.analyticsRepository.getAddedByDay(scope, window.from, window.through);
          return backfillGrowth(window.buckets, bound, added);
        });

    const [inventory, physical, arrivals, captures, albums, processing, growth, insights, retention] =
      await Promise.all([
        reuseSummary ? Promise.resolve(null) : this.analyticsRepository.getInventory(scope),
        reuseSummary ? Promise.resolve(null) : this.analyticsRepository.getPhysical(scope),
        summaryOnly
          ? Promise.resolve([])
          : this.analyticsRepository.getArrivalsByDay(scope, window.from, window.through),
        summaryOnly
          ? Promise.resolve([])
          : this.analyticsRepository.getCapturesByDay(scope, window.from, window.through),
        summaryOnly ? Promise.resolve([]) : this.analyticsRepository.getAlbums(scope, auth.user.id),
        !summaryOnly && isHost
          ? this.analyticsRepository.getProcessingByDay(window.from, window.through)
          : Promise.resolve(null),
        growthPromise,
        summaryOnly
          ? Promise.resolve(null)
          : (readsOwnScope
              ? this.seenLabelsWithin(SEEN_LABELS_WAIT_MS)
              : Promise.resolve({ labels: undefined, settled: true })
            ).then((seen) => {
              settled = seen.settled;
              return this.analyticsRepository.getInsights(scope, {
                ownerId: readsOwnScope ? ownerId : null,
                suppressedPersonIds: auth.hiddenContent?.personIds ?? [],
                suppressedPetIds: auth.hiddenContent?.petIds ?? [],
                privacy: getHiddenContentQueryOptions(auth),
                seenLabels: seen.labels,
              });
            }),
        reuseSummary ? Promise.resolve(null) : this.getRetention(),
      ]);

    // `getInsights` computes cameras from the same filtered temp table; only fall back if absent (e.g. unit-test stubs).
    const cameras = summaryOnly
      ? []
      : (insights?.cameras ?? (await this.analyticsRepository.getCameras(scope, getHiddenContentQueryOptions(auth))));

    const items = reuseSummary ? reuseSummary.summary.items : inventory!.photos + inventory!.videos;
    const arrivalTotals = sumIntoBuckets(window.buckets, arrivals, ['photos', 'videos'] as const);
    const processingTotals = processing
      ? sumIntoBuckets(window.buckets, processing, ['completed', 'failed'] as const)
      : null;

    const series: AnalyticsBucketDto[] = window.buckets.map((bucket, index) => ({
      key: bucket.key,
      from: bucket.from,
      through: bucket.through,
      partial: bucket.partial,
      photos: arrivalTotals[index].photos,
      videos: arrivalTotals[index].videos,
      completed: processingTotals ? processingTotals[index].completed : null,
      failed: processingTotals ? processingTotals[index].failed : null,
      items: reuseSummary ? reuseSummary.series[index].items : growth![index][AnalyticsSeriesId.LibraryItems],
      logicalBytes: reuseSummary
        ? reuseSummary.series[index].logicalBytes
        : growth![index][AnalyticsSeriesId.LibraryLogicalBytes],
      physicalBytes: reuseSummary
        ? reuseSummary.series[index].physicalBytes
        : growth![index][AnalyticsSeriesId.LibraryPhysicalBytes],
      observedAt: reuseSummary
        ? reuseSummary.series[index].observedAt
        : (growth![index].observedAt?.toISOString() ?? null),
      rebuilt: reuseSummary ? reuseSummary.series[index].rebuilt : growth![index].rebuilt === true,
    }));

    const capturedByDay = new Map(captures.map((row) => [row.day, row.items]));
    const uploadedByDay = new Map(arrivals.map((row) => [row.day, row.photos + row.videos]));
    const days = summaryOnly
      ? []
      : windowDays(window).map((date) => ({
          date,
          captured: capturedByDay.get(date) ?? 0,
          uploaded: uploadedByDay.get(date) ?? 0,
        }));

    const albumRows = albums.map((album) => ({
      ...album,
      owned: isHost || album.ownerId === ownerId,
      shared: album.members > 0,
    }));
    const listed = albumRows.filter((album) => album.viewerHasAccess);

    const attempts = processing?.reduce((sum, row) => sum + row.completed + row.failed, 0) ?? 0;
    const costed = processing?.reduce((sum, row) => sum + row.costed, 0) ?? 0;
    const cost = processing?.reduce((sum, row) => sum + row.costUsd, 0) ?? 0;

    const favorite = reuseSummary ? 0 : inventory!.favoritePhotos + inventory!.favoriteVideos;
    const metadataRow = (
      field: 'captureDate' | 'location' | 'cameraModel' | 'aiDescription' | 'checksum',
      present: number,
    ) => ({
      field,
      present,
      missing: items - present,
      total: items,
    });

    const report: KeptReport = {
      scope: analyticsScopeValue(scope),
      scopeKind: scope.kind,
      scopeLabel: label,
      range: dto.range,
      from: window.from,
      through: window.through,
      generatedAt: now.toISOString(),
      definitions: ANALYTICS_SERIES.map((definition) => ({
        ...definition,
        scopes: [...definition.scopes],
        available: definition.scopes.includes(scope.kind),
      })),
      summary: reuseSummary
        ? reuseSummary.summary
        : {
            items,
            photos: inventory!.photos,
            videos: inventory!.videos,
            raw: inventory!.raw,
            files: inventory!.files,
            unmeasuredFiles: inventory!.unmeasuredFiles,
            logicalBytes: inventory!.logicalBytes,
            uploadedLogicalBytes: inventory!.uploadedLogicalBytes,
            externalLogicalBytes: inventory!.externalLogicalBytes,
            physicalBytes: physical!.physicalBytes,
            uploadedPhysicalBytes: physical!.uploadedPhysicalBytes,
            externalPhysicalBytes: physical!.externalPhysicalBytes,
            savedBytes: Math.max(0, inventory!.logicalBytes - physical!.physicalBytes),
            duplicateReferences: physical!.sharedReferences,
          },
      history: reuseSummary
        ? reuseSummary.history
        : {
            state: historyState(lastObservedAt, now),
            lastObservedAt: lastObservedAt?.toISOString() ?? null,
            staleAfterHours: ANALYTICS_STALE_AFTER_HOURS,
            dayRetentionDays: retention!.dayRetentionDays,
            weekRetentionDays: retention!.weekRetentionDays,
          },
      series,
      days,
      cameras: groupCameras(cameras.map((row) => ({ name: cameraName(row.make, row.model), count: row.items }))),
      metadata: reuseSummary
        ? reuseSummary.metadata
        : [
            metadataRow('captureDate', inventory!.withCaptureDate),
            metadataRow('location', inventory!.withLocation),
            metadataRow('cameraModel', inventory!.withCameraModel),
            metadataRow('aiDescription', inventory!.withAiDescription),
            metadataRow('checksum', items),
          ],
      views: reuseSummary
        ? reuseSummary.views
        : [
            {
              view: 'timeline',
              photos: inventory!.timelinePhotos,
              videos: inventory!.timelineVideos,
              total: inventory!.timelinePhotos + inventory!.timelineVideos,
              overlaps: false,
            },
            {
              view: 'favorites',
              photos: inventory!.favoritePhotos,
              videos: inventory!.favoriteVideos,
              total: favorite,
              overlaps: true,
            },
            {
              view: 'archive',
              photos: inventory!.archivePhotos,
              videos: inventory!.archiveVideos,
              total: inventory!.archivePhotos + inventory!.archiveVideos,
              overlaps: false,
            },
            {
              view: 'trash',
              photos: inventory!.trashPhotos,
              videos: inventory!.trashVideos,
              total: inventory!.trashPhotos + inventory!.trashVideos,
              overlaps: false,
            },
          ],
      albums: {
        total: albumRows.length,
        owned: albumRows.filter((album) => album.owned).length,
        shared: albumRows.filter((album) => album.shared).length,
        ownedShared: albumRows.filter((album) => album.owned && album.shared).length,
        notShared: albumRows.filter((album) => album.owned && !album.shared).length,
        unlisted: albumRows.length - listed.length,
        albums: listed.map((album) => ({
          id: album.id,
          name: album.name,
          ownerName: album.ownerName,
          owned: album.owned,
          shared: album.shared,
        })),
      },
      processing: {
        available: isHost,
        attempts,
        completed: processing?.reduce((sum, row) => sum + row.completed, 0) ?? 0,
        failed: processing?.reduce((sum, row) => sum + row.failed, 0) ?? 0,
        durationMs: processing?.reduce((sum, row) => sum + row.durationMs, 0) ?? 0,
        estimatedCostUsd: costed > 0 ? Number(cost.toFixed(4)) : null,
        costedAttempts: costed,
        uncostedAttempts: attempts - costed,
      },
      ...(insights && { insights: mapInsights(insights, items, auth.user.isAdmin) }),
    };
    return { report, settled };
  }

  /**
   * The nightly collector, its retention and its downsampling. Idempotent: a second run the same
   * day rewrites that day's readings. A failure gets exactly one automatic retry a few minutes
   * later; a second failure is logged and waits for the next night or a manual run from the jobs
   * page (`analytics-collect`).
   */
  @OnJob({ name: JobName.AnalyticsCollect, queue: QueueName.BackgroundTask })
  async handleCollect(data: IAnalyticsCollectJob = {}): Promise<JobStatus> {
    const attempt = data.attempt ?? 0;
    try {
      const retention = await this.getRetention();
      if (!retention.enabled) {
        // FL-71: local metrics are off; the history already kept stays until it is turned back on
        return JobStatus.Skipped;
      }
      await this.collect(new Date(), retention);
      return JobStatus.Success;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (attempt < ANALYTICS_AUTO_RETRIES) {
        this.logger.warn(`Analytics collection failed; retrying once: ${message}`);
        await this.jobRepository.queue({ name: JobName.AnalyticsCollect, data: { attempt: attempt + 1 } });
      } else {
        this.logger.error(`Analytics collection failed again; history has a gap until the next run: ${message}`);
      }
      return JobStatus.Failed;
    }
  }

  private async collect(now: Date, retention: { dayRetentionDays: number; weekRetentionDays: number }) {
    const day = isoDay(now);
    const bucketStart = parseIsoDay(day);
    const [targets, snapshot] = await Promise.all([
      this.analyticsRepository.getScopeTargets(),
      this.analyticsRepository.getCollectorSnapshot(),
    ]);

    const samples: AnalyticsSampleInsert[] = [];
    const add = (scope: AnalyticsScope, series: AnalyticsSeriesId, value: number) => {
      samples.push({
        series,
        scopeKey: analyticsScopeKey(scope),
        userId: scope.kind === AnalyticsScopeKind.Account ? scope.userId : null,
        libraryId: scope.kind === AnalyticsScopeKind.Library ? scope.libraryId : null,
        grain: AnalyticsSampleGrain.Day,
        bucketStart,
        value,
        observedAt: now,
      });
    };

    const find = (kind: AnalyticsScopeKind, id: string | null) =>
      snapshot.find((row) => row.kind === kind && row.id === id);
    const addLibrarySeries = (scope: AnalyticsScope, id: string | null) => {
      const row = find(scope.kind, id);
      add(scope, AnalyticsSeriesId.LibraryItems, row?.items ?? 0);
      add(scope, AnalyticsSeriesId.LibraryPhotos, row?.photos ?? 0);
      add(scope, AnalyticsSeriesId.LibraryVideos, row?.videos ?? 0);
      add(scope, AnalyticsSeriesId.LibraryLogicalBytes, row?.logicalBytes ?? 0);
      add(scope, AnalyticsSeriesId.LibraryPhysicalBytes, row?.physicalBytes ?? 0);
    };

    addLibrarySeries({ kind: AnalyticsScopeKind.Host }, null);
    for (const user of targets.users) {
      addLibrarySeries({ kind: AnalyticsScopeKind.Account, userId: user.id }, user.id);
    }
    for (const library of targets.libraries) {
      addLibrarySeries({ kind: AnalyticsScopeKind.Library, libraryId: library.id }, library.id);
    }

    try {
      const disk = await this.storageRepository.checkDiskUsage(StorageCore.getBaseFolder(StorageFolder.Library));
      add({ kind: AnalyticsScopeKind.Host }, AnalyticsSeriesId.HostVolumeUsedBytes, disk.total - disk.free);
      add({ kind: AnalyticsScopeKind.Host }, AnalyticsSeriesId.HostCapacityBytes, disk.total);
    } catch (error) {
      // A volume that cannot be read tonight is a gap in its history, never a zero.
      this.logger.warn(
        `Analytics could not read the library volume: ${error instanceof Error ? error.message : error}`,
      );
    }

    // FL-79: the generated files (thumbnails and previews, encoded video) behind the storage donut,
    // each read on its own so one failure keeps the other's reading. A folder on another device than
    // the library is recorded as on another disk, so it is never subtracted from the library volume.
    const libraryDevice = await this.storageRepository.getDevice(StorageCore.getBaseFolder(StorageFolder.Library));
    const latestGenerated = new Map(
      (
        await this.analyticsRepository.getLatestHostSamples([
          AnalyticsSeriesId.HostThumbnailBytes,
          AnalyticsSeriesId.HostThumbnailOtherDiskBytes,
          AnalyticsSeriesId.HostEncodedVideoBytes,
          AnalyticsSeriesId.HostEncodedVideoOtherDiskBytes,
        ])
      ).map((sample) => [sample.series, sample]),
    );
    const folders = [
      [StorageFolder.Thumbnails, AnalyticsSeriesId.HostThumbnailBytes, AnalyticsSeriesId.HostThumbnailOtherDiskBytes],
      [
        StorageFolder.EncodedVideo,
        AnalyticsSeriesId.HostEncodedVideoBytes,
        AnalyticsSeriesId.HostEncodedVideoOtherDiskBytes,
      ],
    ] as const;
    for (const [folder, onVolume, otherDisk] of folders) {
      try {
        const path = StorageCore.getBaseFolder(folder);
        const device = await this.storageRepository.getDevice(path);
        if (device === null || libraryDevice === null) continue;
        const elsewhere = device !== libraryDevice;
        const series = elsewhere ? otherDisk : onVolume;
        const otherSeries = elsewhere ? onVolume : otherDisk;
        const latest = latestGenerated.get(series);
        const movedFromOther = latestGenerated.get(otherSeries);
        const fresh =
          latest &&
          (!movedFromOther || latest.observedAt >= movedFromOther.observedAt) &&
          now.getTime() - latest.observedAt.getTime() < GENERATED_FOLDER_RECHECK_MS;
        if (fresh) continue;
        add({ kind: AnalyticsScopeKind.Host }, series, await this.storageRepository.getFolderBytes(path));
      } catch (error) {
        this.logger.warn(
          `Analytics could not measure the ${folder} folder: ${error instanceof Error ? error.message : error}`,
        );
      }
    }

    // Only series the registry marks as collected for each scope kind reach the table.
    const allowed = new Set(
      [AnalyticsScopeKind.Host, AnalyticsScopeKind.Account, AnalyticsScopeKind.Library].flatMap((kind) =>
        collectedSeriesFor(kind).map((series) => `${kind}:${series}`),
      ),
    );
    const scopeKindOf = (key: string) => (key === 'host' ? AnalyticsScopeKind.Host : key.split(':', 1)[0]);
    await this.analyticsRepository.upsertSamples(
      samples.filter((sample) => allowed.has(`${scopeKindOf(sample.scopeKey)}:${sample.series}`)),
    );

    const removed = await this.analyticsRepository.applyRetention(
      parseIsoDay(addDays(day, -retention.dayRetentionDays)),
      parseIsoDay(addDays(day, -retention.weekRetentionDays)),
    );
    this.logger.log(
      `Analytics collected ${samples.length} readings; downsampled ${removed.downsampled}, removed ${removed.deleted}`,
    );
  }

  /**
   * What uses the library volume (FL-79, the template's storage donut): originals (uploaded, and external libraries on this volume),
   * generated previews and encoded video (measured by the nightly collector), the database, and
   * the rest of the volume used. The parts and `otherBytes` add up to `volumeUsedBytes`; when the
   * measured parts are larger (a database on another disk, say) `otherBytes` is 0 and
   * `exceedsUsed` says so. Nothing here is estimated.
   */
  private async readVolumeBreakdown(
    volumeUsedBytes: number | null,
    physical: { uploadedPhysicalBytes: number; externalPhysicalBytes: number },
  ): Promise<AnalyticsVolumeBreakdownDto | null> {
    if (volumeUsedBytes === null) {
      return null;
    }
    // External libraries are the owner's own photos too: they count with the originals when every
    // import folder is on the library volume.
    // ponytail: all-or-nothing; per-library bytes if one server mixes volumes for its libraries.
    const externalOnVolume = await this.externalLibrariesOnVolume();
    const originalsBytes = physical.uploadedPhysicalBytes + (externalOnVolume ? physical.externalPhysicalBytes : 0);
    const [databaseBytes, generated] = await Promise.all([
      this.analyticsRepository.getDatabaseBytes(),
      this.analyticsRepository.getLatestHostSamples([
        AnalyticsSeriesId.HostThumbnailBytes,
        AnalyticsSeriesId.HostThumbnailOtherDiskBytes,
        AnalyticsSeriesId.HostEncodedVideoBytes,
        AnalyticsSeriesId.HostEncodedVideoOtherDiskBytes,
      ]),
    ]);
    // The newest reading of a folder decides where it is, on the library volume or another disk.
    const newest = (onVolume: AnalyticsSeriesId, otherDisk: AnalyticsSeriesId) => {
      const here = generated.find((sample) => sample.series === onVolume);
      const there = generated.find((sample) => sample.series === otherDisk);
      if (here && (!there || here.observedAt >= there.observedAt)) {
        return { value: here.value, observedAt: here.observedAt, elsewhere: false };
      }
      return there ? { value: there.value, observedAt: there.observedAt, elsewhere: true } : undefined;
    };
    const previews = newest(AnalyticsSeriesId.HostThumbnailBytes, AnalyticsSeriesId.HostThumbnailOtherDiskBytes);
    const encoded = newest(AnalyticsSeriesId.HostEncodedVideoBytes, AnalyticsSeriesId.HostEncodedVideoOtherDiskBytes);
    const observed = [previews, encoded].filter((sample) => sample !== undefined).map((sample) => sample.observedAt);
    const onVolume = (part?: { value: number; elsewhere: boolean }) => (part && !part.elsewhere ? part.value : 0);
    const measured = originalsBytes + onVolume(previews) + onVolume(encoded) + databaseBytes;
    return {
      originalsBytes,
      previewsBytes: previews?.value ?? null,
      encodedVideoBytes: encoded?.value ?? null,
      onOtherDisk: [
        ...(previews?.elsewhere ? (['previews'] as const) : []),
        ...(encoded?.elsewhere ? (['encodedVideo'] as const) : []),
      ],
      generatedObservedAt:
        observed.length > 0 ? new Date(Math.min(...observed.map((date) => date.getTime()))).toISOString() : null,
      databaseBytes,
      otherBytes: Math.max(0, volumeUsedBytes - measured),
      exceedsUsed: measured > volumeUsedBytes,
    };
  }

  /** Whether every external library import folder is readable and on the library volume. */
  private async externalLibrariesOnVolume(): Promise<boolean> {
    const paths = await this.analyticsRepository.getExternalImportPaths();
    if (paths.length === 0) {
      return false;
    }
    const libraryDevice = await this.storageRepository.getDevice(StorageCore.getBaseFolder(StorageFolder.Library));
    const devices = await Promise.all(paths.map((path) => this.storageRepository.getDevice(path)));
    return libraryDevice !== null && devices.every((device) => device === libraryDevice);
  }

  /**
   * The library volume now. If it cannot be read, the newest collected reading stands in, marked
   * stale when it is old; with neither, every value is unknown. Never an estimate.
   */
  private async readHost(now: Date): Promise<AnalyticsReportResponseDto['host']> {
    try {
      const disk = await this.storageRepository.checkDiskUsage(StorageCore.getBaseFolder(StorageFolder.Library));
      return {
        state: AnalyticsState.Measured,
        observedAt: now.toISOString(),
        volumeUsedBytes: disk.total - disk.free,
        capacityBytes: disk.total,
        freeBytes: disk.available,
      };
    } catch {
      const samples = await this.analyticsRepository.getLatestHostSamples();
      const used = samples.find((sample) => sample.series === AnalyticsSeriesId.HostVolumeUsedBytes);
      const capacity = samples.find((sample) => sample.series === AnalyticsSeriesId.HostCapacityBytes);
      if (!used || !capacity) {
        return {
          state: AnalyticsState.Unknown,
          observedAt: null,
          volumeUsedBytes: null,
          capacityBytes: null,
          freeBytes: null,
        };
      }
      const observedAt = new Date(Math.min(used.observedAt.getTime(), capacity.observedAt.getTime()));
      return {
        state: historyState(observedAt, now),
        observedAt: observedAt.toISOString(),
        volumeUsedBytes: used.value,
        capacityBytes: capacity.value,
        // Free space is only ever read, never derived from other readings.
        freeBytes: null,
      };
    }
  }

  private async resolveScope(auth: AuthDto, value: string): Promise<ResolvedScope> {
    const scope = parseAnalyticsScope(value);
    if (!scope) {
      throw new BadRequestException('Scope must be all, account:<id> or library:<id>');
    }
    const isAdmin = auth.user.isAdmin;
    switch (scope.kind) {
      case AnalyticsScopeKind.Host: {
        if (!isAdmin) {
          throw new ForbiddenException('Only administrators can read analytics for the whole server');
        }
        return { scope, label: '', ownerId: null };
      }
      case AnalyticsScopeKind.Account: {
        if (!isAdmin && scope.userId !== auth.user.id) {
          throw new ForbiddenException('You can only read analytics for your own account');
        }
        const user = (await this.getTargets()).users.find((item) => item.id === scope.userId);
        if (!user) {
          throw new NotFoundException('Account not found');
        }
        return { scope, label: user.name, ownerId: user.id };
      }
      case AnalyticsScopeKind.Library: {
        const library = (await this.getTargets()).libraries.find((item) => item.id === scope.libraryId);
        if (!isAdmin && library?.ownerId !== auth.user.id) {
          throw new ForbiddenException('You can only read analytics for your own libraries');
        }
        if (!library) {
          throw new NotFoundException('Library not found');
        }
        return { scope, label: library.name, ownerId: library.ownerId };
      }
    }
  }

  private getTargets(): Promise<AnalyticsScopeTargets> {
    return this.analyticsRepository.getScopeTargets();
  }
}
