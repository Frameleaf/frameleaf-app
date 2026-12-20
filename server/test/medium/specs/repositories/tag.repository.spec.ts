import { Kysely, sql } from 'kysely';
import { randomUUID } from 'node:crypto';
import { DATABASE_PARAMETER_CHUNK_SIZE } from 'src/decorators.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { TagRepository } from 'src/repositories/tag.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

let sharedDb: Kysely<DB>;

function createTagHarness(db: Kysely<DB> = sharedDb) {
  const { ctx } = newMediumService(BaseService, {
    database: db,
    real: [],
    mock: [LoggingRepository],
  });
  const repo = ctx.get(TagRepository);

  const fetchTagRow = (tagId: string) =>
    ctx.database
      .selectFrom('tag')
      .select(['userId', 'value', 'color', 'parentId'])
      .where('id', '=', tagId)
      .executeTakeFirst();

  const fetchClosures = (ancestorId: string) =>
    ctx.database
      .selectFrom('tag_closure')
      .select(['id_ancestor', 'id_descendant'])
      .where('id_ancestor', '=', ancestorId)
      .execute();

  const fetchAssetTagIds = async (assetId: string) => {
    const rows = await ctx.database.selectFrom('tag_asset').select('tagId').where('assetId', '=', assetId).execute();
    return rows.map(({ tagId }) => tagId);
  };

  return { ctx, repo, fetchTagRow, fetchClosures, fetchAssetTagIds };
}

beforeAll(async () => {
  sharedDb = await getKyselyDB();
});

