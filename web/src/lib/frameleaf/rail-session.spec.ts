import { AlbumKind, AlbumUserRole, LibraryViewScope } from '@frameleaf/sdk';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { loadCommandCatalogue } from '$lib/frameleaf/command-index';
import { railSession } from '$lib/frameleaf/rail-session.svelte';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { eventManager } from '$lib/managers/event-manager.svelte';
import { albumFactory } from '@test-data/factories/album-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';

const rail = (...names: string[]) => ({
  albums: names.map((albumName) => ({
    id: albumName,
    albumName,
    parentId: null,
    kind: AlbumKind.Album,
    icon: null,
    color: null,
    sortOrder: null,
    role: AlbumUserRole.Owner,
    shared: false,
    isLocked: false,
    isSmart: false,
    smartRuleId: null,
    assetCount: 0,
    bookmarkCount: 0,
  })),
});
const hierarchy = (...names: string[]) => ({
  roots: names.map((albumName) => ({
    album: albumFactory.build({ id: albumName, albumName, kind: AlbumKind.Album }),
    children: [],
  })),
});
const names = (scope = '') => railSession.albums[scope]?.records.map(({ albumName }) => albumName);
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
};

/** FL-1796: the rail's tree is kept for the session and dropped when access changes. */
describe('railSession', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    authManager.setUser(userAdminFactory.build());
    railSession.reset();
  });
  afterEach(() => authManager.reset());

  it('keeps each workspace its own tree', async () => {
    sdkMock.getAlbumRail.mockResolvedValueOnce(rail('Trips') as never);
    await railSession.refreshAlbums();
    sdkMock.getAlbumRail.mockResolvedValueOnce(rail('Moodboard') as never);
    await railSession.refreshAlbums(LibraryViewScope.Design);

    expect(sdkMock.getAlbumRail).toHaveBeenNthCalledWith(1, {});
    expect(sdkMock.getAlbumRail).toHaveBeenNthCalledWith(2, { libraryScope: LibraryViewScope.Design });
    expect(names()).toEqual(['Trips']);
    expect(names(LibraryViewScope.Design)).toEqual(['Moodboard']);
  });

  it('keeps the newest read asked, whichever answers last', async () => {
    const before = deferred<never>();
    const after = deferred<never>();
    sdkMock.getAlbumRail.mockReturnValueOnce(before.promise).mockReturnValueOnce(after.promise);
    const first = railSession.refreshAlbums();
    const second = railSession.refreshAlbums();
    after.resolve(rail('After the move') as never);
    await second;
    before.resolve(rail('Before the move') as never);
    await first;
    expect(names()).toEqual(['After the move']);
  });

  it('keeps the last tree and reports a failed read', async () => {
    sdkMock.getAlbumRail.mockResolvedValueOnce(rail('Trips') as never);
    await railSession.refreshAlbums();
    sdkMock.getAlbumRail.mockRejectedValueOnce(new Error('offline'));
    await expect(railSession.refreshAlbums()).rejects.toThrow('offline');
    expect(names()).toEqual(['Trips']);
  });

  it.each(['SessionLocked', 'AuthLogout'] as const)(
    'drops everything on %s, and an answer still on its way',
    async (event) => {
      sdkMock.getAlbumRail.mockResolvedValueOnce(rail('Trips') as never);
      await railSession.refreshAlbums();
      const late = deferred<never>();
      sdkMock.getAlbumRail.mockReturnValueOnce(late.promise);
      const pending = railSession.refreshAlbums();

      eventManager.emit(event);
      late.resolve(rail('Locked album') as never);
      await pending;

      expect(railSession.albums).toEqual({});
    },
  );

  it('forgets one workspace before a change that may take albums away', async () => {
    sdkMock.getAlbumRail.mockResolvedValue(rail('Trips') as never);
    await railSession.refreshAlbums();
    await railSession.refreshAlbums(LibraryViewScope.Design);
    railSession.dropAlbums();
    expect(names()).toBeUndefined();
    expect(names(LibraryViewScope.Design)).toEqual(['Trips']);
  });

  it('reads the full albums only when asked, once until the tree changes', async () => {
    sdkMock.getAlbumRail.mockResolvedValue(rail('Trips') as never);
    sdkMock.getAlbumHierarchy.mockResolvedValue(hierarchy('Trips') as never);
    await railSession.refreshAlbums();
    expect(sdkMock.getAlbumHierarchy).not.toHaveBeenCalled();

    const [first, second] = await Promise.all([railSession.fullAlbums(), railSession.fullAlbums()]);
    expect(first.map(({ albumName }) => albumName)).toEqual(['Trips']);
    expect(second).toBe(first);
    expect(sdkMock.getAlbumHierarchy).toHaveBeenCalledTimes(1);

    // the same answer again keeps what was read
    await railSession.refreshAlbums();
    await railSession.fullAlbums();
    expect(sdkMock.getAlbumHierarchy).toHaveBeenCalledTimes(1);

    sdkMock.getAlbumRail.mockResolvedValue(rail('Trips', 'Hikes') as never);
    await railSession.refreshAlbums();
    await railSession.fullAlbums();
    expect(sdkMock.getAlbumHierarchy).toHaveBeenCalledTimes(2);
  });

  it('keeps the same tree, unredrawn, when the rail list has not changed', async () => {
    sdkMock.getAlbumRail.mockResolvedValue(rail('Trips') as never);
    await railSession.refreshAlbums();
    const first = railSession.albums[''];
    await railSession.refreshAlbums();
    expect(railSession.albums['']).toBe(first);
  });

  it('never hands out full albums read before the access changed', async () => {
    let answer!: (value: never) => void;
    sdkMock.getAlbumHierarchy.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const first = railSession.fullAlbums();
    const second = railSession.fullAlbums();
    eventManager.emit('SessionLocked');
    answer(hierarchy('Locked album') as never);
    // every caller, not only the first
    await expect(first).resolves.toEqual([]);
    await expect(second).resolves.toEqual([]);
  });

  it('answers from the kept list, and reads it when nothing is kept', async () => {
    sdkMock.getAlbumRail.mockResolvedValue(rail('Trips') as never);
    expect((await railSession.loadAlbums()).map(({ id }) => id)).toEqual(['Trips']);
    await railSession.loadAlbums();
    expect(sdkMock.getAlbumRail).toHaveBeenCalledOnce();

    railSession.reset();
    sdkMock.getAlbumRail.mockRejectedValue(new Error('offline'));
    await expect(railSession.loadAlbums()).rejects.toThrow('offline');
  });

  it('waits for the newer read that replaced its own', async () => {
    const before = deferred<never>();
    const after = deferred<never>();
    sdkMock.getAlbumRail.mockReturnValueOnce(before.promise).mockReturnValueOnce(after.promise);
    const loaded = railSession.loadAlbums();
    const newer = railSession.refreshAlbums();
    before.resolve(rail('Before') as never);
    after.resolve(rail('After') as never);
    await newer;
    expect((await loaded).map(({ id }) => id)).toEqual(['After']);
  });

  it('reads kept albums again behind the answer when asked to, and keeps them if that fails', async () => {
    sdkMock.getAlbumRail.mockResolvedValueOnce(rail('Trips') as never);
    await railSession.loadAlbums();
    sdkMock.getAlbumRail.mockResolvedValueOnce(rail('Trips', 'New') as never);
    expect((await railSession.loadAlbums(undefined, { refresh: true })).map(({ id }) => id)).toEqual(['Trips']);
    await vi.waitFor(() => expect(names()).toEqual(['Trips', 'New']));

    sdkMock.getAlbumRail.mockRejectedValueOnce(new Error('offline'));
    await railSession.loadAlbums(undefined, { refresh: true });
    expect(names()).toEqual(['Trips', 'New']);
  });

  it('forgets covers when library access changes, and drops an answer from before it', async () => {
    const answer = deferred<never>();
    sdkMock.getAlbumStats.mockResolvedValueOnce({
      albums: [{ id: 'Trips', assetCount: 1, albumThumbnailAssetId: 'cover' }],
    });
    await railSession.loadCovers(['Trips']);
    expect(railSession.covers.get('Trips')).toBe('cover');

    sdkMock.getAlbumStats.mockReturnValueOnce(answer.promise);
    const late = railSession.loadCovers(['Secret']);
    eventManager.emit('SessionLocked');
    answer.resolve({ albums: [{ id: 'Secret', assetCount: 1, albumThumbnailAssetId: 'locked-cover' }] } as never);
    await late;
    expect(railSession.covers.size).toBe(0);
  });

  it('lists albums as the pickers do, without the smart albums the person hid', async () => {
    const { albums } = rail('Trips', 'Hidden');
    sdkMock.getAlbumRail.mockResolvedValue({ albums: [albums[0], { ...albums[1], isHidden: true }] } as never);
    expect((await railSession.loadListed()).map(({ id }) => id)).toEqual(['Trips']);
    expect(railSession.listed(LibraryViewScope.Design)).toEqual([]);
  });

  it('asks for the covers of rows drawn together in one request', async () => {
    sdkMock.getAlbumStats.mockResolvedValue({ albums: [] });
    railSession.wantCover('a');
    railSession.wantCover('b');
    railSession.wantCover('a');
    await vi.waitFor(() => expect(sdkMock.getAlbumStats).toHaveBeenCalled());
    expect(sdkMock.getAlbumStats.mock.calls).toEqual([[{ albumStatsDto: { albumIds: ['a', 'b'] } }]]);
  });

  it('asks for no cover once the library locked before the request went out', async () => {
    railSession.wantCover('Secret');
    eventManager.emit('SessionLocked');
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(sdkMock.getAlbumStats).not.toHaveBeenCalled();
  });

  it('lets the palette find any album by name without reading the list again for each letter', async () => {
    const many = Array.from({ length: 200 }, (_, index) => `Trip ${index}`);
    sdkMock.getAlbumRail.mockResolvedValue(rail(...many, 'Zermatt') as never);
    sdkMock.getAllPeople.mockResolvedValue({ people: [] } as never);
    sdkMock.searchPerson.mockResolvedValue([]);
    for (const term of ['', 'z', 'zer']) {
      await loadCommandCatalogue(term);
    }
    const { albums } = await loadCommandCatalogue('zerm');
    expect(albums[0].albumName).toBe('Zermatt');
    expect(albums).toHaveLength(60);
    expect(sdkMock.getAlbumRail).toHaveBeenCalledOnce();
    expect(sdkMock.getAlbumTree).not.toHaveBeenCalled();
  });

  it('shows an album’s own count until the list has caught up with a change (FL-2512)', async () => {
    const answer = (assetCount: number) => {
      const { albums } = rail('Moodboard');
      return { albums: [{ ...albums[0], assetCount }] } as never;
    };
    const count = () => railSession.albums['']?.records[0].assetCount;
    sdkMock.getAlbumRail.mockResolvedValue(answer(3));
    await railSession.refreshAlbums();
    expect(count()).toBe(3);

    // a card was dropped on it: the list still answers from its stored number
    sdkMock.getAlbumInfo.mockResolvedValue(albumFactory.build({ id: 'Moodboard', assetCount: 4 }));
    await railSession.recount(['Moodboard']);
    await railSession.refreshAlbums();
    expect(count()).toBe(4);
    await railSession.refreshAlbums();
    expect(count()).toBe(4);

    // the list moved on, and is believed again
    sdkMock.getAlbumRail.mockResolvedValue(answer(6));
    await railSession.refreshAlbums();
    expect(count()).toBe(6);
  });

  it('keeps the list’s number when an album cannot be counted (FL-2512)', async () => {
    sdkMock.getAlbumRail.mockResolvedValue(rail('Moodboard') as never);
    sdkMock.getAlbumInfo.mockRejectedValue(new Error('gone'));
    await railSession.recount(['Moodboard']);
    await railSession.refreshAlbums();
    expect(railSession.albums['']?.records[0].assetCount).toBe(0);
  });
});
