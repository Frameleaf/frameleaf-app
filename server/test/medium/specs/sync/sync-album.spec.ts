import { Kysely } from 'kysely';
import { AlbumKind, AlbumUserRole, AssetLockReason, SyncEntityType, SyncRequestType } from 'src/enum.js';
import { AlbumUserRepository } from 'src/repositories/album-user.repository.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { DB } from 'src/schema/index.js';
import { SyncTestContext } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

const ALBUMS_V1 = [SyncRequestType.AlbumsV1];

let sharedDb: Kysely<DB>;

const createAlbumSyncHarness = async (database: Kysely<DB> = sharedDb) => {
  const sync = new SyncTestContext(database);
  const account = await sync.newSyncAuthUser();
  return { ...account, sync };
};

const completeFrame = () => expect.objectContaining({ type: SyncEntityType.SyncCompleteV1 });

const albumFrame = (partialData: Record<string, unknown>) => ({
  ack: expect.any(String),
  data: expect.objectContaining(partialData),
  type: SyncEntityType.AlbumV1,
});

const albumDeleteFrame = (albumId: string) => ({
  ack: expect.any(String),
  data: { albumId },
  type: SyncEntityType.AlbumDeleteV1,
});

beforeAll(async () => {
  sharedDb = await getKyselyDB();
});

