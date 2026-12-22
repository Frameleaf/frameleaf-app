import { BadRequestException, Injectable, InternalServerErrorException } from '@nestjs/common';
import { type JWTPayload, JWTVerifyGetKey, createRemoteJWKSet, errors as joseErrors, jwtVerify } from 'jose';
import {
  AuthorizationResponseError,
  type ClientAuth,
  ClientError,
  ClientSecretBasic,
  ClientSecretPost,
  None,
  ResponseBodyError,
  type UserInfoResponse,
  allowInsecureRequests as allowInsecureRequestsExecute,
  authorizationCodeGrant,
  buildAuthorizationUrl,
  calculatePKCECodeChallenge,
  discovery,
  fetchUserInfo,
  randomPKCECodeVerifier,
  randomState,
  skipSubjectCheck,
} from 'openid-client';
import { OAuthTokenEndpointAuthMethod } from 'src/enum.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { checkSafeEndpointUrl, fetchPublic } from 'src/utils/public-fetch.js';

export type OAuthConfig = {
  clientId: string;
  clientSecret?: string;
  issuerUrl: string;
  accountManagementUrl: string;
  endSessionEndpoint: string;
  mobileOverrideEnabled: boolean;
  mobileRedirectUri: string;
  profileSigningAlgorithm: string;
  prompt: string;
  scope: string;
  signingAlgorithm: string;
  tokenEndpointAuthMethod: OAuthTokenEndpointAuthMethod;
  timeout: number;
  allowInsecureRequests: boolean;
  /** Optional custom client authentication method (e.g. private_key_jwt) overriding secret-based auth. */
  clientAuth?: ClientAuth;
};

export type OAuthProfile = UserInfoResponse;

/** Converts a millisecond provider timeout into whole seconds for openid-client (minimum 1 second). */
export const oauthTimeoutSeconds = (timeoutMs: number) => Math.max(1, Math.ceil(timeoutMs / 1000));

/**
 * Classifies why a provider-minted client token was rejected:
 * `unavailable` (provider/JWKS unreachable), `expired`, `audience`, or `invalid`.
 */
export class ClientTokenRejection extends Error {
  constructor(
    public readonly reason: 'unavailable' | 'expired' | 'audience' | 'invalid',
    detail: string,
  ) {
    super(`Token refused (${reason}): ${detail}`);
    this.name = 'ClientTokenRejection';
  }
}

const BACKCHANNEL_LOGOUT_EVENT =
  // eslint-disable-next-line unicorn/prefer-https
  'http://schemas.openid.net/event/backchannel-logout';

const classifyCallbackRefusal = (error: unknown): string | undefined => {
  if (error instanceof AuthorizationResponseError) {
    return 'The identity provider did not approve the sign-in. Try again.';
  }

  if (
    error instanceof ClientError &&
    error.code === 'OAUTH_INVALID_RESPONSE' &&
    error.cause instanceof Error &&
    /"(state|iss)"/.test(error.cause.message)
  ) {
    return 'This sign-in was started somewhere else or has expired. Sign in again.';
  }

  if (error instanceof ResponseBodyError && error.error === 'invalid_grant') {
    return 'This sign-in link has expired or was already used. Sign in again.';
  }

  return undefined;
};

const selectTokenAuthMethod = (method: OAuthTokenEndpointAuthMethod, clientSecret?: string): ClientAuth => {
  if (!clientSecret) {
    return None();
  }

  switch (method) {
    case OAuthTokenEndpointAuthMethod.ClientSecretPost: {
      return ClientSecretPost(clientSecret);
    }
    case OAuthTokenEndpointAuthMethod.ClientSecretBasic: {
      return ClientSecretBasic(clientSecret);
    }
    default: {
      return None();
    }
  }
};

@Injectable()
export class OAuthRepository {
  private readonly jwksCache = new Map<string, JWTVerifyGetKey>();

  constructor(private logger: LoggingRepository) {
    this.logger.setContext(OAuthRepository.name);
  }

  async authorize(
    config: OAuthConfig,
    redirectUrl: string,
    state?: string,
    codeChallenge?: string,
    options: { acrValues?: string; maxAge?: number } = {},
  ) {
    const client = await this.discoverClient(config);
    const resolvedState = state ?? randomState();

    let codeVerifier: string | null = null;
    let resolvedChallenge = codeChallenge;
    if (!resolvedChallenge) {
      codeVerifier = randomPKCECodeVerifier();
      resolvedChallenge = await calculatePKCECodeChallenge(codeVerifier);
    }

    const queryParams: Record<string, string> = {
      redirect_uri: redirectUrl,
      scope: config.scope,
      state: resolvedState,
    };

    if (config.prompt) {
      queryParams.prompt = config.prompt;
    }

    if (options.acrValues) {
      queryParams.acr_values = options.acrValues;
    }

    if (options.maxAge !== undefined) {
      queryParams.max_age = String(options.maxAge);
    }

    if (client.serverMetadata().supportsPKCE()) {
      queryParams.code_challenge = resolvedChallenge;
      queryParams.code_challenge_method = 'S256';
    }

    return {
      url: buildAuthorizationUrl(client, queryParams).href,
      state: resolvedState,
      codeVerifier,
    };
  }

