import { type Kysely, type RawBuilder, type SqlBool, sql } from 'kysely';
import type { MapArea } from 'src/repositories/map.repository.js';
import type { DB } from 'src/schema/index.js';
import type { HiddenContentQueryOptions } from 'src/utils/hidden-content.js';
import type { PlaceNamesLocalized } from 'src/utils/place-names.js';
import { LANDMARK_WIDE_RADIUS_M } from 'src/constants.js';
import { AssetType, LibraryScope } from 'src/enum.js';
import { escapeLike } from 'src/repositories/internal/person-helpers.js';
import { bestLandmarkCover, mostSpecificLandmark } from 'src/repositories/internal/search-queries.js';
import { validLandmarkMatch, withHiddenContentFilter } from 'src/utils/database.js';
import { hasGoodDate } from 'src/utils/date-sanity.js';
import { clipSpaceOf } from 'src/utils/desktop-model-equivalents.js';
import { libraryScopePredicate } from 'src/utils/library-scope.js';
import { isTimelineVisible } from 'src/utils/locked.js';
import { distanceMeters } from 'src/utils/named-place.js';

/**
 * FL-2488: what the Places page shows. Every query starts from `placeAssets`, the photos `GET /search/landmarks` and
 * the map count: the viewer's own timeline, without what their session hides.
 */

/** What a place's photos are chosen by. A community joins here, as `{ community }` over `asset_community`. */
export type PlaceScope =
  | { landmarkId: string }
  | { circle: { latitude: number; longitude: number; radiusMeters: number } }
  | { city: string; state?: string; country?: string };

export type PlaceNames = { city: string | null; state: string | null; country: string | null };
type Point = { latitude: number; longitude: number };

/** How far from your photos an attraction still is close by. */
export const CLOSE_BY_METERS = 60_000;
export const THEN_AND_NOW_YEARS = 10;
export const THEN_AND_NOW_METERS = 100;
/** The cosine distance up to which two photos of one spot look alike. */
export const THEN_AND_NOW_LOOKS = 0.3;

const VISIT_PREVIEWS = 12;
const PLACE_LIST_LIMIT = 30;
const OUTLINE_LIMIT = 300;

/** Metres between two points, on the sphere `earthdistance` measures on; far cheaper than its cubes in bulk. */
const metersBetween = (
  aLat: RawBuilder<unknown>,
  aLon: RawBuilder<unknown>,
  bLat: RawBuilder<unknown>,
  bLon: RawBuilder<unknown>,
) =>
  sql<number>`(2 * 6378168 * asin(least(1, sqrt(power(sin(radians(${bLat} - ${aLat}) / 2), 2)
    + cos(radians(${aLat})) * cos(radians(${bLat})) * power(sin(radians(${bLon} - ${aLon}) / 2), 2)))))`;

/** A real position: 0, 0 is what broken files record. */
const located = sql<SqlBool>`(asset_exif.latitude is not null and asset_exif.longitude is not null
  and (asset_exif.latitude != 0 or asset_exif.longitude != 0))`;

/** Postgres writes a polygon as ((x,y),(x,y),…); a ring comes back closed. */
const parseRing = (area: string): [number, number][] => {
  const ring = JSON.parse(area.replaceAll('(', '[').replaceAll(')', ']')) as [number, number][];
  const [first] = ring;
  const last = ring.at(-1)!;
  return first[0] === last[0] && first[1] === last[1] ? ring : [...ring, first];
};

const inScope = (scope: PlaceScope): RawBuilder<SqlBool> => {
  if ('landmarkId' in scope) {
    return sql<SqlBool>`asset.id in (
      select asset_landmark."assetId" from asset_landmark
      where asset_landmark."landmarkId" = ${scope.landmarkId} and ${validLandmarkMatch()}
    )`;
  }
  if ('circle' in scope) {
    const { latitude, longitude, radiusMeters } = scope.circle;
    const centre = sql`ll_to_earth_public(${latitude}::float8, ${longitude}::float8)`;
    const photo = sql`ll_to_earth_public(asset_exif.latitude, asset_exif.longitude)`;
    return sql<SqlBool>`(asset_exif.latitude is not null and asset_exif.longitude is not null
      and earth_box(${centre}, ${radiusMeters}::float8) @> ${photo}
      and earth_distance(${centre}, ${photo}) <= ${radiusMeters}::float8)`;
  }
  const { city, state, country } = scope;
  return sql<SqlBool>`(asset_exif.city = ${city}
    ${state === undefined ? sql`` : sql`and asset_exif.state = ${state}`}
    ${country === undefined ? sql`` : sql`and asset_exif.country = ${country}`})`;
};

