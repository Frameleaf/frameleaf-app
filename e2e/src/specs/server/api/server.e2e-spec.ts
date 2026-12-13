import { LoginResponseDto } from '@frameleaf/sdk';
import { createUserDto } from 'src/fixtures.js';
import { app, utils } from 'src/utils.js';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

const serverLicense = {
  licenseKey: 'IMSV-6ECZ-91TE-WZRM-Q7AQ-MBN4-UW48-2CPT-71X9',
  activationKey:
    '4kJUNUWMq13J14zqPFm1NodRcI6MV6DeOGvQNIgrM8Sc9nv669wyEVvFw1Nz4Kb1W7zLWblOtXEQzpRRqC4r4fKjewJxfbpeo9sEsqAVIfl4Ero-Vp1Dg21-sVdDGZEAy2oeTCXAyCT5d1JqrqR6N1qTAm4xOx9ujXQRFYhjRG8uwudw7_Q49pF18Tj5OEv9qCqElxztoNck4i6O_azsmsoOQrLIENIWPh3EynBN3ESpYERdCgXO8MlWeuG14_V1HbNjnJPZDuvYg__YfMzoOEtfm1sCqEaJ2Ww-BaX7yGfuCL4XsuZlCQQNHjfscy_WywVfIZPKCiW8QR74i0cSzQ',
};

