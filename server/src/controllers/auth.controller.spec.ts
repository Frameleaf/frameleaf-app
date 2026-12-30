import { BadRequestException } from '@nestjs/common';
import request from 'supertest';
import { AuthController } from 'src/controllers/auth.controller.js';
import { LoginResponseDto } from 'src/dtos/auth.dto.js';
import { AuthService } from 'src/services/auth.service.js';
import { PasskeyService } from 'src/services/passkey.service.js';
import { PhoneSignInCodeService } from 'src/services/phone-sign-in-code.service.js';
import { errorDto } from 'test/medium/responses.js';
import { mediumFactory } from 'test/medium.factory.js';
import { ControllerContext, controllerSetup, mockBaseService } from 'test/utils.js';

const splitCookieAttributes = (header: string): string[] => header.split(';').map((part) => part.trim());

describe(AuthController.name, () => {
  let ctx: ControllerContext;
  const authService = mockBaseService(AuthService);
  const passkeyService = mockBaseService(PasskeyService);
  const phoneSignInCodeService = mockBaseService(PhoneSignInCodeService);

  const client = () => request(ctx.getHttpServer());

  beforeAll(async () => {
    ctx = await controllerSetup(AuthController, [
      { provide: AuthService, useValue: authService },
      { provide: PasskeyService, useValue: passkeyService },
      { provide: PhoneSignInCodeService, useValue: phoneSignInCodeService },
    ]);
    return () => ctx.close();
  });

  beforeEach(() => {
    authService.resetAllMocks();
    passkeyService.resetAllMocks();
    phoneSignInCodeService.resetAllMocks();
    ctx.reset();
  });

  describe('POST /auth/admin-sign-up', () => {
    const baseSignUp = {
      name: 'admin',
      email: 'admin@example.com',
      password: 'password',
    };

    it.each([
      {
        label: 'missing email',
        payload: { name: baseSignUp.name, password: baseSignUp.password },
        expected: [{ path: ['email'], message: 'Invalid input: expected email, received undefined' }],
      },
      {
        label: 'missing password',
        payload: { name: baseSignUp.name, email: baseSignUp.email },
        expected: [{ path: ['password'], message: 'Invalid input: expected string, received undefined' }],
      },
      {
        label: 'missing name',
        payload: { email: baseSignUp.email, password: baseSignUp.password },
        expected: [{ path: ['name'], message: 'Invalid input: expected string, received undefined' }],
      },
      {
        label: 'malformed email',
        payload: { ...baseSignUp, email: 'not-an-email' },
        expected: [{ path: ['email'], message: 'Invalid input: expected email, received string' }],
      },
    ])('rejects sign-up payload with $label', async ({ payload, expected }) => {
      const res = await client().post('/auth/admin-sign-up').send(payload);

      expect(res.status).toBe(400);
      expect(res.body).toEqual(errorDto.validationError(expected));
    });

    it('normalizes uppercase email characters to lowercase', async () => {
      const res = await client()
        .post('/auth/admin-sign-up')
        .send({ ...baseSignUp, email: 'aDmIn@ExAmPlE.CoM' });

      expect(res.status).toBe(201);
      expect(authService.adminSignUp).toHaveBeenCalledWith(
        expect.objectContaining({ email: 'admin@example.com' }),
        expect.objectContaining({ ip: expect.any(String) }),
      );
    });

    it('accepts local-domain email addresses', async () => {
      const res = await client()
        .post('/auth/admin-sign-up')
        .send({ ...baseSignUp, email: 'admin@local' });

      expect(res.status).toBe(201);
    });

    it('blocks sign-up when initial setup is unavailable', async () => {
      ctx.requireSetupAvailable.mockRejectedValue(new BadRequestException('Admin setup is not available'));

      const res = await client().post('/auth/admin-sign-up').send(baseSignUp);

      expect(res.status).toBe(400);
      expect(res.body).toEqual(errorDto.badRequest('Admin setup is not available'));
      expect(authService.adminSignUp).not.toHaveBeenCalled();
    });
  });

  describe('POST /auth/login', () => {
    it.each([
      {
        label: 'missing email and password',
        payload: { name: 'admin' },
        expected: [
          { path: ['email'], message: 'Invalid input: expected string, received undefined' },
          { path: ['password'], message: 'Invalid input: expected string, received undefined' },
        ],
      },
      {
        label: 'null email',
        payload: { name: 'admin', email: null, password: 'password' },
        expected: [{ path: ['email'], message: 'Invalid input: expected string, received null' }],
      },
      {
        label: 'null password',
        payload: { name: 'admin', email: 'admin@example.com', password: null },
        expected: [{ path: ['password'], message: 'Invalid input: expected string, received null' }],
      },
      {
        label: 'non-string array email',
        payload: { name: 'admin', email: [], password: 'password' },
        expected: [{ path: ['email'], message: 'Invalid input: expected string, received array' }],
      },
    ])('rejects login payload with $label', async ({ payload, expected }) => {
      authService.login.mockResolvedValue({ accessToken: 'access-token' } as LoginResponseDto);

      const res = await client().post('/auth/login').send(payload);

      expect(res.status).toBe(400);
      expect(res.body).toEqual(errorDto.validationError(expected));
    });

    it('lowercases email before forwarding credentials to AuthService', async () => {
      authService.login.mockResolvedValue({ accessToken: 'access-token' } as LoginResponseDto);

      const res = await client()
        .post('/auth/login')
        .send({ name: 'admin', email: 'aDmIn@FrAmElEaF.ApP', password: 'password' });

      expect(res.status).toBe(201);
      expect(authService.login).toHaveBeenCalledWith(
        expect.objectContaining({ email: 'admin@frameleaf.app' }),
        expect.anything(),
        undefined,
      );
    });

    it('accepts local-domain email addresses during login', async () => {
      authService.login.mockResolvedValue({ accessToken: 'access-token' } as LoginResponseDto);

      const res = await client()
        .post('/auth/login')
        .send({ name: 'admin', email: 'admin@local', password: 'password' });

      expect(res.status).toBe(201);
      expect(authService.login).toHaveBeenCalledWith(
        expect.objectContaining({ email: 'admin@local' }),
        expect.anything(),
        undefined,
      );
    });

    it('omits session cookies when two-factor verification is pending and forwards frameleaf_2fa_trust', async () => {
      authService.login.mockResolvedValue({
        ...mediumFactory.loginResponse(),
        accessToken: '',
        twoFactorRequired: true,
        twoFactorToken: 'challenge',
      });

      const res = await client()
        .post('/auth/login')
        .set('Cookie', 'frameleaf_2fa_trust=trusted')
        .send({ email: 'admin@local', password: 'password' });

      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ twoFactorRequired: true, twoFactorToken: 'challenge', accessToken: '' });
      expect(res.headers['set-cookie']).toBeUndefined();
      expect(authService.login).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'trusted');
    });

    it('rejects a non-boolean rememberMe flag before calling AuthService', async () => {
      const res = await client()
        .post('/auth/login')
        .send({ email: 'admin@local', password: 'password', rememberMe: 'false' });

      expect(res.status).toBe(400);
      expect(authService.login).not.toHaveBeenCalled();
    });

    it.each([undefined, true, false])('configures cookie lifetime for rememberMe=%s', async (rememberMe) => {
      authService.login.mockResolvedValue(mediumFactory.loginResponse());

      const res = await client().post('/auth/login').send({ email: 'admin@local', password: 'password', rememberMe });

      expect(res.status).toBe(201);
      const cookies = res.headers['set-cookie'] as unknown as string[];
      expect(cookies).toHaveLength(3);
      for (const cookie of cookies) {
        expect(cookie.includes('Max-Age=34560000')).toBe(rememberMe !== false);
        expect(cookie.includes('Expires=')).toBe(rememberMe !== false);
        expect(cookie.includes('HttpOnly')).toBe(!cookie.startsWith('frameleaf_is_authenticated='));
        expect(cookie).toContain('SameSite=Lax');
        expect(cookie).toContain('Path=/');
      }
    });

    it('issues all three frameleaf_* session cookies and Clear-Site-Data header on login', async () => {
      const loginPayload = mediumFactory.loginResponse();
      authService.login.mockResolvedValue(loginPayload);

      const res = await client()
        .post('/auth/login')
        .send({ name: 'admin', email: 'admin@local', password: 'password' });

      expect(res.status).toBe(201);
      expect(res.body).toEqual(loginPayload);

      const cookies = res.headers['set-cookie'] as unknown as string[];
      expect(cookies).toHaveLength(3);
      expect(splitCookieAttributes(cookies[0])).toEqual([
        `frameleaf_access_token=${loginPayload.accessToken}`,
        'Max-Age=34560000',
        'Path=/',
        expect.stringContaining('Expires='),
        'HttpOnly',
        'SameSite=Lax',
      ]);
      expect(splitCookieAttributes(cookies[1])).toEqual([
        'frameleaf_auth_type=password',
        'Max-Age=34560000',
        'Path=/',
        expect.stringContaining('Expires='),
        'HttpOnly',
        'SameSite=Lax',
      ]);
      expect(splitCookieAttributes(cookies[2])).toEqual([
        'frameleaf_is_authenticated=true',
        'Max-Age=34560000',
        'Path=/',
        expect.stringContaining('Expires='),
        'SameSite=Lax',
      ]);
      expect(res.headers['clear-site-data']).toBe('"cache"');
    });
  });

  describe('POST /auth/login/two-factor', () => {
    it('rejects requests missing twoFactorToken', async () => {
      const res = await client().post('/auth/login/two-factor').send({ code: '123456' });

      expect(res.status).toBe(400);
      expect(authService.loginTwoFactor).not.toHaveBeenCalled();
    });

    it('issues session cookies plus 30-day frameleaf_2fa_trust cookie when trustDevice is true', async () => {
      authService.loginTwoFactor.mockResolvedValue({
        response: mediumFactory.loginResponse(),
        rememberMe: true,
        trustToken: 'trust-token',
      });

      const res = await client()
        .post('/auth/login/two-factor')
        .send({ twoFactorToken: 'challenge', code: '123456', trustDevice: true });

      expect(res.status).toBe(200);
      const cookies = res.headers['set-cookie'] as unknown as string[];
      expect(cookies).toHaveLength(4);
      const trustCookie = cookies.find((cookie) => cookie.startsWith('frameleaf_2fa_trust=trust-token'));
      expect(trustCookie).toContain('Max-Age=2592000');
      expect(trustCookie).toContain('HttpOnly');
    });
  });

  describe('POST /auth/logout and cache clearing', () => {
    it('expires frameleaf_access_token and sends Clear-Site-Data on logout', async () => {
      authService.logout.mockResolvedValue({ successful: true, redirectUri: '/auth/login?autoLaunch=0' });

      const res = await client().post('/auth/logout');

      expect(res.status).toBe(200);
      expect(res.headers['set-cookie']).toEqual(
        expect.arrayContaining([expect.stringContaining('frameleaf_access_token=;')]),
      );
      expect(res.headers['clear-site-data']).toBe('"cache"');
    });

    it('omits Clear-Site-Data on token validation requests', async () => {
      const res = await client().post('/auth/validateToken');

      expect(res.headers['clear-site-data']).toBeUndefined();
    });
  });

  describe('POST /auth/pin-code', () => {
    it.each([
      { label: '5-digit PIN', pinCode: '12345' },
      { label: '7-digit PIN', pinCode: '1234567' },
      { label: 'alphanumeric PIN', pinCode: 'A12345' },
    ])('rejects $label', async ({ pinCode }) => {
      const res = await client().post('/auth/pin-code').send({ pinCode });

      expect(res.status).toBe(400);
      expect(res.body).toEqual(
        errorDto.validationError([
          { path: ['pinCode'], message: String.raw`Invalid string: must match pattern /^\d{6}$/` },
        ]),
      );
    });
  });
});
