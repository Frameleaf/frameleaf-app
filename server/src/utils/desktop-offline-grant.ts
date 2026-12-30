/**
 * FL-2038: Non-elevatable read grant for Desktop Keep offline and Offline albums.
 *
 * Distinct from `fla_` OAuth app tokens and base64 session tokens (which never contain `_`).
 * An `Authorization: Bearer flo_...` token is accepted ONLY on the exact read routes below
 * and NEVER inherits or refreshes a session's PIN unlock (`hasElevatedPermission` is always false).
 */
export const DESKTOP_OFFLINE_GRANT_PREFIX = 'flo_';

const DESKTOP_OFFLINE_GRANT_PATTERN = /^flo_[\w-]{43}$/;
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

const ALLOWED_GET_ROUTES: readonly RegExp[] = [
  /^\/api\/desktop\/capabilities$/,
  /^\/api\/users\/me$/,
  /^\/api\/albums$/,
  new RegExp(String.raw`^\/api\/albums\/${UUID}$`, 'i'),
  new RegExp(String.raw`^\/api\/albums\/${UUID}\/items$`, 'i'),
  new RegExp(String.raw`^\/api\/assets\/${UUID}$`, 'i'),
  new RegExp(String.raw`^\/api\/assets\/${UUID}\/original$`, 'i'),
];

const ALLOWED_POST_ROUTES: readonly RegExp[] = [/^\/api\/search\/metadata$/];

export const isDesktopOfflineGrantToken = (token: string | null | undefined): token is string =>
  typeof token === 'string' && DESKTOP_OFFLINE_GRANT_PATTERN.test(token);

export const isAllowedDesktopOfflineRoute = (method: string | undefined, uri: string): boolean => {
  const normalizedMethod = method?.toUpperCase();
  if (normalizedMethod === 'GET') {
    return ALLOWED_GET_ROUTES.some((pattern) => pattern.test(uri));
  }
  if (normalizedMethod === 'POST') {
    return ALLOWED_POST_ROUTES.some((pattern) => pattern.test(uri));
  }
  return false;
};
