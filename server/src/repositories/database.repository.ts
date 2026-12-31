import { adoptMigrationRenames, createMigrationProvider, schemaDiff, schemaFromDatabase } from '@frameleaf/sql-tools';
import { Injectable } from '@nestjs/common';
import AsyncLock from 'async-lock';
import { Kysely, type RawBuilder, type Transaction, sql } from 'kysely';
import { Migrator } from 'kysely/migration';
import { InjectKysely } from 'nestjs-kysely';
import { AsyncLocalStorage } from 'node:async_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import z from 'zod';
import type { DB } from 'src/schema/index.js';
import type { TableSpace } from 'src/utils/table-space.js';
import {
  CLIP_MODEL_INFO,
  CUSTOM_CLIP_DIM_SIZE,
  POSTGRES_VERSION_RANGE,
  VECTOR_INDEX_TABLES,
  VECTOR_VERSION_RANGE,
} from 'src/constants.js';
import { GenerateSql } from 'src/decorators.js';
import { DatabaseExtension, DatabaseLock, SystemMetadataKey, VectorIndex } from 'src/enum.js';
import { readLibraryImportActivation } from 'src/library-import/activation-proof.js';
import { parseLibraryImportBinding } from 'src/library-import/state.js';
import { resetQueueAfterRestore } from 'src/queue/store.js';
import { publicationDatabase } from 'src/queue/transaction.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { getFrameleafSchema } from 'src/schema/frameleaf-schema.js';
import { adoptLegacyLedger } from 'src/schema/legacy-ledger.js';
import { ExtensionVersion, VectorExtension } from 'src/types.js';
import { vectorIndexQuery } from 'src/utils/database.js';
import { withDatabaseCleanup } from 'src/utils/execution-database.js';
import {
  FINGERPRINT_TABLES,
  type LibraryFingerprintCounts,
  MAX_FOLDERS_PER_ROOT,
} from 'src/utils/library-fingerprint.js';
import { resetMediaOperationsAfterRestore } from 'src/utils/media-operation-restore.js';

export type HeldLock = {
  backendPid: number;
  verify: () => Promise<boolean>;
  release: () => Promise<void>;
};

export const getVectorExtension = (_runner?: Kysely<DB>): Promise<VectorExtension> =>
  Promise.resolve(DatabaseExtension.Vector);

const isMissingRelation = (error: unknown): boolean =>
  error instanceof Error && 'code' in error && error.code === '42P01';

/** Rolls back `prewarm`'s transaction once its read is done. */
const PREWARMED = new Error('prewarmed');

const CLIP_EMBEDDING_TABLES = ['smart_search', 'smart_search_description', 'video_moment_frame_embedding'] as const;

const VECTOR_DIM_SCHEMA = z
  .int()
  .min(1)
  .max(2 ** 16);

export const SCALAR_PATH_COLUMNS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['asset', ['originalPath', 'libraryPath']],
  ['asset_depth_map', ['path']],
  ['asset_file', ['path']],
  ['asset_file_variant', ['path']],
  ['asset_companion_file', ['path']],
  ['asset_source', ['posterPath']],
  ['person', ['thumbnailPath']],
  ['user', ['profileImagePath']],
  ['physical_file', ['path']],
  ['physical_file_trash', ['path']],
  ['move_history', ['oldPath', 'newPath']],
  ['video_moment_frame', ['path']],
  ['video_edit_version', ['masterPath', 'proxyPath', 'sourcePath']],
  ['asset_develop_revision', ['masterPath', 'previewPath', 'hdrMasterPath', 'hdrPreviewPath', 'thumbnailPath']],
  ['asset_develop_artifact', ['path']],
  ['develop_batch_return', ['pendingMasterPath']],
  ['asset_restoration', ['previewBeforePath', 'previewAfterPath', 'resultPath', 'resultPreviewPath']],
  ['asset_health', ['originalPath']],
  ['asset_health_candidate', ['candidatePath']],
  ['asset_integrity_verification', ['originalPath']],
  ['asset_upload_resource', ['finalPath']],
  ['asset_upload_part', ['path']],
  ['identical_file_change', ['ownPath']],
  ['integrity_report', ['path']],
  ['preservation_package', ['path']],
  ['memory_export', ['path']],
  ['buddy_backup_reference', ['path']],
  ['icloud_resource', ['path', 'stagingPath', 'promotedPath']],
  ['takeout_source', ['path']],
  ['takeout_file', ['path']],
  ['takeout_item', ['createPath']],
  ['media_creator', ['avatarPath', 'bannerPath']],
  ['media_operation_checkpoint', ['outputPath', 'subtitlePath']],
  ['photography_contract', ['pdfPath']],
  ['household_inbound_share', ['partialPath']],
  ['household_received_file', ['path']],
  ['household_remote_author', ['avatarPath']],
  ['found_file', ['path', 'previousPath']],
  ['same_photo_decision', ['previousPath']],
  ['face_folder_exclusion', ['pathPrefix']],
  ['studio_export_version', ['outputPath', 'subtitlePath']],
  ['studio_preview_frame', ['framePath']],
  ['studio_project_import', ['path']],
  ['studio_import_publication', ['stagedPath', 'targetPath']],
  ['studio_bundle_upload', ['path']],
  ['studio_generated_resource', ['path']],
  ['studio_hdr_intermediate', ['path']],
];

export const ARRAY_PATH_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ['asset_checksum', 'verifiedPaths'],
  ['cloud_backup_selection', 'folders'],
  ['partner_scope', 'folders'],
];

