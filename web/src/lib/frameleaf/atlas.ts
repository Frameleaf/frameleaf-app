import type {
  LandmarkIconDto,
  MapAttractionResponseDto,
  MapPlaceTownDto,
  MapTownResponseDto,
  MetadataSearchDto,
  SearchFilter,
  SearchLandmarkResponseDto,
  UserPlaceResponseDto,
} from '@frameleaf/sdk';
import { DateTime } from 'luxon';
import { withoutResortMembers } from '$lib/frameleaf/landmarks';
import { zoomForRadius } from '$lib/frameleaf/map-search';
import { placeNameMatches } from '$lib/frameleaf/places';

/**
 * Places in Frameleaf 2.0 (FL-2489, prototype `src/look2/places2.mjs`): every kind of place as one kind of row, so
 * the photo tiles, the list, the menu, the map's card and a place's own page all read the same thing.
 */
export type AtlasKind = 'landmark' | 'city' | 'community' | 'yours' | 'near';

/** The one place `GET /map/place` and its neighbours are asked about. */
export type AtlasChoice = {
  landmarkId?: string;
  namedPlaceId?: string;
  city?: string;
  state?: string;
  country?: string;
  community?: string;
};

export interface AtlasItem {
  /** Says what the place is, and is what a link to it carries. */
  id: string;
  kind: AtlasKind;
  name: string;
  /** The line under the name, in the person's language: its town, region or country. */
  where: string;
  /** Other names the search box finds it by. */
  aliases: string[];
  count: number;
  coverId: string | null;
  latitude: number | null;
  longitude: number | null;
  /** How close the map comes to show it. */
  zoom: number;
  /** The last local day here, `yyyy-MM-dd`; null when no photo there has a day to trust. */
  lastDay: string | null;
  landmark?: { id: string; kind: string; icon?: LandmarkIconDto };
  place?: UserPlaceResponseDto;
  /** Metres from the nearest photo; only for an attraction with none of its own. */
  distance?: number | null;
  /** The stored names it is filed under, and how they read. */
  region: { country: string | null; state: string | null; countryName: string; stateName: string };
  choice: AtlasChoice;
  filter: SearchFilter;
}

export interface AtlasRegion {
  id: string;
  name: string;
  count: number;
  filter: SearchFilter;
  items: AtlasItem[];
}
export interface AtlasCountry {
  id: string;
  name: string;
  count: number;
  filter: SearchFilter;
  regions: AtlasRegion[];
}

const CITY_ZOOM = 11;
const COMMUNITY_ZOOM = 13;

type Names = Pick<MapPlaceTownDto, 'city' | 'state' | 'country' | 'placeNamesLocalized'>;
const regionOf = ({ state, country, placeNamesLocalized: shown }: Omit<Names, 'city'>) => ({
  country,
  state,
  countryName: shown?.country ?? country ?? '',
  stateName: shown?.state ?? state ?? '',
});
const joined = (...parts: (string | null | undefined)[]) => [...new Set(parts.filter(Boolean))].join(', ');
const words = (...parts: (string | null | undefined)[]) => parts.filter((part): part is string => !!part);
const id = (kind: AtlasKind, ...parts: (string | null)[]) =>
  [kind, ...parts.map((part) => encodeURIComponent(part ?? ''))].join(':');

/** A town, or with `community` the community inside it. */
export const townItem = (
  town: Names &
    Pick<MapPlaceTownDto, 'assetCount' | 'coverAssetId'> &
    Partial<Pick<MapTownResponseDto, 'community' | 'latitude' | 'longitude' | 'lastTakenAt'>>,
): AtlasItem => {
  const { city, state, country, community, placeNamesLocalized: shown } = town;
  const region = regionOf(town);
  const cityName = shown?.city ?? city;
  return {
    id: id(community ? 'community' : 'city', country, state, city, ...(community ? [community] : [])),
    kind: community ? 'community' : 'city',
    name: community ?? cityName ?? '',
    where: community ? (cityName ?? '') : joined(region.stateName, region.countryName),
    aliases: words(city, community && cityName, region.stateName, region.countryName, state, country),
    count: town.assetCount,
    coverId: town.coverAssetId,
    latitude: town.latitude ?? null,
    longitude: town.longitude ?? null,
    zoom: community ? COMMUNITY_ZOOM : CITY_ZOOM,
    lastDay: town.lastTakenAt?.slice(0, 10) ?? null,
    region,
    choice: {
      city: city ?? undefined,
      state: state ?? undefined,
      country: country ?? undefined,
      community: community ?? undefined,
    },
    filter: {
      city: { eq: city },
      state: { eq: state },
      country: { eq: country },
      ...(community && { community: { eq: community } }),
    },
  };
};

