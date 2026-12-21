import {
  calculateJwkThumbprint,
  exportJWK,
  importPKCS8,
  importSPKI,
  SignJWT,
} from 'jose';
import Provider, { type AccountClaims, type ClientMetadata } from 'oidc-provider';
import { PRIVATE_KEY_PEM, PUBLIC_KEY_PEM } from './test-keys';

export enum OAuthClient {
  DEFAULT = 'client-default',
  RS256_TOKENS = 'client-RS256-tokens',
  RS256_PROFILE = 'client-RS256-profile',
}

export enum OAuthUser {
  NO_EMAIL = 'no-email',
  NO_NAME = 'no-name',
  ID_TOKEN_CLAIMS = 'id-token-claims',
  WITH_QUOTA = 'with-quota',
  WITH_USERNAME = 'with-username',
  WITH_ROLE = 'with-role',
  WITH_EMBEDDED_PROFILE_PICTURE = 'with-embedded-profile-picture',
}

const LISTEN_HOST = '0.0.0.0';
const LISTEN_PORT = 2286;
const BACKCHANNEL_LOGOUT_EVENT = 'http://schemas.openid.net/event/backchannel-logout';

const EMBEDDED_AVATAR_SVG =
  'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSI2NHB4IiBoZWlnaHQ9IjY0cHgiIHZpZXdCb3g9IjAgMCA2NCA2NCIgdmVyc2lvbj0iMS4xIj48cmVjdCBmaWxsPSIjMzc3YjM3IiBjeD0iMzIiIGN5PSIzMiIgd2lkdGg9IjY0IiBoZWlnaHQ9IjY0IiByPSIzMiIvPjx0ZXh0IHg9IjUwJSIgeT0iNTAlIiBzdHlsZT0iY29sb3I6ICNmZmY7IGxpbmUtaGVpZ2h0OiAxOyBmb250LWZhbWlseTogJ1JlZEhhdFRleHQnLCdPdmVycGFzcycsb3ZlcnBhc3MsaGVsdmV0aWNhLGFyaWFsLHNhbnMtc2VyaWY7ICIgZmlsbD0iI2ZmZiIgYWxpZ25tZW50LWJhc2VsaW5lPSJtaWRkbGUiIGRvbWluYW50LWJhc2VsaW5lPSJtaWRkbGUiIHRleHQtYW5jaG9yPSJtaWRkbGUiIGZvbnQtc2l6ZT0iMjgiIGZvbnQtd2VpZ2h0PSI0MDAiIGR5PSIuMWVtIj5BQTwvdGV4dD48L3N2Zz4=';

const FIXTURE_ACCOUNTS = new Map<string, AccountClaims>([
  [OAuthUser.NO_EMAIL, { sub: OAuthUser.NO_EMAIL }],
  [
    OAuthUser.NO_NAME,
    {
      sub: OAuthUser.NO_NAME,
      email: 'oauth-no-name@frameleaf.test',
      email_verified: true,
    },
  ],
  [
    OAuthUser.WITH_USERNAME,
    {
      sub: OAuthUser.WITH_USERNAME,
      email: 'oauth-with-username@frameleaf.test',
      email_verified: true,
      frameleaf_username: 'user-username',
    },
  ],
  [
    OAuthUser.WITH_QUOTA,
    {
      sub: OAuthUser.WITH_QUOTA,
      email: 'oauth-with-quota@frameleaf.test',
      email_verified: true,
      preferred_username: 'user-quota',
      frameleaf_quota: 25,
    },
  ],
  [
    OAuthUser.WITH_ROLE,
    {
      sub: OAuthUser.WITH_ROLE,
      email: 'oauth-with-role@frameleaf.test',
      email_verified: true,
      frameleaf_role: 'admin',
    },
  ],
  [
    OAuthUser.WITH_EMBEDDED_PROFILE_PICTURE,
    {
      sub: OAuthUser.WITH_EMBEDDED_PROFILE_PICTURE,
      email: 'oauth-with-embedded-profile-picture@frameleaf.test',
      email_verified: true,
      picture: EMBEDDED_AVATAR_SVG,
    },
  ],
]);

