import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fastGlob from 'fast-glob';

const options = process.argv.slice(2);
// Reporting and validation overrides belong in native ESLint, whose output is not split across tools.
if (options.length > 1 || (options.length === 1 && options[0] !== '--fix')) {
  throw new Error(
    'Server lint accepts only default invocation or --fix. Use native ESLint for custom reporting/options.',
  );
}

// Opt-in sharding (SERVER_LINT_SHARD=1/3) and cache reuse (SERVER_LINT_CACHE=<file>).
const shard = process.env.SERVER_LINT_SHARD;
const cache = process.env.SERVER_LINT_CACHE;
const [shardIndex, shardCount] = shard ? shard.split('/').map(Number) : [1, 1];
if (
  !Number.isSafeInteger(shardIndex) ||
  !Number.isSafeInteger(shardCount) ||
  shardIndex < 1 ||
  shardIndex > shardCount
) {
  throw new Error(`Invalid SERVER_LINT_SHARD: ${shard}`);
}
const isInShard = (file) =>
  shardCount === 1 || (createHash('sha1').update(file).digest().readUInt32BE(0) % shardCount) + 1 === shardIndex;

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const eslint = path.join(path.dirname(require.resolve('eslint/package.json')), 'bin/eslint.js');
const oxlint = path.join(path.dirname(require.resolve('oxlint/package.json')), 'bin/oxlint');

// Match ESLint's default directory ignores before passing explicit file paths.
const matches = await fastGlob(['src/**/*.ts', 'test/**/*.ts'], {
  dot: true,
  followSymbolicLinks: false,
  ignore: ['**/node_modules/**', '.git/**'],
});
const files = matches.filter((file) => isInShard(file)).toSorted((left, right) => left.localeCompare(right));
if (files.length === 0) {
  throw new Error('No server TypeScript files found for linting.');
}

// Step 1: Run oxlint --type-aware (native Rust + Go tsgo) for all type-aware and core JS/TS rules.
if (shardIndex === 1) {
  const oxlintConfig = existsSync('.oxlintrc.json') ? '.oxlintrc.json' : path.join(serverDir, '.oxlintrc.json');
  const tsconfig = existsSync('tsconfig.eslint.json') ? 'tsconfig.eslint.json' : 'tsconfig.json';
  const oxlintArgs = [
    oxlint,
    '--type-aware',
    '--config',
    oxlintConfig,
    '--tsconfig',
    tsconfig,
    '--deny-warnings',
    ...options,
    'src',
    'test',
  ];
  const oxlintResult = spawnSync(process.execPath, oxlintArgs, { stdio: 'inherit' });
  if (oxlintResult.error) {
    throw oxlintResult.error;
  }
  if (oxlintResult.status === null || oxlintResult.status > 1) {
    process.exitCode = oxlintResult.status ?? 2;
  } else {
    process.exitCode ||= oxlintResult.status;
  }
}

// Step 2: Run syntax-only ESLint (no TypeScript program in Node) for unicorn and import-x rules.
if ((process.exitCode ?? 0) <= 1) {
  const cacheOptions = cache ? ['--cache', '--cache-strategy', 'content', '--cache-location', cache] : [];
  const result = spawnSync(
    process.execPath,
    [eslint, ...files, '--max-warnings', '0', '--concurrency', 'auto', ...cacheOptions, ...options],
    { stdio: 'inherit' },
  );
  if (result.error) {
    throw result.error;
  }
  if (result.status === null || result.status > 1) {
    process.exitCode = result.status ?? 2;
  } else {
    process.exitCode ||= result.status;
  }
}
