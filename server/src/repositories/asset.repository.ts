import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import {
  type Insertable,
  type Kysely,
  type NotNull,
  type RawBuilder,
  type Selectable,
  type ShallowDehydrateObject,
  type Transaction,
  type Updateable,
  sql,
} from 'kysely';
import { jsonArrayFrom } from 'kysely/helpers/postgres';
import { isEmpty, isUndefined, omitBy } from 'lodash-es';
import { InjectKysely } from 'nestjs-kysely';
import { createHash, randomUUID } from 'node:crypto';
import type { LockableProperty, Stack } from 'src/database.js';
import type { AssetDevelopRevisionStatus } from 'src/dtos/asset-develop.dto.js';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { AssetLedgerAddedVia, AssetLedgerReason } from 'src/repositories/asset-ledger.repository.js';
import type { DB } from 'src/schema/index.js';
import type { AssetExifTable } from 'src/schema/tables/asset-exif.table.js';
import type { AssetFileTable } from 'src/schema/tables/asset-file.table.js';
import type { AssetJobStatusTable } from 'src/schema/tables/asset-job-status.table.js';
import type { AssetMetadataTable } from 'src/schema/tables/asset-metadata.table.js';
import type { NoteTables } from 'src/schema/tables/asset-note.table.js';
import type { AssetTable } from 'src/schema/tables/asset.table.js';
import type { FontFacts } from 'src/utils/font-file.js';
import type { HiddenContentFilter, HiddenContentQueryOptions } from 'src/utils/hidden-content.js';
import type { LockedVisibilityOptions } from 'src/utils/locked-visibility.js';
import {
  Chunked,
  ChunkedArray,
  ChunkedSet,
  DATABASE_PARAMETER_CHUNK_SIZE,
  DummyValue,
  GenerateSql,
} from 'src/decorators.js';
import {
  AlbumUserRole,
  AssetFileType,
  AssetLockReason,
  AssetMetadataKey,
  AssetOrder,
  AssetOrderBy,
  AssetStatus,
  AssetType,
  AssetVisibility,
  CalendarHeatmapType,
  ImageEnrichmentFilter,
  LibraryScope,
  LibraryThumbnailMode,
  LibraryViewScope,
  MediaHealthCategory,
  MediaHealthStatus,
  TimeBucketDateType,
} from 'src/enum.js';
import { publicationDatabase } from 'src/queue/transaction.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { recordLedgerAdded } from 'src/repositories/asset-ledger.repository.js';
import { noteOwnLibraryChoice } from 'src/repositories/boards-library.repository.js';
import {
  type UpsertExifOptions,
  executeClearLocation,
  executeSetDateTimeOriginal,
  executeSetDateTimeOriginals,
  executeUnlockProperties,
  executeUpdateAllExif,
  executeUpdateDateTimeOriginal,
  executeUpdateDateTimes,
  executeUpdateTagsForAssets,
  executeUpsertExif,
} from 'src/repositories/internal/asset-exif.js';
import { executeLockInTx, executeUnlockInTx, getLockGroupIdsQuery } from 'src/repositories/internal/asset-locking.js';
import {
  type AssetFileMove,
  type AssetFileMoveOperations,
  type AssetFileMoveResult,
  type AssetFileRelease,
  type DeletedOwnerAsset,
  type RemovedAsset,
  executeAssetMoveFile,
  executeAssetRemove,
  executeDeleteAllOwnerAssets,
  isPathNamedByOthersQuery,
  readRemovedPathsTx,
  saveMovedPathTx,
  studioHdrSourceFingerprint,
} from 'src/repositories/internal/asset-removal.js';
import {
  CALENDAR_PAGE_CACHE_SIZE,
  TIMELINE_HIGHLIGHTS_CACHE_SIZE,
  TIMELINE_HIGHLIGHTS_TTL_MS,
  TIMELINE_PLAN_CACHE_SIZE,
  TIMELINE_SNAPSHOT_TRUST_MS,
  TIMELINE_SUMMARY_STORED_PER_USER,
  TIMELINE_SUMMARY_TOUCH_MS,
  type TimeBucketItem,
  type TimeBucketOptions,
  type TimelineCalendarPage,
  type TimelineHighlightItem,
  type TimelineHighlightOptions,
  type TimelineOrderedPage,
  type TimelineOrderedSort,
  addedTimeZoneExpr,
  buildTimelineAssetsQuery,
  buildTimelineHighlightsQuery,
  executeSortedTimeBucketLookup,
  executeTimelineAssetColumns,
  isNonUtcAddedTimeZone,
  timelineBucketDateExpr,
} from 'src/repositories/internal/asset-timeline.js';
import { mayHaveHiddenSince } from 'src/repositories/internal/hidden-since.js';
import { SmartAlbumRepository } from 'src/repositories/smart-album.repository.js';
import { getLivePhotoMotion } from 'src/utils/asset.util.js';
import {
  anyUuid,
  asUuid,
  hasHiddenLockedPrimary,
  hiddenContentAssetIdExists,
  hiddenContentOrOthersRules,
  lockAssetRowsForExif,
  needsPin,
  removeUndefinedKeys,
  truncatedDate,
  unnest,
  withDefaultVisibility,
  withEdits,
  withExif,
  withFaces,
  withFacesAndPeople,
  withFilePath,
  withFiles,
  withHiddenContentFilter,
  withLibrary,
  withLockedOwnerScope,
  withNsfwAssets,
  withOwner,
  withSmartSearch,
  withTags,
} from 'src/utils/database.js';
import { hasGoodDate } from 'src/utils/date-sanity.js';
import { liveICloudSuccessor } from 'src/utils/icloud-successor.js';
import { normalizeImportPath } from 'src/utils/library-paths.js';
import { libraryScopePredicate } from 'src/utils/library-scope.js';
import { encryptsFilesOf } from 'src/utils/locked-encryption-set.js';
import { lockAssetRowsInOrder, onStacksJoined, otherStackMembers } from 'src/utils/locked-stacks.js';
import {
  isLocked,
  isLockedRow,
  isNotLocked,
  isOnTimelineWhateverLock,
  isTimelineVisible,
  visibilityIn,
  visibilityIs,
} from 'src/utils/locked.js';
import { mimeTypes } from 'src/utils/mime-types.js';
import { globToPostgresRegex } from 'src/utils/misc.js';
import { deriveIsNsfwFromMetadata } from 'src/utils/nsfw.js';
import { savedDevelopId } from 'src/utils/saved-develop.js';
import { resendSharedDetails } from 'src/utils/shared-details.js';
import { escapeLikeTerm } from 'src/utils/trash-review.js';

/** Recognises a private note without holding its text (FL-2490): its length in characters, and a digest. */
export type NoteMark = { length: number; hash: string };

const noteHash = (note: RawBuilder<unknown>) =>
  sql<string>`encode(sha256(convert_to(asset_note."assetId"::text || ${note}, 'UTF8')), 'hex')`;

// ============================================================================
// Public Types & Re-Exports
// ============================================================================

export {
  ASSET_MOVE_PATH_TYPES,
  type AssetFileMove,
  type AssetFileMoveOperations,
  type AssetFileMoveResult,
  type AssetFileRelease,
  type AssetMovePathType,
  type AssetPendingMove,
  type RemovedAsset,
  getStagedMovePath,
} from 'src/repositories/internal/asset-removal.js';
export {
  type BoundingBox,
  CUSTOM_ORDER_UNPLACED,
  TIMELINE_HIGHLIGHT_PLACES,
  type TimeBucketItem,
  type TimeBucketOptions,
  type TimelineBestPhotos,
  type TimelineCalendarPage,
  type TimelineHighlightItem,
  type TimelineHighlightOptions,
  type TimelineOrderedPage,
  type TimelineOrderedSort,
} from 'src/repositories/internal/asset-timeline.js';

export type AssetStats = Record<AssetType, number>;

export type StudioHdrIntermediateStatus = 'ready' | 'ineligible' | 'failed';

export type StudioHdrIntermediateState = {
  assetId: string;
  ownerId: string;
  edited: boolean;
  current: boolean;
  status: StudioHdrIntermediateStatus | null;
  path: string | null;
  createdAt: Date | null;
};

export interface DescriptionStats {
  totalAssets: number;
  withDescription: number;
  withoutDescription: number;
}

export interface YearMonthDay {
  day: number;
  month: number;
  year: number;
}

interface AssetStatsOptions extends HiddenContentQueryOptions {
  libraryScope?: LibraryViewScope;
  isFavorite?: boolean;
  isTrashed?: boolean;
  visibility?: AssetVisibility;
}

type AssetChecksumOptions = HiddenContentQueryOptions & LockedVisibilityOptions;

interface LivePhotoSearchOptions {
  ownerId: string;
  libraryId?: string | null;
  livePhotoCID: string;
  otherAssetId: string;
  type: AssetType;
}

interface AssetExploreFieldOptions extends HiddenContentQueryOptions {
  maxFields: number;
  minAssetsPerField: number;
}

interface AssetGetByChecksumOptions {
  ownerId: string;
  checksum: Buffer;
  libraryId?: string;
}

type UpsertAssetFile = Pick<Insertable<AssetFileTable>, 'assetId' | 'path' | 'type'> &
  Partial<
    Pick<
      Insertable<AssetFileTable>,
      'physicalFileId' | 'renditionIdentity' | 'isEdited' | 'isProgressive' | 'isTransparent'
    >
  >;

interface GetByIdsRelations {
  exifInfo?: boolean;
  faces?: {
    person?: boolean;
    withDeleted?: boolean;
    viewingUserId?: string;
  };
  files?: boolean;
  library?: boolean;
  owner?: boolean;
  smartSearch?: boolean;
  stack?: {
    assets?: boolean;
    lockedOwnerId?: string;
  };
  tags?: boolean;
  edits?: boolean;
}

type CalendarMonths = Map<string, { fingerprint: string; pages: TimeBucketItem[] }>;
type RankedPage = TimeBucketItem & { fingerprint?: string };
type ICloudContributorsRow = { parsed: unknown; asset: unknown; master: unknown; account: string | null };

const timelineFilterExample: TimeBucketOptions = {
  filter: {
    make: { like: DummyValue.STRING },
    personIds: { all: [DummyValue.UUID, DummyValue.UUID_1] },
    takenAt: { gte: DummyValue.DATE },
    or: [{ city: { eq: DummyValue.STRING } }, { rating: { gte: 4 } }],
  },
  imageEnrichment: ImageEnrichmentFilter.MissingImageDescription,
};

const isRetryablePgLockError = (error: unknown): boolean =>
  error instanceof Error && 'code' in error && (error.code === '55P03' || error.code === '40P01');

const setBoundedLru = <K, V>(cache: Map<K, V>, key: K, value: V, maxSize: number, onEvict?: (oldKey: K) => void) => {
  cache.delete(key);
  cache.set(key, value);
  for (const oldKey of cache.keys()) {
    if (cache.size <= maxSize) {
      break;
    }
    cache.delete(oldKey);
    onEvict?.(oldKey);
  }
};

const cloneTimelineHighlights = (items: TimelineHighlightItem[]): TimelineHighlightItem[] =>
  items.map((item) => ({
    ...item,
    highlightAssetIds: [...item.highlightAssetIds],
    places: [...item.places],
  }));

// ============================================================================
// Repository
// ============================================================================

const TIMELINE_DATES_CHECK_TRUST_MS = 5 * 60_000;

@Injectable()
export class AssetRepository {
  private readonly smartAlbums: SmartAlbumRepository;
  private readonly calendarPageCache = new Map<string, CalendarMonths>();
  private readonly calendarPageInFlight = new Map<
    string,
    Promise<{ items: TimeBucketItem[]; snapshot?: { snapshot: string; takenAt: number } }>
  >();
  private readonly calendarSnapshots = new Map<string, { snapshot: string; takenAt: number }>();
  private readonly calendarLoadedAt = new Map<string, number>();
  private timelineWatchedTables?: Promise<Set<string>>;
  private readonly timelinePlanWatchedCache = new Map<string, boolean>();
  private readonly timelineHighlightsCache = new Map<
    string,
    {
      items: TimelineHighlightItem[];
      snapshot: { snapshot: string; takenAt: number };
      cachedAt: number;
    }
  >();
  private readonly timelineHighlightsInFlight = new Map<string, Promise<TimelineHighlightItem[]>>();
  private timelinePruneFloor?: { snapshot: string; takenAt: number };
  private readonly timelineSummaryTouchedAt = new Map<string, number>();

  constructor(
    @InjectKysely()
    private db: Kysely<DB>,
  ) {
    this.db = publicationDatabase(this.db);
    this.smartAlbums = new SmartAlbumRepository(this.db);
  }

  // --------------------------------------------------------------------------
  // EXIF, Capture Dates & Job/Metadata Mutations
  // --------------------------------------------------------------------------

  @GenerateSql({
    params: [
      {
        exif: { dateTimeOriginal: DummyValue.DATE, lockedProperties: ['dateTimeOriginal'] },
        lockedPropertiesBehavior: 'append',
      },
    ],
  })
  async upsertExif(options: UpsertExifOptions, kysely?: Transaction<DB>): Promise<boolean> {
    return executeUpsertExif(this.db, options, kysely);
  }

