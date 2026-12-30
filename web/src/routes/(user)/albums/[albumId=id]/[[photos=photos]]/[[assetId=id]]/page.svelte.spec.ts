import {
  AlbumKind,
  AlbumUserRole,
  getAlbumFolders,
  getAlbumInfo,
  getAlbumRail,
  getTimeBucket,
  getTimelineDatesToCheck,
  LibraryScope,
  LibraryViewScope,
  TimelineDatesToCheck,
  type AlbumResponseDto,
} from '@frameleaf/sdk';
import { commandPaletteManager } from '@frameleaf/ui';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { tick } from 'svelte';
import { get } from 'svelte/store';
import { goto, invalidate, onNavigate } from '$app/navigation';
import { libraryTransientKey } from '$lib/frameleaf/library-session';
import { librarySession } from '$lib/frameleaf/library-session.svelte';
import { look } from '$lib/frameleaf/look.svelte';
import { railSession } from '$lib/frameleaf/rail-session.svelte';
import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
import { eventManager } from '$lib/managers/event-manager.svelte';
import type { TimelineAsset } from '$lib/managers/timeline-manager/types';
import { getAlbumAssetsActions, handleDeleteAlbum } from '$lib/services/album.service';
import { SlideshowNavigation, SlideshowState, slideshowStore } from '$lib/stores/slideshow.store';
import { albumLibraryFixture } from '@test-data/components/album-library-fixture';
import { libraryItemsFixture } from '@test-data/components/library-items-fixture';
import { deferredPromise } from '@test-data/deferred';
import { albumFactory, railOf } from '@test-data/factories/album-factory';
import { assetFactory } from '@test-data/factories/asset-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';
import AlbumPage from './+page.svelte';

const owners = vi.hoisted(() => ({
  current: true,
  header: undefined as
    | {
        onRefresh: () => Promise<void>;
        onSlideshow: () => Promise<void>;
        datesToCheck?: number;
        onFixDates?: () => void;
        album: AlbumResponseDto;
        onAlbumChange: (album: AlbumResponseDto) => void;
      }
    | undefined,
}));

vi.mock('$app/navigation', () => ({
  afterNavigate: vi.fn(),
  beforeNavigate: vi.fn(),
  goto: vi.fn(),
  invalidate: vi.fn(),
  onNavigate: vi.fn(),
}));
vi.mock('$app/state', () => ({
  navigating: { complete: Promise.resolve() },
  page: { url: new URL('http://localhost/albums/album'), params: {}, route: { id: null }, data: {} },
}));
vi.mock('@frameleaf/sdk', async (original) => ({
  ...(await original<object>()),
  getAlbumInfo: vi.fn(),
  getAlbumRail: vi.fn(),
  getAlbumFolders: vi.fn(),
  getAllTags: vi.fn().mockResolvedValue([]),
  // A collection's photos page by cursor through the album subtree filter.
  searchAssets: vi.fn().mockResolvedValue({ assets: { items: [], nextCursor: null } }),
  getAlbumItems: vi.fn().mockResolvedValue({ bookmarkCount: 0 }),
  getTimelineDatesToCheck: vi.fn(),
  getTimeBucket: vi.fn(),
}));
vi.mock('$lib/managers/auth-manager.svelte', () => ({
  authManager: { authenticated: true, user: { id: 'owner' }, captureSession: () => () => owners.current },
}));
vi.mock('$lib/managers/asset-viewer-manager.svelte', () => ({
  assetViewerManager: { isViewing: false, setAssetId: vi.fn().mockResolvedValue(undefined) },
}));
vi.mock('$lib/managers/activity-manager.svelte', () => ({
  activityManager: { init: vi.fn().mockResolvedValue(undefined), reset: vi.fn(), commentCount: 0 },
}));
vi.mock('$lib/services/album.service', () => ({
  getAlbumAssetsActions: vi.fn(() => ({ Upload: { title: 'upload', onAction: vi.fn() } })),
  handleDeleteAlbum: vi.fn(),
  leftLocally: () => false,
}));
vi.mock('$lib/services/app.service', () => ({
  getGlobalActions: () => ({ Cast: { title: 'cast', onAction: vi.fn() } }),
}));
vi.mock('$lib/utils', () => ({ handlePromiseError: (promise: Promise<unknown>) => promise }));
vi.mock('$lib/utils/navigation', () => ({
  isAlbumsRoute: (route?: string | null) => !!route?.startsWith('/(user)/albums/[albumId=id]'),
  navigate: vi.fn(),
}));
vi.mock(
  '$lib/components/layouts/UserPageLayout.svelte',
  async () => import('@test-data/mocks/UserPageLayout.mock.svelte'),
);
vi.mock('$lib/components/frameleaf/ActivityPanel.svelte', () => ({ default: () => {} }));
vi.mock('$lib/components/frameleaf/AlbumHeader.svelte', () => ({
  default: (_anchor: unknown, props: NonNullable<typeof owners.header>) => {
    owners.header = props;
  },
}));
vi.mock(
  '$lib/components/frameleaf/LibraryView.svelte',
  async () => import('@test-data/components/AlbumLibraryFixture.svelte'),
);
vi.mock(
  '$lib/components/frameleaf/LibraryItemsView.svelte',
  async () => import('@test-data/components/LibraryItemsFixture.svelte'),
);
vi.mock('$lib/components/frameleaf/ResultsAssetViewer.svelte', () => ({ default: () => {} }));
vi.mock('$lib/components/frameleaf/ResultsView.svelte', () => ({ default: () => {} }));
vi.mock('$lib/components/frameleaf/SpaceMediaComments.svelte', () => ({ default: () => {} }));
vi.mock('$lib/components/timeline/TimelineAssetViewer.svelte', () => ({ default: () => {} }));

