import {
  AssetMediaResponseDto,
  AssetResponseDto,
  AssetVisibility,
  deleteAssets,
  getAssetInfo,
  login,
  LoginResponseDto,
  SharedLinkType,
  signUpAdmin,
  updateAdminOnboarding,
  updateAsset,
} from '@frameleaf/sdk';
import { DateTime } from 'luxon';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { withApiAssetReadiness } from 'src/api-asset-readiness.js';
import { loginDto, signupDto } from 'src/fixtures.js';
import { errorDto } from 'src/responses.js';
import { app, asBearerAuth, TEN_TIMES, testAssetDir, utils } from 'src/utils.js';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

const NOW = DateTime.now();
const SETUP_BUDGET_MS = process.env.CI ? 240_000 : 90_000;

interface SeedSpec {
  readonly key: SeedKey;
  readonly relPath: string;
  readonly coords: { latitude: number; longitude: number };
  readonly uploadDto?: Record<string, unknown>;
}

type SeedKey =
  | 'falcon'
  | 'denali'
  | 'cyclamen'
  | 'notocactus'
  | 'silver'
  | 'heic'
  | 'rocks'
  | 'oneJpg6'
  | 'oneHeic6'
  | 'oneJpg5'
  | 'springs'
  | 'density'
  | 'glarus'
  | 'philadelphia'
  | 'orychophragmus'
  | 'ridge'
  | 'polemonium'
  | 'wood';

// Synthetic coordinates retain 6 decimal places for exact EXIF round-trip verification.
const SEED_SPECS: readonly SeedSpec[] = [
  { key: 'falcon', relPath: '/albums/nature/prairie_falcon.jpg', coords: { latitude: 48.85341, longitude: 2.3488 } },
  { key: 'denali', relPath: '/formats/webp/denali.webp', coords: { latitude: 35.6895, longitude: 139.69171 } },
  {
    key: 'cyclamen',
    relPath: '/albums/nature/cyclamen_persicum.jpg',
    coords: { latitude: 52.52437, longitude: 13.41053 },
    uploadDto: { isFavorite: true },
  },
  {
    key: 'notocactus',
    relPath: '/albums/nature/notocactus_minimus.jpg',
    coords: { latitude: 1.314663, longitude: 103.845409 },
  },
  { key: 'silver', relPath: '/albums/nature/silver_fir.jpg', coords: { latitude: 41.01384, longitude: 28.94966 } },
  { key: 'heic', relPath: '/formats/heic/IMG_2682.heic', coords: { latitude: 5.55602, longitude: -0.1969 } },
  { key: 'rocks', relPath: '/formats/jpg/el_torcal_rocks.jpg', coords: { latitude: 37.544271, longitude: -4.727753 } },
  {
    key: 'oneJpg6',
    relPath: '/formats/motionphoto/samsung-one-ui-6.jpg',
    coords: { latitude: 23.13302, longitude: -82.38304 },
  },
  {
    key: 'oneHeic6',
    relPath: '/formats/motionphoto/samsung-one-ui-6.heic',
    coords: { latitude: 41.69411, longitude: 44.83368 },
  },
  {
    key: 'oneJpg5',
    relPath: '/formats/motionphoto/samsung-one-ui-5.jpg',
    coords: { latitude: 31.22222, longitude: 121.45806 },
  },
  {
    key: 'springs',
    relPath: '/metadata/gps-position/thompson-springs.jpg',
    coords: { latitude: 38.9711, longitude: -109.7137 },
    uploadDto: { visibility: AssetVisibility.Archive },
  },
  { key: 'density', relPath: '/formats/png/density_plot.png', coords: { latitude: 40.71427, longitude: -74.00597 } },
  { key: 'glarus', relPath: '/formats/raw/Nikon/D80/glarus.nef', coords: { latitude: 47.04057, longitude: 9.06804 } },
  {
    key: 'philadelphia',
    relPath: '/formats/raw/Nikon/D700/philadelphia.nef',
    coords: { latitude: 32.77152, longitude: -89.11673 },
  },
  {
    key: 'orychophragmus',
    relPath: '/albums/nature/orychophragmus_violaceus.jpg',
    coords: { latitude: 31.63416, longitude: -7.99994 },
  },
  {
    key: 'ridge',
    relPath: '/albums/nature/tanners_ridge.jpg',
    coords: { latitude: 38.523735, longitude: -78.488619 },
  },
  {
    key: 'polemonium',
    relPath: '/albums/nature/polemonium_reptans.jpg',
    coords: { latitude: 59.93863, longitude: 30.31413 },
  },
  { key: 'wood', relPath: '/albums/nature/wood_anemones.jpg', coords: { latitude: 0, longitude: 0 } },
];

