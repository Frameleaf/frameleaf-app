import { Kysely, sql } from 'kysely';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { ContentCredentialRepository } from 'src/repositories/content-credential.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

// FL-2192: the backfill reads each file once; what it could not read is kept apart from its cursor.
let database: Kysely<DB>;
beforeAll(async () => {
  database = await getKyselyDB();
});
beforeEach(async () => {
  await sql`truncate asset, asset_processing_failure cascade`.execute(database);
});

describe(ContentCredentialRepository.name, () => {
  it('finds unreadable files and files that come back online again, and no others', async () => {
    const { ctx } = newMediumService(BaseService, { database, real: [AssetRepository], mock: [LoggingRepository] });
    const sut = new ContentCredentialRepository(database);
    const { user } = await ctx.newUser();
    const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
    for (const n of [1, 2, 3, 4, 5]) {
      await ctx.newAsset({ id: id(n), ownerId: user.id, originalPath: `/data/${n}.${n === 5 ? 'txt' : 'jpg'}` });
    }
    // what a library scan does to a file it cannot find, and when it finds it again
    const setOffline = (ids: string[], isOffline: boolean) =>
      database
        .updateTable('asset')
        .set({ isOffline, deletedAt: isOffline ? new Date() : null })
        .where('id', 'in', ids)
        .execute();
    const slice = async (retries: boolean, afterId: string | null = null, limit = 10) => {
      const rows = await sut.getBackfillSlice({ afterId, limit, readVersion: 1, retries });
      return rows.map((row) => row.id);
    };
    await setOffline([id(2), id(4)], true);

    expect(await slice(false, null, 1)).toEqual([id(1)]);
    await sut.keepPassedOver({ afterId: null, lastId: id(1), sliceIds: [id(1)], readVersion: 1 });
    expect(await sut.hasRetries(1)).toBe(false);
    expect(await slice(false, id(1))).toEqual([id(3)]);
    // one comes back online between the slice and this: it was passed over all the same
    await setOffline([id(4)], false);
    await sut.keepPassedOver({ afterId: id(1), lastId: null, sliceIds: [id(3)], readVersion: 1 });
    await setOffline([id(4)], true);
    await sut.keepForRetry([id(3)]);
    expect(await slice(false, id(3))).toEqual([]);

    // the next night only the unreadable file is read again
    expect(await slice(true)).toEqual([id(3)]);
    await sut.stopRetry(id(3));
    expect(await slice(true)).toEqual([]);
    expect(await sut.hasRetries(1)).toBe(true);

    await setOffline([id(2), id(4)], false);
    expect(await slice(true)).toEqual([id(2), id(4)]);
    expect(await slice(false)).toEqual([id(1), id(3)]);
    await sut.stopRetry(id(2));
    await sut.stopRetry(id(4));
    expect(await sut.hasRetries(1)).toBe(false);

    // a file read before its drive went away is not read again when it returns
    await setOffline([id(1), id(2)], true);
    await sut.keepPassedOver({ afterId: id(4), lastId: null, sliceIds: [], readVersion: 1 });
    await setOffline([id(1), id(2)], false);
    expect(await slice(true)).toEqual([]);
  });

  it('says whether the original is still the one that was read', async () => {
    const { ctx } = newMediumService(BaseService, { database, real: [AssetRepository], mock: [LoggingRepository] });
    const sut = new ContentCredentialRepository(database);
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id, originalPath: '/data/1.jpg' });
    const credentials = {
      activeManifest: {},
      signer: null,
      signedAt: null,
      claimGenerator: null,
      isAiGenerated: false,
      isAiEdited: false,
      validationOk: true,
      validationErrors: [],
      readVersion: 1,
    } as unknown as Parameters<typeof sut.upsert>[1];
    const source = { checksum: asset.checksum, originalPath: '/data/1.jpg' };
    const moved = { ...source, originalPath: '/data/2.jpg' };

    expect(await sut.upsert(asset.id, credentials, moved)).toBe(false);
    expect(await sut.deleteByAssetId(asset.id, source)).toBe(true);
    expect(await sut.upsert(asset.id, credentials, source)).toBe(true);
    expect(await sut.deleteByAssetId(asset.id, moved)).toBe(false);
    expect(await sut.getByAssetId(asset.id)).not.toBeNull();
    expect(await sut.deleteByAssetId(asset.id, source)).toBe(true);
    expect(await sut.getByAssetId(asset.id)).toBeNull();
  });
});
