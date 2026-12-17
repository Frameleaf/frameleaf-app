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

const UNAUTHENTICATED_ADMIN_ROUTES = new Set([
  'GET admin/maintenance/status',
  'POST admin/maintenance/login',
  'POST admin/database-backups/start-restore',
]);

/** Admin-only routes that live outside `admin/`, i.e. `@Authenticated({ admin: true })` */
const ADMIN_ROUTES = new Set([
  'DELETE libraries/:id',
  'DELETE libraries/:id/scan',
  'GET libraries/:id/removal',
  'GET libraries/managed-uploads',
  'GET import-connections/statistics',
  'POST libraries/:id/removal',
  'GET desktop/accounts/:id/approval',
  'DELETE desktop/helpers/:id',
  'GET enrichment/options',
  // FL-1294: how many syncs are unfinished across every account, for the warning before turning iCloud Photos off.
  'GET icloud-sync/connections/activity',
  'POST enrichment/preview',
  'DELETE ml-destinations/:id',
  'DELETE ml-destinations/:id/consent',
  'GET ml-destinations',
  'GET ml-destinations/:id',
  // Asks a worker which restoration models it holds; admin like the other destination reads (FL-114).
  'GET ml-destinations/:id/restoration-models',
  'GET ml-destinations/routes',
  'POST ml-destinations',
  'POST ml-destinations/:id/probe',
  'PUT ml-destinations/:id',
  'PUT ml-destinations/:id/consent',
  'PUT ml-destinations/routes/:workload',
  // FL-456: the processing order is admin configuration like the routes it replaces.
  'GET ml-destinations/processing-order',
  'PUT ml-destinations/processing-order',
  'PUT ml-destinations/processing-order/:workload',
  'GET system-config/image-description/requeue-estimate',
  'GET system-config/machine-learning/hardware',
  'GET system-config/smart-albums/reevaluate-estimate',
  'POST server/version-check',
  // The server owner's (administrator's) cloud backup setup progress, polled without PIN elevation (FL-234).
  'GET users/me/cloud-backup/setup',
  'POST system-config/image-description/defer-requeue',
  'POST system-config/image-description/requeue',
  'POST system-config/smart-albums/reevaluate',
  'DELETE queues/:name/jobs',
  'GET jobs',
  'GET jobs/runs',
  'GET jobs/runs/:id/failures',
  'GET jobs/runs/:id/items',
  'GET libraries',
  'GET libraries/:id',
  'GET libraries/:id/statistics',
  'GET libraries/folder-album-suggestions',
  'GET media-operations/statistics',
  'GET queues',
  'GET queues/:name',
  'GET queues/:name/jobs',
  'GET queues/:name/statistics',
  // FL-1486: Background work › Advanced.
  'GET queues/overview',
  'DELETE server/library-setup/progress',
  'GET server/library-setup/manager-access',
  'GET server/library-setup/progress',
  'GET server/statistics',
  'GET system-config',
  'GET system-config/config-file/activation',
  'POST system-config/config-file/reload',
  'GET system-config/defaults',
  'GET system-config/storage-template-options',
  'GET system-metadata/admin-onboarding',
  // FL-176: first-run setup for an existing library, owned by the administrator.
  'GET system-metadata/frameleaf-setup',
  'GET system-metadata/frameleaf-setup/library',
  'GET system-metadata/frameleaf-setup/storage',
  'GET system-metadata/reverse-geocoding-state',
  'GET system-metadata/version-check-state',
  // Lists the server's permitted import folders; only an administrator may point an import at one.
  'GET takeout/roots',
  'GET takeout/roots/:rootId/folders',
  // FL-653: an Eagle library in a permitted import folder is an administrator's choice, as for takeout.
  'GET eagle-imports/libraries',
  'POST eagle-imports',
  'POST eagle-imports/check',
  'PATCH libraries/:id',
  'POST jobs',
  'POST jobs/runs/:id/failures',
  'POST jobs/runs/:id/release',
  'POST libraries',
  'POST libraries/:id/scan',
  // FL-539: Check every file again
  'POST libraries/:id/scan/every-file',
  'POST libraries/:id/validate',
  'POST preservation/server-packages',
  // FL-71: the Job manager's Retry failed.
  'POST queues/:name/jobs/:id/retry',
  'POST queues/:name/jobs/:id/start',
  'POST queues/:name/jobs/retry-failed',
  'POST queues/:name/jobs/run-one',
  'POST queues/problems',
  'POST server/library-setup/begin',
  'POST system-metadata/admin-onboarding',
  'POST system-metadata/frameleaf-setup/finish',
  'PUT desktop/accounts/:id/approval',
  'PUT desktop/affinity',
  // FL-1484: an administrator lets a computer work on everyone's photos at home
  'PUT desktop/devices/:id/household',
  'PUT desktop/devices/:id/transcode',
  'PUT jobs/:name',
  'PUT libraries/:id',
  'PUT queues/:name',
  'PUT server/library-setup/progress',
  'PUT system-config',
  'PUT system-metadata/frameleaf-setup',
]);

