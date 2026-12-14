import { createPostgres } from '@frameleaf/sql-tools';
import { Kysely, sql } from 'kysely';
import { PostgresJSDialect } from 'kysely-postgres-js';
import { randomUUID } from 'node:crypto';
import { Stats, mkdirSync } from 'node:fs';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { QueueExecution } from 'src/queue/types.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { ExifResponseSchema, mapExif } from 'src/dtos/exif.dto.js';
import { AssetFileType, AssetVisibility, JobName, JobStatus, QueueName } from 'src/enum.js';
import { queueExecution } from 'src/queue/context.js';
import { publicationTransaction } from 'src/queue/transaction.js';
import { AssetJobRepository } from 'src/repositories/asset-job.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MapRepository } from 'src/repositories/map.repository.js';
import { MetadataRepository } from 'src/repositories/metadata.repository.js';
import { PartnerOriginRepository } from 'src/repositories/partner-origin.repository.js';
import { PhotographyWorkflowRepository } from 'src/repositories/photography-workflow.repository.js';
import { PhysicalFileRepository } from 'src/repositories/physical-file.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { TagRepository } from 'src/repositories/tag.repository.js';
import { DB } from 'src/schema/index.js';
import { MetadataService } from 'src/services/metadata.service.js';
import { PHOTOGRAPHY_INTAKE_CREDITS_KEY } from 'src/utils/capture-details.js';
import { canonicalDatabaseUrl } from 'test/fixtures/canonical-database.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB, newRandomImage } from 'test/utils.js';

type TimeZoneTest = {
  description: string;
  serverTimeZone?: string;
  exifData: Record<string, any>;
  expected: {
    localDateTime: string;
    dateTimeOriginal: string;
    timeZone: string | null;
  };
};

let defaultDatabase: Kysely<DB>;

const setup = (db?: Kysely<DB>) => {
  const { sut, ctx } = newMediumService(MetadataService, {
    database: db || defaultDatabase,
    real: [
      AssetRepository,
      AssetJobRepository,
      ConfigRepository,
      MetadataRepository,
      SystemMetadataRepository,
      TagRepository,
    ],
    mock: [EventRepository, JobRepository, StorageRepository, LoggingRepository, MapRepository],
  });

  ctx.getMock(EventRepository).emit.mockResolvedValue();
  ctx
    .getMock(MapRepository)
    .reverseGeocode.mockResolvedValue({ country: 'File country', state: 'File state', city: 'File city' });
  ctx.getMock(StorageRepository).stat.mockResolvedValue({
    size: 123_456,
    mtime: new Date(654_321),
    mtimeMs: 654_321,
    birthtimeMs: 654_322,
  } as Stats);

  return { sut, ctx };
};

