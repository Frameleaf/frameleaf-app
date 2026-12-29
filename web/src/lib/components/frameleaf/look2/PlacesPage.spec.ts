import {
  MapMeasuredFrom,
  type MapHighlightsResponseDto,
  type MapPlaceResponseDto,
  type MapTownResponseDto,
  type MemoryResponseDto,
  type SearchLandmarkResponseDto,
  type UserPlaceResponseDto,
} from '@frameleaf/sdk';
import { toastManager } from '@frameleaf/ui';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { tick } from 'svelte';
import { addMessages } from 'svelte-i18n';
import en from '$i18n/en.json';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import AtlasMap from '$lib/components/frameleaf/look2/AtlasMap.svelte';
import PlacesPage from '$lib/components/frameleaf/look2/PlacesPage.svelte';
import { atlas, atlasView } from '$lib/frameleaf/atlas.svelte';
import { SNAPSHOT_MAX_ITEMS } from '$lib/frameleaf/bulk-operations';
import { look } from '$lib/frameleaf/look.svelte';
import { namedPlaces } from '$lib/frameleaf/named-places.svelte';
import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
import { eventManager } from '$lib/managers/event-manager.svelte';
import { atlasMapStub } from '@test-data/frameleaf/atlas-map-stub';

const state = vi.hoisted(() => ({
  url: new URL('http://localhost/places'),
  map: true,
  undo: undefined as undefined | (() => void),
  memories: [] as unknown[],
}));
vi.mock('$app/state', () => ({ page: { get url() { return state.url; }, state: {} } })); // prettier-ignore
vi.mock('$app/navigation', () => ({ goto: vi.fn(async () => {}) }));
vi.mock('$lib/components/frameleaf/MapScreen.svelte', async () => ({
  default: (await import('@test-data/frameleaf/AtlasMapStub.svelte')).default,
}));
vi.mock('$lib/components/frameleaf/look2/AtlasLayers.svelte', async () => ({
  default: (await import('@test-data/frameleaf/EmptyStub.svelte')).default,
}));
vi.mock('$lib/components/frameleaf/PlacesRestoringNotice.svelte', async () => ({
  default: (await import('@test-data/frameleaf/EmptyStub.svelte')).default,
}));
vi.mock('$lib/managers/feature-flags-manager.svelte', () => ({
  featureFlagsManager: { value: { get map() { return state.map; } } }, // prettier-ignore
}));
vi.mock('$lib/managers/auth-manager.svelte', () => ({
  authManager: { params: {}, authenticated: true, user: { id: 'me' }, captureSession: () => () => true },
}));
vi.mock('$lib/managers/memory-manager.svelte', () => ({
  memoryManager: { refresh: vi.fn(), get memories() { return state.memories; } }, // prettier-ignore
}));
vi.mock('$lib/frameleaf/confirm', () => ({ confirmFrameleaf: vi.fn(async () => true) }));
vi.mock('$lib/frameleaf/toast', () => ({
  TOAST_ACTION_TIMEOUT_MS: 8000,
  toastAction: vi.fn(),
  toastUndo: (_: string, undo: () => void) => (state.undo = undo),
}));

