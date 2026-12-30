import { AssetTypeEnum, type ServerConfigDto } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { get } from 'svelte/store';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import MapScreen from '$lib/components/frameleaf/MapScreen.svelte';
import { BUBBLE_NAME_LAYER, CLUSTER_OBSTACLE_LAYER, clusterObstacleLayer } from '$lib/frameleaf/map-clusters';
import { namedPlaces } from '$lib/frameleaf/named-places.svelte';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { mapSettings } from '$lib/stores/preferences.store';
import {
  getGeoJsonStubProps,
  getMapLibreStubProps,
  resetMapLibreStub,
  setMapLibreStubMap,
  setMapLibreStubRenderChildren,
} from '@test-data/frameleaf/map-libre-stub';
import en from '../../../../../i18n/en.json';

/**
 * FL-193: the map's offline/unavailable state must appear even when the style or its tiles fail
 * before the map ever finishes its first load — not only once loaded once. `<MapLibre>` is mocked
 * out (`MapLibreStub`) so this can fire the same `error` event maplibre-gl fires for an unreachable
 * style host, and confirm the fix (attaching `onerror` when the map is created, not inside `onload`)
 * actually catches it.
 */

vi.mock('maplibre-gl', () => ({
  setWorkerUrl: vi.fn(),
  LngLatBounds: class {
    extend() {
      return this;
    }
  },
}));
vi.mock('maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url', () => ({ default: 'blob:mock-worker' }));
vi.mock('svelte-maplibre', async () => ({
  MapLibre: (await import('@test-data/frameleaf/MapLibreStub.svelte')).default,
  AttributionControl: (await import('@test-data/frameleaf/MapLibreChildStub.svelte')).default,
  GeoJSON: (await import('@test-data/frameleaf/GeoJSONStub.svelte')).default,
  MarkerLayer: (await import('@test-data/frameleaf/MapLibreChildStub.svelte')).default,
  Marker: (await import('@test-data/frameleaf/MapLibreChildStub.svelte')).default,
}));
vi.mock('$lib/managers/server-config-manager.svelte', () => ({
  serverConfigManager: {
    value: {
      mapLightStyleUrl: 'https://tiles.frameleaf.cloud/v1/style/light.json',
      mapDarkStyleUrl: 'https://tiles.frameleaf.cloud/v1/style/dark.json',
    } as ServerConfigDto,
  },
}));
vi.mock('@frameleaf/ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@frameleaf/ui')>();
  return { ...actual, themeManager: { value: actual.Theme.Light } };
});

beforeEach(() => {
  vi.clearAllMocks();
  resetMapLibreStub();
  addMessages('dev', en);
  sdkMock.getMapMarkers.mockResolvedValue([]);
  // FL-1214: a library this small comes whole from /map/clusters, with what /map/markers would send
  sdkMock.getMapClusters.mockImplementation(async ({ zoom, ...query }, options) => {
    expect(zoom).toBeTypeOf('number');
    const markers = await sdkMock.getMapMarkers(query, options);
    return { complete: true, total: markers.length, bounds: null, clusters: [], markers };
  });
  sdkMock.getMapStatistics.mockResolvedValue({ archived: 0, partner: 0, unlocated: 0 });
  sdkMock.getVisitedLandmarks.mockResolvedValue([]);
  sdkMock.getUserPlaces.mockResolvedValue([]);
  namedPlaces.reset();
});