beforeEach(() => {
  owners.current = true;
  owners.header = undefined;
  railSession.reset();
  vi.mocked(getAlbumRail).mockResolvedValue({ albums: [] });
  libraryItemsFixture.changeDates = vi.fn();
  albumLibraryFixture.manager = { refresh: vi.fn().mockResolvedValue(undefined), getRandomAsset: vi.fn() };
  slideshowStore.slideshowNavigation.set(SlideshowNavigation.Shuffle);
  slideshowStore.slideshowState.set(SlideshowState.None);
});

const data = (value: AlbumResponseDto) => ({ album: value });

it("reads the album again after the PIN in 2.0, for a cover that may be a Locked photo (FL-2499)", async () => {
  const v2 = vi.spyOn(look, 'isV2', 'get').mockReturnValue(true);
  const album = albumFactory.build({ id: 'locked-cover', kind: AlbumKind.Collection, albumThumbnailAssetId: 'open' });
  render(AlbumPage, { data: data(album) as never });
  await waitFor(() => expect(owners.header?.album.albumThumbnailAssetId).toBe('open'));
  for (const [isElevated, cover] of [
    [true, 'locked'],
    [false, 'open'],
  ] as const) {
    vi.mocked(getAlbumInfo).mockResolvedValue({ ...album, albumThumbnailAssetId: cover });
    eventManager.emit('SessionAccessChanged', { isElevated });
    await waitFor(() => expect(owners.header?.album.albumThumbnailAssetId).toBe(cover));
  }
  v2.mockRestore();
});

it('restores a collection selection after remounting its flat results view (FL-40)', async () => {
  const collection = albumFactory.build({
    id: 'collection-reload',
    kind: AlbumKind.Collection,
    albumName: 'Collection',
  });
  const first = render(AlbumPage, { data: data(collection) as never });
  await waitFor(() => expect(librarySession.state.scope.id).toBe(collection.id));
  librarySession.select('photo-1');
  await waitFor(() =>
    expect(
      JSON.parse(sessionStorage.getItem(libraryTransientKey('owner', `collection:${collection.id}`)) ?? '{}'),
    ).toMatchObject({ context: `collection:${collection.id}`, selection: ['photo-1'] }),
  );

  first.unmount();
  librarySession.restore(undefined, 'owner', 'another-collection');
  render(AlbumPage, { data: data(collection) as never });
  await waitFor(() => expect(librarySession.selection).toEqual(['photo-1']));
});

