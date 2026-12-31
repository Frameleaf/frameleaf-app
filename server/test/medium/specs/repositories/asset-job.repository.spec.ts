import { Kysely, sql } from 'kysely';
import { ChildProcess, fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  AssetFileType,
  AssetStatus,
  AssetType,
  AssetVisibility,
  JobName,
  LibraryThumbnailMode,
  MediaHealthCategory,
  MediaHealthSeverity,
  MediaHealthStatus,
  PhysicalFileType,
  QueueName,
} from 'src/enum.js';
import { queueExecution } from 'src/queue/context.js';
import { SqlQueueStore } from 'src/queue/store.js';
import { QueueClaim } from 'src/queue/types.js';
import { AssetJobRepository } from 'src/repositories/asset-job.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LibraryRepository } from 'src/repositories/library.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { recordStoppedAttempt } from 'src/utils/attempt-evidence.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

let sharedDb: Kysely<DB>;

async function drainAsyncIterator<T>(iterator: AsyncIterableIterator<T>): Promise<T[]> {
  return Array.fromAsync(iterator);
}

// Whole-table assertions use a dedicated database whose pool is closed on test exit.
async function openIsolatedDatabase(): Promise<Kysely<DB>> {
  const db = await getKyselyDB();
  onTestFinished(() => db.destroy());
  return db;
}

function createJobHarness(db: Kysely<DB> = sharedDb) {
  const { ctx } = newMediumService(BaseService, {
    database: db,
    real: [],
    mock: [LoggingRepository],
  });
  return { ctx, repo: ctx.get(AssetJobRepository) };
}

async function seedHealthFinding(
  db: Kysely<DB>,
  asset: { id: string; originalPath: string },
  options: {
    category: MediaHealthCategory;
    status: MediaHealthStatus;
    originalFileName?: string;
    evidence?: Record<string, unknown>;
    resolvedAt?: Date;
    dismissedAt?: Date;
  },
) {
  await db
    .insertInto('asset_health')
    .values({
      assetId: asset.id,
      category: options.category,
      status: options.status,
      severity: MediaHealthSeverity.Critical,
      originalPath: asset.originalPath,
      originalFileName: options.originalFileName ?? 'file',
      evidence: options.evidence ?? {},
      resolution: {},
      checkedAt: new Date(),
      resolvedAt: options.resolvedAt ?? null,
      dismissedAt: options.dismissedAt ?? null,
    })
    .execute();
}

beforeAll(async () => {
  sharedDb = await getKyselyDB();
});

afterAll(async () => {
  await sharedDb?.destroy();
});

