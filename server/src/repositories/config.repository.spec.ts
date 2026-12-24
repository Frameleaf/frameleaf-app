import { beforeEach, describe, expect, it } from 'vitest';
import { ConfigRepository as ConfigRepo, clearEnvCache as resetEnvCache } from 'src/repositories/config.repository.js';
import { EnvSchema as EnvironmentSchema } from 'src/utils/environment-schema.js';

const EXTRA_FRAMELEAF_VARS = [
  'FRAMELEAF_LOG_REQUESTS',
  'FRAMELEAF_LOG_RETENTION_DAYS',
  'FRAMELEAF_BASE_PATH',
  'FRAMELEAF_CLOUD_PUSH_REQUIRES_PLAN',
  'FRAMELEAF_HOST_HTTPS_PORT',
  'FRAMELEAF_IMPORTS_HOST_PATH',
  'FRAMELEAF_METRICS_ENABLED',
  'FRAMELEAF_METRICS_PORT',
  'FRAMELEAF_METRICS_TOKEN',
] as const;

const readEnv = (overrides?: Record<string, string>) => {
  if (overrides) {
    Object.assign(process.env, overrides);
  }
  resetEnvCache();
  return new ConfigRepo().getEnv();
};

const purgeEnv = () => {
  for (const key of [...Object.keys(EnvironmentSchema.shape), ...EXTRA_FRAMELEAF_VARS]) {
    delete process.env[key];
  }
};

