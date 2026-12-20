import { Kysely } from 'kysely';
import { AssetLockReason, AssetVisibility } from 'src/enum.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { releaseLockedCoverReferences } from 'src/utils/cover-references.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

/**
 * Owner decision, December 19, 2026 (FL-2210, replaces FL-53 and the 80% rule of FL-2186): any Locked photo may
 * be the cover of its owner's album, where only they see it, when unlocked. Locking a cover keeps it there; every
 * other album that uses it falls back, in the same transaction, to its automatic cover or to none.
 */

let defaultDatabase: Kysely<DB>;

const setup = (db?: Kysely<DB>) => {
  const { ctx } = newMediumService(BaseService, {
    database: db || defaultDatabase,
    real: [],
    mock: [LoggingRepository],
  });
  return { ctx, sut: ctx.get(AssetRepository) };
};

beforeAll(async () => {
  defaultDatabase = await getKyselyDB();
});

const older = new Date('2024-01-01T00:00:00.000Z');
const newer = new Date('2024-06-01T00:00:00.000Z');

/**
 * A cover photo used by two albums: its owner's own album, which has an older photo to fall back to
 * and a newer Locked one it must skip, and another person's album where it is the only member.
 */
const seed = async ({ ctx }: ReturnType<typeof setup>) => {
  const { user: owner } = await ctx.newUser();
  const { user: other } = await ctx.newUser();
  const { asset: cover } = await ctx.newAsset({ ownerId: owner.id, fileCreatedAt: newer });
  const { asset: fallback } = await ctx.newAsset({ ownerId: owner.id, fileCreatedAt: older });
  const { asset: alreadyLocked } = await ctx.newAsset({
    ownerId: owner.id,
    fileCreatedAt: new Date('2025-01-01T00:00:00.000Z'),
    visibility: AssetVisibility.Locked,
  });
  const { album: ownAlbum } = await ctx.newAlbum({ ownerId: owner.id, albumThumbnailAssetId: cover.id }, [
    cover.id,
    fallback.id,
    alreadyLocked.id,
  ]);
  const { album: otherAlbum } = await ctx.newAlbum({ ownerId: other.id, albumThumbnailAssetId: cover.id }, [cover.id]);
  return { owner, cover, fallback, alreadyLocked, ownAlbum, otherAlbum };
};

const coverOf = (db: Kysely<DB>, albumId: string) =>
  db
    .selectFrom('album')
    .select('albumThumbnailAssetId')
    .where('id', '=', albumId)
    .executeTakeFirstOrThrow()
    .then(({ albumThumbnailAssetId }) => albumThumbnailAssetId);

