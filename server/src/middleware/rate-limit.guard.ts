import {
  CallHandler,
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
  NestInterceptor,
  ServiceUnavailableException,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { isIP } from 'node:net';
import { Observable, catchError, from, map, mergeMap, throwError } from 'rxjs';
import type { Request, Response } from 'express';
import type { FrameleafRequest } from 'src/middleware/frameleaf-via.middleware.js';
import { AuthCookie, FrameleafEnvironment, MetadataKey, RequestHeader, RequestQuery } from 'src/enum.js';
import { requestSecurityAddress } from 'src/middleware/frameleaf-via.middleware.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { RateLimitRepository } from 'src/repositories/rate-limit.repository.js';
import { identityDirectory } from 'src/utils/frameleaf-cloud-gateway.js';
import { isRemoteVia } from 'src/utils/frameleaf-sign-in.js';

/**
 * FL-161: request limits for sign-in and Frameleaf Cloud endpoints, and a per-address ceiling for
 * remote access, counted in PostgreSQL so every API process shares them.
 *
 * - A route marked `@RateLimited(RATE_LIMITS.x)` is limited per client address and, where the request
 *   names one, per principal: the email of a password login, the shared link being unlocked, or the
 *   session or API key presented. The principal is counted as an HMAC under this server's own key
 *   (`CryptoRepository.serverKeyedHash`); it never reaches PostgreSQL in clear or as a plain hash.
 * - For a password login and a shared-link unlock the principal counts failed attempts per email (or
 *   link) *and* client address, so a stranger's wrong passwords from elsewhere never lock anyone out
 *   of their own address, at home or away. Each attempt is counted up front, with an atomic SQL increment, so
 *   parallel attempts cannot all slip in before a failure is recorded; `RateLimitFailureInterceptor`
 *   decrements the counter when it did not fail with 401, so a correct password never uses
 *   up the limit. There is deliberately no cap per account across addresses (it would let anyone
 *   lock a person out): guessing from many addresses is held back by the per-address limits and by
 *   bcrypt, which makes each guess cost tens of milliseconds of server time.
 * - Every request the edge worker vouched for as `relay` or `wan` also counts toward
 *   `REMOTE_ACCESS_CEILING` for its address; thumbnails and previews (`@RemoteMediaCeiling()`),
 *   which a timeline requests by the hundred, count toward the higher `REMOTE_MEDIA_CEILING`
 *   instead. The edge worker must send `X-Forwarded-For`, or every remote visitor shares the loopback
 *   address's counter.
 * - Counters use `requestSecurityAddress`: the authenticated edge's forwarded address, else Express's
 *   `request.ip`. That follows `X-Forwarded-For` only from loopback and the private and link-local
 *   ranges by default, or from the exact `FRAMELEAF_TRUSTED_PROXIES` when set, so a reverse proxy on
 *   the home network gives each visitor their own counter. Behind a proxy on another address (for
 *   example a Tailscale `100.64.0.0/10` address), set `FRAMELEAF_TRUSTED_PROXIES`.
 *
 * - FL-1421: a connected app is also limited by who it is, whatever address it calls from. Every request
 *   its access token authenticates counts toward `OAUTH_GRANT_CEILING` for that grant (thumbnails and
 *   previews toward the higher `OAUTH_GRANT_MEDIA_CEILING`), at home and away; `AuthService.authenticate`
 *   counts it, because the grant is known only once the token has been checked. The token and revocation
 *   endpoints count per `client_id` as well as per address.
 *
 * Going over answers 429 with `Retry-After` (seconds until the window ends) and the error code
 * `rate_limited`. If the counters cannot be reached, remote-access requests are refused (503) and
 * requests from the home network are let through with a warning, so a counter-service outage never locks
 * anyone out at home. The 503 carries `Retry-After`. The limits are documented in `docs/docs/administration/frameleaf-cloud.md`.
 *
 * The route limits are not applied when `FRAMELEAF_ENV=testing` (the end-to-end suites sign in hundreds
 * of times from one address); the remote-access ceiling always is.
 */

export type RateLimitPrincipal = 'email' | 'shared-link' | 'credential' | 'two-factor-token' | 'oauth-client';

export type RateLimitRule = {
  /** Name of the counter; routes with the same bucket share it. */
  bucket: string;
  /** Requests allowed per client address in one window. */
  limit: number;
  windowSeconds: number;
  /** What identifies the principal of a request, when the request names one. */
  principal?: RateLimitPrincipal;
  /** Requests (or failures, see `principalCounts`) allowed per principal in one window. */
  principalLimit?: number;
  /** `failures`: the principal counts only attempts that failed with 401. Defaults to every request. */
  principalCounts?: 'requests' | 'failures';
  /**
   * Failures are counted per principal *and* address by default, so strangers elsewhere never lock an
   * owner out. `true` counts them per principal from every address: only for a principal that belongs to
   * one sign-in (a two-step token), where a lockout costs the owner nothing but a fresh sign-in.
   */
  principalAcrossAddresses?: boolean;
};

const MINUTE = 60;
const HOUR = 60 * MINUTE;

export const RATE_LIMITS = Object.freeze({
  /** `POST auth/login`. */
  login: {
    bucket: 'login',
    limit: 30,
    windowSeconds: 10 * MINUTE,
    principal: 'email',
    principalLimit: 10,
    principalCounts: 'failures',
  },
  /**
   * FL-793: `POST auth/login/two-factor`, the code step after a right password: 10 tries per address and
   * 5 wrong codes per sign-in (its token) from any address in ten minutes.
   */
  twoFactorLogin: {
    bucket: 'two-factor-login',
    limit: 10,
    windowSeconds: 10 * MINUTE,
    principal: 'two-factor-token',
    principalLimit: 5,
    principalCounts: 'failures',
    principalAcrossAddresses: true,
  },
  /**
   * Unified sign-in: `POST auth/step-up`, the authenticator's answer to a `verification_required`: 10 tries per
   * address and 5 wrong codes per session (its token) from any address in ten minutes, whatever transaction
   * they carry.
   */
  stepUp: {
    bucket: 'step-up',
    limit: 10,
    windowSeconds: 10 * MINUTE,
    principal: 'credential',
    principalLimit: 5,
    principalCounts: 'failures',
    principalAcrossAddresses: true,
  },
  /**
   * FL-793: setting up, turning off and renewing two-step sign-in (`auth/two-factor/*`), which take the
   * password or a code: 30 per address and 10 per session (or API key), from any address, in ten minutes.
   */
  twoFactorChange: {
    bucket: 'two-factor-change',
    limit: 30,
    windowSeconds: 10 * MINUTE,
    principal: 'credential',
    principalLimit: 10,
  },
  /**
   * FL-836: starting and finishing adding a passkey (`auth/passkeys/register*`), which may take the
   * password: 30 per address and 10 per session in ten minutes, like two-step sign-in changes.
   */
  passkeyChange: {
    bucket: 'passkey-change',
    limit: 30,
    windowSeconds: 10 * MINUTE,
    principal: 'credential',
    principalLimit: 10,
  },
  /**
   * FL-836: `POST auth/passkeys/login/options`, asked each time the sign-in page opens on a secure
   * address. The sign-in itself (`auth/passkeys/login`) counts toward `login`.
   */
  passkeyLoginOptions: { bucket: 'passkey-login-options', limit: 60, windowSeconds: 10 * MINUTE },
  /** The administrator's own provider: `POST oauth/callback` and `POST oauth/link`. */
  oauthCallback: {
    bucket: 'oauth-callback',
    limit: 30,
    windowSeconds: 10 * MINUTE,
    principal: 'credential',
    principalLimit: 30,
  },
  /**
   * FL-292: claiming a new server (`server/setup/*`, the first-run admin sign-up, a restore onto a
   * new server): ten tries per address in ten minutes.
   */
  frameleafSetup: {
    bucket: 'frameleaf-setup',
    limit: 10,
    windowSeconds: 10 * MINUTE,
  },
  /** Every `oauth/frameleaf/*` route (Sign in with Frameleaf, handoff, account link). */
  frameleafSignIn: {
    bucket: 'frameleaf-sign-in',
    limit: 60,
    windowSeconds: 10 * MINUTE,
    principal: 'credential',
    principalLimit: 60,
  },
  /** FL-858: a photo frame asking to pair (`frames/v1/pair/*`) and its owner entering the code. */
  // ponytail: per address only; a botnet against ~10 live codes (31^6 space) has well under 1% per 10 minutes. Add a
  // server-wide cap on failed redeems if that ever needs to be lower.
  framePair: {
    bucket: 'frame-pair',
    limit: 60,
    windowSeconds: 10 * MINUTE,
  },
  /** FL-858: a paired frame reading its feed and photos: a page of 50 and its pictures, many times over. */
  frameRead: {
    bucket: 'frame-read',
    limit: 1200,
    windowSeconds: 10 * MINUTE,
  },
  /** FL-655: Save to Frameleaf's sign-in, `browser-extension/sign-in/*` (start, authorize, exchange). */
  extensionSignIn: {
    bucket: 'extension-sign-in',
    limit: 30,
    windowSeconds: 10 * MINUTE,
  },
  /** FL-2383: `POST auth/phone-code`, making a single-use phone sign-in code on Ready. */
  phoneSignInCode: {
    bucket: 'phone-sign-in-code',
    limit: 20,
    windowSeconds: 10 * MINUTE,
    principal: 'credential',
    principalLimit: 10,
  },
  /** FL-2383: `POST auth/phone-code/redeem`, trading a single-use phone sign-in code for a session. */
  phoneSignInCodeRedeem: {
    bucket: 'phone-sign-in-code-redeem',
    limit: 15,
    windowSeconds: 10 * MINUTE,
  },
  /** FL-803: connected apps' authorization (the redirect, the Allow page's check and Allow/Deny). */
  oauthAppAuthorize: {
    bucket: 'oauth-app-authorize',
    limit: 60,
    windowSeconds: 10 * MINUTE,
  },
  /**
   * FL-803: connected apps' token and revocation endpoints; apps refresh about once an hour. FL-1421: also
   * 60 per app (`client_id`) from every address together, so an app spread over many addresses is still
   * one app.
   */
  oauthAppToken: {
    bucket: 'oauth-app-token',
    limit: 120,
    windowSeconds: 10 * MINUTE,
    principal: 'oauth-client',
    principalLimit: 60,
  },
  /** FL-803: apps registering themselves (RFC 7591), which also caps how many can pile up. */
  oauthAppRegister: {
    bucket: 'oauth-app-register',
    limit: 10,
    windowSeconds: 10 * MINUTE,
  },
  mcp: { bucket: 'mcp', limit: 600, windowSeconds: MINUTE },
  /** `POST shared-links/login`. */
  sharedLinkLogin: {
    bucket: 'shared-link-login',
    limit: 30,
    windowSeconds: 10 * MINUTE,
    principal: 'shared-link',
    principalLimit: 60,
    principalCounts: 'failures',
  },
  /** Licence activation: `PUT admin/license/activate`, `PUT admin/license/certificate`, `PUT users/me/license`, `POST license/link-code`. */
  licenseActivation: {
    bucket: 'license-activation',
    limit: 10,
    windowSeconds: HOUR,
    principal: 'credential',
    principalLimit: 10,
  },
  /** FL-430: `POST server/identity/challenge`, which apps call before each home-network session. */
  serverIdentityChallenge: { bucket: 'server-identity-challenge', limit: 120, windowSeconds: MINUTE },
  /** FL-488: Ask Frameleaf in the help panel, `POST help/ask`; the Ask service keeps its own limits too. */
  helpAsk: { bucket: 'help-ask', limit: 30, windowSeconds: MINUTE, principal: 'credential', principalLimit: 10 },
  /** FL-702: a studio website's inquiry form and gallery-link request, `POST photography/studios/:site/inquiries`. */
  studioInquiry: { bucket: 'studio-inquiry', limit: 5, windowSeconds: HOUR },
  /** FL-1065: paying for prints, `POST prints/orders`: every try of a card counts, whatever order it is for. */
  printOrder: { bucket: 'print-order', limit: 60, windowSeconds: HOUR, principal: 'credential', principalLimit: 30 },
  /** FL-1069: paying for prints from a client gallery, `POST photography/galleries/:id/print-orders`. */
  galleryPrintOrder: { bucket: 'gallery-print-order', limit: 20, windowSeconds: HOUR },
  /** FL-1067: a book or calendar preview PDF, `POST prints/projects/:id/render`, which takes a while to draw. */
  printPreview: {
    bucket: 'print-preview',
    limit: 60,
    windowSeconds: HOUR,
    principal: 'credential',
    principalLimit: 30,
  },
  /** FL-2551: the proof of one side of a design, `GET prints/designs/:id/proof`; a book has up to a hundred sides. */
  printProof: {
    bucket: 'print-proof',
    limit: 3000,
    windowSeconds: HOUR,
    principal: 'credential',
    principalLimit: 1500,
  },
  /** FL-876: asking for an account from the sign-in page, `POST auth/account-requests`: five per address an hour. */
  accountRequest: { bucket: 'account-request', limit: 5, windowSeconds: HOUR },
  /** Starting a link to Frameleaf Cloud: `POST admin/cloud/link`. */
  linkStart: { bucket: 'link-start', limit: 10, windowSeconds: HOUR, principal: 'credential', principalLimit: 10 },
  /** FL-708: linking with a Frameleaf email and password, or its code, during first-run setup. */
  accountLink: { bucket: 'account-link', limit: 20, windowSeconds: HOUR, principal: 'credential', principalLimit: 20 },
} satisfies Record<string, RateLimitRule>);

/** Every request arriving through the relay or a direct connection from outside, per client address. */
export const REMOTE_ACCESS_CEILING = Object.freeze({ bucket: 'remote-access', limit: 1200, windowSeconds: MINUTE });
/** Thumbnails and previews arriving through remote access, per client address (shared links included). */
export const REMOTE_MEDIA_CEILING = Object.freeze({ bucket: 'remote-media', limit: 6000, windowSeconds: MINUTE });
/**
 * FL-1421: every request one connected app's grant makes with its access token, from any address, at home
 * or away. Ten a second leaves a polling integration (Home Assistant asks a few times a minute) far below it.
 */
export const OAUTH_GRANT_CEILING = Object.freeze({ bucket: 'oauth-grant', limit: 600, windowSeconds: MINUTE });
/** FL-1421: thumbnails and previews one grant asks for; a grid of them is a few hundred requests at once. */
export const OAUTH_GRANT_MEDIA_CEILING = Object.freeze({
  bucket: 'oauth-grant-media',
  limit: 3000,
  windowSeconds: MINUTE,
});

export const RATE_LIMIT_KEY_PREFIX = 'frameleaf:rate-limit';

export const RateLimited = (rule: RateLimitRule): MethodDecorator => SetMetadata(MetadataKey.RateLimit, rule);

/** Counts a route (thumbnails and previews) against the higher remote-access media ceiling instead. */
export const RemoteMediaCeiling = (): MethodDecorator => SetMetadata(MetadataKey.RemoteMediaCeiling, true);

/** Seconds a client is asked to wait when the counters are unavailable. */
export const COUNTERS_UNAVAILABLE_RETRY_AFTER = 30;

/** Expand an IPv6 address to its eight groups (`::` filled with zeros). */
const ipv6Groups = (address: string): string[] => {
  const pad = (group: string) => group.padStart(4, '0').toLowerCase();
  const expandedTail = address.replace(/\d+\.\d+\.\d+\.\d+$/, (tail) => {
    const [a, b, c, d] = tail.split('.').map(Number);
    return `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  });
  const gap = expandedTail.indexOf('::');
  if (gap === -1) {
    return expandedTail.split(':').map((group) => pad(group));
  }
  const head = expandedTail.slice(0, gap);
  const tail = expandedTail.slice(gap + 2);
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const fill = Array.from({ length: Math.max(0, 8 - left.length - right.length) }, () => '0');
  return [...left, ...fill, ...right].map((group) => pad(group));
};

/**
 * The address a client is counted by: an IPv4 address as it is (an IPv4-mapped IPv6 address as
 * IPv4), an IPv6 address by its /64, since one household or host usually holds a whole /64.
 */
export const rateLimitAddress = (address: string | undefined | null): string => {
  const value = (address ?? '').trim();
  switch (isIP(value)) {
    case 4: {
      return value;
    }
    case 6: {
      const groups = ipv6Groups(value.split('%', 1)[0]);
      if (groups[5] === 'ffff' && groups.slice(0, 5).every((group) => group === '0000')) {
        const [upper, lower] = groups.slice(6).map((group) => Number.parseInt(group, 16));
        return [upper >> 8, upper & 255, lower >> 8, lower & 255].join('.');
      }
      return `${groups.slice(0, 4).join(':')}::/64`;
    }
    default: {
      return 'unknown';
    }
  }
};

const text = (value: unknown): string | undefined => {
  const first = Array.isArray(value) ? (value[0] as unknown) : value;
  return typeof first === 'string' && first.length > 0 ? first : undefined;
};

/**
 * The bearer token exactly as authentication reads it (`AuthService.getBearerToken`): the word after
 * `Bearer `, so text appended after the token cannot make a fresh rate-limit key for the same session.
 */
const bearerToken = (authorization: string | undefined): string | undefined => {
  const [type, token] = (authorization ?? '').split(' ', 2);
  return type.toLowerCase() === 'bearer' ? token || undefined : undefined;
};

/** The session token or API key a request presents, from the same places authentication reads it. */
const presentedCredential = (request: Request): string | undefined => {
  const headers = request.headers;
  const cookies = (request.cookies ?? {}) as Record<string, unknown>;
  const query = (request.query ?? {}) as Record<string, unknown>;
  return (
    text(headers[RequestHeader.UserToken]) ??
    text(headers[RequestHeader.SessionToken]) ??
    text(query[RequestQuery.SessionKey]) ??
    bearerToken(text(headers.authorization)) ??
    text(cookies[AuthCookie.AccessToken]) ??
    text(headers[RequestHeader.ApiKey]) ??
    text(query[RequestQuery.ApiKey])
  );
};

/** The principal a request names for a rule, if any. */
export const rateLimitPrincipal = (request: Request, principal: RateLimitPrincipal): string | undefined => {
  switch (principal) {
    case 'email': {
      const email = text((request.body as Record<string, unknown> | undefined)?.email);
      return email ? `email:${email.trim().toLowerCase()}` : undefined;
    }
    case 'shared-link': {
      const query = (request.query ?? {}) as Record<string, unknown>;
      const key = text(request.headers[RequestHeader.SharedLinkKey]) ?? text(query[RequestQuery.SharedLinkKey]);
      const slug = text(request.headers[RequestHeader.SharedLinkSlug]) ?? text(query[RequestQuery.SharedLinkSlug]);
      if (key) {
        return `key:${key}`;
      }
      return slug ? `slug:${slug}` : undefined;
    }
    case 'credential': {
      const credential = presentedCredential(request);
      return credential ? `credential:${credential}` : undefined;
    }
    case 'two-factor-token': {
      // only the sign-in code step uses this: its token is what it verifies (step-up is limited per session)
      const token = text((request.body as Record<string, unknown> | undefined)?.twoFactorToken);
      return token ? `two-factor:${token}` : undefined;
    }
    case 'oauth-client': {
      // the token and revocation endpoints name the app in the form body (RFC 6749 §3.2.1, RFC 7009 §2.1)
      const clientId = text((request.body as Record<string, unknown> | undefined)?.client_id);
      return clientId ? `oauth-client:${clientId.trim().toLowerCase()}` : undefined;
    }
  }
};

export type RateLimitCheck = {
  key: string;
  limit: number;
  windowSeconds: number;
  /** `failures`: counted up front like a request, and given back unless the attempt failed with 401. */
  counts: 'requests' | 'failures';
  windowExpiresAt?: string;
};

/**
 * The counters one request is checked against, in order. `keyOf` turns a principal into its key
 * (a keyed hash); the addresses are used as they are.
 */
export const rateLimitChecks = async (
  request: FrameleafRequest,
  rule: RateLimitRule | undefined,
  options: { media: boolean; keyOf: (principal: string) => Promise<string> },
): Promise<RateLimitCheck[]> => {
  const address = rateLimitAddress(requestSecurityAddress(request));
  const checks: RateLimitCheck[] = [];
  if (isRemoteVia(request.frameleafVia)) {
    const ceiling = options.media ? REMOTE_MEDIA_CEILING : REMOTE_ACCESS_CEILING;
    checks.push({
      key: `${RATE_LIMIT_KEY_PREFIX}:${ceiling.bucket}:ip:${address}`,
      limit: ceiling.limit,
      windowSeconds: ceiling.windowSeconds,
      counts: 'requests',
    });
  }
  if (!rule) {
    return checks;
  }
  checks.push({
    key: `${RATE_LIMIT_KEY_PREFIX}:${rule.bucket}:ip:${address}`,
    limit: rule.limit,
    windowSeconds: rule.windowSeconds,
    counts: 'requests',
  });
  const principal = rule.principal && rateLimitPrincipal(request, rule.principal);
  if (principal && rule.principalLimit) {
    const counts = rule.principalCounts ?? 'requests';
    // failures are counted per principal and address, so nobody elsewhere can use them up
    const counted = counts === 'failures' && !rule.principalAcrossAddresses ? `${principal}\0${address}` : principal;
    checks.push({
      key: `${RATE_LIMIT_KEY_PREFIX}:${rule.bucket}:principal:${await options.keyOf(counted)}`,
      limit: rule.principalLimit,
      windowSeconds: rule.windowSeconds,
      counts,
    });
  }
  return checks;
};

/** Where the guard leaves the failure-counted checks of a request for the interceptor. */
export interface RateLimitedRequest extends FrameleafRequest {
  frameleafRateLimitFailures?: RateLimitCheck[];
}

/**
 * FL-1421: the counter of one connected app's grant. The grant id is the key as it is: it is not a
 * credential, and it stays the same when the app's tokens rotate, so a refresh never starts a new count.
 */
export const oauthGrantCheck = (grantId: string, media: boolean): RateLimitCheck => {
  const ceiling = media ? OAUTH_GRANT_MEDIA_CEILING : OAUTH_GRANT_CEILING;
  return {
    key: `${RATE_LIMIT_KEY_PREFIX}:${ceiling.bucket}:grant:${grantId}`,
    limit: ceiling.limit,
    windowSeconds: ceiling.windowSeconds,
    counts: 'requests',
  };
};

export const RATE_LIMITED_MESSAGE = 'Too many requests. Try again later.';

/** The 429 every limit answers with; `GlobalExceptionFilter` sends its `retryAfter` as `Retry-After`. */
export const rateLimitedException = (resetSeconds: number) =>
  new HttpException(
    {
      message: RATE_LIMITED_MESSAGE,
      error: 'Too Many Requests',
      statusCode: HttpStatus.TOO_MANY_REQUESTS,
      code: 'rate_limited',
      retryAfter: resetSeconds,
    },
    HttpStatus.TOO_MANY_REQUESTS,
  );

const tooManyRequests = (response: Response, resetSeconds: number) => {
  response.setHeader('Retry-After', String(resetSeconds));
  return rateLimitedException(resetSeconds);
};

/** Registered before `AuthGuard`, so failed sign-ins and bad credentials count too. */
@Injectable()
export class RateLimitGuard implements CanActivate {
  constructor(
    private logger: LoggingRepository,
    private reflector: Reflector,
    private rateLimitRepository: RateLimitRepository,
    private configRepository: ConfigRepository,
    private cryptoRepository: CryptoRepository,
  ) {
    this.logger.setContext(RateLimitGuard.name);
    if (this.testing()) {
      this.logger.warn(
        'FRAMELEAF_ENV=testing turns off the sign-in rate limits. It is meant for the automated test suites only; unset it on a server people use.',
      );
    }
  }

  private testing() {
    return this.configRepository.getEnv().environment === FrameleafEnvironment.Testing;
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') {
      return true;
    }
    const http = context.switchToHttp();
    const request = http.getRequest<RateLimitedRequest>();
    const handler = context.getHandler();
    const rule = this.testing()
      ? undefined
      : this.reflector.get<RateLimitRule | undefined>(MetadataKey.RateLimit, handler);
    const media = this.reflector.get<boolean | undefined>(MetadataKey.RemoteMediaCeiling, handler) === true;
    const remote = isRemoteVia(request.frameleafVia);

    const unavailable = (error: unknown): null => {
      if (remote) {
        this.logger.error(`Rate limit counters are unavailable; remote-access request refused: ${error}`);
        http.getResponse<Response>().setHeader('Retry-After', String(COUNTERS_UNAVAILABLE_RETRY_AFTER));
        throw new ServiceUnavailableException('This server is busy. Try again in a moment.');
      }
      this.logger.warn(`Rate limit counters are unavailable; request from the home network allowed: ${error}`);
      return null;
    };

    const checks = await rateLimitChecks(request, rule, {
      media,
      keyOf: (principal) =>
        this.cryptoRepository.serverKeyedHash(identityDirectory(this.configRepository), 'rate-limit', principal),
    }).catch(unavailable);
    if (!checks) {
      return true;
    }

    const failures: RateLimitCheck[] = [];
    for (const check of checks) {
      // every counter, failure counters included, counts this attempt atomically before it runs
      const hit = await this.rateLimitRepository.hit(check.key, check.windowSeconds).catch(unavailable);
      if (!hit) {
        return true;
      }
      if (hit.count > check.limit) {
        throw tooManyRequests(http.getResponse<Response>(), hit.resetSeconds);
      }
      if (check.counts === 'failures') {
        failures.push({ ...check, windowExpiresAt: hit.windowExpiresAt });
      }
    }
    if (failures.length > 0) {
      request.frameleafRateLimitFailures = failures;
    }
    return true;
  }
}

/**
 * Settles the failure-counted checks the guard counted up front: an attempt that failed with 401 (a
 * wrong password for an email or a shared link) stays counted; any other outcome, a correct password
 * above all, is given back.
 */
@Injectable()
export class RateLimitFailureInterceptor implements NestInterceptor {
  constructor(
    private logger: LoggingRepository,
    private rateLimitRepository: RateLimitRepository,
  ) {
    this.logger.setContext(RateLimitFailureInterceptor.name);
  }

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const checks =
      context.getType() === 'http'
        ? context.switchToHttp().getRequest<RateLimitedRequest>().frameleafRateLimitFailures
        : undefined;
    if (!checks) {
      return next.handle();
    }
    return next.handle().pipe(
      mergeMap((value) => from(this.release(checks)).pipe(map(() => value))),
      catchError((error: unknown) => {
        if (error instanceof HttpException && error.getStatus() === HttpStatus.UNAUTHORIZED) {
          return throwError(() => error);
        }
        return from(this.release(checks)).pipe(mergeMap(() => throwError(() => error)));
      }),
    );
  }

  async release(checks: RateLimitCheck[]) {
    for (const check of checks) {
      if (!check.windowExpiresAt) continue;
      try {
        await this.rateLimitRepository.release(check.key, check.windowExpiresAt);
      } catch (error) {
        this.logger.warn(`An attempt could not be given back to its counter: ${error}`);
      }
    }
  }
}
