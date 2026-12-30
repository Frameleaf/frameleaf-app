import { LibraryAssetItemKind, LibraryBookmarkItemKind, LibraryScope, type LibraryItemDto } from '@frameleaf/sdk';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { eventManager } from '$lib/managers/event-manager.svelte';
import {
  organizeIntoAlbums,
  organizeLibraryItems,
  ownsLibrarySelection,
  rateLibraryItems,
  setLibraryItemsScope,
  restoreLibraryItems,
  trashLibraryItems,
} from './library-item-organization';

const items = [
  { kind: LibraryAssetItemKind.Asset, asset: { id: 'same', ownerId: 'owner' } },
  { kind: LibraryBookmarkItemKind.Bookmark, bookmark: { id: 'same', ownerId: 'owner' } },
] as LibraryItemDto[];
beforeEach(() => vi.clearAllMocks());
it('sends each kind to its own album endpoint and accepts existing memberships', async () => {
  sdkMock.addAssetsToAlbum.mockResolvedValue([{ id: 'same', success: true }]);
  sdkMock.addBookmarksToAlbum.mockResolvedValue([{ id: 'same', success: false, error: 'duplicate' as never }]);
  await organizeLibraryItems(items, ['same', 'bookmark:same'], 'owner', { albumId: 'album' }, () => true);
  expect(sdkMock.addAssetsToAlbum).toHaveBeenCalledWith({ id: 'album', bulkIdsDto: { ids: ['same'] } });
  expect(sdkMock.addBookmarksToAlbum).toHaveBeenCalledWith({ id: 'album', bookmarkIdsDto: { ids: ['same'] } });
});
it('keeps trying after one album refuses, and says which albums took the items', async () => {
  sdkMock.addAssetsToAlbum.mockImplementation(({ id }) =>
    Promise.resolve([
      { id: 'same', success: id !== 'refuses', error: id === 'refuses' ? ('no_permission' as never) : undefined },
    ]),
  );
  await expect(organizeIntoAlbums(items, ['same'], 'owner', ['refuses', 'takes'], () => true)).resolves.toEqual({
    added: ['takes'],
    failed: ['refuses'],
  });
  expect(sdkMock.addAssetsToAlbum).toHaveBeenCalledTimes(2);
});
it('stops at once when the page changes during a several-album add', async () => {
  await expect(organizeIntoAlbums(items, ['same'], 'owner', ['one', 'two'], () => false)).rejects.toThrow();
  expect(sdkMock.addAssetsToAlbum).not.toHaveBeenCalled();
});
it('says what went in or out, so every count follows, and nothing when nothing changed (FL-2512)', async () => {
  const heard: unknown[] = [];
  const stop = eventManager.on({
    AlbumAddAssets: (change) => void heard.push(['add', change]),
    AlbumRemoveAssets: (change) => void heard.push(['remove', change]),
    BookmarksChange: () => void heard.push(['links']),
  });
  sdkMock.addAssetsToAlbum.mockResolvedValue([{ id: 'same', success: true }]);
  sdkMock.addBookmarksToAlbum.mockResolvedValue([{ id: 'same', success: true }]);
  sdkMock.removeAssetFromAlbum.mockResolvedValue([{ id: 'same', success: true }]);
  await organizeLibraryItems(items, ['same', 'bookmark:same'], 'owner', { albumId: 'album' }, () => true);
  await organizeLibraryItems(items, ['same'], 'owner', { albumId: 'album' }, () => true, 'remove');
  const change = { assetIds: ['same'], albumIds: ['album'] };
  expect(heard).toEqual([['add', change], ['links'], ['remove', change]]);

  sdkMock.addAssetsToAlbum.mockResolvedValue([{ id: 'same', success: false, error: 'duplicate' as never }]);
  await organizeLibraryItems(items, ['same'], 'owner', { albumId: 'album' }, () => true);
  expect(heard).toHaveLength(3);
  stop();
});
it('adds bookmark tags without replacing existing tags', async () => {
  await organizeLibraryItems(items, ['bookmark:same'], 'owner', { tagIds: ['new'] }, () => true);
  expect(sdkMock.addBookmarkTags).toHaveBeenCalledWith({ id: 'same', bookmarkTagsDto: { ids: ['new'] } });
  expect(sdkMock.bulkTagAssets).not.toHaveBeenCalled();
});
it('stops before writing when the account or permission boundary has changed', async () => {
  await expect(
    organizeLibraryItems(items, ['bookmark:same'], 'owner', { albumId: 'album' }, () => false),
  ).rejects.toThrow();
  expect(sdkMock.addBookmarksToAlbum).not.toHaveBeenCalled();
});

