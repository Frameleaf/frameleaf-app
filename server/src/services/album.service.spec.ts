import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { AlbumRepository } from 'src/repositories/album.repository.js';
import { CreateAlbumDto } from 'src/dtos/album.dto.js';
import { BulkIdErrorReason } from 'src/dtos/asset-ids.response.dto.js';
import {
  AlbumKind,
  AlbumUserRole,
  AssetLockReason,
  AssetOrder,
  AssetVisibility,
  JobName,
  LibraryScope,
  PushEventType,
  UserMetadataKey,
} from 'src/enum.js';
import { ALBUM_MOVE_OWNER_ONLY, AlbumService } from 'src/services/album.service.js';
import { albumViewerKey } from 'src/utils/album-viewer-key.js';
import { AlbumFactory } from 'test/factories/album.factory.js';
import { AssetFactory } from 'test/factories/asset.factory.js';
import { AuthFactory } from 'test/factories/auth.factory.js';
import { UserFactory } from 'test/factories/user.factory.js';
import { authStub } from 'test/fixtures/auth.stub.js';
import { getForAlbum } from 'test/mappers.js';
import { newUuid } from 'test/small.factory.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

const storedRow = (albumId: string, assetCount: number, computedAt = new Date()) => ({
  albumId,
  assetCount,
  startDate: null,
  endDate: null,
  lastModifiedAssetTimestamp: null,
  computedAt,
});

