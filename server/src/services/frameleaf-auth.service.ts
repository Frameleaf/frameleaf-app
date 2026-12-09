import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { parseCookie as parse } from 'cookie';
import { timingSafeEqual } from 'node:crypto';
import type { JWTPayload } from 'jose';
import type { IncomingHttpHeaders } from 'node:http';
import type { UserAdmin } from 'src/database.js';
import type { AuthDto, OAuthCallbackDto, OAuthConfigDto } from 'src/dtos/auth.dto.js';
import type { ArgOf } from 'src/repositories/event.repository.js';
import { OnEvent } from 'src/decorators.js';
import {
  FrameleafAccountLinkResponseDto,
  FrameleafHandoffCreateDto,
  FrameleafHandoffRedeemDto,
  FrameleafHandoffResponseDto,
  FrameleafLinkConfirmDto,
  FrameleafLinkDto,
  FrameleafLinkResponseDto,
  FrameleafLinkRoleChange,
  FrameleafStepUpDto,
  FrameleafTokenExchangeDto,
  FrameleafTokenExchangeErrorCode,
} from 'src/dtos/frameleaf-auth.dto.js';
import { mapNotification } from 'src/dtos/notification.dto.js';
import { mapUserAdmin } from 'src/dtos/user.dto.js';
import {
  AccountEventAction,
  AdminAuditAction,
  AuthCookie,
  DatabaseLock,
  NotificationLevel,
  NotificationType,
} from 'src/enum.js';
import { ClientTokenRejection, type OAuthConfig, type OAuthProfile } from 'src/repositories/oauth.repository.js';
import {
  AuthService,
  type LoginDetails,
  UNVERIFIED_EMAIL_MESSAGE,
  emailVerificationProblem,
  loginEventDetails,
} from 'src/services/auth.service.js';
import { BaseService } from 'src/services/base.service.js';
import { SignInSecurityService } from 'src/services/sign-in-security.service.js';
import { CHILD_CLOUD_MESSAGE, isChildAccount } from 'src/utils/account-kind.js';
import { DecimalSize } from 'src/utils/bytes.js';
import { identityDirectory, readCloudLink } from 'src/utils/frameleaf-cloud-gateway.js';
import {
  FRAMELEAF_APP_CALLBACK,
  FRAMELEAF_EXCHANGE_CLOCK_TOLERANCE_SECONDS,
  FRAMELEAF_EXCHANGE_TOKEN_MAX_AGE_SECONDS,
  FRAMELEAF_EXCHANGE_TOKEN_TYPE,
  FRAMELEAF_SCOPE,
  type FrameleafAccess,
  frameleafAccess,
  frameleafCallbackUrl,
  frameleafOAuthConfig,
  frameleafRedirectUri,
  frameleafRole,
  hasInstanceAccess,
} from 'src/utils/frameleaf-sign-in.js';
import { frameleafTrustedOrigins } from 'src/utils/frameleaf-trusted-origins.js';
import { localNotificationText } from 'src/utils/preferences.js';
import { publishedLocalOrigins } from 'src/utils/public-url.js';
import { VERIFICATION_CAPABILITY, createSession, withCapabilities } from 'src/utils/session.js';
import { ACR_VERIFIED, levelFromAcr, parseAmr } from 'src/utils/sign-in-level.js';
import { type ServerMac, peekToken, signToken, verifyToken } from 'src/utils/two-factor.js';
import {
  VERIFICATION_TRANSACTION_SECONDS,
  type VerificationMethod,
  verificationRequired,
} from 'src/utils/verification-required.js';

/** How long a handoff code may be used. */
export const HANDOFF_TTL_SECONDS = 60;

const NOT_AVAILABLE_MESSAGE = 'Sign in with Frameleaf is not available on this server';
const NOT_LINKED_MESSAGE = 'This server is not linked to Frameleaf Cloud';
const IMPORT_CLAIM_PENDING_MESSAGE = 'This account must be claimed before signing in';
const LINK_CONFIRM_TTL_SECONDS = 10 * 60;
const LINK_CONFIRM_PURPOSE = 'frameleaf-link-confirm';

type PendingLink = {
  userId: string;
  sessionId: string | null;
  sub: string;
  email: string;
  role: 'admin' | 'user' | null;
  access: FrameleafAccess | null;
};

type PendingLinkConfirmation = PendingLink & { authority: string; exp: number };

/** Linking would make (or made) a non-administrator an administrator. */
const promotes = (user: { isAdmin: boolean } | undefined, role: PendingLink['role']) =>
  !!user && !user.isAdmin && role === 'admin';

const constantTimeEqual = (a: string, b: string) => {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};

/** FL-814: a child account never signs in, or links an account, through Frameleaf Cloud. */
const requireNotChild = (user: { accountKind?: string | null }) => {
  if (isChildAccount(user)) {
    throw new ForbiddenException(CHILD_CLOUD_MESSAGE);
  }
};

const DELETED_ACCOUNT_MESSAGE =
  'The account this Frameleaf account is linked to is being removed from this server. Ask an administrator to restore it.';

/** Why a person Frameleaf vouched for cannot be signed in (the account rules of every Frameleaf sign-in). */
type SignInRefusal = 'email' | 'removed' | 'conflict' | 'setup' | 'unclaimed';

const SIGN_IN_REFUSAL_CODES: Record<SignInRefusal, FrameleafTokenExchangeErrorCode> = {
  email: FrameleafTokenExchangeErrorCode.EmailUnverified,
  removed: FrameleafTokenExchangeErrorCode.AccountRemoved,
  conflict: FrameleafTokenExchangeErrorCode.AccountConflict,
  unclaimed: FrameleafTokenExchangeErrorCode.AccountConflict,
  // FL-292: only the owner may become a new server's first administrator
  setup: FrameleafTokenExchangeErrorCode.NoAccess,
};

const EXCHANGE_REFUSALS: Record<
  FrameleafTokenExchangeErrorCode,
  { status: HttpStatus.BAD_REQUEST | HttpStatus.UNAUTHORIZED | HttpStatus.FORBIDDEN; message: string }
