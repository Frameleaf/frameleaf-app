import { Kysely, sql } from 'kysely';
import { SyncEntityType, SyncRequestType } from 'src/enum.js';
import { SyncCheckpointRepository } from 'src/repositories/sync-checkpoint.repository.js';
import { DB } from 'src/schema/index.js';
import { SyncTestContext } from 'test/medium.factory.js';
import { getKyselyDB, wait } from 'test/utils.js';

let db: Kysely<DB>;

beforeAll(async () => {
  db = await getKyselyDB();
});

const setup = async () => {
  const ctx = new SyncTestContext(db);
  const { auth, user } = await ctx.newSyncAuthUser();

  const drain = async (types: SyncRequestType[], reset?: boolean) => {
    const events = await ctx.syncStream(auth, types, reset);
    await ctx.syncAckAll(auth, events);
    return events;
  };

  return { ctx, auth, user, drain };
};

describe('Phone sync with concurrent long transactions', () => {
  it('does not miss a row written early in a long transaction during AssetsV2 delta sync', async () => {
    const { ctx, user, drain } = await setup();
    const { asset: early } = await ctx.newAsset({ ownerId: user.id, originalFileName: 'early-v1.jpg' });
    const { asset: later } = await ctx.newAsset({ ownerId: user.id, originalFileName: 'later-v1.jpg' });
    await wait(2);
    await drain([SyncRequestType.AssetsV2]);

    const tx = await db.startTransaction().execute();
    let settled = false;
    try {
      await tx.updateTable('asset').set({ originalFileName: 'early-v2.jpg' }).where('id', '=', early.id).execute();
      await wait(10);

      await db.updateTable('asset').set({ originalFileName: 'later-v2.jpg' }).where('id', '=', later.id).execute();
      await wait(5);

      // While `tx` is still open, sync must not advance the checkpoint past `early`'s updateId.
      const midSync = await drain([SyncRequestType.AssetsV2]);
      expect(midSync.filter((event) => event.type === SyncEntityType.AssetV2)).toEqual([]);

      await tx.commit().execute();
      settled = true;
      await wait(5);

      const afterCommit = await drain([SyncRequestType.AssetsV2]);
      const received = afterCommit.filter((event) => event.type === SyncEntityType.AssetV2);

      expect(received).toEqual([
        expect.objectContaining({ data: expect.objectContaining({ id: early.id, originalFileName: 'early-v2.jpg' }) }),
        expect.objectContaining({ data: expect.objectContaining({ id: later.id, originalFileName: 'later-v2.jpg' }) }),
      ]);
    } finally {
      if (!settled) {
        await tx
          .rollback()
          .execute()
          .catch(() => undefined);
      }
    }
  });

  it('does not miss a row written early in a long transaction across AssetsV3 bootstrap and delta sync', async () => {
    const { ctx, user, drain } = await setup();
    const { asset: early } = await ctx.newAsset({ ownerId: user.id, originalFileName: 'boot-early-v1.jpg' });

    const tx = await db.startTransaction().execute();
    let settled = false;
    try {
      await tx.updateTable('asset').set({ originalFileName: 'boot-early-v2.jpg' }).where('id', '=', early.id).execute();
      await wait(10);

      const bootstrap = await drain([SyncRequestType.AssetsV3]);
      expect(
        bootstrap.some(
          (event) => event.type === SyncEntityType.AssetV3 && event.data?.originalFileName === 'boot-early-v2.jpg',
        ),
      ).toBe(false);

      await tx.commit().execute();
      settled = true;

      const { asset: later } = await ctx.newAsset({ ownerId: user.id, originalFileName: 'boot-later.jpg' });
      await wait(5);

      const delta = await drain([SyncRequestType.AssetsV3]);
      const received = delta.filter((event) => event.type === SyncEntityType.AssetV3);

      expect(received).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            data: expect.objectContaining({ id: early.id, originalFileName: 'boot-early-v2.jpg' }),
          }),
          expect.objectContaining({
            data: expect.objectContaining({ id: later.id, originalFileName: 'boot-later.jpg' }),
          }),
        ]),
      );
    } finally {
      if (!settled) {
        await tx
          .rollback()
          .execute()
          .catch(() => undefined);
      }
    }
  });

  it('does not let a long read-only transaction (such as a backup) hold up phone sync', async () => {
    const { ctx, user, drain } = await setup();
    await drain([SyncRequestType.AssetsV2]);

    const readOnlyTx = await db.startTransaction().setAccessMode('read only').execute();
    try {
      await sql`select 1`.execute(readOnlyTx);
      await wait(10);

      const { asset: fresh } = await ctx.newAsset({ ownerId: user.id, originalFileName: 'during-backup.jpg' });
      await wait(5);

      const synced = await drain([SyncRequestType.AssetsV2]);
      expect(synced.filter((event) => event.type === SyncEntityType.AssetV2)).toEqual([
        expect.objectContaining({
          data: expect.objectContaining({ id: fresh.id, originalFileName: 'during-backup.jpg' }),
        }),
      ]);
    } finally {
      await readOnlyTx
        .rollback()
        .execute()
        .catch(() => undefined);
    }
  });

  it('caps backtrack when a long write transaction exceeds the maximum wait window', async () => {
    const { ctx, user } = await setup();
    const { asset: slow } = await ctx.newAsset({ ownerId: user.id, originalFileName: 'long-import-v1.jpg' });
    const checkpoints = new SyncCheckpointRepository(db);

    const longTx = await db.startTransaction().execute();
    try {
      await longTx
        .updateTable('asset')
        .set({ originalFileName: 'long-import-v2.jpg' })
        .where('id', '=', slow.id)
        .execute();
      await wait(5);

      // Commit a fresh row while the long write transaction is open.
      const { asset: fresh } = await ctx.newAsset({ ownerId: user.id, originalFileName: 'fresh-during-import.jpg' });
      const { updateId: freshUpdateId } = await db
        .selectFrom('asset')
        .select('updateId')
        .where('id', '=', fresh.id)
        .executeTakeFirstOrThrow();

      // Within the default 2-minute cap, the cut-off stays before the fresh row.
      const { nowId: heldNowId } = await checkpoints.getSettledNow();
      expect(heldNowId < freshUpdateId).toBe(true);

      // Once the fresh row is older than a short cap (30ms), the cut-off advances past it even while `longTx` is open.
      await wait(50);
      const { nowId: cappedNowId } = await checkpoints.getSettledNow(30);
      expect(cappedNowId > freshUpdateId).toBe(true);
    } finally {
      await longTx
        .rollback()
        .execute()
        .catch(() => undefined);
    }
  });

  it('repairs a row skipped past the checkpoint on a full sync reset', async () => {
    const { ctx, auth, user, drain } = await setup();
    const { asset: skipped } = await ctx.newAsset({ ownerId: user.id, originalFileName: 'skipped-over.jpg' });
    await wait(5);
    const { asset: newer } = await ctx.newAsset({ ownerId: user.id, originalFileName: 'newer.jpg' });
    const { updateId: newerUpdateId } = await db
      .selectFrom('asset')
      .select('updateId')
      .where('id', '=', newer.id)
      .executeTakeFirstOrThrow();

    // Advance the session checkpoint past `skipped` (as would happen if a transaction exceeded the cap).
    await ctx.syncAckAll(auth, [{ type: SyncEntityType.AssetV2, ack: `${SyncEntityType.AssetV2}|${newerUpdateId}` }]);
    await wait(2);

    // Normal incremental sync cannot see `skipped` because its updateId is behind the checkpoint.
    const incremental = await drain([SyncRequestType.AssetsV2]);
    expect(incremental.filter((event) => event.type === SyncEntityType.AssetV2)).toEqual([]);

    // A full sync reset clears checkpoints and repairs the missed row.
    const replayed = await drain([SyncRequestType.AssetsV2], true);
    expect(replayed.filter((event) => event.type === SyncEntityType.AssetV2)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          data: expect.objectContaining({ id: skipped.id, originalFileName: 'skipped-over.jpg' }),
        }),
        expect.objectContaining({
          data: expect.objectContaining({ id: newer.id, originalFileName: 'newer.jpg' }),
        }),
      ]),
    );
  });
});
