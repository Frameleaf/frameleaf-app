import type { LoginResponseDto } from '@frameleaf/sdk';
import { searchStacks } from '@frameleaf/sdk';
import { createUserDto } from 'src/fixtures.js';
import { app, asBearerAuth, utils } from 'src/utils.js';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

const UNKNOWN_UUID = '00000000-0000-4000-8000-000000000000';

describe('Asset stacks (/stacks)', () => {
  let adminAccount: LoginResponseDto;
  let memberAccount: LoginResponseDto;

  const authOf = (account: LoginResponseDto) => ({ Authorization: `Bearer ${account.accessToken}` });
  const postStack = (account: LoginResponseDto, assetIds: string[]) =>
    request(app).post('/stacks').set(authOf(account)).send({ assetIds });
  const uploadBatch = (account: LoginResponseDto, count: number) =>
    Promise.all(Array.from({ length: count }, () => utils.createAsset(account.accessToken)));

  beforeAll(async () => {
    await utils.resetDatabase();
    adminAccount = await utils.adminSetup();
    memberAccount = await utils.userSetup(adminAccount.accessToken, createUserDto.user1);
  });

  describe('creating and merging stacks', () => {
    it('creates a manual stack from owned assets', async () => {
      const [first, second] = await uploadBatch(memberAccount, 2);
      const res = await postStack(memberAccount, [first.id, second.id]);

      expect(res.status).toBe(201);
      expect(res.body).toEqual({
        id: expect.any(String),
        primaryAssetId: first.id,
        assets: [expect.objectContaining({ id: first.id }), expect.objectContaining({ id: second.id })],
        isAutomatic: false,
      });
    });

    // FL-36: stack creation is atomic and rejects foreign or missing ids
    it('rejects stacks containing foreign or non-existent assets', async () => {
      const [own, foreign] = await Promise.all([
        utils.createAsset(memberAccount.accessToken),
        utils.createAsset(adminAccount.accessToken),
      ]);

      const foreignRes = await postStack(memberAccount, [own.id, foreign.id]);
      expect(foreignRes.status).toBe(400);
      const missingRes = await postStack(memberAccount, [own.id, UNKNOWN_UUID]);
      expect(missingRes.status).toBe(400);
    });

    it('merges overlapping assets into an existing stack without creating a duplicate stack', async () => {
      const [first, second, third] = await uploadBatch(memberAccount, 3);
      const initialStack = await postStack(memberAccount, [first.id, second.id]);
      expect(initialStack.status).toBe(201);

      const priorStacks = await searchStacks({}, { headers: asBearerAuth(memberAccount.accessToken) });
      const priorCount = priorStacks.length;
      const merged = await postStack(memberAccount, [first.id, third.id]);

      expect(merged.status).toBe(201);
      expect(merged.body).toEqual({
        id: expect.any(String),
        primaryAssetId: first.id,
        assets: expect.arrayContaining([
          expect.objectContaining({ id: first.id }),
          expect.objectContaining({ id: second.id }),
          expect.objectContaining({ id: third.id }),
        ]),
        isAutomatic: false,
      });

      const current = await searchStacks({}, { headers: asBearerAuth(memberAccount.accessToken) });
      expect(current).toHaveLength(priorCount);
    });
  });

  // FL-953: stacking only collapses timeline display; albums and metadata search include all stack members
  it('keeps every stacked photo searchable and listed in albums', async () => {
    const [first, second] = await uploadBatch(memberAccount, 2);
    await postStack(memberAccount, [first.id, second.id]).expect(201);

    const album = await utils.createAlbum(memberAccount.accessToken, {
      albumName: 'Burst',
      assetIds: [first.id, second.id],
    });

    const albumRes = await request(app)
      .post('/search/metadata')
      .set(authOf(memberAccount))
      .send({ albumIds: [album.id] })
      .expect(200);
    expect(albumRes.body.assets.items.map(({ id }: { id: string }) => id)).toEqual(
      expect.arrayContaining([first.id, second.id]),
    );
    expect(albumRes.body.assets.items).toHaveLength(2);

    const singleRes = await request(app)
      .post('/search/metadata')
      .set(authOf(memberAccount))
      .send({ id: second.id })
      .expect(200);
    expect(singleRes.body.assets.items).toEqual([expect.objectContaining({ id: second.id })]);
  });

  describe('reading stack details via asset and stack endpoints', () => {
    it.each([
      { role: 'primary', idx: 0 },
      { role: 'non-primary', idx: 1 },
    ])('GET /assets/:id exposes stack summary on the $role asset', async ({ idx }) => {
      const pair = await uploadBatch(memberAccount, 2);
      await utils.createStack(memberAccount.accessToken, [pair[0].id, pair[1].id]);

      const inspected = pair[idx];
      const res = await request(app).get(`/assets/${inspected.id}`).set(authOf(memberAccount));

      expect(res.status).toBe(200);
      expect(res.body).toEqual(
        expect.objectContaining({
          id: inspected.id,
          stack: { id: expect.any(String), assetCount: 2, primaryAssetId: pair[0].id },
        }),
      );
    });

    it('GET /stacks/:id includes exifInfo on each stacked asset', async () => {
      const [first, second] = await uploadBatch(memberAccount, 2);
      const stack = await utils.createStack(memberAccount.accessToken, [first.id, second.id]);

      const res = await request(app).get(`/stacks/${stack.id}`).set(authOf(memberAccount));
      expect(res.status).toBe(200);
      expect(res.body).toEqual(
        expect.objectContaining({
          id: stack.id,
          primaryAssetId: first.id,
          assets: expect.arrayContaining([
            expect.objectContaining({ id: first.id, exifInfo: expect.any(Object) }),
            expect.objectContaining({ id: second.id, exifInfo: expect.any(Object) }),
          ]),
        }),
      );
    });
  });
});
