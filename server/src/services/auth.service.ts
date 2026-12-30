import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Optional,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { parseCookie } from 'cookie';
import { DateTime } from 'luxon';
import type { IncomingHttpHeaders } from 'node:http';
import type { ArgOf } from 'src/repositories/event.repository.js';
import type { OAuthProfile } from 'src/repositories/oauth.repository.js';
import {
  FRAMELEAF_MOBILE_REDIRECT,
  FRAMELEAF_MOBILE_REDIRECT_PATH,
  LOGIN_DUMMY_HASH,
  LOGIN_URL,
  MOBILE_REDIRECT,
  SALT_ROUNDS,
} from 'src/constants.js';
import { AuthSession, AuthSharedLink, AuthUser, UserAdmin } from 'src/database.js';
import { OnEvent } from 'src/decorators.js';
import {
  AuthDto,
  AuthOAuthApp,
  AuthStatusResponseDto,
  ChangePasswordDto,
  LoginCredentialDto,
  LoginResponseDto,
  LoginTwoFactorDto,
  LogoutResponseDto,
  OAuthBackchannelLogoutDto,
  OAuthCallbackDto,
  OAuthConfigDto,
  PasswordLinkCheckDto,
  PasswordLinkCheckResponseDto,
  PasswordLinkRedeemDto,
  PinCodeChangeDto,
  PinCodeResetDto,
  PinCodeSetupDto,
  SessionUnlockDto,
  SignUpDto,
  StepUpDto,
  TwoFactorCodeDto,
  TwoFactorPasswordDto,
  TwoFactorProofDto,
  TwoFactorRecoveryCodesResponseDto,
  TwoFactorSetupResponseDto,
  mapLoginResponse,
} from 'src/dtos/auth.dto.js';
import { UserAdminResponseDto, mapUserAdmin } from 'src/dtos/user.dto.js';
import {
  AccountEventAction,
  AdminAuditAction,
  AuthCookie,
  AuthType,
  DatabaseLock,
  JobName,
  Permission,
  RequestHeader,
  RequestQuery,
  SystemMetadataKey,
} from 'src/enum.js';
import {
  COUNTERS_UNAVAILABLE_RETRY_AFTER,
  oauthGrantCheck,
  rateLimitedException,
} from 'src/middleware/rate-limit.guard.js';
import { toAccountEventVia, toIpPrefix } from 'src/repositories/account-event.repository.js';
import { PasskeyRepository } from 'src/repositories/passkey.repository.js';
import { type RateLimitHit, RateLimitRepository } from 'src/repositories/rate-limit.repository.js';
import { BaseService } from 'src/services/base.service.js';
import { DesktopOfflineGrantService } from 'src/services/desktop-offline-grant.service.js';
import { LockedEncryptionService } from 'src/services/locked-encryption.service.js';
import { OAuthAppService } from 'src/services/oauth-app.service.js';
import { SignInSecurityService } from 'src/services/sign-in-security.service.js';
import { isGranted } from 'src/utils/access.js';
import { DecimalSize } from 'src/utils/bytes.js';
import { CONFIRMATION_REQUIRED, OIDC_METHOD, sessionIsConfirmedRecently } from 'src/utils/confirmed-recently.js';
import { CONNECT_PATH, isConnectResource, requireConnectPolicy } from 'src/utils/connect-policy.js';
import { isAllowedDesktopOfflineRoute, isDesktopOfflineGrantToken } from 'src/utils/desktop-offline-grant.js';
import { frameleafBackchannelLogout } from 'src/utils/frameleaf-backchannel-logout.js';
import { identityDirectory, readCloudLink } from 'src/utils/frameleaf-cloud-gateway.js';
import { mailSealKey, openMailSecret, sealMailSecret } from 'src/utils/frameleaf-mail.js';
import { type SetupClient, whileClaimable } from 'src/utils/frameleaf-setup-gate.js';
import {
  type FrameleafVia,
  claimsFrameleafVia,
  frameleafLogoutUrl,
  frameleafOAuthConfig,
  frameleafVia,
  isRemoteVia,
} from 'src/utils/frameleaf-sign-in.js';
import { HiddenContentFilter, hasHiddenContentFilter } from 'src/utils/hidden-content.js';
import { lockedKeys } from 'src/utils/locked-key-holder.js';
import { MCP_PATH, isAssistantResource, isOAuthAccessToken } from 'src/utils/oauth-apps.js';
import { getPreferences, relockMinutesOf } from 'src/utils/preferences.js';
import { generateProfileImage } from 'src/utils/profile-image.js';
import { checkSafeEndpointUrl } from 'src/utils/public-fetch.js';
import { getUserAgentDetails } from 'src/utils/request.js';
import { checkSecret } from 'src/utils/secret-attempts.js';
import {
  PASSWORD_CHANGE_CAPABILITY,
  VERIFICATION_CAPABILITY,
  createSession,
  mustChangePassword,
  passwordChangeRefusal,
  passwordChangeRequired,
  withCapabilities,
} from 'src/utils/session.js';
import { requireSharedLinkUnlocked } from 'src/utils/shared-link.js';
import { DEFAULT_SIGN_IN_REQUIREMENT, evaluateSession } from 'src/utils/sign-in-policy.js';
import {
  type ServerMac,
  TWO_FACTOR_CHALLENGE_SECONDS,
  TWO_FACTOR_TRUST_DAYS,
  hashRecoveryCode,
  matchTotp,
  newRecoveryCodes,
  newTotpSecret,
  otpauthUri,
  peekToken,
  signToken,
  verifyToken,
} from 'src/utils/two-factor.js';
import {
  VERIFICATION_TRANSACTION_SECONDS,
  type VerificationMethod,
  twoFactorSetupRequired,
  verificationRequired,
} from 'src/utils/verification-required.js';
import {
  allowedOrigins,
  cookieRequestAllowed,
  requestHosts,
  websocketOriginAllowed,
} from 'src/utils/websocket-origin.js';
import { isUsernameSignIn } from 'src/validation.js';

const UUID_PATTERN = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const TWO_FACTOR_WRONG_CODE = 'That code didn’t work. Check your authenticator app and try again.';
const TWO_FACTOR_WRONG_RECOVERY_CODE = 'That recovery code didn’t work, or it was already used.';
const TWO_FACTOR_EXPIRED = 'This sign-in expired. Enter your password again.';
const HEX_SHARE_KEY_LENGTH = 100;
const LEGACY_APP_CALLBACK_PATTERN = /app\.immich:\/+oauth-callback/;

type TwoFactorChallenge = { sub: string; rem: boolean; exp: number };
type TwoFactorTrust = { sub: string; en: number; exp: number };
const epochSeconds = (date: Date) => Math.floor(date.getTime() / 1000);
/** Exactly one of an authenticator code or a recovery code. */
const requireOneSecondFactor = (dto: { code?: string; recoveryCode?: string }) => {
  if (Boolean(dto.code) === Boolean(dto.recoveryCode)) {
    throw new BadRequestException('Enter either the code from your authenticator app or a recovery code');
  }
};

export interface LoginDetails {
  /** Whether the incoming transport is TLS-protected. */
  isSecure: boolean;
  /** Client IP address recorded for logging and session auditing. */
  clientIp: string;
  /** Trusted client IP used for security backoff accounting. */
  securityClientIp?: string;
  /** Client device category parsed from the user-agent header. */
  deviceType: string;
  /** Client operating system parsed from the user-agent header. */
  deviceOS: string;
  browserFamily?: string;
  deviceOSFamily?: string;
  /** Reported native or web client version, if available. */
  appVersion: string | null;
  /** FL-161: how the request arrived, as the edge worker vouched for it (absent or null: not vouched for). */
  via?: FrameleafVia | null;
  /** Unified sign-in: what the client says it can do (`verification`), from the request header and body. */
  capabilities?: string[];
}

/** FL-808: the device, via and address prefix of a sign-in, for the account activity log. */
export const loginEventDetails = (details: LoginDetails) => ({
  deviceType: details.deviceType || null,
  deviceOS: details.deviceOS || null,
  via: toAccountEventVia(details.via),
  ipPrefix: toIpPrefix(details.securityClientIp ?? details.clientIp),
});

/** FL-808: how a session was started, the `signed-in` detail. */
type SignInMethod = 'password' | 'two-factor' | 'oauth';

interface OAuthClaimSpec<T> {
  key: string;
  fallback: T;
  validate: (value: unknown) => boolean;
}

const ELEVATED_SESSION_DURATION_MINUTES = 60;
const ELEVATED_SESSION_REFRESH_THRESHOLD_MINUTES = 5;

/** FL-367: API key uses recorded by this process, so "last used" is written at most every few minutes. */
const API_KEY_USE_INTERVAL_MS = 5 * 60 * 1000;
const apiKeyUseRecorded = new Map<string, number>();

export interface ValidateRequestMetadata {
  sharedLinkRoute: boolean;
  /** Only the landing challenge and password login may skip the shared-link unlock cookie. */
  sharedLinkPassword?: boolean;
  /** FL-887: the route accepts an upload-only link (its landing page, password and the upload itself). */
  sharedLinkUploadOnly?: boolean;
  adminRoute: boolean;
  /** `false` explicitly means no permission is required, which otherwise defaults to `all`. */
  permission?: Permission | false;
  uri: string;
  method?: string;
  connect?: boolean;
  connectResource?: string;
  /** FL-34: `false` leaves an elevated session's PIN expiry as it is (a status read). */
  refreshElevation?: boolean;
  /** FL-161: how the request arrived; `relay` and `wan` require a Frameleaf sign-in. */
  via?: FrameleafVia | null;
  /** FL-161: signing out, which any valid session may do through remote access. */
  remoteSignInExempt?: boolean;
  /** FL-2100: reading the own account, changing the password and signing out, with a password change due. */
  passwordChangeExempt?: boolean;
  /** FL-1421: a thumbnail or preview route, which a connected app's grant counts on its higher media ceiling. */
  media?: boolean;
}

export type ValidateRequest = {
  headers: IncomingHttpHeaders;
  queryParams: Record<string, string>;
  metadata: ValidateRequestMetadata;
};

const extractBearerToken = (headers: IncomingHttpHeaders): string | null => {
  const header = headers.authorization;
  if (!header) {
    return null;
  }
  const [scheme, credential] = header.split(' ', 2);
  return scheme.toLowerCase() === 'bearer' ? (credential ?? null) : null;
};

const readCookieValue = (headers: IncomingHttpHeaders, name: AuthCookie): string | null => {
  const cookies = parseCookie(headers.cookie || '');
  return cookies[name] || null;
};

const extractSingleParam = (value: string | string[]): string => (Array.isArray(value) ? value[0] : value);

const isActiveSharedLink = (
  record?: AuthSharedLink & { user: AuthUser | null },
): record is AuthSharedLink & { user: AuthUser } =>
  Boolean(record?.user) && (!record!.expiresAt || new Date(record!.expiresAt) > new Date());

const extractClaimValue = <T>(profile: OAuthProfile, spec: OAuthClaimSpec<T>): T => {
  const raw = profile[spec.key as keyof OAuthProfile];
  return spec.validate(raw) ? (raw as T) : spec.fallback;
};

const extractRoleFromProfile = (profile: OAuthProfile, claimName: string): 'admin' | 'user' | undefined => {
  const raw = profile[claimName as keyof OAuthProfile];
  const entries = Array.isArray(raw) ? raw : [raw];
  if (entries.includes('admin')) {
    return 'admin';
  }
  if (entries.includes('user')) {
    return 'user';
  }
  return undefined;
};

