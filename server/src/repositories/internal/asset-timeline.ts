import { type ExpressionBuilder, type Kysely, type RawBuilder, type SelectQueryBuilder, sql } from 'kysely';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { SearchFilter } from 'src/dtos/search.dto.js';
import type { DB } from 'src/schema/index.js';
import type { AlbumFolderView } from 'src/utils/album-folders.js';
import {
  AssetLockReason,
  AssetOrder,
  AssetOrderBy,
  AssetStatus,
  AssetType,
  AssetVisibility,
  ImageEnrichmentFilter,
  LibraryScope,
  LibraryViewScope,
  PetObservationState,
  TimeBucketDateType,
} from 'src/enum.js';
import { albumFolderPredicate, albumVersionCount } from 'src/utils/album-folders.js';
import { assetInAlbums, linkAlbumContentIds } from 'src/utils/album-subtree.js';
import {
  anyUuid,
  asUuid,
  getHiddenContentFilter,
  hasPeople,
  hasPets,
  hiddenByOwnerRules,
  hiddenContentAssetIdExists,
  inSharedAlbum,
  isMotionOfLockedStill,
  searchFilterPredicate,
  truncatedDate,
  withAlbumVisibility,
  withDefaultVisibility,
  withHiddenContentFilter,
  withImageEnrichmentFilter,
  withTagId,
} from 'src/utils/database.js';
import { TimelineDatesToCheck, hasDateToCheck, hasGoodDate } from 'src/utils/date-sanity.js';
import { favoriteFor } from 'src/utils/favorite.js';
import {
  type HiddenContentFilter,
  type HiddenContentQueryOptions,
  showsOwnRuleMatches,
} from 'src/utils/hidden-content.js';
import { isValidIanaTimeZone } from 'src/utils/icloud-schedule.js';
import { libraryScopePredicate } from 'src/utils/library-scope.js';
import { effectiveVisibility, isLocked, lockReasonOf, lockedForReason, visibilityIs } from 'src/utils/locked.js';
import { filterNamesPeople } from 'src/utils/search-filter.js';

// ============================================================================
// Timeline Types & Constants
// ============================================================================

export interface BoundingBox {
  west: number;
  south: number;
  east: number;
  north: number;
}

export interface TimelineBestPhotos {
  ownerId: string;
  minScore: number;
}

export interface AssetBuilderOptions extends HiddenContentQueryOptions {
  libraryScope?: LibraryViewScope;
  isFavorite?: boolean;
  withSharedFavorites?: boolean;
  isTrashed?: boolean;
  isDuplicate?: boolean;
  albumId?: string;
  /** The owner of a public link that reaches more than the album itself. */
  subAlbumsOf?: string;
  /** The album that link is for. */
  linkAlbumId?: string;
  albumView?: AlbumFolderView;
  tagId?: string;
  personId?: string;
  petId?: string;
  userIds?: string[];
  withStacked?: boolean;
  exifInfo?: boolean;
  status?: AssetStatus;
  assetType?: AssetType;
  visibility?: AssetVisibility;
  withCoordinates?: boolean;
  bbox?: BoundingBox;
  lockedOwnerId?: string;
  lockReasons?: AssetLockReason[];
  revealLockedOwnerId?: string;
  lockedRuleMatches?: HiddenContentFilter;
}

export interface TimeBucketOptions extends AssetBuilderOptions {
  dateType?: TimeBucketDateType;
  timeZone?: string;
  orderBy?: AssetOrderBy;
  order?: AssetOrder;
  withChildTags?: boolean;
  withPartners?: boolean;
  datesToCheck?: TimelineDatesToCheck;
  bestPhotos?: TimelineBestPhotos;
  filter?: SearchFilter;
  imageEnrichment?: ImageEnrichmentFilter;
}

export type TimelineOrderedSort = 'filename' | 'rating' | 'quality' | 'custom';

export interface TimelineOrderedPage {
  sort: TimelineOrderedSort;
  cursor?: { key: string | number; date: string; id: string };
  reverse?: boolean;
  skip: number;
  take: number;
}

export interface TimelineCalendarPage {
  take: number;
  after?: string;
  before?: string;
  membershipAlbumId?: string;
}

export interface TimelineCalendarCursor {
  day: string;
  timestamp: string;
  name: string;
  id: string;
}

export interface TimeBucketItem {
  timeBucket: string;
  count: number;
  page?: number;
  after?: string | null;
  firstAssetId?: string;
  lastAssetId?: string;
  days?: { day: number; count: number }[];
}

export interface TimelineHighlightOptions {
  grouping: 'year' | 'month';
  highlightCount: number;
  withPlaces: boolean;
}

export interface TimelineHighlightItem {
  timeBucket: string;
  count: number;
  keyAssetId: string | null;
  highlightAssetIds: string[];
  places: string[];
}

export const CUSTOM_ORDER_UNPLACED = 1e15;
export const TIMELINE_HIGHLIGHT_PLACES = 3;
export const CALENDAR_PAGE_CACHE_SIZE = 32;
export const TIMELINE_PLAN_CACHE_SIZE = 128;
export const TIMELINE_HIGHLIGHTS_CACHE_SIZE = 32;
export const TIMELINE_HIGHLIGHTS_TTL_MS = 60 * 1000;
export const TIMELINE_SUMMARY_TOUCH_MS = 60 * 60 * 1000;
export const TIMELINE_SUMMARY_STORED_PER_USER = 8;
export const TIMELINE_SNAPSHOT_TRUST_MS = 30 * 60 * 1000;

export const customOrderKey = sql`coalesce(album_order.position, ${sql.lit(CUSTOM_ORDER_UNPLACED)})`;

export const joinCustomOrder = <QB extends SelectQueryBuilder<DB, 'asset', any>>(
  qb: QB,
  albumId: string | undefined,
): QB => {
  if (!albumId) {
    throw new Error('Custom order needs an album');
  }
  return qb.innerJoin('album_asset as album_order', (join) =>
    join.onRef('album_order.assetId', '=', 'asset.id').on('album_order.albumId', '=', asUuid(albumId)),
  ) as QB;
};

