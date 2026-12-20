import { Kysely } from 'kysely';
import { ReactionType } from 'src/dtos/activity.dto.js';
import { AssetLockReason } from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { ActivityRepository } from 'src/repositories/activity.repository.js';
import { AlbumUserRepository } from 'src/repositories/album-user.repository.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { DB } from 'src/schema/index.js';
import { ActivityService } from 'src/services/activity.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { factory, newUuid } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

let sharedDb: Kysely<DB>;

const createHarness = (database?: Kysely<DB>) => {
  const harness = newMediumService(ActivityService, {
    database: database ?? sharedDb,
    real: [AccessRepository, ActivityRepository, AlbumRepository, AlbumUserRepository, AssetRepository, UserRepository],
    mock: [EventRepository, LoggingRepository],
  });
  // Ensure household reaction notification events resolve cleanly during service execution.
  harness.ctx.getMock(EventRepository).emit.mockResolvedValue();
  return harness;
};

const lockAsset = (ctx: ReturnType<typeof createHarness>['ctx'], assetId: string) =>
  ctx.database.insertInto('asset_lock').values({ assetId, reason: AssetLockReason.Marked, lockedBy: null }).execute();

beforeAll(async () => {
  sharedDb = await getKyselyDB();
});

describe(ActivityService.name, () => {
  describe('getAll', () => {
    it('returns an empty list for an album without reactions', async () => {
      const { sut, ctx } = createHarness();
      const { album, owner } = await ctx.newSharedAlbum();

      await expect(sut.getAll(factory.auth({ user: owner }), { albumId: album.id })).resolves.toEqual([]);
    });

    it('restricts results to the requested album', async () => {
      const { sut, ctx } = createHarness();
      const { album: targetAlbum, owner } = await ctx.newSharedAlbum();
      const ownerAuth = factory.auth({ user: owner });
      const { album: separateAlbum } = await ctx.newAlbum({ ownerId: owner.id });

      const { value: targetReaction } = await sut.create(ownerAuth, {
        albumId: targetAlbum.id,
        type: ReactionType.LIKE,
      });
      await sut.create(ownerAuth, { albumId: separateAlbum.id, type: ReactionType.LIKE });

      await expect(sut.getAll(ownerAuth, { albumId: targetAlbum.id })).resolves.toEqual([targetReaction]);
    });

    it('filters reactions to comments only', async () => {
      const { sut, ctx } = createHarness();
      const { album, owner } = await ctx.newSharedAlbum();
      const ownerAuth = factory.auth({ user: owner });

      const { value: commentReaction } = await sut.create(ownerAuth, {
        albumId: album.id,
        type: ReactionType.COMMENT,
        comment: 'Nice shot',
      });
      await sut.create(ownerAuth, { albumId: album.id, type: ReactionType.LIKE });

      await expect(sut.getAll(ownerAuth, { albumId: album.id, type: ReactionType.COMMENT })).resolves.toEqual([
        commentReaction,
      ]);
    });

    it('filters reactions to likes only', async () => {
      const { sut, ctx } = createHarness();
      const { album, owner } = await ctx.newSharedAlbum();
      const ownerAuth = factory.auth({ user: owner });

      const { value: likeReaction } = await sut.create(ownerAuth, {
        albumId: album.id,
        type: ReactionType.LIKE,
      });
      await sut.create(ownerAuth, { albumId: album.id, type: ReactionType.COMMENT, comment: 'Great angle' });

      await expect(sut.getAll(ownerAuth, { albumId: album.id, type: ReactionType.LIKE })).resolves.toEqual([
        likeReaction,
      ]);
    });

    it('filters reactions by author userId', async () => {
      const { sut, ctx } = createHarness();
      const { album, owner } = await ctx.newSharedAlbum();
      const ownerAuth = factory.auth({ user: owner });
      const { value: ownerLike } = await sut.create(ownerAuth, { albumId: album.id, type: ReactionType.LIKE });

      await expect(sut.getAll(ownerAuth, { albumId: album.id, userId: newUuid() })).resolves.toEqual([]);
      await expect(sut.getAll(ownerAuth, { albumId: album.id, userId: owner.id })).resolves.toEqual([ownerLike]);
    });

    it('filters reactions by target assetId', async () => {
      const { sut, ctx } = createHarness();
      const { album, asset, owner } = await ctx.newSharedAlbum();
      const ownerAuth = factory.auth({ user: owner });

      const { value: assetLike } = await sut.create(ownerAuth, {
        albumId: album.id,
        assetId: asset.id,
        type: ReactionType.LIKE,
      });
      await sut.create(ownerAuth, { albumId: album.id, type: ReactionType.LIKE });

      await expect(sut.getAll(ownerAuth, { albumId: album.id, assetId: asset.id })).resolves.toEqual([assetLike]);
    });

    it('exposes reactions on a locked asset solely to its owner with an elevated session', async () => {
      const { sut, ctx } = createHarness();
      const { album, asset, owner, sharedWith } = await ctx.newSharedAlbum();
      const standardOwnerAuth = factory.auth({ user: owner });

      const { value: albumComment } = await sut.create(standardOwnerAuth, {
        albumId: album.id,
        type: ReactionType.COMMENT,
        comment: 'Lovely trip',
      });
      const { value: assetComment } = await sut.create(standardOwnerAuth, {
        albumId: album.id,
        assetId: asset.id,
        type: ReactionType.COMMENT,
        comment: 'Not for everyone',
      });

      await lockAsset(ctx, asset.id);

      const elevatedGuestAuth = factory.auth({ user: sharedWith, session: { hasElevatedPermission: true } });
      await expect(sut.getAll(elevatedGuestAuth, { albumId: album.id })).resolves.toEqual([albumComment]);
      await expect(sut.getAll(elevatedGuestAuth, { albumId: album.id, assetId: asset.id })).resolves.toEqual([]);
      await expect(sut.getAll(standardOwnerAuth, { albumId: album.id })).resolves.toEqual([albumComment]);

      const elevatedOwnerAuth = factory.auth({ user: owner, session: { hasElevatedPermission: true } });
      const visibleToElevatedOwner = await sut.getAll(elevatedOwnerAuth, { albumId: album.id });
      expect(visibleToElevatedOwner).toHaveLength(2);
      expect(visibleToElevatedOwner).toEqual(expect.arrayContaining([albumComment, assetComment]));

      await expect(sut.getStatistics(elevatedOwnerAuth, { albumId: album.id })).resolves.toEqual({
        comments: 2,
        likes: 0,
      });
      await expect(sut.getStatistics(elevatedGuestAuth, { albumId: album.id })).resolves.toEqual({
        comments: 1,
        likes: 0,
      });
    });

    it('detects an existing like as a duplicate even after the asset is locked', async () => {
      const { sut, ctx } = createHarness();
      const { album, asset, owner } = await ctx.newSharedAlbum();
      const ownerAuth = factory.auth({ user: owner });

      await sut.create(ownerAuth, { albumId: album.id, assetId: asset.id, type: ReactionType.LIKE });
      await lockAsset(ctx, asset.id);

      const repeatLike = await sut.create(ownerAuth, {
        albumId: album.id,
        assetId: asset.id,
        type: ReactionType.LIKE,
      });
      expect(repeatLike.duplicate).toBe(true);
    });
  });

  describe('create', () => {
    it('records a comment at the album level', async () => {
      const { sut, ctx } = createHarness();
      const { album, owner } = await ctx.newSharedAlbum();

      await expect(
        sut.create(factory.auth({ user: owner }), {
          albumId: album.id,
          type: ReactionType.COMMENT,
          comment: 'This is my first comment',
        }),
      ).resolves.toEqual({
        duplicate: false,
        value: {
          id: expect.any(String),
          assetId: null,
          createdAt: expect.any(Date),
          type: ReactionType.COMMENT,
          comment: 'This is my first comment',
          user: expect.objectContaining({ id: owner.id }),
        },
      });
    });

    it('records a like at the album level', async () => {
      const { sut, ctx } = createHarness();
      const { album, owner } = await ctx.newSharedAlbum();

      await expect(
        sut.create(factory.auth({ user: owner }), { albumId: album.id, type: ReactionType.LIKE }),
      ).resolves.toEqual({
        duplicate: false,
        value: {
          id: expect.any(String),
          assetId: null,
          createdAt: expect.any(Date),
          type: ReactionType.LIKE,
          comment: null,
          user: expect.objectContaining({ id: owner.id }),
        },
      });
    });

    it('flags a repeated album like as duplicate and returns the original reaction', async () => {
      const { sut, ctx } = createHarness();
      const { album, owner } = await ctx.newSharedAlbum();
      const ownerAuth = factory.auth({ user: owner });

      const { value: existing } = await sut.create(ownerAuth, { albumId: album.id, type: ReactionType.LIKE });

      await expect(sut.create(ownerAuth, { albumId: album.id, type: ReactionType.LIKE })).resolves.toEqual({
        duplicate: true,
        value: existing,
      });
    });

    it('treats an album-level like as distinct from an asset-level like', async () => {
      const { sut, ctx } = createHarness();
      const { album, asset, owner } = await ctx.newSharedAlbum();
      const ownerAuth = factory.auth({ user: owner });

      const { value: assetLike } = await sut.create(ownerAuth, {
        albumId: album.id,
        assetId: asset.id,
        type: ReactionType.LIKE,
      });
      const albumLike = await sut.create(ownerAuth, { albumId: album.id, type: ReactionType.LIKE });

      expect(albumLike.duplicate).toBe(false);
      expect(albumLike.value.id).not.toEqual(assetLike.id);
    });

    it('records a comment attached to an album asset', async () => {
      const { sut, ctx } = createHarness();
      const { album, asset, owner } = await ctx.newSharedAlbum();

      await expect(
        sut.create(factory.auth({ user: owner }), {
          albumId: album.id,
          assetId: asset.id,
          type: ReactionType.COMMENT,
          comment: 'This is my first comment',
        }),
      ).resolves.toEqual(
        expect.objectContaining({
          duplicate: false,
          value: expect.objectContaining({ assetId: asset.id, comment: 'This is my first comment' }),
        }),
      );
    });

    it('records a like attached to an album asset', async () => {
      const { sut, ctx } = createHarness();
      const { album, asset, owner } = await ctx.newSharedAlbum();

      await expect(
        sut.create(factory.auth({ user: owner }), {
          albumId: album.id,
          assetId: asset.id,
          type: ReactionType.LIKE,
        }),
      ).resolves.toEqual(
        expect.objectContaining({
          duplicate: false,
          value: expect.objectContaining({ assetId: asset.id, type: ReactionType.LIKE, comment: null }),
        }),
      );
    });

    it('flags a repeated asset like as duplicate and returns the original reaction', async () => {
      const { sut, ctx } = createHarness();
      const { album, asset, owner } = await ctx.newSharedAlbum();
      const ownerAuth = factory.auth({ user: owner });

      const { value: existing } = await sut.create(ownerAuth, {
        albumId: album.id,
        assetId: asset.id,
        type: ReactionType.LIKE,
      });

      await expect(
        sut.create(ownerAuth, { albumId: album.id, assetId: asset.id, type: ReactionType.LIKE }),
      ).resolves.toEqual({ duplicate: true, value: existing });
    });

    it('denies reaction creation to users without album access', async () => {
      const { sut, ctx } = createHarness();
      const { album } = await ctx.newSharedAlbum();
      const { user: unauthorized } = await ctx.newUser();

      await expect(
        sut.create(factory.auth({ user: unauthorized }), { albumId: album.id, type: ReactionType.LIKE }),
      ).rejects.toThrow('Not found or no activity.create access');
    });
  });

  describe('delete', () => {
    it('deletes an album comment', async () => {
      const { sut, ctx } = createHarness();
      const { album, owner } = await ctx.newSharedAlbum();
      const ownerAuth = factory.auth({ user: owner });
      const { value: created } = await sut.create(ownerAuth, {
        albumId: album.id,
        type: ReactionType.COMMENT,
        comment: 'This is a test comment',
      });

      await expect(sut.delete(ownerAuth, created.id)).resolves.toBeUndefined();
      await expect(sut.getAll(ownerAuth, { albumId: album.id })).resolves.toEqual([]);
    });

    it('deletes an album like', async () => {
      const { sut, ctx } = createHarness();
      const { album, owner } = await ctx.newSharedAlbum();
      const ownerAuth = factory.auth({ user: owner });
      const { value: created } = await sut.create(ownerAuth, { albumId: album.id, type: ReactionType.LIKE });

      await expect(sut.delete(ownerAuth, created.id)).resolves.toBeUndefined();
      await expect(sut.getAll(ownerAuth, { albumId: album.id })).resolves.toEqual([]);
    });

    it('allows the album owner to delete another member comment', async () => {
      const { sut, ctx } = createHarness();
      const { album, owner, sharedWith } = await ctx.newSharedAlbum();
      const ownerAuth = factory.auth({ user: owner });
      const memberAuth = factory.auth({ user: sharedWith });
      const { value: memberComment } = await sut.create(memberAuth, {
        albumId: album.id,
        type: ReactionType.COMMENT,
        comment: 'This is a test comment',
      });

      await expect(sut.delete(ownerAuth, memberComment.id)).resolves.toBeUndefined();
      await expect(sut.getAll(ownerAuth, { albumId: album.id })).resolves.toEqual([]);
    });

    it('forbids a non-owner from deleting another user comment', async () => {
      const { sut, ctx } = createHarness();
      const { album, owner, sharedWith } = await ctx.newSharedAlbum();
      const ownerAuth = factory.auth({ user: owner });
      const memberAuth = factory.auth({ user: sharedWith });
      const { value: ownerComment } = await sut.create(ownerAuth, {
        albumId: album.id,
        type: ReactionType.COMMENT,
        comment: 'This is a test comment',
      });

      await expect(sut.delete(memberAuth, ownerComment.id)).rejects.toThrow('Not found or no activity.delete access');
      await expect(sut.getAll(ownerAuth, { albumId: album.id })).resolves.toEqual([ownerComment]);
    });

    it('allows a non-owner member to delete their own comment', async () => {
      const { sut, ctx } = createHarness();
      const { album, owner, sharedWith } = await ctx.newSharedAlbum();
      const ownerAuth = factory.auth({ user: owner });
      const memberAuth = factory.auth({ user: sharedWith });
      const { value: memberComment } = await sut.create(memberAuth, {
        albumId: album.id,
        type: ReactionType.COMMENT,
        comment: 'This is a test comment',
      });

      await expect(sut.delete(memberAuth, memberComment.id)).resolves.toBeUndefined();
      await expect(sut.getAll(ownerAuth, { albumId: album.id })).resolves.toEqual([]);
    });

    it('cascades activity removal when the asset is detached from the album', async () => {
      const { sut, ctx } = createHarness();
      const { album, asset, owner } = await ctx.newSharedAlbum();
      const ownerAuth = factory.auth({ user: owner });

      await sut.create(ownerAuth, { albumId: album.id, assetId: asset.id, type: ReactionType.LIKE });
      await ctx.database
        .deleteFrom('album_asset')
        .where('albumId', '=', album.id)
        .where('assetId', '=', asset.id)
        .execute();

      await expect(sut.getAll(ownerAuth, { albumId: album.id })).resolves.toEqual([]);
    });
  });
});