const buildOAuthDisplayName = (profile: OAuthProfile, normalizedEmail: string): string => {
  const combinedName = `${profile.given_name || ''} ${profile.family_name || ''}`.trim();
  return profile.name || combinedName || profile.preferred_username || normalizedEmail;
};

const rewriteMobileRedirect = (
  oauth: { mobileRedirectUri: string; mobileOverrideEnabled: boolean },
  targetUrl: string,
): string => {
  if (!oauth.mobileOverrideEnabled || !oauth.mobileRedirectUri) {
    return targetUrl;
  }
  return targetUrl
    .replace(LEGACY_APP_CALLBACK_PATTERN, () => oauth.mobileRedirectUri)
    .replace(FRAMELEAF_CALLBACK, () => frameleafRedirectUri(oauth.mobileRedirectUri));
};

/** FL-161: the error code of a remote-access request that is not signed in with Frameleaf. */
export const FRAMELEAF_SIGN_IN_REQUIRED = 'frameleaf_sign_in_required';
export const FRAMELEAF_SIGN_IN_REQUIRED_MESSAGE =
  'Away from home, sign in with your Frameleaf account to use this server';
/** FL-793: a password sign-in from a client that cannot show the two-step code step. */
export const TWO_FACTOR_REQUIRED = 'two_factor_required';
export const TWO_FACTOR_REQUIRED_MESSAGE =
  'This account uses two-step sign-in. Update the Frameleaf app, or sign in with your Frameleaf account.';
/** FL-161: the error code of an original, archive or database backup refused over the relay. */
export const RELAY_ORIGINALS_REFUSED = 'frameleaf_relay_originals_refused';
export const RELAY_ORIGINALS_REFUSED_MESSAGE =
  'Originals, archives and database backups are not available through the Frameleaf relay. Download them at home, or ask your administrator to allow them.';

const frameleafSignInRequired = () =>
  new ForbiddenException({
    message: FRAMELEAF_SIGN_IN_REQUIRED_MESSAGE,
    error: 'Forbidden',
    statusCode: 403,
    code: FRAMELEAF_SIGN_IN_REQUIRED,
  });

/** The state a `verification_required` transaction stands for (signed, 10 minutes). */
type VerificationTransaction = { k: 'session'; sid: string; sub: string; exp: number };

/** Routes a person needs to set up their authenticator, open to a session that must set it up first. */
const SETUP_ROUTES = /\/auth\/(two-factor|status|logout)/;

const FRAMELEAF_CALLBACK = /frameleaf-auth:\/+oauth-callback/;

/** FL-158: the refusal for an email the identity provider has not verified (every provider). */
export const UNVERIFIED_EMAIL_MESSAGE =
  'This email address has not been verified by the sign-in provider, so it cannot be used to sign in here';
/** FL-158: the refusal when the provider sends no `email_verified` claim at all. */
export const MISSING_EMAIL_VERIFIED_MESSAGE =
  'The sign-in provider did not say whether this email address is verified, so it cannot be used to find or create an account here. Ask your administrator to map the email_verified claim in the provider.';

/**
 * FL-158: whether the provider verified the profile's email. `true` and the string `"true"` (some
 * providers send claims as strings) count; anything else, including a missing claim, does not.
 * Returns the refusal to give, or null when the email may be used.
 */
export const emailVerificationProblem = (profile: { email_verified?: unknown }): string | null => {
  const value = profile.email_verified;
  if (value === true || value === 'true') {
    return null;
  }
  return value === undefined || value === null ? MISSING_EMAIL_VERIFIED_MESSAGE : UNVERIFIED_EMAIL_MESSAGE;
};
const LEGACY_MOBILE_REDIRECT_PATH = /\/oauth\/mobile-redirect\/?$/;

/**
 * The HTTP address that forwards an OAuth callback to the Frameleaf app when the mobile redirect
 * override is on (FL-131), for identity providers that only accept `https` callbacks.
 *
 * The documented override is this server's `…/oauth/frameleaf-mobile-redirect`, used as is. An older
 * `…/oauth/mobile-redirect` override still maps to its `frameleaf-mobile-redirect` sibling on the same
 * server. Any other address may not be this server at all, so the Frameleaf callback is refused with
 * setup guidance instead of being sent somewhere else.
 */
const frameleafRedirectUri = (mobileRedirectUri: string): string => {
  let url: URL | undefined;
  try {
    url = new URL(mobileRedirectUri);
  } catch {
    url = undefined;
  }
  if (url && url.pathname.replace(/\/$/, '').endsWith(FRAMELEAF_MOBILE_REDIRECT_PATH)) {
    // The override already is this server's Frameleaf forwarder (the documented setup).
    url.search = '';
    url.hash = '';
    return url.href;
  }
  if (!url || !LEGACY_MOBILE_REDIRECT_PATH.test(url.pathname)) {
    throw new BadRequestException(
      "Frameleaf app sign-in needs the mobile redirect override to be this server's " +
        '/api/oauth/frameleaf-mobile-redirect address, registered as a redirect URI with the identity provider',
    );
  }
  url.pathname = url.pathname.replace(LEGACY_MOBILE_REDIRECT_PATH, () => FRAMELEAF_MOBILE_REDIRECT_PATH);
  url.search = '';
  url.hash = '';
  return url.href;
};

const SUPPRESSION_CACHE_TTL_MS = 10_000;
const SUPPRESSION_CACHE_MAX_SIZE = 1000;

@Injectable()
export class AuthService extends BaseService {
  private readonly suppressionCache = new Map<
    string,
    { suppression: ReturnType<typeof getPreferences>['privacy']['suppression']; expiresAt: number }
  >();
  private suppressionCacheGeneration = 0;

  @OnEvent({ name: 'LockedRulesChanged', server: true })
  onLockedRulesChanged({ userId }: ArgOf<'LockedRulesChanged'>) {
    this.suppressionCacheGeneration++;
    this.suppressionCache.delete(userId);
  }

  @OnEvent({ name: 'UserDelete', server: true })
  onUserDeleteInvalidateSuppression({ id }: ArgOf<'UserDelete'>) {
    this.suppressionCacheGeneration++;
    this.suppressionCache.delete(id);
  }
  @Inject(SignInSecurityService)
  private signInSecurity!: SignInSecurityService;

  /** FL-836: whether a session was started with a passkey (accepted through remote access). */
  @Inject(PasskeyRepository)
  private passkeyRepository!: PasskeyRepository;

  /** FL-721: the Locked encryption PIN hooks (spec §4.1, §4.3, §7.5). */
  @Inject(LockedEncryptionService)
  private lockedEncryption!: LockedEncryptionService;

  /** FL-803: connected apps' access tokens (`Authorization: Bearer fla_…`). */
  @Inject(OAuthAppService)
  private oauthApps!: OAuthAppService;

  /** FL-1421: the per-grant request counters of connected apps. */
  @Inject(RateLimitRepository)
  private rateLimits!: RateLimitRepository;

  /** FL-2038: non-elevatable grants for Desktop Keep offline and Offline albums (`Authorization: Bearer flo_…`). */
  @Optional()
  @Inject(DesktopOfflineGrantService)
  private desktopOfflineGrants?: DesktopOfflineGrantService;

  /**
   * `trustToken` is the browser's "Trust this browser" cookie (FL-793). For an account with two-step
   * sign-in the response then carries `twoFactorRequired` and no session, unless the browser is trusted.
   */
  async login(dto: LoginCredentialDto, loginDetails: LoginDetails, trustToken?: string): Promise<LoginResponseDto> {
    const details = withCapabilities(loginDetails, dto.capabilities);
    await this.requirePasswordLogin(details);

    const { user, password } = await this.signInSecurity.attempt('password', dto.email, details, async (backoff) => {
      // FL-790: the one sign-in field takes an email address or, without an @, a username
      const user = isUsernameSignIn(dto.email)
        ? await this.userRepository.getByUsername(dto.email, { withPassword: true })
        : await this.userRepository.getByEmail(dto.email, { withPassword: true });
      // Always run bcrypt so response time is constant regardless of whether the email is registered.
      const isAuthenticated = await this.cryptoRepository.compareBcrypt(
        dto.password,
        user?.password ?? LOGIN_DUMMY_HASH,
      );
      if (!user || !user.password || !isAuthenticated || user.importClaimPending) {
        await this.signInSecurity.failed(backoff, user?.importClaimPending ? undefined : user);
        this.logger.warn(`Failed login attempt for user ${dto.email} from ip address ${details.clientIp}`);
        if (user) {
          // Keep known- and unknown-account failure responses on the same timing path.
          void this.recordAccountEvent({
            userId: user.id,
            action: AccountEventAction.SignInFailed,
            subject: user.name,
            detail: 'password',
            ...loginEventDetails(details),
          });
        }
        throw new UnauthorizedException('Incorrect email or password');
      }

      await this.signInSecurity.succeeded(backoff);
      return { user, password: user.password };
    });
    // FL-2100: a client that cannot ask for the new password (the phone and TV apps) gets a refusal it shows
    // as it is, never a session every request of which is then refused
    if (mustChangePassword(user) && !details.capabilities?.includes(PASSWORD_CHANGE_CAPABILITY)) {
      throw passwordChangeRefusal();
    }
    const twoFactor = await this.userRepository.getTwoFactor(user.id);
    if (isRemoteVia(details.via) && !(await this.isLegacyClient(details)) && !twoFactor?.enabledAt) {
      // away from home a capable client's password counts only together with the authenticator
      this.logger.warn(`Refused a password sign-in without two-step over remote access (${details.via})`);
      throw frameleafSignInRequired();
    }
    if (twoFactor?.enabledAt && !(await this.isTrustedBrowser(user.id, password, twoFactor.enabledAt, trustToken))) {
      // FL-793: a client that can't show the code step gets a clear refusal, never an empty session
      // (403, not 401: today's apps read 401 as a wrong password)
      if (!dto.twoFactor && !dto.steps) {
        throw new ForbiddenException({
          message: TWO_FACTOR_REQUIRED_MESSAGE,
          error: 'Forbidden',
          statusCode: 403,
          code: TWO_FACTOR_REQUIRED,
        });
      }
      const challenge: TwoFactorChallenge = {
        sub: user.id,
        rem: dto.rememberMe ?? true,
        exp: epochSeconds(new Date()) + TWO_FACTOR_CHALLENGE_SECONDS,
      };
      // FL-793: no session yet, until the code step
      const twoFactorToken = await signToken(this.twoFactorMac('challenge'), challenge, password);
      return {
        ...mapLoginResponse(user, ''),
        twoFactorRequired: true,
        twoFactorToken,
        // Contract B: the same two-factor token is the transaction
        ...(dto.steps && {
          status: 'next' as const,
          transaction: twoFactorToken,
          methods: ['totp', 'recovery_code' as const],
        }),
      };
    }

    // the 30-day trusted-browser cookie counts as password plus authenticator (spec: Verified)
    const methods = twoFactor?.enabledAt ? ['pwd', 'totp'] : ['pwd'];
    const response = await this.createLoginResponse(user, details, { passwordHash: password }, 'password', methods);
    return dto.steps ? { ...response, status: 'done' as const } : response;
  }

