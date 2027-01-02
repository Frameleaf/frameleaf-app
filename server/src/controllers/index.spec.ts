import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { controllers } from 'src/controllers/index.js';
import { LivePhotoController } from 'src/controllers/live-photo.controller.js';
import { MediaHealthController } from 'src/controllers/media-health.controller.js';
import { LivePhotoRelinkDto } from 'src/dtos/live-photo.dto.js';
import {
  MediaHealthBulkActionDto,
  MediaHealthChooseCandidatesDto,
  MediaHealthDeleteCorruptDto,
  MediaHealthListQueryDto,
  MediaHealthLocateDto,
  MediaHealthRecoverDto,
  MediaHealthSummaryQueryDto,
} from 'src/dtos/media-health.dto.js';
import { MetadataKey } from 'src/enum.js';
import { AuthenticatedOptions, getAuthenticatedOptions } from 'src/middleware/auth.guard.js';
import { RATE_LIMITS, RateLimitRule } from 'src/middleware/rate-limit.guard.js';

type RouteDescriptor = {
  signature: string;
  handlerLabel: string;
  path: string;
  auth: ReturnType<typeof getAuthenticatedOptions>;
  originalTransfer: boolean;
  remoteSignInExempt: boolean;
  homeNetworkOnly: boolean;
  rateLimit: RateLimitRule | undefined;
};

const PUBLIC_ADMIN_BOOTSTRAP_ROUTES = new Set([
  'GET admin/maintenance/status',
  'POST admin/database-backups/start-restore',
  'POST admin/maintenance/login',
]);

const NON_PREFIXED_ADMIN_ROUTES = new Set([
  'DELETE desktop/helpers/:id',
  'DELETE libraries/:id',
  'DELETE libraries/:id/scan',
  'DELETE ml-destinations/:id',
  'DELETE ml-destinations/:id/consent',
  'DELETE queues/:name/jobs',
  'DELETE server/library-setup/progress',
  'GET eagle-imports/libraries',
  'GET enrichment/options',
  'GET icloud-sync/connections/activity',
  'GET icloud-sync/connections/stats',
  'GET import-connections/statistics',
  'GET jobs',
  'GET jobs/runs',
  'GET jobs/runs/:id/failures',
  'GET jobs/runs/:id/items',
  'GET libraries',
  'GET libraries/:id',
  'GET libraries/:id/removal',
  'GET libraries/:id/statistics',
  'GET libraries/folder-album-suggestions',
  'GET libraries/managed-uploads',
  'GET media-operations/statistics',
  'GET ml-destinations',
  'GET ml-destinations/:id',
  'GET ml-destinations/:id/restoration-models',
  'GET ml-destinations/processing-order',
  'GET ml-destinations/routes',
  'GET queues',
  'GET queues/:name',
  'GET queues/:name/internal-jobs',
  'GET queues/:name/jobs',
  'GET queues/:name/statistics',
  'GET queues/overview',
  'GET server/library-setup/manager-access',
  'GET server/library-setup/progress',
  'GET server/statistics',
  'GET system-config',
  'GET system-config/config-file/activation',
  'GET system-config/defaults',
  'GET system-config/image-description/requeue-estimate',
  'GET system-config/machine-learning/hardware',
  'GET system-config/smart-albums/reevaluate-estimate',
  'GET system-config/storage-template-options',
  'GET system-metadata/admin-onboarding',
  'GET system-metadata/frameleaf-setup',
  'GET system-metadata/frameleaf-setup/library',
  'GET system-metadata/frameleaf-setup/storage',
  'GET system-metadata/reverse-geocoding-state',
  'GET system-metadata/version-check-state',
  'GET takeout/roots',
  'GET takeout/roots/:rootId/folders',
  'GET users/me/cloud-backup/setup',
  'PATCH libraries/:id',
  'POST eagle-imports',
  'POST eagle-imports/check',
  'POST enrichment/preview',
  'POST jobs',
  'POST jobs/runs/:id/failures',
  'POST jobs/runs/:id/release',
  'POST libraries',
  'POST libraries/:id/removal',
  'POST libraries/:id/scan',
  'POST libraries/:id/scan/every-file',
  'POST libraries/:id/validate',
  'POST ml-destinations',
  'POST ml-destinations/:id/probe',
  'POST preservation/server-packages',
  'POST queues/:name/jobs/:id/retry',
  'POST queues/:name/jobs/:id/start',
  'POST queues/:name/jobs/retry-failed',
  'POST queues/:name/jobs/run-one',
  'POST queues/problems',
  'POST server/library-setup/begin',
  'POST server/version-check',
  'POST system-config/config-file/reload',
  'POST system-config/image-description/defer-requeue',
  'POST system-config/image-description/requeue',
  'POST system-config/smart-albums/reevaluate',
  'POST system-metadata/admin-onboarding',
  'POST system-metadata/frameleaf-setup/finish',
  'PUT desktop/affinity',
  'PUT desktop/devices/:id/household',
  'PUT desktop/devices/:id/transcode',
  'PUT jobs/:name',
  'PUT libraries/:id',
  'PUT ml-destinations/:id',
  'PUT ml-destinations/:id/consent',
  'PUT ml-destinations/placements',
  'PUT ml-destinations/processing-order',
  'PUT ml-destinations/processing-order/:workload',
  'PUT ml-destinations/routes/:workload',
  'PUT queues',
  'PUT queues/:name',
  'PUT server/library-setup/progress',
  'PUT speech/work',
  'PUT system-config',
  'PUT system-metadata/frameleaf-setup',
]);

