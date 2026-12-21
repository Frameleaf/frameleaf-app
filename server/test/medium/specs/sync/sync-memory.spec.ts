import { Kysely } from 'kysely';
import { SyncEntityType, SyncRequestType } from 'src/enum.js';
import { MemoryRepository } from 'src/repositories/memory.repository.js';
import { DB } from 'src/schema/index.js';
import { SyncTestContext } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

const REQUEST_TYPES = [SyncRequestType.MemoriesV1];
const completeEvent = () => expect.objectContaining({ type: SyncEntityType.SyncCompleteV1 });

let sharedDb: Kysely<DB>;

beforeAll(async () => {
  sharedDb = await getKyselyDB();
});

const createHarness = async (database: Kysely<DB> = sharedDb) => {
  const context = new SyncTestContext(database);
  const { auth, user, session } = await context.newSyncAuthUser();
  const memories = context.get(MemoryRepository);

  return { context, auth, user, session, memories };
};

describe('memory entity synchronization (MemoryV1)', () => {
  it('delivers all memory fields on initial sync and settles after acknowledgement', async () => {
    const { context, auth, user } = await createHarness();
    const { memory } = await context.newMemory({ ownerId: user.id });

    const events = await context.syncStream(auth, REQUEST_TYPES);
    expect(events).toEqual([
      {
        ack: expect.any(String),
        type: SyncEntityType.MemoryV1,
        data: {
          id: memory.id,
          createdAt: expect.any(String),
          updatedAt: expect.any(String),
          deletedAt: memory.deletedAt,
          type: memory.type,
          data: memory.data,
          hideAt: memory.hideAt,
          showAt: memory.showAt,
          seenAt: memory.seenAt,
          memoryAt: expect.any(String),
          isSaved: memory.isSaved,
          ownerId: memory.ownerId,
        },
      },
      completeEvent(),
    ]);

    await context.syncAckAll(auth, events);
    await context.assertSyncIsComplete(auth, REQUEST_TYPES);
  });

  it('emits a delete tombstone when an existing memory is removed', async () => {
    const { context, auth, user, memories } = await createHarness();
    const { memory } = await context.newMemory({ ownerId: user.id });

    await context.syncStream(auth, REQUEST_TYPES);
    await memories.delete(memory.id);

    const events = await context.syncStream(auth, REQUEST_TYPES);
    expect(events).toEqual([
      {
        ack: expect.any(String),
        type: SyncEntityType.MemoryDeleteV1,
        data: {
          memoryId: memory.id,
        },
      },
      completeEvent(),
    ]);

    await context.syncAckAll(auth, events);
    await context.assertSyncIsComplete(auth, REQUEST_TYPES);
  });

  it('re-emits a memory after it is modified following an acknowledged sync', async () => {
    const { context, auth, user, memories } = await createHarness();
    const { memory } = await context.newMemory({ ownerId: user.id });

    const initialEvents = await context.syncStream(auth, REQUEST_TYPES);
    expect(initialEvents).toEqual([
      {
        ack: expect.any(String),
        type: SyncEntityType.MemoryV1,
        data: expect.objectContaining({ id: memory.id }),
      },
      completeEvent(),
    ]);
    await context.syncAckAll(auth, initialEvents);

    await memories.update(memory.id, { seenAt: new Date() });

    const updatedEvents = await context.syncStream(auth, REQUEST_TYPES);
    expect(updatedEvents).toEqual([
      {
        ack: expect.any(String),
        type: SyncEntityType.MemoryV1,
        data: expect.objectContaining({ id: memory.id }),
      },
      completeEvent(),
    ]);

    await context.syncAckAll(auth, updatedEvents);
    await context.assertSyncIsComplete(auth, REQUEST_TYPES);
  });

  it('does not expose another account’s memory creations or deletions', async () => {
    const { context, auth, memories } = await createHarness();
    const { user: otherUser } = await context.newUser();
    const { memory } = await context.newMemory({ ownerId: otherUser.id });

    await context.assertSyncIsComplete(auth, REQUEST_TYPES);
    await memories.delete(memory.id);
    await context.assertSyncIsComplete(auth, REQUEST_TYPES);
  });
});
