import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Kysely } from 'kysely';
import { BulkIdErrorReason } from 'src/dtos/asset-ids.response.dto.js';
import {
  AssetLockReason,
  AssetVisibility,
  ClassificationMatchDecision,
  ClassificationRuleAction,
  JobStatus,
  SyncEntityType,
  SyncRequestType,
  UserMetadataKey,
} from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { ClassificationRepository } from 'src/repositories/classification.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { AssetOriginField, PartnerOriginRepository } from 'src/repositories/partner-origin.repository.js';
import { SearchRepository } from 'src/repositories/search.repository.js';
import { SessionRepository } from 'src/repositories/session.repository.js';
import { TagRepository } from 'src/repositories/tag.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { DB } from 'src/schema/index.js';
import { TagService } from 'src/services/tag.service.js';
import { asDateTimeString } from 'src/utils/date.js';
import { getPreferences } from 'src/utils/preferences.js';
import { upsertTags } from 'src/utils/tag.js';
import { SyncTestContext, newMediumService } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

let sharedDb: Kysely<DB>;

const createTagHarness = (database?: Kysely<DB>) =>
  newMediumService(TagService, {
    database: database ?? sharedDb,
    real: [
      AccessRepository,
      AssetRepository,
      DatabaseRepository,
      SearchRepository,
      SessionRepository,
      TagRepository,
      UserRepository,
    ],
    mock: [EventRepository, LoggingRepository],
  });

type TagTestContext = ReturnType<typeof createTagHarness>['ctx'];

const ZERO_UUID = '00000000-0000-4000-8000-000000000000';

const buildCapturedTimestamps = (isoTimestamp: string) => {
  const timestamp = new Date(isoTimestamp);
  return { localDateTime: timestamp, fileCreatedAt: timestamp };
};

const buildSuppressedAuth = (userId: string, suppressedTagIds: string[]) => ({
  ...factory.auth({ user: { id: userId } }),
  hideNsfwAssets: true,
  hiddenContent: {
    userId,
    includeNsfw: false,
    tagIds: suppressedTagIds,
    personIds: [],
    petIds: [],
    scope: 'owned' as const,
  },
});

const buildUnlockedAuth = (userId: string) => ({
  ...factory.auth({ user: { id: userId } }),
  session: { id: 'session-1', hasElevatedPermission: true },
});

const fetchTagClosureEdges = async (ctx: TagTestContext, descendantIds: string[]) => {
  const rows = await ctx.database
    .selectFrom('tag_closure')
    .select(['id_ancestor', 'id_descendant'])
    .where('id_descendant', 'in', descendantIds)
    .execute();
  return rows.map(({ id_ancestor, id_descendant }) => `${id_ancestor}>${id_descendant}`).toSorted();
};

const provisionForeignTag = async (ctx: TagTestContext) => {
  const { user: owner } = await ctx.newUser();
  const { user: outsider } = await ctx.newUser();
  const [tag] = await upsertTags(ctx.get(TagRepository), { userId: owner.id, tags: ['tag-1'] });
  return {
    tag,
    ownerAuth: factory.auth({ user: owner }),
    outsiderAuth: factory.auth({ user: outsider }),
  };
};

const provisionOwner = async (ctx: TagTestContext) => {
  ctx.getMock(EventRepository).emit.mockResolvedValue();
  const { user } = await ctx.newUser();
  return { user, auth: factory.auth({ user }) };
};

const provisionOrderedTags = async (ctx: TagTestContext, userId: string, paths: string[]) => {
  const repo = ctx.get(TagRepository);
  await upsertTags(repo, { userId, tags: paths });
  const resolved = [];
  for (const path of paths) {
    resolved.push((await repo.getByValue(userId, path))!);
  }
  return resolved;
};

const provisionAssets = async (ctx: TagTestContext, ownerId: string, count: number) => {
  const assetIds: string[] = [];
  for (let i = 0; i < count; i++) {
    const { asset } = await ctx.newAsset({ ownerId });
    assetIds.push(asset.id);
  }
  return assetIds;
};

const fetchAccountTags = (ctx: TagTestContext, userId: string) =>
  ctx.database
    .selectFrom('tag')
    .select(['id', 'value', 'parentId'])
    .where('userId', '=', userId)
    .orderBy('value')
    .execute();

const fetchTaggedAssetIds = async (ctx: TagTestContext, tagId: string) => {
  const rows = await ctx.database.selectFrom('tag_asset').select('assetId').where('tagId', '=', tagId).execute();
  return rows.map(({ assetId }) => assetId).toSorted();
};

const fetchAssetExifTags = (ctx: TagTestContext, assetId: string) =>
  ctx.database
    .selectFrom('asset_exif')
    .select(['tags', 'lockedProperties'])
    .where('assetId', '=', assetId)
    .executeTakeFirst();

const fetchAuditedTagIds = async (ctx: TagTestContext, tagIds: string[]) => {
  const rows = await ctx.database.selectFrom('tag_audit').select('tagId').where('tagId', 'in', tagIds).execute();
  return rows.map(({ tagId }) => tagId).toSorted();
};

const fetchAuditedTagAssetIds = async (ctx: TagTestContext, tagId: string) => {
  const rows = await ctx.database.selectFrom('tag_asset_audit').select('assetId').where('tagId', '=', tagId).execute();
  return rows.map(({ assetId }) => assetId).toSorted();
};

const captureAccountState = async (ctx: TagTestContext, userId: string) => {
  const tags = await ctx.database
    .selectFrom('tag')
    .select(['id', 'value', 'parentId', 'color', 'updateId'])
    .where('userId', '=', userId)
    .orderBy('id')
    .execute();
  const tagIds = tags.map(({ id }) => id);
  const links = await ctx.database
    .selectFrom('tag_asset')
    .select(['tagId', 'assetId', 'updateId'])
    .where('tagId', 'in', tagIds)
    .orderBy('tagId')
    .orderBy('assetId')
    .execute();
  const exif = await ctx.database
    .selectFrom('asset_exif')
    .innerJoin('asset', 'asset.id', 'asset_exif.assetId')
    .select(['asset_exif.assetId', 'asset_exif.tags'])
    .where('asset.ownerId', '=', userId)
    .orderBy('asset_exif.assetId')
    .execute();
  const metadata = await ctx.get(UserRepository).getMetadata(userId);

  return {
    tags,
    links,
    closure: await fetchTagClosureEdges(ctx, tagIds),
    auditedTags: await fetchAuditedTagIds(ctx, tagIds),
    exif,
    metadata,
  };
};

const writeUserPreferences = (ctx: TagTestContext, userId: string, value: object) =>
  ctx.get(UserRepository).upsertMetadata(userId, { key: UserMetadataKey.Preferences, value });

const readUserPreferences = async (ctx: TagTestContext, userId: string) =>
  getPreferences(await ctx.get(UserRepository).getMetadata(userId));

const collectEmittedEvents = (ctx: TagTestContext) =>
  ctx.getMock(EventRepository).emit.mock.calls.map(([eventName, payload]) => [eventName, payload]);

const insertAssetLock = async (
  ctx: TagTestContext,
  assetId: string,
  reason: AssetLockReason = AssetLockReason.Marked,
) => {
  await ctx.database.insertInto('asset_lock').values({ assetId, reason, lockedBy: null }).execute();
};

beforeAll(async () => {
  sharedDb = await getKyselyDB();
});

