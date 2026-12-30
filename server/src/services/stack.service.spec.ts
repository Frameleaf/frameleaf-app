import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { AssetVisibility, JobName, Permission } from 'src/enum.js';
import { StackService } from 'src/services/stack.service.js';
import { emptyHiddenContentFilter } from 'src/utils/hidden-content.js';
import * as assetFactoryMod from 'test/factories/asset.factory.js';
import * as authFactoryMod from 'test/factories/auth.factory.js';
import * as stackFactoryMod from 'test/factories/stack.factory.js';
import * as authStubMod from 'test/fixtures/auth.stub.js';
import * as mappersMod from 'test/mappers.js';
import * as smallFactoryMod from 'test/small.factory.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

const { AssetFactory } = assetFactoryMod;
const { AuthFactory } = authFactoryMod;
const { StackFactory } = stackFactoryMod;
const { authStub } = authStubMod;
const { getForStack } = mappersMod;
const { newUuid } = smallFactoryMod;

const buildTwoAssetStack = () => {
  const lead = AssetFactory.from().exif().build();
  const child = AssetFactory.from().exif().build();
  const stack = StackFactory.from()
    .primaryAsset(lead, (builder) => builder.exif())
    .asset(child, (builder) => builder.exif())
    .build();
  return { lead, child, stack };
};