> = {
  [FrameleafTokenExchangeErrorCode.NotLinked]: { status: HttpStatus.BAD_REQUEST, message: NOT_LINKED_MESSAGE },
  [FrameleafTokenExchangeErrorCode.SignInOff]: { status: HttpStatus.BAD_REQUEST, message: NOT_AVAILABLE_MESSAGE },
  [FrameleafTokenExchangeErrorCode.NoAccess]: {
    status: HttpStatus.FORBIDDEN,
    message: 'Your Frameleaf account does not have access to this server',
  },
  [FrameleafTokenExchangeErrorCode.WrongAudience]: {
    status: HttpStatus.UNAUTHORIZED,
    message: 'This sign-in is for another server',
  },
  [FrameleafTokenExchangeErrorCode.Expired]: {
    status: HttpStatus.UNAUTHORIZED,
    message: 'This sign-in has expired. Try again.',
  },
  [FrameleafTokenExchangeErrorCode.Replayed]: {
    status: HttpStatus.UNAUTHORIZED,
    message: 'This sign-in was already used. Try again.',
  },
  [FrameleafTokenExchangeErrorCode.Invalid]: {
    status: HttpStatus.UNAUTHORIZED,
    message: 'This is not a Frameleaf sign-in for this server',
  },
  [FrameleafTokenExchangeErrorCode.EmailUnverified]: {
    status: HttpStatus.BAD_REQUEST,
    message: UNVERIFIED_EMAIL_MESSAGE,
  },
  [FrameleafTokenExchangeErrorCode.AccountRemoved]: {
    status: HttpStatus.BAD_REQUEST,
    message: DELETED_ACCOUNT_MESSAGE,
  },
  [FrameleafTokenExchangeErrorCode.AccountConflict]: {
    status: HttpStatus.BAD_REQUEST,
    message: 'This account is already linked to another Frameleaf account',
  },
};

const ERROR_NAMES = {
  [HttpStatus.BAD_REQUEST]: 'Bad Request',
  [HttpStatus.UNAUTHORIZED]: 'Unauthorized',
  [HttpStatus.FORBIDDEN]: 'Forbidden',
} as const;

/** FL-230: a token exchange refusal, with the code the app explains it by. */
const exchangeRefusal = (code: FrameleafTokenExchangeErrorCode, message?: string) => {
  const { status, message: defaultMessage } = EXCHANGE_REFUSALS[code];
  return new HttpException(
    { message: message ?? defaultMessage, error: ERROR_NAMES[status], statusCode: status, code },
    status,
  );
};

/**
 * Sign in with Frameleaf (FL-158, CLD-005): the second OpenID Connect provider slot.
 *
 * - The provider is Frameleaf Cloud's identity service for this server's link, configured at
 *   runtime (`frameleafOAuthConfig`); the administrator's own provider (`oauth.*`) is untouched and
 *   keeps working beside it.
 * - The cloud decides who may reach this server (`instance-access`) and is the access authority for
 *   remote people: an account it authorizes is created here on first sign-in, with
 *   `frameleaf_role` as its role. A verified email is required before an existing account is
 *   linked by email or a new one is created.
 * - Every session it creates is tagged in `public.frameleaf_session`, so a back-channel logout
 *   from the cloud ends it, and remote-access enforcement can recognise it.
 * - A Frameleaf app can exchange a server-audience token from the identity provider for a session
 *   without a browser (FL-230, `exchangeToken`), under the same account rules and session tagging.
 * - FL-235: `frameleaf_access` is recorded on every sign-in and link. It grants nothing: everyone
 *   the cloud invited gets their own regular account and library (owner decision, 2026-10-01), and
 *   sees others' media only through what is shared with them.
 */
/** The verified claims a pending sign-in keeps (what `signIn` reads), and its signed form. */
const PENDING_CLAIMS = [
  'sub',
  'email',
  'email_verified',
  'name',
  'frameleaf_role',
  'frameleaf_access',
  'amr',
  'acr',
  'auth_time',
] as const;
type PendingSignIn = {
  k: 'exchange';
  uid: string;
  claims: Record<string, unknown>;
  sid?: string;
  needPassword: boolean;
  needAuthenticator: boolean;
  /** The sign-in authority (Cloud link) that issued it; a pending sign-in never outlives a link change. */
  auth: string;
  iat: number;
  exp: number;
};

@Injectable()
export class FrameleafAuthService extends BaseService {
  @Inject(SignInSecurityService)
  private signInSecurity!: SignInSecurityService;

  @Inject(AuthService)
  private authService!: AuthService;

  /** `POST oauth/frameleaf/authorize`: the authorization URL for a registered callback. */
  async authorize(dto: OAuthConfigDto) {
    const config = await this.requireConfig();
    const redirectUri = frameleafRedirectUri(dto.redirectUri);
    if (!redirectUri) {
      throw new BadRequestException('This address is not registered for Sign in with Frameleaf');
    }
    if (redirectUri !== FRAMELEAF_APP_CALLBACK) {
      const origins = await frameleafTrustedOrigins(
        { configRepository: this.configRepository, systemMetadataRepository: this.systemMetadataRepository },
        await this.getConfig({ withCache: false }),
      );
      if (!origins.includes(new URL(redirectUri).origin)) {
        throw new BadRequestException(
          'This address is not registered for Sign in with Frameleaf. Set up remote access in Frameleaf Cloud settings, then sign in through this server’s public address.',
        );
      }
    }
    return this.oauthRepository.authorize(config, redirectUri, dto.state, dto.codeChallenge, {
      // unified sign-in: ask Cloud for a passkey or two steps before it returns ("Use your Frameleaf passkey")
      acrValues: dto.verified ? ACR_VERIFIED : undefined,
    });
  }

  /** `POST oauth/frameleaf/callback`: finish a sign-in and create a tagged session. */
  async callback(dto: OAuthCallbackDto, headers: IncomingHttpHeaders, details: LoginDetails) {
    const loginDetails = withCapabilities(details, dto.capabilities);
    const config = await this.requireConfig();
    const authority = await this.signInAuthority(config);
    const issuedAt = new Date();
    if (!authority) {
      throw new UnauthorizedException(NOT_AVAILABLE_MESSAGE);
    }
    const { profile, sid, idToken } = await this.exchange(config, dto, headers);
    return this.databaseRepository.withLock(DatabaseLock.FrameleafServerClaim, () =>
      this.databaseRepository.withLock(DatabaseLock.FrameleafLinkAuthority, async () => {
        if (authority !== (await this.signInAuthority(config))) {
          throw new UnauthorizedException(NOT_AVAILABLE_MESSAGE);
        }
        const checkRevocation = async () => {
          if (await this.frameleafAccountRepository.isSignInRevoked({ sub: profile.sub, sid: sid ?? null, issuedAt })) {
            throw new UnauthorizedException(NOT_AVAILABLE_MESSAGE);
          }
        };
        await checkRevocation();
        return this.signIn(
          profile,
          loginDetails,
          { sid, bearerToken: idToken },
          undefined,
          checkRevocation,
          undefined,
          issuedAt,
        );
      }),
    );
  }

  private verificationMac(): ServerMac {
    const directory = identityDirectory(this.configRepository);
    return (value) => this.cryptoRepository.serverKeyedHash(directory, 'two-factor-verification', value);
  }

