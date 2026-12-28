import { BadRequestException, ForbiddenException } from '@nestjs/common';
import * as activityDto from 'src/dtos/activity.dto.js';
import { AlbumKind, AlbumUserRole } from 'src/enum.js';
import * as activityServiceMod from 'src/services/activity.service.js';
import * as activityFactoryMod from 'test/factories/activity.factory.js';
import { AlbumFactory } from 'test/factories/album.factory.js';
import * as authFactoryMod from 'test/factories/auth.factory.js';
import { getForActivity, getForAlbum } from 'test/mappers.js';
import * as smallFactoryMod from 'test/small.factory.js';
import { type ServiceMocks, newTestService } from 'test/utils.js';

const { ReactionType } = activityDto;
const { ActivityService } = activityServiceMod;
const { ActivityFactory } = activityFactoryMod;
const { AuthFactory } = authFactoryMod;
const { newUuid, newUuids } = smallFactoryMod;
describe('ActivityService', runActivityServiceSpecs);
function runActivityServiceSpecs() {
  let sut!: InstanceType<typeof ActivityService>;
  let mocks!: ServiceMocks;
  beforeEach(resetActivityMocks);
  function resetActivityMocks() {
    const harness = newTestService(ActivityService);
    sut = harness.sut;
    mocks = harness.mocks;
  }
  describe('delete', runDeleteSpaceSpecs);
  function runDeleteSpaceSpecs() {
    describe('in a shared space (FL-55)', () => {
      it('removes a comment together with its replies', async () => {
        const auth = AuthFactory.create();
        const space = AlbumFactory.from({ kind: AlbumKind.Space })
          .albumUser({ userId: auth.user.id, role: AlbumUserRole.Editor })
          .build();
        const activity = ActivityFactory.create({ albumId: space.id, userId: auth.user.id, comment: 'x' });

        mocks.access.activity.checkOwnerAccess.mockResolvedValue(new Set([activity.id]));
        mocks.activity.getById.mockResolvedValue(getForActivity(activity));
        mocks.album.getById.mockResolvedValue(getForAlbum(space));
        mocks.albumUser.deleteCommentWithReplies.mockResolvedValue([]);

        await sut.delete(auth, activity.id);

        expect(mocks.albumUser.deleteCommentWithReplies).toHaveBeenCalledWith(activity.id);
      });

      it('refuses somebody who has left the space, even for their own old comment', async () => {
        const auth = AuthFactory.create();
        const space = AlbumFactory.from({ kind: AlbumKind.Space }).build();
        const activity = ActivityFactory.create({ albumId: space.id, userId: auth.user.id, comment: 'x' });

        mocks.access.activity.checkOwnerAccess.mockResolvedValue(new Set([activity.id]));
        mocks.activity.getById.mockResolvedValue(getForActivity(activity));
        mocks.album.getById.mockResolvedValue(getForAlbum(space));

        await expect(sut.delete(auth, activity.id)).rejects.toBeInstanceOf(ForbiddenException);
        expect(mocks.albumUser.deleteCommentWithReplies).not.toHaveBeenCalled();
        expect(mocks.albumUser.deleteCommentWithReplies).not.toHaveBeenCalled();
      });
    });
  }

  const ctx = () => ({ service: sut, deps: mocks });
  registerActivityGroup('getAll', buildActivityGetAllCases(ctx));
  registerActivityGroup('locked item handling', buildActivityLockedCases(ctx));
  registerActivityGroup('getStatistics', buildActivityStatsCases(ctx));
  registerActivityGroup('create', buildActivityCreateCases(ctx));
  registerActivityGroup('delete (permissions)', buildActivityDeleteCases(ctx));
}

type ActivityCtx = () => { service: InstanceType<typeof ActivityService>; deps: ServiceMocks };
type SpecEntry = [string, () => unknown];

function registerActivityGroup(title: string, entries: SpecEntry[]) {
  describe(title, registerEntries);
  function registerEntries() {
    for (const [label, fn] of entries) {
      it(label, fn);
    }
  }
}

function grantAlbumRead(deps: ServiceMocks, albumId: string) {
  deps.access.album.checkOwnerAccess.mockResolvedValue(new Set([albumId]));
}

