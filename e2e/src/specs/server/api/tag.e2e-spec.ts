import {
  AssetMediaResponseDto,
  createTag,
  getAllTags,
  LoginResponseDto,
  Permission,
  tagAssets,
  TagCreateDto,
  TagResponseDto,
  upsertTags,
} from '@frameleaf/sdk';
import { withApiAssetReadiness } from 'src/api-asset-readiness.js';
import { createUserDto } from 'src/fixtures.js';
import { errorDto } from 'src/responses.js';
import { app, asBearerAuth, utils } from 'src/utils.js';
import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

const MISSING_TAG_UUID = '00000000-0000-4000-8000-000000000000';
const RESET_BUDGET_MS = process.env.CI ? 98_000 : 48_000;

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

const makeTag = (token: string, tagCreateDto: TagCreateDto) =>
  createTag({ tagCreateDto }, { headers: asBearerAuth(token) });

const upsertTagPaths = (token: string, tags: string[]) =>
  upsertTags({ tagUpsertDto: { tags } }, { headers: asBearerAuth(token) });

const mergeTag = (token: string, sourceId: string, targetId: string) =>
  request(app).post(`/tags/${sourceId}/merge`).set(bearer(token)).send({ targetId });

const expectedTagShape = (fields: { name: string; value: string; parentId?: string }) => ({
  id: expect.any(String),
  ...fields,
  createdAt: expect.any(String),
  updatedAt: expect.any(String),
});

// Sidecar writes re-enqueue metadata extraction; drain both queues before mutating or resetting tags.
const drainTagQueues = async (adminToken: string, signal?: AbortSignal) => {
  await utils.waitForQueueFinish(adminToken, 'sidecar', undefined, signal);
  await utils.waitForQueueFinish(adminToken, 'metadataExtraction', undefined, signal);
};

