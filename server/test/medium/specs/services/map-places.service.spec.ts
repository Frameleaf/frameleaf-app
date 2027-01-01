import { Kysely, sql } from 'kysely';
import { mapAsset } from 'src/dtos/asset-response.dto.js';
import { AssetLockReason, AssetType, AssetVisibility, MemoryType, Permission } from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MapRepository } from 'src/repositories/map.repository.js';
import { MemoryRepository } from 'src/repositories/memory.repository.js';
import { PersonRepository } from 'src/repositories/person.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { DB } from 'src/schema/index.js';
import { MapService } from 'src/services/map.service.js';
import { MemoryService } from 'src/services/memory.service.js';
import { captureDetails } from 'src/utils/capture-details.js';
import { emptyHiddenContentFilter } from 'src/utils/hidden-content.js';
import { distanceMeters } from 'src/utils/named-place.js';
import { noteOwnChange } from 'src/utils/own-changes.js';
import { newMediumService } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getActiveForkKyselyDB as getKyselyDB } from 'test/utils.js';

/** FL-2488: what the Places page shows, and that nothing hidden from the session shapes any of it. */

let db: Kysely<DB>;

const real = [
  AccessRepository,
  AssetRepository,
  ConfigRepository,
  MapRepository,
  MemoryRepository,
  PersonRepository,
  SystemMetadataRepository,
  UserRepository,
];

const setup = async () => {
  const map = newMediumService(MapService, { database: db, real, mock: [LoggingRepository] });
  const memory = newMediumService(MemoryService, { database: db, real, mock: [LoggingRepository] });
  const { ctx } = map;
  const { user } = await ctx.newUser();
  const auth = factory.auth({ user, session: { hasElevatedPermission: false } });
  const unlocked = factory.auth({ user, session: { hasElevatedPermission: true } });

  type Photo = {
    at: [latitude: number, longitude: number];
    on?: string;
    city?: string | null;
    altitude?: number;
    type?: AssetType;
    visibility?: AssetVisibility;
    deletedAt?: Date;
    ownerId?: string;
    looks?: number;
  };
  const photo = async ({ at, on = '2020-06-01', city = 'Calgary', altitude, looks, ...asset }: Photo) => {
    const date = new Date(on.length === 10 ? `${on}T12:00:00.000Z` : on);
    const created = await ctx.newAsset({ ownerId: user.id, fileCreatedAt: date, localDateTime: date, ...asset });
    const { id } = created.asset;
    await ctx.newExif({
      assetId: id!,
      latitude: at[0],
      longitude: at[1],
      altitude: altitude ?? null,
      imageDirection: 90,
      city,
      state: null,
      country: 'Canada',
    });
    if (looks !== undefined) {
      const embedding = JSON.stringify([Math.cos(looks), Math.sin(looks), ...Array.from({ length: 766 }, () => 0)]);
      await db.insertInto('smart_search').values({ assetId: id!, embedding }).execute();
    }
    return id!;
  };
  /** One of each kind of item an ordinary session must never see. */
  const hiddenPhotos = async (extra: Photo) => {
    const { person } = await ctx.newPerson({ ownerId: user.id, name: 'Secret' });
    const ofPerson = await photo(extra);
    await ctx.newAssetFace({ assetId: ofPerson, personGroupId: person.personGroupId });
    const { user: other } = await ctx.newUser();
    return {
      locked: await photo({ ...extra, visibility: AssetVisibility.Locked }),
      ofPerson,
      trashed: await photo({ ...extra, deletedAt: new Date() }),
      archived: await photo({ ...extra, visibility: AssetVisibility.Archive }),
      others: await photo({ ...extra, ownerId: other.id }),
      /** the ordinary session, with the person marked Locked */
      auth: {
        ...auth,
        hiddenContent: { ...emptyHiddenContentFilter(user.id), personIds: [person.personGroupId] },
      },
    };
  };
  return { sut: map.sut, memories: memory.sut, ctx, user, auth, unlocked, photo, hiddenPhotos };
};

const landmark = async (
  id: string,
  [latitude, longitude]: [number, number],
  {
    rank = 10,
    size,
    names = {},
    radiusM = 1000,
  }: { rank?: number; size?: number; names?: Record<string, string>; radiusM?: number } = {},
) => {
  await db
    .insertInto('landmark')
    .values({ id, name: `Place ${id}`, names, kind: 'park', latitude, longitude, radiusM, rank })
    .execute();
  if (size) {
    const [w, s, e, n] = [longitude - size, latitude - size, longitude + size, latitude + size];
    await db
      .insertInto('landmark_area')
      .values({ landmarkId: id, area: `((${w},${s}),(${e},${s}),(${e},${n}),(${w},${n}))` })
      .execute();
  }
};

const home: [number, number] = [51.05, -114.07];
const banff: [number, number] = [51.18, -115.57];
const far: [number, number] = [-33.86, 151.21];

