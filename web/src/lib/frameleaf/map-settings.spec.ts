import { DateTime } from 'luxon';
import {
  formatMapArea,
  isInMapArea,
  mapAreaCovers,
  mapAreasMeet,
  mapDateWindow,
  mapFiltersReset,
  mapIsNarrowed,
  mapLinkView,
  parseMapArea,
  toMapArea,
  widenMapArea,
} from '$lib/frameleaf/map-settings';

describe('mapDateWindow', () => {
  const now = DateTime.fromISO('2026-09-23T15:00:00', { zone: 'utc' });

  it('asks for everything by default', () => {
    expect(mapDateWindow({ datePreset: 'all', dateAfter: '', dateBefore: '' }, now)).toEqual({});
  });

  it('starts the last 30 days at the start of that day', () => {
    expect(mapDateWindow({ datePreset: '30d', dateAfter: '', dateBefore: '' }, now)).toEqual({
      fileCreatedAfter: '2026-08-24T00:00:00.000Z',
    });
  });

  it('starts this year on January 1', () => {
    expect(mapDateWindow({ datePreset: 'year', dateAfter: '', dateBefore: '' }, now)).toEqual({
      fileCreatedAfter: '2026-01-01T00:00:00.000Z',
    });
  });

  it('keeps both days of a custom range and ignores a half-typed date', () => {
    const range = mapDateWindow({ datePreset: 'custom', dateAfter: '2026-02-01', dateBefore: '2026-02' }, now);
    expect(range.fileCreatedAfter).toBeDefined();
    expect(range.fileCreatedBefore).toBeUndefined();

    const full = mapDateWindow({ datePreset: 'custom', dateAfter: '2026-02-01', dateBefore: '2026-02-03' }, now);
    expect(DateTime.fromISO(full.fileCreatedBefore!) > DateTime.fromISO(full.fileCreatedAfter!)).toBe(true);
  });
});

// FL-1412 (M13): an empty map tells "no located photos yet" from "none match these filters".
describe('map filters', () => {
  const defaults = {
    datePreset: 'all' as const,
    onlyFavorites: false,
    includeArchived: false,
    withSharedAlbums: true,
    withPartners: true,
  };

  it('is not narrowed by the default settings, nor by leaving out archived items when there are none', () => {
    expect(mapIsNarrowed(defaults)).toBe(false);
    expect(mapIsNarrowed(defaults, 0)).toBe(false);
    expect(mapIsNarrowed({ ...defaults, includeArchived: true }, 4)).toBe(false);
  });

  it.each([
    ['a date range', { datePreset: '30d' as const }],
    ['only favorites', { onlyFavorites: true }],
    ['no shared albums', { withSharedAlbums: false }],
  ])('is narrowed by %s', (_, patch) => {
    expect(mapIsNarrowed({ ...defaults, ...patch })).toBe(true);
  });

  it('counts only the switch its scope uses: shared albums for the library, partner items for an album', () => {
    expect(mapIsNarrowed({ ...defaults, withPartners: false })).toBe(false);
    expect(mapIsNarrowed({ ...defaults, withPartners: false }, 0, true)).toBe(true);
    expect(mapIsNarrowed({ ...defaults, withSharedAlbums: false }, 0, true)).toBe(false);
    // and the reset leaves the other scope's switch as it was set
    expect(mapFiltersReset(defaults)).not.toHaveProperty('withPartners');
    expect(mapFiltersReset(defaults, 0, true)).toEqual(expect.objectContaining({ withPartners: true }));
    expect(mapFiltersReset(defaults, 0, true)).not.toHaveProperty('withSharedAlbums');
  });

  it('is narrowed by archived items that are left out', () => {
    expect(mapIsNarrowed(defaults, 4)).toBe(true);
  });

  it('resets to every date and every item, and brings archived items in only when they were hidden', () => {
    const narrowed = { ...defaults, datePreset: 'custom' as const, onlyFavorites: true, withPartners: false };
    expect(mapFiltersReset(narrowed)).toEqual({
      datePreset: 'all',
      dateAfter: '',
      dateBefore: '',
      onlyFavorites: false,
      withSharedAlbums: true,
      includeArchived: false,
    });
    expect(mapFiltersReset(defaults, 4).includeArchived).toBe(true);
    expect(mapIsNarrowed({ ...defaults, ...mapFiltersReset(defaults, 4) }, 4)).toBe(false);
  });
});

