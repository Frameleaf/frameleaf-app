import { Kysely } from 'kysely';
import { SyncRequestType } from 'src/enum.js';
import { DB } from 'src/schema/index.js';
import { SyncTestContext } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

let sharedDb: Kysely<DB>;

const createPartnerExifHarness = async (database: Kysely<DB> = sharedDb) => {
  const sync = new SyncTestContext(database);
  const recipient = await sync.newSyncAuthUser();
  return { ...recipient, sync };
};

beforeAll(async () => {
  sharedDb = await getKyselyDB();
});

// FL-326: partner copies sync through the recipient's own asset streams; the legacy partner EXIF stream stays empty.
describe('PartnerAssetExifsV1 sync stream', () => {
  it('completes without emitting EXIF records from a partner library', async () => {
    const { auth, user, sync } = await createPartnerExifHarness();
    const { user: sharer } = await sync.newUser();
    await sync.newPartner({ sharedById: sharer.id, sharedWithId: user.id });
    const { asset } = await sync.newAsset({ ownerId: sharer.id });
    await sync.newExif({ assetId: asset.id, make: 'Canon' });

    await sync.assertSyncIsComplete(auth, [SyncRequestType.PartnerAssetExifsV1]);
  });
});