it('restores collection selection after the same page visits an ordinary album (FL-40)', async () => {
  const collection = albumFactory.build({
    id: 'collection-return',
    kind: AlbumKind.Collection,
    albumName: 'Collection',
  });
  const ordinary = albumFactory.build({ id: 'ordinary-album', kind: AlbumKind.Album, albumName: 'Album' });
  const view = render(AlbumPage, { data: data(collection) as never });
  await waitFor(() => expect(librarySession.state.scope.id).toBe(collection.id));
  librarySession.select('collection-photo');
  await waitFor(() =>
    expect(
      JSON.parse(sessionStorage.getItem(libraryTransientKey('owner', `collection:${collection.id}`)) ?? '{}').selection,
    ).toEqual(['collection-photo']),
  );

  await view.rerender({ data: data(ordinary) as never });
  await waitFor(() => expect(librarySession.state.scope.id).toBe(ordinary.id));
  // The mocked LibraryView does not run its restore/persist effects. Do their real store writes so
  // ordinary album B replaces the global tab snapshot before returning to collection A.
  const ordinaryContext = JSON.stringify({ route: '/albums/[albumId]', options: { albumId: ordinary.id } });
  librarySession.restore(undefined, 'owner', ordinaryContext);
  librarySession.setScope({ kind: 'album', id: ordinary.id });
  librarySession.select('ordinary-photo');
  expect(librarySession.persist('owner')).toBe(true);
  expect(JSON.parse(sessionStorage.getItem(libraryTransientKey('owner')) ?? '{}').selection).toEqual([
    'ordinary-photo',
  ]);
  await view.rerender({ data: data(collection) as never });
  await waitFor(() => expect(librarySession.selection).toEqual(['collection-photo']));
});

it('keeps a newer role change when an earlier album refresh finishes late (FL-40)', async () => {
  let resolve!: (value: AlbumResponseDto) => void;
  const pending = new Promise<AlbumResponseDto>((done) => (resolve = done));
  vi.mocked(getAlbumInfo).mockReturnValueOnce(pending);
  const first = albumFactory.build({
    id: 'first',
    albumName: 'first',
    assetCount: 1,
    shared: true,
    albumUsers: [
      { user: userAdminFactory.build({ id: 'another-owner' }), role: AlbumUserRole.Owner },
      { user: userAdminFactory.build({ id: 'owner' }), role: AlbumUserRole.Editor },
    ],
  });
  render(AlbumPage, { data: data(first) as never });
  await waitFor(() => expect(librarySession.state.scope.id).toBe('first'));
  eventManager.emit('AlbumAddAssets', { albumIds: ['first'], assetIds: ['added'] });
  await waitFor(() => expect(getAlbumInfo).toHaveBeenCalledWith({ id: 'first' }));

  eventManager.emit('AlbumUserUpdate', { albumId: 'first', userId: 'owner', role: AlbumUserRole.Viewer });
  await tick();
  const currentAlbum = () => vi.mocked(getAlbumAssetsActions).mock.calls.at(-1)![1];
  expect(currentAlbum().albumUsers.find(({ user }) => user.id === 'owner')?.role).toBe(AlbumUserRole.Viewer);
  librarySession.select('first-photo');
  resolve({ ...first, assetCount: 2 });
  await pending;
  await tick();
  expect(currentAlbum().albumUsers.find(({ user }) => user.id === 'owner')?.role).toBe(AlbumUserRole.Viewer);
  expect(librarySession.selection).toEqual(['first-photo']);

  let resolveEarlier!: (value: AlbumResponseDto) => void;
  const earlier = new Promise<AlbumResponseDto>((done) => (resolveEarlier = done));
  let resolveLatest!: (value: AlbumResponseDto) => void;
  const latest = new Promise<AlbumResponseDto>((done) => (resolveLatest = done));
  vi.mocked(getAlbumInfo).mockReturnValueOnce(earlier).mockReturnValueOnce(latest);
  eventManager.emit('AlbumAddAssets', { albumIds: ['first'], assetIds: ['another'] });
  eventManager.emit('AlbumAddAssets', { albumIds: ['first'], assetIds: ['another'] });
  resolveEarlier({ ...currentAlbum(), assetCount: 2 });
  await earlier;
  await tick();
  resolveLatest({ ...currentAlbum(), assetCount: 3 });
  await waitFor(() => expect(currentAlbum().assetCount).toBe(3));
});