// ============================================================================
// Timeline Predicates & Geo Helpers
// ============================================================================

const getBoundingCircle = (bbox: BoundingBox) => {
  const { west, south, east, north } = bbox;
  const eastUnwrapped = west <= east ? east : east + 360;
  const centerLongitude = (((west + eastUnwrapped) / 2 + 540) % 360) - 180;
  const centerLatitude = (south + north) / 2;
  const radius = sql<number>`greatest(
    earth_distance(ll_to_earth_public(${centerLatitude}, ${centerLongitude}), ll_to_earth_public(${south}, ${west})),
    earth_distance(ll_to_earth_public(${centerLatitude}, ${centerLongitude}), ll_to_earth_public(${south}, ${east})),
    earth_distance(ll_to_earth_public(${centerLatitude}, ${centerLongitude}), ll_to_earth_public(${north}, ${west})),
    earth_distance(ll_to_earth_public(${centerLatitude}, ${centerLongitude}), ll_to_earth_public(${north}, ${east}))
  )`;
  return { centerLatitude, centerLongitude, radius };
};

const withBoundingBox = <T>(qb: SelectQueryBuilder<DB, 'asset' | 'asset_exif', T>, bbox: BoundingBox) => {
  const { west, south, east, north } = bbox;
  const withLatitude = qb.where('asset_exif.latitude', '>=', south).where('asset_exif.latitude', '<=', north);
  if (west <= east) {
    return withLatitude.where('asset_exif.longitude', '>=', west).where('asset_exif.longitude', '<=', east);
  }
  return withLatitude.where((eb) =>
    eb.or([eb('asset_exif.longitude', '>=', west), eb('asset_exif.longitude', '<=', east)]),
  );
};

const applyBoundingBoxFilter = <T>(qb: SelectQueryBuilder<DB, 'asset' | 'asset_exif', T>, bbox: BoundingBox) => {
  const circle = getBoundingCircle(bbox);
  const withCircle = qb.where(
    sql`earth_box(ll_to_earth_public(${circle.centerLatitude}, ${circle.centerLongitude}), ${circle.radius})`,
    '@>',
    sql`ll_to_earth_public(asset_exif.latitude, asset_exif.longitude)`,
  );
  return withBoundingBox(withCircle, bbox);
};

const lockedCandidateAssetIds = (filter: HiddenContentFilter) => {
  const branches: RawBuilder<unknown>[] = [sql`select asset_lock."assetId" as id from asset_lock`];

  if (filter.includeNsfw) {
    branches.push(sql`select nsfw_asset.id from asset as nsfw_asset where nsfw_asset.is_nsfw = true`);
  }

  if (filter.tagIds.length > 0) {
    branches.push(sql`
      select tag_asset."assetId" as id
      from tag_asset
      inner join tag_closure on tag_closure.id_descendant = tag_asset."tagId"
      where tag_closure.id_ancestor = ${anyUuid(filter.tagIds)}
    `);
  }

  if (filter.personIds.length > 0) {
    branches.push(
      sql`
        select asset_face."assetId" as id
        from asset_face
        where asset_face."personGroupId" = ${anyUuid(filter.personIds)}
          and asset_face."deletedAt" is null
          and asset_face."isVisible" is true
      `,
      sql`
        select video_face."assetId" as id
        from video_face
        where video_face."personGroupId" = ${anyUuid(filter.personIds)}
      `,
    );
  }

  if (filter.petIds.length > 0) {
    branches.push(sql`
      select pet_observation."assetId" as id
      from pet_observation
      inner join pet on pet.id = pet_observation."petId"
      where pet_observation."petId" = ${anyUuid(filter.petIds)}
        and pet_observation.state = ${PetObservationState.Confirmed}
        and pet."ownerId" = ${asUuid(filter.userId)}
    `);
  }

  return sql<boolean>`asset.id in (${sql.join(branches, sql` union `)})`;
};

const timelineVisibility = (options: AssetBuilderOptions) => {
  const visibility = visibilityIs(options.visibility!, 'asset', options.revealLockedOwnerId);
  if (options.visibility !== AssetVisibility.Locked || !options.lockedRuleMatches || options.lockReasons) {
    return visibility;
  }
  const listed = sql<boolean>`${sql.ref('asset.visibility')} in (${sql.lit(AssetVisibility.Timeline)}, ${sql.lit(AssetVisibility.Archive)})`;
  const ruleMatch = hiddenContentAssetIdExists(sql.ref('asset.id'), options.lockedRuleMatches);
  return sql<boolean>`(${lockedCandidateAssetIds(options.lockedRuleMatches)} and (${visibility} or (${listed} and ${ruleMatch})))`;
};

const datesToCheckPredicate = (datesToCheck: TimelineDatesToCheck) =>
  datesToCheck === TimelineDatesToCheck.Only ? hasDateToCheck() : hasGoodDate();

const isSharedFavoriteOf = (viewerId: string, alias = 'asset') =>
  sql<boolean>`${sql.ref(`${alias}.id`)} IN (SELECT af."assetId" FROM public.asset_favorite af WHERE af."userId" = ${viewerId}::uuid)`;

const isFavoriteFilter = (auth: AuthDto | undefined, options: TimeBucketOptions) => {
  const isFavorite = options.isFavorite!;
  if (auth && !auth.sharedLink) {
    if (isFavorite) {
      const ownTimelineOnly = !options.albumId && options.userIds?.length === 1 && options.userIds[0] === auth.user.id;
      if (options.withSharedFavorites === false && ownTimelineOnly) {
        return sql<boolean>`asset."isFavorite" = true`;
      }
      return sql<boolean>`((asset."ownerId" = ${auth.user.id}::uuid AND asset."isFavorite" = true)
        OR ${isSharedFavoriteOf(auth.user.id)})`;
    }
    return sql<boolean>`NOT (${favoriteFor(auth.user.id)})`;
  }
  if (auth?.sharedLink) {
    return isFavorite ? sql<boolean>`false` : sql<boolean>`true`;
  }
  return sql<boolean>`asset."isFavorite" = ${isFavorite}`;
};

