import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { AlbumRepository } from 'src/repositories/album.repository.js';
import { CreateAlbumDto } from 'src/dtos/album.dto.js';
import * as _mod1 from 'src/dtos/asset-ids.response.dto.js';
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
import { AlbumOriginField } from 'src/repositories/partner-origin.repository.js';
import { ALBUM_MOVE_OWNER_ONLY, AlbumService } from 'src/services/album.service.js';
import { SPACE_CONTENT_OPTIONS } from 'src/services/shared-space.service.js';
import { albumViewerKey } from 'src/utils/album-viewer-key.js';
import * as _mod2 from 'test/factories/album.factory.js';
import * as _mod3 from 'test/factories/asset.factory.js';
import * as _mod4 from 'test/factories/auth.factory.js';
import * as _mod5 from 'test/factories/user.factory.js';
import * as _mod6 from 'test/fixtures/auth.stub.js';
import { getForAlbum } from 'test/mappers.js';
import * as _mod7 from 'test/small.factory.js';
import { type ServiceMocks, newTestService } from 'test/utils.js';

const { BulkIdErrorReason } = _mod1;
const { AlbumFactory } = _mod2;
const { AssetFactory } = _mod3;
const { AuthFactory } = _mod4;
const { UserFactory } = _mod5;
const { authStub } = _mod6;
const { newUuid } = _mod7;
const storedRow = (albumId: string, assetCount: number, computedAt = new Date()) => ({
  albumId,
  assetCount,
  startDate: null,
  endDate: null,
  lastModifiedAssetTimestamp: null,
  computedAt,
});
const ownerOf = (album: ReturnType<typeof AlbumFactory.create>) =>
  album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!.user;
