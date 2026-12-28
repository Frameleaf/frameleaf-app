import { type Kysely, type RawBuilder, type SelectQueryBuilder, sql } from 'kysely';
import type { DB } from 'src/schema/index.js';
import { LANDMARK_WIDE_RADIUS_M } from 'src/constants.js';
import {
  SearchDescriptionStatus,
  SearchFacetField,
  SearchHistogramGranularity,
  SearchSensitivity,
} from 'src/dtos/search.dto.js';
import { AssetMetadataKey, AssetType, PetObservationState } from 'src/enum.js';
import {
  anyUuid,
  descriptionStatusIs,
  insideUserPlace,
  sensitivityIs,
  tagIsSuppressed,
  tokenizeForSearch,
  validLandmarkMatch,
} from 'src/utils/database.js';
import { hasGoodDate } from 'src/utils/date-sanity.js';
import { favoriteFor } from 'src/utils/favorite.js';
import { CLOSE_MATCH_SHARE, type SearchLine } from 'src/utils/search-relevance.js';

// ============================================================================
// Ranking Constants & Shared SQL Fragments
// ============================================================================

export const DESCRIPTION_MATCH_MAX_DISTANCE = 0.45;
export const DESCRIPTION_MATCH_MAX_BONUS = 0.1;

const OCR_FUSION_WEIGHT = 0.15;
const DESCRIPTION_FUSION_WEIGHT = 0.1;
const NAMED_BY_WORDS_BONUS = 0.08;
const TAG_COVER_ASSETS = 4;

export const UNRELATED_DISTANCE_SAMPLE = 1000;
export const UNRELATED_DISTANCE_MIN_SAMPLE = 30;
export const LANDMARK_COVER_CANDIDATES = 12;

export const asUuidLiteral = (id: string) => sql`${id}::uuid`;
export const trimmedColumn = (column: string) => sql`nullif(trim(${sql.ref(column)}), '')`;

/** Orders landmarks by specificity: local spots before wide regions, then rank and radius. */
export const mostSpecificLandmark = sql`(landmark."radiusM" > ${LANDMARK_WIDE_RADIUS_M}), landmark.rank desc, landmark."radiusM", landmark.id`;

/** Orders landmark cover candidates by Best Photos score, landscape preference, and recency. */
export const bestLandmarkCover = sql`asset_best_photo_score.score is not null desc,
  coalesce(matched.width::float / nullif(matched.height, 0), 1.5) >= 0.9 desc,
  asset_best_photo_score.score desc nulls last,
  matched."localDateTime" desc,
  matched."assetId"`;

export const configureHnswSession = async (trx: Kysely<DB>): Promise<void> => {
  await sql`set local hnsw.ef_search = 100`.execute(trx);
  await sql`set local hnsw.iterative_scan = relaxed_order`.execute(trx);
};

// ============================================================================
// Smart Search Ranking & Threshold Predicates
// ============================================================================

export const buildSmartSearchDistanceExpr = (options: { embedding: string; query?: string }): RawBuilder<number> => {
  const trimmedQuery = options.query?.trim();
  const fusionText = trimmedQuery ? tokenizeForSearch(trimmedQuery).join(' ') : null;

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

  if (!fusionText) {
    return blendedClipDistance;
  }

  return sql<number>`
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
        `;
};

export const buildSmartSearchLinePredicate = (
  line: SearchLine,
  queryAssetId: string | undefined,
  hasTextQuery: boolean,
): RawBuilder<boolean> => {
  const best = sql`(
      select min("visualDistance") from candidate
      ${queryAssetId ? sql`where candidate.id != ${queryAssetId}::uuid` : sql``}
    )`;
  const share = sql.lit(CLOSE_MATCH_SHARE);
  const limit = sql`greatest(
      ${line.atLeast}::float8,
      ${best} * (1 - ${share}) + ${line.unrelated}::float8 * ${share}
    )`;
  const visualMatch =
    line.bestUnder === undefined
      ? sql`ranked."searchDistance" <= ${limit}`
      : sql`(${best} < ${line.bestUnder}::float8 and ranked."searchDistance" <= ${limit})`;

  return hasTextQuery
    ? sql<boolean>`(${visualMatch} or ranked."visualDistance" - ranked."searchDistance" >= ${sql.lit(NAMED_BY_WORDS_BONUS)})`
    : sql<boolean>`${visualMatch}`;
};

