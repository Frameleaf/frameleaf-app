import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { ConnectService } from 'src/services/connect.service.js';
import { authStub } from 'test/fixtures/auth.stub.js';
import { newTestService } from 'test/utils.js';

const albumId = randomUUID();
const assetId = randomUUID();
const auth: AuthDto = {
  user: authStub.user1.user,
  oauthApp: {
    grantId: randomUUID(),
    clientId: randomUUID(),
    clientName: 'App',
    resource: 'https://library.example/api/connect',
    scopes: ['library:read', 'albums:write', 'tags:write'],
    accessPolicy: {
      version: 1,
      readAlbumIds: [albumId],
      allLibraryRead: false,
      writableAlbumIds: [albumId],
      writeWorkspaces: ['photo'],
    },
  },
};

describe('ConnectService additive writes', () => {
  const setup = () => {
    const { sut, mocks } = newTestService(ConnectService);
    const repo = {
      withGrantWrite: vi.fn((_auth, work, fence = (write: () => unknown) => write()) => fence(() => work(auth))),
      requireWritableAlbum: vi.fn().mockResolvedValue(undefined),
      requireReadableAssets: vi.fn().mockResolvedValue(undefined),
      asset: vi.fn().mockResolvedValue({ id: assetId, description: 'Updated', isFavorite: true, rating: 5 }),
      updateAlbum: vi
        .fn()
        .mockResolvedValue({ id: albumId, name: 'Renamed', workspace: 'photo', canRead: true, canWrite: true }),
      getAppTagIds: vi.fn().mockResolvedValue(['old-tag']),
      markAppTag: vi.fn().mockResolvedValue(undefined),
      assetComments: vi.fn().mockResolvedValue({ items: [] }),
      createAssetComment: vi.fn().mockResolvedValue({
        id: randomUUID(),
        albumId,
        authorName: auth.user.name,
        comment: 'Nice shot',
        isLiked: false,
        createdAt: new Date().toISOString(),
      }),
    };
    const albums = { addAssets: vi.fn().mockResolvedValue([{ id: assetId, success: true }]) };
    const tags = {
      create: vi.fn().mockResolvedValue({ id: 'tag' }),
      addAssets: vi.fn().mockResolvedValue([{ id: assetId, success: true }]),
      removeAssets: vi.fn().mockResolvedValue([{ id: assetId, success: true }]),
    };
    const assets = { update: vi.fn().mockResolvedValue(undefined) };
    Object.assign(sut, { connectRepository: repo, albumService: albums, tagService: tags, assetService: assets });
    return { sut, mocks, repo, albums, tags, assets };
  };

  it('binds connection identity only to the authenticated Library owner and grant', async () => {
    const { sut } = setup();
    Object.assign(sut, {
      systemMetadataRepository: { get: vi.fn().mockResolvedValue({ id: 'stable-server' }) },
      connectRepository: { albums: vi.fn().mockResolvedValue([]) },
    });
    const response = await sut.capabilities(auth);
    expect(response.connection).toEqual({ grantId: auth.oauthApp!.grantId, libraryUserId: auth.user.id });
    expect(response.displayIdentity).toEqual({ name: auth.user.name });
  });

  it('refuses an unreadable source before an additive album write', async () => {
    const { sut, repo, albums } = setup();
    repo.requireReadableAssets.mockRejectedValue(new NotFoundException());
    await expect(sut.addAssets(auth, albumId, { assetIds: [assetId] })).rejects.toBeInstanceOf(NotFoundException);
    expect(albums.addAssets).not.toHaveBeenCalled();
  });
  it('refuses a destination that is no longer writable', async () => {
    const { sut, repo, albums } = setup();
    repo.requireWritableAlbum.mockRejectedValue(new ForbiddenException());
    await expect(sut.addAssets(auth, albumId, { assetIds: [assetId] })).rejects.toBeInstanceOf(ForbiddenException);
    expect(albums.addAssets).not.toHaveBeenCalled();
  });
  it('adds only the authorized assets through the existing album service', async () => {
    const { sut, albums } = setup();
    await expect(sut.addAssets(auth, albumId, { assetIds: [assetId] })).resolves.toEqual([
      { id: assetId, success: true },
    ]);
    expect(albums.addAssets).toHaveBeenCalledWith(auth, albumId, { ids: [assetId] });
  });
  it('requires both read and write-target membership before tagging', async () => {
    const { sut, repo, tags } = setup();
    repo.requireReadableAssets.mockRejectedValue(new NotFoundException());
    await expect(sut.addTags(auth, assetId, { tags: ['Holiday'] })).rejects.toBeInstanceOf(NotFoundException);
    expect(tags.create).not.toHaveBeenCalled();
    expect(repo.requireReadableAssets).toHaveBeenCalledWith(auth, [assetId], true);
  });
  it('reports tag failure rather than claiming the asset was tagged', async () => {
    const { sut, tags } = setup();
    tags.addAssets.mockResolvedValue([{ id: assetId, success: false }] as never);
    await expect(sut.addTags(auth, assetId, { tags: ['Holiday'] })).rejects.toThrow();
  });
  it('updates writable asset metadata including GPS only after checking writable membership', async () => {
    const { sut, repo, assets } = setup();
    await expect(
      sut.updateAsset(auth, assetId, {
        description: 'Updated',
        isFavorite: true,
        rating: 5,
        latitude: 51.5074,
        longitude: -0.1278,
      }),
    ).resolves.toMatchObject({
      id: assetId,
      description: 'Updated',
      isFavorite: true,
      rating: 5,
    });
    expect(repo.requireReadableAssets).toHaveBeenCalledWith(auth, [assetId], true);
    expect(assets.update).toHaveBeenCalledWith(auth, assetId, {
      description: 'Updated',
      isFavorite: true,
      rating: 5,
      latitude: 51.5074,
      longitude: -0.1278,
    });
  });
  it('adds an app’s tags and removes the ones it gave earlier via TagService so EXIF tags and events stay in sync', async () => {
    const { sut, repo, tags } = setup();
    await expect(sut.replaceTags(auth, assetId, { tags: ['Wedding', 'Portrait'] })).resolves.toEqual({
      tagIds: ['tag', 'tag'],
    });
    expect(repo.requireReadableAssets).toHaveBeenCalledWith(auth, [assetId], true);
    expect(tags.create).toHaveBeenCalledTimes(2);
    expect(tags.addAssets).toHaveBeenCalledWith(auth, 'tag', { ids: [assetId] });
    expect(tags.removeAssets).toHaveBeenCalledWith(auth, 'old-tag', { ids: [assetId] });
  });
  it('updates writable album name, cover, custom sort order, and parentAlbumId after checking boundaries', async () => {
    const { sut, repo } = setup();
    const parentId = randomUUID();
    await expect(
      sut.updateAlbum(auth, albumId, {
        name: 'Renamed',
        albumThumbnailAssetId: assetId,
        assetOrder: [assetId],
        parentAlbumId: parentId,
      }),
    ).resolves.toMatchObject({ id: albumId, name: 'Renamed' });
    expect(repo.requireWritableAlbum).toHaveBeenCalledWith(auth, albumId);
    expect(repo.requireWritableAlbum).toHaveBeenCalledWith(auth, parentId);
    expect(repo.requireReadableAssets).toHaveBeenCalledWith(auth, [assetId]);
  });
  it('makes the edited fields a partner copy’s own in the same write, then passes them on', async () => {
    const { sut, mocks, repo } = setup();
    mocks.partnerOrigin.getIdsWithFollowers.mockResolvedValue([albumId]);
    await sut.updateAlbum(auth, albumId, { name: 'Renamed', parentAlbumId: null });
    const fields = ['title', 'parent'];
    expect(mocks.partnerOrigin.withOriginEdit).toHaveBeenCalledWith('album', [albumId], fields, expect.any(Function));
    expect(mocks.job.queueAll).toHaveBeenCalledWith([
      { name: 'PartnerPropagate', data: { kind: 'album', sourceId: albumId, fields } },
    ]);

    mocks.job.queueAll.mockClear();
    repo.updateAlbum.mockRejectedValue(new NotFoundException());
    await expect(sut.updateAlbum(auth, albumId, { name: 'Again' })).rejects.toThrow(NotFoundException);
    expect(mocks.job.queueAll).not.toHaveBeenCalled();
  });
  it('allows clearing parentAlbumId to null without requiring a parent album lookup', async () => {
    const { sut, repo } = setup();
    await sut.updateAlbum(auth, albumId, { parentAlbumId: null });
    expect(repo.requireWritableAlbum).toHaveBeenCalledTimes(1);
    expect(repo.requireWritableAlbum).toHaveBeenCalledWith(auth, albumId);
    expect(repo.updateAlbum).toHaveBeenCalledWith(auth, albumId, { parentAlbumId: null });
  });
  it('reads and creates comments within authorized album and asset boundaries', async () => {
    const { sut, repo, mocks } = setup();
    await expect(sut.assetComments(auth, assetId)).resolves.toEqual({ items: [] });
    expect(repo.requireReadableAssets).toHaveBeenCalledWith(auth, [assetId]);
    await expect(sut.createAssetComment(auth, assetId, { albumId, comment: 'Nice shot' })).resolves.toMatchObject({
      albumId,
      comment: 'Nice shot',
      isLiked: false,
    });
    expect(repo.requireWritableAlbum).toHaveBeenCalledWith(auth, albumId);
    expect(repo.requireReadableAssets).toHaveBeenCalledWith(auth, [assetId], true);
    expect(mocks.event.emit).toHaveBeenCalledWith('HouseholdFeedComments', {
      albumId,
      activityIds: [expect.any(String)],
      deleted: false,
    });
  });
});