const widensToSharedAlbums = (options: TimeBucketOptions) =>
  (Boolean(options.personId) || filterNamesPeople(options.filter)) &&
  options.visibility !== AssetVisibility.Locked &&
  !options.isTrashed &&
  !(options.isFavorite === true && options.withSharedFavorites === false);

export const isHiddenPartnerCopy = sql<boolean>`(exists (select 1 from public.asset_origin origin where origin."assetId" = asset.id and origin."partnerSharedById" is not null)
  and not exists (select 1 from album_asset join public.album_origin album_origin on album_origin."albumId" = album_asset."albumId"
    where album_asset."assetId" = asset.id and album_origin."partnerSharedById" is not null))`;

const isBestPhotoOf = (eb: ExpressionBuilder<DB, 'asset'>, { ownerId, minScore }: TimelineBestPhotos) =>
  eb.and([
    eb('asset.ownerId', '=', asUuid(ownerId)),
    eb('asset.type', 'in', [AssetType.Image, AssetType.Video]),
    eb.exists(
      eb
        .selectFrom('asset_best_photo_score')
        .select(sql.lit(1).as('exists'))
        .whereRef('asset_best_photo_score.assetId', '=', 'asset.id')
        .where('asset_best_photo_score.ownerId', '=', asUuid(ownerId))
        .where('asset_best_photo_score.score', '>=', minScore),
    ),
  ]);

export const isNonUtcAddedTimeZone = (options: TimeBucketOptions): boolean =>
  Boolean(
    options.timeZone &&
    options.timeZone !== 'UTC' &&
    !/^[+-]/.test(options.timeZone) &&
    isValidIanaTimeZone(options.timeZone),
  );

export const addedTimeZoneExpr = (options: TimeBucketOptions) =>
  isNonUtcAddedTimeZone(options) ? sql`${options.timeZone}` : sql`'UTC'`;

export const timelineBucketDateExpr = (options: TimeBucketOptions, size: 'MONTH' | 'YEAR' = 'MONTH') =>
  options.dateType === TimeBucketDateType.Added || options.orderBy === AssetOrderBy.CreatedAt
    ? sql<Date>`date_trunc(${sql.lit(size)}, asset."createdAt" AT TIME ZONE ${addedTimeZoneExpr(options)}) AT TIME ZONE 'UTC'`
    : sql<Date>`date_trunc(${sql.lit(size)}, "localDateTime" AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`;

// ============================================================================
// Timeline Asset Selection, Sorted Lookup & Columnar Bucket Queries
// ============================================================================

export const buildTimelineAssetsQuery = (
  db: Kysely<DB>,
  options: TimeBucketOptions,
  auth: AuthDto | undefined,
  timeBucketDate: RawBuilder<Date>,
) =>
  db
    .selectFrom('asset')
    .$if(Boolean(options.libraryScope) || Boolean(options.filter?.libraryScope) || !options.albumId, (qb) =>
      qb.where(libraryScopePredicate(options.libraryScope ?? options.filter?.libraryScope ?? LibraryScope.Personal)),
    )
    .select(timeBucketDate.as('timeBucket'))
    .$if(Boolean(options.isTrashed), (qb) => qb.where('asset.status', '!=', AssetStatus.Deleted))
    .where('asset.deletedAt', options.isTrashed ? 'is not' : 'is', null)
    .$if(Boolean(options.bbox) || Boolean(options.filter), (qb) => {
      const withExifRow = qb.innerJoin('asset_exif', 'asset.id', 'asset_exif.assetId');
      const filtered = options.filter
        ? withExifRow.where((eb) =>
            searchFilterPredicate(eb, options.filter!, auth?.user.id, options.revealLockedOwnerId),
          )
        : withExifRow;
      return options.bbox ? applyBoundingBoxFilter(filtered, options.bbox) : filtered;
    })
    .$if(Boolean(options.imageEnrichment), (qb) => withImageEnrichmentFilter(qb, options.imageEnrichment!))
    .$if(options.visibility === undefined, (qb) =>
      options.lockedOwnerId
        ? withAlbumVisibility(qb, options.lockedOwnerId, options.sharedSpaceLockedAlbumIds)
        : withDefaultVisibility(qb, options.revealLockedOwnerId),
    )
    .$if(Boolean(options.visibility), (qb) => qb.where(timelineVisibility(options)))
    .$if(options.visibility === AssetVisibility.Locked && Boolean(options.lockReasons), (qb) =>
      qb.where(lockedForReason(options.lockReasons!, 'asset')),
    )
    .$if(options.visibility === AssetVisibility.Hidden, (qb) => qb.where((eb) => eb.not(isMotionOfLockedStill(eb))))
    .$call((qb) => withHiddenContentFilter(qb, options))
    .$if(Boolean(options.albumId) && !options.subAlbumsOf, (qb) =>
      qb
        .innerJoin('album_asset', 'asset.id', 'album_asset.assetId')
        .where('album_asset.albumId', '=', asUuid(options.albumId!)),
    )
    .$if(Boolean(options.albumId) && Boolean(options.subAlbumsOf), (qb) =>
      qb.where(
        assetInAlbums(
          linkAlbumContentIds(
            asUuid(options.albumId!),
            asUuid(options.linkAlbumId ?? options.albumId!),
            asUuid(options.subAlbumsOf!),
          ),
        ),
      ),
    )
    .$if(Boolean(options.albumId) && Boolean(options.albumView), (qb) =>
      qb.where(albumFolderPredicate(options.albumView!, options)),
    )
    .$if(Boolean(options.personId), (qb) => hasPeople(qb, [options.personId!]))
    .$if(Boolean(options.petId), (qb) => hasPets(qb, [options.petId!], auth?.user.id))
    .$if(Boolean(options.withStacked), (qb) =>
      qb
        .leftJoin('stack', (join) =>
          join.onRef('stack.id', '=', 'asset.stackId').onRef('stack.primaryAssetId', '=', 'asset.id'),
        )
        .where((eb) => eb.or([eb('asset.stackId', 'is', null), eb('stack.id', 'is not', null)])),
    )
    .$if(Boolean(options.userIds), (qb) =>
      qb.where((eb) => {
        const isOwner = eb(
          'asset.ownerId',
          '=',
          options.userIds!.length === 1 ? asUuid(options.userIds![0]) : anyUuid(options.userIds!),
        );
        if (auth && widensToSharedAlbums(options)) {
          return eb.or([isOwner, inSharedAlbum(eb, auth.user.id)]);
        }
        return auth &&
          !auth.sharedLink &&
          options.isFavorite === true &&
          options.withSharedFavorites !== false &&
          !options.isTrashed
          ? eb.or([
              isOwner,
              eb.and([
                options.userIds!.includes(auth.user.id) ? isSharedFavoriteOf(auth.user.id) : favoriteFor(auth.user.id),
                inSharedAlbum(eb, auth.user.id),
              ]),
            ])
          : isOwner;
      }),
    )
    .$if(options.isFavorite !== undefined, (qb) => qb.where(isFavoriteFilter(auth, options)))
    .$if(Boolean(options.assetType), (qb) => qb.where('asset.type', '=', options.assetType!))
    .$if(options.isDuplicate !== undefined, (qb) =>
      qb.where('asset.duplicateId', options.isDuplicate ? 'is not' : 'is', null),
    )
    .$if(Boolean(options.tagId), (qb) => withTagId(qb, options.tagId!, options.withChildTags))
    .$if(Boolean(options.bestPhotos), (qb) => qb.where((eb) => isBestPhotoOf(eb, options.bestPhotos!)))
    .$if(options.withPartners === false, (qb) => qb.where((eb) => eb.not(isHiddenPartnerCopy)))
    .$if(Boolean(options.datesToCheck), (qb) => qb.where(datesToCheckPredicate(options.datesToCheck!)))
    .$if(options.datesToCheck === TimelineDatesToCheck.Only, (qb) =>
      qb.where((eb) =>
        eb.exists(
          eb
            .selectFrom('asset_exif as listed_exif')
            .select('listed_exif.assetId')
            .whereRef('listed_exif.assetId', '=', 'asset.id'),
        ),
      ),
    );

