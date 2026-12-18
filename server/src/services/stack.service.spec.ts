import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { AssetVisibility, JobName, Permission } from 'src/enum.js';
import { StackService } from 'src/services/stack.service.js';
import { AssetFactory } from 'test/factories/asset.factory.js';
import { AuthFactory } from 'test/factories/auth.factory.js';
import { StackFactory } from 'test/factories/stack.factory.js';
import { authStub } from 'test/fixtures/auth.stub.js';
import { getForStack } from 'test/mappers.js';
import { newUuid } from 'test/small.factory.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

describe(StackService.name, () => {
  let sut: StackService;
  let mocks: ServiceMocks;

  beforeEach(() => {
    ({ sut, mocks } = newTestService(StackService));
  });

  it('should be defined', () => {
    expect(sut).toBeDefined();
  });

  describe('runAutoStack', () => {
    it('queues automatic stacking for the signed-in account', async () => {
      await sut.runAutoStack(authStub.user1);
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.AutoStack,
        data: { userId: authStub.user1.user.id },
      });
    });

    it('rejects an API key that lacks stack.update or asset.update', async () => {
      const auth = AuthFactory.from()
        .apiKey({ permissions: [Permission.StackCreate] })
        .build();
      await expect(sut.runAutoStack(auth)).rejects.toBeInstanceOf(ForbiddenException);
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });

    it('allows an API key with stack.create, stack.update, and asset.update', async () => {
      const auth = AuthFactory.from()
        .apiKey({ permissions: [Permission.StackCreate, Permission.StackUpdate, Permission.AssetUpdate] })
        .build();
      await sut.runAutoStack(auth);
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.AutoStack,
        data: { userId: auth.user.id },
      });
    });
  });

  describe('search', () => {
    it('should search stacks', async () => {
      const auth = AuthFactory.create();
      const asset = AssetFactory.from().exif().build();
      const stack = StackFactory.from()
        .primaryAsset(asset, (builder) => builder.exif())
        .build();
      mocks.stack.search.mockResolvedValue([getForStack(stack)]);

      await sut.search(auth, { primaryAssetId: asset.id });
      expect(mocks.stack.search).toHaveBeenCalledWith({
        ownerId: auth.user.id,
        primaryAssetId: asset.id,
      });
    });

    it('should hide private NSFW stack assets when requested', async () => {
      const auth = { ...AuthFactory.create(), hideNsfwAssets: true };
      const asset = AssetFactory.from().exif().build();
      const stack = StackFactory.from()
        .primaryAsset(asset, (builder) => builder.exif())
        .build();
      mocks.stack.search.mockResolvedValue([getForStack(stack)]);

      await sut.search(auth, { primaryAssetId: asset.id });
      expect(mocks.stack.search).toHaveBeenCalledWith({
        ownerId: auth.user.id,
        primaryAssetId: asset.id,
        excludeNsfw: true,
      });
    });

    it('should name the caller as the Locked owner only in an elevated session (FL-34)', async () => {
      const auth = AuthFactory.from().session({ hasElevatedPermission: true }).build();
      mocks.stack.search.mockResolvedValue([]);

      await sut.search(auth, {});
      expect(mocks.stack.search).toHaveBeenCalledWith({
        ownerId: auth.user.id,
        primaryAssetId: undefined,
        lockedOwnerId: auth.user.id,
      });
    });

    it('should never map a Locked member the viewer has not unlocked (FL-34)', async () => {
      const auth = AuthFactory.create();
      const primary = AssetFactory.from({ ownerId: auth.user.id }).exif().build();
      const locked = AssetFactory.from({ ownerId: auth.user.id, visibility: AssetVisibility.Locked }).exif().build();
      const stack = StackFactory.from()
        .primaryAsset(primary, (builder) => builder.exif())
        .asset(locked, (builder) => builder.exif())
        .build();
      mocks.stack.search.mockResolvedValue([getForStack(stack)]);

      await expect(sut.search(auth, {})).resolves.toEqual([
        expect.objectContaining({ primaryAssetId: primary.id, assets: [expect.objectContaining({ id: primary.id })] }),
      ]);
    });
  });

  describe('stackSimilar (FL-1971)', () => {
    const at = (iso: string, extra: Record<string, unknown> = {}) => ({
      id: newUuid(),
      ownerId: authStub.user1.user.id,
      fileCreatedAt: new Date(iso),
      originalFileName: 'IMG_1.JPG',
      visibility: AssetVisibility.Timeline,
      isLocked: false,
      stackId: null,
      deletedAt: null,
      ...extra,
    });

    beforeEach(() => {
      vi.spyOn(sut, 'create').mockResolvedValue({} as never);
    });

    it('stacks a burst with the photo taken first on top, and leaves out Locked photos', async () => {
      const photo = at('2026-01-01T10:00:01Z');
      const earlier = at('2026-01-01T10:00:00Z');
      const locked = at('2026-01-01T10:00:02Z', { visibility: AssetVisibility.Locked });
      mocks.asset.getByIds.mockResolvedValue([photo] as never);
      mocks.search.searchMetadata.mockResolvedValue({ items: [photo, earlier, locked], hasNextPage: false } as never);

      await expect(sut.stackSimilar(authStub.user1, { assetId: photo.id, seconds: 2 })).resolves.toEqual({
        stacked: 2,
      });
      expect(mocks.search.searchMetadata).toHaveBeenCalledWith(
        { page: 1, size: 50 },
        expect.objectContaining({
          userIds: [authStub.user1.user.id],
          takenAfter: new Date('2026-01-01T09:59:59Z'),
          takenBefore: new Date('2026-01-01T10:00:03Z'),
        }),
      );
      expect(sut.create).toHaveBeenCalledWith(authStub.user1, { assetIds: [earlier.id, photo.id] });
    });

    it('by name, stacks only files with the same name', async () => {
      const raw = at('2026-01-01T10:00:00Z', { originalFileName: 'DSCF0001.RAF' });
      const jpeg = at('2026-01-01T10:00:00Z', { originalFileName: 'dscf0001.jpg' });
      const other = at('2026-01-01T10:00:00Z', { originalFileName: 'DSCF0002.JPG' });
      mocks.asset.getByIds.mockResolvedValue([raw] as never);
      mocks.search.searchMetadata.mockResolvedValue({ items: [raw, jpeg, other], hasNextPage: false } as never);

      await sut.stackSimilar(authStub.user1, { assetId: raw.id, match: 'name' });
      expect(sut.create).toHaveBeenCalledWith(authStub.user1, { assetIds: [raw.id, jpeg.id] });
    });

    it("changes nothing for another person's photo, or when they are already one stack", async () => {
      const mine = at('2026-01-01T10:00:00Z', { stackId: 's1' });
      const twin = at('2026-01-01T10:00:00Z', { stackId: 's1' });
      mocks.asset.getByIds.mockResolvedValueOnce([{ ...mine, ownerId: newUuid() }] as never);
      await expect(sut.stackSimilar(authStub.user1, { assetId: mine.id })).resolves.toEqual({ stacked: 0 });

      mocks.asset.getByIds.mockResolvedValueOnce([mine] as never);
      mocks.search.searchMetadata.mockResolvedValue({ items: [mine, twin], hasNextPage: false } as never);
      await expect(sut.stackSimilar(authStub.user1, { assetId: mine.id })).resolves.toEqual({ stacked: 0 });
      expect(sut.create).not.toHaveBeenCalled();
    });
  });

  describe('create', () => {
    it('should require asset.update permissions', async () => {
      const auth = AuthFactory.create();
      const [primaryAsset, asset] = [AssetFactory.create(), AssetFactory.create()];

      await expect(sut.create(auth, { assetIds: [primaryAsset.id, asset.id] })).rejects.toBeInstanceOf(
        BadRequestException,
      );

      expect(mocks.access.asset.checkOwnerAccess).toHaveBeenCalled();
      expect(mocks.stack.create).not.toHaveBeenCalled();
    });

    it('should create a stack', async () => {
      const auth = AuthFactory.create();
      const [primaryAsset, asset] = [AssetFactory.from().exif().build(), AssetFactory.from().exif().build()];
      const stack = StackFactory.from()
        .primaryAsset(primaryAsset, (builder) => builder.exif())
        .asset(asset, (builder) => builder.exif())
        .build();

      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([primaryAsset.id, asset.id]));
      mocks.stack.create.mockResolvedValue({ ...getForStack(stack), lockedAssetIds: [] });

      await expect(sut.create(auth, { assetIds: [primaryAsset.id, asset.id] })).resolves.toEqual({
        id: stack.id,
        primaryAssetId: primaryAsset.id,
        assets: [expect.objectContaining({ id: primaryAsset.id }), expect.objectContaining({ id: asset.id })],
        isAutomatic: false,
      });

      expect(mocks.event.emit).toHaveBeenCalledWith('StackCreate', {
        stackId: stack.id,
        userId: auth.user.id,
      });
      expect(mocks.access.asset.checkOwnerAccess).toHaveBeenCalled();
      // nothing became Locked by joining the stack
      expect(mocks.person.getMissingThumbnailsForAssets).not.toHaveBeenCalled();
      expect(mocks.user.getLockedProfileImageSources).not.toHaveBeenCalled();
    });

    it('follows up on photos a Locked stack member locked with it (FL-53)', async () => {
      const auth = AuthFactory.create();
      const [primaryAsset, asset] = [AssetFactory.from().exif().build(), AssetFactory.from().exif().build()];
      const stack = StackFactory.from()
        .primaryAsset(primaryAsset, (builder) => builder.exif())
        .asset(asset, (builder) => builder.exif())
        .build();

      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([primaryAsset.id, asset.id]));
      // the primary was Locked, so the other photo became Locked with it
      mocks.stack.create.mockResolvedValue({ ...getForStack(stack), lockedAssetIds: [asset.id] });

      await sut.create(auth, { assetIds: [primaryAsset.id, asset.id] });

      // face thumbnails and profile pictures released by the photo the stack moved into Locked
      expect(mocks.person.getMissingThumbnailsForAssets).toHaveBeenCalledWith([asset.id]);
      expect(mocks.user.getLockedProfileImageSources).toHaveBeenCalled();
    });
  });

  describe('get', () => {
    it('should require stack.read permissions', async () => {
      await expect(sut.get(authStub.admin, 'stack-id')).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.access.stack.checkOwnerAccess).toHaveBeenCalled();
      expect(mocks.stack.getById).not.toHaveBeenCalled();
    });

    it('should fail if stack could not be found', async () => {
      mocks.access.stack.checkOwnerAccess.mockResolvedValue(new Set(['stack-id']));
      mocks.stack.getById.mockResolvedValue(void 0);

      await expect(sut.get(authStub.admin, 'stack-id')).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.access.stack.checkOwnerAccess).toHaveBeenCalled();
      expect(mocks.stack.getById).toHaveBeenCalledWith('stack-id');
    });

    it('should get stack', async () => {
      const auth = AuthFactory.create();
      const [primaryAsset, asset] = [AssetFactory.from().exif().build(), AssetFactory.from().exif().build()];
      const stack = StackFactory.from()
        .primaryAsset(primaryAsset, (builder) => builder.exif())
        .asset(asset, (builder) => builder.exif())
        .build();

      mocks.access.stack.checkOwnerAccess.mockResolvedValue(new Set([stack.id]));
      mocks.stack.getById.mockResolvedValue(getForStack(stack));

      await expect(sut.get(auth, stack.id)).resolves.toEqual({
        id: stack.id,
        primaryAssetId: primaryAsset.id,
        assets: [expect.objectContaining({ id: primaryAsset.id }), expect.objectContaining({ id: asset.id })],
        isAutomatic: false,
      });
      expect(mocks.access.stack.checkOwnerAccess).toHaveBeenCalled();
      expect(mocks.stack.getById).toHaveBeenCalledWith(stack.id);
    });

    it('should hide private NSFW assets from stack detail when requested', async () => {
      const auth = { ...AuthFactory.create(), hideNsfwAssets: true };
      const [primaryAsset, asset] = [AssetFactory.from().exif().build(), AssetFactory.from().exif().build()];
      const stack = StackFactory.from()
        .primaryAsset(primaryAsset, (builder) => builder.exif())
        .asset(asset, (builder) => builder.exif())
        .build();

      mocks.access.stack.checkOwnerAccess.mockResolvedValue(new Set([stack.id]));
      mocks.stack.getById.mockResolvedValue(getForStack(stack));

      await expect(sut.get(auth, stack.id)).resolves.toEqual({
        id: stack.id,
        primaryAssetId: primaryAsset.id,
        assets: [expect.objectContaining({ id: primaryAsset.id }), expect.objectContaining({ id: asset.id })],
        isAutomatic: false,
      });
      expect(mocks.access.stack.checkOwnerAccess).toHaveBeenCalledWith(auth.user.id, new Set([stack.id]), true);
      expect(mocks.stack.getById).toHaveBeenCalledWith(stack.id, { excludeNsfw: true });
    });
  });

  describe('update', () => {
    it('should require stack.update permissions', async () => {
      await expect(sut.update(AuthFactory.create(), 'stack-id', {})).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.stack.getById).not.toHaveBeenCalled();
      expect(mocks.stack.update).not.toHaveBeenCalled();
      expect(mocks.event.emit).not.toHaveBeenCalled();
    });

    it('should fail if stack could not be found', async () => {
      mocks.access.stack.checkOwnerAccess.mockResolvedValue(new Set(['stack-id']));
      mocks.stack.getById.mockResolvedValue(void 0);

      await expect(sut.update(AuthFactory.create(), 'stack-id', {})).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.stack.getById).toHaveBeenCalledWith('stack-id');
      expect(mocks.stack.update).not.toHaveBeenCalled();
      expect(mocks.event.emit).not.toHaveBeenCalled();
    });

    it('should fail if the provided primary asset id is not in the stack', async () => {
      const auth = AuthFactory.create();
      const stack = StackFactory.from()
        .primaryAsset({}, (builder) => builder.exif())
        .asset({}, (builder) => builder.exif())
        .build();

      mocks.access.stack.checkOwnerAccess.mockResolvedValue(new Set([stack.id]));
      mocks.stack.getById.mockResolvedValue(getForStack(stack));

      await expect(sut.update(auth, stack.id, { primaryAssetId: 'unknown-asset' })).rejects.toBeInstanceOf(
        BadRequestException,
      );

      expect(mocks.stack.getById).toHaveBeenCalledWith(stack.id);
      expect(mocks.stack.update).not.toHaveBeenCalled();
      expect(mocks.event.emit).not.toHaveBeenCalled();
    });

    it('should update stack', async () => {
      const auth = AuthFactory.create();
      const [primaryAsset, asset] = [AssetFactory.from().exif().build(), AssetFactory.from().exif().build()];
      const stack = StackFactory.from()
        .primaryAsset(primaryAsset, (builder) => builder.exif())
        .asset(asset, (builder) => builder.exif())
        .build();

      mocks.access.stack.checkOwnerAccess.mockResolvedValue(new Set([stack.id]));
      mocks.stack.getById.mockResolvedValue(getForStack(stack));
      mocks.stack.update.mockResolvedValue(getForStack(stack));

      await sut.update(auth, stack.id, { primaryAssetId: asset.id });

      expect(mocks.stack.getById).toHaveBeenCalledWith(stack.id);
      expect(mocks.stack.update).toHaveBeenCalledWith(
        stack.id,
        {
          id: stack.id,
          primaryAssetId: asset.id,
          // FL-953: the owner's pick is kept; automatic stacking stops choosing the top photo
          autoVersion: null,
        },
        undefined,
        auth,
        expect.any(Function),
      );
      expect(mocks.event.emit).toHaveBeenCalledWith('StackUpdate', {
        stackId: stack.id,
        userId: auth.user.id,
      });
    });

    it('awaits the durable stream wake and omits the legacy stack event after a sequenced commit', async () => {
      const auth = AuthFactory.create();
      const asset = AssetFactory.from().exif().build();
      const stack = StackFactory.from()
        .primaryAsset(asset, (builder) => builder.exif())
        .build();
      mocks.access.stack.checkOwnerAccess.mockResolvedValue(new Set([stack.id]));
      mocks.stack.getById.mockResolvedValue(getForStack(stack));
      mocks.stack.update.mockImplementation((_id, _update, _privacy, _auth, capture) => {
        capture?.(true);
        return Promise.resolve(getForStack(stack));
      });
      const release = Promise.withResolvers<number>();
      mocks.stack.enqueueLocalEffects.mockReturnValue(release.promise);
      let finished = false;
      const pending = sut.update(auth, stack.id, { primaryAssetId: asset.id }).then((value) => {
        finished = true;
        return value;
      });
      await vi.waitFor(() => expect(mocks.stack.enqueueLocalEffects).toHaveBeenCalledOnce());
      expect(finished).toBe(false);
      expect(mocks.event.emit).not.toHaveBeenCalled();
      release.resolve(1);
      await expect(pending).resolves.toMatchObject({ id: stack.id, primaryAssetId: asset.id });
      expect(finished).toBe(true);
      expect(mocks.event.emit).not.toHaveBeenCalled();
    });

    it('should hide private NSFW assets from updated stack responses when requested', async () => {
      const auth = { ...AuthFactory.create(), hideNsfwAssets: true };
      const [primaryAsset, asset] = [AssetFactory.from().exif().build(), AssetFactory.from().exif().build()];
      const stack = StackFactory.from()
        .primaryAsset(primaryAsset, (builder) => builder.exif())
        .asset(asset, (builder) => builder.exif())
        .build();

      mocks.access.stack.checkOwnerAccess.mockResolvedValue(new Set([stack.id]));
      mocks.stack.getById.mockResolvedValue(getForStack(stack));
      mocks.stack.update.mockResolvedValue(getForStack(stack));

      await sut.update(auth, stack.id, { primaryAssetId: asset.id });

      expect(mocks.stack.update).toHaveBeenCalledWith(
        stack.id,
        {
          id: stack.id,
          primaryAssetId: asset.id,
          // FL-953: the owner's pick is kept; automatic stacking stops choosing the top photo
          autoVersion: null,
        },
        { excludeNsfw: true },
        auth,
        expect.any(Function),
      );
    });
  });

  describe('delete', () => {
    it('should require stack.delete permissions', async () => {
      await expect(sut.delete(AuthFactory.create(), 'stack-id')).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.stack.delete).not.toHaveBeenCalled();
      expect(mocks.event.emit).not.toHaveBeenCalled();
    });

    it('should delete stack', async () => {
      const auth = AuthFactory.create();

      mocks.access.stack.checkOwnerAccess.mockResolvedValue(new Set(['stack-id']));
      mocks.stack.delete.mockResolvedValue();

      await sut.delete(auth, 'stack-id');

      expect(mocks.stack.delete).toHaveBeenCalledWith('stack-id', auth, expect.any(Function));
      expect(mocks.event.emit).toHaveBeenCalledWith('StackDelete', {
        stackId: 'stack-id',
        userId: auth.user.id,
      });
    });
  });

  describe('deleteAll', () => {
    it('should require stack.delete permissions', async () => {
      await expect(sut.deleteAll(authStub.admin, { ids: ['stack-id'] })).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.stack.deleteAll).not.toHaveBeenCalled();
      expect(mocks.event.emit).not.toHaveBeenCalled();
    });

    it('should delete all stacks', async () => {
      mocks.access.stack.checkOwnerAccess.mockResolvedValue(new Set(['stack-id']));
      mocks.stack.deleteAll.mockResolvedValue();

      await sut.deleteAll(authStub.admin, { ids: ['stack-id'] });

      expect(mocks.stack.deleteAll).toHaveBeenCalledWith(['stack-id'], authStub.admin, expect.any(Function));
      expect(mocks.event.emit).toHaveBeenCalledWith('StackDeleteAll', {
        stackIds: ['stack-id'],
        userId: authStub.admin.user.id,
      });
    });
  });

  describe('removeAsset', () => {
    it('should require stack.update permissions', async () => {
      await expect(sut.removeAsset(authStub.admin, { id: 'stack-id', assetId: 'asset-id' })).rejects.toBeInstanceOf(
        BadRequestException,
      );

      expect(mocks.stack.getForAssetRemoval).not.toHaveBeenCalled();
      expect(mocks.asset.update).not.toHaveBeenCalled();
      expect(mocks.event.emit).not.toHaveBeenCalled();
    });

    it('should fail if the asset is not in the stack', async () => {
      mocks.access.stack.checkOwnerAccess.mockResolvedValue(new Set(['stack-id']));
      mocks.stack.getForAssetRemoval.mockResolvedValue({ id: null, primaryAssetId: null });

      await expect(sut.removeAsset(authStub.admin, { id: 'stack-id', assetId: newUuid() })).rejects.toBeInstanceOf(
        BadRequestException,
      );

      expect(mocks.asset.update).not.toHaveBeenCalled();
      expect(mocks.event.emit).not.toHaveBeenCalled();
    });

    it('should fail if the assetId is the primaryAssetId', async () => {
      const asset = AssetFactory.create();
      mocks.access.stack.checkOwnerAccess.mockResolvedValue(new Set(['stack-id']));
      mocks.stack.getForAssetRemoval.mockResolvedValue({ id: 'stack-id', primaryAssetId: asset.id });

      await expect(sut.removeAsset(authStub.admin, { id: 'stack-id', assetId: asset.id })).rejects.toBeInstanceOf(
        BadRequestException,
      );

      expect(mocks.asset.update).not.toHaveBeenCalled();
      expect(mocks.event.emit).not.toHaveBeenCalled();
    });

    it("should update the asset to nullify it's stack-id", async () => {
      const [primaryAsset, asset] = [AssetFactory.create(), AssetFactory.create()];
      mocks.access.stack.checkOwnerAccess.mockResolvedValue(new Set(['stack-id']));
      mocks.stack.getForAssetRemoval.mockResolvedValue({ id: 'stack-id', primaryAssetId: primaryAsset.id });
      mocks.stack.removeMember.mockResolvedValue(undefined);

      await sut.removeAsset(authStub.admin, { id: 'stack-id', assetId: asset.id });

      expect(mocks.stack.removeMember).toHaveBeenCalledWith('stack-id', asset.id, authStub.admin, expect.any(Function));
      expect(mocks.event.emit).toHaveBeenCalledWith('StackUpdate', {
        stackId: 'stack-id',
        userId: authStub.admin.user.id,
      });
    });
  });
});