const createTestFile = async (exifData: Record<string, any>) => {
  const { ctx } = setup();
  const data = newRandomImage();
  const dir = await mkdtemp(join(tmpdir(), 'metadata-test-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const filePath = join(dir, 'test.png');
  await writeFile(filePath, data);
  await ctx.get(MetadataRepository).writeTags(filePath, exifData);
  return { filePath };
};

beforeAll(async () => {
  defaultDatabase = await getKyselyDB();
});

describe(MetadataService.name, () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('should be defined', () => {
    const { sut } = setup();
    expect(sut).toBeDefined();
  });

  describe('handleMetadataExtraction', () => {
    it.each([false, true])(
      'applies intake credits when upload extraction overlaps (intake publishes first: %s)',
      async (intakeFirst) => {
        const { sut, ctx } = setup();
        ctx.getMock(JobRepository).queue.mockResolvedValue();
        const { filePath } = await createTestFile({});
        await chmod(filePath, 0o444);
        const original = await readFile(filePath);
        const { user } = await ctx.newUser();
        const { asset } = await ctx.newAsset({ ownerId: user.id, originalPath: filePath });
        const { album } = await ctx.newAlbum({ ownerId: user.id }, [asset.id]);
        const prepare = async () => {
          const context: QueueExecution = {
            claim: {
              id: randomUUID(),
              token: randomUUID(),
              workerId: randomUUID(),
              queue: QueueName.MetadataExtraction,
              name: JobName.AssetExtractMetadata,
              data: { id: asset.id },
              attempt: 1,
              runId: null,
              itemKey: null,
              deadlineMs: 60_000,
              startedAt: new Date(),
            },
            signal: new AbortController().signal,
            progress: vi.fn(),
            progressUnits: 0,
            buffering: false,
            adoptions: [],
            followups: [],
          };
          await queueExecution.run(context, () => sut.handleMetadataExtraction({ id: asset.id }));
          expect(context.adoptions).toHaveLength(1);
          return () =>
            ctx.database.transaction().execute((tx) =>
              publicationTransaction.run(tx, () =>
                queueExecution.run(context, async () => {
                  for (const adopt of context.adoptions) await adopt(tx);
                }),
              ),
            );
        };
        // Both attempts take the same empty EXIF revision, either side of intake's commit.
        const upload = await prepare();
        const defaults = { artist: 'Synthetic Studio', copyright: 'Synthetic fixture only' };
        const workflow = new PhotographyWorkflowRepository(ctx.database);
        await ctx.database.transaction().execute(async (tx) => {
          expect(await workflow.addIntakeCreditDefaults(tx, user.id, album.id, [asset.id], defaults)).toEqual([
            { assetId: asset.id },
          ]);
        });
        const intake = await prepare();
        for (const publish of intakeFirst ? [intake, upload] : [upload, intake]) await publish();
        await expect(
          ctx.database
            .selectFrom('asset_exif')
            .select(['artist', 'copyright', 'lockedProperties'])
            .where('assetId', '=', asset.id)
            .executeTakeFirstOrThrow(),
        ).resolves.toEqual({ ...defaults, lockedProperties: null });
        expect(await readFile(filePath)).toEqual(original);
      },
    );

    it.each(['source', 'locked', 'edit', 'clear', 'unlock'])(
      'preserves source and owner credits with intake defaults: %s',
      async (scenario) => {
        const { sut, ctx } = setup();
        const { filePath } = await createTestFile(scenario === 'source' ? { Artist: 'File photographer' } : {});
        const { user } = await ctx.newUser();
        const { asset } = await ctx.newAsset({ ownerId: user.id, originalPath: filePath });
        const assets = ctx.get(AssetRepository);
        await assets.upsertMetadata(asset.id, [
          { key: PHOTOGRAPHY_INTAKE_CREDITS_KEY, value: { artist: 'Shoot photographer', copyright: 'Shoot rights' } },
        ]);
        const ownerCredits = {
          artist: scenario === 'clear' || scenario === 'unlock' ? null : 'Owner photographer',
          copyright: null,
        };
        const edit = async () => {
          await assets.upsertExif({
            exif: { assetId: asset.id, ...ownerCredits, lockedProperties: ['artist', 'copyright'] },
            lockedPropertiesBehavior: 'append',
          });
          if (scenario === 'unlock') await assets.unlockProperties(asset.id, ['artist', 'copyright']);
        };
        if (scenario === 'locked') await edit();
        if (['edit', 'clear', 'unlock'].includes(scenario)) {
          const metadata = ctx.get(MetadataRepository);
          const readTags = metadata.readTags.bind(metadata);
          const read = vi.spyOn(metadata, 'readTags').mockImplementationOnce(async (path) => {
            const tags = await readTags(path);
            await edit();
            return tags;
          });
          onTestFinished(() => read.mockRestore());
        }
        await sut.handleMetadataExtraction({ id: asset.id });
        await expect(
          ctx.database
            .selectFrom('asset_exif')
            .select(['artist', 'copyright'])
            .where('assetId', '=', asset.id)
            .executeTakeFirstOrThrow(),
        ).resolves.toEqual(
          scenario === 'source' ? { artist: 'File photographer', copyright: 'Shoot rights' } : ownerCredits,
        );
      },
    );

    it('extracts a real metadata-free synthetic JPEG using local JPEGDigest', async () => {
      const { sut, ctx } = setup();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({
        ownerId: user.id,
        originalPath: resolve('test/fixtures/camera-metadata/synthetic.jpg'),
      });
      await sut.handleMetadataExtraction({ id: asset.id });
      const evidence = (await ctx.get(AssetRepository).getMetadata(asset.id)).find(
        (item) => item.key === 'camera-identification',
      )?.value;
      expect(evidence).toMatchObject({
        version: 1,
        recorded: null,
        alternatives: [],
        suggestion: {
          method: 'jpeg-signature',
          signature: expect.stringMatching(/^[a-f0-9]{32}/),
          matches: expect.stringContaining('Independent JPEG Group'),
        },
      });
      expect(
        await ctx.database
          .selectFrom('asset_exif')
          .select(['make', 'model'])
          .where('assetId', '=', asset.id)
          .executeTakeFirstOrThrow(),
      ).toEqual({ make: null, model: null });
    });

    it.each([null, 0])('preserves an imported unrated value through metadata extraction: %s', async (rating) => {
      const { sut, ctx } = setup();
      const { filePath } = await createTestFile({ Rating: 5 });
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id, originalPath: filePath });
      await ctx.newExif({ assetId: asset.id, rating, lockedProperties: ['rating'] });
      await sut.handleMetadataExtraction({ id: asset.id });
      const exif = await ctx.database
        .selectFrom('asset_exif')
        .select(['rating', 'lockedProperties'])
        .where('assetId', '=', asset.id)
        .executeTakeFirstOrThrow();
      expect(exif.rating).toBe(rating);
      expect(exif.lockedProperties).toContain('rating');
    });

    it.each([false, true])('roundtrips rejected XMP ratings and respects a catalog lock: %s', async (locked) => {
      const { sut, ctx } = setup();
      const { filePath } = await createTestFile({ Rating: -1 });
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id, originalPath: filePath });
      if (locked) {
        await ctx.newExif({ assetId: asset.id, rating: 4, lockedProperties: ['rating'] });
      }
      await sut.handleMetadataExtraction({ id: asset.id });
      const exif = await ctx.database
        .selectFrom('asset_exif')
        .selectAll()
        .where('assetId', '=', asset.id)
        .executeTakeFirstOrThrow();
      expect(exif.rating).toBe(locked ? 4 : -1);
      expect(ExifResponseSchema.parse(mapExif(exif))).toMatchObject({ rating: locked ? 4 : null, isRejected: !locked });
    });

    it.each([true, false, null])(
      'keeps newer sidecar values after an unlock (initially locked: %s)',
      async (initiallyLocked) => {
        const { sut, ctx } = setup();
        ctx.getMock(EventRepository).emit.mockResolvedValue();
        const { filePath } = await createTestFile({ Rating: 1 });
        const dir = await mkdtemp(join(tmpdir(), 'fl202-sidecar-'));
        const sidecarPath = join(dir, 'metadata.xmp');
        const metadata = ctx.get(MetadataRepository);
        await metadata.writeTags(sidecarPath, { Rating: 1, GPSLatitude: 1, GPSLongitude: 2 });
        const { user } = await ctx.newUser();
        const { asset } = await ctx.newAsset({ originalPath: filePath, ownerId: user.id });
        const repository = ctx.get(AssetRepository);
        await repository.upsertFile({ assetId: asset.id, type: AssetFileType.Sidecar, path: sidecarPath });
        const properties = ['rating', 'latitude', 'longitude'] as const;
        // null starts without an EXIF row, to cover an edit inserting it during the file read.
        if (initiallyLocked !== null) {
          await ctx.newExif({
            assetId: asset.id,
            rating: initiallyLocked ? 5 : 1,
            latitude: 50,
            longitude: -110,
            city: 'Stored city',
            state: 'Stored state',
            country: 'Stored country',
            lockedProperties: initiallyLocked ? [...properties] : null,
          });
        }
        const readTags = metadata.readTags.bind(metadata);
        const read = vi.spyOn(metadata, 'readTags').mockImplementation(async (path) => {
          const staleTags = await readTags(path);
          if (path === sidecarPath) {
            // Finish a sidecar write after extraction has read the old file but before it applies it.
            // Starting unlocked also proves a locked-property snapshot alone cannot close this race.
            if (!initiallyLocked) {
              await repository.upsertExif({
                exif: {
                  assetId: asset.id,
                  rating: 5,
                  latitude: 50,
                  longitude: -110,
                  city: 'Stored city',
                  state: 'Stored state',
                  country: 'Stored country',
                  lockedProperties: [...properties],
                },
                lockedPropertiesBehavior: 'append',
              });
            }
            await metadata.writeTags(sidecarPath, { Rating: 5, GPSLatitude: 50, GPSLongitude: -110 });
            await repository.unlockProperties(asset.id, [...properties]);
          }
          return staleTags;
        });
        try {
          await sut.handleMetadataExtraction({ id: asset.id });
        } finally {
          read.mockRestore();
        }
        await expect(
          ctx.database
            .selectFrom('asset_exif')
            .select(['rating', 'latitude', 'longitude', 'city', 'state', 'country', 'lockedProperties'])
            .where('assetId', '=', asset.id)
            .executeTakeFirstOrThrow(),
        ).resolves.toEqual({
          rating: 5,
          latitude: 50,
          longitude: -110,
          city: 'Stored city',
          state: 'Stored state',
          country: 'Stored country',
          lockedProperties: null,
        });
      },
    );

    it.each([true, false, null])(
      'applies an unchanged EXIF revision while respecting locks (locked: %s)',
      async (locked) => {
        const { sut, ctx } = setup();
        ctx.getMock(EventRepository).emit.mockResolvedValue();
        const { filePath } = await createTestFile({ Rating: 1 });
        const { user } = await ctx.newUser();
        const { asset } = await ctx.newAsset({ originalPath: filePath, ownerId: user.id });
        if (locked !== null) {
          await ctx.newExif({ assetId: asset.id, rating: 5, lockedProperties: locked ? ['rating'] : null });
        }
        await sut.handleMetadataExtraction({ id: asset.id });
        await expect(
          ctx.database
            .selectFrom('asset_exif')
            .select('rating')
            .where('assetId', '=', asset.id)
            .executeTakeFirstOrThrow(),
        ).resolves.toEqual({ rating: locked ? 5 : 1 });
      },
    );

    it('keeps newer values when a sidecar is created after the asset file list is fetched', async () => {
      const { sut, ctx } = setup();
      ctx.getMock(EventRepository).emit.mockResolvedValue();
      const { filePath } = await createTestFile({ Rating: 1 });
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ originalPath: filePath, ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, rating: 5, lockedProperties: ['rating'] });
      const repository = ctx.get(AssetRepository);
      const jobs = ctx.get(AssetJobRepository);
      const getAsset = jobs.getForMetadataExtraction.bind(jobs);
      const fetch = vi.spyOn(jobs, 'getForMetadataExtraction').mockImplementation(async (id) => {
        const staleAsset = await getAsset(id);
        const dir = await mkdtemp(join(tmpdir(), 'fl202-new-sidecar-'));
        const path = join(dir, 'metadata.xmp');
        await ctx.get(MetadataRepository).writeTags(path, { Rating: 5 });
        await repository.upsertFile({ assetId: id, type: AssetFileType.Sidecar, path });
        await repository.unlockProperties(id, ['rating']);
        return staleAsset;
      });
      try {
        await sut.handleMetadataExtraction({ id: asset.id });
      } finally {
        fetch.mockRestore();
      }
      await expect(
        ctx.database
          .selectFrom('asset_exif')
          .select('rating')
          .where('assetId', '=', asset.id)
          .executeTakeFirstOrThrow(),
      ).resolves.toEqual({ rating: 5 });
    });

    const timeZoneTests: TimeZoneTest[] = [
      {
        description: 'should handle no time zone information',
        exifData: {
          DateTimeOriginal: '2022:01:01 00:00:00',
        },
        expected: {
          localDateTime: '2022-01-01T00:00:00.000Z',
          dateTimeOriginal: '2022-01-01T00:00:00.000Z',
          timeZone: null,
        },
      },
      {
        description: 'should handle a +13:00 time zone',
        exifData: {
          DateTimeOriginal: '2022:01:01 00:00:00+13:00',
        },
        expected: {
          localDateTime: '2022-01-01T00:00:00.000Z',
          dateTimeOriginal: '2021-12-31T11:00:00.000Z',
          timeZone: 'UTC+13',
        },
      },
    ];

    it.each(timeZoneTests)('$description', async ({ exifData, serverTimeZone, expected }) => {
      vi.stubEnv('TZ', serverTimeZone);

      const { sut, ctx } = setup();
      ctx.getMock(EventRepository).emit.mockResolvedValue();
      const { filePath } = await createTestFile(exifData);
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ originalPath: filePath, ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, description: '' });

      await sut.handleMetadataExtraction({ id: asset.id });

      await expect(
        ctx.database
          .selectFrom('asset_exif')
          .select(['dateTimeOriginal', 'timeZone', 'lockedProperties'])
          .where('assetId', '=', asset.id)
          .executeTakeFirstOrThrow(),
      ).resolves.toEqual({
        dateTimeOriginal: new Date(expected.dateTimeOriginal),
        timeZone: expected.timeZone,
        lockedProperties: null,
      });

      await expect(ctx.get(AssetRepository).getById(asset.id)).resolves.toEqual(
        expect.objectContaining({ localDateTime: new Date(expected.localDateTime) }),
      );
    });

    it('lists pre-2009 captures, zoned and unzoned, in their own timeline months (FL-432)', async () => {
      const { sut, ctx } = setup();
      const { user } = await ctx.newUser();
      // The EXIF of the e2e nature album's cyclamen_persicum.jpg (a +09:00 capture whose CreateDate is a
      // year later) and notocactus_minimus.jpg (no offset, IPTC time in UTC).
      const files = [
        {
          DateTimeOriginal: '2007:12:06 14:33:18+09:00',
          CreateDate: '2008:12:14 23:50:20+09:00',
          DateCreated: '2007:12:06',
          TimeCreated: '14:33:18+09:00',
        },
        { DateTimeOriginal: '2008:05:23 15:54:59', CreateDate: '2008:05:23 15:54:59', TimeCreated: '15:54:59+00:00' },
      ];
      for (const exifData of files) {
        const { filePath } = await createTestFile(exifData);
        const { asset } = await ctx.newAsset({ originalPath: filePath, ownerId: user.id });
        await sut.handleMetadataExtraction({ id: asset.id });
      }

      await expect(
        ctx.get(AssetRepository).getTimeBuckets({ userIds: [user.id], visibility: AssetVisibility.Timeline }),
      ).resolves.toEqual([
        { timeBucket: '2008-05-01', count: 1 },
        { timeBucket: '2007-12-01', count: 1 },
      ]);
    });

    it('should handle dates far in the future', async () => {
      const { sut, ctx } = setup();
      ctx.getMock(EventRepository).emit.mockResolvedValue();
      const { filePath } = await createTestFile({ CreateDate: '42603:05:04 04:12:48' });
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ originalPath: filePath, ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, description: '' });

      await sut.handleMetadataExtraction({ id: asset.id });

      await expect(
        ctx.database
          .selectFrom('asset_exif')
          .where('assetId', '=', asset.id)
          .select('dateTimeOriginal')
          .executeTakeFirstOrThrow(),
        // note that this date is technically wrong. it does not throw though and should get the user's attention either way.
      ).resolves.toEqual({ dateTimeOriginal: new Date('4260-03-05T04:04:12.000Z') });
    });

    it('should ignore IFD1 thumbnail orientation when extracting metadata', async () => {
      const { sut, ctx } = setup();
      ctx.getMock(EventRepository).emit.mockResolvedValue();
      const { filePath } = await createTestFile({ 'IFD1:Orientation#': 6 });
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ originalPath: filePath, ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, description: '' });

      await sut.handleMetadataExtraction({ id: asset.id });

      await expect(
        ctx.database
          .selectFrom('asset_exif')
          .select('orientation')
          .where('assetId', '=', asset.id)
          .executeTakeFirstOrThrow(),
      ).resolves.toEqual({ orientation: null });
    });

    it('should ignore IFD1 thumbnail dimensions when extracting metadata', async () => {
      const { sut, ctx } = setup();
      ctx.getMock(EventRepository).emit.mockResolvedValue();
      const { filePath } = await createTestFile({ 'IFD1:ImageWidth#': 160, 'IFD1:ImageHeight#': 120 });
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ originalPath: filePath, ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, description: '' });

      await sut.handleMetadataExtraction({ id: asset.id });

      await expect(ctx.get(AssetRepository).getById(asset.id)).resolves.toEqual(
        expect.objectContaining({ width: 1, height: 1 }),
      );
    });

    it('should keep IFD0 orientation when extracting metadata', async () => {
      const { sut, ctx } = setup();
      ctx.getMock(EventRepository).emit.mockResolvedValue();
      const { filePath } = await createTestFile({ 'IFD0:Orientation#': 6 });
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ originalPath: filePath, ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, description: '' });

      await sut.handleMetadataExtraction({ id: asset.id });

      await expect(
        ctx.database
          .selectFrom('asset_exif')
          .select('orientation')
          .where('assetId', '=', asset.id)
          .executeTakeFirstOrThrow(),
      ).resolves.toEqual({ orientation: '6' });
    });
  });

  it('should handle float lens models (#30492)', async () => {
    const { sut, ctx } = setup();
    ctx.getMock(EventRepository).emit.mockResolvedValue();
    const { filePath } = await createTestFile({ LensModel: 1.8 });
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ originalPath: filePath, ownerId: user.id });
    await ctx.newExif({ assetId: asset.id, description: '' });

    await sut.handleMetadataExtraction({ id: asset.id });

    await expect(
      ctx.database
        .selectFrom('asset_exif')
        .where('assetId', '=', asset.id)
        .select('lensModel')
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ lensModel: '1.8' });
  });
});

