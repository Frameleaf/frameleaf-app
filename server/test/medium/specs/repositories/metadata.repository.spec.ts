import { Kysely } from 'kysely';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MetadataRepository } from 'src/repositories/metadata.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { newDate } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

let db: Kysely<DB>;

function createMetadataHarness() {
  const { ctx } = newMediumService(BaseService, {
    database: db,
    real: [],
    mock: [LoggingRepository],
  });
  return { ctx, repo: ctx.get(MetadataRepository) };
}

function makeTempSidecarPath(subpath = 'sidecar.xmp'): string {
  const scratchDir = mkdtempSync(join(tmpdir(), 'metadata-medium-write-tags'));
  return join(scratchDir, subpath);
}

beforeAll(async () => {
  db = await getKyselyDB();
});

describe(MetadataRepository.name, () => {
  describe('writeTags', () => {
    it('writes an XMP sidecar when Description is an empty string', async () => {
      const { repo } = createMetadataHarness();
      const sidecarPath = makeTempSidecarPath();

      await repo.writeTags(sidecarPath, { Description: '' });

      const xmp = readFileSync(sidecarPath, 'utf8');
      expect(xmp).toContain('rdf:Description');
    });

    it('writes an empty digiKam TagsList node when TagsList is empty', async () => {
      const { repo } = createMetadataHarness();
      const sidecarPath = makeTempSidecarPath();

      await repo.writeTags(sidecarPath, { TagsList: [] });

      const xmp = readFileSync(sidecarPath, 'utf8');
      expect(xmp).toContain('digiKam:TagsList');
      expect(xmp).toContain('<rdf:li/>');
    });

    it('rejects when exiftool cannot create the target sidecar path (FL-195)', async () => {
      const { repo } = createMetadataHarness();
      const missingParentPath = makeTempSidecarPath(join('missing', 'sidecar.xmp'));

      await expect(repo.writeTags(missingParentPath, { Description: 'lost' })).rejects.toThrow();
    });

    it('serializes descriptions, capture date, coordinates, rating, and tags into XMP', async () => {
      const { repo } = createMetadataHarness();
      const sidecarPath = makeTempSidecarPath();

      await repo.writeTags(sidecarPath, {
        Description: 'my-description',
        ImageDescription: 'my-image-description',
        DateTimeOriginal: newDate().toISOString(),
        GPSLatitude: 42,
        GPSLongitude: 69,
        Rating: 3,
        TagsList: ['tagA'],
      });

      const xmp = readFileSync(sidecarPath, 'utf8');
      for (const expectedFragment of [
        'my-description',
        'my-image-description',
        'exif:DateTimeOriginal',
        '<exif:GPSLatitude>42,0.0N</exif:GPSLatitude>',
        '<exif:GPSLongitude>69,0.0E</exif:GPSLongitude>',
        '<xmp:Rating>3</xmp:Rating>',
        'tagA',
      ]) {
        expect(xmp).toContain(expectedFragment);
      }
    });
  });

  describe('per-asset sidecar lock coordination (FL-195)', () => {
    it('serializes writes targeting the same asset while allowing distinct assets to run concurrently', async () => {
      const { ctx } = newMediumService(BaseService, {
        database: db,
        real: [DatabaseRepository],
        mock: [LoggingRepository],
      });
      const databaseRepo = ctx.get(DatabaseRepository);
      const timeline: string[] = [];

      const runLockedWrite = (assetId: string, label: string) =>
        databaseRepo.withAssetSidecarLock(assetId, async () => {
          timeline.push(`${label} start`);
          await new Promise((resolve) => setTimeout(resolve, 200));
          timeline.push(`${label} end`);
        });

      const assetA = '00000000-0000-4000-8000-000000000001';
      const assetB = '00000000-0000-4000-8000-000000000002';

      await Promise.all([runLockedWrite(assetA, 'a'), runLockedWrite(assetA, 'b')]);
      const serialized =
        timeline.indexOf('a end') < timeline.indexOf('b start') ||
        timeline.indexOf('b end') < timeline.indexOf('a start');
      expect(serialized).toBe(true);

      timeline.length = 0;
      await Promise.all([runLockedWrite(assetA, 'c'), runLockedWrite(assetB, 'd')]);
      expect(timeline.slice(0, 2).toSorted()).toEqual(['c start', 'd start']);
    });
  });
});
