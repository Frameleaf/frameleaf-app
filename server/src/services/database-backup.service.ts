import { BadRequestException, Injectable, Optional } from '@nestjs/common';
import { debounce } from 'lodash-es';
import { DateTime } from 'luxon';
import { randomBytes, randomUUID } from 'node:crypto';
import path, { basename } from 'node:path';
import { Duplex, PassThrough, Readable, Writable } from 'node:stream';
import { finished, pipeline } from 'node:stream/promises';
import { StringDecoder } from 'node:string_decoder';
import { coerce, gt, satisfies } from 'semver';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { serverVersion } from 'src/constants.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { OnJob } from 'src/decorators.js';
import {
  BackupRestoreVerificationRecordDto,
  BackupRestoreVerificationResponseDto,
  DatabaseBackupListResponseDto,
} from 'src/dtos/database-backup.dto.js';
import {
  CacheControl,
  DatabaseLock,
  JobName,
  JobStatus,
  QueueName,
  StorageFolder,
  SystemMetadataKey,
} from 'src/enum.js';
import { MaintenanceHealthRepository } from 'src/maintenance/maintenance-health.repository.js';
import { advanceJobProgress, jobFailed, jobSignal } from 'src/queue/context.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { ProcessRepository } from 'src/repositories/process.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { appendConfigHistory, readConfigHistory, reviewHistoryTitle } from 'src/utils/config-history.js';
import { getConfig } from 'src/utils/config.js';
import {
  UnsupportedPostgresError,
  findDatabaseBackupVersion,
  isCloudBackupDumpName,
  isFailedDatabaseBackupName,
  isValidDatabaseBackupName,
  isValidDatabaseRoutineBackupName,
} from 'src/utils/database-backups.js';
import { advanceExecutionProgress, executionSignal } from 'src/utils/execution-signal.js';
import { FileDownloadResponse } from 'src/utils/file.js';

/** FL-71 (CC-9): how often a backup should be proved to restore before the Overview asks again. */
export const RESTORE_VERIFICATION_INTERVAL_DAYS = 90;

/**
 * When the next restore test is due and whether it is overdue: never proved (either part) is due
 * now; otherwise the older of the two records plus the interval.
 */
export const restoreVerificationDue = (
  record: { metadataVerifiedAt?: string | null; originalsVerifiedAt?: string | null },
  now: Date,
): { dueAt: string | null; overdue: boolean } => {
  if (!record.metadataVerifiedAt || !record.originalsVerifiedAt) {
    return { dueAt: null, overdue: true };
  }
  const oldest = Math.min(Date.parse(record.metadataVerifiedAt), Date.parse(record.originalsVerifiedAt));
  const dueAt = new Date(oldest + RESTORE_VERIFICATION_INTERVAL_DAYS * 24 * 60 * 60 * 1000);
  return { dueAt: dueAt.toISOString(), overdue: dueAt.getTime() <= now.getTime() };
};

/** FL-511: the first-boot place import's staging table (MapRepository.importGeodata). */
const GEODATA_STAGING_TABLE = 'geodata_places_tmp';

/** FL-511: pg_dump failed because a table it had listed was renamed or dropped before it could lock it. */
const isVanishedRelationError = (error: unknown) =>
  error instanceof Error && /pg_dump[\s\S]*relation "[^"]+" does not exist/.test(error.message);

/** The final marker written by pg_dump only after the database dump finishes. */
const DUMP_COMPLETE = /-- PostgreSQL database dump complete/;
/** Newer `pg_dump` versions write an `unrestrict` meta-command line after it; this much of the end is checked. */
const DUMP_TAIL_BYTES = 4096;
const FAILED_BACKUP_IDLE_MS = 60 * 60 * 1000;
/**
 * While a dump is verified (read only, so its modification time stands still) its temporary file is
 * touched this often, so that another worker's cleanup, which has only idle time to go by, keeps it.
 */
const BACKUP_VERIFY_HEARTBEAT_MS = 5 * 60 * 1000;

export class DatabaseBackupVerificationError extends Error {
  constructor(reason: string) {
    super(`The backup is not a complete dump: ${reason}`);
    this.name = 'DatabaseBackupVerificationError';
  }
}

@Injectable()
export class DatabaseBackupService {
  /** Temporary files of the dumps this service is writing or verifying right now; cleanup never touches them. */
  private readonly activeTemporaryFiles = new Set<string>();

  constructor(
    private readonly logger: LoggingRepository,
    private readonly storageRepository: StorageRepository,
    private readonly configRepository: ConfigRepository,
    private readonly systemMetadataRepository: SystemMetadataRepository,
    private readonly processRepository: ProcessRepository,
    private readonly databaseRepository: DatabaseRepository,
    private readonly userRepository: UserRepository,
    @Optional()
    private readonly jobRepository: JobRepository,
    @Optional()
    private readonly maintenanceHealthRepository: MaintenanceHealthRepository,
  ) {
    this.logger.setContext(this.constructor.name);
  }

  // FL-362: the library data copy has no timer of its own any more. The one backup schedule
  // (`BackupSequenceService`) queues this job first and waits for it, then Buddy Backup, then Cloud
  // Backup. It is also what "Take a snapshot now" queues, so every snapshot is made here (FL-657).
  @OnJob({ name: JobName.DatabaseBackup, queue: QueueName.BackupDatabase })
  async handleBackupDatabase(): Promise<JobStatus> {
    try {
      // An interrupted attempt may already have published a verified dump. Never overwrite it on replay.
      await this.createDatabaseBackup('', { label: randomUUID() });
    } catch (error) {
      if (error instanceof UnsupportedPostgresError) {
        return jobFailed(error);
      }

      throw error;
    }

    await this.cleanupDatabaseBackups();
    return JobStatus.Success;
  }

