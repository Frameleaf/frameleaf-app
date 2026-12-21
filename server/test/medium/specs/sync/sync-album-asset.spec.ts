import { Kysely } from 'kysely';
import { AlbumUserRole, AssetVisibility, SyncEntityType, SyncRequestType } from 'src/enum.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { DB } from 'src/schema/index.js';
import { SyncTestContext } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getKyselyDB, wait } from 'test/utils.js';

const REQUEST_TYPES = [SyncRequestType.AlbumAssetsV2];

let sharedDb: Kysely<DB>;

const createAlbumAssetHarness = async (database: Kysely<DB> = sharedDb) => {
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

const assetEventFrame = (type: SyncEntityType, partialData: Record<string, unknown>) => ({
  ack: expect.any(String),
  data: expect.objectContaining(partialData),
  type,
});

beforeAll(async () => {
  sharedDb = await getKyselyDB();
});

describe('AlbumAssetsV2 sync stream', () => {
  it('emits full V2 payload on initial shared album asset sync', async () => {
    const fileName = 'firstAsset';
    const checksumBase64 = '1115vHcVkZzNp3Q9G+FEA0nu6zUbGb4Tj4UOXkN0wRA=';
    const thumbhashBase64 = '2225vHcVkZzNp3Q9G+FEA0nu6zUbGb4Tj4UOXkN0wRA=';
    const timestamp = new Date().toISOString();

    const { auth, sync } = await createAlbumAssetHarness();
    const { user: owner } = await sync.newUser();
    const { asset } = await sync.newAsset({
      originalFileName: fileName,
      ownerId: owner.id,
      checksum: Buffer.from(checksumBase64, 'base64'),
      thumbhash: Buffer.from(thumbhashBase64, 'base64'),
      fileCreatedAt: timestamp,
      fileModifiedAt: timestamp,
      localDateTime: timestamp,
      createdAt: timestamp,
      deletedAt: null,
      duration: 600_000,
      livePhotoVideoId: null,
      stackId: null,
      libraryId: null,
      width: 1920,
      height: 1080,
    });
    const { album } = await sync.newAlbum({ ownerId: owner.id });
    await sync.newAlbumAsset({ albumId: album.id, assetId: asset.id });
    await sync.newAlbumUser({ albumId: album.id, userId: auth.user.id, role: AlbumUserRole.Editor });

    const frames = await sync.syncStream(auth, REQUEST_TYPES);
    expect(frames).toEqual([
      ackFrameFor(SyncEntityType.AlbumAssetUpdateV2),
      {
        ack: expect.any(String),
        data: {
          id: asset.id,
          originalFileName: fileName,
          ownerId: asset.ownerId,
          thumbhash: thumbhashBase64,
          checksum: checksumBase64,
          deletedAt: asset.deletedAt,
          fileCreatedAt: asset.fileCreatedAt,
          fileModifiedAt: asset.fileModifiedAt,
          createdAt: asset.createdAt,
          isFavorite: asset.isFavorite,
          localDateTime: asset.localDateTime,
          type: asset.type,
          visibility: asset.visibility,
          duration: asset.duration,
          livePhotoVideoId: asset.livePhotoVideoId,
          stackId: asset.stackId,
          libraryId: asset.libraryId,
          width: asset.width,
          height: asset.height,
          isEdited: asset.isEdited,
        },
        type: SyncEntityType.AlbumAssetCreateV2,
      },
      completeFrame(),
    ]);

    await sync.syncAckAll(auth, frames);
    await sync.assertSyncIsComplete(auth, REQUEST_TYPES);
  });

  it('delivers album asset records for albums owned by the requesting user', async () => {
    const { auth, sync } = await createAlbumAssetHarness();
    const { asset } = await sync.newAsset({ ownerId: auth.user.id });
    const { album } = await sync.newAlbum({ ownerId: auth.user.id });
    await sync.newAlbumAsset({ albumId: album.id, assetId: asset.id });

    await expect(sync.syncStream(auth, [SyncRequestType.AssetsV2])).resolves.toEqual([
      expect.objectContaining({ type: SyncEntityType.AssetV2 }),
      completeFrame(),
    ]);
    await expect(sync.syncStream(auth, REQUEST_TYPES)).resolves.toEqual([
      expect.objectContaining({ type: SyncEntityType.SyncAckV1 }),
      expect.objectContaining({ type: SyncEntityType.AlbumAssetCreateV2 }),
      completeFrame(),
    ]);
  });

  it('omits album assets when the requesting user has no access to the album', async () => {
    const { auth, sync } = await createAlbumAssetHarness();
    const { user: albumOwner } = await sync.newUser();
    const { user: contributor } = await sync.newUser();
    const { asset } = await sync.newAsset({ ownerId: contributor.id });
    const { album } = await sync.newAlbum({ ownerId: albumOwner.id });
    await sync.newAlbumAsset({ albumId: album.id, assetId: asset.id });
    await sync.newAlbumUser({ albumId: album.id, userId: contributor.id, role: AlbumUserRole.Editor });
    const { session: contributorSession } = await sync.newSession({ userId: contributor.id });
    const contributorAuth = factory.auth({ session: contributorSession, user: contributor });

    await expect(sync.syncStream(contributorAuth, [SyncRequestType.AssetsV2])).resolves.toEqual([
      expect.objectContaining({ type: SyncEntityType.AssetV2 }),
      completeFrame(),
    ]);
    await sync.assertSyncIsComplete(auth, REQUEST_TYPES);
  });

  it('backfills pre-checkpoint assets and emits post-checkpoint assets when another album is shared', async () => {
    const { auth, sync } = await createAlbumAssetHarness();
    const { user: peer } = await sync.newUser();
    const { album: initialAlbum } = await sync.newAlbum({ ownerId: peer.id });
    const { album: laterSharedAlbum } = await sync.newAlbum({ ownerId: peer.id });

    const { asset: earliestAsset } = await sync.newAsset({ ownerId: peer.id });
    await sync.newAlbumAsset({ albumId: laterSharedAlbum.id, assetId: earliestAsset.id });
    await wait(2);

    const { asset: overlappingAsset } = await sync.newAsset({ ownerId: peer.id });
    await sync.newAlbumAsset({ albumId: laterSharedAlbum.id, assetId: overlappingAsset.id });
    await wait(2);
    await sync.newAlbumAsset({ albumId: initialAlbum.id, assetId: overlappingAsset.id });
    await wait(2);

    const { asset: newestAsset } = await sync.newAsset({ ownerId: peer.id });
    await sync.newAlbumAsset({ albumId: laterSharedAlbum.id, assetId: newestAsset.id });
    await wait(2);

    await sync.newAlbumUser({ albumId: initialAlbum.id, userId: auth.user.id, role: AlbumUserRole.Editor });

    const initialFrames = await sync.syncStream(auth, REQUEST_TYPES);
    expect(initialFrames).toEqual([
      ackFrameFor(SyncEntityType.AlbumAssetUpdateV2),
      assetEventFrame(SyncEntityType.AlbumAssetCreateV2, { id: overlappingAsset.id }),
      completeFrame(),
    ]);
    await sync.syncAckAll(auth, initialFrames);

    await sync.newAlbumUser({ albumId: laterSharedAlbum.id, userId: auth.user.id, role: AlbumUserRole.Editor });

    const backfillFrames = await sync.syncStream(auth, REQUEST_TYPES);
    expect(backfillFrames).toEqual([
      assetEventFrame(SyncEntityType.AlbumAssetBackfillV2, { id: earliestAsset.id }),
      assetEventFrame(SyncEntityType.AlbumAssetBackfillV2, { id: overlappingAsset.id }),
      ackFrameFor(SyncEntityType.AlbumAssetBackfillV2),
      ackFrameFor(SyncEntityType.AlbumAssetUpdateV2),
      assetEventFrame(SyncEntityType.AlbumAssetCreateV2, { id: newestAsset.id }),
      completeFrame(),
    ]);

    await sync.syncAckAll(auth, backfillFrames);
    await sync.assertSyncIsComplete(auth, REQUEST_TYPES);
  });

  it('streams a pre-existing asset added later to an already-shared album', async () => {
    const { auth, sync } = await createAlbumAssetHarness();
    const { user: peer } = await sync.newUser();

    const { asset: existingInSecond } = await sync.newAsset({ ownerId: peer.id, originalFileName: 'firstAsset' });
    const { asset: addedLater } = await sync.newAsset({ ownerId: peer.id, originalFileName: 'secondAsset' });
    const { asset: existingInFirst } = await sync.newAsset({ ownerId: peer.id, originalFileName: 'album1Asset' });
    const { album: firstAlbum } = await sync.newAlbum({ ownerId: peer.id });
    const { album: secondAlbum } = await sync.newAlbum({ ownerId: peer.id });

    await sync.newAlbumAsset({ albumId: secondAlbum.id, assetId: existingInSecond.id });
    await wait(2);
    await sync.newAlbumAsset({ albumId: firstAlbum.id, assetId: existingInFirst.id });
    await sync.newAlbumUser({ albumId: firstAlbum.id, userId: auth.user.id, role: AlbumUserRole.Editor });

    const firstPass = await sync.syncStream(auth, REQUEST_TYPES);
    expect(firstPass).toEqual([
      ackFrameFor(SyncEntityType.AlbumAssetUpdateV2),
      assetEventFrame(SyncEntityType.AlbumAssetCreateV2, { id: existingInFirst.id }),
      completeFrame(),
    ]);
    await sync.syncAckAll(auth, firstPass);

    await sync.newAlbumUser({ albumId: secondAlbum.id, userId: auth.user.id, role: AlbumUserRole.Editor });

    const secondPass = await sync.syncStream(auth, REQUEST_TYPES);
    expect(secondPass).toEqual([
      assetEventFrame(SyncEntityType.AlbumAssetBackfillV2, { id: existingInSecond.id }),
      ackFrameFor(SyncEntityType.AlbumAssetBackfillV2),
      completeFrame(),
    ]);
    await sync.syncAckAll(auth, secondPass);

    await sync.newAlbumAsset({ albumId: secondAlbum.id, assetId: addedLater.id });
    await wait(2);

    const thirdPass = await sync.syncStream(auth, REQUEST_TYPES);
    expect(thirdPass).toEqual([
      ackFrameFor(SyncEntityType.AlbumAssetUpdateV2),
      assetEventFrame(SyncEntityType.AlbumAssetCreateV2, { id: addedLater.id }),
      completeFrame(),
    ]);

    await sync.syncAckAll(auth, thirdPass);
    await sync.assertSyncIsComplete(auth, REQUEST_TYPES);
  });

  it('emits an update event when a shared album asset is modified', async () => {
    const { auth, sync } = await createAlbumAssetHarness();
    const { user: peer } = await sync.newUser();
    const { asset } = await sync.newAsset({ ownerId: peer.id, originalFileName: 'before' });
    const { album } = await sync.newAlbum({ ownerId: peer.id });
    await wait(2);
    await sync.newAlbumAsset({ albumId: album.id, assetId: asset.id });
    await sync.newAlbumUser({ albumId: album.id, userId: auth.user.id, role: AlbumUserRole.Editor });

    const initialFrames = await sync.syncStream(auth, REQUEST_TYPES);
    expect(initialFrames).toEqual([
      ackFrameFor(SyncEntityType.AlbumAssetUpdateV2),
      assetEventFrame(SyncEntityType.AlbumAssetCreateV2, { id: asset.id, originalFileName: 'before' }),
      completeFrame(),
    ]);
    await sync.syncAckAll(auth, initialFrames);

    await sync.get(AssetRepository).update({ id: asset.id, originalFileName: 'after' });

    const deltaFrames = await sync.syncStream(auth, REQUEST_TYPES);
    expect(deltaFrames).toEqual([
      assetEventFrame(SyncEntityType.AlbumAssetUpdateV2, { id: asset.id, originalFileName: 'after' }),
      completeFrame(),
    ]);
  });

  it('masks isFavorite to false for assets owned by another album member', async () => {
    const { auth, sync } = await createAlbumAssetHarness();
    const { user: peer } = await sync.newUser();
    const { asset } = await sync.newAsset({ ownerId: peer.id, isFavorite: true });
    const { album } = await sync.newAlbum({ ownerId: peer.id });
    await sync.newAlbumAsset({ albumId: album.id, assetId: asset.id });
    await sync.newAlbumUser({ albumId: album.id, userId: auth.user.id, role: AlbumUserRole.Viewer });

    const frames = await sync.syncStream(auth, REQUEST_TYPES);
    expect(frames).toEqual([
      ackFrameFor(SyncEntityType.AlbumAssetUpdateV2),
      assetEventFrame(SyncEntityType.AlbumAssetCreateV2, { id: asset.id, isFavorite: false }),
      completeFrame(),
    ]);
  });

  it('preserves isFavorite for the requesting user own asset inside another user album', async () => {
    const { auth, sync } = await createAlbumAssetHarness();
    const { user: peer } = await sync.newUser();
    const { asset } = await sync.newAsset({ ownerId: auth.user.id, isFavorite: true });
    const { album } = await sync.newAlbum({ ownerId: peer.id });
    await sync.newAlbumAsset({ albumId: album.id, assetId: asset.id });
    await sync.newAlbumUser({ albumId: album.id, userId: auth.user.id, role: AlbumUserRole.Viewer });

    const frames = await sync.syncStream(auth, REQUEST_TYPES);
    expect(frames).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          data: expect.objectContaining({ id: asset.id, isFavorite: true }),
          type: SyncEntityType.AlbumAssetCreateV2,
        }),
      ]),
    );
  });

  describe('Locked media visibility (FL-32)', () => {
    it('withholds another member Locked asset from the shared album stream', async () => {
      const { auth, sync } = await createAlbumAssetHarness();
      const { user: peer } = await sync.newUser();
      const { asset } = await sync.newAsset({ ownerId: peer.id, visibility: AssetVisibility.Locked });
      const { album } = await sync.newAlbum({ ownerId: peer.id });
      await sync.newAlbumAsset({ albumId: album.id, assetId: asset.id });
      await sync.newAlbumUser({ albumId: album.id, userId: auth.user.id, role: AlbumUserRole.Editor });

      const frames = await sync.syncStream(auth, REQUEST_TYPES);
      const emittedTypes = frames.map((frame) => frame.type);
      expect(emittedTypes).not.toContain(SyncEntityType.AlbumAssetCreateV2);
      expect(emittedTypes).not.toContain(SyncEntityType.AlbumAssetBackfillV2);
      expect(frames.at(-1)).toEqual(completeFrame());
    });

    it('includes the requesting user own Locked asset inside another user album', async () => {
      const { auth, sync } = await createAlbumAssetHarness();
      const { user: peer } = await sync.newUser();
      const { asset } = await sync.newAsset({ ownerId: auth.user.id, visibility: AssetVisibility.Locked });
      const { album } = await sync.newAlbum({ ownerId: peer.id });
      await sync.newAlbumAsset({ albumId: album.id, assetId: asset.id });
      await sync.newAlbumUser({ albumId: album.id, userId: auth.user.id, role: AlbumUserRole.Viewer });

      const frames = await sync.syncStream(auth, REQUEST_TYPES);
      expect(frames).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            data: expect.objectContaining({ id: asset.id, visibility: AssetVisibility.Locked }),
            type: SyncEntityType.AlbumAssetCreateV2,
          }),
        ]),
      );
    });

    it('triggers a sync reset for another member when a previously synced asset becomes Locked (FL-447)', async () => {
      const { auth, sync } = await createAlbumAssetHarness();
      const { user: peer } = await sync.newUser();
      const { asset } = await sync.newAsset({ ownerId: peer.id });
      const { album } = await sync.newAlbum({ ownerId: peer.id });
      await sync.newAlbumAsset({ albumId: album.id, assetId: asset.id });
      await sync.newAlbumUser({ albumId: album.id, userId: auth.user.id, role: AlbumUserRole.Editor });

      const initialFrames = await sync.syncStream(auth, REQUEST_TYPES);
      expect(initialFrames).toEqual(
        expect.arrayContaining([expect.objectContaining({ data: expect.objectContaining({ id: asset.id }) })]),
      );
      await sync.syncAckAll(auth, initialFrames);

      await sync.get(AssetRepository).update({ id: asset.id, visibility: AssetVisibility.Locked });
      await wait(2);

      const resetFrames = await sync.syncStream(auth, REQUEST_TYPES);
      expect(resetFrames).toEqual([{ type: SyncEntityType.SyncResetV1, data: {}, ack: 'SyncResetV1|reset' }]);
      await sync.syncAckAll(auth, resetFrames);

      const postResetFrames = await sync.syncStream(auth, REQUEST_TYPES);
      expect(postResetFrames).not.toContainEqual(
        expect.objectContaining({ data: expect.objectContaining({ id: asset.id }) }),
      );
      expect(postResetFrames.at(-1)).toEqual(completeFrame());
    });
  });
});