const placeAssets = (db: Kysely<DB>, ownerId: string, options: HiddenContentQueryOptions, scope?: PlaceScope) =>
  db
    .selectFrom('asset')
    .innerJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
    .where('asset.ownerId', '=', ownerId)
    .where(isTimelineVisible('asset', options.revealLockedOwnerId))
    .where(libraryScopePredicate(LibraryScope.Personal))
    .where('asset.deletedAt', 'is', null)
    .$call((qb) => withHiddenContentFilter(qb, options))
    .$if(scope !== undefined, (qb) => qb.where(inScope(scope!)));

// ---------------------------------------------------------------------------
// S6: outlines
// ---------------------------------------------------------------------------

export type LandmarkOutlineRow = { id: string; name: string; kind: string; areas: [number, number][][] };

/** The outlines touching `area` that are at least `minDegrees` across, the best known first. */
export const getLandmarkOutlines = async (
  db: Kysely<DB>,
  { west, south, east, north }: MapArea,
  minDegrees: number,
): Promise<LandmarkOutlineRow[]> => {
  const boxes = (
    west <= east
      ? [[west, east]]
      : [
          [west, 180],
          [-180, east],
        ]
  ) as [number, number][];
  const inView = sql.join(
    boxes.map(
      ([left, right]) =>
        sql`box(landmark_area.area) && box(point(${left}::float8, ${south}::float8), point(${right}::float8, ${north}::float8))`,
    ),
    sql` or `,
  );
  const { rows } = await sql<{ id: string; name: string; kind: string; areas: string[] }>`
    select landmark.id, landmark.name, landmark.kind, array_agg(landmark_area.area::text order by landmark_area.id) as areas
    from landmark_area
    inner join landmark on landmark.id = landmark_area."landmarkId"
    where (${inView})
      and greatest(width(box(landmark_area.area)), height(box(landmark_area.area))) >= ${minDegrees}::float8
    group by landmark.id
    order by landmark.rank desc, landmark.id
    limit ${OUTLINE_LIMIT}
  `.execute(db);
  return rows.map(({ areas, ...row }) => ({ ...row, areas: areas.map((area) => parseRing(area)) }));
};

// ---------------------------------------------------------------------------
// S7: attractions close by
// ---------------------------------------------------------------------------

export type AttractionRow = {
  id: string;
  name: string;
  kind: string;
  latitude: number;
  longitude: number;
  /** Metres from the viewer's nearest photo to its nearest edge, 0 inside it. */
  distance: number | null;
};

/** Metres in one degree of latitude on the sphere `earthdistance` measures on. */
const METERS_PER_DEGREE = 111_319.9;
/** No two points of a cell of 0.1 degrees are farther apart than this. */
const CELL_METERS = 16_000;
/** Farther than this from an edge a flat map is no longer near enough, and its circle is. */
const FLAT_METERS = 300_000;

/**
 * Metres from a point to the edge of a place `shape` drew: 0 inside. A place without an outline is its circle.
 */
const metersToEdge = (place: string, point: string) => {
  const column = (name: string) => sql.ref(`${place}.${name}`);
  const latitude = sql.ref(`${point}.latitude`);
  const longitude = sql.ref(`${point}.longitude`);
  const centre = metersBetween(column('latitude'), column('longitude'), latitude, longitude);
  return sql<number>`(case when ${column('rings')} is null or ${centre} > ${column('radiusM')} + ${sql.lit(FLAT_METERS)}
    then greatest(0, ${centre} - ${column('radiusM')})
    else (select min(ring <-> point((${longitude} + 360 * round((${column('longitude')} - ${longitude}) / 360)) * ${column('narrow')}, ${latitude}))
      from unnest(${column('rings')}) ring) * ${sql.lit(METERS_PER_DEGREE)} end)`;
};