  /**
   * Contract A.2 for a Frameleaf sign-in that needs more before it can have a session: 403
   * `verification_required`. The sign-in's verified claims travel in the signed `transaction` (the exchange
   * token is single-use), so `POST oauth/frameleaf/step-up` can finish it with the local proof, or the app
   * can run Cloud's step-up and exchange a new token.
   */
  private async verificationRefusal(
    userId: string,
    profile: OAuthProfile,
    sid: string | undefined,
    need: { needPassword: boolean; needAuthenticator: boolean },
    issuedAt: Date,
  ) {
    const claims = Object.fromEntries(PENDING_CLAIMS.flatMap((key) => (key in profile ? [[key, profile[key]]] : [])));
    const methods: VerificationMethod[] = ['frameleaf'];
    if (need.needPassword) methods.push('password');
    if (need.needAuthenticator) methods.push('totp', 'recovery_code');
    const now = Math.floor(Date.now() / 1000);
    const config = await this.config();
    const authority = config ? await this.signInAuthority(config) : null;
    if (!authority) {
      throw exchangeRefusal(FrameleafTokenExchangeErrorCode.NoAccess);
    }
    const pending: PendingSignIn = {
      k: 'exchange',
      uid: userId,
      claims,
      sid,
      needPassword: need.needPassword,
      needAuthenticator: need.needAuthenticator,
      auth: authority,
      // when Cloud issued the sign-in, not now: a back-channel logout in between is always seen by the step-up
      iat: Math.floor(issuedAt.getTime() / 1000),
      exp: now + VERIFICATION_TRANSACTION_SECONDS,
    };
    return verificationRequired(methods, await signToken(this.verificationMac(), pending, userId));
  }

  /**
   * `POST oauth/frameleaf/step-up`: finish a Sign in with Frameleaf that answered `verification_required`, with
   * the local password and/or authenticator code it asked for.
   */
  async stepUp(dto: FrameleafStepUpDto, details: LoginDetails) {
    const loginDetails = withCapabilities(details, dto.capabilities);
    const invalid = () => new UnauthorizedException('This sign-in expired. Sign in with Frameleaf again.');
    const uid = peekToken<{ uid?: unknown }>(dto.transaction)?.uid;
    const pending =
      typeof uid === 'string'
        ? await verifyToken<PendingSignIn>(this.verificationMac(), dto.transaction, uid, new Date())
        : null;
    const user = pending?.k === 'exchange' ? await this.userRepository.get(pending.uid, { withDeleted: false }) : null;
    if (!pending || !user) {
      throw invalid();
    }
    const config = await this.config();
    const authority = config && (await this.signInAuthority(config));
    if (!config || !authority || authority !== pending.auth) {
      throw exchangeRefusal(FrameleafTokenExchangeErrorCode.NoAccess);
    }
    const { methods: proved, passwordHash } = await this.authService.verifyLocalProof(user, dto, loginDetails, {
      password: pending.needPassword,
      authenticator: pending.needAuthenticator,
    });
    const profile = pending.claims as OAuthProfile;
    const issuedAt = new Date(pending.iat * 1000);
    return this.databaseRepository.withLock(DatabaseLock.FrameleafServerClaim, () =>
      this.databaseRepository.withLock(DatabaseLock.FrameleafLinkAuthority, async () => {
        if (authority !== (await this.signInAuthority(config))) {
          throw exchangeRefusal(FrameleafTokenExchangeErrorCode.NoAccess);
        }
        const checkRevocation = async () => {
          if (
            await this.frameleafAccountRepository.isSignInRevoked({
              sub: profile.sub,
              sid: pending.sid ?? null,
              issuedAt,
            })
          ) {
            throw exchangeRefusal(FrameleafTokenExchangeErrorCode.NoAccess);
          }
        };
        await checkRevocation();
        return this.signIn(
          profile,
          loginDetails,
          { sid: pending.sid },
          (refusal, message) =>
            exchangeRefusal(SIGN_IN_REFUSAL_CODES[refusal], refusal === 'unclaimed' ? message : undefined),
          checkRevocation,
          // the proof belongs to this account, and to its password as checked: a changed password or an email
          // that moved to another account in the meantime gets no session
          { methods: proved, userId: user.id, passwordHash },
          issuedAt,
        );
      }),
    );
  }