it('shows the people a group share added, though their news arrives while the share sheet re-reads (FL-2255)', async () => {
  const before = albumFactory.build({
    id: 'shared',
    kind: AlbumKind.Album,
    albumUsers: [{ user: userAdminFactory.build({ id: 'owner' }), role: AlbumUserRole.Owner }],
    groups: [],
  });
  const after = {
    ...before,
    albumUsers: [
      ...before.albumUsers,
      { user: userAdminFactory.build({ id: 'taylor' }), role: AlbumUserRole.Viewer },
      { user: userAdminFactory.build({ id: 'jamie' }), role: AlbumUserRole.Viewer },
    ],
    groups: [
      {
        id: 'qa',
        name: 'QA walk',
        color: 'purple',
        role: AlbumUserRole.Viewer,
        userIds: ['taylor', 'jamie'],
        memberUserIds: ['taylor', 'jamie'],
      },
    ],
  };
  const sheetRead = deferredPromise<AlbumResponseDto>();
  vi.mocked(getAlbumInfo).mockReset().mockReturnValueOnce(sheetRead.promise).mockResolvedValue(after);
  render(AlbumPage, { data: data(before) as never });
  await waitFor(() => expect(owners.header).toBeDefined());

  // "Share with QA walk" asks the page to re-read; the server's news of each person added arrives meanwhile
  const done = owners.header!.onRefresh();
  eventManager.emit('AlbumUserUpdate', { albumId: 'shared', userId: 'taylor', role: AlbumUserRole.Viewer });
  eventManager.emit('AlbumUserUpdate', { albumId: 'shared', userId: 'jamie', role: AlbumUserRole.Viewer });
  sheetRead.resolve(after);
  await done;

  await waitFor(() =>
    expect(owners.header!.album.albumUsers.map(({ user }) => user.id)).toEqual(['owner', 'taylor', 'jamie']),
  );
  expect(owners.header!.album.groups).toEqual(after.groups);
});

it.each(['replacement', 'session', 'close'] as const)(
  'does not invalidate or refresh after %s during album readback',
  async (change) => {
    const pending = deferredPromise<AlbumResponseDto>();
    const original = albumFactory.build({ id: 'old-album', kind: AlbumKind.Album });
    vi.mocked(getAlbumInfo).mockReturnValueOnce(pending.promise);
    vi.mocked(invalidate).mockClear();
    const manager = albumLibraryFixture.manager as { refresh: ReturnType<typeof vi.fn> };
    const view = render(AlbumPage, { data: data(original) as never });
    const done = owners.header!.onRefresh();
    if (change === 'replacement') {
      await view.rerender({ data: data(albumFactory.build({ id: 'new-album', kind: AlbumKind.Album })) as never });
    } else if (change === 'session') {
      owners.current = false;
    } else {
      view.unmount();
    }
    pending.resolve({ ...original, assetCount: original.assetCount + 1 });
    await done;
    expect(invalidate).not.toHaveBeenCalled();
    expect(manager.refresh).not.toHaveBeenCalled();
  },
);

it('does not refresh a replacement timeline after invalidation', async () => {
  const pending = deferredPromise<void>();
  const original = albumFactory.build({ id: 'old-invalidation', kind: AlbumKind.Album });
  vi.mocked(getAlbumInfo).mockResolvedValueOnce(original);
  vi.mocked(invalidate).mockReturnValueOnce(pending.promise);
  const manager = albumLibraryFixture.manager as { refresh: ReturnType<typeof vi.fn> };
  const view = render(AlbumPage, { data: data(original) as never });
  const done = owners.header!.onRefresh();
  await waitFor(() => expect(invalidate).toHaveBeenCalled());
  await view.rerender({ data: data(albumFactory.build({ id: 'after-invalidation', kind: AlbumKind.Album })) as never });
  pending.resolve();
  await done;
  expect(manager.refresh).not.toHaveBeenCalled();
});