const EXPECTED_SHARED_LINK_ROUTES = new Set([
  'DELETE assets/:id/video/stream/:sessionId',
  'GET albums/:id',
  'GET albums/:id/items',
  'GET albums/:id/map-markers',
  'GET albums/:id/people',
  'GET albums/:id/text-cards',
  'GET assets/:id',
  'GET assets/:id/annotations',
  'GET assets/:id/content-credentials',
  'GET assets/:id/filmstrip',
  'GET assets/:id/filmstrip/sprite',
  'GET assets/:id/font',
  'GET assets/:id/metadata/all',
  'GET assets/:id/original',
  'GET assets/:id/palette',
  'GET assets/:id/thumbnail',
  'GET assets/:id/video/playback',
  'GET assets/:id/video/stream/:sessionId/:variantIndex/:filename',
  'GET assets/:id/video/stream/:sessionId/:variantIndex/playlist.m3u8',
  'GET assets/:id/video/stream/main.m3u8',
  'GET assets/:id/waveform',
  'GET search/landmarks/:id/icon',
  'GET shared-links/me',
  'GET timeline/bucket',
  'GET timeline/buckets',
  'GET timeline/dates-to-check',
  'GET timeline/highlights',
  'GET timeline/ordered',
  'POST assets',
  'POST download/archive',
  'POST download/info',
  'POST search/metadata',
  'POST shared-links/login',
]);

const EXPECTED_ORIGINAL_TRANSFER_ROUTES = new Set([
  'GET admin/database-backups/:filename',
  'GET admin/found-files/files/:id/file',
  'GET admin/found-files/leftovers/archive',
  'GET admin/found-files/wont-open/archive',
  'GET admin/integrity/report/:id/file',
  'GET albums/:id/desktop-offline/originals/:assetId',
  'GET assets/:id/companions/:kind',
  'GET assets/:id/develop/revisions/:revisionId/file',
  'GET assets/:id/edit-versions/:versionId/download',
  'GET assets/:id/original',
  'GET assets/:id/restorations/:restorationId/file',
  'GET develop-batches/:id/download',
  'GET media-health/files/:id/kept-file',
  'GET memories/exports/:id/download',
  'GET preservation/packages/:id/download',
  'GET same-photo/files/:id/file',
  'GET studio/bundles/exports/:id/download',
  'GET studio/exports/:id/download',
  'GET studio/exports/:id/subtitle',
  'POST download/archive',
  'POST preservation/packages/:id/desktop-copy',
  'POST studio/projects/:id/send-back/archive',
]);

const RELAY_ALLOWED_MEDIA_ROUTES = [
  'GET assets/:id/filmstrip',
  'GET assets/:id/filmstrip/sprite',
  'GET assets/:id/thumbnail',
  'GET assets/:id/video/playback',
  'GET assets/:id/video/stream/main.m3u8',
  'GET assets/:id/waveform',
  'GET people/:id/thumbnail',
  'GET preservation/packages/:id/manifest',
  'GET users/:id/profile-image',
];

