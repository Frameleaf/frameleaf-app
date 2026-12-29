import { createPostgres } from '@frameleaf/sql-tools';
import { Kysely, sql } from 'kysely';
import { PostgresJSDialect } from 'kysely-postgres-js';
import { randomUUID } from 'node:crypto';
import { Stats, existsSync, mkdirSync } from 'node:fs';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { QueueExecution } from 'src/queue/types.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { ExifResponseSchema, mapExif } from 'src/dtos/exif.dto.js';
import { AssetFileType, AssetVisibility, JobName, JobStatus, QueueName } from 'src/enum.js';
import { queueExecution } from 'src/queue/context.js';
import { SqlQueueStore } from 'src/queue/store.js';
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

interface TimeZoneCase {
  label: string;
  serverTz?: string;
  tags: Record<string, any>;
  expected: {
    localDateTime: string;
    dateTimeOriginal: string;
    timeZone: string | null;
  };
}

let sharedDb: Kysely<DB>;

const createMetadataHarness = (database: Kysely<DB> = sharedDb) => {
  const harness = newMediumService(MetadataService, {
    database,
    real: [
      AssetJobRepository,
      AssetRepository,
      ConfigRepository,
      MetadataRepository,
      SystemMetadataRepository,
      TagRepository,
    ],
    mock: [EventRepository, JobRepository, LoggingRepository, MapRepository, StorageRepository],
  });

  const { ctx } = harness;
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

  return harness;
};

const createTempWorkspace = async (prefix: string) => {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  return directory;
};

const writeTaggedPng = async (tags: Record<string, any>) => {
  const { ctx } = createMetadataHarness();
  const directory = await createTempWorkspace('metadata-test-');
  const filePath = join(directory, 'test.png');
  await writeFile(filePath, newRandomImage());
  await ctx.get(MetadataRepository).writeTags(filePath, tags);
  return { filePath, directory };
};

