import { NestExpressApplication } from '@nestjs/platform-express';
import { configureExpress } from 'src/app.common.js';
import { MaintenanceWorkerService } from 'src/maintenance/maintenance-worker.service.js';
import { AppRepository } from 'src/repositories/app.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { ApiService } from 'src/services/api.service.js';
import { DatabaseService } from 'src/services/database.service.js';
import { useSwagger } from 'src/utils/misc.js';
import { bootstrap } from 'src/workers/microservices.js';

const fixture = vi.hoisted(() => ({
  create: vi.fn(),
}));

vi.mock('@nestjs/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@nestjs/core')>()),
  NestFactory: { create: fixture.create },
}));
vi.mock('node:worker_threads', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:worker_threads')>()),
  isMainThread: true,
}));
vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
  existsSync: () => false,
}));
vi.mock('src/app.module.js', () => ({ MicroservicesModule: class {} }));
vi.mock('src/middleware/websocket.adapter.js', () => ({ WebSocketAdapter: class {} }));
vi.mock('src/utils/misc.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('src/utils/misc.js')>()),
  useSwagger: vi.fn(),
}));
vi.mock('src/utils/private-log-runtime.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('src/utils/private-log-runtime.js')>()),
  startPrivateLogs: vi.fn(),
  stopPrivateLogs: vi.fn(),
}));
vi.mock('src/utils/shutdown.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('src/utils/shutdown.js')>()),
  onStopRequest: vi.fn(),
}));

const setup = () => {
  const initialize = vi.fn<DatabaseService['initialize']>();
  const logger = { setContext: vi.fn(), log: vi.fn(), debug: vi.fn() };
  const providers = new Map<unknown, unknown>([
    [DatabaseService, { initialize }],
    [LoggingRepository, logger],
    [AppRepository, { setCloseFn: vi.fn(), stop: vi.fn(), isStopping: false }],
    [JobRepository, { stopWorkers: vi.fn() }],
    [ApiService, { ssr: vi.fn() }],
    [MaintenanceWorkerService, { ssr: vi.fn() }],
    [
      ConfigRepository,
      {
        isDev: () => false,
        getEnv: () => ({
          environment: 'testing',
          port: 0,
          helmet: {},
          storage: {},
          logRetentionDays: 7,
          resourcePaths: { web: { root: '/unused-web-root' } },
          network: { trustedProxies: [] },
          frameleafCloud: { edge: { secret: '' } },
        }),
      },
    ],
  ]);
  const get = vi.fn((token: unknown) => {
    if (!providers.has(token)) throw new Error('Unexpected startup provider');
    return providers.get(token);
  });
  const useWebSocketAdapter = vi.fn();
  const listen = vi.fn().mockResolvedValue({});
  const app = {
    get,
    resolve: (token: unknown) => Promise.resolve(get(token)),
    useLogger: vi.fn(),
    set: vi.fn(),
    use: vi.fn(),
    setGlobalPrefix: vi.fn(),
    enableCors: vi.fn(),
    useWebSocketAdapter,
    listen,
    getUrl: vi.fn().mockResolvedValue('http://localhost'),
  } as unknown as NestExpressApplication;
  fixture.create.mockResolvedValue(app);
  return { app, initialize, providers, useWebSocketAdapter, listen };
};