const EXPECTED_RATE_LIMIT_POLICY: Record<string, RateLimitRule> = {
  'POST auth/login': RATE_LIMITS.login,
  'PUT auth/pin-code': RATE_LIMITS.login,
  'DELETE auth/pin-code': RATE_LIMITS.login,
  'POST auth/login/two-factor': RATE_LIMITS.twoFactorLogin,
  'POST auth/step-up': RATE_LIMITS.stepUp,
  'POST auth/two-factor/setup': RATE_LIMITS.twoFactorChange,
  'POST auth/two-factor/enable': RATE_LIMITS.twoFactorChange,
  'DELETE auth/two-factor': RATE_LIMITS.twoFactorChange,
  'POST auth/two-factor/recovery-codes': RATE_LIMITS.twoFactorChange,
  'POST auth/two-factor/move': RATE_LIMITS.twoFactorChange,
  'POST auth/two-factor/move/confirm': RATE_LIMITS.twoFactorChange,
  'POST auth/passkeys/login': RATE_LIMITS.login,
  'POST auth/passkeys/login/options': RATE_LIMITS.passkeyLoginOptions,
  'POST auth/passkeys/register/options': RATE_LIMITS.passkeyChange,
  'POST auth/passkeys/register': RATE_LIMITS.passkeyChange,
  'POST auth/change-password': RATE_LIMITS.login,
  'POST auth/password-link/check': RATE_LIMITS.login,
  'POST auth/password-link': RATE_LIMITS.login,
  'POST auth/admin-sign-up': RATE_LIMITS.frameleafSetup,
  'POST auth/phone-code': RATE_LIMITS.phoneSignInCode,
  'POST auth/phone-code/redeem': RATE_LIMITS.phoneSignInCodeRedeem,
  'POST server/setup/link': RATE_LIMITS.frameleafSetup,
  'POST server/setup/admin': RATE_LIMITS.frameleafSetup,
  'POST admin/database-backups/start-restore': RATE_LIMITS.frameleafSetup,
  'POST oauth/callback': RATE_LIMITS.oauthCallback,
  'POST oauth/link': RATE_LIMITS.oauthCallback,
  'POST oauth/frameleaf/authorize': RATE_LIMITS.frameleafSignIn,
  'POST oauth/frameleaf/callback': RATE_LIMITS.frameleafSignIn,
  'POST oauth/frameleaf/exchange': RATE_LIMITS.frameleafSignIn,
  'POST oauth/frameleaf/step-up': RATE_LIMITS.frameleafSignIn,
  'POST oauth/frameleaf/handoff': RATE_LIMITS.frameleafSignIn,
  'POST oauth/frameleaf/handoff/redeem': RATE_LIMITS.frameleafSignIn,
  'GET oauth/frameleaf/link': RATE_LIMITS.frameleafSignIn,
  'POST oauth/frameleaf/link': RATE_LIMITS.frameleafSignIn,
  'POST oauth/frameleaf/link/confirm': RATE_LIMITS.frameleafSignIn,
  'DELETE oauth/frameleaf/link': RATE_LIMITS.frameleafSignIn,
  'POST browser-extension/sign-in/start': RATE_LIMITS.extensionSignIn,
  'POST browser-extension/sign-in/authorize': RATE_LIMITS.extensionSignIn,
  'POST browser-extension/sign-in/exchange': RATE_LIMITS.extensionSignIn,
  'GET oauth/apps/authorize': RATE_LIMITS.oauthAppAuthorize,
  'POST oauth/apps/authorize/start': RATE_LIMITS.oauthAppAuthorize,
  'POST oauth/apps/authorize': RATE_LIMITS.oauthAppAuthorize,
  'POST oauth/apps/token': RATE_LIMITS.oauthAppToken,
  'POST oauth/apps/revoke': RATE_LIMITS.oauthAppToken,
  'POST oauth/apps/register': RATE_LIMITS.oauthAppRegister,
  'GET mcp': RATE_LIMITS.mcp,
  'GET mcp/assistant': RATE_LIMITS.mcp,
  'POST mcp': RATE_LIMITS.mcp,
  'POST mcp/assistant': RATE_LIMITS.mcp,
  'GET mcp/preview': RATE_LIMITS.mcp,
  'POST shared-links/login': RATE_LIMITS.sharedLinkLogin,
  'POST photography/galleries/:id/selfie-search': {
    bucket: 'photography-selfie-search',
    limit: 100,
    windowSeconds: 3600,
  },
  'POST photography/galleries/:id/session': {
    bucket: 'photography-gallery-session',
    limit: 30,
    windowSeconds: 600,
  },
  'PUT admin/license/activate': RATE_LIMITS.licenseActivation,
  'PUT admin/license/certificate': RATE_LIMITS.licenseActivation,
  'POST admin/license/checkout': RATE_LIMITS.licenseActivation,
  'PUT users/me/license': RATE_LIMITS.licenseActivation,
  'POST license/link-code': RATE_LIMITS.licenseActivation,
  'POST admin/cloud/link': RATE_LIMITS.linkStart,
  'POST admin/cloud/link/account': RATE_LIMITS.accountLink,
  'POST admin/cloud/link/account/verify': RATE_LIMITS.accountLink,
  'POST help/ask': RATE_LIMITS.helpAsk,
  'POST server/identity/challenge': { bucket: 'server-identity-challenge', limit: 120, windowSeconds: 60 },
  'POST photography/studios/:site/inquiries': RATE_LIMITS.studioInquiry,
  'POST prints/orders': RATE_LIMITS.printOrder,
  'POST prints/projects/:id/render': RATE_LIMITS.printPreview,
  'GET prints/designs/:id/proof': RATE_LIMITS.printProof,
  'POST photography/galleries/:id/print-orders': RATE_LIMITS.galleryPrintOrder,
  'POST auth/account-requests': RATE_LIMITS.accountRequest,
  'GET photography/unsubscribe/:token': { bucket: 'photography-unsubscribe', limit: 60, windowSeconds: 60 },
  'POST photography/unsubscribe/:token': { bucket: 'photography-unsubscribe', limit: 60, windowSeconds: 60 },
  'GET photography/sign/:token': { bucket: 'photography-contract-sign', limit: 60, windowSeconds: 60 },
  'POST photography/sign/:token': { bucket: 'photography-contract-sign', limit: 60, windowSeconds: 60 },
  'GET photography/sign/:token/pdf': { bucket: 'photography-contract-sign', limit: 60, windowSeconds: 60 },
  'GET photography/pay/:slug': { bucket: 'photography-pay-page', limit: 120, windowSeconds: 600 },
  'GET photography/pay/:slug/payments/:paymentId': { bucket: 'photography-pay-page', limit: 120, windowSeconds: 600 },
  'POST photography/pay/:slug/checkout': { bucket: 'photography-pay-checkout', limit: 20, windowSeconds: 600 },
  'GET photography/studios/:site/booking-types': {
    bucket: 'photography-booking-types',
    limit: 120,
    windowSeconds: 600,
  },
  'POST photography/studios/:site/bookings': RATE_LIMITS.studioInquiry,
  'GET photography/invoices/view/:token': { bucket: 'photography-invoice-page', limit: 120, windowSeconds: 600 },
  'GET photography/invoices/view/:token/pdf': { bucket: 'photography-invoice-page', limit: 120, windowSeconds: 600 },
  'GET photography/invoices/view/:token/payments/:paymentId': {
    bucket: 'photography-invoice-page',
    limit: 120,
    windowSeconds: 600,
  },
  'POST photography/invoices/view/:token/checkout': {
    bucket: 'photography-invoice-checkout',
    limit: 20,
    windowSeconds: 600,
  },
  'POST frames/pair/claim': RATE_LIMITS.framePair,
  'POST frames/pair/offer': RATE_LIMITS.framePair,
  'GET frames/assets/:id/depth': RATE_LIMITS.frameRead,
  'GET frames/pair/offer/:id': RATE_LIMITS.frameRead,
  'POST frames/v1/pair/start': RATE_LIMITS.framePair,
  'POST frames/v1/pair/redeem': RATE_LIMITS.framePair,
  'POST frames/v1/pair/poll': RATE_LIMITS.frameRead,
  'GET frames/v1/feed': RATE_LIMITS.frameRead,
  'GET frames/v1/look': RATE_LIMITS.frameRead,
  'GET frames/v1/assets/:id/image': RATE_LIMITS.frameRead,
};

