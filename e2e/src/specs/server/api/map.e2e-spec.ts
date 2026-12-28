import {
  AssetVisibility,
  createPartner,
  createUserAdmin,
  login,
  LoginResponseDto,
  signUpAdmin,
  updateAssets,
} from '@frameleaf/sdk';
import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { Socket } from 'socket.io-client';
import { withApiAssetReadiness } from 'src/api-asset-readiness.js';
import { createUserDto, loginDto, signupDto } from 'src/fixtures.js';
import { app, asBearerAuth, testAssetDir, utils } from 'src/utils.js';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const SETUP_BUDGET_MS = process.env.CI ? 200_000 : 100_000;

const sumBucketCounts = (buckets: { count: number }[]) => buckets.reduce((total, entry) => total + entry.count, 0);

const bearer = (session: LoginResponseDto) => ({ Authorization: `Bearer ${session.accessToken}` });

const EXPECTED_VISIBLE_MARKERS = [
  {
    city: 'Palisade',
    country: 'United States of America',
    id: expect.any(String),
    lat: expect.closeTo(39.115),
    lon: expect.closeTo(-108.400968),
    altitude: 1483.9,
    imageDirection: 206,
    state: 'Colorado',
    originalFileName: expect.any(String),
    type: 'IMAGE',
    fileCreatedAt: expect.any(String),
    localDateTime: expect.any(String),
  },
  {
    city: 'Ralston',
    country: 'United States of America',
    id: expect.any(String),
    lat: expect.closeTo(41.2203),
    lon: expect.closeTo(-96.071625),
    altitude: expect.closeTo(351.2669335),
    imageDirection: expect.closeTo(320.6002805),
    state: 'Nebraska',
    originalFileName: expect.any(String),
    type: 'IMAGE',
    fileCreatedAt: expect.any(String),
    localDateTime: expect.any(String),
  },
];

const REVERSE_GEOCODE_CASES = [
  {
    place: 'Vaucluse',
    lat: -33.85897705866313,
    lon: 151.27849073027048,
    expected: [{ city: 'Vaucluse', state: 'New South Wales', country: 'Australia' }],
  },
  {
    place: 'Ravenhall',
    lat: -37.76573239917475,
    lon: 144.7524531648833,
    expected: [{ city: 'Ravenhall', state: 'Victoria', country: 'Australia' }],
  },
  {
    place: 'Scarborough',
    lat: -31.894346156789997,
    lon: 115.75761710390464,
    expected: [{ city: 'Scarborough', state: 'Western Australia', country: 'Australia' }],
  },
];

const unwrapSettled = <T>(results: PromiseSettledResult<T>[]): T[] =>
  results.map((entry) => {
    if (entry.status === 'rejected') {
      throw entry.reason;
    }
    return entry.value;
  });