  async getLogoutEndpoint(config: OAuthConfig) {
    const client = await this.discoverClient(config);
    return client.serverMetadata().end_session_endpoint;
  }

  async getProfileAndOAuthSid(
    config: OAuthConfig,
    url: string,
    expectedState: string,
    codeVerifier: string,
  ): Promise<{ profile: OAuthProfile; sid?: string; idToken?: string; idClaims?: Record<string, unknown> }> {
    const client = await this.discoverClient(config);
    const pkceCodeVerifier = client.serverMetadata().supportsPKCE() ? codeVerifier : undefined;

    try {
      const tokenSet = await authorizationCodeGrant(client, new URL(url), { expectedState, pkceCodeVerifier });
      const claims = tokenSet.claims();

      let profile: OAuthProfile;
      if (claims && 'email' in claims) {
        this.logger.debug('Using ID token claims instead of userinfo endpoint');
        profile = claims as OAuthProfile;
      } else {
        profile = await fetchUserInfo(client, tokenSet.access_token, skipSubjectCheck);
      }

      if (!profile.sub) {
        throw new Error('Unexpected profile response, no `sub`');
      }

      let sid: string | undefined;
      if (tokenSet.id_token) {
        const idClaims = tokenSet.claims();
        if (typeof idClaims?.sid === 'string') {
          sid = idClaims.sid;
        }
      }

      return {
        profile,
        sid,
        idToken: tokenSet.id_token,
        idClaims: claims as Record<string, unknown> | undefined,
      };
    } catch (error: any) {
      const refusalMessage = classifyCallbackRefusal(error);
      if (refusalMessage) {
        this.logger.warn(`OAuth callback refused: ${error.message}`);
        throw new BadRequestException(refusalMessage);
      }

      if (error.message.includes('unexpected JWT alg received')) {
        this.logger.warn(
          [
            'Algorithm mismatch. Make sure the signing algorithm is set correctly in the OAuth settings.',
            'Or, that you have specified a signing key in your OAuth provider.',
          ].join(' '),
        );
      }

      this.logger.error('OAuth login failed', error);
      throw new Error('OAuth login failed', { cause: error });
    }
  }

  async getProfilePicture(url: string) {
    const maxBytes = 5 * 1024 * 1024;
    if (url.startsWith('data:')) {
      const comma = url.indexOf(',');
      if (comma === -1) {
        throw new Error('Invalid embedded profile picture');
      }
      const header = url.slice(5, comma);
      const payload = url.slice(comma + 1);
      const parts = header.split(';').map((part) => part.trim().toLowerCase());
      const mime = parts[0] ?? '';
      if (!mime.startsWith('image/') || !parts.includes('base64')) {
        throw new Error(`Unexpected profile picture content type: ${mime || 'unknown'}`);
      }
      if (payload.length > Math.ceil((maxBytes * 4) / 3) + 64) {
        throw new Error('Embedded profile picture exceeds size limit');
      }
      const body = Buffer.from(payload, 'base64');
      if (body.byteLength === 0 || body.byteLength > maxBytes) {
        throw new Error('Embedded profile picture exceeds size limit');
      }
      return body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength);
    }

    const response = await fetchPublic(url, {
      maxBytes,
      accept: 'image/*',
      timeoutMs: 10_000,
    });
    if (!response.contentType.startsWith('image/')) {
      throw new Error(`Unexpected profile picture content type: ${response.contentType || 'unknown'}`);
    }