describe('/server', () => {
  let admin: LoginResponseDto;
  let nonAdmin: LoginResponseDto;

  beforeAll(async () => {
    await utils.resetDatabase();
    admin = await utils.adminSetup({ onboarding: false });
    nonAdmin = await utils.userSetup(admin.accessToken, createUserDto.user1);
  });

  describe('GET /server/about', () => {
    it('should return about information', async () => {
      const { status, body } = await request(app)
        .get('/server/about')
        .set('Authorization', `Bearer ${admin.accessToken}`);
      expect(status).toBe(200);
      expect(body).toMatchObject({
        version: expect.any(String),
        versionUrl: expect.any(String),
        repository: 'Frameleaf/frameleaf-app',
        repositoryUrl: 'https://github.com/Frameleaf/frameleaf-app',
        build: '1234567890',
        buildUrl: 'https://github.com/Frameleaf/frameleaf-app/actions/runs/1234567890',
        buildImage: 'e2e',
        buildImageUrl: 'https://github.com/Frameleaf/frameleaf-app/pkgs/container/frameleaf-server',
        sourceRef: 'e2e',
        sourceCommit: 'e2eeeeeeeeeeeeeeeeee',
        sourceUrl: 'https://github.com/Frameleaf/frameleaf-app/commit/e2eeeeeeeeeeeeeeeeee',
        nodejs: expect.any(String),
        ffmpeg: expect.any(String),
        imagemagick: expect.any(String),
        libvips: expect.any(String),
        exiftool: expect.any(String),
        licensed: false,
        systemTimeZone: expect.any(String),
      });
      if ('libraw' in body) {
        expect(body.libraw).toEqual(expect.any(String));
      }
    });
  });

  describe('GET /server/storage', () => {
    it('should return the disk information', async () => {
      const { status, body } = await request(app)
        .get('/server/storage')
        .set('Authorization', `Bearer ${admin.accessToken}`);
      expect(status).toBe(200);
      expect(body).toEqual({
        diskAvailable: expect.any(String),
        diskAvailableRaw: expect.any(Number),
        diskSize: expect.any(String),
        diskSizeRaw: expect.any(Number),
        diskUsagePercentage: expect.any(Number),
        diskUse: expect.any(String),
        diskUseRaw: expect.any(Number),
        breakdown: {
          originalsBytes: expect.any(Number),
          encodedVideosBytes: expect.any(Number),
          thumbnailsBytes: expect.any(Number),
          backupsBytes: expect.any(Number),
        },
      });
    });
  });

  describe('GET /server/ping', () => {
    it('should respond with pong and this server’s identity (FL-229)', async () => {
      const { status, body } = await request(app).get('/server/ping');
      expect(status).toBe(200);
      expect(body).toEqual({
        res: 'pong',
        id: expect.any(String),
        linked: false,
        // FL-484: the host-network Docker discovery companion reads this to withdraw its announcement
        lanDiscovery: expect.any(Boolean),
        name: expect.any(String),
        // FL-292: the e2e server has its administrator; whether Frameleaf Cloud is configured varies
        setup: 'complete',
        cloud: expect.stringMatching(/^(available|unavailable)$/),
      });
    });

    it('returns the same stable id on a later ping (FL-229)', async () => {
      const first = await request(app).get('/server/ping');
      const second = await request(app).get('/server/ping');
      expect(first.body.id).toBe(second.body.id);
    });
  });

  describe('GET /server/version', () => {
    it('should respond with the server version', async () => {
      const { status, body } = await request(app).get('/server/version');
      expect(status).toBe(200);
      expect(body).toEqual(
        expect.objectContaining({
          major: expect.any(Number),
          minor: expect.any(Number),
          patch: expect.any(Number),
        }),
      );
      expect(Object.keys(body)).toEqual(expect.arrayContaining(['major', 'minor', 'patch', 'prerelease']));
    });
  });

  describe('POST /server/version-check (FL-80)', () => {
    it('requires authentication', async () => {
      const { status } = await request(app).post('/server/version-check');
      expect(status).toBe(401);
    });

    it('is refused to a non-administrator', async () => {
      const { status } = await request(app)
        .post('/server/version-check')
        .set('Authorization', `Bearer ${nonAdmin.accessToken}`);
      expect(status).toBe(403);
    });
  });

  describe('GET /server/version-check (FL-80)', () => {
    it('reads the last recorded check for any account', async () => {
      const { status, body } = await request(app)
        .get('/server/version-check')
        .set('Authorization', `Bearer ${nonAdmin.accessToken}`);
      expect(status).toBe(200);
      expect(body).toHaveProperty('checkedAt');
      expect(body).toHaveProperty('releaseVersion');
    });
  });

  describe('GET /server/features', () => {
    it('should respond with the server features', async () => {
      const { status, body } = await request(app).get('/server/features');
      expect(status).toBe(200);
      expect(body).toEqual({
        smartSearch: false,
        askSearch: false,
        assistant: true,
        configFile: false,
        duplicateDetection: false,
        facialRecognition: false,
        map: true,
        reverseGeocoding: true,
        importFaces: false,
        oauth: false,
        oauthAutoLaunch: false,
        ocr: false,
        imageDescription: false,
        nsfwDetection: false,
        videoUnderstanding: false,
        nsfwHiding: false,
        passwordLogin: true,
        physicalDeduplication: true,
        realtimeTranscoding: false,
        search: true,
        sidecar: true,
        trash: true,
        email: false,
        // FL-156: nothing cloud-connected until the server is linked to Frameleaf Cloud or licensed
        frameleafCloud: false,
        remoteAccess: false,
        cloudMl: false,
        cloudBackup: false,
        supporter: false,
        // FL-754: test servers run on the print sandbox; a released server answers false
        prints: true,
        // FL-1265: depends on the runner's processors
        jobCapacity: { fromEnvironment: false, value: expect.any(Number) },
        imageCapabilities: {
          experimentalEnabled: true,
          qualified: true,
          renderer: 'frameleaf-develop-hdr/4',
          codecs: { libheif: expect.any(String), libultrahdr: expect.any(String) },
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
  });

  describe('GET /server/config', () => {
    it('should respond with the server configuration', async () => {
      const { status, body } = await request(app).get('/server/config');
      expect(status).toBe(200);
      const { defaultImageDescriptionRawPromptTemplate, ...rest } = body;
      expect(rest).toEqual({
        loginPageMessage: '',
        loginPageMessageFormat: 'plain',
        serverName: '',
        serverLogo: '',
        // FL-876: asking for an account from the sign-in page is off until an administrator turns it on
        accountRequests: false,
        oauthButtonText: 'Sign in with your provider',
        oauthAccountManagementUrl: '',
        trashDays: 30,
        sharedLinkDefaultExpiryDays: null,
        userDeleteDelay: 7,
        isInitialized: true,
        externalDomain: '',
        // FL-962: empty unless Frameleaf runs under a sub-path
        basePath: '',
        // FL-865: a new server lists only the people someone already shares with
        publicUsers: false,
        userVisibility: 'sharedWith',
        isOnboarded: false,
        isNewServerSetup: false,
        maintenanceMode: false,
        // FL-402: the worker may still be putting the place data back from its first start
        placesRestoring: expect.any(Boolean),
        mapDarkStyleUrl: 'https://tiles.frameleaf.cloud/v1/style/dark.json',
        mapLightStyleUrl: 'https://tiles.frameleaf.cloud/v1/style/light.json',
        minFaces: 3,
        frameleaf: {
          via: null,
          cloudConfigured: true,
          signInAvailable: false,
          signInRequired: false,
          publicUrl: null,
        },
      });
      expect(defaultImageDescriptionRawPromptTemplate).toEqual(expect.any(String));
      expect(defaultImageDescriptionRawPromptTemplate).toContain('{schema}');
    });
  });

  describe('GET /server/statistics', () => {
    it('should return the server stats', async () => {
      const { status, body } = await request(app)
        .get('/server/statistics')
        .set('Authorization', `Bearer ${admin.accessToken}`);
      expect(status).toBe(200);
      expect(body).toEqual({
        photos: 0,
        usage: 0,
        usagePhotos: 0,
        usageVideos: 0,
        usageByUser: [
          {
            quotaSizeInBytes: null,
            photos: 0,
            usage: 0,
            usagePhotos: 0,
            usageVideos: 0,
            userName: 'Immich Admin',
            lastActiveAt: expect.any(String),
            userId: admin.userId,
            videos: 0,
          },
          {
            quotaSizeInBytes: null,
            photos: 0,
            usage: 0,
            usagePhotos: 0,
            usageVideos: 0,
            userName: 'User 1',
            lastActiveAt: expect.any(String),
            userId: nonAdmin.userId,
            videos: 0,
          },
        ],
        videos: 0,
      });
    });
  });

  describe('GET /server/media-types', () => {
    it('should return accepted media types', async () => {
      const { status, body } = await request(app).get('/server/media-types');
      expect(status).toBe(200);
      expect(body).toEqual({
        sidecar: ['.xmp'],
        image: expect.any(Array),
        video: expect.any(Array),
        font: expect.any(Array),
        // FL-1425: Boards keeps other files as downloadable originals
        boardsOriginals: true,
      });
    });
  });

  describe('/server/license (retired product key)', () => {
    it('answers 404 now that licence certificates replace the product key (FL-156)', async () => {
      const auth = { Authorization: `Bearer ${admin.accessToken}` };
      const set = await request(app).put('/server/license').set(auth).send(serverLicense);
      expect(set.status).toBe(404);
      const get = await request(app).get('/server/license').set(auth);
      expect(get.status).toBe(404);
      const remove = await request(app).delete('/server/license').set(auth);
      expect(remove.status).toBe(404);
    });
  });

  describe('GET /admin/license (FL-156)', () => {
    it('reports no key and no plan on a new server', async () => {
      const { status, body } = await request(app)
        .get('/admin/license')
        .set('Authorization', `Bearer ${admin.accessToken}`);
      expect(status).toBe(200);
      expect(body).toEqual(
        expect.objectContaining({ state: 'none', kind: null, licensed: false, key: null, plan: null }),
      );
    });

    it('is refused to a non-administrator', async () => {
      const { status } = await request(app)
        .get('/admin/license')
        .set('Authorization', `Bearer ${nonAdmin.accessToken}`);
      expect(status).toBe(403);
    });
  });
});