  /**
   * `POST oauth/frameleaf/exchange` (FL-230, NAPI-006): a native app that holds a Frameleaf account
   * session presents a server-audience token the identity provider minted for this server (OAuth
   * token exchange, after the same `instance-access` checks as a browser sign-in) and gets a session
   * here without a browser:
   *
   * - verified like a Sign in with Frameleaf ID token: the linked issuer's JWKS and advertised
   *   algorithms, `iss`, `aud` = this server's client id, `exp`; plus `typ` `frameleaf-exchange+jwt`,
   *   at most two minutes old, a `jti` and the instance-access claims;
   * - used once (`jti`), and refused when minted before Frameleaf Cloud ended this account's or
   *   Frameleaf session's sign-ins (back-channel logout);
   * - the browser flow's account matching and linking, role, and a session tagged as a Frameleaf
   *   session, so back-channel logout, unlinking and access removal end it like a browser one.
   *
   * Every refusal carries a `FrameleafTokenExchangeErrorCode`.
   */
  async exchangeToken(dto: FrameleafTokenExchangeDto, details: LoginDetails) {
    const loginDetails = withCapabilities(details, dto.capabilities);
    const config = await this.config();
    if (!config) {
      const { linked } = await readCloudLink({
        configRepository: this.configRepository,
        systemMetadataRepository: this.systemMetadataRepository,
      });
      throw exchangeRefusal(
        linked ? FrameleafTokenExchangeErrorCode.SignInOff : FrameleafTokenExchangeErrorCode.NotLinked,
      );
    }

    const authority = await this.signInAuthority(config);
    if (!authority) {
      throw exchangeRefusal(FrameleafTokenExchangeErrorCode.NoAccess);
    }
    let claims: JWTPayload;
    try {
      claims = await this.oauthRepository.verifyClientToken(config, dto.token, {
        typ: FRAMELEAF_EXCHANGE_TOKEN_TYPE,
        maxTokenAgeSeconds: FRAMELEAF_EXCHANGE_TOKEN_MAX_AGE_SECONDS,
        clockToleranceSeconds: FRAMELEAF_EXCHANGE_CLOCK_TOLERANCE_SECONDS,
        requiredClaims: ['iss', 'aud', 'sub', 'iat', 'exp', 'jti'],
      });
    } catch (error) {
      this.logger.warn(`Refused a Frameleaf token exchange: ${error}`);
      if (error instanceof ClientTokenRejection && error.reason === 'unavailable') {
        throw new ServiceUnavailableException('Sign in with Frameleaf could not reach Frameleaf. Try again.');
      }
      const reason = error instanceof ClientTokenRejection ? error.reason : 'invalid';
      throw exchangeRefusal(
        reason === 'expired'
          ? FrameleafTokenExchangeErrorCode.Expired
          : reason === 'audience'
            ? FrameleafTokenExchangeErrorCode.WrongAudience
            : FrameleafTokenExchangeErrorCode.Invalid,
      );
    }
    const { sub, jti, iat, exp } = claims as Required<Pick<JWTPayload, 'sub' | 'jti' | 'iat' | 'exp'>>;
    if (!sub || !jti) {
      throw exchangeRefusal(FrameleafTokenExchangeErrorCode.Invalid);
    }
    if (!hasInstanceAccess(claims)) {
      throw exchangeRefusal(FrameleafTokenExchangeErrorCode.NoAccess);
    }

    const sid = typeof claims.sid === 'string' ? claims.sid : null;
    const tolerance = FRAMELEAF_EXCHANGE_CLOCK_TOLERANCE_SECONDS;
    const expiresAt = new Date((Math.min(exp, iat + FRAMELEAF_EXCHANGE_TOKEN_MAX_AGE_SECONDS) + tolerance) * 1000);
    const checkExpiry = () => {
      if (Date.now() >= expiresAt.getTime()) {
        throw exchangeRefusal(FrameleafTokenExchangeErrorCode.Expired);
      }
    };
    return this.databaseRepository.withLock(DatabaseLock.FrameleafServerClaim, () =>
      this.databaseRepository.withLock(DatabaseLock.FrameleafLinkAuthority, async () => {
        if (authority !== (await this.signInAuthority(config))) {
          throw exchangeRefusal(FrameleafTokenExchangeErrorCode.NoAccess);
        }
        checkExpiry();
        const redeemed = await this.frameleafAccountRepository.redeemExchangeToken({
          jti,
          sub,
          sid,
          // a revocation within the clock tolerance of the mint counts as after it
          issuedAt: new Date((iat - tolerance) * 1000),
          // after this the token is refused as expired anyway
          expiresAt,
        });
        if (redeemed === 'revoked') {
          throw exchangeRefusal(FrameleafTokenExchangeErrorCode.NoAccess);
        }
        if (redeemed === 'replayed') {
          this.logger.warn(`Refused a Frameleaf exchange token that was already used`);
          throw exchangeRefusal(FrameleafTokenExchangeErrorCode.Replayed);
        }

        return this.signIn(
          claims as OAuthProfile,
          loginDetails,
          { sid: sid ?? undefined },
          (refusal, message) =>
            exchangeRefusal(SIGN_IN_REFUSAL_CODES[refusal], refusal === 'unclaimed' ? message : undefined),
          async () => {
            checkExpiry();
            // A back-channel logout records the revocation before it looks for tagged sessions, so a
            // logout that raced this sign-in either finds this session or is seen here.
            const revoked = await this.frameleafAccountRepository.isSignInRevoked({
              sub,
              sid,
              issuedAt: new Date((iat - tolerance) * 1000),
            });
            if (revoked) {
              throw exchangeRefusal(FrameleafTokenExchangeErrorCode.NoAccess);
            }
          },
          undefined,
          // a pending sign-in keeps the exchange token's issue time, so a logout after it is always seen
          new Date((iat - tolerance) * 1000),
        );
      }),
    );
  }

