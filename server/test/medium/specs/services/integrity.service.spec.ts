import { Insertable, Kysely, sql } from 'kysely';
import { DateTime } from 'luxon';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { text } from 'node:stream/consumers';
import { StorageCore } from 'src/cores/storage.core.js';
import { NEEDS_ATTENTION_MEDIA_HEALTH_STATUSES } from 'src/dtos/media-health.dto.js';
import {
  AssetFileType,
  AssetPathType,
  AssetStatus,
  AssetVisibility,
  ChecksumAlgorithm,
  IntegrityReport,
  JobName,
  JobStatus,
  MediaHealthCategory,
  StorageFolder,
  SystemMetadataKey,
} from 'src/enum.js';
import { AssetChecksumRepository } from 'src/repositories/asset-checksum.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { FoundFileRepository } from 'src/repositories/found-file.repository.js';
import { IntegrityRepository } from 'src/repositories/integrity.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LibraryRepository } from 'src/repositories/library.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MediaHealthRepository } from 'src/repositories/media-health.repository.js';
import { PhysicalFileRepository } from 'src/repositories/physical-file.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { DB } from 'src/schema/index.js';
import { IntegrityReportTable } from 'src/schema/tables/integrity-report.table.js';
import { IntegrityService } from 'src/services/integrity.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getKyselyDB, makeStream } from 'test/utils.js';

let database: Kysely<DB>;

const createHarness = (db: Kysely<DB> = database) =>
  newMediumService(IntegrityService, {
    database: db,
    real: [
      IntegrityRepository,
      LibraryRepository,
      AssetRepository,
      ConfigRepository,
      SystemMetadataRepository,
      AssetChecksumRepository,
      PhysicalFileRepository,
      // FL-81: full runs allocate a run identifier via CryptoRepository in startCheckRun.
      CryptoRepository,
    ],
    mock: [LoggingRepository, EventRepository, StorageRepository, JobRepository],
  });

type HarnessContext = ReturnType<typeof createHarness>['ctx'];

const makeEnoentError = (): NodeJS.ErrnoException =>
  Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) as NodeJS.ErrnoException;

const computeSha1 = (data: Buffer): Buffer => createHash('sha1').update(data).digest();

const sortLex = (entries: Array<string | null>): Array<string | null> =>
  entries.toSorted((left, right) => String(left).localeCompare(String(right)));

const fetchReports = (ctx: HarnessContext, type: IntegrityReport) =>
  ctx.get(IntegrityRepository).getIntegrityReport({ limit: 100 }, type);

interface HealthFindingInput {
  assetId: string;
  category: string;
  status: string;
  severity?: string;
  evidence?: Record<string, unknown>;
  resolved?: boolean;
}

const insertHealthFinding = async ({
  assetId,
  category,
  status,
  severity = 'warning',
  evidence = {},
  resolved = false,
}: HealthFindingInput) => {
  await sql`
    INSERT INTO public.asset_health (
      "assetId",
      category,
      status,
      severity,
      "originalPath",
      "originalFileName",
      evidence,
      resolution,
      "checkedAt",
      "resolvedAt"
    )
    VALUES (
      ${assetId},
      ${category},
      ${status},
      ${severity},
      '/x',
      'x',
      ${JSON.stringify(evidence)}::text::jsonb,
      '{}',
      now(),
      ${resolved ? new Date() : null}
    )
  `.execute(database);
};

const clearHealthFindings = async () => {
  await sql`DELETE FROM public.asset_health`.execute(database);
};

const collectStreamedPaths = async (
  repository: IntegrityRepository,
  type: IntegrityReport,
): Promise<Array<string | null>> => {
  const paths: string[] = [];
  for await (const row of repository.streamIntegrityReportsByProperty('assetId', type)) {
    paths.push(row.path);
  }
  return sortLex(paths);
};

beforeAll(async () => {
  database = await getKyselyDB();
  StorageCore.setMediaLocation('/path/to/file');
});

afterAll(() => {
  StorageCore.reset();
});

