import { LibraryViewScope, type AlbumTreeResponseDto } from '@frameleaf/sdk';
import { invalidate } from '$app/navigation';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { loadAlbumTree, openAlbumDirectory, refreshAlbumTrees } from '$lib/frameleaf/album-tree-cache';
import { eventManager } from '$lib/managers/event-manager.svelte';
import { deferredPromise } from '@test-data/deferred';

vi.mock('$app/navigation', () => ({ invalidate: vi.fn().mockResolvedValue(undefined) }));

const tree = (name: string) =>
  ({ albums: [{ id: name }], collections: [], spaces: [] }) as unknown as AlbumTreeResponseDto;

describe('album tree cache (FL-1596)', () => {
  beforeEach(() => {
    vi.mocked(invalidate).mockClear();
    sdkMock.getAlbumTree.mockReset();
    sdkMock.getAlbumRail.mockReset();
    // each test starts empty
    eventManager.emit('AuthLogout');
  });

  it('answers a revisit at once and re-runs the loaders only when the tree changed', async () => {
    sdkMock.getAlbumTree.mockResolvedValue(tree('a'));
    await expect(loadAlbumTree()).resolves.toEqual(tree('a'));

    // unchanged in the background: no re-run
    await expect(loadAlbumTree()).resolves.toEqual(tree('a'));
    await vi.waitFor(() => expect(sdkMock.getAlbumTree).toHaveBeenCalledTimes(2));
    await Promise.resolve();
    expect(invalidate).not.toHaveBeenCalled();

    // changed in the background: the cached tree first, then one re-run that reads nothing again
    sdkMock.getAlbumTree.mockResolvedValue(tree('b'));
    await expect(loadAlbumTree()).resolves.toEqual(tree('a'));
    await vi.waitFor(() => expect(invalidate).toHaveBeenCalledExactlyOnceWith('album:data'));
    await expect(loadAlbumTree()).resolves.toEqual(tree('b'));
    expect(sdkMock.getAlbumTree).toHaveBeenCalledTimes(3);
  });

  it('keeps each workspace apart', async () => {
    sdkMock.getAlbumTree.mockImplementation(({ libraryScope }) => Promise.resolve(tree(libraryScope ?? 'library')));
    await expect(loadAlbumTree()).resolves.toEqual(tree('library'));
    await expect(loadAlbumTree(LibraryViewScope.Design)).resolves.toEqual(tree(LibraryViewScope.Design));
  });

  it('waits for a new tree after an edit or an access change', async () => {
    sdkMock.getAlbumTree.mockResolvedValue(tree('a'));
    await loadAlbumTree();

    sdkMock.getAlbumTree.mockResolvedValue(tree('edited'));
    await refreshAlbumTrees();
    expect(invalidate).toHaveBeenCalledWith('album:data');
    await expect(loadAlbumTree()).resolves.toEqual(tree('edited'));

    sdkMock.getAlbumTree.mockResolvedValue(tree('other account'));
    eventManager.emit('AuthLogout');
    await expect(loadAlbumTree()).resolves.toEqual(tree('other account'));
  });

  it('drops a tree read under the old access', async () => {
    let resolve!: (value: AlbumTreeResponseDto) => void;
    sdkMock.getAlbumTree.mockReturnValue(new Promise((done) => (resolve = done)));
    const pending = loadAlbumTree();
    eventManager.emit('SessionLocked');
    resolve(tree('unlocked'));
    await pending;

    sdkMock.getAlbumTree.mockResolvedValue(tree('locked'));
    await expect(loadAlbumTree()).resolves.toEqual(tree('locked'));
  });

  it.each([
    ['a leave', () => eventManager.emit('AlbumUserDelete', { albumId: 'left', userId: 'me' })],
    ['a delete', () => eventManager.emit('AlbumDelete', tree('left').albums[0] as never)],
  ])('reads the tree again after %s, and a check already running changes nothing (FL-2252)', async (_name, act) => {
    sdkMock.getAlbumTree.mockResolvedValue(tree('left'));
    await loadAlbumTree();

    // a revisit answers the cached tree and starts a background check, still holding the album
    let finish!: (value: AlbumTreeResponseDto) => void;
    sdkMock.getAlbumTree.mockReturnValueOnce(new Promise((done) => (finish = done)));
    await loadAlbumTree();
    act();

    // the next page waits for a tree without the album instead of showing the stale one
    sdkMock.getAlbumTree.mockResolvedValue(tree('after'));
    await expect(loadAlbumTree()).resolves.toEqual(tree('after'));
    finish(tree('stale'));
    await Promise.resolve();
    await Promise.resolve();
    expect(invalidate).not.toHaveBeenCalled();
  });

  describe('the Albums page', () => {
    const slim = {
      albums: [
        {
          id: 'a',
          albumName: 'Trip',
          kind: 'album',
          parentId: null,
          role: 'owner',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    } as never;

    it('opens on the slim list, then once more when the full tree arrives', async () => {
      const full = deferredPromise<AlbumTreeResponseDto>();
      sdkMock.getAlbumRail.mockResolvedValue(slim);
      sdkMock.getAlbumTree.mockReturnValue(full.promise);

      const first = await openAlbumDirectory();
      expect(first).toMatchObject({ partial: true, tree: { albums: [{ id: 'a', albumName: 'Trip' }] } });
      expect(invalidate).not.toHaveBeenCalled();

      const completed = first.complete?.();
      full.resolve(tree('a'));
      await completed;
      expect(invalidate).toHaveBeenCalledExactlyOnceWith('album:data');
      await expect(openAlbumDirectory()).resolves.toEqual({ tree: tree('a'), partial: false });
      expect(sdkMock.getAlbumTree).toHaveBeenCalledOnce();
    });

    it('asks for the re-run only once the page is on screen, when the full tree arrived before that', async () => {
      const full = deferredPromise<AlbumTreeResponseDto>();
      sdkMock.getAlbumRail.mockResolvedValue(slim);
      sdkMock.getAlbumTree.mockReturnValue(full.promise);

      const first = await openAlbumDirectory();
      full.resolve(tree('a'));
      await full.promise;
      await new Promise((resolve) => setTimeout(resolve, 0));
      // the loader is still running here: SvelteKit would drop this re-run
      expect(invalidate).not.toHaveBeenCalled();

      await first.complete?.();
      expect(invalidate).toHaveBeenCalledExactlyOnceWith('album:data');
      await expect(openAlbumDirectory()).resolves.toEqual({ tree: tree('a'), partial: false });
      expect(sdkMock.getAlbumTree).toHaveBeenCalledOnce();
    });

    it('waits for the full tree after an edit, and keeps nothing read before it', async () => {
      const before = deferredPromise<AlbumTreeResponseDto>();
      sdkMock.getAlbumRail.mockResolvedValue(slim);
      sdkMock.getAlbumTree.mockReturnValueOnce(before.promise);
      await openAlbumDirectory();

      sdkMock.getAlbumTree.mockResolvedValue(tree('edited'));
      await refreshAlbumTrees();
      before.resolve(tree('before'));
      await expect(openAlbumDirectory()).resolves.toEqual({ tree: tree('edited'), partial: false });
      await expect(loadAlbumTree()).resolves.toEqual(tree('edited'));
    });

    it('waits for the full tree when the slim list cannot be read', async () => {
      sdkMock.getAlbumRail.mockRejectedValue(new Error('offline'));
      sdkMock.getAlbumTree.mockResolvedValue(tree('a'));
      await expect(openAlbumDirectory()).resolves.toEqual({ tree: tree('a'), partial: false });
    });

    it('never shows names read before the library locked', async () => {
      const before = deferredPromise<typeof slim>();
      sdkMock.getAlbumRail.mockReturnValueOnce(before.promise as never);
      sdkMock.getAlbumTree.mockReturnValueOnce(new Promise(() => {}));
      const opening = openAlbumDirectory();
      eventManager.emit('SessionLocked');
      sdkMock.getAlbumRail.mockResolvedValue({ albums: [] });
      sdkMock.getAlbumTree.mockResolvedValue(tree('locked'));
      before.resolve(slim);
      await expect(opening).resolves.toEqual({ tree: tree('locked'), partial: false });
    });
  });
});