const buildExtractionExecution = (assetId: string): QueueExecution => ({
  claim: {
    id: randomUUID(),
    token: randomUUID(),
    workerId: randomUUID(),
    queue: QueueName.MetadataExtraction,
    name: JobName.AssetExtractMetadata,
    data: { id: assetId },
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
});

/** Wires MetadataService against a dedicated temporary media directory for real sidecar I/O. */
const createSidecarHarness = async () => {
  const mediaRoot = await createTempWorkspace('partner-copy-sidecar-');
  let priorMediaRoot: string | undefined;
  try {
    priorMediaRoot = StorageCore.getMediaLocation();
  } catch {
    // StorageCore had no configured media location prior to this test.
  }

  StorageCore.reset();
  StorageCore.setMediaLocation(mediaRoot);
  onTestFinished(() => {
    StorageCore.reset();
    if (priorMediaRoot !== undefined) {
      StorageCore.setMediaLocation(priorMediaRoot);
    }
  });

  const harness = newMediumService(MetadataService, {
    database: sharedDb,
    real: [
      AssetJobRepository,
      AssetRepository,
      ConfigRepository,
      DatabaseRepository,
      MetadataRepository,
      PartnerOriginRepository,
      PhysicalFileRepository,
      SystemMetadataRepository,
      TagRepository,
    ],
    mock: [EventRepository, JobRepository, LoggingRepository, MapRepository, StorageRepository],
  });

  const { ctx } = harness;
  ctx.getMock(EventRepository).emit.mockResolvedValue();
  ctx.getMock(MapRepository).reverseGeocode.mockResolvedValue({ country: 'Canada', state: 'Alberta', city: 'Calgary' });
  ctx
    .getMock(StorageRepository)
    .stat.mockResolvedValue({ size: 1, mtime: new Date(0), mtimeMs: 0, birthtimeMs: 0 } as Stats);
  ctx.getMock(StorageRepository).checkFileExists.mockImplementation((path) => Promise.resolve(existsSync(path)));
  ctx.getMock(StorageRepository).mkdirSync.mockImplementation((target) => void mkdirSync(target, { recursive: true }));

  return { ...harness, mediaRoot };
};

beforeAll(async () => {
  sharedDb = await getKyselyDB();
});

describe(MetadataService.name, () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('instantiates the service cleanly', () => {
    const { sut } = createMetadataHarness();
    expect(sut).toBeDefined();
  });

  describe('handleMetadataExtraction', () => {
    it.each([false, true])(
      'retains intake credit defaults regardless of adoption order during concurrent upload extraction (intakeFirst: %s)',
      async (intakeFirst) => {
        const { sut, ctx } = createMetadataHarness();
        ctx.getMock(JobRepository).queue.mockResolvedValue();

        const { filePath } = await writeTaggedPng({});
        await chmod(filePath, 0o444);
        const originalBytes = await readFile(filePath);

        const { user } = await ctx.newUser();
        const { asset } = await ctx.newAsset({ ownerId: user.id, originalPath: filePath });
        const { album } = await ctx.newAlbum({ ownerId: user.id }, [asset.id]);

        const stageExtraction = async () => {
          const execution = buildExtractionExecution(asset.id);
          await queueExecution.run(execution, () => sut.handleMetadataExtraction({ id: asset.id }));
          expect(execution.adoptions).toHaveLength(1);

          return () =>
            ctx.database.transaction().execute((tx) =>
              publicationTransaction.run(tx, () =>
                queueExecution.run(execution, async () => {
                  for (const adopt of execution.adoptions) {
                    await adopt(tx);
                  }
                }),
              ),
            );
        };

        const publishUpload = await stageExtraction();
        const creditDefaults = { artist: 'Synthetic Studio', copyright: 'Synthetic fixture only' };
        const workflowRepo = new PhotographyWorkflowRepository(ctx.database);
        await ctx.database.transaction().execute(async (tx) => {
          const updated = await workflowRepo.addIntakeCreditDefaults(tx, user.id, album.id, [asset.id], creditDefaults);
          expect(updated).toEqual([{ assetId: asset.id }]);
        });
        const publishIntake = await stageExtraction();

        const [first, second] = intakeFirst ? [publishIntake, publishUpload] : [publishUpload, publishIntake];
        await first();
        // FL-2502: the row changed since the second scan read it, so nothing of that scan is kept and it runs again
        await expect(second()).rejects.toThrow('source changed before publication');
        const publishAgain = await stageExtraction();
        await publishAgain();

        await expect(
          ctx.database
            .selectFrom('asset_exif')
            .select(['artist', 'copyright', 'lockedProperties'])
            .where('assetId', '=', asset.id)
            .executeTakeFirstOrThrow(),
        ).resolves.toEqual({ ...creditDefaults, lockedProperties: null });

        expect(await readFile(filePath)).toEqual(originalBytes);
      },
    );

    it.each(['source', 'locked', 'edit', 'clear', 'unlock'] as const)(
      'respects embedded file credits and owner overrides alongside intake defaults (%s)',
      async (mode) => {
        const { sut, ctx } = createMetadataHarness();
        const { filePath } = await writeTaggedPng(mode === 'source' ? { Artist: 'File photographer' } : {});
        const { user } = await ctx.newUser();
        const { asset } = await ctx.newAsset({ ownerId: user.id, originalPath: filePath });

        const assetRepo = ctx.get(AssetRepository);
        await assetRepo.upsertMetadata(asset.id, [
          { key: PHOTOGRAPHY_INTAKE_CREDITS_KEY, value: { artist: 'Shoot photographer', copyright: 'Shoot rights' } },
        ]);

        const expectedOwnerCredits = {
          artist: mode === 'clear' || mode === 'unlock' ? null : 'Owner photographer',
          copyright: null,
        };

        const applyOwnerEdit = async () => {
          await assetRepo.upsertExif({
            exif: { assetId: asset.id, ...expectedOwnerCredits, lockedProperties: ['artist', 'copyright'] },
            lockedPropertiesBehavior: 'append',
          });
          if (mode === 'unlock') {
            await assetRepo.unlockProperties(asset.id, ['artist', 'copyright']);
          }
        };

        if (mode === 'locked') {
          await applyOwnerEdit();
        } else if (['edit', 'clear', 'unlock'].includes(mode)) {
          const metadataRepo = ctx.get(MetadataRepository);
          const originalReadTags = metadataRepo.readTags.bind(metadataRepo);
          const readSpy = vi.spyOn(metadataRepo, 'readTags').mockImplementationOnce(async (targetPath) => {
            const tags = await originalReadTags(targetPath);
            await applyOwnerEdit();
            return tags;
          });
          onTestFinished(() => readSpy.mockRestore());
        }

        const scan = sut.handleMetadataExtraction({ id: asset.id });
        await (['edit', 'clear', 'unlock'].includes(mode)
          ? expect(scan).rejects.toThrow('source changed before publication')
          : scan);

        await expect(
          ctx.database
            .selectFrom('asset_exif')
            .select(['artist', 'copyright'])
            .where('assetId', '=', asset.id)
            .executeTakeFirstOrThrow(),
        ).resolves.toEqual(
          mode === 'source' ? { artist: 'File photographer', copyright: 'Shoot rights' } : expectedOwnerCredits,
        );
      },
    );

    it('records JPEGDigest camera-identification suggestion for a metadata-free synthetic JPEG', async () => {
      const { sut, ctx } = createMetadataHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({
        ownerId: user.id,
        originalPath: resolve('test/fixtures/camera-metadata/synthetic.jpg'),
      });

      await sut.handleMetadataExtraction({ id: asset.id });

      const metadataRows = await ctx.get(AssetRepository).getMetadata(asset.id);
      const cameraEvidence = metadataRows.find((entry) => entry.key === 'camera-identification')?.value;

      expect(cameraEvidence).toMatchObject({
        version: 1,
        recorded: null,
        alternatives: [],
        suggestion: {
          method: 'jpeg-signature',
          signature: expect.stringMatching(/^[a-f0-9]{32}/),
          matches: expect.stringContaining('Independent JPEG Group'),
        },
      });

      await expect(
        ctx.database
          .selectFrom('asset_exif')
          .select(['make', 'model'])
          .where('assetId', '=', asset.id)
          .executeTakeFirstOrThrow(),
      ).resolves.toEqual({ make: null, model: null });
    });

    it.each([null, 0])(
      'keeps a locked unrated value intact when source file has a star rating (%s)',
      async (rating) => {
        const { sut, ctx } = createMetadataHarness();
        const { filePath } = await writeTaggedPng({ Rating: 5 });
        const { user } = await ctx.newUser();
        const { asset } = await ctx.newAsset({ ownerId: user.id, originalPath: filePath });
        await ctx.newExif({ assetId: asset.id, rating, lockedProperties: ['rating'] });

        await sut.handleMetadataExtraction({ id: asset.id });

        const row = await ctx.database
          .selectFrom('asset_exif')
          .select(['rating', 'lockedProperties'])
          .where('assetId', '=', asset.id)
          .executeTakeFirstOrThrow();

        expect(row.rating).toBe(rating);
        expect(row.lockedProperties).toContain('rating');
      },
    );

    it.each([false, true])(
      'maps rejected XMP ratings (-1) while honoring catalog rating locks (locked: %s)',
      async (isLocked) => {
        const { sut, ctx } = createMetadataHarness();
        const { filePath } = await writeTaggedPng({ Rating: -1 });
        const { user } = await ctx.newUser();
        const { asset } = await ctx.newAsset({ ownerId: user.id, originalPath: filePath });

        if (isLocked) {
          await ctx.newExif({ assetId: asset.id, rating: 4, lockedProperties: ['rating'] });
        }

        await sut.handleMetadataExtraction({ id: asset.id });

        const exifRow = await ctx.database
          .selectFrom('asset_exif')
          .selectAll()
          .where('assetId', '=', asset.id)
          .executeTakeFirstOrThrow();

        expect(exifRow.rating).toBe(isLocked ? 4 : -1);
        expect(ExifResponseSchema.parse(mapExif(exifRow))).toMatchObject({
          rating: isLocked ? 4 : null,
          isRejected: !isLocked,
        });
      },
    );

    it.each([true, false, null])(
      'prevents stale extraction reads from overwriting concurrent sidecar writes and unlocks (initiallyLocked: %s)',
      async (initiallyLocked) => {
        const { sut, ctx } = createMetadataHarness();
        const { filePath } = await writeTaggedPng({ Rating: 1 });
        const sidecarDir = await createTempWorkspace('fl202-sidecar-');
        const sidecarPath = join(sidecarDir, 'metadata.xmp');

        const metadataRepo = ctx.get(MetadataRepository);
        await metadataRepo.writeTags(sidecarPath, { Rating: 1, GPSLatitude: 1, GPSLongitude: 2 });

        const { user } = await ctx.newUser();
        const { asset } = await ctx.newAsset({ originalPath: filePath, ownerId: user.id });
        const assetRepo = ctx.get(AssetRepository);
        await assetRepo.upsertFile({ assetId: asset.id, type: AssetFileType.Sidecar, path: sidecarPath });

        const trackedFields = ['rating', 'latitude', 'longitude'] as const;
        if (initiallyLocked !== null) {
          await ctx.newExif({
            assetId: asset.id,
            rating: initiallyLocked ? 5 : 1,
            latitude: 50,
            longitude: -110,
            city: 'Stored city',
            state: 'Stored state',
            country: 'Stored country',
            lockedProperties: initiallyLocked ? [...trackedFields] : null,
          });
        }

        const originalReadTags = metadataRepo.readTags.bind(metadataRepo);
        const readSpy = vi.spyOn(metadataRepo, 'readTags').mockImplementation(async (targetPath) => {
          const staleTags = await originalReadTags(targetPath);
          if (targetPath === sidecarPath) {
            // Simulate a concurrent edit completing its sidecar flush and unlock mid-extraction.
            if (!initiallyLocked) {
              await assetRepo.upsertExif({
                exif: {
                  assetId: asset.id,
                  rating: 5,
                  latitude: 50,
                  longitude: -110,
                  city: 'Stored city',
                  state: 'Stored state',
                  country: 'Stored country',
                  lockedProperties: [...trackedFields],
                },
                lockedPropertiesBehavior: 'append',
              });
            }
            await metadataRepo.writeTags(sidecarPath, { Rating: 5, GPSLatitude: 50, GPSLongitude: -110 });
            await assetRepo.unlockProperties(asset.id, [...trackedFields]);
          }
          return staleTags;
        });

        try {
          await expect(sut.handleMetadataExtraction({ id: asset.id })).rejects.toThrow(
            'source changed before publication',
          );
        } finally {
          readSpy.mockRestore();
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
      'applies extracted rating when EXIF revision is unchanged unless property is locked (locked: %s)',
      async (locked) => {
        const { sut, ctx } = createMetadataHarness();
        const { filePath } = await writeTaggedPng({ Rating: 1 });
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

    it('preserves updated values when a new sidecar appears after extraction fetches the asset files', async () => {
      const { sut, ctx } = createMetadataHarness();
      const { filePath } = await writeTaggedPng({ Rating: 1 });
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ originalPath: filePath, ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, rating: 5, lockedProperties: ['rating'] });

      const assetRepo = ctx.get(AssetRepository);
      const assetJobRepo = ctx.get(AssetJobRepository);
      const originalFetch = assetJobRepo.getForMetadataExtraction.bind(assetJobRepo);

      const fetchSpy = vi.spyOn(assetJobRepo, 'getForMetadataExtraction').mockImplementation(async (assetId) => {
        const snapshot = await originalFetch(assetId);
        const sidecarDir = await createTempWorkspace('fl202-new-sidecar-');
        const sidecarPath = join(sidecarDir, 'metadata.xmp');
        await ctx.get(MetadataRepository).writeTags(sidecarPath, { Rating: 5 });
        await assetRepo.upsertFile({ assetId, type: AssetFileType.Sidecar, path: sidecarPath });
        await assetRepo.unlockProperties(assetId, ['rating']);
        return snapshot;
      });

      try {
        await expect(sut.handleMetadataExtraction({ id: asset.id })).rejects.toThrow(
          'source changed before publication',
        );
      } finally {
        fetchSpy.mockRestore();
      }

      await expect(
        ctx.database
          .selectFrom('asset_exif')
          .select('rating')
          .where('assetId', '=', asset.id)
          .executeTakeFirstOrThrow(),
      ).resolves.toEqual({ rating: 5 });
    });

    const timeZoneCases: TimeZoneCase[] = [
      {
        label: 'stores null timeZone when EXIF DateTimeOriginal omits an offset',
        tags: { DateTimeOriginal: '2022:01:01 00:00:00' },
        expected: {
          localDateTime: '2022-01-01T00:00:00.000Z',
          dateTimeOriginal: '2022-01-01T00:00:00.000Z',
          timeZone: null,
        },
      },
      {
        label: 'normalizes UTC+13 offset into dateTimeOriginal and localDateTime',
        tags: { DateTimeOriginal: '2022:01:01 00:00:00+13:00' },
        expected: {
          localDateTime: '2022-01-01T00:00:00.000Z',
          dateTimeOriginal: '2021-12-31T11:00:00.000Z',
          timeZone: 'UTC+13',
        },
      },
    ];

    it.each(timeZoneCases)('$label', async ({ tags, serverTz, expected }) => {
      vi.stubEnv('TZ', serverTz);

      const { sut, ctx } = createMetadataHarness();
      const { filePath } = await writeTaggedPng(tags);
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

    it('buckets zoned and unzoned pre-2009 captures into their respective timeline months (FL-432)', async () => {
      const { sut, ctx } = createMetadataHarness();
      const { user } = await ctx.newUser();

      const captureTagSets = [
        {
          DateTimeOriginal: '2007:12:06 14:33:18+09:00',
          CreateDate: '2008:12:14 23:50:20+09:00',
          DateCreated: '2007:12:06',
          TimeCreated: '14:33:18+09:00',
        },
        {
          DateTimeOriginal: '2008:05:23 15:54:59',
          CreateDate: '2008:05:23 15:54:59',
          TimeCreated: '15:54:59+00:00',
        },
      ];

      for (const tags of captureTagSets) {
        const { filePath } = await writeTaggedPng(tags);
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

    it('parses malformed far-future CreateDate values without throwing', async () => {
      const { sut, ctx } = createMetadataHarness();
      const { filePath } = await writeTaggedPng({ CreateDate: '42603:05:04 04:12:48' });
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ originalPath: filePath, ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, description: '' });

      await sut.handleMetadataExtraction({ id: asset.id });

      await expect(
        ctx.database
          .selectFrom('asset_exif')
          .select('dateTimeOriginal')
          .where('assetId', '=', asset.id)
          .executeTakeFirstOrThrow(),
      ).resolves.toEqual({ dateTimeOriginal: new Date('4260-03-05T04:04:12.000Z') });
    });

    it('ignores IFD1 thumbnail orientation tags during extraction', async () => {
      const { sut, ctx } = createMetadataHarness();
      const { filePath } = await writeTaggedPng({ 'IFD1:Orientation#': 6 });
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

    it('ignores IFD1 thumbnail width and height tags during extraction', async () => {
      const { sut, ctx } = createMetadataHarness();
      const { filePath } = await writeTaggedPng({ 'IFD1:ImageWidth#': 160, 'IFD1:ImageHeight#': 120 });
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ originalPath: filePath, ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, description: '' });

      await sut.handleMetadataExtraction({ id: asset.id });

      await expect(ctx.get(AssetRepository).getById(asset.id)).resolves.toEqual(
        expect.objectContaining({ width: 1, height: 1 }),
      );
    });

    it('persists primary IFD0 orientation tag values during extraction', async () => {
      const { sut, ctx } = createMetadataHarness();
      const { filePath } = await writeTaggedPng({ 'IFD0:Orientation#': 6 });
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

  it('coerces numeric floating-point LensModel values to strings (#30492)', async () => {
    const { sut, ctx } = createMetadataHarness();
    const { filePath } = await writeTaggedPng({ LensModel: 1.8 });
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ originalPath: filePath, ownerId: user.id });
    await ctx.newExif({ assetId: asset.id, description: '' });

    await sut.handleMetadataExtraction({ id: asset.id });

    await expect(
      ctx.database
        .selectFrom('asset_exif')
        .select('lensModel')
        .where('assetId', '=', asset.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ lensModel: '1.8' });
  });
});

describe('sidecar writes (FL-195)', () => {
  it('completes concurrent sidecar writes without deadlocking on a two-connection pool', async () => {
    const dbSuffix = `fl195_${Math.random().toString(36).slice(2, 7)}`;
    const clonedDb = await getKyselyDB(dbSuffix);
    let clonedDbName: string;
    try {
      clonedDbName = (await sql<{ name: string }>`SELECT current_database() AS name`.execute(clonedDb)).rows[0].name;
    } finally {
      await clonedDb.destroy();
    }

    const dbUrl = canonicalDatabaseUrl(process.env.FRAMELEAF_TEST_POSTGRES_URL!, clonedDbName);
    const narrowPoolDb = new Kysely<DB>({
      dialect: new PostgresJSDialect({
        postgres: createPostgres({ maxConnections: 2, connection: { connectionType: 'url', url: dbUrl } }),
      }),
    });

    try {
      // Reset the StorageCore singleton so this test does not reuse mocks from earlier suites.
      StorageCore.reset();
      const { sut, ctx } = newMediumService(MetadataService, {
        database: narrowPoolDb,
        real: [AssetJobRepository, AssetRepository, DatabaseRepository, MetadataRepository, PhysicalFileRepository],
        mock: [EventRepository, LoggingRepository, StorageRepository],
      });
      ctx.getMock(StorageRepository).mkdirSync.mockReturnValue(undefined);
      ctx.getMock(StorageRepository).checkFileExists.mockImplementation((path) => Promise.resolve(existsSync(path)));

      const tempDir = await createTempWorkspace('fl195-sidecar-');
      const { user } = await ctx.newUser();
      const assetIds: string[] = [];
      for (let idx = 0; idx < 3; idx++) {
        const { asset } = await ctx.newAsset({ ownerId: user.id, originalPath: join(tempDir, `${idx}.png`) });
        await ctx.newExif({
          assetId: asset.id,
          latitude: 12,
          longitude: 12,
          lockedProperties: ['latitude', 'longitude'],
        });
        assetIds.push(asset.id);
      }

      const concurrentWrites = Promise.all(
        [assetIds[0], assetIds[0], assetIds[1], assetIds[2]].map((id) => sut.handleSidecarWrite({ id })),
      );
      let deadlockTimer: NodeJS.Timeout | undefined;
      const deadlockGuard = new Promise<never>((_, reject) => {
        deadlockTimer = setTimeout(() => reject(new Error('sidecar writes deadlocked')), 20_000);
      });

      const outcomes = await Promise.race([concurrentWrites, deadlockGuard]).finally(() => clearTimeout(deadlockTimer));
      expect(outcomes.toSorted()).toEqual([JobStatus.Skipped, JobStatus.Success, JobStatus.Success, JobStatus.Success]);
    } finally {
      await narrowPoolDb.destroy();
    }
  }, 60_000);
});

describe('partner copy sidecar writes', () => {
  it('preserves the source time zone, local time, and coordinates when a partner copy is edited', async () => {
    const { sut, ctx, mediaRoot } = await createSidecarHarness();
    const metadataRepo = ctx.get(MetadataRepository);
    const assetRepo = ctx.get(AssetRepository);

    const sourcePath = join(mediaRoot, 'IMG_7155995.png');
    await writeFile(sourcePath, newRandomImage());
    await metadataRepo.writeTags(sourcePath, { DateTimeOriginal: '2025:09:20 21:15:00' });
    await metadataRepo.writeTags(`${sourcePath}.xmp`, {
      DateTimeOriginal: '2025-09-20T15:15:00.000-06:00',
      GPSLatitude: 51.0605,
      GPSLongitude: -114.09032,
    });

    const { user: sourceOwner } = await ctx.newUser();
    const { user: recipient } = await ctx.newUser();
    await ctx.newPartner({ sharedById: sourceOwner.id, sharedWithId: recipient.id });

    const { asset: sourceAsset } = await ctx.newAsset({ ownerId: sourceOwner.id, originalPath: sourcePath });
    await ctx.newExif({ assetId: sourceAsset.id, fileSizeInByte: 1 });
    await assetRepo.upsertFile({ assetId: sourceAsset.id, type: AssetFileType.Sidecar, path: `${sourcePath}.xmp` });
    await sut.handleMetadataExtraction({ id: sourceAsset.id });

    const physicalOriginal = await ctx.get(PhysicalFileRepository).ensureOriginalPhysicalFile(sourceAsset.id);
    const copyAssetId = await ctx.get(PartnerOriginRepository).insertAssetCopy({
      sourceAssetId: sourceAsset.id,
      ownerId: recipient.id,
      rootOwnerId: sourceOwner.id,
      partnerSharedById: sourceOwner.id,
      original: { id: physicalOriginal!.id, path: physicalOriginal!.path },
    });

    await assetRepo.upsertExif({
      exif: { assetId: copyAssetId!, description: 'Cake time', lockedProperties: ['description'] },
      lockedPropertiesBehavior: 'append',
    });
    await expect(sut.handleSidecarWrite({ id: copyAssetId! })).resolves.toBe(JobStatus.Success);
    await sut.handleMetadataExtraction({ id: copyAssetId! });

    const loadTemporalAndGeo = (assetId: string) =>
      ctx.database
        .selectFrom('asset')
        .innerJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
        .select(['localDateTime', 'dateTimeOriginal', 'timeZone', 'latitude', 'longitude'])
        .where('asset.id', '=', assetId)
        .executeTakeFirstOrThrow();

    const sourceSnapshot = await loadTemporalAndGeo(sourceAsset.id);
    expect(sourceSnapshot).toMatchObject({
      localDateTime: new Date('2025-09-20T15:15:00.000Z'),
      dateTimeOriginal: new Date('2025-09-20T21:15:00.000Z'),
    });
    expect(sourceSnapshot.timeZone).not.toBeNull();

    await expect(loadTemporalAndGeo(copyAssetId!)).resolves.toEqual(sourceSnapshot);
    await expect(
      ctx.database
        .selectFrom('asset_exif')
        .select('description')
        .where('assetId', '=', copyAssetId!)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ description: 'Cake time' });
  });
});

describe('a date imported as an instant (FL-2092)', () => {
  const jasperCoords = { latitude: 52.8737, longitude: -118.0814 };

  const instantZoneCases = [
    {
      scenario: 'EXIF offset overriding exported coordinates',
      fileTags: { DateTimeOriginal: '2025:08:17 19:45:00', OffsetTimeOriginal: '-06:00' },
      exportedPlace: { latitude: 48.8566, longitude: 2.3522 },
      expectedZone: 'UTC-6',
      expectedLocalIso: '2025-08-17T19:45:00.000Z',
    },
    {
      scenario: 'exported coordinates when EXIF has no zone or GPS',
      fileTags: {},
      exportedPlace: jasperCoords,
      expectedZone: 'America/Edmonton',
      expectedLocalIso: '2025-08-17T19:45:00.000Z',
    },
    {
      scenario: 'GPS coordinates embedded in EXIF',
      fileTags: {
        GPSLatitude: jasperCoords.latitude,
        GPSLongitude: jasperCoords.longitude,
        GPSLongitudeRef: 'W',
        GPSLatitudeRef: 'N',
      },
      exportedPlace: undefined,
      expectedZone: 'America/Edmonton',
      expectedLocalIso: '2025-08-17T19:45:00.000Z',
    },
    {
      scenario: 'UTC fallback when neither offset nor coordinates exist',
      fileTags: {},
      exportedPlace: undefined,
      expectedZone: 'UTC',
      expectedLocalIso: '2025-08-18T01:45:00.000Z',
    },
  ];

  it.each(instantZoneCases)(
    'resolves imported UTC instant using $scenario and stays stable across subsequent sidecar rewrites',
    async ({ fileTags, exportedPlace, expectedZone, expectedLocalIso }) => {
      const { sut, ctx, mediaRoot } = await createSidecarHarness();
      const importedInstant = new Date('2025-08-18T01:45:00.000Z');
      const filePath = join(mediaRoot, `${randomUUID()}.png`);

      await writeFile(filePath, newRandomImage());
      if (Object.keys(fileTags).length > 0) {
        await ctx.get(MetadataRepository).writeTags(filePath, fileTags as never);
      }

      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({
        ownerId: user.id,
        originalPath: filePath,
        fileCreatedAt: importedInstant,
        localDateTime: importedInstant,
      });

      await ctx.newExif({
        assetId: asset.id,
        dateTimeOriginal: importedInstant,
        timeZone: 'UTC',
        ...exportedPlace,
        lockedProperties: [
          'dateTimeOriginal',
          'timeZone',
          ...(exportedPlace ? (['latitude', 'longitude'] as const) : []),
        ],
      });

      const loadState = () =>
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

      const expectedCore = {
        dateTimeOriginal: importedInstant,
        fileCreatedAt: importedInstant,
        localDateTime: new Date(expectedLocalIso),
        lockedProperties: ['dateTimeOriginal'],
      };

      const afterFirstCycle = await loadState();
      expect(afterFirstCycle).toMatchObject(expectedCore);
      expect(afterFirstCycle.timeZone?.replace(/\+0$/, '')).toBe(expectedZone);

      // A subsequent sidecar write and extraction must preserve the resolved local time and zone.
      await sut.handleSidecarWrite({ id: asset.id });
      await sut.handleMetadataExtraction({ id: asset.id });

      const afterSecondCycle = await loadState();
      expect(afterSecondCycle).toMatchObject(expectedCore);
      expect(afterSecondCycle.timeZone?.replace(/\+0$/, '')).toBe(expectedZone);
    },
  );

  it('leaves the altitude and direction of the file out once its pin is moved, until the pin is back', async () => {
    const { sut, ctx, mediaRoot } = await createSidecarHarness();
    const filePath = join(mediaRoot, `${randomUUID()}.png`);
    await writeFile(filePath, newRandomImage());
    const file = { latitude: 51.1784, longitude: -115.5708 };
    await ctx.get(MetadataRepository).writeTags(filePath, {
      GPSLatitude: file.latitude,
      GPSLongitude: file.longitude,
      GPSLongitudeRef: 'W',
      GPSAltitude: 1383,
      GPSImgDirection: 206,
    } as never);
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id, originalPath: filePath });
    await ctx.newExif({ assetId: asset.id, fileSizeInByte: 1 });
    const assets = ctx.get(AssetRepository);
    const read = async () => {
      await sut.handleMetadataExtraction({ id: asset.id });
      return ctx.database
        .selectFrom('asset_exif')
        .select(['latitude', 'longitude', 'altitude', 'imageDirection', 'lockedProperties'])
        .where('assetId', '=', asset.id)
        .executeTakeFirstOrThrow();
    };
    expect(await read()).toMatchObject({ altitude: 1383, imageDirection: 206 });

    // the sidecar takes the new position, and the lock goes
    const move = async (to: { latitude: number; longitude: number }) => {
      await assets.updateAllExif([asset.id], to);
      await expect(sut.handleSidecarWrite({ id: asset.id })).resolves.toBe(JobStatus.Success);
      return read();
    };
    const moved = await move({ latitude: 48.4284, longitude: -123.3656 });
    expect(moved).toMatchObject({ altitude: null, imageDirection: null, lockedProperties: null });
    expect(moved.latitude).toBeCloseTo(48.4284);
    expect(await move(file)).toMatchObject({ altitude: 1383, imageDirection: 206 });
  });

  it.each([
    ['moved', { latitude: 48.4284, longitude: -123.3656 }, false],
    ['removed', { latitude: null, longitude: null }, false],
    ['left where it is', { latitude: 51.1784, longitude: -115.5708 }, true],
    ['only described', { description: 'Lake' }, true],
  ])(
    'writes a sidecar from other software without the altitude of the old place: a photo %s (FL-2502)',
    async (_name, edit, isKept) => {
      const { sut, ctx, mediaRoot } = await createSidecarHarness();
      const filePath = join(mediaRoot, `${randomUUID()}.png`);
      await writeFile(filePath, newRandomImage());
      const sidecar = `${filePath}.xmp`;
      const metadata = ctx.get(MetadataRepository);
      await metadata.writeTags(sidecar, {
        GPSLatitude: 51.1784,
        GPSLongitude: -115.5708,
        GPSAltitude: 1383,
        GPSAltitudeRef: 'Below Sea Level',
        GPSImgDirection: 206,
        Rating: 4,
      } as never);
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id, originalPath: filePath });
      await ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Sidecar, path: sidecar });
      await ctx.newExif({ assetId: asset.id, fileSizeInByte: 1 });
      await sut.handleMetadataExtraction({ id: asset.id });
      const altitude = () =>
        ctx.database
          .selectFrom('asset_exif')
          .select(['altitude', 'imageDirection'])
          .where('assetId', '=', asset.id)
          .executeTakeFirstOrThrow();
      expect(await altitude()).toEqual({ altitude: -1383, imageDirection: 206 });

      await ctx.get(AssetRepository).updateAllExif([asset.id], edit);
      await expect(sut.handleSidecarWrite({ id: asset.id })).resolves.toBe(JobStatus.Success);

      const tags = await metadata.readTags(sidecar);
      expect(tags.Rating).toBe(4);
      const inSidecar = ['GPSAltitude', 'GPSAltitudeRef', 'GPSImgDirection'].filter((tag) => tag in tags);
      expect(inSidecar).toHaveLength(isKept ? 3 : 0);
      await sut.handleMetadataExtraction({ id: asset.id });
      expect(await altitude()).toEqual(
        isKept ? { altitude: -1383, imageDirection: 206 } : { altitude: null, imageDirection: null },
      );
    },
  );
});