export const executeSortedTimeBucketLookup = async (
  db: Kysely<DB>,
  options: TimeBucketOptions,
  auth: AuthDto | undefined,
  pages: { pageSize: number; locateAssetId?: string; sort: TimelineOrderedSort },
): Promise<TimeBucketItem[]> => {
  if (!auth || !pages.locateAssetId) {
    throw new Error('Sorted lookup requires an authenticated asset lookup');
  }
  const sortKeys: Record<TimelineOrderedSort, RawBuilder<unknown>> = {
    filename: sql`asset."originalFileName" collate "und-x-icu"`,
    rating: sql`coalesce(asset_exif.rating, 0)`,
    quality: sql`coalesce(best_photo_score.score, -1)`,
    custom: customOrderKey,
  };
  const ascending = pages.sort === 'filename' || pages.sort === 'custom';
  const base = buildTimelineAssetsQuery(db, options, auth, timelineBucketDateExpr(options))
    .$if(!options.bbox && !options.filter, (qb) => qb.innerJoin('asset_exif', 'asset.id', 'asset_exif.assetId'))
    .$if(pages.sort === 'quality', (qb) =>
      qb.leftJoin('asset_best_photo_score as best_photo_score', (join) =>
        join
          .onRef('best_photo_score.assetId', '=', 'asset.id')
          .on('best_photo_score.ownerId', '=', asUuid(auth.user.id)),
      ),
    )
    .$if(pages.sort === 'custom', (qb) => joinCustomOrder(qb, options.albumId))
    .select(['asset.id', 'asset.fileCreatedAt', sql`${sortKeys[pages.sort]}`.as('sortKey')]);

  const target = base.where('asset.id', '=', asUuid(pages.locateAssetId));
  const sortKeyBefore =
    pages.sort === 'filename'
      ? sql`s."sortKey" collate "und-x-icu" < t."sortKey" collate "und-x-icu"`
      : ascending
        ? sql`s."sortKey" < t."sortKey"`
        : sql`s."sortKey" > t."sortKey"`;
  const sortKeyEqual =
    pages.sort === 'filename'
      ? sql`s."sortKey" collate "und-x-icu" = t."sortKey" collate "und-x-icu"`
      : sql`s."sortKey" = t."sortKey"`;
  const precedes = sql`(${sortKeyBefore}) or (${sortKeyEqual} and (s."fileCreatedAt" > t."fileCreatedAt" or (s."fileCreatedAt" = t."fileCreatedAt" and s.id < t.id)))`;

  const { rows } = await sql<TimeBucketItem>`
        with target as materialized (${target}),
        counts as (
          select
            count(*) filter (where ${precedes})::bigint as before,
            count(*)::bigint as total
          from target t
          join (${base}) s on true
          group by t.id
        )
        select '1970-01-01' as "timeBucket",
          (before / ${pages.pageSize})::integer as page,
          least(${pages.pageSize}, total - (before / ${pages.pageSize}) * ${pages.pageSize})::integer as count
        from counts
      `.execute(db);
  return rows;
};

