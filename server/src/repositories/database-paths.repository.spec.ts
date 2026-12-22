import { DatabaseLock } from 'src/enum.js';
import {
  ARRAY_PATH_COLUMNS,
  DatabaseRepository,
  JSON_PATH_COLUMNS,
  SCALAR_PATH_COLUMNS,
} from 'src/repositories/database.repository.js';
import { getFrameleafSchema } from 'src/schema/frameleaf-schema.js';
import { scriptedKysely } from 'test/scripted-kysely.js';

/**
 * Columns whose names include `path` or `folders` that intentionally do NOT hold paths under
 * `StorageCore.getMediaLocation()` (e.g. external library roots, import sources, relative paths,
 * enums, connection descriptors, or workflow execution trace metadata).
 */
const NON_MEDIA_LOCATION_PATH_COLUMNS = new Set([
  'eagle_import.libraryPath',
  'eagle_import.relativePath',
  'household_link.connectionPath',
  'import_connection_item.path',
  'library.importPaths',
  'library_folder_album.folderPath',
  'move_history.pathType',
  'takeout_file.relativePath',
  'workflow_log_detail.path',
]);

it('binds literal folder paths and limits every path update to folder boundaries', async () => {
  const source = "/old/猫🍁'[]%_";
  const target = String.raw`/new/💾\1'folder`;
  const { db, queries } = scriptedKysely();
  try {
    const repository = new DatabaseRepository(db, { setContext: vi.fn() } as never, undefined as never);
    await repository.migrateFilePaths(source + '/', target + '/');
    expect(queries[0].sql).toBe('begin');
    expect(queries.at(-1)?.sql).toBe('commit');
    const updates = queries.slice(1, -1);
    expect(updates.length).toBeGreaterThan(50);
    const joined = updates.map(({ sql }) => sql).join('\n');
    expect(joined).toMatch(/update "physical_file" set "path"/i);
    expect(joined).toMatch(/update "photography_contract" set "pdfPath"/i);
    expect(joined).toMatch(/update "develop_batch_return" set "pendingMasterPath"/i);
    expect(joined).toMatch(/update "media_creator" set "avatarPath"/i);
    expect(joined).toMatch(/update "media_creator" set "bannerPath"/i);
    expect(joined).toMatch(/update "asset_source" set "posterPath"/i);
    expect(joined).toMatch(/update "asset_source"\s+set "captions"/i);
    expect(joined).toMatch(/update "household_inbound_share" set "partialPath"/i);
    expect(joined).toMatch(/update "household_received_file" set "path"/i);
    expect(joined).toMatch(/update "household_remote_author" set "avatarPath"/i);
    expect(joined).toMatch(/update "found_file" set "path"/i);
    expect(joined).toMatch(/update "found_file" set "previousPath"/i);
    expect(joined).toMatch(/update "face_folder_exclusion" set "pathPrefix"/i);
    expect(joined).toMatch(/update "partner_scope"\s+set "folders"/i);
    for (const query of updates) {
      if (query.sql.includes('::jsonb')) {
        expect(query.parameters).toEqual([
          JSON.stringify(source + '/').slice(0, -1),
          JSON.stringify(target + '/').slice(0, -1),
          JSON.stringify(source + '/').slice(0, -1),
        ]);
        continue;
      }
      expect(query.sql).toContain('starts_with(');
      expect(query.sql).toContain('char_length(');
      expect(query.sql).not.toContain(source);
      expect(query.sql).not.toContain(target);
      expect(query.parameters).toEqual(expect.arrayContaining([target, source, source + '/']));
    }
  } finally {
    await db.destroy();
  }
});

it('registers every schema media-path column in migrateFilePaths without drift', () => {
  const schema = getFrameleafSchema();
  const tableMap = new Map(schema.tables.map((table) => [table.name, table]));

  const registered = new Set<string>();
  for (const [tableName, columns] of SCALAR_PATH_COLUMNS) {
    const table = tableMap.get(tableName);
    expect(table, `missing schema table ${tableName}`).toBeDefined();
    for (const columnName of columns) {
      const column = table!.columns.find((col) => col.name === columnName);
      expect(column, `missing scalar column ${tableName}.${columnName}`).toBeDefined();
      expect(column!.isArray).toBe(false);
      registered.add(`${tableName}.${columnName}`);
    }
  }
  for (const [tableName, columnName] of ARRAY_PATH_COLUMNS) {
    const table = tableMap.get(tableName);
    expect(table, `missing schema table ${tableName}`).toBeDefined();
    const column = table!.columns.find((col) => col.name === columnName);
    expect(column, `missing array column ${tableName}.${columnName}`).toBeDefined();
    expect(column!.isArray).toBe(true);
    registered.add(`${tableName}.${columnName}`);
  }
  for (const [tableName, columnName] of JSON_PATH_COLUMNS) {
    const table = tableMap.get(tableName);
    expect(table, `missing schema table ${tableName}`).toBeDefined();
    const column = table!.columns.find((col) => col.name === columnName);
    expect(column, `missing jsonb column ${tableName}.${columnName}`).toBeDefined();
    expect(column!.type).toBe('jsonb');
    registered.add(`${tableName}.${columnName}`);
  }

  const unregistered: string[] = [];
  for (const table of schema.tables) {
    for (const column of table.columns) {
      if (!/path|^folders$/i.test(column.name)) {
        continue;
      }
      const key = `${table.name}.${column.name}`;
      if (!registered.has(key) && !NON_MEDIA_LOCATION_PATH_COLUMNS.has(key)) {
        unregistered.push(key);
      }
    }
  }
  expect(unregistered).toEqual([]);
});

