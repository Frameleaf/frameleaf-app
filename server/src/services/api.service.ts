import { Injectable, NotAcceptableException } from '@nestjs/common';
import { NextFunction, Request, Response } from 'express';
import { escape } from 'lodash-es';
import { readFileSync } from 'node:fs';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { AuthService } from 'src/services/auth.service.js';
import { PhotographySiteService } from 'src/services/photography-site.service.js';
import { SharedLinkService } from 'src/services/shared-link.service.js';
import { rebaseIndexHtml, requestBasePath } from 'src/utils/base-path.js';
import { OpenGraphTags } from 'src/utils/misc.js';
import { STUDIO_APP_PAGES } from 'src/utils/photography-site.js';

const METADATA_PLACEHOLDER = '<!-- metadata:tags -->';
const SHARE_KEY_ROUTE = /^\/share\/(.+)$/;
const SHARE_SLUG_ROUTE = /^\/s\/(.+)$/;
const STUDIO_SITE_ROUTE = /^\/studio\/([a-z0-9-]{1,48})\/?$/;
const ALLOW_CONSENT_ROUTE = /^\/auth\/allow-(app|extension)\/?$/;

const escapeAttr = (value: string | undefined): string => (value ? escape(value) : '');

export const render = (index: string, meta: OpenGraphTags): string => {
  const safeTitle = escapeAttr(meta.title);
  const safeDescription = escapeAttr(meta.description);
  const safeImageUrl = escapeAttr(meta.imageUrl);

  const lines = [
    '',
    `    <title>${safeTitle}</title>`,
    `    <meta name="description" content="${safeDescription}" />`,
    '',
    '    <!-- Open Graph Meta Tags -->',
    '    <meta property="og:type" content="website" />',
    `    <meta property="og:title" content="${safeTitle}" />`,
    `    <meta property="og:description" content="${safeDescription}" />`,
    `    ${safeImageUrl ? `<meta property="og:image" content="${safeImageUrl}" />` : ''}`,
  ];

  const markup = lines.join('\n');
  return index.replace(METADATA_PLACEHOLDER, () => markup);
};

const shouldBypassSsr = (request: Request, excludePaths: string[]): boolean => {
  const verb = request.method.toLowerCase();
  if (verb !== 'get' && verb !== 'head') {
    return true;
  }
  if (request.url.startsWith('/api')) {
    return true;
  }
  return excludePaths.some((prefix) => request.url.startsWith(prefix));
};

const applySecurityHeaders = (pathname: string, res: Response): void => {
  if (ALLOW_CONSENT_ROUTE.test(pathname)) {
    res.header('X-Frame-Options', 'DENY');
    res.append('Content-Security-Policy', "frame-ancestors 'none'");
  }
  if (pathname === '/link') {
    res.header('Referrer-Policy', 'no-referrer');
  }
};

@Injectable()
export class ApiService {
  constructor(
    private authService: AuthService,
    private sharedLinkService: SharedLinkService,
    private siteService: PhotographySiteService,
    private configRepository: ConfigRepository,
    private logger: LoggingRepository,
  ) {
    this.logger.setContext(ApiService.name);
  }

  ssr(excludePaths: string[]) {
    const { resourcePaths, basePath } = this.configRepository.getEnv();
    const rootDocument = this.loadIndexDocument(resourcePaths.web.indexHtml);
    const prefixedDocument = rebaseIndexHtml(rootDocument, basePath);

    return async (request: Request, res: Response, next: NextFunction) => {
      if (shouldBypassSsr(request, excludePaths)) {
        return next();
      }

      const contentType = request.accepts('text/html');
      if (!contentType) {
        throw new NotAcceptableException(
          `The route ${request.path} was requested as ${request.header('accept')}, but only returns text/html`,
        );
      }

      const activeBasePath = requestBasePath(request);
      const template = activeBasePath ? prefixedDocument : rootDocument;
      const originBase = request.host ? `${request.protocol}://${request.host}${activeBasePath}` : undefined;

      const { status, meta } = await this.resolveMetadata(request, originBase);
      const body = meta ? render(template, meta) : template;

      applySecurityHeaders(request.path, res);
      res.status(status).type(contentType).header('Cache-Control', 'no-store').send(body);
    };
  }

  private loadIndexDocument(filePath: string): string {
    try {
      return readFileSync(filePath).toString();
    } catch {
      this.logger.warn(`Unable to open ${filePath}, skipping SSR.`);
      return '';
    }
  }

  private async resolveMetadata(
    request: Request,
    originBase: string | undefined,
  ): Promise<{ status: number; meta: OpenGraphTags | null }> {
    let status = 200;
    let meta: OpenGraphTags | null = null;

    const keyMatch = SHARE_KEY_ROUTE.exec(request.url);
    if (keyMatch) {
      try {
        const auth = await this.authService.validateSharedLinkKey(keyMatch[1]);
        meta = await this.sharedLinkService.getMetadataTags(auth, originBase);
      } catch {
        status = 404;
      }
    }

    const slugMatch = SHARE_SLUG_ROUTE.exec(request.url);
    if (slugMatch) {
      try {
        const auth = await this.authService.validateSharedLinkSlug(slugMatch[1]);
        meta = await this.sharedLinkService.getMetadataTags(auth, originBase);
      } catch {
        status = 404;
      }
    }

    const studioMatch = STUDIO_SITE_ROUTE.exec(request.path);
    if (studioMatch && !STUDIO_APP_PAGES.has(studioMatch[1])) {
      try {
        meta = await this.siteService.metadataTags(studioMatch[1], originBase);
      } catch {
        status = 404;
      }
    }

    return { status, meta };
  }
}