/** The landmark `id`, with its outlines on a flat map true to scale at their centre. */
const shape = (id: RawBuilder<unknown>) => sql`
  select l.id, l.latitude, l.longitude, l."radiusM", cos(radians(l.latitude)) as narrow, (
    select array_agg((
      select string_agg(format('(%s,%s)', (corner->>0)::float8 * cos(radians(l.latitude)), corner->>1), ',')
      from jsonb_array_elements(translate(landmark_area.area::text, '()', '[]')::jsonb) corner
    )::polygon) from landmark_area where landmark_area."landmarkId" = l.id
  ) as rings
  from landmark l where l.id = ${id}`;

/**
 * Attractions the viewer has no visible photo at, best known first: those near their photos (of one place, with
 * `scope`), or with `name` any in the world of that name in any language. A wide place, such as a park, is near when
 * its edge is, however far its centre.
 *
 * Photos are first counted into cells of about 10 km, which find the attractions, then into points of about 100 m,
 * which measure the distance: nothing here depends on how many photos were taken at one spot.
 */
export const getCloseByAttractions = async (
  db: Kysely<DB>,
  ownerId: string,
  options: HiddenContentQueryOptions,
  { scope, name, take }: { scope?: PlaceScope; name?: string; take: number },
): Promise<AttractionRow[]> => {
  const points = placeAssets(db, ownerId, options, scope)
    .where(located)
    .select([
      sql<number>`round(asset_exif.latitude::numeric, 3)::float8`.as('latitude'),
      sql<number>`round(asset_exif.longitude::numeric, 3)::float8`.as('longitude'),
    ])
    .distinct();
  const visited = placeAssets(db, ownerId, options)
    .innerJoin('asset_landmark', 'asset_landmark.assetId', 'asset.id')
    .where(validLandmarkMatch())
    .select('asset_landmark.landmarkId');
  const pattern = name === undefined ? undefined : `%${escapeLike(name)}%`;
  const cellReach = sql.lit(CLOSE_BY_METERS + CELL_METERS);
  const found =
    pattern === undefined
      ? sql`l.id in (
          select near.id from cell inner join landmark near
            on earth_box(ll_to_earth_public(cell.latitude, cell.longitude), ${cellReach} + ${sql.lit(LANDMARK_WIDE_RADIUS_M)})
              @> ll_to_earth_public(near.latitude, near.longitude)
          union
          select wide.id from landmark wide where wide."radiusM" > ${sql.lit(LANDMARK_WIDE_RADIUS_M)} and exists (
            select from cell
            where abs(cell.latitude - wide.latitude) * ${sql.lit(METERS_PER_DEGREE)} <= wide."radiusM" + ${cellReach}
              and ${metersBetween(sql`cell.latitude`, sql`cell.longitude`, sql`wide.latitude`, sql`wide.longitude`)} <= wide."radiusM" + ${cellReach}))`
      : sql`(f_unaccent(l.name) ilike f_unaccent(${pattern}) or exists (
          select from jsonb_each_text(l.names) other where f_unaccent(other.value) ilike f_unaccent(${pattern})))`;
  // How far a cell's points can be from the cell on an outline's flat map, which stretches the longitudes nearer a pole
  // than its centre; the last hundredth and ten metres are slack.
  const spread = sql`(cell.reach * greatest(1, shaped.narrow / cos(radians(least(89.9, abs(cell.latitude))))) * 1.01 + 10)`;
  const near =
    pattern === undefined
      ? sql`exists (
          select from cell inner join spot on spot."cellLat" = cell."cellLat" and spot."cellLon" = cell."cellLon"
          where ${metersToEdge('shaped', 'cell')} - ${spread} <= ${sql.lit(CLOSE_BY_METERS)} and ${metersToEdge('shaped', 'spot')} <= ${sql.lit(CLOSE_BY_METERS)})`
      : sql`true`;
  const { rows } = await sql<AttractionRow>`
    with spot as materialized (
      select *, round(latitude::numeric, 1) as "cellLat", round(longitude::numeric, 1) as "cellLon" from (${points}) p
    ), cell as materialized (
      select "cellLat", "cellLon", middle.latitude, middle.longitude,
        max(${metersBetween(sql`middle.latitude`, sql`middle.longitude`, sql`spot.latitude`, sql`spot.longitude`)}) as reach
      from (
        select "cellLat", "cellLon", avg(latitude) as latitude, avg(longitude) as longitude from spot group by 1, 2
      ) middle inner join spot using ("cellLat", "cellLon")
      group by 1, 2, 3, 4
    ), visited as materialized (
      select distinct "landmarkId" from (${visited}) v
    ), candidate as materialized (
      select l.id, l.rank from landmark l where l.id not in (select "landmarkId" from visited) and ${found}
    ), shaped as materialized (
      -- best known first and one at a time, so outlines are drawn and measured only until enough are near
      select shaped.* from (select id from candidate order by rank desc, id offset 0) best
      cross join lateral (${shape(sql`best.id`)} offset 0) shaped
      where ${near}
      limit ${take}
    ),
    away as materialized (
      select shaped.id, cell."cellLat", cell."cellLon", ${metersToEdge('shaped', 'cell')} as distance, ${spread} as spread
      from shaped cross join cell
    ),
    near_cell as materialized (
      -- every cell that can hold the nearest point: its least distance is within the smallest greatest one
      select * from (select *, min(distance + spread) over (partition by id) as most from away) a
      where distance - spread <= most
    ), nearest as (
      select shaped.id, min(${metersToEdge('shaped', 'spot')}) as distance
      from near_cell inner join shaped on shaped.id = near_cell.id
      inner join spot on spot."cellLat" = near_cell."cellLat" and spot."cellLon" = near_cell."cellLon"
      group by shaped.id
    )
    select l.id, l.name, l.kind, l.latitude, l.longitude, nearest.distance
    from shaped inner join landmark l on l.id = shaped.id left join nearest on nearest.id = shaped.id
    order by l.rank desc, l.id
  `.execute(db);
  return rows;
};

