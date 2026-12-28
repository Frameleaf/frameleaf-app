import { Kysely } from 'kysely';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CommunityTables } from 'src/schema/tables/asset-community.table.js';
import { AssetLockReason, AssetVisibility, SystemMetadataKey } from 'src/enum.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { MapRepository } from 'src/repositories/map.repository.js';
import { SearchRepository } from 'src/repositories/search.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { DB } from 'src/schema/index.js';
import { searchAssetBuilder } from 'src/utils/database.js';
import { mediumFactory } from 'test/medium.factory.js';
import { getActiveForkKyselyDB as getKyselyDB } from 'test/utils.js';

const DATE = '2026-01-01';
const CALGARY = 5_913_490;
const AIRDRIE = 5_882_873;
const BOWNESS = 5_906_836;
const INGLEWOOD = 5_983_197;
const INGLEWOOD_EDMONTON = 5_983_198;

/** Rows of the real GeoNames list; two communities of one name are both in Alberta. */
const rows: [number, string, number, number, string, string, string][] = [
  [CALGARY, 'Calgary', 51.05011, -114.08529, 'PPLA2', 'CA', '01'],
  [AIRDRIE, 'Airdrie', 51.30011, -114.03528, 'PPL', 'CA', '01'],
  [5_946_768, 'Edmonton', 53.55014, -113.46871, 'PPLA', 'CA', '01'],
  [BOWNESS, 'Bowness', 51.08344, -114.16866, 'PPLX', 'CA', '01'],
  [INGLEWOOD, 'Inglewood', 51.03924, -114.02195, 'PPLX', 'CA', '01'],
  [5_956_745, 'Forest Lawn', 51.04, -113.99, 'PPLX', 'CA', '01'],
  [INGLEWOOD_EDMONTON, 'Inglewood', 53.56684, -113.53537, 'PPLX', 'CA', '01'],
  [2_147_714, 'Sydney', -33.86785, 151.20732, 'PPLA', 'AU', '02'],
  [2_170_078, 'Darlinghurst', -33.87939, 151.21925, 'PPLX', 'AU', '02'],
];

const inBowness = { latitude: 51.085, longitude: -114.17 };
/** Between Inglewood and Forest Lawn, nearer to Inglewood. */
const inInglewood = { latitude: 51.0395, longitude: -114.01 };
/** In Calgary, 5 km from any community in the list. */
const inCalgaryOnly = { latitude: 50.99, longitude: -114.1 };
const inSydney = { latitude: -33.8795, longitude: 151.2193 };

let db: Kysely<DB>;
let sut: MapRepository;
let search: SearchRepository;

const tables = () => db.withTables<CommunityTables>();
const communities = async (assetId: string) => {
  const found = await tables()
    .selectFrom('asset_community')
    .select(['communityId', 'name'])
    .where('assetId', '=', assetId)
    .execute();
  return found[0];
};
const cityAt = async (point: { latitude: number; longitude: number }) => (await sut.reverseGeocode(point)).city;

const newOwner = async () => {
  const user = await mediumFactory.userWithClusterGroup(db);
  await new UserRepository(db).create(user);
  return user.id;
};
/** Written as the metadata scan writes it: with the city reverse geocoding gives. */
const newPhoto = async (
  ownerId: string,
  point: { latitude: number; longitude: number },
  city?: string | null,
  asset: Parameters<typeof mediumFactory.assetInsert>[0] = {},
) => {
  const photo = mediumFactory.assetInsert({ ...asset, ownerId });
  await new AssetRepository(db).create(photo);
  await db
    .insertInto('asset_exif')
    .values({ assetId: photo.id, ...point, city: city === undefined ? await cityAt(point) : city })
    .execute();
  return photo.id;
};
const matchAll = async (limit = 500) => {
  let changed = 0;
  let after: string | undefined = '';
  while (after !== undefined) {
    const page: Awaited<ReturnType<MapRepository['matchCommunities']>> = await sut.matchCommunities(after, limit);
    changed += page.changed;
    after = page.count < limit ? undefined : page.last;
  }
  return changed;
};