describe('MapScreen search box (FL-1027)', () => {
  const searchBox = () => screen.queryByRole('combobox', { name: en.frameleaf_map_search_label });

  it('is on the library map', () => {
    render(MapScreen, { title: 'Map', onOpenAsset: vi.fn() });
    expect(searchBox()).toBeInTheDocument();
  });

  it('is not on an album map, where the viewer’s places are not shown', () => {
    sdkMock.getAlbumMapMarkers.mockResolvedValue([]);
    render(MapScreen, { title: 'Map', albumId: 'album-1', onOpenAsset: vi.fn() });
    expect(searchBox()).not.toBeInTheDocument();
  });

  it('is not on a shared link, whose visitor does not own the places', () => {
    const shared = vi.spyOn(authManager, 'isSharedLink', 'get').mockReturnValue(true);
    render(MapScreen, { title: 'Map', onOpenAsset: vi.fn() });
    expect(searchBox()).not.toBeInTheDocument();
    shared.mockRestore();
  });

  it('flies to a result without offering "Search this area" for the move', async () => {
    const flyTo = vi.fn();
    setMapLibreStubMap({
      getBounds: () => ({ getWest: () => -180, getEast: () => 180, getSouth: () => -90, getNorth: () => 90 }),
      getZoom: () => 3,
      fitBounds: vi.fn(),
      setStyle: vi.fn(),
      flyTo,
    });
    sdkMock.getUserPlaces.mockResolvedValue([
      {
        id: 'p1',
        name: 'Home',
        latitude: 51,
        longitude: -116,
        radiusMeters: 500,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
    render(MapScreen, { title: 'Map', onOpenAsset: vi.fn(), onSearchArea: vi.fn() });
    await waitFor(() => expect(namedPlaces.places).toHaveLength(1));

    await fireEvent.focus(searchBox()!);
    await fireEvent.click(await screen.findByRole('option'));

    expect(flyTo).toHaveBeenCalledWith(expect.objectContaining({ center: [-116, 51] }));
    expect(screen.queryByText(en.frameleaf_map_search_this_area)).not.toBeInTheDocument();
  });
});

describe('MapScreen (FL-193)', () => {
  it('shows the offline state when the style fails before the map ever loads', async () => {
    render(MapScreen, { title: 'Map', onOpenAsset: vi.fn() });

    expect(screen.queryByText(en.frameleaf_map_tiles_failed_title)).not.toBeInTheDocument();

    // The map's `load` event never fires for a style that failed outright, so this simulates the
    // startup failure the way maplibre-gl reports it: an `error` with no prior `load`.
    const { onerror } = getMapLibreStubProps();
    onerror?.({ error: new Error('style fetch failed') });

    await waitFor(() => expect(screen.getByText(en.frameleaf_map_tiles_failed_title)).toBeInTheDocument());
    expect(screen.getByText(en.frameleaf_map_tiles_failed_help)).toBeInTheDocument();
  });

  it('ignores a geojson source error, which is not a style or tile failure', async () => {
    render(MapScreen, { title: 'Map', onOpenAsset: vi.fn() });

    const { onerror } = getMapLibreStubProps();
    onerror?.({ error: new Error('boom'), sourceId: 'geojson' });
    // …nor is one from the names drawn beside the bubbles
    onerror?.({ error: new Error('boom'), sourceId: BUBBLE_NAME_LAYER });

    await Promise.resolve();
    expect(screen.queryByText(en.frameleaf_map_tiles_failed_title)).not.toBeInTheDocument();
  });

  it('recovers once "Try again" is used after a failure', async () => {
    render(MapScreen, { title: 'Map', onOpenAsset: vi.fn() });

    const { onerror } = getMapLibreStubProps();
    onerror?.({ error: new Error('style fetch failed') });
    await waitFor(() => expect(screen.getByText(en.frameleaf_map_tiles_failed_title)).toBeInTheDocument());

    await fireEvent.click(screen.getByText(en.frameleaf_map_try_again));

    await waitFor(() => expect(screen.queryByText(en.frameleaf_map_tiles_failed_title)).not.toBeInTheDocument());
  });

  it('says the located items could not be loaded, with a retry, instead of an empty map', async () => {
    sdkMock.getMapMarkers.mockRejectedValueOnce(new Error('offline'));
    render(MapScreen, { title: 'Map', onOpenAsset: vi.fn() });

    // No "0 in view" before there is an answer
    expect(screen.getByText(en.frameleaf_map_finding)).toBeInTheDocument();
    expect(await screen.findByText(en.frameleaf_map_load_failed_title)).toBeInTheDocument();
    expect(screen.queryByText(en.frameleaf_map_none_title)).not.toBeInTheDocument();

    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_map_try_again }));
    await waitFor(() => expect(screen.queryByText(en.frameleaf_map_load_failed_title)).not.toBeInTheDocument());
    expect(sdkMock.getMapMarkers).toHaveBeenCalledTimes(2);
    expect(await screen.findByText(en.frameleaf_map_none_title)).toBeInTheDocument();
  });

  // FL-1412 (M13): "no located photos yet" is not "none match these filters".
  describe('an empty map', () => {
    const defaults = {
      datePreset: 'all' as const,
      dateAfter: '',
      dateBefore: '',
      onlyFavorites: false,
      includeArchived: false,
      withSharedAlbums: true,
      withPartners: true,
    };
    beforeEach(() => mapSettings.update((settings) => ({ ...settings, ...defaults })));
    afterEach(() => mapSettings.update((settings) => ({ ...settings, ...defaults })));

    it('says a new library has no photos on the map yet, and offers nothing to reset', async () => {
      render(MapScreen, { title: 'Map', onOpenAsset: vi.fn() });

      const title = await screen.findByRole('heading', { name: 'No photos on the map yet' });
      const empty = title.closest<HTMLElement>('[data-testid="frameleaf-empty-state"]')!;
      expect(empty).toHaveTextContent('Photos that know where they were taken appear here.');
      expect(within(empty).queryByRole('button')).toBeNull();
      expect(screen.queryByText(en.frameleaf_map_empty_title)).not.toBeInTheDocument();
    });

    it('says none match under a narrowed date, and Reset map filters shows every date again', async () => {
      mapSettings.update((settings) => ({ ...settings, datePreset: '30d', onlyFavorites: true }));
      render(MapScreen, { title: 'Map', onOpenAsset: vi.fn() });

      const title = await screen.findByRole('heading', { name: 'No photos match on the map' });
      const empty = title.closest<HTMLElement>('[data-testid="frameleaf-empty-state"]')!;
      expect(empty).toHaveTextContent('Widen the dates or include archived items to see more.');
      expect(screen.queryByText(en.frameleaf_map_none_title)).not.toBeInTheDocument();
      expect(within(empty).getAllByRole('button')).toHaveLength(1);

      await fireEvent.click(within(empty).getByRole('button', { name: 'Reset map filters' }));
      expect(get(mapSettings)).toMatchObject({ datePreset: 'all', onlyFavorites: false, includeArchived: false });
      // still nothing located, and nothing narrowing it any more
      expect(await screen.findByRole('heading', { name: 'No photos on the map yet' })).toBeInTheDocument();
      expect(sdkMock.getMapMarkers).toHaveBeenLastCalledWith(
        expect.not.objectContaining({ fileCreatedAfter: expect.anything() }),
        expect.anything(),
      );
    });

    it('counts archived photos left out as a filter, and the reset brings them in', async () => {
      sdkMock.getMapStatistics.mockResolvedValue({ archived: 3, partner: 0, unlocated: 0 });
      render(MapScreen, { title: 'Map', onOpenAsset: vi.fn() });

      expect(await screen.findByRole('heading', { name: 'No photos match on the map' })).toBeInTheDocument();
      await fireEvent.click(screen.getByRole('button', { name: 'Reset map filters' }));
      expect(get(mapSettings).includeArchived).toBe(true);
    });

    it('offers the reset when the archived count could not be read, rather than saying there are none', async () => {
      sdkMock.getMapStatistics.mockRejectedValue(new Error('offline'));
      render(MapScreen, { title: 'Map', onOpenAsset: vi.fn() });

      expect(await screen.findByRole('heading', { name: 'No photos match on the map' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Reset map filters' })).toBeInTheDocument();
    });

    it('does not count Partner items, an album switch, against the library map', async () => {
      mapSettings.update((settings) => ({ ...settings, withPartners: false }));
      render(MapScreen, { title: 'Map', onOpenAsset: vi.fn() });

      expect(await screen.findByRole('heading', { name: 'No photos on the map yet' })).toBeInTheDocument();
    });

    // An album has no archived count of its own, so its empty map offers the reset rather than "none yet".
    it('offers the reset on an empty album map while archived items are left out', async () => {
      sdkMock.getAlbumMapMarkers.mockResolvedValue([]);
      render(MapScreen, { title: 'Album', albumId: 'album-1', onOpenAsset: vi.fn() });

      expect(await screen.findByRole('heading', { name: 'No photos match on the map' })).toBeInTheDocument();
      await fireEvent.click(screen.getByRole('button', { name: 'Reset map filters' }));
      expect(get(mapSettings).includeArchived).toBe(true);
      expect(await screen.findByRole('heading', { name: 'No photos on the map yet' })).toBeInTheDocument();
    });
  });

  it('keeps the In view list in step with the view when the style never loads (FL-51)', async () => {
    sdkMock.getMapMarkers.mockResolvedValue([
      { id: 'a0000000-0000-4000-8000-000000000001', lat: 10, lon: 50, city: 'Here', state: null, country: null },
    ]);
    let [west, east] = [-10, 10];
    setMapLibreStubMap({
      getBounds: () => ({
        getWest: () => west,
        getEast: () => east,
        getSouth: () => -90,
        getNorth: () => 90,
      }),
      getZoom: () => 3,
      fitBounds: vi.fn(),
      setStyle: vi.fn(),
    });
    render(MapScreen, { title: 'Map', onOpenAsset: vi.fn() });
    await waitFor(() => expect(screen.getByText('0 items in view')).toBeInTheDocument());

    // the style failed, so `load` never fires; a move must still re-count what is in view
    const { onerror, onmoveend } = getMapLibreStubProps();
    onerror?.({ error: new Error('style fetch failed') });
    [west, east] = [40, 60];
    onmoveend?.({});

    await waitFor(() => expect(screen.getByText('1 item in view')).toBeInTheDocument());
  });

  it('fits everything clear of the bottom tool bar on a phone (DISCOVERY-P2)', async () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn((query: string) => ({
        matches: query.includes('640px'),
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    );
    sdkMock.getMapMarkers.mockResolvedValue([
      { id: 'a0000000-0000-4000-8000-000000000001', lat: 10, lon: 50, city: 'Here', state: null, country: null },
    ]);
    const fitBounds = vi.fn();
    setMapLibreStubMap({
      getBounds: () => ({ getWest: () => -180, getEast: () => 180, getSouth: () => -90, getNorth: () => 90 }),
      getZoom: () => 3,
      fitBounds,
      setStyle: vi.fn(),
    });
    render(MapScreen, { title: 'Map', onOpenAsset: vi.fn() });
    await waitFor(() => expect(screen.getByText('1 item in view')).toBeInTheDocument());

    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_map_show_all }));
    expect(fitBounds).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ padding: { top: 64, bottom: 156, left: 32, right: 32 } }),
    );
    vi.unstubAllGlobals();
  });

  it('lists and searches the items of a view across the date line', async () => {
    sdkMock.getMapMarkers.mockResolvedValue(
      [170, -170, 0].map((lon, index) => ({
        id: `a0000000-0000-4000-8000-00000000000${index}`,
        lat: 0,
        lon,
        city: 'Here',
        state: null,
        country: null,
      })),
    );
    // MapLibre does not wrap its bounds: a view centred on the date line reads 145..205.
    setMapLibreStubMap({
      getBounds: () => ({ getWest: () => 145, getEast: () => 205, getSouth: () => -10, getNorth: () => 10 }),
      getZoom: () => 3,
      fitBounds: vi.fn(),
      setStyle: vi.fn(),
    });
    const onSearchArea = vi.fn();
    render(MapScreen, { title: 'Map', onOpenAsset: vi.fn(), onSearchArea });
    await waitFor(() => expect(sdkMock.getMapMarkers).toHaveBeenCalled());
    getMapLibreStubProps().onmoveend?.({ originalEvent: {} });

    await waitFor(() => expect(screen.getByText('2 items in view')).toBeInTheDocument());
    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_map_search_this_area }));
    expect(onSearchArea).toHaveBeenCalledWith({ west: 145, south: -10, east: -155, north: 10 });
  });

  it('draws the In view list a page at a time for a large library (FL-139)', async () => {
    let reachEnd: ((entries: { isIntersecting: boolean }[]) => void) | undefined;
    vi.stubGlobal(
      'IntersectionObserver',
      vi.fn(function (callback: typeof reachEnd) {
        reachEnd = callback;
        return { observe: vi.fn(), disconnect: vi.fn(), unobserve: vi.fn(), takeRecords: vi.fn() };
      }),
    );
    sdkMock.getMapMarkers.mockResolvedValue(
      Array.from({ length: 300 }, (_, index) => ({
        id: `a0000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
        lat: 10,
        lon: 0,
        city: 'Here',
        state: null,
        country: null,
      })),
    );
    setMapLibreStubMap({
      getBounds: () => ({ getWest: () => -10, getEast: () => 10, getSouth: () => -90, getNorth: () => 90 }),
      getZoom: () => 3,
      fitBounds: vi.fn(),
      setStyle: vi.fn(),
    });
    mapSettings.update((settings) => ({ ...settings, showAssetPanel: true }));
    const { container } = render(MapScreen, { title: 'Map', onOpenAsset: vi.fn() });
    getMapLibreStubProps().onmoveend?.({});
    const rows = () => container.querySelectorAll('button.row').length;

    await waitFor(() => expect(screen.getByText('300 items in view')).toBeInTheDocument());
    expect(rows()).toBe(120);

    reachEnd?.([{ isIntersecting: true }]);
    await waitFor(() => expect(rows()).toBe(240));
    vi.unstubAllGlobals();
    mapSettings.update((settings) => ({ ...settings, showAssetPanel: false }));
  });

  it('keeps the markers source and the layers its bubbles are read through when the theme swaps the style', () => {
    const setStyle = vi.fn();
    setMapLibreStubMap({
      getBounds: () => ({ getWest: () => -10, getEast: () => 10, getSouth: () => -90, getNorth: () => 90 }),
      getZoom: () => 3,
      fitBounds: vi.fn(),
      setStyle,
    });
    render(MapScreen, { title: 'Map', onOpenAsset: vi.fn() });
    const [url, { transformStyle }] = setStyle.mock.calls[0];
    expect(url).toBe('https://tiles.frameleaf.cloud/v1/style/light.json');

    const markers = { type: 'geojson', data: { type: 'FeatureCollection', features: [] } };
    const tiles = { type: 'vector', url: 'https://tiles.frameleaf.cloud/v1.json' };
    const swapped = transformStyle(
      {
        version: 8,
        sources: { tiles, geojson: markers },
        layers: [
          { id: 'land', type: 'background' },
          { id: 'fill-1', type: 'fill', source: 'geojson' },
          clusterObstacleLayer('geojson'),
        ],
      },
      { version: 8, sources: { tiles }, layers: [{ id: 'land-dark', type: 'background' }] },
    );

    expect(swapped.sources).toEqual({ tiles, geojson: markers });
    // Not the obstacles: they go back on with the place-name offsets, which the new style has lost.
    expect(swapped.layers.map(({ id }: { id: string }) => id)).toEqual(['land-dark', 'fill-1']);
  });

  it('puts the bubble obstacles back after a theme change only once MapLibre has drawn its frame', async () => {
    render(MapScreen, { title: 'Map', onOpenAsset: vi.fn() });
    const listeners: Record<string, (event: { sourceId?: string }) => void> = {};
    let obstacles: unknown;
    const addLayer = vi.fn((layer: unknown) => {
      obstacles = layer;
    });
    // The new style has dropped the obstacle layer and kept the markers source, tiles and all.
    getMapLibreStubProps().onload?.({
      on: (type: string, listener: (event: { sourceId?: string }) => void) => (listeners[type] = listener),
      getLayer: () => obstacles,
      getSource: () => ({}),
      getStyle: () => ({ layers: [] }),
      hasImage: () => true,
      addLayer,
    });
    // the first load has put the obstacles on (below); the theme change then drops them
    await Promise.resolve();
    obstacles = undefined;
    addLayer.mockClear();

    // MapLibre reports the change from inside its frame, after it has evaluated the layers and before
    // it draws them: a symbol layer added here is drawn with no layout and throws in the renderer.
    listeners.sourcedata({ sourceId: 'geojson' });
    listeners.styledata({});
    expect(addLayer).not.toHaveBeenCalled();

    await Promise.resolve();
    expect(addLayer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: CLUSTER_OBSTACLE_LAYER }));
  });

  it('puts the bubble obstacles on at the first load, with no style or source event left to wait for', async () => {
    render(MapScreen, { title: 'Map', onOpenAsset: vi.fn() });
    const addLayer = vi.fn();
    // The markers source went on at "style.load": its events are over by the time "load" runs this.
    getMapLibreStubProps().onload?.({
      on: vi.fn(),
      getLayer: () => {},
      getSource: () => ({}),
      getStyle: () => ({ layers: [] }),
      hasImage: () => true,
      addLayer,
    });
    expect(addLayer).not.toHaveBeenCalled();

    await Promise.resolve();
    expect(addLayer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: CLUSTER_OBSTACLE_LAYER }));
  });

  it('names the bubbles when the map comes to rest, and is quiet until the names layer is there', async () => {
    render(MapScreen, { title: 'Map', onOpenAsset: vi.fn() });
    const listeners: Record<string, () => void> = {};
    const getSource = vi.fn();
    getMapLibreStubProps().onload?.({
      on: (type: string, listener: () => void) => (listeners[type] = listener),
      getLayer: () => ({}),
      getSource,
    });
    await Promise.resolve();
    getSource.mockClear();

    listeners.idle();
    expect(getSource).toHaveBeenCalledWith(BUBBLE_NAME_LAYER);
    // while it moves, a name only ever goes: nothing to do before one is drawn
    listeners.move();
    await Promise.resolve();
    expect(getSource).toHaveBeenCalledTimes(2);
  });

  describe('a large library (FL-1214)', () => {
    const cell = {
      id: 'c0000000-0000-4000-8000-000000000001',
      lat: 10,
      lon: 50,
      count: 40,
      videos: 4,
      city: 'Here',
      state: null,
      country: null,
      west: 49,
      south: 9,
      east: 51,
      north: 11,
    };
    const item = {
      id: 'a0000000-0000-4000-8000-000000000001',
      lat: 11,
      lon: 51,
      city: 'Here',
      state: null,
      country: null,
      type: AssetTypeEnum.Video,
    };
    let zoom = 3;
    beforeEach(() => {
      zoom = 3;
      sdkMock.getMapClusters.mockResolvedValue({
        complete: false,
        total: 50_000,
        bounds: { west: -100, south: -50, east: 100, north: 50 },
        clusters: [cell],
        markers: [item],
      });
      setMapLibreStubMap({
        getBounds: () => ({ getWest: () => 40, getEast: () => 60, getSouth: () => -10, getNorth: () => 30 }),
        getZoom: () => zoom,
        fitBounds: vi.fn(),
        setStyle: vi.fn(),
      });
    });
    afterEach(() => {
      mapSettings.update((settings) => ({ ...settings, showAssetPanel: false, loadAllItems: false }));
    });

    it("counts the server's grouped cells, and asks again for a new zoom level", async () => {
      render(MapScreen, { title: 'Map', onOpenAsset: vi.fn() });

      await waitFor(() => expect(screen.getByText('41 items in view')).toBeInTheDocument());
      // FL-1870 (EXP-28): written like the count beside it, with its thousands separator.
      expect(screen.getByText(/50[,.\s]000 located/)).toBeInTheDocument();
      expect(screen.getByText('36 photos · 5 videos')).toBeInTheDocument();
      // the first answer covers the whole library, grouped coarsely; then the view at the map's own
      // zoom level, and as much again around it
      expect(sdkMock.getMapClusters.mock.calls[0][0]).toEqual({ withSharedAlbums: true, zoom: 2 });
      await waitFor(() => expect(sdkMock.getMapClusters).toHaveBeenCalledTimes(2));
      expect(sdkMock.getMapClusters).toHaveBeenLastCalledWith(
        { withSharedAlbums: true, zoom: 3, west: 30, east: 70, south: -30, north: 50 },
        expect.anything(),
      );
      expect(sdkMock.getMapMarkers).not.toHaveBeenCalled();

      // the same zoom level inside what was sent asks for nothing; a new level asks again
      await waitFor(() => expect(screen.getByText('41 items in view')).toBeInTheDocument());
      getMapLibreStubProps().onmoveend?.({});
      expect(sdkMock.getMapClusters).toHaveBeenCalledTimes(2);
      zoom = 5.4;
      getMapLibreStubProps().onmoveend?.({});
      await waitFor(() => expect(sdkMock.getMapClusters).toHaveBeenCalledTimes(3));
      expect(sdkMock.getMapClusters).toHaveBeenLastCalledWith(
        { withSharedAlbums: true, zoom: 5, west: 30, east: 70, south: -30, north: 50 },
        expect.anything(),
      );
    });

    it('reads the In view rows a page at a time when a cell is in view', async () => {
      mapSettings.update((settings) => ({ ...settings, showAssetPanel: true }));
      sdkMock.getMapMarkers.mockResolvedValue([{ ...item, originalFileName: 'tram.jpg' }]);
      render(MapScreen, { title: 'Map', onOpenAsset: vi.fn() });

      expect(await screen.findByText('tram.jpg')).toBeInTheDocument();
      expect(sdkMock.getMapMarkers).toHaveBeenCalledWith(
        { withSharedAlbums: true, west: 40, east: 60, south: -10, north: 30, skip: 0, take: 120 },
        expect.anything(),
      );
    });

    it('asks for the next page when the list was scrolled while a page was loading', async () => {
      let reachEnd: ((entries: { isIntersecting: boolean }[]) => void) | undefined;
      vi.stubGlobal(
        'IntersectionObserver',
        vi.fn(function (callback: typeof reachEnd) {
          reachEnd = callback;
          return { observe: vi.fn(), disconnect: vi.fn(), unobserve: vi.fn(), takeRecords: vi.fn() };
        }),
      );
      mapSettings.update((settings) => ({ ...settings, showAssetPanel: true }));
      sdkMock.getMapClusters.mockResolvedValue({
        complete: false,
        total: 50_000,
        bounds: null,
        clusters: [{ ...cell, count: 400 }],
        markers: [],
      });
      const page = (skip: number) =>
        Array.from({ length: 120 }, (_, index) => ({
          ...item,
          id: `a0000000-0000-4000-8000-${String(skip + index).padStart(12, '0')}`,
        }));
      let answer: (rows: ReturnType<typeof page>) => void = () => {};
      sdkMock.getMapMarkers.mockImplementation(({ skip }) =>
        skip === 0 ? new Promise((resolve) => (answer = resolve)) : Promise.resolve(page(skip ?? 0)),
      );
      render(MapScreen, { title: 'Map', onOpenAsset: vi.fn() });

      await waitFor(() => expect(sdkMock.getMapMarkers).toHaveBeenCalledTimes(1));
      // the end of the list comes into view before the first page has arrived
      await waitFor(() => expect(reachEnd).toBeDefined());
      reachEnd?.([{ isIntersecting: true }]);
      answer(page(0));

      await waitFor(() =>
        expect(sdkMock.getMapMarkers).toHaveBeenLastCalledWith(
          expect.objectContaining({ skip: 120, take: 120 }),
          expect.anything(),
        ),
      );
      vi.unstubAllGlobals();
    });

    it('reads the rows from the server when a cell outside the view reaches into it', async () => {
      mapSettings.update((settings) => ({ ...settings, showAssetPanel: true }));
      // centred east of the view (40..60), its items reach back to 59
      sdkMock.getMapClusters.mockResolvedValue({
        complete: false,
        total: 50_000,
        bounds: null,
        clusters: [{ ...cell, lon: 61, west: 59, east: 63 }],
        markers: [item],
      });
      sdkMock.getMapMarkers.mockResolvedValue([item, { ...item, id: 'a0000000-0000-4000-8000-000000000002' }]);
      render(MapScreen, { title: 'Map', onOpenAsset: vi.fn() });

      await waitFor(() =>
        expect(sdkMock.getMapMarkers).toHaveBeenCalledWith(
          expect.objectContaining({ west: 40, east: 60, skip: 0, take: 120 }),
          expect.anything(),
        ),
      );
    });

    it('reads on past a page of rows it already lists', async () => {
      mapSettings.update((settings) => ({ ...settings, showAssetPanel: true }));
      const row = (index: number) => ({ ...item, id: `a0000000-0000-4000-8000-${String(index).padStart(12, '0')}` });
      // new items moved the second page back onto the first one's rows
      sdkMock.getMapMarkers.mockImplementation(({ skip }) =>
        Promise.resolve(skip === 0 || skip === 2 ? [row(1), row(2)] : skip === 4 ? [row(3)] : []),
      );
      render(MapScreen, { title: 'Map', onOpenAsset: vi.fn() });

      await waitFor(() =>
        expect(sdkMock.getMapMarkers).toHaveBeenCalledWith(expect.objectContaining({ skip: 4 }), expect.anything()),
      );
      expect(await screen.findAllByRole('button', { name: /Centre map on/ })).toHaveLength(3);
    });

    it('lets the viewer read the in-view items past the loaded rows (FL-1216)', async () => {
      mapSettings.update((settings) => ({ ...settings, showAssetPanel: true }));
      const row = (index: number) => ({
        ...item,
        id: `a0000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
        originalFileName: `row-${index}.jpg`,
      });
      const page = (skip: number) => Array.from({ length: 120 }, (_, index) => row(skip + index));
      // a full first page, a second that repeats one row the list holds, then the last rows
      sdkMock.getMapMarkers.mockImplementation(({ skip }) =>
        Promise.resolve(skip === 0 ? page(0) : skip === 120 ? [row(119), ...page(120)].slice(0, 120) : [row(239)]),
      );
      const onOpenAsset = vi.fn();
      render(MapScreen, { title: 'Map', onOpenAsset });

      await fireEvent.click(await screen.findByText('row-3.jpg'));
      const [id, order, more] = onOpenAsset.mock.calls[0] as [string, string[], () => Promise<string[]>];
      expect(id).toBe(row(3).id);
      expect(order).toHaveLength(120);
      const listCalls = sdkMock.getMapMarkers.mock.calls.length;

      expect(await more()).toEqual(
        page(120)
          .slice(0, 119)
          .map(({ id }) => id),
      );
      expect(sdkMock.getMapMarkers).toHaveBeenLastCalledWith({
        withSharedAlbums: true,
        west: 40,
        east: 60,
        south: -10,
        north: 30,
        skip: 120,
        take: 120,
      });
      expect(await more()).toEqual([row(239).id]);
      // a short page was the last one
      expect(await more()).toEqual([]);
      expect(sdkMock.getMapMarkers).toHaveBeenCalledTimes(listCalls + 2);
    });

    it('passes nothing to read on when every item in view is listed', async () => {
      sdkMock.getMapClusters.mockResolvedValue({
        complete: false,
        total: 50_000,
        bounds: null,
        clusters: [],
        markers: [item],
      });
      const onOpenAsset = vi.fn();
      mapSettings.update((settings) => ({ ...settings, showAssetPanel: true }));
      render(MapScreen, { title: 'Map', onOpenAsset });

      await fireEvent.click(await screen.findByRole('button', { name: /^(?!Centre).*Here/ }));
      expect(onOpenAsset).toHaveBeenCalledWith(item.id, [item.id], undefined);
    });

    it('drops the In view rows of the old filters as soon as a filter changes (FL-1247)', async () => {
      mapSettings.update((settings) => ({ ...settings, showAssetPanel: true, onlyFavorites: false }));
      sdkMock.getMapMarkers.mockImplementation(({ skip }) =>
        Promise.resolve(skip === 0 ? [{ ...item, originalFileName: 'tram.jpg' }] : []),
      );
      render(MapScreen, { title: 'Map', onOpenAsset: vi.fn() });
      expect(await screen.findByText('tram.jpg')).toBeInTheDocument();

      // the new filters' points take a while (or never come)
      sdkMock.getMapClusters.mockReturnValue(new Promise(() => {}));
      try {
        mapSettings.update((settings) => ({ ...settings, onlyFavorites: true }));
        await waitFor(() => expect(screen.queryByText('tram.jpg')).toBeNull());
      } finally {
        mapSettings.update((settings) => ({ ...settings, onlyFavorites: false }));
      }
    });

    it('never adds a page read under the old filters once a filter changes (FL-1247)', async () => {
      mapSettings.update((settings) => ({ ...settings, showAssetPanel: true, onlyFavorites: false }));
      let answer: (rows: unknown[]) => void = () => {};
      let signal: AbortSignal | undefined;
      sdkMock.getMapMarkers.mockImplementation((_query, options) => {
        signal = options?.signal ?? undefined;
        return new Promise((resolve) => (answer = resolve as typeof answer)) as never;
      });
      render(MapScreen, { title: 'Map', onOpenAsset: vi.fn() });
      await waitFor(() => expect(sdkMock.getMapMarkers).toHaveBeenCalled());

      sdkMock.getMapClusters.mockReturnValue(new Promise(() => {}));
      try {
        mapSettings.update((settings) => ({ ...settings, onlyFavorites: true }));
        await waitFor(() => expect(signal?.aborted).toBe(true));
        answer([{ ...item, originalFileName: 'old.jpg' }]);
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(screen.queryByText('old.jpg')).toBeNull();
      } finally {
        mapSettings.update((settings) => ({ ...settings, onlyFavorites: false }));
      }
    });

    it('loads every item at once when the settings ask for it', async () => {
      mapSettings.update((settings) => ({ ...settings, loadAllItems: true }));
      sdkMock.getMapMarkers.mockResolvedValue([item]);
      render(MapScreen, { title: 'Map', onOpenAsset: vi.fn() });

      await waitFor(() => expect(screen.getByText('1 item in view')).toBeInTheDocument());
      expect(sdkMock.getMapMarkers).toHaveBeenCalledWith({ withSharedAlbums: true }, expect.anything());
      expect(sdkMock.getMapClusters).not.toHaveBeenCalled();

      await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_map_settings }));
      expect(screen.getByRole('switch', { name: en.frameleaf_map_load_all })).toHaveAttribute('aria-checked', 'true');
    });
  });
});