const SUGGESTION_EXPECTATIONS: Array<{ type: string; label: string; values: string[] }> = [
  {
    type: 'country',
    label: 'country',
    values: [
      'Cuba',
      'France',
      'Georgia',
      'Germany',
      'Ghana',
      'Japan',
      'Morocco',
      "People's Republic of China",
      'Russian Federation',
      'Singapore',
      'Spain',
      'Switzerland',
      'United States of America',
    ],
  },
  {
    type: 'state',
    label: 'state',
    values: [
      'Andalusia',
      'Glarus',
      'Greater Accra',
      'Havana',
      'Île-de-France',
      'Marrakesh-Safi',
      'Mississippi',
      'New York',
      'Shanghai',
      'State of Berlin',
      'St.-Petersburg',
      'Tbilisi',
      'Tokyo',
      'Virginia',
    ],
  },
  {
    type: 'city',
    label: 'city',
    values: [
      'Accra',
      'Berlin',
      'Glarus',
      'Havana',
      'Marrakesh',
      'Montalbán de Córdoba',
      'New York City',
      'Novena',
      'Paris',
      'Philadelphia',
      'Saint Petersburg',
      'Shanghai',
      'Stanley',
      'Tbilisi',
      'Tokyo',
    ],
  },
  {
    type: 'camera-make',
    label: 'camera make',
    values: ['Apple', 'Canon', 'FUJIFILM', 'NIKON CORPORATION', 'PENTAX Corporation', 'samsung', 'SONY'],
  },
  {
    type: 'camera-model',
    label: 'camera model',
    values: [
      'Canon EOS 7D',
      'Canon EOS R5',
      'DSLR-A550',
      'FinePix S3Pro',
      'iPhone 7',
      'NIKON D700',
      'NIKON D750',
      'NIKON D80',
      'PENTAX K10D',
      'SM-F711N',
      'SM-S906U',
      'SM-T970',
    ],
  },
];