export const JSON_PATH_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ['asset_source', 'captions'],
  ['video_edit_version', 'files'],
  ['photography_workflow', 'value'],
];

const LONG_WAIT_LOCKS: ReadonlySet<DatabaseLock> = new Set([
  DatabaseLock.Migrations,
  DatabaseLock.GeodataImport,
  DatabaseLock.MediaLocation,
  DatabaseLock.SystemFileMounts,
  DatabaseLock.CLIPDimSize,
]);

const isWindowsPath = (candidate: string): boolean => /^[a-z]:/i.test(candidate) || candidate.startsWith('\\\\');

const trimTrailingSeparator = (folder: string, allowBackslash: boolean): string =>
  folder.endsWith('/') || (allowBackslash && folder.endsWith('\\')) ? folder.slice(0, -1) : folder;

const isSupportedClipDimension = (dimension: number): boolean =>
  Object.values(CLIP_MODEL_INFO).some(({ dimSize }) => dimSize === dimension) ||
  (Number.isSafeInteger(dimension) && dimension >= CUSTOM_CLIP_DIM_SIZE.min && dimension <= CUSTOM_CLIP_DIM_SIZE.max);

@Injectable()
export class DatabaseRepository {
  private readonly processLocks = new AsyncLock();
  private readonly sessionLockPids = new Map<DatabaseLock, number>();
  private readonly sessionLockConnection = new AsyncLocalStorage<Kysely<DB>>();

  constructor(
    @InjectKysely() private db: Kysely<DB>,
    private logger: LoggingRepository,
    private configRepository: ConfigRepository,
  ) {
    this.db = publicationDatabase(this.db);
    this.logger.setContext(DatabaseRepository.name);
  }

  async getMetricsAssetCounts() {
    const { rows } = await sql<{ type: string; count: number }>`
      select type, count(*)::float8 as count from asset where "deletedAt" is null group by type
    `.execute(this.db);
    return rows;
  }

  async getMetricsQueueCounts() {
    const { rows } = await sql<{ queue: string; waiting: number; active: number; failed: number }>`
      select q.name as queue,
        count(j.id) filter (where j.state in ('pending', 'waiting') and j."availableAt" <= now()
          and not q.paused and not coalesce(q."closedUntil" > now(), false))::float8 as waiting,
        count(j.id) filter (where j.state = 'active')::float8 as active,
        count(j.id) filter (where j.state in ('failed', 'needs_attention', 'blocked'))::float8 as failed
      from job_queue q
      left join job j on j.queue = q.name and j.state in ('pending','waiting','active','failed','needs_attention','blocked')
      group by q.name
    `.execute(this.db);
    return rows.map(({ queue, ...counts }) => ({ queue, counts }));
  }

  async shutdown(): Promise<void> {
    await this.db.destroy();
  }

  getVectorExtension(): Promise<VectorExtension> {
    return getVectorExtension(this.db);
  }

  @GenerateSql({ params: [[DatabaseExtension.Vector]] })
  async getExtensionVersions(extensions: readonly DatabaseExtension[]): Promise<ExtensionVersion[]> {
    const { rows } = await sql<ExtensionVersion>`
      SELECT name, default_version as "availableVersion", installed_version as "installedVersion"
      FROM pg_available_extensions
      WHERE name in (${sql.join(extensions)})
    `.execute(this.db);
    return rows;
  }

  getExtensionVersionRange(_extension: VectorExtension): string {
    return VECTOR_VERSION_RANGE;
  }

  @GenerateSql()
  async getPostgresVersion(): Promise<string> {
    const { rows } = await sql<{ server_version: string }>`SHOW server_version`.execute(this.db);
    return rows[0].server_version;
  }

  getPostgresVersionRange(): string {
    return POSTGRES_VERSION_RANGE;
  }

  async createExtension(extension: DatabaseExtension): Promise<void> {
    await sql`CREATE EXTENSION IF NOT EXISTS ${sql.id(extension)} CASCADE`.execute(this.db);
  }

  /**
   * Reads a vector index into the operating system's cache, so the first searches do not fetch thousands of
   * scattered pages from disk. An index larger than `effective_cache_size` would only push itself out again.
   */
  async prewarm(index: VectorIndex): Promise<void> {
    try {
      await this.db.transaction().execute(async (tx) => {
        await sql`set local statement_timeout = 0`.execute(tx);
        const { rows } = await sql<{ fits: boolean }>`
          SELECT pg_relation_size(c.oid) <= pg_size_bytes(current_setting('effective_cache_size')) AS fits
          FROM pg_class c WHERE c.oid = to_regclass(${`public.${index}`})
        `.execute(tx);
        if (!rows[0]?.fits) {
          return;
        }
        // The extension is needed for this one read; rolling back keeps it out of the schema and its backups.
        await sql`CREATE EXTENSION IF NOT EXISTS pg_prewarm`.execute(tx);
        await sql`SELECT pg_prewarm(${`public.${index}`}::regclass, 'read')`.execute(tx);
        throw PREWARMED;
      });
    } catch (error) {
      if (error !== PREWARMED) {
        this.logger.warn(`Could not load ${index} into memory: ${error}`);
      }
    }
  }

