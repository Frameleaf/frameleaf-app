#!/usr/bin/env node
import { AssetVisibility } from '@frameleaf/sdk';
import { Command, Option } from 'commander';
import os from 'node:os';
import path from 'node:path';
import { upload } from 'src/commands/asset.js';
import { login, logout } from 'src/commands/auth.js';
import { buildLockedDecryptCommand } from 'src/commands/locked.js';
import { migrate } from 'src/commands/migrate/index.js';
import { serverInfo } from 'src/commands/server-info.js';
import { version } from '../package.json';

const defaultConfigDirectory = path.join(os.homedir(), '.config/frameleaf/');
const defaultConcurrency = Math.max(1, os.cpus().length - 1);

const program = new Command()
  .name('frameleaf')
  .version(version)
  .description('Command line interface for Frameleaf')
  .addOption(
    new Option('-d, --config-directory <directory>', 'Configuration directory where auth.yml will be stored')
      .env('FRAMELEAF_CONFIG_DIR')
      .default(defaultConfigDirectory),
  )
  .addOption(new Option('-u, --url [url]', 'Frameleaf server URL').env('FRAMELEAF_INSTANCE_URL'))
  .addOption(new Option('-k, --key [key]', 'Frameleaf API key').env('FRAMELEAF_API_KEY'));

program
  .command('login')
  .alias('login-key')
  .description('Login using an API key')
  .argument('url', 'Frameleaf server URL')
  .argument('key', 'Frameleaf API key')
  .action((url, key) => login(url, key, program.opts()));

program
  .command('logout')
  .description('Remove stored credentials')
  .action(() => logout(program.opts()));

program
  .command('server-info')
  .description('Display server information')
  .action(() => serverInfo(program.opts()));

program
  .command('upload')
  .description('Upload assets')
  .usage('[paths...] [options]')
  .addOption(new Option('-r, --recursive', 'Recursive').env('FRAMELEAF_RECURSIVE').default(false))
  .addOption(new Option('-i, --ignore <pattern>', 'Pattern to ignore').env('FRAMELEAF_IGNORE_PATHS'))
  .addOption(new Option('--skip-hash', "Don't hash files before upload").env('FRAMELEAF_SKIP_HASH').default(false))
  .addOption(
    new Option('-H, --include-hidden', 'Include hidden folders').env('FRAMELEAF_INCLUDE_HIDDEN').default(false),
  )
  .addOption(
    new Option('-a, --album', 'Automatically create albums based on folder name')
      .env('FRAMELEAF_AUTO_CREATE_ALBUM')
      .default(false),
  )
  .addOption(
    new Option('-A, --album-name <name>', 'Add all assets to specified album')
      .env('FRAMELEAF_ALBUM_NAME')
      .conflicts('album'),
  )
  .addOption(
    new Option('--visibility <visibility>', 'Set the visibility of uploaded assets')
      .choices(Object.values(AssetVisibility))
      .env('FRAMELEAF_VISIBILITY'),
  )
  .addOption(
    new Option('-n, --dry-run', "Don't perform any actions, just show what will be done")
      .env('FRAMELEAF_DRY_RUN')
      .default(false)
      .conflicts('skipHash'),
  )
  .addOption(
    new Option('-c, --concurrency <number>', 'Number of assets to upload at the same time')
      .env('FRAMELEAF_UPLOAD_CONCURRENCY')
      .default(defaultConcurrency),
  )
  .addOption(
    new Option('-j, --json-output', 'Output detailed information in json format')
      .env('FRAMELEAF_JSON_OUTPUT')
      .default(false),
  )
  .addOption(new Option('--delete', 'Delete local assets after upload').env('FRAMELEAF_DELETE_ASSETS'))
  .addOption(
    new Option('--delete-duplicates', 'Delete local assets that are duplicates (already exist on server)').env(
      'FRAMELEAF_DELETE_DUPLICATES',
    ),
  )
  .addOption(new Option('--no-progress', 'Hide progress bars').env('FRAMELEAF_PROGRESS_BAR').default(true))
  .addOption(
    new Option('--no-resume', 'Start interrupted files from the beginning instead of continuing them')
      .env('FRAMELEAF_UPLOAD_RESUME')
      .default(true),
  )
  .addOption(
    new Option('--watch', 'Watch for changes and upload automatically')
      .env('FRAMELEAF_WATCH_CHANGES')
      .default(false)
      .implies({ progress: false }),
  )
  .argument('[paths...]', 'One or more paths to assets to be uploaded')
  .action((paths, options) => upload(paths, program.opts(), options));