  /**
   * Unified sign-in: proof of the local password and/or authenticator for a Frameleaf sign-in that needs it
   * (first link by email match; a local authenticator after a Basic Frameleaf sign-in). Wrong answers count
   * against the usual sign-in limits (401). Returns the methods proved, as `amr` names, and the password hash
   * that was checked (so a session can be fenced against a password change).
   */
  async verifyLocalProof(
    user: { id: string; name: string; email: string },
    proof: { password?: string; code?: string; recoveryCode?: string },
    details: LoginDetails,
    need: { password: boolean; authenticator: boolean },
  ): Promise<{ methods: string[]; passwordHash?: string }> {
    if (need.authenticator) {
      requireOneSecondFactor(proof);
    }
    const now = new Date();
    const proved: string[] = [];
    let passwordHash: string | undefined;
    const twoFactor = await this.userRepository.getTwoFactor(user.id);
    const ok = await this.signInSecurity.attempt('two-factor', user.id, details, async (backoff) => {
      proved.length = 0;
      if (need.password) {
        const { password } = await this.userRepository.getForChangePassword(user.id);
        if (!password || !proof.password || !(await this.cryptoRepository.compareBcrypt(proof.password, password))) {
          await this.signInSecurity.failed(backoff, user as never);
          return false;
        }
        proved.push('pwd');
        passwordHash = password;
      }
      if (need.authenticator) {
        if (!twoFactor?.enabledAt || !(await this.checkSecondFactor(user.id, twoFactor.secret, proof, now))) {
          await this.signInSecurity.failed(backoff, user as never);
          return false;
        }
        proved.push(proof.recoveryCode ? 'recovery_code' : 'totp');
      }
      await this.signInSecurity.succeeded(backoff);
      return true;
    });
    if (!ok) {
      throw new UnauthorizedException(
        need.authenticator && !need.password
          ? proof.code
            ? TWO_FACTOR_WRONG_CODE
            : TWO_FACTOR_WRONG_RECOVERY_CODE
          : 'That didn’t work. Check your password and your authenticator code and try again.',
      );
    }
    return { methods: proved, passwordHash };
  }

  /**
   * Unified sign-in "confirmed recently" for the actions that had no check before (restore from a backup,
   * removing a person): a recent Frameleaf, OIDC or passkey sign-in, or the password (and authenticator code) typed
   * now. A session that is legacy keeps today's rights until "Apply to older apps too".
   */
  async requireConfirmedRecently(
    auth: AuthDto,
    proof: { password?: string; code?: string; recoveryCode?: string } | undefined,
    details: LoginDetails,
  ): Promise<void> {
    const signIn = auth.session?.signIn;
    const { signInPolicy } = await this.getConfig({ withCache: true });
    // an older session (no record, or one marked legacy) and an API key keep today's rights until "Apply to older
    // apps too"; after that an API key confirms with the password typed for the action, like any older client
    if ((!auth.session || !signIn || signIn.legacy) && !signInPolicy.applyToOlderApps) {
      return;
    }
    if (
      auth.session &&
      (await sessionIsConfirmedRecently(auth.session, (id) => this.frameleafAccountRepository.getSession(id)))
    ) {
      return;
    }
    const enrolled = !!(await this.userRepository.getTwoFactor(auth.user.id))?.enabledAt;
    if (proof?.password === undefined || (enrolled && !proof.code && !proof.recoveryCode)) {
      throw new ForbiddenException({
        message: 'Confirm it’s you: sign in again, or enter your password',
        error: 'Forbidden',
        statusCode: 403,
        code: CONFIRMATION_REQUIRED,
      });
    }
    await this.verifyLocalProof(auth.user, proof, details, { password: true, authenticator: enrolled });
  }

  /** Unified sign-in rollout: a client that does not declare `verification` keeps today's rights. */
  private async isLegacyClient(details: LoginDetails) {
    const { signInPolicy } = await this.getConfig({ withCache: true });
    return !details.capabilities?.includes(VERIFICATION_CAPABILITY) && !signInPolicy.applyToOlderApps;
  }

  private async requirePasswordLogin(details: LoginDetails): Promise<void> {
    const { passwordLogin, frameleafCloud } = await this.getConfig({ withCache: false });
    if (!passwordLogin.enabled) {
      throw new UnauthorizedException('Password login has been disabled');
    }

    if (isRemoteVia(details.via) && !frameleafCloud.remoteAccess.allowPasswordOverRelay) {
      this.logger.warn(`Refused password sign-in over remote access (${details.via}) from ${details.clientIp}`);
      throw frameleafSignInRequired();
    }
  }

  /**
   * FL-793: the code step of a password sign-in. Wrong codes answer 401 so the sign-in rate limit counts
   * them. Returns the session, whether to remember it, and a "Trust this browser" token when asked for.
   */
  async loginTwoFactor(
    dto: LoginTwoFactorDto,
    loginDetails: LoginDetails,
  ): Promise<{ response: LoginResponseDto; rememberMe: boolean; trustToken?: string }> {
    const details = withCapabilities(loginDetails, dto.capabilities);
    await this.requirePasswordLogin(details);
    requireOneSecondFactor(dto);

    const now = new Date();
    const userId = peekToken<{ sub?: unknown }>(dto.twoFactorToken)?.sub;
    const user =
      typeof userId === 'string' && UUID_PATTERN.test(userId) ? await this.userRepository.get(userId, {}) : undefined;
    const { password } = user ? await this.userRepository.getForChangePassword(user.id) : { password: null };
    const challenge =
      user && password
        ? await verifyToken<TwoFactorChallenge>(this.twoFactorMac('challenge'), dto.twoFactorToken, password, now)
        : null;
    const twoFactor = challenge ? await this.userRepository.getTwoFactor(challenge.sub) : undefined;
    if (!user || !password || !challenge || !twoFactor?.enabledAt) {
      throw new UnauthorizedException(TWO_FACTOR_EXPIRED);
    }

    const verified = await this.signInSecurity.attempt('two-factor', user.id, details, async (backoff) => {
      if (!(await this.checkSecondFactor(user.id, twoFactor.secret, dto, now))) {
        await this.signInSecurity.failed(backoff, user);
        return false;
      }
      await this.signInSecurity.succeeded(backoff);
      return true;
    });
    if (!verified) {
      this.logger.warn(`Failed two-step sign-in for user ${user.email} from ip address ${details.clientIp}`);
      await this.recordAccountEvent({
        userId: user.id,
        action: AccountEventAction.SignInFailed,
        subject: user.name,
        detail: 'two-factor',
        ...loginEventDetails(details),
      });
      throw new UnauthorizedException(dto.code ? TWO_FACTOR_WRONG_CODE : TWO_FACTOR_WRONG_RECOVERY_CODE);
    }

    const created = await this.createLoginResponse(
      user,
      details,
      { passwordHash: password },
      'two-factor',
      dto.recoveryCode ? ['pwd', 'recovery_code'] : ['pwd', 'totp'],
    );
    const response = dto.steps ? { ...created, status: 'done' as const } : created;
    const trust: TwoFactorTrust = {
      sub: user.id,
      en: twoFactor.enabledAt.getTime(),
      exp: epochSeconds(now) + TWO_FACTOR_TRUST_DAYS * 24 * 60 * 60,
    };
    const trustToken = dto.trustDevice ? await signToken(this.twoFactorMac('trust'), trust, password) : undefined;
    return { response, rememberMe: challenge.rem, trustToken };
  }

  /** FL-793: start setting up two-step sign-in; the new key is confirmed with `enableTwoFactor`. */
  async setupTwoFactor(auth: AuthDto, dto: TwoFactorPasswordDto): Promise<TwoFactorSetupResponseDto> {
    await this.requireAccountPassword(auth.user.id, dto.password, auth.session);
    const secret = newTotpSecret();
    const sealed = sealMailSecret(await this.twoFactorSealKey(), `two-factor:${auth.user.id}`, secret);
    if (!(await this.userRepository.setPendingTwoFactor(auth.user.id, sealed))) {
      throw new BadRequestException('Two-step sign-in is already on');
    }
    return { secret, otpauthUri: otpauthUri('Frameleaf', auth.user.email || auth.user.name, secret) };
  }

  /** FL-793: confirm the authenticator with its first code; the recovery codes are returned only now. */
  async enableTwoFactor(auth: AuthDto, dto: TwoFactorCodeDto): Promise<TwoFactorRecoveryCodesResponseDto> {
    const row = await this.userRepository.getTwoFactor(auth.user.id);
    if (!row || row.enabledAt) {
      throw new BadRequestException(row ? 'Two-step sign-in is already on' : 'Start setting up two-step sign-in first');
    }
    const secret = await this.openTwoFactorSecret(auth.user.id, row.secret);
    const step = secret ? matchTotp(secret, dto.code, new Date()) : null;
    if (step === null) {
      throw new BadRequestException(TWO_FACTOR_WRONG_CODE);
    }
    const recoveryCodes = newRecoveryCodes();
    if (
      !(await this.userRepository.enableTwoFactor(
        auth.user.id,
        step,
        recoveryCodes.map((code) => hashRecoveryCode(code)),
      ))
    ) {
      throw new BadRequestException('Two-step sign-in is already on');
    }
    await this.recordTwoFactorChange(auth, 'enabled');
    return { recoveryCodes };
  }

  /** FL-808: two-step sign-in turned on, off or moved, in the account's own activity log. */
  private recordTwoFactorChange(auth: AuthDto, detail: 'enabled' | 'disabled' | 'moved') {
    return this.recordAccountEvent({
      userId: auth.user.id,
      sessionId: auth.session?.id ?? null,
      action: AccountEventAction.TwoFactorChanged,
      subject: auth.user.name,
      detail,
    });
  }

  /** FL-793: turn two-step sign-in off with the password and a code (or a recovery code). */
  async disableTwoFactor(auth: AuthDto, dto: TwoFactorProofDto): Promise<void> {
    await this.requireTwoFactorProof(auth.user.id, dto, auth.session);
    await this.userRepository.deleteTwoFactor(auth.user.id);
    await this.recordTwoFactorChange(auth, 'disabled');
  }

  /**
   * FL-793: start moving to a new phone with the password and a code from the old one (or a recovery code
   * when it is gone). Returns the new phone's key; the old phone keeps working until it is confirmed.
   */
  async startTwoFactorMove(auth: AuthDto, dto: TwoFactorProofDto): Promise<TwoFactorSetupResponseDto> {
    await this.requireTwoFactorProof(auth.user.id, dto, auth.session);
    const secret = newTotpSecret();
    const sealed = sealMailSecret(await this.twoFactorSealKey(), `two-factor:${auth.user.id}`, secret);
    if (!(await this.userRepository.setPendingTwoFactorMove(auth.user.id, sealed))) {
      throw new BadRequestException('Two-step sign-in is not on');
    }
    return { secret, otpauthUri: otpauthUri('Frameleaf', auth.user.email || auth.user.name, secret) };
  }

  /**
   * FL-793: finish the move with a code from the new phone. Recovery codes and trusted browsers stay;
   * the account's history notes it as `account-updated` with detail `two-factor-moved`.
   */
  async confirmTwoFactorMove(auth: AuthDto, dto: TwoFactorCodeDto): Promise<void> {
    const row = await this.userRepository.getTwoFactor(auth.user.id);
    if (!row?.enabledAt || !row.pendingSecret) {
      throw new BadRequestException('Start moving to a new phone first');
    }
    const secret = await this.openTwoFactorSecret(auth.user.id, row.pendingSecret);
    const step = secret ? matchTotp(secret, dto.code, new Date()) : null;
    if (step === null) {
      throw new BadRequestException(TWO_FACTOR_WRONG_CODE);
    }
    if (!(await this.userRepository.confirmTwoFactorMove(auth.user.id, step, row.pendingSecret))) {
      throw new BadRequestException('The move to a new phone was started again; scan the newest code');
    }
    await this.recordAdminEvents([
      {
        userId: auth.user.id,
        actorId: auth.user.id,
        action: AdminAuditAction.AccountUpdated,
        subject: auth.user.name,
        detail: 'two-factor-moved',
      },
    ]);
    await this.recordTwoFactorChange(auth, 'moved');
  }