  async reindexVectorsIfNeeded(names: VectorIndex[]): Promise<void> {
    const { rows } = await sql<{ indexdef: string; indexname: string }>`
      SELECT indexdef, indexname FROM pg_indexes
      WHERE schemaname = 'public' AND indexname = ANY(${names}::text[])
    `.execute(this.db);

    for (const indexName of names) {
      const hasHnsw = rows.some(
        (row) => row.indexname === indexName && row.indexdef.toLowerCase().includes('using hnsw'),
      );
      if (!hasHnsw) {
        await this.rebuildVectorIndex(indexName);
      }
    }
  }

  getMigrations() {
    return sql<{ name: string; timestamp: string }>`
      SELECT name, timestamp FROM public.frameleaf_migrations ORDER BY name
    `
      .execute(this.db)
      .then(({ rows }) => rows);
  }

  async getSchemaDrift() {
    const expected = getFrameleafSchema();
    const { database } = this.configRepository.getEnv();
    const actual = await schemaFromDatabase({
      connection: database.config,
      overrides: false,
      excludeMigrationTables: true,
    });

    if (actual.warnings.length > 0) {
      throw new Error(`Canonical schema reader warnings: ${actual.warnings.join('; ')}`);
    }

    const actualColumns = CLIP_EMBEDDING_TABLES.map((tableName) =>
      actual.tables.find((table) => table.name === tableName)?.columns.find((col) => col.name === 'embedding'),
    );
    const activeDimension = actualColumns[0]?.length;

    if (
      activeDimension !== undefined &&
      isSupportedClipDimension(activeDimension) &&
      actualColumns.every((col) => col?.type === 'vector' && col.length === activeDimension)
    ) {
      for (const tableName of CLIP_EMBEDDING_TABLES) {
        const expectedCol = expected.tables
          .find((table) => table.name === tableName)
          ?.columns.find((col) => col.name === 'embedding');
        if (expectedCol) {
          expectedCol.length = activeDimension;
        }
      }
    }

    return schemaDiff(expected, actual, {
      tables: { ignoreExtra: false },
      constraints: { ignoreExtra: false },
      indexes: { ignoreExtra: false },
      triggers: { ignoreExtra: false },
      columns: { ignoreExtra: false },
      functions: { ignoreExtra: false },
      parameters: { ignoreExtra: true },
      extensions: { ignoreExtra: true },
    });
  }

  async getDimensionSize(table: string, column = 'embedding'): Promise<number> {
    const { rows } = await sql<{ dimsize: number }>`
      SELECT atttypmod as dimsize
      FROM pg_attribute f
        JOIN pg_class c ON c.oid = f.attrelid
      WHERE c.relkind = 'r'::char
        AND f.attnum > 0
        AND c.relname = ${table}::text
        AND f.attname = ${column}::text
    `.execute(this.db);

    const parsedSize = rows[0]?.dimsize;
    if (!VECTOR_DIM_SCHEMA.safeParse(parsedSize).success) {
      this.logger.warn(`Could not retrieve dimension size of column '${column}' in table '${table}', assuming 512`);
      return 512;
    }

    return parsedSize;
  }

  async setDimensionSize(dimSize: number): Promise<void> {
    if (!VECTOR_DIM_SCHEMA.safeParse(dimSize).success) {
      throw new Error(`Invalid CLIP dimension size: ${dimSize}`);
    }

    const { rows: existingTables } = await sql<{ tableName: string }>`
      SELECT table_name as "tableName"
      FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = ANY(${CLIP_EMBEDDING_TABLES})
    `.execute(this.db);
    const tables = existingTables.map(({ tableName }) => tableName);

    await this.db
      .transaction()
      .setIsolationLevel('read committed')
      .execute(async (tx) => {
        await this.acquireClipIndexLock(tx);
        for (const table of tables) {
          const checkName = `${table}_dim_size_constraint`;
          await sql`delete from ${sql.table(table)}`.execute(tx);
          await sql`alter table ${sql.table(table)} drop constraint if exists ${sql.raw(checkName)}`.execute(tx);
          await sql`
            alter table ${sql.table(table)} add constraint ${sql.raw(checkName)}
            check (array_length(embedding::real[], 1) = ${sql.lit(dimSize)})
          `.execute(tx);
        }
        if (tables.length === CLIP_EMBEDDING_TABLES.length) {
          await this.resetDesktopClipIndex(tx);
        }
      });

    const vectorExtension = await this.getVectorExtension();
    await this.db
      .transaction()
      .setIsolationLevel('read committed')
      .execute(async (tx) => {
        await this.acquireClipIndexLock(tx);

        if (tables.includes('smart_search')) {
          await sql`drop index if exists clip_index`.execute(tx);
        }
        if (tables.includes('smart_search_description')) {
          await sql`drop index if exists clip_description_index`.execute(tx);
        }

        for (const table of tables) {
          const checkName = `${table}_dim_size_constraint`;
          await tx.schema
            .alterTable(table)
            .alterColumn('embedding', (col) => col.setDataType(sql.raw(`vector(${dimSize})`)))
            .execute();
          await sql`alter table ${sql.table(table)} drop constraint if exists ${sql.raw(checkName)}`.execute(tx);
        }

        if (tables.includes('smart_search')) {
          await sql
            .raw(vectorIndexQuery({ vectorExtension, table: 'smart_search', indexName: VectorIndex.Clip }))
            .execute(tx);
        }
        if (tables.includes('smart_search_description')) {
          await sql
            .raw(
              vectorIndexQuery({
                vectorExtension,
                table: 'smart_search_description',
                indexName: 'clip_description_index',
              }),
            )
            .execute(tx);
        }
      });

    for (const table of tables) {
      await sql`vacuum analyze ${sql.table(table)}`.execute(this.db);
    }
  }