it.each(['replacement', 'session', 'close'] as const)(
  'does not open a shuffled slide after %s during month loading',
  async (change) => {
    const pending = deferredPromise<TimelineAsset>();
    const manager = albumLibraryFixture.manager as { getRandomAsset: ReturnType<typeof vi.fn> };
    manager.getRandomAsset.mockReturnValueOnce(pending.promise);
    vi.mocked(assetViewerManager.setAssetId).mockClear();
    const view = render(AlbumPage, {
      data: data(albumFactory.build({ id: 'shuffle-original', kind: AlbumKind.Album })) as never,
    });
    const done = owners.header!.onSlideshow();
    if (change === 'replacement') {
      await view.rerender({ data: data(albumFactory.build({ id: 'shuffle-next', kind: AlbumKind.Album })) as never });
    } else if (change === 'session') {
      owners.current = false;
    } else {
      view.unmount();
    }
    pending.resolve(assetFactory.build() as unknown as TimelineAsset);
    await done;
    expect(assetViewerManager.setAssetId).not.toHaveBeenCalled();
    expect(get(slideshowStore.slideshowState)).toBe(SlideshowState.None);
  },
);

it('refreshes the same album and its original timeline after readback and invalidation', async () => {
  const original = albumFactory.build({ id: 'current-album', kind: AlbumKind.Album });
  vi.mocked(getAlbumInfo).mockResolvedValueOnce({ ...original, assetCount: original.assetCount + 1 });
  vi.mocked(invalidate).mockResolvedValueOnce();
  const manager = albumLibraryFixture.manager as { refresh: ReturnType<typeof vi.fn> };
  render(AlbumPage, { data: data(original) as never });
  await owners.header!.onRefresh();
  expect(manager.refresh).toHaveBeenCalledOnce();
});

it.each(['none', 'close', 'session'] as const)(
  'starts playback only when the album still owns the asset publication (%s)',
  async (change) => {
    const pending = deferredPromise<void>();
    const asset = assetFactory.build();
    const manager = albumLibraryFixture.manager as { getRandomAsset: ReturnType<typeof vi.fn> };
    manager.getRandomAsset.mockResolvedValueOnce(asset);
    vi.mocked(assetViewerManager.setAssetId).mockImplementationOnce(async (_id, options) => {
      await pending.promise;
      if (options?.isCurrent?.()) {
        options.onSet?.();
      }
      return asset;
    });
    const view = render(AlbumPage, {
      data: data(albumFactory.build({ id: 'publish-album', kind: AlbumKind.Album })) as never,
    });
    const done = owners.header!.onSlideshow();
    await tick();
    if (change === 'close') {
      view.unmount();
    } else if (change === 'session') {
      owners.current = false;
    }
    pending.resolve();
    await done;
    expect(get(slideshowStore.slideshowState)).toBe(
      change === 'none' ? SlideshowState.PlaySlideshow : SlideshowState.None,
    );
  },
);

it('does not read an album again once it is deleted, when a late update for it arrives (FL-2245)', async () => {
  const smart = albumFactory.build({ id: 'deleted-smart', kind: AlbumKind.Album });
  render(AlbumPage, { data: data(smart) as never });
  await waitFor(() => expect(librarySession.state.scope.id).toBe('deleted-smart'));
  vi.mocked(getAlbumInfo).mockClear();

  eventManager.emit('AlbumDelete', smart);
  eventManager.emit('AlbumRemoteUpdate', { id: 'deleted-smart' });
  await tick();

  expect(goto).toHaveBeenCalledWith('/albums');
  expect(getAlbumInfo).not.toHaveBeenCalled();
});

it('ignores a retired header callback after switching albums', async () => {
  vi.mocked(getAlbumInfo).mockClear();
  vi.mocked(assetViewerManager.setAssetId).mockClear();
  const view = render(AlbumPage, {
    data: data(albumFactory.build({ id: 'old-header', kind: AlbumKind.Album })) as never,
  });
  const oldRefresh = owners.header!.onRefresh;
  const oldSlideshow = owners.header!.onSlideshow;
  await view.rerender({ data: data(albumFactory.build({ id: 'new-header', kind: AlbumKind.Album })) as never });
  await oldRefresh();
  await oldSlideshow();
  expect(getAlbumInfo).not.toHaveBeenCalled();
  expect(assetViewerManager.setAssetId).not.toHaveBeenCalled();
});