  /** The password, two-step sign-in on, and exactly one right second factor (a recovery code is spent). */
  private async requireTwoFactorProof(userId: string, dto: TwoFactorProofDto, session?: AuthSession) {
    await this.requireAccountPassword(userId, dto.password, session);
    const row = await this.userRepository.getTwoFactor(userId);
    if (!row?.enabledAt) {
      throw new BadRequestException('Two-step sign-in is not on');
    }
    requireOneSecondFactor(dto);
    if (!(await this.checkSecondFactor(userId, row.secret, dto, new Date()))) {
      throw new BadRequestException(dto.code ? TWO_FACTOR_WRONG_CODE : TWO_FACTOR_WRONG_RECOVERY_CODE);
    }
  }

  /** FL-793: replace every recovery code with ten new ones, shown once. */
  async regenerateRecoveryCodes(auth: AuthDto, dto: TwoFactorPasswordDto): Promise<TwoFactorRecoveryCodesResponseDto> {
    await this.requireAccountPassword(auth.user.id, dto.password, auth.session);
    const row = await this.userRepository.getTwoFactor(auth.user.id);
    if (!row?.enabledAt) {
      throw new BadRequestException('Two-step sign-in is not on');
    }
    const recoveryCodes = newRecoveryCodes();
    await this.userRepository.replaceRecoveryCodes(
      auth.user.id,
      recoveryCodes.map((code) => hashRecoveryCode(code)),
    );
    return { recoveryCodes };
  }

  /**
   * "Confirmed recently" for a two-step change: the password typed for the action, or (with none sent) a
   * Frameleaf, OIDC or passkey sign-in from the last 10 minutes (`signInIsRecent`).
   */
  private async requireAccountPassword(userId: string, password: string | undefined, session?: AuthSession) {
    if (password === undefined) {
      if (await sessionIsConfirmedRecently(session, (id) => this.frameleafAccountRepository.getSession(id))) {
        return;
      }
      throw new ForbiddenException({
        message: 'Confirm it’s you: sign in again, or enter your password',
        error: 'Forbidden',
        statusCode: 403,
        code: CONFIRMATION_REQUIRED,
      });
    }
    const user = await this.userRepository.getForChangePassword(userId);
    if (!user.password) {
      throw new BadRequestException('Two-step sign-in protects signing in with a password; this account has none');
    }
    if (!(await this.validateSecret(password, user.password))) {
      throw new BadRequestException('Wrong password');
    }
  }

  /** A right authenticator code (each time step once) or an unused recovery code, which is spent. */
  private async checkSecondFactor(
    userId: string,
    sealedSecret: string,
    dto: { code?: string; recoveryCode?: string },
    now: Date,
  ): Promise<boolean> {
    if (dto.code) {
      const secret = await this.openTwoFactorSecret(userId, sealedSecret);
      const step = secret ? matchTotp(secret, dto.code, now) : null;
      return step !== null && (await this.userRepository.useTwoFactorStep(userId, step));
    }
    return (
      !!dto.recoveryCode && (await this.userRepository.useRecoveryCode(userId, hashRecoveryCode(dto.recoveryCode)))
    );
  }

  private async isTrustedBrowser(userId: string, passwordHash: string, enabledAt: Date, token?: string) {
    if (!token) {
      return false;
    }
    const trust = await verifyToken<TwoFactorTrust>(this.twoFactorMac('trust'), token, passwordHash, new Date());
    // bound to the password (in the MAC) and to this switch-on: turning it off and on again forgets every browser
    return trust?.sub === userId && trust.en === enabledAt.getTime();
  }

  /** HMACs for two-step sign-in tokens, under the server's own key file (never in the database). */
  private twoFactorMac(purpose: 'challenge' | 'trust' | 'verification'): ServerMac {
    const directory = identityDirectory(this.configRepository);
    return (value) => this.cryptoRepository.serverKeyedHash(directory, `two-factor-${purpose}`, value);
  }

  /**
   * The key authenticator secrets are sealed with, derived from the server's own key file.
   * ponytail: reuses the mail secret sealing (AES-256-GCM, record-bound); only the key purpose differs.
   */
  private async twoFactorSealKey() {
    const directory = identityDirectory(this.configRepository);
    return mailSealKey(await this.cryptoRepository.serverKeyedHash(directory, 'two-factor-secret', 'seal-key'));
  }

  private async openTwoFactorSecret(userId: string, sealed: string) {
    const secret = openMailSecret<string>(await this.twoFactorSealKey(), `two-factor:${userId}`, sealed);
    if (secret === null) {
      this.logger.error(`The two-step sign-in key of user ${userId} could not be opened; the server key file changed`);
    }
    return secret;
  }

  async logout(auth: AuthDto, authType: AuthType): Promise<LogoutResponseDto> {
    let idToken: string | undefined;
    let frameleafRedirect: string | null = null;

    if (auth.session) {
      const sessionId = auth.session.id;
      const existing = await this.sessionRepository.get(sessionId);
      idToken = existing?.oauthBearerToken ?? undefined;
      frameleafRedirect = await this.frameleafLogoutRedirect(sessionId, idToken);

      await this.sessionRepository.delete(sessionId);
      await this.eventRepository.emit('SessionDelete', { sessionId });
      await this.recordAccountEvent({
        userId: auth.user.id,
        sessionId,
        action: AccountEventAction.SignedOut,
        subject: auth.user.name,
      });
    }

    const redirectUri = frameleafRedirect ?? (await this.resolveLogoutRedirect(authType, idToken));
    return { successful: true, redirectUri };
  }

  /**
   * FL-177 (as-built decision #32): a session Sign in with Frameleaf created ends at Frameleaf too,
   * through the issuer's `end_session_endpoint` (RP-initiated logout). Any other session, or a
   * Frameleaf one when the issuer cannot be reached or advertises no endpoint, signs out as before;
   * a failure here never stops the sign-out.
   */
  private async frameleafLogoutRedirect(sessionId: string, idToken: string | undefined): Promise<string | null> {
    try {
      if (!(await this.frameleafAccountRepository.getSession(sessionId))) {
        return null;
      }
      const cloudUrl = this.configRepository.getEnv().frameleafCloud.url;
      const config = await frameleafOAuthConfig(this.frameleafDeps());
      if (!cloudUrl || !config) {
        return null;
      }
      const endpoint = await this.oauthRepository.getLogoutEndpoint(config);
      return frameleafLogoutUrl(cloudUrl, endpoint, config.clientId, idToken);
    } catch (error) {
      this.logger.warn(`Could not end the Frameleaf session on sign-out: ${error}`);
      return null;
    }
  }

  private frameleafDeps() {
    return {
      configRepository: this.configRepository,
      databaseRepository: this.databaseRepository,
      systemMetadataRepository: this.systemMetadataRepository,
      instanceIdentityRepository: this.instanceIdentityRepository,
      frameleafCloudRepository: this.frameleafCloudRepository,
    };
  }

  async backchannelLogout(dto: OAuthBackchannelLogoutDto): Promise<void> {
    if (await this.frameleafBackchannelLogout(dto.logout_token)) {
      return;
    }

    const { oauth } = await this.getConfig({ withCache: false });
    if (!oauth.enabled) {
      throw new BadRequestException('Received backchannel logout request but OAuth is not enabled');
    }

    const claims = await this.verifyBackchannelLogoutToken(oauth, dto.logout_token);
    if (!claims) {
      throw new BadRequestException('Invalid logout token: no claims found');
    }
    if (!claims.sub && !claims.sid) {
      throw new BadRequestException('Invalid logout token: it must contain either a sub or a sid claim');
    }

    const invalidatedIds = await this.sessionRepository.invalidateOAuth({
      oauthSid: claims.sid,
      oauthId: claims.sub,
    });
    for (const sessionId of invalidatedIds) {
      await this.eventRepository.emit('SessionDelete', { sessionId });
    }
  }

  private async verifyBackchannelLogoutToken(
    oauth: Awaited<ReturnType<AuthService['getConfig']>>['oauth'],
    logoutToken: string,
  ) {
    try {
      return await this.oauthRepository.validateLogoutToken(oauth, logoutToken);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(`Error backchannel logout: ${message}`);
      if (error instanceof Error) {
        this.logger.error(error);
      }
      throw new BadRequestException('Error backchannel logout: token validation failed');
    }
  }

  /** Returns whether the token was Frameleaf's (and was handled). */
  private frameleafBackchannelLogout(logoutToken: string): Promise<boolean> {
    return frameleafBackchannelLogout(this.frameleafLogoutDeps(), logoutToken);
  }

  private frameleafLogoutDeps() {
    return {
      ...this.frameleafDeps(),
      oauthRepository: this.oauthRepository,
      frameleafAccountRepository: this.frameleafAccountRepository,
      sessionRepository: this.sessionRepository,
      eventRepository: this.eventRepository,
      logger: this.logger,
    };
  }

  async changePassword(auth: AuthDto, dto: ChangePasswordDto): Promise<UserAdminResponseDto> {
    const account = await this.userRepository.getForChangePassword(auth.user.id);
    const isInitialLocalSetup = !account.password && dto.password === '';

    const savedUser = isInitialLocalSetup
      ? await this.databaseRepository.withLock(DatabaseLock.FrameleafLinkAuthority, async () => {
          const owner = await this.initialPasswordOwner(auth);
          if (!owner) {
            throw new BadRequestException('Sign in again with the Frameleaf account that owns this library');
          }
          const passwordHash = await this.cryptoRepository.hashBcrypt(dto.newPassword, SALT_ROUNDS);
          const updated = await this.userRepository.setInitialLocalPassword(account.id, passwordHash, owner);
          if (!updated) {
            throw new ConflictException('The sign-in changed. Sign in again to continue');
          }
          return updated;
        })
      : await this.changeExistingPassword(account, dto.password, dto.newPassword);

    await this.eventRepository.emit('AuthChangePassword', {
      userId: account.id,
      currentSessionId: auth.session?.id,
      invalidateSessions: dto.invalidateSessions,
    });
    await this.recordAccountEvent({
      userId: account.id,
      sessionId: auth.session?.id ?? null,
      action: AccountEventAction.PasswordChanged,
      subject: auth.user.name,
    });

    return mapUserAdmin(savedUser);
  }

  private async changeExistingPassword(
    user: { id: string; password: string | null },
    password: string,
    newPassword: string,
  ) {
    await checkSecret(user.id, async (verify) => {
      await verify(async () => {
        if (!(await this.validateSecret(password, user.password))) {
          throw new BadRequestException('Wrong password');
        }
      });
    });
    return this.userRepository.update(user.id, {
      password: await this.cryptoRepository.hashBcrypt(newPassword, SALT_ROUNDS),
      shouldChangePassword: false,
    });
  }

  /** Only a fresh session tagged to the current instance owner can choose this account’s first password. */
  private async initialPasswordOwner(auth: AuthDto) {
    if (!auth.user.isAdmin || !auth.session || auth.apiKey || auth.sharedLink) return;
    const tag = await this.frameleafAccountRepository.getSession(auth.session.id);
    const notBefore = new Date(Date.now() - 10 * 60_000);
    if (!tag || tag.userId !== auth.user.id || tag.createdAt < notBefore) return;
    const { link, linked } = await readCloudLink({
      configRepository: this.configRepository,
      systemMetadataRepository: this.systemMetadataRepository,
    });
    if (linked && link?.accountId === tag.sub) return { sessionId: auth.session.id, subject: tag.sub, notBefore };
  }

