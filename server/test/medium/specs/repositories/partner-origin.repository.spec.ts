import { Kysely } from 'kysely';
import { AssetStatus, AssetVisibility } from 'src/enum.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import {
  AssetOriginField,
  CopyCleanupState,
  PartnerBackfillState,
  PartnerOriginRepository,
} from 'src/repositories/partner-origin.repository.js';
import { PhysicalFileRepository } from 'src/repositories/physical-file.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { expectCanonicalTables } from 'test/fixtures/canonical-database.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

/** FL-326: partner copy origins and backfill cursors (fork migration 0000000000220). */
let db: Kysely<DB>;
beforeAll(async () => {
  db = await getKyselyDB();
});
afterAll(async () => {
  await db?.destroy();
});

const setup = () => {
  const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
  return { ctx, sut: ctx.get(PartnerOriginRepository) };
};

it('installs feature tables in the real canonical baseline', async () => {
  await expectCanonicalTables(db, ['album_origin', 'asset_origin', 'person_origin']);
});

describe(PartnerOriginRepository.name, () => {
  it('counts what a partnership sends as the receiver counts its copies: Locked once, motion parts never (FL-2317)', async () => {
    const { ctx, sut } = setup();
    const { user: alice } = await ctx.newUser();
    const { user: bob } = await ctx.newUser();
    await ctx.newPartner({ sharedById: alice.id, sharedWithId: bob.id });
    const sent = [AssetVisibility.Timeline, AssetVisibility.Locked, AssetVisibility.Hidden];
    for (const visibility of sent) {
      const { asset: source } = await ctx.newAsset({ ownerId: alice.id, visibility });
      const { asset: copy } = await ctx.newAsset({ ownerId: bob.id, visibility });
      await sut.createAssetOrigin({
        id: copy.id,
        sourceId: source.id,
        ownerId: bob.id,
        rootOwnerId: alice.id,
        partnerSharedById: alice.id,
      });
    }

    await expect(sut.countSharedItems(alice.id, bob.id)).resolves.toBe(2);
    await expect(sut.countReceivedCopies(bob.id, [alice.id])).resolves.toEqual(new Map([[alice.id, 2]]));
  });

  it.each(['copy', 'propagation'] as const)('keeps incoming %s behind an owner-wide tag edit', async (operation) => {
    const { ctx, sut } = setup();
    const { user: alice } = await ctx.newUser();
    const { user: bob } = await ctx.newUser();
    await ctx.newPartner({ sharedById: alice.id, sharedWithId: bob.id });
    const { asset: source } = await ctx.newAsset({ ownerId: alice.id });
    // a physical file is registered from the upload's recorded size
    await ctx.newExif({ assetId: source.id, fileSizeInByte: 1000 });
    const original = await ctx.get(PhysicalFileRepository).ensureOriginalPhysicalFile(source.id);
    if (!original) throw new Error('Expected source physical file');
    const copyId = operation === 'propagation' ? (await ctx.newAsset({ ownerId: bob.id })).asset.id : source.id;
    if (operation === 'propagation') {
      await sut.createAssetOrigin({
        id: copyId,
        sourceId: source.id,
        ownerId: bob.id,
        rootOwnerId: alice.id,
        partnerSharedById: alice.id,
      });
    }
    const { promise: entered, resolve: ready } = Promise.withResolvers<void>();
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    const editing = sut.withOwnerTagEdit(bob.id, async () => {
      ready();
      await held;
    });
    await entered;
    let settled = false;
    const incoming = (
      operation === 'copy'
        ? sut.insertAssetCopy({
            sourceAssetId: source.id,
            ownerId: bob.id,
            rootOwnerId: alice.id,
            partnerSharedById: alice.id,
            original,
          })
        : sut.withFollowingOrigin('asset', source.id, copyId, () => Promise.resolve('applied'))
    ).then((result) => {
      settled = true;
      return result;
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(settled).toBe(false);
    } finally {
      release();
      await Promise.allSettled([editing, incoming]);
    }
    await editing;
    expect(await incoming).toBeTruthy();
  });

  it('rolls propagation writes back with the held origin when the callback fails', async () => {
    const { ctx, sut } = setup();
    const { user: alice } = await ctx.newUser();
    const { user: bob } = await ctx.newUser();
    const { asset: source } = await ctx.newAsset({ ownerId: alice.id });
    const { asset: copy } = await ctx.newAsset({ ownerId: bob.id });
    await ctx.newExif({ assetId: source.id, description: 'source' });
    await ctx.newExif({ assetId: copy.id, description: 'recipient' });
    await sut.createAssetOrigin({
      id: copy.id,
      sourceId: source.id,
      ownerId: bob.id,
      rootOwnerId: alice.id,
      partnerSharedById: alice.id,
    });

    await expect(
      sut.withFollowingOrigin('asset', source.id, copy.id, async () => {
        await sut.applyAssetFields(source.id, copy.id, [AssetOriginField.Description]);
        throw new Error('propagation interrupted');
      }),
    ).rejects.toThrow('propagation interrupted');

    const exif = await db
      .selectFrom('asset_exif')
      .select('description')
      .where('assetId', '=', copy.id)
      .executeTakeFirstOrThrow();
    expect(exif.description).toBe('recipient');
  });

  it('keeps stop-following behind the propagation commit', async () => {
    const { ctx, sut } = setup();
    const { user: alice } = await ctx.newUser();
    const { user: bob } = await ctx.newUser();
    const { asset: source } = await ctx.newAsset({ ownerId: alice.id });
    const { asset: copy } = await ctx.newAsset({ ownerId: bob.id });
    await ctx.newExif({ assetId: source.id, description: 'source' });
    await ctx.newExif({ assetId: copy.id, description: 'recipient' });
    await sut.createAssetOrigin({
      id: copy.id,
      sourceId: source.id,
      ownerId: bob.id,
      rootOwnerId: alice.id,
      partnerSharedById: alice.id,
    });
    const { promise: entered, resolve: ready } = Promise.withResolvers<void>();
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    const propagation = sut.withFollowingOrigin('asset', source.id, copy.id, async () => {
      await sut.applyAssetFields(source.id, copy.id, [AssetOriginField.Description]);
      ready();
      await held;
    });
    await entered;
    let stopped = false;
    const stopping = sut.stopFollowing(alice.id, bob.id).then(() => {
      stopped = true;
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(stopped).toBe(false);
    } finally {
      release();
      await Promise.all([propagation, stopping]);
    }
    expect((await sut.getOrigin('asset', copy.id))?.following).toBe(false);
    const exif = await db
      .selectFrom('asset_exif')
      .select('description')
      .where('assetId', '=', copy.id)
      .executeTakeFirstOrThrow();
    expect(exif.description).toBe('source');
  });

  it('records a copy, finds its followers and marks overridden fields', async () => {
    const { ctx, sut } = setup();
    const { user: alice } = await ctx.newUser();
    const { user: bob } = await ctx.newUser();
    const { asset: source } = await ctx.newAsset({ ownerId: alice.id });
    const { asset: copy } = await ctx.newAsset({ ownerId: bob.id });

    await sut.createAssetOrigin({
      id: copy.id,
      sourceId: source.id,
      ownerId: bob.id,
      rootOwnerId: alice.id,
      partnerSharedById: alice.id,
    });

    await expect(sut.getOrigin('asset', copy.id)).resolves.toEqual({
      id: copy.id,
      sourceId: source.id,
      ownerId: bob.id,
      rootOwnerId: alice.id,
      partnerSharedById: alice.id,
      sharedSpaceId: null,
      overriddenFields: [],
      following: true,
    });
    await expect(sut.getFollowers('asset', source.id)).resolves.toHaveLength(1);
    await expect(sut.getCopyId('asset', source.id, bob.id)).resolves.toBe(copy.id);
    await expect(sut.getCopyId('asset', source.id, alice.id)).resolves.toBeUndefined();

    await sut.markOverridden('asset', [copy.id, source.id], [AssetOriginField.Description]);
    await sut.markOverridden('asset', copy.id, [AssetOriginField.Description, AssetOriginField.Rating]);
    // another user's edit never changes bob's copy
    await sut.markOverridden('asset', copy.id, [AssetOriginField.Location], alice.id);
    await expect(sut.getOrigin('asset', copy.id)).resolves.toMatchObject({
      overriddenFields: [AssetOriginField.Description, AssetOriginField.Rating],
    });
    // a source is never a copy
    await expect(sut.getOrigin('asset', source.id)).resolves.toBeUndefined();
  });

  it('stops following when the partnership ends, keeping the copies', async () => {
    const { ctx, sut } = setup();
    const { user: alice } = await ctx.newUser();
    const { user: bob } = await ctx.newUser();
    const { user: carol } = await ctx.newUser();
    const { asset: source } = await ctx.newAsset({ ownerId: alice.id });
    const { asset: bobCopy } = await ctx.newAsset({ ownerId: bob.id });
    const { asset: carolCopy } = await ctx.newAsset({ ownerId: carol.id });
    const base = { sourceId: source.id, rootOwnerId: alice.id, partnerSharedById: alice.id };
    await sut.createAssetOrigin({ ...base, id: bobCopy.id, ownerId: bob.id });
    await sut.createAssetOrigin({ ...base, id: carolCopy.id, ownerId: carol.id });

    await sut.stopFollowing(alice.id, bob.id);

    await expect(sut.getOrigin('asset', bobCopy.id)).resolves.toMatchObject({ following: false });
    const followers = await sut.getFollowers('asset', source.id);
    expect(followers.map(({ id }) => id)).toEqual([carolCopy.id]);
  });

  it('never returns a copy that is gone', async () => {
    const { ctx, sut } = setup();
    const { user: alice } = await ctx.newUser();
    const { user: bob } = await ctx.newUser();
    const { asset: source } = await ctx.newAsset({ ownerId: alice.id });
    const { asset: copy } = await ctx.newAsset({ ownerId: bob.id });
    await sut.createAssetOrigin({
      id: copy.id,
      sourceId: source.id,
      ownerId: bob.id,
      rootOwnerId: alice.id,
      partnerSharedById: alice.id,
    });
    await db.deleteFrom('asset').where('id', '=', copy.id).execute();

    await expect(sut.getFollowers('asset', source.id)).resolves.toEqual([]);
    await expect(sut.getCopyId('asset', source.id, bob.id)).resolves.toBeUndefined();
  });

  it('maps a source person to the copy a library holds, keyed by owner and person group', async () => {
    const { ctx, sut } = setup();
    const { user: alice } = await ctx.newUser();
    const { user: bob } = await ctx.newUser();
    const { person: source } = await ctx.newPerson({ ownerId: alice.id });
    const { person: copy } = await ctx.newPerson({ ownerId: bob.id });
    const row = {
      ownerId: bob.id,
      personGroupId: copy.personGroupId,
      sourceOwnerId: alice.id,
      sourcePersonGroupId: source.personGroupId,
      rootOwnerId: alice.id,
      partnerSharedById: alice.id,
    };
    await sut.createPersonOrigin(row);

    await expect(sut.getPersonMapping(bob.id, source.personGroupId)).resolves.toEqual({
      ...row,
      sharedSpaceId: null,
      overriddenFields: [],
      following: true,
    });
    await expect(sut.getPersonMapping(alice.id, source.personGroupId)).resolves.toBeUndefined();
    await sut.markPersonOverridden(bob.id, [copy.personGroupId], ['name']);
    await sut.stopFollowing(alice.id, bob.id);
    await expect(sut.getPersonMapping(bob.id, source.personGroupId)).resolves.toMatchObject({
      overriddenFields: ['name'],
      following: false,
    });
    await expect(sut.getPersonFollowers(alice.id, source.personGroupId)).resolves.toEqual([]);
  });

  it('finds the items kept out by a removed copy, but not those the recipient deleted themselves', async () => {
    const { ctx, sut } = setup();
    const { user: alice } = await ctx.newUser();
    const { user: bob } = await ctx.newUser();
    const removedCopy = async () => {
      const { asset: source } = await ctx.newAsset({ ownerId: alice.id });
      const { asset: copy } = await ctx.newAsset({
        ownerId: bob.id,
        checksum: source.checksum,
        status: AssetStatus.Deleted,
        deletedAt: new Date(),
      });
      return { sourceId: source.id, copyId: copy.id };
    };
    const removed = await removedCopy();
    const deleted = await removedCopy();
    await sut.createAssetOrigin({
      id: deleted.copyId,
      sourceId: deleted.sourceId,
      ownerId: bob.id,
      rootOwnerId: alice.id,
      partnerSharedById: alice.id,
    });

    await expect(sut.getSourceIdsAwaitingDeletion([removed.sourceId, deleted.sourceId], bob.id)).resolves.toEqual([
      removed.sourceId,
    ]);
  });

  it('keeps a settled removal of copies settled', async () => {
    const { ctx, sut } = setup();
    const { user: alice } = await ctx.newUser();
    const { user: bob } = await ctx.newUser();
    await sut.startPartnerCopyCleanup(bob.id, alice.id, 3);
    const batch = { cursor: null, processed: 0 };
    await sut.advancePartnerCopyCleanup(bob.id, alice.id, { ...batch, state: CopyCleanupState.Done });
    // a batch still running when sharing started again
    await sut.advancePartnerCopyCleanup(bob.id, alice.id, { ...batch, state: CopyCleanupState.Running });
    await expect(sut.getPartnerCopyCleanup(bob.id, alice.id)).resolves.toMatchObject({ state: CopyCleanupState.Done });
  });

  it('tells whether a library holds content, live or trashed', async () => {
    const { ctx, sut } = setup();
    const { user: bob } = await ctx.newUser();
    const { asset: live } = await ctx.newAsset({ ownerId: bob.id });
    const { asset: trashed } = await ctx.newAsset({ ownerId: bob.id, deletedAt: new Date() });
    const { user: other } = await ctx.newUser();

    await expect(sut.libraryHasChecksum(bob.id, live.checksum)).resolves.toBe(true);
    await expect(sut.libraryHasChecksum(bob.id, trashed.checksum)).resolves.toBe(true);
    await expect(sut.libraryHasChecksum(other.id, live.checksum)).resolves.toBe(false);
  });

  it('lists copies and removals that have not finished', async () => {
    const { ctx, sut } = setup();
    const { user: alice } = await ctx.newUser();
    const { user: bob } = await ctx.newUser();
    await ctx.newPartner({ sharedById: alice.id, sharedWithId: bob.id });
    const backfill = { sharedById: alice.id, sharedWithId: bob.id };
    const removal = { ownerId: bob.id, partnerSharedById: alice.id };

    await sut.startBackfill(alice.id, bob.id, 3);
    await sut.startPartnerCopyCleanup(bob.id, alice.id, 3);
    await sut.advancePartnerCopyCleanup(bob.id, alice.id, {
      cursor: null,
      processed: 1,
      state: CopyCleanupState.Running,
    });
    const unfinished = await sut.listUnfinishedCopyWork();
    expect(unfinished.backfills).toContainEqual(backfill);
    expect(unfinished.removals).toContainEqual(removal);

    await sut.stopBackfill(alice.id, bob.id);
    await sut.advancePartnerCopyCleanup(bob.id, alice.id, { cursor: null, processed: 2, state: CopyCleanupState.Done });
    const after = await sut.listUnfinishedCopyWork();
    expect(after.backfills).not.toContainEqual(backfill);
    expect(after.removals).not.toContainEqual(removal);
  });

  it('keeps a backfill cursor that only moves forward', async () => {
    const { ctx, sut } = setup();
    const { user: alice } = await ctx.newUser();
    const { user: bob } = await ctx.newUser();
    await ctx.newPartner({ sharedById: alice.id, sharedWithId: bob.id });

    await sut.startBackfill(alice.id, bob.id, 3);
    const later = 'ffffffff-ffff-4fff-bfff-ffffffffffff';
    const earlier = '00000000-0000-4000-8000-000000000001';
    const version = async () => (await sut.getBackfill(alice.id, bob.id))!.version;
    const first = await version();
    const running = { processed: 2, state: PartnerBackfillState.Running };
    await expect(sut.advanceBackfill(alice.id, bob.id, { version: first, cursor: later, ...running })).resolves.toBe(
      true,
    );
    // a replayed earlier batch never moves the cursor back
    await expect(sut.advanceBackfill(alice.id, bob.id, { version: first, cursor: earlier, ...running })).resolves.toBe(
      false,
    );
    await expect(sut.getBackfill(alice.id, bob.id)).resolves.toEqual({
      sharedById: alice.id,
      sharedWithId: bob.id,
      state: PartnerBackfillState.Running,
      cursor: later,
      total: 3,
      done: 2,
      version: expect.any(String),
    });

    // the scope changed while a batch ran: that batch does not touch the new start
    const beforeRestart = await version();
    await sut.startBackfill(alice.id, bob.id, 5);
    await expect(
      sut.advanceBackfill(alice.id, bob.id, {
        version: beforeRestart,
        cursor: null,
        processed: 1,
        state: PartnerBackfillState.Done,
      }),
    ).resolves.toBe(false);
    await expect(sut.getBackfill(alice.id, bob.id)).resolves.toMatchObject({
      state: PartnerBackfillState.Pending,
      cursor: null,
      done: 0,
    });

    await sut.stopBackfill(alice.id, bob.id);
    await sut.advanceBackfill(alice.id, bob.id, {
      version: await version(),
      cursor: null,
      processed: 1,
      state: PartnerBackfillState.Done,
    });
    await expect(sut.getBackfill(alice.id, bob.id)).resolves.toMatchObject({ state: PartnerBackfillState.Stopped });
  });
});
