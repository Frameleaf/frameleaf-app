import { DatabaseConnectionParams } from '@frameleaf/sql-tools';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { Request, Response } from 'express';
import { HelmetOptions } from 'helmet';
import { CLS_ID, ClsModuleOptions } from 'nestjs-cls';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { VectorExtension } from 'src/types.js';
import { IWorker, citiesFile } from 'src/constants.js';
import { EnvSchema } from 'src/dtos/env.dto.js';
import {
  DatabaseExtension,
  FrameleafEnvironment,
  FrameleafWorker,
  LogFormat,
  LogLevel,
  RequestHeader,
} from 'src/enum.js';
import { AppReleaseConfig, parseAppReleases, parseHelpLinks } from 'src/utils/app-releases.js';
import { parseBasePath } from 'src/utils/base-path.js';
import { MetricsEnvSchema } from 'src/utils/environment-schema.js';
import { parseWorkerSelection } from 'src/utils/environment-values.js';
import { parseTrustedLanCidrs } from 'src/utils/frameleaf-cloud.js';
import { FRAMELEAF_RELEASES_API, FRAMELEAF_RELEASE_FEED } from 'src/utils/frameleaf-release.js';
import { RecoveryRootConfig, parseRecoveryRoots } from 'src/utils/media-health-roots.js';
import {
  DEFAULT_SHUTDOWN_DEADLINE_SECONDS,
  DEFAULT_SHUTDOWN_GRACE_SECONDS,
  getWorkerDeadlineMs,
} from 'src/utils/shutdown.js';

export interface EnvData {
  host?: string;
  port: number;
  environment: FrameleafEnvironment;
  configFile?: string;
  logLevel?: LogLevel;
  logFormat?: LogFormat;
  logRequests: boolean;
  basePath: string;
  logRetentionDays: number;

  buildMetadata: {
    build?: string;
    buildUrl?: string;
    buildImage?: string;
    buildImageUrl?: string;
    repository?: string;
    repositoryUrl?: string;
    sourceRef?: string;
    sourceCommit?: string;
    sourceUrl?: string;
    thirdPartySourceUrl?: string;
    thirdPartyBugFeatureUrl?: string;
    thirdPartyDocumentationUrl?: string;
    thirdPartySupportUrl?: string;
  };

  cls: {
    config: ClsModuleOptions;
  };

  helmet: {
    config?: HelmetOptions;
  };

  database: {
    config: DatabaseConnectionParams;
    skipMigrations: boolean;
    vectorExtension?: VectorExtension;
  };

  versionCheck: {
    url: string;
    fallbackUrl: string;
  };

  network: {
    trustedProxies: string[];
  };

  resourcePaths: {
    lockFile: string;
    geodata: {
      dateFile: string;
      admin1: string;
      admin2: string;
      cities500: string;
      naturalEarthCountriesPath: string;
      countries: string;
      landmarks: string;
      landmarkIcons: string;
    };
    web: {
      root: string;
      indexHtml: string;
    };
    corePlugin: string;
  };

  setup: {
    allow: boolean;
  };

  metrics: { enabled: boolean; port: number; token?: string };

  storage: {
    ignoreMountCheckErrors: boolean;
    mediaLocation?: string;
    importRoots: string[];
    importsHostPath?: string | null;
    recoveryRoots?: RecoveryRootConfig[];
  };

  workers: FrameleafWorker[];

  shutdown: {
    graceMs: number;
    deadlineMs: number;
    workerDeadlineMs: number;
  };

  plugins: {
    external: {
      allow: boolean;
      installFolder?: string;
    };
  };

  appReleases: AppReleaseConfig;

  studioWorker: {
    enabled: boolean;
    trustDir: string;
  };

  frameleafCloud: {
    url: string | null;
    pushUrl: string | null;
    identityDir: string | null;
    linkToken: string | null;
    /** `publishedPort`: the host port home devices reach `port` on, when the container publishes it on another. */
    edge: {
      port: number;
      publishedPort?: number;
      bind: string;
      secret: string | null;
      acmeDirectoryUrl: string | null;
    };
    localUrl: string | null;
    trustedLanCidrs: string[];
    licenseExtraJwksFile: string | null;
    pushRequiresPlan?: boolean;
  };