function grantReactionTarget(deps: ServiceMocks, albumId: string, assetId: string) {
  deps.access.activity.checkCreateAccess.mockResolvedValue(new Set([albumId]));
  deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set([assetId]));
  deps.album.getAssetIds.mockResolvedValue(new Set([assetId]));
}

function buildActivityGetAllCases(ctx: ActivityCtx): SpecEntry[] {
  const reactionModes = [
    { label: 'all reaction types', type: undefined, expectedIsLiked: undefined },
    { label: 'likes only', type: ReactionType.LIKE, expectedIsLiked: true },
    { label: 'comments only', type: ReactionType.COMMENT, expectedIsLiked: false },
  ] as const;
  return [
    [
      'instantiates cleanly',
      () => {
        expect(ctx().service).toBeDefined();
      },
    ],
    ...reactionModes.map(({ label, type, expectedIsLiked }): SpecEntry => [
      `queries ${label} for an accessible album`,
      async () => {
        const { service, deps } = ctx();
        const [albumId, assetId, viewerId] = newUuids();
        const principal = AuthFactory.create({ id: viewerId });
        grantAlbumRead(deps, albumId);
        deps.activity.search.mockResolvedValue([]);
        const result = await service.getAll(principal, { albumId, assetId, ...(type ? { type } : {}) });
        expect(result).toEqual([]);
        expect(deps.activity.search).toHaveBeenCalledWith({
          assetId,
          albumId,
          isLiked: expectedIsLiked,
          othersRulesViewerId: viewerId,
        });
      },
    ]),
    [
      'excludes NSFW asset reactions when the caller hides NSFW content',
      async () => {
        const { service, deps } = ctx();
        const [albumId, assetId, viewerId] = newUuids();
        const principal = { ...AuthFactory.create({ id: viewerId }), hideNsfwAssets: true };
        grantAlbumRead(deps, albumId);
        deps.activity.search.mockResolvedValue([]);
        await expect(service.getAll(principal, { albumId, assetId })).resolves.toEqual([]);
        expect(deps.activity.search).toHaveBeenCalledWith({
          assetId,
          albumId,
          isLiked: undefined,
          excludeNsfw: true,
          othersRulesViewerId: viewerId,
        });
      },
    ],
    [
      'passes lockedOwnerId only for elevated sessions',
      async () => {
        const { service, deps } = ctx();
        const [albumId, viewerId] = newUuids();
        grantAlbumRead(deps, albumId);
        deps.activity.search.mockResolvedValue([]);
        const elevatedAuth = AuthFactory.from({ id: viewerId }).session({ hasElevatedPermission: true }).build();
        await service.getAll(elevatedAuth, { albumId });
        expect(deps.activity.search).toHaveBeenCalledWith(
          expect.objectContaining({ albumId, lockedOwnerId: viewerId }),
        );
        deps.activity.search.mockClear();
        const standardAuth = AuthFactory.from({ id: viewerId }).session().build();
        await service.getAll(standardAuth, { albumId });
        expect(deps.activity.search.mock.calls[0][0]).not.toHaveProperty('lockedOwnerId');
      },
    ],
  ];
}

function buildActivityLockedCases(ctx: ActivityCtx): SpecEntry[] {
  return [
    [
      'includes locked counts only for the elevated owner',
      async () => {
        const { service, deps } = ctx();
        const [albumId, viewerId] = newUuids();
        grantAlbumRead(deps, albumId);
        deps.activity.getStatistics.mockResolvedValue({ comments: 0, likes: 0 });
        const elevatedAuth = AuthFactory.from({ id: viewerId }).session({ hasElevatedPermission: true }).build();
        await service.getStatistics(elevatedAuth, { albumId });
        expect(deps.activity.getStatistics).toHaveBeenCalledWith({
          albumId,
          assetId: undefined,
          lockedOwnerId: viewerId,
          revealLockedOwnerId: viewerId,
          othersRulesViewerId: viewerId,
        });
      },
    ],
    [
      'includes locked items during duplicate-like detection for the caller',
      async () => {
        const { service, deps } = ctx();
        const [albumId, assetId, viewerId] = newUuids();
        grantReactionTarget(deps, albumId, assetId);
        deps.activity.search.mockResolvedValue([]);
        deps.activity.create.mockResolvedValue(
          getForActivity(ActivityFactory.create({ userId: viewerId, albumId, assetId, isLiked: true })),
        );
        await service.create(AuthFactory.create({ id: viewerId }), { albumId, assetId, type: ReactionType.LIKE });
        expect(deps.activity.search).toHaveBeenCalledWith(
          expect.objectContaining({ userId: viewerId, assetId, albumId, isLiked: true, includeLocked: true }),
        );
      },
    ],
  ];
}

