import { type Mocked, vi } from 'vitest';
import type { ConfigRepository, EnvData } from 'src/repositories/config.repository.js';
import type { RepositoryInterface } from 'src/types.js';
import { DatabaseExtension, FrameleafEnvironment, FrameleafWorker, LogFormat } from 'src/enum.js';

const DEFAULT_DATABASE_ENV: EnvData['database'] = {
  config: {
    connectionType: 'parts',
    database: 'frameleaf',
    host: 'database',
    port: 5432,
    username: 'postgres',
    password: 'postgres',
  },
  skipMigrations: false,
  vectorExtension: DatabaseExtension.Vector,
};

const DEFAULT_RESOURCE_PATHS: EnvData['resourcePaths'] = {
  lockFile: 'build-lock.json',
  geodata: {
    dateFile: '/build/geodata/geodata-date.txt',
    admin1: '/build/geodata/admin1CodesASCII.txt',
    admin2: '/build/geodata/admin2Codes.txt',
    cities500: '/build/geodata/cities500.txt',
    naturalEarthCountriesPath: 'build/ne_10m_admin_0_countries.geojson',
    countries: '/build/geodata/countryInfo.txt',
    landmarks: 'build/landmarks.ndjson.gz',
    landmarkIcons: 'build/landmark-icons',
  },
  web: {
    root: '/build/www',
    indexHtml: '/build/www/index.html',
  },
  corePlugin: '/build/plugins/frameleaf-plugin-core',
};

const DEFAULT_CLOUD_ENV: EnvData['frameleafCloud'] = {
  url: null,
  pushUrl: null,
  identityDir: null,
  linkToken: null,
  edge: {
    port: 2443,
    bind: '0.0.0.0',
    secret: null,
    acmeDirectoryUrl: null,
  },
  localUrl: null,
  trustedLanCidrs: [],
  licenseExtraJwksFile: null,
};

export const envData: EnvData = {
  port: 2283,
  basePath: '',
  environment: FrameleafEnvironment.Production,
  workers: [FrameleafWorker.Api, FrameleafWorker.Microservices],
  shutdown: { graceMs: 5000, deadlineMs: 9000, workerDeadlineMs: 8000 },
  logFormat: LogFormat.Console,
  logRequests: true,
  logRetentionDays: 7,
  noColor: false,
  buildMetadata: {},
  cls: { config: {} },
  helmet: { config: {} },
  network: { trustedProxies: [] },
  database: DEFAULT_DATABASE_ENV,
  resourcePaths: DEFAULT_RESOURCE_PATHS,
  setup: { allow: true },
  storage: { ignoreMountCheckErrors: false, importRoots: [] },
  metrics: { enabled: false, port: 8081 },
  versionCheck: {
    url: 'https://api.frameleaf.cloud/v1/releases/latest',
    fallbackUrl: 'https://api.github.com/repos/Frameleaf/frameleaf-app/releases',
  },
  plugins: {
    external: {
      allow: true,
      installFolder: '/app/data/plugins',
    },
  },
  appReleases: {
    iosUrl: 'https://apps.apple.com/app/id000',
    androidStoreUrl: 'https://play.example/app',
  },
  studioWorker: {
    enabled: true,
    trustDir: '/run/frameleaf/studio-worker',
  },
  frameleafCloud: DEFAULT_CLOUD_ENV,
};

export function mockEnvData(overrides: Partial<EnvData>): EnvData {
  return { ...envData, ...overrides };
}

export function newConfigRepositoryMock(): Mocked<RepositoryInterface<ConfigRepository>> {
  return {
    getEnv: vi.fn().mockReturnValue(mockEnvData({})),
    getWorker: vi.fn().mockReturnValue(FrameleafWorker.Api),
    isDev: vi.fn().mockReturnValue(false),
    isProduction: vi.fn().mockReturnValue(true),
  };
}
