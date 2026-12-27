import { Kysely } from 'kysely';
import { AssetLockReason, AssetStatus, AssetVisibility } from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { PersonRepository } from 'src/repositories/person.repository.js';
import { SessionRepository } from 'src/repositories/session.repository.js';
import { StackRepository } from 'src/repositories/stack.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { WebsocketRepository } from 'src/repositories/websocket.repository.js';
import { DB } from 'src/schema/index.js';
import { StackService } from 'src/services/stack.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

let sharedDb: Kysely<DB>;

const createStackHarness = (db: Kysely<DB> = sharedDb) => {
  const harness = newMediumService(StackService, {
    database: db,
    real: [SessionRepository, AccessRepository, AssetRepository, PersonRepository, StackRepository, UserRepository],
    mock: [EventRepository, JobRepository, LoggingRepository, WebsocketRepository],
  });

  harness.ctx.getMock(WebsocketRepository).clientSend.mockReturnValue();
  harness.ctx.getMock(EventRepository).emit.mockResolvedValue();
  harness.ctx.getMock(JobRepository).queueAll.mockResolvedValue();

  return harness;
};

const attachBasicExif = async (ctx: ReturnType<typeof createStackHarness>['ctx'], assetIds: string[]) => {
  for (const assetId of assetIds) {
    await ctx.newExif({ assetId, make: 'Canon' });
  }
};

beforeAll(async () => {
  sharedDb = await getKyselyDB();
});

