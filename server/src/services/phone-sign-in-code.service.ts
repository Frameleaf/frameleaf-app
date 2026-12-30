import { ForbiddenException, Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import type { IncomingHttpHeaders } from 'node:http';
import type {
  AuthDto,
  LoginResponseDto,
  PhoneSignInCodeRedeemDto,
  PhoneSignInCodeResponseDto,
} from 'src/dtos/auth.dto.js';
import { AccountEventAction } from 'src/enum.js';
import { PhoneSignInCodeRepository } from 'src/repositories/phone-sign-in-code.repository.js';
import { type LoginDetails, loginEventDetails } from 'src/services/auth.service.js';
import { BaseService } from 'src/services/base.service.js';
import { SignInSecurityService } from 'src/services/sign-in-security.service.js';
import { withBasePath } from 'src/utils/base-path.js';
import { isLanRequest } from 'src/utils/frameleaf-setup.js';
import { frameleafTrustedOrigins } from 'src/utils/frameleaf-trusted-origins.js';
import { requestOrigin } from 'src/utils/passkey.js';
import { isHomeNetworkAddress } from 'src/utils/public-fetch.js';
import { publishedLocalOrigins, remoteAccessPublication, resolvePublicUrl } from 'src/utils/public-url.js';
import { createSession, withCapabilities } from 'src/utils/session.js';

/** FL-2383: a phone sign-in code works once and expires after 10 minutes. */
export const PHONE_SIGN_IN_CODE_TTL_SECONDS = 10 * 60;

/** The landing page that sends the phone to the right app store and hands the server and code to the app. */
export const PHONE_APP_GET_URL = 'https://frameleaf.app/get';

const INVALID_CODE_MESSAGE = 'This sign-in code is not valid any more';
const ADDRESS_NOT_ALLOWED_MESSAGE =
  'Phone sign-in codes are only available from your home network or this server’s address';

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

const isLoopbackHost = (host: string): boolean => {
  const lower = host.toLowerCase();
  return lower === 'localhost' || lower === '::1' || /^127\./.test(lower);
};

const isPhoneReachableHomeOrigin = (origin: string | null): boolean => {
  if (!origin) {
    return false;
  }
  try {
    const { hostname } = new URL(origin);
    const clean = hostname.replaceAll(/^\[|\]$/g, '');
    return !isLoopbackHost(clean) && isHomeNetworkAddress(clean);
  } catch {
    return false;
  }
};

export const buildPhoneAppLink = (serverUrl: string, code: string): string =>
  `${PHONE_APP_GET_URL}#server=${encodeURIComponent(serverUrl)}&code=${encodeURIComponent(code)}`;

/**
 * FL-2383: one-time code on Ready (and for signed-in sessions) that installs the Frameleaf phone
 * app and signs it in. Only the SHA-256 hash is kept, every code works once for 10 minutes, and
 * both creating and redeeming require either the home network or one of this server's own known
 * addresses.
 */
@Injectable()
export class PhoneSignInCodeService extends BaseService {
  @Inject(PhoneSignInCodeRepository)
  private phoneSignInCodeRepository!: PhoneSignInCodeRepository;

  @Inject(SignInSecurityService)
  private signInSecurity!: SignInSecurityService;

  /**
   * `POST /auth/phone-code`: create a single-use 10-minute code for the signed-in account.
   * Only a signed-in session (never an API key or shared link) may create one.
   */
  async createCode(
    auth: AuthDto,
    loginDetails: LoginDetails,
    headers: IncomingHttpHeaders,
  ): Promise<PhoneSignInCodeResponseDto> {
    if (!auth.session || auth.apiKey || auth.sharedLink) {
      throw new ForbiddenException('Sign in with a browser session to make a phone sign-in code');
    }

    const { allowed, serverUrl } = await this.resolveAccessAndServerUrl(loginDetails, headers);
    if (!allowed) {
      throw new ForbiddenException(ADDRESS_NOT_ALLOWED_MESSAGE);
    }

    const code = this.cryptoRepository.randomBytesAsText(24);
    const codeHashHex = this.cryptoRepository.hashSha256(code).toString('hex');
    const expiresAt = new Date(Date.now() + PHONE_SIGN_IN_CODE_TTL_SECONDS * 1000).toISOString();

    await this.phoneSignInCodeRepository.create(codeHashHex, {
      userId: auth.user.id,
      sessionId: auth.session.id,
      expiresAt,
    });

    return {
      code,
      expiresAt,
      expiresInSeconds: PHONE_SIGN_IN_CODE_TTL_SECONDS,
      serverUrl,
      url: serverUrl ? buildPhoneAppLink(serverUrl, code) : null,
    };
  }

  /**
   * `POST /auth/phone-code/redeem`: exchange a single-use phone sign-in code for a new session.
   * The code is removed atomically on the first attempt, valid or expired.
   */
  async redeemCode(
    dto: PhoneSignInCodeRedeemDto,
    details: LoginDetails,
    headers: IncomingHttpHeaders,
  ): Promise<LoginResponseDto> {
    const { allowed } = await this.resolveAccessAndServerUrl(details, headers);
    if (!allowed) {
      throw new ForbiddenException(ADDRESS_NOT_ALLOWED_MESSAGE);
    }

    const trimmed = dto.code.trim();
    if (!trimmed) {
      throw new UnauthorizedException(INVALID_CODE_MESSAGE);
    }

    const codeHashHex = this.cryptoRepository.hashSha256(trimmed).toString('hex');
    const record = await this.phoneSignInCodeRepository.take(codeHashHex);
    if (!record || new Date(record.expiresAt).getTime() <= Date.now()) {
      throw new UnauthorizedException(INVALID_CODE_MESSAGE);
    }

    const parentSession = await this.sessionRepository.get(record.sessionId);
    const user =
      parentSession && (!parentSession.expiresAt || new Date(parentSession.expiresAt).getTime() > Date.now())
        ? await this.userRepository.get(record.userId, { withDeleted: false })
        : undefined;
    if (!user) {
      throw new UnauthorizedException(INVALID_CODE_MESSAGE);
    }

    const parentSignIn = await this.sessionRepository.getSignIn(record.sessionId);
    const parentFrameleaf = await this.frameleafAccountRepository.getSession(record.sessionId);
    const loginDetails = withCapabilities(details, dto.capabilities);

    const { session, response } = await createSession(
      { sessionRepository: this.sessionRepository, cryptoRepository: this.cryptoRepository },
      user,
      loginDetails,
      {
        methods: parentSignIn?.methods ?? [],
        level: parentSignIn?.level ?? 'basic',
        authTime: parentSignIn?.authTime,
        source: parentSignIn?.source ?? (parentFrameleaf ? 'frameleaf' : 'local'),
      },
      { sid: parentFrameleaf?.sid ?? parentSession?.oauthSid ?? undefined },
    );

    if (parentFrameleaf) {
      try {
        await this.frameleafAccountRepository.tagSession({
          sessionId: session.id,
          userId: user.id,
          sid: parentFrameleaf.sid,
          sub: parentFrameleaf.sub,
          authTime: parentFrameleaf.authTime,
        });
        const revoked = await this.frameleafAccountRepository.isSignInRevoked({
          sub: parentFrameleaf.sub,
          sid: parentFrameleaf.sid,
          issuedAt: parentFrameleaf.createdAt,
        });
        if (revoked) {
          await this.sessionRepository.delete(session.id);
          throw new UnauthorizedException(INVALID_CODE_MESSAGE);
        }
      } catch (error) {
        await this.sessionRepository.delete(session.id).catch(() => {});
        throw error;
      }
    }

    await this.recordAccountEvent({
      userId: user.id,
      sessionId: session.id,
      action: AccountEventAction.SignedIn,
      subject: user.name,
      detail: 'phone-code',
      ...loginEventDetails(loginDetails),
    });
    await this.signInSecurity.signedIn(user, loginDetails);

    return response;
  }

  private async resolveAccessAndServerUrl(
    details: LoginDetails,
    headers: IncomingHttpHeaders,
  ): Promise<{ allowed: boolean; serverUrl: string | null }> {
    const config = await this.getConfig({ withCache: false });
    const deps = {
      configRepository: this.configRepository,
      systemMetadataRepository: this.systemMetadataRepository,
    };

    const isLan = isLanRequest(
      details.via ?? null,
      details.clientIp,
      this.configRepository.getEnv().frameleafCloud.trustedLanCidrs,
    );
    const arrivalOrigin = requestOrigin(headers, details.isSecure);

    const [publicUrl, publication, localOrigins, trustedOrigins] = await Promise.all([
      resolvePublicUrl(config.server, deps, config.frameleafCloud.remoteAccess),
      remoteAccessPublication(config.frameleafCloud.remoteAccess, deps),
      publishedLocalOrigins(config.frameleafCloud.remoteAccess, deps),
      frameleafTrustedOrigins(deps, config),
    ]);

    const knownOrigins = new Set<string>(
      [
        originOf(publicUrl),
        originOf(publication.publicUrl),
        ...localOrigins.map((item) => originOf(item)),
        ...trustedOrigins.map((item) => originOf(item)),
      ].filter((item): item is string => Boolean(item)),
    );

    const arrivalKnown = arrivalOrigin !== null && knownOrigins.has(arrivalOrigin);
    const allowed = isLan || arrivalKnown;

    // Pick the best address of this server for the QR code / app link:
    // 1. Configured public URL or published Frameleaf remote-access URL
    // 2. Arrival origin if it is one of this server's known addresses
    // 3. Published local origin
    // 4. On the home network, the arrival origin if it is a home-network / localhost address
    const basePath = this.configRepository.getEnv().basePath;
    const serverUrl =
      (publicUrl ? publicUrl.replace(/\/+$/, '') : null) ??
      publication.publicUrl ??
      (arrivalKnown ? arrivalOrigin : null) ??
      localOrigins[0] ??
      (isLan && isPhoneReachableHomeOrigin(arrivalOrigin) ? withBasePath(arrivalOrigin!, basePath) : null);

    return { allowed, serverUrl };
  }
}
