import { Kysely } from 'kysely';
import { SyncEntityType, SyncRequestType } from 'src/enum.js';
import { MemoryRepository } from 'src/repositories/memory.repository.js';
import { DB } from 'src/schema/index.js';
import { SyncTestContext } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

const REQUEST_TYPES = [SyncRequestType.MemoryToAssetsV1];
const completeEvent = () => expect.objectContaining({ type: SyncEntityType.SyncCompleteV1 });

let sharedDb: Kysely<DB>;

beforeAll(async () => {
  sharedDb = await getKyselyDB();
});

const createHarness = async (database: Kysely<DB> = sharedDb) => {
  const context = new SyncTestContext(database);
  const { auth, user, session } = await context.newSyncAuthUser();
  const memories = context.get(MemoryRepository);

  const linkAssetToMemory = async (ownerId: string) => {
    const { asset } = await context.newAsset({ ownerId });
    const { memory } = await context.newMemory({ ownerId });
    await context.newMemoryAsset({ memoryId: memory.id, assetId: asset.id });
    return { asset, memory };
  };

  return { context, auth, user, session, memories, linkAssetToMemory };
};

describe('memory-to-asset relation synchronization (MemoryToAssetV1)', () => {
  it('streams a newly created memory-asset association and advances checkpoint on ack', async () => {
    const { context, auth, user, linkAssetToMemory } = await createHarness();
    const { asset, memory } = await linkAssetToMemory(user.id);

    const events = await context.syncStream(auth, REQUEST_TYPES);
    expect(events).toEqual([
      {
        ack: expect.any(String),
        type: SyncEntityType.MemoryToAssetV1,
        data: {
          memoryId: memory.id,
          assetId: asset.id,
        },
      },
      completeEvent(),
    ]);

    await context.syncAckAll(auth, events);
    await context.assertSyncIsComplete(auth, REQUEST_TYPES);
  });

  it('streams a delete event after an asset is detached from a memory', async () => {
    const { context, auth, user, memories, linkAssetToMemory } = await createHarness();
    const { asset, memory } = await linkAssetToMemory(user.id);

    await context.syncStream(auth, REQUEST_TYPES);
    await memories.removeAssetIds(memory.id, [asset.id]);

    const events = await context.syncStream(auth, REQUEST_TYPES);
    expect(events).toEqual([
      {
        ack: expect.any(String),
        type: SyncEntityType.MemoryToAssetDeleteV1,
        data: {
          assetId: asset.id,
          memoryId: memory.id,
        },
      },
      completeEvent(),
    ]);

    await context.syncAckAll(auth, events);
    await context.assertSyncIsComplete(auth, REQUEST_TYPES);
  });

  it('isolates memory-asset creations and removals from other accounts', async () => {
    const { context, auth: observerAuth, memories, linkAssetToMemory } = await createHarness();
    const { auth: ownerAuth, user: owner } = await context.newSyncAuthUser();
    const { asset, memory } = await linkAssetToMemory(owner.id);

    expect(await context.syncStream(ownerAuth, REQUEST_TYPES)).toEqual([
      expect.objectContaining({ type: SyncEntityType.MemoryToAssetV1 }),
      completeEvent(),
    ]);
    await context.assertSyncIsComplete(observerAuth, REQUEST_TYPES);

    await memories.removeAssetIds(memory.id, [asset.id]);

    expect(await context.syncStream(ownerAuth, REQUEST_TYPES)).toEqual([
      expect.objectContaining({ type: SyncEntityType.MemoryToAssetDeleteV1 }),
      completeEvent(),
    ]);
    await context.assertSyncIsComplete(observerAuth, REQUEST_TYPES);
  });
});
