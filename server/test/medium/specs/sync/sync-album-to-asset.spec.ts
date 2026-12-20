import { Kysely } from 'kysely';
import { AlbumUserRole, AssetVisibility, SyncEntityType, SyncRequestType } from 'src/enum.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { DB } from 'src/schema/index.js';
import { SyncTestContext } from 'test/medium.factory.js';
import { getKyselyDB, wait } from 'test/utils.js';

const REQUEST_TYPES = [SyncRequestType.AlbumToAssetsV1];

let sharedDb: Kysely<DB>;

const createLinkHarness = async (database: Kysely<DB> = sharedDb) => {
  const sync = new SyncTestContext(database);
  const account = await sync.newSyncAuthUser();
  return { ...account, sync };
};

const completeFrame = () => expect.objectContaining({ type: SyncEntityType.SyncCompleteV1 });

const linkFrame = (type: SyncEntityType, albumId: string, assetId: string) => ({
  ack: expect.any(String),
  data: { albumId, assetId },
  type,
});

beforeAll(async () => {
  sharedDb = await getKyselyDB();
});

describe('AlbumToAssetsV1 sync stream', () => {
  it('emits an album-asset link for a shared album owned by another user', async () => {
    const { auth, sync } = await createLinkHarness();
    const { user: peer } = await sync.newUser();
    const { asset } = await sync.newAsset({ ownerId: peer.id });
    const { album } = await sync.newAlbum({ ownerId: peer.id });
    await sync.newAlbumAsset({ albumId: album.id, assetId: asset.id });
    await sync.newAlbumUser({ albumId: album.id, userId: auth.user.id });

    const frames = await sync.syncStream(auth, REQUEST_TYPES);
    expect(frames).toEqual([linkFrame(SyncEntityType.AlbumToAssetV1, album.id, asset.id), completeFrame()]);

    await sync.syncAckAll(auth, frames);
    await sync.assertSyncIsComplete(auth, REQUEST_TYPES);
  });

  it('emits an album-asset link for an album owned by the requesting user', async () => {
    const { auth, sync } = await createLinkHarness();
    const { asset } = await sync.newAsset({ ownerId: auth.user.id });
    const { album } = await sync.newAlbum({ ownerId: auth.user.id });
    await sync.newAlbumAsset({ albumId: album.id, assetId: asset.id });

    const frames = await sync.syncStream(auth, REQUEST_TYPES);
    expect(frames).toEqual([linkFrame(SyncEntityType.AlbumToAssetV1, album.id, asset.id), completeFrame()]);

    await sync.syncAckAll(auth, frames);
    await sync.assertSyncIsComplete(auth, REQUEST_TYPES);
  });

  it('emits an album-asset link when the requesting user contributes an asset to a shared album', async () => {
    const { auth, sync } = await createLinkHarness();
    const { user: peer } = await sync.newUser();
    const { asset } = await sync.newAsset({ ownerId: auth.user.id });
    const { album } = await sync.newAlbum({ ownerId: peer.id });
    await sync.newAlbumAsset({ albumId: album.id, assetId: asset.id });
    await sync.newAlbumUser({ albumId: album.id, userId: auth.user.id, role: AlbumUserRole.Editor });

    const frames = await sync.syncStream(auth, REQUEST_TYPES);
    expect(frames).toEqual([linkFrame(SyncEntityType.AlbumToAssetV1, album.id, asset.id), completeFrame()]);

    await sync.syncAckAll(auth, frames);
    await sync.assertSyncIsComplete(auth, REQUEST_TYPES);
  });

  it('omits album-asset links for albums the requesting user cannot access', async () => {
    const { auth, sync } = await createLinkHarness();
    const { user: peer } = await sync.newUser();
    const { asset } = await sync.newAsset({ ownerId: peer.id });
    const { album } = await sync.newAlbum({ ownerId: peer.id });
    await sync.newAlbumAsset({ albumId: album.id, assetId: asset.id });

    await sync.assertSyncIsComplete(auth, REQUEST_TYPES);
  });

  it('backfills existing album-asset links when another user shares an older album', async () => {
    const { auth, sync } = await createLinkHarness();
    const { user: peer } = await sync.newUser();
    const { asset: peerAsset } = await sync.newAsset({ ownerId: peer.id });
    const { asset: ownAsset } = await sync.newAsset({ ownerId: auth.user.id });

    const { album: backfillAlbum } = await sync.newAlbum({ ownerId: peer.id });
    await sync.newAlbumAsset({ albumId: backfillAlbum.id, assetId: ownAsset.id });
    await wait(2);

    const { album: ownAlbum } = await sync.newAlbum({ ownerId: auth.user.id });
    await sync.newAlbumAsset({ albumId: ownAlbum.id, assetId: peerAsset.id });

    const initialFrames = await sync.syncStream(auth, REQUEST_TYPES);
    expect(initialFrames).toEqual([
      linkFrame(SyncEntityType.AlbumToAssetV1, ownAlbum.id, peerAsset.id),
      completeFrame(),
    ]);
    await sync.syncAckAll(auth, initialFrames);

    await sync.newAlbumUser({ albumId: backfillAlbum.id, userId: auth.user.id, role: AlbumUserRole.Editor });

    const backfillFrames = await sync.syncStream(auth, REQUEST_TYPES);
    expect(backfillFrames).toEqual([
      {
        ack: expect.any(String),
        data: expect.objectContaining({ albumId: backfillAlbum.id, assetId: ownAsset.id }),
        type: SyncEntityType.AlbumToAssetBackfillV1,
      },
      {
        ack: expect.stringContaining(SyncEntityType.AlbumToAssetBackfillV1),
        data: {},
        type: SyncEntityType.SyncAckV1,
      },
      completeFrame(),
    ]);

    await sync.syncAckAll(auth, backfillFrames);
    await sync.assertSyncIsComplete(auth, REQUEST_TYPES);
  });

  it('skips already-acknowledged backfill links when resuming a partial backfill', async () => {
    const { auth, sync } = await createLinkHarness();
    const { user: peer } = await sync.newUser();

    const { asset: firstSharedAsset } = await sync.newAsset({ ownerId: peer.id });
    await wait(2);
    const { asset: secondSharedAsset } = await sync.newAsset({ ownerId: peer.id });
    await wait(2);

    const { album: sharedAlbum } = await sync.newAlbum({ ownerId: peer.id });
    await sync.newAlbumAsset({ albumId: sharedAlbum.id, assetId: firstSharedAsset.id });
    await wait(2);
    await sync.newAlbumAsset({ albumId: sharedAlbum.id, assetId: secondSharedAsset.id });
    await wait(2);

    const { asset: baselineAsset } = await sync.newAsset({ ownerId: auth.user.id });
    const { album: baselineAlbum } = await sync.newAlbum({ ownerId: auth.user.id });
    await sync.newAlbumAsset({ albumId: baselineAlbum.id, assetId: baselineAsset.id });

    const baselineFrames = await sync.syncStream(auth, REQUEST_TYPES);
    await sync.syncAckAll(auth, baselineFrames);

    await sync.newAlbumUser({ albumId: sharedAlbum.id, userId: auth.user.id, role: AlbumUserRole.Editor });

    const firstBackfillAttempt = await sync.syncStream(auth, REQUEST_TYPES);
    expect(firstBackfillAttempt).toEqual([
      expect.objectContaining({ data: { albumId: sharedAlbum.id, assetId: firstSharedAsset.id } }),
      expect.objectContaining({ data: { albumId: sharedAlbum.id, assetId: secondSharedAsset.id } }),
      expect.objectContaining({ type: SyncEntityType.SyncAckV1 }),
      completeFrame(),
    ]);

    await sync.sut.setAcks(auth, { acks: [firstBackfillAttempt[0].ack] });

    const resumedBackfill = await sync.syncStream(auth, REQUEST_TYPES);
    expect(resumedBackfill).toEqual([
      expect.objectContaining({ data: { albumId: sharedAlbum.id, assetId: secondSharedAsset.id } }),
      expect.objectContaining({ type: SyncEntityType.SyncAckV1 }),
      completeFrame(),
    ]);

    await sync.syncAckAll(auth, resumedBackfill);
    await sync.assertSyncIsComplete(auth, REQUEST_TYPES);
  });

  it('emits a delete event when an asset is removed from an album', async () => {
    const { auth, sync } = await createLinkHarness();
    const { asset } = await sync.newAsset({ ownerId: auth.user.id });
    const { album } = await sync.newAlbum({ ownerId: auth.user.id });
    await sync.newAlbumAsset({ albumId: album.id, assetId: asset.id });

    const initialFrames = await sync.syncStream(auth, REQUEST_TYPES);
    expect(initialFrames).toEqual([linkFrame(SyncEntityType.AlbumToAssetV1, album.id, asset.id), completeFrame()]);
    await sync.syncAckAll(auth, initialFrames);

    await sync.get(AlbumRepository).removeAssetIds(album.id, [asset.id]);
    await wait(2);

    const deleteFrames = await sync.syncStream(auth, REQUEST_TYPES);
    expect(deleteFrames).toEqual([linkFrame(SyncEntityType.AlbumToAssetDeleteV1, album.id, asset.id), completeFrame()]);

    await sync.syncAckAll(auth, deleteFrames);
    await sync.assertSyncIsComplete(auth, REQUEST_TYPES);
  });

  it('emits a delete event when the linked asset itself is deleted', async () => {
    const { auth, sync } = await createLinkHarness();
    const { asset } = await sync.newAsset({ ownerId: auth.user.id });
    const { album } = await sync.newAlbum({ ownerId: auth.user.id });
    await sync.newAlbumAsset({ albumId: album.id, assetId: asset.id });

    const initialFrames = await sync.syncStream(auth, REQUEST_TYPES);
    expect(initialFrames).toEqual([linkFrame(SyncEntityType.AlbumToAssetV1, album.id, asset.id), completeFrame()]);
    await sync.syncAckAll(auth, initialFrames);

    await sync.get(AssetRepository).remove({ id: asset.id });
    await wait(2);

    const deleteFrames = await sync.syncStream(auth, REQUEST_TYPES);
    expect(deleteFrames).toEqual([linkFrame(SyncEntityType.AlbumToAssetDeleteV1, album.id, asset.id), completeFrame()]);

    await sync.syncAckAll(auth, deleteFrames);
    await sync.assertSyncIsComplete(auth, REQUEST_TYPES);
  });

  it('does not emit a link delete event when the parent album is deleted', async () => {
    const { auth, sync } = await createLinkHarness();
    const { asset } = await sync.newAsset({ ownerId: auth.user.id });
    const { album } = await sync.newAlbum({ ownerId: auth.user.id });
    await sync.newAlbumAsset({ albumId: album.id, assetId: asset.id });

    const initialFrames = await sync.syncStream(auth, REQUEST_TYPES);
    expect(initialFrames).toEqual([linkFrame(SyncEntityType.AlbumToAssetV1, album.id, asset.id), completeFrame()]);
    await sync.syncAckAll(auth, initialFrames);

    await sync.get(AlbumRepository).delete(album.id);
    await wait(2);

    await sync.assertSyncIsComplete(auth, REQUEST_TYPES);
  });

  describe('Locked media visibility (FL-32)', () => {
    it('withholds links pointing to another member Locked asset', async () => {
      const { auth, sync } = await createLinkHarness();
      const { user: peer } = await sync.newUser();
      const { asset } = await sync.newAsset({ ownerId: peer.id, visibility: AssetVisibility.Locked });
      const { album } = await sync.newAlbum({ ownerId: peer.id });
      await sync.newAlbumAsset({ albumId: album.id, assetId: asset.id });
      await sync.newAlbumUser({ albumId: album.id, userId: auth.user.id });

      const frames = await sync.syncStream(auth, REQUEST_TYPES);
      expect(frames.map((frame) => frame.type)).not.toContain(SyncEntityType.AlbumToAssetV1);
      expect(frames.at(-1)).toEqual(completeFrame());
    });

    it('includes links pointing to the requesting user own Locked asset in another user album', async () => {
      const { auth, sync } = await createLinkHarness();
      const { user: peer } = await sync.newUser();
      const { asset } = await sync.newAsset({ ownerId: auth.user.id, visibility: AssetVisibility.Locked });
      const { album } = await sync.newAlbum({ ownerId: peer.id });
      await sync.newAlbumAsset({ albumId: album.id, assetId: asset.id });
      await sync.newAlbumUser({ albumId: album.id, userId: auth.user.id });

      const frames = await sync.syncStream(auth, REQUEST_TYPES);
      expect(frames).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: SyncEntityType.AlbumToAssetV1,
            data: { albumId: album.id, assetId: asset.id },
          }),
        ]),
      );
    });
  });
});