  /**
   * Sign a person Frameleaf vouched for in: the account linked to their Frameleaf account, else an
   * account here with the same verified email (linked now), else a new account Frameleaf Cloud
   * authorized; `frameleaf_role` applied; a session tagged as a Frameleaf session.
   */
  private async signIn(
    profile: OAuthProfile,
    loginDetails: LoginDetails,
    oauth: { sid?: string; bearerToken?: string },
    refuse: (refusal: SignInRefusal, message: string) => Error = (_refusal, message) =>
      new BadRequestException(message),
    afterTag?: (sessionId: string) => Promise<void>,
    proof?: { methods: string[]; userId: string; passwordHash?: string },
    /** When Cloud issued this sign-in (for revocation checks on a pending step-up); default: now. */
    issuedAt = new Date(),
  ) {
    const { sid } = oauth;
    const { signInPolicy } = await this.getConfig({ withCache: true });
    // unified sign-in rollout: a client that does not declare `verification` keeps today's rights
    const enforce = !!loginDetails.capabilities?.includes(VERIFICATION_CAPABILITY) || !!signInPolicy.applyToOlderApps;
    const proved = proof?.methods ?? [];
    // the proof belongs to the account it was checked for: if the email moved or the link changed since, nothing
    // is linked and no session is made
    const requireProvedAccount = (candidate: { id: string } | undefined) => {
      if (proof && candidate?.id !== proof.userId) {
        throw new UnauthorizedException('This sign-in expired. Sign in with Frameleaf again.');
      }
    };
    const cloudVerified = levelFromAcr(profile.acr) === 'verified';
    const askFor = async (user: { id: string }, needPassword: boolean) => {
      const enrolled = !!(await this.userRepository.getTwoFactor(user.id))?.enabledAt;
      const needAuthenticator =
        enrolled && !cloudVerified && !proved.includes('totp') && !proved.includes('recovery_code');
      if (needPassword || needAuthenticator) {
        throw await this.verificationRefusal(user.id, profile, sid, { needPassword, needAuthenticator }, issuedAt);
      }
    };
    const email = profile.email?.trim().toLowerCase();
    if (!email) {
      throw refuse('email', 'Frameleaf did not send an email address');
    }
    const emailProblem = emailVerificationProblem(profile);
    if (emailProblem) {
      throw refuse('email', emailProblem);
    }
    const role = frameleafRole(profile);
    const access = frameleafAccess(profile);
    // FL-292: a server nobody administers yet (set up from the Frameleaf app) gets its first
    // administrator only from the Frameleaf account that owns it, never by creation or promotion
    const firstAdministrator = !(await this.userRepository.getAdmin());
    if (firstAdministrator) {
      const { link: cloudLink } = await readCloudLink({
        configRepository: this.configRepository,
        systemMetadataRepository: this.systemMetadataRepository,
      });
      if (role !== 'admin' || !cloudLink?.accountId || cloudLink.accountId !== profile.sub) {
        throw refuse('setup', 'This server is not set up yet: the Frameleaf account that owns it signs in first');
      }
    }

    let user: UserAdmin | undefined;
    const link = await this.frameleafAccountRepository.getLinkBySub(profile.sub);
    if (link) {
      user = await this.userRepository.get(link.userId, { withDeleted: false });
      if (user?.importClaimPending) throw refuse('unclaimed', IMPORT_CLAIM_PENDING_MESSAGE);
      if (!user) {
        // the linked account is in the trash (scheduled for removal): never create a second one
        throw refuse('removed', DELETED_ACCOUNT_MESSAGE);
      }
    }
    if (user) {
      requireProvedAccount(user);
      requireNotChild(user);
    }
    if (user && link && enforce) {
      // a person's local authenticator is never skipped silently after a Basic Frameleaf sign-in
      await askFor(user, false);
    }
    if (!user) {
      // an account here with the same verified email is linked to this Frameleaf account
      const existing = await this.userRepository.getByEmail(email);
      if (existing) {
        if (existing.importClaimPending) throw refuse('unclaimed', IMPORT_CLAIM_PENDING_MESSAGE);
        requireNotChild(existing);
        const other = await this.frameleafAccountRepository.getLinkByUser(existing.id);
        if (other && other.sub !== profile.sub) {
          throw refuse('conflict', 'This account is already linked to another Frameleaf account');
        }
        requireProvedAccount(existing);
        // the password proved must still be this account's before anything is linked
        if (
          proof?.passwordHash &&
          (await this.userRepository.getForChangePassword(existing.id)).password !== proof.passwordHash
        ) {
          throw new UnauthorizedException('This sign-in expired. Sign in with Frameleaf again.');
        }
        user = existing;
        // the first link to an existing account needs proof: a Verified Frameleaf sign-in, or the local password
        // (an older client links as today)
        if (enforce) {
          await askFor(existing, !cloudVerified && !proved.includes('pwd'));
        }
        await this.frameleafAccountRepository.upsertLink(
          {
            userId: user.id,
            sub: profile.sub,
            email,
            emailVerified: true,
            role,
            autoRegistered: false,
            access,
          },
          // a link proved with the password commits only while that password is still the account's
          proof?.passwordHash,
        );
        await this.auditLink(user, AdminAuditAction.FrameleafAccountLinked, email);
      }
    }
    if (!user) {
      // a proof is for an existing account: never for one made now
      requireProvedAccount(undefined);
    }
    if (!user) {
      // Frameleaf Cloud authorized this person for this server: it is the access authority
      this.logger.log(`Creating the account ${email} for a Frameleaf sign-in`);
      // FL-235: a person invited to this server gets their own account, with the quota the
      // administrator chose for invited accounts (unlimited by default); the server's owner is never
      // capped: the owner is the link's account (its sub) when known, as GET /users/me reports it
      const { frameleafCloud, user: userConfig } = await this.getConfig({ withCache: false });
      const { link: cloudLink, linked } = await readCloudLink({
        configRepository: this.configRepository,
        systemMetadataRepository: this.systemMetadataRepository,
      });
      const ownerAccountId = linked ? cloudLink?.accountId : undefined;
      const isOwner = ownerAccountId ? profile.sub === ownerAccountId : access === 'owner';
      // FL-516: "Space for new people" decides; the older invited-account default applies while it is unset
      const quota = isOwner
        ? null
        : (userConfig.newUserStorageQuota ?? frameleafCloud.signIn?.invitedStorageQuota ?? null);
      // The caller holds the setup claim lock before the Cloud authority lock, as setup does.
      user = await this.createUser({
        name: typeof profile.name === 'string' && profile.name.trim() ? profile.name.trim() : email,
        email,
        isAdmin: role === 'admin',
        // D5: the invited quota is decimal GB
        quotaSizeInBytes: quota === null ? null : quota * DecimalSize.GB,
      });
      if (firstAdministrator) {
        await this.recordAdminEvents([
          {
            userId: user.id,
            actorId: user.id,
            action: AdminAuditAction.AccountCreated,
            subject: user.name,
            detail: 'server-claimed:app-frameleaf',
          },
        ]);
        this.logger.log(`This server's owner ${email} signed in with Frameleaf and administers it`);
      }
      await this.frameleafAccountRepository.upsertLink({
        userId: user.id,
        sub: profile.sub,
        email,
        emailVerified: true,
        role,
        autoRegistered: true,
        access,
      });
      await this.auditLink(user, AdminAuditAction.FrameleafAccountLinked, email);
    }
    if (role && user.isAdmin !== (role === 'admin')) {
      user = await this.applyRole(user, role);
    }
    await this.frameleafAccountRepository.touchLink(user.id, { email, emailVerified: true, role, access });

    const { session, response } = await createSession(
      { sessionRepository: this.sessionRepository, cryptoRepository: this.cryptoRepository },
      user,
      loginDetails,
      {
        // how Frameleaf Cloud says the person signed in; no `acr` is Basic (spec, Contract A.3). Proof given
        // here (the local password, the authenticator) is a second factor: the session is then Verified.
        methods: [...parseAmr(profile.amr), ...proved],
        level: proved.length > 0 ? 'verified' : levelFromAcr(profile.acr),
        authTime:
          proved.length > 0
            ? new Date()
            : typeof profile.auth_time === 'number'
              ? new Date(profile.auth_time * 1000)
              : undefined,
        source: 'frameleaf',
      },
      oauth,
      // a session finished with the local password is fenced against a password change meanwhile
      proof?.passwordHash,
    );
    try {
      await this.frameleafAccountRepository.tagSession({
        sessionId: session.id,
        userId: user.id,
        sid: sid ?? null,
        sub: profile.sub,
        authTime: typeof profile.auth_time === 'number' ? new Date(profile.auth_time * 1000) : null,
      });
      await afterTag?.(session.id);
    } catch (error) {
      await this.endSessions([session.id]);
      throw error;
    }
    await this.recordFrameleafSignIn(user, session.id, loginDetails);
    return response;
  }

  /**
   * `POST oauth/frameleaf/handoff`: a single-use code that signs this person in on another address of
   * this server (for example from the relay address to the home address). Only a session Frameleaf
   * created can hand itself over.
   */
  async createHandoff(auth: AuthDto, dto: FrameleafHandoffCreateDto = {}): Promise<FrameleafHandoffResponseDto> {
    if (!auth.session) {
      throw new BadRequestException('Only a signed-in session can be handed over');
    }
    // FL-167: a return address must be a home address this server published, never anywhere else
    let returnTo: string | null = null;
    if (dto.returnTo !== undefined) {
      let origin: string | null;
      try {
        const url = new URL(dto.returnTo);
        origin = url.protocol === 'https:' && !url.username && !url.password ? url.origin : null;
      } catch {
        origin = null;
      }
      const config = await this.getConfig({ withCache: false });
      const published = await publishedLocalOrigins(config.frameleafCloud.remoteAccess, {
        configRepository: this.configRepository,
        systemMetadataRepository: this.systemMetadataRepository,
      });
      if (!origin || !published.includes(origin)) {
        throw new BadRequestException('This address is not one of this server’s home addresses');
      }
      returnTo = origin;
    }
    const tagged = await this.frameleafAccountRepository.getSession(auth.session.id);
    const link = tagged ? await this.frameleafAccountRepository.getLinkByUser(auth.user.id) : undefined;
    if (!tagged || link?.sub !== tagged.sub) {
      throw new BadRequestException('Only a Sign in with Frameleaf session can be handed over');
    }
    const code = this.cryptoRepository.randomBytesAsText(32);
    const expiresAt = new Date(Date.now() + HANDOFF_TTL_SECONDS * 1000);
    await this.frameleafAccountRepository.setHandoff(auth.session.id, this.hashCode(code), expiresAt);
    return {
      code,
      expiresAt: expiresAt.toISOString(),
      // in the fragment: never sent to a server, never in a log or a Referer
      url: returnTo ? `${returnTo}/auth/login#frameleafHandoff=${encodeURIComponent(code)}` : null,
    };
  }