function buildActivityStatsCases(ctx: ActivityCtx): SpecEntry[] {
  return [
    [
      'returns aggregated comment and like totals',
      async () => {
        const { service, deps } = ctx();
        const [albumId, assetId] = newUuids();
        grantAlbumRead(deps, albumId);
        deps.activity.getStatistics.mockResolvedValue({ comments: 1, likes: 3 });
        await expect(service.getStatistics(AuthFactory.create(), { albumId, assetId })).resolves.toEqual({
          comments: 1,
          likes: 3,
        });
      },
    ],
    [
      'passes excludeNsfw when the caller hides NSFW assets',
      async () => {
        const { service, deps } = ctx();
        const [albumId, assetId] = newUuids();
        const principal = { ...AuthFactory.create(), hideNsfwAssets: true };
        grantAlbumRead(deps, albumId);
        deps.activity.getStatistics.mockResolvedValue({ comments: 0, likes: 0 });
        await expect(service.getStatistics(principal, { albumId, assetId })).resolves.toEqual({
          comments: 0,
          likes: 0,
        });
        expect(deps.activity.getStatistics).toHaveBeenCalledWith({
          albumId,
          assetId,
          excludeNsfw: true,
          othersRulesViewerId: principal.user.id,
        });
      },
    ],
  ];
}

