import {
  LibraryViewScope,
  AlbumKind,
  AlbumUserRole,
  LookDesign,
  LookView,
  MediaConnectionStatus,
  MediaSubscriptionState,
  type AlbumRailItemDto,
  type AlbumResponseDto,
  type UserPreferencesResponseDto,
} from '@frameleaf/sdk';
import { toastManager } from '@frameleaf/ui';
import { mdiAccountGroupOutline, mdiCameraBurst, mdiFolderOutline, mdiHeartOutline } from '@mdi/js';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { discoveryUrl, emptyDiscoveryQuery } from '$lib/components/discovery/query';
import { boards2 } from '$lib/frameleaf/boards2.svelte';
import { boardsCollectionUi } from '$lib/frameleaf/boards-collection-ui.svelte';
import { careAttention } from '$lib/frameleaf/care-attention.svelte';
import { creatorsStore } from '$lib/frameleaf/creators-store.svelte';
import { helpPanel } from '$lib/frameleaf/help-panel.svelte';
import { resetIconCatalogueCache } from '$lib/frameleaf/icon-catalogue';
import { look } from '$lib/frameleaf/look.svelte';
import { RAIL_CLOSED_SECTIONS_KEY } from '$lib/frameleaf/navigation';
import { PAGE_ICONS } from '$lib/frameleaf/page-icons';
import { providePhotoSelection, startPhotoDrag } from '$lib/frameleaf/photo-drag';
import { recentAlbumIds } from '$lib/frameleaf/pinned-albums';
import { railSession } from '$lib/frameleaf/rail-session.svelte';
import { sessionAccess } from '$lib/frameleaf/session-access.svelte';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { eventManager } from '$lib/managers/event-manager.svelte';
import { Route } from '$lib/route';
import { albumTreeDropdown, sidebarCollapsed } from '$lib/stores/preferences.store';
import { savedSearchesStore } from '$lib/stores/saved-searches.svelte';
import { albumFactory } from '@test-data/factories/album-factory';
import { preferencesFactory } from '@test-data/factories/preferences-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';
import en from '../../../../../i18n/en.json';
import LibraryRail from './LibraryRail.svelte';
import { creatorFixture } from './creators/creators.fixture';

const app = vi.hoisted(() => ({
  page: { url: new URL('http://localhost/photos'), route: { id: '/(user)/photos' }, params: {} },
}));

vi.mock('$app/state', () => ({ page: app.page }));
const media = vi.hoisted(() => ({ isFullSidebar: true, maxMd: false, pointerCoarse: false, reducedMotion: false }));
vi.mock('$lib/stores/media-query-manager.svelte', () => ({ mediaQueryManager: media }));
vi.mock('$lib/managers/feature-flags-manager.svelte', () => ({
  featureFlagsManager: { value: { search: true, map: true, trash: true } },
}));

/**
 * FL-1796: the rail reads the slim `GET /albums/rail` for its tree and the full hierarchy only for the
 * right-click menu's dialogs. Specs describe the albums once, as a hierarchy, and serve both.
 */
type HierarchyFixture = { roots: Array<{ album: AlbumResponseDto; children: HierarchyFixture['roots'] }> };
const asRail = ({ roots }: HierarchyFixture) => {
  const albums: AlbumRailItemDto[] = [];
  const visit = (node: HierarchyFixture['roots'][number], parentId: string | null) => {
    const { album } = node;
    albums.push({
      id: album.id,
      albumName: album.albumName,
      parentId,
      kind: album.kind,
      icon: album.icon,
      color: album.color ?? null,
      sortOrder: album.sortOrder ?? null,
      role:
        album.albumUsers?.find(({ user }) => user.id === authManager.user.id)?.role ??
        (album.albumUsers?.length ? AlbumUserRole.Viewer : AlbumUserRole.Owner),
      shared: album.shared,
      isLocked: album.isLocked ?? false,
      isSmart: album.isSmart ?? false,
      smartRuleId: album.smartRuleId ?? null,
      assetCount: album.assetCount,
      bookmarkCount: album.bookmarkCount ?? 0,
      updatedAt: '2026-01-01T00:00:00.000Z',
      statsPending: album.statsPending,
    });
    for (const child of node.children) {
      visit(child, album.id);
    }
  };
  for (const root of roots) {
    visit(root, null);
  }
  return { albums };
};
const serve = (hierarchy: HierarchyFixture | unknown) => {
  sdkMock.getAlbumRail.mockImplementation(() => Promise.resolve(asRail(hierarchy as HierarchyFixture)));
  sdkMock.getAlbumHierarchy.mockResolvedValue(hierarchy as never);
};

/** FL-1836: pinned albums get a row of their own above the tree, so a pinned album is listed twice. */
const pin = (pinned: string[], pinnedCustomOrder = false) => {
  const preferences = preferencesFactory.build();
  authManager.setPreferences({ ...preferences, albums: { ...preferences.albums, pinned, pinnedCustomOrder } });
};
/** FL-2069: the account's own sidebar choices. */
const sidebar = (choices: Partial<UserPreferencesResponseDto['sidebar']>) => {
  const preferences = preferencesFactory.build();
  authManager.setPreferences({
    ...preferences,
    sidebar: { ...preferences.sidebar, ...choices } as UserPreferencesResponseDto['sidebar'],
  });
};
const albumsSection = () => {
  const id = screen.getByRole('button', { name: 'Albums' }).getAttribute('aria-controls')!;
  return within(document.querySelector<HTMLElement>(`#${id}`)!);
};

const headings = () =>
  screen
    .getAllByRole('button', { expanded: true })
    .concat(screen.queryAllByRole('button', { expanded: false }))
    .filter((button) => button.classList.contains('fl-heading-toggle'))
    .map((button) => button.textContent?.trim());

beforeEach(() => {
  addMessages('dev', en);
  railSession.reset();
  localStorage.clear();
  recentAlbumIds.set([]);
  sidebarCollapsed.set(false);
  albumTreeDropdown.set(false);
  resetIconCatalogueCache();
  app.page.url = new URL('http://localhost/photos');
  authManager.setUser(userAdminFactory.build());
  serve({ roots: [] });
  sdkMock.getMyPreferences.mockResolvedValue({ savedSearches: [], revision: 'r0' } as never);
  sdkMock.searchLibraryItems.mockResolvedValue({ count: 0, countCapped: false, items: [], nextCursor: null });
});

afterEach(() => {
  authManager.reset();
  vi.unstubAllGlobals();
});

const treeWithIcon = (icon: string | null) => ({
  roots: [
    {
      album: albumFactory.build({ id: 'collection', albumName: 'Collection', kind: AlbumKind.Collection, icon }),
      children: [
        {
          album: albumFactory.build({
            id: 'child',
            albumName: 'Child',
            kind: AlbumKind.Album,
            parentId: 'collection',
            icon,
          }),
          children: [],
        },
      ],
    },
    { album: albumFactory.build({ id: 'album', albumName: 'Album', kind: AlbumKind.Album, icon }), children: [] },
    { album: albumFactory.build({ id: 'space', albumName: 'Space', kind: AlbumKind.Space, icon }), children: [] },
  ],
});