describe('a photo edited while it is scanned (FL-2502)', () => {
  /** Runs one scan as the queue does; `onRead` is called after each time the file is read. */
  const scan = async (onRead: (read: number, edit: () => Promise<void>, abort: AbortController) => Promise<void>) => {
    const { sut, ctx } = createMetadataHarness();
    ctx.getMock(JobRepository).queue.mockResolvedValue();
    const { filePath } = await writeTaggedPng({ Make: 'Nikon' });
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id, originalPath: filePath });
    await ctx.newExif({ assetId: asset.id, fileSizeInByte: 1 });

    const queue = `scan_${randomUUID()}`;
    const store = new SqlQueueStore(sharedDb);
    const worker = randomUUID();
    await store.initialize([queue], worker);
    await store.enqueue([
      {
        queue,
        name: JobName.AssetExtractMetadata,
        data: { id: asset.id },
        safeToRetry: true,
        sensitive: false,
        deadlineMs: 60_000,
      },
    ]);
    const [claim] = await store.claim(queue, worker, 1);
    const abort = new AbortController();
    const runner = new JobRepository(
      {} as never,
      {} as never,
      { emit: () => sut.handleMetadataExtraction({ id: asset.id }) } as never,
      { setContext: vi.fn(), error: vi.fn(), warn: vi.fn() } as never,
      sharedDb,
    );

    const metadata = ctx.get(MetadataRepository);
    const readFileTags = metadata.readTags.bind(metadata);
    let reads = 0;
    vi.spyOn(metadata, 'readTags').mockImplementation(async (path) => {
      const tags = await readFileTags(path);
      reads++;
      const edit = () => ctx.get(AssetRepository).updateAllExif([asset.id], { description: `Edit ${reads}` });
      await onRead(reads, edit, abort);
      return tags;
    });
    await runner['execute'](claim, abort);

    const { rows: jobs } = await sql`select state, attempt, "availableAt" > now() + interval '20 seconds' as waits
      from job where id = ${claim.id}::uuid`.execute(sharedDb);
    const photo = await sharedDb
      .selectFrom('asset_exif')
      .leftJoin('asset_job_status', 'asset_job_status.assetId', 'asset_exif.assetId')
      .select(['make', 'description', 'metadataExtractedAt'])
      .where('asset_exif.assetId', '=', asset.id)
      .executeTakeFirstOrThrow();
    const failures = await sharedDb
      .selectFrom('asset_processing_failure')
      .select('step')
      .where('assetId', '=', asset.id)
      .execute();
    return { reads, job: jobs[0], photo, failures };
  };

  it('is read again at once, in the same job', async () => {
    const { reads, job, photo } = await scan(async (read, edit) => {
      if (read === 1) {
        await edit();
      }
    });

    expect(reads).toBe(2);
    expect(job).toEqual({ state: 'completed', attempt: 1, waits: expect.any(Boolean) });
    expect(photo).toEqual({ make: 'Nikon', description: 'Edit 1', metadataExtractedAt: expect.any(Date) });
  });

  it('is read in the same job when it is edited several times within half a second', async () => {
    let end = 0;
    const { job, photo } = await scan(async (_read, edit) => {
      end ||= Date.now() + 500;
      if (Date.now() < end) {
        await edit();
      }
    });

    expect(job).toMatchObject({ state: 'completed', attempt: 1 });
    expect(photo).toMatchObject({ make: 'Nikon', metadataExtractedAt: expect.any(Date) });
  });

  it('is left to the retry of the queue when it is edited during every read', async () => {
    const { reads, job, photo, failures } = await scan((_read, edit) => edit());

    expect(reads).toBe(5);
    expect(job).toEqual({ state: 'pending', attempt: 1, waits: true });
    expect(photo).toMatchObject({ make: null, description: 'Edit 5' });
    expect(photo.metadataExtractedAt ?? null).toBeNull();
    expect(failures).toEqual([]);
  });

  it('is not read again once the job was stopped', async () => {
    const { reads, photo } = await scan(async (_read, edit, abort) => {
      await edit();
      abort.abort(new Error('Stopped'));
    });

    expect(reads).toBe(1);
    expect(photo.make).toBeNull();
  });
});