beforeAll(async () => {
  db = await getKyselyDB();
  const directory = mkdtempSync(join(tmpdir(), 'communities-'));
  const write = (name: string, content: string) => {
    writeFileSync(join(directory, name), content);
    return join(directory, name);
  };
  const line = ([id, name, latitude, longitude, feature, country, admin1]: (typeof rows)[number]) =>
    [id, name, name, '', latitude, longitude, 'P', feature, country, '', admin1, '', '', '', 1, '', '', '', DATE].join(
      '\t',
    );
  const geodata = {
    dateFile: write('date.txt', DATE),
    cities500: write('cities500.txt', rows.map((row) => line(row)).join('\n')),
    admin1: write('admin1.txt', 'CA.01\tAlberta\tAlberta\t5883102\nAU.02\tNew South Wales\tNew South Wales\t2155400'),
    admin2: write('admin2.txt', ''),
    naturalEarthCountriesPath: write('countries.geojson', JSON.stringify({ features: [] })),
    landmarks: '/nonexistent/landmarks',
    landmarkIcons: '/nonexistent/icons',
  };
  const logger = { setContext: () => {}, log: () => {}, warn: () => {}, verboseFn: () => {}, debug: () => {} };
  const config = { getEnv: () => ({ resourcePaths: { geodata } }) };
  sut = new MapRepository(config as never, new SystemMetadataRepository(db), logger as never, db as never);
  search = new SearchRepository(db);
  await sut['importGeodata']();
});

beforeEach(async () => {
  await db.deleteFrom('asset').execute();
  await db.deleteFrom('system_metadata').where('key', '=', SystemMetadataKey.CommunityState).execute();
  await sut['importCommunities'](DATE);
});

afterAll(() => db.destroy());