const LANDMARK_MIN_RADIUS_M = 250;
const LANDMARK_ZOOM = 14;

export const landmarkItem = (
  landmark: Pick<SearchLandmarkResponseDto, 'id' | 'name' | 'kind' | 'icon' | 'assetCount' | 'coverAssetId'> &
    Partial<SearchLandmarkResponseDto>,
): AtlasItem => {
  const { city = null, state = null, country = null } = landmark;
  return {
    id: id('landmark', landmark.id),
    kind: 'landmark',
    name: landmark.name,
    where: joined(state ?? city, country),
    aliases: words(city, state, country),
    count: landmark.assetCount,
    coverId: landmark.coverAssetId,
    latitude: landmark.latitude ?? null,
    longitude: landmark.longitude ?? null,
    zoom:
      landmark.latitude === undefined || landmark.radiusM === undefined
        ? LANDMARK_ZOOM
        : zoomForRadius(landmark.latitude, Math.max(LANDMARK_MIN_RADIUS_M, landmark.radiusM)),
    lastDay: landmark.lastTakenAt?.slice(0, 10) ?? null,
    landmark: { id: landmark.id, kind: landmark.kind, icon: landmark.icon },
    region: regionOf({ state, country }),
    choice: { landmarkId: landmark.id },
    filter: { landmarkIds: { any: [landmark.id] } },
  };
};

/** A resort stands for the places inside it, as on today's page; its own page lists them. */
export const landmarkItems = (landmarks: SearchLandmarkResponseDto[]) =>
  withoutResortMembers(landmarks).map((landmark) => landmarkItem(landmark));

export const nearItem = (attraction: MapAttractionResponseDto): AtlasItem => ({
  id: id('near', attraction.id),
  kind: 'near',
  name: attraction.name,
  where: '',
  aliases: [],
  count: 0,
  coverId: null,
  latitude: attraction.latitude,
  longitude: attraction.longitude,
  zoom: LANDMARK_ZOOM - 1,
  lastDay: null,
  landmark: { id: attraction.id, kind: attraction.kind, icon: attraction.icon },
  distance: attraction.distance,
  region: regionOf({ state: null, country: null }),
  choice: { landmarkId: attraction.id },
  filter: { landmarkIds: { any: [attraction.id] } },
});

/** What the server says one of the person's own places holds; it is read after the list. */
export type YoursDetail = { count: number; coverId: string | null; lastDay: string | null };

export const yoursItem = (place: UserPlaceResponseDto, where: string, detail?: YoursDetail): AtlasItem => ({
  id: id('yours', place.id),
  kind: 'yours',
  name: place.name,
  where,
  aliases: [],
  count: detail?.count ?? 0,
  coverId: detail?.coverId ?? null,
  latitude: place.latitude,
  longitude: place.longitude,
  zoom: zoomForRadius(place.latitude, place.radiusMeters),
  lastDay: detail?.lastDay ?? null,
  place,
  region: regionOf({ state: null, country: null }),
  choice: { namedPlaceId: place.id },
  filter: { namedPlaceIds: { any: [place.id] } },
});

export const atlasQuery = (filter: SearchFilter): MetadataSearchDto => ({ filter });

/** Places the search box finds: by name first of all, and a town by its region or country too. */
export const findAtlas = (items: AtlasItem[], text: string) =>
  text.trim()
    ? items.filter(({ name, aliases }) => [name, ...aliases].some((word) => placeNameMatches(word, text)))
    : items;

const most = <T extends { count: number; name: string }>(a: T, b: T) =>
  b.count - a.count || a.name.localeCompare(b.name);

/** Countries, their regions and the places in each, most photographed first. */
export const groupAtlas = (
  items: AtlasItem[],
  labels: { unknownCountry: string; unknownState: string },
): AtlasCountry[] => {
  const countries = new Map<string, { name: string; country: string | null; regions: Map<string, AtlasRegion> }>();
  for (const item of items) {
    if (item.kind === 'yours' || item.kind === 'near') {
      continue;
    }
    const { country, state, countryName, stateName } = item.region;
    const countryKey = country ?? '';
    let entry = countries.get(countryKey);
    if (!entry) {
      entry = { name: '', country, regions: new Map() };
      countries.set(countryKey, entry);
    }
    // An attraction is filed under the names stored in English; a town brings the translated ones.
    if (!entry.name || item.kind === 'city') {
      entry.name = countryName || labels.unknownCountry;
    }
    const regionKey = state ?? '';
    let region = entry.regions.get(regionKey);
    if (!region) {
      region = {
        id: `region:${encodeURIComponent(countryKey)}:${encodeURIComponent(regionKey)}`,
        name: '',
        count: 0,
        filter: { state: { eq: state }, country: { eq: country } },
        items: [],
      };
      entry.regions.set(regionKey, region);
    }
    if (!region.name || item.kind === 'city') {
      region.name = stateName || labels.unknownState;
    }
    region.items.push(item);
    // Communities and attractions hold photos their town already counted.
    region.count += item.kind === 'city' ? item.count : 0;
  }
  return [...countries]
    .map(([key, { name, country, regions }]) => {
      const list = [...regions.values()].sort(most);
      return {
        id: `country:${encodeURIComponent(key)}`,
        name,
        count: list.reduce((sum, region) => sum + region.count, 0),
        filter: { country: { eq: country } },
        regions: list,
      };
    })
    .sort(most);
};

