import request from 'supertest';
import { OAuthController } from 'src/controllers/oauth.controller.js';
import { AuthService } from 'src/services/auth.service.js';
import { mediumFactory } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { ControllerContext, controllerSetup, mockBaseService } from 'test/utils.js';

function createOAuthHarness() {
  const authService = mockBaseService(AuthService);
  let context: ControllerContext;

  const init = async () => {
    context = await controllerSetup(OAuthController, [{ provide: AuthService, useValue: authService }]);
  };

  const dispose = () => context.close();
  const reset = () => {
    authService.resetAllMocks();
    context.reset();
  };
  const client = () => request(context.getHttpServer());

  return { authService, client, dispose, init, reset };
}

describe('OAuthController', () => {
  const harness = createOAuthHarness();

  beforeAll(async () => {
    await harness.init();
    return () => harness.dispose();
  });

  beforeEach(() => {
    harness.reset();
  });

  describe('GET /oauth/frameleaf-mobile-redirect', () => {
    it('redirects unauthenticated mobile callback requests to the Frameleaf URI scheme', async () => {
      const targetRedirect = 'frameleaf-auth:///oauth-callback?code=abc&state=xyz';
      harness.authService.getFrameleafMobileRedirect.mockReturnValue(targetRedirect);

      const response = await harness.client().get('/oauth/frameleaf-mobile-redirect?code=abc&state=xyz');

      expect(response.status).toBe(307);
      expect(response.headers.location).toBe(targetRedirect);
      expect(harness.authService.getFrameleafMobileRedirect).toHaveBeenCalledWith(
        expect.stringContaining('/oauth/frameleaf-mobile-redirect?code=abc&state=xyz'),
      );
    });
  });

  describe('POST /oauth/authorize', () => {
    it('rejects requests missing redirectUri without invoking authorize', async () => {
      const response = await harness.client().post('/oauth/authorize').send({});

      expect(response.status).toBe(400);
      expect(response.body).toEqual(
        factory.responses.validationError([
          { path: ['redirectUri'], message: 'Invalid input: expected string, received undefined' },
        ]),
      );
      expect(harness.authService.authorize).not.toHaveBeenCalled();
    });
  });

  describe('POST /oauth/callback', () => {
    it('rejects non-boolean rememberMe values before executing callback', async () => {
      const response = await harness
        .client()
        .post('/oauth/callback')
        .send({ url: 'https://example.test/auth/login?code=test', rememberMe: 'false' });

      expect(response.status).toBe(400);
      expect(harness.authService.callback).not.toHaveBeenCalled();
    });

    it.each([undefined, true, false])(
      'clears PKCE cookies and applies session cookie persistence when rememberMe is %s',
      async (rememberMe) => {
        harness.authService.callback.mockResolvedValue(mediumFactory.loginResponse());

        const response = await harness
          .client()
          .post('/oauth/callback')
          .send({ url: 'https://example.test/auth/login?code=test', rememberMe });

        expect(response.status).toBe(201);
        const setCookieHeaders = response.headers['set-cookie'];
        expect(setCookieHeaders).toHaveLength(5);
        expect(setCookieHeaders[0]).toContain('frameleaf_oauth_state=;');
        expect(setCookieHeaders[1]).toContain('frameleaf_oauth_code_verifier=;');

        const shouldPersist = rememberMe !== false;
        for (const authCookie of setCookieHeaders.slice(2)) {
          expect(authCookie.includes('Max-Age=34560000')).toBe(shouldPersist);
          expect(authCookie.includes('Expires=')).toBe(shouldPersist);
          expect(authCookie.includes('HttpOnly')).toBe(!authCookie.startsWith('frameleaf_is_authenticated='));
          expect(authCookie).toContain('SameSite=Lax');
          expect(authCookie).toContain('Path=/');
        }
      },
    );

    it.each([
      {
        label: 'missing url',
        payload: {},
        message: 'Invalid input: expected string, received undefined',
      },
      {
        label: 'empty url',
        payload: { url: '' },
        message: 'Too small: expected string to have >=1 characters',
      },
    ])('rejects callback payload with $label', async ({ payload, message }) => {
      const response = await harness.client().post('/oauth/callback').send(payload);

      expect(response.status).toBe(400);
      expect(response.body).toEqual(factory.responses.validationError([{ path: ['url'], message }]));
    });
  });

  describe('POST /oauth/backchannel-logout', () => {
    it('rejects requests omitting logout_token', async () => {
      const response = await harness.client().post('/oauth/backchannel-logout').send({});

      expect(response.status).toBe(400);
      expect(response.body).toEqual(
        factory.responses.validationError([
          { path: ['logout_token'], message: 'Invalid input: expected string, received undefined' },
        ]),
      );
    });
  });
});
