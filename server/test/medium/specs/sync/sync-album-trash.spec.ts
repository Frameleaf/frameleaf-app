import { Kysely } from 'kysely';
import { AlbumUserRole, AssetStatus, SyncEntityType, SyncRequestType } from 'src/enum.js';
import { TrashRepository } from 'src/repositories/trash.repository.js';
import { DB } from 'src/schema/index.js';
import { SyncTestContext } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getKyselyDB, wait } from 'test/utils.js';

/**
 * An item in its owner's Trash keeps its place in its albums: the other members' devices are told it is trashed,
 * and nothing that describes it, until it is restored.
 */
let db: Kysely<DB>;
beforeAll(async () => {
  db = await getKyselyDB();
});

const types = [SyncRequestType.AlbumAssetsV2, SyncRequestType.AlbumAssetExifsV1];

const setup = async () => {
  const ctx = new SyncTestContext(db);
  const { auth } = await ctx.newSyncAuthUser();
  const { user: owner } = await ctx.newUser();
  const { asset } = await ctx.newAsset({
    ownerId: owner.id,
    originalFileName: 'beach.jpg',
    thumbhash: Buffer.from('thumb'),
    width: 100,
    height: 50,
  });
  await ctx.newExif({ assetId: asset.id, make: 'Canon', city: 'Lisbon' });
  const { album } = await ctx.newAlbum({ ownerId: owner.id });
  await ctx.newAlbumAsset({ albumId: album.id, assetId: asset.id });
  await ctx.newAlbumUser({ albumId: album.id, userId: auth.user.id, role: AlbumUserRole.Editor });
  const trash = async () => {
    await wait(2);
    await db
      .updateTable('asset')
      .set({ status: AssetStatus.Trashed, deletedAt: new Date() })
      .where('id', '=', asset.id)
      .execute();
    await wait(2);
  };
  const restore = async () => {
    await wait(2);
    const auth = factory.auth({ user: { id: owner.id, name: owner.name, email: owner.email } });
    await expect(new TrashRepository(db).restoreAll([asset.id], auth)).resolves.toEqual([asset.id]);
    await wait(2);
  };
  const sync = async () => {
    const response: any[] = await ctx.syncStream(auth, types);
    await ctx.syncAckAll(auth, response);
    const of = (prefix: string) => response.filter(({ type }) => type.startsWith(prefix) && !type.endsWith('AckV1'));
    return {
      exif: of('AlbumAssetExif').map(({ data }) => data),
      assets: of('AlbumAsset')
        .filter(({ type }) => !type.startsWith('AlbumAssetExif'))
        .map(({ data }) => data),
    };
  };
  return { ctx, auth, owner, asset, album, trash, restore, sync };
};

const tombstone = (asset: { id: string; ownerId: string }) => ({
  id: asset.id,
  ownerId: asset.ownerId,
  deletedAt: expect.any(String),
  visibility: 'timeline',
  originalFileName: '',
  checksum: '',
  thumbhash: null,
  fileCreatedAt: null,
  localDateTime: null,
  width: null,
});

describe("an album item in another member's Trash", () => {
  it('is told to a device that holds it without its details, and sent again when restored', async () => {
    const { asset, sync, trash, restore, ctx, auth } = await setup();
    const first = await sync();
    expect(first.assets).toEqual([expect.objectContaining({ id: asset.id, originalFileName: 'beach.jpg' })]);
    expect(first.exif).toEqual([expect.objectContaining({ assetId: asset.id, city: 'Lisbon' })]);

    await trash();
    const trashed = await sync();
    expect(trashed.assets).toEqual([expect.objectContaining(tombstone(asset))]);
    expect(JSON.stringify(trashed)).not.toContain('beach');
    expect(trashed.exif).toEqual([]);

    await restore();
    const restored = await sync();
    expect(restored.assets).toEqual([
      expect.objectContaining({ id: asset.id, originalFileName: 'beach.jpg', deletedAt: null }),
    ]);
    expect(restored.exif).toEqual([expect.objectContaining({ assetId: asset.id, city: 'Lisbon' })]);
    await ctx.assertSyncIsComplete(auth, types);
  });

  it('reaches a device that first synced while it was trashed, details included, once restored', async () => {
    const { asset, sync, trash, restore } = await setup();
    await trash();
    const first = await sync();
    expect(first.assets).toEqual([expect.objectContaining(tombstone(asset))]);
    expect(first.exif).toEqual([]);
    await restore();
    const restored = await sync();
    expect(restored.assets).toEqual([expect.objectContaining({ id: asset.id, originalFileName: 'beach.jpg' })]);
    expect(restored.exif).toEqual([expect.objectContaining({ assetId: asset.id, city: 'Lisbon' })]);
  });

  it('reaches a member added later through the backfill without its details', async () => {
    const { ctx, auth, owner, asset, album, trash, sync } = await setup();
    await sync();
    await trash();
    const { album: older } = await ctx.newAlbum({ ownerId: owner.id });
    await ctx.newAlbumAsset({ albumId: older.id, assetId: asset.id });
    await wait(2);
    const { asset: later } = await ctx.newAsset({ ownerId: owner.id });
    await ctx.newAlbumAsset({ albumId: album.id, assetId: later.id });
    await sync();
    await wait(2);
    await ctx.newAlbumUser({ albumId: older.id, userId: auth.user.id, role: AlbumUserRole.Viewer });
    await wait(2);
    const joined = await sync();
    expect(joined.assets).toEqual([expect.objectContaining(tombstone(asset))]);
    expect(joined.exif).toEqual([]);
  });

  it("is sent whole to its owner's own devices", async () => {
    const { ctx, owner, asset, trash } = await setup();
    await trash();
    const { session } = await ctx.newSession({ userId: owner.id });
    const auth = { user: owner, session } as never;
    const response: any[] = await ctx.syncStream(auth, types);
    const data = response.filter(({ type }) => type === SyncEntityType.AlbumAssetCreateV2).map((row) => row.data);
    expect(data).toEqual([expect.objectContaining({ id: asset.id, originalFileName: 'beach.jpg' })]);
    expect(response.filter(({ type }) => type === SyncEntityType.AlbumAssetExifCreateV1)).toHaveLength(1);
  });
});