describe('Places page (FL-2488)', () => {
  beforeEach(async () => {
    db = await getKyselyDB();
  });

  afterEach(async () => {
    await db.destroy();
  });

  it('gives markers the altitude and the way the camera faced', async () => {
    const { sut, auth, photo } = await setup();
    await photo({ at: home, altitude: 1045 });

    const [marker] = await sut.getMapMarkers(auth, {});
    expect(marker).toMatchObject({ altitude: 1045, imageDirection: 90 });
  });

  it('stores what the camera recorded when the scan reads a file already uploaded', async () => {
    const { ctx, user } = await setup();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    const details = captureDetails({
      GPSAltitude: 1483.9,
      GPSAltitudeRef: 0,
      GPSImgDirection: 206,
      GPSSpeed: 5,
      ShutterCount: 1200,
      FocalLengthIn35mmFormat: 28,
      ExposureCompensation: 1,
      ExposureProgram: 'Program AE',
      MeteringMode: 'Spot',
      Flash: 'Fired',
      WhiteBalance: 'Auto',
      SceneCaptureType: 'Night',
      FocusDistance: 3,
      LensMake: 'Maker',
      LensSerialNumber: '1',
      SerialNumber: '2',
      Software: '3',
      Title: 'Title',
      Artist: 'Artist',
      Copyright: 'Copyright',
    });
    const assets = ctx.get(AssetRepository);
    await assets.upsertExif({ exif: { assetId: asset.id, fileSizeInByte: 1 }, lockedPropertiesBehavior: 'override' });
    await assets.upsertExif({ exif: { assetId: asset.id, ...details }, lockedPropertiesBehavior: 'skip' });

    const stored = await db.selectFrom('asset_exif').selectAll().where('assetId', '=', asset.id).executeTakeFirst();
    expect(Object.values(details)).not.toContain(null);
    expect(stored).toMatchObject(details);
  });

  it('returns no altitude or direction once the location is removed, also after the file is read again', async () => {
    const { ctx, auth, photo } = await setup();
    const id = await photo({ at: home, altitude: 1045 });
    const assets = ctx.get(AssetRepository);
    const share = factory.auth({ user: auth.user, sharedLink: { showExif: true } });
    const seen = async (as: typeof auth) => {
      const asset = await assets.getById(id, { exifInfo: true });
      return mapAsset(asset!, { auth: as }).exifInfo!;
    };
    expect(await seen(auth)).toMatchObject({ altitude: 1045, imageDirection: 90 });
    expect(await seen(share)).toMatchObject({ altitude: 1045, imageDirection: 90 });

    await assets.clearLocation([id]);
    await assets.upsertExif({
      exif: { assetId: id, latitude: home[0], longitude: home[1], altitude: 1045, imageDirection: 90 },
      lockedPropertiesBehavior: 'skip',
    });
    for (const exif of [await seen(auth), await seen(share)]) {
      expect(exif).toMatchObject({ latitude: null, longitude: null });
      expect(exif.altitude).toBeUndefined();
      expect(exif.imageDirection).toBeUndefined();
    }
  });

  it.each(['moved', 'removed and set again'])(
    'shows no altitude or direction of the file once the pin is %s, also after the file is read again',
    async (change) => {
      const { sut, ctx, auth, photo } = await setup();
      const id = await photo({ at: home, altitude: 1045 });
      const assets = ctx.get(AssetRepository);
      if (change !== 'moved') {
        await assets.clearLocation([id]);
      }
      await assets.updateAllExif([id], { latitude: banff[0], longitude: banff[1] });
      const file = { latitude: home[0], longitude: home[1], altitude: 1045, imageDirection: 90, city: 'Banff' };
      await assets.upsertExif({ exif: { assetId: id, ...file }, lockedPropertiesBehavior: 'skip' });

      const { exifInfo } = mapAsset((await assets.getById(id, { exifInfo: true }))!, { auth });
      expect(exifInfo).toMatchObject({ latitude: banff[0], longitude: banff[1] });
      expect([exifInfo!.altitude, exifInfo!.imageDirection]).toEqual([undefined, undefined]);
      const [marker] = await sut.getMapMarkers(auth, {});
      expect(marker.id).toBe(id);
      expect([marker.altitude ?? null, marker.imageDirection ?? null]).toEqual([null, null]);
      expect(await sut.getPlace(auth, { city: 'Banff' })).toMatchObject({ assetCount: 1, lowest: null, highest: null });
      expect((await sut.getHighlights(auth)).highest).toBeNull();

      // the pin is the file's own again
      await assets.unlockProperties(id, ['latitude', 'longitude']);
      await assets.upsertExif({ exif: { assetId: id, ...file }, lockedPropertiesBehavior: 'skip' });
      expect((await sut.getHighlights(auth)).highest).toMatchObject({ assetId: id, altitude: 1045 });
    },
  );

  it('gives an API key only what its permissions cover', async () => {
    const { sut, ctx, user, auth, photo } = await setup();
    const { person } = await ctx.newPerson({ ownerId: user.id, name: 'Ana' });
    const id = await photo({ at: banff, city: 'Banff' });
    await ctx.newAssetFace({ assetId: id, personGroupId: person.personGroupId });
    await db
      .insertInto('asset_location_insight')
      .values({
        assetId: id,
        latitude: banff[0],
        longitude: banff[1],
        insight: { placeId: 'p1', name: 'Clinic', relation: 'at' } as never,
      })
      .execute();
    const saved = await db
      .insertInto('user_place')
      .values({ ownerId: user.id, name: 'Home', latitude: home[0], longitude: home[1], radiusMeters: 200 })
      .returning('id')
      .executeTakeFirstOrThrow();
    const key = (...permissions: Permission[]) => factory.auth({ user, apiKey: { permissions } });

    const mapOnly = key(Permission.MapRead);
    expect(await sut.getPlace(mapOnly, { city: 'Banff' })).toMatchObject({ assetCount: 1, people: [], stops: [] });
    expect((await sut.getHighlights(mapOnly)).measuredFrom).toMatchObject({ kind: 'most-photos', name: 'Banff' });
    const choice = { namedPlaceId: saved.id };
    await expect(sut.getPlace(mapOnly, choice)).rejects.toThrow('Place not found');
    await expect(sut.getAttractions(mapOnly, { ...choice, take: 5 })).rejects.toThrow('Place not found');
    await expect(sut.getThenAndNow(mapOnly, { ...choice, take: 5 })).rejects.toThrow('Place not found');

    for (const allowed of [
      auth,
      key(Permission.MapRead, Permission.PersonRead, Permission.AssetRead, Permission.UserRead),
    ]) {
      const place = await sut.getPlace(allowed, { city: 'Banff' });
      expect(place.people).toMatchObject([{ id: person.personGroupId, name: 'Ana' }]);
      expect(place.stops).toMatchObject([{ name: 'Clinic' }]);
      expect((await sut.getHighlights(allowed)).measuredFrom).toMatchObject({ kind: 'home', name: 'Home' });
      expect(await sut.getPlace(allowed, choice)).toMatchObject({ name: 'Home' });
    }
  });

  describe('highlights', () => {
    it('measures from the area with the most photos, and says so', async () => {
      const { sut, auth, photo } = await setup();
      await photo({ at: home, on: '2019-01-01' });
      await photo({ at: home, on: '2019-01-02', altitude: 1100 });
      const newest = await photo({ at: banff, on: '2021-01-01', city: 'Banff', altitude: 2300 });
      const farthest = await photo({ at: far, on: '2018-01-01', city: 'Sydney', altitude: 5 });

      const result = await sut.getHighlights(auth);
      expect(result).toMatchObject({
        measuredFrom: { kind: 'most-photos', name: 'Calgary' },
        highest: { assetId: newest, altitude: 2300 },
        farthest: { assetId: farthest, city: 'Sydney' },
        newest: { assetId: newest, city: 'Banff' },
      });
      expect(result.farthest!.distance).toBeGreaterThan(13_000_000);
    });

    it('measures from the place named Home, and leaves out a farthest photo that is near', async () => {
      const { sut, ctx, auth, user, photo } = await setup();
      await ctx
        .get(MapRepository)
        .createUserPlace({ ownerId: user.id, name: 'home', latitude: far[0], longitude: far[1], radiusMeters: 100 });
      const kept = await photo({ at: home });
      await photo({ at: home });
      await photo({ at: far, city: 'Sydney' });

      const result = await sut.getHighlights(auth);
      expect(result.measuredFrom).toEqual({ kind: 'home', name: 'home', latitude: far[0], longitude: far[1] });
      expect(result.farthest!.city).toBe('Calgary');

      await db.updateTable('asset').set({ deletedAt: new Date() }).where('id', '!=', kept).execute();
      await db.updateTable('user_place').set({ latitude: home[0], longitude: home[1] }).execute();
      expect((await sut.getHighlights(auth)).farthest).toBeNull();
    });

    it('is not shaped by hidden photos, and follows the unlocked session', async () => {
      const { sut, unlocked, photo, hiddenPhotos } = await setup();
      const only = await photo({ at: home, on: '2019-01-01', altitude: 1000 });
      const { auth, locked } = await hiddenPhotos({ at: far, on: '2022-01-01', city: 'Sydney', altitude: 9000 });

      expect(await sut.getHighlights(auth)).toMatchObject({
        measuredFrom: { kind: 'most-photos', name: 'Calgary' },
        highest: { assetId: only, altitude: 1000 },
        farthest: null,
        newest: null,
      });

      await db.deleteFrom('asset_face').execute();
      await db.updateTable('asset').set({ deletedAt: new Date() }).where('id', 'not in', [only, locked]).execute();
      expect(await sut.getHighlights(unlocked)).toMatchObject({ highest: { assetId: locked } });
    });

    it('answers an empty library', async () => {
      const { sut, auth } = await setup();
      expect(await sut.getHighlights(auth)).toEqual({
        measuredFrom: null,
        highest: null,
        farthest: null,
        newest: null,
      });
    });
  });

  describe('outlines', () => {
    it('returns what is in view and large enough to see, across 180 degrees too', async () => {
      const { sut } = await setup();
      await landmark('Q1', [0, 10], { size: 1 });
      await landmark('Q2', [0, 179.5], { size: 0.4 });
      await landmark('Q3', [0, 40], { size: 1 });
      await landmark('Q4', [0, 10], { size: 0.0001 });
      const ids = async (west: number, east: number, zoom: number) =>
        (await sut.getOutlines({ west, east, south: -5, north: 5, zoom })).outlines.map(({ id }) => id);

      expect(await ids(5, 15, 6)).toEqual(['Q1']);
      expect(await ids(5, 15, 18)).toEqual(expect.arrayContaining(['Q1', 'Q4']));
      expect(await ids(170, -170, 6)).toEqual(['Q2']);

      const { attribution, outlines } = await sut.getOutlines({ west: 5, east: 15, south: -5, north: 5, zoom: 6 });
      expect(attribution).toBe('Outlines © OpenStreetMap contributors');
      expect(outlines[0].areas[0]).toHaveLength(5);
      expect(outlines[0].areas[0][0]).toEqual(outlines[0].areas[0].at(-1));
    });
  });

  describe('attractions', () => {
    it('lists the best known without photos, with the distance, and finds others by name', async () => {
      const { sut, auth, photo } = await setup();
      await landmark('Q1', [51.05, -114.07], { rank: 99 });
      await landmark('Q2', [51.05, -114.27], { rank: 5 });
      await landmark('Q3', [51.05, -114.37], { rank: 50, size: 0.05 });
      await landmark('Q4', far, { rank: 500, names: { fr: 'Opéra' } });
      await photo({ at: home });

      const near = await sut.getAttractions(auth, { take: 6 });
      expect(near.map(({ id }) => id)).toEqual(['Q3', 'Q2']);
      expect(near[0].distance).toBeGreaterThan(17_000);
      expect(near[0].distance).toBeLessThan(18_000);
      expect(near[1].distance).toBeGreaterThan(12_500);
      expect(near[1].distance).toBeLessThan(13_500);

      const named = await sut.getAttractions(auth, { name: 'opera', take: 6 });
      expect(named.map(({ id }) => id)).toEqual(['Q4']);
      expect(named[0].distance).toBeGreaterThan(13_000_000);
      expect(await sut.getAttractions(auth, { name: 'place q1', take: 6 })).toEqual([]);
      expect(await sut.getAttractions(auth, { name: '%', take: 6 })).toEqual([]);
    });

    it('treats an attraction with only hidden photos as one without, and measures from none of them', async () => {
      const { sut, unlocked, photo, hiddenPhotos } = await setup();
      await landmark('Q1', banff, { rank: 99 });
      const { auth, ofPerson } = await hiddenPhotos({ at: banff });
      expect(await sut.getAttractions(auth, { take: 6 })).toEqual([]);
      expect(await sut.getAttractions(auth, { name: 'q1', take: 6 })).toMatchObject([{ id: 'Q1', distance: null }]);

      await photo({ at: [51.18, -115.3] });
      const [found] = await sut.getAttractions(auth, { take: 6 });
      expect(found.id).toBe('Q1');
      expect(found.distance).toBeGreaterThan(17_000);

      await db.deleteFrom('asset').where('id', '=', ofPerson).execute();
      expect(await sut.getAttractions(unlocked, { take: 6 })).toEqual([]);
    });
  });

  it('finds a wide park by its edge, however far its centre', async () => {
    const { sut, auth, photo } = await setup();
    // 200 km across at 51 degrees north: its west edge is 14 km east of the photo, its centre 112 km
    await landmark('Q1', [51.05, -112.47], { size: 1.4, radiusM: 190_000 });
    // as far, but round and small
    await landmark('Q2', [51.05, -112.47]);
    // its circle reaches the photo, its outline does not come within 60 km
    await landmark('Q3', [51.05, -112], { size: 1, radiusM: 190_000 });
    await photo({ at: home });

    const near = await sut.getAttractions(auth, { take: 6 });
    expect(near.map(({ id }) => id)).toEqual(['Q1']);
    expect(near[0].distance).toBeGreaterThan(13_800);
    expect(near[0].distance).toBeLessThan(14_200);
  });

  it('leaves out an attraction just over 60 km away, so it takes no place from a nearer one', async () => {
    const { sut, auth, photo } = await setup();
    await photo({ at: [1, 1] });
    // north-east, 70 km away: inside the box around the photo, outside the circle
    await landmark('Q1', [1.45, 1.45], { rank: 99 });
    await landmark('Q2', [1.3, 1.3], { rank: 1 });
    expect((await sut.getAttractions(auth, { take: 1 })).map(({ id }) => id)).toEqual(['Q2']);
  });

  it('measures to the outline from the photo nearest it, not nearest its centre', async () => {
    const { sut, auth, photo } = await setup();
    await landmark('Q1', [10, 0], { rank: 99, radiusM: 60_000 });
    await db
      .insertInto('landmark_area')
      .values({ landmarkId: 'Q1', area: '((-0.5,9.99),(0.5,9.99),(0.5,10.01),(-0.5,10.01))' })
      .execute();
    await photo({ at: [10.02, 0] });
    await photo({ at: [10, 0.501] });
    const [park] = await sut.getAttractions(auth, { take: 1 });
    expect(park.distance).toBe(100); // 110 m
  });

  it.each<{ distance: number; photos: [number, number][] }>([
    {
      // the last four share a square: its nearest photo is 6.3 km away, its middle 13.7 km
      distance: 5300,
      photos: [
        [1.09, 1],
        [0.91, 1],
        [1, 1.09],
        [1.065, 1.065],
        [1, 0.943],
        [1, 0.852],
        [1.001, 0.852],
        [0.999, 0.852],
      ],
    },
    {
      // the first four share a square
      distance: 4700,
      photos: [
        [1.051, 1],
        [1.149, 0.99],
        [1.149, 1],
        [1.149, 1.01],
        [1, 0.9],
        [1, 1.1],
        [0.9, 1],
        [0.949, 0.949],
      ],
    },
  ])('finds the nearest photo in the square whose middle is farthest: $distance m', async ({ distance, photos }) => {
    const { sut, auth, photo } = await setup();
    await landmark('Q1', [1, 1]); // a circle of 1 km
    for (const at of photos) {
      await photo({ at });
    }
    expect(await sut.getAttractions(auth, { take: 1 })).toMatchObject([{ id: 'Q1', distance }]);
  });

  it.each<{ name: string; ring: [number, number][]; radiusM: number; photos: [number, number][] }>([
    {
      name: 'a flat one, about 300 km beyond its circle',
      ring: [
        [-0.5, 9.99],
        [0.5, 9.99],
        [0.5, 10.01],
        [-0.5, 10.01],
      ],
      radiusM: 60_000,
      photos: [
        [13.14, 0],
        [13.22, 0],
        [13.24, 0],
      ],
    },
    {
      name: 'the flat one, from the farthest of those alone',
      ring: [
        [-0.5, 9.99],
        [0.5, 9.99],
        [0.5, 10.01],
        [-0.5, 10.01],
      ],
      radiusM: 60_000,
      photos: [[13.24, 0]],
    },
    {
      name: 'a tall one, from beside its top',
      ring: [
        [-0.1, 50],
        [0.1, 50],
        [0.1, 52],
        [-0.1, 52],
      ],
      radiusM: 120_000,
      photos: [
        [52, 0.9],
        [51.9, 0.95],
        [53, 0],
      ],
    },
    {
      name: 'a wide one across 180 degrees, from many squares',
      ring: [
        [178.5, -17],
        [181.5, -17],
        [181.5, -16],
        [180, -16.8],
        [178.5, -16],
      ],
      radiusM: 180_000,
      photos: Array.from({ length: 40 }, (_, index) => [-15 + (index % 7) * 0.13, 178.2 + index * 0.09]).map(
        ([latitude, longitude]) => [latitude, longitude > 180 ? longitude - 360 : longitude],
      ),
    },
  ])('measures to the outline of $name as an exact search would', async ({ ring, radiusM, photos }) => {
    const { sut, auth, photo } = await setup();
    const middle = (axis: 0 | 1) =>
      (Math.min(...ring.map((corner) => corner[axis])) + Math.max(...ring.map((corner) => corner[axis]))) / 2;
    await landmark('Q1', [middle(1), middle(0) > 180 ? middle(0) - 360 : middle(0)], { radiusM });
    await db
      .insertInto('landmark_area')
      .values({ landmarkId: 'Q1', area: `(${ring.map(([x, y]) => `(${x},${y})`).join(',')})` })
      .execute();
    for (const at of photos) {
      await photo({ at });
    }

    // every photo against 2,000 points of every side
    let nearest = Infinity;
    for (const [latitude, longitude] of photos) {
      for (const [index, [x, y]] of ring.entries()) {
        const [toX, toY] = ring[(index + 1) % ring.length];
        for (let along = 0; along <= 1; along += 1 / 2000) {
          const point = { latitude: y + (toY - y) * along, longitude: x + (toX - x) * along };
          nearest = Math.min(nearest, distanceMeters({ latitude, longitude }, point));
        }
      }
    }
    const [found] = await sut.getAttractions(auth, { take: 1, name: 'Q1' });
    expect(Math.abs(found.distance! - nearest)).toBeLessThan(100);
  });

  it('is not inside an attraction on the other side of the world', async () => {
    const { sut, auth, photo } = await setup();
    await landmark('Q1', [0, 179.7], { size: 0.4, radiusM: 30_000 });
    await photo({ at: [0.1, -0.3] });
    const [found] = await sut.getAttractions(auth, { take: 1, name: 'Q1' });
    expect(found.distance).toBeGreaterThan(19_000_000);
  });

  it('names no origin when there is nothing to measure to', async () => {
    const { sut, auth, user } = await setup();
    await db
      .insertInto('user_place')
      .values({ ownerId: user.id, name: 'Home', latitude: 51, longitude: -114, radiusMeters: 200 })
      .execute();
    expect((await sut.getHighlights(auth)).measuredFrom).toBeNull();
  });

  it('never answers from before a photo was locked, hidden, trashed or deleted', async () => {
    const { sut, ctx, auth, unlocked, user, photo } = await setup();
    await landmark('Q1', banff);
    const kept = await photo({ at: home, on: '2008-07-01', altitude: 1000 });
    const { person } = await ctx.newPerson({ ownerId: user.id, name: 'Secret' });
    const map = ctx.get(MapRepository);
    // a read slow enough that a server would be tempted to keep it
    for (const method of ['getCloseByAttractions', 'getPlaceHighlights', 'getPlace', 'getThenAndNow'] as const) {
      const read = map[method].bind(map) as (...args: unknown[]) => Promise<unknown>;
      vi.spyOn(map, method).mockImplementation((async (...args: unknown[]) => {
        const rows = await read(...args);
        await new Promise((resolve) => setTimeout(resolve, 1050));
        return rows;
      }) as never);
    }
    const ask = async (session = auth) => {
      const [attractions, highlights, town, pairs] = await Promise.all([
        sut.getAttractions(session, { take: 6 }),
        sut.getHighlights(session),
        sut.getPlace(session, { city: 'Banff' }),
        sut.getThenAndNow(session, { take: 6 }),
      ]);
      return { attractions, highlights, town, pairs };
    };
    const without = await ask();
    expect(without).toMatchObject({ attractions: [], highlights: { highest: { assetId: kept } }, pairs: [] });

    const hide = {
      lock: (assetId: string) =>
        db.insertInto('asset_lock').values({ assetId, reason: AssetLockReason.Marked }).execute(),
      trash: (id: string) => db.updateTable('asset').set({ deletedAt: new Date() }).where('id', '=', id).execute(),
      delete: (id: string) => db.deleteFrom('asset').where('id', '=', id).execute(),
      person: (assetId: string) => ctx.newAssetFace({ assetId, personGroupId: person.personGroupId }),
    };
    for (const [how, apply] of Object.entries(hide)) {
      const there = await photo({ at: banff, on: '2020-01-01', city: 'Banff', altitude: 3000 });
      const now = await photo({ at: home, on: '2021-07-01' });
      const session =
        how === 'person'
          ? { ...auth, hiddenContent: { ...emptyHiddenContentFilter(user.id), personIds: [person.personGroupId] } }
          : auth;
      // the person added them, so they show; what is hidden below happens behind the page (FL-2529)
      noteOwnChange(user.id);
      const before = await ask(session);
      noteOwnChange(user.id, 0);
      expect(before.highlights.highest!.assetId).toBe(there);
      expect(before.town.assetCount).toBe(1);
      expect(before.pairs).toHaveLength(1);

      // one asked just before, still being read
      const early = ask(session);
      await Promise.all([apply(there), apply(now)]);
      expect(await ask(session), how).toEqual(without);
      await early;

      if (how === 'lock') {
        expect((await ask(unlocked)).highlights.highest!.assetId).toBe(there);
        expect(await ask(session)).toEqual(without);
      }
      await db.deleteFrom('asset').where('id', 'in', [there, now]).execute();
    }
  }, 60_000);

  describe('one place', () => {
    it('leaves the altitude of a photo without coordinates out of its range', async () => {
      const { sut, auth, photo } = await setup();
      const id = await photo({ at: home, city: 'Banff', altitude: 3000 });
      await db.updateTable('asset_exif').set({ latitude: null, longitude: null }).where('assetId', '=', id).execute();
      expect(await sut.getPlace(auth, { city: 'Banff' })).toMatchObject({ assetCount: 1, lowest: null, highest: null });
    });

    it('gives the area across 180 degrees the narrow way round', async () => {
      const { sut, auth, user, photo } = await setup();
      const { id } = await db
        .insertInto('user_place')
        .values({ ownerId: user.id, name: 'Island', latitude: -17, longitude: 180, radiusMeters: 5000 })
        .returning('id')
        .executeTakeFirstOrThrow();
      await photo({ at: [-17, 179.99] });
      await photo({ at: [-17, -179.99] });

      const place = await sut.getPlace(auth, { namedPlaceId: id });
      expect(place.assetCount).toBe(2);
      expect(place.bounds!.west).toBeCloseTo(179.99);
      expect(place.bounds!.east).toBeCloseTo(-179.99);
      await expect(sut.getPlace(auth, { namedPlaceId: id.toUpperCase() })).resolves.toEqual(place);
    });

    it('answers alike for a landmark, a town and a named place', async () => {
      const { sut, ctx, auth, user, photo } = await setup();
      await landmark('Q1', banff, { rank: 99 });
      const first = await photo({ at: banff, on: '2019-05-01', city: 'Banff', altitude: 1400 });
      const second = await photo({ at: banff, on: '2019-05-03', city: 'Banff', altitude: 2300 });
      const third = await photo({ at: banff, on: '2021-05-03', city: 'Banff' });
      await photo({ at: home });
      const { person } = await ctx.newPerson({ ownerId: user.id, name: 'Ana' });
      const { person: unnamed } = await ctx.newPerson({ ownerId: user.id, name: '' });
      const { person: hidden } = await ctx.newPerson({ ownerId: user.id, name: 'Hidden', isHidden: true });
      for (const { personGroupId } of [person, person, unnamed, hidden]) {
        await ctx.newAssetFace({ assetId: first, personGroupId });
      }
      const named = await ctx.get(MapRepository).createUserPlace({
        ownerId: user.id,
        name: 'Cabin',
        latitude: banff[0],
        longitude: banff[1],
        radiusMeters: 100,
      });
      await db
        .insertInto('asset_location_insight')
        .values([
          {
            assetId: first,
            latitude: banff[0],
            longitude: banff[1],
            insight: { placeId: 'x', name: 'Fairmont', relation: 'at' } as never,
          },
          {
            assetId: second,
            latitude: 1,
            longitude: 1,
            insight: { placeId: 'y', name: 'Moved since', relation: 'at' } as never,
          },
        ])
        .execute();

      const expected = {
        assetCount: 3,
        firstTakenAt: '2019-05-01T12:00:00.000Z',
        lastTakenAt: '2021-05-03T12:00:00.000Z',
        lowest: 1400,
        highest: 2300,
        visits: [
          { startDate: '2021-05-03', endDate: '2021-05-03', assetCount: 1, assetIds: [third] },
          { startDate: '2019-05-01', endDate: '2019-05-03', assetCount: 2, assetIds: [first, second] },
        ],
        people: [{ id: person.personGroupId, name: 'Ana', assetCount: 1 }],
        stops: [{ name: 'Fairmont', relation: 'at', assetCount: 1, coverAssetId: first }],
      };
      const towns = [{ city: 'Banff', assetCount: 3 }];
      const landmarks = [{ id: 'Q1', assetCount: 3 }];
      const byLandmark = await sut.getPlace(auth, { landmarkId: 'Q1' });
      expect(byLandmark).toMatchObject({ ...expected, name: 'Place Q1', towns, landmarks: [] });
      const byName = await sut.getPlace(auth, { namedPlaceId: named.id });
      expect(byName).toMatchObject({ ...expected, name: 'Cabin', towns, landmarks });
      const byTown = await sut.getPlace(auth, { city: 'Banff', country: 'Canada' });
      expect(byTown).toMatchObject({ ...expected, name: 'Banff', towns: [], landmarks });
      expect(await sut.getPlace(auth, { city: 'Banff', country: 'Scotland' })).toMatchObject({ assetCount: 0 });

      const stranger = factory.auth({ user: (await ctx.newUser()).user });
      await expect(sut.getPlace(stranger, { namedPlaceId: named.id })).rejects.toThrow('Place not found');
      await expect(sut.getPlace(auth, { landmarkId: 'Q404' })).rejects.toThrow('Place not found');
    });

    it('counts and shows nothing hidden', async () => {
      const { sut, unlocked, hiddenPhotos } = await setup();
      await landmark('Q1', banff);
      const { auth, locked } = await hiddenPhotos({ at: banff, city: 'Banff', altitude: 2000 });
      for (const place of [{ city: 'Banff' }, { landmarkId: 'Q1' }]) {
        expect(await sut.getPlace(auth, place)).toMatchObject({
          assetCount: 0,
          coverAssetId: null,
          firstTakenAt: null,
          lowest: null,
          highest: null,
          bounds: null,
          visits: [],
          people: [],
          towns: [],
          landmarks: [],
          stops: [],
        });
        // unlocked: the Locked photo and the one of the person marked Locked
        const revealed = await sut.getPlace(unlocked, place);
        expect(revealed.assetCount).toBe(2);
        expect(revealed.visits[0].assetIds).toContain(locked);
      }
    });
  });

  describe('towns and communities', () => {
    const inCommunity = (assetId: string, name: string, communityId = 1) =>
      sql`insert into asset_community ("assetId", "communityId", name) values (${assetId}, ${communityId}, ${name})
        on conflict ("assetId") do update set name = excluded.name`.execute(db);

    it('lists each town whole and each community inside it, and opens a community as a place', async () => {
      const { sut, auth, photo } = await setup();
      const bowness = await photo({ at: home, on: '2021-06-01' });
      await inCommunity(bowness, 'Bowness');
      const elsewhere = await photo({ at: home, on: '2019-06-01' });
      const banffPhoto = await photo({ at: banff, on: '2018-06-01', city: 'Banff' });
      const sameName = await photo({ at: banff, on: '2017-06-01', city: 'Banff' });
      await inCommunity(sameName, 'Bowness', 2);
      await photo({ at: far, city: null });

      const towns = await sut.getTowns(auth);
      expect(towns.map(({ city, community, assetCount }) => [city, community, assetCount])).toEqual([
        ['Banff', null, 2],
        ['Calgary', null, 2],
        ['Banff', 'Bowness', 1],
        ['Calgary', 'Bowness', 1],
      ]);
      expect(towns[1]).toMatchObject({ country: 'Canada', latitude: home[0], lastTakenAt: '2021-06-01T12:00:00.000Z' });
      expect([bowness, elsewhere]).toContain(towns[1].coverAssetId);
      expect([banffPhoto, sameName]).toContain(towns[0].coverAssetId);

      const place = await sut.getPlace(auth, { city: 'Calgary', country: 'Canada', community: 'Bowness' });
      expect(place).toMatchObject({ name: 'Bowness', assetCount: 1, coverAssetId: bowness });
    });

    it('opens a town stored without a state as itself, not as every town of its name', async () => {
      const { sut, auth, photo } = await setup();
      const named = await photo({ at: home, on: '2021-06-01', city: 'Springfield' });
      await db.updateTable('asset_exif').set({ state: 'Illinois' }).where('assetId', '=', named).execute();
      const without = await photo({ at: banff, on: '2020-06-01', city: 'Springfield' });
      await db.updateTable('asset_exif').set({ state: null }).where('assetId', '=', without).execute();
      const cleared = await photo({ at: banff, on: '2019-06-01', city: 'Springfield' });
      await db.updateTable('asset_exif').set({ state: '' }).where('assetId', '=', cleared).execute();

      const towns = await sut.getTowns(auth);
      expect(towns.map(({ state, assetCount }) => [state, assetCount])).toEqual([
        [null, 2],
        ['Illinois', 1],
      ]);
      const count = async (dto: object) => (await sut.getPlace(auth, { city: 'Springfield', ...dto })).assetCount;
      await expect(count({ state: '' })).resolves.toBe(2);
      await expect(count({ state: 'Illinois' })).resolves.toBe(1);
      // without a state it is still every one, as before
      await expect(count({})).resolves.toBe(3);
    });

    it('counts and shows nothing hidden', async () => {
      const { sut, unlocked, hiddenPhotos } = await setup();
      const { auth, locked, ofPerson } = await hiddenPhotos({ at: banff, city: 'Banff' });
      await inCommunity(locked, 'Middle Springs');
      await inCommunity(ofPerson, 'Middle Springs');
      expect(await sut.getTowns(auth)).toEqual([]);
      expect(await sut.getPlace(auth, { city: 'Banff', community: 'Middle Springs' })).toMatchObject({ assetCount: 0 });
      expect((await sut.getTowns(unlocked)).map(({ assetCount }) => assetCount)).toEqual([2, 2]);
    });
  });

  describe('then and now', () => {
    it('pairs photos of one spot ten years apart, the most alike', async () => {
      const { sut, auth, photo } = await setup();
      const then = await photo({ at: home, on: '2008-07-01', looks: 0 });
      await photo({ at: home, on: '2009-07-01', looks: 1.4 });
      const now = await photo({ at: home, on: '2021-07-01', looks: 0.1 });
      await photo({ at: home, on: '2022-07-01', looks: 3 });
      await photo({ at: home, on: '2023-07-01', looks: 0, type: AssetType.Video });
      // near in time, or far apart
      await photo({ at: banff, on: '2015-01-01', city: 'Banff' });
      await photo({ at: banff, on: '2021-01-01', city: 'Banff' });

      const pairs = await sut.getThenAndNow(auth, { take: 10 });
      expect(pairs).toHaveLength(1);
      expect(pairs[0]).toMatchObject({
        then: { assetId: then, localDateTime: '2008-07-01T12:00:00.000Z' },
        now: { assetId: now, localDateTime: '2021-07-01T12:00:00.000Z' },
        years: 13,
        distance: 0,
        city: 'Calgary',
      });
      expect(await sut.getThenAndNow(auth, { city: 'Banff', take: 10 })).toEqual([]);
      expect(await sut.getThenAndNow(auth, { city: 'Calgary', take: 10 })).toHaveLength(1);
    });

    it.each([
      { from: [0.05, 0.1], degrees: 0.0008 },
      { from: [51.05, -114.07], degrees: 0.0008 },
      { from: [-51.05, 179.9], degrees: 0.0008 },
      { from: [69.6, 18.9], degrees: 0.0008 },
    ])('pairs photos 90 metres apart wherever the grid runs, near $from', async ({ from, degrees }) => {
      const { sut, auth, photo } = await setup();
      const narrow = Math.cos((from[0] * Math.PI) / 180);
      // six spots a kilometre and a bit apart, so the grid cuts each pair elsewhere, in turn north and east
      for (let spot = 0; spot < 6; spot++) {
        const at: [number, number] = [from[0] + spot * 0.0123, from[1]];
        await photo({ at, on: '2005-01-01' });
        const north = spot % 2 === 0;
        await photo({ at: [at[0] + (north ? degrees : 0), at[1] + (north ? 0 : degrees / narrow)], on: '2020-01-01' });
      }

      const pairs = await sut.getThenAndNow(auth, { take: 50 });
      expect(pairs).toHaveLength(6);
      expect(pairs.every(({ distance }) => distance > 85 && distance < 95)).toBe(true);
    });

    it('needs ten full years, not ten calendar years', async () => {
      const { sut, auth, photo } = await setup();
      await photo({ at: banff, on: '2010-12-31' });
      await photo({ at: banff, on: '2020-01-01' });
      expect(await sut.getThenAndNow(auth, { take: 6 })).toEqual([]);
      await photo({ at: banff, on: '2020-12-31' });
      expect(await sut.getThenAndNow(auth, { take: 6 })).toHaveLength(1);
    });

    it('gives one spot one pair, though its squares overlap', async () => {
      const { sut, auth, photo } = await setup();
      for (let index = 0; index < 4; index++) {
        await photo({ at: [51 + index * 0.0003, -114], on: `2005-01-0${index + 1}` });
        await photo({ at: [51 + index * 0.0003, -114], on: `2020-01-0${index + 1}` });
      }
      expect(await sut.getThenAndNow(auth, { take: 50 })).toHaveLength(1);
    });

    it('never uses a hidden photo', async () => {
      const { sut, unlocked, photo, hiddenPhotos } = await setup();
      await photo({ at: home, on: '2008-07-01' });
      const { auth, locked, ofPerson } = await hiddenPhotos({ at: home, on: '2021-07-01' });
      expect(await sut.getThenAndNow(auth, { take: 10 })).toEqual([]);

      await db.deleteFrom('asset').where('id', '=', ofPerson).execute();
      expect(await sut.getThenAndNow(unlocked, { take: 10 })).toMatchObject([{ now: { assetId: locked } }]);
    });
  });

  describe('stops of a trip', () => {
    it('follows the memory, and is gone when the memory is', async () => {
      const { memories, ctx, auth, user, photo } = await setup();
      const ids = [
        await photo({ at: home, on: '2020-06-01T08:00:00.000Z' }),
        await photo({ at: banff, on: '2020-06-01T10:00:00.000Z', city: 'Banff' }),
        await photo({ at: [51.2, -115.57], on: '2020-06-01T11:00:00.000Z', city: 'Banff' }),
        await photo({ at: home, on: '2020-06-02T10:00:00.000Z' }),
      ];
      const { memory } = await ctx.newMemory({ ownerId: user.id, type: MemoryType.EventStory });
      for (const assetId of ids) {
        await ctx.newMemoryAsset({ memoryId: memory.id!, assetId });
      }

      const stops = await memories.getStops(auth, memory.id!);
      expect(stops.map(({ city, assetIds }) => ({ city, assetIds }))).toEqual([
        { city: 'Calgary', assetIds: [ids[0]] },
        { city: 'Banff', assetIds: [ids[1], ids[2]] },
        { city: 'Calgary', assetIds: [ids[3]] },
      ]);
      expect(stops[1].latitude).toBeCloseTo(51.19);
      expect(stops[1].longitude).toBeCloseTo(-115.57);
      expect(stops[1].startAt).toBe('2020-06-01T10:00:00.000Z');

      const stranger = factory.auth({ user: (await ctx.newUser()).user });
      await expect(memories.getStops(stranger, memory.id!)).rejects.toThrow();

      await db.insertInto('asset_lock').values({ assetId: ids[1], reason: AssetLockReason.Marked }).execute();
      await expect(memories.getStops(auth, memory.id!)).rejects.toThrow('Not found or no memory.read access');
    });
  });
});
