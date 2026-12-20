import { Kysely } from 'kysely';
import { SyncEntityType, SyncRequestType } from 'src/enum.js';
import { PartnerRepository } from 'src/repositories/partner.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { DB } from 'src/schema/index.js';
import { SyncTestContext } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

const REQUEST_TYPES = [SyncRequestType.PartnersV1];
const completeEvent = () => expect.objectContaining({ type: SyncEntityType.SyncCompleteV1 });

const partnerPayload = (record: { inTimeline: boolean; sharedById: string; sharedWithId: string }) => ({
  ack: expect.any(String),
  type: SyncEntityType.PartnerV1,
  data: {
    inTimeline: record.inTimeline,
    sharedById: record.sharedById,
    sharedWithId: record.sharedWithId,
  },
});

let sharedDb: Kysely<DB>;

beforeAll(async () => {
  sharedDb = await getKyselyDB();
});

const createHarness = async (database: Kysely<DB> = sharedDb) => {
  const context = new SyncTestContext(database);
  const { auth, user, session } = await context.newSyncAuthUser();
  const partners = context.get(PartnerRepository);
  const users = context.get(UserRepository);

  return { context, auth, user, session, partners, users };
};

describe('partner relationship synchronization (PartnerV1)', () => {
  it('streams an incoming partner relationship and clears after acknowledgement', async () => {
    const { context, auth, user: recipient } = await createHarness();
    const { user: sharer } = await context.newUser();
    const { partner } = await context.newPartner({ sharedById: sharer.id, sharedWithId: recipient.id });

    const events = await context.syncStream(auth, REQUEST_TYPES);
    expect(events).toEqual([partnerPayload(partner), completeEvent()]);

    await context.syncAckAll(auth, events);
    await context.assertSyncIsComplete(auth, REQUEST_TYPES);
  });

  it('streams a partner delete event when the partnership is removed', async () => {
    const { context, auth, user: recipient, partners } = await createHarness();
    const { user: sharer } = await context.newUser();
    const { partner } = await context.newPartner({ sharedById: sharer.id, sharedWithId: recipient.id });
    await partners.remove(partner);

    const events = await context.syncStream(auth, REQUEST_TYPES);
    expect(events).toEqual([
      {
        ack: expect.any(String),
        type: SyncEntityType.PartnerDeleteV1,
        data: {
          sharedById: partner.sharedById,
          sharedWithId: partner.sharedWithId,
        },
      },
      completeEvent(),
    ]);

    await context.syncAckAll(auth, events);
    await context.assertSyncIsComplete(auth, REQUEST_TYPES);
  });

  it('streams bidirectional partner relationships between two accounts', async () => {
    const { context, auth, user: primary } = await createHarness();
    const { user: counterpart } = await context.newUser();
    const { partner: incoming } = await context.newPartner({ sharedById: counterpart.id, sharedWithId: primary.id });
    const { partner: outgoing } = await context.newPartner({ sharedById: primary.id, sharedWithId: counterpart.id });

    const events = await context.syncStream(auth, REQUEST_TYPES);
    expect(events).toHaveLength(3);
    expect(events).toEqual(
      expect.arrayContaining([partnerPayload(incoming), partnerPayload(outgoing), completeEvent()]),
    );

    await context.syncAckAll(auth, events);
    await context.assertSyncIsComplete(auth, REQUEST_TYPES);
  });

  it('streams a subsequent update when a partnership row changes in place', async () => {
    const { context, auth, user: recipient } = await createHarness();
    const { user: sharer } = await context.newUser();
    const { partner } = await context.newPartner({ sharedById: sharer.id, sharedWithId: recipient.id });

    const initialEvents = await context.syncStream(auth, REQUEST_TYPES);
    expect(initialEvents).toEqual([partnerPayload(partner), completeEvent()]);
    await context.syncAckAll(auth, initialEvents);

    // Direct row update verifies sync propagation even without a public mutation endpoint (FL-326)
    const modified = await context.database
      .updateTable('partner')
      .set({ inTimeline: true })
      .where('sharedById', '=', partner.sharedById)
      .where('sharedWithId', '=', partner.sharedWithId)
      .returningAll()
      .executeTakeFirstOrThrow();

    const followUpEvents = await context.syncStream(auth, REQUEST_TYPES);
    expect(followUpEvents).toEqual([partnerPayload(modified), completeEvent()]);

    await context.syncAckAll(auth, followUpEvents);
    await context.assertSyncIsComplete(auth, REQUEST_TYPES);
  });

  it('ignores partner creations and removals between unrelated accounts', async () => {
    const { context, auth, partners } = await createHarness();
    const { user: accountA } = await context.newUser();
    const { user: accountB } = await context.newUser();
    const { partner } = await context.newPartner({ sharedById: accountA.id, sharedWithId: accountB.id });

    await context.assertSyncIsComplete(auth, REQUEST_TYPES);
    await partners.remove(partner);
    await context.assertSyncIsComplete(auth, REQUEST_TYPES);
  });

  it('does not emit a partner delete event after the sharing user is hard-deleted', async () => {
    const { context, auth, users } = await createHarness();
    const { user: sharer } = await context.newUser();
    await context.newPartner({ sharedById: sharer.id, sharedWithId: auth.user.id });

    await users.delete({ id: sharer.id }, true);

    await context.assertSyncIsComplete(auth, REQUEST_TYPES);
  });
});