describe('MapScreen named places (FL-1019)', () => {
  const place = {
    id: 'b0000000-0000-4000-8000-000000000001',
    name: 'Home',
    latitude: 51,
    longitude: -115,
    radiusMeters: 250,
    createdAt: '2026-11-22T00:00:00.000Z',
    updatedAt: '2026-11-22T00:00:00.000Z',
  };
  const stubMap = () => {
    const handlers: Record<string, (event: unknown) => void> = {};
    setMapLibreStubMap({
      getBounds: () => ({ getWest: () => -180, getEast: () => 180, getSouth: () => -90, getNorth: () => 90 }),
      getCenter: () => ({ lat: 51.5, lng: -116 }),
      getZoom: () => 12,
      fitBounds: vi.fn(),
      setStyle: vi.fn(),
      on: (name: string, handler: (event: unknown) => void) => (handlers[name] = handler),
      off: vi.fn(),
    });
    return handlers;
  };

  it('names a place at the centre of the map from the toolbar, with the privacy note', async () => {
    stubMap();
    sdkMock.createUserPlace.mockResolvedValue({ ...place, name: 'Cabin' });
    render(MapScreen, { title: 'Map', onOpenAsset: vi.fn() });

    await fireEvent.click(await screen.findByRole('button', { name: 'Name this place' }));
    const panel = screen.getByRole('dialog', { name: 'Name this place' });
    expect(within(panel).getByText('Only you see these names.')).toBeInTheDocument();
    expect(within(panel).getByRole('button', { name: 'Save place' })).toBeDisabled();

    await fireEvent.input(within(panel).getByLabelText('Name'), { target: { value: ' Cabin ' } });
    await fireEvent.input(within(panel).getByLabelText('How far it reaches'), { target: { value: '9' } });
    await fireEvent.click(within(panel).getByRole('button', { name: 'Save place' }));

    await waitFor(() =>
      expect(sdkMock.createUserPlace).toHaveBeenCalledWith({
        userPlaceCreateDto: { name: 'Cabin', radiusMeters: 500, latitude: 51.5, longitude: -116 },
      }),
    );
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Name this place' })).toBeNull());
    expect(namedPlaces.places.map(({ name }) => name)).toEqual(['Cabin']);
  });

  it('opens the panel where the map was right-clicked, and Escape closes it', async () => {
    const handlers = stubMap();
    render(MapScreen, { title: 'Map', onOpenAsset: vi.fn() });
    await screen.findByRole('button', { name: 'Name this place' });

    handlers.contextmenu({ lngLat: { lat: 10, lng: 20 } });
    const panel = await screen.findByRole('dialog', { name: 'Name this place' });
    await fireEvent.keyDown(panel, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Name this place' })).toBeNull());
  });

  it('says a name is taken, ignoring capitals, without asking the server', async () => {
    stubMap();
    sdkMock.getUserPlaces.mockResolvedValue([place]);
    render(MapScreen, { title: 'Map', onOpenAsset: vi.fn() });
    await waitFor(() => expect(namedPlaces.loaded).toBe(true));

    await fireEvent.click(screen.getByRole('button', { name: 'Name this place' }));
    const panel = screen.getByRole('dialog', { name: 'Name this place' });
    await fireEvent.input(within(panel).getByLabelText('Name'), { target: { value: 'HOME' } });
    await fireEvent.click(within(panel).getByRole('button', { name: 'Save place' }));

    expect(await within(panel).findByRole('alert')).toHaveTextContent('You already have a place with this name.');
    expect(sdkMock.createUserPlace).not.toHaveBeenCalled();
  });

  it('opens Change this place for a click inside a circle', async () => {
    const handlers = stubMap();
    sdkMock.getUserPlaces.mockResolvedValue([place]);
    render(MapScreen, { title: 'Map', onOpenAsset: vi.fn() });
    await waitFor(() => expect(namedPlaces.loaded).toBe(true));
    const target = document.createElement('canvas');
    target.classList.add('maplibregl-canvas');

    handlers.click({ lngLat: { lat: 51, lng: -115 }, originalEvent: { target } });

    const panel = await screen.findByRole('dialog', { name: 'Change this place' });
    expect(within(panel).getByLabelText('Name')).toHaveValue('Home');
  });

  it('keeps the names off an album map', async () => {
    stubMap();
    sdkMock.getAlbumMapMarkers.mockResolvedValue([]);
    render(MapScreen, { title: 'Album', albumId: 'album-1', onOpenAsset: vi.fn() });

    await screen.findByRole('toolbar');
    expect(screen.queryByRole('button', { name: 'Name this place' })).toBeNull();
    expect(sdkMock.getUserPlaces).not.toHaveBeenCalled();
  });
});

describe('MapScreen RC map fixes', () => {
  const marker = (index: number, lat: number, lon: number) => ({
    id: `a0000000-0000-4000-8000-00000000000${index}`,
    lat,
    lon,
    city: 'Jasper',
    state: null,
    country: 'Canada',
    originalFileName: `${index}.jpg`,
  });
  const stubView = (extra: Record<string, unknown> = {}) =>
    setMapLibreStubMap({
      getBounds: () => ({ getWest: () => -180, getEast: () => 180, getSouth: () => -90, getNorth: () => 90 }),
      getZoom: () => 3,
      fitBounds: vi.fn(),
      setStyle: vi.fn(),
      ...extra,
    });

  afterEach(() => {
    history.replaceState(null, '', location.pathname);
    vi.unstubAllGlobals();
  });

  it('shows the place a #zoom/lat/lng link names, whatever the stage does as it lays out (FL-2312)', async () => {
    history.replaceState(null, '', '#14/51.178/-115.57');
    const jumpTo = vi.fn();
    stubView({ jumpTo });
    render(MapScreen, { title: 'Map', onOpenAsset: vi.fn() });

    // set outright (which also stops svelte-maplibre's ease towards the same place), not eased to
    await waitFor(() => expect(jumpTo).toHaveBeenCalledWith({ zoom: 14, center: [-115.57, 51.178] }));
    expect(jumpTo).toHaveBeenCalledTimes(1);
  });

  it('gives every point its own id as its feature id, so a point read from two tiles is drawn once (FL-2309)', async () => {
    sdkMock.getMapMarkers.mockResolvedValue([marker(1, 52.87, -118.08), marker(2, 52.871, -118.081)]);
    stubView();
    setMapLibreStubRenderChildren(true);
    render(MapScreen, { title: 'Map', onOpenAsset: vi.fn() });
    await waitFor(() => expect(screen.getByText('2 items in view')).toBeInTheDocument());

    const { promoteId, data } = getGeoJsonStubProps() as {
      promoteId?: string;
      data: { features: { properties: Record<string, unknown> }[] };
    };
    expect(promoteId).toBeTypeOf('string');
    const ids = data.features.map(({ properties }) => properties[promoteId!]);
    expect(ids).toEqual(['a0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000002']);
  });

  it('opens a focused photo marker on Enter, as it does on Space (FL-2313)', async () => {
    stubView();
    const { container } = render(MapScreen, { title: 'Map', onOpenAsset: vi.fn() });
    // what svelte-maplibre puts on the map for a marker drawn `asButton`
    const button = document.createElement('div');
    button.className = 'maplibregl-marker';
    button.setAttribute('role', 'button');
    button.tabIndex = 0;
    const click = vi.fn();
    button.addEventListener('click', click);
    container.querySelector('.stage')!.append(button);

    await fireEvent.keyDown(button, { key: 'Enter' });

    expect(click).toHaveBeenCalledTimes(1);
  });

  it('fits everything below the search box and the in-view chip on a phone (FL-2314)', async () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn((query: string) => ({
        matches: query.includes('640px'),
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    );
    sdkMock.getMapMarkers.mockResolvedValue([marker(1, 10, 50)]);
    const fitBounds = vi.fn();
    stubView({ fitBounds });
    const { container } = render(MapScreen, { title: 'Map', onOpenAsset: vi.fn() });
    await waitFor(() => expect(screen.getByText('1 item in view')).toBeInTheDocument());
    // the stage starts under the 55px header; the box and chip end 162px down the page
    vi.spyOn(container.querySelector('.stage')!, 'getBoundingClientRect').mockReturnValue({ top: 55 } as DOMRect);
    vi.spyOn(container.querySelector('.overlay.top-left')!, 'getBoundingClientRect').mockReturnValue({
      bottom: 162,
    } as DOMRect);

    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_map_show_all }));

    expect(fitBounds).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ padding: { top: 107 + 64, bottom: 156, left: 32, right: 32 } }),
    );
  });
});