const DESKTOP_HOME_NETWORK_ROUTES = [
  'GET albums/:id/desktop-offline',
  'GET albums/:id/desktop-offline/originals/:assetId',
  'POST albums/:id/desktop-offline-grant',
  'POST albums/:id/desktop-offline/redeem',
  'POST preservation/packages/:id/desktop-copy',
  'POST preservation/packages/:id/desktop-copy-grant',
];

const hasAdminPermissionPrefix = (permission: AuthenticatedOptions['permission']): boolean =>
  typeof permission === 'string' && permission.startsWith('admin');

const collectRouteMetadata = (): RouteDescriptor[] => {
  const reflector = new Reflector();

  return controllers.flatMap((ControllerClass) => {
    const controllerPrefix = reflector.get<string>(PATH_METADATA, ControllerClass);

    return Object.getOwnPropertyNames(ControllerClass.prototype).flatMap((methodName) => {
      const handler = Object.getOwnPropertyDescriptor(ControllerClass.prototype, methodName)?.value;
      if (typeof handler !== 'function') {
        return [];
      }

      const httpMethodEnum = reflector.get<RequestMethod | undefined>(METHOD_METADATA, handler);
      if (httpMethodEnum === undefined) {
        return [];
      }

      const verb = RequestMethod[httpMethodEnum];
      const rawPaths = reflector.get<string | string[]>(PATH_METADATA, handler);

      return [rawPaths].flat().map((segment) => {
        const path = [controllerPrefix, segment].filter((part) => part !== '/').join('/');
        return {
          signature: `${verb} ${path}`,
          handlerLabel: `${ControllerClass.name}.${methodName} (${verb} /${path})`,
          path,
          auth: getAuthenticatedOptions(reflector, handler),
          originalTransfer: reflector.get<boolean | undefined>(MetadataKey.OriginalTransfer, handler) === true,
          remoteSignInExempt: reflector.get<boolean | undefined>(MetadataKey.RemoteSignInExempt, handler) === true,
          homeNetworkOnly:
            reflector.getAllAndOverride<boolean | undefined>(MetadataKey.HomeNetworkOnly, [
              handler,
              ControllerClass,
            ]) === true,
          rateLimit: reflector.get<RateLimitRule | undefined>(MetadataKey.RateLimit, handler),
        };
      });
    });
  });
};

