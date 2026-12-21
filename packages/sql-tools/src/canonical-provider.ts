import { sql, type Kysely } from 'kysely';
import {
  FileMigrationProvider,
  type FileMigrationProviderProps,
  type Migration,
  type MigrationProvider,
} from 'kysely/migration';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const MIGRATION_NAME_RE = /^\d{13}-[A-Za-z0-9_-]+$/;
const MIGRATION_FILE_RE = /\.(?:js|mjs|ts|mts)$/;
const DECLARATION_FILE_RE = /\.d\.(?:ts|mts)$/;

type RenameEntry = readonly [from: string, to: string];

async function readRenames(migrationFolder: string, validNames: string[]): Promise<RenameEntry[]> {
  let content = '';
  try {
    content = await readFile(join(migrationFolder, 'RENAMES'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return [];
  }

  const parsed = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => line.split(/\s+/));

  const invalidLine = parsed.some(
    ([from, to, extra]) =>
      extra !== undefined ||
      !from ||
      !to ||
      !MIGRATION_NAME_RE.test(from) ||
      validNames.includes(from) ||
      !validNames.includes(to),
  );
  const duplicateFrom = new Set(parsed.map(([from]) => from)).size !== parsed.length;
  const duplicateTo = new Set(parsed.map(([, to]) => to)).size !== parsed.length;

  if (invalidLine || duplicateFrom || duplicateTo) {
    throw new Error('Invalid canonical migration RENAMES');
  }

  return parsed.map(([from, to]): RenameEntry => [from, to]);
}

/** The single canonical migration discovery implementation used by Frameleaf runtime and CLI. */
export const createMigrationProvider = (
  migrationFolder: string,
  options: Pick<FileMigrationProviderProps, 'import'> = {},
): MigrationProvider => ({
  async getMigrations() {
    const content = await readFile(join(migrationFolder, 'ORDER'), 'utf8');
    const names = content
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);

    if (names.length === 0 || names.some((name) => !MIGRATION_NAME_RE.test(name))) {
      throw new Error('Invalid canonical migration ORDER');
    }
    if (
      new Set(names).size !== names.length ||
      names.some((name, index) => index > 0 && name <= names[index - 1])
    ) {
      throw new Error('Canonical migration ORDER must be unique and ascending');
    }

    const diskFiles = (await readdir(migrationFolder)).filter(
      (name) => MIGRATION_FILE_RE.test(name) && !DECLARATION_FILE_RE.test(name),
    );
    const unlisted = diskFiles.map((name) => name.replace(/\.[^.]+$/, '')).filter((name) => !names.includes(name));
    if (unlisted.length > 0) {
      throw new Error(`Canonical migration ORDER mismatch: unlisted [${unlisted.join(', ')}]`);
    }

    const provider = new FileMigrationProvider({
      fs: { readdir },
      path: { join },
      migrationFolder,
      import: options.import ?? ((filename) => import(pathToFileURL(filename).href)),
    });

    const loaded = await provider.getMigrations();
    const unexpected = Object.keys(loaded).filter((name) => !names.includes(name));
    const missing = names.filter((name) => !Object.hasOwn(loaded, name));
    if (unexpected.length > 0 || missing.length > 0) {
      throw new Error(
        `Canonical migration ORDER mismatch: missing [${missing.join(', ')}], unlisted [${unexpected.join(', ')}]`,
      );
    }

    await readRenames(migrationFolder, names);
    return Object.fromEntries(names.map((name) => [name, loaded[name]]));
  },
});

async function adoptRenamedMigrations(
  db: Kysely<any>,
  names: string[],
  renames: RenameEntry[],
  migrations: Record<string, Migration>,
): Promise<void> {
  const { rows: present } =
    await sql<{ present: boolean }>`SELECT to_regclass('public.frameleaf_migrations') IS NOT NULL AS present`.execute(
      db,
    );
  if (!present[0]?.present) return;

  const adopt = async (tx: Kysely<any>): Promise<void> => {
    await sql`LOCK TABLE public.frameleaf_migrations IN ACCESS EXCLUSIVE MODE`.execute(tx);
    const { rows } =
      await sql<{ name: string; timestamp: string }>`SELECT name, timestamp FROM public.frameleaf_migrations`.execute(
        tx,
      );

    const aliases = new Map<string, string>(renames);
    const changed = rows.filter(({ name }) => aliases.has(name));
    if (changed.length === 0) return;

    if (rows.some((row) => !Number.isFinite(Date.parse(row.timestamp)))) {
      throw new Error('Cannot adopt invalid migration timestamp');
    }

    const previousNames = new Map<string, string>(renames.map(([from, to]) => [to, from]));
    const historical = names.map((name) => previousNames.get(name) ?? name).sort();
    const executed = rows
      .toSorted((a, b) =>
        a.timestamp === b.timestamp ? a.name.localeCompare(b.name) : Date.parse(a.timestamp) - Date.parse(b.timestamp),
      )
      .map(({ name }) => previousNames.get(name) ?? name);

    if (executed.some((name, index) => name !== historical[index])) {
      throw new Error('Cannot adopt noncanonical migration RENAMES history');
    }

    const canonicalRows = new Map(rows.map((row) => [aliases.get(row.name) ?? row.name, row]));
    const lastApplied = Math.max(...[...canonicalRows.keys()].map((name) => names.indexOf(name)));

    for (const [index, name] of names.slice(0, lastApplied + 1).entries()) {
      if (canonicalRows.has(name)) continue;
      await migrations[name].up(tx);
      const timestamp = canonicalRows.get(names[index - 1])?.timestamp ?? rows[0].timestamp;
      await sql`INSERT INTO public.frameleaf_migrations (name, timestamp) VALUES (${name}, ${timestamp})`.execute(tx);
      canonicalRows.set(name, { name, timestamp });
    }

    const sortedChanged = [...changed].sort((a, b) => aliases.get(a.name)!.localeCompare(aliases.get(b.name)!));
    for (const row of sortedChanged) {
      const targetName = aliases.get(row.name)!;
      const previous = canonicalRows.get(names[names.indexOf(targetName) - 1]);
      const timestamp = previous?.timestamp ?? row.timestamp;
      await sql`UPDATE public.frameleaf_migrations SET name = ${targetName}, timestamp = ${timestamp} WHERE name = ${row.name}`.execute(
        tx,
      );
      row.timestamp = timestamp;
    }
  };

  if (db.isTransaction) {
    await adopt(db);
  } else {
    await db.transaction().execute(adopt);
  }
}

/** Adopt explicitly renamed migration bodies atomically before starting strict migration. */
export async function adoptMigrationRenames(
  db: Kysely<any>,
  migrationFolder: string,
  options: Pick<FileMigrationProviderProps, 'import'> = {},
): Promise<void> {
  const migrations = await createMigrationProvider(migrationFolder, options).getMigrations();
  const names = Object.keys(migrations);
  const renames = await readRenames(migrationFolder, names);
  if (renames.length > 0) {
    await adoptRenamedMigrations(db, names, renames, migrations);
  }
}
