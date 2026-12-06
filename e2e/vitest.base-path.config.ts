import { defineConfig } from 'vitest/config';

/**
 * FL-962: Frameleaf under a sub-path behind Caddy and nginx. These run against a stack started with
 * `docker compose -f docker-compose.yml -f docker-compose.base-path.yml up`, never as part of
 * `pnpm test`, whose specs expect the server at the root only.
 */
export default defineConfig({
  test: {
    name: 'e2e:base-path',
    retry: process.env.CI ? 2 : 0,
    include: ['src/specs/base-path/**/*.e2e-spec.ts'],
    testTimeout: 60_000,
    hookTimeout: 60_000,
    pool: 'threads',
    maxWorkers: 1,
    isolate: false,
  },
  resolve: {
    tsconfigPaths: true,
  },
});
