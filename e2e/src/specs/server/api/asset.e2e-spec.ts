import {
  AssetMediaResponseDto,
  AssetMediaStatus,
  AssetTypeEnum,
  AssetVisibility,
  getAssetInfo,
  getMyUser,
  LoginResponseDto,
  SharedLinkType,
} from '@frameleaf/sdk';
import { exiftool } from 'exiftool-vendored';
import { DateTime } from 'luxon';
import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { Socket } from 'socket.io-client';
import { createUserDto, uuidDto } from 'src/fixtures.js';
import { makeRandomImage } from 'src/generators.js';
import { errorDto } from 'src/responses.js';
import { app, asBearerAuth, tempDir, testAssetDir, utils } from 'src/utils.js';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const GPS_SAMPLE = `${testAssetDir}/metadata/gps-position/thompson-springs.jpg`;
const RATING_SAMPLE = `${testAssetDir}/metadata/rating/mongolels.jpg`;

// Live-photo uploads + queue drain + teardown can take longer under CI runner load.
const LIVE_PHOTO_BUDGET_MS = 60_000;

const REFERENCE_DAY = DateTime.fromObject({ year: 2023, month: 11, day: 3 }) as DateTime<true>;
const PRIOR_DAY = REFERENCE_DAY.minus({ days: 1 });

const inspectExifTags = async (payload: Buffer, fileName: string) => {
  const outPath = join(tempDir, fileName);
  await writeFile(outPath, payload);
  return exiftool.read(outPath);
};

const bearer = (session: LoginResponseDto) => ({ Authorization: `Bearer ${session.accessToken}` });

const deleteAssetsReq = (session: LoginResponseDto, ids: string[], force?: boolean) =>
  request(app)
    .delete('/assets')
    .set(bearer(session))
    .send(force === undefined ? { ids } : { ids, force });

const waitWs = (
  event: Parameters<typeof utils.waitForWebsocketEvent>[0]['event'],
  id: string,
  timeout?: number,
  signal?: AbortSignal,
) => utils.waitForWebsocketEvent({ event, id, ...(timeout && { timeout }), ...(signal && { signal }) });

type FormatTuple = {
  relPath: string;
  fileCreatedAt?: string;
  size: number;
  dims?: [number, number];
  camera?: [string, string, (string | null)?];
  shot?: [string, number, number, number];
  taken?: string;
  tz?: string;
  gps?: [number | null, number | null];
  orient?: string;
  desc?: string;
};

const buildFormatSpec = (t: FormatTuple) => {
  const exifInfo: Record<string, unknown> = { fileSizeInByte: t.size };
  if (t.dims) {
    exifInfo.exifImageWidth = t.dims[0];
    exifInfo.exifImageHeight = t.dims[1];
  }
  if (t.camera) {
    exifInfo.make = t.camera[0];
    exifInfo.model = t.camera[1];
    if (t.camera.length === 3) {
      exifInfo.lensModel = t.camera[2];
    }
  }
  if (t.shot) {
    exifInfo.exposureTime = t.shot[0];
    exifInfo.fNumber = t.shot[1];
    exifInfo.focalLength = t.shot[2];
    exifInfo.iso = t.shot[3];
  }
  if (t.taken !== undefined) {
    exifInfo.dateTimeOriginal = t.taken;
  }
  if (t.tz !== undefined) {
    exifInfo.timeZone = t.tz;
  }
  if (t.gps) {
    exifInfo.latitude = t.gps[0];
    exifInfo.longitude = t.gps[1];
  }
  if (t.orient !== undefined) {
    exifInfo.orientation = t.orient;
  }
  if (t.desc !== undefined) {
    exifInfo.description = t.desc;
  }
  return {
    relPath: t.relPath,
    expected: {
      type: AssetTypeEnum.Image,
      originalFileName: basename(t.relPath),
      ...(t.fileCreatedAt && { fileCreatedAt: t.fileCreatedAt }),
      exifInfo,
    },
  };
};

