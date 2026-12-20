import { Kysely, sql } from 'kysely';
import { Migrator as KyselyMigrator } from 'kysely/migration';
import { PostgresJSDialect } from 'kysely-postgres-js';
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { adoptMigrationRenames, createMigrationProvider } from './canonical-provider.js';
import { ORDER_FILENAME, maybeSyncOrder } from './migration-order.js';
import { createPostgres } from './postgres.js';
import { schemaDiff } from './schema-diff.js';
import { schemaFromCode } from './schema-from-code.js';
import { schemaFromDatabase } from './schema-from-database.js';
import type { DatabaseConnectionParams, DatabaseSchema, UuidFunctionFactory } from './types.js';

export type UuidFactoryResolver = (info: { db: string; major: string }) => UuidFunctionFactory;

const defaultUuidFactory: UuidFactoryResolver = ({ db, major }) => {
  if (db !== 'PostgreSQL') {
    throw new Error(`Unsupported database: ${db}`);
  }
  const majorNum = Number.parseInt(major, 10);
  if (Number.isFinite(majorNum) && majorNum >= 18) {
    return (version) => (version === 4 ? 'uuidv4()' : 'uuidv7()');
  }
  return () => 'uuid_generate_v4()';
};

export type MigratorOptions = {
  connectionParams: DatabaseConnectionParams;
  allowUnorderedMigrations?: boolean;
  migrationFolder: string;
  uuidFactory?: UuidFactoryResolver;
  desiredSchema?: () => DatabaseSchema | Promise<DatabaseSchema>;
};

export class Migrator {
  #db: Kysely<unknown>;
  #migrator: KyselyMigrator;
  #connectionParams: DatabaseConnectionParams;
  #migrationsFolder: string;
  #uuidFactory: UuidFactoryResolver;
  #desiredSchema?: () => DatabaseSchema | Promise<DatabaseSchema>;