describe(AlbumService.name, () => {
  let sut: AlbumService;
  let mocks: ServiceMocks;

  beforeEach(() => {
    ({ sut, mocks } = newTestService(AlbumService));
    mocks.albumUser.shareDirectly.mockResolvedValue({ result: 'unchanged', subAlbums: [] });
    mocks.albumUser.getAlbumGroups.mockResolvedValue([]);
    mocks.albumUser.getSubtreeUserIds.mockResolvedValue([]);
    mocks.albumUser.delete.mockResolvedValue([]);
    mocks.album.reparent.mockResolvedValue([]);
    mocks.partner.getAll.mockResolvedValue([]);
    mocks.album.getPositions.mockResolvedValue(new Map());
    mocks.album.getBookmarkCounts.mockResolvedValue(new Map());
    mocks.album.getUnlockedItemsInLockedAlbums.mockResolvedValue([]);
    mocks.album.getFirstCoverCandidate.mockImplementation((ids) => Promise.resolve(ids[0]));
    mocks.album.allowsLockedCover.mockResolvedValue(false);
    mocks.album.getSharedViewerCovers.mockImplementation((covers) =>
      Promise.resolve(new Map(covers.map(({ albumId, coverId }) => [albumId, coverId]))),
    );
    mocks.album.withMembershipWrite.mockImplementation(async (_ids, write) =>
      write(undefined!, mocks.album as unknown as AlbumRepository),
    );
    mocks.partnerOrigin.getOriginLabels.mockResolvedValue(new Map());
    mocks.user.getMetadata.mockResolvedValue([]);
    mocks.partnerOrigin.withOriginEdit.mockImplementation(async (_kind, _ids, _fields, write) => write());
    mocks.sharedLink.getAll.mockResolvedValue([]);
  });

  it('should work', () => {
    expect(sut).toBeDefined();
  });

  describe('getRecentlyAdded', () => {
    it('returns the albums in the order the repository ranks them', async () => {
      mocks.album.getRecentlyAddedIds.mockResolvedValue(['album-2', 'album-1']);
      mocks.album.getRecentlyUsedIds.mockResolvedValue(['album-3']);

      await expect(sut.getRecentlyAdded(authStub.admin)).resolves.toEqual({
        albumIds: ['album-2', 'album-1'],
        usedAlbumIds: ['album-3'],
      });
      // authStub.admin has not entered the PIN, so Locked albums stay out of "Used lately"
      expect(mocks.album.getRecentlyUsedIds).toHaveBeenCalledWith(authStub.admin.user.id, {
        libraryScope: LibraryScope.Personal,
        excludeLocked: true,
      });
      expect(mocks.album.getRecentlyAddedIds).toHaveBeenCalledWith(
        authStub.admin.user.id,
        expect.objectContaining({ libraryScope: LibraryScope.Personal }),
      );
    });

    it('offers Locked albums in "Used lately" only once the PIN is entered (FL-1814)', async () => {
      mocks.album.getRecentlyAddedIds.mockResolvedValue([]);
      mocks.album.getRecentlyUsedIds.mockResolvedValue([]);
      const unlocked = { ...authStub.admin, session: { id: 'session', hasElevatedPermission: true } } as AuthDto;

      await sut.getRecentlyAdded(unlocked);

      expect(mocks.album.getRecentlyUsedIds).toHaveBeenCalledWith(authStub.admin.user.id, {
        libraryScope: LibraryScope.Personal,
      });
    });

    it('never tells a connected app about a Locked album', async () => {
      mocks.album.getRecentlyAddedIds.mockResolvedValue([]);
      mocks.album.getRecentlyUsedIds.mockResolvedValue([]);

      await sut.getRecentlyAdded({ ...authStub.admin, oauthApp: { id: 'app' } } as unknown as AuthDto, {
        libraryScope: LibraryScope.Design,
      });

      expect(mocks.album.getRecentlyAddedIds).toHaveBeenCalledWith(
        authStub.admin.user.id,
        expect.objectContaining({ excludeLocked: true, libraryScope: LibraryScope.Design }),
      );
      expect(mocks.album.getRecentlyUsedIds).toHaveBeenCalledWith(authStub.admin.user.id, {
        excludeLocked: true,
        libraryScope: LibraryScope.Design,
      });
    });
  });

  describe('getStatistics', () => {
    it('should get the album count in a single statistics query', async () => {
      mocks.album.getStatistics.mockResolvedValue({ owned: 4, shared: 2, notShared: 3 });
      await expect(sut.getStatistics(authStub.admin)).resolves.toEqual({
        owned: 4,
        shared: 2,
        notShared: 3,
      });

      expect(mocks.album.getStatistics).toHaveBeenCalledExactlyOnceWith(authStub.admin.user.id, {
        libraryScope: LibraryScope.Personal,
      });
      expect(mocks.album.getAll).not.toHaveBeenCalled();
    });
  });

  describe('connected apps and Locked albums (FL-780 TM-5)', () => {
    const asApp = (owner: ReturnType<typeof UserFactory.create>): AuthDto => ({
      ...AuthFactory.create(owner),
      oauthApp: {
        clientId: 'client',
        clientName: 'Test app',
        grantId: 'grant',
        scopes: ['library:read'],
        resource: null,
      },
    });

    it('leaves Locked albums out of an app’s album list, in the query and in the answer', async () => {
      const owner = UserFactory.create();
      const [locked, open] = [
        AlbumFactory.from({ isLocked: true }).owner(owner).build(),
        AlbumFactory.from().owner(owner).build(),
      ];
      mocks.album.getAll.mockResolvedValue([getForAlbum(locked), getForAlbum(open)] as never);
      mocks.album.getByAssetId.mockResolvedValue([getForAlbum(locked), getForAlbum(open)] as never);
      mocks.album.getMetadataForIds.mockResolvedValue([]);

      const listed = await sut.getAll(asApp(owner), { take: 10 });
      expect(mocks.album.getAll).toHaveBeenCalledWith(owner.id, expect.objectContaining({ excludeLocked: true }));
      expect(listed.map(({ id }) => id)).toEqual([open.id]);

      const containing = await sut.getAll(asApp(owner), { assetId: newUuid() });
      expect(containing.map(({ id }) => id)).toEqual([open.id]);
    });

    it('still lists a person’s own Locked albums to them', async () => {
      const owner = UserFactory.create();
      mocks.album.getAll.mockResolvedValue([]);

      await sut.getAll(AuthFactory.create(owner), { take: 10 });

      expect(mocks.album.getAll).toHaveBeenCalledWith(owner.id, expect.not.objectContaining({ excludeLocked: true }));
    });

    it('answers an app reading a Locked album as if it did not exist', async () => {
      const owner = UserFactory.create();
      const locked = AlbumFactory.from({ isLocked: true }).owner(owner).build();
      mocks.album.getById.mockResolvedValue(getForAlbum(locked));
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([locked.id]));
      mocks.album.getMetadataForIds.mockResolvedValue([]);

      await expect(sut.get(asApp(owner), locked.id)).rejects.toThrow('Album not found');
      await expect(sut.get(AuthFactory.create(owner), locked.id)).resolves.toMatchObject({ id: locked.id });
    });
  });

  describe('getAll', () => {
    it('passes a picker search and limit to the album query (FL-647)', async () => {
      const album = AlbumFactory.from().albumUser().build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.album.getAll.mockResolvedValue([]);

      await expect(sut.getAll(AuthFactory.create(owner), { search: 'trip', take: 20 })).resolves.toEqual([]);

      expect(mocks.album.getAll).toHaveBeenCalledWith(owner.id, expect.objectContaining({ search: 'trip', take: 20 }));
    });

    it('leaves hidden smart albums out before the limit applies (FL-647)', async () => {
      const album = AlbumFactory.from().albumUser().build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const hiddenId = newUuid();
      mocks.smartAlbum.getHiddenAlbumIds.mockResolvedValue(new Set([hiddenId]));
      mocks.album.getAll.mockResolvedValue([]);

      await sut.getAll(AuthFactory.create(owner), { search: 'trip', take: 1 });

      expect(mocks.album.getAll).toHaveBeenCalledWith(
        owner.id,
        expect.objectContaining({ take: 1, excludeIds: [hiddenId] }),
      );
    });

    it('never repairs covers from a list read (FL-1791)', async () => {
      mocks.album.getAll.mockResolvedValue([]);
      mocks.album.getRail.mockResolvedValue([]);

      await sut.getAll(AuthFactory.create(), {});
      await sut.getTree(AuthFactory.create());
      await sut.getHierarchy(AuthFactory.create());
      await sut.getRail(AuthFactory.create());

      expect(mocks.album.updateThumbnails).not.toHaveBeenCalled();
    });

    it("labels the viewer's own albums copied from a partner with the original owner (FL-326)", async () => {
      const album = AlbumFactory.from().albumUser().build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const other = AlbumFactory.from().owner(owner).build();
      const rootOwnerId = newUuid();
      mocks.album.getAll.mockResolvedValue([getForAlbum(album), getForAlbum(other)]);
      mocks.album.getMetadataForIds.mockResolvedValue([]);
      mocks.partnerOrigin.getOriginLabels.mockResolvedValue(
        new Map([[album.id, { rootOwnerId, rootOwnerName: 'Jamie' }]]),
      );

      const result = await sut.getAll(AuthFactory.create(owner), {});

      expect(mocks.partnerOrigin.getOriginLabels).toHaveBeenCalledWith('album', [album.id, other.id], owner.id);
      expect(result[0].origin).toEqual({ rootOwnerId, rootOwnerName: 'Jamie' });
      expect(result[1]).not.toHaveProperty('origin');
    });

    it('leaves out partner albums when the person turned them off, but not for an item', async () => {
      const album = AlbumFactory.from().albumUser().build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const own = AlbumFactory.from().owner(owner).build();
      mocks.album.getAll.mockResolvedValue([getForAlbum(album), getForAlbum(own)]);
      mocks.album.getByAssetId.mockResolvedValue([getForAlbum(album), getForAlbum(own)]);
      mocks.album.getMetadataForIds.mockResolvedValue([]);
      mocks.partnerOrigin.getPartnerAlbumIds.mockResolvedValue([album.id]);
      mocks.user.getMetadata.mockResolvedValue([
        { key: UserMetadataKey.Preferences, value: { albums: { showPartnerAlbums: false } } },
      ]);

      const list = await sut.getAll(AuthFactory.create(owner), { take: 20 });
      expect(list.map(({ id }) => id)).toEqual([own.id]);
      // left out in the query, so `take` counts only the albums the list shows
      expect(mocks.album.getAll).toHaveBeenCalledWith(owner.id, expect.objectContaining({ excludeIds: [album.id] }));

      const forItem = await sut.getAll(AuthFactory.create(owner), { assetId: newUuid() });
      expect(forItem.map(({ id }) => id)).toEqual([album.id, own.id]);
    });

    it('leaves out the smart albums the person hid from their library (FL-522)', async () => {
      const album = AlbumFactory.from().albumUser().build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const hiddenAlbum = AlbumFactory.from().owner(owner).build();
      mocks.album.getAll.mockResolvedValue([getForAlbum(album), getForAlbum(hiddenAlbum)]);
      mocks.album.getMetadataForIds.mockResolvedValue([]);
      mocks.smartAlbum.getHiddenAlbumIds.mockResolvedValue(new Set([hiddenAlbum.id]));

      const result = await sut.getAll(AuthFactory.create(owner), {});

      expect(result.map(({ id }) => id)).toEqual([album.id]);
      expect(mocks.smartAlbum.getHiddenAlbumIds).toHaveBeenCalledWith(owner.id);
    });

    it('gets list of albums for auth user', async () => {
      const album = AlbumFactory.from().albumUser().build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const sharedWithUserAlbum = AlbumFactory.from().owner(owner).albumUser().build();
      mocks.album.getAll.mockResolvedValue([getForAlbum(album), getForAlbum(sharedWithUserAlbum)]);
      mocks.album.getMetadataForIds.mockResolvedValue([
        {
          albumId: album.id,
          assetCount: 0,
          startDate: null,
          endDate: null,
          lastModifiedAssetTimestamp: null,
        },
        {
          albumId: sharedWithUserAlbum.id,
          assetCount: 0,
          startDate: null,
          endDate: null,
          lastModifiedAssetTimestamp: null,
        },
      ]);

      const result = await sut.getAll(AuthFactory.create(owner), {});
      expect(result).toHaveLength(2);
      expect(result[0].id).toEqual(album.id);
      expect(result[1].id).toEqual(sharedWithUserAlbum.id);
      expect(mocks.album.getAll).toHaveBeenCalledWith(owner.id, {
        libraryScope: LibraryScope.Personal,
        isOwned: undefined,
        isShared: undefined,
      });
    });

    it('should mask NSFW album thumbnails and metadata when privacy hiding is active', async () => {
      const thumbnailAssetId = newUuid();
      const album = AlbumFactory.from({ albumThumbnailAssetId: thumbnailAssetId }).albumUser().build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const auth = { ...AuthFactory.create(owner), hideNsfwAssets: true };

      mocks.album.getAll.mockResolvedValue([getForAlbum(album)]);
      mocks.asset.getHiddenContentAssetIds.mockResolvedValue(new Set([thumbnailAssetId]));
      mocks.album.getMetadataForIds.mockResolvedValue([
        {
          albumId: album.id,
          assetCount: 0,
          startDate: null,
          endDate: null,
          lastModifiedAssetTimestamp: null,
        },
      ]);

      const result = await sut.getAll(auth, {});

      expect(result[0].albumThumbnailAssetId).toBeNull();
      const options = { excludeNsfw: true, othersRulesViewerId: owner.id };
      expect(mocks.asset.getHiddenContentAssetIds).toHaveBeenCalledWith([thumbnailAssetId], options);
      expect(mocks.albumSummary.getByIds).toHaveBeenCalledWith(albumViewerKey(options), [album.id]);
    });

    it('should use suppressed album thumbnails when suppressedOnly is active', async () => {
      const regularThumbnailId = newUuid();
      const suppressedThumbnailId = newUuid();
      const album = AlbumFactory.from({ albumThumbnailAssetId: regularThumbnailId }).albumUser().build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const suppressedContent = {
        userId: owner.id,
        includeNsfw: true,
        tagIds: [],
        personIds: [],
        petIds: [],
        scope: 'owned' as const,
      };
      const auth = {
        ...AuthFactory.from(owner).session({ hasElevatedPermission: true }).build(),
        suppressedContent,
      };

      mocks.album.getAll.mockResolvedValue([getForAlbum(album)]);
      mocks.album.getMetadataForIds.mockResolvedValue([
        {
          albumId: album.id,
          assetCount: 1,
          thumbnailAssetId: suppressedThumbnailId,
          startDate: null,
          endDate: null,
          lastModifiedAssetTimestamp: null,
        },
      ]);

      const result = await sut.getAll(auth, { suppressedOnly: true });

      expect(result[0].albumThumbnailAssetId).toEqual(suppressedThumbnailId);
      expect(mocks.asset.getHiddenContentAssetIds).not.toHaveBeenCalled();
      // The hidden-content view picks its cover from what it shows, so it stays a live read.
      expect(mocks.albumSummary.getByIds).not.toHaveBeenCalled();
      // An elevated session also sees its own Locked media, so it passes lockedOwnerId (FL-32).
      expect(mocks.album.getMetadataForIds).toHaveBeenCalledWith([album.id], {
        onlyHiddenContent: suppressedContent,
        lockedOwnerId: owner.id,
        revealLockedOwnerId: owner.id,
        othersRulesViewerId: owner.id,
      });
    });

    it('gets list of albums that have a specific asset', async () => {
      const album = AlbumFactory.from()
        .owner({ isAdmin: true })
        .albumUser()
        .asset({}, (builder) => builder.exif())
        .asset({}, (builder) => builder.exif())
        .build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.album.getByAssetId.mockResolvedValue([getForAlbum(album)]);
      mocks.album.getMetadataForIds.mockResolvedValue([
        {
          albumId: album.id,
          assetCount: 1,
          startDate: new Date('1970-01-01'),
          endDate: new Date('1970-01-01'),
          lastModifiedAssetTimestamp: new Date('1970-01-01'),
        },
      ]);

      const result = await sut.getAll(AuthFactory.create(owner), { assetId: album.assets[0].id });
      expect(result).toHaveLength(1);
      expect(result[0].id).toEqual(album.id);
      expect(mocks.album.getByAssetId).toHaveBeenCalledWith(owner.id, album.assets[0].id, {
        othersRulesViewerId: owner.id,
      });
    });

    it('gets list of albums that are shared', async () => {
      const album = AlbumFactory.from().albumUser().build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.album.getAll.mockResolvedValue([getForAlbum(album)]);
      mocks.album.getMetadataForIds.mockResolvedValue([
        {
          albumId: album.id,
          assetCount: 0,
          startDate: null,
          endDate: null,
          lastModifiedAssetTimestamp: null,
        },
      ]);

      const result = await sut.getAll(AuthFactory.create(owner), { isShared: true });
      expect(result).toHaveLength(1);
      expect(result[0].id).toEqual(album.id);
      expect(mocks.album.getAll).toHaveBeenCalledWith(owner.id, expect.objectContaining({ isShared: true }));
    });

    it('gets list of albums that are NOT shared', async () => {
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.album.getAll.mockResolvedValue([getForAlbum(album)]);
      mocks.album.getMetadataForIds.mockResolvedValue([
        {
          albumId: album.id,
          assetCount: 0,
          startDate: null,
          endDate: null,
          lastModifiedAssetTimestamp: null,
        },
      ]);

      const result = await sut.getAll(AuthFactory.create(owner), { isShared: false });
      expect(result).toHaveLength(1);
      expect(result[0].id).toEqual(album.id);
      expect(mocks.album.getAll).toHaveBeenCalledWith(owner.id, expect.objectContaining({ isShared: false }));
    });

    it('gets only owned albums when isOwned=true', async () => {
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.album.getAll.mockResolvedValue([getForAlbum(album)]);
      mocks.album.getMetadataForIds.mockResolvedValue([
        { albumId: album.id, assetCount: 0, startDate: null, endDate: null, lastModifiedAssetTimestamp: null },
      ]);

      const result = await sut.getAll(AuthFactory.create(owner), { isOwned: true });
      expect(result).toHaveLength(1);
      expect(mocks.album.getAll).toHaveBeenCalledWith(owner.id, expect.objectContaining({ isOwned: true }));
    });

    it('gets only shared-with-me albums when isOwned=false', async () => {
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.album.getAll.mockResolvedValue([getForAlbum(album)]);
      mocks.album.getMetadataForIds.mockResolvedValue([
        { albumId: album.id, assetCount: 0, startDate: null, endDate: null, lastModifiedAssetTimestamp: null },
      ]);

      const result = await sut.getAll(AuthFactory.create(owner), { isOwned: false });
      expect(result).toHaveLength(1);
      expect(mocks.album.getAll).toHaveBeenCalledWith(owner.id, expect.objectContaining({ isOwned: false }));
    });

    it('gets owned shared-out albums when isOwned=true and isShared=true', async () => {
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.album.getAll.mockResolvedValue([getForAlbum(album)]);
      mocks.album.getMetadataForIds.mockResolvedValue([
        { albumId: album.id, assetCount: 0, startDate: null, endDate: null, lastModifiedAssetTimestamp: null },
      ]);

      const result = await sut.getAll(AuthFactory.create(owner), { isOwned: true, isShared: true });
      expect(result).toHaveLength(1);
      expect(mocks.album.getAll).toHaveBeenCalledWith(owner.id, {
        libraryScope: LibraryScope.Personal,
        isOwned: true,
        isShared: true,
      });
    });

    it('returns empty list when isOwned=false and isShared=false', async () => {
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.album.getAll.mockResolvedValue([]);

      const result = await sut.getAll(AuthFactory.create(owner), { isOwned: false, isShared: false });
      expect(result).toHaveLength(0);
      expect(mocks.album.getAll).toHaveBeenCalledWith(owner.id, {
        libraryScope: LibraryScope.Personal,
        isOwned: false,
        isShared: false,
      });
    });
  });

  it('counts assets correctly', async () => {
    const album = AlbumFactory.create();
    const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
    mocks.album.getAll.mockResolvedValue([getForAlbum(album)]);
    mocks.albumSummary.getByIds.mockResolvedValue([
      {
        albumId: album.id,
        assetCount: 1,
        startDate: new Date('1970-01-01'),
        endDate: new Date('1970-01-01'),
        lastModifiedAssetTimestamp: new Date('1970-01-01'),
        computedAt: new Date(),
      },
    ]);

    const result = await sut.getAll(AuthFactory.create(owner), {});
    expect(result).toHaveLength(1);
    expect(result[0].assetCount).toEqual(1);
    expect(result[0].statsPending).toBeUndefined();
    expect(mocks.album.getAll).toHaveBeenCalledTimes(1);
  });

  describe('create', () => {
    it('publishes a design album in its requested scope', async () => {
      const album = AlbumFactory.create({ libraryScope: LibraryScope.Design });
      mocks.album.create.mockResolvedValue(getForAlbum(album));
      mocks.user.getMetadata.mockResolvedValue([]);
      await sut.create(authStub.admin, { albumName: 'Design', libraryScope: LibraryScope.Design });
      expect(mocks.album.create).toHaveBeenCalledWith(
        expect.objectContaining({ libraryScope: LibraryScope.Design }),
        [],
        expect.any(Array),
        authStub.admin.user.id,
      );
    });
    it('creates album', async () => {
      const assetId = newUuid();
      const albumUser = { userId: newUuid(), role: AlbumUserRole.Editor };
      const album = AlbumFactory.from({ albumName: 'test', description: 'description' })
        .asset({ id: assetId }, (asset) => asset.exif())
        .albumUser(albumUser)
        .build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;

      mocks.album.create.mockResolvedValue(getForAlbum(album));
      mocks.user.get.mockResolvedValue(UserFactory.create(album.albumUsers[0].user));
      mocks.user.getMetadata.mockResolvedValue([]);
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([assetId]));

      await sut.create(AuthFactory.create(owner), {
        albumName: 'test',
        albumUsers: [albumUser],
        description: 'description',
        assetIds: [assetId],
      });

      expect(mocks.album.create).toHaveBeenCalledWith(
        {
          albumName: 'test',
          description: 'description',
          order: album.order,
          albumThumbnailAssetId: assetId,
          parentId: null,
          icon: null,
          color: null,
          kind: AlbumKind.Album,
          libraryScope: LibraryScope.Personal,
        },
        [assetId],
        [
          { userId: owner.id, role: AlbumUserRole.Owner },
          { userId: albumUser.userId, role: AlbumUserRole.Editor },
        ],
        owner.id,
      );

      expect(mocks.user.get).toHaveBeenCalledWith(albumUser.userId, {});
      expect(mocks.user.getMetadata).toHaveBeenCalledWith(owner.id);
      expect(mocks.access.asset.checkOwnerAccess).toHaveBeenCalledWith(owner.id, new Set([assetId]), false);
      expect(mocks.event.emit).toHaveBeenCalledTimes(1);
      expect(mocks.event.emit).toHaveBeenCalledWith('AlbumInvite', {
        id: album.id,
        userId: albumUser.userId,
        senderName: owner.name,
      });
    });

    it('creates album with assetOrder from user preferences', async () => {
      const assetId = newUuid();
      const albumUser = { userId: newUuid(), role: AlbumUserRole.Editor };
      const album = AlbumFactory.from()
        .asset({ id: assetId }, (asset) => asset.exif())
        .albumUser(albumUser)
        .build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.album.create.mockResolvedValue(getForAlbum(album));
      mocks.albumUser.create.mockResolvedValue(album.albumUsers[0]);
      mocks.user.get.mockResolvedValue(UserFactory.create(album.albumUsers[1].user));
      mocks.user.getMetadata.mockResolvedValue([
        {
          key: UserMetadataKey.Preferences,
          value: {
            albums: {
              defaultAssetOrder: AssetOrder.Asc,
            },
          },
        },
      ]);
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([assetId]));

      await sut.create(AuthFactory.create(owner), {
        albumName: album.albumName,
        albumUsers: [albumUser],
        description: album.description,
        assetIds: [assetId],
      });

      expect(mocks.album.create).toHaveBeenCalledWith(
        {
          albumName: album.albumName,
          description: album.description,
          order: 'asc',
          albumThumbnailAssetId: assetId,
          parentId: null,
          icon: null,
          color: null,
          kind: AlbumKind.Album,
          libraryScope: LibraryScope.Personal,
        },
        [assetId],
        [{ userId: owner.id, role: AlbumUserRole.Owner }, albumUser],
        owner.id,
      );

      expect(mocks.user.get).toHaveBeenCalledWith(albumUser.userId, {});
      expect(mocks.user.getMetadata).toHaveBeenCalledWith(owner.id);
      expect(mocks.access.asset.checkOwnerAccess).toHaveBeenCalledWith(owner.id, new Set([assetId]), false);
      expect(mocks.event.emit).toHaveBeenCalledWith('AlbumInvite', {
        id: album.id,
        userId: albumUser.userId,
        senderName: owner.name,
      });
    });

    it('should require valid userIds', async () => {
      mocks.user.get.mockResolvedValue(void 0);
      await expect(
        sut.create(AuthFactory.create(), {
          albumName: 'Empty album',
          albumUsers: [{ userId: 'unknown-user', role: AlbumUserRole.Editor }],
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.user.get).toHaveBeenCalledWith('unknown-user', {});
      expect(mocks.album.create).not.toHaveBeenCalled();
    });

    it('should only add assets the user is allowed to access', async () => {
      const assetId = newUuid();
      const album = AlbumFactory.from()
        .asset({ id: assetId }, (asset) => asset.exif())
        .albumUser()
        .build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.user.get.mockResolvedValue(album.albumUsers[0].user);
      mocks.album.create.mockResolvedValue(getForAlbum(album));
      mocks.user.getMetadata.mockResolvedValue([]);
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([assetId]));

      await sut.create(AuthFactory.create(owner), {
        albumName: album.albumName,
        description: album.description,
        assetIds: [assetId, 'asset-2'],
      });

      expect(mocks.album.create).toHaveBeenCalledWith(
        {
          albumName: album.albumName,
          description: album.description,
          order: 'desc',
          albumThumbnailAssetId: assetId,
          parentId: null,
          icon: null,
          color: null,
          kind: AlbumKind.Album,
          libraryScope: LibraryScope.Personal,
        },
        [assetId],
        [{ userId: owner.id, role: AlbumUserRole.Owner }],
        owner.id,
      );
      expect(mocks.access.asset.checkOwnerAccess).toHaveBeenCalledWith(owner.id, new Set([assetId, 'asset-2']), false);
    });

    it('should deduplicate owner from albumUsers on create', async () => {
      const auth = AuthFactory.create();
      const album = AlbumFactory.from().build();
      mocks.album.create.mockResolvedValue(getForAlbum(album));
      mocks.user.getMetadata.mockResolvedValue([]);
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set());

      await sut.create(auth, {
        albumName: 'Empty album',
        albumUsers: [{ userId: auth.user.id, role: AlbumUserRole.Editor }],
      });

      expect(mocks.user.get).not.toHaveBeenCalled();
      expect(mocks.album.create).toHaveBeenCalledWith(
        expect.objectContaining({ albumName: 'Empty album' }),
        [],
        [{ userId: auth.user.id, role: AlbumUserRole.Owner }],
        auth.user.id,
      );
    });
  });

  describe('update', () => {
    it('refuses an editor changing the owner library scope', async () => {
      const album = AlbumFactory.from()
        .albumUser({ userId: authStub.admin.user.id, role: AlbumUserRole.Editor })
        .build();
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set());
      mocks.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      await expect(sut.update(authStub.admin, album.id, { libraryScope: LibraryScope.Design })).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(mocks.album.update).not.toHaveBeenCalled();
    });
    it('refuses an editor locking the album', async () => {
      const album = AlbumFactory.from()
        .albumUser({ userId: authStub.admin.user.id, role: AlbumUserRole.Editor })
        .build();
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set());
      mocks.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      await expect(sut.update(authStub.admin, album.id, { isLocked: true })).rejects.toBeInstanceOf(ForbiddenException);
      expect(mocks.album.update).not.toHaveBeenCalled();
      expect(mocks.asset.lock).not.toHaveBeenCalled();
    });

    it("locks the owner's items when the album is locked", async () => {
      const album = AlbumFactory.from().build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.update.mockResolvedValue(getForAlbum(album));
      mocks.album.getUnlockedItemsInLockedAlbums.mockResolvedValue([
        { assetId: 'asset-1', ownerId: owner.id },
        { assetId: 'asset-2', ownerId: owner.id },
      ]);
      mocks.asset.findLockGroupIds.mockResolvedValue(['asset-1', 'asset-2']);
      mocks.asset.lock.mockResolvedValue(['asset-1', 'asset-2']);

      await sut.update(AuthFactory.create(owner), album.id, { isLocked: true });

      expect(mocks.album.update).toHaveBeenCalledWith(album.id, expect.objectContaining({ isLocked: true }), owner.id);
      expect(mocks.album.getUnlockedItemsInLockedAlbums).toHaveBeenCalledWith({ albumId: album.id });
      expect(mocks.asset.lock).toHaveBeenCalledWith(['asset-1', 'asset-2'], AssetLockReason.Marked, owner.id);
    });

    it('leaves items locked when the album is unlocked', async () => {
      const album = AlbumFactory.from({ isLocked: true }).build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.update.mockResolvedValue(getForAlbum(album));

      await sut.update(AuthFactory.create(owner), album.id, { isLocked: false });

      expect(mocks.album.update).toHaveBeenCalledWith(album.id, expect.objectContaining({ isLocked: false }), owner.id);
      expect(mocks.asset.lock).not.toHaveBeenCalled();
      expect(mocks.asset.unlock).not.toHaveBeenCalled();
    });

    it('keeps album writes and notifications behind origin edit admission', async () => {
      const album = AlbumFactory.from().albumUser().build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.update.mockResolvedValue(getForAlbum(album));
      mocks.album.getMetadataForIds.mockResolvedValue([]);
      mocks.partnerOrigin.withOriginEdit.mockRejectedValue(new Error('origin busy'));

      await expect(
        sut.update(AuthFactory.create(owner), album.id, { albumName: 'recipient choice', coverFollowsNewest: true }),
      ).rejects.toThrow('origin busy');

      expect(mocks.album.update).not.toHaveBeenCalled();
      expect(mocks.album.setCoverFollowsNewest).not.toHaveBeenCalled();
      expect(mocks.event.emit).not.toHaveBeenCalled();
    });

    it('should prevent updating an album that does not exist', async () => {
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set());
      mocks.album.getById.mockResolvedValue(void 0);

      await expect(
        sut.update(AuthFactory.create(), 'invalid-id', {
          albumName: 'Album',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.album.update).not.toHaveBeenCalled();
    });

    it('should prevent updating a not owned album (shared with auth user)', async () => {
      const album = AlbumFactory.from().albumUser().build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set());
      await expect(
        sut.update(AuthFactory.create(owner), album.id, { albumName: 'new album name' }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('should require a valid thumbnail asset id', async () => {
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.getAssetIds.mockResolvedValue(new Set());
      mocks.album.getDescendantIds.mockResolvedValue(new Set());

      await expect(
        sut.update(AuthFactory.create(owner), album.id, { albumThumbnailAssetId: 'not-in-album' }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.album.getAssetIds).not.toHaveBeenCalled();
      expect(mocks.album.update).not.toHaveBeenCalled();
    });

    it("should refuse the caller's own Locked photo as the cover with a clear error (FL-53)", async () => {
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const locked = AssetFactory.create({ ownerId: owner.id, visibility: AssetVisibility.Locked });
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.asset.getById.mockResolvedValue(locked as never);

      await expect(
        sut.update(AuthFactory.create(owner), album.id, { albumThumbnailAssetId: locked.id }),
      ).rejects.toThrow('A Locked photo cannot be an album cover');

      expect(mocks.asset.getById).toHaveBeenCalledWith(locked.id);
      expect(mocks.album.update).not.toHaveBeenCalled();
    });

    it("should not reveal that another person's photo is Locked when it is refused as the cover", async () => {
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const othersLocked = AssetFactory.create({ visibility: AssetVisibility.Locked });
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.asset.getById.mockResolvedValue(othersLocked as never);
      mocks.album.getDescendantIds.mockResolvedValue(new Set());

      await expect(
        sut.update(AuthFactory.create(owner), album.id, { albumThumbnailAssetId: othersLocked.id }),
      ).rejects.toThrow('Invalid album thumbnail');

      expect(mocks.album.update).not.toHaveBeenCalled();
    });

    it('should take a collection cover from an album nested inside it (FL-1584)', async () => {
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const photo = AssetFactory.create({ ownerId: owner.id });
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.getDescendantIds.mockResolvedValue(new Set(['child-album']));
      mocks.album.getAssetIds.mockResolvedValue(new Set([photo.id]));
      mocks.asset.getById.mockResolvedValue(photo as never);
      mocks.album.update.mockResolvedValue(getForAlbum(album));

      await sut.update(AuthFactory.create(owner), album.id, { albumThumbnailAssetId: photo.id });

      expect(mocks.album.getAssetIds).toHaveBeenCalledWith('child-album', [photo.id]);
      expect(mocks.album.update).toHaveBeenCalledWith(
        album.id,
        expect.objectContaining({ albumThumbnailAssetId: photo.id }),
        expect.anything(),
      );
    });

    it('should refuse a Locked photo from a nested album as the cover (FL-1584)', async () => {
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const locked = AssetFactory.create({ visibility: AssetVisibility.Locked });
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.getDescendantIds.mockResolvedValue(new Set(['child-album']));
      mocks.album.getAssetIds.mockResolvedValue(new Set([locked.id]));
      mocks.asset.getById.mockResolvedValue(locked as never);

      await expect(
        sut.update(AuthFactory.create(owner), album.id, { albumThumbnailAssetId: locked.id }),
      ).rejects.toThrow('Invalid album thumbnail');
      expect(mocks.album.update).not.toHaveBeenCalled();
    });

    it('should allow the owner to update the album', async () => {
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.update.mockResolvedValue(getForAlbum(album));

      await sut.update(AuthFactory.create(owner), album.id, { albumName: 'new album name' });

      expect(mocks.album.update).toHaveBeenCalledTimes(1);
      expect(mocks.album.update).toHaveBeenCalledWith(
        album.id,
        { id: album.id, albumName: 'new album name' },
        owner.id,
      );
    });

    it("pushes a shared order change to every member's open page without emailing them", async () => {
      const album = AlbumFactory.from().albumUser().build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.update.mockResolvedValue(getForAlbum(album));

      await sut.update(AuthFactory.create(owner), album.id, { order: AssetOrder.Asc });

      expect(mocks.event.emit).toHaveBeenCalledWith('AlbumUpdate', {
        id: album.id,
        userIds: expect.arrayContaining(album.albumUsers.map(({ user }) => user.id)),
        recipientIds: [],
      });
    });
  });

  describe('cover follows the newest item (FL-83 AL-13)', () => {
    const setup = () => {
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.update.mockResolvedValue(getForAlbum(album));
      return { album, auth: AuthFactory.create(owner) };
    };

    it('turns the mode on and reports it', async () => {
      const { album, auth } = setup();

      await expect(sut.update(auth, album.id, { coverFollowsNewest: true })).resolves.toMatchObject({
        id: album.id,
        coverFollowsNewest: true,
      });

      expect(mocks.album.setCoverFollowsNewest).toHaveBeenCalledWith(album.id, true);
      // The mode is saved (and the newest item made the cover) before the album row is read back.
      expect(mocks.album.setCoverFollowsNewest.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.album.update.mock.invocationCallOrder[0],
      );
    });

    it('turns the mode off without touching the current cover', async () => {
      const { album, auth } = setup();

      await expect(sut.update(auth, album.id, { coverFollowsNewest: false })).resolves.toMatchObject({
        coverFollowsNewest: false,
      });

      expect(mocks.album.setCoverFollowsNewest).toHaveBeenCalledWith(album.id, false);
      expect(mocks.album.update).toHaveBeenCalledWith(
        album.id,
        expect.not.objectContaining({ albumThumbnailAssetId: expect.anything() }),
        auth.user.id,
      );
    });

    it('turns the mode off when a specific item is picked as the cover', async () => {
      const album = AlbumFactory.from()
        .asset({}, (builder) => builder.exif())
        .build();
      const asset = album.assets[0];
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.update.mockResolvedValue(getForAlbum(album));

      await expect(
        sut.update(AuthFactory.create(owner), album.id, { albumThumbnailAssetId: asset.id }),
      ).resolves.toMatchObject({ coverFollowsNewest: false });

      expect(mocks.album.setCoverFollowsNewest).toHaveBeenCalledWith(album.id, false);
      expect(mocks.album.update).toHaveBeenCalledWith(
        album.id,
        expect.objectContaining({ albumThumbnailAssetId: asset.id }),
        owner.id,
      );
    });

    it('refuses a specific cover together with following the newest item', async () => {
      const album = AlbumFactory.from()
        .asset({}, (builder) => builder.exif())
        .build();
      const asset = album.assets[0];
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));

      await expect(
        sut.update(AuthFactory.create(owner), album.id, { albumThumbnailAssetId: asset.id, coverFollowsNewest: true }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.album.setCoverFollowsNewest).not.toHaveBeenCalled();
      expect(mocks.album.update).not.toHaveBeenCalled();
    });

    it('leaves the mode alone for other changes and reports the saved state', async () => {
      const { album, auth } = setup();
      mocks.album.isCoverFollowingNewest.mockResolvedValue(true);

      await expect(sut.update(auth, album.id, { albumName: 'Renamed' })).resolves.toMatchObject({
        coverFollowsNewest: true,
      });

      expect(mocks.album.setCoverFollowsNewest).not.toHaveBeenCalled();
      expect(mocks.album.isCoverFollowingNewest).toHaveBeenCalledWith(album.id);
    });

    it('reports the mode when the album is read', async () => {
      const { album, auth } = setup();
      mocks.album.getMetadataForIds.mockResolvedValue([]);
      mocks.album.isCoverFollowingNewest.mockResolvedValue(true);

      await expect(sut.get(auth, album.id)).resolves.toMatchObject({ id: album.id, coverFollowsNewest: true });

      expect(mocks.album.isCoverFollowingNewest).toHaveBeenCalledWith(album.id);
    });

    it('moves the cover to the newest item after items are added', async () => {
      const { album, auth } = setup();
      const asset = AssetFactory.create();
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.album.getAssetIds.mockResolvedValueOnce(new Set());

      await sut.addAssets(auth, album.id, { ids: [asset.id] });

      expect(mocks.album.updateNewestCovers).toHaveBeenCalledWith([album.id]);
      expect(mocks.album.updateNewestCovers.mock.invocationCallOrder[0]).toBeGreaterThan(
        mocks.album.addAssetIds.mock.invocationCallOrder[0],
      );
    });

    it('does not refresh covers when nothing was added', async () => {
      const { album, auth } = setup();
      const asset = AssetFactory.create();
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.album.getAssetIds.mockResolvedValueOnce(new Set([asset.id]));

      await sut.addAssets(auth, album.id, { ids: [asset.id] });

      expect(mocks.album.updateNewestCovers).not.toHaveBeenCalled();
    });

    it('moves the cover to the newest item after items are added to several albums', async () => {
      const { album, auth } = setup();
      const asset = AssetFactory.create();
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.album.getAssetIds.mockResolvedValue(new Set());

      await sut.addAssetsToAlbums(auth, { albumIds: [album.id], assetIds: [asset.id] });

      expect(mocks.album.updateNewestCovers).toHaveBeenCalledWith([album.id]);
      expect(mocks.album.updateNewestCovers.mock.invocationCallOrder[0]).toBeGreaterThan(
        mocks.album.addAssetIdsToAlbums.mock.invocationCallOrder[0],
      );
    });
  });

  describe('delete', () => {
    it('should require permissions', async () => {
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set());

      await expect(sut.delete(AuthFactory.create(owner), album.id)).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.album.delete).not.toHaveBeenCalled();
    });

    it('should not let a shared user delete the album', async () => {
      const album = AlbumFactory.from().albumUser({ role: AlbumUserRole.Editor }).build();
      const { user: editor } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Editor)!;
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set());

      await expect(sut.delete(AuthFactory.create(editor), album.id)).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.album.delete).not.toHaveBeenCalled();
    });

    it('should let the owner delete an album', async () => {
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));

      await sut.delete(AuthFactory.create(owner), album.id);

      expect(mocks.album.deleteCollection).toHaveBeenCalledTimes(1);
      expect(mocks.album.deleteCollection).toHaveBeenCalledWith(album.id);
    });
  });

  describe('addUsers', () => {
    it('should throw an error if the auth user is not the owner', async () => {
      const album = AlbumFactory.create();
      const user = UserFactory.create();
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set());
      await expect(
        sut.addUsers(AuthFactory.create(user), album.id, { albumUsers: [{ userId: newUuid() }] }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.albumUser.shareDirectly).not.toHaveBeenCalled();
      expect(mocks.albumUser.createInvite).not.toHaveBeenCalled();
    });

    it('should skip if the userId is already added', async () => {
      const userId = newUuid();
      const album = AlbumFactory.from().albumUser({ userId }).build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      await expect(sut.addUsers(AuthFactory.create(owner), album.id, { albumUsers: [{ userId }] })).resolves.toEqual(
        expect.objectContaining({ id: album.id }),
      );
      expect(mocks.album.update).not.toHaveBeenCalled();
      expect(mocks.user.get).not.toHaveBeenCalled();
      expect(mocks.event.emit).not.toHaveBeenCalled();
    });

    it('should throw an error if the userId does not exist', async () => {
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.user.get.mockResolvedValue(void 0);
      await expect(
        sut.addUsers(AuthFactory.create(owner), album.id, { albumUsers: [{ userId: 'unknown-user' }] }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.albumUser.shareDirectly).not.toHaveBeenCalled();
      expect(mocks.albumUser.createInvite).not.toHaveBeenCalled();
      expect(mocks.user.get).toHaveBeenCalledWith('unknown-user', {});
    });

    it('should skip if the userId is the ownerId', async () => {
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      await expect(
        sut.addUsers(AuthFactory.create(owner), album.id, {
          albumUsers: [{ userId: owner.id }],
        }),
      ).resolves.toEqual(expect.objectContaining({ id: album.id }));
      expect(mocks.album.update).not.toHaveBeenCalled();
      expect(mocks.user.get).not.toHaveBeenCalled();
      expect(mocks.event.emit).not.toHaveBeenCalled();
    });

    it('should add valid shared users', async () => {
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const user = UserFactory.create();
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.update.mockResolvedValue(getForAlbum(album));
      mocks.user.get.mockResolvedValue(user);
      mocks.albumUser.shareDirectly.mockResolvedValue({ result: 'added', subAlbums: [] });

      await sut.addUsers(AuthFactory.create(owner), album.id, { albumUsers: [{ userId: user.id }] });

      expect(mocks.albumUser.shareDirectly).toHaveBeenCalledWith({
        userId: user.id,
        albumId: album.id,
        role: AlbumUserRole.Editor,
        invitedById: owner.id,
        space: false,
      });
      expect(mocks.event.emit).toHaveBeenCalledWith('AlbumInvite', {
        id: album.id,
        userId: user.id,
        senderName: owner.name,
      });
    });

    it('shares the sub-albums too when asked, and tells open pages, without an invitation for each (FL-2068)', async () => {
      const parent = AlbumFactory.create();
      const { user: owner } = parent.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const invited = UserFactory.create();
      const childId = newUuid();
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([parent.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(parent));
      mocks.user.get.mockResolvedValue(invited);
      const change = { albumId: childId, userId: invited.id, role: AlbumUserRole.Viewer };
      mocks.albumUser.shareDirectly.mockResolvedValue({ result: 'added', subAlbums: [change] });

      await sut.addUsers(AuthFactory.create(owner), parent.id, {
        albumUsers: [{ userId: invited.id, role: AlbumUserRole.Viewer }],
        includeSubAlbums: true,
      });

      expect(mocks.albumUser.shareDirectly).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ albumId: parent.id, includeSubAlbums: true, space: false }),
      );
      expect(mocks.websocket.clientSend).toHaveBeenCalledWith('AlbumUserUpdateV1', invited.id, change);
      expect(mocks.event.emit).toHaveBeenCalledExactlyOnceWith('AlbumInvite', expect.anything());
    });

    it('tells a member whose group-given role a direct share changed, without inviting them again', async () => {
      const memberId = newUuid();
      const album = AlbumFactory.from().albumUser({ userId: memberId }).build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.albumUser.shareDirectly.mockResolvedValue({ result: 'changed', subAlbums: [] });

      await sut.addUsers(AuthFactory.create(owner), album.id, {
        albumUsers: [{ userId: memberId, role: AlbumUserRole.Editor }],
      });

      expect(mocks.event.emit).not.toHaveBeenCalledWith('AlbumInvite', expect.anything());
      expect(mocks.websocket.clientSend).toHaveBeenCalledWith('AlbumUserUpdateV1', memberId, {
        albumId: album.id,
        userId: memberId,
        role: AlbumUserRole.Editor,
      });
    });

    it('should add new users when already-added users are included', async () => {
      const existingUserId = newUuid();
      const album = AlbumFactory.from().albumUser({ userId: existingUserId }).build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const user = UserFactory.create();
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.user.get.mockResolvedValue(user);
      mocks.albumUser.shareDirectly.mockImplementation(({ userId }) =>
        Promise.resolve({ result: userId === user.id ? 'added' : 'unchanged', subAlbums: [] }),
      );

      await sut.addUsers(AuthFactory.create(owner), album.id, {
        albumUsers: [{ userId: existingUserId }, { userId: user.id }],
      });

      expect(mocks.user.get).toHaveBeenCalledTimes(1);
      expect(mocks.user.get).toHaveBeenCalledWith(user.id, {});
      expect(mocks.albumUser.shareDirectly).toHaveBeenCalledWith(
        expect.objectContaining({ userId: user.id, albumId: album.id, space: false }),
      );
      expect(mocks.event.emit).toHaveBeenCalledTimes(1);
      expect(mocks.event.emit).toHaveBeenCalledWith('AlbumInvite', {
        id: album.id,
        userId: user.id,
        senderName: owner.name,
      });
    });
  });

  describe('removeUser', () => {
    it('should require a valid album id', async () => {
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set(['album-1']));
      mocks.album.getById.mockResolvedValue(void 0);
      await expect(sut.removeUser(AuthFactory.create(), 'album-1', 'user-1')).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(mocks.albumUser.delete).not.toHaveBeenCalled();
    });

    it('should remove a shared user from an owned album', async () => {
      const userId = newUuid();
      const album = AlbumFactory.from().albumUser({ userId }).build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.albumUser.delete.mockResolvedValue([]);

      await expect(sut.removeUser(AuthFactory.create(owner), album.id, userId)).resolves.toBeUndefined();

      expect(mocks.albumUser.delete).toHaveBeenCalledTimes(1);
      expect(mocks.albumUser.delete).toHaveBeenCalledWith({ albumId: album.id, userId });
      expect(mocks.album.getById).toHaveBeenCalledWith(
        album.id,
        { withAssets: false, othersRulesViewerId: owner.id },
        owner.id,
      );
      expect(mocks.event.emit).toHaveBeenCalledWith('AlbumUserRemove', {
        albumId: album.id,
        userId,
        removedById: owner.id,
      });
    });

    it('ends the links a removed member made to the album (FL-1767)', async () => {
      const userId = newUuid();
      const album = AlbumFactory.from().albumUser({ userId }).build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.albumUser.delete.mockResolvedValue([]);
      mocks.sharedLink.getAll.mockResolvedValue([{ id: 'link-1' }, { id: 'link-2' }] as never);
      mocks.sharedLink.remove.mockResolvedValue();

      await sut.removeUser(AuthFactory.create(owner), album.id, userId);

      expect(mocks.sharedLink.getAll).toHaveBeenCalledWith({ userId, albumId: album.id });
      expect(mocks.sharedLink.remove).toHaveBeenCalledWith('link-1');
      expect(mocks.sharedLink.remove).toHaveBeenCalledWith('link-2');
    });

    it('should prevent removing a shared user from a not-owned album (shared with auth user)', async () => {
      const user1 = UserFactory.create();
      const user2 = UserFactory.create();
      const album = AlbumFactory.from().albumUser({ userId: user1.id }).albumUser({ userId: user2.id }).build();
      mocks.album.getById.mockResolvedValue(getForAlbum(album));

      await expect(sut.removeUser(AuthFactory.create(user1), album.id, user2.id)).rejects.toBeInstanceOf(
        BadRequestException,
      );

      expect(mocks.albumUser.delete).not.toHaveBeenCalled();
      expect(mocks.access.album.checkOwnerAccess).toHaveBeenCalledWith(user1.id, new Set([album.id]));
    });

    it('tells someone without share rights nothing about who is in the album', async () => {
      const stranger = UserFactory.create();
      const member = UserFactory.create();
      const album = AlbumFactory.from().albumUser({ userId: member.id }).build();
      mocks.album.getById.mockResolvedValue(getForAlbum(album));

      await expect(sut.removeUser(AuthFactory.create(stranger), album.id, member.id)).rejects.toBeInstanceOf(
        BadRequestException,
      );

      expect(mocks.album.getById).not.toHaveBeenCalled();
      expect(mocks.albumUser.delete).not.toHaveBeenCalled();
    });

    it('should allow a shared user to remove themselves', async () => {
      const user1 = UserFactory.create();
      const album = AlbumFactory.from().albumUser({ userId: user1.id }).build();
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.albumUser.delete.mockResolvedValue([]);

      await sut.removeUser(AuthFactory.create(user1), album.id, user1.id);

      expect(mocks.albumUser.delete).toHaveBeenCalledTimes(1);
      expect(mocks.albumUser.delete).toHaveBeenCalledWith({ albumId: album.id, userId: user1.id });
      // FL-293: says who did it, so the person who left by themselves gets no push about it
      expect(mocks.event.emit).toHaveBeenCalledWith('AlbumUserRemove', {
        albumId: album.id,
        userId: user1.id,
        removedById: user1.id,
      });
    });

    it('lets the last member leave: the album stays with its owner and everyone is told (FL-53)', async () => {
      const member = UserFactory.create();
      const album = AlbumFactory.from().albumUser({ userId: member.id }).build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.albumUser.delete.mockResolvedValue([]);

      await sut.removeUser(AuthFactory.create(member), album.id, 'me');

      expect(mocks.albumUser.delete).toHaveBeenCalledWith({ albumId: album.id, userId: member.id });
      // Leaving never deletes the album or its items.
      expect(mocks.album.delete).not.toHaveBeenCalled();
      const payload = { albumId: album.id, userId: member.id, role: null };
      expect(mocks.websocket.clientSend).toHaveBeenCalledWith('AlbumUserUpdateV1', member.id, payload);
      expect(mocks.websocket.clientSend).toHaveBeenCalledWith('AlbumUserUpdateV1', owner.id, payload);
    });

    it('should allow a shared user to remove themselves using "me"', async () => {
      const user = UserFactory.create();
      const album = AlbumFactory.from().albumUser({ userId: user.id }).build();
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.albumUser.delete.mockResolvedValue([]);

      await sut.removeUser(AuthFactory.create(user), album.id, 'me');

      expect(mocks.albumUser.delete).toHaveBeenCalledTimes(1);
      expect(mocks.albumUser.delete).toHaveBeenCalledWith({ albumId: album.id, userId: user.id });
    });

    it('should not allow the owner to be removed', async () => {
      const album = AlbumFactory.from().albumUser().build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.album.getById.mockResolvedValue(getForAlbum(album));

      await expect(sut.removeUser(AuthFactory.create(owner), album.id, owner.id)).rejects.toBeInstanceOf(
        BadRequestException,
      );

      expect(mocks.albumUser.delete).not.toHaveBeenCalled();
    });

    it('should throw an error for a user not in the album', async () => {
      const album = AlbumFactory.from().albumUser().build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.album.getById.mockResolvedValue(getForAlbum(album));

      await expect(sut.removeUser(AuthFactory.create(owner), album.id, 'user-3')).rejects.toBeInstanceOf(
        BadRequestException,
      );

      expect(mocks.albumUser.delete).not.toHaveBeenCalled();
    });
  });

  describe('updateUser', () => {
    it('refuses somebody who is not a member, and tells nobody', async () => {
      const stranger = UserFactory.create();
      const album = AlbumFactory.from().albumUser().build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));

      await expect(
        sut.updateUser(AuthFactory.create(owner), album.id, stranger.id, { role: AlbumUserRole.Viewer }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.albumUser.update).not.toHaveBeenCalled();
      expect(mocks.websocket.clientSend).not.toHaveBeenCalled();
      expect(mocks.event.emit).not.toHaveBeenCalledWith('PushNotify', expect.anything());
    });

    it('never makes a member an owner: an album changes hands only through transfer', async () => {
      const editor = UserFactory.create();
      const album = AlbumFactory.from().albumUser({ userId: editor.id, role: AlbumUserRole.Editor }).build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));

      await expect(
        sut.updateUser(AuthFactory.create(owner), album.id, editor.id, { role: AlbumUserRole.Owner }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.albumUser.update).not.toHaveBeenCalled();
    });

    it("refuses an editor changing anyone's role (FL-1767)", async () => {
      const editor = UserFactory.create();
      const viewer = UserFactory.create();
      const album = AlbumFactory.from()
        .albumUser({ userId: editor.id, role: AlbumUserRole.Editor })
        .albumUser({ userId: viewer.id, role: AlbumUserRole.Viewer })
        .build();
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set());
      mocks.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));

      await expect(
        sut.updateUser(AuthFactory.create(editor), album.id, viewer.id, { role: AlbumUserRole.Editor }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.albumUser.update).not.toHaveBeenCalled();
    });

    it("refuses to change the owner's role, whatever order the members load in", async () => {
      const editor = UserFactory.create();
      const album = AlbumFactory.from().albumUser({ userId: editor.id, role: AlbumUserRole.Editor }).build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum({ ...album, albumUsers: album.albumUsers.toReversed() }));

      await expect(
        sut.updateUser(AuthFactory.create(owner), album.id, owner.id, { role: AlbumUserRole.Viewer }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.albumUser.update).not.toHaveBeenCalled();
    });

    it('should update user role', async () => {
      const user = UserFactory.create();
      const album = AlbumFactory.from().albumUser({ userId: user.id }).build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.albumUser.update.mockResolvedValue([]);

      await sut.updateUser(AuthFactory.create(owner), album.id, user.id, { role: AlbumUserRole.Viewer });

      expect(mocks.albumUser.update).toHaveBeenCalledWith(
        { albumId: album.id, userId: user.id },
        { role: AlbumUserRole.Viewer },
      );
    });

    it('tells the downgraded member and the album at once, so open pages drop controls (FL-53)', async () => {
      const user = UserFactory.create();
      const album = AlbumFactory.from().albumUser({ userId: user.id }).build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.albumUser.update.mockResolvedValue([]);

      await sut.updateUser(AuthFactory.create(owner), album.id, user.id, { role: AlbumUserRole.Viewer });

      const payload = { albumId: album.id, userId: user.id, role: AlbumUserRole.Viewer };
      expect(mocks.websocket.clientSend).toHaveBeenCalledWith('AlbumUserUpdateV1', user.id, payload);
      expect(mocks.websocket.clientSend).toHaveBeenCalledWith('AlbumUserUpdateV1', owner.id, payload);
    });

    it('turns the share of the sub-albums off without announcing a role change (FL-2068)', async () => {
      const user = UserFactory.create();
      const album = AlbumFactory.from().albumUser({ userId: user.id, role: AlbumUserRole.Viewer }).build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const childId = newUuid();
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.albumUser.update.mockResolvedValue([{ albumId: childId, userId: user.id, role: null }]);

      await sut.updateUser(AuthFactory.create(owner), album.id, user.id, {
        role: AlbumUserRole.Viewer,
        includeSubAlbums: false,
      });

      expect(mocks.albumUser.update).toHaveBeenCalledWith(
        { albumId: album.id, userId: user.id },
        { role: AlbumUserRole.Viewer, includeSubAlbums: false },
      );
      // access to the sub-album ended, so work done through it stops too
      expect(mocks.event.emit).toHaveBeenCalledExactlyOnceWith('AlbumUserRemove', {
        albumId: childId,
        userId: user.id,
        removedById: owner.id,
        viaParent: true,
      });
    });

    it('tells the member by push that their access changed (FL-228)', async () => {
      const user = UserFactory.create();
      const album = AlbumFactory.from().albumUser({ userId: user.id }).build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.albumUser.update.mockResolvedValue([]);

      await sut.updateUser(AuthFactory.create(owner), album.id, user.id, { role: AlbumUserRole.Viewer });

      expect(mocks.event.emit).toHaveBeenCalledWith(
        'PushNotify',
        expect.objectContaining({
          type: PushEventType.AccessChanged,
          userIds: [user.id],
          data: { albumId: album.id, change: 'role', role: AlbumUserRole.Viewer },
          systemTemplate: {
            version: 1,
            key: 'album-role-viewer',
            args: { albumName: album.albumName },
          },
        }),
      );
    });
  });

  describe('collections', () => {
    const emptyMetadata = (albumId: string) => ({
      albumId,
      assetCount: 0,
      startDate: null,
      endDate: null,
      lastModifiedAssetTimestamp: null,
    });

    it('creates a collection at the top level', async () => {
      const collection = AlbumFactory.from({ albumName: 'Family', kind: AlbumKind.Collection }).build();
      const { user: owner } = collection.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.album.create.mockResolvedValue(getForAlbum(collection));
      mocks.user.getMetadata.mockResolvedValue([]);
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set());

      const result = await sut.create(AuthFactory.create(owner), {
        albumName: 'Family',
        kind: AlbumKind.Collection,
        icon: 'mdiFolderMultipleOutline',
        color: 'teal',
      });

      expect(result.kind).toBe(AlbumKind.Collection);
      expect(mocks.album.create).toHaveBeenCalledWith(
        expect.objectContaining({
          albumName: 'Family',
          kind: AlbumKind.Collection,
          icon: 'mdiFolderMultipleOutline',
          color: 'teal',
        }),
        [],
        [{ userId: owner.id, role: AlbumUserRole.Owner }],
        owner.id,
      );
    });

    it('creates an album inside a collection the user can edit', async () => {
      const collection = AlbumFactory.from({ kind: AlbumKind.Collection }).build();
      const { user: owner } = collection.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const album = AlbumFactory.from({ parentId: collection.id }).owner(owner).build();
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([collection.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(collection));
      mocks.album.create.mockResolvedValue(getForAlbum(album));
      mocks.user.getMetadata.mockResolvedValue([]);
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set());

      await sut.create(AuthFactory.create(owner), { albumName: 'Rockies', parentId: collection.id });

      expect(mocks.access.album.checkOwnerAccess).toHaveBeenCalledWith(owner.id, new Set([collection.id]));
      expect(mocks.album.create).toHaveBeenCalledWith(
        expect.objectContaining({ parentId: collection.id, kind: AlbumKind.Album }),
        [],
        expect.anything(),
        owner.id,
      );
    });

    it.each([AlbumKind.Album, AlbumKind.Collection])('creates a %s inside an ordinary album', async (kind) => {
      const parent = AlbumFactory.create();
      const { user: owner } = parent.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const child = AlbumFactory.from({ parentId: parent.id, kind }).owner(owner).build();
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([parent.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(parent));
      mocks.album.create.mockResolvedValue(getForAlbum(child));
      mocks.user.getMetadata.mockResolvedValue([]);
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set());

      const result = await sut.create(AuthFactory.create(owner), { albumName: 'Nested', parentId: parent.id, kind });

      expect(result.parentId).toBe(parent.id);
      expect(result.kind).toBe(kind);
    });

    it('refuses to nest a shared space', async () => {
      const auth = AuthFactory.create();
      await expect(
        sut.create(auth, { albumName: 'Nested', parentId: newUuid(), kind: AlbumKind.Space }),
      ).rejects.toThrow('Shared spaces stay at the top level');
      expect(mocks.album.create).not.toHaveBeenCalled();
    });

    it('refuses to create inside a collection the user cannot see', async () => {
      const auth = AuthFactory.create();
      const collectionId = newUuid();
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set());
      mocks.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set());

      await expect(sut.create(auth, { albumName: 'Nested', parentId: collectionId })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(mocks.album.getById).not.toHaveBeenCalled();
      expect(mocks.album.create).not.toHaveBeenCalled();
    });

    it('moves an owned album into a collection and returns the refreshed album', async () => {
      const collection = AlbumFactory.from({ kind: AlbumKind.Collection }).build();
      // The factory always adds an owner, so `.owner()` would give the album a second one.
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      // The access check answers only for the ids it is asked about, as the real one does.
      mocks.access.album.checkOwnerAccess.mockImplementation((_userId, ids) =>
        Promise.resolve(new Set([...ids].filter((id) => id === album.id || id === collection.id))),
      );
      // The album stands alone until reparent moves it; the refreshed read then shows the new parent.
      let moved = false;
      mocks.album.reparent.mockImplementation(() => {
        moved = true;
        return Promise.resolve([]);
      });
      mocks.album.getById.mockImplementation((id: string) =>
        Promise.resolve(
          getForAlbum(id === collection.id ? collection : { ...album, parentId: moved ? collection.id : null }),
        ),
      );
      mocks.album.getMetadataForIds.mockResolvedValue([emptyMetadata(album.id)]);

      const result = await sut.moveToCollection(AuthFactory.create(owner), album.id, {
        collectionId: collection.id,
      });

      expect(mocks.album.reparent).toHaveBeenCalledWith(album.id, collection.id);
      expect(result.parentId).toBe(collection.id);
    });

    it('takes an album out of its collection with a null destination', async () => {
      const album = AlbumFactory.from({ parentId: newUuid() }).build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.getMetadataForIds.mockResolvedValue([emptyMetadata(album.id)]);

      await sut.moveToCollection(AuthFactory.create(owner), album.id, { collectionId: null });

      expect(mocks.album.reparent).toHaveBeenCalledWith(album.id, null);
    });

    it('refuses a move decided on an outdated directory (stale moved node)', async () => {
      // The client saw the album standing on its own, but it was moved into a collection since.
      const album = AlbumFactory.from({ parentId: newUuid() }).build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));

      await expect(
        sut.moveToCollection(AuthFactory.create(owner), album.id, { collectionId: newUuid(), expectedParentId: null }),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(mocks.album.reparent).not.toHaveBeenCalled();
    });

    it('passes the expected parent on so the move is checked again inside its transaction', async () => {
      const previous = newUuid();
      const album = AlbumFactory.from({ parentId: previous }).build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.getMetadataForIds.mockResolvedValue([emptyMetadata(album.id)]);

      await sut.moveToCollection(AuthFactory.create(owner), album.id, {
        collectionId: null,
        expectedParentId: previous,
      });

      expect(mocks.album.reparent).toHaveBeenCalledWith(album.id, null, previous);
    });

    it('does not reparent when the album is already in the destination', async () => {
      const collectionId = newUuid();
      const album = AlbumFactory.from({ parentId: collectionId }).build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.getMetadataForIds.mockResolvedValue([emptyMetadata(album.id)]);

      await sut.moveToCollection(AuthFactory.create(owner), album.id, { collectionId });

      expect(mocks.album.reparent).not.toHaveBeenCalled();
    });

    it('refuses to move a shared space', async () => {
      for (const kind of [AlbumKind.Space]) {
        const item = AlbumFactory.from({ kind }).build();
        const { user: owner } = item.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
        mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([item.id]));
        mocks.album.getById.mockResolvedValue(getForAlbum(item));

        await expect(
          sut.moveToCollection(AuthFactory.create(owner), item.id, { collectionId: newUuid() }),
        ).rejects.toThrow('Shared spaces stay at the top level');
      }
      expect(mocks.album.reparent).not.toHaveBeenCalled();
    });

    it('lets only the album owner move it, even when an editor can update it', async () => {
      const album = AlbumFactory.from().albumUser({ role: AlbumUserRole.Editor }).build();
      const editor = album.albumUsers.find(({ role }) => role === AlbumUserRole.Editor)!.user;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set());
      mocks.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));

      await expect(
        sut.moveToCollection(AuthFactory.create(editor), album.id, { collectionId: newUuid() }),
      ).rejects.toThrow(new ForbiddenException(ALBUM_MOVE_OWNER_ONLY));
      expect(mocks.album.reparent).not.toHaveBeenCalled();
    });

    it('refuses an editor who moves the album through an update (FL-83 AL-9)', async () => {
      const album = AlbumFactory.from().albumUser({ role: AlbumUserRole.Editor }).build();
      const editor = album.albumUsers.find(({ role }) => role === AlbumUserRole.Editor)!.user;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set());
      mocks.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));

      await expect(sut.update(AuthFactory.create(editor), album.id, { parentId: newUuid() })).rejects.toThrow(
        ForbiddenException,
      );
      expect(mocks.album.reparent).not.toHaveBeenCalled();
      expect(mocks.album.update).not.toHaveBeenCalled();
    });

    it('refuses a shared space as a nesting destination', async () => {
      const destination = AlbumFactory.from({ kind: AlbumKind.Space }).build();
      // The factory always adds an owner, so `.owner()` would give the album a second one.
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      // The access check answers only for the ids it is asked about, as the real one does.
      mocks.access.album.checkOwnerAccess.mockImplementation((_userId, ids) =>
        Promise.resolve(new Set([...ids].filter((id) => id === album.id || id === destination.id))),
      );
      mocks.album.getById.mockImplementation((id: string) =>
        Promise.resolve(getForAlbum(id === destination.id ? destination : album)),
      );

      await expect(
        sut.moveToCollection(AuthFactory.create(owner), album.id, { collectionId: destination.id }),
      ).rejects.toThrow('Albums cannot nest inside a shared space');
      expect(mocks.album.reparent).not.toHaveBeenCalled();
    });

    it('applies the same nesting rules to PATCH parentId', async () => {
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));

      await expect(sut.update(AuthFactory.create(owner), album.id, { parentId: album.id })).rejects.toThrow(
        'An album cannot be its own parent',
      );
      expect(mocks.album.reparent).not.toHaveBeenCalled();
      expect(mocks.album.update).not.toHaveBeenCalled();
    });

    it('rejects an icon outside the catalogue at the DTO boundary', () => {
      expect(CreateAlbumDto.schema.safeParse({ albumName: 'x', icon: 'mdiNotARealIcon' }).success).toBe(false);
      expect(CreateAlbumDto.schema.safeParse({ albumName: 'x', icon: 'mdiCameraOutline' }).success).toBe(true);
      expect(CreateAlbumDto.schema.safeParse({ albumName: 'x', icon: 'folder-heart' }).success).toBe(true);
    });

    it('deleting a collection keeps its albums, in one repository transaction', async () => {
      const collection = AlbumFactory.from({ kind: AlbumKind.Collection }).build();
      const { user: owner } = collection.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([collection.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(collection));

      await sut.delete(AuthFactory.create(owner), collection.id);

      expect(mocks.album.deleteCollection).toHaveBeenCalledWith(collection.id);
      expect(mocks.album.delete).not.toHaveBeenCalled();
      expect(mocks.album.reparent).not.toHaveBeenCalled();
    });

    it('deleting an ordinary album preserves its children', async () => {
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));

      await sut.delete(AuthFactory.create(owner), album.id);

      expect(mocks.album.deleteCollection).toHaveBeenCalledWith(album.id);
      expect(mocks.album.delete).not.toHaveBeenCalled();
      expect(mocks.album.reparent).not.toHaveBeenCalled();
    });
  });

  describe('stored album summaries (FL-1297)', () => {
    const albumsOf = (count: number) => {
      const owner = UserFactory.create();
      const albums = Array.from({ length: count }, () => AlbumFactory.from().owner(owner).build());
      mocks.album.getAll.mockResolvedValue(albums.map((album) => getForAlbum(album)));
      return { auth: AuthFactory.create(owner), albums, ids: albums.map(({ id }) => id) };
    };

    it('reads what it lists from the stored rows of this viewer, not from the assets', async () => {
      const { auth, albums, ids } = albumsOf(1);
      mocks.albumSummary.getByIds.mockResolvedValue([storedRow(ids[0], 7)]);

      const tree = await sut.getTree(auth);

      expect(mocks.albumSummary.getByIds).toHaveBeenCalledWith(
        albumViewerKey({ othersRulesViewerId: auth.user.id }),
        ids,
      );
      expect(tree.albums[0]).toMatchObject({ id: albums[0].id, assetCount: 7 });
      expect(tree.albums[0].statsPending).toBeUndefined();
    });

    it('does not read a stored row with the key of a session that has its PIN', async () => {
      const { ids } = albumsOf(1);
      const owner = UserFactory.create();
      const plain = AuthFactory.from(owner).session({ hasElevatedPermission: false }).build();
      const elevated = AuthFactory.from(owner).session({ hasElevatedPermission: true }).build();

      await sut.getTree(plain);
      await sut.getTree(elevated);

      const [plainKey, elevatedKey] = mocks.albumSummary.getByIds.mock.calls.map(([key]) => key);
      expect(plainKey).not.toEqual(elevatedKey);
      expect(mocks.albumSummary.getByIds.mock.calls[0][1]).toEqual(ids);
    });

    it('reports an album with no stored row as pending, with no count or dates', async () => {
      const { auth } = albumsOf(1);

      const tree = await sut.getTree(auth);

      expect(tree.albums[0]).toMatchObject({ assetCount: 0, statsPending: true });
      expect(tree.albums[0].startDate).toBeUndefined();
      expect(tree.albums[0].endDate).toBeUndefined();
    });

    it('answers before the first computation has finished, then stores it in small chunks', async () => {
      const { auth, ids } = albumsOf(450);
      let finish!: () => void;
      mocks.album.getMetadataForIds.mockReturnValueOnce(new Promise((resolve) => (finish = () => resolve([]))));

      const tree = await sut.getTree(auth);

      expect(tree.albums).toHaveLength(450);
      expect(mocks.albumSummary.upsert).not.toHaveBeenCalled();
      finish();
      await vi.waitFor(() => expect(mocks.albumSummary.upsert).toHaveBeenCalledTimes(3));
      const batches = mocks.albumSummary.upsert.mock.calls.map((call) => call[2]);
      const stored = batches.flat();
      expect(stored.toSorted()).toEqual(ids.toSorted());
      expect(batches.every((albumIds) => albumIds.length <= 200)).toBe(true);
    });

    it('never starts a second refresh of a viewer while one is running', async () => {
      const { auth } = albumsOf(1);
      mocks.album.getMetadataForIds.mockReturnValue(new Promise(() => {}));

      await sut.getTree(auth);
      await sut.getTree(auth);
      await sut.getTree(auth);

      await vi.waitFor(() => expect(mocks.album.getMetadataForIds).toHaveBeenCalledTimes(1));
    });

    it('recomputes only albums changed since their row, or with a row older than a day', async () => {
      const { auth, ids } = albumsOf(4);
      const hour = 60 * 60 * 1000;
      const now = Date.now();
      mocks.albumSummary.getByIds.mockResolvedValue([
        storedRow(ids[0], 1, new Date(now - hour)), // changed since
        storedRow(ids[1], 1, new Date(now - hour)), // changed, but before the row was computed
        storedRow(ids[2], 1, new Date(now - 25 * hour)), // too old
        storedRow(ids[3], 1, new Date(now - hour)), // untouched
      ]);
      mocks.albumSummary.getChangedAt.mockResolvedValue([
        { albumId: ids[0], changedAt: new Date(now - 60_000) },
        { albumId: ids[1], changedAt: new Date(now - 3 * hour) },
      ]);

      await sut.getTree(auth);

      await vi.waitFor(() => expect(mocks.albumSummary.upsert).toHaveBeenCalledTimes(1));
      expect(mocks.albumSummary.getChangedAt).toHaveBeenCalledWith(
        [ids[0], ids[1], ids[3]],
        new Date(now - hour - 2 * 60 * 1000),
      );
      expect(mocks.album.getMetadataForIds).toHaveBeenCalledWith([ids[2], ids[0]], {
        othersRulesViewerId: auth.user.id,
      });
    });

    it('re-reads a change inside the look-back once, not on every later check', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        const { auth, ids } = albumsOf(1);
        const computedAt = new Date(Date.now() - 60_000);
        mocks.albumSummary.getByIds.mockResolvedValue([storedRow(ids[0], 1, computedAt)]);
        mocks.albumSummary.getChangedAt.mockResolvedValue([
          { albumId: ids[0], changedAt: new Date(computedAt.getTime() - 30_000) },
        ]);

        await sut.getTree(auth);
        await vi.waitFor(() => expect(mocks.albumSummary.upsert).toHaveBeenCalledTimes(1));

        vi.setSystemTime(Date.now() + 20_000);
        await sut.getTree(auth);
        await vi.waitFor(() => expect(mocks.albumSummary.getChangedAt).toHaveBeenCalledTimes(2));
        await new Promise((resolve) => setImmediate(resolve));

        expect(mocks.albumSummary.upsert).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('remembers the newest of several changes to an album', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        const { auth, ids } = albumsOf(1);
        const computedAt = new Date(Date.now() - 60_000);
        mocks.albumSummary.getByIds.mockResolvedValue([storedRow(ids[0], 1, computedAt)]);
        mocks.albumSummary.getChangedAt.mockResolvedValue([
          { albumId: ids[0], changedAt: new Date(computedAt.getTime() - 10_000) },
          { albumId: ids[0], changedAt: new Date(computedAt.getTime() - 30_000) },
        ]);

        await sut.getTree(auth);
        await vi.waitFor(() => expect(mocks.albumSummary.upsert).toHaveBeenCalledTimes(1));

        vi.setSystemTime(Date.now() + 20_000);
        await sut.getTree(auth);
        await vi.waitFor(() => expect(mocks.albumSummary.getChangedAt).toHaveBeenCalledTimes(2));
        await new Promise((resolve) => setImmediate(resolve));

        expect(mocks.albumSummary.upsert).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('catches a change committed just before its row was read', async () => {
      const { auth, ids } = albumsOf(1);
      const computedAt = new Date(Date.now() - 60 * 60 * 1000);
      mocks.albumSummary.getByIds.mockResolvedValue([storedRow(ids[0], 1, computedAt)]);
      mocks.albumSummary.getChangedAt.mockResolvedValue([
        { albumId: ids[0], changedAt: new Date(computedAt.getTime() - 60_000) },
      ]);

      await sut.getTree(auth);

      await vi.waitFor(() => expect(mocks.albumSummary.upsert).toHaveBeenCalledTimes(1));
    });

    it('checks for changes at most every few seconds while every album has a row', async () => {
      const { auth, ids } = albumsOf(1);
      mocks.albumSummary.getByIds.mockResolvedValue([storedRow(ids[0], 1)]);

      await sut.getTree(auth);
      await vi.waitFor(() => expect(mocks.albumSummary.getChangedAt).toHaveBeenCalledTimes(1));
      await sut.getTree(auth);
      await sut.getAll(auth, {});

      expect(mocks.albumSummary.getChangedAt).toHaveBeenCalledTimes(1);
    });

    it('asks for the custom order once when building the hierarchy', async () => {
      const { auth } = albumsOf(2);

      await sut.getHierarchy(auth);

      expect(mocks.album.getPositions).toHaveBeenCalledTimes(1);
    });
  });

  describe('cover repair (FL-1791)', () => {
    it('repairs the covers of albums holding trashed or restored items, without waiting', () => {
      mocks.album.updateThumbnails.mockReturnValue(new Promise(() => {}));
      const assetIds = [newUuid(), newUuid()];

      sut.onAssetTrashRepairCovers({ assetId: assetIds[0], userId: newUuid() });
      sut.onAssetTrashAllRepairCovers({ assetIds, userId: newUuid() });
      sut.onAssetDeleteAllRepairCovers({ assetIds, userId: newUuid() });
      sut.onAssetRestoreAllRepairCovers({ assetIds, userId: newUuid() });

      expect(mocks.album.updateThumbnails.mock.calls).toEqual([
        [{ assetIds: [assetIds[0]] }],
        [{ assetIds }],
        [{ assetIds }],
        [{ assetIds }],
      ]);
    });

    it('never fails the trash that announced it', async () => {
      mocks.album.updateThumbnails.mockRejectedValue(new Error('database is away'));

      expect(() => sut.onAssetTrashAllRepairCovers({ assetIds: [newUuid()], userId: newUuid() })).not.toThrow();
      await vi.waitFor(() => expect(mocks.logger.error).toHaveBeenCalled());
    });

    it('repairs every album hourly in the background worker', async () => {
      mocks.album.updateThumbnails.mockResolvedValue(0);
      mocks.cron.create.mockReturnValue();

      sut.onBootstrapCoverRepair();
      expect(mocks.cron.create).toHaveBeenCalledWith(expect.objectContaining({ name: 'albumCoverRepair' }));

      await sut.repairAlbumCovers();
      expect(mocks.album.updateThumbnails).toHaveBeenCalledWith();
    });
  });

  describe('getRail (FL-1791)', () => {
    const railRow = (album: ReturnType<typeof getForAlbum>, role = AlbumUserRole.Owner, shared = false) => ({
      id: album.id,
      albumName: album.albumName,
      parentId: album.parentId,
      kind: album.kind,
      icon: album.icon,
      color: album.color ?? null,
      sortOrder: album.sortOrder,
      isLocked: false,
      role,
      shared,
    });

    it('returns nothing, and reads nothing more, when the user has no albums', async () => {
      mocks.album.getRail.mockResolvedValue([]);

      await expect(sut.getRail(AuthFactory.create())).resolves.toEqual({ albums: [] });
      expect(mocks.albumSummary.getByIds).not.toHaveBeenCalled();
    });

    it('returns only the slim fields, in the order and with the parents of the hierarchy', async () => {
      const collection = AlbumFactory.from({ albumName: 'Family', kind: AlbumKind.Collection }).build();
      const { user: owner } = collection.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const inside = AlbumFactory.from({ parentId: collection.id }).owner(owner).build();
      const loose = AlbumFactory.from().owner(owner).build();
      const sharedWithMe = AlbumFactory.from().albumUser({ userId: owner.id, role: AlbumUserRole.Viewer }).build();
      const space = AlbumFactory.from({ kind: AlbumKind.Space, parentId: collection.id }).owner(owner).build();
      const auth = AuthFactory.create(owner);
      const all = [loose, space, inside, sharedWithMe, collection].map((item) => getForAlbum(item));
      mocks.album.getAll.mockResolvedValue(all);
      mocks.album.getRail.mockResolvedValue(
        all.map((album) =>
          album.id === sharedWithMe.id ? railRow(album, AlbumUserRole.Viewer, true) : railRow(album),
        ),
      );
      mocks.albumSummary.getByIds.mockResolvedValue([storedRow(inside.id, 4), storedRow(loose.id, 2)]);
      mocks.smartAlbum.getSmartBackedAlbumKinds.mockResolvedValue(new Map([[loose.id, 'food']]));
      mocks.album.getBookmarkCounts.mockResolvedValue(new Map([[loose.id, 3]]));
      mocks.album.getPositions.mockResolvedValue(new Map([[sharedWithMe.id, 0]]));
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([collection.id]));

      const { albums } = await sut.getRail(auth);

      expect(mocks.album.getRail).toHaveBeenCalledWith(owner.id, { libraryScope: LibraryScope.Personal });
      expect(Object.keys(albums.find(({ id }) => id === loose.id)!).sort()).toEqual([
        'albumName',
        'assetCount',
        'bookmarkCount',
        'color',
        'icon',
        'id',
        'isLocked',
        'isSmart',
        'kind',
        'parentId',
        'role',
        'shared',
        'smartRuleId',
        'sortOrder',
      ]);
      expect(albums.find(({ id }) => id === loose.id)).toMatchObject({
        assetCount: 2,
        bookmarkCount: 3,
        isSmart: true,
        role: AlbumUserRole.Owner,
        shared: false,
      });
      expect(albums.find(({ id }) => id === sharedWithMe.id)).toMatchObject({
        assetCount: 0,
        statsPending: true,
        role: AlbumUserRole.Viewer,
        shared: true,
      });
      // a shared space is always top level, even one stored with a parent
      expect(albums.find(({ id }) => id === space.id)?.parentId).toBeNull();

      const flatten = (nodes: Awaited<ReturnType<typeof sut.getHierarchy>>['roots']): string[] =>
        nodes.flatMap(({ album, children }) => [`${album.id}<${album.parentId}`, ...flatten(children)]);
      const hierarchy = await sut.getHierarchy(auth);
      expect(albums.map(({ id, parentId }) => `${id}<${parentId}`)).toEqual(flatten(hierarchy.roots));
    });

    it('never names a collection the member cannot read, or a partner collection turned off', async () => {
      const member = UserFactory.create();
      const privateCollectionId = newUuid();
      const shared = AlbumFactory.from({ parentId: privateCollectionId })
        .albumUser({ userId: member.id, role: AlbumUserRole.Viewer })
        .build();
      mocks.album.getRail.mockResolvedValue([railRow(getForAlbum(shared), AlbumUserRole.Viewer, true)]);
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set());
      mocks.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set());

      const rail = await sut.getRail(AuthFactory.create(member));
      expect(rail.albums).toEqual([expect.objectContaining({ id: shared.id, parentId: null })]);
      expect(JSON.stringify(rail)).not.toContain(privateCollectionId);

      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([privateCollectionId]));
      mocks.partnerOrigin.getPartnerAlbumIds.mockResolvedValue([privateCollectionId]);
      mocks.user.getMetadata.mockResolvedValue([
        { key: UserMetadataKey.Preferences, value: { albums: { showPartnerAlbums: false } } },
      ]);
      const hidden = await sut.getRail(AuthFactory.create(member));
      expect(mocks.album.getRail).toHaveBeenLastCalledWith(member.id, {
        libraryScope: LibraryScope.Personal,
        excludeIds: [privateCollectionId],
      });
      expect(JSON.stringify(hidden)).not.toContain(privateCollectionId);
    });
  });

  describe('connected apps and Locked albums (FL-1791)', () => {
    it('never tells a connected app a Locked album exists, in the rail or in the stats', async () => {
      const auth = { ...AuthFactory.create(), oauthApp: { id: newUuid() } } as unknown as AuthDto;
      const [open, locked] = [newUuid(), newUuid()];
      const row = (id: string, isLocked: boolean, parentId: string | null = null) => ({
        id,
        albumName: 'Album',
        parentId,
        kind: AlbumKind.Album,
        icon: null,
        color: null,
        sortOrder: null,
        isLocked,
        role: AlbumUserRole.Owner,
        shared: false,
      });
      mocks.album.getRail.mockResolvedValue([row(locked, true), row(open, false, locked)]);
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([open, locked]));
      mocks.albumSummary.getByIds.mockResolvedValue([storedRow(open, 2), storedRow(locked, 9)]);

      const rail = await sut.getRail(auth);
      expect(rail.albums).toEqual([expect.objectContaining({ id: open, parentId: null })]);
      expect(JSON.stringify(rail)).not.toContain(locked);

      const stats = await sut.getStats(auth, { albumIds: [open, locked] });
      expect(stats.albums.map(({ id }) => id)).toEqual([open]);

      // the person themself still sees both
      const own = await sut.getStats(AuthFactory.create(auth.user), { albumIds: [open, locked] });
      expect(own.albums.map(({ id }) => id)).toEqual([open, locked]);
    });
  });

  describe('getStats (FL-1791)', () => {
    it('reads the stored numbers of the asked albums only, leaving out ones the user cannot read', async () => {
      const auth = AuthFactory.create();
      const [counted, waiting, notMine] = [newUuid(), newUuid(), newUuid()];
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([counted, waiting]));
      mocks.albumSummary.getByIds.mockResolvedValue([storedRow(counted, 7)]);

      const result = await sut.getStats(auth, { albumIds: [counted, waiting, notMine, counted] });

      expect(mocks.albumSummary.getByIds).toHaveBeenCalledWith(expect.any(String), [counted, waiting]);
      expect(result.albums).toEqual([
        expect.objectContaining({ id: counted, assetCount: 7 }),
        expect.objectContaining({ id: waiting, assetCount: 0, statsPending: true }),
      ]);
      expect(result.albums[0]).not.toHaveProperty('statsPending');
      expect(mocks.album.getAll).not.toHaveBeenCalled();
      expect(mocks.album.updateThumbnails).not.toHaveBeenCalled();
    });
  });

  describe('getTree', () => {
    it('returns empty groups when the user has no albums', async () => {
      mocks.album.getAll.mockResolvedValue([]);
      await expect(sut.getTree(AuthFactory.create())).resolves.toEqual({ collections: [], albums: [], spaces: [] });
      expect(mocks.album.getMetadataForIds).not.toHaveBeenCalled();
      expect(mocks.albumSummary.getByIds).not.toHaveBeenCalled();
    });

    it('leaves out partner albums only when the account turned them off', async () => {
      const auth = AuthFactory.create();
      const partnerAlbum = newUuid();
      mocks.album.getAll.mockResolvedValue([]);
      mocks.partnerOrigin.getPartnerAlbumIds.mockResolvedValue([partnerAlbum]);

      await sut.getTree(auth);
      expect(mocks.album.getAll).toHaveBeenLastCalledWith(auth.user.id, { libraryScope: LibraryScope.Personal });

      mocks.user.getMetadata.mockResolvedValue([
        { key: UserMetadataKey.Preferences, value: { albums: { showPartnerAlbums: false } } },
      ]);
      await sut.getTree(auth);
      expect(mocks.album.getAll).toHaveBeenLastCalledWith(auth.user.id, {
        libraryScope: LibraryScope.Personal,
        excludeIds: [partnerAlbum],
      });
    });

    it('clears the parent of a visible album whose partner collection is turned off', async () => {
      const hiddenCollection = newUuid();
      const child = AlbumFactory.from({ parentId: hiddenCollection }).build();
      const { user: owner } = child.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.album.getAll.mockResolvedValue([getForAlbum(child)]);
      mocks.album.getMetadataForIds.mockResolvedValue([]);
      mocks.smartAlbum.getSmartBackedAlbumKinds.mockResolvedValue(new Map());
      mocks.album.getBookmarkCounts.mockResolvedValue(new Map());
      mocks.album.getPositions.mockResolvedValue(new Map());
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([hiddenCollection]));
      mocks.partnerOrigin.getPartnerAlbumIds.mockResolvedValue([hiddenCollection]);
      mocks.user.getMetadata.mockResolvedValue([
        { key: UserMetadataKey.Preferences, value: { albums: { showPartnerAlbums: false } } },
      ]);

      const tree = await sut.getTree(AuthFactory.create(owner));

      expect(tree.albums.map(({ id, parentId }) => ({ id, parentId }))).toEqual([{ id: child.id, parentId: null }]);
    });

    it('lists only what the user owns or is shared with, shaped as shelves, albums and spaces', async () => {
      const collection = AlbumFactory.from({ albumName: 'Family', kind: AlbumKind.Collection }).build();
      const { user: owner } = collection.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const inside = AlbumFactory.from({ parentId: collection.id }).owner(owner).build();
      const loose = AlbumFactory.from().owner(owner).build();
      const sharedWithMe = AlbumFactory.from().albumUser({ userId: owner.id, role: AlbumUserRole.Viewer }).build();
      const space = AlbumFactory.from({ kind: AlbumKind.Space }).owner(owner).build();
      const auth = AuthFactory.create(owner);
      mocks.album.getAll.mockResolvedValue(
        [collection, inside, loose, sharedWithMe, space].map((item) => getForAlbum(item)),
      );
      mocks.albumSummary.getByIds.mockResolvedValue([
        storedRow(collection.id, 1),
        storedRow(inside.id, 4),
        storedRow(loose.id, 2),
      ]);
      mocks.smartAlbum.getSmartBackedAlbumKinds.mockResolvedValue(new Map([[loose.id, 'food']]));
      mocks.album.getBookmarkCounts.mockResolvedValue(new Map([[loose.id, 3]]));
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([collection.id]));
      const origin = { rootOwnerId: newUuid(), rootOwnerName: 'Jamie' };
      mocks.partnerOrigin.getOriginLabels.mockResolvedValue(new Map([[inside.id, origin]]));
      mocks.album.getICloudSharedAlbums.mockResolvedValue(new Map([[inside.id, 'joined']]));

      const tree = await sut.getTree(auth);

      // FL-1956: an iCloud Shared Album says so, and whose it is
      expect(tree.collections[0].albums[0].icloudSharedAlbum).toBe('joined');
      expect(tree.albums.find(({ id }) => id === loose.id)?.icloudSharedAlbum).toBeUndefined();
      expect(mocks.album.getICloudSharedAlbums).toHaveBeenCalledWith(expect.arrayContaining([inside.id]), owner.id);

      // FL-1298: the directory has to know a partner's copy, because it can't be merged.
      expect(tree.collections[0].albums[0].origin).toEqual(origin);
      expect(tree.albums.find(({ id }) => id === loose.id)?.origin).toBeUndefined();
      expect(mocks.album.getAll).toHaveBeenCalledWith(owner.id, { libraryScope: LibraryScope.Personal });
      expect(tree.collections).toHaveLength(1);
      expect(tree.collections[0].collection.id).toBe(collection.id);
      expect(tree.collections[0].albums.map(({ id }) => id)).toEqual([inside.id]);
      expect(tree.collections[0]).toMatchObject({ albumCount: 1, assetCount: 5 });
      expect(tree.albums.map(({ id }) => id)).toEqual([loose.id, sharedWithMe.id]);
      expect(tree.albums.find(({ id }) => id === loose.id)?.isSmart).toBe(true);
      // Boards counts links as items, so the tree carries them beside the media count.
      expect(tree.albums.find(({ id }) => id === loose.id)).toMatchObject({ assetCount: 2, bookmarkCount: 3 });
      expect(tree.albums.find(({ id }) => id === sharedWithMe.id)?.bookmarkCount).toBe(0);
      expect(tree.albums.find(({ id }) => id === sharedWithMe.id)?.isSmart).toBe(false);
      // FL-83 (AL-6): a built-in smart album names its kind, so Re-evaluate can scope to that album.
      expect(tree.albums.find(({ id }) => id === loose.id)?.smartKind).toBe('food');
      expect(tree.albums.find(({ id }) => id === sharedWithMe.id)?.smartKind).toBeNull();
      expect(tree.spaces.map(({ id }) => id)).toEqual([space.id]);
    });

    it('never shows a member the owner’s private collection of an album shared with them (FL-52)', async () => {
      const member = UserFactory.create();
      const privateCollectionId = newUuid();
      const shared = AlbumFactory.from({ parentId: privateCollectionId })
        .albumUser({ userId: member.id, role: AlbumUserRole.Viewer })
        .build();
      mocks.album.getAll.mockResolvedValue([getForAlbum(shared)]);
      mocks.album.getMetadataForIds.mockResolvedValue([]);
      mocks.smartAlbum.getSmartBackedAlbumKinds.mockResolvedValue(new Map());
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set());
      mocks.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set());

      const tree = await sut.getTree(AuthFactory.create(member));

      expect(tree.albums.map(({ id, parentId }) => ({ id, parentId }))).toEqual([{ id: shared.id, parentId: null }]);
      expect(JSON.stringify(tree)).not.toContain(privateCollectionId);
      const hierarchy = await sut.getHierarchy(AuthFactory.create(member));
      expect(hierarchy.roots).toHaveLength(1);
      expect(hierarchy.roots[0]).toMatchObject({ album: { id: shared.id, parentId: null }, children: [] });
      expect(JSON.stringify(hierarchy)).not.toContain(privateCollectionId);
    });

    it('marks the Recovered Media album the identical-files run made, by id (FL-416)', async () => {
      const recovered = AlbumFactory.from({ albumName: 'Renamed by its owner' }).build();
      const plain = AlbumFactory.from().build();
      mocks.album.getAll.mockResolvedValue([getForAlbum(recovered), getForAlbum(plain)]);
      mocks.album.getMetadataForIds.mockResolvedValue([]);
      mocks.smartAlbum.getSmartBackedAlbumKinds.mockResolvedValue(new Map());
      mocks.systemMetadata.get.mockResolvedValue({ recoveredAlbums: { someone: recovered.id } } as never);

      const tree = await sut.getTree(AuthFactory.create());

      expect(tree.albums.find(({ id }) => id === recovered.id)?.recovered).toBe(true);
      expect(tree.albums.find(({ id }) => id === plain.id)?.recovered).toBeUndefined();
    });

    it('masks hidden thumbnails in the tree exactly as in the list', async () => {
      const thumbnailAssetId = newUuid();
      const album = AlbumFactory.from({ albumThumbnailAssetId: thumbnailAssetId }).build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const auth = { ...AuthFactory.create(owner), hideNsfwAssets: true };
      mocks.album.getAll.mockResolvedValue([getForAlbum(album)]);
      mocks.album.getMetadataForIds.mockResolvedValue([]);
      mocks.smartAlbum.getSmartBackedAlbumKinds.mockResolvedValue(new Map());
      mocks.asset.getHiddenContentAssetIds.mockResolvedValue(new Set([thumbnailAssetId]));

      const tree = await sut.getTree(auth);

      expect(tree.albums[0].albumThumbnailAssetId).toBeNull();
      expect(mocks.album.getMetadataForIds).toHaveBeenCalledWith([album.id], {
        excludeNsfw: true,
        othersRulesViewerId: owner.id,
      });
    });

    it('uses the lightweight standalone preview path when standaloneLimit is set', async () => {
      const hiddenCollection = newUuid();
      const first = AlbumFactory.from({ parentId: hiddenCollection }).build();
      const { user: owner } = first.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const second = AlbumFactory.from().owner(owner).build();
      const auth = AuthFactory.create(owner);
      mocks.album.getStandalone.mockResolvedValue([getForAlbum(first), getForAlbum(second)]);
      mocks.albumSummary.getByIds.mockResolvedValue([storedRow(first.id, 4), storedRow(second.id, 2)]);
      mocks.smartAlbum.getSmartBackedAlbumKinds.mockResolvedValue(new Map([[second.id, 'food']]));
      mocks.album.getBookmarkCounts.mockResolvedValue(new Map([[first.id, 3]]));
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([hiddenCollection]));
      mocks.partnerOrigin.getPartnerAlbumIds.mockResolvedValue([hiddenCollection]);
      mocks.user.getMetadata.mockResolvedValue([
        { key: UserMetadataKey.Preferences, value: { albums: { showPartnerAlbums: false } } },
      ]);

      const tree = await sut.getTree(auth, { standaloneLimit: 6 });

      expect(mocks.album.getStandalone).toHaveBeenCalledWith(owner.id, {
        libraryScope: LibraryScope.Personal,
        limit: 6,
        excludeIds: [hiddenCollection],
      });
      expect(mocks.album.getAll).not.toHaveBeenCalled();
      expect(mocks.album.getPositions).not.toHaveBeenCalled();
      expect(tree.collections).toEqual([]);
      expect(tree.spaces).toEqual([]);
      expect(tree.albums.map(({ id, parentId }) => ({ id, parentId }))).toEqual([
        { id: first.id, parentId: null },
        { id: second.id, parentId: null },
      ]);
      expect(tree.albums[0]).toMatchObject({ assetCount: 4, bookmarkCount: 3, isSmart: false });
      expect(tree.albums[1]).toMatchObject({ assetCount: 2, bookmarkCount: 0, isSmart: true, smartKind: 'food' });
    });

    it('returns empty groups without reading metadata when standaloneLimit finds no albums', async () => {
      const auth = AuthFactory.create();
      mocks.album.getStandalone.mockResolvedValue([]);

      await expect(sut.getTree(auth, { standaloneLimit: 6 })).resolves.toEqual({
        collections: [],
        albums: [],
        spaces: [],
      });
      expect(mocks.album.getAll).not.toHaveBeenCalled();
      expect(mocks.albumSummary.getByIds).not.toHaveBeenCalled();
      expect(mocks.album.getPositions).not.toHaveBeenCalled();
    });

    it('refreshes expired summaries outside an earlier standaloneLimit preview while throttling checked albums', async () => {
      const auth = AuthFactory.create();
      const previewAlbum = AlbumFactory.from().owner(auth.user).build();
      const extraAlbum = AlbumFactory.from().owner(auth.user).build();
      const staleAt = new Date(Date.now() - 25 * 60 * 60 * 1000);

      mocks.album.getStandalone.mockResolvedValue([getForAlbum(previewAlbum)]);
      mocks.album.getAll.mockResolvedValue([getForAlbum(previewAlbum), getForAlbum(extraAlbum)]);
      mocks.album.getPositions.mockResolvedValue(new Map());
      mocks.album.getBookmarkCounts.mockResolvedValue(new Map());
      mocks.smartAlbum.getSmartBackedAlbumKinds.mockResolvedValue(new Map());
      mocks.album.getMetadataForIds.mockResolvedValue([]);
      mocks.albumSummary.getByIds.mockImplementation((_viewerKey, ids) =>
        Promise.resolve(ids.map((id) => (id === extraAlbum.id ? storedRow(id, 3, staleAt) : storedRow(id, 2)))),
      );

      await sut.getTree(auth, { standaloneLimit: 1 });
      await vi.waitFor(() => expect(mocks.albumSummary.getChangedAt).toHaveBeenCalledTimes(1));
      expect(mocks.albumSummary.getChangedAt).toHaveBeenCalledWith([previewAlbum.id], expect.any(Date));

      // Opening the full directory immediately afterward must still refresh the expired extra album
      // without re-checking the already-fresh preview album.
      await sut.getTree(auth);
      await vi.waitFor(() => expect(mocks.albumSummary.upsert).toHaveBeenCalledTimes(1));
      expect(mocks.albumSummary.upsert).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(Date),
        [extraAlbum.id],
        expect.any(Array),
      );
      expect(mocks.albumSummary.getChangedAt).toHaveBeenCalledTimes(1);
    });

    it('queues newly requested album IDs that arrive while a preview refresh is still active', async () => {
      const auth = AuthFactory.create();
      const previewAlbum = AlbumFactory.from().owner(auth.user).build();
      const extraAlbum = AlbumFactory.from().owner(auth.user).build();
      const staleAt = new Date(Date.now() - 25 * 60 * 60 * 1000);
      const firstCheck = Promise.withResolvers<Array<{ albumId: string; changedAt: Date }>>();

      mocks.album.getStandalone.mockResolvedValue([getForAlbum(previewAlbum)]);
      mocks.album.getAll.mockResolvedValue([getForAlbum(previewAlbum), getForAlbum(extraAlbum)]);
      mocks.album.getPositions.mockResolvedValue(new Map());
      mocks.album.getBookmarkCounts.mockResolvedValue(new Map());
      mocks.smartAlbum.getSmartBackedAlbumKinds.mockResolvedValue(new Map());
      mocks.album.getMetadataForIds.mockResolvedValue([]);
      mocks.albumSummary.getByIds.mockImplementation((_viewerKey, ids) =>
        Promise.resolve(ids.map((id) => (id === extraAlbum.id ? storedRow(id, 5, staleAt) : storedRow(id, 2)))),
      );
      mocks.albumSummary.getChangedAt.mockImplementationOnce(() => firstCheck.promise);

      await sut.getTree(auth, { standaloneLimit: 1 });
      await vi.waitFor(() => expect(mocks.albumSummary.getChangedAt).toHaveBeenCalledTimes(1));

      // Full directory request arrives while the preview refresh is still suspended.
      await sut.getTree(auth);
      firstCheck.resolve([]);

      await vi.waitFor(() => expect(mocks.albumSummary.upsert).toHaveBeenCalledTimes(1));
      expect(mocks.albumSummary.upsert).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(Date),
        [extraAlbum.id],
        expect.any(Array),
      );
    });
  });

  describe('custom order (FL-52)', () => {
    it('validates order against the requested workspace while keeping incoming shares', async () => {
      const rows = [
        {
          id: newUuid(),
          kind: AlbumKind.Album,
          parentId: null,
          libraryScope: LibraryScope.Personal,
          role: AlbumUserRole.Owner,
        },
        {
          id: newUuid(),
          kind: AlbumKind.Album,
          parentId: null,
          libraryScope: LibraryScope.Design,
          role: AlbumUserRole.Owner,
        },
        {
          id: newUuid(),
          kind: AlbumKind.Album,
          parentId: null,
          libraryScope: LibraryScope.Design,
          role: AlbumUserRole.Viewer,
        },
      ];
      mocks.album.setPositions.mockImplementation((_user, _ids, validate) => {
        validate?.(rows);
        return Promise.resolve();
      });
      await expect(
        sut.setOrder(authStub.admin, { parentId: null, hierarchy: true, albumIds: [rows[2].id, rows[0].id] }),
      ).resolves.toBeUndefined();
      await expect(
        sut.setOrder(authStub.admin, {
          parentId: null,
          hierarchy: true,
          libraryScope: LibraryScope.Design,
          albumIds: [rows[1].id, rows[2].id],
        }),
      ).resolves.toBeUndefined();
    });
    const setup = () => {
      const collection = AlbumFactory.from({ albumName: 'Family', kind: AlbumKind.Collection }).build();
      const { user: owner } = collection.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const first = AlbumFactory.from({ parentId: collection.id }).owner(owner).build();
      const second = AlbumFactory.from({ parentId: collection.id }).owner(owner).build();
      const loose = AlbumFactory.from().owner(owner).build();
      const sharedWithMe = AlbumFactory.from().albumUser({ userId: owner.id, role: AlbumUserRole.Viewer }).build();
      const visible = [collection, first, second, loose, sharedWithMe];
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([collection.id]));
      mocks.album.getAll.mockResolvedValue(visible.map((item) => getForAlbum(item)));
      // The repository reads the directory inside its transaction and hands it to the check.
      mocks.album.setPositions.mockImplementation((_userId, _albumIds, validate) => {
        validate?.(visible.map(({ id, kind, parentId }) => ({ id, kind, parentId: parentId ?? null })));
        return Promise.resolve();
      });
      return { auth: AuthFactory.create(owner), collection, first, second, loose, sharedWithMe };
    };

    it("returns every group of the tree in the person's own order", async () => {
      const { auth, first, second, loose, sharedWithMe } = setup();
      mocks.album.getMetadataForIds.mockResolvedValue([]);
      mocks.smartAlbum.getSmartBackedAlbumKinds.mockResolvedValue(new Map());
      mocks.album.getPositions.mockResolvedValue(
        new Map([
          [second.id, 0],
          [first.id, 1],
          [sharedWithMe.id, 0],
          [loose.id, 1],
        ]),
      );

      const tree = await sut.getTree(auth);

      expect(mocks.album.getPositions).toHaveBeenCalledWith(auth.user.id);
      expect(tree.collections[0].albums.map(({ id }) => id)).toEqual([second.id, first.id]);
      expect(tree.albums.map(({ id }) => id)).toEqual([sharedWithMe.id, loose.id]);
    });

    it('keeps a partner album the person turned off out of the group, so the order still saves', async () => {
      const { auth, loose, sharedWithMe } = setup();
      const partnerAlbum = newUuid();
      mocks.partnerOrigin.getPartnerAlbumIds.mockResolvedValue([partnerAlbum]);
      mocks.user.getMetadata.mockResolvedValue([
        { key: UserMetadataKey.Preferences, value: { albums: { showPartnerAlbums: false } } },
      ]);
      const validate = mocks.album.setPositions.getMockImplementation()!;
      mocks.album.setPositions.mockImplementation((userId, albumIds, check) =>
        validate(userId, albumIds, (rows) =>
          check?.([...rows, { id: partnerAlbum, kind: AlbumKind.Album, parentId: null }]),
        ),
      );

      await expect(
        sut.setOrder(auth, { parentId: null, albumIds: [sharedWithMe.id, loose.id] }),
      ).resolves.toBeUndefined();
    });

    it('saves the order of the albums inside a collection for this person only', async () => {
      const { auth, collection, first, second } = setup();

      await sut.setOrder(auth, { parentId: collection.id, albumIds: [second.id, first.id] });

      expect(mocks.album.setPositions).toHaveBeenCalledWith(auth.user.id, [second.id, first.id], expect.any(Function));
      // Organization only: no album row, membership or access changes.
      expect(mocks.album.update).not.toHaveBeenCalled();
      expect(mocks.album.reparent).not.toHaveBeenCalled();
    });

    it('orders a top-level group, including albums shared with the person', async () => {
      const { auth, loose, sharedWithMe } = setup();

      await sut.setOrder(auth, { parentId: null, albumIds: [sharedWithMe.id, loose.id] });

      expect(mocks.album.setPositions).toHaveBeenCalledWith(
        auth.user.id,
        [sharedWithMe.id, loose.id],
        expect.any(Function),
      );
    });

    it('refuses an order made from an outdated tree (an album moved out of the group since)', async () => {
      const { auth, collection, first, loose } = setup();

      // `loose` is not in the collection any more (or never was): the client's tree is stale.
      await expect(
        sut.setOrder(auth, { parentId: collection.id, albumIds: [loose.id, first.id] }),
      ).rejects.toBeInstanceOf(ConflictException);
      // The check runs before anything is written, inside the repository's transaction.
    });

    it('refuses an order that leaves out an album now in the group', async () => {
      const { auth, collection, first } = setup();

      await expect(sut.setOrder(auth, { parentId: collection.id, albumIds: [first.id] })).rejects.toBeInstanceOf(
        ConflictException,
      );
      // The check runs before anything is written, inside the repository's transaction.
    });

    it('refuses a collection the person can no longer see', async () => {
      const { auth, first } = setup();

      await expect(sut.setOrder(auth, { parentId: newUuid(), albumIds: [first.id] })).rejects.toBeInstanceOf(
        ConflictException,
      );
      // The check runs before anything is written, inside the repository's transaction.
    });

    it('refuses an album the person cannot see', async () => {
      const { auth } = setup();

      await expect(sut.setOrder(auth, { parentId: null, albumIds: [newUuid()] })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      // The check runs before anything is written, inside the repository's transaction.
    });

    it('refuses a repeated id', async () => {
      const { auth, loose } = setup();

      await expect(sut.setOrder(auth, { parentId: null, albumIds: [loose.id, loose.id] })).rejects.toThrow(
        'Each album may appear only once',
      );
      expect(mocks.album.setPositions).not.toHaveBeenCalled();
    });
  });

  describe('getIconCatalogue', () => {
    it('serves the pinned catalogue version, every name and the suggested groups', () => {
      const catalogue = sut.getIconCatalogue();
      expect(catalogue.version).toBe('7.4.47');
      expect(catalogue.names.length).toBeGreaterThan(7000);
      expect(catalogue.names).toContain('mdiCameraOutline');
      expect(catalogue.names).toContain('tabler:rollercoaster');
      expect(catalogue.names).toContain('material-symbols:stroller');
      expect(catalogue.suggested.flatMap(({ icons }) => icons)).toHaveLength(501);
      expect(catalogue.suggested[0]).toMatchObject({ label: 'Albums and photos' });
    });
  });

  describe('getAlbumInfo', () => {
    it('should get a shared album', async () => {
      const album = AlbumFactory.from().albumUser().build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getMetadataForIds.mockResolvedValue([
        {
          albumId: album.id,
          assetCount: 1,
          startDate: new Date('1970-01-01'),
          endDate: new Date('1970-01-01'),
          lastModifiedAssetTimestamp: new Date('1970-01-01'),
        },
      ]);

      mocks.frameleafUserLicense.getUserIds.mockResolvedValue([owner.id]);

      const result = await sut.get(AuthFactory.create(owner), album.id);

      expect(mocks.album.updateThumbnails).toHaveBeenCalledWith([album.id]);
      expect(mocks.album.getById).toHaveBeenCalledWith(
        album.id,
        { withAssets: false, othersRulesViewerId: owner.id },
        owner.id,
      );
      expect(mocks.access.album.checkOwnerAccess).toHaveBeenCalledWith(owner.id, new Set([album.id]));
      // supporter option (b): each member says whether they are a supporter
      expect(result.albumUsers.map(({ user, supporter }) => [user.id === owner.id, supporter])).toEqual([
        [true, true],
        [false, false],
      ]);
    });

    it('names the built-in smart album kind so Re-evaluate is scoped to it (FL-83, AL-6)', async () => {
      const album = AlbumFactory.from().build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getMetadataForIds.mockResolvedValue([]);
      mocks.smartAlbum.getSmartBackedAlbumKinds.mockResolvedValue(new Map([[album.id, 'food']]));

      const result = await sut.get(AuthFactory.create(owner), album.id);

      expect(result).toMatchObject({ isSmart: true, smartKind: 'food', smartRuleId: null });
    });

    it('should get a shared album via a shared link', async () => {
      const album = AlbumFactory.from().albumUser().build();
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.access.album.checkSharedLinkAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getMetadataForIds.mockResolvedValue([
        {
          albumId: album.id,
          assetCount: 1,
          startDate: new Date('1970-01-01'),
          endDate: new Date('1970-01-01'),
          lastModifiedAssetTimestamp: new Date('1970-01-01'),
        },
      ]);

      const auth = AuthFactory.from().sharedLink().build();
      await sut.get(auth, album.id);

      expect(mocks.album.getById).toHaveBeenCalledWith(
        album.id,
        { withAssets: false, othersRulesViewerId: auth.user.id },
        auth.user.id,
      );
      expect(mocks.access.album.checkSharedLinkAccess).toHaveBeenCalledWith(auth.sharedLink!.id, new Set([album.id]));
    });

    it("tells a shared link's visitor the members' names, never their emails (FL-83)", async () => {
      const album = AlbumFactory.from().albumUser().build();
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.access.album.checkSharedLinkAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getMetadataForIds.mockResolvedValue([]);

      const result = await sut.get(AuthFactory.from().sharedLink().build(), album.id);

      expect(result.albumUsers).toHaveLength(2);
      for (const [index, { user }] of result.albumUsers.entries()) {
        expect(user.email).toBe('');
        expect(user.name).toBe(album.albumUsers[index].user.name);
        expect(user.avatarColor).toBeDefined();
      }
    });

    it('should get a shared album via shared with user', async () => {
      const user = UserFactory.create();
      const album = AlbumFactory.from().albumUser({ userId: user.id }).build();
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getMetadataForIds.mockResolvedValue([
        {
          albumId: album.id,
          assetCount: 1,
          startDate: new Date('1970-01-01'),
          endDate: new Date('1970-01-01'),
          lastModifiedAssetTimestamp: new Date('1970-01-01'),
        },
      ]);

      await sut.get(AuthFactory.create(user), album.id);

      expect(mocks.album.getById).toHaveBeenCalledWith(
        album.id,
        { withAssets: false, othersRulesViewerId: user.id },
        user.id,
      );
      expect(mocks.access.album.checkSharedAlbumAccess).toHaveBeenCalledWith(
        user.id,
        new Set([album.id]),
        AlbumUserRole.Viewer,
      );
    });

    it('should throw an error for no access', async () => {
      const auth = AuthFactory.create();
      await expect(sut.get(auth, 'album-123')).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.access.album.checkOwnerAccess).toHaveBeenCalledWith(auth.user.id, new Set(['album-123']));
      expect(mocks.access.album.checkSharedAlbumAccess).toHaveBeenCalledWith(
        auth.user.id,
        new Set(['album-123']),
        AlbumUserRole.Viewer,
      );
    });
  });

  describe('getMapMarkers (FL-51)', () => {
    const albumId = newUuid();
    const after = new Date('2026-01-01T00:00:00.000Z');
    const before = new Date('2026-06-30T00:00:00.000Z');

    beforeEach(() => {
      mocks.map.getAlbumMapMarkers.mockResolvedValue([]);
    });

    it('requires album read access before reading any markers', async () => {
      const auth = AuthFactory.create();
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set());
      mocks.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set());

      await expect(sut.getMapMarkers(auth, albumId, { isFavorite: true })).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.map.getAlbumMapMarkers).not.toHaveBeenCalled();
    });

    it("narrows a member's album map by the settings sheet, with favorites scoped to the viewer", async () => {
      const auth = AuthFactory.create();
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([albumId]));

      await sut.getMapMarkers(auth, albumId, {
        isArchived: false,
        isFavorite: true,
        fileCreatedAfter: after,
        fileCreatedBefore: before,
      });

      expect(mocks.map.getAlbumMapMarkers).toHaveBeenCalledWith(albumId, {
        isArchived: false,
        isFavorite: true,
        fileCreatedAfter: after,
        fileCreatedBefore: before,
        favoriteOwnerId: auth.user.id,
        othersRulesViewerId: auth.user.id,
      });
    });

    it('keeps the album behaviour for a client that sends no filters', async () => {
      const auth = AuthFactory.create();
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([albumId]));

      await sut.getMapMarkers(auth, albumId);

      expect(mocks.map.getAlbumMapMarkers).toHaveBeenCalledWith(albumId, {
        favoriteOwnerId: auth.user.id,
        othersRulesViewerId: auth.user.id,
      });
    });

    it("keeps only the viewer's own items when Partner items is off, as the prototype does", async () => {
      const auth = AuthFactory.create();
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([albumId]));

      await sut.getMapMarkers(auth, albumId, { withPartners: false, withSharedAlbums: true });
      expect(mocks.map.getAlbumMapMarkers).toHaveBeenLastCalledWith(albumId, {
        favoriteOwnerId: auth.user.id,
        onlyOwnerId: auth.user.id,
        othersRulesViewerId: auth.user.id,
      });

      // "Shared spaces" only hides the viewer's own shared-space-only items, which album markers never are
      await sut.getMapMarkers(auth, albumId, { withPartners: true, withSharedAlbums: false });
      expect(mocks.map.getAlbumMapMarkers).toHaveBeenLastCalledWith(albumId, {
        favoriteOwnerId: auth.user.id,
        othersRulesViewerId: auth.user.id,
      });

      await sut.getMapMarkers(auth, albumId, { withPartners: true, withSharedAlbums: true });
      expect(mocks.map.getAlbumMapMarkers).toHaveBeenLastCalledWith(albumId, {
        favoriteOwnerId: auth.user.id,
        othersRulesViewerId: auth.user.id,
      });
    });

    it("ignores the filters on a shared link, which would otherwise reveal the owner's favorites", async () => {
      const auth = AuthFactory.from().sharedLink({ showExif: true }).build();
      mocks.access.album.checkSharedLinkAccess.mockResolvedValue(new Set([albumId]));

      await sut.getMapMarkers(auth, albumId, {
        isFavorite: true,
        isArchived: false,
        fileCreatedAfter: after,
        withPartners: false,
        withSharedAlbums: false,
      });

      expect(mocks.map.getAlbumMapMarkers).toHaveBeenCalledWith(albumId, { othersRulesViewerId: auth.user.id });
    });

    it('returns nothing to a shared link that hides metadata, filters or not', async () => {
      const auth = AuthFactory.from().sharedLink({ showExif: false }).build();
      mocks.access.album.checkSharedLinkAccess.mockResolvedValue(new Set([albumId]));

      await expect(sut.getMapMarkers(auth, albumId, { isFavorite: false })).resolves.toEqual([]);
      expect(mocks.map.getAlbumMapMarkers).not.toHaveBeenCalled();
    });
  });

  describe('getPeople (FL-809)', () => {
    const albumId = newUuid();
    const updatedAt = new Date('2026-11-01T10:00:00.000Z');
    const person = { id: newUuid(), name: 'Jamie', count: 3, updatedAt };

    it('lists the named people for an owner, editor or viewer member', async () => {
      const auth = AuthFactory.create();
      mocks.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set([albumId]));
      mocks.person.getAlbumPeople.mockResolvedValue([person]);

      await expect(sut.getPeople(auth, albumId)).resolves.toEqual([
        { id: person.id, name: 'Jamie', count: 3, updatedAt: '2026-11-01T10:00:00.000Z' },
      ]);
      expect(mocks.person.getAlbumPeople).toHaveBeenCalledWith(
        albumId,
        auth.user.id,
        expect.objectContaining({ othersRulesViewerId: auth.user.id }),
        50,
      );
    });

    it('refuses someone who is not a member', async () => {
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set());
      mocks.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set());

      await expect(sut.getPeople(AuthFactory.create(), albumId)).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.person.getAlbumPeople).not.toHaveBeenCalled();
    });

    it("names people to a shared link that shows metadata, under every owner's Locked rules", async () => {
      const auth = AuthFactory.from().sharedLink({ showExif: true }).build();
      mocks.access.album.checkSharedLinkAccess.mockResolvedValue(new Set([albumId]));
      mocks.person.getAlbumPeople.mockResolvedValue([person]);

      await expect(sut.getPeople(auth, albumId)).resolves.toHaveLength(1);
      expect(mocks.person.getAlbumPeople).toHaveBeenCalledWith(
        albumId,
        auth.user.id,
        expect.objectContaining({ othersRulesViewerId: null }),
        50,
      );
    });

    it('never names anyone to a shared link that hides metadata', async () => {
      const auth = AuthFactory.from().sharedLink({ showExif: false }).build();
      mocks.access.album.checkSharedLinkAccess.mockResolvedValue(new Set([albumId]));

      await expect(sut.getPeople(auth, albumId)).rejects.toBeInstanceOf(ForbiddenException);
      expect(mocks.person.getAlbumPeople).not.toHaveBeenCalled();
    });
  });

  describe('addAssets', () => {
    it('reports the back of a print as not addable and writes nothing (FL-967)', async () => {
      const back = AssetFactory.create();
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const auth = AuthFactory.create(owner);
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([back.id]));
      mocks.access.asset.checkPrintBacks.mockResolvedValue(new Set([back.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.getAssetIds.mockResolvedValue(new Set());

      await expect(sut.addAssetsToAlbums(auth, { albumIds: [album.id], assetIds: [back.id] })).resolves.toEqual({
        success: false,
        error: BulkIdErrorReason.NO_PERMISSION,
      });

      expect(mocks.album.addAssetIdsToAlbums).not.toHaveBeenCalled();
    });

    it.each(['add', 'remove', 'bulk-add'] as const)(
      'keeps %s membership writes behind origin edit admission',
      async (action) => {
        const asset = AssetFactory.create();
        const album = AlbumFactory.from({ albumThumbnailAssetId: asset.id }).build();
        const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
        const auth = AuthFactory.create(owner);
        mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
        mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
        mocks.album.getById.mockResolvedValue(getForAlbum(album));
        mocks.album.getAssetIds.mockResolvedValue(new Set(action === 'remove' ? [asset.id] : []));
        mocks.partnerOrigin.withOriginEdit.mockRejectedValue(new Error('origin busy'));

        await expect(
          action === 'bulk-add'
            ? sut.addAssetsToAlbums(auth, { albumIds: [album.id], assetIds: [asset.id] })
            : action === 'add'
              ? sut.addAssets(auth, album.id, { ids: [asset.id] })
              : sut.removeAssets(auth, album.id, { ids: [asset.id] }),
        ).rejects.toThrow('origin busy');

        expect(mocks.album.addAssetIds).not.toHaveBeenCalled();
        expect(mocks.album.removeAssetIds).not.toHaveBeenCalled();
        expect(mocks.album.addAssetIdsToAlbums).not.toHaveBeenCalled();
        expect(mocks.event.emit).not.toHaveBeenCalled();
      },
    );

    it('locks what the add put in a locked album, reading the lock after the write', async () => {
      const owner = UserFactory.create();
      const album = AlbumFactory.from().owner(owner).build();
      const [mine, theirs] = [AssetFactory.create({ ownerId: owner.id }), AssetFactory.create()];
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([mine.id, theirs.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.getAssetIds.mockResolvedValueOnce(new Set());
      // the album was locked after it was read: only the query after the write knows
      mocks.album.getUnlockedItemsInLockedAlbums.mockResolvedValue([{ assetId: mine.id, ownerId: owner.id }]);
      mocks.asset.findLockGroupIds.mockResolvedValue([mine.id]);
      mocks.asset.lock.mockResolvedValue([mine.id]);

      await sut.addAssets(AuthFactory.create(owner), album.id, { ids: [mine.id, theirs.id] });

      expect(mocks.album.getUnlockedItemsInLockedAlbums).toHaveBeenCalledWith({
        albumId: album.id,
        assetIds: [mine.id, theirs.id],
      });
      expect(mocks.asset.lock).toHaveBeenCalledTimes(1);
      expect(mocks.asset.lock).toHaveBeenCalledWith([mine.id], AssetLockReason.Marked, owner.id);
    });

    it('records the album as used lately by the person who added (FL-1814)', async () => {
      const owner = UserFactory.create();
      const album = AlbumFactory.from().owner(owner).build();
      const asset = AssetFactory.create({ ownerId: owner.id });
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.getAssetIds.mockResolvedValueOnce(new Set());

      await sut.addAssets(AuthFactory.create(owner), album.id, { ids: [asset.id] });

      expect(mocks.album.recordUse).toHaveBeenCalledWith(owner.id, [album.id]);
    });

    it('records nothing when nothing was added (FL-1814)', async () => {
      const owner = UserFactory.create();
      const album = AlbumFactory.from().owner(owner).build();
      const asset = AssetFactory.create({ ownerId: owner.id });
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.getAssetIds.mockResolvedValueOnce(new Set([asset.id]));

      await sut.addAssets(AuthFactory.create(owner), album.id, { ids: [asset.id] });

      expect(mocks.album.recordUse).not.toHaveBeenCalled();
    });

    it.each([
      ['a shared link sync', 'link-1', {}],
      ['auto-add', undefined, { automatic: true }],
    ] as const)('does not count %s as using the album (FL-1814)', async (_, sourceLinkId, options) => {
      const owner = UserFactory.create();
      const album = AlbumFactory.from().owner(owner).build();
      const asset = AssetFactory.create({ ownerId: owner.id });
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.getAssetIds.mockResolvedValueOnce(new Set());
      mocks.albumSource.getRecordedAssetIds.mockResolvedValue(new Set());
      mocks.albumSource.get.mockResolvedValue({ albumId: album.id, albumName: 'Shared with me' } as never);
      mocks.album.addAssetIdsReturning.mockResolvedValue([{ albumId: album.id, assetId: asset.id }] as never);

      await sut.addAssets(AuthFactory.create(owner), album.id, { ids: [asset.id] }, sourceLinkId, options);

      expect(mocks.album.recordUse).not.toHaveBeenCalled();
    });

    it('still finishes the add when recording "Used lately" fails (FL-1814)', async () => {
      const owner = UserFactory.create();
      const album = AlbumFactory.from().owner(owner).build();
      const asset = AssetFactory.create({ ownerId: owner.id });
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.getAssetIds.mockResolvedValueOnce(new Set());
      mocks.album.recordUse.mockRejectedValue(new Error('deadlock'));

      await expect(sut.addAssets(AuthFactory.create(owner), album.id, { ids: [asset.id] })).resolves.toEqual([
        { id: asset.id, success: true },
      ]);
      expect(mocks.album.updateNewestCovers).toHaveBeenCalledWith([album.id]);
    });

    it.each(['add', 'bulk-add'] as const)('never makes an item it just locked the cover (%s)', async (action) => {
      const owner = UserFactory.create();
      const album = AlbumFactory.from({ isLocked: true }).owner(owner).build();
      const [mine, theirs] = [AssetFactory.create({ ownerId: owner.id }), AssetFactory.create()];
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([mine.id, theirs.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.getAssetIds.mockResolvedValue(new Set());
      mocks.album.getUnlockedItemsInLockedAlbums.mockResolvedValue([{ assetId: mine.id, ownerId: owner.id }]);
      mocks.asset.findLockGroupIds.mockResolvedValue([mine.id]);
      const lockedNow = new Set<string>();
      mocks.asset.lock.mockImplementation((ids) => {
        for (const id of ids) lockedNow.add(id);
        return Promise.resolve(ids);
      });
      mocks.asset.getLockedAssetIds.mockImplementation(() => Promise.resolve(new Set(lockedNow)));
      mocks.asset.getHiddenContentAssetIds.mockResolvedValue(new Set());

      const auth = AuthFactory.create(owner);
      await (action === 'add'
        ? sut.addAssets(auth, album.id, { ids: [mine.id, theirs.id] })
        : sut.addAssetsToAlbums(auth, { albumIds: [album.id], assetIds: [mine.id, theirs.id] }));

      expect(mocks.album.update).toHaveBeenCalledWith(
        album.id,
        expect.objectContaining({ albumThumbnailAssetId: theirs.id }),
        owner.id,
      );
    });

    it.each(['add', 'bulk-add'] as const)(
      'finishes the add when its lock fails, for every album (%s)',
      async (action) => {
        const owner = UserFactory.create();
        const [album1, album2] = [
          AlbumFactory.from({ isLocked: true }).owner(owner).build(),
          AlbumFactory.from().owner(owner).build(),
        ];
        const asset = AssetFactory.create({ ownerId: owner.id });
        mocks.access.album.checkOwnerAccess.mockImplementation((_userId, ids) => Promise.resolve(new Set(ids)));
        mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
        mocks.album.getById.mockImplementation((id) =>
          Promise.resolve(getForAlbum(id === album1.id ? album1 : album2)),
        );
        mocks.album.getAssetIds.mockResolvedValue(new Set());
        mocks.album.getUnlockedItemsInLockedAlbums.mockRejectedValueOnce(new Error('database busy'));

        const auth = AuthFactory.create(owner);
        await (action === 'add'
          ? sut.addAssets(auth, album1.id, { ids: [asset.id] })
          : sut.addAssetsToAlbums(auth, { albumIds: [album1.id, album2.id], assetIds: [asset.id] }));

        const updated = mocks.event.emit.mock.calls
          .filter(([name]) => name === 'AlbumUpdate')
          .map(([, event]) => (event as { id: string }).id);
        expect(updated).toEqual(action === 'add' ? [album1.id] : [album1.id, album2.id]);
        expect(mocks.classification.recordAlbumAdditions).toHaveBeenCalledWith(album1.id, [asset.id], owner.id);
      },
    );

    it('does not lock items added to an unlocked album', async () => {
      const owner = UserFactory.create();
      const album = AlbumFactory.from().owner(owner).build();
      const asset = AssetFactory.create({ ownerId: owner.id });
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.getAssetIds.mockResolvedValueOnce(new Set());

      await sut.addAssets(AuthFactory.create(owner), album.id, { ids: [asset.id] });

      expect(mocks.asset.lock).not.toHaveBeenCalled();
    });

    describe('connected apps (FL-1422)', () => {
      const asApp = (owner: ReturnType<typeof UserFactory.create>): AuthDto => ({
        ...AuthFactory.create(owner),
        oauthApp: {
          clientId: 'client',
          clientName: 'Test app',
          grantId: 'grant',
          scopes: ['albums:write'],
          resource: null,
        },
      });

      it.each([
        ['sharing', { albumUsers: [{ userId: 'someone-else', role: AlbumUserRole.Editor }] }],
        ['a shared space', { kind: AlbumKind.Space }],
        ['nesting', { parentId: 'parent' }],
      ] satisfies [string, Partial<CreateAlbumDto>][])(
        'refuses an app creating an album with %s (FL-1499)',
        async (_name, extra) => {
          const owner = UserFactory.create();
          await expect(sut.create(asApp(owner), { albumName: 'From an app', ...extra })).rejects.toBeInstanceOf(
            ForbiddenException,
          );
          expect(mocks.album.create).not.toHaveBeenCalled();
        },
      );

      it.each(['add', 'bulk-add'] as const)(
        'refuses an app adding to a Locked album before anything is written or locked (%s)',
        async (action) => {
          const owner = UserFactory.create();
          const [locked, open] = [
            AlbumFactory.from({ isLocked: true }).owner(owner).build(),
            AlbumFactory.from().owner(owner).build(),
          ];
          const asset = AssetFactory.create({ ownerId: owner.id });
          mocks.access.album.checkOwnerAccess.mockImplementation((_userId, ids) => Promise.resolve(new Set(ids)));
          mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
          mocks.album.getById.mockImplementation((id) =>
            Promise.resolve(getForAlbum(id === locked.id ? locked : open)),
          );
          mocks.album.getAssetIds.mockResolvedValue(new Set());
          mocks.album.getUnlockedItemsInLockedAlbums.mockResolvedValue([{ assetId: asset.id, ownerId: owner.id }]);

          const auth = asApp(owner);
          const attempt =
            action === 'add'
              ? sut.addAssets(auth, locked.id, { ids: [asset.id] })
              : // the unlocked album comes first: one Locked target still refuses the whole request
                sut.addAssetsToAlbums(auth, { albumIds: [open.id, locked.id], assetIds: [asset.id] });
          await expect(attempt).rejects.toBeInstanceOf(ForbiddenException);
          await expect(attempt).rejects.toThrow('Connected apps can’t add to a Locked album');

          expect(mocks.album.addAssetIds).not.toHaveBeenCalled();
          expect(mocks.album.addAssetIdsToAlbums).not.toHaveBeenCalled();
          expect(mocks.partnerOrigin.withOriginEdit).not.toHaveBeenCalled();
          expect(mocks.album.getUnlockedItemsInLockedAlbums).not.toHaveBeenCalled();
          expect(mocks.asset.lock).not.toHaveBeenCalled();
          expect(mocks.event.emit).not.toHaveBeenCalled();
        },
      );

      it.each(['add', 'bulk-add'] as const)('still lets an app add to an unlocked album (%s)', async (action) => {
        const owner = UserFactory.create();
        const album = AlbumFactory.from().owner(owner).build();
        const asset = AssetFactory.create({ ownerId: owner.id });
        mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
        mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
        mocks.album.getById.mockResolvedValue(getForAlbum(album));
        mocks.album.getAssetIds.mockResolvedValue(new Set());

        const auth = asApp(owner);
        await (action === 'add'
          ? sut.addAssets(auth, album.id, { ids: [asset.id] })
          : sut.addAssetsToAlbums(auth, { albumIds: [album.id], assetIds: [asset.id] }));

        expect(action === 'add' ? mocks.album.addAssetIds : mocks.album.addAssetIdsToAlbums).toHaveBeenCalledTimes(1);
        expect(mocks.asset.lock).not.toHaveBeenCalled();
      });

      it.each(['add', 'bulk-add'] as const)(
        'a signed-in person adding to a Locked album still locks what they add (%s)',
        async (action) => {
          const owner = UserFactory.create();
          const album = AlbumFactory.from({ isLocked: true }).owner(owner).build();
          const asset = AssetFactory.create({ ownerId: owner.id });
          mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
          mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
          mocks.album.getById.mockResolvedValue(getForAlbum(album));
          mocks.album.getAssetIds.mockResolvedValue(new Set());
          mocks.album.getUnlockedItemsInLockedAlbums.mockResolvedValue([{ assetId: asset.id, ownerId: owner.id }]);
          mocks.asset.findLockGroupIds.mockResolvedValue([asset.id]);
          mocks.asset.lock.mockResolvedValue([asset.id]);

          const auth = AuthFactory.create(owner);
          await (action === 'add'
            ? sut.addAssets(auth, album.id, { ids: [asset.id] })
            : sut.addAssetsToAlbums(auth, { albumIds: [album.id], assetIds: [asset.id] }));

          expect(mocks.album.getUnlockedItemsInLockedAlbums).toHaveBeenCalledWith({
            albumId: album.id,
            assetIds: [asset.id],
          });
          expect(mocks.asset.lock).toHaveBeenCalledWith([asset.id], AssetLockReason.Marked, owner.id);
        },
      );
    });

    it('tells partner copies about the lock even when the follow-up after it fails', async () => {
      const owner = UserFactory.create();
      const album = AlbumFactory.from().owner(owner).build();
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.update.mockResolvedValue(getForAlbum(album));
      mocks.album.getUnlockedItemsInLockedAlbums.mockResolvedValue([{ assetId: 'a1', ownerId: owner.id }]);
      mocks.asset.findLockGroupIds.mockResolvedValue(['a1']);
      mocks.asset.lock.mockResolvedValue(['a1']);
      mocks.partnerOrigin.getIdsWithFollowers.mockResolvedValue(['a1']);
      mocks.asset.getLockedEncryptionItems.mockRejectedValue(new Error('seal queue down'));

      await expect(sut.update(AuthFactory.create(owner), album.id, { isLocked: true })).rejects.toThrow(
        'seal queue down',
      );

      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        expect.objectContaining({ name: JobName.PartnerPropagate, data: expect.objectContaining({ sourceId: 'a1' }) }),
      ]);
    });

    it('still runs the post-lock follow-up when telling partner copies fails', async () => {
      const owner = UserFactory.create();
      const album = AlbumFactory.from().owner(owner).build();
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.update.mockResolvedValue(getForAlbum(album));
      mocks.album.getUnlockedItemsInLockedAlbums.mockResolvedValue([{ assetId: 'a1', ownerId: owner.id }]);
      mocks.asset.findLockGroupIds.mockResolvedValue(['a1']);
      mocks.asset.lock.mockResolvedValue(['a1']);
      mocks.partnerOrigin.getIdsWithFollowers.mockRejectedValue(new Error('origin down'));
      mocks.asset.getLockedEncryptionItems.mockResolvedValue([]);

      await expect(sut.update(AuthFactory.create(owner), album.id, { isLocked: true })).rejects.toThrow('origin down');

      expect(mocks.asset.getLockedEncryptionItems).toHaveBeenCalledWith(['a1']);
      expect(mocks.event.emit).toHaveBeenCalledWith('AssetLocked', { assetIds: ['a1'] });
    });

    it('locks a very large album in batches', async () => {
      const owner = UserFactory.create();
      const album = AlbumFactory.from().owner(owner).build();
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.update.mockResolvedValue(getForAlbum(album));
      mocks.album.getUnlockedItemsInLockedAlbums.mockResolvedValue(
        Array.from({ length: 20_001 }, (_, i) => ({ assetId: `a${i}`, ownerId: owner.id })),
      );
      mocks.asset.findLockGroupIds.mockResolvedValue([]);
      mocks.asset.lock.mockResolvedValue([]);

      await sut.update(AuthFactory.create(owner), album.id, { isLocked: true });

      expect(mocks.asset.lock.mock.calls.map(([ids]) => ids.length)).toEqual([10_000, 10_000, 1]);
    });

    it('looks up very large adds in chunks', async () => {
      const ids = Array.from({ length: 20_001 }, (_, i) => `a${i}`);
      await (sut as any).lockAlbumItems({ albumId: 'album-1', assetIds: ids });
      const calls = mocks.album.getUnlockedItemsInLockedAlbums.mock.calls.map(([filter]) => filter?.assetIds?.length);
      expect(calls).toEqual([10_000, 10_000, 1]);
    });

    it("still locks other owners' items when one owner's lock fails, then reports the failure", async () => {
      mocks.album.getUnlockedItemsInLockedAlbums.mockResolvedValue([
        { assetId: 'a1', ownerId: 'u1' },
        { assetId: 'a2', ownerId: 'u2' },
      ]);
      mocks.asset.findLockGroupIds.mockResolvedValue([]);
      mocks.asset.lock.mockRejectedValueOnce(new Error('lock group changed')).mockResolvedValueOnce([]);

      await expect(sut.lockStrayAlbumItems()).rejects.toThrow('lock group changed');

      expect(mocks.asset.lock).toHaveBeenCalledTimes(2);
      expect(mocks.asset.lock).toHaveBeenLastCalledWith(['a2'], AssetLockReason.Marked, 'u2');
    });

    it('the hourly sweep pages past a batch that fails to lock and reports the failure after', async () => {
      const batch = Array.from({ length: 1000 }, (_, i) => ({
        assetId: `a${String(i).padStart(4, '0')}`,
        ownerId: 'u1',
      }));
      mocks.album.getUnlockedItemsInLockedAlbums
        .mockResolvedValueOnce(batch)
        .mockResolvedValueOnce([{ assetId: 'b0001', ownerId: 'u2' }]);
      mocks.asset.findLockGroupIds.mockResolvedValue([]);
      mocks.asset.lock.mockRejectedValueOnce(new Error('lock group changed')).mockResolvedValueOnce([]);

      await expect(sut.lockStrayAlbumItems()).rejects.toThrow('lock group changed');

      expect(mocks.album.getUnlockedItemsInLockedAlbums).toHaveBeenLastCalledWith({
        afterAssetId: 'a0999',
        limit: 1000,
      });
      expect(mocks.asset.lock).toHaveBeenLastCalledWith(['b0001'], AssetLockReason.Marked, 'u2');
    });

    it('the hourly sweep locks stray items in locked albums, per owner, until none are left', async () => {
      const batch = Array.from({ length: 1000 }, (_, i) => ({ assetId: `a${i}`, ownerId: i % 2 ? 'u1' : 'u2' }));
      mocks.album.getUnlockedItemsInLockedAlbums
        .mockResolvedValueOnce(batch)
        .mockResolvedValueOnce([{ assetId: 'last', ownerId: 'u1' }]);
      mocks.asset.findLockGroupIds.mockResolvedValue([]);
      mocks.asset.lock.mockResolvedValue([]);

      await sut.lockStrayAlbumItems();

      expect(mocks.album.getUnlockedItemsInLockedAlbums).toHaveBeenCalledTimes(2);
      expect(mocks.album.getUnlockedItemsInLockedAlbums).toHaveBeenCalledWith({ afterAssetId: undefined, limit: 1000 });
      expect(mocks.asset.lock).toHaveBeenCalledTimes(3);
      expect(mocks.asset.lock).toHaveBeenLastCalledWith(['last'], AssetLockReason.Marked, 'u1');
    });

    it('should allow the owner to add assets', async () => {
      const owner = UserFactory.create({ isAdmin: true });
      const album = AlbumFactory.from().owner(owner).build();
      const [asset1, asset2, asset3] = [AssetFactory.create(), AssetFactory.create(), AssetFactory.create()];
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset1.id, asset2.id, asset3.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.getAssetIds.mockResolvedValueOnce(new Set());

      await expect(
        sut.addAssets(AuthFactory.create(owner), album.id, { ids: [asset1.id, asset2.id, asset3.id] }),
      ).resolves.toEqual([
        { success: true, id: asset1.id },
        { success: true, id: asset2.id },
        { success: true, id: asset3.id },
      ]);

      expect(mocks.album.update).toHaveBeenCalledWith(
        album.id,
        {
          id: album.id,
          updatedAt: expect.any(Date),
          albumThumbnailAssetId: asset1.id,
        },
        owner.id,
      );
      expect(mocks.album.addAssetIds).toHaveBeenCalledWith(album.id, [asset1.id, asset2.id, asset3.id]);
      expect(mocks.event.emit).toHaveBeenCalledWith('AssetsChanged', { assetIds: [asset1.id, asset2.id, asset3.id] });
    });

    it('should not set the thumbnail if the album has one already', async () => {
      const [asset1, asset2] = [AssetFactory.create(), AssetFactory.create()];
      const album = AlbumFactory.from({ albumThumbnailAssetId: asset1.id }).build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset2.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.getAssetIds.mockResolvedValueOnce(new Set());

      await expect(sut.addAssets(AuthFactory.create(owner), album.id, { ids: [asset2.id] })).resolves.toEqual([
        { success: true, id: asset2.id },
      ]);

      expect(mocks.album.update).toHaveBeenCalledWith(
        album.id,
        {
          id: album.id,
          updatedAt: expect.any(Date),
          albumThumbnailAssetId: asset1.id,
        },
        owner.id,
      );
      expect(mocks.album.addAssetIds).toHaveBeenCalled();
    });

    it('should allow a shared user to add assets', async () => {
      const user = UserFactory.create();
      const album = AlbumFactory.from().albumUser({ userId: user.id, role: AlbumUserRole.Editor }).build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const [asset1, asset2, asset3] = [AssetFactory.create(), AssetFactory.create(), AssetFactory.create()];
      mocks.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set([album.id]));
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset1.id, asset2.id, asset3.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.getAssetIds.mockResolvedValueOnce(new Set());

      await expect(
        sut.addAssets(AuthFactory.create(user), album.id, { ids: [asset1.id, asset2.id, asset3.id] }),
      ).resolves.toEqual([
        { success: true, id: asset1.id },
        { success: true, id: asset2.id },
        { success: true, id: asset3.id },
      ]);

      expect(mocks.album.update).toHaveBeenCalledWith(
        album.id,
        {
          id: album.id,
          updatedAt: expect.any(Date),
          albumThumbnailAssetId: asset1.id,
        },
        user.id,
      );
      expect(mocks.album.addAssetIds).toHaveBeenCalledWith(album.id, [asset1.id, asset2.id, asset3.id]);
      expect(mocks.event.emit).toHaveBeenCalledWith('AlbumUpdate', {
        id: album.id,
        userIds: album.albumUsers.map(({ user }) => user.id),
        recipientIds: [owner.id],
        senderName: user.name,
      });
    });

    it('should not allow a shared user with viewer access to add assets', async () => {
      const user = UserFactory.create();
      const album = AlbumFactory.from().albumUser({ userId: user.id, role: AlbumUserRole.Viewer }).build();
      const [asset1, asset2, asset3] = [AssetFactory.create(), AssetFactory.create(), AssetFactory.create()];
      mocks.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set());
      mocks.album.getById.mockResolvedValue(getForAlbum(album));

      await expect(
        sut.addAssets(AuthFactory.create(user), album.id, { ids: [asset1.id, asset2.id, asset3.id] }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.album.update).not.toHaveBeenCalled();
    });

    it('should skip duplicate assets', async () => {
      const asset = AssetFactory.create();
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.getAssetIds.mockResolvedValueOnce(new Set([asset.id]));

      await expect(sut.addAssets(AuthFactory.create(owner), album.id, { ids: [asset.id] })).resolves.toEqual([
        { success: false, id: asset.id, error: BulkIdErrorReason.DUPLICATE },
      ]);

      expect(mocks.album.update).not.toHaveBeenCalled();
    });

    it('should skip assets not shared with user', async () => {
      const asset = AssetFactory.create();
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.getAssetIds.mockResolvedValueOnce(new Set());

      await expect(sut.addAssets(AuthFactory.create(owner), album.id, { ids: [asset.id] })).resolves.toEqual([
        { success: false, id: asset.id, error: BulkIdErrorReason.NO_PERMISSION },
      ]);

      expect(mocks.access.asset.checkOwnerAccess).toHaveBeenCalledWith(owner.id, new Set([asset.id]), false);
    });

    it('should not allow unauthorized access to the album', async () => {
      const user = UserFactory.create();
      const album = AlbumFactory.create();
      const asset = AssetFactory.create({ ownerId: user.id });
      mocks.album.getById.mockResolvedValue(getForAlbum(album));

      await expect(sut.addAssets(AuthFactory.create(user), album.id, { ids: [asset.id] })).rejects.toBeInstanceOf(
        BadRequestException,
      );

      expect(mocks.access.album.checkOwnerAccess).toHaveBeenCalled();
      expect(mocks.access.album.checkSharedAlbumAccess).toHaveBeenCalled();
    });

    it('should not allow unauthorized shared link access to the album', async () => {
      const album = AlbumFactory.create();
      const asset = AssetFactory.create();
      mocks.album.getById.mockResolvedValue(getForAlbum(album));

      await expect(
        sut.addAssets(AuthFactory.from().sharedLink({ allowUpload: true }).build(), album.id, { ids: [asset.id] }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.access.album.checkSharedLinkAccess).toHaveBeenCalled();
    });
  });

  describe('addAssetsToAlbums', () => {
    it('should allow the owner to add assets', async () => {
      const album1 = AlbumFactory.create();
      const { user: owner } = album1.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const album2 = AlbumFactory.create();
      const [asset1, asset2, asset3] = [AssetFactory.create(), AssetFactory.create(), AssetFactory.create()];
      mocks.access.album.checkOwnerAccess.mockResolvedValueOnce(new Set([album1.id, album2.id]));
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset1.id, asset2.id, asset3.id]));
      mocks.album.getById.mockResolvedValueOnce(getForAlbum(album1)).mockResolvedValueOnce(getForAlbum(album2));
      mocks.album.getAssetIds.mockResolvedValueOnce(new Set()).mockResolvedValueOnce(new Set());

      await expect(
        sut.addAssetsToAlbums(AuthFactory.create(owner), {
          albumIds: [album1.id, album2.id],
          assetIds: [asset1.id, asset2.id, asset3.id],
        }),
      ).resolves.toEqual({ success: true, error: undefined });

      expect(mocks.album.update).toHaveBeenCalledTimes(2);
      expect(mocks.album.update).toHaveBeenNthCalledWith(
        1,
        album1.id,
        {
          id: album1.id,
          updatedAt: expect.any(Date),
          albumThumbnailAssetId: asset1.id,
        },
        owner.id,
      );
      expect(mocks.album.update).toHaveBeenNthCalledWith(
        2,
        album2.id,
        {
          id: album2.id,
          updatedAt: expect.any(Date),
          albumThumbnailAssetId: asset1.id,
        },
        owner.id,
      );
      expect(mocks.album.addAssetIdsToAlbums).toHaveBeenCalledWith([
        { albumId: album1.id, assetId: asset1.id },
        { albumId: album1.id, assetId: asset2.id },
        { albumId: album1.id, assetId: asset3.id },
        { albumId: album2.id, assetId: asset1.id },
        { albumId: album2.id, assetId: asset2.id },
        { albumId: album2.id, assetId: asset3.id },
      ]);
      expect(mocks.album.recordUse).toHaveBeenCalledWith(owner.id, [album1.id, album2.id]);
    });

    it('should not set the thumbnail if the album has one already', async () => {
      const asset = AssetFactory.create();
      const album1 = AlbumFactory.from({ albumThumbnailAssetId: asset.id }).build();
      const { user: owner } = album1.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const album2 = AlbumFactory.from({ albumThumbnailAssetId: asset.id }).build();
      const [asset1, asset2, asset3] = [AssetFactory.create(), AssetFactory.create(), AssetFactory.create()];
      mocks.access.album.checkOwnerAccess.mockResolvedValueOnce(new Set([album1.id, album2.id]));
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset1.id, asset2.id, asset3.id]));
      mocks.album.getById.mockResolvedValueOnce(getForAlbum(album1)).mockResolvedValueOnce(getForAlbum(album2));
      mocks.album.getAssetIds.mockResolvedValueOnce(new Set()).mockResolvedValueOnce(new Set());

      await expect(
        sut.addAssetsToAlbums(AuthFactory.create(owner), {
          albumIds: [album1.id, album2.id],
          assetIds: [asset1.id, asset2.id, asset3.id],
        }),
      ).resolves.toEqual({ success: true, error: undefined });

      expect(mocks.album.update).toHaveBeenCalledTimes(2);
      expect(mocks.album.update).toHaveBeenNthCalledWith(
        1,
        album1.id,
        {
          id: album1.id,
          updatedAt: expect.any(Date),
          albumThumbnailAssetId: asset.id,
        },
        owner.id,
      );
      expect(mocks.album.update).toHaveBeenNthCalledWith(
        2,
        album2.id,
        {
          id: album2.id,
          updatedAt: expect.any(Date),
          albumThumbnailAssetId: asset.id,
        },
        owner.id,
      );
      expect(mocks.album.addAssetIdsToAlbums).toHaveBeenCalledWith([
        { albumId: album1.id, assetId: asset1.id },
        { albumId: album1.id, assetId: asset2.id },
        { albumId: album1.id, assetId: asset3.id },
        { albumId: album2.id, assetId: asset1.id },
        { albumId: album2.id, assetId: asset2.id },
        { albumId: album2.id, assetId: asset3.id },
      ]);
    });

    it('should allow a shared user to add assets', async () => {
      const user = UserFactory.create();
      const album1 = AlbumFactory.from().albumUser({ userId: user.id, role: AlbumUserRole.Editor }).build();
      const { user: owner1 } = album1.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const album2 = AlbumFactory.from().albumUser({ userId: user.id, role: AlbumUserRole.Editor }).build();
      const { user: owner2 } = album2.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const [asset1, asset2, asset3] = [AssetFactory.create(), AssetFactory.create(), AssetFactory.create()];
      mocks.access.album.checkSharedAlbumAccess.mockResolvedValueOnce(new Set([album1.id, album2.id]));
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset1.id, asset2.id, asset3.id]));
      mocks.album.getById.mockResolvedValueOnce(getForAlbum(album1)).mockResolvedValueOnce(getForAlbum(album2));
      mocks.album.getAssetIds.mockResolvedValueOnce(new Set()).mockResolvedValueOnce(new Set());

      await expect(
        sut.addAssetsToAlbums(AuthFactory.create(user), {
          albumIds: [album1.id, album2.id],
          assetIds: [asset1.id, asset2.id, asset3.id],
        }),
      ).resolves.toEqual({ success: true, error: undefined });

      expect(mocks.album.update).toHaveBeenCalledTimes(2);
      expect(mocks.album.update).toHaveBeenNthCalledWith(
        1,
        album1.id,
        {
          id: album1.id,
          updatedAt: expect.any(Date),
          albumThumbnailAssetId: asset1.id,
        },
        user.id,
      );
      expect(mocks.album.update).toHaveBeenNthCalledWith(
        2,
        album2.id,
        {
          id: album2.id,
          updatedAt: expect.any(Date),
          albumThumbnailAssetId: asset1.id,
        },
        user.id,
      );
      expect(mocks.album.addAssetIdsToAlbums).toHaveBeenCalledWith([
        { albumId: album1.id, assetId: asset1.id },
        { albumId: album1.id, assetId: asset2.id },
        { albumId: album1.id, assetId: asset3.id },
        { albumId: album2.id, assetId: asset1.id },
        { albumId: album2.id, assetId: asset2.id },
        { albumId: album2.id, assetId: asset3.id },
      ]);
      expect(mocks.event.emit).toHaveBeenCalledWith('AlbumUpdate', {
        id: album1.id,
        userIds: album1.albumUsers.map(({ user }) => user.id),
        recipientIds: [owner1.id],
        senderName: user.name,
      });
      expect(mocks.event.emit).toHaveBeenCalledWith('AlbumUpdate', {
        id: album2.id,
        userIds: album2.albumUsers.map(({ user }) => user.id),
        recipientIds: [owner2.id],
        senderName: user.name,
      });
    });

    it('should not allow a shared user with viewer access to add assets', async () => {
      const user = UserFactory.create();
      const album1 = AlbumFactory.from().albumUser({ userId: user.id, role: AlbumUserRole.Viewer }).build();
      const album2 = AlbumFactory.from().albumUser({ userId: user.id, role: AlbumUserRole.Viewer }).build();
      const [asset1, asset2, asset3] = [AssetFactory.create(), AssetFactory.create(), AssetFactory.create()];
      mocks.access.album.checkSharedAlbumAccess.mockResolvedValueOnce(new Set()).mockResolvedValueOnce(new Set());
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset1.id, asset2.id, asset3.id]));
      mocks.album.getById.mockResolvedValueOnce(getForAlbum(album1)).mockResolvedValueOnce(getForAlbum(album2));
      mocks.album.getAssetIds.mockResolvedValueOnce(new Set()).mockResolvedValueOnce(new Set());

      await expect(
        sut.addAssetsToAlbums(AuthFactory.create(user), {
          albumIds: [album1.id, album2.id],
          assetIds: [asset1.id, asset2.id, asset3.id],
        }),
      ).resolves.toEqual({
        success: false,
        error: BulkIdErrorReason.NO_PERMISSION,
      });

      expect(mocks.album.update).not.toHaveBeenCalled();
    });

    it('should skip some duplicate assets', async () => {
      const [asset1, asset2, asset3] = [AssetFactory.create(), AssetFactory.create(), AssetFactory.create()];
      const album1 = AlbumFactory.create();
      const { user: owner } = album1.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const album2 = AlbumFactory.create();

      mocks.access.album.checkOwnerAccess.mockResolvedValueOnce(new Set([album1.id, album2.id]));
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset1.id, asset2.id, asset3.id]));
      mocks.album.getAssetIds
        .mockResolvedValueOnce(new Set([asset1.id, asset2.id, asset3.id]))
        .mockResolvedValueOnce(new Set());
      mocks.album.getById.mockResolvedValueOnce(getForAlbum(album1)).mockResolvedValueOnce(getForAlbum(album2));

      await expect(
        sut.addAssetsToAlbums(AuthFactory.create(owner), {
          albumIds: [album1.id, album2.id],
          assetIds: [asset1.id, asset2.id, asset3.id],
        }),
      ).resolves.toEqual({ success: true, error: undefined });

      expect(mocks.album.update).toHaveBeenCalledTimes(1);
      expect(mocks.album.update).toHaveBeenNthCalledWith(
        1,
        album2.id,
        {
          id: album2.id,
          updatedAt: expect.any(Date),
          albumThumbnailAssetId: asset1.id,
        },
        owner.id,
      );
      expect(mocks.album.addAssetIdsToAlbums).toHaveBeenCalledWith([
        { albumId: album2.id, assetId: asset1.id },
        { albumId: album2.id, assetId: asset2.id },
        { albumId: album2.id, assetId: asset3.id },
      ]);
    });

    it('should skip all duplicate assets', async () => {
      const [asset1, asset2, asset3] = [AssetFactory.create(), AssetFactory.create(), AssetFactory.create()];
      const album1 = AlbumFactory.create();
      const { user: owner } = album1.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const album2 = AlbumFactory.create();
      mocks.access.album.checkOwnerAccess.mockResolvedValueOnce(new Set([album1.id, album2.id]));
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset1.id, asset2.id, asset3.id]));
      mocks.album.getById.mockResolvedValueOnce(getForAlbum(album1)).mockResolvedValueOnce(getForAlbum(album2));
      mocks.album.getAssetIds.mockResolvedValue(new Set([asset1.id, asset2.id, asset3.id]));

      await expect(
        sut.addAssetsToAlbums(AuthFactory.create(owner), {
          albumIds: [album1.id, album2.id],
          assetIds: [asset1.id, asset2.id, asset3.id],
        }),
      ).resolves.toEqual({
        success: false,
        error: BulkIdErrorReason.DUPLICATE,
      });

      expect(mocks.album.update).not.toHaveBeenCalled();
      expect(mocks.album.getAssetIds).toHaveBeenCalledWith(album1.id, [asset1.id, asset2.id, asset3.id]);
      expect(mocks.album.getAssetIds).toHaveBeenCalledWith(album2.id, [asset1.id, asset2.id, asset3.id]);
      expect(mocks.album.addAssetIdsToAlbums).toHaveBeenCalledWith([]);
    });

    it('should skip assets not shared with user', async () => {
      const user = UserFactory.create();
      const album1 = AlbumFactory.create();
      const { user: owner } = album1.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const album2 = AlbumFactory.create();
      const [asset1, asset2, asset3] = [
        AssetFactory.create({ ownerId: user.id }),
        AssetFactory.create({ ownerId: user.id }),
        AssetFactory.create({ ownerId: user.id }),
      ];
      mocks.access.album.checkSharedAlbumAccess
        .mockResolvedValueOnce(new Set([album1.id]))
        .mockResolvedValueOnce(new Set([album2.id]));
      mocks.album.getById.mockResolvedValueOnce(getForAlbum(album1)).mockResolvedValueOnce(getForAlbum(album2));
      mocks.album.getAssetIds.mockResolvedValueOnce(new Set()).mockResolvedValueOnce(new Set());

      await expect(
        sut.addAssetsToAlbums(AuthFactory.create(owner), {
          albumIds: [album1.id, album2.id],
          assetIds: [asset1.id, asset2.id, asset3.id],
        }),
      ).resolves.toEqual({
        success: false,
        error: BulkIdErrorReason.NO_PERMISSION,
      });

      expect(mocks.album.update).not.toHaveBeenCalled();
      expect(mocks.album.addAssetIdsToAlbums).not.toHaveBeenCalled();
      expect(mocks.access.asset.checkOwnerAccess).toHaveBeenCalledWith(
        owner.id,
        new Set([asset1.id, asset2.id, asset3.id]),
        false,
      );
    });

    it('should not allow unauthorized access to the albums', async () => {
      const user = UserFactory.create();
      const album1 = AlbumFactory.create();
      const album2 = AlbumFactory.create();
      const [asset1, asset2, asset3] = [AssetFactory.create(), AssetFactory.create(), AssetFactory.create()];
      mocks.album.getById.mockResolvedValueOnce(getForAlbum(album1)).mockResolvedValueOnce(getForAlbum(album2));

      await expect(
        sut.addAssetsToAlbums(AuthFactory.create(user), {
          albumIds: [album1.id, album2.id],
          assetIds: [asset1.id, asset2.id, asset3.id],
        }),
      ).resolves.toEqual({
        success: false,
        error: BulkIdErrorReason.NO_PERMISSION,
      });

      expect(mocks.album.update).not.toHaveBeenCalled();
      expect(mocks.album.addAssetIdsToAlbums).not.toHaveBeenCalled();
      expect(mocks.access.album.checkOwnerAccess).toHaveBeenCalled();
      expect(mocks.access.album.checkSharedAlbumAccess).toHaveBeenCalled();
    });

    it('should not allow unauthorized shared link access to the album', async () => {
      const album1 = AlbumFactory.create();
      const album2 = AlbumFactory.create();
      const [asset1, asset2, asset3] = [AssetFactory.create(), AssetFactory.create(), AssetFactory.create()];
      mocks.album.getById.mockResolvedValueOnce(getForAlbum(album1)).mockResolvedValueOnce(getForAlbum(album2));

      await expect(
        sut.addAssetsToAlbums(AuthFactory.from().sharedLink({ allowUpload: true }).build(), {
          albumIds: [album1.id, album2.id],
          assetIds: [asset1.id, asset2.id, asset3.id],
        }),
      ).resolves.toEqual({
        success: false,
        error: BulkIdErrorReason.NO_PERMISSION,
      });

      expect(mocks.access.album.checkSharedLinkAccess).toHaveBeenCalled();
    });
  });

  describe('removeAssets', () => {
    it('should allow the owner to remove assets', async () => {
      const asset = AssetFactory.create();
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.getAssetIds.mockResolvedValue(new Set([asset.id]));

      await expect(sut.removeAssets(AuthFactory.create(owner), album.id, { ids: [asset.id] })).resolves.toEqual([
        { success: true, id: asset.id },
      ]);

      expect(mocks.album.removeAssetIds).toHaveBeenCalledWith(album.id, [asset.id]);
    });

    it('should skip assets not in the album', async () => {
      const asset = AssetFactory.create();
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.getAssetIds.mockResolvedValue(new Set());

      await expect(sut.removeAssets(AuthFactory.create(owner), album.id, { ids: [asset.id] })).resolves.toEqual([
        { success: false, id: asset.id, error: BulkIdErrorReason.NOT_FOUND },
      ]);

      expect(mocks.album.update).not.toHaveBeenCalled();
    });

    it('should allow owner to remove all assets from the album', async () => {
      const asset = AssetFactory.create();
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.getAssetIds.mockResolvedValue(new Set([asset.id]));

      await expect(sut.removeAssets(AuthFactory.create(owner), album.id, { ids: [asset.id] })).resolves.toEqual([
        { success: true, id: asset.id },
      ]);
    });

    it('should reset the thumbnail if it is removed', async () => {
      const asset1 = AssetFactory.create();
      const asset2 = AssetFactory.create();
      const album = AlbumFactory.from({ albumThumbnailAssetId: asset1.id }).build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset1.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.getAssetIds.mockResolvedValue(new Set([asset1.id, asset2.id]));

      await expect(sut.removeAssets(AuthFactory.create(owner), album.id, { ids: [asset1.id] })).resolves.toEqual([
        { success: true, id: asset1.id },
      ]);

      expect(mocks.album.updateThumbnails).toHaveBeenCalledWith([album.id]);
    });
  });

  describe('hierarchy', () => {
    describe('create', () => {
      it('passes parentId through to the repository when it is set', async () => {
        // Albums nest only inside a collection, so the parent here is one.
        const collection = AlbumFactory.from({ kind: AlbumKind.Collection }).build();
        const parentId = collection.id;
        const album = AlbumFactory.from({ parentId }).albumUser().build();
        const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
        const auth = AuthFactory.create(owner);

        mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([parentId]));
        mocks.album.getById.mockResolvedValue(getForAlbum(collection));
        mocks.album.create.mockResolvedValue(getForAlbum(album));
        mocks.user.getMetadata.mockResolvedValue([]);

        await sut.create(auth, { albumName: album.albumName, parentId });

        expect(mocks.access.album.checkOwnerAccess).toHaveBeenCalledWith(owner.id, new Set([parentId]));
        expect(mocks.album.create).toHaveBeenCalledWith(
          expect.objectContaining({ parentId }),
          expect.anything(),
          expect.anything(),
          owner.id,
        );
      });

      it('rejects creating under a parent the caller cannot update', async () => {
        const parentId = newUuid();
        const auth = AuthFactory.create();
        mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set()); // no access granted
        mocks.user.getMetadata.mockResolvedValue([]);

        await expect(sut.create(auth, { albumName: 'child', parentId })).rejects.toBeInstanceOf(BadRequestException);
        expect(mocks.album.create).not.toHaveBeenCalled();
      });
    });

    describe('update', () => {
      it('reparents an album when parentId changes to a new uuid', async () => {
        const album = AlbumFactory.from().albumUser().build();
        const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
        // Albums nest only inside a collection, so the new parent is one.
        const collection = AlbumFactory.from({ kind: AlbumKind.Collection }).build();
        const newParentId = collection.id;
        const auth = AuthFactory.create(owner);

        mocks.access.album.checkOwnerAccess.mockImplementation((_userId, ids) => Promise.resolve(new Set(ids)));
        mocks.album.getById.mockImplementation((id: string) =>
          Promise.resolve(getForAlbum(id === collection.id ? collection : album)),
        );
        mocks.album.update.mockResolvedValue(getForAlbum(album));

        await sut.update(auth, album.id, { parentId: newParentId });

        expect(mocks.album.reparent).toHaveBeenCalledWith(album.id, newParentId);
      });

      it('reparents to the root when parentId is set to null', async () => {
        const album = AlbumFactory.from({ parentId: newUuid() }).albumUser().build();
        const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
        const auth = AuthFactory.create(owner);

        mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
        mocks.album.getById.mockResolvedValue(getForAlbum(album));
        mocks.album.update.mockResolvedValue(getForAlbum(album));

        await sut.update(auth, album.id, { parentId: null });

        expect(mocks.album.reparent).toHaveBeenCalledWith(album.id, null);
      });

      it('rejects an album becoming its own parent', async () => {
        const album = AlbumFactory.from().albumUser().build();
        const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
        const auth = AuthFactory.create(owner);

        mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
        mocks.album.getById.mockResolvedValue(getForAlbum(album));

        await expect(sut.update(auth, album.id, { parentId: album.id })).rejects.toBeInstanceOf(BadRequestException);
        expect(mocks.album.reparent).not.toHaveBeenCalled();
      });

      it('propagates the cycle rejection raised atomically inside reparent', async () => {
        // The descendant/cycle check now runs inside albumRepository.reparent's
        // transaction (atomic with the parent update) to close the TOCTOU window.
        // The service delegates to reparent and surfaces its BadRequestException.
        const album = AlbumFactory.from().albumUser().build();
        const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
        // Albums nest only inside a collection; the cycle is what the repository refuses.
        const descendant = AlbumFactory.from({ kind: AlbumKind.Collection }).build();
        const descendantId = descendant.id;
        const auth = AuthFactory.create(owner);

        mocks.access.album.checkOwnerAccess.mockImplementation((_userId, ids) => Promise.resolve(new Set(ids)));
        mocks.album.getById.mockImplementation((id: string) =>
          Promise.resolve(getForAlbum(id === descendant.id ? descendant : album)),
        );
        mocks.album.reparent.mockRejectedValue(
          new BadRequestException('Cannot move an album under one of its own descendants'),
        );

        await expect(sut.update(auth, album.id, { parentId: descendantId })).rejects.toBeInstanceOf(
          BadRequestException,
        );
        expect(mocks.album.reparent).toHaveBeenCalledWith(album.id, descendantId);
      });

      it('rejects moving under a parent the caller does not own', async () => {
        const album = AlbumFactory.from().albumUser().build();
        const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
        const auth = AuthFactory.create(owner);
        const someoneElsesAlbumId = newUuid();

        // First requireAccess (for albumId) passes, second (for newParentId) fails.
        mocks.access.album.checkOwnerAccess.mockResolvedValueOnce(new Set([album.id]));
        mocks.access.album.checkOwnerAccess.mockResolvedValueOnce(new Set());
        mocks.album.getById.mockResolvedValue(getForAlbum(album));

        await expect(sut.update(auth, album.id, { parentId: someoneElsesAlbumId })).rejects.toBeInstanceOf(
          BadRequestException,
        );
        expect(mocks.album.reparent).not.toHaveBeenCalled();
      });
    });

    describe('getDescendantCount', () => {
      it('returns the count from the repository', async () => {
        const album = AlbumFactory.from().albumUser().build();
        const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
        const auth = AuthFactory.create(owner);
        mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
        mocks.album.getDescendantCount.mockResolvedValue(5);

        await expect(sut.getDescendantCount(auth, album.id)).resolves.toEqual({ count: 5 });
        expect(mocks.album.getDescendantCount).toHaveBeenCalledWith(album.id);
      });
    });
  });

  describe('shared space membership (FL-55)', () => {
    beforeEach(() => {
      // The album-user repository mock is strict. These are the membership writes the paths
      // below make; each test asserts which of them ran.
      mocks.albumUser.createInvite.mockImplementation(({ albumId, userId, role, invitedById }) =>
        Promise.resolve({
          albumId,
          userId,
          role: role ?? AlbumUserRole.Viewer,
          invitedById: invitedById ?? null,
          createdAt: new Date(),
        }),
      );
      mocks.albumUser.create.mockImplementation(({ albumId, userId, role }) =>
        Promise.resolve({ albumId, userId, role: role ?? AlbumUserRole.Editor }),
      );
      mocks.albumUser.update.mockResolvedValue([]);
      mocks.albumUser.delete.mockResolvedValue([]);
      mocks.albumUser.createSpaceEvent.mockResolvedValue();
    });

    it('invites rather than adds, so nobody is put into a space without agreeing', async () => {
      const space = AlbumFactory.from({ kind: AlbumKind.Space }).build();
      const { user: owner } = space.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const user = UserFactory.create();
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([space.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(space));
      mocks.user.get.mockResolvedValue(user);
      mocks.albumUser.shareDirectly.mockResolvedValue({ result: 'added', subAlbums: [] });

      await sut.addUsers(AuthFactory.create(owner), space.id, {
        albumUsers: [{ userId: user.id, role: AlbumUserRole.Viewer }],
      });

      expect(mocks.albumUser.shareDirectly).toHaveBeenCalledWith({
        albumId: space.id,
        userId: user.id,
        role: AlbumUserRole.Viewer,
        invitedById: owner.id,
        space: true,
      });
      expect(mocks.event.emit).toHaveBeenCalledWith('AlbumInvite', {
        id: space.id,
        userId: user.id,
        senderName: owner.name,
      });
    });

    it('refuses an editor of a space inviting anyone', async () => {
      const editorId = newUuid();
      const space = AlbumFactory.from({ kind: AlbumKind.Space })
        .albumUser({ userId: editorId, role: AlbumUserRole.Editor })
        .build();
      const { user: editor } = space.albumUsers.find(({ user }) => user.id === editorId)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set());
      mocks.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set([space.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(space));

      await expect(
        sut.addUsers(AuthFactory.create(editor), space.id, { albumUsers: [{ userId: newUuid() }] }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.albumUser.createInvite).not.toHaveBeenCalled();
      expect(mocks.albumUser.shareDirectly).not.toHaveBeenCalled();
    });

    it('refuses an editor of a plain album inviting anyone (FL-1767)', async () => {
      const editorId = newUuid();
      const album = AlbumFactory.from().albumUser({ userId: editorId, role: AlbumUserRole.Editor }).build();
      const { user: editor } = album.albumUsers.find(({ user }) => user.id === editorId)!;
      const user = UserFactory.create();
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set());
      mocks.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.user.get.mockResolvedValue(user);

      await expect(
        sut.addUsers(AuthFactory.create(editor), album.id, { albumUsers: [{ userId: user.id }] }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.albumUser.shareDirectly).not.toHaveBeenCalled();
      expect(mocks.albumUser.createInvite).not.toHaveBeenCalled();
    });

    it('refuses to offer the owner role in a space', async () => {
      const space = AlbumFactory.from({ kind: AlbumKind.Space }).build();
      const { user: owner } = space.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([space.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(space));

      await expect(
        sut.addUsers(AuthFactory.create(owner), space.id, {
          albumUsers: [{ userId: newUuid(), role: AlbumUserRole.Owner }],
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('lets the space owner change a member role', async () => {
      const viewerId = newUuid();
      const space = AlbumFactory.from({ kind: AlbumKind.Space })
        .albumUser({ userId: viewerId, role: AlbumUserRole.Viewer })
        .build();
      const { user: owner } = space.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([space.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(space));
      mocks.albumUser.getInvite.mockResolvedValue(void 0);

      await sut.updateUser(AuthFactory.create(owner), space.id, viewerId, { role: AlbumUserRole.Editor });

      expect(mocks.albumUser.update).toHaveBeenCalledWith(
        { albumId: space.id, userId: viewerId },
        { role: AlbumUserRole.Editor },
      );
    });

    it('changes the offer, not a role, when the person has not joined yet', async () => {
      const invitedId = newUuid();
      const space = AlbumFactory.from({ kind: AlbumKind.Space }).build();
      const { user: owner } = space.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([space.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(space));
      mocks.albumUser.getInvite.mockResolvedValue({
        albumId: space.id,
        userId: invitedId,
        role: AlbumUserRole.Viewer,
        invitedById: owner.id,
        createdAt: new Date(),
      });

      await sut.updateUser(AuthFactory.create(owner), space.id, invitedId, { role: AlbumUserRole.Editor });

      expect(mocks.albumUser.update).not.toHaveBeenCalled();
      expect(mocks.albumUser.createInvite).toHaveBeenCalledWith({
        albumId: space.id,
        userId: invitedId,
        role: AlbumUserRole.Editor,
        invitedById: owner.id,
      });
    });

    it('refuses an editor of a space removing another member, but lets them leave', async () => {
      const editorId = newUuid();
      const viewerId = newUuid();
      const space = AlbumFactory.from({ kind: AlbumKind.Space })
        .albumUser({ userId: editorId, role: AlbumUserRole.Editor })
        .albumUser({ userId: viewerId, role: AlbumUserRole.Viewer })
        .build();
      const { user: editor } = space.albumUsers.find(({ user }) => user.id === editorId)!;
      const auth = AuthFactory.create(editor);
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set());
      mocks.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set([space.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(space));

      await expect(sut.removeUser(auth, space.id, viewerId)).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.albumUser.delete).not.toHaveBeenCalled();

      await sut.removeUser(auth, space.id, 'me');
      expect(mocks.albumUser.delete).toHaveBeenCalledWith({ albumId: space.id, userId: editorId });
    });
  });

  describe('Locked media in albums (FL-32)', () => {
    const elevated = (user: { id: string }) => AuthFactory.from(user).session({ hasElevatedPermission: true }).build();

    it('reads an album with the elevated owner as the Locked owner', async () => {
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.getMetadataForIds.mockResolvedValue([]);

      await sut.get(elevated(owner), album.id);

      expect(mocks.album.getById).toHaveBeenCalledWith(
        album.id,
        { withAssets: false, lockedOwnerId: owner.id, revealLockedOwnerId: owner.id, othersRulesViewerId: owner.id },
        owner.id,
      );
      expect(mocks.album.getMetadataForIds).toHaveBeenCalledWith([album.id], {
        lockedOwnerId: owner.id,
        revealLockedOwnerId: owner.id,
        othersRulesViewerId: owner.id,
      });
    });

    it('reads an album without a Locked owner for an ordinary session', async () => {
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.getMetadataForIds.mockResolvedValue([]);

      await sut.get(AuthFactory.create(owner), album.id);

      expect(mocks.album.getById.mock.calls[0][1].lockedOwnerId).toBeUndefined();
      expect(mocks.album.getMetadataForIds).toHaveBeenCalledWith([album.id], { othersRulesViewerId: owner.id });
    });

    it('never offers Locked media as a cover choice, even to the elevated owner', async () => {
      const album = AlbumFactory.from()
        .asset({}, (builder) => builder.exif())
        .build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.update.mockResolvedValue(getForAlbum(album));

      await sut.update(elevated(owner), album.id, { albumName: 'renamed' });

      expect(mocks.album.getById.mock.calls[0][1]).toMatchObject({ withAssets: true });
      expect(mocks.album.getById.mock.calls[0][1].lockedOwnerId).toBeUndefined();
    });

    it('lets an elevated owner add Locked items and picks a cover that is not Locked', async () => {
      const [locked, plain] = [AssetFactory.create(), AssetFactory.create()];
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([locked.id, plain.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.getAssetIds.mockResolvedValueOnce(new Set());
      mocks.album.getFirstCoverCandidate.mockResolvedValue(plain.id);

      await expect(sut.addAssets(elevated(owner), album.id, { ids: [locked.id, plain.id] })).resolves.toEqual([
        { success: true, id: locked.id },
        { success: true, id: plain.id },
      ]);

      expect(mocks.access.asset.checkOwnerAccess).toHaveBeenCalledWith(owner.id, new Set([locked.id, plain.id]), true);
      expect(mocks.album.getFirstCoverCandidate).toHaveBeenCalledWith([locked.id, plain.id], {
        ownerId: owner.id,
        shared: false,
      });
      expect(mocks.album.update).toHaveBeenCalledWith(
        album.id,
        { id: album.id, updatedAt: expect.any(Date), albumThumbnailAssetId: plain.id },
        owner.id,
      );
      expect(mocks.album.addAssetIds).toHaveBeenCalledWith(album.id, [locked.id, plain.id]);
    });

    it('leaves the cover unset when an elevated owner adds only Locked items to an uncovered album', async () => {
      const locked = AssetFactory.create();
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([locked.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.getAssetIds.mockResolvedValueOnce(new Set());
      mocks.album.getFirstCoverCandidate.mockResolvedValue(undefined);

      await sut.addAssets(elevated(owner), album.id, { ids: [locked.id] });

      expect(mocks.album.update).toHaveBeenCalledWith(
        album.id,
        { id: album.id, updatedAt: expect.any(Date), albumThumbnailAssetId: undefined },
        owner.id,
      );
    });

    it('picks a weighted cover from the repository for an ordinary session too', async () => {
      const asset = AssetFactory.create();
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.getAssetIds.mockResolvedValueOnce(new Set());

      await sut.addAssets(AuthFactory.create(owner), album.id, { ids: [asset.id] });

      expect(mocks.access.asset.checkOwnerAccess).toHaveBeenCalledWith(owner.id, new Set([asset.id]), false);
      expect(mocks.album.getFirstCoverCandidate).toHaveBeenCalledWith([asset.id], {
        ownerId: owner.id,
        shared: false,
      });
      expect(mocks.album.update).toHaveBeenCalledWith(
        album.id,
        { id: album.id, updatedAt: expect.any(Date), albumThumbnailAssetId: asset.id },
        owner.id,
      );
    });

    it('creates an album from Locked items with a null cover when nothing else was added', async () => {
      const locked = AssetFactory.create();
      const album = AlbumFactory.from({ albumName: 'private' }).build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.album.create.mockResolvedValue(getForAlbum(album));
      mocks.user.getMetadata.mockResolvedValue([]);
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([locked.id]));
      mocks.album.getFirstCoverCandidate.mockResolvedValue(undefined);

      await sut.create(elevated(owner), { albumName: 'private', assetIds: [locked.id] });

      expect(mocks.access.asset.checkOwnerAccess).toHaveBeenCalledWith(owner.id, new Set([locked.id]), true);
      expect(mocks.album.create).toHaveBeenCalledWith(
        expect.objectContaining({ albumName: 'private', albumThumbnailAssetId: null }),
        [locked.id],
        [{ userId: owner.id, role: AlbumUserRole.Owner }],
        owner.id,
      );
    });

    it('adds Locked items to several albums and covers each with a candidate that is not Locked', async () => {
      const [locked, plain] = [AssetFactory.create(), AssetFactory.create()];
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValueOnce(new Set([album.id]));
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([locked.id, plain.id]));
      mocks.album.getById.mockResolvedValueOnce(getForAlbum(album));
      mocks.album.getAssetIds.mockResolvedValueOnce(new Set());
      mocks.album.getFirstCoverCandidate.mockResolvedValue(plain.id);

      await expect(
        sut.addAssetsToAlbums(elevated(owner), { albumIds: [album.id], assetIds: [locked.id, plain.id] }),
      ).resolves.toEqual({ success: true, error: undefined });

      expect(mocks.album.getFirstCoverCandidate).toHaveBeenCalledWith([locked.id, plain.id], {
        ownerId: owner.id,
        shared: false,
      });
      expect(mocks.album.update).toHaveBeenCalledWith(
        album.id,
        { id: album.id, updatedAt: expect.any(Date), albumThumbnailAssetId: plain.id },
        owner.id,
      );
    });

    it('allows an elevated owner to assign a Locked cover when the album is >80% Locked', async () => {
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const locked = AssetFactory.from({ ownerId: owner.id, visibility: AssetVisibility.Locked }).build();
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue({ ...getForAlbum(album), assets: [] });
      mocks.asset.getById.mockResolvedValue(locked as never);
      mocks.album.getAssetIds.mockResolvedValue(new Set([locked.id]));
      mocks.album.allowsLockedCover.mockResolvedValue(true);
      mocks.album.update.mockResolvedValue({ ...getForAlbum(album), albumThumbnailAssetId: locked.id });
      mocks.asset.getLockedAssetOwners.mockResolvedValue(new Map([[locked.id, owner.id]]));

      const updated = await sut.update(elevated(owner), album.id, { albumThumbnailAssetId: locked.id });

      expect(updated.albumThumbnailAssetId).toBe(locked.id);
      expect(mocks.album.update).toHaveBeenCalledWith(
        album.id,
        expect.objectContaining({ albumThumbnailAssetId: locked.id }),
        owner.id,
      );
    });

    it('shows a Locked cover only when unlocked and substitutes another cover for shared viewers', async () => {
      const lockedCoverId = newUuid();
      const safeCoverId = newUuid();
      const album = AlbumFactory.from({ albumThumbnailAssetId: lockedCoverId }).albumUser().build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const { user: member } = album.albumUsers.find(({ role }) => role !== AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.getMetadataForIds.mockResolvedValue([
        { albumId: album.id, assetCount: 6, startDate: null, endDate: null, lastModifiedAssetTimestamp: null },
      ]);
      mocks.asset.getLockedAssetOwners.mockResolvedValue(new Map([[lockedCoverId, owner.id]]));
      mocks.album.getSharedViewerCovers.mockResolvedValue(new Map([[album.id, safeCoverId]]));

      // Unlocked owner sees the locked cover
      const unlockedView = await sut.get(elevated(owner), album.id);
      expect(unlockedView.albumThumbnailAssetId).toBe(lockedCoverId);

      // Locked owner sees no cover thumbnail until unlocked
      const lockedView = await sut.get(AuthFactory.create(owner), album.id);
      expect(lockedView.albumThumbnailAssetId).toBeNull();

      // Shared member (even with their own PIN unlocked) gets the safe substitute cover in their view only
      const sharedView = await sut.get(elevated(member), album.id);
      expect(sharedView.albumThumbnailAssetId).toBe(safeCoverId);
      expect(mocks.album.getSharedViewerCovers).toHaveBeenCalledWith(
        [{ albumId: album.id, coverId: lockedCoverId }],
        { viewerUserId: member.id },
        expect.objectContaining({ othersRulesViewerId: member.id }),
      );
    });

    it('asks for the covers a shared-link visitor can open by what the link shares, not by who made it (FL-2195)', async () => {
      const coverId = newUuid();
      const album = AlbumFactory.from({ albumThumbnailAssetId: coverId }).build();
      const { user: owner } = album.albumUsers[0];
      mocks.access.album.checkSharedLinkAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.getMetadataForIds.mockResolvedValue([]);
      mocks.album.getSharedViewerCovers.mockResolvedValue(new Map([[album.id, null]]));

      const visitor = AuthFactory.from(owner).sharedLink({ userId: owner.id, albumId: album.id }).build();
      await expect(sut.get(visitor, album.id)).resolves.toMatchObject({ albumThumbnailAssetId: null });
      expect(mocks.album.getSharedViewerCovers).toHaveBeenCalledWith(
        [{ albumId: album.id, coverId }],
        { sharedLinkOwnerId: owner.id, includeSubAlbums: false },
        expect.anything(),
      );
    });
  });

  describe('folders in this album (FL-1838)', () => {
    const albumId = newUuid();
    const libraryId = newUuid();
    const link = (overrides: Record<string, unknown> = {}) => ({
      id: newUuid(),
      albumId,
      libraryId,
      folderPath: '/photos/2026-11-19 - Event',
      displayChoices: null,
      libraryName: 'Family photos',
      libraryOwnerId: authStub.admin.user.id,
      libraryDisplay: null,
      ...overrides,
    });
    const items = [
      {
        id: 'raw-1',
        folder: 'RAW',
        originalFileName: 'IMG_1.CR3',
        takenAt: new Date('2026-11-19T10:00:00Z'),
        isVideo: false,
        ownerId: 'owner',
        isLocked: false,
        visible: true,
      },
      {
        id: 'orig-1',
        folder: 'Original',
        originalFileName: 'IMG_1.JPG',
        takenAt: new Date('2026-11-19T10:00:00Z'),
        isVideo: false,
        ownerId: 'owner',
        isLocked: false,
        visible: true,
      },
      {
        id: 'orig-2',
        folder: 'Original',
        originalFileName: 'IMG_2.JPG',
        takenAt: new Date('2026-11-19T11:00:00Z'),
        isVideo: false,
        ownerId: 'owner',
        isLocked: false,
        visible: true,
      },
      {
        id: 'video-1',
        folder: 'Video',
        originalFileName: 'clip.MOV',
        takenAt: new Date('2026-11-19T12:00:00Z'),
        isVideo: true,
        ownerId: 'owner',
        isLocked: false,
        visible: true,
      },
    ];

    beforeEach(() => {
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([albumId]));
      mocks.album.getFolderAlbumItems.mockResolvedValue(items);
      mocks.album.getFolderVersionRows.mockResolvedValue([]);
      mocks.album.getFolderAlbumChildren.mockResolvedValue([]);
      mocks.library.get.mockResolvedValue({ id: libraryId, folderAlbumOptions: { shape: 'events' } } as never);
    });

    it('lists no folders to choose from when every folder is its own album', async () => {
      mocks.album.getFolderAlbumLink.mockResolvedValue(link());
      mocks.library.get.mockResolvedValue({ id: libraryId, folderAlbumOptions: null } as never);
      await expect(sut.getFolders(authStub.admin, albumId)).resolves.toMatchObject({ folders: [], canEdit: false });
    });

    it("shows FL-1837's albums inside as albums inside, and lets one come back into the album", async () => {
      const saved = link();
      const editsAlbumId = newUuid();
      mocks.access.album.checkOwnerAccess.mockImplementation((_userId, ids) =>
        Promise.resolve(new Set([...ids].filter((id) => id === albumId || id === editsAlbumId))),
      );
      mocks.album.getFolderAlbumLink.mockResolvedValue(saved);
      mocks.album.getFolderAlbumChildren.mockResolvedValue([
        { albumId: editsAlbumId, folderPath: `${saved.folderPath}/Edits`, coverAssetId: null, count: 4 },
      ]);
      const result = await sut.getFolders(authStub.admin, albumId);
      expect(result.folders).toContainEqual({ name: 'Edits', photos: 4, videos: 0, display: 'album' });
      expect(result.albums).toEqual([{ albumId: editsAlbumId, name: 'Edits', count: 4, coverAssetId: null }]);

      await sut.updateFolders(authStub.admin, albumId, { folders: { Edits: 'with' }, versions: 'one', prefer: [] });
      expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.LibraryFolderAlbumSync, data: { id: libraryId } });
    });

    it('leaves out an album inside that the viewer may not open', async () => {
      const saved = link();
      mocks.album.getFolderAlbumLink.mockResolvedValue(saved);
      mocks.album.getFolderAlbumChildren.mockResolvedValue([
        { albumId: newUuid(), folderPath: `${saved.folderPath}/Edits`, coverAssetId: null, count: 4 },
      ]);
      const result = await sut.getFolders(authStub.admin, albumId);
      expect(result.albums).toEqual([]);
      expect(result.folders.map(({ name }) => name)).not.toContain('Edits');
    });

    it('tells a connected app none of the albums inside, as one of them may be Locked', async () => {
      const saved = link();
      mocks.access.album.checkOwnerAccess.mockImplementation((_userId, ids) => Promise.resolve(new Set(ids)));
      mocks.album.getFolderAlbumLink.mockResolvedValue(saved);
      mocks.album.getFolderAlbumChildren.mockResolvedValue([
        { albumId: newUuid(), folderPath: `${saved.folderPath}/Edits`, coverAssetId: null, count: 4 },
      ]);
      const app = { ...authStub.admin, oauthApp: { id: 'app' } } as never;
      await expect(sut.getFolders(app, albumId)).resolves.toMatchObject({ albums: [] });
    });

    it('hides Locked child folder covers from non-elevated owners and substitutes for shared members', async () => {
      const saved = link();
      const childAlbumId = newUuid();
      const lockedCoverId = newUuid();
      const safeCoverId = newUuid();
      mocks.access.album.checkOwnerAccess.mockImplementation((_userId, ids) => Promise.resolve(new Set(ids)));
      mocks.access.album.checkSharedAlbumAccess.mockImplementation((_userId, ids) => Promise.resolve(new Set(ids)));
      mocks.album.getFolderAlbumLink.mockResolvedValue(saved);
      mocks.album.getFolderAlbumChildren.mockResolvedValue([
        { albumId: childAlbumId, folderPath: `${saved.folderPath}/Private`, coverAssetId: lockedCoverId, count: 6 },
      ]);
      mocks.asset.getLockedAssetOwners.mockResolvedValue(new Map([[lockedCoverId, authStub.admin.user.id]]));
      mocks.album.getSharedViewerCovers.mockResolvedValue(new Map([[childAlbumId, safeCoverId]]));

      // Non-elevated owner receives null
      const lockedOwnerResult = await sut.getFolders(authStub.admin, albumId);
      expect(lockedOwnerResult.albums[0].coverAssetId).toBeNull();

      // Elevated owner sees their own locked cover
      const unlockedOwnerResult = await sut.getFolders(
        { ...authStub.admin, session: { ...authStub.admin.session!, hasElevatedPermission: true } },
        albumId,
      );
      expect(unlockedOwnerResult.albums[0].coverAssetId).toBe(lockedCoverId);

      // Shared viewer gets the safe substitute
      const sharedMemberResult = await sut.getFolders(authStub.user1, albumId);
      expect(sharedMemberResult.albums[0].coverAssetId).toBe(safeCoverId);
      expect(mocks.album.getSharedViewerCovers).toHaveBeenCalledWith(
        [{ albumId: childAlbumId, coverId: lockedCoverId }],
        { viewerUserId: authStub.user1.user.id },
        expect.any(Object),
      );
    });

    it('asks for no sync when no folder gets or loses an album inside', async () => {
      mocks.album.getFolderAlbumLink.mockResolvedValue(link());
      await sut.updateFolders(authStub.admin, albumId, { folders: { RAW: 'section' }, versions: 'one', prefer: [] });
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });

    it('lists the folders with the photographer defaults and works the versions out', async () => {
      mocks.album.getFolderAlbumLink.mockResolvedValue(link());
      const result = await sut.getFolders(authStub.admin, albumId);
      expect(result.folders).toEqual([
        { name: 'Original', photos: 2, videos: 0, display: 'with' },
        { name: 'RAW', photos: 1, videos: 0, display: 'hidden' },
        { name: 'Video', photos: 0, videos: 1, display: 'section' },
      ]);
      expect(result).toMatchObject({
        canEdit: true,
        usesLibraryChoice: true,
        libraryName: 'Family photos',
        matchedByName: 1,
        matchedByTime: 0,
        shownPhotos: 2,
        shownVideos: 1,
        versionsChanged: true,
        sections: [{ name: 'Video', count: 1, items: [{ id: 'video-1', isVideo: true }] }],
        albums: [],
      });
      expect(mocks.album.replaceFolderVersions).toHaveBeenCalledWith(albumId, [
        { assetId: 'raw-1', frontAssetId: 'orig-1', matchedBy: 'name' },
        { assetId: 'orig-1', frontAssetId: 'orig-1', matchedBy: 'name' },
      ]);
    });

    it('does not write versions that have not changed', async () => {
      mocks.album.getFolderAlbumLink.mockResolvedValue(link());
      mocks.album.getFolderVersionRows.mockResolvedValue([
        { assetId: 'orig-1', frontAssetId: 'orig-1', matchedBy: 'name' },
        { assetId: 'raw-1', frontAssetId: 'orig-1', matchedBy: 'name' },
      ]);
      await expect(sut.getFolders(authStub.admin, albumId)).resolves.toMatchObject({ versionsChanged: false });
      expect(mocks.album.replaceFolderVersions).not.toHaveBeenCalled();
    });

    it('tells someone else the choices but not the folder', async () => {
      mocks.album.getFolderAlbumLink.mockResolvedValue(link({ libraryOwnerId: newUuid() }));
      const result = await sut.getFolders(authStub.admin, albumId);
      expect(result.canEdit).toBe(false);
      expect(result.folderPath).toBeUndefined();
      expect(result.libraryName).toBeUndefined();
    });

    it('FL-1841: lists only what this viewer may see (the query decides: Locked, hidden content, others rules)', async () => {
      mocks.album.getFolderAlbumLink.mockResolvedValue(link());
      mocks.album.getFolderAlbumItems.mockResolvedValue([
        ...items,
        {
          id: 'locked-1',
          ownerId: authStub.admin.user.id,
          folder: 'Original',
          originalFileName: 'IMG_9.JPG',
          takenAt: new Date('2026-11-19T13:00:00Z'),
          isVideo: false,
          isLocked: true,
          visible: false,
        },
      ]);
      const result = await sut.getFolders(authStub.admin, albumId);
      expect(result.folders.find(({ name }) => name === 'Original')?.photos).toBe(2);
    });

    it('FL-1841: puts in front the first version this viewer may see', async () => {
      mocks.album.getFolderAlbumLink.mockResolvedValue(link());
      mocks.album.getFolderVersions.mockResolvedValue([
        { id: 'orig-1', originalFileName: 'IMG_1.JPG', folder: 'Original', matchedBy: 'name', isCandidate: true },
        { id: 'raw-1', originalFileName: 'IMG_1.CR3', folder: 'RAW', matchedBy: 'name', isCandidate: false },
      ]);
      await expect(sut.getVersions(authStub.admin, albumId, { assetId: 'raw-1' })).resolves.toEqual({
        versions: [
          { id: 'orig-1', originalFileName: 'IMG_1.JPG', folder: 'Original', matchedBy: 'name', isFront: true },
          { id: 'raw-1', originalFileName: 'IMG_1.CR3', folder: 'RAW', matchedBy: 'name', isFront: false },
        ],
      });
      expect(mocks.album.getFolderVersions).toHaveBeenCalledWith(
        albumId,
        'raw-1',
        expect.objectContaining({ exclude: expect.arrayContaining(['raw']), prefer: ['edits', 'original', 'raw'] }),
        expect.any(Object),
      );
    });

    it('refuses an album not made from a folder', async () => {
      mocks.album.getFolderAlbumLink.mockResolvedValue(undefined);
      await expect(sut.getFolders(authStub.admin, albumId)).rejects.toBeInstanceOf(BadRequestException);
    });

    it("saves the album's own choice", async () => {
      const saved = link();
      mocks.album.getFolderAlbumLink.mockResolvedValue(saved);
      await sut.updateFolders(authStub.admin, albumId, {
        folders: { RAW: 'with' },
        versions: 'each',
        prefer: ['Original'],
      });
      expect(mocks.album.setFolderAlbumChoices).toHaveBeenCalledWith(saved.id, {
        folders: { RAW: 'with' },
        versions: 'each',
        prefer: ['Original'],
      });
      expect(mocks.album.setLibraryFolderChoices).not.toHaveBeenCalled();
    });

    it("makes them the library's choice for every album without one of its own", async () => {
      const saved = link();
      const otherAlbumId = newUuid();
      mocks.album.getFolderAlbumLink.mockResolvedValue(saved);
      mocks.album.getFolderAlbumsFollowingLibrary.mockResolvedValue([
        { albumId, folderPath: saved.folderPath },
        { albumId: otherAlbumId, folderPath: '/photos/2026-11-20 - Other' },
      ]);
      const choices = { folders: { Edits: 'section' as const }, versions: 'one' as const, prefer: ['Edits'] };
      await sut.updateFolders(authStub.admin, albumId, { ...choices, applyToLibrary: true });
      expect(mocks.album.setLibraryFolderChoices).toHaveBeenCalledWith(libraryId, choices);
      expect(mocks.album.setFolderAlbumChoices).toHaveBeenCalledWith(saved.id, null);
      expect(mocks.library.update).toHaveBeenCalledWith(
        libraryId,
        expect.objectContaining({ folderAlbumOptions: expect.objectContaining({ subfolders: { edits: 'join' } }) }),
      );
      expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.LibraryFolderAlbumSync, data: { id: libraryId } });
      expect(mocks.album.getFolderAlbumItems).toHaveBeenCalledWith(otherAlbumId, '/photos/2026-11-20 - Other');
      expect(mocks.event.emit).toHaveBeenCalledWith('AlbumUpdate', expect.objectContaining({ id: otherAlbumId }));
    });

    it("lets only the library's owner change them", async () => {
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([albumId]));
      mocks.album.getFolderAlbumLink.mockResolvedValue(link({ libraryOwnerId: newUuid() }));
      await expect(
        sut.updateFolders(authStub.admin, albumId, { folders: {}, versions: 'one', prefer: [] }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(mocks.album.setFolderAlbumChoices).not.toHaveBeenCalled();
    });
  });
});