  async buildPostgresLaunchArguments(
    bin: 'pg_dump' | 'pg_dumpall' | 'psql',
    options: {
      singleTransaction?: boolean;
      /** FL-879: connect to this database instead of the library's (a restore drill's scratch copy). */
      database?: string;
      /** FL-879: sign in as this role instead of the library's own (the restore drill's scratch role). */
      username?: string;
      password?: string;
      /** FL-879: psql prints query results instead of echoing its input for progress. */
      results?: boolean;
    } = {},
  ): Promise<{
    bin: string;
    args: string[];
    databaseUsername: string;
    databasePassword: string;
    databaseVersion: string;
    databaseMajorVersion?: number;
  }> {
    const {
      database: { config: databaseConfig },
    } = this.configRepository.getEnv();
    const isUrlConnection = databaseConfig.connectionType === 'url';

    const databaseVersion = await this.databaseRepository.getPostgresVersion();
    const databaseSemver = coerce(databaseVersion);
    const databaseMajorVersion = databaseSemver?.major;

    const args: string[] = [];
    let databaseUsername;
    let databasePassword;

    if (isUrlConnection) {
      if (bin !== 'pg_dump') {
        args.push('--dbname');
      }

      let url = databaseConfig.url;
      if (URL.canParse(databaseConfig.url)) {
        const parsedUrl = new URL(databaseConfig.url);
        // remove known bad parameters
        parsedUrl.searchParams.delete('uselibpqcompat');

        databaseUsername = decodeURIComponent(parsedUrl.username) || parsedUrl.searchParams.get('user');
        databasePassword = decodeURIComponent(parsedUrl.password);
        // libpq prefers query parameters over the address itself, so an override drops the conflicting ones
        if (options.database) {
          parsedUrl.pathname = `/${encodeURIComponent(options.database)}`;
          parsedUrl.searchParams.delete('dbname');
        }
        if (options.username) {
          parsedUrl.searchParams.delete('user');
          parsedUrl.searchParams.delete('password');
          parsedUrl.username = encodeURIComponent(options.username);
          parsedUrl.password = encodeURIComponent(options.password ?? '');
          databaseUsername = options.username;
          databasePassword = options.password ?? '';
        }

        url = parsedUrl.href;
      } else if (options.database) {
        throw new Error('The database address cannot be read, so a scratch database cannot be used');
      }

      // assume typical values if we can't parse URL or not present
      databaseUsername ??= 'postgres';
      databasePassword ??= '';

      args.push(url);
    } else {
      databaseUsername = options.username ?? databaseConfig.username;
      databasePassword = options.username ? (options.password ?? '') : databaseConfig.password;

      args.push(
        '--username',
        databaseUsername,
        '--host',
        databaseConfig.host,
        '--port',
        databaseConfig.port.toString(),
      );

      switch (bin) {
        case 'pg_dump': {
          break;
        }
        case 'pg_dumpall': {
          args.push('--database');
          break;
        }
        case 'psql': {
          args.push('--dbname');
          break;
        }
      }

      args.push(options.database ?? databaseConfig.database);
    }

    switch (bin) {
      case 'pg_dump': {
        args.push(
          '--clean',
          '--if-exists',
          // FL-352: the place pack ships with the server and is put back when the tables are empty, so a
          // backup carries the tables without their rows. An item's own matches (asset_landmark) stay in.
          '--exclude-table-data=public.landmark',
          '--exclude-table-data=public.landmark_area',
          // FL-511: the first-boot place import stages rows here, then swaps or drops it. It is never
          // library data, and a dump that lists it can fail when the swap lands before the table locks.
          `--exclude-table=public.${GEODATA_STAGING_TABLE}`,
        );
        break;
      }
      case 'pg_dumpall': {
        args.push('--clean', '--if-exists');
        break;
      }
      case 'psql': {
        if (options.singleTransaction) {
          args.push(
            // don't commit any transaction on failure
            '--single-transaction',
            // exit with non-zero code on error
            '--set',
            'ON_ERROR_STOP=on',
          );
        }

        args.push(
          ...(options.results
            ? ['--no-psqlrc', '--no-align', '--tuples-only', '--quiet']
            : [
                // used for progress monitoring
                '--echo-all',
                '--output=/dev/null',
              ]),
        );
        break;
      }
    }

    if (!databaseMajorVersion || !databaseSemver || !satisfies(databaseSemver, '>=19.0.0 <20.0.0')) {
      this.logger.error(`Database Restore Failure: Unsupported PostgreSQL version: ${databaseVersion}`);
      throw new UnsupportedPostgresError(databaseVersion);
    }

    return {
      bin: `/usr/lib/postgresql/${databaseMajorVersion}/bin/${bin}`,
      args,
      databaseUsername,
      databasePassword,
      databaseVersion,
      databaseMajorVersion,
    };
  }

  /**
   * A full `pg_dump` of the database, gzipped into `<media>/backups`, written to a `.tmp` file and renamed
   * once complete. FL-295: `label` goes between the timestamp and the version (the pre-upgrade copy), and
   * `verify` checks the temporary file is a complete dump before it is renamed. FL-298: every backup is
   * verified by default (routine, restore point, cloud dump), so an empty or partial file never counts.
   */
  async createDatabaseBackup(
    filenamePrefix: string = '',
    {
      label,
      verify = true,
      snapshot,
      signal = executionSignal(),
      progress = advanceExecutionProgress,
    }: {
      label?: string;
      verify?: boolean;
      snapshot?: string;
      signal?: AbortSignal;
      progress?: (bytes: number) => void;
    } = {},
  ): Promise<string> {
    this.logger.debug(`Database Backup Started`);

    const { bin, args, databasePassword, databaseVersion, databaseMajorVersion } =
      await this.buildPostgresLaunchArguments('pg_dump');
    if (snapshot !== undefined) {
      if (!/^[\da-f]+-[\da-f]+-\d+$/i.test(snapshot)) throw new Error('Invalid PostgreSQL backup snapshot');
      args.push(`--snapshot=${snapshot}`);
    }

    this.logger.log(`Database Backup Starting. Database Version: ${databaseMajorVersion}`);

    const timestamp = DateTime.now().toFormat("yyyyLLdd'T'HHmmss");
    const filename = `${filenamePrefix}frameleaf-db-backup-${timestamp}${label ? `-${label}` : ''}-v${serverVersion.toString()}-pg${databaseVersion.split(' ', 1)[0]}.sql.gz`;
    const backupFilePath = path.join(StorageCore.getBaseFolder(StorageFolder.Backups), filename);
    const temporaryFilePath = `${backupFilePath}.tmp`;

    let pgdump: Duplex | undefined;
    let gzip: Duplex | undefined;

    this.activeTemporaryFiles.add(temporaryFilePath);
    try {
      pgdump = this.processRepository.spawnDuplexStream(bin, args, {
        signal,
        env: {
          PATH: process.env.PATH,
          PGPASSWORD: databasePassword,
        },
      });

      gzip = this.processRepository.spawnDuplexStream('gzip', ['--rsyncable'], { signal });
      pgdump.on('data', (chunk: Buffer) => progress(chunk.length));
      const fileStream = this.storageRepository.createWriteStream(temporaryFilePath);

      await pipeline(pgdump, gzip, fileStream, { signal });
      if (verify) {
        await this.verifyDatabaseBackup(temporaryFilePath, {
          signal,
          progress: this.keepingAlive(temporaryFilePath, progress),
        });
      }
      signal?.throwIfAborted();
      await this.storageRepository.rename(temporaryFilePath, backupFilePath);
    } catch (error) {
      this.logger.error(`Database Backup Failure: ${error}`);
      pgdump?.destroy();
      gzip?.destroy();
      await Promise.all(
        [pgdump, gzip].filter((stream): stream is Duplex => !!stream).map((stream) => finished(stream).catch(() => {})),
      );
      await this.storageRepository
        .unlink(temporaryFilePath)

        .catch((error) => this.logger.error(`Failed to delete failed backup file: ${error}`));
      throw error;
    } finally {
      this.activeTemporaryFiles.delete(temporaryFilePath);
    }

    this.logger.log(`Database Backup Success`);
    return backupFilePath;
  }