const calgary: MapTownResponseDto = {
  city: 'Calgary',
  state: 'Alberta',
  country: 'Canada',
  community: null,
  assetCount: 9,
  coverAssetId: 'calgary-cover',
  latitude: 51.05,
  longitude: -114.07,
  lastTakenAt: '2024-06-01T10:00:00.000Z',
};
const inglewood: MapTownResponseDto = {
  ...calgary,
  community: 'Inglewood',
  assetCount: 4,
  coverAssetId: 'ingle-cover',
};
const banff = {
  id: 'Q41858',
  name: 'Banff National Park',
  kind: 'national_park',
  assetCount: 5,
  coverAssetId: 'banff-cover',
  latitude: 51.5,
  longitude: -116,
  radiusM: 40_000,
  city: 'Banff',
  state: 'Alberta',
  country: 'Canada',
  lastTakenAt: '2023-07-02T10:00:00.000Z',
} as SearchLandmarkResponseDto;
const home = {
  id: 'home',
  name: 'Home',
  latitude: 51.05,
  longitude: -114.07,
  radiusMeters: 200,
} as UserPlaceResponseDto;
const photo = {
  city: 'Lima',
  state: null,
  country: 'Peru',
  latitude: -12,
  longitude: -77,
  localDateTime: '2020-01-02',
};
const highlights = (kind: MapMeasuredFrom): MapHighlightsResponseDto => ({
  measuredFrom: { kind, name: kind === MapMeasuredFrom.Home ? 'Home' : 'Calgary', latitude: 51, longitude: -114 },
  highest: { ...photo, assetId: 'high', altitude: 2281.4 },
  farthest: { ...photo, assetId: 'far', distance: 7_550_000 },
  newest: { ...photo, assetId: 'new' },
});
const place: MapPlaceResponseDto = {
  name: 'Banff National Park',
  assetCount: 5,
  coverAssetId: 'banff-cover',
  firstTakenAt: '2023-07-01T10:00:00.000Z',
  lastTakenAt: '2023-07-02T10:00:00.000Z',
  lowest: 1400,
  highest: 2281,
  bounds: null,
  visits: [{ startDate: '2023-07-01', endDate: '2023-07-02', assetCount: 20, assetIds: ['v1', 'v2'] }],
  people: [{ id: 'ana', name: 'Ana', updatedAt: '2024-01-01', assetCount: 3 }],
  towns: [],
  landmarks: [],
  stops: [],
};
const trip = {
  id: 'trip-1',
  type: 'event_story',
  title: 'Rockies Road Trip',
  memoryAt: '2023-07-01',
  data: { dayCount: 4, places: ['Banff', 'Jasper'] },
  assets: [{ id: 't1' }, { id: 't2' }],
} as unknown as MemoryResponseDto;
const stops = ['Banff', 'Jasper'].map((city, index) => ({
  id: city,
  city,
  state: null,
  country: null,
  latitude: 51 + index,
  longitude: -116,
  startAt: `2023-07-0${index + 1}T10:00:00.000Z`,
  endAt: `2023-07-0${index + 1}T12:00:00.000Z`,
  assetIds: [`${city}-1`],
}));

beforeEach(() => {
  addMessages('dev', en);
  vi.clearAllMocks();
  state.url = new URL('http://localhost/places');
  state.map = true;
  state.memories = [];
  atlasView.set({ grouped: false, folded: [], sort: 'items', ascending: false, only: 'all' });
  vi.spyOn(look, 'isAdvanced', 'get').mockReturnValue(false);
  sdkMock.getAssetThumbnailPath.mockImplementation((id) => `/assets/${id}/thumbnail`);
  sdkMock.getMapTowns.mockResolvedValue([calgary, inglewood]);
  sdkMock.getVisitedLandmarks.mockResolvedValue([banff]);
  sdkMock.getMapAttractions.mockResolvedValue([
    { id: 'Q2', name: 'Calgary Zoo', kind: 'zoo', latitude: 51, longitude: -114, distance: 4200 } as never,
  ]);
  sdkMock.getMapHighlights.mockResolvedValue(highlights(MapMeasuredFrom.Home));
  sdkMock.getMapThenAndNow.mockResolvedValue([]);
  sdkMock.getUserPlaces.mockResolvedValue([home]);
  sdkMock.getMapPlace.mockResolvedValue(place);
  sdkMock.getMemoryStops.mockResolvedValue(stops as never);
  sdkMock.searchAssetStatistics.mockResolvedValue({ total: 3 } as never);
  sdkMock.deleteUserPlace.mockResolvedValue(undefined as never);
  namedPlaces.reset();
  // what an earlier test read stays on screen while it is read again
  atlas.towns = [];
  atlas.loaded = false;
  atlas.failed = false;
  atlas.changed = false;
  atlas.gone.clear();
});
afterEach(() => vi.restoreAllMocks());

const show = () => render(PlacesPage, { onOpenAsset: vi.fn() });
const region = (name: string) => screen.findByRole('region', { name });