describe('sidecar writes (FL-195)', () => {
  it('finish with the sidecar queue as wide as the connection pool', async () => {
    // Each holder of the per-asset sidecar lock runs its queries on the lock's own connection. Had it
    // needed a second one, two writes on a two-connection pool would wait for each other forever.
    const suffix = `fl195_${Math.random().toString(36).slice(2, 7)}`;
    const clone = await getKyselyDB(suffix);
    let database: string;
    try {
      database = (await sql<{ name: string }>`SELECT current_database() AS name`.execute(clone)).rows[0].name;
    } finally {
      await clone.destroy();
    }
    const url = canonicalDatabaseUrl(process.env.IMMICH_TEST_POSTGRES_URL!, database);
    const narrow = new Kysely<DB>({
      dialect: new PostgresJSDialect({
        postgres: createPostgres({ maxConnections: 2, connection: { connectionType: 'url', url } }),
      }),
    });
    try {
      // the storage core is a singleton; an earlier test's may hold another mock storage repository
      StorageCore.reset();
      const { sut, ctx } = newMediumService(MetadataService, {
        database: narrow,
        real: [AssetRepository, AssetJobRepository, DatabaseRepository, MetadataRepository, PhysicalFileRepository],
        mock: [EventRepository, StorageRepository, LoggingRepository],
      });
      ctx.getMock(StorageRepository).mkdirSync.mockReturnValue(void 0);
      const dir = await mkdtemp(join(tmpdir(), 'fl195-sidecar-'));
      const { user } = await ctx.newUser();
      const ids: string[] = [];
      for (let index = 0; index < 3; index++) {
        const { asset } = await ctx.newAsset({ ownerId: user.id, originalPath: join(dir, `${index}.png`) });
        await ctx.newExif({
          assetId: asset.id,
          latitude: 12,
          longitude: 12,
          lockedProperties: ['latitude', 'longitude'],
        });
        ids.push(asset.id);
      }

      // two writes of one asset and one each of two others, on two connections
      const jobs = Promise.all([ids[0], ids[0], ids[1], ids[2]].map((id) => sut.handleSidecarWrite({ id })));
      let timer: NodeJS.Timeout | undefined;
      const stuck = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('sidecar writes deadlocked')), 20_000);
      });
      const results = await Promise.race([jobs, stuck]).finally(() => clearTimeout(timer));
      // the second write of the same asset finds nothing left locked to write
      expect(results.toSorted()).toEqual([JobStatus.Skipped, JobStatus.Success, JobStatus.Success, JobStatus.Success]);
    } finally {
      await narrow.destroy();
    }
  }, 60_000);
});

