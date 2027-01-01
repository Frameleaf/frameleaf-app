import { Injectable } from '@nestjs/common';
import { Kysely, NotNull, OrderByDirection, SelectQueryBuilder, Selectable, ShallowDehydrateObject, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import z from 'zod';
import type { LibraryViewScope } from 'src/enum.js';
import type { CommunityTables } from 'src/schema/tables/asset-community.table.js';
import type { HiddenContentQueryOptions } from 'src/utils/hidden-content.js';
import type { LockedVisibilityOptions } from 'src/utils/locked-visibility.js';
import type { SearchLine } from 'src/utils/search-relevance.js';
import { LANDMARK_WIDE_RADIUS_M } from 'src/constants.js';
import { columns } from 'src/database.js';
import { DummyValue, GenerateSql } from 'src/decorators.js';
import { MapAsset } from 'src/dtos/asset-response.dto.js';
import {
  SMART_SEARCH_COUNT_CAP,
  SearchFacetField,
  SearchFilter,
  SearchHistogramGranularity,
  SearchMatchKind,
  SearchOrder,
} from 'src/dtos/search.dto.js';
import {
  AssetStatus,
  AssetType,
  AssetVisibility,
  ImageEnrichmentFilter,
  LibraryScope,
  PetObservationState,
  SystemMetadataKey,
} from 'src/enum.js';
import { deferJobAdoption } from 'src/queue/context.js';
import { publicationDatabase } from 'src/queue/transaction.js';
import {
  LANDMARK_COVER_CANDIDATES,
  type LibraryCounting,
  type MatchedAssetsQuery,
  UNRELATED_DISTANCE_MIN_SAMPLE,
  UNRELATED_DISTANCE_SAMPLE,
  bestLandmarkCover,
  buildSmartSearchDistanceExpr,
  buildSmartSearchLinePredicate,
  configureHnswSession,
  executeFacetsQuery,
  executeHistogramQuery,
  executeTagStatisticsQuery,
  mostSpecificLandmark,
} from 'src/repositories/internal/search-queries.js';
import { DB } from 'src/schema/index.js';
import { AssetExifTable } from 'src/schema/tables/asset-exif.table.js';
import { type ClipEmbedding, clipEmbeddingForStorage } from 'src/utils/clip-embedding.js';
import {
  anyUuid,
  containsText,
  hasReadText,
  hiddenContentOrOthersRules,
  insideUserPlace,
  overWholeLibrary,
  searchAssetBuilder,
  searchAssetBuilderLegacy,
  searchMetadataV3Examples,
  searchRandomV3Examples,
  searchSmartV3Examples,
  searchStatisticsV3Examples,
  validLandmarkMatch,
  withExifInner,
  withHiddenContentFilter,
  withSearchOrder,
} from 'src/utils/database.js';
import { displayFolderSql, namedFolderSql } from 'src/utils/library-path.js';
import { libraryScopePredicate } from 'src/utils/library-scope.js';
import { isLocked, isNotLocked, isTimelineVisible } from 'src/utils/locked.js';
import { type PaginationOptions, paginationHelper } from 'src/utils/pagination.js';
import {
  CAMERA_NAME_COLUMNS,
  type CameraNames,
  type EverywherePosition,
  MATCH_KIND_BIT,
  PLACE_NAME_COLUMNS,
  type PlaceNames,
  matchKindBits,
} from 'src/utils/search-everywhere.js';
import { type SmartSearchScale, measureScale, parseVector } from 'src/utils/smart-search-copy.js';
import { WILDLIFE_KEY, type WildlifeRecord } from 'src/utils/wildlife.js';

// ============================================================================
// Search Option & Result Types
// ============================================================================

export interface SearchAssetIdOptions {
  checksum?: Buffer;
  id?: string;
}

export interface SearchUserIdOptions {
  libraryId?: string | null;
  userIds?: string[];
  /** FL-137: server-derived flag for shared-link visitors, who never see trashed items. */
  sharedLink?: boolean;
}

export type SearchIdOptions = SearchAssetIdOptions & SearchUserIdOptions;

export interface SearchStatusOptions extends HiddenContentQueryOptions {
  isEncoded?: boolean;
  isFavorite?: boolean;
  isMotion?: boolean;
  isOffline?: boolean;
  isNotInAlbum?: boolean;
  type?: AssetType;
  status?: AssetStatus;
  withArchived?: boolean;
  withDeleted?: boolean;
  visibility?: AssetVisibility;
}

export interface SearchOneToOneRelationOptions {
  withExif?: boolean;
  withStacked?: boolean;
}

export interface SearchRelationOptions extends SearchOneToOneRelationOptions {
  withFaces?: boolean;
  withPeople?: boolean;
  viewingUserId?: string;
}

export interface SearchDateOptions {
  createdBefore?: Date;
  createdAfter?: Date;
  takenBefore?: Date;
  takenAfter?: Date;
  trashedBefore?: Date;
  trashedAfter?: Date;
  updatedBefore?: Date;
  updatedAfter?: Date;
}

export interface SearchPathOptions {
  encodedVideoPath?: string;
  originalFileName?: string;
  originalPath?: string;
  previewPath?: string;
  thumbnailPath?: string;
}

export interface SearchExifOptions {
  city?: string | null;
  country?: string | null;
  lensModel?: string | null;
  make?: string | null;
  model?: string | null;
  state?: string | null;
  description?: string | null;
  rating?: number | null;
}

export interface SearchEmbeddingOptions {
  embedding: string;
  userIds: string[];
  query?: string;
}

export interface SearchOcrOptions {
  ocr?: string;
}

export interface SearchImageEnrichmentOptions {
  imageEnrichment?: ImageEnrichmentFilter;
}

export interface SearchPeopleOptions {
  personIds?: string[];
}

export interface SearchPetOptions {
  petIds?: string[];
}

export interface SearchTagOptions {
  tagIds?: string[] | null;
}

export interface SearchAlbumOptions {
  albumIds?: string[];
  withSpaceContent?: boolean;
}

export interface SearchOrderOptions {
  orderDirection?: 'asc' | 'desc';
}

export interface SearchPaginationOptions {
  page: number;
  size: number;
}

type BaseAssetSearchOptions = SearchDateOptions &
  SearchIdOptions &
  SearchExifOptions &
  SearchOrderOptions &
  SearchPathOptions &
  SearchStatusOptions &
  SearchUserIdOptions &
  SearchPeopleOptions &
  SearchPetOptions &
  SearchTagOptions &
  SearchAlbumOptions &
  SearchOcrOptions &
  SearchImageEnrichmentOptions;

export interface SearchLockedOwnerOptions {
  lockedOwnerId?: string;
  hideLockedMotion?: boolean;
  sharedSpaceLockedAlbumIds?: string[];
}

export type AssetSearchOptions = Omit<BaseAssetSearchOptions, 'visibility'> &
  SearchRelationOptions &
  SearchLockedOwnerOptions & { visibility?: AssetVisibility | 'not-locked'; libraryScope?: LibraryViewScope };

export type AssetSearchBuilderOptions = Omit<AssetSearchOptions, 'orderDirection'>;

export interface AssetSearchBuilderV3Options extends HiddenContentQueryOptions, SearchImageEnrichmentOptions {
  filter?: SearchFilter;
  libraryScope?: LibraryViewScope;
  userIds?: string[];
  viewingUserId?: string;
  withExif?: boolean;
  withFaces?: boolean;
  withPeople?: boolean;
  withStacked?: boolean;
  order?: SearchOrder;
}

export type AssetSearchScope = {
  userIds: string[];
  lockedOwnerId: string;
  viewingUserId?: string;
  lockedMotion?: LockedVisibilityOptions;
  sharedLink?: boolean;
  /** FL-2038: enforce `asset.ownerId IN userIds` unconditionally, even on album-confined queries. */
  ownerOnly?: boolean;
};

export type SmartSearchOptions = SearchDateOptions &
  SearchEmbeddingOptions &
  SearchExifOptions &
  SearchOneToOneRelationOptions &
  Omit<SearchStatusOptions, 'visibility'> &
  SearchUserIdOptions &
  SearchPeopleOptions &
  SearchPetOptions &
  SearchTagOptions &
  SearchOcrOptions &
  SearchImageEnrichmentOptions &
  SearchLockedOwnerOptions & { visibility?: AssetVisibility | 'not-locked'; viewingUserId?: string };

export type SmartRankOptions = {
  embedding: string;
  textEmbedding?: string;
  query?: string;
  queryAssetId?: string;
  line?: SearchLine;
};
export type OcrSearchOptions = SearchDateOptions & SearchOcrOptions;
export type LargeAssetSearchOptions = AssetSearchOptions & { minFileSize?: number };
type SearchSuggestionPrivacyOptions = HiddenContentQueryOptions;

export interface FaceEmbeddingSearch extends Omit<SearchEmbeddingOptions, 'userIds'> {
  clusterGroupId: string;
  hasPerson?: boolean;
  numResults: number;
  maxDistance: number;
  minBirthDate?: Date | null;
}

export interface FaceSearchResult {
  distance: number;
  id: string;
  personGroupId: string | null;
}

export interface AssetDuplicateResult {
  assetId: string;
  duplicateId: string | null;
  distance: number;
}

export interface GetStatesOptions {
  country?: string;
}

export interface GetCitiesOptions extends GetStatesOptions {
  state?: string;
}

export interface GetCommunitiesOptions extends GetCitiesOptions {
  city?: string;
}

export interface GetCameraModelsOptions {
  make?: string;
  lensModel?: string;
}

export interface GetCameraMakesOptions {
  model?: string;
  lensModel?: string;
}

export interface GetCameraLensModelsOptions {
  make?: string;
  model?: string;
}

export interface SearchFacetOptions {
  viewerId: string;
  facets: SearchFacetField[];
  limit: number;
  suppressedPersonIds: string[];
  suppressedTagIds: string[];
  suppressedPetIds: string[];
  suppressedAlbumIds?: string[];
  lockedAlbums?: boolean;
  covers?: boolean;
  library?: LibraryCounting;
}

export type SearchFacetRow = {
  field: SearchFacetField;
  value: string;
  label: string | null;
  count: number;
  coverAssetId: string | null;
};

export type SearchFacetResult = { total: number; rows: SearchFacetRow[] };

export type TagStatisticsRow = {
  tagId: string;
  count: number;
  total: number;
  coverAssetIds: string[];
  startDate: Date;
  endDate: Date;
};

export type SearchHistogramRow = { date: string; count: number };

// ============================================================================
// SQL Snapshot Fixtures
// ============================================================================

const facetExample: SearchFacetOptions = {
  viewerId: DummyValue.UUID,
  facets: Object.values(SearchFacetField),
  limit: 10,
  suppressedPersonIds: [DummyValue.UUID_1],
  suppressedTagIds: [DummyValue.UUID_1],
  suppressedPetIds: [DummyValue.UUID_1],
  covers: true,
};
const legacySearchExample = { takenAfter: DummyValue.DATE, userIds: [DummyValue.UUID], lockedOwnerId: DummyValue.UUID };
const v3ScopeExample: AssetSearchScope = { userIds: [DummyValue.UUID], lockedOwnerId: DummyValue.UUID };
const smartRankExample: SmartRankOptions = {
  embedding: DummyValue.VECTOR,
  query: DummyValue.STRING,
  line: { unrelated: 1, atLeast: 0.95, bestUnder: 0.96 },
};

/** What each kind found for a search everywhere, looked up before the photos are. */
export type EverywhereHits = {
  words: string;
  /** Where Frameleaf keeps its own files: that part of a path is no folder anyone named. */
  mediaLocation: string;
  shows: { id: string; distance: number }[];
  /** How far the close matches for what a photo shows reach; null when they are all as good. */
  closeUpTo: number | null;
  spoken: string[];
  personIds: string[];
  petIds: string[];
  places: { names: PlaceNames[]; landmarkIds: string[]; userPlaceIds: string[] };
  cameras: CameraNames[];
};
type EverywhereRow = EverywherePosition & { kinds: number };
export type EverywherePage = {
  total: number;
  counts: Record<SearchMatchKind, number>;
  rows: EverywhereRow[];
  hasNextPage: boolean;
};
export type MatchEvidence = PlaceNames &
  CameraNames & {
    id: string;
    description: string | null;
    /** The folder the words were found in; null when the file name has them. */
    folder: string | null;
    personIds: string[];
    petIds: string[];
    landmarkId: string | null;
    userPlaceId: string | null;
    texts: string[];
  };

/** Where a place, camera or credit is kept: the community in a table of its own, the others in `asset_exif`. */
const nameRef = (column: string) =>
  sql.ref<string | null>(column === 'community' ? 'asset_community.name' : `asset_exif.${column}`);

/** How many of the nearest photos a first page of smart search ranks. */
const SMART_SEARCH_LEAD_CANDIDATES = 300;

/** The farthest candidate, when there is one more than the cap. */
const beyondCap = sql`(
  select id from candidate order by "visualDistance", id offset ${sql.lit(SMART_SEARCH_COUNT_CAP)} limit 1
)`;

const VALID_RESULT_LIMIT = z.int().min(1).max(1000);

// ============================================================================
// Search Repository
// ============================================================================

@Injectable()
export class SearchRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {
    this.db = publicationDatabase(this.db);
  }

  // --------------------------------------------------------------------------
  // Legacy Metadata, Random, Large & Smart Search
  // --------------------------------------------------------------------------

  @GenerateSql({
    params: [
      { page: 1, size: 100 },
      {
        takenAfter: DummyValue.DATE,
        lensModel: DummyValue.STRING,
        withStacked: true,
        isFavorite: true,
        userIds: [DummyValue.UUID],
      },
    ],
  })
  async searchMetadata(pagination: SearchPaginationOptions, options: AssetSearchOptions) {
    const orderDirection = (options.orderDirection?.toLowerCase() || 'desc') as OrderByDirection;
    const items = await searchAssetBuilderLegacy(this.db, options)
      .select(columns.searchAsset)
      .select(isLocked('asset').as('isLocked'))
      .orderBy('asset.fileCreatedAt', orderDirection)
      .orderBy('asset.id', orderDirection)
      .limit(pagination.size + 1)
      .offset((pagination.page - 1) * pagination.size)
      .execute();

    return paginationHelper(items, pagination.size);
  }

  @GenerateSql({
    params: [
      {
        takenAfter: DummyValue.DATE,
        lensModel: DummyValue.STRING,
        isFavorite: true,
        userIds: [DummyValue.UUID],
      },
    ],
  })
  searchStatistics(options: AssetSearchOptions) {
    return searchAssetBuilderLegacy(this.db, options)
      .select((qb) => qb.fn.countAll<number>().as('total'))
      .executeTakeFirstOrThrow();
  }

  @GenerateSql({
    params: [
      100,
      {
        takenAfter: DummyValue.DATE,
        lensModel: DummyValue.STRING,
        withStacked: true,
        isFavorite: true,
        userIds: [DummyValue.UUID],
      },
    ],
  })
  async searchRandom(size: number, options: AssetSearchOptions) {
    return searchAssetBuilderLegacy(this.db, options)
      .select(columns.searchAsset)
      .select(isLocked('asset').as('isLocked'))
      .orderBy(sql`random()`)
      .limit(size)
      .execute();
  }

  @GenerateSql({
    params: [
      100,
      {
        takenAfter: DummyValue.DATE,
        lensModel: DummyValue.STRING,
        withStacked: true,
        isFavorite: true,
        userIds: [DummyValue.UUID],
      },
    ],
  })
  searchLargeAssets(size: number, options: LargeAssetSearchOptions) {
    const orderDirection = (options.orderDirection?.toLowerCase() || 'desc') as OrderByDirection;
    return searchAssetBuilderLegacy(this.db, options)
      .select(columns.searchAsset)
      .select(isLocked('asset').as('isLocked'))
      .$call(withExifInner)
      .where('asset_exif.fileSizeInByte', '>', options.minFileSize || 0)
      .orderBy('asset_exif.fileSizeInByte', orderDirection)
      .limit(size)
      .execute();
  }

  @GenerateSql({
    params: [
      { page: 1, size: 200 },
      {
        takenAfter: DummyValue.DATE,
        embedding: DummyValue.VECTOR,
        lensModel: DummyValue.STRING,
        withStacked: true,
        isFavorite: true,
        userIds: [DummyValue.UUID],
      },
    ],
  })
  searchSmart(pagination: SearchPaginationOptions, options: SmartSearchOptions & SmartRankOptions) {
    if (!VALID_RESULT_LIMIT.safeParse(pagination.size).success) {
      throw new Error(`Invalid value for 'size': ${pagination.size}`);
    }

    return this.db
      .transaction()
      .execute((trx) =>
        this.rankSmartSearch(
          trx,
          searchAssetBuilderLegacy(trx, options).selectAll('asset').select(isLocked('asset').as('isLocked')),
          options,
          { take: pagination.size, skip: (pagination.page - 1) * pagination.size },
        ),
      );
  }

  /**
   * Ranking a photo costs reads all over the vector index, so a first page ranks only the nearest
   * `SMART_SEARCH_LEAD_CANDIDATES`. When those do not fill it, the full set is ranked, so a search with few
   * matches still finds photos by their words. Later pages rank the full set less what the first page showed,
   * whose size is `lead` (this page's own when it is not given).
   */
  private async rankSmartSearch<O extends object>(
    trx: Kysely<DB>,
    matched: SelectQueryBuilder<DB, any, O>,
    options: SmartRankOptions,
    { take, skip, lead: firstPage = take }: { take: number; skip: number; lead?: number },
  ) {
    await configureHnswSession(trx);
    const rank = async (candidates: number, page: { take: number; skip: number }, shown: string[] = []) => {
      const items = await this.smartMatches(trx, matched, options, candidates)
        .selectAll('ranked')
        .$if(shown.length > 0, (qb) => qb.where(sql<boolean>`not (ranked.id = ${anyUuid(shown)})`))
        .orderBy(sql.ref('ranked.searchDistance'))
        .orderBy(sql.ref('ranked.id'), 'asc')
        .limit(page.take + 1)
        .offset(page.skip)
        .execute();
      return paginationHelper(
        items as unknown as Array<O & { id: string; visualDistance: number; searchDistance: number }>,
        page.take,
      );
    };

    const leadSize = skip === 0 ? take : Math.min(firstPage, skip);
    if (leadSize < SMART_SEARCH_LEAD_CANDIDATES) {
      const lead = await rank(SMART_SEARCH_LEAD_CANDIDATES, { take: leadSize, skip: 0 });
      if (lead.hasNextPage) {
        return skip === 0
          ? lead
          : rank(
              SMART_SEARCH_COUNT_CAP,
              { take, skip: skip - leadSize },
              lead.items.map(({ id }) => id),
            );
      }
    }
    return rank(SMART_SEARCH_COUNT_CAP, { take, skip });
  }

  /** Needs `configureHnswSession` in the same transaction. */
  private smartMatches<O extends object>(
    trx: Kysely<DB>,
    matched: SelectQueryBuilder<DB, any, O>,
    options: SmartRankOptions,
    candidates: number,
  ) {
    const visualDistance = sql<number>`(smart_search.embedding <=> ${options.embedding})`;
    const { line, queryAssetId } = options;

    return trx
      .with(
        (cte) => cte('candidate').materialized(),
        () =>
          matched
            .select(visualDistance.as('visualDistance'))
            .innerJoin('smart_search', 'asset.id', 'smart_search.assetId')
            .orderBy(visualDistance)
            .limit(candidates),
      )
      .with(
        (cte) => cte('ranked').materialized(),
        (qb) =>
          qb
            .selectFrom('candidate')
            .selectAll('candidate')
            .select(buildSmartSearchDistanceExpr(options).as('searchDistance')),
      )
      .selectFrom('ranked')
      .$if(Boolean(line), (qb) => qb.where(buildSmartSearchLinePredicate(line!, queryAssetId, Boolean(options.query))));
  }

  // --------------------------------------------------------------------------
  // Embedding Calibration, Storage & Wildlife Queries
  // --------------------------------------------------------------------------

  @GenerateSql({ params: [DummyValue.VECTOR, [DummyValue.UUID]] })
  async getUnrelatedSearchDistance(
    embedding: string,
    userIds: string[],
    libraryScope: LibraryViewScope = LibraryScope.Personal,
    hidden: HiddenContentQueryOptions = {},
  ): Promise<number | null> {
    if (userIds.length === 0) {
      return null;
    }
    const hiddenPhoto = hiddenContentOrOthersRules(hidden);
    const shown = hiddenPhoto ? sql`and not ${hiddenPhoto}` : sql``;
    const { rows } = await sql<{ unrelated: number | null; count: string }>`
      -- Materialized, so only the sampled photos' embeddings are read. Split by libraryId nullability so
      -- each branch uses its partial (ownerId, [libraryId,] checksum) index instead of sorting the library.
      with sample as materialized (
        select candidates.id
        from (
          (
            select sampled.id, sampled.checksum
            from unnest(${userIds}::uuid[]) as owners(id)
            cross join lateral (
              select asset.id, asset.checksum
              from asset
              where asset."ownerId" = owners.id
                and asset."libraryId" is null
                and asset."deletedAt" is null
                and ${isTimelineVisible('asset')}
                and ${libraryScopePredicate(libraryScope)}
                ${shown}
              order by asset.checksum
              limit ${sql.lit(UNRELATED_DISTANCE_SAMPLE)}
            ) sampled
          )
          union all
          (
            select sampled.id, sampled.checksum
            from unnest(${userIds}::uuid[]) as owners(id)
            inner join library on library."ownerId" = owners.id
            cross join lateral (
              select asset.id, asset.checksum
              from asset
              where asset."ownerId" = owners.id
                and asset."libraryId" = library.id
                and asset."libraryId" is not null
                and asset."deletedAt" is null
                and ${isTimelineVisible('asset')}
                and ${libraryScopePredicate(libraryScope)}
                ${shown}
              order by asset.checksum
              limit ${sql.lit(UNRELATED_DISTANCE_SAMPLE)}
            ) sampled
          )
        ) candidates
        order by candidates.checksum
        limit ${sql.lit(UNRELATED_DISTANCE_SAMPLE)}
      )
      select
        percentile_cont(0.9) within group (order by smart_search.embedding <=> ${embedding}) as unrelated,
        count(*) as count
      from sample
      inner join smart_search on smart_search."assetId" = sample.id
    `.execute(this.db);

    const row = rows[0];
    return !row || row.unrelated === null || Number(row.count) < UNRELATED_DISTANCE_MIN_SAMPLE
      ? null
      : Number(row.unrelated);
  }

  @GenerateSql({ params: [DummyValue.VECTOR, [DummyValue.UUID]] })
  getNearestSearchDistance(
    embedding: string,
    userIds: string[],
    libraryScope: LibraryViewScope = LibraryScope.Personal,
    hidden: HiddenContentQueryOptions = {},
  ): Promise<number | null> {
    return this.db.transaction().execute(async (trx) => {
      await configureHnswSession(trx);
      const distance = sql<number>`(smart_search.embedding <=> ${embedding})`;
      const { nearest } = await trx
        .with(
          (cte) => cte('nearest').materialized(),
          (qb) =>
            qb
              .selectFrom('asset')
              .innerJoin('smart_search', 'smart_search.assetId', 'asset.id')
              .select(distance.as('distance'))
              .where('asset.ownerId', '=', anyUuid(userIds))
              .where('asset.deletedAt', 'is', null)
              .where(isTimelineVisible('asset'))
              .where(libraryScopePredicate(libraryScope))
              .$call((qb) => withHiddenContentFilter(qb, hidden))
              .orderBy(distance)
              .limit(10),
        )
        .selectFrom('nearest')
        .select(sql<number | null>`min(distance)`.as('nearest'))
        .executeTakeFirstOrThrow();
      return nearest === null ? null : Number(nearest);
    });
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async getEmbedding(assetId: string) {
    return this.db.selectFrom('smart_search').selectAll().where('assetId', '=', assetId).executeTakeFirst();
  }

  getEmbeddingPage(afterAssetId: string | null, limit: number) {
    return this.db
      .selectFrom('smart_search')
      .innerJoin('asset', 'asset.id', 'smart_search.assetId')
      .select(['smart_search.assetId', 'smart_search.embedding'])
      .where('asset.deletedAt', 'is', null)
      .$if(Boolean(afterAssetId), (qb) => qb.where('smart_search.assetId', '>', afterAssetId!))
      .orderBy('smart_search.assetId')
      .limit(limit)
      .execute();
  }

  /**
   * Measures and keeps the scale of the copy phones have, under the lock the index is cleared with: clearing drops it, so
   * it never outlives the vectors it was measured on. Null when nothing is indexed.
   */
  measureCopyScale(index: string, limit: number): Promise<SmartSearchScale | null> {
    return this.db.transaction().execute(async (tx) => {
      await sql`SELECT pg_advisory_xact_lock(912741, 1)`.execute(tx);
      const rows = await tx.selectFrom('smart_search').select('embedding').orderBy('assetId').limit(limit).execute();
      if (rows.length === 0) {
        return null;
      }
      const scale = measureScale(rows.map(({ embedding }) => parseVector(embedding)));
      const value = { index, sampled: rows.length, scale };
      await tx
        .insertInto('system_metadata')
        .values({ key: SystemMetadataKey.SmartSearchScale, value })
        .onConflict((conflict) => conflict.column('key').doUpdateSet({ value }))
        .execute();
      return value;
    });
  }

  @GenerateSql({ params: [1000] })
  async countEmbeddingsUpTo(limit: number): Promise<number> {
    const { count } = await this.db
      .selectFrom((qb) => qb.selectFrom('smart_search').select('assetId').limit(limit).as('found'))
      .select((eb) => eb.fn.countAll<string>().as('count'))
      .executeTakeFirstOrThrow();
    return Number(count);
  }

  async countEmbeddings(): Promise<number> {
    const row = await this.db
      .selectFrom('smart_search')
      .innerJoin('asset', 'asset.id', 'smart_search.assetId')
      .select((eb) => eb.fn.countAll<number>().as('count'))
      .where('asset.deletedAt', 'is', null)
      .executeTakeFirst();
    return Number(row?.count ?? 0);
  }

  private ownWildlife(ownerId: string, hidden: HiddenContentQueryOptions, groups?: string[]) {
    return this.db
      .selectFrom('asset_metadata')
      .innerJoin('asset', 'asset.id', 'asset_metadata.assetId')
      .where('asset_metadata.key', '=', WILDLIFE_KEY)
      .where(sql<boolean>`asset_metadata.value->>'name' is not null`)
      .$if(Boolean(groups), (qb) =>
        qb.where(
          sql<boolean>`(asset_metadata.value->>'source' = 'user' or asset_metadata.value->>'group' = any(${groups}::text[]))`,
        ),
      )
      .where('asset.ownerId', '=', ownerId)
      .where('asset.deletedAt', 'is', null)
      .where('asset.visibility', 'in', [AssetVisibility.Timeline, AssetVisibility.Archive])
      .where(libraryScopePredicate(LibraryScope.Personal))
      .where(isNotLocked('asset'))
      .$call((qb) => withHiddenContentFilter(qb, hidden));
  }

  async getWildlifeCounts(
    ownerId: string,
    hidden: HiddenContentQueryOptions,
    groups?: string[],
  ): Promise<{ name: string; group: string; count: number }[]> {
    const rows = await this.ownWildlife(ownerId, hidden, groups)
      .select([
        sql<string>`asset_metadata.value->>'name'`.as('name'),
        sql<string>`asset_metadata.value->>'group'`.as('group'),
        (eb) => eb.fn.countAll<number>().as('count'),
      ])
      .groupBy([sql`asset_metadata.value->>'name'`, sql`asset_metadata.value->>'group'`])
      .orderBy('count', 'desc')
      .orderBy('name')
      .execute();
    return rows.map((row) => ({ ...row, count: Number(row.count) }));
  }

  async getWildlifeAssets(
    ownerId: string,
    hidden: HiddenContentQueryOptions,
    options: { name?: string; group?: string; groups?: string[]; offset: number; limit: number },
  ): Promise<{ total: number; assetIds: string[] }> {
    const query = this.ownWildlife(ownerId, hidden, options.groups)
      .$if(Boolean(options.name), (qb) =>
        qb.where(sql<boolean>`lower(asset_metadata.value->>'name') = lower(${options.name})`),
      )
      .$if(Boolean(options.group), (qb) => qb.where(sql<boolean>`asset_metadata.value->>'group' = ${options.group}`));

    const [total, rows] = await Promise.all([
      query.select((eb) => eb.fn.countAll<number>().as('count')).executeTakeFirst(),
      query
        .select('asset.id')
        .orderBy('asset.fileCreatedAt', 'desc')
        .orderBy('asset.id')
        .offset(options.offset)
        .limit(options.limit)
        .execute(),
    ]);
    return { total: Number(total?.count ?? 0), assetIds: rows.map(({ id }) => id) };
  }

  async getWildlifeRecords(assetIds: string[]): Promise<Map<string, WildlifeRecord>> {
    if (assetIds.length === 0) {
      return new Map();
    }
    const rows = await this.db
      .selectFrom('asset_metadata')
      .select(['assetId', 'value'])
      .where('key', '=', WILDLIFE_KEY)
      .where('assetId', 'in', assetIds)
      .execute();
    return new Map(rows.map((row) => [row.assetId, row.value as WildlifeRecord]));
  }

  async setAutoWildlife(assetId: string, record: WildlifeRecord | null): Promise<void> {
    if (!record) {
      await this.db
        .deleteFrom('asset_metadata')
        .where('assetId', '=', assetId)
        .where('key', '=', WILDLIFE_KEY)
        .where(sql<boolean>`value->>'source' = 'auto'`)
        .execute();
      return;
    }
    await sql`insert into asset_metadata ("assetId", key, value)
      values (${assetId}, ${WILDLIFE_KEY}, ${JSON.stringify(record)}::text::jsonb)
      on conflict ("assetId", key) do update set value = excluded.value
      where asset_metadata.value->>'source' = 'auto'`.execute(this.db);
  }

  // --------------------------------------------------------------------------
  // Faces, Places, Pets, Landmarks & Embeddings Mutations
  // --------------------------------------------------------------------------

  @GenerateSql({
    params: [
      {
        clusterGroupId: DummyValue.UUID,
        embedding: DummyValue.VECTOR,
        numResults: 10,
        maxDistance: 0.6,
      } satisfies FaceEmbeddingSearch,
    ],
  })
  searchFaces({ clusterGroupId, embedding, numResults, maxDistance, hasPerson, minBirthDate }: FaceEmbeddingSearch) {
    if (!VALID_RESULT_LIMIT.safeParse(numResults).success) {
      throw new Error(`Invalid value for 'numResults': ${numResults}`);
    }

    return this.db.transaction().execute(async (trx) => {
      await configureHnswSession(trx);
      return trx
        .with(
          (cte) => cte('cte').materialized(),
          (qb) =>
            qb
              .selectFrom('asset_face')
              .innerJoin('asset', 'asset.id', 'asset_face.assetId')
              .innerJoin('face_search', 'face_search.faceId', 'asset_face.id')
              .select([
                'asset_face.id',
                'asset_face.personGroupId',
                sql<number>`face_search.embedding <=> ${embedding}`.as('distance'),
              ])
              .where('asset.ownerId', 'in', (eb) =>
                eb.selectFrom('user').select('user.id').where('user.clusterGroupId', '=', clusterGroupId),
              )
              .where('asset.deletedAt', 'is', null)
              .where(libraryScopePredicate(LibraryScope.Personal))
              .$if(Boolean(hasPerson), (qb) => qb.where('asset_face.personGroupId', 'is not', null))
              .$if(Boolean(minBirthDate), (qb) =>
                qb.where((eb) =>
                  eb.not(
                    eb.exists(
                      eb
                        .selectFrom('person')
                        .select('person.personGroupId')
                        .whereRef('person.personGroupId', '=', 'asset_face.personGroupId')
                        .where('person.birthDate', '>', minBirthDate!),
                    ),
                  ),
                ),
              )
              .orderBy('distance')
              .limit(numResults),
        )
        .selectFrom('cte')
        .selectAll()
        .where('cte.distance', '<=', maxDistance)
        .orderBy(sql`cte.distance + 0`)
        .execute();
    });
  }

  async findGalleryFaces(ownerId: string, assetIds: string[], embedding: string, maxDistance: number) {
    if (assetIds.length === 0) {
      return [];
    }
    const rows = await this.db
      .selectFrom('asset_face')
      .innerJoin('asset', 'asset.id', 'asset_face.assetId')
      .innerJoin('face_search', 'face_search.faceId', 'asset_face.id')
      .select('asset_face.assetId')
      .select(sql<number>`min(face_search.embedding <=> ${embedding}::vector)`.as('distance'))
      .where('asset.ownerId', '=', ownerId)
      .where('asset.deletedAt', 'is', null)
      .where('asset_face.assetId', 'in', assetIds)
      .where('asset_face.deletedAt', 'is', null)
      .where('asset_face.isVisible', 'is', true)
      .groupBy('asset_face.assetId')
      .having(sql<boolean>`min(face_search.embedding <=> ${embedding}::vector) <= ${maxDistance}`)
      .orderBy('distance')
      .orderBy('asset_face.assetId')
      .execute();
    return rows.map(({ assetId }) => assetId);
  }

  @GenerateSql({ params: [DummyValue.STRING] })
  searchPlaces(placeName: string) {
    return this.db
      .selectFrom('geodata_places')
      .selectAll()
      .where(
        () =>
          sql`
            f_unaccent(name) %>> f_unaccent(${placeName}) or
            f_unaccent("admin2Name") %>> f_unaccent(${placeName}) or
            f_unaccent("admin1Name") %>> f_unaccent(${placeName}) or
            f_unaccent("alternateNames") %>> f_unaccent(${placeName})
          `,
      )
      .orderBy(
        sql`
          coalesce(f_unaccent(name) <->>> f_unaccent(${placeName}), 0.1) +
          coalesce(f_unaccent("admin2Name") <->>> f_unaccent(${placeName}), 0.1) +
          coalesce(f_unaccent("admin1Name") <->>> f_unaccent(${placeName}), 0.1) +
          coalesce(f_unaccent("alternateNames") <->>> f_unaccent(${placeName}), 0.1)
        `,
      )
      .limit(20)
      .execute();
  }

  /** The communities of that name, each with the city it is in. */
  @GenerateSql({ params: [DummyValue.STRING, DummyValue.NUMBER] })
  searchCommunities(name: string, limit: number) {
    return this.db
      .withTables<CommunityTables>()
      .selectFrom('geodata_community')
      .leftJoin('geodata_places', 'geodata_places.id', 'geodata_community.cityId')
      .select([
        'geodata_community.name',
        'geodata_community.latitude',
        'geodata_community.longitude',
        'geodata_community.admin1Name',
        'geodata_places.name as city',
      ])
      .where(
        sql<boolean>`(f_unaccent(geodata_community.name) %>> f_unaccent(${name})
          or f_unaccent(geodata_community."alternateNames") %>> f_unaccent(${name}))`,
      )
      .orderBy(
        sql`least(f_unaccent(geodata_community.name) <->>> f_unaccent(${name}),
          f_unaccent(geodata_community."alternateNames") <->>> f_unaccent(${name}))`,
      )
      .orderBy('geodata_community.id')
      .limit(limit)
      .execute();
  }

  searchPlacesByLocalName(lang: string, spellings: string[]) {
    const matches = spellings.map((spelling) => sql`f_unaccent(name_row.name) %>> f_unaccent(${spelling})`);
    const distances = spellings.map((spelling) => sql`f_unaccent(name_row.name) <->>> f_unaccent(${spelling})`);
    return this.db
      .selectFrom('geodata_place_name as name_row')
      .innerJoin('geodata_places', 'geodata_places.id', 'name_row.geonameId')
      .selectAll('geodata_places')
      .where('name_row.lang', '=', lang)
      .where(sql<boolean>`(${sql.join(matches, sql` or `)})`)
      .orderBy(sql`least(${sql.join(distances)})`)
      .limit(20)
      .execute();
  }

  searchPetsByName(ownerId: string, petName: string, options: HiddenContentQueryOptions = {}) {
    return this.db
      .with('similarity_threshold', (db) =>
        db.selectNoFrom(sql`set_config('pg_trgm.word_similarity_threshold', '0.5', true)`.as('thresh')),
      )
      .selectFrom(['similarity_threshold', 'pet'])
      .select(['pet.id', 'pet.name'])
      .where('pet.ownerId', '=', ownerId)
      .where('pet.isHidden', '=', false)
      .where(() => sql<boolean>`f_unaccent("pet"."name") %> f_unaccent(${petName})`)
      .where((eb) =>
        eb.exists((eb) =>
          eb
            .selectFrom('pet_observation')
            .innerJoin('asset', (join) =>
              join
                .onRef('asset.id', '=', 'pet_observation.assetId')
                .on(isTimelineVisible('asset', options.revealLockedOwnerId))
                .on('asset.deletedAt', 'is', null),
            )
            .where(libraryScopePredicate(LibraryScope.Personal))
            .whereRef('pet_observation.petId', '=', 'pet.id')
            .where('pet_observation.state', '=', PetObservationState.Confirmed)
            .$call((qb) => withHiddenContentFilter(qb, options)),
        ),
      )
      .orderBy(sql`f_unaccent("pet"."name") <->>> f_unaccent(${petName})`)
      .limit(100)
      .execute();
  }

  @GenerateSql({ params: [[DummyValue.UUID]] })
  getAssetsByCity(userIds: string[], options: SearchSuggestionPrivacyOptions = {}) {
    return this.db
      .withRecursive('cte', (qb) => {
        const buildCityStep = (inner: typeof qb) =>
          inner
            .selectFrom('asset_exif')
            .select(['city', 'assetId'])
            .innerJoin('asset', 'asset.id', 'asset_exif.assetId')
            .where('asset_exif.city', 'is not', null)
            .where('asset.ownerId', '=', anyUuid(userIds))
            .where(isTimelineVisible('asset', options.revealLockedOwnerId))
            .where(libraryScopePredicate(LibraryScope.Personal))
            .where('asset.type', '=', AssetType.Image)
            .where('asset.deletedAt', 'is', null)
            .$call((q) => withHiddenContentFilter(q, options));

        const base = buildCityStep(qb).orderBy('city').limit(1);
        const recursive = qb
          .selectFrom('cte')
          .select(['l.city', 'l.assetId'])
          .innerJoinLateral(
            (inner) =>
              inner
                .selectFrom('asset_exif')
                .select(['city', 'assetId'])
                .innerJoin('asset', 'asset.id', 'asset_exif.assetId')
                .where('asset_exif.city', 'is not', null)
                .where('asset.ownerId', '=', anyUuid(userIds))
                .where(isTimelineVisible('asset', options.revealLockedOwnerId))
                .where(libraryScopePredicate(LibraryScope.Personal))
                .where('asset.type', '=', AssetType.Image)
                .where('asset.deletedAt', 'is', null)
                .$call((q) => withHiddenContentFilter(q, options))
                .whereRef('asset_exif.city', '>', 'cte.city')
                .orderBy('city')
                .limit(1)
                .as('l'),
            (join) => join.onTrue(),
          );

        return sql<{ city: string; assetId: string }>`(${base} union all ${recursive})`;
      })
      .selectFrom('asset')
      .innerJoin('asset_exif', 'asset.id', 'asset_exif.assetId')
      .innerJoin('cte', 'asset.id', 'cte.assetId')
      .select(columns.searchAsset)
      .select(isLocked('asset').as('isLocked'))
      .select((eb) =>
        eb
          .fn('to_jsonb', [eb.table('asset_exif')])
          .$castTo<ShallowDehydrateObject<Selectable<AssetExifTable>>>()
          .as('exifInfo'),
      )
      .orderBy('asset_exif.city')
      .execute();
  }

  @GenerateSql({ params: [[DummyValue.UUID]] })
  getCityAssetCounts(userIds: string[], options: SearchSuggestionPrivacyOptions = {}) {
    return this.db
      .selectFrom('asset_exif')
      .innerJoin('asset', 'asset.id', 'asset_exif.assetId')
      .select((eb) => ['asset_exif.city', eb.fn.countAll<number>().as('count')])
      .where('asset.ownerId', '=', anyUuid(userIds))
      .where(isTimelineVisible('asset', options.revealLockedOwnerId))
      .where(libraryScopePredicate(LibraryScope.Personal))
      .where('asset.deletedAt', 'is', null)
      .where('asset_exif.city', 'is not', null)
      .$call((qb) => withHiddenContentFilter(qb, options))
      .groupBy('asset_exif.city')
      .orderBy('asset_exif.city')
      .$narrowType<{ city: NotNull }>()
      .execute();
  }

  @GenerateSql({ params: [[DummyValue.UUID]] })
  getVisitedLandmarks(userIds: string[], options: SearchSuggestionPrivacyOptions = {}) {
    return this.db.transaction().execute(async (trx) => {
      await sql`set local enable_presorted_aggregate = off`.execute(trx);
      return trx
        .with('matched', (qb) =>
          qb
            .selectFrom('asset_landmark')
            .innerJoin('landmark', 'landmark.id', 'asset_landmark.landmarkId')
            .innerJoin('asset', 'asset.id', 'asset_landmark.assetId')
            .where(validLandmarkMatch())
            .select(['asset_landmark.assetId', 'asset_landmark.landmarkId', 'asset_landmark.inference'])
            .select(['asset.localDateTime', 'asset.width', 'asset.height'])
            .select(
              sql<number>`row_number() over (partition by asset_landmark."assetId" order by asset_landmark.inference is not null, ${mostSpecificLandmark})`.as(
                'position',
              ),
            )
            .where('asset.ownerId', '=', anyUuid(userIds))
            .where(isTimelineVisible('asset', options.revealLockedOwnerId))
            .where(libraryScopePredicate(LibraryScope.Personal))
            .where('asset.deletedAt', 'is', null)
            .$call((qb) => withHiddenContentFilter(qb, options)),
        )
        .with('ranked', (qb) =>
          qb
            .selectFrom('matched')
            .leftJoin('asset_best_photo_score', 'asset_best_photo_score.assetId', 'matched.assetId')
            .select([
              'matched.assetId',
              'matched.landmarkId',
              'matched.inference',
              'matched.localDateTime',
              'matched.position',
              sql<number>`row_number() over (partition by matched."landmarkId" order by ${bestLandmarkCover})`.as(
                'coverRank',
              ),
            ]),
        )
        .selectFrom('ranked')
        .innerJoin('landmark', 'landmark.id', 'ranked.landmarkId')
        .innerJoin('asset_exif', 'asset_exif.assetId', 'ranked.assetId')
        .select([
          'landmark.id',
          'landmark.name',
          'landmark.kind',
          'landmark.latitude',
          'landmark.longitude',
          'landmark.radiusM',
        ])
        .select((eb) => [
          eb.fn.countAll<number>().as('assetCount'),
          eb.fn.min('ranked.localDateTime').as('firstTakenAt'),
          eb.fn.max('ranked.localDateTime').as('lastTakenAt'),
          sql<
            string[]
          >`array_agg(ranked."assetId" order by ranked."coverRank") filter (where ranked."coverRank" <= ${sql.lit(LANDMARK_COVER_CANDIDATES)})`.as(
            'coverAssetIds',
          ),
          sql<string | null>`mode() within group (order by asset_exif.city) filter (where ranked.inference is null)`.as(
            'city',
          ),
          sql<
            string | null
          >`mode() within group (order by asset_exif.state) filter (where ranked.inference is null)`.as('state'),
          sql<
            string | null
          >`mode() within group (order by asset_exif.country) filter (where ranked.inference is null)`.as('country'),
        ])
        .groupBy('landmark.id')
        .having(sql<boolean>`bool_or(ranked.position = 1) or landmark."radiusM" > ${LANDMARK_WIDE_RADIUS_M}`)
        .orderBy('assetCount', 'desc')
        .orderBy('landmark.id')
        .execute();
    });
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async getAssetLandmarks(assetId: string) {
    const rows = await this.db
      .selectFrom('asset_landmark')
      .innerJoin('landmark', 'landmark.id', 'asset_landmark.landmarkId')
      .innerJoin('asset', 'asset.id', 'asset_landmark.assetId')
      .select(['landmark.id', 'landmark.name', 'landmark.kind', 'asset_landmark.inference'])
      .where('asset_landmark.assetId', '=', assetId)
      .where(validLandmarkMatch())
      .orderBy(sql`asset_landmark.inference is not null`)
      .orderBy(mostSpecificLandmark)
      .execute();
    return rows.map(({ inference, ...landmark }) => ({ ...landmark, ...(inference && { inference }) }));
  }

  async upsert(assetId: string, value: ClipEmbedding): Promise<void> {
    const { embedding, producerModelKey } = clipEmbeddingForStorage(value);
    const adopt = async (db: Kysely<DB>) => {
      await db
        .insertInto('smart_search')
        .values({ assetId, embedding, producerModelKey })
        .onConflict((oc) =>
          oc.column('assetId').doUpdateSet((eb) => ({
            embedding: eb.ref('excluded.embedding'),
            producerModelKey: eb.ref('excluded.producerModelKey'),
          })),
        )
        .execute();
    };
    if (!deferJobAdoption(adopt)) {
      await adopt(this.db);
    }
  }

  async keyLegacyEmbeddings(modelKey: string, limit: number): Promise<number> {
    const { numUpdatedRows } = await this.db
      .updateTable('smart_search')
      .set({ producerModelKey: modelKey })
      .where('assetId', 'in', (eb) =>
        eb.selectFrom('smart_search').select('assetId').where('producerAdmissionKey', '=', 'legacy').limit(limit),
      )
      .executeTakeFirst();
    return Number(numUpdatedRows);
  }

  async upsertDescriptionEmbedding(assetId: string, value: ClipEmbedding): Promise<void> {
    const { embedding, producerModelKey } = clipEmbeddingForStorage(value);
    await this.db
      .insertInto('smart_search_description')
      .values({ assetId, embedding, producerModelKey })
      .onConflict((oc) =>
        oc.column('assetId').doUpdateSet((eb) => ({
          embedding: eb.ref('excluded.embedding'),
          producerModelKey: eb.ref('excluded.producerModelKey'),
        })),
      )
      .execute();
  }

  async deleteDescriptionEmbedding(assetId: string): Promise<void> {
    await this.db.deleteFrom('smart_search_description').where('assetId', '=', assetId).execute();
  }

  /** FL-1052: store a 768-d multilingual text embedding (EmbeddingGemma) for description + OCR + transcript. */
  async upsertSmartSearchTextEmbedding(assetId: string, embedding: string, modelKey: string): Promise<void> {
    await sql`
      INSERT INTO public.smart_search_text ("assetId", embedding, "modelKey")
      VALUES (${assetId}::uuid, ${embedding}::vector(768), ${modelKey})
      ON CONFLICT ("assetId") DO UPDATE
        SET embedding = EXCLUDED.embedding,
            "modelKey" = EXCLUDED."modelKey"
    `.execute(this.db);
  }

  async deleteSmartSearchTextEmbedding(assetId: string): Promise<void> {
    await sql`DELETE FROM public.smart_search_text WHERE "assetId" = ${assetId}::uuid`.execute(this.db);
  }

  async getAssetMultilingualTextSource(assetId: string): Promise<{
    assetId: string;
    ownerId: string;
    description: string | null;
    ocrText: string | null;
    transcript: string | null;
  } | null> {
    const { rows } = await sql<{
      assetId: string;
      ownerId: string;
      description: string | null;
      ocrText: string | null;
      transcript: string | null;
    }>`
      SELECT
        a.id AS "assetId",
        a."ownerId" AS "ownerId",
        nullif(trim(e.description), '') AS description,
        nullif(trim(o.text), '') AS "ocrText",
        nullif(trim(
          coalesce(
            (
              SELECT string_agg(array_to_string(sw.tokens, ' '), ' ' ORDER BY sw.sequence)
              FROM public.speech_window sw
              WHERE sw."assetId" = a.id
            ),
            (
              SELECT string_agg(vm.transcript, ' ' ORDER BY vm."startMs")
              FROM public.video_moment vm
              WHERE vm."assetId" = a.id AND vm.transcript IS NOT NULL
            )
          )
        ), '') AS transcript
      FROM public.asset a
      LEFT JOIN public.asset_exif e ON e."assetId" = a.id
      LEFT JOIN public.ocr_search o ON o."assetId" = a.id
      WHERE a.id = ${assetId}::uuid
        AND a."deletedAt" IS NULL
    `.execute(this.db);
    return rows[0] ?? null;
  }

  async countMultilingualTextCandidates(): Promise<number> {
    const { rows } = await sql<{ total: string }>`
      SELECT count(*)::text AS total
      FROM public.asset a
      LEFT JOIN public.asset_exif e ON e."assetId" = a.id
      LEFT JOIN public.ocr_search o ON o."assetId" = a.id
      WHERE a."deletedAt" IS NULL
        AND (
          nullif(trim(e.description), '') IS NOT NULL
          OR nullif(trim(o.text), '') IS NOT NULL
          OR EXISTS (SELECT 1 FROM public.speech_window sw WHERE sw."assetId" = a.id)
          OR EXISTS (SELECT 1 FROM public.video_moment vm WHERE vm."assetId" = a.id AND vm.transcript IS NOT NULL)
        )
    `.execute(this.db);
    return Number(rows[0]?.total ?? 0);
  }

  async getMultilingualTextBatch(
    cursor: string | null,
    limit: number,
  ): Promise<
    Array<{
      assetId: string;
      ownerId: string;
      description: string | null;
      ocrText: string | null;
      transcript: string | null;
    }>
  > {
    const cursorFilter = cursor ? sql`AND a.id > ${cursor}::uuid` : sql``;
    const { rows } = await sql<{
      assetId: string;
      ownerId: string;
      description: string | null;
      ocrText: string | null;
      transcript: string | null;
    }>`
      SELECT
        a.id AS "assetId",
        a."ownerId" AS "ownerId",
        nullif(trim(e.description), '') AS description,
        nullif(trim(o.text), '') AS "ocrText",
        nullif(trim(
          coalesce(
            (
              SELECT string_agg(array_to_string(sw.tokens, ' '), ' ' ORDER BY sw.sequence)
              FROM public.speech_window sw
              WHERE sw."assetId" = a.id
            ),
            (
              SELECT string_agg(vm.transcript, ' ' ORDER BY vm."startMs")
              FROM public.video_moment vm
              WHERE vm."assetId" = a.id AND vm.transcript IS NOT NULL
            )
          )
        ), '') AS transcript
      FROM public.asset a
      LEFT JOIN public.asset_exif e ON e."assetId" = a.id
      LEFT JOIN public.ocr_search o ON o."assetId" = a.id
      WHERE a."deletedAt" IS NULL
        ${cursorFilter}
        AND (
          nullif(trim(e.description), '') IS NOT NULL
          OR nullif(trim(o.text), '') IS NOT NULL
          OR EXISTS (SELECT 1 FROM public.speech_window sw WHERE sw."assetId" = a.id)
          OR EXISTS (SELECT 1 FROM public.video_moment vm WHERE vm."assetId" = a.id AND vm.transcript IS NOT NULL)
        )
      ORDER BY a.id ASC
      LIMIT ${limit}
    `.execute(this.db);
    return rows;
  }

  // --------------------------------------------------------------------------
  // EXIF Autocomplete Suggestions
  // --------------------------------------------------------------------------

  async getCountries(userIds: string[], options: SearchSuggestionPrivacyOptions = {}): Promise<string[]> {
    const rows = await this.getExifField('country', userIds, options).execute();
    return rows.map((row) => row.country!);
  }

  @GenerateSql({ params: [[DummyValue.UUID], DummyValue.STRING] })
  async getStates(
    userIds: string[],
    { country, ...options }: GetStatesOptions & SearchSuggestionPrivacyOptions,
  ): Promise<string[]> {
    const rows = await this.getExifField('state', userIds, options)
      .$if(Boolean(country), (qb) => qb.where('country', '=', country!))
      .execute();
    return rows.map((row) => row.state!);
  }

  @GenerateSql({ params: [[DummyValue.UUID], DummyValue.STRING, DummyValue.STRING] })
  async getCities(
    userIds: string[],
    { country, state, ...options }: GetCitiesOptions & SearchSuggestionPrivacyOptions,
  ): Promise<string[]> {
    const rows = await this.getExifField('city', userIds, options)
      .$if(Boolean(country), (qb) => qb.where('country', '=', country!))
      .$if(Boolean(state), (qb) => qb.where('state', '=', state!))
      .execute();
    return rows.map((row) => row.city!);
  }

  @GenerateSql({ params: [[DummyValue.UUID], {}] })
  async getCommunities(
    userIds: string[],
    { country, state, city, ...options }: GetCommunitiesOptions & SearchSuggestionPrivacyOptions,
  ): Promise<string[]> {
    const rows = await this.suggestibleExif(userIds, options)
      .innerJoin('asset_community', 'asset_community.assetId', 'asset.id')
      .select('asset_community.name')
      .distinctOn('asset_community.name')
      .$if(Boolean(country), (qb) => qb.where('country', '=', country!))
      .$if(Boolean(state), (qb) => qb.where('state', '=', state!))
      .$if(Boolean(city), (qb) => qb.where('city', '=', city!))
      .execute();
    return rows.map(({ name }) => name);
  }

  @GenerateSql({ params: [[DummyValue.UUID], DummyValue.STRING, DummyValue.STRING] })
  async getCameraMakes(
    userIds: string[],
    { model, lensModel, ...options }: GetCameraMakesOptions & SearchSuggestionPrivacyOptions,
  ): Promise<string[]> {
    const rows = await this.getExifField('make', userIds, options)
      .$if(Boolean(model), (qb) => qb.where('model', '=', model!))
      .$if(Boolean(lensModel), (qb) => qb.where('lensModel', '=', lensModel!))
      .execute();
    return rows.map((row) => row.make!);
  }

  @GenerateSql({ params: [[DummyValue.UUID], DummyValue.STRING, DummyValue.STRING] })
  async getCameraModels(
    userIds: string[],
    { make, lensModel, ...options }: GetCameraModelsOptions & SearchSuggestionPrivacyOptions,
  ): Promise<string[]> {
    const rows = await this.getExifField('model', userIds, options)
      .$if(Boolean(make), (qb) => qb.where('make', '=', make!))
      .$if(Boolean(lensModel), (qb) => qb.where('lensModel', '=', lensModel!))
      .execute();
    return rows.map((row) => row.model!);
  }

  @GenerateSql({ params: [[DummyValue.UUID], DummyValue.STRING] })
  async getCameraLensModels(
    userIds: string[],
    { make, model, ...options }: GetCameraLensModelsOptions & SearchSuggestionPrivacyOptions,
  ): Promise<string[]> {
    const rows = await this.getExifField('lensModel', userIds, options)
      .$if(Boolean(make), (qb) => qb.where('make', '=', make!))
      .$if(Boolean(model), (qb) => qb.where('model', '=', model!))
      .execute();
    return rows.map((row) => row.lensModel!);
  }

  // --------------------------------------------------------------------------
  // Structured V3 Search, Facets, Tag Statistics, Histogram & Smart Counts
  // --------------------------------------------------------------------------

  @GenerateSql(...searchMetadataV3Examples)
  async searchMetadataV3(pagination: PaginationOptions, options: AssetSearchBuilderV3Options, scope: AssetSearchScope) {
    const items = await withSearchOrder(searchAssetBuilder(this.db, options, scope), options.order)
      .select(columns.searchAsset)
      .select(isLocked('asset').as('isLocked'))
      .limit(pagination.take + 1)
      .offset(pagination.skip ?? 0)
      .execute();
    return paginationHelper(items, pagination.take);
  }

  @GenerateSql(...searchRandomV3Examples)
  searchRandomV3(
    size: number,
    options: Omit<AssetSearchBuilderV3Options, 'order'>,
    scope: AssetSearchScope,
  ): Promise<MapAsset[]> {
    return searchAssetBuilder(this.db, options, scope)
      .select(columns.searchAsset)
      .select(isLocked('asset').as('isLocked'))
      .orderBy(sql`random()`)
      .limit(size)
      .execute();
  }

  @GenerateSql(...searchSmartV3Examples)
  searchSmartV3(
    pagination: PaginationOptions & { lead?: number },
    options: Omit<AssetSearchBuilderV3Options, 'order'> & SmartRankOptions,
    scope: AssetSearchScope,
  ) {
    return this.db
      .transaction()
      .execute((trx) =>
        this.rankSmartSearch(
          trx,
          searchAssetBuilder(trx, options, scope).select(columns.searchAsset).select(isLocked('asset').as('isLocked')),
          options,
          { take: pagination.take, skip: pagination.skip ?? 0, lead: pagination.lead },
        ),
      );
  }

  @GenerateSql(...searchStatisticsV3Examples)
  searchStatisticsV3(options: AssetSearchBuilderV3Options, scope: AssetSearchScope) {
    return searchAssetBuilder(this.db, options, scope)
      .select((qb) => qb.fn.countAll<number>().as('total'))
      .executeTakeFirstOrThrow();
  }

  @GenerateSql({ params: [legacySearchExample, facetExample] })
  searchFacets(options: AssetSearchOptions, facets: SearchFacetOptions): Promise<SearchFacetResult> {
    return executeFacetsQuery(this.db, searchAssetBuilderLegacy(this.db, options), facets);
  }

  @GenerateSql({ params: [{ filter: { isFavorite: { eq: true } } }, v3ScopeExample, facetExample] })
  searchFacetsV3(
    options: AssetSearchBuilderV3Options,
    scope: AssetSearchScope,
    facets: SearchFacetOptions,
  ): Promise<SearchFacetResult> {
    return executeFacetsQuery(this.db, searchAssetBuilder(this.db, options, scope) as MatchedAssetsQuery, facets);
  }

  async searchTagStatistics(
    options: AssetSearchOptions,
    { viewerId, suppressedTagIds }: { viewerId: string; suppressedTagIds: string[] },
  ): Promise<TagStatisticsRow[]> {
    return overWholeLibrary(this.db, (tx) =>
      executeTagStatisticsQuery(tx, searchAssetBuilderLegacy(tx, options), viewerId, suppressedTagIds),
    );
  }

  @GenerateSql({ params: [legacySearchExample, SearchHistogramGranularity.Month] })
  searchHistogram(options: AssetSearchOptions, granularity: SearchHistogramGranularity, library?: LibraryCounting) {
    return executeHistogramQuery(this.db, searchAssetBuilderLegacy(this.db, options), granularity, library);
  }

  @GenerateSql({ params: [{}, v3ScopeExample, SearchHistogramGranularity.Day] })
  searchHistogramV3(
    options: AssetSearchBuilderV3Options,
    scope: AssetSearchScope,
    granularity: SearchHistogramGranularity,
    library?: LibraryCounting,
  ) {
    return executeHistogramQuery(
      this.db,
      searchAssetBuilder(this.db, options, scope) as MatchedAssetsQuery,
      granularity,
      library,
    );
  }

  @GenerateSql({ params: [legacySearchExample, smartRankExample] })
  searchSmartCount(options: AssetSearchOptions, rank: SmartRankOptions) {
    return this.db
      .transaction()
      .execute((trx) => this.countSmartMatches(trx, searchAssetBuilderLegacy(trx, options), rank));
  }

  @GenerateSql({ params: [{}, v3ScopeExample, smartRankExample] })
  searchSmartCountV3(options: AssetSearchBuilderV3Options, scope: AssetSearchScope, rank: SmartRankOptions) {
    return this.db
      .transaction()
      .execute((trx) =>
        this.countSmartMatches(trx, searchAssetBuilder(trx, options, scope) as unknown as MatchedAssetsQuery, rank),
      );
  }

  /**
   * Counts matches among the candidates paging can reach, not across the whole library. One candidate more than
   * the cap is ranked, and `capped` says whether that one matches too when every candidate before it does.
   */
  private async countSmartMatches(trx: Kysely<DB>, matched: SelectQueryBuilder<DB, any, any>, rank: SmartRankOptions) {
    await configureHnswSession(trx);
    const { total, more } = await this.smartMatches(trx, matched.select('asset.id'), rank, SMART_SEARCH_COUNT_CAP + 1)
      .select([
        sql<string>`count(*) filter (where ranked.id is distinct from ${beyondCap})`.as('total'),
        sql<boolean>`coalesce(bool_or(ranked.id = ${beyondCap}), false)`.as('more'),
      ])
      .executeTakeFirstOrThrow();
    return { total: Number(total), capped: Number(total) === SMART_SEARCH_COUNT_CAP && more };
  }

  // --------------------------------------------------------------------------
  // Search Everywhere: every kind at once
  // --------------------------------------------------------------------------

  /**
   * What smart search finds for these words, best first, among the candidates paging can reach (as
   * `countSmartMatches` counts them).
   */
  @GenerateSql({ params: [{}, v3ScopeExample, smartRankExample] })
  searchSmartHits(options: AssetSearchBuilderV3Options, scope: AssetSearchScope, rank: SmartRankOptions) {
    return this.db.transaction().execute(async (trx) => {
      await configureHnswSession(trx);
      const matched = searchAssetBuilder(trx, options, scope) as unknown as MatchedAssetsQuery;
      const rows = await this.smartMatches(trx, matched.select('asset.id'), rank, SMART_SEARCH_COUNT_CAP + 1)
        .select([
          sql<string>`ranked.id`.as('id'),
          sql<number>`ranked."visualDistance"`.as('visualDistance'),
          sql<number>`ranked."searchDistance"`.as('searchDistance'),
          sql<boolean>`ranked.id is not distinct from ${beyondCap}`.as('beyond'),
        ])
        .orderBy(sql.ref('ranked.searchDistance'))
        .orderBy(sql.ref('ranked.id'))
        .execute();
      const hits = rows
        .filter(({ beyond }) => !beyond)
        .map(({ id, visualDistance, searchDistance }) => ({
          id,
          visualDistance: Number(visualDistance),
          searchDistance: Number(searchDistance),
        }));
      return { hits, capped: hits.length === SMART_SEARCH_COUNT_CAP && hits.length < rows.length };
    });
  }

  /** Every place written on a photo, with one photo at each. Only for matching names: it is not scoped to a viewer. */
  @GenerateSql()
  async getPlaceNames(): Promise<(PlaceNames & { id: string })[]> {
    const { rows } = await sql<PlaceNames & { id: string }>`
      select asset_community.name as community, city, state, country, min(asset_exif."assetId"::text) as id
      from asset_exif left join asset_community on asset_community."assetId" = asset_exif."assetId"
      where coalesce(asset_community.name, city, state, country) is not null
      group by asset_community.name, city, state, country
    `.execute(this.db);
    return rows;
  }

  /** The landmarks that photos were matched to. Only for matching names, as `getPlaceNames`. */
  @GenerateSql({ params: ['de'] })
  getLandmarkNames(language: string | undefined) {
    return this.db
      .selectFrom('landmark')
      .select(['landmark.id', 'landmark.name', sql<string | null>`landmark.names->>${language ?? ''}`.as('localName')])
      .where((eb) =>
        eb.exists(eb.selectFrom('asset_landmark').whereRef('asset_landmark.landmarkId', '=', 'landmark.id')),
      )
      .execute();
  }

  /** The cameras, lenses and credits written on photos (optionally filtered by words). Only for matching names, as `getPlaceNames`. */
  @GenerateSql({ params: [[DummyValue.STRING]] })
  async getCameraNames(words?: string[]): Promise<CameraNames[]> {
    const names = sql.join(CAMERA_NAME_COLUMNS.map((column) => sql.ref(column)));
    if (!words || words.length === 0) {
      const { rows } = await sql<CameraNames>`select ${names} from asset_exif group by ${names}`.execute(this.db);
      return rows;
    }
    // Grouped first: a library has few cameras, and comparing words costs more than reading a photo's camera.
    const { rows } = await sql<CameraNames>`
      with named as materialized (select ${names} from asset_exif group by ${names})
      select * from named
      where ${sql.join(
        words.map((word) => containsText(sql`concat_ws(' ', ${names})`, word)),
        sql` and `,
      )}
    `.execute(this.db);
    return rows;
  }

  /** The photos on which these names are written together. */
  private withNames<T extends string>(kind: number, columns: readonly T[], names: Record<T, string | null>[]) {
    const written = columns.map((column) => sql`coalesce(${nameRef(column)}, '')`);
    const wanted = columns.map((column) => sql`${names.map((name) => name[column] ?? '')}::text[]`);
    const hasCommunity = columns.some((column) => column === 'community');
    const communities = hasCommunity
      ? sql`left join asset_community on asset_community."assetId" = asset_exif."assetId"`
      : sql``;
    // Push an indexable city pre-filter when all matched places carry a city so PostgreSQL can use
    // asset_exif_city_state_country_idx instead of sequentially scanning asset_exif.
    const hasCity = columns.some((column) => column === 'city');
    const cities = hasCity ? names.map((name) => name['city' as T]) : [];
    const cityPrefilter =
      hasCity &&
      cities.length > 0 &&
      cities.every((city): city is string => typeof city === 'string' && city.length > 0)
        ? sql`asset_exif.city = any(${[...new Set(cities)]}::text[]) and `
        : sql``;
    return sql`select asset_exif."assetId", ${sql.lit(kind)}, null::float8 as distance
      from asset_exif ${communities} where ${cityPrefilter}(${sql.join(written)}) in (select * from unnest(${sql.join(wanted)}))`;
  }

  /** Where each kind found the words, before any of it is checked against what the viewer may see. */
  private everywhereHits(hits: EverywhereHits, viewerId: string) {
    const bit = (kind: SearchMatchKind) => sql.lit(MATCH_KIND_BIT[kind]);
    const plain = sql`null::float8 as distance`;
    const { shows, places } = hits;
    const parts = [
      sql`select asset.id, ${bit(SearchMatchKind.FileName)} as kind, ${plain}
        from asset where ${containsText(sql.ref('asset.originalFileName'), hits.words)}`,
      sql`select "assetId", ${bit(SearchMatchKind.Text)}, ${plain}
        from ocr_search where ${hasReadText(sql.ref('ocr_search.text'), hits.words)}`,
      sql`select "frontAssetId", ${bit(SearchMatchKind.Text)}, ${plain}
        from asset_print_back where ${hasReadText(sql.ref('asset_print_back.searchText'), hits.words)}`,
      sql`select "assetId", ${bit(SearchMatchKind.Description)}, ${plain}
        from asset_exif where ${containsText(sql.ref('asset_exif.description'), hits.words)}`,
      sql`select asset.id, ${bit(SearchMatchKind.FileName)}, ${plain}
        from asset where ${containsText(displayFolderSql(), hits.words)}
          and ${containsText(namedFolderSql(hits.mediaLocation), hits.words)}`,
    ];
    if (shows.length > 0) {
      parts.push(sql`select id, ${bit(SearchMatchKind.Shows)}, distance
        from unnest(${shows.map(({ id }) => id)}::uuid[], ${shows.map(({ distance }) => distance)}::float8[])
          as shown(id, distance)`);
    }
    if (hits.spoken.length > 0) {
      parts.push(sql`select unnest(${hits.spoken}::uuid[]), ${bit(SearchMatchKind.Spoken)}, ${plain}`);
    }
    if (hits.personIds.length > 0) {
      parts.push(sql`select "assetId", ${bit(SearchMatchKind.Names)}, ${plain}
        from asset_face where "personGroupId" = ${anyUuid(hits.personIds)} and "deletedAt" is null and "isVisible" is true`);
    }
    if (hits.petIds.length > 0) {
      parts.push(sql`select observed."assetId", ${bit(SearchMatchKind.Names)}, ${plain}
        from pet_observation observed inner join pet on pet.id = observed."petId"
        where pet.id = ${anyUuid(hits.petIds)} and pet."ownerId" = ${viewerId}::uuid
          and observed.state = ${PetObservationState.Confirmed}`);
    }
    if (places.names.length > 0) {
      parts.push(this.withNames(MATCH_KIND_BIT[SearchMatchKind.Places], PLACE_NAME_COLUMNS, places.names));
    }
    if (hits.cameras.length > 0) {
      parts.push(this.withNames(MATCH_KIND_BIT[SearchMatchKind.Camera], CAMERA_NAME_COLUMNS, hits.cameras));
    }
    if (places.landmarkIds.length > 0) {
      parts.push(sql`select asset_landmark."assetId", ${bit(SearchMatchKind.Places)}, ${plain}
        from asset_landmark inner join asset on asset.id = asset_landmark."assetId"
        where asset_landmark."landmarkId" = any(${places.landmarkIds}::text[]) and ${validLandmarkMatch()}`);
    }
    if (places.userPlaceIds.length > 0) {
      parts.push(sql`select asset_exif."assetId", ${bit(SearchMatchKind.Places)}, ${plain}
        from user_place inner join asset_exif on ${insideUserPlace}
        where user_place."ownerId" = ${viewerId}::uuid and user_place.id = ${anyUuid(places.userPlaceIds)}`);
    }
    return sql.join(parts, sql` union all `);
  }

  /**
   * One page of everything the words were found in, each photo once, with how many each kind found. Whatever a
   * kind found is checked again here: only what the filter and the viewer's own rules allow is listed or counted.
   * Close matches for what a photo shows come first, then names and places, then looser ones, then the rest.
   */
  @GenerateSql({
    params: [
      {},
      v3ScopeExample,
      {
        words: DummyValue.STRING,
        mediaLocation: DummyValue.STRING,
        shows: [{ id: DummyValue.UUID, distance: 0.5 }],
        closeUpTo: 0.5,
        spoken: [DummyValue.UUID],
        personIds: [DummyValue.UUID],
        petIds: [DummyValue.UUID],
        places: {
          names: [{ community: null, city: DummyValue.STRING, state: null, country: null }],
          landmarkIds: [DummyValue.STRING],
          userPlaceIds: [DummyValue.UUID],
        },
        cameras: [
          { model: DummyValue.STRING, make: null, lensModel: null, artist: null, copyright: null, title: null },
        ],
      },
      { size: 100, kinds: 255, after: { tier: 1, position: -1, id: DummyValue.UUID } },
    ],
  })
  async searchEverywhere(
    options: AssetSearchBuilderV3Options,
    scope: AssetSearchScope,
    hits: EverywhereHits,
    { size, kinds, after }: { size: number; kinds: number; after?: EverywherePosition },
  ): Promise<EverywherePage> {
    const matched = (searchAssetBuilder(this.db, options, scope) as unknown as MatchedAssetsQuery)
      .innerJoin(
        sql<{ id: string; kinds: number; distance: number | null }>`(
          select id, bit_or(kind) as kinds, min(distance) as distance
          from (${this.everywhereHits(hits, scope.lockedOwnerId)}) as every_hit group by id
        )`.as('hit'),
        (join) => join.onRef('hit.id', '=', 'asset.id'),
      )
      .select(['asset.id', 'asset.fileCreatedAt', 'hit.kinds', 'hit.distance']);
    const shows = sql.lit(MATCH_KIND_BIT[SearchMatchKind.Shows]);
    const named = sql.lit(matchKindBits([SearchMatchKind.Names, SearchMatchKind.Places]));
    const count = (kind: SearchMatchKind) =>
      sql`count(*) filter (where kinds & ${sql.lit(MATCH_KIND_BIT[kind])} <> 0) as ${sql.ref(kind)}`;

    const { rows } = await sql<
      Record<SearchMatchKind | 'total', string> &
        (EverywhereRow | { id: null; kinds: null; tier: null; position: null })
    >`
      with matched as materialized (${matched}),
      counts as (
        select count(*) filter (where kinds & ${kinds}::int <> 0) as total,
          ${sql.join(Object.values(SearchMatchKind).map((kind) => count(kind)))}
        from matched
      ),
      tiered as (
        select id, kinds, distance, "fileCreatedAt", case
          when kinds & ${kinds}::int & ${shows} <> 0 and ${hits.closeUpTo === null ? sql`true` : sql`distance <= ${hits.closeUpTo}::float8`} then 0
          when kinds & ${kinds}::int & ${named} <> 0 then 1
          when kinds & ${kinds}::int & ${shows} <> 0 then 2
          else 3 end as tier
        from matched where kinds & ${kinds}::int <> 0
      ),
      placed as (
        select id, kinds, tier,
          case when tier in (0, 2) then distance else -extract(epoch from "fileCreatedAt")::float8 end as position
        from tiered
      ),
      page as (
        select * from placed
        ${after ? sql`where (tier, position, id) > (${after.tier}::int, ${after.position}::float8, ${after.id}::uuid)` : sql``}
        order by tier, position, id limit ${size + 1}
      )
      select counts.*, page.* from counts left join page on true order by page.tier, page.position, page.id
    `.execute(this.db);

    const found = rows.flatMap(({ id, kinds, tier, position }) =>
      id === null ? [] : [{ id, kinds, tier, position: Number(position) }],
    );
    const { total } = rows[0];
    return {
      total: Number(total),
      counts: Object.fromEntries(Object.values(SearchMatchKind).map((kind) => [kind, Number(rows[0][kind])])) as Record<
        SearchMatchKind,
        number
      >,
      rows: found.slice(0, size),
      hasNextPage: found.length > size,
    };
  }

  /** These photos as a search returns them, those the viewer may still see. */
  getSearchAssets(options: AssetSearchBuilderV3Options, scope: AssetSearchScope, ids: string[]) {
    return searchAssetBuilder(this.db, options, scope)
      .select(columns.searchAsset)
      .select(isLocked('asset').as('isLocked'))
      .where('asset.id', '=', anyUuid(ids))
      .execute();
  }

  /** What the words were found in, for the photos of one page: only ids `searchEverywhere` returned. */
  @GenerateSql({
    params: [
      [DummyValue.UUID],
      DummyValue.UUID,
      {
        words: DummyValue.STRING,
        mediaLocation: DummyValue.STRING,
        personIds: [DummyValue.UUID],
        petIds: [DummyValue.UUID],
        places: { landmarkIds: [DummyValue.STRING], userPlaceIds: [DummyValue.UUID] },
      },
    ],
  })
  async getMatchEvidence(
    ids: string[],
    viewerId: string,
    hits: Pick<EverywhereHits, 'words' | 'mediaLocation' | 'personIds' | 'petIds'> & {
      places: Pick<EverywhereHits['places'], 'landmarkIds' | 'userPlaceIds'>;
    },
  ) {
    const { rows } = await sql<MatchEvidence>`
      select asset.id, asset_exif.description,
        case when not ${containsText(sql.ref('asset.originalFileName'), hits.words)}
          then ${namedFolderSql(hits.mediaLocation)} end as folder,
        ${sql.join([...PLACE_NAME_COLUMNS, ...CAMERA_NAME_COLUMNS].map((column) => sql`${nameRef(column)} as ${sql.ref(column)}`))},
        array(select distinct "personGroupId"::text from asset_face
          where asset_face."assetId" = asset.id and "personGroupId" = ${anyUuid(hits.personIds)}
            and "deletedAt" is null and "isVisible" is true) as "personIds",
        array(select distinct "petId"::text from pet_observation
          where pet_observation."assetId" = asset.id and "petId" = ${anyUuid(hits.petIds)}
            and state = ${PetObservationState.Confirmed}) as "petIds",
        (select "landmarkId" from asset_landmark inner join landmark on landmark.id = asset_landmark."landmarkId"
          where asset_landmark."assetId" = asset.id and "landmarkId" = any(${hits.places.landmarkIds}::text[])
            and ${validLandmarkMatch()} order by ${mostSpecificLandmark} limit 1) as "landmarkId",
        (select user_place.id from user_place
          where user_place."ownerId" = ${viewerId}::uuid and user_place.id = ${anyUuid(hits.places.userPlaceIds)}
            and ${insideUserPlace} order by user_place."radiusMeters", user_place.id limit 1) as "userPlaceId",
        array(select text from (
          select ocr_search.text from ocr_search where ocr_search."assetId" = asset.id
          union all
          select asset_print_back."searchText" from asset_print_back where asset_print_back."frontAssetId" = asset.id
        ) as read(text) where text is not null) as texts
      from asset left join asset_exif on asset_exif."assetId" = asset.id
        left join asset_community on asset_community."assetId" = asset.id
      where asset.id = ${anyUuid(ids)}
    `.execute(this.db);
    return new Map(rows.map((row) => [row.id, row]));
  }

  private getExifField(
    field: 'city' | 'state' | 'country' | 'make' | 'model' | 'lensModel',
    userIds: string[],
    options: SearchSuggestionPrivacyOptions = {},
  ) {
    return this.suggestibleExif(userIds, options)
      .select(field)
      .distinctOn(field)
      .where(field, 'is not', null)
      .where(field, '!=', '');
  }

  /** The photos whose details may be suggested to this viewer. */
  private suggestibleExif(userIds: string[], options: SearchSuggestionPrivacyOptions) {
    return this.db
      .withTables<CommunityTables>()
      .selectFrom('asset_exif')
      .innerJoin('asset', 'asset.id', 'asset_exif.assetId')
      .where('ownerId', '=', anyUuid(userIds))
      .where(isTimelineVisible('asset', options.revealLockedOwnerId))
      .where(libraryScopePredicate(LibraryScope.Personal))
      .where('deletedAt', 'is', null)
      .$call((qb) => withHiddenContentFilter(qb, options));
  }
}

export {
  DESCRIPTION_MATCH_MAX_BONUS,
  DESCRIPTION_MATCH_MAX_DISTANCE,
} from 'src/repositories/internal/search-queries.js';
