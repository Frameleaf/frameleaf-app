import { NestExpressApplication } from '@nestjs/platform-express';
import { json, urlencoded } from 'body-parser';
import compression from 'compression';
import cookieParser from 'cookie-parser';
import helmetMiddleware from 'helmet';
import { existsSync } from 'node:fs';
import sirv from 'sirv';
import type { RequestHandler } from 'express';
import { FRAMELEAF_SERVER_START, excludePaths, excludeRoutePatterns, serverVersion } from 'src/constants.js';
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

const HTTP_REQUEST_TIMEOUT_MS = 24 * 60 * 60 * 1000;
const MCP_ROUTE_PATTERN = /^\/api\/mcp(?:\/assistant)?\/?$/i;
const STRIPE_WEBHOOK_PATH = '/api/photography/payments/stripe';
const IMMUTABLE_WEB_PREFIX = '/_app/immutable';
const IMMUTABLE_CACHE_CONTROL = 'public,max-age=31536000,immutable';

export interface ConfigureExpressOptions {
  ssr: typeof ApiService | typeof MaintenanceWorkerService;
}

const redirectBareBasePath: RequestHandler = (req, res, next) => {
  if (!isBareBasePath(req)) {
    next();
    return;
  }

  const queryStart = req.url.indexOf('?');
  const suffix = queryStart === -1 ? '' : req.url.slice(queryStart);
  res.redirect(308, `${requestBasePath(req)}/${suffix}`);
};

const enforceMcpJsonContentType: RequestHandler = (req, res, next) => {
  if (req.method === 'POST' && !req.is('application/json')) {
    res.sendStatus(415);
    return;
  }
  next();
};

function installBodyParsers(app: NestExpressApplication): void {
  app.use(MCP_ROUTE_PATTERN, enforceMcpJsonContentType, json({ limit: '32kb' }));
  app.use(STUDIO_DOCUMENT_ROUTES, json({ limit: STUDIO_DOCUMENT_BODY_MAX_BYTES }));
  app.use(desktopResultSize());
  app.use(
    json({
      limit: '10mb',
      verify: (req, _res, buffer) => {
        if (req.url?.split('?', 1)[0] === STRIPE_WEBHOOK_PATH) {
          (req as typeof req & { rawBody?: Buffer }).rawBody = Buffer.from(buffer);
        }
      },
    }),
  );
  app.use(urlencoded({ limit: '10mb' }));
}

function mountStaticWebBundle(app: NestExpressApplication, webRoot: string): void {
  if (!existsSync(webRoot)) {
    return;
  }

  app.use(
    sirv(webRoot, {
      etag: true,
      gzip: true,
      brotli: true,
      extensions: [],
      setHeaders: (res, pathname) => {
        if (pathname.startsWith(IMMUTABLE_WEB_PREFIX) && res.statusCode === 200) {
          res.setHeader('cache-control', IMMUTABLE_CACHE_CONTROL);
        }
      },
    }),
  );
}

/** Configures the Frameleaf HTTP server middleware pipeline, websockets, static assets, and listener. */
export async function configureExpress(app: NestExpressApplication, { ssr }: ConfigureExpressOptions): Promise<void> {
  const configRepository = app.get(ConfigRepository);
  const env = configRepository.getEnv();
  const isApiServer = ssr === ApiService;

  app.use(privateLogContext);
  if (env.basePath) {
    app.use(redirectBareBasePath);
  }

  const bootstrapLogger = await app.resolve(LoggingRepository);
  bootstrapLogger.setContext('Bootstrap');
  app.useLogger(bootstrapLogger);

  app.set('trust proxy', expressTrustProxy(env.network.trustedProxies));
  app.set('etag', 'strong');

  if (env.helmet.config) {
    app.use(helmetMiddleware(env.helmet.config));
    bootstrapLogger.log('Initialized helmet middleware');
  }

  const requestLogger = await app.resolve(LoggingRepository);
  requestLogger.setContext('Request');
  app.use(requestLogMiddleware(requestLogger, { enabled: env.logRequests }));

  app.use(cookieParser());

  const explicitTrustedProxies = env.network.trustedProxies.filter(
    (proxy) => proxy !== 'linklocal' && proxy !== 'uniquelocal',
  );
  app.use(frameleafViaMiddleware(env.frameleafCloud.edge.secret, explicitTrustedProxies));

  installBodyParsers(app);

  if (configRepository.isDev()) {
    app.enableCors();
  }

  app.setGlobalPrefix('api', { exclude: [...excludePaths, ...excludeRoutePatterns] });

  // Gate API websocket/listener startup on database schema readiness; maintenance remains independently reachable.
  if (isApiServer) {
    await app.get(DatabaseService).initialize();
  }

  startPrivateLogs(isApiServer ? 'api' : 'maintenance', env.logRetentionDays, env.storage.mediaLocation);
  app.useWebSocketAdapter(new WebSocketAdapter(app));

  // Build OpenAPI docs lazily only in dev or when explicitly requested via FRAMELEAF_ENABLE_SWAGGER.
  if (configRepository.isDev() || process.env.FRAMELEAF_ENABLE_SWAGGER === 'true') {
    useSwagger(app, { write: false });
  }

  mountStaticWebBundle(app, env.resourcePaths.web.root);
  app.use(app.get(ssr).ssr(excludePaths));
  app.use(compression());

  const server = await (env.host ? app.listen(env.port, env.host) : app.listen(env.port));
  server.requestTimeout = HTTP_REQUEST_TIMEOUT_MS;
  installBasePath(server, env.basePath);

  const address = await app.getUrl();
  bootstrapLogger.log(`${FRAMELEAF_SERVER_START} on ${address} [v${serverVersion}] [${env.environment}] - ready`);
}