const blankAlbumMeta = (albumId: string) => ({
  albumId,
  assetCount: 0,
  startDate: null,
  endDate: null,
  lastModifiedAssetTimestamp: null,
});
const singleAssetAlbumMeta = (albumId: string) => ({
  albumId,
  assetCount: 1,
  startDate: new Date('1970-01-01'),
  endDate: new Date('1970-01-01'),
  lastModifiedAssetTimestamp: new Date('1970-01-01'),
});
describe('AlbumService', runOuterServiceSuite);
function runOuterServiceSuite() {
  let sut!: AlbumService;
  let mocks!: ServiceMocks;
  beforeEach(resetOuterSuite_1);
  registerCases([
    [
      'populates assetCount from cached album summaries without marking statsPending',
      async () => {
        const target = AlbumFactory.create();
        const owner = ownerOf(target);
        mocks.album.getAll.mockResolvedValue([getForAlbum(target)]);
        mocks.albumSummary.getByIds.mockResolvedValue([{ ...singleAssetAlbumMeta(target.id), computedAt: new Date() }]);
        const albums = await sut.getAll(AuthFactory.create(owner), {});
        expect(albums).toHaveLength(1);
        expect(albums[0].assetCount).toBe(1);
        expect(albums[0].statsPending).toBeUndefined();
        expect(mocks.album.getAll).toHaveBeenCalledOnce();
      },
    ],
  ]);
  describe('getRecentlyAdded', runMovedSuite_13);
  function runMovedSuite_13() {
    it('returns the albums in the order the repository ranks them', async () => {
      mocks.album.getRecentlyAddedIds.mockResolvedValue(['album-2', 'album-1']);
      mocks.album.getRecentlyUsedIds.mockResolvedValue([]);

      await expect(sut.getRecentlyAdded(authStub.admin)).resolves.toEqual({
        albumIds: ['album-2', 'album-1'],
        usedAlbumIds: [],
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

    it('does not rank every album once the account has used one', async () => {
      mocks.album.getRecentlyUsedIds.mockResolvedValue(['album-3']);

      await expect(sut.getRecentlyAdded(authStub.admin)).resolves.toEqual({ albumIds: [], usedAlbumIds: ['album-3'] });
      expect(mocks.album.getRecentlyAddedIds).not.toHaveBeenCalled();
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
  }
  describe('connected apps and Locked albums (FL-780 TM-5)', runMovedSuite_14);
  function runMovedSuite_14() {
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
  }
  describe('listing albums (getAll)', runMovedSuite_15);
  function runMovedSuite_15() {
    it('passes a picker search and limit to the album query (FL-647)', async () => {
      const album = AlbumFactory.from().albumUser().build();
      const owner = ownerOf(album);
      mocks.album.getAll.mockResolvedValue([]);

      await expect(sut.getAll(AuthFactory.create(owner), { search: 'trip', take: 20 })).resolves.toEqual([]);

      expect(mocks.album.getAll).toHaveBeenCalledWith(owner.id, expect.objectContaining({ search: 'trip', take: 20 }));
    });
    it('leaves hidden smart albums out before the limit applies (FL-647)', async () => {
      const album = AlbumFactory.from().albumUser().build();
      const owner = ownerOf(album);
      const hiddenId = newUuid();
      mocks.smartAlbum.getHiddenAlbumIds.mockResolvedValue(new Set([hiddenId]));
      mocks.album.getAll.mockResolvedValue([]);

      await sut.getAll(AuthFactory.create(owner), { search: 'trip', take: 1 });

      expect(mocks.album.getAll).toHaveBeenCalledWith(
        owner.id,
        expect.objectContaining({ take: 1, excludeIds: [hiddenId] }),
      );
    });
    it('sends the pictures of Boards covers in one query, and none for the Library (FL-2493)', async () => {
      const album = AlbumFactory.from().albumUser().build();
      const auth = AuthFactory.create(ownerOf(album));
      mocks.album.getAll.mockResolvedValue([getForAlbum(album)]);
      mocks.album.getMetadataForIds.mockResolvedValue([]);
      mocks.smartAlbum.getSmartBackedAlbumKinds.mockResolvedValue(new Map());
      mocks.album.getNewestPictureIds.mockResolvedValue(new Map([[album.id, ['picture']]]));

      const boards = await sut.getTree(auth, { libraryScope: LibraryScope.Design });
      expect(boards.albums[0].coverAssetIds).toEqual(['picture']);
      expect(mocks.album.getNewestPictureIds.mock.calls).toEqual([
        [[album.id], 4, auth.hiddenContent, [album.albumThumbnailAssetId]],
      ]);

      mocks.album.getStandalone.mockResolvedValue([getForAlbum(album)]);
      const newest = await sut.getTree(auth, { libraryScope: LibraryScope.Design, standaloneLimit: 6 });
      expect(newest.albums[0].coverAssetIds).toEqual(['picture']);

      const library = await sut.getTree(auth);
      expect(library.albums[0]).not.toHaveProperty('coverAssetIds');
      expect(mocks.album.getNewestPictureIds).toHaveBeenCalledTimes(2);
    });
    it('takes the pictures of the collections inside in the order the person gave them (FL-2493)', async () => {
      const owner = AlbumFactory.from().albumUser().build();
      const auth = AuthFactory.create(ownerOf(owner));
      const inside = Array.from({ length: 2 }, () => ({ ...getForAlbum(owner), id: newUuid(), parentId: owner.id }));
      mocks.album.getAll.mockResolvedValue([getForAlbum(owner), ...inside]);
      mocks.album.getMetadataForIds.mockResolvedValue([]);
      mocks.smartAlbum.getSmartBackedAlbumKinds.mockResolvedValue(new Map());
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([owner.id]));
      mocks.album.getPositions.mockResolvedValue(
        new Map([
          [inside[0].id, 2],
          [inside[1].id, 1],
        ]),
      );
      mocks.album.getNewestPictureIds.mockResolvedValue(new Map(inside.map(({ id }, index) => [id, [`${index}`]])));
      const tree = await sut.getTree(auth, { libraryScope: LibraryScope.Design });
      const all = [...tree.collections.map(({ collection }) => collection), ...tree.albums];
      expect(all.find(({ id }) => id === owner.id)?.coverAssetIds).toEqual(['1', '0']);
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
      const owner = ownerOf(album);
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
      const owner = ownerOf(album);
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
      const owner = ownerOf(album);
      const hiddenAlbum = AlbumFactory.from().owner(owner).build();
      mocks.album.getAll.mockResolvedValue([getForAlbum(album), getForAlbum(hiddenAlbum)]);
      mocks.album.getMetadataForIds.mockResolvedValue([]);
      mocks.smartAlbum.getHiddenAlbumIds.mockResolvedValue(new Set([hiddenAlbum.id]));

      const result = await sut.getAll(AuthFactory.create(owner), {});

      expect(result.map(({ id }) => id)).toEqual([album.id]);
      expect(mocks.smartAlbum.getHiddenAlbumIds).toHaveBeenCalledWith(owner.id);
    });
    it('should mask NSFW album thumbnails and metadata when privacy hiding is active', async () => {
      const thumbnailAssetId = newUuid();
      const album = AlbumFactory.from({ albumThumbnailAssetId: thumbnailAssetId }).albumUser().build();
      const owner = ownerOf(album);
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

      // nothing else in the album may be shown in its place
      mocks.album.getSharedViewerCovers.mockResolvedValue(new Map([[album.id, null]]));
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
      const owner = ownerOf(album);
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
  }
  describe('album creation (create)', runMovedSuite_16);
  function runMovedSuite_16() {
    it('publishes a design album in its requested scope', runPublishDesignAlbum);
    async function runPublishDesignAlbum() {
      const deps = mocks;
      const target = AlbumFactory.create({ libraryScope: LibraryScope.Design });
      deps.album.create.mockResolvedValue(getForAlbum(target));
      deps.user.getMetadata.mockResolvedValue([]);
      await sut.create(authStub.admin, { albumName: 'Design', libraryScope: LibraryScope.Design });
      const expectedScope = expect.objectContaining({ libraryScope: LibraryScope.Design });
      expect(deps.album.create).toHaveBeenCalledWith(expectedScope, [], expect.any(Array), authStub.admin.user.id);
    }
  }
  describe('album updates (update)', runMovedSuite_17);
  function runMovedSuite_17() {
    it('refuses an editor changing the owner library scope', runEditorScopeGuard);
    async function runEditorScopeGuard() {
      const deps = mocks;
      const target = AlbumFactory.from()
        .albumUser({ userId: authStub.admin.user.id, role: AlbumUserRole.Editor })
        .build();
      deps.access.album.checkOwnerAccess.mockResolvedValue(new Set());
      deps.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set([target.id]));
      deps.album.getById.mockResolvedValue(getForAlbum(target));
      await expect(sut.update(authStub.admin, target.id, { libraryScope: LibraryScope.Design })).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(deps.album.update).not.toHaveBeenCalled();
    }
    it('refuses an editor locking the album', runCase_1);

    it("locks the owner's items when the album is locked", runCase_2);
    it('refuses locking a shared space or collection while still allowing unlocking one', async () => {
      const deps = mocks;
      for (const kind of [AlbumKind.Space, AlbumKind.Collection]) {
        const nonAlbum = AlbumFactory.from({ kind, isLocked: false }).build();
        const owner = ownerOf(nonAlbum);
        deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([nonAlbum.id]));
        deps.album.getById.mockResolvedValue(getForAlbum(nonAlbum));
        await expect(sut.update(AuthFactory.create(owner), nonAlbum.id, { isLocked: true })).rejects.toBeInstanceOf(
          BadRequestException,
        );
        expect(deps.album.update).not.toHaveBeenCalled();
      }

      const lockedSpace = AlbumFactory.from({ kind: AlbumKind.Space, isLocked: true }).build();
      const owner = ownerOf(lockedSpace);
      deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([lockedSpace.id]));
      deps.album.getById.mockResolvedValue(getForAlbum(lockedSpace));
      deps.album.update.mockResolvedValue(getForAlbum({ ...lockedSpace, isLocked: false }));
      await sut.update(AuthFactory.create(owner), lockedSpace.id, { isLocked: false });
      expect(deps.album.update).toHaveBeenCalledWith(
        lockedSpace.id,
        expect.objectContaining({ isLocked: false }),
        owner.id,
      );
    });
    it('leaves items locked when the album is unlocked', runCase_3);
    async function runCase_3() {
      const deps = mocks;
      const album = AlbumFactory.from({ isLocked: true }).build();
      const owner = ownerOf(album);
      deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      deps.album.getById.mockResolvedValue(getForAlbum(album));
      deps.album.update.mockResolvedValue(getForAlbum(album));
      deps.partnerOrigin.getIdsWithFollowers.mockResolvedValue([album.id]);
      await sut.update(AuthFactory.create(owner), album.id, { isLocked: false });
      expect(deps.album.update).toHaveBeenCalledWith(album.id, expect.objectContaining({ isLocked: false }), owner.id);
      // changes held back from shared space copies while it was Locked go out now
      expect(deps.job.queueAll).toHaveBeenCalledWith([
        {
          name: JobName.PartnerPropagate,
          data: { kind: 'album', sourceId: album.id, fields: Object.values(AlbumOriginField) },
        },
      ]);
      expect(deps.asset.lock).not.toHaveBeenCalled();
      expect(deps.asset.unlock).not.toHaveBeenCalled();
    }
    it('keeps album writes and notifications behind origin edit admission', runCase_47);
    it("should ask for the PIN before the caller's own Locked photo can be the cover (FL-2210)", runCase_48);
    it("should not reveal that another person's photo is Locked when it is refused as the cover", runCase_56);

    it('should take a collection cover from an album nested inside it (FL-1584)', runCase_67);

    it('should refuse a Locked photo from a nested album as the cover (FL-1584)', runCase_68);

    it("pushes a shared order change to every member's open page without emailing them", runCase_69);
  }

  describe('adding members (addUsers)', runMovedSuite_19);
  function runMovedSuite_19() {
    it(
      'shares the sub-albums too when asked, and tells open pages, without an invitation for each (FL-2068)',
      runCase_114,
    );
    it('tells a member whose group-given role a direct share changed, without inviting them again', runCase_4);
  }

  describe('getStats (FL-1791)', runMovedSuite_27);
  function runMovedSuite_27() {
    it('reads the stored numbers of the asked albums only, leaving out ones the user cannot read', runCase_16);
    it('sends the covers the viewer may open, for a picker drawn from the slim list', async () => {
      const auth = AuthFactory.create();
      const [open, locked, theirs, notMine] = [newUuid(), newUuid(), newUuid(), newUuid()];
      const [openCover, lockedCover, hiddenCover] = [newUuid(), newUuid(), newUuid()];
      const row = (id: string, albumThumbnailAssetId: string, ownerId = auth.user.id) => ({
        id,
        albumThumbnailAssetId,
        albumUsers: [{ role: AlbumUserRole.Owner, user: { id: ownerId } }],
      });
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([open, locked, theirs]));
      mocks.album.getCovers.mockResolvedValue([
        row(open, openCover),
        row(locked, lockedCover),
        row(theirs, hiddenCover, newUuid()),
      ]);
      mocks.asset.getLockedAssetOwners.mockResolvedValue(new Map([[lockedCover, auth.user.id]]));
      mocks.album.getSharedViewerCovers.mockResolvedValue(new Map([[theirs, null]]));

      const { albums } = await sut.getStats(auth, { albumIds: [open, locked, theirs, notMine] });

      expect(mocks.album.getCovers).toHaveBeenCalledWith([open, locked, theirs]);
      expect(albums.map(({ id, albumThumbnailAssetId }) => [id, albumThumbnailAssetId])).toEqual([
        [open, openCover],
        [locked, null],
        [theirs, null],
      ]);
    });
  }
  describe('getRail', () => {
    it('marks a smart album its owner hid, so pickers leave it out', async () => {
      const [hidden, shown] = [newUuid(), newUuid()];
      const row = (id: string) => ({
        id,
        albumName: id,
        parentId: null,
        kind: 'album',
        icon: null,
        color: null,
        sortOrder: null,
        isLocked: false,
        role: AlbumUserRole.Owner,
        shared: false,
      });
      mocks.album.getRail.mockResolvedValue([row(hidden), row(shown)] as never);
      mocks.smartAlbum.getHiddenAlbumIds.mockResolvedValue(new Set([hidden]));

      const { albums } = await sut.getRail(AuthFactory.create());

      expect(albums.find(({ id }) => id === hidden)).toMatchObject({ isHidden: true });
      expect(albums.find(({ id }) => id === shown)).not.toHaveProperty('isHidden');
    });

    it('sends the dates the Albums page sorts and groups by', async () => {
      const id = newUuid();
      const date = (day: string) => new Date(`${day}T00:00:00.000Z`);
      mocks.album.getRail.mockResolvedValue([
        {
          id,
          albumName: 'Trip',
          parentId: null,
          kind: 'album',
          role: AlbumUserRole.Owner,
          updatedAt: date('2026-03-01'),
        },
      ] as never);
      mocks.albumSummary.getByIds.mockResolvedValue([
        { albumId: id, assetCount: 3, startDate: date('2026-01-02'), endDate: date('2026-01-09') },
      ] as never);

      const { albums } = await sut.getRail(AuthFactory.create());

      expect(albums).toEqual([
        expect.objectContaining({
          assetCount: 3,
          updatedAt: '2026-03-01T00:00:00.000Z',
          startDate: '2026-01-02T00:00:00.000Z',
          endDate: '2026-01-09T00:00:00.000Z',
        }),
      ]);
    });

    it('reads only shared spaces and other people’s albums for the Sharing page', async () => {
      mocks.album.getAll.mockResolvedValue([]);
      await sut.getTree(AuthFactory.create(), { sharedOnly: true });
      expect(mocks.album.getAll).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ sharedOnly: true }),
      );
    });
  });

  describe('getIconCatalogue', runMovedSuite_30);
  function runMovedSuite_30() {
    it('serves the pinned catalogue version, every name and the suggested groups', runCase_110);
    function runCase_110() {
      const catalogue = sut.getIconCatalogue();
      expect(catalogue.version).toBe('7.4.47');
      expect(catalogue.names.length).toBeGreaterThan(7000);
      expect(catalogue.names).toContain('mdiCameraOutline');
      expect(catalogue.names).toContain('tabler:rollercoaster');
      expect(catalogue.names).toContain('material-symbols:stroller');
      expect(catalogue.suggested.flatMap(({ icons }) => icons)).toHaveLength(501);
      expect(catalogue.suggested[0]).toMatchObject({ label: 'Albums and photos' });
    }
  }

  registerCases([
    [
      'constructs the album service',
      () => {
        expect(sut).toBeDefined();
      },
    ],
  ]);
  describe('album statistics (getStatistics)', runMovedSuite_39);
  function runMovedSuite_39() {
    it('returns owned, shared, and unshared counts from a single repository query', runCase_55);
    async function runCase_55() {
      const deps = mocks;
      deps.album.getStatistics.mockResolvedValue({ owned: 4, shared: 2, notShared: 3 });
      await expect(sut.getStatistics(authStub.admin)).resolves.toEqual({ owned: 4, shared: 2, notShared: 3 });
      const personalScope = { libraryScope: LibraryScope.Personal };
      expect(deps.album.getStatistics).toHaveBeenCalledExactlyOnceWith(authStub.admin.user.id, personalScope);
      expect(deps.album.getAll).not.toHaveBeenCalled();
    }
  }

  describe('album deletion (delete)', runMovedSuite_43);
  function runMovedSuite_43() {
    it('rejects deletion when owner access check fails', runCase_125);
    async function runCase_125() {
      const deps = mocks;
      const target = AlbumFactory.create();
      const owner = ownerOf(target);
      deps.access.album.checkOwnerAccess.mockResolvedValue(new Set());
      await expect(sut.delete(AuthFactory.create(owner), target.id)).rejects.toBeInstanceOf(BadRequestException);
      expect(deps.album.delete).not.toHaveBeenCalled();
    }
    it('prevents a shared editor from deleting the album', runCase_126);
    async function runCase_126() {
      const deps = mocks;
      const target = AlbumFactory.from().albumUser({ role: AlbumUserRole.Editor }).build();
      const editor = target.albumUsers.find(({ role }) => role === AlbumUserRole.Editor)!.user;
      deps.album.getById.mockResolvedValue(getForAlbum(target));
      deps.access.album.checkOwnerAccess.mockResolvedValue(new Set());
      await expect(sut.delete(AuthFactory.create(editor), target.id)).rejects.toBeInstanceOf(BadRequestException);
      expect(deps.album.delete).not.toHaveBeenCalled();
    }
    it('deletes the album collection when called by its owner', async () => {
      const target = AlbumFactory.create();
      const owner = ownerOf(target);
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([target.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(target));
      await sut.delete(AuthFactory.create(owner), target.id);
      expect(mocks.album.deleteCollection).toHaveBeenCalledExactlyOnceWith(target.id);
    });
  }
  describe('updating member roles (updateUser)', runMovedSuite_46);
  function runMovedSuite_46() {
    it('updates a member role when called by the owner', runCase_127);
    async function runCase_127() {
      const deps = mocks;
      const member = UserFactory.create();
      const target = AlbumFactory.from().albumUser({ userId: member.id }).build();
      const owner = ownerOf(target);
      deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([target.id]));
      deps.album.getById.mockResolvedValue(getForAlbum(target));
      deps.albumUser.update.mockResolvedValue([]);
      await sut.updateUser(AuthFactory.create(owner), target.id, member.id, { role: AlbumUserRole.Viewer });
      const selector = { albumId: target.id, userId: member.id };
      expect(deps.albumUser.update).toHaveBeenCalledWith(selector, { role: AlbumUserRole.Viewer });
    }
  }
  function resetOuterSuite_1() {
    const context = newTestService(AlbumService);
    sut = context.sut;
    mocks = context.mocks;
    mocks.albumUser.shareDirectly.mockResolvedValue({ result: 'unchanged', subAlbums: [] });
    mocks.albumUser.getAlbumGroups.mockResolvedValue([]);
    mocks.albumUser.getSubtreeUserIds.mockResolvedValue([]);
    mocks.albumUser.getLinkedAlbums.mockResolvedValue([]);
    mocks.albumUser.getLinkedAlbumCounts.mockResolvedValue([]);
    mocks.albumUser.delete.mockResolvedValue([]);
    mocks.album.reparent.mockResolvedValue([]);
    mocks.partner.getAll.mockResolvedValue([]);
    mocks.album.getPositions.mockResolvedValue(new Map());
    mocks.album.getBookmarkCounts.mockResolvedValue(new Map());
    mocks.album.getNewestPictureIds.mockResolvedValue(new Map());
    mocks.album.getUnlockedItemsInLockedAlbums.mockResolvedValue([]);
    mocks.album.getFirstCoverCandidate.mockImplementation((ids) => Promise.resolve(ids[0]));
    mocks.album.isMostlyLocked.mockResolvedValue(false);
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
  }

  async function runCase_1() {
    const deps = mocks;
    const album = AlbumFactory.from().albumUser({ userId: authStub.admin.user.id, role: AlbumUserRole.Editor }).build();
    deps.access.album.checkOwnerAccess.mockResolvedValue(new Set());
    deps.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set([album.id]));
    deps.album.getById.mockResolvedValue(getForAlbum(album));
    await expect(sut.update(authStub.admin, album.id, { isLocked: true })).rejects.toBeInstanceOf(ForbiddenException);
    expect(deps.album.update).not.toHaveBeenCalled();
    expect(deps.asset.lock).not.toHaveBeenCalled();
  }
  async function runCase_2() {
    const deps = mocks;
    const album = AlbumFactory.from().build();
    const owner = ownerOf(album);
    deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
    deps.album.getById.mockResolvedValue(getForAlbum(album));
    deps.album.update.mockResolvedValue(getForAlbum(album));
    deps.album.getUnlockedItemsInLockedAlbums.mockResolvedValue([
      { assetId: 'asset-1', ownerId: owner.id },
      { assetId: 'asset-2', ownerId: owner.id },
    ]);
    deps.asset.findLockGroupIds.mockResolvedValue(['asset-1', 'asset-2']);
    deps.asset.lock.mockResolvedValue(['asset-1', 'asset-2']);
    await sut.update(AuthFactory.create(owner), album.id, { isLocked: true });
    expect(deps.album.update).toHaveBeenCalledWith(album.id, expect.objectContaining({ isLocked: true }), owner.id);
    expect(deps.album.getUnlockedItemsInLockedAlbums).toHaveBeenCalledWith({ albumId: album.id });
    expect(deps.asset.lock).toHaveBeenCalledWith(['asset-1', 'asset-2'], AssetLockReason.Marked, owner.id);
  }
  async function runCase_4() {
    const deps = mocks;
    const memberId = newUuid();
    const album = AlbumFactory.from().albumUser({ userId: memberId }).build();
    const owner = ownerOf(album);
    deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
    deps.album.getById.mockResolvedValue(getForAlbum(album));
    deps.albumUser.shareDirectly.mockResolvedValue({ result: 'changed', subAlbums: [] });
    await sut.addUsers(AuthFactory.create(owner), album.id, {
      albumUsers: [{ userId: memberId, role: AlbumUserRole.Editor }],
    });
    expect(deps.event.emit).not.toHaveBeenCalledWith('AlbumInvite', expect.anything());
    expect(deps.websocket.clientSend).toHaveBeenCalledWith('AlbumUserUpdateV1', memberId, {
      albumId: album.id,
      userId: memberId,
      role: AlbumUserRole.Editor,
    });
  }
  async function runCase_31() {
    const deps = mocks;
    const editorId = newUuid();
    const album = AlbumFactory.from().albumUser({ userId: editorId, role: AlbumUserRole.Editor }).build();
    const { user: editor } = album.albumUsers.find(({ user }) => user.id === editorId)!;
    const user = UserFactory.create();
    deps.access.album.checkOwnerAccess.mockResolvedValue(new Set());
    deps.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set([album.id]));
    deps.album.getById.mockResolvedValue(getForAlbum(album));
    deps.user.get.mockResolvedValue(user);
    await expect(
      sut.addUsers(AuthFactory.create(editor), album.id, { albumUsers: [{ userId: user.id }] }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(deps.albumUser.shareDirectly).not.toHaveBeenCalled();
    expect(deps.albumUser.createInvite).not.toHaveBeenCalled();
  }
  async function runCase_32() {
    const deps = mocks;
    const viewerId = newUuid();
    const space = AlbumFactory.from({ kind: AlbumKind.Space })
      .albumUser({ userId: viewerId, role: AlbumUserRole.Viewer })
      .build();
    const { user: owner } = space.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
    deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([space.id]));
    deps.album.getById.mockResolvedValue(getForAlbum(space));
    deps.albumUser.getInvite.mockResolvedValue(void 0);
    await sut.updateUser(AuthFactory.create(owner), space.id, viewerId, { role: AlbumUserRole.Editor });
    expect(deps.albumUser.update).toHaveBeenCalledWith(
      { albumId: space.id, userId: viewerId },
      { role: AlbumUserRole.Editor },
    );
  }
  async function runCase_42() {
    const deps = mocks;
    const firstAssetId = newUuid();
    const invitee = { userId: newUuid(), role: AlbumUserRole.Editor };
    const created = AlbumFactory.from({ albumName: 'test', description: 'description' })
      .asset({ id: firstAssetId }, (builder) => builder.exif())
      .albumUser(invitee)
      .build();
    const owner = ownerOf(created);
    deps.album.create.mockResolvedValue(getForAlbum(created));
    deps.user.get.mockResolvedValue(UserFactory.create(created.albumUsers[0].user));
    deps.user.getMetadata.mockResolvedValue([]);
    deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set([firstAssetId]));
    await sut.create(AuthFactory.create(owner), {
      albumName: 'test',
      albumUsers: [invitee],
      description: 'description',
      assetIds: [firstAssetId],
    });
    const expectedRecord = {
      albumName: 'test',
      description: 'description',
      order: created.order,
      albumThumbnailAssetId: firstAssetId,
      parentId: null,
      icon: null,
      color: null,
      kind: AlbumKind.Album,
      libraryScope: LibraryScope.Personal,
    };
    const expectedMembers = [
      { userId: owner.id, role: AlbumUserRole.Owner },
      { userId: invitee.userId, role: AlbumUserRole.Editor },
    ];
    expect(deps.album.create).toHaveBeenCalledWith(expectedRecord, [firstAssetId], expectedMembers, owner.id);
    expect(deps.user.get).toHaveBeenCalledWith(invitee.userId, {});
    expect(deps.user.getMetadata).toHaveBeenCalledWith(owner.id);
    expect(deps.access.asset.checkOwnerAccess).toHaveBeenCalledWith(owner.id, new Set([firstAssetId]), false);
    expect(deps.event.emit).toHaveBeenCalledOnce();
    expect(deps.event.emit).toHaveBeenCalledWith('AlbumInvite', {
      id: created.id,
      userId: invitee.userId,
      senderId: owner.id,
      senderName: owner.name,
    });
  }

  async function runCase_45() {
    mocks.user.get.mockResolvedValue(undefined);
    await expect(
      sut.create(AuthFactory.create(), {
        albumName: 'Empty album',
        albumUsers: [{ userId: 'unknown-user', role: AlbumUserRole.Editor }],
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(mocks.user.get).toHaveBeenCalledWith('unknown-user', {});
    expect(mocks.album.create).not.toHaveBeenCalled();
  }
  async function runCase_46() {
    const allowedId = newUuid();
    const created = AlbumFactory.from()
      .asset({ id: allowedId }, (builder) => builder.exif())
      .albumUser()
      .build();
    const owner = ownerOf(created);
    mocks.user.get.mockResolvedValue(created.albumUsers[0].user);
    mocks.album.create.mockResolvedValue(getForAlbum(created));
    mocks.user.getMetadata.mockResolvedValue([]);
    mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([allowedId]));
    {
      {
        await sut.create(AuthFactory.create(owner), {
          albumName: created.albumName,
          description: created.description,
          assetIds: [allowedId, 'asset-2'],
        });
      }
    }
    const expectedAlbumInput = {
      albumName: created.albumName,
      description: created.description,
      order: 'desc',
      albumThumbnailAssetId: allowedId,
      parentId: null,
      icon: null,
      color: null,
      kind: AlbumKind.Album,
      libraryScope: LibraryScope.Personal,
    };
    const expectedOwners = [{ userId: owner.id, role: AlbumUserRole.Owner }];
    expect(mocks.album.create).toHaveBeenCalledWith(expectedAlbumInput, [allowedId], expectedOwners, owner.id);
    expect(mocks.access.asset.checkOwnerAccess).toHaveBeenCalledWith(owner.id, new Set([allowedId, 'asset-2']), false);
  }
  async function runCase_47() {
    const deps = mocks;
    const album = AlbumFactory.from().albumUser().build();
    const owner = ownerOf(album);
    deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
    deps.album.getById.mockResolvedValue(getForAlbum(album));
    deps.album.update.mockResolvedValue(getForAlbum(album));
    deps.album.getMetadataForIds.mockResolvedValue([]);
    deps.partnerOrigin.withOriginEdit.mockRejectedValue(new Error('origin busy'));
    await expect(
      sut.update(AuthFactory.create(owner), album.id, {
        albumName: 'recipient choice',
        coverFollowsNewest: true,
      }),
    ).rejects.toThrow('origin busy');
    expect(deps.album.update).not.toHaveBeenCalled();
    expect(deps.album.setCoverFollowsNewest).not.toHaveBeenCalled();
    expect(deps.event.emit).not.toHaveBeenCalled();
  }
  async function runCase_48() {
    const deps = mocks;
    const album = makeValue(() => AlbumFactory.create());
    const { user: owner } = makeValue(() => album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!);
    const locked = AssetFactory.create({ ownerId: owner.id, visibility: AssetVisibility.Locked });
    deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
    deps.album.getById.mockResolvedValue(getForAlbum(album));
    deps.asset.getById.mockResolvedValue(locked as never);
    await expect(sut.update(AuthFactory.create(owner), album.id, { albumThumbnailAssetId: locked.id })).rejects.toThrow(
      'Unlock Locked to use one of its photos as a cover',
    );
    expect(deps.asset.getById).toHaveBeenCalledWith(locked.id);
    expect(deps.album.update).not.toHaveBeenCalled();
  }
  async function runCase_7() {
    const deps = mocks;
    const stranger = UserFactory.create();
    const album = AlbumFactory.from().albumUser().build();
    const owner = ownerOf(album);
    deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
    deps.album.getById.mockResolvedValue(getForAlbum(album));
    await expect(
      sut.updateUser(AuthFactory.create(owner), album.id, stranger.id, { role: AlbumUserRole.Viewer }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(deps.albumUser.update).not.toHaveBeenCalled();
    expect(deps.websocket.clientSend).not.toHaveBeenCalled();
    expect(deps.event.emit).not.toHaveBeenCalledWith('PushNotify', expect.anything());
  }
  async function runCase_8() {
    const deps = mocks;
    const editor = UserFactory.create();
    const album = AlbumFactory.from().albumUser({ userId: editor.id, role: AlbumUserRole.Editor }).build();
    const owner = ownerOf(album);
    deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
    deps.album.getById.mockResolvedValue(getForAlbum({ ...album, albumUsers: album.albumUsers.toReversed() }));
    await expect(
      sut.updateUser(AuthFactory.create(owner), album.id, owner.id, { role: AlbumUserRole.Viewer }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(deps.albumUser.update).not.toHaveBeenCalled();
  }
  async function runCase_64() {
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
  }
  async function runCase_65() {
    const owner = UserFactory.create();
    const album = AlbumFactory.from().owner(owner).build();
    const asset = AssetFactory.create({ ownerId: owner.id });
    mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
    mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
    mocks.album.getById.mockResolvedValue(getForAlbum(album));
    mocks.album.getAssetIds.mockResolvedValueOnce(new Set());
    await sut.addAssets(AuthFactory.create(owner), album.id, { ids: [asset.id] });
    expect(mocks.album.recordUse).toHaveBeenCalledWith(owner.id, [album.id]);
  }
  async function runCase_21() {
    const deps = mocks;
    const owner = UserFactory.create();
    const album = AlbumFactory.from().owner(owner).build();
    deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
    deps.album.getById.mockResolvedValue(getForAlbum(album));
    deps.album.update.mockResolvedValue(getForAlbum(album));
    deps.album.getUnlockedItemsInLockedAlbums.mockResolvedValue([{ assetId: 'a1', ownerId: owner.id }]);
    deps.asset.findLockGroupIds.mockResolvedValue(['a1']);
    deps.asset.lock.mockResolvedValue(['a1']);
    deps.partnerOrigin.getIdsWithFollowers.mockResolvedValue(['a1']);
    deps.asset.getLockedEncryptionItems.mockRejectedValue(new Error('seal queue down'));
    await expect(sut.update(AuthFactory.create(owner), album.id, { isLocked: true })).rejects.toThrow(
      'seal queue down',
    );
    const expectedPropagateJob = expect.objectContaining({
      name: JobName.PartnerPropagate,
      data: expect.objectContaining({ sourceId: 'a1' }),
    });
    expect(deps.job.queueAll).toHaveBeenCalledWith([expectedPropagateJob]);
  }
  async function runCase_66() {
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
  }
  async function runCase_24() {
    const deps = mocks;
    {
      {
        deps.album.getUnlockedItemsInLockedAlbums.mockResolvedValue([
          { assetId: 'a1', ownerId: 'u1' },
          { assetId: 'a2', ownerId: 'u2' },
        ]);
      }
    }
    deps.asset.findLockGroupIds.mockResolvedValue([]);
    deps.asset.lock.mockRejectedValueOnce(new Error('lock group changed')).mockResolvedValueOnce([]);
    await expect(sut.lockStrayAlbumItems()).rejects.toThrow('lock group changed');
    expect(deps.asset.lock).toHaveBeenCalledTimes(2);
    expect(deps.asset.lock).toHaveBeenLastCalledWith(['a2'], AssetLockReason.Marked, 'u2');
  }

  async function runCase_56() {
    const deps = mocks;
    const album = makeValue(() => AlbumFactory.create());
    const { user: owner } = makeValue(() => album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!);
    const othersLocked = AssetFactory.create({ visibility: AssetVisibility.Locked });
    deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
    deps.album.getById.mockResolvedValue(getForAlbum(album));
    deps.asset.getById.mockResolvedValue(othersLocked as never);
    deps.album.getDescendantIds.mockResolvedValue(new Set());
    await expect(
      sut.update(AuthFactory.create(owner), album.id, { albumThumbnailAssetId: othersLocked.id }),
    ).rejects.toThrow('Invalid album thumbnail');
    expect(deps.album.update).not.toHaveBeenCalled();
  }
  async function runCase_9() {
    const deps = mocks;
    const user = UserFactory.create();
    const album = AlbumFactory.from().albumUser({ userId: user.id }).build();
    const owner = ownerOf(album);
    deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
    deps.album.getById.mockResolvedValue(getForAlbum(album));
    deps.albumUser.update.mockResolvedValue([]);
    await sut.updateUser(AuthFactory.create(owner), album.id, user.id, { role: AlbumUserRole.Viewer });
    const payload = { albumId: album.id, userId: user.id, role: AlbumUserRole.Viewer };
    expect(deps.websocket.clientSend).toHaveBeenCalledWith('AlbumUserUpdateV1', user.id, payload);
    expect(deps.websocket.clientSend).toHaveBeenCalledWith('AlbumUserUpdateV1', owner.id, payload);
  }
  async function runCase_16() {
    const deps = mocks;
    const auth = AuthFactory.create();
    const [counted, waiting, notMine] = [newUuid(), newUuid(), newUuid()];
    deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([counted, waiting]));
    deps.albumSummary.getByIds.mockResolvedValue([storedRow(counted, 7)]);
    const result = await sut.getStats(auth, { albumIds: [counted, waiting, notMine, counted] });
    expect(deps.albumSummary.getByIds).toHaveBeenCalledWith(expect.any(String), [counted, waiting]);
    const expectedStats = [
      expect.objectContaining({ id: counted, assetCount: 7 }),
      expect.objectContaining({ id: waiting, assetCount: 0, statsPending: true }),
    ];
    expect(result.albums).toEqual(expectedStats);
    expect(result.albums[0]).not.toHaveProperty('statsPending');
    expect(deps.album.getAll).not.toHaveBeenCalled();
    expect(deps.album.updateThumbnails).not.toHaveBeenCalled();
  }
  async function runCase_78() {
    const auth = AuthFactory.create();
    const partnerAlbum = newUuid();
    mocks.album.getAll.mockResolvedValue([]);
    mocks.partnerOrigin.getPartnerAlbumIds.mockResolvedValue([partnerAlbum]);
    await sut.getTree(auth);
    expect(mocks.album.getAll).toHaveBeenLastCalledWith(auth.user.id, { libraryScope: LibraryScope.Personal });
    const hiddenPartnerPrefs = [{ key: UserMetadataKey.Preferences, value: { albums: { showPartnerAlbums: false } } }];
    mocks.user.getMetadata.mockResolvedValue(hiddenPartnerPrefs);
    await sut.getTree(auth);
    expect(mocks.album.getAll).toHaveBeenLastCalledWith(auth.user.id, {
      libraryScope: LibraryScope.Personal,
      excludeIds: [partnerAlbum],
    });
  }
  async function runCase_17() {
    const deps = mocks;
    const hiddenCollection = newUuid();
    const first = AlbumFactory.from({ parentId: hiddenCollection }).build();
    const { user: owner } = first.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
    const second = AlbumFactory.from().owner(owner).build();
    const auth = AuthFactory.create(owner);
    deps.album.getStandalone.mockResolvedValue([getForAlbum(first), getForAlbum(second)]);
    deps.albumSummary.getByIds.mockResolvedValue([storedRow(first.id, 4), storedRow(second.id, 2)]);
    deps.smartAlbum.getSmartBackedAlbumKinds.mockResolvedValue(new Map([[second.id, 'food']]));
    deps.album.getBookmarkCounts.mockResolvedValue(new Map([[first.id, 3]]));
    deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([hiddenCollection]));
    deps.partnerOrigin.getPartnerAlbumIds.mockResolvedValue([hiddenCollection]);
    const standalonePartnerPrefs = [
      { key: UserMetadataKey.Preferences, value: { albums: { showPartnerAlbums: false } } },
    ];
    deps.user.getMetadata.mockResolvedValue(standalonePartnerPrefs);
    const tree = await sut.getTree(auth, { standaloneLimit: 6 });
    expect(deps.album.getStandalone).toHaveBeenCalledWith(owner.id, {
      libraryScope: LibraryScope.Personal,
      limit: 6,
      excludeIds: [hiddenCollection],
    });
    expect(deps.album.getAll).not.toHaveBeenCalled();
    expect(deps.album.getPositions).not.toHaveBeenCalled();
    expect(tree.collections).toEqual([]);
    expect(tree.spaces).toEqual([]);
    const expectedRoots = [
      { id: first.id, parentId: null },
      { id: second.id, parentId: null },
    ];
    expect(tree.albums.map(({ id, parentId }) => ({ id, parentId }))).toEqual(expectedRoots);
    expect(tree.albums[0]).toMatchObject({ assetCount: 4, bookmarkCount: 3, isSmart: false });
    expect(tree.albums[1]).toMatchObject({ assetCount: 2, bookmarkCount: 0, isSmart: true, smartKind: 'food' });
  }
  async function runCase_25() {
    const deps = mocks;
    const batch = Array.from({ length: 1000 }, (_, i) => ({
      assetId: `a${String(i).padStart(4, '0')}`,
      ownerId: 'u1',
    }));
    deps.album.getUnlockedItemsInLockedAlbums
      .mockResolvedValueOnce(batch)
      .mockResolvedValueOnce([{ assetId: 'b0001', ownerId: 'u2' }]);
    deps.asset.findLockGroupIds.mockResolvedValue([]);
    deps.asset.lock.mockRejectedValueOnce(new Error('lock group changed')).mockResolvedValueOnce([]);
    await expect(sut.lockStrayAlbumItems()).rejects.toThrow('lock group changed');
    expect(deps.album.getUnlockedItemsInLockedAlbums).toHaveBeenLastCalledWith({
      afterAssetId: 'a0999',
      limit: 1000,
    });
    expect(deps.asset.lock).toHaveBeenLastCalledWith(['b0001'], AssetLockReason.Marked, 'u2');
  }

  async function runCase_67() {
    const deps = mocks;
    const album = makeValue(() => AlbumFactory.create());
    const { user: owner } = makeValue(() => album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!);
    const photo = AssetFactory.create({ ownerId: owner.id });
    deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
    deps.album.getById.mockResolvedValue(getForAlbum(album));
    deps.album.getDescendantIds.mockResolvedValue(new Set(['child-album']));
    deps.album.getAssetIds.mockResolvedValue(new Set([photo.id]));
    deps.asset.getById.mockResolvedValue(photo as never);
    deps.album.update.mockResolvedValue(getForAlbum(album));
    await sut.update(AuthFactory.create(owner), album.id, { albumThumbnailAssetId: photo.id });
    expect(deps.album.getAssetIds).toHaveBeenCalledWith('child-album', [photo.id]);
    expect(deps.album.update).toHaveBeenCalledWith(
      album.id,
      expect.objectContaining({ albumThumbnailAssetId: photo.id }),
      expect.anything(),
    );
  }
  async function runCase_68() {
    const deps = mocks;
    const album = makeValue(() => AlbumFactory.create());
    const owner = ownerOf(album);
    const locked = AssetFactory.create({ visibility: AssetVisibility.Locked });
    deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
    deps.album.getById.mockResolvedValue(getForAlbum(album));
    deps.album.getDescendantIds.mockResolvedValue(new Set(['child-album']));
    deps.album.getAssetIds.mockResolvedValue(new Set([locked.id]));
    deps.asset.getById.mockResolvedValue(locked as never);
    await expect(sut.update(AuthFactory.create(owner), album.id, { albumThumbnailAssetId: locked.id })).rejects.toThrow(
      'Invalid album thumbnail',
    );
    expect(deps.album.update).not.toHaveBeenCalled();
  }
  async function runCase_69() {
    const deps = mocks;
    const album = AlbumFactory.from().albumUser().build();
    const owner = ownerOf(album);
    deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
    deps.album.getById.mockResolvedValue(getForAlbum(album));
    deps.album.update.mockResolvedValue(getForAlbum(album));
    await sut.update(AuthFactory.create(owner), album.id, { order: AssetOrder.Asc });
    expect(deps.event.emit).toHaveBeenCalledWith('AlbumUpdate', {
      id: album.id,
      userIds: expect.arrayContaining(album.albumUsers.map(({ user }) => user.id)),
      recipientIds: [],
    });
  }
  async function runCase_71() {
    const deps = mocks;
    const hiddenCollection = newUuid();
    const child = AlbumFactory.from({ parentId: hiddenCollection }).build();
    const { user: owner } = child.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
    deps.album.getAll.mockResolvedValue([getForAlbum(child)]);
    deps.album.getMetadataForIds.mockResolvedValue([]);
    deps.smartAlbum.getSmartBackedAlbumKinds.mockResolvedValue(new Map());
    deps.album.getBookmarkCounts.mockResolvedValue(new Map());
    deps.album.getPositions.mockResolvedValue(new Map());
    deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([hiddenCollection]));
    deps.partnerOrigin.getPartnerAlbumIds.mockResolvedValue([hiddenCollection]);
    const partnerPrefs = [{ key: UserMetadataKey.Preferences, value: { albums: { showPartnerAlbums: false } } }];
    deps.user.getMetadata.mockResolvedValue(partnerPrefs);
    const tree = await sut.getTree(AuthFactory.create(owner));
    expect(tree.albums.map(({ id, parentId }) => ({ id, parentId }))).toEqual([{ id: child.id, parentId: null }]);
  }
  async function runCase_18() {
    const deps = mocks;
    const auth = AuthFactory.create();
    deps.album.getStandalone.mockResolvedValue([]);
    await expect(sut.getTree(auth, { standaloneLimit: 6 })).resolves.toEqual({
      collections: [],
      albums: [],
      spaces: [],
    });
    expect(deps.album.getAll).not.toHaveBeenCalled();
    expect(deps.albumSummary.getByIds).not.toHaveBeenCalled();
    expect(deps.album.getPositions).not.toHaveBeenCalled();
  }
  async function runCase_72() {
    const deps = mocks;
    const auth = AuthFactory.create();
    const previewAlbum = AlbumFactory.from().owner(auth.user).build();
    const extraAlbum = AlbumFactory.from().owner(auth.user).build();
    const staleAt = new Date(Date.now() - 25 * 60 * 60 * 1000);
    deps.album.getStandalone.mockResolvedValue([getForAlbum(previewAlbum)]);
    deps.album.getAll.mockResolvedValue([getForAlbum(previewAlbum), getForAlbum(extraAlbum)]);
    deps.album.getPositions.mockResolvedValue(new Map());
    deps.album.getBookmarkCounts.mockResolvedValue(new Map());
    deps.smartAlbum.getSmartBackedAlbumKinds.mockResolvedValue(new Map());
    deps.album.getMetadataForIds.mockResolvedValue([]);
    deps.albumSummary.getByIds.mockImplementation((_viewerKey, ids) =>
      Promise.resolve(ids.map((id) => (id === extraAlbum.id ? storedRow(id, 3, staleAt) : storedRow(id, 2)))),
    );
    await sut.getTree(auth, { standaloneLimit: 1 });
    await vi.waitFor(() => expect(deps.albumSummary.getChangedAt).toHaveBeenCalledTimes(1));
    expect(deps.albumSummary.getChangedAt).toHaveBeenCalledWith([previewAlbum.id], expect.any(Date));
    // Opening the full directory immediately afterward must still refresh the expired extra album
    // without re-checking the already-fresh preview album.
    await sut.getTree(auth);
    await vi.waitFor(() => expect(deps.albumSummary.upsert).toHaveBeenCalledTimes(1));
    expect(deps.albumSummary.upsert).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Date),
      [extraAlbum.id],
      expect.any(Array),
    );
    expect(deps.albumSummary.getChangedAt).toHaveBeenCalledTimes(1);
  }
  async function runCase_5() {
    const deps = mocks;
    const userId = newUuid();
    const album = AlbumFactory.from().albumUser({ userId }).build();
    const owner = ownerOf(album);
    deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
    deps.album.getById.mockResolvedValue(getForAlbum(album));
    deps.albumUser.delete.mockResolvedValue([]);
    deps.sharedLink.getAll.mockResolvedValue([{ id: 'link-1' }, { id: 'link-2' }] as never);
    deps.sharedLink.remove.mockResolvedValue();
    await sut.removeUser(AuthFactory.create(owner), album.id, userId);
    expect(deps.sharedLink.getAll).toHaveBeenCalledWith({ userId, albumId: album.id });
    expect(deps.sharedLink.remove).toHaveBeenCalledWith('link-1');
    expect(deps.sharedLink.remove).toHaveBeenCalledWith('link-2');
  }

  async function runCase_84() {
    const deps = mocks;
    const auth = AuthFactory.create();
    const previewAlbum = AlbumFactory.from().owner(auth.user).build();
    const extraAlbum = AlbumFactory.from().owner(auth.user).build();
    const staleAt = new Date(Date.now() - 25 * 60 * 60 * 1000);
    const firstCheck = Promise.withResolvers<Array<{ albumId: string; changedAt: Date }>>();
    deps.album.getStandalone.mockResolvedValue([getForAlbum(previewAlbum)]);
    deps.album.getAll.mockResolvedValue([getForAlbum(previewAlbum), getForAlbum(extraAlbum)]);
    deps.album.getPositions.mockResolvedValue(new Map());
    deps.album.getBookmarkCounts.mockResolvedValue(new Map());
    deps.smartAlbum.getSmartBackedAlbumKinds.mockResolvedValue(new Map());
    deps.album.getMetadataForIds.mockResolvedValue([]);
    deps.albumSummary.getByIds.mockImplementation((_viewerKey, ids) =>
      Promise.resolve(ids.map((id) => (id === extraAlbum.id ? storedRow(id, 5, staleAt) : storedRow(id, 2)))),
    );
    deps.albumSummary.getChangedAt.mockImplementationOnce(() => firstCheck.promise);
    await sut.getTree(auth, { standaloneLimit: 1 });
    await vi.waitFor(() => expect(deps.albumSummary.getChangedAt).toHaveBeenCalledTimes(1));
    // Full directory request arrives while the preview refresh is still suspended.
    await sut.getTree(auth);
    firstCheck.resolve([]);
    await vi.waitFor(() => expect(deps.albumSummary.upsert).toHaveBeenCalledTimes(1));
    expect(deps.albumSummary.upsert).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Date),
      [extraAlbum.id],
      expect.any(Array),
    );
  }
  async function runCase_87() {
    const deps = mocks;
    const back = AssetFactory.create();
    const target = AlbumFactory.create();
    const owner = ownerOf(target);
    const auth = AuthFactory.create(owner);
    deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([target.id]));
    deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set([back.id]));
    deps.access.asset.checkPrintBacks.mockResolvedValue(new Set([back.id]));
    deps.album.getById.mockResolvedValue(getForAlbum(target));
    deps.album.getAssetIds.mockResolvedValue(new Set());
    await expect(sut.addAssetsToAlbums(auth, { albumIds: [target.id], assetIds: [back.id] })).resolves.toEqual({
      success: false,
      error: BulkIdErrorReason.NO_PERMISSION,
    });
    expect(deps.album.addAssetIdsToAlbums).not.toHaveBeenCalled();
  }
  async function runCase_76() {
    const deps = mocks;
    const owner = UserFactory.create();
    const album = AlbumFactory.from().owner(owner).build();
    const asset = AssetFactory.create({ ownerId: owner.id });
    deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
    deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
    deps.album.getById.mockResolvedValue(getForAlbum(album));
    deps.album.getAssetIds.mockResolvedValueOnce(new Set());
    deps.album.recordUse.mockRejectedValue(new Error('deadlock'));
    const expectedOutcome = [{ id: asset.id, success: true }];
    await expect(sut.addAssets(AuthFactory.create(owner), album.id, { ids: [asset.id] })).resolves.toEqual(
      expectedOutcome,
    );
    expect(deps.album.updateNewestCovers).toHaveBeenCalledWith([album.id]);
  }
  async function runCase_104() {
    const deps = mocks;
    const editor = UserFactory.create();
    const album = AlbumFactory.from().albumUser({ userId: editor.id, role: AlbumUserRole.Editor }).build();
    const owner = ownerOf(album);
    deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
    deps.album.getById.mockResolvedValue(getForAlbum(album));
    await expect(
      sut.updateUser(AuthFactory.create(owner), album.id, editor.id, { role: AlbumUserRole.Owner }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(deps.albumUser.update).not.toHaveBeenCalled();
  }
  async function runCase_105() {
    const deps = mocks;
    const editor = UserFactory.create();
    const viewer = UserFactory.create();
    const album = AlbumFactory.from()
      .albumUser({ userId: editor.id, role: AlbumUserRole.Editor })
      .albumUser({ userId: viewer.id, role: AlbumUserRole.Viewer })
      .build();
    deps.access.album.checkOwnerAccess.mockResolvedValue(new Set());
    deps.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set([album.id]));
    deps.album.getById.mockResolvedValue(getForAlbum(album));
    await expect(
      sut.updateUser(AuthFactory.create(editor), album.id, viewer.id, { role: AlbumUserRole.Editor }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(deps.albumUser.update).not.toHaveBeenCalled();
  }

  async function runCase_114() {
    const deps = mocks;
    const parent = AlbumFactory.create();
    const { user: owner } = parent.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
    const invited = UserFactory.create();
    const childId = newUuid();
    deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([parent.id]));
    deps.album.getById.mockResolvedValue(getForAlbum(parent));
    deps.user.get.mockResolvedValue(invited);
    const change = { albumId: childId, userId: invited.id, role: AlbumUserRole.Viewer };
    deps.albumUser.shareDirectly.mockResolvedValue({ result: 'added', subAlbums: [change] });
    await sut.addUsers(AuthFactory.create(owner), parent.id, {
      albumUsers: [{ userId: invited.id, role: AlbumUserRole.Viewer }],
      includeSubAlbums: true,
    });
    expect(deps.albumUser.shareDirectly).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ albumId: parent.id, includeSubAlbums: true, space: false }),
    );
    expect(deps.websocket.clientSend).toHaveBeenCalledWith('AlbumUserUpdateV1', invited.id, change);
    expect(deps.event.emit).toHaveBeenCalledExactlyOnceWith('AlbumInvite', expect.anything());
  }
  async function runCase_116() {
    const deps = mocks;
    const user = UserFactory.create();
    const album = AlbumFactory.from().albumUser({ userId: user.id }).build();
    const owner = ownerOf(album);
    deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
    deps.album.getById.mockResolvedValue(getForAlbum(album));
    deps.albumUser.update.mockResolvedValue([]);
    await sut.updateUser(AuthFactory.create(owner), album.id, user.id, { role: AlbumUserRole.Viewer });
    const expectedPush = expect.objectContaining({
      type: PushEventType.AccessChanged,
      userIds: [user.id],
      data: { albumId: album.id, change: 'role', role: AlbumUserRole.Viewer },
      systemTemplate: { version: 1, key: 'album-role-viewer', args: { albumName: album.albumName } },
    });
    expect(deps.event.emit).toHaveBeenCalledWith('PushNotify', expectedPush);
  }
  describe('cover follows the newest item (FL-83 AL-13)', runMovedSuite_18);
  function runMovedSuite_18() {
    const setup = () => {
      const target = AlbumFactory.create();
      const owner = ownerOf(target);
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([target.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(target));
      mocks.album.update.mockResolvedValue(getForAlbum(target));
      return { album: target, auth: AuthFactory.create(owner) };
    };
    it('turns the mode on and reports it', runCoverFollowsModeOn);
    async function runCoverFollowsModeOn() {
      const deps = mocks;
      const { album, auth } = setup();
      const updated = await sut.update(auth, album.id, { coverFollowsNewest: true });
      expect(updated).toMatchObject({ id: album.id, coverFollowsNewest: true });
      expect(deps.album.setCoverFollowsNewest).toHaveBeenCalledWith(album.id, true);
      const [modeOrder] = deps.album.setCoverFollowsNewest.mock.invocationCallOrder;
      const [updateOrder] = deps.album.update.mock.invocationCallOrder;
      expect(modeOrder).toBeLessThan(updateOrder);
    }
    it('turns the mode off without touching the current cover', runCoverFollowsModeOff);
    async function runCoverFollowsModeOff() {
      const deps = mocks;
      const { album, auth } = setup();
      const updated = await sut.update(auth, album.id, { coverFollowsNewest: false });
      expect(updated).toMatchObject({ coverFollowsNewest: false });
      expect(deps.album.setCoverFollowsNewest).toHaveBeenCalledWith(album.id, false);
      const noCoverChange = expect.not.objectContaining({ albumThumbnailAssetId: expect.anything() });
      expect(deps.album.update).toHaveBeenCalledWith(album.id, noCoverChange, auth.user.id);
    }
    const buildAlbumWithExifAsset = () => {
      const builder = AlbumFactory.from().asset({}, (b) => b.exif());
      return builder.build();
    };
    it('turns the mode off when a specific item is picked as the cover', runCase_49);
    async function runCase_49() {
      const deps = mocks;
      const album = buildAlbumWithExifAsset();
      const [asset] = album.assets;
      const owner = ownerOf(album);
      deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      deps.album.getById.mockResolvedValue(getForAlbum(album));
      deps.album.update.mockResolvedValue(getForAlbum(album));
      const result = await sut.update(AuthFactory.create(owner), album.id, { albumThumbnailAssetId: asset.id });
      expect(result).toMatchObject({ coverFollowsNewest: false });
      expect(deps.album.setCoverFollowsNewest).toHaveBeenCalledWith(album.id, false);
      const coverPatch = expect.objectContaining({ albumThumbnailAssetId: asset.id });
      expect(deps.album.update).toHaveBeenCalledWith(album.id, coverPatch, owner.id);
    }
    it('refuses a specific cover together with following the newest item', runCase_50);
    async function runCase_50() {
      const deps = mocks;
      const album = buildAlbumWithExifAsset();
      const [asset] = album.assets;
      const owner = ownerOf(album);
      deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      deps.album.getById.mockResolvedValue(getForAlbum(album));
      await expect(
        sut.update(AuthFactory.create(owner), album.id, {
          albumThumbnailAssetId: asset.id,
          coverFollowsNewest: true,
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(deps.album.setCoverFollowsNewest).not.toHaveBeenCalled();
      expect(deps.album.update).not.toHaveBeenCalled();
    }
    it('leaves the mode alone for other changes and reports the saved state', runCase_57);
    async function runCase_57() {
      const deps = mocks;
      const { album, auth } = setup();
      deps.album.isCoverFollowingNewest.mockResolvedValue(true);
      const renamed = await sut.update(auth, album.id, { albumName: 'Renamed' });
      expect(renamed).toMatchObject({ coverFollowsNewest: true });
      expect(deps.album.setCoverFollowsNewest).not.toHaveBeenCalled();
      expect(deps.album.isCoverFollowingNewest).toHaveBeenCalledWith(album.id);
    }
    it('reports the mode when the album is read', runCoverFollowsOnRead);
    async function runCoverFollowsOnRead() {
      const deps = mocks;
      const { album, auth } = setup();
      deps.album.getMetadataForIds.mockResolvedValue([]);
      deps.album.isCoverFollowingNewest.mockResolvedValue(true);
      const fetched = await sut.get(auth, album.id);
      expect(fetched).toMatchObject({ id: album.id, coverFollowsNewest: true });
      expect(deps.album.isCoverFollowingNewest).toHaveBeenCalledWith(album.id);
    }
    it('moves the cover to the newest item after items are added', runCase_51);
    async function runCase_51() {
      const deps = mocks;
      const { album, auth } = setup();
      const asset = AssetFactory.create();
      deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      deps.album.getAssetIds.mockResolvedValueOnce(new Set());
      await sut.addAssets(auth, album.id, { ids: [asset.id] });
      expect(deps.album.updateNewestCovers).toHaveBeenCalledWith([album.id]);
      const [coverOrder] = deps.album.updateNewestCovers.mock.invocationCallOrder;
      const [addOrder] = deps.album.addAssetIds.mock.invocationCallOrder;
      expect(coverOrder).toBeGreaterThan(addOrder);
    }
    it('does not refresh covers when nothing was added', runCase_52);
    async function runCase_52() {
      const deps = mocks;
      const { album, auth } = setup();
      const asset = AssetFactory.create();
      deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      deps.album.getAssetIds.mockResolvedValueOnce(new Set([asset.id]));
      await sut.addAssets(auth, album.id, { ids: [asset.id] });
      expect(deps.album.updateNewestCovers).not.toHaveBeenCalled();
    }
    it('moves the cover to the newest item after items are added to several albums', runCase_70);
    async function runCase_70() {
      const deps = mocks;
      const { album, auth } = setup();
      const asset = AssetFactory.create();
      deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      deps.album.getAssetIds.mockResolvedValue(new Set());
      await sut.addAssetsToAlbums(auth, { albumIds: [album.id], assetIds: [asset.id] });
      expect(deps.album.updateNewestCovers).toHaveBeenCalledWith([album.id]);
      const [coverOrder] = deps.album.updateNewestCovers.mock.invocationCallOrder;
      const [bulkAddOrder] = deps.album.addAssetIdsToAlbums.mock.invocationCallOrder;
      expect(coverOrder).toBeGreaterThan(bulkAddOrder);
    }
  }
  describe('stored album summaries (FL-1297)', runMovedSuite_23);
  function runMovedSuite_23() {
    const albumsOf = (count: number) => {
      const owner = UserFactory.create();
      const albums = Array.from({ length: count }, () => AlbumFactory.from().owner(owner).build());
      mocks.album.getAll.mockResolvedValue(albums.map((album) => getForAlbum(album)));
      return { auth: AuthFactory.create(owner), albums, ids: albums.map(({ id }) => id) };
    };
    it('reads what it lists from the stored rows of this viewer, not from the assets', runCase_141);
    async function runCase_141() {
      const deps = mocks;
      const { auth, albums, ids } = albumsOf(1);
      deps.albumSummary.getByIds.mockResolvedValue([storedRow(ids[0], 7)]);
      const tree = await sut.getTree(auth);
      {
        expect(deps.albumSummary.getByIds).toHaveBeenCalledWith(
          albumViewerKey({ othersRulesViewerId: auth.user.id }),
          ids,
        );
      }
      expect(tree.albums[0]).toMatchObject({ id: albums[0].id, assetCount: 7 });
      expect(tree.albums[0].statsPending).toBeUndefined();
    }
    it('does not read a stored row with the key of a session that has its PIN', runSummaryKeyIsolation);
    async function runSummaryKeyIsolation() {
      const deps = mocks;
      const { ids } = albumsOf(1);
      const owner = UserFactory.create();
      const plain = AuthFactory.from(owner).session({ hasElevatedPermission: false }).build();
      const elevated = AuthFactory.from(owner).session({ hasElevatedPermission: true }).build();
      await sut.getTree(plain);
      await sut.getTree(elevated);
      const [plainKey, elevatedKey] = deps.albumSummary.getByIds.mock.calls.map(([key]) => key);
      expect(plainKey).not.toEqual(elevatedKey);
      expect(deps.albumSummary.getByIds.mock.calls[0][1]).toEqual(ids);
    }
    it('reports an album with no stored row as pending, with no count or dates', runCase_178);
    async function runCase_178() {
      const { auth } = albumsOf(1);
      const tree = await sut.getTree(auth);
      expect(tree.albums[0]).toMatchObject({ assetCount: 0, statsPending: true });
      expect(tree.albums[0].startDate).toBeUndefined();
      expect(tree.albums[0].endDate).toBeUndefined();
    }
    it('answers before the first computation has finished, then stores it in small chunks', runCase_128);
    async function runCase_128() {
      const deps = mocks;
      const { auth, ids } = albumsOf(450);
      let finish!: () => void;
      deps.album.getMetadataForIds.mockReturnValueOnce(new Promise((resolve) => (finish = () => resolve([]))));
      const tree = await sut.getTree(auth);
      expect(tree.albums).toHaveLength(450);
      expect(deps.albumSummary.upsert).not.toHaveBeenCalled();
      finish();
      await vi.waitFor(() => expect(deps.albumSummary.upsert).toHaveBeenCalledTimes(3));
      const batches = deps.albumSummary.upsert.mock.calls.map((call) => call[2]);
      const stored = batches.flat();
      expect(stored.toSorted()).toEqual(ids.toSorted());
      expect(batches.every((albumIds) => albumIds.length <= 200)).toBe(true);
    }
    it('never starts a second refresh of a viewer while one is running', runCase_129);
    async function runCase_129() {
      const deps = mocks;
      const { auth } = albumsOf(1);
      deps.album.getMetadataForIds.mockReturnValue(new Promise(() => {}));
      await sut.getTree(auth);
      await sut.getTree(auth);
      await sut.getTree(auth);
      await vi.waitFor(() => expect(deps.album.getMetadataForIds).toHaveBeenCalledTimes(1));
    }
    it('recomputes only albums changed since their row, or with a row older than a day', runRecomputeStaleRows);
    async function runRecomputeStaleRows() {
      const deps = mocks;
      const { auth, ids } = albumsOf(4);
      const hour = 60 * 60 * 1000;
      const now = Date.now();
      const ages = [hour, hour, 25 * hour, hour];
      deps.albumSummary.getByIds.mockResolvedValue(ages.map((age, idx) => storedRow(ids[idx], 1, new Date(now - age))));
      const changedEntries = [
        { albumId: ids[0], changedAt: new Date(now - 60_000) },
        { albumId: ids[1], changedAt: new Date(now - 3 * hour) },
      ];
      deps.albumSummary.getChangedAt.mockResolvedValue(changedEntries);
      await sut.getTree(auth);
      await vi.waitFor(() => expect(deps.albumSummary.upsert).toHaveBeenCalledTimes(1));
      const lookbackCutoff = new Date(now - hour - 2 * 60 * 1000);
      expect(deps.albumSummary.getChangedAt).toHaveBeenCalledWith([ids[0], ids[1], ids[3]], lookbackCutoff);
      const viewerOpts = { othersRulesViewerId: auth.user.id };
      expect(deps.album.getMetadataForIds).toHaveBeenCalledWith([ids[2], ids[0]], viewerOpts);
    }
    it('re-reads a change inside the look-back once, not on every later check', runCase_14);
    async function runCase_14() {
      const deps = mocks;
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        const { auth, ids } = albumsOf(1);
        const computedAt = new Date(Date.now() - 60_000);
        deps.albumSummary.getByIds.mockResolvedValue([storedRow(ids[0], 1, computedAt)]);
        deps.albumSummary.getChangedAt.mockResolvedValue([
          { albumId: ids[0], changedAt: new Date(computedAt.getTime() - 30_000) },
        ]);
        await sut.getTree(auth);
        await vi.waitFor(() => expect(deps.albumSummary.upsert).toHaveBeenCalledTimes(1));
        vi.setSystemTime(Date.now() + 20_000);
        await sut.getTree(auth);
        await vi.waitFor(() => expect(deps.albumSummary.getChangedAt).toHaveBeenCalledTimes(2));
        await new Promise((resolve) => setImmediate(resolve));
        expect(deps.albumSummary.upsert).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    }
    it('remembers the newest of several changes to an album', runCase_130);
    async function runCase_130() {
      const deps = mocks;
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        const { auth, ids } = albumsOf(1);
        const computedAt = new Date(Date.now() - 60_000);
        deps.albumSummary.getByIds.mockResolvedValue([storedRow(ids[0], 1, computedAt)]);
        deps.albumSummary.getChangedAt.mockResolvedValue([
          { albumId: ids[0], changedAt: new Date(computedAt.getTime() - 10_000) },
          { albumId: ids[0], changedAt: new Date(computedAt.getTime() - 30_000) },
        ]);
        await sut.getTree(auth);
        await vi.waitFor(() => expect(deps.albumSummary.upsert).toHaveBeenCalledTimes(1));
        vi.setSystemTime(Date.now() + 20_000);
        await sut.getTree(auth);
        await vi.waitFor(() => expect(deps.albumSummary.getChangedAt).toHaveBeenCalledTimes(2));
        await new Promise((resolve) => setImmediate(resolve));
        expect(deps.albumSummary.upsert).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    }
    it('catches a change committed just before its row was read', runCase_90);
    async function runCase_90() {
      const deps = mocks;
      const { auth, ids } = albumsOf(1);
      const computedAt = new Date(Date.now() - 60 * 60 * 1000);
      deps.albumSummary.getByIds.mockResolvedValue([storedRow(ids[0], 1, computedAt)]);
      {
        deps.albumSummary.getChangedAt.mockResolvedValue([
          { albumId: ids[0], changedAt: new Date(computedAt.getTime() - 60_000) },
        ]);
      }
      await sut.getTree(auth);
      await vi.waitFor(() => expect(deps.albumSummary.upsert).toHaveBeenCalledTimes(1));
    }
    it('checks for changes at most every few seconds while every album has a row', runCase_91);
    async function runCase_91() {
      const deps = mocks;
      const { auth, ids } = albumsOf(1);
      deps.albumSummary.getByIds.mockResolvedValue([storedRow(ids[0], 1)]);
      await sut.getTree(auth);
      await vi.waitFor(() => expect(deps.albumSummary.getChangedAt).toHaveBeenCalledTimes(1));
      await sut.getTree(auth);
      await sut.getAll(auth, {});
      expect(deps.albumSummary.getChangedAt).toHaveBeenCalledTimes(1);
    }
    it('asks for the custom order once when building the hierarchy', runCase_121);
    async function runCase_121() {
      const deps = mocks;
      const { auth } = albumsOf(2);
      await sut.getHierarchy(auth);
      expect(deps.album.getPositions).toHaveBeenCalledTimes(1);
    }
  }
  describe('cover repair (FL-1791)', runMovedSuite_24);
  function runMovedSuite_24() {
    it('repairs the covers of albums holding trashed or restored items, without waiting', runCase_124);
    function runCase_124() {
      const deps = mocks;
      deps.album.updateThumbnails.mockReturnValue(new Promise(() => {}));
      const assetIds = [newUuid(), newUuid()];
      sut.onAssetTrashRepairCovers({ assetId: assetIds[0], userId: newUuid() });
      sut.onAssetTrashAllRepairCovers({ assetIds, userId: newUuid() });
      sut.onAssetDeleteAllRepairCovers({ assetIds, userId: newUuid() });
      sut.onAssetRestoreAllRepairCovers({ assetIds, userId: newUuid() });
      {
        expect(deps.album.updateThumbnails.mock.calls).toEqual([
          [{ assetIds: [assetIds[0]] }],
          [{ assetIds }],
          [{ assetIds }],
          [{ assetIds }],
        ]);
      }
    }
    it('never fails the trash that announced it', runCase_113);
    async function runCase_113() {
      const deps = mocks;
      deps.album.updateThumbnails.mockRejectedValue(new Error('database is away'));
      expect(() => sut.onAssetTrashAllRepairCovers({ assetIds: [newUuid()], userId: newUuid() })).not.toThrow();
      await vi.waitFor(() => expect(deps.logger.error).toHaveBeenCalled());
    }
    it('repairs every album hourly in the background worker', runCase_142);
    async function runCase_142() {
      const deps = mocks;
      deps.album.updateThumbnails.mockResolvedValue(0);
      deps.cron.create.mockReturnValue();
      sut.onBootstrapCoverRepair();
      expect(deps.cron.create).toHaveBeenCalledWith(expect.objectContaining({ name: 'albumCoverRepair' }));
      await sut.repairAlbumCovers();
      expect(deps.album.updateThumbnails).toHaveBeenCalledWith();
    }
  }
  describe('hierarchy', runMovedSuite_35);
  function runMovedSuite_35() {
    describe('create', runNestedSuite_1);
    function runNestedSuite_1() {
      it('passes parentId through to the repository when it is set', runCase_154);
      async function runCase_154() {
        const deps = mocks;
        // Albums nest only inside a collection, so the parent here is one.
        const collection = AlbumFactory.from({ kind: AlbumKind.Collection }).build();
        const parentId = collection.id;
        const album = AlbumFactory.from({ parentId }).albumUser().build();
        const owner = ownerOf(album);
        const auth = AuthFactory.create(owner);
        deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([parentId]));
        deps.album.getById.mockResolvedValue(getForAlbum(collection));
        deps.album.create.mockResolvedValue(getForAlbum(album));
        deps.user.getMetadata.mockResolvedValue([]);
        await sut.create(auth, { albumName: album.albumName, parentId });
        expect(deps.access.album.checkOwnerAccess).toHaveBeenCalledWith(owner.id, new Set([parentId]));
        expect(deps.album.create).toHaveBeenCalledWith(
          expect.objectContaining({ parentId }),
          expect.anything(),
          expect.anything(),
          owner.id,
        );
      }
      it('rejects creating under a parent the caller cannot update', runCase_27);
      async function runCase_27() {
        const deps = mocks;
        const parentId = newUuid();
        const auth = AuthFactory.create();
        deps.access.album.checkOwnerAccess.mockResolvedValue(new Set()); // no access granted
        deps.user.getMetadata.mockResolvedValue([]);
        await expect(sut.create(auth, { albumName: 'child', parentId })).rejects.toBeInstanceOf(BadRequestException);
        expect(deps.album.create).not.toHaveBeenCalled();
      }
    }
    describe('update', runNestedSuite_2);
    function runNestedSuite_2() {
      it('reparents an album when parentId changes to a new uuid', runCase_28);
      async function runCase_28() {
        const deps = mocks;
        const album = AlbumFactory.from().albumUser().build();
        const owner = ownerOf(album);
        // Albums nest only inside a collection, so the new parent is one.
        const collection = AlbumFactory.from({ kind: AlbumKind.Collection }).build();
        const newParentId = collection.id;
        const auth = AuthFactory.create(owner);
        deps.access.album.checkOwnerAccess.mockImplementation((_userId, ids) => Promise.resolve(new Set(ids)));
        deps.album.getById.mockImplementation((id: string) =>
          Promise.resolve(getForAlbum(id === collection.id ? collection : album)),
        );
        deps.album.update.mockResolvedValue(getForAlbum(album));
        await sut.update(auth, album.id, { parentId: newParentId });
        expect(deps.album.reparent).toHaveBeenCalledWith(album.id, newParentId);
      }
      it('reparents to the root when parentId is set to null', runCase_29);
      async function runCase_29() {
        const deps = mocks;
        const album = AlbumFactory.from({ parentId: newUuid() }).albumUser().build();
        const owner = ownerOf(album);
        const auth = AuthFactory.create(owner);
        deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
        deps.album.getById.mockResolvedValue(getForAlbum(album));
        deps.album.update.mockResolvedValue(getForAlbum(album));
        const spaceId = newUuid();
        deps.partnerOrigin.getSyncedSpaceIdsForAlbum.mockResolvedValue([spaceId]);
        await sut.update(auth, album.id, { parentId: null });
        expect(deps.album.reparent).toHaveBeenCalledWith(album.id, null);
        // copies of what left the space with it stop following, looked up before it moved
        expect(deps.partnerOrigin.stopUnlinkedSpaceAlbumFollowing).toHaveBeenCalledExactlyOnceWith(spaceId);
        expect(deps.partnerOrigin.getSyncedSpaceIdsForAlbum).toHaveBeenCalledBefore(deps.album.reparent);
      }
      it('rejects an album becoming its own parent', runCase_30);
      async function runCase_30() {
        const deps = mocks;
        const album = AlbumFactory.from().albumUser().build();
        const owner = ownerOf(album);
        const auth = AuthFactory.create(owner);
        deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
        deps.album.getById.mockResolvedValue(getForAlbum(album));
        await expect(sut.update(auth, album.id, { parentId: album.id })).rejects.toBeInstanceOf(BadRequestException);
        expect(deps.album.reparent).not.toHaveBeenCalled();
      }
      it('propagates the cycle rejection raised atomically inside reparent', runCase_155);
      async function runCase_155() {
        const deps = mocks;
        // The descendant/cycle check now runs inside albumRepository.reparent's
        // transaction (atomic with the parent update) to close the TOCTOU window.
        // The service delegates to reparent and surfaces its BadRequestException.
        const album = AlbumFactory.from().albumUser().build();
        const owner = ownerOf(album);
        // Albums nest only inside a collection; the cycle is what the repository refuses.
        const descendant = AlbumFactory.from({ kind: AlbumKind.Collection }).build();
        const descendantId = descendant.id;
        const auth = AuthFactory.create(owner);
        deps.access.album.checkOwnerAccess.mockImplementation((_userId, ids) => Promise.resolve(new Set(ids)));
        deps.album.getById.mockImplementation((id: string) =>
          Promise.resolve(getForAlbum(id === descendant.id ? descendant : album)),
        );
        deps.album.reparent.mockRejectedValue(
          new BadRequestException('Cannot move an album under one of its own descendants'),
        );
        await expect(sut.update(auth, album.id, { parentId: descendantId })).rejects.toBeInstanceOf(
          BadRequestException,
        );
        expect(deps.album.reparent).toHaveBeenCalledWith(album.id, descendantId);
      }
      it('rejects moving under a parent the caller does not own', runCase_180);
      async function runCase_180() {
        const deps = mocks;
        const album = AlbumFactory.from().albumUser().build();
        const owner = ownerOf(album);
        const auth = AuthFactory.create(owner);
        const someoneElsesAlbumId = newUuid();
        // First requireAccess (for albumId) passes, second (for newParentId) fails.
        deps.access.album.checkOwnerAccess.mockResolvedValueOnce(new Set([album.id]));
        deps.access.album.checkOwnerAccess.mockResolvedValueOnce(new Set());
        deps.album.getById.mockResolvedValue(getForAlbum(album));
        await expect(sut.update(auth, album.id, { parentId: someoneElsesAlbumId })).rejects.toBeInstanceOf(
          BadRequestException,
        );
        expect(deps.album.reparent).not.toHaveBeenCalled();
      }
    }
    describe('getDescendantCount', runNestedSuite_3);
    function runNestedSuite_3() {
      it('returns the count from the repository', runCase_181);
      async function runCase_181() {
        const deps = mocks;
        const album = AlbumFactory.from().albumUser().build();
        const owner = ownerOf(album);
        const auth = AuthFactory.create(owner);
        deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
        deps.album.getDescendantCount.mockResolvedValue(5);
        await expect(sut.getDescendantCount(auth, album.id)).resolves.toEqual({ count: 5 });
        expect(deps.album.getDescendantCount).toHaveBeenCalledWith(album.id);
      }
    }
  }
  describe('shared space membership (FL-55)', runMovedSuite_36);
  function runMovedSuite_36() {
    beforeEach(runHook_2);
    function runHook_2() {
      // The album-user repository mock is strict. These are the membership writes the paths
      // below make; each test asserts which of them ran.
      {
        mocks.albumUser.createInvite.mockImplementation(({ albumId, userId, role, invitedById }) =>
          Promise.resolve({
            albumId,
            userId,
            role: role ?? AlbumUserRole.Viewer,
            invitedById: invitedById ?? null,
            createdAt: new Date(),
          }),
        );
      }
      {
        mocks.albumUser.create.mockImplementation(({ albumId, userId, role }) =>
          Promise.resolve({ albumId, userId, role: role ?? AlbumUserRole.Editor }),
        );
      }
      mocks.albumUser.update.mockResolvedValue([]);
      mocks.albumUser.delete.mockResolvedValue([]);
      mocks.albumUser.createSpaceEvent.mockResolvedValue();
    }
    it('invites rather than adds, so nobody is put into a space without agreeing', runCase_53);

    {
      registerCases([
        [
          'refuses an editor of a space inviting anyone',
          async () => {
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
          },
        ],
      ]);
    }
    it('refuses an editor of a plain album inviting anyone (FL-1767)', runCase_31);

    {
      {
        registerCases([
          [
            'refuses to offer the owner role in a space',
            async () => {
              const space = AlbumFactory.from({ kind: AlbumKind.Space }).build();
              const { user: owner } = space.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
              mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([space.id]));
              mocks.album.getById.mockResolvedValue(getForAlbum(space));
              await expect(
                sut.addUsers(AuthFactory.create(owner), space.id, {
                  albumUsers: [{ userId: newUuid(), role: AlbumUserRole.Owner }],
                }),
              ).rejects.toBeInstanceOf(BadRequestException);
            },
          ],
        ]);
      }
    }
    it('lets the space owner change a member role', runCase_32);
    it('changes the offer, not a role, when the person has not joined yet', runCase_33);

    it('refuses an editor of a space removing another member, but lets them leave', runCase_34);
    async function runCase_34() {
      const deps = mocks;
      const editorId = newUuid();
      const viewerId = newUuid();
      const space = AlbumFactory.from({ kind: AlbumKind.Space })
        .albumUser({ userId: editorId, role: AlbumUserRole.Editor })
        .albumUser({ userId: viewerId, role: AlbumUserRole.Viewer })
        .build();
      const { user: editor } = space.albumUsers.find(({ user }) => user.id === editorId)!;
      const auth = AuthFactory.create(editor);
      deps.access.album.checkOwnerAccess.mockResolvedValue(new Set());
      deps.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set([space.id]));
      deps.album.getById.mockResolvedValue(getForAlbum(space));
      await expect(sut.removeUser(auth, space.id, viewerId)).rejects.toBeInstanceOf(BadRequestException);
      expect(deps.albumUser.delete).not.toHaveBeenCalled();
      await sut.removeUser(auth, space.id, 'me');
      expect(deps.albumUser.delete).toHaveBeenCalledWith({ albumId: space.id, userId: editorId });
    }
  }
  describe('Locked media in albums (FL-32)', runMovedSuite_37);
  function runMovedSuite_37() {
    const elevated = (user: { id: string }) => AuthFactory.from(user).session({ hasElevatedPermission: true }).build();
    it('reads an album with the elevated owner as the Locked owner', runCase_35);
    async function runCase_35() {
      const deps = mocks;
      const album = AlbumFactory.create();
      const owner = ownerOf(album);
      deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      deps.album.getById.mockResolvedValue(getForAlbum(album));
      deps.album.getMetadataForIds.mockResolvedValue([]);
      await sut.get(elevated(owner), album.id);
      {
        expect(deps.album.getById).toHaveBeenCalledWith(
          album.id,
          {
            withAssets: false,
            lockedOwnerId: owner.id,
            revealLockedOwnerId: owner.id,
            othersRulesViewerId: owner.id,
          },
          owner.id,
        );
      }
      {
        expect(deps.album.getMetadataForIds).toHaveBeenCalledWith([album.id], {
          lockedOwnerId: owner.id,
          revealLockedOwnerId: owner.id,
          othersRulesViewerId: owner.id,
        });
      }
    }
    it('reads an album without a Locked owner for an ordinary session', runCase_36);
    async function runCase_36() {
      const deps = mocks;
      const album = AlbumFactory.create();
      const owner = ownerOf(album);
      deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      deps.album.getById.mockResolvedValue(getForAlbum(album));
      deps.album.getMetadataForIds.mockResolvedValue([]);
      await sut.get(AuthFactory.create(owner), album.id);
      expect(deps.album.getById.mock.calls[0][1].lockedOwnerId).toBeUndefined();
      expect(deps.album.getMetadataForIds).toHaveBeenCalledWith([album.id], { othersRulesViewerId: owner.id });
    }
    it('never offers Locked media as a cover choice, even to the elevated owner', runCase_54);
    async function runCase_54() {
      const deps = mocks;
      const album = AlbumFactory.from()
        .asset({}, (builder) => builder.exif())
        .build();
      const owner = ownerOf(album);
      deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      deps.album.getById.mockResolvedValue(getForAlbum(album));
      deps.album.update.mockResolvedValue(getForAlbum(album));
      await sut.update(elevated(owner), album.id, { albumName: 'renamed' });
      expect(deps.album.getById.mock.calls[0][1]).toMatchObject({ withAssets: true });
      expect(deps.album.getById.mock.calls[0][1].lockedOwnerId).toBeUndefined();
    }
    it('lets an elevated owner add Locked items and picks a cover that is not Locked', runCase_37);
    async function runCase_37() {
      const deps = mocks;
      const [locked, plain] = [AssetFactory.create(), AssetFactory.create()];
      const album = AlbumFactory.create();
      const owner = ownerOf(album);
      deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set([locked.id, plain.id]));
      deps.album.getById.mockResolvedValue(getForAlbum(album));
      deps.album.getAssetIds.mockResolvedValueOnce(new Set());
      deps.album.getFirstCoverCandidate.mockResolvedValue(plain.id);
      await expect(sut.addAssets(elevated(owner), album.id, { ids: [locked.id, plain.id] })).resolves.toEqual([
        { success: true, id: locked.id },
        { success: true, id: plain.id },
      ]);
      expect(deps.access.asset.checkOwnerAccess).toHaveBeenCalledWith(owner.id, new Set([locked.id, plain.id]), true);
      {
        expect(deps.album.getFirstCoverCandidate).toHaveBeenCalledWith([locked.id, plain.id], {
          ownerId: owner.id,
          shared: false,
        });
      }
      {
        expect(deps.album.update).toHaveBeenCalledWith(
          album.id,
          { id: album.id, updatedAt: expect.any(Date), albumThumbnailAssetId: plain.id },
          owner.id,
        );
      }
      expect(deps.album.addAssetIds).toHaveBeenCalledWith(album.id, [locked.id, plain.id]);
    }
    it('leaves the cover unset when an elevated owner adds only Locked items to an uncovered album', runCase_58);
    async function runCase_58() {
      const deps = mocks;
      const locked = AssetFactory.create();
      const album = AlbumFactory.create();
      const owner = ownerOf(album);
      deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set([locked.id]));
      deps.album.getById.mockResolvedValue(getForAlbum(album));
      deps.album.getAssetIds.mockResolvedValueOnce(new Set());
      deps.album.getFirstCoverCandidate.mockResolvedValue(undefined);
      await sut.addAssets(elevated(owner), album.id, { ids: [locked.id] });
      {
        expect(deps.album.update).toHaveBeenCalledWith(
          album.id,
          { id: album.id, updatedAt: expect.any(Date), albumThumbnailAssetId: undefined },
          owner.id,
        );
      }
    }
    it('picks a weighted cover from the repository for an ordinary session too', runCase_59);
    async function runCase_59() {
      const deps = mocks;
      const asset = makeValue(() => AssetFactory.create());
      const album = makeValue(() => AlbumFactory.create());
      const owner = ownerOf(album);
      deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      deps.album.getById.mockResolvedValue(getForAlbum(album));
      deps.album.getAssetIds.mockResolvedValueOnce(new Set());
      await sut.addAssets(AuthFactory.create(owner), album.id, { ids: [asset.id] });
      expect(deps.access.asset.checkOwnerAccess).toHaveBeenCalledWith(owner.id, new Set([asset.id]), false);
      expect(deps.album.getFirstCoverCandidate).toHaveBeenCalledWith([asset.id], {
        ownerId: owner.id,
        shared: false,
      });
      {
        expect(deps.album.update).toHaveBeenCalledWith(
          album.id,
          { id: album.id, updatedAt: expect.any(Date), albumThumbnailAssetId: asset.id },
          owner.id,
        );
      }
    }
    it('creates an album from Locked items with a null cover when nothing else was added', runCase_60);
    async function runCase_60() {
      const deps = mocks;
      const locked = AssetFactory.create();
      const album = AlbumFactory.from({ albumName: 'private' }).build();
      const owner = ownerOf(album);
      deps.album.create.mockResolvedValue(getForAlbum(album));
      deps.user.getMetadata.mockResolvedValue([]);
      deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set([locked.id]));
      deps.album.getFirstCoverCandidate.mockResolvedValue(undefined);
      await sut.create(elevated(owner), { albumName: 'private', assetIds: [locked.id] });
      expect(deps.access.asset.checkOwnerAccess).toHaveBeenCalledWith(owner.id, new Set([locked.id]), true);
      {
        expect(deps.album.create).toHaveBeenCalledWith(
          expect.objectContaining({ albumName: 'private', albumThumbnailAssetId: null }),
          [locked.id],
          [{ userId: owner.id, role: AlbumUserRole.Owner }],
          owner.id,
        );
      }
    }
    it('adds Locked items to several albums and covers each with a candidate that is not Locked', runCase_61);
    async function runCase_61() {
      const deps = mocks;
      const [locked, plain] = [AssetFactory.create(), AssetFactory.create()];
      const album = makeValue(() => AlbumFactory.create());
      const owner = ownerOf(album);
      deps.access.album.checkOwnerAccess.mockResolvedValueOnce(new Set([album.id]));
      deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set([locked.id, plain.id]));
      deps.album.getById.mockResolvedValueOnce(getForAlbum(album));
      deps.album.getAssetIds.mockResolvedValueOnce(new Set());
      deps.album.getFirstCoverCandidate.mockResolvedValue(plain.id);
      await expect(
        sut.addAssetsToAlbums(elevated(owner), { albumIds: [album.id], assetIds: [locked.id, plain.id] }),
      ).resolves.toEqual({ success: true, error: undefined });
      {
        expect(deps.album.getFirstCoverCandidate).toHaveBeenCalledWith([locked.id, plain.id], {
          ownerId: owner.id,
          shared: false,
        });
      }
      {
        expect(deps.album.update).toHaveBeenCalledWith(
          album.id,
          { id: album.id, updatedAt: expect.any(Date), albumThumbnailAssetId: plain.id },
          owner.id,
        );
      }
    }
    {
      registerCases([
        [
          'allows an elevated owner to assign any of their Locked photos as the cover (FL-2210)',
          async () => {
            const album = AlbumFactory.create();
            const owner = ownerOf(album);
            const locked = AssetFactory.from({ ownerId: owner.id, visibility: AssetVisibility.Locked }).build();
            mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
            mocks.album.getById.mockResolvedValue({ ...getForAlbum(album), assets: [] });
            mocks.asset.getById.mockResolvedValue(locked as never);
            mocks.album.getAssetIds.mockResolvedValue(new Set([locked.id]));
            mocks.album.update.mockResolvedValue({ ...getForAlbum(album), albumThumbnailAssetId: locked.id });
            mocks.asset.getLockedAssetOwners.mockResolvedValue(new Map([[locked.id, owner.id]]));
            const updated = await sut.update(elevated(owner), album.id, { albumThumbnailAssetId: locked.id });
            expect(updated.albumThumbnailAssetId).toBe(locked.id);
            expect(mocks.album.update).toHaveBeenCalledWith(
              album.id,
              expect.objectContaining({ albumThumbnailAssetId: locked.id }),
              owner.id,
            );
          },
        ],
      ]);
    }
    it(
      'shows a Locked cover only when unlocked and substitutes another cover otherwise and for shared viewers',
      runCase_179,
    );
    async function runCase_179() {
      const deps = mocks;
      const lockedCoverId = newUuid();
      const safeCoverId = newUuid();
      const album = AlbumFactory.from({ albumThumbnailAssetId: lockedCoverId }).albumUser().build();
      const owner = ownerOf(album);
      const { user: member } = album.albumUsers.find(({ role }) => role !== AlbumUserRole.Owner)!;
      deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      deps.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set([album.id]));
      deps.album.getById.mockResolvedValue(getForAlbum(album));
      {
        deps.album.getMetadataForIds.mockResolvedValue([
          { albumId: album.id, assetCount: 6, startDate: null, endDate: null, lastModifiedAssetTimestamp: null },
        ]);
      }
      deps.asset.getLockedAssetOwners.mockResolvedValue(new Map([[lockedCoverId, owner.id]]));
      deps.album.getSharedViewerCovers.mockResolvedValue(new Map([[album.id, safeCoverId]]));
      // Unlocked owner sees the locked cover
      const unlockedView = await sut.get(elevated(owner), album.id);
      expect(unlockedView.albumThumbnailAssetId).toBe(lockedCoverId);
      // Until unlocked, the owner sees the best photo that is not Locked in its place (FL-2513)
      const lockedView = await sut.get(AuthFactory.create(owner), album.id);
      expect(lockedView.albumThumbnailAssetId).toBe(safeCoverId);
      // Shared member (even with their own PIN unlocked) gets the safe substitute cover in their view only
      const sharedView = await sut.get(elevated(member), album.id);
      expect(sharedView.albumThumbnailAssetId).toBe(safeCoverId);
      {
        expect(deps.album.getSharedViewerCovers).toHaveBeenCalledWith(
          [{ albumId: album.id, coverId: lockedCoverId }],
          { viewerUserId: member.id },
          expect.objectContaining({ othersRulesViewerId: member.id }),
        );
      }
    }
    {
      registerCases([
        [
          'asks for the covers a shared-link visitor can open by what the link shares, not by who made it (FL-2195)',
          async () => {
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
          },
        ],
      ]);
    }
  }
  describe('album creation (create)', runMovedSuite_41);
  function runMovedSuite_41() {
    it('creates an album with invited users, initial assets, and emits AlbumInvite', runCase_42);
    it('applies defaultAssetOrder from user preferences when creating an album', runCase_44);
    it('rejects creation when an invited userId does not exist', runCase_45);
    it('filters initial assetIds down to those the caller can access', runCase_46);

    it('drops duplicate owner entries from albumUsers during creation', runCase_172);
  }
  describe('adding members (addUsers)', runMovedSuite_44);
  function runMovedSuite_44() {
    it('rejects addUsers when the caller is not the album owner', runCase_173);

    it('treats an already-shared userId as a no-op', runCase_174);

    it('rejects adding an unknown userId', runCase_175);

    it('treats adding the album ownerId as a no-op', runCase_176);

    it('shares directly with valid users and emits AlbumInvite', runCase_177);
    async function runCase_177() {
      const deps = mocks;
      const target = AlbumFactory.create();
      const owner = ownerOf(target);
      const invitee = UserFactory.create();
      deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([target.id]));
      deps.album.getById.mockResolvedValue(getForAlbum(target));
      deps.album.update.mockResolvedValue(getForAlbum(target));
      deps.user.get.mockResolvedValue(invitee);
      deps.albumUser.shareDirectly.mockResolvedValue({ result: 'added', subAlbums: [] });
      await sut.addUsers(AuthFactory.create(owner), target.id, { albumUsers: [{ userId: invitee.id }] });
      {
        expect(deps.albumUser.shareDirectly).toHaveBeenCalledWith({
          userId: invitee.id,
          albumId: target.id,
          role: AlbumUserRole.Editor,
          invitedById: owner.id,
          space: false,
        });
      }
      {
        expect(deps.event.emit).toHaveBeenCalledWith('AlbumInvite', {
          id: target.id,
          userId: invitee.id,
          senderId: owner.id,
          senderName: owner.name,
        });
      }
    }
    it('adds only newly invited users when existing members are also listed', runCase_156);
    async function runCase_156() {
      const deps = mocks;
      const existingMemberId = newUuid();
      const target = AlbumFactory.from().albumUser({ userId: existingMemberId }).build();
      const owner = ownerOf(target);
      const newcomer = UserFactory.create();
      deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([target.id]));
      deps.album.getById.mockResolvedValue(getForAlbum(target));
      deps.user.get.mockResolvedValue(newcomer);
      {
        deps.albumUser.shareDirectly.mockImplementation(({ userId }) =>
          Promise.resolve({ result: userId === newcomer.id ? 'added' : 'unchanged', subAlbums: [] }),
        );
      }
      {
        await sut.addUsers(AuthFactory.create(owner), target.id, {
          albumUsers: [{ userId: existingMemberId }, { userId: newcomer.id }],
        });
      }
      expect(deps.user.get).toHaveBeenCalledExactlyOnceWith(newcomer.id, {});
      {
        expect(deps.albumUser.shareDirectly).toHaveBeenCalledWith(
          expect.objectContaining({ userId: newcomer.id, albumId: target.id, space: false }),
        );
      }
      expect(deps.event.emit).toHaveBeenCalledOnce();
      {
        expect(deps.event.emit).toHaveBeenCalledWith('AlbumInvite', {
          id: target.id,
          userId: newcomer.id,
          senderId: owner.id,
          senderName: owner.name,
        });
      }
    }
  }
  describe('removing members (removeUser)', runMovedSuite_45);
  function runMovedSuite_45() {
    it('throws BadRequestException when the album cannot be found', runCase_157);
    async function runCase_157() {
      const deps = mocks;
      deps.access.album.checkOwnerAccess.mockResolvedValue(new Set(['album-1']));
      deps.album.getById.mockResolvedValue(undefined);
      {
        await expect(sut.removeUser(AuthFactory.create(), 'album-1', 'user-1')).rejects.toBeInstanceOf(
          BadRequestException,
        );
      }
      expect(deps.albumUser.delete).not.toHaveBeenCalled();
    }
    it('lets the album owner remove a shared member and emits AlbumUserRemove', runCase_158);
    async function runCase_158() {
      const deps = mocks;
      const memberId = newUuid();
      const target = AlbumFactory.from().albumUser({ userId: memberId }).build();
      const owner = ownerOf(target);
      deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([target.id]));
      deps.album.getById.mockResolvedValue(getForAlbum(target));
      deps.albumUser.delete.mockResolvedValue([]);
      await expect(sut.removeUser(AuthFactory.create(owner), target.id, memberId)).resolves.toBeUndefined();
      expect(deps.albumUser.delete).toHaveBeenCalledExactlyOnceWith({ albumId: target.id, userId: memberId });
      {
        expect(deps.album.getById).toHaveBeenCalledWith(
          target.id,
          { withAssets: false, othersRulesViewerId: owner.id },
          owner.id,
        );
      }
      expect(deps.event.emit).toHaveBeenCalledWith('AlbumUserRemove', {
        albumId: target.id,
        userId: memberId,
        removedById: owner.id,
      });
    }
    it('blocks a non-owner member from removing another member', runCase_159);
    async function runCase_159() {
      const deps = mocks;
      const memberA = UserFactory.create();
      const memberB = UserFactory.create();
      const target = AlbumFactory.from().albumUser({ userId: memberA.id }).albumUser({ userId: memberB.id }).build();
      deps.album.getById.mockResolvedValue(getForAlbum(target));
      {
        await expect(sut.removeUser(AuthFactory.create(memberA), target.id, memberB.id)).rejects.toBeInstanceOf(
          BadRequestException,
        );
      }
      expect(deps.albumUser.delete).not.toHaveBeenCalled();
      expect(deps.access.album.checkOwnerAccess).toHaveBeenCalledWith(memberA.id, new Set([target.id]));
    }
    it('allows a shared member to remove themselves by userId and emits removedById', runCase_160);
    async function runCase_160() {
      const deps = mocks;
      const member = UserFactory.create();
      const target = AlbumFactory.from().albumUser({ userId: member.id }).build();
      deps.album.getById.mockResolvedValue(getForAlbum(target));
      deps.albumUser.delete.mockResolvedValue([]);
      await sut.removeUser(AuthFactory.create(member), target.id, member.id);
      expect(deps.albumUser.delete).toHaveBeenCalledExactlyOnceWith({ albumId: target.id, userId: member.id });
      expect(deps.event.emit).toHaveBeenCalledWith('AlbumUserRemove', {
        albumId: target.id,
        userId: member.id,
        removedById: member.id,
      });
    }
    it('resolves "me" alias when a shared member leaves an album', runCase_161);
    async function runCase_161() {
      const deps = mocks;
      const member = UserFactory.create();
      const target = AlbumFactory.from().albumUser({ userId: member.id }).build();
      deps.album.getById.mockResolvedValue(getForAlbum(target));
      deps.albumUser.delete.mockResolvedValue([]);
      await sut.removeUser(AuthFactory.create(member), target.id, 'me');
      expect(deps.albumUser.delete).toHaveBeenCalledExactlyOnceWith({ albumId: target.id, userId: member.id });
    }
    {
      it.each([
        { label: 'the album owner', targetId: (ownerId: string) => ownerId },
        { label: 'a user not belonging to the album', targetId: () => 'user-3' },
      ])('rejects removing $label', async ({ targetId }) => {
        const target = AlbumFactory.from().albumUser().build();
        const owner = ownerOf(target);
        mocks.album.getById.mockResolvedValue(getForAlbum(target));
        await expect(sut.removeUser(AuthFactory.create(owner), target.id, targetId(owner.id))).rejects.toBeInstanceOf(
          BadRequestException,
        );
        expect(mocks.albumUser.delete).not.toHaveBeenCalled();
      });
    }
  }
  describe('adding assets to an album (addAssets)', runMovedSuite_48);
  function runMovedSuite_48() {
    it('lets the album owner add multiple assets, sets cover thumbnail, and emits AssetsChanged', runCase_131);
    async function runCase_131() {
      const deps = mocks;
      const owner = makeValue(() => UserFactory.create({ isAdmin: true }));
      const target = AlbumFactory.from().owner(owner).build();
      const items = [AssetFactory.create(), AssetFactory.create(), AssetFactory.create()];
      const ids = items.map((item) => item.id);
      deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([target.id]));
      deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set(ids));
      deps.album.getById.mockResolvedValue(getForAlbum(target));
      deps.album.getAssetIds.mockResolvedValueOnce(new Set());
      {
        await expect(sut.addAssets(AuthFactory.create(owner), target.id, { ids })).resolves.toEqual(
          ids.map((id) => ({ success: true, id })),
        );
      }
      {
        expect(deps.album.update).toHaveBeenCalledWith(
          target.id,
          { id: target.id, updatedAt: expect.any(Date), albumThumbnailAssetId: ids[0] },
          owner.id,
        );
      }
      expect(deps.album.addAssetIds).toHaveBeenCalledWith(target.id, ids);
      expect(deps.event.emit).toHaveBeenCalledWith('AssetsChanged', { assetIds: ids });
    }
    it('preserves an existing album thumbnail when appending new assets', runCase_132);
    async function runCase_132() {
      const deps = mocks;
      const [coverAsset, appendedAsset] = [AssetFactory.create(), AssetFactory.create()];
      const target = AlbumFactory.from({ albumThumbnailAssetId: coverAsset.id }).build();
      const owner = ownerOf(target);
      deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([target.id]));
      deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set([appendedAsset.id]));
      deps.album.getById.mockResolvedValue(getForAlbum(target));
      deps.album.getAssetIds.mockResolvedValueOnce(new Set());
      {
        await expect(sut.addAssets(AuthFactory.create(owner), target.id, { ids: [appendedAsset.id] })).resolves.toEqual(
          [{ success: true, id: appendedAsset.id }],
        );
      }
      {
        expect(deps.album.update).toHaveBeenCalledWith(
          target.id,
          { id: target.id, updatedAt: expect.any(Date), albumThumbnailAssetId: coverAsset.id },
          owner.id,
        );
      }
      expect(deps.album.addAssetIds).toHaveBeenCalled();
    }
    it('lets a shared editor add assets and notifies the album owner via AlbumUpdate', runCase_133);
    async function runCase_133() {
      const deps = mocks;
      const editor = UserFactory.create();
      const target = AlbumFactory.from().albumUser({ userId: editor.id, role: AlbumUserRole.Editor }).build();
      const owner = ownerOf(target);
      const ids = [AssetFactory.create().id, AssetFactory.create().id, AssetFactory.create().id];
      deps.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set([target.id]));
      deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set(ids));
      deps.album.getById.mockResolvedValue(getForAlbum(target));
      deps.album.getAssetIds.mockResolvedValueOnce(new Set());
      {
        await expect(sut.addAssets(AuthFactory.create(editor), target.id, { ids })).resolves.toEqual(
          ids.map((id) => ({ success: true, id })),
        );
      }
      {
        expect(deps.album.update).toHaveBeenCalledWith(
          target.id,
          { id: target.id, updatedAt: expect.any(Date), albumThumbnailAssetId: ids[0] },
          editor.id,
        );
      }
      expect(deps.album.addAssetIds).toHaveBeenCalledWith(target.id, ids);
      {
        expect(deps.event.emit).toHaveBeenCalledWith('AlbumUpdate', {
          id: target.id,
          userIds: target.albumUsers.map(({ user }) => user.id),
          recipientIds: [owner.id],
          senderId: editor.id,
          senderName: editor.name,
        });
      }
    }
    it('blocks a shared viewer from adding assets', runCase_134);
    async function runCase_134() {
      const deps = mocks;
      const viewer = UserFactory.create();
      const target = AlbumFactory.from().albumUser({ userId: viewer.id, role: AlbumUserRole.Viewer }).build();
      const ids = [AssetFactory.create().id, AssetFactory.create().id, AssetFactory.create().id];
      deps.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set());
      deps.album.getById.mockResolvedValue(getForAlbum(target));
      {
        await expect(sut.addAssets(AuthFactory.create(viewer), target.id, { ids })).rejects.toBeInstanceOf(
          BadRequestException,
        );
      }
      expect(deps.album.update).not.toHaveBeenCalled();
    }
    it('reports DUPLICATE for assets already present in the album', runCase_135);
    async function runCase_135() {
      const deps = mocks;
      const existing = AssetFactory.create();
      const target = AlbumFactory.create();
      const owner = ownerOf(target);
      deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([target.id]));
      deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set([existing.id]));
      deps.album.getById.mockResolvedValue(getForAlbum(target));
      deps.album.getAssetIds.mockResolvedValueOnce(new Set([existing.id]));
      {
        await expect(sut.addAssets(AuthFactory.create(owner), target.id, { ids: [existing.id] })).resolves.toEqual([
          { success: false, id: existing.id, error: BulkIdErrorReason.DUPLICATE },
        ]);
      }
      expect(deps.album.update).not.toHaveBeenCalled();
    }
    it('reports NO_PERMISSION for assets the caller cannot access', runCase_136);
    async function runCase_136() {
      const deps = mocks;
      const foreign = AssetFactory.create();
      const target = AlbumFactory.create();
      const owner = ownerOf(target);
      deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([target.id]));
      deps.album.getById.mockResolvedValue(getForAlbum(target));
      deps.album.getAssetIds.mockResolvedValueOnce(new Set());
      {
        await expect(sut.addAssets(AuthFactory.create(owner), target.id, { ids: [foreign.id] })).resolves.toEqual([
          { success: false, id: foreign.id, error: BulkIdErrorReason.NO_PERMISSION },
        ]);
      }
      expect(deps.access.asset.checkOwnerAccess).toHaveBeenCalledWith(owner.id, new Set([foreign.id]), false);
    }
    it('rejects addAssets when an authenticated user lacks album access', runCase_137);
    async function runCase_137() {
      const deps = mocks;
      const stranger = UserFactory.create();
      const target = AlbumFactory.create();
      const item = AssetFactory.create({ ownerId: stranger.id });
      deps.album.getById.mockResolvedValue(getForAlbum(target));
      {
        await expect(sut.addAssets(AuthFactory.create(stranger), target.id, { ids: [item.id] })).rejects.toBeInstanceOf(
          BadRequestException,
        );
      }
      expect(deps.access.album.checkOwnerAccess).toHaveBeenCalled();
      expect(deps.access.album.checkSharedAlbumAccess).toHaveBeenCalled();
    }
    it('rejects addAssets when a shared link lacks access to the target album', runCase_138);
    async function runCase_138() {
      const deps = mocks;
      const target = AlbumFactory.create();
      const item = AssetFactory.create();
      deps.album.getById.mockResolvedValue(getForAlbum(target));
      {
        await expect(
          sut.addAssets(AuthFactory.from().sharedLink({ allowUpload: true }).build(), target.id, { ids: [item.id] }),
        ).rejects.toBeInstanceOf(BadRequestException);
      }
      expect(deps.access.album.checkSharedLinkAccess).toHaveBeenCalled();
    }
  }
  describe('bulk multi-album insertion (addAssetsToAlbums)', runMovedSuite_49);
  function runMovedSuite_49() {
    it('adds assets across multiple owned albums, updates covers, and records album use', runCase_139);
    async function runCase_139() {
      const deps = mocks;
      const firstAlbum = AlbumFactory.create();
      const owner = ownerOf(firstAlbum);
      const secondAlbum = AlbumFactory.create();
      const ids = [AssetFactory.create().id, AssetFactory.create().id, AssetFactory.create().id];
      deps.access.album.checkOwnerAccess.mockResolvedValueOnce(new Set([firstAlbum.id, secondAlbum.id]));
      deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set(ids));
      deps.album.getById.mockResolvedValueOnce(getForAlbum(firstAlbum)).mockResolvedValueOnce(getForAlbum(secondAlbum));
      deps.album.getAssetIds.mockResolvedValueOnce(new Set()).mockResolvedValueOnce(new Set());
      {
        await expect(
          sut.addAssetsToAlbums(AuthFactory.create(owner), {
            albumIds: [firstAlbum.id, secondAlbum.id],
            assetIds: ids,
          }),
        ).resolves.toEqual({ success: true, error: undefined });
      }
      expect(deps.album.update).toHaveBeenCalledTimes(2);
      {
        expect(deps.album.update).toHaveBeenNthCalledWith(
          1,
          firstAlbum.id,
          { id: firstAlbum.id, updatedAt: expect.any(Date), albumThumbnailAssetId: ids[0] },
          owner.id,
        );
      }
      {
        expect(deps.album.update).toHaveBeenNthCalledWith(
          2,
          secondAlbum.id,
          { id: secondAlbum.id, updatedAt: expect.any(Date), albumThumbnailAssetId: ids[0] },
          owner.id,
        );
      }
      {
        expect(deps.album.addAssetIdsToAlbums).toHaveBeenCalledWith([
          ...ids.map((assetId) => ({ albumId: firstAlbum.id, assetId })),
          ...ids.map((assetId) => ({ albumId: secondAlbum.id, assetId })),
        ]);
      }
      expect(deps.album.recordUse).toHaveBeenCalledWith(owner.id, [firstAlbum.id, secondAlbum.id]);
    }
    it('retains existing cover thumbnails across all updated albums', runCase_140);
    async function runCase_140() {
      const deps = mocks;
      const existingCover = AssetFactory.create();
      const firstAlbum = AlbumFactory.from({ albumThumbnailAssetId: existingCover.id }).build();
      const owner = ownerOf(firstAlbum);
      const secondAlbum = AlbumFactory.from({ albumThumbnailAssetId: existingCover.id }).build();
      const ids = [AssetFactory.create().id, AssetFactory.create().id, AssetFactory.create().id];
      deps.access.album.checkOwnerAccess.mockResolvedValueOnce(new Set([firstAlbum.id, secondAlbum.id]));
      deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set(ids));
      deps.album.getById.mockResolvedValueOnce(getForAlbum(firstAlbum)).mockResolvedValueOnce(getForAlbum(secondAlbum));
      deps.album.getAssetIds.mockResolvedValueOnce(new Set()).mockResolvedValueOnce(new Set());
      {
        await expect(
          sut.addAssetsToAlbums(AuthFactory.create(owner), {
            albumIds: [firstAlbum.id, secondAlbum.id],
            assetIds: ids,
          }),
        ).resolves.toEqual({ success: true, error: undefined });
      }
      expect(deps.album.update).toHaveBeenCalledTimes(2);
      for (const [callIdx, target] of [firstAlbum, secondAlbum].entries()) {
        expect(deps.album.update).toHaveBeenNthCalledWith(
          callIdx + 1,
          target.id,
          { id: target.id, updatedAt: expect.any(Date), albumThumbnailAssetId: existingCover.id },
          owner.id,
        );
      }
      {
        expect(deps.album.addAssetIdsToAlbums).toHaveBeenCalledWith([
          ...ids.map((assetId) => ({ albumId: firstAlbum.id, assetId })),
          ...ids.map((assetId) => ({ albumId: secondAlbum.id, assetId })),
        ]);
      }
    }
    it('lets a shared editor add assets to multiple albums and emits AlbumUpdate for each owner', runCase_143);
    async function runCase_143() {
      const deps = mocks;
      const editor = UserFactory.create();
      const firstAlbum = AlbumFactory.from().albumUser({ userId: editor.id, role: AlbumUserRole.Editor }).build();
      const firstOwner = ownerOf(firstAlbum);
      const secondAlbum = AlbumFactory.from().albumUser({ userId: editor.id, role: AlbumUserRole.Editor }).build();
      const secondOwner = ownerOf(secondAlbum);
      const ids = [AssetFactory.create().id, AssetFactory.create().id, AssetFactory.create().id];
      deps.access.album.checkSharedAlbumAccess.mockResolvedValueOnce(new Set([firstAlbum.id, secondAlbum.id]));
      deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set(ids));
      deps.album.getById.mockResolvedValueOnce(getForAlbum(firstAlbum)).mockResolvedValueOnce(getForAlbum(secondAlbum));
      deps.album.getAssetIds.mockResolvedValueOnce(new Set()).mockResolvedValueOnce(new Set());
      {
        await expect(
          sut.addAssetsToAlbums(AuthFactory.create(editor), {
            albumIds: [firstAlbum.id, secondAlbum.id],
            assetIds: ids,
          }),
        ).resolves.toEqual({ success: true, error: undefined });
      }
      expect(deps.album.update).toHaveBeenCalledTimes(2);
      {
        expect(deps.album.addAssetIdsToAlbums).toHaveBeenCalledWith([
          ...ids.map((assetId) => ({ albumId: firstAlbum.id, assetId })),
          ...ids.map((assetId) => ({ albumId: secondAlbum.id, assetId })),
        ]);
      }
      {
        expect(deps.event.emit).toHaveBeenCalledWith('AlbumUpdate', {
          id: firstAlbum.id,
          userIds: firstAlbum.albumUsers.map(({ user }) => user.id),
          recipientIds: [firstOwner.id],
          senderId: editor.id,
          senderName: editor.name,
        });
      }
      {
        expect(deps.event.emit).toHaveBeenCalledWith('AlbumUpdate', {
          id: secondAlbum.id,
          userIds: secondAlbum.albumUsers.map(({ user }) => user.id),
          recipientIds: [secondOwner.id],
          senderId: editor.id,
          senderName: editor.name,
        });
      }
    }
    it('returns NO_PERMISSION when a viewer attempts multi-album insertion', runCase_144);
    async function runCase_144() {
      const deps = mocks;
      const viewer = UserFactory.create();
      const firstAlbum = AlbumFactory.from().albumUser({ userId: viewer.id, role: AlbumUserRole.Viewer }).build();
      const secondAlbum = AlbumFactory.from().albumUser({ userId: viewer.id, role: AlbumUserRole.Viewer }).build();
      const ids = [AssetFactory.create().id, AssetFactory.create().id, AssetFactory.create().id];
      deps.access.album.checkSharedAlbumAccess.mockResolvedValueOnce(new Set()).mockResolvedValueOnce(new Set());
      deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set(ids));
      deps.album.getById.mockResolvedValueOnce(getForAlbum(firstAlbum)).mockResolvedValueOnce(getForAlbum(secondAlbum));
      deps.album.getAssetIds.mockResolvedValueOnce(new Set()).mockResolvedValueOnce(new Set());
      {
        await expect(
          sut.addAssetsToAlbums(AuthFactory.create(viewer), {
            albumIds: [firstAlbum.id, secondAlbum.id],
            assetIds: ids,
          }),
        ).resolves.toEqual({ success: false, error: BulkIdErrorReason.NO_PERMISSION });
      }
      expect(deps.album.update).not.toHaveBeenCalled();
    }
    it('skips albums that already contain all assets while updating the remaining album', runCase_145);
    async function runCase_145() {
      const deps = mocks;
      const ids = [AssetFactory.create().id, AssetFactory.create().id, AssetFactory.create().id];
      const fullAlbum = AlbumFactory.create();
      const owner = ownerOf(fullAlbum);
      const emptyAlbum = AlbumFactory.create();
      deps.access.album.checkOwnerAccess.mockResolvedValueOnce(new Set([fullAlbum.id, emptyAlbum.id]));
      deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set(ids));
      deps.album.getAssetIds.mockResolvedValueOnce(new Set(ids)).mockResolvedValueOnce(new Set());
      deps.album.getById.mockResolvedValueOnce(getForAlbum(fullAlbum)).mockResolvedValueOnce(getForAlbum(emptyAlbum));
      {
        await expect(
          sut.addAssetsToAlbums(AuthFactory.create(owner), { albumIds: [fullAlbum.id, emptyAlbum.id], assetIds: ids }),
        ).resolves.toEqual({ success: true, error: undefined });
      }
      {
        expect(deps.album.update).toHaveBeenCalledExactlyOnceWith(
          emptyAlbum.id,
          { id: emptyAlbum.id, updatedAt: expect.any(Date), albumThumbnailAssetId: ids[0] },
          owner.id,
        );
      }
      {
        expect(deps.album.addAssetIdsToAlbums).toHaveBeenCalledWith(
          ids.map((assetId) => ({ albumId: emptyAlbum.id, assetId })),
        );
      }
    }
    it('returns DUPLICATE when every target album already holds every requested asset', runCase_146);
    async function runCase_146() {
      const deps = mocks;
      const ids = [AssetFactory.create().id, AssetFactory.create().id, AssetFactory.create().id];
      const firstAlbum = AlbumFactory.create();
      const owner = ownerOf(firstAlbum);
      const secondAlbum = AlbumFactory.create();
      deps.access.album.checkOwnerAccess.mockResolvedValueOnce(new Set([firstAlbum.id, secondAlbum.id]));
      deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set(ids));
      deps.album.getById.mockResolvedValueOnce(getForAlbum(firstAlbum)).mockResolvedValueOnce(getForAlbum(secondAlbum));
      deps.album.getAssetIds.mockResolvedValue(new Set(ids));
      {
        await expect(
          sut.addAssetsToAlbums(AuthFactory.create(owner), {
            albumIds: [firstAlbum.id, secondAlbum.id],
            assetIds: ids,
          }),
        ).resolves.toEqual({ success: false, error: BulkIdErrorReason.DUPLICATE });
      }
      expect(deps.album.update).not.toHaveBeenCalled();
      expect(deps.album.getAssetIds).toHaveBeenCalledWith(firstAlbum.id, ids);
      expect(deps.album.getAssetIds).toHaveBeenCalledWith(secondAlbum.id, ids);
      expect(deps.album.addAssetIdsToAlbums).toHaveBeenCalledWith([]);
    }
    it('returns NO_PERMISSION when caller lacks read rights on requested assets', runCase_147);
    async function runCase_147() {
      const deps = mocks;
      const otherOwner = UserFactory.create();
      const firstAlbum = AlbumFactory.create();
      const owner = ownerOf(firstAlbum);
      const secondAlbum = AlbumFactory.create();
      const ids = makeValue(() => [
        AssetFactory.create({ ownerId: otherOwner.id }).id,
        AssetFactory.create({ ownerId: otherOwner.id }).id,
        AssetFactory.create({ ownerId: otherOwner.id }).id,
      ]);
      deps.access.album.checkSharedAlbumAccess
        .mockResolvedValueOnce(new Set([firstAlbum.id]))
        .mockResolvedValueOnce(new Set([secondAlbum.id]));
      deps.album.getById.mockResolvedValueOnce(getForAlbum(firstAlbum)).mockResolvedValueOnce(getForAlbum(secondAlbum));
      deps.album.getAssetIds.mockResolvedValueOnce(new Set()).mockResolvedValueOnce(new Set());
      {
        await expect(
          sut.addAssetsToAlbums(AuthFactory.create(owner), {
            albumIds: [firstAlbum.id, secondAlbum.id],
            assetIds: ids,
          }),
        ).resolves.toEqual({ success: false, error: BulkIdErrorReason.NO_PERMISSION });
      }
      expect(deps.album.update).not.toHaveBeenCalled();
      expect(deps.album.addAssetIdsToAlbums).not.toHaveBeenCalled();
      expect(deps.access.asset.checkOwnerAccess).toHaveBeenCalledWith(owner.id, new Set(ids), false);
    }
    it('returns NO_PERMISSION when an authenticated user lacks access to the target albums', runCase_148);
    async function runCase_148() {
      const deps = mocks;
      const stranger = UserFactory.create();
      const firstAlbum = AlbumFactory.create();
      const secondAlbum = AlbumFactory.create();
      const ids = [AssetFactory.create().id, AssetFactory.create().id, AssetFactory.create().id];
      deps.album.getById.mockResolvedValueOnce(getForAlbum(firstAlbum)).mockResolvedValueOnce(getForAlbum(secondAlbum));
      {
        await expect(
          sut.addAssetsToAlbums(AuthFactory.create(stranger), {
            albumIds: [firstAlbum.id, secondAlbum.id],
            assetIds: ids,
          }),
        ).resolves.toEqual({ success: false, error: BulkIdErrorReason.NO_PERMISSION });
      }
      expect(deps.album.update).not.toHaveBeenCalled();
      expect(deps.album.addAssetIdsToAlbums).not.toHaveBeenCalled();
      expect(deps.access.album.checkOwnerAccess).toHaveBeenCalled();
      expect(deps.access.album.checkSharedAlbumAccess).toHaveBeenCalled();
    }
    it('returns NO_PERMISSION when a shared link lacks access to the target albums', runCase_149);
    async function runCase_149() {
      const deps = mocks;
      const firstAlbum = AlbumFactory.create();
      const secondAlbum = AlbumFactory.create();
      const ids = [AssetFactory.create().id, AssetFactory.create().id, AssetFactory.create().id];
      deps.album.getById.mockResolvedValueOnce(getForAlbum(firstAlbum)).mockResolvedValueOnce(getForAlbum(secondAlbum));
      {
        await expect(
          sut.addAssetsToAlbums(AuthFactory.from().sharedLink({ allowUpload: true }).build(), {
            albumIds: [firstAlbum.id, secondAlbum.id],
            assetIds: ids,
          }),
        ).resolves.toEqual({ success: false, error: BulkIdErrorReason.NO_PERMISSION });
      }
      expect(deps.access.album.checkSharedLinkAccess).toHaveBeenCalled();
    }
  }
  describe('removing assets from an album (removeAssets)', runMovedSuite_50);
  function runMovedSuite_50() {
    it('lets the owner remove an asset from their album', runCase_150);
    async function runCase_150() {
      const deps = mocks;
      const item = AssetFactory.create();
      const target = AlbumFactory.create();
      const owner = ownerOf(target);
      deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([target.id]));
      deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set([item.id]));
      deps.album.getById.mockResolvedValue(getForAlbum(target));
      deps.album.getAssetIds.mockResolvedValue(new Set([item.id]));
      {
        await expect(sut.removeAssets(AuthFactory.create(owner), target.id, { ids: [item.id] })).resolves.toEqual([
          { success: true, id: item.id },
        ]);
      }
      expect(deps.album.removeAssetIds).toHaveBeenCalledWith(target.id, [item.id]);
    }
    it('reports NOT_FOUND for assets absent from the album', runCase_151);
    async function runCase_151() {
      const deps = mocks;
      const absent = AssetFactory.create();
      const target = AlbumFactory.create();
      const owner = ownerOf(target);
      deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([target.id]));
      deps.album.getById.mockResolvedValue(getForAlbum(target));
      deps.album.getAssetIds.mockResolvedValue(new Set());
      {
        await expect(sut.removeAssets(AuthFactory.create(owner), target.id, { ids: [absent.id] })).resolves.toEqual([
          { success: false, id: absent.id, error: BulkIdErrorReason.NOT_FOUND },
        ]);
      }
      expect(deps.album.update).not.toHaveBeenCalled();
    }
    it('lets the owner remove the last remaining asset from an album', runCase_152);
    async function runCase_152() {
      const deps = mocks;
      const lastItem = AssetFactory.create();
      const target = AlbumFactory.create();
      const owner = ownerOf(target);
      deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([target.id]));
      deps.album.getById.mockResolvedValue(getForAlbum(target));
      deps.album.getAssetIds.mockResolvedValue(new Set([lastItem.id]));
      {
        await expect(sut.removeAssets(AuthFactory.create(owner), target.id, { ids: [lastItem.id] })).resolves.toEqual([
          { success: true, id: lastItem.id },
        ]);
      }
    }
    it('recomputes the album thumbnail when the current cover asset is removed', runCase_153);
    async function runCase_153() {
      const deps = mocks;
      const [coverItem, remainingItem] = [AssetFactory.create(), AssetFactory.create()];
      const target = AlbumFactory.from({ albumThumbnailAssetId: coverItem.id }).build();
      const owner = ownerOf(target);
      deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([target.id]));
      deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set([coverItem.id]));
      deps.album.getById.mockResolvedValue(getForAlbum(target));
      deps.album.getAssetIds.mockResolvedValue(new Set([coverItem.id, remainingItem.id]));
      {
        await expect(sut.removeAssets(AuthFactory.create(owner), target.id, { ids: [coverItem.id] })).resolves.toEqual([
          { success: true, id: coverItem.id },
        ]);
      }
      expect(deps.album.updateThumbnails).toHaveBeenCalledWith([target.id]);
    }
  }
  describe('adding assets to an album (addAssets)', runMovedSuite_34);
  function runMovedSuite_34() {
    it('reports the back of a print as not addable and writes nothing (FL-967)', runCase_87);

    {
      {
        it.each(['add', 'remove', 'bulk-add'] as const)(
          'keeps %s membership writes behind origin edit admission',
          async (action) => {
            const asset = AssetFactory.create();
            const album = AlbumFactory.from({ albumThumbnailAssetId: asset.id }).build();
            const owner = ownerOf(album);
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
      }
    }
    it('locks what the add put in a locked album, reading the lock after the write', runCase_64);
    it('records the album as used lately by the person who added (FL-1814)', runCase_65);
    it('records nothing when nothing was added (FL-1814)', runCase_20);
    async function runCase_20() {
      const deps = mocks;
      const owner = UserFactory.create();
      const album = AlbumFactory.from().owner(owner).build();
      const asset = AssetFactory.create({ ownerId: owner.id });
      deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      deps.album.getById.mockResolvedValue(getForAlbum(album));
      deps.album.getAssetIds.mockResolvedValueOnce(new Set([asset.id]));
      await sut.addAssets(AuthFactory.create(owner), album.id, { ids: [asset.id] });
      expect(deps.album.recordUse).not.toHaveBeenCalled();
    }
    {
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
    }
    it('still finishes the add when recording "Used lately" fails (FL-1814)', runCase_76);
    {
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
    }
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
    it('does not lock items added to an unlocked album', runCase_77);
    async function runCase_77() {
      const deps = mocks;
      const owner = UserFactory.create();
      const album = AlbumFactory.from().owner(owner).build();
      const asset = AssetFactory.create({ ownerId: owner.id });
      deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      deps.album.getById.mockResolvedValue(getForAlbum(album));
      deps.album.getAssetIds.mockResolvedValueOnce(new Set());
      await sut.addAssets(AuthFactory.create(owner), album.id, { ids: [asset.id] });
      expect(deps.asset.lock).not.toHaveBeenCalled();
    }
    describe('connected apps (FL-1422)', () => {
      const asApp = makeValue(() => (owner: ReturnType<typeof UserFactory.create>): AuthDto => ({
        ...AuthFactory.create(owner),
        oauthApp: {
          clientId: 'client',
          clientName: 'Test app',
          grantId: 'grant',
          scopes: ['albums:write'],
          resource: null,
        },
      }));
      {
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
      }
      {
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
      }
      {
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
      }
      {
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
      }
    });
    it('tells partner copies about the lock even when the follow-up after it fails', runCase_21);
    it('still runs the post-lock follow-up when telling partner copies fails', runCase_66);
    it('locks a very large album in batches', runCase_22);
    async function runCase_22() {
      const deps = mocks;
      const owner = UserFactory.create();
      const album = AlbumFactory.from().owner(owner).build();
      deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      deps.album.getById.mockResolvedValue(getForAlbum(album));
      deps.album.update.mockResolvedValue(getForAlbum(album));
      {
        deps.album.getUnlockedItemsInLockedAlbums.mockResolvedValue(
          Array.from({ length: 20_001 }, (_, i) => ({ assetId: `a${i}`, ownerId: owner.id })),
        );
      }
      deps.asset.findLockGroupIds.mockResolvedValue([]);
      deps.asset.lock.mockResolvedValue([]);
      await sut.update(AuthFactory.create(owner), album.id, { isLocked: true });
      expect(deps.asset.lock.mock.calls.map(([ids]) => ids.length)).toEqual([10_000, 10_000, 1]);
    }
    it('looks up very large adds in chunks', runCase_23);
    async function runCase_23() {
      const deps = mocks;
      const ids = Array.from({ length: 20_001 }, (_, i) => `a${i}`);
      await (sut as any).lockAlbumItems({ albumId: 'album-1', assetIds: ids });
      const calls = deps.album.getUnlockedItemsInLockedAlbums.mock.calls.map(([filter]) => filter?.assetIds?.length);
      expect(calls).toEqual([10_000, 10_000, 1]);
    }
    it("still locks other owners' items when one owner's lock fails, then reports the failure", runCase_24);
    it('the hourly sweep pages past a batch that fails to lock and reports the failure after', runCase_25);
    it('the hourly sweep locks stray items in locked albums, per owner, until none are left', runCase_26);
    async function runCase_26() {
      const deps = mocks;
      const batch = Array.from({ length: 1000 }, (_, i) => ({ assetId: `a${i}`, ownerId: i % 2 ? 'u1' : 'u2' }));
      deps.album.getUnlockedItemsInLockedAlbums
        .mockResolvedValueOnce(batch)
        .mockResolvedValueOnce([{ assetId: 'last', ownerId: 'u1' }]);
      deps.asset.findLockGroupIds.mockResolvedValue([]);
      deps.asset.lock.mockResolvedValue([]);
      await sut.lockStrayAlbumItems();
      expect(deps.album.getUnlockedItemsInLockedAlbums).toHaveBeenCalledTimes(2);
      expect(deps.album.getUnlockedItemsInLockedAlbums).toHaveBeenCalledWith({ afterAssetId: undefined, limit: 1000 });
      expect(deps.asset.lock).toHaveBeenCalledTimes(3);
      expect(deps.asset.lock).toHaveBeenLastCalledWith(['last'], AssetLockReason.Marked, 'u1');
    }
  }

  describe('removing members (removeUser)', runMovedSuite_20);
  function runMovedSuite_20() {
    it('ends the links a removed member made to the album (FL-1767)', runCase_5);
    it('tells someone without share rights nothing about who is in the album', runCase_6);
    async function runCase_6() {
      const deps = mocks;
      const stranger = UserFactory.create();
      const member = UserFactory.create();
      const album = AlbumFactory.from().albumUser({ userId: member.id }).build();
      deps.album.getById.mockResolvedValue(getForAlbum(album));
      {
        await expect(sut.removeUser(AuthFactory.create(stranger), album.id, member.id)).rejects.toBeInstanceOf(
          BadRequestException,
        );
      }
      expect(deps.album.getById).not.toHaveBeenCalled();
      expect(deps.albumUser.delete).not.toHaveBeenCalled();
    }
    it('lets the last member leave: the album stays with its owner and everyone is told (FL-53)', runCase_115);
    async function runCase_115() {
      const deps = mocks;
      const member = UserFactory.create();
      const album = AlbumFactory.from().albumUser({ userId: member.id }).build();
      const owner = ownerOf(album);
      deps.album.getById.mockResolvedValue(getForAlbum(album));
      deps.albumUser.delete.mockResolvedValue([]);
      await sut.removeUser(AuthFactory.create(member), album.id, 'me');
      expect(deps.albumUser.delete).toHaveBeenCalledWith({ albumId: album.id, userId: member.id });
      // Leaving never deletes the album or its items.
      expect(deps.album.delete).not.toHaveBeenCalled();
      const payload = { albumId: album.id, userId: member.id, role: null };
      expect(deps.websocket.clientSend).toHaveBeenCalledWith('AlbumUserUpdateV1', member.id, payload);
      expect(deps.websocket.clientSend).toHaveBeenCalledWith('AlbumUserUpdateV1', owner.id, payload);
    }
  }
  describe('updating member roles (updateUser)', runMovedSuite_21);
  function runMovedSuite_21() {
    it('refuses somebody who is not a member, and tells nobody', runCase_7);
    it('never makes a member an owner: an album changes hands only through transfer', runCase_104);
    it("refuses an editor changing anyone's role (FL-1767)", runCase_105);
    it("refuses to change the owner's role, whatever order the members load in", runCase_8);
    it('tells the downgraded member and the album at once, so open pages drop controls (FL-53)', runCase_9);
    it('turns the share of the sub-albums off without announcing a role change (FL-2068)', runCase_106);
    async function runCase_106() {
      const deps = mocks;
      const user = makeValue(() => UserFactory.create());
      const album = AlbumFactory.from().albumUser({ userId: user.id, role: AlbumUserRole.Viewer }).build();
      const owner = ownerOf(album);
      const childId = newUuid();
      deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      deps.album.getById.mockResolvedValue(getForAlbum(album));
      deps.albumUser.update.mockResolvedValue([{ albumId: childId, userId: user.id, role: null }]);
      await sut.updateUser(AuthFactory.create(owner), album.id, user.id, {
        role: AlbumUserRole.Viewer,
        includeSubAlbums: false,
      });
      {
        expect(deps.albumUser.update).toHaveBeenCalledWith(
          { albumId: album.id, userId: user.id },
          { role: AlbumUserRole.Viewer, includeSubAlbums: false },
        );
      }
      // access to the sub-album ended, so work done through it stops too
      {
        expect(deps.event.emit).toHaveBeenCalledExactlyOnceWith('AlbumUserRemove', {
          albumId: childId,
          userId: user.id,
          removedById: owner.id,
          viaParent: true,
        });
      }
    }
    it('tells the member by push that their access changed (FL-228)', runCase_116);
  }
  describe('connected apps and Locked albums (FL-1791)', runMovedSuite_26);
  function runMovedSuite_26() {
    it('never tells a connected app a Locked album exists, in the rail or in the stats', runCase_93);
    async function runCase_93() {
      const deps = mocks;
      const auth = { ...AuthFactory.create(), oauthApp: { id: newUuid() } } as unknown as AuthDto;
      const [open, locked] = [newUuid(), newUuid()];
      const row = makeValue(() => (id: string, isLocked: boolean, parentId: string | null = null) => ({
        id,
        albumName: 'Album',
        parentId,
        kind: AlbumKind.Album,
        icon: null,
        color: null,
        sortOrder: null,
        isLocked,
        updatedAt: new Date(),
        role: AlbumUserRole.Owner,
        shared: false,
      }));
      deps.album.getRail.mockResolvedValue([row(locked, true), row(open, false, locked)]);
      deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([open, locked]));
      deps.albumSummary.getByIds.mockResolvedValue([storedRow(open, 2), storedRow(locked, 9)]);
      const rail = await sut.getRail(auth);
      expect(rail.albums).toEqual([expect.objectContaining({ id: open, parentId: null })]);
      expect(JSON.stringify(rail)).not.toContain(locked);
      const stats = await sut.getStats(auth, { albumIds: [open, locked] });
      expect(stats.albums.map(({ id }) => id)).toEqual([open]);
      // the person themself still sees both
      const own = await sut.getStats(AuthFactory.create(auth.user), { albumIds: [open, locked] });
      expect(own.albums.map(({ id }) => id)).toEqual([open, locked]);
    }
  }
  describe('folders in this album (FL-1838)', runMovedSuite_38);
  function runMovedSuite_38() {
    const albumId = newUuid();
    const libraryId = newUuid();
    const link = makeValue(() => (overrides: Record<string, unknown> = {}) => ({
      id: newUuid(),
      albumId,
      libraryId,
      folderPath: '/photos/2026-11-19 - Event',
      displayChoices: null,
      libraryName: 'Family photos',
      libraryOwnerId: authStub.admin.user.id,
      libraryDisplay: null,
      ...overrides,
    }));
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
    beforeEach(runHook_1);
    function runHook_1() {
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([albumId]));
      mocks.album.getFolderAlbumItems.mockResolvedValue(items);
      mocks.album.getFolderVersionRows.mockResolvedValue([]);
      mocks.album.getFolderAlbumChildren.mockResolvedValue([]);
      mocks.library.get.mockResolvedValue({ id: libraryId, folderAlbumOptions: { shape: 'events' } } as never);
    }

    registerCases([
      [
        'lists no folders to choose from when every folder is its own album',
        async () => {
          mocks.album.getFolderAlbumLink.mockResolvedValue(link());
          mocks.library.get.mockResolvedValue({ id: libraryId, folderAlbumOptions: null } as never);
          await expect(sut.getFolders(authStub.admin, albumId)).resolves.toMatchObject({ folders: [], canEdit: false });
        },
      ],
    ]);
    registerCases([
      [
        "shows FL-1837's albums inside as albums inside, and lets one come back into the album",
        async () => {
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
          expect(mocks.job.queue).toHaveBeenCalledWith({
            name: JobName.LibraryFolderAlbumSync,
            data: { id: libraryId },
          });
        },
      ],
    ]);
    it('leaves out an album inside that the viewer may not open', runCase_162);
    async function runCase_162() {
      const deps = mocks;
      const saved = link();
      deps.album.getFolderAlbumLink.mockResolvedValue(saved);
      {
        deps.album.getFolderAlbumChildren.mockResolvedValue([
          { albumId: newUuid(), folderPath: `${saved.folderPath}/Edits`, coverAssetId: null, count: 4 },
        ]);
      }
      const result = await sut.getFolders(authStub.admin, albumId);
      expect(result.albums).toEqual([]);
      expect(result.folders.map(({ name }) => name)).not.toContain('Edits');
    }
    it('tells a connected app none of the albums inside, as one of them may be Locked', runCase_163);
    async function runCase_163() {
      const deps = mocks;
      const saved = link();
      deps.access.album.checkOwnerAccess.mockImplementation((_userId, ids) => Promise.resolve(new Set(ids)));
      deps.album.getFolderAlbumLink.mockResolvedValue(saved);
      {
        deps.album.getFolderAlbumChildren.mockResolvedValue([
          { albumId: newUuid(), folderPath: `${saved.folderPath}/Edits`, coverAssetId: null, count: 4 },
        ]);
      }
      const app = { ...authStub.admin, oauthApp: { id: 'app' } } as never;
      await expect(sut.getFolders(app, albumId)).resolves.toMatchObject({ albums: [] });
    }
    it('substitutes a Locked child folder cover for an owner without the PIN and for shared members', runCase_164);
    async function runCase_164() {
      const deps = mocks;
      const saved = link();
      const childAlbumId = newUuid();
      const lockedCoverId = newUuid();
      const safeCoverId = newUuid();
      deps.access.album.checkOwnerAccess.mockImplementation((_userId, ids) => Promise.resolve(new Set(ids)));
      deps.access.album.checkSharedAlbumAccess.mockImplementation((_userId, ids) => Promise.resolve(new Set(ids)));
      deps.album.getFolderAlbumLink.mockResolvedValue(saved);
      {
        deps.album.getFolderAlbumChildren.mockResolvedValue([
          { albumId: childAlbumId, folderPath: `${saved.folderPath}/Private`, coverAssetId: lockedCoverId, count: 6 },
        ]);
      }
      deps.asset.getLockedAssetOwners.mockResolvedValue(new Map([[lockedCoverId, authStub.admin.user.id]]));
      deps.album.getSharedViewerCovers.mockResolvedValue(new Map([[childAlbumId, safeCoverId]]));
      // Without the PIN the owner gets the safe substitute too (FL-2513)
      const lockedOwnerResult = await sut.getFolders(authStub.admin, albumId);
      expect(lockedOwnerResult.albums[0].coverAssetId).toBe(safeCoverId);
      // Elevated owner sees their own locked cover
      const unlockedOwnerResult = await sut.getFolders(
        { ...authStub.admin, session: { ...authStub.admin.session!, hasElevatedPermission: true } },
        albumId,
      );
      expect(unlockedOwnerResult.albums[0].coverAssetId).toBe(lockedCoverId);
      // Shared viewer gets the safe substitute
      const sharedMemberResult = await sut.getFolders(authStub.user1, albumId);
      expect(sharedMemberResult.albums[0].coverAssetId).toBe(safeCoverId);
      expect(deps.album.getSharedViewerCovers).toHaveBeenCalledWith(
        [{ albumId: childAlbumId, coverId: lockedCoverId }],
        { viewerUserId: authStub.user1.user.id },
        expect.any(Object),
      );
    }
    it('asks for no sync when no folder gets or loses an album inside', runCase_165);
    async function runCase_165() {
      const deps = mocks;
      deps.album.getFolderAlbumLink.mockResolvedValue(link());
      await sut.updateFolders(authStub.admin, albumId, {
        folders: { RAW: 'section' },
        versions: 'one',
        prefer: [],
      });
      expect(deps.job.queue).not.toHaveBeenCalled();
    }
    it('gives back what a save replaced, and puts it back again (FL-2485)', async () => {
      const raw = { folders: { RAW: 'section' as const }, versions: 'each' as const, prefer: [] };
      const choices = { folders: { RAW: 'with' as const }, versions: 'one' as const, prefer: [] };
      mocks.album.getFolderAlbumsFollowingLibrary.mockResolvedValue([]);
      mocks.album.getFolderAlbumLink.mockResolvedValue(link({ displayChoices: null }));
      await expect(sut.updateFolders(authStub.admin, albumId, choices)).resolves.toMatchObject({
        undo: { choices: null },
      });

      mocks.album.getFolderAlbumLink.mockResolvedValue(link({ displayChoices: raw, libraryDisplay: null }));
      const { undo } = await sut.updateFolders(authStub.admin, albumId, { ...choices, applyToLibrary: true });
      expect(undo).toEqual({ choices: raw, library: { choices: null, subfolders: {} } });

      const saved = link({ displayChoices: null, libraryDisplay: choices });
      mocks.album.getFolderAlbumLink.mockResolvedValue(saved);
      await sut.undoFolders(authStub.admin, albumId, undo!);
      expect(mocks.album.setLibraryFolderChoices).toHaveBeenLastCalledWith(libraryId, null);
      expect(mocks.album.setFolderAlbumChoices).toHaveBeenLastCalledWith(saved.id, raw);
    });
    it('lets only the library owner undo folder choices (FL-2485)', async () => {
      mocks.album.getFolderAlbumLink.mockResolvedValue(link({ libraryOwnerId: newUuid() }));
      await expect(sut.undoFolders(authStub.admin, albumId, { choices: null })).rejects.toThrow(ForbiddenException);
      expect(mocks.album.setFolderAlbumChoices).not.toHaveBeenCalled();
    });
    it('lists the folders with the photographer defaults and works the versions out', runCase_166);
    async function runCase_166() {
      const deps = mocks;
      deps.album.getFolderAlbumLink.mockResolvedValue(link());
      const result = await sut.getFolders(authStub.admin, albumId);
      expect(result.folders).toEqual([
        { name: 'Original', photos: 2, videos: 0, display: 'with' },
        { name: 'RAW', photos: 1, videos: 0, display: 'hidden' },
        { name: 'Video', photos: 0, videos: 1, display: 'section' },
      ]);
      {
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
      }
      {
        expect(deps.album.replaceFolderVersions).toHaveBeenCalledWith(albumId, [
          { assetId: 'raw-1', frontAssetId: 'orig-1', matchedBy: 'name' },
          { assetId: 'orig-1', frontAssetId: 'orig-1', matchedBy: 'name' },
        ]);
      }
    }
    it('does not write versions that have not changed', runCase_167);
    async function runCase_167() {
      const deps = mocks;
      deps.album.getFolderAlbumLink.mockResolvedValue(link());
      {
        deps.album.getFolderVersionRows.mockResolvedValue([
          { assetId: 'orig-1', frontAssetId: 'orig-1', matchedBy: 'name' },
          { assetId: 'raw-1', frontAssetId: 'orig-1', matchedBy: 'name' },
        ]);
      }
      await expect(sut.getFolders(authStub.admin, albumId)).resolves.toMatchObject({ versionsChanged: false });
      expect(deps.album.replaceFolderVersions).not.toHaveBeenCalled();
    }
    it('tells someone else the choices but not the folder', runCase_168);
    async function runCase_168() {
      const deps = mocks;
      deps.album.getFolderAlbumLink.mockResolvedValue(link({ libraryOwnerId: newUuid() }));
      const result = await sut.getFolders(authStub.admin, albumId);
      expect(result.canEdit).toBe(false);
      expect(result.folderPath).toBeUndefined();
      expect(result.libraryName).toBeUndefined();
    }
    it(
      'FL-1841: lists only what this viewer may see (the query decides: Locked, hidden content, others rules)',
      runCase_169,
    );
    async function runCase_169() {
      const deps = mocks;
      deps.album.getFolderAlbumLink.mockResolvedValue(link());
      {
        deps.album.getFolderAlbumItems.mockResolvedValue([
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
      }
      const result = await sut.getFolders(authStub.admin, albumId);
      expect(result.folders.find(({ name }) => name === 'Original')?.photos).toBe(2);
    }
    it('FL-1841: puts in front the first version this viewer may see', runCase_170);
    async function runCase_170() {
      const deps = mocks;
      deps.album.getFolderAlbumLink.mockResolvedValue(link());
      {
        deps.album.getFolderVersions.mockResolvedValue([
          { id: 'orig-1', originalFileName: 'IMG_1.JPG', folder: 'Original', matchedBy: 'name', isCandidate: true },
          { id: 'raw-1', originalFileName: 'IMG_1.CR3', folder: 'RAW', matchedBy: 'name', isCandidate: false },
        ]);
      }
      await expect(sut.getVersions(authStub.admin, albumId, { assetId: 'raw-1' })).resolves.toEqual({
        versions: [
          { id: 'orig-1', originalFileName: 'IMG_1.JPG', folder: 'Original', matchedBy: 'name', isFront: true },
          { id: 'raw-1', originalFileName: 'IMG_1.CR3', folder: 'RAW', matchedBy: 'name', isFront: false },
        ],
      });
      expect(deps.album.getFolderVersions).toHaveBeenCalledWith(
        albumId,
        'raw-1',
        expect.objectContaining({ exclude: expect.arrayContaining(['raw']), prefer: ['edits', 'original', 'raw'] }),
        expect.any(Object),
      );
    }
    it('refuses an album not made from a folder', runCase_171);
    async function runCase_171() {
      const deps = mocks;
      deps.album.getFolderAlbumLink.mockResolvedValue(undefined);
      await expect(sut.getFolders(authStub.admin, albumId)).rejects.toBeInstanceOf(BadRequestException);
    }
    registerCases([
      [
        "saves the album's own choice",
        async () => {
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
        },
      ],
    ]);
    it("makes them the library's choice for every album without one of its own", runCase_38);
    async function runCase_38() {
      const deps = mocks;
      const saved = link();
      const otherAlbumId = newUuid();
      deps.album.getFolderAlbumLink.mockResolvedValue(saved);
      deps.album.getFolderAlbumsFollowingLibrary.mockResolvedValue([
        { albumId, folderPath: saved.folderPath },
        { albumId: otherAlbumId, folderPath: '/photos/2026-11-20 - Other' },
      ]);
      const choices = { folders: { Edits: 'section' as const }, versions: 'one' as const, prefer: ['Edits'] };
      await sut.updateFolders(authStub.admin, albumId, { ...choices, applyToLibrary: true });
      expect(deps.album.setLibraryFolderChoices).toHaveBeenCalledWith(libraryId, choices);
      expect(deps.album.setFolderAlbumChoices).toHaveBeenCalledWith(saved.id, null);
      expect(deps.library.update).toHaveBeenCalledWith(
        libraryId,
        expect.objectContaining({ folderAlbumOptions: expect.objectContaining({ subfolders: { edits: 'join' } }) }),
      );
      expect(deps.job.queue).toHaveBeenCalledWith({
        name: JobName.LibraryFolderAlbumSync,
        data: { id: libraryId },
      });
      expect(deps.album.getFolderAlbumItems).toHaveBeenCalledWith(otherAlbumId, '/photos/2026-11-20 - Other');
      expect(deps.event.emit).toHaveBeenCalledWith('AlbumUpdate', expect.objectContaining({ id: otherAlbumId }));
    }
    it("lets only the library's owner change them", runCase_39);
    async function runCase_39() {
      const deps = mocks;
      deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([albumId]));
      deps.album.getFolderAlbumLink.mockResolvedValue(link({ libraryOwnerId: newUuid() }));
      await expect(
        sut.updateFolders(authStub.admin, albumId, { folders: {}, versions: 'one', prefer: [] }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(deps.album.setFolderAlbumChoices).not.toHaveBeenCalled();
    }
  }
  describe('listing albums (getAll)', runMovedSuite_40);
  function runMovedSuite_40() {
    registerCases([
      [
        'lists both owned and shared albums for the caller',
        async () => {
          const ownedAlbum = AlbumFactory.from().albumUser().build();
          const owner = ownerOf(ownedAlbum);
          const secondaryAlbum = AlbumFactory.from().owner(owner).albumUser().build();
          mocks.album.getAll.mockResolvedValue([getForAlbum(ownedAlbum), getForAlbum(secondaryAlbum)]);
          mocks.album.getMetadataForIds.mockResolvedValue([
            blankAlbumMeta(ownedAlbum.id),
            blankAlbumMeta(secondaryAlbum.id),
          ]);
          const albums = await sut.getAll(AuthFactory.create(owner), {});
          expect(albums.map((item) => item.id)).toEqual([ownedAlbum.id, secondaryAlbum.id]);
          expect(mocks.album.getAll).toHaveBeenCalledWith(owner.id, {
            libraryScope: LibraryScope.Personal,
            isOwned: undefined,
            isShared: undefined,
          });
        },
      ],
    ]);
    it('filters albums containing a specific assetId', runCase_40);
    async function runCase_40() {
      const deps = mocks;
      const containingAlbum = AlbumFactory.from()
        .owner({ isAdmin: true })
        .albumUser()
        .asset({}, (builder) => builder.exif())
        .asset({}, (builder) => builder.exif())
        .build();
      const owner = ownerOf(containingAlbum);
      deps.album.getByAssetId.mockResolvedValue([getForAlbum(containingAlbum)]);
      deps.album.getMetadataForIds.mockResolvedValue([singleAssetAlbumMeta(containingAlbum.id)]);
      const albums = await sut.getAll(AuthFactory.create(owner), { assetId: containingAlbum.assets[0].id });
      expect(albums.map((item) => item.id)).toEqual([containingAlbum.id]);
      expect(deps.album.getByAssetId).toHaveBeenCalledWith(owner.id, containingAlbum.assets[0].id, {
        othersRulesViewerId: owner.id,
      });
    }
    it.each([
      { label: 'shared albums (isShared=true)', query: { isShared: true }, expectedFilter: { isShared: true } },
      { label: 'private albums (isShared=false)', query: { isShared: false }, expectedFilter: { isShared: false } },
      { label: 'owned albums (isOwned=true)', query: { isOwned: true }, expectedFilter: { isOwned: true } },
      { label: 'shared-with-me albums (isOwned=false)', query: { isOwned: false }, expectedFilter: { isOwned: false } },
      {
        label: 'owned shared-out albums (isOwned=true, isShared=true)',
        query: { isOwned: true, isShared: true },
        expectedFilter: { libraryScope: LibraryScope.Personal, isOwned: true, isShared: true },
      },
    ])('forwards filter flags for $label', async ({ query, expectedFilter }) => {
      const target = AlbumFactory.from().albumUser().build();
      const owner = ownerOf(target);
      mocks.album.getAll.mockResolvedValue([getForAlbum(target)]);
      mocks.album.getMetadataForIds.mockResolvedValue([blankAlbumMeta(target.id)]);
      const albums = await sut.getAll(AuthFactory.create(owner), query);
      expect(albums).toHaveLength(1);
      expect(albums[0].id).toBe(target.id);
      expect(mocks.album.getAll).toHaveBeenCalledWith(owner.id, expect.objectContaining(expectedFilter));
    });
    it('returns an empty list when isOwned=false and isShared=false', runCase_41);
    async function runCase_41() {
      const deps = mocks;
      const target = AlbumFactory.create();
      const owner = ownerOf(target);
      deps.album.getAll.mockResolvedValue([]);
      const albums = await sut.getAll(AuthFactory.create(owner), { isOwned: false, isShared: false });
      expect(albums).toHaveLength(0);
      expect(deps.album.getAll).toHaveBeenCalledWith(owner.id, {
        libraryScope: LibraryScope.Personal,
        isOwned: false,
        isShared: false,
      });
    }
  }
  describe('album updates (update)', runMovedSuite_42);
  function runMovedSuite_42() {
    it('rejects updating a non-existent album', async () => {
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set());
      mocks.album.getById.mockResolvedValue(undefined);
      await expect(sut.update(AuthFactory.create(), 'invalid-id', { albumName: 'Album' })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(mocks.album.update).not.toHaveBeenCalled();
    });
    it('rejects updating an album the caller does not own', async () => {
      const target = AlbumFactory.from().albumUser().build();
      const owner = ownerOf(target);
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set());
      await expect(
        sut.update(AuthFactory.create(owner), target.id, { albumName: 'new album name' }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
    it('rejects setting a thumbnail asset that is not part of the album', async () => {
      const target = AlbumFactory.create();
      const owner = ownerOf(target);
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([target.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(target));
      mocks.album.getAssetIds.mockResolvedValue(new Set());
      mocks.album.getDescendantIds.mockResolvedValue(new Set());

      await expect(
        sut.update(AuthFactory.create(owner), target.id, { albumThumbnailAssetId: 'not-in-album' }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.album.getAssetIds).not.toHaveBeenCalled();
      expect(mocks.album.update).not.toHaveBeenCalled();
    });
    it('permits the owner to rename their album', async () => {
      const target = AlbumFactory.create();
      const owner = ownerOf(target);
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([target.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(target));
      mocks.album.update.mockResolvedValue(getForAlbum(target));

      await sut.update(AuthFactory.create(owner), target.id, { albumName: 'new album name' });

      expect(mocks.album.update).toHaveBeenCalledOnce();
      expect(mocks.album.update).toHaveBeenCalledWith(
        target.id,
        { id: target.id, albumName: 'new album name' },
        owner.id,
      );
    });
  }
  describe('album detail retrieval (get)', runMovedSuite_47);
  function runMovedSuite_47() {
    it('returns an owned shared album with supporter flags populated', async () => {
      const target = AlbumFactory.from().albumUser().build();
      const owner = ownerOf(target);
      mocks.album.getById.mockResolvedValue(getForAlbum(target));
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([target.id]));
      mocks.album.getMetadataForIds.mockResolvedValue([singleAssetAlbumMeta(target.id)]);
      mocks.frameleafUserLicense.getUserIds.mockResolvedValue([owner.id]);

      const dto = await sut.get(AuthFactory.create(owner), target.id);

      expect(mocks.album.updateThumbnails).toHaveBeenCalledWith([target.id]);
      expect(mocks.album.getById).toHaveBeenCalledWith(
        target.id,
        { withAssets: false, othersRulesViewerId: owner.id },
        owner.id,
      );
      expect(mocks.access.album.checkOwnerAccess).toHaveBeenCalledWith(owner.id, new Set([target.id]));
      expect(dto.albumUsers.map(({ user, supporter }) => [user.id === owner.id, supporter])).toEqual([
        [true, true],
        [false, false],
      ]);
    });
    it('reads a shared album via shared-link authentication', async () => {
      const target = AlbumFactory.from().albumUser().build();
      mocks.album.getById.mockResolvedValue(getForAlbum(target));
      mocks.access.album.checkSharedLinkAccess.mockResolvedValue(new Set([target.id]));
      mocks.album.getMetadataForIds.mockResolvedValue([singleAssetAlbumMeta(target.id)]);

      const linkAuth = AuthFactory.from().sharedLink().build();
      await sut.get(linkAuth, target.id);

      expect(mocks.album.getById).toHaveBeenCalledWith(
        target.id,
        { withAssets: false, othersRulesViewerId: null },
        linkAuth.user.id,
      );
      expect(mocks.access.album.checkSharedLinkAccess).toHaveBeenCalledWith(
        linkAuth.sharedLink!.id,
        new Set([target.id]),
      );
    });
    it('reads a shared album via Viewer member access', async () => {
      const member = UserFactory.create();
      const target = AlbumFactory.from().albumUser({ userId: member.id }).build();
      mocks.album.getById.mockResolvedValue(getForAlbum(target));
      mocks.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set([target.id]));
      mocks.album.getMetadataForIds.mockResolvedValue([singleAssetAlbumMeta(target.id)]);

      await sut.get(AuthFactory.create(member), target.id);

      expect(mocks.album.getById).toHaveBeenCalledWith(
        target.id,
        { withAssets: false, othersRulesViewerId: member.id },
        member.id,
      );
      expect(mocks.access.album.checkSharedAlbumAccess).toHaveBeenCalledWith(
        member.id,
        new Set([target.id]),
        AlbumUserRole.Viewer,
      );
    });
    it('rejects album reads when caller has neither owner nor member access', async () => {
      const principal = AuthFactory.create();

      await expect(sut.get(principal, 'album-123')).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.access.album.checkOwnerAccess).toHaveBeenCalledWith(principal.user.id, new Set(['album-123']));
      expect(mocks.access.album.checkSharedAlbumAccess).toHaveBeenCalledWith(
        principal.user.id,
        new Set(['album-123']),
        AlbumUserRole.Viewer,
      );
    });
  }
  describe('collections', runMovedSuite_22);
  function runMovedSuite_22() {
    const emptyMetadata = makeValue(() => (albumId: string) => ({
      albumId,
      assetCount: 0,
      startDate: null,
      endDate: null,
      lastModifiedAssetTimestamp: null,
    }));
    it('creates a collection at the top level', runCase_88);
    async function runCase_88() {
      const deps = mocks;
      const collection = AlbumFactory.from({ albumName: 'Family', kind: AlbumKind.Collection }).build();
      const { user: owner } = collection.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      deps.album.create.mockResolvedValue(getForAlbum(collection));
      deps.user.getMetadata.mockResolvedValue([]);
      deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set());
      const result = await sut.create(AuthFactory.create(owner), {
        albumName: 'Family',
        kind: AlbumKind.Collection,
        icon: 'mdiFolderMultipleOutline',
        color: 'teal',
      });
      expect(result.kind).toBe(AlbumKind.Collection);
      expect(deps.album.create).toHaveBeenCalledWith(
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
    }
    it('creates an album inside a collection the user can edit', runCase_10);
    async function runCase_10() {
      const deps = mocks;
      const collection = AlbumFactory.from({ kind: AlbumKind.Collection }).build();
      const { user: owner } = collection.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const album = AlbumFactory.from({ parentId: collection.id }).owner(owner).build();
      deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([collection.id]));
      deps.album.getById.mockResolvedValue(getForAlbum(collection));
      deps.album.create.mockResolvedValue(getForAlbum(album));
      deps.user.getMetadata.mockResolvedValue([]);
      deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set());
      await sut.create(AuthFactory.create(owner), { albumName: 'Rockies', parentId: collection.id });
      expect(deps.access.album.checkOwnerAccess).toHaveBeenCalledWith(owner.id, new Set([collection.id]));
      expect(deps.album.create).toHaveBeenCalledWith(
        expect.objectContaining({ parentId: collection.id, kind: AlbumKind.Album }),
        [],
        expect.anything(),
        owner.id,
      );
    }

    {
      {
        it.each([AlbumKind.Album, AlbumKind.Collection])('creates a %s inside an ordinary album', async (kind) => {
          const parent = AlbumFactory.create();
          const { user: owner } = parent.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
          const child = AlbumFactory.from({ parentId: parent.id, kind }).owner(owner).build();
          mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([parent.id]));
          mocks.album.getById.mockResolvedValue(getForAlbum(parent));
          mocks.album.create.mockResolvedValue(getForAlbum(child));
          mocks.user.getMetadata.mockResolvedValue([]);
          mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set());
          const result = await sut.create(AuthFactory.create(owner), {
            albumName: 'Nested',
            parentId: parent.id,
            kind,
          });
          expect(result.parentId).toBe(parent.id);
          expect(result.kind).toBe(kind);
        });
      }
    }

    it('refuses to nest a shared space', runCase_89);
    async function runCase_89() {
      const deps = mocks;
      const auth = AuthFactory.create();
      await expect(
        sut.create(auth, { albumName: 'Nested', parentId: newUuid(), kind: AlbumKind.Space }),
      ).rejects.toThrow('Shared spaces stay at the top level');
      expect(deps.album.create).not.toHaveBeenCalled();
    }
    it('refuses to create inside a collection the user cannot see', runCase_117);
    async function runCase_117() {
      const deps = mocks;
      const auth = AuthFactory.create();
      const collectionId = newUuid();
      deps.access.album.checkOwnerAccess.mockResolvedValue(new Set());
      deps.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set());
      await expect(sut.create(auth, { albumName: 'Nested', parentId: collectionId })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(deps.album.getById).not.toHaveBeenCalled();
      expect(deps.album.create).not.toHaveBeenCalled();
    }
    it('moves an owned album into a collection and returns the refreshed album', runCase_11);
    async function runCase_11() {
      const deps = mocks;
      const collection = AlbumFactory.from({ kind: AlbumKind.Collection }).build();
      // The factory always adds an owner, so `.owner()` would give the album a second one.
      const album = AlbumFactory.create();
      const owner = ownerOf(album);
      // The access check answers only for the ids it is asked about, as the real one does.
      deps.access.album.checkOwnerAccess.mockImplementation((_userId, ids) =>
        Promise.resolve(new Set([...ids].filter((id) => id === album.id || id === collection.id))),
      );
      // The album stands alone until reparent moves it; the refreshed read then shows the new parent.
      let moved = false;
      deps.album.reparent.mockImplementation(() => {
        moved = true;
        return Promise.resolve([]);
      });
      deps.album.getById.mockImplementation((id: string) =>
        Promise.resolve(
          getForAlbum(id === collection.id ? collection : { ...album, parentId: moved ? collection.id : null }),
        ),
      );
      deps.album.getMetadataForIds.mockResolvedValue([emptyMetadata(album.id)]);
      const result = await sut.moveToCollection(AuthFactory.create(owner), album.id, {
        collectionId: collection.id,
      });
      expect(deps.album.reparent).toHaveBeenCalledWith(album.id, collection.id);
      expect(result.parentId).toBe(collection.id);
    }
    it('takes an album out of its collection with a null destination', runCase_12);
    async function runCase_12() {
      const deps = mocks;
      const album = AlbumFactory.from({ parentId: newUuid() }).build();
      const owner = ownerOf(album);
      deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      deps.album.getById.mockResolvedValue(getForAlbum(album));
      deps.album.getMetadataForIds.mockResolvedValue([emptyMetadata(album.id)]);
      await sut.moveToCollection(AuthFactory.create(owner), album.id, { collectionId: null });
      expect(deps.album.reparent).toHaveBeenCalledWith(album.id, null);
    }
    it('refuses a move decided on an outdated directory (stale moved node)', runCase_13);
    async function runCase_13() {
      const deps = mocks;
      // The client saw the album standing on its own, but it was moved into a collection since.
      const album = AlbumFactory.from({ parentId: newUuid() }).build();
      const owner = ownerOf(album);
      deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      deps.album.getById.mockResolvedValue(getForAlbum(album));
      await expect(
        sut.moveToCollection(AuthFactory.create(owner), album.id, {
          collectionId: newUuid(),
          expectedParentId: null,
        }),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(deps.album.reparent).not.toHaveBeenCalled();
    }
    it('passes the expected parent on so the move is checked again inside its transaction', runCase_79);
    async function runCase_79() {
      const deps = mocks;
      const previous = newUuid();
      const album = AlbumFactory.from({ parentId: previous }).build();
      const owner = ownerOf(album);
      deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      deps.album.getById.mockResolvedValue(getForAlbum(album));
      deps.album.getMetadataForIds.mockResolvedValue([emptyMetadata(album.id)]);
      await sut.moveToCollection(AuthFactory.create(owner), album.id, {
        collectionId: null,
        expectedParentId: previous,
      });
      expect(deps.album.reparent).toHaveBeenCalledWith(album.id, null, previous);
    }
    it('does not reparent when the album is already in the destination', runCase_80);
    async function runCase_80() {
      const deps = mocks;
      const collectionId = newUuid();
      const album = AlbumFactory.from({ parentId: collectionId }).build();
      const owner = ownerOf(album);
      deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      deps.album.getById.mockResolvedValue(getForAlbum(album));
      deps.album.getMetadataForIds.mockResolvedValue([emptyMetadata(album.id)]);
      await sut.moveToCollection(AuthFactory.create(owner), album.id, { collectionId });
      expect(deps.album.reparent).not.toHaveBeenCalled();
    }
    it('refuses to move a shared space', runCase_118);
    async function runCase_118() {
      const deps = mocks;
      for (const kind of [AlbumKind.Space]) {
        const item = AlbumFactory.from({ kind }).build();
        const { user: owner } = item.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
        deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([item.id]));
        deps.album.getById.mockResolvedValue(getForAlbum(item));
        await expect(
          sut.moveToCollection(AuthFactory.create(owner), item.id, { collectionId: newUuid() }),
        ).rejects.toThrow('Shared spaces stay at the top level');
      }
      expect(deps.album.reparent).not.toHaveBeenCalled();
    }
    it('lets only the album owner move it, even when an editor can update it', runCase_119);
    async function runCase_119() {
      const deps = mocks;
      const album = AlbumFactory.from().albumUser({ role: AlbumUserRole.Editor }).build();
      const editor = album.albumUsers.find(({ role }) => role === AlbumUserRole.Editor)!.user;
      deps.access.album.checkOwnerAccess.mockResolvedValue(new Set());
      deps.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set([album.id]));
      deps.album.getById.mockResolvedValue(getForAlbum(album));
      await expect(
        sut.moveToCollection(AuthFactory.create(editor), album.id, { collectionId: newUuid() }),
      ).rejects.toThrow(new ForbiddenException(ALBUM_MOVE_OWNER_ONLY));
      expect(deps.album.reparent).not.toHaveBeenCalled();
    }
    it('refuses an editor who moves the album through an update (FL-83 AL-9)', runCase_120);
    async function runCase_120() {
      const deps = mocks;
      const album = AlbumFactory.from().albumUser({ role: AlbumUserRole.Editor }).build();
      const editor = album.albumUsers.find(({ role }) => role === AlbumUserRole.Editor)!.user;
      deps.access.album.checkOwnerAccess.mockResolvedValue(new Set());
      deps.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set([album.id]));
      deps.album.getById.mockResolvedValue(getForAlbum(album));
      await expect(sut.update(AuthFactory.create(editor), album.id, { parentId: newUuid() })).rejects.toThrow(
        ForbiddenException,
      );
      expect(deps.album.reparent).not.toHaveBeenCalled();
      expect(deps.album.update).not.toHaveBeenCalled();
    }
    it('refuses a shared space as a nesting destination', runCase_122);
    async function runCase_122() {
      const deps = mocks;
      const destination = AlbumFactory.from({ kind: AlbumKind.Space }).build();
      // The factory always adds an owner, so `.owner()` would give the album a second one.
      const album = AlbumFactory.create();
      const owner = ownerOf(album);
      // The access check answers only for the ids it is asked about, as the real one does.
      deps.access.album.checkOwnerAccess.mockImplementation((_userId, ids) =>
        Promise.resolve(new Set([...ids].filter((id) => id === album.id || id === destination.id))),
      );
      deps.album.getById.mockImplementation((id: string) =>
        Promise.resolve(getForAlbum(id === destination.id ? destination : album)),
      );
      await expect(
        sut.moveToCollection(AuthFactory.create(owner), album.id, { collectionId: destination.id }),
      ).rejects.toThrow('Albums cannot nest inside a shared space');
      expect(deps.album.reparent).not.toHaveBeenCalled();
    }
    it('applies the same nesting rules to PATCH parentId', runCase_123);
    async function runCase_123() {
      const deps = mocks;
      const album = AlbumFactory.create();
      const owner = ownerOf(album);
      deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      deps.album.getById.mockResolvedValue(getForAlbum(album));
      await expect(sut.update(AuthFactory.create(owner), album.id, { parentId: album.id })).rejects.toThrow(
        'An album cannot be its own parent',
      );
      expect(deps.album.reparent).not.toHaveBeenCalled();
      expect(deps.album.update).not.toHaveBeenCalled();
    }
    registerCases([
      [
        'rejects an icon outside the catalogue at the DTO boundary',
        () => {
          expect(CreateAlbumDto.schema.safeParse({ albumName: 'x', icon: 'mdiNotARealIcon' }).success).toBe(false);
          expect(CreateAlbumDto.schema.safeParse({ albumName: 'x', icon: 'mdiCameraOutline' }).success).toBe(true);
          expect(CreateAlbumDto.schema.safeParse({ albumName: 'x', icon: 'folder-heart' }).success).toBe(true);
        },
      ],
    ]);
    registerCases([
      [
        'deleting a collection keeps its albums, in one repository transaction',
        async () => {
          const collection = AlbumFactory.from({ kind: AlbumKind.Collection }).build();
          const { user: owner } = collection.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
          mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([collection.id]));
          mocks.album.getById.mockResolvedValue(getForAlbum(collection));
          const spaceId = newUuid();
          mocks.partnerOrigin.getSyncedSpaceIdsForAlbum.mockResolvedValue([spaceId]);
          await sut.delete(AuthFactory.create(owner), collection.id);
          expect(mocks.album.deleteCollection).toHaveBeenCalledWith(collection.id);
          expect(mocks.partnerOrigin.stopUnlinkedSpaceAlbumFollowing).toHaveBeenCalledExactlyOnceWith(spaceId);
          expect(mocks.album.delete).not.toHaveBeenCalled();
          expect(mocks.album.reparent).not.toHaveBeenCalled();
        },
      ],
    ]);
    registerCases([
      [
        'deleting an ordinary album preserves its children',
        async () => {
          const album = AlbumFactory.create();
          const owner = ownerOf(album);
          mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
          mocks.album.getById.mockResolvedValue(getForAlbum(album));
          await sut.delete(AuthFactory.create(owner), album.id);
          expect(mocks.album.deleteCollection).toHaveBeenCalledWith(album.id);
          expect(mocks.album.delete).not.toHaveBeenCalled();
          expect(mocks.album.reparent).not.toHaveBeenCalled();
        },
      ],
    ]);
  }
  describe('getRail (FL-1791)', runMovedSuite_25);
  function runMovedSuite_25() {
    const railRow = makeValue(
      () =>
        (album: ReturnType<typeof getForAlbum>, role = AlbumUserRole.Owner, shared = false) => ({
          id: album.id,
          albumName: album.albumName,
          parentId: album.parentId,
          kind: album.kind,
          icon: album.icon,
          color: album.color ?? null,
          sortOrder: album.sortOrder,
          isLocked: false,
          updatedAt: album.updatedAt,
          role,
          shared,
        }),
    );
    it('returns nothing, and reads nothing more, when the user has no albums', runCase_81);
    async function runCase_81() {
      const deps = mocks;
      deps.album.getRail.mockResolvedValue([]);
      await expect(sut.getRail(AuthFactory.create())).resolves.toEqual({ albums: [] });
      expect(deps.albumSummary.getByIds).not.toHaveBeenCalled();
    }
    it('returns only the slim fields, in the order and with the parents of the hierarchy', runCase_92);
    async function runCase_92() {
      const deps = mocks;
      const collection = AlbumFactory.from({ albumName: 'Family', kind: AlbumKind.Collection }).build();
      const { user: owner } = collection.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const inside = AlbumFactory.from({ parentId: collection.id }).owner(owner).build();
      const loose = AlbumFactory.from().owner(owner).build();
      const sharedWithMe = AlbumFactory.from().albumUser({ userId: owner.id, role: AlbumUserRole.Viewer }).build();
      const space = AlbumFactory.from({ kind: AlbumKind.Space, parentId: collection.id }).owner(owner).build();
      const auth = AuthFactory.create(owner);
      const all = [loose, space, inside, sharedWithMe, collection].map((item) => getForAlbum(item));
      deps.album.getAll.mockResolvedValue(all);
      deps.album.getRail.mockResolvedValue(
        all.map((album) =>
          album.id === sharedWithMe.id ? railRow(album, AlbumUserRole.Viewer, true) : railRow(album),
        ),
      );
      deps.albumSummary.getByIds.mockResolvedValue([storedRow(inside.id, 4), storedRow(loose.id, 2)]);
      deps.smartAlbum.getSmartBackedAlbumKinds.mockResolvedValue(new Map([[loose.id, 'food']]));
      deps.album.getBookmarkCounts.mockResolvedValue(new Map([[loose.id, 3]]));
      deps.album.getPositions.mockResolvedValue(new Map([[sharedWithMe.id, 0]]));
      deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([collection.id]));
      const { albums } = await sut.getRail(auth);
      expect(deps.album.getRail).toHaveBeenCalledWith(owner.id, { libraryScope: LibraryScope.Personal });
      expect(Object.keys(albums.find(({ id }) => id === loose.id)!).sort()).toEqual([
        'albumName',
        'assetCount',
        'bookmarkCount',
        'color',
        'endDate',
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
        'startDate',
        'updatedAt',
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
    }
    it('never names a collection the member cannot read, or a partner collection turned off', runCase_15);
    async function runCase_15() {
      const deps = mocks;
      const member = UserFactory.create();
      const privateCollectionId = newUuid();
      const shared = AlbumFactory.from({ parentId: privateCollectionId })
        .albumUser({ userId: member.id, role: AlbumUserRole.Viewer })
        .build();
      deps.album.getRail.mockResolvedValue([railRow(getForAlbum(shared), AlbumUserRole.Viewer, true)]);
      deps.access.album.checkOwnerAccess.mockResolvedValue(new Set());
      deps.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set());
      const rail = await sut.getRail(AuthFactory.create(member));
      expect(rail.albums).toEqual([expect.objectContaining({ id: shared.id, parentId: null })]);
      expect(JSON.stringify(rail)).not.toContain(privateCollectionId);
      deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([privateCollectionId]));
      deps.partnerOrigin.getPartnerAlbumIds.mockResolvedValue([privateCollectionId]);
      deps.user.getMetadata.mockResolvedValue([
        { key: UserMetadataKey.Preferences, value: { albums: { showPartnerAlbums: false } } },
      ]);
      const hidden = await sut.getRail(AuthFactory.create(member));
      expect(deps.album.getRail).toHaveBeenLastCalledWith(member.id, {
        libraryScope: LibraryScope.Personal,
        excludeIds: [privateCollectionId],
      });
      expect(JSON.stringify(hidden)).not.toContain(privateCollectionId);
    }
  }
  describe('custom order (FL-52)', runMovedSuite_29);
  function runMovedSuite_29() {
    it('validates order against the requested workspace while keeping incoming shares', runCase_95);
    async function runCase_95() {
      const deps = mocks;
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
      deps.album.setPositions.mockImplementation((_user, _ids, validate) => {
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
    }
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
    it("returns every group of the tree in the person's own order", runCase_43);
    async function runCase_43() {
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
    }
    it('keeps a partner album the person turned off out of the group, so the order still saves', runCase_98);
    async function runCase_98() {
      const deps = mocks;
      const { auth, loose, sharedWithMe } = setup();
      const partnerAlbum = newUuid();
      deps.partnerOrigin.getPartnerAlbumIds.mockResolvedValue([partnerAlbum]);
      deps.user.getMetadata.mockResolvedValue([
        { key: UserMetadataKey.Preferences, value: { albums: { showPartnerAlbums: false } } },
      ]);
      const validate = deps.album.setPositions.getMockImplementation()!;
      deps.album.setPositions.mockImplementation((userId, albumIds, check) =>
        validate(userId, albumIds, (rows) =>
          check?.([...rows, { id: partnerAlbum, kind: AlbumKind.Album, parentId: null }]),
        ),
      );
      await expect(
        sut.setOrder(auth, { parentId: null, albumIds: [sharedWithMe.id, loose.id] }),
      ).resolves.toBeUndefined();
    }
    it('saves the order of the albums inside a collection for this person only', runCase_99);
    async function runCase_99() {
      const deps = mocks;
      const { auth, collection, first, second } = setup();
      await sut.setOrder(auth, { parentId: collection.id, albumIds: [second.id, first.id] });
      expect(deps.album.setPositions).toHaveBeenCalledWith(auth.user.id, [second.id, first.id], expect.any(Function));
      // Organization only: no album row, membership or access changes.
      expect(deps.album.update).not.toHaveBeenCalled();
      expect(deps.album.reparent).not.toHaveBeenCalled();
    }
    it('orders a top-level group, including albums shared with the person', runCase_100);
    async function runCase_100() {
      const deps = mocks;
      const { auth, loose, sharedWithMe } = setup();
      await sut.setOrder(auth, { parentId: null, albumIds: [sharedWithMe.id, loose.id] });
      expect(deps.album.setPositions).toHaveBeenCalledWith(
        auth.user.id,
        [sharedWithMe.id, loose.id],
        expect.any(Function),
      );
    }
    it('refuses an order made from an outdated tree (an album moved out of the group since)', runCase_101);
    async function runCase_101() {
      const { auth, collection, first, loose } = setup();
      // `loose` is not in the collection any more (or never was): the client's tree is stale.
      await expect(
        sut.setOrder(auth, { parentId: collection.id, albumIds: [loose.id, first.id] }),
      ).rejects.toBeInstanceOf(ConflictException);
      // The check runs before anything is written, inside the repository's transaction.
    }
    it('refuses an order that leaves out an album now in the group', runCase_102);
    async function runCase_102() {
      const { auth, collection, first } = setup();
      await expect(sut.setOrder(auth, { parentId: collection.id, albumIds: [first.id] })).rejects.toBeInstanceOf(
        ConflictException,
      );
      // The check runs before anything is written, inside the repository's transaction.
    }
    it('refuses a collection the person can no longer see', runCase_103);
    async function runCase_103() {
      const { auth, first } = setup();
      await expect(sut.setOrder(auth, { parentId: newUuid(), albumIds: [first.id] })).rejects.toBeInstanceOf(
        ConflictException,
      );
      // The check runs before anything is written, inside the repository's transaction.
    }
    it('refuses an album the person cannot see', runCase_108);
    async function runCase_108() {
      const { auth } = setup();
      await expect(sut.setOrder(auth, { parentId: null, albumIds: [newUuid()] })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      // The check runs before anything is written, inside the repository's transaction.
    }
    it('refuses a repeated id', runCase_109);
    async function runCase_109() {
      const deps = mocks;
      const { auth, loose } = setup();
      await expect(sut.setOrder(auth, { parentId: null, albumIds: [loose.id, loose.id] })).rejects.toThrow(
        'Each album may appear only once',
      );
      expect(deps.album.setPositions).not.toHaveBeenCalled();
    }
  }
  describe('getMapMarkers (FL-51)', runMovedSuite_32);
  function runMovedSuite_32() {
    const albumId = newUuid();
    const after = new Date('2026-01-01T00:00:00.000Z');
    const before = new Date('2026-06-30T00:00:00.000Z');
    beforeEach(() => {
      mocks.map.getAlbumMapMarkers.mockResolvedValue([]);
    });
    it('requires album read access before reading any markers', runCase_19);
    async function runCase_19() {
      const deps = mocks;
      const auth = AuthFactory.create();
      deps.access.album.checkOwnerAccess.mockResolvedValue(new Set());
      deps.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set());
      await expect(sut.getMapMarkers(auth, albumId, { isFavorite: true })).rejects.toBeInstanceOf(BadRequestException);
      expect(deps.map.getAlbumMapMarkers).not.toHaveBeenCalled();
    }
    it("narrows a member's album map by the settings sheet, with favorites scoped to the viewer", runCase_73);
    async function runCase_73() {
      const deps = mocks;
      const auth = AuthFactory.create();
      deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([albumId]));
      await sut.getMapMarkers(auth, albumId, {
        isArchived: false,
        isFavorite: true,
        fileCreatedAfter: after,
        fileCreatedBefore: before,
      });
      expect(deps.map.getAlbumMapMarkers).toHaveBeenCalledWith(albumId, {
        isArchived: false,
        isFavorite: true,
        fileCreatedAfter: after,
        fileCreatedBefore: before,
        favoriteOwnerId: auth.user.id,
        othersRulesViewerId: auth.user.id,
        withSpaceContent: true,
      });
    }
    it('keeps the album behaviour for a client that sends no filters', runCase_85);
    async function runCase_85() {
      const deps = mocks;
      const auth = AuthFactory.create();
      deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([albumId]));
      await sut.getMapMarkers(auth, albumId);
      expect(deps.map.getAlbumMapMarkers).toHaveBeenCalledWith(albumId, {
        favoriteOwnerId: auth.user.id,
        othersRulesViewerId: auth.user.id,
        withSpaceContent: true,
      });
    }
    registerCases([
      [
        "keeps only the viewer's own items when Partner items is off, as the prototype does",
        async () => {
          const auth = AuthFactory.create();
          mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([albumId]));
          await sut.getMapMarkers(auth, albumId, { withPartners: false, withSharedAlbums: true });
          expect(mocks.map.getAlbumMapMarkers).toHaveBeenLastCalledWith(albumId, {
            favoriteOwnerId: auth.user.id,
            onlyOwnerId: auth.user.id,
            othersRulesViewerId: auth.user.id,
            withSpaceContent: true,
          });
          // "Shared spaces" only hides the viewer's own shared-space-only items, which album markers never are
          await sut.getMapMarkers(auth, albumId, { withPartners: true, withSharedAlbums: false });
          expect(mocks.map.getAlbumMapMarkers).toHaveBeenLastCalledWith(albumId, {
            favoriteOwnerId: auth.user.id,
            othersRulesViewerId: auth.user.id,
            withSpaceContent: true,
          });
          await sut.getMapMarkers(auth, albumId, { withPartners: true, withSharedAlbums: true });
          expect(mocks.map.getAlbumMapMarkers).toHaveBeenLastCalledWith(albumId, {
            favoriteOwnerId: auth.user.id,
            othersRulesViewerId: auth.user.id,
            withSpaceContent: true,
          });
        },
      ],
    ]);
    it("ignores the filters on a shared link, which would otherwise reveal the owner's favorites", runCase_74);
    async function runCase_74() {
      const deps = mocks;
      const auth = AuthFactory.from().sharedLink({ showExif: true }).build();
      deps.access.album.checkSharedLinkAccess.mockResolvedValue(new Set([albumId]));
      await sut.getMapMarkers(auth, albumId, {
        isFavorite: true,
        isArchived: false,
        fileCreatedAfter: after,
        withPartners: false,
        withSharedAlbums: false,
      });
      // a shared link reaches only the space's own items, never what is linked into it (FL-2279)
      expect(deps.map.getAlbumMapMarkers).toHaveBeenCalledWith(albumId, { othersRulesViewerId: null });
    }
    it('returns nothing to a shared link that hides metadata, filters or not', runCase_96);
    async function runCase_96() {
      const deps = mocks;
      const auth = AuthFactory.from().sharedLink({ showExif: false }).build();
      deps.access.album.checkSharedLinkAccess.mockResolvedValue(new Set([albumId]));
      await expect(sut.getMapMarkers(auth, albumId, { isFavorite: false })).resolves.toEqual([]);
      expect(deps.map.getAlbumMapMarkers).not.toHaveBeenCalled();
    }
  }
  describe('getTree', runMovedSuite_28);
  function runMovedSuite_28() {
    it('returns empty groups when the user has no albums', runCase_82);
    async function runCase_82() {
      const deps = mocks;
      deps.album.getAll.mockResolvedValue([]);
      await expect(sut.getTree(AuthFactory.create())).resolves.toEqual({ collections: [], albums: [], spaces: [] });
      expect(deps.album.getMetadataForIds).not.toHaveBeenCalled();
      expect(deps.albumSummary.getByIds).not.toHaveBeenCalled();
    }
    it('leaves out partner albums only when the account turned them off', runCase_78);
    it('clears the parent of a visible album whose partner collection is turned off', runCase_71);
    it('lists only what the user owns or is shared with, shaped as shelves, albums and spaces', runCase_83);
    it('never shows a member the owner’s private collection of an album shared with them (FL-52)', runCase_97);
    async function runCase_97() {
      const deps = mocks;
      const member = UserFactory.create();
      const privateCollectionId = newUuid();
      const shared = AlbumFactory.from({ parentId: privateCollectionId })
        .albumUser({ userId: member.id, role: AlbumUserRole.Viewer })
        .build();
      deps.album.getAll.mockResolvedValue([getForAlbum(shared)]);
      deps.album.getMetadataForIds.mockResolvedValue([]);
      deps.smartAlbum.getSmartBackedAlbumKinds.mockResolvedValue(new Map());
      deps.access.album.checkOwnerAccess.mockResolvedValue(new Set());
      deps.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set());
      const tree = await sut.getTree(AuthFactory.create(member));
      expect(tree.albums.map(({ id, parentId }) => ({ id, parentId }))).toEqual([{ id: shared.id, parentId: null }]);
      expect(JSON.stringify(tree)).not.toContain(privateCollectionId);
      const hierarchy = await sut.getHierarchy(AuthFactory.create(member));
      expect(hierarchy.roots).toHaveLength(1);
      expect(hierarchy.roots[0]).toMatchObject({ album: { id: shared.id, parentId: null }, children: [] });
      expect(JSON.stringify(hierarchy)).not.toContain(privateCollectionId);
    }
    it('counts the albums linked into a shared space as its Albums panel does (FL-2257)', runSpaceContents);
    async function runSpaceContents() {
      const deps = mocks;
      const space = AlbumFactory.from({ kind: AlbumKind.Space }).build();
      const owner = ownerOf(space);
      const plain = AlbumFactory.from().owner(owner).build();
      const linkedAlbumId = newUuid();
      deps.album.getAll.mockResolvedValue([getForAlbum(space), getForAlbum(plain)]);
      deps.album.getMetadataForIds.mockResolvedValue([]);
      deps.smartAlbum.getSmartBackedAlbumKinds.mockResolvedValue(new Map());
      deps.albumUser.getLinkedAlbums.mockResolvedValue([
        {
          albumId: space.id,
          linkedAlbumId,
          linkedAlbumName: 'QA walk',
          linkedAlbumIcon: null,
          linkedById: owner.id,
          includeSubAlbums: true,
          createdAt: new Date(),
        },
      ]);
      deps.albumUser.getLinkedAlbumCounts.mockResolvedValue([
        { albumId: linkedAlbumId, assetCount: 4, thumbnailAssetId: null },
      ]);

      const tree = await sut.getTree(AuthFactory.create(owner));
      expect(tree.spaces[0]).toMatchObject({
        id: space.id,
        assetCount: 0,
        spaceAlbumCount: 1,
        spaceAlbumAssetCount: 4,
      });
      expect(tree.albums[0]).not.toHaveProperty('spaceAlbumCount');
      expect(deps.albumUser.getLinkedAlbums).toHaveBeenCalledExactlyOnceWith(space.id);
      expect(deps.albumUser.getLinkedAlbumCounts).toHaveBeenCalledWith(
        space.id,
        [linkedAlbumId],
        SPACE_CONTENT_OPTIONS,
      );

      deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([space.id]));
      deps.album.getById.mockResolvedValue(getForAlbum(space));
      await expect(sut.get(AuthFactory.create(owner), space.id)).resolves.toMatchObject({
        spaceAlbumCount: 1,
        spaceAlbumAssetCount: 4,
      });
    }
    it('covers a shared space that has no cover of its own with an item of its linked albums (FL-2301)', async () => {
      const deps = mocks;
      const space = AlbumFactory.from({ kind: AlbumKind.Space, albumThumbnailAssetId: null }).build();
      const owner = ownerOf(space);
      const emptyLinkId = newUuid();
      const linkedAlbumId = newUuid();
      const coverId = newUuid();
      deps.album.getAll.mockResolvedValue([getForAlbum(space)]);
      deps.album.getMetadataForIds.mockResolvedValue([]);
      deps.smartAlbum.getSmartBackedAlbumKinds.mockResolvedValue(new Map());
      const link = (id: string) => ({
        albumId: space.id,
        linkedAlbumId: id,
        linkedAlbumName: 'QA walk',
        linkedAlbumIcon: null,
        linkedById: owner.id,
        includeSubAlbums: true,
        createdAt: new Date(),
      });
      deps.albumUser.getLinkedAlbums.mockResolvedValue([link(emptyLinkId), link(linkedAlbumId)]);
      deps.albumUser.getLinkedAlbumCounts.mockResolvedValue([
        { albumId: linkedAlbumId, assetCount: 6, thumbnailAssetId: coverId },
      ]);

      const tree = await sut.getTree(AuthFactory.create(owner));
      expect(tree.spaces[0]).toMatchObject({
        id: space.id,
        albumThumbnailAssetId: coverId,
        spaceAlbumCount: 2,
        spaceAlbumAssetCount: 6,
      });
      expect(tree.spaces[0]).not.toHaveProperty('cover');
    });
    it('marks the Recovered Media album the identical-files run made, by id (FL-416)', runCase_107);
    async function runCase_107() {
      const deps = mocks;
      const recovered = AlbumFactory.from({ albumName: 'Renamed by its owner' }).build();
      const plain = AlbumFactory.from().build();
      deps.album.getAll.mockResolvedValue([getForAlbum(recovered), getForAlbum(plain)]);
      deps.album.getMetadataForIds.mockResolvedValue([]);
      deps.smartAlbum.getSmartBackedAlbumKinds.mockResolvedValue(new Map());
      deps.systemMetadata.get.mockResolvedValue({ recoveredAlbums: { someone: recovered.id } } as never);
      const tree = await sut.getTree(AuthFactory.create());
      expect(tree.albums.find(({ id }) => id === recovered.id)?.recovered).toBe(true);
      expect(tree.albums.find(({ id }) => id === plain.id)?.recovered).toBeUndefined();
    }
    it('masks hidden thumbnails in the tree exactly as in the list', runCase_94);
    async function runCase_94() {
      const deps = mocks;
      const thumbnailAssetId = newUuid();
      const album = AlbumFactory.from({ albumThumbnailAssetId: thumbnailAssetId }).build();
      const owner = ownerOf(album);
      const auth = { ...AuthFactory.create(owner), hideNsfwAssets: true };
      deps.album.getAll.mockResolvedValue([getForAlbum(album)]);
      deps.album.getMetadataForIds.mockResolvedValue([]);
      deps.smartAlbum.getSmartBackedAlbumKinds.mockResolvedValue(new Map());
      deps.asset.getHiddenContentAssetIds.mockResolvedValue(new Set([thumbnailAssetId]));
      const visibleAssetId = newUuid();
      deps.album.getSharedViewerCovers.mockResolvedValue(new Map([[album.id, visibleAssetId]]));
      const tree = await sut.getTree(auth);
      expect(tree.albums[0].albumThumbnailAssetId).toBe(visibleAssetId);
      expect(deps.album.getMetadataForIds).toHaveBeenCalledWith([album.id], {
        excludeNsfw: true,
        othersRulesViewerId: owner.id,
      });
    }
    it('uses the lightweight standalone preview path when standaloneLimit is set', runCase_17);
    it('returns empty groups without reading metadata when standaloneLimit finds no albums', runCase_18);
    it(
      'refreshes expired summaries outside an earlier standaloneLimit preview while throttling checked albums',
      runCase_72,
    );
    it('queues newly requested album IDs that arrive while a preview refresh is still active', runCase_84);
  }
  describe('album detail retrieval (get)', runMovedSuite_31);
  function runMovedSuite_31() {
    it('names the built-in smart album kind so Re-evaluate is scoped to it (FL-83, AL-6)', runCase_111);
    async function runCase_111() {
      const deps = mocks;
      const album = AlbumFactory.from().build();
      const owner = ownerOf(album);
      deps.album.getById.mockResolvedValue(getForAlbum(album));
      deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      deps.album.getMetadataForIds.mockResolvedValue([]);
      deps.smartAlbum.getSmartBackedAlbumKinds.mockResolvedValue(new Map([[album.id, 'food']]));
      const result = await sut.get(AuthFactory.create(owner), album.id);
      expect(result).toMatchObject({ isSmart: true, smartKind: 'food', smartRuleId: null });
    }
    it("tells a shared link's visitor the members' names, never their emails (FL-83)", runCase_112);
    async function runCase_112() {
      const deps = mocks;
      const album = AlbumFactory.from().albumUser().build();
      deps.album.getById.mockResolvedValue(getForAlbum(album));
      deps.access.album.checkSharedLinkAccess.mockResolvedValue(new Set([album.id]));
      deps.album.getMetadataForIds.mockResolvedValue([]);
      const result = await sut.get(AuthFactory.from().sharedLink().build(), album.id);
      expect(result.albumUsers).toHaveLength(2);
      for (const [index, { user }] of result.albumUsers.entries()) {
        expect(user.email).toBe('');
        expect(user.name).toBe(album.albumUsers[index].user.name);
        expect(user.avatarColor).toBeDefined();
      }
    }
  }
  describe('getPeople (FL-809)', runMovedSuite_33);
  function runMovedSuite_33() {
    const albumId = newUuid();
    const updatedAt = new Date('2026-11-01T10:00:00.000Z');
    const person = { id: newUuid(), name: 'Jamie', count: 3, updatedAt };
    it('lists the named people for an owner, editor or viewer member', runCase_62);
    async function runCase_62() {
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
    }
    it('refuses someone who is not a member', runCase_75);
    async function runCase_75() {
      const deps = mocks;
      deps.access.album.checkOwnerAccess.mockResolvedValue(new Set());
      deps.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set());
      await expect(sut.getPeople(AuthFactory.create(), albumId)).rejects.toBeInstanceOf(BadRequestException);
      expect(deps.person.getAlbumPeople).not.toHaveBeenCalled();
    }
    it("names people to a shared link that shows metadata, under every owner's Locked rules", runCase_63);
    async function runCase_63() {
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
    }
    it('never names anyone to a shared link that hides metadata', runCase_86);
    async function runCase_86() {
      const deps = mocks;
      const auth = AuthFactory.from().sharedLink({ showExif: false }).build();
      deps.access.album.checkSharedLinkAccess.mockResolvedValue(new Set([albumId]));
      await expect(sut.getPeople(auth, albumId)).rejects.toBeInstanceOf(ForbiddenException);
      expect(deps.person.getAlbumPeople).not.toHaveBeenCalled();
    }
  }

  async function runCase_44() {
    const firstAssetId = newUuid();
    const invitee = { userId: newUuid(), role: AlbumUserRole.Editor };
    const created = AlbumFactory.from()
      .asset({ id: firstAssetId }, (builder) => builder.exif())
      .albumUser(invitee)
      .build();
    const owner = ownerOf(created);
    mocks.album.create.mockResolvedValue(getForAlbum(created));
    mocks.albumUser.create.mockResolvedValue(created.albumUsers[0]);
    mocks.user.get.mockResolvedValue(UserFactory.create(created.albumUsers[1].user));
    const defaultOrderPrefs = [
      { key: UserMetadataKey.Preferences, value: { albums: { defaultAssetOrder: AssetOrder.Asc } } },
    ];
    mocks.user.getMetadata.mockResolvedValue(defaultOrderPrefs);
    mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([firstAssetId]));
    await sut.create(AuthFactory.create(owner), {
      albumName: created.albumName,
      albumUsers: [invitee],
      description: created.description,
      assetIds: [firstAssetId],
    });
    {
      {
        expect(mocks.album.create).toHaveBeenCalledWith(
          {
            albumName: created.albumName,
            description: created.description,
            order: 'asc',
            albumThumbnailAssetId: firstAssetId,
            parentId: null,
            icon: null,
            color: null,
            kind: AlbumKind.Album,
            libraryScope: LibraryScope.Personal,
          },
          [firstAssetId],
          [{ userId: owner.id, role: AlbumUserRole.Owner }, invitee],
          owner.id,
        );
      }
    }
    expect(mocks.user.get).toHaveBeenCalledWith(invitee.userId, {});
    expect(mocks.user.getMetadata).toHaveBeenCalledWith(owner.id);
    expect(mocks.access.asset.checkOwnerAccess).toHaveBeenCalledWith(owner.id, new Set([firstAssetId]), false);
    expect(mocks.event.emit).toHaveBeenCalledWith('AlbumInvite', {
      id: created.id,
      userId: invitee.userId,
      senderId: owner.id,
      senderName: owner.name,
    });
  }
  async function runCase_83() {
    const deps = mocks;
    const collection = AlbumFactory.from({ albumName: 'Family', kind: AlbumKind.Collection }).build();
    const { user: owner } = collection.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
    const inside = AlbumFactory.from({ parentId: collection.id }).owner(owner).build();
    const loose = AlbumFactory.from().owner(owner).build();
    const sharedWithMe = AlbumFactory.from().albumUser({ userId: owner.id, role: AlbumUserRole.Viewer }).build();
    const space = AlbumFactory.from({ kind: AlbumKind.Space }).owner(owner).build();
    const auth = AuthFactory.create(owner);
    deps.album.getAll.mockResolvedValue(
      [collection, inside, loose, sharedWithMe, space].map((item) => getForAlbum(item)),
    );
    deps.albumSummary.getByIds.mockResolvedValue([
      storedRow(collection.id, 1),
      storedRow(inside.id, 4),
      storedRow(loose.id, 2),
    ]);
    deps.smartAlbum.getSmartBackedAlbumKinds.mockResolvedValue(new Map([[loose.id, 'food']]));
    deps.album.getBookmarkCounts.mockResolvedValue(new Map([[loose.id, 3]]));
    deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([collection.id]));
    const origin = { rootOwnerId: newUuid(), rootOwnerName: 'Jamie' };
    deps.partnerOrigin.getOriginLabels.mockResolvedValue(new Map([[inside.id, origin]]));
    deps.album.getICloudSharedAlbums.mockResolvedValue(new Map([[inside.id, 'joined']]));
    const tree = await sut.getTree(auth);
    // FL-1956: an iCloud Shared Album says so, and whose it is
    expect(tree.collections[0].albums[0].icloudSharedAlbum).toBe('joined');
    expect(tree.albums.find(({ id }) => id === loose.id)?.icloudSharedAlbum).toBeUndefined();
    expect(deps.album.getICloudSharedAlbums).toHaveBeenCalledWith(expect.arrayContaining([inside.id]), owner.id);
    // FL-1298: the directory has to know a partner's copy, because it can't be merged.
    expect(tree.collections[0].albums[0].origin).toEqual(origin);
    expect(tree.albums.find(({ id }) => id === loose.id)?.origin).toBeUndefined();
    expect(deps.album.getAll).toHaveBeenCalledWith(owner.id, { libraryScope: LibraryScope.Personal });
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
  }
  async function runCase_33() {
    const deps = mocks;
    const invitedId = newUuid();
    const space = AlbumFactory.from({ kind: AlbumKind.Space }).build();
    const { user: owner } = space.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
    deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([space.id]));
    deps.album.getById.mockResolvedValue(getForAlbum(space));
    deps.albumUser.getInvite.mockResolvedValue({
      albumId: space.id,
      userId: invitedId,
      role: AlbumUserRole.Viewer,
      invitedById: owner.id,
      createdAt: new Date(),
    });
    await sut.updateUser(AuthFactory.create(owner), space.id, invitedId, { role: AlbumUserRole.Editor });
    expect(deps.albumUser.update).not.toHaveBeenCalled();
    expect(deps.albumUser.createInvite).toHaveBeenCalledWith({
      albumId: space.id,
      userId: invitedId,
      role: AlbumUserRole.Editor,
      invitedById: owner.id,
    });
  }
  async function runCase_172() {
    const deps = mocks;
    const principal = AuthFactory.create();
    const created = AlbumFactory.from().build();
    deps.album.create.mockResolvedValue(getForAlbum(created));
    deps.user.getMetadata.mockResolvedValue([]);
    deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set());
    await sut.create(principal, {
      albumName: 'Empty album',
      albumUsers: [{ userId: principal.user.id, role: AlbumUserRole.Editor }],
    });
    expect(deps.user.get).not.toHaveBeenCalled();
    {
      expect(deps.album.create).toHaveBeenCalledWith(
        expect.objectContaining({ albumName: 'Empty album' }),
        [],
        [{ userId: principal.user.id, role: AlbumUserRole.Owner }],
        principal.user.id,
      );
    }
  }
  async function runCase_173() {
    const deps = mocks;
    const target = AlbumFactory.create();
    const nonOwner = UserFactory.create();
    deps.access.album.checkOwnerAccess.mockResolvedValue(new Set());
    await expect(
      sut.addUsers(AuthFactory.create(nonOwner), target.id, { albumUsers: [{ userId: newUuid() }] }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(deps.albumUser.shareDirectly).not.toHaveBeenCalled();
    expect(deps.albumUser.createInvite).not.toHaveBeenCalled();
  }
  async function runCase_174() {
    const deps = mocks;
    const existingMemberId = newUuid();
    const target = AlbumFactory.from().albumUser({ userId: existingMemberId }).build();
    const owner = ownerOf(target);
    deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([target.id]));
    deps.album.getById.mockResolvedValue(getForAlbum(target));
    await expect(
      sut.addUsers(AuthFactory.create(owner), target.id, { albumUsers: [{ userId: existingMemberId }] }),
    ).resolves.toEqual(expect.objectContaining({ id: target.id }));
    expect(deps.album.update).not.toHaveBeenCalled();
    expect(deps.user.get).not.toHaveBeenCalled();
    expect(deps.event.emit).not.toHaveBeenCalled();
  }
  async function runCase_175() {
    const deps = mocks;
    const target = AlbumFactory.create();
    const owner = ownerOf(target);
    deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([target.id]));
    deps.album.getById.mockResolvedValue(getForAlbum(target));
    deps.user.get.mockResolvedValue(undefined);
    await expect(
      sut.addUsers(AuthFactory.create(owner), target.id, { albumUsers: [{ userId: 'unknown-user' }] }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(deps.albumUser.shareDirectly).not.toHaveBeenCalled();
    expect(deps.albumUser.createInvite).not.toHaveBeenCalled();
    expect(deps.user.get).toHaveBeenCalledWith('unknown-user', {});
  }
  async function runCase_176() {
    const deps = mocks;
    const target = AlbumFactory.create();
    const owner = ownerOf(target);
    deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([target.id]));
    deps.album.getById.mockResolvedValue(getForAlbum(target));
    await expect(
      sut.addUsers(AuthFactory.create(owner), target.id, { albumUsers: [{ userId: owner.id }] }),
    ).resolves.toEqual(expect.objectContaining({ id: target.id }));
    expect(deps.album.update).not.toHaveBeenCalled();
    expect(deps.user.get).not.toHaveBeenCalled();
    expect(deps.event.emit).not.toHaveBeenCalled();
  }

  async function runCase_53() {
    const deps = mocks;
    const space = AlbumFactory.from({ kind: AlbumKind.Space }).build();
    const { user: owner } = space.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
    const user = makeValue(() => UserFactory.create());
    deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([space.id]));
    deps.album.getById.mockResolvedValue(getForAlbum(space));
    deps.user.get.mockResolvedValue(user);
    deps.albumUser.shareDirectly.mockResolvedValue({ result: 'added', subAlbums: [] });
    await sut.addUsers(AuthFactory.create(owner), space.id, {
      albumUsers: [{ userId: user.id, role: AlbumUserRole.Viewer }],
    });
    {
      expect(deps.albumUser.shareDirectly).toHaveBeenCalledWith({
        albumId: space.id,
        userId: user.id,
        role: AlbumUserRole.Viewer,
        invitedById: owner.id,
        space: true,
      });
    }
    {
      expect(deps.event.emit).toHaveBeenCalledWith('AlbumInvite', {
        id: space.id,
        userId: user.id,
        senderId: owner.id,
        senderName: owner.name,
      });
    }
  }
}
function registerCases(entries: ReadonlyArray<readonly [string, () => Promise<void> | void, number?]>) {
  for (const [label, run, timeout] of entries) {
    it(label, run, timeout);
  }
}
function makeValue<T>(factory: () => T): T {
  return factory();
}