describe('leaving an empty, unnamed album', () => {
  const owned = (overrides: Partial<AlbumResponseDto>) =>
    albumFactory.build({
      kind: AlbumKind.Album,
      albumName: '',
      assetCount: 0,
      albumUsers: [{ user: userAdminFactory.build({ id: 'owner' }), role: AlbumUserRole.Owner }],
      ...overrides,
    });
  const leaveTo = async (routeId: string) => {
    const callback = vi.mocked(onNavigate).mock.calls.at(-1)![0] as (navigation: unknown) => Promise<void>;
    await callback({ to: { route: { id: routeId } } });
  };

  beforeEach(() => {
    vi.mocked(onNavigate).mockClear();
    vi.mocked(handleDeleteAlbum).mockClear();
  });

  it('deletes it when you go anywhere but another album', async () => {
    const album = owned({ id: 'draft' });
    render(AlbumPage, { data: data(album) as never });
    await leaveTo('/(user)/photos');
    expect(handleDeleteAlbum).toHaveBeenCalledWith(album, { notify: false });
  });

  it('keeps a Library album whose only album inside is in Boards (FL-670)', async () => {
    const album = owned({ id: 'library-draft', libraryScope: LibraryScope.Personal });
    const child = albumFactory.build({
      id: 'boards-child',
      parentId: 'library-draft',
      libraryScope: LibraryScope.Design,
    });
    vi.mocked(getAlbumRail).mockImplementation(({ libraryScope } = {}) =>
      Promise.resolve(railOf(libraryScope === LibraryViewScope.Design ? [child] : [], 'owner')),
    );
    render(AlbumPage, { data: data(album) as never });
    await leaveTo('/(user)/photos');
    expect(handleDeleteAlbum).not.toHaveBeenCalled();
  });

  it('keeps it when the albums inside it cannot be read', async () => {
    vi.mocked(getAlbumRail).mockRejectedValue(new Error('offline'));
    render(AlbumPage, { data: data(owned({ id: 'draft-offline' })) as never });
    await leaveTo('/(user)/photos');
    expect(handleDeleteAlbum).not.toHaveBeenCalled();
  });

  it('keeps it when you open another album', async () => {
    render(AlbumPage, { data: data(owned({ id: 'draft-2' })) as never });
    await leaveTo('/(user)/albums/[albumId=id]/[[photos=photos]]/[[assetId=id]]');
    expect(handleDeleteAlbum).not.toHaveBeenCalled();
  });

  it.each([
    ['a named album', { albumName: 'Trip' }],
    ['an album with items', { assetCount: 2 }],
    ['a collection', { kind: AlbumKind.Collection }],
    [
      'an album someone else owns',
      { albumUsers: [{ user: userAdminFactory.build({ id: 'jamie' }), role: AlbumUserRole.Owner }] },
    ],
  ])('never deletes %s', async (_name, overrides) => {
    render(AlbumPage, { data: data(owned({ id: 'keep', ...(overrides as Partial<AlbumResponseDto>) })) as never });
    await leaveTo('/(user)/photos');
    expect(handleDeleteAlbum).not.toHaveBeenCalled();
  });
});