  constructor(options: MigratorOptions) {
    const {
      connectionParams,
      allowUnorderedMigrations = false,
      migrationFolder,
      uuidFactory,
      desiredSchema,
    } = options;

    this.#connectionParams = connectionParams;
    this.#migrationsFolder = migrationFolder;
    this.#uuidFactory = uuidFactory ?? defaultUuidFactory;
    this.#desiredSchema = desiredSchema;
    this.#db = new Kysely<unknown>({
      dialect: new PostgresJSDialect({
        postgres: createPostgres({ connection: this.#connectionParams }),
      }),
    });
    this.#migrator = new KyselyMigrator({
      db: this.#db,
      migrationTableName: 'frameleaf_migrations',
      migrationLockTableName: 'frameleaf_migrations_lock',
      allowUnorderedMigrations,
      provider: createMigrationProvider(this.#migrationsFolder),
    });
  }

  getDatabase(): Kysely<unknown> {
    return this.#db;
  }

  async runMigrations(): Promise<void> {
    await adoptMigrationRenames(this.#db, this.#migrationsFolder);
    const { error, results } = await this.#migrator.migrateToLatest();

    for (const result of results ?? []) {
      if (result.status === 'Success') console.log(`Migration "${result.migrationName}" succeeded`);
      else if (result.status === 'Error') console.warn(`Migration "${result.migrationName}" failed`);
    }

    if (error) {
      console.error(`Migrations failed: ${error}`);
      throw error;
    }
    console.log('Finished running migrations');
  }

  async #revertLastMigration(): Promise<string | undefined> {
    await adoptMigrationRenames(this.#db, this.#migrationsFolder);
    console.debug('Reverting last migration');
    const { error, results } = await this.#migrator.migrateDown();

    for (const result of results ?? []) {
      if (result.status === 'Success') console.log(`Reverted migration "${result.migrationName}"`);
      else if (result.status === 'Error') console.warn(`Failed to revert migration "${result.migrationName}"`);
    }

    if (error) {
      console.error(`Failed to revert migrations: ${error}`);
      throw error;
    }

    const reverted = results?.find((result) => result.direction === 'Down' && result.status === 'Success');
    if (!reverted) {
      console.debug('No migrations to revert');
      return undefined;
    }

    console.debug('Finished reverting migration');
    return reverted.migrationName;
  }

  async revert(sourceFolder: string): Promise<void> {
    const migrationName = await this.#revertLastMigration();
    if (!migrationName) {
      console.log('No migrations to revert');
      return;
    }
    this.#markMigrationAsReverted(migrationName, sourceFolder);
  }

  async generate({
    dist,
    targetPath,
    withComments,
  }: {
    dist: string;
    targetPath: string;
    withComments: boolean;
  }): Promise<void> {
    const paths: string[] = [];
    if (!this.#desiredSchema) {
      for (const filename of await readdir(dist, { recursive: true })) {
        if (extname(filename) !== '.js') continue;
        paths.push(join(dist, filename));
      }
    }
    await Promise.all(paths.map((filePath) => import(pathToFileURL(filePath).href)));

    const { up, down } = await this.#compare();
    if (up.items.length === 0) {
      console.log('No changes detected');
      return;
    }
    this.create(targetPath, up.asSql({ comments: withComments }), down.asSql({ comments: withComments }));
  }

  create(path: string, up: string[], down: string[]): void {
    const filename = `${Date.now()}-${basename(path, extname(path))}.ts`;
    const folder = dirname(path);
    const fullPath = join(folder, filename);
    mkdirSync(folder, { recursive: true });
    writeFileSync(fullPath, this.#renderMigrationTemplate(up, down));
    console.log(`Wrote ${fullPath}`);
    if (maybeSyncOrder(folder)) {
      console.log(`Updated ${join(folder, ORDER_FILENAME)}`);
    }
  }

  async #compare() {
    const { rows } = await sql<{ version: string }>`SELECT version() AS version`.execute(this.#db);
    const version = rows[0]?.version ?? '';
    const match = /^(?<db>\w+) (?<major>\d+)(?:\.(?<minor>\d+)|(?:beta|rc)\d+)(\.(?<patch>\d+))?.*$/.exec(version);
    const db = match?.groups?.db ?? '';
    const major = match?.groups?.major ?? '';

    const source = this.#desiredSchema
      ? await this.#desiredSchema()
      : schemaFromCode({
          overrides: true,
          namingStrategy: 'default',
          uuidFunction: this.#uuidFactory({ db, major }),
        });

    if (this.#desiredSchema && !Array.isArray(source.sequences)) {
      throw new Error('Canonical desired schema is not a complete captured catalog');
    }

    const target = await schemaFromDatabase({
      connection: this.#connectionParams,
      ...(this.#desiredSchema ? { overrides: false, excludeMigrationTables: true } : {}),
    });

    if (this.#desiredSchema && (source.warnings.length > 0 || target.warnings.length > 0)) {
      throw new Error(
        `Canonical schema comparison has reader warnings: ${[...source.warnings, ...target.warnings].join('; ')}`,
      );
    }

    console.log(source.warnings.join('\n'));
    return {
      up: schemaDiff(source, target, {
        tables: { ignoreExtra: !this.#desiredSchema },
        functions: { ignoreExtra: false },
        parameters: { ignoreExtra: true },
        extensions: { ignoreExtra: true },
      }),
      down: schemaDiff(target, source, {
        tables: { ignoreExtra: false, ignoreMissing: true },
        functions: { ignoreExtra: false },
        extensions: { ignoreMissing: true },
        parameters: { ignoreMissing: true },
      }),
    };
  }

  #renderMigrationTemplate(up: string[], down: string[]): string {
    const renderBlock = (statements: string[]) =>
      statements.map((statement) => `  await sql.raw(${JSON.stringify(statement)}).execute(db);`).join('\n');

    return `import { Kysely, sql } from 'kysely';

export async function up(db: Kysely<any>): Promise<void> {
${renderBlock(up)}
}

export async function down(db: Kysely<any>): Promise<void> {
${renderBlock(down)}
}
`;
  }

  #markMigrationAsReverted(migrationName: string, sourceFolder: string): void {
    const sourcePath = join(sourceFolder, `${migrationName}.ts`);
    const revertedFolder = join(sourceFolder, 'reverted');
    const revertedPath = join(revertedFolder, `${migrationName}.ts`);

    if (existsSync(revertedPath)) {
      console.log(`Migration ${migrationName} is already marked as reverted`);
    } else if (existsSync(sourcePath)) {
      mkdirSync(revertedFolder, { recursive: true });
      renameSync(sourcePath, revertedPath);
      console.log(`Moved ${sourcePath} to ${revertedPath}`);
    } else {
      console.warn(`Source migration file not found for ${migrationName}`);
    }

    const distBase = join(this.#migrationsFolder, migrationName);
    for (const extension of ['.js', '.js.map', '.d.ts']) {
      const filePath = `${distBase}${extension}`;
      if (existsSync(filePath)) {
        rmSync(filePath, { force: true });
        console.log(`Removed ${filePath}`);
      }
    }

    if (maybeSyncOrder(sourceFolder)) {
      console.log(`Updated ${join(sourceFolder, ORDER_FILENAME)}`);
    }
  }

  destroy(): Promise<void> {
    return this.#db.destroy();
  }
}
