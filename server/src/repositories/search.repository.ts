import { Injectable } from '@nestjs/common';
import {
  Kysely,
  NotNull,
  OrderByDirection,
  RawBuilder,
  SelectQueryBuilder,
  Selectable,
  ShallowDehydrateObject,
  sql,
} from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import z from 'zod';
import type { LibraryViewScope } from 'src/enum.js';
import type { HiddenContentQueryOptions } from 'src/utils/hidden-content.js';
import type { LockedVisibilityOptions } from 'src/utils/locked-visibility.js';
import { LANDMARK_WIDE_RADIUS_M } from 'src/constants.js';
import { columns } from 'src/database.js';
import { DummyValue, GenerateSql } from 'src/decorators.js';
import { MapAsset } from 'src/dtos/asset-response.dto.js';
import {
  SMART_SEARCH_COUNT_CAP,
  SearchFacetField,
  SearchFilter,
  SearchHistogramGranularity,
  SearchOrder,
} from 'src/dtos/search.dto.js';
import {
  AssetStatus,
  AssetType,
  AssetVisibility,
  ImageEnrichmentFilter,
  LibraryScope,
  PetObservationState,
} from 'src/enum.js';
import { deferJobAdoption } from 'src/queue/context.js';
import { publicationDatabase } from 'src/queue/transaction.js';
import { DB } from 'src/schema/index.js';
import { AssetExifTable } from 'src/schema/tables/asset-exif.table.js';
import { type ClipEmbedding, clipEmbeddingForStorage } from 'src/utils/clip-embedding.js';
import {
  anyUuid,
  hiddenContentOrOthersRules,
  searchAssetBuilder,
  searchAssetBuilderLegacy,
  searchMetadataV3Examples,
  searchRandomV3Examples,
  searchSmartV3Examples,
  searchStatisticsV3Examples,
  tagIsSuppressed,
  tokenizeForSearch,
  validLandmarkMatch,
  withExifInner,
  withHiddenContentFilter,
  withSearchOrder,
} from 'src/utils/database.js';
import { hasGoodDate } from 'src/utils/date-sanity.js';
import { favoriteFor } from 'src/utils/favorite.js';
import { libraryScopePredicate } from 'src/utils/library-scope.js';
import { isLocked, isNotLocked, isTimelineVisible } from 'src/utils/locked.js';
import { type PaginationOptions, paginationHelper } from 'src/utils/pagination.js';
import { CLOSE_MATCH_SHARE, type SearchLine } from 'src/utils/search-relevance.js';
import { WILDLIFE_KEY, type WildlifeRecord } from 'src/utils/wildlife.js';

export interface SearchAssetIdOptions {
  checksum?: Buffer;
  id?: string;
}

