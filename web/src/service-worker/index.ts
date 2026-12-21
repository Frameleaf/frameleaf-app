/// <reference types="@sveltejs/kit" />
/// <reference no-default-lib="true"/>
/// <reference lib="esnext" />
/// <reference lib="webworker" />
import { installMessageListener } from './messaging';
import { handleFetch as fetchAssetMedia } from './request';

// FL-1788: include person thumbnails alongside asset originals/thumbnails for consistent access revalidation.
const MEDIA_ROUTE_RE = /^\/api\/(assets\/[a-f0-9-]+\/(original|thumbnail)|people\/[a-f0-9-]+\/thumbnail)/;
const PASSTHROUGH_HEADERS = [
  'range',
  'if-range',
  'if-match',
  'if-none-match',
  'if-modified-since',
  'if-unmodified-since',
] as const;

const worker = globalThis as unknown as ServiceWorkerGlobalScope;

// FL-962: strip the mount prefix derived from the worker script directory before matching API routes.
const mountPrefix = new URL('.', worker.location.href).pathname.replace(/\/$/, '');

const stripMountPrefix = (pathname: string): string =>
  mountPrefix && pathname.startsWith(`${mountPrefix}/`) ? pathname.slice(mountPrefix.length) : pathname;

const hasPassthroughHeader = (headers: Headers): boolean => PASSTHROUGH_HEADERS.some((header) => headers.has(header));

const onLifecycleEvent = (event: ExtendableEvent): void => {
  event.waitUntil(event.type === 'install' ? worker.skipWaiting() : worker.clients.claim());
};

const onFetchEvent = (event: FetchEvent): void => {
  const { request } = event;
  if (request.method !== 'GET') {
    return;
  }

  const parsedUrl = new URL(request.url);
  if (parsedUrl.origin !== worker.location.origin || !MEDIA_ROUTE_RE.test(stripMountPrefix(parsedUrl.pathname))) {
    return;
  }

  // Range and conditional requests depend on request headers and are left to the browser.
  if (hasPassthroughHeader(request.headers)) {
    return;
  }

  event.respondWith(fetchAssetMedia(request));
};

worker.addEventListener('install', onLifecycleEvent, { passive: true });
worker.addEventListener('activate', onLifecycleEvent, { passive: true });
worker.addEventListener('fetch', onFetchEvent, { passive: true });
installMessageListener();