describe('Controller route metadata audit', () => {
  const allRoutes = collectRouteMetadata();

  it('declares authentication metadata on every registered handler', () => {
    const missingAuth = allRoutes.filter((route) => route.auth === undefined).map((route) => route.handlerLabel);

    expect(missingAuth).toEqual([]);
  });

  it('restricts non-admin access under admin/ strictly to bootstrap routes', () => {
    const nonAdminUnderAdmin = allRoutes
      .filter((route) => (route.path === 'admin' || route.path.startsWith('admin/')) && !route.auth?.admin)
      .map((route) => route.signature);

    expect(new Set(nonAdminUnderAdmin)).toEqual(PUBLIC_ADMIN_BOOTSTRAP_ROUTES);
  });

  it('matches the inventory of admin-only routes outside admin/', () => {
    const adminOutsidePrefix = allRoutes
      .filter((route) => route.auth?.admin && route.path !== 'admin' && !route.path.startsWith('admin/'))
      .map((route) => route.signature);

    expect(new Set(adminOutsidePrefix)).toEqual(NON_PREFIXED_ADMIN_ROUTES);
  });

  it('requires admin: true whenever a handler specifies an admin.* permission', () => {
    const mismatched = allRoutes
      .filter((route) => hasAdminPermissionPrefix(route.auth?.permission) && !route.auth?.admin)
      .map((route) => route.handlerLabel);

    expect(mismatched).toEqual([]);
  });

  it('matches the inventory of shared-link accessible routes', () => {
    const sharedRoutes = allRoutes.filter((route) => route.auth?.sharedLink).map((route) => route.signature);

    expect(new Set(sharedRoutes)).toEqual(EXPECTED_SHARED_LINK_ROUTES);
  });

  it('limits shared-link password cookie exemptions to landing and login routes', () => {
    const passwordExempt = allRoutes
      .filter((route) => route.auth?.sharedLinkPassword === false)
      .map((route) => route.signature);

    expect(new Set(passwordExempt)).toEqual(new Set(['GET shared-links/me', 'POST shared-links/login']));
  });

  it('keeps photography campaign management authenticated while keeping token unsubscribe public', () => {
    const campaignRoutes = allRoutes.filter((route) => route.path.startsWith('photography/campaigns'));
    expect(campaignRoutes.length).toBeGreaterThan(0);
    expect(campaignRoutes.filter((route) => route.auth?.public)).toEqual([]);

    const unsubscribeRoutes = allRoutes.filter((route) => route.path === 'photography/unsubscribe/:token');
    expect(unsubscribeRoutes.map((route) => route.signature).toSorted()).toEqual([
      'GET photography/unsubscribe/:token',
      'POST photography/unsubscribe/:token',
    ]);
    expect(unsubscribeRoutes.every((route) => route.auth?.public)).toBe(true);
  });

  it('keeps photography contract management authenticated while keeping token signing links public', () => {
    const managementRoutes = allRoutes.filter((route) => /^photography\/contract(s|-templates)/.test(route.path));
    expect(managementRoutes.length).toBeGreaterThan(0);
    expect(managementRoutes.filter((route) => route.auth?.public)).toEqual([]);

    const signingRoutes = allRoutes.filter((route) => route.path.startsWith('photography/sign/'));
    expect(signingRoutes.map((route) => route.signature).toSorted()).toEqual([
      'GET photography/sign/:token',
      'GET photography/sign/:token/pdf',
      'POST photography/sign/:token',
    ]);
    expect(signingRoutes.every((route) => route.auth?.public)).toBe(true);
  });

  it('tags exact original/archive/backup transfer routes while keeping relay media routes open', () => {
    const markedTransfers = allRoutes.filter((route) => route.originalTransfer).map((route) => route.signature);

    expect(new Set(markedTransfers)).toEqual(EXPECTED_ORIGINAL_TRANSFER_ROUTES);
    for (const signature of RELAY_ALLOWED_MEDIA_ROUTES) {
      expect(allRoutes.find((route) => route.signature === signature)).toMatchObject({
        originalTransfer: false,
        homeNetworkOnly: false,
      });
    }
  });

  it('exempts only logout and step-up from remote sign-in enforcement', () => {
    const exempt = allRoutes
      .filter((route) => route.remoteSignInExempt)
      .map((route) => route.signature)
      .toSorted();

    expect(exempt).toEqual(['POST auth/logout', 'POST auth/step-up']);
  });

  it('confines render-worker and desktop local transfer routes to the home network', () => {
    const workerRoutes = allRoutes.filter((route) => route.path.startsWith('render-workers/'));
    expect(workerRoutes.map((route) => route.signature)).toContain('GET render-workers/operations/:id/inputs/:grant');
    expect(workerRoutes.filter((route) => !route.homeNetworkOnly)).toEqual([]);

    const nonWorkerLocalRoutes = allRoutes
      .filter((route) => route.homeNetworkOnly && !route.path.startsWith('render-workers/'))
      .map((route) => route.signature)
      .toSorted();

    expect(nonWorkerLocalRoutes).toEqual(DESKTOP_HOME_NETWORK_ROUTES);
  });

  it('enforces the exact rate-limit rule table across all controllers', () => {
    const activeLimits = Object.fromEntries(
      allRoutes.filter((route) => route.rateLimit).map((route) => [route.signature, route.rateLimit]),
    );

    expect(activeLimits).toEqual(EXPECTED_RATE_LIMIT_POLICY);
  });
});

describe('Request DTO design:paramtypes reflection metadata', () => {
  it.each([
    [MediaHealthController, 'list', MediaHealthListQueryDto],
    [MediaHealthController, 'getSummary', MediaHealthSummaryQueryDto],
    [MediaHealthController, 'locateMissing', MediaHealthLocateDto],
    [MediaHealthController, 'chooseCandidates', MediaHealthChooseCandidatesDto],
    [MediaHealthController, 'recoverDamaged', MediaHealthRecoverDto],
    [MediaHealthController, 'relinkMissing', MediaHealthBulkActionDto],
    [MediaHealthController, 'dismiss', MediaHealthBulkActionDto],
    [MediaHealthController, 'deleteCorrupt', MediaHealthDeleteCorruptDto],
    [LivePhotoController, 'relinkLivePhotos', LivePhotoRelinkDto],
  ] as const)('preserves runtime DTO constructor metadata for %s.%s', (ControllerClass, handlerName, expectedDto) => {
    // eslint-disable-next-line unicorn/no-nonstandard-builtin-properties
    expect(Reflect.getMetadata('design:paramtypes', ControllerClass.prototype, handlerName)[1]).toBe(expectedDto);
  });
});