/** Routes a shared link (`?key=`) is allowed to reach, i.e. `@Authenticated({ sharedLink: true })` */
const SHARED_LINK_ROUTES = new Set([
  'DELETE assets/:id/video/stream/:sessionId',
  'GET albums/:id',
  // Boards: a shared collection lists its files and saved links together
  'GET albums/:id/items',
  'GET albums/:id/map-markers',
  'GET albums/:id/people',
  'GET albums/:id/text-cards',
  'GET assets/:id',
  // Studio timeline filmstrips and waveforms follow the thumbnail's access
  'GET assets/:id/filmstrip',
  'GET assets/:id/filmstrip/sprite',
  'GET assets/:id/original',
  // the viewer's colours follow the thumbnail's access
  // Boards annotations follow the picture's access, as its palette does (FL-652)
  'GET assets/:id/annotations',
  // A font's facts follow the item's access; the font file itself still needs the link's download permission (FL-1359)
  'GET assets/:id/font',
  // FL-804: C2PA Content Credentials follow shared-link metadata visibility (hidden when showExif is false)
  'GET assets/:id/content-credentials',
  'GET assets/:id/metadata/all',
  'GET assets/:id/palette',
  'GET assets/:id/thumbnail',
  'GET assets/:id/video/playback',
  'GET assets/:id/waveform',
  'GET assets/:id/video/stream/:sessionId/:variantIndex/:filename',
  'GET assets/:id/video/stream/:sessionId/:variantIndex/playlist.m3u8',
  'GET assets/:id/video/stream/main.m3u8',
  // FL-2120: a place's brand icon from the public icon pack, the same for everyone; it says nothing about the library
  'GET search/landmarks/:id/icon',
  'GET shared-links/me',
  'GET timeline/bucket',
  'GET timeline/buckets',
  'GET timeline/dates-to-check',
  // FL-33: curated cards for the same album-scoped request as the buckets; places follow showExif
  'GET timeline/highlights',
  // FL-869: an album's custom order; the service refuses file name and rating sorts to links that hide EXIF
  'GET timeline/ordered',
  'POST assets',
  'POST download/archive',
  'POST download/info',
  'POST search/metadata',
  'POST shared-links/login',
]);

/**
 * FL-161: the routes that send originals, archives or database backups, refused over the relay unless
 * an administrator allows them. Thumbnails, previews and playback are deliberately not here.
 */
