import type { LoginResponseDto } from '@frameleaf/sdk';
import { createUserDto } from 'src/fixtures.js';
import { app, utils } from 'src/utils.js';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

const RETIRED_PRODUCT_KEY = {
  licenseKey: 'IMSV-6ECZ-91TE-WZRM-Q7AQ-MBN4-UW48-2CPT-71X9',
  activationKey: [
    '4kJUNUWMq13J14zqPFm1NodRcI6MV6DeOGvQNIgrM8Sc9nv669wyEVvFw1Nz4Kb1W7zLWblOtXEQzpRRqC4r4fKjewJxfbpeo9sEsqAVIfl4Ero',
    '-Vp1Dg21-sVdDGZEAy2oeTCXAyCT5d1JqrqR6N1qTAm4xOx9ujXQRFYhjRG8uwudw7_Q49pF18Tj5OEv9qCqElxztoNck4i6O_azsmsoOQrLIEN',
    'IWPh3EynBN3ESpYERdCgXO8MlWeuG14_V1HbNjnJPZDuvYg__YfMzoOEtfm1sCqEaJ2Ww-BaX7yGfuCL4XsuZlCQQNHjfscy_WywVfIZPKCiW8QR74i0cSzQ',
  ].join(''),
};

const anyStr = () => expect.any(String);
const anyNum = () => expect.any(Number);
const anyBool = () => expect.any(Boolean);
const anyArr = () => expect.any(Array);

const emptyUserUsage = (userId: string, username: string) => ({
  userId,
  userName: username,
  photos: 0,
  videos: 0,
  usage: 0,
  usagePhotos: 0,
  usageVideos: 0,
  quotaSizeInBytes: null,
  lastActiveAt: anyStr(),
});

