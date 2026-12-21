import { Kysely, sql } from 'kysely';
import { existsSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { QueueExecution } from 'src/queue/types.js';
import { StorageCore } from 'src/cores/storage.core.js';
import {
  AdminAuditAction,
  AssetLockReason,
  AssetStatus,
  JobName,
  JobStatus,
  LibraryImportPathReason,
  MediaOperationKind,
  MediaOperationStatus,
  QueueName,
} from 'src/enum.js';
import { queueExecution } from 'src/queue/context.js';
import { SqlQueueStore } from 'src/queue/store.js';
import { AdminAuditRepository } from 'src/repositories/admin-audit.repository.js';
import { AssetJobRepository } from 'src/repositories/asset-job.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LibraryRepository } from 'src/repositories/library.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MediaOperationRepository } from 'src/repositories/media-operation.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { WebsocketRepository } from 'src/repositories/websocket.repository.js';
import { DB } from 'src/schema/index.js';
import { LibraryScanService } from 'src/services/library-scan.service.js';
import { LibraryService } from 'src/services/library.service.js';
import { libraryAssetFromFile, libraryPathsFingerprint } from 'src/utils/library-scan.js';
import { getLibraryQueueDB } from 'test/medium/library-queue-database.js';
import { MediumTestContext, testAssetsDir } from 'test/medium.factory.js';
import { factory, newUuid } from 'test/small.factory.js';

const FIXED_MTIME = new Date(1_700_000_000_000);
const STUB_FILE_PAYLOAD = 'test';
const RAW_SAMPLE_PATH = 'formats/raw/Nikon/D80/glarus.nef';

const SPECIAL_IMPORT_PATH_CHARS = [
  "'",
  '"',
  '`',
  '*',
  '{',
  '}',
  ',',
  '(',
  ')',
  '[',
  ']',
  '?',
  '!',
  '@',
  '#',
  '$',
  '%',
  '^',
  '&',
  '=',
  '+',
  '~',
  '|',
  '<',
  '>',
  ';',
  ':',
  '/',
] as const;

const SPECIAL_EXCLUSION_CHARS = ['@', '#', '$', '%', '^', '&', '='] as const;

type FenceInvalidationReason = 'replacement' | 'expired' | 'cancelled' | 'paths' | 'removed' | 'owner';

let sharedDb: Kysely<DB>;
let priorMediaLocation: string | undefined;

const writeMediaStub = async (targetPath: string, mtime: Date = FIXED_MTIME): Promise<string> => {
  await mkdir(dirname(targetPath), { recursive: true });
  await writeFile(targetPath, STUB_FILE_PAYLOAD);
  await utimes(targetPath, mtime, mtime);
  return targetPath;
};

const copyFixtureMedia = async (
  relativeFixturePath: string,
  targetPath: string,
  mtime: Date = FIXED_MTIME,
): Promise<string> => {
  await mkdir(dirname(targetPath), { recursive: true });
  await copyFile(join(testAssetsDir, relativeFixturePath), targetPath);
  await utimes(targetPath, mtime, mtime);
  return targetPath;
};

const readClaimExpiryMs = async (db: Kysely<DB>, operationId: string): Promise<number> => {
  const row = await db
    .selectFrom('media_operation')
    .select('claimExpiresAt')
    .where('id', '=', operationId)
    .executeTakeFirstOrThrow();
  return new Date(row.claimExpiresAt as unknown as Date).getTime();
};

const assertAssetOfflineState = async (
  assetRepo: AssetRepository,
  assetId: string,
  expected: { isOffline: boolean; deleted: boolean },
) => {
  const record = await assetRepo.getById(assetId);
  expect(record).toEqual(expect.objectContaining({ isOffline: expected.isOffline }));
  if (expected.deleted) {
    expect(record?.deletedAt).toBeInstanceOf(Date);
  } else {
    expect(record?.deletedAt).toBeNull();
  }
};

class LibraryServiceHarness extends MediumTestContext<typeof LibraryService> {
  constructor(database: Kysely<DB>) {
    super(LibraryService, {
      database,
      real: [
        AdminAuditRepository,
        AssetRepository,
        AssetJobRepository,
        CryptoRepository,
        LibraryRepository,
        StorageRepository,
        UserRepository,
      ],
      mock: [EventRepository, JobRepository, LoggingRepository, WebsocketRepository],
    });

    this.configureJobRepository(database);
    this.getMock(EventRepository).emit.mockResolvedValue();
    this.getMock(WebsocketRepository).serverSend.mockReturnValue();
  }

  private configureJobRepository(database: Kysely<DB>) {
    const jobMock = this.getMock(JobRepository);
    jobMock.queue.mockResolvedValue();
    jobMock.queueAll.mockResolvedValue();
    jobMock.isPaused.mockResolvedValue(false);
    jobMock.cancelAssetJobs.mockResolvedValue();

    // Keep standard queue mocks while running PostgreSQL-backed scan admission and settlement fences.
    const pgJobRepo = new JobRepository(
      {} as never,
      {} as never,
      {} as never,
      this.getMock(LoggingRepository) as never,
      database,
    );
    pgJobRepo['handlers'][JobName.SidecarCheck] = {
      jobName: JobName.SidecarCheck,
      queueName: QueueName.Sidecar,
      label: 'Library regression source',
      handler: () => Promise.resolve(JobStatus.Success),
    };

    let queueInitPromise: Promise<void> | undefined;
    jobMock.prepareLibraryScanSource.mockImplementation(async (...args) => {
      queueInitPromise ??= new SqlQueueStore(database).initialize([QueueName.Library, QueueName.Sidecar]);
      await queueInitPromise;
      return pgJobRepo.prepareLibraryScanSource(...args);
    });
    jobMock.ensureLibraryScanSource.mockImplementation(pgJobRepo.ensureLibraryScanSource.bind(pgJobRepo));
    jobMock.commitLibraryScanBatch.mockImplementation(pgJobRepo.commitLibraryScanBatch.bind(pgJobRepo));
    jobMock.settleLibraryScanSource.mockImplementation(pgJobRepo.settleLibraryScanSource.bind(pgJobRepo));
    jobMock.settleTerminalLibrarySources.mockImplementation(pgJobRepo.settleTerminalLibrarySources.bind(pgJobRepo));
  }

  async provisionLibrary(params: { importPaths?: string[]; exclusionPatterns?: string[]; name?: string } = {}) {
    const { user } = await this.newUser();
    return this.get(LibraryRepository).create({
      ownerId: user.id,
      name: params.name ?? 'Medium test library',
      importPaths: params.importPaths ?? [],
      exclusionPatterns: params.exclusionPatterns ?? [],
    });
  }

  /** Builds the durable scan worker bound to this harness's database and repositories (FL-78). */
  buildScanWorker() {
    return new LibraryScanService(
      this.getMock(LoggingRepository) as never,
      new MediaOperationRepository(this.database),
      this.get(LibraryRepository),
      this.get(AssetRepository),
      this.get(AssetJobRepository),
      this.get(StorageRepository),
      this.getMock(JobRepository) as never,
      this.get(UserRepository),
      this.getMock(EventRepository) as never,
      this.get(CryptoRepository),
      this.get(AdminAuditRepository),
    );
  }

