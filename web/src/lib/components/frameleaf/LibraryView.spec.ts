import { AssetOrder, AssetTypeEnum, AssetVisibility, LookDesign, LookView } from '@frameleaf/sdk';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { createRawSnippet, tick } from 'svelte';
import { SvelteURL } from 'svelte/reactivity';
import { getResizeObserverMock } from '$lib/__mocks__/resize-observer.mock';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { discoveryUrl, emptyDiscoveryQuery } from '$lib/components/discovery/query';
import { showLibraryLayout } from '$lib/components/frameleaf/LibraryLayoutSwitch.svelte';
import { writeLibraryView } from '$lib/frameleaf/library-session';
import { LibrarySessionStore, librarySession } from '$lib/frameleaf/library-session.svelte';
import { libraryView } from '$lib/frameleaf/library-view.svelte';
import { everydayGrouping } from '$lib/frameleaf/look2-grouping.svelte';
import { look } from '$lib/frameleaf/look.svelte';
import { applyFilterQuery } from '$lib/frameleaf/search-shortcuts';
import { sessionAccess } from '$lib/frameleaf/session-access.svelte';
import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { TimelineManager } from '$lib/managers/timeline-manager/timeline-manager.svelte';
import type { TimelineAsset } from '$lib/managers/timeline-manager/types';
import { savedSearchesStore } from '$lib/stores/saved-searches.svelte';
import { uploadAssetsStore } from '$lib/stores/upload';
import { fromISODateTimeUTCToObject } from '$lib/utils/timeline-util';
import { renderWithTooltips } from '$tests/helpers';
import LibraryHeadFixture from '@test-data/components/LibraryHeadFixture.svelte';
import { assetFactory, timelineAssetFactory, toResponseDto } from '@test-data/factories/asset-factory';
import { preferencesFactory } from '@test-data/factories/preferences-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';
import LibraryView from './LibraryView.svelte';

vi.mock('$lib/managers/feature-flags-manager.svelte', () => ({
  featureFlagsManager: { init: vi.fn(), value: { smartSearch: true, trash: true, map: true, prints: true } },
}));
vi.mock('$lib/utils/router-started', () => ({ hasRouterStarted: () => true }));

const app = vi.hoisted(() => ({
  page: {
    url: new URL('http://localhost/photos'),
    route: { id: '/(user)/photos/[[assetId=id]]' },
    params: {},
    data: {},
    state: {},
  },
}));
vi.mock('$app/state', () => ({ page: app.page }));

const navigation = vi.hoisted(() => ({
  goto: vi.fn(),
  replaceState: vi.fn<(url: string | URL, state: App.PageState) => Promise<void>>(async () => {}),
}));
vi.mock('$app/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('$app/navigation')>()),
  goto: navigation.goto,
  replaceState: navigation.replaceState,
}));

const mediaQueries = vi.hoisted(() => ({
  pointerCoarse: false,
  maxMd: false,
  isFullSidebar: true,
  reducedMotion: false,
  wideInspector: true,
}));
vi.mock('$lib/stores/media-query-manager.svelte', () => ({ mediaQueryManager: mediaQueries }));

/** FL-1412: an empty view has no toolbar, so a test about the toolbar needs a view with photos in it. */
const SOME_PHOTOS = [{ timeBucket: '2024-03-01', count: 2 }];
const infoPanel = createRawSnippet(() => ({ render: () => '<p data-testid="work-panel">details</p>' }));

beforeAll(() => {
  vi.stubGlobal('ResizeObserver', getResizeObserverMock());
});

beforeEach(() => {
  app.page.url = new SvelteURL('http://localhost/photos');
  // Keep `location.href` (read by the FL-40 fix) in step with the reset `page.url` mock so a test
  // earlier in the file that advanced `location` via a real `history.replaceState` call can't leak
  // a stale address into a later, unrelated test.
  history.replaceState(null, '', '/photos');
  navigation.replaceState.mockReset();
  sdkMock.getTimeBuckets.mockResolvedValue([]);
});

afterEach(() => {
  librarySession.setLayout('browse');
  localStorage.removeItem('frameleaf.albumViewSort.owner');
  authManager.reset();
});

const setup = async (publicView: boolean) => {
  render(LibraryView, {
    options: { albumId: 'album-1' },
    destination: { kind: 'album', id: 'album-1' },
    syncUrl: false,
    noSelectionBar: true,
    infoPanel,
    publicView,
  });
  await waitFor(() => expect(screen.getByTestId('frameleaf-library')).toBeInTheDocument());
  // the device last used Work in the library, which on a private page opens the information panel
  librarySession.setLayout('work');
  await tick();
};

