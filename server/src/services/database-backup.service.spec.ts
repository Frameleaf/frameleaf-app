import * as nestCommon from '@nestjs/common';
import * as luxonMod from 'luxon';
import { type Stats, createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, readdir, rename, rm, stat, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import * as nodeStream from 'node:stream';
import { createGunzip, createGzip, gzipSync } from 'node:zlib';
import type { QueueExecution } from 'src/queue/types.js';
import * as storageCoreMod from 'src/cores/storage.core.js';
import { FrameleafWorker, JobStatus, StorageFolder, SystemMetadataKey } from 'src/enum.js';
import * as maintenanceHealthMod from 'src/maintenance/maintenance-health.repository.js';
import { queueExecution } from 'src/queue/context.js';
import {
  DatabaseBackupService,
  createSqlCommandGuard,
  restoreVerificationDue,
} from 'src/services/database-backup.service.js';
import { isValidDatabaseRoutineBackupName } from 'src/utils/database-backups.js';
import { authStub } from 'test/fixtures/auth.stub.js';
import * as systemConfigStubMod from 'test/fixtures/system-config.stub.js';
import { type AutoMocked, type ServiceMocks, automock, getMocks, mockDuplex, mockSpawn } from 'test/utils.js';

const { BadRequestException } = nestCommon;
const { DateTime } = luxonMod;
const { Duplex, PassThrough, Readable } = nodeStream;
const { StorageCore } = storageCoreMod;
const { MaintenanceHealthRepository } = maintenanceHealthMod;
const { systemConfigStub } = systemConfigStubMod;
const PG19_VERSION = '19.0 (Debian 19.0-2.pgdg12+1)';
const getBackupsDir = () => StorageCore.getBaseFolder(StorageFolder.Backups);
const PG_DUMP_EXCLUDES = [
  '--clean',
  '--if-exists',
  '--exclude-table-data=public.landmark',
  '--exclude-table-data=public.landmark_area',
  '--exclude-table=public.geodata_places_tmp',
];
const formatStamp = (iso: string) => DateTime.fromISO(iso).toFormat("yyyyLLdd'T'HHmmss");
const runDatabaseBackupSpecs = () => {
  let sut!: DatabaseBackupService;
  let mocks!: ServiceMocks;
  let maintenanceHealthRepositoryMock!: AutoMocked<InstanceType<typeof MaintenanceHealthRepository>>;
  const buildServiceWithDbConfig = (
    dbConfig: Record<string, unknown>,
    healthRepo?: AutoMocked<InstanceType<typeof MaintenanceHealthRepository>> | undefined,
  ) => createBackupServiceWithConfig(mocks, dbConfig, healthRepo);
  beforeEach(resetBackupMocks);
  function resetBackupMocks() {
    const harness = createDefaultBackupHarness();
    sut = harness.sut;
    mocks = harness.mocks;
    maintenanceHealthRepositoryMock = harness.healthRepo;
  }
  function getCtx() {
    return {
      service: sut,
      setService: (next: DatabaseBackupService) => {
        sut = next;
      },
      deps: mocks,
      healthRepo: maintenanceHealthRepositoryMock,
      buildServiceWithDbConfig,
    };
  }
  describe('database dump creation (handleBackupDatabase / createDatabaseBackup)', runDumpVerificationSpecs);
  function runDumpVerificationSpecs() {
    const completeDump =
      '--\n-- PostgreSQL database dump\n--\nCREATE TABLE a ();\n--\n-- PostgreSQL database dump complete\n--\n\n\\unrestrict abc\n';
    // FL-298: the backups folder is a real temporary directory, so a test can prove which files a backup leaves.
    let folder: string;
    const local = (file: string) => join(folder, basename(file));
    const leftFiles = () => readdir(folder);
    beforeEach(prepareDumpFolder);
    async function prepareDumpFolder() {
      folder = await initDumpFolder(mocks, completeDump, local);
    }

    afterEach(async () => {
      await rm(folder, { recursive: true, force: true });
    });

    it('keeps the temporary file of a dump this service is still verifying, however idle it looks', async () => {
      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.backupEnabled);
      const { promise: verifying, resolve: verifyStarted } = Promise.withResolvers<void>();
      const { promise: canFinish, resolve: finish } = Promise.withResolvers<void>();
      mocks.storage.createPlainReadStream.mockImplementation((file) => {
        verifyStarted();
        const stream = new PassThrough();
        void canFinish.then(() => createReadStream(local(file)).pipe(stream));
        return stream;
      });
      const task = sut.createDatabaseBackup();
      await verifying;
      const [temporary] = await leftFiles();
      expect(temporary).toMatch(/\.sql\.gz\.tmp$/);
      mocks.storage.readdir.mockResolvedValue([temporary]);
      mocks.storage.stat.mockResolvedValue({ mtimeMs: Date.now() - 2 * 60 * 60 * 1000 } as Stats);

      await sut.cleanupDatabaseBackups();
      expect(mocks.storage.unlink).not.toHaveBeenCalled();

      finish();
      await task;
      // the same name, idle, once this service is done with it: a leftover of a failed dump
      mocks.storage.readdir.mockResolvedValue([temporary]);
      mocks.storage.unlink.mockResolvedValue(undefined);
      await sut.cleanupDatabaseBackups();
      expect(mocks.storage.unlink).toHaveBeenCalledExactlyOnceWith(
        `${StorageCore.getBaseFolder(StorageFolder.Backups)}/${temporary}`,
      );
    });

    it("touches the temporary file now and then while verifying, for another worker's cleanup", async () => {
      const start = Date.now();
      let now = start;
      vi.spyOn(Date, 'now').mockImplementation(() => now);
      mocks.storage.utimes.mockResolvedValue(undefined);
      mocks.storage.createPlainReadStream.mockImplementation((file) => {
        now += 6 * 60 * 1000;
        return createReadStream(local(file));
      });
      try {
        const path = await sut.createDatabaseBackup();
        expect(mocks.storage.utimes).toHaveBeenCalledWith(`${path}.tmp`, expect.any(Date), expect.any(Date));
        expect(vi.mocked(mocks.storage.utimes).mock.calls.every(([file]) => file === `${path}.tmp`)).toBe(true);
      } finally {
        vi.mocked(Date.now).mockRestore();
      }
    });

    it('waits for a cancelled dump to close before cleanup or returning a retryable failure', async () => {
      const { promise: reading, resolve: readStarted } = Promise.withResolvers<void>();
      const { promise: destroying, resolve: destroyStarted } = Promise.withResolvers<void>();
      const { promise: canClose, resolve: close } = Promise.withResolvers<void>();
      const dump = new Duplex({
        read() {
          readStarted();
        },
        write(_chunk, _encoding, done) {
          done();
        },
        destroy(error, done) {
          destroyStarted();
          void canClose.then(() => done(error));
        },
      });
      mocks.process.spawnDuplexStream.mockImplementation((command) => (command === 'gzip' ? createGzip() : dump));
      const controller = new AbortController();
      let returned = false;
      const task = sut.createDatabaseBackup('', { signal: controller.signal }).finally(() => {
        returned = true;
      });
      const rejection = expect(task).rejects.toMatchObject({ name: 'AbortError' });
      await reading;
      controller.abort();
      await destroying;
      expect(returned).toBe(false);
      expect(mocks.storage.unlink).not.toHaveBeenCalled();
      close();
      await rejection;
      expect(mocks.storage.rename).not.toHaveBeenCalled();
      expect(await leftFiles()).toEqual([]);
      expect(mocks.process.spawnDuplexStream.mock.calls.every((call) => call[2]?.signal === controller.signal)).toBe(
        true,
      );
    });

    it('keeps a verified backup and no temporary file on success (FL-298)', async () => {
      const path = await sut.createDatabaseBackup();

      expect(await leftFiles()).toEqual([basename(path)]);
      expect(path).toMatch(/\/frameleaf-db-backup-\d{8}T\d{6}-v[\d.]+-pg19(?:beta\d+|rc\d+|[\d.]+)\.sql\.gz$/);
    });

    it('keeps distinct verified queued attempts in the same second and rotates them as routine backups', async () => {
      const now = DateTime.now();
      vi.spyOn(DateTime, 'now').mockReturnValue(now);
      try {
        await sut.handleBackupDatabase();
        const [first] = await leftFiles();
        await sut.handleBackupDatabase();
        const files = await leftFiles();
        expect(files).toHaveLength(2);
        expect(files).toContain(first);
        expect(files.every((file) => !!isValidDatabaseRoutineBackupName(file))).toBe(true);
        for (const file of files) await expect(sut.verifyDatabaseBackup(local(file))).resolves.toBeUndefined();
        // keepLastAmount=1 must include the new unique routine names, not exempt them as safety copies.
        mocks.storage.readdir.mockResolvedValue(files);
        await sut.cleanupDatabaseBackups();
        expect(await leftFiles()).toHaveLength(1);
      } finally {
        vi.mocked(DateTime.now).mockRestore();
      }
    });

    it('verifies every routine backup before renaming it (FL-298)', async () => {
      const order: string[] = [];
      mocks.storage.createPlainReadStream.mockImplementation((file) => {
        order.push(`verify ${basename(file)}`);
        return createReadStream(local(file));
      });
      mocks.storage.rename.mockImplementation((from, to) => {
        order.push(`rename ${basename(from)}`);
        return rename(local(from), local(to));
      });

      const path = await sut.createDatabaseBackup();

      expect(order).toEqual([`verify ${basename(path)}.tmp`, `rename ${basename(path)}.tmp`]);
    });

    it('fails and leaves no backup file when the compressor exits 0 with no output (FL-298)', async () => {
      // Apple gzip rejects --rsyncable, prints its usage and exits 0 without compressing anything
      mocks.process.spawnDuplexStream.mockImplementation((command) =>
        command === 'gzip'
          ? mockDuplex()('gzip', 0, '', 'gzip: unrecognized option `--rsyncable`')
          : mockDuplex()('pg_dump', 0, completeDump, ''),
      );

      await expect(sut.handleBackupDatabase()).rejects.toThrow('is empty');

      expect(await leftFiles()).toEqual([]);
      expect(mocks.logger.error).toHaveBeenCalledWith(expect.stringContaining('Database Backup Failure'));
    });

    it('fails and leaves no backup file when the compressor fails (FL-298)', async () => {
      mocks.process.spawnDuplexStream.mockImplementation((command) =>
        command === 'gzip'
          ? mockDuplex()('gzip', 1, '', 'gzip: unrecognized option')
          : mockDuplex()('pg_dump', 0, completeDump, ''),
      );

      await expect(sut.handleBackupDatabase()).rejects.toThrow('gzip non-zero exit code (1)');

      expect(await leftFiles()).toEqual([]);
      expect(mocks.storage.rename).not.toHaveBeenCalled();
    });

    it('fails and leaves no backup file when the compressor is stopped by a signal (FL-298)', async () => {
      mocks.process.spawnDuplexStream.mockImplementation((command) =>
        command === 'gzip'
          ? mockDuplex()('gzip', 0, '', '', new Error('gzip was stopped by signal SIGKILL'))
          : mockDuplex()('pg_dump', 0, completeDump, ''),
      );

      await expect(sut.handleBackupDatabase()).rejects.toThrow('gzip was stopped by signal SIGKILL');

      expect(await leftFiles()).toEqual([]);
    });

    it('fails and leaves no backup file when the dump fails (FL-298)', async () => {
      mocks.process.spawnDuplexStream.mockImplementation((command) =>
        command === 'gzip' ? createGzip() : mockDuplex()('pg_dump', 1, '', 'pg_dump: error: connection refused'),
      );

      await expect(sut.handleBackupDatabase()).rejects.toThrow('pg_dump non-zero exit code (1)');

      expect(await leftFiles()).toEqual([]);
      expect(mocks.storage.rename).not.toHaveBeenCalled();
    });

    describe('a table or index swapped while pg_dump runs (FL-2449)', () => {
      const pgDumpCalls = () =>
        mocks.process.spawnDuplexStream.mock.calls.filter(([command]) => command.endsWith('/pg_dump'));
      const failFirstDump = (stderr: string) => {
        let failed = false;
        mocks.process.spawnDuplexStream.mockImplementation((command) => {
          if (command === 'gzip') return createGzip();
          if (failed) return mockDuplex()(command, 0, completeDump, '');
          failed = true;
          return mockDuplex()('pg_dump', 1, 'partial', stderr);
        });
      };

      it.each([
        'ERROR:  cache lookup failed for index 21708',
        'ERROR:  cache lookup failed for relation 21700',
        'ERROR:  relation "public.geodata_places" does not exist',
      ])('takes a routine backup once more and leaves no partial file: %s', async (reason) => {
        failFirstDump(`pg_dump: error: query failed: ${reason}`);

        await sut.handleBackupDatabase();

        expect(pgDumpCalls()).toHaveLength(2);
        expect(mocks.storage.unlink).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/\.sql\.gz\.tmp$/));
        const files = await leftFiles();
        expect(files).toEqual([expect.stringMatching(/\.sql\.gz$/)]);
        await expect(sut.verifyDatabaseBackup(local(files[0]))).resolves.toBeUndefined();
      });

      it('does not repeat a dump of an exported snapshot, which would fail the same way', async () => {
        failFirstDump('pg_dump: error: query failed: ERROR:  cache lookup failed for index 21708');

        await expect(sut.createDatabaseBackup('buddy-', { snapshot: '00000003-00000002-1' })).rejects.toThrow(
          'cache lookup failed for index 21708',
        );

        expect(pgDumpCalls()).toHaveLength(1);
        expect(await leftFiles()).toEqual([]);
      });
    });

    it('fails and leaves no backup file when the dump stops before its end (FL-298)', testTruncatedDump);
    async function testTruncatedDump() {
      mocks.process.spawnDuplexStream.mockImplementation((command) =>
        command === 'gzip'
          ? createGzip()
          : mockDuplex()('pg_dump', 0, '--\n-- PostgreSQL database dump\n--\nCREATE TABLE a ();\n', ''),
      );
      await expect(sut.handleBackupDatabase()).rejects.toThrow('does not finish like a complete dump');
      expect(await leftFiles()).toEqual([]);
    }
  }
  describe('FL-295 pre-upgrade copy and verification', () => {
    const completeDump =
      '--\n-- PostgreSQL database dump\n--\nCREATE TABLE a ();\n--\n-- PostgreSQL database dump complete\n--\n\n\\unrestrict abc\n';
    const gzipped = (text: string) => Readable.from([gzipSync(Buffer.from(text))]);

    beforeEach(() => {
      mocks.storage.readdir.mockResolvedValue([]);
      mocks.process.spawnDuplexStream.mockImplementation(() => mockDuplex()('command', 0, 'data', ''));
      mocks.storage.rename.mockResolvedValue();
      mocks.storage.unlink.mockResolvedValue();
      mocks.storage.createWriteStream.mockReturnValue(new PassThrough());
      mocks.storage.createGunzip.mockImplementation(() => createGunzip());
      mocks.storage.stat.mockResolvedValue({ size: 100 } as Stats);
    });

    it('names the copy pre-upgrade, in the backups folder, with the routine timestamp and versions', async () => {
      mocks.database.getPostgresVersion.mockResolvedValue('19.1 (Debian 19.1-1.pgdg12+1)');
      mocks.storage.createPlainReadStream.mockImplementation(() => gzipped(completeDump));

      const path = await sut.createDatabaseBackup('', { label: 'pre-upgrade', verify: true });

      expect(path).toMatch(
        new RegExp(
          String.raw`^${StorageCore.getBaseFolder(StorageFolder.Backups)}/frameleaf-db-backup-\d{8}T\d{6}-pre-upgrade-v[\d.]+-pg19\.1\.sql\.gz$`,
        ),
      );
      expect(mocks.storage.createWriteStream).toHaveBeenCalledWith(`${path}.tmp`);
      expect(mocks.storage.rename).toHaveBeenCalledWith(`${path}.tmp`, path);
    });

    it('verifies the temporary file before renaming it', async () => {
      const order: string[] = [];
      mocks.storage.createPlainReadStream.mockImplementation((file: string) => {
        order.push(`verify ${file}`);
        return gzipped(completeDump);
      });
      mocks.storage.rename.mockImplementation((from: string) => {
        order.push(`rename ${from}`);
        return Promise.resolve();
      });

      const path = await sut.createDatabaseBackup('', { label: 'pre-upgrade', verify: true });

      expect(order).toEqual([`verify ${path}.tmp`, `rename ${path}.tmp`]);
    });

    it.each([
      ['an empty file', () => Readable.from([]), 0, 'empty'],
      ['a file that is not gzip', () => Readable.from([Buffer.from('plain text')]), 10, 'gzip'],
      ['a truncated gzip file', () => Readable.from([gzipSync(Buffer.from(completeDump)).subarray(0, 20)]), 20, 'gzip'],
      [
        'a dump that did not finish',
        () => gzipped('--\n-- PostgreSQL database dump\n--\nCREATE TABLE a ();\n'),
        50,
        'finish',
      ],
      ['a gzip file with no SQL in it', () => gzipped(''), 20, 'empty'],
    ])('refuses %s, removes the temporary file and keeps no copy', async (_, stream, size, reason) => {
      mocks.storage.stat.mockResolvedValue({ size } as Stats);
      mocks.storage.createPlainReadStream.mockImplementation(stream);

      await expect(sut.createDatabaseBackup('', { label: 'pre-upgrade', verify: true })).rejects.toThrow(reason);

      expect(mocks.storage.rename).not.toHaveBeenCalled();
      expect(mocks.storage.unlink).toHaveBeenCalledWith(expect.stringMatching(/-pre-upgrade-.*\.sql\.gz\.tmp$/));
    });

    it('verifies routine backups too (FL-298) and leaves them unlabelled', async () => {
      mocks.storage.createPlainReadStream.mockImplementation(() => gzipped(completeDump));

      const path = await sut.createDatabaseBackup();

      expect(path).toMatch(/\/frameleaf-db-backup-\d{8}T\d{6}-v[\d.]+-pg/);
      expect(mocks.storage.createPlainReadStream).toHaveBeenCalledWith(`${path}.tmp`);
    });

    it('accepts a complete database dump and refuses a cluster dump', async () => {
      mocks.storage.createPlainReadStream.mockImplementation(() => gzipped(completeDump));
      await expect(sut.verifyDatabaseBackup('/data/backups/a.sql.gz')).resolves.toBeUndefined();

      mocks.storage.createPlainReadStream.mockImplementation(() =>
        gzipped('-- PostgreSQL database cluster dump\n\n--\n-- PostgreSQL database cluster dump complete\n--\n\n'),
      );
      await expect(sut.verifyDatabaseBackup('/data/backups/b.sql.gz')).rejects.toThrow('does not finish');
    });

    it('never rotates the pre-upgrade copy away, however many routine backups there are', async () => {
      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.backupEnabled);
      mocks.storage.readdir.mockResolvedValue([
        'frameleaf-db-backup-20250101T000000-pre-upgrade-v3.2.0-pg19.1.sql.gz',
        'frameleaf-db-backup-20250725T110216-v1.234.5-pg19.1.sql.gz',
        'frameleaf-db-backup-20250727T110116-v1.234.5-pg19.1.sql.gz',
        'frameleaf-db-backup-20250729T110116-v1.234.5-pg19.1.sql.gz',
      ]);

      await sut.cleanupDatabaseBackups();

      // keepLastAmount is 1: the two older routine backups go, the pre-upgrade copy stays
      expect(mocks.storage.unlink).toHaveBeenCalledTimes(2);
      expect(mocks.storage.unlink).not.toHaveBeenCalledWith(expect.stringContaining('pre-upgrade'));
    });

    it('lists the pre-upgrade copy with the other backups', async () => {
      mocks.storage.readdir.mockResolvedValue([
        'frameleaf-db-backup-20250101T000000-pre-upgrade-v3.2.0-pg19.1.sql.gz',
        'frameleaf-db-backup-20250725T110216-v1.234.5-pg19.1.sql.gz',
      ]);

      const { backups } = await sut.listBackups();

      expect(backups.map(({ filename }) => filename)).toContain(
        'frameleaf-db-backup-20250101T000000-pre-upgrade-v3.2.0-pg19.1.sql.gz',
      );
    });
  });

  describe('listing backups (listBackups)', runListBackupSpecs);
  function runListBackupSpecs() {
    it("should list uploaded backups after this server's own, newest first, whatever the directory order", async () => {
      const files = [
        'uploaded-frameleaf-db-backup-20250101T000000-v1.234.5-pg19.1.sql.gz',
        'frameleaf-db-backup-20250727T110116-v1.234.5-pg19.1.sql.gz',
        'uploaded-frameleaf-db-backup-20250601T000000-v1.234.5-pg19.1.sql.gz',
        'frameleaf-db-backup-20250729T110116-v1.234.5-pg19.1.sql.gz',
      ];
      const expected = [
        'frameleaf-db-backup-20250729T110116-v1.234.5-pg19.1.sql.gz',
        'frameleaf-db-backup-20250727T110116-v1.234.5-pg19.1.sql.gz',
        'uploaded-frameleaf-db-backup-20250601T000000-v1.234.5-pg19.1.sql.gz',
        'uploaded-frameleaf-db-backup-20250101T000000-v1.234.5-pg19.1.sql.gz',
      ];
      mocks.storage.stat.mockResolvedValue({ size: 1024 } as any);
      for (const listing of [files, files.toReversed()]) {
        mocks.storage.readdir.mockResolvedValue(listing);
        const { backups } = await sut.listBackups();
        expect(backups.map(({ filename }) => filename)).toEqual(expected);
      }
    });

    // FL-81: a server that never made a backup has no backups folder yet; that is an empty list,
    // not an error that hides the Maintenance area or the emergency restore flow.
    it('should list no backups when the backups folder does not exist yet', async () => {
      mocks.storage.readdir.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));

      await expect(sut.listBackups()).resolves.toEqual({ backups: [] });
    });

    it('should still fail when the backups folder cannot be read', async () => {
      mocks.storage.readdir.mockRejectedValue(Object.assign(new Error('EACCES'), { code: 'EACCES' }));

      await expect(sut.listBackups()).rejects.toThrow('EACCES');
    });
  }
  describe('restoring backups (restoreDatabaseBackup)', runRestoreSpecs);
  function runRestoreSpecs() {
    beforeEach(prepareRestoreHarness);
    function prepareRestoreHarness() {
      setupRestoreDefaults(getCtx());
    }
    it('verifies the restore point and stops before the restore when it is not a complete dump (FL-298)', async () => {
      vi.mocked(sut.verifyDatabaseBackup).mockRestore();
      mocks.storage.stat.mockResolvedValue({ size: 0 } as Stats);

      await expect(sut.restoreDatabaseBackup('development-filename.sql')).rejects.toThrow(
        'The backup is not a complete dump',
      );

      expect(mocks.storage.rename).not.toHaveBeenCalled();
      expect(mocks.storage.unlink).toHaveBeenCalledWith(expect.stringMatching(/restore-point-.*\.sql\.gz\.tmp$/));
      // only the restore point's pg_dump and gzip ran; psql never did
      expect(mocks.process.spawnDuplexStream).toHaveBeenCalledTimes(2);
      expect(mocks.process.spawnDuplexStream).not.toHaveBeenCalledWith(
        expect.stringContaining('psql'),
        expect.anything(),
        expect.anything(),
      );
    });
    describe('safety backup', () => {
      const restorePoint = expect.stringContaining('restore-point-');

      it('keeps the restore point by default', async () => {
        mocks.user.hasAdmin.mockResolvedValue(true);

        await sut.restoreDatabaseBackup('development-filename.sql');

        expect(mocks.storage.unlink).not.toHaveBeenCalledWith(restorePoint);
      });

      it('removes the restore point after a successful restore when it is not to be kept', async () => {
        mocks.user.hasAdmin.mockResolvedValue(true);

        await sut.restoreDatabaseBackup('development-filename.sql', undefined, { keepSafetyBackup: false });

        expect(mocks.storage.unlink).toHaveBeenCalledWith(restorePoint);
      });

      it('keeps the restore point after a failed restore even when it was not to be kept', async () => {
        mocks.user.hasAdmin.mockResolvedValue(false);

        await expect(
          sut.restoreDatabaseBackup('development-filename.sql', undefined, { keepSafetyBackup: false }),
        ).rejects.toThrow('Server health check failed, no admin exists.');

        expect(mocks.storage.unlink).not.toHaveBeenCalledWith(restorePoint);
      });
    });

    describe('safety copy racing the first-boot place import (FL-511)', () => {
      const vanished =
        'pg_dump: error: query failed: ERROR:  relation "public.geodata_places_tmp" does not exist\npg_dump: detail: Query was: LOCK TABLE public.frameleaf_migrations';
      const pgDumpCalls = () =>
        mocks.process.spawnDuplexStream.mock.calls.filter(([command]) => command.endsWith('/pg_dump'));
      const failPgDump = (times: number, stderr: string) => {
        let failures = 0;
        // each attempt writes its own file: a stream destroyed by the failed dump stays failed
        mocks.storage.createWriteStream.mockImplementation(() => new PassThrough());
        mocks.process.spawnDuplexStream.mockImplementation((command) =>
          command.endsWith('/pg_dump') && failures++ < times
            ? mockDuplex()(command, 1, '', stderr)
            : mockDuplex()(command, 0, 'data', ''),
        );
      };

      it('leaves the import staging table out of the safety copy', async () => {
        mocks.user.hasAdmin.mockResolvedValue(true);

        await sut.restoreDatabaseBackup('development-filename.sql');

        expect(pgDumpCalls()[0][1]).toContain('--exclude-table=public.geodata_places_tmp');
      });

      it('takes the safety copy once more when a listed table vanished, then restores', async () => {
        mocks.user.hasAdmin.mockResolvedValue(true);
        failPgDump(1, vanished);

        await sut.restoreDatabaseBackup('development-filename.sql');

        expect(pgDumpCalls()).toHaveLength(2);
        expect(mocks.process.spawnDuplexStream).toHaveBeenCalledWith(
          expect.stringContaining('psql'),
          expect.anything(),
          expect.anything(),
        );
      });

      it('stops with a plain retry message when the table vanishes twice', async () => {
        failPgDump(2, vanished);

        await expect(sut.restoreDatabaseBackup('development-filename.sql')).rejects.toThrow(
          'Wait a few minutes, then run the restore again.',
        );

        expect(pgDumpCalls()).toHaveLength(2);
        expect(mocks.process.spawnDuplexStream).not.toHaveBeenCalledWith(
          expect.stringContaining('psql'),
          expect.anything(),
          expect.anything(),
        );
      });

      it('does not retry other dump failures', async () => {
        failPgDump(1, 'pg_dump: error: connection refused');

        await expect(sut.restoreDatabaseBackup('development-filename.sql')).rejects.toThrow('connection refused');

        expect(pgDumpCalls()).toHaveLength(1);
      });
    });

    it('refuses a backup from a newer server before changing anything (FL-81)', async () => {
      await expect(
        sut.restoreDatabaseBackup('frameleaf-db-backup-20260101T000000-v999.0.0-pg19.1.sql.gz'),
      ).rejects.toThrow('This backup was made by a newer server (v999.0.0)');

      expect(mocks.process.spawnDuplexStream).not.toHaveBeenCalled();
      expect(mocks.storage.createWriteStream).not.toHaveBeenCalled();
    });

    it.each([
      [
        'an Immich ledger',
        '-- Dumped from database version 19beta4\nCREATE TABLE public.kysely_migrations (name text);\n-- PostgreSQL database dump complete\n',
      ],
      [
        'a legacy sidecar',
        '-- Dumped from database version 19beta4\nCREATE SCHEMA immich_fork;\nCREATE TABLE public.frameleaf_migrations (name text);\n-- PostgreSQL database dump complete\n',
      ],
      [
        'an older PostgreSQL dump',
        '-- Dumped from database version 18.4\nCREATE TABLE public.frameleaf_migrations (name text);\n-- PostgreSQL database dump complete\n',
      ],
      [
        'a truncated dump',
        '-- Dumped from database version 19beta4\nCREATE TABLE public.frameleaf_migrations (name text);\n',
      ],
      [
        'a cluster dump',
        '-- Dumped from database version 19beta4\nCREATE TABLE public.frameleaf_migrations (name text);\n-- PostgreSQL database cluster dump complete\n',
      ],
    ])('rejects %s before creating a safety backup or executing restore SQL', async (_name, dump) => {
      mocks.storage.createPlainReadStream.mockImplementation(() => Readable.from([dump]));

      await expect(sut.restoreDatabaseBackup('candidate.sql')).rejects.toThrow();

      expect(mocks.process.spawnDuplexStream).not.toHaveBeenCalled();
      expect(mocks.database.runMigrations).not.toHaveBeenCalled();
      expect(mocks.database.resetTransientExecutionState).not.toHaveBeenCalled();
    });

    it('runs the sole Frameleaf migration provider and resets execution leases before checking API health', async () => {
      const order: string[] = [];
      mocks.user.hasAdmin.mockResolvedValue(true);
      mocks.database.runMigrations.mockImplementation(() => {
        order.push('migrations');
        return Promise.resolve();
      });
      mocks.database.resetTransientExecutionState.mockImplementation(() => {
        order.push('leases');
        return Promise.resolve();
      });
      maintenanceHealthRepositoryMock.checkApiHealth.mockImplementation(() => {
        order.push('health');
        return Promise.resolve();
      });

      await sut.restoreDatabaseBackup('candidate.sql');

      expect(order).toEqual(['migrations', 'leases', 'health']);
      expect(mocks.database.runMigrations).toHaveBeenCalledOnce();
      expect(mocks.database.resetTransientExecutionState).toHaveBeenCalledOnce();
    });

    it('reports a compressed source read error and stops before executing any SQL', async () => {
      const file = new Readable({
        read() {
          // eslint-disable-next-line unicorn/no-this-outside-of-class -- Node Readable read callback is bound to the stream.
          this.destroy(new Error('backup disk read failed'));
        },
      });
      mocks.storage.createPlainReadStream.mockReturnValue(file);
      mocks.storage.createGunzip.mockImplementation(() => createGunzip());

      await expect(sut.restoreDatabaseBackup('candidate.sql.gz')).rejects.toThrow('backup disk read failed');

      expect(file.destroyed).toBe(true);
      expect(mocks.process.spawnDuplexStream).not.toHaveBeenCalled();
    });

    it('does not open the restore input while its initial SQL fence is pending, then propagates disk failure', async () => {
      const pending = Promise.withResolvers<void>();
      const checked = Promise.withResolvers<void>();
      const failure = new Error('restore disk read failed');
      const input = new Readable({
        read() {
          // eslint-disable-next-line unicorn/no-this-outside-of-class -- Node Readable read callback is bound to the stream.
          this.destroy(failure);
        },
      });
      mocks.storage.createPlainReadStream
        .mockImplementationOnce(() => Readable.from(mockData()))
        .mockReturnValue(input);
      vi.spyOn(sut, 'createDatabaseBackup').mockResolvedValue('restore-point.sql.gz');
      const assert = vi
        .fn()
        .mockResolvedValue(undefined)
        .mockResolvedValueOnce(undefined)
        .mockImplementationOnce(async () => {
          checked.resolve();
          await pending.promise;
        });

      const result = sut.restoreDatabaseBackup('candidate.sql.gz', undefined, { fence: { backendPid: 7123, assert } });
      const rejected = expect(result).rejects.toThrow(failure);
      await checked.promise;
      expect(mocks.storage.createPlainReadStream).toHaveBeenCalledTimes(1);
      expect(input.readableDidRead).toBe(false);
      pending.resolve();
      await rejected;
      expect(input.destroyed).toBe(true);
      expect(mocks.database.runMigrations).not.toHaveBeenCalled();
    });

    it('closes the unopened input after losing the SQL fence without reading the restore file', async () => {
      vi.spyOn(sut, 'createDatabaseBackup').mockResolvedValue('restore-point.sql.gz');
      const assert = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValue(new Error('restore lock lost'));
      await expect(
        sut.restoreDatabaseBackup('candidate.sql.gz', undefined, { fence: { backendPid: 7123, assert } }),
      ).rejects.toThrow('restore lock lost');
      // The one read is the completed preflight. SQL did not reopen or consume the file.
      expect(mocks.storage.createPlainReadStream).toHaveBeenCalledTimes(1);
      expect(mocks.database.runMigrations).not.toHaveBeenCalled();
    });

    it.each(['candidate.sql', 'candidate.sql.gz'])('cancels a stalled inner read of %s', async (filename) => {
      const started = Promise.withResolvers<void>();
      const file = new Readable({
        read() {
          started.resolve();
        },
      });
      mocks.storage.createPlainReadStream.mockReturnValue(file);
      mocks.storage.createGunzip.mockImplementation(() => createGunzip());
      const abort = new AbortController();
      const result = queueExecution.run({ signal: abort.signal } as QueueExecution, () =>
        sut.restoreDatabaseBackup(filename),
      );
      const rejected = expect(result).rejects.toThrow('Cancelled stalled backup input');
      await started.promise;
      abort.abort(new Error('Cancelled stalled backup input'));
      await rejected;
      expect(file.destroyed).toBe(true);
      expect(mocks.process.spawnDuplexStream).not.toHaveBeenCalled();
      expect(mocks.database.resetTransientExecutionState).not.toHaveBeenCalled();
    });

    it('fails before mutating the destination when a compressed dump is corrupt', async () => {
      mocks.storage.createPlainReadStream.mockImplementation(() => Readable.from([Buffer.from('invalid gzip')]));
      mocks.storage.createGunzip.mockImplementation(() => createGunzip());

      await expect(sut.restoreDatabaseBackup('candidate.sql.gz')).rejects.toThrow();

      expect(mocks.process.spawnDuplexStream).not.toHaveBeenCalled();
      expect(mocks.database.resetTransientExecutionState).not.toHaveBeenCalled();
    });

    it('restores a backup from an older server (FL-81)', async () => {
      mocks.user.hasAdmin.mockResolvedValue(true);

      await expect(
        sut.restoreDatabaseBackup('frameleaf-db-backup-20260101T000000-v0.9.0-pg19.1.sql.gz'),
      ).resolves.toBeUndefined();
    });
    it('should keep the original error when the rollback also fails', async () => {
      mocks.database.runMigrations.mockRejectedValue(new Error('Migrations Error'));
      mocks.process.spawnDuplexStream
        .mockReturnValueOnce(mockDuplex()('pg_dump', 0, 'data', ''))
        .mockReturnValueOnce(mockDuplex()('gzip', 0, 'data', ''))
        .mockReturnValueOnce(mockDuplex()('psql', 0, 'data', ''))
        .mockReturnValueOnce(mockDuplex()('psql', 1, '', 'rollback error'));

      await expect(sut.restoreDatabaseBackup('development-filename.sql')).rejects.toThrow('Migrations Error');
      expect(mocks.logger.error).toHaveBeenCalledWith(expect.stringContaining('restore it by hand'));
    });
  }
  describe('rehearseRestore (FL-879)', () => {
    const name = `frameleaf_drill_${'a'.repeat(32)}`;
    const assetId = '00000000-0000-4000-8000-000000000001';
    let calls: { command: string; args: readonly string[]; input: string }[];

    beforeEach(() => {
      calls = [];
      const env = mocks.config.getEnv();
      mocks.config.getEnv.mockReturnValue({
        ...env,
        database: {
          ...env.database,
          config: { connectionType: 'url', url: 'postgresql://frameleaf:pw@db:5432/frameleaf' },
        },
      });
      mocks.database.getPostgresVersion.mockResolvedValue('19.0');
      mocks.storage.createPlainReadStream.mockImplementation(() =>
        Readable.from([
          gzipSync(
            'CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;\nCREATE TABLE asset (id uuid);\nCOPY public.asset (id) FROM stdin;\n\\N\n\\.\n',
          ),
        ]),
      );
      mocks.storage.createGunzip.mockImplementation(() => createGunzip());
    });

    const spawnWith = (restoreExit = 0) =>
      mocks.process.spawnDuplexStream.mockImplementation((command, args = []) => {
        const call = { command, args, input: '' };
        calls.push(call);
        const command_ = args.at(-1) ?? '';
        const stdout = command_.includes('count(*)')
          ? '5,1,2\n'
          : command_.includes('SELECT id')
            ? `${assetId}\n`
            : command_.includes('pg_extension')
              ? 'vector\nnot ok!\n'
              : '';
        const isRestore = !args.includes('--command');
        return mockDuplex((chunk) => (call.input += chunk.toString()))(
          command,
          isRestore ? restoreExit : 0,
          stdout,
          '',
        );
      });

    it('rebuilds the dump in a scratch database, counts it, and drops it again; the library database is never the target', async () => {
      spawnWith();
      await expect(
        sut.rehearseRestore('/backups/dump.sql.gz', { name, assetIds: [assetId, 'not-a-uuid'] }),
      ).resolves.toEqual({
        counts: { asset: 5, user: 1, album: 2 },
        presentAssetIds: [assetId],
      });
      const commands = calls.map(({ args }) => (args.includes('--command') ? args.at(-1) : 'restore'));
      const role = `${name}_restore`;
      expect(commands).toEqual([
        `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`,
        `DROP ROLE IF EXISTS "${role}"`,
        expect.stringMatching(
          new RegExp(
            `^CREATE ROLE "${role}" LOGIN PASSWORD '[0-9a-f]{48}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS$`,
          ),
        ),
        `CREATE DATABASE "${name}" OWNER "${role}"`,
        "SELECT extname FROM pg_catalog.pg_extension WHERE extname <> 'plpgsql'",
        'CREATE EXTENSION IF NOT EXISTS "vector" WITH SCHEMA public CASCADE',
        'restore',
        expect.stringContaining('count(*)'),
        `SELECT id FROM public.asset WHERE id IN ('${assetId}')`,
        `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`,
        `DROP ROLE IF EXISTS "${role}"`,
      ]);
      const restore = calls[6];
      expect(restore.args).toContain('--no-psqlrc');
      // psql signs in as the scratch role without exposing the password in argv (passed via PGPASSWORD)
      expect(restore.args).toContain(`postgresql://${role}@db:5432/${name}`);
      expect(restore.args.some((arg) => arg.includes(`:${role}`) || /postgresql:\/\/[^@]*:/.test(arg))).toBe(false);
      expect(restore.input).not.toContain('SET ROLE');
      expect(restore.input).toContain('CREATE TABLE asset');
      expect(restore.input).not.toContain('CREATE EXTENSION');
    });

    it('drops the scratch database when the rebuild fails', async () => {
      spawnWith(3);
      await expect(sut.rehearseRestore('/backups/dump.sql.gz', { name, assetIds: [] })).rejects.toThrow();
      expect(calls.at(-2)?.args.at(-1)).toBe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      expect(calls.at(-1)?.args.at(-1)).toBe(`DROP ROLE IF EXISTS "${name}_restore"`);
    });

    it('refuses a dump that would run a program, and still removes the scratch database and role', async () => {
      spawnWith();
      mocks.storage.createPlainReadStream.mockImplementation(() =>
        Readable.from([gzipSync('CREATE TABLE asset (id uuid);\n\\! touch /tmp/x\n')]),
      );
      await expect(sut.rehearseRestore('/backups/dump.sql.gz', { name, assetIds: [] })).rejects.toThrow(
        'not library data',
      );
      expect(calls.find(({ args }) => !args.includes('--command'))?.input ?? '').not.toContain('touch');
      expect(calls.at(-1)?.args.at(-1)).toBe(`DROP ROLE IF EXISTS "${name}_restore"`);
    });

    it('rejects CRLF COPY terminator bypass and digit dollar-quote desync in createSqlCommandGuard', async () => {
      const runGuard = (sqlText: string) =>
        new Promise<void>((resolve, reject) => {
          const guard = createSqlCommandGuard();
          guard.on('error', reject);
          guard.on('end', resolve);
          guard.resume();
          guard.end(Buffer.from(sqlText, 'utf8'));
        });

      await expect(runGuard('COPY public.asset (id) FROM stdin;\r\nrow1\r\n\\.\r\n\\! id\r\n')).rejects.toThrow(
        'not library data',
      );

      await expect(runGuard("SELECT $tag1$'$tag1$;\n\\! id\n")).rejects.toThrow('not library data');

      await expect(
        runGuard("SELECT $tag1$hello 'world'$tag1$;\r\nCOPY public.asset (id) FROM stdin;\r\nrow1\r\n\\.\r\n"),
      ).resolves.toBeUndefined();
    });

    it('blocks psql meta-commands during restoreDatabaseBackup', async () => {
      const dump = [
        '-- Dumped from database version 19beta4',
        'CREATE TABLE public.frameleaf_migrations (name text);',
        'COPY public.frameleaf_migrations (name) FROM stdin;',
        'm1',
        '\\.\r',
        String.raw`\! id`,
        '-- PostgreSQL database dump complete',
        '',
      ].join('\n');
      mocks.storage.createPlainReadStream.mockImplementation(() => Readable.from([dump]));
      mocks.storage.createWriteStream.mockImplementation(() => new PassThrough());
      mocks.storage.stat.mockResolvedValue({ size: dump.length } as Stats);
      mocks.user.hasAdmin.mockResolvedValue(true);
      vi.spyOn(sut, 'verifyDatabaseBackup').mockResolvedValue(undefined);
      mocks.process.spawnDuplexStream
        .mockImplementationOnce(() => mockDuplex()('pg_dump', 0, 'ok', ''))
        .mockImplementationOnce(() => mockDuplex()('gzip', 0, 'ok', ''))
        .mockImplementationOnce(() => mockDuplex()('psql', 0, 'ok', ''));

      await expect(sut.restoreDatabaseBackup('candidate.sql')).rejects.toThrow('not library data');
    });

    it('refuses a name that is not a scratch database', async () => {
      await expect(sut.rehearseRestore('/backups/dump.sql.gz', { name: 'frameleaf', assetIds: [] })).rejects.toThrow(
        'Invalid scratch database name',
      );
      expect(mocks.process.spawnDuplexStream).not.toHaveBeenCalled();
    });

    it('records a passing drill as the restore test', async () => {
      await sut.recordDrillVerification('report-id', 'admin-id', new Date('2026-11-08T03:00:00.000Z'));
      expect(mocks.systemMetadata.set).toHaveBeenCalledWith(SystemMetadataKey.BackupRestoreVerification, {
        metadataVerifiedAt: '2026-11-08T03:00:00.000Z',
        originalsVerifiedAt: '2026-11-08T03:00:00.000Z',
        verifiedBy: 'admin-id',
        drillReportId: 'report-id',
      });
    });
  });

  describe('restore verification (FL-71 CC-9)', () => {
    const day = 24 * 60 * 60 * 1000;
    const now = new Date('2026-09-24T12:00:00.000Z');

    it('is due at once while either part has never been proved', () => {
      expect(restoreVerificationDue({}, now)).toEqual({ dueAt: null, overdue: true });
      expect(restoreVerificationDue({ metadataVerifiedAt: now.toISOString() }, now)).toEqual({
        dueAt: null,
        overdue: true,
      });
    });

    it('is due 90 days after the older of the two tests', () => {
      const recent = new Date(now.getTime() - 10 * day).toISOString();
      const older = new Date(now.getTime() - 80 * day).toISOString();
      expect(restoreVerificationDue({ metadataVerifiedAt: recent, originalsVerifiedAt: older }, now)).toEqual({
        dueAt: new Date(now.getTime() + 10 * day).toISOString(),
        overdue: false,
      });
      const stale = new Date(now.getTime() - 91 * day).toISOString();
      expect(restoreVerificationDue({ metadataVerifiedAt: recent, originalsVerifiedAt: stale }, now).overdue).toBe(
        true,
      );
    });

    it('reports the record with the administrator who made it', async () => {
      mocks.systemMetadata.get.mockResolvedValue({
        metadataVerifiedAt: '2026-09-20T10:00:00.000Z',
        originalsVerifiedAt: null,
        verifiedBy: 'admin-id',
      });
      mocks.user.get.mockResolvedValue({ id: 'admin-id', name: 'Ada' } as never);

      await expect(sut.getRestoreVerification()).resolves.toEqual({
        metadataVerifiedAt: '2026-09-20T10:00:00.000Z',
        originalsVerifiedAt: null,
        verifiedBy: { id: 'admin-id', name: 'Ada' },
        overdue: true,
        dueAt: null,
        intervalDays: 90,
        drillReportId: null,
      });
    });

    it('records the tested parts now and keeps the untested part', async () => {
      mocks.database.withLock.mockImplementation((_lock, fn) => fn());
      mocks.systemMetadata.get.mockImplementation((key) =>
        Promise.resolve(
          (key === SystemMetadataKey.BackupRestoreVerification
            ? { metadataVerifiedAt: '2026-01-01T00:00:00.000Z' }
            : null) as never,
        ),
      );
      mocks.user.get.mockResolvedValue(undefined as never);

      await sut.recordRestoreVerification(authStub.admin, { metadata: false, originals: true });

      expect(mocks.systemMetadata.set).toHaveBeenCalledWith(SystemMetadataKey.BackupRestoreVerification, {
        metadataVerifiedAt: '2026-01-01T00:00:00.000Z',
        originalsVerifiedAt: expect.any(String),
        verifiedBy: authStub.admin.user.id,
        drillReportId: null,
      });
      // FL-71 (CC-10): the review lands in the change history as "Reviewed: Recovery readiness".
      expect(mocks.systemMetadata.set).toHaveBeenCalledWith(SystemMetadataKey.SystemConfigHistory, {
        entries: [
          expect.objectContaining({
            kind: 'review',
            title: 'Reviewed: Recovery readiness',
            actorId: authStub.admin.user.id,
            changes: [],
          }),
        ],
      });
    });
  });
  registerBackupGroup('backup retention cleanup core', buildCleanupCases(getCtx));
  registerBackupDumpCoreSuite(getCtx);
  registerBackupGroup('postgres launch arguments core', buildLaunchArgumentCases(getCtx));
  registerBackupGroup('backup file upload, download, list, and delete core', buildFileOperationCases(getCtx));
  registerBackupGroup('restore backup core behavior', buildRestoreCoreCases(getCtx), () =>
    setupRestoreDefaults(getCtx()),
  );
};
const createBackupServiceWithConfig = (
  deps: ServiceMocks,
  dbConfig: Record<string, unknown>,
  healthRepo?: AutoMocked<InstanceType<typeof MaintenanceHealthRepository>>,
) => {
  const customConfig = {
    getEnv: () => ({ database: { config: dbConfig, skipMigrations: false } }),
    getWorker: () => FrameleafWorker.Api,
    isDev: () => false,
  };
  return new DatabaseBackupService(
    deps.logger as never,
    deps.storage as never,
    customConfig as never,
    deps.systemMetadata as never,
    deps.process,
    deps.database as never,
    deps.user as never,
    deps.job as never,
    healthRepo as never,
  );
};
const createDefaultBackupHarness = () => {
  const deps = getMocks();
  const healthRepo = automock(MaintenanceHealthRepository, { args: [deps.logger], strict: false });
  const service = new DatabaseBackupService(
    deps.logger as never,
    deps.storage as never,
    deps.config,
    deps.systemMetadata as never,
    deps.process,
    deps.database as never,
    deps.user as never,
    deps.job as never,
    healthRepo as never,
  );
  return { sut: service, mocks: deps, healthRepo };
};