// ============================================================================
// Facet, Histogram & Tag Statistics Query Runners
// ============================================================================

export type MatchedAssetsQuery = SelectQueryBuilder<DB, 'asset', any>;

export interface FacetQueryConfig {
  viewerId: string;
  facets: SearchFacetField[];
  limit: number;
  suppressedPersonIds: string[];
  suppressedTagIds: string[];
  suppressedPetIds: string[];
  covers?: boolean;
}

export type FacetRowResult = {
  field: SearchFacetField;
  value: string;
  label: string | null;
  count: number;
  coverAssetId: string | null;
};

const EXIF_FACET_COLUMNS: ReadonlyArray<{
  field: SearchFacetField;
  column: string;
  trim: boolean;
}> = [
  { field: SearchFacetField.Rating, column: 'rating', trim: false },
  { field: SearchFacetField.City, column: 'city', trim: true },
  { field: SearchFacetField.State, column: 'state', trim: true },
  { field: SearchFacetField.Country, column: 'country', trim: true },
  { field: SearchFacetField.Make, column: 'make', trim: true },
  { field: SearchFacetField.Model, column: 'model', trim: true },
  { field: SearchFacetField.LensModel, column: 'lensModel', trim: true },
  { field: SearchFacetField.MediaKinds, column: 'mediaKinds', trim: false },
];