  /** Enqueues a manual scan, drains the worker, and returns the terminal operation row. */
  async runFullScan(libraryId: string) {
    const worker = this.buildScanWorker();
    const library = await this.get(LibraryRepository).get(libraryId);
    await worker.queue(library!, { ownerId: library!.ownerId, trigger: 'manual' });
    await worker.drain();
    const [latest] = await new MediaOperationRepository(this.database).getLatestBySubject(
      MediaOperationKind.LibraryScan,
      'libraryId',
      [libraryId],
    );
    return latest;
  }

  /** Lists sorted original paths for assets that remain visible (not offline or trashed). */
  async listActiveAssetPaths(libraryId: string): Promise<string[]> {
    const rows = await this.database
      .selectFrom('asset')
      .select('originalPath')
      .where('libraryId', '=', libraryId)
      .where('deletedAt', 'is', null)
      .execute();

    return rows.map((row) => row.originalPath).sort();
  }

  async seedExternalAsset(params: {
    ownerId: string;
    libraryId: string;
    originalPath: string;
    isOffline: boolean;
    status: AssetStatus;
    deletedAt?: Date;
    fileModifiedAt?: Date;
  }) {
    const { asset } = await this.newAsset({
      ownerId: params.ownerId,
      libraryId: params.libraryId,
      originalPath: params.originalPath,
      isExternal: true,
      isOffline: params.isOffline,
      status: params.status,
      ...(params.deletedAt ? { deletedAt: params.deletedAt } : {}),
      ...(params.fileModifiedAt ? { fileModifiedAt: params.fileModifiedAt } : {}),
    });
    return asset;
  }
}

const createHarness = (db?: Kysely<DB>) => {
  const harness = new LibraryServiceHarness(db ?? sharedDb);
  return { service: harness.sut, harness };
};

beforeAll(async () => {
  try {
    priorMediaLocation = StorageCore.getMediaLocation();
  } catch {
    // No media location was configured prior to this test suite.
  }
  // Import path validation compares candidate paths against the configured media root.
  StorageCore.setMediaLocation('/photos');
  sharedDb = await getLibraryQueueDB();
});

afterAll(async () => {
  if (priorMediaLocation !== undefined) {
    StorageCore.setMediaLocation(priorMediaLocation);
  }
  await sharedDb.destroy();
});