const initDumpFolder = async (deps: ServiceMocks, completeDump: string, local: (file: string) => string) => {
  const dir = await mkdtemp(join(tmpdir(), 'fl298-backups-'));
  deps.storage.readdir.mockResolvedValue([]);
  deps.process.spawn.mockReturnValue(mockSpawn(0, 'ok', ''));
  deps.process.spawnDuplexStream.mockImplementation((command) =>
    command === 'gzip' ? createGzip() : mockDuplex()('pg_dump', 0, completeDump, ''),
  );
  deps.storage.createWriteStream.mockImplementation((file) => createWriteStream(local(file)));
  deps.storage.rename.mockImplementation((from, to) => rename(local(from), local(to)));
  deps.storage.unlink.mockImplementation((file) => unlink(local(file)));
  deps.storage.stat.mockImplementation((file) => stat(local(file)));
  deps.storage.createPlainReadStream.mockImplementation((file) => createReadStream(local(file)));
  deps.storage.createGunzip.mockImplementation(() => createGunzip());
  deps.systemMetadata.get.mockResolvedValue({ ...systemConfigStub.backupEnabled });
  return dir;
};
type BackupCtx = () => {
  service: DatabaseBackupService;
  setService: (next: DatabaseBackupService) => void;
  deps: ServiceMocks;
  healthRepo: AutoMocked<InstanceType<typeof MaintenanceHealthRepository>>;
  buildServiceWithDbConfig: (
    dbConfig: Record<string, unknown>,
    healthRepo?: AutoMocked<InstanceType<typeof MaintenanceHealthRepository>>,
  ) => DatabaseBackupService;
};
type SpecEntry = [string, () => unknown];
const registerBackupGroup = (title: string, entries: SpecEntry[], setup?: () => unknown) => {
  describe(title, registerEntries);
  function registerEntries() {
    if (setup) {
      beforeEach(setup);
    }
    for (const [label, fn] of entries) {
      it(label, fn);
    }
  }
};
const setupRestoreDefaults = (context: ReturnType<BackupCtx>) => {
  const { deps, healthRepo, buildServiceWithDbConfig, setService } = context;
  deps.storage.readdir.mockResolvedValue([]);
  deps.process.spawn.mockReturnValue(mockSpawn(0, 'ok', ''));
  deps.process.spawnDuplexStream.mockImplementation(() => mockDuplex()('command', 0, 'ok', ''));
  deps.process.fork.mockImplementation(() => mockSpawn(0, 'Frameleaf Server is listening', ''));
  deps.storage.rename.mockResolvedValue();
  deps.storage.unlink.mockResolvedValue();
  deps.storage.createPlainReadStream.mockImplementation(() => Readable.from(mockData()));
  deps.storage.createWriteStream.mockReturnValue(new PassThrough());
  deps.storage.createGzip.mockReturnValue(new PassThrough());
  deps.storage.createGunzip.mockImplementation(() => new PassThrough());
  const nextService = buildServiceWithDbConfig(
    {
      connectionType: 'parts',
      host: 'myhost',
      port: 1234,
      username: 'mypg',
      password: 'mypwd',
      database: 'myimmich',
    },
    healthRepo,
  );
  vi.spyOn(nextService, 'verifyDatabaseBackup').mockResolvedValue();
  setService(nextService);
};
const buildCleanupCases = (ctx: BackupCtx): SpecEntry[] => [
  [
    'constructs the backup service',
    () => {
      expect(ctx().service).toBeDefined();
    },
  ],
  [
    'leaves backups untouched when count does not exceed keepLastAmount',
    async () => {
      const { service, deps } = ctx();
      deps.systemMetadata.get.mockResolvedValue(systemConfigStub.backupEnabled);
      deps.storage.readdir.mockResolvedValue(['frameleaf-db-backup-1.sql.gz']);
      await service.cleanupDatabaseBackups();
      expect(deps.storage.unlink).not.toHaveBeenCalled();
    },
  ],
  [
    'keeps a temporary file that another backup is still writing',
    async () => {
      const { service, deps } = ctx();
      deps.systemMetadata.get.mockResolvedValue(systemConfigStub.backupEnabled);
      deps.storage.readdir.mockResolvedValue([
        'frameleaf-db-backup-1-v1.sql.gz.tmp',
        'frameleaf-db-backup-2-v1.sql.gz.tmp',
      ]);
      deps.storage.stat.mockImplementation((path) =>
        path.endsWith('1-v1.sql.gz.tmp')
          ? Promise.resolve({ mtimeMs: Date.now() } as Stats)
          : Promise.reject(Object.assign(new Error('gone'), { code: 'ENOENT' })),
      );
      await service.cleanupDatabaseBackups();
      expect(deps.storage.unlink).not.toHaveBeenCalled();
    },
  ],
  [
    'unlinks stale temporary backup artifacts',
    async () => {
      const { service, deps } = ctx();
      deps.systemMetadata.get.mockResolvedValue(systemConfigStub.backupEnabled);
      deps.storage.stat.mockResolvedValue({ mtimeMs: 0 } as Stats);
      const staleFiles = [
        'frameleaf-db-backup-123.sql.gz.tmp',
        `frameleaf-db-backup-${formatStamp('2025-07-25T11:02:16Z')}-v1.234.5-pg19.1.sql.gz.tmp`,
        `frameleaf-db-backup-${formatStamp('2025-07-29T11:01:16Z')}-v1.234.5-pg19.1.sql.gz.tmp`,
      ];
      deps.storage.readdir.mockResolvedValue([
        staleFiles[0],
        staleFiles[1],
        `frameleaf-db-backup-${formatStamp('2025-07-27T11:01:16Z')}-v1.234.5-pg19.1.sql.gz`,
        staleFiles[2],
      ]);
      await service.cleanupDatabaseBackups();
      expect(deps.storage.unlink).toHaveBeenCalledTimes(3);
      for (const file of staleFiles) {
        expect(deps.storage.unlink).toHaveBeenCalledWith(`${getBackupsDir()}/${file}`);
      }
    },
  ],
  [
    'prunes the oldest completed backups exceeding keepLastAmount',
    async () => {
      const { service, deps } = ctx();
      deps.systemMetadata.get.mockResolvedValue(systemConfigStub.backupEnabled);
      deps.storage.readdir.mockResolvedValue(['frameleaf-db-backup-1.sql.gz', 'frameleaf-db-backup-2.sql.gz']);
      await service.cleanupDatabaseBackups();
      expect(deps.storage.unlink).toHaveBeenCalledTimes(1);
      expect(deps.storage.unlink).toHaveBeenCalledWith(`${getBackupsDir()}/frameleaf-db-backup-1.sql.gz`);
    },
  ],
  [
    'prunes both stale temporary files and excess older backups together',
    async () => {
      const { service, deps } = ctx();
      deps.systemMetadata.get.mockResolvedValue(systemConfigStub.backupEnabled);
      deps.storage.stat.mockResolvedValue({ mtimeMs: 0 } as Stats);
      const removed = [
        'frameleaf-db-backup-1753789649000.sql.gz',
        `frameleaf-db-backup-${formatStamp('2025-07-25T11:02:16Z')}-v1.234.5-pg19.1.sql.gz.tmp`,
        `frameleaf-db-backup-${formatStamp('2025-07-27T11:01:16Z')}-v1.234.5-pg19.1.sql.gz`,
      ];
      deps.storage.readdir.mockResolvedValue([
        removed[1],
        removed[2],
        removed[0],
        `frameleaf-db-backup-${formatStamp('2025-07-29T11:01:16Z')}-v1.234.5-pg19.1.sql.gz`,
      ]);
      await service.cleanupDatabaseBackups();
      expect(deps.storage.unlink).toHaveBeenCalledTimes(3);
      for (const file of removed) {
        expect(deps.storage.unlink).toHaveBeenCalledWith(`${getBackupsDir()}/${file}`);
      }
    },
  ],
];
const registerBackupDumpCoreSuite = (ctx: BackupCtx) => {
  const completeDump =
    '--\n-- PostgreSQL database dump\n--\nCREATE TABLE a ();\n--\n-- PostgreSQL database dump complete\n--\n\n\\unrestrict abc\n';
  let folder = '';
  const local = (file: string) => join(folder, basename(file));
  const supportedVersions = [
    { pgVersion: '19beta4 (Debian 19~beta4-1.pgdg12+1)', major: 19 },
    { pgVersion: '19rc1', major: 19 },
    { pgVersion: '19.0', major: 19 },
    { pgVersion: '19.2', major: 19 },
  ];
  const unsupportedVersions = ['13.99.99', '18.0.0', '20.0.0'];
  const entries: SpecEntry[] = [
    [
      'strips uselibpqcompat from DB_URL before invoking pg_dump',
      async () => {
        const { deps, buildServiceWithDbConfig } = ctx();
        const customService = buildServiceWithDbConfig({
          connectionType: 'url',
          url: 'postgresql://postgres:pwd@host:5432/immich?sslmode=require&uselibpqcompat=true',
        });
        deps.database.getPostgresVersion.mockResolvedValue('19.0');
        await customService.handleBackupDatabase();
        expect(deps.process.spawnDuplexStream).toHaveBeenCalled();
        const [, spawnedArgs] = deps.process.spawnDuplexStream.mock.calls[0];
        expect(spawnedArgs).toEqual(['postgresql://postgres@host:5432/immich?sslmode=require', ...PG_DUMP_EXCLUDES]);
      },
    ],
    [
      'completes a dump by streaming to disk and renaming into place',
      async () => {
        const { service, deps } = ctx();
        await expect(service.handleBackupDatabase()).resolves.toBe(JobStatus.Success);
        expect(deps.storage.createWriteStream).toHaveBeenCalled();
        expect(deps.storage.rename).toHaveBeenCalled();
      },
    ],
    [
      'completes a dump and commits the renamed artifact on success',
      async () => {
        const { service, deps } = ctx();
        const outcome = await service.handleBackupDatabase();
        expect(outcome).toBe(JobStatus.Success);
        expect(deps.storage.rename).toHaveBeenCalledOnce();
      },
    ],
    [
      'rejects and skips rename when pg_dump exits non-zero',
      async () => {
        const { service, deps } = ctx();
        deps.process.spawnDuplexStream.mockReturnValueOnce(mockDuplex()('pg_dump', 1, '', 'dump error'));
        await expect(service.handleBackupDatabase()).rejects.toThrow('pg_dump non-zero exit code (1)');
        expect(deps.storage.rename).not.toHaveBeenCalled();
      },
    ],
    [
      'propagates pg_dump errors without promoting the partial file',
      async () => {
        const { service, deps } = ctx();
        deps.process.spawnDuplexStream.mockReturnValueOnce(mockDuplex()('pg_dump', 1, '', 'boom'));
        await expect(service.handleBackupDatabase()).rejects.toThrow('pg_dump non-zero exit code (1)');
        expect(deps.storage.rename).not.toHaveBeenCalled();
      },
    ],
    [
      'rejects when gzip exits non-zero',
      async () => {
        const { service, deps } = ctx();
        deps.process.spawnDuplexStream.mockReturnValueOnce(mockDuplex()('pg_dump', 0, 'data', ''));
        deps.process.spawnDuplexStream.mockReturnValueOnce(mockDuplex()('gzip', 1, '', 'gzip error'));
        await expect(service.handleBackupDatabase()).rejects.toThrow('gzip non-zero exit code (1)');
      },
    ],
    [
      'rejects when creating the output write stream throws',
      async () => {
        const { service, deps } = ctx();
        deps.storage.createWriteStream.mockImplementation(() => {
          throw new Error('disk failure');
        });
        await expect(service.handleBackupDatabase()).rejects.toThrow('disk failure');
      },
    ],
    [
      'destroys spawned child duplex streams when output stream creation fails',
      async () => {
        const { service, deps } = ctx();
        const children: InstanceType<typeof Duplex>[] = [];
        deps.process.spawnDuplexStream.mockImplementation(() => {
          const stream = mockDuplex()('child', 0, 'data', '');
          children.push(stream);
          return stream;
        });
        deps.storage.createWriteStream.mockImplementation(() => {
          throw new Error('ENOENT: no such file or directory');
        });
        await expect(service.handleBackupDatabase()).rejects.toThrow('ENOENT');
        expect(children).toHaveLength(2);
        for (const child of children) {
          expect(child.destroyed).toBe(true);
        }
      },
    ],
    [
      'rejects when atomic rename into the final path fails',
      async () => {
        const { service, deps } = ctx();
        deps.storage.rename.mockRejectedValue(new Error('rename failure'));
        await expect(service.handleBackupDatabase()).rejects.toThrow('rename failure');
      },
    ],
    [
      'swallows cleanup unlink failure while preserving the original pg_dump error',
      async () => {
        const { service, deps } = ctx();
        deps.process.spawnDuplexStream.mockReturnValueOnce(mockDuplex()('pg_dump', 1, '', 'dump failed'));
        deps.storage.unlink.mockRejectedValue(new Error('unlink failed'));
        await expect(service.handleBackupDatabase()).rejects.toThrow('pg_dump non-zero exit code (1)');
        expect(deps.storage.unlink).toHaveBeenCalled();
      },
    ],
    ...supportedVersions.map(({ pgVersion, major }): SpecEntry => [
      `invokes pg_dump ${major} for PostgreSQL ${pgVersion}`,
      async () => {
        const { service, deps } = ctx();
        deps.database.getPostgresVersion.mockResolvedValue(pgVersion);
        await service.handleBackupDatabase();
        expect(deps.process.spawnDuplexStream).toHaveBeenCalledWith(
          `/usr/lib/postgresql/${major}/bin/pg_dump`,
          expect.any(Array),
          expect.any(Object),
        );
      },
    ]),
    ...unsupportedVersions.map((pgVersion): SpecEntry => [
      `returns JobStatus.Failed without spawning pg_dump for unsupported PostgreSQL ${pgVersion}`,
      async () => {
        const { service, deps } = ctx();
        deps.database.getPostgresVersion.mockResolvedValue(pgVersion);
        await expect(service.handleBackupDatabase()).resolves.toBe(JobStatus.Failed);
        expect(deps.process.spawnDuplexStream).not.toHaveBeenCalled();
      },
    ]),
  ];
  describe('database dump creation core behavior', registerDumpCore);
  function registerDumpCore() {
    beforeEach(prepareTempFolder);
    afterEach(cleanupTempFolder);
    for (const [label, fn] of entries) {
      it(label, fn);
    }
    async function prepareTempFolder() {
      const { deps } = ctx();
      folder = await mkdtemp(join(tmpdir(), 'dump-core-backups-'));
      deps.storage.readdir.mockResolvedValue([]);
      deps.process.spawn.mockReturnValue(mockSpawn(0, 'ok', ''));
      deps.process.spawnDuplexStream.mockImplementation((command) =>
        command === 'gzip' ? createGzip() : mockDuplex()('pg_dump', 0, completeDump, ''),
      );
      deps.storage.createWriteStream.mockImplementation((file) => createWriteStream(local(file)));
      deps.storage.rename.mockImplementation((from, to) => rename(local(from), local(to)));
      deps.storage.unlink.mockImplementation((file) => unlink(local(file)));
      deps.storage.stat.mockImplementation((file) => stat(local(file)));
      deps.storage.createPlainReadStream.mockImplementation((file) => createReadStream(local(file)));
      deps.storage.createGunzip.mockImplementation(() => createGunzip());
      deps.systemMetadata.get.mockResolvedValue({ ...systemConfigStub.backupEnabled });
    }
    async function cleanupTempFolder() {
      await rm(folder, { recursive: true, force: true });
    }
  }
};
const buildLaunchArgumentCases = (ctx: BackupCtx): SpecEntry[] => {
  const encodedUrls = [
    { url: 'postgresql://ops%22restore:p%40ss@localhost/frameleaf', user: 'ops"restore', password: 'p@ss' },
    { url: 'postgresql://ops%25owner:p%25ss@localhost/frameleaf', user: 'ops%owner', password: 'p%ss' },
    { url: 'postgresql://localhost/frameleaf?user=ops%22restore', user: 'ops"restore', password: '' },
  ];
  return [
    ...encodedUrls.map(({ url, user, password }): SpecEntry => [
      `decodes URL credentials for role SQL and the child environment: ${user}`,
      async () => {
        const { service, deps } = ctx();
        const env = deps.config.getEnv();
        deps.config.getEnv.mockReturnValue({
          ...env,
          database: { ...env.database, config: { connectionType: 'url', url } },
        });
        const launch = await service.buildPostgresLaunchArguments('psql');
        expect(launch.databaseUsername).toBe(user);
        expect(launch.databasePassword).toBe(password);
        const expected = new URL(url);
        expected.password = '';
        expected.searchParams.delete('password');
        expect(launch.args).toContain(expected.href);
        if (password) {
          expect(launch.args.join(' ')).not.toContain(encodeURIComponent(password));
        }
      },
    ]),
    [
      'builds pg_dump launch arguments from default environment',
      async () => {
        await expect(ctx().service.buildPostgresLaunchArguments('pg_dump')).resolves.toEqual({
          bin: '/usr/lib/postgresql/19/bin/pg_dump',
          args: ['--username', 'postgres', '--host', 'database', '--port', '5432', 'frameleaf', ...PG_DUMP_EXCLUDES],
          databaseMajorVersion: 19,
          databaseUsername: 'postgres',
          databasePassword: 'postgres',
          databaseVersion: PG19_VERSION,
        });
      },
    ],
    [
      'builds standard psql launch arguments from default environment',
      async () => {
        await expect(ctx().service.buildPostgresLaunchArguments('psql')).resolves.toEqual({
          bin: '/usr/lib/postgresql/19/bin/psql',
          args: [
            '--username',
            'postgres',
            '--host',
            'database',
            '--port',
            '5432',
            '--dbname',
            'frameleaf',
            '--echo-all',
            '--output=/dev/null',
          ],
          databaseMajorVersion: 19,
          databaseUsername: 'postgres',
          databasePassword: 'postgres',
          databaseVersion: PG19_VERSION,
        });
      },
    ],
    [
      'adds single-transaction and ON_ERROR_STOP flags when singleTransaction is enabled',
      async () => {
        await expect(ctx().service.buildPostgresLaunchArguments('psql', { singleTransaction: true })).resolves.toEqual({
          bin: '/usr/lib/postgresql/19/bin/psql',
          args: [
            '--username',
            'postgres',
            '--host',
            'database',
            '--port',
            '5432',
            '--dbname',
            'frameleaf',
            '--single-transaction',
            '--set',
            'ON_ERROR_STOP=on',
            '--echo-all',
            '--output=/dev/null',
          ],
          databaseMajorVersion: 19,
          databaseUsername: 'postgres',
          databasePassword: 'postgres',
          databaseVersion: PG19_VERSION,
        });
      },
    ],
    [
      'builds pg_dump arguments from explicit host, port, and credentials',
      async () => {
        const customService = ctx().buildServiceWithDbConfig({
          connectionType: 'parts',
          host: 'myhost',
          port: 1234,
          username: 'mypg',
          password: 'mypwd',
          database: 'myimmich',
        });
        await expect(customService.buildPostgresLaunchArguments('pg_dump')).resolves.toEqual({
          bin: '/usr/lib/postgresql/19/bin/pg_dump',
          args: ['--username', 'mypg', '--host', 'myhost', '--port', '1234', 'myimmich', ...PG_DUMP_EXCLUDES],
          databaseMajorVersion: 19,
          databaseUsername: 'mypg',
          databasePassword: 'mypwd',
          databaseVersion: PG19_VERSION,
        });
      },
    ],
    [
      'builds single-transaction psql arguments from explicit parts',
      async () => {
        const customService = ctx().buildServiceWithDbConfig({
          connectionType: 'parts',
          host: 'myhost',
          port: 1234,
          username: 'mypg',
          password: 'mypwd',
          database: 'myimmich',
        });
        await expect(customService.buildPostgresLaunchArguments('psql', { singleTransaction: true })).resolves.toEqual({
          bin: '/usr/lib/postgresql/19/bin/psql',
          args: [
            '--username',
            'mypg',
            '--host',
            'myhost',
            '--port',
            '1234',
            '--dbname',
            'myimmich',
            '--single-transaction',
            '--set',
            'ON_ERROR_STOP=on',
            '--echo-all',
            '--output=/dev/null',
          ],
          databaseMajorVersion: 19,
          databaseUsername: 'mypg',
          databasePassword: 'mypwd',
          databaseVersion: PG19_VERSION,
        });
      },
    ],
    [
      'builds sanitized URL pg_dump arguments',
      async () => {
        const customService = ctx().buildServiceWithDbConfig({
          connectionType: 'url',
          url: 'postgresql://mypg:mypwd@myhost:1234/myimmich?sslmode=require&uselibpqcompat=true',
        });
        await expect(customService.buildPostgresLaunchArguments('pg_dump')).resolves.toEqual({
          bin: '/usr/lib/postgresql/19/bin/pg_dump',
          args: ['postgresql://mypg@myhost:1234/myimmich?sslmode=require', ...PG_DUMP_EXCLUDES],
          databaseMajorVersion: 19,
          databaseUsername: 'mypg',
          databasePassword: 'mypwd',
          databaseVersion: PG19_VERSION,
        });
      },
    ],
    [
      'builds sanitized URL single-transaction psql arguments',
      async () => {
        const customService = ctx().buildServiceWithDbConfig({
          connectionType: 'url',
          url: 'postgresql://mypg:mypwd@myhost:1234/myimmich?sslmode=require&uselibpqcompat=true',
        });
        await expect(customService.buildPostgresLaunchArguments('psql', { singleTransaction: true })).resolves.toEqual({
          bin: '/usr/lib/postgresql/19/bin/psql',
          args: [
            '--dbname',
            'postgresql://mypg@myhost:1234/myimmich?sslmode=require',
            '--single-transaction',
            '--set',
            'ON_ERROR_STOP=on',
            '--echo-all',
            '--output=/dev/null',
          ],
          databaseMajorVersion: 19,
          databaseUsername: 'mypg',
          databasePassword: 'mypwd',
          databaseVersion: PG19_VERSION,
        });
      },
    ],
    [
      'falls back to default postgres credentials for malformed URLs',
      async () => {
        const customService = ctx().buildServiceWithDbConfig({
          connectionType: 'url',
          url: 'post://gresql://mypg:myp@wd@myhos:t:1234/myimmich?sslmode=require&uselibpqcompat=true',
        });
        await expect(customService.buildPostgresLaunchArguments('psql')).resolves.toEqual({
          bin: '/usr/lib/postgresql/19/bin/psql',
          args: [
            '--dbname',
            'post://gresql//mypg:myp@wd@myhos:t:1234/myimmich?sslmode=require',
            '--echo-all',
            '--output=/dev/null',
          ],
          databaseMajorVersion: 19,
          databaseUsername: 'postgres',
          databasePassword: '',
          databaseVersion: PG19_VERSION,
        });
      },
    ],
    [
      'falls back to default postgres credentials for unix socket URLs unparsable by new URL',
      async () => {
        const customService = ctx().buildServiceWithDbConfig({
          connectionType: 'url',
          url: 'socket://mypg:mypwd@/var/run/postgresql?db=myimmich',
        });
        await expect(customService.buildPostgresLaunchArguments('pg_dump')).resolves.toEqual({
          bin: '/usr/lib/postgresql/19/bin/pg_dump',
          args: ['socket://mypg:mypwd@/var/run/postgresql?db=myimmich', ...PG_DUMP_EXCLUDES],
          databaseMajorVersion: 19,
          databaseUsername: 'postgres',
          databasePassword: '',
          databaseVersion: PG19_VERSION,
        });
      },
    ],
  ];
};
const buildFileOperationCases = (ctx: BackupCtx): SpecEntry[] => {
  return [
    [
      'rejects uploads with invalid backup filenames',
      async () => {
        await expect(ctx().service.uploadBackup({ originalname: 'invalid backup' } as never)).rejects.toThrow(
          new BadRequestException('Invalid backup name!'),
        );
      },
    ],
    [
      'writes a valid uploaded backup without overwriting existing files',
      async () => {
        const { service, deps } = ctx();
        await service.uploadBackup({ originalname: 'path.sql.gz', buffer: 'buffer' } as never);
        expect(deps.storage.createFile).toHaveBeenCalledWith('/data/backups/uploaded-path.sql.gz', 'buffer');
        expect(deps.storage.createOrOverwriteFile).not.toHaveBeenCalled();
      },
    ],
    [
      'appends a sequence counter when an uploaded backup name collides (FL-1769)',
      async () => {
        const { service, deps } = ctx();
        deps.storage.createFile.mockRejectedValueOnce(Object.assign(new Error('exists'), { code: 'EEXIST' }));
        await service.uploadBackup({ originalname: 'path.sql.gz', buffer: 'buffer' } as never);
        expect(deps.storage.createFile).toHaveBeenLastCalledWith('/data/backups/uploaded-2-path.sql.gz', 'buffer');
      },
    ],
    [
      'rejects downloads requesting an invalid backup filename',
      () => {
        expect(() => ctx().service.downloadBackup('invalid backup')).toThrow(
          new BadRequestException('Invalid backup name!'),
        );
      },
    ],
    [
      'resolves the filesystem path for a valid backup download',
      () => {
        expect(ctx().service.downloadBackup('hello.sql.gz')).toEqual(
          expect.objectContaining({ path: '/data/backups/hello.sql.gz' }),
        );
      },
    ],
    [
      'returns valid completed backups sorted newest first and ignores .tmp and cloud-backup leftovers',
      async () => {
        const { service, deps } = ctx();
        deps.storage.readdir.mockResolvedValue([
          `frameleaf-db-backup-${formatStamp('2025-07-25T11:02:16Z')}-v1.234.5-pg19.1.sql.gz.tmp`,
          `frameleaf-db-backup-${formatStamp('2025-07-27T11:01:16Z')}-v1.234.5-pg19.1.sql.gz`,
          'frameleaf-db-backup-1753789649000.sql.gz',
          `frameleaf-db-backup-${formatStamp('2025-07-29T11:01:16Z')}-v1.234.5-pg19.1.sql.gz`,
          'cloud-backup-frameleaf-db-backup-20250730T110116-v1.234.5-pg19.1.sql.gz',
        ]);
        deps.storage.stat.mockResolvedValue({ size: 1024 } as Stats);
        await expect(service.listBackups()).resolves.toMatchObject({
          backups: [
            { filename: 'frameleaf-db-backup-20250729T110116-v1.234.5-pg19.1.sql.gz', filesize: 1024 },
            { filename: 'frameleaf-db-backup-20250727T110116-v1.234.5-pg19.1.sql.gz', filesize: 1024 },
            { filename: 'frameleaf-db-backup-1753789649000.sql.gz', filesize: 1024 },
          ],
        });
      },
    ],
    [
      'rejects deletion requests containing invalid backup filenames',
      async () => {
        await expect(ctx().service.deleteBackup(['filename'])).rejects.toThrow(
          new BadRequestException('Invalid backup name!'),
        );
      },
    ],
    [
      'unlinks each requested backup file inside the backups directory',
      async () => {
        const { service, deps } = ctx();
        await service.deleteBackup(['filename.sql']);
        expect(deps.storage.unlink).toHaveBeenCalledOnce();
        expect(deps.storage.unlink).toHaveBeenCalledWith(`${getBackupsDir()}/filename.sql`);
      },
    ],
  ];
};
const buildRestoreCoreCases = (ctx: BackupCtx): SpecEntry[] => {
  return [
    [
      'rejects restoring a filename that fails format validation',
      async () => {
        await expect(ctx().service.restoreDatabaseBackup('filename')).rejects.toThrow('Invalid backup file format!');
      },
    ],
    [
      'quotes embedded double quotes in the database role used for schema grants',
      async () => {
        const { service, deps } = ctx();
        vi.spyOn(service, 'buildPostgresLaunchArguments').mockResolvedValue({
          bin: 'psql',
          args: [],
          databaseUsername: 'ops"restore',
          databasePassword: '',
          databaseVersion: '19.1',
        });
        deps.user.hasAdmin.mockResolvedValue(true);
        let sql = '';
        deps.process.spawnDuplexStream
          .mockImplementationOnce(() => mockDuplex()('pg_dump', 0, 'data', ''))
          .mockImplementationOnce(() => mockDuplex()('gzip', 0, 'data', ''))
          .mockImplementationOnce(() => mockDuplex((chunk) => (sql += chunk))('psql', 0, 'data', ''));
        await service.restoreDatabaseBackup('development-filename.sql');
        expect(sql).toContain('GRANT ALL ON SCHEMA public TO "ops""restore";');
      },
    ],
    [
      'runs safety backup, streams preamble + dump to psql, migrates, and verifies API health',
      async () => {
        const { service, deps, healthRepo } = ctx();
        let psqlStdin = '';
        deps.user.hasAdmin.mockResolvedValue(true);
        deps.process.spawnDuplexStream
          .mockImplementationOnce(() => mockDuplex()('pg_dump', 0, 'ok', ''))
          .mockImplementationOnce(() => mockDuplex()('gzip', 0, 'ok', ''))
          .mockImplementationOnce(() => mockDuplex((chunk) => (psqlStdin += chunk))('psql', 0, 'ok', ''));
        const onProgress = vi.fn();
        await service.restoreDatabaseBackup('development-filename.sql', onProgress);
        expect(onProgress).toHaveBeenCalledWith('backup', 0.05);
        expect(onProgress).toHaveBeenCalledWith('migrations', 0.9);
        expect(healthRepo.checkApiHealth).toHaveBeenCalled();
        expect(deps.process.spawnDuplexStream).toHaveBeenCalledTimes(3);
        expect(deps.process.spawnDuplexStream).toHaveBeenLastCalledWith(
          expect.stringMatching('/bin/psql'),
          [
            '--no-psqlrc',
            '--username',
            'mypg',
            '--host',
            'myhost',
            '--port',
            '1234',
            '--dbname',
            'myimmich',
            '--single-transaction',
            '--set',
            'ON_ERROR_STOP=on',
            '--echo-all',
            '--output=/dev/null',
          ],
          expect.objectContaining({
            env: expect.objectContaining({ PATH: expect.any(String), PGPASSWORD: 'mypwd' }),
          }),
        );
        expect(psqlStdin).toMatchInlineSnapshot(`
          "
            -- drop all other database connections
            SELECT pg_terminate_backend(pid)
            FROM pg_stat_activity
            WHERE datname = current_database()
              AND pid <> pg_backend_pid();

            -- re-create the default schema
            DROP SCHEMA public CASCADE;
            CREATE SCHEMA public;

            -- restore access to schema
            GRANT ALL ON SCHEMA public TO "mypg";
            GRANT ALL ON SCHEMA public TO public;
          -- Dumped from database version 19beta4
          CREATE TABLE public.frameleaf_migrations (name text, timestamp text);
          SELECT 1;
          -- PostgreSQL database dump complete
          "
        `);
      },
    ],
    [
      'aborts restore when the pre-restore safety backup fails',
      async () => {
        const { service, deps } = ctx();
        deps.process.spawnDuplexStream.mockReturnValueOnce(mockDuplex()('pg_dump', 1, '', 'error'));
        const onProgress = vi.fn();
        await expect(service.restoreDatabaseBackup('development-filename.sql', onProgress)).rejects.toThrow(
          'pg_dump non-zero exit code (1)\nerror',
        );
        expect(onProgress).toHaveBeenCalledWith('backup', 0.05);
      },
    ],
    [
      'aborts restore when psql exits with a non-zero status',
      async () => {
        const { service, deps } = ctx();
        deps.process.spawnDuplexStream
          .mockReturnValueOnce(mockDuplex()('pg_dump', 0, 'ok', ''))
          .mockReturnValueOnce(mockDuplex()('gzip', 0, 'ok', ''))
          .mockReturnValueOnce(mockDuplex()('psql', 1, '', 'error'));
        const onProgress = vi.fn();
        await expect(service.restoreDatabaseBackup('development-filename.sql', onProgress)).rejects.toThrow(
          'psql non-zero exit code (1)\nerror',
        );
        expect(onProgress).toHaveBeenCalledWith('backup', 0.05);
      },
    ],
    [
      'triggers rollback when post-restore database migrations fail',
      async () => {
        const { service, deps, healthRepo } = ctx();
        deps.database.runMigrations.mockRejectedValue(new Error('Migrations Error'));
        const onProgress = vi.fn();
        await expect(service.restoreDatabaseBackup('development-filename.sql', onProgress)).rejects.toThrow(
          'Migrations Error',
        );
        expect(onProgress).toHaveBeenCalledWith('backup', 0.05);
        expect(onProgress).toHaveBeenCalledWith('migrations', 0.9);
        expect(healthRepo.checkApiHealth).not.toHaveBeenCalled();
        expect(deps.process.spawnDuplexStream).toHaveBeenCalledTimes(4);
      },
    ],
    [
      'rolls back when restored database has no admin account',
      async () => {
        const { service, deps } = ctx();
        deps.user.hasAdmin.mockResolvedValue(false);
        const onProgress = vi.fn();
        await expect(service.restoreDatabaseBackup('development-filename.sql', onProgress)).rejects.toThrow(
          'Server health check failed, no admin exists.',
        );
        expect(onProgress).toHaveBeenCalledWith('backup', 0.05);
        expect(onProgress).toHaveBeenCalledWith('migrations', 0.9);
        expect(onProgress).toHaveBeenCalledWith('rollback', 0);
        expect(deps.user.hasAdmin).toHaveBeenCalled();
        expect(deps.process.spawnDuplexStream).toHaveBeenCalledTimes(4);
      },
    ],
    [
      'rolls back when the post-restore API health check fails',
      async () => {
        const { service, deps, healthRepo } = ctx();
        deps.user.hasAdmin.mockResolvedValue(true);
        healthRepo.checkApiHealth.mockRejectedValue(new Error('Health Error'));
        const onProgress = vi.fn();
        await expect(service.restoreDatabaseBackup('development-filename.sql', onProgress)).rejects.toThrow(
          'Health Error',
        );
        expect(onProgress).toHaveBeenCalledWith('backup', 0.05);
        expect(onProgress).toHaveBeenCalledWith('migrations', 0.9);
        expect(onProgress).toHaveBeenCalledWith('rollback', 0);
        expect(deps.user.hasAdmin).toHaveBeenCalled();
        expect(healthRepo.checkApiHealth).toHaveBeenCalled();
        expect(deps.process.spawnDuplexStream).toHaveBeenCalledTimes(4);
      },
    ],
  ];
};
const mockData = () =>
  (function* generateDumpChunks() {
    yield [
      '-- Dumped from database version 19beta4',
      'CREATE TABLE public.frameleaf_migrations (name text, timestamp text);',
      'SELECT 1;',
      '-- PostgreSQL database dump complete',
      '',
    ].join('\n');
  })();
describe('DatabaseBackupService', runDatabaseBackupSpecs);