// ---------------------------------------------------------------------------
// S9: highlights
// ---------------------------------------------------------------------------

export type HighlightRow = PlaceNames & {
  kind: 'origin' | 'highest' | 'farthest' | 'newest';
  id: string;
  latitude: number;
  longitude: number;
  localDateTime: Date;
  value: number | null;
  placeNamesLocalized?: PlaceNamesLocalized;
};

/**
 * The highest photo, the one farthest from `home`, and the first photo in the city first visited last. Without a
 * `home`, distances are from the 0.1 degree square (about 10 km) that holds the most photos, as in the Insights
 * report; the `origin` row is then a photo of the city most of those are in.
 */
export const getPlaceHighlights = async (
  db: Kysely<DB>,
  ownerId: string,
  options: HiddenContentQueryOptions,
  home?: Point,
): Promise<HighlightRow[]> => {
  const photos = placeAssets(db, ownerId, options)
    .where(located)
    .select([
      'asset.id',
      'asset.localDateTime',
      'asset_exif.latitude',
      'asset_exif.longitude',
      'asset_exif.altitude',
      'asset_exif.city',
      'asset_exif.state',
      'asset_exif.country',
    ])
    .select(sql<boolean>`asset."dateAccuracy" is null and ${hasGoodDate('asset')}`.as('dated'));
  const cellLat = sql`round(latitude::numeric, 1)::float8`;
  const cellLon = sql`round(longitude::numeric, 1)::float8`;
  const columns = sql`id, city, state, country, "localDateTime"`;
  const { rows } = await sql<HighlightRow>`
    with photo as materialized (${photos}),
    origin as materialized (${
      home
        ? sql`select ${home.latitude}::float8 as latitude, ${home.longitude}::float8 as longitude`
        : sql`select ${cellLat} as latitude, ${cellLon} as longitude from photo
            group by 1, 2 order by count(*) desc, 1, 2 limit 1`
    }),
    usual as (
      select (array_agg(id order by id))[1] as id from photo, origin
      where ${
        home
          ? sql`false`
          : sql`${sql`round(photo.latitude::numeric, 1)::float8`} = origin.latitude
        and round(photo.longitude::numeric, 1)::float8 = origin.longitude`
      }
      group by city, state, country order by city is null, count(*) desc, 1 limit 1
    ),
    visited as materialized (
      select distinct on (city, state, country) ${columns}, latitude, longitude from photo
      where city is not null and dated order by city, state, country, "localDateTime", id
    )
    (select 'origin' as kind, ${columns}, origin.latitude, origin.longitude, null::float8 as value
      from photo, origin where id = (select id from usual))
    union all
    (select 'highest', ${columns}, latitude, longitude, altitude from photo
      where altitude is not null order by altitude desc, id limit 1)
    union all
    (select 'farthest', photo.id, photo.city, photo.state, photo.country, photo."localDateTime",
        photo.latitude, photo.longitude,
        ${metersBetween(sql`origin.latitude`, sql`origin.longitude`, sql`photo.latitude`, sql`photo.longitude`)} as value
      from photo, origin order by value desc, photo.id limit 1)
    union all
    (select 'newest', ${columns}, latitude, longitude, null from visited
      where (select count(*) from visited) > 1 order by "localDateTime" desc, id limit 1)
  `.execute(db);
  return rows;
};