  @GenerateSql({ params: [[DummyValue.UUID], { model: DummyValue.STRING }] })
  @Chunked()
  async updateAllExif(
    ids: string[],
    options: Updateable<AssetExifTable>,
    unlock: readonly LockableProperty[] = [],
  ): Promise<void> {
    return executeUpdateAllExif(this.db, ids, options, unlock);
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  getCaptureDate(id: string) {
    return this.db
      .selectFrom('asset')
      .leftJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
      .select([
        'asset.ownerId',
        'asset.deletedAt',
        'asset.fileCreatedAt',
        'asset.localDateTime',
        'asset_exif.dateTimeOriginal',
        'asset_exif.timeZone',
        'asset_exif.lockedProperties',
      ])
      .where('asset.id', '=', asUuid(id))
      .executeTakeFirst();
  }

  @Chunked()
  async clearLocation(ids: string[]): Promise<void> {
    return executeClearLocation(this.db, ids);
  }

  @GenerateSql({ params: [[DummyValue.UUID], DummyValue.NUMBER, DummyValue.STRING] })
  @Chunked()
  async updateDateTimeOriginal(ids: string[], delta?: number, timeZone?: string, exactOnly = false) {
    return executeUpdateDateTimeOriginal(this.db, ids, delta, timeZone, exactOnly);
  }

  async setDateTimeOriginal(assetId: string, dateTimeOriginal: Date) {
    return executeSetDateTimeOriginal(this.db, assetId, dateTimeOriginal);
  }

  @ChunkedArray()
  async setDateTimeOriginals(items: Array<{ assetId: string; dateTimeOriginal: Date }>) {
    return executeSetDateTimeOriginals(this.db, items);
  }

  @Chunked()
  async updateDateTimes(items: Array<{ id: string; fileCreatedAt: Date; localDateTime: Date }>): Promise<void> {
    return executeUpdateDateTimes(this.db, items);
  }

  @GenerateSql({ params: [DummyValue.UUID, ['description']] })
  async unlockProperties(
    assetId: string,
    properties: LockableProperty[],
    kysely: Kysely<DB> = this.db,
    expectedUpdateId?: string,
  ): Promise<boolean> {
    return executeUnlockProperties(kysely, assetId, properties, expectedUpdateId);
  }

  async isMetadataExtracted(assetId: string): Promise<boolean> {
    const row = await this.db
      .selectFrom('asset_job_status')
      .select('metadataExtractedAt')
      .where('assetId', '=', asUuid(assetId))
      .executeTakeFirst();
    return Boolean(row?.metadataExtractedAt);
  }

  async upsertJobStatus(...jobStatus: Insertable<AssetJobStatusTable>[]): Promise<void> {
    if (jobStatus.length === 0) {
      return;
    }
    const values = jobStatus.map((row) => ({ ...row, assetId: asUuid(row.assetId) }));
    await this.db
      .insertInto('asset_job_status')
      .values(values)
      .onConflict((oc) =>
        oc.column('assetId').doUpdateSet((eb) =>
          removeUndefinedKeys(
            {
              duplicatesDetectedAt: eb.ref('excluded.duplicatesDetectedAt'),
              facesRecognizedAt: eb.ref('excluded.facesRecognizedAt'),
              metadataExtractedAt: eb.ref('excluded.metadataExtractedAt'),
              ocrAt: eb.ref('excluded.ocrAt'),
              transcodeSkippedFor: eb.ref('excluded.transcodeSkippedFor'),
            },
            values[0],
          ),
        ),
      )
      .execute();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  getMetadata(assetId: string) {
    return this.db
      .selectFrom('asset_metadata')
      .select(['key', 'value', 'updatedAt'])
      .where('assetId', '=', assetId)
      .execute();
  }

  async upsertMetadata(id: string, items: Array<{ key: string; value: Record<string, unknown> }>, kysely?: Kysely<DB>) {
    if (items.length === 0) {
      return [];
    }
    const execute = async (tx: Kysely<DB>) => {
      const result = await tx
        .insertInto('asset_metadata')
        .values(items.map((item) => ({ assetId: id, ...item })))
        .onConflict((oc) =>
          oc
            .columns(['assetId', 'key'])
            .doUpdateSet((eb) => ({ key: eb.ref('excluded.key'), value: eb.ref('excluded.value') })),
        )
        .returning(['key', 'value', 'updatedAt'])
        .execute();
      await this.syncIsNsfwForItems(
        tx,
        items.map((item) => ({ assetId: id, ...item })),
      );
      return result;
    };
    return kysely ? execute(kysely) : this.db.transaction().execute(execute);
  }

  async updateIsNsfw(assetId: string, isNsfw: boolean, kysely: Kysely<DB> = this.db): Promise<void> {
    await kysely
      .updateTable('asset')
      .set({ is_nsfw: isNsfw })
      .where('id', '=', asUuid(assetId))
      .where('is_nsfw', '!=', isNsfw)
      .execute();
  }

  async upsertBulkMetadata(items: Insertable<AssetMetadataTable>[]) {
    return this.db.transaction().execute(async (tx) => {
      const result = await tx
        .insertInto('asset_metadata')
        .values(items)
        .onConflict((oc) =>
          oc
            .columns(['assetId', 'key'])
            .doUpdateSet((eb) => ({ key: eb.ref('excluded.key'), value: eb.ref('excluded.value') })),
        )
        .returning(['assetId', 'key', 'value', 'updatedAt'])
        .execute();
      await this.syncIsNsfwForItems(tx, items);
      return result;
    });
  }

  private async syncIsNsfwForItems(
    kysely: Kysely<DB>,
    items: Array<{ assetId: string; key: string; value: unknown }>,
  ): Promise<void> {
    for (const item of items) {
      if (item.key !== AssetMetadataKey.MlEnrichment) {
        continue;
      }
      const isNsfw = deriveIsNsfwFromMetadata(item.value) ?? false;
      await this.updateIsNsfw(item.assetId, isNsfw, kysely);
    }
  }

  @GenerateSql({ params: [DummyValue.UUID, DummyValue.STRING] })
  getMetadataByKey(assetId: string, key: string, kysely: Kysely<DB> = this.db) {
    return kysely
      .selectFrom('asset_metadata')
      .select(['key', 'value', 'updatedAt'])
      .where('assetId', '=', assetId)
      .where('key', '=', key)
      .executeTakeFirst();
  }

  @GenerateSql({ params: [DummyValue.UUID, DummyValue.STRING] })
  async deleteMetadataByKey(id: string, key: string) {
    await this.db.transaction().execute(async (tx) => {
      await tx.deleteFrom('asset_metadata').where('assetId', '=', id).where('key', '=', key).execute();
      if (key === AssetMetadataKey.MlEnrichment) {
        await this.updateIsNsfw(id, false, tx);
      }
    });
  }

  @GenerateSql({ params: [[{ assetId: DummyValue.UUID, key: DummyValue.STRING }]] })
  async deleteBulkMetadata(items: Array<{ assetId: string; key: string }>) {
    if (items.length === 0) {
      return;
    }
    await this.db.transaction().execute(async (tx) => {
      for (const { assetId, key } of items) {
        await tx.deleteFrom('asset_metadata').where('assetId', '=', assetId).where('key', '=', key).execute();
        if (key === AssetMetadataKey.MlEnrichment) {
          await this.updateIsNsfw(assetId, false, tx);
        }
      }
    });
  }

  // --------------------------------------------------------------------------
  // Creation, Stories, Memories & Core Lookups
  // --------------------------------------------------------------------------

  async create(
    asset: Insertable<AssetTable>,
    lock?: { reason: AssetLockReason; lockedBy: string | null },
    kysely?: Transaction<DB>,
    addedVia?: AssetLedgerAddedVia,
  ) {
    const execute = async (tx: Kysely<DB>) => {
      const result = await tx.insertInto('asset').values(asset).returningAll().executeTakeFirstOrThrow();
      if (lock) {
        await executeLockInTx(tx, [result.id], lock.reason, lock.lockedBy);
      }
      const via = addedVia ?? (result.libraryId ? 'library-scan' : 'upload');
      await recordLedgerAdded(tx, [result.id], via, via === 'upload' ? 'owner' : null);
      return result;
    };
    return kysely ? execute(kysely) : this.inTransaction(execute);
  }

  @ChunkedArray({ chunkSize: 4000 })
  async createAll(assets: Insertable<AssetTable>[]) {
    if (assets.length === 0) {
      return [];
    }
    return this.inTransaction(async (tx) => {
      const rows = await tx
        .insertInto('asset')
        .values(assets)
        .onConflict((oc) => oc.doNothing())
        .returning('id')
        .execute();
      const ids = rows.map(({ id }) => id);
      await recordLedgerAdded(tx, ids, 'library-scan');
      return ids;
    });
  }

  getEventStoryCandidates(
    ownerId: string,
    from: Date,
    to: Date,
    options?: {
      includeLandmarks?: boolean;
      limit?: number;
      after?: { localDateTime: string; id: string };
    },
  ) {
    const includeLandmarks = options?.includeLandmarks ?? true;
    return this.db
      .selectFrom('asset')
      .where(libraryScopePredicate(LibraryScope.Personal))
      .innerJoin('asset_job_status', 'asset.id', 'asset_job_status.assetId')
      .leftJoin('asset_exif', 'asset.id', 'asset_exif.assetId')
      .select([
        'asset.id as id',
        'asset.localDateTime as localDateTime',
        sql<string>`to_char(asset."localDateTime" at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as(
          'localDateTimeCursor',
        ),
        'asset_exif.city as city',
        'asset_exif.state as state',
        'asset_exif.country as country',
        'asset_exif.latitude as latitude',
        'asset_exif.longitude as longitude',
      ])
      .select((eb) =>
        includeLandmarks
          ? jsonArrayFrom(
              eb
                .selectFrom('asset_landmark')
                .innerJoin('landmark', 'landmark.id', 'asset_landmark.landmarkId')
                .select(['landmark.id', 'landmark.name', 'landmark.kind', 'landmark.rank', 'landmark.radiusM'])
                .where('asset_landmark.inference', 'is', null)
                .whereRef('asset_landmark.assetId', '=', 'asset.id'),
            ).as('landmarks')
          : sql<Array<{ id: string; name: string; kind: string; rank: number; radiusM: number }>>`'[]'::json`.as(
              'landmarks',
            ),
      )
      .where('asset.ownerId', '=', ownerId)
      .where(isOnTimelineWhateverLock('asset'))
      .where('asset.deletedAt', 'is', null)
      .where('asset.dateAccuracy', 'is', null)
      .where('asset.localDateTime', '>=', from)
      .where('asset.localDateTime', '<=', to)
      .$if(Boolean(options?.after), (qb) =>
        qb.where(
          sql<boolean>`(asset."localDateTime", asset.id) > (${options!.after!.localDateTime}::timestamptz, ${options!.after!.id}::uuid)`,
        ),
      )
      .where((eb) =>
        eb.exists((qb) =>
          qb
            .selectFrom('asset_file')
            .whereRef('asset_file.assetId', '=', 'asset.id')
            .where('asset_file.type', '=', AssetFileType.Preview),
        ),
      )
      .orderBy('asset.localDateTime', 'asc')
      .orderBy('asset.id', 'asc')
      .$if(Boolean(options?.limit), (qb) => qb.limit(options!.limit!))
      .execute();
  }

  @GenerateSql({ params: [DummyValue.UUID, DummyValue.DATE, DummyValue.DATE, 6] })
  async getFrequentLandmarkIds(ownerId: string, from: Date, to: Date, maxDays: number): Promise<string[]> {
    const rows = await this.db
      .selectFrom('asset_landmark')
      .innerJoin('asset', 'asset.id', 'asset_landmark.assetId')
      .select('asset_landmark.landmarkId')
      .where('asset_landmark.inference', 'is', null)
      .where('asset.ownerId', '=', ownerId)
      .where('asset.deletedAt', 'is', null)
      .where('asset.localDateTime', '>=', from)
      .where('asset.localDateTime', '<=', to)
      .groupBy('asset_landmark.landmarkId')
      .having(sql<boolean>`count(distinct (asset."localDateTime" at time zone 'UTC')::date) > ${maxDays}`)
      .execute();
    return rows.map(({ landmarkId }) => landmarkId);
  }

  getYearInReviewCandidates(ownerId: string, year: number, perDay = 2, perMonth = 10) {
    return this.db
      .with('candidate', (qb) =>
        qb
          .selectFrom('asset')
          .where(libraryScopePredicate(LibraryScope.Personal))
          .innerJoin('asset_job_status', 'asset.id', 'asset_job_status.assetId')
          .select([
            'asset.id as id',
            'asset.localDateTime as localDateTime',
            sql<number>`date_part('month', (asset."localDateTime" at time zone 'UTC')::date)::int`.as('month'),
            sql<number>`row_number() over (
              partition by (asset."localDateTime" at time zone 'UTC')::date
              order by asset."localDateTime" asc, asset.id asc
            )`.as('dayRank'),
          ])
          .where('asset.ownerId', '=', ownerId)
          .where(isOnTimelineWhateverLock('asset'))
          .where('asset.deletedAt', 'is', null)
          .where(
            sql`(date_trunc('MONTH', asset."localDateTime" at time zone 'UTC') at time zone 'UTC')`,
            '>=',
            sql`make_timestamptz(${year}::int, 1, 1, 0, 0, 0, 'UTC')`,
          )
          .where(
            sql`(date_trunc('MONTH', asset."localDateTime" at time zone 'UTC') at time zone 'UTC')`,
            '<',
            sql`make_timestamptz(${year + 1}::int, 1, 1, 0, 0, 0, 'UTC')`,
          )
          .where((eb) =>
            eb.exists((qb) =>
              qb
                .selectFrom('asset_file')
                .whereRef('asset_file.assetId', '=', 'asset.id')
                .where('asset_file.type', '=', AssetFileType.Preview),
            ),
          ),
      )
      .with('ranked', (qb) =>
        qb
          .selectFrom('candidate')
          .selectAll('candidate')
          .select(
            sql<number>`row_number() over (
              partition by "month"
              order by "localDateTime" asc, "id" asc
            )`.as('monthRank'),
          )
          .where('candidate.dayRank', '<=', perDay),
      )
      .selectFrom('ranked')
      .select(['id', 'localDateTime', 'month'])
      .where('ranked.monthRank', '<=', perMonth)
      .orderBy('localDateTime', 'asc')
      .execute();
  }

  @GenerateSql({ params: [DummyValue.UUID, { year: 2000, day: 1, month: 1 }] })
  getByDayOfYear(ownerIds: string[], { year, day, month }: YearMonthDay) {
    return this.db
      .with('res', (qb) =>
        qb
          .with('today', (qb) =>
            qb
              .selectFrom((eb) =>
                eb
                  .fn('generate_series', [
                    sql`(select date_part('year', min(("localDateTime" at time zone 'UTC')::date))::int from asset
                      where "ownerId" = any(${ownerIds}::uuid[]))`,
                    sql`${year - 1}`,
                  ])
                  .as('year'),
              )
              .select(sql<Date>`make_date(year::int, ${month}::int, 1) + (${day}::int - 1)`.as('date')),
          )
          .selectFrom('today')
          .where(sql`date_part('month', today.date)`, '=', month)
          .innerJoinLateral(
            (qb) =>
              qb
                .selectFrom('asset')
                .where(libraryScopePredicate(LibraryScope.Personal))
                .select(['asset.id', 'asset.localDateTime'])
                .innerJoin('asset_job_status', 'asset.id', 'asset_job_status.assetId')
                .where(sql`(asset."localDateTime" at time zone 'UTC')::date`, '=', sql`today.date`)
                .where('asset.ownerId', '=', anyUuid(ownerIds))
                .where(isOnTimelineWhateverLock('asset'))
                .where((eb) =>
                  eb.exists((qb) =>
                    qb
                      .selectFrom('asset_file')
                      .whereRef('assetId', '=', 'asset.id')
                      .where('asset_file.type', '=', AssetFileType.Preview),
                  ),
                )
                .where('asset.deletedAt', 'is', null)
                .where(hasGoodDate('asset'))
                .where('asset.dateAccuracy', 'is', null)
                .orderBy(sql`(asset."localDateTime" at time zone 'UTC')::date`, 'desc')
                .limit(20)
                .as('a'),
            (join) => join.onTrue(),
          )
          .selectAll('a'),
      )
      .selectFrom('res')
      .select(sql<number>`date_part('year', ("localDateTime" at time zone 'UTC')::date)::int`.as('year'))
      .select((eb) => eb.fn.jsonAgg(eb.table('res')).as('assets'))
      .groupBy(sql`("localDateTime" at time zone 'UTC')::date`)
      .orderBy(sql`("localDateTime" at time zone 'UTC')::date`, 'desc')
      .execute();
  }

  async getOriginalBytes(ids: string[], excludeOwnerId: string): Promise<number> {
    const { rows } = await sql<{ bytes: string | null }>`
      SELECT sum(coalesce(exif."fileSizeInByte", 0))::bigint AS bytes FROM public.asset
      LEFT JOIN public.asset_exif exif ON exif."assetId" = asset.id
      WHERE asset.id = ANY(${ids}::uuid[]) AND asset."ownerId" <> ${excludeOwnerId}::uuid
    `.execute(this.db);
    return Number(rows[0]?.bytes ?? 0);
  }

  @ChunkedArray()
  async getNotFavoriteIds(ids: string[]): Promise<string[]> {
    const rows = await this.db
      .selectFrom('asset')
      .select('asset.id')
      .where('asset.id', '=', anyUuid(ids))
      .where('asset.isFavorite', '=', false)
      .execute();
    return rows.map(({ id }) => id);
  }

  @GenerateSql({ params: [[DummyValue.UUID]] })
  @ChunkedArray()
  getByIds(ids: string[]) {
    return this.db
      .selectFrom('asset')
      .selectAll('asset')
      .select(isLocked('asset').as('isLocked'))
      .where('asset.id', '=', anyUuid(ids))
      .execute();
  }

  @GenerateSql({ params: [[DummyValue.UUID]] })
  @ChunkedArray()
  getVideoStreamsForDecode(ids: string[]) {
    return this.db
      .selectFrom('asset_video')
      .select([
        'assetId',
        'codecName',
        'pixelFormat',
        'colorTransfer',
        'dvProfile',
        'dvBlSignalCompatibilityId',
        'sourceTimecode',
      ])
      .where('assetId', '=', anyUuid(ids))
      .execute();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  getVideoColor(id: string) {
    return this.db
      .selectFrom('asset_video')
      .select(['colorTransfer', 'colorPrimaries', 'colorMatrix', 'pixelFormat', 'dvProfile', 'sourceTimecode'])
      .where('assetId', '=', id)
      .executeTakeFirst();
  }

  // --------------------------------------------------------------------------
  // Locking & Privacy Queries
  // --------------------------------------------------------------------------

  @ChunkedSet()
  async getLockedAssetIds(ids: string[]): Promise<Set<string>> {
    if (ids.length === 0) {
      return new Set();
    }
    const rows = await this.db
      .selectFrom('asset_lock')
      .select('asset_lock.assetId')
      .where('asset_lock.assetId', '=', anyUuid(ids))
      .execute();
    return new Set(rows.map(({ assetId }) => assetId));
  }

  async getLockedAssetOwners(ids: string[]): Promise<Map<string, string>> {
    if (ids.length === 0) {
      return new Map();
    }
    const rows = await this.db
      .selectFrom('asset_lock')
      .innerJoin('asset', 'asset.id', 'asset_lock.assetId')
      .select(['asset_lock.assetId', 'asset.ownerId'])
      .where('asset_lock.assetId', '=', anyUuid(ids))
      .execute();
    return new Map(rows.map(({ assetId, ownerId }) => [assetId, ownerId]));
  }

  @GenerateSql({ params: [[DummyValue.UUID]] })
  @ChunkedArray()
  getLockedEncryptionItems(ids: string[]) {
    if (ids.length === 0) {
      return Promise.resolve([]);
    }
    return this.db
      .selectFrom('asset')
      .innerJoin('asset_lock', 'asset_lock.assetId', 'asset.id')
      .innerJoin('locked_encryption', 'locked_encryption.userId', 'asset.ownerId')
      .select(['asset.id', 'asset.ownerId'])
      .select((eb) => eb('asset_lock.pendingUnlockAt', 'is not', null).$castTo<boolean>().as('pending'))
      .select('locked_encryption.mode')
      .where('asset.id', '=', anyUuid(ids))
      .where(encryptsFilesOf('asset'))
      .execute();
  }

  @ChunkedArray()
  getLockReasons(ids: string[]) {
    if (ids.length === 0) {
      return Promise.resolve([]);
    }
    return this.db
      .selectFrom('asset_lock')
      .select(['asset_lock.assetId', 'asset_lock.reason', 'asset_lock.lockedAt', 'asset_lock.lockedBy'])
      .where('asset_lock.assetId', '=', anyUuid(ids))
      .execute();
  }

  async lock(ids: string[], reason: AssetLockReason, lockedBy: string | null, kysely?: Kysely<DB>): Promise<string[]> {
    if (ids.length === 0) {
      return [];
    }
    return kysely
      ? executeLockInTx(kysely, ids, reason, lockedBy)
      : this.inTransaction((tx) => executeLockInTx(tx, ids, reason, lockedBy));
  }

  async lockGroupRows(ids: string[], kysely: Kysely<DB>): Promise<void> {
    await lockAssetRowsInOrder(kysely, await getLockGroupIdsQuery(kysely, ids));
  }

  findLockGroupIds(ids: string[]): Promise<string[]> {
    return ids.length === 0 ? Promise.resolve([]) : getLockGroupIdsQuery(this.db, ids);
  }

  async lockGroupMembers(
    ids: string[],
    kysely: Kysely<DB>,
  ): Promise<{ id: string; ownerId: string; isLocked: boolean }[]> {
    const groupIds = await getLockGroupIdsQuery(kysely, ids);
    if (groupIds.length === 0) {
      return [];
    }
    await lockAssetRowsInOrder(kysely, groupIds);
    return kysely
      .selectFrom('asset')
      .select(['asset.id', 'asset.ownerId'])
      .select(isLocked('asset').as('isLocked'))
      .where('asset.id', '=', anyUuid(groupIds))
      .orderBy('asset.id')
      .execute();
  }

  async isCastable(id: string, hiddenContent?: HiddenContentFilter, excludeHidden = false): Promise<boolean> {
    const row = await this.db
      .selectFrom('asset')
      .select('asset.id')
      .where('asset.id', '=', asUuid(id))
      .where('asset.deletedAt', 'is', null)
      .where('asset.visibility', '!=', AssetVisibility.Locked)
      .$if(excludeHidden, (qb) => qb.where('asset.visibility', '!=', AssetVisibility.Hidden))
      .where(isNotLocked('asset'))
      .$call((qb) => withHiddenContentFilter(qb, { hiddenContent }))
      .executeTakeFirst();
    return Boolean(row);
  }

  async getUnlockedDetectionIds(): Promise<string[]> {
    const rows = await this.db
      .selectFrom('asset')
      .select('asset.id')
      .where('asset.is_nsfw', '=', true)
      .where('asset.deletedAt', 'is', null)
      .where(isNotLocked('asset'))
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('asset_metadata')
              .select('asset_metadata.assetId')
              .whereRef('asset_metadata.assetId', '=', 'asset.id')
              .where('asset_metadata.key', '=', AssetMetadataKey.MlEnrichment)
              .where(sql`asset_metadata.value #> '{nsfwDetection,review}'`, 'is not', null),
          ),
        ),
      )
      .execute();
    return rows.map(({ id }) => id);
  }

  async unlock(
    ids: string[],
    kysely?: Kysely<DB>,
    reasons?: AssetLockReason[],
  ): Promise<{ assetId: string; reason: AssetLockReason }[]> {
    if (ids.length === 0) {
      return [];
    }
    return kysely
      ? executeUnlockInTx(kysely, ids, reasons)
      : this.inTransaction((tx) => executeUnlockInTx(tx, ids, reasons));
  }

  // --------------------------------------------------------------------------
  // Hydration, Companions, Bulk Deletion & Mutations
  // --------------------------------------------------------------------------

  @GenerateSql({ params: [[DummyValue.UUID]] })
  @ChunkedArray({ paramIndex: 0 })
  getByIdsWithAllRelationsButStacks(
    ids: string[],
    viewingUserId?: string,
    exploreOptions?: HiddenContentQueryOptions & { ownerId: string },
  ) {
    return this.db
      .selectFrom('asset')
      .selectAll('asset')
      .select(isLocked('asset').as('isLocked'))
      .select(withFacesAndPeople({ viewingUserId }))
      .select(withTags)
      .$call(withExif)
      .where('asset.id', '=', anyUuid(ids))
      .$call((qb) =>
        exploreOptions
          ? qb
              .where('asset.ownerId', '=', asUuid(exploreOptions.ownerId))
              .where(isTimelineVisible('asset', exploreOptions.revealLockedOwnerId))
              .where('asset.type', '=', AssetType.Image)
              .where('asset.deletedAt', 'is', null)
              .$call((qb) => withHiddenContentFilter(qb, exploreOptions))
          : qb,
      )
      .execute();
  }

  async addAdjustmentCompanion(ownerId: string, assetId: string, path: string, checksum: Buffer, size: number) {
    return this.db.transaction().execute(async (tx) => {
      await sql`SELECT 1 FROM public.asset WHERE id = ${assetId}::uuid FOR SHARE`.execute(tx);
      const { rows } = await sql<{ id: string }>`
        INSERT INTO asset_companion_file ("assetId", kind, path, checksum, size)
        SELECT asset.id, 'ios-adjustment', ${path}, ${checksum}, ${size}
        FROM public.asset asset
        WHERE asset.id = ${assetId}::uuid AND asset."ownerId" = ${ownerId}::uuid AND ${isNotLocked('asset')}
        ON CONFLICT ("assetId", kind) DO NOTHING
        RETURNING id`.execute(tx);
      return rows.length > 0;
    });
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async getCompanionFilesByOwner(ownerId: string) {
    const { rows } = await sql<{
      assetId: string;
      kind: string;
      path: string;
      checksum: Buffer;
      size: number;
      assetFileName: string;
    }>`
      SELECT c."assetId", c.kind, c.path, c.checksum, c.size::float8 AS size, a."originalFileName" AS "assetFileName"
      FROM public.asset_companion_file c JOIN public.asset a ON a.id = c."assetId"
      WHERE a."ownerId" = ${ownerId}::uuid`.execute(this.db);
    return rows;
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  deleteAll(
    ownerId: string,
    onBatch?: (batch: DeletedOwnerAsset[], primaryOriginalIds: string[]) => Promise<void>,
  ): Promise<DeletedOwnerAsset[]> {
    return executeDeleteAllOwnerAssets(this.db, this.smartAlbums, ownerId, onBatch);
  }

  @GenerateSql({ params: [DummyValue.UUID, DummyValue.STRING] })
  getByLibraryIdAndOriginalPath(libraryId: string, originalPath: string) {
    return this.db
      .selectFrom('asset')
      .selectAll('asset')
      .where('libraryId', '=', asUuid(libraryId))
      .where('originalPath', '=', originalPath)
      .limit(1)
      .executeTakeFirst();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async getLivePhotoCount(motionId: string): Promise<number> {
    const [{ count }] = await this.db
      .selectFrom('asset')
      .select((eb) => eb.fn.countAll<number>().as('count'))
      .where('livePhotoVideoId', '=', asUuid(motionId))
      .execute();
    return count;
  }

  async getLivePhotoVideoIds(ids: string[]): Promise<string[]> {
    if (ids.length === 0) {
      return [];
    }
    const rows = await this.db
      .selectFrom('asset')
      .select('livePhotoVideoId')
      .where('livePhotoVideoId', '=', anyUuid(ids))
      .execute();
    return rows.map(({ livePhotoVideoId }) => livePhotoVideoId!);
  }

  @GenerateSql({ params: [[DummyValue.UUID]] })
  async getPrintBackIds(ids: string[]): Promise<string[]> {
    if (ids.length === 0) {
      return [];
    }
    const rows = await this.db
      .selectFrom('asset_print_back')
      .select('backAssetId')
      .where('backAssetId', 'in', ids)
      .execute();
    return rows.map(({ backAssetId }) => backAssetId);
  }

  @GenerateSql()
  getFileSamples() {
    return this.db.selectFrom('asset_file').select(['assetId', 'path']).limit(sql.lit(3)).execute();
  }

  /** FL-2490: the owner's private note, or ''. The caller has checked that the reader is the owner. */
  @GenerateSql({ params: [DummyValue.UUID] })
  async getNote(id: string): Promise<string> {
    const row = await this.db
      .withTables<NoteTables>()
      .selectFrom('asset_note')
      .select('note')
      .where('assetId', '=', asUuid(id))
      .executeTakeFirst();
    return row?.note ?? '';
  }

  @GenerateSql({ params: [DummyValue.UUID, DummyValue.STRING] })
  async setNote(id: string, note: string): Promise<void> {
    const db = this.db.withTables<NoteTables>();
    if (!note.trim()) {
      await db.deleteFrom('asset_note').where('assetId', '=', asUuid(id)).execute();
      return;
    }
    await db
      .insertInto('asset_note')
      .values({ assetId: id, note })
      .onConflict((oc) => oc.column('assetId').doUpdateSet({ note }))
      .execute();
  }

  /** `setNote`, only while the note is still `from`. False, with nothing written, when it is another text by now. */
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.STRING, DummyValue.STRING] })
  async replaceNote(id: string, note: string, from: string): Promise<boolean> {
    const db = this.db.withTables<NoteTables>();
    const isEmpty = !note.trim();
    const written = !from.trim()
      ? isEmpty
        ? []
        : await db
            .insertInto('asset_note')
            .values({ assetId: id, note })
            .onConflict((oc) => oc.column('assetId').doNothing())
            .returning('assetId')
            .execute()
      : isEmpty
        ? await db
            .deleteFrom('asset_note')
            .where('assetId', '=', asUuid(id))
            .where('note', '=', from)
            .returning('assetId')
            .execute()
        : await db
            .updateTable('asset_note')
            .set({ note })
            .where('assetId', '=', asUuid(id))
            .where('note', '=', from)
            .returning('assetId')
            .execute();
    // the same save sent again after its answer was lost is no conflict
    return written.length > 0 || (await this.getNote(id)) === (isEmpty ? '' : note);
  }

  /** What `restoreNote` needs to know a note again, without its text. Items without a note are left out. */
  @GenerateSql({ params: [[DummyValue.UUID]] })
  async getNoteMarks(ids: string[]): Promise<Map<string, NoteMark>> {
    const rows = await this.db
      .withTables<NoteTables>()
      .selectFrom('asset_note')
      .select('assetId')
      .select(sql<number>`length(note)`.as('length'))
      .select(noteHash(sql`note`).as('hash'))
      .where('assetId', '=', anyUuid(ids))
      .execute();
    return new Map(rows.map(({ assetId, length, hash }) => [assetId, { length, hash }]));
  }

  /** Takes what a merge added off a note again (`before`, null: it had none), only while the note is still `left`. */
  @GenerateSql({
    params: [DummyValue.UUID, { length: 1, hash: DummyValue.STRING }, { length: 2, hash: DummyValue.STRING }],
  })
  async restoreNote(id: string, before: NoteMark | null, left: NoteMark): Promise<void> {
    const db = this.db.withTables<NoteTables>();
    if (!before) {
      await db
        .deleteFrom('asset_note')
        .where('assetId', '=', asUuid(id))
        .where(noteHash(sql`note`), '=', left.hash)
        .execute();
      return;
    }
    const earlier = sql<string>`left(note, ${before.length}::int)`;
    await db
      .updateTable('asset_note')
      .set({ note: earlier })
      .where('assetId', '=', asUuid(id))
      .where(noteHash(sql`note`), '=', left.hash)
      .where(noteHash(earlier), '=', before.hash)
      .execute();
  }

  /** Whether an item needs the PIN: Locked itself, or hidden by a person, pet or tag its owner marked Locked. */
  @GenerateSql({ params: [DummyValue.UUID] })
  async needsPin(id: string): Promise<boolean> {
    const row = await this.db
      .selectFrom('asset')
      .select(needsPin('asset').as('needsPin'))
      .where('asset.id', '=', asUuid(id))
      .executeTakeFirst();
    return row?.needsPin ?? true;
  }

  /**
   * Adds the notes of `fromIds` below those of `toIds`, each once. All of them belong to one owner. The note of an item
   * that needs the PIN goes only to items that need it too: false, with nothing written, when it has nowhere to go.
   */
  @GenerateSql({ params: [[DummyValue.UUID], [DummyValue.UUID]] })
  async carryNotes(fromIds: string[], toIds: string[]): Promise<boolean> {
    if (toIds.length === 0) {
      return true;
    }
    const rows = await this.db
      .withTables<NoteTables>()
      .selectFrom('asset')
      .leftJoin('asset_note', 'asset_note.assetId', 'asset.id')
      .select(['asset.id', 'asset_note.note'])
      .select(needsPin('asset').as('needsPin'))
      .where('asset.id', '=', anyUuid([...fromIds, ...toIds]))
      .execute();
    const items = new Map(rows.map((row) => [row.id, row]));
    const goesTo = (from: string, to: string) => !items.get(from)?.needsPin || !!items.get(to)?.needsPin;
    const sources = fromIds.filter((id) => items.get(id)?.note);
    if (sources.some((from) => !toIds.some((to) => goesTo(from, to)))) {
      return false;
    }
    for (const to of toIds) {
      const own = items.get(to)?.note ?? '';
      let merged = own;
      for (const from of sources) {
        const note = items.get(from)!.note!;
        if (goesTo(from, to) && !`\n\n${merged}\n\n`.includes(`\n\n${note}\n\n`)) {
          merged = merged ? `${merged}\n\n${note}` : note;
        }
      }
      if (merged !== own) {
        await this.setNote(to, merged);
      }
    }
    return true;
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  getForCopy(id: string) {
    return this.db
      .selectFrom('asset')
      .select(['id', 'ownerId', 'stackId', 'originalPath', 'physicalOriginalFileId', 'isFavorite'])
      .select((eb) =>
        eb
          .selectFrom('library')
          .select('readOnly')
          .whereRef('library.id', '=', 'asset.libraryId')
          .as('libraryReadOnly'),
      )
      .select(withFiles)
      .where('id', '=', asUuid(id))
      .limit(1)
      .executeTakeFirst();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  getFont(id: string) {
    return this.db
      .selectFrom('asset')
      .leftJoin('asset_font', 'asset_font.assetId', 'asset.id')
      .select(['asset.originalFileName', 'asset.type'])
      .select(sql<(FontFacts & { assetId: string }) | null>`to_jsonb(asset_font)`.as('font'))
      .where('asset.id', '=', asUuid(id))
      .executeTakeFirst();
  }

  async upsertFont(assetId: string, facts: FontFacts): Promise<void> {
    const toJsonb = (value: unknown) => sql<never>`${JSON.stringify(value)}::text::jsonb`;
    const row = {
      ...facts,
      axes: toJsonb(facts.axes),
      instances: toJsonb(facts.instances),
      features: toJsonb(facts.features),
      scripts: toJsonb(facts.scripts),
      faces: toJsonb(facts.faces),
    };
    await this.db
      .insertInto('asset_font')
      .values({ assetId, ...row })
      .onConflict((oc) => oc.column('assetId').doUpdateSet(row))
      .execute();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  getById(
    id: string,
    { exifInfo, faces, files, library, owner, smartSearch, stack, tags, edits }: GetByIdsRelations = {},
  ) {
    return this.db
      .selectFrom('asset')
      .selectAll('asset')
      .select(isLocked('asset').as('isLocked'))
      .where('asset.id', '=', asUuid(id))
      .$if(Boolean(exifInfo), withExif)
      .$if(Boolean(exifInfo), (qb) =>
        qb.select(
          sql<import('src/utils/photo-locations.js').PhotoLocationInsight | null>`(
        SELECT i.insight FROM asset_location_insight i
        WHERE i."assetId" = asset.id AND NOT i.dismissed
          AND i.latitude = asset_exif.latitude AND i.longitude = asset_exif.longitude
      )`.as('locationInsight'),
        ),
      )
      .$if(Boolean(faces), (qb) =>
        qb.select(faces?.person ? withFacesAndPeople({ viewingUserId: faces.viewingUserId! }) : withFaces).$narrowType<{
          faces: NotNull;
        }>(),
      )
      .$if(Boolean(library), (qb) => qb.select(withLibrary))
      .$if(Boolean(owner), (qb) => qb.select(withOwner))
      .$if(Boolean(smartSearch), withSmartSearch)
      .$if(Boolean(stack), (qb) =>
        qb
          .leftJoin('stack', (join) =>
            join
              .onRef('stack.id', '=', 'asset.stackId')
              .on((eb) => eb.not(hasHiddenLockedPrimary(eb, stack!.lockedOwnerId))),
          )
          .$if(!stack!.assets, (qb) =>
            qb.select((eb) => eb.fn.toJson(eb.table('stack')).$castTo<Stack | null>().as('stack')),
          )
          .$if(Boolean(stack!.assets), (qb) =>
            qb
              .leftJoinLateral(
                (eb) =>
                  eb
                    .selectFrom('asset as stacked')
                    .selectAll('stack')
                    .select(
                      sql<
                        ShallowDehydrateObject<Selectable<AssetTable>>[]
                      >`array_agg(to_json(stacked) ORDER BY stacked."fileCreatedAt" ASC)`.as('assets'),
                    )
                    .whereRef('stacked.stackId', '=', 'stack.id')
                    .whereRef('stacked.id', '!=', 'stack.primaryAssetId')
                    .where('stacked.deletedAt', 'is', null)
                    .where('stacked.visibility', '=', AssetVisibility.Timeline)
                    .where(sql<boolean>`${isLocked('stacked')} = ${isLocked('asset')}`)
                    .groupBy('stack.id')
                    .as('stacked_assets'),
                (join) => join.on('stack.id', 'is not', null),
              )
              .select((eb) => eb.fn.toJson(eb.table('stacked_assets')).as('stack')),
          ),
      )
      .$if(Boolean(files), (qb) =>
        qb.select(withFiles).select(
          sql<boolean>`exists(select 1 from public.asset_develop_revision
          where "assetId" = asset.id and "isCurrent")`.as('hasCurrentDevelop'),
        ),
      )
      .$if(Boolean(tags), (qb) => qb.select(withTags))
      .$if(Boolean(edits), (qb) => qb.select(withEdits))
      .limit(1)
      .executeTakeFirst();
  }

  @GenerateSql({ params: [[DummyValue.UUID], {}] })
  @Chunked()
  async updateAll(ids: string[], options: Updateable<AssetTable>): Promise<void> {
    if (ids.length === 0) {
      return;
    }
    await lockAssetRowsForExif(this.db, ids);
    if (options.visibility === AssetVisibility.Locked) {
      const { visibility: _visibility, ...rest } = options;
      if (!isEmpty(omitBy(rest, isUndefined))) {
        await this.db.updateTable('asset').set(rest).where('id', '=', anyUuid(ids)).execute();
      }
      await this.lock(ids, AssetLockReason.Marked, null);
      return;
    }
    await this.db.updateTable('asset').set(options).where('id', '=', anyUuid(ids)).execute();
  }

  async updateByLibraryId(libraryId: string, options: Updateable<AssetTable>): Promise<void> {
    await this.db.updateTable('asset').set(options).where('libraryId', '=', asUuid(libraryId)).execute();
  }

  async getStackSiblingIds(assetIds: string[]): Promise<string[]> {
    if (assetIds.length === 0) {
      return [];
    }
    const rows = await otherStackMembers(this.db, assetIds).execute();
    return rows.map(({ id }) => id);
  }

  async update(input: Updateable<AssetTable> & { id: string }) {
    let asset = input;
    if (input.visibility === AssetVisibility.Locked) {
      const { visibility: _visibility, ...rest } = input;
      await this.lock([input.id], AssetLockReason.Marked, null);
      asset = rest;
    }
    const value = omitBy(asset, isUndefined);
    delete value.id;
    if (isEmpty(value)) {
      return this.getById(asset.id, { exifInfo: true, faces: {}, edits: true });
    }
    const updateAndSelect = (db: Kysely<DB>) =>
      db
        .with('asset', (qb) => qb.updateTable('asset').set(value).where('id', '=', asUuid(asset.id)).returningAll())
        .selectFrom('asset')
        .selectAll('asset')
        .$call(withExif)
        .$call((qb) => qb.select(withFaces))
        .$call((qb) => qb.select(withEdits))
        .executeTakeFirst();
    if (!asset.stackId) {
      return updateAndSelect(this.db);
    }
    return this.inTransaction(async (tx) => {
      const updated = await updateAndSelect(tx);
      await onStacksJoined(tx, [asset.stackId!]);
      return updated;
    });
  }

  // --------------------------------------------------------------------------
  // Transactional Live Photo, Metadata & Scope Writers
  // --------------------------------------------------------------------------

  async createLivePhotoUpload(asset: Insertable<AssetTable>, lock?: Parameters<AssetRepository['create']>[1]) {
    const motionId = asset.livePhotoVideoId;
    if (!motionId || asset.type !== AssetType.Image) {
      throw new BadRequestException('A live photo must be an image paired with a video');
    }
    const id = asset.id ?? randomUUID();
    return this.withLivePhotoGroup([id, motionId], async (assets) => {
      const motion = await getLivePhotoMotion(assets, asset.ownerId, motionId);
      if (motion.deletedAt || (isLockedRow(motion) && !lock)) {
        throw new BadRequestException('Live photo video not found');
      }
      if (lock) {
        const group = await assets.getByIds(await assets.findLockGroupIds([motionId]));
        if (group.some((member) => member.ownerId !== motion.ownerId)) {
          throw new BadRequestException('Asset not found');
        }
      }
      const created = await assets.create({ ...asset, id });
      const stills = await assets.db
        .selectFrom('asset')
        .select('libraryScope')
        .where('livePhotoVideoId', '=', motionId)
        .execute();
      const scopes = new Set(stills.map((row) => row.libraryScope));
      const scope = scopes.size > 1 || scopes.has(LibraryScope.Both) ? LibraryScope.Both : created.libraryScope;
      if (scope !== motion.libraryScope) {
        await assets.update({ id: motionId, libraryScope: scope });
      }
      const hiddenId = motion.visibility === AssetVisibility.Timeline ? motion.id : undefined;
      if (hiddenId) {
        await assets.update({ id: hiddenId, visibility: AssetVisibility.Hidden });
      }
      const lockedIds = lock ? await assets.lock([id], lock.reason, lock.lockedBy) : [];
      return { asset: created, hiddenId, lockedIds };
    });
  }

  async withMetadataUpdate<T>(
    id: string,
    write: (assets: AssetRepository, access: AccessRepository, tx: Transaction<DB>) => Promise<T>,
  ): Promise<T> {
    try {
      return await this.inTransaction(async (tx) => {
        await sql`SELECT pg_advisory_xact_lock(-1, hashtext(${id.toLowerCase()})::int)`.execute(tx);
        await tx
          .selectFrom('asset')
          .select('id')
          .where('id', '=', asUuid(id))
          .forUpdate()
          .noWait()
          .executeTakeFirstOrThrow(() => new BadRequestException('Asset not found'));
        await tx
          .selectFrom('asset_exif')
          .select('assetId')
          .where('assetId', '=', asUuid(id))
          .forUpdate()
          .noWait()
          .execute();
        return write(new AssetRepository(tx), new AccessRepository(tx), tx as Transaction<DB>);
      });
    } catch (error) {
      if (isRetryablePgLockError(error)) {
        throw new ConflictException('The asset metadata is changing; retry the update.');
      }
      throw error;
    }
  }

  async setLibraryScope(ids: string[], ownerId: string, libraryScope: LibraryScope): Promise<string[]> {
    const requested = [...new Set(ids)];
    if (requested.length === 0) {
      return [];
    }
    const initial = await this.getByIds(requested);
    const motions = initial.map(({ livePhotoVideoId }) => livePhotoVideoId).filter((id): id is string => Boolean(id));
    return this.withLivePhotoGroup([...requested, ...motions], async (assets) => {
      const rows = await assets.getByIds(requested);
      if (rows.length !== requested.length || rows.some((row) => row.ownerId !== ownerId)) {
        throw new BadRequestException('Asset not found');
      }
      if (libraryScope !== LibraryScope.Design && rows.some((row) => mimeTypes.isFont(row.originalFileName))) {
        throw new BadRequestException('Fonts stay in Boards');
      }
      if (
        libraryScope !== LibraryScope.Design &&
        rows.some(
          (row) =>
            row.libraryScope === LibraryScope.Design &&
            row.type === AssetType.Other &&
            mimeTypes.isBoardOriginal(row.originalFileName),
        )
      ) {
        throw new BadRequestException('Original files stay in Boards');
      }
      await noteOwnLibraryChoice(assets.db, ownerId, requested, libraryScope);
      await assets.updateAll(requested, { libraryScope });
      const motionIds = [
        ...new Set(rows.map(({ livePhotoVideoId }) => livePhotoVideoId).filter((id): id is string => Boolean(id))),
      ];
      for (const id of motionIds) {
        const motion = await assets.getById(id);
        if (!motion || motion.ownerId !== ownerId) {
          throw new BadRequestException('Live Photo video not found');
        }
        const stills = await assets.db
          .selectFrom('asset')
          .select('libraryScope')
          .where('livePhotoVideoId', '=', id)
          .execute();
        const scopes = new Set(stills.map((row) => row.libraryScope));
        const scope = scopes.size > 1 || scopes.has(LibraryScope.Both) ? LibraryScope.Both : stills[0].libraryScope;
        await assets.update({ id, libraryScope: scope });
      }
      return [...new Set([...requested, ...motionIds])];
    });
  }

  async withLivePhotoUpdate<T>(
    id: string,
    motionId: string | null,
    write: (assets: AssetRepository, access: AccessRepository) => Promise<T>,
  ): Promise<T> {
    const initial = await this.getById(id);
    if (!initial) {
      throw new BadRequestException('Asset not found');
    }
    const roots = [id, initial.livePhotoVideoId, motionId].filter((value): value is string => Boolean(value));
    return this.withLivePhotoGroup(roots, async (assets, access) => {
      const current = await assets.getById(id);
      if (!current || current.livePhotoVideoId !== initial.livePhotoVideoId) {
        throw new ConflictException('The Live Photo or its stack is changing; retry the update.');
      }
      return write(assets, access);
    });
  }

  private async withLivePhotoGroup<T>(
    roots: string[],
    write: (assets: AssetRepository, access: AccessRepository) => Promise<T>,
  ): Promise<T> {
    const lockedSet = new Set([...roots, ...(await this.findLockGroupIds(roots))].map((id) => id.toLowerCase()));
    const lockedIds = [...lockedSet].sort();
    try {
      return await this.inTransaction(async (tx) => {
        for (const id of lockedIds) {
          await sql`SELECT pg_advisory_xact_lock(-1, hashtext(${id})::int)`.execute(tx);
        }
        await tx
          .selectFrom('asset')
          .select('id')
          .where('id', 'in', lockedIds)
          .orderBy('id')
          .forUpdate()
          .noWait()
          .execute();
        const assets = new AssetRepository(tx);
        const group = await assets.findLockGroupIds(roots);
        if (group.some((id) => !lockedSet.has(id.toLowerCase()))) {
          throw new ConflictException('The Live Photo or its stack is changing; retry the update.');
        }
        return write(assets, new AccessRepository(tx));
      });
    } catch (error) {
      if (isRetryablePgLockError(error)) {
        throw new ConflictException('The Live Photo or its stack is changing; retry the update.');
      }
      throw error;
    }
  }

  private inTransaction<T>(callback: (tx: Kysely<DB>) => Promise<T>): Promise<T> {
    return this.db.isTransaction ? callback(this.db) : this.db.transaction().execute(callback);
  }

  // --------------------------------------------------------------------------
  // Asset Removal & Storage Moves
  // --------------------------------------------------------------------------

  remove(
    asset: { id: string },
    release?: AssetFileRelease,
    ledger?: { by?: string | null; reason?: AssetLedgerReason },
  ): Promise<RemovedAsset | undefined> {
    return executeAssetRemove(this.db, this.smartAlbums, asset.id, release, ledger);
  }

  moveFile(move: AssetFileMove, operations: AssetFileMoveOperations): Promise<AssetFileMoveResult> {
    return executeAssetMoveFile(this.db, move, operations, (tx, nextMove) => this.saveMovedPath(tx, nextMove));
  }

  private saveMovedPath(tx: Kysely<DB>, move: AssetFileMove): Promise<void> {
    return saveMovedPathTx(tx, move);
  }

  isPathNamedByOthers(assetId: string, path: string, kysely: Kysely<DB> = this.db): Promise<boolean> {
    return isPathNamedByOthersQuery(kysely, assetId, path);
  }

  async getOwnSidecar(
    assetId: string,
    path: string,
    target: string,
    kysely: Kysely<DB> = this.db,
  ): Promise<{ createdAt: Date; updatedAt: Date; isLibraryReadOnly: boolean } | undefined> {
    const { rows } = await sql<{ createdAt: Date; updatedAt: Date; isLibraryReadOnly: boolean }>`
      SELECT file."createdAt", file."updatedAt", coalesce(library."readOnly", false) AS "isLibraryReadOnly"
      FROM public.asset_file file
      JOIN public.asset ON asset.id = file."assetId"
      LEFT JOIN public.library ON library.id = asset."libraryId"
      WHERE file."assetId" = ${assetId}::uuid AND file.type = ${AssetFileType.Sidecar} AND NOT file."isEdited"
        AND file.path = ${path}
        AND NOT EXISTS (SELECT 1 FROM public.asset_file other WHERE other.path = ${target} AND other.id <> file.id)
    `.execute(kysely);
    return rows[0] && !(await this.isPathNamedByOthers(assetId, target, kysely)) ? rows[0] : undefined;
  }

  private readRemovedPaths(tx: Kysely<DB>, id: string, lock: boolean) {
    return readRemovedPathsTx(tx, id, lock);
  }

  // --------------------------------------------------------------------------
  // Deduplication, Upload Skip List & Repairs
  // --------------------------------------------------------------------------

  @GenerateSql({ params: [{ ownerId: DummyValue.UUID, libraryId: DummyValue.UUID, checksum: DummyValue.BUFFER }] })
  getByChecksum({ ownerId, libraryId, checksum }: AssetGetByChecksumOptions) {
    return this.db
      .selectFrom('asset')
      .selectAll('asset')
      .where('ownerId', '=', asUuid(ownerId))
      .where('checksum', '=', checksum)
      .$call((qb) => (libraryId ? qb.where('libraryId', '=', asUuid(libraryId)) : qb.where('libraryId', 'is', null)))
      .limit(1)
      .executeTakeFirst();
  }

  @GenerateSql({ params: [DummyValue.UUID, [DummyValue.BUFFER], { excludeNsfw: true }] })
  getByChecksums(userId: string, checksums: Buffer[], options: AssetChecksumOptions = {}) {
    return this.db
      .selectFrom('asset')
      .select(['id', 'checksum', 'deletedAt', 'status', 'originalPath', 'libraryId', 'isExternal'])
      .where('ownerId', '=', asUuid(userId))
      .where('checksum', 'in', checksums)
      .$call((qb) => withLockedOwnerScope(qb, options.lockedOwnerId))
      .$call((qb) => withHiddenContentFilter(qb, options))
      .execute();
  }

  /** Every account's photos with these contents, Locked ones included (and marked). */
  getByChecksumsForAnyOwner(checksums: Buffer[]) {
    return this.db
      .selectFrom('asset')
      .select(['id', 'ownerId', 'checksum', 'deletedAt', 'status', 'originalPath', 'libraryId', 'isExternal'])
      .select(isLocked('asset').as('isLocked'))
      .where('checksum', 'in', checksums)
      .execute();
  }

  @GenerateSql({ params: [DummyValue.UUID, DummyValue.BUFFER, { excludeNsfw: true }] })
  async getUploadAssetIdByChecksum(
    ownerId: string,
    checksum: Buffer,
    options: AssetChecksumOptions = {},
  ): Promise<string | undefined> {
    const asset = await this.db
      .selectFrom('asset')
      .select('id')
      .where('ownerId', '=', asUuid(ownerId))
      .where('checksum', '=', checksum)
      .where('libraryId', 'is', null)
      .$call((qb) => withLockedOwnerScope(qb, options.lockedOwnerId))
      .$call((qb) => withHiddenContentFilter(qb, options))
      .limit(1)
      .executeTakeFirst();
    return asset?.id;
  }

  private uploadSkips(ownerId: string, since: Date, { includeLocked = true } = {}) {
    return this.db
      .selectFrom('asset_backup_deletion as deletion')
      .where('deletion.ownerId', '=', asUuid(ownerId))
      .where('deletion.deletedAt', '>=', since)
      .where('deletion.checksum', 'is not', null)
      .where('deletion.checksumAlgorithm', 'in', ['sha256', 'sha1'])
      .$if(!includeLocked, (qb) => qb.where('deletion.wasLocked', '=', false))
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('asset_upload_skip_exception as allowed')
              .select(sql.lit(1).as('exists'))
              .whereRef('allowed.ownerId', '=', 'deletion.ownerId')
              .whereRef('allowed.checksum', '=', 'deletion.checksum')
              .whereRef('allowed.createdAt', '>=', 'deletion.deletedAt'),
          ),
        ),
      )
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('asset')
              .select(sql.lit(1).as('exists'))
              .whereRef('asset.ownerId', '=', 'deletion.ownerId')
              .whereRef('asset.checksum', '=', 'deletion.checksum'),
          ),
        ),
      );
  }

  @GenerateSql({ params: [DummyValue.UUID, [DummyValue.BUFFER], DummyValue.DATE] })
  async getUploadSkipped(ownerId: string, checksums: Buffer[], since: Date): Promise<Buffer[]> {
    if (checksums.length === 0) {
      return [];
    }
    const rows = await this.uploadSkips(ownerId, since)
      .select('deletion.checksum')
      .distinct()
      .where('deletion.checksum', 'in', checksums)
      .execute();
    return rows.flatMap(({ checksum }) => (checksum ? [checksum] : []));
  }

  /** FL-2458: the account that last permanently deleted a photo with these contents while it was Locked, if any. */
  // ponytail: no index on the checksum alone, one scan per file in a folder no account uses; add one if slow
  async getLockedDeletionOwner(checksums: Buffer[]): Promise<string | undefined> {
    const deletion = await this.db
      .selectFrom('asset_backup_deletion')
      .select('ownerId')
      .where('checksum', 'in', checksums)
      .where('checksumAlgorithm', 'in', ['sha256', 'sha1'])
      .where('wasLocked', '=', true)
      .orderBy('deletedAt', 'desc')
      .limit(1)
      .executeTakeFirst();
    return deletion?.ownerId;
  }

  private trashedSince(ownerId: string, since: Date, includeLocked: boolean, privacy: HiddenContentQueryOptions) {
    return this.db
      .selectFrom('asset')
      .where('asset.ownerId', '=', asUuid(ownerId))
      .where('asset.status', '=', AssetStatus.Trashed)
      .where('asset.deletedAt', '>=', since)
      .where('asset.libraryId', 'is', null)
      .where('asset.isExternal', '=', false)
      .where('asset.visibility', '!=', AssetVisibility.Hidden)
      .$if(!includeLocked, (qb) => qb.where(isNotLocked('asset')))
      .$call((qb) => withHiddenContentFilter(qb, privacy));
  }

  @GenerateSql({
    params: [DummyValue.UUID, DummyValue.DATE, { limit: 50, offset: 0, includeLocked: false, trashed: {} }],
  })
  async getUploadSkipList(
    ownerId: string,
    since: Date,
    {
      limit,
      offset,
      includeLocked,
      trashed,
    }: { limit: number; offset: number; includeLocked: boolean; trashed?: HiddenContentQueryOptions },
  ) {
    const skipped = this.uploadSkips(ownerId, since, { includeLocked })
      .select([
        sql<Buffer>`deletion.checksum`.as('checksum'),
        sql<Date>`max(deletion."deletedAt")`.as('deletedAt'),
        sql<boolean>`bool_or(deletion."wasLocked")`.as('wasLocked'),
        sql<string | null>`(array_agg(deletion."originalFileName" order by deletion."deletedAt" desc))[1]`.as(
          'originalFileName',
        ),
        sql<string | null>`null::uuid`.as('assetId'),
      ])
      .groupBy('deletion.checksum');

    const rows = trashed
      ? skipped.unionAll(
          this.trashedSince(ownerId, since, includeLocked, trashed).select([
            sql<Buffer>`asset.checksum`.as('checksum'),
            sql<Date>`asset."deletedAt"`.as('deletedAt'),
            isLocked('asset').as('wasLocked'),
            sql<string | null>`asset."originalFileName"`.as('originalFileName'),
            sql<string | null>`asset.id`.as('assetId'),
          ]),
        )
      : skipped;

    const items = await this.db
      .selectFrom(rows.as('skip'))
      .selectAll()
      .orderBy('skip.deletedAt', 'desc')
      .orderBy('skip.checksum')
      .limit(limit)
      .offset(offset)
      .execute();

    const { total } = await this.db
      .selectFrom(rows.as('skip'))
      .select(sql<string>`count(*)`.as('total'))
      .executeTakeFirstOrThrow();

    return {
      items: items.flatMap(({ checksum, deletedAt, wasLocked, originalFileName, assetId }) =>
        checksum
          ? [
              {
                checksum,
                deletedAt: new Date(deletedAt as unknown as string | Date),
                wasLocked,
                originalFileName,
                assetId,
              },
            ]
          : [],
      ),
      total: Number(total),
    };
  }

  @GenerateSql({ params: [DummyValue.UUID, [DummyValue.BUFFER], DummyValue.DATE, { includeLocked: false }] })
  async allowUploadSkips(
    ownerId: string,
    checksums: Buffer[],
    since: Date,
    { includeLocked }: { includeLocked: boolean },
  ): Promise<number> {
    if (checksums.length === 0) {
      return 0;
    }
    const rows = await this.db
      .insertInto('asset_upload_skip_exception')
      .columns(['ownerId', 'checksum', 'createdAt'])
      .expression(
        this.uploadSkips(ownerId, since, { includeLocked })
          .select([
            'deletion.ownerId',
            sql<Buffer>`deletion.checksum`.as('checksum'),
            sql<Date>`clock_timestamp()`.as('createdAt'),
          ])
          .where('deletion.checksum', 'in', checksums)
          .groupBy(['deletion.ownerId', 'deletion.checksum']),
      )
      .onConflict((oc) =>
        oc.columns(['ownerId', 'checksum']).doUpdateSet((eb) => ({ createdAt: eb.ref('excluded.createdAt') })),
      )
      .returning('checksum')
      .execute();
    return rows.length;
  }

  async getReuploadWanted(assetIds: string[]): Promise<Set<string>> {
    if (assetIds.length === 0) {
      return new Set();
    }
    const { rows } = await sql<{ assetId: string }>`SELECT DISTINCT h."assetId" FROM public.asset_health h
      WHERE h."assetId" = ANY(${assetIds}::uuid[]) AND h.category = 'corrupt'
        AND h.status IN ('corrupt_confirmed', 'corrupt_suspect') AND h."resolvedAt" IS NULL AND h."dismissedAt" IS NULL
        AND coalesce((h.resolution->>'reuploadRecommended')::boolean, false)`.execute(this.db);
    return new Set(rows.map(({ assetId }) => assetId));
  }

  /** The photos Library care repaired whose true original has one of these checksums, while the repair is in place. */
  private repairedByOriginal(checksums: Buffer[]) {
    const hexes = checksums.map((checksum) => checksum.toString('hex'));
    const repaired = this.db
      .selectFrom('asset_health')
      .select(['asset_health.assetId', sql<string>`asset_health.evidence->>'repairedChecksum'`.as('repairedChecksum')])
      .where('asset_health.category', '=', MediaHealthCategory.Corrupt)
      .where('asset_health.status', '=', MediaHealthStatus.Resolved)
      .where('asset_health.dismissedAt', 'is', null)
      .where(sql<string>`asset_health.evidence->>'fixState'`, 'in', ['repaired', 'part-saved'])
      .where((eb) =>
        eb.or([
          eb(sql<string>`asset_health.evidence->>'originalChecksum'`, 'in', hexes),
          eb(sql<string>`asset_health.evidence->>'originalSha256'`, 'in', hexes),
        ]),
      );

    return this.db
      .selectFrom('asset')
      .where(sql<boolean>`("asset"."id", encode("asset"."checksum", 'hex')) IN (${repaired})`)
      .where('asset.libraryId', 'is', null)
      .where('asset.isExternal', '=', false);
  }

  async getRepairedByOriginal(
    ownerId: string,
    checksums: Buffer[],
    options: AssetChecksumOptions = {},
  ): Promise<string | undefined> {
    const asset = await this.repairedByOriginal(checksums)
      .select('asset.id')
      .where('asset.deletedAt', 'is', null)
      .where('asset.ownerId', '=', asUuid(ownerId))
      .$call((qb) => withLockedOwnerScope(qb, options.lockedOwnerId))
      .$call((qb) => withHiddenContentFilter(qb, options))
      .limit(1)
      .executeTakeFirst();
    return asset?.id;
  }

  /**
   * FL-2458: every account's repaired photos whose true original has these contents. Locked ones and ones in the
   * Trash are included (and marked), so their original is never taken for a photo no library has.
   */
  getRepairedByOriginalForAnyOwner(
    checksums: Buffer[],
  ): Promise<{ id: string; ownerId: string; isLocked: boolean; deletedAt: Date | null }[]> {
    return this.repairedByOriginal(checksums)
      .select(['asset.id', 'asset.ownerId', 'asset.deletedAt'])
      .select(isLocked('asset').as('isLocked'))
      .execute();
  }

  async hasSha1OnlyRepairs(ownerId: string): Promise<boolean> {
    const { rows } = await sql<{ found: boolean }>`SELECT EXISTS (SELECT 1 FROM public.asset_health h
      JOIN public.asset a ON a.id = h."assetId"
      WHERE a."ownerId" = ${ownerId}::uuid AND a."deletedAt" IS NULL AND h.category = 'corrupt' AND h.status = 'resolved'
        AND h."dismissedAt" IS NULL AND h.evidence->>'fixState' IN ('repaired', 'part-saved')
        AND length(h.evidence->>'originalChecksum') = 40 AND NOT h.evidence ? 'originalSha256') AS found`.execute(
      this.db,
    );
    return rows[0]?.found ?? false;
  }

  async isVisibleToUploader(ownerId: string, assetId: string, options: AssetChecksumOptions = {}): Promise<boolean> {
    const asset = await this.db
      .selectFrom('asset')
      .select('asset.id')
      .where('asset.id', '=', asUuid(assetId))
      .where('asset.ownerId', '=', asUuid(ownerId))
      .where('asset.deletedAt', 'is', null)
      .$call((qb) => withLockedOwnerScope(qb, options.lockedOwnerId))
      .$call((qb) => withHiddenContentFilter(qb, options))
      .executeTakeFirst();
    return Boolean(asset);
  }

  async countUploadedOriginals(): Promise<number> {
    const row = await this.db
      .selectFrom('asset')
      .select((eb) => eb.fn.countAll<string>().as('count'))
      .where('libraryId', 'is', null)
      .where('deletedAt', 'is', null)
      .executeTakeFirstOrThrow();
    return Number(row.count);
  }

  resendSharedDetails(ids: string[]): Promise<void> {
    return resendSharedDetails(this.db, ids);
  }

  async isSharedLinkUpload(id: string): Promise<boolean> {
    const row = await this.db
      .selectFrom('asset_ledger')
      .select('assetId')
      .where('assetId', '=', asUuid(id))
      .where('addedVia', '=', 'shared-link')
      .executeTakeFirst();
    return row !== undefined;
  }

  findLivePhotoMatch({ ownerId, otherAssetId, livePhotoCID, type }: LivePhotoSearchOptions) {
    return this.db
      .selectFrom('asset')
      .select(['asset.id', 'asset.ownerId', 'asset.livePhotoVideoId'])
      .innerJoin('asset_exif', 'asset.id', 'asset_exif.assetId')
      .where('id', '!=', asUuid(otherAssetId))
      .where('ownerId', '=', asUuid(ownerId))
      .where('type', '=', type)
      .where('asset_exif.livePhotoCID', '=', livePhotoCID)
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('asset_ledger')
              .select(sql.lit(1).as('exists'))
              .where((ledger) =>
                ledger.or([
                  ledger('asset_ledger.assetId', '=', ledger.ref('asset.id')),
                  ledger('asset_ledger.assetId', '=', asUuid(otherAssetId)),
                ]),
              )
              .where('asset_ledger.addedVia', '=', 'shared-link'),
          ),
        ),
      )
      .limit(1)
      .executeTakeFirst();
  }

  @GenerateSql({ params: [{ userId: DummyValue.UUID, tagIds: [], personIds: [DummyValue.UUID], petIds: [] }] })
  async countLockedRuleMatches(
    filter: Pick<HiddenContentFilter, 'userId' | 'tagIds' | 'personIds' | 'petIds'>,
  ): Promise<{ photos: number; videos: number }> {
    const rules: HiddenContentFilter = { ...filter, includeNsfw: false, scope: 'owned' };
    const row = await this.db
      .selectFrom('asset')
      .select((eb) => eb.fn.countAll<string>().filterWhere('type', '=', AssetType.Image).as('photos'))
      .select((eb) => eb.fn.countAll<string>().filterWhere('type', '=', AssetType.Video).as('videos'))
      .where('ownerId', '=', asUuid(filter.userId))
      .where('deletedAt', 'is', null)
      .where(visibilityIn([AssetVisibility.Timeline, AssetVisibility.Archive]))
      .where(hiddenContentAssetIdExists(sql.ref('asset.id'), rules))
      .executeTakeFirstOrThrow();
    return { photos: Number(row.photos), videos: Number(row.videos) };
  }

  async getICloudContributors(assetId: string, ownerId: string): Promise<ICloudContributorsRow | undefined> {
    const { rows } = await sql<ICloudContributorsRow>`
      SELECT r.source->'contributors' parsed, r.source#>'{assetFields,contributors}' asset,
        r.source#>'{masterFields,contributors}' master,
        (SELECT l.fields#>>'{zoneID,ownerRecordName}' FROM public.icloud_record l
          WHERE l."connectionId"=r."connectionId" AND l."recordType"='Library' AND NOT l.deleted
            AND l.fields->>'area'='private' AND l.fields#>>'{zoneID,zoneName}'='PrimarySync'
          LIMIT 1) account
      FROM (
        SELECT 0 hop, own.* FROM public.icloud_resource own
          WHERE own."assetId"=${assetId}::uuid AND own."ownerId"=${ownerId}::uuid AND own."auditRequestId" IS NULL
        UNION ALL
        SELECT 1 hop, merged.* FROM public.icloud_resource merged
          WHERE (merged.source#>>'{_sync,successor,assetId}')=${assetId}::text AND merged."ownerId"=${ownerId}::uuid
            AND merged."auditRequestId" IS NULL AND ${liveICloudSuccessor('merged')}
            AND NOT EXISTS (SELECT 1 FROM public.icloud_resource mine WHERE mine."assetId"=${assetId}::uuid
              AND mine."ownerId"=${ownerId}::uuid AND mine."auditRequestId" IS NULL)
      ) r
      WHERE coalesce(r.source->'contributors', r.source#>'{assetFields,contributors}', r.source#>'{masterFields,contributors}') IS NOT NULL
      ORDER BY r.hop, r.id
      LIMIT 1`.execute(this.db);
    return rows[0];
  }

  // --------------------------------------------------------------------------
  // Shared Favorites, Statistics & Calendar Heatmap
  // --------------------------------------------------------------------------

  async getSharedFavoriteIds(userId: string, assetIds: string[]): Promise<Set<string>> {
    if (assetIds.length === 0) {
      return new Set();
    }
    const rows = await this.db
      .selectFrom('asset_favorite')
      .select('assetId')
      .where('userId', '=', asUuid(userId))
      .where('assetId', '=', anyUuid(assetIds))
      .execute();
    return new Set(rows.map(({ assetId }) => assetId));
  }

  getSharedFavoritePlaces(userId: string, options: HiddenContentQueryOptions = {}) {
    const query = this.db
      .selectFrom('asset_favorite')
      .innerJoin('asset', 'asset.id', 'asset_favorite.assetId')
      .innerJoin('album_asset', 'album_asset.assetId', 'asset.id')
      .innerJoin('album', (join) =>
        join.onRef('album.id', '=', 'album_asset.albumId').on('album.deletedAt', 'is', null),
      )
      .innerJoin('album_user', (join) =>
        join.onRef('album_user.albumId', '=', 'album.id').on('album_user.userId', '=', asUuid(userId)),
      )
      .innerJoin('album_user as album_owner_user', (join) =>
        join.onRef('album_owner_user.albumId', '=', 'album.id').on('album_owner_user.role', '=', AlbumUserRole.Owner),
      )
      .innerJoin('user as album_owner', 'album_owner.id', 'album_owner_user.userId')
      .select([
        'asset.id as assetId',
        'album.id as albumId',
        'album.albumName as name',
        'album.kind as kind',
        'album_owner.id as ownerId',
        'album_owner.name as ownerName',
      ])
      .where('asset_favorite.userId', '=', asUuid(userId))
      .where('asset.ownerId', '!=', asUuid(userId))
      .where('asset.deletedAt', 'is', null)
      .where(visibilityIn([AssetVisibility.Timeline, AssetVisibility.Archive]))
      .where(isNotLocked('asset'))
      .orderBy('asset.fileCreatedAt', 'desc')
      .orderBy('asset.id', 'desc');
    return withHiddenContentFilter(query, { ...options, othersRulesViewerId: userId }).execute();
  }

  @Chunked({ paramIndex: 1, chunkSize: Math.floor(DATABASE_PARAMETER_CHUNK_SIZE / 2) })
  async setSharedFavorites(userId: string, assetIds: string[], isFavorite: boolean): Promise<void> {
    if (assetIds.length === 0) {
      return;
    }
    if (isFavorite) {
      await this.db
        .insertInto('asset_favorite')
        .values(assetIds.map((assetId) => ({ userId, assetId })))
        .onConflict((oc) => oc.columns(['userId', 'assetId']).doNothing())
        .execute();
      return;
    }
    await this.db
      .deleteFrom('asset_favorite')
      .where('userId', '=', asUuid(userId))
      .where('assetId', '=', anyUuid(assetIds))
      .execute();
  }

  /**
   * FL-2236: the Trash is one place for both workspaces (Boards has none of its own, and sends people to "your Trash"),
   * so trashed items are counted in every scope unless one is asked for, as `GET /trash/summary` counts them.
   */
  getStatistics(ownerId: string, options: AssetStatsOptions): Promise<AssetStats> {
    const { visibility, isFavorite, isTrashed } = options;
    const libraryScope = options.libraryScope ?? (isTrashed ? undefined : LibraryScope.Personal);
    return this.db
      .selectFrom('asset')
      .$if(libraryScope !== undefined, (qb) => qb.where(libraryScopePredicate(libraryScope!)))
      .select((eb) => eb.fn.countAll<number>().filterWhere('type', '=', AssetType.Audio).as(AssetType.Audio))
      .select((eb) => eb.fn.countAll<number>().filterWhere('type', '=', AssetType.Image).as(AssetType.Image))
      .select((eb) => eb.fn.countAll<number>().filterWhere('type', '=', AssetType.Video).as(AssetType.Video))
      .select((eb) => eb.fn.countAll<number>().filterWhere('type', '=', AssetType.Other).as(AssetType.Other))
      .where('ownerId', '=', asUuid(ownerId))
      .$if(visibility === undefined, (qb) => withDefaultVisibility(qb, options.revealLockedOwnerId))
      .$if(Boolean(visibility), (qb) => qb.where(visibilityIs(visibility!, 'asset', options.revealLockedOwnerId)))
      .$if(isFavorite !== undefined, (qb) => qb.where('isFavorite', '=', isFavorite!))
      .$if(Boolean(isTrashed), (qb) => qb.where('asset.status', '!=', AssetStatus.Deleted))
      .$call((qb) => withHiddenContentFilter(qb, options))
      .where('deletedAt', isTrashed ? 'is not' : 'is', null)
      .executeTakeFirstOrThrow();
  }

  @GenerateSql({
    params: [DummyValue.UUID, { from: DummyValue.DATE, to: DummyValue.DATE, type: CalendarHeatmapType.Upload }],
  })
  getCalendarHeatmap(
    ownerId: string,
    dto: { from: Date; to: Date; type: CalendarHeatmapType; lockedOwnerId?: string },
  ) {
    const dateColumns: Record<CalendarHeatmapType, { order: AssetOrderBy; column: 'createdAt' | 'localDateTime' }> = {
      [CalendarHeatmapType.Upload]: { order: AssetOrderBy.CreatedAt, column: 'createdAt' },
      [CalendarHeatmapType.Taken]: { order: AssetOrderBy.TakenAt, column: 'localDateTime' },
    };
    const { order, column } = dateColumns[dto.type];
    const date = truncatedDate<Date>(order, 'DAY');
    return this.db
      .selectFrom('asset')
      .where(libraryScopePredicate(LibraryScope.Personal))
      .select(date.as('date'))
      .select((eb) => eb.fn.countAll<number>().as('count'))
      .where('ownerId', '=', asUuid(ownerId))
      .where(column, '>=', dto.from)
      .where(column, '<', dto.to)
      .where('deletedAt', 'is', null)
      .$call((qb) => withLockedOwnerScope(qb, dto.lockedOwnerId))
      .groupBy(date)
      .orderBy('date', 'asc')
      .execute();
  }

  // --------------------------------------------------------------------------
  // Timeline Buckets, Caching & Highlights
  // --------------------------------------------------------------------------

  @GenerateSql(
    { params: [{}, { user: { id: DummyValue.UUID } }] },
    { name: 'search filter', params: [timelineFilterExample, { user: { id: DummyValue.UUID } }] },
    {
      name: 'search filter in a map area',
      params: [
        { ...timelineFilterExample, bbox: { west: 11.07, south: 49.41, east: 11.11, north: 49.45 } },
        { user: { id: DummyValue.UUID } },
      ],
    },
  )
  async getTimeBuckets(
    options: TimeBucketOptions,
    auth?: AuthDto,
    pages?: { pageSize: number; locateAssetId?: string; sort?: TimelineOrderedSort },
  ): Promise<TimeBucketItem[]> {
    if (pages?.sort) {
      return executeSortedTimeBucketLookup(this.db, options, auth, {
        pageSize: pages.pageSize,
        locateAssetId: pages.locateAssetId,
        sort: pages.sort,
      });
    }

    if (pages) {
      const bucketDate = timelineBucketDateExpr(options);
      const added = options.dateType === TimeBucketDateType.Added || options.orderBy === AssetOrderBy.CreatedAt;
      const day = added
        ? sql`(asset."createdAt" AT TIME ZONE ${addedTimeZoneExpr(options)})::date`
        : sql`(asset."localDateTime" AT TIME ZONE 'UTC')::date`;
      const timestamp = added ? sql`asset."createdAt"` : sql`asset."fileCreatedAt"`;
      const direction = sql.raw(options.order === AssetOrder.Asc ? 'asc' : 'desc');
      const window = sql`partition by ${bucketDate} order by ${day} ${direction}, ${timestamp} ${direction},
        asset."originalFileName" ${direction}, asset.id ${direction}`;
      const visible = buildTimelineAssetsQuery(this.db, options, auth, bucketDate).where((eb) =>
        eb.exists(
          eb.selectFrom('asset_exif').select('asset_exif.assetId').whereRef('asset_exif.assetId', '=', 'asset.id'),
        ),
      );
      const monthText = sql<string>`(${bucketDate} at time zone 'UTC')::date::text`;

      const rank = async (months?: string[]) => {
        const selection = visible
          .$if(Boolean(pages.locateAssetId), (qb) =>
            qb.where(
              sql<boolean>`${bucketDate} = (select ${bucketDate} from asset where asset.id = ${pages.locateAssetId}::uuid)`,
            ),
          )
          .$if(Boolean(months), (qb) => qb.where(sql<boolean>`${monthText} = any(${months}::text[])`))
          .select([
            'asset.id',
            'asset.updateId',
            sql<number>`row_number() over (${window})`.as('position'),
            sql<string | null>`lag(asset.id) over (${window})`.as('previousId'),
            sql<string | null>`lead(asset.id) over (${window})`.as('nextId'),
            sql<Date | null>`lag(${day}) over (${window})`.as('previousDay'),
            sql<Date>`${day}`.as('dayDate'),
            sql<number>`extract(day from ${day})::integer`.as('dayNumber'),
            sql<number>`count(*) over (partition by ${bucketDate}, ${day})`.as('dayCount'),
          ]);

        const { rows } = await sql<RankedPage>`
        with ranked as (${selection}),
        fingerprints as materialized (
          select "timeBucket",
            count(*) || ':' || sum(hashtextextended(id::text, 0)) || ':' || max("updateId"::text) as fingerprint
          from ranked group by "timeBucket"
        ),
        numbered as (
          select *, ((position - 1) / ${pages.pageSize})::integer as page,
            (position - 1) % ${pages.pageSize} = 0 as "pageStart" from ranked
        )
        select ("timeBucket" at time zone 'UTC')::date::text as "timeBucket",
          count(*)::integer as count, page,
          (array_agg("previousId") filter (where "pageStart"))[1] as after,
          (array_agg(id) filter (where "pageStart"))[1] as "firstAssetId",
          (array_agg(id) filter (where position % ${pages.pageSize} = 0 or "nextId" is null))[1] as "lastAssetId",
          jsonb_agg(jsonb_build_object('day', "dayNumber", 'count', "dayCount"))
            filter (where "pageStart" or "previousDay" is distinct from "dayDate") as days
          ${pages.locateAssetId ? sql`` : sql`, (select f.fingerprint from fingerprints f where f."timeBucket" = numbered."timeBucket") as fingerprint`}
        from numbered
        ${
          pages.locateAssetId
            ? sql`where ("timeBucket", page) = (
          select "timeBucket", page from numbered where id = ${pages.locateAssetId}::uuid
        )`
            : sql``
        }
        group by "timeBucket", page
        order by "timeBucket" ${direction}, page asc
      `.execute(this.db);
        return rows;
      };

      if (pages.locateAssetId) {
        return rank();
      }

      const key = JSON.stringify([auth?.user.id, auth?.sharedLink?.id, options, pages.pageSize]);
      const storedKey =
        auth && !auth.sharedLink ? createHash('sha256').update(rank.toString()).update(key).digest('hex') : undefined;
      const trustMs = options.datesToCheck ? TIMELINE_DATES_CHECK_TRUST_MS : TIMELINE_SNAPSHOT_TRUST_MS;
      const inMemory = this.calendarPageCache.get(key);
      const loadedAt = this.calendarLoadedAt.get(key);
      const withinDateCheckBound =
        !options.datesToCheck || (loadedAt !== undefined && Date.now() - loadedAt < TIMELINE_DATES_CHECK_TRUST_MS);
      const unchangedSince =
        inMemory &&
        withinDateCheckBound &&
        (await this.timelineUnchangedSince(this.calendarSnapshots.get(key), trustMs));

      if (unchangedSince) {
        if (this.calendarPageCache.get(key) === inMemory) {
          this.calendarSnapshots.set(key, unchangedSince);
          this.calendarPageCache.delete(key);
          this.calendarPageCache.set(key, inMemory);
        }
        if (storedKey) {
          await this.touchTimelineSummary(storedKey, false).catch(() => {});
        }
        return inMemory
          .values()
          .flatMap(({ pages: bucketPages }) => bucketPages)
          .toArray();
      }

      const inFlight = this.calendarPageInFlight.get(key);
      if (inFlight) {
        const joined = await inFlight;
        if (joined.snapshot && (await this.timelineUnchangedSince(joined.snapshot, trustMs)) !== undefined) {
          return joined.items;
        }
      }

      const load = (async (): Promise<{
        items: TimeBucketItem[];
        snapshot?: { snapshot: string; takenAt: number };
      }> => {
        const fingerprintQuery = sql<{ timeBucket: string; fingerprint: string }>`
          select ("timeBucket" at time zone 'UTC')::date::text as "timeBucket",
            count(*) || ':' || sum(hashtextextended(id::text, 0)) || ':' || max("updateId"::text) as fingerprint
          from (${visible.select(['asset.id', 'asset.updateId'])}) visible
          group by "timeBucket"
          order by "timeBucket" ${direction}
        `;
        const cached = inMemory ?? (storedKey ? await this.readTimelineSummary(storedKey) : undefined);
        const snapshot = await this.timelineSnapshot(fingerprintQuery);

        let next: CalendarMonths;
        let rankedMonths: string[];

        if (!cached || cached.size === 0) {
          // Cold first load: rank all months in a single pass without a separate fingerprint scan
          // or a `::text = any(...)` month filter that defeats index usage on the bucket date.
          const ranked = await rank();
          const fresh = Map.groupBy(ranked, (page) => page.timeBucket);
          rankedMonths = fresh.keys().toArray();
          next = new Map(
            fresh.entries().map(([timeBucket, rows]) => {
              const bucketPages = rows.map(({ fingerprint: _fp, ...page }) => page);
              return [timeBucket, { fingerprint: rows[0]?.fingerprint ?? '', pages: bucketPages }];
            }),
          );
        } else {
          const { rows: months } = await fingerprintQuery.execute(this.db);
          const stale = months.filter(
            ({ timeBucket, fingerprint }) => cached.get(timeBucket)?.fingerprint !== fingerprint,
          );
          const ranked =
            stale.length === 0
              ? []
              : stale.length === months.length
                ? await rank()
                : await rank(stale.map(({ timeBucket }) => timeBucket));
          const fresh = Map.groupBy(ranked, (page) => page.timeBucket);
          const staleMonths = new Set(stale.map(({ timeBucket }) => timeBucket));
          rankedMonths = stale.map(({ timeBucket }) => timeBucket);

          next = new Map(
            months.map(({ timeBucket }) => {
              if (!staleMonths.has(timeBucket)) {
                return [timeBucket, cached.get(timeBucket)!];
              }
              const rows = fresh.get(timeBucket) ?? [];
              const bucketPages = rows.map(({ fingerprint: _fp, ...page }) => page);
              return [timeBucket, { fingerprint: rows[0]?.fingerprint ?? '', pages: bucketPages }];
            }),
          );
        }

        setBoundedLru(this.calendarPageCache, key, next, CALENDAR_PAGE_CACHE_SIZE, (oldKey) => {
          this.calendarSnapshots.delete(oldKey);
          this.calendarLoadedAt.delete(oldKey);
        });
        if (snapshot) {
          this.calendarSnapshots.set(key, snapshot);
          this.calendarLoadedAt.set(key, Date.now());
        } else {
          this.calendarSnapshots.delete(key);
          this.calendarLoadedAt.delete(key);
        }

        if (
          storedKey &&
          auth &&
          (rankedMonths.length > 0 || cached?.keys().some((timeBucket) => !next.has(timeBucket)))
        ) {
          const rankedMap = new Map(rankedMonths.map((timeBucket) => [timeBucket, next.get(timeBucket)!]));
          await this.storeTimelineSummary(storedKey, auth.user.id, rankedMap, next.keys().toArray()).catch(() => {});
          this.recordTimelineSummaryTouch(storedKey, Date.now());
        } else if (storedKey) {
          await this.touchTimelineSummary(storedKey, !inMemory).catch(() => {});
        }

        const items = next
          .values()
          .flatMap(({ pages: bucketPages }) => bucketPages)
          .toArray();
        return { items, snapshot };
      })();

      this.calendarPageInFlight.set(key, load);
      try {
        return (await load).items;
      } finally {
        if (this.calendarPageInFlight.get(key) === load) {
          this.calendarPageInFlight.delete(key);
        }
      }
    }

    return this.db
      .with('asset', () => buildTimelineAssetsQuery(this.db, options, auth, timelineBucketDateExpr(options)))
      .selectFrom('asset')
      .select(sql<string>`("timeBucket" AT TIME ZONE 'UTC')::date::text`.as('timeBucket'))
      .select((eb) => eb.fn.countAll<number>().as('count'))
      .groupBy('timeBucket')
      .orderBy('timeBucket', options.order ?? 'desc')
      .execute() as unknown as Promise<TimeBucketItem[]>;
  }

  private async timelineSnapshot(query: RawBuilder<unknown>) {
    try {
      const planKey = createHash('sha256').update(query.compile(this.db).sql).digest('hex');
      const cachedAllWatched = this.timelinePlanWatchedCache.get(planKey);
      if (cachedAllWatched !== undefined) {
        this.timelinePlanWatchedCache.delete(planKey);
        this.timelinePlanWatchedCache.set(planKey, cachedAllWatched);
        return cachedAllWatched ? await this.currentSnapshot() : undefined;
      }

      this.timelineWatchedTables ??= sql<{ relname: string }>`
        select distinct c.relname from pg_trigger t
        join pg_class c on c.oid = t.tgrelid
        join pg_proc p on p.oid = t.tgfoid
        where p.proname = 'timeline_change_log' and not t.tgisinternal and t.tgenabled <> 'D'
      `
        .execute(this.db)
        .then(({ rows }) => new Set([...rows.map(({ relname }) => relname), 'video_face']));

      const watched = await this.timelineWatchedTables;
      const { rows } = await sql<{ 'QUERY PLAN': unknown }>`explain (format json) ${query}`.execute(this.db);
      const read = new Set<string>();
      const walk = (node: unknown): void => {
        if (Array.isArray(node)) {
          for (const child of node) {
            walk(child);
          }
        } else if (node && typeof node === 'object') {
          for (const [field, value] of Object.entries(node)) {
            if (field === 'Relation Name' && typeof value === 'string') {
              read.add(value);
            }
            walk(value);
          }
        }
      };
      walk(rows.map((row) => row['QUERY PLAN']));

      const allWatched = read.size > 0 && !read.values().some((table) => !watched.has(table));
      setBoundedLru(this.timelinePlanWatchedCache, planKey, allWatched, TIMELINE_PLAN_CACHE_SIZE);
      return allWatched ? await this.currentSnapshot() : undefined;
    } catch {
      this.timelineWatchedTables = undefined;
      return;
    }
  }

  /** What the database has committed now, for `timelineUnchangedSince`. Take it before the read it is kept with. */
  async currentSnapshot() {
    const takenAt = Date.now();
    const { rows } = await sql<{ snapshot: string }>`select pg_current_snapshot()::text as snapshot`.execute(this.db);
    const snapshot = rows[0]?.snapshot;
    return snapshot ? { snapshot, takenAt } : undefined;
  }

  /** The present snapshot when no photo, lock, face, pet, tag or album changed since `known`; otherwise nothing. */
  async timelineUnchangedSince(known?: { snapshot: string; takenAt: number }, maxTrustMs = TIMELINE_SNAPSHOT_TRUST_MS) {
    if (!known || Date.now() - known.takenAt > maxTrustMs) {
      return;
    }
    const takenAt = Date.now();
    try {
      const { rows } = await sql<{ snapshot: string; changed: boolean }>`
        select pg_current_snapshot()::text as snapshot, exists (
          select 1 from timeline_change
          where xid >= pg_snapshot_xmin(${known.snapshot}::pg_snapshot)::text::bigint
            and not pg_visible_in_snapshot(xid::text::xid8, ${known.snapshot}::pg_snapshot)
        ) as changed
      `.execute(this.db);
      if (rows[0].changed || Date.now() - known.takenAt > maxTrustMs) {
        return;
      }
      return { snapshot: rows[0].snapshot, takenAt };
    } catch {
      return;
    }
  }

  /**
   * Whether an answer counted at `since` may hold something its viewer must not see any more (`mayHaveHiddenSince`).
   */
  @GenerateSql({
    params: [
      [DummyValue.UUID],
      {
        hiddenContent: {
          userId: DummyValue.UUID,
          includeNsfw: false,
          tagIds: [DummyValue.UUID],
          personIds: [DummyValue.UUID],
          petIds: [DummyValue.UUID],
          scope: 'owned',
        },
      },
      DummyValue.DATE,
    ],
  })
  async mayHaveHiddenSince(ownerIds: string[], options: HiddenContentQueryOptions, since: Date): Promise<boolean> {
    return mayHaveHiddenSince(this.db, ownerIds, options, since);
  }

  async pruneTimelineChanges() {
    const floor = this.timelinePruneFloor;
    if (floor && Date.now() - floor.takenAt < 2 * TIMELINE_SNAPSHOT_TRUST_MS) {
      return;
    }
    if (floor) {
      await sql`
        delete from timeline_change where xid < pg_snapshot_xmin(${floor.snapshot}::pg_snapshot)::text::bigint
      `.execute(this.db);
    }
    this.timelinePruneFloor = await this.currentSnapshot();
  }

  @GenerateSql({ params: [DummyValue.STRING] })
  private async readTimelineSummary(key: string): Promise<CalendarMonths | undefined> {
    const rows = await this.db
      .selectFrom('timeline_summary')
      .select(['timeBucket', 'fingerprint', 'pages'])
      .where('key', '=', key)
      .execute();
    return rows.length > 0
      ? new Map(
          rows.map(({ timeBucket, fingerprint, pages }) => [
            timeBucket,
            { fingerprint, pages: pages as TimeBucketItem[] },
          ]),
        )
      : undefined;
  }

  private recordTimelineSummaryTouch(key: string, now: number) {
    setBoundedLru(this.timelineSummaryTouchedAt, key, now, 2000);
  }

  private async touchTimelineSummary(key: string, readFromStore: boolean) {
    const now = Date.now();
    if (!readFromStore && now - (this.timelineSummaryTouchedAt.get(key) ?? 0) < TIMELINE_SUMMARY_TOUCH_MS) {
      return;
    }
    this.recordTimelineSummaryTouch(key, now);
    await this.db
      .updateTable('timeline_summary')
      .set({ usedAt: new Date(now) })
      .where('key', '=', key)
      .execute();
  }

  private async storeTimelineSummary(key: string, userId: string, ranked: CalendarMonths, timeBuckets: string[]) {
    const usedAt = new Date();
    if (ranked.size > 0) {
      await this.db
        .insertInto('timeline_summary')
        .values(
          [...ranked].map(([timeBucket, { fingerprint, pages }]) => ({
            key,
            timeBucket,
            userId,
            fingerprint,
            pages: sql<unknown>`${JSON.stringify(pages)}::text::jsonb`,
            usedAt,
          })),
        )
        .onConflict((oc) =>
          oc.columns(['key', 'timeBucket']).doUpdateSet((eb) => ({
            fingerprint: eb.ref('excluded.fingerprint'),
            pages: eb.ref('excluded.pages'),
            usedAt: eb.ref('excluded.usedAt'),
          })),
        )
        .execute();
    }
    await this.db
      .deleteFrom('timeline_summary')
      .where('key', '=', key)
      .where(sql<boolean>`"timeBucket" <> all(${timeBuckets}::text[])`)
      .execute();
    await this.db.updateTable('timeline_summary').set({ usedAt }).where('key', '=', key).execute();
    await sql`
      delete from timeline_summary where "userId" = ${userId}::uuid and key not in (
        select key from timeline_summary where "userId" = ${userId}::uuid
        group by key order by max("usedAt") desc limit ${TIMELINE_SUMMARY_STORED_PER_USER}
      )
    `.execute(this.db);
  }

  @GenerateSql({
    params: [{}, { user: { id: DummyValue.UUID } }, { grouping: 'month', highlightCount: 4, withPlaces: true }],
  })
  async getTimelineHighlights(
    options: TimeBucketOptions,
    auth: AuthDto | undefined,
    highlightOptions: TimelineHighlightOptions,
  ): Promise<TimelineHighlightItem[]> {
    const cacheable =
      !options.excludeNsfw &&
      !options.hiddenContent &&
      !options.imageEnrichment &&
      options.withPartners !== false &&
      !auth?.hideNsfwAssets;

    const trustMs = options.datesToCheck
      ? Math.min(TIMELINE_HIGHLIGHTS_TTL_MS, TIMELINE_DATES_CHECK_TRUST_MS)
      : TIMELINE_HIGHLIGHTS_TTL_MS;
    const cacheKey = cacheable
      ? JSON.stringify([
          auth?.user.id ?? null,
          auth?.sharedLink?.id ?? null,
          Boolean(auth?.session?.hasElevatedPermission),
          Boolean(auth?.hideNsfwAssets),
          options,
          highlightOptions,
        ])
      : undefined;

    if (cacheKey) {
      const cached = this.timelineHighlightsCache.get(cacheKey);
      if (cached && Date.now() - cached.cachedAt < trustMs) {
        const unchangedSince = await this.timelineUnchangedSince(cached.snapshot, trustMs);
        if (unchangedSince) {
          if (this.timelineHighlightsCache.get(cacheKey) === cached) {
            cached.snapshot = unchangedSince;
            this.timelineHighlightsCache.delete(cacheKey);
            this.timelineHighlightsCache.set(cacheKey, cached);
          }
          return cloneTimelineHighlights(cached.items);
        }
      }
      const inFlight = this.timelineHighlightsInFlight.get(cacheKey);
      if (inFlight) {
        return cloneTimelineHighlights(await inFlight);
      }
    }

    const load = (async (): Promise<TimelineHighlightItem[]> => {
      const highlightsQuery = buildTimelineHighlightsQuery(this.db, options, auth, highlightOptions);
      const snapshot = cacheKey ? await this.currentSnapshot().catch(() => {}) : undefined;
      const { rows } = await highlightsQuery.execute(this.db);
      const items: TimelineHighlightItem[] = rows.map((row) => ({
        timeBucket: row.timeBucket,
        count: Number(row.count),
        keyAssetId: row.keyAssetId,
        highlightAssetIds: row.highlightAssetIds ?? [],
        places: row.places ?? [],
      }));

      if (cacheKey && snapshot) {
        setBoundedLru(
          this.timelineHighlightsCache,
          cacheKey,
          { items, snapshot, cachedAt: Date.now() },
          TIMELINE_HIGHLIGHTS_CACHE_SIZE,
        );
      }
      return items;
    })();

    if (cacheKey) {
      this.timelineHighlightsInFlight.set(cacheKey, load);
    }
    try {
      return cloneTimelineHighlights(await load);
    } finally {
      if (cacheKey && this.timelineHighlightsInFlight.get(cacheKey) === load) {
        this.timelineHighlightsInFlight.delete(cacheKey);
      }
    }
  }

  @GenerateSql(
    { params: [DummyValue.TIME_BUCKET, { withStacked: true }, { user: { id: DummyValue.UUID } }] },
    {
      name: 'search filter',
      params: [
        DummyValue.TIME_BUCKET,
        { withStacked: true, ...timelineFilterExample },
        { user: { id: DummyValue.UUID } },
      ],
    },
  )
  getTimeBucket(timeBucket: string, options: TimeBucketOptions, auth: AuthDto, calendarPage?: TimelineCalendarPage) {
    const anchorId = calendarPage?.after ?? calendarPage?.before;
    if (!anchorId) {
      return executeTimelineAssetColumns(this.db, options, auth, { timeBucket, calendarPage });
    }
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .execute(async (tx) => {
        const added = options.dateType === TimeBucketDateType.Added || options.orderBy === AssetOrderBy.CreatedAt;
        const day = added
          ? sql`(asset."createdAt" AT TIME ZONE ${addedTimeZoneExpr(options)})::date`
          : sql`(asset."localDateTime" AT TIME ZONE 'UTC')::date`;
        const timestamp = added ? sql`asset."createdAt"` : sql`asset."fileCreatedAt"`;
        const bucketDate = timelineBucketDateExpr(options);
        const bucket = timeBucket.replace(/^[+-]/, '');
        const tz = addedTimeZoneExpr(options);
        const useAddedRange = added && isNonUtcAddedTimeZone(options);
        const cursor = await buildTimelineAssetsQuery(tx, options, auth, bucketDate)
          .where('asset.id', '=', asUuid(anchorId))
          .$if(!useAddedRange, (qb) => qb.where(bucketDate, '=', sql<Date>`${bucket}::timestamptz`))
          .$if(useAddedRange, (qb) =>
            qb
              .where(
                sql<boolean>`asset."createdAt" >= ((date_trunc('MONTH', ${bucket}::timestamptz AT TIME ZONE 'UTC') AT TIME ZONE ${tz}) - interval '2 hours')`,
              )
              .where(
                sql<boolean>`asset."createdAt" < (((date_trunc('MONTH', ${bucket}::timestamptz AT TIME ZONE 'UTC') + interval '1 month') AT TIME ZONE ${tz}) + interval '2 hours')`,
              )
              .where(bucketDate, '=', sql<Date>`${bucket}::timestamptz`),
          )
          .where((eb) =>
            eb.exists(
              eb.selectFrom('asset_exif').select('asset_exif.assetId').whereRef('asset_exif.assetId', '=', 'asset.id'),
            ),
          )
          .select([
            sql<string>`${day}::text`.as('day'),
            sql<string>`${timestamp}::text`.as('timestamp'),
            'asset.originalFileName as name',
            'asset.id',
          ])
          .executeTakeFirst();
        if (!cursor) {
          throw new ConflictException('Calendar page changed; refresh the timeline');
        }
        return executeTimelineAssetColumns(tx, options, auth, {
          timeBucket,
          calendarPage: { ...calendarPage!, cursor },
        });
      });
  }

  @GenerateSql({
    params: [{ withStacked: true }, { user: { id: DummyValue.UUID } }, { sort: 'filename', skip: 0, take: 100 }],
  })
  getTimelineOrdered(options: TimeBucketOptions, auth: AuthDto, page: TimelineOrderedPage) {
    return executeTimelineAssetColumns(this.db, options, auth, { page });
  }

  // --------------------------------------------------------------------------
  // Explore, Privacy Filtering & Asset Files
  // --------------------------------------------------------------------------

  @GenerateSql({ params: [DummyValue.UUID, { minAssetsPerField: 5, maxFields: 12 }] })
  async getAssetIdByCity(ownerId: string, options: AssetExploreFieldOptions) {
    const { minAssetsPerField, maxFields } = options;
    const items = await this.db
      .selectFrom('asset')
      .innerJoin('asset_exif', 'asset.id', 'asset_exif.assetId')
      .select([sql<string>`min(asset.id::text)`.as('data'), 'asset_exif.city as value'])
      .$narrowType<{ value: NotNull }>()
      .where('asset_exif.city', 'is not', null)
      .where('ownerId', '=', asUuid(ownerId))
      .where(isTimelineVisible('asset', options.revealLockedOwnerId))
      .where(libraryScopePredicate(LibraryScope.Personal))
      .where('type', '=', AssetType.Image)
      .where('deletedAt', 'is', null)
      .$call((qb) => withHiddenContentFilter(qb, options))
      .groupBy('asset_exif.city')
      .having((eb) => eb.fn.count('asset.id'), '>=', minAssetsPerField)
      .orderBy('asset_exif.city')
      .limit(maxFields)
      .execute();
    return { fieldName: 'exifInfo.city', items };
  }

  @GenerateSql({ params: [DummyValue.UUID, { minAssetsPerField: 5, maxFields: 12 }] })
  async getRecentlyCreatedAssetIds(ownerId: string, options: AssetExploreFieldOptions) {
    const { maxFields } = options;
    const items = await this.db
      .selectFrom('asset')
      .select(['id as data', 'createdAt as value'])
      .where('ownerId', '=', asUuid(ownerId))
      .where(isTimelineVisible('asset', options.revealLockedOwnerId))
      .where(libraryScopePredicate(LibraryScope.Personal))
      .where('type', '=', AssetType.Image)
      .where('deletedAt', 'is', null)
      .$call((qb) => withHiddenContentFilter(qb, options))
      .orderBy('value', 'desc')
      .limit(maxFields)
      .execute();
    return { fieldName: 'createdAt', items };
  }

  @GenerateSql({ params: [[DummyValue.UUID]] })
  @ChunkedSet()
  async getNsfwAssetIds(ids: string[]): Promise<Set<string>> {
    if (ids.length === 0) {
      return new Set();
    }
    const rows = await this.db
      .selectFrom('asset')
      .select('asset.id')
      .where('asset.id', '=', anyUuid(ids))
      .$call(withNsfwAssets)
      .execute();
    return new Set(rows.map(({ id }) => id));
  }

  async getHiddenContentAssetIds(ids: string[], options: HiddenContentQueryOptions): Promise<Set<string>> {
    const hidden = hiddenContentOrOthersRules(options);
    if (ids.length === 0 || !hidden) {
      return new Set();
    }
    const rows = await this.db
      .selectFrom('asset')
      .select('asset.id')
      .where('asset.id', '=', anyUuid(ids))
      .where(hidden)
      .execute();
    return new Set(rows.map(({ id }) => id));
  }

  async upsertFile(file: UpsertAssetFile, kysely: Kysely<DB> = this.db): Promise<void> {
    await kysely
      .insertInto('asset_file')
      .values(file)
      .onConflict((oc) =>
        oc.columns(['assetId', 'type', 'isEdited']).doUpdateSet((eb) => ({
          path: eb.ref('excluded.path'),
          physicalFileId: sql`CASE WHEN ${eb.ref('asset_file.path')} = ${eb.ref('excluded.path')}
            THEN coalesce(${eb.ref('excluded.physicalFileId')}, ${eb.ref('asset_file.physicalFileId')})
            ELSE ${eb.ref('excluded.physicalFileId')} END`,
          renditionIdentity: eb.ref('excluded.renditionIdentity'),
        })),
      )
      .execute();
  }

  async addMissingFile(file: UpsertAssetFile): Promise<string> {
    await this.db
      .insertInto('asset_file')
      .values(file)
      .onConflict((oc) => oc.columns(['assetId', 'type', 'isEdited']).doNothing())
      .execute();
    const { path } = await this.db
      .selectFrom('asset_file')
      .select('path')
      .where('assetId', '=', file.assetId)
      .where('type', '=', file.type)
      .where('isEdited', '=', file.isEdited ?? false)
      .executeTakeFirstOrThrow();
    return path;
  }

  async upsertFiles(files: UpsertAssetFile[]): Promise<void> {
    if (files.length === 0) {
      return;
    }
    await this.db
      .insertInto('asset_file')
      .values(files)
      .onConflict((oc) =>
        oc.columns(['assetId', 'type', 'isEdited']).doUpdateSet((eb) => ({
          path: eb.ref('excluded.path'),
          physicalFileId: sql`CASE WHEN ${eb.ref('asset_file.path')} = ${eb.ref('excluded.path')}
            THEN coalesce(${eb.ref('excluded.physicalFileId')}, ${eb.ref('asset_file.physicalFileId')})
            ELSE ${eb.ref('excluded.physicalFileId')} END`,
          renditionIdentity: eb.ref('excluded.renditionIdentity'),
          isProgressive: eb.ref('excluded.isProgressive'),
          isTransparent: eb.ref('excluded.isTransparent'),
        })),
      )
      .execute();
  }

  async deleteFile({
    assetId,
    type,
    edited,
  }: {
    assetId: string;
    type: AssetFileType;
    edited?: boolean;
  }): Promise<void> {
    await this.db
      .deleteFrom('asset_file')
      .where('assetId', '=', asUuid(assetId))
      .where('type', '=', type)
      .$if(edited !== undefined, (qb) => qb.where('isEdited', '=', edited!))
      .execute();
  }

  /** `queue` runs in the same transaction: when it fails the rows stay, so another try still finds the files. */
  async deleteFiles(
    files: Pick<Selectable<AssetFileTable>, 'id'>[],
    queue?: (tx: Transaction<DB>) => Promise<void>,
  ): Promise<void> {
    if (files.length === 0) {
      return;
    }
    await this.inTransaction(async (tx) => {
      await tx
        .deleteFrom('asset_file')
        .where('id', '=', anyUuid(files.map((file) => file.id)))
        .execute();
      await queue?.(tx as Transaction<DB>);
    });
  }

  // --------------------------------------------------------------------------
  // External Libraries & Rendition / Media Lookups
  // --------------------------------------------------------------------------

  async getExcludedExternalAssetIds(
    libraryId: string,
    ids: string[],
    importPaths: string[],
    exclusionPatterns: string[],
  ): Promise<string[]> {
    if (ids.length > 250) {
      throw new Error('Library exclusion checks are limited to 250 assets');
    }
    if (ids.length === 0) {
      return [];
    }
    const paths = importPaths.map((path) => normalizeImportPath(path));
    const exclusions = exclusionPatterns.map((pattern) => globToPostgresRegex(pattern));
    const rows = await this.db
      .selectFrom('asset')
      .select('id')
      .where('id', '=', anyUuid(ids))
      .where('libraryId', '=', asUuid(libraryId))
      .where('isOffline', '=', false)
      .where('isExternal', '=', true)
      .where((eb) =>
        eb.or([
          eb.not(
            eb.or(
              paths.map((path) =>
                eb.or([
                  eb('originalPath', '=', path),
                  eb('originalPath', 'like', `${escapeLikeTerm(path === '/' ? '/' : `${path}/`)}%`),
                ]),
              ),
            ),
          ),
          eb.or(exclusions.map((pattern) => eb('originalPath', '~', pattern))),
        ]),
      )
      .execute();
    return rows.map(({ id }) => id);
  }

  @GenerateSql({ params: [DummyValue.UUID, [DummyValue.STRING]] })
  async filterNewExternalAssetPaths(libraryId: string, paths: string[]): Promise<string[]> {
    const result = await this.db
      .selectFrom(unnest(paths).as('path'))
      .select('path')
      .where((eb) =>
        eb.not(
          eb.exists(
            this.db
              .selectFrom('asset')
              .select('originalPath')
              .whereRef('asset.originalPath', '=', eb.ref('path'))
              .where('libraryId', '=', asUuid(libraryId))
              .where('isExternal', '=', true),
          ),
        ),
      )
      .execute();
    return result.map((row) => row.path as string);
  }

  async setExternalFileSizes(libraryId: string, files: { path: string; size: number }[]) {
    if (files.length === 0) {
      return;
    }
    await sql`insert into "asset_exif" ("assetId", "fileSizeInByte")
      select "asset"."id", "file"."size"
      from unnest(${files.map((file) => file.path)}::text[], ${files.map((file) => file.size)}::bigint[]) as "file"("path", "size")
      join "asset" on "asset"."originalPath" = "file"."path" and "asset"."libraryId" = ${asUuid(libraryId)}
      on conflict ("assetId") do nothing`.execute(this.db);
  }

  async getLibraryAssetCount(libraryId: string): Promise<number> {
    const { count } = await this.db
      .selectFrom('asset')
      .select((eb) => eb.fn.countAll<number>().as('count'))
      .where('libraryId', '=', asUuid(libraryId))
      .executeTakeFirstOrThrow();
    return count;
  }

  private buildGetForOriginal(ids: string[], isEdited: boolean) {
    return this.db
      .selectFrom('asset')
      .select(['asset.id', 'asset.ownerId'])
      .select('originalFileName')
      .where('asset.id', 'in', ids)
      .$if(isEdited, (qb) =>
        qb
          .leftJoin('asset_file', (join) =>
            join
              .onRef('asset.id', '=', 'asset_file.assetId')
              .on('asset_file.isEdited', '=', true)
              .on('asset_file.type', '=', AssetFileType.FullSize),
          )
          .select('asset_file.path as editedPath'),
      )
      .select('originalPath');
  }

  @GenerateSql({ params: [DummyValue.UUID, true] })
  getForOriginal(id: string, isEdited: boolean) {
    return this.buildGetForOriginal([id], isEdited).executeTakeFirstOrThrow();
  }

  @GenerateSql({ params: [[DummyValue.UUID], true] })
  getForOriginals(ids: string[], isEdited: boolean) {
    return this.buildGetForOriginal(ids, isEdited).execute();
  }

  @GenerateSql({ params: [DummyValue.UUID, AssetFileType.Preview, true] })
  async getForThumbnail(id: string, type: AssetFileType, isEdited: boolean) {
    const hdr = type === AssetFileType.HdrPreview || type === AssetFileType.HdrFullSize;
    const row = await this.db
      .selectFrom('asset')
      .where('asset.id', '=', id)
      .leftJoin('asset_file', (join) => {
        const file = join.onRef('asset.id', '=', 'asset_file.assetId').on('asset_file.type', '=', type);
        return hdr
          ? isEdited
            ? file.onRef('asset_file.isEdited', '=', 'asset.isEdited')
            : file.on('asset_file.isEdited', '=', false)
          : file;
      })
      .leftJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
      .leftJoin('library', 'library.id', 'asset.libraryId')
      .select([
        'asset.ownerId',
        'asset.isEdited',
        'asset.originalPath',
        'asset.originalFileName',
        'asset.thumbhash',
        'asset_file.renditionIdentity',
        'asset_exif.imageEncoding',
        'library.thumbnailMode as libraryThumbnailMode',
      ])
      .select(
        isEdited && !hdr
          ? sql<string | null>`coalesce((
              SELECT ${
                type === AssetFileType.FullSize
                  ? sql`saved."masterPath"`
                  : type === AssetFileType.Thumbnail
                    ? sql`coalesce(saved."thumbnailPath", saved."previewPath")`
                    : sql`saved."previewPath"`
              }
              FROM public.asset_develop_revision saved
              WHERE saved.id = ${savedDevelopId(sql`asset.id`)} AND saved."ownerId" = asset."ownerId"
                AND (saved.status = 'rendered' OR saved."hdrRenditionChecksum" IS NOT NULL)
            ), asset_file.path)`.as('path')
          : sql<string | null>`asset_file.path`.as('path'),
      )
      .orderBy('asset_file.isEdited', isEdited ? 'desc' : 'asc')
      .executeTakeFirstOrThrow();
    return row as Omit<typeof row, 'libraryThumbnailMode'> & { libraryThumbnailMode?: LibraryThumbnailMode | null };
  }

  getForOnDemandThumbnail(id: string) {
    return this.db
      .selectFrom('asset')
      .innerJoin('library', 'library.id', 'asset.libraryId')
      .where('asset.id', '=', id)
      .where('library.thumbnailMode', '=', LibraryThumbnailMode.OnDemand)
      .select(['asset.id', 'asset.ownerId', 'asset.type', 'asset.isEdited', 'asset.originalPath'])
      .select(isLocked('asset').as('isLocked'))
      .executeTakeFirst();
  }

  /** FL-2034: records when on-demand thumbnails or previews were last served, in one batched upsert. */
  async recordPreviewViews(views: Array<{ assetId: string; viewedAt: Date }>): Promise<void> {
    if (views.length === 0) {
      return;
    }
    const assetIds = views.map((view) => view.assetId);
    const viewedAts = views.map((view) => view.viewedAt.toISOString());
    await sql`
      INSERT INTO public.asset_preview_view ("assetId", "lastViewedAt")
      SELECT v.asset_id, v.viewed_at
      FROM unnest(${assetIds}::uuid[], ${viewedAts}::timestamptz[]) AS v(asset_id, viewed_at)
      INNER JOIN public.asset a ON a.id = v.asset_id
      ON CONFLICT ("assetId") DO UPDATE
        SET "lastViewedAt" = GREATEST(public.asset_preview_view."lastViewedAt", EXCLUDED."lastViewedAt")
    `.execute(this.db);
  }

  /**
   * FL-2034: finds up to `limit` assets in on-demand libraries with eviction enabled whose thumbnail/preview
   * has not been served since `cutoff`. Never returns uploaded assets or ahead-mode libraries.
   */
  async findStaleOnDemandPreviews({
    cutoff,
    limit,
    onlyOther = false,
  }: {
    cutoff: Date;
    limit: number;
    onlyOther?: boolean;
  }): Promise<string[]> {
    const typeFilter = onlyOther ? sql`AND a.type = ${AssetType.Other}` : sql``;
    const { rows } = await sql<{ id: string }>`
      SELECT a.id
      FROM public.asset a
      INNER JOIN public.library l ON l.id = a."libraryId"
      INNER JOIN public.asset_file af
        ON af."assetId" = a.id
        AND af."isEdited" = false
        AND af.type IN (${AssetFileType.Thumbnail}, ${AssetFileType.Preview})
      LEFT JOIN public.asset_preview_view apv ON apv."assetId" = a.id
      WHERE l."deletedAt" IS NULL
        AND l."thumbnailMode" = ${LibraryThumbnailMode.OnDemand}
        AND l."evictUnusedPreviews" = true
        AND a."deletedAt" IS NULL
        ${typeFilter}
      GROUP BY a.id, apv."lastViewedAt"
      HAVING COALESCE(apv."lastViewedAt", MAX(af."updatedAt")) < ${cutoff}
      ORDER BY COALESCE(apv."lastViewedAt", MAX(af."updatedAt")) ASC
      LIMIT ${limit}
    `.execute(this.db);
    return rows.map((row) => row.id);
  }

  /**
   * FL-2034: removes unedited thumbnail and preview rows, clears thumbhash (unless an edited/developed preview
   * exists), and removes the preview-view record for the given on-demand assets. Rechecks staleness against
   * `cutoff` inside the transaction so a concurrent view is never evicted, and invokes `onDeleted` inside the
   * same transaction so `FileDelete` is persisted atomically with the row removals.
   */
  async evictOnDemandPreviews(
    assetIds: string[],
    cutoff: Date,
    onDeleted?: (tx: Transaction<DB>, paths: string[]) => Promise<void>,
  ): Promise<string[]> {
    if (assetIds.length === 0) {
      return [];
    }
    return this.db.transaction().execute(async (tx) => {
      const { rows } = await sql<{ assetId: string; path: string }>`
        DELETE FROM public.asset_file af
        USING public.asset a, public.library l
        WHERE af."assetId" = a.id
          AND l.id = a."libraryId"
          AND a.id = ANY(${assetIds}::uuid[])
          AND l."deletedAt" IS NULL
          AND l."thumbnailMode" = ${LibraryThumbnailMode.OnDemand}
          AND l."evictUnusedPreviews" = true
          AND a."deletedAt" IS NULL
          AND af."isEdited" = false
          AND af.type IN (${AssetFileType.Thumbnail}, ${AssetFileType.Preview})
          AND NOT EXISTS (
            SELECT 1 FROM public.asset_preview_view apv
            WHERE apv."assetId" = a.id AND apv."lastViewedAt" >= ${cutoff}
          )
          AND NOT EXISTS (
            SELECT 1 FROM public.asset_file recent
            WHERE recent."assetId" = a.id
              AND recent."isEdited" = false
              AND recent.type IN (${AssetFileType.Thumbnail}, ${AssetFileType.Preview})
              AND recent."updatedAt" >= ${cutoff}
          )
        RETURNING af."assetId", af.path
      `.execute(tx);

      const evictedIds = [...new Set(rows.map((row) => row.assetId))];
      if (evictedIds.length > 0) {
        await sql`
          UPDATE public.asset a
          SET thumbhash = NULL
          WHERE a.id = ANY(${evictedIds}::uuid[])
            AND a.thumbhash IS NOT NULL
            AND NOT EXISTS (
              SELECT 1 FROM public.asset_file ef
              WHERE ef."assetId" = a.id
                AND ef."isEdited" = true
                AND ef.type IN (${AssetFileType.Thumbnail}, ${AssetFileType.Preview})
            )
            AND NOT EXISTS (
              SELECT 1 FROM public.asset_develop_revision dr
              WHERE dr."assetId" = a.id
                AND dr."isCurrent" = true
                AND dr.status = 'rendered'
            )
        `.execute(tx);

        await sql`
          DELETE FROM public.asset_preview_view
          WHERE "assetId" = ANY(${evictedIds}::uuid[])
        `.execute(tx);
      }

      const deletedPaths = rows.map((row) => row.path);
      if (deletedPaths.length > 0 && onDeleted) {
        await onDeleted(tx, deletedPaths);
      }

      return deletedPaths;
    });
  }

  // --------------------------------------------------------------------------
  // Develop Revisions & Studio HDR Intermediates
  // --------------------------------------------------------------------------

  async getCurrentDevelop(id: string) {
    const { rows } = await sql<{
      id: string;
      ownerId: string;
      status: AssetDevelopRevisionStatus;
      previewPath: string | null;
      masterPath: string | null;
      hdrMasterPath?: string | null;
      hdrPreviewPath?: string | null;
      hdrRenditionChecksum?: Buffer | null;
      renderedAt?: Date | null;
    }>`
      SELECT id, "ownerId", status, "previewPath", "masterPath", "hdrMasterPath", "hdrPreviewPath", "hdrRenditionChecksum", "renderedAt"
      FROM public.asset_develop_revision
      WHERE "assetId" = ${id}::uuid AND "isCurrent"
      LIMIT 1
    `.execute(this.db);
    return rows[0];
  }

  async getSavedDevelops(ids: string[]) {
    if (ids.length === 0) {
      return [];
    }
    const { rows } = await sql<{
      id: string;
      assetId: string;
      ownerId: string;
      status: AssetDevelopRevisionStatus;
      previewPath: string | null;
      masterPath: string | null;
      hdrMasterPath?: string | null;
      hdrPreviewPath?: string | null;
      hdrRenditionChecksum?: Buffer | null;
      renderedAt?: Date | null;
      thumbnailPath: string | null;
    }>`
      SELECT saved.id, saved."assetId", saved."ownerId", saved.status, saved."previewPath", saved."masterPath",
        saved."hdrMasterPath", saved."hdrPreviewPath", saved."hdrRenditionChecksum", saved."renderedAt",
        saved."thumbnailPath"
      FROM public.asset JOIN public.asset_develop_revision saved ON saved.id = ${savedDevelopId(sql`asset.id`)}
      WHERE asset.id = ANY(${ids}::uuid[]) AND saved."ownerId" = asset."ownerId"
    `.execute(this.db);
    return rows;
  }

  async getCurrentDevelops(ids: string[]) {
    if (ids.length === 0) {
      return [];
    }
    const { rows } = await sql<{
      assetId: string;
      ownerId: string;
      status: AssetDevelopRevisionStatus;
      previewPath: string | null;
      masterPath: string | null;
      hdrMasterPath?: string | null;
      hdrPreviewPath?: string | null;
      hdrRenditionChecksum?: Buffer | null;
      renderedAt?: Date | null;
    }>`
      SELECT "assetId", "ownerId", status, "previewPath", "masterPath", "hdrMasterPath", "hdrPreviewPath", "hdrRenditionChecksum", "renderedAt"
      FROM public.asset_develop_revision
      WHERE "assetId" = ANY(${ids}::uuid[]) AND "isCurrent"
    `.execute(this.db);
    return rows;
  }

  async getStudioHdrIntermediateStates(ids: string[]): Promise<StudioHdrIntermediateState[]> {
    if (ids.length === 0) {
      return [];
    }
    const { rows } = await sql<StudioHdrIntermediateState>`
      SELECT a.id AS "assetId", a."ownerId",
        EXISTS (
          SELECT 1 FROM public.asset_file f
          WHERE f."assetId" = a.id AND f.type = ${AssetFileType.EncodedVideo} AND f."isEdited"
        ) AS edited,
        coalesce(i."ownerId" = a."ownerId" AND i."sourceFingerprint" = ${studioHdrSourceFingerprint}, false) AS current,
        i.status, i.path, i."createdAt"
      FROM public.asset a
      LEFT JOIN public.studio_hdr_intermediate i ON i."assetId" = a.id
      WHERE a.id = ANY(${ids}::uuid[]) AND a."deletedAt" IS NULL
    `.execute(this.db);
    return rows;
  }

  async getCurrentStudioHdrIntermediates(ids: string[]): Promise<Map<string, string>> {
    const states = await this.getStudioHdrIntermediateStates(ids);
    return new Map(
      states
        .filter(({ edited, current, status, path }) => !edited && current && status === 'ready' && path)
        .map(({ assetId, path }) => [assetId, path!]),
    );
  }

  async getStudioHdrSourceFingerprint(id: string): Promise<Buffer | undefined> {
    const { rows } = await sql<{ fingerprint: Buffer }>`
      SELECT ${studioHdrSourceFingerprint} AS fingerprint FROM public.asset a WHERE a.id = ${id}::uuid
    `.execute(this.db);
    return rows[0]?.fingerprint;
  }

  async recordStudioHdrIntermediate(entry: {
    assetId: string;
    ownerId: string;
    sourceFingerprint: Buffer;
    status: StudioHdrIntermediateStatus;
    path?: string;
  }): Promise<{ recorded: boolean; replacedPath?: string }> {
    const path = entry.status === 'ready' ? (entry.path ?? null) : null;
    if (entry.status === 'ready' && !path) {
      throw new Error('A ready Studio HDR intermediate needs its path');
    }
    return this.db.transaction().execute(async (tx) => {
      const { rows: assets } = await sql<{ fingerprint: Buffer; ownerId: string }>`
        SELECT ${studioHdrSourceFingerprint} AS fingerprint, a."ownerId" FROM public.asset a
        WHERE a.id = ${entry.assetId}::uuid AND a."deletedAt" IS NULL FOR SHARE
      `.execute(tx);
      const asset = assets[0];
      if (!asset || asset.ownerId !== entry.ownerId || !asset.fingerprint.equals(entry.sourceFingerprint)) {
        return { recorded: false };
      }
      const previous = await sql<{ path: string | null }>`
        SELECT path FROM public.studio_hdr_intermediate WHERE "assetId" = ${entry.assetId}::uuid FOR UPDATE
      `.execute(tx);
      await sql`
        INSERT INTO public.studio_hdr_intermediate ("assetId", "ownerId", "sourceFingerprint", status, path)
        VALUES (${entry.assetId}::uuid, ${entry.ownerId}::uuid, ${entry.sourceFingerprint}, ${entry.status}, ${path})
        ON CONFLICT ("assetId") DO UPDATE SET "ownerId" = excluded."ownerId",
          "sourceFingerprint" = excluded."sourceFingerprint", status = excluded.status, path = excluded.path,
          "createdAt" = clock_timestamp(), "lastUsedAt" = clock_timestamp()
      `.execute(tx);
      const replacedPath = previous.rows[0]?.path;
      return { recorded: true, ...(replacedPath && replacedPath !== path && { replacedPath }) };
    });
  }

  async touchStudioHdrIntermediates(ids: string[]): Promise<void> {
    if (ids.length === 0) {
      return;
    }
    await sql`
      UPDATE public.studio_hdr_intermediate SET "lastUsedAt" = clock_timestamp()
      WHERE "assetId" = ANY(${ids}::uuid[]) AND "lastUsedAt" < clock_timestamp() - interval '1 day'
    `.execute(this.db);
  }

  async releaseStudioHdrIntermediates(): Promise<string[]> {
    return this.db.transaction().execute(async (tx) => {
      const released = await sql<{ path: string | null }>`
        DELETE FROM public.studio_hdr_intermediate i
        WHERE NOT EXISTS (
          SELECT 1 FROM public.asset a
          WHERE a.id = i."assetId" AND a."ownerId" = i."ownerId" AND a."deletedAt" IS NULL
            AND i."sourceFingerprint" = ${studioHdrSourceFingerprint}
            AND NOT EXISTS (
              SELECT 1 FROM public.asset_file f
              WHERE f."assetId" = a.id AND f.type = ${AssetFileType.EncodedVideo} AND f."isEdited"
            )
        )
        OR i."lastUsedAt" < clock_timestamp() - interval '30 days'
        RETURNING i.path`.execute(tx);

      return [...new Set(released.rows.map(({ path }) => path).filter((path): path is string => Boolean(path)))];
    });
  }

  // --------------------------------------------------------------------------
  // Media Job & Telemetry Projections
  // --------------------------------------------------------------------------

  @GenerateSql({ params: [DummyValue.UUID] })
  async getForVideo(id: string) {
    return this.db
      .selectFrom('asset')
      .select(['asset.originalPath', 'asset.ownerId'])
      .select((eb) => withFilePath(eb, AssetFileType.EncodedVideo).as('encodedVideoPath'))
      .select((eb) => withFilePath(eb, AssetFileType.EncodedVideo, true).as('editedVideoPath'))
      .where('asset.id', '=', id)
      .where('asset.type', '=', AssetType.Video)
      .executeTakeFirst();
  }

  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID] })
  async recordView(userId: string, assetId: string): Promise<void> {
    await this.db
      .insertInto('asset_view')
      .values({ userId, assetId, viewedOn: sql<string>`current_date` })
      .onConflict((oc) =>
        oc.columns(['userId', 'assetId', 'viewedOn']).doUpdateSet((eb) => ({
          viewCount: eb('asset_view.viewCount', '+', 1),
          lastViewedAt: sql`now()`,
        })),
      )
      .execute();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async getForOcr(id: string) {
    return this.db
      .selectFrom('asset')
      .where('asset.id', '=', id)
      .select(withEdits)
      .innerJoin('asset_exif', (join) => join.onRef('asset_exif.assetId', '=', 'asset.id'))
      .select(['asset_exif.exifImageWidth', 'asset_exif.exifImageHeight', 'asset_exif.orientation'])
      .executeTakeFirst();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async getForEdit(id: string) {
    return this.db
      .selectFrom('asset')
      .select([
        'asset.type',
        'asset.duration',
        'asset.livePhotoVideoId',
        'asset.originalPath',
        'asset.originalFileName',
      ])
      .where('asset.id', '=', id)
      .innerJoin('asset_exif', (join) => join.onRef('asset_exif.assetId', '=', 'asset.id'))
      .select([
        'asset_exif.exifImageWidth',
        'asset_exif.exifImageHeight',
        'asset_exif.orientation',
        'asset_exif.projectionType',
      ])
      .executeTakeFirst();
  }

  @GenerateSql({ params: [DummyValue.NUMBER] })
  getVideosAwaitingKindScan(limit: number) {
    return this.db
      .selectFrom('asset')
      .innerJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
      .innerJoin('asset_job_status', 'asset_job_status.assetId', 'asset.id')
      .select('asset.id')
      .where('asset.type', '=', AssetType.Video)
      .where('asset.deletedAt', 'is', null)
      .where('asset_exif.mediaKinds', 'is', null)
      .where('asset_exif.fps', '>=', 100)
      .where('asset_job_status.metadataExtractedAt', 'is not', null)
      .orderBy(sql`random()`)
      .limit(limit)
      .execute();
  }

  @GenerateSql({ params: [DummyValue.UUID, DummyValue.STRING] })
  getBurstFrames(ownerId: string, autoStackId: string) {
    return this.db
      .selectFrom('asset')
      .innerJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
      .leftJoin('stack', 'stack.id', 'asset.stackId')
      .select([
        'asset.id',
        'asset.stackId',
        'stack.primaryAssetId as stackPrimaryAssetId',
        'stack.isAutomatic as stackIsAutomatic',
        'stack.autoVersion as stackAutoVersion',
      ])
      .select(isLocked('asset').as('isLocked'))
      .where('asset.ownerId', '=', ownerId)
      .where('asset_exif.autoStackId', '=', autoStackId)
      .where('asset.type', '=', AssetType.Image)
      .where('asset.deletedAt', 'is', null)
      .orderBy('asset.fileCreatedAt')
      .orderBy('asset.id')
      .limit(500)
      .execute();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async getForMetadataExtractionTags(id: string) {
    return this.db
      .selectFrom('asset_exif')
      .select([
        'asset_exif.tags',
        'asset_exif.mediaKinds',
        'asset_exif.updateId',
        'asset_exif.timeZone',
        'asset_exif.latitude',
        'asset_exif.longitude',
        'asset_exif.city',
        'asset_exif.state',
        'asset_exif.country',
      ])
      .where('asset_exif.assetId', '=', id)
      .executeTakeFirst();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async getForFaces(id: string) {
    return this.db
      .selectFrom('asset')
      .innerJoin('asset_exif', (join) => join.onRef('asset_exif.assetId', '=', 'asset.id'))
      .select(['asset_exif.exifImageHeight', 'asset_exif.exifImageWidth', 'asset_exif.orientation'])
      .select(withEdits)
      .where('asset.id', '=', id)
      .executeTakeFirstOrThrow();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async getForUpdateTags(id: string) {
    return this.db
      .selectFrom('asset')
      .select((eb) =>
        jsonArrayFrom(
          eb
            .selectFrom('tag')
            .select('tag.value')
            .innerJoin('tag_asset', 'tag.id', 'tag_asset.tagId')
            .whereRef('asset.id', '=', 'tag_asset.assetId'),
        ).as('tags'),
      )
      .where('asset.id', '=', id)
      .executeTakeFirstOrThrow();
  }

  @Chunked()
  async updateTagsForAssets(ids: string[]): Promise<void> {
    return executeUpdateTagsForAssets(this.db, ids);
  }

  @GenerateSql({ params: [] })
  async getDescriptionStats(): Promise<DescriptionStats> {
    const result = await this.db
      .selectFrom('asset')
      .innerJoin('asset_job_status as job_status', 'job_status.assetId', 'asset.id')
      .where('asset.type', '=', sql.lit(AssetType.Image))
      .where('asset.deletedAt', 'is', null)
      .where('asset.visibility', 'in', [sql.lit(AssetVisibility.Archive), sql.lit(AssetVisibility.Timeline)])
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom('asset_file')
            .whereRef('asset_file.assetId', '=', 'asset.id')
            .where('asset_file.type', '=', sql.lit(AssetFileType.Preview)),
        ),
      )
      .select((eb) => eb.fn.countAll<number>().as('totalAssets'))
      .select((eb) =>
        eb.fn
          .count<number>('asset.id')
          .filterWhere(
            eb.exists(
              eb
                .selectFrom('asset_metadata')
                .select('asset_metadata.assetId')
                .whereRef('asset_metadata.assetId', '=', 'asset.id')
                .where('asset_metadata.key', '=', AssetMetadataKey.MlEnrichment)
                .where(sql<string>`asset_metadata.value -> 'description' ->> 'status'`, '=', 'success'),
            ),
          )
          .as('withDescription'),
      )
      .executeTakeFirstOrThrow();

    const totalAssets = Number(result.totalAssets);
    const withDescription = Number(result.withDescription);
    return {
      totalAssets,
      withDescription,
      withoutDescription: totalAssets - withDescription,
    };
  }
}