  async deleteAllSearchEmbeddings(): Promise<void> {
    await this.db
      .transaction()
      .setIsolationLevel('read committed')
      .execute(async (tx) => {
        await this.acquireClipIndexLock(tx);
        await sql`
          truncate ${sql.table('smart_search')}, ${sql.table('smart_search_description')}, ${sql.table('video_moment_frame_embedding')}
        `.execute(tx);
        await this.resetDesktopClipIndex(tx);
      });
  }

  async vacuum({ analyze = false, table }: { analyze?: boolean; table?: keyof DB } = {}): Promise<void> {
    try {
      await sql`VACUUM ${sql.raw(analyze ? 'ANALYZE' : '')} ${sql.raw(table ?? '')}`.execute(this.db);
    } catch (error) {
      this.logger.warn(`Failed to vacuum ${table || 'database'}: ${error}`);
      this.logger.warn('If using Docker, consider increasing shm_size for the database.');
    }
  }

  /**
   * FL-2475: what each table takes on disk, against an estimate of the rows in it (the row count and column widths
   * its last ANALYZE recorded, plus each row's header).
   */
  async getTableSpace(tables: readonly string[]): Promise<TableSpace[]> {
    const { rows } = await sql<TableSpace>`
      SELECT c.relname AS "table",
        pg_total_relation_size(c.oid)::float8 AS "diskBytes",
        CASE WHEN c.reltuples >= 0 THEN c.reltuples::float8 * (24 + coalesce((
          SELECT sum(s.avg_width) FROM pg_stats s WHERE s.schemaname = 'public' AND s.tablename = c.relname
        ), 0)) END AS "liveBytes",
        EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.oid AND NOT i.indisvalid) AS "invalidIndex"
      FROM pg_class c
      WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND c.relname = ANY(${[...tables]}::text[])
    `.execute(this.db);
    return rows;
  }

  /**
   * FL-2475: whether this server can rebuild a table while it is in use (`version`, `slots`), whether this role can
   * see what other sessions are doing (`visible`: without it the next number means nothing), and how many other
   * sessions hold a view of this database right now (`snapshots`). A rebuilt table looks empty to a view taken
   * before the rebuild, so none may exist when one starts. pg_dump counts from the moment it connects. A session
   * that is only between two statements of an ordinary transaction holds no view. Autovacuum reads no table but
   * the one it is on.
   */
  async getRepackState(): Promise<{ version: number; slots: number; visible: boolean; snapshots: number }> {
    const { rows } = await sql<{ version: number; slots: number; visible: boolean; snapshots: number }>`
      SELECT current_setting('server_version_num')::int AS "version",
        coalesce(current_setting('max_repack_replication_slots', true), '0')::int AS "slots",
        pg_has_role(current_user, 'pg_read_all_stats', 'USAGE') AS "visible",
        (
          SELECT count(*)::int FROM pg_stat_activity a
          WHERE a.datname = current_database() AND a.pid <> pg_backend_pid() AND a.backend_type = 'client backend'
            AND (a.application_name = 'pg_dump' OR a.backend_xmin IS NOT NULL)
        ) AS "snapshots"
    `.execute(this.db);
    return rows[0];
  }

  /** Refreshes a table's row estimate. Gives up instead of waiting long behind another session's lock. */
  async analyze(table: string, lockTimeoutMs: number): Promise<void> {
    await this.withLockTimeout(lockTimeoutMs, (connection) => sql`ANALYZE ${sql.table(table)}`.execute(connection));
  }

  /**
   * FL-2475: writes a table and its indexes again without the space deleted rows left, while it stays in use; only
   * the swap at the end locks it, for a moment. Needs free disk for the copy. A failure leaves the table as it was.
   * Never while `getRepackState` reports `snapshots`, and only while holding `DatabaseLock.BackupDatabase`.
   */
  async repack(table: string, lockTimeoutMs: number): Promise<void> {
    await this.withLockTimeout(lockTimeoutMs, (connection) =>
      sql`REPACK (CONCURRENTLY) ${sql.table(table)}`.execute(connection),
    );
  }

  /** One connection, outside any transaction, whose statements give up on a lock they cannot get in time. */
  private withLockTimeout<R>(lockTimeoutMs: number, callback: (connection: Kysely<DB>) => Promise<R>): Promise<R> {
    return this.db.connection().execute(async (connection) => {
      await sql`SET lock_timeout = ${sql.lit(Math.round(lockTimeoutMs))}`.execute(connection);
      try {
        return await callback(connection);
      } finally {
        await withDatabaseCleanup(() => sql`RESET lock_timeout`.execute(connection));
      }
    });
  }

  reindex(table: keyof DB, { concurrently = false } = {}): Promise<unknown> {
    return sql`REINDEX TABLE ${sql.raw(concurrently ? 'CONCURRENTLY' : '')} ${sql.raw(table)}`.execute(this.db);
  }

  async assertFrameleafDatabase(): Promise<void> {
    const { rows } = await sql<{ ownLedger: boolean; foreignTables: boolean }>`
      SELECT to_regclass('public.frameleaf_migrations') IS NOT NULL AS "ownLedger",
        EXISTS (
          SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
            AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e')
        ) AS "foreignTables"
    `.execute(this.db);

    if (rows[0]?.foreignTables && !rows[0]?.ownLedger) {
      throw new Error(
        'Frameleaf requires an empty PostgreSQL 19 database. Use import-immich with a separate read-only source; existing Immich or legacy Frameleaf databases cannot be adopted.',
      );
    }
  }