    return response.body.buffer.slice(response.body.byteOffset, response.body.byteOffset + response.body.byteLength);
  }

  /**
   * Verifies a provider-minted JWT addressed to this client (`aud` = clientId) with explicit
   * `typ`, maximum age, clock tolerance, and required claims.
   */
  async verifyClientToken(
    config: OAuthConfig,
    token: string,
    options: { typ: string; maxTokenAgeSeconds: number; clockToleranceSeconds: number; requiredClaims: string[] },
  ): Promise<JWTPayload> {
    let material: { issuer: string; key: Uint8Array | JWTVerifyGetKey; algorithms: string[] };
    try {
      material = await this.resolveJwtVerification(config);
    } catch (error: any) {
      throw new ClientTokenRejection('unavailable', error?.message ?? String(error));
    }

    try {
      const { payload } = await jwtVerify(token, material.key as any, {
        issuer: material.issuer,
        audience: config.clientId,
        algorithms: material.algorithms,
        typ: options.typ,
        maxTokenAge: options.maxTokenAgeSeconds,
        clockTolerance: options.clockToleranceSeconds,
        requiredClaims: options.requiredClaims,
      });
      return payload;
    } catch (error: any) {
      if (error instanceof joseErrors.JWKSTimeout) {
        throw new ClientTokenRejection('unavailable', error.message);
      }
      if (error instanceof joseErrors.JWTExpired) {
        throw new ClientTokenRejection('expired', error.message);
      }
      if (error instanceof joseErrors.JWTClaimValidationFailed && error.claim === 'aud') {
        throw new ClientTokenRejection('audience', error.message);
      }
      throw new ClientTokenRejection('invalid', error?.message ?? String(error));
    }
  }

  async validateLogoutToken(config: OAuthConfig, logoutToken: string): Promise<{ sub?: string; sid?: string } | null> {
    try {
      const { issuer, key, algorithms } = await this.resolveJwtVerification(config);
      const { payload } = await jwtVerify(logoutToken, key as any, {
        issuer,
        audience: config.clientId,
        algorithms,
        maxTokenAge: '2m',
        clockTolerance: '5s',
      });

      const events = payload.events as Record<string, unknown> | undefined;
      if (!events || !events[BACKCHANNEL_LOGOUT_EVENT]) {
        throw new Error('Missing backchannel-logout event claim');
      }

      if (payload.nonce) {
        throw new Error('Logout token must not contain a nonce');
      }

      return {
        sub: payload.sub,
        sid: payload.sid as string | undefined,
      };
    } catch (error: any) {
      this.logger.error(`Error validating JWT logout token: ${error.message}`);
      this.logger.error(error);
      throw new Error('Error validating JWT logout token', { cause: error });
    }
  }

  /** Reads the provider's OIDC discovery document and returns its resolved issuer without persisting state. */
  async check(config: OAuthConfig): Promise<{ issuer: string }> {
    const client = await this.discoverClient(config);
    return { issuer: client.serverMetadata().issuer };
  }

  private async resolveJwtVerification(config: OAuthConfig) {
    const client = await this.discoverClient(config);
    const configuredAlg = client.clientMetadata().id_token_signed_response_alg;
    const supportedAlgs = configuredAlg
      ? [configuredAlg]
      : (client.serverMetadata().id_token_signing_alg_values_supported ?? ['RS256']).filter(
          (alg) => alg !== 'none' && !alg.startsWith('HS'),
        );
    const primaryAlg = supportedAlgs[0] ?? 'RS256';

    let key: Uint8Array | JWTVerifyGetKey;
    if (primaryAlg.startsWith('HS')) {
      key = new TextEncoder().encode(config.clientSecret);
    } else {
      const jwksUri = client.serverMetadata().jwks_uri;
      if (!jwksUri) {
        throw new Error('Unable to get JWKS URI');
      }
      const safeJwksUrl = checkSafeEndpointUrl(jwksUri, {
        allowHttp: config.allowInsecureRequests,
      });
      let remoteSet = this.jwksCache.get(safeJwksUrl.href);
      if (!remoteSet) {
        remoteSet = createRemoteJWKSet(safeJwksUrl);
        this.jwksCache.set(safeJwksUrl.href, remoteSet);
      }
      key = remoteSet;
    }

    return {
      issuer: client.serverMetadata().issuer,
      key,
      algorithms: primaryAlg.startsWith('HS') ? [primaryAlg] : supportedAlgs,
    };
  }

  private async discoverClient(config: OAuthConfig) {
    const {
      issuerUrl,
      clientId,
      clientSecret,
      profileSigningAlgorithm,
      signingAlgorithm,
      tokenEndpointAuthMethod,
      timeout,
      allowInsecureRequests,
      clientAuth,
    } = config;

    try {
      const safeIssuerUrl = checkSafeEndpointUrl(issuerUrl, {
        allowHttp: allowInsecureRequests,
      });
      const client = await discovery(
        safeIssuerUrl,
        clientId,
        {
          client_secret: clientSecret,
          response_types: ['code'],
          userinfo_signed_response_alg: profileSigningAlgorithm === 'none' ? undefined : profileSigningAlgorithm,
          id_token_signed_response_alg: signingAlgorithm || undefined,
        },
        clientAuth ?? selectTokenAuthMethod(tokenEndpointAuthMethod, clientSecret),
        {
          execute: allowInsecureRequests ? [allowInsecureRequestsExecute] : [],
          timeout: oauthTimeoutSeconds(timeout),
        },
      );
      const metadata = client.serverMetadata();
      for (const endpoint of [
        metadata.jwks_uri,
        metadata.token_endpoint,
        metadata.userinfo_endpoint,
        metadata.end_session_endpoint,
      ]) {
        if (endpoint) {
          checkSafeEndpointUrl(endpoint, { allowHttp: allowInsecureRequests });
        }
      }
      return client;
    } catch (error: any | AggregateError) {
      this.logger.error('Error in OAuth discovery', error);
      throw new InternalServerErrorException('Error in OAuth discovery', { cause: error });
    }
  }
}
