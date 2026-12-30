import { AccessRepository } from 'src/repositories/access.repository.js';
import { BookmarkRepository } from 'src/repositories/bookmark.repository.js';
import { AlbumItemsService } from 'src/services/album-items.service.js';
import { BookmarkService } from 'src/services/bookmark.service.js';
import { emptyHiddenContentFilter } from 'src/utils/hidden-content.js';
import { AssetFactory } from 'test/factories/asset.factory.js';
import { authStub } from 'test/fixtures/auth.stub.js';
import { automock, getMocks } from 'test/utils.js';

describe('mixed album item pages', () => {
  const asset = { ...AssetFactory.create(), exifInfo: undefined, faces: undefined };
  const repo = automock(BookmarkRepository, { args: [{}] });
  const mocks = getMocks();
  const bookmarks = automock(BookmarkService, { args: [repo, mocks.access] });
  const service = new AlbumItemsService(
    repo,
    bookmarks,
    mocks.access as unknown as AccessRepository,
    mocks.asset as never,
  );
  const bookmark = { id: 'bookmark-id', title: 'Reference' } as never;
  beforeEach(() => {
    repo.resetAllMocks();
    bookmarks.resetAllMocks();
    mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set(['album']));
    mocks.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set());
    repo.getAlbumCounts.mockResolvedValue({ assetCount: 1, bookmarkCount: 1, itemCount: 2 });
  });

  it('continues across the kind boundary without repeating an asset', async () => {
    repo.getAlbumAssets.mockResolvedValueOnce([asset]).mockResolvedValueOnce([]);
    bookmarks.getForAlbum.mockResolvedValue([bookmark]);
    const first = await service.get(authStub.user1, 'album', { limit: 1 });
    expect(first.items.map(({ kind }) => kind)).toEqual(['asset']);
    expect(first.nextCursor).toEqual({ kind: 'asset', id: asset.id });
    const second = await service.get(authStub.user1, 'album', { limit: 1, afterKind: 'asset', afterId: asset.id });
    expect(second.items).toEqual([{ kind: 'bookmark', bookmark }]);
    expect(second.nextCursor).toBeNull();
    expect(second).toEqual(expect.objectContaining({ assetCount: 1, bookmarkCount: 1, itemCount: 2 }));
  });

  it("says which of the viewer's photos their Locked rules hide, so the album offers no link to them (FL-2513)", async () => {
    const own = { ...asset, ownerId: authStub.user1.user.id };
    repo.getAlbumAssets.mockResolvedValue([own]);
    bookmarks.getForAlbum.mockResolvedValue([bookmark]);
    mocks.asset.getHiddenContentAssetIds.mockResolvedValue(new Set([own.id]));
    const auth = {
      ...authStub.user1,
      session: { id: 'session', hasElevatedPermission: true } as never,
      suppressedContent: { ...emptyHiddenContentFilter(authStub.user1.user.id), personIds: ['person'] },
    };
    const { items } = await service.get(auth, 'album', { limit: 10 });
    expect(items[0]).toMatchObject({ kind: 'asset', asset: { id: own.id, hiddenByRules: true } });
  });

  it('does not restart the asset page after a bookmark cursor', async () => {
    bookmarks.getForAlbum.mockResolvedValue([]);
    expect(
      (await service.get(authStub.user1, 'album', { limit: 10, afterKind: 'bookmark', afterId: 'bookmark-id' })).items,
    ).toEqual([]);
    expect(repo.getAlbumAssets).not.toHaveBeenCalled();
    expect(bookmarks.getForAlbum).toHaveBeenCalledWith(authStub.user1, 'album', 'bookmark-id', 11);
  });

  it('does not return items or counts after album access is revoked', async () => {
    mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set());
    await expect(service.get(authStub.user1, 'album', { limit: 10 })).rejects.toThrow();
    expect(repo.getAlbumAssets).not.toHaveBeenCalled();
    expect(repo.getAlbumCounts).not.toHaveBeenCalled();
  });
});