function buildActivityCreateCases(ctx: ActivityCtx): SpecEntry[] {
  return [
    [
      'rejects callers without create access on the album',
      async () => {
        const { service } = ctx();
        const [albumId, assetId] = newUuids();
        await expect(
          service.create(AuthFactory.create(), { albumId, assetId, type: ReactionType.COMMENT, comment: 'hello' }),
        ).rejects.toBeInstanceOf(BadRequestException);
      },
    ],
    [
      'rejects reactions when album activity is disabled even if readable',
      async () => {
        const { service, deps } = ctx();
        const [albumId, assetId] = newUuids();
        const record = ActivityFactory.create({ albumId, assetId });
        grantAlbumRead(deps, albumId);
        deps.activity.create.mockResolvedValue(getForActivity(record));
        await expect(
          service.create(AuthFactory.create(), { albumId, assetId, type: ReactionType.COMMENT, comment: 'hello' }),
        ).rejects.toBeInstanceOf(BadRequestException);
      },
    ],
    [
      'persists a new comment reaction',
      async () => {
        const { service, deps } = ctx();
        const [albumId, assetId, authorId] = newUuids();
        const record = ActivityFactory.create({ albumId, assetId, userId: authorId });
        grantReactionTarget(deps, albumId, assetId);
        deps.activity.create.mockResolvedValue(getForActivity(record));
        await service.create(AuthFactory.create({ id: authorId }), {
          albumId,
          assetId,
          type: ReactionType.COMMENT,
          comment: 'great shot',
        });
        expect(deps.activity.create).toHaveBeenCalledWith({
          userId: authorId,
          albumId,
          assetId,
          comment: 'great shot',
          isLiked: false,
        });
      },
    ],
    [
      'checks hidden-mode asset read access before persisting a comment',
      async () => {
        const { service, deps } = ctx();
        const [albumId, assetId, authorId] = newUuids();
        const record = ActivityFactory.create({ albumId, assetId, userId: authorId });
        const principal = { ...AuthFactory.create({ id: authorId }), hideNsfwAssets: true };
        grantReactionTarget(deps, albumId, assetId);
        deps.activity.create.mockResolvedValue(getForActivity(record));
        await service.create(principal, { albumId, assetId, type: ReactionType.COMMENT, comment: 'visible item' });
        expect(deps.access.asset.checkOwnerAccess).toHaveBeenCalledWith(authorId, new Set([assetId]), undefined, true);
        expect(deps.activity.create).toHaveBeenCalledWith({
          userId: authorId,
          albumId,
          assetId,
          comment: 'visible item',
          isLiked: false,
        });
      },
    ],
    [
      'blocks reactions on assets hidden from the caller',
      async () => {
        const { service, deps } = ctx();
        const [albumId, assetId, authorId] = newUuids();
        const principal = { ...AuthFactory.create({ id: authorId }), hideNsfwAssets: true };
        deps.access.activity.checkCreateAccess.mockResolvedValue(new Set([albumId]));
        deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set());
        deps.album.getAssetIds.mockResolvedValue(new Set([assetId]));
        await expect(
          service.create(principal, { albumId, assetId, type: ReactionType.COMMENT, comment: 'blocked' }),
        ).rejects.toBeInstanceOf(BadRequestException);
        expect(deps.access.asset.checkOwnerAccess).toHaveBeenCalledWith(authorId, new Set([assetId]), undefined, true);
        expect(deps.activity.create).not.toHaveBeenCalled();
      },
    ],
    [
      'blocks reactions targeting an asset outside the album',
      async () => {
        const { service, deps } = ctx();
        const [albumId, assetId, authorId] = newUuids();
        deps.access.activity.checkCreateAccess.mockResolvedValue(new Set([albumId]));
        deps.activity.search.mockResolvedValue([]);
        deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set([assetId]));
        deps.album.getAssetIds.mockResolvedValue(new Set());
        await expect(
          service.create(AuthFactory.create({ id: authorId }), { albumId, assetId, type: ReactionType.LIKE }),
        ).rejects.toThrow('Asset is not in the album');
        expect(deps.album.getAssetIds).toHaveBeenCalledWith(albumId, [assetId]);
        expect(deps.activity.create).not.toHaveBeenCalled();
      },
    ],
    [
      'persists a new like when none exists yet',
      async () => {
        const { service, deps } = ctx();
        const [albumId, assetId, authorId] = newUuids();
        const record = ActivityFactory.create({ userId: authorId, albumId, assetId, isLiked: true });
        grantReactionTarget(deps, albumId, assetId);
        deps.activity.search.mockResolvedValue([]);
        deps.activity.create.mockResolvedValue(getForActivity(record));
        await service.create(AuthFactory.create({ id: authorId }), { albumId, assetId, type: ReactionType.LIKE });
        expect(deps.activity.create).toHaveBeenCalledWith({ userId: authorId, albumId, assetId, isLiked: true });
      },
    ],
    [
      'returns the existing like without inserting a duplicate',
      async () => {
        const { service, deps } = ctx();
        const [albumId, assetId] = newUuids();
        const existing = ActivityFactory.create({ albumId, assetId, isLiked: true });
        grantAlbumRead(deps, albumId);
        grantReactionTarget(deps, albumId, assetId);
        deps.activity.search.mockResolvedValue([getForActivity(existing)]);
        await service.create(AuthFactory.create(), { albumId, assetId, type: ReactionType.LIKE });
        expect(deps.activity.create).not.toHaveBeenCalled();
      },
    ],
  ];
}

function buildActivityDeleteCases(ctx: ActivityCtx): SpecEntry[] {
  const owners = [
    {
      role: 'activity owner',
      grant: (deps: ServiceMocks, id: string) => deps.access.activity.checkOwnerAccess.mockResolvedValue(new Set([id])),
    },
    {
      role: 'album owner',
      grant: (deps: ServiceMocks, id: string) =>
        deps.access.activity.checkAlbumOwnerAccess.mockResolvedValue(new Set([id])),
    },
  ];
  return [
    [
      'rejects deletion when caller lacks activity or album ownership',
      async () => {
        const { service, deps } = ctx();
        await expect(service.delete(AuthFactory.create(), newUuid())).rejects.toBeInstanceOf(BadRequestException);
        expect(deps.albumUser.deleteCommentWithReplies).not.toHaveBeenCalled();
      },
    ],
    ...owners.map(({ role, grant }): SpecEntry => [
      `allows the ${role} to remove a comment`,
      async () => {
        const { service, deps } = ctx();
        const record = ActivityFactory.create();
        grant(deps, record.id);
        deps.activity.getById.mockResolvedValue(getForActivity(record));
        deps.albumUser.deleteCommentWithReplies.mockResolvedValue([record.id]);
        await service.delete(AuthFactory.create(), record.id);
        expect(deps.albumUser.deleteCommentWithReplies).toHaveBeenCalledWith(record.id);
      },
    ]),
  ];
}