  /** `progress`, also touching the file's modification time now and then while it is only read. */
  private keepingAlive(filePath: string, progress: (bytes: number) => void): (bytes: number) => void {
    let touchedAt = Date.now();
    return (bytes) => {
      progress(bytes);
      const now = Date.now();
      if (now - touchedAt >= BACKUP_VERIFY_HEARTBEAT_MS) {
        touchedAt = now;
        const at = new Date(now);
        void this.storageRepository.utimes(filePath, at, at).catch(() => void 0);
      }
    };
  }

  /**
   * FL-295: whether a gzipped dump is complete: not empty, a valid gzip stream to its end, and SQL that
   * ends with the line `pg_dump` writes once it has finished. Throws
   * {@link DatabaseBackupVerificationError} saying what is wrong.
   */
  async verifyDatabaseBackup(
    filePath: string,
    {
      signal = executionSignal(),
      progress = advanceExecutionProgress,
    }: { signal?: AbortSignal; progress?: (bytes: number) => void } = {},
  ): Promise<void> {
    const { size } = await this.storageRepository.stat(filePath);
    if (!size) {
      throw new DatabaseBackupVerificationError(`${basename(filePath)} is empty`);
    }

    let bytes = 0;
    let tail = '';
    try {
      await pipeline(
        this.storageRepository.createPlainReadStream(filePath),
        this.storageRepository.createGunzip(),
        new Writable({
          write(chunk: Buffer, _encoding, callback) {
            bytes += chunk.length;
            progress(chunk.length);
            tail = (tail + chunk.toString('latin1')).slice(-DUMP_TAIL_BYTES);
            callback();
          },
        }),
        { signal },
      );
    } catch (error) {
      throw new DatabaseBackupVerificationError(`${basename(filePath)} is not a complete gzip file (${error})`);
    }

    if (bytes === 0) {
      throw new DatabaseBackupVerificationError(`${basename(filePath)} is empty once uncompressed`);
    }

    if (!DUMP_COMPLETE.test(tail)) {
      throw new DatabaseBackupVerificationError(`${basename(filePath)} does not finish like a complete dump`);
    }
  }