describe('StackService', suiteBlock_1);
function suiteBlock_1() {
  let service: StackService;
  let deps: ServiceMocks;

  const initHarness = () => {
    const harness = newTestService(StackService);
    service = harness.sut;
    deps = harness.mocks;
  };

  beforeEach(initHarness);

  it('constructs the service instance', specCase_2);
  function specCase_2() {
    expect(service).toBeDefined();
  }
  describe('runAutoStack', () => {
    it('queues an AutoStack job for the signed-in user', async () => {
      await service.runAutoStack(authStub.user1);

      expect(deps.job.queue).toHaveBeenCalledWith({
        name: JobName.AutoStack,
        data: { userId: authStub.user1.user.id },
      });
    });

    it('rejects API keys missing stack.update or asset.update permissions', async () => {
      const restricted = AuthFactory.from()
        .apiKey({ permissions: [Permission.StackCreate] })
        .build();

      await expect(service.runAutoStack(restricted)).rejects.toBeInstanceOf(ForbiddenException);
      expect(deps.job.queue).not.toHaveBeenCalled();
    });

    it('permits API keys carrying stack.create, stack.update, and asset.update', specCase_autoStackOk);
    async function specCase_autoStackOk() {
      const permitted = AuthFactory.from()
        .apiKey({ permissions: [Permission.StackCreate, Permission.StackUpdate, Permission.AssetUpdate] })
        .build();
      await service.runAutoStack(permitted);
      const expectedJob = { name: JobName.AutoStack, data: { userId: permitted.user.id } };
      expect(deps.job.queue).toHaveBeenCalledWith(expectedJob);
    }
  });

  describe('searching stacks', suiteBlock_3);
  function suiteBlock_3() {
    it('queries stacks scoped to ownerId and optional primaryAssetId', specCase_4);
    async function specCase_4() {
      const caller = AuthFactory.create();
      const cover = AssetFactory.from().exif().build();
      const stackBuilder = StackFactory.from().primaryAsset(cover, (b) => b.exif());
      const builtStack = stackBuilder.build();
      deps.stack.search.mockResolvedValue([getForStack(builtStack)]);

      await service.search(caller, { primaryAssetId: cover.id });

      const expectedQuery = { ownerId: caller.user.id, primaryAssetId: cover.id };
      expect(deps.stack.search).toHaveBeenCalledWith(expectedQuery);
    }

    it('passes excludeNsfw when the caller hides NSFW media', async () => {
      const caller = { ...AuthFactory.create(), hideNsfwAssets: true };
      const cover = AssetFactory.from().exif().build();
      const stackBuilder = StackFactory.from().primaryAsset(cover, (builder) => builder.exif());
      const builtStack = stackBuilder.build();
      deps.stack.search.mockResolvedValue([getForStack(builtStack)]);

      await service.search(caller, { primaryAssetId: cover.id });

      expect(deps.stack.search).toHaveBeenCalledWith({
        ownerId: caller.user.id,
        primaryAssetId: cover.id,
        excludeNsfw: true,
      });
    });

    it('sets lockedOwnerId only for elevated sessions (FL-34)', async () => {
      const elevated = AuthFactory.from().session({ hasElevatedPermission: true }).build();
      deps.stack.search.mockResolvedValue([]);

      await service.search(elevated, {});

      expect(deps.stack.search).toHaveBeenCalledWith({
        ownerId: elevated.user.id,
        primaryAssetId: undefined,
        lockedOwnerId: elevated.user.id,
      });
    });

    it('omits locked stack members when the viewer session is not elevated (FL-34)', async () => {
      const caller = AuthFactory.create();
      const visible = AssetFactory.from({ ownerId: caller.user.id }).exif().build();
      const locked = AssetFactory.from({ ownerId: caller.user.id, visibility: AssetVisibility.Locked }).exif().build();
      const stack = StackFactory.from()
        .primaryAsset(visible, (builder) => builder.exif())
        .asset(locked, (builder) => builder.exif())
        .build();
      deps.stack.search.mockResolvedValue([getForStack(stack)]);

      await expect(service.search(caller, {})).resolves.toEqual([
        expect.objectContaining({
          primaryAssetId: visible.id,
          assets: [expect.objectContaining({ id: visible.id })],
        }),
      ]);
    });
  }
  describe('stackSimilar (FL-1971)', suiteBlock_2);
  function suiteBlock_2() {
    const makeCandidate = (iso: string, overrides: Record<string, unknown> = {}) => ({
      id: newUuid(),
      ownerId: authStub.user1.user.id,
      fileCreatedAt: new Date(iso),
      originalFileName: 'IMG_1.JPG',
      visibility: AssetVisibility.Timeline,
      isLocked: false,
      stackId: null,
      deletedAt: null,
      ...overrides,
    });

    beforeEach(() => {
      vi.spyOn(service, 'create').mockResolvedValue({} as never);
    });

    it('groups a time burst with the earliest photo first and excludes Locked items', async () => {
      const anchor = makeCandidate('2026-01-01T10:00:01Z');
      const earlier = makeCandidate('2026-01-01T10:00:00Z');
      const locked = makeCandidate('2026-01-01T10:00:02Z', { visibility: AssetVisibility.Locked });
      deps.asset.getByIds.mockResolvedValue([anchor] as never);
      deps.search.searchMetadata.mockResolvedValue({ items: [anchor, earlier, locked], hasNextPage: false } as never);

      await expect(service.stackSimilar(authStub.user1, { assetId: anchor.id, seconds: 2 })).resolves.toEqual({
        stacked: 2,
      });

      expect(deps.search.searchMetadata).toHaveBeenCalledWith(
        { page: 1, size: 50 },
        expect.objectContaining({
          userIds: [authStub.user1.user.id],
          takenAfter: new Date('2026-01-01T09:59:59Z'),
          takenBefore: new Date('2026-01-01T10:00:03Z'),
        }),
      );
      expect(service.create).toHaveBeenCalledWith(authStub.user1, { assetIds: [earlier.id, anchor.id] });
    });

    it('matches case-insensitively by filename stem when match is name', async () => {
      const raw = makeCandidate('2026-01-01T10:00:00Z', { originalFileName: 'DSCF0001.RAF' });
      const jpg = makeCandidate('2026-01-01T10:00:00Z', { originalFileName: 'dscf0001.jpg' });
      const unrelated = makeCandidate('2026-01-01T10:00:00Z', { originalFileName: 'DSCF0002.JPG' });
      deps.asset.getByIds.mockResolvedValue([raw] as never);
      deps.search.searchMetadata.mockResolvedValue({ items: [raw, jpg, unrelated], hasNextPage: false } as never);

      await service.stackSimilar(authStub.user1, { assetId: raw.id, match: 'name' });

      expect(service.create).toHaveBeenCalledWith(authStub.user1, { assetIds: [raw.id, jpg.id] });
    });

    it('returns zero without creating a stack for another owner or an already unified stack', specCase_3);
    async function specCase_3() {
      const first = makeCandidate('2026-01-01T10:00:00Z', { stackId: 's1' });
      const second = makeCandidate('2026-01-01T10:00:00Z', { stackId: 's1' });

      deps.asset.getByIds.mockResolvedValueOnce([{ ...first, ownerId: newUuid() }] as never);
      await expect(service.stackSimilar(authStub.user1, { assetId: first.id })).resolves.toEqual({ stacked: 0 });

      deps.asset.getByIds.mockResolvedValueOnce([first] as never);
      deps.search.searchMetadata.mockResolvedValue({ items: [first, second], hasNextPage: false } as never);
      await expect(service.stackSimilar(authStub.user1, { assetId: first.id })).resolves.toEqual({ stacked: 0 });
      expect(service.create).not.toHaveBeenCalled();
    }
  }

  describe('creating stacks', suiteBlock_5);
  function suiteBlock_5() {
    it('rejects creation when the caller lacks owner access to the assets', specCase_6);
    async function specCase_6() {
      const caller = AuthFactory.create();
      const first = AssetFactory.create();
      const second = AssetFactory.create();

      const attempt = service.create(caller, { assetIds: [first.id, second.id] });
      await expect(attempt).rejects.toBeInstanceOf(BadRequestException);

      expect(deps.access.asset.checkOwnerAccess).toHaveBeenCalled();
      expect(deps.stack.create).not.toHaveBeenCalled();
    }

    it('creates a manual stack and emits StackCreate without locked follow-up when none locked', specCase_7);
    async function specCase_7() {
      const caller = AuthFactory.create();
      const { lead, child, stack: created } = buildTwoAssetStack();
      deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set([lead.id, child.id]));
      deps.stack.create.mockResolvedValue({ ...getForStack(created), lockedAssetIds: [] });

      const result = await service.create(caller, { assetIds: [lead.id, child.id] });
      const expectedCreated = {
        id: created.id,
        primaryAssetId: lead.id,
        assets: [expect.objectContaining({ id: lead.id }), expect.objectContaining({ id: child.id })],
        isAutomatic: false,
      };
      expect(result).toEqual(expectedCreated);
      expect(deps.event.emit).toHaveBeenCalledWith('StackCreate', { stackId: created.id, userId: caller.user.id });
      expect(deps.access.asset.checkOwnerAccess).toHaveBeenCalled();
      expect(deps.person.getMissingThumbnailsForAssets).not.toHaveBeenCalled();
      expect(deps.user.getLockedProfileImageSources).not.toHaveBeenCalled();
    }

    it('triggers locked follow-ups when joining a locked stack locks sibling assets (FL-53)', specCase_8);
    async function specCase_8() {
      const caller = AuthFactory.create();
      const { lead, child, stack } = buildTwoAssetStack();
      deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set([lead.id, child.id]));
      deps.stack.create.mockResolvedValue({ ...getForStack(stack), lockedAssetIds: [child.id] });

      await service.create(caller, { assetIds: [lead.id, child.id] });

      expect(deps.person.getMissingThumbnailsForAssets).toHaveBeenCalledWith([child.id]);
      expect(deps.user.getLockedProfileImageSources).toHaveBeenCalled();
    }
  }

  describe('reading stack details', suiteBlock_9);
  function suiteBlock_9() {
    it('rejects reads when owner access is denied', specCase_10);
    async function specCase_10() {
      await expect(service.get(authStub.admin, 'stack-id')).rejects.toBeInstanceOf(BadRequestException);

      expect(deps.access.stack.checkOwnerAccess).toHaveBeenCalled();
      expect(deps.stack.getById).not.toHaveBeenCalled();
    }

    it('throws BadRequestException when the stack does not exist', specCase_11);
    async function specCase_11() {
      deps.access.stack.checkOwnerAccess.mockResolvedValue(new Set(['stack-id']));
      deps.stack.getById.mockResolvedValue(undefined);

      await expect(service.get(authStub.admin, 'stack-id')).rejects.toBeInstanceOf(BadRequestException);

      expect(deps.access.stack.checkOwnerAccess).toHaveBeenCalled();
      expect(deps.stack.getById).toHaveBeenCalledWith('stack-id');
    }

    it('returns the mapped stack detail for an authorized owner', specCase_12);
    async function specCase_12() {
      const caller = AuthFactory.create();
      const { lead, child, stack: target } = buildTwoAssetStack();
      deps.access.stack.checkOwnerAccess.mockResolvedValue(new Set([target.id]));
      deps.stack.getById.mockResolvedValue(getForStack(target));

      const detail = await service.get(caller, target.id);
      const expectedDetail = {
        id: target.id,
        primaryAssetId: lead.id,
        assets: [expect.objectContaining({ id: lead.id }), expect.objectContaining({ id: child.id })],
        isAutomatic: false,
      };
      expect(detail).toEqual(expectedDetail);
      expect(deps.access.stack.checkOwnerAccess).toHaveBeenCalled();
      expect(deps.stack.getById).toHaveBeenCalledWith(target.id);
    }

    it('says which photos of the stack the Locked rules hide (FL-2513)', async () => {
      const { lead, stack } = buildTwoAssetStack();
      const caller = AuthFactory.create({ id: lead.ownerId });
      deps.access.stack.checkOwnerAccess.mockResolvedValue(new Set([stack.id]));
      deps.stack.getById.mockResolvedValue(getForStack(stack));
      deps.asset.getHiddenContentAssetIds.mockResolvedValue(new Set([lead.id]));

      const { assets } = await service.get(
        {
          ...caller,
          session: { id: 'session', hasElevatedPermission: true } as never,
          suppressedContent: { ...emptyHiddenContentFilter(caller.user.id), personIds: ['person'] },
        },
        stack.id,
      );
      expect(assets.filter(({ hiddenByRules }) => hiddenByRules).map(({ id }) => id)).toEqual([lead.id]);
    });

    it('propagates excludeNsfw to access check and stack lookup when hiding NSFW media', async () => {
      const caller = { ...AuthFactory.create(), hideNsfwAssets: true };
      const { lead, child, stack } = buildTwoAssetStack();
      deps.access.stack.checkOwnerAccess.mockResolvedValue(new Set([stack.id]));
      deps.stack.getById.mockResolvedValue(getForStack(stack));

      await expect(service.get(caller, stack.id)).resolves.toEqual({
        id: stack.id,
        primaryAssetId: lead.id,
        assets: [expect.objectContaining({ id: lead.id }), expect.objectContaining({ id: child.id })],
        isAutomatic: false,
      });
      expect(deps.access.stack.checkOwnerAccess).toHaveBeenCalledWith(caller.user.id, new Set([stack.id]), true);
      expect(deps.stack.getById).toHaveBeenCalledWith(stack.id, { excludeNsfw: true });
    });
  }

  describe('updating stacks', suiteBlock_13);
  function suiteBlock_13() {
    it('rejects updates when owner access is denied', specCase_14);
    async function specCase_14() {
      await expect(service.update(AuthFactory.create(), 'stack-id', {})).rejects.toBeInstanceOf(BadRequestException);

      expect(deps.stack.getById).not.toHaveBeenCalled();
      expect(deps.stack.update).not.toHaveBeenCalled();
      expect(deps.event.emit).not.toHaveBeenCalled();
    }

    it('throws BadRequestException when the stack cannot be found', specCase_15);
    async function specCase_15() {
      deps.access.stack.checkOwnerAccess.mockResolvedValue(new Set(['stack-id']));
      deps.stack.getById.mockResolvedValue(undefined);

      await expect(service.update(AuthFactory.create(), 'stack-id', {})).rejects.toBeInstanceOf(BadRequestException);

      expect(deps.stack.getById).toHaveBeenCalledWith('stack-id');
      expect(deps.stack.update).not.toHaveBeenCalled();
      expect(deps.event.emit).not.toHaveBeenCalled();
    }

    it('rejects a primaryAssetId that does not belong to the stack', specCase_16);
    async function specCase_16() {
      const caller = AuthFactory.create();
      const { stack } = buildTwoAssetStack();
      deps.access.stack.checkOwnerAccess.mockResolvedValue(new Set([stack.id]));
      deps.stack.getById.mockResolvedValue(getForStack(stack));

      const attempt = service.update(caller, stack.id, { primaryAssetId: 'unknown-asset' });
      await expect(attempt).rejects.toBeInstanceOf(BadRequestException);

      expect(deps.stack.getById).toHaveBeenCalledWith(stack.id);
      expect(deps.stack.update).not.toHaveBeenCalled();
      expect(deps.event.emit).not.toHaveBeenCalled();
    }

    it('updates primaryAssetId, clears autoVersion, and emits StackUpdate (FL-953)', specCase_17);
    async function specCase_17() {
      const caller = AuthFactory.create();
      const { child, stack } = buildTwoAssetStack();
      deps.access.stack.checkOwnerAccess.mockResolvedValue(new Set([stack.id]));
      deps.stack.getById.mockResolvedValue(getForStack(stack));
      deps.stack.update.mockResolvedValue(getForStack(stack));

      await service.update(caller, stack.id, { primaryAssetId: child.id });

      expect(deps.stack.getById).toHaveBeenCalledWith(stack.id);
      expect(deps.stack.update).toHaveBeenCalledWith(
        stack.id,
        { id: stack.id, primaryAssetId: child.id, autoVersion: null },
        undefined,
        caller,
        expect.any(Function),
      );
      expect(deps.event.emit).toHaveBeenCalledWith('StackUpdate', { stackId: stack.id, userId: caller.user.id });
    }

    it('awaits local effect wake and skips legacy StackUpdate after a sequenced commit', specCase_5);
    async function specCase_5() {
      const caller = AuthFactory.create();
      const cover = AssetFactory.from().exif().build();
      const stack = StackFactory.from()
        .primaryAsset(cover, (builder) => builder.exif())
        .build();
      deps.access.stack.checkOwnerAccess.mockResolvedValue(new Set([stack.id]));
      deps.stack.getById.mockResolvedValue(getForStack(stack));
      deps.stack.update.mockImplementation((_id, _patch, _privacy, _auth, capture) => {
        capture?.(true);
        return Promise.resolve(getForStack(stack));
      });
      const gate = Promise.withResolvers<number>();
      deps.stack.enqueueLocalEffects.mockReturnValue(gate.promise);
      let settled = false;
      const inFlight = service.update(caller, stack.id, { primaryAssetId: cover.id }).then((res) => {
        settled = true;
        return res;
      });
      await vi.waitFor(() => expect(deps.stack.enqueueLocalEffects).toHaveBeenCalledOnce());
      expect(settled).toBe(false);
      expect(deps.event.emit).not.toHaveBeenCalled();
      gate.resolve(1);
      await expect(inFlight).resolves.toMatchObject({ id: stack.id, primaryAssetId: cover.id });
      expect(settled).toBe(true);
      expect(deps.event.emit).not.toHaveBeenCalled();
    }
    it('passes excludeNsfw when updating a stack for a caller hiding NSFW items', specCase_9);
    async function specCase_9() {
      const caller = { ...AuthFactory.create(), hideNsfwAssets: true };
      const { child, stack } = buildTwoAssetStack();
      deps.access.stack.checkOwnerAccess.mockResolvedValue(new Set([stack.id]));
      deps.stack.getById.mockResolvedValue(getForStack(stack));
      deps.stack.update.mockResolvedValue(getForStack(stack));
      await service.update(caller, stack.id, { primaryAssetId: child.id });
      expect(deps.stack.update).toHaveBeenCalledWith(
        stack.id,
        { id: stack.id, primaryAssetId: child.id, autoVersion: null },
        { excludeNsfw: true },
        caller,
        expect.any(Function),
      );
    }
  }

  describe('deleting a stack', suiteBlock_18);
  function suiteBlock_18() {
    it('rejects deletion without owner permission', specCase_19);
    async function specCase_19() {
      await expect(service.delete(AuthFactory.create(), 'stack-id')).rejects.toBeInstanceOf(BadRequestException);

      expect(deps.stack.delete).not.toHaveBeenCalled();
      expect(deps.event.emit).not.toHaveBeenCalled();
    }

    it('deletes an owned stack and emits StackDelete', specCase_20);
    async function specCase_20() {
      const caller = AuthFactory.create();
      deps.access.stack.checkOwnerAccess.mockResolvedValue(new Set(['stack-id']));
      deps.stack.delete.mockResolvedValue();

      await service.delete(caller, 'stack-id');

      expect(deps.stack.delete).toHaveBeenCalledWith('stack-id', caller, expect.any(Function));
      expect(deps.event.emit).toHaveBeenCalledWith('StackDelete', { stackId: 'stack-id', userId: caller.user.id });
    }
  }

  describe('bulk stack deletion', suiteBlock_21);
  function suiteBlock_21() {
    it('rejects bulk deletion without owner permission', specCase_22);
    async function specCase_22() {
      const attempt = service.deleteAll(authStub.admin, { ids: ['stack-id'] });
      await expect(attempt).rejects.toBeInstanceOf(BadRequestException);

      expect(deps.stack.deleteAll).not.toHaveBeenCalled();
      expect(deps.event.emit).not.toHaveBeenCalled();
    }

    it('deletes all owned stacks and emits StackDeleteAll', specCase_23);
    async function specCase_23() {
      const ids = ['stack-id'];
      deps.access.stack.checkOwnerAccess.mockResolvedValue(new Set(ids));
      deps.stack.deleteAll.mockResolvedValue();

      await service.deleteAll(authStub.admin, { ids });

      expect(deps.stack.deleteAll).toHaveBeenCalledWith(ids, authStub.admin, expect.any(Function));
      expect(deps.event.emit).toHaveBeenCalledWith('StackDeleteAll', { stackIds: ids, userId: authStub.admin.user.id });
    }
  }

  describe('detaching stack assets', suiteBlock_24);
  function suiteBlock_24() {
    it('rejects asset removal without owner permission', specCase_25);
    async function specCase_25() {
      const attempt = service.removeAsset(authStub.admin, { id: 'stack-id', assetId: 'asset-id' });
      await expect(attempt).rejects.toBeInstanceOf(BadRequestException);

      expect(deps.stack.getForAssetRemoval).not.toHaveBeenCalled();
      expect(deps.asset.update).not.toHaveBeenCalled();
      expect(deps.event.emit).not.toHaveBeenCalled();
    }

    it('rejects when the target asset is not a member of the stack', specCase_26);
    async function specCase_26() {
      deps.access.stack.checkOwnerAccess.mockResolvedValue(new Set(['stack-id']));
      deps.stack.getForAssetRemoval.mockResolvedValue({ id: null, primaryAssetId: null });

      const attempt = service.removeAsset(authStub.admin, { id: 'stack-id', assetId: newUuid() });
      await expect(attempt).rejects.toBeInstanceOf(BadRequestException);

      expect(deps.asset.update).not.toHaveBeenCalled();
      expect(deps.event.emit).not.toHaveBeenCalled();
    }

    it('rejects removing the primary asset from its stack', specCase_27);
    async function specCase_27() {
      const lead = AssetFactory.create();
      deps.access.stack.checkOwnerAccess.mockResolvedValue(new Set(['stack-id']));
      deps.stack.getForAssetRemoval.mockResolvedValue({ id: 'stack-id', primaryAssetId: lead.id });

      const attempt = service.removeAsset(authStub.admin, { id: 'stack-id', assetId: lead.id });
      await expect(attempt).rejects.toBeInstanceOf(BadRequestException);

      expect(deps.asset.update).not.toHaveBeenCalled();
      expect(deps.event.emit).not.toHaveBeenCalled();
    }

    it('detaches a non-primary member from the stack and emits StackUpdate', specCase_28);
    async function specCase_28() {
      const lead = AssetFactory.create();
      const member = AssetFactory.create();
      const targetStackId = 'stack-id';
      deps.access.stack.checkOwnerAccess.mockResolvedValue(new Set([targetStackId]));
      deps.stack.getForAssetRemoval.mockResolvedValue({ id: targetStackId, primaryAssetId: lead.id });
      deps.stack.removeMember.mockResolvedValue(undefined);

      await service.removeAsset(authStub.admin, { id: targetStackId, assetId: member.id });

      const cb = expect.any(Function);
      expect(deps.stack.removeMember).toHaveBeenCalledWith(targetStackId, member.id, authStub.admin, cb);
      const expectedEvent = { stackId: targetStackId, userId: authStub.admin.user.id };
      expect(deps.event.emit).toHaveBeenCalledWith('StackUpdate', expectedEvent);
    }
  }
}