  /** FL-538: who an emailed "choose a password" link is for, while it can still be used. */
  async checkPasswordLink(dto: PasswordLinkCheckDto): Promise<PasswordLinkCheckResponseDto> {
    const user = await this.userRepository.getByPasswordLink(this.cryptoRepository.hashSha256(dto.token));
    if (!user) {
      throw new BadRequestException('This link has expired or was already used');
    }
    return { name: user.name, email: user.email };
  }

  /**
   * FL-538: choose a password with an emailed link. The link works once; every session the account
   * had is signed out, as after any password change.
   */
  async redeemPasswordLink(dto: PasswordLinkRedeemDto): Promise<void> {
    const hash = this.cryptoRepository.hashSha256(dto.token);
    const account = await this.userRepository.getByPasswordLink(hash);
    if (!account) {
      throw new BadRequestException('This link has expired or was already used');
    }
    const hashedPassword = await this.cryptoRepository.hashBcrypt(dto.newPassword, SALT_ROUNDS);
    const user = account.importClaimPending
      ? await this.userRepository.redeemImportedAccountClaim(hash, hashedPassword)
      : await this.userRepository.redeemPasswordLink(hash, hashedPassword);
    if (!user) {
      throw new BadRequestException('This link has expired or was already used');
    }
    await this.eventRepository.emit('AuthChangePassword', { userId: user.id, invalidateSessions: true });
    await this.recordAccountEvent({
      userId: user.id,
      action: AccountEventAction.PasswordChanged,
      subject: account.name,
      detail: 'link',
    });
  }

  async setupPinCode(auth: AuthDto, { pinCode }: PinCodeSetupDto): Promise<void> {
    const credentials = await this.userRepository.getForPinCode(auth.user.id);
    if (!credentials) {
      throw new UnauthorizedException();
    }
    if (credentials.pinCode) {
      throw new BadRequestException('User already has a PIN code');
    }

    const pinDigest = await this.cryptoRepository.hashBcrypt(pinCode, SALT_ROUNDS);
    await this.lockedEncryption.withKeyFileLock(auth.user.id, async () => {
      const rollback = await this.lockedEncryption.onPinSet(auth.user.id, pinCode);
      await this.storePinCode(auth.user.id, credentials, pinDigest, rollback);
    });
    await this.recordPinChange(auth, 'set');
  }

  private recordPinChange(auth: AuthDto, detail: 'set' | 'changed' | 'reset') {
    return this.recordAccountEvent({
      userId: auth.user.id,
      sessionId: auth.session?.id ?? null,
      action: AccountEventAction.PinChanged,
      subject: auth.user.name,
      detail,
    });
  }

  async resetPinCode(auth: AuthDto, dto: PinCodeResetDto): Promise<void> {
    await this.lockedEncryption.assertPinResettable(auth.user.id);
    const verified = await this.validatePinCode(auth.user.id, dto);

    const cleared = await this.userRepository.setPinCodeAndLockSessions(auth.user.id, verified, null);
    if (!cleared) {
      throw new UnauthorizedException('Your PIN or password changed; try again');
    }

    await this.lockedEncryption.onSessionsLocked(auth.user.id);
    this.websocketRepository.clientSend('on_session_lock', auth.user.id);
    await this.recordPinChange(auth, 'reset');
  }

  async changePinCode(auth: AuthDto, dto: PinCodeChangeDto): Promise<void> {
    const verified = await this.validatePinCode(auth.user.id, dto);
    const nextDigest = await this.cryptoRepository.hashBcrypt(dto.newPinCode, SALT_ROUNDS);

    await this.lockedEncryption.withKeyFileLock(auth.user.id, async () => {
      const rollback = await this.lockedEncryption.onPinSet(auth.user.id, dto.newPinCode, dto.pinCode);
      await this.storePinCode(auth.user.id, verified, nextDigest, rollback);
    });

    this.websocketRepository.clientSend('on_session_lock', auth.user.id);
    await this.recordPinChange(auth, 'changed');
  }

  /** Stores a PIN (locking every session); `undo` puts the Locked key file back if it isn't stored. */
  private async storePinCode(
    userId: string,
    verified: { pinCode: string | null; password: string | null },
    hashed: string,
    undo: () => Promise<void>,
  ) {
    let stored = false;
    try {
      stored = await this.userRepository.setPinCodeAndLockSessions(userId, verified, hashed);
    } finally {
      if (!stored) {
        await undo();
      }
    }
    if (!stored) {
      throw new UnauthorizedException('Your PIN or password changed; try again');
    }
    await this.lockedEncryption.onSessionsLocked(userId);
  }

  private async validatePinCode(userId: string, dto: { pinCode?: string; password?: string }) {
    return checkSecret(userId, async (verify) => {
      const credentials = await this.userRepository.getForPinCode(userId);
      await verify(() => this.assertValidPinOrPassword(credentials, dto));
      return credentials;
    });
  }

  private async assertValidPinOrPassword(
    credentials: { pinCode: string | null; password: string | null },
    proof: { pinCode?: string; password?: string },
  ): Promise<void> {
    if (!credentials.pinCode) {
      throw new BadRequestException('User does not have a PIN code');
    }

    if (proof.password) {
      const ok = await this.validateSecret(proof.password, credentials.password);
      if (!ok) {
        throw new BadRequestException('Wrong password');
      }
      return;
    }

    if (proof.pinCode) {
      const ok = await this.validateSecret(proof.pinCode, credentials.pinCode);
      if (!ok) {
        throw new BadRequestException('Wrong PIN code');
      }
      return;
    }

    throw new BadRequestException('Either password or pinCode is required');
  }

  /**
   * `POST auth/admin-sign-up`: the first administrator. FL-292: only from the home network.
   */
  async adminSignUp(dto: SignUpDto, client: SetupClient): Promise<UserAdminResponseDto> {
    return whileClaimable(this.setupGate, client, async () => {
      const admin = await this.createUser({
        isAdmin: true,
        email: dto.email,
        name: dto.name,
        password: dto.password,
        // The administrator chose this password themselves: there is nothing to change at first sign-in.
        shouldChangePassword: false,
        storageLabel: 'admin',
      });
      await this.recordAdminEvents([
        {
          userId: admin.id,
          actorId: admin.id,
          action: AdminAuditAction.AccountCreated,
          subject: admin.name,
          detail: 'server-claimed:web',
        },
      ]);
      this.logger.log(`This server was set up (${client.ip}): ${admin.email} administers it`);
      return mapUserAdmin(admin);
    });
  }

  /** The narrow offline album grant never inherits a browser's PIN elevation. */
  async authorizeOfflineAlbumSession(sessionId: string, ownerId: string): Promise<AuthDto | undefined> {
    const user = await this.sessionRepository.getOfflineAlbumOwner(sessionId, ownerId);
    if (!user) return;
    const auth: AuthDto = { user, session: { id: sessionId, hasElevatedPermission: false } };
    const hiddenContent = await this.getHiddenContentFilter(auth, false);
    if (hasHiddenContentFilter(hiddenContent)) {
      auth.suppressedContent = hiddenContent;
      auth.hiddenContent = hiddenContent;
      auth.hideNsfwAssets = true;
    }
    return auth;
  }

  async authenticate(request: ValidateRequest): Promise<AuthDto> {
    const { headers, queryParams, metadata } = request;
    const bearer = extractBearerToken(headers);

    let auth: AuthDto;
    if (isDesktopOfflineGrantToken(bearer)) {
      if (!this.desktopOfflineGrants) {
        throw new UnauthorizedException('Invalid offline grant');
      }
      if (!isAllowedDesktopOfflineRoute(metadata.method, metadata.uri)) {
        this.logger.warn(`Denied a desktop offline grant access to ${metadata.method ?? 'UNKNOWN'} ${metadata.uri}`);
        throw new ForbiddenException('This offline grant cannot access this route');
      }
      auth = await this.desktopOfflineGrants.validateGrantToken(bearer);
    } else if (isOAuthAccessToken(bearer)) {
      auth = await this.oauthApps.validateAccessToken(bearer, metadata.via);
    } else {
      auth = await this.validateCredentials({ headers, queryParams }, metadata.refreshElevation !== false);
    }

    if (auth.oauthApp) {
      await this.countAppRequest(auth.oauthApp.grantId, metadata);
    }

    const requiredPermission = metadata.permission ?? Permission.All;
    this.enforceOAuthAppScope(auth, metadata, requiredPermission);

    if (!metadata.remoteSignInExempt) {
      await this.applySessionPolicy(auth, {
        via: metadata.via,
        adminRoute: metadata.adminRoute,
        uri: metadata.uri,
        passwordChangeExempt: metadata.passwordChangeExempt,
      });
    }

    if (!metadata.passwordChangeExempt && passwordChangeRequired(auth)) {
      this.logger.debug(`Denied access before the required password change: ${metadata.uri}`);
      throw passwordChangeRefusal();
    }

    if (metadata.adminRoute && !auth.user.isAdmin) {
      this.logger.warn(`Denied access to admin only route: ${metadata.uri}`);
      throw new ForbiddenException('Forbidden');
    }

    await this.enforceSharedLinkAccess(auth, headers, metadata);

    if (
      auth.apiKey &&
      requiredPermission !== false &&
      !isGranted({ requested: [requiredPermission], current: auth.apiKey.permissions })
    ) {
      throw new ForbiddenException(`Missing required permission: ${requiredPermission}`);
    }

    return this.applyHiddenContent(auth);
  }

  private enforceOAuthAppScope(
    auth: AuthDto,
    metadata: ValidateRequestMetadata,
    requiredPermission: Permission | false,
  ): void {
    const resource = auth.oauthApp?.resource;

    if (metadata.connect) {
      requireConnectPolicy(auth);
      if (!metadata.connectResource || resource !== metadata.connectResource) {
        throw new UnauthorizedException('Wrong Connect resource');
      }
    } else if (auth.oauthApp?.accessPolicy || isConnectResource(resource)) {
      throw new UnauthorizedException('This connected app token is restricted to Connect');
    }

    if (resource && (new URL(resource).pathname === MCP_PATH || isAssistantResource(resource))) {
      throw new UnauthorizedException('This connected app token is for the MCP endpoint');
    }

    if (auth.oauthApp && (metadata.adminRoute || (requiredPermission === false && !metadata.connect))) {
      this.logger.warn(`Denied a connected app access to ${metadata.uri}`);
      throw new ForbiddenException('Connected apps can’t use this');
    }
  }

  private async enforceSharedLinkAccess(
    auth: AuthDto,
    headers: IncomingHttpHeaders,
    metadata: ValidateRequestMetadata,
  ): Promise<void> {
    if (!auth.sharedLink) {
      return;
    }

    if (!metadata.sharedLinkRoute) {
      this.logger.warn(`Denied access to non-shared route: ${metadata.uri}`);
      throw new ForbiddenException('Forbidden');
    }

    if (auth.sharedLink.uploadOnly && !metadata.sharedLinkUploadOnly) {
      this.logger.debug(`Denied an upload-only link access to ${metadata.uri}`);
      throw new ForbiddenException('This link only takes uploads');
    }

    if (metadata.sharedLinkPassword !== false) {
      const unlockTokens = (readCookieValue(headers, AuthCookie.SharedLinkToken) ?? '').split(',').filter(Boolean);
      await requireSharedLinkUnlocked(
        this.cryptoRepository,
        () => identityDirectory(this.configRepository),
        auth.sharedLink,
        unlockTokens,
      );
    }
  }

