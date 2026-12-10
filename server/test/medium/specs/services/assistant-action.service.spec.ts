import { UnauthorizedException } from '@nestjs/common';
import { Kysely } from 'kysely';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { AssetVisibility, MediaOperationBulkAction, MediaOperationStatus, UserMetadataKey } from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AccountEventRepository } from 'src/repositories/account-event.repository.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { AssetEditRepository } from 'src/repositories/asset-edit.repository.js';
import { AssetJobRepository } from 'src/repositories/asset-job.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { AssistantActionRepository } from 'src/repositories/assistant-action.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { DuplicateRepository } from 'src/repositories/duplicate.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { ItemShareRepository } from 'src/repositories/item-share.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MachineLearningRepository } from 'src/repositories/machine-learning.repository.js';
import { MapRepository } from 'src/repositories/map.repository.js';
import { MediaOperationRepository } from 'src/repositories/media-operation.repository.js';
import { MlDestinationRepository } from 'src/repositories/ml-destination.repository.js';
import { OcrRepository } from 'src/repositories/ocr.repository.js';
import { PartnerRepository } from 'src/repositories/partner.repository.js';
import { PersonRepository } from 'src/repositories/person.repository.js';
import { PhysicalFileRepository } from 'src/repositories/physical-file.repository.js';
import { SearchRepository } from 'src/repositories/search.repository.js';
import { SessionRepository } from 'src/repositories/session.repository.js';
import { SharedLinkAssetRepository } from 'src/repositories/shared-link-asset.repository.js';
import { StackRepository } from 'src/repositories/stack.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { TagRepository } from 'src/repositories/tag.repository.js';
import { TrashRepository } from 'src/repositories/trash.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { WebsocketRepository } from 'src/repositories/websocket.repository.js';
import { DB } from 'src/schema/index.js';
import { AssetService } from 'src/services/asset.service.js';
import { AssistantActionService } from 'src/services/assistant-action.service.js';
import { ImageEnrichmentService } from 'src/services/image-enrichment.service.js';
import { ItemShareService } from 'src/services/item-share.service.js';
import { emptyBulkResult } from 'src/utils/bulk-operation.js';
import { clearConfigCache } from 'src/utils/config.js';
import { useRealJobPublication } from 'test/fixtures/job-publication.js';
import { newMediumService } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

/**
 * FL-965: the assistant's Locked and sharing changes, and their undo, on a real database. The journal,
 * the item shares, the lock records and the Locked-rule lookup are PostgreSQL; sharing runs through the
 * real ItemShareService. The durable bulk queue is stood in for by the two calls its worker makes for
 * Lock and Unlock (`AssetService.lock`, `ImageEnrichmentService.unlockAssets`), run at once.
 */
let database: Kysely<DB>;
beforeAll(async () => {
  database = await getKyselyDB();
});
afterAll(async () => {
  clearConfigCache();
  await database?.destroy();
});
beforeEach(() => clearConfigCache());