export const executeFacetsQuery = async (
  db: Kysely<DB>,
  matched: MatchedAssetsQuery,
  options: FacetQueryConfig,
): Promise<{ total: number; rows: FacetRowResult[] }> => {
  const wanted = new Set(options.facets);
  const viewer = asUuidLiteral(options.viewerId);

  // Binary "sign-flipped timestamptz || uuid" max-key selects the newest cover asset without sorting.
  const coverKeyExpr = sql<Buffer>`set_byte(timestamptz_send(asset."fileCreatedAt"), 0, get_byte(timestamptz_send(asset."fileCreatedAt"), 0) # 128) || uuid_send(asset.id)`;
  const cover = options.covers ? sql`max(m."coverKey")` : sql`null::bytea`;

  const requestedExifCount = EXIF_FACET_COLUMNS.filter(({ field }) => wanted.has(field)).length;
  const useSharedExifCte = requestedExifCount > 1;

  const exifSelectColumns: RawBuilder<unknown>[] = [];
  if (useSharedExifCte) {
    if (options.covers) {
      exifSelectColumns.push(sql`m."coverKey"`);
    }
    for (const { field, column, trim } of EXIF_FACET_COLUMNS) {
      if (!wanted.has(field)) {
        continue;
      }
      if (trim) {
        exifSelectColumns.push(sql`${trimmedColumn(`e.${column}`)} as ${sql.ref(column)}`);
      } else {
        exifSelectColumns.push(sql`${sql.ref(`e.${column}`)}`);
      }
    }
  }

  const exifJoin = wanted.has(SearchFacetField.Rating) ? sql`left join` : sql`inner join`;
  const matchedExifCte = useSharedExifCte
    ? sql`, matched_exif as materialized (
          select ${sql.join(exifSelectColumns, sql`, `)}
          from matched m
          ${exifJoin} asset_exif e on e."assetId" = m.id
        )`
    : sql``;

  const buildExifTextFacet = (field: SearchFacetField, column: string) =>
    useSharedExifCte
      ? sql`select ${field}::text as field, ${sql.ref(`m.${column}`)} as value, null::text as label, count(*) as count,
            ${cover} as cover
          from matched_exif m
          where ${sql.ref(`m.${column}`)} is not null
          group by 2`
      : sql`select ${field}::text as field, ${trimmedColumn(`e.${column}`)} as value, null::text as label, count(*) as count,
            ${cover} as cover
          from matched m
          inner join asset_exif e on e."assetId" = m.id
          where ${trimmedColumn(`e.${column}`)} is not null
          group by 2`;

  // An album the viewer owns or is a member of. A Locked one is never counted: its name would come with the count.
  const viewersAlbum = (alias: string) => sql`${sql.ref(`${alias}.deletedAt`)} is null
            and not ${sql.ref(`${alias}.isLocked`)}
            and exists (select from album_user where album_user."albumId" = ${sql.ref(`${alias}.id`)} and album_user."userId" = ${viewer})`;

  const enrichment = sql`metadata.value`;
  const stateFacet = (field: SearchFacetField, states: Array<[string, RawBuilder<boolean>]>, imagesOnly = false) =>
    sql`select ${field}::text as field, state.value, null::text as label, count(*) as count, ${cover} as cover
          from matched m
          left join asset_exif on asset_exif."assetId" = m.id
          left join asset_metadata metadata on metadata."assetId" = m.id and metadata.key = ${AssetMetadataKey.MlEnrichment}
          cross join lateral (values ${sql.join(states.map(([state, is]) => sql`(${state}::text, ${is})`))}) as state(value, "isIn")
          where state."isIn" ${imagesOnly ? sql`and m.type = ${sql.lit(AssetType.Image)}` : sql``}
          group by 2`;

  const branches: Array<[SearchFacetField, RawBuilder<unknown>]> = [
    [
      SearchFacetField.Type,
      sql`select ${SearchFacetField.Type}::text as field, m.type::text as value, null::text as label, count(*) as count,
            ${cover} as cover
          from matched m group by 2`,
    ],
    [
      SearchFacetField.IsFavorite,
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
    [SearchFacetField.City, buildExifTextFacet(SearchFacetField.City, 'city')],
    [SearchFacetField.State, buildExifTextFacet(SearchFacetField.State, 'state')],
    [SearchFacetField.Country, buildExifTextFacet(SearchFacetField.Country, 'country')],
    [SearchFacetField.Make, buildExifTextFacet(SearchFacetField.Make, 'make')],
    [SearchFacetField.Model, buildExifTextFacet(SearchFacetField.Model, 'model')],
    [SearchFacetField.LensModel, buildExifTextFacet(SearchFacetField.LensModel, 'lensModel')],
    [
      SearchFacetField.MediaKinds,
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
      sql`select ${SearchFacetField.Pets}::text as field, pet.id::text as value,
            max(nullif(pet.name, '')) as label, count(distinct m.id) as count, ${cover} as cover
          from matched m
          inner join pet_observation po on po."assetId" = m.id and po.state = ${PetObservationState.Confirmed}
          inner join pet on pet.id = po."petId" and pet."ownerId" = ${viewer} and not pet."isHidden"
          where ${options.suppressedPetIds.length > 0 ? sql`not (pet.id = ${anyUuid(options.suppressedPetIds)})` : sql`true`}
          group by pet.id`,
    ],
    [
      SearchFacetField.Visibility,
      sql`select ${SearchFacetField.Visibility}::text as field, m.visibility::text as value, null::text as label,
            count(*) as count, ${cover} as cover
          from matched m group by 2`,
    ],
    [
      SearchFacetField.Community,
      sql`select ${SearchFacetField.Community}::text as field, c.name as value, null::text as label, count(*) as count,
            ${cover} as cover
          from matched m
          inner join asset_community c on c."assetId" = m.id
          group by 2`,
    ],
    [
      SearchFacetField.NamedPlaces,
      sql`select ${SearchFacetField.NamedPlaces}::text as field, user_place.id::text as value,
            max(user_place.name) as label, count(*) as count, ${cover} as cover
          from matched m
          inner join asset_exif on asset_exif."assetId" = m.id
          inner join user_place on user_place."ownerId" = ${viewer} and ${insideUserPlace}
          group by user_place.id`,
    ],
    [
      SearchFacetField.Landmarks,
      sql`select ${SearchFacetField.Landmarks}::text as field, landmark.id as value, max(landmark.name) as label,
            count(*) as count, ${cover} as cover
          from matched m
          inner join asset on asset.id = m.id
          inner join asset_landmark on asset_landmark."assetId" = m.id and ${validLandmarkMatch()}
          inner join landmark on landmark.id = asset_landmark."landmarkId"
          group by landmark.id`,
    ],
    [
      SearchFacetField.PersonCategories,
      sql`select ${SearchFacetField.PersonCategories}::text as field, category.id::text as value,
            max(category.name) as label, count(distinct m.id) as count, ${cover} as cover
          from matched m
          inner join asset_face f on f."assetId" = m.id and f."deletedAt" is null and f."isVisible" is true
          inner join person_category_member member on member."personId" = f."personGroupId" and member."ownerId" = ${viewer}
          inner join person_category category on category.id = member."categoryId" and category."ownerId" = ${viewer}
          group by category.id`,
    ],
    [
      SearchFacetField.Albums,
      sql`select ${SearchFacetField.Albums}::text as field, album.id::text as value, max(album."albumName") as label,
            count(distinct m.id) as count, ${cover} as cover
          from matched m
          inner join album_asset on album_asset."assetId" = m.id
          inner join album on album.id = album_asset."albumId" and ${viewersAlbum('album')}
          group by album.id`,
    ],
    [
      SearchFacetField.AlbumSubtrees,
      sql`select ${SearchFacetField.AlbumSubtrees}::text as field, root.id::text as value, max(root."albumName") as label,
            count(distinct m.id) as count, ${cover} as cover
          from matched m
          inner join album_asset on album_asset."assetId" = m.id
          inner join album on album.id = album_asset."albumId" and ${viewersAlbum('album')}
          inner join album_closure on album_closure.id_descendant = album.id
          inner join album as root on root.id = album_closure.id_ancestor and ${viewersAlbum('root')}
          group by root.id`,
    ],
    [
      SearchFacetField.DescriptionStatus,
      stateFacet(
        SearchFacetField.DescriptionStatus,
        Object.values(SearchDescriptionStatus).map((status) => [status, descriptionStatusIs(status, 'm', enrichment)]),
      ),
    ],
    [
      SearchFacetField.Sensitivity,
      stateFacet(
        SearchFacetField.Sensitivity,
        Object.values(SearchSensitivity).map((state) => [state, sensitivityIs(state, 'm', enrichment)]),
        true,
      ),
    ],
  ];

  const selectedBranches = branches.filter(([field]) => wanted.has(field)).map(([, query]) => query);
  const totalBranch = sql`select 'total'::text as field, null::text as value, null::text as label, count(*) as count,
      null::bytea as cover
      from matched`;

  const matchedSelection = matched
    .select(['asset.id', 'asset.ownerId', 'asset.type', 'asset.isFavorite', 'asset.visibility', 'asset.is_nsfw'])
    .$if(Boolean(options.covers), (qb) => qb.select(coverKeyExpr.as('coverKey')));

  const { rows } = await sql<{
    field: SearchFacetField | 'total';
    value: string;
    label: string | null;
    count: string;
    cover: string | null;
  }>`
      with matched as materialized (${matchedSelection})${matchedExifCte},
      facet_rows as (${sql.join([...selectedBranches, totalBranch], sql` union all `)}),
      ranked as (
        select *, row_number() over (partition by field order by count desc, value asc) as rank
        from facet_rows
      )
      select field, value, label, count, encode(substring(cover from 9), 'hex')::uuid::text as cover
      from ranked where rank <= ${options.limit} order by field, rank
    `.execute(db);

  let total = 0;
  const facetRows: FacetRowResult[] = [];
  for (const row of rows) {
    if (row.field === 'total') {
      total = Number(row.count);
      continue;
    }
    facetRows.push({
      field: row.field,
      value: row.value,
      label: row.label,
      count: Number(row.count),
      coverAssetId: row.cover,
    });
  }

  return { total, rows: facetRows };
};

const HISTOGRAM_UNITS: Record<SearchHistogramGranularity, string> = {
  [SearchHistogramGranularity.Day]: 'day',
  [SearchHistogramGranularity.Month]: 'month',
  [SearchHistogramGranularity.Year]: 'year',
};

export const executeHistogramQuery = async (
  db: Kysely<DB>,
  matched: MatchedAssetsQuery,
  granularity: SearchHistogramGranularity,
): Promise<{ date: string; count: number }[]> => {
  const unit = sql.lit(HISTOGRAM_UNITS[granularity]);
  const { rows } = await sql<{ date: string; count: string }>`
      with matched as (${matched.select('asset.localDateTime')})
      select
        to_char(date_trunc(${unit}, matched."localDateTime" at time zone 'UTC'), 'YYYY-MM-DD') as date,
        count(*) as count
      from matched
      group by 1
      order by 1
    `.execute(db);
  return rows.map((row) => ({ date: row.date, count: Number(row.count) }));
};

export const executeTagStatisticsQuery = async (
  db: Kysely<DB>,
  matched: MatchedAssetsQuery,
  viewerId: string,
  suppressedTagIds: string[],
) => {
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
    `.execute(db);

  return rows.map((row) => ({
    tagId: row.tagId,
    count: Number(row.count),
    total: Number(row.total),
    coverAssetIds: row.coverAssetIds ?? [],
    startDate: row.startDate,
    endDate: row.endDate,
  }));
};
