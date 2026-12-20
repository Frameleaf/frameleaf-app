import { Kysely } from 'kysely';
import { DateTime } from 'luxon';
import { resolve } from 'node:path';
import { DB } from 'src/schema/index.js';
import { ExifTestContext, testAssetsDir } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

let db: Kysely<DB>;

function isoDate(value: string): Date {
  return DateTime.fromISO(value).toJSDate();
}

async function extractDateFixture(relativeAssetPath: string) {
  const context = new ExifTestContext(db);
  const { user } = await context.newUser();
  const { asset } = await context.newAsset({
    ownerId: user.id,
    originalPath: resolve(testAssetsDir, relativeAssetPath),
  });

  await context.sut.handleMetadataExtraction({ id: asset.id });

  return {
    context,
    dates: await context.getDates(asset.id),
  };
}

beforeAll(async () => {
  db = await getKyselyDB();
});

describe('EXIF timestamp extraction', () => {
  it('prefers DateTimeOriginal over competing date tags', async () => {
    const { dates } = await extractDateFixture('metadata/dates/date-priority-test.jpg');
    const expectedTimestamp = isoDate('2023-02-02T02:00:00.000Z');

    expect(dates).toEqual({
      timeZone: null,
      dateTimeOriginal: expectedTimestamp,
      localDateTime: expectedTimestamp,
      fileCreatedAt: expectedTimestamp,
    });
  });

  it('derives local time and timezone from GPSDateTime and coordinates', async () => {
    const { dates } = await extractDateFixture('metadata/dates/gps-datetime.jpg');
    const utcTimestamp = isoDate('2023-11-15T12:30:00.000Z');

    expect(dates).toEqual({
      timeZone: 'America/Los_Angeles',
      dateTimeOriginal: utcTimestamp,
      localDateTime: isoDate('2023-11-15T04:30:00.000Z'),
      fileCreatedAt: utcTimestamp,
    });
  });

  it('falls back to filesystem mtime when only TimeCreated is present', async () => {
    const { context, dates } = await extractDateFixture('metadata/dates/time-created.jpg');
    const fallbackMtime = context.getMockStats().mtime;

    expect(dates).toEqual({
      timeZone: null,
      dateTimeOriginal: fallbackMtime,
      localDateTime: fallbackMtime,
      fileCreatedAt: fallbackMtime,
    });
  });
});