const ORIGINAL_TRANSFER_ROUTES = new Set([
  'GET albums/:id/desktop-offline/originals/:assetId',
  'GET assets/:id/companions/:kind',
  'GET assets/:id/original',
  'GET develop-batches/:id/download',
  'POST download/archive',
  'GET admin/database-backups/:filename',
  'GET preservation/packages/:id/download',
  'POST preservation/packages/:id/desktop-copy',
  // full-resolution masters, bundles, renders and archives, as large as originals
  'GET assets/:id/edit-versions/:versionId/download',
  'GET studio/bundles/exports/:id/download',
  'GET studio/exports/:id/download',
  // the owner-private subtitle sibling shares the export's relay refusal
  'GET studio/exports/:id/subtitle',
  // FL-1566: a Studio project with its originals, for another editor
  'POST studio/projects/:id/send-back/archive',
  'GET memories/exports/:id/download',
  // the flagged file itself, usually an original
  'GET admin/integrity/report/:id/file',
  // FL-1537: a photo found on the drive, sent whole for its picture
  'GET admin/found-files/files/:id/file',
  // FL-1579: the found files that won't open, as they are, in one archive
  'GET admin/found-files/wont-open/archive',
  // FL-1337: the damaged original a repair kept
  'GET media-health/files/:id/kept-file',
  // can stream a full-resolution edited master or restored result (the viewer's own full-size view
  // of a chosen restoration falls back to its preview through the relay)
  'GET assets/:id/develop/revisions/:revisionId/file',
  'GET assets/:id/restorations/:restorationId/file',
]);

/**
 * FL-161: media routes deliberately left available through the relay: what a viewer needs to browse
 * and play (thumbnails and previews; a full-size view falls back to the preview there), and small
 * derived files.
 */
const RELAY_MEDIA_ROUTES = [
  'GET assets/:id/filmstrip',
  'GET assets/:id/filmstrip/sprite',
  'GET assets/:id/thumbnail',
  'GET assets/:id/video/playback',
  'GET assets/:id/video/stream/main.m3u8',
  'GET people/:id/thumbnail',
  'GET preservation/packages/:id/manifest',
  'GET assets/:id/waveform',
  'GET users/:id/profile-image',
];