/** The service with real files, sidecars included, in a media folder of its own. */
const setupWithSidecars = async () => {
  const media = await mkdtemp(join(tmpdir(), 'partner-copy-sidecar-'));
  let previousMediaLocation: string | undefined;
  try {
    previousMediaLocation = StorageCore.getMediaLocation();
  } catch {
    // no media location configured for this run
  }
  StorageCore.reset();
  StorageCore.setMediaLocation(media);
  onTestFinished(async () => {
    StorageCore.reset();
    if (previousMediaLocation !== undefined) {
      StorageCore.setMediaLocation(previousMediaLocation);
    }
    await rm(media, { recursive: true, force: true });
  });
  const { sut, ctx } = newMediumService(MetadataService, {
    database: defaultDatabase,
    real: [
      AssetRepository,
      AssetJobRepository,
      ConfigRepository,
      DatabaseRepository,
      MetadataRepository,
      PartnerOriginRepository,
      PhysicalFileRepository,
      SystemMetadataRepository,
      TagRepository,
    ],
    mock: [EventRepository, JobRepository, StorageRepository, LoggingRepository, MapRepository],
  });
  ctx.getMock(EventRepository).emit.mockResolvedValue();
  ctx.getMock(MapRepository).reverseGeocode.mockResolvedValue({ country: 'Canada', state: 'Alberta', city: 'Calgary' });
  ctx
    .getMock(StorageRepository)
    .stat.mockResolvedValue({ size: 1, mtime: new Date(0), mtimeMs: 0, birthtimeMs: 0 } as Stats);
  ctx.getMock(StorageRepository).checkFileExists.mockResolvedValue(true);
  ctx.getMock(StorageRepository).mkdirSync.mockImplementation((path) => void mkdirSync(path, { recursive: true }));
  return { sut, ctx, media };
};

