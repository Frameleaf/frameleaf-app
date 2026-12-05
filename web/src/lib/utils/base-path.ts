import { resolve } from '$app/paths';

/**
 * FL-962: the sub-path the app is served under behind a reverse proxy (`/photos` for
 * `https://example.com/photos/`), or `''` at the root. The server writes it into the page it serves
 * (SvelteKit's runtime `base`), so one build works at the root and under any sub-path.
 */
export const basePath = resolve('/').replace(/\/$/, '');

/**
 * An app address (`/albums/1`) as the browser must open it: under the base path. Apply it once, where
 * an address is made; addresses read back from the page (`page.url`) already carry it.
 */
export const withBase = (path: string, base = basePath): string =>
  base && path.startsWith('/') && !path.startsWith('//') ? `${base}${path}` : path;

/** A pathname read from the page, without the base path, for matching against app routes (`/auth/...`). */
export const appPath = (pathname: string, base = basePath): string => {
  if (!base) {
    return pathname;
  }
  if (pathname === base) {
    return '/';
  }
  return pathname.startsWith(`${base}/`) ? pathname.slice(base.length) : pathname;
};

/** This app's own web address (`https://example.com/photos`), for links handed to other people and apps. */
export const appOrigin = (base = basePath): string =>
  typeof location === 'undefined' ? base : `${location.origin}${base}`;

/** The API's address under the base path. */
export const apiBase = (base = basePath): string => `${base}/api`;
