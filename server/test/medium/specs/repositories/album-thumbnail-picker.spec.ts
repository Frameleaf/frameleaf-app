import { Kysely, sql } from 'kysely';
import { AlbumKind, AssetVisibility } from 'src/enum.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { SmartAlbumRepository } from 'src/repositories/smart-album.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { type SharedViewerCoverScope, albumNewestCover } from 'src/utils/cover-references.js';
import { newMediumService } from 'test/medium.factory.js';
import { newUuid } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

/**
 * `AlbumRepository.updateThumbnails` picks an automatic cover with the same picker
 * `releaseLockedCoverReferences` uses when a Locked photo releases the cover it was
 * (`albumCoverReplacement` in `src/utils/cover-references.ts`, FL-53): a Best Photo first, the highest
 * score first, then the newest; never Locked or trashed, and never sensitive for an album someone
 * besides its owner sees. One picker, so an automatic cover never disagrees with a fallback cover.
 */

let defaultDatabase: Kysely<DB>;

const setup = (db?: Kysely<DB>) => {
  const { ctx } = newMediumService(BaseService, {
    database: db || defaultDatabase,
    real: [],
    mock: [LoggingRepository],
  });
  return { ctx, sut: ctx.get(AlbumRepository) };
};

beforeAll(async () => {
  defaultDatabase = await getKyselyDB();
});

/** Marks a photo as a Best Photo (score 0.9 and up). */
const markBestPhoto = (db: Kysely<DB>, asset: { id: string; ownerId: string }, score = 0.95) =>
  db
    .insertInto('asset_best_photo_score')
    .values({ assetId: asset.id, ownerId: asset.ownerId, score, scoreVersion: 1, computedAt: new Date() })
    .execute();

const coverOf = async (db: Kysely<DB>, albumId: string) => {
  const { albumThumbnailAssetId } = await db
    .selectFrom('album')
    .select('albumThumbnailAssetId')
    .where('id', '=', albumId)
    .executeTakeFirstOrThrow();
  return albumThumbnailAssetId;
};

const older = new Date('2024-01-01T00:00:00.000Z');
const newer = new Date('2024-06-01T00:00:00.000Z');

