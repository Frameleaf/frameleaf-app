import { Kysely } from 'kysely';
import { SyncEntityType, SyncRequestType } from 'src/enum.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { DB } from 'src/schema/index.js';
import { SyncTestContext } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

const AUTH_USER_REQUEST = [SyncRequestType.AuthUsersV2];

const completeMarker = () => expect.objectContaining({ type: SyncEntityType.SyncCompleteV1 });

const createIsolatedAuthUserHarness = async () => {
  const isolatedDb: Kysely<DB> = await getKyselyDB();
  const syncCtx = new SyncTestContext(isolatedDb);
  const { auth, user, session } = await syncCtx.newSyncAuthUser();
  const userRepo = syncCtx.get(UserRepository);

  const streamAuthUser = () => syncCtx.syncStream(auth, AUTH_USER_REQUEST);

  const ackAndVerifyDrained = async (events: Array<{ type: string; ack: string }>) => {
    await syncCtx.syncAckAll(auth, events);
    await syncCtx.assertSyncIsComplete(auth, AUTH_USER_REQUEST);
  };

  return { syncCtx, auth, user, session, userRepo, streamAuthUser, ackAndVerifyDrained };
};

describe('Authenticated user sync stream (AuthUserV2)', () => {
  it('streams the full profile payload for the authenticated user and drains on ack', async () => {
    const { user, streamAuthUser, ackAndVerifyDrained } = await createIsolatedAuthUserHarness();

    const events = await streamAuthUser();
    expect(events).toEqual([
      {
        ack: expect.any(String),
        type: SyncEntityType.AuthUserV2,
        data: {
          id: user.id,
          isAdmin: user.isAdmin,
          deletedAt: user.deletedAt,
          name: user.name,
          avatarColor: user.avatarColor,
          email: user.email,
          pinCode: user.pinCode,
          hasProfileImage: false,
          profileChangedAt: (user.profileChangedAt as Date).toISOString(),
          oauthId: user.oauthId,
          quotaSizeInBytes: user.quotaSizeInBytes,
          quotaUsageInBytes: user.quotaUsageInBytes,
          storageLabel: user.storageLabel,
        },
      },
      completeMarker(),
    ]);

    await ackAndVerifyDrained(events);
  });

  it('streams subsequent mutations after acknowledging the initial auth user snapshot', async () => {
    const { syncCtx, auth, user, userRepo, streamAuthUser } = await createIsolatedAuthUserHarness();

    const initialEvents = await streamAuthUser();
    expect(initialEvents).toEqual([
      {
        ack: expect.any(String),
        type: SyncEntityType.AuthUserV2,
        data: expect.objectContaining({
          id: user.id,
          isAdmin: false,
        }),
      },
      completeMarker(),
    ]);

    await syncCtx.syncAckAll(auth, initialEvents);
    await userRepo.update(user.id, { isAdmin: true });

    const updatedEvents = await streamAuthUser();
    expect(updatedEvents).toEqual([
      {
        ack: expect.any(String),
        type: SyncEntityType.AuthUserV2,
        data: expect.objectContaining({
          id: user.id,
          isAdmin: true,
        }),
      },
      completeMarker(),
    ]);
  });

  it('omits other database users from the authenticated user stream', async () => {
    const { syncCtx, user, streamAuthUser } = await createIsolatedAuthUserHarness();

    await syncCtx.newUser();

    const events = await streamAuthUser();
    expect(events).toEqual([
      {
        ack: expect.any(String),
        type: SyncEntityType.AuthUserV2,
        data: expect.objectContaining({
          id: user.id,
          isAdmin: false,
        }),
      },
      completeMarker(),
    ]);
  });
});
