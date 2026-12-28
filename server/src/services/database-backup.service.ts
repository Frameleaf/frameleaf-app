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

/** Required cadence (in days) between verified restore tests before Overview flags a reminder. */
export const RESTORE_VERIFICATION_INTERVAL_DAYS = 90;

/** Naming contract for temporary restore-drill scratch databases. */
export const DRILL_DATABASE_NAME = /^frameleaf_drill_[\da-f]{32}$/;

export type DatabaseRestoreFence = { backendPid: number; assert: () => Promise<void> };

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const GEODATA_STAGING_TABLE = 'geodata_places_tmp';
const DUMP_COMPLETE_MARKER = /-- PostgreSQL database dump complete/;
const DUMP_TAIL_BYTES = 4096;
const CANONICAL_SCAN_TAIL_BYTES = 8192;
const FAILED_BACKUP_IDLE_MS = 60 * 60 * 1000;
const VERIFY_HEARTBEAT_MS = 5 * 60 * 1000;
const MAX_UPLOAD_COLLISION_RETRIES = 1000;
const SNAPSHOT_ID_PATTERN = /^[\da-f]+-[\da-f]+-\d+$/i;
const UUID_PATTERN = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const EXTENSION_NAME_PATTERN = /^[a-z\d_-]+$/;
const EXTENSION_DDL_PATTERN =
  /^(?:DROP EXTENSION IF EXISTS|CREATE EXTENSION IF NOT EXISTS|COMMENT ON EXTENSION) [^;]*;$/;