const UPLOAD_FORMAT_SPECS = (
  [
    { relPath: 'formats/avif/8bit-sRGB.avif', size: 862_424, dims: [1617, 1080], desc: '' },
    {
      relPath: 'formats/jpg/el_torcal_rocks.jpg',
      size: 53_493,
      dims: [512, 341],
      camera: ['SONY', 'DSLR-A550'],
      shot: ['1/160', 11, 75, 200],
      taken: '2012-08-05T11:39:59+00:00',
      desc: 'SONY DSC',
    },
    { relPath: 'formats/jxl/8bit-sRGB.jxl', size: 1_780_777, dims: [1440, 1080], desc: '' },
    {
      relPath: 'formats/heic/IMG_2682.heic',
      fileCreatedAt: '2019-03-21T16:04:22.348Z',
      size: 880_703,
      dims: [4032, 3024],
      camera: ['Apple', 'iPhone 7', 'iPhone 7 back camera 3.99mm f/1.8'],
      shot: ['1/887', 1.8, 3.99, 20],
      taken: '2019-03-21T16:04:22.348+00:00',
      tz: 'America/Chicago',
      gps: [41.2203, -96.071625],
    },
    { relPath: 'formats/png/density_plot.png', size: 25_408, dims: [800, 800] },
    {
      relPath: 'formats/raw/Nikon/D80/glarus.nef',
      fileCreatedAt: '2010-07-20T17:27:12.000Z',
      size: 9_057_784,
      camera: ['NIKON CORPORATION', 'NIKON D80'],
      shot: ['1/200', 10, 18, 100],
      taken: '2010-07-20T17:27:12+00:00',
      orient: '1',
    },
    {
      relPath: 'formats/raw/Nikon/D700/philadelphia.nef',
      fileCreatedAt: '2016-09-22T21:10:29.060Z',
      size: 15_856_335,
      camera: ['NIKON CORPORATION', 'NIKON D700'],
      shot: ['1/400', 11, 85, 200],
      taken: '2016-09-22T21:10:29.06+00:00',
      tz: 'UTC-4',
      orient: '1',
    },
    {
      relPath: 'formats/raw/Panasonic/DMC-GH4/4_3.rw2',
      fileCreatedAt: '2018-05-10T08:42:37.842Z',
      size: 19_587_072,
      dims: [4608, 3456],
      camera: ['Panasonic', 'DMC-GH4'],
      shot: ['1/100', 3.2, 35, 400],
      taken: '2018-05-10T08:42:37.842+00:00',
      orient: '1',
    },
    {
      relPath: 'formats/raw/Sony/ILCE-6300/12bit-compressed-(3_2).arw',
      fileCreatedAt: '2016-09-27T10:51:44.000Z',
      size: 25_001_984,
      dims: [6048, 4024],
      camera: ['SONY', 'ILCE-6300', 'Sony E PZ 18-105mm F4 G OSS'],
      shot: ['1/320', 8, 97, 100],
      taken: '2016-09-27T10:51:44+00:00',
      orient: '1',
    },
    {
      relPath: 'formats/raw/Sony/ILCE-7M2/14bit-uncompressed-(3_2).arw',
      fileCreatedAt: '2016-01-08T14:08:01.000Z',
      size: 49_512_448,
      dims: [6048, 4024],
      camera: ['SONY', 'ILCE-7M2', 'Zeiss Batis 25mm F2'],
      shot: ['1.3', 22, 25, 100],
      taken: '2016-01-08T14:08:01+00:00',
      orient: '1',
    },
    {
      relPath: 'formats/raw/Canon/PowerShot_G12.CR2',
      fileCreatedAt: '2015-12-27T09:55:40.000Z',
      size: 11_113_617,
      dims: [3648, 2736],
      camera: ['Canon', 'Canon PowerShot G12', null],
      shot: ['1/1000', 4, 18.098, 80],
      taken: '2015-12-27T09:55:40+00:00',
      gps: [null, null],
      orient: '1',
    },
    {
      relPath: 'formats/raw/Fujifilm/X100V_compressed.RAF',
      fileCreatedAt: '2024-10-12T21:01:01.000Z',
      size: 13_551_312,
      dims: [6240, 4160],
      camera: ['FUJIFILM', 'X100V', null],
      shot: ['1/4000', 16, 23, 160],
      taken: '2024-10-12T21:01:01+00:00',
      gps: [null, null],
      orient: '6',
    },
    {
      relPath: 'formats/raw/Ricoh/GR3/Ricoh_GR3-450.DNG',
      fileCreatedAt: '2024-06-08T13:48:39.000Z',
      size: 31_175_472,
      dims: [6112, 4064],
      camera: ['RICOH IMAGING COMPANY, LTD.', 'RICOH GR III', '18.3mm F2.8'],
      shot: ['1/400', 5, 18.3, 100],
      taken: '2024-06-08T13:48:39+00:00',
      gps: [36.61324, -121.89785],
      orient: '1',
    },
  ] satisfies FormatTuple[]
).map((tuple) => buildFormatSpec(tuple));

// Reference SHA-1 digests of embedded motion-photo video tracks exported directly from stock mobile galleries.
const MOTION_PHOTO_VECTORS = [
  { relPath: 'formats/motionphoto/samsung-one-ui-5.jpg', expectedDigest: 'fr14niqCq6N20HB8rJYEvpsUVtI=' },
  { relPath: 'formats/motionphoto/samsung-one-ui-6.jpg', expectedDigest: 'lT9Uviw/FFJYCjfIxAGPTjzAmmw=' },
  { relPath: 'formats/motionphoto/samsung-one-ui-6.heic', expectedDigest: '/ejgzywvgvzvVhUYVfvkLzFBAF0=' },
  { relPath: 'formats/motionphoto/pixel-6-pro.jpg', expectedDigest: 'bFhLGbdK058PSk4FTfrSnoKWykc=' },
  { relPath: 'formats/motionphoto/pixel-8a.jpg', expectedDigest: '7YdY+WF0h+CXHbiXpi0HiCMTTjs=' },
];

