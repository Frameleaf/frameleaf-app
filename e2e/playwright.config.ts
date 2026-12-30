import { defineConfig, devices, type PlaywrightTestConfig } from '@playwright/test';
import dotenv from 'dotenv';
import { cpus } from 'node:os';
import { resolve } from 'node:path';

dotenv.config({ path: resolve(import.meta.dirname, '.env'), quiet: true });

process.env.PW_EXPERIMENTAL_SERVICE_WORKER_NETWORK_EVENTS = '1';

const parsePort = (raw: string | undefined, fallback: number): number => {
  const parsed = Number(raw ?? fallback);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65_535) {
    throw new Error('PLAYWRIGHT_DB_PORT must be an integer between 1 and 65535');
  }
  return parsed;
};

export const playwrightHost = process.env.PLAYWRIGHT_HOST ?? '127.0.0.1';
export const playwrightDbHost = process.env.PLAYWRIGHT_DB_HOST ?? '127.0.0.1';
export const playwrightDbPort = parsePort(process.env.PLAYWRIGHT_DB_PORT, 5435);
export const playwriteBaseUrl = process.env.PLAYWRIGHT_BASE_URL ?? `http://${playwrightHost}:2285`;
export const playwriteSlowMo = Number.parseInt(process.env.PLAYWRIGHT_SLOW_MO ?? '0');
export const playwrightDisableWebserver = process.env.PLAYWRIGHT_DISABLE_WEBSERVER;

/**
 * FL-2499: the browser tests describe the classic look, so every test browser starts as one where it was chosen.
 * Tests that sign in to a real account get it there too, from `utils.setAuthCookies`.
 */
const classicLook = {
  cookies: [],
  origins: [playwriteBaseUrl, playwriteBaseUrl.replace(playwrightHost, 'localhost')].map((url) => ({
    origin: new URL(url).origin,
    localStorage: [{ name: 'frameleaf-look', value: 'original everyday' }],
  })),
};

const isCi = Boolean(process.env.CI);
const cpuCount = cpus().length;

const resolveUiShardFilter = (shardName: string | undefined) => {
  if (!shardName) {
    return {};
  }
  // Split UI runs into timeline/memory specs (ui-1) and all remaining specs (ui-2).
  const heavySuitesPattern = /[/\\](timeline|memory)[/\\]/;
  if (shardName === 'ui-1') {
    return { testMatch: new RegExp(String.raw`${heavySuitesPattern.source}.*\.e2e-spec\.ts`) };
  }
  if (shardName === 'ui-2') {
    return { testIgnore: heavySuitesPattern };
  }
  throw new Error(`PLAYWRIGHT_UI_SHARD must be ui-1 or ui-2, got ${shardName}`);
};

const buildProjectList = (): NonNullable<PlaywrightTestConfig['projects']> => {
  const desktopChrome = { ...devices['Desktop Chrome'] };
  const studioFirefoxWorkers = isCi ? 2 : Math.max(1, Math.round(cpuCount * 0.5));

  const projects: NonNullable<PlaywrightTestConfig['projects']> = [
    {
      name: 'web',
      testDir: './src/specs/web',
      use: desktopChrome,
      workers: 1,
    },
    {
      name: 'ui',
      testDir: './src/ui/specs',
      use: desktopChrome,
      fullyParallel: true,
      workers: isCi ? 3 : Math.max(1, Math.round(cpuCount * 0.75) - 1),
      ...resolveUiShardFilter(process.env.PLAYWRIGHT_UI_SHARD),
    },
    {
      name: 'maintenance',
      testDir: './src/specs/maintenance/web',
      use: desktopChrome,
      workers: 1,
    },
  ];

  // Opt-in browser lanes only register when explicitly requested so unscoped runs stay unaffected.
  if (process.env.PLAYWRIGHT_IPAD_WEBKIT) {
    projects.push({
      name: 'ui-ipad-webkit',
      testDir: './src/ui/specs',
      testMatch: /.*-touch\.e2e-spec\.ts/,
      use: { ...devices['iPad Pro 11'], serviceWorkers: 'block' as const },
      workers: 1,
    });
  }

  if (process.env.PLAYWRIGHT_STUDIO_FIREFOX) {
    const desktopFirefox = { ...devices['Desktop Firefox'] };
    projects.push(
      {
        name: 'studio-firefox',
        testDir: './src/ui/specs/studio',
        use: desktopFirefox,
        fullyParallel: true,
        workers: studioFirefoxWorkers,
      },
      {
        name: 'studio-firefox-tablet',
        testDir: './src/ui/specs/studio',
        use: { ...desktopFirefox, viewport: { width: 1024, height: 768 } },
        fullyParallel: true,
        workers: studioFirefoxWorkers,
      },
    );
  }

  return projects;
};

const playwrightConfig: PlaywrightTestConfig = {
  testDir: './src/specs/server',
  testMatch: /.*\.e2e-spec\.ts/,
  fullyParallel: false,
  forbidOnly: isCi,
  retries: isCi ? 4 : 0,
  // Hooks share the test budget; database resets on loaded runners need headroom.
  timeout: 60_000,
  workers: isCi ? 4 : Math.round(cpuCount * 0.75),
  reporter: 'html',
  use: {
    baseURL: playwriteBaseUrl,
    storageState: classicLook,
    screenshot: 'only-on-failure',
    trace: 'on-first-retry',
    launchOptions: {
      slowMo: playwriteSlowMo,
    },
  },
  projects: buildProjectList(),
  ...(playwrightDisableWebserver
    ? {}
    : {
        webServer: {
          command: 'docker compose up --build --renew-anon-volumes --force-recreate --remove-orphans',
          url: 'http://127.0.0.1:2285',
          reuseExistingServer: true,
          stdout: 'pipe',
          stderr: 'pipe',
        },
      }),
};

export default defineConfig(playwrightConfig);
