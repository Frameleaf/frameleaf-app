import { generateLogoutToken, OAuthClient, OAuthUser } from '@frameleaf/e2e-auth-server';
import {
  AdminConfigOAuthDto,
  getConfigDefaults,
  getMyUser,
  getSessions,
  LoginResponseDto,
  startOAuth,
  updateConfig,
} from '@frameleaf/sdk';
import { createHash, randomBytes } from 'node:crypto';
import { errorDto } from 'src/responses.js';
import { app, asBearerAuth, baseUrl, utils } from 'src/utils.js';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

const IDP_ENDPOINTS = {
  internal: 'http://e2e-auth-server:2286',
  external: 'http://127.0.0.1:2286',
} as const;

const WEB_LOGIN_REDIRECT = 'http://127.0.0.1:2285/auth/login';
const MOBILE_OVERRIDE_URI = 'https://photos.frameleaf.app/oauth/mobile-redirect';

const followRedirect = async (targetUrl: string, cookieJar: string[] = []) => {
  const { headers } = await request(targetUrl).get('').set('Cookie', cookieJar);
  return {
    cookies: (headers['set-cookie'] as unknown as string[]) ?? [],
    location: headers.location as string,
  };
};

const computePkceChallenge = (verifier: string) => createHash('sha256').update(verifier).digest('base64url');

const randomToken = (bytes: number) => randomBytes(bytes).toString('base64url');

const oauthLoginExpectation = (userEmail: string, extra: Record<string, unknown> = {}) => ({
  accessToken: expect.any(String),
  userId: expect.any(String),
  userEmail,
  ...extra,
});

const completeIdpFlow = async (subject: OAuthUser | string, redirectUri = `${baseUrl}/auth/login`) => {
  const state = randomToken(16);
  const codeVerifier = randomToken(64);
  const codeChallenge = computePkceChallenge(codeVerifier);

  const { url: authUrl } = await startOAuth({
    oAuthConfigDto: { redirectUri, state, codeChallenge },
  });

  const startHop = await followRedirect(authUrl.replace(IDP_ENDPOINTS.internal, () => IDP_ENDPOINTS.external));
  const loginRes = await request(IDP_ENDPOINTS.external + startHop.location)
    .post('')
    .set('Cookie', startHop.cookies)
    .type('form')
    .send({ prompt: 'login', login: subject, password: 'password' });

  const consentHop = await followRedirect(loginRes.header.location, startHop.cookies);
  const approveRes = await request(IDP_ENDPOINTS.external + consentHop.location)
    .post('')
    .type('form')
    .set('Cookie', consentHop.cookies)
    .send({ prompt: 'consent' });

  const finishHop = await followRedirect(approveRes.header.location, consentHop.cookies.slice(1));
  const callbackUrl = finishHop.location;

  expect(callbackUrl).toEqual(expect.any(String));
  const query = new URL(callbackUrl).searchParams;
  expect(query.get('code')).toMatch(/\S/);
  expect(query.get('state')).toBe(state);

  return { url: callbackUrl, state, codeVerifier };
};

const configureOAuth = async (
  accessToken: string,
  overrides: Partial<AdminConfigOAuthDto> = {},
  client: OAuthClient = OAuthClient.DEFAULT,
) => {
  const sdkOpts = { headers: asBearerAuth(accessToken) };
  const defaults = await getConfigDefaults(sdkOpts);
  await updateConfig(
    {
      adminConfigDto: {
        ...defaults,
        oauth: {
          ...defaults.oauth,
          enabled: true,
          clientId: client,
          clientSecret: client,
          buttonText: 'Login with Immich',
          issuerUrl: `${IDP_ENDPOINTS.internal}/.well-known/openid-configuration`,
          accountManagementUrl: IDP_ENDPOINTS.internal,
          allowInsecureRequests: true,
          ...overrides,
        },
      },
    },
    sdkOpts,
  );
};

const postAuthorize = (redirectUri: string) => request(app).post('/oauth/authorize').send({ redirectUri });
const postCallback = (payload: object) => request(app).post('/oauth/callback').send(payload);