it('removes mixed album memberships without deleting either original', async () => {
  sdkMock.removeAssetFromAlbum.mockResolvedValue([{ id: 'same', success: true }]);
  sdkMock.removeBookmarksFromAlbum.mockResolvedValue([{ id: 'same', success: true }]);
  await organizeLibraryItems(items, ['same', 'bookmark:same'], 'owner', { albumId: 'album' }, () => true, 'remove');
  expect(sdkMock.removeAssetFromAlbum).toHaveBeenCalledWith({ id: 'album', bulkIdsDto: { ids: ['same'] } });
  expect(sdkMock.removeBookmarksFromAlbum).toHaveBeenCalledWith({ id: 'album', bookmarkIdsDto: { ids: ['same'] } });
  expect(sdkMock.deleteAssets).not.toHaveBeenCalled();
  expect(sdkMock.trashBookmark).not.toHaveBeenCalled();
});

it('batches a large mixed selection without losing or duplicating either kind', async () => {
  const selected = Array.from({ length: 501 }, (_, index) => String(index));
  const largeItems = selected.flatMap((id) => [
    { ...items[0], asset: { id, ownerId: 'owner' } },
    { ...items[1], bookmark: { id, ownerId: 'owner' } },
  ]) as LibraryItemDto[];
  sdkMock.addAssetsToAlbum.mockResolvedValue([]);
  sdkMock.addBookmarksToAlbum.mockResolvedValue([]);
  await organizeLibraryItems(
    largeItems,
    selected.flatMap((id) => [id, `bookmark:${id}`]),
    'owner',
    { albumId: 'album' },
    () => true,
  );
  expect(sdkMock.addAssetsToAlbum.mock.calls.map(([request]) => request.bulkIdsDto.ids.length)).toEqual([500, 1]);
  expect(sdkMock.addBookmarksToAlbum.mock.calls.flatMap(([request]) => request.bookmarkIdsDto.ids)).toEqual(selected);
  expect(sdkMock.deleteAssets).not.toHaveBeenCalled();
  expect(sdkMock.trashBookmark).not.toHaveBeenCalled();
});

it('stops the rest of a mixed organization after access changes during the first write', async () => {
  let current = true;
  sdkMock.addAssetsToAlbum.mockImplementation(async () => {
    current = false;
    return [];
  });
  await expect(
    organizeLibraryItems(items, ['same', 'bookmark:same'], 'owner', { albumId: 'album' }, () => current),
  ).rejects.toThrow('Library access changed');
  expect(sdkMock.addBookmarksToAlbum).not.toHaveBeenCalled();
});