program
  .command('migrate')
  .description("Migrate a user's entire library between Frameleaf servers (server-to-server)")
  .addOption(new Option('--from-url <url>', 'Source server URL (SERVER A)').env('FRAMELEAF_FROM_URL'))
  .addOption(
    new Option('--from-key <key>', "Source server API key (the migrated user's own key)").env('FRAMELEAF_FROM_KEY'),
  )
  .addOption(new Option('--to-url <url>', 'Destination server URL (SERVER B)').env('FRAMELEAF_TO_URL'))
  .addOption(
    new Option('--to-key <key>', "Destination server API key (the migrated user's own key)").env('FRAMELEAF_TO_KEY'),
  )
  .addOption(
    new Option('-l, --ledger <path>', 'Path to the resumable SQLite ledger/audit file')
      .env('FRAMELEAF_MIGRATE_LEDGER')
      .default('./frameleaf-migrate.sqlite'),
  )
  .addOption(
    new Option('-c, --concurrency <number>', 'Number of assets to transfer in parallel')
      .env('FRAMELEAF_MIGRATE_CONCURRENCY')
      .default(defaultConcurrency),
  )
  .addOption(
    new Option(
      '--preflight',
      'Check both connections, key permissions, owners and ledger state; change nothing',
    ).default(false),
  )
  .addOption(new Option('-n, --dry-run', 'Enumerate + dedup-check + audit preview only; no writes to B').default(false))
  .addOption(
    new Option('--verify', 'Re-audit an existing ledger against the destination only; transfer nothing').default(false),
  )
  .addOption(new Option('--include-trashed', 'Also migrate trashed assets').default(false))
  .addOption(new Option('--retry-failed', 'Requeue assets that errored on a previous run').default(false))
  .addOption(
    new Option(
      '--rescan',
      'Scan the source again on a reused ledger to copy photos added since the last run (no duplicates)',
    ).default(false),
  )
  .addOption(new Option('--no-faces', "Skip person/face migration (faces are best-effort and depend on B's ML)"))
  .addOption(new Option('--serve', 'Serve a local browser dashboard to monitor/control the run').default(false))
  .addOption(
    new Option('--port <number>', 'Port for the local dashboard (127.0.0.1)')
      .env('FRAMELEAF_MIGRATE_PORT')
      .default(2285),
  )
  .action((options) => migrate(options));

program.command('locked').description('Work with encrypted Locked files').addCommand(buildLockedDecryptCommand());

const retiredEnvPrefix = String.fromCodePoint(73, 77, 77, 73, 67, 72, 95);
const retiredEnvVars = Object.entries(process.env)
  .filter(([key, value]) => key.startsWith(retiredEnvPrefix) && value !== undefined && value !== '')
  .map(([key]) => key)
  .toSorted();
if (retiredEnvVars.length > 0) {
  const suggestions = retiredEnvVars
    .map((key) => `${key} -> FRAMELEAF_${key.slice(retiredEnvPrefix.length)}`)
    .join(', ');
  console.error(
    `Error: Retired environment variable(s) are no longer supported in Frameleaf 1.4.0: ${suggestions}. ` +
      'Rename them to their FRAMELEAF_* equivalents and retry.',
  );
  process.exit(1);
}

program.parse(process.argv);
