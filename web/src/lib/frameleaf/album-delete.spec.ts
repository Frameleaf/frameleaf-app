import { AlbumKind } from '@frameleaf/sdk';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { albumFactory } from '@test-data/factories/album-factory';
import { deleteAlbumsWithUndo, treeWithoutDeleted, withoutDeleted } from './album-delete.svelte';

const session = vi.hoisted(() => ({ current: true, undo: undefined as undefined | (() => void) }));
vi.mock('$lib/managers/auth-manager.svelte', () => ({
  authManager: { captureSession: () => () => session.current },
}));
vi.mock('$lib/frameleaf/toast', () => ({
  TOAST_ACTION_TIMEOUT_MS: 8000,
  toastUndo: (_: string, undo: () => void) => (session.undo = undo),
}));

describe('deleting an album with Undo (FL-2485)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    session.current = true;
    sdkMock.deleteAlbum.mockResolvedValue(undefined as never);
  });
  afterEach(() => vi.useRealTimers());

  it('hides the album at once and deletes it only when Undo has gone', async () => {
    const album = albumFactory.build();
    deleteAlbumsWithUndo([album], 'Deleted');
    expect(withoutDeleted([album])).toEqual([]);
    await vi.advanceTimersByTimeAsync(8000);
    expect(sdkMock.deleteAlbum).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(sdkMock.deleteAlbum).toHaveBeenCalledTimes(1);
  });

  it('brings it back on Undo and never deletes it', async () => {
    const album = albumFactory.build();
    deleteAlbumsWithUndo([album], 'Deleted');
    session.undo?.();
    expect(withoutDeleted([album])).toEqual([album]);
    await vi.advanceTimersByTimeAsync(20_000);
    globalThis.dispatchEvent(new Event('pagehide'));
    expect(sdkMock.deleteAlbum).not.toHaveBeenCalled();
  });

  it('deletes when the page closes first, once', async () => {
    deleteAlbumsWithUndo([albumFactory.build()], 'Deleted');
    globalThis.dispatchEvent(new Event('pagehide'));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(sdkMock.deleteAlbum).toHaveBeenCalledTimes(1);
    expect(sdkMock.deleteAlbum).toHaveBeenCalledWith(expect.anything(), { keepalive: true });
  });

  it('deletes nothing for somebody who signed in since', async () => {
    deleteAlbumsWithUndo([albumFactory.build()], 'Deleted');
    session.current = false;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(sdkMock.deleteAlbum).not.toHaveBeenCalled();
  });

  it('keeps the albums of a deleted collection on the page', () => {
    const collection = albumFactory.build({ kind: AlbumKind.Collection });
    const inside = albumFactory.build({ parentId: collection.id });
    deleteAlbumsWithUndo([collection], 'Deleted');
    const tree = treeWithoutDeleted({
      collections: [{ collection, albums: [inside], albumCount: 1, assetCount: 0 }],
      albums: [],
      spaces: [],
    });
    expect(tree.collections).toEqual([]);
    expect(tree.albums.map(({ id }) => id)).toEqual([inside.id]);
    session.undo?.();
  });
});