describe(IntegrityService.name, () => {
  beforeEach(async () => {
    await database.deleteFrom('asset_file').execute();
    await database.deleteFrom('asset').execute();
    await database.deleteFrom('integrity_report').execute();
  });

  it('constructs the service with medium test dependencies', () => {
    const { sut } = createHarness();
    expect(sut).toBeDefined();
  });

  describe('getIntegrityReportSummary', () => {
    it('returns zero counts when no integrity findings exist', async () => {
      const { sut } = createHarness();

      await expect(sut.getIntegrityReportSummary()).resolves.toEqual({
        checksum_mismatch: 0,
        missing_file: 0,
        untracked_file: 0,
      });
    });
  });

  describe('getIntegrityReport', () => {
    it('returns an empty paginated result for a report type with no rows', async () => {
      const { sut } = createHarness();

      await expect(sut.getIntegrityReport({ type: IntegrityReport.ChecksumFail })).resolves.toEqual({
        items: [],
        nextCursor: undefined,
      });
    });

    it('attaches originalFileName for asset findings and null for untracked files (FL-737)', async () => {
      const { sut, ctx } = createHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({
        ownerId: user.id,
        originalPath: '/upload/0b/fb/0bfb.jpg',
        originalFileName: 'beach.jpg',
      });

      await ctx.get(IntegrityRepository).create([
        { type: IntegrityReport.MissingFile, path: '/upload/0b/fb/0bfb.jpg', assetId: asset.id },
        { type: IntegrityReport.UntrackedFile, path: '/upload/ab/cd/extra.jpg' },
      ]);

      await expect(sut.getIntegrityReport({ type: IntegrityReport.MissingFile })).resolves.toEqual({
        items: [expect.objectContaining({ path: '/upload/0b/fb/0bfb.jpg', originalFileName: 'beach.jpg' })],
        nextCursor: undefined,
      });

      await expect(sut.getIntegrityReport({ type: IntegrityReport.UntrackedFile })).resolves.toEqual({
        items: [expect.objectContaining({ path: '/upload/ab/cd/extra.jpg', originalFileName: null })],
        nextCursor: undefined,
      });
    });
  });

  describe('getIntegrityReportCsv', () => {
    it('streams CSV header and row for a report entry', async () => {
      const { sut, ctx } = createHarness();
      const created = await ctx.get(IntegrityRepository).create({
        type: IntegrityReport.ChecksumFail,
        path: '/path/to/file',
      });

      const csv = await text(sut.getIntegrityReportCsv(IntegrityReport.ChecksumFail));
      expect(csv).toBe(
        `id,type,assetId,fileAssetId,originalFileName,path\n${created.id},checksum_mismatch,null,null,,"/path/to/file"\n`,
      );
    });

    it('escapes and includes the asset originalFileName for both original and thumbnail rows', async () => {
      const { sut, ctx } = createHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({
        ownerId: user.id,
        originalPath: '/upload/0b/fb/0bfb.jpg',
        originalFileName: 'beach, "day 1".jpg',
      });
      const thumbId = randomUUID();
      await ctx.newAssetFile({
        id: thumbId,
        assetId: asset.id,
        type: AssetFileType.Thumbnail,
        path: '/thumbs/0bfb.webp',
      });

      await ctx.get(IntegrityRepository).create([
        { type: IntegrityReport.MissingFile, path: '/upload/0b/fb/0bfb.jpg', assetId: asset.id },
        { type: IntegrityReport.MissingFile, path: '/thumbs/0bfb.webp', fileAssetId: thumbId },
      ]);

      const lines = (await text(sut.getIntegrityReportCsv(IntegrityReport.MissingFile))).trim().split('\n');
      expect(lines[0]).toBe('id,type,assetId,fileAssetId,originalFileName,path');
      expect(lines.slice(1)).toEqual(
        expect.arrayContaining([
          expect.stringContaining(',"beach, ""day 1"".jpg","/upload/0b/fb/0bfb.jpg"'),
          expect.stringContaining(`,${thumbId},"beach, ""day 1"".jpg","/thumbs/0bfb.webp"`),
        ]),
      );
    });
  });

  describe('getIntegrityReportFile', () => {
    it('returns download metadata for a report path', async () => {
      const { sut, ctx } = createHarness();
      const created = await ctx.get(IntegrityRepository).create({
        type: IntegrityReport.ChecksumFail,
        path: '/path/to/file',
      });

      await expect(sut.getIntegrityReportFile(factory.auth(), created.id)).resolves.toEqual({
        path: '/path/to/file',
        fileName: 'file',
        contentType: 'application/octet-stream',
        cacheControl: 'private_without_cache',
      });
    });

    describe('for the account the file belongs to, or for nobody’s file, only (FL-2458)', () => {
      const arrange = async () => {
        const { sut, ctx } = createHarness();
        const [{ user: admin }, { user: other }] = [await ctx.newUser(), await ctx.newUser()];
        const download = async (user: { id: string }, report: Omit<Insertable<IntegrityReportTable>, 'id'>) => {
          const { id } = await ctx.get(IntegrityRepository).create(report);
          return sut.getIntegrityReportFile(factory.auth({ user: { id: user.id } }), id);
        };
        const untracked = (folder: StorageFolder, ownerId: string) => ({
          type: IntegrityReport.UntrackedFile,
          path: join(StorageCore.getFolderLocation(folder, ownerId), `${randomUUID()}.jpg`),
        });
        return { ctx, admin, other, download, untracked };
      };

      it.each([StorageFolder.Upload, StorageFolder.Library, StorageFolder.Thumbnails, StorageFolder.EncodedVideo])(
        'goes by the account whose folder in %s it is in',
        async (folder) => {
          const { admin, other, download, untracked } = await arrange();
          await expect(download(admin, untracked(folder, other.id))).rejects.toThrow('another account');
          await expect(download(admin, untracked(folder, admin.id))).resolves.toBeDefined();
          await expect(download(admin, untracked(folder, randomUUID()))).resolves.toBeDefined();
        },
      );

      it('goes by the folder of an account that is being deleted too', async () => {
        const { ctx, admin, download, untracked } = await arrange();
        const { user: leaving } = await ctx.newUser({ deletedAt: new Date() });
        await expect(download(admin, untracked(StorageFolder.Upload, leaving.id))).rejects.toThrow('another account');
      });

      it('goes by the account a found file is recorded as, before its folder’s', async () => {
        const { ctx, admin, other, download, untracked } = await arrange();
        const { asset } = await ctx.newAsset({ ownerId: other.id });
        for (const owner of [{ ownerId: other.id }, { assetId: asset.id }]) {
          const report = untracked(StorageFolder.Upload, admin.id);
          await ctx.get(FoundFileRepository).upsert({
            path: report.path,
            sizeInBytes: 1,
            modifiedAt: new Date(),
            outcome: 'spare',
            ...owner,
          });
          await expect(download(admin, report)).rejects.toThrow('another account');
          await expect(download(other, report)).resolves.toBeDefined();
        }
      });

      it('goes by the photo’s account for a missing or changed file', async () => {
        const { ctx, admin, other, download } = await arrange();
        const { asset } = await ctx.newAsset({ ownerId: other.id });
        const fileAssetId = randomUUID();
        await ctx.newAssetFile({
          id: fileAssetId,
          assetId: asset.id,
          type: AssetFileType.Preview,
          path: `/${randomUUID()}.jpg`,
        });
        for (const report of [
          { type: IntegrityReport.ChecksumFail, path: `/${randomUUID()}.jpg`, assetId: asset.id },
          { type: IntegrityReport.MissingFile, path: `/${randomUUID()}.jpg`, fileAssetId },
        ]) {
          await expect(download(admin, report)).rejects.toThrow('another account');
          await expect(download(other, report)).resolves.toBeDefined();
        }
      });
    });
  });

  describe('overview and media-health integration', () => {
    afterEach(async () => {
      await clearHealthFindings();
    });

    it('deduplicates assets flagged by both integrity and health checks and tallies missing RAW originals (FL-520)', async () => {
      const { sut, ctx } = createHarness();
      ctx.getMock(StorageRepository).stat.mockResolvedValue({} as never);
      const { user } = await ctx.newUser();

      const { asset: dualFlaggedRaw } = await ctx.newAsset({ ownerId: user.id, originalFileName: 'IMG_1.CR2' });
      const { asset: healthOnlyMissing } = await ctx.newAsset({ ownerId: user.id, originalFileName: 'IMG_2.JPG' });
      const { asset: damagedJpeg } = await ctx.newAsset({ ownerId: user.id, originalFileName: 'IMG_3.JPG' });

      await ctx.get(IntegrityRepository).create([
        { type: IntegrityReport.MissingFile, path: '/a', assetId: dualFlaggedRaw.id },
        { type: IntegrityReport.ChecksumFail, path: '/c', assetId: damagedJpeg.id },
        { type: IntegrityReport.UntrackedFile, path: '/stray' },
      ]);

      await insertHealthFinding({ assetId: dualFlaggedRaw.id, category: 'missing', status: 'missing' });
      await insertHealthFinding({ assetId: healthOnlyMissing.id, category: 'missing', status: 'candidate' });
      await insertHealthFinding({ assetId: damagedJpeg.id, category: 'corrupt', status: 'corrupt_confirmed' });

      await expect(sut.getIntegrityOverview()).resolves.toEqual(
        expect.objectContaining({
          missing: 2,
          damaged: 1,
          stray: 1,
          rawToMatch: 1,
          unreachable: [],
        }),
      );

      await expect(sut.getFindingAssetIds({ kind: 'missing' })).resolves.toEqual({
        assetIds: [dualFlaggedRaw.id, healthOnlyMissing.id].toSorted(),
      });
    });

    it('says how many missing files are originals, XMP files or files it can make again (FL-2458)', async () => {
      const { sut, ctx } = createHarness();
      ctx.getMock(StorageRepository).stat.mockResolvedValue({} as never);
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const { asset: withFiles } = await ctx.newAsset({ ownerId: user.id });
      const reportLostFile = async (type: AssetFileType, path: string) => {
        await ctx.newAssetFile({ assetId: withFiles.id, type, path });
        const { id } = await ctx.database
          .selectFrom('asset_file')
          .select('id')
          .where('path', '=', path)
          .executeTakeFirstOrThrow();
        await ctx.get(IntegrityRepository).create({ type: IntegrityReport.MissingFile, path, fileAssetId: id });
      };

      await ctx.get(IntegrityRepository).create({ type: IntegrityReport.MissingFile, path: '/a', assetId: asset.id });
      await insertHealthFinding({ assetId: asset.id, category: 'missing', status: 'missing' });
      await reportLostFile(AssetFileType.Sidecar, '/kinds/a.xmp');
      await reportLostFile(AssetFileType.Preview, '/kinds/preview.jpg');
      await reportLostFile(AssetFileType.Thumbnail, '/kinds/thumbnail.webp');

      await expect(sut.getIntegrityOverview()).resolves.toEqual(
        expect.objectContaining({ missing: 4, missingKinds: { originals: 1, sidecars: 1, remakeable: 2 } }),
      );
    });

    it('omits unresolved left-as-is assets across checkers while still counting new reports after prior resolution (FL-1337 W3)', async () => {
      const { sut, ctx } = createHarness();
      ctx.getMock(StorageRepository).stat.mockResolvedValue({} as never);
      const { user } = await ctx.newUser();

      const { asset: keptMissingRaw } = await ctx.newAsset({ ownerId: user.id, originalFileName: 'IMG_1.CR2' });
      const { asset: keptDamaged } = await ctx.newAsset({ ownerId: user.id, originalFileName: 'IMG_2.JPG' });
      const { asset: activeMissing } = await ctx.newAsset({ ownerId: user.id, originalFileName: 'IMG_3.JPG' });
      const { asset: activeDamaged } = await ctx.newAsset({ ownerId: user.id, originalFileName: 'IMG_4.JPG' });
      const { asset: previouslyResolved } = await ctx.newAsset({ ownerId: user.id, originalFileName: 'IMG_5.JPG' });

      await ctx.get(IntegrityRepository).create([
        { type: IntegrityReport.MissingFile, path: '/a', assetId: keptMissingRaw.id },
        { type: IntegrityReport.ChecksumFail, path: '/b', assetId: keptDamaged.id },
        { type: IntegrityReport.MissingFile, path: '/c', assetId: activeMissing.id },
        { type: IntegrityReport.ChecksumFail, path: '/d', assetId: activeDamaged.id },
        { type: IntegrityReport.ChecksumFail, path: '/e', assetId: previouslyResolved.id },
      ]);

      await insertHealthFinding({
        assetId: keptMissingRaw.id,
        category: 'missing',
        status: 'missing',
        evidence: { fixState: 'left-as-is' },
      });
      await insertHealthFinding({
        assetId: keptDamaged.id,
        category: 'corrupt',
        status: 'corrupt_confirmed',
        evidence: { fixState: 'left-as-is' },
      });
      await insertHealthFinding({
        assetId: activeMissing.id,
        category: 'missing',
        status: 'missing',
        evidence: { fixState: 'missing' },
      });
      await insertHealthFinding({
        assetId: activeDamaged.id,
        category: 'corrupt',
        status: 'corrupt_confirmed',
      });
      await insertHealthFinding({
        assetId: previouslyResolved.id,
        category: 'corrupt',
        status: 'healthy',
        evidence: { fixState: 'left-as-is' },
        resolved: true,
      });

      await expect(sut.getIntegrityOverview()).resolves.toEqual(
        expect.objectContaining({
          missing: 1,
          damaged: 2,
          rawToMatch: 0,
        }),
      );
    });

    it('keeps counting checksum failures for unsupported RAW files even when repair left them as-is (FL-1337 N2)', async () => {
      const { sut, ctx } = createHarness();
      ctx.getMock(StorageRepository).stat.mockResolvedValue({} as never);
      const { user } = await ctx.newUser();

      const { asset: unsupportedRaw } = await ctx.newAsset({ ownerId: user.id, originalFileName: 'IMG_6.CR3' });
      const { asset: keptCorruptJpeg } = await ctx.newAsset({ ownerId: user.id, originalFileName: 'IMG_7.JPG' });

      await insertHealthFinding({
        assetId: unsupportedRaw.id,
        category: 'corrupt',
        status: 'unsupported_raw',
        evidence: { fixState: 'left-as-is' },
      });
      await insertHealthFinding({
        assetId: keptCorruptJpeg.id,
        category: 'corrupt',
        status: 'corrupt_confirmed',
        evidence: { fixState: 'left-as-is' },
      });

      await ctx.get(IntegrityRepository).create([
        { type: IntegrityReport.ChecksumFail, path: '/f', assetId: unsupportedRaw.id },
        { type: IntegrityReport.ChecksumFail, path: '/g', assetId: keptCorruptJpeg.id },
      ]);

      await expect(sut.getIntegrityOverview()).resolves.toEqual(
        expect.objectContaining({
          missing: 0,
          damaged: 1,
        }),
      );
    });

    it('distinguishes initially unreadable files from files that changed on disk (FL-2105)', async () => {
      const { sut, ctx } = createHarness();
      ctx.getMock(StorageRepository).stat.mockResolvedValue({} as never);
      const { user } = await ctx.newUser();

      const baseline = await sut.getIntegrityOverview();

      const addCorruptAsset = async (reason: string, withChecksumMismatch = false) => {
        const { asset } = await ctx.newAsset({ ownerId: user.id });
        await insertHealthFinding({
          assetId: asset.id,
          category: 'corrupt',
          status: 'corrupt_confirmed',
          severity: 'critical',
          evidence: { reason },
        });
        if (withChecksumMismatch) {
          await ctx.get(IntegrityRepository).create({
            type: IntegrityReport.ChecksumFail,
            path: `/${asset.id}`,
            assetId: asset.id,
          });
        }
      };

      await addCorruptAsset('decode_failed');
      await addCorruptAsset('expected_mismatch');
      await addCorruptAsset('decode_failed', true);

      const current = await sut.getIntegrityOverview();
      expect(current.damaged - baseline.damaged).toBe(3);
      expect(current.unreadable - baseline.unreadable).toBe(1);

      const statusRows = await ctx.get(MediaHealthRepository).countByStatus({ ownerId: user.id, privacy: {} });
      expect(statusRows.filter((entry) => entry.unreadable)).toEqual([
        { category: 'corrupt', status: 'corrupt_confirmed', unreadable: true, count: 1 },
      ]);
    });

    it('counts trash-queued confirmed damage even when check could not run, excluding suspect rows (FL-1372)', async () => {
      const { sut, ctx } = createHarness();
      ctx.getMock(StorageRepository).stat.mockResolvedValue({} as never);
      const { user } = await ctx.newUser();

      const { asset: queuedForTrash } = await ctx.newAsset({ ownerId: user.id });
      const { asset: suspectOnly } = await ctx.newAsset({ ownerId: user.id });
      const baselineDamaged = (await sut.getIntegrityOverview()).damaged;

      await insertHealthFinding({
        assetId: queuedForTrash.id,
        category: 'corrupt',
        status: 'trash_queued',
        evidence: { fixState: 'couldnt-check' },
      });
      await insertHealthFinding({
        assetId: suspectOnly.id,
        category: 'corrupt',
        status: 'corrupt_suspect',
        evidence: { fixState: 'couldnt-check' },
      });

      await expect(sut.getIntegrityOverview()).resolves.toEqual(
        expect.objectContaining({ damaged: baselineDamaged + 1 }),
      );

      const { assetIds } = await sut.getFindingAssetIds({ kind: 'damaged' });
      expect(assetIds).toContain(queuedForTrash.id);
      expect(assetIds).not.toContain(suspectOnly.id);
    });

    it('excludes left-as-is assets from summary, listings, streams, folder counts, finding IDs, and health queues (FL-1347)', async () => {
      const { sut, ctx } = createHarness();
      const { user } = await ctx.newUser();
      const createOwnedAsset = async () => (await ctx.newAsset({ ownerId: user.id })).asset;

      const keptMissing = await createOwnedAsset();
      const keptDamaged = await createOwnedAsset();
      const unsupportedRaw = await createOwnedAsset();
      const activeMissing = await createOwnedAsset();
      const activeDamaged = await createOwnedAsset();
      const keptHealthOnlyMissing = await createOwnedAsset();
      const activeHealthOnlyMissing = await createOwnedAsset();

      const integrityRepo = ctx.get(IntegrityRepository);
      await integrityRepo.create([
        { type: IntegrityReport.MissingFile, path: '/drive/a', assetId: keptMissing.id },
        { type: IntegrityReport.ChecksumFail, path: '/drive/b', assetId: keptDamaged.id },
        { type: IntegrityReport.ChecksumFail, path: '/drive/c', assetId: unsupportedRaw.id },
        { type: IntegrityReport.MissingFile, path: '/drive/d', assetId: activeMissing.id },
        { type: IntegrityReport.ChecksumFail, path: '/drive/e', assetId: activeDamaged.id },
      ]);

      await insertHealthFinding({
        assetId: keptMissing.id,
        category: 'missing',
        status: 'missing',
        evidence: { fixState: 'left-as-is' },
      });
      await insertHealthFinding({
        assetId: keptDamaged.id,
        category: 'corrupt',
        status: 'corrupt_confirmed',
        evidence: { fixState: 'left-as-is' },
      });
      await insertHealthFinding({
        assetId: unsupportedRaw.id,
        category: 'corrupt',
        status: 'unsupported_raw',
        evidence: { fixState: 'left-as-is' },
      });
      await insertHealthFinding({
        assetId: activeMissing.id,
        category: 'missing',
        status: 'missing',
        evidence: { fixState: 'missing' },
      });
      await insertHealthFinding({
        assetId: keptHealthOnlyMissing.id,
        category: 'missing',
        status: 'missing',
        evidence: { fixState: 'left-as-is' },
      });
      await insertHealthFinding({
        assetId: activeHealthOnlyMissing.id,
        category: 'missing',
        status: 'missing',
        evidence: { fixState: 'cant-repair' },
      });

      await expect(sut.getIntegrityReportSummary()).resolves.toEqual({
        missing_file: 1,
        checksum_mismatch: 2,
        untracked_file: 0,
      });

      const listPaths = async (type: IntegrityReport) =>
        sortLex((await sut.getIntegrityReport({ type })).items.map((item) => item.path));

      await expect(listPaths(IntegrityReport.MissingFile)).resolves.toEqual(['/drive/d']);
      await expect(listPaths(IntegrityReport.ChecksumFail)).resolves.toEqual(['/drive/c', '/drive/e']);

      await expect(collectStreamedPaths(integrityRepo, IntegrityReport.MissingFile)).resolves.toEqual(['/drive/d']);
      await expect(collectStreamedPaths(integrityRepo, IntegrityReport.ChecksumFail)).resolves.toEqual([
        '/drive/c',
        '/drive/e',
      ]);

      await expect(integrityRepo.countMissingUnder(['/drive/'])).resolves.toEqual([1]);

      await expect(sut.getFindingAssetIds({ kind: 'missing' })).resolves.toEqual({
        assetIds: sortLex([activeMissing.id, activeHealthOnlyMissing.id]),
      });
      await expect(sut.getFindingAssetIds({ kind: 'damaged' })).resolves.toEqual({
        assetIds: sortLex([unsupportedRaw.id, activeDamaged.id]),
      });

      const healthRepo = new MediaHealthRepository(database);
      const queryNeedsAttention = async (category: MediaHealthCategory) => {
        const filter = { category, statuses: NEEDS_ATTENTION_MEDIA_HEALTH_STATUSES };
        const rows = await healthRepo.list({ ...filter, size: 10 });
        return {
          listed: sortLex(rows.map((row) => row.assetId)),
          total: await healthRepo.count(filter),
        };
      };

      await expect(queryNeedsAttention(MediaHealthCategory.Missing)).resolves.toEqual({
        listed: sortLex([activeMissing.id, activeHealthOnlyMissing.id]),
        total: 2,
      });
      await expect(queryNeedsAttention(MediaHealthCategory.Corrupt)).resolves.toEqual({
        listed: [unsupportedRaw.id],
        total: 1,
      });
    });
  });

  describe('deleteIntegrityReport', () => {
    it('trashes the referenced asset, emits AssetTrashAll, and removes the report row', async () => {
      const { sut, ctx } = createHarness();
      const eventMock = ctx.getMock(EventRepository);
      eventMock.emit.mockResolvedValue(undefined);

      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const report = await ctx.get(IntegrityRepository).create({
        type: IntegrityReport.ChecksumFail,
        path: '/path/to/file',
        assetId: asset.id,
      });

      await sut.deleteIntegrityReport(user.id, report.id);

      await expect(ctx.get(AssetRepository).getById(asset.id)).resolves.toEqual(
        expect.objectContaining({ status: 'trashed' }),
      );
      expect(eventMock.emit).toHaveBeenCalledWith('AssetTrashAll', {
        assetIds: [asset.id],
        userId: user.id,
      });
      await expect(sut.getIntegrityReport({ type: IntegrityReport.ChecksumFail })).resolves.toEqual({
        items: [],
        nextCursor: undefined,
      });
    });

    it('removes a referenced asset_file entry when fileAssetId is set', async () => {
      const { sut, ctx } = createHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const fileAssetId = randomUUID();

      await ctx.newAssetFile({
        id: fileAssetId,
        assetId: asset.id,
        type: AssetFileType.Thumbnail,
        path: '/path/to/file',
      });
      const report = await ctx.get(IntegrityRepository).create({
        type: IntegrityReport.ChecksumFail,
        path: '/path/to/file',
        fileAssetId,
      });

      await sut.deleteIntegrityReport('userId', report.id);

      await expect(ctx.get(AssetRepository).getForThumbnail(asset.id, AssetFileType.Thumbnail, false)).resolves.toEqual(
        expect.objectContaining({ path: null }),
      );
    });

    it('unlinks an unreferenced file directly from storage', async () => {
      const { sut, ctx } = createHarness();
      const storageMock = ctx.getMock(StorageRepository);
      storageMock.unlink.mockResolvedValue(undefined);

      const { user } = await ctx.newUser();
      const report = await ctx.get(IntegrityRepository).create({
        type: IntegrityReport.ChecksumFail,
        path: '/path/to/file',
      });

      await sut.deleteIntegrityReport(user.id, report.id);

      expect(storageMock.unlink).toHaveBeenCalledWith('/path/to/file');
    });

    it('refuses to unlink a file referenced by video_moment_frame when an untracked report is stale', async () => {
      const { sut, ctx } = createHarness();
      const storageMock = ctx.getMock(StorageRepository);
      storageMock.unlink.mockResolvedValue(undefined);

      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const momentPath = `/thumbs/${user.id}/${asset.id}_moment_abc_0.jpeg`;

      await ctx.database
        .insertInto('video_moment_frame')
        .values({
          assetId: asset.id,
          frameIndex: 0,
          timestampMs: 1000,
          path: momentPath,
          score: 1,
          rank: 1,
        })
        .execute();

      const report = await ctx.get(IntegrityRepository).create({
        type: IntegrityReport.UntrackedFile,
        path: momentPath,
      });

      await sut.deleteIntegrityReport(user.id, report.id);

      expect(storageMock.unlink).not.toHaveBeenCalled();
    });
  });

  describe('pictures of imported videos and their creators (FL-2458)', () => {
    /** The paths of a creator's two pictures and a video's cover and captions, as an import keeps them. */
    const imported = async (ctx: HarnessContext) => {
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const folder = `${StorageCore.getBaseFolder(StorageFolder.Thumbnails)}/${user.id}/media-creators`;
      const cover = `${folder}/posters/${asset.id}.jpeg`;
      const caption = `${folder}/captions/${asset.id}-${randomUUID()}.vtt`;
      const [avatarPath, bannerPath] = [`${folder}/${randomUUID()}/avatar.jpg`, `${folder}/${randomUUID()}/banner.png`];
      await ctx.database
        .insertInto('media_creator')
        .values({
          ownerId: user.id,
          provider: 'youtube',
          creatorId: randomUUID(),
          name: 'Mara Ellis',
          avatarPath,
          bannerPath,
        })
        .execute();
      await ctx.database
        .insertInto('asset_source')
        .values({
          assetId: asset.id,
          captureId: randomUUID(),
          pageUrl: 'https://www.youtube.com/watch?v=frame',
          title: 'Raising the frame',
          capturedAt: new Date(),
          posterPath: cover,
          captions: sql`${[{ language: 'en', automatic: false, path: caption }]}::jsonb`,
        })
        .execute();
      return {
        cover,
        paths: [avatarPath, bannerPath, cover, caption],
        stray: `${folder}/posters/${randomUUID()}.jpeg`,
      };
    };

    it('are known to both checks, and a file nothing uses beside them is not', async () => {
      const { ctx } = createHarness();
      const { paths, stray } = await imported(ctx);

      const integrity = await ctx.get(IntegrityRepository).getTrackedPaths([...paths, stray]);
      const health = await new MediaHealthRepository(ctx.database).getTrackedPaths([...paths, stray]);

      expect(sortLex(integrity.map(({ path }) => path))).toEqual(sortLex(paths));
      expect(sortLex([...health])).toEqual(sortLex(paths));
    });

    it('are never deleted while they are used', async () => {
      const { ctx } = createHarness();
      const { paths, stray } = await imported(ctx);
      const unlink = vi.fn().mockResolvedValue(undefined);
      const physical = ctx.get(PhysicalFileRepository);

      for (const path of paths) {
        await expect(physical.deleteUnreferencedPath(path, unlink)).resolves.toEqual({ deleted: false, references: 1 });
      }
      expect(unlink).not.toHaveBeenCalled();
      await expect(physical.deleteUnreferencedPath(stray, unlink)).resolves.toEqual({ deleted: true, references: 0 });
    });

    // its name, a photo's id and `.jpeg`, is also that of a face picture, which a whole list may remove
    it('a cover in use stays when the whole list of untracked files is deleted', async () => {
      const { sut, ctx } = createHarness();
      const storageMock = ctx.getMock(StorageRepository);
      storageMock.unlink.mockResolvedValue(undefined);
      const { cover, stray } = await imported(ctx);
      const reports = [];
      for (const path of [cover, stray]) {
        const { id } = await ctx.get(IntegrityRepository).create({ type: IntegrityReport.UntrackedFile, path });
        reports.push({ id, path, assetId: null, fileAssetId: null });
      }

      await sut.handleDeleteIntegrityReports({ reports: reports as never });

      expect(storageMock.unlink).toHaveBeenCalledExactlyOnceWith(stray);
    });
  });

  describe('handleUntrackedFilesQueueAll', () => {
    it('completes successfully when scanning walked batches', async () => {
      const { sut, ctx } = createHarness();
      const storageMock = ctx.getMock(StorageRepository);
      const jobMock = ctx.getMock(JobRepository);

      jobMock.queue.mockResolvedValue(undefined);
      storageMock.walk.mockImplementation(() => makeStream([['/path/to/file', '/path/to/file2'], ['/path/to/batch2']]));

      await expect(sut.handleUntrackedFilesQueueAll({ refreshOnly: false })).resolves.toBe(JobStatus.Success);
    });

    it('enqueues untracked-file scan jobs with runId for both asset and asset_file walks', async () => {
      const { sut, ctx } = createHarness();
      const storageMock = ctx.getMock(StorageRepository);
      const jobMock = ctx.getMock(JobRepository);

      jobMock.queue.mockResolvedValue(undefined);
      storageMock.walk
        .mockReturnValueOnce(makeStream([['/path/to/file', '/path/to/file2'], ['/path/to/batch2']]))
        .mockReturnValueOnce(makeStream([['/path/to/file3', '/path/to/file4'], ['/path/to/batch4']]));

      await sut.handleUntrackedFilesQueueAll({ refreshOnly: false });

      expect(jobMock.queue).toHaveBeenCalledTimes(4);
      expect(jobMock.queue).toHaveBeenCalledWith({
        name: JobName.IntegrityUntrackedFiles,
        data: {
          type: 'asset',
          // FL-81: each batch carries its runId so the final batch updates the last-run timestamp.
          runId: expect.any(String),
          paths: expect.arrayContaining(['/path/to/file']),
        },
      });
      expect(jobMock.queue).toHaveBeenCalledWith({
        name: JobName.IntegrityUntrackedFiles,
        data: {
          type: 'asset_file',
          // FL-81: each batch carries its runId so the final batch updates the last-run timestamp.
          runId: expect.any(String),
          paths: expect.arrayContaining(['/path/to/file3']),
        },
      });
    });

    it('enqueues refresh jobs for existing untracked reports when refreshOnly is enabled', async () => {
      const { sut, ctx } = createHarness();
      const storageMock = ctx.getMock(StorageRepository);
      const jobMock = ctx.getMock(JobRepository);

      jobMock.queue.mockResolvedValue(undefined);
      storageMock.walk.mockImplementation(() => makeStream([['/path/to/file', '/path/to/file2'], ['/path/to/batch2']]));

      const report = await ctx.get(IntegrityRepository).create({
        type: IntegrityReport.UntrackedFile,
        path: '/path/to/file',
      });

      await sut.handleUntrackedFilesQueueAll({ refreshOnly: true });

      expect(jobMock.queue).toHaveBeenCalledTimes(1);
      expect(jobMock.queue).toHaveBeenCalledWith({
        name: JobName.IntegrityUntrackedFilesRefresh,
        data: {
          items: expect.arrayContaining([{ path: '/path/to/file', reportId: report.id }]),
        },
      });
    });
  });

  describe('handleUntrackedFiles', () => {
    it('flags untracked paths during an asset scan while ignoring tracked originals and encoded videos', async () => {
      const { sut, ctx } = createHarness();
      // FL-1532: no secondary classification occurs here; each untracked path becomes a finding.
      ctx.getMock(EventRepository).emit.mockResolvedValue(undefined);

      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id, originalPath: '/path/to/file1' });
      await ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.EncodedVideo, path: '/path/to/file2' });

      await sut.handleUntrackedFiles({
        type: 'asset',
        paths: ['/path/to/file1', '/path/to/file2', '/path/to/untracked'],
      });

      await expect(fetchReports(ctx, IntegrityReport.UntrackedFile)).resolves.toEqual({
        items: [expect.objectContaining({ path: '/path/to/untracked' })],
        nextCursor: undefined,
      });
    });

    it('treats tracked sidecar asset_file rows as known during an asset walk', async () => {
      const { sut, ctx } = createHarness();
      ctx.getMock(EventRepository).emit.mockResolvedValue(undefined);

      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id, originalPath: '/upload/photo.jpg' });
      await ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Sidecar, path: '/upload/photo.xmp' });

      await sut.handleUntrackedFiles({
        type: 'asset',
        paths: ['/upload/photo.jpg', '/upload/photo.xmp', '/upload/untracked.jpg'],
      });

      await expect(fetchReports(ctx, IntegrityReport.UntrackedFile)).resolves.toEqual({
        items: [expect.objectContaining({ path: '/upload/untracked.jpg' })],
        nextCursor: undefined,
      });
    });

    it('treats video_moment_frame paths as tracked during an asset_file walk', async () => {
      const { sut, ctx } = createHarness();
      ctx.getMock(EventRepository).emit.mockResolvedValue(undefined);

      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const momentPath = `/thumbs/${user.id}/${asset.id}_moment_abc_0.jpeg`;

      await ctx.database
        .insertInto('video_moment_frame')
        .values({
          assetId: asset.id,
          frameIndex: 0,
          timestampMs: 1000,
          path: momentPath,
          score: 1,
          rank: 1,
        })
        .execute();

      await sut.handleUntrackedFiles({
        type: 'asset_file',
        paths: [momentPath, '/thumbs/untracked.jpeg'],
      });

      await expect(fetchReports(ctx, IntegrityReport.UntrackedFile)).resolves.toEqual({
        items: [expect.objectContaining({ path: '/thumbs/untracked.jpeg' })],
        nextCursor: undefined,
      });
    });

    it('treats user profile image paths from shared references as tracked', async () => {
      const { sut, ctx } = createHarness();
      ctx.getMock(EventRepository).emit.mockResolvedValue(undefined);

      const { user } = await ctx.newUser();
      const avatarPath = `/profile/${user.id}/avatar.jpg`;
      await ctx.database.updateTable('user').set({ profileImagePath: avatarPath }).where('id', '=', user.id).execute();

      await sut.handleUntrackedFiles({
        type: 'asset_file',
        paths: [avatarPath, '/profile/untracked.jpg'],
      });

      await expect(fetchReports(ctx, IntegrityReport.UntrackedFile)).resolves.toEqual({
        items: [expect.objectContaining({ path: '/profile/untracked.jpg' })],
        nextCursor: undefined,
      });
    });

    it('ignores old, new, and staged .moving paths recorded in move_history', async () => {
      const { sut, ctx } = createHarness();
      ctx.getMock(EventRepository).emit.mockResolvedValue(undefined);

      const [moveRow] = await ctx.database
        .insertInto('move_history')
        .values({
          entityId: randomUUID(),
          pathType: AssetPathType.Original,
          oldPath: '/upload/a/old.jpg',
          newPath: '/library/a/new.jpg',
        })
        .returning('id')
        .execute();

      try {
        const stagedPath = `/library/a/new.jpg.${moveRow.id}.moving`;

        await sut.handleUntrackedFiles({
          type: 'asset',
          paths: ['/upload/a/old.jpg', '/library/a/new.jpg', stagedPath, '/library/a/untracked.jpg'],
        });

        await expect(fetchReports(ctx, IntegrityReport.UntrackedFile)).resolves.toEqual({
          items: [expect.objectContaining({ path: '/library/a/untracked.jpg' })],
          nextCursor: undefined,
        });
      } finally {
        await ctx.database.deleteFrom('move_history').where('id', '=', moveRow.id).execute();
      }
    });

    it('queries 10,000 paths for develop revisions and in-flight moves without hitting parameter limits', async () => {
      const { ctx } = createHarness();
      const batchPaths = Array.from({ length: 10_000 }, (_, idx) => `/thumbs/batch/${idx}.jpeg`);
      const integrityRepo = ctx.get(IntegrityRepository);

      await expect(integrityRepo.getDevelopRevisionPathsByPaths(batchPaths)).resolves.toEqual([]);
      await expect(integrityRepo.getInFlightPathsByPaths(batchPaths)).resolves.toEqual([]);
    });

    it('flags untracked paths during an asset_file scan while ignoring tracked thumbnails', async () => {
      const { sut, ctx } = createHarness();
      ctx.getMock(EventRepository).emit.mockResolvedValue(undefined);

      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Thumbnail, path: '/path/to/file1' });

      await sut.handleUntrackedFiles({
        type: 'asset_file',
        paths: ['/path/to/file1', '/path/to/untracked'],
      });

      await expect(fetchReports(ctx, IntegrityReport.UntrackedFile)).resolves.toEqual({
        items: [expect.objectContaining({ path: '/path/to/untracked' })],
        nextCursor: undefined,
      });
    });
  });

  describe('handleUntrackedRefresh', () => {
    it('succeeds on an empty item batch', async () => {
      const { sut } = createHarness();
      await expect(sut.handleUntrackedRefresh({ items: [] })).resolves.toBe(JobStatus.Success);
    });

    it('removes untracked reports when files disappear on disk and retains existing ones', async () => {
      const { sut, ctx } = createHarness();
      const integrityRepo = ctx.get(IntegrityRepository);
      const storageMock = ctx.getMock(StorageRepository);

      const vanished = await integrityRepo.create({
        type: IntegrityReport.UntrackedFile,
        path: '/path/to/missing1',
      });
      const stillPresent = await integrityRepo.create({
        type: IntegrityReport.UntrackedFile,
        path: '/path/to/existing',
      });

      storageMock.stat.mockRejectedValueOnce(makeEnoentError()).mockResolvedValueOnce({} as never);

      await sut.handleUntrackedRefresh({
        items: [
          { reportId: vanished.id, path: vanished.path },
          { reportId: stillPresent.id, path: stillPresent.path },
        ],
      });

      await expect(fetchReports(ctx, IntegrityReport.UntrackedFile)).resolves.toEqual({
        items: [expect.objectContaining({ path: '/path/to/existing' })],
        nextCursor: undefined,
      });
    });
  });

  describe('handleMissingFilesQueueAll', () => {
    it('succeeds when there are no assets to check', async () => {
      const { sut } = createHarness();
      await expect(sut.handleMissingFilesQueueAll()).resolves.toBe(JobStatus.Success);
    });

    it('enqueues missing-file scan jobs with runId and existing report links', async () => {
      const { sut, ctx } = createHarness();
      const jobMock = ctx.getMock(JobRepository);
      jobMock.queue.mockResolvedValue(undefined);

      const { user } = await ctx.newUser();
      const { asset: firstAsset } = await ctx.newAsset({ ownerId: user.id, originalPath: '/path/to/file1' });
      const { asset: secondAsset } = await ctx.newAsset({ ownerId: user.id, originalPath: '/path/to/file2' });

      const existingReport = await ctx.get(IntegrityRepository).create({
        type: IntegrityReport.MissingFile,
        path: '/path/to/file2',
        assetId: secondAsset.id,
      });

      await sut.handleMissingFilesQueueAll({ refreshOnly: false });

      expect(jobMock.queue).toHaveBeenCalledWith({
        name: JobName.IntegrityMissingFiles,
        data: {
          runId: expect.any(String),
          items: expect.arrayContaining([
            { path: '/path/to/file1', assetId: firstAsset.id, fileAssetId: null, reportId: null },
            { path: '/path/to/file2', assetId: secondAsset.id, fileAssetId: null, reportId: existingReport.id },
          ]),
        },
      });
      expect(jobMock.queue).not.toHaveBeenCalledWith(
        expect.objectContaining({ name: JobName.IntegrityMissingFilesRefresh }),
      );
    });

    it('enqueues missing-file refresh jobs exclusively when refreshOnly is true', async () => {
      const { sut, ctx } = createHarness();
      const jobMock = ctx.getMock(JobRepository);
      jobMock.queue.mockResolvedValue(undefined);

      const report = await ctx.get(IntegrityRepository).create({
        type: IntegrityReport.MissingFile,
        path: '/path/to/file1',
      });

      await sut.handleMissingFilesQueueAll({ refreshOnly: true });

      expect(jobMock.queue).toHaveBeenCalledWith({
        name: JobName.IntegrityMissingFilesRefresh,
        data: {
          items: expect.arrayContaining([{ reportId: report.id, path: '/path/to/file1' }]),
        },
      });
      expect(jobMock.queue).not.toHaveBeenCalledWith(expect.objectContaining({ name: JobName.IntegrityMissingFiles }));
    });
  });

  describe('handleMissingFiles', () => {
    it('succeeds on an empty item batch', async () => {
      const { sut } = createHarness();
      await expect(sut.handleMissingFiles({ items: [] })).resolves.toBe(JobStatus.Success);
    });

    it('records missing files and clears reports for files that are now present', async () => {
      const { sut, ctx } = createHarness();
      const integrityRepo = ctx.get(IntegrityRepository);
      const storageMock = ctx.getMock(StorageRepository);

      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id, originalPath: '/path/to/file1' });

      const restoredReport = await integrityRepo.create({
        type: IntegrityReport.MissingFile,
        path: '/path/to/restored',
        assetId: asset.id,
      });

      storageMock.stat
        .mockResolvedValueOnce({} as never)
        .mockRejectedValueOnce(makeEnoentError())
        .mockResolvedValueOnce({} as never);

      await sut.handleMissingFiles({
        items: [
          { path: '/path/to/existing', assetId: asset.id, fileAssetId: null, reportId: null },
          { path: '/path/to/missing', assetId: asset.id, fileAssetId: null, reportId: null },
          { path: '/path/to/restored', assetId: asset.id, fileAssetId: null, reportId: restoredReport.id },
        ],
      });

      await expect(fetchReports(ctx, IntegrityReport.MissingFile)).resolves.toEqual({
        items: [expect.objectContaining({ path: '/path/to/missing' })],
        nextCursor: undefined,
      });
    });

    it('deduplicates repeated paths within a batch using the final entry (FL-1488)', async () => {
      const { sut, ctx } = createHarness();
      const storageMock = ctx.getMock(StorageRepository);
      ctx.getMock(JobRepository).queueAll.mockResolvedValue(undefined);

      const { user } = await ctx.newUser();
      const { asset: firstAsset } = await ctx.newAsset({ ownerId: user.id, originalPath: '/path/to/shared-1488' });
      const { asset: secondAsset } = await ctx.newAsset({ ownerId: user.id, originalPath: '/path/to/other-1488' });

      storageMock.stat.mockRejectedValue(makeEnoentError());

      await expect(
        sut.handleMissingFiles({
          items: [
            { path: '/path/to/shared-1488', assetId: firstAsset.id, fileAssetId: null, reportId: null },
            { path: '/path/to/other-1488', assetId: secondAsset.id, fileAssetId: null, reportId: null },
            { path: '/path/to/shared-1488', assetId: secondAsset.id, fileAssetId: null, reportId: null },
          ],
        }),
      ).resolves.toBe(JobStatus.Success);

      const { items } = await fetchReports(ctx, IntegrityReport.MissingFile);
      const matched = items
        .filter((entry) => entry.path.endsWith('-1488'))
        .map(({ path, assetId }) => ({ path, assetId }))
        .toSorted((left, right) => left.path.localeCompare(right.path));

      expect(matched).toEqual([
        { path: '/path/to/other-1488', assetId: secondAsset.id },
        { path: '/path/to/shared-1488', assetId: secondAsset.id },
      ]);
    });
  });

  describe('photos a check reports go to the fix (FL-2458)', () => {
    const arrange = async () => {
      const { sut, ctx } = createHarness();
      const { user } = await ctx.newUser();
      const jobMock = ctx.getMock(JobRepository);
      jobMock.queueAll.mockResolvedValue(undefined);
      const storageMock = ctx.getMock(StorageRepository);
      const unreachable: string[] = [];
      // every file is gone, and a drive's own mark is there unless it is unplugged
      storageMock.stat.mockImplementation((path) =>
        path.endsWith('/.frameleaf') && !unreachable.some((folder) => path.startsWith(folder))
          ? Promise.resolve({} as never)
          : Promise.reject(makeEnoentError()),
      );
      const photo = async (dto: object = {}) => {
        const originalPath = join(StorageCore.getBaseFolder(StorageFolder.Upload), `${randomUUID()}.jpg`);
        const { asset } = await ctx.newAsset({ ownerId: user.id, originalPath, ...dto });
        return asset;
      };
      const checkMissing = (...assets: { id: string; originalPath: string }[]) =>
        sut.handleMissingFiles({
          items: assets.map(({ id, originalPath }) => ({
            path: originalPath,
            assetId: id,
            fileAssetId: null,
            reportId: null,
          })),
        });
      const fixes = () => jobMock.queueAll.mock.calls.flatMap(([jobs]) => jobs);
      return { sut, ctx, user, photo, checkMissing, fixes, jobMock, storageMock, unreachable };
    };
    const fixOf = ({ id }: { id: string }) => ({ name: JobName.MediaHealthFixAsset, data: { id, from: 'check' } });

    afterEach(clearHealthFindings);

    it('hands over a missing original once: also one reported before, not one with a finding', async () => {
      const { ctx, photo, checkMissing, fixes, jobMock } = await arrange();
      const [fresh, reported, known, dismissed] = [await photo(), await photo(), await photo(), await photo()];
      await ctx.get(IntegrityRepository).create({
        type: IntegrityReport.MissingFile,
        path: reported.originalPath,
        assetId: reported.id,
      });
      await insertHealthFinding({ assetId: known.id, category: 'missing', status: 'missing' });
      await insertHealthFinding({ assetId: dismissed.id, category: 'missing', status: 'missing' });
      await sql`UPDATE asset_health SET "dismissedAt" = now() WHERE "assetId" = ${dismissed.id}`.execute(database);

      await checkMissing(fresh, reported, known, dismissed);

      expect(fixes()).toHaveLength(2);
      expect(fixes()).toEqual(expect.arrayContaining([fixOf(fresh), fixOf(reported)]));
      jobMock.queueAll.mockClear();
      await insertHealthFinding({ assetId: fresh.id, category: 'missing', status: 'missing' });
      await insertHealthFinding({ assetId: reported.id, category: 'missing', status: 'missing' });
      await checkMissing(fresh, reported, known, dismissed);
      expect(jobMock.queueAll).not.toHaveBeenCalled();
    });

    it('leaves out Locked, deleted and external photos, and files that are not an original', async () => {
      const { sut, ctx, user, photo, checkMissing, fixes } = await arrange();
      const library = await ctx
        .get(LibraryRepository)
        .create({ ownerId: user.id, name: 'external', importPaths: [], exclusionPatterns: [] });
      const preview = randomUUID();
      const path = `/${preview}.jpg`;
      await ctx.newAssetFile({ id: preview, assetId: (await photo()).id, type: AssetFileType.Preview, path });
      await checkMissing(
        await photo({ visibility: AssetVisibility.Locked }),
        await photo({ deletedAt: new Date(), status: AssetStatus.Trashed }),
        await photo({ libraryId: library.id, isExternal: true }),
      );
      await sut.handleMissingFiles({ items: [{ path, assetId: null, fileAssetId: preview, reportId: null }] });
      expect(fixes()).toEqual([]);
    });

    it('hands over nothing on a drive that is not there', async () => {
      const { photo, checkMissing, fixes, unreachable } = await arrange();
      unreachable.push(StorageCore.getBaseFolder(StorageFolder.Upload));
      const there = await photo({
        originalPath: join(StorageCore.getBaseFolder(StorageFolder.Library), `${randomUUID()}.jpg`),
      });
      await checkMissing(await photo(), there);
      expect(fixes()).toEqual([fixOf(there)]);
    });

    it('hands over nothing while putting found files back is switched off', async () => {
      const { sut, photo, checkMissing, fixes } = await arrange();
      Object.assign(sut, { getConfig: () => Promise.resolve({ libraryCare: { putBackFoundFiles: false } }) });
      await checkMissing(await photo());
      expect(fixes()).toEqual([]);
    });

    it('hands over every reported photo with changed contents after a checksum check, a page at a time', async () => {
      const { sut, ctx, user, photo, fixes, jobMock, storageMock } = await arrange();
      storageMock.createPlainReadStream.mockImplementation(() => Readable.from('garbage data'));
      const changed = await photo({ checksum: computeSha1(Buffer.from('its contents')) });
      // reported by an older version, and more than one page of them
      const { rows } = await sql<{ id: string; originalPath: string }>`
        INSERT INTO asset ("ownerId", "originalPath", "originalFileName", checksum, "checksumAlgorithm", type,
          "fileCreatedAt", "fileModifiedAt", "localDateTime")
        SELECT ${user.id}::uuid, ${StorageCore.getBaseFolder(StorageFolder.Upload)} || '/' || gen_random_uuid(), 'a.jpg',
          uuid_send(gen_random_uuid()), 'sha1-path', 'IMAGE', now(), now(), now() FROM generate_series(1, 1100)
        RETURNING id, "originalPath"`.execute(database);
      await ctx.get(IntegrityRepository).create(
        rows.map(({ id, originalPath }) => ({
          type: IntegrityReport.ChecksumFail,
          path: originalPath,
          assetId: id,
        })),
      );
      await sut.handleChecksumFiles({});
      expect(jobMock.queueAll).toHaveBeenCalledTimes(2);
      const ids = new Set(fixes().map((job) => (job as { data: { id: string } }).data.id));
      expect(ids).toEqual(new Set([changed.id, ...rows.map(({ id }) => id)]));
    });
  });

  describe('handleMissingRefresh', () => {
    it('succeeds on an empty item batch', async () => {
      const { sut } = createHarness();
      await expect(sut.handleMissingRefresh({ items: [] })).resolves.toBe(JobStatus.Success);
    });

    it('deletes missing-file reports once the path can be stated again', async () => {
      const { sut, ctx } = createHarness();
      const integrityRepo = ctx.get(IntegrityRepository);
      const storageMock = ctx.getMock(StorageRepository);

      const restoredReport = await integrityRepo.create({
        type: IntegrityReport.MissingFile,
        path: '/path/to/restored',
      });

      storageMock.stat
        .mockResolvedValueOnce({} as never)
        .mockRejectedValueOnce(makeEnoentError())
        .mockResolvedValueOnce({} as never);

      await sut.handleMissingRefresh({
        items: [
          { path: '/path/to/existing', reportId: null },
          { path: '/path/to/missing', reportId: null },
          { path: '/path/to/restored', reportId: restoredReport.id },
        ],
      });

      await expect(fetchReports(ctx, IntegrityReport.MissingFile)).resolves.toEqual({
        items: [],
        nextCursor: undefined,
      });
    });
  });

  describe('handleChecksumFiles', () => {
    it('succeeds when there are no assets to verify', async () => {
      const { sut } = createHarness();
      await expect(sut.handleChecksumFiles({ refreshOnly: false })).resolves.toBe(JobStatus.Success);
    });

    it('enqueues checksum refresh jobs with hex digest and algorithm when refreshOnly is true', async () => {
      const { sut, ctx } = createHarness();
      const jobMock = ctx.getMock(JobRepository);
      jobMock.queue.mockResolvedValue(undefined);

      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({
        ownerId: user.id,
        originalPath: '/path/to/file1',
        checksum: Buffer.from('a'),
      });
      const report = await ctx.get(IntegrityRepository).create({
        type: IntegrityReport.ChecksumFail,
        path: '/path/to/file1',
        assetId: asset.id,
      });

      await sut.handleChecksumFiles({ refreshOnly: true });

      expect(jobMock.queue).toHaveBeenCalledWith({
        name: JobName.IntegrityChecksumFilesRefresh,
        data: {
          items: [
            {
              reportId: report.id,
              path: '/path/to/file1',
              checksum: '61',
              checksumAlgorithm: ChecksumAlgorithm.sha1File,
            },
          ],
        },
      });
    });

    it('creates reports for mismatched checksums and removes reports for files that now match', async () => {
      const { sut, ctx } = createHarness();
      const storageMock = ctx.getMock(StorageRepository);
      ctx.getMock(JobRepository).queue.mockResolvedValue(undefined);
      ctx.getMock(JobRepository).queueAll.mockResolvedValue(undefined);

      const { user } = await ctx.newUser();
      const { asset: mismatchedAsset } = await ctx.newAsset({
        ownerId: user.id,
        originalPath: '/path/to/file1',
        checksum: Buffer.from('mismatched'),
      });

      const validPayloadA = Buffer.from('test content');
      await ctx.newAsset({
        ownerId: user.id,
        originalPath: '/path/to/file2',
        checksum: computeSha1(validPayloadA),
      });

      const validPayloadB = Buffer.from('test content 2');
      const { asset: repairedAsset } = await ctx.newAsset({
        ownerId: user.id,
        originalPath: '/path/to/file3',
        checksum: computeSha1(validPayloadB),
      });

      await ctx.get(IntegrityRepository).create({
        type: IntegrityReport.ChecksumFail,
        path: '/path/to/file3',
        assetId: repairedAsset.id,
      });

      const streamByPath: Record<string, Buffer | string> = {
        '/path/to/file2': validPayloadA,
        '/path/to/file3': validPayloadB,
      };
      storageMock.createPlainReadStream.mockImplementation((filePath) =>
        Readable.from(streamByPath[filePath] ?? 'garbage data'),
      );

      await sut.handleChecksumFiles({ refreshOnly: false });

      await expect(fetchReports(ctx, IntegrityReport.ChecksumFail)).resolves.toEqual({
        items: [expect.objectContaining({ assetId: mismatchedAsset.id, path: '/path/to/file1' })],
        nextCursor: undefined,
      });
    });

    it('skips files that throw ENOENT when opening read streams', async () => {
      const { sut, ctx } = createHarness();
      const storageMock = ctx.getMock(StorageRepository);
      ctx.getMock(JobRepository).queue.mockResolvedValue(undefined);

      const { user } = await ctx.newUser();
      await ctx.newAsset({ ownerId: user.id, originalPath: '/path/to/file1', checksum: Buffer.from('a') });

      const enoent = makeEnoentError();
      storageMock.createPlainReadStream.mockImplementation(() => {
        throw enoent;
      });

      await sut.handleChecksumFiles({ refreshOnly: false });

      await expect(fetchReports(ctx, IntegrityReport.ChecksumFail)).resolves.toEqual({
        items: [],
        nextCursor: undefined,
      });
    });

    it('skips external library assets during checksum scans', async () => {
      const { sut, ctx } = createHarness();
      ctx.getMock(JobRepository).queue.mockResolvedValue(undefined);

      const { user } = await ctx.newUser();
      await ctx.newAsset({ ownerId: user.id, isExternal: true });

      await sut.handleChecksumFiles({ refreshOnly: false });

      await expect(fetchReports(ctx, IntegrityReport.ChecksumFail)).resolves.toEqual({
        items: [],
        nextCursor: undefined,
      });
    });

    it('resumes checksum verification from the stored checkpoint timestamp', async () => {
      const { sut, ctx } = createHarness();
      ctx.getMock(JobRepository).queue.mockResolvedValue(undefined);

      const { user } = await ctx.newUser();
      await ctx.newAsset({
        ownerId: user.id,
        createdAt: DateTime.now().minus({ days: 1 }).toISO(),
        originalPath: '/foo/bar',
      });
      await ctx.newAsset({ ownerId: user.id, originalPath: '/foo/baz' });

      await ctx
        .get(SystemMetadataRepository)
        .set(SystemMetadataKey.IntegrityChecksumCheckpoint, { date: DateTime.now().minus({ minutes: 5 }).toISO() });

      try {
        await sut.handleChecksumFiles({ refreshOnly: false });

        const storageMock = ctx.getMock(StorageRepository);
        expect(storageMock.createPlainReadStream).not.toHaveBeenCalledWith('/foo/bar');
        expect(storageMock.createPlainReadStream).toHaveBeenCalledWith('/foo/baz');
      } finally {
        await database
          .deleteFrom('system_metadata')
          .where('key', '=', SystemMetadataKey.IntegrityChecksumCheckpoint)
          .execute();
      }
    });
  });

  describe('handleChecksumRefresh', () => {
    it('succeeds on an empty item batch', async () => {
      const { sut } = createHarness();
      await expect(sut.handleChecksumRefresh({ items: [] })).resolves.toBe(JobStatus.Success);
    });

    it('clears reports whose checksum matches, file is missing, or asset is gone while retaining still-bad entries', async () => {
      const { sut, ctx } = createHarness();
      const integrityRepo = ctx.get(IntegrityRepository);
      const storageMock = ctx.getMock(StorageRepository);
      ctx.getMock(JobRepository).queue.mockResolvedValue(undefined);

      const validBytes = Buffer.from('test content');
      const expectedDigest = computeSha1(validBytes);

      const { user } = await ctx.newUser();
      const { asset: fixedAsset } = await ctx.newAsset({
        ownerId: user.id,
        originalPath: '/path/to/fixed',
        checksum: expectedDigest,
      });
      const fixedReport = await integrityRepo.create({
        type: IntegrityReport.ChecksumFail,
        path: '/path/to/fixed',
        assetId: fixedAsset.id,
      });

      const { asset: missingAsset } = await ctx.newAsset({
        ownerId: user.id,
        originalPath: '/path/to/missing',
        checksum: Buffer.from('1'),
      });
      const missingReport = await integrityRepo.create({
        type: IntegrityReport.ChecksumFail,
        path: '/path/to/missing',
        assetId: missingAsset.id,
      });

      const { asset: stillBadAsset } = await ctx.newAsset({
        ownerId: user.id,
        originalPath: '/path/to/bad',
        checksum: Buffer.from('2'),
      });
      const stillBadReport = await integrityRepo.create({
        type: IntegrityReport.ChecksumFail,
        path: '/path/to/bad',
        assetId: stillBadAsset.id,
      });

      const orphanedReport = await integrityRepo.create({
        type: IntegrityReport.ChecksumFail,
        path: '/path/to/missing-asset',
      });

      const enoent = makeEnoentError();
      storageMock.createPlainReadStream.mockImplementation((filePath) => {
        if (filePath === '/path/to/missing') {
          throw enoent;
        }
        return Readable.from(validBytes);
      });

      await sut.handleChecksumRefresh({
        items: [
          { reportId: fixedReport.id, path: '/path/to/fixed', checksum: expectedDigest.toString('hex') },
          { reportId: missingReport.id, path: '/path/to/missing', checksum: 'abc123' },
          { reportId: stillBadReport.id, path: '/path/to/bad', checksum: 'wrongchecksum' },
          { reportId: orphanedReport.id, path: '/path/to/missing-asset', checksum: null },
        ],
      });

      await expect(fetchReports(ctx, IntegrityReport.ChecksumFail)).resolves.toEqual({
        items: [
          expect.objectContaining({
            id: stillBadReport.id,
            assetId: stillBadAsset.id,
            path: '/path/to/bad',
          }),
        ],
        nextCursor: undefined,
      });
    });
  });

  describe('handleDeleteAllIntegrityReports', () => {
    it('succeeds when no report type or rows exist', async () => {
      const { sut } = createHarness();
      await expect(sut.handleDeleteAllIntegrityReports({})).resolves.toBe(JobStatus.Success);
    });

    it('enqueues deletion jobs for checksum mismatch reports', async () => {
      const { sut, ctx } = createHarness();
      const jobMock = ctx.getMock(JobRepository);
      jobMock.queue.mockResolvedValue(undefined);

      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id, originalPath: '/path/to/file1' });
      const report = await ctx.get(IntegrityRepository).create({
        type: IntegrityReport.ChecksumFail,
        path: '/path/to/file1',
        assetId: asset.id,
      });

      await sut.handleDeleteAllIntegrityReports({ type: IntegrityReport.ChecksumFail });

      expect(jobMock.queue).toHaveBeenCalledWith({
        name: JobName.IntegrityDeleteReports,
        data: {
          reports: [{ id: report.id, assetId: asset.id, path: '/path/to/file1', fileAssetId: null }],
        },
      });
    });

    it('enqueues separate deletion jobs for missing-file reports grouped by assetId and fileAssetId', async () => {
      const { sut, ctx } = createHarness();
      const integrityRepo = ctx.get(IntegrityRepository);
      const jobMock = ctx.getMock(JobRepository);
      jobMock.queue.mockResolvedValue(undefined);

      const { user } = await ctx.newUser();
      const { asset: primaryAsset } = await ctx.newAsset({ ownerId: user.id, originalPath: '/path/to/file1' });
      const assetReport = await integrityRepo.create({
        type: IntegrityReport.MissingFile,
        path: '/path/to/file1',
        assetId: primaryAsset.id,
      });

      const { asset: secondaryAsset } = await ctx.newAsset({ ownerId: user.id, originalPath: '/path/to/file2' });
      const thumbId = randomUUID();
      await ctx.newAssetFile({
        id: thumbId,
        assetId: secondaryAsset.id,
        path: '/path/to/file3',
        type: AssetFileType.Thumbnail,
      });
      const fileAssetReport = await integrityRepo.create({
        type: IntegrityReport.MissingFile,
        path: '/path/to/file3',
        fileAssetId: thumbId,
      });

      await sut.handleDeleteAllIntegrityReports({ type: IntegrityReport.MissingFile });

      expect(jobMock.queue).toHaveBeenCalledTimes(2);
      expect(jobMock.queue).toHaveBeenCalledWith({
        name: JobName.IntegrityDeleteReports,
        data: {
          reports: [{ id: assetReport.id, assetId: primaryAsset.id, path: '/path/to/file1', fileAssetId: null }],
        },
      });
      expect(jobMock.queue).toHaveBeenCalledWith({
        name: JobName.IntegrityDeleteReports,
        data: {
          reports: [{ id: fileAssetReport.id, assetId: null, path: '/path/to/file3', fileAssetId: thumbId }],
        },
      });
    });

    it('enqueues deletion jobs for untracked file reports', async () => {
      const { sut, ctx } = createHarness();
      const jobMock = ctx.getMock(JobRepository);
      jobMock.queue.mockResolvedValue(undefined);

      const report = await ctx.get(IntegrityRepository).create({
        type: IntegrityReport.UntrackedFile,
        path: '/path/to/untracked',
      });

      await sut.handleDeleteAllIntegrityReports({ type: IntegrityReport.UntrackedFile });

      expect(jobMock.queue).toHaveBeenCalledWith({
        name: JobName.IntegrityDeleteReports,
        data: {
          reports: [{ id: report.id, path: '/path/to/untracked', assetId: null, fileAssetId: null }],
        },
      });
    });
  });

  describe('handleDeleteIntegrityReports', () => {
    it('succeeds on an empty reports array', async () => {
      const { sut } = createHarness();
      await expect(sut.handleDeleteIntegrityReports({ reports: [] })).resolves.toBe(JobStatus.Success);
    });

    it('never trashes a photo or drops a preview from a whole list, and still clears what Frameleaf made (FL-2465)', async () => {
      StorageCore.setMediaLocation('/data');
      const untracked = `/data/thumbs/u/a1/b2/${randomUUID()}_preview.jpeg`;
      const { sut, ctx } = createHarness();
      const integrityRepo = ctx.get(IntegrityRepository);
      const storageMock = ctx.getMock(StorageRepository);
      const eventMock = ctx.getMock(EventRepository);

      storageMock.unlink.mockResolvedValue(undefined);
      eventMock.emit.mockResolvedValue(undefined);

      const { user } = await ctx.newUser();
      const { asset: checksumAsset } = await ctx.newAsset({ ownerId: user.id, originalPath: '/path/to/file1' });
      const checksumReport = await integrityRepo.create({
        path: '/path/to/file1',
        type: IntegrityReport.ChecksumFail,
        assetId: checksumAsset.id,
      });

      const { asset: missingAsset } = await ctx.newAsset({ ownerId: user.id, originalPath: '/path/to/file2' });
      const missingAssetReport = await integrityRepo.create({
        path: '/path/to/file2',
        type: IntegrityReport.MissingFile,
        assetId: missingAsset.id,
      });

      const { asset: thumbOwnerAsset } = await ctx.newAsset({ ownerId: user.id, originalPath: '/path/to/file3' });
      const thumbId = randomUUID();
      await ctx.newAssetFile({
        id: thumbId,
        assetId: thumbOwnerAsset.id,
        path: '/path/to/file4',
        type: AssetFileType.Thumbnail,
      });
      const missingThumbReport = await integrityRepo.create({
        path: '/path/to/file4',
        type: IntegrityReport.MissingFile,
        fileAssetId: thumbId,
      });

      const untrackedReport = await integrityRepo.create({
        path: untracked,
        type: IntegrityReport.UntrackedFile,
      });

      await sut.handleDeleteIntegrityReports({
        reports: [
          { id: checksumReport.id, assetId: checksumAsset.id, fileAssetId: null, path: '/path/to/file1' },
          { id: missingAssetReport.id, assetId: missingAsset.id, fileAssetId: null, path: '/path/to/file2' },
          { id: missingThumbReport.id, assetId: null, fileAssetId: thumbId, path: '/path/to/file4' },
          { id: untrackedReport.id, assetId: null, fileAssetId: null, path: untracked },
        ],
      });

      expect(eventMock.emit).not.toHaveBeenCalledWith('AssetTrashAll', expect.anything());
      expect(storageMock.unlink).toHaveBeenCalledExactlyOnceWith(untracked);

      await expect(
        ctx.get(AssetRepository).getByIds([checksumAsset.id, missingAsset.id, thumbOwnerAsset.id]),
      ).resolves.toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: checksumAsset.id, status: 'active' }),
          expect.objectContaining({ id: missingAsset.id, status: 'active' }),
          expect.objectContaining({ id: thumbOwnerAsset.id, status: 'active' }),
        ]),
      );

      await expect(database.selectFrom('asset_file').select('id').execute()).resolves.toEqual([{ id: thumbId }]);
      const left = await database.selectFrom('integrity_report').select('id').execute();
      expect(left.map(({ id }) => id).toSorted()).toEqual(
        [checksumReport.id, missingAssetReport.id, missingThumbReport.id].toSorted(),
      );
    });
  });
});
