import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

const SERVER_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

// Generous timeout keeps file-backed unit specs stable on slower self-hosted CI runners.
const UNIT_TEST_TIMEOUT_MS = 15_000;

const COVERAGE_INCLUDE = ['src/cores/**', 'src/services/**', 'src/utils/**', 'src/sql-tools/**'];
const COVERAGE_EXCLUDE = [
  'src/services/*.spec.ts',
  'src/services/api.service.ts',
  'src/services/microservices.service.ts',
  'src/services/index.ts',
];

export default defineConfig({
  plugins: [swc.vite()],
  resolve: {
    tsconfigPaths: true,
  },
  test: {
    name: 'server:unit',
    root: SERVER_ROOT,
    globals: true,
    setupFiles: ['test/setup-unit.ts'],
    testTimeout: UNIT_TEST_TIMEOUT_MS,
    include: ['src/**/*.spec.ts'],
    env: {
      TZ: 'UTC',
    },
    coverage: {
      provider: 'v8',
      include: COVERAGE_INCLUDE,
      exclude: COVERAGE_EXCLUDE,
    },
  },
});