describe(TagService.name, () => {
  describe('partner copy override rollback', () => {
    it.each(['rename', 'merge', 'delete'] as const)(
      'aborts tag %s on a partner-copied asset when override recording fails',
      async (operation) => {
        const { sut, ctx } = createTagHarness();
        const { user: sharer } = await ctx.newUser();
        const { user: recipient } = await ctx.newUser();
        const { asset: sourceAsset } = await ctx.newAsset({ ownerId: sharer.id });
        const { asset: copiedAsset } = await ctx.newAsset({
          ownerId: recipient.id,
          checksum: sourceAsset.checksum,
          originalPath: sourceAsset.originalPath,
        });

        const originRepo = ctx.get(PartnerOriginRepository);
        await originRepo.createAssetOrigin({
          id: copiedAsset.id,
          sourceId: sourceAsset.id,
          ownerId: recipient.id,
          rootOwnerId: sharer.id,
          partnerSharedById: sharer.id,
        });

        const [sourceTag, destinationTag] = await upsertTags(ctx.get(TagRepository), {
          userId: recipient.id,
          tags: ['Choice', 'Target'],
        });
        await ctx.newTagAsset({ tagIds: [sourceTag.id], assetIds: [copiedAsset.id] });
        await ctx.newExif({ assetId: copiedAsset.id, tags: ['Choice'] });

        const tagsBefore = await sharedDb
          .selectFrom('tag')
          .select(['id', 'value', 'parentId'])
          .where('userId', '=', recipient.id)
          .orderBy('id')
          .execute();

        const overrideSpy = vi
          .spyOn(originRepo, 'markOverridden')
          .mockRejectedValueOnce(new Error('override unavailable'));
        ctx.getMock(EventRepository).emit.mockClear();

        const recipientAuth = factory.auth({ user: recipient });
        try {
          const mutation =
            operation === 'rename'
              ? sut.update(recipientAuth, sourceTag.id, { name: 'Recipient choice' })
              : operation === 'merge'
                ? sut.merge(recipientAuth, sourceTag.id, { targetId: destinationTag.id })
                : sut.remove(recipientAuth, sourceTag.id);
          await expect(mutation).rejects.toThrow('override unavailable');
        } finally {
          overrideSpy.mockRestore();
        }

        const tagsAfter = await sharedDb
          .selectFrom('tag')
          .select(['id', 'value', 'parentId'])
          .where('userId', '=', recipient.id)
          .orderBy('id')
          .execute();
        expect(tagsAfter).toEqual(tagsBefore);

        const remainingLinks = await sharedDb
          .selectFrom('tag_asset')
          .select('tagId')
          .where('assetId', '=', copiedAsset.id)
          .execute();
        expect(remainingLinks).toEqual([{ tagId: sourceTag.id }]);

        const exifRow = await sharedDb
          .selectFrom('asset_exif')
          .select('tags')
          .where('assetId', '=', copiedAsset.id)
          .executeTakeFirstOrThrow();
        expect(exifRow.tags).toEqual(['Choice']);

        const originRecord = await originRepo.getOrigin('asset', copiedAsset.id);
        expect(originRecord?.overriddenFields).not.toContain(AssetOriginField.Tags);
        expect(ctx.getMock(EventRepository).emit).not.toHaveBeenCalled();
      },
    );
  });

  describe('retrieval (get / getAll)', () => {
    it('denies reading a tag owned by a different user', async () => {
      const { sut, ctx } = createTagHarness();
      const { tag, outsiderAuth } = await provisionForeignTag(ctx);

      await expect(sut.get(outsiderAuth, tag.id)).rejects.toThrow('Tag not found');
    });

    it('hides suppressed tags and their descendants while the session is locked', async () => {
      const { sut, ctx } = createTagHarness();
      const { user } = await ctx.newUser();
      const created = await upsertTags(ctx.get(TagRepository), {
        userId: user.id,
        tags: ['private/nested', 'public'],
      });
      const lookup = new Map(created.map((item) => [item.value, item]));
      const suppressedRoot = (await ctx.get(TagRepository).getByValue(user.id, 'private'))!;
      const locked = buildSuppressedAuth(user.id, [suppressedRoot.id]);

      await expect(sut.get(locked, suppressedRoot.id)).rejects.toThrow('Tag not found');
      await expect(sut.get(locked, lookup.get('private/nested')!.id)).rejects.toThrow('Tag not found');
      await expect(sut.get(locked, lookup.get('public')!.id)).resolves.toEqual(
        expect.objectContaining({ value: 'public' }),
      );
      await expect(sut.getAll(locked)).resolves.toEqual([expect.objectContaining({ value: 'public' })]);
    });

    it('exposes suppressed tags once the session is unlocked', async () => {
      const { sut, ctx } = createTagHarness();
      const { user } = await ctx.newUser();
      const [suppressedTag] = await upsertTags(ctx.get(TagRepository), { userId: user.id, tags: ['private'] });
      const { hiddenContent, ...baseSession } = buildSuppressedAuth(user.id, [suppressedTag.id]);
      const unlockedSession = {
        ...baseSession,
        hideNsfwAssets: undefined,
        suppressedContent: hiddenContent,
      };

      await expect(sut.get(unlockedSession, suppressedTag.id)).resolves.toEqual(
        expect.objectContaining({ id: suppressedTag.id }),
      );
      await expect(sut.getAll(unlockedSession)).resolves.toEqual([expect.objectContaining({ id: suppressedTag.id })]);
    });
  });

  describe('update and reparenting', () => {
    it('rejects updating a tag belonging to another account', async () => {
      const { sut, ctx } = createTagHarness();
      const { tag, outsiderAuth } = await provisionForeignTag(ctx);

      await expect(sut.update(outsiderAuth, tag.id, { color: '#000000' })).rejects.toThrow('Tag not found');
    });

    it('rejects updating a suppressed tag while locked and leaves its fields intact', async () => {
      const { sut, ctx } = createTagHarness();
      const { user } = await ctx.newUser();
      const [suppressedTag] = await upsertTags(ctx.get(TagRepository), { userId: user.id, tags: ['private'] });

      await expect(
        sut.update(buildSuppressedAuth(user.id, [suppressedTag.id]), suppressedTag.id, { color: '#000000' }),
      ).rejects.toThrow('Tag not found');
      await expect(ctx.get(TagRepository).get(suppressedTag.id)).resolves.toEqual(
        expect.objectContaining({ color: null }),
      );
    });

    describe('hierarchy moves (FL-46)', () => {
      const provisionHierarchy = async (ctx: TagTestContext) => {
        const { user } = await ctx.newUser();
        const repo = ctx.get(TagRepository);
        const [nodeA, nodeB, nodeC, nodeD] = await upsertTags(repo, {
          userId: user.id,
          tags: ['A', 'A/B', 'A/B/C', 'A/B/C/D'],
        });
        const [nodeX] = await upsertTags(repo, { userId: user.id, tags: ['X'] });
        return { auth: factory.auth({ user }), nodeA, nodeB, nodeC, nodeD, nodeX };
      };

      it('promotes a subtree to the root level and rebuilds closure edges', async () => {
        const { sut, ctx } = createTagHarness();
        const { auth, nodeA, nodeB, nodeC, nodeD } = await provisionHierarchy(ctx);

        const promoted = await sut.update(auth, nodeC.id, { parentId: null });
        expect(promoted).toEqual(expect.objectContaining({ id: nodeC.id, value: 'C', name: 'C', parentId: undefined }));

        const repo = ctx.get(TagRepository);
        await expect(repo.get(nodeD.id)).resolves.toEqual(
          expect.objectContaining({ value: 'C/D', parentId: nodeC.id }),
        );
        await expect(repo.get(nodeB.id)).resolves.toEqual(expect.objectContaining({ value: 'A/B' }));
        await expect(fetchTagClosureEdges(ctx, [nodeC.id, nodeD.id])).resolves.toEqual(
          [`${nodeC.id}>${nodeC.id}`, `${nodeC.id}>${nodeD.id}`, `${nodeD.id}>${nodeD.id}`].toSorted(),
        );
        await expect(fetchTagClosureEdges(ctx, [nodeA.id, nodeB.id])).resolves.toEqual(
          [`${nodeA.id}>${nodeA.id}`, `${nodeA.id}>${nodeB.id}`, `${nodeB.id}>${nodeB.id}`].toSorted(),
        );
      });

      it('reparents and renames a subtree under a new parent', async () => {
        const { sut, ctx } = createTagHarness();
        const { auth, nodeB, nodeC, nodeD, nodeX } = await provisionHierarchy(ctx);

        await expect(sut.update(auth, nodeB.id, { parentId: nodeX.id, name: 'Bee' })).resolves.toEqual(
          expect.objectContaining({ value: 'X/Bee', parentId: nodeX.id }),
        );
        await expect(ctx.get(TagRepository).get(nodeD.id)).resolves.toEqual(
          expect.objectContaining({ value: 'X/Bee/C/D' }),
        );
        await expect(fetchTagClosureEdges(ctx, [nodeD.id])).resolves.toEqual(
          [
            `${nodeX.id}>${nodeD.id}`,
            `${nodeB.id}>${nodeD.id}`,
            `${nodeC.id}>${nodeD.id}`,
            `${nodeD.id}>${nodeD.id}`,
          ].toSorted(),
        );
      });

      it('forbids reparenting a tag beneath itself or any descendant', async () => {
        const { sut, ctx } = createTagHarness();
        const { auth, nodeB, nodeD } = await provisionHierarchy(ctx);

        await expect(sut.update(auth, nodeB.id, { parentId: nodeB.id })).rejects.toThrow(
          'cannot be moved under itself',
        );
        await expect(sut.update(auth, nodeB.id, { parentId: nodeD.id })).rejects.toThrow(
          'cannot be moved under itself',
        );
        await expect(ctx.get(TagRepository).get(nodeB.id)).resolves.toEqual(expect.objectContaining({ value: 'A/B' }));
      });

      it('rejects moves and renames that collide with an existing tag path', async () => {
        const { sut, ctx } = createTagHarness();
        const { auth, nodeD, nodeX } = await provisionHierarchy(ctx);
        await upsertTags(ctx.get(TagRepository), { userId: auth.user.id, tags: ['D'] });

        await expect(sut.update(auth, nodeD.id, { parentId: null })).rejects.toThrow('already exists');
        await expect(sut.update(auth, nodeX.id, { name: 'D' })).rejects.toThrow('already exists');
      });

      it('serializes opposing concurrent reparent moves so only one succeeds without cycles', async () => {
        const { sut, ctx } = createTagHarness();
        const { user } = await ctx.newUser();
        const auth = factory.auth({ user });
        const [first, second] = await upsertTags(ctx.get(TagRepository), { userId: user.id, tags: ['A', 'B'] });

        const outcomes = await Promise.allSettled([
          sut.update(auth, first.id, { parentId: second.id }),
          sut.update(auth, second.id, { parentId: first.id }),
        ]);

        expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
        const failure = outcomes.find((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected');
        expect(failure?.reason).toBeInstanceOf(BadRequestException);

        const storedPaths = await ctx.database
          .selectFrom('tag')
          .select('value')
          .where('id', 'in', [first.id, second.id])
          .execute()
          .then((rows) => rows.map(({ value }) => value).toSorted());
        expect([
          ['A', 'A/B'],
          ['B', 'B/A'],
        ]).toContainEqual(storedPaths);
      });

      it('returns BadRequestException when concurrent renames target the same path', async () => {
        const { sut, ctx } = createTagHarness();
        const { user } = await ctx.newUser();
        const auth = factory.auth({ user });
        const [first, second] = await upsertTags(ctx.get(TagRepository), { userId: user.id, tags: ['A', 'B'] });

        const outcomes = await Promise.allSettled([
          sut.update(auth, first.id, { name: 'C' }),
          sut.update(auth, second.id, { name: 'C' }),
        ]);

        expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
        const failure = outcomes.find((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected');
        expect(failure?.reason).toBeInstanceOf(BadRequestException);
      });

      it('rejects reparenting under a tag owned by another user', async () => {
        const { sut, ctx } = createTagHarness();
        const { auth, nodeC } = await provisionHierarchy(ctx);
        const { tag: foreignTag } = await provisionForeignTag(ctx);

        await expect(sut.update(auth, nodeC.id, { parentId: foreignTag.id })).rejects.toThrow('Tag not found');
        await expect(ctx.get(TagRepository).get(nodeC.id)).resolves.toEqual(
          expect.objectContaining({ value: 'A/B/C' }),
        );
      });
    });
  });

  describe('remove', () => {
    it('prevents deleting another user’s tag and leaves it accessible to its owner', async () => {
      const { sut, ctx } = createTagHarness();
      const { tag, ownerAuth, outsiderAuth } = await provisionForeignTag(ctx);

      await expect(sut.remove(outsiderAuth, tag.id)).rejects.toThrow('Tag not found');
      await expect(sut.get(ownerAuth, tag.id)).resolves.toEqual(expect.objectContaining({ id: tag.id }));
    });
  });

  describe('merge', () => {
    it('transfers all tagged assets across visibilities without duplicates and deletes the source tag', async () => {
      const { sut, ctx } = createTagHarness();
      const { user, auth } = await provisionOwner(ctx);
      const [hikeTag, outdoorsTag, hikingTag] = await provisionOrderedTags(ctx, user.id, [
        'Hike',
        'Outdoors',
        'Outdoors/Hiking',
      ]);
      await ctx.get(TagRepository).update(hikingTag.id, { color: '#3fb46a' });

      const [onlySourceId, sharedId, onlyTargetId] = await provisionAssets(ctx, user.id, 3);
      const { asset: archivedAsset } = await ctx.newAsset({
        ownerId: user.id,
        visibility: AssetVisibility.Archive,
      });
      const { asset: trashedAsset } = await ctx.newAsset({ ownerId: user.id, deletedAt: new Date() });
      const { asset: lockedAsset } = await ctx.newAsset({
        ownerId: user.id,
        visibility: AssetVisibility.Locked,
      });

      const transferredIds = [onlySourceId, sharedId, archivedAsset.id, trashedAsset.id, lockedAsset.id];
      await ctx.newTagAsset({ tagIds: [hikeTag.id], assetIds: transferredIds });
      await ctx.newTagAsset({ tagIds: [hikingTag.id], assetIds: [sharedId, onlyTargetId] });

      const mergedDto = await sut.merge(auth, hikeTag.id, { targetId: hikingTag.id });
      expect(mergedDto).toEqual(
        expect.objectContaining({
          id: hikingTag.id,
          name: 'Hiking',
          value: 'Outdoors/Hiking',
          parentId: outdoorsTag.id,
          color: '#3fb46a',
        }),
      );

      await expect(fetchAccountTags(ctx, user.id)).resolves.toEqual([
        { id: outdoorsTag.id, value: 'Outdoors', parentId: null },
        { id: hikingTag.id, value: 'Outdoors/Hiking', parentId: outdoorsTag.id },
      ]);
      await expect(fetchTaggedAssetIds(ctx, hikingTag.id)).resolves.toEqual(
        [...transferredIds, onlyTargetId].toSorted(),
      );
      await expect(fetchTaggedAssetIds(ctx, hikeTag.id)).resolves.toEqual([]);
      await expect(sut.getAll(auth)).resolves.toEqual([
        expect.objectContaining({ id: outdoorsTag.id }),
        expect.objectContaining({ id: hikingTag.id }),
      ]);

      const stats = await sut.getStatistics(auth);
      expect(stats.find((entry) => entry.id === hikingTag.id)).toMatchObject({ count: 3, total: 3 });

      await expect(fetchAuditedTagIds(ctx, [hikeTag.id])).resolves.toEqual([hikeTag.id]);
      await expect(fetchAuditedTagAssetIds(ctx, hikeTag.id)).resolves.toEqual(transferredIds.toSorted());

      for (const assetId of transferredIds) {
        await expect(fetchAssetExifTags(ctx, assetId), assetId).resolves.toEqual({
          tags: ['Outdoors/Hiking'],
          lockedProperties: ['tags'],
        });
      }
      await expect(fetchAssetExifTags(ctx, onlyTargetId)).resolves.toBeUndefined();

      const emitted = collectEmittedEvents(ctx);
      expect(emitted).toEqual(
        expect.arrayContaining([
          ...[onlySourceId, archivedAsset.id, trashedAsset.id, lockedAsset.id].map((assetId) => [
            'AssetTag',
            { assetId, userId: user.id },
          ]),
          ['AssetUntag', { assetId: sharedId }],
        ]),
      );
      expect(emitted).toHaveLength(5);
    });

    it('reparents nested descendant tags beneath the target and refreshes closures, statistics, and exif', async () => {
      const { sut, ctx } = createTagHarness();
      const { user, auth } = await provisionOwner(ctx);
      const [tripsTag, rockiesTag, banffTag, travelTag, norwayTag] = await provisionOrderedTags(ctx, user.id, [
        'Trips',
        'Trips/Rockies',
        'Trips/Rockies/Banff',
        'Travel',
        'Travel/Norway',
      ]);

      const [tripsAsset, rockiesAsset, banffAsset, norwayAsset] = await provisionAssets(ctx, user.id, 4);
      await ctx.newTagAsset({ tagIds: [tripsTag.id], assetIds: [tripsAsset] });
      await ctx.newTagAsset({ tagIds: [rockiesTag.id], assetIds: [rockiesAsset] });
      await ctx.newTagAsset({ tagIds: [banffTag.id], assetIds: [banffAsset] });
      await ctx.newTagAsset({ tagIds: [norwayTag.id], assetIds: [norwayAsset] });

      await sut.merge(auth, tripsTag.id, { targetId: travelTag.id });

      await expect(fetchAccountTags(ctx, user.id)).resolves.toEqual([
        { id: travelTag.id, value: 'Travel', parentId: null },
        { id: norwayTag.id, value: 'Travel/Norway', parentId: travelTag.id },
        { id: rockiesTag.id, value: 'Travel/Rockies', parentId: travelTag.id },
        { id: banffTag.id, value: 'Travel/Rockies/Banff', parentId: rockiesTag.id },
      ]);

      await expect(fetchTagClosureEdges(ctx, [travelTag.id, rockiesTag.id, banffTag.id])).resolves.toEqual(
        [
          `${travelTag.id}>${travelTag.id}`,
          `${travelTag.id}>${rockiesTag.id}`,
          `${rockiesTag.id}>${rockiesTag.id}`,
          `${travelTag.id}>${banffTag.id}`,
          `${rockiesTag.id}>${banffTag.id}`,
          `${banffTag.id}>${banffTag.id}`,
        ].toSorted(),
      );

      await expect(
        ctx.database.selectFrom('tag_closure').select('id_ancestor').where('id_ancestor', '=', tripsTag.id).execute(),
      ).resolves.toEqual([]);

      await expect(fetchTaggedAssetIds(ctx, travelTag.id)).resolves.toEqual([tripsAsset]);
      await expect(fetchTaggedAssetIds(ctx, rockiesTag.id)).resolves.toEqual([rockiesAsset]);
      await expect(fetchTaggedAssetIds(ctx, banffTag.id)).resolves.toEqual([banffAsset]);

      const listed = (await sut.getAll(auth)).map(({ value, parentId }) => [value, parentId]);
      expect(listed).toEqual([
        ['Travel', undefined],
        ['Travel/Norway', travelTag.id],
        ['Travel/Rockies', travelTag.id],
        ['Travel/Rockies/Banff', rockiesTag.id],
      ]);

      const statsById = new Map((await sut.getStatistics(auth)).map((row) => [row.id, row]));
      expect(statsById.size).toBe(4);
      expect(statsById.get(travelTag.id)).toMatchObject({ count: 1, total: 4 });
      expect(statsById.get(rockiesTag.id)).toMatchObject({ count: 1, total: 2 });
      expect(statsById.get(banffTag.id)).toMatchObject({ count: 1, total: 1 });
      expect(statsById.get(norwayTag.id)).toMatchObject({ count: 1, total: 1 });

      await expect(fetchAssetExifTags(ctx, rockiesAsset)).resolves.toEqual({
        tags: ['Travel/Rockies'],
        lockedProperties: ['tags'],
      });
      await expect(fetchAssetExifTags(ctx, banffAsset)).resolves.toEqual({
        tags: ['Travel/Rockies/Banff'],
        lockedProperties: ['tags'],
      });

      const emitted = collectEmittedEvents(ctx);
      expect(emitted).toEqual(
        expect.arrayContaining([
          ['AssetTag', { assetId: tripsAsset, userId: user.id }],
          ['AssetUntag', { assetId: rockiesAsset }],
          ['AssetUntag', { assetId: banffAsset }],
        ]),
      );
      expect(emitted).toHaveLength(3);
      await expect(fetchAuditedTagIds(ctx, [tripsTag.id, rockiesTag.id, banffTag.id])).resolves.toEqual([tripsTag.id]);
    });

    it('recursively consolidates colliding subtag names across multiple levels while moving unique siblings', async () => {
      const { sut, ctx } = createTagHarness();
      const { user, auth } = await provisionOwner(ctx);
      const [oldRoot, oldCanada, oldBanff, oldJasper, oldJapan] = await provisionOrderedTags(ctx, user.id, [
        'Old',
        'Old/Canada',
        'Old/Canada/Banff',
        'Old/Canada/Jasper',
        'Old/Japan',
      ]);
      const [newRoot, newCanada, newBanff, newYoho] = await provisionOrderedTags(ctx, user.id, [
        'New',
        'New/Canada',
        'New/Canada/Banff',
        'New/Canada/Yoho',
      ]);

      const [canadaAsset, oldBanffAsset, sharedBanffAsset, newBanffAsset, jasperAsset] = await provisionAssets(
        ctx,
        user.id,
        5,
      );
      await ctx.newTagAsset({ tagIds: [oldCanada.id], assetIds: [canadaAsset] });
      await ctx.newTagAsset({ tagIds: [oldBanff.id], assetIds: [oldBanffAsset, sharedBanffAsset] });
      await ctx.newTagAsset({ tagIds: [newBanff.id], assetIds: [sharedBanffAsset, newBanffAsset] });
      await ctx.newTagAsset({ tagIds: [oldJasper.id], assetIds: [jasperAsset] });

      await sut.merge(auth, oldRoot.id, { targetId: newRoot.id });

      await expect(fetchAccountTags(ctx, user.id)).resolves.toEqual([
        { id: newRoot.id, value: 'New', parentId: null },
        { id: newCanada.id, value: 'New/Canada', parentId: newRoot.id },
        { id: newBanff.id, value: 'New/Canada/Banff', parentId: newCanada.id },
        { id: oldJasper.id, value: 'New/Canada/Jasper', parentId: newCanada.id },
        { id: newYoho.id, value: 'New/Canada/Yoho', parentId: newCanada.id },
        { id: oldJapan.id, value: 'New/Japan', parentId: newRoot.id },
      ]);
      await expect(fetchTaggedAssetIds(ctx, newCanada.id)).resolves.toEqual([canadaAsset]);
      await expect(fetchTaggedAssetIds(ctx, newBanff.id)).resolves.toEqual(
        [oldBanffAsset, sharedBanffAsset, newBanffAsset].toSorted(),
      );
      await expect(fetchTaggedAssetIds(ctx, oldJasper.id)).resolves.toEqual([jasperAsset]);
      await expect(fetchTagClosureEdges(ctx, [oldJasper.id, oldJapan.id])).resolves.toEqual(
        [
          `${newRoot.id}>${oldJasper.id}`,
          `${newCanada.id}>${oldJasper.id}`,
          `${oldJasper.id}>${oldJasper.id}`,
          `${newRoot.id}>${oldJapan.id}`,
          `${oldJapan.id}>${oldJapan.id}`,
        ].toSorted(),
      );
      await expect(
        fetchAuditedTagIds(ctx, [oldRoot.id, oldCanada.id, oldBanff.id, oldJasper.id, oldJapan.id]),
      ).resolves.toEqual([oldRoot.id, oldCanada.id, oldBanff.id].toSorted());
      await expect(fetchAssetExifTags(ctx, sharedBanffAsset)).resolves.toEqual({
        tags: ['New/Canada/Banff'],
        lockedProperties: ['tags'],
      });
      const stats = await sut.getStatistics(auth);
      expect(stats.find((entry) => entry.id === newRoot.id)?.total).toBe(5);
    });

    it('merges a child tag into its parent even when a nested descendant reclaims the vacated path', async () => {
      const { sut, ctx } = createTagHarness();
      const { user, auth } = await provisionOwner(ctx);
      const [tripsTag, yearTag, nestedYearTag, nestedSummerTag, rootSummerTag, deepTag] = await provisionOrderedTags(
        ctx,
        user.id,
        ['Trips', 'Trips/2019', 'Trips/2019/2019', 'Trips/2019/Summer', 'Trips/Summer', 'Trips/2019/2019/Deep'],
      );

      const [yearAsset, nestedYearAsset, nestedSummerAsset, rootSummerAsset] = await provisionAssets(ctx, user.id, 4);
      await ctx.newTagAsset({ tagIds: [yearTag.id], assetIds: [yearAsset] });
      await ctx.newTagAsset({ tagIds: [nestedYearTag.id], assetIds: [nestedYearAsset] });
      await ctx.newTagAsset({ tagIds: [nestedSummerTag.id], assetIds: [nestedSummerAsset] });
      await ctx.newTagAsset({ tagIds: [rootSummerTag.id], assetIds: [rootSummerAsset] });

      await expect(sut.merge(auth, yearTag.id, { targetId: tripsTag.id })).resolves.toEqual(
        expect.objectContaining({ id: tripsTag.id, value: 'Trips' }),
      );

      await expect(fetchAccountTags(ctx, user.id)).resolves.toEqual([
        { id: tripsTag.id, value: 'Trips', parentId: null },
        { id: nestedYearTag.id, value: 'Trips/2019', parentId: tripsTag.id },
        { id: deepTag.id, value: 'Trips/2019/Deep', parentId: nestedYearTag.id },
        { id: rootSummerTag.id, value: 'Trips/Summer', parentId: tripsTag.id },
      ]);
      await expect(fetchTaggedAssetIds(ctx, tripsTag.id)).resolves.toEqual([yearAsset]);
      await expect(fetchTaggedAssetIds(ctx, nestedYearTag.id)).resolves.toEqual([nestedYearAsset]);
      await expect(fetchTaggedAssetIds(ctx, rootSummerTag.id)).resolves.toEqual(
        [nestedSummerAsset, rootSummerAsset].toSorted(),
      );
      await expect(fetchTagClosureEdges(ctx, [nestedYearTag.id, deepTag.id])).resolves.toEqual(
        [
          `${tripsTag.id}>${nestedYearTag.id}`,
          `${nestedYearTag.id}>${nestedYearTag.id}`,
          `${tripsTag.id}>${deepTag.id}`,
          `${nestedYearTag.id}>${deepTag.id}`,
          `${deepTag.id}>${deepTag.id}`,
        ].toSorted(),
      );
      await expect(fetchAssetExifTags(ctx, nestedYearAsset)).resolves.toEqual({
        tags: ['Trips/2019'],
        lockedProperties: ['tags'],
      });
      await expect(fetchAssetExifTags(ctx, yearAsset)).resolves.toEqual({
        tags: ['Trips'],
        lockedProperties: ['tags'],
      });
    });

    it('rejects self, descendant, missing, and foreign merge targets without altering persisted state', async () => {
      const { sut, ctx } = createTagHarness();
      const { user, auth } = await provisionOwner(ctx);
      const [parentTag, childTag, grandchildTag, siblingTag] = await provisionOrderedTags(ctx, user.id, [
        'Parent',
        'Parent/Child',
        'Parent/Child/Grandchild',
        'Other',
      ]);
      const [assetId] = await provisionAssets(ctx, user.id, 1);
      await ctx.newTagAsset({ tagIds: [parentTag.id, grandchildTag.id], assetIds: [assetId] });

      const { user: outsider } = await ctx.newUser();
      const outsiderAuth = factory.auth({ user: outsider });
      const [outsiderTag] = await provisionOrderedTags(ctx, outsider.id, ['Theirs']);

      const ownerSnapshotBefore = await captureAccountState(ctx, user.id);
      const outsiderSnapshotBefore = await captureAccountState(ctx, outsider.id);

      const catchRejection = (work: Promise<unknown>) => work.then(() => null).catch((error) => error);

      const cycleMessage = 'A tag cannot be merged into itself or one of its descendants';
      for (const invalidTargetId of [parentTag.id, childTag.id, grandchildTag.id]) {
        const err = await catchRejection(sut.merge(auth, parentTag.id, { targetId: invalidTargetId }));
        expect(err, invalidTargetId).toBeInstanceOf(BadRequestException);
        expect(err.message).toBe(cycleMessage);
      }

      const baselineMissingError = await catchRejection(sut.merge(auth, parentTag.id, { targetId: ZERO_UUID }));
      expect(baselineMissingError).toBeInstanceOf(NotFoundException);

      const unauthorizedAttempts = [
        () => sut.merge(auth, parentTag.id, { targetId: outsiderTag.id }),
        () => sut.merge(auth, outsiderTag.id, { targetId: siblingTag.id }),
        () => sut.merge(auth, ZERO_UUID, { targetId: siblingTag.id }),
        () => sut.merge(outsiderAuth, parentTag.id, { targetId: outsiderTag.id }),
        () => sut.merge(outsiderAuth, outsiderTag.id, { targetId: siblingTag.id }),
      ];

      for (const attempt of unauthorizedAttempts) {
        const err = await catchRejection(attempt());
        expect(err).toBeInstanceOf(NotFoundException);
        expect(err.getResponse()).toEqual(baselineMissingError.getResponse());
      }

      await expect(captureAccountState(ctx, user.id)).resolves.toEqual(ownerSnapshotBefore);
      await expect(captureAccountState(ctx, outsider.id)).resolves.toEqual(outsiderSnapshotBefore);
      expect(collectEmittedEvents(ctx)).toEqual([]);
    });

    it('rolls back the entire merge transaction when a downstream metadata write fails', async () => {
      const { sut, ctx } = createTagHarness();
      const { user, auth } = await provisionOwner(ctx);
      const [sourceTag, sourceChild, targetTag, targetChild] = await provisionOrderedTags(ctx, user.id, [
        'From',
        'From/Inside',
        'Into',
        'Into/Inside',
      ]);
      const [firstAsset, secondAsset] = await provisionAssets(ctx, user.id, 2);
      await ctx.newTagAsset({ tagIds: [sourceTag.id], assetIds: [firstAsset] });
      await ctx.newTagAsset({ tagIds: [sourceChild.id], assetIds: [secondAsset] });

      await writeUserPreferences(ctx, user.id, { privacy: { suppression: { tagIds: [sourceTag.id] } } });
      const snapshotBefore = await captureAccountState(ctx, user.id);

      const upsertSpy = vi
        .spyOn(ctx.get(UserRepository), 'upsertMetadata')
        .mockRejectedValueOnce(new Error('disk full'));

      await expect(sut.merge(auth, sourceTag.id, { targetId: targetTag.id })).rejects.toThrow('disk full');
      expect(upsertSpy).toHaveBeenCalledTimes(1);
      upsertSpy.mockRestore();

      await expect(captureAccountState(ctx, user.id)).resolves.toEqual(snapshotBefore);
      await expect(fetchTaggedAssetIds(ctx, targetTag.id)).resolves.toEqual([]);
      await expect(fetchTaggedAssetIds(ctx, targetChild.id)).resolves.toEqual([]);
      await expect(fetchAuditedTagAssetIds(ctx, sourceTag.id)).resolves.toEqual([]);
      expect(collectEmittedEvents(ctx)).toEqual([]);
    });

    it('rewrites suppression rules and saved searches to the target tag and flags sessions for sync reset', async () => {
      const { sut, ctx } = createTagHarness();
      const { user, auth } = await provisionOwner(ctx);
      const { session } = await ctx.newSession({ userId: user.id });
      const [privateTag, familyTag, otherTag] = await provisionOrderedTags(ctx, user.id, [
        'Private',
        'Family',
        'Other',
      ]);
      const [hiddenAsset, visibleAsset] = await provisionAssets(ctx, user.id, 2);
      await ctx.newTagAsset({ tagIds: [privateTag.id], assetIds: [hiddenAsset] });
      await ctx.newTagAsset({ tagIds: [familyTag.id], assetIds: [visibleAsset] });

      await writeUserPreferences(ctx, user.id, {
        tags: { sidebarWeb: false },
        privacy: { suppression: { tagIds: [privateTag.id, otherTag.id], scope: 'visible' } },
        savedSearches: [
          { name: 'Both', query: { tagIds: [privateTag.id, familyTag.id], isFavorite: true } },
          { name: 'Nested', query: { any: [{ tagIds: [privateTag.id.toUpperCase()] }, { city: 'Banff' }] } },
          { name: 'Untouched', query: { tagIds: [otherTag.id] } },
        ],
      });

      await sut.merge(auth, privateTag.id, { targetId: familyTag.id });

      const updatedPrefs = await readUserPreferences(ctx, user.id);
      expect(updatedPrefs.privacy.suppression).toEqual({
        tagIds: [familyTag.id, otherTag.id],
        personIds: [],
        petIds: [],
        scope: 'visible',
      });
      expect(updatedPrefs.tags.sidebarWeb).toBe(false);
      expect(updatedPrefs.savedSearches).toEqual([
        { name: 'Both', query: { tagIds: [familyTag.id], isFavorite: true } },
        { name: 'Nested', query: { any: [{ tagIds: [familyTag.id] }, { city: 'Banff' }] } },
        { name: 'Untouched', query: { tagIds: [otherTag.id] } },
      ]);

      await expect(
        ctx.database.selectFrom('session').select('isPendingSyncReset').where('id', '=', session.id).execute(),
      ).resolves.toEqual([{ isPendingSyncReset: true }]);

      const lockedSession = buildSuppressedAuth(user.id, updatedPrefs.privacy.suppression.tagIds);
      await expect(sut.getAll(lockedSession)).resolves.toEqual([]);
      await expect(sut.get(lockedSession, familyTag.id)).rejects.toThrow('Tag not found');
      await expect(sut.getStatistics(lockedSession)).resolves.toEqual([]);
    });

    it('avoids touching user preferences or session sync flags when merged tags are not referenced', async () => {
      const { sut, ctx } = createTagHarness();
      const { user, auth } = await provisionOwner(ctx);
      const { session } = await ctx.newSession({ userId: user.id });
      const [sourceTag, targetTag, unrelatedTag] = await provisionOrderedTags(ctx, user.id, ['From', 'Into', 'Other']);

      await writeUserPreferences(ctx, user.id, {
        privacy: { suppression: { tagIds: [unrelatedTag.id] } },
        savedSearches: [{ name: 'Into', query: { tagIds: [targetTag.id] } }],
      });

      const readRawPreferences = () =>
        ctx.database
          .selectFrom('user_metadata')
          .select(['value', 'updateId'])
          .where('userId', '=', user.id)
          .where('key', '=', UserMetadataKey.Preferences)
          .executeTakeFirstOrThrow();

      const rawBefore = await readRawPreferences();
      await sut.merge(auth, sourceTag.id, { targetId: targetTag.id });

      await expect(readRawPreferences()).resolves.toEqual(rawBefore);
      await expect(
        ctx.database.selectFrom('session').select('isPendingSyncReset').where('id', '=', session.id).execute(),
      ).resolves.toEqual([{ isPendingSyncReset: false }]);
    });

    it('preserves suppression when a locked session merges a parent containing a hidden colliding child', async () => {
      const { sut, ctx } = createTagHarness();
      const { user } = await provisionOwner(ctx);
      const [albumTag, hiddenChildTag, shelfTag, collidingChildTag] = await provisionOrderedTags(ctx, user.id, [
        'Album',
        'Album/Secret',
        'Shelf',
        'Shelf/Secret',
      ]);
      const [secretAsset, visibleAsset] = await provisionAssets(ctx, user.id, 2);
      await ctx.newTagAsset({ tagIds: [hiddenChildTag.id], assetIds: [secretAsset] });
      await ctx.newTagAsset({ tagIds: [albumTag.id], assetIds: [visibleAsset] });
      await writeUserPreferences(ctx, user.id, { privacy: { suppression: { tagIds: [hiddenChildTag.id] } } });

      const lockedBefore = buildSuppressedAuth(user.id, [hiddenChildTag.id]);
      expect((await sut.getAll(lockedBefore)).map(({ value }) => value)).toEqual(['Album', 'Shelf', 'Shelf/Secret']);

      await sut.merge(lockedBefore, albumTag.id, { targetId: shelfTag.id });

      await expect(fetchTaggedAssetIds(ctx, collidingChildTag.id)).resolves.toEqual([secretAsset]);
      const updatedSuppression = (await readUserPreferences(ctx, user.id)).privacy.suppression;
      expect(updatedSuppression.tagIds).toEqual([collidingChildTag.id]);

      const lockedAfter = buildSuppressedAuth(user.id, updatedSuppression.tagIds);
      expect((await sut.getAll(lockedAfter)).map(({ value }) => value)).toEqual(['Shelf']);
      expect(await sut.getStatistics(lockedAfter)).toEqual([
        expect.objectContaining({ id: shelfTag.id, count: 1, total: 1, coverAssetIds: [visibleAsset] }),
      ]);
    });

    it('updates smart album classification rules referencing the merged tag and clears self-feeding actions', async () => {
      const { sut, ctx } = createTagHarness();
      const { user, auth } = await provisionOwner(ctx);
      const [sourceTag, targetTag, thirdTag, addedTag] = await provisionOrderedTags(ctx, user.id, [
        'From',
        'Into',
        'Third',
        'Added',
      ]);
      const [assetId] = await provisionAssets(ctx, user.id, 1);
      const classificationRepo = ctx.get(ClassificationRepository);

      const provisionRule = async (spec: { tagIds: string[]; tagId: string | null }) => {
        const { album } = await ctx.newAlbum({ ownerId: user.id });
        const createdRule = await classificationRepo.createRule({
          ownerId: user.id,
          albumId: album.id,
          action: spec.tagId ? ClassificationRuleAction.Tag : ClassificationRuleAction.Review,
          ...spec,
        });
        await ctx.database
          .insertInto('classification_match')
          .values({
            ruleId: createdRule.id,
            assetId,
            decision: ClassificationMatchDecision.Matched,
            tagContributed: Boolean(spec.tagId),
          })
          .execute();
        return createdRule.id;
      };

      const filterRuleId = await provisionRule({ tagIds: [sourceTag.id, thirdTag.id, targetTag.id], tagId: null });
      const assignRuleId = await provisionRule({ tagIds: [thirdTag.id], tagId: sourceTag.id });
      const loopFromTargetId = await provisionRule({ tagIds: [targetTag.id], tagId: sourceTag.id });
      const loopFromSourceId = await provisionRule({ tagIds: [sourceTag.id], tagId: targetTag.id });
      const unrelatedRuleId = await provisionRule({ tagIds: [thirdTag.id], tagId: addedTag.id });

      const inspectRule = async (ruleId: string) => {
        const ruleRow = await ctx.database
          .selectFrom('classification_rule')
          .select(['tagIds', 'tagId', 'updatedAt'])
          .where('id', '=', ruleId)
          .executeTakeFirstOrThrow();
        const matchRow = await ctx.database
          .selectFrom('classification_match')
          .select('tagContributed')
          .where('ruleId', '=', ruleId)
          .executeTakeFirstOrThrow();
        return { ...ruleRow, ...matchRow };
      };

      const unrelatedBefore = await inspectRule(unrelatedRuleId);

      await sut.merge(auth, sourceTag.id, { targetId: targetTag.id });

      await expect(inspectRule(filterRuleId)).resolves.toMatchObject({
        tagIds: [targetTag.id, thirdTag.id],
        tagId: null,
      });
      await expect(inspectRule(assignRuleId)).resolves.toMatchObject({
        tagIds: [thirdTag.id],
        tagId: targetTag.id,
        tagContributed: false,
      });
      await expect(inspectRule(loopFromTargetId)).resolves.toMatchObject({
        tagIds: [targetTag.id],
        tagId: null,
        tagContributed: false,
      });
      await expect(inspectRule(loopFromSourceId)).resolves.toMatchObject({
        tagIds: [targetTag.id],
        tagId: null,
        tagContributed: false,
      });
      await expect(inspectRule(unrelatedRuleId)).resolves.toEqual(unrelatedBefore);
    });

    it('emits minimal sync stream deltas for tag deletion, child reparenting, and asset retagging', async () => {
      const { sut, ctx } = createTagHarness();
      ctx.getMock(EventRepository).emit.mockResolvedValue();

      const syncCtx = new SyncTestContext(sharedDb);
      const { auth, user } = await syncCtx.newSyncAuthUser();
      const [sourceTag, movedChildTag, targetTag] = await provisionOrderedTags(ctx, user.id, [
        'Old',
        'Old/Kept',
        'New',
      ]);
      const [onlyOldAsset, childAsset, sharedAsset] = await provisionAssets(ctx, user.id, 3);
      await ctx.newTagAsset({ tagIds: [sourceTag.id], assetIds: [onlyOldAsset, sharedAsset] });
      await ctx.newTagAsset({ tagIds: [movedChildTag.id], assetIds: [childAsset] });
      await ctx.newTagAsset({ tagIds: [targetTag.id], assetIds: [sharedAsset] });

      const requestTypes = [SyncRequestType.TagsV1, SyncRequestType.AssetTagsV1];
      await syncCtx.syncAckAll(auth, await syncCtx.syncStream(auth, requestTypes));
      await syncCtx.assertSyncIsComplete(auth, requestTypes);

      await sut.merge(auth, sourceTag.id, { targetId: targetTag.id });

      const deltas = (await syncCtx.syncStream(auth, requestTypes))
        .filter((entry) => entry.type !== SyncEntityType.SyncCompleteV1)
        .map(({ type, data }) => [type, data]);

      expect(deltas).toEqual(
        expect.arrayContaining([
          [SyncEntityType.TagDeleteV1, { tagId: sourceTag.id }],
          [
            SyncEntityType.TagV1,
            expect.objectContaining({ id: movedChildTag.id, value: 'New/Kept', parentId: targetTag.id }),
          ],
          [SyncEntityType.AssetTagDeleteV1, { tagId: sourceTag.id, assetId: onlyOldAsset }],
          [SyncEntityType.AssetTagDeleteV1, { tagId: sourceTag.id, assetId: sharedAsset }],
          [SyncEntityType.AssetTagV1, { tagId: targetTag.id, assetId: onlyOldAsset }],
        ]),
      );
      expect(deltas).toHaveLength(5);
    });
  });

  describe('getStatistics (FL-46)', () => {
    it('aggregates timeline counts across subtrees while excluding archived, trashed, and locked items unless unlocked', async () => {
      const { sut, ctx } = createTagHarness();
      const { user } = await ctx.newUser();
      const created = await upsertTags(ctx.get(TagRepository), {
        userId: user.id,
        tags: ['trips/rockies', 'family'],
      });
      const lookup = new Map(created.map((item) => [item.value, item]));
      const tripsTag = (await ctx.get(TagRepository).getByValue(user.id, 'trips'))!;
      const rockiesTag = lookup.get('trips/rockies')!;
      const emptyFamilyTag = lookup.get('family')!;

      const { asset: sharedAsset } = await ctx.newAsset({
        ownerId: user.id,
        ...buildCapturedTimestamps('2024-06-01T10:00:00.000Z'),
      });
      const { asset: rockiesAsset } = await ctx.newAsset({
        ownerId: user.id,
        ...buildCapturedTimestamps('2025-01-15T08:00:00.000Z'),
      });
      const { asset: tripsOnlyAsset } = await ctx.newAsset({
        ownerId: user.id,
        ...buildCapturedTimestamps('2026-03-09T12:00:00.000Z'),
      });
      const { asset: archivedAsset } = await ctx.newAsset({
        ownerId: user.id,
        visibility: AssetVisibility.Archive,
        ...buildCapturedTimestamps('2026-06-01T00:00:00.000Z'),
      });
      const { asset: trashedAsset } = await ctx.newAsset({
        ownerId: user.id,
        deletedAt: new Date(),
        ...buildCapturedTimestamps('2000-02-01T00:00:00.000Z'),
      });
      const { asset: markedLockedAsset } = await ctx.newAsset({
        ownerId: user.id,
        ...buildCapturedTimestamps('2010-05-05T09:00:00.000Z'),
      });
      await insertAssetLock(ctx, markedLockedAsset.id, AssetLockReason.Marked);

      await ctx.newTagAsset({
        tagIds: [rockiesTag.id],
        assetIds: [sharedAsset.id, rockiesAsset.id, archivedAsset.id, trashedAsset.id, markedLockedAsset.id],
      });
      await ctx.newTagAsset({ tagIds: [tripsTag.id], assetIds: [sharedAsset.id, tripsOnlyAsset.id] });

      const lockedStats = await sut.getStatistics(factory.auth({ user }));
      expect(lockedStats).toHaveLength(2);
      expect(lockedStats).toEqual(
        expect.arrayContaining([
          {
            id: tripsTag.id,
            count: 2,
            total: 3,
            coverAssetIds: [tripsOnlyAsset.id, rockiesAsset.id, sharedAsset.id],
            startDate: '2024-06-01T00:00:00.000Z',
            endDate: '2026-03-09T00:00:00.000Z',
          },
          {
            id: rockiesTag.id,
            count: 2,
            total: 2,
            coverAssetIds: [rockiesAsset.id, sharedAsset.id],
            startDate: '2024-06-01T00:00:00.000Z',
            endDate: '2025-01-15T00:00:00.000Z',
          },
        ]),
      );
      expect(lockedStats.find((entry) => entry.id === emptyFamilyTag.id)).toBeUndefined();

      const unlockedStats = await sut.getStatistics(buildUnlockedAuth(user.id));
      expect(unlockedStats).toHaveLength(2);
      expect(unlockedStats).toEqual(
        expect.arrayContaining([
          {
            id: tripsTag.id,
            count: 2,
            total: 4,
            coverAssetIds: [tripsOnlyAsset.id, rockiesAsset.id, sharedAsset.id, markedLockedAsset.id],
            startDate: '2010-05-05T00:00:00.000Z',
            endDate: '2026-03-09T00:00:00.000Z',
          },
          {
            id: rockiesTag.id,
            count: 3,
            total: 3,
            coverAssetIds: [rockiesAsset.id, sharedAsset.id, markedLockedAsset.id],
            startDate: '2010-05-05T00:00:00.000Z',
            endDate: '2025-01-15T00:00:00.000Z',
          },
        ]),
      );
    });

    it('omits suppressed tags, their subtags, and co-tagged hidden items from locked statistics', async () => {
      const { sut, ctx } = createTagHarness();
      const { user } = await ctx.newUser();
      const created = await upsertTags(ctx.get(TagRepository), {
        userId: user.id,
        tags: ['private/nested', 'public'],
      });
      const lookup = new Map(created.map((item) => [item.value, item]));
      const suppressedRoot = (await ctx.get(TagRepository).getByValue(user.id, 'private'))!;

      const { asset: hiddenAsset } = await ctx.newAsset({
        ownerId: user.id,
        ...buildCapturedTimestamps('2026-03-09T12:00:00.000Z'),
      });
      const { asset: visibleAsset } = await ctx.newAsset({
        ownerId: user.id,
        ...buildCapturedTimestamps('2024-06-01T10:00:00.000Z'),
      });

      await ctx.newTagAsset({ tagIds: [lookup.get('private/nested')!.id], assetIds: [hiddenAsset.id] });
      await ctx.newTagAsset({ tagIds: [lookup.get('public')!.id], assetIds: [hiddenAsset.id, visibleAsset.id] });

      await expect(sut.getStatistics(buildSuppressedAuth(user.id, [suppressedRoot.id]))).resolves.toEqual([
        {
          id: lookup.get('public')!.id,
          count: 1,
          total: 1,
          coverAssetIds: [visibleAsset.id],
          startDate: '2024-06-01T00:00:00.000Z',
          endDate: '2024-06-01T00:00:00.000Z',
        },
      ]);
    });

    it('selects up to four newest subtree cover assets in deterministic timestamp and id order', async () => {
      const { sut, ctx } = createTagHarness();
      const { user } = await ctx.newUser();
      const [banffTag] = await upsertTags(ctx.get(TagRepository), {
        userId: user.id,
        tags: ['travel/canada/banff'],
      });
      const canadaTag = (await ctx.get(TagRepository).getByValue(user.id, 'travel/canada'))!;
      const travelTag = (await ctx.get(TagRepository).getByValue(user.id, 'travel'))!;

      const createAt = async (iso: string) => {
        const { asset } = await ctx.newAsset({ ownerId: user.id, ...buildCapturedTimestamps(iso) });
        return asset.id;
      };

      const oldestId = await createAt('2021-07-04T09:00:00.000Z');
      const olderId = await createAt('2022-07-04T09:00:00.000Z');
      const midId = await createAt('2023-07-04T09:00:00.000Z');
      const [tiedLowId, tiedHighId] = [
        await createAt('2024-07-04T09:00:00.000Z'),
        await createAt('2024-07-04T09:00:00.000Z'),
      ].toSorted();
      const newestId = await createAt('2025-07-04T09:00:00.000Z');

      await ctx.newTagAsset({ tagIds: [banffTag.id], assetIds: [oldestId, midId, tiedHighId, newestId] });
      await ctx.newTagAsset({ tagIds: [canadaTag.id], assetIds: [olderId, tiedLowId] });

      const stats = await sut.getStatistics(factory.auth({ user }));
      const byId = new Map(stats.map((row) => [row.id, row]));
      expect(stats).toHaveLength(3);

      expect(byId.get(banffTag.id)).toEqual({
        id: banffTag.id,
        count: 4,
        total: 4,
        coverAssetIds: [newestId, tiedHighId, midId, oldestId],
        startDate: '2021-07-04T00:00:00.000Z',
        endDate: '2025-07-04T00:00:00.000Z',
      });

      const sharedSubtreeStats = {
        total: 6,
        coverAssetIds: [newestId, tiedLowId, tiedHighId, midId],
        startDate: '2021-07-04T00:00:00.000Z',
        endDate: '2025-07-04T00:00:00.000Z',
      };
      expect(byId.get(canadaTag.id)).toEqual({ id: canadaTag.id, count: 2, ...sharedSubtreeStats });
      expect(byId.get(travelTag.id)).toEqual({ id: travelTag.id, count: 0, ...sharedSubtreeStats });
    });

    it('derives date bounds from local capture days consistent with album metadata', async () => {
      const { sut, ctx } = createTagHarness();
      const { user } = await ctx.newUser();
      const [eveningsTag] = await upsertTags(ctx.get(TagRepository), { userId: user.id, tags: ['evenings'] });

      const { asset: earlyAsset } = await ctx.newAsset({
        ownerId: user.id,
        localDateTime: new Date('2024-06-01T23:30:00.000Z'),
        fileCreatedAt: new Date('2024-06-02T06:30:00.000Z'),
      });
      const { asset: lateAsset } = await ctx.newAsset({
        ownerId: user.id,
        localDateTime: new Date('2024-12-31T23:59:00.000Z'),
        fileCreatedAt: new Date('2025-01-01T04:59:00.000Z'),
      });

      await ctx.newTagAsset({ tagIds: [eveningsTag.id], assetIds: [earlyAsset.id, lateAsset.id] });
      const { album } = await ctx.newAlbum({ ownerId: user.id }, [earlyAsset.id, lateAsset.id]);

      const [tagStats] = await sut.getStatistics(factory.auth({ user }));
      expect(tagStats).toMatchObject({
        id: eveningsTag.id,
        coverAssetIds: [lateAsset.id, earlyAsset.id],
        startDate: '2024-06-01T00:00:00.000Z',
        endDate: '2024-12-31T00:00:00.000Z',
      });

      const [albumMeta] = await ctx.get(AlbumRepository).getMetadataForIds([album.id]);
      expect(tagStats.startDate).toBe(asDateTimeString(albumMeta.startDate));
      expect(tagStats.endDate).toBe(asDateTimeString(albumMeta.endDate));
    });
  });

  describe('addAssets and bulkTagAssets', () => {
    it('rejects adding assets to another user’s tag', async () => {
      const { sut, ctx } = createTagHarness();
      const { tag, outsiderAuth } = await provisionForeignTag(ctx);
      const { asset } = await ctx.newAsset({ ownerId: outsiderAuth.user.id });

      await expect(sut.addAssets(outsiderAuth, tag.id, { ids: [asset.id] })).rejects.toThrow('Tag not found');
    });

    it('persists tags in asset_exif and locks the tags property', async () => {
      const { sut, ctx } = createTagHarness();
      const { user, auth } = await provisionOwner(ctx);
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const [tag] = await upsertTags(ctx.get(TagRepository), { userId: user.id, tags: ['tag-1'] });

      await sut.addAssets(auth, tag.id, { ids: [asset.id] });

      await expect(
        ctx.database
          .selectFrom('asset_exif')
          .select(['lockedProperties', 'tags'])
          .where('assetId', '=', asset.id)
          .executeTakeFirstOrThrow(),
      ).resolves.toEqual({
        lockedProperties: ['tags'],
        tags: ['tag-1'],
      });
      await expect(ctx.get(TagRepository).getByValue(user.id, 'tag-1')).resolves.toEqual(
        expect.objectContaining({ id: tag.id }),
      );
      await expect(ctx.get(TagRepository).getAssetIds(tag.id, [asset.id])).resolves.toContain(asset.id);
    });

    it('updates exif tag lists in batch while retaining prior locks and clearing tags upon removal', async () => {
      const { sut, ctx } = createTagHarness();
      const { user, auth } = await provisionOwner(ctx);
      const { asset: plainAsset } = await ctx.newAsset({ ownerId: user.id });
      const { asset: cityAsset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: cityAsset.id, city: 'Paris', lockedProperties: ['city'] });

      const [firstTag, secondTag] = await upsertTags(ctx.get(TagRepository), {
        userId: user.id,
        tags: ['tag-1', 'tag-2'],
      });

      const inspectExif = (assetId: string) =>
        ctx.database
          .selectFrom('asset_exif')
          .select(['lockedProperties', 'tags', 'city'])
          .where('assetId', '=', assetId)
          .executeTakeFirstOrThrow();

      await sut.addAssets(auth, firstTag.id, { ids: [plainAsset.id] });
      await expect(
        sut.bulkTagAssets(auth, { tagIds: [secondTag.id], assetIds: [plainAsset.id, cityAsset.id] }),
      ).resolves.toEqual({ count: 2 });

      await expect(inspectExif(plainAsset.id)).resolves.toEqual({
        lockedProperties: ['tags'],
        tags: expect.arrayContaining(['tag-1', 'tag-2']),
        city: null,
      });
      await expect(inspectExif(cityAsset.id)).resolves.toEqual({
        lockedProperties: expect.arrayContaining(['city', 'tags']),
        tags: ['tag-2'],
        city: 'Paris',
      });

      await sut.remove(auth, secondTag.id);
      await expect(inspectExif(cityAsset.id)).resolves.toEqual({
        lockedProperties: expect.arrayContaining(['city', 'tags']),
        tags: [],
        city: 'Paris',
      });
      await expect(inspectExif(plainAsset.id)).resolves.toEqual(expect.objectContaining({ tags: ['tag-1'] }));
    });

    it('returns NO_PERMISSION when attempting to tag a partner-shared asset', async () => {
      const { sut, ctx } = createTagHarness();
      const { user: recipient, auth: recipientAuth } = await provisionOwner(ctx);
      const { user: partner } = await ctx.newUser();
      await ctx.newPartner({ sharedById: partner.id, sharedWithId: recipient.id, inTimeline: true });
      const { asset: partnerAsset } = await ctx.newAsset({ ownerId: partner.id });
      const [tag] = await upsertTags(ctx.get(TagRepository), { userId: recipient.id, tags: ['tag-1'] });

      await expect(sut.addAssets(recipientAuth, tag.id, { ids: [partnerAsset.id] })).resolves.toEqual([
        { id: partnerAsset.id, success: false, error: BulkIdErrorReason.NO_PERMISSION },
      ]);
    });
  });

  describe('removeAssets', () => {
    it('prevents removing assets from another user’s tag and leaves associations untouched', async () => {
      const { sut, ctx } = createTagHarness();
      ctx.getMock(EventRepository).emit.mockResolvedValue();
      const { tag, ownerAuth, outsiderAuth } = await provisionForeignTag(ctx);
      const { asset } = await ctx.newAsset({ ownerId: ownerAuth.user.id });
      await sut.addAssets(ownerAuth, tag.id, { ids: [asset.id] });

      await expect(sut.removeAssets(outsiderAuth, tag.id, { ids: [asset.id] })).rejects.toThrow('Tag not found');
      await expect(ctx.get(TagRepository).getAssetIds(tag.id, [asset.id])).resolves.toContain(asset.id);
    });
  });

  describe('hidden tags and privacy reuse (FL-46 / FL-34)', () => {
    const buildPlainLockedAuth = (userId: string) => factory.auth({ user: { id: userId } });

    it('reuses a suppressed tag when created by a locked session without disclosing its existing items', async () => {
      const { sut, ctx } = createTagHarness();
      ctx.getMock(EventRepository).emit.mockResolvedValue();
      const { user } = await ctx.newUser();
      const [suppressedTag] = await upsertTags(ctx.get(TagRepository), { userId: user.id, tags: ['Alice'] });
      const { asset: hiddenAsset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newTagAsset({ tagIds: [suppressedTag.id], assetIds: [hiddenAsset.id] });

      const locked = buildSuppressedAuth(user.id, [suppressedTag.id]);
      const reused = await sut.create(locked, { name: 'Alice' });
      expect(reused.id).toBe(suppressedTag.id);
      expect(Object.keys(reused).toSorted()).toEqual(
        ['color', 'createdAt', 'id', 'name', 'parentId', 'updatedAt', 'value'].toSorted(),
      );
      expect(JSON.stringify(reused)).not.toContain(hiddenAsset.id);

      const { asset: newlyTaggedAsset } = await ctx.newAsset({ ownerId: user.id });
      await expect(
        sut.bulkTagAssets(locked, { tagIds: [reused.id], assetIds: [newlyTaggedAsset.id] }),
      ).resolves.toEqual({ count: 1 });
      await expect(
        ctx.get(TagRepository).getAssetIds(suppressedTag.id, [newlyTaggedAsset.id, hiddenAsset.id]),
      ).resolves.toEqual(new Set([newlyTaggedAsset.id, hiddenAsset.id]));

      await expect(sut.getAll(locked)).resolves.toEqual([]);
      await expect(sut.get(locked, suppressedTag.id)).rejects.toThrow('Tag not found');
      await expect(sut.getStatistics(locked)).resolves.toEqual([]);

      const unlocked = buildUnlockedAuth(user.id);
      await expect(sut.getAll(unlocked)).resolves.toEqual([
        expect.objectContaining({ id: suppressedTag.id, value: 'Alice' }),
      ]);
      const [stats, ...remaining] = await sut.getStatistics(unlocked);
      expect(remaining).toEqual([]);
      expect(stats).toMatchObject({ id: suppressedTag.id, count: 2, total: 2 });
      expect(stats.coverAssetIds.toSorted()).toEqual([newlyTaggedAsset.id, hiddenAsset.id].toSorted());
    });

    it('reuses a locked-only tag via upsert and masks hidden parents identically to missing parents', async () => {
      const { sut, ctx } = createTagHarness();
      const { user } = await ctx.newUser();
      const [lockedOnlyTag] = await upsertTags(ctx.get(TagRepository), {
        userId: user.id,
        tags: ['Trips/Secret'],
      });
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newTagAsset({ tagIds: [lockedOnlyTag.id], assetIds: [asset.id] });
      await insertAssetLock(ctx, asset.id);

      const locked = buildPlainLockedAuth(user.id);
      await expect(sut.upsert(locked, { tags: ['Trips/Secret'] })).resolves.toEqual([
        expect.objectContaining({ id: lockedOnlyTag.id, value: 'Trips/Secret' }),
      ]);

      const tripsParent = (await ctx.get(TagRepository).getByValue(user.id, 'Trips'))!;
      const hiddenParentErr = await sut
        .create(locked, { name: 'Secret', parentId: tripsParent.id })
        .catch((error) => error);
      const missingParentErr = await sut
        .create(locked, { name: 'Secret', parentId: ZERO_UUID })
        .catch((error) => error);
      expect(hiddenParentErr).toBeInstanceOf(BadRequestException);
      expect(hiddenParentErr.getResponse()).toEqual(missingParentErr.getResponse());

      await expect(
        sut.create(buildUnlockedAuth(user.id), { name: 'Secret', parentId: tripsParent.id }),
      ).resolves.toEqual(expect.objectContaining({ id: lockedOnlyTag.id }));
    });

    it('returns the existing visible tag when create is called with a duplicate name', async () => {
      const { sut, ctx } = createTagHarness();
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user });
      const initial = await sut.create(auth, { name: 'Family', color: '#ff0000' });

      await expect(sut.create(auth, { name: 'Family', color: '#00ff00' })).resolves.toEqual(
        expect.objectContaining({ id: initial.id, color: '#ff0000' }),
      );
      await expect(sut.getAll(auth)).resolves.toHaveLength(1);
    });

    it('reuses existing tags during sidecar/import upsertTags without creating duplicates', async () => {
      const { ctx } = createTagHarness();
      const { user } = await ctx.newUser();
      const repo = ctx.get(TagRepository);
      const [existingTag] = await upsertTags(repo, { userId: user.id, tags: ['People/Alice'] });

      const imported = await upsertTags(repo, { userId: user.id, tags: ['People/Alice', 'Beach'] });
      expect(imported.map(({ id }) => id)).toContain(existingTag.id);

      const stored = await ctx.database.selectFrom('tag').select('value').where('userId', '=', user.id).execute();
      expect(stored.map(({ value }) => value).toSorted()).toEqual(['Beach', 'People', 'People/Alice']);
    });

    it('conceals tags attached exclusively to locked assets across all lock reasons while keeping empty and mixed tags', async () => {
      const { sut, ctx } = createTagHarness();
      const { user } = await ctx.newUser();
      const created = await upsertTags(ctx.get(TagRepository), {
        userId: user.id,
        tags: ['marked', 'detected', 'moved', 'mixed', 'empty', 'parent/child'],
      });
      const lookup = new Map(created.map((item) => [item.value, item]));
      const parentTag = (await ctx.get(TagRepository).getByValue(user.id, 'parent'))!;

      const createLockedAsset = async (reason: AssetLockReason) => {
        const { asset } = await ctx.newAsset({ ownerId: user.id });
        await insertAssetLock(ctx, asset.id, reason);
        return asset;
      };

      const markedAsset = await createLockedAsset(AssetLockReason.Marked);
      const detectedAsset = await createLockedAsset(AssetLockReason.Detected);
      const movedAsset = await createLockedAsset(AssetLockReason.FrameleafLockedFolder);
      const { asset: visibleAsset } = await ctx.newAsset({ ownerId: user.id });

      await ctx.newTagAsset({ tagIds: [lookup.get('marked')!.id], assetIds: [markedAsset.id] });
      await ctx.newTagAsset({ tagIds: [lookup.get('detected')!.id], assetIds: [detectedAsset.id] });
      await ctx.newTagAsset({ tagIds: [lookup.get('moved')!.id], assetIds: [movedAsset.id] });
      await ctx.newTagAsset({ tagIds: [lookup.get('mixed')!.id], assetIds: [markedAsset.id, visibleAsset.id] });
      await ctx.newTagAsset({ tagIds: [lookup.get('parent/child')!.id], assetIds: [detectedAsset.id] });

      const locked = buildPlainLockedAuth(user.id);
      expect((await sut.getAll(locked)).map(({ value }) => value).toSorted()).toEqual(['empty', 'mixed']);

      for (const hiddenName of ['marked', 'detected', 'moved', 'parent/child']) {
        await expect(sut.get(locked, lookup.get(hiddenName)!.id), hiddenName).rejects.toThrow('Tag not found');
      }
      await expect(sut.get(locked, parentTag.id)).rejects.toThrow('Tag not found');

      await expect(sut.getStatistics(locked)).resolves.toEqual([
        expect.objectContaining({
          id: lookup.get('mixed')!.id,
          count: 1,
          total: 1,
          coverAssetIds: [visibleAsset.id],
        }),
      ]);

      const unlockedValues = (await sut.getAll(buildUnlockedAuth(user.id))).map(({ value }) => value).toSorted();
      expect(unlockedValues).toEqual(['detected', 'empty', 'marked', 'mixed', 'moved', 'parent', 'parent/child']);
    });

    it('conceals co-occurring tags that only appear on assets matched by a suppression rule', async () => {
      const { sut, ctx } = createTagHarness();
      const { user } = await ctx.newUser();
      const created = await upsertTags(ctx.get(TagRepository), {
        userId: user.id,
        tags: ['rule', 'beside-rule', 'open'],
      });
      const lookup = new Map(created.map((item) => [item.value, item]));
      const { asset: suppressedAsset } = await ctx.newAsset({ ownerId: user.id });
      const { asset: visibleAsset } = await ctx.newAsset({ ownerId: user.id });

      await ctx.newTagAsset({
        tagIds: [lookup.get('rule')!.id, lookup.get('beside-rule')!.id],
        assetIds: [suppressedAsset.id],
      });
      await ctx.newTagAsset({ tagIds: [lookup.get('open')!.id], assetIds: [visibleAsset.id] });

      const locked = buildSuppressedAuth(user.id, [lookup.get('rule')!.id]);
      await expect(sut.getAll(locked)).resolves.toEqual([expect.objectContaining({ value: 'open' })]);
      await expect(sut.get(locked, lookup.get('beside-rule')!.id)).rejects.toThrow('Tag not found');
    });
  });

  describe('handleTagCleanup (empty tag pruning)', () => {
    it('deletes a standalone tag with no linked assets', async () => {
      const { sut, ctx } = createTagHarness();
      const { user } = await ctx.newUser();
      const repo = ctx.get(TagRepository);
      const [tag] = await upsertTags(repo, { userId: user.id, tags: ['tag-1'] });

      await expect(repo.getByValue(user.id, 'tag-1')).resolves.toEqual(expect.objectContaining({ id: tag.id }));
      await expect(sut.handleTagCleanup()).resolves.toBe(JobStatus.Success);
      await expect(repo.getByValue(user.id, 'tag-1')).resolves.toBeUndefined();
    });

    it('retains a standalone tag linked to at least one asset', async () => {
      const { sut, ctx } = createTagHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const repo = ctx.get(TagRepository);
      const [tag] = await upsertTags(repo, { userId: user.id, tags: ['tag-1'] });
      await ctx.newTagAsset({ tagIds: [tag.id], assetIds: [asset.id] });

      await expect(repo.getByValue(user.id, 'tag-1')).resolves.toEqual(expect.objectContaining({ id: tag.id }));
      await expect(sut.handleTagCleanup()).resolves.toBe(JobStatus.Success);
      await expect(repo.getByValue(user.id, 'tag-1')).resolves.toEqual(expect.objectContaining({ id: tag.id }));
    });

    it('deletes an empty child tag while retaining its tagged parent', async () => {
      const { sut, ctx } = createTagHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const repo = ctx.get(TagRepository);
      const [parentTag, childTag] = await upsertTags(repo, { userId: user.id, tags: ['parent', 'parent/child'] });
      await ctx.newTagAsset({ tagIds: [parentTag.id], assetIds: [asset.id] });

      await expect(repo.getByValue(user.id, 'parent')).resolves.toEqual(expect.objectContaining({ id: parentTag.id }));
      await expect(repo.getByValue(user.id, 'parent/child')).resolves.toEqual(
        expect.objectContaining({ id: childTag.id }),
      );
      await expect(sut.handleTagCleanup()).resolves.toBe(JobStatus.Success);
      await expect(repo.getByValue(user.id, 'parent')).resolves.toEqual(expect.objectContaining({ id: parentTag.id }));
      await expect(repo.getByValue(user.id, 'parent/child')).resolves.toBeUndefined();
    });

    it('retains both parent and child tags when only the child has linked assets', async () => {
      const { sut, ctx } = createTagHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const repo = ctx.get(TagRepository);
      const [parentTag, childTag] = await upsertTags(repo, { userId: user.id, tags: ['parent', 'parent/child'] });
      await ctx.newTagAsset({ tagIds: [childTag.id], assetIds: [asset.id] });

      await expect(repo.getByValue(user.id, 'parent')).resolves.toEqual(expect.objectContaining({ id: parentTag.id }));
      await expect(repo.getByValue(user.id, 'parent/child')).resolves.toEqual(
        expect.objectContaining({ id: childTag.id }),
      );
      await expect(sut.handleTagCleanup()).resolves.toBe(JobStatus.Success);
      await expect(repo.getByValue(user.id, 'parent')).resolves.toEqual(expect.objectContaining({ id: parentTag.id }));
      await expect(repo.getByValue(user.id, 'parent/child')).resolves.toEqual(
        expect.objectContaining({ id: childTag.id }),
      );
    });

    it('deletes both parent and child tags when neither has linked assets', async () => {
      const { sut, ctx } = createTagHarness();
      const { user } = await ctx.newUser();
      const repo = ctx.get(TagRepository);
      const [parentTag, childTag] = await upsertTags(repo, { userId: user.id, tags: ['parent', 'parent/child'] });

      await expect(repo.getByValue(user.id, 'parent')).resolves.toEqual(expect.objectContaining({ id: parentTag.id }));
      await expect(repo.getByValue(user.id, 'parent/child')).resolves.toEqual(
        expect.objectContaining({ id: childTag.id }),
      );
      await expect(sut.handleTagCleanup()).resolves.toBe(JobStatus.Success);
      await expect(repo.getByValue(user.id, 'parent/child')).resolves.toBeUndefined();
      await expect(repo.getByValue(user.id, 'parent')).resolves.toBeUndefined();
    });
  });
});