export interface SearchUserIdOptions {
  libraryId?: string | null;
  userIds?: string[];
  /** FL-137: server derived; the search comes from a shared-link visitor, who never sees anything trashed. */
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
  /** whose version of the people to select, required when selecting faces or people */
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
  /**
   * Optional raw text query. When present, smart search blends OCR
   * trigram similarity into the rank so text-in-image queries
   * (signs, receipts, screenshots) surface alongside CLIP matches.
   */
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

/** FL-58: matched against `viewingUserId`'s own confirmed pet observations, never anyone else's. */
export interface SearchPetOptions {
  petIds?: string[];
}

export interface SearchTagOptions {
  tagIds?: string[] | null;
}

export interface SearchAlbumOptions {
  albumIds?: string[];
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
  /**
   * The one owner whose Locked media a search may return: the viewer, in an elevated session. Server
   * derived, never client controlled. Left out, no Locked media comes back; another owner's (a
   * partner's, an album member's) never does.
   */
  lockedOwnerId?: string;
  /**
   * Leave out live-photo motion parts of Locked stills other than `lockedOwnerId`'s (FL-34). Every
   * interactive search sets it; the motion part keeps visibility `hidden` while its still is Locked.
   */
  hideLockedMotion?: boolean;
}

export type AssetSearchOptions = Omit<BaseAssetSearchOptions, 'visibility'> &
  SearchRelationOptions &
  SearchLockedOwnerOptions & { visibility?: AssetVisibility | 'not-locked'; libraryScope?: LibraryViewScope };

export type AssetSearchBuilderOptions = Omit<AssetSearchOptions, 'orderDirection'>;

export interface AssetSearchBuilderV3Options extends HiddenContentQueryOptions, SearchImageEnrichmentOptions {
  filter?: SearchFilter;
  libraryScope?: LibraryViewScope;
  /** Server-derived ownership scope. Never client-controlled. */
  userIds?: string[];
  /** whose version of the people to select, required when selecting faces or people */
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
  /**
   * Set by every interactive search (FL-34): leaves out live-photo motion parts of Locked stills
   * except those of `lockedMotion.lockedOwnerId`, the viewer when their session is elevated.
   */
  lockedMotion?: LockedVisibilityOptions;
  /**
   * FL-137: a shared-link visitor. The session carries the link creator's user id, but the visitor
   * is not the owner: nothing from the trash is theirs to see.
   */
  sharedLink?: boolean;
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

/** What ranks a smart search, and where it ends: without a line every match with an embedding is a result. */
export type SmartRankOptions = { embedding: string; query?: string; queryAssetId?: string; line?: SearchLine };

export type OcrSearchOptions = SearchDateOptions & SearchOcrOptions;

export type LargeAssetSearchOptions = AssetSearchOptions & { minFileSize?: number };

type SearchSuggestionPrivacyOptions = HiddenContentQueryOptions;

// Weighted hybrid-search bonuses subtracted from CLIP cosine distance when an
// asset's text sidecars match the smart-search query. CLIP distance is in
// [0, 2]; each bonus is in [0, weight]. Weights are tuned so a perfect text
// match shifts an asset ahead of CLIP rivals within ~0.15-0.25 of cosine
// distance, without letting text-only matches dominate visual matches.
const OCR_FUSION_WEIGHT = 0.15;
const DESCRIPTION_FUSION_WEIGHT = 0.1;
// Description-embedding boost (FL-656). Query-to-description distances are
// text-to-text CLIP distances, which sit on a much smaller scale than the
// query-to-image distance (an unrelated description is ~0.58 away, a matching
// photo ~0.85), so the two are never compared directly. Instead a description
// closer than DESCRIPTION_MATCH_MAX_DISTANCE earns a bonus that grows linearly
// to DESCRIPTION_MATCH_MAX_BONUS for an exact match. Unrelated descriptions
// earn nothing, and a photo whose visual match is more than the cap better
// always stays ahead of a described photo.
export const DESCRIPTION_MATCH_MAX_DISTANCE = 0.45;
export const DESCRIPTION_MATCH_MAX_BONUS = 0.1;
// FL-2114: the bonus that means a photo's own words name the search, so it is a result however it
// looks: most of the words in its description (0.1 for all of them), or half of them in its text.
const NAMED_BY_WORDS_BONUS = 0.08;
// FL-1393: the photos a search is measured against to learn what an unrelated photo scores for
// it. The lowest file checksums are a fixed, evenly spread sample of a library, so the same search
// gets the same answer every time. Fewer than the minimum with an embedding is too few to judge.
const UNRELATED_DISTANCE_SAMPLE = 1000;
const UNRELATED_DISTANCE_MIN_SAMPLE = 30;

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

/**
 * FL-49: who is looking and what they may be told. Facets name people and tags from the viewer's own
 * records only, and leave out what the session keeps suppressed.
 */
export interface SearchFacetOptions {
  viewerId: string;
  facets: SearchFacetField[];
  limit: number;
  /** a session that is not unlocked: these people and tags (with their descendants) are never named */
  suppressedPersonIds: string[];
  suppressedTagIds: string[];
  /** FL-58: the pet twin of `suppressedPersonIds` */
  suppressedPetIds: string[];
  /** also pick, per value, the newest matching asset by capture time (Explore's card covers) */
  covers?: boolean;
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

type MatchedAssets = SelectQueryBuilder<DB, 'asset', any>;

/** How many items a tag's cover shows. */
const TAG_COVER_ASSETS = 4;

/** ponytail: cover candidates per landmark; places sharing photos past this many may repeat a cover. */
const LANDMARK_COVER_CANDIDATES = 12;

const asUuidLiteral = (id: string) => sql`${id}::uuid`;

const trimmed = (column: string) => sql`nullif(trim(${sql.ref(column)}), '')`;

/**
 * How well a landmark labels a photo taken at it: a specific spot before the wide area around it
 * (Disneyland before its resort), and among specific spots the most famous (the Parthenon before the
 * lesser temples within reach of the same photo).
 */
const mostSpecificLandmark = sql`(landmark."radiusM" > ${LANDMARK_WIDE_RADIUS_M}), landmark.rank desc, landmark."radiusM", landmark.id`;

/**
 * How well an item covers a landmark (FL-395): scored by Best Photos first, then landscape (the same test as
 * the apps' `isPortrait`, an aspect ratio under 0.9; unknown sizes count as landscape), then the best score,
 * then the latest.
 */
const bestCover = sql`asset_best_photo_score.score is not null desc,
  coalesce(matched.width::float / nullif(matched.height, 0), 1.5) >= 0.9 desc,
  asset_best_photo_score.score desc nulls last,
  matched."localDateTime" desc,
  matched."assetId"`;

@Injectable()
export class SearchRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {
    this.db = publicationDatabase(this.db);
  }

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
    if (!z.int().min(1).max(1000).safeParse(pagination.size).success) {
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
   * FL-1655: the ranked page of a smart search. The nearest `SMART_SEARCH_COUNT_CAP` matches by how
   * they look are picked first, ordered by the plain embedding distance so `clip_index` can serve
   * them; only those get the bonuses for their own words (`smartSearchOrder`) and are paged. Ordering
   * every match by the blended score instead scored, and looked up the words of, every photo in the
   * library on each search.
   *
   * ponytail: a photo outside the nearest thousand by look is not a result, however well its words
   * match. Add text candidates (the trigram indexes on OCR text and description) if that is missed.
   */
  private async rankSmartSearch<O extends object>(
    trx: Kysely<DB>,
    matched: SelectQueryBuilder<DB, any, O>,
    options: SmartRankOptions,
    { take, skip }: { take: number; skip: number },
  ) {
    const matches = await this.smartMatches(trx, matched, options, SMART_SEARCH_COUNT_CAP);
    const items = await matches
      .selectAll('ranked')
      .orderBy(sql.ref('ranked.searchDistance'))
      .orderBy(sql.ref('ranked.id'), 'asc')
      .limit(take + 1)
      .offset(skip)
      .execute();
    // the generic row type does not survive the trip through the CTE
    return paginationHelper(items as unknown as Array<O & { visualDistance: number; searchDistance: number }>, take);
  }

  /** The candidates of a smart search with what each is ranked by, down to its line (`SearchLine`) when it has one. */
  private async smartMatches<O extends object>(
    trx: Kysely<DB>,
    matched: SelectQueryBuilder<DB, any, O>,
    options: SmartRankOptions,
    candidates: number,
  ) {
    await sql`set local hnsw.ef_search = 100`.execute(trx);
    // keeps reading the index until the candidates are found, however many the filters turn away;
    // the candidates are sorted again by the caller, so the index need not return them in strict order
    await sql`set local hnsw.iterative_scan = relaxed_order`.execute(trx);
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
        // the words are compared once for each candidate, however often the line asks for the result
        (cte) => cte('ranked').materialized(),
        (qb) =>
          qb.selectFrom('candidate').selectAll('candidate').select(this.smartSearchOrder(options).as('searchDistance')),
      )
      .selectFrom('ranked')
      .$if(!!line, (qb) => qb.where(this.withinLine(line!, queryAssetId, !!options.query)));
  }