it('reuses one checked-out connection when withAssetSidecarSessionLock nests inside withLock', async () => {
  const { db, queries } = scriptedKysely();
  const connectionSpy = vi.spyOn(db, 'connection');
  try {
    const repository = new DatabaseRepository(db, { setContext: vi.fn() } as never, undefined as never);
    let innerConn: unknown;
    await repository.withLock(DatabaseLock.StorageTemplateMigration, () =>
      repository.withAssetSidecarSessionLock('00000000-0000-4000-8000-000000000001', (kysely) => {
        innerConn = kysely;
        return Promise.resolve();
      }),
    );

    expect(connectionSpy).toHaveBeenCalledTimes(1);
    expect(innerConn).toBeDefined();
    expect(queries.map(({ sql }) => sql.trim())).toEqual([
      'SELECT pg_advisory_lock($1)',
      'SELECT pg_advisory_lock(-3, hashtext($1)::int)',
      'SELECT pg_advisory_unlock(-3, hashtext($1)::int)',
      'SELECT pg_advisory_unlock($1)',
    ]);
  } finally {
    await db.destroy();
  }
});

it('does not leak a previous holder session connection to a queued withAssetSidecarSessionLock waiter', async () => {
  const { db } = scriptedKysely();
  const connectionSpy = vi.spyOn(db, 'connection');
  try {
    const repository = new DatabaseRepository(db, { setContext: vi.fn() } as never, undefined as never);
    const assetId = '00000000-0000-4000-8000-000000000002';
    const holderAcquired = Promise.withResolvers<void>();
    const releaseHolderSidecar = Promise.withResolvers<void>();
    const releaseHolderOuter = Promise.withResolvers<void>();
    const waiterAcquired = Promise.withResolvers<void>();
    let holderConn: unknown;
    let waiterConn: unknown;

    const holder = repository.withLock(DatabaseLock.StorageTemplateMigration, async () => {
      await repository.withAssetSidecarSessionLock(assetId, async (kysely) => {
        holderConn = kysely;
        holderAcquired.resolve();
        await releaseHolderSidecar.promise;
      });
      await waiterAcquired.promise;
      await releaseHolderOuter.promise;
    });

    await holderAcquired.promise;
    const waiter = repository.withAssetSidecarSessionLock(assetId, (kysely) => {
      waiterConn = kysely;
      waiterAcquired.resolve();
      return Promise.resolve();
    });

    releaseHolderSidecar.resolve();
    await waiter;
    releaseHolderOuter.resolve();
    await holder;

    expect(connectionSpy).toHaveBeenCalledTimes(2);
    expect(holderConn).toBeDefined();
    expect(waiterConn).toBeDefined();
    expect(waiterConn).not.toBe(holderConn);
  } finally {
    await db.destroy();
  }
});

it('does not leak a previous holder session connection to a queued withLock waiter', async () => {
  const { db } = scriptedKysely();
  const connectionSpy = vi.spyOn(db, 'connection');
  try {
    const repository = new DatabaseRepository(db, { setContext: vi.fn() } as never, undefined as never);
    const holderAcquired = Promise.withResolvers<void>();
    const releaseHolder = Promise.withResolvers<void>();

    const holder = repository.withLock(DatabaseLock.StorageTemplateMigration, async () => {
      holderAcquired.resolve();
      await releaseHolder.promise;
    });

    await holderAcquired.promise;
    const waiter = repository.withLock(DatabaseLock.StorageTemplateMigration, () => Promise.resolve());

    releaseHolder.resolve();
    await Promise.all([holder, waiter]);

    expect(connectionSpy).toHaveBeenCalledTimes(2);
  } finally {
    await db.destroy();
  }
});