  /**
   * FL-1421: every request a connected app's token authenticates counts for its grant, from any address,
   * at home and away, whether or not the request is then allowed. A session or API key of the same person
   * has no such counter. Going over answers 429 with `Retry-After`. When the counters cannot be reached, a
   * remote request is refused (503) and a request from the home network is let through with a warning, as
   * `RateLimitGuard` does.
   */
  private async countAppRequest(grantId: string, { via, media }: ValidateRequest['metadata']): Promise<void> {
    const check = oauthGrantCheck(grantId, media === true);
    let hit: RateLimitHit;
    try {
      hit = await this.rateLimits.hit(check.key, check.windowSeconds);
    } catch (error) {
      if (isRemoteVia(via)) {
        this.logger.error(
          `Rate limit counters are unavailable; a connected app's remote request was refused: ${error}`,
        );
        throw new ServiceUnavailableException({
          message: 'This server is busy. Try again in a moment.',
          error: 'Service Unavailable',
          statusCode: 503,
          retryAfter: COUNTERS_UNAVAILABLE_RETRY_AFTER,
        });
      }
      this.logger.warn(
        `Rate limit counters are unavailable; a connected app's request from home was allowed: ${error}`,
      );
      return;
    }
    if (hit.count > check.limit) {
      throw rateLimitedException(hit.resetSeconds);
    }
  }

  async authenticateMcp(headers: IncomingHttpHeaders, resource: string, via: FrameleafVia | null) {
    const token = extractBearerToken(headers);
    if (!isOAuthAccessToken(token)) {
      throw new UnauthorizedException();
    }
    return this.authorizeMcpGrant(await this.oauthApps.validateAccessToken(token, via), resource, via);
  }

  async authorizeMcpGrant(
    auth: AuthDto,
    resource: string,
    via: FrameleafVia | null,
  ): Promise<AuthDto & { oauthApp: AuthOAuthApp }> {
    const oauthApp = auth.oauthApp;
    if (oauthApp?.resource !== resource || oauthApp?.accessPolicy || isConnectResource(resource)) {
      throw new UnauthorizedException();
    }
    await this.applySessionPolicy(auth, { via, adminRoute: false, uri: MCP_PATH });
    return this.applyHiddenContent({ ...auth, oauthApp });
  }

  async authorizeConnectGrant(auth: AuthDto, resource: string, via: FrameleafVia | null): Promise<AuthDto> {
    requireConnectPolicy(auth);
    if (auth.oauthApp!.resource !== resource) throw new UnauthorizedException('Wrong Connect resource');
    await this.countAppRequest(auth.oauthApp!.grantId, {
      adminRoute: false,
      sharedLinkRoute: false,
      uri: CONNECT_PATH,
      via,
      media: true,
    });
    await this.applySessionPolicy(auth, { via, adminRoute: false, uri: CONNECT_PATH });
    return this.applyHiddenContent(auth);
  }

  private async applyHiddenContent<T extends AuthDto>(auth: T): Promise<T> {
    const filter = await this.getHiddenContentFilter(auth, false);
    if (hasHiddenContentFilter(filter)) {
      auth.suppressedContent = filter;
      if (!auth.session?.hasElevatedPermission) {
        auth.hiddenContent = filter;
        auth.hideNsfwAssets = true;
      }
    }

    return auth;
  }

  /**
   * FL-161 (instance contract "Via-header contract") and unified sign-in (spec 2026-11-11): the one place a
   * request's sign-in is judged. A public shared link passes. A session is judged by `evaluateSession` against
   * how it was made (`session_sign_in`): away from home it must come from Frameleaf or a passkey (or an
   * allowed password with the authenticator), administrator routes need a Verified sign-in, and a person's
   * local authenticator is never skipped after a Basic Frameleaf sign-in. An API key passes away from home
   * only when its owner's account here is linked to a Frameleaf account. Refusals are 403
   * `frameleaf_sign_in_required` or `verification_required`; at home sessions are judged only by the rules
   * that apply there.
   */
  private async applySessionPolicy(
    auth: AuthDto,
    {
      via,
      adminRoute,
      uri,
      passwordChangeExempt,
    }: { via: FrameleafVia | null | undefined; adminRoute: boolean; uri: string; passwordChangeExempt?: boolean },
  ): Promise<void> {
    const away = isRemoteVia(via);
    if (auth.sharedLink) {
      return;
    }
    if (!auth.session) {
      if (away && !(auth.apiKey && (await this.frameleafAccountRepository.getLinkByUser(auth.user.id)))) {
        this.logger.warn(`Denied remote access (${via}) without a Frameleaf sign-in: ${uri}`);
        throw frameleafSignInRequired();
      }
      return;
    }
    const { frameleafCloud, signInPolicy } = await this.getConfig({ withCache: true });
    const sessionId = auth.session.id;
    let tagged: boolean | undefined;
    const hasTag = async () => (tagged ??= !!(await this.frameleafAccountRepository.getSession(sessionId)));
    let record = auth.session.signIn ?? undefined;
    if (!record) {
      // a session with no record (made outside createSession) is an older session: at home it keeps today's
      // rights unless "Apply to older apps too" is on; otherwise it is judged by its Frameleaf tag or passkey link
      if (!away && !signInPolicy.applyToOlderApps) {
        return;
      }
      const frameleaf = await hasTag();
      const passkey = !frameleaf && (await this.passkeyRepository.isPasskeySession(sessionId));
      record = {
        source: frameleaf ? 'frameleaf' : 'local',
        methods: passkey ? ['passkey'] : [],
        level: passkey ? 'verified' : 'basic',
        legacy: true,
      };
    }
    // a Frameleaf sign-in counts away from home only while its live tag exists (unlinking removes the tag and keeps
    // the session); without it nothing Cloud vouched for counts, and it is not a password sign-in either
    const frameleafTagged = !away || record.source !== 'frameleaf' || (await hasTag());
    // the authenticator matters only for a Basic sign-in from Frameleaf, or when everyone needs two steps:
    // look it up only then
    const hasAuthenticator =
      record.level === 'basic' && (record.source === 'frameleaf' || signInPolicy.require === 'everyone')
        ? !!(await this.userRepository.getTwoFactor(auth.user.id))?.enabledAt
        : false;
    const decision = evaluateSession({
      away,
      isAdmin: auth.user.isAdmin,
      adminRoute,
      record,
      requirement: signInPolicy.require ?? DEFAULT_SIGN_IN_REQUIREMENT,
      applyToOlderApps: !!signInPolicy.applyToOlderApps,
      allowPasswordOverRelay: frameleafCloud.remoteAccess.allowPasswordOverRelay,
      hasAuthenticator,
      frameleafTagged,
    });
    if (decision.ok) {
      return;
    }
    if (decision.code === 'frameleaf_sign_in_required') {
      this.logger.warn(`Denied remote access (${via}) without a Frameleaf sign-in: ${uri}`);
      throw frameleafSignInRequired();
    }
    if (decision.code === 'two_factor_setup_required') {
      // FL-2100: with both due the new password comes first, then the authenticator
      if (SETUP_ROUTES.test(uri) || (passwordChangeExempt && passwordChangeRequired(auth))) {
        return;
      }
      throw twoFactorSetupRequired();
    }
    throw await this.sessionVerificationRequired(auth, record?.source === 'frameleaf');
  }

  /** The `verification_required` answer for a session: Cloud's step-up, or the local authenticator code. */
  private async sessionVerificationRequired(auth: AuthDto, viaFrameleaf: boolean) {
    const twoFactor = await this.userRepository.getTwoFactor(auth.user.id);
    const methods: VerificationMethod[] = [];
    if (viaFrameleaf) methods.push('frameleaf');
    if (twoFactor?.enabledAt) methods.push('totp', 'recovery_code');
    const payload: VerificationTransaction = {
      k: 'session',
      sid: auth.session!.id,
      sub: auth.user.id,
      exp: epochSeconds(new Date()) + VERIFICATION_TRANSACTION_SECONDS,
    };
    return verificationRequired(methods, await signToken(this.twoFactorMac('verification'), payload, auth.session!.id));
  }

  /**
   * `POST auth/step-up`: answer a `verification_required` with the local authenticator (a code or a recovery
   * code). The session then counts as Verified. Cloud's own step-up is answered with a new exchange token
   * instead (`POST oauth/frameleaf/exchange`).
   */
  async stepUp(auth: AuthDto, dto: StepUpDto, loginDetails: LoginDetails): Promise<void> {
    if (!auth.session) {
      throw new BadRequestException('This endpoint can only be used with a session token');
    }
    requireOneSecondFactor(dto);
    const now = new Date();
    const transaction = await verifyToken<VerificationTransaction>(
      this.twoFactorMac('verification'),
      dto.transaction,
      auth.session.id,
      now,
    );
    const twoFactor = await this.userRepository.getTwoFactor(auth.user.id);
    if (
      transaction?.k !== 'session' ||
      transaction.sid !== auth.session.id ||
      transaction.sub !== auth.user.id ||
      !twoFactor?.enabledAt
    ) {
      throw new UnauthorizedException(TWO_FACTOR_EXPIRED);
    }
    const user = await this.userRepository.get(auth.user.id, {});
    const verified = await this.signInSecurity.attempt('two-factor', auth.user.id, loginDetails, async (backoff) => {
      if (!(await this.checkSecondFactor(auth.user.id, twoFactor.secret, dto, now))) {
        await this.signInSecurity.failed(backoff, user);
        return false;
      }
      await this.signInSecurity.succeeded(backoff);
      return true;
    });
    if (!verified) {
      throw new UnauthorizedException(dto.code ? TWO_FACTOR_WRONG_CODE : TWO_FACTOR_WRONG_RECOVERY_CODE);
    }
    await this.sessionRepository.raiseSignIn(auth.session.id, dto.recoveryCode ? 'recovery_code' : 'totp');
  }

  /**
   * FL-161: originals, archive downloads and database backups are refused over the relay unless an
   * administrator allowed them (`frameleafCloud.remoteAccess.allowOriginalsOverRelay`). Thumbnails,
   * previews and playback are not marked and keep working; direct and home connections are unchanged.
   */
  async requireOriginalTransfer(via: FrameleafVia | null | undefined, uri: string): Promise<void> {
    if (via !== 'relay') {
      return;
    }
    const config = await this.getConfig({ withCache: true });
    if (config.frameleafCloud.remoteAccess.allowOriginalsOverRelay) {
      return;
    }
    this.logger.warn(`Refused an original transfer over the relay: ${uri}`);
    throw new ForbiddenException({
      message: RELAY_ORIGINALS_REFUSED_MESSAGE,
      error: 'Forbidden',
      statusCode: 403,
      code: RELAY_ORIGINALS_REFUSED,
    });
  }

  /**
   * FL-161: a websocket handshake. Its `Origin` must be this server's own, its external domain or a
   * published Frameleaf name (the socket carries the visitor's cookies, so no other page may open it);
   * its arrival is read from the edge worker's headers, and it then authenticates like any request.
   */
  async authenticateWebsocket(headers: IncomingHttpHeaders): Promise<{ auth: AuthDto; via: FrameleafVia | null }> {
    const via = frameleafVia(headers, this.configRepository.getEnv().frameleafCloud.edge.secret);
    if (!via && claimsFrameleafVia(headers)) {
      // like the via middleware: an arrival claim the edge worker did not vouch for is never home
      this.logger.warn('Refused a websocket that claims a Frameleaf arrival without the edge secret');
      throw new ForbiddenException(
        'This request claims to come through Frameleaf remote access, but the claim could not be verified',
      );
    }
    const origin = Array.isArray(headers.origin) ? headers.origin[0] : headers.origin;
    if (origin !== undefined && !this.configRepository.isDev()) {
      const origins = await this.getAllowedOrigins();
      if (!websocketOriginAllowed(origin, { hosts: requestHosts(headers), origins })) {
        this.logger.warn(`Refused a websocket from origin ${JSON.stringify(origin)}`);
        throw new ForbiddenException('This page may not connect to this server');
      }
    }
    const auth = await this.authenticate({
      headers,
      queryParams: {},
      metadata: { adminRoute: false, sharedLinkRoute: false, uri: '/api/socket.io', via },
    });
    return { auth, via };
  }