  /** FL-2114: the results a `SearchLine` keeps, and for typed words those whose own words name them. */
  private withinLine(line: SearchLine, queryAssetId: string | undefined, words: boolean) {
    // a photo is not the photo most similar to itself
    const best = sql`(
      select min("visualDistance") from candidate
      ${queryAssetId ? sql`where candidate.id != ${queryAssetId}::uuid` : sql``}
    )`;
    const share = sql.lit(CLOSE_MATCH_SHARE);
    const limit = sql`greatest(
      ${line.atLeast}::float8,
      ${best} * (1 - ${share}) + ${line.unrelated}::float8 * ${share}
    )`;
    const looks =
      line.bestUnder === undefined
        ? sql`ranked."searchDistance" <= ${limit}`
        : sql`(${best} < ${line.bestUnder}::float8 and ranked."searchDistance" <= ${limit})`;
    return words
      ? sql<boolean>`(${looks} or ranked."visualDistance" - ranked."searchDistance" >= ${sql.lit(NAMED_BY_WORDS_BONUS)})`
      : sql<boolean>`${looks}`;
  }

  /**
   * FL-1393: what an unrelated photo scores for a search: the distance that nine in ten of a fixed
   * sample of the person's library are within. Null when too few of them have an embedding. The
   * ninetieth percentile rather than the middle, so a library that is mostly the thing searched
   * for (a holiday of lakes, searched for "lake") still has unrelated photos to measure against.
   * `hidden` leaves out what the person hides from themselves before the sample is taken (FL-2114).
   */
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