// ---------------------------------------------------------------------------
// S10: one place
// ---------------------------------------------------------------------------

export type PlaceRow = {
  assetCount: number;
  coverAssetId: string | null;
  firstTakenAt: string | null;
  lastTakenAt: string | null;
  lowest: number | null;
  highest: number | null;
  west: number | null;
  south: number | null;
  east: number | null;
  north: number | null;
  days: { day: string; count: number; assetIds: string[] }[];
  people: { id: string; name: string; updatedAt: string; assetCount: number }[];
  towns: (PlaceNames & { city: string; assetCount: number; coverAssetId: string })[];
  landmarks: { id: string; name: string; kind: string; assetCount: number; coverAssetId: string }[];
  stops: { name: string; relation: 'at' | 'near'; assetCount: number; coverAssetId: string }[];
};

/** Everything a place's own page shows, from one read of its photos. */
export const getPlace = async (
  db: Kysely<DB>,
  ownerId: string,
  options: HiddenContentQueryOptions,
  scope: PlaceScope,
): Promise<PlaceRow> => {
  const photos = placeAssets(db, ownerId, options, scope)
    .select([
      'asset.id as assetId',
      'asset.localDateTime',
      'asset.width',
      'asset.height',
      'asset_exif.latitude',
      'asset_exif.longitude',
      'asset_exif.altitude',
      'asset_exif.city',
      'asset_exif.state',
      'asset_exif.country',
    ])
    .select(sql<boolean>`asset."dateAccuracy" is null and ${hasGoodDate('asset')}`.as('dated'));
  const cover = sql`(array_agg(matched."assetId" order by ${bestLandmarkCover}))[1]`;
  const scored = sql`matched left join asset_best_photo_score on asset_best_photo_score."assetId" = matched."assetId"`;
  const list = (query: RawBuilder<unknown>) => sql`(select coalesce(json_agg(item), '[]') from (${query}) item)`;
  const { rows } = await sql<PlaceRow>`
    with matched as materialized (${photos}),
    met as (
      select f."assetId", f."personGroupId" from matched inner join asset_face f on f."assetId" = matched."assetId"
        where f."deletedAt" is null and f."isVisible" and f."personGroupId" is not null
      union
      select v."assetId", v."personGroupId" from matched inner join video_face v on v."assetId" = matched."assetId"
        where v."personGroupId" is not null
    )
    select count(*)::int as "assetCount", ${cover} as "coverAssetId",
      to_char(min("localDateTime") filter (where dated) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "firstTakenAt",
      to_char(max("localDateTime") filter (where dated) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "lastTakenAt",
      min(altitude) as lowest, max(altitude) as highest,
      min(longitude) as west, min(latitude) as south, max(longitude) as east, max(latitude) as north,
      ${list(sql`
        select ("localDateTime" at time zone 'UTC')::date::text as day, count(*)::int as count,
          (array_agg("assetId" order by "localDateTime", "assetId"))[1:${sql.lit(VISIT_PREVIEWS)}] as "assetIds"
        from matched where dated group by 1 order by 1`)} as days,
      ${list(sql`
        select p."personGroupId" as id, p.name, p."updatedAt", met.count as "assetCount"
        from (select "personGroupId", count(*)::int as count from met group by 1) met
        inner join person p on p."personGroupId" = met."personGroupId" and p."ownerId" = ${ownerId}::uuid
        where p.name != '' and not p."isHidden"
        order by met.count desc, p.name, p."personGroupId" limit ${PLACE_LIST_LIMIT}`)} as people,
      ${
        'city' in scope
          ? sql`'[]'::json`
          : list(sql`
        select city, state, country, count(*)::int as "assetCount", ${cover} as "coverAssetId"
        from ${scored} where city is not null
        group by city, state, country order by 4 desc, 1, 2, 3 limit ${PLACE_LIST_LIMIT}`)
      } as towns,
      ${list(sql`
        select landmark.id, landmark.name, landmark.kind, count(*)::int as "assetCount", ${cover} as "coverAssetId"
        from (
          select matched.*, landmark.id as "landmarkId",
            row_number() over (partition by matched."assetId" order by ${mostSpecificLandmark}) as position
          from matched
          inner join asset_landmark at on at."assetId" = matched."assetId" and at.inference is null
          inner join landmark on landmark.id = at."landmarkId"
          ${'landmarkId' in scope ? sql`where landmark.id != ${scope.landmarkId}` : sql``}
        ) matched
        inner join landmark on landmark.id = matched."landmarkId"
        left join asset_best_photo_score on asset_best_photo_score."assetId" = matched."assetId"
        group by landmark.id
        having bool_or(matched.position = 1) or landmark."radiusM" > ${LANDMARK_WIDE_RADIUS_M}
        order by 4 desc, landmark.id limit ${PLACE_LIST_LIMIT}`)} as landmarks,
      ${list(sql`
        select (array_agg(i.insight->>'name' order by i."createdAt" desc))[1] as name, min(i.insight->>'relation') as relation,
          count(*)::int as "assetCount", ${cover} as "coverAssetId"
        from ${scored}
        inner join asset_location_insight i on i."assetId" = matched."assetId" and not i.dismissed
          and i.insight is not null and i.latitude = matched.latitude and i.longitude = matched.longitude
        group by i.insight->>'placeId' order by 3 desc, 1 limit ${PLACE_LIST_LIMIT}`)} as stops
    from ${scored}
  `.execute(db);
  return rows[0];
};