describe('Albums sync stream', () => {
  it('emits owned album metadata with id and name', async () => {
    const { auth, sync } = await createAlbumSyncHarness();
    const { album } = await sync.newAlbum({ ownerId: auth.user.id });

    const frames = await sync.syncStream(auth, ALBUMS_V1);
    expect(frames).toEqual([albumFrame({ id: album.id, name: album.albumName }), completeFrame()]);

    await sync.syncAckAll(auth, frames);
    await sync.assertSyncIsComplete(auth, ALBUMS_V1);
  });

  it('re-emits a shared album when its cover asset is Locked and restored when unlocked (FL-2214)', async () => {
    const { auth, user, sync } = await createAlbumSyncHarness();
    const { user: owner } = await sync.newUser();
    const { asset: primaryCover } = await sync.newAsset({ ownerId: owner.id });
    const { asset: fallbackCover } = await sync.newAsset({ ownerId: owner.id });
    const { album } = await sync.newAlbum({ ownerId: owner.id, albumThumbnailAssetId: primaryCover.id }, [
      primaryCover.id,
      fallbackCover.id,
    ]);
    await sync.newAlbumUser({ albumId: album.id, userId: user.id });

    const readSyncedThumbnails = async () => {
      const frames = await sync.syncStream(auth, [SyncRequestType.AlbumsV2]);
      await sync.syncAckAll(auth, frames);
      return frames
        .filter((frame) => frame.type !== SyncEntityType.SyncCompleteV1)
        .map((frame) => (frame.data as { thumbnailAssetId: string | null }).thumbnailAssetId);
    };

    expect(await readSyncedThumbnails()).toEqual([primaryCover.id]);

    const assetRepo = sync.get(AssetRepository);
    await assetRepo.lock([primaryCover.id], AssetLockReason.Marked, owner.id);
    expect(await readSyncedThumbnails()).toEqual([fallbackCover.id]);

    await assetRepo.unlock([primaryCover.id]);
    expect(await readSyncedThumbnails()).toEqual([primaryCover.id]);
  });

  it('withholds inaccessible nested collection covers from members across V1, V2, and V3 while preserving owner covers (FL-2195)', async () => {
    const { auth, user, sync } = await createAlbumSyncHarness();
    const { user: owner } = await sync.newUser();
    const { asset: nestedAsset } = await sync.newAsset({ ownerId: owner.id });
    const { asset: directAsset } = await sync.newAsset({ ownerId: owner.id });
    const sharedCollection = await sync.newAlbum({ ownerId: owner.id, kind: AlbumKind.Collection });
    const { album: nestedChild } = await sync.newAlbum({ ownerId: owner.id, parentId: sharedCollection.album.id }, [
      nestedAsset.id,
    ]);
    const directShared = await sync.newAlbum({ ownerId: owner.id, albumThumbnailAssetId: directAsset.id }, [
      directAsset.id,
    ]);

    const ownCollection = await sync.newAlbum({ ownerId: user.id, kind: AlbumKind.Collection });
    const { asset: ownNestedAsset } = await sync.newAsset({ ownerId: user.id });
    await sync.newAlbum({ ownerId: user.id, parentId: ownCollection.album.id }, [ownNestedAsset.id]);

    await sync
      .get(AlbumRepository)
      .updateThumbnails([nestedChild.id, sharedCollection.album.id, ownCollection.album.id]);
    await sync.newAlbumUser({ albumId: sharedCollection.album.id, userId: user.id });
    await sync.newAlbumUser({ albumId: directShared.album.id, userId: user.id });

    for (const requestType of [SyncRequestType.AlbumsV1, SyncRequestType.AlbumsV2, SyncRequestType.AlbumsV3]) {
      const frames = await sync.syncStream(auth, [requestType]);
      const findThumbnail = (albumId: string) =>
        (
          frames.find((frame) => (frame.data as { id?: string }).id === albumId)?.data as {
            thumbnailAssetId: string | null;
          }
        ).thumbnailAssetId;

      expect(findThumbnail(sharedCollection.album.id)).toBeNull();
      expect(findThumbnail(directShared.album.id)).toBe(directAsset.id);
      expect(findThumbnail(ownCollection.album.id)).toBe(ownNestedAsset.id);
    }
  });

  it('streams a newly created owned album and completes once acknowledged', async () => {
    const { auth, sync } = await createAlbumSyncHarness();
    const { album } = await sync.newAlbum({ ownerId: auth.user.id });

    const frames = await sync.syncStream(auth, ALBUMS_V1);
    expect(frames).toEqual([albumFrame({ id: album.id }), completeFrame()]);

    await sync.syncAckAll(auth, frames);
    await sync.assertSyncIsComplete(auth, ALBUMS_V1);
  });

  it('emits an album delete event after an owned album is removed', async () => {
    const { auth, sync } = await createAlbumSyncHarness();
    const albumRepo = sync.get(AlbumRepository);
    const { album } = await sync.newAlbum({ ownerId: auth.user.id });

    const initialFrames = await sync.syncStream(auth, ALBUMS_V1);
    expect(initialFrames).toEqual([albumFrame({ id: album.id }), completeFrame()]);

    await albumRepo.delete(album.id);

    const deleteFrames = await sync.syncStream(auth, ALBUMS_V1);
    expect(deleteFrames).toEqual([albumDeleteFrame(album.id), completeFrame()]);

    await sync.syncAckAll(auth, deleteFrames);
    await sync.assertSyncIsComplete(auth, ALBUMS_V1);
  });

  describe('shared album lifecycle', () => {
    it('syncs a shared album created by another user', async () => {
      const { auth, sync } = await createAlbumSyncHarness();
      const { user: peer } = await sync.newUser();
      const { album } = await sync.newAlbum({ ownerId: peer.id });
      await sync.newAlbumUser({ albumId: album.id, userId: auth.user.id, role: AlbumUserRole.Editor });

      const frames = await sync.syncStream(auth, ALBUMS_V1);
      expect(frames).toEqual([albumFrame({ id: album.id }), completeFrame()]);

      await sync.syncAckAll(auth, frames);
      await sync.assertSyncIsComplete(auth, ALBUMS_V1);
    });

    it('syncs an album that was already shared before the first stream request', async () => {
      const { auth, sync } = await createAlbumSyncHarness();
      const { user: peer } = await sync.newUser();
      const { album } = await sync.newAlbum({ ownerId: peer.id });
      await sync.newAlbumUser({ albumId: album.id, userId: auth.user.id, role: AlbumUserRole.Editor });

      const frames = await sync.syncStream(auth, ALBUMS_V1);
      expect(frames).toEqual([albumFrame({ id: album.id }), completeFrame()]);

      await sync.syncAckAll(auth, frames);
      await sync.assertSyncIsComplete(auth, ALBUMS_V1);
    });

    it('syncs an album shared after the client has already established a checkpoint', async () => {
      const { auth, sync } = await createAlbumSyncHarness();
      const { user: peer } = await sync.newUser();
      const { album: ownAlbum } = await sync.newAlbum({ ownerId: auth.user.id });
      const { album: peerAlbum } = await sync.newAlbum({ ownerId: peer.id });

      const initialFrames = await sync.syncStream(auth, ALBUMS_V1);
      expect(initialFrames).toEqual([albumFrame({ id: ownAlbum.id }), completeFrame()]);
      await sync.syncAckAll(auth, initialFrames);

      await sync.newAlbumUser({ userId: auth.user.id, albumId: peerAlbum.id, role: AlbumUserRole.Editor });

      const deltaFrames = await sync.syncStream(auth, ALBUMS_V1);
      expect(deltaFrames).toEqual([albumFrame({ id: peerAlbum.id }), completeFrame()]);

      await sync.syncAckAll(auth, deltaFrames);
      await sync.assertSyncIsComplete(auth, ALBUMS_V1);
    });

    it('emits an album delete event when a shared album is deleted by its owner', async () => {
      const { auth, sync } = await createAlbumSyncHarness();
      const albumRepo = sync.get(AlbumRepository);
      const { user: peer } = await sync.newUser();
      const { album } = await sync.newAlbum({ ownerId: peer.id });
      await sync.newAlbumUser({ albumId: album.id, userId: auth.user.id, role: AlbumUserRole.Editor });

      const initialFrames = await sync.syncStream(auth, ALBUMS_V1);
      expect(initialFrames).toEqual([expect.objectContaining({ type: SyncEntityType.AlbumV1 }), completeFrame()]);
      await sync.syncAckAll(auth, initialFrames);
      await sync.assertSyncIsComplete(auth, ALBUMS_V1);

      await albumRepo.delete(album.id);

      const deleteFrames = await sync.syncStream(auth, ALBUMS_V1);
      expect(deleteFrames).toEqual([albumDeleteFrame(album.id), completeFrame()]);

      await sync.syncAckAll(auth, deleteFrames);
      await sync.assertSyncIsComplete(auth, ALBUMS_V1);
    });

    it('emits an album delete event when the requesting user is removed from a shared album', async () => {
      const { auth, sync } = await createAlbumSyncHarness();
      const membershipRepo = sync.get(AlbumUserRepository);
      const { user: peer } = await sync.newUser();
      const { album } = await sync.newAlbum({ ownerId: peer.id });
      await sync.newAlbumUser({ albumId: album.id, userId: auth.user.id, role: AlbumUserRole.Editor });

      const initialFrames = await sync.syncStream(auth, ALBUMS_V1);
      expect(initialFrames).toEqual([expect.objectContaining({ type: SyncEntityType.AlbumV1 }), completeFrame()]);
      await sync.syncAckAll(auth, initialFrames);
      await sync.assertSyncIsComplete(auth, ALBUMS_V1);

      await membershipRepo.delete({ albumId: album.id, userId: auth.user.id });

      const unshareFrames = await sync.syncStream(auth, ALBUMS_V1);
      expect(unshareFrames).toEqual([albumDeleteFrame(album.id), completeFrame()]);

      await sync.syncAckAll(auth, unshareFrames);
      await sync.assertSyncIsComplete(auth, ALBUMS_V1);
    });
  });
});