  /**
   * FL-1970: how close the nearest photo of the person's library looks to a search, over the same
   * photos `getUnrelatedSearchDistance` measures. Null when none has an embedding. The index returns
   * its nearest few slightly out of order, so the closest of them is taken. `hidden` leaves out what
   * the person hides from themselves, so it never shapes what they see (FL-2114).
   */
  @GenerateSql({ params: [DummyValue.VECTOR, [DummyValue.UUID]] })
  getNearestSearchDistance(
    embedding: string,
    userIds: string[],
    libraryScope: LibraryViewScope = LibraryScope.Personal,
    hidden: HiddenContentQueryOptions = {},
  ): Promise<number | null> {
    return this.db.transaction().execute(async (trx) => {
      await sql`set local hnsw.ef_search = 100`.execute(trx);
      await sql`set local hnsw.iterative_scan = relaxed_order`.execute(trx);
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

  @GenerateSql({
    params: [DummyValue.UUID],
  })
  async getEmbedding(assetId: string) {
    return this.db.selectFrom('smart_search').selectAll().where('assetId', '=', assetId).executeTakeFirst();
  }

  /* ---------------- FL-1002 wildlife ---------------- */

  /** Up to `limit` visual-search embeddings after `afterAssetId`, in id order, of photos not in the trash. */
  getEmbeddingPage(afterAssetId: string | null, limit: number) {
    return this.db
      .selectFrom('smart_search')
      .innerJoin('asset', 'asset.id', 'smart_search.assetId')
      .select(['smart_search.assetId', 'smart_search.embedding'])
      .where('asset.deletedAt', 'is', null)
      .$if(!!afterAssetId, (qb) => qb.where('smart_search.assetId', '>', afterAssetId!))
      .orderBy('smart_search.assetId')
      .limit(limit)
      .execute();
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

  /**
   * The owner's named photos in Photos: never Locked, hidden by the session (Locked people, pets and tags), in
   * the trash, hidden, or Boards-only; `groups` limits automatic names to the groups being named while keeping
   * user-chosen names.
   */
  private ownWildlife(ownerId: string, hidden: HiddenContentQueryOptions, groups?: string[]) {
    return this.db
      .selectFrom('asset_metadata')
      .innerJoin('asset', 'asset.id', 'asset_metadata.assetId')
      .where('asset_metadata.key', '=', WILDLIFE_KEY)
      .where(sql<boolean>`asset_metadata.value->>'name' is not null`)
      .$if(!!groups, (qb) =>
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

  /** Each wildlife name among the owner's photos, most photos first. */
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
      .$if(!!options.name, (qb) =>
        qb.where(sql<boolean>`lower(asset_metadata.value->>'name') = lower(${options.name})`),
      )
      .$if(!!options.group, (qb) => qb.where(sql<boolean>`asset_metadata.value->>'group' = ${options.group}`));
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

  /** The wildlife record of each of these photos that has one. */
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

  /**
   * Write (or, with null, remove) Frameleaf's own name for a photo. Checked in the same statement, so a name the
   * owner chose or removed a moment ago is never overwritten.
   */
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
    if (!z.int().min(1).max(1000).safeParse(numResults).success) {
      throw new Error(`Invalid value for 'numResults': ${numResults}`);
    }

    return this.db.transaction().execute(async (trx) => {
      await sql`set local hnsw.ef_search = 100`.execute(trx);
      // keeps reading the index until enough matches pass the filters; candidates are materialized and
      // re-sorted by exact distance below so relaxed_order never returns faces out of distance order
      await sql`set local hnsw.iterative_scan = relaxed_order`.execute(trx);
      return await trx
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
              .$if(!!hasPerson, (qb) => qb.where('asset_face.personGroupId', 'is not', null))
              .$if(!!minBirthDate, (qb) =>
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
        // `+ 0` prevents PostgreSQL 17+ from eliding the outer sort against the relaxed_order index scan.
        .orderBy(sql`cte.distance + 0`)
        .execute();
    });
  }

  async findGalleryFaces(ownerId: string, assetIds: string[], embedding: string, maxDistance: number) {
    if (assetIds.length === 0) return [];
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
          // kysely doesn't support trigram %>> or <->>> operators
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

  /**
   * FL-1027: cities whose name in `lang` matches any of `spellings`, closest first, by the same trigram rule as
   * `searchPlaces`. An empty table (no pack yet) finds nothing.
   */
  // ponytail: scans one language's names (about 7,000 rows) per search; add a trigram index if that ever shows up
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

  /**
   * FL-49: the pet twin of `PersonRepository.getByName`, for Ask Search. The same trigram rule and
   * order (word similarity 0.5, closest first), over the owner's own, not hidden pets only, and only a
   * pet with at least one confirmed photo the caller may see (timeline, not trashed, not hidden
   * content), so a suppressed pet never resolves in a session that is not unlocked.
   *
   * Like the pet repository it reads, it carries no `@GenerateSql` example and adds no snapshot.
   */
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
        const base = qb
          .selectFrom('asset_exif')
          .select(['city', 'assetId'])
          .innerJoin('asset', 'asset.id', 'asset_exif.assetId')
          .where('asset.ownerId', '=', anyUuid(userIds))
          .where(isTimelineVisible('asset', options.revealLockedOwnerId))
          .where(libraryScopePredicate(LibraryScope.Personal))
          .where('asset.type', '=', AssetType.Image)
          .where('asset.deletedAt', 'is', null)
          .$call((qb) => withHiddenContentFilter(qb, options))
          .orderBy('city')
          .limit(1);

        const recursive = qb
          .selectFrom('cte')
          .select(['l.city', 'l.assetId'])
          .innerJoinLateral(
            (qb) =>
              qb
                .selectFrom('asset_exif')
                .select(['city', 'assetId'])
                .innerJoin('asset', 'asset.id', 'asset_exif.assetId')
                .where('asset.ownerId', '=', anyUuid(userIds))
                .where(isTimelineVisible('asset', options.revealLockedOwnerId))
                .where(libraryScopePredicate(LibraryScope.Personal))
                .where('asset.type', '=', AssetType.Image)
                .where('asset.deletedAt', 'is', null)
                .$call((qb) => withHiddenContentFilter(qb, options))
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

  /**
   * Media per city for the places page (FL-51): the same owners and privacy rules as `getAssetsByCity`
   * (timeline-visible, not Locked, hidden content filtered), but counting photos and videos, so a city
   * with only videos has a count here and no entry in `getAssetsByCity`, which lists photos only.
   */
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

  /**
   * Landmarks the viewer has media at (FL-353), with the same owners and privacy rules as
   * `getCityAssetCounts`. Region names come only from recorded matches: a distant depiction must not
   * move the landmark to the place the photo was taken.
   *
   * The cover is the best item taken there (FL-395), by the score the Best Photos list ranks by: scored
   * items first, a landscape one before a portrait one (it fronts a wide card), then the highest score, then
   * the latest. Unscored items fall back to the latest. Only the items counted here are candidates, so an
   * archived, hidden, Locked or trashed item never covers a landmark.
   *
   * Around a famous site a photo matches every minor monument within reach of it, so a landmark is listed
   * only when it is the best label for at least one item, or is a wide area (a park, a resort) that
   * contains items. Its count is still every item taken there.
   */
  @GenerateSql({ params: [[DummyValue.UUID]] })
  getVisitedLandmarks(userIds: string[], options: SearchSuggestionPrivacyOptions = {}) {
    return this.db.transaction().execute(async (trx) => {
      // The cover's order would otherwise be sorted in with every joined column: 300 MB on disk for two million items.
      await sql`set local enable_presorted_aggregate = off`.execute(trx);
      return trx
        .with('matched', (qb) =>
          qb
            .selectFrom('asset_landmark')
            .innerJoin('landmark', 'landmark.id', 'asset_landmark.landmarkId')
            .innerJoin('asset', 'asset.id', 'asset_landmark.assetId')
            .where(validLandmarkMatch())
            .select(['asset_landmark.assetId', 'asset_landmark.landmarkId', 'asset_landmark.inference'])
            // read here, where the item is joined for the privacy rules anyway, not by a second pass over every item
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
        .selectFrom('matched')
        .innerJoin('landmark', 'landmark.id', 'matched.landmarkId')
        .innerJoin('asset_exif', 'asset_exif.assetId', 'matched.assetId')
        .leftJoin('asset_best_photo_score', 'asset_best_photo_score.assetId', 'matched.assetId')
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
          eb.fn.min('matched.localDateTime').as('firstTakenAt'),
          eb.fn.max('matched.localDateTime').as('lastTakenAt'),
          // the best few, so the service can give overlapping places (a resort and its park) different covers
          sql<
            string[]
          >`(array_agg(matched."assetId" order by ${bestCover}))[1:${sql.lit(LANDMARK_COVER_CANDIDATES)}]`.as(
            'coverAssetIds',
          ),
          sql<
            string | null
          >`mode() within group (order by asset_exif.city) filter (where matched.inference is null)`.as('city'),
          sql<
            string | null
          >`mode() within group (order by asset_exif.state) filter (where matched.inference is null)`.as('state'),
          sql<
            string | null
          >`mode() within group (order by asset_exif.country) filter (where matched.inference is null)`.as('country'),
        ])
        .groupBy('landmark.id')
        .having(sql<boolean>`bool_or(matched.position = 1) or landmark."radiusM" > ${LANDMARK_WIDE_RADIUS_M}`)
        .orderBy('assetCount', 'desc')
        .orderBy('landmark.id')
        .execute();
    });
  }

  /** Recorded locations first, then labelled inferences about nearby photos or the scene. */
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

  /**
   * FL-2056: give up to `limit` search vectors stored without a producer key (this server's own AI before 1.3.11)
   * `modelKey`. Returns how many were keyed; 0 once none are left.
   */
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

  async getCountries(userIds: string[], options: SearchSuggestionPrivacyOptions = {}): Promise<string[]> {
    const res = await this.getExifField('country', userIds, options).execute();
    return res.map((row) => row.country!);
  }

  @GenerateSql({ params: [[DummyValue.UUID], DummyValue.STRING] })
  async getStates(
    userIds: string[],
    { country, ...options }: GetStatesOptions & SearchSuggestionPrivacyOptions,
  ): Promise<string[]> {
    const res = await this.getExifField('state', userIds, options)
      .$if(!!country, (qb) => qb.where('country', '=', country!))
      .execute();

    return res.map((row) => row.state!);
  }

  @GenerateSql({ params: [[DummyValue.UUID], DummyValue.STRING, DummyValue.STRING] })
  async getCities(
    userIds: string[],
    { country, state, ...options }: GetCitiesOptions & SearchSuggestionPrivacyOptions,
  ): Promise<string[]> {
    const res = await this.getExifField('city', userIds, options)
      .$if(!!country, (qb) => qb.where('country', '=', country!))
      .$if(!!state, (qb) => qb.where('state', '=', state!))
      .execute();

    return res.map((row) => row.city!);
  }

  @GenerateSql({ params: [[DummyValue.UUID], DummyValue.STRING, DummyValue.STRING] })
  async getCameraMakes(
    userIds: string[],
    { model, lensModel, ...options }: GetCameraMakesOptions & SearchSuggestionPrivacyOptions,
  ): Promise<string[]> {
    const res = await this.getExifField('make', userIds, options)
      .$if(!!model, (qb) => qb.where('model', '=', model!))
      .$if(!!lensModel, (qb) => qb.where('lensModel', '=', lensModel!))
      .execute();

    return res.map((row) => row.make!);
  }

  @GenerateSql({ params: [[DummyValue.UUID], DummyValue.STRING, DummyValue.STRING] })
  async getCameraModels(
    userIds: string[],
    { make, lensModel, ...options }: GetCameraModelsOptions & SearchSuggestionPrivacyOptions,
  ): Promise<string[]> {
    const res = await this.getExifField('model', userIds, options)
      .$if(!!make, (qb) => qb.where('make', '=', make!))
      .$if(!!lensModel, (qb) => qb.where('lensModel', '=', lensModel!))
      .execute();

    return res.map((row) => row.model!);
  }

  @GenerateSql({ params: [[DummyValue.UUID], DummyValue.STRING] })
  async getCameraLensModels(
    userIds: string[],
    { make, model, ...options }: GetCameraLensModelsOptions & SearchSuggestionPrivacyOptions,
  ): Promise<string[]> {
    const res = await this.getExifField('lensModel', userIds, options)
      .$if(!!make, (qb) => qb.where('make', '=', make!))
      .$if(!!model, (qb) => qb.where('model', '=', model!))
      .execute();

    return res.map((row) => row.lensModel!);
  }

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

  // TODO(v4): drop the V3 suffix once the legacy methods are removed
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

  // TODO(v4): drop the V3 suffix once the legacy methods are removed
  @GenerateSql(...searchSmartV3Examples)
  searchSmartV3(
    pagination: PaginationOptions,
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
          { take: pagination.take, skip: pagination.skip ?? 0 },
        ),
      );
  }

  // TODO(v4): drop the V3 suffix once the legacy methods are removed
  @GenerateSql(...searchStatisticsV3Examples)
  searchStatisticsV3(options: AssetSearchBuilderV3Options, scope: AssetSearchScope) {
    return searchAssetBuilder(this.db, options, scope)
      .select((qb) => qb.fn.countAll<number>().as('total'))
      .executeTakeFirstOrThrow();
  }

  /** FL-49: facet counts for a legacy (flat) search body */
  @GenerateSql({ params: [legacySearchExample, facetExample] })
  searchFacets(options: AssetSearchOptions, facets: SearchFacetOptions): Promise<SearchFacetResult> {
    return this.facetsOf(searchAssetBuilderLegacy(this.db, options), facets);
  }

  /** FL-49: facet counts for a structured search body */
  @GenerateSql({ params: [{ filter: { isFavorite: { eq: true } } }, v3ScopeExample, facetExample] })
  searchFacetsV3(
    options: AssetSearchBuilderV3Options,
    scope: AssetSearchScope,
    facets: SearchFacetOptions,
  ): Promise<SearchFacetResult> {
    return this.facetsOf(searchAssetBuilder(this.db, options, scope) as MatchedAssets, facets);
  }

  /**
   * FL-46: every tag of the viewer's that the matched assets carry, with how many carry exactly that
   * tag (`count`) and how many carry it or any tag under it (`total`, the tag filter's own closure
   * semantics). Unlike the tags facet there is no limit, since the Tags browser counts every row of
   * its tree. A suppressed tag, and every tag under one, is left out.
   *
   * Each tag also gets what its card shows of the `total` items: the newest few by capture time for a
   * cover, and the first and last capture day, read as an album's start and end dates are. FL-1410: a
   * date that cannot be right (`utils/date-sanity.ts`) is left out of that range; a tag whose every date
   * is one keeps the range it had, since the response always carries both dates.
   */
  async searchTagStatistics(
    options: AssetSearchOptions,
    { viewerId, suppressedTagIds }: { viewerId: string; suppressedTagIds: string[] },
  ): Promise<TagStatisticsRow[]> {
    const matched = searchAssetBuilderLegacy(this.db, options);
    // An item reaches a tag once for each of the tag's subtags it carries (and once directly, the
    // `direct` row). Those rows are peers in the tag's newest-first order, so one sort ranks the
    // items (`rank`) and marks one row of each (`first`: `rank()` is the row number a group of peers
    // starts at) for the total and the cover. The dates are the album's `min(day)` and `max(day)`,
    // taken as the day of the earliest and latest capture so the day is worked out once per tag.
    const { rows } = await sql<{
      tagId: string;
      count: string;
      total: string;
      coverAssetIds: string[] | null;
      startDate: Date;
      endDate: Date;
    }>`
      with matched as materialized (${matched.select(['asset.id', 'asset.localDateTime', hasGoodDate().as('goodDate')])}),
      ranked as (
        select t.id as "tagId", m.id as "assetId", m."localDateTime", m."goodDate", (ta."tagId" = t.id) as direct,
          dense_rank() over newest as rank,
          (row_number() over newest = rank() over newest) as first
        from matched m
        inner join tag_asset ta on ta."assetId" = m.id
        inner join tag_closure tc on tc.id_descendant = ta."tagId"
        inner join tag t on t.id = tc.id_ancestor and t."userId" = ${asUuidLiteral(viewerId)}
        where ${suppressedTagIds.length > 0 ? sql`not ${tagIsSuppressed(sql.ref('t.id'), suppressedTagIds)}` : sql`true`}
        window newest as (partition by t.id order by m."localDateTime" desc, m.id asc)
      )
      select r."tagId"::text as "tagId",
        count(*) filter (where r.direct) as count,
        count(*) filter (where r.first) as total,
        array_agg(r."assetId"::text order by r.rank) filter (
          where r.first and r.rank <= ${sql.lit(TAG_COVER_ASSETS)}
        ) as "coverAssetIds",
        (coalesce(min(r."localDateTime") filter (where r."goodDate"), min(r."localDateTime")) at time zone 'UTC')::date
          as "startDate",
        (coalesce(max(r."localDateTime") filter (where r."goodDate"), max(r."localDateTime")) at time zone 'UTC')::date
          as "endDate"
      from ranked r
      group by r."tagId"
      order by r."tagId"
    `.execute(this.db);
    return rows.map((row) => ({
      tagId: row.tagId,
      count: Number(row.count),
      total: Number(row.total),
      coverAssetIds: row.coverAssetIds ?? [],
      startDate: row.startDate,
      endDate: row.endDate,
    }));
  }

  /** FL-49: matches per local capture day, month or year for a legacy (flat) search body */
  @GenerateSql({ params: [legacySearchExample, SearchHistogramGranularity.Month] })
  searchHistogram(options: AssetSearchOptions, granularity: SearchHistogramGranularity) {
    return this.histogramOf(searchAssetBuilderLegacy(this.db, options), granularity);
  }

  /** FL-49: matches per local capture day, month or year for a structured search body */
  @GenerateSql({ params: [{}, v3ScopeExample, SearchHistogramGranularity.Day] })
  searchHistogramV3(
    options: AssetSearchBuilderV3Options,
    scope: AssetSearchScope,
    granularity: SearchHistogramGranularity,
  ) {
    return this.histogramOf(searchAssetBuilder(this.db, options, scope) as MatchedAssets, granularity);
  }

  /**
   * FL-49: how many results smart search has for a legacy (flat) body, up to the cap: the same
   * candidates and the same line (FL-2114) as the search itself.
   */
  @GenerateSql({ params: [legacySearchExample, smartRankExample] })
  searchSmartCount(options: AssetSearchOptions, rank: SmartRankOptions) {
    return this.db
      .transaction()
      .execute((trx) => this.countSmartMatches(trx, searchAssetBuilderLegacy(trx, options), rank));
  }

  /** FL-49: the structured twin of `searchSmartCount` */
  @GenerateSql({ params: [{}, v3ScopeExample, smartRankExample] })
  searchSmartCountV3(options: AssetSearchBuilderV3Options, scope: AssetSearchScope, rank: SmartRankOptions) {
    return this.db
      .transaction()
      .execute((trx) =>
        this.countSmartMatches(trx, searchAssetBuilder(trx, options, scope) as unknown as MatchedAssets, rank),
      );
  }

  private async countSmartMatches(trx: Kysely<DB>, matched: SelectQueryBuilder<DB, any, any>, rank: SmartRankOptions) {
    const count = async (candidates: number) => {
      const matches = await this.smartMatches(trx, matched.select('asset.id'), rank, candidates);
      const { total } = await matches.select((eb) => eb.fn.countAll<string>().as('total')).executeTakeFirstOrThrow();
      return Number(total);
    };
    // the candidates the results are paged from; only when all of them match can there be more
    const total = await count(SMART_SEARCH_COUNT_CAP);
    return { total, capped: total === SMART_SEARCH_COUNT_CAP && (await count(SMART_SEARCH_COUNT_CAP + 1)) > total };
  }

  private async histogramOf(matched: MatchedAssets, granularity: SearchHistogramGranularity) {
    const unit = sql.lit({ day: 'day', month: 'month', year: 'year' }[granularity]);
    const { rows } = await sql<{ date: string; count: string }>`
      with matched as (${matched.select('asset.localDateTime')})
      select
        to_char(date_trunc(${unit}, matched."localDateTime" at time zone 'UTC'), 'YYYY-MM-DD') as date,
        count(*) as count
      from matched
      group by 1
      order by 1
    `.execute(this.db);
    return rows.map((row): SearchHistogramRow => ({ date: row.date, count: Number(row.count) }));
  }

  private async facetsOf(matched: MatchedAssets, options: SearchFacetOptions): Promise<SearchFacetResult> {
    const wanted = new Set(options.facets);
    const viewer = asUuidLiteral(options.viewerId);
    // Explore's covers: the newest match per value, from the same matched set as the count. The max of a
    // binary "time + id" key is the same pick as ordering by both, without sorting every row: the
    // timestamp's own 8 bytes with the sign bit flipped (so earlier sorts first, infinities included)
    // then the uuid's 16. FL-1335: a text key from to_char cost a third of Explore's facet request.
    // Computed once per matched asset so every facet branch aggregates max(m."coverKey") directly.
    const coverKeyExpr = sql<Buffer>`set_byte(timestamptz_send(asset."fileCreatedAt"), 0, get_byte(timestamptz_send(asset."fileCreatedAt"), 0) # 128) || uuid_send(asset.id)`;
    const cover = options.covers ? sql`max(m."coverKey")` : sql`null::bytea`;

    const exifFacetFields: SearchFacetField[] = [
      SearchFacetField.Rating,
      SearchFacetField.City,
      SearchFacetField.Country,
      SearchFacetField.Make,
      SearchFacetField.Model,
      SearchFacetField.LensModel,
      SearchFacetField.MediaKinds,
    ];
    const requestedExifCount = exifFacetFields.filter((field) => wanted.has(field)).length;
    const useSharedExifCte = requestedExifCount > 1;

    const exifSelectColumns: RawBuilder<unknown>[] = [];
    if (useSharedExifCte) {
      if (options.covers) exifSelectColumns.push(sql`m."coverKey"`);
      if (wanted.has(SearchFacetField.Rating)) exifSelectColumns.push(sql`e.rating`);
      if (wanted.has(SearchFacetField.City)) exifSelectColumns.push(sql`${trimmed('e.city')} as city`);
      if (wanted.has(SearchFacetField.Country)) exifSelectColumns.push(sql`${trimmed('e.country')} as country`);
      if (wanted.has(SearchFacetField.Make)) exifSelectColumns.push(sql`${trimmed('e.make')} as make`);
      if (wanted.has(SearchFacetField.Model)) exifSelectColumns.push(sql`${trimmed('e.model')} as model`);
      if (wanted.has(SearchFacetField.LensModel)) {
        exifSelectColumns.push(sql`${trimmed('e.lensModel')} as "lensModel"`);
      }
      if (wanted.has(SearchFacetField.MediaKinds)) exifSelectColumns.push(sql`e."mediaKinds"`);
    }
    const exifJoin = wanted.has(SearchFacetField.Rating) ? sql`left join` : sql`inner join`;
    const matchedExifCte = useSharedExifCte
      ? sql`, matched_exif as materialized (
          select ${sql.join(exifSelectColumns, sql`, `)}
          from matched m
          ${exifJoin} asset_exif e on e."assetId" = m.id
        )`
      : sql``;

    const exifFacet = (field: SearchFacetField, column: string) =>
      useSharedExifCte
        ? sql`select ${field}::text as field, ${sql.ref(`m.${column}`)} as value, null::text as label, count(*) as count,
            ${cover} as cover
          from matched_exif m
          where ${sql.ref(`m.${column}`)} is not null
          group by 2`
        : sql`select ${field}::text as field, ${trimmed(`e.${column}`)} as value, null::text as label, count(*) as count,
            ${cover} as cover
          from matched m
          inner join asset_exif e on e."assetId" = m.id
          where ${trimmed(`e.${column}`)} is not null
          group by 2`;

    const parts: Array<[SearchFacetField, RawBuilder<unknown>]> = [
      [
        SearchFacetField.Type,
        sql`select ${SearchFacetField.Type}::text as field, m.type::text as value, null::text as label, count(*) as count,
            ${cover} as cover
          from matched m group by 2`,
      ],
      [
        SearchFacetField.IsFavorite,
        // favourites are personal: a partner's favourite is not the viewer's
        sql`select ${SearchFacetField.IsFavorite}::text as field,
            (${favoriteFor(options.viewerId, 'm')})::text as value, null::text as label, count(*) as count,
            ${cover} as cover
          from matched m group by 2`,
      ],
      [
        SearchFacetField.Rating,
        useSharedExifCte
          ? sql`select ${SearchFacetField.Rating}::text as field,
              case when m.rating between 1 and 5 then m.rating::text else 'unrated' end as value,
              null::text as label, count(*) as count, ${cover} as cover
            from matched_exif m group by 2`
          : sql`select ${SearchFacetField.Rating}::text as field,
              case when e.rating between 1 and 5 then e.rating::text else 'unrated' end as value,
              null::text as label, count(*) as count, ${cover} as cover
            from matched m left join asset_exif e on e."assetId" = m.id group by 2`,
      ],
      [SearchFacetField.City, exifFacet(SearchFacetField.City, 'city')],
      [SearchFacetField.Country, exifFacet(SearchFacetField.Country, 'country')],
      [SearchFacetField.Make, exifFacet(SearchFacetField.Make, 'make')],
      [SearchFacetField.Model, exifFacet(SearchFacetField.Model, 'model')],
      [SearchFacetField.LensModel, exifFacet(SearchFacetField.LensModel, 'lensModel')],
      [
        SearchFacetField.MediaKinds,
        // FL-1284: an asset counts once under each capture kind it has
        useSharedExifCte
          ? sql`select ${SearchFacetField.MediaKinds}::text as field, k.kind::text as value, null::text as label,
              count(*) as count, ${cover} as cover
            from matched_exif m
            cross join lateral unnest(m."mediaKinds") as k(kind)
            where cardinality(m."mediaKinds") > 0
            group by 2`
          : sql`select ${SearchFacetField.MediaKinds}::text as field, k.kind::text as value, null::text as label,
              count(*) as count, ${cover} as cover
            from matched m
            inner join asset_exif e on e."assetId" = m.id
            cross join lateral unnest(e."mediaKinds") as k(kind)
            where cardinality(e."mediaKinds") > 0
            group by 2`,
      ],
      [
        SearchFacetField.People,
        // An asset counts once per person even with two of their faces in it: the pairs are made
        // distinct first (a hash, where count(distinct) sorts every face row and spills to disk)
        sql`select ${SearchFacetField.People}::text as field, m."personGroupId"::text as value,
            max(nullif(p.name, '')) as label, count(*) as count, ${cover} as cover
          from (
            select distinct f."personGroupId", m.id${options.covers ? sql`, m."coverKey"` : sql``}
            from matched m
            inner join asset_face f on f."assetId" = m.id and f."deletedAt" is null and f."isVisible" is true
          ) m
          inner join person p on p."personGroupId" = m."personGroupId" and p."ownerId" = ${viewer} and not p."isHidden"
          where ${
            options.suppressedPersonIds.length > 0
              ? sql`not (m."personGroupId" = ${anyUuid(options.suppressedPersonIds)})`
              : sql`true`
          }
          group by m."personGroupId"`,
      ],
      [
        SearchFacetField.Tags,
        // a tag counts the assets tagged with it or with any tag under it, as the tag filter matches;
        // an asset reaches an ancestor once per tag under it, so the pairs are made distinct first
        sql`select ${SearchFacetField.Tags}::text as field, t.id::text as value, max(t.value) as label,
            count(*) as count, ${cover} as cover
          from (
            select distinct tc.id_ancestor as "tagId", m.id${options.covers ? sql`, m."coverKey"` : sql``}
            from matched m
            inner join tag_asset ta on ta."assetId" = m.id
            inner join tag_closure tc on tc.id_descendant = ta."tagId"
          ) m
          inner join tag t on t.id = m."tagId" and t."userId" = ${viewer}
          where ${options.suppressedTagIds.length > 0 ? sql`not ${tagIsSuppressed(sql.ref('t.id'), options.suppressedTagIds)}` : sql`true`}
          group by t.id`,
      ],
      [
        SearchFacetField.Pets,
        // FL-58: the viewer's confirmed observations of their own pets, exactly as the petIds filter matches
        sql`select ${SearchFacetField.Pets}::text as field, pet.id::text as value,
            max(nullif(pet.name, '')) as label, count(distinct m.id) as count, ${cover} as cover
          from matched m
          inner join pet_observation po on po."assetId" = m.id and po.state = ${PetObservationState.Confirmed}
          inner join pet on pet.id = po."petId" and pet."ownerId" = ${viewer} and not pet."isHidden"
          where ${options.suppressedPetIds.length > 0 ? sql`not (pet.id = ${anyUuid(options.suppressedPetIds)})` : sql`true`}
          group by pet.id`,
      ],
    ];

    const selected = parts.filter(([field]) => wanted.has(field)).map(([, query]) => query);
    // the total comes from the same matched set in the same statement, so it never needs its own scan
    const total = sql`select 'total'::text as field, null::text as value, null::text as label, count(*) as count,
      null::bytea as cover
      from matched`;

    const matchedSelection = matched
      .select(['asset.id', 'asset.ownerId', 'asset.type', 'asset.isFavorite'])
      .$if(!!options.covers, (qb) => qb.select(coverKeyExpr.as('coverKey')));

    const { rows } = await sql<{
      field: SearchFacetField | 'total';
      value: string;
      label: string | null;
      count: string;
      cover: string | null;
    }>`
      with matched as materialized (${matchedSelection})${matchedExifCte},
      facet_rows as (${sql.join([...selected, total], sql` union all `)}),
      ranked as (
        select *, row_number() over (partition by field order by count desc, value asc) as rank
        from facet_rows
      )
      select field, value, label, count, encode(substring(cover from 9), 'hex')::uuid::text as cover
      from ranked where rank <= ${options.limit} order by field, rank
    `.execute(this.db);
    return {
      total: Number(rows.find((row) => row.field === 'total')?.count ?? 0),
      rows: rows
        .filter((row): row is typeof row & { field: SearchFacetField } => row.field !== 'total')
        .map(({ cover, ...row }) => ({ ...row, count: Number(row.count), coverAssetId: cover })),
    };
  }

  /**
   * What a candidate of `rankSmartSearch` is ranked by: how far it looks from the search (its
   * `visualDistance`), less bounded bonuses for its own words.
   */
  private smartSearchOrder(options: { embedding: string; query?: string }) {
    const text = options.query?.trim();
    const fusionText = text ? tokenizeForSearch(text).join(' ') : null;
    // CLIP cosine distance is the primary signal. When a raw text query is
    // available, subtract bounded trigram-similarity bonuses from text
    // sidecars (OCR + description) so text-aware matches surface alongside
    // visual matches.
    // <=> returns [0, 2]; (1 - <->>>) returns [0, 1] when the sidecar row
    // exists, NULL otherwise.
    // Visual distance minus a capped bonus for a close description match (see
    // DESCRIPTION_MATCH_MAX_DISTANCE). No description embedding yet means no
    // bonus.
    const blendedClipDistance = sql<number>`(
      candidate."visualDistance"
      - ${DESCRIPTION_MATCH_MAX_BONUS / DESCRIPTION_MATCH_MAX_DISTANCE} * coalesce(
          greatest(
            0,
            ${DESCRIPTION_MATCH_MAX_DISTANCE}
              - (select embedding <=> ${options.embedding} from smart_search_description where "assetId" = candidate.id)
          ),
          0
        )
    )`;
    const orderExpr = fusionText
      ? sql<number>`
        ${blendedClipDistance}
        - ${OCR_FUSION_WEIGHT} * coalesce(
            1 - least(
              f_unaccent((select text from ocr_search where "assetId" = candidate.id)) <->>> f_unaccent(${fusionText}),
              f_unaccent((select "searchText" from asset_print_back where "frontAssetId" = candidate.id)) <->>> f_unaccent(${fusionText})
            ),
            0
          )
        - ${DESCRIPTION_FUSION_WEIGHT} * coalesce(
            1 - (f_unaccent((select description from asset_exif where "assetId" = candidate.id)) <->>> f_unaccent(${fusionText})),
            0
          )
        `
      : blendedClipDistance;
    return orderExpr;
  }

  private getExifField(
    field: 'city' | 'state' | 'country' | 'make' | 'model' | 'lensModel',
    userIds: string[],
    options: SearchSuggestionPrivacyOptions = {},
  ) {
    return this.db
      .selectFrom('asset_exif')
      .select(field)
      .distinctOn(field)
      .innerJoin('asset', 'asset.id', 'asset_exif.assetId')
      .where('ownerId', '=', anyUuid(userIds))
      .where(isTimelineVisible('asset', options.revealLockedOwnerId))
      .where(libraryScopePredicate(LibraryScope.Personal))
      .where('deletedAt', 'is', null)
      .$call((qb) => withHiddenContentFilter(qb, options))
      .where(field, 'is not', null)
      .where(field, '!=', '');
  }
}