describe('Boards selection changes', () => {
  const owned = [
    { kind: LibraryAssetItemKind.Asset, asset: { id: 'file', ownerId: 'owner' } },
    { kind: LibraryBookmarkItemKind.Bookmark, bookmark: { id: 'link', ownerId: 'owner' } },
  ] as LibraryItemDto[];
  const keys = ['file', 'bookmark:link'];

  it('rates files and links together, including Rejected', async () => {
    await rateLibraryItems(owned, keys, 'owner', -1, () => true);
    expect(sdkMock.updateAssets).toHaveBeenCalledWith({ assetBulkUpdateDto: { ids: ['file'], rating: -1 } });
    expect(sdkMock.updateBookmark).toHaveBeenCalledWith({ id: 'link', bookmarkUpdateDto: { rating: -1 } });
  });

  it('shows files in Photos too without touching links', async () => {
    await setLibraryItemsScope(owned, keys, 'owner', LibraryScope.Both, () => true);
    expect(sdkMock.updateAssets).toHaveBeenCalledWith({ assetBulkUpdateDto: { ids: ['file'], libraryScope: 'both' } });
    expect(sdkMock.updateBookmark).not.toHaveBeenCalled();
  });

  it('moves both kinds to the trash', async () => {
    const moved = await trashLibraryItems(owned, keys, 'owner', () => true);
    expect(sdkMock.deleteAssets).toHaveBeenCalledWith({ assetBulkDeleteDto: { ids: ['file'] } });
    expect(sdkMock.trashBookmark).toHaveBeenCalledWith({ id: 'link' });
    // FL-2026: Undo brings back exactly what moved
    await restoreLibraryItems(moved);
    expect(sdkMock.restoreAssets).toHaveBeenCalledExactlyOnceWith({ bulkIdsDto: { ids: ['file'] } });
    expect(sdkMock.restoreBookmark).toHaveBeenCalledExactlyOnceWith({ id: 'link' });
  });

  it('moves and undoes what it can when one item fails (FL-2026)', async () => {
    const links = ['one', 'two', 'three'].map((id) => ({
      kind: LibraryBookmarkItemKind.Bookmark,
      bookmark: { id, ownerId: 'owner' },
    })) as LibraryItemDto[];
    const linkKeys = ['bookmark:one', 'bookmark:two', 'bookmark:three'];
    sdkMock.trashBookmark.mockImplementation(({ id }) =>
      id === 'two' ? Promise.reject(new Error('no')) : (Promise.resolve() as never),
    );
    const moved = await trashLibraryItems(links, linkKeys, 'owner', () => true);
    expect(moved).toEqual({ assets: [], bookmarks: ['one', 'three'], failed: true });

    sdkMock.restoreBookmark.mockRejectedValueOnce(new Error('gone'));
    await expect(restoreLibraryItems(moved)).rejects.toThrow('gone');
    expect(sdkMock.restoreBookmark.mock.calls.map(([{ id }]) => id)).toEqual(['one', 'three']);

    sdkMock.trashBookmark.mockRejectedValue(new Error('offline'));
    await expect(trashLibraryItems(links, linkKeys, 'owner', () => true)).rejects.toThrow('offline');
    sdkMock.trashBookmark.mockReset();
  });

  it("refuses to change someone else's item", async () => {
    const shared = [
      { kind: LibraryAssetItemKind.Asset, asset: { id: 'file', ownerId: 'partner' } },
    ] as LibraryItemDto[];
    expect(ownsLibrarySelection(shared, ['file'], 'owner')).toBe(false);
    expect(ownsLibrarySelection(owned, keys, 'owner')).toBe(true);
    await expect(trashLibraryItems(shared, ['file'], 'owner', () => true)).rejects.toThrow();
    expect(sdkMock.deleteAssets).not.toHaveBeenCalled();
  });
});

describe('taking items out of an album, when part of it fails (FL-2512)', () => {
  const ids = Array.from({ length: 501 }, (_, index) => String(index));
  const many = ids.map((id) => ({ ...items[0], asset: { id, ownerId: 'owner' } })) as LibraryItemDto[];
  const take = () => organizeLibraryItems(many, ids, 'owner', { albumId: 'album' }, () => true, 'remove');
  const outcome = (rows: { id: string; success: boolean }[]) =>
    [true, false].map((success) => rows.filter((row) => row.success === success).length);
  const all = (request: { bulkIdsDto: { ids: string[] } }) =>
    Promise.resolve(request.bulkIdsDto.ids.map((id) => ({ id, success: true })));

  it('says what came out when a later batch fails', async () => {
    sdkMock.removeAssetFromAlbum.mockReset().mockImplementationOnce(all).mockRejectedValueOnce(new Error('offline'));
    expect(outcome(await take())).toEqual([500, 1]);
  });

  it('goes on after one item that is refused', async () => {
    sdkMock.removeAssetFromAlbum
      .mockReset()
      .mockImplementationOnce(async (request) => {
        const rows = await all(request);
        return [{ id: rows[0].id, success: false, error: 'no_permission' as never }, ...rows.slice(1)];
      })
      .mockImplementationOnce(all);
    expect(outcome(await take())).toEqual([500, 1]);
  });

  it('fails when nothing came out', async () => {
    sdkMock.removeAssetFromAlbum.mockReset().mockRejectedValue(new Error('offline'));
    await expect(take()).rejects.toThrow('offline');
  });
});