describe(StackService.name, () => {
  describe('create', () => {
    it('rejects stacking assets that belong to another user', async () => {
      const { sut, ctx } = createStackHarness();
      const { user: owner } = await ctx.newUser();
      const { user: stranger } = await ctx.newUser();
      const { asset: ownedAsset } = await ctx.newAsset({ ownerId: owner.id });
      const { asset: foreignAsset } = await ctx.newAsset({ ownerId: stranger.id });

      await expect(
        sut.create(factory.auth({ user: owner }), { assetIds: [ownedAsset.id, foreignAsset.id] }),
      ).rejects.toThrow('Not found or no asset.update access');

      await expect(
        ctx.database.selectFrom('stack').selectAll().where('ownerId', '=', owner.id).execute(),
      ).resolves.toEqual([]);
    });

    it('merges earlier stack members when stacking a newer edit onto the original (FL-2188)', async () => {
      const { sut, ctx } = createStackHarness();
      const { user: owner } = await ctx.newUser();
      const { asset: basePhoto } = await ctx.newAsset({ ownerId: owner.id });
      const { asset: priorEdit } = await ctx.newAsset({ ownerId: owner.id });
      const { asset: newestEdit } = await ctx.newAsset({ ownerId: owner.id });
      const { stack: previousStack } = await ctx.newStack({ ownerId: owner.id }, [priorEdit.id, basePhoto.id]);

      const merged = await sut.create(factory.auth({ user: owner }), { assetIds: [newestEdit.id, basePhoto.id] });

      expect(merged.primaryAssetId).toBe(newestEdit.id);
      const ownerAssets = await ctx.database
        .selectFrom('asset')
        .select(['id', 'stackId'])
        .where('ownerId', '=', owner.id)
        .execute();
      expect(ownerAssets.every((row) => row.stackId === merged.id)).toBe(true);
      await expect(
        ctx.database.selectFrom('stack').select('id').where('id', '=', previousStack.id).execute(),
      ).resolves.toEqual([]);
    });
  });

  describe('stack-mates being permanently deleted', () => {
    const setup = async () => {
      const { sut, ctx } = createStackHarness();
      const { user } = await ctx.newUser();
      const ids: string[] = [];
      for (let index = 0; index < 4; index++) {
        const { asset } = await ctx.newAsset({ ownerId: user.id });
        ids.push(asset.id);
      }
      await attachBasicExif(ctx, ids);
      const auth = factory.auth({ user });
      const [lead, kept, removed, extra] = ids;
      const stack = await sut.create(auth, { assetIds: [lead, kept, removed] });
      await ctx.database
        .updateTable('asset')
        .set({ status: AssetStatus.Deleted, deletedAt: new Date() })
        .where('id', '=', removed)
        .execute();
      return { sut, ctx, auth, stack, lead, kept, removed, extra };
    };

    it('stacks the remaining photos and leaves the deleted one out', async () => {
      const { sut, ctx, auth, lead, kept, removed, extra } = await setup();
      const merged = await sut.create(auth, { assetIds: [extra, lead] });
      expect(merged.assets.map(({ id }) => id).sort()).toEqual([extra, lead, kept].sort());
      const row = await ctx.database.selectFrom('asset').select('stackId').where('id', '=', removed).executeTakeFirst();
      expect(row?.stackId).toBeNull();
    });

    it('still changes the cover and unstacks', async () => {
      const { sut, auth, stack, kept } = await setup();
      await expect(sut.update(auth, stack.id, { primaryAssetId: kept })).resolves.toEqual(
        expect.objectContaining({ primaryAssetId: kept }),
      );
      await sut.delete(auth, stack.id);
      await expect(sut.search(auth, {})).resolves.toEqual([]);
    });

    it('refuses a cover that is being permanently deleted', async () => {
      const { ctx, auth, stack, lead, removed } = await setup();
      const stacks = ctx.get(StackRepository);
      await expect(stacks.update(stack.id, { primaryAssetId: removed }, {}, auth)).rejects.toThrow(
        'edit_evidence_unavailable',
      );
      await ctx.database.updateTable('stack').set({ autoVersion: 1 }).where('id', '=', stack.id).execute();
      await expect(stacks.setAutoPrimary(stack.id, auth.user.id, removed)).rejects.toThrow('edit_evidence_unavailable');
      await expect(stacks.getById(stack.id)).resolves.toEqual(expect.objectContaining({ primaryAssetId: lead }));
    });

    it('still refuses a deleted photo that was selected itself', async () => {
      const { ctx, auth, removed, extra } = await setup();
      await expect(ctx.get(StackRepository).create({ ownerId: auth.user.id }, [extra, removed], auth)).rejects.toThrow(
        'edit_evidence_unavailable',
      );
    });
  });

  describe('locked media isolation (FL-34)', () => {
    it('exposes a stack led by a locked asset only to elevated owner sessions', async () => {
      const { sut, ctx } = createStackHarness();
      const { user: owner } = await ctx.newUser();
      const { asset: lockedLead } = await ctx.newAsset({ ownerId: owner.id, visibility: AssetVisibility.Locked });
      const { asset: companion } = await ctx.newAsset({ ownerId: owner.id });
      // Stacks include members that carry EXIF metadata, matching uploaded media records
      await attachBasicExif(ctx, [lockedLead.id, companion.id]);
      const { stack } = await ctx.newStack({ ownerId: owner.id }, [lockedLead.id, companion.id]);

      const standardAuth = factory.auth({ user: owner });
      const unlockedAuth = factory.auth({ user: owner, session: { hasElevatedPermission: true } });

      await expect(sut.search(standardAuth, {})).resolves.toEqual([]);
      await expect(sut.search(standardAuth, { primaryAssetId: lockedLead.id })).resolves.toEqual([]);
      await expect(sut.get(standardAuth, stack.id)).rejects.toThrow();

      await expect(sut.search(unlockedAuth, {})).resolves.toEqual([
        expect.objectContaining({
          id: stack.id,
          primaryAssetId: lockedLead.id,
          assets: [expect.objectContaining({ id: lockedLead.id }), expect.objectContaining({ id: companion.id })],
        }),
      ]);
      await expect(sut.get(unlockedAuth, stack.id)).resolves.toEqual(
        expect.objectContaining({ primaryAssetId: lockedLead.id }),
      );

      // Reading the companion directly omits the locked stack unless lockedOwnerId is supplied
      const assetRepo = ctx.get(AssetRepository);
      const standardDetail = await assetRepo.getById(companion.id, { stack: { assets: true } });
      expect(standardDetail?.stack).toBeNull();
      const unlockedDetail = await assetRepo.getById(companion.id, {
        stack: { assets: true, lockedOwnerId: owner.id },
      });
      expect(unlockedDetail?.stack).toEqual(expect.objectContaining({ primaryAssetId: lockedLead.id }));
    });

    it('omits an individually locked non-primary stack member from standard sessions', async () => {
      const { sut, ctx } = createStackHarness();
      const { user: owner } = await ctx.newUser();
      const { asset: lead } = await ctx.newAsset({ ownerId: owner.id });
      const { asset: lockedChild } = await ctx.newAsset({ ownerId: owner.id });
      await attachBasicExif(ctx, [lead.id, lockedChild.id]);
      const { stack } = await ctx.newStack({ ownerId: owner.id }, [lead.id, lockedChild.id]);

      // Simulate a pre-existing per-member lock row to verify ordinary sessions still filter it out
      await ctx.database
        .insertInto('asset_lock')
        .values({ assetId: lockedChild.id, reason: AssetLockReason.Marked, lockedBy: owner.id })
        .execute();

      const readStackAssetIds = async (auth: ReturnType<typeof factory.auth>) =>
        (await sut.get(auth, stack.id)).assets.map((item) => item.id);

      await expect(readStackAssetIds(factory.auth({ user: owner }))).resolves.toEqual([lead.id]);
      await expect(
        readStackAssetIds(factory.auth({ user: owner, session: { hasElevatedPermission: true } })),
      ).resolves.toEqual([lead.id, lockedChild.id]);
    });
  });

  describe('real-time notifications for locked stacks (FL-53)', () => {
    it('broadcasts update to unlocked sessions and hides promoted plain assets from standard sessions', async () => {
      const { sut, ctx } = createStackHarness();
      const { user: owner } = await ctx.newUser();
      const { asset: lockedPhoto } = await ctx.newAsset({ ownerId: owner.id, visibility: AssetVisibility.Locked });
      const { asset: regularPhoto } = await ctx.newAsset({ ownerId: owner.id });
      const unlockedAuth = factory.auth({ user: owner, session: { hasElevatedPermission: true } });

      await sut.create(unlockedAuth, { assetIds: [lockedPhoto.id, regularPhoto.id] });

      const wsMock = ctx.getMock(WebsocketRepository);
      expect(wsMock.clientSend).toHaveBeenCalledWith(
        'on_asset_update',
        expect.any(Array), // scoped strictly to unlocked owner sessions (FL-1767)
        expect.objectContaining({ id: regularPhoto.id, visibility: AssetVisibility.Locked }),
      );
      expect(wsMock.clientSendExcept).toHaveBeenCalledWith(
        'on_asset_hidden',
        owner.id,
        expect.any(Array),
        regularPhoto.id,
      );
    });

    it('emits no client notifications when all stacked assets remain unlocked', async () => {
      const { sut, ctx } = createStackHarness();
      const { user: owner } = await ctx.newUser();
      const { asset: firstPhoto } = await ctx.newAsset({ ownerId: owner.id });
      const { asset: secondPhoto } = await ctx.newAsset({ ownerId: owner.id });

      await sut.create(factory.auth({ user: owner }), { assetIds: [firstPhoto.id, secondPhoto.id] });

      expect(ctx.getMock(WebsocketRepository).clientSend).not.toHaveBeenCalled();
    });
  });
});