const REDIRECT_URIS = [
  'http://127.0.0.1:2285/auth/login',
  'http://127.0.0.1:2291/frameleaf/auth/login',
  'http://127.0.0.1:2292/frameleaf/auth/login',
  'https://photos.frameleaf.app/oauth/mobile-redirect',
];

const signingPrivateKey = await importPKCS8(PRIVATE_KEY_PEM, 'RS256', { extractable: true });
const signingPublicKey = await importSPKI(PUBLIC_KEY_PEM, 'RS256', { extractable: true });
const publicJwk = await exportJWK(signingPublicKey);
const privateJwk = await exportJWK(signingPrivateKey);
const signingKeyId = await calculateJwkThumbprint(publicJwk);

export async function generateLogoutToken(iss: string, sub: string): Promise<string> {
  return new SignJWT({
    iss,
    aud: OAuthClient.DEFAULT,
    iat: Math.floor(Date.now() / 1000),
    jti: crypto.randomUUID(),
    sub,
    events: {
      [BACKCHANNEL_LOGOUT_EVENT]: {},
    },
  })
    .setProtectedHeader({ alg: 'RS256', typ: 'logout+jwt', kid: signingKeyId })
    .sign(signingPrivateKey);
}

function buildDefaultClaims(sub: string): AccountClaims {
  return {
    sub,
    email: `${sub}@frameleaf.test`,
    name: 'OAuth User',
    given_name: 'OAuth',
    family_name: 'User',
    email_verified: true,
  };
}

function resolveAccountClaims(sub: string, use?: string): AccountClaims {
  if (sub === OAuthUser.ID_TOKEN_CLAIMS) {
    return {
      sub,
      email: `oauth-${sub}@frameleaf.test`,
      email_verified: true,
      name: use === 'id_token' ? 'ID Token User' : 'Userinfo User',
    };
  }
  return FIXTURE_ACCOUNTS.get(sub) ?? buildDefaultClaims(sub);
}

function createClients(): ClientMetadata[] {
  return [
    {
      client_id: OAuthClient.DEFAULT,
      client_secret: OAuthClient.DEFAULT,
      redirect_uris: REDIRECT_URIS,
      grant_types: ['authorization_code'],
      response_types: ['code'],
    },
    {
      client_id: OAuthClient.RS256_TOKENS,
      client_secret: OAuthClient.RS256_TOKENS,
      redirect_uris: REDIRECT_URIS,
      grant_types: ['authorization_code'],
      id_token_signed_response_alg: 'RS256',
      jwks: { keys: [publicJwk] },
    },
    {
      client_id: OAuthClient.RS256_PROFILE,
      client_secret: OAuthClient.RS256_PROFILE,
      redirect_uris: REDIRECT_URIS,
      grant_types: ['authorization_code'],
      userinfo_signed_response_alg: 'RS256',
      jwks: { keys: [publicJwk] },
    },
  ];
}

const setup = async (): Promise<() => void> => {
  const issuer = `http://${LISTEN_HOST}:${LISTEN_PORT}`;
  const provider = new Provider(issuer, {
    renderError: async (ctx, out, error) => {
      console.error(out);
      console.error(error);
      ctx.body = 'Internal Server Error';
    },
    findAccount: (_ctx, sub) => ({
      accountId: sub,
      claims: (use) => resolveAccountClaims(sub, use),
    }),
    scopes: ['openid', 'email', 'profile'],
    claims: {
      openid: ['sub'],
      email: ['email', 'email_verified'],
      profile: [
        'name',
        'given_name',
        'family_name',
        'preferred_username',
        'frameleaf_quota',
        'frameleaf_username',
        'frameleaf_role',
        'picture',
      ],
    },
    features: {
      jwtUserinfo: {
        enabled: true,
      },
    },
    cookies: {
      names: {
        session: 'oidc.session',
        interaction: 'oidc.interaction',
        resume: 'oidc.resume',
      },
    },
    conformIdTokenClaims: false,
    pkce: {
      required: () => false,
    },
    jwks: { keys: [privateJwk] },
    clients: createClients(),
  });

  const server = provider.listen(LISTEN_PORT, LISTEN_HOST, () => {
    console.log(`[e2e-auth-server] ${issuer}/.well-known/openid-configuration`);
  });

  return () => {
    server.close();
  };
};

export default setup;
