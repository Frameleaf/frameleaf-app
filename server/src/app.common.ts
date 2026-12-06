import { NestExpressApplication } from '@nestjs/platform-express';
import { json, urlencoded } from 'body-parser';
import compression from 'compression';
import cookieParser from 'cookie-parser';
import helmetMiddleware from 'helmet';
import { existsSync } from 'node:fs';
import sirv from 'sirv';
import type { RequestHandler } from 'express';
import { IMMICH_SERVER_START, excludePaths, excludeRoutePatterns, serverVersion } from 'src/constants.js';
import { MaintenanceWorkerService } from 'src/maintenance/maintenance-worker.service.js';
import { desktopResultSize } from 'src/middleware/desktop-result-size.middleware.js';
import { expressTrustProxy, frameleafViaMiddleware } from 'src/middleware/frameleaf-via.middleware.js';
import { requestLogMiddleware } from 'src/middleware/logging.interceptor.js';
import { WebSocketAdapter } from 'src/middleware/websocket.adapter.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { ApiService } from 'src/services/api.service.js';
import { DatabaseService } from 'src/services/database.service.js';
import { installBasePath, isBareBasePath, requestBasePath } from 'src/utils/base-path.js';
import { useSwagger } from 'src/utils/misc.js';
import { privateLogContext, startPrivateLogs } from 'src/utils/private-log-runtime.js';
import { STUDIO_DOCUMENT_BODY_MAX_BYTES, STUDIO_DOCUMENT_ROUTES } from 'src/utils/studio-project.js';

const basePathRedirect: RequestHandler = (req, res, next) => {
  if (!isBareBasePath(req)) {
    next();
    return;
  }
  const query = req.url.indexOf('?');
  res.redirect(308, `${requestBasePath(req)}/${query === -1 ? '' : req.url.slice(query)}`);
};

/** Sets up middleware (request log, cookies, body parsing, web assets) and starts listening, then logs the ready line. */
export async function configureExpress(
  app: NestExpressApplication,
  {
    ssr,
  }: {
    /**
     * Service to use for server-side rendering
     */
    ssr: typeof ApiService | typeof MaintenanceWorkerService;
  },
) {
  const configRepository = app.get(ConfigRepository);
  const {
    environment,
    host,
    port,
    helmet,
    resourcePaths,
    network,
    frameleafCloud,
    logRequests,
    logRetentionDays,
    storage,
    basePath,
  } = configRepository.getEnv();

  app.use(privateLogContext);
  // FL-962: `/photos` without its slash would resolve the app's relative addresses one level too high
  if (basePath) {
    app.use(basePathRedirect);
  }

  const logger = await app.resolve(LoggingRepository);
  logger.setContext('Bootstrap');
  app.useLogger(logger);

  app.set('trust proxy', expressTrustProxy(network.trustedProxies));
  app.set('etag', 'strong');

  if (helmet.config) {
    app.use(helmetMiddleware(helmet.config));
    logger.log('Initialized helmet middleware');
  }

  const requestLogger = await app.resolve(LoggingRepository);
  requestLogger.setContext('Request');
  app.use(requestLogMiddleware(requestLogger, { enabled: logRequests }));

  app.use(cookieParser());
  // FL-161: record how the request arrived (vouched for by the edge worker's per-boot secret) and
  // drop every client-supplied `X-Frameleaf-*` claim before anything else reads the request.
  app.use(
    frameleafViaMiddleware(
      frameleafCloud.edge.secret,
      network.trustedProxies.filter((proxy) => proxy !== 'linklocal' && proxy !== 'uniquelocal'),
    ),
  );
  const requireMcpJson: RequestHandler = (req, res, next) => {
    if (req.method === 'POST' && !req.is('application/json')) {
      res.sendStatus(415);
      return;
    }
    next();
  };
  app.use(/^\/api\/mcp(?:\/assistant)?\/?$/i, requireMcpJson, json({ limit: '32kb' }));
  // FL-1558: a Studio document save may be up to the graph limit, above the general body limit.
  app.use(STUDIO_DOCUMENT_ROUTES, json({ limit: STUDIO_DOCUMENT_BODY_MAX_BYTES }));
  // A desktop result over its cap gets its own named refusal, ahead of validation and the request proof.
  app.use(desktopResultSize());
  app.use(
    json({
      limit: '10mb',
      verify: (req, _res, buffer) => {
        if (req.url?.split('?', 1)[0] === '/api/photography/payments/stripe') {
          (req as typeof req & { rawBody?: Buffer }).rawBody = Buffer.from(buffer);
        }
      },
    }),
  );
  app.use(urlencoded({ limit: '10mb' }));

  if (configRepository.isDev()) {
    app.enableCors();
  }

  app.setGlobalPrefix('api', { exclude: [...excludePaths, ...excludeRoutePatterns] });
  // Nest initializes gateways before AppBootstrap; their PostgreSQL transport needs the schema first.
  // Maintenance deliberately remains available without the normal database/import activation gate.
  if (ssr === ApiService) {
    await app.get(DatabaseService).initialize();
  }
  startPrivateLogs(ssr === ApiService ? 'api' : 'maintenance', logRetentionDays, storage.mediaLocation);
  app.useWebSocketAdapter(new WebSocketAdapter(app));

  // Serve the live specification only. The tracked open-api/immich-openapi-specs.json is regenerated
  // explicitly with `node ./dist/bin/sync-open-api.js` (mise //server:sync-open-api), never at start-up.
  useSwagger(app, { write: false });

  if (existsSync(resourcePaths.web.root)) {
    // copied from https://github.com/sveltejs/kit/blob/679b5989fe62e3964b9a73b712d7b41831aa1f07/packages/adapter-node/src/handler.js#L46
    // provides serving of precompressed assets and caching of immutable assets
    app.use(
      sirv(resourcePaths.web.root, {
        etag: true,
        gzip: true,
        brotli: true,
        extensions: [],
        setHeaders: (res, pathname) => {
          if (pathname.startsWith(`/_app/immutable`) && res.statusCode === 200) {
            res.setHeader('cache-control', 'public,max-age=31536000,immutable');
          }
        },
      }),
    );
  }

  app.use(app.get(ssr).ssr(excludePaths));
  app.use(compression());

  const server = await (host ? app.listen(port, host) : app.listen(port));
  server.requestTimeout = 24 * 60 * 60 * 1000;
  // FL-962: after listen, so the base path comes off ahead of the websocket server's own listeners too
  installBasePath(server, basePath);

  logger.log(`${IMMICH_SERVER_START} on ${await app.getUrl()} [v${serverVersion}] [${environment}] - ready`);
}