  /** The external domain and the published Frameleaf names of a linked server. */
  private async getAllowedOrigins(): Promise<string[]> {
    const config = await this.getConfig({ withCache: true });
    const { link, linked } = await readCloudLink({
      configRepository: this.configRepository,
      systemMetadataRepository: this.systemMetadataRepository,
    });
    const services: Record<string, unknown> = (linked ? link?.services : null) ?? {};
    return allowedOrigins([
      config.server.externalDomain,
      typeof services.relayOrigin === 'string' ? services.relayOrigin : null,
      typeof services.publicUrl === 'string' ? services.publicUrl : null,
    ]);
  }

  /** The cookie goes along whatever page sent the request, so a page of another origin may not use it. */
  private async requireOwnPage(headers: IncomingHttpHeaders): Promise<void> {
    if (
      this.configRepository.isDev() ||
      cookieRequestAllowed(headers, []) ||
      cookieRequestAllowed(headers, await this.getAllowedOrigins())
    ) {
      return;
    }
    this.logger.warn(`Refused a signed-in request from another page: ${JSON.stringify(headers.origin ?? 'no origin')}`);
    throw new ForbiddenException('This page may not connect to this server');
  }

  private async getUserSuppression(userId: string) {
    const now = Date.now();
    const cached = this.suppressionCache.get(userId);
    if (cached && cached.expiresAt > now) {
      this.suppressionCache.delete(userId);
      this.suppressionCache.set(userId, cached);
      return cached.suppression;
    }
    const generation = this.suppressionCacheGeneration;
    const metadata = (await this.userRepository.getMetadata(userId)) ?? [];
    const suppression = getPreferences(metadata).privacy.suppression;
    if (this.suppressionCacheGeneration === generation) {
      if (this.suppressionCache.size >= SUPPRESSION_CACHE_MAX_SIZE && !this.suppressionCache.has(userId)) {
        const oldest = this.suppressionCache.keys().next().value;
        if (oldest !== undefined) {
          this.suppressionCache.delete(oldest);
        }
      }
      this.suppressionCache.delete(userId);
      this.suppressionCache.set(userId, { suppression, expiresAt: Date.now() + SUPPRESSION_CACHE_TTL_MS });
    }
    return suppression;
  }

  private async getHiddenContentFilter(auth: AuthDto, includeNsfw: boolean): Promise<HiddenContentFilter> {
    const suppression = await this.getUserSuppression(auth.user.id);

    return {
      userId: auth.user.id,
      includeNsfw,
      tagIds: [...suppression.tagIds],
      personIds: [...suppression.personIds],
      petIds: [...suppression.petIds],
      scope: suppression.scope,
    };
  }

  private async validateCredentials(
    { headers, queryParams }: Omit<ValidateRequest, 'metadata'>,
    refreshElevation = true,
  ): Promise<AuthDto> {
    const shareKey = (headers[RequestHeader.SharedLinkKey] || queryParams[RequestQuery.SharedLinkKey]) as
      string | undefined;
    if (shareKey) {
      return this.validateSharedLinkKey(shareKey);
    }

    const shareSlug = (headers[RequestHeader.SharedLinkSlug] || queryParams[RequestQuery.SharedLinkSlug]) as
      string | undefined;
    if (shareSlug) {
      return this.validateSharedLinkSlug(shareSlug);
    }

    const explicitSession = (headers[RequestHeader.UserToken] ||
      headers[RequestHeader.SessionToken] ||
      queryParams[RequestQuery.SessionKey] ||
      extractBearerToken(headers)) as string | undefined;
    const cookieSession = explicitSession ? null : readCookieValue(headers, AuthCookie.AccessToken);
    const sessionToken = explicitSession || cookieSession;

    if (sessionToken) {
      if (!explicitSession) {
        await this.requireOwnPage(headers);
      }
      return this.validateSession(sessionToken, headers, refreshElevation);
    }

    const apiKey = (headers[RequestHeader.ApiKey] || queryParams[RequestQuery.ApiKey]) as string | undefined;
    if (apiKey) {
      return this.validateApiKey(apiKey);
    }

    throw new UnauthorizedException('Authentication required');
  }

  getMobileRedirect(url: string): string {
    const query = url.split('?', 2)[1] ?? '';
    return `${MOBILE_REDIRECT}?${query}`;
  }

  getFrameleafMobileRedirect(url: string): string {
    const query = url.split('?', 2)[1] ?? '';
    return `${FRAMELEAF_MOBILE_REDIRECT}?${query}`;
  }

  async authorize(dto: OAuthConfigDto) {
    const { oauth } = await this.getConfig({ withCache: false });
    if (!oauth.enabled) {
      throw new BadRequestException('OAuth is not enabled');
    }

    const redirectUri = rewriteMobileRedirect(oauth, dto.redirectUri);
    // both ways to ask for a new sign-in: some providers ignore one of them. A provider that ignores both still sends
    // the time of the real sign-in, which is what counts
    const provider = dto.reauthenticate ? { ...oauth, prompt: 'login' } : oauth;
    const extraOptions = dto.reauthenticate ? { maxAge: 0 } : {};
    return this.oauthRepository.authorize(provider, redirectUri, dto.state, dto.codeChallenge, extraOptions);
  }

  async callback(dto: OAuthCallbackDto, headers: IncomingHttpHeaders, details: LoginDetails) {
    const loginDetails = withCapabilities(details, dto.capabilities);
    const { oauth, user: userConfig } = await this.getConfig({ withCache: false });
    if (!oauth.enabled) {
      throw new BadRequestException('OAuth is not enabled');
    }

    const { state, codeVerifier } = this.requireOAuthPkceParams(dto, headers);
    const callbackUrl = rewriteMobileRedirect(oauth, dto.url);
    const exchange = await this.oauthRepository.getProfileAndOAuthSid(oauth, callbackUrl, state, codeVerifier);
    const { profile, sid: oauthSid, idToken: oauthBearerToken, idClaims } = exchange;

    this.logger.debug(`Logging in with OAuth: ${JSON.stringify(profile)}`);
    const normalizedEmail = profile.email ? profile.email.trim().toLowerCase() : undefined;
    const emailError = emailVerificationProblem(profile);

    let account = await this.resolveOrLinkOAuthUser(profile, normalizedEmail, emailError);
    const claimRole = extractRoleFromProfile(profile, oauth.roleClaim);
    const shouldBeAdmin = claimRole === 'admin';

    if (account && claimRole && shouldBeAdmin !== account.isAdmin) {
      account = await this.userRepository.update(account.id, { isAdmin: shouldBeAdmin });
    }

    if (!account) {
      account = await this.registerOAuthUser({
        profile,
        normalizedEmail,
        emailError,
        oauth,
        defaultNewUserQuota: userConfig.newUserStorageQuota,
        isAdmin: shouldBeAdmin,
      });
    }

    if (!account.profileImagePath && profile.picture) {
      await this.syncProfilePicture(account, profile.picture);
    }

    const providerAuthTime =
      typeof idClaims?.auth_time === 'number' ? new Date(idClaims.auth_time * 1000) : new Date(0);

    return this.createLoginResponse(
      account,
      loginDetails,
      { sid: oauthSid, bearerToken: oauthBearerToken },
      'oauth',
      [OIDC_METHOD],
      providerAuthTime,
    );
  }

  private requireOAuthPkceParams(
    dto: OAuthCallbackDto,
    headers: IncomingHttpHeaders,
  ): { state: string; codeVerifier: string } {
    const state = dto.state ?? readCookieValue(headers, AuthCookie.OAuthState);
    if (!state?.length) {
      throw new BadRequestException('OAuth state is missing');
    }

    const codeVerifier = dto.codeVerifier ?? readCookieValue(headers, AuthCookie.OAuthCodeVerifier);
    if (!codeVerifier?.length) {
      throw new BadRequestException('OAuth code verifier is missing');
    }

    return { state, codeVerifier };
  }

  private async resolveOrLinkOAuthUser(
    profile: OAuthProfile,
    normalizedEmail: string | undefined,
    emailError: string | null,
  ): Promise<UserAdmin | undefined> {
    const bySub = await this.userRepository.getByOAuthId(profile.sub);
    if (bySub) {
      if (bySub.importClaimPending) {
        throw new BadRequestException('OAuth authentication failed');
      }
      return bySub;
    }

    if (!normalizedEmail) {
      return undefined;
    }

    const byEmail = await this.userRepository.getByEmail(normalizedEmail);
    if (!byEmail) {
      return undefined;
    }
    if (byEmail.importClaimPending) {
      throw new BadRequestException('OAuth authentication failed');
    }
    if (emailError) {
      this.logger.warn(`OAuth login refused: ${normalizedEmail} is not verified by the provider`);
      throw new BadRequestException(emailError);
    }
    if (byEmail.oauthId) {
      this.logger.debug('OAuth login conflict: email already linked to different account');
      throw new BadRequestException('OAuth authentication failed');
    }

    return this.userRepository.update(byEmail.id, { oauthId: profile.sub });
  }

  private async registerOAuthUser({
    profile,
    normalizedEmail,
    emailError,
    oauth,
    defaultNewUserQuota,
    isAdmin,
  }: {
    profile: OAuthProfile;
    normalizedEmail: string | undefined;
    emailError: string | null;
    oauth: Awaited<ReturnType<AuthService['getConfig']>>['oauth'];
    defaultNewUserQuota: number | null | undefined;
    isAdmin: boolean;
  }): Promise<UserAdmin> {
    if (!oauth.autoRegister) {
      this.logger.warn(
        `Unable to register ${profile.sub}/${normalizedEmail || '(no email)'}. User does not exist and auto registering is disabled. To enable set OAuth Auto Register to true in admin settings.`,
      );
      throw new BadRequestException('OAuth authentication failed');
    }

    if (!normalizedEmail) {
      throw new BadRequestException('OAuth profile does not have an email address');
    }

    if (emailError) {
      this.logger.warn(`OAuth registration refused: ${normalizedEmail} is not verified by the provider`);
      throw new BadRequestException(emailError);
    }

    this.logger.log(`Registering new user: ${profile.sub}/${normalizedEmail}`);

    const storageLabel = extractClaimValue(profile, {
      key: oauth.storageLabelClaim,
      fallback: '',
      validate: (value): value is string => typeof value === 'string',
    });
    const storageQuota = extractClaimValue(profile, {
      key: oauth.storageQuotaClaim,
      fallback: defaultNewUserQuota ?? oauth.defaultStorageQuota,
      validate: (value) => Number(value) >= 0,
    });

    return this.createUser({
      name: buildOAuthDisplayName(profile, normalizedEmail),
      email: normalizedEmail,
      oauthId: profile.sub,
      quotaSizeInBytes: storageQuota === null ? null : storageQuota * DecimalSize.GB,
      storageLabel: storageLabel || null,
      isAdmin,
    });
  }