export const ATLAS_SORTS = ['name', 'last', 'items'] as const;
export type AtlasSort = (typeof ATLAS_SORTS)[number];

export const sortAtlas = <T extends { name: string; count: number; lastDay?: string | null }>(
  items: T[],
  sort: AtlasSort,
  ascending: boolean,
): T[] => {
  const by = (a: T, b: T) =>
    sort === 'name'
      ? a.name.localeCompare(b.name)
      : sort === 'last'
        ? (a.lastDay ?? '').localeCompare(b.lastDay ?? '')
        : a.count - b.count;
  return [...items].sort((a, b) => (ascending ? by(a, b) : by(b, a)) || a.name.localeCompare(b.name));
};

/** The area these places cover, across the date line when that is the narrow way round. */
export const atlasBounds = (items: Pick<AtlasItem, 'latitude' | 'longitude'>[]) => {
  const spots = items.filter(
    (item): item is { latitude: number; longitude: number } => item.latitude !== null && item.longitude !== null,
  );
  if (spots.length === 0) {
    return null;
  }
  const latitudes = spots.map(({ latitude }) => latitude);
  const longitudes = spots.map(({ longitude }) => longitude).sort((a, b) => a - b);
  // The widest gap between neighbours is what the area leaves out.
  let gap = longitudes[0] + 360 - longitudes.at(-1)!;
  let west = longitudes[0];
  let east = longitudes.at(-1)!;
  for (const [index, longitude] of longitudes.entries()) {
    const next = longitudes[index + 1];
    if (next !== undefined && next - longitude > gap) {
      gap = next - longitude;
      west = next;
      east = longitude + 360;
    }
  }
  return { west, east, south: Math.min(...latitudes), north: Math.max(...latitudes) };
};

/** Where the map looks to show all of these. */
export const spotOf = (items: Pick<AtlasItem, 'latitude' | 'longitude'>[]) => {
  const bounds = atlasBounds(items);
  if (!bounds) {
    return null;
  }
  const { west, east, south, north } = bounds;
  const latitude = (south + north) / 2;
  const longitude = (((((west + east) / 2 + 180) % 360) + 360) % 360) - 180;
  const reach = Math.max(
    ((north - south) / 2) * METRES_PER_DEGREE,
    ((east - west) / 2) * METRES_PER_DEGREE * Math.cos((latitude * Math.PI) / 180),
  );
  return { latitude, longitude, zoom: Math.min(CITY_ZOOM, zoomForRadius(latitude, Math.max(1000, reach))) };
};

const METRES_PER_DEGREE = 111_320;

const unit = (value: number, name: 'meter' | 'kilometer', digits: number, locale?: string) =>
  new Intl.NumberFormat(locale, { style: 'unit', unit: name, maximumFractionDigits: digits }).format(value);

/** "850 m", "4.2 km", "1,240 km". */
export const distanceWords = (metres: number, locale?: string) =>
  metres < 1000
    ? unit(Math.round(metres / 10) * 10, 'meter', 0, locale)
    : unit(metres / 1000, 'kilometer', metres < 10_000 ? 1 : 0, locale);

export const altitudeWords = (metres: number, locale?: string) => unit(Math.round(metres), 'meter', 0, locale);

/** "June 1 to 4, 2024", as the reader's language writes a run of days. */
export const daysWords = (from: string, to: string, locale?: string) => {
  const [start, end] = [from, to].map((day) => DateTime.fromISO(day.slice(0, 10), { zone: 'utc' }));
  if (!start.isValid || !end.isValid) {
    return '';
  }
  return new Intl.DateTimeFormat(locale, { dateStyle: 'long', timeZone: 'UTC' }).formatRange(
    start.toJSDate(),
    end.toJSDate(),
  );
};

export const dayWords = (day: string | null, locale?: string) =>
  day
    ? new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' }).format(
        new Date(`${day.slice(0, 10)}T00:00:00Z`),
      )
    : '';