export const getLandmark = (db: Kysely<DB>, id: string) =>
  db.selectFrom('landmark').select(['id', 'name', 'kind']).where('id', '=', id).executeTakeFirst();

// ---------------------------------------------------------------------------
// S12: then and now
// ---------------------------------------------------------------------------

export type ThenAndNowRow = PlaceNames & {
  thenId: string;
  thenAt: Date;
  id: string;
  nowAt: Date;
  years: number;
  distance: number;
};

/** The side of the grid's steps in degrees of latitude: a little over `THEN_AND_NOW_METERS`. */
const SPOT_STEP = THEN_AND_NOW_METERS / 111_000;

/**
 * Pairs of photos of one spot, ten years or more apart, the most alike first; at most one pair per spot. A pair that
 * is known to look different is left out, and one without vectors to compare comes last.
 *
 * Squares two steps wide overlap by one step, so any two photos near enough share a square; a photo is in four. The
 * work is bounded whatever the library: at most 600 squares, those with the longest history, and in each at most 12
 * older and 12 newer days with one photo a day.
 */
export const getThenAndNow = async (
  db: Kysely<DB>,
  ownerId: string,
  options: HiddenContentQueryOptions,
  scope: PlaceScope | undefined,
  take: number,
): Promise<ThenAndNowRow[]> => {
  const photos = placeAssets(db, ownerId, options, scope)
    .where(located)
    .where('asset.type', '=', AssetType.Image)
    .where(sql<SqlBool>`asset."dateAccuracy" is distinct from 'decade'`)
    .where(hasGoodDate('asset'))
    .select(['asset.id', 'asset.localDateTime', 'asset_exif.latitude', 'asset_exif.longitude'])
    .select(sql<number>`extract(year from asset."localDateTime" at time zone 'UTC')::int`.as('year'));
  const years = sql.lit(THEN_AND_NOW_YEARS);
  // ponytail: columns do not join across 180 degrees, and are too narrow within about 110 km of a pole, so a pair
  // there can be missed. Wrap the columns, and give the polar rows one column, if that ever matters.
  const step = sql.lit(SPOT_STEP);
  const day = sql`("localDateTime" at time zone 'UTC')::date`;
  const { rows } = await sql<ThenAndNowRow & Point>`
    with photo as materialized (${photos}),
    placed as materialized (
      select photo.*, "row", floor(longitude / wide)::int - east as "column"
      from photo
      cross join lateral (values (floor(latitude / ${step})::int), (floor(latitude / ${step})::int - 1)) rows("row")
      -- degrees of longitude narrow towards the poles, so a row's columns are as wide as its narrower edge needs
      cross join lateral (
        select ${step} / cos(radians(least(89, greatest(abs("row"), abs("row" + 2)) * ${step}))) as wide
      ) width
      cross join (values (0), (1)) columns(east)
    ),
    spot as materialized (
      select "row", "column", min(year) as first, max(year) as last from placed
      group by 1, 2 having max(year) - min(year) >= ${years}
      order by max(year) - min(year) desc, count(*) desc, 1, 2 limit 600
    ),
    daily as (
      select distinct on ("row", "column", ${day}) placed.*, spot.first, spot.last
      from placed inner join spot using ("row", "column")
      order by "row", "column", ${day}, "localDateTime", id
    ),
    older as materialized (
      select * from (select *, row_number() over (partition by "row", "column" order by md5(id::text)) as pick
        from daily where year <= last - ${years}) d where pick <= 12
    ),
    newer as materialized (
      select * from (select *, row_number() over (partition by "row", "column" order by md5(id::text)) as pick
        from daily where year >= first + ${years}) d where pick <= 12
    ),
    pair as materialized (
      select distinct on (older.id, newer.id) older."row", older."column",
        older.id as "thenId", older."localDateTime" as "thenAt", newer.id, newer."localDateTime" as "nowAt",
        newer.latitude, newer.longitude, newer.year - older.year as years,
        ${metersBetween(sql`older.latitude`, sql`older.longitude`, sql`newer.latitude`, sql`newer.longitude`)} as distance
      from older inner join newer using ("row", "column")
      where newer."localDateTime" >= older."localDateTime" + make_interval(years => ${years})
      order by older.id, newer.id, older."row", older."column"
    ),
    compared as (
      select pair.*, case when ${clipSpaceOf('old_look.producerModelKey')} is not distinct from ${clipSpaceOf('new_look.producerModelKey')}
        then old_look.embedding <=> new_look.embedding end as looks
      from pair
      left join smart_search old_look on old_look."assetId" = pair."thenId"
      left join smart_search new_look on new_look."assetId" = pair.id
      where distance <= ${THEN_AND_NOW_METERS}
    ),
    best as (
      select distinct on ("row", "column") * from compared
      where looks is null or looks <= ${THEN_AND_NOW_LOOKS}
      order by "row", "column", looks nulls last, years desc, "thenId", id
    )
    select best."thenId", best."thenAt", best.id, best."nowAt", best.years, best.distance, best.latitude, best.longitude,
      asset_exif.city, asset_exif.state, asset_exif.country
    from best inner join asset_exif on asset_exif."assetId" = best.id
    order by best.looks nulls last, best.years desc, best.id
  `.execute(db);
  // squares overlap, so a spot can have a pair in several: only its best stays
  const kept: (ThenAndNowRow & Point)[] = [];
  for (const row of rows) {
    if (kept.length < take && kept.every((other) => distanceMeters(other, row) > 2 * THEN_AND_NOW_METERS)) {
      kept.push(row);
    }
  }
  return kept.map(({ latitude: _, longitude: __, ...row }) => row);
};