describe('PostgreSQL readiness before gateway startup', () => {
  const starters = [
    { worker: 'API', start: (app: NestExpressApplication) => configureExpress(app, { ssr: ApiService }) },
    { worker: 'microservices', start: (_app: NestExpressApplication) => bootstrap() },
  ];

  it.each(starters)('keeps $worker gateways detached until database readiness resolves', async ({ start }) => {
    const { app, initialize, useWebSocketAdapter, listen } = setup();
    const entered = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<void>();
    initialize.mockImplementation(() => {
      entered.resolve();
      return ready.promise;
    });
    const starting = start(app);
    await Promise.race([entered.promise, starting]);
    expect(initialize).toHaveBeenCalledExactlyOnceWith();
    expect(useWebSocketAdapter).not.toHaveBeenCalled();
    expect(listen).not.toHaveBeenCalled();
    ready.resolve();
    await starting;
    expect(initialize).toHaveBeenCalledExactlyOnceWith();
    expect(useWebSocketAdapter).toHaveBeenCalledOnce();
    expect(listen).toHaveBeenCalledOnce();
    expect(useWebSocketAdapter.mock.invocationCallOrder[0]).toBeLessThan(listen.mock.invocationCallOrder[0]);
  });

  it.each(starters)('refuses $worker startup when the import activation gate rejects', async ({ start }) => {
    const { app, initialize, useWebSocketAdapter, listen } = setup();
    initialize.mockRejectedValue(new Error('Import must be activated before startup'));
    await expect(start(app)).rejects.toThrow('Import must be activated before startup');
    expect(initialize).toHaveBeenCalledExactlyOnceWith();
    expect(useWebSocketAdapter).not.toHaveBeenCalled();
    expect(listen).not.toHaveBeenCalled();
  });

  it('keeps maintenance startup available without the normal database gate', async () => {
    const { app, providers, initialize, useWebSocketAdapter, listen } = setup();
    providers.delete(DatabaseService);
    await configureExpress(app, { ssr: MaintenanceWorkerService });
    expect(initialize).not.toHaveBeenCalled();
    expect(useWebSocketAdapter).toHaveBeenCalledOnce();
    expect(listen).toHaveBeenCalledOnce();
  });
});

describe('OpenAPI specification at startup', () => {
  it.each([ApiService, MaintenanceWorkerService])(
    'serves the specification without writing the tracked file in development (%o)',
    async (ssr) => {
      const { app, providers } = setup();
      const configRepository = providers.get(ConfigRepository) as { isDev: () => boolean };
      configRepository.isDev = () => true;
      vi.mocked(useSwagger).mockClear();
      await configureExpress(app, { ssr });
      expect(useSwagger).toHaveBeenCalledExactlyOnceWith(app, { write: false });
    },
  );

  it('skips Swagger setup outside development unless FRAMELEAF_ENABLE_SWAGGER=true', async () => {
    const previous = process.env.FRAMELEAF_ENABLE_SWAGGER;
    delete process.env.FRAMELEAF_ENABLE_SWAGGER;
    try {
      const { app } = setup();
      vi.mocked(useSwagger).mockClear();
      await configureExpress(app, { ssr: ApiService });
      expect(useSwagger).not.toHaveBeenCalled();

      process.env.FRAMELEAF_ENABLE_SWAGGER = 'true';
      await configureExpress(app, { ssr: ApiService });
      expect(useSwagger).toHaveBeenCalledExactlyOnceWith(app, { write: false });
    } finally {
      if (previous === undefined) {
        delete process.env.FRAMELEAF_ENABLE_SWAGGER;
      } else {
        process.env.FRAMELEAF_ENABLE_SWAGGER = previous;
      }
    }
  });
});

describe('microservices stopped during startup', () => {
  const destroyed = new Error('driver has already been destroyed');

  it('ends startup quietly when a restart closed the app while AppBootstrap work was running', async () => {
    const { providers, listen } = setup();
    const appRepository = providers.get(AppRepository) as { isStopping: boolean };
    listen.mockImplementation(() => {
      // maintenance began mid-startup: the restart closed the app, then a bootstrap handler hit the database
      appRepository.isStopping = true;
      return Promise.reject(destroyed);
    });

    await expect(bootstrap()).resolves.toBeUndefined();
    const logger = providers.get(LoggingRepository) as { log: ReturnType<typeof vi.fn> };
    expect(logger.log).toHaveBeenCalledWith(`Stopped during startup: ${destroyed}`);
    expect(logger.log).not.toHaveBeenCalledWith(expect.stringContaining('Microservices is running'));
  });

  it('still fails startup when nothing asked the worker to stop', async () => {
    const { listen } = setup();
    listen.mockRejectedValue(destroyed);

    await expect(bootstrap()).rejects.toThrow(destroyed);
  });
});