describe('/map API', () => {
  let adminSocket: Socket;
  let partnerSocket: Socket;
  let adminSession: LoginResponseDto;
  let partnerSession: LoginResponseDto;
  let partnerArchivedId: string;
  let adminArchivedId: string;

  beforeAll(
    withApiAssetReadiness(SETUP_BUDGET_MS, async (signal) => {
      await utils.resetDatabase(undefined, signal);
      await signUpAdmin({ signUpDto: signupDto.admin }, { signal });
      adminSession = await login({ loginCredentialDto: loginDto.admin }, { signal });

      await createUserAdmin(
        { userAdminCreateDto: { ...createUserDto.user1, shouldChangePassword: false } },
        { headers: asBearerAuth(adminSession.accessToken), signal },
      );
      partnerSession = await login(
        { loginCredentialDto: { email: createUserDto.user1.email, password: createUserDto.user1.password } },
        { signal },
      );

      adminSocket = await utils.connectWebsocket(adminSession.accessToken, signal);
      partnerSocket = await utils.connectWebsocket(partnerSession.accessToken, signal);

      utils.resetEvents();
      const uploadSample = async (token: string, relPath: string) => {
        const fullPath = join(testAssetDir, relPath);
        const { id } = await utils.createAsset(
          token,
          {
            assetData: {
              bytes: await readFile(fullPath, { signal }),
              // Avoid IMG_ naming prefix which schedules delayed live-photo pairing (FL-2188).
              filename: basename(fullPath).replace('IMG_', 'photo-'),
            },
          },
          { signal },
        );
        await utils.waitForWebsocketEvent({ event: 'assetUpload', id, signal });
        return id;
      };

      unwrapSettled(
        await Promise.allSettled(
          ['formats/heic/IMG_2682.heic', 'metadata/gps-position/thompson-springs.jpg'].map((relPath) =>
            uploadSample(adminSession.accessToken, relPath),
          ),
        ),
      );

      [adminArchivedId, partnerArchivedId] = unwrapSettled(
        await Promise.allSettled([
          uploadSample(adminSession.accessToken, 'metadata/dates/datetimeoriginal-gps.jpg'),
          uploadSample(partnerSession.accessToken, 'metadata/gps-position/thompson-springs.jpg'),
        ]),
      );

      unwrapSettled(
        await Promise.allSettled([
          updateAssets(
            { assetBulkUpdateDto: { ids: [adminArchivedId], visibility: AssetVisibility.Archive } },
            { headers: asBearerAuth(adminSession.accessToken), signal },
          ),
          updateAssets(
            { assetBulkUpdateDto: { ids: [partnerArchivedId], visibility: AssetVisibility.Archive } },
            { headers: asBearerAuth(partnerSession.accessToken), signal },
          ),
          createPartner(
            { partnerCreateDto: { sharedWithId: adminSession.userId } },
            { headers: asBearerAuth(partnerSession.accessToken), signal },
          ),
        ]),
      );
    }),
    SETUP_BUDGET_MS + 5000,
  );

  afterAll(() => {
    utils.disconnectWebsocket(adminSocket);
    utils.disconnectWebsocket(partnerSocket);
  });

  describe('map markers (GET /map/markers)', () => {
    it('lists non-archived markers both with visibility=timeline and unfiltered', async () => {
      for (const query of [{ visibility: AssetVisibility.Timeline }, {}]) {
        const res = await request(app).get('/map/markers').query(query).set(bearer(adminSession));
        expect(res.status).toBe(200);
        expect(res.body).toHaveLength(2);
        expect(res.body).toEqual(EXPECTED_VISIBLE_MARKERS);
      }
    });

    it('includes own archived markers while hiding partner archived markers', async () => {
      const withPartners = await request(app)
        .get('/map/markers')
        .query({ withPartners: true, isArchived: true })
        .set(bearer(adminSession));
      expect(withPartners.status).toBe(200);
      const partnerIds = withPartners.body.map((item: { id: string }) => item.id);
      expect(partnerIds).not.toContain(partnerArchivedId);
      expect(partnerIds).toContain(adminArchivedId);

      const ownArchived = await request(app).get('/map/markers').query({ isArchived: true }).set(bearer(adminSession));
      expect(ownArchived.status).toBe(200);
      expect(ownArchived.body.map((item: { id: string }) => item.id)).toContain(adminArchivedId);
    });
  });

  describe('map statistics (GET /map/statistics, FL-51)', () => {
    it('requires authentication and counts only viewer archived items', async () => {
      const unauth = await request(app).get('/map/statistics');
      expect(unauth.status).toBe(401);

      const res = await request(app).get('/map/statistics').set(bearer(adminSession));
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ archived: 1, partner: 0, unlocated: 0 });
    });
  });

  // FL-51, FL-326: partner items appear on the recipient map exclusively via owned copies.
  describe('partner copy mapping and bounding queries (FL-51, FL-326)', () => {
    it('maps recipient copies, denies partner sources, and keeps copies after unsharing', async () => {
      const { id: sourceId } = await utils.createAsset(partnerSession.accessToken, {
        assetData: {
          bytes: await readFile(join(testAssetDir, 'metadata/gps-position/empty_gps.jpg')),
          filename: 'empty_gps.jpg',
        },
      });
      await utils.waitForWebsocketEvent({ event: 'assetUpload', id: sourceId });
      const copyId = await utils.waitForPartnerCopy(adminSession.userId, sourceId);

      await request(app)
        .put(`/assets/${sourceId}`)
        .set(bearer(partnerSession))
        .send({ latitude: 12.34, longitude: 56.78 })
        .expect(200);

      const fetchMarkers = async () => {
        const res = await request(app)
          .get('/map/markers')
          .query({ withPartners: true })
          .set(bearer(adminSession))
          .expect(200);
        return res.body as { id: string; lat: number; lon: number }[];
      };

      const fetchStats = async () => {
        const res = await request(app).get('/map/statistics').set(bearer(adminSession)).expect(200);
        return res.body;
      };

      const fetchBboxBuckets = async (bbox: string) => {
        const res = await request(app)
          .get('/timeline/buckets')
          .query({ bbox, visibility: AssetVisibility.Timeline })
          .set(bearer(adminSession))
          .expect(200);
        return res.body as { count: number }[];
      };

      await expect
        .poll(fetchMarkers, { timeout: 20_000 })
        .toContainEqual(expect.objectContaining({ id: copyId, lat: 12.34, lon: 56.78 }));

      const db = await utils.connectDatabase();
      const loadOrigin = async () => {
        const { rows } = await db.query(
          `SELECT copy.id, copy."ownerId", origin."sourceAssetId", origin."rootOwnerId", origin.following
           FROM public.asset_origin origin
           JOIN public.asset copy ON copy.id = origin."assetId"
           WHERE origin."sourceAssetId" = $1 AND origin."ownerId" = $2`,
          [sourceId, adminSession.userId],
        );
        return rows;
      };

      const baseOrigin = {
        id: copyId,
        ownerId: adminSession.userId,
        sourceAssetId: sourceId,
        rootOwnerId: partnerSession.userId,
      };
      expect(copyId).not.toBe(sourceId);
      expect(await loadOrigin()).toEqual([{ ...baseOrigin, following: true }]);

      const { rows: baselineInventory } = await db.query(
        'SELECT id FROM public.asset WHERE "ownerId" = $1 ORDER BY id',
        [adminSession.userId],
      );

      const assertCopyOnlyVisible = async () => {
        const markers = await fetchMarkers();
        const ids = markers.map(({ id }) => id);
        expect(ids).not.toContain(sourceId);
        expect(ids).toContain(copyId);
        expect(ids).toHaveLength(3);

        expect(await fetchStats()).toEqual({ archived: 1, partner: 0, unlocated: 0 });
        expect(sumBucketCounts(await fetchBboxBuckets('-180,-90,180,90'))).toBe(3);
        expect(sumBucketCounts(await fetchBboxBuckets('56,12,57,13'))).toBe(1);
        expect(await fetchBboxBuckets('-150,-65,-140,-55')).toEqual([]);

        await request(app).get(`/assets/${sourceId}`).set(bearer(adminSession)).expect(400);
      };

      await assertCopyOnlyVisible();

      const unshare = await request(app).delete(`/partners/${adminSession.userId}`).set(bearer(partnerSession));
      expect(unshare.status).toBe(204);
      await utils.waitForAllQueuesFinish(adminSession.accessToken);
      expect(await loadOrigin()).toEqual([{ ...baseOrigin, following: false }]);
      await assertCopyOnlyVisible();

      const afterUnshare = await utils.createAsset(partnerSession.accessToken);
      expect(afterUnshare.id).toEqual(expect.any(String));
      const { rows: postSource } = await db.query('SELECT id, "ownerId" FROM public.asset WHERE id = $1', [
        afterUnshare.id,
      ]);
      expect(postSource).toEqual([{ id: afterUnshare.id, ownerId: partnerSession.userId }]);

      await expect
        .poll(
          async () => {
            const { rows: jobRows } = await db.query<{ name: string; state: string }>(
              `SELECT name, state FROM public.job
               WHERE (name IN ('AssetExtractMetadata', 'AssetMetadataPostprocess') AND data->>'id' = $1)
                  OR "dedupKey" = 'partner-copy/' || $1 || '/' || $2
               ORDER BY name, id`,
              [afterUnshare.id, adminSession.userId],
            );
            return {
              extracted: jobRows.some(({ name, state }) => name === 'AssetExtractMetadata' && state === 'completed'),
              postprocessed: jobRows.some(
                ({ name, state }) => name === 'AssetMetadataPostprocess' && state === 'completed',
              ),
              unfinished: jobRows.filter(({ state }) => state !== 'completed'),
            };
          },
          { timeout: 20_000 },
        )
        .toEqual({ extracted: true, postprocessed: true, unfinished: [] });

      const { rows: newOrigins } = await db.query(
        'SELECT "assetId" FROM public.asset_origin WHERE "sourceAssetId" = $1 AND "ownerId" = $2',
        [afterUnshare.id, adminSession.userId],
      );
      expect(newOrigins).toEqual([]);

      const { rows: currentInventory } = await db.query(
        'SELECT id FROM public.asset WHERE "ownerId" = $1 ORDER BY id',
        [adminSession.userId],
      );
      expect(currentInventory).toEqual(baselineInventory);
      expect(await loadOrigin()).toEqual([{ ...baseOrigin, following: false }]);

      await request(app).get(`/assets/${afterUnshare.id}`).set(bearer(adminSession)).expect(400);
      await assertCopyOnlyVisible();
    }, 90_000);
  });

  describe('batch coordinate updates (PUT /assets, FL-51)', () => {
    it('rejects invalid coordinates and foreign items, and updates markers on move or clear', async () => {
      const loadMarkers = async () => {
        const res = await request(app).get('/map/markers').set(bearer(adminSession));
        return res.body as { id: string; lat: number; lon: number }[];
      };
      const [firstMarker, secondMarker] = await loadMarkers();
      const bulkPut = (payload: object) => request(app).put('/assets').set(bearer(adminSession)).send(payload);

      for (const badCoords of [
        { latitude: 91, longitude: 0 },
        { latitude: 0, longitude: -181 },
        { latitude: 10 },
        { latitude: null, longitude: 10 },
      ]) {
        const res = await bulkPut({ ids: [firstMarker.id], ...badCoords });
        expect(res.status).toBe(400);
      }

      const foreignBatch = await bulkPut({ ids: [firstMarker.id, partnerArchivedId], latitude: 1, longitude: 2 });
      expect(foreignBatch.status).toBe(400);
      expect(await loadMarkers()).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: firstMarker.id, lat: firstMarker.lat })]),
      );

      const moveRes = await bulkPut({ ids: [firstMarker.id], latitude: 12.5, longitude: 34.5 });
      expect(moveRes.status).toBe(204);
      const clearRes = await bulkPut({ ids: [secondMarker.id], latitude: null, longitude: null });
      expect(clearRes.status).toBe(204);

      const updatedMarkers = await loadMarkers();
      expect(updatedMarkers).toContainEqual(expect.objectContaining({ id: firstMarker.id, lat: 12.5, lon: 34.5 }));
      expect(updatedMarkers.map(({ id }) => id)).not.toContain(secondMarker.id);

      const stats = await request(app).get('/map/statistics').set(bearer(adminSession));
      expect(stats.body).toEqual(expect.objectContaining({ unlocated: 1 }));
    });
  });

  describe('reverse geocoding (GET /map/reverse-geocode)', () => {
    it.each(REVERSE_GEOCODE_CASES)('resolves coordinates for $place', async ({ lat, lon, expected }) => {
      const res = await request(app).get(`/map/reverse-geocode?lat=${lat}&lon=${lon}`).set(bearer(adminSession));
      expect(res.status).toBe(200);
      expect(Array.isArray(res.body)).toBe(true);
      expect(res.body).toHaveLength(expected.length);
      expect(res.body).toEqual(expected);
    });
  });
});
