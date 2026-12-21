import { Kysely } from 'kysely';
import { SyncEntityType, SyncRequestType } from 'src/enum.js';
import { DB } from 'src/schema/index.js';
import { SyncTestContext } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

const EXIF_REQUEST = [SyncRequestType.AssetExifsV1];

let sharedDb: Kysely<DB>;

const syncCompleteMatcher = () => expect.objectContaining({ type: SyncEntityType.SyncCompleteV1 });

const defaultExifRecord = (assetId: string, overrides: Record<string, unknown> = {}) => ({
  assetId,
  city: null,
  country: null,
  dateTimeOriginal: null,
  description: '',
  exifImageHeight: null,
  exifImageWidth: null,
  exposureTime: null,
  fNumber: null,
  fileSizeInByte: null,
  focalLength: null,
  fps: null,
  imageEncoding: null,
  iso: null,
  latitude: null,
  lensModel: null,
  longitude: null,
  make: null,
  model: null,
  modifyDate: null,
  orientation: null,
  profileDescription: null,
  projectionType: null,
  rating: null,
  state: null,
  timeZone: null,
  ...overrides,
});

const createExifSyncHarness = async (database: Kysely<DB> = sharedDb) => {
  const syncCtx = new SyncTestContext(database);
  const { auth, user, session } = await syncCtx.newSyncAuthUser();

  const pullExifEvents = (viewer = auth) => syncCtx.syncStream(viewer, EXIF_REQUEST);

  const acknowledgeAndVerifyEmpty = async (events: Array<{ type: string; ack: string }>, viewer = auth) => {
    await syncCtx.syncAckAll(viewer, events);
    await syncCtx.assertSyncIsComplete(viewer, EXIF_REQUEST);
  };

  return { syncCtx, auth, user, session, pullExifEvents, acknowledgeAndVerifyEmpty };
};

beforeAll(async () => {
  sharedDb = await getKyselyDB();
});

describe('Asset EXIF sync stream (AssetExifsV1)', () => {
  it('streams the full EXIF payload for a newly added asset and completes after ack', async () => {
    const { syncCtx, auth, pullExifEvents, acknowledgeAndVerifyEmpty } = await createExifSyncHarness();
    const { asset } = await syncCtx.newAsset({ ownerId: auth.user.id });
    await syncCtx.newExif({ assetId: asset.id, make: 'Canon' });

    const events = await pullExifEvents();
    expect(events).toEqual([
      {
        ack: expect.any(String),
        type: SyncEntityType.AssetExifV1,
        data: defaultExifRecord(asset.id, { make: 'Canon' }),
      },
      syncCompleteMatcher(),
    ]);

    await acknowledgeAndVerifyEmpty(events);
  });

  it('delivers EXIF events only to the owning user even when partner sharing is active', async () => {
    const { syncCtx, auth, pullExifEvents } = await createExifSyncHarness();
    const { user: partnerUser } = await syncCtx.newUser();
    await syncCtx.newPartner({ sharedById: partnerUser.id, sharedWithId: auth.user.id });

    const { asset: partnerAsset } = await syncCtx.newAsset({ ownerId: partnerUser.id });
    await syncCtx.newExif({ assetId: partnerAsset.id, make: 'Canon' });

    const { session: partnerSession } = await syncCtx.newSession({ userId: partnerUser.id });
    const partnerAuth = factory.auth({ session: partnerSession, user: partnerUser });

    await expect(pullExifEvents(partnerAuth)).resolves.toEqual([
      expect.objectContaining({ type: SyncEntityType.AssetExifV1 }),
      syncCompleteMatcher(),
    ]);
    await syncCtx.assertSyncIsComplete(auth, EXIF_REQUEST);
  });
});
