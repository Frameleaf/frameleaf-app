#!/usr/bin/env node
import { Command } from 'commander';
import { sql } from 'kysely';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  Migrator,
  ORDER_FILENAME,
  parseOrder,
  readOrder,
  syncOrder,
  verifyOrder,
  type DatabaseSchema,
} from './index.js';

type CliOptions = {
  url?: string;
  folder: string;
  sourceFolder: string;
  debug?: boolean;
  schemaProvider?: string;
  schemaDist?: string;
  appendOnlyFrom?: string;
};

type SchemaProviderModule = {
  getFrameleafSchema?: () => DatabaseSchema | Promise<DatabaseSchema>;
  verifyFrameleafSchemaSources?: () => Promise<void>;
};

const withMigrator =
  (fn: (migrator: Migrator, options: CliOptions, args: string[]) => Promise<void> | void) =>
  async (...args: unknown[]): Promise<void> => {
    const command = args.at(-1) as Command;
    const options = command.optsWithGlobals<CliOptions>();
    if (!options.url) {
      throw new Error(`Missing required option '-u, --url <url>'`);
    }

    let desiredSchema: (() => DatabaseSchema | Promise<DatabaseSchema>) | undefined;
    if (command.name() === 'generate') {
      const providerPath = resolve(options.schemaProvider ?? 'dist/schema/frameleaf-schema.js');
      const provider = (await import(pathToFileURL(providerPath).href)) as SchemaProviderModule;
      if (typeof provider.getFrameleafSchema !== 'function') {
        throw new Error('Schema provider must export getFrameleafSchema()');
      }
      if (typeof provider.verifyFrameleafSchemaSources === 'function') {
        await provider.verifyFrameleafSchemaSources();
      }
      desiredSchema = provider.getFrameleafSchema;
    }

    const migrator = new Migrator({
      desiredSchema,
      connectionParams: { connectionType: 'url', url: options.url },
      allowUnorderedMigrations: false,
      migrationFolder: join(process.cwd(), options.folder),
    });

    try {
      await fn(migrator, options, command.args);
    } finally {
      await migrator.destroy();
    }
  };

const program = new Command('sql-tools');
program
  .option('-u, --url <url>', 'Database connection url')
  .option('-f, --folder <migrationsFolder>', 'Path to the runnable (compiled) migration files', 'dist/schema/migrations')
  .option(
    '--source-folder <migrationsSourceFolder>',
    'Path to the migration source files',
    'src/schema/migrations',
  );

program
  .command('query')
  .description('Run an arbitrary query against the database')
  .argument('<query>', 'The query to run')
  .action(
    withMigrator(async (migrator, _options, [query]) => {
      console.log(await sql.raw(query).execute(migrator.getDatabase()));
    }),
  );

const migrations = program
  .command('migrations')
  .description('Commands to handle schema migration')
  .argument('[command]');

migrations
  .command('run')
  .description('Run all migrations')
  .action(withMigrator((migrator) => migrator.runMigrations()));

migrations
  .command('revert')
  .description('Revert the most recent migration')
  .action(withMigrator((migrator, { sourceFolder }) => migrator.revert(join(process.cwd(), sourceFolder))));

migrations
  .command('create')
  .description('Create a new, barebones migration file')
  .argument('[path]', 'Optional path where the migration file should be written to. Defaults to `src/Migration`', 'src/Migration')
  .action(
    withMigrator((migrator, _options, [path]) => {
      migrator.create(join(process.cwd(), path ?? 'src/Migration'), [], []);
    }),
  );

migrations
  .command('sync-order')
  .description(`Regenerate the ${ORDER_FILENAME} file from the migration files on disk`)
  .action((_options: unknown, command: Command) => {
    const folder = resolve(process.cwd(), command.optsWithGlobals<CliOptions>().sourceFolder);
    const { changed, next } = syncOrder(folder);
    console.log(
      changed
        ? `Wrote ${join(folder, ORDER_FILENAME)} (${next.length} migrations)`
        : `${ORDER_FILENAME} is already up to date (${next.length} migrations)`,
    );
  });

migrations
  .command('verify-order')
  .description(`Verify the ${ORDER_FILENAME} file matches the migration files on disk`)
  .option('--append-only-from <path>', `Baseline ${ORDER_FILENAME} file that must be a prefix of the current one`)
  .action((options: { appendOnlyFrom?: string }, command: Command) => {
    const folder = resolve(process.cwd(), command.optsWithGlobals<CliOptions>().sourceFolder);
    const appendOnlyFrom = options.appendOnlyFrom ? parseOrder(readFileSync(options.appendOnlyFrom, 'utf8')) : undefined;
    const errors = verifyOrder(folder, { appendOnlyFrom });
    if (errors.length > 0) {
      throw new Error(errors.map((error) => `- ${error}`).join('\n'));
    }
    console.log(`${ORDER_FILENAME} is consistent (${readOrder(folder)?.length ?? 0} migrations)`);
  });

migrations
  .command('generate')
  .description('Generate a new migration file that contains the UP and DOWN queries to migrate the schema')
  .option('--debug', 'Generate the migration file with extra comments', false)
  .option('--schema-provider <path>', 'Complete desired-schema provider module', 'dist/schema/frameleaf-schema.js')
  .option('-s, --schemaDist <path>', 'Path to the built schema files', 'dist/schema')
  .argument('[path]', 'Optional path where the migration file should be written to. Defaults to `src/Migration`', 'src/Migration')
  .action(
    withMigrator((migrator, { debug, schemaDist }, [path]) =>
      migrator.generate({
        dist: join(process.cwd(), schemaDist ?? 'dist/schema'),
        targetPath: join(process.cwd(), path ?? 'src/Migration'),
        withComments: Boolean(debug),
      }),
    ),
  );

program
  .parseAsync()
  .then(() => {
    process.exit(0);
  })
  .catch((error) => {
    console.error(error);
    console.log('Something went wrong');
    process.exit(1);
  });
