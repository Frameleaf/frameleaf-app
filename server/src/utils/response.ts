import { CookieOptions, Response } from 'express';
import { OutgoingHttpHeaders, STATUS_CODES, ServerResponse, validateHeaderName, validateHeaderValue } from 'node:http';
import { Writable } from 'node:stream';
import { CookieResponse } from 'src/dtos/auth.dto.js';
import { AuthCookie } from 'src/enum.js';
import { requestBasePath } from 'src/utils/base-path.js';
import { TWO_FACTOR_TRUST_DAYS } from 'src/utils/two-factor.js';

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const LONG_LIVED_COOKIE_MS = 400 * MS_PER_DAY;

type RawInterimResponse = ServerResponse & {
  writeInformation?: (statusCode: number, headers: OutgoingHttpHeaders) => void;
  _writeRaw: (data: string, encoding: BufferEncoding) => void;
};

export class ClientDisconnectedError extends Error {}

export const waitForDrain = (response: Writable): Promise<void> =>
  new Promise<void>((resolve, reject) => {
    const detach = () => {
      response.off('drain', handleDrain);
      response.off('close', handleDisconnect);
      response.off('finish', handleDisconnect);
      response.off('error', handleError);
    };

    const handleDrain = () => {
      detach();
      resolve();
    };

    const handleDisconnect = () => {
      detach();
      reject(new ClientDisconnectedError());
    };

    const handleError = (error: Error) => {
      detach();
      reject(error);
    };

    response.once('drain', handleDrain);
    response.once('close', handleDisconnect);
    response.once('finish', handleDisconnect);
    response.once('error', handleError);

    if (response.destroyed || response.writableEnded) {
      handleDisconnect();
    }
  });

export const writeInformation = (response: ServerResponse, statusCode: number, headers: OutgoingHttpHeaders): void => {
  const rawResponse = response as RawInterimResponse;
  if (rawResponse.writeInformation) {
    rawResponse.writeInformation(statusCode, headers);
    return;
  }

  const lines = [`HTTP/1.1 ${statusCode} ${STATUS_CODES[statusCode] ?? ''}`];
  for (const [headerName, headerValue] of Object.entries(headers)) {
    const values = Array.isArray(headerValue) ? headerValue : headerValue === undefined ? [] : [headerValue];
    for (const item of values) {
      validateHeaderName(headerName);
      validateHeaderValue(headerName, String(item));
      lines.push(`${headerName}: ${item}`);
    }
  }
  rawResponse._writeRaw(`${lines.join('\r\n')}\r\n\r\n`, 'latin1');
};

const resolveCookiePath = (res: Response): string => requestBasePath(res.req) || '/';

const markCacheCleared = (res: Response): void => {
  res.setHeader('Clear-Site-Data', '"cache"');
};

export const clearCookie = (res: Response, name: AuthCookie): Response =>
  res.clearCookie(name, { path: resolveCookiePath(res) });

const buildCookieOptionsMap = (
  res: Response,
  isSecure: boolean,
  rememberMe: boolean | undefined,
): Record<AuthCookie, CookieOptions> => {
  const base: CookieOptions = {
    path: resolveCookiePath(res),
    sameSite: 'lax',
    httpOnly: true,
    secure: isSecure,
    maxAge: LONG_LIVED_COOKIE_MS,
  };
  const sessionCookie: CookieOptions = {
    ...base,
    maxAge: rememberMe === false ? undefined : base.maxAge,
  };

  return {
    [AuthCookie.AuthType]: sessionCookie,
    [AuthCookie.AccessToken]: sessionCookie,
    [AuthCookie.MaintenanceToken]: { ...base, maxAge: MS_PER_DAY },
    [AuthCookie.OAuthState]: base,
    [AuthCookie.OAuthCodeVerifier]: base,
    [AuthCookie.IsAuthenticated]: { ...sessionCookie, httpOnly: false },
    [AuthCookie.SharedLinkToken]: { ...base, maxAge: MS_PER_DAY },
    [AuthCookie.TwoFactorTrust]: { ...base, maxAge: TWO_FACTOR_TRUST_DAYS * MS_PER_DAY },
  };
};

export const respondWithCookie = <T>(res: Response, body: T, { isSecure, values, rememberMe }: CookieResponse): T => {
  const optionsByCookie = buildCookieOptionsMap(res, isSecure, rememberMe);

  for (const { key, value } of values) {
    res.cookie(key, value, optionsByCookie[key]);
  }
  if (values.some((entry) => entry.key === AuthCookie.AccessToken)) {
    markCacheCleared(res);
  }

  return body;
};

export const respondWithoutCookie = <T>(res: Response, body: T, cookies: AuthCookie[]): T => {
  for (const name of cookies) {
    clearCookie(res, name);
  }
  if (cookies.includes(AuthCookie.AccessToken)) {
    markCacheCleared(res);
  }

  return body;
};
