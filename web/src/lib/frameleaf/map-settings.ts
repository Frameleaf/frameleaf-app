import { DateTime } from 'luxon';
import type { MapSettings } from '$lib/stores/preferences.store';

/** The Map screen's date presets, in the order the prototype's settings sheet lists them. */
export const MAP_DATE_PRESETS = ['all', '30d', 'year', 'custom'] as const;
export type MapDatePreset = (typeof MAP_DATE_PRESETS)[number];

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The capture-date window a settings sheet asks for, as the map-marker endpoint's
 * `fileCreatedAfter` / `fileCreatedBefore` (prototype `filterMapAssets`). A custom range is
 * inclusive of both days; a half-typed custom date is ignored rather than guessed at.
 */
export const mapDateWindow = (
  settings: Pick<MapSettings, 'datePreset' | 'dateAfter' | 'dateBefore'>,
  now: DateTime = DateTime.now(),
): { fileCreatedAfter?: string; fileCreatedBefore?: string } => {
  switch (settings.datePreset) {
    case '30d': {
      return { fileCreatedAfter: now.minus({ days: 30 }).startOf('day').toUTC().toISO() ?? undefined };
    }
    case 'year': {
      return { fileCreatedAfter: now.startOf('year').toUTC().toISO() ?? undefined };
    }
    case 'custom': {
      const from = settings.dateAfter && ISO_DAY.test(settings.dateAfter) ? settings.dateAfter : undefined;
      const to = settings.dateBefore && ISO_DAY.test(settings.dateBefore) ? settings.dateBefore : undefined;
      return {
        fileCreatedAfter: from ? (DateTime.fromISO(from).startOf('day').toUTC().toISO() ?? undefined) : undefined,
        fileCreatedBefore: to ? (DateTime.fromISO(to).endOf('day').toUTC().toISO() ?? undefined) : undefined,
      };
    }
    default: {
      return {};
    }
  }
};

type MapFilters = Pick<
  MapSettings,
  'datePreset' | 'onlyFavorites' | 'includeArchived' | 'withSharedAlbums' | 'withPartners'
>;

/**
 * FL-1412 (M13): whether the settings sheet keeps located items off the map, so an empty map can tell
 * "no located photos yet" from "none match these filters". `archived` is the count of located archived
 * items: left out by default, they only count as hidden when there are some (pass 1 when it is not
 * known). Only the switches that narrow the scope count: shared albums narrow the library's map,
 * partner items an album's.
 */
export const mapIsNarrowed = (settings: MapFilters, archived = 0, album = false) =>
  settings.datePreset !== 'all' ||
  settings.onlyFavorites ||
  (album ? !settings.withPartners : !settings.withSharedAlbums) ||
  (!settings.includeArchived && archived > 0);

/**
 * "Reset map filters": every date and every item of the scope, and archived ones when they are what
 * is hidden. A switch the scope does not use is left as the person set it.
 */
export const mapFiltersReset = (settings: MapFilters, archived = 0, album = false): Partial<MapSettings> => ({
  datePreset: 'all',
  dateAfter: '',
  dateBefore: '',
  onlyFavorites: false,
  ...(album ? { withPartners: true } : { withSharedAlbums: true }),
  includeArchived: settings.includeArchived || archived > 0,
});

export type MapArea = { west: number; south: number; east: number; north: number };

type MapView = { getWest(): number; getEast(): number; getSouth(): number; getNorth(): number };

// a map panned across several world copies reads longitudes beyond ±540
const wrapLongitude = (lon: number) => (lon >= -180 && lon <= 180 ? lon : ((((lon + 180) % 360) + 360) % 360) - 180);

/**
 * The visible map as an area in -180..180. MapLibre does not wrap its bounds, so a view across the
 * date line reads e.g. 145..205; that becomes west 145, east -155 (west > east crosses the date line).
 */
export const toMapArea = (view: MapView): MapArea => {
  const south = Math.max(-90, view.getSouth());
  const north = Math.min(90, view.getNorth());
  if (view.getEast() - view.getWest() >= 360) {
    return { west: -180, south, east: 180, north };
  }
  return { west: wrapLongitude(view.getWest()), south, east: wrapLongitude(view.getEast()), north };
};

export const isInMapArea = ({ west, south, east, north }: MapArea, lon: number, lat: number) =>
  lat >= south && lat <= north && (west <= east ? lon >= west && lon <= east : lon >= west || lon <= east);

const lonInArea = ({ west, east }: MapArea, lon: number) =>
  west <= east ? lon >= west && lon <= east : lon >= west || lon <= east;

/** Whether two areas share any ground, across the date line too (FL-1214). */
export const mapAreasMeet = (a: MapArea, b: MapArea) =>
  a.south <= b.north && b.south <= a.north && (lonInArea(a, b.west) || lonInArea(b, a.west));

/** FL-1214: the visible map grown by `by` of its size on every side, so a small pan needs no new answer. */
export const widenMapArea = (view: MapView, by = 0.5): MapArea => {
  const width = view.getEast() - view.getWest();
  const height = view.getNorth() - view.getSouth();
  return toMapArea({
    getWest: () => view.getWest() - width * by,
    getEast: () => view.getEast() + width * by,
    getSouth: () => view.getSouth() - height * by,
    getNorth: () => view.getNorth() + height * by,
  });
};

/** Degrees of longitude an area spans, 360 for the whole world. */
const lonSpan = ({ west, east }: MapArea) => (east - west >= 360 ? 360 : (east - west + 360) % 360);

/** Whether `outer` holds all of `inner`, across the date line too. */
export const mapAreaCovers = (outer: MapArea, inner: MapArea) =>
  inner.south >= outer.south &&
  inner.north <= outer.north &&
  (lonSpan(outer) === 360 ||
    (lonSpan(inner) < 360 && ((inner.west - outer.west + 360) % 360) + lonSpan(inner) <= lonSpan(outer)));

const round = (value: number, direction: 'down' | 'up') =>
  Number(((direction === 'down' ? Math.floor : Math.ceil)(value * 1e5) / 1e5).toFixed(5));

/**
 * `west,south,east,north`, the order the timeline's `bbox` option takes, rounded outwards so an
 * item on the edge of the visible map stays inside the area.
 */
export const formatMapArea = ({ west, south, east, north }: MapArea) =>
  [round(west, 'down'), round(south, 'down'), round(east, 'up'), round(north, 'up')].join(',');

/** Reads a `?area=` value back; anything that is not four finite, ordered coordinates is refused. */
export const parseMapArea = (value: string | null | undefined): MapArea | null => {
  if (!value) {
    return null;
  }
  const parts = value.split(',').map((part) => (part.trim() ? Number(part) : NaN));
  if (parts.length !== 4 || parts.some((part) => !Number.isFinite(part))) {
    return null;
  }
  const [west, south, east, north] = parts;
  if (south > north || south < -90 || north > 90 || west < -180 || west > 180 || east < -180 || east > 180) {
    return null;
  }
  return { west, south, east, north };
};

/**
 * FL-2312: the view a map link names, `#zoom/lat/lng` (the hash the map keeps up to date), as MapLibre
 * takes it. Undefined for anything else.
 */
export const mapLinkView = (hash: string): { zoom: number; center: [number, number] } | undefined => {
  const [zoom, lat, lng] = hash.replace(/^#/, '').split('/').slice(0, 3).map(Number);
  if ([zoom, lat, lng].some((value) => !Number.isFinite(value)) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    return undefined;
  }
  return { zoom, center: [lng, lat] };
};