describe('Places in Frameleaf 2.0 (FL-2489)', () => {
  it('shows parks, highlights measured from Home, towns, your places and what is close by', async () => {
    show();
    expect(within(await region('Parks and Attractions')).getByText('Banff National Park')).toBeInTheDocument();
    const facts = await region('Highlights');
    expect(within(facts).getByText('Farthest from Home')).toBeInTheDocument();
    expect(within(facts).getByText('7,550 km · Lima')).toBeInTheDocument();
    expect(within(facts).queryByText(en.frameleaf_places_farthest_guess)).not.toBeInTheDocument();
    const towns = await region('Towns and Communities');
    expect(within(towns).getByRole('link', { name: 'Inglewood' })).toBeInTheDocument();
    expect(within(await region('Your Places')).getByRole('link', { name: 'Home' })).toBeInTheDocument();
    expect(within(await region('Close By')).getByText(/4.2 km from your photos/)).toBeInTheDocument();
    expect(await screen.findByTestId('map-still')).toBeInTheDocument();
  });

  it('says so when it had to guess where home is', async () => {
    sdkMock.getMapHighlights.mockResolvedValue(highlights(MapMeasuredFrom.MostPhotos));
    show();
    expect(await screen.findByText('Farthest from Calgary')).toBeInTheDocument();
    expect(screen.getByText(en.frameleaf_places_farthest_guess)).toBeInTheDocument();
  });

  it('reads well in a library without locations', async () => {
    sdkMock.getMapTowns.mockResolvedValue([]);
    sdkMock.getVisitedLandmarks.mockResolvedValue([]);
    sdkMock.getMapAttractions.mockResolvedValue([]);
    sdkMock.getUserPlaces.mockResolvedValue([]);
    sdkMock.getMapHighlights.mockResolvedValue({ measuredFrom: null, highest: null, farthest: null, newest: null });
    show();
    expect(await screen.findByText(en.frameleaf_places_empty_title)).toBeInTheDocument();
    expect(screen.getByText(en.frameleaf_named_places_empty_body)).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Highlights' })).not.toBeInTheDocument();
    expect(screen.queryByTestId('map-still')).not.toBeInTheDocument();
  });

  it('offers a retry when the places could not be read, never "no places"', async () => {
    sdkMock.getMapTowns.mockRejectedValueOnce(new Error('offline'));
    show();
    expect(await screen.findByText(en.frameleaf_places_failed_title)).toBeInTheDocument();
    expect(screen.queryByText(en.frameleaf_places_empty_title)).not.toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: /try again/i }));
    expect(await region('Towns and Communities')).toBeInTheDocument();
  });

  it('takes everything off the page at once when the library locks', async () => {
    show();
    await region('Parks and Attractions');
    sdkMock.getMapTowns.mockReturnValue(new Promise(() => {}));
    sdkMock.getVisitedLandmarks.mockReturnValue(new Promise(() => {}));
    sdkMock.getMapHighlights.mockReturnValue(new Promise(() => {}));
    eventManager.emit('SessionLocked');
    await waitFor(() => expect(screen.queryByText('Banff National Park')).not.toBeInTheDocument());
    expect(screen.queryByText('Calgary')).not.toBeInTheDocument();
    expect(screen.queryByText('Farthest from Home')).not.toBeInTheDocument();
    expect(atlas.places).toEqual([]);
  });

  it('deletes a named place only when its Undo has gone, and keeps its id on Undo', async () => {
    show();
    const yours = await region('Your Places');
    await fireEvent.click(await within(yours).findByRole('button', { name: 'More for Home' }));
    vi.useFakeTimers();
    try {
      await fireEvent.click(screen.getByRole('menuitem', { name: 'Delete…' }));
      await vi.advanceTimersByTimeAsync(100);
      expect(namedPlaces.places).toEqual([]);
      expect(sdkMock.deleteUserPlace).not.toHaveBeenCalled();
      // a list read again meanwhile does not bring it back
      await namedPlaces.load(true);
      expect(namedPlaces.places).toEqual([]);
      state.undo?.();
      expect(namedPlaces.places).toEqual([home]);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(sdkMock.deleteUserPlace).not.toHaveBeenCalled();

      namedPlaces.removeWithUndo(home, 'Deleted', vi.fn());
      await vi.advanceTimersByTimeAsync(9000);
      expect(sdkMock.deleteUserPlace).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('puts a named place back when the server could not delete it', async () => {
    await namedPlaces.load();
    sdkMock.deleteUserPlace.mockRejectedValue(new Error('no'));
    const failed = vi.fn();
    vi.useFakeTimers();
    try {
      namedPlaces.removeWithUndo(home, 'Deleted', failed);
      await vi.advanceTimersByTimeAsync(9000);
      expect(failed).toHaveBeenCalled();
      expect(namedPlaces.places).toEqual([home]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows the empty tile when a replaced cover fails, and the picture when a later one loads', async () => {
    const { container } = show();
    const image = await waitFor(() => {
      const found = container.querySelector<HTMLImageElement>('img[loading="lazy"]');
      expect(found).not.toBeNull();
      return found!;
    });
    await fireEvent.load(image);
    expect(image).toHaveAttribute('data-shown');
    await fireEvent.error(image);
    expect(image).not.toHaveAttribute('data-shown');
    expect(image).not.toBeVisible();
    await fireEvent.load(image);
    expect(image).toHaveAttribute('data-shown');
    expect(image).toBeVisible();
  });

  it('opens a place on a page of its own', async () => {
    state.url = new URL('http://localhost/places?place=landmark:Q41858');
    show();
    expect(await screen.findByRole('heading', { level: 1, name: 'Banff National Park' })).toBeInTheDocument();
    expect(await screen.findByText('Ana')).toBeInTheDocument();
    expect(screen.getByText('1,400 m – 2,281 m')).toBeInTheDocument();
    // two of its twenty photos came with the answer; the rest are one step away
    expect(screen.getByRole('link', { name: 'Show 20 items' })).toHaveAttribute(
      'href',
      expect.stringContaining('/search'),
    );
    expect(sdkMock.getMapPlace).toHaveBeenCalledWith({ landmarkId: 'Q41858' });
  });

  it('shows the latest visits of a place with many, then all of them', async () => {
    const visits = Array.from({ length: 30 }, (_, index) => {
      const day = `2023-06-${String(30 - index).padStart(2, '0')}`;
      return { startDate: day, endDate: day, assetCount: 1, assetIds: [`v${index}`] };
    });
    sdkMock.getMapPlace.mockResolvedValue({ ...place, visits });
    state.url = new URL('http://localhost/places?place=landmark:Q41858');
    show();
    const all = await screen.findByRole('button', { name: 'Show all 30' });
    expect(screen.getAllByRole('heading', { level: 2, name: /2023/ })).toHaveLength(12);
    await fireEvent.click(all);
    expect(screen.getAllByRole('heading', { level: 2, name: /2023/ })).toHaveLength(30);
    expect(screen.queryByRole('button', { name: 'Show all 30' })).not.toBeInTheDocument();
  });

  it('shows a place with two stops of one name', async () => {
    const stop = { name: 'Tim Hortons', assetCount: 2, coverAssetId: 's1', relation: 'in' };
    sdkMock.getMapPlace.mockResolvedValue({ ...place, stops: [stop, { ...stop, coverAssetId: 's2' }] as never });
    state.url = new URL('http://localhost/places?place=landmark:Q41858');
    show();
    expect(await screen.findAllByText(/Tim Hortons/)).toHaveLength(2);
  });

  it('keeps its places when the same person’s account is read again', async () => {
    show();
    await region('Your Places');
    eventManager.emit('AuthUserLoaded', { id: 'me' } as never);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(atlas.towns).toHaveLength(2);
    expect(namedPlaces.places).toEqual([home]);
  });

  it('reads one of your places again once it is moved or resized', async () => {
    const saved = { ...home, updatedAt: '2024-01-01T00:00:00.000Z' };
    sdkMock.getUserPlaces.mockResolvedValue([saved]);
    state.url = new URL('http://localhost/places?place=yours:home');
    show();
    expect(await screen.findByText('Ana')).toBeInTheDocument();
    sdkMock.getMapPlace.mockResolvedValue({ ...place, people: [{ ...place.people[0], id: 'bo', name: 'Bo' }] });
    sdkMock.updateUserPlace.mockResolvedValue({ ...saved, radiusMeters: 900, updatedAt: '2024-01-02T00:00:00.000Z' });
    await namedPlaces.update('home', { radiusMeters: 900 });
    expect(await screen.findByText('Bo')).toBeInTheDocument();
    expect(screen.queryByText('Ana')).not.toBeInTheDocument();
  });

  it('takes a photo that was locked off the page at once, and reads the page again when the viewer closes', async () => {
    assetViewerManager.showAssetViewer(true);
    const { container } = show();
    await region('Highlights');
    const shows = (id: string) => [...container.querySelectorAll('img')].some(({ src }) => src.includes(`/${id}/`));
    expect(shows('banff-cover')).toBe(true);
    expect(shows('high')).toBe(true);
    const reads = sdkMock.getMapTowns.mock.calls.length;
    eventManager.emit('AssetsMarkNsfw', ['banff-cover', 'high']);
    await waitFor(() => expect(shows('banff-cover')).toBe(false));
    expect(shows('high')).toBe(false);
    expect(shows('calgary-cover')).toBe(true);
    expect(sdkMock.getMapTowns).toHaveBeenCalledTimes(reads);

    assetViewerManager.showAssetViewer(false);
    await waitFor(() => expect(sdkMock.getMapTowns).toHaveBeenCalledTimes(reads + 1));
    // opened and closed with nothing changed: nothing is read
    assetViewerManager.showAssetViewer(true);
    await tick();
    assetViewerManager.showAssetViewer(false);
    await tick();
    expect(sdkMock.getMapTowns).toHaveBeenCalledTimes(reads + 1);
  });

  it('reads an open place again when one of its photos was trashed, and nothing when none was', async () => {
    state.url = new URL('http://localhost/places?place=landmark:Q41858');
    const { container } = show();
    await screen.findByText('Ana');
    const shows = (id: string) => [...container.querySelectorAll('img')].some(({ src }) => src.includes(`/${id}/`));
    expect(shows('v1')).toBe(true);
    const reads = sdkMock.getMapPlace.mock.calls.length;
    eventManager.emit('AssetRemoteUpdate', { id: 'v2' } as never);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sdkMock.getMapPlace).toHaveBeenCalledTimes(reads);
    eventManager.emit('AssetsDelete', ['v1']);
    await waitFor(() => expect(shows('v1')).toBe(false));
    await waitFor(() => expect(sdkMock.getMapPlace).toHaveBeenCalledTimes(reads + 1));
    expect(shows('v2')).toBe(true);
  });

  it('says plainly that a place is too large for an album, with the limit', async () => {
    const warning = vi.spyOn(toastManager, 'warning').mockReturnValue(undefined as never);
    show();
    const towns = await region('Towns and Communities');
    sdkMock.searchAssetStatistics.mockResolvedValue({ total: SNAPSHOT_MAX_ITEMS + 1 } as never);
    await fireEvent.click(within(towns).getByRole('button', { name: 'More for Calgary' }));
    await fireEvent.click(screen.getByRole('menuitem', { name: 'Save as Album' }));
    await waitFor(() => expect(warning).toHaveBeenCalledWith(expect.stringContaining('more than 50,000 photos')));
    expect(sdkMock.searchAssets).not.toHaveBeenCalled();
  });

  it('asks what your places hold only for those on screen', async () => {
    const many = Array.from({ length: 100 }, (_, index) => ({ ...home, id: `p${index}`, name: `Place ${index}` }));
    sdkMock.getUserPlaces.mockResolvedValue(many);
    show();
    await region('Your Places');
    await waitFor(() => expect(sdkMock.getMapPlace).toHaveBeenCalledTimes(48));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sdkMock.getMapPlace).toHaveBeenCalledTimes(48);
  });

  it('starts every region with a few places when they are grouped', async () => {
    atlasView.update((view) => ({ ...view, grouped: true }));
    sdkMock.getMapTowns.mockResolvedValue(
      Array.from({ length: 40 }, (_, index) => ({ ...calgary, city: `Town ${index}`, assetCount: 100 - index })),
    );
    show();
    expect(await screen.findByRole('button', { name: 'Show all 41' })).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: /^Town / })).toHaveLength(12);
  });

  it('leaves the map beside the list where it is when only a count changes', async () => {
    vi.spyOn(look, 'isAdvanced', 'get').mockReturnValue(true);
    state.url = new URL('http://localhost/places?place=yours:home');
    show();
    await screen.findByTestId('map-side');
    await waitFor(() => expect(atlasMapStub.show).toHaveBeenCalledTimes(1));
    sdkMock.getMapPlace.mockResolvedValue({ ...place, assetCount: 77 });
    const stop = atlas.readYours();
    await waitFor(() => expect(atlas.find('yours:home')?.count).toBe(77));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(atlasMapStub.show).toHaveBeenCalledTimes(1);
    stop();
  });

  it('lists every place beside the map in Advanced, narrowed and sorted', async () => {
    vi.spyOn(look, 'isAdvanced', 'get').mockReturnValue(true);
    show();
    const table = await screen.findByRole('table');
    const names = () =>
      within(table)
        .getAllByRole('rowheader')
        .map((cell) => cell.querySelector('strong')?.textContent);
    await waitFor(() =>
      expect(names()).toEqual(['Your Places', 'Home', 'Calgary', 'Banff National Park', 'Inglewood']),
    );
    expect(screen.getByText(/3 without a location/)).toBeInTheDocument();
    await fireEvent.click(within(table).getByRole('button', { name: 'Name' }));
    expect(names().slice(2)).toEqual(['Banff National Park', 'Calgary', 'Inglewood']);
    atlasView.update((view) => ({ ...view, only: 'communities' }));
    await waitFor(() => expect(names()).toEqual(['Inglewood']));
    expect(await screen.findByTestId('map-side')).toBeInTheDocument();
  });

  it('is still a list of places when the map is turned off', async () => {
    state.map = false;
    state.memories = [trip];
    show();
    await region('Towns and Communities');
    expect(screen.queryByRole('link', { name: 'Map' })).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Close By' })).not.toBeInTheDocument();
    expect(screen.queryByText('Rockies Road Trip')).not.toBeInTheDocument();
  });
});