describe('map areas', () => {
  it.each([',0,1,1', '0,,1,1', '0,0,,1', '0,0,1,', '0, ,1,1', '181,0,0,1', '0,0,-181,1'])(
    'refuses an empty or out-of-range coordinate in %s',
    (value) => {
      expect(parseMapArea(value)).toBeNull();
    },
  );

  it.each([
    { value: '0,0,0,0', area: { west: 0, south: 0, east: 0, north: 0 } },
    { value: ' -180 , -90 , 180 , 90 ', area: { west: -180, south: -90, east: 180, north: 90 } },
    { value: '170,-10,-170,10', area: { west: 170, south: -10, east: -170, north: 10 } },
  ])('keeps valid zero, boundary and date-line coordinates in $value', ({ value, area }) => {
    expect(parseMapArea(value)).toEqual(area);
  });

  it('rounds outwards so edge items stay inside', () => {
    expect(formatMapArea({ west: -114.123456, south: 51.000001, east: -113.999991, north: 51.5 })).toBe(
      '-114.12346,51,-113.99999,51.5',
    );
  });

  it('reads a written area back', () => {
    expect(parseMapArea('-114.1,51,-113.9,51.5')).toEqual({ west: -114.1, south: 51, east: -113.9, north: 51.5 });
  });

  it('refuses anything that is not four ordered coordinates', () => {
    expect(parseMapArea(null)).toBeNull();
    expect(parseMapArea('1,2,3')).toBeNull();
    expect(parseMapArea('a,b,c,d')).toBeNull();
    expect(parseMapArea('0,50,1,40')).toBeNull();
    expect(parseMapArea('0,-95,1,40')).toBeNull();
  });
});

describe('visible map area across the antimeridian', () => {
  const view = (west: number, east: number, south = -10, north = 10) => ({
    getWest: () => west,
    getEast: () => east,
    getSouth: () => south,
    getNorth: () => north,
  });

  it('wraps a view that straddles the date line into a west > east area', () => {
    expect(toMapArea(view(145, 205))).toEqual({ west: 145, south: -10, east: -155, north: 10 });
    expect(toMapArea(view(-200, -150))).toEqual({ west: 160, south: -10, east: -150, north: 10 });
  });

  it('keeps an ordinary view, and the whole world when the view is wider than it', () => {
    expect(toMapArea(view(-10, 10))).toEqual({ west: -10, south: -10, east: 10, north: 10 });
    expect(toMapArea(view(-300, 300, -100, 100))).toEqual({ west: -180, south: -90, east: 180, north: 90 });
  });

  it('finds items on both sides of the date line', () => {
    const area = toMapArea(view(145, 205));
    expect(isInMapArea(area, 170, 0)).toBe(true);
    expect(isInMapArea(area, -170, 0)).toBe(true);
    expect(isInMapArea(area, 0, 0)).toBe(false);
    expect(isInMapArea(area, -170, 20)).toBe(false);
    expect(isInMapArea(toMapArea(view(-10, 10)), 5, 5)).toBe(true);
  });

  it('widens a view on every side and wraps it (FL-1214)', () => {
    expect(widenMapArea(view(-10, 10))).toEqual({ west: -20, south: -20, east: 20, north: 20 });
    expect(widenMapArea(view(160, 200))).toEqual({ west: 140, south: -20, east: -140, north: 20 });
    expect(widenMapArea(view(-100, 100, -60, 60))).toEqual({ west: -180, south: -90, east: 180, north: 90 });
  });

  it('reads longitudes from a map panned across several world copies', () => {
    expect(toMapArea(view(710, 730))).toEqual({ west: -10, south: -10, east: 10, north: 10 });
  });

  it('knows whether an area sent earlier still holds the view (FL-1214)', () => {
    const world = { west: -180, south: -90, east: 180, north: 90 };
    const sent = widenMapArea(view(160, 200));
    expect(mapAreaCovers(world, toMapArea(view(170, 190)))).toBe(true);
    expect(mapAreaCovers(sent, toMapArea(view(170, 190)))).toBe(true);
    expect(mapAreaCovers(sent, toMapArea(view(130, 150)))).toBe(false);
    expect(mapAreaCovers(sent, toMapArea(view(170, 190, -30, 0)))).toBe(false);
    expect(mapAreaCovers(sent, world)).toBe(false);
  });

  it('knows whether two areas share any ground, across the date line too (FL-1214)', () => {
    const view = { west: 170, south: -10, east: -170, north: 10 };
    expect(mapAreasMeet(view, { west: -175, south: 5, east: -160, north: 20 })).toBe(true);
    expect(mapAreasMeet(view, { west: 160, south: -5, east: 172, north: 5 })).toBe(true);
    expect(mapAreasMeet(view, { west: 0, south: -5, east: 10, north: 5 })).toBe(false);
    expect(mapAreasMeet(view, { west: 175, south: 11, east: 178, north: 20 })).toBe(false);
  });
});

describe('mapLinkView (FL-2312)', () => {
  it('reads the view a #zoom/lat/lng link names, as MapLibre takes it', () => {
    expect(mapLinkView('#14/51.178/-115.57')).toEqual({ zoom: 14, center: [-115.57, 51.178] });
    // a bearing and pitch after the place are not part of it
    expect(mapLinkView('#11.5/52.87/-118.08/30/45')).toEqual({ zoom: 11.5, center: [-118.08, 52.87] });
  });

  it('refuses anything that is not a place', () => {
    expect(mapLinkView('')).toBeUndefined();
    expect(mapLinkView('#14/51.178')).toBeUndefined();
    expect(mapLinkView('#14/95/-115.57')).toBeUndefined();
    expect(mapLinkView('#14/51/-190')).toBeUndefined();
    expect(mapLinkView('#a/b/c')).toBeUndefined();
  });
});