  async assertImportActivated(): Promise<void> {
    const { rows } = await sql<{
      family: string;
      status: string;
      binding: unknown;
      destinationId: string;
      activation: unknown;
      activationSha256: unknown;
    }>`
      SELECT 'immich' AS family, status, NULL::jsonb AS binding, NULL::text AS "destinationId",
        NULL::jsonb AS activation, NULL::text AS "activationSha256"
      FROM public.frameleaf_immich_import
      UNION ALL
      SELECT 'library', status, binding, reviewed_plan->>'destinationId', activation, activation_sha256
      FROM public.frameleaf_library_import
    `.execute(this.db);

    try {
      const { rows: orphanedOwners } = await sql`
        SELECT 1 FROM public."user" u
        WHERE u."importOperationId" IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM public.frameleaf_library_import i
          WHERE i.operation_id=u."importOperationId" AND i.status='activated'
        )
        LIMIT 1
      `.execute(this.db);

      if (orphanedOwners.length > 0) {
        throw new Error('Imported owner recovery evidence is missing');
      }

      for (const entry of rows) {
        if (entry.status !== 'activated') {
          throw new Error('Import has not activated');
        }
        if (entry.family === 'immich') {
          continue;
        }
        if (entry.family !== 'library') {
          throw new Error('Unknown import journal');
        }
        readLibraryImportActivation(
          { payload: entry.activation, sha256: entry.activationSha256 },
          { binding: parseLibraryImportBinding(entry.binding), destinationId: entry.destinationId },
        );
      }
    } catch {
      throw new Error('DESTINATION_IMPORT_NOT_ACTIVATED: finish import verification before starting Frameleaf.');
    }
  }