describe('the map in Frameleaf 2.0 (FL-2489)', () => {
  const showMap = () => render(AtlasMap, { title: 'Map', onOpenAsset: vi.fn() });

  it('plays a trip stop by stop, and rests when the map is moved', async () => {
    state.url = new URL('http://localhost/map?trip=trip-1');
    state.memories = [trip];
    vi.useFakeTimers();
    try {
      showMap();
      await vi.advanceTimersByTimeAsync(10);
      expect(screen.getByText('Banff')).toBeInTheDocument();
      await vi.advanceTimersByTimeAsync(2700);
      expect(screen.getByText('Jasper')).toBeInTheDocument();
      expect(atlasMapStub.show).toHaveBeenLastCalledWith({ latitude: 52, longitude: -116, zoom: 9 });

      await fireEvent.click(screen.getByRole('button', { name: 'Previous' }));
      await fireEvent.click(screen.getByRole('button', { name: 'Play' }));
      atlasMapStub.look2?.onMoved?.();
      await vi.advanceTimersByTimeAsync(9000);
      expect(screen.getByText('Banff')).toBeInTheDocument();

      eventManager.emit('SessionLocked');
      await vi.advanceTimersByTimeAsync(10);
      expect(screen.queryByText('Banff')).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('goes to the place in the address and says what it is', async () => {
    state.url = new URL('http://localhost/map?place=landmark:Q41858');
    showMap();
    const card = await screen.findByRole('group', { name: 'Banff National Park' });
    expect(within(card).getByText('National park · 5 items')).toBeInTheDocument();
    expect(atlasMapStub.show).toHaveBeenCalledWith(expect.objectContaining({ latitude: 51.5, longitude: -116 }));
  });

  const tower = { id: 'Q9', name: 'Calgary Tower', kind: 'tower', latitude: 51.04, longitude: -114.06, distance: 90 };

  it('opens an attraction close by that only the address names', async () => {
    sdkMock.getMapPlace.mockResolvedValue({ ...place, name: 'Calgary Tower' });
    sdkMock.getMapAttractions.mockImplementation(({ name }) => Promise.resolve((name ? [tower] : []) as never));
    state.url = new URL('http://localhost/map?place=near:Q9');
    showMap();
    expect(await screen.findByRole('group', { name: 'Calgary Tower' })).toBeInTheDocument();
    expect(atlasMapStub.show).toHaveBeenCalledWith(expect.objectContaining({ latitude: 51.04, longitude: -114.06 }));
  });

  it('knows the attractions a place’s own page found', async () => {
    sdkMock.getMapAttractions.mockImplementation(({ name, landmarkId }) =>
      Promise.resolve((landmarkId && !name ? [tower] : []) as never),
    );
    state.url = new URL('http://localhost/places?place=landmark:Q41858');
    const { unmount } = show();
    await screen.findByText('Calgary Tower');
    unmount();
    const reads = sdkMock.getMapPlace.mock.calls.length;
    state.url = new URL('http://localhost/map?place=near:Q9');
    showMap();
    expect(await screen.findByRole('group', { name: 'Calgary Tower' })).toBeInTheDocument();
    expect(sdkMock.getMapPlace).toHaveBeenCalledTimes(reads);
  });

  it('counts an attraction inside a resort as visited', async () => {
    const ride = { ...banff, id: 'Q3', name: 'Haunted Mansion', resortId: 'Q41858' };
    sdkMock.getVisitedLandmarks.mockResolvedValue([banff, ride] as never);
    await atlas.load(false);
    expect([...atlas.visitedIds]).toEqual(['Q41858', 'Q3']);
  });

  it('says so when no photo of a trip has a location', async () => {
    const info = vi.spyOn(toastManager, 'info').mockReturnValue(undefined as never);
    sdkMock.getMemoryStops.mockResolvedValue([]);
    state.url = new URL('http://localhost/map?trip=trip-1');
    state.memories = [trip];
    showMap();
    await waitFor(() => expect(info).toHaveBeenCalledWith(expect.stringContaining('have a location')));
  });

  it('gives up a trip still on its way when a place is chosen, and says nothing of it', async () => {
    const failed = vi.spyOn(toastManager, 'danger').mockReturnValue(undefined as never);
    for (const end of ['arrives', 'fails'] as const) {
      let finish!: () => void;
      sdkMock.getMemoryStops.mockImplementation(
        () =>
          new Promise((resolve, reject) => {
            finish = () => (end === 'arrives' ? resolve(stops as never) : reject(new Error('late')));
          }),
      );
      state.url = new URL('http://localhost/map');
      const { component, unmount } = showMap();
      void component.playTrip({ id: 'trip-1', title: 'Rockies Road Trip' });
      const signal = sdkMock.getMemoryStops.mock.lastCall![1]!.signal!;
      component.showPlace({ id: 'landmark:Q41858', latitude: 51.5, longitude: -116, zoom: 9 });
      expect(signal.aborted).toBe(true);
      finish();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(screen.queryByRole('button', { name: 'Previous' })).not.toBeInTheDocument();
      unmount();
    }
    expect(failed).not.toHaveBeenCalled();
  });

  it('says nothing of a trip once its map is gone', async () => {
    const failed = vi.spyOn(toastManager, 'danger').mockReturnValue(undefined as never);
    let fail!: (error: Error) => void;
    sdkMock.getMemoryStops.mockImplementation(() => new Promise((_, reject) => (fail = reject)));
    state.url = new URL('http://localhost/map');
    const { component, unmount } = showMap();
    void component.playTrip({ id: 'trip-1', title: 'Rockies Road Trip' });
    unmount();
    fail(new Error('offline'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(failed).not.toHaveBeenCalled();
  });

  it('plays the stops the page asked for already, but asks again when those were given up or are another trip’s', async () => {
    state.url = new URL('http://localhost/map?trip=trip-1');
    const early = (id = 'trip-1') => ({
      id,
      stops: Promise.resolve(stops as never),
      request: new AbortController(),
    });
    const asked = sdkMock.getMemoryStops.mock.calls.length;
    const first = render(AtlasMap, { title: 'Map', early: early() });
    expect(await screen.findByText('Banff')).toBeInTheDocument();
    expect(sdkMock.getMemoryStops).toHaveBeenCalledTimes(asked);
    first.unmount();

    const gone = early();
    gone.request.abort();
    const second = render(AtlasMap, { title: 'Map', early: gone });
    expect(await screen.findByText('Banff')).toBeInTheDocument();
    expect(sdkMock.getMemoryStops).toHaveBeenCalledTimes(asked + 1);
    second.unmount();

    // Back or Forward went on to another trip while the map's code was on its way.
    const before = early('trip-before');
    const third = render(AtlasMap, { title: 'Map', early: before });
    expect(before.request.signal.aborted).toBe(true);
    expect(await screen.findByText('Banff')).toBeInTheDocument();
    expect(sdkMock.getMemoryStops).toHaveBeenCalledTimes(asked + 2);
    expect(sdkMock.getMemoryStops.mock.lastCall![0]).toEqual({ id: 'trip-1' });
    third.unmount();

    state.url = new URL('http://localhost/map?place=nowhere');
    const unused = early();
    render(AtlasMap, { title: 'Map', early: unused });
    expect(unused.request.signal.aborted).toBe(true);
  });

  it('is only the album on an album’s map', async () => {
    render(AtlasMap, { title: 'Lake', album: { id: 'a', albumName: 'Lake' } as never, onOpenAsset: vi.fn() });
    expect(await screen.findByText('Only “Lake”')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Show whole library' })).toHaveAttribute('href', '/map');
  });
});
