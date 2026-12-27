import { Kysely } from 'kysely';
import { AssetVisibility, SyncEntityType, SyncRequestType, SystemMetadataKey } from 'src/enum.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { SearchRepository } from 'src/repositories/search.repository.js';
import { SyncCheckpointRepository } from 'src/repositories/sync-checkpoint.repository.js';
import { SyncRepository } from 'src/repositories/sync.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { DB } from 'src/schema/index.js';
import { SyncTestContext } from 'test/medium.factory.js';
import { getKyselyDB, wait } from 'test/utils.js';

const STREAM = [SyncRequestType.AssetSmartSearchV1];
const vector = (hot: number) => JSON.stringify(Array.from({ length: 768 }, (_, index) => (index === hot ? 1 : 0)));
const change = (assetId: string) => ({
  ack: expect.any(String),
  type: SyncEntityType.AssetSmartSearchV1,
  data: { assetId, updatedAt: expect.any(String) },
});
const complete = expect.objectContaining({ type: SyncEntityType.SyncCompleteV1 });

let db: Kysely<DB>;

const setup = async () => {
  const ctx = new SyncTestContext(db);
  const { auth, user } = await ctx.newSyncAuthUser();
  const search = ctx.get(SearchRepository);
  const newSearchable = async (ownerId = user.id) => {
    const { asset } = await ctx.newAsset({ ownerId });
    await search.upsert(asset.id, vector(0));
    return asset.id;
  };
  /** Everything new since the last call, acknowledged. */
  const drain = async () => {
    const events = await ctx.syncStream(auth, STREAM);
    await ctx.syncAckAll(auth, events);
    return events;
  };
  return { ctx, auth, user, search, newSearchable, drain };
};

beforeAll(async () => {
  db = await getKyselyDB();
});

describe('Smart search changes (AssetSmartSearchV1)', () => {
  it('sends each photo once, then only the ones that changed', async () => {
    const { search, newSearchable, drain, ctx, auth } = await setup();
    const first = await newSearchable();
    const second = await newSearchable();
    expect(await drain()).toEqual([change(first), change(second), complete]);
    await ctx.assertSyncIsComplete(auth, STREAM);

    await search.upsert(second, vector(1));
    expect(await drain()).toEqual([change(second), complete]);
    await ctx.assertSyncIsComplete(auth, STREAM);
  });

  it('does not count the same vector written again, or only its model key', async () => {
    const { ctx, auth, search, newSearchable, drain } = await setup();
    const id = await newSearchable();
    await drain();

    await search.upsert(id, vector(0));
    await search.keyLegacyEmbeddings(`clip:${'a'.repeat(64)}`, 1000);
    const { producerModelKey } = await db
      .selectFrom('smart_search')
      .select('producerModelKey')
      .where('assetId', '=', id)
      .executeTakeFirstOrThrow();
    expect(producerModelKey).not.toBeNull();
    await ctx.assertSyncIsComplete(auth, STREAM);
  });

  it('leaves out Locked photos and other accounts, and sends a photo once it leaves Locked', async () => {
    const { ctx, auth, user, search, newSearchable, drain } = await setup();
    const { user: other } = await ctx.newUser();
    await newSearchable(other.id);
    const { asset } = await ctx.newAsset({ ownerId: user.id, visibility: AssetVisibility.Locked });
    const id = asset.id;
    await search.upsert(id, vector(0));
    const elevated = { ...auth, session: { ...auth.session!, hasElevatedPermission: true } };
    await ctx.assertSyncIsComplete(auth, STREAM);
    await ctx.assertSyncIsComplete(elevated, STREAM);
    await drain();

    await ctx.get(AssetRepository).unlock([id]);
    expect(await drain()).toEqual([change(id), complete]);
  });

  it('sends photos again after the index is cleared and rebuilt', async () => {
    const { ctx, auth, search, newSearchable, drain } = await setup();
    const id = await newSearchable();
    await drain();

    await ctx.get(DatabaseRepository).deleteAllSearchEmbeddings();
    await ctx.assertSyncIsComplete(auth, STREAM);

    await search.upsert(id, vector(0));
    expect(await drain()).toEqual([change(id), complete]);
  });
});