describe('partner copy sidecar writes', () => {
  it("keep the source's time zone and local time when the copy's owner edits it", async () => {
    const { sut, ctx, media } = await setupWithSidecars();
    const metadata = ctx.get(MetadataRepository);
    const assets = ctx.get(AssetRepository);

    // The camera wrote no zone; the owner's date and location edit lives in her sidecar.
    const originalPath = join(media, 'IMG_7155995.png');
    await writeFile(originalPath, newRandomImage());
    await metadata.writeTags(originalPath, { DateTimeOriginal: '2025:09:20 21:15:00' });
    await metadata.writeTags(`${originalPath}.xmp`, {
      DateTimeOriginal: '2025-09-20T15:15:00.000-06:00',
      GPSLatitude: 51.0605,
      GPSLongitude: -114.09032,
    });
    const { user: taylor } = await ctx.newUser();
    const { user: jamie } = await ctx.newUser();
    await ctx.newPartner({ sharedById: taylor.id, sharedWithId: jamie.id });
    const { asset: source } = await ctx.newAsset({ ownerId: taylor.id, originalPath });
    await ctx.newExif({ assetId: source.id, fileSizeInByte: 1 });
    await assets.upsertFile({ assetId: source.id, type: AssetFileType.Sidecar, path: `${originalPath}.xmp` });
    await sut.handleMetadataExtraction({ id: source.id });
    const original = await ctx.get(PhysicalFileRepository).ensureOriginalPhysicalFile(source.id);

    const copyId = await ctx.get(PartnerOriginRepository).insertAssetCopy({
      sourceAssetId: source.id,
      ownerId: jamie.id,
      rootOwnerId: taylor.id,
      partnerSharedById: taylor.id,
      original: { id: original!.id, path: original!.path },
    });
    // Jamie edits the copy's description: its first sidecar is written and the metadata read again.
    await assets.upsertExif({
      exif: { assetId: copyId!, description: 'Cake time', lockedProperties: ['description'] },
      lockedPropertiesBehavior: 'append',
    });
    await expect(sut.handleSidecarWrite({ id: copyId! })).resolves.toBe(JobStatus.Success);
    await sut.handleMetadataExtraction({ id: copyId! });

    const read = (id: string) =>
      ctx.database
        .selectFrom('asset')
        .innerJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
        .select(['localDateTime', 'dateTimeOriginal', 'timeZone', 'latitude', 'longitude'])
        .where('asset.id', '=', id)
        .executeTakeFirstOrThrow();
    const expected = await read(source.id);
    expect(expected).toMatchObject({
      localDateTime: new Date('2025-09-20T15:15:00.000Z'),
      dateTimeOriginal: new Date('2025-09-20T21:15:00.000Z'),
    });
    expect(expected.timeZone).not.toBeNull();
    await expect(read(copyId!)).resolves.toEqual(expected);
    await expect(
      ctx.database
        .selectFrom('asset_exif')
        .select('description')
        .where('assetId', '=', copyId!)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ description: 'Cake time' });
  });
});