export const executeTimelineAssetColumns = (
  db: Kysely<DB>,
  options: TimeBucketOptions,
  auth: AuthDto,
  target:
    | {
        timeBucket: string;
        calendarPage?: TimelineCalendarPage & { cursor?: TimelineCalendarCursor };
        page?: undefined;
      }
    | {
        timeBucket?: undefined;
        calendarPage?: undefined;
        page: TimelineOrderedPage;
      },
) => {
  const { timeBucket, page, calendarPage } = target;
  const sortKeys: Record<TimelineOrderedSort, RawBuilder<unknown>> = {
    filename: sql`asset."originalFileName" collate "und-x-icu"`,
    rating: sql`coalesce(asset_exif.rating, 0)`,
    quality: sql`coalesce(best_photo_score.score, -1)`,
    custom: customOrderKey,
  };
  const sortKey = sortKeys[page?.sort ?? 'rating'];
  const keyAscending = page?.sort === 'filename' || page?.sort === 'custom';
  const reverse = Boolean(page?.reverse);
  const order = options.order ?? 'desc';
  const calendarOrder = calendarPage?.before ? (order === 'asc' ? 'desc' : 'asc') : order;
  const withPlaces = !auth.sharedLink || auth.sharedLink.showExif;
  const useAddedDate = options.dateType === TimeBucketDateType.Added || options.orderBy === AssetOrderBy.CreatedAt;
  const timeBucketDate = useAddedDate ? timelineBucketDateExpr(options) : truncatedDate();
  const timelineDate = useAddedDate
    ? sql`asset."createdAt" at time zone 'utc'`
    : sql`asset."fileCreatedAt" at time zone 'utc'`;
  const localOffsetHours = useAddedDate
    ? sql`0::real`
    : sql`extract(epoch from (asset."localDateTime" AT TIME ZONE 'UTC' - asset."fileCreatedAt" at time zone 'UTC'))::real / 3600`;
  const orderDate = useAddedDate
    ? sql`(asset."createdAt" AT TIME ZONE ${addedTimeZoneExpr(options)})::date`
    : sql`(asset."localDateTime" AT TIME ZONE 'UTC')::date`;
  const orderTimestamp = useAddedDate ? sql`asset."createdAt"` : sql`asset."fileCreatedAt"`;
  const hiddenContent = getHiddenContentFilter(options);
  const livePhotoVideoId = hiddenContent
    ? sql`case when ${hiddenContentAssetIdExists(sql.ref('asset.livePhotoVideoId'), hiddenContent)} then null else asset."livePhotoVideoId" end`.as(
        'livePhotoVideoId',
      )
    : 'asset.livePhotoVideoId';

  const query = db
    .with('selection', (qb) =>
      qb
        .selectFrom('asset')
        .$if(Boolean(options.libraryScope) || Boolean(options.filter?.libraryScope) || !options.albumId, (qb) =>
          qb.where(
            libraryScopePredicate(options.libraryScope ?? options.filter?.libraryScope ?? LibraryScope.Personal),
          ),
        )
        .innerJoin('asset_exif', 'asset.id', 'asset_exif.assetId')
        .$if(page?.sort === 'quality', (qb) =>
          qb.leftJoin('asset_best_photo_score as best_photo_score', (join) =>
            join
              .onRef('best_photo_score.assetId', '=', 'asset.id')
              .on('best_photo_score.ownerId', '=', asUuid(auth.user.id)),
          ),
        )
        .$if(page?.sort === 'custom', (qb) => joinCustomOrder(qb, options.albumId))
        .select((eb) => [
          'asset.duration',
          'asset.id',
          effectiveVisibility('asset').as('visibility'),
          (auth.sharedLink ? sql<boolean>`false` : favoriteFor(auth.user.id)).as('isFavorite'),
          sql`asset.type = 'IMAGE'`.as('isImage'),
          sql`asset."deletedAt" is not null`.as('isTrashed'),
          'asset.isOffline',
          'asset.dateAccuracy',
          'asset.dateDetail',
          livePhotoVideoId,
          localOffsetHours.as('localOffsetHours'),
          'asset.ownerId',
          'asset.status',
          timelineDate.as('fileCreatedAt'),
          sql`asset."createdAt" at time zone 'utc'`.as('createdAt'),
          eb.fn('encode', ['asset.thumbhash', sql.lit('base64')]).as('thumbhash'),
          'asset_exif.projectionType',
          eb.fn
            .coalesce(
              eb
                .case()
                .when(sql`asset."height" = 0 or asset."width" = 0`)
                .then(eb.lit(1))
                .else(sql`round(asset."width"::numeric / asset."height"::numeric, 3)`)
                .end(),
              eb.lit(1),
            )
            .as('ratio'),
        ])
        .$if(Boolean(calendarPage), (qb) =>
          qb.select([
            orderDate.as('calendarDay'),
            orderTimestamp.as('calendarTimestamp'),
            'asset.originalFileName as calendarName',
          ]),
        )
        .$if(Boolean(page), (qb) =>
          qb.select([
            sortKey.as('sortKey'),
            sql`asset."fileCreatedAt"`.as('sortDate'),
            sql<string>`json_build_array(${sortKey}, asset."fileCreatedAt", asset.id)::text`.as('cursor'),
          ]),
        )
        .$if(withPlaces, (qb) => qb.select(['asset_exif.rating', 'asset.originalFileName']))
        .$if(withPlaces, (qb) => qb.select(['asset.width', 'asset.height', 'asset_exif.fileSizeInByte']))
        .$if(withPlaces, (qb) => qb.select(['asset_exif.city', 'asset_exif.country']))
        .$if(Boolean(options.withStacked), (qb) => qb.select('asset.stackId'))
        .$if(Boolean(options.withCoordinates), (qb) => qb.select(['asset_exif.latitude', 'asset_exif.longitude']))
        .where('asset.deletedAt', options.isTrashed ? 'is not' : 'is', null)
        .$if(options.visibility === undefined, (qb) =>
          options.lockedOwnerId
            ? withAlbumVisibility(qb, options.lockedOwnerId)
            : withDefaultVisibility(qb, options.revealLockedOwnerId),
        )
        .$if(Boolean(options.visibility), (qb) => qb.where(timelineVisibility(options)))
        .$if(options.visibility === AssetVisibility.Locked && Boolean(options.lockReasons), (qb) =>
          qb.where(lockedForReason(options.lockReasons!, 'asset')),
        )
        .$if(options.visibility === AssetVisibility.Hidden, (qb) => qb.where((eb) => eb.not(isMotionOfLockedStill(eb))))
        .$call((qb) => withHiddenContentFilter(qb, options))
        .$if(Boolean(options.filter), (qb) =>
          qb.where((eb) => searchFilterPredicate(eb, options.filter!, auth.user.id, options.revealLockedOwnerId)),
        )
        .$if(Boolean(options.imageEnrichment), (qb) => withImageEnrichmentFilter(qb, options.imageEnrichment!))
        .$if(Boolean(options.bbox), (qb) => applyBoundingBoxFilter(qb, options.bbox!))
        .$if(timeBucket !== undefined && (!useAddedDate || !isNonUtcAddedTimeZone(options)), (qb) =>
          qb.where(timeBucketDate, '=', timeBucket!.replace(/^[+-]/, '')),
        )
        .$if(timeBucket !== undefined && useAddedDate && isNonUtcAddedTimeZone(options), (qb) => {
          const tz = addedTimeZoneExpr(options);
          const bucket = timeBucket!.replace(/^[+-]/, '');
          return qb
            .where(
              sql<boolean>`asset."createdAt" >= ((date_trunc('MONTH', ${bucket}::timestamptz AT TIME ZONE 'UTC') AT TIME ZONE ${tz}) - interval '2 hours')`,
            )
            .where(
              sql<boolean>`asset."createdAt" < (((date_trunc('MONTH', ${bucket}::timestamptz AT TIME ZONE 'UTC') + interval '1 month') AT TIME ZONE ${tz}) + interval '2 hours')`,
            )
            .where(timeBucketDate, '=', bucket);
        })
        .$if(Boolean(options.albumId) && !options.subAlbumsOf, (qb) =>
          qb.where((eb) =>
            eb.exists(
              eb
                .selectFrom('album_asset')
                .whereRef('album_asset.assetId', '=', 'asset.id')
                .where('album_asset.albumId', '=', asUuid(options.albumId!)),
            ),
          ),
        )
        .$if(Boolean(options.albumId) && Boolean(options.subAlbumsOf), (qb) =>
          qb.where(
            assetInAlbums(
              linkAlbumContentIds(
                asUuid(options.albumId!),
                asUuid(options.linkAlbumId ?? options.albumId!),
                asUuid(options.subAlbumsOf!),
              ),
            ),
          ),
        )
        .$if(Boolean(options.albumId) && Boolean(options.albumView), (qb) =>
          qb.where(albumFolderPredicate(options.albumView!, options)),
        )
        .$if(
          Boolean(options.albumId) && Boolean(options.albumView?.oneVersion) && options.albumView?.only === undefined,
          (qb) => qb.select(albumVersionCount(options.albumView!, options).as('versionCount')),
        )
        .$if(Boolean(options.personId), (qb) => hasPeople(qb, [options.personId!]))
        .$if(Boolean(options.petId), (qb) => hasPets(qb, [options.petId!], auth.user.id))
        .$if(Boolean(options.userIds), (qb) =>
          qb.where((eb) => {
            const isOwner = eb(
              'asset.ownerId',
              '=',
              options.userIds!.length === 1 ? asUuid(options.userIds![0]) : anyUuid(options.userIds!),
            );
            if (widensToSharedAlbums(options)) {
              return eb.or([isOwner, inSharedAlbum(eb, auth.user.id)]);
            }
            return !auth.sharedLink &&
              options.isFavorite === true &&
              options.withSharedFavorites !== false &&
              !options.isTrashed
              ? eb.or([
                  isOwner,
                  eb.and([
                    options.userIds!.includes(auth.user.id)
                      ? isSharedFavoriteOf(auth.user.id)
                      : favoriteFor(auth.user.id),
                    inSharedAlbum(eb, auth.user.id),
                  ]),
                ])
              : isOwner;
          }),
        )
        .$if(options.isFavorite !== undefined, (qb) => qb.where(isFavoriteFilter(auth, options)))
        .$if(Boolean(options.withStacked), (qb) =>
          qb.where((eb) =>
            eb.or([
              eb('asset.stackId', 'is', null),
              eb.not(
                eb.exists(
                  eb
                    .selectFrom('stack')
                    .whereRef('stack.id', '=', 'asset.stackId')
                    .whereRef('stack.primaryAssetId', '!=', 'asset.id'),
                ),
              ),
            ]),
          ),
        )
        .$if(Boolean(options.assetType), (qb) => qb.where('asset.type', '=', options.assetType!))
        .$if(options.isDuplicate !== undefined, (qb) =>
          qb.where('asset.duplicateId', options.isDuplicate ? 'is not' : 'is', null),
        )
        .$if(Boolean(options.isTrashed), (qb) => qb.where('asset.status', '!=', AssetStatus.Deleted))
        .$if(Boolean(options.tagId), (qb) => withTagId(qb, options.tagId!, options.withChildTags))
        .$if(Boolean(options.bestPhotos), (qb) => qb.where((eb) => isBestPhotoOf(eb, options.bestPhotos!)))
        .$if(options.withPartners === false, (qb) => qb.where((eb) => eb.not(isHiddenPartnerCopy)))
        .$if(Boolean(options.datesToCheck), (qb) => qb.where(datesToCheckPredicate(options.datesToCheck!)))
        .$if(!page, (qb) =>
          qb
            .orderBy(orderDate, calendarOrder)
            .orderBy(orderTimestamp, calendarOrder)
            .orderBy('asset.originalFileName', calendarOrder),
        )
        .$if(Boolean(calendarPage?.cursor), (qb) => {
          const cursor = calendarPage!.cursor!;
          const operator = calendarOrder === 'asc' ? sql`>` : sql`<`;
          return qb.where(sql<boolean>`(${orderDate}, ${orderTimestamp}, asset."originalFileName", asset.id)
              ${operator} (${cursor.day}::date, ${cursor.timestamp}::timestamptz, ${cursor.name}, ${cursor.id}::uuid)`);
        })
        .$if(Boolean(calendarPage), (qb) => qb.orderBy('asset.id', calendarOrder).limit(calendarPage!.take))
        .$if(Boolean(page?.cursor), (qb) => {
          const { key, date, id } = page!.cursor!;
          const cursorDate = sql<Date>`${date}::timestamptz`;
          const keyOp = keyAscending === reverse ? '<' : '>';
          const dateOp = reverse ? '>' : '<';
          const idOp = reverse ? '<' : '>';
          return qb
            .where(sortKey, keyAscending === reverse ? '<=' : '>=', key)
            .where((eb) =>
              eb.or([
                eb(sortKey, keyOp, key),
                eb.and([eb(sortKey, '=', key), eb('asset.fileCreatedAt', dateOp, cursorDate)]),
                eb.and([eb(sortKey, '=', key), eb('asset.fileCreatedAt', '=', cursorDate), eb('asset.id', idOp, id)]),
              ]),
            );
        })
        .$if(Boolean(page), (qb) =>
          qb
            .orderBy(sortKey, keyAscending === reverse ? 'desc' : 'asc')
            .orderBy('asset.fileCreatedAt', reverse ? 'asc' : 'desc')
            .orderBy('asset.id', reverse ? 'desc' : 'asc')
            .offset(page!.cursor ? 0 : page!.skip)
            .limit(page!.take),
        ),
    )
    .with('cte', (qb) =>
      qb
        .selectFrom('selection as asset')
        .selectAll('asset')
        .$if(options.visibility === AssetVisibility.Locked || Boolean(options.revealLockedOwnerId), (qb) =>
          qb.select(lockReasonOf('asset').as('lockReason')),
        )
        .$if(showsOwnRuleMatches(auth), (qb) =>
          qb.select(
            sql<boolean>`(asset."ownerId" = ${asUuid(auth.user.id)} and ${hiddenByOwnerRules()})`.as('hiddenByRules'),
          ),
        )
        .$if(Boolean(calendarPage?.membershipAlbumId), (qb) =>
          qb.select((eb) =>
            eb
              .exists(
                eb
                  .selectFrom('album_asset')
                  .select('album_asset.assetId')
                  .whereRef('album_asset.assetId', '=', 'asset.id')
                  .where('album_asset.albumId', '=', asUuid(calendarPage!.membershipAlbumId!)),
              )
              .as('inAlbum'),
          ),
        )
        .$if(withPlaces, (qb) =>
          qb.select(
            sql<string | null>`(
                SELECT CASE
                  WHEN acc."isAiGenerated" AND acc."validationOk" THEN 'generated'
                  WHEN acc."isAiGenerated" THEN 'generated-unconfirmed'
                  WHEN acc."isAiEdited" AND acc."validationOk" THEN 'edited'
                  WHEN acc."isAiEdited" THEN 'edited-unconfirmed'
                  ELSE NULL
                END
                FROM asset_content_credential acc
                WHERE acc."assetId" = asset.id
              )`.as('aiContent'),
          ),
        )
        .$if(Boolean(options.withStacked), (qb) =>
          qb
            .leftJoinLateral(
              (eb) =>
                eb
                  .selectFrom('asset as stacked')
                  .select(sql`array[stacked."stackId"::text, count('stacked')::text]`.as('stack'))
                  .whereRef('stacked.stackId', '=', 'asset.stackId')
                  .where('stacked.deletedAt', 'is', null)
                  .where('stacked.visibility', '=', AssetVisibility.Timeline)
                  .where(sql<boolean>`${isLocked('stacked')} = ${isLocked('asset')}`)
                  .$call((qb) => withHiddenContentFilter(qb, options, 'stacked'))
                  .groupBy('stacked.stackId')
                  .as('stacked_assets'),
              (join) => join.onTrue(),
            )
            .select('stack'),
        )
        .$if(Boolean(calendarPage?.before), (qb) =>
          qb
            .orderBy('asset.calendarDay', order)
            .orderBy('asset.calendarTimestamp', order)
            .orderBy('asset.calendarName', order)
            .orderBy('asset.id', order),
        )
        .$if(reverse, (qb) =>
          qb
            .orderBy(
              sql`"asset"."sortKey" ${page?.sort === 'filename' ? sql`collate "und-x-icu"` : sql``}`,
              keyAscending ? 'asc' : 'desc',
            )
            .orderBy('asset.sortDate', 'desc')
            .orderBy('asset.id', 'asc'),
        ),
    )
    .with('agg', (qb) =>
      qb
        .selectFrom('cte')
        .select((eb) => [
          eb.fn.coalesce(eb.fn('array_agg', ['duration']), sql.lit('{}')).as('duration'),
          eb.fn.coalesce(eb.fn('array_agg', ['id']), sql.lit('{}')).as('id'),
          eb.fn.coalesce(eb.fn('array_agg', ['visibility']), sql.lit('{}')).as('visibility'),
          eb.fn.coalesce(eb.fn('array_agg', ['isFavorite']), sql.lit('{}')).as('isFavorite'),
          eb.fn.coalesce(eb.fn('array_agg', ['isImage']), sql.lit('{}')).as('isImage'),
          eb.fn.coalesce(eb.fn('array_agg', ['isTrashed']), sql.lit('{}')).as('isTrashed'),
          eb.fn.coalesce(eb.fn('array_agg', ['isOffline']), sql.lit('{}')).as('isOffline'),
          sql<(string | null)[] | null>`case when count("dateAccuracy") > 0 then array_agg("dateAccuracy") end`.as(
            'dateAccuracy',
          ),
          eb.fn.coalesce(eb.fn('array_agg', ['livePhotoVideoId']), sql.lit('{}')).as('livePhotoVideoId'),
          eb.fn.coalesce(eb.fn('array_agg', ['fileCreatedAt']), sql.lit('{}')).as('fileCreatedAt'),
          eb.fn.coalesce(eb.fn('array_agg', ['createdAt']), sql.lit('{}')).as('createdAt'),
          eb.fn.coalesce(eb.fn('array_agg', ['localOffsetHours']), sql.lit('{}')).as('localOffsetHours'),
          eb.fn.coalesce(eb.fn('array_agg', ['ownerId']), sql.lit('{}')).as('ownerId'),
          eb.fn.coalesce(eb.fn('array_agg', ['projectionType']), sql.lit('{}')).as('projectionType'),
          eb.fn.coalesce(eb.fn('array_agg', ['ratio']), sql.lit('{}')).as('ratio'),
          eb.fn.coalesce(eb.fn('array_agg', ['status']), sql.lit('{}')).as('status'),
          eb.fn.coalesce(eb.fn('array_agg', ['thumbhash']), sql.lit('{}')).as('thumbhash'),
        ])
        .$if(
          Boolean(options.albumId) && Boolean(options.albumView?.oneVersion) && options.albumView?.only === undefined,
          (qb) => qb.select(sql<number[]>`coalesce(array_agg("versionCount"), '{}')`.as('versionCount')),
        )
        .$if(Boolean(calendarPage), (qb) =>
          qb.select([
            sql<string | null>`(array_agg(id::text))[1]`.as('startCursor'),
            sql<string | null>`(array_agg(id::text))[count(*)::int]`.as('endCursor'),
          ]),
        )
        .$if(Boolean(calendarPage?.membershipAlbumId), (qb) =>
          qb.select((eb) => eb.fn.coalesce(eb.fn('array_agg', ['inAlbum']), sql.lit('{}')).as('inAlbum')),
        )
        .$if(Boolean(page), (qb) =>
          qb.select([
            sql<string | null>`(array_agg(cursor))[1]`.as('startCursor'),
            sql<string | null>`(array_agg(cursor))[count(*)::int]`.as('endCursor'),
          ]),
        )
        .$if(page?.sort === 'custom', (qb) =>
          qb.select((eb) => eb.fn.coalesce(eb.fn('array_agg', ['sortKey']), sql.lit('{}')).as('position')),
        )
        .$if(options.visibility === AssetVisibility.Locked || Boolean(options.revealLockedOwnerId), (qb) =>
          qb.select((eb) => eb.fn.coalesce(eb.fn('array_agg', ['lockReason']), sql.lit('{}')).as('lockReason')),
        )
        .$if(showsOwnRuleMatches(auth), (qb) =>
          qb.select((eb) => eb.fn.coalesce(eb.fn('array_agg', ['hiddenByRules']), sql.lit('{}')).as('hiddenByRules')),
        )
        .$if(withPlaces, (qb) =>
          qb.select((eb) => [
            eb.fn.coalesce(eb.fn('array_agg', ['city']), sql.lit('{}')).as('city'),
            eb.fn.coalesce(eb.fn('array_agg', ['country']), sql.lit('{}')).as('country'),
            eb.fn.coalesce(eb.fn('array_agg', ['rating']), sql.lit('{}')).as('rating'),
            eb.fn.coalesce(eb.fn('array_agg', ['originalFileName']), sql.lit('{}')).as('originalFileName'),
            eb.fn.coalesce(eb.fn('array_agg', ['width']), sql.lit('{}')).as('width'),
            eb.fn.coalesce(eb.fn('array_agg', ['height']), sql.lit('{}')).as('height'),
            eb.fn.coalesce(eb.fn('array_agg', ['fileSizeInByte']), sql.lit('{}')).as('fileSizeInByte'),
            sql<(string | null)[] | null>`case when count("aiContent") > 0 then array_agg("aiContent") end`.as(
              'aiContent',
            ),
          ]),
        )
        .$if(Boolean(options.withCoordinates), (qb) =>
          qb.select((eb) => [
            eb.fn.coalesce(eb.fn('array_agg', ['latitude']), sql.lit('{}')).as('latitude'),
            eb.fn.coalesce(eb.fn('array_agg', ['longitude']), sql.lit('{}')).as('longitude'),
          ]),
        )
        .$if(Boolean(options.withStacked), (qb) =>
          qb.select((eb) => eb.fn.coalesce(eb.fn('json_agg', ['stack']), sql.lit('[]')).as('stack')),
        ),
    )
    .selectFrom('agg')
    .select(sql<string>`to_json(agg)::text`.as('assets'));

  return query.executeTakeFirstOrThrow();
};