const RESTRICT_METACOMMAND_PATTERN = /^\\(?:un)?restrict(?:\s+\w+)?\s*$/;
const FRAMELEAF_LEDGER_PATTERN = /CREATE TABLE (?:public\.)?"?frameleaf_migrations"?\s*\(/;
const PG19_DUMP_HEADER_PATTERN = /-- Dumped from database version 19(?:[.\s]|beta|rc)/;
const LEGACY_SCHEMA_PATTERN = /CREATE SCHEMA "?immich_fork"?|CREATE TABLE (?:public\.)?"?kysely_migrations"?\s*\(/;
// FL-2449: the map place import drops a table and renames its replacement. pg_dump lists tables and indexes from its
// snapshot but looks some of them up as they are now, so it also reports a dropped one by its number.
const VANISHED_RELATION_PATTERN =
  /pg_dump[\s\S]*(?:relation "[^"]+" does not exist|cache lookup failed for (?:index|relation) \d+)/;

const FORBIDDEN_DRILL_STATEMENTS = [
  /\b(?:FROM|TO)\s+PROGRAM\b/i,
  /\bALTER\s+SYSTEM\b/i,
  /\b(?:CREATE|ALTER|DROP)\s+(?:ROLE|USER|GROUP|DATABASE|TABLESPACE|SUBSCRIPTION|SERVER|FOREIGN\s+DATA\s+WRAPPER|EVENT\s+TRIGGER)\b/i,
  /\b(?:SET|RESET)\s+(?:LOCAL\s+|SESSION\s+)?(?:ROLE|SESSION\s+AUTHORIZATION)\b/i,
  /^\s*DO\b/i,
  /^\s*LOAD\b/i,
  /^\s*CREATE\s+(?:OR\s+REPLACE\s+)?(?:FUNCTION|PROCEDURE)\b[\s\S]*\bLANGUAGE\s+(?!sql\b|plpgsql\b)["\w]+/i,
];

interface DatabaseBackupOptions {
  label?: string;
  verify?: boolean;
  snapshot?: string;
  signal?: AbortSignal;
  progress?: (bytes: number) => void;
}

/** pg_dump stopped because a table or index was dropped or replaced while it ran. A dump of a newer view succeeds. */
export const isVanishedRelationError = (error: unknown): boolean =>
  error instanceof Error && VANISHED_RELATION_PATTERN.test(error.message);

const isAllowedCopyStatement = (statement: string): boolean =>
  !/^\s*COPY\b/i.test(statement) || /^\s*COPY\s[^;]*\sFROM\s+stdin\s*$/i.test(statement);

const buildDropConnectionsSql = (backendPid = 0): string => `
  -- drop all other database connections
  SELECT pg_terminate_backend(pid)
  FROM pg_stat_activity
  WHERE datname = current_database()
    AND pid <> pg_backend_pid()${backendPid ? ` AND pid <> ${backendPid}` : ''};
`;

const buildResetSchemaSql = (username: string): string => `
  -- re-create the default schema
  DROP SCHEMA public CASCADE;
  CREATE SCHEMA public;

  -- restore access to schema
  GRANT ALL ON SCHEMA public TO "${username.replaceAll('"', '""')}";
  GRANT ALL ON SCHEMA public TO public;
`;

async function* prependRestorePrelude(inputStream: Readable, databaseUsername: string, fence?: DatabaseRestoreFence) {
  try {
    await fence?.assert();
    yield buildDropConnectionsSql(fence?.backendPid);
    yield buildResetSchemaSql(databaseUsername);
    for await (const chunk of inputStream) {
      await fence?.assert();
      yield chunk;
    }
    await fence?.assert();
  } finally {
    inputStream.destroy();
  }
}

/**
 * Computes when the next restore verification is due and whether it is currently overdue.
 * Unverified metadata or originals are immediately overdue; otherwise due at the older timestamp + 90 days.
 */
export const restoreVerificationDue = (
  record: { metadataVerifiedAt?: string | null; originalsVerifiedAt?: string | null },
  now: Date,
): { dueAt: string | null; overdue: boolean } => {
  if (!record.metadataVerifiedAt || !record.originalsVerifiedAt) {
    return { dueAt: null, overdue: true };
  }
  const oldestMs = Math.min(Date.parse(record.metadataVerifiedAt), Date.parse(record.originalsVerifiedAt));
  const dueDate = new Date(oldestMs + RESTORE_VERIFICATION_INTERVAL_DAYS * MS_PER_DAY);
  return { dueAt: dueDate.toISOString(), overdue: dueDate.getTime() <= now.getTime() };
};

export class DatabaseBackupVerificationError extends Error {
  constructor(reason: string) {
    super(`The backup is not a complete dump: ${reason}`);
    this.name = 'DatabaseBackupVerificationError';
  }
}

type PostgresTool = 'pg_dump' | 'pg_dumpall' | 'psql';

interface PostgresLaunchOptions {
  singleTransaction?: boolean;
  database?: string;
  username?: string;
  password?: string;
  results?: boolean;
}

interface PostgresLaunchSpec {
  bin: string;
  args: string[];
  databaseUsername: string;
  databasePassword: string;
  databaseVersion: string;
  databaseMajorVersion?: number;
}

@Injectable()
export class DatabaseBackupService {
  /** In-flight `.tmp` dump paths owned by this service instance so cleanup skips active backups. */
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

  @OnJob({ name: JobName.DatabaseBackup, queue: QueueName.BackupDatabase })
  async handleBackupDatabase(): Promise<JobStatus> {
    try {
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
    bin: PostgresTool,
    options: PostgresLaunchOptions = {},
  ): Promise<PostgresLaunchSpec> {
    const {
      database: { config: dbConfig },
    } = this.configRepository.getEnv();

    const databaseVersion = await this.databaseRepository.getPostgresVersion();
    const databaseSemver = coerce(databaseVersion);
    const databaseMajorVersion = databaseSemver?.major;

    const args: string[] = [];
    let databaseUsername: string | null | undefined;
    let databasePassword: string | undefined;

    if (dbConfig.connectionType === 'url') {
      if (bin !== 'pg_dump') {
        args.push('--dbname');
      }

      let connectionUrl = dbConfig.url;
      if (URL.canParse(dbConfig.url)) {
        const parsed = new URL(dbConfig.url);
        parsed.searchParams.delete('uselibpqcompat');

        databaseUsername = decodeURIComponent(parsed.username) || parsed.searchParams.get('user');
        databasePassword = decodeURIComponent(parsed.password) || parsed.searchParams.get('password') || '';

        if (options.database) {
          parsed.pathname = `/${encodeURIComponent(options.database)}`;
          parsed.searchParams.delete('dbname');
        }
        if (options.username) {
          parsed.searchParams.delete('user');
          parsed.username = encodeURIComponent(options.username);
          databaseUsername = options.username;
          databasePassword = options.password ?? '';
        }

        // Never pass plaintext passwords in process argv; PGPASSWORD supplies credentials via env.
        parsed.password = '';
        parsed.searchParams.delete('password');

        connectionUrl = parsed.href;
      } else if (options.database) {
        throw new Error('The database address cannot be read, so a scratch database cannot be used');
      }

      databaseUsername ??= 'postgres';
      databasePassword ??= '';
      args.push(connectionUrl);
    } else {
      databaseUsername = options.username ?? dbConfig.username;
      databasePassword = options.username ? (options.password ?? '') : dbConfig.password;

      args.push('--username', databaseUsername, '--host', dbConfig.host, '--port', String(dbConfig.port));

      if (bin === 'pg_dumpall') {
        args.push('--database');
      } else if (bin === 'psql') {
        args.push('--dbname');
      }
      args.push(options.database ?? dbConfig.database);
    }

    switch (bin) {
      case 'pg_dump': {
        args.push(
          '--clean',
          '--if-exists',
          '--exclude-table-data=public.landmark',
          '--exclude-table-data=public.landmark_area',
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
          args.push('--single-transaction', '--set', 'ON_ERROR_STOP=on');
        }
        args.push(
          ...(options.results
            ? ['--no-psqlrc', '--no-align', '--tuples-only', '--quiet']
            : ['--echo-all', '--output=/dev/null']),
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

  /** Dumps the database, once more if a table or index was swapped while pg_dump ran (FL-2449). */
  async createDatabaseBackup(filenamePrefix = '', options: DatabaseBackupOptions = {}): Promise<string> {
    try {
      return await this.dumpDatabase(filenamePrefix, options);
    } catch (error) {
      // An exported snapshot keeps listing the dropped table, so only its owner can retry, with a new snapshot.
      if (options.snapshot !== undefined || !isVanishedRelationError(error)) {
        throw error;
      }
      this.logger.warn('A table changed while the database was being backed up; trying once more');
      return this.dumpDatabase(filenamePrefix, options);
    }
  }

  private async dumpDatabase(
    filenamePrefix: string,
    {
      label,
      verify = true,
      snapshot,
      signal = executionSignal(),
      progress = advanceExecutionProgress,
    }: DatabaseBackupOptions,
  ): Promise<string> {
    this.logger.debug('Database Backup Started');

    const { bin, args, databasePassword, databaseVersion, databaseMajorVersion } =
      await this.buildPostgresLaunchArguments('pg_dump');

    if (snapshot !== undefined) {
      if (!SNAPSHOT_ID_PATTERN.test(snapshot)) {
        throw new Error('Invalid PostgreSQL backup snapshot');
      }
      args.push(`--snapshot=${snapshot}`);
    }

    this.logger.log(`Database Backup Starting. Database Version: ${databaseMajorVersion}`);

    const timestamp = DateTime.now().toFormat("yyyyLLdd'T'HHmmss");
    const pgVersionToken = databaseVersion.split(' ', 1)[0];
    const labelPart = label ? `-${label}` : '';
    const filename = `${filenamePrefix}frameleaf-db-backup-${timestamp}${labelPart}-v${serverVersion.toString()}-pg${pgVersionToken}.sql.gz`;
    const backupFilePath = path.join(StorageCore.getBaseFolder(StorageFolder.Backups), filename);
    const temporaryFilePath = `${backupFilePath}.tmp`;

    let pgdump: Duplex | undefined;
    let gzip: Duplex | undefined;

    this.activeTemporaryFiles.add(temporaryFilePath);
    try {
      const dump = async () => {
        pgdump = this.processRepository.spawnDuplexStream(bin, args, {
          signal,
          env: {
            PATH: process.env.PATH,
            PGPASSWORD: databasePassword,
          },
        });
        gzip = this.processRepository.spawnDuplexStream('gzip', ['--rsyncable'], { signal });
        pgdump.on('data', (chunk: Buffer) => progress(chunk.length));

        const destination = this.storageRepository.createWriteStream(temporaryFilePath);
        await pipeline(pgdump, gzip, destination, { signal });
      };
      // FL-2475: a table the overnight tidy-up rebuilds looks empty to a view of the database taken before the
      // rebuild. pg_dump takes its view when it starts, so it starts only while no rebuild runs, and no rebuild
      // starts while it runs. A dump from a view that already exists cannot wait: its owner holds the tables.
      await (snapshot === undefined
        ? this.databaseRepository.withSharedLock(DatabaseLock.BackupDatabase, dump)
        : dump());

      if (verify) {
        await this.verifyDatabaseBackup(temporaryFilePath, {
          signal,
          progress: this.withTouchHeartbeat(temporaryFilePath, progress),
        });
      }

      signal?.throwIfAborted();
      await this.storageRepository.rename(temporaryFilePath, backupFilePath);
    } catch (error) {
      this.logger.error(`Database Backup Failure: ${error}`);
      pgdump?.destroy();
      gzip?.destroy();
      await Promise.all(
        [pgdump, gzip]
          .filter((stream): stream is Duplex => Boolean(stream))
          .map((stream) => finished(stream).catch(() => {})),
      );
      await this.storageRepository
        .unlink(temporaryFilePath)
        .catch((unlinkError) => this.logger.error(`Failed to delete failed backup file: ${unlinkError}`));
      throw error;
    } finally {
      this.activeTemporaryFiles.delete(temporaryFilePath);
    }

    this.logger.log('Database Backup Success');
    return backupFilePath;
  }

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

    let uncompressedBytes = 0;
    let tail = '';
    try {
      await pipeline(
        this.storageRepository.createPlainReadStream(filePath),
        this.storageRepository.createGunzip(),
        new Writable({
          write(chunk: Buffer, _encoding, callback) {
            uncompressedBytes += chunk.length;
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

    if (uncompressedBytes === 0) {
      throw new DatabaseBackupVerificationError(`${basename(filePath)} is empty once uncompressed`);
    }

    if (!DUMP_COMPLETE_MARKER.test(tail)) {
      throw new DatabaseBackupVerificationError(`${basename(filePath)} does not finish like a complete dump`);
    }
  }

  async uploadBackup(file: Express.Multer.File): Promise<void> {
    const backupsFolder = StorageCore.getBaseFolder(StorageFolder.Backups);
    const name = basename(file.originalname);
    if (!isValidDatabaseBackupName(name)) {
      throw new BadRequestException('Invalid backup name!');
    }

    for (let copy = 1; ; copy++) {
      const targetName = copy === 1 ? `uploaded-${name}` : `uploaded-${copy}-${name}`;
      const targetPath = path.join(backupsFolder, targetName);
      try {
        await this.storageRepository.createFile(targetPath, file.buffer);
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST' || copy >= MAX_UPLOAD_COLLISION_RETRIES) {
          throw error;
        }
      }
    }
  }

  downloadBackup(fileName: string): FileDownloadResponse {
    if (!isValidDatabaseBackupName(fileName)) {
      throw new BadRequestException('Invalid backup name!');
    }

    return {
      path: path.join(StorageCore.getBaseFolder(StorageFolder.Backups), fileName),
      fileName,
      cacheControl: CacheControl.PrivateWithoutCache,
      contentType: fileName.endsWith('.gz') ? 'application/gzip' : 'application/sql',
    };
  }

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

  async recordRestoreVerification(
    auth: AuthDto,
    dto: BackupRestoreVerificationRecordDto,
  ): Promise<BackupRestoreVerificationResponseDto> {
    const existing = (await this.systemMetadataRepository.get(SystemMetadataKey.BackupRestoreVerification)) ?? {};
    const nowIso = new Date().toISOString();

    await this.systemMetadataRepository.set(SystemMetadataKey.BackupRestoreVerification, {
      metadataVerifiedAt: dto.metadata ? nowIso : (existing.metadataVerifiedAt ?? null),
      originalsVerifiedAt: dto.originals ? nowIso : (existing.originalsVerifiedAt ?? null),
      verifiedBy: auth.user.id,
      drillReportId: null,
    });

    await this.appendReviewHistory(auth, 'Recovery readiness', nowIso);
    return this.getRestoreVerification();
  }

  async recordDrillVerification(reportId: string, ownerId: string, at = new Date()): Promise<void> {
    const verifiedAt = at.toISOString();
    await this.systemMetadataRepository.set(SystemMetadataKey.BackupRestoreVerification, {
      metadataVerifiedAt: verifiedAt,
      originalsVerifiedAt: verifiedAt,
      verifiedBy: ownerId,
      drillReportId: reportId,
    });
  }

  async rehearseRestore(
    filePath: string,
    { name, assetIds, signal = executionSignal() }: { name: string; assetIds: string[]; signal?: AbortSignal },
  ): Promise<{ counts: { asset: number; user: number; album: number }; presentAssetIds: string[] }> {
    if (!DRILL_DATABASE_NAME.test(name)) {
      throw new Error('Invalid scratch database name');
    }

    const validAssetIds = assetIds.filter((id) => UUID_PATTERN.test(id));
    const liveSpec = await this.buildPostgresLaunchArguments('psql', { results: true });
    const scratchSpec = await this.buildPostgresLaunchArguments('psql', { results: true, database: name });
    const scratchRole = `${name}_restore`;
    const scratchPassword = randomBytes(24).toString('hex');
    const restoreSpec = await this.buildPostgresLaunchArguments('psql', {
      singleTransaction: true,
      database: name,
      username: scratchRole,
      password: scratchPassword,
    });

    const liveEnv = { PATH: process.env.PATH, PGPASSWORD: liveSpec.databasePassword };
    const runQuery = async (target: PostgresLaunchSpec, command: string): Promise<string> => {
      const child = this.processRepository.spawnDuplexStream(target.bin, [...target.args, '--command', command], {
        signal,
        env: liveEnv,
      });
      child.end();
      const chunks: Buffer[] = [];
      for await (const chunk of child) {
        chunks.push(chunk as Buffer);
      }
      return Buffer.concat(chunks).toString('utf8').trim();
    };

    const teardownScratch = async () => {
      await runQuery(liveSpec, `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await runQuery(liveSpec, `DROP ROLE IF EXISTS "${scratchRole}"`);
    };

    await teardownScratch();
    try {
      await runQuery(
        liveSpec,
        `CREATE ROLE "${scratchRole}" LOGIN PASSWORD '${scratchPassword}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`,
      );
      await runQuery(liveSpec, `CREATE DATABASE "${name}" OWNER "${scratchRole}"`);

      const installedExtensions = (
        await runQuery(liveSpec, "SELECT extname FROM pg_catalog.pg_extension WHERE extname <> 'plpgsql'")
      )
        .split('\n')
        .filter((ext) => EXTENSION_NAME_PATTERN.test(ext));

      for (const extension of installedExtensions) {
        await runQuery(scratchSpec, `CREATE EXTENSION IF NOT EXISTS "${extension}" WITH SCHEMA public CASCADE`);
      }

      const psql = this.processRepository.spawnDuplexStream(restoreSpec.bin, ['--no-psqlrc', ...restoreSpec.args], {
        signal,
        env: { PATH: process.env.PATH, PGPASSWORD: scratchPassword },
      });

      await pipeline(
        this.openDumpStream(filePath),
        createSqlCommandGuard(),
        createSqlExtensionFilter(),
        createSqlOwnerTransformStream(scratchRole),
        psql,
        new Writable({ write: (_chunk, _encoding, callback) => callback() }),
        { signal },
      );

      const countLine = await runQuery(
        scratchSpec,
        "SELECT (SELECT count(*) FROM public.asset) || ',' || (SELECT count(*) FROM public.\"user\") || ',' || (SELECT count(*) FROM public.album)",
      );
      const [asset, user, album] = countLine.split(',').map(Number);

      const presentOutput =
        validAssetIds.length === 0
          ? ''
          : await runQuery(
              scratchSpec,
              `SELECT id FROM public.asset WHERE id IN (${validAssetIds.map((id) => `'${id}'`).join(',')})`,
            );

      return {
        counts: { asset, user, album },
        presentAssetIds: presentOutput.split('\n').filter((line) => UUID_PATTERN.test(line)),
      };
    } finally {
      await teardownScratch().catch((error: unknown) =>
        this.logger.warn(`Could not remove the scratch database ${name}: ${error}`),
      );
    }
  }

  async listBackups(): Promise<DatabaseBackupListResponseDto> {
    const backupsFolder = StorageCore.getBaseFolder(StorageFolder.Backups);
    const entries = await this.storageRepository.readdir(backupsFolder).catch((error: NodeJS.ErrnoException) => {
      if (error?.code === 'ENOENT') {
        return [];
      }
      throw error;
    });

    const timezone = DateTime.local().zoneName;
    const sortedNames = entries
      .filter((name) => isValidDatabaseBackupName(name) && !isCloudBackupDumpName(name))
      .toSorted((a, b) => {
        const uploadOrder = Number(a.startsWith('uploaded-')) - Number(b.startsWith('uploaded-'));
        return uploadOrder === 0 ? b.localeCompare(a) : uploadOrder;
      });

    const backups = await Promise.all(
      sortedNames.map(async (filename) => {
        const stats = await this.storageRepository.stat(path.join(backupsFolder, filename));
        return { filename, filesize: stats.size, timezone };
      }),
    );

    return { backups };
  }

  async deleteBackup(files: string[]): Promise<void> {
    const backupsFolder = StorageCore.getBaseFolder(StorageFolder.Backups);
    if (files.some((filename) => !isValidDatabaseBackupName(filename))) {
      throw new BadRequestException('Invalid backup name!');
    }

    await Promise.all(files.map((filename) => this.storageRepository.unlink(path.join(backupsFolder, filename))));
  }

  async cleanupDatabaseBackups(): Promise<void> {
    this.logger.debug('Database Backup Cleanup Started');
    const {
      backup: { database: backupConfig },
    } = await getConfig(
      {
        configRepo: this.configRepository,
        metadataRepo: this.systemMetadataRepository,
        logger: this.logger,
      },
      { withCache: false },
    );

    const backupsFolder = StorageCore.getBaseFolder(StorageFolder.Backups);
    const entries = await this.storageRepository.readdir(backupsFolder);

    const routineBackups: string[] = [];
    const staleTempBackups: string[] = [];

    for (const filename of entries) {
      if (isValidDatabaseRoutineBackupName(filename)) {
        routineBackups.push(filename);
      }
      if (isFailedDatabaseBackupName(filename)) {
        const tempPath = path.join(backupsFolder, filename);
        if (this.activeTemporaryFiles.has(tempPath)) {
          continue;
        }
        const stats = await this.storageRepository.stat(tempPath).catch(() => null);
        if (stats && Date.now() - stats.mtimeMs > FAILED_BACKUP_IDLE_MS) {
          staleTempBackups.push(filename);
        }
      }
    }

    routineBackups.sort().reverse();
    const expiredFiles = [...routineBackups.slice(backupConfig.keepLastAmount), ...staleTempBackups];

    for (const file of expiredFiles) {
      await this.storageRepository.unlink(path.join(backupsFolder, file));
    }

    this.logger.debug(`Database Backup Cleanup Finished, deleted ${expiredFiles.length} backups`);
  }

  async restoreDatabaseBackup(
    filename: string,
    progressCb?: (action: 'backup' | 'restore' | 'migrations' | 'rollback', progress: number) => void,
    { keepSafetyBackup = true, fence }: { keepSafetyBackup?: boolean; fence?: DatabaseRestoreFence } = {},
  ): Promise<void> {
    this.logger.debug('Database Restore Started');

    let isComplete = false;
    try {
      await fence?.assert();
      if (fence && (!Number.isSafeInteger(fence.backendPid) || fence.backendPid <= 0)) {
        throw new Error('Invalid restore lock');
      }
      if (!isValidDatabaseBackupName(filename)) {
        throw new Error('Invalid backup file format!');
      }

      const backupFilePath = path.join(StorageCore.getBaseFolder(StorageFolder.Backups), filename);
      await this.storageRepository.stat(backupFilePath);
      await this.assertCanonicalFrameleafBackup(backupFilePath);

      const declaredVersion = findDatabaseBackupVersion(filename);
      const backupSemver = declaredVersion ? coerce(declaredVersion) : null;
      const runningSemver = coerce(serverVersion.toString());
      if (backupSemver && runningSemver && gt(backupSemver, runningSemver)) {
        throw new Error(
          `This backup was made by a newer server (v${backupSemver.toString()}) than the one running (v${runningSemver.toString()}). Update the server first.`,
        );
      }

      const { bin, args, databaseUsername, databasePassword, databaseMajorVersion } =
        await this.buildPostgresLaunchArguments('psql', { singleTransaction: true });

      progressCb?.('backup', 0.05);
      const restorePointPath = await this.createSafetyRestorePoint();

      this.logger.log(`Database Restore Starting. Database Version: ${databaseMajorVersion}`);

      const dumpStream = this.openDumpStream(backupFilePath);
      const restoreSql = Readable.from(prependRestorePrelude(dumpStream, databaseUsername, fence));
      const psqlArgs = args.includes('--no-psqlrc') ? args : ['--no-psqlrc', ...args];
      const psql = this.processRepository.spawnDuplexStream(bin, psqlArgs, {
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

      await pipeline(
        restoreSql,
        createSqlCommandGuard(),
        createSqlOwnerTransformStream(databaseUsername),
        progressSource,
        psql,
        progressSink,
        {
          signal: jobSignal(),
        },
      );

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
      } catch (postRestoreError) {
        await fence?.assert();
        try {
          progressCb?.('rollback', 0);
          const rollbackDump = this.openDumpStream(restorePointPath);
          const rollbackSql = Readable.from(prependRestorePrelude(rollbackDump, databaseUsername, fence));
          const rollbackPsql = this.processRepository.spawnDuplexStream(bin, psqlArgs, {
            env: {
              PATH: process.env.PATH,
              PGPASSWORD: databasePassword,
            },
          });

          const [rollbackSource, rollbackSink] = createSqlProgressStreams((progress) => {
            if (isComplete) {
              return;
            }
            this.logger.log(`Rollback progress ~ ${(progress * 100).toFixed(2)}%`);
            progressCb?.('rollback', progress);
          });

          await pipeline(rollbackSql, createSqlCommandGuard(), rollbackSource, rollbackPsql, rollbackSink);
        } catch (rollbackError) {
          this.logger.error(
            `Rollback after a failed restore did not finish: ${rollbackError}. The database may be incomplete; restore it by hand from the restore point ${restorePointPath}.`,
          );
        }

        throw postRestoreError;
      }

      if (!keepSafetyBackup) {
        await this.storageRepository.unlink(restorePointPath).catch((unlinkError: unknown) => {
          this.logger.warn(`Could not remove the restore point ${restorePointPath}: ${unlinkError}`);
        });
      }
    } catch (error) {
      this.logger.error(`Database Restore Failure: ${error}`);
      throw error;
    } finally {
      isComplete = true;
    }

    this.logger.log('Database Restore Success');
  }

  private withTouchHeartbeat(filePath: string, progress: (bytes: number) => void): (bytes: number) => void {
    let lastTouchMs = Date.now();
    return (bytes: number) => {
      progress(bytes);
      const nowMs = Date.now();
      if (nowMs - lastTouchMs >= VERIFY_HEARTBEAT_MS) {
        lastTouchMs = nowMs;
        const timestamp = new Date(nowMs);
        void this.storageRepository.utimes(filePath, timestamp, timestamp).catch(() => void 0);
      }
    };
  }

  private async assertCanonicalFrameleafBackup(filePath: string): Promise<void> {
    const stream = this.openDumpStream(filePath);
    const signal = jobSignal();
    const onAbort = () => {
      stream.destroy(signal?.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    let tail = '';
    let hasMigrationLedger = false;
    let isPostgres19 = false;
    try {
      signal?.throwIfAborted();
      for await (const chunk of stream) {
        advanceJobProgress(chunk.byteLength);
        const windowText = tail + chunk.toString();
        hasMigrationLedger ||= FRAMELEAF_LEDGER_PATTERN.test(windowText);
        isPostgres19 ||= PG19_DUMP_HEADER_PATTERN.test(windowText);
        if (LEGACY_SCHEMA_PATTERN.test(windowText)) {
          throw new Error(
            'This is not a canonical Frameleaf backup. Use import-immich for a supported Immich library.',
          );
        }
        tail = windowText.slice(-CANONICAL_SCAN_TAIL_BYTES);
      }

      if (!hasMigrationLedger || !isPostgres19 || !DUMP_COMPLETE_MARKER.test(tail)) {
        throw new Error('Restore requires a complete Frameleaf PostgreSQL 19 backup.');
      }
    } finally {
      signal?.removeEventListener('abort', onAbort);
      stream.destroy();
    }
  }

  private openDumpStream(filePath: string): Readable {
    const storage = this.storageRepository;
    let rawInput: Readable | undefined;
    let activeStream: Readable | undefined;

    const output = Readable.from(
      (async function* () {
        const fileStream = storage.createPlainReadStream(filePath);
        const gunzip = filePath.endsWith('.gz') ? storage.createGunzip() : undefined;
        rawInput = fileStream;
        activeStream = gunzip ?? fileStream;
        try {
          if (gunzip) {
            fileStream.on('error', (error) => gunzip.destroy(error));
            fileStream.pipe(gunzip);
          }
          yield* activeStream;
        } finally {
          fileStream.destroy();
          gunzip?.destroy();
        }
      })(),
    );

    const baseDestroy = output._destroy.bind(output);
    output._destroy = (error, callback) => {
      rawInput?.destroy(error ?? undefined);
      activeStream?.destroy(error ?? undefined);
      baseDestroy(error, callback);
    };

    return output;
  }

  private async appendReviewHistory(auth: AuthDto, title: string, createdAt: string): Promise<void> {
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
              createdAt,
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

  private async createSafetyRestorePoint(): Promise<string> {
    try {
      return await this.createDatabaseBackup('restore-point-');
    } catch (error) {
      if (!isVanishedRelationError(error)) {
        throw error;
      }
      throw new Error(
        'The safety copy of the current database could not be made because the server is still setting itself up. Wait a few minutes, then run the restore again.',
        { cause: error },
      );
    }
  }
}

export function createSqlProgressStreams(cb: (progress: number) => void): [PassThrough, Writable] {
  const copyStartMarker = Buffer.from('FROM stdin');
  const copyEndMarker = Buffer.from(String.raw`\.`);

  let activeMarker = copyStartMarker;
  let matchIndex = 0;
  let linesSent = 0;
  let linesProcessed = 0;
  let previousByte = -1;

  const startedAtMs = Date.now();
  const emitProgress = debounce(
    () => {
      const progress = source.writableEnded
        ? Math.min(1, linesProcessed / linesSent)
        : Math.min(0.3, 0.1 + (Date.now() - startedAtMs) / 1e4);
      cb(progress);
    },
    100,
    { maxWait: 100 },
  );

  const source = new PassThrough({
    transform(chunk: Buffer, _encoding, callback) {
      for (const byte of chunk) {
        if (activeMarker === copyStartMarker && byte === 10 && previousByte !== 10) {
          linesSent++;
        }
        previousByte = byte;

        if (activeMarker[matchIndex] !== byte) {
          matchIndex = 0;
          continue;
        }

        matchIndex++;
        if (matchIndex === activeMarker.length) {
          matchIndex = 0;
          activeMarker = activeMarker === copyStartMarker ? copyEndMarker : copyStartMarker;
        }
      }

      emitProgress();
      callback(null, chunk);
    },
  });

  const sink = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      advanceJobProgress(chunk.byteLength);
      for (let newlineAt = chunk.indexOf(10); newlineAt !== -1; newlineAt = chunk.indexOf(10, newlineAt + 1)) {
        linesProcessed++;
      }

      emitProgress();
      callback();
    },
  });

  return [source, sink];
}

type SqlLexerMode = 'normal' | 'single' | 'escaped' | 'double' | 'dollar' | 'block';

export function createSqlCommandGuard(): PassThrough {
  const decoder = new StringDecoder('utf8');
  let carry = '';
  let inCopyPayload = false;
  let mode: SqlLexerMode = 'normal';
  let dollarTag = '';
  let blockCommentDepth = 0;
  let currentStatement = '';

  const rejectStream = (): never => {
    throw new Error('The backup holds a command that is not library data');
  };

  const finalizeStatement = (): boolean => {
    if (
      FORBIDDEN_DRILL_STATEMENTS.some((pattern) => pattern.test(currentStatement)) ||
      !isAllowedCopyStatement(currentStatement)
    ) {
      rejectStream();
    }
    const startsCopy = /^\s*COPY\s/i.test(currentStatement);
    currentStatement = '';
    return startsCopy;
  };

  const inspectLine = (rawLine: string): void => {
    const line = rawLine.replace(/\r$/, '');
    if (inCopyPayload) {
      if (line === String.raw`\.`) {
        inCopyPayload = false;
      }
      return;
    }

    if (mode === 'normal' && currentStatement.trim() === '' && RESTRICT_METACOMMAND_PATTERN.test(line)) {
      return;
    }

    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      const next = line[i + 1];

      switch (mode) {
        case 'normal': {
          if (ch === '\\') {
            rejectStream();
          }
          if (ch === '-' && next === '-') {
            i = line.length;
            continue;
          }
          if (ch === '/' && next === '*') {
            mode = 'block';
            blockCommentDepth = 1;
            i++;
            continue;
          }
          if (ch === "'") {
            const prev = line[i - 1] ?? '';
            const beforePrev = line[i - 2] ?? '';
            mode = /[eE]/.test(prev) && !/[\w$]/.test(beforePrev) ? 'escaped' : 'single';
            currentStatement += ' ';
            continue;
          }
          if (ch === '"') {
            mode = 'double';
            currentStatement += ' ';
            continue;
          }
          if (ch === '$' && !/[\w$]/.test(line[i - 1] ?? '')) {
            const tagMatch = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(line.slice(i));
            if (tagMatch) {
              mode = 'dollar';
              dollarTag = tagMatch[0];
              i += dollarTag.length - 1;
              currentStatement += ' ';
              continue;
            }
          }
          if (ch === ';') {
            if (finalizeStatement()) {
              if (line.slice(i + 1).trim() !== '') {
                rejectStream();
              }
              inCopyPayload = true;
              return;
            }
            continue;
          }
          currentStatement += ch;
          break;
        }
        case 'single': {
          if (ch === "'") {
            if (next === "'") {
              i++;
            } else {
              mode = 'normal';
            }
          }
          break;
        }
        case 'escaped': {
          if (ch === '\\') {
            i++;
          } else if (ch === "'") {
            if (next === "'") {
              i++;
            } else {
              mode = 'normal';
            }
          }
          break;
        }
        case 'double': {
          if (ch === '"') {
            if (next === '"') {
              i++;
            } else {
              mode = 'normal';
            }
          }
          break;
        }
        case 'dollar': {
          if (ch === '$' && line.startsWith(dollarTag, i)) {
            mode = 'normal';
            i += dollarTag.length - 1;
          }
          break;
        }
        case 'block': {
          if (ch === '/' && next === '*') {
            blockCommentDepth++;
            i++;
          } else if (ch === '*' && next === '/') {
            blockCommentDepth--;
            i++;
            if (blockCommentDepth === 0) {
              mode = 'normal';
            }
          }
          break;
        }
      }
    }

    if (mode === 'normal') {
      currentStatement += '\n';
    }
  };

  return new PassThrough({
    transform(chunk: Buffer, _encoding, callback) {
      try {
        const lines = (carry + decoder.write(chunk)).split('\n');
        carry = lines.pop() ?? '';
        for (const line of lines) {
          inspectLine(line);
        }
        callback(null, chunk);
      } catch (error) {
        callback(error as Error);
      }
    },
    flush(callback) {
      try {
        carry += decoder.end();
        inspectLine(carry);
        if (inCopyPayload || mode !== 'normal') {
          rejectStream();
        }
        finalizeStatement();
        callback();
      } catch (error) {
        callback(error as Error);
      }
    },
  });
}

export function createSqlExtensionFilter(): PassThrough {
  const decoder = new StringDecoder('utf8');
  let carry = '';
  const shouldKeep = (line: string): boolean => !EXTENSION_DDL_PATTERN.test(line.replace(/\r$/, ''));

  return new PassThrough({
    transform(chunk: Buffer, _encoding, callback) {
      const lines = (carry + decoder.write(chunk)).split('\n');
      carry = lines.pop() ?? '';
      const filtered = lines
        .filter((line) => shouldKeep(line))
        .map((line) => `${line}\n`)
        .join('');
      callback(null, filtered);
    },
    flush(callback) {
      carry += decoder.end();
      callback(null, shouldKeep(carry) ? carry : '');
    },
  });
}

export function createSqlOwnerTransformStream(databaseUsername: string): PassThrough {
  const ownerMarker = Buffer.from('OWNER TO ');
  const copyDataMarker = Buffer.from('FROM stdin');
  const replacementOwner = Buffer.from(`"${databaseUsername.replaceAll('"', '""')}"`);
  const tailCarryLength = Math.max(ownerMarker.length, copyDataMarker.length) - 1;

  let carryBuffer = Buffer.alloc(0);
  let skippingOldOwner = false;
  let insideQuotes = false;
  let inCopySection = false;

  return new PassThrough({
    transform(chunk: Buffer, _encoding, callback) {
      if (inCopySection) {
        callback(null, chunk);
        return;
      }

      const input = carryBuffer.length > 0 ? Buffer.concat([carryBuffer, chunk]) : chunk;
      carryBuffer = Buffer.alloc(0);
      const outputParts: Buffer[] = [];
      let cursor = 0;

      while (cursor < input.length) {
        if (skippingOldOwner) {
          for (; cursor < input.length; cursor++) {
            if (input[cursor] === 34) {
              insideQuotes = !insideQuotes;
            }
            if (input[cursor] === 59 && !insideQuotes) {
              skippingOldOwner = false;
              break;
            }
          }
          if (skippingOldOwner) {
            break;
          }
        }

        const ownerIdx = input.indexOf(ownerMarker, cursor);
        const copyDataIdx = input.indexOf(copyDataMarker, cursor);

        if (copyDataIdx !== -1 && (ownerIdx === -1 || copyDataIdx < ownerIdx)) {
          outputParts.push(input.subarray(cursor));
          inCopySection = true;
          break;
        }

        if (ownerIdx === -1) {
          const safeFlushEnd = Math.max(cursor, input.length - tailCarryLength);
          outputParts.push(input.subarray(cursor, safeFlushEnd));
          carryBuffer = Buffer.from(input.subarray(safeFlushEnd));
          break;
        }

        const markerEnd = ownerIdx + ownerMarker.length;
        outputParts.push(input.subarray(cursor, markerEnd), replacementOwner);
        cursor = markerEnd;
        skippingOldOwner = true;
        insideQuotes = false;
      }

      callback(null, Buffer.concat(outputParts));
    },
    flush(callback) {
      if (skippingOldOwner) {
        callback(new Error('Unterminated database owner statement'));
        return;
      }
      callback(null, carryBuffer);
    },
  });
}