describe('LibraryView', () => {
  it('follows same-route Back and Forward views without restoring its own URL writes (FL-40)', async () => {
    authManager.setUser(userAdminFactory.build({ id: 'owner' }));
    authManager.setPreferences(preferencesFactory.build());
    const session = new LibrarySessionStore({ storage: null, transientStorage: null });
    const first = writeLibraryView(new URL('http://localhost/photos'), session.state);
    const second = writeLibraryView(first, { ...session.state, sort: 'filename' });
    app.page.url = new SvelteURL(first.href);
    navigation.replaceState.mockImplementation(async (target: string | URL) => {
      const url = new URL(target);
      app.page.url.searchParams.set('fl', url.searchParams.get('fl') ?? '');
      // A real `replaceState` updates `location.href` synchronously (only the reactive `page.url`
      // store lags behind); keep this mock's `location` in step so the FL-40 fix's comparison
      // against `location.href` behaves as it would in the browser.
      history.replaceState(null, '', `${url.pathname}${url.search}`);
    });
    const restore = vi.spyOn(session, 'restore');

    try {
      const props = { options: {}, destination: { kind: 'library' as const }, session, noSelectionBar: true };
      const view = render(LibraryView, props);
      await screen.findByTestId('frameleaf-library');
      session.select('private-asset');

      app.page.url.searchParams.set('fl', second.searchParams.get('fl')!);
      await waitFor(() => expect(session.state.sort).toBe('filename'));
      expect(session.selection).toEqual([]);

      app.page.url.searchParams.set('fl', first.searchParams.get('fl')!);
      await waitFor(() => expect(session.state.sort).toBe('captured-desc'));
      app.page.url.searchParams.set('fl', second.searchParams.get('fl')!);
      await waitFor(() => expect(session.state.sort).toBe('filename'));

      const restoresBeforeEdit = restore.mock.calls.length;
      navigation.replaceState.mockClear();
      session.patchView({ sort: 'rating' });
      await waitFor(() => expect(navigation.replaceState).toHaveBeenCalled());
      await tick();
      expect(session.state.sort).toBe('rating');
      expect(navigation.replaceState).toHaveBeenCalledTimes(1);
      expect(restore).toHaveBeenCalledTimes(restoresBeforeEdit);

      session.select('private-asset');
      authManager.setUser(userAdminFactory.build({ id: 'second-owner' }));
      await waitFor(() => expect(session.selection).toEqual([]));
      expect(restore.mock.lastCall?.[1]).toBe('second-owner');

      session.select('private-asset');
      await view.rerender({ ...props, options: { isFavorite: true } });
      await waitFor(() => expect(session.selection).toEqual([]));

      session.select('private-asset');
      await view.rerender({ ...props, options: { isFavorite: true }, publicView: true });
      await waitFor(() => expect(session.selection).toEqual([]));
      expect(restore.mock.lastCall?.[1]).toBeUndefined();
    } finally {
      restore.mockRestore();
      authManager.reset();
    }
  });

  it('opens a page that is not an album on the library scope when the device last showed an album', async () => {
    authManager.setUser(userAdminFactory.build({ id: 'owner' }));
    authManager.setPreferences(preferencesFactory.build());
    const stored = new Map<string, string>();
    const storage = { getItem: (key: string) => stored.get(key) ?? null, setItem: stored.set.bind(stored) };
    // the album page left its scope in this device's last view
    const albumSession = new LibrarySessionStore({ storage, transientStorage: null });
    albumSession.restore(undefined, 'owner', 'album');
    albumSession.setScope({ kind: 'album', id: 'album-1' });
    albumSession.persist('owner');

    const session = new LibrarySessionStore({ storage, transientStorage: null });
    render(LibraryView, { options: {}, destination: { kind: 'library' }, session, noSelectionBar: true });
    await screen.findByTestId('frameleaf-library');

    // otherwise "everything matching" on Photos would resolve to that album's items only
    await waitFor(() => expect(session.state.scope).toEqual({ kind: 'library' }));
  });

  it('does not loop or drop a session write when replaceState leaves page.url stale (FL-40 regression)', async () => {
    // Real SvelteKit `replaceState` updates the address bar without synchronously updating the
    // reactive `page.url` store. The default `navigation.replaceState` mock (a plain vi.fn() no-op,
    // reset in beforeEach) reproduces that gap: unlike the mock above, it never mutates `app.page.url`.
    authManager.setUser(userAdminFactory.build({ id: 'owner' }));
    authManager.setPreferences(preferencesFactory.build());
    const session = new LibrarySessionStore({ storage: null, transientStorage: null });
    const initial = writeLibraryView(new URL('http://localhost/photos'), session.state);
    app.page.url = new SvelteURL(initial.href);
    history.replaceState(null, '', `${initial.pathname}${initial.search}`);
    const props = { options: {}, destination: { kind: 'library' as const }, session, noSelectionBar: true };
    render(LibraryView, props);
    await screen.findByTestId('frameleaf-library');
    await tick();
    await tick();

    navigation.replaceState.mockClear();
    session.patchView({ sort: 'rating' });
    await tick();
    await tick();
    await tick();
    await waitFor(() => expect(navigation.replaceState).toHaveBeenCalled());
    await tick();
    await tick();

    // Before the FL-40 fix, the restore and persist effects fought over `restoredView`/`page.url`
    // (which never advances here) and kept calling replaceState / session.restore without bound,
    // eventually tripping Svelte's effect_update_depth_exceeded and reverting the write. A single
    // write and a stable, unreverted view is the correct behavior.
    expect(navigation.replaceState.mock.calls.length).toBeLessThanOrEqual(1);
    expect(session.state.sort).toBe('rating');
  });

  it('applies supported album filters in place and preserves the resulting session across layouts (FL-40)', async () => {
    sdkMock.getTimeBuckets.mockResolvedValue(SOME_PHOTOS);
    authManager.setUser(userAdminFactory.build({ id: 'owner' }));
    authManager.setPreferences(preferencesFactory.build());
    await setup(false);
    const sort = screen.getByRole('combobox', { name: 'frameleaf_library_sort' });
    await fireEvent.change(sort, { target: { value: 'captured-asc' } });
    const query = {
      ...emptyDiscoveryQuery(),
      filter: { albumIds: { any: ['album-1'] }, isFavorite: { eq: true }, type: { eq: AssetTypeEnum.Image } },
    };
    expect(applyFilterQuery(query)).toBe(true);
    await waitFor(() =>
      expect(sdkMock.getTimeBuckets).toHaveBeenLastCalledWith(
        expect.objectContaining({
          albumId: 'album-1',
          isFavorite: true,
          assetType: AssetTypeEnum.Image,
          order: AssetOrder.Asc,
        }),
      ),
    );
    librarySession.select('selected');
    librarySession.open('viewed', 12);
    librarySession.setLayout('browse');
    librarySession.setLayout('work');
    expect(librarySession.query).toEqual(query);
    expect(librarySession.selection).toEqual(['selected']);
    expect(librarySession.openAssetId).toBe('viewed');
    expect(librarySession.playbackPosition).toBe(12);
    expect(sort).toHaveValue('captured-asc');

    // Scope changes and queries the album cannot execute must still reach the search route.
    for (const unsupported of [
      emptyDiscoveryQuery(),
      { ...query, text: 'beach' },
      { ...query, queryAssetId: 'similar' },
      { ...query, spaceId: 'space' },
      { ...query, filter: { ...query.filter, albumIds: { any: ['other-album'] } } },
    ]) {
      expect(applyFilterQuery(unsupported)).toBe(false);
      expect(librarySession.query).toEqual(query);
    }
    // FL-425: a place, like every other filter condition, narrows the album in place.
    const banff = { ...query, filter: { ...query.filter, city: { eq: 'Banff' } } };
    expect(applyFilterQuery(banff)).toBe(true);
    expect(librarySession.query).toEqual(banff);
    await waitFor(() =>
      expect(sdkMock.getTimeBuckets).toHaveBeenLastCalledWith(
        expect.objectContaining({ albumId: 'album-1', filter: JSON.stringify({ city: { eq: 'Banff' } }) }),
      ),
    );
    librarySession.clearSelection();
    librarySession.close();
    librarySession.setQuery(emptyDiscoveryQuery());
  });

  it('keeps the results toolbar and the Work panel on a private library page', async () => {
    await setup(false);
    expect(screen.getByTestId('frameleaf-results-toolbar')).toBeInTheDocument();
    expect(screen.getByTestId('frameleaf-library')).toHaveAttribute('data-layout', 'work');
    expect(screen.getByTestId('work-panel')).toBeInTheDocument();
  });

  it('draws a public share with the default view, whatever the signed-in visitor chose (FL-1398)', async () => {
    libraryView.set({ badges: false, crop: false, groupBy: 'month', browseTime: true });
    try {
      await setup(true);
      const root = screen.getByTestId('frameleaf-library');
      expect(root).not.toHaveAttribute('data-view-hide');
      expect(root).not.toHaveAttribute('data-view-fit');
    } finally {
      libraryView.reset();
    }
  });

  it('has no file-name button of its own in Work: the View menu holds it, per layout (FL-1398)', async () => {
    sdkMock.getTimeBuckets.mockResolvedValue(SOME_PHOTOS);
    sdkMock.getPartners.mockResolvedValue([]);
    await setup(false);
    expect(screen.queryByRole('button', { name: 'frameleaf_library_show_file_names' })).not.toBeInTheDocument();

    await fireEvent.click(screen.getByRole('button', { name: /frameleaf_library_view$/ }));
    const names = screen.getByRole('switch', { name: 'frameleaf_library_view_file_name' });
    expect(names).not.toBeChecked();
    expect(screen.getByRole('switch', { name: 'frameleaf_library_view_time' })).toBeChecked();
    await fireEvent.click(names);
    expect(libraryView.value).toMatchObject({ workNames: true, browseNames: false, timelineNames: false });

    // Work always keeps rating, heart and badges on its photos, whatever was switched off elsewhere
    expect(screen.queryByRole('switch', { name: 'frameleaf_library_view_badges' })).not.toBeInTheDocument();
    libraryView.set({ badges: false, favorites: false });
    await tick();
    expect(screen.getByTestId('frameleaf-library')).not.toHaveAttribute('data-view-hide');

    // Browse keeps its own: bare
    librarySession.setLayout('browse');
    await tick();
    expect(screen.getByTestId('frameleaf-library')).toHaveAttribute('data-view-hide', 'favorites badges');
    expect(screen.getByRole('switch', { name: 'frameleaf_library_view_badges' })).not.toBeChecked();
    expect(screen.getByRole('switch', { name: 'frameleaf_library_view_file_name' })).not.toBeChecked();
    expect(screen.getByRole('switch', { name: 'frameleaf_library_view_time' })).not.toBeChecked();

    libraryView.reset();
  });

  it('leaves out the quick filters row once it is switched off in Your preferences', async () => {
    await setup(false);
    expect(screen.getByTestId('frameleaf-quick-filters')).toBeInTheDocument();
    libraryView.set({ quickFilters: false });
    try {
      await tick();
      expect(screen.queryByTestId('frameleaf-quick-filters')).not.toBeInTheDocument();
      expect(screen.getByTestId('frameleaf-results-toolbar')).toBeInTheDocument();
    } finally {
      libraryView.set({ quickFilters: true });
    }
  });

  it('opens a pinned similar-photo search as a search, even when the session holds the same photo', async () => {
    sdkMock.getTimeBuckets.mockResolvedValue(SOME_PHOTOS);
    const queryAssetId = '11111111-1111-4111-8111-111111111111';
    const saved = { ...emptyDiscoveryQuery(), queryAssetId, filter: { rating: { gte: 4 } } };
    vi.spyOn(savedSearchesStore, 'load').mockResolvedValue();
    savedSearchesStore.list = [{ name: 'Like this', query: saved, pinned: true }];
    await setup(false);
    librarySession.setQuery({ ...emptyDiscoveryQuery(), queryAssetId });
    navigation.goto.mockClear();
    try {
      await tick();
      await fireEvent.click(screen.getByRole('button', { name: 'Like this' }));
      expect(navigation.goto).toHaveBeenCalledWith(discoveryUrl(saved));
      expect(librarySession.query.filter).toEqual({});

      // an ordinary button still filters in place
      navigation.goto.mockClear();
      await fireEvent.click(screen.getByRole('button', { name: 'frameleaf_quick_filters_favorites' }));
      expect(navigation.goto).not.toHaveBeenCalled();
      expect(librarySession.query.filter).toEqual({ isFavorite: { eq: true } });
    } finally {
      savedSearchesStore.list = [];
      librarySession.setQuery(emptyDiscoveryQuery());
    }
  });

  it('hides the timeline and its year scrubber while Compare is open (LIB-09)', async () => {
    sdkMock.getTimeBuckets.mockResolvedValue(SOME_PHOTOS);
    await setup(false);
    librarySession.patchView({ view: 'compare' });
    await tick();
    try {
      const compare = screen.getByTestId('frameleaf-library-compare');
      expect(compare.closest('[inert]')).toBeNull();
      // the scrubber and the sticky toolbar live in the timeline; nothing in it may draw over Compare
      expect(screen.getByTestId('frameleaf-results-toolbar').closest('[inert]')).toHaveClass('fl-behind-compare');
    } finally {
      librarySession.patchView({ view: 'grid' });
    }
  });

  it('says why Compare and Quick edit are off while everything matching is selected (LIB-09)', async () => {
    render(LibraryView, {
      options: { albumId: 'album-1' },
      destination: { kind: 'album', id: 'album-1' },
      syncUrl: false,
      viewer: createRawSnippet(() => ({ render: () => '<div></div>' })),
    });
    await waitFor(() => expect(screen.getByTestId('frameleaf-library')).toBeInTheDocument());
    librarySession.dispatch({ type: 'selection', ids: ['a', 'b'], allMatching: true });
    await tick();
    try {
      // this spec renders translation keys
      const reason = 'frameleaf_selection_needs_picked_items';
      for (const name of ['frameleaf_compare_title', 'frameleaf_selection_quick_edit']) {
        const action = screen.getByRole('button', { name });
        expect(action).toHaveAttribute('aria-disabled', 'true');
        expect(action).toHaveAttribute('title', reason);
      }
    } finally {
      librarySession.dispatch({ type: 'selection', ids: [] });
    }
  });

  describe('Select all on a page of its own (FL-1804)', () => {
    const MONTHS = [
      { timeBucket: '2024-03-01', count: 60_000 },
      { timeBucket: '2024-02-01', count: 40_000 },
    ];
    const selectAllButton = () => screen.findByRole('button', { name: 'frameleaf_selection_select_all_matching' });

    afterEach(() => librarySession.dispatch({ type: 'selection', ids: [] }));

    it('selects a tag page by its scope, without fetching a single month', async () => {
      sdkMock.getTimeBuckets.mockResolvedValue(MONTHS);
      render(LibraryView, {
        options: { visibility: AssetVisibility.Timeline, tagId: 'tag-1' },
        destination: { kind: 'tag', id: 'tag-1' },
        selectAll: 'loaded',
        syncUrl: false,
      });
      await waitFor(() => expect(screen.getByTestId('frameleaf-library')).toBeInTheDocument());
      librarySession.dispatch({ type: 'selection', ids: ['a'] });
      const monthRequests = sdkMock.getTimeBucket.mock.calls.length;

      await fireEvent.click(await selectAllButton());

      expect(librarySession.session.selectionSnapshot?.scope).toEqual({ kind: 'tag', id: 'tag-1' });
      // The page's own state keeps the library scope; only the frozen selection names the tag.
      expect(librarySession.state.scope).toEqual({ kind: 'library' });
      expect(sdkMock.getTimeBucket.mock.calls).toHaveLength(monthRequests);
      expect(sdkMock.searchAssetStatistics).not.toHaveBeenCalled();
    });

    it('selects what is shown on an album whose grid leaves items out, though its request is an ordinary one', async () => {
      sdkMock.getTimeBuckets.mockResolvedValue(MONTHS);
      sdkMock.getTimeBucket.mockRejectedValue(new Error('no months in this test'));
      render(LibraryView, {
        options: { albumId: 'folder-album', order: AssetOrder.Desc },
        destination: { kind: 'album', id: 'folder-album' },
        selectAll: 'shown',
        syncUrl: false,
      });
      await waitFor(() => expect(screen.getByTestId('frameleaf-library')).toBeInTheDocument());
      librarySession.dispatch({ type: 'selection', ids: ['a'] });
      const monthRequests = sdkMock.getTimeBucket.mock.calls.length;

      await fireEvent.click(await selectAllButton());

      await waitFor(() => expect(sdkMock.getTimeBucket.mock.calls.length).toBeGreaterThan(monthRequests));
      expect(librarySession.session.selectionSnapshot).toBeUndefined();
    });

    it('keeps selecting what is loaded where the server cannot return exactly what the page shows', async () => {
      sdkMock.getTimeBuckets.mockResolvedValue(MONTHS);
      sdkMock.getTimeBucket.mockRejectedValue(new Error('no months in this test'));
      render(LibraryView, {
        options: { isFavorite: true, withStacked: true },
        destination: { kind: 'favorites' },
        selectAll: 'loaded',
        syncUrl: false,
      });
      await waitFor(() => expect(screen.getByTestId('frameleaf-library')).toBeInTheDocument());
      librarySession.dispatch({ type: 'selection', ids: ['a'] });
      const monthRequests = sdkMock.getTimeBucket.mock.calls.length;

      await fireEvent.click(await selectAllButton());

      await waitFor(() => expect(sdkMock.getTimeBucket.mock.calls.length).toBeGreaterThan(monthRequests));
      expect(librarySession.session.selectionSnapshot).toBeUndefined();
    });
  });

  it('draws no layout switch, Filter menu or Work panel on a public shared-link page', async () => {
    await setup(true);
    expect(screen.queryByTestId('frameleaf-results-toolbar')).not.toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'frameleaf_library_layout' })).not.toBeInTheDocument();
    expect(screen.queryByTestId('work-panel')).not.toBeInTheDocument();
    expect(screen.getByTestId('frameleaf-library')).toHaveAttribute('data-layout', 'browse');
  });
  describe('Work’s information panel (FL-33)', () => {
    const setupWork = async () => {
      render(LibraryView, {
        options: { albumId: 'album-1' },
        destination: { kind: 'album', id: 'album-1' },
        syncUrl: false,
        noSelectionBar: true,
      });
      await waitFor(() => expect(screen.getByTestId('frameleaf-library')).toBeInTheDocument());
      librarySession.setLayout('work');
      await tick();
    };

    it('steps aside while Activity or the filter panel is open beside the results', async () => {
      sdkMock.getTimeBuckets.mockResolvedValue(SOME_PHOTOS);
      const props = {
        options: { albumId: 'album-1' },
        destination: { kind: 'album' as const, id: 'album-1' },
        syncUrl: false,
        noSelectionBar: true,
      };
      render(LibraryView, { ...props, sidePanelOpen: true });
      await waitFor(() => expect(screen.getByTestId('frameleaf-library')).toBeInTheDocument());
      librarySession.setLayout('work');
      await tick();
      expect(screen.queryByTestId('frameleaf-work-inspector')).not.toBeInTheDocument();
      // the toggle still says the panel is on: it comes back when the side panel closes
      await fireEvent.click(screen.getByRole('button', { name: 'frameleaf_library_view' }));
      expect(screen.getByRole('switch', { name: 'frameleaf_work_inspector_hide' })).toBeChecked();
    });

    it('describes the selection itself when the page supplies no panel of its own', async () => {
      await setupWork();
      expect(screen.getByTestId('frameleaf-work-inspector')).toBeInTheDocument();
      expect(screen.getByText('frameleaf_work_inspector_empty')).toBeInTheDocument();
    });

    it('closes, opens again from the toolbar and from the I key, and reopens on a switch to Work', async () => {
      sdkMock.getTimeBuckets.mockResolvedValue(SOME_PHOTOS);
      await setupWork();

      await fireEvent.click(screen.getByRole('button', { name: 'frameleaf_work_inspector_close' }));
      expect(screen.queryByTestId('frameleaf-work-inspector')).not.toBeInTheDocument();

      // FL-707 item 10: the Information panel switch is in the View menu.
      await fireEvent.click(screen.getByRole('button', { name: 'frameleaf_library_view' }));
      await fireEvent.click(screen.getByRole('switch', { name: 'frameleaf_work_inspector_show' }));
      expect(screen.getByTestId('frameleaf-work-inspector')).toBeInTheDocument();

      await fireEvent.keyDown(document, { key: 'i' });
      expect(screen.queryByTestId('frameleaf-work-inspector')).not.toBeInTheDocument();

      librarySession.setLayout('browse');
      await tick();
      librarySession.setLayout('work');
      await tick();
      expect(screen.getByTestId('frameleaf-work-inspector')).toBeInTheDocument();
    });

    it('shows a clicked item in the panel and opens it when it is clicked again (owner, November 1)', async () => {
      const subscribe = vi.spyOn(TimelineManager.prototype, 'onRemoved');
      const at = fromISODateTimeUTCToObject('2024-03-10T12:00:00.000Z');
      const [first, second] = timelineAssetFactory
        .buildList(2)
        .map((asset) => ({ ...asset, fileCreatedAt: at, localDateTime: at }));
      sdkMock.getTimeBuckets.mockResolvedValue([{ timeBucket: '2024-03-01', count: 2 }]);
      sdkMock.getTimeBucket.mockResolvedValue(toResponseDto(first, second));
      const onOpen = vi.fn();
      render(LibraryView, {
        options: {},
        destination: { kind: 'library' },
        syncUrl: false,
        noSelectionBar: true,
        infoPanel,
        onOpen,
      });
      await waitFor(() => expect(screen.getByTestId('frameleaf-library')).toBeInTheDocument());
      librarySession.setLayout('work');
      const manager = subscribe.mock.contexts.at(-1) as TimelineManager;
      subscribe.mockRestore();
      await manager.updateViewport({ width: 1000, height: 400 });

      const tile = (asset: TimelineAsset) =>
        document.querySelector<HTMLElement>(`[data-asset-id="${CSS.escape(asset.id)}"] .fl-tile-open`)!;
      await waitFor(() => expect(tile(second)).toBeInTheDocument());
      // a pointer click counts itself (detail 1); a key on a focused tile clicks with no count
      const click = (asset: TimelineAsset, detail = 1) => fireEvent.click(tile(asset), { detail });

      await click(first);
      // Tab to another tile moves the panel there, so going back to the first is a first click again
      await fireEvent.focus(tile(second));
      expect(librarySession.session.scrollAnchor).toBe(second.id);
      await click(first);
      await click(second);
      expect(onOpen).not.toHaveBeenCalled();
      expect(librarySession.session.scrollAnchor).toBe(second.id);
      expect(screen.getByTestId('work-panel')).toBeInTheDocument();
      // FL-1118: a neutral ring marks the tile the panel beside the grid describes
      const ringed = () =>
        [...document.querySelectorAll<HTMLElement>('.fl-tile.is-in-panel')].map((node) => node.dataset.assetId);
      expect(ringed()).toEqual([second.id]);

      await click(second);
      expect(onOpen).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: second.id }));

      await click(first, 0);
      expect(onOpen).toHaveBeenLastCalledWith(expect.objectContaining({ id: first.id }));
      librarySession.close();
    });
  });

  describe('Work on a tablet and the Locked view (FL-31, T-20)', () => {
    afterEach(() => {
      mediaQueries.wideInspector = true;
    });

    it('does not open Work’s panel by itself at 1000px and below, but the toolbar still shows it', async () => {
      sdkMock.getTimeBuckets.mockResolvedValue(SOME_PHOTOS);
      mediaQueries.wideInspector = false;
      render(LibraryView, {
        options: { albumId: 'album-1' },
        destination: { kind: 'album', id: 'album-1' },
        syncUrl: false,
        noSelectionBar: true,
      });
      await waitFor(() => expect(screen.getByTestId('frameleaf-library')).toBeInTheDocument());
      librarySession.setLayout('work');
      await tick();
      expect(screen.queryByTestId('frameleaf-work-inspector')).not.toBeInTheDocument();
      // FL-707 item 10: the Information panel switch is in the View menu.
      await fireEvent.click(screen.getByRole('button', { name: 'frameleaf_library_view' }));
      await fireEvent.click(screen.getByRole('switch', { name: 'frameleaf_work_inspector_show' }));
      expect(screen.getByTestId('frameleaf-work-inspector')).toBeInTheDocument();
    });

    it('switches layout from the keyboard, so the switch works mid-library (LIB-01)', async () => {
      sdkMock.getTimeBuckets.mockResolvedValue(SOME_PHOTOS);
      await setup(false);
      const library = screen.getByTestId('frameleaf-library');
      await fireEvent.keyDown(document, { key: 'B', shiftKey: true });
      await waitFor(() => expect(library).toHaveAttribute('data-layout', 'browse'));
      await fireEvent.keyDown(document, { key: 'T', shiftKey: true });
      await waitFor(() => expect(library).toHaveAttribute('data-layout', 'timeline'));
      await fireEvent.keyDown(document, { key: 'W', shiftKey: true });
      await waitFor(() => expect(library).toHaveAttribute('data-layout', 'work'));
      // the tabs name their keys
      expect(screen.getByRole('button', { name: 'frameleaf_library_layout_browse' })).toHaveAttribute(
        'aria-keyshortcuts',
        'Shift+B',
      );
    });

    it('keeps the Locked view on the Timeline when a layout key is pressed', async () => {
      render(LibraryView, {
        options: { visibility: AssetVisibility.Locked },
        syncUrl: false,
        noSelectionBar: true,
        bulkContext: { locked: true },
      });
      await waitFor(() => expect(screen.getByTestId('frameleaf-library')).toBeInTheDocument());
      await fireEvent.keyDown(document, { key: 'W', shiftKey: true });
      expect(screen.getByTestId('frameleaf-library')).toHaveAttribute('data-layout', 'timeline');
      // nor does it change the layout this device remembers for the rest of the library
      expect(librarySession.layout).toBe('browse');
    });

    it('offers only the Timeline in the Locked view, whatever this device last chose', async () => {
      render(LibraryView, {
        options: { visibility: AssetVisibility.Locked },
        syncUrl: false,
        noSelectionBar: true,
        bulkContext: { locked: true },
      });
      await waitFor(() => expect(screen.getByTestId('frameleaf-library')).toBeInTheDocument());
      librarySession.setLayout('work');
      await tick();
      expect(screen.getByTestId('frameleaf-library')).toHaveAttribute('data-layout', 'timeline');
      const layouts = screen.getByTestId('frameleaf-layout-switch');
      expect(layouts.querySelectorAll('button')).toHaveLength(1);
      expect(screen.getByRole('button', { name: 'frameleaf_library_layout_timeline' })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
    });
  });

  describe('an album’s shared order and the viewer’s own sort (FL-31)', () => {
    beforeEach(() => {
      authManager.setUser(userAdminFactory.build({ id: 'owner' }));
      authManager.setPreferences(preferencesFactory.build());
    });

    it('preserves the live session through shared order changes but clears it for Locked (FL-40)', async () => {
      const session = new LibrarySessionStore({ storage: null, transientStorage: null });
      const props = {
        options: { albumId: 'album-1', order: AssetOrder.Desc },
        destination: { kind: 'album' as const, id: 'album-1' },
        session,
        syncUrl: false,
        noSelectionBar: true,
        infoPanel,
      };
      const view = render(LibraryView, props);
      const sort = await screen.findByRole('combobox', { name: 'frameleaf_library_sort' });
      session.select('photo');
      session.open('video', 12);
      const draft = { assetId: 'photo', recipe: [{ exposure: 0.5 }], undo: [[]], redo: [] };
      session.dispatch({ type: 'draft', draft });
      await tick();

      await view.rerender({ ...props, options: { albumId: 'album-1', order: AssetOrder.Asc } });
      await waitFor(() => expect(sort).toHaveValue('captured-asc'));
      expect(session.selection).toEqual(['photo']);
      expect(session.openAssetId).toBe('video');
      expect(session.playbackPosition).toBe(12);
      expect(session.session.draft).toEqual(draft);

      await view.rerender({
        ...props,
        options: { albumId: 'album-1', order: AssetOrder.Asc, visibility: AssetVisibility.Locked },
      });
      await waitFor(() => expect(session.selection).toEqual([]));
      expect(session.openAssetId).toBeUndefined();
      expect(session.playbackPosition).toBe(0);
      expect(session.session.draft).toBeNull();
    });

    it('starts from the shared order and keeps a new choice for this viewer only', async () => {
      render(LibraryView, {
        options: { albumId: 'album-1', order: AssetOrder.Asc },
        destination: { kind: 'album', id: 'album-1' },
        syncUrl: false,
        noSelectionBar: true,
      });
      const sort = await screen.findByRole('combobox', { name: 'frameleaf_library_sort' });
      expect(sort).toHaveValue('captured-asc');
      const sessionSort = librarySession.state.sort;

      await fireEvent.change(sort, { target: { value: 'filename' } });
      expect(sort).toHaveValue('filename');
      expect(JSON.parse(localStorage.getItem('frameleaf.albumViewSort.owner') ?? '{}')).toEqual({
        'album-1': 'filename',
      });
      // the library's own sort and the album's shared order are untouched
      expect(librarySession.state.sort).toBe(sessionSort);
      expect(sdkMock.updateAlbumInfo).not.toHaveBeenCalled();
    });

    it('shows Timeline’s date order while keeping a flat sort for Browse and Work', async () => {
      sdkMock.getTimeBuckets.mockResolvedValue(SOME_PHOTOS);
      render(LibraryView, {
        options: { albumId: 'album-1', order: AssetOrder.Asc },
        destination: { kind: 'album', id: 'album-1' },
        syncUrl: false,
        noSelectionBar: true,
      });
      const sort = await screen.findByRole('combobox', { name: 'frameleaf_library_sort' });
      librarySession.setLayout('browse');
      await fireEvent.change(sort, { target: { value: 'filename' } });
      expect(sort).toHaveValue('filename');

      librarySession.setLayout('timeline');
      await waitFor(() => expect(sort).toHaveValue('captured-asc'));
      await waitFor(() =>
        expect(sdkMock.getTimeBuckets).toHaveBeenLastCalledWith(expect.objectContaining({ order: AssetOrder.Asc })),
      );

      librarySession.setLayout('work');
      await waitFor(() => expect(sort).toHaveValue('filename'));
      expect(JSON.parse(localStorage.getItem('frameleaf.albumViewSort.owner') ?? '{}')).toEqual({
        'album-1': 'filename',
      });
    });
  });

  describe('one toolbar and the status bar (FL-32, FL-33)', () => {
    const setupBars = async () => {
      render(LibraryView, {
        options: { albumId: 'album-1' },
        destination: { kind: 'album', id: 'album-1' },
        syncUrl: false,
      });
      await waitFor(() => expect(screen.getByTestId('frameleaf-library')).toBeInTheDocument());
    };

    afterEach(() => {
      librarySession.clearSelection();
      navigation.goto.mockClear();
    });

    // A collection page's header carries Slideshow (CollectionHeader.jsx:1430-1436, and the phone "…"
    // menu), so the results toolbar leaves it out there and the page has exactly one.
    it('offers Slideshow in the results toolbar unless the page header already does', async () => {
      const viewer = createRawSnippet(() => ({ render: () => '<div></div>' }));
      const first = render(LibraryView, {
        options: { albumId: 'album-1' },
        destination: { kind: 'album', id: 'album-1' },
        syncUrl: false,
        viewer,
      });
      await waitFor(() => expect(screen.getByTestId('frameleaf-results-toolbar')).toHaveTextContent('slideshow'));
      first.unmount();

      render(LibraryView, {
        options: { albumId: 'album-1' },
        destination: { kind: 'album', id: 'album-1' },
        syncUrl: false,
        viewer,
        headerHasSlideshow: true,
      });
      await waitFor(() => expect(screen.getByTestId('frameleaf-results-toolbar')).toBeInTheDocument());
      expect(screen.getByTestId('frameleaf-results-toolbar')).not.toHaveTextContent('slideshow');
    });

    it('shows the status bar with nothing selected and no Compare in the results toolbar', async () => {
      await setupBars();

      const bar = screen.getByTestId('library-status-bar');
      expect(bar).not.toHaveAttribute('aria-hidden', 'true');
      expect(screen.getByTestId('frameleaf-results-toolbar')).not.toHaveTextContent('frameleaf_compare_title');
    });

    it('lets the selection bar take the status bar’s place, carrying Compare and Open in Studio', async () => {
      await setupBars();
      librarySession.dispatch({ type: 'selection', ids: ['a', 'b'] });
      await tick();

      expect(screen.getByTestId('library-status-bar')).toHaveAttribute('aria-hidden', 'true');
      expect(screen.getByTestId('selection-leading-compare')).toBeEnabled();
      // No viewer on this page, so there is nothing to open the quick editor in.
      expect(screen.queryByTestId('selection-leading-quick-edit')).not.toBeInTheDocument();

      await fireEvent.click(screen.getByTestId('selection-leading-studio'));
      expect(navigation.goto).toHaveBeenCalledWith('/studio?assets=a%2Cb');
    });

    // FL-1066 (approved mock FL-857): Order prints opens Prints & books with the selection.
    it('orders prints of the selection', async () => {
      await setupBars();
      librarySession.dispatch({ type: 'selection', ids: ['a', 'b'] });
      await tick();

      await fireEvent.click(screen.getByTestId('selection-leading-order-prints'));
      expect(navigation.goto).toHaveBeenCalledWith('/prints?view=order&step=product&photos=a%2Cb');
    });

    it('counts what an active filter leaves, once per result set', async () => {
      sdkMock.searchAssetStatistics.mockResolvedValue({ total: 7 } as never);
      render(LibraryView, {
        options: {},
        destination: { kind: 'library' },
        syncUrl: false,
      });
      await waitFor(() => expect(screen.getByTestId('frameleaf-library')).toBeInTheDocument());
      librarySession.patchView({
        query: { ...emptyDiscoveryQuery(), filter: { tagIds: { any: ['t1'] } } } as never,
      });

      // One count for "select all matching" and one for the scope without the filter (the status bar's Y).
      await waitFor(() => expect(sdkMock.searchAssetStatistics).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(librarySession.total).toBe(7));
      // One count per result set: re-rendering does not ask again.
      await tick();
      expect(sdkMock.searchAssetStatistics).toHaveBeenCalledTimes(2);
      librarySession.patchView({ query: emptyDiscoveryQuery() });
    });

    it('applies every filter condition to the grid and drops only search text (M3, FL-425)', async () => {
      sdkMock.getTimeBuckets.mockClear();
      render(LibraryView, { options: {}, destination: { kind: 'library' }, syncUrl: false });
      await waitFor(() => expect(screen.getByTestId('frameleaf-library')).toBeInTheDocument());
      librarySession.patchView({
        query: {
          ...emptyDiscoveryQuery(),
          text: 'beach',
          filter: { city: { eq: 'Halifax' }, tagIds: { any: ['t1'] } },
        } as never,
      });
      await waitFor(() => expect(librarySession.query.text).toBe(''));
      expect(librarySession.query.filter).toEqual({ city: { eq: 'Halifax' }, tagIds: { any: ['t1'] } });
      await waitFor(() =>
        expect(sdkMock.getTimeBuckets).toHaveBeenLastCalledWith(
          expect.objectContaining({ tagId: 't1', filter: JSON.stringify({ city: { eq: 'Halifax' } }) }),
        ),
      );
      librarySession.patchView({ query: emptyDiscoveryQuery() });
    });

    it('applies a filter the time buckets can express to the grid itself (M3)', async () => {
      sdkMock.searchAssetStatistics.mockResolvedValue({ total: 40 } as never);
      sdkMock.getTimeBuckets.mockClear();
      render(LibraryView, {
        options: { visibility: AssetVisibility.Timeline },
        destination: { kind: 'library' },
        syncUrl: false,
      });
      await waitFor(() => expect(screen.getByTestId('frameleaf-library')).toBeInTheDocument());
      librarySession.patchView({
        query: { ...emptyDiscoveryQuery(), filter: { tagIds: { any: ['t1'] }, isFavorite: { eq: true } } } as never,
      });
      await waitFor(() =>
        expect(sdkMock.getTimeBuckets).toHaveBeenLastCalledWith(
          expect.objectContaining({ tagId: 't1', isFavorite: true }),
        ),
      );
      // The grid is empty under the applied filter, so the page says so and offers to clear it.
      const empty = await screen.findByTestId('frameleaf-library-empty');
      await waitFor(() => expect(empty).toHaveTextContent('frameleaf_library_empty_filtered_title'));
      librarySession.patchView({ query: emptyDiscoveryQuery() });
    });

    it('carries Thumbnail size on the library, not on a person’s page', async () => {
      const first = render(LibraryView, { options: {}, destination: { kind: 'library' }, syncUrl: false });
      await waitFor(() => expect(screen.getByTestId('frameleaf-library')).toBeInTheDocument());
      expect(screen.getByTestId('frameleaf-thumbnail-size')).toBeInTheDocument();
      first.unmount();

      render(LibraryView, {
        options: { personId: 'p1' },
        destination: { kind: 'person', id: 'p1' },
        syncUrl: false,
      });
      await waitFor(() => expect(screen.getByTestId('frameleaf-library')).toBeInTheDocument());
      expect(screen.queryByTestId('frameleaf-thumbnail-size')).not.toBeInTheDocument();
    });

    it('takes the owner’s Locked photos to Studio and Order prints after the PIN, as the server does (FL-195)', async () => {
      render(LibraryView, {
        options: { visibility: AssetVisibility.Locked },
        destination: { kind: 'library' },
        syncUrl: false,
      });
      await waitFor(() => expect(screen.getByTestId('frameleaf-library')).toBeInTheDocument());
      librarySession.dispatch({ type: 'selection', ids: ['a', 'b'] });
      await tick();

      await fireEvent.click(screen.getByTestId('selection-leading-studio'));
      expect(navigation.goto).toHaveBeenCalledWith('/studio?assets=a%2Cb');
      await fireEvent.click(screen.getByTestId('selection-leading-order-prints'));
      expect(navigation.goto).toHaveBeenCalledWith('/prints?view=order&step=product&photos=a%2Cb');
    });

    it('offers Compare only for two or more items', async () => {
      await setupBars();
      librarySession.dispatch({ type: 'selection', ids: ['a'] });
      await tick();

      // It stays reachable so it can say why it is not offered.
      const compare = screen.getByTestId('selection-leading-compare');
      expect(compare).toHaveAttribute('aria-disabled', 'true');
      expect(compare).toHaveAttribute('title', 'frameleaf_selection_compare_needs_two');
      await fireEvent.click(compare);
      expect(librarySession.state.view).not.toBe('compare');
    });

    it('keeps the private library actions and the status bar off a public shared-link page', async () => {
      render(LibraryView, {
        options: { albumId: 'album-1' },
        destination: { kind: 'album', id: 'album-1' },
        syncUrl: false,
        publicView: true,
      });
      await waitFor(() => expect(screen.getByTestId('frameleaf-library')).toBeInTheDocument());
      librarySession.dispatch({ type: 'selection', ids: ['a', 'b'] });
      await tick();

      expect(screen.queryByTestId('selection-leading-compare')).not.toBeInTheDocument();
      expect(screen.queryByTestId('selection-leading-studio')).not.toBeInTheDocument();
      expect(screen.queryByTestId('selection-leading-order-prints')).not.toBeInTheDocument();
      expect(screen.queryByTestId('library-status-bar')).not.toBeInTheDocument();
    });

    it('neither reads nor writes a signed-in visitor’s stored library view on a public share (FL-56)', async () => {
      authManager.setUser(userAdminFactory.build({ id: 'visitor' }));
      authManager.setPreferences(preferencesFactory.build());
      const restore = vi.spyOn(librarySession, 'restore');
      const persist = vi.spyOn(librarySession, 'persist');
      try {
        render(LibraryView, {
          options: { albumId: 'album-1' },
          destination: { kind: 'album', id: 'album-1' },
          syncUrl: false,
          publicView: true,
        });
        await waitFor(() => expect(persist).toHaveBeenCalled());

        expect(restore).toHaveBeenCalledWith(expect.anything(), undefined, expect.any(String));
        expect(restore.mock.calls.every(([, userId]) => userId === undefined)).toBe(true);
        expect(persist.mock.calls.every(([userId]) => userId === undefined)).toBe(true);
      } finally {
        restore.mockRestore();
        persist.mockRestore();
        authManager.reset();
      }
    });

    it('draws no status bar for a picking step', async () => {
      render(LibraryView, {
        options: { albumId: 'album-1' },
        destination: { kind: 'album', id: 'album-1' },
        syncUrl: false,
        noSelectionBar: true,
      });
      await waitFor(() => expect(screen.getByTestId('frameleaf-library')).toBeInTheDocument());

      expect(screen.queryByTestId('library-status-bar')).not.toBeInTheDocument();
    });
  });

  describe('the results toolbar, empty state and library keys (FL-30, FL-33)', () => {
    const setupLibrary = async (props: Record<string, unknown> = {}) => {
      render(LibraryView, { options: {}, destination: { kind: 'library' }, syncUrl: false, ...props });
      await waitFor(() => expect(screen.getByTestId('frameleaf-library')).toBeInTheDocument());
    };

    afterEach(() => {
      librarySession.patchView({ query: emptyDiscoveryQuery(), sort: 'captured-desc' });
      librarySession.clearSelection();
    });

    it('gives a brand-new library a way forward and holds back the chrome that needs photos', async () => {
      await setupLibrary({ options: { visibility: AssetVisibility.Timeline, withStacked: true } });
      const empty = await screen.findByTestId('frameleaf-library-empty');
      expect(within(empty).getByRole('status')).toBeInTheDocument();
      expect(empty).toHaveTextContent('frameleaf_library_first_run_title');
      expect(empty).toHaveTextContent('frameleaf_library_first_run_message');
      // FL-1412 (M13): the prototype's two ways in, and no third line under them.
      expect(
        within(empty)
          .getAllByRole('button')
          .map((button) => button.textContent?.trim()),
      ).toEqual(['frameleaf_library_first_run_upload', 'frameleaf_library_first_run_folder']);
      expect(empty.querySelectorAll('p')).toHaveLength(1);
      // Nothing to arrange yet: no layout switch, results toolbar or status capsule.
      expect(screen.queryByTestId('frameleaf-layout-switch')).not.toBeInTheDocument();
      expect(screen.queryByTestId('frameleaf-results-toolbar')).not.toBeInTheDocument();
      expect(screen.queryByTestId('library-status-bar')).not.toBeInTheDocument();
    });

    it('keeps the toolbar, and its View menu, when hiding partner photos leaves nothing (FL-1398)', async () => {
      libraryView.set({ partnerPhotos: false });
      try {
        await setupLibrary({ options: { visibility: AssetVisibility.Timeline, withStacked: true } });
        expect(await screen.findByTestId('frameleaf-results-toolbar')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'frameleaf_library_first_run_upload' })).not.toBeInTheDocument();
        expect(sdkMock.getTimeBuckets).toHaveBeenLastCalledWith(expect.objectContaining({ withPartners: false }));
      } finally {
        libraryView.reset();
      }
    });

    it('keeps the View menu in reach on a map area that only partner photos filled (FL-1456)', async () => {
      libraryView.set({ partnerPhotos: false });
      try {
        await setupLibrary({
          options: { visibility: AssetVisibility.Timeline, bbox: '-116.3,51.0,-115.5,51.5' } as never,
        });
        // The loaded, empty result: before it loads the toolbar shows whatever the rule says.
        await screen.findByTestId('frameleaf-library-empty');
        expect(screen.getByTestId('frameleaf-results-toolbar')).toBeInTheDocument();
      } finally {
        libraryView.reset();
      }
    });

    it('says uploads are on their way instead of offering Upload again while their previews are made', async () => {
      uploadAssetsStore.track('success');
      try {
        await setupLibrary({ options: { visibility: AssetVisibility.Timeline } });
        const empty = await screen.findByTestId('frameleaf-library-empty');
        expect(empty).toHaveTextContent('frameleaf_library_first_run_preparing_title');
        expect(screen.queryByRole('button', { name: 'frameleaf_library_first_run_upload' })).not.toBeInTheDocument();
      } finally {
        uploadAssetsStore.reset();
      }
    });

    // LIB-P3: an empty Best Photos (or Locked, or a map area) is not a brand-new library. FL-1412 (M13):
    // it is still an empty page, so it shows its own words and no toolbar or Thumbnail size bar.
    it('shows an empty page that is not the Photos timeline with its own words and no chrome', async () => {
      const empty = createRawSnippet(() => ({ render: () => '<p data-testid="page-empty">No best photos yet</p>' }));
      await setupLibrary({
        options: { visibility: AssetVisibility.Timeline, bestPhotos: true },
        ranked: true,
        empty,
      });
      expect(await screen.findByTestId('page-empty')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'frameleaf_library_first_run_upload' })).not.toBeInTheDocument();
      expect(screen.queryByTestId('frameleaf-layout-switch')).not.toBeInTheDocument();
      expect(screen.queryByTestId('frameleaf-results-toolbar')).not.toBeInTheDocument();
      expect(screen.queryByTestId('library-status-bar')).not.toBeInTheDocument();
    });

    it('keeps the toolbar when the page itself is showing only part of its photos (FL-2107)', async () => {
      await setupLibrary({ options: { visibility: AssetVisibility.Locked }, narrowed: true });
      expect(await screen.findByTestId('frameleaf-results-toolbar')).toBeInTheDocument();
    });

    it('brings the toolbar and the Thumbnail size bar back once the page has photos', async () => {
      sdkMock.getTimeBuckets.mockResolvedValue(SOME_PHOTOS);
      await setupLibrary({ options: { isFavorite: true }, destination: { kind: 'favorites' } });
      expect(await screen.findByTestId('frameleaf-results-toolbar')).toBeInTheDocument();
      expect(screen.getByTestId('library-status-bar')).toBeInTheDocument();
    });

    it('keeps the plain empty state, with no upload offer, on any other empty view (T-10)', async () => {
      render(LibraryView, {
        options: { albumId: 'album-1' },
        destination: { kind: 'album', id: 'album-1' },
        syncUrl: false,
        noSelectionBar: true,
      });
      const empty = await screen.findByTestId('frameleaf-library-empty');
      // the Frameleaf copy (TimelineLibrary.jsx `.tl-empty`): a status message, no upload card or button
      expect(within(empty).getByRole('status')).toBeInTheDocument();
      expect(empty.querySelector(':scope p')).toHaveTextContent('frameleaf_library_empty');
      expect(empty.querySelector(':scope button')).toBeNull();
    });

    it('says a filter left nothing, never how much it hides, and offers to clear it', async () => {
      sdkMock.searchAssetStatistics.mockResolvedValue({ total: 0 } as never);
      await setupLibrary();
      librarySession.patchView({
        query: { ...emptyDiscoveryQuery(), filter: { tagIds: { any: ['t1'] } } } as never,
      });
      const empty = await screen.findByTestId('frameleaf-library-empty');
      await waitFor(() => expect(empty).toHaveTextContent('frameleaf_library_empty_filtered_title'));
      await fireEvent.click(screen.getByRole('button', { name: 'frameleaf_library_empty_filtered_clear' }));
      expect(librarySession.filterActive).toBe(false);
    });

    it('orders the timeline by the chosen sort where the page leaves ordering to it (S-15)', async () => {
      sdkMock.getTimeBuckets.mockResolvedValue([{ timeBucket: '2026-09-01', count: 3 }] as never);
      await setupLibrary();
      const sort = screen.getByRole('combobox', { name: 'frameleaf_library_sort' });
      await fireEvent.change(sort, { target: { value: 'captured-asc' } });
      await waitFor(() =>
        expect(sdkMock.getTimeBuckets).toHaveBeenLastCalledWith(expect.objectContaining({ order: 'asc' })),
      );
      await fireEvent.change(sort, { target: { value: 'imported-desc' } });
      await waitFor(() =>
        expect(sdkMock.getTimeBuckets).toHaveBeenLastCalledWith(
          expect.objectContaining({ order: 'desc', dateType: 'added' }),
        ),
      );
    });

    it('keeps the Timeline dated, and pages Browse by file name or rating (S-15)', async () => {
      sdkMock.getTimeBuckets.mockResolvedValue([{ timeBucket: '2026-09-01', count: 3 }] as never);
      await setupLibrary();
      const sort = () => screen.getByRole('combobox', { name: 'frameleaf_library_sort' }) as HTMLSelectElement;
      await fireEvent.change(sort(), { target: { value: 'filename' } });
      // The manager pages GET /timeline/ordered in that order (timeline-manager ordered mode).
      await waitFor(() =>
        expect(sdkMock.getTimeBuckets).toHaveBeenLastCalledWith(expect.objectContaining({ orderedBy: 'filename' })),
      );

      librarySession.setLayout('timeline');
      await tick();
      // The Timeline only turns newest-first or oldest-first; a flat sort leaves it dated.
      expect([...sort().options].filter((option) => !option.disabled).map((option) => option.value)).toEqual([
        'captured-desc',
        'captured-asc',
      ]);
      await waitFor(() =>
        expect(sdkMock.getTimeBuckets).toHaveBeenLastCalledWith(expect.not.objectContaining({ orderedBy: 'filename' })),
      );
      librarySession.setLayout('browse');
    });

    it('offers List outside the Timeline and draws rows (S-15)', async () => {
      await setupLibrary();
      await fireEvent.click(screen.getByRole('button', { name: 'frameleaf_library_list_view' }));
      expect(librarySession.state.view).toBe('list');
      librarySession.setLayout('browse');
      librarySession.patchView({ view: 'grid' });
    });

    // LIB-P1: Filter docks the Filters panel beside the photos instead of opening the search palette.
    it('opens the docked Filters panel from the toolbar and closes it again', async () => {
      const palette = vi.fn();
      addEventListener('frameleaf:open-filters', palette);
      // As FilterPanel.spec: jsdom has neither, and the panel's pickers and deep link read them.
      Element.prototype.scrollIntoView ??= () => {};
      vi.stubGlobal('visualViewport', null);
      try {
        // The panel's pickers need the app's tooltip provider, which the root layout supplies.
        renderWithTooltips(LibraryView, {
          options: {},
          destination: { kind: 'library' as const },
          syncUrl: false,
          title: 'Library',
        });
        const filter = await screen.findByRole('button', { name: 'filter' });
        await fireEvent.click(filter);
        const panel = await screen.findByTestId('library-filter-panel');
        expect(within(panel).getByRole('heading', { name: 'frameleaf_search_filters' })).toBeInTheDocument();
        expect(filter).toHaveAttribute('aria-expanded', 'true');
        expect(palette).not.toHaveBeenCalled();
        await fireEvent.keyDown(panel, { key: 'Escape' });
        await waitFor(() => expect(screen.queryByTestId('library-filter-panel')).not.toBeInTheDocument());
      } finally {
        removeEventListener('frameleaf:open-filters', palette);
        vi.unstubAllGlobals();
      }
    });

    // FL-425: a choice the old buckets could not apply (here a capture date) narrows the grid in place too.
    it('narrows the grid in place for a capture date, without leaving for Search', async () => {
      Element.prototype.scrollIntoView ??= () => {};
      vi.stubGlobal('ResizeObserver', getResizeObserverMock());
      vi.stubGlobal('visualViewport', null);
      navigation.goto.mockClear();
      try {
        renderWithTooltips(LibraryView, {
          options: { visibility: AssetVisibility.Timeline },
          destination: { kind: 'library' as const },
          syncUrl: false,
          title: 'Library',
        });
        await fireEvent.click(await screen.findByRole('button', { name: 'filter' }));
        const panel = await screen.findByTestId('library-filter-panel');
        await fireEvent.input(within(panel).getByLabelText('frameleaf_search_captured_from'), {
          target: { value: '2024-03-01' },
        });
        await waitFor(() =>
          expect(sdkMock.getTimeBuckets).toHaveBeenLastCalledWith(
            expect.objectContaining({
              visibility: AssetVisibility.Timeline,
              filter: JSON.stringify({ localDateTime: { gte: '2024-03-01T00:00:00.000Z' } }),
            }),
          ),
        );
        expect(librarySession.query.filter).toEqual({ localDateTime: { gte: '2024-03-01' } });
        expect(navigation.goto).not.toHaveBeenCalled();
        expect(screen.getByTestId('library-filter-panel')).toBeInTheDocument();
      } finally {
        librarySession.patchView({ query: emptyDiscoveryQuery() });
        vi.unstubAllGlobals();
      }
    });

    // LIB-P7: Grid and List in every layout. The Timeline reads as the grid; List shows Browse's rows.
    it('keeps Grid and List in the Timeline, where List opens the list in Browse', async () => {
      sdkMock.getTimeBuckets.mockResolvedValue(SOME_PHOTOS);
      await setupLibrary();
      librarySession.setLayout('timeline');
      await tick();
      expect(screen.getByRole('button', { name: 'frameleaf_library_grid_view' })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      await fireEvent.click(screen.getByRole('button', { name: 'frameleaf_library_list_view' }));
      expect(librarySession.layout).toBe('browse');
      expect(librarySession.state.view).toBe('list');
      librarySession.patchView({ view: 'grid' });
    });

    // LIB-P3: Best Photos opens Browse on its quality ranking and keeps "Best first" for itself.
    it('orders a ranked page by quality outside the Timeline', async () => {
      sdkMock.getTimeBuckets.mockResolvedValue(SOME_PHOTOS);
      await setupLibrary({ options: { visibility: AssetVisibility.Timeline, bestPhotos: true }, ranked: true });
      librarySession.setLayout('browse');
      await waitFor(() =>
        expect(sdkMock.getTimeBuckets).toHaveBeenLastCalledWith(
          expect.objectContaining({ bestPhotos: true, orderedBy: 'quality' }),
        ),
      );
      const sort = screen.getByRole('combobox', { name: 'frameleaf_library_sort' });
      expect(sort).toHaveValue('quality');
      expect(librarySession.state.sort).toBe('captured-desc');
    });

    it('draws no Sort where the page fixes its own order', async () => {
      await setupLibrary({ options: { order: 'asc' } });
      expect(screen.queryByRole('combobox', { name: 'frameleaf_library_sort' })).not.toBeInTheDocument();
    });

    // Recently added (prototype "Added — newest"): its own sort for the visit, never the Library's.
    it('offers Recently added its own arrival sort without changing the Library’s', async () => {
      await setupLibrary({ options: { dateType: 'added' } });
      const sort = screen.getByRole('combobox', { name: 'frameleaf_library_sort' });
      expect(sort).toHaveValue('imported-desc');
      expect(librarySession.state.sort).toBe('captured-desc');
    });

    // Favorites, Archive and Recently added (prototype `.collection-header`): one row, not a bar above.
    it('draws a named destination’s title as the page heading, the layout tabs on their own row (FL-707 P2/12)', async () => {
      await setupLibrary({ options: { isFavorite: true }, destination: { kind: 'favorites' }, title: 'Favorites' });
      const heading = screen.getByRole('heading', { level: 1, name: 'Favorites' });
      const tabs = screen.getByTestId('frameleaf-layout-switch');
      expect(heading.closest('.fl-library-header')).not.toContainElement(tabs);
      const row = tabs.closest('.fl-library-layouts');
      expect(row).toHaveTextContent('frameleaf_library_layout_browse_hint');
      expect(screen.getByRole('button', { name: 'frameleaf_library_layout_work' })).toHaveAttribute(
        'title',
        'frameleaf_library_layout_work_hint (⇧W)',
      );
    });

    // FL-529: unfavoriting in Favorites takes the items off the page and out of the selection.
    it('drops unfavorited items from the selection in Favorites', async () => {
      authManager.setUser(userAdminFactory.build({ id: 'owner' }));
      authManager.setPreferences(preferencesFactory.build());
      const at = '2024-03-10T12:00:00.000Z';
      const favorite = timelineAssetFactory.build({ id: 'fav', ownerId: 'owner', isFavorite: true });
      sdkMock.getTimeBuckets.mockResolvedValue([{ timeBucket: '2024-03-01', count: 1 }] as never);
      sdkMock.getTimeBucket.mockResolvedValue(
        toResponseDto({
          ...favorite,
          fileCreatedAt: fromISODateTimeUTCToObject(at),
          localDateTime: fromISODateTimeUTCToObject(at),
        }),
      );
      sdkMock.updateAssets.mockResolvedValue(undefined as never);
      const session = new LibrarySessionStore({ storage: null, transientStorage: null });
      const timeline = { manager: undefined as TimelineManager | undefined };
      render(LibraryView, {
        options: { isFavorite: true },
        destination: { kind: 'favorites' },
        syncUrl: false,
        session,
        get timelineManager() {
          return timeline.manager;
        },
        set timelineManager(value) {
          timeline.manager = value;
        },
      });
      await waitFor(() => expect(timeline.manager?.months.length).toBe(1));
      await timeline.manager!.updateViewport({ width: 1000, height: 400 });
      await waitFor(() => expect(timeline.manager?.months[0]?.isLoaded).toBe(true));
      session.select('fav');
      await tick();

      await fireEvent.keyDown(document, { key: 'f' });
      await waitFor(() => expect(sdkMock.updateAssets).toHaveBeenCalled());
      await waitFor(() => expect(session.selection).toEqual([]));
    });

    // A stack change from the selection bar shows at once: the server decides which members it hides.
    describe('stacking from the selection bar', () => {
      const at = fromISODateTimeUTCToObject('2024-03-10T12:00:00.000Z');
      const onDay = (id: string, stack: TimelineAsset['stack'] = null) =>
        timelineAssetFactory.build({ id, ownerId: 'owner', fileCreatedAt: at, localDateTime: at, stack });

      const renderLibrary = async () => {
        authManager.setUser(userAdminFactory.build({ id: 'owner' }));
        authManager.setPreferences(preferencesFactory.build());
        const session = new LibrarySessionStore({ storage: null, transientStorage: null });
        const timeline = { manager: undefined as TimelineManager | undefined };
        render(LibraryView, {
          options: { visibility: AssetVisibility.Timeline, withStacked: true },
          destination: { kind: 'library' },
          syncUrl: false,
          session,
          get timelineManager() {
            return timeline.manager;
          },
          set timelineManager(value) {
            timeline.manager = value;
          },
        });
        await waitFor(() => expect(timeline.manager?.months.length).toBe(1));
        await timeline.manager!.updateViewport({ width: 1000, height: 400 });
        await waitFor(() => expect(timeline.manager?.months[0]?.isLoaded).toBe(true));
        return { session, manager: () => timeline.manager! };
      };

      const ids = (manager: TimelineManager) =>
        manager.months.flatMap((month) => month.getAssets().map(({ id }) => id));

      it('collapses the stacked items into one tile', async () => {
        const [first, second] = [onDay('first'), onDay('second')];
        const stacked = { id: 'stack', primaryAssetId: 'first', assetCount: 2 };
        let server = [first, second];
        sdkMock.getTimeBuckets.mockImplementation(async () => [{ timeBucket: '2024-03-01', count: server.length }]);
        sdkMock.getTimeBucket.mockImplementation(async () => toResponseDto(...server));
        sdkMock.createStack.mockImplementation(async () => {
          server = [{ ...first, stack: stacked }];
          return { id: 'stack', primaryAssetId: 'first', assets: [] } as never;
        });
        const { session, manager } = await renderLibrary();
        session.dispatch({ type: 'selection', ids: ['first', 'second'] });
        await tick();

        await fireEvent.keyDown(document, { key: 's' });

        await waitFor(() => expect(sdkMock.createStack).toHaveBeenCalled());
        await waitFor(() => expect(ids(manager())).toEqual(['first']));
        expect(manager().assetCount).toBe(1);
      });

      it('shows the members again once the stack is gone', async () => {
        const stacked = { id: 'stack', primaryAssetId: 'first', assetCount: 2 };
        let server = [onDay('first', stacked)];
        sdkMock.getTimeBuckets.mockImplementation(async () => [{ timeBucket: '2024-03-01', count: server.length }]);
        sdkMock.getTimeBucket.mockImplementation(async () => toResponseDto(...server));
        sdkMock.deleteStacks.mockImplementation(async () => {
          server = [onDay('first'), onDay('second')];
          return undefined as never;
        });
        const { session, manager } = await renderLibrary();
        session.dispatch({ type: 'selection', ids: ['first'] });
        await tick();

        await fireEvent.click(screen.getAllByRole('button', { name: 'frameleaf_selection_more_actions' })[0]);
        await fireEvent.click(await screen.findByRole('menuitem', { name: 'frameleaf_bulk_unstack' }));

        await waitFor(() => expect(sdkMock.deleteStacks).toHaveBeenCalledWith({ bulkIdsDto: { ids: ['stack'] } }));
        await waitFor(() => expect(ids(manager())).toEqual(['first', 'second']));
        expect(manager().assetCount).toBe(2);
        expect(manager().months[0].getAssets()[0].stack).toBeNull();
      });
    });

    it('draws no heading of its own where the page gives no title', async () => {
      await setupLibrary({ options: { isFavorite: true }, destination: { kind: 'favorites' } });
      expect(screen.queryByRole('heading', { level: 1 })).not.toBeInTheDocument();
    });

    it('shows the information panel toggle in every layout and opens More library actions', async () => {
      sdkMock.getTimeBuckets.mockResolvedValue([{ timeBucket: '2026-09-01', count: 3 }] as never);
      await setupLibrary();
      expect(librarySession.layout).toBe('browse');
      // FL-707 item 10: the Information panel switch is in the View menu.
      await fireEvent.click(screen.getByRole('button', { name: 'frameleaf_library_view' }));
      await fireEvent.click(screen.getByRole('switch', { name: 'frameleaf_work_inspector_show' }));
      expect(screen.getByTestId('frameleaf-work-inspector')).toBeInTheDocument();

      await fireEvent.click(screen.getByRole('button', { name: 'frameleaf_library_more_actions' }));
      // FL-1870: a popover menu like the row's other controls, not a dialog over the app.
      const actions = await screen.findByRole('menu', { name: 'frameleaf_library_more_actions' });
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(within(actions).getByRole('menuitem', { name: 'frameleaf_work_inspector_hide' })).toBeInTheDocument();
      // Compare lives on the selection bar only; the menu does not repeat it.
      expect(
        within(actions).queryByRole('menuitem', { name: 'frameleaf_library_compare_selected' }),
      ).not.toBeInTheDocument();
    });

    it('opens the Frameleaf shortcuts sheet on ?, with Done', async () => {
      await setupLibrary();
      await fireEvent.keyDown(document, { key: '?', shiftKey: true });
      expect(await screen.findByTestId('frameleaf-shortcuts-help')).toBeInTheDocument();
      expect(screen.getByText('frameleaf_shortcuts_note')).toBeInTheDocument();
      await fireEvent.click(screen.getByRole('button', { name: 'done' }));
      await waitFor(() => expect(screen.queryByTestId('frameleaf-shortcuts-help')).not.toBeInTheDocument());
    });
  });

  describe('the open item and the viewer (FL-31)', () => {
    const viewerSnippet = createRawSnippet(() => ({ render: () => '<div data-testid="viewer-host">viewer</div>' }));

    const setupWithViewer = async () => {
      render(LibraryView, {
        options: { albumId: 'album-1' },
        destination: { kind: 'album', id: 'album-1' },
        syncUrl: false,
        noSelectionBar: true,
        viewer: viewerSnippet,
      });
      await waitFor(() => expect(screen.getByTestId('frameleaf-library')).toBeInTheDocument());
      librarySession.setLayout('work');
      await tick();
    };

    afterEach(() => {
      assetViewerManager.showAssetViewer(false);
      librarySession.close();
    });

    it('gives the keys back to the library once the viewer has closed, though the item stays open', async () => {
      await setupWithViewer();
      librarySession.open('asset-1');
      await tick();
      expect(screen.getByTestId('frameleaf-work-inspector')).toBeInTheDocument();

      await fireEvent.keyDown(document, { key: 'i' });
      expect(screen.queryByTestId('frameleaf-work-inspector')).not.toBeInTheDocument();

      // Escape is not swallowed by an item the viewer no longer shows.
      const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      document.dispatchEvent(escape);
      expect(escape.defaultPrevented).toBe(false);
      expect(librarySession.openAssetId).toBe('asset-1');
    });

    it('follows the viewer from item to item and leaves its keys to it', async () => {
      await setupWithViewer();
      const first = assetFactory.build({ id: 'viewer-1' });
      assetViewerManager.setAsset(first);
      await tick();
      expect(librarySession.openAssetId).toBe('viewer-1');
      expect(librarySession.session.scrollAnchor).toBe('viewer-1');
      librarySession.recordPlayhead('viewer-1', 12);

      assetViewerManager.setAsset(assetFactory.build({ id: 'viewer-2' }));
      await tick();
      expect(librarySession.openAssetId).toBe('viewer-2');
      expect(librarySession.playbackPosition).toBe(0);

      await fireEvent.keyDown(document, { key: 'i' });
      expect(screen.getByTestId('frameleaf-work-inspector')).toBeInTheDocument();
    });

    it('returns from editing to the same page: query, selection, layout and the edited item', async () => {
      await setupWithViewer();
      librarySession.setQuery({ ...emptyDiscoveryQuery(), filter: { isFavorite: { eq: true } } });
      librarySession.select('asset-a');
      librarySession.select('asset-b');
      const before = { state: librarySession.state, selection: [...librarySession.selection] };

      assetViewerManager.setAsset(assetFactory.build({ id: 'edited' }));
      assetViewerManager.openEditor();
      await tick();
      assetViewerManager.closeEditor();
      assetViewerManager.showAssetViewer(false);
      await tick();

      expect(librarySession.state).toEqual(before.state);
      expect(librarySession.selection).toEqual(before.selection);
      expect(librarySession.layout).toBe('work');
      expect(librarySession.openAssetId).toBe('edited');
      expect(librarySession.session.scrollAnchor).toBe('edited');
      librarySession.clearSelection();
      librarySession.setQuery(emptyDiscoveryQuery());
    });

    it('drops an item trashed or deleted elsewhere from the selection and the open item (FL-33)', async () => {
      const subscribe = vi.spyOn(TimelineManager.prototype, 'onRemoved');
      await setupWithViewer();
      const manager = subscribe.mock.contexts.at(-1) as TimelineManager;
      librarySession.select('kept');
      librarySession.select('gone');
      librarySession.open('open-gone', 30);

      // what the live on_asset_trash / on_asset_delete events do to the timeline
      manager.removeAssets(['gone', 'open-gone']);

      expect(librarySession.selection).toEqual(['kept']);
      expect(librarySession.openAssetId).toBeUndefined();
      librarySession.clearSelection();
      subscribe.mockRestore();
    });

    it('keeps the viewer, and whatever it is editing, mounted across a layout switch', async () => {
      await setupWithViewer();
      assetViewerManager.setAsset(assetFactory.build({ id: 'viewer-1' }));
      await tick();
      const host = screen.getByTestId('viewer-host');
      for (const layout of ['timeline', 'browse', 'work'] as const) {
        librarySession.setLayout(layout);
        await tick();
        expect(screen.getByTestId('viewer-host')).toBe(host);
      }
      expect(librarySession.openAssetId).toBe('viewer-1');
    });
  });
});

