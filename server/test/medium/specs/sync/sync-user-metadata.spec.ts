import { Kysely } from 'kysely';
import { SyncEntityType, SyncRequestType, UserMetadataKey } from 'src/enum.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { DB } from 'src/schema/index.js';
import { SyncTestContext } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

const REQUEST_TYPES = [SyncRequestType.UserMetadataV1];
const SAMPLE_PERSON_ID = 'c5f9f5a1-3b8d-4f6e-9a2b-0d1e2f3a4b5c';
const completeEvent = () => expect.objectContaining({ type: SyncEntityType.SyncCompleteV1 });

const metadataEvent = (userId: string, key: UserMetadataKey, value: Record<string, unknown>) => ({
  ack: expect.any(String),
  type: SyncEntityType.UserMetadataV1,
  data: {
    key,
    userId,
    value,
  },
});

let sharedDb: Kysely<DB>;

beforeAll(async () => {
  sharedDb = await getKyselyDB();
});

const createHarness = async (database: Kysely<DB> = sharedDb) => {
  const context = new SyncTestContext(database);
  const { auth, user, session } = await context.newSyncAuthUser();
  const users = context.get(UserRepository);

  return { context, auth, user, session, users };
};

describe('user metadata upsert synchronization (UserMetadataV1)', () => {
  it('streams newly written user metadata and clears after acknowledgement', async () => {
    const { context, auth, user, users } = await createHarness();
    await users.upsertMetadata(user.id, { key: UserMetadataKey.Onboarding, value: { isOnboarded: true } });

    const events = await context.syncStream(auth, REQUEST_TYPES);
    expect(events).toEqual([
      metadataEvent(user.id, UserMetadataKey.Onboarding, { isOnboarded: true }),
      completeEvent(),
    ]);

    await context.syncAckAll(auth, events);
    await context.assertSyncIsComplete(auth, REQUEST_TYPES);
  });

  it('re-emits metadata when its stored value changes after acknowledgement', async () => {
    const { context, auth, user, users } = await createHarness();
    await users.upsertMetadata(user.id, { key: UserMetadataKey.Onboarding, value: { isOnboarded: true } });

    const initialEvents = await context.syncStream(auth, REQUEST_TYPES);
    expect(initialEvents).toEqual([
      metadataEvent(user.id, UserMetadataKey.Onboarding, { isOnboarded: true }),
      completeEvent(),
    ]);
    await context.syncAckAll(auth, initialEvents);

    await users.upsertMetadata(user.id, { key: UserMetadataKey.Onboarding, value: { isOnboarded: false } });

    const updatedEvents = await context.syncStream(auth, REQUEST_TYPES);
    expect(updatedEvents).toEqual([
      metadataEvent(user.id, UserMetadataKey.Onboarding, { isOnboarded: false }),
      completeEvent(),
    ]);

    await context.syncAckAll(auth, updatedEvents);
    await context.assertSyncIsComplete(auth, REQUEST_TYPES);
  });

  it('strips suppressed person identifiers from preferences for non-elevated sessions (FL-67)', async () => {
    const { context, auth, user, users } = await createHarness();
    await users.upsertMetadata(user.id, {
      key: UserMetadataKey.Preferences,
      value: {
        tags: { enabled: true },
        privacy: { suppression: { personIds: [SAMPLE_PERSON_ID], scope: 'visible' } },
      },
    });

    const events = await context.syncStream(auth, REQUEST_TYPES);
    expect(events).toEqual([
      metadataEvent(user.id, UserMetadataKey.Preferences, {
        tags: { enabled: true },
        privacy: { suppression: { scope: 'visible' } },
      }),
      completeEvent(),
    ]);
    expect(JSON.stringify(events)).not.toContain(SAMPLE_PERSON_ID);
  });

  it('preserves suppressed person identifiers in preferences for elevated sessions (FL-67)', async () => {
    const { context, auth, user, users } = await createHarness();
    const elevatedAuth = {
      ...auth,
      session: { ...auth.session!, hasElevatedPermission: true },
    };

    await users.upsertMetadata(user.id, {
      key: UserMetadataKey.Preferences,
      value: { privacy: { suppression: { personIds: [SAMPLE_PERSON_ID] } } },
    });

    const events = await context.syncStream(elevatedAuth, REQUEST_TYPES);
    expect(events).toEqual([
      metadataEvent(user.id, UserMetadataKey.Preferences, {
        privacy: { suppression: { personIds: [SAMPLE_PERSON_ID] } },
      }),
      completeEvent(),
    ]);
  });
});

describe('user metadata removal synchronization (UserMetadataDeleteV1)', () => {
  it('emits a delete event after previously acknowledged user metadata is removed', async () => {
    const { context, auth, user, users } = await createHarness();
    await users.upsertMetadata(user.id, { key: UserMetadataKey.Onboarding, value: { isOnboarded: true } });

    const initialEvents = await context.syncStream(auth, REQUEST_TYPES);
    expect(initialEvents).toEqual([
      metadataEvent(user.id, UserMetadataKey.Onboarding, { isOnboarded: true }),
      completeEvent(),
    ]);
    await context.syncAckAll(auth, initialEvents);

    await users.deleteMetadata(auth.user.id, UserMetadataKey.Onboarding);

    await expect(context.syncStream(auth, REQUEST_TYPES)).resolves.toEqual([
      {
        ack: expect.any(String),
        type: SyncEntityType.UserMetadataDeleteV1,
        data: {
          userId: user.id,
          key: UserMetadataKey.Onboarding,
        },
      },
      completeEvent(),
    ]);
  });
});