  /** `POST oauth/frameleaf/handoff/redeem`: exchange a handoff code for a new, tagged session. */
  async redeemHandoff(dto: FrameleafHandoffRedeemDto, details: LoginDetails) {
    const loginDetails = withCapabilities(details, dto.capabilities);
    const parent = await this.frameleafAccountRepository.takeHandoff(this.hashCode(dto.code));
    if (!parent || !parent.handoffExpiresAt || new Date(parent.handoffExpiresAt).getTime() <= Date.now()) {
      throw new UnauthorizedException('This sign-in code is not valid any more');
    }
    const parentSession = await this.sessionRepository.get(parent.sessionId);
    const user =
      parentSession && (!parentSession.expiresAt || new Date(parentSession.expiresAt).getTime() > Date.now())
        ? await this.userRepository.get(parent.userId, { withDeleted: false })
        : undefined;
    if (!user) {
      throw new UnauthorizedException('This sign-in code is not valid any more');
    }
    const parentSignIn = await this.sessionRepository.getSignIn(parent.sessionId);
    const { session, response } = await createSession(
      { sessionRepository: this.sessionRepository, cryptoRepository: this.cryptoRepository },
      user,
      loginDetails,
      // the new address inherits how the handed-over session was made
      {
        methods: parentSignIn?.methods ?? [],
        level: parentSignIn?.level ?? 'basic',
        authTime: parentSignIn?.authTime,
        source: 'frameleaf',
      },
      { sid: parent.sid ?? undefined },
    );
    try {
      await this.frameleafAccountRepository.tagSession({
        sessionId: session.id,
        userId: user.id,
        sid: parent.sid,
        sub: parent.sub,
        authTime: parent.authTime,
      });
      const [sourceSession, sourceTag, link, currentUser] = await Promise.all([
        this.sessionRepository.get(parent.sessionId),
        this.frameleafAccountRepository.getSession(parent.sessionId),
        this.frameleafAccountRepository.getLinkByUser(parent.userId),
        this.userRepository.get(parent.userId, { withDeleted: false }),
      ]);
      // Logout records revocation before collecting tagged sessions, including a child it could miss.
      const revoked = await this.frameleafAccountRepository.isSignInRevoked({
        sub: parent.sub,
        sid: parent.sid,
        issuedAt: parent.createdAt,
      });
      if (
        !sourceSession ||
        (sourceSession.expiresAt && new Date(sourceSession.expiresAt).getTime() <= Date.now()) ||
        sourceTag?.sub !== parent.sub ||
        sourceTag.userId !== parent.userId ||
        sourceTag.sid !== parent.sid ||
        link?.sub !== parent.sub ||
        !currentUser ||
        revoked ||
        new Date(parent.handoffExpiresAt).getTime() <= Date.now()
      ) {
        throw new UnauthorizedException('This sign-in code is not valid any more');
      }
    } catch (error) {
      await this.endSessions([session.id]);
      throw error;
    }
    await this.recordFrameleafSignIn(user, session.id, loginDetails);
    return response;
  }

  /** Record a successful Sign in with Frameleaf for account activity and new-device alerts. */
  private async recordFrameleafSignIn(user: UserAdmin, sessionId: string, details: LoginDetails) {
    await this.recordAccountEvent({
      userId: user.id,
      sessionId,
      action: AccountEventAction.SignedIn,
      subject: user.name,
      detail: 'frameleaf',
      ...loginEventDetails(details),
    });
    // Device observation and mail do not need to keep the Frameleaf authority locks held.
    void this.signInSecurity.signedIn(user, details);
  }

  /** `GET oauth/frameleaf/link`: this person's Frameleaf account link. */
  async getLink(auth: AuthDto): Promise<FrameleafAccountLinkResponseDto> {
    const available = !!(await this.config());
    const link = await this.frameleafAccountRepository.getLinkByUser(auth.user.id);
    return {
      available,
      linked: !!link,
      email: link?.email ?? null,
      linkedAt: link ? new Date(link.linkedAt).toISOString() : null,
      lastSignInAt: link?.lastSignInAt ? new Date(link.lastSignInAt).toISOString() : null,
    };
  }

  /**
   * `POST oauth/frameleaf/link`: link a Frameleaf account to the signed-in local account.
   *
   * FL-218 (owner decision 2026-10-03): `frameleaf_role` is the cloud's authority, so an admin share makes the
   * linked account an administrator here. Linking applies that promotion at once (not at the next sign-in) and
   * says so (`roleChange: granted-admin`), and the other administrators are notified. With `preview` nothing is
   * linked: the response reports what linking would change and carries a short-lived `confirmToken` for
   * `POST oauth/frameleaf/link/confirm`. Demotions still apply at sign-in, never to the last administrator.
   */
  async link(auth: AuthDto, dto: FrameleafLinkDto, headers: IncomingHttpHeaders): Promise<FrameleafLinkResponseDto> {
    requireNotChild(auth.user);
    const config = await this.requireConfig();
    const authority = dto.preview ? await this.pendingLinkAuthority(config) : null;
    const { profile } = await this.exchange(config, dto, headers);
    const email = profile.email?.trim().toLowerCase();
    if (!email) {
      throw new BadRequestException('Frameleaf did not send an email address');
    }
    const emailProblem = emailVerificationProblem(profile);
    if (emailProblem) {
      throw new BadRequestException(emailProblem);
    }
    const claims: PendingLink = {
      userId: auth.user.id,
      sessionId: auth.session?.id ?? null,
      sub: profile.sub,
      email,
      role: frameleafRole(profile),
      access: frameleafAccess(profile),
    };
    await this.checkLinkable(auth, claims);
    if (dto.preview) {
      const user = await this.userRepository.get(auth.user.id, { withDeleted: false });
      const expiresAt = new Date(Date.now() + LINK_CONFIRM_TTL_SECONDS * 1000);
      return {
        ...mapUserAdmin(user ?? (auth.user as never)),
        linked: false,
        roleChange: promotes(user, claims.role) ? FrameleafLinkRoleChange.GrantedAdmin : FrameleafLinkRoleChange.None,
        confirmToken: await this.signPendingLink({ ...claims, authority: authority!, exp: expiresAt.getTime() }),
        confirmExpiresAt: expiresAt.toISOString(),
      };
    }
    return this.applyLink(auth, claims);
  }