/** FL-161: the rate-limited sign-in and Frameleaf Cloud routes, by rule. */
const RATE_LIMITED_ROUTES: Record<string, RateLimitRule> = {
  'POST auth/login': RATE_LIMITS.login,
  // Changing or removing the PIN takes the password or the current PIN: bounded per address like a sign-in.
  'PUT auth/pin-code': RATE_LIMITS.login,
  'DELETE auth/pin-code': RATE_LIMITS.login,
  // FL-793: the code step after a right password, and two-step sign-in changes (password proof)
  'POST auth/login/two-factor': RATE_LIMITS.twoFactorLogin,
  // unified sign-in: the authenticator's answer to a verification_required
  'POST auth/step-up': RATE_LIMITS.stepUp,
  'POST auth/two-factor/setup': RATE_LIMITS.twoFactorChange,
  'POST auth/two-factor/enable': RATE_LIMITS.twoFactorChange,
  'DELETE auth/two-factor': RATE_LIMITS.twoFactorChange,
  'POST auth/two-factor/recovery-codes': RATE_LIMITS.twoFactorChange,
  'POST auth/two-factor/move': RATE_LIMITS.twoFactorChange,
  'POST auth/two-factor/move/confirm': RATE_LIMITS.twoFactorChange,
  // FL-836: a passkey sign-in counts like a password sign-in; adding one may take the password
  'POST auth/passkeys/login': RATE_LIMITS.login,
  'POST auth/passkeys/login/options': RATE_LIMITS.passkeyLoginOptions,
  'POST auth/passkeys/register/options': RATE_LIMITS.passkeyChange,
  'POST auth/passkeys/register': RATE_LIMITS.passkeyChange,
  // FL-538: a choose-a-password link is checked and used without signing in, bounded like a sign-in.
  'POST auth/password-link/check': RATE_LIMITS.login,
  'POST auth/password-link': RATE_LIMITS.login,
  // FL-292: claiming a new server is tried only a few times per address
  'POST auth/admin-sign-up': RATE_LIMITS.frameleafSetup,
  'POST server/setup/link': RATE_LIMITS.frameleafSetup,
  'POST server/setup/admin': RATE_LIMITS.frameleafSetup,
  // Starting a restore on an unclaimed server is a claim too.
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
  // FL-655: Save to Frameleaf's sign-in; the exchange is public, the code being the proof
  'POST browser-extension/sign-in/start': RATE_LIMITS.extensionSignIn,
  'POST browser-extension/sign-in/authorize': RATE_LIMITS.extensionSignIn,
  'POST browser-extension/sign-in/exchange': RATE_LIMITS.extensionSignIn,
  // FL-803: connected apps (OAuth 2.1)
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
  // FL-283: invitations and gallery passwords are bounded per address, without credential-derived buckets.
  'POST photography/galleries/:id/selfie-search': {
    bucket: 'photography-selfie-search',
    limit: 100,
    windowSeconds: 3600,
  },
  'POST photography/galleries/:id/session': { bucket: 'photography-gallery-session', limit: 30, windowSeconds: 600 },
  'PUT admin/license/activate': RATE_LIMITS.licenseActivation,
  'PUT admin/license/certificate': RATE_LIMITS.licenseActivation,
  // FL-544: starting the combined licence+plan checkout is limited like a key
  'POST admin/license/checkout': RATE_LIMITS.licenseActivation,
  'PUT users/me/license': RATE_LIMITS.licenseActivation,
  // CLD-004: a one-time link code from the account site is limited like a key
  'POST license/link-code': RATE_LIMITS.licenseActivation,
  'POST admin/cloud/link': RATE_LIMITS.linkStart,
  // FL-708: linking with a Frameleaf email and password during setup, and its code
  'POST admin/cloud/link/account': RATE_LIMITS.accountLink,
  'POST admin/cloud/link/account/verify': RATE_LIMITS.accountLink,
  // FL-488: Ask Frameleaf is relayed to frameleaf.app, bounded per person and address
  'POST help/ask': RATE_LIMITS.helpAsk,
  // FL-430: the public home-network identity proof apps ask for before each session
  'POST server/identity/challenge': { bucket: 'server-identity-challenge', limit: 120, windowSeconds: 60 },
  // FL-702: a studio website's public inquiry form and gallery-link request
  'POST photography/studios/:site/inquiries': RATE_LIMITS.studioInquiry,
  // FL-1065, FL-1067, FL-1069: paying for prints, and drawing a book or calendar preview
  'POST prints/orders': RATE_LIMITS.printOrder,
  'POST prints/projects/:id/render': RATE_LIMITS.printPreview,
  'POST photography/galleries/:id/print-orders': RATE_LIMITS.galleryPrintOrder,
  // FL-876: asking for an account from the sign-in page; the sixth from one address in an hour is refused
  'POST auth/account-requests': RATE_LIMITS.accountRequest,
  // FL-1083: bearer-token opt-out links are public and bounded per address.
  'GET photography/unsubscribe/:token': { bucket: 'photography-unsubscribe', limit: 60, windowSeconds: 60 },
  'POST photography/unsubscribe/:token': { bucket: 'photography-unsubscribe', limit: 60, windowSeconds: 60 },
  // FL-1076: contract signing links are public bearer tokens.
  'GET photography/sign/:token': { bucket: 'photography-contract-sign', limit: 60, windowSeconds: 60 },
  'POST photography/sign/:token': { bucket: 'photography-contract-sign', limit: 60, windowSeconds: 60 },
  'GET photography/sign/:token/pdf': { bucket: 'photography-contract-sign', limit: 60, windowSeconds: 60 },
  // FL-1041: the public pay page and its checkout.
  'GET photography/pay/:slug': { bucket: 'photography-pay-page', limit: 120, windowSeconds: 600 },
  'GET photography/pay/:slug/payments/:paymentId': { bucket: 'photography-pay-page', limit: 120, windowSeconds: 600 },
  'POST photography/pay/:slug/checkout': { bucket: 'photography-pay-checkout', limit: 20, windowSeconds: 600 },
  // FL-1049: the website's booking form.
  'GET photography/studios/:site/booking-types': {
    bucket: 'photography-booking-types',
    limit: 120,
    windowSeconds: 600,
  },
  'POST photography/studios/:site/bookings': RATE_LIMITS.studioInquiry,
  // FL-1081: invoice links are public bearer tokens.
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
  // FL-858: pairing a frame, and what a paired frame reads
  'POST frames/pair/claim': RATE_LIMITS.framePair,
  'POST frames/pair/offer': RATE_LIMITS.framePair,
  'GET frames/pair/offer/:id': RATE_LIMITS.frameRead,
  'POST frames/v1/pair/start': RATE_LIMITS.framePair,
  'POST frames/v1/pair/redeem': RATE_LIMITS.framePair,
  'POST frames/v1/pair/poll': RATE_LIMITS.frameRead,
  'GET frames/v1/feed': RATE_LIMITS.frameRead,
  'GET frames/v1/look': RATE_LIMITS.frameRead,
  'GET frames/v1/assets/:id/image': RATE_LIMITS.frameRead,
};