describe('LibraryRail', () => {
  it('draws the last album tree at once when it mounts again, and reads it again behind it (FL-1796)', async () => {
    serve(treeWithIcon(null));
    const first = render(LibraryRail);
    expect(await screen.findByRole('link', { name: 'Album' })).toBeInTheDocument();
    first.unmount();

    let answer!: (value: never) => void;
    sdkMock.getAlbumRail.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    render(LibraryRail);
    // no blank rail while the read is out
    expect(screen.getByRole('link', { name: 'Album' })).toBeInTheDocument();
    expect(sdkMock.getAlbumRail).toHaveBeenCalledTimes(2);

    answer({ albums: [] } as never);
    await waitFor(() => expect(screen.queryByRole('link', { name: 'Album' })).not.toBeInTheDocument());
  });

  it('heads the phone menu with Boards, Studio, Activity and Help (UI review 2026-10-30 #8)', async () => {
    const { container } = render(LibraryRail);
    const group = container.querySelector<HTMLElement>('.fl-phone-sections')!;
    expect(within(group).getByRole('link', { name: 'Boards' })).toHaveAttribute('href', '/pro');
    expect(within(group).queryByRole('link', { name: 'Clients' })).not.toBeInTheDocument();
    expect(within(group).getByRole('link', { name: 'Studio' })).toHaveAttribute('href', Route.studioProjects());
    expect(within(group).getByRole('link', { name: 'Activity' })).toHaveAttribute('href', Route.activity());
    expect(within(group).queryByRole('link', { name: 'Library' })).not.toBeInTheDocument();
    helpPanel.open = false;
    await fireEvent.click(within(group).getByRole('button', { name: 'Help' }));
    expect(helpPanel.open).toBe(true);
    helpPanel.open = false;
  });

  it('filters the phone menu sections according to topNav preferences', () => {
    authManager.setPreferences(preferencesFactory.build({ topNav: { boards: false, clients: true, studio: false } }));
    const { container } = render(LibraryRail);
    const group = container.querySelector<HTMLElement>('.fl-phone-sections')!;
    expect(within(group).queryByRole('link', { name: 'Boards' })).not.toBeInTheDocument();
    expect(within(group).getByRole('link', { name: 'Clients' })).toHaveAttribute('href', Route.photography());
    expect(within(group).queryByRole('link', { name: 'Studio' })).not.toBeInTheDocument();
    expect(within(group).getByRole('link', { name: 'Activity' })).toHaveAttribute('href', Route.activity());
  });

  it('uses the shared Design hierarchy and keeps Pro context on album/create links', async () => {
    app.page.url = new URL('http://localhost/pro');
    serve(treeWithIcon(null));
    render(LibraryRail);
    const album = await screen.findByRole('link', { name: /^Album/ });
    expect(sdkMock.getAlbumRail).toHaveBeenCalledWith({ libraryScope: LibraryViewScope.Design });
    const url = new URL(album.getAttribute('href')!, 'http://localhost');
    expect(url.pathname).toBe('/albums/album');
    expect(url.searchParams.has('fl')).toBe(true);
  });

  it.each([
    ['mdiCameraBurst', mdiCameraBurst],
    ['heart', mdiHeartOutline],
    [null, mdiFolderOutline],
    ['__proto__', mdiFolderOutline],
    ['mdiUnknown', mdiFolderOutline],
  ])(
    'renders stored %s geometry for every pinned album and space while preserving its link',
    async (icon, expected) => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ mdiCameraBurst })));
      serve(treeWithIcon(icon));
      pin(['collection', 'child', 'album']);
      app.page.url = new URL(Route.viewAlbum({ id: 'child' }), 'http://localhost');
      render(LibraryRail);

      for (const [name, id] of [
        ['Collection', 'collection'],
        ['Child', 'child'],
        ['Album', 'album'],
        ['Space', 'space'],
      ]) {
        // a pinned album has its pinned row and its row in the tree
        for (const link of await screen.findAllByRole('link', { name })) {
          // FL-2069: a space nobody gave an icon shows people, not a folder.
          const shape = id === 'space' && icon === null ? mdiAccountGroupOutline : expected;
          await waitFor(() => expect(link.querySelector('path')).toHaveAttribute('d', shape));
          // Every node, a shared space too, opens in the album (library) view.
          expect(link).toHaveAttribute('href', Route.viewAlbum({ id }));
          expect(link.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
        }
      }
      expect(screen.getByRole('link', { name: 'Child' })).toHaveAttribute('aria-current', 'page');
      expect(fetch).toHaveBeenCalledTimes(icon?.startsWith('mdi') ? 1 : 0);
    },
  );

  it('moves a Boards collection up with Alt and the up arrow, and saves its new place', async () => {
    app.page.url = new URL('http://localhost/pro');
    const me = authManager.user;
    const owned = (id: string, sortOrder: number) =>
      albumFactory.build({
        id,
        albumName: id,
        kind: AlbumKind.Album,
        parentId: null,
        sortOrder,
        albumUsers: [{ user: me, role: AlbumUserRole.Owner }],
      } as never);
    serve({
      roots: [
        { album: owned('Hikes', 1024), children: [] },
        { album: owned('Summer', 2048), children: [] },
      ],
    });
    sdkMock.updateAlbumInfo.mockResolvedValue({ ...owned('Summer', 0) } as never);
    sdkMock.setAlbumOrder.mockResolvedValue(undefined as never);
    // the announcement carries the full album, read for it because no album was rewritten (FL-1796)
    sdkMock.getAlbumInfo.mockResolvedValue(owned('Trips', 3072));
    const updated = vi.fn();
    const off = eventManager.on({ AlbumUpdate: updated });
    render(LibraryRail);
    const summer = await screen.findByRole('link', { name: /^Summer/ });
    expect(summer).toHaveAttribute('draggable', 'true');
    await fireEvent.keyDown(summer, { key: 'ArrowUp', altKey: true });
    await waitFor(() =>
      expect(sdkMock.updateAlbumInfo).toHaveBeenCalledWith({ id: 'Summer', updateAlbumDto: { sortOrder: 0 } }),
    );
    // Also as the person's own order, which the server shows first (FL-1240).
    await waitFor(() =>
      expect(sdkMock.setAlbumOrder).toHaveBeenCalledWith({
        albumOrderDto: {
          parentId: null,
          albumIds: ['Summer', 'Hikes'],
          hierarchy: true,
          libraryScope: LibraryViewScope.Design,
        },
      }),
    );
    // An open Albums page hears of it, and the sidebar reads the tree again to show the new order.
    expect(updated).toHaveBeenCalledWith(expect.objectContaining({ id: 'Summer' }));
    await waitFor(() => expect(sdkMock.getAlbumRail.mock.calls.length).toBeGreaterThanOrEqual(2));
    off();
  });

  it('moves a Boards collection in a group already arranged by saving that order, not a sortOrder (FL-1240)', async () => {
    app.page.url = new URL('http://localhost/pro');
    const me = authManager.user;
    const owned = (id: string, sortOrder: number) =>
      albumFactory.build({
        id,
        albumName: id,
        kind: AlbumKind.Album,
        parentId: null,
        sortOrder,
        albumUsers: [{ user: me, role: AlbumUserRole.Owner }],
      } as never);
    // The person's own order shows Summer first although its shared sortOrder is higher.
    serve({
      roots: [
        { album: owned('Summer', 2048), children: [] },
        { album: owned('Hikes', 1024), children: [] },
        { album: owned('Trips', 3072), children: [] },
      ],
    });
    sdkMock.setAlbumOrder.mockResolvedValue(undefined as never);
    const updated = vi.fn();
    const off = eventManager.on({ AlbumUpdate: updated });
    render(LibraryRail);
    await fireEvent.keyDown(await screen.findByRole('link', { name: /^Trips/ }), { key: 'ArrowUp', altKey: true });
    await waitFor(() =>
      expect(sdkMock.setAlbumOrder).toHaveBeenCalledWith({
        albumOrderDto: {
          parentId: null,
          albumIds: ['Summer', 'Trips', 'Hikes'],
          hierarchy: true,
          libraryScope: LibraryViewScope.Design,
        },
      }),
    );
    expect(sdkMock.updateAlbumInfo).not.toHaveBeenCalled();
    expect(await screen.findByText('Moved “Trips”')).toBeInTheDocument();
    expect(updated).toHaveBeenCalledWith(expect.objectContaining({ id: 'Trips' }));
    off();
  });

  it('expands each nested Boards branch without hiding its own page link', async () => {
    app.page.url = new URL('http://localhost/pro');
    serve({
      roots: [
        {
          album: albumFactory.build({ id: 'root', albumName: 'Root', kind: AlbumKind.Album }),
          children: [
            {
              album: albumFactory.build({
                id: 'nested',
                albumName: 'Nested',
                kind: AlbumKind.Collection,
                parentId: 'root',
              }),
              children: [
                {
                  album: albumFactory.build({
                    id: 'leaf',
                    albumName: 'Leaf',
                    kind: AlbumKind.Album,
                    parentId: 'nested',
                  }),
                  children: [],
                },
              ],
            },
          ],
        },
      ],
    });
    render(LibraryRail);
    const path = (link: HTMLElement) => new URL(link.getAttribute('href')!, 'http://localhost').pathname;
    expect(path(await screen.findByRole('link', { name: /^Root/ }))).toBe(Route.viewAlbum({ id: 'root' }));
    expect(screen.queryByRole('link', { name: /^Leaf/ })).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: /Expand Root/ }));
    await fireEvent.click(await screen.findByRole('button', { name: /Expand Nested/ }));
    expect(path(await screen.findByRole('link', { name: /^Leaf/ }))).toBe(Route.viewAlbum({ id: 'leaf' }));
    await fireEvent.click(screen.getByRole('button', { name: /Collapse Root/ }));
    expect(screen.queryByRole('link', { name: /^Leaf/ })).toBeNull();
  });

  it('updates stored icon geometry after an album event and releases the subscription on unmount', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ mdiCameraBurst, mdiHeartOutline })));
    serve(treeWithIcon('mdiCameraBurst'));
    const { unmount } = render(LibraryRail);
    const link = await screen.findByRole('link', { name: 'Album' });
    await waitFor(() => expect(link.querySelector('path')).toHaveAttribute('d', mdiCameraBurst));

    serve(treeWithIcon('mdiHeartOutline'));
    eventManager.emit('AlbumUpdate', albumFactory.build({ icon: 'mdiHeartOutline' }));
    await waitFor(() => expect(link.querySelector('path')).toHaveAttribute('d', mdiHeartOutline));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(sdkMock.getAlbumRail).toHaveBeenCalledTimes(2);
    unmount();
    eventManager.emit('AlbumUpdate', albumFactory.build());
    expect(sdkMock.getAlbumRail).toHaveBeenCalledTimes(2);
  });

  it('reads the album tree once for a run of files uploaded into an album', async () => {
    serve(treeWithIcon(null));
    const { unmount } = render(LibraryRail);
    await screen.findByRole('link', { name: 'Album' });
    vi.useFakeTimers();
    try {
      sdkMock.getAlbumRail.mockClear();
      const added = (file: number) =>
        eventManager.emit('AlbumAddAssets', { albumIds: ['album'], assetIds: [`file-${file}`] });
      for (let file = 0; file < 20; file++) {
        added(file);
      }
      expect(sdkMock.getAlbumRail).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1000);
      expect(sdkMock.getAlbumRail).toHaveBeenCalledTimes(1);
      // only the album that changed is counted, once it is quiet (FL-2512)
      expect(sdkMock.getAlbumInfo.mock.calls).toEqual([[{ id: 'album' }]]);

      // a long upload never goes quiet, and the counts still move
      for (let file = 0; file < 12; file++) {
        added(file);
        await vi.advanceTimersByTimeAsync(500);
      }
      expect(sdkMock.getAlbumRail).toHaveBeenCalledTimes(2);
      expect(sdkMock.getAlbumInfo).toHaveBeenCalledTimes(1);

      added(0);
      unmount();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(sdkMock.getAlbumRail).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('lists the sections Shared, Explore, Albums, with no Tools section (FL-1806)', () => {
    render(LibraryRail);

    expect(headings()).toEqual(['Shared', 'Explore', 'Albums']);
  });

  it('is the "Library navigation" landmark, as LibraryRail.jsx names it, not a second "Primary"', () => {
    render(LibraryRail);

    expect(screen.getByRole('navigation', { name: 'Library navigation' })).toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: 'Primary' })).toBeNull();
  });

  it('lists saved searches in Albums, after the albums', async () => {
    const preferences = preferencesFactory.build({ sharedLinks: { enabled: true, sidebarWeb: true } } as never);
    authManager.setPreferences({ ...preferences, albums: { ...preferences.albums, pinned: ['album-1'] } });
    serve({
      roots: [{ album: { id: 'album-1', albumName: 'Porto', kind: AlbumKind.Album }, children: [] }],
    } as never);
    sdkMock.getMyPreferences.mockResolvedValue({
      savedSearches: [{ name: 'Lisbon', query: { ...emptyDiscoveryQuery(), filter: { city: { eq: 'Lisbon' } } } }],
      revision: 'r1',
    } as never);
    await savedSearchesStore.load(true); // a shared singleton
    render(LibraryRail);
    const albums = screen.getByRole('button', { name: 'Albums' }).getAttribute('aria-controls')!;
    const section = within(document.querySelector<HTMLElement>(`#${albums}`)!);
    await section.findAllByRole('link', { name: 'Porto' });
    await section.findByRole('link', { name: 'Lisbon' });
    const names = section.getAllByRole('link').map((link) => link.textContent?.trim());
    expect(names).toEqual(['Porto', 'All albums', 'Porto', 'Lisbon']);
    sdkMock.getMyPreferences.mockResolvedValue({ savedSearches: [], revision: 'r2' } as never);
    await savedSearchesStore.load(true);
  });

  // FL-146 (owner decision 2026-09-27): what the prototype rail shows is on by default.
  const prototypeDefaults = {
    folders: { enabled: true, sidebarWeb: true },
    memories: { enabled: true, duration: 5, sidebarWeb: true },
    people: { enabled: true, sidebarWeb: true },
    recentlyAdded: { sidebarWeb: true },
    sharedLinks: { enabled: true, sidebarWeb: true },
    tags: { enabled: true, sidebarWeb: true },
  };

  it("shows every LibraryRail.jsx destination with the server's default preferences", () => {
    authManager.setPreferences(preferencesFactory.build(prototypeDefaults as never));
    render(LibraryRail);

    for (const name of [
      'Recently added',
      'People & pets',
      'Places & map',
      'Memories',
      'Tags',
      'Folders',
      'All shared',
      'Shared links',
    ]) {
      expect(screen.getByRole('link', { name }), name).toBeInTheDocument();
    }
  });

  it('keeps People & pets while either is in the sidebar, and opens People', () => {
    authManager.setPreferences(
      preferencesFactory.build({ ...prototypeDefaults, pets: { sidebarWeb: false } } as never),
    );
    render(LibraryRail);

    expect(screen.queryByRole('link', { name: 'Pets' })).toBeNull();
    expect(screen.getByRole('link', { name: 'People & pets' })).toHaveAttribute('href', Route.people());
  });

  it('leaves out Recently added, Tags and Folders when the account or an administrator hid them', () => {
    authManager.setPreferences(
      preferencesFactory.build({
        ...prototypeDefaults,
        recentlyAdded: { sidebarWeb: false },
        tags: { enabled: true, sidebarWeb: false },
        folders: { enabled: false, sidebarWeb: true },
      } as never),
    );
    render(LibraryRail);

    expect(screen.queryByRole('link', { name: 'Recently added' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Tags' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Folders' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Favorites' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'People & pets' })).toBeInTheDocument();
  });

  it('folds a section from its heading and remembers it on this device', async () => {
    render(LibraryRail);
    const explore = screen.getByRole('button', { name: 'Explore' });
    expect(screen.getByRole('link', { name: 'Places & map' })).toBeVisible();

    await fireEvent.click(explore);

    expect(explore).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('link', { name: 'Places & map' })).toBeNull();
    expect(JSON.parse(localStorage.getItem(RAIL_CLOSED_SECTIONS_KEY) ?? '[]')).toEqual(['explore']);
  });

  it('opens a section folded on an earlier visit closed', () => {
    localStorage.setItem(RAIL_CLOSED_SECTIONS_KEY, JSON.stringify(['albums']));
    render(LibraryRail);

    expect(screen.getByRole('button', { name: 'Albums' })).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('link', { name: 'All albums' })).toBeNull();
  });

  it('offers New album and New shared space as requests to the Albums page', () => {
    render(LibraryRail);

    expect(screen.getByRole('link', { name: 'New album' })).toHaveAttribute('href', Route.newAlbum({ kind: 'album' }));
    expect(screen.getByRole('link', { name: 'New shared space' })).toHaveAttribute(
      'href',
      Route.newAlbum({ kind: 'space' }),
    );
    // All albums itself never carries the request, so opening it cannot replay one.
    expect(screen.getByRole('link', { name: 'All albums' })).toHaveAttribute('href', Route.albums());
  });

  it('opens Library care at the Library care hub, for an account that added it (FL-2069)', () => {
    sidebar({ libraryCare: true });
    render(LibraryRail);

    expect(screen.getByRole('link', { name: 'Library care' })).toHaveAttribute('href', Route.libraryCare());
  });

  it('shows every section in the icon-only rail, whatever was folded', () => {
    localStorage.setItem(RAIL_CLOSED_SECTIONS_KEY, JSON.stringify(['explore', 'albums']));
    sidebarCollapsed.set(true);
    const { container } = render(LibraryRail);

    // No headings to reopen a section from, so nothing stays folded.
    expect(container.querySelectorAll('.fl-heading-toggle')).toHaveLength(0);
    const rail = within(container as HTMLElement);
    expect(rail.getByRole('link', { name: 'Places & map' })).toBeInTheDocument();
    expect(rail.getByRole('link', { name: 'All albums' })).toBeInTheDocument();
  });

  it('heads the rail with "Library" and the double-chevron collapse toggle', async () => {
    const { container } = render(LibraryRail);
    const toggle = screen.getByRole('button', { name: 'Collapse navigation' });

    expect(toggle.parentElement?.querySelector('.fl-rail-title')).toHaveTextContent('Library');
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await fireEvent.click(toggle);
    expect(screen.getByRole('button', { name: 'Expand navigation' })).toHaveAttribute('aria-expanded', 'false');
    // The icon-only rail has no room for the label.
    await waitFor(() => expect(container.querySelector('.fl-rail-title')).toBeNull());
  });

  it('keeps Trash, Settings and Support in the footer, after the list that scrolls', () => {
    const { container } = render(LibraryRail);
    const list = container.querySelector<HTMLElement>('.fl-sidebar-list')!;
    const footer = container.querySelector<HTMLElement>('.fl-rail-footer')!;

    expect(
      within(footer)
        .getAllByRole('link')
        .map((link) => link.textContent?.trim()),
    ).toEqual(['Trash', 'Settings', 'Support Frameleaf']);
    expect(list).not.toContainElement(footer);
    expect(within(list).queryByRole('link', { name: 'Settings' })).toBeNull();
    // Reading and tab order stay list first, footer last.
    expect(list.compareDocumentPosition(footer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('has no support entry once the server or the person has a licence (FL-2069)', () => {
    authManager.isPurchased = true;
    const { container } = render(LibraryRail);
    const footer = container.querySelector<HTMLElement>('.fl-rail-footer')!;

    expect(within(footer).queryByRole('link', { name: /support/i })).toBeNull();
    expect(within(footer).getByRole('link', { name: 'Settings' })).toBeInTheDocument();
  });

  it('counts what Library care found on Settings, unless Library care is in the sidebar (FL-2069)', async () => {
    authManager.setUser(userAdminFactory.build({ isAdmin: true }));
    sdkMock.getIntegrityOverview.mockResolvedValue({ missing: 1, damaged: 2, stray: 0 } as never);
    careAttention.set(0);
    const { unmount } = render(LibraryRail);
    careAttention.set(3);
    expect(
      await screen.findByRole('link', { name: /Settings.*Library care: 3 things need a look/ }),
    ).toBeInTheDocument();
    unmount();

    sidebar({ libraryCare: true });
    render(LibraryRail);
    expect(screen.getByRole('link', { name: 'Settings' })).toBeInTheDocument();
  });

  it('reads the count on Settings again once the session’s access changed (FL-2069)', async () => {
    authManager.setUser(userAdminFactory.build({ isAdmin: true }));
    sidebar({});
    sdkMock.getIntegrityOverview.mockResolvedValue({ missing: 1, damaged: 2, stray: 0 } as never);
    careAttention.set(5);
    render(LibraryRail);
    await screen.findByRole('link', { name: /Settings.*Library care: 5 things/ });
    eventManager.emit('SessionLocked');
    expect(await screen.findByRole('link', { name: /Settings.*Library care: 3 things/ })).toBeInTheDocument();
  });

  it('counts only missing originals on Settings, not XMP files or previews (FL-2465)', async () => {
    authManager.setUser(userAdminFactory.build({ isAdmin: true }));
    sidebar({});
    sdkMock.getIntegrityOverview.mockResolvedValue({
      missing: 9,
      missingKinds: { originals: 1, sidecars: 3, remakeable: 5 },
      damaged: 2,
      unreadable: 0,
      stray: 1,
    } as never);
    careAttention.set(5);
    render(LibraryRail);
    eventManager.emit('SessionLocked');
    expect(await screen.findByRole('link', { name: /Settings.*Library care: 4 things/ })).toBeInTheDocument();
  });

  it('lists the spaces in Shared, as many as the account chose and always the open one (FL-2069)', async () => {
    const space = (id: string) => ({
      album: albumFactory.build({ id, albumName: `Space ${id}`, kind: AlbumKind.Space, parentId: null }),
      children: [],
    });
    serve({ roots: ['1', '2', '3', '4', '5', '6', '7'].map((id) => space(id)) });
    app.page.url = new URL('http://localhost/albums/7');
    const { unmount } = render(LibraryRail);
    await screen.findByRole('link', { name: 'Space 1' });
    const spaces = () => screen.queryAllByRole('link', { name: /^Space / }).map((link) => link.textContent?.trim());
    expect(spaces()).toEqual(['Space 1', 'Space 2', 'Space 3', 'Space 4', 'Space 5', 'Space 7']);
    unmount();

    sidebar({ sharedSpaces: false });
    render(LibraryRail);
    expect(spaces()).toEqual([]);
    expect(screen.getByRole('link', { name: 'All shared' })).toBeInTheDocument();
  });

  it('lists no partner library under Shared spaces, and no "All shared spaces" entry', async () => {
    render(LibraryRail);

    await screen.findByRole('link', { name: 'All shared' });
    expect(screen.queryByRole('link', { name: /’s library$/ })).toBeNull();
    expect(sdkMock.getPartners).not.toHaveBeenCalled();
    expect(screen.queryByRole('link', { name: 'All shared spaces' })).toBeNull();
  });
});

/** Boards (FL-622, README points 1, 11, 13 and 22): the rail of the Design workspace. */
describe('LibraryRail in Boards', () => {
  const boardsTree = {
    roots: [
      {
        album: albumFactory.build({
          id: 'brand',
          albumName: 'Brand refresh',
          kind: AlbumKind.Album,
          assetCount: 7,
          color: 'teal',
          icon: null,
        }),
        children: [
          {
            album: albumFactory.build({
              id: 'mood',
              albumName: 'Moodboard',
              kind: AlbumKind.Album,
              parentId: 'brand',
              assetCount: 4,
              color: null,
              icon: null,
            }),
            children: [],
          },
        ],
      },
    ],
  };

  beforeEach(() => {
    app.page.url = new URL('http://localhost/pro');
    serve(boardsTree as never);
  });

  afterEach(async () => {
    sdkMock.getMyPreferences.mockResolvedValue({ savedSearches: [], revision: 'r9' } as never);
    await savedSearchesStore.load(true);
  });

  it('is titled Boards with a Free badge and lists All items, Images, Videos, Links and Unfiled with counts', async () => {
    sdkMock.searchLibraryItems.mockImplementation((({
      libraryItemSearchDto,
    }: {
      libraryItemSearchDto: { kinds?: string[] };
    }) =>
      Promise.resolve({
        count: libraryItemSearchDto.kinds?.includes('bookmark') ? 2 : 9,
        countCapped: false,
        items: [],
        nextCursor: null,
      })) as never);
    render(LibraryRail);

    expect(document.querySelector('.fl-boards-title')).toHaveTextContent(/^Boards\s*Free$/);
    expect(screen.queryByRole('button', { name: 'Albums' })).toBeNull();
    const items = within(screen.getByRole('navigation', { name: 'Boards items' }));
    const links = items.getAllByRole('link');
    expect(links.map((link) => link.querySelector('.fl-label')?.textContent)).toEqual([
      'All items',
      'Images',
      'Videos',
      'Links',
      'Unfiled',
    ]);
    expect(links[0]).toHaveAttribute('aria-current', 'page');
    expect(new URL(links[3].getAttribute('href')!, 'http://localhost').searchParams.get('kinds')).toBe('bookmark');
    await waitFor(() => expect(links[3]).toHaveTextContent('2'));
    expect(links[1]).toHaveTextContent('9');
    expect(sdkMock.searchLibraryItems).toHaveBeenCalledWith({
      libraryItemSearchDto: { filter: { libraryScope: LibraryViewScope.Design }, limit: 1, kinds: ['bookmark'] },
    });
  });

  /** What today's sidebar says that 2.0's leaves to another place. */
  const ELSEWHERE: Record<string, string> = {
    free: 'the page’s title in the sidebar is gone; that Boards costs nothing is still said by the first row',
    items: 'the row Boards, or All Items',
    boards: 'the phone menu’s row for where you are already: the list right below it is Boards',
    'boards items': 'the same rows, in the list called Boards areas',
    'import from eagle…': 'Add on the page',
    home: 'the row Creators, or All Creators',
  };
  it.each(['/pro', '/pro?area=creators'])(
    'says and offers on %s in 2.0 all that it does today (FL-2493)',
    async (path) => {
      app.page.url = new URL(`http://localhost${path}`);
      sdkMock.getMyPreferences.mockResolvedValue({
        savedSearches: [
          { name: 'my films', query: { version: 1, filter: { libraryScope: 'design', type: { eq: 'VIDEO' } } } },
        ],
        revision: 'r1',
      } as never);
      await savedSearchesStore.load(true);
      sdkMock.getMediaCapabilities.mockResolvedValue({ available: true, authentication: [], reason: null } as never);
      sdkMock.getMediaConnections.mockResolvedValue({ connections: [] } as never);
      sdkMock.getMediaCreators.mockResolvedValue({
        creators: [
          creatorFixture({ name: 'mara ellis', newCount: 2 }),
          creatorFixture({ id: 'other', name: 'Kiln & co', parentAlbumId: 'brand' }),
        ],
      });
      creatorsStore.reset();
      await creatorsStore.ensure();
      sdkMock.getBoardsLibrary.mockResolvedValue({
        collections: [],
        creators: [],
        allCreators: false,
        updating: false,
      });
      sdkMock.getPartners.mockResolvedValue([]);
      authManager.setPreferences(preferencesFactory.build());
      sdkMock.updateMyPreferences.mockImplementation((({ userPreferencesUpdateDto }: never) =>
        Promise.resolve({ ...authManager.preferences, ...(userPreferencesUpdateDto as object) })) as never);
      const said: Set<string>[] = [];
      for (const choice of [
        { design: LookDesign.Classic },
        { design: LookDesign.V2, view: LookView.Everyday },
        { design: LookDesign.V2, view: LookView.Advanced },
      ]) {
        await look.set(choice);
        await boards2.load();
        expect(!!boards2.parts).toBe(choice.design === LookDesign.V2);
        const { container, unmount } = render(LibraryRail);
        await screen.findAllByText('Brand refresh');
        const rail = container.querySelector('.fl-rail')!.parentElement!;
        const found = new Set<string>();
        for (const element of rail.querySelectorAll('*')) {
          const own = [...element.childNodes].filter((node) => node.nodeType === Node.TEXT_NODE);
          for (const text of [
            ...own.map((node) => node.textContent),
            ...['aria-label', 'title', 'placeholder'].map((name) => element.getAttribute(name)),
          ]) {
            if (text && /[a-z]/i.test(text)) {
              found.add(text.trim().toLowerCase());
            }
          }
        }
        said.push(found);
        // Names people typed are never changed.
        expect(rail).toHaveTextContent(path === '/pro' ? 'my films' : 'mara ellis');
        unmount();
      }
      await look.set({ design: LookDesign.Classic });
      creatorsStore.reset();
      const [today, everyday, advanced] = said;
      expect(today.size).toBeGreaterThan(8);
      const kinds = new Set(['all items', 'images', 'videos', 'links']);
      // Everyday has the kinds in Filter.
      expect(
        [...today].filter((text) => !everyday.has(text) && !Object.hasOwn(ELSEWHERE, text) && !kinds.has(text)),
      ).toEqual([]);
      expect([...today].filter((text) => !advanced.has(text) && !Object.hasOwn(ELSEWHERE, text))).toEqual([]);
    },
  );

  describe('in 2.0 (FL-2493)', () => {
    const films = { version: 1, filter: { libraryScope: 'design', type: { eq: 'VIDEO' } } };
    beforeEach(async () => {
      sdkMock.getMyPreferences.mockResolvedValue({
        savedSearches: [{ name: 'my films', query: films }],
        revision: 'r1',
      } as never);
      await savedSearchesStore.load(true);
      authManager.setPreferences(preferencesFactory.build());
      sdkMock.updateMyPreferences.mockImplementation((({ userPreferencesUpdateDto }: never) =>
        Promise.resolve({ ...authManager.preferences, ...(userPreferencesUpdateDto as object) })) as never);
      await look.set({ design: LookDesign.V2, view: LookView.Advanced });
      await boards2.load();
    });
    afterEach(async () => {
      await look.set({ design: LookDesign.Classic });
    });
    const lit = (container: HTMLElement) =>
      [...container.querySelectorAll(':scope [aria-current="page"] .fl-label')].map((label) => label.textContent);

    it('lights only one row: Videos, or the smart collection with the same address once that is opened', async () => {
      app.page.url = new URL(discoveryUrl(films as never), 'http://localhost');
      const { container } = render(LibraryRail);
      const smart = await screen.findByRole('link', { name: 'my films' });
      expect(lit(container)).toEqual(['Videos']);
      await fireEvent.click(smart);
      await waitFor(() => expect(lit(container)).toEqual(['my films']));
      await fireEvent.click(screen.getByRole('link', { name: /^Videos/ }));
      await waitFor(() => expect(lit(container)).toEqual(['Videos']));
    });

    it('gives a smart collection a button for its menu, for touch', async () => {
      render(LibraryRail);
      await fireEvent.click(await screen.findByRole('button', { name: 'Actions for my films' }));
      expect(await screen.findByRole('menuitem', { name: /Rename/ })).toBeInTheDocument();
    });

    it('says so when a deleted smart collection could not be put back', async () => {
      const warned = vi.spyOn(toastManager, 'warning').mockReturnValue(undefined as never);
      const restored = vi.spyOn(savedSearchesStore, 'restore').mockResolvedValue(false);
      const show = vi.spyOn(toastManager, 'show').mockReturnValue(undefined as never);
      const removed = vi.spyOn(savedSearchesStore, 'remove').mockResolvedValue(true);
      render(LibraryRail);
      await fireEvent.click(await screen.findByRole('button', { name: 'Actions for my films' }));
      await fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete' }));
      await waitFor(() => expect(show).toHaveBeenCalled());
      const [toast] = show.mock.lastCall as unknown as [{ button: { onclick: () => unknown } }];
      await toast.button.onclick();
      await waitFor(() => expect(warned).toHaveBeenCalledExactlyOnceWith('That couldn’t be changed. Try again.'));
      for (const spy of [warned, restored, removed, show]) {
        spy.mockRestore();
      }
    });

    it('lights one icon on every page of Creators, folded', async () => {
      sidebarCollapsed.set(true);
      for (const view of ['', '&view=subscriptions', '&view=downloads']) {
        app.page.url = new URL(`http://localhost/pro?area=creators${view}`);
        const { container, unmount } = render(LibraryRail);
        await screen.findByRole('button', { name: 'Connected sites' });
        expect(container.querySelectorAll(':scope nav [aria-current="page"]'), view).toHaveLength(1);
        unmount();
      }
    });

    it('lights one icon on Boards, folded (FL-2559)', async () => {
      sidebarCollapsed.set(true);
      app.page.url = new URL('http://localhost/pro');
      const { container } = render(LibraryRail);
      await vi.waitFor(() =>
        expect(container.querySelectorAll(':scope .fl-rail [aria-current="page"]')).toHaveLength(1),
      );
    });

    it('keeps Connected sites in the sidebar folded to icons', async () => {
      app.page.url = new URL('http://localhost/pro?area=creators');
      sidebarCollapsed.set(true);
      render(LibraryRail);
      expect(await screen.findByRole('button', { name: 'Connected sites' })).toBeInTheDocument();
    });
  });

  it('marks Links current from the kinds parameter', () => {
    app.page.url = new URL('http://localhost/pro?kinds=bookmark');
    render(LibraryRail);
    const items = within(screen.getByRole('navigation', { name: 'Boards items' }));
    expect(items.getByRole('link', { name: /^Links/ })).toHaveAttribute('aria-current', 'page');
    expect(items.getByRole('link', { name: /^All items/ })).not.toHaveAttribute('aria-current');
  });

  it('shows collections as a nested tree with their own colour, counts and a "+" for a new one', async () => {
    albumTreeDropdown.set(true);
    render(LibraryRail);
    const brand = await screen.findByRole('link', { name: /^Brand refresh/ });
    expect(brand).toHaveTextContent('7');
    expect(brand.querySelector('[data-color="teal"]')).not.toBeNull();
    expect(await screen.findByRole('link', { name: /^Moodboard/ })).toHaveTextContent('4');
    const toggle = screen.getByRole('button', { name: /Brand refresh/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await fireEvent.click(toggle);
    await waitFor(() => expect(screen.queryByRole('link', { name: /^Moodboard/ })).toBeNull());
    // "+" opens New collection over Boards (prototype `NewCollectionDialog`); you stay where you are.
    await fireEvent.click(screen.getByRole('button', { name: 'New collection' }));
    expect(boardsCollectionUi.request).toEqual({ parentId: null });
    boardsCollectionUi.close();
  });

  it('updates a collection count once a link is saved into it, without a reload (FL-2323)', async () => {
    render(LibraryRail);
    const brand = await screen.findByRole('link', { name: /^Brand refresh/ });
    expect(brand).toHaveTextContent('7');
    const [root] = boardsTree.roots;
    serve({ roots: [{ ...root, album: { ...root.album, bookmarkCount: 1 } }] } as never);
    eventManager.emit('BookmarksChange');
    // read once saving goes quiet, about a second later
    await waitFor(() => expect(screen.getByRole('link', { name: /^Brand refresh/ })).toHaveTextContent('8'), {
      timeout: 3000,
    });
  });

  it('lists smart collections saved in Boards, and leaves out searches saved in the Library', async () => {
    sdkMock.getMyPreferences.mockResolvedValue({
      savedSearches: [
        {
          name: 'Teal and blue',
          query: {
            ...emptyDiscoveryQuery(),
            filter: { libraryScope: LibraryViewScope.Design, color: { hex: '#3d7f8f' } },
          },
        },
        { name: 'Lisbon', query: { ...emptyDiscoveryQuery(), filter: { city: { eq: 'Lisbon' } } } },
      ],
      revision: 'r3',
    } as never);
    await savedSearchesStore.load(true);
    render(LibraryRail);
    const smart = within(await screen.findByRole('navigation', { name: 'Smart collections' }));
    const link = smart.getByRole('link', { name: 'Teal and blue' });
    expect(new URL(link.getAttribute('href')!, 'http://localhost').pathname).toBe('/pro');
    expect(smart.queryByRole('link', { name: 'Lisbon' })).toBeNull();
  });

  it('opens "Get the browser extension" with its three steps', async () => {
    HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
      this.open = true;
    };
    render(LibraryRail);
    await fireEvent.click(screen.getByRole('button', { name: 'Get the browser extension' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Save to Frameleaf from your browser' }));
    expect(dialog.getByText('Add the extension')).toBeInTheDocument();
    expect(dialog.getByText('For Chrome and Edge. Free.')).toBeInTheDocument();
    // FL-655: sign in with your Frameleaf account; a key is only the fallback
    expect(dialog.getByText('Sign in with your Frameleaf account')).toBeInTheDocument();
    expect(
      dialog.getByText(
        'In the extension, choose this server and press Sign in, then Allow. It can only save things and list your collections and tags. It can’t see your photos.',
      ),
    ).toBeInTheDocument();
    expect(dialog.getByText('Start saving')).toBeInTheDocument();
    const key = dialog.getByRole('link', { name: 'Browser can’t sign in? Use a key instead' });
    expect(key.getAttribute('href')).toContain('section=api-keys');
    expect(dialog.queryByText('Paste it into the extension')).toBeNull();
    expect(dialog.queryByRole('link', { name: 'Make a browser key' })).toBeNull();
  });

  it('offers Boards’ two areas as tabs, with Items current', () => {
    render(LibraryRail);
    const areas = within(screen.getByRole('navigation', { name: 'Boards areas' }));
    expect(areas.getByRole('link', { name: 'Items' })).toHaveAttribute('aria-current', 'page');
    const creators = areas.getByRole('link', { name: 'Creators' });
    expect(creators).toHaveAttribute('href', '/pro?area=creators');
    expect(creators).not.toHaveAttribute('aria-current');
    expect(sdkMock.getMediaCreators).not.toHaveBeenCalled();
  });

  it('lists creators by folder in the Creators area, with what is new and who needs a sign-in (FL-1448)', async () => {
    const creator = (id: string, name: string, change: object = {}) =>
      ({ ...creatorFixture({ id, name, parentAlbumId: null }), ...change }) as never;
    creatorsStore.reset();
    app.page.url = new URL('http://localhost/pro?area=creators&creator=valley');
    sdkMock.getMediaCapabilities.mockResolvedValue({ available: true, authentication: [], reason: null } as never);
    sdkMock.getMediaConnections.mockResolvedValue({
      connections: [{ id: 'c', status: MediaConnectionStatus.Connected, domains: ['bsky.app'] }],
    } as never);
    sdkMock.getAllAlbums.mockResolvedValue([]);
    sdkMock.getMediaCreators.mockResolvedValue({
      creators: [
        creator('mara', 'Mara Ellis', { parentAlbumId: 'brand', newCount: 3 }),
        creator('north', 'North Timber', {
          parentAlbumId: 'brand',
          provider: 'twitter',
          subscription: { ...creatorFixture().subscription, status: MediaSubscriptionState.Attention },
        }),
        creator('valley', 'Valley Light', { provider: 'pinterest' }),
        creator('ridge', 'Ridgeline Films', { following: false, subscription: null }),
      ],
    });
    render(LibraryRail);

    const areas = within(screen.getByRole('navigation', { name: 'Boards areas' }));
    expect(areas.getByRole('link', { name: 'Creators' })).toHaveAttribute('aria-current', 'page');
    expect(areas.getByRole('link', { name: 'Items' })).not.toHaveAttribute('aria-current');
    expect(screen.queryByRole('navigation', { name: 'Boards items' })).toBeNull();

    const folder = within(await screen.findByRole('navigation', { name: 'Brand refresh' }));
    expect(folder.getByRole('link', { name: /Mara Ellis/ })).toHaveTextContent('3 new');
    expect(folder.getByRole('link', { name: /North Timber/ })).toHaveTextContent('Needs you');
    const loose = within(screen.getByRole('navigation', { name: 'Not in a folder' }));
    const valley = loose.getByRole('link', { name: /Valley Light/ });
    expect(valley).toHaveAttribute('href', '/pro?area=creators&creator=valley');
    expect(valley).toHaveAttribute('aria-current', 'page');
    expect(loose.getByRole('link', { name: /Ridgeline Films/ })).toBeInTheDocument();

    const top = within(screen.getByRole('navigation', { name: 'Creators' }));
    expect(top.getByRole('link', { name: /Home/ })).toHaveTextContent('3 new');
    // Three are followed; Ridgeline Films was only saved from.
    expect(top.getByRole('link', { name: /Subscriptions/ })).toHaveTextContent('3');
    expect(top.getByRole('link', { name: /Subscriptions/ })).toHaveAttribute(
      'href',
      '/pro?area=creators&view=subscriptions',
    );

    creatorsStore.focusAdd = 0;
    const add = screen.getByRole('link', { name: 'Add from the web…' });
    expect(add).toHaveAttribute('href', '/pro?area=creators');
    add.addEventListener('click', (event) => event.preventDefault());
    await fireEvent.click(add);
    expect(creatorsStore.focusAdd).toBe(1);
    await fireEvent.click(await screen.findByRole('button', { name: /Connected sites/ }));
    expect(creatorsStore.connectionsOpen).toBe(true);
    creatorsStore.reset();
  });

  it('turns the drawer into the "Collections and filters" sheet only in Boards', () => {
    const { unmount } = render(LibraryRail);
    expect(document.documentElement).toHaveAttribute('data-fl-boards-rail');
    expect(screen.getByRole('heading', { name: 'Collections and filters' })).toBeInTheDocument();
    unmount();
    expect(document.documentElement).not.toHaveAttribute('data-fl-boards-rail');
    app.page.url = new URL('http://localhost/photos');
    render(LibraryRail);
    expect(document.documentElement).not.toHaveAttribute('data-fl-boards-rail');
  });
});

describe('LibraryRail pinned and recent albums (FL-1836)', () => {
  const album = (id: string, albumName: string) => ({
    album: albumFactory.build({ id, albumName, kind: AlbumKind.Album, parentId: null }),
    children: [],
  });
  const names = (links: HTMLElement[]) => links.map((link) => link.textContent?.trim());
  const pinnedRows = () =>
    names(
      albumsSection()
        .queryAllByRole('link')
        .filter((link) => link.dataset.pinned !== undefined),
    );
  /** The row above the tree (Pinned or Recent), not the album's own row in it. */
  const shortcut = async (name: string) =>
    (await albumsSection().findAllByRole('link', { name })).find((link) => !link.closest('.fl-tree'))!;
  const saved = (pinned: string[], pinnedCustomOrder: boolean) => {
    const preferences = preferencesFactory.build();
    return { ...preferences, albums: { ...preferences.albums, pinned, pinnedCustomOrder } };
  };

  beforeEach(() => {
    serve({
      roots: [
        album('t10', 'Trip 10'),
        album('t2', 'Trip 2'),
        album('beach', 'beach'),
        album('other', 'Other'),
        album('more', 'More'),
      ],
    });
  });

  // The tree went missing when Pinned and Recent arrived (FL-1836); the owner wants both.
  const treeRows = () =>
    names(within(albumsSection().getByRole('group', { name: 'Your albums' })).queryAllByRole('link'));

  it('lists the first ten albums and the open one, and every one when asked (FL-2069)', async () => {
    serve({ roots: Array.from({ length: 14 }, (_, index) => album(`a${index}`, `Album ${index}`)) });
    app.page.url = new URL('http://localhost/albums/a13');
    const { unmount } = render(LibraryRail);
    await albumsSection().findByRole('link', { name: 'Album 0' });
    expect(treeRows()).toHaveLength(11);
    expect(treeRows().at(-1)).toBe('Album 13');
    await fireEvent.click(screen.getByRole('button', { name: 'Show all 14' }));
    expect(treeRows()).toHaveLength(14);
    await fireEvent.click(screen.getByRole('button', { name: 'Show fewer' }));
    expect(treeRows()).toHaveLength(11);
    unmount();

    sidebar({ albumsCount: -1 });
    const all = render(LibraryRail);
    expect(treeRows()).toHaveLength(14);
    expect(screen.queryByRole('button', { name: /^Show / })).toBeNull();
    all.unmount();

    sidebar({ albumsCount: 0 });
    render(LibraryRail);
    expect(screen.queryByRole('group', { name: 'Your albums' })).toBeNull();
    expect(albumsSection().getByRole('link', { name: 'All albums' })).toBeInTheDocument();
  });

  it('keeps an album listed and focused when a move takes it past the first ten (FL-2069)', async () => {
    const me = authManager.user;
    const owned = (id: string) => ({
      album: albumFactory.build({
        id,
        albumName: id,
        kind: AlbumKind.Album,
        parentId: null,
        albumUsers: [{ user: me, role: AlbumUserRole.Owner }],
      } as never),
      children: [],
    });
    const ids = Array.from({ length: 12 }, (_, index) => `Album ${index}`);
    serve({ roots: ids.map((id) => owned(id)) });
    sdkMock.updateAlbumInfo.mockImplementation(({ id }) => Promise.resolve(owned(id).album));
    sdkMock.setAlbumOrder.mockImplementation(() => {
      serve({ roots: [...ids.slice(0, 9), 'Album 10', 'Album 9', 'Album 11'].map((id) => owned(id)) });
      return Promise.resolve(undefined as never);
    });
    render(LibraryRail);
    await fireEvent.keyDown(await albumsSection().findByRole('link', { name: 'Album 9' }), {
      key: 'ArrowDown',
      altKey: true,
    });

    await waitFor(() => expect(treeRows().slice(-2)).toEqual(['Album 10', 'Album 9']));
    await waitFor(() => expect(albumsSection().getByRole('link', { name: 'Album 9' })).toHaveFocus());
  });

  it('keeps the album tree under All albums, nested, below Pinned and Recent', async () => {
    serve({
      roots: [
        {
          album: albumFactory.build({ id: 'trips', albumName: 'Trips', kind: AlbumKind.Collection }),
          children: [{ album: albumFactory.build({ id: 't2', albumName: 'Trip 2', parentId: 'trips' }), children: [] }],
        },
        album('other', 'Other'),
      ],
    });
    pin(['t2']);
    render(LibraryRail);
    await waitFor(() => expect(pinnedRows()).toEqual(['Trip 2']));

    expect(treeRows()).toEqual(['Trips', 'Other']);
    await fireEvent.click(screen.getByRole('button', { name: 'Expand Trips' }));
    expect(treeRows()).toEqual(['Trips', 'Trip 2', 'Other']);
    // All albums heads the tree, after the pins
    expect(names(albumsSection().getAllByRole('link')).slice(0, 3)).toEqual(['Trip 2', 'All albums', 'Trips']);
    const other = within(albumsSection().getByRole('group', { name: 'Your albums' })).getByRole('link', {
      name: 'Other',
    });
    expect(other).toHaveAttribute('draggable', 'true');
  });

  it('adds photos dropped on an album in the tree to it', async () => {
    sdkMock.addAssetsToAlbum.mockResolvedValue([{ id: 'photo-1', success: true }] as never);
    const undo = providePhotoSelection(() => []);
    startPhotoDrag(new Event('dragstart') as DragEvent, 'photo-1');
    render(LibraryRail);
    const other = await albumsSection().findByRole('link', { name: 'Other' });
    expect(other.closest('.fl-tree')).not.toBeNull();
    await fireEvent.dragOver(other);
    expect(other).toHaveClass('fl-photo-drop');
    await fireEvent.drop(other);
    await waitFor(() =>
      expect(sdkMock.addAssetsToAlbum).toHaveBeenCalledWith({ id: 'other', bulkIdsDto: { ids: ['photo-1'] } }),
    );
    undo();
  });

  it('opens a pinned album to the albums inside it, in its pinned row', async () => {
    serve({
      roots: [
        {
          album: albumFactory.build({ id: 'trips', albumName: 'Trips', kind: AlbumKind.Album }),
          children: [{ album: albumFactory.build({ id: 't2', albumName: 'Trip 2', parentId: 'trips' }), children: [] }],
        },
      ],
    });
    pin(['trips']);
    render(LibraryRail);
    await waitFor(() => expect(pinnedRows()).toEqual(['Trips']));
    const pinned = within(document.querySelector<HTMLElement>('[data-rail-zone="pin:trips"]')!);

    expect(pinned.queryByRole('link', { name: 'Trip 2' })).toBeNull();
    await fireEvent.click(pinned.getByRole('button', { name: 'Expand Trips' }));
    const inside = pinned.getByRole('link', { name: 'Trip 2' });
    // its row in the tree stays as it was
    expect(treeRows()).toEqual(['Trips']);
    expect(inside).toHaveAttribute('href', Route.viewAlbum({ id: 't2' }));
    // the album inside moves like any album; the pinned row itself reorders the pins
    expect(inside).toHaveAttribute('draggable', 'true');
    expect(inside.dataset.pinned).toBeUndefined();
  });

  it('renames an album in the row its menu was opened on, even when its tree row is folded away', async () => {
    serve({
      roots: [
        {
          album: albumFactory.build({ id: 'trips', albumName: 'Trips', kind: AlbumKind.Collection }),
          children: [{ album: albumFactory.build({ id: 't2', albumName: 'Trip 2', parentId: 'trips' }), children: [] }],
        },
      ],
    });
    pin(['t2']);
    render(LibraryRail);
    await fireEvent.contextMenu(await shortcut('Trip 2'), { clientX: 20, clientY: 20 });
    await fireEvent.click(
      within(await screen.findByRole('menu', { name: 'Actions for Trip 2' })).getByRole('menuitem', { name: 'Rename' }),
    );
    const fields = await screen.findAllByRole('textbox', { name: 'New name for Trip 2' });
    expect(fields).toHaveLength(1);
    expect(fields[0].closest('[data-rail-zone]')).toHaveAttribute('data-rail-zone', 'pin:t2');
    expect(document.activeElement).toBe(fields[0]);
  });

  it('puts the cursor back on the tree row after a rename there, not on the pinned copy', async () => {
    pin(['other']);
    render(LibraryRail);
    await shortcut('Other');
    const row = () =>
      within(albumsSection().getByRole('group', { name: 'Your albums' })).getByRole('link', { name: 'Other' });
    await fireEvent.contextMenu(row(), { clientX: 20, clientY: 20 });
    await fireEvent.click(
      within(await screen.findByRole('menu', { name: 'Actions for Other' })).getByRole('menuitem', { name: 'Rename' }),
    );
    await fireEvent.keyDown(await screen.findByRole('textbox', { name: 'New name for Other' }), { key: 'Escape' });
    await waitFor(() => expect(row()).toHaveFocus());
  });

  it('opens the album another was put inside with the keyboard, and keeps the cursor on the moved one', async () => {
    const owned = (id: string, parentId: string | null) =>
      albumFactory.build({
        id,
        albumName: id,
        kind: AlbumKind.Album,
        parentId,
        albumUsers: [{ user: authManager.user, role: AlbumUserRole.Owner }],
      } as never);
    serve({
      roots: [album('Hikes', 'Hikes'), album('Summer', 'Summer')].map(({ album: { id } }) => ({
        album: owned(id, null),
        children: [],
      })),
    });
    sdkMock.updateAlbumInfo.mockImplementation(() => {
      // the server now holds Summer inside Hikes
      serve({
        roots: [{ album: owned('Hikes', null), children: [{ album: owned('Summer', 'Hikes'), children: [] }] }],
      });
      return Promise.resolve(owned('Summer', 'Hikes'));
    });
    sdkMock.setAlbumOrder.mockResolvedValue(undefined as never);
    render(LibraryRail);
    await fireEvent.keyDown(await albumsSection().findByRole('link', { name: 'Summer' }), {
      key: 'ArrowRight',
      altKey: true,
    });
    await waitFor(() => expect(sdkMock.setAlbumOrder).toHaveBeenCalled());
    expect(await screen.findByRole('button', { name: 'Collapse Hikes' })).toBeInTheDocument();
    await waitFor(() => expect(albumsSection().getByRole('link', { name: 'Summer' })).toHaveFocus());
  });

  it('lists the pinned albums A to Z, numbers in order', async () => {
    pin(['t10', 't2', 'beach', 'gone']);
    render(LibraryRail);
    await shortcut('beach');

    expect(albumsSection().getByRole('heading', { level: 3, name: 'Pinned' })).toBeInTheDocument();
    expect(pinnedRows()).toEqual(['beach', 'Trip 2', 'Trip 10']);
    expect(albumsSection().getByRole('link', { name: 'All albums' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Sort A to Z' })).toBeNull();
    // nothing opened yet on this device
    expect(albumsSection().queryByRole('heading', { name: 'Recent' })).toBeNull();
  });

  it('keeps the order the person set, and Sort A to Z goes back to alphabetical', async () => {
    pin(['t10', 'beach', 't2'], true);
    sdkMock.updateMyPreferences.mockResolvedValue(saved(['t10', 'beach', 't2'], false));
    render(LibraryRail);
    await shortcut('beach');
    expect(pinnedRows()).toEqual(['Trip 10', 'beach', 'Trip 2']);

    await fireEvent.click(screen.getByRole('button', { name: 'Sort A to Z' }));
    expect(sdkMock.updateMyPreferences).toHaveBeenCalledWith({
      userPreferencesUpdateDto: { albums: { pinned: ['t10', 'beach', 't2'], pinnedCustomOrder: false } },
    });
    await waitFor(() => expect(pinnedRows()).toEqual(['beach', 'Trip 2', 'Trip 10']));
    expect(screen.queryByRole('button', { name: 'Sort A to Z' })).toBeNull();
  });

  it('moves a pinned album down with Alt and the down arrow, and keeps that order from then on', async () => {
    pin(['t10', 't2', 'beach']);
    sdkMock.updateMyPreferences.mockResolvedValue(saved(['t2', 'beach', 't10'], true));
    render(LibraryRail);
    const beach = await shortcut('beach');
    expect(beach).toHaveAttribute('draggable', 'true');

    await fireEvent.keyDown(beach, { key: 'ArrowDown', altKey: true });
    expect(sdkMock.updateMyPreferences).toHaveBeenCalledWith({
      userPreferencesUpdateDto: { albums: { pinned: ['t2', 'beach', 't10'], pinnedCustomOrder: true } },
    });
    await waitFor(() => expect(pinnedRows()).toEqual(['Trip 2', 'beach', 'Trip 10']));
    expect(await screen.findByRole('button', { name: 'Sort A to Z' })).toBeInTheDocument();
    expect(await shortcut('beach')).toHaveFocus();
    // the tree's own moves never run for a pinned album
    expect(sdkMock.setAlbumOrder).not.toHaveBeenCalled();
  });

  it('saves the order a drag leaves', async () => {
    pin(['t10', 't2', 'beach']);
    sdkMock.updateMyPreferences.mockResolvedValue(saved(['t10', 'beach', 't2'], true));
    render(LibraryRail);
    const trip10 = await shortcut('Trip 10');
    const beach = await shortcut('beach');

    await fireEvent.dragStart(trip10);
    await fireEvent.dragOver(beach);
    expect(pinnedRows()).toEqual(['Trip 10', 'beach', 'Trip 2']);
    await fireEvent.drop(beach);
    await fireEvent.dragEnd(trip10);
    expect(sdkMock.updateMyPreferences).toHaveBeenCalledWith({
      userPreferencesUpdateDto: { albums: { pinned: ['t10', 'beach', 't2'], pinnedCustomOrder: true } },
    });
    await waitFor(() => expect(pinnedRows()).toEqual(['Trip 10', 'beach', 'Trip 2']));
  });

  it('puts the order back when a drag is let go outside the list', async () => {
    pin(['t10', 't2', 'beach']);
    render(LibraryRail);
    const trip10 = await shortcut('Trip 10');
    await fireEvent.dragStart(trip10);
    await fireEvent.dragOver(await shortcut('beach'));
    await fireEvent.dragEnd(trip10);
    expect(pinnedRows()).toEqual(['beach', 'Trip 2', 'Trip 10']);
    expect(sdkMock.updateMyPreferences).not.toHaveBeenCalled();
  });

  it('lists up to five albums opened on this device under Recent, newest first, leaving out pinned ones', async () => {
    recentAlbumIds.set(['other', 'beach', 'gone', 'more', 't10', 't2']);
    pin(['beach']);
    render(LibraryRail);
    await shortcut('Other');

    const recent = albumsSection().getByRole('heading', { level: 3, name: 'Recent' });
    expect(recent).toBeInTheDocument();
    const rows = albumsSection()
      .getAllByRole('link')
      .filter((link) => link.compareDocumentPosition(recent) & Node.DOCUMENT_POSITION_PRECEDING)
      .filter((link) => !!link.dataset.albumId && !link.closest('.fl-tree'));
    expect(names(rows)).toEqual(['Other', 'More', 'Trip 10', 'Trip 2']);
    expect(rows[0]).toHaveAttribute('href', Route.viewAlbum({ id: 'other' }));
    expect(rows[0]).not.toHaveAttribute('draggable');
  });

  it('caps Recent at five', async () => {
    serve({
      roots: ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => album(id, `Album ${id}`)),
    });
    recentAlbumIds.set(['a', 'b', 'c', 'd', 'e', 'f']);
    render(LibraryRail);
    await shortcut('Album a');
    const recent = albumsSection()
      .getAllByRole('link', { name: /^Album / })
      .filter((link) => !link.closest('.fl-tree'));
    expect(names(recent)).toEqual(['Album a', 'Album b', 'Album c', 'Album d', 'Album e']);
    // nothing pinned: no Pinned sub-heading
    expect(albumsSection().queryByRole('heading', { name: 'Pinned' })).toBeNull();
  });

  it('shows neither Pinned nor Recent with nothing pinned or opened', async () => {
    render(LibraryRail);
    await waitFor(() => expect(sdkMock.getAlbumRail).toHaveBeenCalled());
    expect(
      albumsSection()
        .queryAllByRole('heading', { level: 3 })
        .map((heading) => heading.textContent),
    ).toEqual(['Your albums']);
    expect(albumsSection().getByRole('link', { name: 'All albums' })).toBeInTheDocument();
  });

  it('opens the album menu from a recent album too', async () => {
    recentAlbumIds.set(['other']);
    render(LibraryRail);
    await fireEvent.contextMenu(await shortcut('Other'), {
      clientX: 30,
      clientY: 40,
    });
    expect(await screen.findByRole('menu', { name: 'Actions for Other' })).toBeInTheDocument();
  });
});

describe('LibraryRail right-click menu (approved design, 2026-11-04)', () => {
  const me = userAdminFactory.build({ id: 'me' });
  const mine = (overrides: Parameters<typeof albumFactory.build>[0]) =>
    albumFactory.build({ albumUsers: [{ user: me, role: AlbumUserRole.Owner }], ...overrides });
  const family = mine({ id: 'family', albumName: 'Cousins', kind: AlbumKind.Collection });
  const rockies = mine({
    id: 'rockies',
    albumName: 'Rockies',
    kind: AlbumKind.Album,
    parentId: 'family',
    assetCount: 3,
  });

  beforeAll(() => {
    HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
      this.open = true;
    };
    HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
      this.open = false;
    };
  });

  beforeEach(() => {
    authManager.setUser(me);
    serve({
      roots: [{ album: family, children: [{ album: rockies, children: [] }] }],
    });
    // Rockies sits inside Cousins, which starts closed: its pinned row is the one on screen
    pin(['rockies']);
  });

  it('opens the same menu from an album card on the page, without the in-row Rename', async () => {
    render(LibraryRail);
    await screen.findByRole('link', { name: 'Rockies' });
    const card = document.createElement('a');
    card.dataset.albumId = 'rockies';
    card.dataset.albumMenu = '';
    document.body.append(card);

    await fireEvent.contextMenu(card, { clientX: 300, clientY: 200 });

    const menu = await screen.findByRole('menu', { name: 'Actions for Rockies' });
    expect(within(menu).getByRole('menuitem', { name: 'Edit details…' })).toBeInTheDocument();
    expect(within(menu).queryByRole('menuitem', { name: 'Rename' })).not.toBeInTheDocument();
    card.remove();
  });

  it('reads the albums again for a card the sidebar does not know yet, then opens its menu', async () => {
    render(LibraryRail);
    await screen.findByRole('link', { name: 'Rockies' });
    const late = mine({ id: 'late', albumName: 'Late', kind: AlbumKind.Album, parentId: 'family' });
    serve({
      roots: [
        {
          album: family,
          children: [
            { album: rockies, children: [] },
            { album: late, children: [] },
          ],
        },
      ],
    });
    const card = document.createElement('a');
    card.dataset.albumId = 'late';
    card.dataset.albumMenu = '';
    document.body.append(card);

    // not cancelled would mean the browser's own menu
    expect(await fireEvent.contextMenu(card, { clientX: 300, clientY: 200 })).toBe(false);

    expect(await screen.findByRole('menu', { name: 'Actions for Late' })).toBeInTheDocument();
    card.remove();
  });

  it('offers an album’s commands at the pointer, including taking it out of its collection', async () => {
    render(LibraryRail);
    await fireEvent.contextMenu(await screen.findByRole('link', { name: 'Rockies' }), { clientX: 50, clientY: 60 });

    const menu = await screen.findByRole('menu', { name: 'Actions for Rockies' });
    expect(menu.parentElement).toBe(document.body);
    expect(menu.style.left).toBe('50px');
    // Merge holds its place, disabled, until the full album says it is not a partner's copy (FL-1796)
    await waitFor(() =>
      expect(within(menu).getByRole('menuitem', { name: 'Merge with…' })).not.toHaveAttribute('aria-disabled'),
    );
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((item) => item.textContent?.trim()),
    ).toEqual([
      'New album in Rockies',
      'Rename',
      // it is pinned (that is why it is in the sidebar): unpinned where the pin shows
      'Unpin from sidebar',
      'Icon and colour…',
      'Edit details…',
      'Move to…',
      'Merge with…',
      'Take out of “Cousins”',
      // FL-846
      'Transfer ownership…',
      'Lock album…',
      'Upload photos…',
      'Share…',
      'Add to a shared space…',
      'Delete',
    ]);
  });

  it('reads the tree from the slim list and the full albums only once a menu opens (FL-1796)', async () => {
    render(LibraryRail);
    await screen.findByRole('link', { name: 'Rockies' });
    expect(sdkMock.getAlbumRail).toHaveBeenCalled();
    expect(sdkMock.getAlbumHierarchy).not.toHaveBeenCalled();

    await fireEvent.contextMenu(screen.getByRole('link', { name: 'Rockies' }), { clientX: 50, clientY: 60 });
    await waitFor(() => expect(sdkMock.getAlbumHierarchy).toHaveBeenCalledTimes(1));
  });

  it('never offers to merge a partner’s copy, which only the full album reveals (FL-1796)', async () => {
    const copy = { ...rockies, origin: { rootOwnerId: 'partner', rootOwnerName: 'Sam' } };
    serve({ roots: [{ album: family, children: [{ album: copy, children: [] }] }] });
    render(LibraryRail);
    await fireEvent.contextMenu(await screen.findByRole('link', { name: 'Rockies' }), { clientX: 50, clientY: 60 });
    const menu = await screen.findByRole('menu', { name: 'Actions for Rockies' });
    await waitFor(() => expect(within(menu).queryByRole('menuitem', { name: 'Merge with…' })).not.toBeInTheDocument());
    expect(within(menu).getByRole('menuitem', { name: 'Move to…' })).toBeInTheDocument();
  });

  it('runs a command on an album the full list does not hold yet, reading it on its own (FL-1796)', async () => {
    sdkMock.getAlbumHierarchy.mockResolvedValue({ roots: [{ album: family, children: [] }] } as never);
    sdkMock.getAlbumInfo.mockResolvedValue(rockies);
    render(LibraryRail);
    await fireEvent.contextMenu(await screen.findByRole('link', { name: 'Rockies' }), { clientX: 50, clientY: 60 });
    await fireEvent.click(
      within(await screen.findByRole('menu', { name: 'Actions for Rockies' })).getByRole('menuitem', {
        name: 'Delete',
      }),
    );
    expect(await screen.findByRole('dialog', { name: 'Delete “Rockies”?' }, { timeout: 5000 })).toBeInTheDocument();
    expect(sdkMock.getAlbumInfo).toHaveBeenCalledWith({ id: 'rockies' });
  });

  it('deletes from the sidebar through the same confirmation as the Albums page, without leaving the page', async () => {
    sdkMock.deleteAlbum.mockResolvedValue(undefined as never);
    render(LibraryRail);
    await fireEvent.contextMenu(await screen.findByRole('link', { name: 'Rockies' }), { clientX: 50, clientY: 60 });
    await fireEvent.click(
      within(await screen.findByRole('menu', { name: 'Actions for Rockies' })).getByRole('menuitem', {
        name: 'Delete',
      }),
    );

    await screen.findByRole('dialog', { name: 'Delete “Rockies”?' });
    await fireEvent.click(screen.getByRole('button', { name: 'Delete album' }));
    await waitFor(() => expect(sdkMock.deleteAlbum).toHaveBeenCalledWith({ id: 'rockies' }));
  });

  it('renames a collection in its row: Enter keeps the new name, Escape puts the old one back', async () => {
    sdkMock.updateAlbumInfo.mockResolvedValue({ ...family, albumName: 'Our family' });
    render(LibraryRail);
    const open = async () => {
      await fireEvent.contextMenu(await screen.findByRole('link', { name: 'Cousins' }), { clientX: 20, clientY: 20 });
      await fireEvent.click(
        within(await screen.findByRole('menu', { name: 'Actions for Cousins' })).getByRole('menuitem', {
          name: 'Rename',
        }),
      );
      return screen.findByRole('textbox', { name: 'New name for Cousins' });
    };

    let field = await open();
    expect(field).toHaveValue('Cousins');
    expect(document.activeElement).toBe(field);
    await fireEvent.input(field, { target: { value: 'Ignored' } });
    await fireEvent.keyDown(field, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull());
    expect(sdkMock.updateAlbumInfo).not.toHaveBeenCalled();

    field = await open();
    await fireEvent.input(field, { target: { value: 'Our family' } });
    await fireEvent.keyDown(field, { key: 'Enter' });
    await waitFor(() =>
      expect(sdkMock.updateAlbumInfo).toHaveBeenCalledWith({
        id: 'family',
        updateAlbumDto: { albumName: 'Our family' },
      }),
    );
    // A collection can hold a smart album too.
    await fireEvent.contextMenu(await screen.findByRole('link', { name: 'Cousins' }), { clientX: 20, clientY: 20 });
    expect(
      within(await screen.findByRole('menu', { name: 'Actions for Cousins' })).getByRole('menuitem', {
        name: 'New smart album in Cousins',
      }),
    ).toBeInTheDocument();
  });

  it('offers what can be made on the Albums heading', async () => {
    const { container } = render(LibraryRail);
    await screen.findByRole('link', { name: 'Rockies' });
    await fireEvent.contextMenu(container.querySelector('[data-rail-create="albums"]')!, { clientX: 10, clientY: 10 });
    const menu = await screen.findByRole('menu', { name: 'New' });
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((item) => item.textContent?.trim()),
    ).toEqual(['New album', 'New smart album', 'New collection', 'Sort albums…']);
  });

  // FL-2142: All albums opens the same menu; Sort albums… warns, then saves each changed group as the person's own order.
  it('sorts every album from the All albums menu, after saying what it replaces', async () => {
    sdkMock.setAlbumOrder.mockResolvedValue(undefined as never);
    serve({
      roots: [
        { album: family, children: [{ album: rockies, children: [] }] },
        { album: mine({ id: 'alps', albumName: 'Alps', kind: AlbumKind.Album }), children: [] },
        { album: mine({ id: 'zion', albumName: 'Zion', kind: AlbumKind.Album }), children: [] },
      ],
    });
    render(LibraryRail);
    await screen.findByRole('link', { name: 'Rockies' });
    const before = sdkMock.getAlbumRail.mock.calls.length;
    await fireEvent.contextMenu(screen.getByRole('link', { name: 'All albums' }), { clientX: 10, clientY: 10 });
    await fireEvent.click(within(await screen.findByRole('menu', { name: 'New' })).getByText('Sort albums…'));

    const dialog = await screen.findByRole('dialog', { name: 'Sort all albums?' });
    expect(dialog).toHaveTextContent('This replaces the order you set by dragging.');
    expect(dialog).toHaveTextContent('Pinned albums stay as they are.');
    expect(sdkMock.setAlbumOrder).not.toHaveBeenCalled();

    await fireEvent.click(within(dialog).getByRole('radio', { name: 'Name, Z to A' }));
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Sort albums' }));

    // Cousins, Alps, Zion become Zion, Cousins, Alps; Rockies is alone in Cousins, so that group is not sent.
    await waitFor(() => expect(sdkMock.setAlbumOrder).toHaveBeenCalledTimes(1));
    expect(sdkMock.setAlbumOrder).toHaveBeenCalledWith({
      albumOrderDto: { parentId: null, albumIds: ['zion', 'family', 'alps'], hierarchy: true },
    });
    // the sidebar reads its albums again
    await waitFor(() => expect(sdkMock.getAlbumRail.mock.calls.length).toBeGreaterThan(before));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Sort all albums?' })).toBeNull());
  });

  it('keeps Undo for the groups sorted before a later one failed', async () => {
    sdkMock.setAlbumOrder.mockResolvedValueOnce(undefined as never).mockRejectedValueOnce(new Error('offline'));
    const show = vi.spyOn(toastManager, 'show');
    serve({
      roots: [
        { album: mine({ id: 'zion', albumName: 'Zion', kind: AlbumKind.Album }), children: [] },
        {
          album: family,
          children: [
            { album: rockies, children: [] },
            { album: mine({ id: 'alps', albumName: 'Alps', kind: AlbumKind.Album, parentId: 'family' }), children: [] },
          ],
        },
      ],
    });
    render(LibraryRail);
    await screen.findByRole('link', { name: 'Rockies' });
    await fireEvent.contextMenu(screen.getByRole('link', { name: 'All albums' }), { clientX: 10, clientY: 10 });
    await fireEvent.click(within(await screen.findByRole('menu', { name: 'New' })).getByText('Sort albums…'));
    const dialog = await screen.findByRole('dialog', { name: 'Sort all albums?' });
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Sort albums' }));

    // The top level saved (Cousins, Zion); the inside of Cousins did not. The dialog stays for another try.
    await waitFor(() => expect(sdkMock.setAlbumOrder).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(show.mock.calls.at(-1)?.[0]).toMatchObject({
        description: 'Some albums were sorted before this stopped.',
      }),
    );
    expect(screen.getByRole('dialog', { name: 'Sort all albums?' })).toBeInTheDocument();

    const [toast] = show.mock.calls.at(-1) as unknown as [{ button: { onclick: () => unknown } }];
    await toast.button.onclick();
    expect(sdkMock.setAlbumOrder).toHaveBeenLastCalledWith({
      albumOrderDto: { parentId: null, albumIds: ['zion', 'family'], hierarchy: true },
    });
  });

  it('puts back what the first try sorted when Undo follows a second try', async () => {
    sdkMock.setAlbumOrder.mockResolvedValueOnce(undefined as never).mockRejectedValueOnce(new Error('offline'));
    const show = vi.spyOn(toastManager, 'show');
    const zion = { album: mine({ id: 'zion', albumName: 'Zion', kind: AlbumKind.Album }), children: [] };
    const cousins = {
      album: family,
      children: [
        { album: rockies, children: [] },
        { album: mine({ id: 'alps', albumName: 'Alps', kind: AlbumKind.Album, parentId: 'family' }), children: [] },
      ],
    };
    serve({ roots: [zion, cousins] });
    render(LibraryRail);
    await screen.findByRole('link', { name: 'Rockies' });
    await fireEvent.contextMenu(screen.getByRole('link', { name: 'All albums' }), { clientX: 10, clientY: 10 });
    await fireEvent.click(within(await screen.findByRole('menu', { name: 'New' })).getByText('Sort albums…'));
    const dialog = await screen.findByRole('dialog', { name: 'Sort all albums?' });
    // The first try saves the top level and fails inside Cousins; the sidebar then shows the top level sorted.
    serve({ roots: [cousins, zion] });
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Sort albums' }));
    await waitFor(() => expect(sdkMock.setAlbumOrder).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Sort albums' })).toBeEnabled());

    // The second try only has the inside of Cousins left to sort.
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Sort albums' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Sort all albums?' })).toBeNull());
    expect(sdkMock.setAlbumOrder).toHaveBeenCalledTimes(3);

    const [toast] = show.mock.calls.at(-1) as unknown as [{ button: { onclick: () => unknown } }];
    await toast.button.onclick();
    expect(sdkMock.setAlbumOrder).toHaveBeenCalledWith({
      albumOrderDto: { parentId: null, albumIds: ['zion', 'family'], hierarchy: true },
    });
    expect(sdkMock.setAlbumOrder).toHaveBeenCalledTimes(5);
  });
});

describe('the 2.0 sidebar (FL-2481)', () => {
  beforeEach(async () => {
    const preferences = preferencesFactory.build();
    authManager.setPreferences({ ...preferences, look: { ...preferences.look!, design: LookDesign.V2 } });
    await look.loadShell();
  });

  it('puts the view switch at the top, and Explore and Tools folded at the end', async () => {
    render(LibraryRail);
    expect(screen.getByRole('button', { name: 'Everyday' })).toHaveAttribute('aria-pressed', 'true');
    expect(headings()).toEqual(['Albums', 'Shared', 'Explore and Tools']);
    expect(screen.getByRole('button', { name: 'Explore and Tools' })).toHaveAttribute('aria-expanded', 'false');
    // Everyday always shows the whole sidebar
    expect(screen.queryByRole('button', { name: 'Collapse navigation' })).toBeNull();
    await fireEvent.contextMenu(screen.getByRole('link', { name: 'Favorites' }));
    const menu = await screen.findByRole('menu');
    expect(within(menu).getByRole('menuitem', { name: 'Move to Top Bar' })).toBeInTheDocument();
  });

  it('marks the open saved search as the current place, and Library only without one (FL-2484)', async () => {
    const query = { ...emptyDiscoveryQuery(), filter: { city: { eq: 'Lisbon' } } };
    sdkMock.getMyPreferences.mockResolvedValue({ savedSearches: [{ name: 'Lisbon', query }], revision: 'r1' } as never);
    await savedSearchesStore.load(true);
    const url = app.page.url;
    app.page.url = new URL(discoveryUrl(query), 'http://localhost');
    try {
      render(LibraryRail);
      expect(await screen.findByRole('link', { name: 'Lisbon' })).toHaveAttribute('aria-current', 'page');
      await waitFor(() => expect(screen.getByRole('link', { name: 'Library' })).not.toHaveAttribute('aria-current'));
    } finally {
      app.page.url = url;
    }
  });

  it('says why an album does not take the photos', async () => {
    const warning = vi.spyOn(toastManager, 'warning').mockImplementation(() => undefined as never);
    serve(treeWithIcon(null));
    render(LibraryRail);
    const collection = await screen.findByRole('link', { name: /^Collection/ });
    startPhotoDrag(new Event('dragstart') as DragEvent, 'photo-1');
    await fireEvent.drop(collection);
    expect(warning).toHaveBeenCalledWith('“Collection” holds albums, not photos. Drop them on an album inside it.');
    expect(sdkMock.addAssetsToAlbums).not.toHaveBeenCalled();
  });

  it('toggles Locked in place from the bottom-left icon and switches to the unlocked icon when elevated', async () => {
    const toggle = vi.fn();
    sessionAccess.isElevated = false;
    sessionAccess.isSessionLoading = false;
    sessionAccess.toggleSession = toggle;
    try {
      const { container } = render(LibraryRail);
      const footer = container.querySelector<HTMLElement>('.fl-rail-footer')!;
      const lockButton = within(footer).getByRole('button', { name: en.frameleaf_locked_unlock_content });
      expect(lockButton).toHaveAttribute('data-feature', 'locked');
      expect(lockButton).toHaveAttribute('aria-pressed', 'false');
      expect(lockButton).not.toHaveClass('fl-locked-revealed');
      expect(within(footer).queryByRole('link', { name: en.frameleaf_locked })).toBeNull();

      await fireEvent.click(lockButton);
      expect(toggle).toHaveBeenCalledTimes(1);

      sessionAccess.isElevated = true;
      await waitFor(() => {
        expect(lockButton).toHaveAttribute('aria-label', en.frameleaf_locked_hide_content);
        expect(lockButton).toHaveAttribute('aria-pressed', 'true');
        expect(lockButton).toHaveClass('fl-locked-revealed');
        expect(lockButton.querySelector(':scope svg path')).toHaveAttribute('d', PAGE_ICONS.unlocked[0][1]);
      });

      await fireEvent.click(lockButton);
      expect(toggle).toHaveBeenCalledTimes(2);
    } finally {
      sessionAccess.isElevated = false;
      sessionAccess.isSessionLoading = false;
      sessionAccess.toggleSession = undefined;
    }
  });
});