// FL-1412 (M13): an empty album is the one empty-page pattern, with Add photos for whoever can add them.
describe('an empty album', () => {
  const album = (overrides: Partial<AlbumResponseDto> = {}) =>
    albumFactory.build({
      kind: AlbumKind.Album,
      albumName: 'Weekend trip',
      assetCount: 0,
      albumUsers: [{ user: userAdminFactory.build({ id: 'owner' }), role: AlbumUserRole.Owner }],
      ...overrides,
    });
  const emptyState = () => within(screen.getByTestId('library-empty-slot')).getByTestId('frameleaf-empty-state');

  it('says how photos get here and offers Add photos, which goes to the Library to pick them', async () => {
    render(AlbumPage, { data: data(album()) as never });
    const empty = emptyState();
    expect(within(empty).getByRole('heading', { name: 'frameleaf_album_empty_title' })).toBeInTheDocument();
    expect(empty).toHaveTextContent('frameleaf_album_empty_body');
    expect(within(empty).getAllByRole('button')).toHaveLength(1);
    await fireEvent.click(within(empty).getByRole('button', { name: 'add_photos' }));
    expect(goto).toHaveBeenCalledWith('/photos');
  });

  it('offers nothing to someone who can only look', () => {
    const viewer = [
      { user: userAdminFactory.build({ id: 'jamie' }), role: AlbumUserRole.Owner },
      { user: userAdminFactory.build({ id: 'owner' }), role: AlbumUserRole.Viewer },
    ];
    render(AlbumPage, { data: data(album({ albumUsers: viewer })) as never });
    const empty = emptyState();
    expect(empty).toHaveTextContent('frameleaf_album_empty_viewer');
    expect(within(empty).queryByRole('button')).toBeNull();
  });

  it('says a smart album fills itself, with nothing to add by hand', () => {
    render(AlbumPage, { data: data(album({ isSmart: true })) as never });
    const empty = emptyState();
    expect(empty).toHaveTextContent('frameleaf_albums_empty_smart_text');
    expect(within(empty).queryByRole('button')).toBeNull();
  });

  it('calls an empty shared space a space, and a space holding albums not empty at all (FL-2257)', () => {
    const viewer = [
      { user: userAdminFactory.build({ id: 'jamie' }), role: AlbumUserRole.Owner },
      { user: userAdminFactory.build({ id: 'owner' }), role: AlbumUserRole.Viewer },
    ];
    const { unmount } = render(AlbumPage, {
      data: data(album({ kind: AlbumKind.Space, albumUsers: viewer })) as never,
    });
    const empty = emptyState();
    expect(within(empty).getByRole('heading', { name: 'frameleaf_space_empty_title' })).toBeInTheDocument();
    expect(empty).toHaveTextContent('frameleaf_space_empty_viewer');
    unmount();

    render(AlbumPage, {
      data: data(album({ kind: AlbumKind.Space, spaceAlbumCount: 1, spaceAlbumAssetCount: 4 })) as never,
    });
    expect(within(screen.getByTestId('library-empty-slot')).queryByTestId('frameleaf-empty-state')).toBeNull();
  });
});

it('Escape clears what is selected in a mixed album before it goes back (FL-2493)', async () => {
  commandPaletteManager.enable();
  const mixed = albumFactory.build({ id: 'mixed', kind: AlbumKind.Album, libraryScope: LibraryScope.Both });
  render(AlbumPage, { data: data(mixed) as never });
  await tick();
  vi.mocked(goto).mockClear();
  libraryItemsFixture.clearSelection = vi.fn(() => true);
  await fireEvent.keyDown(document.body, { key: 'Escape' });
  await waitFor(() => expect(libraryItemsFixture.clearSelection).toHaveBeenCalledOnce());
  expect(goto).not.toHaveBeenCalled();
  libraryItemsFixture.clearSelection = vi.fn(() => false);
  await fireEvent.keyDown(document.body, { key: 'Escape' });
  await waitFor(() => expect(goto).toHaveBeenCalledOnce());
  libraryItemsFixture.clearSelection = undefined;
});

it('Escape in a Boards collection goes back to Boards, not to Albums (FL-2512)', async () => {
  commandPaletteManager.enable();
  const board = albumFactory.build({ id: 'board', kind: AlbumKind.Album, libraryScope: LibraryScope.Design });
  render(AlbumPage, { data: data(board) as never });
  await tick();
  vi.mocked(goto).mockClear();
  await fireEvent.keyDown(document.body, { key: 'Escape' });
  await waitFor(() => expect(goto).toHaveBeenCalledOnce());
  expect(vi.mocked(goto).mock.calls[0][0]).toBe('/pro');
});