describe(LibraryService.name, () => {
  let workspaceDir: string;
  let offlineRootDir: string;
  let primaryImportDir: string;
  let excludedSubDir: string;
  let outsideRootDir: string;

  beforeEach(async () => {
    workspaceDir = await mkdtemp(join(tmpdir(), 'frameleaf-library-'));
    offlineRootDir = join(workspaceDir, 'libraries/offline');
    primaryImportDir = join(offlineRootDir, 'in-path');
    excludedSubDir = join(offlineRootDir, 'excluded');
    outsideRootDir = join(workspaceDir, 'libraries/outside');
  });

  afterEach(async () => {
    await rm(workspaceDir, { recursive: true, force: true });
  });

  describe('library creation', () => {
    it('creates an external library with default attributes', async () => {
      const { service, harness } = createHarness();
      const { user } = await harness.newUser();

      await expect(service.create({ ownerId: user.id })).resolves.toEqual(
        expect.objectContaining({
          ownerId: user.id,
          name: 'New External Library',
          refreshedAt: null,
          assetCount: 0,
          importPaths: [],
          exclusionPatterns: expect.any(Array),
        }),
      );
    });

    it('creates an external library with custom name, import paths, and exclusions', async () => {
      const { service, harness } = createHarness();
      const { user } = await harness.newUser();
      await mkdir(primaryImportDir, { recursive: true });

      await expect(
        service.create({
          ownerId: user.id,
          name: 'My Awesome Library',
          importPaths: [primaryImportDir],
          exclusionPatterns: ['**/Raw/**'],
        }),
      ).resolves.toEqual(
        expect.objectContaining({
          name: 'My Awesome Library',
          importPaths: [primaryImportDir],
          exclusionPatterns: ['**/Raw/**'],
        }),
      );
    });

    it("records library creation in the owner's administrator audit log (FL-76)", async () => {
      const { service, harness } = createHarness();
      const { user: adminUser } = await harness.newUser({ isAdmin: true });
      const { user: ownerUser } = await harness.newUser();
      const adminAuth = factory.auth({ user: { id: adminUser.id, isAdmin: true } });

      const created = await service.create({ ownerId: ownerUser.id, name: 'Family archive' }, adminAuth);

      await expect(harness.get(AdminAuditRepository).getByUserId(ownerUser.id, { take: 10 })).resolves.toEqual([
        expect.objectContaining({
          userId: ownerUser.id,
          actorId: adminUser.id,
          actorName: adminUser.name,
          libraryId: created.id,
          action: AdminAuditAction.LibraryCreated,
          subject: 'Family archive',
          detail: null,
        }),
      ]);
    });
  });

  describe('library retrieval and statistics', () => {
    it('retrieves an existing library by identifier', async () => {
      const { service, harness } = createHarness();
      const library = await harness.provisionLibrary({ importPaths: [primaryImportDir] });

      await expect(service.get(library.id)).resolves.toEqual(
        expect.objectContaining({
          id: library.id,
          ownerId: library.ownerId,
          refreshedAt: null,
          assetCount: 0,
          importPaths: [primaryImportDir],
          exclusionPatterns: [],
        }),
      );
    });

    it('throws when requesting a nonexistent library id', async () => {
      const { service } = createHarness();

      await expect(service.get(newUuid())).rejects.toThrow('Library not found');
    });

    it('reflects item count and byte usage immediately after an initial scan completes (FL-683)', async () => {
      const { service, harness } = createHarness();
      await writeMediaStub(join(primaryImportDir, 'assetA.png'));
      await writeMediaStub(join(primaryImportDir, 'assetB.png'));
      const library = await harness.provisionLibrary({ importPaths: [primaryImportDir] });

      await harness.runFullScan(library.id);

      await expect(service.get(library.id)).resolves.toEqual(expect.objectContaining({ assetCount: 2 }));
      await expect(service.getAll()).resolves.toContainEqual(
        expect.objectContaining({ id: library.id, assetCount: 2 }),
      );
      // Two 4-byte stub files contribute 8 bytes before EXIF extraction runs.
      await expect(service.getStatistics(library.id)).resolves.toEqual(expect.objectContaining({ total: 2, usage: 8 }));
    });
  });

  describe('library updates', () => {
    it('updates the library display name', async () => {
      const { service, harness } = createHarness();
      const library = await harness.provisionLibrary({ importPaths: [primaryImportDir] });

      await expect(service.update(library.id, { name: 'New Library Name' })).resolves.toEqual(
        expect.objectContaining({ name: 'New Library Name' }),
      );
    });

    it('updates configured import paths when directories exist', async () => {
      const { service, harness } = createHarness();
      await mkdir(primaryImportDir, { recursive: true });
      const library = await harness.provisionLibrary();

      await expect(service.update(library.id, { importPaths: [primaryImportDir] })).resolves.toEqual(
        expect.objectContaining({ importPaths: [primaryImportDir] }),
      );
    });

    it('rejects updates containing a nonexistent import path', async () => {
      const { service, harness } = createHarness();
      const library = await harness.provisionLibrary();

      await expect(service.update(library.id, { importPaths: [join(workspaceDir, 'missing')] })).rejects.toThrow(
        'Invalid import path: Path does not exist (ENOENT)',
      );
    });

    it('updates configured exclusion patterns', async () => {
      const { service, harness } = createHarness();
      const library = await harness.provisionLibrary({ importPaths: [primaryImportDir] });

      await expect(service.update(library.id, { exclusionPatterns: ['**/Raw/**'] })).resolves.toEqual(
        expect.objectContaining({ exclusionPatterns: ['**/Raw/**'] }),
      );
    });
  });

  describe('import path validation', () => {
    it('succeeds when given an empty import path list', async () => {
      const { service } = createHarness();

      await expect(service.validate(newUuid(), { importPaths: [] })).resolves.toEqual({ importPaths: [] });
    });

    it('reports NotFound when an import path does not exist on disk', async () => {
      const { service } = createHarness();
      const missingDir = join(workspaceDir, 'does/not/exist');

      await expect(service.validate(newUuid(), { importPaths: [missingDir] })).resolves.toEqual({
        importPaths: [
          {
            importPath: missingDir,
            isValid: false,
            reason: LibraryImportPathReason.NotFound,
            message: 'Path does not exist (ENOENT)',
          },
        ],
      });
    });

    it('reports NotAbsolute when an import path is relative', async () => {
      const { service } = createHarness();

      await expect(service.validate(newUuid(), { importPaths: ['relative/path'] })).resolves.toEqual({
        importPaths: [
          {
            importPath: 'relative/path',
            isValid: false,
            reason: LibraryImportPathReason.NotAbsolute,
            message: `Import path must be absolute, try ${resolve('relative/path')}`,
          },
        ],
      });
    });

    it('reports NotDirectory when an import path points to a regular file', async () => {
      const { service } = createHarness();
      const regularFile = await writeMediaStub(join(primaryImportDir, 'assetA.png'));

      await expect(service.validate(newUuid(), { importPaths: [regularFile] })).resolves.toEqual({
        importPaths: [
          {
            importPath: regularFile,
            isValid: false,
            reason: LibraryImportPathReason.NotDirectory,
            message: 'Not a directory',
          },
        ],
      });
    });
  });

  describe('library deletion', () => {
    it('soft-deletes an empty library and removes its record when the delete job runs', async () => {
      const { service, harness } = createHarness();
      const libraryRepo = harness.get(LibraryRepository);
      const library = await harness.provisionLibrary({ importPaths: [primaryImportDir] });

      await service.delete(library.id);

      // Soft-delete hides the library immediately while leaving the database row for the async cleanup job.
      await expect(libraryRepo.get(library.id)).resolves.toBeUndefined();
      await expect(libraryRepo.get(library.id, true)).resolves.toEqual(expect.objectContaining({ id: library.id }));
      expect(harness.getMock(JobRepository).queue).toHaveBeenCalledWith({
        name: JobName.LibraryDelete,
        data: { id: library.id },
      });

      await expect(service.handleDeleteLibrary({ id: library.id })).resolves.toBe(JobStatus.Success);
      await expect(libraryRepo.get(library.id, true)).resolves.toBeUndefined();
    });

    it('queues non-destructive asset deletions and preserves external files on disk', async () => {
      const { service, harness } = createHarness();
      const libraryRepo = harness.get(LibraryRepository);
      const jobMock = harness.getMock(JobRepository);
      const firstFile = await writeMediaStub(join(primaryImportDir, 'assetA.png'));
      const secondFile = await writeMediaStub(join(primaryImportDir, 'assetB.png'));
      const library = await harness.provisionLibrary({ importPaths: [primaryImportDir] });

      await harness.runFullScan(library.id);
      await expect(harness.listActiveAssetPaths(library.id)).resolves.toEqual([firstFile, secondFile].sort());

      await service.delete(library.id);
      await expect(libraryRepo.get(library.id)).resolves.toBeUndefined();

      jobMock.queueAll.mockClear();
      await expect(service.handleDeleteLibrary({ id: library.id })).resolves.toBe(JobStatus.Success);

      // Assets are queued for removal without unlinking originals; the library row stays until all asset rows clear.
      await expect(harness.listActiveAssetPaths(library.id)).resolves.toEqual([]);
      await expect(libraryRepo.get(library.id, true)).resolves.toEqual(expect.objectContaining({ id: library.id }));
      expect(jobMock.queueAll).toHaveBeenCalledWith([
        { name: JobName.AssetDelete, data: { id: expect.any(String), deleteOnDisk: false } },
        { name: JobName.AssetDelete, data: { id: expect.any(String), deleteOnDisk: false } },
      ]);

      expect(existsSync(firstFile)).toBe(true);
      expect(existsSync(secondFile)).toBe(true);
    });

    it('purges the library row only after removal starts and its last asset is gone (FL-2057)', async () => {
      const { service, harness } = createHarness();
      const libraryRepo = harness.get(LibraryRepository);
      await writeMediaStub(join(primaryImportDir, 'assetA.png'));
      const library = await harness.provisionLibrary({ importPaths: [primaryImportDir] });
      await harness.runFullScan(library.id);

      // Active libraries that are not marked for removal must never be purged.
      await expect(libraryRepo.deleteIfRemovedAndEmpty(library.id)).resolves.toBe(false);

      await service.delete(library.id);
      await service.handleDeleteLibrary({ id: library.id });
      await expect(libraryRepo.deleteIfRemovedAndEmpty(library.id)).resolves.toBe(false);
      await expect(libraryRepo.get(library.id, true)).resolves.toEqual(expect.objectContaining({ id: library.id }));

      await harness.database.deleteFrom('asset').where('libraryId', '=', library.id).execute();
      await expect(libraryRepo.deleteIfRemovedAndEmpty(library.id)).resolves.toBe(true);
      await expect(libraryRepo.get(library.id, true)).resolves.toBeUndefined();
    });
  });

  describe('library scanning', () => {
    it.each([false, true])(
      'settles queue interruption in PostgreSQL without overwriting a replacement claim (replacement=%s)',
      async (hasReplacementClaim) => {
        const { harness } = createHarness();
        const delayedFile = await writeMediaStub(join(primaryImportDir, 'late.jpg'));
        const library = await harness.provisionLibrary({ importPaths: [primaryImportDir] });
        const scanWorker = harness.buildScanWorker();
        const { operation } = await scanWorker.queue(library, { ownerId: library.ownerId, trigger: 'manual' });

        const operationRepo = new MediaOperationRepository(sharedDb);
        const originalToken = newUuid();
        await sharedDb
          .updateTable('media_operation')
          .set({
            status: MediaOperationStatus.Rendering,
            claimToken: originalToken,
            claimExpiresAt: new Date(Date.now() + 300_000),
          })
          .where('id', '=', operation.id)
          .execute();

        const claimedOperation = (await operationRepo.getForWorker(operation.id))!;
        const abortController = new AbortController();
        const abortReason = new Error('Stopped queue attempt');
        const progressSpy = vi.fn();

        const queueStore = new SqlQueueStore(sharedDb);
        const workerId = newUuid();
        const scanQueueName = `${QueueName.Library}-${operation.id}`;
        await queueStore.initialize([scanQueueName], workerId);
        await queueStore.enqueue([
          {
            name: JobName.LibraryScanRun,
            queue: scanQueueName,
            data: {},
            safeToRetry: false,
            sensitive: false,
            deadlineMs: 300_000,
          },
        ]);
        const [queueClaim] = await queueStore.claim(scanQueueName, workerId);

        const executionContext: QueueExecution = {
          claim: queueClaim,
          signal: abortController.signal,
          progressUnits: 0,
          progress: progressSpy,
          followups: [],
          adoptions: [],
          buffering: true,
        };

        const walkStarted = Promise.withResolvers<void>();
        const walkRelease = Promise.withResolvers<void>();
        let generatorClosed = false;
        const walkSpy = vi
          .spyOn(harness.get(StorageRepository), 'walkLibrary')
          .mockImplementationOnce(async function* () {
            try {
              walkStarted.resolve();
              await walkRelease.promise;
              yield [delayedFile];
            } finally {
              generatorClosed = true;
            }
          });

        const replacementToken = newUuid();
        const scanRun = queueExecution.run(executionContext, () => scanWorker.run(claimedOperation, originalToken));

        try {
          await walkStarted.promise;
          abortController.abort(abortReason);

          // Negative control: normal SQL execution inside the aborted context must reject with the abort reason.
          await queueExecution.run(executionContext, async () => {
            await expect(
              operationRepo.fail(
                operation.id,
                originalToken,
                {
                  error: 'old direct interruption path',
                  errorCode: 'library_scan_interrupted',
                },
                { retry: false },
              ),
            ).rejects.toThrow(abortReason);
          });

          const preReleaseRow = await operationRepo.getForWorker(operation.id);
          expect(preReleaseRow).toMatchObject({
            status: MediaOperationStatus.Rendering,
            claimToken: originalToken,
          });

          if (hasReplacementClaim) {
            await sharedDb
              .updateTable('media_operation')
              .set({ claimToken: replacementToken })
              .where('id', '=', operation.id)
              .execute();
          }

          walkRelease.resolve();
          await scanRun;
          expect(generatorClosed).toBe(true);

          const settledRow = await operationRepo.getForWorker(operation.id);
          expect(settledRow).toMatchObject(
            hasReplacementClaim
              ? {
                  status: MediaOperationStatus.Rendering,
                  claimToken: replacementToken,
                  errorCode: null,
                }
              : {
                  // FL-1409: an interrupted scan attempt re-queues itself for a single automatic retry.
                  status: MediaOperationStatus.Queued,
                  errorCode: 'library_scan_interrupted',
                  claimToken: null,
                  claimExpiresAt: null,
                  retryAt: expect.any(Date),
                  autoRetries: 1,
                },
          );

          await expect(harness.listActiveAssetPaths(library.id)).resolves.toEqual([]);
          expect(harness.getMock(JobRepository).queueAll).not.toHaveBeenCalled();
          expect(progressSpy).not.toHaveBeenCalled();

          await queueExecution.run(executionContext, async () => {
            await expect(sharedDb.selectFrom('media_operation').select('id').execute()).rejects.toThrow(abortReason);
          });
        } finally {
          walkRelease.resolve();
          await scanRun;
          walkSpy.mockRestore();
        }
      },
    );

    it('imports a single newly discovered asset', async () => {
      const { harness } = createHarness();
      const mediaPath = await writeMediaStub(join(primaryImportDir, 'assetA.png'));
      const library = await harness.provisionLibrary({ importPaths: [primaryImportDir] });

      await harness.runFullScan(library.id);

      await expect(harness.listActiveAssetPaths(library.id)).resolves.toEqual([mediaPath]);
    });

    it('discovers assets across multiple configured import paths', async () => {
      const { harness } = createHarness();
      const firstDir = join(offlineRootDir, 'directoryA');
      const secondDir = join(offlineRootDir, 'directoryB');
      const firstAsset = await writeMediaStub(join(firstDir, 'assetA.png'));
      const secondAsset = await writeMediaStub(join(secondDir, 'assetB.png'));
      const library = await harness.provisionLibrary({ importPaths: [firstDir, secondDir] });

      await harness.runFullScan(library.id);

      await expect(harness.listActiveAssetPaths(library.id)).resolves.toEqual([firstAsset, secondAsset].sort());
    });

    // Root bypasses POSIX write bits, so a 0555 directory simulates a read-only mount only for non-root runs.
    it.skipIf(process.getuid?.() === 0).each([true, false])(
      'sets the library readOnly flag based on import directory writability (writable=%s)',
      async (isWritable) => {
        const { harness } = createHarness();
        const mediaPath = await writeMediaStub(join(primaryImportDir, 'assetA.png'));
        const library = await harness.provisionLibrary({ importPaths: [primaryImportDir] });

        if (!isWritable) {
          await chmod(primaryImportDir, 0o555);
        }
        try {
          await harness.runFullScan(library.id);
        } finally {
          await chmod(primaryImportDir, 0o755);
        }

        await expect(harness.listActiveAssetPaths(library.id)).resolves.toEqual([mediaPath]);
        await expect(harness.get(LibraryRepository).get(library.id)).resolves.toMatchObject({
          readOnly: !isWritable,
        });
      },
    );

    it('scans multiple import paths whose folder names contain commas', async () => {
      const { harness } = createHarness();
      const dirA = join(offlineRootDir, 'folder, a');
      const dirB = join(offlineRootDir, 'folder, b');
      const firstAsset = await writeMediaStub(join(dirA, 'assetA.png'));
      const secondAsset = await writeMediaStub(join(dirB, 'assetB.png'));
      const library = await harness.provisionLibrary({ importPaths: [dirA, dirB] });

      await harness.runFullScan(library.id);

      await expect(harness.listActiveAssetPaths(library.id)).resolves.toEqual([firstAsset, secondAsset].sort());
    });

    it('scans multiple import paths whose folder names contain curly braces', async () => {
      const { harness } = createHarness();
      const dirA = join(offlineRootDir, 'folder{ a');
      const dirB = join(offlineRootDir, 'folder} b');
      const firstAsset = await writeMediaStub(join(dirA, 'assetA.png'));
      const secondAsset = await writeMediaStub(join(dirB, 'assetB.png'));
      const library = await harness.provisionLibrary({ importPaths: [dirA, dirB] });

      await harness.runFullScan(library.id);

      await expect(harness.listActiveAssetPaths(library.id)).resolves.toEqual([firstAsset, secondAsset].sort());
    });

    it.each(SPECIAL_IMPORT_PATH_CHARS)('scans multiple import paths containing "%s"', async (specialChar) => {
      const { harness } = createHarness();
      const dirOne = join(offlineRootDir, `folder${specialChar}1`);
      const dirTwo = join(offlineRootDir, `folder${specialChar}2`);
      const firstAsset = await writeMediaStub(join(dirOne, 'asset1.png'));
      const secondAsset = await writeMediaStub(join(dirTwo, 'asset2.png'));
      const library = await harness.provisionLibrary({ importPaths: [dirOne, dirTwo] });

      await harness.runFullScan(library.id);

      await expect(harness.listActiveAssetPaths(library.id)).resolves.toEqual([firstAsset, secondAsset].sort());
    });

    it('skips files matched by a single exclusion pattern', async () => {
      const { harness } = createHarness();
      await writeMediaStub(join(offlineRootDir, 'directoryA/assetA.png'));
      const keptAsset = await writeMediaStub(join(offlineRootDir, 'directoryB/assetB.png'));
      const library = await harness.provisionLibrary({
        importPaths: [offlineRootDir],
        exclusionPatterns: ['**/directoryA/**'],
      });

      await harness.runFullScan(library.id);

      await expect(harness.listActiveAssetPaths(library.id)).resolves.toEqual([keptAsset]);
    });

    it('skips files matched by multiple exclusion patterns', async () => {
      const { harness } = createHarness();
      await writeMediaStub(join(offlineRootDir, 'directoryA/assetA.png'));
      await writeMediaStub(join(offlineRootDir, 'directoryB/assetB.png'));
      const library = await harness.provisionLibrary({
        importPaths: [offlineRootDir],
        exclusionPatterns: ['**/directoryA/**', '**/directoryB/**'],
      });

      await harness.runFullScan(library.id);

      await expect(harness.listActiveAssetPaths(library.id)).resolves.toEqual([]);
    });

    it('marks previously imported assets offline as exclusion patterns are tightened', async () => {
      const { service, harness } = createHarness();
      const firstAsset = await writeMediaStub(join(offlineRootDir, 'directoryA/assetA.png'));
      const secondAsset = await writeMediaStub(join(offlineRootDir, 'directoryB/assetB.png'));
      const library = await harness.provisionLibrary({ importPaths: [offlineRootDir] });

      await harness.runFullScan(library.id);
      await expect(harness.listActiveAssetPaths(library.id)).resolves.toEqual([firstAsset, secondAsset].sort());

      await service.update(library.id, { exclusionPatterns: ['**/directoryA/**'] });
      await harness.runFullScan(library.id);
      await expect(harness.listActiveAssetPaths(library.id)).resolves.toEqual([secondAsset]);

      await service.update(library.id, { exclusionPatterns: ['**/directoryA/**', '**/directoryB/**'] });
      await harness.runFullScan(library.id);
      await expect(harness.listActiveAssetPaths(library.id)).resolves.toEqual([]);
    });

    it('applies exclusion patterns accurately across multiple trailing-slash import paths', async () => {
      const { service, harness } = createHarness();
      const firstRoot = join(offlineRootDir, 'exclusion');
      const secondRoot = join(offlineRootDir, 'exclusion2');
      const keptFirst = await writeMediaStub(join(firstRoot, 'asset1.png'));
      const rawNested = await writeMediaStub(join(firstRoot, 'Raw/asset2.png'));
      const keptSecond = await writeMediaStub(join(secondRoot, 'asset3.png'));
      const library = await harness.provisionLibrary({ importPaths: [`${firstRoot}/`, `${secondRoot}/`] });

      // Repeated scans without configuration changes must stay idempotent.
      const expectedAll = [keptFirst, rawNested, keptSecond].sort();
      await harness.runFullScan(library.id);
      await expect(harness.listActiveAssetPaths(library.id)).resolves.toEqual(expectedAll);
      await harness.runFullScan(library.id);
      await expect(harness.listActiveAssetPaths(library.id)).resolves.toEqual(expectedAll);

      await service.update(library.id, { exclusionPatterns: ['**/Raw/**'] });
      await harness.runFullScan(library.id);
      await expect(harness.listActiveAssetPaths(library.id)).resolves.toEqual([keptFirst, keptSecond].sort());
    });

    it('fails without offlining existing assets when an import directory disappears (FL-78)', async () => {
      const { harness } = createHarness();
      const presentDir = join(offlineRootDir, 'present');
      const unmountedDir = join(offlineRootDir, 'unmounted');
      const presentAsset = await writeMediaStub(join(presentDir, 'asset1.png'));
      const unmountedAsset = await writeMediaStub(join(unmountedDir, 'asset2.png'));
      const library = await harness.provisionLibrary({ importPaths: [presentDir, unmountedDir] });

      await harness.runFullScan(library.id);
      await expect(harness.listActiveAssetPaths(library.id)).resolves.toEqual([presentAsset, unmountedAsset].sort());

      await rm(unmountedDir, { recursive: true, force: true });
      const result = await harness.runFullScan(library.id);

      expect(result).toEqual(
        expect.objectContaining({
          status: MediaOperationStatus.Failed,
          errorCode: 'library_source_unavailable',
          error: expect.stringContaining(unmountedDir),
          autoRetries: 0,
          retryAt: null,
          claimToken: null,
          claimExpiresAt: null,
        }),
      );
      await expect(harness.listActiveAssetPaths(library.id)).resolves.toEqual([presentAsset, unmountedAsset].sort());
    });

    it('fails without offlining existing assets when a previously populated folder becomes empty (FL-78)', async () => {
      const { harness } = createHarness();
      const firstAsset = await writeMediaStub(join(primaryImportDir, 'asset1.png'));
      const secondAsset = await writeMediaStub(join(primaryImportDir, 'asset2.png'));
      const library = await harness.provisionLibrary({ importPaths: [primaryImportDir] });
      await harness.runFullScan(library.id);

      // Removing every file simulates an unmounted share leaving behind an empty mount point.
      await rm(firstAsset);
      await rm(secondAsset);
      const result = await harness.runFullScan(library.id);

      expect(result).toEqual(expect.objectContaining({ errorCode: 'library_source_empty' }));
      await expect(harness.listActiveAssetPaths(library.id)).resolves.toEqual([firstAsset, secondAsset].sort());
    });

    it('marks an individually deleted file offline while its import directory remains populated (FL-78)', async () => {
      const { harness } = createHarness();
      const retainedAsset = await writeMediaStub(join(primaryImportDir, 'asset1.png'));
      const deletedAsset = await writeMediaStub(join(primaryImportDir, 'asset2.png'));
      const library = await harness.provisionLibrary({ importPaths: [primaryImportDir] });
      await harness.runFullScan(library.id);

      await rm(deletedAsset);
      const result = await harness.runFullScan(library.id);

      expect(result).toEqual(expect.objectContaining({ status: MediaOperationStatus.Completed }));
      await expect(harness.listActiveAssetPaths(library.id)).resolves.toEqual([retainedAsset]);
      await expect(harness.get(LibraryRepository).get(library.id)).resolves.toEqual(
        expect.objectContaining({ refreshedAt: expect.any(Date) }),
      );
    });

    it('coalesces concurrent scan queue requests into a single pending operation (FL-78)', async () => {
      const { harness } = createHarness();
      await writeMediaStub(join(primaryImportDir, 'asset1.png'));
      const library = await harness.provisionLibrary({ importPaths: [primaryImportDir] });
      const scanWorker = harness.buildScanWorker();

      const [firstAttempt, secondAttempt] = await Promise.all([
        scanWorker.queue(library, { ownerId: library.ownerId, trigger: 'manual' }),
        scanWorker.queue(library, { ownerId: library.ownerId, trigger: 'manual' }),
      ]);

      expect([firstAttempt.created, secondAttempt.created].filter(Boolean)).toHaveLength(1);
      expect(firstAttempt.operation.id).toBe(secondAttempt.operation.id);
      await scanWorker.drain();
    });

    it.each(SPECIAL_EXCLUSION_CHARS)('honors exclusion patterns containing "%s"', async (specialChar) => {
      const { service, harness } = createHarness();
      const scanRoot = join(offlineRootDir, 'exclusion');
      const targetFolder = `${specialChar}folder`;
      const visibleAsset = await writeMediaStub(join(scanRoot, 'asset1.png'));
      const excludedAsset = await writeMediaStub(join(scanRoot, targetFolder, 'asset2.png'));
      const library = await harness.provisionLibrary({ importPaths: [scanRoot] });

      await harness.runFullScan(library.id);
      await expect(harness.listActiveAssetPaths(library.id)).resolves.toEqual([visibleAsset, excludedAsset].sort());

      await service.update(library.id, { exclusionPatterns: [`**/${targetFolder}/**`] });
      await harness.runFullScan(library.id);
      await expect(harness.listActiveAssetPaths(library.id)).resolves.toEqual([visibleAsset]);
    });
  });

  describe('settings-driven asset offlining', () => {
    it('marks an active asset offline when its path falls outside configured import paths', async () => {
      const { harness } = createHarness();
      const assetRepo = harness.get(AssetRepository);
      const library = await harness.provisionLibrary({ importPaths: [primaryImportDir] });
      const externalFile = await writeMediaStub(join(outsideRootDir, 'offline.png'));
      const asset = await harness.seedExternalAsset({
        ownerId: library.ownerId,
        libraryId: library.id,
        originalPath: externalFile,
        isOffline: false,
        status: AssetStatus.Active,
      });

      await mkdir(primaryImportDir, { recursive: true });
      await expect(harness.runFullScan(library.id)).resolves.toEqual(
        expect.objectContaining({ status: MediaOperationStatus.Completed }),
      );

      await assertAssetOfflineState(assetRepo, asset.id, { isOffline: true, deleted: true });
    });

    it('marks an active asset offline when its path matches an exclusion pattern', async () => {
      const { harness } = createHarness();
      const assetRepo = harness.get(AssetRepository);
      const library = await harness.provisionLibrary({
        importPaths: [offlineRootDir],
        exclusionPatterns: ['**/excluded/**'],
      });
      const excludedFile = await writeMediaStub(join(excludedSubDir, 'offline.png'));
      const asset = await harness.seedExternalAsset({
        ownerId: library.ownerId,
        libraryId: library.id,
        originalPath: excludedFile,
        isOffline: false,
        status: AssetStatus.Active,
      });

      await mkdir(primaryImportDir, { recursive: true });
      await expect(harness.runFullScan(library.id)).resolves.toEqual(
        expect.objectContaining({ status: MediaOperationStatus.Completed }),
      );

      await assertAssetOfflineState(assetRepo, asset.id, { isOffline: true, deleted: true });
    });
  });

  describe('existing asset reconciliation during scan', () => {
    it('marks an active asset offline when its underlying file is absent from disk', async () => {
      const { harness } = createHarness();
      const assetRepo = harness.get(AssetRepository);
      const library = await harness.provisionLibrary({ importPaths: [primaryImportDir] });
      const missingAsset = await harness.seedExternalAsset({
        ownerId: library.ownerId,
        libraryId: library.id,
        // File intentionally omitted while another file keeps the import folder populated.
        originalPath: join(primaryImportDir, 'offline.png'),
        isOffline: false,
        status: AssetStatus.Active,
      });
      await writeMediaStub(join(primaryImportDir, 'still-here.png'));

      await expect(harness.runFullScan(library.id)).resolves.toEqual(
        expect.objectContaining({ status: MediaOperationStatus.Completed }),
      );

      await assertAssetOfflineState(assetRepo, missingAsset.id, { isOffline: true, deleted: true });
    });

    it('keeps an active asset online when its file is present and unexcluded', async () => {
      const { harness } = createHarness();
      const assetRepo = harness.get(AssetRepository);
      const library = await harness.provisionLibrary({
        importPaths: [offlineRootDir],
        exclusionPatterns: ['**/excluded/**'],
      });
      const presentFile = await writeMediaStub(join(primaryImportDir, 'online.png'));
      const asset = await harness.seedExternalAsset({
        ownerId: library.ownerId,
        libraryId: library.id,
        originalPath: presentFile,
        fileModifiedAt: FIXED_MTIME,
        isOffline: false,
        status: AssetStatus.Active,
      });

      await expect(harness.runFullScan(library.id)).resolves.toEqual(
        expect.objectContaining({ status: MediaOperationStatus.Completed }),
      );

      await assertAssetOfflineState(assetRepo, asset.id, { isOffline: false, deleted: false });
    });

    it('restores an offline asset to online when its file reappears inside an import path', async () => {
      const { harness } = createHarness();
      const assetRepo = harness.get(AssetRepository);
      const library = await harness.provisionLibrary({ importPaths: [primaryImportDir] });
      const restoredFile = await writeMediaStub(join(primaryImportDir, 'offline.png'));
      const asset = await harness.seedExternalAsset({
        ownerId: library.ownerId,
        libraryId: library.id,
        originalPath: restoredFile,
        isOffline: true,
        deletedAt: new Date(),
        status: AssetStatus.Active,
      });

      await expect(harness.runFullScan(library.id)).resolves.toEqual(
        expect.objectContaining({ status: MediaOperationStatus.Completed }),
      );

      await assertAssetOfflineState(assetRepo, asset.id, { isOffline: false, deleted: false });
    });

    it('keeps an offline asset offline when its file exists but matches an exclusion pattern', async () => {
      const { harness } = createHarness();
      const assetRepo = harness.get(AssetRepository);
      const library = await harness.provisionLibrary({
        importPaths: [offlineRootDir],
        exclusionPatterns: ['**/excluded/**'],
      });
      const excludedFile = await writeMediaStub(join(excludedSubDir, 'offline.png'));
      const asset = await harness.seedExternalAsset({
        ownerId: library.ownerId,
        libraryId: library.id,
        originalPath: excludedFile,
        isOffline: true,
        deletedAt: new Date(),
        status: AssetStatus.Active,
      });

      await expect(harness.runFullScan(library.id)).resolves.toEqual(
        expect.objectContaining({ status: MediaOperationStatus.Completed }),
      );

      await assertAssetOfflineState(assetRepo, asset.id, { isOffline: true, deleted: true });
    });

    it('keeps an offline asset offline when its file sits outside all configured import paths', async () => {
      const { harness } = createHarness();
      const assetRepo = harness.get(AssetRepository);
      const library = await harness.provisionLibrary({ importPaths: [primaryImportDir] });
      const outsideFile = await writeMediaStub(join(outsideRootDir, 'offline.png'));
      const asset = await harness.seedExternalAsset({
        ownerId: library.ownerId,
        libraryId: library.id,
        originalPath: outsideFile,
        isOffline: true,
        deletedAt: new Date(),
        status: AssetStatus.Active,
      });
      await mkdir(primaryImportDir, { recursive: true });

      await expect(harness.runFullScan(library.id)).resolves.toEqual(
        expect.objectContaining({ status: MediaOperationStatus.Completed }),
      );

      await assertAssetOfflineState(assetRepo, asset.id, { isOffline: true, deleted: true });
    });

    it('marks a trashed asset offline when its file is missing from disk', async () => {
      const { harness } = createHarness();
      const assetRepo = harness.get(AssetRepository);
      const library = await harness.provisionLibrary({ importPaths: [primaryImportDir] });
      const trashedAsset = await harness.seedExternalAsset({
        ownerId: library.ownerId,
        libraryId: library.id,
        originalPath: join(primaryImportDir, 'offline.png'),
        isOffline: false,
        deletedAt: new Date(),
        status: AssetStatus.Trashed,
      });
      await mkdir(primaryImportDir, { recursive: true });

      await expect(harness.runFullScan(library.id)).resolves.toEqual(
        expect.objectContaining({ status: MediaOperationStatus.Completed }),
      );

      await assertAssetOfflineState(assetRepo, trashedAsset.id, { isOffline: true, deleted: true });
    });

    it('brings a trashed offline asset back online while keeping its trashed deletedAt timestamp', async () => {
      const { harness } = createHarness();
      const assetRepo = harness.get(AssetRepository);
      const library = await harness.provisionLibrary({ importPaths: [primaryImportDir] });
      const restoredFile = await writeMediaStub(join(primaryImportDir, 'offline.png'));
      const trashedAsset = await harness.seedExternalAsset({
        ownerId: library.ownerId,
        libraryId: library.id,
        originalPath: restoredFile,
        isOffline: true,
        deletedAt: new Date(),
        status: AssetStatus.Trashed,
      });

      await expect(harness.runFullScan(library.id)).resolves.toEqual(
        expect.objectContaining({ status: MediaOperationStatus.Completed }),
      );

      await assertAssetOfflineState(assetRepo, trashedAsset.id, { isOffline: false, deleted: true });
    });

    it('enqueues a SidecarCheck job in PostgreSQL when an existing asset file has a newer mtime', async () => {
      const { harness } = createHarness();
      const library = await harness.provisionLibrary({ importPaths: [primaryImportDir] });
      const rawFilePath = await copyFixtureMedia(RAW_SAMPLE_PATH, join(primaryImportDir, 'glarus.nef'));
      const asset = await harness.seedExternalAsset({
        ownerId: library.ownerId,
        libraryId: library.id,
        originalPath: rawFilePath,
        // Stored mtime predates the file on disk by 1 second.
        fileModifiedAt: new Date(FIXED_MTIME.valueOf() - 1000),
        isOffline: false,
        status: AssetStatus.Active,
      });

      await expect(harness.runFullScan(library.id)).resolves.toEqual(
        expect.objectContaining({ status: MediaOperationStatus.Completed }),
      );

      // FL-1265: scan batches persist processing intents directly into the SQL job queue.
      const { rows: persistedJobs } = await sql`select name, data from job
        where "rootItemKey"=${asset.id} and name=${JobName.SidecarCheck}`.execute(harness.database);
      expect(persistedJobs).toEqual([
        { name: JobName.SidecarCheck, data: expect.objectContaining({ id: asset.id, source: 'upload' }) },
      ]);
      expect(harness.getMock(JobRepository).queueAll).not.toHaveBeenCalled();
    });

    it('does not enqueue sidecar checks when an existing asset file is unchanged', async () => {
      const { harness } = createHarness();
      const jobMock = harness.getMock(JobRepository);
      const library = await harness.provisionLibrary({ importPaths: [primaryImportDir] });
      const rawFilePath = await copyFixtureMedia(RAW_SAMPLE_PATH, join(primaryImportDir, 'glarus.nef'));

      await harness.seedExternalAsset({
        ownerId: library.ownerId,
        libraryId: library.id,
        originalPath: rawFilePath,
        fileModifiedAt: FIXED_MTIME,
        isOffline: false,
        status: AssetStatus.Active,
      });

      await expect(harness.runFullScan(library.id)).resolves.toEqual(
        expect.objectContaining({ status: MediaOperationStatus.Completed }),
      );

      expect(jobMock.queueAll).not.toHaveBeenCalled();
    });
  });

  describe('file sync job handling', () => {
    it('queues SidecarCheck jobs for newly synchronized assets', async () => {
      const { service, harness } = createHarness();
      const jobMock = harness.getMock(JobRepository);
      const library = await harness.provisionLibrary({ importPaths: [primaryImportDir] });
      const rawFilePath = await copyFixtureMedia(RAW_SAMPLE_PATH, join(primaryImportDir, 'glarus.nef'));

      await expect(
        service.handleSyncFiles({
          libraryId: library.id,
          paths: [rawFilePath],
          progressCounter: 1,
        }),
      ).resolves.toBe(JobStatus.Success);

      expect(jobMock.queueAll).toHaveBeenCalledWith([
        expect.objectContaining({
          name: JobName.SidecarCheck,
          data: expect.objectContaining({ id: expect.any(String) }),
        }),
      ]);
    });
  });

  describe('library removal review (FL-78)', () => {
    it('summarizes affected assets and albums and confirms removal without deleting original files', async () => {
      const { service, harness } = createHarness();
      const firstFile = await writeMediaStub(join(primaryImportDir, 'asset1.png'));
      await writeMediaStub(join(primaryImportDir, 'asset2.png'));
      const library = await harness.provisionLibrary({ importPaths: [primaryImportDir] });
      await harness.runFullScan(library.id);

      const [{ id: importedAssetId }] = await harness.database
        .selectFrom('asset')
        .select('id')
        .where('originalPath', '=', firstFile)
        .execute();
      const { album } = await harness.newAlbum({ ownerId: library.ownerId });
      await harness.newAlbumAsset({ albumId: album.id, assetId: importedAssetId });

      const review = await service.getRemovalReview(library.id);

      expect(review).toEqual(
        expect.objectContaining({ total: 2, photos: 2, albums: 1, sharedLinks: 0, originalsKept: true }),
      );

      await service.remove(factory.auth(), library.id, {
        reviewToken: review.reviewToken,
        confirmName: library.name,
      });
      await expect(harness.get(LibraryRepository).get(library.id)).resolves.toBeUndefined();
      expect(existsSync(firstFile)).toBe(true);
    });
  });

  describe('scan claim mutation fence', () => {
    const createClaimedScanFixture = async () => {
      const { harness } = createHarness();
      const library = await harness.provisionLibrary({ importPaths: [primaryImportDir] });
      const { operation } = await harness.buildScanWorker().queue(library, {
        ownerId: library.ownerId,
        trigger: 'manual',
      });
      const operationRepo = new MediaOperationRepository(sharedDb);
      const claimToken = newUuid();

      await sharedDb
        .updateTable('media_operation')
        .set({
          status: MediaOperationStatus.Rendering,
          claimToken,
          claimExpiresAt: new Date(Date.now() + 60_000),
        })
        .where('id', '=', operation.id)
        .execute();

      return {
        harness,
        library,
        operationRepo,
        claim: {
          operationId: operation.id,
          claimToken,
          libraryId: library.id,
          fingerprint: libraryPathsFingerprint(library),
        },
      };
    };

    it.each<FenceInvalidationReason>(['replacement', 'expired', 'cancelled', 'paths', 'removed', 'owner'])(
      'blocks asset mutations once the claim is invalidated by %s',
      async (invalidationReason) => {
        const { harness, library, claim } = await createClaimedScanFixture();

        const invalidateByReason: Record<FenceInvalidationReason, () => Promise<unknown>> = {
          replacement: () =>
            sharedDb
              .updateTable('media_operation')
              .set({ claimToken: newUuid() })
              .where('id', '=', claim.operationId)
              .execute(),
          expired: () =>
            sharedDb
              .updateTable('media_operation')
              .set({ claimExpiresAt: new Date(0) })
              .where('id', '=', claim.operationId)
              .execute(),
          cancelled: () =>
            sharedDb
              .updateTable('media_operation')
              .set({ status: MediaOperationStatus.Cancelling })
              .where('id', '=', claim.operationId)
              .execute(),
          paths: () => harness.get(LibraryRepository).update(library.id, { importPaths: ['/different'] }),
          removed: () => harness.get(LibraryRepository).softDelete(library.id),
          owner: () =>
            sharedDb.updateTable('user').set({ deletedAt: new Date() }).where('id', '=', library.ownerId).execute(),
        };

        await invalidateByReason[invalidationReason]();

        const mutationCallback = vi.fn().mockResolvedValue(true);
        await harness.get(LibraryRepository).withScanClaim(claim, mutationCallback);
        expect(mutationCallback).not.toHaveBeenCalled();
      },
    );

    it('extends the scan lease only when the batch requests leaseMs (FL-1590)', async () => {
      const { harness, claim } = await createClaimedScanFixture();
      const initialExpiryMs = await readClaimExpiryMs(sharedDb, claim.operationId);

      // Omitting leaseMs leaves the existing claim expiration untouched.
      await harness.get(LibraryRepository).withScanClaim(claim, () => Promise.resolve(true));
      expect(await readClaimExpiryMs(sharedDb, claim.operationId)).toBe(initialExpiryMs);

      await expect(
        harness.get(LibraryRepository).withScanClaim({ ...claim, leaseMs: 300_000 }, () => Promise.resolve(true)),
      ).resolves.toEqual({ value: true });
      expect(await readClaimExpiryMs(sharedDb, claim.operationId)).toBeGreaterThan(initialExpiryMs + 200_000);
    });

    it('computes renewed lease expiry from lock acquisition time rather than wait start (FL-1590)', async () => {
      const { harness, claim } = await createClaimedScanFixture();
      const lockAcquired = Promise.withResolvers<void>();
      const releaseLock = Promise.withResolvers<void>();

      const lockHolder = sharedDb.transaction().execute(async (tx) => {
        await sql`select id from media_operation where id = ${claim.operationId}::uuid for update`.execute(tx);
        lockAcquired.resolve();
        await releaseLock.promise;
      });
      await lockAcquired.promise;

      const pendingBatch = harness
        .get(LibraryRepository)
        .withScanClaim({ ...claim, leaseMs: 120_000 }, () => Promise.resolve(true));

      // Keep the batch blocked on the row lock before releasing it.
      await new Promise((done) => setTimeout(done, 1500));
      const lockReleasedAt = Date.now();
      releaseLock.resolve();

      await lockHolder;
      await expect(pendingBatch).resolves.toEqual({ value: true });

      const renewedExpiryMs = await readClaimExpiryMs(sharedDb, claim.operationId);
      expect(renewedExpiryMs).toBeGreaterThanOrEqual(lockReleasedAt + 120_000 - 250);
    });

    it('rolls back inserted assets when the claimed batch callback throws', async () => {
      const { harness, library, claim } = await createClaimedScanFixture();

      await expect(
        harness.get(LibraryRepository).withScanClaim(claim, async (scopedAssetRepo) => {
          await scopedAssetRepo.createAll([
            libraryAssetFromFile(
              { path: join(primaryImportDir, 'file.jpg'), mtime: new Date() },
              { ownerId: library.ownerId, libraryId: library.id },
              () => Buffer.from('checksum'),
              false,
            ),
          ]);
          throw new Error('abort batch');
        }),
      ).rejects.toThrow('abort batch');

      expect(await harness.get(AssetRepository).getLibraryAssetCount(library.id)).toBe(0);
    });

    it('prevents a stale claim token from cancelling a replacement scan attempt', async () => {
      const { operationRepo, claim } = await createClaimedScanFixture();
      const replacementToken = newUuid();

      await sharedDb
        .updateTable('media_operation')
        .set({ claimToken: replacementToken })
        .where('id', '=', claim.operationId)
        .execute();

      const operationRow = await sharedDb
        .selectFrom('media_operation')
        .selectAll()
        .where('id', '=', claim.operationId)
        .executeTakeFirstOrThrow();

      expect(
        await operationRepo.requestCancel(claim.operationId, operationRow.ownerId, claim.claimToken),
      ).toBeUndefined();
      expect(await operationRepo.getForOwner(claim.operationId, operationRow.ownerId)).toMatchObject({
        claimToken: replacementToken,
        status: MediaOperationStatus.Rendering,
        cancelRequestedAt: null,
      });
    });
  });

  describe('managed upload statistics (FL-78)', () => {
    it('omits locked originals from both external library and managed upload byte totals', async () => {
      const { harness } = createHarness();
      const assetRepo = harness.get(AssetRepository);
      const library = await harness.provisionLibrary();

      for (const targetLibraryId of [null, library.id]) {
        const label = targetLibraryId ?? 'managed';
        const { asset: lockedAsset } = await harness.newAsset({
          ownerId: library.ownerId,
          libraryId: targetLibraryId,
          originalPath: `/test/${label}.jpg`,
        });
        await assetRepo.upsertExif({
          exif: { assetId: lockedAsset.id!, fileSizeInByte: 1234 },
          lockedPropertiesBehavior: 'override',
        });
        await assetRepo.lock([lockedAsset.id!], AssetLockReason.Marked, library.ownerId);

        const { asset: visibleAsset } = await harness.newAsset({
          ownerId: library.ownerId,
          libraryId: targetLibraryId,
          originalPath: `/test/${label}-visible.jpg`,
        });
        await assetRepo.upsertExif({
          exif: { assetId: visibleAsset.id!, fileSizeInByte: 567 },
          lockedPropertiesBehavior: 'override',
        });
      }

      const libraryRepo = harness.get(LibraryRepository);
      expect(await libraryRepo.getStatistics(library.id)).toMatchObject({
        total: 1,
        usage: 567,
        usagePhysical: 567,
      });
      const managedRow = (await libraryRepo.getManagedUploadStatistics()).find(
        (entry) => entry.ownerId === library.ownerId,
      );
      expect(managedRow).toMatchObject({
        total: 1,
        usage: 567,
        usagePhysical: 567,
      });
    });

    it('reports lastAddedAt from the latest unlocked upload and ignores locked items', async () => {
      const { harness } = createHarness();
      const library = await harness.provisionLibrary();
      const libraryRepo = harness.get(LibraryRepository);

      const initialStats = (await libraryRepo.getManagedUploadStatistics()).find(
        (entry) => entry.ownerId === library.ownerId,
      );
      expect(initialStats?.lastAddedAt).toBeNull();

      const { asset: unlockedAsset } = await harness.newAsset({
        ownerId: library.ownerId,
        originalPath: '/test/older.jpg',
      });
      const { asset: lockedAsset } = await harness.newAsset({
        ownerId: library.ownerId,
        originalPath: '/test/locked.jpg',
      });
      await harness.get(AssetRepository).lock([lockedAsset.id!], AssetLockReason.Marked, library.ownerId);

      const unlockedRow = await sharedDb
        .selectFrom('asset')
        .select('createdAt')
        .where('id', '=', unlockedAsset.id!)
        .executeTakeFirstOrThrow();

      const updatedStats = (await libraryRepo.getManagedUploadStatistics()).find(
        (entry) => entry.ownerId === library.ownerId,
      );
      expect(updatedStats?.lastAddedAt).toEqual(new Date(unlockedRow.createdAt));
    });

    it('counts managed uploads per account while excluding external library assets', async () => {
      const { service, harness } = createHarness();
      await writeMediaStub(join(primaryImportDir, 'asset1.png'));
      const library = await harness.provisionLibrary({ importPaths: [primaryImportDir] });
      await harness.runFullScan(library.id);
      await harness.newAsset({ ownerId: library.ownerId });

      const managedUploads = await service.getManagedUploads();

      expect(managedUploads.find((entry) => entry.ownerId === library.ownerId)).toEqual(
        expect.objectContaining({ photos: 1, total: 1 }),
      );
    });
  });
});