describe('MapScreen in Frameleaf 2.0 (FL-2489)', () => {
  const legend = () => screen.queryByRole('group', { name: en.frameleaf_map_legend });

  it('keeps the legend, the list and the wording of the classic map without `look2`', () => {
    render(MapScreen, { title: 'Map', onOpenAsset: vi.fn() });
    expect(legend()).toBeInTheDocument();
  });

  it('has no legend, and switches for outlines and attractions in its settings', async () => {
    render(MapScreen, { title: 'Map', onOpenAsset: vi.fn(), look2: { mode: 'page' } });
    // the top bar's box finds places then (FL-2499)
    expect(screen.queryByRole('combobox', { name: en.frameleaf_map_search_label })).not.toBeInTheDocument();
    expect(legend()).not.toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_map_settings }));
    const outlines = screen.getByRole('switch', { name: en.frameleaf_places_map_outlines });
    expect(outlines).toBeChecked();
    await fireEvent.click(outlines);
    expect(get(mapSettings).hideOutlines).toBe(true);
    mapSettings.update(({ hideOutlines: _, ...settings }) => settings);
  });

  it('beside the list of places has no list or search of its own', () => {
    render(MapScreen, { title: 'Map', onOpenAsset: vi.fn(), look2: { mode: 'side' } });
    expect(screen.queryByRole('button', { name: en.frameleaf_map_show_list })).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: en.frameleaf_map_search_label })).not.toBeInTheDocument();
  });

  it('keeps the altitude a number until a card shows it, and leaves out a photo that is gone', async () => {
    const at = (id: string) => ({ id, lat: 51, lon: -114, city: null, state: null, country: null, altitude: 1045 });
    sdkMock.getMapClusters.mockResolvedValue({
      complete: true,
      total: 2,
      bounds: null,
      clusters: [],
      markers: [at('a'), at('b')],
    } as never);
    setMapLibreStubRenderChildren(true);
    const formatter = vi.spyOn(Intl, 'NumberFormat');
    render(MapScreen, { title: 'Map', onOpenAsset: vi.fn(), look2: { mode: 'page', gone: new Set(['b']) } });
    type Data = { features: { properties: object }[] };
    await waitFor(() => expect((getGeoJsonStubProps().data as Data).features).toHaveLength(1));
    expect((getGeoJsonStubProps().data as Data).features[0].properties).toMatchObject({
      id: 'a',
      line: '',
      altitude: 1045,
    });
    expect(formatter.mock.calls.filter(([, options]) => options?.unit === 'meter')).toEqual([]);
    formatter.mockRestore();
  });
});