  async resetTransientExecutionState(): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      await resetQueueAfterRestore(tx);
      await resetMediaOperationsAfterRestore(tx);
      await sql`
        TRUNCATE public.frameleaf_rate_limit, public.frameleaf_upload_lease, public.socket_io_attachments, public.frameleaf_websocket_worker
      `.execute(tx);
    });
  }

  async getRecordedVersion(): Promise<string | null> {
    if (!(await this.tableExists('version_history'))) {
      return null;
    }
    const { rows } = await sql<{ version: string }>`
      SELECT "version" FROM public.version_history ORDER BY "createdAt" DESC LIMIT 1
    `.execute(this.db);
    return rows[0]?.version ?? null;
  }

  async getLibraryFingerprintCounts(rootPaths: string[]): Promise<LibraryFingerprintCounts | null> {
    const tables: Record<string, number | null> = {};
    for (const tableName of FINGERPRINT_TABLES) {
      if (await this.tableExists(tableName)) {
        const { rows } = await sql<{ count: string }>`
          SELECT count(*)::text AS count FROM public.${sql.id(tableName)}
        `.execute(this.db);
        tables[tableName] = Number(rows[0].count);
      } else {
        tables[tableName] = null;
      }
    }

    if (tables.asset === null) {
      return null;
    }

    const countByExpression = async (expression: RawBuilder<unknown>) => {
      const { rows } = await sql<{ key: string; count: string }>`
        SELECT ${expression} AS key, count(*)::text AS count FROM public.asset GROUP BY 1
      `.execute(this.db);
      return Object.fromEntries(rows.map((entry) => [entry.key, Number(entry.count)]));
    };

    const { rows: newestRows } = await sql<{ newest: Date | string | null }>`
      SELECT max("createdAt") AS newest FROM public.asset
    `.execute(this.db);

    const roots: LibraryFingerprintCounts['roots'] = [];
    for (const rootPath of rootPaths) {
      const prefix = `${rootPath}/`;
      const { rows } = await sql<{ folder: string; count: string }>`
        SELECT CASE WHEN position('/' IN rest) > 0 THEN split_part(rest, '/', 1) ELSE '' END AS folder,
          count(*)::text AS count
        FROM (
          SELECT substr("originalPath", length(${prefix}::text) + 1) AS rest
          FROM public.asset
          WHERE starts_with("originalPath", ${prefix}::text)
        ) AS inside
        GROUP BY 1
        ORDER BY count(*) DESC, 1
        LIMIT ${MAX_FOLDERS_PER_ROOT + 1}
      `.execute(this.db);

      if (rows.length > MAX_FOLDERS_PER_ROOT) {
        const { rows: totalRows } = await sql<{ count: string }>`
          SELECT count(*)::text AS count FROM public.asset WHERE starts_with("originalPath", ${prefix}::text)
        `.execute(this.db);
        roots.push({ path: rootPath, assets: Number(totalRows[0].count), folders: null });
        continue;
      }

      const folders = Object.fromEntries(rows.map((entry) => [entry.folder, Number(entry.count)]));
      const totalInRoot = Object.values(folders).reduce((acc, value) => acc + value, 0);
      roots.push({ path: rootPath, assets: totalInRoot, folders });
    }

    return {
      total: tables.asset,
      newestAt: newestRows[0]?.newest ? new Date(newestRows[0].newest).toISOString() : null,
      byType: await countByExpression(sql`"type"::text`),
      byOwner: await countByExpression(sql`"ownerId"::text`),
      byLibrary: await countByExpression(sql`coalesce("libraryId"::text, '')`),
      tables,
      roots,
    };
  }

  async runMigrations(): Promise<void> {
    await this.assertFrameleafDatabase();

    for (const adoptedName of await adoptLegacyLedger(this.db)) {
      this.logger.log(`Frameleaf migration ${adoptedName}: Success`);
    }

    const migrationDir = fileURLToPath(new URL('../schema/migrations/', import.meta.url));
    const moduleLoader = { import: (filePath: string) => import(pathToFileURL(filePath).href) };
    await adoptMigrationRenames(this.db, migrationDir, moduleLoader);

    const migrator = new Migrator({
      db: this.db,
      migrationTableName: 'frameleaf_migrations',
      migrationLockTableName: 'frameleaf_migrations_lock',
      provider: createMigrationProvider(migrationDir, moduleLoader),
    });

    // The migrator lists every table first. The other worker, already past its own turn, may remove the staging
    // table of an interrupted places import at that moment, and the listing fails with "relation does not exist".
    let outcome = await migrator.migrateToLatest();
    for (let retry = 0; retry < 5 && !outcome.results && isMissingRelation(outcome.error); retry++) {
      outcome = await migrator.migrateToLatest();
    }
    const { error, results } = outcome;
    if (error) {
      throw error;
    }

    for (const entry of results ?? []) {
      this.logger.log(`Frameleaf migration ${entry.migrationName}: ${entry.status}`);
    }
  }

  async migrateFilePaths(sourceFolder: string, targetFolder: string): Promise<void> {
    const sourceIsWindows = isWindowsPath(sourceFolder);
    const cleanSource = trimTrailingSeparator(sourceFolder, sourceIsWindows);
    const cleanTarget = trimTrailingSeparator(targetFolder, isWindowsPath(targetFolder));
    const separators = sourceIsWindows ? ['/', '\\'] : ['/'];

    const rewriteExpr = (expr: RawBuilder<unknown>) =>
      sql<string>`${cleanTarget} || substring(${expr} from char_length(${cleanSource}) + 1)`;

    const matchExpr = (expr: RawBuilder<unknown>) => {
      if (!cleanSource) {
        return sql<boolean>`starts_with(${expr}, ${'/'})`;
      }
      const prefixChecks = separators.map((sep) => sql<boolean>`starts_with(${expr}, ${cleanSource + sep})`);
      return sql<boolean>`(${expr} = ${cleanSource} OR ${sql.join(prefixChecks, sql` OR `)})`;
    };

    const jsonPrefix = (folder: string, separator: string) => JSON.stringify(folder + separator).slice(0, -1);

    await this.db.transaction().execute(async (tx) => {
      for (const [table, columns] of SCALAR_PATH_COLUMNS) {
        for (const column of columns) {
          const ref = sql.ref(column);
          await sql`UPDATE ${sql.table(table)} SET ${ref} = ${rewriteExpr(ref)} WHERE ${matchExpr(ref)}`.execute(tx);
        }
      }

      for (const [table, column] of ARRAY_PATH_COLUMNS) {
        const ref = sql.ref(column);
        const elementRef = sql.ref('element');
        await sql`
          UPDATE ${sql.table(table)}
          SET ${ref} = ARRAY(
            SELECT CASE WHEN ${matchExpr(elementRef)} THEN ${rewriteExpr(elementRef)} ELSE element END
            FROM unnest(${ref}) WITH ORDINALITY AS item(element, position) ORDER BY position
          )
          WHERE EXISTS (SELECT 1 FROM unnest(${ref}) AS item(element) WHERE ${matchExpr(elementRef)})
        `.execute(tx);
      }

      for (const [table, column] of JSON_PATH_COLUMNS) {
        for (const separator of separators) {
          const ref = sql.ref(column);
          const oldToken = jsonPrefix(cleanSource, separator);
          const newToken = jsonPrefix(cleanTarget, separator);
          await sql`
            UPDATE ${sql.table(table)}
            SET ${ref} = replace(${ref}::text, ${oldToken}, ${newToken})::jsonb
            WHERE strpos(${ref}::text, ${oldToken}) > 0
          `.execute(tx);
        }
      }
    });
  }

  async withLock<R>(lock: DatabaseLock, callback: () => Promise<R>): Promise<R> {
    const existing = this.sessionLockConnection.getStore();
    return this.processLocks.acquire(DatabaseLock[lock], () => {
      const run = async (connection: Kysely<DB>) => {
        try {
          await this.lockAdvisory(lock, connection);
          return await callback();
        } finally {
          await this.unlockAdvisory(lock, connection);
        }
      };
      return existing
        ? run(existing)
        : this.db
            .connection()
            .execute((connection) => this.sessionLockConnection.run(connection, () => run(connection)));
    });
  }

  /**
   * Runs `callback` holding `lock` shared: any number of holders at once, never alongside an exclusive holder
   * (`holdLock`, `withLock`), which it waits for.
   */
  async withSharedLock<R>(lock: DatabaseLock, callback: () => Promise<R>): Promise<R> {
    return this.db.connection().execute(async (connection) => {
      await sql`SELECT pg_advisory_lock_shared(${lock})`.execute(connection);
      try {
        return await callback();
      } finally {
        await withDatabaseCleanup(() => sql`SELECT pg_advisory_unlock_shared(${lock})`.execute(connection));
      }
    });
  }

  async isSchemaReady(): Promise<boolean> {
    const { rows } = await sql<{ ready: boolean }>`
      SELECT to_regclass('public.system_metadata') IS NOT NULL
        AND to_regclass('public.frameleaf_migrations') IS NOT NULL AS ready
    `.execute(this.db);
    return rows[0]?.ready;
  }

  async tryLock(lock: DatabaseLock): Promise<boolean> {
    return this.db.connection().execute(async (connection) => {
      const { rows } = await sql<{ pid: number | null }>`
        SELECT CASE WHEN pg_try_advisory_lock(${lock}) THEN pg_backend_pid() END AS pid
      `.execute(connection);

      const pid = rows[0].pid;
      if (pid === null) {
        return false;
      }

      this.sessionLockPids.set(lock, pid);
      return true;
    });
  }

  async holdsLock(lock: DatabaseLock): Promise<boolean> {
    const pid = this.sessionLockPids.get(lock);
    if (pid === undefined) {
      return false;
    }

    const { rows } = await sql<{ held: boolean }>`
      SELECT EXISTS (
        SELECT 1 FROM pg_locks
        WHERE locktype = 'advisory' AND objid = ${lock} AND pid = ${pid} AND granted
      ) AS held
    `.execute(this.db);

    return rows[0]?.held;
  }

  async holdLock(lock: DatabaseLock): Promise<HeldLock | null> {
    const { promise: handlePromise, resolve: resolveHandle } = Promise.withResolvers<HeldLock | null>();
    const { promise: releasePromise, resolve: signalRelease } = Promise.withResolvers<void>();

    const sessionTask = this.db
      .connection()
      .execute(async (connection) => {
        try {
          const acquired = await this.tryAcquireAdvisory(lock, connection);
          if (!acquired) {
            resolveHandle(null);
            return;
          }

          let expired = false;
          const { rows } = await sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`.execute(connection);

          resolveHandle({
            backendPid: rows[0].pid,
            verify: async () => {
              if (expired) {
                return false;
              }
              try {
                const { rows: checkRows } = await sql<{ held: boolean }>`
                  SELECT EXISTS (
                    SELECT 1 FROM pg_locks
                    WHERE locktype = 'advisory' AND objid = ${lock} AND pid = pg_backend_pid() AND granted
                  ) AS held
                `.execute(connection);
                expired = !checkRows[0]?.held;
              } catch {
                expired = true;
              }

              if (expired) {
                signalRelease();
              }
              return !expired;
            },
            release: async () => {
              signalRelease();
              await sessionTask;
            },
          });

          await releasePromise;
        } finally {
          await this.unlockAdvisory(lock, connection).catch(() => {});
        }
      })
      .catch((error: unknown) => {
        this.logger.warn(`A held database lock ended: ${error}`);
        resolveHandle(null);
      });

    return handlePromise;
  }

  isBusy(lock: DatabaseLock): boolean {
    return this.processLocks.isBusy(DatabaseLock[lock]);
  }

  async wait(lock: DatabaseLock): Promise<void> {
    await this.processLocks.acquire(DatabaseLock[lock], () => {});
  }

  async withAssetMetadataLock<R>(assetId: string, callback: (kysely: Kysely<DB>) => Promise<R>): Promise<R> {
    return this.db.transaction().execute(async (tx) => {
      await sql`SELECT pg_advisory_xact_lock(-1, hashtext(${assetId})::int)`.execute(tx);
      return callback(tx);
    });
  }

  async withAssetMetadataLocks<R>(assetIds: string[], callback: (kysely: Kysely<DB>) => Promise<R>): Promise<R> {
    return this.db.transaction().execute(async (tx) => {
      for (const assetId of [...new Set(assetIds)].toSorted()) {
        await sql`SELECT pg_advisory_xact_lock(-1, hashtext(${assetId})::int)`.execute(tx);
      }
      return callback(tx);
    });
  }

  async withAssetSidecarLock<R>(assetId: string, callback: (kysely: Transaction<DB>) => Promise<R>): Promise<R> {
    return this.db.transaction().execute(async (tx) => {
      await sql`SELECT pg_advisory_xact_lock(-3, hashtext(${assetId})::int)`.execute(tx);
      return callback(tx);
    });
  }

  async withAssetSidecarSessionLock<R>(assetId: string, callback: (kysely: Kysely<DB>) => Promise<R>): Promise<R> {
    const existing = this.sessionLockConnection.getStore();
    return this.processLocks.acquire(`AssetSidecar:${assetId}`, () => {
      const run = async (connection: Kysely<DB>) => {
        try {
          await sql`SELECT pg_advisory_lock(-3, hashtext(${assetId})::int)`.execute(connection);
          return await callback(connection);
        } finally {
          await withDatabaseCleanup(() =>
            sql`SELECT pg_advisory_unlock(-3, hashtext(${assetId})::int)`.execute(connection),
          );
        }
      };
      return existing
        ? run(existing)
        : this.db
            .connection()
            .execute((connection) => this.sessionLockConnection.run(connection, () => run(connection)));
    });
  }

  async withLibraryFolderAlbumsLock<R>(libraryId: string, callback: () => Promise<R>): Promise<R> {
    return this.processLocks.acquire(`LibraryFolderAlbums:${libraryId}`, () =>
      this.db.connection().execute(async (connection) => {
        try {
          await sql`
            SELECT pg_advisory_lock(${DatabaseLock.LibraryFolderAlbums}::int, hashtext(${libraryId})::int)
          `.execute(connection);
          return await callback();
        } finally {
          await withDatabaseCleanup(() =>
            sql`
              SELECT pg_advisory_unlock(${DatabaseLock.LibraryFolderAlbums}::int, hashtext(${libraryId})::int)
            `.execute(connection),
          );
        }
      }),
    );
  }

  async withUserPreferencesLock<R>(userId: string, callback: (kysely: Transaction<DB>) => Promise<R>): Promise<R> {
    return this.db.transaction().execute(async (tx) => {
      await sql`SELECT pg_advisory_xact_lock(-2, hashtext(${userId})::int)`.execute(tx);
      return callback(tx);
    });
  }

  async hasSignInNotice(key: string): Promise<boolean> {
    const { rows } = await sql`
      SELECT 1 FROM public.frameleaf_rate_limit WHERE key = ${key} AND expires_at > statement_timestamp()
    `.execute(this.db);
    return rows.length > 0;
  }

  async publishSignInNotice<R>(key: string, publish: (db: Transaction<DB>) => Promise<R>): Promise<R | undefined> {
    return this.db.transaction().execute(async (tx) => {
      const { rows } = await sql`
        INSERT INTO public.frameleaf_rate_limit AS notice (key, count, expires_at)
        VALUES (${key}, 1, statement_timestamp() + interval '24 hours')
        ON CONFLICT (key) DO UPDATE SET count = 1, expires_at = excluded.expires_at
        WHERE notice.expires_at <= statement_timestamp()
        RETURNING key
      `.execute(tx);

      if (rows.length > 0) {
        return publish(tx);
      }
      return;
    });
  }

  async withLockedKeyFileLock<R>(userId: string, callback: () => Promise<R>): Promise<R> {
    return this.processLocks.acquire(`LockedKeyFile:${userId}`, () =>
      this.db.connection().execute(async (connection) => {
        try {
          await sql`SET lock_timeout = '120s'`.execute(connection);
          try {
            await sql`SELECT pg_advisory_lock(-721, hashtext(${userId})::int)`.execute(connection);
          } finally {
            await withDatabaseCleanup(() => sql`RESET lock_timeout`.execute(connection));
          }
          return await callback();
        } finally {
          await withDatabaseCleanup(() =>
            sql`SELECT pg_advisory_unlock(-721, hashtext(${userId})::int)`.execute(connection),
          );
        }
      }),
    );
  }

  private async rebuildVectorIndex(indexName: VectorIndex): Promise<void> {
    const table = VECTOR_INDEX_TABLES[indexName];
    const { rows } = await sql<{ present: boolean }>`
      SELECT to_regclass(${`public.${table}`}) IS NOT NULL AS present
    `.execute(this.db);

    if (!rows[0]?.present) {
      return;
    }

    await this.db.transaction().execute(async (tx) => {
      await sql`DROP INDEX IF EXISTS ${sql.id(indexName)}`.execute(tx);
      await sql.raw(vectorIndexQuery({ vectorExtension: DatabaseExtension.Vector, table, indexName })).execute(tx);
    });
  }

  private async resetDesktopClipIndex(tx: Transaction<DB>): Promise<void> {
    await this.acquireClipIndexLock(tx);
    await sql`
      INSERT INTO desktop_clip_index (scope, "revisionId", space)
      VALUES ('unadmitted', uuid_generate_v4(), NULL)
      ON CONFLICT (scope) DO NOTHING
    `.execute(tx);
    await sql`UPDATE desktop_clip_producer SET scope = 'unadmitted' WHERE scope <> 'unadmitted'`.execute(tx);
    await sql`DELETE FROM desktop_clip_index WHERE scope = 'clip'`.execute(tx);
    await sql`DELETE FROM desktop_clip_producer WHERE key <> 'legacy'`.execute(tx);
    await sql`INSERT INTO desktop_clip_producer (key) VALUES ('legacy') ON CONFLICT (key) DO NOTHING`.execute(tx);
    // measured on the vectors that are gone: the copies phones keep start again with what is indexed next
    await tx.deleteFrom('system_metadata').where('key', '=', SystemMetadataKey.SmartSearchScale).execute();
  }

  private async acquireClipIndexLock(tx: Transaction<DB>): Promise<void> {
    await sql`SELECT pg_advisory_xact_lock(912741, 1)`.execute(tx);
  }

  private async tableExists(tableName: string): Promise<boolean> {
    const { rows } = await sql<{ present: boolean }>`
      SELECT to_regclass(${`public."${tableName}"`}) IS NOT NULL AS present
    `.execute(this.db);
    return rows[0]?.present ?? false;
  }

  private async lockAdvisory(lock: DatabaseLock, connection: Kysely<DB>): Promise<void> {
    if (!LONG_WAIT_LOCKS.has(lock)) {
      await sql`SELECT pg_advisory_lock(${lock})`.execute(connection);
      return;
    }

    await sql`SET lock_timeout = 0`.execute(connection);
    try {
      await sql`SELECT pg_advisory_lock(${lock})`.execute(connection);
    } finally {
      await sql`RESET lock_timeout`.execute(connection);
    }
  }

  private async tryAcquireAdvisory(lock: DatabaseLock, connection: Kysely<DB>): Promise<boolean> {
    const { rows } = await sql<{ pg_try_advisory_lock: boolean }>`
      SELECT pg_try_advisory_lock(${lock})
    `.execute(connection);
    return rows[0].pg_try_advisory_lock;
  }

  private async unlockAdvisory(lock: DatabaseLock, connection: Kysely<DB>): Promise<void> {
    await withDatabaseCleanup(() => sql`SELECT pg_advisory_unlock(${lock})`.execute(connection));
  }
}