describe('/oauth API', () => {
  let adminSession: LoginResponseDto;

  beforeAll(async () => {
    await utils.resetDatabase();
    adminSession = await utils.adminSetup();
  });

  describe('authorization URL generation (POST /oauth/authorize)', () => {
    beforeAll(() => configureOAuth(adminSession.accessToken, { storageLabelClaim: 'frameleaf_username' }));

    it('builds the provider authorize URL without a prompt parameter by default', async () => {
      const res = await postAuthorize(WEB_LOGIN_REDIRECT);
      expect(res.status).toBe(201);
      expect(res.body).toEqual({ url: expect.stringContaining(`${IDP_ENDPOINTS.internal}/auth?`) });

      const query = new URL(res.body.url).searchParams;
      expect(query.get('client_id')).toBe('client-default');
      expect(query.get('response_type')).toBe('code');
      expect(query.get('redirect_uri')).toBe(WEB_LOGIN_REDIRECT);
      expect(query.get('state')).toMatch(/\S/);
      expect(query.get('prompt')).toBeNull();
    });

    it('appends the configured prompt parameter when set', async () => {
      await configureOAuth(adminSession.accessToken, { prompt: 'select_account' });

      const res = await postAuthorize(WEB_LOGIN_REDIRECT);
      expect(res.status).toBe(201);
      expect(new URL(res.body.url).searchParams.get('prompt')).toBe('select_account');
    });
  });

  describe('callback exchange, claims, and security checks (POST /oauth/callback)', () => {
    beforeAll(() => configureOAuth(adminSession.accessToken, { storageLabelClaim: 'frameleaf_username' }));

    it('validates PKCE and state parameters and rejects replayed callbacks (FL-80)', async () => {
      const missingState = await completeIdpFlow('oauth-auto-register');
      const noStateRes = await postCallback({ url: missingState.url });
      expect(noStateRes.status).toBe(400);
      expect(noStateRes.body).toEqual(errorDto.badRequest('OAuth state is missing'));

      const firstFlow = await completeIdpFlow('oauth-auto-register');
      const otherFlow = await completeIdpFlow('oauth-auto-register');
      const wrongStateRes = await postCallback({ ...firstFlow, state: otherFlow.state });
      expect(wrongStateRes.status).toBe(400);
      expect(wrongStateRes.body).toEqual(
        errorDto.badRequest('This sign-in was started somewhere else or has expired. Sign in again.'),
      );

      const missingVerifier = await completeIdpFlow('oauth-auto-register');
      const noVerifierRes = await postCallback({ url: missingVerifier.url, state: missingVerifier.state });
      expect(noVerifierRes.status).toBe(400);
      expect(noVerifierRes.body).toEqual(errorDto.badRequest('OAuth code verifier is missing'));

      const mismatchA = await completeIdpFlow('oauth-auto-register');
      const mismatchB = await completeIdpFlow('oauth-auto-register');
      const badVerifierRes = await postCallback({ ...mismatchA, codeVerifier: mismatchB.codeVerifier });
      expect(badVerifierRes.status).toBe(400);
      expect(badVerifierRes.body).toEqual(
        errorDto.badRequest('This sign-in link has expired or was already used. Sign in again.'),
      );

      const replayFlow = await completeIdpFlow('oauth-auto-register');
      const initialReplayRes = await postCallback(replayFlow);
      expect(initialReplayRes.status).toBe(201);

      const replayRes = await postCallback(replayFlow);
      expect(replayRes.status).toBe(400);
      expect(replayRes.body).toEqual(
        errorDto.badRequest('This sign-in link has expired or was already used. Sign in again.'),
      );
    });

    it('rejects provider error callbacks with 400 without issuing a session cookie (FL-80)', async () => {
      const state = randomToken(16);
      const codeVerifier = randomToken(64);
      const { url: authUrl } = await startOAuth({
        oAuthConfigDto: {
          redirectUri: `${baseUrl}/auth/login`,
          state,
          codeChallenge: computePkceChallenge(codeVerifier),
        },
      });
      expect(new URL(authUrl).searchParams.get('state')).toBe(state);

      const discoveryRes = await fetch(new URL('/.well-known/openid-configuration', IDP_ENDPOINTS.external));
      const { issuer } = (await discoveryRes.json()) as { issuer: string };

      const deniedUrl = new URL(`${baseUrl}/auth/login`);
      deniedUrl.search = new URLSearchParams({
        error: 'access_denied',
        error_description: '<script>alert(1)</script>',
        state,
        iss: issuer,
      }).toString();

      const res = await postCallback({ url: deniedUrl.href, state, codeVerifier });
      expect(res.status).toBe(400);
      expect(res.body).toEqual(errorDto.badRequest('The identity provider did not approve the sign-in. Try again.'));
      expect(res.headers['set-cookie'] ?? []).not.toEqual(
        expect.arrayContaining([expect.stringContaining('frameleaf_access_token=')]),
      );
    });

    it('auto-registers users and accepts PKCE state/verifier via cookies', async () => {
      const directRes = await postCallback(await completeIdpFlow('oauth-auto-register'));
      expect(directRes.status).toBe(201);
      expect(directRes.body).toMatchObject(
        oauthLoginExpectation('oauth-auto-register@frameleaf.test', { isAdmin: false, name: 'OAuth User' }),
      );

      const cookieFlow = await completeIdpFlow('oauth-auto-register');
      const cookieRes = await request(app)
        .post('/oauth/callback')
        .set('Cookie', [
          `frameleaf_oauth_state=${cookieFlow.state}`,
          `frameleaf_oauth_code_verifier=${cookieFlow.codeVerifier}`,
        ])
        .send({ url: cookieFlow.url });
      expect(cookieRes.status).toBe(201);
      expect(cookieRes.body).toMatchObject(oauthLoginExpectation('oauth-auto-register@frameleaf.test'));
    });

    it('rejects profiles without an email address', async () => {
      const res = await postCallback(await completeIdpFlow(OAuthUser.NO_EMAIL));
      expect(res.status).toBe(400);
      expect(res.body).toEqual(errorDto.badRequest('OAuth profile does not have an email address'));
    });

    it('applies quota, storage label, admin role, and embedded avatar claims', async () => {
      const quotaRes = await postCallback(await completeIdpFlow(OAuthUser.WITH_QUOTA));
      expect(quotaRes.status).toBe(201);
      expect(quotaRes.body).toMatchObject(oauthLoginExpectation('oauth-with-quota@frameleaf.test'));
      const quotaProfile = await getMyUser({ headers: asBearerAuth(quotaRes.body.accessToken) });
      expect(quotaProfile.quotaSizeInBytes).toBe(25 * 1000 ** 3);

      const labelRes = await postCallback(await completeIdpFlow(OAuthUser.WITH_USERNAME));
      expect(labelRes.status).toBe(201);
      expect(labelRes.body).toMatchObject(oauthLoginExpectation('oauth-with-username@frameleaf.test'));
      const labelProfile = await getMyUser({ headers: asBearerAuth(labelRes.body.accessToken) });
      expect(labelProfile.storageLabel).toBe('user-username');

      const roleRes = await postCallback(await completeIdpFlow(OAuthUser.WITH_ROLE));
      expect(roleRes.status).toBe(201);
      expect(roleRes.body).toMatchObject(oauthLoginExpectation('oauth-with-role@frameleaf.test', { isAdmin: true }));
      const roleProfile = await getMyUser({ headers: asBearerAuth(roleRes.body.accessToken) });
      expect(roleProfile.isAdmin).toBe(true);

      const avatarRes = await postCallback(await completeIdpFlow(OAuthUser.WITH_EMBEDDED_PROFILE_PICTURE));
      expect(avatarRes.status).toBe(201);
      expect(avatarRes.body).toMatchObject(
        oauthLoginExpectation('oauth-with-embedded-profile-picture@frameleaf.test', {
          profileImagePath: expect.any(String),
        }),
      );
      const avatarProfile = await getMyUser({ headers: asBearerAuth(avatarRes.body.accessToken) });
      expect(avatarProfile.profileImagePath.length).toBeGreaterThan(0);
    });

    it('supports RS256 signed tokens and profiles and rejects unsupported algorithms', async () => {
      await configureOAuth(
        adminSession.accessToken,
        { autoRegister: true, signingAlgorithm: 'RS256' },
        OAuthClient.RS256_TOKENS,
      );
      const rs256TokenRes = await postCallback(await completeIdpFlow('oauth-RS256-token'));
      expect(rs256TokenRes.status).toBe(201);
      expect(rs256TokenRes.body).toMatchObject(
        oauthLoginExpectation('oauth-rs256-token@frameleaf.test', { isAdmin: false, name: 'OAuth User' }),
      );

      await configureOAuth(adminSession.accessToken, { profileSigningAlgorithm: 'RS256' }, OAuthClient.RS256_PROFILE);
      const rs256ProfileRes = await postCallback(await completeIdpFlow('oauth-signed-profile'));
      expect(rs256ProfileRes.status).toBe(201);
      expect(rs256ProfileRes.body).toMatchObject({
        userId: expect.any(String),
        userEmail: 'oauth-signed-profile@frameleaf.test',
      });

      await configureOAuth(adminSession.accessToken, { signingAlgorithm: 'something-that-does-not-work' });
      const invalidAlgRes = await postCallback(await completeIdpFlow('oauth-signed-bad'));
      expect(invalidAlgRes.status).toBe(500);
      expect(invalidAlgRes.body).toMatchObject({ message: 'Failed to finish oauth' });
    });

    describe('when autoRegister is disabled', () => {
      beforeAll(() => configureOAuth(adminSession.accessToken, { autoRegister: false }));

      it('refuses unknown accounts and links existing accounts by email', async () => {
        const unknownRes = await postCallback(await completeIdpFlow('oauth-no-auto-register'));
        expect(unknownRes.status).toBe(400);
        expect(unknownRes.body).toEqual(errorDto.badRequest('OAuth authentication failed'));

        const { userId } = await utils.userSetup(adminSession.accessToken, {
          name: 'OAuth User 3',
          email: 'oauth-user3@frameleaf.test',
          password: 'password',
        });
        const linkedRes = await postCallback(await completeIdpFlow('oauth-user3'));
        expect(linkedRes.status).toBe(201);
        expect(linkedRes.body).toMatchObject({ userId, userEmail: 'oauth-user3@frameleaf.test' });
      });
    });
  });

  describe('linking OAuth identities (POST /oauth/link, FL-67)', () => {
    beforeAll(() => configureOAuth(adminSession.accessToken, { autoRegister: true }));

    it('rejects linking an OAuth subject already owned by another account', async () => {
      const ownerRes = await postCallback(await completeIdpFlow('oauth-link-taken'));
      expect(ownerRes.status).toBe(201);

      const secondAccount = await utils.userSetup(adminSession.accessToken, {
        name: 'OAuth Link Other',
        email: 'oauth-link-other@frameleaf.test',
        password: 'password',
      });

      const linkRes = await request(app)
        .post('/oauth/link')
        .set('Authorization', `Bearer ${secondAccount.accessToken}`)
        .send(await completeIdpFlow('oauth-link-taken'));
      expect(linkRes.status).toBe(400);
      expect(linkRes.body).toEqual(errorDto.badRequest('This OAuth account has already been linked to another user.'));

      const profile = await getMyUser({ headers: asBearerAuth(secondAccount.accessToken) });
      expect(profile.oauthId).toBe('');
    });
  });

  describe('backchannel logout (POST /oauth/backchannel-logout)', () => {
    it('rejects invalid logout tokens and revokes sessions for valid tokens', async () => {
      const invalidRes = await request(app).post('/oauth/backchannel-logout').send({ logout_token: 'invalid token' });
      expect(invalidRes.status).toBe(400);
      expect(invalidRes.body).toEqual(errorDto.badRequest('Error backchannel logout: token validation failed'));

      await configureOAuth(adminSession.accessToken, { autoRegister: true, signingAlgorithm: 'RS256' });

      const loginRes = await postCallback(await completeIdpFlow('backchannel-logout-user'));
      expect(loginRes.status).toBe(201);
      await expect(getSessions({ headers: asBearerAuth(loginRes.body.accessToken) })).resolves.toHaveLength(1);

      const jwt = await generateLogoutToken('http://0.0.0.0:2286', 'backchannel-logout-user');
      const logoutRes = await request(app).post('/oauth/backchannel-logout').send({ logout_token: jwt });
      expect(logoutRes.status).toBe(200);
      expect(logoutRes.body).toMatchObject({});

      await expect(getSessions({ headers: asBearerAuth(loginRes.body.accessToken) })).rejects.toMatchObject({
        status: 401,
      });
    });
  });

  describe('mobile redirects and callback coexistence (FL-131)', () => {
    it('forwards /oauth/frameleaf-mobile-redirect to the Frameleaf app scheme', async () => {
      const res = await request(app).get('/oauth/frameleaf-mobile-redirect?code=abc123&state=xyz789');
      expect(res.status).toBe(307);
      expect(res.headers.location).toBe('frameleaf-auth:///oauth-callback?code=abc123&state=xyz789');
    });

    describe('external mobile override URI', () => {
      beforeAll(() =>
        configureOAuth(adminSession.accessToken, {
          storageLabelClaim: 'frameleaf_username',
          mobileOverrideEnabled: true,
          mobileRedirectUri: MOBILE_OVERRIDE_URI,
        }),
      );

      it('routes each mobile scheme to its matching override endpoint and completes login', async () => {
        const legacyApp = await postAuthorize('app.immich:///oauth-callback');
        expect(legacyApp.status).toBe(201);
        expect(legacyApp.body).toEqual({ url: expect.stringContaining(`${IDP_ENDPOINTS.internal}/auth?`) });
        const legacyParams = new URL(legacyApp.body.url).searchParams;
        expect(legacyParams.get('client_id')).toBe('client-default');
        expect(legacyParams.get('response_type')).toBe('code');
        expect(legacyParams.get('redirect_uri')).toBe(MOBILE_OVERRIDE_URI);
        expect(legacyParams.get('state')).toMatch(/\S/);

        const frameleafApp = await postAuthorize('frameleaf-auth:///oauth-callback');
        expect(frameleafApp.status).toBe(201);
        expect(new URL(frameleafApp.body.url).searchParams.get('redirect_uri')).toBe(
          'https://photos.frameleaf.app/oauth/frameleaf-mobile-redirect',
        );

        const mobileFlow = await completeIdpFlow('oauth-mobile-override', 'app.immich:///oauth-callback');
        expect(mobileFlow.url).toEqual(expect.stringContaining(MOBILE_OVERRIDE_URI));

        const rewrittenUrl = mobileFlow.url.replace(MOBILE_OVERRIDE_URI, 'app.immich:///oauth-callback');
        const callbackRes = await postCallback({ ...mobileFlow, url: rewrittenUrl });
        expect(callbackRes.status).toBe(201);
        expect(callbackRes.body).toMatchObject(
          oauthLoginExpectation('oauth-mobile-override@frameleaf.test', { isAdmin: false, name: 'OAuth User' }),
        );
      });
    });

    describe('server-hosted mobile callback endpoints', () => {
      const serverRedirect = `${app}/oauth/mobile-redirect`;

      beforeAll(() =>
        configureOAuth(adminSession.accessToken, {
          mobileOverrideEnabled: true,
          mobileRedirectUri: serverRedirect,
        }),
      );

      it('assigns distinct redirect URIs and forwards each callback to its own app scheme', async () => {
        const [legacyAuth, frameleafAuth] = await Promise.all([
          postAuthorize('app.immich:///oauth-callback'),
          postAuthorize('frameleaf-auth:///oauth-callback'),
        ]);
        expect(legacyAuth.status).toBe(201);
        expect(frameleafAuth.status).toBe(201);

        const legacyTarget = new URL(legacyAuth.body.url).searchParams.get('redirect_uri');
        const frameleafTarget = new URL(frameleafAuth.body.url).searchParams.get('redirect_uri');
        expect(legacyTarget).toBe(serverRedirect);
        expect(frameleafTarget).toBe(`${app}/oauth/frameleaf-mobile-redirect`);
        expect(frameleafTarget).not.toBe(legacyTarget);

        const frameleafFwd = await request(app).get('/oauth/frameleaf-mobile-redirect?code=x&state=y');
        expect(frameleafFwd.status).toBe(307);
        expect(frameleafFwd.headers.location).toBe('frameleaf-auth:///oauth-callback?code=x&state=y');

        const legacyFwd = await request(app).get('/oauth/mobile-redirect?code=x&state=y');
        expect(legacyFwd.status).toBe(307);
        expect(legacyFwd.headers.location).toBe('app.immich:///oauth-callback?code=x&state=y');
      });
    });
  });

  describe('ID token claims and HTTPS enforcement', () => {
    it('reads user profile claims from the ID token when present', async () => {
      await configureOAuth(adminSession.accessToken);

      const res = await postCallback(await completeIdpFlow(OAuthUser.ID_TOKEN_CLAIMS));
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject(
        oauthLoginExpectation('oauth-id-token-claims@frameleaf.test', { name: 'ID Token User' }),
      );
    });

    it('rejects HTTP OAuth discovery when allowInsecureRequests is false', async () => {
      await configureOAuth(adminSession.accessToken, { allowInsecureRequests: false });

      const res = await postAuthorize(WEB_LOGIN_REDIRECT);
      expect(res.status).toBe(500);
    });
  });
});
