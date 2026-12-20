import { Kysely } from 'kysely';
import { SyncEntityType, SyncRequestType } from 'src/enum.js';
import { StackRepository } from 'src/repositories/stack.repository.js';
import { DB } from 'src/schema/index.js';
import { SyncTestContext } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

const REQUEST_TYPES = [SyncRequestType.StacksV1];
const completeEvent = () => expect.objectContaining({ type: SyncEntityType.SyncCompleteV1 });

let sharedDb: Kysely<DB>;

beforeAll(async () => {
  sharedDb = await getKyselyDB();
});

const createHarness = async (database: Kysely<DB> = sharedDb) => {
  const context = new SyncTestContext(database);
  const { auth, user, session } = await context.newSyncAuthUser();
  const stacks = context.get(StackRepository);

  const createTwoAssetStack = async (ownerId: string) => {
    const { asset: primary } = await context.newAsset({ ownerId });
    const { asset: secondary } = await context.newAsset({ ownerId });
    const { stack } = await context.newStack({ ownerId }, [primary.id, secondary.id]);
    return { primary, secondary, stack };
  };

  return { context, auth, user, session, stacks, createTwoAssetStack };
};

describe('stack entity synchronization (StackV1)', () => {
  it('delivers a newly created stack with timestamps and settles after ack', async () => {
    const { context, auth, user, createTwoAssetStack } = await createHarness();
    const { stack } = await createTwoAssetStack(user.id);

    const events = await context.syncStream(auth, REQUEST_TYPES);
    expect(events).toEqual([
      {
        ack: expect.stringContaining('StackV1'),
        type: SyncEntityType.StackV1,
        data: {
          id: stack.id,
          createdAt: (stack.createdAt as Date).toISOString(),
          updatedAt: (stack.updatedAt as Date).toISOString(),
          primaryAssetId: stack.primaryAssetId,
          ownerId: stack.ownerId,
        },
      },
      completeEvent(),
    ]);

    await context.syncAckAll(auth, events);
    await context.assertSyncIsComplete(auth, REQUEST_TYPES);
  });

  it('emits a delete event when a stack is removed', async () => {
    const { context, auth, user, stacks, createTwoAssetStack } = await createHarness();
    const { stack } = await createTwoAssetStack(user.id);
    await stacks.delete(stack.id);

    const events = await context.syncStream(auth, REQUEST_TYPES);
    expect(events).toEqual([
      {
        ack: expect.stringContaining('StackDeleteV1'),
        type: SyncEntityType.StackDeleteV1,
        data: { stackId: stack.id },
      },
      completeEvent(),
    ]);

    await context.syncAckAll(auth, events);
    await context.assertSyncIsComplete(auth, REQUEST_TYPES);
  });

  it('re-emits a stack when its primary asset changes after acknowledgement', async () => {
    const { context, auth, user, stacks, createTwoAssetStack } = await createHarness();
    const { secondary, stack } = await createTwoAssetStack(user.id);

    const initialEvents = await context.syncStream(auth, REQUEST_TYPES);
    expect(initialEvents).toEqual([expect.objectContaining({ type: SyncEntityType.StackV1 }), completeEvent()]);
    await context.syncAckAll(auth, initialEvents);

    await stacks.update(stack.id, { primaryAssetId: secondary.id });

    const updatedEvents = await context.syncStream(auth, REQUEST_TYPES);
    expect(updatedEvents).toEqual([
      {
        ack: expect.stringContaining('StackV1'),
        type: SyncEntityType.StackV1,
        data: expect.objectContaining({ id: stack.id, primaryAssetId: secondary.id }),
      },
      completeEvent(),
    ]);

    await context.syncAckAll(auth, updatedEvents);
    await context.assertSyncIsComplete(auth, REQUEST_TYPES);
  });

  it('does not leak stack creations or deletions belonging to another user', async () => {
    const { context, auth, stacks, createTwoAssetStack } = await createHarness();
    const { user: otherUser } = await context.newUser();
    const { stack } = await createTwoAssetStack(otherUser.id);

    await context.assertSyncIsComplete(auth, REQUEST_TYPES);
    await stacks.delete(stack.id);
    await context.assertSyncIsComplete(auth, REQUEST_TYPES);
  });
});
