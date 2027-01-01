import { Injectable } from '@nestjs/common';
import isoCountries from 'i18n-iso-countries';
import { type Expression, type Insertable, type Kysely, type NotNull, type SqlBool, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import readLine from 'node:readline';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, gunzipSync } from 'node:zlib';
import type { CommunityTables } from 'src/schema/tables/asset-community.table.js';
import type { CommunityState } from 'src/types.js';
import type { HiddenContentQueryOptions } from 'src/utils/hidden-content.js';
import type { LockedVisibilityOptions } from 'src/utils/locked-visibility.js';
import { LANDMARK_MAX_RADIUS_M, citiesFile, reverseGeocodeMaxDistance } from 'src/constants.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { DummyValue, GenerateSql } from 'src/decorators.js';
import { AssetType, AssetVisibility, LibraryScope, StorageFolder, SystemMetadataKey } from 'src/enum.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import {
  type PlaceParts,
  type PlaceScope,
  getCloseByAttractions,
  getLandmark,
  getLandmarkOutlines,
  getPlace,
  getPlaceHighlights,
  getThenAndNow,
  getTowns,
} from 'src/repositories/internal/place-queries.js';
import {
  LandmarkPassState,
  advanceLandmarkPass,
  inferLandmarks,
  landmarkDonorSignature,
  landmarkPassState,
  setLandmarkPassState,
} from 'src/repositories/landmark-inference.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { DB } from 'src/schema/index.js';
import { GeodataCommunityTable } from 'src/schema/tables/geodata-community.table.js';
import { GeodataPlaceNameTable } from 'src/schema/tables/geodata-place-name.table.js';
import { GeodataPlacesTable } from 'src/schema/tables/geodata-places.table.js';
import { LandmarkAreaTable, LandmarkTable } from 'src/schema/tables/landmark.table.js';
import { NaturalEarthCountriesTable } from 'src/schema/tables/natural-earth-countries.table.js';
import { UserPlaceTable } from 'src/schema/tables/user-place.table.js';
import { albumContentIds, assetInAlbums } from 'src/utils/album-subtree.js';
import { anyUuid, asUuid, withAlbumVisibility, withHiddenContentFilter } from 'src/utils/database.js';
import { favoriteFor } from 'src/utils/favorite.js';
import { libraryScopePredicate } from 'src/utils/library-scope.js';
import { isTimelineVisible, visibilityIs } from 'src/utils/locked.js';
import { type NearestPlace, linkGeonames, parsePlaceNameLine } from 'src/utils/place-names.js';

export interface MapMarkerSearchOptions extends HiddenContentQueryOptions {
  isArchived?: boolean;
  isFavorite?: boolean;
  fileCreatedBefore?: Date;
  fileCreatedAfter?: Date;
}

/** Geographic bounding box; `west > east` spans the antimeridian. */
export interface MapArea {
  west: number;
  south: number;
  east: number;
  north: number;
}

export interface MapMarkerPageOptions extends MapMarkerSearchOptions {
  area?: MapArea;
  skip?: number;
  take?: number;
}

/** Screen-pixel cell width at the requested zoom used for server-side marker clustering. */
export const MAP_CELL_PX = 32;
/** Item count threshold at or below which individual markers are returned without clustering. */
export const MAP_SINGLES_LIMIT = 2000;

/** Filter options for markers inside a specific album. */
export interface AlbumMapMarkerSearchOptions {
  isArchived?: boolean;
  isFavorite?: boolean;
  fileCreatedBefore?: Date;
  fileCreatedAfter?: Date;
  favoriteOwnerId?: string;
  onlyOwnerId?: string;
  /** FL-2279: a shared space's map holds what is linked into it too; a shared link sees only its own items. */
  withSpaceContent?: boolean;
}

export interface GeoPoint {
  latitude: number;
  longitude: number;
}

export interface ReverseGeocodeResult {
  country: string | null;
  state: string | null;
  city: string | null;
}

interface MapSchema extends DB, CommunityTables {
  geodata_places_tmp: GeodataPlacesTable;
  naturalearth_countries_tmp: NaturalEarthCountriesTable;
}

type LandmarkIconMeta = { background: string; tile: boolean };
type GeonameIdIndex = { admin1: Map<string, number>; countries: Map<string, number> };

const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;
const LANDMARK_QID_PATTERN = /^Q\d{1,18}$/;
const HEX_COLOR_PATTERN = /^#[0-9a-f]{6}$/i;
const LANDMARK_ICON_DOWNLOAD_TIMEOUT_MS = 30 * 60_000;
const PLACE_NAME_PACK_MAX_BYTES = 64 * 1024 * 1024;
const PLACE_NAME_PACK_TIMEOUT_MS = 5 * 60_000;
const ZERO_UUID = '00000000-0000-0000-0000-000000000000';
const MAX_CLUSTER_ZOOM = 22;
const GEODATA_BATCH_SIZE = 5000;
const GEODATA_MAX_IN_FLIGHT = 9;

const GEODATA_INDEX_SPECS = [
  ['IDX_geodata_gist_earthcoord', 'gist', sql`ll_to_earth_public(latitude, longitude)`],
  ['idx_geodata_places_alternate_names', 'gin', sql`f_unaccent("alternateNames") gin_trgm_ops`],
  ['idx_geodata_places_name', 'gin', sql`f_unaccent(name) gin_trgm_ops`],
  ['idx_geodata_places_admin1_name', 'gin', sql`f_unaccent("admin1Name") gin_trgm_ops`],
  ['idx_geodata_places_admin2_name', 'gin', sql`f_unaccent("admin2Name") gin_trgm_ops`],
] as const;

const USER_PLACE_FIELDS = ['id', 'name', 'latitude', 'longitude', 'radiusMeters', 'createdAt', 'updatedAt'] as const;