  /** `POST oauth/frameleaf/link/confirm`: links what a preview reported, by its confirm token. */
  async confirmLink(auth: AuthDto, dto: FrameleafLinkConfirmDto): Promise<FrameleafLinkResponseDto> {
    const claims = await this.verifyPendingLink(dto.confirmToken);
    if (!claims || claims.userId !== auth.user.id || claims.sessionId !== (auth.session?.id ?? null)) {
      throw new BadRequestException('This link confirmation is not valid any more. Sign in with Frameleaf again.');
    }
    // Resolve account conflicts before taking the authority fence. A revoke may finish while this
    // lookup waits; the current authority is then checked again under the fence before any write.
    await this.checkLinkable(auth, claims);
    return this.databaseRepository.withLock(DatabaseLock.FrameleafLinkAuthority, async () => {
      const config = await this.requireConfig();
      if (claims.authority !== (await this.pendingLinkAuthority(config))) {
        throw new BadRequestException('This link confirmation is not valid any more. Sign in with Frameleaf again.');
      }
      await this.checkLinkable(auth, claims);
      return this.applyLink(auth, claims);
    });
  }

  private async checkLinkable(auth: AuthDto, claims: Pick<PendingLink, 'sub'>) {
    const other = await this.frameleafAccountRepository.getLinkBySub(claims.sub);
    if (other && other.userId !== auth.user.id) {
      const owner = await this.userRepository.get(other.userId, { withDeleted: false });
      throw new BadRequestException(
        owner ? 'This Frameleaf account is already linked to another account on this server' : DELETED_ACCOUNT_MESSAGE,
      );
    }
  }

  private async applyLink(auth: AuthDto, claims: PendingLink): Promise<FrameleafLinkResponseDto> {
    await this.frameleafAccountRepository.upsertLink({
      userId: auth.user.id,
      sub: claims.sub,
      email: claims.email,
      emailVerified: true,
      role: claims.role,
      autoRegistered: false,
      access: claims.access,
    });
    let user = await this.userRepository.get(auth.user.id, { withDeleted: false });
    let roleChange = FrameleafLinkRoleChange.None;
    if (user) {
      await this.auditLink(user, AdminAuditAction.FrameleafAccountLinked, claims.email);
      if (promotes(user, claims.role)) {
        const promoted = await this.applyRole(user, 'admin');
        if (promoted.isAdmin) {
          user = promoted;
          roleChange = FrameleafLinkRoleChange.GrantedAdmin;
        }
      }
    }
    this.websocketRepository.clientSend('on_frameleaf_cloud', auth.user.id, { topic: 'account' });
    return {
      ...mapUserAdmin(user ?? (auth.user as never)),
      linked: true,
      roleChange,
      confirmToken: null,
      confirmExpiresAt: null,
    };
  }

  /** A preview's claims, signed with this server's own key so a confirm cannot change them. */
  private async signPendingLink(claims: PendingLinkConfirmation): Promise<string> {
    const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
    const mac = await this.cryptoRepository.serverKeyedHash(
      identityDirectory(this.configRepository),
      LINK_CONFIRM_PURPOSE,
      payload,
    );
    return `${payload}.${mac}`;
  }

  private async verifyPendingLink(token: string): Promise<PendingLinkConfirmation | null> {
    const [payload, mac, extra] = token.split('.', 3);
    if (!payload || !mac || extra !== undefined) {
      return null;
    }
    const expected = await this.cryptoRepository.serverKeyedHash(
      identityDirectory(this.configRepository),
      LINK_CONFIRM_PURPOSE,
      payload,
    );
    if (!constantTimeEqual(mac, expected)) {
      return null;
    }
    try {
      const claims = JSON.parse(Buffer.from(payload, 'base64url').toString()) as PendingLinkConfirmation;
      return typeof claims.exp === 'number' && claims.exp > Date.now() ? claims : null;
    } catch {
      return null;
    }
  }

  /** Local authority only: issuer verification must finish before taking the Cloud link lock. */
  private async signInAuthority(config: OAuthConfig): Promise<string | null> {
    const { cloudUrl, link, linked } = await readCloudLink({
      configRepository: this.configRepository,
      systemMetadataRepository: this.systemMetadataRepository,
    });
    if (
      !linked ||
      !link ||
      link.oidc?.issuer !== config.issuerUrl ||
      link.oidc?.clientId !== config.clientId ||
      (link.oidc.scope || FRAMELEAF_SCOPE) !== config.scope
    ) {
      return null;
    }
    return JSON.stringify({
      cloudUrl,
      instanceId: link.instanceId,
      accountId: link.accountId ?? null,
      linkedAt: link.linkedAt ?? null,
      issuer: config.issuerUrl,
      clientId: config.clientId,
      scope: config.scope,
    });
  }

  /** Bind a preview to this exact Cloud link generation without putting link credentials in the token. */
  private async pendingLinkAuthority(config: OAuthConfig): Promise<string> {
    const { cloudUrl, link, linked } = await readCloudLink({
      configRepository: this.configRepository,
      systemMetadataRepository: this.systemMetadataRepository,
    });
    if (
      !linked ||
      !link?.linkedAt ||
      link.oidc?.issuer !== config.issuerUrl ||
      link.oidc?.clientId !== config.clientId
    ) {
      throw new BadRequestException('This link confirmation is not valid any more. Sign in with Frameleaf again.');
    }
    return this.cryptoRepository.serverKeyedHash(
      identityDirectory(this.configRepository),
      LINK_CONFIRM_PURPOSE,
      JSON.stringify({
        cloudUrl,
        instanceId: link.instanceId,
        accountId: link.accountId ?? null,
        linkedAt: link.linkedAt,
        issuer: config.issuerUrl,
        clientId: config.clientId,
        scope: config.scope,
      }),
    );
  }

