import { SyncEntityType, SyncRequestType } from 'src/enum.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { SyncTestContext } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

const REQUEST_TYPES = [SyncRequestType.UsersV1];
const completeEvent = () => expect.objectContaining({ type: SyncEntityType.SyncCompleteV1 });

// Each case uses an isolated database because UsersV1 enumerates all accounts present in the schema.
const createIsolatedHarness = async () => {
  const database = await getKyselyDB();
  const context = new SyncTestContext(database);
  const { auth, user, session } = await context.newSyncAuthUser();
  const users = context.get(UserRepository);

  return { context, auth, user, session, users };
};

describe('user directory synchronization (UserV1)', () => {
  it('delivers all public profile fields for the initial user and completes on ack', async () => {
    const { context, auth, users } = await createIsolatedHarness();
    const record = await users.get(auth.user.id, { withDeleted: false });
    if (!record) {
      expect.fail('Expected authenticated user record to exist');
    }

    const events = await context.syncStream(auth, REQUEST_TYPES);
    expect(events).toEqual([
      {
        ack: expect.any(String),
        type: SyncEntityType.UserV1,
        data: {
          deletedAt: record.deletedAt,
          email: record.email,
          hasProfileImage: record.profileImagePath !== '',
          id: record.id,
          name: record.name,
          avatarColor: record.avatarColor,
          profileChangedAt: record.profileChangedAt.toISOString(),
        },
      },
      completeEvent(),
    ]);

    await context.syncAckAll(auth, events);
    await context.assertSyncIsComplete(auth, REQUEST_TYPES);
  });

  it('includes soft-deleted accounts alongside active accounts in the stream', async () => {
    const { context, auth } = await createIsolatedHarness();
    const { user: softDeleted } = await context.newUser({ deletedAt: new Date().toISOString() });

    const events = await context.syncStream(auth, REQUEST_TYPES);
    expect(events).toEqual(
      expect.arrayContaining([
        {
          ack: expect.any(String),
          type: SyncEntityType.UserV1,
          data: expect.objectContaining({ id: auth.user.id }),
        },
        {
          ack: expect.any(String),
          type: SyncEntityType.UserV1,
          data: expect.objectContaining({ id: softDeleted.id }),
        },
        completeEvent(),
      ]),
    );

    await context.syncAckAll(auth, events);
    await context.assertSyncIsComplete(auth, REQUEST_TYPES);
  });

  it('emits a user delete event for a permanently removed account', async () => {
    const { context, auth, user: activeUser, users } = await createIsolatedHarness();
    const { user: removedUser } = await context.newUser();
    await users.delete({ id: removedUser.id }, true);

    const events = await context.syncStream(auth, REQUEST_TYPES);
    expect(events).toEqual([
      {
        ack: expect.any(String),
        type: SyncEntityType.UserDeleteV1,
        data: {
          userId: removedUser.id,
        },
      },
      {
        ack: expect.any(String),
        type: SyncEntityType.UserV1,
        data: expect.objectContaining({ id: activeUser.id }),
      },
      completeEvent(),
    ]);

    await context.syncAckAll(auth, events);
    await context.assertSyncIsComplete(auth, REQUEST_TYPES);
  });

  it('re-emits a user record after its display name is updated', async () => {
    const { context, auth, user, users } = await createIsolatedHarness();

    const initialEvents = await context.syncStream(auth, REQUEST_TYPES);
    expect(initialEvents).toEqual([
      {
        ack: expect.any(String),
        type: SyncEntityType.UserV1,
        data: expect.objectContaining({ id: user.id }),
      },
      completeEvent(),
    ]);
    await context.syncAckAll(auth, initialEvents);

    const renamed = await users.update(auth.user.id, { name: 'new name' });

    const updatedEvents = await context.syncStream(auth, REQUEST_TYPES);
    expect(updatedEvents).toEqual([
      {
        ack: expect.any(String),
        type: SyncEntityType.UserV1,
        data: expect.objectContaining({ id: user.id, name: renamed.name }),
      },
      completeEvent(),
    ]);
  });
});