const formatUtcIso = (column: 'asset.fileCreatedAt' | 'asset.localDateTime') =>
  sql<string>`to_char(${sql.ref(column)} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

const baseLocatedAssets = (db: Kysely<MapSchema>) =>
  db
    .selectFrom('asset')
    .innerJoin('asset_exif', (join) =>
      join
        .onRef('asset.id', '=', 'asset_exif.assetId')
        .on('asset_exif.latitude', 'is not', null)
        .on('asset_exif.longitude', 'is not', null),
    )
    .where('asset.deletedAt', 'is', null);

type LocatedAssetsQuery = ReturnType<typeof baseLocatedAssets>;

const filterByArea = (qb: LocatedAssetsQuery, area?: MapArea): LocatedAssetsQuery => {
  if (!area) {
    return qb;
  }
  const { west, south, east, north } = area;
  return qb
    .where('asset_exif.latitude', '>=', south)
    .where('asset_exif.latitude', '<=', north)
    .where((eb) =>
      west <= east
        ? eb.and([eb('asset_exif.longitude', '>=', west), eb('asset_exif.longitude', '<=', east)])
        : eb.or([eb('asset_exif.longitude', '>=', west), eb('asset_exif.longitude', '<=', east)]),
    );
};

export type MapCell = {
  key: number;
  id: string;
  lat: number;
  lon: number;
  count: number;
  videos: number;
  west: number;
  south: number;
  east: number;
  north: number;
  city: string | null;
  state: string | null;
  country: string | null;
};

/** One cell for each place on the grid; where both have items, the first names it. Neither list is changed. */
export const mergeMapCells = (cells: MapCell[], more: MapCell[]): MapCell[] => {
  const merged = new Map(cells.map((cell) => [cell.key, cell]));
  for (const cell of more) {
    const into = merged.get(cell.key);
    const count = (into?.count ?? 0) + cell.count;
    merged.set(
      cell.key,
      into
        ? {
            ...into,
            count,
            videos: into.videos + cell.videos,
            lat: (into.lat * into.count + cell.lat * cell.count) / count,
            lon: (into.lon * into.count + cell.lon * cell.count) / count,
            west: Math.min(into.west, cell.west),
            south: Math.min(into.south, cell.south),
            east: Math.max(into.east, cell.east),
            north: Math.max(into.north, cell.north),
          }
        : cell,
    );
  }
  return merged.values().toArray();
};

const itemsIn = (cells: { count: number }[]) => cells.reduce((sum, { count }) => sum + count, 0);

const areaOf = ({ lat, lon }: { lat: number; lon: number }): MapArea => ({
  west: lon,
  south: lat,
  east: lon,
  north: lat,
});

const boundsAround = (areas: MapArea[]): MapArea | null => {
  if (areas.length === 0) {
    return null;
  }
  const bounds = { west: 180, south: 90, east: -180, north: -90 };
  for (const area of areas) {
    bounds.west = Math.min(bounds.west, area.west);
    bounds.south = Math.min(bounds.south, area.south);
    bounds.east = Math.max(bounds.east, area.east);
    bounds.north = Math.max(bounds.north, area.north);
  }
  return bounds;
};

@Injectable()
export class MapRepository {
  private iconCache?: { file: string; mtimeMs: number; icons: Map<string, LandmarkIconMeta> };
  private geonameIdCache?: GeonameIdIndex;

  constructor(
    private configRepository: ConfigRepository,
    private metadataRepository: SystemMetadataRepository,
    private logger: LoggingRepository,
    @InjectKysely() private db: Kysely<MapSchema>,
  ) {
    this.logger.setContext(MapRepository.name);
  }

  /** Returns the loaded landmark brand icon metadata keyed by landmark id, reloading when `icons.json` changes. */
  getLandmarkIcons(): Map<string, LandmarkIconMeta> {
    const manifestFile = join(this.resolveLandmarkIconDir(), 'icons.json');
    try {
      const { mtimeMs } = statSync(manifestFile);
      if (this.iconCache?.file !== manifestFile || this.iconCache.mtimeMs !== mtimeMs) {
        const parsed = JSON.parse(readFileSync(manifestFile, 'utf8')) as Record<string, LandmarkIconMeta>;
        this.iconCache = { file: manifestFile, mtimeMs, icons: new Map(Object.entries(parsed)) };
      }
      return this.iconCache.icons;
    } catch {
      return new Map();
    }
  }

  /** Resolves the PNG file path for a validated landmark id if a brand icon exists. */
  getLandmarkIconPath(id: string): string | undefined {
    const icons = this.getLandmarkIcons();
    const manifestFile = this.iconCache?.file;
    return icons.has(id) && manifestFile ? join(dirname(manifestFile), `${id}.png`) : undefined;
  }

  /** Downloads, verifies via SHA-256, unpacks, and atomically activates the landmark icon pack. */
  async installLandmarkIcons(pack: { url: string; sha256: string }): Promise<boolean> {
    const activeLink = this.resolveInstalledIconLink();
    if (!activeLink || (await readFile(join(activeLink, 'pack.sha256'), 'utf8').catch(() => '')) === pack.sha256) {
      return false;
    }

    if (!SHA256_HEX_PATTERN.test(pack.sha256)) {
      throw new Error('The icon pack checksum is malformed');
    }

    const cacheRoot = dirname(activeLink);
    await mkdir(cacheRoot, { recursive: true });
    const stagingDir = await mkdtemp(join(cacheRoot, '.tmp-'));
    const versionDir = join(cacheRoot, pack.sha256);
    const stagingLink = `${stagingDir}.link`;

    try {
      const archivePath = join(stagingDir, 'pack.ndjson.gz');
      await this.downloadVerifiedPack(pack, archivePath);
      const manifest = await this.unpackIconArchive(archivePath, stagingDir);

      await rm(archivePath);
      await writeFile(join(stagingDir, 'icons.json'), JSON.stringify(manifest));
      await writeFile(join(stagingDir, 'pack.sha256'), pack.sha256);

      try {
        await rename(stagingDir, versionDir);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? '';
        const existingSha = await readFile(join(versionDir, 'pack.sha256'), 'utf8').catch(() => '');
        if (!['EEXIST', 'ENOTEMPTY'].includes(code) || existingSha !== pack.sha256) {
          throw error;
        }
      }

      await symlink(basename(versionDir), stagingLink);
      await rename(stagingLink, activeLink);
      return true;
    } finally {
      await rm(stagingLink, { force: true });
      await rm(stagingDir, { recursive: true, force: true });
    }
  }

  /** Imports bundled geodata, country boundaries, and landmarks when newer than the last recorded import. */
  async init(): Promise<boolean> {
    this.logger.log('Initializing metadata repository');
    const { resourcePaths } = this.configRepository.getEnv();
    const geodataDate = await readFile(resourcePaths.geodata.dateFile, 'utf8');

    const geocodingState = await this.metadataRepository.get(SystemMetadataKey.ReverseGeocodingState);
    if (geocodingState?.lastUpdate === geodataDate) {
      await this.importCommunities(geodataDate);
      const existingLandmark = await this.db.selectFrom('landmark').select('id').limit(1).executeTakeFirst();
      if (existingLandmark) {
        return false;
      }

      await this.setPlacesRestoring(true);
      return this.importLandmarks();
    }

    await this.setPlacesRestoring(true);
    await Promise.all([this.importGeodata(), this.importNaturalEarthCountries(), this.importLandmarks()]);
    await this.importCommunities(geodataDate);

    await this.metadataRepository.set(SystemMetadataKey.ReverseGeocodingState, {
      lastUpdate: geodataDate,
      lastImportFileName: citiesFile,
      restoring: true,
    });

    this.logger.log('Geodata import completed');
    return true;
  }

  /** Updates the `restoring` flag in reverse geocoding metadata without altering other fields. */
  async setPlacesRestoring(restoring: boolean): Promise<void> {
    const state = await this.metadataRepository.get(SystemMetadataKey.ReverseGeocodingState);
    if ((state?.restoring ?? false) === restoring) {
      return;
    }
    await this.metadataRepository.set(SystemMetadataKey.ReverseGeocodingState, { ...state, restoring });
  }

  /** Re-matches located assets against the current landmark catalog in bounded slices. */
  async matchAllLandmarks(): Promise<void> {
    await sql`delete from asset_landmark where "landmarkId" not in (select id from landmark)`.execute(this.db);
    const allIds = await this.db.selectFrom('landmark').select('id').orderBy('id').execute();

    for (let offset = 0; offset < allIds.length; offset += 500) {
      const batch = allIds.slice(offset, offset + 500).map(({ id }) => id);
      await this.db.transaction().execute(async (tx) => {
        await tx.deleteFrom('asset_landmark').where('landmarkId', 'in', batch).execute();
        await sql`
          insert into asset_landmark ("assetId", "landmarkId")
          select e."assetId", l.id
          from landmark l
          inner join asset_exif e
            on earth_box(ll_to_earth_public(l.latitude, l.longitude), l."radiusM")
              @> ll_to_earth_public(e.latitude, e.longitude)
            and earth_distance(
              ll_to_earth_public(l.latitude, l.longitude),
              ll_to_earth_public(e.latitude, e.longitude)) <= l."radiusM"
          where l.id in (${sql.join(batch)})
            and l."radiusM" <= ${LANDMARK_MAX_RADIUS_M}
            and (not exists (select from landmark_area a where a."landmarkId" = l.id)
              or exists (select from landmark_area a
                where a."landmarkId" = l.id and a.area @> point(e.longitude, e.latitude)))
          on conflict do nothing
        `.execute(tx);
      });
    }
  }

  /** Loads and caches GeoNames numeric ids for admin1 regions and countries from bundled TSV files. */
  async getGeonameIds(): Promise<GeonameIdIndex> {
    if (!this.geonameIdCache) {
      const { geodata } = this.configRepository.getEnv().resourcePaths;
      const [admin1, countries] = await Promise.all([
        this.readGeonameIdColumn(geodata.admin1, 3),
        this.readGeonameIdColumn(geodata.countries, 16),
      ]);
      this.geonameIdCache = { admin1, countries };
    }
    return this.geonameIdCache;
  }

  /** Links located asset EXIF place names to GeoNames identifiers for one asset or the next unlinked page. */
  async linkAssetGeonames(
    options: { assetId: string } | { after?: string; limit: number },
  ): Promise<{ count: number; last?: string }> {
    const singleAssetId = 'assetId' in options ? options.assetId : undefined;
    const { rows } = await sql<
      { assetId: string; city: string | null; state: string | null; country: string | null } & Partial<NearestPlace>
    >`
      select e."assetId", e.city, e.state, e.country, p.id, p.name, p."admin1Name", p."admin1Code", p."countryCode"
      from asset_exif e
      left join lateral (
        select id, name, "admin1Name", "admin1Code", "countryCode"
        from geodata_places
        where earth_box(ll_to_earth_public(e.latitude, e.longitude), ${reverseGeocodeMaxDistance})
          @> ll_to_earth_public(latitude, longitude)
        order by earth_distance(ll_to_earth_public(e.latitude, e.longitude), ll_to_earth_public(latitude, longitude))
        limit 1
      ) p on true
      where e.latitude is not null and e.longitude is not null
        and ${
          singleAssetId
            ? sql`e."assetId" = ${singleAssetId}::uuid`
            : sql`e."assetId" > ${('after' in options && options.after) || ZERO_UUID}::uuid
                and not exists (select from asset_geoname g where g."assetId" = e."assetId")`
        }
      order by e."assetId"
      limit ${singleAssetId ? 1 : (options as { limit: number }).limit}
    `.execute(this.db);

    if (rows.length === 0) {
      if (singleAssetId) {
        await this.db.deleteFrom('asset_geoname').where('assetId', '=', singleAssetId).execute();
      }
      return { count: 0 };
    }

    const { admin1 } = await this.getGeonameIds();
    const linked = rows.map(({ assetId, city, state, country, id, name, admin1Name, admin1Code, countryCode }) => ({
      assetId,
      ...linkGeonames(
        { city, state, country },
        id && name && countryCode
          ? { id, name, admin1Name: admin1Name ?? null, admin1Code: admin1Code ?? null, countryCode }
          : null,
        admin1,
      ),
    }));

    await sql`
      insert into asset_geoname ("assetId", "cityGeonameId", "admin1GeonameId", "countryCode")
      select link.*
      from unnest(
        ${linked.map(({ assetId }) => assetId)}::uuid[],
        ${linked.map(({ cityGeonameId }) => cityGeonameId)}::int[],
        ${linked.map(({ admin1GeonameId }) => admin1GeonameId)}::int[],
        ${linked.map(({ countryCode }) => countryCode)}::char(2)[]
      ) as link ("assetId", "cityGeonameId", "admin1GeonameId", "countryCode")
      inner join asset on asset.id = link."assetId"
      on conflict ("assetId") do ${
        singleAssetId
          ? sql`update set "cityGeonameId" = excluded."cityGeonameId",
              "admin1GeonameId" = excluded."admin1GeonameId", "countryCode" = excluded."countryCode"`
          : sql`nothing`
      }
    `.execute(this.db);

    return { count: rows.length, last: rows.at(-1)!.assetId };
  }

  /**
   * FL-2487: matches one page of located photos against the communities, for the photos taken before this place data
   * arrived; triggers keep every later change. Computes spatial matches lock-free, then applies writes only for rows
   * whose current EXIF location/city still matches the snapshot read, so concurrent EXIF updates are neither blocked
   * nor overwritten with stale communities.
   */
  async matchCommunities(after: string, limit: number): Promise<{ count: number; changed: number; last?: string }> {
    const { rows: matched } = await sql<{
      assetId: string;
      latitude: number;
      longitude: number;
      city: string;
      communityId: number | null;
      name: string | null;
    }>`
      with page as materialized (
        select "assetId", latitude, longitude, city from asset_exif
        where "assetId" > ${after || ZERO_UUID}::uuid
          and latitude is not null and longitude is not null and city is not null
        order by "assetId"
        limit ${limit}
      ), found as materialized (
        select "assetId", latitude, longitude, city, community_at(latitude, longitude, city) as id from page
      )
      select found."assetId", found.latitude, found.longitude, found.city, g.id as "communityId", g.name
      from found left join geodata_community g on g.id = found.id
      order by found."assetId"
    `.execute(this.db);

    if (matched.length === 0) {
      return { count: 0, changed: 0, last: undefined };
    }

    const payload = JSON.stringify(matched);
    const { rows } = await sql<{ changed: number }>`
      with m as materialized (
        select * from jsonb_to_recordset(${payload}::text::jsonb) as m(
          "assetId" uuid,
          latitude double precision,
          longitude double precision,
          city text,
          "communityId" int,
          name text
        )
      ), unchanged as materialized (
        select m."assetId", m."communityId", m.name
        from m
        inner join asset_exif e on e."assetId" = m."assetId"
        where e.latitude is not distinct from m.latitude
          and e.longitude is not distinct from m.longitude
          and e.city is not distinct from m.city
      ), removed as (
        delete from asset_community a using unchanged u
        where a."assetId" = u."assetId" and u."communityId" is null
        returning 1
      ), written as (
        insert into asset_community ("assetId", "communityId", name)
        select "assetId", "communityId", name from unchanged where "communityId" is not null
        on conflict ("assetId") do update set "communityId" = excluded."communityId", name = excluded.name
          where (asset_community."communityId", asset_community.name)
            is distinct from (excluded."communityId", excluded.name)
        returning 1
      )
      select ((select count(*) from removed) + (select count(*) from written))::int as changed
    `.execute(this.db);

    return {
      count: matched.length,
      changed: rows[0]?.changed ?? 0,
      last: matched.at(-1)?.assetId,
    };
  }

  /** Records how far the matching has come, or that it is done, unless other place data has arrived meanwhile. */
  async advanceCommunityState(from: CommunityState, after: string | undefined): Promise<void> {
    await sql`
      update system_metadata
      set value = jsonb_strip_nulls(jsonb_build_object('lastUpdate', ${from.lastUpdate}::text, 'after', ${after ?? null}::text))
      where key = ${SystemMetadataKey.CommunityState}
        and value->>'lastUpdate' = ${from.lastUpdate} and value->>'after' = ${from.after ?? null}
    `.execute(this.db);
  }

  /** The community each of these photos was taken in, for those that were taken in one. */
  @GenerateSql({ params: [[DummyValue.UUID]] })
  getAssetCommunities(assetIds: string[]) {
    return this.db
      .selectFrom('asset_community')
      .select(['assetId', 'name'])
      .where('assetId', '=', sql<string>`any(${assetIds}::uuid[])`)
      .execute();
  }

  /** Reads GeoNames link rows alongside English city and admin1 names for the given asset ids. */
  @GenerateSql({ params: [[DummyValue.UUID]] })
  getAssetGeonames(assetIds: string[]) {
    return this.db
      .selectFrom('asset_geoname')
      .leftJoin('geodata_places', 'geodata_places.id', 'asset_geoname.cityGeonameId')
      .select([
        'asset_geoname.assetId',
        'asset_geoname.cityGeonameId',
        'asset_geoname.admin1GeonameId',
        'asset_geoname.countryCode',
        'geodata_places.name as cityName',
        'geodata_places.admin1Name',
      ])
      .where('asset_geoname.assetId', '=', sql<string>`any(${assetIds}::uuid[])`)
      .execute();
  }

  /** Fetches localized place names for `geonameIds` in language `lang`. */
  @GenerateSql({ params: ['de', [DummyValue.NUMBER]] })
  getPlaceNames(lang: string, geonameIds: number[]) {
    return this.db
      .selectFrom('geodata_place_name')
      .select(['geonameId', 'name'])
      .where('lang', '=', lang)
      .where('geonameId', '=', sql<number>`any(${geonameIds}::int[])`)
      .execute();
  }

  /** Downloads, verifies, parses, and atomically replaces the localized place-name catalog. */
  async installPlaceNames(pack: { url: string; sha256: string }): Promise<boolean> {
    if (!SHA256_HEX_PATTERN.test(pack.sha256)) {
      throw new Error('The place-name pack checksum is malformed');
    }

    const currentState = await this.metadataRepository.get(SystemMetadataKey.PlaceNamesState);
    if (currentState?.sha256 === pack.sha256) {
      const existing = await this.db.selectFrom('geodata_place_name').select('geonameId').limit(1).executeTakeFirst();
      if (existing) {
        return false;
      }
    }

    const response = await fetch(pack.url, { signal: AbortSignal.timeout(PLACE_NAME_PACK_TIMEOUT_MS) });
    if (!response.ok || !response.body) {
      throw new Error(`${pack.url} answered ${response.status}`);
    }

    const buffers: Buffer[] = [];
    let totalBytes = 0;
    for await (const rawChunk of Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0])) {
      const chunk = rawChunk as Buffer;
      totalBytes += chunk.length;
      if (totalBytes > PLACE_NAME_PACK_MAX_BYTES) {
        throw new Error(`${pack.url} is larger than a place-name pack`);
      }
      buffers.push(chunk);
    }

    const compressed = Buffer.concat(buffers);
    if (createHash('sha256').update(compressed).digest('hex') !== pack.sha256) {
      throw new Error(`${pack.url} does not match its checksum`);
    }

    const entries: Insertable<GeodataPlaceNameTable>[] = [];
    const lines = gunzipSync(compressed, { maxOutputLength: PLACE_NAME_PACK_MAX_BYTES }).toString('utf8').split('\n');
    for (const line of lines) {
      if (!line) {
        continue;
      }
      const parsed = parsePlaceNameLine(line);
      if (!parsed) {
        throw new Error('The place-name pack has a malformed line');
      }
      entries.push(parsed);
    }

    await this.db.transaction().execute(async (tx) => {
      await tx.deleteFrom('geodata_place_name').execute();
      for (let offset = 0; offset < entries.length; offset += GEODATA_BATCH_SIZE) {
        await tx
          .insertInto('geodata_place_name')
          .values(entries.slice(offset, offset + GEODATA_BATCH_SIZE))
          .execute();
      }
    });

    await this.metadataRepository.set(SystemMetadataKey.PlaceNamesState, { sha256: pack.sha256 });
    this.logger.log(`Imported ${entries.length} place names`);
    return true;
  }

  /** Runs local landmark inference for one asset or a bounded background slice. */
  inferLandmarks(assetId?: string, pass?: Parameters<typeof inferLandmarks>[2]): Promise<void> {
    return inferLandmarks(this.db, assetId, pass);
  }

  /** Changes when a located photo that may lend its place to others does: see `landmarkDonorSignature`. */
  landmarkDonorSignature(): Promise<string> {
    return landmarkDonorSignature(this.db);
  }

  /** What the last pass over the whole library was run against, and the photo an unfinished one reached. */
  landmarkPassState(): Promise<LandmarkPassState | undefined> {
    return landmarkPassState(this.db);
  }

  /** A pass begins. With no state, forgets the last pass: the next one looks at every photo. */
  setLandmarkPassState(state?: LandmarkPassState): Promise<void> {
    return setLandmarkPassState(this.db, state);
  }

  /** A pass records its progress or its end; does nothing if its state was forgotten or replaced meanwhile. */
  advanceLandmarkPass(pass: { signature: string; since: string }, state: LandmarkPassState): Promise<void> {
    return advanceLandmarkPass(this.db, pass, state);
  }

  /** Returns located markers inside an album respecting album, locked, and hidden-content visibility. */
  @GenerateSql({ params: [DummyValue.UUID] })
  getAlbumMapMarkers(
    albumId: string,
    options: HiddenContentQueryOptions & LockedVisibilityOptions & AlbumMapMarkerSearchOptions = {},
  ) {
    const { isArchived, isFavorite, fileCreatedAfter, fileCreatedBefore, favoriteOwnerId, onlyOwnerId } = options;
    return this.selectMarkers()
      .$if(!options.withSpaceContent, (qb) =>
        qb.innerJoin('album_asset', 'asset.id', 'album_asset.assetId').where('album_asset.albumId', '=', albumId),
      )
      .$if(Boolean(options.withSpaceContent), (qb) => qb.where(assetInAlbums(albumContentIds(asUuid(albumId)))))
      .$call((qb) => withAlbumVisibility(qb, options.lockedOwnerId))
      .$call((qb) => withHiddenContentFilter(qb, options))
      .$if(isArchived === false, (qb) => qb.where('asset.visibility', '!=', sql.lit(AssetVisibility.Archive)))
      .$if(isFavorite !== undefined && Boolean(favoriteOwnerId), (qb) =>
        qb.where(sql<boolean>`(${favoriteFor(favoriteOwnerId!)}) = ${isFavorite!}`),
      )
      .$if(fileCreatedAfter !== undefined, (qb) => qb.where('asset.fileCreatedAt', '>=', fileCreatedAfter!))
      .$if(fileCreatedBefore !== undefined, (qb) => qb.where('asset.fileCreatedAt', '<=', fileCreatedBefore!))
      .$if(Boolean(onlyOwnerId), (qb) => qb.where('asset.ownerId', '=', onlyOwnerId!))
      .execute();
  }

  @GenerateSql({ params: [DummyValue.UUID, [DummyValue.UUID], [DummyValue.UUID]] })
  getMapMarkers(authUserId: string, ownerIds: string[], albumIds: string[], options: MapMarkerPageOptions = {}) {
    const { area, skip, take } = options;
    return this.selectMarkers(
      filterByArea(this.buildLibraryLocatedQuery(authUserId, ownerIds, albumIds, options), area),
    )
      .$if(take !== undefined, (qb) =>
        qb
          .orderBy('asset.id', 'desc')
          .limit(take!)
          .offset(skip ?? 0),
      )
      .execute();
  }

  /**
   * The located items of `ownerIds` in Web Mercator screen-pixel cells at `zoom`. With `albumIds` instead, what other
   * people have in those albums: apart from the viewer's own, which can be a million and are kept (FL-2529).
   */
  @GenerateSql(
    { name: 'owned', params: [DummyValue.UUID, { ownerIds: [DummyValue.UUID] }, 2] },
    { name: 'shared', params: [DummyValue.UUID, { albumIds: [DummyValue.UUID] }, 2] },
  )
  async getMapCells(
    authUserId: string,
    { ownerIds = [], albumIds = [] }: { ownerIds?: string[]; albumIds?: string[] },
    zoom: number,
    options: MapMarkerPageOptions = {},
  ): Promise<MapCell[]> {
    const cellsAcross = 2 ** Math.min(zoom, MAX_CLUSTER_ZOOM) * (512 / MAP_CELL_PX);
    const gridSize = sql.lit(cellsAcross); // as parameters, the grouped and the selected key would differ
    const clampedLat = sql<number>`greatest(-85, least(85, asset_exif.latitude))`;
    const cellKey = sql<number>`floor((1 - ln(tan(radians(${clampedLat})) + 1 / cos(radians(${clampedLat}))) / pi()) / 2 * ${gridSize}) * ${gridSize} + least(${sql.lit(cellsAcross - 1)}, floor((asset_exif.longitude + 180) / 360 * ${gridSize}))`;

    // named one by one: told only 'not mine', PostgreSQL starts from everything in the albums, 5 s for a million photos
    const others =
      albumIds.length > 0
        ? (await this.db.selectFrom('user').select('id').where('id', '!=', authUserId).execute()).map(({ id }) => id)
        : undefined;
    if (others?.length === 0) {
      return [];
    }

    return this.db
      .selectFrom(
        filterByArea(this.buildLibraryLocatedQuery(authUserId, ownerIds, albumIds, options), options.area)
          .$if(others !== undefined, (qb) => qb.where('asset.ownerId', '=', anyUuid(others!)))
          .select([
            cellKey.as('key'),
            sql<string>`any_value(asset.id)`.as('id'),
            sql<number>`avg(asset_exif.latitude)`.as('lat'),
            sql<number>`avg(asset_exif.longitude)`.as('lon'),
            sql<number>`count(*)::int`.as('count'),
            sql<number>`(count(*) filter (where asset.type = ${sql.lit(AssetType.Video)}))::int`.as('videos'),
            sql<number>`min(asset_exif.longitude)`.as('west'),
            sql<number>`min(asset_exif.latitude)`.as('south'),
            sql<number>`max(asset_exif.longitude)`.as('east'),
            sql<number>`max(asset_exif.latitude)`.as('north'),
          ])
          .groupBy(cellKey)
          .as('cell'),
      )
      .leftJoin('asset_exif', 'asset_exif.assetId', 'cell.id')
      .selectAll('cell')
      .select(['asset_exif.city', 'asset_exif.state', 'asset_exif.country'])
      .execute();
  }

  /** Map clusters at `zoom` from `getMapCells`, returning individual markers below `allBelow`. */
  @GenerateSql({ params: [DummyValue.UUID, [DummyValue.UUID], [DummyValue.UUID], 2, 2000] })
  async getMapClusters(
    authUserId: string,
    ownerIds: string[],
    albumIds: string[],
    zoom: number,
    allBelow: number,
    options: MapMarkerPageOptions = {},
    cells?: MapCell[],
  ) {
    const scoped = () =>
      filterByArea(this.buildLibraryLocatedQuery(authUserId, ownerIds, albumIds, options), options.area);
    const count = async () =>
      mergeMapCells(
        await this.getMapCells(authUserId, { ownerIds }, zoom, options),
        albumIds.length > 0 ? await this.getMapCells(authUserId, { albumIds }, zoom, options) : [],
      );
    let groupedCells = cells ?? (await count());
    if (itemsIn(groupedCells) <= allBelow) {
      // kept cells may be older than these markers, so the markers are what is described
      const markers =
        groupedCells.length === 0
          ? []
          : await this.selectMarkers(scoped())
              .$if(cells !== undefined, (qb) => qb.limit(allBelow + 1))
              .execute();
      if (!cells || markers.length <= allBelow) {
        return { total: markers.length, bounds: boundsAround(markers.map(areaOf)), clusters: [], markers };
      }
      groupedCells = await count();
    }

    const singleIds = groupedCells.filter((cell) => cell.count === 1).map(({ id }) => id);
    const clusters = groupedCells
      .filter((cell) => cell.count > 1)
      .map(({ id, lat, lon, count, videos, west, south, east, north, city, state, country }) => ({
        id,
        lat,
        lon,
        count,
        videos,
        west,
        south,
        east,
        north,
        city: city ?? null,
        state: state ?? null,
        country: country ?? null,
      }));

    const markers =
      singleIds.length === 0
        ? []
        : await this.selectMarkers(scoped().where('asset.id', '=', sql<string>`any(${singleIds}::uuid[])`)).execute();

    const bounds = boundsAround([...clusters, ...markers.map(areaOf)]);
    return { total: itemsIn(clusters) + markers.length, bounds, clusters, markers };
  }

  /** Counts archived located, partner located, and unlocated timeline assets for the map settings panel. */
  async getMapStatistics(
    authUserId: string,
    partnerIds: string[],
    options: MapMarkerSearchOptions = {},
  ): Promise<{ archived: number; partner: number; unlocated: number }> {
    const { isFavorite, fileCreatedAfter, fileCreatedBefore } = options;
    const revealOwnerId = options.revealLockedOwnerId;

    const baseQuery = () =>
      this.db
        .selectFrom('asset')
        .where(libraryScopePredicate(LibraryScope.Personal))
        .leftJoin('asset_exif', 'asset.id', 'asset_exif.assetId')
        .where('asset.deletedAt', 'is', null)
        .$call((qb) => withHiddenContentFilter(qb, options))
        .$if(isFavorite !== undefined, (qb) => qb.where(sql<boolean>`(${favoriteFor(authUserId)}) = ${isFavorite!}`))
        .$if(fileCreatedAfter !== undefined, (qb) => qb.where('asset.fileCreatedAt', '>=', fileCreatedAfter!))
        .$if(fileCreatedBefore !== undefined, (qb) => qb.where('asset.fileCreatedAt', '<=', fileCreatedBefore!));

    const [archivedRow, partnerRow, unlocatedRow] = await Promise.all([
      baseQuery()
        .select((eb) => eb.fn.countAll<number>().as('count'))
        .where('asset.ownerId', '=', authUserId)
        .where(visibilityIs(AssetVisibility.Archive, 'asset', revealOwnerId))
        .where('asset_exif.latitude', 'is not', null)
        .where('asset_exif.longitude', 'is not', null)
        .executeTakeFirst(),
      partnerIds.length > 0
        ? baseQuery()
            .select((eb) => eb.fn.countAll<number>().as('count'))
            .where('asset.ownerId', 'in', partnerIds)
            .where(isTimelineVisible('asset'))
            .where('asset_exif.latitude', 'is not', null)
            .where('asset_exif.longitude', 'is not', null)
            .executeTakeFirst()
        : Promise.resolve({ count: 0 }),
      baseQuery()
        .select((eb) => eb.fn.countAll<number>().as('count'))
        .where('asset.ownerId', '=', authUserId)
        .where(isTimelineVisible('asset', revealOwnerId))
        .where((eb) => eb.or([eb('asset_exif.latitude', 'is', null), eb('asset_exif.longitude', 'is', null)]))
        .executeTakeFirst(),
    ]);

    return {
      archived: Number(archivedRow?.count ?? 0),
      partner: Number(partnerRow?.count ?? 0),
      unlocated: Number(unlocatedRow?.count ?? 0),
    };
  }

  async reverseGeocode(point: GeoPoint): Promise<ReverseGeocodeResult> {
    this.logger.debug(`Request: ${point.latitude},${point.longitude}`);

    const nearestCity = await this.db
      .selectFrom('geodata_places')
      .select(['countryCode', 'name', 'admin1Name'])
      .where(
        sql`earth_box(ll_to_earth_public(${point.latitude}, ${point.longitude}), ${reverseGeocodeMaxDistance})`,
        '@>',
        sql`ll_to_earth_public(latitude, longitude)`,
      )
      .orderBy(
        sql`(earth_distance(ll_to_earth_public(${point.latitude}, ${point.longitude}), ll_to_earth_public(latitude, longitude)))`,
      )
      .limit(1)
      .executeTakeFirst();

    if (nearestCity) {
      this.logger.verboseFn(() => `Raw: ${JSON.stringify(nearestCity, null, 2)}`);
      // eslint-disable-next-line import-x/no-named-as-default-member
      const country = isoCountries.getName(nearestCity.countryCode, 'en') ?? null;
      return { country, state: nearestCity.admin1Name, city: nearestCity.name };
    }

    this.logger.log(
      `Empty response from database for city reverse geocoding. Likely cause: no nearby large populated place (500+ within ${reverseGeocodeMaxDistance / 1000}km). Falling back to country boundaries.`,
    );

    const countryPolygon = await this.db
      .selectFrom('naturalearth_countries')
      .select(['id', 'admin', 'admin_a3', 'type'])
      .where('coordinates', '@>', sql<string>`point(${point.longitude}, ${point.latitude})`)
      .limit(1)
      .executeTakeFirst();

    if (!countryPolygon) {
      this.logger.log('Empty response from database for natural earth country reverse geocoding');
      return { country: null, state: null, city: null };
    }

    this.logger.verboseFn(() => `Raw: ${JSON.stringify(countryPolygon, ['id', 'admin', 'admin_a3', 'type'], 2)}`);
    // eslint-disable-next-line import-x/no-named-as-default-member
    const country = isoCountries.getName(countryPolygon.admin_a3, 'en') ?? null;
    return { country, state: null, city: null };
  }

  // -------------------------------------------------------------------------
  // Places page (FL-2488)
  // -------------------------------------------------------------------------

  @GenerateSql({ params: [{ west: 170, south: -10, east: -170, north: 10 }, 0.1] })
  getLandmarkOutlines(area: MapArea, minDegrees: number) {
    return getLandmarkOutlines(this.db, area, minDegrees);
  }

  @GenerateSql({ params: [DummyValue.UUID, {}, { take: 10 }] })
  getCloseByAttractions(
    ownerId: string,
    options: HiddenContentQueryOptions,
    search: Parameters<typeof getCloseByAttractions>[3],
  ) {
    return getCloseByAttractions(this.db, ownerId, options, search);
  }

  @GenerateSql({ params: [DummyValue.UUID, {}] })
  getPlaceHighlights(
    ownerId: string,
    options: HiddenContentQueryOptions,
    home?: { latitude: number; longitude: number },
  ) {
    return getPlaceHighlights(this.db, ownerId, options, home);
  }

  @GenerateSql({ params: [DummyValue.UUID, {}, { city: DummyValue.STRING, country: DummyValue.STRING }] })
  getPlace(ownerId: string, options: HiddenContentQueryOptions, scope: PlaceScope, parts?: PlaceParts) {
    return getPlace(this.db, ownerId, options, scope, parts);
  }

  @GenerateSql({ params: [DummyValue.UUID, {}] })
  getTowns(ownerId: string, options: HiddenContentQueryOptions) {
    return getTowns(this.db, ownerId, options);
  }

  @GenerateSql({ params: ['Q1'] })
  getLandmark(id: string) {
    return getLandmark(this.db, id);
  }

  @GenerateSql({ params: [DummyValue.UUID, {}, undefined, 10] })
  getThenAndNow(ownerId: string, options: HiddenContentQueryOptions, scope: PlaceScope | undefined, take: number) {
    return getThenAndNow(this.db, ownerId, options, scope, take);
  }

  /** Lists an account's named places sorted case-insensitively by name. */
  @GenerateSql({ params: [DummyValue.UUID] })
  getUserPlaces(ownerId: string) {
    return this.db
      .selectFrom('user_place')
      .select(USER_PLACE_FIELDS)
      .where('ownerId', '=', ownerId)
      .orderBy(sql`lower(name)`)
      .orderBy('id')
      .execute();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async countUserPlaces(ownerId: string): Promise<number> {
    const { count } = await this.db
      .selectFrom('user_place')
      .select((eb) => eb.fn.countAll<string>().as('count'))
      .where('ownerId', '=', ownerId)
      .executeTakeFirstOrThrow();
    return Number(count);
  }

  createUserPlace(place: Insertable<UserPlaceTable>) {
    return this.db.insertInto('user_place').values(place).returning(USER_PLACE_FIELDS).executeTakeFirstOrThrow();
  }

  updateUserPlace(
    ownerId: string,
    id: string,
    changes: Partial<Pick<Insertable<UserPlaceTable>, 'name' | 'latitude' | 'longitude' | 'radiusMeters'>>,
  ) {
    return this.db
      .updateTable('user_place')
      .set({ ...changes, updatedAt: new Date() })
      .where('ownerId', '=', ownerId)
      .where('id', '=', id)
      .returning(USER_PLACE_FIELDS)
      .executeTakeFirst();
  }

  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID] })
  async deleteUserPlace(ownerId: string, id: string): Promise<boolean> {
    const result = await this.db
      .deleteFrom('user_place')
      .where('ownerId', '=', ownerId)
      .where('id', '=', id)
      .executeTakeFirst();
    return result.numDeletedRows > 0n;
  }

  private resolveInstalledIconLink(): string | undefined {
    try {
      return join(StorageCore.getBaseFolder(StorageFolder.Thumbnails), '.landmark-icons', 'current');
    } catch {
      return undefined;
    }
  }

  private resolveLandmarkIconDir(): string {
    const installed = this.resolveInstalledIconLink();
    return installed && existsSync(join(installed, 'icons.json'))
      ? realpathSync(installed)
      : this.configRepository.getEnv().resourcePaths.geodata.landmarkIcons;
  }

  private async downloadVerifiedPack(pack: { url: string; sha256: string }, destination: string): Promise<void> {
    const response = await fetch(pack.url, { signal: AbortSignal.timeout(LANDMARK_ICON_DOWNLOAD_TIMEOUT_MS) });
    if (!response.ok || !response.body) {
      throw new Error(`${pack.url} answered ${response.status}`);
    }

    const digest = createHash('sha256');
    await pipeline(
      Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]),
      async function* (source: AsyncIterable<Buffer>) {
        for await (const chunk of source) {
          digest.update(chunk);
          yield chunk;
        }
      },
      createWriteStream(destination),
    );

    if (digest.digest('hex') !== pack.sha256) {
      throw new Error(`${pack.url} does not match its checksum`);
    }
  }

  private async unpackIconArchive(archivePath: string, stagingDir: string): Promise<Record<string, LandmarkIconMeta>> {
    const manifest: Record<string, LandmarkIconMeta> = {};
    let parseError: Error | undefined;

    const handleLine = async (line: string) => {
      if (!line) {
        return;
      }
      const { id, background, tile, png } = JSON.parse(line);
      if (!LANDMARK_QID_PATTERN.test(id) || !HEX_COLOR_PATTERN.test(background) || typeof tile !== 'boolean') {
        parseError = new Error('The icon pack has a malformed line');
        throw parseError;
      }
      await writeFile(join(stagingDir, `${id}.png`), Buffer.from(png, 'base64'));
      manifest[id] = { background, tile };
    };

    try {
      await pipeline(createReadStream(archivePath), createGunzip(), async (source: AsyncIterable<Buffer>) => {
        let remainder = '';
        for await (const chunk of source) {
          const lines = (remainder + chunk.toString('ascii')).split('\n');
          remainder = lines.pop() ?? '';
          for (const line of lines) {
            await handleLine(line);
          }
        }
        await handleLine(remainder);
      });
    } catch (error) {
      throw parseError ?? error;
    }

    return manifest;
  }

  private async readGeonameIdColumn(filepath: string, idColumnIndex: number): Promise<Map<string, number>> {
    const idMap = new Map<string, number>();
    try {
      const content = await readFile(filepath, 'utf8');
      for (const line of content.split('\n')) {
        if (line.startsWith('#')) {
          continue;
        }
        const fields = line.split('\t');
        const numericId = Number(fields[idColumnIndex]);
        if (fields[0] && Number.isSafeInteger(numericId) && numericId > 0) {
          idMap.set(fields[0], numericId);
        }
      }
    } catch (error) {
      this.logger.warn(`Place names stay in English for the places listed in ${basename(filepath)}: ${error}`);
    }
    return idMap;
  }

  private buildLibraryLocatedQuery(
    authUserId: string,
    ownerIds: string[],
    albumIds: string[],
    options: MapMarkerSearchOptions = {},
  ): LocatedAssetsQuery {
    const { isArchived, isFavorite, fileCreatedAfter, fileCreatedBefore } = options;
    const revealOwnerId = options.revealLockedOwnerId;

    return baseLocatedAssets(this.db)
      .where(libraryScopePredicate(LibraryScope.Personal))
      .$call((qb) => withHiddenContentFilter(qb, options))
      .$if(isArchived === true, (qb) =>
        qb.where((eb) =>
          eb.or([
            isTimelineVisible('asset', revealOwnerId),
            eb.and([
              eb('asset.ownerId', '=', authUserId),
              visibilityIs(AssetVisibility.Archive, 'asset', revealOwnerId),
            ]),
          ]),
        ),
      )
      .$if(isArchived === false || isArchived === undefined, (qb) =>
        qb.where(isTimelineVisible('asset', revealOwnerId)),
      )
      .$if(isFavorite !== undefined, (qb) => qb.where(sql<boolean>`(${favoriteFor(authUserId)}) = ${isFavorite!}`))
      .$if(fileCreatedAfter !== undefined, (qb) => qb.where('fileCreatedAt', '>=', fileCreatedAfter!))
      .$if(fileCreatedBefore !== undefined, (qb) => qb.where('fileCreatedAt', '<=', fileCreatedBefore!))
      .where((eb) => {
        const scopes: Expression<SqlBool>[] = [];
        if (ownerIds.length > 0) {
          scopes.push(eb('ownerId', 'in', ownerIds));
        }
        if (albumIds.length > 0) {
          scopes.push(
            eb.exists((subEb) =>
              subEb
                .selectFrom('album_asset')
                .whereRef('asset.id', '=', 'album_asset.assetId')
                .where('album_asset.albumId', 'in', albumIds),
            ),
          );
        }
        return eb.or(scopes);
      });
  }

  private selectMarkers(located: LocatedAssetsQuery = baseLocatedAssets(this.db)) {
    return located
      .orderBy('asset.fileCreatedAt', 'desc')
      .select([
        'id',
        'asset_exif.latitude as lat',
        'asset_exif.longitude as lon',
        'asset_exif.city',
        'asset_exif.state',
        'asset_exif.country',
        'asset_exif.altitude',
        'asset_exif.imageDirection',
        'asset.originalFileName',
        'asset.type',
        formatUtcIso('asset.fileCreatedAt').as('fileCreatedAt'),
        formatUtcIso('asset.localDateTime').as('localDateTime'),
      ])
      .$narrowType<{ lat: NotNull; lon: NotNull }>();
  }

  private async importLandmarks(): Promise<boolean> {
    const { resourcePaths } = this.configRepository.getEnv();
    const startedAt = performance.now();
    this.logger.log('Restoring bundled landmark places');

    try {
      const landmarks: Insertable<LandmarkTable>[] = [];
      const areas: Insertable<LandmarkAreaTable>[] = [];
      const lines = gunzipSync(await readFile(resourcePaths.geodata.landmarks))
        .toString('utf8')
        .split('\n');

      for (const line of lines) {
        if (!line) {
          continue;
        }
        const { id, name, names, kind, lat, lon, radiusM, rank, areas: rings = [] } = JSON.parse(line);
        landmarks.push({ id, name, names, kind, latitude: lat, longitude: lon, radiusM, rank });
        for (const ring of rings as number[][][]) {
          areas.push({ landmarkId: id, area: `(${ring.map(([x, y]) => `(${x},${y})`).join(',')})` });
        }
      }

      await this.db.transaction().execute(async (tx) => {
        await tx.deleteFrom('landmark_area').execute();
        await tx.deleteFrom('landmark').execute();
        for (let offset = 0; offset < landmarks.length; offset += 1000) {
          await tx
            .insertInto('landmark')
            .values(landmarks.slice(offset, offset + 1000))
            .execute();
        }
        for (let offset = 0; offset < areas.length; offset += 500) {
          await tx
            .insertInto('landmark_area')
            .values(areas.slice(offset, offset + 500))
            .execute();
        }
      });

      const elapsedSeconds = ((performance.now() - startedAt) / 1000).toFixed(2);
      this.logger.log(`Imported ${landmarks.length} landmarks in ${elapsedSeconds}s`);
      return landmarks.length > 0;
    } catch (error) {
      this.logger.warn(`Landmarks were not imported: ${error}`);
      return false;
    }
  }

  private async importNaturalEarthCountries(): Promise<void> {
    const { resourcePaths } = this.configRepository.getEnv();
    const collection = JSON.parse(await readFile(resourcePaths.geodata.naturalEarthCountriesPath, 'utf8'));
    if (collection.type !== 'FeatureCollection' || !Array.isArray(collection.features)) {
      this.logger.fatal('Invalid GeoJSON FeatureCollection');
      return;
    }

    const rows: Insertable<NaturalEarthCountriesTable>[] = [];
    for (const feature of collection.features) {
      for (const ringEntry of feature.geometry.coordinates) {
        const ring: number[][][] = feature.geometry.type === 'MultiPolygon' ? ringEntry[0] : ringEntry;
        rows.push({
          admin: feature.properties.ADMIN,
          admin_a3: feature.properties.ADM0_A3,
          type: feature.properties.TYPE,
          coordinates: `(${ring.map((coord) => `(${coord[0]},${coord[1]})`).join(', ')})`,
        });
        if (feature.geometry.type === 'Polygon') {
          break;
        }
      }
    }

    if (rows.length === 0) {
      this.logger.warn('No Natural Earth countries to import');
      return;
    }

    await this.db.transaction().execute(async (tx) => {
      await tx.deleteFrom('naturalearth_countries').execute();
      await tx.insertInto('naturalearth_countries').values(rows).execute();
    });
  }

  private async importGeodata(): Promise<void> {
    const { resourcePaths } = this.configRepository.getEnv();
    const [admin1, admin2] = await Promise.all([
      this.loadAdmin(resourcePaths.geodata.admin1),
      this.loadAdmin(resourcePaths.geodata.admin2),
    ]);

    await this.db.schema.dropTable('geodata_places_tmp').ifExists().execute();
    try {
      await sql`CREATE TABLE geodata_places_tmp
                (
                  LIKE geodata_places INCLUDING ALL EXCLUDING INDEXES
                )`.execute(this.db);
      await this.loadCities500(admin1, admin2);
      await this.createGeodataIndices();
      await this.db.transaction().execute(async (tx) => {
        await tx.schema.dropTable('geodata_places').execute();
        await tx.schema.alterTable('geodata_places_tmp').renameTo('geodata_places').execute();
        await sql`ALTER TABLE geodata_places RENAME CONSTRAINT geodata_places_tmp_pkey TO geodata_places_pkey`.execute(
          tx,
        );
        for (const [indexName] of GEODATA_INDEX_SPECS) {
          await sql`ALTER INDEX ${sql.id(`${indexName}_tmp`)} RENAME TO ${sql.id(indexName)}`.execute(tx);
        }
      });
    } catch (error) {
      await this.db.schema
        .dropTable('geodata_places_tmp')
        .ifExists()
        .execute()
        .catch((cleanupError) => {
          this.logger.warn('Unable to remove failed geodata staging table', cleanupError);
        });
      throw error;
    }
  }

  private async loadCities500(admin1Map: Map<string, string>, admin2Map: Map<string, string>): Promise<void> {
    const citiesPath = this.configRepository.getEnv().resourcePaths.geodata.cities500;
    if (!existsSync(citiesPath)) {
      throw new Error(`Geodata file ${citiesPath} not found`);
    }

    this.logger.log('Starting geodata import');
    const startedAt = performance.now();

    const stream = createReadStream(citiesPath, { highWaterMark: 64 * 1024 });
    const reader = readLine.createInterface({ input: stream, crlfDelay: Infinity });
    let buffer: Insertable<GeodataPlacesTable>[] = [];
    let inFlight: Promise<void>[] = [];
    const errors: unknown[] = [];
    let importedCount = 0;

    const flushBatch = (batch: Insertable<GeodataPlacesTable>[]) =>
      this.db
        .insertInto('geodata_places_tmp')
        .values(batch)
        .execute()
        .then(() => {
          importedCount += batch.length;
          if (importedCount % 10_000 === 0) {
            this.logger.log(`${importedCount} geodata records imported`);
          }
        })
        .catch((error: unknown) => {
          errors.push(error);
          reader.close();
          stream.destroy();
        });

    try {
      for await (const line of reader) {
        if (errors.length > 0) {
          throw errors[0];
        }

        const fields = line.split('\t');
        const featureCode = fields[7];
        const countryCode = fields[8];
        if ((featureCode === 'PPLX' && countryCode !== 'AU') || featureCode === 'PPLH') {
          continue;
        }

        const admin1Code = fields[10];
        const admin2Code = fields[11];
        buffer.push({
          id: Number.parseInt(fields[0]),
          name: fields[1],
          alternateNames: fields[3],
          latitude: Number(fields[4]),
          longitude: Number(fields[5]),
          countryCode,
          admin1Code,
          admin2Code,
          modificationDate: fields[18],
          admin1Name: admin1Map.get(`${countryCode}.${admin1Code}`) ?? null,
          admin2Name: admin2Map.get(`${countryCode}.${admin1Code}.${admin2Code}`) ?? null,
        });

        if (buffer.length === GEODATA_BATCH_SIZE) {
          inFlight.push(flushBatch(buffer));
          buffer = [];
          if (inFlight.length === GEODATA_MAX_IN_FLIGHT) {
            await Promise.all(inFlight);
            inFlight = [];
          }
        }
      }

      await Promise.all(inFlight);
      if (errors.length > 0) {
        throw errors[0];
      }
      if (buffer.length > 0) {
        await flushBatch(buffer);
        if (errors.length > 0) {
          throw errors[0];
        }
      }
    } finally {
      reader.close();
      stream.destroy();
      await Promise.all(inFlight);
    }

    const seconds = (performance.now() - startedAt) / 1000;
    const rate = Math.round(importedCount / seconds);
    this.logger.log(
      `Successfully imported ${importedCount} geodata records in ${seconds.toFixed(2)}s (${rate} records/second)`,
    );
  }

  /**
   * FL-2487: takes the communities inside cities from the same list the cities come from, once per release of it and
   * after the cities, each with the city a photo at its centre gets. They never enter `geodata_places`, so no photo's
   * city can change. In Australia the list's communities already are the cities.
   */
  private async importCommunities(geodataDate: string): Promise<void> {
    const state = await this.metadataRepository.get(SystemMetadataKey.CommunityState);
    if (state?.lastUpdate === geodataDate) {
      return;
    }

    const { geodata } = this.configRepository.getEnv().resourcePaths;
    if (!existsSync(geodata.cities500) || !existsSync(geodata.admin1)) {
      this.logger.warn(`Photos get no communities: ${geodata.cities500} was not found`);
      return;
    }

    const startedAt = performance.now();
    const admin1 = await this.loadAdmin(geodata.admin1);
    const communities: Insertable<GeodataCommunityTable>[] = [];
    const input = createReadStream(geodata.cities500, { highWaterMark: 64 * 1024 });
    for await (const line of readLine.createInterface({ input, crlfDelay: Infinity })) {
      const fields = line.split('\t');
      const countryCode = fields[8];
      if (fields[7] === 'PPLX' && countryCode !== 'AU') {
        communities.push({
          id: Number.parseInt(fields[0]),
          name: fields[1],
          alternateNames: fields[3] || null,
          latitude: Number(fields[4]),
          longitude: Number(fields[5]),
          countryCode,
          admin1Name: admin1.get(`${countryCode}.${fields[10]}`) ?? null,
        });
      }
    }

    await this.db.transaction().execute(async (tx) => {
      await tx.deleteFrom('geodata_community').execute();
      for (let offset = 0; offset < communities.length; offset += GEODATA_BATCH_SIZE) {
        await tx
          .insertInto('geodata_community')
          .values(communities.slice(offset, offset + GEODATA_BATCH_SIZE))
          .execute();
      }
      await sql`
        update geodata_community c set "cityId" = (
          select p.id from geodata_places p
          where earth_box(ll_to_earth_public(c.latitude, c.longitude), ${reverseGeocodeMaxDistance})
            @> ll_to_earth_public(p.latitude, p.longitude)
          order by earth_distance(ll_to_earth_public(c.latitude, c.longitude), ll_to_earth_public(p.latitude, p.longitude))
          limit 1
        )
      `.execute(tx);
    });
    await this.metadataRepository.set(SystemMetadataKey.CommunityState, { lastUpdate: geodataDate, after: '' });
    const seconds = ((performance.now() - startedAt) / 1000).toFixed(2);
    this.logger.log(`Imported ${communities.length} communities in ${seconds}s`);
  }

  private async loadAdmin(filePath: string): Promise<Map<string, string>> {
    if (!existsSync(filePath)) {
      this.logger.error(`Geodata file ${filePath} not found`);
      throw new Error(`Geodata file ${filePath} not found`);
    }

    const stream = createReadStream(filePath, { highWaterMark: 64 * 1024 });
    const reader = readLine.createInterface({ input: stream, crlfDelay: Infinity });
    const lookup = new Map<string, string>();

    try {
      for await (const line of reader) {
        const [code, name] = line.split('\t', 2);
        lookup.set(code, name);
      }
    } finally {
      reader.close();
      stream.destroy();
    }

    return lookup;
  }

  private async createGeodataIndices(): Promise<void> {
    // Add the primary key alone first (ACCESS EXCLUSIVE) before launching concurrent SHARE-lock index builds.
    await sql`ALTER TABLE geodata_places_tmp ADD PRIMARY KEY (id) WITH (FILLFACTOR = 100)`.execute(this.db);

    const outcomes = await Promise.allSettled(
      GEODATA_INDEX_SPECS.map(([indexName, method, expression]) =>
        this.db.schema
          .createIndex(`${indexName}_tmp`)
          .on('geodata_places_tmp')
          .using(method)
          .expression(expression)
          .execute(),
      ),
    );

    const rejected = outcomes.find((outcome) => outcome.status === 'rejected');
    if (rejected) {
      throw rejected.reason;
    }
  }
}