describe('Locked album covers (FL-53)', () => {
  it('applies the unlocked album filter before the assistant result limit', async () => {
    const { ctx } = setup();
    const { user } = await ctx.newUser();
    const { album: readable } = await ctx.newAlbum({ ownerId: user.id, sortOrder: 2 });
    const { album: locked } = await ctx.newAlbum({ ownerId: user.id, sortOrder: 1, isLocked: true });
    const albums = new AlbumRepository(ctx.database);

    expect(await albums.getAll(user.id, { take: 1 })).toMatchObject([{ id: locked.id }]);
    expect(await albums.getAll(user.id, { take: 1, excludeLocked: true })).toMatchObject([{ id: readable.id }]);
  });

  describe(AssetRepository.prototype.update.name, () => {
    it("keeps a cover that becomes Locked on its owner's album and removes it from everyone else's", async () => {
      const context = setup();
      const { ctx, sut } = context;
      const { cover, ownAlbum, otherAlbum } = await seed(context);

      // `locked` is a lock record (FL-34): the stored visibility stays as it was
      await expect(sut.update({ id: cover.id, visibility: AssetVisibility.Locked })).resolves.toEqual(
        expect.objectContaining({ id: cover.id, visibility: AssetVisibility.Timeline }),
      );

      await expect(coverOf(ctx.database, ownAlbum.id)).resolves.toBe(cover.id);
      await expect(coverOf(ctx.database, otherAlbum.id)).resolves.toBeNull();
    });

    it('keeps the cover for any other visibility change', async () => {
      const context = setup();
      const { ctx, sut } = context;
      const { cover, ownAlbum, otherAlbum } = await seed(context);

      await sut.update({ id: cover.id, visibility: AssetVisibility.Archive });
      await sut.update({ id: cover.id, isFavorite: true });

      await expect(coverOf(ctx.database, ownAlbum.id)).resolves.toBe(cover.id);
      await expect(coverOf(ctx.database, otherAlbum.id)).resolves.toBe(cover.id);
    });

    it('joins the transaction it is bound to, so a rollback keeps both the visibility and the cover', async () => {
      const context = setup();
      const { ctx } = context;
      const { cover, otherAlbum } = await seed(context);

      await expect(
        ctx.database.transaction().execute(async (tx) => {
          await new AssetRepository(tx).update({ id: cover.id, visibility: AssetVisibility.Locked });
          await expect(coverOf(tx, otherAlbum.id)).resolves.toBeNull();
          throw new Error('rollback');
        }),
      ).rejects.toThrow('rollback');

      await expect(coverOf(ctx.database, otherAlbum.id)).resolves.toBe(cover.id);
      await expect(
        ctx.database.selectFrom('asset').select('visibility').where('id', '=', cover.id).executeTakeFirstOrThrow(),
      ).resolves.toEqual({ visibility: AssetVisibility.Timeline });
    });
  });

  describe(AssetRepository.prototype.updateAll.name, () => {
    it("keeps covers locked in a bulk update on their owner's albums and removes them from everyone else's", async () => {
      const context = setup();
      const { ctx, sut } = context;
      const { cover, fallback, ownAlbum, otherAlbum } = await seed(context);
      const { asset: unrelated } = await ctx.newAsset({ ownerId: fallback.ownerId });

      await sut.updateAll([cover.id, unrelated.id], { visibility: AssetVisibility.Locked });

      await expect(coverOf(ctx.database, ownAlbum.id)).resolves.toBe(cover.id);
      await expect(coverOf(ctx.database, otherAlbum.id)).resolves.toBeNull();
    });

    it('moves a cover that follows the newest item on to the newest unlocked one', async () => {
      const context = setup();
      const { ctx, sut } = context;
      const { cover, fallback, ownAlbum } = await seed(context);
      await new AlbumRepository(ctx.database).setCoverFollowsNewest(ownAlbum.id, true);
      await expect(coverOf(ctx.database, ownAlbum.id)).resolves.toBe(cover.id);

      await sut.updateAll([cover.id], { visibility: AssetVisibility.Locked });

      await expect(coverOf(ctx.database, ownAlbum.id)).resolves.toBe(fallback.id);
    });

    it('moves a cover that follows the newest item back when that item is unlocked', async () => {
      const context = setup();
      const { ctx, sut } = context;
      const { cover, ownAlbum } = await seed(context);
      await new AlbumRepository(ctx.database).setCoverFollowsNewest(ownAlbum.id, true);
      await sut.updateAll([cover.id], { visibility: AssetVisibility.Locked });

      await sut.unlock([cover.id]);

      await expect(coverOf(ctx.database, ownAlbum.id)).resolves.toBe(cover.id);
    });

    it('keeps the cover when it is unlocked again', async () => {
      const context = setup();
      const { ctx, sut } = context;
      const { cover, ownAlbum } = await seed(context);

      await sut.updateAll([cover.id], { visibility: AssetVisibility.Locked });
      await sut.unlock([cover.id]);

      await expect(coverOf(ctx.database, ownAlbum.id)).resolves.toBe(cover.id);
    });

    it('keeps the cover for any other bulk change', async () => {
      const context = setup();
      const { ctx, sut } = context;
      const { cover, ownAlbum } = await seed(context);

      await sut.updateAll([cover.id], { visibility: AssetVisibility.Archive, isFavorite: true });

      await expect(coverOf(ctx.database, ownAlbum.id)).resolves.toBe(cover.id);
    });
  });

  describe('canonical locked-cover cleanup', () => {
    it('clears a saved Locked cover only from albums its owner does not own', async () => {
      const context = setup();
      const { ctx } = context;
      const { cover, alreadyLocked, ownAlbum, otherAlbum } = await seed(context);
      const { asset: plain } = await ctx.newAsset({ ownerId: cover.ownerId });
      const { album: untouched } = await ctx.newAlbum({ ownerId: cover.ownerId, albumThumbnailAssetId: plain.id }, [
        plain.id,
      ]);
      // Seed the canonical lock without the writer's cover release, leaving stale references for
      // this repair to find. The newer photo already has its own canonical lock from the fixture.
      await ctx.database
        .insertInto('asset_lock')
        .values({ assetId: cover.id, reason: AssetLockReason.Marked, lockedBy: null })
        .execute();
      await expect(
        ctx.database
          .selectFrom('asset_lock')
          .select('assetId')
          .where('assetId', 'in', [cover.id, alreadyLocked.id])
          .execute(),
      ).resolves.toHaveLength(2);
      await expect(coverOf(ctx.database, ownAlbum.id)).resolves.toBe(cover.id);

      await releaseLockedCoverReferences(ctx.database, [cover.id, alreadyLocked.id]);

      await expect(coverOf(ctx.database, ownAlbum.id)).resolves.toBe(cover.id);
      await expect(coverOf(ctx.database, otherAlbum.id)).resolves.toBeNull();
      await expect(coverOf(ctx.database, untouched.id)).resolves.toBe(plain.id);
    });
  });
});
