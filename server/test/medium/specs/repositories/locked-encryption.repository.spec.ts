import { Kysely, sql } from 'kysely';
import { AssetFileType, AssetVisibility } from 'src/enum.js';
import { LockedEncryptionRepository } from 'src/repositories/locked-encryption.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

let db: Kysely<DB>;
beforeAll(async () => {
  db = await getKyselyDB();
});

describe('Locked items a sweep looks at (FL-2529)', () => {
  it('lists those changed since, being unlocked or named, and no others', async () => {
    const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
    const { user } = await ctx.newUser();
    const add = async () => (await ctx.newAsset({ ownerId: user.id, visibility: AssetVisibility.Locked })).asset.id;
    const ids = [await add(), await add(), await add(), await add()];
    const [fresh, unlocking, named] = ids;
    await sql`UPDATE asset_lock SET "lockedAt" = now() - interval '30 days' WHERE "assetId" = ANY(${ids}::uuid[])`.execute(
      db,
    );
    await sql`UPDATE asset_lock SET "pendingUnlockAt" = now() WHERE "assetId" = ${unlocking}::uuid`.execute(db);

    const repository = new LockedEncryptionRepository(db);
    const list = async (only?: { since: Date | null; ids: string[] }) =>
      (await repository.getLockedAssets(user.id, only)).map(({ id }) => id).toSorted();
    // everything so far is older than this
    const since = new Date(Date.now() + 1000);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    await ctx.newAssetFile({ assetId: fresh, type: AssetFileType.Preview, path: '/thumbs/new.jpg' });

    expect(await list()).toEqual(ids.toSorted());
    expect(await list({ since: null, ids: [] })).toEqual([unlocking]);
    expect(await list({ since, ids: [named] })).toEqual([fresh, unlocking, named].toSorted());
  });
});
