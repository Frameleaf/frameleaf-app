import {
  AlbumKind,
  AssetLockReason,
  AssetStatus,
  AssetVisibility,
  JobName,
  JobStatus,
  LibraryScope,
} from 'src/enum.js';
import {
  AlbumOriginField,
  AssetOriginField,
  CopyCleanupState,
  PartnerBackfillState,
} from 'src/repositories/partner-origin.repository.js';
import { BaseService } from 'src/services/base.service.js';
import {
  COPY_AFTER_DELETION_MS,
  PartnerCopyService,
  endSpaceMemberSync,
  startPartnerBackfill,
  startSharedSpaceSync,
} from 'src/services/partner-copy.service.js';
import { PartnerLockService } from 'src/services/partner-lock.service.js';
import { PartnerPeopleService } from 'src/services/partner-people.service.js';
import { AssetFactory } from 'test/factories/asset.factory.js';
import { getForAsset } from 'test/mappers.js';
import { newUuid } from 'test/small.factory.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

const SPACE_ID = newUuid();
const SHARER_ID = newUuid();
const MEMBER_ID = newUuid();
const ASSET_1 = newUuid();
const ASSET_2 = newUuid();
const COPY_1 = newUuid();
const ALBUM_1 = newUuid();
const ALBUM_COPY_1 = newUuid();