describe(TagRepository.name, () => {
  afterEach(async () => {
    const { ctx } = createTagHarness();
    await ctx.database.deleteFrom('tag_closure').execute();
    await ctx.database.deleteFrom('tag_asset').execute();
    await ctx.database.deleteFrom('tag').execute();
  });

  describe('replaceAssetTags', () => {
    it('preserves all tag associations past PostgreSQL parameter and chunk limits', async () => {
      const { ctx, repo, fetchAssetTagIds } = createTagHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const totalTags = DATABASE_PARAMETER_CHUNK_SIZE + 1;

      const { rows } = await sql<{ id: string }>`
          INSERT INTO tag ("userId", value)
          SELECT ${user.id}::uuid, 'bulk-' || n FROM generate_series(1, ${totalTags}::int) n
          RETURNING id
        `.execute(ctx.database);
      const tagIds = rows.map(({ id }) => id);

      await repo.replaceAssetTags(asset.id, tagIds);
      expect(new Set(await fetchAssetTagIds(asset.id))).toEqual(new Set(tagIds));

      await ctx.database.deleteFrom('tag_asset').where('assetId', '=', asset.id).execute();

      const pinnedUpdateId = randomUUID();
      const upserted = await repo.upsertAssetIds(
        tagIds.map((tagId, idx) => ({
          tagId,
          assetId: asset.id,
          ...(idx === 0 && { updateId: pinnedUpdateId }),
        })),
      );

      expect(upserted).toHaveLength(totalTags);
      expect(new Set(upserted.map(({ tagId }) => tagId))).toEqual(new Set(tagIds));
      expect(upserted.find(({ tagId }) => tagId === tagIds[0])?.updateId).toBe(pinnedUpdateId);
    }, 30_000);

    it('deduplicates repeated tag IDs and clears associations on an empty array', async () => {
      const { ctx, repo } = createTagHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const tag = await repo.create({ userId: user.id, value: 'fixture' });

      await repo.replaceAssetTags(asset.id, [tag.id, tag.id]);
      await expect(repo.getAssetIds(tag.id, [asset.id])).resolves.toEqual(new Set([asset.id]));

      await repo.replaceAssetTags(asset.id, []);
      await expect(repo.getAssetIds(tag.id, [asset.id])).resolves.toEqual(new Set());
    });

    it('keeps existing tags intact if a replacement triggers a foreign-key failure', async () => {
      const { ctx, repo } = createTagHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const existingTag = await repo.create({ userId: user.id, value: 'retained' });

      await repo.replaceAssetTags(asset.id, [existingTag.id]);
      await expect(repo.replaceAssetTags(asset.id, [randomUUID()])).rejects.toThrow();
      await expect(repo.getAssetIds(existingTag.id, [asset.id])).resolves.toEqual(new Set([asset.id]));
    });
  });

  describe('create', () => {
    it('inserts a root tag together with its reflexive closure entry', async () => {
      const { ctx, repo, fetchTagRow, fetchClosures } = createTagHarness();
      const { user } = await ctx.newUser();

      const created = await repo.create({
        userId: user.id,
        value: 'tagA',
        color: '#000000',
      });

      await expect(fetchTagRow(created.id)).resolves.toEqual({
        userId: user.id,
        value: 'tagA',
        color: '#000000',
        parentId: null,
      });
      await expect(fetchClosures(created.id)).resolves.toEqual([
        { id_ancestor: created.id, id_descendant: created.id },
      ]);
    });

    it('inserts a child tag and links ancestor-descendant closures', async () => {
      const { ctx, repo, fetchTagRow, fetchClosures } = createTagHarness();
      const { user } = await ctx.newUser();

      const parent = await repo.create({
        userId: user.id,
        value: 'tagA',
        color: '#000000',
      });
      const child = await repo.create({
        userId: user.id,
        value: 'tagA/tagB',
        color: '#00FF00',
        parentId: parent.id,
      });

      await expect(fetchTagRow(parent.id)).resolves.toEqual({
        userId: user.id,
        value: 'tagA',
        color: '#000000',
        parentId: null,
      });
      await expect(fetchTagRow(child.id)).resolves.toEqual({
        userId: user.id,
        value: 'tagA/tagB',
        color: '#00FF00',
        parentId: parent.id,
      });

      await expect(fetchClosures(parent.id)).resolves.toEqual([
        { id_ancestor: parent.id, id_descendant: parent.id },
        { id_ancestor: parent.id, id_descendant: child.id },
      ]);
      await expect(fetchClosures(child.id)).resolves.toEqual([{ id_ancestor: child.id, id_descendant: child.id }]);
    });
  });

  describe('update', () => {
    it('changes a tag color without altering its value or hierarchy', async () => {
      const { ctx, repo, fetchTagRow } = createTagHarness();
      const { user } = await ctx.newUser();
      const { tag } = await ctx.newTag({ userId: user.id, value: 'tagA', color: '#000000' });

      await repo.update(tag.id, { color: '#FFFFFF' });

      await expect(fetchTagRow(tag.id)).resolves.toEqual({
        userId: user.id,
        value: 'tagA',
        color: '#FFFFFF',
        parentId: null,
      });
    });

    it('renames a top-level tag value', async () => {
      const { ctx, repo, fetchTagRow } = createTagHarness();
      const { user } = await ctx.newUser();
      const { tag } = await ctx.newTag({ userId: user.id, value: 'tagA', color: '#000000' });

      await repo.update(tag.id, { name: 'updatedTagA' });

      await expect(fetchTagRow(tag.id)).resolves.toEqual({
        userId: user.id,
        value: 'updatedTagA',
        color: '#000000',
        parentId: null,
      });
    });
  });

  describe('addAssetIds and upsertAssetIds', () => {
    it('chunks large duplicate asset lists without hitting protocol parameter limits', async () => {
      const { ctx, repo } = createTagHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const { tag } = await ctx.newTag({ userId: user.id, value: 'large' });

      const oversizedInput = Array.from({ length: DATABASE_PARAMETER_CHUNK_SIZE + 1 }, () => asset.id);
      await expect(repo.addAssetIds(tag.id, oversizedInput)).resolves.toBeUndefined();
      await expect(repo.getAssetIds(tag.id, [asset.id])).resolves.toEqual(new Set([asset.id]));
    });

    it('participates in an enclosing transaction and rolls back when that transaction aborts', async () => {
      const { ctx, repo } = createTagHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const { tag } = await ctx.newTag({ userId: user.id, value: 'outer-transaction' });

      await expect(
        ctx.database.transaction().execute(async (tx) => {
          const txRepo = new TagRepository(tx, ctx.get(LoggingRepository));
          const inserted = await txRepo.upsertAssetIds([{ tagId: tag.id, assetId: asset.id }]);
          expect(inserted.map(({ tagId }) => tagId)).toEqual([tag.id]);
          throw new Error('Fixture rollback');
        }),
      ).rejects.toThrow('Fixture rollback');

      await expect(repo.getAssetIds(tag.id, [asset.id])).resolves.toEqual(new Set());
    });

    it('aborts all preceding chunks when a later chunk violates a foreign key', async () => {
      const { ctx, repo } = createTagHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const { tag } = await ctx.newTag({ userId: user.id, value: 'rollback' });

      const batch = [
        ...Array.from({ length: DATABASE_PARAMETER_CHUNK_SIZE }, () => ({ tagId: tag.id, assetId: asset.id })),
        { tagId: randomUUID(), assetId: asset.id },
      ];

      await expect(repo.upsertAssetIds(batch)).rejects.toMatchObject({ code: '23503' });
      await expect(repo.getAssetIds(tag.id, [asset.id])).resolves.toEqual(new Set());
    });

    it('treats an already-linked tag-asset pair as idempotent', async () => {
      const { ctx, repo, fetchAssetTagIds } = createTagHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const { tag } = await ctx.newTag({ userId: user.id, value: 'trip' });

      await repo.upsertAssetIds([{ tagId: tag.id, assetId: asset.id }]);
      await expect(repo.addAssetIds(tag.id, [asset.id])).resolves.toBeUndefined();
      await expect(fetchAssetTagIds(asset.id)).resolves.toEqual([tag.id]);
    });
  });

  describe('removeAssetTagValues', () => {
    it('deletes only the specified tag values belonging to the asset owner', async () => {
      const { ctx, repo, fetchAssetTagIds } = createTagHarness();
      const { user: owner } = await ctx.newUser();
      const { user: collaborator } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: owner.id });

      const { tag: extractedTag } = await ctx.newTag({ userId: owner.id, value: 'fromFile' });
      const { tag: manualTag } = await ctx.newTag({ userId: owner.id, value: 'addedLater' });
      const { tag: otherOwnerTag } = await ctx.newTag({ userId: collaborator.id, value: 'fromFile' });

      await repo.upsertAssetIds([
        { tagId: extractedTag.id, assetId: asset.id },
        { tagId: manualTag.id, assetId: asset.id },
        { tagId: otherOwnerTag.id, assetId: asset.id },
      ]);

      await repo.removeAssetTagValues(asset.id, owner.id, ['fromFile']);
      await repo.removeAssetTagValues(asset.id, owner.id, []);

      const remainingIds = await fetchAssetTagIds(asset.id);
      expect(remainingIds.toSorted()).toEqual([manualTag.id, otherOwnerTag.id].toSorted());
    });
  });

  describe('delete', () => {
    it('removes a single leaf tag', async () => {
      const { ctx, repo, fetchTagRow } = createTagHarness();
      const { user } = await ctx.newUser();
      const { tag } = await ctx.newTag({ userId: user.id, value: 'tagA', color: '#000000' });

      await expect(fetchTagRow(tag.id)).resolves.toEqual({
        userId: user.id,
        value: 'tagA',
        color: '#000000',
        parentId: null,
      });

      await repo.delete(tag.id);
      await expect(fetchTagRow(tag.id)).resolves.toBeUndefined();
    });

    it('cascades deletion across an entire multi-branch tag subtree', async () => {
      const { ctx, repo } = createTagHarness();
      const { user } = await ctx.newUser();

      const { tag: root } = await ctx.newTag({ userId: user.id, value: 'tagA', color: '#000000' });
      const { tag: branchB } = await ctx.newTag({
        userId: user.id,
        value: 'tagA/tagB',
        color: '#00FF00',
        parentId: root.id,
      });
      const { tag: leafC } = await ctx.newTag({
        userId: user.id,
        value: 'tagA/tagB/tagC',
        color: '#0000FF',
        parentId: branchB.id,
      });
      const { tag: branchD } = await ctx.newTag({
        userId: user.id,
        value: 'tagA/tagD',
        color: '#FFFF00',
        parentId: root.id,
      });
      const { tag: leafE } = await ctx.newTag({
        userId: user.id,
        value: 'tagA/tagD/tagE',
        color: '#FF00FF',
        parentId: branchD.id,
      });

      const treeIds = [root.id, branchB.id, leafC.id, branchD.id, leafE.id];
      const beforeDelete = await ctx.database
        .selectFrom('tag')
        .select(['userId', 'value', 'color', 'parentId'])
        .where('id', 'in', treeIds)
        .execute();

      expect(beforeDelete).toEqual(
        expect.arrayContaining([
          { userId: user.id, value: 'tagA', color: '#000000', parentId: null },
          { userId: user.id, value: 'tagA/tagB', color: '#00FF00', parentId: root.id },
          { userId: user.id, value: 'tagA/tagB/tagC', color: '#0000FF', parentId: branchB.id },
          { userId: user.id, value: 'tagA/tagD', color: '#FFFF00', parentId: root.id },
          { userId: user.id, value: 'tagA/tagD/tagE', color: '#FF00FF', parentId: branchD.id },
        ]),
      );

      await repo.delete(root.id);

      await expect(
        ctx.database.selectFrom('tag').where('id', 'in', treeIds).executeTakeFirst(),
      ).resolves.toBeUndefined();
    });

    it('preserves unrelated tags outside the deleted hierarchy', async () => {
      const { ctx, repo } = createTagHarness();
      const { user } = await ctx.newUser();

      const { tag: root } = await ctx.newTag({ userId: user.id, value: 'tagA', color: '#000000' });
      const { tag: child } = await ctx.newTag({
        userId: user.id,
        value: 'tagA/tagB',
        color: '#00FF00',
        parentId: root.id,
      });
      const { tag: unrelated } = await ctx.newTag({ userId: user.id, value: 'tagC', color: '#0000FF' });

      const allBefore = await ctx.database
        .selectFrom('tag')
        .select(['userId', 'value', 'color', 'parentId'])
        .where('id', 'in', [root.id, child.id, unrelated.id])
        .execute();
      expect(allBefore).toEqual(
        expect.arrayContaining([
          { userId: user.id, value: 'tagA', color: '#000000', parentId: null },
          { userId: user.id, value: 'tagA/tagB', color: '#00FF00', parentId: root.id },
          { userId: user.id, value: 'tagC', color: '#0000FF', parentId: null },
        ]),
      );

      await repo.delete(root.id);

      await expect(
        ctx.database.selectFrom('tag').select(['userId', 'value', 'color', 'parentId']).execute(),
      ).resolves.toEqual([{ userId: user.id, value: 'tagC', color: '#0000FF', parentId: null }]);
    });
  });
});
