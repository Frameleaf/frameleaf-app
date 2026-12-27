import { Kysely } from 'kysely';
import { AssetVisibility, SyncEntityType, SyncRequestType } from 'src/enum.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { SearchRepository } from 'src/repositories/search.repository.js';
import { DB } from 'src/schema/index.js';
import { SyncTestContext } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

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
