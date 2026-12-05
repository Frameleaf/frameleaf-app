import { Kysely } from 'kysely';
import { AssetLockReason } from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { PartnerRepository } from 'src/repositories/partner.repository.js';
import { SearchRepository } from 'src/repositories/search.repository.js';
import { TagRepository } from 'src/repositories/tag.repository.js';
import { DB } from 'src/schema/index.js';
import { TimelineService } from 'src/services/timeline.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

/** FL-786: a heart on someone else's item seen through a shared album is the viewer's own, and only theirs. */
let db: Kysely<DB>;
beforeAll(async () => {
  db = await getKyselyDB();
});
afterAll(async () => {
  await db?.destroy();
});

const setup = () =>
  newMediumService(TimelineService, {
    database: db,
    real: [AssetRepository, AccessRepository, PartnerRepository, AlbumRepository, SearchRepository, TagRepository],
    mock: [LoggingRepository],
  });

const TAKEN = new Date('2024-06-10T12:00:00.000Z');
const BUCKET = '2024-06-01';

describe('personal favourites on shared items (FL-786)', () => {
  it("lists a member's own heart, never the owner's, and only while the item is shared with them", async () => {
    const { sut, ctx } = setup();
    const { user: owner } = await ctx.newUser();
    const { user: member } = await ctx.newUser();
    const { asset: photo } = await ctx.newAsset({
      ownerId: owner.id,
      isFavorite: true,
      fileCreatedAt: TAKEN,
      localDateTime: TAKEN,
    });
    await ctx.newExif({ assetId: photo.id, make: 'Canon' });
    const { album } = await ctx.newAlbum({ ownerId: owner.id }, [photo.id]);
    await ctx.newAlbumUser({ albumId: album.id, userId: member.id });
    const ownerAuth = factory.auth({ user: owner });
    const memberAuth = factory.auth({ user: member });
    const favourites = async (auth: typeof memberAuth) =>
      JSON.parse(await sut.getTimeBucket(auth, { userId: auth.user.id, isFavorite: true, timeBucket: BUCKET })).id ??
      [];
    const albumHearts = async (auth: typeof memberAuth) =>
      JSON.parse(await sut.getTimeBucket(auth, { albumId: album.id, timeBucket: BUCKET })).isFavorite ?? [];

    // the owner's heart stays the owner's
    await expect(favourites(memberAuth)).resolves.toEqual([]);
    await expect(albumHearts(memberAuth)).resolves.toEqual([false]);

    await ctx.get(AssetRepository).setSharedFavorites(member.id, [photo.id], true);
    await expect(favourites(memberAuth)).resolves.toEqual([photo.id]);
    await expect(albumHearts(memberAuth)).resolves.toEqual([true]);
    // the owner's own view is unchanged, and the member's heart never shows to the owner
    await db.updateTable('asset').set({ isFavorite: false }).where('id', '=', photo.id).execute();
    await expect(favourites(ownerAuth)).resolves.toEqual([]);
    await expect(albumHearts(ownerAuth)).resolves.toEqual([false]);

    // leaving the album hides the heart; coming back shows it again
    await db.deleteFrom('album_user').where('albumId', '=', album.id).where('userId', '=', member.id).execute();
    await expect(favourites(memberAuth)).resolves.toEqual([]);
    await ctx.newAlbumUser({ albumId: album.id, userId: member.id });
    await expect(favourites(memberAuth)).resolves.toEqual([photo.id]);

    // unhearting removes it
    await ctx.get(AssetRepository).setSharedFavorites(member.id, [photo.id], false);
    await expect(favourites(memberAuth)).resolves.toEqual([]);
  });

  it("splits Favourites into the viewer's own and their hearts on shared items, by album or space", async () => {
    const { sut, ctx } = setup();
    const { user: owner } = await ctx.newUser({ name: 'Taylor' });
    const { user: member } = await ctx.newUser();
    const { asset: theirs } = await ctx.newAsset({ ownerId: owner.id, fileCreatedAt: TAKEN, localDateTime: TAKEN });
    const { asset: mine } = await ctx.newAsset({
      ownerId: member.id,
      isFavorite: true,
      fileCreatedAt: TAKEN,
      localDateTime: TAKEN,
    });
    await ctx.newExif({ assetId: theirs.id, make: 'Canon' });
    await ctx.newExif({ assetId: mine.id, make: 'Canon' });
    const { album } = await ctx.newAlbum({ ownerId: owner.id, albumName: 'Family' }, [theirs.id]);
    await ctx.newAlbumUser({ albumId: album.id, userId: member.id });
    const assets = ctx.get(AssetRepository);
    await assets.setSharedFavorites(member.id, [theirs.id], true);
    const memberAuth = factory.auth({ user: member });
    const favourites = async (withSharedFavorites?: boolean) =>
      JSON.parse(
        await sut.getTimeBucket(memberAuth, {
          userId: member.id,
          isFavorite: true,
          timeBucket: BUCKET,
          ...(withSharedFavorites !== undefined && { withSharedFavorites }),
        }),
      ).id ?? [];

    await expect(favourites()).resolves.toEqual(expect.arrayContaining([mine.id, theirs.id]));
    await expect(favourites(false)).resolves.toEqual([mine.id]);
    await expect(assets.getSharedFavoritePlaces(member.id)).resolves.toEqual([
      expect.objectContaining({
        assetId: theirs.id,
        albumId: album.id,
        name: 'Family',
        ownerId: owner.id,
        ownerName: 'Taylor',
      }),
    ]);
    // an item its owner locks leaves the list, and comes back when unlocked
    await db.insertInto('asset_lock').values({ assetId: theirs.id, reason: AssetLockReason.Marked }).execute();
    await expect(assets.getSharedFavoritePlaces(member.id)).resolves.toEqual([]);
    await db.deleteFrom('asset_lock').where('assetId', '=', theirs.id).execute();
    await expect(assets.getSharedFavoritePlaces(member.id)).resolves.toHaveLength(1);
    // the owner has no hearts on shared items; a member who leaves sees none
    await expect(assets.getSharedFavoritePlaces(owner.id)).resolves.toEqual([]);
    await db.deleteFrom('album_user').where('albumId', '=', album.id).where('userId', '=', member.id).execute();
    await expect(assets.getSharedFavoritePlaces(member.id)).resolves.toEqual([]);
  });
});