describe('communities inside cities (FL-2487)', () => {
  it('imports them beside the cities, each with its own city, and none for Australia', async () => {
    const found = await tables().selectFrom('geodata_community').select(['id', 'cityId']).orderBy('id').execute();
    expect(found.map(({ id }) => id)).toEqual([BOWNESS, 5_956_745, INGLEWOOD, INGLEWOOD_EDMONTON]);
    expect(found.find(({ id }) => id === BOWNESS)?.cityId).toBe(CALGARY);
    const cities = await db.selectFrom('geodata_places').select('name').orderBy('name').execute();
    expect(cities.map(({ name }) => name)).toEqual(['Airdrie', 'Calgary', 'Darlinghurst', 'Edmonton', 'Sydney']);
  });

  it('gives a photo the nearer of two communities, and leaves its city alone', async () => {
    const owner = await newOwner();
    await expect(cityAt(inInglewood)).resolves.toBe('Calgary');
    await expect(cityAt(inBowness)).resolves.toBe('Calgary');
    await expect(communities(await newPhoto(owner, inInglewood))).resolves.toEqual({
      communityId: INGLEWOOD,
      name: 'Inglewood',
    });
    await expect(communities(await newPhoto(owner, inBowness))).resolves.toEqual({
      communityId: BOWNESS,
      name: 'Bowness',
    });
  });

  it('gives none where no community is near, and none in Australia, whose suburb is the city', async () => {
    const owner = await newOwner();
    await expect(communities(await newPhoto(owner, inCalgaryOnly))).resolves.toBeUndefined();
    await expect(cityAt(inSydney)).resolves.toBe('Darlinghurst');
    await expect(communities(await newPhoto(owner, inSydney))).resolves.toBeUndefined();
  });

  it('follows a correction: another city typed by hand gets no community, a cleared location neither', async () => {
    const id = await newPhoto(await newOwner(), inBowness);
    const write = (values: object) => db.updateTable('asset_exif').set(values).where('assetId', '=', id).execute();

    await write({ city: 'Home' });
    await expect(communities(id)).resolves.toBeUndefined();
    await matchAll();
    await expect(communities(id)).resolves.toBeUndefined();
    await expect(
      db.selectFrom('asset_exif').select('city').where('assetId', '=', id).executeTakeFirst(),
    ).resolves.toEqual({ city: 'Home' });

    await write({ ...inInglewood, city: 'Calgary' });
    await expect(communities(id)).resolves.toMatchObject({ name: 'Inglewood' });
    await write({ latitude: null, longitude: null, city: null });
    await expect(communities(id)).resolves.toBeUndefined();
  });

  it('fills photos taken before in pages, goes on where it stopped, and changes nothing the second time', async () => {
    const owner = await newOwner();
    const ids = [];
    for (const point of [inBowness, inInglewood, inCalgaryOnly, inBowness, inInglewood]) {
      ids.push(await newPhoto(owner, point));
    }
    await tables().deleteFrom('asset_community').execute();
    const before = await db.selectFrom('asset_exif').select(['assetId', 'updateId']).orderBy('assetId').execute();

    const first = await sut.matchCommunities('', 2);
    expect(first).toMatchObject({ count: 2, last: ids.toSorted()[1] });
    await sut.advanceCommunityState({ lastUpdate: DATE, after: '' }, first.last);
    const state = () => new SystemMetadataRepository(db).get(SystemMetadataKey.CommunityState);
    await expect(state()).resolves.toEqual({ lastUpdate: DATE, after: first.last });
    // other place data arrived meanwhile: a pass over the old one does not say how far the new one is
    await sut.advanceCommunityState({ lastUpdate: 'before', after: first.last }, undefined);
    await expect(state()).resolves.toEqual({ lastUpdate: DATE, after: first.last });
    const rest = await sut.matchCommunities(first.last!, 500);
    expect(first.changed + rest.changed).toBe(4);
    await sut.advanceCommunityState({ lastUpdate: DATE, after: first.last }, undefined);
    await expect(state()).resolves.toEqual({ lastUpdate: DATE });

    await expect(matchAll(2)).resolves.toBe(0);
    // the photo itself is never written, so no phone fetches it again
    await expect(
      db.selectFrom('asset_exif').select(['assetId', 'updateId']).orderBy('assetId').execute(),
    ).resolves.toEqual(before);
    await sut['importCommunities'](DATE);
    await expect(state()).resolves.toEqual({ lastUpdate: DATE });
  });

  it('removes a community that the place data no longer has', async () => {
    const id = await newPhoto(await newOwner(), inBowness);
    await tables().deleteFrom('geodata_community').where('id', '=', BOWNESS).execute();
    await expect(matchAll()).resolves.toBe(1);
    await expect(communities(id)).resolves.toBeUndefined();
  });

  it('suggests only the communities of photos the viewer may see', async () => {
    const [owner, stranger] = [await newOwner(), await newOwner()];
    await newPhoto(owner, inBowness);
    await newPhoto(stranger, inInglewood);
    await expect(search.getCommunities([owner], {})).resolves.toEqual(['Bowness']);
    await expect(search.getCommunities([owner], { city: 'Edmonton' })).resolves.toEqual([]);
    await expect(search.getCommunities([owner], { city: 'Calgary', state: undefined })).resolves.toEqual(['Bowness']);

    const locked = await newPhoto(owner, inInglewood);
    await db
      .insertInto('asset_lock')
      .values({ assetId: locked, reason: AssetLockReason.Marked, lockedBy: null })
      .execute();
    await newPhoto(owner, inInglewood, undefined, { visibility: AssetVisibility.Hidden });
    await newPhoto(owner, inInglewood, undefined, { deletedAt: new Date() });
    await expect(search.getCommunities([owner], {})).resolves.toEqual(['Bowness']);
  });

  it('filters by community as by city', async () => {
    const owner = await newOwner();
    const bowness = await newPhoto(owner, inBowness);
    const inglewood = await newPhoto(owner, inInglewood);
    const none = await newPhoto(owner, inCalgaryOnly);
    const find = async (community: object) => {
      const found = await searchAssetBuilder(db, { filter: { community } } as never, { userIds: [owner] } as never)
        .select('asset.id')
        .execute();
      return found.map(({ id }) => id).toSorted();
    };
    await expect(find({ eq: 'Bowness' })).resolves.toEqual([bowness]);
    await expect(find({ in: ['Bowness', 'Inglewood'] })).resolves.toEqual([bowness, inglewood].toSorted());
    await expect(find({ ne: 'Bowness' })).resolves.toEqual([inglewood]);
    await expect(find({ eq: null })).resolves.toEqual([none]);
    await expect(find({ ne: null })).resolves.toEqual([bowness, inglewood].toSorted());
  });

  it('finds both communities of one name, each with its city', async () => {
    const found = await search.searchCommunities('inglewood', 5);
    expect(found.map(({ name, city, admin1Name }) => ({ name, city, admin1Name }))).toEqual([
      { name: 'Inglewood', city: 'Calgary', admin1Name: 'Alberta' },
      { name: 'Inglewood', city: 'Edmonton', admin1Name: 'Alberta' },
    ]);
  });
});
