import { Kysely } from 'kysely';
import { SyncRequestType } from 'src/enum.js';
import { DB } from 'src/schema/index.js';
import { SyncTestContext } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

let sharedDb: Kysely<DB>;

const createPartnerAssetHarness = async (database: Kysely<DB> = sharedDb) => {
  const sync = new SyncTestContext(database);
  const recipient = await sync.newSyncAuthUser();
  return { ...recipient, sync };
};

beforeAll(async () => {
  sharedDb = await getKyselyDB();
});

// FL-326: partner copies sync through the recipient's own asset streams; the legacy partner asset stream stays empty.
describe('PartnerAssetsV2 sync stream', () => {
  it('completes without emitting assets from a partner library', async () => {
    const { auth, user, sync } = await createPartnerAssetHarness();
    const { user: sharer } = await sync.newUser();
    await sync.newPartner({ sharedById: sharer.id, sharedWithId: user.id });
    const { asset } = await sync.newAsset({ ownerId: sharer.id });
    await sync.newExif({ assetId: asset.id, make: 'Canon' });

    await sync.assertSyncIsComplete(auth, [SyncRequestType.PartnerAssetsV2]);
  });
});