describe('Tag API (/tags)', () => {
  let adminAccount: LoginResponseDto;
  let memberAccount: LoginResponseDto;
  let memberAsset: AssetMediaResponseDto;

  beforeAll(async () => {
    await utils.resetDatabase();
    adminAccount = await utils.adminSetup();
    memberAccount = await utils.userSetup(adminAccount.accessToken, createUserDto.user1);
    memberAsset = await utils.createAsset(memberAccount.accessToken);
  });

  beforeEach(
    withApiAssetReadiness(RESET_BUDGET_MS, async (signal) => {
      await drainTagQueues(adminAccount.accessToken, signal);
      await utils.resetDatabase(['tag'], signal);
    }),
    RESET_BUDGET_MS,
  );

  describe('creating tags (POST /tags)', () => {
    it('creates a tag when authenticated with a tag.create API key', async () => {
      const { secret } = await utils.createApiKey(memberAccount.accessToken, [Permission.TagCreate]);
      const res = await request(app).post('/tags').set('x-api-key', secret).send({ name: 'TagA' });

      expect(res.status).toBe(201);
      expect(res.body).toEqual(expectedTagShape({ name: 'TagA', value: 'TagA' }));
    });

    it('creates flat, per-user duplicate-named, idempotent, and nested tags', async () => {
      const adminRes = await request(app).post('/tags').set(bearer(adminAccount.accessToken)).send({ name: 'TagA' });
      expect(adminRes.status).toBe(201);
      expect(adminRes.body).toEqual(expectedTagShape({ name: 'TagA', value: 'TagA' }));

      const memberRes = await request(app).post('/tags').set(bearer(memberAccount.accessToken)).send({ name: 'TagA' });
      expect(memberRes.status).toBe(201);
      expect(memberRes.body).toEqual(expectedTagShape({ name: 'TagA', value: 'TagA' }));

      // FL-46: re-creating an existing tag name returns the existing tag unchanged
      const repeated = await request(app)
        .post('/tags')
        .set(bearer(adminAccount.accessToken))
        .send({ name: 'TagA', color: '#00ff00' });
      expect(repeated.status).toBe(201);
      expect(repeated.body).toEqual(expect.objectContaining({ id: adminRes.body.id, name: 'TagA', value: 'TagA' }));
      expect(repeated.body.color).toBeUndefined();

      const childRes = await request(app)
        .post('/tags')
        .set(bearer(adminAccount.accessToken))
        .send({ name: 'TagB', parentId: adminRes.body.id });
      expect(childRes.status).toBe(201);
      expect(childRes.body).toEqual(expectedTagShape({ parentId: adminRes.body.id, name: 'TagB', value: 'TagA/TagB' }));
    });
  });

  describe('listing tags (GET /tags)', () => {
    it('returns an empty array initially and lists flat tags once created', async () => {
      const emptyRes = await request(app).get('/tags').set(bearer(adminAccount.accessToken));
      expect(emptyRes.status).toBe(200);
      expect(emptyRes.body).toEqual([]);

      const created = await Promise.all([
        makeTag(adminAccount.accessToken, { name: 'TagA' }),
        makeTag(adminAccount.accessToken, { name: 'TagB' }),
        makeTag(adminAccount.accessToken, { name: 'TagC' }),
      ]);

      const listRes = await request(app).get('/tags').set(bearer(adminAccount.accessToken));
      expect(listRes.status).toBe(200);
      expect(listRes.body).toHaveLength(3);
      expect(listRes.body).toEqual(created);
    });

    it('returns nested tag hierarchies with parent references', async () => {
      await upsertTagPaths(adminAccount.accessToken, ['TagA/TagB/TagC', 'TagD']);
      const res = await request(app).get('/tags').set(bearer(adminAccount.accessToken));

      expect(res.status).toBe(200);
      const list = res.body as TagResponseDto[];
      expect(list).toHaveLength(4);

      const byValue = new Map(list.map((tag) => [tag.value, tag]));
      const nodeA = byValue.get('TagA')!;
      const nodeB = byValue.get('TagA/TagB')!;
      const nodeC = byValue.get('TagA/TagB/TagC')!;
      const nodeD = byValue.get('TagD')!;

      expect(nodeA).toEqual(expect.objectContaining({ name: 'TagA', value: 'TagA' }));
      expect(nodeB).toEqual(expect.objectContaining({ name: 'TagB', value: 'TagA/TagB', parentId: nodeA.id }));
      expect(nodeC).toEqual(expect.objectContaining({ name: 'TagC', value: 'TagA/TagB/TagC', parentId: nodeB.id }));
      expect(nodeD).toEqual(expect.objectContaining({ name: 'TagD', value: 'TagD' }));
    });
  });

  describe('tag statistics (GET /tags/statistics, FL-46)', () => {
    it('requires authentication', async () => {
      const res = await request(app).get('/tags/statistics');
      expect(res.status).toBe(401);
    });

    it('rolls up visible subtag items while excluding archived and trashed assets', async () => {
      const [rockies] = await upsertTagPaths(memberAccount.accessToken, ['trips/rockies']);
      const [trips] = await upsertTagPaths(memberAccount.accessToken, ['trips']);
      await upsertTagPaths(memberAccount.accessToken, ['empty']);

      const visible = await utils.createAsset(memberAccount.accessToken);
      const topLevel = await utils.createAsset(memberAccount.accessToken);
      const archived = await utils.createAsset(memberAccount.accessToken);
      const trashed = await utils.createAsset(memberAccount.accessToken);

      await utils.archiveAssets(memberAccount.accessToken, [archived.id]);
      await utils.deleteAssets(memberAccount.accessToken, [trashed.id]);
      await utils.tagAssets(memberAccount.accessToken, rockies.id, [visible.id, archived.id, trashed.id]);
      await utils.tagAssets(memberAccount.accessToken, trips.id, [topLevel.id]);

      const res = await request(app).get('/tags/statistics').set(bearer(memberAccount.accessToken));
      expect(res.status).toBe(200);
      expect(res.body).toHaveLength(2);
      expect(res.body).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: trips.id, count: 1, total: 2 }),
          expect.objectContaining({ id: rockies.id, count: 1, total: 1 }),
        ]),
      );
    });

    it('does not include another user’s tag counts', async () => {
      const [mine] = await upsertTagPaths(memberAccount.accessToken, ['mine']);
      await utils.tagAssets(memberAccount.accessToken, mine.id, [memberAsset.id]);

      const res = await request(app).get('/tags/statistics').set(bearer(adminAccount.accessToken));
      expect(res.status).toBe(200);
      expect(res.body).toEqual([]);
    });
  });

  describe('upserting tags (PUT /tags)', () => {
    it('upserts nested tag paths cleanly even under concurrent requests', async () => {
      const res = await request(app)
        .put('/tags')
        .set(bearer(memberAccount.accessToken))
        .send({ tags: ['TagA/TagB/TagC/TagD'] });
      expect(res.status).toBe(200);
      expect(res.body).toEqual([expect.objectContaining({ name: 'TagD', value: 'TagA/TagB/TagC/TagD' })]);

      const concurrent = await Promise.all(
        Array.from({ length: 4 }, () => upsertTagPaths(adminAccount.accessToken, ['TagA/TagB/TagC/TagD'])),
      );
      const [canonical] = concurrent[0];
      for (const [candidate] of concurrent) {
        expect(candidate).toMatchObject({
          id: canonical.id,
          parentId: canonical.parentId,
          createdAt: canonical.createdAt,
          name: 'TagD',
          value: 'TagA/TagB/TagC/TagD',
        });
      }
    });
  });

  describe('bulk tagging (PUT /tags/assets)', () => {
    it.each([
      {
        label: 'skips foreign assets',
        setup: async () => {
          const [t1, t2, t3, own, foreign] = await Promise.all([
            makeTag(memberAccount.accessToken, { name: 'TagA' }),
            makeTag(memberAccount.accessToken, { name: 'TagB' }),
            makeTag(memberAccount.accessToken, { name: 'TagC' }),
            utils.createAsset(memberAccount.accessToken),
            utils.createAsset(adminAccount.accessToken),
          ]);
          return { tagIds: [t1.id, t2.id, t3.id], assetIds: [own.id, foreign.id], expectedCount: 3 };
        },
      },
      {
        label: 'skips foreign tags',
        setup: async () => {
          const [t1, t2, foreignTag, a1, a2] = await Promise.all([
            makeTag(memberAccount.accessToken, { name: 'TagA' }),
            makeTag(memberAccount.accessToken, { name: 'TagB' }),
            makeTag(adminAccount.accessToken, { name: 'TagC' }),
            utils.createAsset(memberAccount.accessToken),
            utils.createAsset(memberAccount.accessToken),
          ]);
          return { tagIds: [t1.id, t2.id, foreignTag.id], assetIds: [a1.id, a2.id], expectedCount: 4 };
        },
      },
      {
        label: 'tags all owned asset/tag combinations',
        setup: async () => {
          const [t1, t2, t3, a1, a2] = await Promise.all([
            makeTag(memberAccount.accessToken, { name: 'TagA' }),
            makeTag(memberAccount.accessToken, { name: 'TagB' }),
            makeTag(memberAccount.accessToken, { name: 'TagC' }),
            utils.createAsset(memberAccount.accessToken),
            utils.createAsset(memberAccount.accessToken),
          ]);
          return { tagIds: [t1.id, t2.id, t3.id], assetIds: [a1.id, a2.id], expectedCount: 6 };
        },
      },
    ])('$label', async ({ setup }) => {
      const { tagIds, assetIds, expectedCount } = await setup();
      const res = await request(app)
        .put('/tags/assets')
        .set(bearer(memberAccount.accessToken))
        .send({ tagIds, assetIds });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ count: expectedCount });
    });
  });

  describe('tag detail, update, and deletion (/tags/:id)', () => {
    it('returns details for both top-level and deeply nested tags', async () => {
      const tA = await makeTag(memberAccount.accessToken, { name: 'TagA' });
      const flatRes = await request(app).get(`/tags/${tA.id}`).set(bearer(memberAccount.accessToken));
      expect(flatRes.status).toBe(200);
      expect(flatRes.body).toEqual(expectedTagShape({ name: 'TagA', value: 'TagA' }));

      const tB = await makeTag(memberAccount.accessToken, { name: 'TagB', parentId: tA.id });
      const tC = await makeTag(memberAccount.accessToken, { name: 'TagC', parentId: tB.id });
      const tD = await makeTag(memberAccount.accessToken, { name: 'TagD', parentId: tC.id });

      const deepRes = await request(app).get(`/tags/${tD.id}`).set(bearer(memberAccount.accessToken));
      expect(deepRes.status).toBe(200);
      expect(deepRes.body).toEqual(expectedTagShape({ parentId: tC.id, name: 'TagD', value: 'TagA/TagB/TagC/TagD' }));
    });

    it.each(['#000000', '000000'])('normalizes color updates (%s -> #000000)', async (colorInput) => {
      const tag = await makeTag(memberAccount.accessToken, { name: 'tagA' });
      const res = await request(app)
        .put(`/tags/${tag.id}`)
        .set(bearer(memberAccount.accessToken))
        .send({ color: colorInput });
      expect(res.status).toBe(200);
      expect(res.body).toEqual(expect.objectContaining({ color: '#000000' }));
    });

    it('promotes a nested tag and its descendants to root level', async () => {
      const tA = await makeTag(memberAccount.accessToken, { name: 'TagA' });
      const tB = await makeTag(memberAccount.accessToken, { name: 'TagB', parentId: tA.id });
      const tC = await makeTag(memberAccount.accessToken, { name: 'TagC', parentId: tB.id });

      const res = await request(app)
        .put(`/tags/${tB.id}`)
        .set(bearer(memberAccount.accessToken))
        .send({ parentId: null });
      expect(res.status).toBe(200);
      expect(res.body).toEqual(expect.objectContaining({ id: tB.id, value: 'TagB' }));
      expect(res.body.parentId).toBeUndefined();

      const remaining = await getAllTags({ headers: asBearerAuth(memberAccount.accessToken) });
      expect(remaining).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: tA.id, value: 'TagA' }),
          expect.objectContaining({ id: tC.id, value: 'TagB/TagC', parentId: tB.id }),
        ]),
      );
    });

    it('prevents moving a tag beneath one of its own children', async () => {
      const tA = await makeTag(memberAccount.accessToken, { name: 'TagA' });
      const tB = await makeTag(memberAccount.accessToken, { name: 'TagB', parentId: tA.id });

      const res = await request(app)
        .put(`/tags/${tA.id}`)
        .set(bearer(memberAccount.accessToken))
        .send({ parentId: tB.id });
      expect(res.status).toBe(400);
      expect(res.body).toEqual(errorDto.badRequest('A tag cannot be moved under itself or one of its descendants'));
    });

    it('deletes standalone, root (cascading), and leaf tags cleanly', async () => {
      const solo = await makeTag(memberAccount.accessToken, { name: 'Solo' });
      const soloRes = await request(app).delete(`/tags/${solo.id}`).set(bearer(memberAccount.accessToken));
      expect(soloRes.status).toBe(204);

      const rootA = await makeTag(memberAccount.accessToken, { name: 'TagA' });
      await makeTag(memberAccount.accessToken, { name: 'TagB', parentId: rootA.id });
      const rootARes = await request(app).delete(`/tags/${rootA.id}`).set(bearer(memberAccount.accessToken));
      expect(rootARes.status).toBe(204);
      await expect(getAllTags({ headers: asBearerAuth(memberAccount.accessToken) })).resolves.toHaveLength(0);

      const rootB = await makeTag(memberAccount.accessToken, { name: 'TagA' });
      const leafB = await makeTag(memberAccount.accessToken, { name: 'TagB', parentId: rootB.id });
      const leafBRes = await request(app).delete(`/tags/${leafB.id}`).set(bearer(memberAccount.accessToken));
      expect(leafBRes.status).toBe(204);
      await expect(getAllTags({ headers: asBearerAuth(memberAccount.accessToken) })).resolves.toEqual([rootB]);
    });
  });

  describe('merging tags (POST /tags/:id/merge)', () => {
    it('requires authentication and targetId validation', async () => {
      const [src, dst] = await Promise.all([
        makeTag(memberAccount.accessToken, { name: 'TagA' }),
        makeTag(memberAccount.accessToken, { name: 'TagB' }),
      ]);

      const unauth = await request(app).post(`/tags/${src.id}/merge`).send({ targetId: dst.id });
      expect(unauth.status).toBe(401);

      const missingTarget = await request(app)
        .post(`/tags/${src.id}/merge`)
        .set(bearer(memberAccount.accessToken))
        .send({});
      expect(missingTarget.status).toBe(400);
    });

    it('requires both tag.delete and tag.update permissions on an API key', async () => {
      const [src, dst] = await Promise.all([
        makeTag(memberAccount.accessToken, { name: 'TagA' }),
        makeTag(memberAccount.accessToken, { name: 'TagB' }),
      ]);

      const callWithPerms = async (permissions: Permission[]) => {
        const { secret } = await utils.createApiKey(memberAccount.accessToken, permissions);
        return request(app).post(`/tags/${src.id}/merge`).set('x-api-key', secret).send({ targetId: dst.id });
      };

      const onlyUpdate = await callWithPerms([Permission.TagUpdate]);
      expect(onlyUpdate.status).toBe(403);
      expect(onlyUpdate.body).toEqual(errorDto.forbidden('Missing required permission: tag.delete'));

      const onlyDelete = await callWithPerms([Permission.TagDelete]);
      expect(onlyDelete.status).toBe(403);
      expect(onlyDelete.body).toEqual(errorDto.forbidden('Missing required permission: tag.update'));
      await expect(getAllTags({ headers: asBearerAuth(memberAccount.accessToken) })).resolves.toHaveLength(2);

      const complete = await callWithPerms([Permission.TagDelete, Permission.TagUpdate]);
      expect(complete.status).toBe(200);
      expect(complete.body).toEqual(expect.objectContaining({ id: dst.id, value: 'TagB' }));
    });

    it('reassigns assets, reparents child tags, updates counts, and removes the source tag', async () => {
      const src = await makeTag(memberAccount.accessToken, { name: 'TagA' });
      const child = await makeTag(memberAccount.accessToken, { name: 'Inside', parentId: src.id });
      const dst = await makeTag(memberAccount.accessToken, { name: 'TagB', color: '#5794f7' });

      const sharedAsset = await utils.createAsset(memberAccount.accessToken);
      const childAsset = await utils.createAsset(memberAccount.accessToken);
      const archivedAsset = await utils.createAsset(memberAccount.accessToken);
      await utils.archiveAssets(memberAccount.accessToken, [archivedAsset.id]);

      await utils.tagAssets(memberAccount.accessToken, src.id, [memberAsset.id, sharedAsset.id, archivedAsset.id]);
      await utils.tagAssets(memberAccount.accessToken, dst.id, [sharedAsset.id]);
      await utils.tagAssets(memberAccount.accessToken, child.id, [childAsset.id]);
      await drainTagQueues(adminAccount.accessToken);

      const res = await mergeTag(memberAccount.accessToken, src.id, dst.id);
      expect(res.status).toBe(200);
      expect(res.body).toEqual(expect.objectContaining({ id: dst.id, name: 'TagB', value: 'TagB', color: '#5794f7' }));
      expect(res.body.parentId).toBeUndefined();

      const remaining = await getAllTags({ headers: asBearerAuth(memberAccount.accessToken) });
      expect(remaining).toHaveLength(2);
      expect(remaining).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: dst.id, value: 'TagB' }),
          expect.objectContaining({ id: child.id, value: 'TagB/Inside', parentId: dst.id }),
        ]),
      );

      const stats = await request(app).get('/tags/statistics').set(bearer(memberAccount.accessToken));
      expect(stats.body).toHaveLength(2);
      expect(stats.body).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: dst.id, count: 2, total: 3 }),
          expect.objectContaining({ id: child.id, count: 1, total: 1 }),
        ]),
      );

      for (const assetId of [memberAsset.id, sharedAsset.id, archivedAsset.id]) {
        const info = await utils.getAssetInfo(memberAccount.accessToken, assetId);
        expect(info.tags?.map((tag) => tag.value)).toEqual(['TagB']);
      }
      const childInfo = await utils.getAssetInfo(memberAccount.accessToken, childAsset.id);
      expect(childInfo.tags?.map((tag) => tag.value)).toEqual(['TagB/Inside']);

      const gone = await request(app).get(`/tags/${src.id}`).set(bearer(memberAccount.accessToken));
      expect(gone.status).toBe(404);
    });

    it('recursively merges colliding child tag names', async () => {
      const src = await makeTag(memberAccount.accessToken, { name: 'TagA' });
      const srcChild = await makeTag(memberAccount.accessToken, { name: 'Same', parentId: src.id });
      const grandChild = await makeTag(memberAccount.accessToken, { name: 'Deeper', parentId: srcChild.id });
      const dst = await makeTag(memberAccount.accessToken, { name: 'TagB' });
      const dstChild = await makeTag(memberAccount.accessToken, { name: 'Same', parentId: dst.id });

      await utils.tagAssets(memberAccount.accessToken, srcChild.id, [memberAsset.id]);
      await drainTagQueues(adminAccount.accessToken);

      const res = await mergeTag(memberAccount.accessToken, src.id, dst.id);
      expect(res.status).toBe(200);

      const remaining = await getAllTags({ headers: asBearerAuth(memberAccount.accessToken) });
      expect(remaining.map(({ id, value }) => [id, value])).toEqual([
        [dst.id, 'TagB'],
        [dstChild.id, 'TagB/Same'],
        [grandChild.id, 'TagB/Same/Deeper'],
      ]);
      const asset = await utils.getAssetInfo(memberAccount.accessToken, memberAsset.id);
      expect(asset.tags?.map((tag) => tag.id)).toEqual([dstChild.id]);
    });

    it('rejects self-merges and merges into a descendant', async () => {
      const parent = await makeTag(memberAccount.accessToken, { name: 'TagA' });
      const child = await makeTag(memberAccount.accessToken, { name: 'TagB', parentId: parent.id });

      for (const invalidTarget of [parent.id, child.id]) {
        const res = await mergeTag(memberAccount.accessToken, parent.id, invalidTarget);
        expect(res.status).toBe(400);
        expect(res.body).toEqual(errorDto.badRequest('A tag cannot be merged into itself or one of its descendants'));
      }
      await expect(getAllTags({ headers: asBearerAuth(memberAccount.accessToken) })).resolves.toHaveLength(2);
    });

    it('treats foreign or non-existent tags as 404 in either merge role', async () => {
      const own = await makeTag(memberAccount.accessToken, { name: 'Mine' });
      const foreign = await makeTag(adminAccount.accessToken, { name: 'Theirs' });

      for (const [srcId, dstId] of [
        [own.id, foreign.id],
        [foreign.id, own.id],
        [own.id, MISSING_TAG_UUID],
      ]) {
        const res = await mergeTag(memberAccount.accessToken, srcId, dstId);
        expect(res.status).toBe(404);
        expect(res.body).toEqual(errorDto.notFound('Tag not found'));
      }
      await expect(getAllTags({ headers: asBearerAuth(memberAccount.accessToken) })).resolves.toEqual([own]);
      await expect(getAllTags({ headers: asBearerAuth(adminAccount.accessToken) })).resolves.toEqual([foreign]);
    });
  });

  describe('single-tag asset membership (/tags/:id/assets)', () => {
    it('tags an owned asset and rejects tagging into another user’s tag', async () => {
      const ownTag = await makeTag(memberAccount.accessToken, { name: 'TagA' });
      const ok = await request(app)
        .put(`/tags/${ownTag.id}/assets`)
        .set(bearer(memberAccount.accessToken))
        .send({ ids: [memberAsset.id] });
      expect(ok.status).toBe(200);
      expect(ok.body).toEqual([expect.objectContaining({ id: memberAsset.id, success: true })]);

      const foreignTag = await makeTag(adminAccount.accessToken, { name: 'TagA' });
      const denied = await request(app)
        .put(`/tags/${foreignTag.id}/assets`)
        .set(bearer(memberAccount.accessToken))
        .send({ ids: [memberAsset.id] });
      expect(denied.status).toBe(404);
      expect(denied.body).toEqual(errorDto.notFound('Tag not found'));
    });

    // FL-36: mixed/stale batch returns per-item outcomes instead of aborting
    it('reports per-item status for mixed owned, foreign, and missing assets', async () => {
      const tag = await makeTag(memberAccount.accessToken, { name: 'TagMixed' });
      const [ownAsset, foreignAsset] = await Promise.all([
        utils.createAsset(memberAccount.accessToken),
        utils.createAsset(adminAccount.accessToken),
      ]);

      const res = await request(app)
        .put(`/tags/${tag.id}/assets`)
        .set(bearer(memberAccount.accessToken))
        .send({ ids: [ownAsset.id, foreignAsset.id, MISSING_TAG_UUID] });

      expect(res.status).toBe(200);
      expect(res.body).toEqual([
        expect.objectContaining({ id: ownAsset.id, success: true }),
        expect.objectContaining({ id: foreignAsset.id, success: false, error: 'no_permission' }),
        expect.objectContaining({ id: MISSING_TAG_UUID, success: false, error: 'no_permission' }),
      ]);
    });

    it('marks duplicate asset ids in a single add request', async () => {
      const tag = await makeTag(memberAccount.accessToken, { name: 'TagA' });
      const res = await request(app)
        .put(`/tags/${tag.id}/assets`)
        .set(bearer(memberAccount.accessToken))
        .send({ ids: [memberAsset.id, memberAsset.id] });

      expect(res.status).toBe(200);
      expect(res.body).toEqual([
        expect.objectContaining({ id: memberAsset.id, success: true }),
        expect.objectContaining({ id: memberAsset.id, success: false, error: 'duplicate' }),
      ]);
    });

    it('removes an owned asset from an owned tag', async () => {
      const tag = await makeTag(memberAccount.accessToken, { name: 'TagA' });
      await tagAssets(
        { id: tag.id, bulkIdsDto: { ids: [memberAsset.id] } },
        { headers: asBearerAuth(memberAccount.accessToken) },
      );

      const res = await request(app)
        .delete(`/tags/${tag.id}/assets`)
        .set(bearer(memberAccount.accessToken))
        .send({ ids: [memberAsset.id] });
      expect(res.status).toBe(200);
      expect(res.body).toEqual([expect.objectContaining({ id: memberAsset.id, success: true })]);
    });

    it.skip('reports duplicate removals cleanly', async () => {
      const tag = await makeTag(memberAccount.accessToken, { name: 'TagA' });
      await tagAssets(
        { id: tag.id, bulkIdsDto: { ids: [memberAsset.id] } },
        { headers: asBearerAuth(memberAccount.accessToken) },
      );

      const res = await request(app)
        .delete(`/tags/${tag.id}/assets`)
        .set(bearer(memberAccount.accessToken))
        .send({ ids: [memberAsset.id, memberAsset.id] });
      expect(res.status).toBe(200);
      expect(res.body).toEqual([
        expect.objectContaining({ id: memberAsset.id, success: true }),
        expect.objectContaining({ id: memberAsset.id, success: false, error: 'not_found' }),
      ]);
    });
  });
});
