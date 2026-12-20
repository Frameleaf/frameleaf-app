import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import swc from 'unplugin-swc';
import { configDefaults, defineConfig } from 'vitest/config';
import { mediumSuite } from './vitest.medium-suites.mjs';

const SERVER_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

// Real Postgres, FFmpeg, and filesystem specs need extra headroom on self-hosted CI slots.
const MEDIUM_TEST_TIMEOUT_MS = 20_000;
const MEDIUM_HOOK_TIMEOUT_MS = 30_000;
const SCALE_JUNIT_REPORT_PATH = '/tmp/frameleaf-medium-scale-reports/vitest.xml';

const resolveMediumReporters = (env) => {
  if (env.FRAMELEAF_MEDIUM_SUITE !== 'scale' || env.FRAMELEAF_MEDIUM_DIAGNOSTICS !== '1') {
    return undefined;
  }

  return [
    'default',
    [
      'junit',
      {
        outputFile: SCALE_JUNIT_REPORT_PATH,
        includeConsoleOutput: false,
      },
    ],
  ];
};

const activeSuite = mediumSuite(process.env.FRAMELEAF_MEDIUM_SUITE, SERVER_ROOT);
const reporters = resolveMediumReporters(process.env);

export default defineConfig({
  plugins: [swc.vite()],
  resolve: {
    tsconfigPaths: true,
  },
  test: {
    name: 'server:medium',
    root: SERVER_ROOT,
    globals: true,
    fileParallelism: false,
    testTimeout: MEDIUM_TEST_TIMEOUT_MS,
    hookTimeout: MEDIUM_HOOK_TIMEOUT_MS,
    include: activeSuite.include,
    exclude: [...configDefaults.exclude, ...activeSuite.exclude],
    globalSetup: ['test/medium/globalSetup.ts'],
    ...(reporters ? { reporters } : {}),
  },
});
