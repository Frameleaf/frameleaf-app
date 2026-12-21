import { Kysely } from 'kysely';
import { SyncEntityType, SyncRequestType } from 'src/enum.js';
import { PersonRepository } from 'src/repositories/person.repository.js';
import { DB } from 'src/schema/index.js';
import { SyncTestContext } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

const REQUEST_TYPES = [SyncRequestType.PeopleV1];
const completeEvent = () => expect.objectContaining({ type: SyncEntityType.SyncCompleteV1 });

let sharedDb: Kysely<DB>;

beforeAll(async () => {
  sharedDb = await getKyselyDB();
});

const createHarness = async (database: Kysely<DB> = sharedDb) => {
  const context = new SyncTestContext(database);
  const { auth, user, session } = await context.newSyncAuthUser();
  const people = context.get(PersonRepository);

  return { context, auth, user, session, people };
};

describe('person entity synchronization (PersonV1)', () => {
  it('delivers the full person payload on first sync and settles after ack', async () => {
    const { context, auth } = await createHarness();
    const { person } = await context.newPerson({ ownerId: auth.user.id });

    const events = await context.syncStream(auth, REQUEST_TYPES);
    expect(events).toEqual([
      {
        ack: expect.any(String),
        type: SyncEntityType.PersonV1,
        data: expect.objectContaining({
          id: person.personGroupId,
          name: person.name,
          isHidden: person.isHidden,
          birthDate: person.birthDate,
          faceAssetId: person.faceAssetId,
          isFavorite: person.isFavorite,
          ownerId: auth.user.id,
          color: person.color,
        }),
      },
      completeEvent(),
    ]);

    await context.syncAckAll(auth, events);
    await context.assertSyncIsComplete(auth, REQUEST_TYPES);
  });

  it('emits a delete event when a person group is deleted', async () => {
    const { context, auth, people } = await createHarness();
    const { person } = await context.newPerson({ ownerId: auth.user.id });

    await people.delete([person.personGroupId], person.ownerId);

    const events = await context.syncStream(auth, REQUEST_TYPES);
    expect(events).toEqual([
      {
        ack: expect.any(String),
        type: SyncEntityType.PersonDeleteV1,
        data: {
          personId: person.personGroupId,
        },
      },
      completeEvent(),
    ]);

    await context.syncAckAll(auth, events);
    await context.assertSyncIsComplete(auth, REQUEST_TYPES);
  });

  it('withholds person creations and deletions belonging to other accounts', async () => {
    const { context, auth: observerAuth, people } = await createHarness();
    const { user: otherUser } = await context.newUser();
    const { session: otherSession } = await context.newSession({ userId: otherUser.id });
    const { person } = await context.newPerson({ ownerId: otherUser.id });
    const otherAuth = factory.auth({ session: otherSession, user: otherUser });

    expect(await context.syncStream(otherAuth, REQUEST_TYPES)).toEqual([
      expect.objectContaining({ type: SyncEntityType.PersonV1 }),
      completeEvent(),
    ]);
    await context.assertSyncIsComplete(observerAuth, REQUEST_TYPES);

    await people.delete([person.personGroupId], person.ownerId);

    expect(await context.syncStream(otherAuth, REQUEST_TYPES)).toEqual([
      expect.objectContaining({ type: SyncEntityType.PersonDeleteV1 }),
      completeEvent(),
    ]);
    await context.assertSyncIsComplete(observerAuth, REQUEST_TYPES);
  });
});