const isAdminPermission = (permission: AuthenticatedOptions['permission']) =>
  typeof permission === 'string' && permission.startsWith('admin');

const getRoutes = () => {
  const reflector = new Reflector();

  return controllers.flatMap((Controller) => {
    const prefix = reflector.get<string>(PATH_METADATA, Controller);

    return Object.getOwnPropertyNames(Controller.prototype).flatMap((name) => {
      const handler = Object.getOwnPropertyDescriptor(Controller.prototype, name)?.value;
      if (typeof handler !== 'function') {
        return [];
      }

      const requestMethod = reflector.get<RequestMethod | undefined>(METHOD_METADATA, handler);
      if (requestMethod === undefined) {
        return [];
      }

      const method = RequestMethod[requestMethod];
      const paths = reflector.get<string | string[]>(PATH_METADATA, handler);
      return [paths].flat().map((route) => {
        const path = [prefix, route].filter((part) => part !== '/').join('/');
        return {
          id: `${method} ${path}`,
          label: `${Controller.name}.${name} (${method} /${path})`,
          path,
          auth: getAuthenticatedOptions(reflector, handler),
          originalTransfer: reflector.get<boolean | undefined>(MetadataKey.OriginalTransfer, handler) === true,
          remoteSignInExempt: reflector.get<boolean | undefined>(MetadataKey.RemoteSignInExempt, handler) === true,
          homeNetworkOnly:
            reflector.getAllAndOverride<boolean | undefined>(MetadataKey.HomeNetworkOnly, [handler, Controller]) ===
            true,
          rateLimit: reflector.get<RateLimitRule | undefined>(MetadataKey.RateLimit, handler),
        };
      });
    });
  });
};

