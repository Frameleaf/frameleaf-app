import { serverVersion } from 'src/constants.js';
import { DatabaseExtension, DatabaseLock, VectorIndex } from 'src/enum.js';
import { DatabaseService as TargetDatabaseService } from 'src/services/database.service.js';
import {
  type LibraryFingerprintCounts,
  UPGRADE_FINGERPRINT_KEY,
  type UpgradeFingerprintState,
} from 'src/utils/library-fingerprint.js';
import { RECLAIM_LIMITS } from 'src/utils/table-space.js';
import { type ServiceMocks, newTestService } from 'test/utils.js';
// DatabaseService unit suite
describe('DatabaseService', runDatabaseServiceSpecs);
function runDatabaseServiceSpecs() {
  let service!: TargetDatabaseService;
  let deps!: ServiceMocks;
  beforeEach(resetDatabaseMocks);
  function resetDatabaseMocks() {
    ({ sut: service, mocks: deps } = newTestService(TargetDatabaseService));
    deps.database.getPostgresVersion.mockResolvedValue('19.0 (Debian 19.0-2.pgdg12+1)');
    deps.database.getPostgresVersionRange.mockReturnValue('>=19.0.0 <20.0.0');
    deps.database.getExtensionVersionRange.mockReturnValue('>=0.8.7 <0.9.0');
    const pgvector = {
      name: DatabaseExtension.Vector as const,
      installedVersion: '0.8.7',
      availableVersion: '0.8.7',
    };
    deps.database.getExtensionVersions.mockResolvedValue([pgvector]);
  }
  describe('FL-954 pre-upgrade library fingerprint', () => {
    const targetVersion = serverVersion.toString();
    const configuredRoot = {
      kind: 'library' as const,
      name: 'Family archive',
      path: '/mnt/photos',
      sentinelId: 'abcdefgh',
    };
    const sampleCounts: LibraryFingerprintCounts = {
      total: 600,
      newestAt: '2027-01-04T18:30:00.000Z',
      byType: { IMAGE: 600 },
      byOwner: { 'owner-1': 600 },
      byLibrary: { 'library-1': 600 },
      tables: { asset: 600, user: 1, album: 3, person: 9, asset_face: 80, smart_search: 600 },
      roots: [{ path: '/mnt/photos', assets: 600, folders: { '2024': 600 } }],
    };
    let fingerprintState: UpgradeFingerprintState | null;
    beforeEach(() => {
      fingerprintState = { roots: [configuredRoot] };
      deps.systemMetadata.get.mockImplementation((key: string) =>
        Promise.resolve(key === UPGRADE_FINGERPRINT_KEY ? fingerprintState : null),
      );
      deps.database.getRecordedVersion.mockResolvedValue('0.0.1');
      deps.database.getLibraryFingerprintCounts.mockResolvedValue(sampleCounts);
    });
    it('records a pre-upgrade snapshot prior to running migrations', async () => {
      await service.onBootstrap();
      expect(deps.database.getLibraryFingerprintCounts).toHaveBeenCalledWith(['/mnt/photos']);
      expect(deps.systemMetadata.set).toHaveBeenCalledWith(UPGRADE_FINGERPRINT_KEY, {
        roots: [configuredRoot],
        pending: {
          toVersion: targetVersion,
          before: expect.objectContaining({
            version: '0.0.1',
            assets: expect.objectContaining({ total: 600, newestAt: '2027-01-04T18:30:00.000Z' }),
            tables: sampleCounts.tables,
            roots: [{ ...configuredRoot, state: 'present', assets: 600, folders: { '2024': 600 } }],
          }),
        },
      });
      expect(deps.systemMetadata.set.mock.invocationCallOrder[0]).toBeLessThan(
        deps.database.runMigrations.mock.invocationCallOrder[0],
      );
    });
    it('skips snapshotting on matching-version boots and brand-new servers', async () => {
      deps.database.getRecordedVersion.mockResolvedValue(targetVersion);
      await service.onBootstrap();
      deps.database.getRecordedVersion.mockResolvedValue(null);
      await service.onBootstrap();
      expect(deps.database.getLibraryFingerprintCounts).not.toHaveBeenCalled();
      expect(deps.systemMetadata.set).not.toHaveBeenCalled();
      expect(deps.database.runMigrations).toHaveBeenCalledTimes(2);
    });
    it('preserves an already-captured pending snapshot and skips after verification finishes', async () => {
      await service.onBootstrap();
      fingerprintState = deps.systemMetadata.set.mock.calls[0][1] as UpgradeFingerprintState;
      deps.systemMetadata.set.mockClear();
      await service.onBootstrap();
      expect(deps.systemMetadata.set).not.toHaveBeenCalled();
      const { before } = fingerprintState.pending!;
      fingerprintState = {
        latest: {
          fromVersion: '0.0.1',
          toVersion: targetVersion,
          checkedAt: '2027-01-05T10:02:00.000Z',
          state: 'ok',
          findings: [],
          assets: { before: 600, after: 600 },
          newestAt: { before: null, after: null },
          tables: [],
          before,
          after: before,
        },
      };
      await service.onBootstrap();
      expect(deps.systemMetadata.set).not.toHaveBeenCalled();
    });
    it('replaces a pending snapshot belonging to a different target upgrade version', async () => {
      await service.onBootstrap();
      const captured = deps.systemMetadata.set.mock.calls[0][1] as UpgradeFingerprintState;
      fingerprintState = { pending: { toVersion: '99.0.0', before: captured.pending!.before } };
      deps.systemMetadata.set.mockClear();
      await service.onBootstrap();
      expect(deps.systemMetadata.set).toHaveBeenCalledWith(
        UPGRADE_FINGERPRINT_KEY,
        expect.objectContaining({ pending: expect.objectContaining({ toVersion: targetVersion }) }),
      );
    });
    it('logs a warning and proceeds with migrations if snapshot collection fails', async () => {
      deps.database.getLibraryFingerprintCounts.mockRejectedValue(new Error('column "libraryId" does not exist'));
      await service.onBootstrap();
      expect(deps.systemMetadata.set).not.toHaveBeenCalled();
      expect(deps.database.runMigrations).toHaveBeenCalledOnce();
      expect(deps.logger.warn).toHaveBeenCalledWith(expect.stringContaining('libraryId'));
    });
    it('skips snapshotting when photo tables do not exist yet', async () => {
      deps.database.getLibraryFingerprintCounts.mockResolvedValue(null);
      await service.onBootstrap();
      expect(deps.systemMetadata.set).not.toHaveBeenCalled();
      expect(deps.database.runMigrations).toHaveBeenCalledOnce();
    });
  });
  describe('bootstrap validation and initialization', () => {
    it.each(['19rc1 (Debian)', '19beta4'])('boots cleanly on PostgreSQL 19 prerelease (%s)', async (pgVersion) => {
      deps.database.getPostgresVersion.mockResolvedValue(pgVersion);
      await service.onBootstrap();
      expect(deps.database.runMigrations).toHaveBeenCalledOnce();
    });
    it.each(['18.4', '20.0', 'unknown'])(
      'refuses unsupported PostgreSQL version %s prior to running migrations or extension creation',
      async (pgVersion) => {
        deps.database.getPostgresVersion.mockResolvedValue(pgVersion);
        await expect(service.onBootstrap()).rejects.toThrow('Frameleaf requires PostgreSQL 19');
        expect(deps.database.runMigrations).not.toHaveBeenCalled();
        expect(deps.database.createExtension).not.toHaveBeenCalled();
      },
    );
    it('acquires migration lock, validates database, runs migrations, and reindexes HNSW vector indexes', async () => {
      await service.onBootstrap();
      expect(deps.database.withLock).toHaveBeenCalledWith(DatabaseLock.Migrations, expect.any(Function));
      expect(deps.database.assertFrameleafDatabase).toHaveBeenCalledOnce();
      expect(deps.database.runMigrations).toHaveBeenCalledOnce();
      expect(deps.database.assertImportActivated).toHaveBeenCalledOnce();
      expect(deps.database.reindexVectorsIfNeeded).toHaveBeenCalledWith([
        VectorIndex.Clip,
        VectorIndex.Face,
        VectorIndex.VideoMomentFrame,
      ]);
    });
    it('aborts before extension creation or migrations when destination database assertion fails', async () => {
      deps.database.assertFrameleafDatabase.mockRejectedValue(new Error('fresh destination required'));
      await expect(service.onBootstrap()).rejects.toThrow('fresh destination required');
      expect(deps.database.createExtension).not.toHaveBeenCalled();
      expect(deps.database.runMigrations).not.toHaveBeenCalled();
    });
    it('installs the pgvector extension when not yet present', async () => {
      deps.database.getExtensionVersions.mockResolvedValue([
        { name: DatabaseExtension.Vector, installedVersion: null, availableVersion: '0.8.7' },
      ]);
      await service.onBootstrap();
      expect(deps.database.createExtension).toHaveBeenCalledWith(DatabaseExtension.Vector);
    });
    it('blocks normal startup on an unactivated import while permitting admin resume via initialize()', async () => {
      deps.database.assertImportActivated.mockRejectedValue(new Error('DESTINATION_IMPORT_NOT_ACTIVATED'));
      await expect(service.onBootstrap()).rejects.toThrow('DESTINATION_IMPORT_NOT_ACTIVATED');
      expect(deps.database.reindexVectorsIfNeeded).not.toHaveBeenCalled();
      deps.database.assertImportActivated.mockClear();
      await service.initialize({ allowInactiveImport: true });
      expect(deps.database.assertImportActivated).not.toHaveBeenCalled();
    });
    it('rejects an incompatible installed pgvector version before executing migrations', async () => {
      deps.database.getExtensionVersions.mockResolvedValue([
        { name: DatabaseExtension.Vector, installedVersion: '0.7.0', availableVersion: '0.8.7' },
      ]);
      await expect(service.onBootstrap()).rejects.toThrow('Installed pgvector');
      expect(deps.database.runMigrations).not.toHaveBeenCalled();
    });
  });

  describe('FL-2475 unused table space', () => {
    const GB = 1024 ** 3;
    const space = (table: string, diskBytes: number, liveBytes: number | null, invalidIndex = false) => ({
      table,
      diskBytes,
      liveBytes,
      invalidIndex,
    });
    const idle = { active: 0, waiting: 0, paused: 0, completed: 0, failed: 0, delayed: 0 };
    const ready = { version: 190_000, slots: 5, visible: true, snapshots: 0 };
    /** No waiting for a moment without other sessions' views: one look decides. */
    const impatient = { ...RECLAIM_LIMITS, snapshotWaitMs: 0 };
    const release = vi.fn(() => Promise.resolve());
    const rebuilt = () => deps.database.repack.mock.calls.map(([table]) => table);
    /** What the database says each table takes, before and after its estimate is refreshed. */
    const tables = (...spaces: ReturnType<typeof space>[]) =>
      deps.database.getTableSpace.mockImplementation((names) =>
        Promise.resolve(spaces.filter(({ table }) => names.includes(table))),
      );
    beforeEach(() => {
      release.mockClear();
      deps.database.getRepackState.mockResolvedValue(ready);
      deps.database.holdLock.mockResolvedValue({ backendPid: 1, verify: () => Promise.resolve(true), release });
      deps.database.analyze.mockResolvedValue();
      deps.database.repack.mockResolvedValue();
      deps.job.getJobCounts.mockResolvedValue(idle);
    });

    it('rebuilds a table that is large and mostly empty, one at a time, and lets backups start again', async () => {
      tables(space('job', 23 * GB, 0.27 * GB), space('job_attempt', 5 * GB, 0.11 * GB));
      await expect(service.reclaimTableSpace()).resolves.toEqual(['job_attempt', 'job']);
      expect(rebuilt()).toEqual(['job_attempt', 'job']);
      expect(deps.database.holdLock).toHaveBeenCalledWith(DatabaseLock.BackupDatabase);
      expect(release).toHaveBeenCalledTimes(1);
    });

    it('rebuilds the smallest table first, by what each takes on disk', async () => {
      tables(space('system_metadata', 20 * GB, 4 * 1024 ** 2), space('job_attempt', 2 * GB, 0.11 * GB));
      await expect(service.reclaimTableSpace()).resolves.toEqual(['job_attempt', 'system_metadata']);
    });

    it('leaves a small table alone without reading anything else, however empty it is', async () => {
      tables(space('job', 0.9 * GB, 1024), space('system_metadata', 4 * 1024 ** 2, 0));
      await expect(service.reclaimTableSpace()).resolves.toEqual([]);
      expect(deps.database.analyze).not.toHaveBeenCalled();
      expect(deps.database.holdLock).not.toHaveBeenCalled();
      expect(deps.database.getRepackState).not.toHaveBeenCalled();
      expect(deps.database.repack).not.toHaveBeenCalled();
    });

    it('leaves a large table that is full of rows alone', async () => {
      tables(space('job', 23 * GB, 3 * GB));
      await expect(service.reclaimTableSpace()).resolves.toEqual([]);
      expect(deps.database.repack).not.toHaveBeenCalled();
      expect(release).toHaveBeenCalledTimes(1);
    });

    it('leaves a table alone when its rows cannot be estimated', async () => {
      tables(space('job', 23 * GB, null));
      await expect(service.reclaimTableSpace()).resolves.toEqual([]);
      expect(deps.database.repack).not.toHaveBeenCalled();
    });

    it('decides on the estimate taken after the table is analyzed, not the stale one', async () => {
      deps.database.getTableSpace
        .mockResolvedValueOnce([space('job', 23 * GB, 20 * GB)])
        .mockResolvedValue([space('job', 23 * GB, 0.27 * GB)]);
      await expect(service.reclaimTableSpace()).resolves.toEqual(['job']);
    });

    it('waits for another night while one of the server database backups is running', async () => {
      tables(space('job', 23 * GB, 0.27 * GB));
      deps.database.holdLock.mockResolvedValue(null);
      await expect(service.reclaimTableSpace()).resolves.toEqual([]);
      expect(deps.database.analyze).not.toHaveBeenCalled();
      expect(deps.database.repack).not.toHaveBeenCalled();
    });

    it('waits for another night while any other session holds a view of the database', async () => {
      tables(space('job', 23 * GB, 0.27 * GB), space('job_attempt', 5 * GB, 0.11 * GB));
      deps.database.getRepackState.mockResolvedValue({ ...ready, snapshots: 1 });
      await expect(service.reclaimTableSpace(impatient)).resolves.toEqual([]);
      expect(deps.database.repack).not.toHaveBeenCalled();
      expect(release).toHaveBeenCalledTimes(1);
    });

    it('rebuilds at the first moment no other session holds a view of the database', async () => {
      tables(space('job', 23 * GB, 0.27 * GB));
      deps.database.getRepackState.mockResolvedValueOnce({ ...ready, snapshots: 3 }).mockResolvedValue(ready);
      await expect(service.reclaimTableSpace()).resolves.toEqual(['job']);
    });

    it('does nothing as a database role that cannot see what other sessions are doing', async () => {
      tables(space('job', 23 * GB, 0.27 * GB));
      deps.database.getRepackState.mockResolvedValue({ ...ready, visible: false });
      await expect(service.reclaimTableSpace()).resolves.toEqual([]);
      expect(deps.database.repack).not.toHaveBeenCalled();
    });

    it('does nothing on a server older than PostgreSQL 19', async () => {
      tables(space('job', 23 * GB, 0.27 * GB));
      deps.database.getRepackState.mockResolvedValue({ ...ready, version: 180_004, slots: 0 });
      await expect(service.reclaimTableSpace()).resolves.toEqual([]);
      expect(deps.database.repack).not.toHaveBeenCalled();
    });

    it('does nothing when the server allows no rebuild slots', async () => {
      tables(space('job', 23 * GB, 0.27 * GB));
      deps.database.getRepackState.mockResolvedValue({ ...ready, slots: 0 });
      await expect(service.reclaimTableSpace()).resolves.toEqual([]);
      expect(deps.database.repack).not.toHaveBeenCalled();
    });

    it('does nothing while an import is busy', async () => {
      tables(space('job', 23 * GB, 0.27 * GB));
      deps.job.getJobCounts.mockResolvedValue({ ...idle, waiting: 5000 });
      await expect(service.reclaimTableSpace()).resolves.toEqual([]);
      expect(deps.database.holdLock).not.toHaveBeenCalled();
      expect(deps.database.analyze).not.toHaveBeenCalled();
      expect(deps.database.repack).not.toHaveBeenCalled();
    });

    it('skips a table with an invalid index, which the rebuild refuses', async () => {
      tables(space('job', 23 * GB, 0.27 * GB, true));
      await expect(service.reclaimTableSpace()).resolves.toEqual([]);
      expect(deps.database.repack).not.toHaveBeenCalled();
    });

    it('carries on with the next table when one rebuild fails, and the night goes on', async () => {
      tables(space('system_metadata', 2 * GB, 4 * 1024 ** 2), space('job', 23 * GB, 0.27 * GB));
      deps.database.repack.mockRejectedValueOnce(new Error('canceling statement due to lock timeout'));
      await expect(service.onNightlyDatabaseCleanup()).resolves.toBeUndefined();
      expect(rebuilt()).toEqual(['system_metadata', 'job']);
      expect(deps.logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('system_metadata table to the disk; it is as it was'),
      );
      expect(release).toHaveBeenCalledTimes(1);
    });

    it('counts a table as rebuilt when only the statistics afterwards fail', async () => {
      tables(space('job', 23 * GB, 0.27 * GB));
      deps.database.analyze.mockResolvedValueOnce().mockRejectedValueOnce(new Error('lock timeout'));
      await expect(service.reclaimTableSpace()).resolves.toEqual(['job']);
      expect(deps.logger.warn).toHaveBeenCalledWith(expect.stringContaining('job table was rebuilt'));
    });
  });
}