describe('The copy of the index phones keep', () => {
  const options = async (userId: string, updateId?: string) => {
    await wait(2); // a change under a millisecond old is left for the next page
    const { nowId } = await new SyncCheckpointRepository(db).getSettledNow();
    return { nowId, userId, ack: updateId ? { type: SyncEntityType.AssetSmartSearchV1, updateId } : undefined };
  };

  it('pages through the vectors, then sends only what changed', async () => {
    const { user, search, newSearchable } = await setup();
    const repository = new SyncRepository(db).assetSmartSearch;
    const first = await newSearchable();
    const second = await newSearchable();

    const one = await repository.getVectors(await options(user.id), user.id, 1);
    expect(one).toEqual([{ assetId: first, updateId: expect.any(String), embedding: vector(0).replaceAll(' ', '') }]);
    const two = await repository.getVectors(await options(user.id, one[0].updateId), user.id, 10);
    expect(two.map(({ assetId }) => assetId)).toEqual([second]);
    expect(await repository.getVectors(await options(user.id, two[0].updateId), user.id, 10)).toEqual([]);

    await search.upsert(first, vector(3));
    const changed = await repository.getVectors(await options(user.id, two[0].updateId), user.id, 10);
    expect(changed).toEqual([{ assetId: first, updateId: expect.any(String), embedding: vector(3) }]);
  });

  it('waits for a photo written earlier but not committed yet', async () => {
    const { user, search, newSearchable } = await setup();
    const repository = new SyncRepository(db).assetSmartSearch;
    const slow = await newSearchable();
    const quick = await newSearchable();
    const last = (await repository.getVectors(await options(user.id), user.id, 10)).at(-1)!.updateId;

    const transaction = await db.startTransaction().execute();
    await new SearchRepository(transaction).upsert(slow, vector(1));
    await wait(5);
    await search.upsert(quick, vector(2));
    // Sending `quick` now would move the cursor past `slow`.
    expect(await repository.getVectors(await options(user.id, last), user.id, 10)).toEqual([]);

    await transaction.commit().execute();
    const sent = await repository.getVectors(await options(user.id, last), user.id, 10);
    expect(sent.map(({ assetId }) => assetId)).toEqual([slow, quick]);
  });

  it('never holds a Locked photo or one of another account', async () => {
    const { ctx, user, search, newSearchable } = await setup();
    const { user: other } = await ctx.newUser();
    await newSearchable(other.id);
    const { asset } = await ctx.newAsset({ ownerId: user.id, visibility: AssetVisibility.Locked });
    await search.upsert(asset.id, vector(0));
    const repository = new SyncRepository(db).assetSmartSearch;
    const unlocked = { ...(await options(user.id)), revealLockedOwnerId: user.id };
    expect(await repository.getVectors(await options(user.id), user.id, 10)).toEqual([]);
    expect(await repository.getVectors(unlocked, user.id, 10)).toEqual([]);
  });

  it('measures the scale again once the index was cleared', async () => {
    const { search, newSearchable } = await setup();
    await newSearchable();
    await newSearchable();
    expect(await search.countEmbeddingsUpTo(1)).toBe(1);
    const metadata = new SystemMetadataRepository(db);
    const measured = await search.measureCopyScale('model', 10);
    expect(measured).toMatchObject({ index: 'model', sampled: expect.any(Number) });
    expect(await metadata.get(SystemMetadataKey.SmartSearchScale)).toEqual(measured);

    const logger = LoggingRepository.create();
    await new DatabaseRepository(db, logger, new ConfigRepository()).deleteAllSearchEmbeddings();
    expect(await metadata.get(SystemMetadataKey.SmartSearchScale)).toBeNull();
    expect(await search.measureCopyScale('model', 10)).toBeNull();
  });
});
