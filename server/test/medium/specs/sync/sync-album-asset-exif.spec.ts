import { Kysely } from 'kysely';
import { AlbumUserRole, SyncEntityType, SyncRequestType } from 'src/enum.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { DB } from 'src/schema/index.js';
import { updateLockedColumns } from 'src/utils/database.js';
import { SyncTestContext } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getKyselyDB, wait } from 'test/utils.js';

const REQUEST_TYPES = [SyncRequestType.AlbumAssetExifsV1];

let sharedDb: Kysely<DB>;

const createExifHarness = async (database: Kysely<DB> = sharedDb) => {
  const sync = new SyncTestContext(database);
  const account = await sync.newSyncAuthUser();
  return { ...account, sync };
};

const ackFrameFor = (entityType: SyncEntityType) => ({
  ack: expect.stringContaining(entityType),
  data: {},
  type: SyncEntityType.SyncAckV1,
});

const completeFrame = () => expect.objectContaining({ type: SyncEntityType.SyncCompleteV1 });

const exifEventFrame = (type: SyncEntityType, partialData: Record<string, unknown>) => ({
  ack: expect.any(String),
  data: expect.objectContaining(partialData),
  type,
});

beforeAll(async () => {
  sharedDb = await getKyselyDB();
});

describe('AlbumAssetExifsV1 sync stream', () => {
  it('emits full EXIF payload on initial shared album asset sync', async () => {
    const { auth, sync } = await createExifHarness();
    const { user: owner } = await sync.newUser();
    const { asset } = await sync.newAsset({ ownerId: owner.id });
    await sync.newExif({ assetId: asset.id, make: 'Canon' });
    const { album } = await sync.newAlbum({ ownerId: owner.id });
    await sync.newAlbumAsset({ albumId: album.id, assetId: asset.id });
    await sync.newAlbumUser({ albumId: album.id, userId: auth.user.id, role: AlbumUserRole.Editor });

    const frames = await sync.syncStream(auth, REQUEST_TYPES);
    expect(frames).toEqual([
      ackFrameFor(SyncEntityType.AlbumAssetExifUpdateV1),
      {
        ack: expect.any(String),
        data: {
          assetId: asset.id,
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
          make: 'Canon',
          model: null,
          modifyDate: null,
          orientation: null,
          profileDescription: null,
          projectionType: null,
          rating: null,
          state: null,
          timeZone: null,
        },
        type: SyncEntityType.AlbumAssetExifCreateV1,
      },
      completeFrame(),
    ]);

    await sync.syncAckAll(auth, frames);
    await sync.assertSyncIsComplete(auth, REQUEST_TYPES);
  });

  it('delivers album asset EXIF records for albums owned by the requesting user', async () => {
    const { auth, sync } = await createExifHarness();
    const { asset } = await sync.newAsset({ ownerId: auth.user.id });
    await sync.newExif({ assetId: asset.id, make: 'Canon' });
    const { album } = await sync.newAlbum({ ownerId: auth.user.id });
    await sync.newAlbumAsset({ albumId: album.id, assetId: asset.id });

    await expect(sync.syncStream(auth, [SyncRequestType.AssetExifsV1])).resolves.toEqual([
      expect.objectContaining({ type: SyncEntityType.AssetExifV1 }),
      completeFrame(),
    ]);
    await expect(sync.syncStream(auth, REQUEST_TYPES)).resolves.toEqual([
      expect.objectContaining({ type: SyncEntityType.SyncAckV1 }),
      expect.objectContaining({ type: SyncEntityType.AlbumAssetExifCreateV1 }),
      completeFrame(),
    ]);
  });

  it('omits album asset EXIF records when the requesting user has no album membership', async () => {
    const { auth, sync } = await createExifHarness();
    const { user: albumOwner } = await sync.newUser();
    const { user: contributor } = await sync.newUser();
    const { asset } = await sync.newAsset({ ownerId: contributor.id });
    await sync.newExif({ assetId: asset.id, make: 'Canon' });
    const { album } = await sync.newAlbum({ ownerId: albumOwner.id });
    await sync.newAlbumAsset({ albumId: album.id, assetId: asset.id });
    await sync.newAlbumUser({ albumId: album.id, userId: contributor.id, role: AlbumUserRole.Editor });
    const { session: contributorSession } = await sync.newSession({ userId: contributor.id });
    const contributorAuth = factory.auth({ session: contributorSession, user: contributor });

    await expect(sync.syncStream(contributorAuth, [SyncRequestType.AssetExifsV1])).resolves.toEqual([
      expect.objectContaining({ type: SyncEntityType.AssetExifV1 }),
      completeFrame(),
    ]);
    await sync.assertSyncIsComplete(auth, REQUEST_TYPES);
  });

  it('backfills pre-checkpoint EXIF entries and streams post-checkpoint entries after sharing another album', async () => {
    const { auth, sync } = await createExifHarness();
    const { user: peer } = await sync.newUser();
    const { album: initialAlbum } = await sync.newAlbum({ ownerId: peer.id });
    const { album: laterSharedAlbum } = await sync.newAlbum({ ownerId: peer.id });

    const { asset: earliestAsset } = await sync.newAsset({ ownerId: peer.id });
    await sync.newExif({ assetId: earliestAsset.id, make: 'asset1User2' });
    await sync.newAlbumAsset({ albumId: laterSharedAlbum.id, assetId: earliestAsset.id });
    await wait(2);

    const { asset: overlappingAsset } = await sync.newAsset({ ownerId: peer.id });
    await sync.newExif({ assetId: overlappingAsset.id, make: 'asset2User2' });
    await sync.newAlbumAsset({ albumId: laterSharedAlbum.id, assetId: overlappingAsset.id });
    await wait(2);
    await sync.newAlbumAsset({ albumId: initialAlbum.id, assetId: overlappingAsset.id });
    await wait(2);

    const { asset: newestAsset } = await sync.newAsset({ ownerId: peer.id });
    await sync.newAlbumAsset({ albumId: laterSharedAlbum.id, assetId: newestAsset.id });
    await sync.newExif({ assetId: newestAsset.id, make: 'asset3User2' });
    await wait(2);

    await sync.newAlbumUser({ albumId: initialAlbum.id, userId: auth.user.id, role: AlbumUserRole.Editor });

    const initialFrames = await sync.syncStream(auth, REQUEST_TYPES);
    expect(initialFrames).toEqual([
      ackFrameFor(SyncEntityType.AlbumAssetExifUpdateV1),
      exifEventFrame(SyncEntityType.AlbumAssetExifCreateV1, { assetId: overlappingAsset.id }),
      completeFrame(),
    ]);
    await sync.syncAckAll(auth, initialFrames);

    await sync.newAlbumUser({ albumId: laterSharedAlbum.id, userId: auth.user.id, role: AlbumUserRole.Editor });

    const backfillFrames = await sync.syncStream(auth, REQUEST_TYPES);
    expect(backfillFrames).toEqual([
      exifEventFrame(SyncEntityType.AlbumAssetExifBackfillV1, { assetId: earliestAsset.id }),
      exifEventFrame(SyncEntityType.AlbumAssetExifBackfillV1, { assetId: overlappingAsset.id }),
      ackFrameFor(SyncEntityType.AlbumAssetExifBackfillV1),
      ackFrameFor(SyncEntityType.AlbumAssetExifUpdateV1),
      exifEventFrame(SyncEntityType.AlbumAssetExifCreateV1, { assetId: newestAsset.id }),
      completeFrame(),
    ]);

    await sync.syncAckAll(auth, backfillFrames);
    await sync.assertSyncIsComplete(auth, REQUEST_TYPES);
  });

  it('streams EXIF for a pre-existing asset added later to an already-shared album', async () => {
    const { auth, sync } = await createExifHarness();
    const { user: peer } = await sync.newUser();

    const { asset: existingInSecond } = await sync.newAsset({ ownerId: peer.id, originalFileName: 'firstAsset' });
    await sync.newExif({ assetId: existingInSecond.id, make: 'firstAsset' });

    const { asset: addedLater } = await sync.newAsset({ ownerId: peer.id, originalFileName: 'secondAsset' });
    await sync.newExif({ assetId: addedLater.id, make: 'secondAsset' });

    const { asset: existingInFirst } = await sync.newAsset({ ownerId: peer.id, originalFileName: 'album1Asset' });
    await sync.newExif({ assetId: existingInFirst.id, make: 'album1Asset' });

    const { album: firstAlbum } = await sync.newAlbum({ ownerId: peer.id });
    const { album: secondAlbum } = await sync.newAlbum({ ownerId: peer.id });

    await sync.newAlbumAsset({ albumId: secondAlbum.id, assetId: existingInSecond.id });
    await wait(2);
    await sync.newAlbumAsset({ albumId: firstAlbum.id, assetId: existingInFirst.id });
    await sync.newAlbumUser({ albumId: firstAlbum.id, userId: auth.user.id, role: AlbumUserRole.Editor });

    const firstPass = await sync.syncStream(auth, REQUEST_TYPES);
    expect(firstPass).toEqual([
      ackFrameFor(SyncEntityType.AlbumAssetExifUpdateV1),
      exifEventFrame(SyncEntityType.AlbumAssetExifCreateV1, { assetId: existingInFirst.id }),
      completeFrame(),
    ]);
    await sync.syncAckAll(auth, firstPass);

    await sync.newAlbumUser({ albumId: secondAlbum.id, userId: auth.user.id, role: AlbumUserRole.Editor });

    const secondPass = await sync.syncStream(auth, REQUEST_TYPES);
    expect(secondPass).toEqual([
      exifEventFrame(SyncEntityType.AlbumAssetExifBackfillV1, { assetId: existingInSecond.id }),
      ackFrameFor(SyncEntityType.AlbumAssetExifBackfillV1),
      completeFrame(),
    ]);
    await sync.syncAckAll(auth, secondPass);

    await sync.newAlbumAsset({ albumId: secondAlbum.id, assetId: addedLater.id });
    await wait(2);

    const thirdPass = await sync.syncStream(auth, REQUEST_TYPES);
    expect(thirdPass).toEqual([
      ackFrameFor(SyncEntityType.AlbumAssetExifUpdateV1),
      exifEventFrame(SyncEntityType.AlbumAssetExifCreateV1, { assetId: addedLater.id }),
      completeFrame(),
    ]);

    await sync.syncAckAll(auth, thirdPass);
    await sync.assertSyncIsComplete(auth, REQUEST_TYPES);
  });

  it('emits an EXIF update event when shared album asset metadata changes', async () => {
    const { auth, sync } = await createExifHarness();
    const { user: peer } = await sync.newUser();
    const { asset } = await sync.newAsset({ ownerId: peer.id });
    await sync.newExif({ assetId: asset.id, make: 'asset' });
    const { album } = await sync.newAlbum({ ownerId: peer.id });
    await wait(2);
    await sync.newAlbumAsset({ albumId: album.id, assetId: asset.id });
    await sync.newAlbumUser({ albumId: album.id, userId: auth.user.id, role: AlbumUserRole.Editor });

    const initialFrames = await sync.syncStream(auth, REQUEST_TYPES);
    expect(initialFrames).toEqual([
      ackFrameFor(SyncEntityType.AlbumAssetExifUpdateV1),
      exifEventFrame(SyncEntityType.AlbumAssetExifCreateV1, { assetId: asset.id }),
      completeFrame(),
    ]);
    await sync.syncAckAll(auth, initialFrames);

    await sync.get(AssetRepository).upsertExif({
      exif: updateLockedColumns({ assetId: asset.id, city: 'New City' }),
      lockedPropertiesBehavior: 'append',
    });

    await expect(sync.syncStream(auth, REQUEST_TYPES)).resolves.toEqual([
      exifEventFrame(SyncEntityType.AlbumAssetExifUpdateV1, { assetId: asset.id, city: 'New City' }),
      completeFrame(),
    ]);
  });

  it('emits an EXIF update event when EXIF arrives after initial album asset sync', async () => {
    const { auth, sync } = await createExifHarness();
    const { user: peer } = await sync.newUser();

    const { asset: earlyAsset } = await sync.newAsset({ ownerId: peer.id });
    await sync.newExif({ assetId: earlyAsset.id, make: 'assetWithExif' });
    const { asset: delayedExifAsset } = await sync.newAsset({ ownerId: peer.id });
    const { album } = await sync.newAlbum({ ownerId: peer.id });
    const { asset: latestAsset } = await sync.newAsset({ ownerId: peer.id });
    await sync.newExif({ assetId: latestAsset.id, make: 'newerAsset' });

    await sync.newAlbumAsset({ albumId: album.id, assetId: earlyAsset.id });
    await wait(2);
    await sync.newAlbumAsset({ albumId: album.id, assetId: delayedExifAsset.id });
    await wait(2);
    await sync.newAlbumAsset({ albumId: album.id, assetId: latestAsset.id });
    await sync.newAlbumUser({ albumId: album.id, userId: auth.user.id, role: AlbumUserRole.Editor });

    const initialFrames = await sync.syncStream(auth, REQUEST_TYPES);
    expect(initialFrames).toEqual([
      ackFrameFor(SyncEntityType.AlbumAssetExifUpdateV1),
      exifEventFrame(SyncEntityType.AlbumAssetExifCreateV1, { assetId: earlyAsset.id }),
      exifEventFrame(SyncEntityType.AlbumAssetExifCreateV1, { assetId: latestAsset.id }),
      completeFrame(),
    ]);
    await sync.syncAckAll(auth, initialFrames);

    await sync.get(AssetRepository).upsertExif({
      exif: updateLockedColumns({ assetId: delayedExifAsset.id, city: 'Delayed Exif' }),
      lockedPropertiesBehavior: 'append',
    });

    await expect(sync.syncStream(auth, REQUEST_TYPES)).resolves.toEqual([
      exifEventFrame(SyncEntityType.AlbumAssetExifUpdateV1, { assetId: delayedExifAsset.id, city: 'Delayed Exif' }),
      completeFrame(),
    ]);
  });
});