  noColor: boolean;
  nodeVersion?: string;
}

const FALSY_FLAG = /^(?:false|0|no|off)$/i;
const TRUTHY_FLAG = /^(?:true|1|yes|on)$/i;

const hostPort = (value: string | undefined): number | undefined => {
  const port = /^\d+$/.test(value?.trim() ?? '') ? Number(value) : 0;
  return port >= 1 && port <= 65_535 ? port : undefined;
};

const loadHelmetOptions = (setting: 'true' | 'false' | string | undefined): HelmetOptions | undefined => {
  if (setting === 'false') {
    return undefined;
  }

  const targetPath = !setting || setting === 'true' ? join(import.meta.dirname, '..', '..', 'helmet.json') : setting;

  try {
    return JSON.parse(readFileSync(targetPath).toString()) as HelmetOptions;
  } catch (error) {
    throw new Error(`Failed to read helmet file: ${targetPath}`, { cause: error });
  }
};

const resolveLogRetentionDays = (rawValue: string | undefined): number => {
  const parsed = rawValue?.trim() ? Number(rawValue) : 7;
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 30) {
    throw new Error('FRAMELEAF_LOG_RETENTION_DAYS must be an integer between 1 and 30');
  }
  return parsed;
};

const stripTrailingSlashes = (value: string): string => value.replace(/\/+$/, '');

const RETIRED_ENV_PREFIX = String.fromCodePoint(73, 77, 77, 73, 67, 72, 95);

const assertNoRetiredEnvVars = (env: NodeJS.ProcessEnv): void => {
  const retired = Object.keys(env)
    .filter((key) => key.startsWith(RETIRED_ENV_PREFIX) && env[key] !== undefined && env[key] !== '')
    .sort();
  if (retired.length > 0) {
    const replacements = retired.map((key) => `${key} -> FRAMELEAF_${key.slice(RETIRED_ENV_PREFIX.length)}`).join(', ');
    throw new Error(
      `Retired environment variable(s) are no longer supported in Frameleaf 1.4.0: ${replacements}. Rename them to their FRAMELEAF_* equivalents before starting.`,
    );
  }
};