describe('ConfigRepository.getEnv', () => {
  beforeEach(purgeEnv);

  it('populates default runtime settings when no environment variables are set', () => {
    const parsed = readEnv();
    expect({
      host: parsed.host,
      port: parsed.port,
      environment: parsed.environment,
      configFile: parsed.configFile,
      logLevel: parsed.logLevel,
    }).toEqual({ host: undefined, port: 2283, environment: 'production', configFile: undefined, logLevel: undefined });
    expect(parsed.plugins.external).toEqual({ allow: false });
    expect(parsed.setup).toEqual({ allow: true });
  });

  it('refuses to start with a retired name set, names its replacement, and ignores an empty one', () => {
    const retired = `${'immich'.toUpperCase()}_LOG_LEVEL`;
    try {
      process.env[retired] = 'debug';
      expect(() => readEnv()).toThrow(`${retired} -> FRAMELEAF_LOG_LEVEL`);
      process.env[retired] = '';
      expect(readEnv().logLevel).toBeUndefined();
    } finally {
      delete process.env[retired];
    }
  });

  it('enables request logging by default and disables it on falsy FRAMELEAF_LOG_REQUESTS values', () => {
    expect(readEnv().logRequests).toBe(true);
    for (const falsy of ['false', 'FALSE', '0', 'no', ' off ']) {
      expect(readEnv({ FRAMELEAF_LOG_REQUESTS: falsy }).logRequests).toBe(false);
    }
    expect(readEnv({ FRAMELEAF_LOG_REQUESTS: 'true' }).logRequests).toBe(true);
  });

  describe('FRAMELEAF_BASE_PATH (FL-962)', () => {
    it('defaults to an empty root path', () => expect(readEnv().basePath).toBe(''));
    it('trims and accepts a leading-slash sub-path', () =>
      expect(readEnv({ FRAMELEAF_BASE_PATH: ' /frameleaf ' }).basePath).toBe('/frameleaf'));
    it('throws a descriptive error when the path does not begin with a slash', () =>
      expect(() => readEnv({ FRAMELEAF_BASE_PATH: 'photos/' })).toThrow(
        /FRAMELEAF_BASE_PATH "photos\/" is not valid: it must start with a slash/,
      ));
  });

  describe('shutdown timings (FL-291)', () => {
    it('uses default 5s grace, 9s deadline, and 8s worker deadline', () =>
      expect(readEnv().shutdown).toEqual({ graceMs: 5000, deadlineMs: 9000, workerDeadlineMs: 8000 }));

    it('parses custom grace and deadline durations from the environment', () =>
      expect(
        readEnv({ FRAMELEAF_SHUTDOWN_GRACE_SECONDS: '20', FRAMELEAF_SHUTDOWN_DEADLINE_SECONDS: '28' }).shutdown,
      ).toEqual({ graceMs: 20_000, deadlineMs: 28_000, workerDeadlineMs: 27_000 }));

    it('places the worker deadline midway when grace and deadline are close together', () =>
      expect(
        readEnv({ FRAMELEAF_SHUTDOWN_GRACE_SECONDS: '2', FRAMELEAF_SHUTDOWN_DEADLINE_SECONDS: '2.5' }).shutdown,
      ).toEqual({ graceMs: 2000, deadlineMs: 2500, workerDeadlineMs: 2250 }));

    it.each(['0', '-1', 'soon'])('rejects invalid grace period value %s', (badGrace) =>
      expect(() => readEnv({ FRAMELEAF_SHUTDOWN_GRACE_SECONDS: badGrace })).toThrowError(
        /\[FRAMELEAF_SHUTDOWN_GRACE_SECONDS\]/,
      ),
    );

    it.each(['0', '-3', 'later'])('rejects invalid deadline value %s', (badDeadline) =>
      expect(() => readEnv({ FRAMELEAF_SHUTDOWN_DEADLINE_SECONDS: badDeadline })).toThrowError(
        /\[FRAMELEAF_SHUTDOWN_DEADLINE_SECONDS\]/,
      ),
    );

    it('rejects a grace period that is not strictly less than the deadline', () =>
      expect(() => readEnv({ FRAMELEAF_SHUTDOWN_GRACE_SECONDS: '12' })).toThrowError(
        '[FRAMELEAF_SHUTDOWN_GRACE_SECONDS] Must be less than FRAMELEAF_SHUTDOWN_DEADLINE_SECONDS (9)',
      ));
  });

  describe('FRAMELEAF_MEDIA_LOCATION', () => {
    it('rejects relative paths', () =>
      expect(() => readEnv({ FRAMELEAF_MEDIA_LOCATION: './relative/path' })).toThrowError(
        '[FRAMELEAF_MEDIA_LOCATION] Must be an absolute path',
      ));
  });

  describe('FRAMELEAF_ALLOW_EXTERNAL_PLUGINS', () => {
    it('parses false to disable external plugins', () =>
      expect(readEnv({ FRAMELEAF_ALLOW_EXTERNAL_PLUGINS: 'false' }).plugins.external).toEqual({ allow: false }));
    it('rejects unrecognized values', () =>
      expect(() => readEnv({ FRAMELEAF_ALLOW_EXTERNAL_PLUGINS: 'invalid' })).toThrowError(
        '[FRAMELEAF_ALLOW_EXTERNAL_PLUGINS] Invalid option: expected one of',
      ));
  });

  describe('FRAMELEAF_ALLOW_SETUP', () => {
    it('parses false to disable admin setup', () =>
      expect(readEnv({ FRAMELEAF_ALLOW_SETUP: 'false' }).setup).toEqual({ allow: false }));
    it('rejects unrecognized values', () =>
      expect(() => readEnv({ FRAMELEAF_ALLOW_SETUP: 'invalid' })).toThrowError(
        '[FRAMELEAF_ALLOW_SETUP] Invalid option: expected one of',
      ));
  });

  describe('canonical FRAMELEAF_ configuration', () => {
    it('maps core server, storage, network, worker, and build metadata variables', () => {
      const parsed = readEnv({
        FRAMELEAF_PORT: '3001',
        FRAMELEAF_HOST: '0.0.0.0',
        FRAMELEAF_ENV: 'development',
        FRAMELEAF_LOG_LEVEL: 'debug',
        FRAMELEAF_MEDIA_LOCATION: '/usr/src/app/upload',
        FRAMELEAF_WORKERS_EXCLUDE: 'microservices',
        FRAMELEAF_TRUSTED_PROXIES: '10.0.0.0/8',
        FRAMELEAF_ALLOW_SETUP: 'false',
        FRAMELEAF_IMPORT_ROOTS: '/imports',
        FRAMELEAF_SOURCE_REF: 'v3.2.0',
        FRAMELEAF_SOURCE_COMMIT_URL: 'https://github.com/Frameleaf/frameleaf-app/commit/abc',
      });

      expect(parsed).toMatchObject({
        port: 3001,
        host: '0.0.0.0',
        environment: 'development',
        logLevel: 'debug',
        workers: ['api', 'edge'],
        network: { trustedProxies: ['10.0.0.0/8'] },
        setup: { allow: false },
        storage: { mediaLocation: '/usr/src/app/upload', importRoots: ['/imports'] },
        buildMetadata: {
          sourceRef: 'v3.2.0',
          sourceUrl: 'https://github.com/Frameleaf/frameleaf-app/commit/abc',
        },
      });
    });
  });

  describe('database configuration', () => {
    it('uses standard local Postgres defaults', () => {
      const db = readEnv().database;
      expect(db.skipMigrations).toBe(false);
      expect(db.vectorExtension).toBe('vector');
      expect(db.config).toStrictEqual({
        connectionType: 'parts',
        host: 'database',
        port: 5432,
        database: 'frameleaf',
        username: 'postgres',
        password: 'postgres',
        ssl: undefined,
      });
    });

    it('rejects unsupported DB_SSL_MODE values', () =>
      expect(() => readEnv({ DB_SSL_MODE: 'invalid' })).toThrow(/\[DB_SSL_MODE\] Invalid option: expected one of/));

    it('accepts valid DB_SSL_MODE values', () =>
      expect(readEnv({ DB_SSL_MODE: 'prefer' }).database.config).toMatchObject({ ssl: 'prefer' }));

    it('honors DB_SKIP_MIGRATIONS=true', () =>
      expect(readEnv({ DB_SKIP_MIGRATIONS: 'true' }).database).toMatchObject({ skipMigrations: true }));

    it('switches to URL connection mode when DB_URL is supplied', () => {
      const dsn = 'postgres://postgres1:postgres2@database1:54320/frameleaf';
      expect(readEnv({ DB_URL: dsn }).database.config).toMatchObject({ connectionType: 'url', url: dsn });
    });
  });

  describe('helmet security headers', () => {
    it('enables plain-HTTP-safe built-in headers by default', () => {
      const helmetConfig = readEnv().helmet.config;
      expect(helmetConfig).toMatchObject({ strictTransportSecurity: false, crossOriginResourcePolicy: false });
      expect(helmetConfig?.contentSecurityPolicy).toMatchObject({
        directives: { 'upgrade-insecure-requests': null, 'frame-src': ["'self'"], 'object-src': ["'none'"] },
      });
    });

    it.each(['', 'true'])('uses the built-in helmet config when FRAMELEAF_HELMET_FILE is %j', (flagValue) => {
      const defaults = readEnv().helmet.config;
      expect(readEnv({ FRAMELEAF_HELMET_FILE: flagValue }).helmet.config).toEqual(defaults);
    });

    it('disables helmet headers when FRAMELEAF_HELMET_FILE is false', () =>
      expect(readEnv({ FRAMELEAF_HELMET_FILE: 'false' }).helmet.config).toBeUndefined());
  });

  describe('NO_COLOR handling', () => {
    it('defaults noColor to false', () => expect(readEnv().noColor).toBe(false));
    it.each(['1', 'true'])('enables noColor when NO_COLOR=%s', (flag) =>
      expect(readEnv({ NO_COLOR: flag }).noColor).toBe(true),
    );
  });

  describe('worker selection', () => {
    it('starts api, microservices, and edge workers by default', () =>
      expect(readEnv().workers).toEqual(['api', 'microservices', 'edge']));

    it('allows running edge without api only when explicitly included (FL-165)', () =>
      expect(readEnv({ FRAMELEAF_WORKERS_INCLUDE: 'microservices,edge' }).workers).toEqual(['microservices', 'edge']));

    it('restricts active workers to FRAMELEAF_WORKERS_INCLUDE', () =>
      expect(readEnv({ FRAMELEAF_WORKERS_INCLUDE: 'api' }).workers).toEqual(['api']));

    it('drops edge alongside api when api is excluded from defaults', () =>
      expect(readEnv({ FRAMELEAF_WORKERS_EXCLUDE: 'api' }).workers).toEqual(['microservices']));

    it('subtracts excluded workers from an explicit include list', () =>
      expect(
        readEnv({
          FRAMELEAF_WORKERS_INCLUDE: 'api,microservices,randomservice',
          FRAMELEAF_WORKERS_EXCLUDE: 'randomservice,microservices',
        }).workers,
      ).toEqual(['api']));

    it('trims whitespace around included worker names', () =>
      expect(readEnv({ FRAMELEAF_WORKERS_INCLUDE: 'api, microservices' }).workers).toEqual(['api', 'microservices']));

    it('trims whitespace around excluded worker names', () =>
      expect(readEnv({ FRAMELEAF_WORKERS_EXCLUDE: 'api, microservices' }).workers).toEqual([]));

    it('trims whitespace across combined include and exclude lists', () =>
      expect(
        readEnv({
          FRAMELEAF_WORKERS_INCLUDE: 'api, microservices, randomservice,randomservice2',
          FRAMELEAF_WORKERS_EXCLUDE: 'randomservice,microservices, randomservice2',
        }).workers,
      ).toEqual(['api']));

    it('throws when an unknown worker name remains enabled', () =>
      expect(() => readEnv({ FRAMELEAF_WORKERS_INCLUDE: 'api,microservices,randomservice' })).toThrowError(
        'Invalid worker(s) found: api,microservices,randomservice',
      ));

    it('rejects the supervisor-only first-launch worker in FRAMELEAF_WORKERS_INCLUDE (FL-295)', () =>
      expect(() => readEnv({ FRAMELEAF_WORKERS_INCLUDE: 'api,first-launch' })).toThrowError(
        'Invalid worker(s) found: api,first-launch',
      ));
  });

  describe('network trusted proxies', () => {
    it('defaults to linklocal and uniquelocal proxy ranges', () =>
      expect(readEnv().network).toEqual({ trustedProxies: ['linklocal', 'uniquelocal'] }));

    it('parses comma-separated IPs and CIDRs', () => {
      const proxies = ['10.1.0.0', '10.2.0.0', '169.254.0.0/16'];
      expect(readEnv({ FRAMELEAF_TRUSTED_PROXIES: '10.1.0.0,10.2.0.0, 169.254.0.0/16' }).network).toEqual({
        trustedProxies: proxies,
      });
    });

    it('rejects malformed IP addresses or CIDR ranges', () =>
      expect(() => readEnv({ FRAMELEAF_TRUSTED_PROXIES: '10.1' })).toThrow(
        '[FRAMELEAF_TRUSTED_PROXIES] Must be an ip address or ip address range',
      ));
  });

  describe('versionCheck endpoints (FL-71)', () => {
    it('resolves fixed Frameleaf release service URLs', () =>
      expect(readEnv({ FRAMELEAF_ENV: 'development' }).versionCheck).toEqual({
        url: 'https://api.frameleaf.cloud/v1/releases/latest',
        fallbackUrl: 'https://api.github.com/repos/Frameleaf/frameleaf-app/releases',
      }));
  });

  describe('frameleafCloud settings (FL-154)', () => {
    it('defaults to production Frameleaf Cloud configuration', () =>
      expect(readEnv().frameleafCloud).toEqual({
        url: 'https://api.frameleaf.cloud',
        pushUrl: null,
        identityDir: null,
        linkToken: null,
        edge: { port: 2443, bind: '0.0.0.0', secret: null, acmeDirectoryUrl: null },
        localUrl: null,
        trustedLanCidrs: [],
        licenseExtraJwksFile: null,
        pushRequiresPlan: false,
      }));

    it('reads FRAMELEAF_CLOUD_PUSH_REQUIRES_PLAN boolean switch (FL-926)', () => {
      expect(readEnv().frameleafCloud.pushRequiresPlan).toBe(false);
      expect(readEnv({ FRAMELEAF_CLOUD_PUSH_REQUIRES_PLAN: 'true' }).frameleafCloud.pushRequiresPlan).toBe(true);
    });

    it('parses full Frameleaf Cloud and edge deployment settings', () =>
      expect(
        readEnv({
          FRAMELEAF_CLOUD_URL: 'https://frameleaf.cloud.test/',
          FRAMELEAF_PUSH_URL: 'https://push.frameleaf.cloud.test/',
          FRAMELEAF_IDENTITY_DIR: '/data/identity',
          FRAMELEAF_LINK_TOKEN: 'fll_abcdefgh12345678',
          FRAMELEAF_EDGE_PORT: '8443',
          FRAMELEAF_EDGE_BIND: '192.168.1.10',
          FRAMELEAF_TRUSTED_LAN_CIDRS: '100.64.0.0/10, fd00:1234::/32',
          FRAMELEAF_EDGE_SECRET: 'edge-secret-0123456789',
          FRAMELEAF_LOCAL_URL: 'http://192.168.1.10:2283/photos',
          FRAMELEAF_ACME_DIRECTORY_URL: 'https://acme-staging-v02.api.letsencrypt.org/directory',
          FRAMELEAF_LICENSE_EXTRA_JWKS_FILE: ' /run/secrets/frameleaf-dev-keys.json ',
        }).frameleafCloud,
      ).toEqual({
        url: 'https://frameleaf.cloud.test',
        pushUrl: 'https://push.frameleaf.cloud.test',
        identityDir: '/data/identity',
        linkToken: 'fll_abcdefgh12345678',
        edge: {
          port: 8443,
          bind: '192.168.1.10',
          secret: 'edge-secret-0123456789',
          acmeDirectoryUrl: 'https://acme-staging-v02.api.letsencrypt.org/directory',
        },
        localUrl: 'http://192.168.1.10:2283',
        trustedLanCidrs: ['100.64.0.0/10', 'fd00:1234::/32'],
        licenseExtraJwksFile: '/run/secrets/frameleaf-dev-keys.json',
        pushRequiresPlan: false,
      }));

    it('reads the published HTTPS port, and ignores a value that is not a port', () => {
      expect(readEnv({ FRAMELEAF_HOST_HTTPS_PORT: '8443' }).frameleafCloud.edge).toMatchObject({
        port: 2443,
        publishedPort: 8443,
      });
      for (const value of ['', '0', 'off', '70000', '127.0.0.1:8443']) {
        expect(readEnv({ FRAMELEAF_HOST_HTTPS_PORT: value }).frameleafCloud.edge.publishedPort).toBeUndefined();
      }
    });

    it('normalizes an empty FRAMELEAF_LINK_TOKEN string to null', () =>
      expect(readEnv({ FRAMELEAF_LINK_TOKEN: '' }).frameleafCloud.linkToken).toBeNull());

    it('rejects malformed link tokens, out-of-range edge ports, and invalid LAN CIDRs', () => {
      expect(() => readEnv({ FRAMELEAF_LINK_TOKEN: 'not-a-token' })).toThrow('FRAMELEAF_LINK_TOKEN');
      delete process.env.FRAMELEAF_LINK_TOKEN;

      expect(() => readEnv({ FRAMELEAF_EDGE_PORT: '70000' })).toThrow('FRAMELEAF_EDGE_PORT');
      delete process.env.FRAMELEAF_EDGE_PORT;

      expect(() => readEnv({ FRAMELEAF_TRUSTED_LAN_CIDRS: '10.0.0.0/40' })).toThrow(
        'FRAMELEAF_TRUSTED_LAN_CIDRS has an invalid network: "10.0.0.0/40"',
      );
    });
  });
});