describe('Server metadata and diagnostics (/server)', () => {
  let adminAccount: LoginResponseDto;
  let memberAccount: LoginResponseDto;

  const authOf = (account: LoginResponseDto) => ({ Authorization: `Bearer ${account.accessToken}` });

  beforeAll(async () => {
    await utils.resetDatabase();
    adminAccount = await utils.adminSetup({ onboarding: false });
    memberAccount = await utils.userSetup(adminAccount.accessToken, createUserDto.user1);
  });

  describe('about and storage', () => {
    it('GET /server/about returns build metadata and runtime toolchain versions', async () => {
      const res = await request(app).get('/server/about').set(authOf(adminAccount));
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        version: anyStr(),
        versionUrl: anyStr(),
        repository: 'Frameleaf/frameleaf-app',
        repositoryUrl: 'https://github.com/Frameleaf/frameleaf-app',
        build: '1234567890',
        buildUrl: 'https://github.com/Frameleaf/frameleaf-app/actions/runs/1234567890',
        buildImage: 'e2e',
        buildImageUrl: 'https://github.com/Frameleaf/frameleaf-app/pkgs/container/frameleaf-server',
        sourceRef: 'e2e',
        sourceCommit: 'e2eeeeeeeeeeeeeeeeee',
        sourceUrl: 'https://github.com/Frameleaf/frameleaf-app/commit/e2eeeeeeeeeeeeeeeeee',
        nodejs: anyStr(),
        ffmpeg: anyStr(),
        imagemagick: anyStr(),
        libvips: anyStr(),
        exiftool: anyStr(),
        licensed: false,
        systemTimeZone: anyStr(),
      });
      if ('libraw' in res.body) {
        expect(res.body.libraw).toEqual(anyStr());
      }
    });

    it('GET /server/storage returns disk capacity and breakdown buckets', async () => {
      const res = await request(app).get('/server/storage').set(authOf(adminAccount));
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        diskAvailable: anyStr(),
        diskAvailableRaw: anyNum(),
        diskSize: anyStr(),
        diskSizeRaw: anyNum(),
        diskUsagePercentage: anyNum(),
        diskUse: anyStr(),
        diskUseRaw: anyNum(),
        breakdown: {
          originalsBytes: anyNum(),
          encodedVideosBytes: anyNum(),
          thumbnailsBytes: anyNum(),
          backupsBytes: anyNum(),
        },
      });
    });
  });

  describe('ping and version endpoints', () => {
    it('GET /server/ping returns pong, stable server id, and setup status (FL-229, FL-292, FL-484)', async () => {
      const [first, second] = await Promise.all([request(app).get('/server/ping'), request(app).get('/server/ping')]);
      expect(first.status).toBe(200);
      expect(first.body).toEqual({
        res: 'pong',
        id: anyStr(),
        linked: false,
        lanDiscovery: anyBool(),
        name: anyStr(),
        setup: 'complete',
        cloud: expect.stringMatching(/^(available|unavailable)$/),
      });
      expect(second.body.id).toBe(first.body.id);
    });

    it('GET /server/version exposes semantic version parts', async () => {
      const res = await request(app).get('/server/version');
      expect(res.status).toBe(200);
      expect(res.body).toEqual(expect.objectContaining({ major: anyNum(), minor: anyNum(), patch: anyNum() }));
      expect(Object.keys(res.body)).toEqual(expect.arrayContaining(['major', 'minor', 'patch', 'prerelease']));
    });

    it('POST and GET /server/version-check enforce role rules and expose check metadata (FL-80)', async () => {
      const unauthCheck = await request(app).post('/server/version-check');
      expect(unauthCheck.status).toBe(401);
      const memberCheck = await request(app).post('/server/version-check').set(authOf(memberAccount));
      expect(memberCheck.status).toBe(403);

      const readRes = await request(app).get('/server/version-check').set(authOf(memberAccount));
      expect(readRes.status).toBe(200);
      expect(readRes.body).toHaveProperty('checkedAt');
      expect(readRes.body).toHaveProperty('releaseVersion');
    });
  });

  describe('features, public config, statistics, and media types', () => {
    it('GET /server/features reports default capability flags and HDR renderer details', async () => {
      const res = await request(app).get('/server/features');
      expect(res.status).toBe(200);

      const falseFlags = [
        'smartSearch',
        'askSearch',
        'configFile',
        'duplicateDetection',
        'facialRecognition',
        'importFaces',
        'oauth',
        'oauthAutoLaunch',
        'ocr',
        'imageDescription',
        'nsfwDetection',
        'videoUnderstanding',
        'nsfwHiding',
        'realtimeTranscoding',
        'email',
        'frameleafCloud',
        'remoteAccess',
        'cloudMl',
        'cloudBackup',
        'supporter',
      ] as const;
      const trueFlags = [
        'assistant',
        'map',
        'reverseGeocoding',
        'passwordLogin',
        'physicalDeduplication',
        'search',
        'sidecar',
        'trash',
        'prints',
        'printStore',
        // FL-2231: AI assistants may connect at /api/mcp unless an administrator turned it off
        'mcp',
      ] as const;

      const expectedFlags = Object.fromEntries([
        ...falseFlags.map((flag) => [flag, false]),
        ...trueFlags.map((flag) => [flag, true]),
      ]);

      expect(res.body).toEqual({
        ...expectedFlags,
        jobCapacity: { fromEnvironment: false, value: anyNum() },
        imageCapabilities: {
          experimentalEnabled: true,
          qualified: true,
          renderer: 'frameleaf-develop-hdr/4',
          codecs: { libheif: anyStr(), libultrahdr: anyStr() },
          decode: [
            'gain-map-jpeg',
            'sdr-heic',
            'pq-heic',
            'hlg-heic',
            'sdr-avif',
            'pq-avif',
            'hlg-avif',
            'apple-gain-map-heic',
            'iso-adaptive-heif',
          ],
          render: ['linear-hdr-develop'],
          export: ['sdr-jpeg', 'hdr-jpeg', 'hdr-heic'],
          unavailable: [],
        },
      });
    });

    it('GET /server/config returns public defaults and prompt template', async () => {
      const res = await request(app).get('/server/config');
      expect(res.status).toBe(200);
      const { defaultImageDescriptionRawPromptTemplate: promptTemplate, ...publicDefaults } = res.body;

      expect(publicDefaults).toEqual({
        loginPageMessage: '',
        loginPageMessageFormat: 'plain',
        serverName: '',
        serverLogo: '',
        accountRequests: false,
        oauthButtonText: 'Sign in with your provider',
        oauthAccountManagementUrl: '',
        trashDays: 30,
        sharedLinkDefaultExpiryDays: null,
        userDeleteDelay: 7,
        isInitialized: true,
        externalDomain: '',
        basePath: '',
        publicUsers: false,
        userVisibility: 'sharedWith',
        isOnboarded: false,
        isNewServerSetup: false,
        maintenanceMode: false,
        placesRestoring: anyBool(),
        mapDarkStyleUrl: 'https://tiles.frameleaf.cloud/v1/style/dark.json',
        mapLightStyleUrl: 'https://tiles.frameleaf.cloud/v1/style/light.json',
        minFaces: 3,
        frameleaf: {
          via: null,
          cloudConfigured: true,
          signInAvailable: false,
          signInRequired: false,
          publicUrl: null,
          // no secure home address in the test stack (FL-2371)
          localHttps: null,
        },
      });
      expect(promptTemplate).toEqual(anyStr());
      expect(promptTemplate).toContain('{schema}');
    });

    it('GET /server/statistics reports zeroed usage per user', async () => {
      const res = await request(app).get('/server/statistics').set(authOf(adminAccount));
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        photos: 0,
        videos: 0,
        usage: 0,
        usagePhotos: 0,
        usageVideos: 0,
        usageByUser: [
          emptyUserUsage(adminAccount.userId, 'Immich Admin'),
          emptyUserUsage(memberAccount.userId, 'User 1'),
        ],
      });
    });

    it('GET /server/media-types lists accepted file groups', async () => {
      const res = await request(app).get('/server/media-types');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        sidecar: ['.xmp'],
        image: anyArr(),
        video: anyArr(),
        font: anyArr(),
        boardsOriginals: true,
      });
    });
  });

  describe('licensing routes (FL-156)', () => {
    it('returns 404 across retired /server/license verbs', async () => {
      const headers = authOf(adminAccount);
      const responses = await Promise.all([
        request(app).put('/server/license').set(headers).send(RETIRED_PRODUCT_KEY),
        request(app).get('/server/license').set(headers),
        request(app).delete('/server/license').set(headers),
      ]);
      expect(responses.map((r) => r.status)).toEqual([404, 404, 404]);
    });

    it('reports an unlicensed server to admins and refuses non-admins on GET /admin/license', async () => {
      const adminRes = await request(app).get('/admin/license').set(authOf(adminAccount));
      expect(adminRes.status).toBe(200);
      expect(adminRes.body).toEqual(
        expect.objectContaining({ state: 'none', kind: null, licensed: false, key: null, plan: null }),
      );

      const memberRes = await request(app).get('/admin/license').set(authOf(memberAccount));
      expect(memberRes.status).toBe(403);
    });
  });
});