const buildEnvSnapshot = (): EnvData => {
  assertNoRetiredEnvVars(process.env);
  const parsedEnv = EnvSchema.safeParse(process.env);
  if (!parsedEnv.success) {
    const lines = ['Invalid environment variables: '];
    for (const issue of parsedEnv.error.issues) {
      lines.push(`  - [${issue.path.join('.')}] ${issue.message}`);
    }
    throw new Error(lines.join('\n'));
  }

  const parsedMetrics = MetricsEnvSchema.safeParse(process.env);
  if (!parsedMetrics.success) {
    const invalidFields = parsedMetrics.error.issues.map(({ path }) => path.join('.')).join(', ');
    throw new Error(`Invalid metrics environment variables: ${invalidFields}`);
  }

  const values = parsedEnv.data;
  const metrics = parsedMetrics.data;
  const helpLinks = parseHelpLinks(values);
  const workers = parseWorkerSelection(values);

  const environment = values.FRAMELEAF_ENV || FrameleafEnvironment.Production;
  const buildDataRoot = values.FRAMELEAF_BUILD_DATA || '/build';
  const geodataRoot = join(buildDataRoot, 'geodata');
  const webRoot = join(buildDataRoot, 'www');

  const dbConnection: DatabaseConnectionParams = values.DB_URL
    ? { connectionType: 'url', url: values.DB_URL }
    : {
        connectionType: 'parts',
        host: values.DB_HOSTNAME || 'database',
        port: values.DB_PORT || 5432,
        username: values.DB_USERNAME || 'postgres',
        password: values.DB_PASSWORD || 'postgres',
        database: values.DB_DATABASE_NAME || 'frameleaf',
        ssl: values.DB_SSL_MODE || undefined,
      };

  const graceMs = (values.FRAMELEAF_SHUTDOWN_GRACE_SECONDS ?? DEFAULT_SHUTDOWN_GRACE_SECONDS) * 1000;
  const deadlineMs = (values.FRAMELEAF_SHUTDOWN_DEADLINE_SECONDS ?? DEFAULT_SHUTDOWN_DEADLINE_SECONDS) * 1000;

  return {
    host: values.FRAMELEAF_HOST,
    port: values.FRAMELEAF_PORT || 2283,
    environment,
    configFile: values.FRAMELEAF_CONFIG_FILE,
    logLevel: values.FRAMELEAF_LOG_LEVEL,
    logFormat: values.FRAMELEAF_LOG_FORMAT || LogFormat.Console,
    logRetentionDays: resolveLogRetentionDays(process.env.FRAMELEAF_LOG_RETENTION_DAYS),
    logRequests: !FALSY_FLAG.test(process.env.FRAMELEAF_LOG_REQUESTS?.trim() ?? ''),
    basePath: parseBasePath(process.env.FRAMELEAF_BASE_PATH),

    shutdown: {
      graceMs,
      deadlineMs,
      workerDeadlineMs: getWorkerDeadlineMs(graceMs, deadlineMs),
    },

    buildMetadata: {
      build: values.FRAMELEAF_BUILD,
      buildUrl: values.FRAMELEAF_BUILD_URL,
      buildImage: values.FRAMELEAF_BUILD_IMAGE,
      buildImageUrl: values.FRAMELEAF_BUILD_IMAGE_URL,
      repository: values.FRAMELEAF_REPOSITORY,
      repositoryUrl: values.FRAMELEAF_REPOSITORY_URL,
      sourceRef: values.FRAMELEAF_SOURCE_REF,
      sourceCommit: values.FRAMELEAF_SOURCE_COMMIT,
      sourceUrl: values.FRAMELEAF_SOURCE_COMMIT_URL,
      thirdPartySourceUrl: helpLinks.sourceUrl,
      thirdPartyBugFeatureUrl: helpLinks.bugFeatureUrl,
      thirdPartyDocumentationUrl: helpLinks.documentationUrl,
      thirdPartySupportUrl: helpLinks.supportUrl,
    },

    cls: {
      config: {
        middleware: {
          mount: true,
          generateId: true,
          setup: (cls, req: Request, res: Response) => {
            const correlationId = req.header(RequestHeader.CorrelationId) || cls.get(CLS_ID);
            cls.set(CLS_ID, correlationId);
            res.header(RequestHeader.CorrelationId, correlationId);
          },
        },
      },
    },

    database: {
      config: dbConnection,
      skipMigrations: values.DB_SKIP_MIGRATIONS ?? false,
      vectorExtension: DatabaseExtension.Vector,
    },

    helmet: {
      config: loadHelmetOptions(values.FRAMELEAF_HELMET_FILE),
    },

    versionCheck: {
      url: FRAMELEAF_RELEASE_FEED,
      fallbackUrl: FRAMELEAF_RELEASES_API,
    },

    network: {
      trustedProxies: values.FRAMELEAF_TRUSTED_PROXIES ?? ['linklocal', 'uniquelocal'],
    },

    resourcePaths: {
      lockFile: join(buildDataRoot, 'build-lock.json'),
      geodata: {
        dateFile: join(geodataRoot, 'geodata-date.txt'),
        admin1: join(geodataRoot, 'admin1CodesASCII.txt'),
        admin2: join(geodataRoot, 'admin2Codes.txt'),
        cities500: join(geodataRoot, citiesFile),
        naturalEarthCountriesPath: join(geodataRoot, 'ne_10m_admin_0_countries.geojson'),
        countries: join(geodataRoot, 'countryInfo.txt'),
        landmarks: join(geodataRoot, 'landmarks.ndjson.gz'),
        landmarkIcons: join(geodataRoot, 'landmark-icons'),
      },
      web: {
        root: webRoot,
        indexHtml: join(webRoot, 'index.html'),
      },
      corePlugin: join(buildDataRoot, 'plugins', 'frameleaf-plugin-core'),
    },

    setup: {
      allow: values.FRAMELEAF_ALLOW_SETUP ?? true,
    },

    appReleases: parseAppReleases(values),

    studioWorker: {
      enabled: values.FRAMELEAF_STUDIO_WORKER ?? true,
      trustDir: values.FRAMELEAF_STUDIO_WORKER_TRUST_DIR ?? '/run/frameleaf/studio-worker',
    },

    frameleafCloud: {
      url: stripTrailingSlashes(values.FRAMELEAF_CLOUD_URL),
      pushUrl: values.FRAMELEAF_PUSH_URL ? stripTrailingSlashes(values.FRAMELEAF_PUSH_URL) : null,
      identityDir: values.FRAMELEAF_IDENTITY_DIR ?? null,
      linkToken: values.FRAMELEAF_LINK_TOKEN ?? null,
      edge: {
        port: values.FRAMELEAF_EDGE_PORT ?? 2443,
        // the Compose files' own variable (Manager passes it too); "off" or an address:port form is not a port
        publishedPort: hostPort(process.env.FRAMELEAF_HOST_HTTPS_PORT),
        bind: values.FRAMELEAF_EDGE_BIND ?? '0.0.0.0',
        secret: values.FRAMELEAF_EDGE_SECRET ?? null,
        acmeDirectoryUrl: values.FRAMELEAF_ACME_DIRECTORY_URL ?? null,
      },
      localUrl: values.FRAMELEAF_LOCAL_URL ? new URL(values.FRAMELEAF_LOCAL_URL).origin : null,
      trustedLanCidrs: parseTrustedLanCidrs(values.FRAMELEAF_TRUSTED_LAN_CIDRS),
      licenseExtraJwksFile: values.FRAMELEAF_LICENSE_EXTRA_JWKS_FILE?.trim() || null,
      pushRequiresPlan: TRUTHY_FLAG.test(process.env.FRAMELEAF_CLOUD_PUSH_REQUIRES_PLAN?.trim() ?? ''),
    },

    storage: {
      ignoreMountCheckErrors: Boolean(values.FRAMELEAF_IGNORE_MOUNT_CHECK_ERRORS),
      mediaLocation: values.FRAMELEAF_MEDIA_LOCATION,
      importRoots: values.FRAMELEAF_IMPORT_ROOTS,
      importsHostPath: process.env.FRAMELEAF_IMPORTS_HOST_PATH?.trim() || null,
      recoveryRoots: parseRecoveryRoots(values.FRAMELEAF_RECOVERY_ROOTS),
    },

    metrics: {
      enabled: metrics.FRAMELEAF_METRICS_ENABLED ?? false,
      port: metrics.FRAMELEAF_METRICS_PORT ?? 8081,
      token: metrics.FRAMELEAF_METRICS_TOKEN,
    },

    workers,

    plugins: {
      external: {
        allow: values.FRAMELEAF_ALLOW_EXTERNAL_PLUGINS ?? false,
        installFolder: values.FRAMELEAF_PLUGINS_INSTALL_FOLDER,
      },
    },

    noColor: Boolean(values.NO_COLOR),
  };
};

let cachedEnvData: EnvData | undefined;

@Injectable()
export class ConfigRepository {
  constructor(@Inject(IWorker) @Optional() private worker?: FrameleafWorker) {}

  getEnv(): EnvData {
    cachedEnvData ??= buildEnvSnapshot();
    return cachedEnvData;
  }

  isDev(): boolean {
    return this.getEnv().environment === FrameleafEnvironment.Development;
  }

  isProduction(): boolean {
    return this.getEnv().environment === FrameleafEnvironment.Production;
  }

  getWorker(): FrameleafWorker | undefined {
    return this.worker;
  }
}

export const clearEnvCache = () => (cachedEnvData = undefined);
