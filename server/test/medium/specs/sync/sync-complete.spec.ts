import { Kysely } from 'kysely';
import { DateTime } from 'luxon';
import { v7 } from 'uuid';
import { SyncEntityType, SyncRequestType } from 'src/enum.js';
import { SyncCheckpointRepository } from 'src/repositories/sync-checkpoint.repository.js';
import { DB } from 'src/schema/index.js';
import { toAck } from 'src/utils/sync.js';
import { SyncTestContext } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

let sharedDb: Kysely<DB>;

beforeAll(async () => {
  sharedDb = await getKyselyDB();
});

const createHarness = async (database: Kysely<DB> = sharedDb) => {
  const context = new SyncTestContext(database);
  const { auth, user, session } = await context.newSyncAuthUser();

  const recordCompletionCheckpoint = async (ageInDays: number) => {
    const updateId = v7({ msecs: DateTime.now().minus({ days: ageInDays }).toMillis() });
    await context.get(SyncCheckpointRepository).upsertAll([
      {
        type: SyncEntityType.SyncCompleteV1,
        sessionId: session.id,
        ack: toAck({ type: SyncEntityType.SyncCompleteV1, updateId }),
      },
    ]);
  };

  return { context, auth, user, session, recordCompletionCheckpoint };
};

describe('sync completion checkpoint behavior (SyncCompleteV1)', () => {
  it('completes cleanly when no checkpoint exists yet', async () => {
    const { context, auth } = await createHarness();

    await context.assertSyncIsComplete(auth, [SyncRequestType.AssetsV2]);
  });

  it('emits a reset event when the stored completion checkpoint has expired', async () => {
    const { context, auth, recordCompletionCheckpoint } = await createHarness();
    await recordCompletionCheckpoint(60);

    const events = await context.syncStream(auth, [SyncRequestType.AssetsV2]);
    expect(events).toEqual([{ type: SyncEntityType.SyncResetV1, data: {}, ack: 'SyncResetV1|reset' }]);
  });

  it('completes normally when the stored completion checkpoint is still fresh', async () => {
    const { context, auth, recordCompletionCheckpoint } = await createHarness();
    await recordCompletionCheckpoint(7);

    await context.assertSyncIsComplete(auth, [SyncRequestType.AssetsV2]);
  });
});