const setup = () => {
  const { sut: itemShares, ctx } = newMediumService(ItemShareService, {
    database,
    real: [AccessRepository, AssetRepository, ItemShareRepository, SystemMetadataRepository, UserRepository],
    mock: [ConfigRepository, EventRepository, LoggingRepository, WebsocketRepository],
  });
  ctx.getMock(EventRepository).emit.mockResolvedValue();

  const { sut: assets, ctx: assetCtx } = newMediumService(AssetService, {
    database,
    real: [
      SessionRepository,
      AssetRepository,
      DuplicateRepository,
      AssetEditRepository,
      AssetJobRepository,
      AlbumRepository,
      AccessRepository,
      PersonRepository,
      SharedLinkAssetRepository,
      StackRepository,
      UserRepository,
      MapRepository,
      MediaOperationRepository,
      PhysicalFileRepository,
      ConfigRepository,
      SearchRepository,
      SystemMetadataRepository,
      TrashRepository,
    ],
    mock: [EventRepository, LoggingRepository, JobRepository, StorageRepository, OcrRepository, WebsocketRepository],
  });
  assetCtx.getMock(EventRepository).emit.mockResolvedValue();

  const { sut: enrichment, ctx: enrichmentCtx } = newMediumService(ImageEnrichmentService, {
    database,
    real: [
      AccessRepository,
      AssetRepository,
      DatabaseRepository,
      ConfigRepository,
      PersonRepository,
      TagRepository,
      UserRepository,
    ],
    mock: [
      EventRepository,
      JobRepository,
      LoggingRepository,
      AssetJobRepository,
      MachineLearningRepository,
      MlDestinationRepository,
      SystemMetadataRepository,
      WebsocketRepository,
    ],
  });
  Object.assign(enrichment, { db: database });
  useRealJobPublication(database, enrichmentCtx.getMock(JobRepository), [enrichment]);
  enrichmentCtx.getMock(JobRepository).queue.mockResolvedValue();
  enrichmentCtx.getMock(EventRepository).emit.mockResolvedValue();

  // The bulk queue: each job is carried out at once by the call its worker makes, and kept as finished.
  const jobs = new Map<string, Record<string, unknown>>();
  const operations = {
    createBulk: vi.fn(async (auth: AuthDto, dto: { action: MediaOperationBulkAction; assetIds: string[] }) => {
      if (dto.action === MediaOperationBulkAction.MarkSensitive) {
        await assets.lock(auth, { ids: dto.assetIds });
      } else if (dto.action === MediaOperationBulkAction.UnmarkSensitive) {
        await enrichment.unlockAssets(auth, { ids: dto.assetIds });
      } else {
        throw new Error(`Unexpected bulk action ${dto.action}`);
      }
      const id = factory.uuid();
      jobs.set(id, {
        id,
        ownerId: auth.user.id,
        status: MediaOperationStatus.Completed,
        snapshot: { ...dto, payload: {} },
        result: emptyBulkResult(dto.assetIds.length),
        processedUnits: String(dto.assetIds.length),
      });
      return { id };
    }),
  };
  const operationRepository = {
    getForOwner: (id: string, ownerId: string) => {
      const job = jobs.get(id);
      return Promise.resolve(job && job.ownerId === ownerId ? job : undefined);
    },
  };
  const unused = {} as never;

  const sut = new AssistantActionService(
    { setContext: () => {}, log: () => {}, warn: () => {}, error: () => {} } as never,
    new AssistantActionRepository(database),
    { requireAvailable: () => Promise.resolve({}) } as never,
    operations as never,
    operationRepository as never,
    ctx.get(AssetRepository),
    unused,
    ctx.get(AccessRepository),
    ctx.get(AccountEventRepository),
    assets,
    unused,
    unused,
    itemShares,
    ctx.get(ItemShareRepository),
    ctx.get(PartnerRepository),
    unused,
    unused,
    unused,
  );

  const lockedIds = async (ids: string[]) =>
    (await database.selectFrom('asset_lock').select('assetId').where('assetId', 'in', ids).execute())
      .map(({ assetId }) => assetId)
      .toSorted();
  const sharedIds = async (ownerId: string, userId: string) =>
    (await ctx.get(ItemShareRepository).getForAssets(ownerId, await ownAssetIds(ownerId)))
      .filter((share) => share.sharedWithId === userId)
      .map(({ assetId }) => assetId)
      .toSorted();
  const ownAssetIds = async (ownerId: string) =>
    (await database.selectFrom('asset').select('id').where('ownerId', '=', ownerId).execute()).map(({ id }) => id);

  return { sut, ctx, itemShares, enrichment, operations, lockedIds, sharedIds };
};

const skippedCount = (skipped: { reason: string; count: number }[], reason: string) =>
  skipped.find((entry) => entry.reason === reason)?.count ?? 0;

