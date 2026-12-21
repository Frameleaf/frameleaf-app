import { Kysely } from 'kysely';
import { SyncEntityType, SyncRequestType } from 'src/enum.js';
import { SessionRepository } from 'src/repositories/session.repository.js';
import { DB } from 'src/schema/index.js';
import { SyncTestContext } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

const ASSET_STREAM = [SyncRequestType.AssetsV2];
const RESET_FRAME = { type: SyncEntityType.SyncResetV1, data: {}, ack: 'SyncResetV1|reset' };
const completeEvent = () => expect.objectContaining({ type: SyncEntityType.SyncCompleteV1 });

let sharedDb: Kysely<DB>;

beforeAll(async () => {
  sharedDb = await getKyselyDB();
});

const createHarness = async (database: Kysely<DB> = sharedDb) => {
  const context = new SyncTestContext(database);
  const { auth, user, session } = await context.newSyncAuthUser();

  const flagSessionForReset = async () => {
    await context.get(SessionRepository).update(auth.session!.id, {
      isPendingSyncReset: true,
    });
  };

  return { context, auth, user, session, flagSessionForReset };
};

describe('sync session reset lifecycle (SyncResetV1)', () => {
  it('completes immediately when no reset is flagged and no changes exist', async () => {
    const { context, auth } = await createHarness();

    await context.assertSyncIsComplete(auth, ASSET_STREAM);
  });

  it('emits only a reset frame when the session is marked for sync reset', async () => {
    const { context, auth, flagSessionForReset } = await createHarness();
    await flagSessionForReset();

    const events = await context.syncStream(auth, ASSET_STREAM);
    expect(events).toEqual([RESET_FRAME]);
  });

  it('suppresses entity events whenever a reset is pending', async () => {
    const { context, auth, user, flagSessionForReset } = await createHarness();
    await context.newAsset({ ownerId: user.id });

    await expect(context.syncStream(auth, ASSET_STREAM)).resolves.toEqual([
      expect.objectContaining({ type: SyncEntityType.AssetV2 }),
      completeEvent(),
    ]);

    await flagSessionForReset();

    await expect(context.syncStream(auth, ASSET_STREAM)).resolves.toEqual([RESET_FRAME]);
  });

  it('clears a pending reset flag and streams entities when the client requests reset', async () => {
    const { context, auth, user, flagSessionForReset } = await createHarness();
    await context.newAsset({ ownerId: user.id });
    await flagSessionForReset();

    await expect(context.syncStream(auth, ASSET_STREAM, true)).resolves.toEqual([
      expect.objectContaining({ type: SyncEntityType.AssetV2 }),
      completeEvent(),
    ]);
  });

  it('replays previously acknowledged entities after a reset frame is acknowledged', async () => {
    const { context, auth, user, flagSessionForReset } = await createHarness();
    await context.newAsset({ ownerId: user.id });

    const initialEvents = await context.syncStream(auth, ASSET_STREAM);
    await context.syncAckAll(auth, initialEvents);

    await flagSessionForReset();

    const resetEvents = await context.syncStream(auth, ASSET_STREAM);
    await context.syncAckAll(auth, resetEvents);

    const replayedEvents = await context.syncStream(auth, ASSET_STREAM);
    expect(replayedEvents).toEqual([expect.objectContaining({ type: SyncEntityType.AssetV2 }), completeEvent()]);
  });
});