export const buildTimelineHighlightsQuery = (
  db: Kysely<DB>,
  options: TimeBucketOptions,
  auth: AuthDto | undefined,
  { grouping, highlightCount, withPlaces }: TimelineHighlightOptions,
) => {
  const scoreTable = sql.table('public.asset_best_photo_score');
  const order = options.order === AssetOrder.Asc ? sql`asc` : sql`desc`;
  const size = grouping === 'year' ? 'YEAR' : 'MONTH';
  const sortDate =
    options.dateType === TimeBucketDateType.Added || options.orderBy === AssetOrderBy.CreatedAt
      ? sql<Date>`asset."createdAt"`
      : sql<Date>`asset."localDateTime"`;
  const place = sql`coalesce(nullif(trim(e.city), ''), nullif(trim(e.state), ''), nullif(trim(e.country), ''))`;

  return sql<{
    timeBucket: string;
    count: string;
    keyAssetId: string | null;
    highlightAssetIds: string[] | null;
    places: string[] | null;
  }>`
      with asset as (
        ${buildTimelineAssetsQuery(db, options, auth, timelineBucketDateExpr(options, size)).select([
          'asset.id',
          'asset.ownerId',
          sortDate.as('sortDate'),
        ])}
      ),
      assets_with_exif as materialized (
        select
          a.id,
          a."timeBucket",
          a."sortDate",
          e.rating,
          ${withPlaces ? place : sql`null::text`} as place
        from asset a
        left join asset_exif e on e."assetId" = a.id
      ),
      ranked as (
        select
          a.id,
          a."timeBucket",
          a."sortDate",
          row_number() over (
            partition by a."timeBucket"
            order by
              s.score desc nulls last,
              nullif(greatest(a.rating, 0), 0) desc nulls last,
              a."sortDate" desc,
              a.id asc
          ) as rank
        from assets_with_exif a
        left join ${scoreTable} s on s."assetId" = a.id
      ),
      places as materialized (
        select
          a."timeBucket",
          a.place,
          row_number() over (partition by a."timeBucket" order by count(*) desc, a.place asc) as rank
        from assets_with_exif a
        where ${withPlaces ? sql`true` : sql`false`} and a.place is not null
        group by a."timeBucket", a.place
      )
      select
        (r."timeBucket" at time zone 'UTC')::date::text as "timeBucket",
        count(*) as count,
        (array_agg(r.id::text) filter (where r.rank = 1))[1] as "keyAssetId",
        array_agg(r.id::text order by r."sortDate" ${order}, r.id) filter (
          where r.rank > 1 and r.rank <= ${1 + highlightCount}
        ) as "highlightAssetIds",
        (
          select array_agg(p.place order by p.rank)
          from places p
          where p."timeBucket" = r."timeBucket" and p.rank <= ${TIMELINE_HIGHLIGHT_PLACES}
        ) as places
      from ranked r
      group by r."timeBucket"
      order by r."timeBucket" ${order}
    `;
};