describe('/assets API', () => {
  let adminSession: LoginResponseDto;
  let socket: Socket;

  let primaryUser: LoginResponseDto;
  let secondaryUser: LoginResponseDto;
  let limitedUser: LoginResponseDto;
  let metricsUser: LoginResponseDto;

  let primaryAssets: AssetMediaResponseDto[];
  let secondaryAssets: AssetMediaResponseDto[];
  let geoAsset: AssetMediaResponseDto;
  let ratedAsset: AssetMediaResponseDto;

  const bootstrapFixture = async () => {
    if (socket) {
      utils.disconnectWebsocket(socket);
    }
    await utils.resetDatabase();
    adminSession = await utils.adminSetup({ onboarding: false });

    [socket, primaryUser, secondaryUser, metricsUser, limitedUser] = await Promise.all([
      utils.connectWebsocket(adminSession.accessToken),
      utils.userSetup(adminSession.accessToken, createUserDto.create('1')),
      utils.userSetup(adminSession.accessToken, createUserDto.create('2')),
      utils.userSetup(adminSession.accessToken, createUserDto.create('stats')),
      utils.userSetup(adminSession.accessToken, createUserDto.userQuota),
    ]);

    await utils.createPartner(primaryUser.accessToken, secondaryUser.userId);

    geoAsset = await utils.createAsset(adminSession.accessToken, {
      assetData: { filename: 'thompson-springs.jpg', bytes: await readFile(GPS_SAMPLE) },
    });
    await utils.waitForWebsocketEvent({ event: 'assetUpload', id: geoAsset.id });

    ratedAsset = await utils.createAsset(adminSession.accessToken, {
      assetData: { filename: 'mongolels.jpg', bytes: await readFile(RATING_SAMPLE) },
    });
    await utils.waitForWebsocketEvent({ event: 'assetUpload', id: ratedAsset.id });

    primaryAssets = await Promise.all([
      utils.createAsset(primaryUser.accessToken),
      utils.createAsset(primaryUser.accessToken),
      utils.createAsset(primaryUser.accessToken, {
        isFavorite: true,
        fileCreatedAt: PRIOR_DAY.toUTC().toISO(),
        fileModifiedAt: PRIOR_DAY.toUTC().toISO(),
        assetData: { filename: 'example.mp4' },
      }),
      utils.createAsset(primaryUser.accessToken),
      utils.createAsset(primaryUser.accessToken),
    ]);

    secondaryAssets = [await utils.createAsset(secondaryUser.accessToken)];
    for (const item of [...primaryAssets, ...secondaryAssets]) {
      expect(item.status).toBe(AssetMediaStatus.Created);
    }

    await Promise.all([
      utils.createAsset(metricsUser.accessToken),
      utils.createAsset(metricsUser.accessToken, { isFavorite: true }),
      utils.createAsset(metricsUser.accessToken, { visibility: AssetVisibility.Archive }),
      utils.createAsset(metricsUser.accessToken, {
        visibility: AssetVisibility.Archive,
        isFavorite: true,
        assetData: { filename: 'example.mp4' },
      }),
    ]);

    const tagged = await utils.createPerson(primaryUser.accessToken, { name: 'Test Person' });
    await utils.createFace({ assetId: primaryAssets[0].id, personGroupId: tagged.id });
  };

  beforeAll(bootstrapFixture, 60_000);

  afterAll(() => {
    utils.disconnectWebsocket(socket);
  });

  describe('enrichment status (GET /assets/:id/image-enrichment, FL-36)', () => {
    it('reports missing description with null confidence prior to generation', async () => {
      const res = await request(app).get(`/assets/${primaryAssets[0].id}/image-enrichment`).set(bearer(primaryUser));
      expect(res.status).toBe(200);
      expect(res.body.description).toMatchObject({ status: 'missing', confidence: null });
    });
  });

  describe('asset downloads and renditions (GET /assets/:id/original, /thumbnail)', () => {
    it('serves PNG original bytes for uploaded assets', async () => {
      const res = await request(app).get(`/assets/${primaryAssets[0].id}/original`).set(bearer(primaryUser));
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toBe('image/png');
    });

    it('serves exact JPEG original bytes matching the stored asset digest', async () => {
      const res = await request(app).get(`/assets/${geoAsset.id}/original`).set(bearer(adminSession));
      expect(res.status).toBe(200);
      expect(res.body).toBeDefined();
      expect(res.type).toBe('image/jpeg');

      const record = await utils.getAssetInfo(adminSession.accessToken, geoAsset.id);
      const diskBytes = await readFile(GPS_SAMPLE);
      const digestFn = record.checksum.length === 44 ? utils.sha256 : utils.sha1;
      const diskDigest = digestFn(diskBytes);
      const responseDigest = digestFn(res.body);

      expect(diskDigest).toBe(responseDigest);
      expect(responseDigest).toBe(record.checksum);
    });

    it.each([
      { label: 'WebP thumbnail', query: 'format=WEBP', mime: 'image/webp', outName: 'thumbnail.webp' },
      { label: 'JPEG preview', query: 'size=preview', mime: 'image/jpeg', outName: 'thumbnail.jpg' },
    ])('strips GPS EXIF tags from $label', async ({ query, mime, outName }) => {
      await utils.waitForWebsocketEvent({ event: 'assetUpload', id: geoAsset.id });

      const res = await request(app).get(`/assets/${geoAsset.id}/thumbnail?${query}`).set(bearer(adminSession));
      expect(res.status).toBe(200);
      expect(res.body).toBeDefined();
      expect(res.type).toBe(mime);

      const tags = await inspectExifTags(res.body, outName);
      expect(tags).not.toHaveProperty('GPSLongitude');
      expect(tags).not.toHaveProperty('GPSLatitude');
    });
  });

  describe('reading asset details (GET /assets/:id)', () => {
    it('returns metadata and extracted EXIF rating for owned assets', async () => {
      const infoRes = await request(app).get(`/assets/${primaryAssets[0].id}`).set(bearer(primaryUser));
      expect(infoRes.status).toBe(200);
      expect(infoRes.body).toMatchObject({ id: primaryAssets[0].id });

      await utils.waitForWebsocketEvent({ event: 'assetUpload', id: ratedAsset.id });
      const ratedRes = await request(app).get(`/assets/${ratedAsset.id}`).set(bearer(adminSession));
      expect(ratedRes.status).toBe(200);
      expect(ratedRes.body).toMatchObject({ id: ratedAsset.id, exifInfo: expect.objectContaining({ rating: 3 }) });
    });

    it('allows shared-link access while stripping people data for unauthenticated viewers', async () => {
      const authedRes = await request(app).get(`/assets/${primaryAssets[0].id}`).set(bearer(primaryUser));
      expect(authedRes.status).toBe(200);
      expect(authedRes.body).toMatchObject({
        id: primaryAssets[0].id,
        isFavorite: false,
        people: [
          {
            birthDate: null,
            id: expect.any(String),
            isHidden: false,
            name: 'Test Person',
            thumbnailPath: '/my/awesome/thumbnail.jpg',
          },
        ],
      });

      const link = await utils.createSharedLink(primaryUser.accessToken, {
        type: SharedLinkType.Individual,
        assetIds: [primaryAssets[0].id],
      });
      const publicRes = await request(app).get(`/assets/${primaryAssets[0].id}?key=${link.key}`);
      expect(publicRes.status).toBe(200);
      expect(publicRes.body).toMatchObject({ id: primaryAssets[0].id, people: [] });
    });

    describe('partner asset isolation (FL-326)', () => {
      it('grants access to the partner copy while refusing the source asset', async () => {
        const copyId = await utils.waitForPartnerCopy(secondaryUser.userId, primaryAssets[0].id);
        const db = await utils.connectDatabase();
        const { rows } = await db.query(
          `SELECT copy.id, copy."ownerId", origin."sourceAssetId", origin."rootOwnerId"
           FROM public.asset_origin origin
           JOIN public.asset copy ON copy.id = origin."assetId"
           WHERE origin."sourceAssetId" = $1 AND origin."ownerId" = $2`,
          [primaryAssets[0].id, secondaryUser.userId],
        );
        expect(copyId).not.toBe(primaryAssets[0].id);
        expect(rows).toEqual([
          {
            id: copyId,
            ownerId: secondaryUser.userId,
            sourceAssetId: primaryAssets[0].id,
            rootOwnerId: primaryUser.userId,
          },
        ]);

        const sourceRes = await request(app).get(`/assets/${primaryAssets[0].id}`).set(bearer(secondaryUser));
        expect(sourceRes.status).toBe(400);

        const copyRes = await request(app).get(`/assets/${copyId}`).set(bearer(secondaryUser));
        expect(copyRes.status).toBe(200);
        expect(copyRes.body).toMatchObject({
          id: copyId,
          ownerId: secondaryUser.userId,
          origin: { rootOwnerId: primaryUser.userId },
        });
      }, 90_000);

      it('denies access to partner archived and trashed assets', async () => {
        const archived = await utils.createAsset(primaryUser.accessToken, { visibility: AssetVisibility.Archive });
        const archivedRes = await request(app).get(`/assets/${archived.id}`).set(bearer(secondaryUser));
        expect(archivedRes.status).toBe(400);

        const trashed = await utils.createAsset(primaryUser.accessToken);
        await utils.deleteAssets(primaryUser.accessToken, [trashed.id]);
        const trashedRes = await request(app).get(`/assets/${trashed.id}`).set(bearer(secondaryUser));
        expect(trashedRes.status).toBe(400);
      });
    });
  });

  describe('asset statistics (GET /assets/statistics)', () => {
    it.each([
      { label: 'unfiltered totals', query: {}, expected: { images: 3, videos: 1, total: 4 } },
      { label: 'favorites only', query: { isFavorite: true }, expected: { images: 1, videos: 1, total: 2 } },
      {
        label: 'archived only',
        query: { visibility: AssetVisibility.Archive },
        expected: { images: 1, videos: 1, total: 2 },
      },
      {
        label: 'archived favorites',
        query: { isFavorite: true, visibility: AssetVisibility.Archive },
        expected: { images: 0, videos: 1, total: 1 },
      },
      {
        label: 'non-favorite timeline items',
        query: { isFavorite: false, visibility: AssetVisibility.Timeline },
        expected: { images: 1, videos: 0, total: 1 },
      },
    ])('computes counts for $label', async ({ query, expected }) => {
      const res = await request(app).get('/assets/statistics').set(bearer(metricsUser)).query(query);
      expect(res.status).toBe(200);
      expect(res.body).toEqual(expected);
    });
  });

  const putPrimary = (payload: object, caller = primaryUser) =>
    request(app).put(`/assets/${primaryAssets[0].id}`).set(bearer(caller)).send(payload);

  describe('updating single assets (PUT /assets/:id)', () => {
    it('updates favorite status, archive visibility, and original timestamp', async () => {
      const initial = await utils.getAssetInfo(primaryUser.accessToken, primaryAssets[0].id);
      expect(initial.isFavorite).toBe(false);
      expect(initial.isArchived).toBe(false);

      const favRes = await putPrimary({ isFavorite: true });
      expect(favRes.status).toBe(200);
      expect(favRes.body).toMatchObject({ id: primaryAssets[0].id, isFavorite: true });

      const archRes = await putPrimary({ visibility: AssetVisibility.Archive });
      expect(archRes.status).toBe(200);
      expect(archRes.body).toMatchObject({ id: primaryAssets[0].id, isArchived: true });

      const dateRes = await putPrimary({ dateTimeOriginal: '2023-11-19T18:11:00.000-07:00' });
      expect(dateRes.status).toBe(200);
      expect(dateRes.body).toMatchObject({
        id: primaryAssets[0].id,
        exifInfo: expect.objectContaining({
          dateTimeOriginal: '2023-11-20T01:11:00+00:00',
          timeZone: 'UTC-7',
        }),
      });
    });

    it('validates and toggles live-photo video links', async () => {
      const photoAsVideo = await putPrimary({ livePhotoVideoId: primaryAssets[1].id });
      expect(photoAsVideo.status).toBe(400);
      expect(photoAsVideo.body).toEqual(errorDto.badRequest('Live photo video must be a video'));

      const foreignVideo = await utils.createAsset(secondaryUser.accessToken, {
        assetData: { filename: 'example.mp4' },
      });
      const foreignLink = await putPrimary({ livePhotoVideoId: foreignVideo.id });
      expect(foreignLink.status).toBe(400);
      expect(foreignLink.body).toEqual(errorDto.badRequest('Live photo video does not belong to the user'));

      const ownVideo = await utils.createAsset(primaryUser.accessToken, { assetData: { filename: 'example.mp4' } });
      const linked = await putPrimary({ livePhotoVideoId: ownVideo.id });
      expect(linked.status).toBe(200);
      expect(linked.body).toMatchObject({ id: primaryAssets[0].id, livePhotoVideoId: ownVideo.id });

      const unlinked = await putPrimary({ livePhotoVideoId: null });
      expect(unlinked.status).toBe(200);
      expect(unlinked.body).toMatchObject({ id: primaryAssets[0].id, livePhotoVideoId: null });
    });

    it.skip('updates dateTimeOriginal when an XMP sidecar provides DateTimeOriginal', async () => {
      const xmpPayload = [
        `<?xpacket begin='?' id='W5M0MpCehiHzreSzNTczkc9d'?>`,
        `<x:xmpmeta xmlns:x='adobe:ns:meta/' x:xmptk='Image::ExifTool 12.40'>`,
        `<rdf:RDF xmlns:rdf='http://www.w3.org/1999/02/22-rdf-syntax-ns#'>`,
        ` <rdf:Description rdf:about='' xmlns:exif='http://ns.adobe.com/exif/1.0/'>`,
        `  <exif:ExifVersion>0220</exif:ExifVersion>`,
        `  <exif:DateTimeOriginal>2024-07-11T10:32:52Z</exif:DateTimeOriginal>`,
        `  <exif:GPSVersionID>2.3.0.0</exif:GPSVersionID>`,
        ` </rdf:Description>`,
        `</rdf:RDF></x:xmpmeta><?xpacket end='w'?>`,
      ].join('\n');

      const { id } = await utils.createAsset(primaryUser.accessToken, {
        sidecarData: { bytes: Buffer.from(xmpPayload), filename: 'example.xmp' },
      });
      await utils.waitForQueueFinish(adminSession.accessToken, 'metadataExtraction');

      const loaded = await utils.getAssetInfo(primaryUser.accessToken, id);
      expect(loaded.exifInfo?.dateTimeOriginal).toBe('2024-07-11T10:32:52+00:00');

      const res = await request(app)
        .put(`/assets/${id}`)
        .set(bearer(primaryUser))
        .send({ dateTimeOriginal: '2023-11-19T18:11:00.000-07:00' });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        id,
        exifInfo: expect.objectContaining({ dateTimeOriginal: '2023-11-20T01:11:00+00:00' }),
      });
    });

    it('updates GPS coordinates directly', async () => {
      const res = await putPrimary({ latitude: 12, longitude: 12 });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        id: primaryAssets[0].id,
        exifInfo: expect.objectContaining({ latitude: 12, longitude: 12 }),
      });
    });

    // FL-36 (V-24): manually entered place labels survive subsequent metadata extraction.
    it(
      'preserves manually entered place names across metadata extraction',
      { timeout: process.env.CI ? 135_000 : 35_000 },
      async () => {
        const res = await putPrimary({
          latitude: 51.1784,
          longitude: -115.5708,
          city: ' Banff ',
          state: '',
          country: 'Canada',
        });
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({
          exifInfo: expect.objectContaining({ city: 'Banff', state: null, country: 'Canada' }),
        });

        await utils.waitForQueueFinish(adminSession.accessToken, 'sidecar');
        await utils.waitForQueueFinish(adminSession.accessToken, 'metadataExtraction');

        const reloaded = await getAssetInfo(
          { id: primaryAssets[0].id },
          { headers: asBearerAuth(primaryUser.accessToken) },
        );
        expect(reloaded.exifInfo).toMatchObject({ city: 'Banff', state: null, country: 'Canada' });
      },
    );

    it('re-geocodes a moved asset when no place name is supplied and blocks unauthorized edits', async () => {
      await putPrimary({ city: 'Typed City' });
      const moved = await putPrimary({ latitude: 0, longitude: 0 });
      expect(moved.status).toBe(200);

      await utils.waitForQueueFinish(adminSession.accessToken, 'sidecar');
      await utils.waitForQueueFinish(adminSession.accessToken, 'metadataExtraction');

      const reloaded = await getAssetInfo(
        { id: primaryAssets[0].id },
        { headers: asBearerAuth(primaryUser.accessToken) },
      );
      expect(reloaded.exifInfo?.city).not.toBe('Typed City');

      const forbidden = await putPrimary({ city: 'Elsewhere' }, secondaryUser);
      expect(forbidden.status).toBe(400);
    });

    it.skip('reverse-geocodes country for remote GPS coordinates', async () => {
      const res = await putPrimary({ latitude: 42, longitude: 69 });
      expect(res.status).toBe(200);
      await utils.waitForQueueFinish(adminSession.accessToken, 'metadataExtraction');

      const reloaded = await getAssetInfo(
        { id: primaryAssets[0].id },
        { headers: asBearerAuth(primaryUser.accessToken) },
      );
      expect(reloaded).toMatchObject({
        id: primaryAssets[0].id,
        exifInfo: expect.objectContaining({ city: null, country: 'Kazakhstan' }),
      });
    });

    it('updates description, star rating, rejection toggle, and returns tagged people', async () => {
      const descRes = await putPrimary({ description: 'Test asset description' });
      expect(descRes.status).toBe(200);
      expect(descRes.body).toMatchObject({
        id: primaryAssets[0].id,
        exifInfo: expect.objectContaining({ description: 'Test asset description' }),
      });

      const rateRes = await putPrimary({ rating: 2 });
      expect(rateRes.status).toBe(200);
      expect(rateRes.body).toMatchObject({
        id: primaryAssets[0].id,
        exifInfo: expect.objectContaining({ rating: 2 }),
      });

      const rejectRes = await putPrimary({ rating: -1 });
      expect(rejectRes.status).toBe(200);
      expect(rejectRes.body).toMatchObject({
        id: primaryAssets[0].id,
        exifInfo: expect.objectContaining({ rating: null, isRejected: true }),
      });

      const afterReject = await request(app).get(`/assets/${primaryAssets[0].id}`).set(bearer(primaryUser));
      expect(afterReject.status).toBe(200);
      expect(afterReject.body.exifInfo).toMatchObject({ rating: null, isRejected: true });

      const clearRes = await putPrimary({ rating: null });
      expect(clearRes.status).toBe(200);
      expect(clearRes.body.exifInfo).toMatchObject({ rating: null, isRejected: false });

      const afterClear = await request(app).get(`/assets/${primaryAssets[0].id}`).set(bearer(primaryUser));
      expect(afterClear.status).toBe(200);
      expect(afterClear.body.exifInfo).toMatchObject({ rating: null, isRejected: false });

      const peopleRes = await putPrimary({ isFavorite: true });
      expect(peopleRes.status).toBe(200);
      expect(peopleRes.body).toMatchObject({
        id: primaryAssets[0].id,
        isFavorite: true,
        people: [
          {
            birthDate: null,
            id: expect.any(String),
            isHidden: false,
            name: 'Test Person',
            thumbnailPath: '/my/awesome/thumbnail.jpg',
          },
        ],
      });
    });
  });

  describe('bulk updates (PUT /assets)', () => {
    // FL-36: bulk edits are atomic — any unauthorized or missing id aborts the whole batch.
    it('rejects batches containing unauthorized or nonexistent asset ids without partial writes', async () => {
      const unauthorized = await request(app)
        .put('/assets')
        .set(bearer(primaryUser))
        .send({ ids: [primaryAssets[0].id, secondaryAssets[0].id], isFavorite: true });
      expect(unauthorized.status).toBe(400);

      const intact = await utils.getAssetInfo(secondaryUser.accessToken, secondaryAssets[0].id);
      expect(intact.isFavorite).toBe(false);

      const stale = await request(app)
        .put('/assets')
        .set(bearer(primaryUser))
        .send({ ids: [primaryAssets[0].id, '00000000-0000-4000-8000-000000000000'], rating: 3 });
      expect(stale.status).toBe(400);
    });

    it('shifts dateTimeOriginal using dateTimeRelative minutes', async () => {
      const res = await request(app)
        .put('/assets/')
        .set(bearer(primaryUser))
        .send({ ids: [primaryAssets[0].id], dateTimeRelative: -1441 });
      expect(res.status).toBe(204);
      expect(res.body).toEqual({});

      const updated = await request(app).get(`/assets/${primaryAssets[0].id}`).set(bearer(primaryUser));
      expect(updated.body).toMatchObject({
        id: primaryAssets[0].id,
        exifInfo: expect.objectContaining({ dateTimeOriginal: '2023-11-19T01:10:00+00:00' }),
      });
    });
  });

  describe('deleting assets and live-photo cleanup (DELETE /assets)', () => {
    it('rejects unknown asset ids and moves owned assets to trash', async () => {
      const missingRes = await deleteAssetsReq(adminSession, [uuidDto.notFound]);
      expect(missingRes.status).toBe(400);
      expect(missingRes.body).toEqual(errorDto.badRequest('Not found or no asset.delete access'));

      const { id } = await utils.createAsset(adminSession.accessToken);
      const initialAsset = await utils.getAssetInfo(adminSession.accessToken, id);
      expect(initialAsset.isTrashed).toBe(false);

      const trashRes = await deleteAssetsReq(adminSession, [id]);
      expect(trashRes.status).toBe(204);
      const trashedAsset = await utils.getAssetInfo(adminSession.accessToken, id);
      expect(trashedAsset.isTrashed).toBe(true);
    });

    it(
      'permanently purges a trashed asset when force=true',
      { timeout: process.env.CI ? 85_000 : 35_000 },
      async () => {
        const { id } = await utils.createAsset(adminSession.accessToken);

        const trashRes = await deleteAssetsReq(adminSession, [id]);
        expect(trashRes.status).toBe(204);
        const trashedAsset = await utils.getAssetInfo(adminSession.accessToken, id);
        expect(trashedAsset.isTrashed).toBe(true);
        await utils.waitForAllQueuesFinish(adminSession.accessToken);

        const purgeRes = await deleteAssetsReq(adminSession, [id], true);
        expect(purgeRes.status).toBe(204);
        await waitWs('assetDelete', id);

        const lookup = await request(app).get(`/assets/${id}`).set(bearer(adminSession));
        expect(lookup.status).toBe(400);
      },
    );

    it(
      'removes an unshared live-photo motion track when its still photo is purged',
      { timeout: LIVE_PHOTO_BUDGET_MS },
      async ({ signal, onTestFinished }) => {
        onTestFinished(() => utils.settlePendingWaits(signal));
        const { id: clipId } = await utils.createAsset(
          adminSession.accessToken,
          { assetData: { filename: 'test.mp4', bytes: makeRandomImage() } },
          { signal },
        );
        const { id: stillId } = await utils.createAsset(
          adminSession.accessToken,
          { livePhotoVideoId: clipId },
          { signal },
        );

        await waitWs('assetUpload', stillId, LIVE_PHOTO_BUDGET_MS, signal);
        await waitWs('assetHidden', clipId, LIVE_PHOTO_BUDGET_MS, signal);
        const stillInfo = await utils.getAssetInfo(adminSession.accessToken, stillId);
        expect(stillInfo.livePhotoVideoId).toBe(clipId);
        await utils.waitForAllQueuesFinish(adminSession.accessToken, signal);

        const res = await deleteAssetsReq(adminSession, [stillId], true);
        expect(res.status).toBe(204);

        await waitWs('assetDelete', stillId, LIVE_PHOTO_BUDGET_MS, signal);
        await waitWs('assetDelete', clipId, LIVE_PHOTO_BUDGET_MS, signal);
      },
    );

    it(
      'retains a motion track still referenced by another live photo',
      { timeout: LIVE_PHOTO_BUDGET_MS },
      async ({ signal, onTestFinished }) => {
        onTestFinished(() => utils.settlePendingWaits(signal));
        const { id: clipId } = await utils.createAsset(
          adminSession.accessToken,
          { assetData: { filename: 'test.mp4', bytes: makeRandomImage() } },
          { signal },
        );
        const { id: firstStill } = await utils.createAsset(
          adminSession.accessToken,
          { livePhotoVideoId: clipId },
          { signal },
        );
        const { id: secondStill } = await utils.createAsset(
          adminSession.accessToken,
          { livePhotoVideoId: clipId },
          { signal },
        );

        await waitWs('assetUpload', firstStill, LIVE_PHOTO_BUDGET_MS, signal);
        await waitWs('assetUpload', secondStill, LIVE_PHOTO_BUDGET_MS, signal);
        await waitWs('assetHidden', clipId, LIVE_PHOTO_BUDGET_MS, signal);
        const firstStillInfo = await utils.getAssetInfo(adminSession.accessToken, firstStill);
        expect(firstStillInfo.livePhotoVideoId).toBe(clipId);
        await utils.waitForAllQueuesFinish(adminSession.accessToken, signal);

        const res = await deleteAssetsReq(adminSession, [firstStill], true);
        expect(res.status).toBe(204);

        await waitWs('assetDelete', firstStill, LIVE_PHOTO_BUDGET_MS, signal);
        await utils.waitForQueueFinish(adminSession.accessToken, 'backgroundTask', undefined, signal);

        await expect(utils.getAssetInfo(adminSession.accessToken, clipId)).resolves.toMatchObject({ id: clipId });
        await expect(utils.getAssetInfo(adminSession.accessToken, secondStill)).resolves.toMatchObject({
          id: secondStill,
          livePhotoVideoId: clipId,
        });
      },
    );
  });

  describe('uploading media, quotas, motion photos, and HDR (POST /assets)', () => {
    beforeAll(bootstrapFixture, 60_000);

    it.each(UPLOAD_FORMAT_SPECS)(
      'ingests and extracts EXIF metadata for $relPath',
      async ({ relPath, expected }) => {
        const fullPath = join(testAssetDir, relPath);
        const uploaded = await utils.createAsset(adminSession.accessToken, {
          assetData: { bytes: await readFile(fullPath), filename: basename(fullPath) },
        });
        expect(uploaded.status).toBe(AssetMediaStatus.Created);

        // FL-281: RAW files render thumbnails from sensor data, so allow generous processing time.
        await utils.waitForWebsocketEvent({ event: 'assetUpload', id: uploaded.id, timeout: 60_000 });

        const record = await utils.getAssetInfo(adminSession.accessToken, uploaded.id);
        expect(record.exifInfo).toBeDefined();
        expect(record.exifInfo).toMatchObject(expected.exifInfo);
        expect(record).toMatchObject(expected);
      },
      90_000,
    );

    it('detects duplicate uploads by content digest', async () => {
      const dupPath = 'formats/jpeg/el_torcal_rocks.jpeg';
      const uploaded = await utils.createAsset(adminSession.accessToken, {
        assetData: { bytes: await readFile(join(testAssetDir, dupPath)), filename: basename(dupPath) },
      });
      expect(uploaded.status).toBe(AssetMediaStatus.Duplicate);
    });

    it('accounts for used storage quota and blocks uploads exceeding the quota limit', async () => {
      const nowIso = new Date().toISOString();
      const accepted = await request(app)
        .post('/assets')
        .set(bearer(limitedUser))
        .field('fileCreatedAt', nowIso)
        .field('fileModifiedAt', nowIso)
        .attach('assetData', makeRandomImage(), 'example.jpg');
      expect(accepted.status).toBe(201);
      expect(accepted.body).toEqual({ id: expect.any(String), status: AssetMediaStatus.Created });

      const profile = await getMyUser({ headers: asBearerAuth(limitedUser.accessToken) });
      expect(profile).toEqual(expect.objectContaining({ quotaUsageInBytes: 70 }));

      const rejected = await request(app)
        .post('/assets')
        .set(bearer(limitedUser))
        .field('fileCreatedAt', nowIso)
        .field('fileModifiedAt', nowIso)
        .attach('assetData', randomBytes(2014), 'example.jpg');
      expect(rejected.status).toBe(400);
      expect(rejected.body).toEqual(errorDto.badRequest('Quota has been exceeded!'));
    });

    it.each(MOTION_PHOTO_VECTORS)(
      'extracts motion-photo video track matching reference digest for $relPath',
      async ({ relPath, expectedDigest }) => {
        const uploaded = await utils.createAsset(adminSession.accessToken, {
          assetData: { bytes: await readFile(join(testAssetDir, relPath)), filename: basename(relPath) },
        });
        await utils.waitForWebsocketEvent({ event: 'assetUpload', id: uploaded.id });
        expect(uploaded.status).toBe(AssetMediaStatus.Created);

        const still = await utils.getAssetInfo(adminSession.accessToken, uploaded.id);
        expect(still.livePhotoVideoId).toBeDefined();

        const track = await utils.getAssetInfo(adminSession.accessToken, still.livePhotoVideoId as string);
        expect(track.checksum).toStrictEqual(expectedDigest);
      },
    );

    it(
      'emits assetUpload with SDR preview first and assetHdrReady once HDR renditions finish',
      { timeout: 60_000 },
      async () => {
        const rawJpeg = await readFile(join(testAssetDir, 'formats/motionphoto/pixel-8a.jpg'));
        // Insert a JPEG COM marker after SOI so this upload is distinct from the motion-photo vector above.
        const distinctJpeg = Buffer.concat([
          rawJpeg.subarray(0, 2),
          Buffer.from([0xff, 0xfe, 0x00, 0x09]),
          Buffer.from('FL-2080'),
          rawJpeg.subarray(2),
        ]);
        const { id } = await utils.createAsset(adminSession.accessToken, {
          assetData: { bytes: distinctJpeg, filename: 'pixel-8a-hdr.jpg' },
        });

        const fetchPreview = (dynamicRange: string) =>
          request(app)
            .get(`/assets/${id}/thumbnail`)
            .query({ size: 'preview', dynamicRange })
            .set(bearer(adminSession));

        await utils.waitForWebsocketEvent({ event: 'assetUpload', id });
        const initial = await utils.getAssetInfo(adminSession.accessToken, id);
        expect(initial.imageRenditions).toMatchObject({ sdrPreview: true, hdrPreview: false });
        await fetchPreview('auto').expect(200);

        await utils.waitForWebsocketEvent({ event: 'assetHdrReady', id, timeout: 40_000 });
        const finalInfo = await utils.getAssetInfo(adminSession.accessToken, id);
        expect(finalInfo.imageRenditions).toMatchObject({ hdrPreview: true, hdrFullsize: true });
        await fetchPreview('hdr').expect(200);
      },
    );
  });
});