  /** Validate before any restore DDL; an Immich dump is a source for import-immich only. */
  private async assertFrameleafBackup(filePath: string): Promise<void> {
    const stream = this.readDatabaseDump(filePath);
    const signal = jobSignal();
    const abort = () => {
      stream.destroy(signal?.reason);
    };
    signal?.addEventListener('abort', abort, { once: true });
    let tail = '';
    let ledger = false;
    let postgres19 = false;
    try {
      signal?.throwIfAborted();
      for await (const chunk of stream) {
        advanceJobProgress(chunk.byteLength);
        const text = tail + chunk.toString();
        ledger ||= /CREATE TABLE (?:public\.)?"?frameleaf_migrations"?\s*\(/.test(text);
        postgres19 ||= /-- Dumped from database version 19(?:[.\s]|beta|rc)/.test(text);
        if (/CREATE SCHEMA "?immich_fork"?|CREATE TABLE (?:public\.)?"?kysely_migrations"?\s*\(/.test(text)) {
          throw new Error(
            'This is not a canonical Frameleaf backup. Use import-immich for a supported Immich library.',
          );
        }
        tail = text.slice(-8192);
      }
      if (!ledger || !postgres19 || !DUMP_COMPLETE.test(tail))
        throw new Error('Restore requires a complete Frameleaf PostgreSQL 19 backup.');
    } finally {
      signal?.removeEventListener('abort', abort);
      stream.destroy();
    }
  }

  private readDatabaseDump(filePath: string): Readable {
    const storage = this.storageRepository;
    let file: Readable | undefined;
    let decoded: Readable | undefined;
    // Opening is deferred until iteration, after the restore fence has been checked.
    const output = Readable.from(
      (async function* () {
        const input = storage.createPlainReadStream(filePath);
        const decoder = filePath.endsWith('.gz') ? storage.createGunzip() : undefined;
        file = input;
        decoded = decoder ?? input;
        try {
          if (decoder) {
            // Pipe does not forward disk errors to the decoder's async iterator.
            input.on('error', (error) => decoder.destroy(error));
            input.pipe(decoder);
          }
          yield* decoder ?? input;
        } finally {
          input.destroy();
          decoder?.destroy();
        }
      })(),
    );
    const destroy = output._destroy.bind(output);
    output._destroy = (error, callback) => {
      // Readable.from waits for generator.return(). Break a pending inner read first so
      // cancellation never waits for a stalled disk stream to yield another chunk.
      file?.destroy(error ?? undefined);
      decoded?.destroy(error ?? undefined);
      destroy(error, callback);
    };
    return output;
  }

  async uploadBackup(file: Express.Multer.File): Promise<void> {
    const backupsFolder = StorageCore.getBaseFolder(StorageFolder.Backups);
    const fn = basename(file.originalname);
    if (!isValidDatabaseBackupName(fn)) {
      throw new BadRequestException('Invalid backup name!');
    }

    // FL-1769: an upload never replaces an earlier one of the same name; the next is numbered instead
    for (let copy = 1; ; copy++) {
      const filePath = path.join(backupsFolder, copy === 1 ? `uploaded-${fn}` : `uploaded-${copy}-${fn}`);
      try {
        await this.storageRepository.createFile(filePath, file.buffer);
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST' || copy >= 1000) {
          throw error;
        }
      }
    }
  }

  downloadBackup(fileName: string): FileDownloadResponse {
    if (!isValidDatabaseBackupName(fileName)) {
      throw new BadRequestException('Invalid backup name!');
    }

    const filePath = path.join(StorageCore.getBaseFolder(StorageFolder.Backups), fileName);

    return {
      path: filePath,
      fileName,
      cacheControl: CacheControl.PrivateWithoutCache,
      contentType: fileName.endsWith('.gz') ? 'application/gzip' : 'application/sql',
    };
  }

  /** FL-71 (CC-9): the last recorded restore test and whether another is due. Administrators only. */
  async getRestoreVerification(): Promise<BackupRestoreVerificationResponseDto> {
    const record = (await this.systemMetadataRepository.get(SystemMetadataKey.BackupRestoreVerification)) ?? {};
    const verifier = record.verifiedBy ? await this.userRepository.get(record.verifiedBy, { withDeleted: true }) : null;
    return {
      metadataVerifiedAt: record.metadataVerifiedAt ?? null,
      originalsVerifiedAt: record.originalsVerifiedAt ?? null,
      verifiedBy: verifier ? { id: verifier.id, name: verifier.name } : null,
      ...restoreVerificationDue(record, new Date()),
      intervalDays: RESTORE_VERIFICATION_INTERVAL_DAYS,
      drillReportId: record.drillReportId ?? null,
    };
  }

  /**
   * FL-71 (CC-9): an administrator records that a restore test succeeded for the database, the
   * original files or both. A part not tested keeps its earlier record.
   */
  async recordRestoreVerification(
    auth: AuthDto,
    dto: BackupRestoreVerificationRecordDto,
  ): Promise<BackupRestoreVerificationResponseDto> {
    const record = (await this.systemMetadataRepository.get(SystemMetadataKey.BackupRestoreVerification)) ?? {};
    const now = new Date().toISOString();
    await this.systemMetadataRepository.set(SystemMetadataKey.BackupRestoreVerification, {
      metadataVerifiedAt: dto.metadata ? now : (record.metadataVerifiedAt ?? null),
      originalsVerifiedAt: dto.originals ? now : (record.originalsVerifiedAt ?? null),
      verifiedBy: auth.user.id,
      drillReportId: null,
    });
    await this.recordReview(auth, 'Recovery readiness', now);
    return this.getRestoreVerification();
  }

  /**
   * FL-879: a restore drill that passed proved both parts: the library data rebuilt in a scratch copy
   * and a sample of originals matched. It is recorded for the administrator who owns the drill.
   */
  async recordDrillVerification(reportId: string, ownerId: string, at = new Date()): Promise<void> {
    const now = at.toISOString();
    await this.systemMetadataRepository.set(SystemMetadataKey.BackupRestoreVerification, {
      metadataVerifiedAt: now,
      originalsVerifiedAt: now,
      verifiedBy: ownerId,
      drillReportId: reportId,
    });
  }

  /**
   * FL-879: rebuild a database dump in a scratch database and count what it holds, never touching the
   * library's own database. The scratch database is created empty, the dump is read through a guard that
   * refuses any psql command except the dump's own `\restrict` lines (so nothing can connect elsewhere or
   * run a program), and the scratch database is dropped whatever happens.
   */
  async rehearseRestore(
    filePath: string,
    { name, assetIds, signal = executionSignal() }: { name: string; assetIds: string[]; signal?: AbortSignal },
  ): Promise<{ counts: { asset: number; user: number; album: number }; presentAssetIds: string[] }> {
    if (!DRILL_DATABASE_NAME.test(name)) throw new Error('Invalid scratch database name');
    const ids = assetIds.filter((id) => UUID_TEXT.test(id));
    const live = await this.buildPostgresLaunchArguments('psql', { results: true });
    const scratch = await this.buildPostgresLaunchArguments('psql', { results: true, database: name });
    const role = `${name}_restore`;
    // The dump is rebuilt by psql signed in as the scratch role itself, never a superuser that switched role:
    // a superuser session could switch back (RESET ROLE, even from dynamic SQL), a role that signed in cannot.
    const secret = randomBytes(24).toString('hex');
    const restore = await this.buildPostgresLaunchArguments('psql', {
      singleTransaction: true,
      database: name,
      username: role,
      password: secret,
    });
    const env = { PATH: process.env.PATH, PGPASSWORD: live.databasePassword };
    const query = async (target: typeof live, command: string) => {
      const child = this.processRepository.spawnDuplexStream(target.bin, [...target.args, '--command', command], {
        signal,
        env,
      });
      child.end();
      const chunks: Buffer[] = [];
      for await (const chunk of child) chunks.push(chunk as Buffer);
      return Buffer.concat(chunks).toString('utf8').trim();
    };
    const dropAll = async () => {
      await query(live, `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await query(live, `DROP ROLE IF EXISTS "${role}"`);
    };
    await dropAll();
    try {
      // The dump is rebuilt by a role that is not a superuser and owns only the scratch database: whatever a
      // damaged or forged dump says, it cannot run programs, write server files or reach other databases.
      // Both are made inside the clean-up, so a failed CREATE DATABASE still drops the role.
      await query(
        live,
        `CREATE ROLE "${role}" LOGIN PASSWORD '${secret}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`,
      );
      await query(live, `CREATE DATABASE "${name}" OWNER "${role}"`);
      // Extensions need a superuser, so the library's own are made here first; the dump's extension lines are dropped.
      const extensions = (await query(live, "SELECT extname FROM pg_catalog.pg_extension WHERE extname <> 'plpgsql'"))
        .split('\n')
        .filter((extension) => /^[a-z\d_-]+$/.test(extension));
      for (const extension of extensions) {
        await query(scratch, `CREATE EXTENSION IF NOT EXISTS "${extension}" WITH SCHEMA public CASCADE`);
      }
      const psql = this.processRepository.spawnDuplexStream(restore.bin, ['--no-psqlrc', ...restore.args], {
        signal,
        env: { PATH: process.env.PATH, PGPASSWORD: secret },
      });
      await pipeline(
        this.readDatabaseDump(filePath),
        createSqlCommandGuard(),
        createSqlExtensionFilter(),
        createSqlOwnerTransformStream(role),
        psql,
        new Writable({ write: (_chunk, _encoding, callback) => callback() }),
        { signal },
      );
      const [asset, user, album] = (
        await query(
          scratch,
          "SELECT (SELECT count(*) FROM public.asset) || ',' || (SELECT count(*) FROM public.\"user\") || ',' || (SELECT count(*) FROM public.album)",
        )
      )
        .split(',')
        .map(Number);
      const present =
        ids.length === 0
          ? ''
          : await query(scratch, `SELECT id FROM public.asset WHERE id IN (${ids.map((id) => `'${id}'`).join(',')})`);
      return {
        counts: { asset, user, album },
        presentAssetIds: present.split('\n').filter((line) => UUID_TEXT.test(line)),
      };
    } finally {
      await dropAll().catch((error: unknown) =>
        this.logger.warn(`Could not remove the scratch database ${name}: ${error}`),
      );
    }
  }

  /**
   * FL-71 (CC-10): a review lands in the settings change history as "Reviewed: {title}"
   * (`CommandCenter.jsx:2495`), with no values. Appended under the settings lock like a save; a
   * failure is logged and never undoes the review.
   */
  private async recordReview(auth: AuthDto, title: string, at: string) {
    try {
      await this.databaseRepository.withLock(DatabaseLock.SystemConfigUpdate, async () => {
        const history = readConfigHistory(
          await this.systemMetadataRepository.get(SystemMetadataKey.SystemConfigHistory),
        );
        await this.systemMetadataRepository.set(
          SystemMetadataKey.SystemConfigHistory,
          appendConfigHistory(
            history,
            {
              id: randomUUID(),
              createdAt: at,
              actorId: auth.user.id,
              actorName: auth.user.name,
              kind: 'review',
              title: reviewHistoryTitle(title),
            },
            [],
          ),
        );
      });
    } catch (error) {
      this.logger.error(`Unable to record the review in the change history: ${error}`);
    }
  }

  async listBackups(): Promise<DatabaseBackupListResponseDto> {
    const backupsFolder = StorageCore.getBaseFolder(StorageFolder.Backups);
    // FL-81: no backups folder yet (nothing was ever backed up) is no backups, not an error.
    const files = await this.storageRepository.readdir(backupsFolder).catch((error: NodeJS.ErrnoException) => {
      if (error?.code === 'ENOENT') {
        return [];
      }
      throw error;
    });
    const timezone = DateTime.local().zoneName;

    const validFiles = files
      // FL-160: a cloud backup run's own temporary dump is never offered for a restore
      .filter((fn) => isValidDatabaseBackupName(fn) && !isCloudBackupDumpName(fn))
      // Newest first by name, with uploaded files after the backups this server made. The comparator
      // must be consistent both ways round, or the order depends on the directory listing.
      .toSorted((a, b) => {
        const uploaded = Number(a.startsWith('uploaded-')) - Number(b.startsWith('uploaded-'));
        return uploaded === 0 ? b.localeCompare(a) : uploaded;
      });

    const backups = await Promise.all(
      validFiles.map(async (filename) => {
        const stats = await this.storageRepository.stat(path.join(backupsFolder, filename));
        return { filename, filesize: stats.size, timezone };
      }),
    );

    return {
      backups,
    };
  }

  async deleteBackup(files: string[]): Promise<void> {
    const backupsFolder = StorageCore.getBaseFolder(StorageFolder.Backups);

    if (files.some((filename) => !isValidDatabaseBackupName(filename))) {
      throw new BadRequestException('Invalid backup name!');
    }

    await Promise.all(files.map((filename) => this.storageRepository.unlink(path.join(backupsFolder, filename))));
  }

  async cleanupDatabaseBackups() {
    this.logger.debug(`Database Backup Cleanup Started`);
    const {
      backup: { database: config },
    } = await getConfig(
      {
        configRepo: this.configRepository,
        metadataRepo: this.systemMetadataRepository,
        logger: this.logger,
      },
      {
        withCache: false,
      },
    );

    const backupsFolder = StorageCore.getBaseFolder(StorageFolder.Backups);
    const files = await this.storageRepository.readdir(backupsFolder);
    const backups: string[] = [];
    const failedBackups: string[] = [];
    for (const filename of files) {
      if (isValidDatabaseRoutineBackupName(filename)) {
        backups.push(filename);
      }
      // Routine dumps can run at the same time (the backup schedule and "Take a snapshot now"), so a
      // temporary file still being written belongs to another dump: one of this service's own is known
      // by name; another worker's is known by idle time, which it keeps resetting while it verifies.
      // Only an idle one has failed.
      if (isFailedDatabaseBackupName(filename)) {
        const temporaryFilePath = path.join(backupsFolder, filename);
        if (this.activeTemporaryFiles.has(temporaryFilePath)) {
          continue;
        }
        const stats = await this.storageRepository.stat(temporaryFilePath).catch(() => null);
        if (stats && Date.now() - stats.mtimeMs > FAILED_BACKUP_IDLE_MS) {
          failedBackups.push(filename);
        }
      }
    }
    backups.sort().reverse();
    const toDelete = [...backups.slice(config.keepLastAmount), ...failedBackups];

    for (const file of toDelete) {
      await this.storageRepository.unlink(path.join(backupsFolder, file));
    }

    this.logger.debug(`Database Backup Cleanup Finished, deleted ${toDelete.length} backups`);
  }

  /**
   * FL-511: the restore's safety copy of the current database. On a freshly installed server the
   * first-boot place import can rename or drop a table between pg_dump listing the tables and locking
   * them, which fails the dump with "relation … does not exist". That is a race, not a broken database,
   * so the dump is taken once more before the restore gives up.
   */
  private async createRestorePoint(): Promise<string> {
    try {
      return await this.createDatabaseBackup('restore-point-');
    } catch (error) {
      if (!isVanishedRelationError(error)) {
        throw error;
      }
      this.logger.warn('A table changed while the safety copy of the database was being made; trying once more');
      try {
        return await this.createDatabaseBackup('restore-point-');
      } catch (retryError) {
        if (!isVanishedRelationError(retryError)) {
          throw retryError;
        }
        throw new Error(
          'The safety copy of the current database could not be made because the server is still setting itself up. Wait a few minutes, then run the restore again.',
          { cause: retryError },
        );
      }
    }
  }

  async restoreDatabaseBackup(
    filename: string,
    progressCb?: (action: 'backup' | 'restore' | 'migrations' | 'rollback', progress: number) => void,
    { keepSafetyBackup = true, fence }: { keepSafetyBackup?: boolean; fence?: DatabaseRestoreFence } = {},
  ): Promise<void> {
    this.logger.debug(`Database Restore Started`);

    let isComplete = false;
    try {
      await fence?.assert();
      if (fence && (!Number.isSafeInteger(fence.backendPid) || fence.backendPid <= 0))
        throw new Error('Invalid restore lock');
      if (!isValidDatabaseBackupName(filename)) {
        throw new Error('Invalid backup file format!');
      }

      const backupFilePath = path.join(StorageCore.getBaseFolder(StorageFolder.Backups), filename);
      await this.storageRepository.stat(backupFilePath);
      await this.assertFrameleafBackup(backupFilePath);

      const version = findDatabaseBackupVersion(filename);

      // FL-81: migrations only move a database forward, so a backup from a newer server cannot run on
      // this one. It is refused before the restore point is made or anything is changed.
      const backupVersion = version ? coerce(version) : null;
      const runningVersion = coerce(serverVersion.toString());
      if (backupVersion && runningVersion && gt(backupVersion, runningVersion)) {
        throw new Error(
          `This backup was made by a newer server (v${backupVersion.toString()}) than the one running (v${runningVersion.toString()}). Update the server first.`,
        );
      }
      const { bin, args, databaseUsername, databasePassword, databaseMajorVersion } =
        await this.buildPostgresLaunchArguments('psql', {
          singleTransaction: true,
        });

      progressCb?.('backup', 0.05);

      const restorePointFilePath = await this.createRestorePoint();

      this.logger.log(`Database Restore Starting. Database Version: ${databaseMajorVersion}`);

      const inputStream = this.readDatabaseDump(backupFilePath);

      const sqlStream = Readable.from(sql(inputStream, databaseUsername, fence));
      const psql = this.processRepository.spawnDuplexStream(bin, args, {
        env: {
          PATH: process.env.PATH,
          PGPASSWORD: databasePassword,
        },
      });

      const [progressSource, progressSink] = createSqlProgressStreams((progress) => {
        if (isComplete) {
          return;
        }

        this.logger.log(`Restore progress ~ ${(progress * 100).toFixed(2)}%`);
        progressCb?.('restore', progress);
      });

      await pipeline(sqlStream, createSqlOwnerTransformStream(databaseUsername), progressSource, psql, progressSink, {
        signal: jobSignal(),
      });

      try {
        await fence?.assert();
        progressCb?.('migrations', 0.9);

        await this.databaseRepository.runMigrations();
        await fence?.assert();
        await this.databaseRepository.resetTransientExecutionState();

        const hasAdmin = await this.userRepository.hasAdmin();
        if (!hasAdmin) {
          throw new Error('Server health check failed, no admin exists.');
        }

        await this.maintenanceHealthRepository.checkApiHealth();
        await fence?.assert();
      } catch (error) {
        // A lost fence belongs to another worker; even rollback must not mutate underneath it.
        await fence?.assert();
        try {
          progressCb?.('rollback', 0);

          const rollbackStream = this.readDatabaseDump(restorePointFilePath);
          const sqlStream = Readable.from(sqlRollback(rollbackStream, databaseUsername, fence));
          const psql = this.processRepository.spawnDuplexStream(bin, args, {
            env: {
              PATH: process.env.PATH,
              PGPASSWORD: databasePassword,
            },
          });

          const [progressSource, progressSink] = createSqlProgressStreams((progress) => {
            if (isComplete) {
              return;
            }

            this.logger.log(`Rollback progress ~ ${(progress * 100).toFixed(2)}%`);
            progressCb?.('rollback', progress);
          });

          await pipeline(sqlStream, progressSource, psql, progressSink);
        } catch (rollbackError) {
          this.logger.error(
            `Rollback after a failed restore did not finish: ${rollbackError}. The database may be incomplete; restore it by hand from the restore point ${restorePointFilePath}.`,
          );
        }

        throw error;
      }

      // The restore point is always made, for the rollback above. After a successful restore it is
      // kept as the administrator's safety backup ("Create a safety backup of the current database
      // first", the template's RestoreDialog) unless they chose not to keep it.
      if (!keepSafetyBackup) {
        await this.storageRepository.unlink(restorePointFilePath).catch((error: unknown) => {
          this.logger.warn(`Could not remove the restore point ${restorePointFilePath}: ${error}`);
        });
      }
    } catch (error) {
      this.logger.error(`Database Restore Failure: ${error}`);
      throw error;
    } finally {
      isComplete = true;
    }

    this.logger.log(`Database Restore Success`);
  }
}

export type DatabaseRestoreFence = { backendPid: number; assert: () => Promise<void> };

const SQL_DROP_CONNECTIONS = (backendPid = 0) => `
  -- drop all other database connections
  SELECT pg_terminate_backend(pid)
  FROM pg_stat_activity
  WHERE datname = current_database()
    AND pid <> pg_backend_pid()${backendPid ? ` AND pid <> ${backendPid}` : ''};
`;

const SQL_RESET_SCHEMA = (username: string) => `
  -- re-create the default schema
  DROP SCHEMA public CASCADE;
  CREATE SCHEMA public;

  -- restore access to schema
  GRANT ALL ON SCHEMA public TO "${username.replaceAll('"', '""')}";
  GRANT ALL ON SCHEMA public TO public;
`;

async function* sql(inputStream: Readable, databaseUsername: string, fence?: DatabaseRestoreFence) {
  try {
    await fence?.assert();
    yield SQL_DROP_CONNECTIONS(fence?.backendPid);
    yield SQL_RESET_SCHEMA(databaseUsername);
    for await (const chunk of inputStream) {
      await fence?.assert();
      yield chunk;
    }
    await fence?.assert();
  } finally {
    inputStream.destroy();
  }
}

async function* sqlRollback(inputStream: Readable, databaseUsername: string, fence?: DatabaseRestoreFence) {
  try {
    await fence?.assert();
    yield SQL_DROP_CONNECTIONS(fence?.backendPid);
    yield SQL_RESET_SCHEMA(databaseUsername);
    for await (const chunk of inputStream) {
      await fence?.assert();
      yield chunk;
    }
    await fence?.assert();
  } finally {
    inputStream.destroy();
  }
}

export function createSqlProgressStreams(cb: (progress: number) => void): [PassThrough, Writable] {
  const STDIN_START_MARKER = Buffer.from('FROM stdin');
  const STDIN_END_MARKER = Buffer.from(String.raw`\.`);

  let sequence = STDIN_START_MARKER;
  let sequenceIdx = 0;

  let linesSent = 0;
  let linesProcessed = 0;

  const startedAt = +Date.now();
  const cbDebounced = debounce(
    () => {
      const progress = source.writableEnded
        ? Math.min(1, linesProcessed / linesSent)
        : // progress simulation while we're in an indeterminate state
          Math.min(0.3, 0.1 + (Date.now() - startedAt) / 1e4);
      cb(progress);
    },
    100,
    {
      maxWait: 100,
    },
  );

  let lastByte = -1;
  const source = new PassThrough({
    transform(chunk, _encoding, callback) {
      for (const byte of chunk) {
        if (sequence === STDIN_START_MARKER && byte === 10 && lastByte !== 10) {
          linesSent += 1;
        }

        lastByte = byte;

        if (sequence[sequenceIdx] !== byte) {
          sequenceIdx = 0;
          continue;
        }
        sequenceIdx += 1;
        if (sequenceIdx === sequence.length) {
          sequenceIdx = 0;
          sequence = sequence === STDIN_START_MARKER ? STDIN_END_MARKER : STDIN_START_MARKER;
        }
      }

      cbDebounced();
      callback(null, chunk);
    },
  });

  const sink = new Writable({
    write(chunk, _encoding, callback) {
      advanceJobProgress(chunk.byteLength);
      for (let newline = chunk.indexOf(10); newline !== -1; newline = chunk.indexOf(10, newline + 1)) {
        linesProcessed++;
      }

      cbDebounced();
      callback();
    },
  });

  return [source, sink];
}

/** FL-879: a restore drill's scratch database; never the library's own. */
export const DRILL_DATABASE_NAME = /^frameleaf_drill_[\da-f]{32}$/;
const UUID_TEXT = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;

/**
 * FL-879: what a dump rebuilt in a scratch database may say. It is SQL and COPY data only:
 * - a psql meta-command anywhere outside a literal, identifier or comment (`\connect`, `\!`, `\o`, `\copy`, …)
 *   fails the stream; psql reads them mid-line too, so the whole text is lexed, not just line starts. Only
 *   pg_dump's own `\restrict`/`\unrestrict` lines and the `\.` that ends COPY data pass;
 * - statements a library dump never holds fail it too: COPY other than `FROM stdin`, programs, server
 *   settings, roles, databases, role switches, `DO` blocks, `LOAD` and languages other than SQL and PL/pgSQL.
 * The restore also runs as a role that is not a superuser, so this is a second line, not the only one.
 */
const FORBIDDEN_STATEMENTS = [
  /\b(?:FROM|TO)\s+PROGRAM\b/i,
  /\bALTER\s+SYSTEM\b/i,
  /\b(?:CREATE|ALTER|DROP)\s+(?:ROLE|USER|GROUP|DATABASE|TABLESPACE|SUBSCRIPTION|SERVER|FOREIGN\s+DATA\s+WRAPPER|EVENT\s+TRIGGER)\b/i,
  /\b(?:SET|RESET)\s+(?:LOCAL\s+|SESSION\s+)?(?:ROLE|SESSION\s+AUTHORIZATION)\b/i,
  /^\s*DO\b/i,
  /^\s*LOAD\b/i,
  /^\s*CREATE\s+(?:OR\s+REPLACE\s+)?(?:FUNCTION|PROCEDURE)\b[\s\S]*\bLANGUAGE\s+(?!sql\b|plpgsql\b)["\w]+/i,
];
const isAllowedCopy = (statement: string) =>
  !/^\s*COPY\b/i.test(statement) || /^\s*COPY\s[^;]*\sFROM\s+stdin\s*$/i.test(statement);

export function createSqlCommandGuard() {
  let carry = '';
  let inCopy = false;
  /** Outside COPY data: normal text, a '…' literal (escaping after E), a "…" identifier, $tag$…$tag$, a block comment. */
  let mode: 'normal' | 'single' | 'escaped' | 'double' | 'dollar' | 'block' = 'normal';
  let dollarTag = '';
  let blockDepth = 0;
  let statement = '';
  const refuse = (): never => {
    throw new Error('The backup holds a command that is not library data');
  };
  const endStatement = () => {
    if (FORBIDDEN_STATEMENTS.some((pattern) => pattern.test(statement)) || !isAllowedCopy(statement)) refuse();
    const copy = /^\s*COPY\s/i.test(statement);
    statement = '';
    return copy;
  };
  const check = (line: string) => {
    if (inCopy) {
      if (line === String.raw`\.`) inCopy = false;
      return;
    }
    if (mode === 'normal' && statement.trim() === '' && /^\\(?:un)?restrict(?:\s+\w+)?\s*$/.test(line)) return;
    for (let index = 0; index < line.length; index++) {
      const char = line[index];
      const next = line[index + 1];
      switch (mode) {
        case 'normal': {
          if (char === '\\') refuse();
          if (char === '-' && next === '-') {
            index = line.length;
            continue;
          }
          if (char === '/' && next === '*') {
            mode = 'block';
            blockDepth = 1;
            index++;
            continue;
          }
          if (char === "'") {
            const previous = line[index - 1] ?? '';
            mode = /[eE]/.test(previous) && !/[\w$]/.test(line[index - 2] ?? '') ? 'escaped' : 'single';
            statement += ' ';
            continue;
          }
          if (char === '"') {
            mode = 'double';
            statement += ' ';
            continue;
          }
          if (char === '$' && !/[\w$]/.test(line[index - 1] ?? '')) {
            const tag = /^\$[A-Za-z_]*\$/.exec(line.slice(index));
            if (tag) {
              mode = 'dollar';
              dollarTag = tag[0];
              index += tag[0].length - 1;
              statement += ' ';
              continue;
            }
          }
          if (char === ';') {
            if (endStatement()) {
              // COPY … FROM stdin: its data starts on the next line
              if (line.slice(index + 1).trim() !== '') refuse();
              inCopy = true;
              return;
            }
            continue;
          }
          statement += char;
          break;
        }
        case 'single': {
          if (char === "'") {
            if (next === "'") index++;
            else mode = 'normal';
          }
          break;
        }
        case 'escaped': {
          if (char === '\\') index++;
          else if (char === "'") {
            if (next === "'") index++;
            else mode = 'normal';
          }
          break;
        }
        case 'double': {
          if (char === '"') {
            if (next === '"') index++;
            else mode = 'normal';
          }
          break;
        }
        case 'dollar': {
          if (char === '$' && line.startsWith(dollarTag, index)) {
            mode = 'normal';
            index += dollarTag.length - 1;
          }
          break;
        }
        case 'block': {
          if (char === '/' && next === '*') {
            blockDepth++;
            index++;
          } else if (char === '*' && next === '/') {
            blockDepth--;
            index++;
            if (blockDepth === 0) mode = 'normal';
          }
          break;
        }
      }
    }
    if (mode === 'normal') statement += '\n';
  };
  return new PassThrough({
    transform(chunk: Buffer, _encoding, callback) {
      try {
        const lines = (carry + chunk.toString('utf8')).split('\n');
        carry = lines.pop() ?? '';
        for (const line of lines) check(line);
        callback(null, chunk);
      } catch (error) {
        callback(error as Error);
      }
    },
    flush(callback) {
      try {
        check(carry);
        if (inCopy || mode !== 'normal') refuse();
        endStatement();
        callback();
      } catch (error) {
        callback(error as Error);
      }
    },
  });
}

/** FL-879: the dump's own extension lines; the scratch database already has the library's extensions. */
export function createSqlExtensionFilter() {
  let carry = '';
  // A chunk can end inside a multi-byte character; the decoder holds those bytes for the next chunk.
  const decoder = new StringDecoder('utf8');
  const keep = (line: string) =>
    !/^(?:DROP EXTENSION IF EXISTS|CREATE EXTENSION IF NOT EXISTS|COMMENT ON EXTENSION) [^;]*;$/.test(line);
  return new PassThrough({
    transform(chunk: Buffer, _encoding, callback) {
      const lines = (carry + decoder.write(chunk)).split('\n');
      carry = lines.pop() ?? '';
      callback(
        null,
        lines
          .filter((line) => keep(line))
          .map((line) => `${line}\n`)
          .join(''),
      );
    },
    flush(callback) {
      carry += decoder.end();
      callback(null, keep(carry) ? carry : '');
    },
  });
}

export function createSqlOwnerTransformStream(databaseUsername: string) {
  const ownerMarker = Buffer.from('OWNER TO ');
  const dataMarker = Buffer.from('FROM stdin');
  const owner = Buffer.from(`"${databaseUsername.replaceAll('"', '""')}"`);
  const carryLength = Math.max(ownerMarker.length, dataMarker.length) - 1;
  let pending = Buffer.alloc(0);
  let replacing = false;
  let quoted = false;
  let dataPart = false;

  return new PassThrough({
    transform(chunk: Buffer, _encoding, callback) {
      if (dataPart) {
        callback(null, chunk);
        return;
      }
      const input = pending.length > 0 ? Buffer.concat([pending, chunk]) : chunk;
      pending = Buffer.alloc(0);
      const parts: Buffer[] = [];
      let offset = 0;
      while (offset < input.length) {
        if (replacing) {
          for (; offset < input.length; offset++) {
            if (input[offset] === 34) {
              quoted = !quoted;
            }
            if (input[offset] === 59 && !quoted) {
              replacing = false;
              break;
            }
          }
          if (replacing) {
            break;
          }
        }
        const ownerAt = input.indexOf(ownerMarker, offset);
        const dataAt = input.indexOf(dataMarker, offset);
        if (dataAt !== -1 && (ownerAt === -1 || dataAt < ownerAt)) {
          // COPY payloads and the rest of the dump must pass through byte-for-byte.
          parts.push(input.subarray(offset));
          dataPart = true;
          break;
        }
        if (ownerAt === -1) {
          const end = Math.max(offset, input.length - carryLength);
          parts.push(input.subarray(offset, end));
          pending = Buffer.from(input.subarray(end));
          break;
        }
        parts.push(input.subarray(offset, ownerAt + ownerMarker.length), owner);
        offset = ownerAt + ownerMarker.length;
        replacing = true;
        quoted = false;
      }
      callback(null, Buffer.concat(parts));
    },
    flush(callback) {
      if (replacing) {
        callback(new Error('Unterminated database owner statement'));
        return;
      }
      callback(null, pending);
    },
  });
}
