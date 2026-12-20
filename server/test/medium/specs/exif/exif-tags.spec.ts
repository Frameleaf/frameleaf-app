import { Kysely } from 'kysely';
import { resolve } from 'node:path';
import { DB } from 'src/schema/index.js';
import { ExifTestContext, testAssetsDir } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

let db: Kysely<DB>;

async function extractTagFixture(relativeAssetPath: string) {
  const context = new ExifTestContext(db);
  const { user } = await context.newUser();
  const { asset } = await context.newAsset({
    ownerId: user.id,
    originalPath: resolve(testAssetsDir, relativeAssetPath),
  });

  await context.sut.handleMetadataExtraction({ id: asset.id });
  return {
    assetId: asset.id,
    tags: await context.getTags(asset.id),
  };
}

beforeAll(async () => {
  db = await getKyselyDB();
});

describe('EXIF keyword tag extraction', () => {
  it('imports flat tags embedded in Picasa metadata', async () => {
    const { assetId, tags } = await extractTagFixture('metadata/tags/picasa.jpg');

    expect(tags).toEqual([
      expect.objectContaining({ assetId, value: 'Frost', parentId: null }),
      expect.objectContaining({ assetId, value: 'Yard', parentId: null }),
    ]);
  });
});
