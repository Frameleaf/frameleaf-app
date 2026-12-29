import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { NextFunction, Request, Response } from 'express';
import { Observable, finalize } from 'rxjs';
import type { AuthRequest } from 'src/middleware/auth.guard.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';

const MAX_LOGGED_ARRAY_ITEMS = 100;
const MAX_URI_DECODE_PASSES = 4;
const MASK_TOKEN = '********';

const SECRET_SUBSTRING_PATTERN =
  /password|passphrase|pincode|token|secret|apikey|privatekey|sessionkey|codeverifier|licen[cs]ekey|linkcode|recovery(?:key|code|kit|phrase|seed)|keyring|(?:wrap(?:ping)?|bucket|encryption|master|root)key/;

const EXACT_SECRET_KEYS = new Set(['key', 'keys', 'code', 'state', 'slug', 'appleid', 'pollid']);

const DIRECT_UPLOAD_PATH = /^\/(?:api\/)?assets\/uploads\/[^/]+\/direct\/?(?:[?#]|$)/i;
const REDACT_ALL_QUERY_PATHS =
  /^\/(?:api\/)?(?:link|admin\/license|license|users\/me\/license|mcp\/preview|connect)(?:[/?#]|$)/i;
const SKIP_BODY_LOG_PATHS =
  /^\/(?:api\/)?(?:connect(?:\/.*)?|mcp(?:\/assistant)?|admin\/(?:cloud\/backup\/(?:check|setup|escrow|key(?:\/.*)?)|buddy-backup\/key(?:\/.*)?|config\/credentials\/[^/]+)|assets\/[^/]+\/note)\/?$/i;

const PATH_TOKEN_PATTERNS = [
  /^(\/(?:api\/)?connect\/renditions\/)[^/?#]+/i,
  /^(\/(?:api\/)?cast\/)[^/?#]+/i,
  /^(\/(?:api\/)?render-workers\/operations\/[^/?#]+\/inputs\/)[^/?#]+/i,
  /^(\/(?:api\/)?photography\/galleries\/[^/?#]+\/zip\/)[^/?#]+/i,
  /^(\/(?:api\/)?shared-links\/direct\/(?:s|key)\/)[^/?#]+/i,
] as const;

const OPAQUE_ID_SEGMENT = /^(?=[^/]*\d)[\w-]{20,}$/;
const API_PREFIX_PATTERN = /^\/api(?:[/?#]|$)/i;
const HEALTH_POLL_PATHS = /^\/api\/server\/(?:ping|version)\/?$/i;
const MEDIA_TILE_PATHS =
  /^\/api\/(?:assets\/[^/]+\/(?:thumbnail|video\/playback)|frames\/v1\/assets\/[^/]+\/image|people\/[^/]+\/thumbnail)\/?$/i;

const normalizeKeyName = (name: string): string => name.toLowerCase().replaceAll(/[^a-z0-9]/g, '');

const isSensitiveField = (name: string): boolean => {
  const canonical = normalizeKeyName(name);
  return SECRET_SUBSTRING_PATTERN.test(canonical) || EXACT_SECRET_KEYS.has(canonical);
};

const stripQueryAndFragment = (url: string): string => {
  const index = url.search(/[?#]/);
  return index === -1 ? url : `${url.slice(0, index)}?${MASK_TOKEN}`;
};

const maskPathSecrets = (url: string): string => {
  for (const pattern of PATH_TOKEN_PATTERNS) {
    if (pattern.test(url)) {
      return url.replace(pattern, (_match, prefix: string) => `${prefix}${MASK_TOKEN}`);
    }
  }
  return url;
};

const iterativelyDecodeSegment = (rawSegment: string): string | undefined => {
  let current = rawSegment;
  for (let pass = 0; pass <= MAX_URI_DECODE_PASSES; pass++) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(current);
    } catch {
      return undefined;
    }
    if (decoded === current) {
      return current;
    }
    if (pass === MAX_URI_DECODE_PASSES) {
      return undefined;
    }
    current = decoded;
  }
  return undefined;
};

const canonicalizePath = (url: string): string | undefined => {
  const suffixStart = url.search(/[?#]/);
  const pathPortion = suffixStart === -1 ? url : url.slice(0, suffixStart);
  const resolvedSegments: string[] = [];

  for (const rawPart of pathPortion.split('/')) {
    const decoded = iterativelyDecodeSegment(rawPart);
    if (decoded === undefined) {
      return undefined;
    }
    if (decoded === '' || decoded === '.') {
      continue;
    }
    if (decoded === '..') {
      resolvedSegments.pop();
      continue;
    }
    resolvedSegments.push(decoded.replaceAll(/[/?#]/g, (ch) => encodeURIComponent(ch)));
  }

  const suffix = suffixStart === -1 ? '' : url.slice(suffixStart);
  return `/${resolvedSegments.join('/')}${suffix}`;
};

export const redactLogUrl = (url: string): string => {
  const maskedUrl = maskPathSecrets(url);
  const queryIndex = maskedUrl.indexOf('?');
  if (queryIndex === -1) {
    return maskedUrl;
  }

  if (REDACT_ALL_QUERY_PATHS.test(maskedUrl) || DIRECT_UPLOAD_PATH.test(maskedUrl)) {
    return stripQueryAndFragment(maskedUrl);
  }

  const searchParams = new URLSearchParams(maskedUrl.slice(queryIndex + 1));
  let modified = false;

  for (const paramName of new Set(searchParams.keys())) {
    if (isSensitiveField(paramName)) {
      searchParams.set(paramName, MASK_TOKEN);
      modified = true;
    }
  }

  return modified ? `${maskedUrl.slice(0, queryIndex)}?${searchParams.toString()}` : maskedUrl;
};

export const requestLogPath = (url: string): string => {
  const canonical = canonicalizePath(url);
  if (canonical === undefined) {
    return `/${MASK_TOKEN}`;
  }

  const masked = maskPathSecrets(canonical);
  const suffixIndex = masked.search(/[?#]/);
  const normalizedPath = (suffixIndex === -1 ? masked : masked.slice(0, suffixIndex))
    .split('/')
    .map((segment) => (OPAQUE_ID_SEGMENT.test(segment) ? ':id' : segment))
    .join('/');

  if (suffixIndex === -1 || masked[suffixIndex] === '#') {
    return normalizedPath;
  }

  if (REDACT_ALL_QUERY_PATHS.test(masked) || DIRECT_UPLOAD_PATH.test(masked)) {
    return `${normalizedPath}?${MASK_TOKEN}`;
  }

  const queryString = masked.slice(suffixIndex + 1).split('#', 1)[0];
  const uniqueParamNames = [...new Set(new URLSearchParams(queryString).keys())];
  if (uniqueParamNames.length === 0) {
    return normalizedPath;
  }

  const redactedPairs = uniqueParamNames.map((name) => `${encodeURIComponent(name)}=${MASK_TOKEN}`).join('&');
  return `${normalizedPath}?${redactedPairs}`;
};

export const requestLogMiddleware =
  (logger: LoggingRepository, { enabled }: { enabled: boolean }) =>
  (req: Request, res: Response, next: NextFunction): void => {
    const originalUrl = req.originalUrl;
    if (!API_PREFIX_PATTERN.test(originalUrl)) {
      next();
      return;
    }

    const startedAt = performance.now();
    res.once('close', () => {
      const pathOnly = originalUrl.split(/[?#]/, 1)[0];
      const completed = res.writableFinished;
      const statusLabel = completed ? res.statusCode : 'aborted';
      const isSuccess = completed && res.statusCode < 400;
      const elapsedMs = (performance.now() - startedAt).toFixed(0);
      const userId = (req as AuthRequest).user?.user?.id;
      const userSuffix = userId ? ` user=${userId}` : '';
      const entry = `${req.method} ${requestLogPath(originalUrl)} ${statusLabel} ${elapsedMs}ms${userSuffix}`;

      if (completed && res.statusCode >= 500) {
        logger.warn(entry);
      } else if (!enabled || (isSuccess && (HEALTH_POLL_PATHS.test(pathOnly) || MEDIA_TILE_PATHS.test(pathOnly)))) {
        logger.debug(entry);
      } else {
        logger.log(entry);
      }
    });

    next();
  };

export const replacer = (key: string, value: unknown): unknown => {
  if (key && isSensitiveField(key)) {
    return MASK_TOKEN;
  }

  if (key && normalizeKeyName(key) === 'url' && typeof value === 'string') {
    return stripQueryAndFragment(value);
  }

  if (Array.isArray(value) && value.length > MAX_LOGGED_ARRAY_ITEMS) {
    return [...value.slice(0, MAX_LOGGED_ARRAY_ITEMS), `...and ${value.length - MAX_LOGGED_ARRAY_ITEMS} more`];
  }

  return value;
};

@Injectable()
export class LoggingInterceptor implements NestInterceptor {
  constructor(private logger: LoggingRepository) {
    this.logger.setContext(LoggingInterceptor.name);
  }

  intercept(context: ExecutionContext, next: CallHandler<any>): Observable<any> {
    const request = context.switchToHttp().getRequest<Request>();

    return next.handle().pipe(
      finalize(() => {
        const matchedPath: string = request.route?.path ?? request.path;
        if (
          !SKIP_BODY_LOG_PATHS.test(matchedPath) &&
          !DIRECT_UPLOAD_PATH.test(request.path) &&
          request.body &&
          Object.keys(request.body).length > 0
        ) {
          this.logger.verbose(JSON.stringify(request.body, replacer));
        }
      }),
    );
  }
}
