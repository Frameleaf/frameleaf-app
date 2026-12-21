import { Kysely } from 'kysely';
import { SyncRequestType } from 'src/enum.js';
import { DB } from 'src/schema/index.js';
import { SyncTestContext } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

let sharedDb: Kysely<DB>;

const createPartnerStackHarness = async (database: Kysely<DB> = sharedDb) => {
  const sync = new SyncTestContext(database);
  const recipient = await sync.newSyncAuthUser();
  return { ...recipient, sync };
};

beforeAll(async () => {
  sharedDb = await getKyselyDB();
});

// FL-326: partner copies sync through the recipient's own asset streams; the legacy partner stack stream stays empty.
describe('PartnerStacksV1 sync stream', () => {
  it('completes without emitting stacks from a partner library', async () => {
    const { auth, user, sync } = await createPartnerStackHarness();
    const { user: sharer } = await sync.newUser();
    await sync.newPartner({ sharedById: sharer.id, sharedWithId: user.id });
    const { asset } = await sync.newAsset({ ownerId: sharer.id });
    await sync.newExif({ assetId: asset.id, make: 'Canon' });
    await sync.newStack({ ownerId: sharer.id }, [asset.id]);

    await sync.assertSyncIsComplete(auth, [SyncRequestType.PartnerStacksV1]);
  });
});