  private async syncProfilePicture(account: UserAdmin, pictureUrl: string): Promise<void> {
    try {
      const priorPath = account.profileImagePath;
      const imageBytes = await this.oauthRepository.getProfilePicture(pictureUrl);
      const config = await this.getConfig({ withCache: true });

      const savedPath = await generateProfileImage(
        { media: this.mediaRepository, crypto: this.cryptoRepository, storageCore: this.storageCore },
        config,
        account.id,
        Buffer.from(imageBytes),
      );

      await this.userRepository.update(account.id, {
        profileImagePath: savedPath,
        profileImageAssetId: null,
        profileChangedAt: new Date(),
      });

      if (priorPath) {
        await this.jobRepository.queue({ name: JobName.FileDelete, data: { files: [priorPath] } });
      }
    } catch (error: unknown) {
      const stack = error instanceof Error ? error.stack : undefined;
      this.logger.warn(`Unable to sync oauth profile picture: ${error}\n${stack}`);
    }
  }

  async link(auth: AuthDto, dto: OAuthCallbackDto, headers: IncomingHttpHeaders): Promise<UserAdminResponseDto> {
    const { state, codeVerifier } = this.requireOAuthPkceParams(dto, headers);
    const { oauth } = await this.getConfig({ withCache: false });

    const { profile, sid, idToken } = await this.oauthRepository.getProfileAndOAuthSid(
      oauth,
      dto.url,
      state,
      codeVerifier,
    );
    const oauthId = profile.sub;

    const existingOwner = await this.userRepository.getByOAuthId(oauthId);
    if (existingOwner && existingOwner.id !== auth.user.id) {
      this.logger.warn(`OAuth link account failed: sub is already linked to another user (${existingOwner.email}).`);
      throw new BadRequestException('This OAuth account has already been linked to another user.');
    }

    if (auth.session && (sid || idToken)) {
      await this.sessionRepository.update(auth.session.id, {
        oauthSid: sid,
        oauthBearerToken: idToken,
      });
    }

    const updated = await this.userRepository.update(auth.user.id, { oauthId });
    return mapUserAdmin(updated);
  }

  async unlink(auth: AuthDto): Promise<UserAdminResponseDto> {
    if (auth.session) {
      await this.sessionRepository.update(auth.session.id, { oauthSid: null, oauthBearerToken: null });
    }

    const updated = await this.userRepository.update(auth.user.id, { oauthId: null });
    return mapUserAdmin(updated);
  }

  private async resolveLogoutRedirect(authType: AuthType, idToken?: string | null): Promise<string> {
    if (authType !== AuthType.OAuth) {
      return LOGIN_URL;
    }

    const { oauth } = await this.getConfig({ withCache: false });
    if (!oauth.enabled) {
      return LOGIN_URL;
    }

    const endpoint = oauth.endSessionEndpoint || (await this.oauthRepository.getLogoutEndpoint(oauth));
    if (!endpoint) {
      return LOGIN_URL;
    }

    let target: URL;
    try {
      target = checkSafeEndpointUrl(endpoint, { allowHttp: oauth.allowInsecureRequests });
    } catch {
      this.logger.warn('Refused unsafe OAuth end-session redirect endpoint');
      return LOGIN_URL;
    }
    if (idToken) {
      target.searchParams.set('id_token_hint', idToken);
    }
    return target.href;
  }

  async validateSharedLinkKey(key: string | string[]): Promise<AuthDto> {
    const rawKey = extractSingleParam(key);
    const encoding = rawKey.length === HEX_SHARE_KEY_LENGTH ? 'hex' : 'base64url';
    const record = await this.sharedLinkRepository.getByKey(Buffer.from(rawKey, encoding));

    if (!isActiveSharedLink(record)) {
      throw this.buildSharedLinkAuthError(record, 'Invalid share key');
    }

    return { user: record.user, sharedLink: record };
  }

  async validateSharedLinkSlug(slug: string | string[]): Promise<AuthDto> {
    const rawSlug = extractSingleParam(slug);
    const record = await this.sharedLinkRepository.getBySlug(rawSlug);

    if (!isActiveSharedLink(record)) {
      throw this.buildSharedLinkAuthError(record, 'Invalid share slug');
    }

    return { user: record.user, sharedLink: record };
  }

  private buildSharedLinkAuthError(
    record: (AuthSharedLink & { user: AuthUser | null }) | undefined,
    message: string,
  ): UnauthorizedException {
    const isExpired = Boolean(record?.user && record.expiresAt && new Date(record.expiresAt) <= new Date());
    return isExpired
      ? new UnauthorizedException({ message, error: 'Unauthorized', statusCode: 401, reason: 'expired' })
      : new UnauthorizedException(message);
  }

  private async validateApiKey(rawKey: string): Promise<AuthDto> {
    const digest = this.cryptoRepository.hashSha256(rawKey);
    const record = await this.apiKeyRepository.getKey(digest);
    if (!record?.user) {
      throw new UnauthorizedException('Invalid API key');
    }

    void this.recordApiKeyUse(record.id);
    return { user: record.user, apiKey: record };
  }

  private async recordApiKeyUse(id: string): Promise<void> {
    const now = Date.now();
    if (now - (apiKeyUseRecorded.get(id) ?? 0) < API_KEY_USE_INTERVAL_MS) {
      return;
    }
    apiKeyUseRecorded.set(id, now);
    try {
      const used = (await this.systemMetadataRepository.get(SystemMetadataKey.ApiKeyLastUsed)) ?? {};
      await this.systemMetadataRepository.set(SystemMetadataKey.ApiKeyLastUsed, {
        ...used,
        [id]: new Date(now).toISOString(),
      });
    } catch (error) {
      this.logger.warn(`Could not record when an API key was last used: ${error}`);
    }
  }

  private async validateSecret(plaintext: string, storedHash?: string | null): Promise<boolean> {
    if (!storedHash) {
      return false;
    }
    return this.cryptoRepository.compareBcrypt(plaintext, storedHash);
  }

  private async validateSession(
    rawToken: string,
    headers: IncomingHttpHeaders,
    refreshElevation = true,
  ): Promise<AuthDto> {
    const tokenDigest = this.cryptoRepository.hashSha256(rawToken);
    const session = await this.sessionRepository.getByToken(tokenDigest);
    if (!session?.user) {
      throw new UnauthorizedException('Invalid user token');
    }

    const now = DateTime.now();
    const clientInfo = getUserAgentDetails(headers);
    const hoursSinceUpdate = now.diff(DateTime.fromJSDate(session.updatedAt), ['hours']).hours;

    if (hoursSinceUpdate > 1 || clientInfo.appVersion !== session.appVersion) {
      await this.sessionRepository.update(session.id, {
        id: session.id,
        updatedAt: new Date(),
        appVersion: clientInfo.appVersion,
        deviceOS: clientInfo.deviceOS,
        deviceType: clientInfo.deviceType,
      });
    }

    const hasElevatedPermission = await this.evaluateSessionElevation(session, tokenDigest, now, refreshElevation);

    return {
      user: session.user,
      session: {
        id: session.id,
        hasElevatedPermission,
        signIn: session.signIn as AuthSession['signIn'],
      },
    };
  }

  private async evaluateSessionElevation(
    session: NonNullable<Awaited<ReturnType<typeof this.sessionRepository.getByToken>>>,
    tokenDigest: Buffer,
    now: DateTime,
    refreshElevation: boolean,
  ): Promise<boolean> {
    if (!session.pinExpiresAt || !session.user) {
      return false;
    }

    const expiry = DateTime.fromJSDate(session.pinExpiresAt);
    if (expiry <= now) {
      return false;
    }

    const nearExpiry = now.plus({ minutes: ELEVATED_SESSION_REFRESH_THRESHOLD_MINUTES }) > expiry;
    if (!refreshElevation || !nearExpiry) {
      return true;
    }

    const nextExpiry = DateTime.now()
      .plus({ minutes: await this.relockMinutes(session.user.id) })
      .toJSDate();
    const stillElevated = await this.sessionRepository.refreshPinExpiry(session.id, nextExpiry);

    if (stillElevated) {
      const sessionUserId = session.user.id;
      if (lockedKeys.has(sessionUserId)) {
        await this.lockedEncryption.onPinExtended(sessionUserId, nextExpiry).catch((error: Error) => {
          this.logger.warn(`Could not extend the Locked key of user ${sessionUserId}: ${error.name}`);
        });
      }
      return true;
    }

    const rechecked = await this.sessionRepository.getByToken(tokenDigest);
    if (!rechecked?.user) {
      throw new UnauthorizedException('Invalid user token');
    }
    return false;
  }

  private async relockMinutes(userId: string): Promise<number> {
    try {
      return relockMinutesOf(getPreferences(await this.userRepository.getMetadata(userId)));
    } catch {
      return ELEVATED_SESSION_DURATION_MINUTES;
    }
  }

  async unlockSession(auth: AuthDto, dto: SessionUnlockDto): Promise<void> {
    if (!auth.session) {
      throw new BadRequestException('This endpoint can only be used with a session token');
    }

    const verifiedUser = await this.validatePinCode(auth.user.id, { pinCode: dto.pinCode });
    const pinExpiresAt = DateTime.now()
      .plus({ minutes: await this.relockMinutes(auth.user.id) })
      .toJSDate();

    const elevated = await this.sessionRepository.elevate(auth.session.id, auth.user.id, verifiedUser, pinExpiresAt);
    if (!elevated) {
      throw new UnauthorizedException('Your PIN or password changed; unlock again');
    }

    try {
      await this.lockedEncryption.onPinVerified(auth.user.id, dto.pinCode!);
    } catch (error) {
      this.logger.warn(`Could not open the Locked key of user ${auth.user.id}: ${(error as Error).name}`);
    }
  }

  async lockSession(auth: AuthDto): Promise<void> {
    if (!auth.session) {
      throw new BadRequestException('This endpoint can only be used with a session token');
    }

    await this.sessionRepository.update(auth.session.id, { pinExpiresAt: null });
    this.websocketRepository.clientSend('on_session_lock', auth.session.id);
    await this.lockedEncryption.onSessionsLocked(auth.user.id);
  }

  private async createLoginResponse(
    account: UserAdmin,
    details: LoginDetails,
    identity: { sid?: string; bearerToken?: string; passwordHash?: string },
    method: SignInMethod,
    methods: string[],
    authTime?: Date,
  ) {
    const { session, response } = await createSession(
      { sessionRepository: this.sessionRepository, cryptoRepository: this.cryptoRepository },
      account,
      details,
      { methods, source: 'local', authTime },
      identity,
      identity.passwordHash,
    );

    await this.recordAccountEvent({
      userId: account.id,
      sessionId: session.id,
      action: AccountEventAction.SignedIn,
      subject: account.name,
      detail: method,
      ...loginEventDetails(details),
    });
    await this.signInSecurity.signedIn(account, details);

    return response;
  }

  async getAuthStatus(auth: AuthDto): Promise<Omit<AuthStatusResponseDto, 'passkeysAvailable' | 'hasPasskeys'>> {
    const credentials = await this.userRepository.getForPinCode(auth.user.id);
    if (!credentials) {
      throw new UnauthorizedException();
    }

    const session = auth.session ? await this.sessionRepository.get(auth.session.id) : undefined;
    const twoFactor = await this.userRepository.getTwoFactor(auth.user.id);
    const twoFactorEnabled = Boolean(twoFactor?.enabledAt);
    const recoveryCodesRemaining = twoFactorEnabled ? await this.userRepository.countRecoveryCodes(auth.user.id) : 0;

    return {
      twoFactorEnabled,
      recoveryCodesRemaining,
      pinCode: Boolean(credentials.pinCode),
      password: Boolean(credentials.password),
      ...(!credentials.password && (await this.initialPasswordOwner(auth)) && { localPasswordRequired: true }),
      isElevated: Boolean(auth.session?.hasElevatedPermission),
      expiresAt: session?.expiresAt?.toISOString(),
      pinExpiresAt: session?.pinExpiresAt?.toISOString(),
    };
  }
}
