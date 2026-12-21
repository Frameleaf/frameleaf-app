import { Kysely } from 'kysely';
import { resolve } from 'node:path';
import { DB } from 'src/schema/index.js';
import { ExifTestContext, testAssetsDir } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

let db: Kysely<DB>;

async function extractGpsFixture(relativeAssetPath: string) {
  const context = new ExifTestContext(db);
  const { user } = await context.newUser();
  const { asset } = await context.newAsset({
    ownerId: user.id,
    originalPath: resolve(testAssetsDir, relativeAssetPath),
  });

  await context.sut.handleMetadataExtraction({ id: asset.id });
  return context.getGps(asset.id);
}

beforeAll(async () => {
  db = await getKyselyDB();
});

describe('EXIF GPS coordinate extraction', () => {
  it('stores null coordinates when GPS tags contain empty strings', async () => {
    const coordinates = await extractGpsFixture('metadata/gps-position/empty_gps.jpg');
    expect(coordinates).toEqual({ latitude: null, longitude: null });
  });
});