describe(AssetJobRepository.name, () => {
  it('tallies feature reading progress and derived media copy metrics (FL-521, FL-537, FL-630)', async () => {
    const { ctx, repo } = createJobHarness(await openIsolatedDatabase());
    const { user } = await ctx.newUser();

    const { asset: analyzedPhoto } = await ctx.newAsset({ ownerId: user.id });
    const { asset: pendingPhoto } = await ctx.newAsset({ ownerId: user.id });
    const { asset: clip } = await ctx.newAsset({ ownerId: user.id, type: AssetType.Video, duration: 90_000 });
    const { asset: previewlessPhoto } = await ctx.newAsset({ ownerId: user.id });

    for (const asset of [analyzedPhoto, pendingPhoto, clip, previewlessPhoto]) {
      await ctx.newJobStatus({ assetId: asset.id });
    }

    await sql`update "asset_job_status" set
      "facesRecognizedAt" = case when "assetId" = ${analyzedPhoto.id} then now() else null end,
      "ocrAt" = case when "assetId" = ${analyzedPhoto.id} then now() else null end`.execute(ctx.database);

    for (const asset of [analyzedPhoto, pendingPhoto, clip]) {
      await ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Preview, path: `/p/${asset.id}.jpg` });
    }
    await ctx.newAssetFile({ assetId: clip.id, type: AssetFileType.EncodedVideo, path: `/v/${clip.id}.mp4` });

    const vectorLiteral = `[${Array.from({ length: 768 }, () => 0.01).join(',')}]`;
    await sql`insert into "smart_search" ("assetId", "embedding") values (${analyzedPhoto.id}, ${vectorLiteral})`.execute(
      ctx.database,
    );
    await sql`insert into "asset_metadata" ("assetId", "key", "value")
      values (${analyzedPhoto.id}, 'ml-enrichment', jsonb_build_object('description', jsonb_build_object('status', 'success')))
      on conflict ("assetId", "key") do update set "value" = excluded."value"`.execute(ctx.database);

    await expect(repo.countFeatureProgress()).resolves.toEqual({
      search: [1, 3],
      faces: [1, 3],
      text: [1, 2],
      captions: [1, 3],
      locked: [0, 2],
    });

    await expect(repo.countMediaCopies()).resolves.toEqual({
      photos: 3,
      withoutPreview: 1,
      videos: 1,
      withCopy: 1,
      videoMs: 90_000,
      copyMs: 90_000,
      copyBytes: 0,
      unsizedCopies: 1,
    });

    // FL-630: shared physical copy files are counted once across original and edited entries.
    await ctx.newAssetFile({
      assetId: clip.id,
      type: AssetFileType.EncodedVideo,
      path: `/v/${clip.id}.mp4`,
      isEdited: true,
    });
    await sql`insert into "physical_file" ("type", "checksum", "sizeInBytes", "path", "canonicalAssetId")
      values (${PhysicalFileType.EncodedVideo}, ${Buffer.from('copy')}, 5000, ${`/v/${clip.id}.mp4`}, ${clip.id})`.execute(
      ctx.database,
    );
    await sql`update "asset_file" f set "physicalFileId" = p.id from "physical_file" p
      where p.path = f.path and f."assetId" = ${clip.id}`.execute(ctx.database);

    await expect(repo.countMediaCopies()).resolves.toEqual(
      expect.objectContaining({ withCopy: 1, copyBytes: 5000, unsizedCopies: 0 }),
    );
  });

  it('selects unfinished jobs while excluding queued, offline, trashed, and skipped-policy assets', async () => {
    const db = await openIsolatedDatabase();
    const { ctx, repo } = createJobHarness(db);
    const { user } = await ctx.newUser();

    const seedAsset = async (overrides: Parameters<typeof ctx.newAsset>[0] = {}) =>
      (await ctx.newAsset({ ownerId: user.id, ...overrides })).asset;

    const needsMetadata = await seedAsset();
    const alreadyQueued = await seedAsset();
    const offlineAsset = await seedAsset({ isOffline: true });
    const trashedAsset = await seedAsset({ status: AssetStatus.Trashed });
    const needsThumb = await seedAsset();
    const missingExifRow = await seedAsset();
    const readyForMl = await seedAsset({ thumbhash: Buffer.from('test') });
    const unencodedVideo = await seedAsset({ type: AssetType.Video });
    const skippedVideo = await seedAsset({ type: AssetType.Video });

    for (const asset of [needsThumb, missingExifRow, readyForMl, unencodedVideo, skippedVideo]) {
      await ctx.newJobStatus({ assetId: asset.id, metadataExtractedAt: new Date(), facesRecognizedAt: null });
    }
    for (const asset of [needsThumb, readyForMl, unencodedVideo, skippedVideo]) {
      await ctx.newExif({
        assetId: asset.id,
        exifImageWidth: 100,
        imageEncoding: { dynamicRange: 'sdr', gainMap: 'none', reconstructionAvailable: false },
      });
    }

    await ctx.get(AssetRepository).upsertJobStatus({
      assetId: skippedVideo.id,
      transcodeSkippedFor: `${skippedVideo.checksum.toString('hex')}:current-policy`,
    });

    for (const fileType of [AssetFileType.Thumbnail, AssetFileType.Preview]) {
      await ctx.newAssetFile({ assetId: readyForMl.id, type: fileType, path: `/test/${fileType}.jpg` });
    }

    const queueStore = new SqlQueueStore(db);
    await queueStore.enqueue([
      {
        queue: QueueName.MetadataExtraction,
        name: JobName.AssetExtractMetadata,
        data: { id: alreadyQueued.id.toUpperCase() },
        safeToRetry: true,
        sensitive: false,
        deadlineMs: 30_000,
      },
    ]);

    const queueForJob = {
      [JobName.AssetExtractMetadata]: QueueName.MetadataExtraction,
      [JobName.AssetGenerateThumbnails]: QueueName.ThumbnailGeneration,
      [JobName.AssetEncodeVideo]: QueueName.VideoConversion,
      [JobName.SmartSearch]: QueueName.SmartSearch,
      [JobName.AssetDetectFaces]: QueueName.FaceDetection,
      [JobName.Ocr]: QueueName.Ocr,
    } as const;

    const selectedIds = async (jobName: keyof typeof queueForJob, videoPolicy = 'current-policy') => {
      const rows = await repo
        .selectionForUnfinished(jobName, { queue: queueForJob[jobName], fullsizeEnabled: false, videoPolicy })
        .execute();
      return rows.map(({ id }) => id).sort();
    };

    await expect(selectedIds(JobName.AssetExtractMetadata)).resolves.toEqual(
      [needsMetadata.id, missingExifRow.id].sort(),
    );
    await expect(selectedIds(JobName.AssetGenerateThumbnails)).resolves.toEqual(
      [needsThumb.id, unencodedVideo.id, skippedVideo.id].sort(),
    );
    for (const mlJob of [JobName.SmartSearch, JobName.AssetDetectFaces, JobName.Ocr] as const) {
      await expect(selectedIds(mlJob)).resolves.toEqual([readyForMl.id]);
    }
    await expect(selectedIds(JobName.AssetEncodeVideo)).resolves.toEqual([unencodedVideo.id]);
    await expect(selectedIds(JobName.AssetEncodeVideo, 'changed-policy')).resolves.toEqual(
      [unencodedVideo.id, skippedVideo.id].sort(),
    );

    expect(trashedAsset.status).toBe(AssetStatus.Trashed);
    expect(offlineAsset.isOffline).toBe(true);
  });

  it('omits assets with active corrupt health findings or pending media-health repairs from thumbnail checks (FL-1337)', async () => {
    const db = await openIsolatedDatabase();
    const { ctx, repo } = createJobHarness(db);
    const { user } = await ctx.newUser();

    const seedExtractedPhoto = async () => {
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newJobStatus({ assetId: asset.id, metadataExtractedAt: new Date() });
      await ctx.newExif({ assetId: asset.id, exifImageWidth: 100 });
      return asset;
    };

    const healthy = await seedExtractedPhoto();
    const unrepairable = await seedExtractedPhoto();
    const leftAsIs = await seedExtractedPhoto();
    const repaired = await seedExtractedPhoto();
    const dismissed = await seedExtractedPhoto();
    const queuedForHealthFix = await seedExtractedPhoto();
    const unrelatedQueueJob = await seedExtractedPhoto();

    const corruptBase = {
      category: MediaHealthCategory.Corrupt,
      status: MediaHealthStatus.CorruptConfirmed,
      originalFileName: 'photo.jpg',
    };
    await seedHealthFinding(db, unrepairable, { ...corruptBase, evidence: { fixState: 'cant-repair' } });
    await seedHealthFinding(db, leftAsIs, { ...corruptBase, evidence: { fixState: 'left-as-is' } });
    await seedHealthFinding(db, repaired, {
      ...corruptBase,
      evidence: { fixState: 'repaired' },
      resolvedAt: new Date(),
    });
    await seedHealthFinding(db, dismissed, { ...corruptBase, dismissedAt: new Date() });

    const queueStore = new SqlQueueStore(db);
    await queueStore.enqueue([
      {
        queue: QueueName.MediaHealth,
        name: JobName.MediaHealthFixAsset,
        data: { id: queuedForHealthFix.id.toUpperCase(), from: 'preview' },
        safeToRetry: true,
        sensitive: false,
        deadlineMs: 30_000,
      },
      {
        queue: QueueName.ThumbnailGeneration,
        name: JobName.MediaHealthFixAsset,
        data: { id: unrelatedQueueJob.id },
        safeToRetry: true,
        sensitive: false,
        deadlineMs: 30_000,
      },
    ]);

    const buildSelection = () =>
      repo.selectionForUnfinished(JobName.AssetGenerateThumbnails, {
        queue: QueueName.ThumbnailGeneration,
        fullsizeEnabled: false,
        videoPolicy: 'current-policy',
      });

    const selected = await buildSelection().execute();
    expect(selected.map(({ id }) => id).sort()).toEqual(
      [healthy.id, repaired.id, dismissed.id, unrelatedQueueJob.id].sort(),
    );
    await expect(buildSelection().where('asset.id', '=', unrepairable.id).executeTakeFirst()).resolves.toBeUndefined();
  });

  it('omits assets with active missing-file findings from metadata extraction and video encoding (FL-1347)', async () => {
    const db = await openIsolatedDatabase();
    const { ctx, repo } = createJobHarness(db);
    const { user } = await ctx.newUser();

    const seedScenario = async (type: AssetType, metadataDone: boolean) => {
      const makeItem = async () => {
        const { asset } = await ctx.newAsset({ ownerId: user.id, type });
        if (metadataDone) {
          await ctx.newJobStatus({ assetId: asset.id, metadataExtractedAt: new Date() });
          await ctx.newExif({ assetId: asset.id, exifImageWidth: 100 });
        }
        return asset;
      };

      const clean = await makeItem();
      const missingActive = await makeItem();
      const missingLeftAsIs = await makeItem();
      const missingResolved = await makeItem();
      const missingDismissed = await makeItem();
      const corruptStillPresent = await makeItem();

      await seedHealthFinding(db, missingActive, {
        category: MediaHealthCategory.Missing,
        status: MediaHealthStatus.Missing,
        evidence: { fixState: 'missing' },
      });
      await seedHealthFinding(db, missingLeftAsIs, {
        category: MediaHealthCategory.Missing,
        status: MediaHealthStatus.Missing,
        evidence: { fixState: 'left-as-is' },
      });
      await seedHealthFinding(db, missingResolved, {
        category: MediaHealthCategory.Missing,
        status: MediaHealthStatus.Missing,
        resolvedAt: new Date(),
      });
      await seedHealthFinding(db, missingDismissed, {
        category: MediaHealthCategory.Missing,
        status: MediaHealthStatus.Missing,
        dismissedAt: new Date(),
      });
      await seedHealthFinding(db, corruptStillPresent, {
        category: MediaHealthCategory.Corrupt,
        status: MediaHealthStatus.CorruptConfirmed,
        evidence: { fixState: 'cant-repair' },
      });

      return {
        expectedIds: [clean.id, missingResolved.id, missingDismissed.id, corruptStillPresent.id].sort(),
        missingActive,
      };
    };

    const imageCase = await seedScenario(AssetType.Image, false);
    const videoCase = await seedScenario(AssetType.Video, true);

    const queryFor = (jobName: JobName.AssetExtractMetadata | JobName.AssetEncodeVideo, queue: QueueName) =>
      repo.selectionForUnfinished(jobName, { queue, fullsizeEnabled: false, videoPolicy: 'current-policy' });

    const fetchIds = async (jobName: JobName.AssetExtractMetadata | JobName.AssetEncodeVideo, queue: QueueName) =>
      (await queryFor(jobName, queue).execute()).map(({ id }) => id).sort();

    await expect(fetchIds(JobName.AssetExtractMetadata, QueueName.MetadataExtraction)).resolves.toEqual(
      imageCase.expectedIds,
    );
    await expect(fetchIds(JobName.AssetEncodeVideo, QueueName.VideoConversion)).resolves.toEqual(videoCase.expectedIds);
    await expect(
      queryFor(JobName.AssetExtractMetadata, QueueName.MetadataExtraction)
        .where('asset.id', '=', imageCase.missingActive.id)
        .executeTakeFirst(),
    ).resolves.toBeUndefined();
  });

  it('selects uninspected non-RAW images and retries unqualified Apple gain-map inspections once', async () => {
    const { ctx, repo } = createJobHarness(await openIsolatedDatabase());
    const { user } = await ctx.newUser();

    const specs = [
      { originalFileName: 'old.HEIC' },
      { originalFileName: 'old.JPG' },
      { originalFileName: 'capture.CR2' },
      { originalFileName: 'motion.MOV', type: AssetType.Video },
      { originalFileName: 'inspected.heic' },
      { originalFileName: 'failed.heic' },
      { originalFileName: 'trashed.heic', deletedAt: new Date() },
    ];

    const seededAssets = [];
    for (const spec of specs) {
      const { asset } = await ctx.newAsset({ ownerId: user.id, ...spec });
      seededAssets.push(asset);
      await ctx.newJobStatus({ assetId: asset.id, metadataExtractedAt: new Date() });
    }

    for (const [idx, inspectionStatus] of [
      [4, 'identified'],
      [5, 'failed'],
    ] as const) {
      await ctx.newExif({
        assetId: seededAssets[idx].id,
        imageEncoding: {
          dynamicRange: 'unknown',
          gainMap: 'none',
          reconstructionAvailable: false,
          inspectionStatus,
        },
      });
    }

    const allIds = seededAssets.map(({ id }) => id);
    await expect(repo.selectionForMetadataExtraction(false).where('asset.id', 'in', allIds).execute()).resolves.toEqual(
      [],
    );
    await expect(
      repo.selectionForMetadataExtraction(false, true).where('asset.id', 'in', allIds).execute(),
    ).resolves.toEqual(expect.arrayContaining(allIds.slice(0, 2).map((id) => ({ id }))));
    await expect(
      repo.selectionForMetadataExtraction(false, true).where('asset.id', 'in', allIds.slice(2)).execute(),
    ).resolves.toEqual([]);

    const inspectedAsset = seededAssets[4];
    await ctx.database
      .updateTable('asset_exif')
      .set({
        imageEncoding: {
          dynamicRange: 'hdr',
          gainMap: 'apple-legacy',
          reconstructionAvailable: false,
          fallbackReason: 'apple-gain-map-interpretation-unqualified',
        },
      })
      .where('assetId', '=', inspectedAsset.id)
      .execute();

    const queryStaleApple = () =>
      repo.selectionForMetadataExtraction(false, true).where('asset.id', '=', inspectedAsset.id).execute();

    await expect(queryStaleApple()).resolves.toEqual([{ id: inspectedAsset.id }]);
    await repo.setHdrInspectionGivenUp(inspectedAsset.id, inspectedAsset.checksum);
    await expect(queryStaleApple()).resolves.toEqual([]);
  });

  it('backfills missing original HDR renditions and retries after renderer version or checksum changes (FL-2192)', async () => {
    const { ctx, repo } = createJobHarness(await openIsolatedDatabase());
    const { user } = await ctx.newUser();

    const candidateConfigs = [{}, {}, { isEdited: true }, { visibility: AssetVisibility.Hidden }, {}];
    const seededAssets = [];

    for (const [idx, overrides] of candidateConfigs.entries()) {
      const { asset } = await ctx.newAsset({ ownerId: user.id, thumbhash: Buffer.from('hash'), ...overrides });
      seededAssets.push(asset);
      await ctx.newJobStatus({ assetId: asset.id, metadataExtractedAt: new Date() });
      await ctx.newExif({
        assetId: asset.id,
        imageEncoding: {
          dynamicRange: idx === 4 ? 'sdr' : 'hdr',
          gainMap: 'ultra-hdr',
          reconstructionAvailable: true,
        },
      });
      for (const fileType of [AssetFileType.Thumbnail, AssetFileType.Preview, AssetFileType.FullSize]) {
        await ctx.newAssetFile({
          assetId: asset.id,
          type: fileType,
          path: `${asset.id}-${fileType}.jpg`,
          isEdited: asset.isEdited,
        });
      }
    }

    for (const hdrType of [AssetFileType.HdrPreview, AssetFileType.HdrFullSize]) {
      await ctx.newAssetFile({
        assetId: seededAssets[1].id,
        type: hdrType,
        path: `${seededAssets[1].id}-${hdrType}.jpg`,
      });
    }

    const allIds = seededAssets.map(({ id }) => id);
    const targetAsset = seededAssets[0];

    await expect(
      repo.selectionForThumbnailJob({ force: false, fullsizeEnabled: false }).where('asset.id', 'in', allIds).execute(),
    ).resolves.toEqual([]);

    const queryHdrBackfill = () =>
      repo
        .selectionForThumbnailJob({ force: false, fullsizeEnabled: false, hdrBackfill: true })
        .where('asset.id', 'in', allIds)
        .execute();

    await expect(queryHdrBackfill()).resolves.toEqual([{ id: targetAsset.id, isEdited: false }]);

    await repo.setHdrRenditionGivenUp(targetAsset.id, targetAsset.checksum);
    await expect(queryHdrBackfill()).resolves.toEqual([]);

    // Older renderer version 4 failures must become eligible again while already-built HDR copies stay skipped.
    await ctx.database
      .updateTable('asset_processing_failure')
      .set({ lastError: `${targetAsset.checksum.toString('hex')}:frameleaf-hdr-rendition/4` })
      .where('assetId', '=', targetAsset.id)
      .execute();
    await expect(queryHdrBackfill()).resolves.toEqual([{ id: targetAsset.id, isEdited: false }]);

    await repo.setHdrRenditionGivenUp(targetAsset.id, targetAsset.checksum);
    await expect(queryHdrBackfill()).resolves.toEqual([]);

    await ctx.database
      .updateTable('asset')
      .set({ checksum: Buffer.alloc(20, 7) })
      .where('id', '=', targetAsset.id)
      .execute();
    await expect(queryHdrBackfill()).resolves.toEqual([{ id: targetAsset.id, isEdited: false }]);
  });

  it('matches upper-case non-web extensions during fullsize thumbnail backfill', async () => {
    const { ctx, repo } = createJobHarness(await openIsolatedDatabase());
    const { user } = await ctx.newUser();

    const assetIds: string[] = [];
    for (const originalFileName of ['IMG_0001.HEIC', 'photo.MOS', 'IMG_0002.JPG']) {
      const { asset } = await ctx.newAsset({ ownerId: user.id, originalFileName, thumbhash: Buffer.from('hash') });
      assetIds.push(asset.id);
      await ctx.newJobStatus({ assetId: asset.id, metadataExtractedAt: new Date() });
      await ctx.newExif({ assetId: asset.id, make: 'Camera' });
      for (const fileType of [AssetFileType.Thumbnail, AssetFileType.Preview]) {
        await ctx.newAssetFile({ assetId: asset.id, type: fileType, path: `${asset.id}-${fileType}.jpg` });
      }
    }

    const selected = await repo
      .selectionForThumbnailJob({ force: false, fullsizeEnabled: true })
      .where('asset.id', 'in', assetIds)
      .execute();
    expect(selected.map(({ id }) => id).sort()).toEqual([assetIds[0], assetIds[1]].sort());
  });

  it('resumes an interrupted HDR backfill producer using its saved page cursor without mutating originals (FL-1265)', async () => {
    const db = await getKyselyDB();
    let workerProcess: ChildProcess | undefined;

    try {
      const { ctx, repo } = createJobHarness(db);
      const { user } = await ctx.newUser();
      const { asset: motionClip } = await ctx.newAsset({ ownerId: user.id, type: AssetType.Video });

      const createHdrCandidate = async (isEdited = false) => {
        const { asset } = await ctx.newAsset({
          ownerId: user.id,
          originalFileName: 'original.HEIC',
          thumbhash: Buffer.from('hash'),
          livePhotoVideoId: motionClip.id,
          isEdited,
        });
        await ctx.newJobStatus({ assetId: asset.id, metadataExtractedAt: new Date() });
        await ctx.newExif({
          assetId: asset.id,
          imageEncoding: { dynamicRange: 'hdr', gainMap: 'iso-21496', reconstructionAvailable: true },
        });
        for (const fileType of [AssetFileType.Thumbnail, AssetFileType.Preview]) {
          await ctx.newAssetFile({ assetId: asset.id, type: fileType, path: `${asset.id}-${fileType}.jpg`, isEdited });
        }
        return asset.id;
      };

      const initialIds: string[] = [];
      for (let i = 0; i < 251; i++) {
        initialIds.push(await createHdrCandidate(false));
      }
      await createHdrCandidate(true);

      const snapshotAssets = () =>
        db.selectFrom('asset').selectAll().where('ownerId', '=', user.id).orderBy('id').execute();
      const snapshotAssetFiles = () =>
        db.selectFrom('asset_file').selectAll().where('assetId', 'in', initialIds).orderBy('id').execute();

      const assetsBefore = await snapshotAssets();
      const filesBefore = await snapshotAssetFiles();

      const queueName = `hdr-backfill-${randomUUID()}`;
      const initialWorkerId = randomUUID();
      const store = new SqlQueueStore(db);

      const jobRepo = new JobRepository({} as never, {} as never, {} as never, { setContext: vi.fn() } as never, db);
      jobRepo['handlers'][JobName.AssetGenerateThumbnails] = {
        queueName: queueName as QueueName,
        jobName: JobName.AssetGenerateThumbnails,
        label: 'HDR backfill fixture',
        handler: vi.fn(),
      };

      const [{ name: currentDbName }] = (await sql<{ name: string }>`select current_database() as name`.execute(db))
        .rows;
      const dbUrl = new URL(process.env.FRAMELEAF_TEST_POSTGRES_URL!);
      dbUrl.pathname = currentDbName;

      workerProcess = fork(new URL('../../../fixtures/hdr-backfill-worker.ts', import.meta.url), [], {
        serialization: 'advanced',
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        execArgv: ['--import', 'tsx'],
      });

      const firstClaimPromise = new Promise<QueueClaim>((resolve, reject) => {
        workerProcess!.once('message', (payload: { claim?: QueueClaim; error?: string }) =>
          payload.claim ? resolve(payload.claim) : reject(new Error(payload.error)),
        );
        workerProcess!.once('error', reject);
        workerProcess!.once('exit', () => reject(new Error('HDR backfill fixture exited before freezing')));
      });

      workerProcess.send({ url: dbUrl.href, queue: queueName, worker: initialWorkerId, ownerId: user.id });
      const firstClaim = await firstClaimPromise;

      const runProducerSelection = (claim: QueueClaim) =>
        queueExecution.run(
          {
            claim,
            signal: new AbortController().signal,
            progress: vi.fn(),
            progressUnits: 0,
            adoptions: [],
            followups: [],
            buffering: false,
          },
          () =>
            jobRepo.queueSelection(
              JobName.AssetGenerateThumbnails,
              repo
                .selectionForThumbnailJob({ force: false, fullsizeEnabled: false, hdrBackfill: true })
                .where('asset.ownerId', '=', user.id)
                .where('asset.isEdited', '=', false),
            ),
        );

      const listQueuedJobs = () =>
        db
          .selectFrom('job')
          .select('data')
          .where('queue', '=', queueName)
          .where('name', '=', JobName.AssetGenerateThumbnails)
          .execute();

      expect(await listQueuedJobs()).toHaveLength(initialIds.length);

      await sql`update job set "leaseExpiresAt" = now() - interval '1 second' where id = ${firstClaim.id}::uuid`.execute(
        db,
      );
      await store.recoverExpired();
      expect(await store.claim(queueName, initialWorkerId)).toEqual([]);

      const workerClosed = once(workerProcess, 'close');
      expect(workerProcess.kill('SIGKILL')).toBe(true);
      expect(await workerClosed).toEqual([null, 'SIGKILL']);
      expect(() => process.kill(workerProcess!.pid!, 0)).toThrow();

      // Record terminal stop evidence once the dead worker process is verified gone.
      await recordStoppedAttempt(db, firstClaim.id, firstClaim.token);

      const recoveryStore = new SqlQueueStore(db);
      await recoveryStore.recoverExpired();
      await sql`update job set "availableAt" = now() - interval '1 day' where id = ${firstClaim.id}::uuid`.execute(db);

      const replacementWorkerId = randomUUID();
      await recoveryStore.initialize([queueName], replacementWorkerId);
      const [retryClaim] = await recoveryStore.claim(queueName, replacementWorkerId);
      expect(retryClaim.attempt).toBe(2);
      expect(retryClaim.runId).toBe(firstClaim.runId);

      const addedAfterFreeze = await createHdrCandidate(false);
      await runProducerSelection(retryClaim);

      expect(await recoveryStore.complete(firstClaim, [])).toBe(false);
      expect(await recoveryStore.complete(retryClaim, [])).toBe(true);

      const finalJobs = await listQueuedJobs();
      expect(finalJobs).toHaveLength(initialIds.length);
      expect(new Set(finalJobs.map(({ data }) => data.id))).toEqual(new Set(initialIds));
      expect(await snapshotAssetFiles()).toEqual(filesBefore);
      expect((await snapshotAssets()).filter(({ id }) => id !== addedAfterFreeze)).toEqual(assetsBefore);
    } finally {
      if (workerProcess && workerProcess.exitCode === null && workerProcess.signalCode === null) {
        const workerClosed = once(workerProcess, 'close');
        workerProcess.kill('SIGKILL');
        await workerClosed;
      }
      await db.destroy();
    }
  }, 60_000);

  describe('on-demand external libraries (FL-980)', () => {
    async function seedScannedLibraryAsset(
      ctx: ReturnType<typeof createJobHarness>['ctx'],
      ownerId: string,
      thumbnailMode: LibraryThumbnailMode,
    ) {
      const library = await new LibraryRepository(ctx.database).create({
        ownerId,
        name: `Thumbnails ${thumbnailMode}`,
        importPaths: [`/fl-980/${randomUUID()}`],
        exclusionPatterns: [],
        thumbnailMode,
      });
      const { asset } = await ctx.newAsset({ ownerId, libraryId: library.id, isExternal: true });
      await ctx.newJobStatus({ assetId: asset.id, metadataExtractedAt: new Date(), facesRecognizedAt: null });
      await ctx.newExif({ assetId: asset.id, exifImageWidth: 100 });
      return asset;
    }

    it('defers on-demand library thumbnails until first view while ML selections still include them (FL-980, FL-2033)', async () => {
      const { ctx, repo } = createJobHarness(await openIsolatedDatabase());
      const { user } = await ctx.newUser();

      const onDemandAsset = await seedScannedLibraryAsset(ctx, user.id, LibraryThumbnailMode.OnDemand);
      const aheadAsset = await seedScannedLibraryAsset(ctx, user.id, LibraryThumbnailMode.Ahead);
      const { asset: uploadedAsset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newJobStatus({ assetId: uploadedAsset.id, metadataExtractedAt: new Date() });
      await ctx.newExif({ assetId: uploadedAsset.id, exifImageWidth: 100 });

      const catchupRows = await drainAsyncIterator(
        repo.streamForThumbnailJob({ force: false, fullsizeEnabled: false }),
      );
      expect(catchupRows.map(({ id }) => id).toSorted()).toEqual([aheadAsset.id, uploadedAsset.id].toSorted());

      // FL-2033: ML selections include on-demand library assets even without a stored preview.
      const clipRows = await repo.selectionForEncodeClip(false).execute();
      expect(clipRows.map(({ id }) => id)).toEqual([onDemandAsset.id]);
      const faceRows = await repo.selectionForDetectFacesJob(false).execute();
      expect(faceRows.map(({ id }) => id)).toEqual([onDemandAsset.id]);

      await expect(repo.getForGenerateThumbnailJob(onDemandAsset.id)).resolves.toMatchObject({
        libraryThumbnailMode: LibraryThumbnailMode.OnDemand,
        files: [],
      });
      await expect(repo.getForGenerateThumbnailJob(uploadedAsset.id)).resolves.toMatchObject({
        libraryThumbnailMode: null,
      });

      const assetRepo = ctx.get(AssetRepository);
      await expect(assetRepo.getForOnDemandThumbnail(onDemandAsset.id)).resolves.toMatchObject({
        id: onDemandAsset.id,
        isLocked: false,
      });
      await expect(assetRepo.getForOnDemandThumbnail(aheadAsset.id)).resolves.toBeUndefined();
    });
  });

  describe('streamForThumbnailJob', () => {
    it('completes immediately when no assets need thumbnail generation', async () => {
      const { repo } = createJobHarness();
      const stream = repo.streamForThumbnailJob({ force: false, fullsizeEnabled: false });
      await expect(stream.next()).resolves.toEqual({ done: true, value: undefined });
    });

    it('emits an extracted asset whose thumbnails have not been generated yet', async () => {
      const { ctx, repo } = createJobHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newJobStatus({ assetId: asset.id, metadataExtractedAt: new Date() });
      await ctx.newExif({ assetId: asset.id, exifImageWidth: 100 });

      const stream = repo.streamForThumbnailJob({ force: false, fullsizeEnabled: false });
      await expect(drainAsyncIterator(stream)).resolves.toEqual([expect.objectContaining({ id: asset.id })]);
    });

    it('omits an asset that already has thumbhash, thumbnail, and preview files', async () => {
      const { ctx, repo } = createJobHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id, thumbhash: Buffer.from('fake-thumbhash-buffer') });
      await ctx.newJobStatus({ assetId: asset.id, metadataExtractedAt: new Date() });
      await ctx.newExif({ assetId: asset.id, exifImageWidth: 100 });
      await ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Thumbnail, path: 'thumbnail.jpg' });
      await ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Preview, path: 'preview.jpg' });

      const stream = repo.streamForThumbnailJob({ force: false, fullsizeEnabled: false });
      await expect(drainAsyncIterator(stream)).resolves.not.toEqual(
        expect.arrayContaining([expect.objectContaining({ id: asset.id })]),
      );
    });

    it('emits a RAW asset missing a full-size preview when fullsizeEnabled is true', async () => {
      const { ctx, repo } = createJobHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({
        ownerId: user.id,
        thumbhash: Buffer.from('fake-thumbhash-buffer'),
        originalFileName: 'photo.cr2',
      });
      await ctx.newJobStatus({ assetId: asset.id, metadataExtractedAt: new Date() });
      await ctx.newExif({ assetId: asset.id, exifImageWidth: 100 });
      await ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Thumbnail, path: 'thumbnail.jpg' });
      await ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Preview, path: 'preview.jpg' });

      const stream = repo.streamForThumbnailJob({ force: false, fullsizeEnabled: true });
      await expect(drainAsyncIterator(stream)).resolves.toEqual(
        expect.arrayContaining([expect.objectContaining({ id: asset.id })]),
      );
    });

    it('omits an asset once its full-size preview file exists', async () => {
      const { ctx, repo } = createJobHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id, thumbhash: Buffer.from('fake-thumbhash-buffer') });
      await ctx.newJobStatus({ assetId: asset.id, metadataExtractedAt: new Date() });
      await ctx.newExif({ assetId: asset.id, exifImageWidth: 100 });
      await ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Thumbnail, path: 'thumbnail.jpg' });
      await ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Preview, path: 'preview.jpg' });
      await ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.FullSize, path: 'fullsize.jpg' });

      const stream = repo.streamForThumbnailJob({ force: false, fullsizeEnabled: true });
      await expect(drainAsyncIterator(stream)).resolves.not.toEqual(
        expect.arrayContaining([expect.objectContaining({ id: asset.id })]),
      );
    });

    it('omits web-compatible JPEG originals from fullsize backfill', async () => {
      const { ctx, repo } = createJobHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({
        ownerId: user.id,
        thumbhash: Buffer.from('fake-thumbhash-buffer'),
        originalFileName: 'photo.jpg',
      });
      await ctx.newJobStatus({ assetId: asset.id, metadataExtractedAt: new Date() });
      await ctx.newExif({ assetId: asset.id, exifImageWidth: 100 });
      await ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Thumbnail, path: 'thumbnail.jpg' });
      await ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Preview, path: 'preview.jpg' });

      const stream = repo.streamForThumbnailJob({ force: false, fullsizeEnabled: true });
      await expect(drainAsyncIterator(stream)).resolves.not.toEqual(
        expect.arrayContaining([expect.objectContaining({ id: asset.id })]),
      );
    });
  });

  describe('getForOcr', () => {
    it('selects the unedited preview file over an edited preview variant', async () => {
      const { ctx, repo } = createJobHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });

      await ctx.newAssetFile({
        assetId: asset.id,
        type: AssetFileType.Preview,
        path: 'preview_edited.jpg',
        isEdited: true,
      });
      await ctx.newAssetFile({
        assetId: asset.id,
        type: AssetFileType.Preview,
        path: 'preview_unedited.jpg',
        isEdited: false,
      });

      const ocrPayload = await repo.getForOcr(asset.id);
      expect(ocrPayload).toEqual(expect.objectContaining({ previewFile: 'preview_unedited.jpg' }));
    });
  });
});
