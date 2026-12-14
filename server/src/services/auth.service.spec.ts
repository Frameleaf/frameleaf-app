import { type LockedKeyFile, generateKeyPair, unwrapKey, wrapKey } from '@frameleaf/locked-crypto';
import { BadRequestException, ConflictException, ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { hash } from 'bcrypt';
import { DateTime } from 'luxon';
import type { IncomingHttpHeaders } from 'node:http';
import type { UserMetadataItem } from 'src/types.js';
import { SALT_ROUNDS } from 'src/constants.js';
import { UserAdmin } from 'src/database.js';
import { AuthDto, SignUpDto } from 'src/dtos/auth.dto.js';
import { AdminAuditAction, AuthCookie, AuthType, Permission, SystemMetadataKey, UserMetadataKey } from 'src/enum.js';
import { ImportedPassword } from 'src/library-import/passwords.js';
import {
  COUNTERS_UNAVAILABLE_RETRY_AFTER,
  OAUTH_GRANT_CEILING,
  OAUTH_GRANT_MEDIA_CEILING,
} from 'src/middleware/rate-limit.guard.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { AuthService, emailVerificationProblem, loginEventDetails } from 'src/services/auth.service.js';
import { lockedKeys } from 'src/utils/locked-key-holder.js';
import { ApiKeyFactory } from 'test/factories/api-key.factory.js';
import { AuthFactory } from 'test/factories/auth.factory.js';
import { OAuthProfileFactory } from 'test/factories/oauth-profile.factory.js';
import { SessionFactory } from 'test/factories/session.factory.js';
import { UserFactory } from 'test/factories/user.factory.js';
import { sharedLinkStub } from 'test/fixtures/shared-link.stub.js';
import { systemConfigStub } from 'test/fixtures/system-config.stub.js';
import { userStub } from 'test/fixtures/user.stub.js';
import { newUuid } from 'test/small.factory.js';
import { ServiceMocks, expectNoSecretsInAccountEvents, newTestService } from 'test/utils.js';

const email = 'test@immich.com';
const loginDetails = {
  isSecure: true,
  clientIp: '127.0.0.1',
  deviceOS: '',
  deviceType: '',
  appVersion: null,
};

const dto = {
  email,
  password: 'password',
};

const home = { ip: '192.168.1.5', via: null };
const PIN_PEPPER = Buffer.alloc(32, 7);

describe(AuthService.name, () => {
  let sut: AuthService;
  let mocks: ServiceMocks;

  beforeEach(() => {
    ({ sut, mocks } = newTestService(AuthService));

    mocks.oauth.authorize.mockResolvedValue({ url: 'http://test', state: 'state', codeVerifier: 'codeVerifier' });
    mocks.oauth.getLogoutEndpoint.mockResolvedValue('http://end-session-endpoint');
    // FL-721: no Locked key file and no PIN unlock unless a test sets them up
    mocks.lockedKey.read.mockResolvedValue(null);
    mocks.lockedKey.exists.mockResolvedValue(false);
    mocks.lockedKey.write.mockResolvedValue();
    mocks.lockedKey.delete.mockResolvedValue();
    mocks.lockedKey.pepper.mockResolvedValue(PIN_PEPPER);
    mocks.session.getPinUnlockedUntil.mockResolvedValue(null);
  });

  afterEach(() => {
    vi.useRealTimers();
    lockedKeys.clear();
  });

  it('should be defined', () => {
    expect(sut).toBeDefined();
  });

  describe('login', () => {
    it('checks the address-scoped wait before looking up an account', async () => {
      const wait = new Error('Wait before trying again');
      mocks.signInSecurity.attempt.mockRejectedValue(wait);
      await expect(sut.login(dto, loginDetails)).rejects.toBe(wait);
      expect(mocks.signInSecurity.attempt).toHaveBeenCalledWith(
        'password',
        dto.email,
        loginDetails,
        expect.any(Function),
      );
      expect(mocks.user.getByEmail).not.toHaveBeenCalled();
    });

    it('counts an actual failure and supplies an owner only for a known account', async () => {
      const user = UserFactory.create({ password: 'hashed-password' });
      const attempt = { getWait: vi.fn(), recordFailure: vi.fn(), clearFailures: vi.fn(), release: vi.fn() };
      mocks.signInSecurity.attempt.mockImplementationOnce(async (_kind, _principal, _details, verify) =>
        verify(attempt),
      );
      mocks.user.getByEmail.mockResolvedValue(user);
      mocks.crypto.compareBcrypt.mockResolvedValue(false);
      await expect(sut.login(dto, loginDetails)).rejects.toBeInstanceOf(UnauthorizedException);
      expect(mocks.signInSecurity.failed).toHaveBeenCalledWith(attempt, user);
    });

    it('signs in with a preserved source password and can replace it with a native password', async () => {
      const password = 'synthetic imported password';
      const user = UserFactory.create({ importClaimPending: false });
      const credential = await ImportedPassword.fromSource(
        {
          operationId: '11111111-1111-4111-8111-111111111111',
          sourceUserId: 'source-owner',
          destinationUserId: user.id,
        },
        'bcrypt',
        await hash(password, 9),
      );
      user.password = credential.forImport();
      const crypto = new CryptoRepository();
      mocks.crypto.compareBcrypt.mockImplementation((value, encoded) => crypto.compareBcrypt(value, encoded));
      mocks.crypto.hashBcrypt.mockImplementation((value, rounds) => crypto.hashBcrypt(value, rounds));
      mocks.user.getByEmail.mockResolvedValue(user);
      mocks.session.create.mockResolvedValue(SessionFactory.create({ userId: user.id }));
      await expect(sut.login({ email: user.email, password }, loginDetails)).resolves.toMatchObject({
        userId: user.id,
      });
      await expect(sut.login({ email: user.email, password: 'wrong password' }, loginDetails)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      expect(mocks.session.create).toHaveBeenCalledTimes(1);
      mocks.user.getForChangePassword.mockResolvedValue({ id: user.id, password: user.password });
      mocks.user.update.mockResolvedValue(user);
      await sut.changePassword(AuthFactory.create(user), { password, newPassword: 'new synthetic password' });
      const changed = mocks.user.update.mock.calls.at(-1)![1].password!;
      expect(changed).toMatch(/^\$2b\$/);
      expect(await crypto.compareBcrypt('new synthetic password', changed)).toBe(true);
    });

    it('signs in with a username when the value has no @ (FL-790)', async () => {
      const user = UserFactory.create({ email: '', username: 'Grandma', password: 'hashed-password' });
      mocks.signInSecurity.attempt.mockImplementationOnce(async (_kind, _principal, _details, verify) =>
        verify({ getWait: vi.fn(), recordFailure: vi.fn(), clearFailures: vi.fn(), release: vi.fn() }),
      );
      mocks.user.getByUsername.mockResolvedValue(user);
      mocks.crypto.compareBcrypt.mockResolvedValue(true);
      mocks.session.create.mockResolvedValue(SessionFactory.create({ userId: user.id }));

      await expect(sut.login({ email: 'Grandma', password: 'password' }, loginDetails)).resolves.toMatchObject({
        userId: user.id,
        userEmail: '',
      });
      expect(mocks.user.getByUsername).toHaveBeenCalledWith('Grandma', { withPassword: true });
      // failures count together whatever case the name is typed in
      expect(mocks.signInSecurity.attempt).toHaveBeenCalledWith(
        'password',
        'grandma',
        expect.anything(),
        expect.anything(),
      );
      expect(mocks.user.getByEmail).not.toHaveBeenCalled();
    });

    it('still signs in with an email address (FL-790)', async () => {
      const user = UserFactory.create({ password: 'hashed-password' });
      mocks.signInSecurity.attempt.mockImplementationOnce(async (_kind, _principal, _details, verify) =>
        verify({ getWait: vi.fn(), recordFailure: vi.fn(), clearFailures: vi.fn(), release: vi.fn() }),
      );
      mocks.user.getByEmail.mockResolvedValue(user);
      mocks.crypto.compareBcrypt.mockResolvedValue(true);
      mocks.session.create.mockResolvedValue(SessionFactory.create({ userId: user.id }));

      await expect(sut.login({ email: user.email, password: 'password' }, loginDetails)).resolves.toMatchObject({
        userId: user.id,
      });
      expect(mocks.user.getByEmail).toHaveBeenCalledWith(user.email, { withPassword: true });
      expect(mocks.user.getByUsername).not.toHaveBeenCalled();
    });

    it('refuses an unknown username like a wrong password (FL-790)', async () => {
      mocks.signInSecurity.attempt.mockImplementationOnce(async (_kind, _principal, _details, verify) =>
        verify({ getWait: vi.fn(), recordFailure: vi.fn(), clearFailures: vi.fn(), release: vi.fn() }),
      );
      mocks.user.getByUsername.mockResolvedValue(void 0);
      mocks.crypto.compareBcrypt.mockResolvedValue(false);

      await expect(sut.login({ email: 'nobody', password: 'password' }, loginDetails)).rejects.toThrow(
        'Incorrect email or password',
      );
      // bcrypt still runs, so an unknown username takes as long as a known one
      expect(mocks.crypto.compareBcrypt).toHaveBeenCalled();
    });

    it('should throw an error if password login is disabled', async () => {
      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.disabled);

      await expect(sut.login(dto, loginDetails)).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('should check the user exists', async () => {
      mocks.user.getByEmail.mockResolvedValue(void 0);

      await expect(sut.login(dto, loginDetails)).rejects.toBeInstanceOf(UnauthorizedException);

      expect(mocks.user.getByEmail).toHaveBeenCalledTimes(1);
    });

    it('should check the user has a password', async () => {
      mocks.user.getByEmail.mockResolvedValue({} as UserAdmin);

      await expect(sut.login(dto, loginDetails)).rejects.toBeInstanceOf(UnauthorizedException);

      expect(mocks.user.getByEmail).toHaveBeenCalledTimes(1);
    });

    it('keeps an imported account inactive even when a password is present', async () => {
      const user = Object.assign(UserFactory.create({ password: 'destination-password-hash' }), {
        importClaimPending: true,
      });
      mocks.user.getByEmail.mockResolvedValue(user);
      mocks.crypto.compareBcrypt.mockResolvedValue(true);
      mocks.session.create.mockResolvedValue(SessionFactory.create());

      await expect(sut.login(dto, loginDetails)).rejects.toBeInstanceOf(UnauthorizedException);
      expect(mocks.crypto.compareBcrypt).toHaveBeenCalledTimes(1);
      expect(mocks.session.create).not.toHaveBeenCalled();
    });

    it('should successfully log the user in', async () => {
      const user = UserFactory.create({ password: 'immich_password' });
      const session = SessionFactory.create();
      mocks.user.getByEmail.mockResolvedValue(user);
      mocks.session.create.mockResolvedValue(session);

      await expect(sut.login(dto, loginDetails)).resolves.toEqual({
        accessToken: 'cmFuZG9tLWJ5dGVz',
        userId: user.id,
        userEmail: user.email,
        name: user.name,
        profileImagePath: user.profileImagePath,
        isAdmin: user.isAdmin,
        isOnboarded: false,
        shouldChangePassword: user.shouldChangePassword,
      });
      expect(mocks.session.create).toHaveBeenCalledWith(
        expect.objectContaining({ userId: user.id }),
        user.password,
        expect.objectContaining({ methods: ['pwd'], level: 'basic', source: 'local', legacy: true }),
      );

      expect(mocks.user.getByEmail).toHaveBeenCalledTimes(1);
      expect(mocks.signInSecurity.succeeded).toHaveBeenCalled();
      expect(mocks.signInSecurity.signedIn).toHaveBeenCalledWith(user, loginDetails);
    });
  });

  describe('password link (FL-538)', () => {
    it('says who a usable link is for, and refuses one that is not', async () => {
      mocks.crypto.hashSha256.mockReturnValue(Buffer.from('digest'));
      mocks.user.getByPasswordLink.mockResolvedValueOnce({
        id: 'u1',
        name: 'Alex',
        email: 'alex@example.test',
        importClaimPending: false,
      });
      await expect(sut.checkPasswordLink({ token: 'token' })).resolves.toEqual({
        name: 'Alex',
        email: 'alex@example.test',
      });
      expect(mocks.crypto.hashSha256).toHaveBeenCalledWith('token');
      expect(mocks.user.getByPasswordLink).toHaveBeenCalledWith(Buffer.from('digest'));

      mocks.user.getByPasswordLink.mockResolvedValueOnce(void 0);
      await expect(sut.checkPasswordLink({ token: 'used' })).rejects.toBeInstanceOf(BadRequestException);
    });

    it('activates an imported owner through the atomic credential cleanup', async () => {
      mocks.crypto.hashSha256.mockReturnValue(Buffer.from('digest'));
      mocks.crypto.hashBcrypt.mockResolvedValue('hashed');
      mocks.user.getByPasswordLink.mockResolvedValue({
        id: 'u1',
        name: 'Alex',
        email: 'alex@example.test',
        importClaimPending: true,
      });
      mocks.user.redeemImportedAccountClaim.mockResolvedValue({ id: 'u1', email: 'alex@example.test' });
      await sut.redeemPasswordLink({ token: 'token', newPassword: 'a-long-password' });
      expect(mocks.user.redeemImportedAccountClaim).toHaveBeenCalledWith(Buffer.from('digest'), 'hashed');
      expect(mocks.user.redeemPasswordLink).not.toHaveBeenCalled();
      expect(mocks.event.emit).toHaveBeenCalledWith('AuthChangePassword', { userId: 'u1', invalidateSessions: true });
    });

    it('sets the chosen password once and signs every session out', async () => {
      mocks.crypto.hashSha256.mockReturnValue(Buffer.from('digest'));
      mocks.crypto.hashBcrypt.mockResolvedValue('hashed');
      mocks.user.getByPasswordLink.mockResolvedValue({
        id: 'u1',
        name: 'Alex',
        email: 'alex@example.test',
        importClaimPending: false,
      });
      mocks.user.redeemPasswordLink.mockResolvedValueOnce({ id: 'u1', email: 'alex@example.test' });

      await sut.redeemPasswordLink({ token: 'token', newPassword: 'a-long-password' });

      expect(mocks.user.redeemPasswordLink).toHaveBeenCalledWith(Buffer.from('digest'), 'hashed');
      expect(mocks.event.emit).toHaveBeenCalledWith('AuthChangePassword', { userId: 'u1', invalidateSessions: true });
      // FL-808: the account's own log shows it, never the token or password
      expect(mocks.accountEvent.create).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'u1', action: 'password-changed', subject: 'Alex', detail: 'link' }),
      );
      expectNoSecretsInAccountEvents(mocks.accountEvent.create, ['token', 'a-long-password', 'hashed']);

      // a link used in between (a race) is refused
      mocks.user.redeemPasswordLink.mockResolvedValueOnce(void 0);
      await expect(sut.redeemPasswordLink({ token: 'token', newPassword: 'a-long-password' })).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });
  });

  describe('changePassword', () => {
    it('should change the password', async () => {
      const user = UserFactory.create();
      const auth = AuthFactory.create(user);
      const dto = { password: 'old-password', newPassword: 'new-password' };

      mocks.user.getForChangePassword.mockResolvedValue({ id: user.id, password: 'hash-password' });
      mocks.user.update.mockResolvedValue(user);

      await sut.changePassword(auth, dto);

      expect(mocks.user.getForChangePassword).toHaveBeenCalledWith(user.id);
      expect(mocks.crypto.compareBcrypt).toHaveBeenCalledWith('old-password', 'hash-password');
      expect(mocks.event.emit).toHaveBeenCalledWith('AuthChangePassword', {
        userId: user.id,
        currentSessionId: auth.session?.id,
        invalidateSessions: undefined,
      });
    });

    it('should clear shouldChangePassword', async () => {
      const user = UserFactory.create();
      const auth = AuthFactory.create(user);
      const dto = { password: 'old-password', newPassword: 'new-password' };

      mocks.user.getForChangePassword.mockResolvedValue({ id: user.id, password: 'hash-password' });
      mocks.user.update.mockResolvedValue(user);

      await sut.changePassword(auth, dto);

      expect(mocks.user.update).toHaveBeenCalledWith(user.id, {
        password: 'new-password (hashed)',
        shouldChangePassword: false,
      });
    });

    it('should throw when password does not match existing password', async () => {
      const user = UserFactory.create();
      const auth = AuthFactory.create(user);
      const dto = { password: 'old-password', newPassword: 'new-password' };

      mocks.crypto.compareBcrypt.mockResolvedValue(false);

      mocks.user.getForChangePassword.mockResolvedValue({ id: user.id, password: 'hash-password' });

      await expect(sut.changePassword(auth, dto)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('should throw when user does not have a password', async () => {
      const user = UserFactory.create();
      const auth = AuthFactory.create(user);
      const dto = { password: 'old-password', newPassword: 'new-password' };

      mocks.user.getForChangePassword.mockResolvedValue({ id: user.id, password: '' });

      await expect(sut.changePassword(auth, dto)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('does not set an initial local password through an API key', async () => {
      const user = UserFactory.create({ isAdmin: true });
      const auth = AuthFactory.from(user).apiKey().build();
      mocks.user.getForChangePassword.mockResolvedValue({ id: user.id, password: null });
      await expect(sut.changePassword(auth, { password: '', newPassword: 'new-password' })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(mocks.crypto.hashBcrypt).not.toHaveBeenCalled();
    });

    it('sets the initial password once from a freshly verified linked-owner session', async () => {
      const user = UserFactory.create({ isAdmin: true });
      const auth = AuthFactory.from(user).session().build();
      const owner = 'owner-subject';
      mocks.user.getForChangePassword.mockResolvedValue({ id: user.id, password: null });
      mocks.frameleafAccount.getSession.mockResolvedValue({
        sessionId: auth.session!.id,
        userId: user.id,
        sub: owner,
        createdAt: new Date(),
        sid: null,
        authTime: null,
        handoffCodeHash: null,
        handoffExpiresAt: null,
      });
      const cloudUrl = 'https://cloud.example.test';
      const env = mocks.config.getEnv();
      mocks.config.getEnv.mockReturnValue({ ...env, frameleafCloud: { ...env.frameleafCloud, url: cloudUrl } });
      mocks.systemMetadata.get.mockResolvedValue({
        status: 'linked',
        cloudUrl,
        instanceId: 'linked-server',
        accountId: owner,
      });
      mocks.user.setInitialLocalPassword.mockResolvedValue(user);
      await expect(sut.changePassword(auth, { password: '', newPassword: 'new-password' })).resolves.toMatchObject({
        id: user.id,
      });
      expect(mocks.crypto.compareBcrypt).not.toHaveBeenCalled();
    });

    it('should change the password and logout other sessions', async () => {
      const user = UserFactory.create();
      const auth = AuthFactory.create(user);
      const dto = { password: 'old-password', newPassword: 'new-password', invalidateSessions: true };

      mocks.user.getForChangePassword.mockResolvedValue({ id: user.id, password: 'hash-password' });
      mocks.user.update.mockResolvedValue(user);

      await sut.changePassword(auth, dto);

      expect(mocks.user.getForChangePassword).toHaveBeenCalledWith(user.id);
      expect(mocks.crypto.compareBcrypt).toHaveBeenCalledWith('old-password', 'hash-password');
      expect(mocks.event.emit).toHaveBeenCalledWith('AuthChangePassword', {
        userId: user.id,
        invalidateSessions: true,
        currentSessionId: auth.session?.id,
      });
    });
  });

  describe('logout', () => {
    it('should return the end session endpoint', async () => {
      const auth = AuthFactory.create();

      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.enabled);

      await expect(sut.logout(auth, AuthType.OAuth)).resolves.toEqual({
        successful: true,
        redirectUri: 'http://end-session-endpoint/',
      });
    });

    it('should include the id token hint for OAuth sessions', async () => {
      const auth = AuthFactory.from().session().build();

      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.enabled);
      mocks.session.get.mockResolvedValue({
        id: auth.session!.id,
        expiresAt: null,
        oauthBearerToken: 'id-token',
        pinExpiresAt: null,
      });
      mocks.session.delete.mockResolvedValue();

      await expect(sut.logout(auth, AuthType.OAuth)).resolves.toEqual({
        successful: true,
        redirectUri: 'http://end-session-endpoint/?id_token_hint=id-token',
      });
    });

    it('should return the custom end session endpoint if provided', async () => {
      const auth = AuthFactory.create();

      mocks.systemMetadata.get.mockResolvedValue({
        oauth: { enabled: true, endSessionEndpoint: 'http://custom-logout-url' },
      });

      await expect(sut.logout(auth, AuthType.OAuth)).resolves.toEqual({
        successful: true,
        redirectUri: 'http://custom-logout-url/',
      });
    });

    it('should return the auto-discovered end session endpoint if custom endpoint is not provided', async () => {
      const auth = AuthFactory.create();

      mocks.systemMetadata.get.mockResolvedValue({
        oauth: { enabled: true, endSessionEndpoint: '' },
      });

      await expect(sut.logout(auth, AuthType.OAuth)).resolves.toEqual({
        successful: true,
        redirectUri: 'http://end-session-endpoint/',
      });
    });

    it('should return the default redirect', async () => {
      const auth = AuthFactory.create();

      await expect(sut.logout(auth, AuthType.Password)).resolves.toEqual({
        successful: true,
        redirectUri: '/auth/login?autoLaunch=0',
      });
    });

    it('should delete the access token', async () => {
      const auth = { user: { id: '123' }, session: { id: 'token123' } } as AuthDto;
      mocks.session.get.mockResolvedValue({
        id: auth.session!.id,
        expiresAt: null,
        oauthBearerToken: null,
        pinExpiresAt: null,
      });
      mocks.session.delete.mockResolvedValue();

      await expect(sut.logout(auth, AuthType.Password)).resolves.toEqual({
        successful: true,
        redirectUri: '/auth/login?autoLaunch=0',
      });

      expect(mocks.session.delete).toHaveBeenCalledWith('token123');
      expect(mocks.event.emit).toHaveBeenCalledWith('SessionDelete', { sessionId: 'token123' });
    });

    describe('for a Sign in with Frameleaf session (FL-177)', () => {
      const auth = { user: { id: '123' }, session: { id: 'fl-session' } } as AuthDto;

      beforeEach(() => {
        mocks.config.getEnv.mockReturnValue({
          ...mocks.config.getEnv(),
          frameleafCloud: { ...mocks.config.getEnv().frameleafCloud, url: 'https://api.frameleaf.cloud' },
        });
        mocks.systemMetadata.get.mockImplementation((key) =>
          Promise.resolve(
            (key === SystemMetadataKey.FrameleafCloudLink
              ? {
                  status: 'linked',
                  cloudUrl: 'https://api.frameleaf.cloud',
                  instanceId: 'instance-1',
                  oidc: {
                    issuer: 'https://id.frameleaf.cloud',
                    clientId: 'instance-1',
                    scope: 'openid email profile',
                    roleClaim: 'frameleaf_role',
                    storageLabelClaim: '',
                  },
                }
              : null) as never,
          ),
        );
        mocks.database.withLock.mockImplementation((_lock, callback) => callback() as never);
        mocks.instanceIdentity.loadOrCreate.mockResolvedValue({ instanceId: 'instance-1', kid: 'kid-1' } as never);
        mocks.session.get.mockResolvedValue({
          id: 'fl-session',
          expiresAt: null,
          oauthBearerToken: 'id-token-1',
          pinExpiresAt: null,
        });
        mocks.session.delete.mockResolvedValue();
        mocks.frameleafAccount.getSession.mockResolvedValue({ sessionId: 'fl-session', sub: 'fl-sub' } as never);
      });

      it('ends the Frameleaf session through the issuer’s end_session_endpoint', async () => {
        mocks.oauth.getLogoutEndpoint.mockResolvedValue('https://id.frameleaf.cloud/session/end');

        const result = await sut.logout(auth, AuthType.Password);

        const url = new URL(result.redirectUri);
        expect(`${url.origin}${url.pathname}`).toBe('https://id.frameleaf.cloud/session/end');
        expect(url.searchParams.get('client_id')).toBe('instance-1');
        expect(url.searchParams.get('id_token_hint')).toBe('id-token-1');
        expect(mocks.oauth.getLogoutEndpoint).toHaveBeenCalledWith(
          expect.objectContaining({ clientId: 'instance-1', issuerUrl: 'https://id.frameleaf.cloud' }),
        );
        expect(mocks.session.delete).toHaveBeenCalledWith('fl-session');
      });

      it('never sends anyone to an end-session endpoint outside the configured cloud', async () => {
        mocks.oauth.getLogoutEndpoint.mockResolvedValue('https://id.elsewhere.test/session/end');

        await expect(sut.logout(auth, AuthType.Password)).resolves.toEqual({
          successful: true,
          redirectUri: '/auth/login?autoLaunch=0',
        });
      });

      it('signs out locally when the issuer cannot be reached', async () => {
        mocks.oauth.getLogoutEndpoint.mockRejectedValue(new Error('unreachable'));

        await expect(sut.logout(auth, AuthType.Password)).resolves.toEqual({
          successful: true,
          redirectUri: '/auth/login?autoLaunch=0',
        });
        expect(mocks.session.delete).toHaveBeenCalledWith('fl-session');
      });

      it('leaves a session Sign in with Frameleaf did not create to the usual sign-out', async () => {
        mocks.frameleafAccount.getSession.mockResolvedValue(undefined);

        await expect(sut.logout(auth, AuthType.Password)).resolves.toEqual({
          successful: true,
          redirectUri: '/auth/login?autoLaunch=0',
        });
        expect(mocks.oauth.getLogoutEndpoint).not.toHaveBeenCalled();
      });
    });

    it('should return the default redirect if auth type is OAUTH but oauth is not enabled', async () => {
      const auth = { user: { id: '123' } } as AuthDto;

      await expect(sut.logout(auth, AuthType.OAuth)).resolves.toEqual({
        successful: true,
        redirectUri: '/auth/login?autoLaunch=0',
      });
    });
  });

  describe('backchannelLogout', () => {
    const dto = { logout_token: 'fake-jwt-token' };

    describe('for Sign in with Frameleaf (FL-158)', () => {
      const token = (aud: string) =>
        ['e30', Buffer.from(JSON.stringify({ aud })).toString('base64url'), 'sig'].join('.');

      beforeEach(() => {
        mocks.config.getEnv.mockReturnValue({
          ...mocks.config.getEnv(),
          frameleafCloud: { ...mocks.config.getEnv().frameleafCloud, url: 'https://cloud.test' },
        });
        mocks.systemMetadata.get.mockImplementation((key) =>
          Promise.resolve(
            (key === SystemMetadataKey.FrameleafCloudLink
              ? {
                  status: 'linked',
                  cloudUrl: 'https://cloud.test',
                  instanceId: 'instance-1',
                  oidc: {
                    issuer: 'https://id.cloud.test',
                    clientId: 'instance-1',
                    scope: 'openid',
                    roleClaim: 'frameleaf_role',
                    storageLabelClaim: '',
                  },
                }
              : null) as never,
          ),
        );
        // FL-177: the client authenticates with this server's key only
        mocks.database.withLock.mockImplementation((_lock, callback) => callback() as never);
        mocks.instanceIdentity.loadOrCreate.mockResolvedValue({ instanceId: 'instance-1', kid: 'kid-1' } as never);
      });

      it('ends only the sessions of the named Frameleaf session, verified against the Frameleaf client', async () => {
        mocks.oauth.validateLogoutToken.mockResolvedValue({ sid: 'fl-sid', sub: 'fl-sub' });
        mocks.session.delete.mockResolvedValue();
        mocks.frameleafAccount.findSessions.mockResolvedValue([
          { sessionId: 'session-1' },
          { sessionId: 'session-2' },
        ] as never);

        await sut.backchannelLogout({ logout_token: token('instance-1') });

        expect(mocks.oauth.validateLogoutToken).toHaveBeenCalledWith(
          expect.objectContaining({ clientId: 'instance-1', issuerUrl: 'https://id.cloud.test' }),
          expect.any(String),
        );
        // the account is named too, but other sign-ins of it (other devices) stay signed in
        expect(mocks.frameleafAccount.findSessions).toHaveBeenCalledWith({ sid: 'fl-sid' });
        expect(mocks.frameleafAccount.revokeSignIns).toHaveBeenCalledWith({ sid: 'fl-sid' }, expect.any(Date));
        expect(mocks.session.delete).toHaveBeenCalledWith('session-1');
        expect(mocks.session.delete).toHaveBeenCalledWith('session-2');
        expect(mocks.event.emit).toHaveBeenCalledWith('SessionDelete', { sessionId: 'session-2' });
        expect(mocks.frameleafAccount.deleteSessions).toHaveBeenCalledWith(['session-1', 'session-2']);
        expect(mocks.session.invalidateOAuth).not.toHaveBeenCalled();
        // FL-235: ending a person's access never removes their own account or library
        expect(mocks.user.delete).not.toHaveBeenCalled();
        expect(mocks.user.update).not.toHaveBeenCalled();
      });

      it('refuses, for a while, exchange tokens minted before the logout (FL-230)', async () => {
        mocks.oauth.validateLogoutToken.mockResolvedValue({ sub: 'fl-sub' });
        mocks.frameleafAccount.findSessions.mockResolvedValue([]);

        await sut.backchannelLogout({ logout_token: token('instance-1') });

        // no sid: every sign-in of the account ends
        expect(mocks.frameleafAccount.revokeSignIns).toHaveBeenCalledWith({ sub: 'fl-sub' }, expect.any(Date));
        expect(mocks.frameleafAccount.findSessions).toHaveBeenCalledWith({ sub: 'fl-sub' });
        const [, until] = mocks.frameleafAccount.revokeSignIns.mock.calls[0];
        // as long as an exchange token minted before now could still be accepted, and as long as a pending
        // step-up (verification_required, 10 minutes) could still be completed
        expect(until.getTime()).toBeGreaterThanOrEqual(Date.now() + 10 * 60 * 1000);
        expect(until.getTime()).toBeLessThanOrEqual(Date.now() + 11 * 60 * 1000);
      });

      it('records the revocation before it looks for sessions, and fails when it cannot (FL-230)', async () => {
        mocks.oauth.validateLogoutToken.mockResolvedValue({ sid: 'fl-sid', sub: 'fl-sub' });
        mocks.frameleafAccount.findSessions.mockResolvedValue([]);

        await sut.backchannelLogout({ logout_token: token('instance-1') });
        expect(mocks.frameleafAccount.revokeSignIns.mock.invocationCallOrder[0]).toBeLessThan(
          mocks.frameleafAccount.findSessions.mock.invocationCallOrder[0],
        );

        // Frameleaf Cloud retries a logout that failed; a silent success would leave tokens usable
        mocks.frameleafAccount.revokeSignIns.mockRejectedValueOnce(new Error('database unavailable'));
        mocks.frameleafAccount.findSessions.mockResolvedValue([{ sessionId: 'session-3' }] as never);
        mocks.session.delete.mockResolvedValue();
        await expect(sut.backchannelLogout({ logout_token: token('instance-1') })).rejects.toThrow(
          'database unavailable',
        );
        // the sessions still end
        expect(mocks.session.delete).toHaveBeenCalledWith('session-3');
      });

      it('leaves a token for another audience to the administrator’s own provider', async () => {
        await expect(sut.backchannelLogout({ logout_token: token('someone-else') })).rejects.toThrow(
          'Received backchannel logout request but OAuth is not enabled',
        );
        expect(mocks.frameleafAccount.findSessions).not.toHaveBeenCalled();
      });
    });

    it('should throw a Bad Request Exception if OAuth is not enabled', async () => {
      await expect(sut.backchannelLogout(dto)).rejects.toBeInstanceOf(BadRequestException);
      await expect(sut.backchannelLogout(dto)).rejects.toThrow(
        'Received backchannel logout request but OAuth is not enabled',
      );
    });

    it('should throw a Bad Request Exception if the logout token validation fails', async () => {
      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.oauthEnabled);
      mocks.oauth.validateLogoutToken.mockRejectedValue(new Error('Token validation failed'));

      await expect(sut.backchannelLogout(dto)).rejects.toBeInstanceOf(BadRequestException);
      await expect(sut.backchannelLogout(dto)).rejects.toThrow('Error backchannel logout: token validation failed');
    });

    it('should throw a Bad Request Exception if there are no claims in the logout token', async () => {
      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.oauthEnabled);
      mocks.oauth.validateLogoutToken.mockResolvedValue(null);

      await expect(sut.backchannelLogout(dto)).rejects.toBeInstanceOf(BadRequestException);
      await expect(sut.backchannelLogout(dto)).rejects.toThrow('Invalid logout token: no claims found');
    });

    it('should throw a Bad Request Exception if there is neither the sub nor the sid claim', async () => {
      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.oauthEnabled);
      mocks.oauth.validateLogoutToken.mockResolvedValue({ sub: '', sid: '' });

      await expect(sut.backchannelLogout(dto)).rejects.toBeInstanceOf(BadRequestException);
      await expect(sut.backchannelLogout(dto)).rejects.toThrow(
        'Invalid logout token: it must contain either a sub or a sid claim',
      );
    });

    it('should invalidate the OAuth session(s) if the logout token is valid', async () => {
      const claims = { sub: 'fake-sub', sid: 'fake-sid' };
      const deletedSessionIds: string[] = ['fake-session-1', 'fake-session-2'];

      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.oauthEnabled);
      mocks.oauth.validateLogoutToken.mockResolvedValue(claims);
      mocks.session.invalidateOAuth.mockResolvedValue(deletedSessionIds);
      mocks.event.emit.mockResolvedValue(void 0);
      mocks.event.emit.mockResolvedValue(void 0);

      await sut.backchannelLogout(dto);

      expect(mocks.session.invalidateOAuth).toHaveBeenCalledWith({
        oauthSid: claims.sid,
        oauthId: claims.sub,
      });

      expect(mocks.event.emit).toHaveBeenCalledWith('SessionDelete', { sessionId: 'fake-session-1' });
      expect(mocks.event.emit).toHaveBeenCalledWith('SessionDelete', { sessionId: 'fake-session-2' });
    });
  });

  describe('adminSignUp', () => {
    const dto: SignUpDto = { email: 'test@immich.com', password: 'password', name: 'immich admin' };

    it('should sign up the admin', async () => {
      mocks.user.create.mockResolvedValue({
        ...userStub.admin,
        ...dto,
        id: 'admin',
        name: 'immich admin',
        createdAt: new Date('2021-01-01'),
        metadata: [] as UserMetadataItem[],
      } as UserAdmin);

      mocks.database.withLock.mockImplementation((_lock, callback) => callback() as never);

      await expect(sut.adminSignUp(dto, home)).resolves.toMatchObject({
        avatarColor: expect.any(String),
        id: 'admin',
        createdAt: new Date('2021-01-01'),
        email: 'test@immich.com',
        name: 'immich admin',
      });

      // The administrator chose the password, so it is not one to change at first sign-in.
      expect(mocks.user.create).toHaveBeenCalledWith(
        expect.objectContaining({ isAdmin: true, shouldChangePassword: false }),
      );
      expect(mocks.adminAudit.create).toHaveBeenCalledWith([
        expect.objectContaining({ action: AdminAuditAction.AccountCreated, detail: 'server-claimed:web' }),
      ]);
    });

    describe('home network gate (FL-292)', () => {
      beforeEach(() => {
        mocks.database.withLock.mockImplementation((_lock, callback) => callback() as never);
      });

      it('refuses the first-run sign-up from outside the home network', async () => {
        for (const client of [
          { ip: '203.0.113.9', via: null },
          { ip: '192.168.1.5', via: 'relay' as const },
          { ip: '192.168.1.5', via: 'wan' as const },
        ]) {
          await expect(sut.adminSignUp(dto, client)).rejects.toMatchObject({
            response: expect.objectContaining({ code: 'setup_lan_only' }),
          });
        }
        expect(mocks.user.create).not.toHaveBeenCalled();
      });

      it('refuses once an administrator exists', async () => {
        mocks.user.getAdmin.mockResolvedValue(userStub.admin as never);
        await expect(sut.adminSignUp(dto, home)).rejects.toMatchObject({
          response: expect.objectContaining({ code: 'setup_complete' }),
        });
      });
    });
  });

  describe('validate - socket connections', () => {
    it('should throw when token is not provided', async () => {
      await expect(
        sut.authenticate({
          headers: {},
          queryParams: {},
          metadata: { adminRoute: false, sharedLinkRoute: false, uri: 'test' },
        }),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('should validate using authorization header', async () => {
      const session = SessionFactory.create();
      const sessionWithToken = {
        id: session.id,
        updatedAt: session.updatedAt,
        user: UserFactory.create(),
        pinExpiresAt: null,
        appVersion: null,
        oauthSid: null,
      };

      mocks.session.getByToken.mockResolvedValue(sessionWithToken);

      await expect(
        sut.authenticate({
          headers: { authorization: 'Bearer auth_token' },
          queryParams: {},
          metadata: { adminRoute: false, sharedLinkRoute: false, uri: 'test' },
        }),
      ).resolves.toEqual({
        user: sessionWithToken.user,
        session: {
          id: session.id,
          hasElevatedPermission: false,
        },
      });
    });
  });

  describe('protected shared-link requests', () => {
    const link = { ...sharedLinkStub.valid, password: 'password-hash' };
    const authenticate = (cookie?: string, sharedLinkPassword?: false) =>
      sut.authenticate({
        headers: { 'x-immich-share-key': 'key', ...(cookie && { cookie }) },
        queryParams: {},
        metadata: {
          adminRoute: false,
          sharedLinkRoute: true,
          sharedLinkPassword,
          permission: Permission.AssetRead,
          uri: '/assets/known-id',
        },
      });

    beforeEach(() => {
      mocks.sharedLink.getByKey.mockResolvedValue(link);
      mocks.crypto.serverKeyedHash.mockResolvedValue('current-unlock-token');
    });

    it.each([undefined, '', 'wrong-token', 'previous-password-token'])(
      'refuses an absent or invalid unlock cookie: %s',
      async (token) => {
        await expect(
          authenticate(token === undefined ? undefined : `${AuthCookie.SharedLinkToken}=${token}`),
        ).rejects.toThrow('Password required');
      },
    );

    it('allows a current unlock token among cookies for other links', async () => {
      await expect(
        authenticate(`${AuthCookie.SharedLinkToken}=other-link-token,current-unlock-token`),
      ).resolves.toMatchObject({ sharedLink: { id: link.id } });
    });

    it('checks the current password when a previously unlocked link changes', async () => {
      await expect(authenticate(`${AuthCookie.SharedLinkToken}=current-unlock-token`)).resolves.toBeDefined();
      mocks.crypto.serverKeyedHash.mockResolvedValue('changed-password-token');
      await expect(authenticate(`${AuthCookie.SharedLinkToken}=current-unlock-token`)).rejects.toThrow(
        'Password required',
      );
    });

    it('also refuses protected links authenticated by slug', async () => {
      mocks.sharedLink.getBySlug.mockResolvedValue(link);
      await expect(
        sut.authenticate({
          headers: {},
          queryParams: { slug: 'private-link' },
          metadata: { adminRoute: false, sharedLinkRoute: true, uri: '/assets/known-id' },
        }),
      ).rejects.toThrow('Password required');
    });

    it('lets the explicit password challenge exemption reach the landing and login handlers', async () => {
      await expect(authenticate(undefined, false)).resolves.toMatchObject({ sharedLink: { id: link.id } });
    });
  });

  describe('validate - shared key', () => {
    it('should not accept a non-existent key', async () => {
      mocks.sharedLink.getByKey.mockResolvedValue(void 0);

      await expect(
        sut.authenticate({
          headers: { 'x-immich-share-key': 'key' },
          queryParams: {},
          metadata: { adminRoute: false, sharedLinkRoute: true, uri: 'test' },
        }),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('should not accept an expired key', async () => {
      mocks.sharedLink.getByKey.mockResolvedValue(sharedLinkStub.expired as any);

      await expect(
        sut.authenticate({
          headers: { 'x-immich-share-key': 'key' },
          queryParams: {},
          metadata: { adminRoute: false, sharedLinkRoute: true, uri: 'test' },
        }),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('says an expired key expired, with the same message and nothing about the link', async () => {
      mocks.sharedLink.getByKey.mockResolvedValue(sharedLinkStub.expired as any);

      const error = await sut
        .authenticate({
          headers: { 'x-immich-share-key': 'key' },
          queryParams: {},
          metadata: { adminRoute: false, sharedLinkRoute: true, uri: 'test' },
        })
        .catch((error_: UnauthorizedException) => error_);

      expect(error).toBeInstanceOf(UnauthorizedException);
      expect((error as UnauthorizedException).getResponse()).toEqual({
        message: 'Invalid share key',
        error: 'Unauthorized',
        statusCode: 401,
        reason: 'expired',
      });
    });

    it('does not say a link of a removed account expired', async () => {
      mocks.sharedLink.getByKey.mockResolvedValue({ ...sharedLinkStub.expired, user: null } as any);

      const error = await sut
        .authenticate({
          headers: { 'x-immich-share-key': 'key' },
          queryParams: {},
          metadata: { adminRoute: false, sharedLinkRoute: true, uri: 'test' },
        })
        .catch((error_: UnauthorizedException) => error_);

      expect((error as UnauthorizedException).getResponse()).not.toHaveProperty('reason');
    });

    it('gives an unknown key no reason', async () => {
      mocks.sharedLink.getByKey.mockResolvedValue(void 0);

      const error = await sut
        .authenticate({
          headers: { 'x-immich-share-key': 'key' },
          queryParams: {},
          metadata: { adminRoute: false, sharedLinkRoute: true, uri: 'test' },
        })
        .catch((error_: UnauthorizedException) => error_);

      expect((error as UnauthorizedException).getResponse()).not.toHaveProperty('reason');
    });

    it('should not accept a key on a non-shared route', async () => {
      mocks.sharedLink.getByKey.mockResolvedValue(sharedLinkStub.valid as any);

      await expect(
        sut.authenticate({
          headers: { 'x-immich-share-key': 'key' },
          queryParams: {},
          metadata: { adminRoute: false, sharedLinkRoute: false, uri: 'test' },
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('should not accept a key without a user', async () => {
      mocks.sharedLink.getByKey.mockResolvedValue({ ...sharedLinkStub.valid, user: null } as any);

      await expect(
        sut.authenticate({
          headers: { 'x-immich-share-key': 'key' },
          queryParams: {},
          metadata: { adminRoute: false, sharedLinkRoute: true, uri: 'test' },
        }),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('should accept a base64url key', async () => {
      const user = UserFactory.create();
      const sharedLink = { ...sharedLinkStub.valid, user } as any;

      mocks.sharedLink.getByKey.mockResolvedValue(sharedLink);
      mocks.user.get.mockResolvedValue(user);

      const buffer = sharedLink.key;
      const key = buffer.toString('base64url');

      await expect(
        sut.authenticate({
          headers: { 'x-immich-share-key': key },
          queryParams: {},
          metadata: { adminRoute: false, sharedLinkRoute: true, uri: 'test' },
        }),
      ).resolves.toEqual({ user, sharedLink });

      expect(mocks.sharedLink.getByKey).toHaveBeenCalledWith(buffer);
    });

    it('should accept a hex key', async () => {
      const user = UserFactory.create();
      const sharedLink = { ...sharedLinkStub.valid, user } as any;

      mocks.sharedLink.getByKey.mockResolvedValue(sharedLink);
      mocks.user.get.mockResolvedValue(user);

      const buffer = sharedLink.key;
      const key = buffer.toString('hex');

      await expect(
        sut.authenticate({
          headers: { 'x-immich-share-key': key },
          queryParams: {},
          metadata: { adminRoute: false, sharedLinkRoute: true, uri: 'test' },
        }),
      ).resolves.toEqual({ user, sharedLink });

      expect(mocks.sharedLink.getByKey).toHaveBeenCalledWith(buffer);
    });
  });

  describe('validate - shared link slug', () => {
    it('should not accept a non-existent slug', async () => {
      mocks.sharedLink.getBySlug.mockResolvedValue(void 0);

      await expect(
        sut.authenticate({
          headers: { 'x-immich-share-slug': 'slug' },
          queryParams: {},
          metadata: { adminRoute: false, sharedLinkRoute: true, uri: 'test' },
        }),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('should accept a valid slug', async () => {
      const user = UserFactory.create();
      const sharedLink = { ...sharedLinkStub.valid, slug: 'slug-123', user } as any;

      mocks.sharedLink.getBySlug.mockResolvedValue(sharedLink);
      mocks.user.get.mockResolvedValue(user);

      await expect(
        sut.authenticate({
          headers: { 'x-immich-share-slug': 'slug-123' },
          queryParams: {},
          metadata: { adminRoute: false, sharedLinkRoute: true, uri: 'test' },
        }),
      ).resolves.toEqual({ user, sharedLink });

      expect(mocks.sharedLink.getBySlug).toHaveBeenCalledWith('slug-123');
    });
  });

  describe('validate - user token', () => {
    it('should throw if no token is found', async () => {
      mocks.session.getByToken.mockResolvedValue(void 0);

      await expect(
        sut.authenticate({
          headers: { 'x-immich-user-token': 'auth_token' },
          queryParams: {},
          metadata: { adminRoute: false, sharedLinkRoute: false, uri: 'test' },
        }),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('refuses a page of another origin that relies on the cookie, but not one that sends the session itself', async () => {
      const session = SessionFactory.create();
      mocks.session.getByToken.mockResolvedValue({
        id: session.id,
        updatedAt: session.updatedAt,
        user: UserFactory.create(),
        pinExpiresAt: null,
        appVersion: null,
      });
      const from = (headers: IncomingHttpHeaders) =>
        sut.authenticate({
          headers: { host: '192.168.1.10:2283', ...headers },
          queryParams: {},
          metadata: { adminRoute: false, sharedLinkRoute: false, uri: 'test' },
        });
      const cookie = 'immich_access_token=auth_token';

      await expect(from({ cookie, origin: 'http://192.168.1.10:9000' })).rejects.toBeInstanceOf(ForbiddenException);
      expect(mocks.session.getByToken).not.toHaveBeenCalled();

      await expect(from({ cookie, origin: 'http://192.168.1.10:2283' })).resolves.toBeDefined();
      await expect(
        from({ cookie, authorization: 'Bearer auth_token', origin: 'http://192.168.1.10:9000' }),
      ).resolves.toBeDefined();
    });

    it('should return an auth dto', async () => {
      const session = SessionFactory.create();
      const sessionWithToken = {
        id: session.id,
        updatedAt: session.updatedAt,
        user: UserFactory.create(),
        pinExpiresAt: null,
        appVersion: null,
        oauthSid: null,
      };

      mocks.session.getByToken.mockResolvedValue(sessionWithToken);

      await expect(
        sut.authenticate({
          headers: { cookie: 'immich_access_token=auth_token' },
          queryParams: {},
          metadata: { adminRoute: false, sharedLinkRoute: false, uri: 'test' },
        }),
      ).resolves.toEqual({
        user: sessionWithToken.user,
        session: {
          id: session.id,
          hasElevatedPermission: false,
        },
      });
    });

    it.each(['frameleaf-ios/3.2.0', 'immich-ios/3.2.0'])(
      'refreshes a new app version without changing authentication: %s',
      async (userAgent) => {
        const session = SessionFactory.create();
        const user = UserFactory.create();
        mocks.session.update.mockResolvedValue(session);
        mocks.session.getByToken.mockResolvedValue({
          id: session.id,
          updatedAt: new Date(),
          user,
          pinExpiresAt: null,
          appVersion: null,
        });

        await expect(
          sut.authenticate({
            headers: {
              cookie: 'immich_access_token=auth_token',
              'user-agent': userAgent,
              devicemodel: 'phone',
              devicetype: 'iOS',
            },
            queryParams: {},
            metadata: { adminRoute: false, sharedLinkRoute: false, uri: 'test' },
          }),
        ).resolves.toEqual({ user, session: { id: session.id, hasElevatedPermission: false } });

        expect(mocks.session.update).toHaveBeenCalledExactlyOnceWith(session.id, {
          id: session.id,
          updatedAt: expect.any(Date),
          appVersion: '3.2.0',
          deviceType: 'phone',
          deviceOS: 'iOS',
        });
      },
    );

    it('should leave sensitive media to the lock record instead of the session filter (FL-34)', async () => {
      const session = SessionFactory.create();
      const sessionWithToken = {
        id: session.id,
        updatedAt: session.updatedAt,
        user: UserFactory.create(),
        pinExpiresAt: null,
        appVersion: null,
        oauthSid: null,
      };

      mocks.systemMetadata.get.mockResolvedValue({
        machineLearning: { nsfwDetection: { hideFromLibrary: true } },
      });
      mocks.session.getByToken.mockResolvedValue(sessionWithToken);

      const result = await sut.authenticate({
        headers: { cookie: 'immich_access_token=auth_token' },
        queryParams: {},
        metadata: { adminRoute: false, sharedLinkRoute: false, uri: 'test' },
      });

      expect(result).toEqual({
        user: sessionWithToken.user,
        session: {
          id: session.id,
          hasElevatedPermission: false,
        },
      });
      expect(result.hiddenContent).toBeUndefined();
      expect(result.hideNsfwAssets).toBeUndefined();
    });

    it('should keep suppressed people in the session filter without the sensitive flag', async () => {
      const session = SessionFactory.create();
      const sessionWithToken = {
        id: session.id,
        updatedAt: session.updatedAt,
        user: UserFactory.create(),
        pinExpiresAt: null,
        appVersion: null,
        oauthSid: null,
      };

      mocks.systemMetadata.get.mockResolvedValue({
        machineLearning: { nsfwDetection: { hideFromLibrary: true } },
      });
      mocks.session.getByToken.mockResolvedValue(sessionWithToken);
      mocks.user.getMetadata.mockResolvedValue([
        {
          key: UserMetadataKey.Preferences,
          value: { privacy: { suppression: { personIds: ['person-1'], tagIds: [], petIds: [], scope: 'owned' } } },
        },
      ] as any);

      const result = await sut.authenticate({
        headers: { cookie: 'immich_access_token=auth_token' },
        queryParams: {},
        metadata: { adminRoute: false, sharedLinkRoute: false, uri: 'test' },
      });

      expect(result.hiddenContent).toEqual(expect.objectContaining({ includeNsfw: false, personIds: ['person-1'] }));
    });

    it('caches user suppression metadata across requests and invalidates on LockedRulesChanged', async () => {
      const user = UserFactory.create();
      const session = SessionFactory.create();
      const sessionWithToken = {
        id: session.id,
        updatedAt: session.updatedAt,
        user,
        isPendingSyncReset: false,
        pinExpiresAt: null,
        appVersion: null,
        oauthSid: null,
      };
      mocks.session.getByToken.mockResolvedValue(sessionWithToken);
      mocks.user.getMetadata.mockResolvedValue([
        {
          key: UserMetadataKey.Preferences,
          value: { privacy: { suppression: { personIds: ['person-1'], tagIds: [], petIds: [], scope: 'owned' } } },
        },
      ] as any);

      const req = {
        headers: { cookie: 'immich_access_token=auth_token' },
        queryParams: {},
        metadata: { adminRoute: false, sharedLinkRoute: false, uri: 'test' },
      };
      await sut.authenticate(req);
      await sut.authenticate(req);
      expect(mocks.user.getMetadata).toHaveBeenCalledTimes(1);

      sut.onLockedRulesChanged({ userId: user.id });
      await sut.authenticate(req);
      expect(mocks.user.getMetadata).toHaveBeenCalledTimes(2);
    });

    it('does not cache stale suppression metadata when invalidated while getMetadata is in flight', async () => {
      const user = UserFactory.create();
      const session = SessionFactory.create();
      const sessionWithToken = {
        id: session.id,
        updatedAt: session.updatedAt,
        user,
        isPendingSyncReset: false,
        pinExpiresAt: null,
        appVersion: null,
        oauthSid: null,
      };
      mocks.session.getByToken.mockResolvedValue(sessionWithToken);

      const started = Promise.withResolvers<void>();
      const pending = Promise.withResolvers<any[]>();
      mocks.user.getMetadata
        .mockImplementationOnce(() => {
          started.resolve();
          return pending.promise;
        })
        .mockResolvedValueOnce([
          {
            key: UserMetadataKey.Preferences,
            value: { privacy: { suppression: { personIds: ['person-2'], tagIds: [], petIds: [], scope: 'owned' } } },
          },
        ] as any);

      const req = {
        headers: { cookie: 'immich_access_token=auth_token' },
        queryParams: {},
        metadata: { adminRoute: false, sharedLinkRoute: false, uri: 'test' },
      };
      const firstRequest = sut.authenticate(req);
      await started.promise;
      // Rule update arrives before the stale getMetadata read finishes
      sut.onLockedRulesChanged({ userId: user.id });
      pending.resolve([
        {
          key: UserMetadataKey.Preferences,
          value: { privacy: { suppression: { personIds: ['person-1'], tagIds: [], petIds: [], scope: 'owned' } } },
        },
      ]);
      await firstRequest;

      // Subsequent request must NOT receive the stale value from cache
      const fresh = await sut.authenticate(req);
      expect(mocks.user.getMetadata).toHaveBeenCalledTimes(2);
      expect(fresh.hiddenContent).toEqual(expect.objectContaining({ personIds: ['person-2'] }));
    });

    it('should extend a near-expiry elevated PIN session to sixty minutes', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-05-08T12:00:00.000Z'));
      const session = SessionFactory.create({ updatedAt: new Date('2026-05-08T12:00:00.000Z') });
      const sessionWithToken = {
        id: session.id,
        updatedAt: session.updatedAt,
        user: UserFactory.create(),
        isPendingSyncReset: false,
        pinExpiresAt: DateTime.now().plus({ minutes: 1 }).toJSDate(),
        appVersion: null,
        oauthSid: null,
      };

      mocks.session.getByToken.mockResolvedValue(sessionWithToken);
      mocks.session.refreshPinExpiry.mockResolvedValue(true);

      await expect(
        sut.authenticate({
          headers: { cookie: 'immich_access_token=auth_token' },
          queryParams: {},
          metadata: { adminRoute: false, sharedLinkRoute: false, uri: 'test' },
        }),
      ).resolves.toEqual(
        expect.objectContaining({
          session: {
            id: session.id,
            hasElevatedPermission: true,
          },
        }),
      );

      expect(mocks.session.refreshPinExpiry).toHaveBeenCalledWith(session.id, new Date('2026-05-08T13:00:00.000Z'));
      expect(mocks.session.update).not.toHaveBeenCalledWith(
        session.id,
        expect.objectContaining({ pinExpiresAt: expect.anything() }),
      );
      vi.useRealTimers();
    });

    describe('when the elevation refresh finds the session changed (FL-34)', () => {
      const nearExpiry = () => {
        const session = SessionFactory.create({ updatedAt: new Date() });
        return {
          id: session.id,
          updatedAt: session.updatedAt,
          user: UserFactory.create(),
          isPendingSyncReset: false,
          pinExpiresAt: DateTime.now().plus({ minutes: 1 }).toJSDate(),
          appVersion: null,
          oauthSid: null,
        };
      };
      const authenticate = () =>
        sut.authenticate({
          headers: { cookie: 'immich_access_token=auth_token' },
          queryParams: {},
          metadata: { adminRoute: false, sharedLinkRoute: false, uri: 'test' },
        });

      it('continues without elevation when the session was locked meanwhile', async () => {
        const session = nearExpiry();
        mocks.session.getByToken
          .mockResolvedValueOnce(session)
          .mockResolvedValueOnce({ ...session, pinExpiresAt: null });
        mocks.session.refreshPinExpiry.mockResolvedValue(false);

        await expect(authenticate()).resolves.toEqual(
          expect.objectContaining({ session: { id: session.id, hasElevatedPermission: false } }),
        );
        expect(mocks.session.getByToken).toHaveBeenCalledTimes(2);
      });

      it('rejects the request when the session was deleted meanwhile', async () => {
        const session = nearExpiry();
        mocks.session.getByToken.mockResolvedValueOnce(session).mockResolvedValueOnce(void 0);
        mocks.session.refreshPinExpiry.mockResolvedValue(false);

        await expect(authenticate()).rejects.toBeInstanceOf(UnauthorizedException);
      });
    });

    it('does not extend an elevated session for a status read (FL-34)', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-05-08T12:00:00.000Z'));
      const session = SessionFactory.create({ updatedAt: new Date('2026-05-08T12:00:00.000Z') });
      const sessionWithToken = {
        id: session.id,
        updatedAt: session.updatedAt,
        user: UserFactory.create(),
        isPendingSyncReset: false,
        pinExpiresAt: DateTime.now().plus({ minutes: 1 }).toJSDate(),
        appVersion: null,
        oauthSid: null,
      };
      mocks.session.getByToken.mockResolvedValue(sessionWithToken);

      await expect(
        sut.authenticate({
          headers: { cookie: 'immich_access_token=auth_token' },
          queryParams: {},
          metadata: { adminRoute: false, sharedLinkRoute: false, uri: 'test', refreshElevation: false },
        }),
      ).resolves.toEqual(expect.objectContaining({ session: { id: session.id, hasElevatedPermission: true } }));

      expect(mocks.session.refreshPinExpiry).not.toHaveBeenCalled();
      vi.useRealTimers();
    });

    it('does not elevate a request whose refresh loses to a concurrent lock (FL-34)', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-05-08T12:00:00.000Z'));
      const session = SessionFactory.create({ updatedAt: new Date('2026-05-08T12:00:00.000Z') });
      const sessionWithToken = {
        id: session.id,
        updatedAt: session.updatedAt,
        user: UserFactory.create(),
        isPendingSyncReset: false,
        pinExpiresAt: DateTime.now().plus({ minutes: 1 }).toJSDate(),
        appVersion: null,
        oauthSid: null,
      };

      mocks.session.getByToken.mockResolvedValue(sessionWithToken);
      mocks.session.refreshPinExpiry.mockResolvedValue(false);

      await expect(
        sut.authenticate({
          headers: { cookie: 'immich_access_token=auth_token' },
          queryParams: {},
          metadata: { adminRoute: false, sharedLinkRoute: false, uri: 'test' },
        }),
      ).resolves.toEqual(
        expect.objectContaining({
          session: {
            id: session.id,
            hasElevatedPermission: false,
          },
        }),
      );

      expect(mocks.session.refreshPinExpiry).toHaveBeenCalledWith(session.id, new Date('2026-05-08T13:00:00.000Z'));
      expect(mocks.session.update).not.toHaveBeenCalledWith(
        session.id,
        expect.objectContaining({ pinExpiresAt: expect.anything() }),
      );
      vi.useRealTimers();
    });

    it('should return normal permissions for an expired elevated PIN session', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-05-08T12:00:00.000Z'));
      const session = SessionFactory.create({ updatedAt: new Date('2026-05-08T12:00:00.000Z') });
      const sessionWithToken = {
        id: session.id,
        updatedAt: session.updatedAt,
        user: UserFactory.create(),
        isPendingSyncReset: false,
        pinExpiresAt: DateTime.now().minus({ minutes: 1 }).toJSDate(),
        appVersion: null,
        oauthSid: null,
      };

      mocks.session.getByToken.mockResolvedValue(sessionWithToken);

      await expect(
        sut.authenticate({
          headers: { cookie: 'immich_access_token=auth_token' },
          queryParams: {},
          metadata: { adminRoute: false, sharedLinkRoute: false, uri: 'test' },
        }),
      ).resolves.toEqual(
        expect.objectContaining({
          session: {
            id: session.id,
            hasElevatedPermission: false,
          },
        }),
      );

      expect(mocks.session.update).not.toHaveBeenCalled();
      vi.useRealTimers();
    });

    it('should throw if admin route and not an admin', async () => {
      const session = SessionFactory.create();
      const sessionWithToken = {
        id: session.id,
        updatedAt: session.updatedAt,
        user: UserFactory.create(),
        isPendingSyncReset: false,
        pinExpiresAt: null,
        appVersion: null,
        oauthSid: null,
      };

      mocks.session.getByToken.mockResolvedValue(sessionWithToken);

      await expect(
        sut.authenticate({
          headers: { cookie: 'immich_access_token=auth_token' },
          queryParams: {},
          metadata: { adminRoute: true, sharedLinkRoute: false, uri: 'test' },
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('should update when access time exceeds an hour', async () => {
      const session = SessionFactory.create({ updatedAt: DateTime.now().minus({ hours: 2 }).toJSDate() });
      const sessionWithToken = {
        id: session.id,
        updatedAt: session.updatedAt,
        user: UserFactory.create(),
        isPendingSyncReset: false,
        pinExpiresAt: null,
        appVersion: null,
        oauthSid: null,
      };

      mocks.session.getByToken.mockResolvedValue(sessionWithToken);
      mocks.session.update.mockResolvedValue(session);

      await expect(
        sut.authenticate({
          headers: { cookie: 'immich_access_token=auth_token' },
          queryParams: {},
          metadata: { adminRoute: false, sharedLinkRoute: false, uri: 'test' },
        }),
      ).resolves.toBeDefined();

      expect(mocks.session.update).toHaveBeenCalled();
    });
  });

  describe('validate - connected app token (FL-803)', () => {
    const appAuth = (permissions: Permission[], isAdmin = false): AuthDto => ({
      user: { ...UserFactory.create(), isAdmin } as AuthDto['user'],
      apiKey: { id: newUuid(), permissions },
      oauthApp: {
        grantId: newUuid(),
        clientId: newUuid(),
        clientName: 'Claude',
        scopes: ['library:read'],
        resource: null,
      },
    });
    const useApp = (auth: AuthDto) => {
      const validateAccessToken = vi.fn().mockResolvedValue(auth);
      Object.assign(sut, { oauthApps: { validateAccessToken } });
      return validateAccessToken;
    };
    const request = (metadata: Record<string, unknown>) =>
      sut.authenticate({
        headers: { authorization: 'Bearer fla_token' },
        queryParams: {},
        metadata: { adminRoute: false, sharedLinkRoute: false, uri: 'test', ...metadata },
      });

    it('checks a Bearer fla_ token as an app, never as a session', async () => {
      const validate = useApp(appAuth([Permission.AssetRead]));
      await expect(request({ permission: Permission.AssetRead, via: 'lan' })).resolves.toMatchObject({
        oauthApp: { clientName: 'Claude' },
      });
      expect(validate).toHaveBeenCalledWith('fla_token', 'lan');
      expect(mocks.session.getByToken).not.toHaveBeenCalled();
    });

    it('isolates restricted Connect grants from REST and MCP', async () => {
      const auth = appAuth([Permission.AssetRead]);
      Object.assign(auth.oauthApp!, {
        resource: 'https://library.example/api/connect',
        accessPolicy: { version: 1, readAlbumIds: [], allLibraryRead: true, writableAlbumIds: [], writeWorkspaces: [] },
      });
      useApp(auth);
      await expect(request({ permission: Permission.AssetRead })).rejects.toBeInstanceOf(UnauthorizedException);
      await expect(sut.authorizeMcpGrant(auth, 'https://library.example/api/connect', 'lan')).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      await expect(
        request({
          permission: Permission.AssetRead,
          connect: true,
          connectResource: 'https://other.example/api/connect',
        }),
      ).rejects.toBeInstanceOf(UnauthorizedException);
      await expect(
        request({
          permission: Permission.AssetRead,
          connect: true,
          connectResource: 'https://library.example/api/connect',
        }),
      ).resolves.toMatchObject({ oauthApp: { resource: 'https://library.example/api/connect' } });
    });
    it('refuses legacy app grants on Connect routes', async () => {
      useApp(appAuth([Permission.AssetRead]));
      await expect(
        request({
          permission: Permission.AssetRead,
          connect: true,
          connectResource: 'https://library.example/api/connect',
        }),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it.each(['/api/mcp', '/api/mcp/assistant'])(
      'checks the %s audience and keeps it out of ordinary routes',
      async (path) => {
        const resource = `https://library.example${path}`;
        const auth = appAuth([Permission.AssetRead]);
        auth.oauthApp!.resource = resource;
        useApp(auth);
        const headers = { authorization: 'Bearer fla_token' };
        await expect(sut.authenticateMcp(headers, resource, 'lan')).resolves.toMatchObject({ oauthApp: { resource } });
        await expect(sut.authenticateMcp(headers, `https://other.example${path}`, 'lan')).rejects.toThrow();
        await expect(
          request({
            permission: Permission.AssetRead,
            connect: true,
            connectResource: 'https://library.example/api/connect',
          }),
        ).rejects.toBeInstanceOf(UnauthorizedException);
        const other = path.endsWith('/assistant') ? '/api/mcp' : '/api/mcp/assistant';
        await expect(sut.authenticateMcp(headers, `https://library.example${other}`, 'lan')).rejects.toThrow();
        await expect(request({ permission: Permission.AssetRead })).rejects.toThrow(
          'This connected app token is for the MCP endpoint',
        );
      },
    );

    it('never reaches an admin route, even for an administrator’s app', async () => {
      useApp(appAuth([Permission.AssetRead], true));
      await expect(request({ adminRoute: true, permission: Permission.AssetRead })).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });

    it('never reaches a route open to any signed-in caller', async () => {
      useApp(appAuth([Permission.AssetRead]));
      await expect(request({ permission: false })).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('needs the permission its scopes carry', async () => {
      useApp(appAuth([Permission.AssetRead]));
      await expect(request({ permission: Permission.AssetDownload })).rejects.toThrow(
        'Missing required permission: asset.download',
      );
      await expect(request({})).rejects.toThrow('Missing required permission: all');
    });

    it('is never elevated, so Locked and hidden items stay out', async () => {
      useApp(appAuth([Permission.AssetRead]));
      const auth = await request({ permission: Permission.AssetRead });
      expect(auth.session).toBeUndefined();
    });

    describe('per-app request limit (FL-1421)', () => {
      /** Counts like the PostgreSQL counters do, in memory. */
      const useCounters = () => {
        const counts = new Map<string, number>();
        const hit = vi.fn((key: string, windowSeconds: number) => {
          const count = (counts.get(key) ?? 0) + 1;
          counts.set(key, count);
          return Promise.resolve({ count, resetSeconds: windowSeconds - 18 });
        });
        Object.assign(sut, { rateLimits: { hit } });
        return { counts, hit };
      };
      const grantKey = (auth: AuthDto) => `frameleaf:rate-limit:oauth-grant:grant:${auth.oauthApp!.grantId}`;
      const read = { permission: Permission.AssetRead };

      it('counts every request an app token makes for its grant, also one it is then refused', async () => {
        const auth = appAuth([Permission.AssetRead]);
        useApp(auth);
        const { counts, hit } = useCounters();

        await expect(request(read)).resolves.toMatchObject({ oauthApp: { grantId: auth.oauthApp!.grantId } });
        await expect(request({ permission: Permission.AssetDownload })).rejects.toBeInstanceOf(ForbiddenException);
        await expect(request({ adminRoute: true, ...read })).rejects.toBeInstanceOf(ForbiddenException);

        expect(hit).toHaveBeenCalledWith(grantKey(auth), OAUTH_GRANT_CEILING.windowSeconds);
        expect([...counts]).toEqual([[grantKey(auth), 3]]);
      });

      it('answers 429 with the seconds to wait once a grant is over its limit, from any address', async () => {
        const auth = appAuth([Permission.AssetRead]);
        useApp(auth);
        const { counts } = useCounters();
        counts.set(grantKey(auth), OAUTH_GRANT_CEILING.limit - 2);

        // one grant shares one counter wherever its requests come from
        await expect(request({ ...read, via: 'lan' })).resolves.toBeDefined();
        // away from home this unlinked account is refused (403) by the sign-in rule; the request still counts
        await expect(request({ ...read, via: 'relay' })).rejects.toMatchObject({ status: 403 });
        const refused = request({ ...read, via: 'wan' });
        await expect(refused).rejects.toMatchObject({
          status: 429,
          response: { code: 'rate_limited', retryAfter: OAUTH_GRANT_CEILING.windowSeconds - 18 },
        });
        await expect(request({ ...read, via: 'lan' })).rejects.toMatchObject({ status: 429 });
      });

      it('keeps one counter for a grant when its token rotates, and a separate one for each grant', async () => {
        const first = appAuth([Permission.AssetRead]);
        const second = appAuth([Permission.AssetRead]);
        // both apps act for the same person
        second.user = first.user;
        const validateAccessToken = vi.fn((token: string) => Promise.resolve(token === 'fla_second' ? second : first));
        Object.assign(sut, { oauthApps: { validateAccessToken } });
        const { counts } = useCounters();
        const call = (token: string) =>
          sut.authenticate({
            headers: { authorization: `Bearer ${token}` },
            queryParams: {},
            metadata: { adminRoute: false, sharedLinkRoute: false, uri: 'test', ...read },
          });
        counts.set(grantKey(first), OAUTH_GRANT_CEILING.limit - 1);

        await expect(call('fla_first')).resolves.toBeDefined();
        // the first grant's refreshed token is still the first grant
        await expect(call('fla_first_after_refresh')).rejects.toMatchObject({ status: 429 });
        // the other app, same person, same address, is not held back
        await expect(call('fla_second')).resolves.toMatchObject({ oauthApp: { grantId: second.oauthApp!.grantId } });
        expect(counts.get(grantKey(second))).toBe(1);
      });

      it('never counts or holds back the same person’s own session', async () => {
        const auth = appAuth([Permission.AssetRead]);
        useApp(auth);
        const { counts, hit } = useCounters();
        counts.set(grantKey(auth), OAUTH_GRANT_CEILING.limit);
        await expect(request(read)).rejects.toMatchObject({ status: 429 });
        hit.mockClear();

        const session = SessionFactory.create();
        mocks.session.getByToken.mockResolvedValue({
          id: session.id,
          updatedAt: new Date(),
          user: auth.user,
          isPendingSyncReset: false,
          pinExpiresAt: null,
          appVersion: null,
          oauthSid: null,
        } as never);

        await expect(
          sut.authenticate({
            headers: { cookie: 'immich_access_token=auth_token' },
            queryParams: {},
            metadata: { adminRoute: false, sharedLinkRoute: false, uri: 'test', ...read },
          }),
        ).resolves.toMatchObject({ user: { id: auth.user.id }, session: { id: session.id } });
        expect(hit).not.toHaveBeenCalled();
      });

      it('counts thumbnails and previews on the higher media limit, apart from other requests', async () => {
        const auth = appAuth([Permission.AssetRead]);
        useApp(auth);
        const { counts, hit } = useCounters();
        const mediaKey = `frameleaf:rate-limit:oauth-grant-media:grant:${auth.oauthApp!.grantId}`;
        counts.set(grantKey(auth), OAUTH_GRANT_CEILING.limit);

        await expect(request({ ...read, media: true })).resolves.toBeDefined();
        expect(hit).toHaveBeenLastCalledWith(mediaKey, OAUTH_GRANT_MEDIA_CEILING.windowSeconds);

        counts.set(mediaKey, OAUTH_GRANT_MEDIA_CEILING.limit);
        await expect(request({ ...read, media: true })).rejects.toMatchObject({ status: 429 });
      });

      it('refuses a remote request and lets a home request through when the counters are unavailable', async () => {
        useApp(appAuth([Permission.AssetRead]));
        Object.assign(sut, { rateLimits: { hit: vi.fn().mockRejectedValue(new Error('database unavailable')) } });

        await expect(request({ ...read, via: 'lan' })).resolves.toBeDefined();
        await expect(request(read)).resolves.toBeDefined();
        for (const via of ['relay', 'wan']) {
          await expect(request({ ...read, via })).rejects.toMatchObject({
            status: 503,
            response: { retryAfter: COUNTERS_UNAVAILABLE_RETRY_AFTER },
          });
        }
      });
    });

    it('leaves other Bearer tokens to the session check', async () => {
      const validate = useApp(appAuth([Permission.AssetRead]));
      mocks.session.getByToken.mockResolvedValue(undefined as never);
      await expect(
        sut.authenticate({
          headers: { authorization: 'Bearer session_token' },
          queryParams: {},
          metadata: { adminRoute: false, sharedLinkRoute: false, uri: 'test' },
        }),
      ).rejects.toBeInstanceOf(UnauthorizedException);
      expect(validate).not.toHaveBeenCalled();
    });
  });

  describe('validate - api key', () => {
    it('should throw an error if no api key is found', async () => {
      mocks.apiKey.getKey.mockResolvedValue(void 0);

      await expect(
        sut.authenticate({
          headers: { 'x-api-key': 'auth_token' },
          queryParams: {},
          metadata: { adminRoute: false, sharedLinkRoute: false, uri: 'test' },
        }),
      ).rejects.toBeInstanceOf(UnauthorizedException);
      expect(mocks.apiKey.getKey).toHaveBeenCalledWith(Buffer.from('auth_token (hashed)'));
    });

    it('records when an API key was last used, at most every few minutes (FL-367)', async () => {
      const authUser = UserFactory.create();
      const authApiKey = ApiKeyFactory.create({ permissions: [Permission.All] });
      mocks.apiKey.getKey.mockResolvedValue({ ...authApiKey, user: authUser });
      mocks.systemMetadata.get.mockResolvedValue({});
      const request = () =>
        sut.authenticate({
          headers: { 'x-api-key': 'auth_token' },
          queryParams: {},
          metadata: { adminRoute: false, sharedLinkRoute: false, uri: 'test' },
        });

      await request();
      await request();
      await new Promise((resolve) => setImmediate(resolve));

      expect(mocks.systemMetadata.set).toHaveBeenCalledTimes(1);
      expect(mocks.systemMetadata.set).toHaveBeenCalledWith(SystemMetadataKey.ApiKeyLastUsed, {
        [authApiKey.id]: expect.any(String),
      });
    });

    it('should throw an error if api key has insufficient permissions', async () => {
      const authUser = UserFactory.create();
      const authApiKey = ApiKeyFactory.create({ permissions: [] });

      mocks.apiKey.getKey.mockResolvedValue({ ...authApiKey, user: authUser });

      const result = sut.authenticate({
        headers: { 'x-api-key': 'auth_token' },
        queryParams: {},
        metadata: { adminRoute: false, sharedLinkRoute: false, uri: 'test', permission: Permission.AssetRead },
      });

      await expect(result).rejects.toBeInstanceOf(ForbiddenException);
      await expect(result).rejects.toThrow('Missing required permission: asset.read');
    });

    it('should default to requiring the all permission when omitted', async () => {
      const authUser = UserFactory.create();
      const authApiKey = ApiKeyFactory.create({ permissions: [Permission.AssetRead] });

      mocks.apiKey.getKey.mockResolvedValue({ ...authApiKey, user: authUser });

      const result = sut.authenticate({
        headers: { 'x-api-key': 'auth_token' },
        queryParams: {},
        metadata: { adminRoute: false, sharedLinkRoute: false, uri: 'test' },
      });
      await expect(result).rejects.toBeInstanceOf(ForbiddenException);
      await expect(result).rejects.toThrow('Missing required permission: all');
    });

    it('should not require any permission when metadata is set to `false`', async () => {
      const authUser = UserFactory.create();
      const authApiKey = ApiKeyFactory.from({ permissions: [Permission.ActivityRead] })
        .user(authUser)
        .build();

      mocks.apiKey.getKey.mockResolvedValue(authApiKey);

      const result = sut.authenticate({
        headers: { 'x-api-key': 'auth_token' },
        queryParams: {},
        metadata: { adminRoute: false, sharedLinkRoute: false, uri: 'test', permission: false },
      });
      await expect(result).resolves.toEqual({ user: authUser, apiKey: expect.objectContaining(authApiKey) });
    });

    it('should return an auth dto', async () => {
      const authUser = UserFactory.create();
      const authApiKey = ApiKeyFactory.from({ permissions: [Permission.All] })
        .user(authUser)
        .build();

      mocks.apiKey.getKey.mockResolvedValue(authApiKey);

      await expect(
        sut.authenticate({
          headers: { 'x-api-key': 'auth_token' },
          queryParams: {},
          metadata: { adminRoute: false, sharedLinkRoute: false, uri: 'test' },
        }),
      ).resolves.toEqual({ user: authUser, apiKey: expect.objectContaining(authApiKey) });
      expect(mocks.apiKey.getKey).toHaveBeenCalledWith(Buffer.from('auth_token (hashed)'));
    });
  });

  describe('getMobileRedirect', () => {
    it('should pass along the query params', () => {
      expect(sut.getMobileRedirect('https://immich.app?code=123&state=456')).toEqual(
        'app.immich:///oauth-callback?code=123&state=456',
      );
    });

    it('should work if called without query params', () => {
      expect(sut.getMobileRedirect('https://immich.app')).toEqual('app.immich:///oauth-callback?');
    });
  });

  /** An override that is this server's mobile-redirect endpoint, so its Frameleaf sibling is known. */
  const frameleafOverride = {
    oauth: {
      ...systemConfigStub.oauthWithMobileOverride.oauth,
      mobileRedirectUri: 'https://photos.example.test/immich/api/oauth/mobile-redirect',
    },
  };

  describe('getFrameleafMobileRedirect (FL-131)', () => {
    it('passes the query to the Frameleaf app callback', () => {
      expect(sut.getFrameleafMobileRedirect('/api/oauth/frameleaf-mobile-redirect?code=123&state=456')).toEqual(
        'frameleaf-auth:///oauth-callback?code=123&state=456',
      );
    });

    it('works without query params', () => {
      expect(sut.getFrameleafMobileRedirect('https://immich.app')).toEqual('frameleaf-auth:///oauth-callback?');
    });
  });

  describe('authorize', () => {
    it('should fail if oauth is disabled', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ oauth: { enabled: false } });

      await expect(sut.authorize({ redirectUri: 'https://demo.immich.app' })).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it('should authorize the user', async () => {
      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.oauthWithMobileOverride);

      await sut.authorize({ redirectUri: 'https://demo.immich.app' });
      expect(mocks.oauth.authorize).toHaveBeenCalledOnce();
    });

    it('sends each app its own callback when the mobile redirect override is on (FL-131)', async () => {
      mocks.systemMetadata.get.mockResolvedValue(frameleafOverride);

      await sut.authorize({ redirectUri: 'frameleaf-auth:///oauth-callback' });
      await sut.authorize({ redirectUri: 'app.immich:///oauth-callback' });

      expect(mocks.oauth.authorize.mock.calls.map(([, redirectUri]) => redirectUri)).toEqual([
        'https://photos.example.test/immich/api/oauth/frameleaf-mobile-redirect',
        'https://photos.example.test/immich/api/oauth/mobile-redirect',
      ]);
    });

    it('uses an override that already is the Frameleaf forwarder as is', async () => {
      mocks.systemMetadata.get.mockResolvedValue({
        oauth: {
          ...frameleafOverride.oauth,
          mobileRedirectUri: 'https://photos.example.test/immich/api/oauth/frameleaf-mobile-redirect/?x=1',
        },
      });

      await sut.authorize({ redirectUri: 'frameleaf-auth:///oauth-callback' });

      expect(mocks.oauth.authorize).toHaveBeenCalledWith(
        expect.anything(),
        'https://photos.example.test/immich/api/oauth/frameleaf-mobile-redirect/',
        undefined,
        undefined,
        {},
      );
    });

    it('refuses to send the Frameleaf callback anywhere but beside a mobile-redirect override (FL-131)', async () => {
      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.oauthWithMobileOverride);

      await expect(sut.authorize({ redirectUri: 'frameleaf-auth:///oauth-callback' })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      // The Immich app's override is unchanged.
      await sut.authorize({ redirectUri: 'app.immich:///oauth-callback' });
      expect(mocks.oauth.authorize).toHaveBeenCalledWith(
        expect.anything(),
        'http://mobile-redirect',
        undefined,
        undefined,
        {},
      );
    });

    it('passes the Frameleaf callback through when the override is off (FL-131)', async () => {
      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.oauthEnabled);

      await sut.authorize({ redirectUri: 'frameleaf-auth:///oauth-callback' });

      expect(mocks.oauth.authorize).toHaveBeenCalledWith(
        expect.anything(),
        'frameleaf-auth:///oauth-callback',
        undefined,
        undefined,
        {},
      );
    });

    it('asks the provider to authenticate again when the person needs a recent sign-in (unified sign-in)', async () => {
      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.oauthEnabled);

      await sut.authorize({ redirectUri: 'http://127.0.0.1:2283/auth/login', reauthenticate: true });

      expect(mocks.oauth.authorize).toHaveBeenLastCalledWith(
        expect.anything(),
        'http://127.0.0.1:2283/auth/login',
        undefined,
        undefined,
        { maxAge: 0 },
      );
    });
  });

  describe('callback', () => {
    it('refuses to link an existing account by an email the provider has not verified (FL-158)', async () => {
      const user = UserFactory.create();
      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.oauthEnabled);
      mocks.oauth.getProfileAndOAuthSid.mockResolvedValue({
        profile: OAuthProfileFactory.create({ email: user.email, email_verified: false }),
      });
      mocks.user.getByEmail.mockResolvedValue(user);

      await expect(
        sut.callback(
          { url: 'http://immich/auth/login?code=abc123', state: 'xyz789', codeVerifier: 'foo' },
          {},
          loginDetails,
        ),
      ).rejects.toThrow('has not been verified');
      expect(mocks.user.update).not.toHaveBeenCalled();
      expect(mocks.session.create).not.toHaveBeenCalled();
    });

    it('refuses to register an account when the provider omits email_verified, saying how to fix it (FL-158)', async () => {
      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.oauthWithAutoRegister);
      mocks.oauth.getProfileAndOAuthSid.mockResolvedValue({
        profile: OAuthProfileFactory.create({ email_verified: undefined }),
      });
      mocks.user.getByEmail.mockResolvedValue(void 0);

      await expect(
        sut.callback(
          { url: 'http://immich/auth/login?code=abc123', state: 'xyz789', codeVerifier: 'foo' },
          {},
          loginDetails,
        ),
      ).rejects.toThrow('map the email_verified claim');
      expect(mocks.user.create).not.toHaveBeenCalled();
    });

    it('accepts email_verified sent as the string "true" (FL-158)', () => {
      expect(emailVerificationProblem({ email_verified: 'true' })).toBeNull();
      expect(emailVerificationProblem({ email_verified: true })).toBeNull();
      expect(emailVerificationProblem({ email_verified: 'false' })).toContain('has not been verified');
      expect(emailVerificationProblem({})).toContain('map the email_verified claim');
    });

    it('should throw an error if OAuth is not enabled', async () => {
      await expect(
        sut.callback({ url: '', state: 'xyz789', codeVerifier: 'foo' }, {}, loginDetails),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('should not allow auto registering', async () => {
      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.oauthEnabled);
      mocks.user.getByEmail.mockResolvedValue(void 0);
      mocks.oauth.getProfileAndOAuthSid.mockResolvedValue({ profile: OAuthProfileFactory.create() });

      await expect(
        sut.callback(
          { url: 'http://immich/auth/login?code=abc123', state: 'xyz789', codeVerifier: 'foo' },
          {},
          loginDetails,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.user.getByEmail).toHaveBeenCalledTimes(1);
    });

    it('should link an existing user', async () => {
      const user = UserFactory.create();
      const profile = OAuthProfileFactory.create();

      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.oauthEnabled);
      mocks.oauth.getProfileAndOAuthSid.mockResolvedValue({ profile });
      mocks.user.getByEmail.mockResolvedValue(user);
      mocks.user.update.mockResolvedValue(user);
      mocks.session.create.mockResolvedValue(SessionFactory.create());

      await sut.callback(
        { url: 'http://immich/auth/login?code=abc123', state: 'xyz789', codeVerifier: 'foobar' },
        {},
        loginDetails,
      );

      expect(mocks.user.getByEmail).toHaveBeenCalledTimes(1);
      expect(mocks.user.update).toHaveBeenCalledWith(user.id, { oauthId: profile.sub });
    });

    it.each(['subject', 'email'])('refuses an unclaimed imported owner matched by %s before linking', async (match) => {
      const user = UserFactory.create({ importClaimPending: true });
      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.oauthEnabled);
      mocks.oauth.getProfileAndOAuthSid.mockResolvedValue({ profile: OAuthProfileFactory.create() });
      if (match === 'subject') mocks.user.getByOAuthId.mockResolvedValue(user);
      else mocks.user.getByEmail.mockResolvedValue(user);
      await expect(
        sut.callback(
          { url: 'http://immich/auth/login?code=abc123', state: 'xyz789', codeVerifier: 'foobar' },
          {},
          loginDetails,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.user.update).not.toHaveBeenCalled();
      expect(mocks.session.create).not.toHaveBeenCalled();
      expect(mocks.user.create).not.toHaveBeenCalled();
    });

    it('should store the OAuth bearer token on the new session', async () => {
      const user = UserFactory.create();
      const profile = OAuthProfileFactory.create();

      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.oauthEnabled);
      mocks.oauth.getProfileAndOAuthSid.mockResolvedValue({ profile, sid: 'oauth-sid', idToken: 'oauth-bearer-token' });
      mocks.user.getByEmail.mockResolvedValue(user);
      mocks.user.update.mockResolvedValue(user);
      mocks.session.create.mockResolvedValue(SessionFactory.create());

      await sut.callback(
        { url: 'http://immich/auth/login?code=abc123', state: 'xyz789', codeVerifier: 'foobar' },
        {},
        loginDetails,
      );

      expect(mocks.session.create).toHaveBeenCalledWith(
        expect.objectContaining({ oauthSid: 'oauth-sid', oauthBearerToken: 'oauth-bearer-token' }),
        undefined,
        expect.objectContaining({ methods: [], source: 'local' }),
      );
    });

    it.each([
      ['the provider’s auth_time', { auth_time: 1_794_000_000 }, new Date(1_794_000_000_000)],
      ['an unknown time (never recent) without one', {}, new Date(0)],
    ])('records %s as when the person authenticated', async (_name, idClaims, authTime) => {
      const user = UserFactory.create();
      const profile = OAuthProfileFactory.create({ email: user.email });
      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.oauthEnabled);
      mocks.oauth.getProfileAndOAuthSid.mockResolvedValue({ profile, sid: 'oauth-sid', idClaims } as never);
      mocks.user.getByEmail.mockResolvedValue(user);
      mocks.user.update.mockResolvedValue(user);
      mocks.session.create.mockResolvedValue(SessionFactory.create());

      await sut.callback(
        { url: 'http://immich/auth/login?code=abc123', state: 'xyz789', codeVerifier: 'foobar' },
        {},
        loginDetails,
      );

      expect(mocks.session.create).toHaveBeenCalledWith(
        expect.anything(),
        undefined,
        expect.objectContaining({ source: 'local', methods: [], authTime }),
      );
    });

    it('should normalize the email from the OAuth profile before linking', async () => {
      const user = UserFactory.create();
      const profile = OAuthProfileFactory.create({ email: '  TeSt@ExAmPlE.CoM  ' });

      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.oauthEnabled);
      mocks.oauth.getProfileAndOAuthSid.mockResolvedValue({ profile });
      mocks.user.getByEmail.mockResolvedValue(user);
      mocks.user.update.mockResolvedValue(user);
      mocks.session.create.mockResolvedValue(SessionFactory.create());

      await sut.callback(
        { url: 'http://immich/auth/login?code=abc123', state: 'xyz789', codeVerifier: 'foobar' },
        {},
        loginDetails,
      );

      expect(mocks.user.getByEmail).toHaveBeenCalledWith('test@example.com');
      expect(mocks.user.update).toHaveBeenCalledWith(user.id, { oauthId: profile.sub });
    });

    it('should not link to a user with a different oauth sub', async () => {
      const user = UserFactory.create({ oauthId: 'existing-sub' });

      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.oauthWithAutoRegister);
      mocks.oauth.getProfileAndOAuthSid.mockResolvedValue({ profile: OAuthProfileFactory.create() });
      mocks.user.getByEmail.mockResolvedValueOnce(user);
      mocks.user.getAdmin.mockResolvedValue(UserFactory.create({ isAdmin: true }));

      await expect(
        sut.callback(
          { url: 'http://immich/auth/login?code=abc123', state: 'xyz789', codeVerifier: 'foobar' },
          {},
          loginDetails,
        ),
      ).rejects.toThrow(BadRequestException);

      expect(mocks.user.update).not.toHaveBeenCalled();
      expect(mocks.user.create).not.toHaveBeenCalled();
    });

    it('should allow auto registering by default', async () => {
      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.enabled);
      mocks.user.getByEmail.mockResolvedValue(void 0);
      mocks.user.getAdmin.mockResolvedValue(UserFactory.create({ isAdmin: true }));
      mocks.user.create.mockResolvedValue(UserFactory.create({ oauthId: 'oauth-id' }));
      mocks.oauth.getProfileAndOAuthSid.mockResolvedValue({ profile: OAuthProfileFactory.create() });
      mocks.session.create.mockResolvedValue(SessionFactory.create());

      await sut.callback(
        { url: 'http://immich/auth/login?code=abc123', state: 'xyz789', codeVerifier: 'foobar' },
        {},
        loginDetails,
      );

      expect(mocks.user.getByEmail).toHaveBeenCalledTimes(2); // second call is for domain check before create
      expect(mocks.user.create).toHaveBeenCalledTimes(1);
    });

    it('should throw an error if user should be auto registered but the email claim does not exist', async () => {
      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.enabled);
      mocks.user.getByEmail.mockResolvedValue(void 0);
      mocks.user.getAdmin.mockResolvedValue(UserFactory.create({ isAdmin: true }));
      mocks.user.create.mockResolvedValue(UserFactory.create());
      mocks.session.create.mockResolvedValue(SessionFactory.create());
      mocks.oauth.getProfileAndOAuthSid.mockResolvedValue({ profile: { sub: 'sub' } });

      await expect(
        sut.callback(
          { url: 'http://immich/auth/login?code=abc123', state: 'xyz789', codeVerifier: 'foobar' },
          {},
          loginDetails,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.user.getByEmail).not.toHaveBeenCalled();
      expect(mocks.user.create).not.toHaveBeenCalled();
    });

    for (const url of [
      'app.immich:/oauth-callback?code=abc123',
      'app.immich://oauth-callback?code=abc123',
      'app.immich:///oauth-callback?code=abc123',
    ]) {
      it(`should use the mobile redirect override for a url of ${url}`, async () => {
        mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.oauthWithMobileOverride);
        mocks.user.getByOAuthId.mockResolvedValue(UserFactory.create());
        mocks.oauth.getProfileAndOAuthSid.mockResolvedValue({ profile: OAuthProfileFactory.create() });
        mocks.session.create.mockResolvedValue(SessionFactory.create());

        await sut.callback({ url, state: 'xyz789', codeVerifier: 'foo' }, {}, loginDetails);

        expect(mocks.oauth.getProfileAndOAuthSid).toHaveBeenCalledWith(
          expect.objectContaining({}),
          'http://mobile-redirect?code=abc123',
          'xyz789',
          'foo',
        );
      });
    }

    for (const url of ['frameleaf-auth:/oauth-callback?code=abc123', 'frameleaf-auth:///oauth-callback?code=abc123']) {
      it(`should use the Frameleaf mobile redirect for a url of ${url} (FL-131)`, async () => {
        mocks.systemMetadata.get.mockResolvedValue(frameleafOverride);
        mocks.user.getByOAuthId.mockResolvedValue(UserFactory.create());
        mocks.oauth.getProfileAndOAuthSid.mockResolvedValue({ profile: OAuthProfileFactory.create() });
        mocks.session.create.mockResolvedValue(SessionFactory.create());

        await sut.callback({ url, state: 'xyz789', codeVerifier: 'foo' }, {}, loginDetails);

        expect(mocks.oauth.getProfileAndOAuthSid).toHaveBeenCalledWith(
          expect.objectContaining({}),
          'https://photos.example.test/immich/api/oauth/frameleaf-mobile-redirect?code=abc123',
          'xyz789',
          'foo',
        );
      });
    }

    it('refuses a Frameleaf callback when the override is not a mobile-redirect address (FL-131)', async () => {
      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.oauthWithMobileOverride);

      await expect(
        sut.callback(
          { url: 'frameleaf-auth:///oauth-callback?code=abc123', state: 'xyz789', codeVerifier: 'foo' },
          {},
          loginDetails,
        ),
      ).rejects.toThrow(/frameleaf-mobile-redirect/);
      expect(mocks.oauth.getProfileAndOAuthSid).not.toHaveBeenCalled();
    });

    it('should use the default quota', async () => {
      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.oauthWithStorageQuota);
      mocks.user.getByEmail.mockResolvedValue(void 0);
      mocks.user.getAdmin.mockResolvedValue(UserFactory.create({ isAdmin: true }));
      mocks.oauth.getProfileAndOAuthSid.mockResolvedValue({ profile: OAuthProfileFactory.create() });
      mocks.user.create.mockResolvedValue(UserFactory.create({ oauthId: 'oauth-id' }));
      mocks.session.create.mockResolvedValue(SessionFactory.create());

      await sut.callback(
        { url: 'http://immich/auth/login?code=abc123', state: 'xyz789', codeVerifier: 'foo' },
        {},
        loginDetails,
      );

      expect(mocks.user.create).toHaveBeenCalledWith(expect.objectContaining({ quotaSizeInBytes: 1_000_000_000 }));
    });

    it('should infer name from given and family names', async () => {
      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.enabled);
      mocks.oauth.getProfileAndOAuthSid.mockResolvedValue({
        profile: OAuthProfileFactory.create({ name: undefined, given_name: 'Given', family_name: 'Family' }),
      });
      mocks.user.getByEmail.mockResolvedValue(void 0);
      mocks.user.getAdmin.mockResolvedValue(UserFactory.create({ isAdmin: true }));
      mocks.user.create.mockResolvedValue(UserFactory.create());
      mocks.session.create.mockResolvedValue(SessionFactory.create());

      await sut.callback(
        { url: 'http://immich/auth/login?code=abc123', state: 'xyz789', codeVerifier: 'foo' },
        {},
        loginDetails,
      );

      expect(mocks.user.create).toHaveBeenCalledWith(expect.objectContaining({ name: 'Given Family' }));
    });

    it('should fallback to email when no username is provided', async () => {
      const profile = OAuthProfileFactory.create({ name: undefined, given_name: undefined, family_name: undefined });

      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.enabled);
      mocks.oauth.getProfileAndOAuthSid.mockResolvedValue({ profile });
      mocks.user.getByEmail.mockResolvedValue(void 0);
      mocks.user.getAdmin.mockResolvedValue(UserFactory.create({ isAdmin: true }));
      mocks.user.create.mockResolvedValue(UserFactory.create());
      mocks.session.create.mockResolvedValue(SessionFactory.create());

      await sut.callback(
        { url: 'http://immich/auth/login?code=abc123', state: 'xyz789', codeVerifier: 'foo' },
        {},
        loginDetails,
      );

      expect(mocks.user.create).toHaveBeenCalledWith(expect.objectContaining({ name: profile.email }));
    });

    it('should ignore an invalid storage quota', async () => {
      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.oauthWithStorageQuota);
      mocks.oauth.getProfileAndOAuthSid.mockResolvedValue({
        profile: OAuthProfileFactory.create({ frameleaf_quota: 'abc' }),
      });
      mocks.user.getAdmin.mockResolvedValue(UserFactory.create({ isAdmin: true }));
      mocks.user.getByEmail.mockResolvedValue(void 0);
      mocks.user.create.mockResolvedValue(UserFactory.create({ oauthId: 'oauth-id' }));
      mocks.session.create.mockResolvedValue(SessionFactory.create());

      await sut.callback(
        { url: 'http://immich/auth/login?code=abc123', state: 'xyz789', codeVerifier: 'foo' },
        {},
        loginDetails,
      );

      expect(mocks.user.create).toHaveBeenCalledWith(expect.objectContaining({ quotaSizeInBytes: 1_000_000_000 }));
    });

    it('uses "Space for new people" when the provider sends no quota (FL-516)', async () => {
      mocks.systemMetadata.get.mockResolvedValue({
        ...systemConfigStub.oauthWithStorageQuota,
        user: { newUserStorageQuota: 200 },
      });
      mocks.oauth.getProfileAndOAuthSid.mockResolvedValue({ profile: OAuthProfileFactory.create({}) });
      mocks.user.getAdmin.mockResolvedValue(UserFactory.create({ isAdmin: true }));
      mocks.user.getByEmail.mockResolvedValue(void 0);
      mocks.user.create.mockResolvedValue(UserFactory.create({ oauthId: 'oauth-id' }));
      mocks.session.create.mockResolvedValue(SessionFactory.create());

      await sut.callback(
        { url: 'http://immich/auth/login?code=abc123', state: 'xyz789', codeVerifier: 'foo' },
        {},
        loginDetails,
      );

      expect(mocks.user.create).toHaveBeenCalledWith(expect.objectContaining({ quotaSizeInBytes: 200_000_000_000 }));
    });

    it('should ignore a negative quota', async () => {
      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.oauthWithStorageQuota);
      mocks.oauth.getProfileAndOAuthSid.mockResolvedValue({
        profile: OAuthProfileFactory.create({ frameleaf_quota: -5 }),
      });
      mocks.user.getAdmin.mockResolvedValue(UserFactory.create({ isAdmin: true }));
      mocks.user.getByEmail.mockResolvedValue(void 0);
      mocks.user.create.mockResolvedValue(UserFactory.create({ oauthId: 'oauth-id' }));
      mocks.session.create.mockResolvedValue(SessionFactory.create());

      await sut.callback(
        { url: 'http://immich/auth/login?code=abc123', state: 'xyz789', codeVerifier: 'foo' },
        {},
        loginDetails,
      );

      expect(mocks.user.create).toHaveBeenCalledWith(expect.objectContaining({ quotaSizeInBytes: 1_000_000_000 }));
    });

    it('should set quota for 0 quota', async () => {
      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.oauthWithStorageQuota);
      mocks.oauth.getProfileAndOAuthSid.mockResolvedValue({
        profile: OAuthProfileFactory.create({ frameleaf_quota: 0 }),
      });
      mocks.user.getAdmin.mockResolvedValue(UserFactory.create({ isAdmin: true }));
      mocks.user.getByEmail.mockResolvedValue(void 0);
      mocks.user.create.mockResolvedValue(UserFactory.create({ oauthId: 'oauth-id' }));
      mocks.session.create.mockResolvedValue(SessionFactory.create());

      await sut.callback(
        { url: 'http://immich/auth/login?code=abc123', state: 'xyz789', codeVerifier: 'foo' },
        {},
        loginDetails,
      );

      expect(mocks.user.create).toHaveBeenCalledWith(expect.objectContaining({ quotaSizeInBytes: 0 }));
    });

    it('should use a valid storage quota', async () => {
      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.oauthWithStorageQuota);
      mocks.oauth.getProfileAndOAuthSid.mockResolvedValue({
        profile: OAuthProfileFactory.create({ frameleaf_quota: 5 }),
      });
      mocks.user.getByEmail.mockResolvedValue(void 0);
      mocks.user.getAdmin.mockResolvedValue(UserFactory.create({ isAdmin: true }));
      mocks.user.getByOAuthId.mockResolvedValue(void 0);
      mocks.user.create.mockResolvedValue(UserFactory.create({ oauthId: 'oauth-id' }));
      mocks.session.create.mockResolvedValue(SessionFactory.create());

      await sut.callback(
        { url: 'http://immich/auth/login?code=abc123', state: 'xyz789', codeVerifier: 'foo' },
        {},
        loginDetails,
      );

      // D5: the claim is decimal GB
      expect(mocks.user.create).toHaveBeenCalledWith(expect.objectContaining({ quotaSizeInBytes: 5_000_000_000 }));
    });

    it('should sync the profile picture', async () => {
      const fileId = newUuid();
      const user = UserFactory.create({ oauthId: 'oauth-id' });
      const profile = OAuthProfileFactory.create({ picture: 'https://auth.example.com/profiles/1.jpg' });
      const pictureBytes = new Uint8Array([1, 2, 3, 4, 5]);

      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.oauthEnabled);
      mocks.oauth.getProfileAndOAuthSid.mockResolvedValue({ profile });
      mocks.user.getByOAuthId.mockResolvedValue(user);
      mocks.crypto.randomUUID.mockReturnValue(fileId);
      mocks.oauth.getProfilePicture.mockResolvedValue(pictureBytes.buffer);
      mocks.user.update.mockResolvedValue(user);
      mocks.session.create.mockResolvedValue(SessionFactory.create());

      await sut.callback(
        { url: 'http://immich/auth/login?code=abc123', state: 'xyz789', codeVerifier: 'foo' },
        {},
        loginDetails,
      );

      expect(mocks.user.update).toHaveBeenCalledWith(user.id, {
        profileImagePath: expect.stringContaining(`/data/profile/${user.id}/${fileId}.webp`),
        profileImageAssetId: null,
        profileChangedAt: expect.any(Date),
      });
      expect(mocks.oauth.getProfilePicture).toHaveBeenCalledWith(profile.picture);
      expect(mocks.media.generateThumbnail).toHaveBeenCalledWith(
        Buffer.from(pictureBytes.buffer, pictureBytes.byteOffset, pictureBytes.byteLength),
        expect.objectContaining({ format: 'webp', processInvalidImages: false }),
        expect.stringContaining(`/data/profile/${user.id}/${fileId}.webp`),
      );
    });

    it('should not update the user when thumbnail processing fails on the OAuth picture', async () => {
      const user = UserFactory.create({ oauthId: 'oauth-id' });
      const profile = OAuthProfileFactory.create({ picture: 'https://auth.example.com/profiles/1.jpg' });

      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.oauthEnabled);
      mocks.oauth.getProfileAndOAuthSid.mockResolvedValue({ profile });
      mocks.user.getByOAuthId.mockResolvedValue(user);
      mocks.oauth.getProfilePicture.mockResolvedValue(new Uint8Array([1, 2, 3, 4, 5]).buffer);
      mocks.media.generateThumbnail.mockRejectedValue(new Error('not an image'));
      mocks.session.create.mockResolvedValue(SessionFactory.create());

      await expect(
        sut.callback(
          { url: 'http://immich/auth/login?code=abc123', state: 'xyz789', codeVerifier: 'foo' },
          {},
          loginDetails,
        ),
      ).resolves.toBeDefined();

      expect(mocks.user.update).not.toHaveBeenCalled();
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });

    it('should not sync the profile picture if the user already has one', async () => {
      const oauthId = 'oauth-id';
      const user = UserFactory.create({ oauthId, profileImagePath: 'not-empty' });

      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.oauthEnabled);
      mocks.oauth.getProfileAndOAuthSid.mockResolvedValue({
        profile: OAuthProfileFactory.create({
          sub: oauthId,
          email: user.email,
          picture: 'https://auth.example.com/profiles/1.jpg',
        }),
      });
      mocks.user.getByOAuthId.mockResolvedValue(user);
      mocks.user.update.mockResolvedValue(user);
      mocks.session.create.mockResolvedValue(SessionFactory.create());

      await sut.callback(
        { url: 'http://immich/auth/login?code=abc123', state: 'xyz789', codeVerifier: 'foo' },
        {},
        loginDetails,
      );

      expect(mocks.user.update).not.toHaveBeenCalled();
      expect(mocks.oauth.getProfilePicture).not.toHaveBeenCalled();
    });

    it('should only allow "admin" and "user" for the role claim', async () => {
      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.oauthWithAutoRegister);
      mocks.oauth.getProfileAndOAuthSid.mockResolvedValue({
        profile: OAuthProfileFactory.create({ frameleaf_role: 'foo' }),
      });
      mocks.user.getByEmail.mockResolvedValue(void 0);
      mocks.user.getAdmin.mockResolvedValue(UserFactory.create({ isAdmin: true }));
      mocks.user.getByOAuthId.mockResolvedValue(void 0);
      mocks.user.create.mockResolvedValue(UserFactory.create({ oauthId: 'oauth-id' }));
      mocks.session.create.mockResolvedValue(SessionFactory.create());

      await sut.callback(
        { url: 'http://immich/auth/login?code=abc123', state: 'xyz789', codeVerifier: 'foo' },
        {},
        loginDetails,
      );

      expect(mocks.user.create).toHaveBeenCalledWith(expect.objectContaining({ isAdmin: false }));
    });

    it('should create an admin user if the role claim is set to admin', async () => {
      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.oauthWithAutoRegister);
      mocks.oauth.getProfileAndOAuthSid.mockResolvedValue({
        profile: OAuthProfileFactory.create({ frameleaf_role: 'admin' }),
      });
      mocks.user.getByEmail.mockResolvedValue(void 0);
      mocks.user.getByOAuthId.mockResolvedValue(void 0);
      mocks.user.create.mockResolvedValue(UserFactory.create({ oauthId: 'oauth-id' }));
      mocks.session.create.mockResolvedValue(SessionFactory.create());

      await sut.callback(
        { url: 'http://immich/auth/login?code=abc123', state: 'xyz789', codeVerifier: 'foo' },
        {},
        loginDetails,
      );

      expect(mocks.user.create).toHaveBeenCalledWith(expect.objectContaining({ isAdmin: true }));
    });

    it('should accept a custom role claim', async () => {
      mocks.systemMetadata.get.mockResolvedValue({
        oauth: { ...systemConfigStub.oauthWithAutoRegister.oauth, roleClaim: 'my_role' },
      });
      mocks.oauth.getProfileAndOAuthSid.mockResolvedValue({
        profile: OAuthProfileFactory.create({ my_role: 'admin' }),
      });
      mocks.user.getByEmail.mockResolvedValue(void 0);
      mocks.user.getByOAuthId.mockResolvedValue(void 0);
      mocks.user.create.mockResolvedValue(UserFactory.create({ oauthId: 'oauth-id' }));
      mocks.session.create.mockResolvedValue(SessionFactory.create());

      await sut.callback(
        { url: 'http://immich/auth/login?code=abc123', state: 'xyz789', codeVerifier: 'foo' },
        {},
        loginDetails,
      );

      expect(mocks.user.create).toHaveBeenCalledWith(expect.objectContaining({ isAdmin: true }));
    });

    it('should create an admin user if the role claim is an array containing admin', async () => {
      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.oauthWithAutoRegister);
      mocks.oauth.getProfileAndOAuthSid.mockResolvedValue({
        profile: OAuthProfileFactory.create({ frameleaf_role: ['user', 'admin'] }),
      });
      mocks.user.getByEmail.mockResolvedValue(void 0);
      mocks.user.getByOAuthId.mockResolvedValue(void 0);
      mocks.user.create.mockResolvedValue(UserFactory.create({ oauthId: 'oauth-id' }));
      mocks.session.create.mockResolvedValue(SessionFactory.create());

      await sut.callback(
        { url: 'http://immich/auth/login?code=abc123', state: 'xyz789', codeVerifier: 'foo' },
        {},
        loginDetails,
      );

      expect(mocks.user.create).toHaveBeenCalledWith(expect.objectContaining({ isAdmin: true }));
    });

    it('should create a standard user if the role claim is an array containing only user', async () => {
      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.oauthWithAutoRegister);
      mocks.oauth.getProfileAndOAuthSid.mockResolvedValue({
        profile: OAuthProfileFactory.create({ frameleaf_role: ['user'] }),
      });
      mocks.user.getByEmail.mockResolvedValue(void 0);
      mocks.user.getByOAuthId.mockResolvedValue(void 0);
      mocks.user.getAdmin.mockResolvedValue(UserFactory.create({ isAdmin: true }));
      mocks.user.create.mockResolvedValue(UserFactory.create({ oauthId: 'oauth-id' }));
      mocks.session.create.mockResolvedValue(SessionFactory.create());

      await sut.callback(
        { url: 'http://immich/auth/login?code=abc123', state: 'xyz789', codeVerifier: 'foo' },
        {},
        loginDetails,
      );

      expect(mocks.user.create).toHaveBeenCalledWith(expect.objectContaining({ isAdmin: false }));
    });

    it('should promote an existing user to admin if the role claim contains admin on login', async () => {
      const oauthId = 'oauth-id';
      const user = UserFactory.create({ isAdmin: false, oauthId });

      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.oauthEnabled);
      mocks.oauth.getProfileAndOAuthSid.mockResolvedValue({
        profile: OAuthProfileFactory.create({ sub: oauthId, frameleaf_role: 'admin' }),
      });
      mocks.user.getByOAuthId.mockResolvedValue(user);
      mocks.user.update.mockResolvedValue({ ...user, isAdmin: true });
      mocks.session.create.mockResolvedValue(SessionFactory.create());

      await sut.callback(
        { url: 'http://immich/auth/login?code=abc123', state: 'xyz789', codeVerifier: 'foo' },
        {},
        loginDetails,
      );

      expect(mocks.user.update).toHaveBeenCalledWith(user.id, { isAdmin: true });
    });

    it('should demote an existing admin if the role claim only contains user on login', async () => {
      const oauthId = 'oauth-id';
      const user = UserFactory.create({ isAdmin: true, oauthId });

      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.oauthEnabled);
      mocks.oauth.getProfileAndOAuthSid.mockResolvedValue({
        profile: OAuthProfileFactory.create({ sub: oauthId, frameleaf_role: ['user'] }),
      });
      mocks.user.getByOAuthId.mockResolvedValue(user);
      mocks.user.update.mockResolvedValue({ ...user, isAdmin: false });
      mocks.session.create.mockResolvedValue(SessionFactory.create());

      await sut.callback(
        { url: 'http://immich/auth/login?code=abc123', state: 'xyz789', codeVerifier: 'foo' },
        {},
        loginDetails,
      );

      expect(mocks.user.update).toHaveBeenCalledWith(user.id, { isAdmin: false });
    });

    it('should not change isAdmin for an existing user if the role claim is blank', async () => {
      const oauthId = 'oauth-id';
      const user = UserFactory.create({ isAdmin: true, oauthId });

      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.oauthEnabled);
      mocks.oauth.getProfileAndOAuthSid.mockResolvedValue({
        profile: OAuthProfileFactory.create({ sub: oauthId }),
      });
      mocks.user.getByOAuthId.mockResolvedValue(user);
      mocks.session.create.mockResolvedValue(SessionFactory.create());

      await sut.callback(
        { url: 'http://immich/auth/login?code=abc123', state: 'xyz789', codeVerifier: 'foo' },
        {},
        loginDetails,
      );

      expect(mocks.user.update).not.toHaveBeenCalled();
    });

    it('should re-evaluate the role claim for a user linked by email', async () => {
      const user = UserFactory.create({ isAdmin: false });
      const profile = OAuthProfileFactory.create({ frameleaf_role: 'admin' });

      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.oauthEnabled);
      mocks.oauth.getProfileAndOAuthSid.mockResolvedValue({ profile });
      mocks.user.getByEmail.mockResolvedValue(user);
      mocks.user.update.mockResolvedValueOnce({ ...user, oauthId: profile.sub });
      mocks.user.update.mockResolvedValueOnce({ ...user, oauthId: profile.sub, isAdmin: true });
      mocks.session.create.mockResolvedValue(SessionFactory.create());

      await sut.callback(
        { url: 'http://immich/auth/login?code=abc123', state: 'xyz789', codeVerifier: 'foobar' },
        {},
        loginDetails,
      );

      expect(mocks.user.update).toHaveBeenCalledWith(user.id, { oauthId: profile.sub });
      expect(mocks.user.update).toHaveBeenCalledWith(user.id, { isAdmin: true });
    });
  });

  describe('link', () => {
    it('should link an account', async () => {
      const user = UserFactory.create();
      const auth = AuthFactory.from(user).apiKey({ permissions: [] }).build();
      const profile = OAuthProfileFactory.create();

      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.enabled);
      mocks.oauth.getProfileAndOAuthSid.mockResolvedValue({ profile });
      mocks.user.update.mockResolvedValue(user);

      await sut.link(
        auth,
        { url: 'http://immich/user-settings?code=abc123', state: 'xyz789', codeVerifier: 'foo' },
        {},
      );

      expect(mocks.user.update).toHaveBeenCalledWith(auth.user.id, { oauthId: profile.sub });
    });

    it('should link an account and update the session with the oauthSid', async () => {
      const user = UserFactory.create();
      const session = SessionFactory.create();
      const auth = AuthFactory.from(user).session(session).build();

      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.enabled);
      mocks.oauth.getProfileAndOAuthSid.mockResolvedValue({
        profile: { sub: 'sub' },
        sid: session.oauthSid ?? undefined,
        idToken: session.oauthBearerToken ?? undefined,
      });
      mocks.user.update.mockResolvedValue(user);
      mocks.session.update.mockResolvedValue(session);

      await sut.link(
        auth,
        { url: 'http://immich/user-settings?code=abc123', state: 'xyz789', codeVerifier: 'foo' },
        {},
      );

      expect(mocks.session.update).toHaveBeenCalledWith(session.id, {
        oauthSid: session.oauthSid,
        oauthBearerToken: session.oauthBearerToken,
      });
      expect(mocks.user.update).toHaveBeenCalledWith(auth.user.id, { oauthId: 'sub' });
    });

    it('should not link an already linked oauth.sub', async () => {
      const authUser = UserFactory.create();
      const authApiKey = ApiKeyFactory.create({ permissions: [] });
      const auth = { user: authUser, apiKey: authApiKey };

      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.enabled);
      mocks.oauth.getProfileAndOAuthSid.mockResolvedValue({ profile: OAuthProfileFactory.create() });
      mocks.user.getByOAuthId.mockResolvedValue({ id: 'other-user' } as UserAdmin);

      await expect(
        sut.link(auth, { url: 'http://immich/user-settings?code=abc123', state: 'xyz789', codeVerifier: 'foo' }, {}),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.user.update).not.toHaveBeenCalled();
    });
  });

  describe('unlink', () => {
    it('should unlink an account', async () => {
      const user = UserFactory.create();
      const auth = AuthFactory.from(user).apiKey({ permissions: [] }).build();

      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.enabled);
      mocks.user.update.mockResolvedValue(user);

      await sut.unlink(auth);

      expect(mocks.user.update).toHaveBeenCalledWith(auth.user.id, { oauthId: null });
    });

    it('should unlink an account and remove the OAuth data from the session', async () => {
      const user = UserFactory.create();
      const session = SessionFactory.create();
      const auth = AuthFactory.from(user).session(session).build();

      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.enabled);
      mocks.session.update.mockResolvedValue(session);
      mocks.user.update.mockResolvedValue(user);

      await sut.unlink(auth);

      expect(mocks.session.update).toHaveBeenCalledWith(session.id, { oauthSid: null, oauthBearerToken: null });
      expect(mocks.user.update).toHaveBeenCalledWith(auth.user.id, { oauthId: null });
    });
  });

  describe('setupPinCode', () => {
    it('should setup a PIN code', async () => {
      const user = UserFactory.create();
      const auth = AuthFactory.create(user);
      const dto = { pinCode: '123456' };

      mocks.user.getForPinCode.mockResolvedValue({ pinCode: null, password: '' });
      mocks.user.setPinCodeAndLockSessions.mockResolvedValue(true);

      await sut.setupPinCode(auth, dto);

      expect(mocks.user.getForPinCode).toHaveBeenCalledWith(user.id);
      expect(mocks.crypto.hashBcrypt).toHaveBeenCalledWith('123456', SALT_ROUNDS);
      expect(mocks.user.setPinCodeAndLockSessions).toHaveBeenCalledWith(
        user.id,
        { pinCode: null, password: '' },
        expect.any(String),
      );
    });

    it('should fail if the user already has a PIN code', async () => {
      const user = UserFactory.create();
      const auth = AuthFactory.create(user);

      mocks.user.getForPinCode.mockResolvedValue({ pinCode: '123456 (hashed)', password: '' });

      await expect(sut.setupPinCode(auth, { pinCode: '123456' })).rejects.toThrow('User already has a PIN code');
    });
  });

  it('shares PIN attempt backoff across change, reset and unlock', async () => {
    const auth = AuthFactory.from().session().build();
    mocks.user.getForPinCode.mockResolvedValue({ pinCode: '123456 (hashed)', password: '' });
    mocks.crypto.compareBcrypt.mockResolvedValue(false);
    for (let attempt = 0; attempt < 5; attempt++) {
      await expect(sut.changePinCode(auth, { pinCode: '000000', newPinCode: '654321' })).rejects.toThrow(
        'Wrong PIN code',
      );
    }
    await expect(sut.resetPinCode(auth, { pinCode: '123456' })).rejects.toThrow('Too many failed PIN attempts');
    await expect(sut.unlockSession(auth, { pinCode: '123456' })).rejects.toThrow('Too many failed PIN attempts');
    expect(mocks.user.setPinCodeAndLockSessions).not.toHaveBeenCalled();
  });

  it('counts concurrent PIN guesses and refuses pending checks once the account is locked', async () => {
    const auth = AuthFactory.from().session().build();
    const { promise: credentials, resolve } = Promise.withResolvers<{ pinCode: string; password: string }>();
    mocks.user.getForPinCode.mockReturnValue(credentials);
    mocks.crypto.compareBcrypt.mockResolvedValue(false);
    const attempts = Array.from({ length: 30 }, () =>
      sut.changePinCode(auth, { pinCode: '000000', newPinCode: '654321' }),
    );
    const results = Promise.allSettled(attempts);
    resolve({ pinCode: '123456 (hashed)', password: '' });
    const outcomes = await results;
    expect(
      outcomes.filter((outcome) => outcome.status === 'rejected' && outcome.reason.message === 'Wrong PIN code'),
    ).toHaveLength(5);
    expect(
      outcomes.filter(
        (outcome) => outcome.status === 'rejected' && outcome.reason.message.includes('Too many failed PIN attempts'),
      ),
    ).toHaveLength(25);
    expect(mocks.crypto.compareBcrypt).toHaveBeenCalledTimes(5);
    await expect(sut.resetPinCode(auth, { pinCode: '123456' })).rejects.toThrow('Too many failed PIN attempts');
    expect(mocks.user.setPinCodeAndLockSessions).not.toHaveBeenCalled();
  });

  it('serializes pending PIN checks per account while allowing a different account to proceed', async () => {
    const auth = AuthFactory.from().session().build();
    const other = AuthFactory.from().session().build();
    const comparison = Promise.withResolvers<boolean>();
    mocks.user.getForPinCode.mockResolvedValue({ pinCode: 'stored-pin', password: '' });
    mocks.user.setPinCodeAndLockSessions.mockResolvedValue(true);
    mocks.crypto.compareBcrypt.mockImplementation((input) =>
      input === '111111' ? Promise.resolve(true) : comparison.promise,
    );
    const first = sut.changePinCode(auth, { pinCode: '000000', newPinCode: '654321' });
    const outcomes = Promise.allSettled([first, sut.resetPinCode(auth, { pinCode: '000000' })]);

    await sut.resetPinCode(other, { pinCode: '111111' });
    expect(mocks.crypto.compareBcrypt).toHaveBeenCalledTimes(2);
    expect(mocks.user.setPinCodeAndLockSessions).toHaveBeenCalledExactlyOnceWith(
      other.user.id,
      expect.anything(),
      null,
    );
    comparison.resolve(false);
    expect((await outcomes).map((outcome) => outcome.status)).toEqual(['rejected', 'rejected']);
    expect(mocks.crypto.compareBcrypt).toHaveBeenCalledTimes(3);
    await sut.resetPinCode(auth, { pinCode: '111111' });
    expect(mocks.user.setPinCodeAndLockSessions).toHaveBeenCalledTimes(2);
  });

  describe('unlockSession', () => {
    it('should unlock the session for sixty minutes', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-05-08T12:00:00.000Z'));
      const user = UserFactory.create();
      const auth = AuthFactory.from(user).session().build();

      mocks.user.getForPinCode.mockResolvedValue({ pinCode: '123456 (hashed)', password: '' });
      mocks.crypto.compareBcrypt.mockImplementation((a, b) => Promise.resolve(`${a} (hashed)` === b));
      mocks.session.elevate.mockResolvedValue(true);

      await sut.unlockSession(auth, { pinCode: '123456' });

      // conditional on the credentials the check read (FL-34)
      expect(mocks.session.elevate).toHaveBeenCalledWith(
        auth.session!.id,
        user.id,
        { pinCode: '123456 (hashed)', password: '' },
        new Date('2026-05-08T13:00:00.000Z'),
      );
      vi.useRealTimers();
    });

    it('unlocks for the account’s "Lock again after" choice (FL-517)', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-05-08T12:00:00.000Z'));
      const user = UserFactory.create();
      const auth = AuthFactory.from(user).session().build();

      mocks.user.getForPinCode.mockResolvedValue({ pinCode: '123456 (hashed)', password: '' });
      mocks.crypto.compareBcrypt.mockImplementation((a, b) => Promise.resolve(`${a} (hashed)` === b));
      mocks.session.elevate.mockResolvedValue(true);
      mocks.user.getMetadata.mockResolvedValue([
        { key: UserMetadataKey.Preferences, value: { lockedPin: { relockMinutes: 15 } } },
      ]);

      await sut.unlockSession(auth, { pinCode: '123456' });

      expect(mocks.session.elevate).toHaveBeenCalledWith(
        auth.session!.id,
        user.id,
        { pinCode: '123456 (hashed)', password: '' },
        new Date('2026-05-08T12:15:00.000Z'),
      );
      vi.useRealTimers();
    });

    it('does not elevate when the PIN or password changed after the check (FL-34)', async () => {
      const auth = AuthFactory.from().session().build();
      mocks.user.getForPinCode.mockResolvedValue({ pinCode: '123456 (hashed)', password: '' });
      mocks.crypto.compareBcrypt.mockImplementation((a, b) => Promise.resolve(`${a} (hashed)` === b));
      mocks.session.elevate.mockResolvedValue(false);

      await expect(sut.unlockSession(auth, { pinCode: '123456' })).rejects.toBeInstanceOf(UnauthorizedException);
      expect(mocks.session.update).not.toHaveBeenCalled();
    });

    it('should throttle repeated PIN failures and reset the count after a successful unlock', async () => {
      vi.useFakeTimers();
      const auth = AuthFactory.from().session().build();
      mocks.user.getForPinCode.mockResolvedValue({ pinCode: '123456 (hashed)', password: '' });
      mocks.crypto.compareBcrypt.mockImplementation((a, b) => Promise.resolve(`${a} (hashed)` === b));
      mocks.session.elevate.mockResolvedValue(true);

      for (let attempt = 0; attempt < 5; attempt++) {
        await expect(sut.unlockSession(auth, { pinCode: '000000' })).rejects.toBeInstanceOf(BadRequestException);
      }
      await expect(sut.unlockSession(auth, { pinCode: '123456' })).rejects.toThrow('Too many failed PIN attempts');
      expect(mocks.user.getForPinCode).toHaveBeenCalledTimes(5);
      expect(mocks.session.elevate).not.toHaveBeenCalled();

      vi.advanceTimersByTime(60_001);
      await sut.unlockSession(auth, { pinCode: '123456' });
      await expect(sut.unlockSession(auth, { pinCode: '000000' })).rejects.toBeInstanceOf(BadRequestException);
      await expect(sut.unlockSession(auth, { pinCode: '123456' })).resolves.toBeUndefined();
    });

    it('should reject unlock without a session token', async () => {
      const user = UserFactory.create();

      await expect(sut.unlockSession(AuthFactory.create(user), { pinCode: '123456' })).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });
  });

  describe('lockSession', () => {
    it('does not announce a lock before it is persisted', async () => {
      const auth = AuthFactory.from().session().build();
      mocks.session.update.mockRejectedValue(new Error('write failed'));

      await expect(sut.lockSession(auth)).rejects.toThrow('write failed');

      expect(mocks.websocket.clientSend).not.toHaveBeenCalled();
    });

    it('should clear elevated access immediately', async () => {
      const user = UserFactory.create();
      const auth = AuthFactory.from(user).session({ hasElevatedPermission: true }).build();
      mocks.session.update.mockResolvedValue(SessionFactory.create());

      await sut.lockSession(auth);

      expect(mocks.session.update).toHaveBeenCalledWith(auth.session!.id, { pinExpiresAt: null });
      // only this session's other tabs are told (FL-34)
      expect(mocks.websocket.clientSend).toHaveBeenCalledWith('on_session_lock', auth.session!.id);
    });
  });

  describe('changePinCode', () => {
    it('should change the PIN code', async () => {
      const user = UserFactory.create();
      const auth = AuthFactory.create(user);
      const dto = { pinCode: '123456', newPinCode: '012345' };

      mocks.user.getForPinCode.mockResolvedValue({ pinCode: '123456 (hashed)', password: '' });
      mocks.user.setPinCodeAndLockSessions.mockResolvedValue(true);
      mocks.crypto.compareBcrypt.mockImplementation((a, b) => Promise.resolve(`${a} (hashed)` === b));
      mocks.session.lockAll.mockResolvedValue();

      await sut.changePinCode(auth, dto);

      expect(mocks.crypto.compareBcrypt).toHaveBeenCalledWith('123456', '123456 (hashed)');
      expect(mocks.user.setPinCodeAndLockSessions).toHaveBeenCalledWith(
        user.id,
        { pinCode: '123456 (hashed)', password: '' },
        '012345 (hashed)',
      );
      // an elevation granted by the old PIN ends with it, in every session (FL-34)
      expect(mocks.session.lockAll).not.toHaveBeenCalled();
      expect(mocks.websocket.clientSend).toHaveBeenCalledWith('on_session_lock', user.id);
    });

    it('should fail if the PIN code does not match', async () => {
      const user = UserFactory.create();
      mocks.user.getForPinCode.mockResolvedValue({ pinCode: '123456 (hashed)', password: '' });
      mocks.crypto.compareBcrypt.mockImplementation((a, b) => Promise.resolve(`${a} (hashed)` === b));

      await expect(
        sut.changePinCode(AuthFactory.create(user), { pinCode: '000000', newPinCode: '012345' }),
      ).rejects.toThrow('Wrong PIN code');
    });
  });

  describe('resetPinCode', () => {
    it('should reset the PIN code', async () => {
      const currentSession = SessionFactory.create();
      const user = UserFactory.create();
      mocks.user.getForPinCode.mockResolvedValue({ pinCode: '123456 (hashed)', password: '' });
      mocks.crypto.compareBcrypt.mockImplementation((a, b) => Promise.resolve(`${a} (hashed)` === b));
      mocks.session.lockAll.mockResolvedValue(void 0);
      mocks.session.update.mockResolvedValue(currentSession);
      mocks.user.setPinCodeAndLockSessions.mockResolvedValue(true);

      await sut.resetPinCode(AuthFactory.create(user), { pinCode: '123456' });

      expect(mocks.user.setPinCodeAndLockSessions).toHaveBeenCalledWith(
        user.id,
        { pinCode: '123456 (hashed)', password: '' },
        null,
      );
      expect(mocks.session.lockAll).not.toHaveBeenCalled();
      expect(mocks.websocket.clientSend).toHaveBeenCalledWith('on_session_lock', user.id);
    });

    it('should throw if the PIN code does not match', async () => {
      const user = UserFactory.create();
      mocks.user.getForPinCode.mockResolvedValue({ pinCode: '123456 (hashed)', password: '' });
      mocks.crypto.compareBcrypt.mockImplementation((a, b) => Promise.resolve(`${a} (hashed)` === b));

      await expect(sut.resetPinCode(AuthFactory.create(user), { pinCode: '000000' })).rejects.toThrow('Wrong PIN code');
    });
  });

  it.each(['setup', 'reset', 'change'] as const)('refuses stale %s credentials without a lock event', async (kind) => {
    const user = UserFactory.create();
    const auth = AuthFactory.create(user);
    mocks.user.getForPinCode.mockResolvedValue({ pinCode: kind === 'setup' ? null : '123456 (hashed)', password: '' });
    mocks.crypto.compareBcrypt.mockImplementation((a, b) => Promise.resolve(`${a} (hashed)` === b));
    mocks.user.setPinCodeAndLockSessions.mockResolvedValue(false);
    const mutation =
      kind === 'setup'
        ? sut.setupPinCode(auth, { pinCode: '123456' })
        : kind === 'reset'
          ? sut.resetPinCode(auth, { pinCode: '123456' })
          : sut.changePinCode(auth, { pinCode: '123456', newPinCode: '012345' });
    await expect(mutation).rejects.toThrow('Your PIN or password changed; try again');
    expect(mocks.user.update).not.toHaveBeenCalled();
    expect(mocks.session.lockAll).not.toHaveBeenCalled();
    expect(mocks.websocket.clientSend).not.toHaveBeenCalled();
  });

  it.each(['setup', 'reset', 'change'] as const)('does not emit a lock event after %s rollback', async (kind) => {
    const user = UserFactory.create();
    const auth = AuthFactory.create(user);
    mocks.user.getForPinCode.mockResolvedValue({ pinCode: kind === 'setup' ? null : '123456 (hashed)', password: '' });
    mocks.crypto.compareBcrypt.mockImplementation((a, b) => Promise.resolve(`${a} (hashed)` === b));
    mocks.user.setPinCodeAndLockSessions.mockRejectedValue(new Error('transaction rolled back'));
    const mutation =
      kind === 'setup'
        ? sut.setupPinCode(auth, { pinCode: '123456' })
        : kind === 'reset'
          ? sut.resetPinCode(auth, { pinCode: '123456' })
          : sut.changePinCode(auth, { pinCode: '123456', newPinCode: '012345' });
    await expect(mutation).rejects.toThrow('transaction rolled back');
    expect(mocks.websocket.clientSend).not.toHaveBeenCalled();
  });

  describe('remote access (FL-161)', () => {
    const user = UserFactory.create();
    // how the session under test was made; these tests stand for sessions that predate the unified rule
    let signIn: { source: string; methods: string[]; level: string; legacy: boolean } | null = null;
    const sessionRow = () => ({
      id: 'session-1',
      updatedAt: new Date(),
      user,
      pinExpiresAt: null,
      appVersion: null,
      oauthSid: null,
      signIn,
    });
    const sessionRequest = (via: 'lan' | 'wan' | 'relay' | null) => ({
      headers: { authorization: 'Bearer auth_token' },
      queryParams: {},
      metadata: { adminRoute: false, sharedLinkRoute: false, uri: '/api/assets', via },
    });
    const allowPassword = () =>
      mocks.systemMetadata.get.mockImplementation((key) =>
        Promise.resolve(
          (key === SystemMetadataKey.SystemConfig
            ? { frameleafCloud: { remoteAccess: { allowOriginalsOverRelay: false, allowPasswordOverRelay: true } } }
            : null) as never,
        ),
      );
    const refusedWith = async (promise: Promise<unknown>, code: string) => {
      const error = await promise.then(() => null).catch((error_: unknown) => error_);
      expect(error).toBeInstanceOf(ForbiddenException);
      expect((error as ForbiddenException).getResponse()).toMatchObject({ code, statusCode: 403 });
    };
    const signInRequired = (promise: Promise<unknown>) => refusedWith(promise, 'frameleaf_sign_in_required');

    describe('authenticate', () => {
      it.each([null, 'lan'] as const)('never checks a request that arrived %s', async (via) => {
        mocks.session.getByToken.mockImplementation(() => Promise.resolve(sessionRow() as never));

        await expect(sut.authenticate(sessionRequest(via))).resolves.toMatchObject({ user });
        expect(mocks.frameleafAccount.getLinkByUser).not.toHaveBeenCalled();
      });

      it.each(['wan', 'relay'] as const)(
        'refuses a Frameleaf session whose tag was removed by unlinking, arriving %s',
        async (via) => {
          mocks.session.getByToken.mockImplementation(() => Promise.resolve(sessionRow() as never));
          signIn = { source: 'frameleaf', methods: [], level: 'basic', legacy: true };
          mocks.frameleafAccount.getSession.mockResolvedValue(undefined);
          mocks.systemMetadata.get.mockResolvedValue(null as never);

          await signInRequired(sut.authenticate(sessionRequest(via)));
        },
      );

      it.each(['wan', 'relay'] as const)('accepts a Frameleaf session arriving %s', async (via) => {
        mocks.session.getByToken.mockImplementation(() => Promise.resolve(sessionRow() as never));
        signIn = { source: 'frameleaf', methods: [], level: 'basic', legacy: true };
        mocks.frameleafAccount.getSession.mockResolvedValue({ sessionId: 'session-1', sub: 'fl-sub' } as never);

        await expect(sut.authenticate(sessionRequest(via))).resolves.toMatchObject({ user });
      });

      it('judges a session with no sign-in record as before: by its Frameleaf tag, then its passkey link', async () => {
        mocks.session.getByToken.mockImplementation(() => Promise.resolve(sessionRow() as never));
        signIn = null;
        mocks.frameleafAccount.getSession.mockResolvedValue({ sessionId: 'session-1', sub: 'fl-sub' } as never);
        await expect(sut.authenticate(sessionRequest('relay'))).resolves.toMatchObject({ user });

        mocks.frameleafAccount.getSession.mockResolvedValue(undefined);
        mocks.passkey.isPasskeySession.mockResolvedValue(true);
        await expect(sut.authenticate(sessionRequest('relay'))).resolves.toMatchObject({ user });

        mocks.passkey.isPasskeySession.mockResolvedValue(false);
        mocks.systemMetadata.get.mockResolvedValue(null as never);
        await signInRequired(sut.authenticate(sessionRequest('relay')));
      });

      it.each(['wan', 'relay'] as const)('refuses a password session arriving %s', async (via) => {
        mocks.session.getByToken.mockImplementation(() => Promise.resolve(sessionRow() as never));
        signIn = { source: 'local', methods: ['pwd'], level: 'basic', legacy: true };
        mocks.systemMetadata.get.mockResolvedValue(null as never);

        await signInRequired(sut.authenticate(sessionRequest(via)));
      });

      it('lets any valid session sign out over the relay', async () => {
        mocks.session.getByToken.mockImplementation(() => Promise.resolve(sessionRow() as never));
        signIn = { source: 'local', methods: ['pwd'], level: 'basic', legacy: true };

        await expect(
          sut.authenticate({
            ...sessionRequest('relay'),
            metadata: { ...sessionRequest('relay').metadata, uri: '/api/auth/logout', remoteSignInExempt: true },
          }),
        ).resolves.toMatchObject({ user });
      });

      it('accepts a password session over the relay when an administrator allowed passwords there', async () => {
        mocks.session.getByToken.mockImplementation(() => Promise.resolve(sessionRow() as never));
        signIn = { source: 'local', methods: ['pwd'], level: 'basic', legacy: true };
        allowPassword();

        await expect(sut.authenticate(sessionRequest('relay'))).resolves.toMatchObject({ user });
      });

      it.each(['wan', 'relay'] as const)('lets a public shared link through %s', async (via) => {
        mocks.sharedLink.getByKey.mockResolvedValue({ ...sharedLinkStub.valid, user } as any);

        await expect(
          sut.authenticate({
            headers: { 'x-immich-share-key': 'key' },
            queryParams: {},
            metadata: { adminRoute: false, sharedLinkRoute: true, uri: '/api/assets', via },
          }),
        ).resolves.toMatchObject({ sharedLink: expect.anything() });
      });

      it.each(['wan', 'relay'] as const)(
        'accepts an API key %s only when its owner is linked to a Frameleaf account',
        async (via) => {
          const apiKey = ApiKeyFactory.from({ permissions: [Permission.All] })
            .user(user)
            .build();
          mocks.apiKey.getKey.mockResolvedValue(apiKey);
          const request = {
            headers: { 'x-api-key': 'auth_token' },
            queryParams: {},
            metadata: { adminRoute: false, sharedLinkRoute: false, uri: '/api/assets', via },
          };

          mocks.frameleafAccount.getLinkByUser.mockResolvedValueOnce(undefined);
          await signInRequired(sut.authenticate(request));

          mocks.frameleafAccount.getLinkByUser.mockResolvedValueOnce({ userId: user.id, sub: 'fl-sub' } as never);
          await expect(sut.authenticate(request)).resolves.toMatchObject({ user, apiKey: expect.anything() });
          expect(mocks.frameleafAccount.getLinkByUser).toHaveBeenCalledWith(user.id);
        },
      );

      it('does not let an allowed password open API keys of unlinked owners', async () => {
        const apiKey = ApiKeyFactory.from({ permissions: [Permission.All] })
          .user(user)
          .build();
        mocks.apiKey.getKey.mockResolvedValue(apiKey);
        mocks.frameleafAccount.getLinkByUser.mockResolvedValue(undefined);
        allowPassword();

        await signInRequired(
          sut.authenticate({
            headers: { 'x-api-key': 'auth_token' },
            queryParams: {},
            metadata: { adminRoute: false, sharedLinkRoute: false, uri: '/api/assets', via: 'relay' },
          }),
        );
      });
    });

    describe('login', () => {
      it.each(['wan', 'relay'] as const)('refuses a password %s before looking anyone up', async (via) => {
        mocks.systemMetadata.get.mockResolvedValue(null as never);

        await signInRequired(sut.login(dto, { ...loginDetails, via }));
        expect(mocks.user.getByEmail).not.toHaveBeenCalled();
        expect(mocks.crypto.compareBcrypt).not.toHaveBeenCalled();
      });

      it('accepts a password over the relay when an administrator allowed it', async () => {
        const passwordUser = UserFactory.create({ password: 'immich_password' });
        mocks.user.getByEmail.mockResolvedValue(passwordUser);
        mocks.session.create.mockResolvedValue(SessionFactory.create());
        allowPassword();

        await expect(sut.login(dto, { ...loginDetails, via: 'relay' })).resolves.toMatchObject({
          userId: passwordUser.id,
        });
      });

      it.each([null, 'lan'] as const)('keeps password sign-in %s as it was', async (via) => {
        const passwordUser = UserFactory.create({ password: 'immich_password' });
        mocks.user.getByEmail.mockResolvedValue(passwordUser);
        mocks.session.create.mockResolvedValue(SessionFactory.create());

        await expect(sut.login(dto, { ...loginDetails, via })).resolves.toMatchObject({ userId: passwordUser.id });
      });
    });

    describe('requireOriginalTransfer', () => {
      it.each([null, undefined, 'lan', 'wan'] as const)('never refuses a transfer that arrived %s', async (via) => {
        await expect(sut.requireOriginalTransfer(via, '/api/assets/1/original')).resolves.toBeUndefined();
        expect(mocks.systemMetadata.get).not.toHaveBeenCalled();
      });

      it('refuses originals, archives and backups over the relay by default', async () => {
        mocks.systemMetadata.get.mockResolvedValue(null as never);

        await refusedWith(
          sut.requireOriginalTransfer('relay', '/api/download/archive'),
          'frameleaf_relay_originals_refused',
        );
      });

      it('allows them over the relay once an administrator did', async () => {
        mocks.systemMetadata.get.mockResolvedValue({
          frameleafCloud: { remoteAccess: { allowOriginalsOverRelay: true, allowPasswordOverRelay: false } },
        } as never);

        await expect(sut.requireOriginalTransfer('relay', '/api/download/archive')).resolves.toBeUndefined();
      });
    });

    describe('authenticateWebsocket', () => {
      const secret = 'edge-secret-0123456789abcdef';

      beforeEach(() => {
        mocks.config.getEnv.mockReturnValue({
          ...mocks.config.getEnv(),
          frameleafCloud: {
            ...mocks.config.getEnv().frameleafCloud,
            url: 'https://api.frameleaf.cloud',
            edge: { ...mocks.config.getEnv().frameleafCloud.edge, secret },
          },
        });
        mocks.systemMetadata.get.mockImplementation((key) =>
          Promise.resolve(
            (key === SystemMetadataKey.FrameleafCloudLink
              ? {
                  status: 'linked',
                  cloudUrl: 'https://api.frameleaf.cloud',
                  instanceId: 'instance-1',
                  services: { relayOrigin: 'https://r.k3v9.frameleaf.net' },
                }
              : null) as never,
          ),
        );
        mocks.session.getByToken.mockImplementation(() => Promise.resolve(sessionRow() as never));
        signIn = { source: 'frameleaf', methods: [], level: 'basic', legacy: true };
        mocks.frameleafAccount.getSession.mockResolvedValue({ sessionId: 'session-1', sub: 'fl-sub' } as never);
      });

      it('refuses a page from another origin before reading the session', async () => {
        await expect(
          sut.authenticateWebsocket({
            host: '192.168.1.10:2283',
            origin: 'https://evil.example',
            authorization: 'Bearer auth_token',
          }),
        ).rejects.toBeInstanceOf(ForbiddenException);
        expect(mocks.session.getByToken).not.toHaveBeenCalled();
      });

      it('accepts the same origin and the published relay name', async () => {
        await expect(
          sut.authenticateWebsocket({
            host: '192.168.1.10:2283',
            origin: 'http://192.168.1.10:2283',
            authorization: 'Bearer auth_token',
          }),
        ).resolves.toMatchObject({ auth: { user }, via: null });

        await expect(
          sut.authenticateWebsocket({
            host: '127.0.0.1:2283',
            origin: 'https://r.k3v9.frameleaf.net',
            authorization: 'Bearer auth_token',
            'x-frameleaf-via': 'relay',
            'x-frameleaf-via-auth': secret,
          }),
        ).resolves.toMatchObject({ auth: { user }, via: 'relay' });
      });

      it('applies the remote rule to a relayed handshake', async () => {
        signIn = { source: 'local', methods: ['pwd'], level: 'basic', legacy: true };

        await signInRequired(
          sut.authenticateWebsocket({
            host: '127.0.0.1:2283',
            origin: 'https://r.k3v9.frameleaf.net',
            authorization: 'Bearer auth_token',
            'x-frameleaf-via': 'relay',
            'x-frameleaf-via-auth': secret,
          }),
        );
      });

      it('refuses a via claim without the edge secret, never treating it as home', async () => {
        for (const claim of [
          { 'x-frameleaf-via': 'lan', 'x-frameleaf-via-auth': 'guess' },
          { 'x-frameleaf-via': 'lan' },
          { 'x-frameleaf-via-auth': secret },
        ]) {
          await expect(
            sut.authenticateWebsocket({ authorization: 'Bearer auth_token', ...claim }),
          ).rejects.toBeInstanceOf(ForbiddenException);
        }
        expect(mocks.session.getByToken).not.toHaveBeenCalled();
      });

      it('leaves a handshake without an origin (an app) to authentication', async () => {
        await expect(sut.authenticateWebsocket({ authorization: 'Bearer auth_token' })).resolves.toMatchObject({
          auth: { user },
        });
      });
    });
  });
  describe('Locked encryption (FL-721)', () => {
    const PIN = '123456';
    const pinKeyFile = async (userId: string, encrypting = true) => {
      const { publicKey, privateKey } = generateKeyPair();
      const file = await wrapKey(
        {
          format: 'frameleaf-locked-key/1',
          userId,
          label: 'Taylor',
          publicKey: publicKey.toString('base64'),
          mode: 'pin',
          encrypting,
          createdAt: '2026-10-31T00:00:00.000Z',
          updatedAt: '2026-10-31T00:00:00.000Z',
        },
        privateKey,
        'pin',
        PIN,
      );
      return { file, privateKey, publicKey };
    };
    const encryptionOn = (userId: string) =>
      mocks.lockedEncryption.get.mockResolvedValue({
        userId,
        mode: 'pin',
        status: 'on',
        askAgainHours: 72,
        recoveryKeyCreatedAt: new Date(),
        enabledAt: new Date(),
      });

    beforeEach(() => {
      mocks.user.getForPinCode.mockResolvedValue({ pinCode: `${PIN} (hashed)`, password: 'password (hashed)' });
      mocks.crypto.compareBcrypt.mockImplementation((a, b) => Promise.resolve(`${String(a)} (hashed)` === b));
      mocks.user.setPinCodeAndLockSessions.mockResolvedValue(true);
    });

    it('resetPinCode is refused with "use your recovery key" while encryption is on', async () => {
      const auth = AuthFactory.from().session().build();
      encryptionOn(auth.user.id);

      await expect(sut.resetPinCode(auth, { password: 'password' })).rejects.toThrow(ConflictException);
      await expect(sut.resetPinCode(auth, { password: 'password' })).rejects.toThrow(/recovery key/);
      expect(mocks.user.setPinCodeAndLockSessions).not.toHaveBeenCalled();
    });

    it('changePinCode in PIN mode re-wraps the key file', async () => {
      const auth = AuthFactory.from().session().build();
      encryptionOn(auth.user.id);
      const { file } = await pinKeyFile(auth.user.id);
      mocks.lockedKey.read.mockResolvedValue(file);

      await sut.changePinCode(auth, { pinCode: PIN, newPinCode: '654321' });

      expect(mocks.lockedKey.write).toHaveBeenCalledTimes(1);
      const written = mocks.lockedKey.write.mock.calls[0][0];
      expect(written.publicKey).toBe(file.publicKey);
      expect(written.format).toBe('frameleaf-locked-key/2');
      expect(written.wraps.find((wrap) => wrap.kind === 'pin')).toHaveProperty('pepper');
      await expect(unwrapKey(written, 'pin', '654321', { pepper: PIN_PEPPER })).resolves.toHaveLength(32);
      expect(mocks.user.setPinCodeAndLockSessions).toHaveBeenCalledWith(
        auth.user.id,
        expect.anything(),
        '654321 (hashed)',
      );
    }, 20_000);

    it('changePinCode puts the key file back when the PIN is not stored', async () => {
      const auth = AuthFactory.from().session().build();
      encryptionOn(auth.user.id);
      const { file } = await pinKeyFile(auth.user.id);
      let stored = file;
      mocks.lockedKey.read.mockImplementation(() => Promise.resolve(stored));
      mocks.lockedKey.write.mockImplementation((written) => {
        stored = written;
        return Promise.resolve();
      });
      mocks.user.setPinCodeAndLockSessions.mockResolvedValue(false);

      await expect(sut.changePinCode(auth, { pinCode: PIN, newPinCode: '654321' })).rejects.toThrow(
        UnauthorizedException,
      );
      expect(mocks.lockedKey.write).toHaveBeenLastCalledWith(file);
    }, 20_000);

    it('setupPinCode gives a person with no key file a PIN-only key pair (spec §4.1)', async () => {
      const auth = AuthFactory.from().session().build();
      mocks.user.getForPinCode.mockResolvedValue({ pinCode: null, password: 'password (hashed)' });
      mocks.user.get.mockResolvedValue({ name: 'Taylor' } as never);

      await sut.setupPinCode(auth, { pinCode: PIN });

      const written: LockedKeyFile = mocks.lockedKey.write.mock.calls[0][0];
      expect(written).toMatchObject({ userId: auth.user.id, mode: 'pin', encrypting: false });
      expect(written.format).toBe('frameleaf-locked-key/2');
      expect(written.wraps.find((wrap) => wrap.kind === 'pin')).toHaveProperty('pepper');
      await expect(unwrapKey(written, 'pin', PIN, { pepper: PIN_PEPPER })).resolves.toHaveLength(32);
    }, 20_000);

    it('unlockSession in PIN mode loads the key until pinExpiresAt', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-10-31T12:00:00.000Z'));
      const auth = AuthFactory.from().session().build();
      encryptionOn(auth.user.id);
      const { file } = await pinKeyFile(auth.user.id);
      mocks.lockedKey.read.mockResolvedValue(file);
      mocks.session.elevate.mockResolvedValue(true);
      mocks.session.getPinUnlockedUntil.mockResolvedValue(new Date('2026-10-31T13:00:00.000Z'));

      await sut.unlockSession(auth, { pinCode: PIN });

      expect(mocks.session.elevate).toHaveBeenCalledWith(
        auth.session!.id,
        auth.user.id,
        expect.anything(),
        new Date('2026-10-31T13:00:00.000Z'),
      );
      expect(lockedKeys.has(auth.user.id)).toBe(true);
      expect(lockedKeys.expiresAt(auth.user.id)).toEqual(new Date('2026-10-31T13:00:00.000Z'));
    }, 20_000);

    it('unlockSession still unlocks when the key file cannot be read', async () => {
      const auth = AuthFactory.from().session().build();
      mocks.lockedKey.read.mockRejectedValue(new SyntaxError('bad json'));
      mocks.lockedKey.exists.mockResolvedValue(true);
      mocks.session.elevate.mockResolvedValue(true);

      await expect(sut.unlockSession(auth, { pinCode: PIN })).resolves.toBeUndefined();
      expect(mocks.lockedKey.write).not.toHaveBeenCalled();
      expect(lockedKeys.has(auth.user.id)).toBe(false);
    });

    it('lockSession drops a PIN-mode key once no elevated session remains', async () => {
      const auth = AuthFactory.from().session().build();
      const { file, publicKey, privateKey } = await pinKeyFile(auth.user.id);
      lockedKeys.load(auth.user.id, publicKey, privateKey, new Date(Date.now() + 60 * 60 * 1000));
      mocks.lockedKey.read.mockResolvedValue(file);
      mocks.session.update.mockResolvedValue(SessionFactory.create());

      await sut.lockSession(auth);

      expect(lockedKeys.has(auth.user.id)).toBe(false);
    });

    it('lockSession still succeeds and drops the key when the key file cannot be read', async () => {
      const auth = AuthFactory.from().session().build();
      const { publicKey, privateKey } = await pinKeyFile(auth.user.id);
      lockedKeys.load(auth.user.id, publicKey, privateKey, new Date(Date.now() + 60 * 60 * 1000));
      mocks.lockedKey.read.mockRejectedValue(new SyntaxError('bad json'));
      mocks.lockedKey.exists.mockResolvedValue(true);
      mocks.session.update.mockResolvedValue(SessionFactory.create());

      await expect(sut.lockSession(auth)).resolves.toBeUndefined();
      expect(lockedKeys.has(auth.user.id)).toBe(false);
    });

    it('two PIN changes at once leave a key file the stored PIN opens', async () => {
      const auth = AuthFactory.from().session().build();
      encryptionOn(auth.user.id);
      let stored: LockedKeyFile = (await pinKeyFile(auth.user.id)).file;
      let pinHash = `${PIN} (hashed)`;
      mocks.lockedKey.read.mockImplementation(() => Promise.resolve(structuredClone(stored)));
      mocks.lockedKey.write.mockImplementation((file) => {
        stored = structuredClone(file);
        return Promise.resolve();
      });
      mocks.user.getForPinCode.mockImplementation(() => Promise.resolve({ pinCode: pinHash, password: '' }));
      mocks.user.setPinCodeAndLockSessions.mockImplementation((_id, verified, hashed) => {
        // conditional on the credentials the check read, as in the repository
        if (verified.pinCode !== pinHash) {
          return Promise.resolve(false);
        }
        pinHash = hashed!;
        return Promise.resolve(true);
      });

      const outcomes = await Promise.allSettled([
        sut.changePinCode(auth, { pinCode: PIN, newPinCode: '111111' }),
        sut.changePinCode(auth, { pinCode: PIN, newPinCode: '222222' }),
      ]);

      expect(outcomes.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
      const pin = pinHash.replace(' (hashed)', '');
      expect(['111111', '222222']).toContain(pin);
      expect(stored.format).toBe('frameleaf-locked-key/2');
      expect(stored.wraps.find((wrap) => wrap.kind === 'pin')).toHaveProperty('pepper');
      await expect(unwrapKey(stored, 'pin', pin, { pepper: PIN_PEPPER })).resolves.toHaveLength(32);
    }, 30_000);

    it('refreshPinExpiry extending an elevated session also extends the loaded key expiresAt', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-05-08T12:00:00.000Z'));
      const user = UserFactory.create();
      const { file, publicKey, privateKey } = await pinKeyFile(user.id);
      lockedKeys.load(user.id, publicKey, privateKey, new Date('2026-05-08T12:01:00.000Z'));
      mocks.lockedKey.read.mockResolvedValue(file);
      mocks.session.getByToken.mockResolvedValue({
        id: newUuid(),
        updatedAt: new Date('2026-05-08T12:00:00.000Z'),
        user,
        isPendingSyncReset: false,
        pinExpiresAt: new Date('2026-05-08T12:01:00.000Z'),
        appVersion: null,
        oauthSid: null,
      } as never);
      mocks.session.refreshPinExpiry.mockResolvedValue(true);

      await sut.authenticate({
        headers: { cookie: 'immich_access_token=auth_token' },
        queryParams: {},
        metadata: { adminRoute: false, sharedLinkRoute: false, uri: 'test' },
      });

      expect(lockedKeys.expiresAt(user.id)).toEqual(new Date('2026-05-08T13:00:00.000Z'));
    });
  });

  describe('account activity (FL-808)', () => {
    const details = {
      isSecure: true,
      clientIp: '203.0.113.77',
      deviceOS: 'iOS',
      deviceType: 'Safari',
      appVersion: null,
      via: 'relay' as const,
    };
    const device = { deviceOS: 'iOS', deviceType: 'Safari', via: 'relay', ipPrefix: '203.0.113.0/24' };

    it('keeps the activity address unknown if the request had no verified address', () => {
      expect(loginEventDetails({ ...details, securityClientIp: '' }).ipPrefix).toBeNull();
    });

    it('records one signed-in row with device and via', async () => {
      const user = UserFactory.create({ password: 'hash-password' });
      const session = SessionFactory.create({ userId: user.id });
      mocks.user.getByEmail.mockResolvedValue(user);
      mocks.session.create.mockResolvedValue(session);
      mocks.systemMetadata.get.mockResolvedValue({
        frameleafCloud: { remoteAccess: { allowPasswordOverRelay: true } },
      });

      await sut.login({ email: user.email, password: 'the-password' }, details);

      expect(mocks.accountEvent.create).toHaveBeenCalledTimes(1);
      expect(mocks.accountEvent.create).toHaveBeenCalledWith({
        userId: user.id,
        sessionId: session.id,
        action: 'signed-in',
        subject: user.name,
        detail: 'password',
        ...device,
      });
      expectNoSecretsInAccountEvents(mocks.accountEvent.create, ['the-password', 'hash-password', 'cmFuZG9tLWJ5dGVz']);
    });

    it('records one sign-in-failed row for a known account, none for an unknown email', async () => {
      const user = UserFactory.create({ password: 'hash-password' });
      mocks.systemMetadata.get.mockResolvedValue({
        frameleafCloud: { remoteAccess: { allowPasswordOverRelay: true } },
      });
      mocks.user.getByEmail.mockResolvedValueOnce(user);
      mocks.crypto.compareBcrypt.mockResolvedValueOnce(false);

      await expect(sut.login({ email: user.email, password: 'wrong-guess' }, details)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );

      expect(mocks.accountEvent.create).toHaveBeenCalledTimes(1);
      expect(mocks.accountEvent.create).toHaveBeenCalledWith({
        userId: user.id,
        action: 'sign-in-failed',
        subject: user.name,
        detail: 'password',
        ...device,
      });
      expectNoSecretsInAccountEvents(mocks.accountEvent.create, ['wrong-guess', 'hash-password']);

      mocks.user.getByEmail.mockResolvedValueOnce(void 0);
      mocks.crypto.compareBcrypt.mockResolvedValueOnce(false);
      await expect(sut.login({ email: 'nobody@example.test', password: 'x' }, details)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      expect(mocks.accountEvent.create).toHaveBeenCalledTimes(1);
    });

    it('records one signed-out row for the ended session', async () => {
      const auth = AuthFactory.from().session().build();
      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.enabled);
      mocks.session.get.mockResolvedValue({
        id: auth.session!.id,
        expiresAt: null,
        oauthBearerToken: 'id-token-secret',
        pinExpiresAt: null,
      });
      mocks.session.delete.mockResolvedValue();

      await sut.logout(auth, AuthType.Password);

      expect(mocks.accountEvent.create).toHaveBeenCalledTimes(1);
      expect(mocks.accountEvent.create).toHaveBeenCalledWith({
        userId: auth.user.id,
        sessionId: auth.session!.id,
        action: 'signed-out',
        subject: auth.user.name,
      });
      expectNoSecretsInAccountEvents(mocks.accountEvent.create, ['id-token-secret']);
    });

    it('records password and PIN changes without their values', async () => {
      const user = UserFactory.create();
      const auth = AuthFactory.create(user);
      mocks.user.getForChangePassword.mockResolvedValue({ id: user.id, password: 'hash-password' });
      mocks.user.update.mockResolvedValue(user);
      await sut.changePassword(auth, { password: 'old-password', newPassword: 'new-password' });

      mocks.user.getForPinCode.mockResolvedValue({ pinCode: null, password: '' });
      mocks.user.setPinCodeAndLockSessions.mockResolvedValue(true);
      await sut.setupPinCode(auth, { pinCode: '123456' });

      mocks.user.getForPinCode.mockResolvedValue({ pinCode: '123456 (hashed)', password: '' });
      mocks.crypto.compareBcrypt.mockImplementation((a, b) => Promise.resolve(`${a} (hashed)` === b));
      await sut.changePinCode(auth, { pinCode: '123456', newPinCode: '654321' });

      expect(mocks.accountEvent.create.mock.calls.map(([event]) => [event.action, event.detail])).toEqual([
        ['password-changed', undefined],
        ['pin-changed', 'set'],
        ['pin-changed', 'changed'],
      ]);
      expectNoSecretsInAccountEvents(mocks.accountEvent.create, [
        'old-password',
        'new-password',
        'hash-password',
        '123456',
        '654321',
      ]);
    });

    it('does not fail the change when the row cannot be written', async () => {
      const user = UserFactory.create();
      mocks.user.getForChangePassword.mockResolvedValue({ id: user.id, password: 'hash-password' });
      mocks.user.update.mockResolvedValue(user);
      mocks.accountEvent.create.mockRejectedValue(new Error('database down'));

      await expect(
        sut.changePassword(AuthFactory.create(user), { password: 'old-password', newPassword: 'new-password' }),
      ).resolves.toBeDefined();
    });
  });
});