describe('PartnerCopyService (partner cleanup & shared space library sync)', () => {
  let sut: PartnerCopyService;
  let mocks: ServiceMocks;

  beforeEach(() => {
    ({ sut, mocks } = newTestService(PartnerCopyService));
    mocks.partner.getAll.mockResolvedValue([]);
    mocks.partnerOrigin.getSourceIdsAwaitingDeletion.mockResolvedValue([]);
    mocks.partnerOrigin.isAlbumLinkedInSpace.mockResolvedValue(true);
    mocks.partnerOrigin.withFollowingOrigin.mockImplementation(async (_kind, _sourceId, copyId, fn) => {
      await fn({
        id: copyId,
        sourceId: ASSET_1,
        ownerId: MEMBER_ID,
        rootOwnerId: SHARER_ID,
        partnerSharedById: null,
        sharedSpaceId: SPACE_ID,
        following: true,
        overriddenFields: [],
      });
    });
  });

  describe('onBootstrapResumeCopyWork', () => {
    it('queues every unfinished copy and removal again', async () => {
      const removal = { ownerId: MEMBER_ID, partnerSharedById: SHARER_ID };
      const spaceRemoval = { ownerId: MEMBER_ID, sharedSpaceId: SPACE_ID };
      const backfill = { sharedById: SHARER_ID, sharedWithId: MEMBER_ID };
      const spaceSync = { spaceId: SPACE_ID, userId: MEMBER_ID };
      mocks.partnerOrigin.listUnfinishedCopyWork.mockResolvedValue({
        backfills: [backfill],
        removals: [removal],
        spaceSyncs: [spaceSync],
        spaceRemovals: [spaceRemoval],
      });

      await sut.onBootstrapResumeCopyWork();

      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        { name: JobName.PartnerRemoveCopies, data: removal },
        { name: JobName.SharedSpaceRemoveCopies, data: spaceRemoval },
        { name: JobName.PartnerBackfill, data: backfill },
        { name: JobName.SharedSpaceSyncBackfill, data: spaceSync },
      ]);
    });
  });

  describe('handleRemovePartnerCopies', () => {
    it('marks partner copy assets deleted, clears origins, deletes copied albums, and cleans up orphaned people on final batch', async () => {
      mocks.partnerOrigin.getPartnerCopyCleanup.mockResolvedValue({
        ownerId: MEMBER_ID,
        targetId: SHARER_ID,
        state: CopyCleanupState.Pending,
        cursor: null,
        total: 2,
        done: 0,
      });
      mocks.partnerOrigin.getPartnerCopyAssetBatch.mockResolvedValue([ASSET_1, ASSET_2]);
      mocks.partnerOrigin.getPartnerCopiedAlbumIds.mockResolvedValue([ALBUM_COPY_1]);

      const status = await sut.handleRemovePartnerCopies({ ownerId: MEMBER_ID, partnerSharedById: SHARER_ID });

      expect(status).toBe(JobStatus.Success);
      expect(mocks.asset.updateAll).toHaveBeenCalledWith(
        [ASSET_1, ASSET_2],
        expect.objectContaining({ status: AssetStatus.Deleted, deletedAt: expect.any(Date) }),
      );
      expect(mocks.partnerOrigin.clearPartnerAssetOrigins).toHaveBeenCalledWith(MEMBER_ID, SHARER_ID, [
        ASSET_1,
        ASSET_2,
      ]);
      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        { name: JobName.AssetDelete, data: { id: ASSET_1, deleteOnDisk: true } },
        { name: JobName.AssetDelete, data: { id: ASSET_2, deleteOnDisk: true } },
      ]);
      // Final batch also clears remaining tombstones, deletes copied albums, and cleans up orphaned people.
      expect(mocks.partnerOrigin.clearPartnerAssetOrigins).toHaveBeenCalledWith(MEMBER_ID, SHARER_ID);
      expect(mocks.album.delete).toHaveBeenCalledWith(ALBUM_COPY_1);
      expect(mocks.partnerOrigin.clearPartnerAlbumOrigins).toHaveBeenCalledWith(MEMBER_ID, SHARER_ID);
      expect(mocks.partnerOrigin.cleanupPartnerPeople).toHaveBeenCalledWith(MEMBER_ID, SHARER_ID);
      expect(mocks.partnerOrigin.advancePartnerCopyCleanup).toHaveBeenCalledWith(MEMBER_ID, SHARER_ID, {
        cursor: ASSET_2,
        processed: 2,
        state: CopyCleanupState.Done,
      });
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });

    it('skips when cleanup is missing or already done', async () => {
      mocks.partnerOrigin.getPartnerCopyCleanup.mockResolvedValue({
        ownerId: MEMBER_ID,
        targetId: SHARER_ID,
        state: CopyCleanupState.Done,
        cursor: null,
        total: 2,
        done: 2,
      });

      const status = await sut.handleRemovePartnerCopies({ ownerId: MEMBER_ID, partnerSharedById: SHARER_ID });

      expect(status).toBe(JobStatus.Skipped);
      expect(mocks.asset.updateAll).not.toHaveBeenCalled();
    });

    const running = {
      ownerId: MEMBER_ID,
      targetId: SHARER_ID,
      state: CopyCleanupState.Running,
      cursor: null,
      total: 1,
      done: 0,
    };
    const settled = { cursor: null, processed: 0, state: CopyCleanupState.Done };

    it('ends instead of deleting live copies once the partner shares again', async () => {
      mocks.partnerOrigin.getPartnerCopyCleanup.mockResolvedValue(running);
      mocks.partnerOrigin.getPartnerCopyAssetBatch.mockResolvedValue([ASSET_1]);
      mocks.partner.get.mockResolvedValue({ sharedById: SHARER_ID, sharedWithId: MEMBER_ID } as never);

      const status = await sut.handleRemovePartnerCopies({ ownerId: MEMBER_ID, partnerSharedById: SHARER_ID });

      expect(status).toBe(JobStatus.Skipped);
      expect(mocks.asset.updateAll).not.toHaveBeenCalled();
      expect(mocks.partnerOrigin.advancePartnerCopyCleanup).toHaveBeenCalledExactlyOnceWith(
        MEMBER_ID,
        SHARER_ID,
        settled,
      );
    });

    it('leaves albums and people alone when the partner shares again during the last batch', async () => {
      mocks.partnerOrigin.getPartnerCopyCleanup.mockResolvedValue(running);
      mocks.partnerOrigin.getPartnerCopyAssetBatch.mockResolvedValue([ASSET_1]);
      mocks.partner.get
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce({ sharedById: SHARER_ID, sharedWithId: MEMBER_ID } as never);

      const status = await sut.handleRemovePartnerCopies({ ownerId: MEMBER_ID, partnerSharedById: SHARER_ID });

      expect(status).toBe(JobStatus.Skipped);
      expect(mocks.partnerOrigin.clearPartnerAssetOrigins).toHaveBeenCalledExactlyOnceWith(MEMBER_ID, SHARER_ID, [
        ASSET_1,
      ]);
      expect(mocks.partnerOrigin.getPartnerCopiedAlbumIds).not.toHaveBeenCalled();
      expect(mocks.partnerOrigin.cleanupPartnerPeople).not.toHaveBeenCalled();
    });

    it('settles a removal left over from before when copying starts', async () => {
      const repos = { partnerOrigin: mocks.partnerOrigin as never, job: mocks.job as never };
      await startPartnerBackfill(repos, SHARER_ID, MEMBER_ID);
      expect(mocks.partnerOrigin.advancePartnerCopyCleanup).toHaveBeenCalledWith(MEMBER_ID, SHARER_ID, settled);

      await startSharedSpaceSync(repos, SPACE_ID, MEMBER_ID, true);
      expect(mocks.partnerOrigin.advanceSpaceCopyCleanup).toHaveBeenCalledWith(MEMBER_ID, SPACE_ID, settled);
    });
  });

  describe('handleBackfill', () => {
    beforeEach(() => {
      mocks.partnerOrigin.getBackfill.mockResolvedValue({
        sharedById: SHARER_ID,
        sharedWithId: MEMBER_ID,
        state: PartnerBackfillState.Running,
        cursor: null,
        total: 1,
        done: 0,
        version: 'v1',
      });
      mocks.partner.get.mockResolvedValue({ sharedById: SHARER_ID, sharedWithId: MEMBER_ID } as never);
      mocks.partnerOrigin.getOwnerAssetIdsAfter.mockResolvedValue([ASSET_1]);
      vi.spyOn(sut, 'copyAsset').mockResolvedValue(undefined);
      vi.spyOn(sut, 'onAssetsBackfilled').mockResolvedValue(undefined);
    });

    it('goes on from the new start when the scope changed during the last batch', async () => {
      mocks.partnerOrigin.advanceBackfill.mockResolvedValue(false);

      await sut.handleBackfill({ sharedById: SHARER_ID, sharedWithId: MEMBER_ID });

      expect(mocks.partnerOrigin.advanceBackfill).toHaveBeenCalledWith(SHARER_ID, MEMBER_ID, {
        version: 'v1',
        cursor: ASSET_1,
        processed: 1,
        state: PartnerBackfillState.Done,
      });
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.PartnerBackfill,
        data: { sharedById: SHARER_ID, sharedWithId: MEMBER_ID },
      });
    });

    it('copies an item again after the queued deletion of the copy removed before', async () => {
      mocks.partnerOrigin.advanceBackfill.mockResolvedValue(true);
      mocks.partnerOrigin.getSourceIdsAwaitingDeletion.mockResolvedValue([ASSET_1]);

      await sut.handleBackfill({ sharedById: SHARER_ID, sharedWithId: MEMBER_ID });

      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        {
          name: JobName.PartnerCopyAsset,
          data: { sourceAssetId: ASSET_1, targetOwnerId: MEMBER_ID, partnerSharedById: SHARER_ID },
        },
      ]);
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });
  });

  it('stops every copy of what a member leaving takes out of the space, not only their own', async () => {
    await endSpaceMemberSync({ partnerOrigin: mocks.partnerOrigin as never }, SPACE_ID, SHARER_ID, {
      lockedOwners: [],
      syncedUsers: [],
    });

    expect(mocks.partnerOrigin.stopSpaceFollowing).toHaveBeenCalledWith(SPACE_ID, SHARER_ID);
    expect(mocks.partnerOrigin.stopUnlinkedSpaceAlbumFollowing).toHaveBeenCalledWith(SPACE_ID);
    expect(mocks.partnerOrigin.stopSpaceAssetFollowing).toHaveBeenCalledWith(SPACE_ID);
  });

  describe('copySpaceAsset', () => {
    const activeSync = {
      spaceId: SPACE_ID,
      userId: MEMBER_ID,
      syncAlbums: true,
      state: PartnerBackfillState.Running,
      cursor: null,
      total: 1,
      done: 0,
      version: 'v1',
    };

    const mockEligibleSource = (overrides: Record<string, unknown> = {}) => {
      const asset = {
        ...getForAsset(
          AssetFactory.create({
            id: ASSET_1,
            ownerId: SHARER_ID,
            status: AssetStatus.Active,
            visibility: AssetVisibility.Timeline,
            libraryScope: LibraryScope.Personal,
            libraryId: null,
            isExternal: false,
            isOffline: false,
            deletedAt: null,
            is_nsfw: false,
            livePhotoVideoId: null,
            ...overrides,
          }),
        ),
        ...overrides,
      };
      mocks.asset.getById.mockResolvedValue(asset as never);
      return asset;
    };

    beforeEach(() => {
      mocks.partnerOrigin.getSpaceSync.mockResolvedValue(activeSync);
      mocks.partnerOrigin.isAssetInSpace.mockResolvedValue(true);
      mocks.partnerOrigin.getOrigin.mockResolvedValue(undefined);
      mocks.partnerOrigin.libraryHasChecksum.mockResolvedValue(false);
      mocks.partnerOrigin.hasEverCopied.mockResolvedValue(false);
      mocks.physicalFile.ensureOriginalPhysicalFile.mockResolvedValue({
        id: newUuid(),
        path: '/uploads/a.jpg',
      } as never);
      mocks.partnerOrigin.insertAssetCopy.mockResolvedValue(COPY_1);
      mocks.partnerOrigin.getFollowingAlbumCopiesHolding.mockResolvedValue([]);
      mocks.person.getFaceFolderExcludedAssetIds.mockResolvedValue(new Set());
      mocks.person.lockOwnerFaceWrites.mockResolvedValue(undefined);
      mocks.person.withMergeWrite.mockImplementation(async (fn) => fn());
    });

    it('tries a space copy again later while the copy removed before is still being deleted', async () => {
      const data = { spaceId: SPACE_ID, sourceAssetId: ASSET_1, targetOwnerId: MEMBER_ID };
      mocks.partnerOrigin.getSpaceSync.mockResolvedValue({ ...activeSync, syncAlbums: false });
      vi.spyOn(sut, 'copySpaceAsset').mockResolvedValue(undefined);

      await sut.handleSpaceCopyAsset(data);
      expect(mocks.job.queue).not.toHaveBeenCalled();

      mocks.partnerOrigin.getSourceIdsAwaitingDeletion.mockResolvedValue([ASSET_1]);
      await sut.handleSpaceCopyAsset(data);
      expect(mocks.partnerOrigin.getSourceIdsAwaitingDeletion).toHaveBeenLastCalledWith([ASSET_1], MEMBER_ID);
      expect(mocks.job.queue).toHaveBeenCalledExactlyOnceWith({
        name: JobName.SharedSpaceCopyAsset,
        data: { ...data, delay: COPY_AFTER_DELETION_MS },
      });
    });

    it('copies an eligible space asset with sharedSpaceId and copies faces with person names', async () => {
      mockEligibleSource();
      const copyLockReason = vi.fn().mockResolvedValue(undefined);
      const copyFaces = vi.fn().mockResolvedValue(undefined);
      const createSpy = vi.spyOn(BaseService, 'create').mockImplementation((cls: unknown) => {
        if (cls === PartnerLockService) {
          return { getCopyLockReason: copyLockReason, mirrorLockedState: vi.fn() } as never;
        }
        if (cls === PartnerPeopleService) {
          return { copyFaces } as never;
        }
        throw new Error(`Unexpected BaseService.create: ${String(cls)}`);
      });

      const copyId = await sut.copySpaceAsset(SPACE_ID, ASSET_1, MEMBER_ID);

      expect(copyId).toBe(COPY_1);
      expect(mocks.partnerOrigin.insertAssetCopy).toHaveBeenCalledWith(
        expect.objectContaining({
          sourceAssetId: ASSET_1,
          ownerId: MEMBER_ID,
          rootOwnerId: SHARER_ID,
          partnerSharedById: null,
          sharedSpaceId: SPACE_ID,
        }),
      );
      expect(copyFaces).toHaveBeenCalledWith(
        expect.objectContaining({
          sourceAssetId: ASSET_1,
          targetAssetId: COPY_1,
          targetOwnerId: MEMBER_ID,
          partnerSharedById: null,
          sharedSpaceId: SPACE_ID,
          sourceOwnerId: SHARER_ID,
        }),
      );
      createSpy.mockRestore();
    });

    it('rejects Locked, NSFW, and rule-locked items from space sync', async () => {
      mockEligibleSource({ visibility: AssetVisibility.Locked });
      expect(await sut.copySpaceAsset(SPACE_ID, ASSET_1, MEMBER_ID)).toBeUndefined();

      mockEligibleSource({ is_nsfw: true });
      expect(await sut.copySpaceAsset(SPACE_ID, ASSET_1, MEMBER_ID)).toBeUndefined();

      mockEligibleSource();
      const createSpy = vi.spyOn(BaseService, 'create').mockReturnValue({
        getCopyLockReason: vi.fn().mockResolvedValue(AssetLockReason.Marked),
      } as never);
      expect(await sut.copySpaceAsset(SPACE_ID, ASSET_1, MEMBER_ID)).toBeUndefined();
      expect(mocks.partnerOrigin.insertAssetCopy).not.toHaveBeenCalled();
      createSpy.mockRestore();
    });

    it('copies Locked and rule-locked items already Locked when the source owner opted into space Locked sync', async () => {
      mockEligibleSource({ visibility: AssetVisibility.Locked });
      mocks.partnerOrigin.isSpaceLockedSyncEnabled.mockResolvedValue(true);
      mocks.user.isGuardian.mockResolvedValue(false);
      const copyLockReason = vi.fn().mockResolvedValue(AssetLockReason.Marked);
      const noteLockedCopy = vi.fn().mockResolvedValue(undefined);
      const mirrorLockedState = vi.fn().mockResolvedValue('unchanged');
      const copyFaces = vi.fn().mockResolvedValue(undefined);
      const createSpy = vi.spyOn(BaseService, 'create').mockImplementation((cls: unknown) => {
        if (cls === PartnerLockService) {
          return { getCopyLockReason: copyLockReason, noteLockedCopy, mirrorLockedState } as never;
        }
        if (cls === PartnerPeopleService) {
          return { copyFaces } as never;
        }
        throw new Error(`Unexpected BaseService.create: ${String(cls)}`);
      });

      const copyId = await sut.copySpaceAsset(SPACE_ID, ASSET_1, MEMBER_ID);

      expect(copyId).toBe(COPY_1);
      expect(mocks.partnerOrigin.insertAssetCopy).toHaveBeenCalledWith(
        expect.objectContaining({
          sourceAssetId: ASSET_1,
          ownerId: MEMBER_ID,
          sharedSpaceId: SPACE_ID,
          lockReason: AssetLockReason.Marked,
        }),
      );
      expect(noteLockedCopy).toHaveBeenCalledWith(MEMBER_ID);
      createSpy.mockRestore();
    });

    it('refuses to sync a child account Locked item to a guardian even when opted in', async () => {
      mockEligibleSource({ visibility: AssetVisibility.Locked });
      mocks.partnerOrigin.isSpaceLockedSyncEnabled.mockResolvedValue(true);
      mocks.user.isGuardian.mockResolvedValue(true);
      const createSpy = vi.spyOn(BaseService, 'create').mockReturnValue({
        getCopyLockReason: vi.fn().mockResolvedValue(AssetLockReason.Marked),
      } as never);

      expect(await sut.copySpaceAsset(SPACE_ID, ASSET_1, MEMBER_ID)).toBeUndefined();
      expect(mocks.partnerOrigin.insertAssetCopy).not.toHaveBeenCalled();
      createSpy.mockRestore();
    });

    it('skips when sync is stopped or asset belongs to the target member', async () => {
      mockEligibleSource({ ownerId: MEMBER_ID });
      expect(await sut.copySpaceAsset(SPACE_ID, ASSET_1, MEMBER_ID)).toBeUndefined();

      mockEligibleSource();
      mocks.partnerOrigin.getSpaceSync.mockResolvedValue({ ...activeSync, state: PartnerBackfillState.Stopped });
      expect(await sut.copySpaceAsset(SPACE_ID, ASSET_1, MEMBER_ID)).toBeUndefined();
    });
  });

  describe('copySpaceAlbum', () => {
    it('copies a linked album using direct membership check and only in-space intersection assets', async () => {
      mocks.partnerOrigin.getSpaceSync.mockResolvedValue({
        spaceId: SPACE_ID,
        userId: MEMBER_ID,
        syncAlbums: true,
        state: PartnerBackfillState.Done,
        cursor: null,
        total: 1,
        done: 1,
        version: 'v1',
      });
      mocks.partnerOrigin.isAlbumLinkedInSpace.mockResolvedValue(true);
      mocks.partnerOrigin.getAlbumForCopy.mockResolvedValue({
        id: ALBUM_1,
        ownerId: SHARER_ID,
        albumName: 'Summer',
        description: 'Trip',
        order: 'desc',
        albumThumbnailAssetId: ASSET_1,
        icon: null,
        color: null,
        kind: AlbumKind.Album,
        deletedAt: null,
      } as never);
      mocks.partnerOrigin.getOrigin.mockResolvedValue(undefined);
      mocks.partnerOrigin.isDirectAlbumMember.mockResolvedValue(false);
      mocks.partnerOrigin.getCopyId.mockImplementation((kind, id) =>
        Promise.resolve(kind === 'album' ? undefined : id === ASSET_1 ? COPY_1 : undefined),
      );
      mocks.partnerOrigin.hasAlbumCopyOfRoot.mockResolvedValue(false);
      mocks.partnerOrigin.getSpaceAlbumAssetCopyIds.mockResolvedValue([COPY_1]);
      mocks.partnerOrigin.isAssetInSpace.mockResolvedValue(true);
      mocks.partnerOrigin.createAlbumCopy.mockResolvedValue(ALBUM_COPY_1);

      const result = await sut.copySpaceAlbum(SPACE_ID, ALBUM_1, MEMBER_ID);

      expect(result).toBe(ALBUM_COPY_1);
      expect(mocks.partnerOrigin.isDirectAlbumMember).toHaveBeenCalledWith(ALBUM_1, MEMBER_ID);
      expect(mocks.partnerOrigin.getSpaceAlbumAssetCopyIds).toHaveBeenCalledWith(SPACE_ID, ALBUM_1, MEMBER_ID);
      expect(mocks.partnerOrigin.createAlbumCopy).toHaveBeenCalledWith(
        {
          sourceId: ALBUM_1,
          ownerId: MEMBER_ID,
          rootOwnerId: SHARER_ID,
          partnerSharedById: null,
          sharedSpaceId: SPACE_ID,
        },
        expect.any(Function),
      );
    });

    it('skips when syncAlbums is false or member is already a direct album member', async () => {
      mocks.partnerOrigin.getSpaceSync.mockResolvedValue({
        spaceId: SPACE_ID,
        userId: MEMBER_ID,
        syncAlbums: false,
        state: PartnerBackfillState.Done,
        cursor: null,
        total: 1,
        done: 1,
        version: 'v1',
      });
      expect(await sut.copySpaceAlbum(SPACE_ID, ALBUM_1, MEMBER_ID)).toBeUndefined();

      mocks.partnerOrigin.getSpaceSync.mockResolvedValue({
        spaceId: SPACE_ID,
        userId: MEMBER_ID,
        syncAlbums: true,
        state: PartnerBackfillState.Done,
        cursor: null,
        total: 1,
        done: 1,
        version: 'v1',
      });
      mocks.partnerOrigin.isAlbumLinkedInSpace.mockResolvedValue(true);
      mocks.partnerOrigin.getAlbumForCopy.mockResolvedValue({
        id: ALBUM_1,
        ownerId: SHARER_ID,
        kind: AlbumKind.Album,
        deletedAt: null,
      } as never);
      mocks.partnerOrigin.isDirectAlbumMember.mockResolvedValue(true);

      expect(await sut.copySpaceAlbum(SPACE_ID, ALBUM_1, MEMBER_ID)).toBeUndefined();
      expect(mocks.partnerOrigin.createAlbumCopy).not.toHaveBeenCalled();
    });
  });

  describe('handleSpaceCopyAsset & handleSpaceSyncBackfill', () => {
    it('updates following linked albums even when the member already owns the added asset', async () => {
      mocks.partnerOrigin.getSpaceSync.mockResolvedValue({
        spaceId: SPACE_ID,
        userId: MEMBER_ID,
        syncAlbums: true,
        state: PartnerBackfillState.Done,
        cursor: null,
        total: 1,
        done: 1,
        version: 'v1',
      });
      mocks.partnerOrigin.isAssetInSpace.mockResolvedValue(true);
      mocks.asset.getById.mockResolvedValue(getForAsset(AssetFactory.create({ id: ASSET_1, ownerId: MEMBER_ID })));
      mocks.partnerOrigin.getSpaceLinkedAlbumIdsHolding.mockResolvedValue([ALBUM_1]);
      mocks.partnerOrigin.getCopyId.mockResolvedValue(ALBUM_COPY_1);
      mocks.partnerOrigin.withFollowingOrigin.mockImplementation(async (_kind, _src, id, fn) => {
        await fn({
          id,
          sourceId: ALBUM_1,
          ownerId: MEMBER_ID,
          rootOwnerId: SHARER_ID,
          partnerSharedById: null,
          sharedSpaceId: SPACE_ID,
          following: true,
          overriddenFields: [],
        });
      });
      mocks.partnerOrigin.getSpaceAlbumAssetCopyIds.mockResolvedValue([ASSET_1]);
      mocks.partnerOrigin.getAlbumAssetIds.mockResolvedValue([]);

      const status = await sut.handleSpaceCopyAsset({
        spaceId: SPACE_ID,
        sourceAssetId: ASSET_1,
        targetOwnerId: MEMBER_ID,
      });

      expect(status).toBe(JobStatus.Skipped);
      expect(mocks.album.addAssetIds).toHaveBeenCalledWith(ALBUM_COPY_1, [ASSET_1]);
    });

    it('copies eligible assets and linked albums on the final backfill batch', async () => {
      mocks.partnerOrigin.getSpaceSync.mockResolvedValue({
        spaceId: SPACE_ID,
        userId: MEMBER_ID,
        syncAlbums: true,
        state: PartnerBackfillState.Pending,
        cursor: null,
        total: 1,
        done: 0,
        version: 'v1',
      });
      mocks.partnerOrigin.getSpaceEligibleAssetIdsAfter.mockResolvedValue([ASSET_1]);
      mocks.partnerOrigin.getSpaceLinkedAlbumIds.mockResolvedValue([ALBUM_1]);
      mocks.partnerOrigin.advanceSpaceSync.mockResolvedValue(true);
      const copyAssetSpy = vi.spyOn(sut, 'copySpaceAsset').mockResolvedValue(COPY_1);
      const copyAlbumSpy = vi.spyOn(sut, 'copySpaceAlbum').mockResolvedValue(ALBUM_COPY_1);

      const status = await sut.handleSpaceSyncBackfill({ spaceId: SPACE_ID, userId: MEMBER_ID });

      expect(status).toBe(JobStatus.Success);
      expect(copyAssetSpy).toHaveBeenCalledWith(SPACE_ID, ASSET_1, MEMBER_ID);
      expect(copyAlbumSpy).toHaveBeenCalledWith(SPACE_ID, ALBUM_1, MEMBER_ID);
      expect(mocks.partnerOrigin.advanceSpaceSync).toHaveBeenCalledWith(SPACE_ID, MEMBER_ID, {
        version: 'v1',
        cursor: ASSET_1,
        processed: 1,
        state: PartnerBackfillState.Done,
      });
      expect(mocks.job.queue).not.toHaveBeenCalled();

      // an album linked while the batch ran restarted the sync: another batch starts from the beginning
      mocks.partnerOrigin.advanceSpaceSync.mockResolvedValue(false);
      await sut.handleSpaceSyncBackfill({ spaceId: SPACE_ID, userId: MEMBER_ID });
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.SharedSpaceSyncBackfill,
        data: { spaceId: SPACE_ID, userId: MEMBER_ID },
      });
    });
  });

  it('copies a new item to members syncing a space that holds it, once its metadata is first read', async () => {
    mocks.partnerOrigin.getSpaceSyncsForAsset.mockResolvedValue([{ spaceId: SPACE_ID, userId: MEMBER_ID }]);
    await sut.onAssetMetadataExtracted({ assetId: ASSET_1, userId: SHARER_ID, firstExtraction: false });
    expect(mocks.job.queueAll).not.toHaveBeenCalled();
    await sut.onAssetMetadataExtracted({ assetId: ASSET_1, userId: SHARER_ID, firstExtraction: true });
    expect(mocks.job.queueAll).toHaveBeenCalledWith([
      {
        name: JobName.SharedSpaceCopyAsset,
        data: { spaceId: SPACE_ID, sourceAssetId: ASSET_1, targetOwnerId: MEMBER_ID },
      },
    ]);
  });

  describe('handlePropagate for shared space copies', () => {
    it('never sends the sensitive flag to shared-space copies and respects overriddenFields', async () => {
      mocks.asset.getById.mockResolvedValue(getForAsset(AssetFactory.create({ id: ASSET_1, ownerId: SHARER_ID })));
      mocks.partnerOrigin.getFollowers.mockResolvedValue([
        {
          id: COPY_1,
          sourceId: ASSET_1,
          ownerId: MEMBER_ID,
          rootOwnerId: SHARER_ID,
          partnerSharedById: null,
          sharedSpaceId: SPACE_ID,
          following: true,
          overriddenFields: [AssetOriginField.Description],
        },
      ]);
      mocks.partnerOrigin.withFollowingOrigin.mockImplementation(async (_kind, _src, _id, fn) => {
        await fn({
          id: COPY_1,
          sourceId: ASSET_1,
          ownerId: MEMBER_ID,
          rootOwnerId: SHARER_ID,
          partnerSharedById: null,
          sharedSpaceId: SPACE_ID,
          following: true,
          overriddenFields: [AssetOriginField.Description],
        });
      });
      const mirrorLockedState = vi.fn();
      const getCopyLockReason = vi.fn().mockResolvedValue(undefined);
      const createSpy = vi
        .spyOn(BaseService, 'create')
        .mockReturnValue({ getCopyLockReason, mirrorLockedState } as never);

      await sut.handlePropagate({
        kind: 'asset',
        sourceId: ASSET_1,
        fields: [AssetOriginField.Description, AssetOriginField.DateTimeOriginal],
      });

      expect(mocks.partnerOrigin.applyAssetFields).toHaveBeenCalledWith(
        ASSET_1,
        COPY_1,
        [AssetOriginField.DateTimeOriginal],
        { allowLockedVisibility: false },
      );

      // whatever may have unlocked it sends the edits held back meanwhile
      vi.spyOn(sut as unknown as { copyTags: () => Promise<void> }, 'copyTags').mockResolvedValue();
      mocks.person.getFaceFolderExcludedAssetIds.mockResolvedValue(new Set([ASSET_1]));
      await sut.handlePropagate({ kind: 'asset', sourceId: ASSET_1, fields: [AssetOriginField.Visibility] });
      const caughtUp = mocks.partnerOrigin.applyAssetFields.mock.lastCall![2];
      expect(caughtUp.toSorted()).toEqual(
        Object.values(AssetOriginField)
          .filter((field) => field !== AssetOriginField.Sensitive && field !== AssetOriginField.Description)
          .toSorted(),
      );
      // the copy was locked with its source (FL-2445): the source may be shown again, so it unlocks
      expect(mirrorLockedState).toHaveBeenCalledTimes(1);
      createSpy.mockRestore();
    });

    it.each([
      ['Locked', { visibility: AssetVisibility.Locked }, undefined],
      ['sensitive', { is_nsfw: true }, undefined],
      ['hidden by a rule', {}, AssetLockReason.Detected],
    ])('only locks the copy of a %s item whose owner does not share Locked items', async (_, source, reason) => {
      mocks.asset.getById.mockResolvedValue({
        ...getForAsset(AssetFactory.create({ id: ASSET_1, ownerId: SHARER_ID })),
        ...source,
      });
      mocks.partnerOrigin.getFollowers.mockResolvedValue([
        {
          id: COPY_1,
          sourceId: ASSET_1,
          ownerId: MEMBER_ID,
          rootOwnerId: SHARER_ID,
          partnerSharedById: null,
          sharedSpaceId: SPACE_ID,
          following: true,
          overriddenFields: [],
        },
      ]);
      mocks.asset.getLockReasons.mockResolvedValue([]);
      const createSpy = vi.spyOn(BaseService, 'create');
      if (reason) {
        createSpy.mockReturnValue({
          getCopyLockReason: vi.fn().mockResolvedValue(reason),
          mirrorLockedState: () => mocks.asset.lock([COPY_1], reason, null),
        } as never);
      }
      mocks.asset.lock.mockResolvedValue([COPY_1]);
      mocks.user.getMetadata.mockResolvedValue([]);
      mocks.user.hasPinCode.mockResolvedValue(true);

      await sut.handlePropagate({
        kind: 'asset',
        sourceId: ASSET_1,
        fields: [AssetOriginField.Description, AssetOriginField.Tags],
      });

      expect(mocks.partnerOrigin.applyAssetFields).not.toHaveBeenCalled();
      expect(mocks.asset.lock).toHaveBeenCalledWith([COPY_1], expect.any(String), null);
      // the copy's own copies are locked with it
      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        { name: JobName.PartnerPropagate, data: { kind: 'asset', sourceId: COPY_1, fields: ['visibility'] } },
      ]);
      createSpy.mockRestore();
    });

    it('mirrors Sensitive and Locked visibility onto shared-space copies when the source owner opted into space Locked sync', async () => {
      mocks.asset.getById.mockResolvedValue(getForAsset(AssetFactory.create({ id: ASSET_1, ownerId: SHARER_ID })));
      mocks.partnerOrigin.isSpaceLockedSyncEnabled.mockResolvedValue(true);
      mocks.partnerOrigin.getFollowers.mockResolvedValue([
        {
          id: COPY_1,
          sourceId: ASSET_1,
          ownerId: MEMBER_ID,
          rootOwnerId: SHARER_ID,
          partnerSharedById: null,
          sharedSpaceId: SPACE_ID,
          following: true,
          overriddenFields: [],
        },
      ]);
      mocks.partnerOrigin.withFollowingOrigin.mockImplementation(async (_kind, _src, _id, fn) => {
        await fn({
          id: COPY_1,
          sourceId: ASSET_1,
          ownerId: MEMBER_ID,
          rootOwnerId: SHARER_ID,
          partnerSharedById: null,
          sharedSpaceId: SPACE_ID,
          following: true,
          overriddenFields: [],
        });
      });
      const mirrorLockedState = vi.fn().mockResolvedValue('locked');
      const createSpy = vi.spyOn(BaseService, 'create').mockReturnValue({ mirrorLockedState } as never);

      await sut.handlePropagate({
        kind: 'asset',
        sourceId: ASSET_1,
        fields: [AssetOriginField.Sensitive, AssetOriginField.Visibility],
      });

      expect(mocks.partnerOrigin.applyAssetFields).toHaveBeenCalledWith(
        ASSET_1,
        COPY_1,
        [AssetOriginField.Sensitive, AssetOriginField.Visibility],
        { allowLockedVisibility: true },
      );
      expect(mirrorLockedState).toHaveBeenCalledWith({
        sourceAssetId: ASSET_1,
        sourceOwnerId: SHARER_ID,
        targetAssetId: COPY_1,
        targetOwnerId: MEMBER_ID,
        lockSensitive: true,
      });
      createSpy.mockRestore();
    });

    it('uses shared-space membership intersection when propagating space album membership', async () => {
      mocks.partnerOrigin.getFollowers.mockResolvedValue([
        {
          id: ALBUM_COPY_1,
          sourceId: ALBUM_1,
          ownerId: MEMBER_ID,
          rootOwnerId: SHARER_ID,
          partnerSharedById: null,
          sharedSpaceId: SPACE_ID,
          following: true,
          overriddenFields: [],
        },
      ]);
      mocks.partnerOrigin.getAlbumForCopy.mockResolvedValue({
        id: ALBUM_1,
        ownerId: SHARER_ID,
        albumName: 'Updated',
        description: '',
        kind: AlbumKind.Album,
        albumThumbnailAssetId: null,
        icon: null,
        color: null,
      } as never);
      mocks.partnerOrigin.withFollowingOrigin.mockImplementation(async (_kind, _src, _id, fn) => {
        await fn({
          id: ALBUM_COPY_1,
          sourceId: ALBUM_1,
          ownerId: MEMBER_ID,
          rootOwnerId: SHARER_ID,
          partnerSharedById: null,
          sharedSpaceId: SPACE_ID,
          following: true,
          overriddenFields: [],
        });
      });
      mocks.partnerOrigin.getSpaceAlbumAssetCopyIds.mockResolvedValue([COPY_1]);
      mocks.partnerOrigin.getAlbumAssetIds.mockResolvedValue([]);

      await sut.handlePropagate({
        kind: 'album',
        sourceId: ALBUM_1,
        fields: [AlbumOriginField.Membership, AlbumOriginField.Title, AlbumOriginField.Parent],
      });

      expect(mocks.partnerOrigin.getSpaceAlbumAssetCopyIds).toHaveBeenCalledWith(SPACE_ID, ALBUM_1, MEMBER_ID);
      expect(mocks.album.addAssetIds).toHaveBeenCalledWith(ALBUM_COPY_1, [COPY_1]);
      expect(mocks.album.update).toHaveBeenCalledWith(
        ALBUM_COPY_1,
        expect.objectContaining({ albumName: 'Updated' }),
        MEMBER_ID,
      );
      expect(mocks.album.followParent).not.toHaveBeenCalled();

      // Locked, trashed or gone from the space: the copy keeps what it has
      mocks.album.addAssetIds.mockClear();
      mocks.album.update.mockClear();
      mocks.partnerOrigin.isAlbumLinkedInSpace.mockResolvedValue(false);
      mocks.partnerOrigin.getSpaceAlbumAssetCopyIds.mockResolvedValue([]);
      mocks.partnerOrigin.getAlbumAssetIds.mockResolvedValue([COPY_1]);
      await sut.handlePropagate({
        kind: 'album',
        sourceId: ALBUM_1,
        fields: [AlbumOriginField.Membership, AlbumOriginField.Title],
      });
      expect(mocks.album.removeAssetIds).not.toHaveBeenCalled();
      expect(mocks.album.update).not.toHaveBeenCalled();
    });
  });

  describe('handleRemoveSpaceCopies', () => {
    it('removes synced space copies, clears origins, deletes copied albums, and cleans up orphaned people', async () => {
      mocks.partnerOrigin.getSpaceCopyCleanup.mockResolvedValue({
        ownerId: MEMBER_ID,
        targetId: SPACE_ID,
        state: CopyCleanupState.Pending,
        cursor: null,
        total: 1,
        done: 0,
      });
      mocks.partnerOrigin.getSpaceCopyAssetBatch.mockResolvedValue([COPY_1]);
      mocks.partnerOrigin.getSpaceCopiedAlbumIds.mockResolvedValue([ALBUM_COPY_1]);

      const status = await sut.handleRemoveSpaceCopies({ ownerId: MEMBER_ID, sharedSpaceId: SPACE_ID });

      expect(status).toBe(JobStatus.Success);
      expect(mocks.asset.updateAll).toHaveBeenCalledWith(
        [COPY_1],
        expect.objectContaining({ status: AssetStatus.Deleted, deletedAt: expect.any(Date) }),
      );
      expect(mocks.partnerOrigin.clearSpaceAssetOrigins).toHaveBeenCalledWith(MEMBER_ID, SPACE_ID, [COPY_1]);
      expect(mocks.partnerOrigin.clearSpaceAssetOrigins).toHaveBeenCalledWith(MEMBER_ID, SPACE_ID);
      expect(mocks.album.delete).toHaveBeenCalledWith(ALBUM_COPY_1);
      expect(mocks.partnerOrigin.clearSpaceAlbumOrigins).toHaveBeenCalledWith(MEMBER_ID, SPACE_ID);
      expect(mocks.partnerOrigin.cleanupSpacePeople).toHaveBeenCalledWith(MEMBER_ID, SPACE_ID);
      expect(mocks.partnerOrigin.advanceSpaceCopyCleanup).toHaveBeenCalledWith(MEMBER_ID, SPACE_ID, {
        cursor: COPY_1,
        processed: 1,
        state: CopyCleanupState.Done,
      });
    });

    it('ends instead of deleting live copies once the sync is on again', async () => {
      mocks.partnerOrigin.getSpaceCopyCleanup.mockResolvedValue({
        ownerId: MEMBER_ID,
        targetId: SPACE_ID,
        state: CopyCleanupState.Running,
        cursor: null,
        total: 1,
        done: 0,
      });
      mocks.partnerOrigin.getSpaceCopyAssetBatch.mockResolvedValue([COPY_1]);
      mocks.partnerOrigin.getSpaceSync.mockResolvedValue({ state: PartnerBackfillState.Running } as never);

      const status = await sut.handleRemoveSpaceCopies({ ownerId: MEMBER_ID, sharedSpaceId: SPACE_ID });

      expect(status).toBe(JobStatus.Skipped);
      expect(mocks.asset.updateAll).not.toHaveBeenCalled();
      expect(mocks.partnerOrigin.advanceSpaceCopyCleanup).toHaveBeenCalledExactlyOnceWith(MEMBER_ID, SPACE_ID, {
        cursor: null,
        processed: 0,
        state: CopyCleanupState.Done,
      });
    });
  });
});
