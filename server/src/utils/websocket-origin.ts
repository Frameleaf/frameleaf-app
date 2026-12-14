import type { IncomingHttpHeaders } from 'node:http';

/**
 * FL-161: the origins a browser may open this server's websocket from. The permissive `cors: true`
 * let any web page open a socket with the visitor's cookies (cross-site websocket hijacking); a
 * browser always sends `Origin` on a websocket handshake and a page cannot change it, so it is
 * checked against:
 *
 * - the address the request was sent to (`Host`, or the `X-Forwarded-Host` a reverse proxy or the
 *   edge worker set): the same origin;
 * - the configured external domain (`server.externalDomain`);
 * - the published Frameleaf names of a linked server (its relay origin and public URL).
 *
 * A handshake without `Origin` comes from an app or a script, not a web page, and is left to the
 * usual authentication.
 */

const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);

/** The last `X-Forwarded-Host` hop: the value the nearest proxy set. */
const forwardedHost = (value: string | string[] | undefined) =>
  first(value)
    ?.split(',')
    .map((hop) => hop.trim())
    .findLast(Boolean);

const originOf = (value: string | null | undefined): string | null => {
  if (!value) {
    return null;
  }
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : null;
  } catch {
    return null;
  }
};

/** The hosts a same-origin page would carry in its `Origin`. */
export const requestHosts = (headers: IncomingHttpHeaders): string[] =>
  [first(headers.host), forwardedHost(headers['x-forwarded-host'])]
    .filter((host): host is string => !!host)
    .map((host) => host.toLowerCase());

/** The configured origins (external domain, relay origin, public URL), normalized; invalid ones are dropped. */
export const allowedOrigins = (values: Array<string | null | undefined>): string[] =>
  values.map((value) => originOf(value)).filter((origin): origin is string => !!origin);

export const websocketOriginAllowed = (
  origin: string | undefined,
  { hosts, origins }: { hosts: string[]; origins: string[] },
): boolean => {
  if (origin === undefined) {
    return true;
  }
  const normalized = originOf(origin);
  if (!normalized) {
    // `Origin: null` (a sandboxed or file page) or anything unparseable
    return false;
  }
  return origins.includes(normalized) || hosts.includes(new URL(normalized).host);
};

/**
 * Whether a request signed in by its cookie alone may go ahead. `SameSite=Lax` keeps the cookie from other
 * sites' writes, but to a browser another port or subdomain is the same site, so another app on the same
 * home server could act as the visitor. A browser sends `Origin` with every write, and a page cannot change it
 * or `Sec-Fetch-Site`:
 *
 * - the browser's own "same origin" (or an address typed in) is taken at its word, so a proxy that rewrites `Host`
 *   does not lock anyone out over HTTPS;
 * - otherwise an `Origin` must be allowed as for the websocket;
 * - following a link from another site, and apps and scripts that send neither header, still work.
 */
export const cookieRequestAllowed = (headers: IncomingHttpHeaders, origins: string[]): boolean => {
  const site = first(headers['sec-fetch-site']);
  if (site === 'same-origin' || site === 'none') {
    return true;
  }
  const origin = first(headers.origin);
  if (origin === undefined) {
    return site !== 'cross-site' || first(headers['sec-fetch-mode']) === 'navigate';
  }
  const hosts = requestHosts(headers);
  if (websocketOriginAllowed(origin, { hosts, origins })) {
    return true;
  }
  // Over plain HTTP browsers send no `Sec-Fetch-Site`, and proxies often drop the port (nginx's `$host`): a host
  // without a port then matches on its name alone, but only behind a proxy. A page can not add the proxy's header to
  // a form, and asking to add it to a script's request is refused. Without it, no port means port 80.
  const normalized = originOf(origin);
  const proxied = headers['x-forwarded-for'] !== undefined;
  return site === undefined && proxied && !!normalized && hosts.includes(new URL(normalized).hostname);
};