describe(AssistantActionService.name, () => {
  describe('share_with', () => {
    it('never shares Locked or rule-hidden items, and undo removes only the shares it added', async () => {
      const { sut, ctx, itemShares, operations, sharedIds } = setup();
      const { user: owner } = await ctx.newUser();
      const { user: partner } = await ctx.newUser();
      await ctx.newPartner({ sharedById: owner.id, sharedWithId: partner.id });
      const auth = factory.auth({ user: owner, session: {} });

      const { asset: first } = await ctx.newAsset({ ownerId: owner.id });
      const { asset: second } = await ctx.newAsset({ ownerId: owner.id });
      const { asset: already } = await ctx.newAsset({ ownerId: owner.id });
      const { asset: locked } = await ctx.newAsset({ ownerId: owner.id, visibility: AssetVisibility.Locked });
      const { asset: ruleHidden } = await ctx.newAsset({ ownerId: owner.id });
      const { tag } = await ctx.newTag({ userId: owner.id, value: `Medical ${factory.uuid()}` });
      await ctx.newTagAsset({ tagIds: [tag.id], assetIds: [ruleHidden.id] });
      await ctx.database
        .insertInto('user_metadata')
        .values({
          userId: owner.id,
          key: UserMetadataKey.Preferences,
          value: { privacy: { suppression: { tagIds: [tag.id], scope: 'visible' } } },
        } as never)
        .execute();
      await itemShares.share(auth, { assetIds: [already.id], userIds: [partner.id] });

      const proposal = await sut.propose(auth, {
        tool: 'share_with',
        arguments: { person: partner.name },
        assetIds: [first.id, second.id, already.id, locked.id, ruleHidden.id],
      } as never);

      expect(proposal).toMatchObject({ total: 2, sharedWith: partner.name });
      expect(skippedCount(proposal.skipped, 'locked')).toBe(2);
      expect(skippedCount(proposal.skipped, 'already_done')).toBe(1);
      // a session without the PIN is not told which items are Locked or rule-hidden
      const named = proposal.skipped.flatMap(({ sampleAssetIds }) => sampleAssetIds);
      expect(named).not.toContain(locked.id);
      expect(named).not.toContain(ruleHidden.id);
      // nothing is shared by a proposal
      await expect(sharedIds(owner.id, partner.id)).resolves.toEqual([already.id]);

      const applied = await sut.apply(auth, proposal.id);

      expect(applied).toMatchObject({ status: 'applied', total: 2, canUndo: true });
      await expect(sharedIds(owner.id, partner.id)).resolves.toEqual([already.id, first.id, second.id].toSorted());
      expect(operations.createBulk).not.toHaveBeenCalled();

      // the owner takes one share back themself; undo leaves that item alone and says so
      await itemShares.unshare(auth, { assetIds: [second.id], userIds: [partner.id] });
      const undone = await sut.undo(auth, proposal.id);

      expect(undone).toMatchObject({ status: 'undone', undo: { restored: 1 } });
      expect(skippedCount(undone.undo!.skipped, 'changed_since')).toBe(1);
      // the share that was there before the change is still there
      await expect(sharedIds(owner.id, partner.id)).resolves.toEqual([already.id]);
      await expect(sut.undo(auth, proposal.id)).rejects.toThrow('Only a change that was confirmed');
    });

    it('refuses somebody who is not a partner', async () => {
      const { sut, ctx } = setup();
      const { user: owner } = await ctx.newUser();
      const { user: stranger } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: owner.id });

      await expect(
        sut.propose(factory.auth({ user: owner, session: {} }), {
          tool: 'share_with',
          arguments: { person: stranger.name },
          assetIds: [asset.id],
        } as never),
      ).rejects.toThrow('No partner of yours has that name');
    });
  });

  describe('move_to_locked', () => {
    it('locks only with the PIN, and undo unlocks only what is still Locked', async () => {
      const { sut, ctx, enrichment, operations, lockedIds } = setup();
      const { user: owner } = await ctx.newUser();
      const { asset: first } = await ctx.newAsset({ ownerId: owner.id });
      const { asset: second } = await ctx.newAsset({ ownerId: owner.id });
      const ids = [first.id, second.id];
      const session = { id: factory.uuid() };
      const withoutPin = factory.auth({ user: owner, session });
      const withPin = factory.auth({ user: owner, session: { ...session, hasElevatedPermission: true } });

      const proposal = await sut.propose(withoutPin, { tool: 'move_to_locked', assetIds: ids } as never);
      expect(proposal).toMatchObject({ total: 2, needsUnlock: true });

      await expect(sut.apply(withoutPin, proposal.id)).rejects.toBeInstanceOf(UnauthorizedException);
      await expect(lockedIds(ids)).resolves.toEqual([]);
      expect(operations.createBulk).not.toHaveBeenCalled();

      const applied = await sut.apply(withPin, proposal.id);
      expect(applied).toMatchObject({ status: 'applied', total: 2, needsUnlock: false });
      await expect(lockedIds(ids)).resolves.toEqual(ids.toSorted());

      // without the PIN the answer names no Locked item, and undo is refused
      const listed = await sut.getAll(withoutPin, {});
      expect(listed.actions[0]).toMatchObject({ id: proposal.id, total: 2, sampleAssetIds: [], needsUnlock: true });
      await expect(sut.undo(withoutPin, proposal.id)).rejects.toBeInstanceOf(UnauthorizedException);
      await expect(lockedIds(ids)).resolves.toEqual(ids.toSorted());

      // the owner unlocks one themself; undo unlocks the other and reports the first as changed
      await enrichment.unlockAssets(withPin, { ids: [second.id] });
      const undone = await sut.undo(withPin, proposal.id);

      expect(undone).toMatchObject({ status: 'undone', undo: { restored: 1 } });
      expect(skippedCount(undone.undo!.skipped, 'changed_since')).toBe(1);
      expect(operations.createBulk).toHaveBeenLastCalledWith(
        withPin,
        expect.objectContaining({ action: MediaOperationBulkAction.UnmarkSensitive, assetIds: [first.id] }),
      );
      await expect(lockedIds(ids)).resolves.toEqual([]);
    });
  });
});
