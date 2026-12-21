import { AssetVisibility, getAssetInfo, getAssetStatistics, LoginResponseDto } from '@frameleaf/sdk';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { Socket } from 'socket.io-client';
import { app, asBearerAuth, dockerExec, testAssetDir, testAssetDirInternal, utils } from 'src/utils.js';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/** Checks whether an original path exists inside the server container volume. */
const existsInContainer = async (containerPath: string) => {
  const { exitCode } = await dockerExec([`test -f '${containerPath}'`]).promise;
  return exitCode === 0;
};

// Library-backed trash operations need a generous default timeout on CI runners (FL-440).
describe('/trash', { timeout: process.env.CI ? 120_000 : 15_000 }, () => {
  let adminAccount: LoginResponseDto;
  let socket: Socket;

  const bearer = () => ({ Authorization: `Bearer ${adminAccount.accessToken}` });
  const postReview = (payload: Record<string, unknown>) =>
    request(app).post('/trash/review').set(bearer()).send(payload);
  const postApply = (payload: Record<string, unknown>) => request(app).post('/trash/apply').set(bearer()).send(payload);
  const lockAssets = (ids: string[]) => request(app).post('/assets/lock').set(bearer()).send({ ids }).expect(204);

  const flushVisibleTrash = async (signal?: AbortSignal) => {
    await utils.waitForAllQueuesFinish(adminAccount.accessToken, signal);
    return request(app).post('/trash/empty').set(bearer()).expect(200);
  };

  const createTrashedAsset = async (signal?: AbortSignal) => {
    const { id } = await utils.createAsset(adminAccount.accessToken, undefined, { signal });
    await utils.waitForAllQueuesFinish(adminAccount.accessToken, signal);
    await utils.deleteAssets(adminAccount.accessToken, [id]);
    return id;
  };

  const setupOfflineLibraryAsset = async (folderTag: string, waitLibraryQueue: boolean, signal?: AbortSignal) => {
    const relFolder = `temp/${folderTag}-${randomUUID()}`;
    const hostFile = `${testAssetDir}/${relFolder}/offline/offline.png`;
    utils.createImageFile(hostFile);

    const library = await utils.createLibrary(adminAccount.accessToken, {
      ownerId: adminAccount.userId,
      importPaths: [`${testAssetDirInternal}/${relFolder}/offline`],
    });
    await utils.scan(adminAccount.accessToken, library.id, signal);
    if (waitLibraryQueue) {
      await utils.waitForQueueFinish(adminAccount.accessToken, 'library', undefined, signal);
    }

    const { assets } = await utils.searchAssets(adminAccount.accessToken, { libraryId: library.id });
    expect(assets.items).toHaveLength(1);
    const assetId = assets.items[0].id;

    await utils.updateLibrary(adminAccount.accessToken, library.id, { exclusionPatterns: ['**/offline/**'] });
    await utils.scan(adminAccount.accessToken, library.id, signal);
    if (waitLibraryQueue) {
      await utils.waitForQueueFinish(adminAccount.accessToken, 'library', undefined, signal);
    }

    return { assetId, hostFile };
  };

  beforeAll(async () => {
    await utils.resetDatabase();
    adminAccount = await utils.adminSetup({ onboarding: false });
    socket = await utils.connectWebsocket(adminAccount.accessToken);
  });

  afterAll(() => {
    utils.disconnectWebsocket(socket);
  });

  describe('POST /trash/empty', () => {
    it(
      'permanently deletes trashed assets and removes files from disk',
      { timeout: process.env.CI ? 210_000 : 50_000 },
      async () => {
        const assetId = await createTrashedAsset();
        const before = await getAssetInfo({ id: assetId }, { headers: asBearerAuth(adminAccount.accessToken) });
        expect(before).toStrictEqual(expect.objectContaining({ id: assetId, isTrashed: true }));

        const res = await request(app).post('/trash/empty').set(bearer());
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ count: 1 });

        await utils.waitForWebsocketEvent({ event: 'assetDelete', id: assetId });
        await utils.waitForQueueFinish(adminAccount.accessToken, 'backgroundTask');

        const stats = await getAssetStatistics(
          { isTrashed: true },
          { headers: asBearerAuth(adminAccount.accessToken) },
        );
        expect(stats.total).toBe(0);
        expect(await existsInContainer(before.originalPath)).toBe(false);
      },
    );

    it(
      'permanently deletes archived items that have been trashed',
      { timeout: process.env.CI ? 210_000 : 50_000 },
      async ({ signal }) => {
        const { id: assetId } = await utils.createAsset(adminAccount.accessToken, undefined, { signal });
        await utils.waitForAllQueuesFinish(adminAccount.accessToken, signal);
        await utils.archiveAssets(adminAccount.accessToken, [assetId]);
        await utils.deleteAssets(adminAccount.accessToken, [assetId]);

        const before = await getAssetInfo({ id: assetId }, { headers: asBearerAuth(adminAccount.accessToken) });
        expect(before).toStrictEqual(expect.objectContaining({ id: assetId, isTrashed: true, isArchived: true }));

        const res = await request(app).post('/trash/empty').set(bearer());
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ count: 1 });

        await utils.waitForQueueFinish(adminAccount.accessToken, 'backgroundTask', undefined, signal);
        await utils.waitForWebsocketEvent({ event: 'assetDelete', id: assetId, signal });

        const stats = await getAssetStatistics(
          { isTrashed: true },
          { headers: asBearerAuth(adminAccount.accessToken) },
        );
        expect(stats.total).toBe(0);
        expect(await existsInContainer(before.originalPath)).toBe(false);
      },
    );

    it(
      'keeps offline external-library assets intact during trash empty',
      { timeout: process.env.CI ? 210_000 : 70_000 },
      async ({ signal }) => {
        let cleanupPath: string | undefined;
        try {
          const { assetId, hostFile } = await setupOfflineLibraryAsset('trash-empty', false, signal);
          cleanupPath = hostFile;

          const before = await utils.getAssetInfo(adminAccount.accessToken, assetId);
          expect(before).toMatchObject({ isTrashed: true, isOffline: true });

          utils.createImageFile(hostFile);
          const res = await request(app).post('/trash/empty').set(bearer());
          expect(res.status).toBe(200);

          await utils.waitForQueueFinish(adminAccount.accessToken, 'backgroundTask', undefined, signal);
          const after = await utils.getAssetInfo(adminAccount.accessToken, assetId);
          expect(after).toMatchObject({ isTrashed: true, isOffline: true });
        } finally {
          if (cleanupPath) {
            utils.removeImageFile(cleanupPath);
          }
        }
      },
    );

    it.skip('preserves offline originals on disk when emptied', async () => {
      const hostFile = `${testAssetDir}/temp/trash-empty-original/offline/offline.png`;
      utils.createImageFile(hostFile);

      const library = await utils.createLibrary(adminAccount.accessToken, {
        ownerId: adminAccount.userId,
        importPaths: [`${testAssetDirInternal}/temp/trash-empty-original/offline`],
      });
      await utils.scan(adminAccount.accessToken, library.id);

      const { assets } = await utils.searchAssets(adminAccount.accessToken, { libraryId: library.id });
      expect(assets.items).toHaveLength(1);
      const assetId = assets.items[0].id;

      await utils.updateLibrary(adminAccount.accessToken, library.id, { exclusionPatterns: ['**/offline/**'] });
      await utils.scan(adminAccount.accessToken, library.id);
      expect(await utils.getAssetInfo(adminAccount.accessToken, assetId)).toMatchObject({
        isTrashed: true,
        isOffline: true,
      });

      utils.createImageFile(hostFile);
      const res = await request(app).post('/trash/empty').set(bearer());
      expect(res.status).toBe(200);

      await utils.waitForQueueFinish(adminAccount.accessToken, 'backgroundTask');
      const stats = await getAssetStatistics({ isTrashed: true }, { headers: asBearerAuth(adminAccount.accessToken) });
      expect(stats.total).toBe(0);
      expect(existsSync(hostFile)).toBe(true);
      utils.removeImageFile(hostFile);
    });
  });

  describe('POST /trash/restore', () => {
    it('restores all trashed assets', async () => {
      const { id: assetId } = await utils.createAsset(adminAccount.accessToken);
      await utils.deleteAssets(adminAccount.accessToken, [assetId]);

      const before = await getAssetInfo({ id: assetId }, { headers: asBearerAuth(adminAccount.accessToken) });
      expect(before).toStrictEqual(expect.objectContaining({ id: assetId, isTrashed: true }));

      const res = await request(app).post('/trash/restore').set(bearer());
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ count: 1 });

      const after = await getAssetInfo({ id: assetId }, { headers: asBearerAuth(adminAccount.accessToken) });
      expect(after).toStrictEqual(expect.objectContaining({ id: assetId, isTrashed: false }));
    });

    it(
      'leaves offline assets un-restored during full restore',
      { timeout: process.env.CI ? 150_000 : 50_000 },
      async ({ signal }) => {
        let cleanupPath: string | undefined;
        try {
          const { assetId, hostFile } = await setupOfflineLibraryAsset('trash-restore-all', false, signal);
          cleanupPath = hostFile;

          const before = await getAssetInfo({ id: assetId }, { headers: asBearerAuth(adminAccount.accessToken) });
          expect(before).toStrictEqual(expect.objectContaining({ id: assetId, isOffline: true }));

          const res = await request(app).post('/trash/restore').set(bearer());
          expect(res.status).toBe(200);

          const after = await getAssetInfo({ id: assetId }, { headers: asBearerAuth(adminAccount.accessToken) });
          expect(after).toStrictEqual(expect.objectContaining({ id: assetId, isOffline: true }));
        } finally {
          if (cleanupPath) {
            utils.removeImageFile(cleanupPath);
          }
        }
      },
    );
  });

  describe('POST /trash/restore/assets', () => {
    it('restores a trashed asset by id', async () => {
      const { id: assetId } = await utils.createAsset(adminAccount.accessToken);
      await utils.deleteAssets(adminAccount.accessToken, [assetId]);
      const beforeRestore = await utils.getAssetInfo(adminAccount.accessToken, assetId);
      expect(beforeRestore.isTrashed).toBe(true);

      const res = await request(app)
        .post('/trash/restore/assets')
        .set(bearer())
        .send({ ids: [assetId] });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ count: 1 });
      const afterRestore = await utils.getAssetInfo(adminAccount.accessToken, assetId);
      expect(afterRestore.isTrashed).toBe(false);
    });

    it(
      'does not restore a selected offline asset',
      { timeout: process.env.CI ? 270_000 : 70_000 },
      async ({ signal }) => {
        let cleanupPath: string | undefined;
        try {
          const { assetId, hostFile } = await setupOfflineLibraryAsset('trash-restore-selected', true, signal);
          cleanupPath = hostFile;

          const beforeOfflineRestore = await utils.getAssetInfo(adminAccount.accessToken, assetId);
          expect(beforeOfflineRestore.isTrashed).toBe(true);
          const res = await request(app)
            .post('/trash/restore/assets')
            .set(bearer())
            .send({ ids: [assetId] });
          expect(res.status).toBe(200);
          const afterOfflineRestore = await utils.getAssetInfo(adminAccount.accessToken, assetId);
          expect(afterOfflineRestore.isTrashed).toBe(true);
        } finally {
          if (cleanupPath) {
            utils.removeImageFile(cleanupPath);
          }
        }
      },
    );
  });

  describe('reviewed trash workflows (FL-47)', () => {
    it(
      'permanently deletes exactly the reviewed trash set',
      { timeout: process.env.CI ? 350_000 : 100_000 },
      async ({ signal }) => {
        await flushVisibleTrash(signal);
        const firstId = await createTrashedAsset(signal);
        const secondId = await createTrashedAsset(signal);

        const reviewRes = await postReview({ action: 'empty' });
        expect(reviewRes.status).toBe(200);
        expect(reviewRes.body).toMatchObject({ action: 'empty', count: 2, retainedOriginals: 0 });

        const applyRes = await postApply({ action: 'empty', token: reviewRes.body.token });
        expect(applyRes.status).toBe(200);
        expect(applyRes.body).toEqual({ count: 2 });

        await utils.waitForWebsocketEvent({ event: 'assetDelete', id: firstId, signal });
        await utils.waitForWebsocketEvent({ event: 'assetDelete', id: secondId, signal });
      },
    );

    it(
      'rejects empty apply with 409 if another item enters trash after review',
      { timeout: process.env.CI ? 330_000 : 80_000 },
      async ({ signal }) => {
        await flushVisibleTrash(signal);
        const reviewedId = await createTrashedAsset(signal);
        const reviewRes = await postReview({ action: 'empty' });
        const arrivedId = await createTrashedAsset(signal);

        const applyRes = await postApply({ action: 'empty', token: reviewRes.body.token });
        expect(applyRes.status).toBe(409);

        await expect(utils.getAssetInfo(adminAccount.accessToken, reviewedId)).resolves.toMatchObject({
          isTrashed: true,
        });
        await expect(utils.getAssetInfo(adminAccount.accessToken, arrivedId)).resolves.toMatchObject({
          isTrashed: true,
        });
      },
    );

    it(
      'aborts delete apply with 400 when a reviewed item is locked before apply',
      { timeout: process.env.CI ? 330_000 : 80_000 },
      async ({ signal }) => {
        await flushVisibleTrash(signal);
        const openId = await createTrashedAsset(signal);
        const lockedId = await createTrashedAsset(signal);

        const reviewRes = await postReview({ action: 'delete', ids: [openId, lockedId] });
        expect(reviewRes.body.count).toBe(2);

        await lockAssets([lockedId]);

        const applyRes = await postApply({ action: 'delete', ids: [openId, lockedId], token: reviewRes.body.token });
        expect(applyRes.status).toBe(400);
        await expect(utils.getAssetInfo(adminAccount.accessToken, openId)).resolves.toMatchObject({ isTrashed: true });
      },
    );

    it('hides locked items from summary, listing, empty, and direct restore in an un-elevated session', async () => {
      await flushVisibleTrash();
      const visibleId = await createTrashedAsset();
      const lockedId = await createTrashedAsset();
      await lockAssets([lockedId]);

      const summaryRes = await request(app).get('/trash/summary').set(bearer());
      expect(summaryRes.status).toBe(200);
      expect(summaryRes.body.count - summaryRes.body.offline).toBe(1);

      const itemsRes = await request(app).get('/trash/items').set(bearer());
      expect(itemsRes.status).toBe(200);
      const onlineItems = itemsRes.body.items.filter((entry: { isOffline: boolean }) => !entry.isOffline);
      expect(onlineItems.map(({ id }: { id: string }) => id)).toEqual([visibleId]);

      const reviewRes = await postReview({ action: 'empty' });
      expect(reviewRes.body.count).toBe(1);
      const applyRes = await postApply({ action: 'empty', token: reviewRes.body.token });
      expect(applyRes.status).toBe(200);

      const restoreLocked = await request(app)
        .post('/trash/restore/assets')
        .set(bearer())
        .send({ ids: [lockedId] });
      expect(restoreLocked.status).toBe(400);
    });

    it('returns count=0 when restoring an asset that is not trashed', async () => {
      const { id } = await utils.createAsset(adminAccount.accessToken);
      const res = await request(app)
        .post('/trash/restore/assets')
        .set(bearer())
        .send({ ids: [id] });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ count: 0 });
    });

    it('refuses delete apply if a reviewed item was restored in the meantime', async () => {
      const id = await createTrashedAsset();
      const reviewRes = await postReview({ action: 'delete', ids: [id] });

      await request(app)
        .post('/trash/restore/assets')
        .set(bearer())
        .send({ ids: [id] })
        .expect(200);

      const applyRes = await postApply({ action: 'delete', ids: [id], token: reviewRes.body.token });
      expect(applyRes.status).toBe(409);
      await expect(utils.getAssetInfo(adminAccount.accessToken, id)).resolves.toMatchObject({ isTrashed: false });
    });

    it('preserves album membership, favorite flag, and archive visibility across reviewed restore', async () => {
      const { id } = await utils.createAsset(adminAccount.accessToken, { isFavorite: true });
      const album = await utils.createAlbum(adminAccount.accessToken, { albumName: 'Kept', assetIds: [id] });
      await utils.archiveAssets(adminAccount.accessToken, [id]);
      await utils.deleteAssets(adminAccount.accessToken, [id]);

      const reviewRes = await postReview({ action: 'restore', ids: [id] });
      const applyRes = await postApply({ action: 'restore', ids: [id], token: reviewRes.body.token });
      expect(applyRes.status).toBe(200);
      expect(applyRes.body).toEqual({ count: 1 });

      await expect(utils.getAssetInfo(adminAccount.accessToken, id)).resolves.toMatchObject({
        isTrashed: false,
        isFavorite: true,
        isArchived: true,
      });
      const { assets } = await utils.searchAssets(adminAccount.accessToken, {
        albumIds: [album.id],
        visibility: AssetVisibility.Archive,
      });
      expect(assets.items.map((item) => item.id)).toContain(id);
    });

    it('applies a reviewed trash action once and rejects token replay with 409', async () => {
      const { id } = await utils.createAsset(adminAccount.accessToken);
      const reviewRes = await postReview({ action: 'trash', ids: [id] });
      expect(reviewRes.status).toBe(200);

      const firstApply = await postApply({ action: 'trash', ids: [id], token: reviewRes.body.token });
      expect(firstApply.status).toBe(200);
      await expect(utils.getAssetInfo(adminAccount.accessToken, id)).resolves.toMatchObject({ isTrashed: true });

      const replay = await postApply({ action: 'trash', ids: [id], token: reviewRes.body.token });
      expect(replay.status).toBe(409);
    });

    it(
      'excludes privacy-suppressed items from trash and rejects apply after a concurrent mark',
      { timeout: process.env.CI ? 450_000 : 100_000 },
      async () => {
        await flushVisibleTrash();
        const [suppressedTag] = await utils.upsertTags(adminAccount.accessToken, ['trash-private-mark']);
        const openId = await createTrashedAsset();
        const markedId = await createTrashedAsset();
        const lateMarkedId = await createTrashedAsset();
        await utils.tagAssets(adminAccount.accessToken, suppressedTag.id, [markedId]);

        // FL-67: privacy suppression rules require an unlocked session to edit
        const pinPayload = { pinCode: '123456' };
        const { body: statusBody } = await request(app).get('/auth/status').set(bearer());
        if (!statusBody.pinCode) {
          await request(app).post('/auth/pin-code').set(bearer()).send(pinPayload).expect(204);
        }

        const whileUnlocked = async (fn: () => Promise<unknown>) => {
          await request(app).post('/auth/session/unlock').set(bearer()).send(pinPayload).expect(204);
          try {
            await fn();
          } finally {
            await request(app).post('/auth/session/lock').set(bearer()).expect(204);
          }
        };

        const updateSuppressedTags = (tagIds: string[]) =>
          whileUnlocked(() =>
            utils.updateMyPreferences(adminAccount.accessToken, { privacy: { suppression: { tagIds } } }),
          );

        await updateSuppressedTags([suppressedTag.id]);
        try {
          const itemsRes = await request(app).get('/trash/items').set(bearer());
          const listedIds = itemsRes.body.items.map((entry: { id: string }) => entry.id);
          expect(listedIds).toEqual(expect.arrayContaining([openId, lateMarkedId]));
          expect(listedIds).not.toContain(markedId);

          const markedReview = await postReview({ action: 'delete', ids: [markedId] });
          expect(markedReview.status).toBe(400);

          const emptyReview = await postReview({ action: 'empty' });
          expect(emptyReview.status).toBe(200);
          expect(emptyReview.body.count).toBe(2);

          await whileUnlocked(() => utils.tagAssets(adminAccount.accessToken, suppressedTag.id, [lateMarkedId]));
          const applyRes = await postApply({ action: 'empty', token: emptyReview.body.token });
          expect(applyRes.status).toBe(409);

          await whileUnlocked(async () => {
            for (const assetId of [openId, markedId, lateMarkedId]) {
              await expect(utils.getAssetInfo(adminAccount.accessToken, assetId)).resolves.toMatchObject({
                isTrashed: true,
              });
            }
          });
        } finally {
          await updateSuppressedTags([]);
        }
      },
    );

    it('rejects restore apply if the reviewed item was permanently deleted first', async () => {
      const id = await createTrashedAsset();
      const restoreReview = await postReview({ action: 'restore', ids: [id] });
      expect(restoreReview.status).toBe(200);

      const deleteReview = await postReview({ action: 'delete', ids: [id] });
      await postApply({ action: 'delete', ids: [id], token: deleteReview.body.token }).expect(200);

      const restoreApply = await postApply({ action: 'restore', ids: [id], token: restoreReview.body.token });
      expect([400, 409]).toContain(restoreApply.status);

      const itemsRes = await request(app).get('/trash/items').set(bearer());
      expect(itemsRes.body.items.map((entry: { id: string }) => entry.id)).not.toContain(id);
    });

    it('tracks Large files trash and restore history and redacts locked items (FL-146)', async () => {
      const { id } = await utils.createAsset(adminAccount.accessToken);
      const fetchActivity = () => request(app).get('/trash/activity').query({ tool: 'large-files' }).set(bearer());

      const baselineActivity = await fetchActivity();
      const baselineCount = baselineActivity.body.entries.length;

      const trashRev = await postReview({ action: 'trash', ids: [id] });
      await postApply({ action: 'trash', ids: [id], token: trashRev.body.token, source: 'large-files' }).expect(200);

      const restoreRev = await postReview({ action: 'restore', ids: [id] });
      await postApply({ action: 'restore', ids: [id], token: restoreRev.body.token, source: 'large-files' }).expect(
        200,
      );

      // Actions without source='large-files' are omitted from this tool's log
      const otherRev = await postReview({ action: 'trash', ids: [id] });
      await postApply({ action: 'trash', ids: [id], token: otherRev.body.token }).expect(200);

      const activityRes = await fetchActivity();
      expect(activityRes.status).toBe(200);
      expect(activityRes.body.entries).toHaveLength(baselineCount + 2);
      expect(activityRes.body.entries[0]).toMatchObject({ action: 'restore', itemCount: 1, unavailableCount: 0 });
      expect(activityRes.body.entries[1]).toMatchObject({
        action: 'trash',
        items: [expect.objectContaining({ assetId: id })],
      });

      await lockAssets([id]);
      const lockedActivity = await fetchActivity();
      expect(lockedActivity.body.entries[0]).toMatchObject({ itemCount: 0, items: [], unavailableCount: 1 });

      await request(app).get('/trash/activity').query({ tool: 'duplicates' }).set(bearer()).expect(400);
    });

    it(
      'keeps hidden Live Photo components out of trash listing, delete reviews, and empty',
      { timeout: process.env.CI ? 280_000 : 80_000 },
      async () => {
        const visibleId = await createTrashedAsset();
        const hiddenId = await createTrashedAsset();
        const priorReview = await postReview({ action: 'empty' });

        const db = await utils.connectDatabase();
        await db.query(`UPDATE "asset" SET "visibility" = 'hidden' WHERE "id" = $1`, [hiddenId]);

        const itemsRes = await request(app).get('/trash/items').set(bearer());
        const listedIds = itemsRes.body.items.map((entry: { id: string }) => entry.id);
        expect(listedIds).toContain(visibleId);
        expect(listedIds).not.toContain(hiddenId);

        const directReview = await postReview({ action: 'delete', ids: [hiddenId] });
        expect(directReview.status).toBe(400);

        const emptyReview = await postReview({ action: 'empty' });
        expect(emptyReview.body).toMatchObject({ action: 'empty', count: priorReview.body.count - 1 });
        await postApply({ action: 'empty', token: emptyReview.body.token }).expect(200);
        await utils.waitForWebsocketEvent({ event: 'assetDelete', id: visibleId });

        const { rows } = await db.query(`SELECT "status" FROM "asset" WHERE "id" = $1`, [hiddenId]);
        expect(rows).toEqual([{ status: 'trashed' }]);
      },
    );

    it(
      'reports deduplicated shared originals as retained and preserves them on disk',
      { timeout: process.env.CI ? 470_000 : 120_000 },
      async () => {
        await flushVisibleTrash();
        const { id: retainedId } = await utils.createAsset(adminAccount.accessToken);
        const sharedTrashedId = await createTrashedAsset();
        const unsharedTrashedId = await createTrashedAsset();

        const { originalPath: sharedPath } = await utils.getAssetInfo(adminAccount.accessToken, retainedId);
        const { originalPath: soloPath } = await utils.getAssetInfo(adminAccount.accessToken, unsharedTrashedId);

        const db = await utils.connectDatabase();
        await db.query(`UPDATE "asset" SET "originalPath" = $1 WHERE "id" = $2`, [sharedPath, sharedTrashedId]);
        expect(await existsInContainer(sharedPath)).toBe(true);
        expect(await existsInContainer(soloPath)).toBe(true);

        const reviewRes = await postReview({ action: 'delete', ids: [sharedTrashedId, unsharedTrashedId] });
        expect(reviewRes.status).toBe(200);
        expect(reviewRes.body).toMatchObject({ count: 2, retainedOriginals: 1 });
        expect(reviewRes.body.retainedBytes).toBeLessThan(reviewRes.body.bytes);

        await postApply({
          action: 'delete',
          ids: [sharedTrashedId, unsharedTrashedId],
          token: reviewRes.body.token,
        }).expect(200);

        await utils.waitForWebsocketEvent({ event: 'assetDelete', id: sharedTrashedId });
        await utils.waitForWebsocketEvent({ event: 'assetDelete', id: unsharedTrashedId });
        await utils.waitForQueueFinish(adminAccount.accessToken, 'backgroundTask');

        await expect(utils.getAssetInfo(adminAccount.accessToken, retainedId)).resolves.toMatchObject({
          isTrashed: false,
        });
        expect(await existsInContainer(sharedPath)).toBe(true);
        expect(await existsInContainer(soloPath)).toBe(false);
      },
    );

    it('rejects reviewing or listing another user’s trashed items', async () => {
      const peer = await utils.userSetup(adminAccount.accessToken, {
        email: 'trash-other@example.com',
        name: 'Other',
        password: 'password',
      });
      const { id } = await utils.createAsset(peer.accessToken);
      await utils.deleteAssets(peer.accessToken, [id]);

      const reviewRes = await postReview({ action: 'delete', ids: [id] });
      expect(reviewRes.status).toBe(400);

      const itemsRes = await request(app).get('/trash/items').set(bearer());
      expect(itemsRes.body.items.map((entry: { id: string }) => entry.id)).not.toContain(id);
    });
  });
});
