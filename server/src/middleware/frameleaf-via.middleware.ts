import { BlockList, isIP } from 'node:net';
import type { NextFunction, Request, Response } from 'express';
import type { IncomingHttpHeaders } from 'node:http';
import type { TLSSocket } from 'node:tls';
import { RequestHeader } from 'src/enum.js';
import { type FrameleafVia, claimsFrameleafVia, frameleafVia } from 'src/utils/frameleaf-sign-in.js';
import { HOUSEHOLD_BODY_HEADER } from 'src/utils/household-protocol.js';

/**
 * FL-161 (instance contract "Via-header contract"): how a request reached this server.
 *
 * The edge worker proxies remote-access traffic to the API over loopback and marks each request with
 * `X-Frameleaf-Via` (`lan`, `wan` or `relay`), the visitor's `X-Forwarded-*` values and
 * `X-Frameleaf-Via-Auth`, the per-boot `FRAMELEAF_EDGE_SECRET` the supervisor handed to both
 * workers. Only a request carrying that secret is vouched for. A request that claims an arrival
 * (`X-Frameleaf-Via` or `X-Frameleaf-Via-Auth`) without the right secret is refused with 403
 * `frameleaf_via_unverified` and never treated as a home request: a misconfigured edge worker fails
 * closed instead of letting remote visitors in as if they were at home. A request with neither header
 * never went through the edge worker and is unmarked (`frameleafVia: null`). Every other
 * `X-Frameleaf-*` header a client sent is then dropped, so nothing later in the request can read a
 * claim the edge worker did not make. The exceptions are the headers a feature reads from its client
 * (`FRAMELEAF_REQUEST_HEADERS`): credentials and signatures checked where they are used, some of them
 * only on a request that did not come through the edge worker, and plain request values.
 *
 * A split deployment that runs the edge worker in another container than the API must set
 * `FRAMELEAF_EDGE_SECRET` explicitly and give both the same value; otherwise each generates its own.
 */

/**
 * The Frameleaf Manager's machine credential (`/run/frameleaf/manager-token`), sent over loopback from
 * inside the server container; never accepted through the edge worker.
 * ponytail: lives here, not in `RequestHeader`, because `src/enum.ts` is hash-locked by the schema catalog.
 */
export const MANAGER_TOKEN_HEADER = 'x-frameleaf-manager';
export const DESKTOP_COPY_TOKEN_HEADER = 'x-frameleaf-desktop-copy';

/** The error code of a request that claims an arrival the edge worker did not vouch for. */
export const FRAMELEAF_VIA_UNVERIFIED = 'frameleaf_via_unverified';

/**
 * Every `X-Frameleaf-*` request header this server reads (the spec fails for one that is missing here).
 * `keep`: sent by a client; a credential or signature is checked where it is used, the rest is a plain
 * request value that grants nothing. `local`: a credential only a caller on this host holds, dropped
 * from anything that came through remote access. `arrival`: the edge worker's claims, read here and
 * then dropped. Any other header in the namespace is dropped.
 */
export const FRAMELEAF_REQUEST_HEADERS: Readonly<Record<string, 'keep' | 'local' | 'arrival'>> = {
  [RequestHeader.UserToken]: 'keep',
  [RequestHeader.SessionToken]: 'keep',
  [RequestHeader.SharedLinkKey]: 'keep',
  [RequestHeader.SharedLinkSlug]: 'keep',
  [RequestHeader.Checksum]: 'keep',
  [RequestHeader.RenderWorkerSession]: 'keep',
  'x-frameleaf-desktop-proof': 'keep',
  // FL-1761: a desktop on the home network may arrive through the edge worker, so this is not local-only
  'x-frameleaf-transcode-upload': 'keep',
  // FL-1012: another household's signature over the body it sent; that server arrives remotely
  [HOUSEHOLD_BODY_HEADER]: 'keep',
  // FL-858: a paired frame's token; a frame away from home arrives through the edge worker
  'x-frameleaf-frame-token': 'keep',
  // what the client says it can answer at sign-in; declaring more only ever asks it for more
  'x-frameleaf-capabilities': 'keep',
  // where a player is in a stream
  [RequestHeader.HlsInitSegment]: 'keep',
  [RequestHeader.HlsPosition]: 'keep',
  [MANAGER_TOKEN_HEADER]: 'local',
  [DESKTOP_COPY_TOKEN_HEADER]: 'local',
  // offline albums are handed to a desktop on this host only (`offlineAlbumHost`)
  'x-frameleaf-offline-handoff': 'local',
  'x-frameleaf-offline-grant': 'local',
  // FL-2187: the home address the LAN discovery sidecar on this host reports (`reportedHomeAddress` checks the sender)
  'x-frameleaf-home-address': 'local',
  [RequestHeader.FrameleafVia]: 'arrival',
  [RequestHeader.FrameleafViaAuth]: 'arrival',
};

export type FrameleafForwarded = {
  /** The visitor's address as the edge worker reported it. */
  for: string | null;
  proto: string | null;
  host: string | null;
};