  /**
   * `DELETE oauth/frameleaf/link`: unlink this person's Frameleaf account. Their other Sign in with
   * Frameleaf sessions end; this session and their local sign-in are unchanged.
   */
  async unlink(auth: AuthDto): Promise<void> {
    // under the link authority lock a child session takes its parent's tag under too (`POST /sessions`)
    const removed = await this.databaseRepository.withLock(DatabaseLock.FrameleafLinkAuthority, async () => {
      const link = await this.frameleafAccountRepository.deleteLink(auth.user.id);
      if (!link) {
        return;
      }
      const sessionIds = (await this.frameleafAccountRepository.findSessions({ sub: link.sub })).map(
        ({ sessionId }) => sessionId,
      );
      // the other Frameleaf sessions end; this one stays signed in but is no longer a Frameleaf session
      await this.endSessions(sessionIds.filter((sessionId) => sessionId !== auth.session?.id));
      await this.frameleafAccountRepository.deleteSessions(sessionIds);
      return link;
    });
    if (!removed) {
      return;
    }
    const user = await this.userRepository.get(auth.user.id, { withDeleted: false });
    if (user) {
      await this.auditLink(user, AdminAuditAction.FrameleafAccountUnlinked, removed.email);
    }
    this.websocketRepository.clientSend('on_frameleaf_cloud', auth.user.id, { topic: 'account' });
  }

  /** A removed account takes its Frameleaf link with it (the fork table has no foreign key). */
  @OnEvent({ name: 'UserDelete' })
  async onUserDelete({ id }: ArgOf<'UserDelete'>) {
    try {
      await this.frameleafAccountRepository.deleteLink(id);
    } catch (error) {
      this.logger.warn(`Could not remove the Frameleaf account link of a removed account: ${error}`);
    }
  }

  /** End sessions (and their tags), telling open clients they were signed out. */
  private async endSessions(sessionIds: string[]) {
    for (const sessionId of sessionIds) {
      await this.sessionRepository.delete(sessionId);
      await this.eventRepository.emit('SessionDelete', { sessionId });
    }
    await this.frameleafAccountRepository.deleteSessions(sessionIds);
  }

  private async exchange(config: OAuthConfig, dto: OAuthCallbackDto, headers: IncomingHttpHeaders) {
    const cookies = parse(headers.cookie || '');
    const expectedState = dto.state ?? cookies[AuthCookie.OAuthState];
    if (!expectedState?.length) {
      throw new BadRequestException('OAuth state is missing');
    }
    const codeVerifier = dto.codeVerifier ?? cookies[AuthCookie.OAuthCodeVerifier];
    if (!codeVerifier?.length) {
      throw new BadRequestException('OAuth code verifier is missing');
    }
    try {
      const { profile, idClaims, ...rest } = await this.oauthRepository.getProfileAndOAuthSid(
        config,
        frameleafCallbackUrl(dto.url),
        expectedState,
        codeVerifier,
      );
      // how the person signed in (amr, acr, auth_time) is an ID token claim, never a userinfo one: the verified
      // ID token's value wins and a value only userinfo carries is dropped (other claims are untouched)
      const signedIn: Record<string, unknown> = { ...profile };
      for (const claim of ['amr', 'acr', 'auth_time']) {
        if (idClaims && claim in idClaims) signedIn[claim] = idClaims[claim];
        else delete signedIn[claim];
      }
      return { ...rest, profile: signedIn as OAuthProfile };
    } catch (error) {
      this.logger.warn(`Sign in with Frameleaf failed: ${error}`);
      throw new UnauthorizedException('Sign in with Frameleaf did not finish. Try again.');
    }
  }

  /**
   * FL-177 (as-built decision #32): `frameleaf_role` is applied on every sign-in, to every linked
   * account, so a person the cloud demotes loses administration here at their next sign-in. The one
   * exception keeps the server manageable: the last administrator is never demoted this way; the
   * change is logged for the administrators to settle by hand.
   */
  private async applyRole(user: UserAdmin, role: 'admin' | 'user'): Promise<UserAdmin> {
    // counting the other active administrators and demoting are one step (FL-177 review): two
    // sign-ins at once can never both see the other and leave the server without an administrator
    const updated = await this.databaseRepository.withLock(DatabaseLock.FrameleafRoleChange, async () => {
      if (role === 'user') {
        const admins = await this.userRepository.getAdmins();
        if (admins.every((admin) => admin.id === user.id)) {
          this.logger.warn(
            `Frameleaf asked for ${user.email} to stop administering this server, but they are its only administrator; they stay one`,
          );
          return null;
        }
      }
      return this.userRepository.update(user.id, { isAdmin: role === 'admin' });
    });
    if (!updated) {
      return user;
    }
    // the change comes from Frameleaf Cloud, not from a person on this server
    await this.recordAdminEvents([
      {
        userId: updated.id,
        actorId: null,
        action: role === 'admin' ? AdminAuditAction.AdminGranted : AdminAuditAction.AdminRevoked,
        subject: updated.name,
        detail: 'frameleaf_role',
      },
    ]);
    if (role === 'admin') {
      await this.notifyAdminsOfGrant(updated);
    }
    return updated;
  }

  /** FL-218: every other administrator sees that Frameleaf Cloud made someone an administrator here. */
  private async notifyAdminsOfGrant(user: UserAdmin) {
    const admins = await this.userRepository.getAdmins();
    for (const admin of admins) {
      if (admin.id === user.id) {
        continue;
      }
      const name = user.name || user.email;
      const { title, body } = await localNotificationText(
        this.userRepository,
        admin.id,
        { version: 1, key: 'admin-granted', args: { name } },
        { title: 'New administrator', body: `${name} became an administrator through Frameleaf Cloud` },
      );
      const item = await this.notificationRepository.create({
        userId: admin.id,
        type: NotificationType.SystemMessage,
        level: NotificationLevel.Info,
        title,
        description: body,
        data: JSON.stringify({ userId: user.id, source: 'frameleaf_role' }),
      });
      this.websocketRepository.clientSend('on_notification', admin.id, mapNotification(item));
    }
  }

  private async config() {
    return frameleafOAuthConfig({
      configRepository: this.configRepository,
      databaseRepository: this.databaseRepository,
      systemMetadataRepository: this.systemMetadataRepository,
      instanceIdentityRepository: this.instanceIdentityRepository,
      frameleafCloudRepository: this.frameleafCloudRepository,
    });
  }

  private async requireConfig() {
    const config = await this.config();
    if (!config) {
      throw new BadRequestException(NOT_AVAILABLE_MESSAGE);
    }
    return config;
  }

  /** Handoff codes are stored only as their SHA-256, hex encoded. */
  private hashCode(code: string) {
    return this.cryptoRepository.hashSha256(code).toString('hex');
  }

  private async auditLink(user: { id: string; name: string }, action: AdminAuditAction, detail: string) {
    await this.recordAdminEvents([{ userId: user.id, actorId: user.id, action, subject: user.name, detail }]);
  }
}
