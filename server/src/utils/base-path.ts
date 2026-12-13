import type { IncomingMessage, Server } from 'node:http';

/**
 * FL-962: serving Frameleaf under a sub-path (`FRAMELEAF_BASE_PATH`, e.g. `/photos`) behind a reverse
 * proxy that passes the path on unchanged (`https://example.com/photos/...`). The server keeps
 * answering at the root as well, so the direct address and the relay are unaffected; a request is
 * "under the base path" only when its address starts with it.
 */

const SEGMENT = /^[A-Za-z0-9._~-]+$/;
/**
 * First segments Frameleaf serves itself at the root, which a base path would shadow: the API, the
 * built app, discovery, static files and every top-level page of the web app (`web/src/routes`). The
 * server keeps answering at the root, so `/photos` as a base path would turn the direct address's
 * `/photos/<id>` into `/<id>`.
 */
export const RESERVED_BASE_PATHS: ReadonlySet<string> = new Set([
  'api',
  '_app',
  '.well-known',
  'studio-engine',
  'custom.css',
  'service-worker.js',
  'manifest.json',
  // web/src/routes and web/src/routes/(user)
  'activity',
  'admin',
  'albums',
  'archive',
  'auth',
  'automations',
  'best-photos',
  'buy',
  'create',
  'develop-batches',
  'documents',
  'explore',
  'favorites',
  'feed',
  'folders',
  'frame',
  'link',
  'locked',
  'maintenance',
  'map',
  'memories',
  'memory',
  'partners',
  'people',
  'pets',
  'photography',
  'photos',
  'places',
  'prints',
  'pro',
  'raw-support',
  'recently-added',
  's',
  'search',
  'share',
  'shared-links',
  'sharing',
  'studio',
  'suppressed',
  'tags',
  'takeout',
  'tidy',
  'trash',
  'user-settings',
  'utilities',
  'wildlife',
  'workflows',
]);

/** `FRAMELEAF_BASE_PATH` as a path (`/photos`), or `''` when unset; a bad value stops the server with the reason. */
export const parseBasePath = (value: string | undefined): string => {
  const text = value?.trim() ?? '';
  if (!text) {
    return '';
  }
  const refuse = (reason: string) =>
    new Error(
      `FRAMELEAF_BASE_PATH ${JSON.stringify(value)} is not valid: ${reason}. Use a path such as /frameleaf: a leading slash and no trailing slash.`,
    );
  if (text === '/') {
    throw refuse('leave it unset to serve Frameleaf at the root of the address');
  }
  if (!text.startsWith('/')) {
    throw refuse('it must start with a slash');
  }
  if (text.endsWith('/')) {
    throw refuse('it must not end with a slash');
  }
  const segments = text.slice(1).split('/');
  for (const segment of segments) {
    if (!segment) {
      throw refuse('it contains an empty part (//)');
    }
    if (segment === '.' || segment === '..') {
      throw refuse('it may not contain . or .. parts');
    }
    if (!SEGMENT.test(segment)) {
      throw refuse('each part may use only letters, digits, hyphens, dots, underscores and tildes');
    }
  }
  if (RESERVED_BASE_PATHS.has(segments[0].toLowerCase())) {
    throw refuse(`/${segments[0]} is an address Frameleaf already uses; choose another, such as /frameleaf`);
  }
  return text;
};

const BASE = Symbol.for('frameleaf.basePath');
const BARE = Symbol.for('frameleaf.basePathBare');

type Marked = IncomingMessage & { [BASE]?: string; [BARE]?: boolean };

/** The base path a request arrived under (`/photos`), or `''` when it came to the root. */
export const requestBasePath = (request: IncomingMessage | undefined): string =>
  (request as Marked | undefined)?.[BASE] ?? '';

/** Whether the request named the base path itself without its trailing slash (`/photos`, `/photos?x`). */
export const isBareBasePath = (request: IncomingMessage): boolean => (request as Marked)[BARE] === true;

/**
 * Takes the base path off a request's address so every route, static file and websocket matches as
 * it does at the root, and remembers it on the request for the responses that must name it again.
 */
export const stripBasePath = (request: IncomingMessage, basePath: string) => {
  const marked = request as Marked;
  const url = request.url;
  if (!basePath || !url || marked[BASE] !== undefined) {
    return;
  }
  if (url === basePath || url.startsWith(`${basePath}?`)) {
    marked[BASE] = basePath;
    marked[BARE] = true;
    request.url = `/${url.slice(basePath.length)}`;
  } else if (url.startsWith(`${basePath}/`)) {
    marked[BASE] = basePath;
    request.url = url.slice(basePath.length);
  }
};

/**
 * Strips the base path ahead of every other listener of the HTTP server: Express, and the websocket
 * server's own `request`/`upgrade` handlers (which attach to the server, not to Express). Call it once
 * the application is listening, so nothing attached later runs first.
 */
export const installBasePath = (server: Server, basePath: string) => {
  if (!basePath) {
    return;
  }
  server.prependListener('request', (request: IncomingMessage) => stripBasePath(request, basePath));
  server.prependListener('upgrade', (request: IncomingMessage) => stripBasePath(request, basePath));
};

/** A server path (`/api/...`, `/auth/login`) as the browser must ask for it on this request. */
export const atRequestBase = (request: IncomingMessage | undefined, path: string) =>
  path.startsWith('/') && !path.startsWith('//') ? `${requestBasePath(request)}${path}` : path;

/**
 * The public address with the base path: a Public server URL that already ends in it is kept,
 * otherwise the base path is added (`https://example.com` -> `https://example.com/photos`).
 */
export const withBasePath = <T extends string | undefined | null>(address: T, basePath: string): T => {
  if (!address || !basePath) {
    return address;
  }
  const trimmed = address.replace(/\/+$/, '');
  try {
    if (new URL(trimmed).pathname.endsWith(basePath)) {
      return trimmed as T;
    }
  } catch {
    return address;
  }
  return `${trimmed}${basePath}` as T;
};

/**
 * The web app's index page as served under the base path: its scripts, styles, icons, service worker
 * and SvelteKit's `base` all point under it. The page itself is built with absolute paths at the root.
 */
export const rebaseIndexHtml = (html: string, basePath: string) => {
  if (!basePath || !html) {
    return html;
  }
  const at = JSON.stringify(basePath).slice(1, -1);
  return (
    html
      // <link href="/favicon.svg">, <script src="/...">, but never protocol-relative `//host`
      .replaceAll(/\b(href|src)="\/(?!\/)/g, (_match, attribute: string) => `${attribute}="${at}/`)
      // the entry imports, the font preload and other built asset paths in inline scripts
      .replaceAll(/(["'`])\/_app\//g, (_match, quote: string) => `${quote}${at}/_app/`)
      // SvelteKit's runtime base path
      .replaceAll(/\bbase:\s*""/g, () => `base: "${at}"`)
      // the service worker, registered by the start script, so its scope is the base path
      .replaceAll(/(["'])\/service-worker\.js\1/g, (_match, quote: string) => `${quote}${at}/service-worker.js${quote}`)
  );
};