describe(AlbumRepository.prototype.updateThumbnails.name, () => {
  it('prefers a Best Photo over a newer photo without a qualifying score', async () => {
    const { ctx, sut } = setup();
    const owner = await ctx.newUser();
    const { asset: bestPhoto } = await ctx.newAsset({ ownerId: owner.user.id, fileCreatedAt: older });
    const { asset: newest } = await ctx.newAsset({ ownerId: owner.user.id, fileCreatedAt: newer });
    await markBestPhoto(ctx.database, bestPhoto, 0.95);
    const { album } = await ctx.newAlbum({ ownerId: owner.user.id, albumThumbnailAssetId: null }, [
      bestPhoto.id,
      newest.id,
    ]);

    await sut.updateThumbnails();

    await expect(coverOf(ctx.database, album.id)).resolves.toBe(bestPhoto.id);
  });

  it('ignores a score below the Best Photos threshold and falls back to the newest photo', async () => {
    const { ctx, sut } = setup();
    const owner = await ctx.newUser();
    const { asset: belowThreshold } = await ctx.newAsset({ ownerId: owner.user.id, fileCreatedAt: older });
    const { asset: newest } = await ctx.newAsset({ ownerId: owner.user.id, fileCreatedAt: newer });
    await markBestPhoto(ctx.database, belowThreshold, 0.8);
    const { album } = await ctx.newAlbum({ ownerId: owner.user.id, albumThumbnailAssetId: null }, [
      belowThreshold.id,
      newest.id,
    ]);

    await sut.updateThumbnails();

    await expect(coverOf(ctx.database, album.id)).resolves.toBe(newest.id);
  });

  it('never picks a Locked or trashed photo', async () => {
    const { ctx, sut } = setup();
    const owner = await ctx.newUser();
    const { asset: locked } = await ctx.newAsset({
      ownerId: owner.user.id,
      fileCreatedAt: newer,
      visibility: AssetVisibility.Locked,
    });
    const { asset: trashed } = await ctx.newAsset({
      ownerId: owner.user.id,
      fileCreatedAt: newer,
      deletedAt: newer,
    });
    const { asset: plain } = await ctx.newAsset({ ownerId: owner.user.id, fileCreatedAt: older });
    const { album } = await ctx.newAlbum({ ownerId: owner.user.id, albumThumbnailAssetId: null }, [
      locked.id,
      trashed.id,
      plain.id,
    ]);

    await sut.updateThumbnails();

    await expect(coverOf(ctx.database, album.id)).resolves.toBe(plain.id);
  });

  it('never picks a sensitive photo for an album someone besides its owner sees', async () => {
    const { ctx, sut } = setup();
    const owner = await ctx.newUser();
    const member = await ctx.newUser();
    const { asset: sensitive } = await ctx.newAsset({
      ownerId: owner.user.id,
      fileCreatedAt: newer,
      is_nsfw: true,
    });
    const { album: shared } = await ctx.newAlbum({ ownerId: owner.user.id, albumThumbnailAssetId: null }, [
      sensitive.id,
    ]);
    await ctx.newAlbumUser({ albumId: shared.id, userId: member.user.id });

    await sut.updateThumbnails();

    await expect(coverOf(ctx.database, shared.id)).resolves.toBeNull();
  });

  it('takes a sensitive photo as a last resort for a private album', async () => {
    const { ctx, sut } = setup();
    const owner = await ctx.newUser();
    const { asset: sensitive } = await ctx.newAsset({
      ownerId: owner.user.id,
      fileCreatedAt: newer,
      is_nsfw: true,
    });
    const { album: own } = await ctx.newAlbum({ ownerId: owner.user.id, albumThumbnailAssetId: null }, [sensitive.id]);

    await sut.updateThumbnails();

    await expect(coverOf(ctx.database, own.id)).resolves.toBe(sensitive.id);
  });

  it('repairs only the albums holding the given items (FL-1791)', async () => {
    const { ctx, sut } = setup();
    const owner = await ctx.newUser();
    const { asset: cover } = await ctx.newAsset({ ownerId: owner.user.id, fileCreatedAt: newer });
    const { asset: other } = await ctx.newAsset({ ownerId: owner.user.id, fileCreatedAt: older });
    const { asset: elsewhere } = await ctx.newAsset({ ownerId: owner.user.id, fileCreatedAt: older });
    const { album } = await ctx.newAlbum({ ownerId: owner.user.id, albumThumbnailAssetId: cover.id }, [
      cover.id,
      other.id,
    ]);
    const { album: untouched } = await ctx.newAlbum({ ownerId: owner.user.id, albumThumbnailAssetId: null }, [
      elsewhere.id,
    ]);
    await ctx.database
      .updateTable('album')
      .set({ albumThumbnailAssetId: null })
      .where('id', '=', untouched.id)
      .execute();
    await ctx.database.updateTable('asset').set({ deletedAt: new Date() }).where('id', '=', cover.id).execute();

    await expect(sut.updateThumbnails({ assetIds: [] })).resolves.toBe(0);
    await expect(coverOf(ctx.database, album.id)).resolves.toBe(cover.id);

    await sut.updateThumbnails({ assetIds: [cover.id] });

    await expect(coverOf(ctx.database, album.id)).resolves.toBe(other.id);
    // an album that holds none of the items is left for the hourly repair
    await expect(coverOf(ctx.database, untouched.id)).resolves.toBeNull();
  });

  it('weights favorites and 4-5 star ratings above Best Photos and newest, ignoring 3 stars and below', async () => {
    const { ctx, sut } = setup();
    const owner = await ctx.newUser();
    const t1 = new Date('2024-01-01T00:00:00.000Z');
    const t2 = new Date('2024-02-01T00:00:00.000Z');
    const t3 = new Date('2024-03-01T00:00:00.000Z');
    const t4 = new Date('2024-04-01T00:00:00.000Z');
    const t5 = new Date('2024-05-01T00:00:00.000Z');
    const t6 = new Date('2024-06-01T00:00:00.000Z');

    const { asset: threeStar } = await ctx.newAsset({ ownerId: owner.user.id, fileCreatedAt: t1 });
    await ctx.newExif({ assetId: threeStar.id, rating: 3 });
    const { asset: plainNewest } = await ctx.newAsset({ ownerId: owner.user.id, fileCreatedAt: t6 });
    const { album: plainAlbum } = await ctx.newAlbum({ ownerId: owner.user.id, albumThumbnailAssetId: null }, [
      threeStar.id,
      plainNewest.id,
    ]);

    const { asset: bestPhoto } = await ctx.newAsset({ ownerId: owner.user.id, fileCreatedAt: t5 });
    await markBestPhoto(ctx.database, bestPhoto, 0.96);
    const { asset: fourStar } = await ctx.newAsset({ ownerId: owner.user.id, fileCreatedAt: t2 });
    await ctx.newExif({ assetId: fourStar.id, rating: 4 });
    const { album: fourStarAlbum } = await ctx.newAlbum({ ownerId: owner.user.id, albumThumbnailAssetId: null }, [
      bestPhoto.id,
      fourStar.id,
    ]);

    const { asset: fiveStar } = await ctx.newAsset({ ownerId: owner.user.id, fileCreatedAt: t3 });
    await ctx.newExif({ assetId: fiveStar.id, rating: 5 });
    const { album: fiveStarAlbum } = await ctx.newAlbum({ ownerId: owner.user.id, albumThumbnailAssetId: null }, [
      fourStar.id,
      fiveStar.id,
    ]);

    const { asset: favPlain } = await ctx.newAsset({ ownerId: owner.user.id, fileCreatedAt: t1, isFavorite: true });
    const { album: favVsFourAlbum } = await ctx.newAlbum({ ownerId: owner.user.id, albumThumbnailAssetId: null }, [
      fourStar.id,
      favPlain.id,
    ]);

    const { asset: favFour } = await ctx.newAsset({ ownerId: owner.user.id, fileCreatedAt: t4, isFavorite: true });
    await ctx.newExif({ assetId: favFour.id, rating: 4 });
    const { asset: favFive } = await ctx.newAsset({ ownerId: owner.user.id, fileCreatedAt: t1, isFavorite: true });
    await ctx.newExif({ assetId: favFive.id, rating: 5 });
    const { album: topAlbum } = await ctx.newAlbum({ ownerId: owner.user.id, albumThumbnailAssetId: null }, [
      fiveStar.id,
      favPlain.id,
      favFour.id,
      favFive.id,
    ]);

    await sut.updateThumbnails([plainAlbum.id, fourStarAlbum.id, fiveStarAlbum.id, favVsFourAlbum.id, topAlbum.id]);

    // 3 stars does not override newest
    await expect(coverOf(ctx.database, plainAlbum.id)).resolves.toBe(plainNewest.id);
    // 4 stars overrides Best Photo
    await expect(coverOf(ctx.database, fourStarAlbum.id)).resolves.toBe(fourStar.id);
    // 5 stars overrides 4 stars
    await expect(coverOf(ctx.database, fiveStarAlbum.id)).resolves.toBe(fiveStar.id);
    // Favorite overrides 4 stars
    await expect(coverOf(ctx.database, favVsFourAlbum.id)).resolves.toBe(favPlain.id);
    // Favorite + 5 stars beats Favorite + 4 stars, Favorite-only, and 5-star-only
    await expect(coverOf(ctx.database, topAlbum.id)).resolves.toBe(favFive.id);
  });

  it('keeps manually picked nested covers and assigns automatic covers to collections from nested albums', async () => {
    const { ctx, sut } = setup();
    const owner = await ctx.newUser();
    const { asset: nestedOld } = await ctx.newAsset({ ownerId: owner.user.id, fileCreatedAt: older });
    const { asset: nestedFav } = await ctx.newAsset({
      ownerId: owner.user.id,
      fileCreatedAt: newer,
      isFavorite: true,
    });
    const { album: collection } = await ctx.newAlbum({
      ownerId: owner.user.id,
      kind: AlbumKind.Collection,
      albumThumbnailAssetId: null,
    });
    const { album: child } = await ctx.newAlbum(
      { ownerId: owner.user.id, parentId: collection.id, albumThumbnailAssetId: null },
      [nestedOld.id, nestedFav.id],
    );

    await sut.updateThumbnails([child.id]);

    // Updating the child also fills the parent collection via album_closure
    await expect(coverOf(ctx.database, child.id)).resolves.toBe(nestedFav.id);
    await expect(coverOf(ctx.database, collection.id)).resolves.toBe(nestedFav.id);

    // Manually choosing another nested photo as the collection cover is preserved across updateThumbnails
    await ctx.database
      .updateTable('album')
      .set({ albumThumbnailAssetId: nestedOld.id })
      .where('id', '=', collection.id)
      .execute();
    await sut.updateThumbnails([collection.id]);
    await expect(coverOf(ctx.database, collection.id)).resolves.toBe(nestedOld.id);
  });

  it('keeps any Locked cover its album owner owns, prefers unlocked photos by itself, and substitutes for shared viewers (FL-2210)', async () => {
    const { ctx, sut } = setup();
    const owner = await ctx.newUser();
    const member = await ctx.newUser();
    const lockedAssets = await Promise.all(
      Array.from({ length: 5 }, () =>
        ctx.newAsset({ ownerId: owner.user.id, fileCreatedAt: newer, visibility: AssetVisibility.Locked }),
      ),
    );
    const { asset: plain } = await ctx.newAsset({ ownerId: owner.user.id, fileCreatedAt: older });

    // An automatic cover is an unlocked photo while the album is not mostly Locked (4/5 is exactly 80%)
    const { album: at80 } = await ctx.newAlbum({ ownerId: owner.user.id, albumThumbnailAssetId: null }, [
      ...lockedAssets.slice(0, 4).map(({ asset }) => asset.id),
      plain.id,
    ]);
    await sut.updateThumbnails([at80.id]);
    await expect(coverOf(ctx.database, at80.id)).resolves.toBe(plain.id);

    // A Locked photo chosen as the cover stays, whatever else is in the album
    const { asset: chosen } = lockedAssets[0];
    const { album: mostlyPlain } = await ctx.newAlbum({ ownerId: owner.user.id, albumThumbnailAssetId: chosen.id }, [
      chosen.id,
      plain.id,
    ]);
    await sut.updateThumbnails([mostlyPlain.id]);
    await expect(coverOf(ctx.database, mostlyPlain.id)).resolves.toBe(chosen.id);

    // ... but only its owner's: another member's Locked photo is never the cover
    const { asset: foreign } = await ctx.newAsset({ ownerId: member.user.id, visibility: AssetVisibility.Locked });
    const { album: foreignCover } = await ctx.newAlbum({ ownerId: owner.user.id, albumThumbnailAssetId: foreign.id }, [
      foreign.id,
      plain.id,
    ]);
    await sut.updateThumbnails([foreignCover.id]);
    await expect(coverOf(ctx.database, foreignCover.id)).resolves.toBe(plain.id);

    // A mostly Locked album (5/6 = 83.3%) takes a Locked one by itself; shared viewers receive the unlocked substitute
    const { album: over80 } = await ctx.newAlbum({ ownerId: owner.user.id, albumThumbnailAssetId: null }, [
      ...lockedAssets.map(({ asset }) => asset.id),
      plain.id,
    ]);
    await ctx.newAlbumUser({ albumId: over80.id, userId: member.user.id });
    await sut.updateThumbnails([over80.id]);
    const storedCover = await coverOf(ctx.database, over80.id);
    expect(lockedAssets.map(({ asset }) => asset.id)).toContain(storedCover);

    const covers = await sut.getSharedViewerCovers([{ albumId: over80.id, coverId: storedCover! }], {
      viewerUserId: member.user.id,
    });
    expect(covers.get(over80.id)).toBe(plain.id);
  });

  it('covers an album whose closure self-row is missing', async () => {
    const { ctx, sut } = setup();
    const owner = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: owner.user.id });
    const { album } = await ctx.newAlbum({ ownerId: owner.user.id, albumThumbnailAssetId: null }, [asset.id]);
    await ctx.database.updateTable('album').set({ albumThumbnailAssetId: null }).where('id', '=', album.id).execute();
    await ctx.database.deleteFrom('album_closure').where('id_descendant', '=', album.id).execute();

    await sut.updateThumbnails([album.id]);

    await expect(coverOf(ctx.database, album.id)).resolves.toBe(asset.id);
  });

  it("looks for a cover from the album's own items, never by testing every item there is (FL-2195)", async () => {
    const { ctx } = setup();
    const query = ctx.database
      .selectFrom('album')
      .select((eb) => albumNewestCover(eb).as('cover'))
      .where('album.id', '=', newUuid());
    const { rows } = await sql<{ 'QUERY PLAN': string }>`explain ${query}`.execute(ctx.database);
    const plan = rows.map((row) => row['QUERY PLAN']).join('\n');
    expect(plan).toContain('album_asset');
    // "in this album OR nested below it" as a condition on each row: no index can answer it
    expect(plan).not.toMatch(/"albumId" = album\.id\) OR /);
  });

  describe('covers for someone other than the owner (FL-2195)', () => {
    const nest = async () => {
      const { ctx, sut } = setup();
      const { user: owner } = await ctx.newUser();
      const { user: member } = await ctx.newUser();
      const { asset: nested } = await ctx.newAsset({ ownerId: owner.id, fileCreatedAt: newer });
      const { album: collection } = await ctx.newAlbum({ ownerId: owner.id, kind: AlbumKind.Collection });
      const { album: child } = await ctx.newAlbum({ ownerId: owner.id, parentId: collection.id }, [nested.id]);
      await ctx.newAlbumUser({ albumId: collection.id, userId: member.id });
      await sut.updateThumbnails([child.id]);
      // the owner's cover comes from the nested album
      await expect(coverOf(ctx.database, collection.id)).resolves.toBe(nested.id);
      const cover = (scope: SharedViewerCoverScope, coverId = nested.id) =>
        sut.getSharedViewerCovers([{ albumId: collection.id, coverId }], scope).then((map) => map.get(collection.id));
      return { ctx, owner, member, nested, collection, child, cover };
    };

    it('never names a photo from a nested album the viewer cannot open', async () => {
      const { ctx, owner, member, nested, collection, child, cover } = await nest();
      const link = { sharedLinkOwnerId: owner.id, includeSubAlbums: false };

      await expect(cover({ viewerUserId: member.id })).resolves.toBeNull();
      await expect(cover(link)).resolves.toBeNull();
      await expect(cover({ ...link, includeSubAlbums: true })).resolves.toBe(nested.id);

      // a photo of the album itself stands in as soon as there is one
      const { asset: direct } = await ctx.newAsset({ ownerId: owner.id, fileCreatedAt: older });
      await ctx.newAlbumAsset({ albumId: collection.id, assetId: direct.id });
      await expect(cover({ viewerUserId: member.id })).resolves.toBe(direct.id);
      await expect(cover(link)).resolves.toBe(direct.id);

      // and the stored cover is kept for a member who reads the nested album too
      await ctx.newAlbumUser({ albumId: child.id, userId: member.id });
      await expect(cover({ viewerUserId: member.id })).resolves.toBe(nested.id);
    });

    it('never takes a photo from an album a space only lists (a link that shares nothing)', async () => {
      const { ctx, owner, member, nested, child, cover } = await nest();
      const { album: space } = await ctx.newAlbum({ ownerId: owner.id, kind: AlbumKind.Space });
      await ctx.newAlbumUser({ albumId: space.id, userId: member.id });
      await ctx.database
        .insertInto('shared_space_album')
        .values({ albumId: space.id, linkedAlbumId: child.id, linkedById: owner.id, includeSubAlbums: null })
        .execute();

      await expect(cover({ viewerUserId: member.id })).resolves.toBeNull();
      const { asset: locked } = await ctx.newAsset({ ownerId: owner.id, visibility: AssetVisibility.Locked });
      await expect(cover({ viewerUserId: member.id }, locked.id)).resolves.toBeNull();
      await expect(coverOf(ctx.database, child.id)).resolves.toBe(nested.id);
    });
  });

  it('assigns a cover immediately when a smart album adds its first photo', async () => {
    const { ctx } = setup();
    const owner = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: owner.user.id, fileCreatedAt: newer });
    const smartAlbums = new SmartAlbumRepository(ctx.database);
    await smartAlbums.ensureForUser(owner.user.id, [{ kind: 'travel', name: 'Travel' }]);
    const smartAlbumId = await smartAlbums.getSmartAlbumIdForOwnerAndKind(owner.user.id, 'travel');
    expect(smartAlbumId).toBeTruthy();

    await smartAlbums.addAssetToSmartAlbum(smartAlbumId!, asset.id, 'tag');

    const row = await ctx.database
      .selectFrom('smart_album')
      .innerJoin('album', 'album.id', 'smart_album.albumId')
      .select('album.albumThumbnailAssetId')
      .where('smart_album.id', '=', smartAlbumId!)
      .executeTakeFirstOrThrow();
    expect(row.albumThumbnailAssetId).toBe(asset.id);
  });
});