describe('a date imported as an instant (FL-2092)', () => {
  const jasper = { latitude: 52.8737, longitude: -118.0814 };

  it.each([
    {
      name: 'the EXIF offset, wherever the photo was placed',
      file: { DateTimeOriginal: '2025:08:17 19:45:00', OffsetTimeOriginal: '-06:00' },
      place: { latitude: 48.8566, longitude: 2.3522 },
      timeZone: 'UTC-6',
      local: '2025-08-17T19:45:00.000Z',
    },
    {
      name: 'the place from the export, without EXIF',
      file: {},
      place: jasper,
      timeZone: 'America/Edmonton',
      local: '2025-08-17T19:45:00.000Z',
    },
    {
      name: 'the place in EXIF',
      file: { GPSLatitude: jasper.latitude, GPSLongitude: jasper.longitude, GPSLongitudeRef: 'W', GPSLatitudeRef: 'N' },
      place: undefined,
      timeZone: 'America/Edmonton',
      local: '2025-08-17T19:45:00.000Z',
    },
    {
      name: 'UTC when the photo says neither',
      file: {},
      place: undefined,
      timeZone: 'UTC',
      local: '2025-08-18T01:45:00.000Z',
    },
  ])('is shown in $name', async ({ file, place, timeZone, local }) => {
    const { sut, ctx, media } = await setupWithSidecars();
    const instant = new Date('2025-08-18T01:45:00.000Z');
    const originalPath = join(media, `${randomUUID()}.png`);
    await writeFile(originalPath, newRandomImage());
    if (Object.keys(file).length > 0) {
      await ctx.get(MetadataRepository).writeTags(originalPath, file as never);
    }
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({
      ownerId: user.id,
      originalPath,
      fileCreatedAt: instant,
      localDateTime: instant,
    });
    // What the import writes, and what 1.3.12 left behind.
    await ctx.newExif({
      assetId: asset.id,
      dateTimeOriginal: instant,
      timeZone: 'UTC',
      ...place,
      lockedProperties: ['dateTimeOriginal', 'timeZone', ...(place ? (['latitude', 'longitude'] as const) : [])],
    });
    const read = () =>
      ctx.database
        .selectFrom('asset')
        .innerJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
        .select(['localDateTime', 'fileCreatedAt', 'dateTimeOriginal', 'timeZone', 'lockedProperties'])
        .where('asset.id', '=', asset.id)
        .executeTakeFirstOrThrow();

    await expect(sut.handleSidecarWrite({ id: asset.id, releaseDateLock: ['timeZone'] })).resolves.toBe(
      JobStatus.Success,
    );
    await sut.handleMetadataExtraction({ id: asset.id });

    const expected = {
      dateTimeOriginal: instant,
      fileCreatedAt: instant,
      localDateTime: new Date(local),
      lockedProperties: ['dateTimeOriginal'],
    };
    const first = await read();
    expect(first).toMatchObject(expected);
    expect(first.timeZone?.replace(/\+0$/, '')).toBe(timeZone);

    // A later edit writes the sidecar again, this time with the zone found; nothing moves.
    await sut.handleSidecarWrite({ id: asset.id });
    await sut.handleMetadataExtraction({ id: asset.id });
    const second = await read();
    expect(second).toMatchObject(expected);
    expect(second.timeZone?.replace(/\+0$/, '')).toBe(timeZone);
  });
});