export type FrameleafArrival = {
  via: FrameleafVia | null;
  /** The edge worker's `X-Forwarded-*` values; only for a request it vouched for. */
  forwarded: FrameleafForwarded | null;
};

export interface FrameleafRequest extends Request {
  frameleafVia?: FrameleafVia | null;
  frameleafForwarded?: FrameleafForwarded | null;
  frameleafTrustedTls?: boolean;
}

const firstValue = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);

/** The hop nearest to this server: the value the edge worker added itself. */
const nearestHop = (value: string | string[] | undefined): string | null => {
  const hops = (Array.isArray(value) ? value.join(',') : (value ?? ''))
    .split(',')
    .map((hop) => hop.trim())
    .filter(Boolean);
  return hops.at(-1) ?? null;
};

/** Read the arrival from the headers as received (before they are stripped). */
export const readFrameleafArrival = (headers: IncomingHttpHeaders, edgeSecret: string | null): FrameleafArrival => {
  const via = frameleafVia(headers, edgeSecret);
  if (!via) {
    return { via: null, forwarded: null };
  }
  return {
    via,
    forwarded: {
      for: nearestHop(headers['x-forwarded-for']),
      proto: nearestHop(firstValue(headers['x-forwarded-proto'])),
      host: nearestHop(firstValue(headers['x-forwarded-host'])),
    },
  };
};

/**
 * Drop every client-supplied `X-Frameleaf-*` header except those `FRAMELEAF_REQUEST_HEADERS` keeps. A
 * `remote` request (one the edge worker received) also loses local-only credentials.
 */
export const stripFrameleafHeaders = (headers: IncomingHttpHeaders, remote: boolean) => {
  for (const name of Object.keys(headers)) {
    const lower = name.toLowerCase();
    if (!lower.startsWith('x-frameleaf-')) {
      continue;
    }
    const rule = Object.hasOwn(FRAMELEAF_REQUEST_HEADERS, lower) ? FRAMELEAF_REQUEST_HEADERS[lower] : undefined;
    if (rule !== 'keep' && (rule !== 'local' || remote)) {
      delete headers[name];
    }
  }
};

/** Registered right after `cookieParser()`, before any route, guard or server-side render. */
export const frameleafViaMiddleware = (edgeSecret: string | null, explicitProxies: string[] = []) => {
  const tlsProxies = new BlockList();
  for (const proxy of explicitProxies) {
    const [address, prefix] = proxy.split('/', 2);
    const family = isIP(address) === 6 ? 'ipv6' : 'ipv4';
    if (prefix === undefined) {
      tlsProxies.addAddress(address, family);
    } else {
      tlsProxies.addSubnet(address, Number(prefix), family);
    }
  }

  return (request: Request, response: Response, next: NextFunction) => {
    const arrival = readFrameleafArrival(request.headers, edgeSecret);
    if (!arrival.via && claimsFrameleafVia(request.headers)) {
      response.status(403).json({
        message: 'This request claims to come through Frameleaf remote access, but the claim could not be verified',
        statusCode: 403,
        code: FRAMELEAF_VIA_UNVERIFIED,
      });
      return;
    }
    stripFrameleafHeaders(request.headers, arrival.via !== null);
    const marked = request as FrameleafRequest;
    marked.frameleafVia = arrival.via;
    marked.frameleafForwarded = arrival.forwarded;
    const peer = request.socket?.remoteAddress?.replace(/^::ffff:/, '');
    marked.frameleafTrustedTls =
      (request.socket as TLSSocket | undefined)?.encrypted === true ||
      arrival.via !== null ||
      (request.headers['x-forwarded-proto'] === 'https' &&
        !!peer &&
        tlsProxies.check(peer, isIP(peer) === 6 ? 'ipv6' : 'ipv4'));
    next();
  };
};

export const requestHasTrustedTls = (request: Request) => (request as FrameleafRequest).frameleafTrustedTls === true;

/** How a request arrived, as the middleware recorded it (`null` when not vouched for). */
export const requestVia = (request: Request): FrameleafVia | null => (request as FrameleafRequest).frameleafVia ?? null;

/**
 * Express's `trust proxy` setting: loopback plus `FRAMELEAF_TRUSTED_PROXIES`, which defaults to the
 * link-local and private ranges. `X-Forwarded-For` from any other peer is never read.
 */
export const expressTrustProxy = (trustedProxies: string[]) => ['loopback', ...trustedProxies];

/**
 * The address security counters (rate limits, sign-in backoff) key on: the authenticated edge's
 * forwarded address, else Express's `request.ip`, which follows `X-Forwarded-For` only through
 * trusted proxies (`expressTrustProxy`), else the socket address. Behind an unconfigured reverse proxy
 * on a private address each visitor still gets their own counter.
 */
export const requestSecurityAddress = (request: FrameleafRequest): string | undefined =>
  request.frameleafForwarded?.for ?? request.ip ?? request.socket?.remoteAddress;