// FL-1452: an album with bookmarks or documents is drawn without a timeline; its header still says how
// many dates to check it holds, and Fix dates opens the Date & Time Doctor's Fix dates on them.
it('gives a mixed album the dates to check count and a Fix dates that opens on them', async () => {
  const pages = [
    { timeBucket: '2000-01-01', count: 2, page: 0, after: null },
    { timeBucket: '1970-01-01', count: 1, page: 0, after: null },
  ];
  vi.mocked(getTimelineDatesToCheck).mockResolvedValue({
    count: 3,
    years: [1970, 2000],
    timeBuckets: ['2000-01-01', '1970-01-01'],
    pages,
  });
  vi.mocked(getTimeBucket).mockImplementation(({ timeBucket }) =>
    Promise.resolve({ id: timeBucket === '2000-01-01' ? ['a', 'b'] : ['c'] } as never),
  );
  const mixed = albumFactory.build({ id: 'mixed', kind: AlbumKind.Album, libraryScope: LibraryScope.Both });
  render(AlbumPage, { data: data(mixed) as never });

  await waitFor(() => expect(owners.header?.datesToCheck).toBe(3));
  expect(getTimelineDatesToCheck).toHaveBeenCalledWith({ albumId: 'mixed' });

  owners.header!.onFixDates!();
  await waitFor(() => expect(libraryItemsFixture.changeDates).toHaveBeenCalledWith(['a', 'b', 'c']));
  expect(getTimeBucket).toHaveBeenCalledWith({
    albumId: 'mixed',
    timeBucket: '2000-01-01',
    datesToCheck: TimelineDatesToCheck.Only,
    take: 2,
  });

  // A date set by hand is no longer one to check: the count is read again
  vi.mocked(getTimelineDatesToCheck).mockResolvedValue({ count: 0, years: [], timeBuckets: [], pages: [] });
  libraryItemsFixture.onApplied!('change-date', ['a', 'b', 'c']);
  await waitFor(() => expect(owners.header?.datesToCheck).toBe(0));

  // Photos added to the album: the count is read again
  vi.mocked(getAlbumInfo).mockResolvedValue(mixed);
  vi.mocked(getTimelineDatesToCheck).mockResolvedValue({ count: 1, years: [2031], timeBuckets: ['2031-06-01'] });
  eventManager.emit('AlbumAddAssets', { albumIds: ['mixed'], assetIds: ['added'] });
  await waitFor(() => expect(owners.header?.datesToCheck).toBe(1));
});

describe('an album made from a folder (FL-1852)', () => {
  const folderAlbum = () =>
    albumFactory.build({ id: 'folder', kind: AlbumKind.Album, albumName: 'Shoot', fromFolder: true });

  it('keeps Select all to what its grid shows when its folders could not be read', async () => {
    vi.mocked(getAlbumFolders).mockRejectedValue(new Error('offline'));
    render(AlbumPage, { data: data(folderAlbum()) as never });
    // without the sections the request is an ordinary album's
    await waitFor(() => expect(albumLibraryFixture.options).not.toHaveProperty('albumSections'));
    expect(albumLibraryFixture.selectAll).toBe('shown');
  });

  it('is still one after an edit, whichever way the answer arrives', async () => {
    vi.mocked(getAlbumFolders).mockResolvedValue({ folders: [], sections: [], versionsChanged: false } as never);
    render(AlbumPage, { data: data(folderAlbum()) as never });
    await waitFor(() => expect(albumLibraryFixture.selectAll).toBe('shown'));
    const answer = (albumName: string) =>
      albumFactory.build({ id: 'folder', kind: AlbumKind.Album, albumName, fromFolder: undefined });
    const patched = (albumName: string) => {
      const { fromFolder: _, ...rest } = answer(albumName);
      return rest as AlbumResponseDto;
    };

    owners.header!.onAlbumChange(patched('Renamed here'));
    await waitFor(() => expect(owners.header!.album.albumName).toBe('Renamed here'));
    eventManager.emit('AlbumUpdate', patched('Renamed in the sidebar'));
    await waitFor(() => expect(owners.header!.album.albumName).toBe('Renamed in the sidebar'));

    expect(albumLibraryFixture.selectAll).toBe('shown');
    expect(albumLibraryFixture.options).toMatchObject({ albumSections: true });
  });
});

it('keeps what only reading an album tells after an edit: smart state, text cards, contributors', async () => {
  const read = {
    isSmart: true,
    smartRuleId: 'rule',
    textCards: [{ id: 'card' }],
    contributorCounts: [{ userId: 'owner', assetCount: 2 }],
    recovered: true,
  };
  const base = albumFactory.build({ id: 'smart', kind: AlbumKind.Album });
  render(AlbumPage, { data: data({ ...base, ...read } as never) as never });
  await waitFor(() => expect(owners.header).toBeDefined());
  expect(albumLibraryFixture.selectAll).toBe('loaded');

  owners.header!.onAlbumChange({ ...base, albumName: 'Renamed' });
  await waitFor(() => expect(owners.header!.album).toMatchObject({ ...read, albumName: 'Renamed' }));
});