describe('/search', () => {
  let adminAccount: LoginResponseDto;
  const media = {} as Record<SeedKey, AssetMediaResponseDto>;

  const bearer = () => ({ Authorization: `Bearer ${adminAccount.accessToken}` });
  const getSearch = (endpoint: string) => request(app).get(endpoint).set(bearer());
  const postSearch = (endpoint: string, payload: Record<string, unknown>) =>
    request(app).post(endpoint).set(bearer()).send(payload);

  beforeAll(
    withApiAssetReadiness(SETUP_BUDGET_MS, async (signal) => {
      await utils.resetDatabase(undefined, signal);
      await signUpAdmin({ signUpDto: signupDto.admin }, { signal });
      adminAccount = await login({ loginCredentialDto: loginDto.admin }, { signal });
      await updateAdminOnboarding(
        { adminOnboardingUpdateDto: { isOnboarded: true } },
        { headers: asBearerAuth(adminAccount.accessToken), signal },
      );

      const uploaded: Array<{ spec: SeedSpec; record: AssetMediaResponseDto }> = [];
      for (const spec of SEED_SPECS) {
        const bytes = await readFile(join(testAssetDir, spec.relPath), { signal });
        const record = await utils.createAsset(
          adminAccount.accessToken,
          { assetData: { bytes, filename: spec.relPath }, ...spec.uploadDto },
          { signal },
        );
        media[spec.key] = record;
        uploaded.push({ spec, record });
      }

      for (const { record } of uploaded) {
        await utils.waitForAssetReady(adminAccount.accessToken, record.id, { signal });
      }

      // Apply all coordinate updates and drain every promise before failing on any rejection.
      const settled = await Promise.allSettled(
        uploaded.map(({ spec, record }) =>
          updateAsset(
            { id: record.id, updateAssetDto: spec.coords },
            { headers: asBearerAuth(adminAccount.accessToken), signal },
          ),
        ),
      );
      for (const outcome of settled) {
        if (outcome.status === 'rejected') {
          throw outcome.reason;
        }
      }

      // Sidecar writes trigger metadata extraction, which reverse-geocodes place names.
      await utils.waitForQueueFinish(adminAccount.accessToken, 'sidecar', undefined, signal);
      await utils.waitForQueueFinish(adminAccount.accessToken, 'metadataExtraction', undefined, signal);

      for (const { spec, record } of uploaded) {
        const inspected = await getAssetInfo(
          { id: record.id },
          { headers: asBearerAuth(adminAccount.accessToken), signal },
        );
        const isNullIsland = spec.coords.latitude === 0 && spec.coords.longitude === 0;
        expect(inspected.exifInfo).toMatchObject(isNullIsland ? { latitude: null, longitude: null } : spec.coords);
      }

      await deleteAssets(
        { assetBulkDeleteDto: { ids: [media.silver.id] } },
        { headers: asBearerAuth(adminAccount.accessToken), signal },
      );
    }),
    SETUP_BUDGET_MS + 5000,
  );

  describe('POST /search/metadata', () => {
    const metadataCases: Array<{
      name: string;
      build: () => { payload: Record<string, unknown>; expected: Array<{ id: unknown }> };
    }> = [
      { name: 'returns latest asset by default', build: () => ({ payload: { size: 1 }, expected: [media.wood] }) },
      {
        name: 'sorts ascending when requested',
        build: () => ({ payload: { order: 'asc', size: 2 }, expected: [media.cyclamen, media.notocactus] }),
      },
      {
        name: 'paginates results',
        build: () => ({ payload: { order: 'asc', size: 1, page: 2 }, expected: [media.notocactus] }),
      },
      {
        // Frameleaf hashes asset checksums with SHA-256.
        name: 'filters by base64 SHA-256 checksum',
        build: () => ({
          payload: { checksum: '05qUBABumDZTCXxP31s+m+S8jYRtD1XAFyYeXl1WByQ=' },
          expected: [media.cyclamen],
        }),
      },
      {
        name: 'filters by hex SHA-256 checksum',
        build: () => ({
          payload: { checksum: 'd39a9404006e983653097c4fdf5b3e9be4bc8d846d0f55c017261e5e5d560724' },
          expected: [media.cyclamen],
        }),
      },
      {
        name: 'filters by asset id',
        build: () => ({ payload: { id: media.cyclamen.id }, expected: [media.cyclamen] }),
      },
      {
        name: 'filters by isFavorite=true',
        build: () => ({ payload: { isFavorite: true }, expected: [media.cyclamen] }),
      },
      {
        name: 'filters by isFavorite=false',
        build: () => ({ payload: { size: 1, isFavorite: false }, expected: [media.wood] }),
      },
      {
        name: 'filters by archive visibility',
        build: () => ({ payload: { visibility: AssetVisibility.Archive }, expected: [media.springs] }),
      },
      {
        name: 'filters by timeline visibility',
        build: () => ({ payload: { size: 1, visibility: AssetVisibility.Timeline }, expected: [media.wood] }),
      },
      {
        name: 'filters by IMAGE type',
        build: () => ({ payload: { size: 1, type: 'IMAGE' }, expected: [media.wood] }),
      },
      {
        name: 'filters by hidden VIDEO motion components',
        build: () => ({
          payload: { type: 'VIDEO', visibility: AssetVisibility.Hidden },
          expected: [{ id: expect.any(String) }, { id: expect.any(String) }, { id: expect.any(String) }],
        }),
      },
      {
        name: 'filters by trashedBefore (match)',
        build: () => ({ payload: { trashedBefore: NOW.plus({ hour: 1 }).toJSDate() }, expected: [media.silver] }),
      },
      {
        name: 'filters by trashedBefore (empty)',
        build: () => ({ payload: { trashedBefore: NOW.minus({ days: 1 }).toJSDate() }, expected: [] }),
      },
      {
        name: 'filters by trashedAfter (match)',
        build: () => ({ payload: { trashedAfter: NOW.minus({ hour: 1 }).toJSDate() }, expected: [media.silver] }),
      },
      {
        name: 'filters by trashedAfter (empty)',
        build: () => ({ payload: { trashedAfter: NOW.plus({ hour: 1 }).toJSDate() }, expected: [] }),
      },
      {
        name: 'filters by takenBefore (match)',
        build: () => ({ payload: { size: 1, takenBefore: NOW.plus({ hour: 1 }).toJSDate() }, expected: [media.wood] }),
      },
      {
        name: 'filters by takenBefore (empty)',
        build: () => ({ payload: { takenBefore: DateTime.fromObject({ year: 1234 }).toJSDate() }, expected: [] }),
      },
      {
        name: 'filters by takenAfter (match)',
        build: () => ({
          payload: { size: 1, takenAfter: DateTime.fromObject({ year: 1234 }).toJSDate() },
          expected: [media.wood],
        }),
      },
      {
        name: 'filters by takenAfter (empty)',
        build: () => ({ payload: { takenAfter: NOW.plus({ hour: 1 }).toJSDate() }, expected: [] }),
      },
      {
        name: 'filters by originalFileName substring',
        build: () => ({ payload: { originalFileName: 'rocks' }, expected: [media.rocks] }),
      },
      {
        name: 'filters by originalFileName with hyphens and type',
        build: () => ({
          payload: { originalFileName: 'samsung-one', type: 'IMAGE' },
          expected: [media.oneJpg5, media.oneJpg6, media.oneHeic6],
        }),
      },
      {
        name: 'filters by city name',
        build: () => ({ payload: { city: 'Accra', includeNull: true }, expected: [media.heic] }),
      },
      {
        name: 'filters by null city',
        build: () => ({
          payload: { city: null, visibility: AssetVisibility.Timeline, includeNull: true },
          expected: [media.wood],
        }),
      },
      {
        name: 'filters by state name',
        build: () => ({ payload: { state: 'New York', includeNull: true }, expected: [media.density] }),
      },
      {
        name: 'filters by null state',
        build: () => ({
          payload: { state: null, visibility: AssetVisibility.Timeline, includeNull: true },
          expected: [media.wood, media.notocactus],
        }),
      },
      {
        name: 'filters by country name',
        build: () => ({ payload: { country: 'France', includeNull: true }, expected: [media.falcon] }),
      },
      {
        name: 'filters by null country',
        build: () => ({
          payload: { country: null, visibility: AssetVisibility.Timeline, includeNull: true },
          expected: [media.wood],
        }),
      },
      {
        name: 'filters by camera make',
        build: () => ({ payload: { make: 'Canon', includeNull: true }, expected: [media.falcon, media.denali] }),
      },
      {
        name: 'filters by camera model',
        build: () => ({ payload: { model: 'Canon EOS 7D', includeNull: true }, expected: [media.denali] }),
      },
      {
        name: 'filters upload library with libraryId=null',
        build: () => ({ payload: { libraryId: null, size: 1 }, expected: [media.wood] }),
      },
    ];

    it.each(metadataCases)('$name', async ({ build }) => {
      const { payload, expected } = build();
      const res = await postSearch('/search/metadata', payload);
      expect(res.status).toBe(200);
      expect(Array.isArray(res.body.assets?.items)).toBe(true);
      expect(res.body.assets.items).toHaveLength(expected.length);
      for (const [index, item] of expected.entries()) {
        expect(res.body.assets.items[index]).toEqual(expect.objectContaining({ id: item.id }));
      }
    });

    it('rejects shared-link search without albumIds', async () => {
      const album = await utils.createAlbum(adminAccount.accessToken, { albumName: 'foo' });
      const link = await utils.createSharedLink(adminAccount.accessToken, {
        type: SharedLinkType.Album,
        albumId: album.id,
      });

      const res = await request(app).post(`/search/metadata?key=${link.key}`).send({});
      expect(res.status).toBe(400);
      expect(res.body).toEqual(
        errorDto.badRequest('Shared link access is only allowed in combination with an albumIds filter'),
      );
    });

    it('permits shared-link search scoped to its album', async () => {
      const uploaded = await utils.createAsset(adminAccount.accessToken);
      const album = await utils.createAlbum(adminAccount.accessToken, { albumName: 'foo', assetIds: [uploaded.id] });
      const link = await utils.createSharedLink(adminAccount.accessToken, {
        type: SharedLinkType.Album,
        albumId: album.id,
      });

      const res = await request(app)
        .post(`/search/metadata?key=${link.key}`)
        .send({ albumIds: [album.id] });
      expect(res.status).toBe(200);
      expect(res.body.assets.items).toEqual([expect.objectContaining({ id: uploaded.id })]);
    });
  });

  describe('POST /search/facets (FL-49)', () => {
    it('requires authentication', async () => {
      const res = await request(app).post('/search/facets').send({});
      expect(res.status).toBe(401);
    });

    it('reconciles facet counts with /search/statistics total', async () => {
      const [facetsRes, statsRes] = await Promise.all([
        postSearch('/search/facets', {}),
        postSearch('/search/statistics', {}),
      ]);

      expect(facetsRes.status).toBe(200);
      expect(facetsRes.body.total).toBe(statsRes.body.total);

      const countTotal = (fieldName: string) =>
        facetsRes.body.facets
          .find((entry: { fieldName: string }) => entry.fieldName === fieldName)
          .counts.reduce((acc: number, bucket: { count: number }) => acc + bucket.count, 0);

      for (const field of ['type', 'rating', 'isFavorite']) {
        expect(countTotal(field)).toBe(statsRes.body.total);
      }
    });

    it('narrows facet buckets using a structured filter', async () => {
      const res = await postSearch('/search/facets', {
        filter: { make: { eq: 'Canon' } },
        facets: ['make'],
        facetLimit: 3,
      });

      expect(res.status).toBe(200);
      expect(res.body.facets).toEqual([
        { fieldName: 'make', counts: res.body.total > 0 ? [{ value: 'Canon', count: res.body.total }] : [] },
      ]);
    });
  });

  describe('POST /search/histogram (FL-49)', () => {
    it('matches /search/statistics total for yearly buckets', async () => {
      const [histRes, statsRes] = await Promise.all([
        postSearch('/search/histogram', { granularity: 'year' }),
        postSearch('/search/statistics', {}),
      ]);

      expect(histRes.status).toBe(200);
      expect(histRes.body.granularity).toBe('year');
      expect(histRes.body.total).toBe(statsRes.body.total);
    });

    it('rejects unsupported granularity values', async () => {
      const res = await postSearch('/search/histogram', { granularity: 'week' });
      expect(res.status).toBe(400);
    });
  });

  describe('POST /search/smart/statistics (FL-49)', () => {
    it('rejects requests without a query', async () => {
      const res = await postSearch('/search/smart/statistics', {});
      expect(res.status).toBe(400);
    });
  });

  describe('POST /search/random', () => {
    beforeAll(
      withApiAssetReadiness(SETUP_BUDGET_MS, async (signal) => {
        const extra = await Promise.all(
          Array.from({ length: 6 }, () => utils.createAsset(adminAccount.accessToken, undefined, { signal })),
        );
        for (const item of extra) {
          await utils.waitForAssetReady(adminAccount.accessToken, item.id, { signal });
        }
      }),
      SETUP_BUDGET_MS + 5000,
    );

    describe.each([1, 2])('size=%i', (requestedSize) => {
      it.each(TEN_TIMES)(`returns ${requestedSize} owned random asset(s)`, async () => {
        const res = await postSearch('/search/random', { size: requestedSize });
        expect(res.status).toBe(200);
        const list: AssetResponseDto[] = res.body;
        expect(list).toHaveLength(requestedSize);
        for (const item of list) {
          expect(item.ownerId).toBe(adminAccount.userId);
        }
      });
    });
  });

  describe('GET /search/explore', () => {
    it('returns explore groupings including createdAt', async () => {
      const res = await getSearch('/search/explore');
      expect(res.status).toBe(200);
      expect(Array.isArray(res.body)).toBe(true);
      expect(res.body).toEqual(
        expect.arrayContaining([
          { fieldName: 'exifInfo.city', items: [] },
          {
            fieldName: 'createdAt',
            items: expect.arrayContaining([
              expect.objectContaining({ data: expect.objectContaining({ id: media.wood.id }) }),
            ]),
          },
        ]),
      );
    });
  });

  describe('GET /search/places', () => {
    it('returns matching place records for a city query', async () => {
      const queryName = 'Paris';
      const res = await getSearch(`/search/places?name=${queryName}`);

      expect(res.status).toBe(200);
      expect(Array.isArray(res.body)).toBe(true);
      expect(res.body.length).toBeGreaterThan(10);
      expect(res.body[0].name).toEqual(expect.stringContaining(queryName));
      expect(res.body[0].admin2name).toEqual(queryName);
    });
  });

  describe('GET /search/cities', () => {
    it('returns one distinct asset per populated city', async () => {
      const res = await getSearch('/search/cities');
      expect(res.status).toBe(200);
      expect(Array.isArray(res.body)).toBe(true);
      expect(res.body.length).toBeGreaterThan(10);

      const cityNames = res.body.map((entry: { exifInfo?: { city?: string } }) => entry.exifInfo?.city).filter(Boolean);
      expect(cityNames).toHaveLength(res.body.length);
      expect(new Set(cityNames).size).toBe(res.body.length);
    });
  });

  describe('GET /search/cities/counts', () => {
    it('requires authentication', async () => {
      const res = await request(app).get('/search/cities/counts');
      expect(res.status).toBe(401);
    });

    it('reports at least one item for every city in GET /search/cities', async () => {
      const [citiesRes, countsRes] = await Promise.all([
        getSearch('/search/cities'),
        getSearch('/search/cities/counts'),
      ]);

      expect(countsRes.status).toBe(200);
      const totals = new Map<string, number>(
        countsRes.body.map(({ city, count }: { city: string; count: number }) => [city, count]),
      );
      for (const entry of citiesRes.body) {
        expect(totals.get(entry.exifInfo.city)).toBeGreaterThanOrEqual(1);
      }
    });
  });

  describe('GET /search/suggestions', () => {
    const cases = SUGGESTION_EXPECTATIONS.flatMap(({ type, label, values }) => [
      { label: `${label} (including null)`, query: `type=${type}&includeNull=true`, expected: [...values, null] },
      { label: `${label} (non-null only)`, query: `type=${type}`, expected: values },
    ]);

    it.each(cases)('returns suggestions for $label', async ({ query, expected }) => {
      const res = await getSearch(`/search/suggestions?${query}`);
      expect(res.status).toBe(200);
      expect(res.body).toEqual(expected);
    });
  });
});