describe('controllers', () => {
  const routes = getRoutes();

  it('should only allow non-admin access to bootstrap routes under admin/', () => {
    const adminRoutes = routes.filter((route) => route.path === 'admin' || route.path.startsWith('admin/'));
    const reachableByNonAdmins = adminRoutes.filter((route) => !route.auth?.admin).map((route) => route.id);

    expect(new Set(reachableByNonAdmins)).toEqual(UNAUTHENTICATED_ADMIN_ROUTES);
  });

  it('should declare authentication on every route', () => {
    const undeclared = routes.filter((route) => route.auth === undefined).map((route) => route.label);

    expect(undeclared).toEqual([]);
  });

  it('keeps campaign management signed in and token opt-out public', () => {
    const campaignRoutes = routes.filter((route) => route.path.startsWith('photography/campaigns'));
    expect(campaignRoutes.length).toBeGreaterThan(0);
    expect(campaignRoutes.filter((route) => route.auth?.public)).toEqual([]);
    const optOutRoutes = routes.filter((route) => route.path === 'photography/unsubscribe/:token');
    expect(optOutRoutes.map((route) => route.id).toSorted()).toEqual([
      'GET photography/unsubscribe/:token',
      'POST photography/unsubscribe/:token',
    ]);
    expect(optOutRoutes.every((route) => route.auth?.public)).toBe(true);
  });

  it('keeps contract management signed in and only the signing link public', () => {
    const contractRoutes = routes.filter((route) => /^photography\/contract(s|-templates)/.test(route.path));
    expect(contractRoutes.length).toBeGreaterThan(0);
    expect(contractRoutes.filter((route) => route.auth?.public)).toEqual([]);
    const signRoutes = routes.filter((route) => route.path.startsWith('photography/sign/'));
    expect(signRoutes.map((route) => route.id).toSorted()).toEqual([
      'GET photography/sign/:token',
      'GET photography/sign/:token/pdf',
      'POST photography/sign/:token',
    ]);
    expect(signRoutes.every((route) => route.auth?.public)).toBe(true);
  });

  it('should only allow shared link access to expected routes', () => {
    const sharedLinkRoutes = routes.filter((route) => route.auth?.sharedLink).map((route) => route.id);

    expect(new Set(sharedLinkRoutes)).toEqual(SHARED_LINK_ROUTES);
  });

  it('lets only the shared-link landing and password login skip the unlock cookie', () => {
    const exemptions = routes.filter((route) => route.auth?.sharedLinkPassword === false).map((route) => route.id);
    expect(new Set(exemptions)).toEqual(new Set(['GET shared-links/me', 'POST shared-links/login']));
  });

  it('should only require admin access on expected routes outside /admin', () => {
    const adminRoutes = routes
      .filter((route) => route.auth?.admin && route.path !== 'admin' && !route.path.startsWith('admin/'))
      .map((route) => route.id);

    expect(new Set(adminRoutes)).toEqual(ADMIN_ROUTES);
  });

  it('should mark exactly the original, archive and backup downloads as refused over the relay (FL-161)', () => {
    const marked = routes.filter((route) => route.originalTransfer).map((route) => route.id);

    expect(new Set(marked)).toEqual(ORIGINAL_TRANSFER_ROUTES);
    for (const id of RELAY_MEDIA_ROUTES) {
      expect(routes.find((route) => route.id === id)).toMatchObject({
        originalTransfer: false,
        homeNetworkOnly: false,
      });
    }
  });

  it('should let only signing out skip the remote sign-in rule (FL-161)', () => {
    expect(
      routes
        .filter((route) => route.remoteSignInExempt)
        .map((route) => route.id)
        .toSorted(),
    ).toEqual(['POST auth/logout', 'POST auth/step-up']);
  });

  it('should keep render-worker and local Desktop routes on the home network', () => {
    const workerRoutes = routes.filter((route) => route.path.startsWith('render-workers/'));

    expect(workerRoutes.map((route) => route.id)).toContain('GET render-workers/operations/:id/inputs/:grant');
    expect(workerRoutes.filter((route) => !route.homeNetworkOnly)).toEqual([]);
    const desktopLocalRoutes = [
      'GET albums/:id/desktop-offline',
      'GET albums/:id/desktop-offline/originals/:assetId',
      'POST albums/:id/desktop-offline-grant',
      'POST albums/:id/desktop-offline/redeem',
      'POST preservation/packages/:id/desktop-copy',
      'POST preservation/packages/:id/desktop-copy-grant',
    ];
    const otherLocalRoutes = routes
      .filter((route) => route.homeNetworkOnly && !route.path.startsWith('render-workers/'))
      .map((route) => route.id);
    expect(otherLocalRoutes.toSorted()).toEqual(desktopLocalRoutes);
  });

  it('should rate limit sign-in, licence activation and link start (FL-161)', () => {
    const limited = Object.fromEntries(
      routes.filter((route) => route.rateLimit).map((route) => [route.id, route.rateLimit]),
    );

    expect(limited).toEqual(RATE_LIMITED_ROUTES);
  });

  it('should require admin access for routes with an admin permission', () => {
    const offenders = routes
      .filter((route) => isAdminPermission(route.auth?.permission) && !route.auth?.admin)
      .map((route) => route.label);

    expect(offenders).toEqual([]);
  });
});

describe('request DTO runtime metadata', () => {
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
  ] as const)('should retain %s.%s request validation and OpenAPI schema', (controller, method, dto) => {
    // Nest's reflect-metadata extension stores the runtime parameter constructors.
    // eslint-disable-next-line unicorn/no-nonstandard-builtin-properties
    expect(Reflect.getMetadata('design:paramtypes', controller.prototype, method)[1]).toBe(dto);
  });
});