describe('the 2.0 Library (FL-2482)', () => {
  const show = async (view: LookView, props = {}, View = LibraryView) => {
    const preferences = preferencesFactory.build();
    authManager.setUser(userAdminFactory.build({ id: 'owner' }));
    authManager.setPreferences({ ...preferences, look: { ...preferences.look!, design: LookDesign.V2, view } });
    await look.loadShell();
    sdkMock.getTimeBuckets.mockResolvedValue(SOME_PHOTOS);
    render(View, {
      title: 'Archive',
      options: { visibility: AssetVisibility.Archive },
      destination: { kind: 'library' },
      syncUrl: false,
      infoPanel,
      ...props,
    });
    await screen.findByTestId('frameleaf-results-toolbar');
    return screen.getByTestId('frameleaf-library');
  };

  beforeEach(() => {
    localStorage.clear();
    librarySession.setLayout('browse');
  });

  it('keeps Everyday to a title, Slideshow, Select and View, with no year bar and no layouts', async () => {
    const library = await show(LookView.Everyday);
    expect(library).toHaveAttribute('data-look2', 'everyday');
    expect(library).toHaveAttribute('data-layout', 'timeline');
    expect(screen.getByRole('heading', { level: 1, name: 'Archive' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'select' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'frameleaf_library_layout_work' })).toBeNull();
    expect(library.querySelector('.fl-quick-dates')).toBeNull();
    // The layout Advanced was left in is still there to go back to.
    expect(librarySession.layout).toBe('browse');
  });

  it('opens Advanced in Work the first time, and after that where it was left', async () => {
    const library = await show(LookView.Advanced);
    await waitFor(() => expect(library).toHaveAttribute('data-layout', 'work'));
    expect(screen.getByTestId('work-panel')).toBeInTheDocument();
    librarySession.setLayout('browse');
    await tick();
    cleanup();
    expect(await show(LookView.Advanced)).toHaveAttribute('data-layout', 'browse');
  });

  it.each([
    [LookView.Everyday, true, false],
    [LookView.Advanced, false, true],
  ])('hands its row to a page with its own head in %s (FL-2499)', async (view, inHead, bar) => {
    const library = await show(view, { title: undefined }, LibraryHeadFixture as never);
    const head = screen.getByTestId('head');
    await waitFor(() => expect(head).toHaveAttribute('data-bar', String(bar)));
    expect(!!within(head).queryByRole('button', { name: 'select' })).toBe(inHead);
    // One row, wherever it stands, and no second "…": the page has its own.
    expect(within(library).getAllByTestId('frameleaf-results-toolbar')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'frameleaf_library_more_actions' })).toBeNull();
  });

  it.each([
    ['a page with its own head', LibraryHeadFixture, 1100, false],
    ['a page with its own head', LibraryHeadFixture, 1200, true],
    ['any other page', LibraryView, 1100, true],
  ])('puts Years, Months and Days in the row of %s at the right width (FL-2499)', async (_, page, width, inRow) => {
    const room = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(width);
    const library = await show(LookView.Advanced, {}, page as never);
    await waitFor(() => expect(library).toHaveAttribute('data-layout', 'work'));
    librarySession.setLayout('timeline');
    const row = screen.getByTestId('frameleaf-results-toolbar');
    await waitFor(() => expect(!!within(row).queryByRole('group', { name: 'frameleaf_library_grouping' })).toBe(inRow));
    room.mockRestore();
  });

  it('picks photos with Select, and Done puts it away', async () => {
    await show(LookView.Everyday);
    await fireEvent.click(screen.getByRole('button', { name: 'select' }));
    const done = await screen.findByRole('button', { name: 'done' });
    await fireEvent.click(done);
    expect(await screen.findByRole('button', { name: 'select' })).toBeInTheDocument();
  });

  it('has every quick filter in the Filter panel, without the year bar, and Escape closes it', async () => {
    await show(LookView.Advanced);
    const filter = screen.getByRole('button', { name: /^filter/ });
    await fireEvent.click(filter);
    const panel = await screen.findByRole('dialog', { name: 'filter' });
    expect(within(panel).getByRole('button', { name: 'frameleaf_quick_filters_favorites' })).toBeInTheDocument();
    expect(document.querySelector('.fl-quick-dates')).toBeNull();
    await fireEvent.keyDown(panel, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'filter' })).toBeNull();
    expect(filter).toHaveFocus();
  });

  it.each([
    ['locked', false],
    ['unlocked with the PIN', true],
  ])('leads with a cover photo while the session is %s', async (_, isElevated) => {
    sessionAccess.isElevated = isElevated;
    const day = fromISODateTimeUTCToObject('2024-03-05T12:00:00.000Z');
    const photo = timelineAssetFactory.build({ localDateTime: day, fileCreatedAt: day });
    sdkMock.getTimeBucket.mockResolvedValue(toResponseDto(photo));
    const subscribe = vi.spyOn(TimelineManager.prototype, 'onRemoved');
    await show(LookView.Everyday, { options: { visibility: AssetVisibility.Timeline } });
    await (subscribe.mock.contexts.at(-1) as TimelineManager).updateViewport({ width: 1000, height: 400 });
    await waitFor(() => expect(document.querySelector('.fl2-cover img')).not.toBeNull());
    sessionAccess.isElevated = false;
  });

  it('groups the Everyday Library by day until another grouping is chosen', async () => {
    const day = fromISODateTimeUTCToObject('2024-03-05T12:00:00.000Z');
    sdkMock.getTimeBucket.mockResolvedValue(
      toResponseDto(timelineAssetFactory.build({ localDateTime: day, fileCreatedAt: day })),
    );
    const subscribe = vi.spyOn(TimelineManager.prototype, 'onRemoved');
    await show(LookView.Everyday, { options: { visibility: AssetVisibility.Timeline } });
    const manager = subscribe.mock.contexts.at(-1) as TimelineManager;
    await waitFor(() => expect(manager.grouping).toBe('days'));
    expect(everydayGrouping.current).toBeNull();

    await fireEvent.click(screen.getByRole('button', { name: 'frameleaf_library_view' }));
    const group = await screen.findByRole('combobox', { name: 'frameleaf_library_view_group_by' });
    expect(group).toHaveValue('days');
    await fireEvent.change(group, { target: { value: 'all' } });
    await waitFor(() => expect(manager.plainAll).toBe(true));
    expect(screen.queryByTestId('frameleaf-group')).toBeNull();
    expect(everydayGrouping.current).toBe('all');
    // Advanced and the classic look turn the session to days by themselves: Everyday keeps its own.
    showLibraryLayout(librarySession, 'timeline');
    await tick();
    expect(librarySession.state.grouping).toBe('days');
    expect(manager.plainAll).toBe(true);
    everydayGrouping.current = null;
  });

  it('keeps every other Everyday page one wall', async () => {
    const subscribe = vi.spyOn(TimelineManager.prototype, 'onRemoved');
    await show(LookView.Everyday, { destination: { kind: 'favorites' }, options: { isFavorite: true } });
    await waitFor(() => expect((subscribe.mock.contexts.at(-1) as TimelineManager).plainAll).toBe(true));
  });

  it('has Fix dates in the menu of Everyday, and no notice over the photos', async () => {
    const count = vi.spyOn(TimelineManager.prototype, 'datesToCheckCount', 'get').mockReturnValue(2);
    await show(LookView.Everyday, { options: { visibility: AssetVisibility.Timeline } });
    await fireEvent.click(screen.getByRole('button', { name: 'frameleaf_library_more_actions' }));
    expect(await screen.findByRole('menuitem', { name: 'frameleaf_library_dates_fix' })).toBeInTheDocument();
    expect(screen.queryByTestId('frameleaf-dates-notice')).toBeNull();
    count.mockRestore();
  });

  it('leaves a public page exactly as it was', async () => {
    const preferences = preferencesFactory.build();
    authManager.setPreferences({ ...preferences, look: { ...preferences.look!, design: LookDesign.V2 } });
    await look.loadShell();
    await setup(true);
    expect(screen.getByTestId('frameleaf-library')).not.toHaveAttribute('data-look2');
  });
});
