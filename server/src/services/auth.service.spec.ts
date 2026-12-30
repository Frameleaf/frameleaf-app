import { type LockedKeyFile, generateKeyPair, unwrapKey, wrapKey } from '@frameleaf/locked-crypto';
import { BadRequestException, ConflictException, ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { hash } from 'bcrypt';
import { DateTime } from 'luxon';
import type { IncomingHttpHeaders } from 'node:http';
import type { UserAdmin } from 'src/database.js';
import type { AuthDto, SignUpDto } from 'src/dtos/auth.dto.js';
import type { UserMetadataItem } from 'src/types.js';
import * as _mod1 from 'src/constants.js';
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
import * as _mod2 from 'test/factories/api-key.factory.js';
import * as _mod3 from 'test/factories/auth.factory.js';
import * as _mod4 from 'test/factories/oauth-profile.factory.js';
import * as _mod5 from 'test/factories/session.factory.js';
import * as _mod6 from 'test/factories/user.factory.js';
import * as _mod7 from 'test/fixtures/shared-link.stub.js';
import * as _mod8 from 'test/fixtures/system-config.stub.js';
import * as _mod9 from 'test/fixtures/user.stub.js';
import * as _mod10 from 'test/small.factory.js';
import { type ServiceMocks, expectNoSecretsInAccountEvents, newTestService } from 'test/utils.js';

const { SALT_ROUNDS } = _mod1;
const { ApiKeyFactory } = _mod2;
const { AuthFactory } = _mod3;
const { OAuthProfileFactory } = _mod4;
const { SessionFactory } = _mod5;
const { UserFactory } = _mod6;
const { sharedLinkStub } = _mod7;
const { systemConfigStub } = _mod8;
const { userStub } = _mod9;
const { newUuid } = _mod10;
const email = buildFixture_email_1();
const loginDetails = buildFixture_loginDetails_2();
const dto = { email, password: 'password' };
const home = { ip: '192.168.1.5', via: null };
const PIN_PEPPER = Buffer.alloc(32, 7);
const buildAuthInput = (
  headers: IncomingHttpHeaders,
  overrides: { adminRoute?: boolean; sharedLinkRoute?: boolean; permission?: Permission | false } = {},
) => ({
  headers,
  queryParams: {},
  metadata: {
    adminRoute: overrides.adminRoute ?? false,
    sharedLinkRoute: overrides.sharedLinkRoute ?? false,
    uri: 'test',
    ...(overrides.permission !== undefined ? { permission: overrides.permission } : {}),
  },
});
const buildSessionLookup = (
  session: ReturnType<typeof SessionFactory.create>,
  user = UserFactory.create(),
  extra: Record<string, unknown> = {},
) => ({
  id: session.id,
  updatedAt: session.updatedAt,
  user,
  pinExpiresAt: null,
  appVersion: null,
  oauthSid: null,
  ...extra,
});
describe('AuthService', runOuterServiceSuite);
function runOuterServiceSuite() {
  let sut!: AuthService;
  let mocks!: ServiceMocks;
  beforeEach(resetOuterSuite_1);
  afterEach(() => {
    vi.useRealTimers();
    lockedKeys.clear();
  });
  const frameleafOverride = {
    oauth: {
      ...systemConfigStub.oauthWithMobileOverride.oauth,
      mobileRedirectUri: 'https://photos.example.test/immich/api/oauth/mobile-redirect',
    },
  };
  {
    it.each(['setup', 'reset', 'change'] as const)(
      'refuses stale %s credentials without a lock event',
      async (kind) => {
        const user = UserFactory.create();
        const auth = AuthFactory.create(user);
        mocks.user.getForPinCode.mockResolvedValue({
          pinCode: kind === 'setup' ? null : '123456 (hashed)',
          password: '',
        });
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
      },
    );
  }

  {
    it.each(['setup', 'reset', 'change'] as const)('does not emit a lock event after %s rollback', async (kind) => {
      const user = UserFactory.create();
      const auth = AuthFactory.create(user);
      mocks.user.getForPinCode.mockResolvedValue({
        pinCode: kind === 'setup' ? null : '123456 (hashed)',
        password: '',
      });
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
  }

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
    describe('authenticate', runNestedSuite_12);
    function runNestedSuite_12() {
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
      {
        it.each(['wan', 'relay'] as const)('accepts a Frameleaf session arriving %s', async (via) => {
          mocks.session.getByToken.mockImplementation(() => Promise.resolve(sessionRow() as never));
          signIn = { source: 'frameleaf', methods: [], level: 'basic', legacy: true };
          mocks.frameleafAccount.getSession.mockResolvedValue({ sessionId: 'session-1', sub: 'fl-sub' } as never);
          await expect(sut.authenticate(sessionRequest(via))).resolves.toMatchObject({ user });
        });
      }

      registerCases([
        [
          'judges a session with no sign-in record as before: by its Frameleaf tag, then its passkey link',
          async () => {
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
          },
        ],
      ]);
      {
        it.each(['wan', 'relay'] as const)('refuses a password session arriving %s', async (via) => {
          mocks.session.getByToken.mockImplementation(() => Promise.resolve(sessionRow() as never));
          signIn = { source: 'local', methods: ['pwd'], level: 'basic', legacy: true };
          mocks.systemMetadata.get.mockResolvedValue(null as never);
          await signInRequired(sut.authenticate(sessionRequest(via)));
        });
      }

      registerCases([
        [
          'lets any valid session sign out over the relay',
          async () => {
            mocks.session.getByToken.mockImplementation(() => Promise.resolve(sessionRow() as never));
            signIn = { source: 'local', methods: ['pwd'], level: 'basic', legacy: true };
            await expect(
              sut.authenticate({
                ...sessionRequest('relay'),
                metadata: { ...sessionRequest('relay').metadata, uri: '/api/auth/logout', remoteSignInExempt: true },
              }),
            ).resolves.toMatchObject({ user });
          },
        ],
      ]);
      registerCases([
        [
          'accepts a password session over the relay when an administrator allowed passwords there',
          async () => {
            mocks.session.getByToken.mockImplementation(() => Promise.resolve(sessionRow() as never));
            signIn = { source: 'local', methods: ['pwd'], level: 'basic', legacy: true };
            allowPassword();
            await expect(sut.authenticate(sessionRequest('relay'))).resolves.toMatchObject({ user });
          },
        ],
      ]);
      {
        it.each(['wan', 'relay'] as const)('lets a public shared link through %s', async (via) => {
          mocks.sharedLink.getByKey.mockResolvedValue({ ...sharedLinkStub.valid, user } as any);
          await expect(
            sut.authenticate({
              headers: { 'x-frameleaf-share-key': 'key' },
              queryParams: {},
              metadata: { adminRoute: false, sharedLinkRoute: true, uri: '/api/assets', via },
            }),
          ).resolves.toMatchObject({ sharedLink: expect.anything() });
        });
      }

      {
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
      }

      registerCases([
        [
          'does not let an allowed password open API keys of unlinked owners',
          async () => {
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
          },
        ],
      ]);
    }
    describe('login', runNestedSuite_13);
    function runNestedSuite_13() {
      {
        it.each(['wan', 'relay'] as const)('refuses a password %s before looking anyone up', async (via) => {
          mocks.systemMetadata.get.mockResolvedValue(null as never);
          await signInRequired(sut.login(dto, { ...loginDetails, via }));
          expect(mocks.user.getByEmail).not.toHaveBeenCalled();
          expect(mocks.crypto.compareBcrypt).not.toHaveBeenCalled();
        });
      }

      registerCases([
        [
          'accepts a password over the relay when an administrator allowed it',
          async () => {
            const passwordUser = UserFactory.create({ password: 'immich_password' });
            mocks.user.getByEmail.mockResolvedValue(passwordUser);
            mocks.session.create.mockResolvedValue(SessionFactory.create());
            allowPassword();
            await expect(sut.login(dto, { ...loginDetails, via: 'relay' })).resolves.toMatchObject({
              userId: passwordUser.id,
            });
          },
        ],
      ]);
      {
        it.each([null, 'lan'] as const)('keeps password sign-in %s as it was', async (via) => {
          const passwordUser = UserFactory.create({ password: 'immich_password' });
          mocks.user.getByEmail.mockResolvedValue(passwordUser);
          mocks.session.create.mockResolvedValue(SessionFactory.create());
          await expect(sut.login(dto, { ...loginDetails, via })).resolves.toMatchObject({ userId: passwordUser.id });
        });
      }
    }
    describe('requireOriginalTransfer', runNestedSuite_14);
    function runNestedSuite_14() {
      {
        it.each([null, undefined, 'lan', 'wan'] as const)('never refuses a transfer that arrived %s', async (via) => {
          await expect(sut.requireOriginalTransfer(via, '/api/assets/1/original')).resolves.toBeUndefined();
          expect(mocks.systemMetadata.get).not.toHaveBeenCalled();
        });
      }

      registerCases([
        [
          'refuses originals, archives and backups over the relay by default',
          async () => {
            mocks.systemMetadata.get.mockResolvedValue(null as never);
            await refusedWith(
              sut.requireOriginalTransfer('relay', '/api/download/archive'),
              'frameleaf_relay_originals_refused',
            );
          },
        ],
      ]);
      registerCases([
        [
          'allows them over the relay once an administrator did',
          async () => {
            mocks.systemMetadata.get.mockResolvedValue({
              frameleafCloud: { remoteAccess: { allowOriginalsOverRelay: true, allowPasswordOverRelay: false } },
            } as never);
            await expect(sut.requireOriginalTransfer('relay', '/api/download/archive')).resolves.toBeUndefined();
          },
        ],
      ]);
    }
    describe('authenticateWebsocket', runNestedSuite_4);
    function runNestedSuite_4() {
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

      registerCases([
        [
          'accepts the same origin and the published relay name',
          async () => {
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
          },
        ],
      ]);

      registerCases([
        [
          'applies the remote rule to a relayed handshake',
          async () => {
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
          },
        ],
      ]);

      registerCases([
        [
          'refuses a via claim without the edge secret, never treating it as home',
          async () => {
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
          },
        ],
      ]);

      registerCases([
        [
          'leaves a handshake without an origin (an app) to authentication',
          async () => {
            await expect(sut.authenticateWebsocket({ authorization: 'Bearer auth_token' })).resolves.toMatchObject({
              auth: { user },
            });
          },
        ],
      ]);
    }
  });
  describe('Locked encryption (FL-721)', runNestedSuite_21);
  function runNestedSuite_21() {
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
    const encryptionOn = (userId: string) => {
      const record = {
        userId,
        mode: 'pin' as const,
        status: 'on' as const,
        askAgainHours: 72,
        recoveryKeyCreatedAt: new Date(),
        enabledAt: new Date(),
      };
      return mocks.lockedEncryption.get.mockResolvedValue(record);
    };
    beforeEach(runHook_2);
    function runHook_2() {
      mocks.user.getForPinCode.mockResolvedValue({ pinCode: `${PIN} (hashed)`, password: 'password (hashed)' });
      mocks.crypto.compareBcrypt.mockImplementation((a, b) => Promise.resolve(`${String(a)} (hashed)` === b));
      mocks.user.setPinCodeAndLockSessions.mockResolvedValue(true);
    }
    registerCases([
      [
        'resetPinCode is refused with "use your recovery key" while encryption is on',
        async () => {
          const auth = AuthFactory.from().session().build();
          encryptionOn(auth.user.id);
          await expect(sut.resetPinCode(auth, { password: 'password' })).rejects.toThrow(ConflictException);
          await expect(sut.resetPinCode(auth, { password: 'password' })).rejects.toThrow(/recovery key/);
          expect(mocks.user.setPinCodeAndLockSessions).not.toHaveBeenCalled();
        },
      ],
    ]);

    registerCases([
      [
        'changePinCode in PIN mode re-wraps the key file',
        async () => {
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
        },
        20_000,
      ],
    ]);

    registerCases([
      [
        'changePinCode puts the key file back when the PIN is not stored',
        async () => {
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
        },
        20_000,
      ],
    ]);

    registerCases([
      [
        'setupPinCode gives a person with no key file a PIN-only key pair (spec §4.1)',
        async () => {
          const auth = AuthFactory.from().session().build();
          mocks.user.getForPinCode.mockResolvedValue({ pinCode: null, password: 'password (hashed)' });
          mocks.user.get.mockResolvedValue({ name: 'Taylor' } as never);
          await sut.setupPinCode(auth, { pinCode: PIN });
          const written: LockedKeyFile = mocks.lockedKey.write.mock.calls[0][0];
          expect(written).toMatchObject({ userId: auth.user.id, mode: 'pin', encrypting: false });
          expect(written.format).toBe('frameleaf-locked-key/2');
          expect(written.wraps.find((wrap) => wrap.kind === 'pin')).toHaveProperty('pepper');
          await expect(unwrapKey(written, 'pin', PIN, { pepper: PIN_PEPPER })).resolves.toHaveLength(32);
        },
        20_000,
      ],
    ]);

    registerCases([
      [
        'unlockSession in PIN mode loads the key until pinExpiresAt',
        async () => {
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
        },
        20_000,
      ],
    ]);

    registerCases([
      [
        'unlockSession still unlocks when the key file cannot be read',
        async () => {
          const auth = AuthFactory.from().session().build();
          mocks.lockedKey.read.mockRejectedValue(new SyntaxError('bad json'));
          mocks.lockedKey.exists.mockResolvedValue(true);
          mocks.session.elevate.mockResolvedValue(true);
          await expect(sut.unlockSession(auth, { pinCode: PIN })).resolves.toBeUndefined();
          expect(mocks.lockedKey.write).not.toHaveBeenCalled();
          expect(lockedKeys.has(auth.user.id)).toBe(false);
        },
      ],
    ]);

    registerCases([
      [
        'lockSession drops a PIN-mode key once no elevated session remains',
        async () => {
          const auth = AuthFactory.from().session().build();
          const { file, publicKey, privateKey } = await pinKeyFile(auth.user.id);
          lockedKeys.load(auth.user.id, publicKey, privateKey, new Date(Date.now() + 60 * 60 * 1000));
          mocks.lockedKey.read.mockResolvedValue(file);
          mocks.session.update.mockResolvedValue(SessionFactory.create());
          await sut.lockSession(auth);
          expect(lockedKeys.has(auth.user.id)).toBe(false);
        },
      ],
    ]);

    registerCases([
      [
        'lockSession still succeeds and drops the key when the key file cannot be read',
        async () => {
          const auth = AuthFactory.from().session().build();
          const { publicKey, privateKey } = await pinKeyFile(auth.user.id);
          lockedKeys.load(auth.user.id, publicKey, privateKey, new Date(Date.now() + 60 * 60 * 1000));
          mocks.lockedKey.read.mockRejectedValue(new SyntaxError('bad json'));
          mocks.lockedKey.exists.mockResolvedValue(true);
          mocks.session.update.mockResolvedValue(SessionFactory.create());
          await expect(sut.lockSession(auth)).resolves.toBeUndefined();
          expect(lockedKeys.has(auth.user.id)).toBe(false);
        },
      ],
    ]);

    registerCases([
      [
        'two PIN changes at once leave a key file the stored PIN opens',
        async () => {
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
        },
        30_000,
      ],
    ]);

    registerCases([
      [
        'refreshPinExpiry extending an elevated session also extends the loaded key expiresAt',
        async () => {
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
            headers: { cookie: 'frameleaf_access_token=auth_token' },
            queryParams: {},
            metadata: { adminRoute: false, sharedLinkRoute: false, uri: 'test' },
          });
          expect(lockedKeys.expiresAt(user.id)).toEqual(new Date('2026-05-08T13:00:00.000Z'));
        },
      ],
    ]);
  }
  describe('account activity (FL-808)', runNestedSuite_6);
  function runNestedSuite_6() {
    const details = {
      isSecure: true,
      clientIp: '203.0.113.77',
      deviceOS: 'iOS',
      deviceType: 'Safari',
      appVersion: null,
      via: 'relay' as const,
    };
    const device = { deviceOS: 'iOS', deviceType: 'Safari', via: 'relay', ipPrefix: '203.0.113.0/24' };
    registerCases([
      [
        'keeps the activity address unknown if the request had no verified address',
        () => {
          expect(loginEventDetails({ ...details, securityClientIp: '' }).ipPrefix).toBeNull();
        },
      ],
    ]);

    registerCases([
      [
        'records one signed-in row with device and via',
        async () => {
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
          expectNoSecretsInAccountEvents(mocks.accountEvent.create, [
            'the-password',
            'hash-password',
            'cmFuZG9tLWJ5dGVz',
          ]);
        },
      ],
    ]);

    registerCases([
      [
        'records one sign-in-failed row for a known account, none for an unknown email',
        async () => {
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
        },
      ],
    ]);

    registerCases([
      [
        'records one signed-out row for the ended session',
        async () => {
          const auth = AuthFactory.from().session().build();
          mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.enabled);
          mocks.session.get.mockResolvedValue({
            id: auth.session!.id,
            expiresAt: null,
            oauthBearerToken: 'id-token-secret',
            oauthSid: null,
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
        },
      ],
    ]);

    registerCases([
      [
        'records password and PIN changes without their values',
        async () => {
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
        },
      ],
    ]);

    registerCases([
      [
        'does not fail the change when the row cannot be written',
        async () => {
          const user = UserFactory.create();
          mocks.user.getForChangePassword.mockResolvedValue({ id: user.id, password: 'hash-password' });
          mocks.user.update.mockResolvedValue(user);
          mocks.accountEvent.create.mockRejectedValue(new Error('database down'));
          await expect(
            sut.changePassword(AuthFactory.create(user), { password: 'old-password', newPassword: 'new-password' }),
          ).resolves.toBeDefined();
        },
      ],
    ]);
  }
  registerCases([
    [
      'constructs the auth service',
      () => {
        expect(sut).toBeDefined();
      },
    ],
  ]);
  describe('password sign-in (login)', runMovedSuite_1);
  function runMovedSuite_1() {
    registerCases([
      [
        'checks the address-scoped wait before looking up an account',
        async () => {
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
        },
      ],
    ]);

    registerCases([
      [
        'counts an actual failure and supplies an owner only for a known account',
        async () => {
          const user = UserFactory.create({ password: 'hashed-password' });
          const attempt = { getWait: vi.fn(), recordFailure: vi.fn(), clearFailures: vi.fn(), release: vi.fn() };
          mocks.signInSecurity.attempt.mockImplementationOnce(async (_kind, _principal, _details, verify) =>
            verify(attempt),
          );
          mocks.user.getByEmail.mockResolvedValue(user);
          mocks.crypto.compareBcrypt.mockResolvedValue(false);
          await expect(sut.login(dto, loginDetails)).rejects.toBeInstanceOf(UnauthorizedException);
          expect(mocks.signInSecurity.failed).toHaveBeenCalledWith(attempt, user);
        },
      ],
    ]);

    registerCases([
      [
        'signs in with a preserved source password and can replace it with a native password',
        async () => {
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
          await expect(
            sut.login({ email: user.email, password: 'wrong password' }, loginDetails),
          ).rejects.toBeInstanceOf(UnauthorizedException);
          expect(mocks.session.create).toHaveBeenCalledTimes(1);
          mocks.user.getForChangePassword.mockResolvedValue({ id: user.id, password: user.password });
          mocks.user.update.mockResolvedValue(user);
          await sut.changePassword(AuthFactory.create(user), { password, newPassword: 'new synthetic password' });
          const changed = mocks.user.update.mock.calls.at(-1)![1].password!;
          expect(changed).toMatch(/^\$2b\$/);
          expect(await crypto.compareBcrypt('new synthetic password', changed)).toBe(true);
        },
      ],
    ]);

    registerCases([
      [
        'signs in with a username when the value has no @ (FL-790)',
        async () => {
          const user = UserFactory.create({ email: '', username: 'Grandma', password: 'hashed-password' });
          mocks.signInSecurity.attempt.mockImplementationOnce(async (_kind, _principal, _details, verify) =>
            verify({ getWait: vi.fn(), recordFailure: vi.fn(), clearFailures: vi.fn(), release: vi.fn() }),
          );
          mocks.user.getByUsername.mockResolvedValue(user);
          mocks.crypto.compareBcrypt.mockResolvedValue(true);
          mocks.session.create.mockResolvedValue(SessionFactory.create({ userId: user.id }));
          await expect(sut.login({ email: 'grandma', password: 'password' }, loginDetails)).resolves.toMatchObject({
            userId: user.id,
            userEmail: '',
          });
          expect(mocks.user.getByUsername).toHaveBeenCalledWith('grandma', { withPassword: true });
          expect(mocks.user.getByEmail).not.toHaveBeenCalled();
        },
      ],
    ]);

    registerCases([
      [
        'still signs in with an email address (FL-790)',
        async () => {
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
        },
      ],
    ]);

    registerCases([
      [
        'refuses an unknown username like a wrong password (FL-790)',
        async () => {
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
        },
      ],
    ]);

    registerCases([
      [
        'rejects password sign-in when passwordLogin is disabled',
        async () => {
          mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.disabled);
          await expect(sut.login(dto, loginDetails)).rejects.toBeInstanceOf(UnauthorizedException);
        },
      ],
    ]);

    {
      it.each([
        { label: 'account does not exist', lookup: undefined },
        { label: 'account has no local password', lookup: {} as UserAdmin },
      ])('rejects sign-in when $label', async ({ lookup }) => {
        mocks.user.getByEmail.mockResolvedValue(lookup);
        await expect(sut.login(dto, loginDetails)).rejects.toBeInstanceOf(UnauthorizedException);
        expect(mocks.user.getByEmail).toHaveBeenCalledOnce();
      });
    }

    registerCases([
      [
        'keeps an imported account inactive even when a password is present',
        async () => {
          const user = Object.assign(UserFactory.create({ password: 'destination-password-hash' }), {
            importClaimPending: true,
          });
          mocks.user.getByEmail.mockResolvedValue(user);
          mocks.crypto.compareBcrypt.mockResolvedValue(true);
          mocks.session.create.mockResolvedValue(SessionFactory.create());
          await expect(sut.login(dto, loginDetails)).rejects.toBeInstanceOf(UnauthorizedException);
          expect(mocks.crypto.compareBcrypt).toHaveBeenCalledTimes(1);
          expect(mocks.session.create).not.toHaveBeenCalled();
        },
      ],
    ]);

    registerCases([
      [
        'issues a session token and returns the signed-in user payload',
        async () => {
          const account = UserFactory.create({ password: 'immich_password' });
          const createdSession = SessionFactory.create();
          mocks.user.getByEmail.mockResolvedValue(account);
          mocks.session.create.mockResolvedValue(createdSession);
          await expect(sut.login(dto, loginDetails)).resolves.toEqual({
            accessToken: 'cmFuZG9tLWJ5dGVz',
            userId: account.id,
            userEmail: account.email,
            name: account.name,
            profileImagePath: account.profileImagePath,
            isAdmin: account.isAdmin,
            isOnboarded: false,
            shouldChangePassword: account.shouldChangePassword,
          });
          expect(mocks.session.create).toHaveBeenCalledWith(
            expect.objectContaining({ userId: account.id }),
            account.password,
            expect.objectContaining({ methods: ['pwd'], level: 'basic', source: 'local', legacy: true }),
          );
          expect(mocks.user.getByEmail).toHaveBeenCalledOnce();
          expect(mocks.signInSecurity.succeeded).toHaveBeenCalled();
          expect(mocks.signInSecurity.signedIn).toHaveBeenCalledWith(account, loginDetails);
        },
      ],
    ]);
  }
  describe('password link (FL-538)', runMovedSuite_2);
  function runMovedSuite_2() {
    registerCases([
      [
        'says who a usable link is for, and refuses one that is not',
        async () => {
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
        },
      ],
    ]);

    registerCases([
      [
        'activates an imported owner through the atomic credential cleanup',
        async () => {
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
          expect(mocks.event.emit).toHaveBeenCalledWith('AuthChangePassword', {
            userId: 'u1',
            invalidateSessions: true,
          });
        },
      ],
    ]);

    registerCases([
      [
        'sets the chosen password once and signs every session out',
        async () => {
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
          expect(mocks.event.emit).toHaveBeenCalledWith('AuthChangePassword', {
            userId: 'u1',
            invalidateSessions: true,
          });
          // FL-808: the account's own log shows it, never the token or password
          expect(mocks.accountEvent.create).toHaveBeenCalledWith(
            expect.objectContaining({ userId: 'u1', action: 'password-changed', subject: 'Alex', detail: 'link' }),
          );
          expectNoSecretsInAccountEvents(mocks.accountEvent.create, ['token', 'a-long-password', 'hashed']);
          // a link used in between (a race) is refused
          mocks.user.redeemPasswordLink.mockResolvedValueOnce(void 0);
          await expect(
            sut.redeemPasswordLink({ token: 'token', newPassword: 'a-long-password' }),
          ).rejects.toBeInstanceOf(BadRequestException);
        },
      ],
    ]);
  }
  describe('password changes (changePassword)', runMovedSuite_3);
  function runMovedSuite_3() {
    registerCases([
      [
        'verifies the current password, emits AuthChangePassword, and clears shouldChangePassword',
        async () => {
          const account = UserFactory.create();
          const principal = AuthFactory.create(account);
          const changeDto = { password: 'old-password', newPassword: 'new-password' };
          mocks.user.getForChangePassword.mockResolvedValue({ id: account.id, password: 'hash-password' });
          mocks.user.update.mockResolvedValue(account);
          await sut.changePassword(principal, changeDto);
          expect(mocks.user.getForChangePassword).toHaveBeenCalledWith(account.id);
          expect(mocks.crypto.compareBcrypt).toHaveBeenCalledWith('old-password', 'hash-password');
          expect(mocks.user.update).toHaveBeenCalledWith(account.id, {
            password: 'new-password (hashed)',
            shouldChangePassword: false,
          });
          expect(mocks.event.emit).toHaveBeenCalledWith('AuthChangePassword', {
            userId: account.id,
            currentSessionId: principal.session?.id,
            invalidateSessions: undefined,
          });
        },
      ],
    ]);

    registerCases([
      [
        'clears the shouldChangePassword flag when saving the new hash',
        async () => {
          const account = UserFactory.create();
          mocks.user.getForChangePassword.mockResolvedValue({ id: account.id, password: 'hash-password' });
          mocks.user.update.mockResolvedValue(account);
          await sut.changePassword(AuthFactory.create(account), {
            password: 'old-password',
            newPassword: 'new-password',
          });
          expect(mocks.user.update).toHaveBeenCalledWith(account.id, {
            password: 'new-password (hashed)',
            shouldChangePassword: false,
          });
        },
      ],
    ]);
    {
      it.each([
        {
          label: 'current password comparison fails',
          storedHash: 'hash-password',
          matches: false,
        },
        {
          label: 'user has no stored password',
          storedHash: '',
          matches: true,
        },
      ])('throws BadRequestException when $label', async ({ storedHash, matches }) => {
        const account = UserFactory.create();
        mocks.crypto.compareBcrypt.mockResolvedValue(matches);
        mocks.user.getForChangePassword.mockResolvedValue({ id: account.id, password: storedHash });
        await expect(
          sut.changePassword(AuthFactory.create(account), { password: 'old-password', newPassword: 'new-password' }),
        ).rejects.toBeInstanceOf(BadRequestException);
      });
    }

    registerCases([
      [
        'does not set an initial local password through an API key',
        async () => {
          const user = UserFactory.create({ isAdmin: true });
          const auth = AuthFactory.from(user).apiKey().build();
          mocks.user.getForChangePassword.mockResolvedValue({ id: user.id, password: null });
          await expect(sut.changePassword(auth, { password: '', newPassword: 'new-password' })).rejects.toBeInstanceOf(
            BadRequestException,
          );
          expect(mocks.crypto.hashBcrypt).not.toHaveBeenCalled();
        },
      ],
    ]);

    registerCases([
      [
        'sets the initial password once from a freshly verified linked-owner session',
        async () => {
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
        },
      ],
    ]);

    registerCases([
      [
        'forwards invalidateSessions=true in AuthChangePassword when requested',
        async () => {
          const account = UserFactory.create();
          const principal = AuthFactory.create(account);
          mocks.user.getForChangePassword.mockResolvedValue({ id: account.id, password: 'hash-password' });
          mocks.user.update.mockResolvedValue(account);
          await sut.changePassword(principal, {
            password: 'old-password',
            newPassword: 'new-password',
            invalidateSessions: true,
          });
          expect(mocks.user.getForChangePassword).toHaveBeenCalledWith(account.id);
          expect(mocks.crypto.compareBcrypt).toHaveBeenCalledWith('old-password', 'hash-password');
          expect(mocks.event.emit).toHaveBeenCalledWith('AuthChangePassword', {
            userId: account.id,
            invalidateSessions: true,
            currentSessionId: principal.session?.id,
          });
        },
      ],
    ]);
  }
  describe('sign-out flows (logout)', runMovedSuite_4);
  function runMovedSuite_4() {
    {
      {
        it.each([
          {
            label: 'discovered OAuth end-session endpoint',
            config: systemConfigStub.enabled,
            authType: AuthType.OAuth,
            expectedRedirect: 'https://end-session-endpoint/',
          },
          {
            label: 'custom configured end-session endpoint',
            config: { oauth: { enabled: true, endSessionEndpoint: 'https://custom-logout-url' } },
            authType: AuthType.OAuth,
            expectedRedirect: 'https://custom-logout-url/',
          },
          {
            label: 'discovered endpoint when custom endSessionEndpoint is blank',
            config: { oauth: { enabled: true, endSessionEndpoint: '' } },
            authType: AuthType.OAuth,
            expectedRedirect: 'https://end-session-endpoint/',
          },
          {
            label:
              'fallback to local login when custom endSessionEndpoint uses plain http without allowInsecureRequests',
            config: {
              oauth: { enabled: true, endSessionEndpoint: 'http://custom-logout-url', allowInsecureRequests: false },
            },
            authType: AuthType.OAuth,
            expectedRedirect: '/auth/login?autoLaunch=0',
          },
          {
            label: 'custom plain http endSessionEndpoint when allowInsecureRequests is enabled',
            config: {
              oauth: { enabled: true, endSessionEndpoint: 'http://custom-logout-url', allowInsecureRequests: true },
            },
            authType: AuthType.OAuth,
            expectedRedirect: 'http://custom-logout-url/',
          },
          {
            label: 'fallback to local login when custom endSessionEndpoint uses javascript scheme',
            config: {
              oauth: { enabled: true, endSessionEndpoint: 'javascript:alert(1)', allowInsecureRequests: true },
            },
            authType: AuthType.OAuth,
            expectedRedirect: '/auth/login?autoLaunch=0',
          },
          {
            label: 'local login redirect for password sessions',
            config: undefined,
            authType: AuthType.Password,
            expectedRedirect: '/auth/login?autoLaunch=0',
          },
        ])('resolves $label', async ({ config, authType, expectedRedirect }) => {
          if (config) {
            mocks.systemMetadata.get.mockResolvedValue(config);
          }
          await expect(sut.logout(AuthFactory.create(), authType)).resolves.toEqual({
            successful: true,
            redirectUri: expectedRedirect,
          });
        });
      }
    }

    registerCases([
      [
        'appends id_token_hint to the OAuth end-session URL when present on the session',
        async () => {
          const principal = AuthFactory.from().session().build();
          mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.enabled);
          mocks.session.get.mockResolvedValue({
            id: principal.session!.id,
            expiresAt: null,
            oauthBearerToken: 'id-token',
            oauthSid: null,
            pinExpiresAt: null,
          });
          mocks.session.delete.mockResolvedValue();
          await expect(sut.logout(principal, AuthType.OAuth)).resolves.toEqual({
            successful: true,
            redirectUri: 'https://end-session-endpoint/?id_token_hint=id-token',
          });
        },
      ],
    ]);

    registerCases([
      [
        'deletes the session record and emits SessionDelete on logout',
        async () => {
          const principal = { user: { id: '123' }, session: { id: 'token123' } } as AuthDto;
          mocks.session.get.mockResolvedValue({
            id: 'token123',
            expiresAt: null,
            oauthBearerToken: null,
            oauthSid: null,
            pinExpiresAt: null,
          });
          mocks.session.delete.mockResolvedValue();
          await expect(sut.logout(principal, AuthType.Password)).resolves.toEqual({
            successful: true,
            redirectUri: '/auth/login?autoLaunch=0',
          });
          expect(mocks.session.delete).toHaveBeenCalledWith('token123');
          expect(mocks.event.emit).toHaveBeenCalledWith('SessionDelete', { sessionId: 'token123' });
        },
      ],
    ]);
    describe('for a Sign in with Frameleaf session (FL-177)', runNestedSuite_7);
    function runNestedSuite_7() {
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
          oauthSid: null,
          pinExpiresAt: null,
        });
        mocks.session.delete.mockResolvedValue();
        mocks.frameleafAccount.getSession.mockResolvedValue({ sessionId: 'fl-session', sub: 'fl-sub' } as never);
      });

      registerCases([
        [
          'ends the Frameleaf session through the issuer’s end_session_endpoint',
          async () => {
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
          },
        ],
      ]);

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
    }
    registerCases([
      [
        'falls back to the local login redirect when OAuth authType is passed while OAuth is off',
        async () => {
          await expect(sut.logout({ user: { id: '123' } } as AuthDto, AuthType.OAuth)).resolves.toEqual({
            successful: true,
            redirectUri: '/auth/login?autoLaunch=0',
          });
        },
      ],
    ]);
  }
  describe('OIDC backchannel logout (backchannelLogout)', runMovedSuite_5);
  function runMovedSuite_5() {
    const logoutPayload = { logout_token: 'fake-jwt-token' };

    describe('for Sign in with Frameleaf (FL-158)', runNestedSuite_16);
    function runNestedSuite_16() {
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

      registerCases([
        [
          'ends only the sessions of the named Frameleaf session, verified against the Frameleaf client',
          async () => {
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
          },
        ],
      ]);

      registerCases([
        [
          'refuses, for a while, exchange tokens minted before the logout (FL-230)',
          async () => {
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
          },
        ],
      ]);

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
    }
    {
      it.each([
        {
          label: 'OAuth is disabled',
          setup: () => {},
          message: 'Received backchannel logout request but OAuth is not enabled',
        },
        {
          label: 'logout token verification fails',
          setup: () => {
            mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.oauthEnabled);
            mocks.oauth.validateLogoutToken.mockRejectedValue(new Error('Token validation failed'));
          },
          message: 'Error backchannel logout: token validation failed',
        },
        {
          label: 'logout token yields no claims',
          setup: () => {
            mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.oauthEnabled);
            mocks.oauth.validateLogoutToken.mockResolvedValue(null);
          },
          message: 'Invalid logout token: no claims found',
        },
        {
          label: 'logout token lacks both sub and sid claims',
          setup: () => {
            mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.oauthEnabled);
            mocks.oauth.validateLogoutToken.mockResolvedValue({ sub: '', sid: '' });
          },
          message: 'Invalid logout token: it must contain either a sub or a sid claim',
        },
      ])('rejects with BadRequestException when $label', async ({ setup, message }) => {
        setup();
        await expect(sut.backchannelLogout(logoutPayload)).rejects.toThrow(BadRequestException);
        await expect(sut.backchannelLogout(logoutPayload)).rejects.toThrow(message);
      });
    }

    registerCases([
      [
        'invalidates matching OAuth sessions and emits SessionDelete for each revoked session',
        async () => {
          const verifiedClaims = { sub: 'fake-sub', sid: 'fake-sid' };
          mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.oauthEnabled);
          mocks.oauth.validateLogoutToken.mockResolvedValue(verifiedClaims);
          mocks.session.invalidateOAuth.mockResolvedValue(['fake-session-1', 'fake-session-2']);
          mocks.event.emit.mockResolvedValue(undefined);
          await sut.backchannelLogout(logoutPayload);
          expect(mocks.session.invalidateOAuth).toHaveBeenCalledWith({
            oauthSid: verifiedClaims.sid,
            oauthId: verifiedClaims.sub,
          });
          expect(mocks.event.emit).toHaveBeenCalledWith('SessionDelete', { sessionId: 'fake-session-1' });
          expect(mocks.event.emit).toHaveBeenCalledWith('SessionDelete', { sessionId: 'fake-session-2' });
        },
      ],
    ]);
  }
  describe('initial admin registration (adminSignUp)', runMovedSuite_6);
  function runMovedSuite_6() {
    const signUpDto: SignUpDto = { email: 'test@immich.com', password: 'password', name: 'immich admin' };

    registerCases([
      [
        'creates the first administrator account and logs the claim audit entry',
        async () => {
          mocks.user.create.mockResolvedValue({
            ...userStub.admin,
            ...signUpDto,
            id: 'admin',
            name: 'immich admin',
            createdAt: new Date('2021-01-01'),
            metadata: [] as UserMetadataItem[],
          } as UserAdmin);
          mocks.database.withLock.mockImplementation((_lock, callback) => callback() as never);
          await expect(sut.adminSignUp(signUpDto, home)).resolves.toMatchObject({
            avatarColor: expect.any(String),
            id: 'admin',
            createdAt: new Date('2021-01-01'),
            email: 'test@immich.com',
            name: 'immich admin',
          });
          expect(mocks.user.create).toHaveBeenCalledWith(
            expect.objectContaining({ isAdmin: true, shouldChangePassword: false }),
          );
          expect(mocks.adminAudit.create).toHaveBeenCalledWith([
            expect.objectContaining({ action: AdminAuditAction.AccountCreated, detail: 'server-claimed:web' }),
          ]);
        },
      ],
    ]);
    describe('home network gate (FL-292)', runNestedSuite_19);
    function runNestedSuite_19() {
      beforeEach(() => {
        mocks.database.withLock.mockImplementation((_lock, callback) => callback() as never);
      });

      it('refuses the first-run sign-up from outside the home network', async () => {
        for (const client of [
          { ip: '203.0.113.9', via: null },
          { ip: '192.168.1.5', via: 'relay' as const },
          { ip: '192.168.1.5', via: 'wan' as const },
        ]) {
          await expect(sut.adminSignUp(signUpDto, client)).rejects.toMatchObject({
            response: expect.objectContaining({ code: 'setup_lan_only' }),
          });
        }
        expect(mocks.user.create).not.toHaveBeenCalled();
      });

      it('refuses once an administrator exists', async () => {
        mocks.user.getAdmin.mockResolvedValue(userStub.admin as never);
        await expect(sut.adminSignUp(signUpDto, home)).rejects.toMatchObject({
          response: expect.objectContaining({ code: 'setup_complete' }),
        });
      });
    }
  }
  describe('authenticate - bearer header / socket connections', runMovedSuite_7);
  function runMovedSuite_7() {
    {
      registerCases([
        [
          'throws UnauthorizedException when no credentials are sent',
          async () => {
            await expect(sut.authenticate(buildAuthInput({}))).rejects.toBeInstanceOf(UnauthorizedException);
          },
        ],
      ]);
    }

    {
      registerCases([
        [
          'authenticates a Bearer authorization header into a session AuthDto',
          async () => {
            const session = SessionFactory.create();
            const lookup = buildSessionLookup(session);
            mocks.session.getByToken.mockResolvedValue(lookup);
            await expect(sut.authenticate(buildAuthInput({ authorization: 'Bearer auth_token' }))).resolves.toEqual({
              user: lookup.user,
              session: { id: session.id, hasElevatedPermission: false },
            });
          },
        ],
      ]);
    }
  }
  describe('protected shared-link requests', runMovedSuite_8);
  function runMovedSuite_8() {
    const link = { ...sharedLinkStub.valid, password: 'password-hash' };
    const authenticate = (cookie?: string, sharedLinkPassword?: false) =>
      sut.authenticate({
        headers: { 'x-frameleaf-share-key': 'key', ...(cookie && { cookie }) },
        queryParams: {},
        metadata: {
          adminRoute: false,
          sharedLinkRoute: true,
          sharedLinkPassword,
          permission: Permission.AssetRead,
          uri: '/assets/known-id',
        },
      });

    beforeEach(runHook_1);
    function runHook_1() {
      mocks.sharedLink.getByKey.mockResolvedValue(link);
      mocks.crypto.serverKeyedHash.mockResolvedValue('current-unlock-token');
    }

    it.each([undefined, '', 'wrong-token', 'previous-password-token'])(
      'refuses an absent or invalid unlock cookie: %s',
      async (token) => {
        await expect(
          authenticate(token === undefined ? undefined : `${AuthCookie.SharedLinkToken}=${token}`),
        ).rejects.toThrow('Password required');
      },
    );

    registerCases([
      [
        'allows a current unlock token among cookies for other links',
        async () => {
          await expect(
            authenticate(`${AuthCookie.SharedLinkToken}=other-link-token,current-unlock-token`),
          ).resolves.toMatchObject({ sharedLink: { id: link.id } });
        },
      ],
    ]);

    registerCases([
      [
        'checks the current password when a previously unlocked link changes',
        async () => {
          await expect(authenticate(`${AuthCookie.SharedLinkToken}=current-unlock-token`)).resolves.toBeDefined();
          mocks.crypto.serverKeyedHash.mockResolvedValue('changed-password-token');
          await expect(authenticate(`${AuthCookie.SharedLinkToken}=current-unlock-token`)).rejects.toThrow(
            'Password required',
          );
        },
      ],
    ]);

    registerCases([
      [
        'also refuses protected links authenticated by slug',
        async () => {
          mocks.sharedLink.getBySlug.mockResolvedValue(link);
          await expect(
            sut.authenticate({
              headers: {},
              queryParams: { slug: 'private-link' },
              metadata: { adminRoute: false, sharedLinkRoute: true, uri: '/assets/known-id' },
            }),
          ).rejects.toThrow('Password required');
        },
      ],
    ]);

    it('lets the explicit password challenge exemption reach the landing and login handlers', async () => {
      await expect(authenticate(undefined, false)).resolves.toMatchObject({ sharedLink: { id: link.id } });
    });
  }
  describe('authenticate - shared link key', runMovedSuite_9);
  function runMovedSuite_9() {
    {
      it.each([
        { label: 'unknown key', value: undefined },
        { label: 'expired key', value: sharedLinkStub.expired as any },
      ])('rejects $label with UnauthorizedException', async ({ value }) => {
        mocks.sharedLink.getByKey.mockResolvedValue(value);
        await expect(
          sut.authenticate(buildAuthInput({ 'x-frameleaf-share-key': 'key' }, { sharedLinkRoute: true })),
        ).rejects.toBeInstanceOf(UnauthorizedException);
      });
    }

    registerCases([
      [
        'says an expired key expired, with the same message and nothing about the link',
        async () => {
          mocks.sharedLink.getByKey.mockResolvedValue(sharedLinkStub.expired as any);
          const error = await sut
            .authenticate({
              headers: { 'x-frameleaf-share-key': 'key' },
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
        },
      ],
    ]);

    registerCases([
      [
        'does not say a link of a removed account expired',
        async () => {
          mocks.sharedLink.getByKey.mockResolvedValue({ ...sharedLinkStub.expired, user: null } as any);
          const error = await sut
            .authenticate({
              headers: { 'x-frameleaf-share-key': 'key' },
              queryParams: {},
              metadata: { adminRoute: false, sharedLinkRoute: true, uri: 'test' },
            })
            .catch((error_: UnauthorizedException) => error_);
          expect((error as UnauthorizedException).getResponse()).not.toHaveProperty('reason');
        },
      ],
    ]);

    registerCases([
      [
        'gives an unknown key no reason',
        async () => {
          mocks.sharedLink.getByKey.mockResolvedValue(void 0);
          const error = await sut
            .authenticate({
              headers: { 'x-frameleaf-share-key': 'key' },
              queryParams: {},
              metadata: { adminRoute: false, sharedLinkRoute: true, uri: 'test' },
            })
            .catch((error_: UnauthorizedException) => error_);
          expect((error as UnauthorizedException).getResponse()).not.toHaveProperty('reason');
        },
      ],
    ]);

    registerCases([
      [
        'rejects a shared key on routes not marked sharedLinkRoute with ForbiddenException',
        async () => {
          mocks.sharedLink.getByKey.mockResolvedValue(sharedLinkStub.valid as any);
          await expect(
            sut.authenticate(buildAuthInput({ 'x-frameleaf-share-key': 'key' }, { sharedLinkRoute: false })),
          ).rejects.toBeInstanceOf(ForbiddenException);
        },
      ],
    ]);

    registerCases([
      [
        'rejects a shared key whose owner record is absent',
        async () => {
          mocks.sharedLink.getByKey.mockResolvedValue({ ...sharedLinkStub.valid, user: null } as any);
          await expect(
            sut.authenticate(buildAuthInput({ 'x-frameleaf-share-key': 'key' }, { sharedLinkRoute: true })),
          ).rejects.toBeInstanceOf(UnauthorizedException);
        },
      ],
    ]);

    {
      it.each(['base64url', 'hex'] as const)('decodes and accepts a %s-encoded shared link key', async (encoding) => {
        const owner = UserFactory.create();
        const link = { ...sharedLinkStub.valid, user: owner } as any;
        mocks.sharedLink.getByKey.mockResolvedValue(link);
        mocks.user.get.mockResolvedValue(owner);
        const encodedKey = link.key.toString(encoding);
        await expect(
          sut.authenticate(buildAuthInput({ 'x-frameleaf-share-key': encodedKey }, { sharedLinkRoute: true })),
        ).resolves.toEqual({ user: owner, sharedLink: link });
        expect(mocks.sharedLink.getByKey).toHaveBeenCalledWith(link.key);
      });
    }
  }
  describe('authenticate - shared link slug', runMovedSuite_10);
  function runMovedSuite_10() {
    registerCases([
      [
        'rejects an unknown slug with UnauthorizedException',
        async () => {
          mocks.sharedLink.getBySlug.mockResolvedValue(undefined);
          await expect(
            sut.authenticate(buildAuthInput({ 'x-frameleaf-share-slug': 'slug' }, { sharedLinkRoute: true })),
          ).rejects.toBeInstanceOf(UnauthorizedException);
        },
      ],
    ]);

    registerCases([
      [
        'authenticates a valid shared link slug header',
        async () => {
          const owner = UserFactory.create();
          const link = { ...sharedLinkStub.valid, slug: 'slug-123', user: owner } as any;
          mocks.sharedLink.getBySlug.mockResolvedValue(link);
          mocks.user.get.mockResolvedValue(owner);
          await expect(
            sut.authenticate(buildAuthInput({ 'x-frameleaf-share-slug': 'slug-123' }, { sharedLinkRoute: true })),
          ).resolves.toEqual({ user: owner, sharedLink: link });
          expect(mocks.sharedLink.getBySlug).toHaveBeenCalledWith('slug-123');
        },
      ],
    ]);
  }
  describe('authenticate - user session token', runMovedSuite_11);
  function runMovedSuite_11() {
    registerCases([
      [
        'throws UnauthorizedException when the session token is unrecognized',
        async () => {
          mocks.session.getByToken.mockResolvedValue(undefined);
          await expect(
            sut.authenticate(buildAuthInput({ 'x-frameleaf-user-token': 'auth_token' })),
          ).rejects.toBeInstanceOf(UnauthorizedException);
        },
      ],
    ]);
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
      const cookie = 'frameleaf_access_token=auth_token';

      await expect(from({ cookie, origin: 'http://192.168.1.10:9000' })).rejects.toBeInstanceOf(ForbiddenException);
      expect(mocks.session.getByToken).not.toHaveBeenCalled();

      await expect(from({ cookie, origin: 'http://192.168.1.10:2283' })).resolves.toBeDefined();
      await expect(
        from({ cookie, authorization: 'Bearer auth_token', origin: 'http://192.168.1.10:9000' }),
      ).resolves.toBeDefined();
    });

    {
      registerCases([
        [
          'authenticates a valid frameleaf_access_token cookie into an AuthDto',
          async () => {
            const session = SessionFactory.create();
            const lookup = buildSessionLookup(session);
            mocks.session.getByToken.mockResolvedValue(lookup);
            await expect(
              sut.authenticate(buildAuthInput({ cookie: 'frameleaf_access_token=auth_token' })),
            ).resolves.toEqual({
              user: lookup.user,
              session: { id: session.id, hasElevatedPermission: false },
            });
          },
        ],
      ]);
    }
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
              cookie: 'frameleaf_access_token=auth_token',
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

    registerCases([
      [
        'should leave sensitive media to the lock record instead of the session filter (FL-34)',
        async () => {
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
            headers: { cookie: 'frameleaf_access_token=auth_token' },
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
        },
      ],
    ]);

    registerCases([
      [
        'should keep suppressed people in the session filter without the sensitive flag',
        async () => {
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
            headers: { cookie: 'frameleaf_access_token=auth_token' },
            queryParams: {},
            metadata: { adminRoute: false, sharedLinkRoute: false, uri: 'test' },
          });
          expect(result.hiddenContent).toEqual(
            expect.objectContaining({ includeNsfw: false, personIds: ['person-1'] }),
          );
        },
      ],
    ]);

    registerCases([
      [
        'caches user suppression metadata across requests and invalidates on LockedRulesChanged',
        async () => {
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
            headers: { cookie: 'frameleaf_access_token=auth_token' },
            queryParams: {},
            metadata: { adminRoute: false, sharedLinkRoute: false, uri: 'test' },
          };
          await sut.authenticate(req);
          await sut.authenticate(req);
          expect(mocks.user.getMetadata).toHaveBeenCalledTimes(1);
          sut.onLockedRulesChanged({ userId: user.id });
          await sut.authenticate(req);
          expect(mocks.user.getMetadata).toHaveBeenCalledTimes(2);
        },
      ],
    ]);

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
        headers: { cookie: 'frameleaf_access_token=auth_token' },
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

    registerCases([
      [
        'should extend a near-expiry elevated PIN session to sixty minutes',
        async () => {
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
              headers: { cookie: 'frameleaf_access_token=auth_token' },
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
        },
      ],
    ]);

    describe('when the elevation refresh finds the session changed (FL-34)', runNestedSuite_9);
    function runNestedSuite_9() {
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
          headers: { cookie: 'frameleaf_access_token=auth_token' },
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
    }

    registerCases([
      [
        'does not extend an elevated session for a status read (FL-34)',
        async () => {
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
              headers: { cookie: 'frameleaf_access_token=auth_token' },
              queryParams: {},
              metadata: { adminRoute: false, sharedLinkRoute: false, uri: 'test', refreshElevation: false },
            }),
          ).resolves.toEqual(expect.objectContaining({ session: { id: session.id, hasElevatedPermission: true } }));
          expect(mocks.session.refreshPinExpiry).not.toHaveBeenCalled();
          vi.useRealTimers();
        },
      ],
    ]);

    registerCases([
      [
        'does not elevate a request whose refresh loses to a concurrent lock (FL-34)',
        async () => {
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
              headers: { cookie: 'frameleaf_access_token=auth_token' },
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
        },
      ],
    ]);

    registerCases([
      [
        'should return normal permissions for an expired elevated PIN session',
        async () => {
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
              headers: { cookie: 'frameleaf_access_token=auth_token' },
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
        },
      ],
    ]);

    registerCases([
      [
        'rejects non-admin sessions accessing an adminRoute with ForbiddenException',
        async () => {
          const session = SessionFactory.create();
          mocks.session.getByToken.mockResolvedValue(
            buildSessionLookup(session, UserFactory.create(), { isPendingSyncReset: false }),
          );
          await expect(
            sut.authenticate(buildAuthInput({ cookie: 'frameleaf_access_token=auth_token' }, { adminRoute: true })),
          ).rejects.toBeInstanceOf(ForbiddenException);
        },
      ],
    ]);

    registerCases([
      [
        'touches session updatedAt once last activity is older than one hour',
        async () => {
          const staleSession = SessionFactory.create({ updatedAt: DateTime.now().minus({ hours: 2 }).toJSDate() });
          mocks.session.getByToken.mockResolvedValue(
            buildSessionLookup(staleSession, UserFactory.create(), { isPendingSyncReset: false }),
          );
          mocks.session.update.mockResolvedValue(staleSession);
          await expect(
            sut.authenticate(buildAuthInput({ cookie: 'frameleaf_access_token=auth_token' })),
          ).resolves.toBeDefined();
          expect(mocks.session.update).toHaveBeenCalled();
        },
      ],
    ]);
  }
  describe('validate - connected app token (FL-803)', runMovedSuite_12);
  function runMovedSuite_12() {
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
    const request = makeValue(
      () => (metadata: Record<string, unknown>) =>
        sut.authenticate({
          headers: { authorization: 'Bearer fla_token' },
          queryParams: {},
          metadata: { adminRoute: false, sharedLinkRoute: false, uri: 'test', ...metadata },
        }),
    );

    registerCases([
      [
        'checks a Bearer fla_ token as an app, never as a session',
        async () => {
          const validate = useApp(appAuth([Permission.AssetRead]));
          await expect(request({ permission: Permission.AssetRead, via: 'lan' })).resolves.toMatchObject({
            oauthApp: { clientName: 'Claude' },
          });
          expect(validate).toHaveBeenCalledWith('fla_token', 'lan');
          expect(mocks.session.getByToken).not.toHaveBeenCalled();
        },
      ],
    ]);

    registerCases([
      [
        'isolates restricted Connect grants from REST and MCP',
        async () => {
          const auth = appAuth([Permission.AssetRead]);
          Object.assign(auth.oauthApp!, {
            resource: 'https://library.example/api/connect',
            accessPolicy: {
              version: 1,
              readAlbumIds: [],
              allLibraryRead: true,
              writableAlbumIds: [],
              writeWorkspaces: [],
            },
          });
          useApp(auth);
          await expect(request({ permission: Permission.AssetRead })).rejects.toBeInstanceOf(UnauthorizedException);
          await expect(
            sut.authorizeMcpGrant(auth, 'https://library.example/api/connect', 'lan'),
          ).rejects.toBeInstanceOf(UnauthorizedException);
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
        },
      ],
    ]);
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

    registerCases([
      [
        'never reaches an admin route, even for an administrator’s app',
        async () => {
          useApp(appAuth([Permission.AssetRead], true));
          await expect(request({ adminRoute: true, permission: Permission.AssetRead })).rejects.toBeInstanceOf(
            ForbiddenException,
          );
        },
      ],
    ]);

    it('never reaches a route open to any signed-in caller', async () => {
      useApp(appAuth([Permission.AssetRead]));
      await expect(request({ permission: false })).rejects.toBeInstanceOf(ForbiddenException);
    });

    registerCases([
      [
        'needs the permission its scopes carry',
        async () => {
          useApp(appAuth([Permission.AssetRead]));
          await expect(request({ permission: Permission.AssetDownload })).rejects.toThrow(
            'Missing required permission: asset.download',
          );
          await expect(request({})).rejects.toThrow('Missing required permission: all');
        },
      ],
    ]);

    it('is never elevated, so Locked and hidden items stay out', async () => {
      useApp(appAuth([Permission.AssetRead]));
      const auth = await request({ permission: Permission.AssetRead });
      expect(auth.session).toBeUndefined();
    });

    describe('per-app request limit (FL-1421)', runNestedSuite_10);
    function runNestedSuite_10() {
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
            headers: { cookie: 'frameleaf_access_token=auth_token' },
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
    }
    registerCases([
      [
        'leaves other Bearer tokens to the session check',
        async () => {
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
        },
      ],
    ]);
  }
  describe('authenticate - API keys', runMovedSuite_13);
  function runMovedSuite_13() {
    registerCases([
      [
        'rejects unrecognized x-api-key tokens with UnauthorizedException',
        async () => {
          mocks.apiKey.getKey.mockResolvedValue(undefined);
          await expect(sut.authenticate(buildAuthInput({ 'x-api-key': 'auth_token' }))).rejects.toBeInstanceOf(
            UnauthorizedException,
          );
          expect(mocks.apiKey.getKey).toHaveBeenCalledWith(Buffer.from('auth_token (hashed)'));
        },
      ],
    ]);

    registerCases([
      [
        'records when an API key was last used, at most every few minutes (FL-367)',
        async () => {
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
        },
      ],
    ]);

    {
      it.each([
        {
          label: 'explicit route permission is missing',
          held: [],
          required: Permission.AssetRead,
          message: 'Missing required permission: asset.read',
        },
        {
          label: 'omitted route permission defaults to all',
          held: [Permission.AssetRead],
          required: undefined,
          message: 'Missing required permission: all',
        },
      ])('rejects with ForbiddenException when $label', async ({ held, required, message }) => {
        const owner = UserFactory.create();
        const keyRecord = ApiKeyFactory.create({ permissions: held });
        mocks.apiKey.getKey.mockResolvedValue({ ...keyRecord, user: owner });
        const pending = sut.authenticate(buildAuthInput({ 'x-api-key': 'auth_token' }, { permission: required }));
        await expect(pending).rejects.toBeInstanceOf(ForbiddenException);
        await expect(pending).rejects.toThrow(message);
      });
    }

    registerCases([
      [
        'bypasses permission enforcement when metadata.permission is false',
        async () => {
          const owner = UserFactory.create();
          const keyRecord = ApiKeyFactory.from({ permissions: [Permission.ActivityRead] })
            .user(owner)
            .build();
          mocks.apiKey.getKey.mockResolvedValue(keyRecord);
          await expect(
            sut.authenticate(buildAuthInput({ 'x-api-key': 'auth_token' }, { permission: false })),
          ).resolves.toEqual({ user: owner, apiKey: expect.objectContaining(keyRecord) });
        },
      ],
    ]);

    registerCases([
      [
        'authenticates an API key holding Permission.All and hashes the token lookup',
        async () => {
          const owner = UserFactory.create();
          const keyRecord = ApiKeyFactory.from({ permissions: [Permission.All] })
            .user(owner)
            .build();
          mocks.apiKey.getKey.mockResolvedValue(keyRecord);
          await expect(sut.authenticate(buildAuthInput({ 'x-api-key': 'auth_token' }))).resolves.toEqual({
            user: owner,
            apiKey: expect.objectContaining(keyRecord),
          });
          expect(mocks.apiKey.getKey).toHaveBeenCalledWith(Buffer.from('auth_token (hashed)'));
        },
      ],
    ]);
  }
  describe('mobile OAuth redirect builder (getMobileRedirect)', runMovedSuite_14);
  function runMovedSuite_14() {
    it.each([
      { input: 'https://immich.app?code=123&state=456', expected: 'app.immich:///oauth-callback?code=123&state=456' },
      { input: 'https://immich.app', expected: 'app.immich:///oauth-callback?' },
    ])('rewrites $input into $expected', ({ input, expected }) => {
      expect(sut.getMobileRedirect(input)).toBe(expected);
    });
  }
  describe('getFrameleafMobileRedirect (FL-131)', runMovedSuite_15);
  function runMovedSuite_15() {
    registerCases([
      [
        'passes the query to the Frameleaf app callback',
        () => {
          expect(sut.getFrameleafMobileRedirect('/api/oauth/frameleaf-mobile-redirect?code=123&state=456')).toEqual(
            'frameleaf-auth:///oauth-callback?code=123&state=456',
          );
        },
      ],
    ]);

    it('works without query params', () => {
      expect(sut.getFrameleafMobileRedirect('https://immich.app')).toEqual('frameleaf-auth:///oauth-callback?');
    });
  }
  describe('OAuth authorization start (authorize)', runMovedSuite_16);
  function runMovedSuite_16() {
    registerCases([
      [
        'throws BadRequestException when OAuth is turned off',
        async () => {
          mocks.systemMetadata.get.mockResolvedValue({ oauth: { enabled: false } });
          await expect(sut.authorize({ redirectUri: 'https://demo.immich.app' })).rejects.toBeInstanceOf(
            BadRequestException,
          );
        },
      ],
    ]);

    registerCases([
      [
        'delegates to oauth.authorize when OAuth is enabled',
        async () => {
          mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.oauthWithMobileOverride);
          await sut.authorize({ redirectUri: 'https://demo.immich.app' });
          expect(mocks.oauth.authorize).toHaveBeenCalledOnce();
        },
      ],
    ]);

    registerCases([
      [
        'sends each app its own callback when the mobile redirect override is on (FL-131)',
        async () => {
          mocks.systemMetadata.get.mockResolvedValue(frameleafOverride);
          await sut.authorize({ redirectUri: 'frameleaf-auth:///oauth-callback' });
          await sut.authorize({ redirectUri: 'app.immich:///oauth-callback' });
          expect(mocks.oauth.authorize.mock.calls.map(([, redirectUri]) => redirectUri)).toEqual([
            'https://photos.example.test/immich/api/oauth/frameleaf-mobile-redirect',
            'https://photos.example.test/immich/api/oauth/mobile-redirect',
          ]);
        },
      ],
    ]);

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
        expect.objectContaining({ prompt: 'login' }),
        'http://127.0.0.1:2283/auth/login',
        undefined,
        undefined,
        { maxAge: 0 },
      );
    });
  }
  describe('OAuth callback handling (callback)', runMovedSuite_17);
  function runMovedSuite_17() {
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

    const callbackDto = { url: 'http://immich/auth/login?code=abc123', state: 'xyz789', codeVerifier: 'foobar' };
    registerCases([
      [
        'throws BadRequestException when OAuth is disabled',
        async () => {
          await expect(
            sut.callback({ url: '', state: 'xyz789', codeVerifier: 'foo' }, {}, loginDetails),
          ).rejects.toBeInstanceOf(BadRequestException);
        },
      ],
    ]);

    registerCases([
      [
        'rejects unknown users when autoRegister is off',
        async () => {
          mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.oauthEnabled);
          mocks.user.getByEmail.mockResolvedValue(undefined);
          mocks.oauth.getProfileAndOAuthSid.mockResolvedValue({ profile: OAuthProfileFactory.create() });
          await expect(sut.callback(callbackDto, {}, loginDetails)).rejects.toBeInstanceOf(BadRequestException);
          expect(mocks.user.getByEmail).toHaveBeenCalledOnce();
        },
      ],
    ]);

    registerCases([
      [
        'links an unlinked local account matched by verified email',
        async () => {
          const account = UserFactory.create();
          const profile = OAuthProfileFactory.create();
          mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.oauthEnabled);
          mocks.oauth.getProfileAndOAuthSid.mockResolvedValue({ profile });
          mocks.user.getByEmail.mockResolvedValue(account);
          mocks.user.update.mockResolvedValue(account);
          mocks.session.create.mockResolvedValue(SessionFactory.create());
          await sut.callback(callbackDto, {}, loginDetails);
          expect(mocks.user.getByEmail).toHaveBeenCalledOnce();
          expect(mocks.user.update).toHaveBeenCalledWith(account.id, { oauthId: profile.sub });
        },
      ],
    ]);

    registerCases(
      (['subject', 'email'] as const).map((match) => [
        `refuses an unclaimed imported owner matched by ${match} before linking`,
        async () => {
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
        },
      ]),
    );
    registerCases([
      [
        'persists oauthSid and oauthBearerToken on the created session',
        async () => {
          const account = UserFactory.create();
          const profile = OAuthProfileFactory.create();
          mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.oauthEnabled);
          mocks.oauth.getProfileAndOAuthSid.mockResolvedValue({
            profile,
            sid: 'oauth-sid',
            idToken: 'oauth-bearer-token',
          });
          mocks.user.getByEmail.mockResolvedValue(account);
          mocks.user.update.mockResolvedValue(account);
          mocks.session.create.mockResolvedValue(SessionFactory.create());
          await sut.callback(callbackDto, {}, loginDetails);
          expect(mocks.session.create).toHaveBeenCalledWith(
            expect.objectContaining({ oauthSid: 'oauth-sid', oauthBearerToken: 'oauth-bearer-token' }),
            undefined,
            expect.objectContaining({ methods: ['oidc'], source: 'local' }),
          );
        },
      ],
    ]);

    {
      {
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
            expect.objectContaining({ source: 'local', methods: ['oidc'], authTime }),
          );
        });
      }
    }

    registerCases([
      [
        'trims and lowercases the provider email before looking up an account to link',
        async () => {
          const account = UserFactory.create();
          const profile = OAuthProfileFactory.create({ email: '  TeSt@ExAmPlE.CoM  ' });
          mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.oauthEnabled);
          mocks.oauth.getProfileAndOAuthSid.mockResolvedValue({ profile });
          mocks.user.getByEmail.mockResolvedValue(account);
          mocks.user.update.mockResolvedValue(account);
          mocks.session.create.mockResolvedValue(SessionFactory.create());
          await sut.callback(callbackDto, {}, loginDetails);
          expect(mocks.user.getByEmail).toHaveBeenCalledWith('test@example.com');
          expect(mocks.user.update).toHaveBeenCalledWith(account.id, { oauthId: profile.sub });
        },
      ],
    ]);

    registerCases([
      [
        'refuses to overwrite an existing different oauthId when matching by email',
        async () => {
          const linkedAccount = UserFactory.create({ oauthId: 'existing-sub' });
          mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.oauthWithAutoRegister);
          mocks.oauth.getProfileAndOAuthSid.mockResolvedValue({ profile: OAuthProfileFactory.create() });
          mocks.user.getByEmail.mockResolvedValueOnce(linkedAccount);
          mocks.user.getAdmin.mockResolvedValue(UserFactory.create({ isAdmin: true }));
          await expect(sut.callback(callbackDto, {}, loginDetails)).rejects.toThrow(BadRequestException);
          expect(mocks.user.update).not.toHaveBeenCalled();
          expect(mocks.user.create).not.toHaveBeenCalled();
        },
      ],
    ]);

    registerCases([
      [
        'auto-registers a new account when enabled and email claim is present',
        async () => {
          mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.enabled);
          mocks.user.getByEmail.mockResolvedValue(undefined);
          mocks.user.getAdmin.mockResolvedValue(UserFactory.create({ isAdmin: true }));
          mocks.user.create.mockResolvedValue(UserFactory.create({ oauthId: 'oauth-id' }));
          mocks.oauth.getProfileAndOAuthSid.mockResolvedValue({ profile: OAuthProfileFactory.create() });
          mocks.session.create.mockResolvedValue(SessionFactory.create());
          await sut.callback(callbackDto, {}, loginDetails);
          expect(mocks.user.getByEmail).toHaveBeenCalledTimes(2);
          expect(mocks.user.create).toHaveBeenCalledOnce();
        },
      ],
    ]);

    registerCases([
      [
        'rejects auto-registration when the OAuth profile lacks an email claim',
        async () => {
          mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.enabled);
          mocks.user.getByEmail.mockResolvedValue(undefined);
          mocks.user.getAdmin.mockResolvedValue(UserFactory.create({ isAdmin: true }));
          mocks.user.create.mockResolvedValue(UserFactory.create());
          mocks.session.create.mockResolvedValue(SessionFactory.create());
          mocks.oauth.getProfileAndOAuthSid.mockResolvedValue({ profile: { sub: 'sub' } });
          await expect(sut.callback(callbackDto, {}, loginDetails)).rejects.toBeInstanceOf(BadRequestException);
          expect(mocks.user.getByEmail).not.toHaveBeenCalled();
          expect(mocks.user.create).not.toHaveBeenCalled();
        },
      ],
    ]);
    registerCases(
      ['/', '//', '///'].map((slashes) => [
        `rewrites legacy mobile callback app.immich:${slashes}oauth-callback?code=abc123 using mobileRedirectUri override`,
        async () => {
          const deps = mocks;
          deps.systemMetadata.get.mockResolvedValue(systemConfigStub.oauthWithMobileOverride);
          deps.user.getByOAuthId.mockResolvedValue(UserFactory.create());
          deps.oauth.getProfileAndOAuthSid.mockResolvedValue({ profile: OAuthProfileFactory.create() });
          deps.session.create.mockResolvedValue(SessionFactory.create());
          await sut.callback(
            { url: `app.immich:${slashes}oauth-callback?code=abc123`, state: 'xyz789', codeVerifier: 'foo' },
            {},
            loginDetails,
          );
          expect(deps.oauth.getProfileAndOAuthSid).toHaveBeenCalledWith(
            expect.objectContaining({}),
            'http://mobile-redirect?code=abc123',
            'xyz789',
            'foo',
          );
        },
      ]),
    );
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
    registerCases([
      [
        'refuses a Frameleaf callback when the override is not a mobile-redirect address (FL-131)',
        async () => {
          mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.oauthWithMobileOverride);
          await expect(
            sut.callback(
              { url: 'frameleaf-auth:///oauth-callback?code=abc123', state: 'xyz789', codeVerifier: 'foo' },
              {},
              loginDetails,
            ),
          ).rejects.toThrow(/frameleaf-mobile-redirect/);
          expect(mocks.oauth.getProfileAndOAuthSid).not.toHaveBeenCalled();
        },
      ],
    ]);
    {
      it.each([
        { label: 'default quota when claim is omitted', claim: {}, expectedBytes: 1_000_000_000 },
        {
          label: 'default quota when claim is non-numeric',
          claim: { frameleaf_quota: 'abc' },
          expectedBytes: 1_000_000_000,
        },
      ])('applies $label on auto-register', async ({ claim, expectedBytes }) => {
        mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.oauthWithStorageQuota);
        mocks.user.getByEmail.mockResolvedValue(undefined);
        mocks.user.getAdmin.mockResolvedValue(UserFactory.create({ isAdmin: true }));
        mocks.oauth.getProfileAndOAuthSid.mockResolvedValue({ profile: OAuthProfileFactory.create(claim) });
        mocks.user.create.mockResolvedValue(UserFactory.create({ oauthId: 'oauth-id' }));
        mocks.session.create.mockResolvedValue(SessionFactory.create());
        await sut.callback(callbackDto, {}, loginDetails);
        expect(mocks.user.create).toHaveBeenCalledWith(expect.objectContaining({ quotaSizeInBytes: expectedBytes }));
      });
    }

    registerCases([
      [
        'constructs display name from given_name and family_name when name is absent',
        async () => {
          mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.enabled);
          mocks.oauth.getProfileAndOAuthSid.mockResolvedValue({
            profile: OAuthProfileFactory.create({ name: undefined, given_name: 'Given', family_name: 'Family' }),
          });
          mocks.user.getByEmail.mockResolvedValue(undefined);
          mocks.user.getAdmin.mockResolvedValue(UserFactory.create({ isAdmin: true }));
          mocks.user.create.mockResolvedValue(UserFactory.create());
          mocks.session.create.mockResolvedValue(SessionFactory.create());
          await sut.callback(callbackDto, {}, loginDetails);
          expect(mocks.user.create).toHaveBeenCalledWith(expect.objectContaining({ name: 'Given Family' }));
        },
      ],
    ]);

    registerCases([
      [
        'falls back to the email address when all OAuth name claims are absent',
        async () => {
          const profile = OAuthProfileFactory.create({
            name: undefined,
            given_name: undefined,
            family_name: undefined,
          });
          mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.enabled);
          mocks.oauth.getProfileAndOAuthSid.mockResolvedValue({ profile });
          mocks.user.getByEmail.mockResolvedValue(undefined);
          mocks.user.getAdmin.mockResolvedValue(UserFactory.create({ isAdmin: true }));
          mocks.user.create.mockResolvedValue(UserFactory.create());
          mocks.session.create.mockResolvedValue(SessionFactory.create());
          await sut.callback(callbackDto, {}, loginDetails);
          expect(mocks.user.create).toHaveBeenCalledWith(expect.objectContaining({ name: profile.email }));
        },
      ],
    ]);

    registerCases([
      [
        'uses "Space for new people" when the provider sends no quota (FL-516)',
        async () => {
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
          expect(mocks.user.create).toHaveBeenCalledWith(
            expect.objectContaining({ quotaSizeInBytes: 200_000_000_000 }),
          );
        },
      ],
    ]);
    for (const { label, quota, expectedBytes } of [
      { label: 'ignores negative frameleaf_quota and falls back to default', quota: -5, expectedBytes: 1_000_000_000 },
      { label: 'accepts explicit zero frameleaf_quota', quota: 0, expectedBytes: 0 },
      { label: 'converts positive decimal GB frameleaf_quota to bytes', quota: 5, expectedBytes: 5_000_000_000 },
    ]) {
      registerCases([
        [
          label,
          async () => {
            const deps = mocks;
            deps.systemMetadata.get.mockResolvedValue(systemConfigStub.oauthWithStorageQuota);
            deps.oauth.getProfileAndOAuthSid.mockResolvedValue({
              profile: OAuthProfileFactory.create({ frameleaf_quota: quota }),
            });
            deps.user.getAdmin.mockResolvedValue(UserFactory.create({ isAdmin: true }));
            deps.user.getByEmail.mockResolvedValue(undefined);
            deps.user.getByOAuthId.mockResolvedValue(undefined);
            deps.user.create.mockResolvedValue(UserFactory.create({ oauthId: 'oauth-id' }));
            deps.session.create.mockResolvedValue(SessionFactory.create());
            await sut.callback(callbackDto, {}, loginDetails);
            expect(deps.user.create).toHaveBeenCalledWith(expect.objectContaining({ quotaSizeInBytes: expectedBytes }));
          },
        ],
      ]);
    }

    registerCases([
      [
        'downloads and converts an OAuth profile picture to webp for a user without one',
        async () => {
          const imageId = newUuid();
          const account = UserFactory.create({ oauthId: 'oauth-id' });
          const profile = OAuthProfileFactory.create({ picture: 'https://auth.example.com/profiles/1.jpg' });
          const rawBytes = new Uint8Array([1, 2, 3, 4, 5]);
          mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.oauthEnabled);
          mocks.oauth.getProfileAndOAuthSid.mockResolvedValue({ profile });
          mocks.user.getByOAuthId.mockResolvedValue(account);
          mocks.crypto.randomUUID.mockReturnValue(imageId);
          mocks.oauth.getProfilePicture.mockResolvedValue(rawBytes.buffer);
          mocks.user.update.mockResolvedValue(account);
          mocks.session.create.mockResolvedValue(SessionFactory.create());
          await sut.callback(callbackDto, {}, loginDetails);
          expect(mocks.user.update).toHaveBeenCalledWith(account.id, {
            profileImagePath: expect.stringContaining(`/data/profile/${account.id}/${imageId}.webp`),
            profileImageAssetId: null,
            profileChangedAt: expect.any(Date),
          });
          expect(mocks.oauth.getProfilePicture).toHaveBeenCalledWith(profile.picture);
          expect(mocks.media.generateThumbnail).toHaveBeenCalledWith(
            Buffer.from(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength),
            expect.objectContaining({ format: 'webp', processInvalidImages: false }),
            expect.stringContaining(`/data/profile/${account.id}/${imageId}.webp`),
          );
        },
      ],
    ]);

    registerCases([
      [
        'completes sign-in without updating profile path when avatar thumbnail generation fails',
        async () => {
          const account = UserFactory.create({ oauthId: 'oauth-id' });
          const profile = OAuthProfileFactory.create({ picture: 'https://auth.example.com/profiles/1.jpg' });
          mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.oauthEnabled);
          mocks.oauth.getProfileAndOAuthSid.mockResolvedValue({ profile });
          mocks.user.getByOAuthId.mockResolvedValue(account);
          mocks.oauth.getProfilePicture.mockResolvedValue(new Uint8Array([1, 2, 3, 4, 5]).buffer);
          mocks.media.generateThumbnail.mockRejectedValue(new Error('not an image'));
          mocks.session.create.mockResolvedValue(SessionFactory.create());
          await expect(sut.callback(callbackDto, {}, loginDetails)).resolves.toBeDefined();
          expect(mocks.user.update).not.toHaveBeenCalled();
          expect(mocks.job.queue).not.toHaveBeenCalled();
        },
      ],
    ]);

    registerCases([
      [
        'skips fetching the OAuth avatar when the account already has a profile image',
        async () => {
          const subject = 'oauth-id';
          const account = UserFactory.create({ oauthId: subject, profileImagePath: 'not-empty' });
          mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.oauthEnabled);
          mocks.oauth.getProfileAndOAuthSid.mockResolvedValue({
            profile: OAuthProfileFactory.create({
              sub: subject,
              email: account.email,
              picture: 'https://auth.example.com/profiles/1.jpg',
            }),
          });
          mocks.user.getByOAuthId.mockResolvedValue(account);
          mocks.user.update.mockResolvedValue(account);
          mocks.session.create.mockResolvedValue(SessionFactory.create());
          await sut.callback(callbackDto, {}, loginDetails);
          expect(mocks.user.update).not.toHaveBeenCalled();
          expect(mocks.oauth.getProfilePicture).not.toHaveBeenCalled();
        },
      ],
    ]);
    {
      it.each([
        {
          label: 'unknown string role',
          config: systemConfigStub.oauthWithAutoRegister,
          claims: { frameleaf_role: 'foo' },
          expectedAdmin: false,
        },
        {
          label: 'admin string role',
          config: systemConfigStub.oauthWithAutoRegister,
          claims: { frameleaf_role: 'admin' },
          expectedAdmin: true,
        },
        {
          label: 'custom roleClaim pointing to admin',
          config: { oauth: { ...systemConfigStub.oauthWithAutoRegister.oauth, roleClaim: 'my_role' } },
          claims: { my_role: 'admin' },
          expectedAdmin: true,
        },
        {
          label: 'role array containing admin',
          config: systemConfigStub.oauthWithAutoRegister,
          claims: { frameleaf_role: ['user', 'admin'] },
          expectedAdmin: true,
        },
        {
          label: 'role array containing only user',
          config: systemConfigStub.oauthWithAutoRegister,
          claims: { frameleaf_role: ['user'] },
          expectedAdmin: false,
        },
      ])('evaluates isAdmin=$expectedAdmin on registration for $label', async ({ config, claims, expectedAdmin }) => {
        mocks.systemMetadata.get.mockResolvedValue(config);
        mocks.oauth.getProfileAndOAuthSid.mockResolvedValue({ profile: OAuthProfileFactory.create(claims) });
        mocks.user.getByEmail.mockResolvedValue(undefined);
        mocks.user.getByOAuthId.mockResolvedValue(undefined);
        mocks.user.getAdmin.mockResolvedValue(UserFactory.create({ isAdmin: true }));
        mocks.user.create.mockResolvedValue(UserFactory.create({ oauthId: 'oauth-id' }));
        mocks.session.create.mockResolvedValue(SessionFactory.create());
        await sut.callback(callbackDto, {}, loginDetails);
        expect(mocks.user.create).toHaveBeenCalledWith(expect.objectContaining({ isAdmin: expectedAdmin }));
      });
    }

    for (const { label, initialAdmin, roleClaim, nextAdmin } of [
      { label: 'promotes a standard user to admin', initialAdmin: false, roleClaim: 'admin', nextAdmin: true },
      { label: 'demotes an admin to standard user', initialAdmin: true, roleClaim: ['user'], nextAdmin: false },
    ]) {
      registerCases([
        [
          `${label} based on frameleaf_role claim on login`,
          async () => {
            const deps = mocks;
            const subject = 'oauth-id';
            const account = UserFactory.create({ isAdmin: initialAdmin, oauthId: subject });
            deps.systemMetadata.get.mockResolvedValue(systemConfigStub.oauthEnabled);
            deps.oauth.getProfileAndOAuthSid.mockResolvedValue({
              profile: OAuthProfileFactory.create({ sub: subject, frameleaf_role: roleClaim }),
            });
            deps.user.getByOAuthId.mockResolvedValue(account);
            deps.user.update.mockResolvedValue({ ...account, isAdmin: nextAdmin });
            deps.session.create.mockResolvedValue(SessionFactory.create());
            await sut.callback(callbackDto, {}, loginDetails);
            expect(deps.user.update).toHaveBeenCalledWith(account.id, { isAdmin: nextAdmin });
          },
        ],
      ]);
    }
    registerCases([
      [
        'leaves isAdmin untouched when no role claim is present on login',
        async () => {
          const deps = mocks;
          const subject = 'oauth-id';
          const account = UserFactory.create({ isAdmin: true, oauthId: subject });
          deps.systemMetadata.get.mockResolvedValue(systemConfigStub.oauthEnabled);
          deps.oauth.getProfileAndOAuthSid.mockResolvedValue({ profile: OAuthProfileFactory.create({ sub: subject }) });
          deps.user.getByOAuthId.mockResolvedValue(account);
          deps.session.create.mockResolvedValue(SessionFactory.create());
          await sut.callback(callbackDto, {}, loginDetails);
          expect(deps.user.update).not.toHaveBeenCalled();
        },
      ],
    ]);
    registerCases([
      [
        'applies role claim immediately after linking an existing account by email',
        async () => {
          const account = UserFactory.create({ isAdmin: false });
          const profile = OAuthProfileFactory.create({ frameleaf_role: 'admin' });
          mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.oauthEnabled);
          mocks.oauth.getProfileAndOAuthSid.mockResolvedValue({ profile });
          mocks.user.getByEmail.mockResolvedValue(account);
          mocks.user.update
            .mockResolvedValueOnce({ ...account, oauthId: profile.sub })
            .mockResolvedValueOnce({ ...account, oauthId: profile.sub, isAdmin: true });
          mocks.session.create.mockResolvedValue(SessionFactory.create());
          await sut.callback(callbackDto, {}, loginDetails);
          expect(mocks.user.update).toHaveBeenCalledWith(account.id, { oauthId: profile.sub });
          expect(mocks.user.update).toHaveBeenCalledWith(account.id, { isAdmin: true });
        },
      ],
    ]);
  }
  describe('OAuth account linking (link / unlink)', runMovedSuite_18);
  function runMovedSuite_18() {
    const linkCallback = { url: 'http://immich/user-settings?code=abc123', state: 'xyz789', codeVerifier: 'foo' };

    registerCases([
      [
        'links an OAuth subject to an API-key authenticated user',
        async () => {
          const account = UserFactory.create();
          const principal = AuthFactory.from(account).apiKey({ permissions: [] }).build();
          const profile = OAuthProfileFactory.create();
          mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.enabled);
          mocks.oauth.getProfileAndOAuthSid.mockResolvedValue({ profile });
          mocks.user.update.mockResolvedValue(account);
          await sut.link(principal, linkCallback, {});
          expect(mocks.user.update).toHaveBeenCalledWith(account.id, { oauthId: profile.sub });
        },
      ],
    ]);

    registerCases([
      [
        'updates the current session oauthSid and bearer token when linking from a session',
        async () => {
          const account = UserFactory.create();
          const activeSession = SessionFactory.create();
          const principal = AuthFactory.from(account).session(activeSession).build();
          mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.enabled);
          mocks.oauth.getProfileAndOAuthSid.mockResolvedValue({
            profile: { sub: 'sub' },
            sid: activeSession.oauthSid ?? undefined,
            idToken: activeSession.oauthBearerToken ?? undefined,
          });
          mocks.user.update.mockResolvedValue(account);
          mocks.session.update.mockResolvedValue(activeSession);
          await sut.link(principal, linkCallback, {});
          expect(mocks.session.update).toHaveBeenCalledWith(activeSession.id, {
            oauthSid: activeSession.oauthSid,
            oauthBearerToken: activeSession.oauthBearerToken,
          });
          expect(mocks.user.update).toHaveBeenCalledWith(account.id, { oauthId: 'sub' });
        },
      ],
    ]);

    registerCases([
      [
        'rejects linking an OAuth subject already owned by another account',
        async () => {
          const account = UserFactory.create();
          const principal = { user: account, apiKey: ApiKeyFactory.create({ permissions: [] }) };
          mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.enabled);
          mocks.oauth.getProfileAndOAuthSid.mockResolvedValue({ profile: OAuthProfileFactory.create() });
          mocks.user.getByOAuthId.mockResolvedValue({ id: 'other-user' } as UserAdmin);
          await expect(sut.link(principal, linkCallback, {})).rejects.toBeInstanceOf(BadRequestException);
          expect(mocks.user.update).not.toHaveBeenCalled();
        },
      ],
    ]);

    it('clears oauthId when unlinking an API-key authenticated account', async () => {
      const account = UserFactory.create();
      const principal = AuthFactory.from(account).apiKey({ permissions: [] }).build();
      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.enabled);
      mocks.user.update.mockResolvedValue(account);

      await sut.unlink(principal);

      expect(mocks.user.update).toHaveBeenCalledWith(account.id, { oauthId: null });
    });

    it('clears both user oauthId and active session OAuth tokens on unlink', async () => {
      const account = UserFactory.create();
      const activeSession = SessionFactory.create();
      const principal = AuthFactory.from(account).session(activeSession).build();
      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.enabled);
      mocks.session.update.mockResolvedValue(activeSession);
      mocks.user.update.mockResolvedValue(account);

      await sut.unlink(principal);

      expect(mocks.session.update).toHaveBeenCalledWith(activeSession.id, { oauthSid: null, oauthBearerToken: null });
      expect(mocks.user.update).toHaveBeenCalledWith(account.id, { oauthId: null });
    });
  }
  describe('PIN code setup (setupPinCode)', runMovedSuite_19);
  function runMovedSuite_19() {
    it('hashes and stores an initial PIN code while locking active sessions', async () => {
      const account = UserFactory.create();
      mocks.user.getForPinCode.mockResolvedValue({ pinCode: null, password: '' });
      mocks.user.setPinCodeAndLockSessions.mockResolvedValue(true);

      await sut.setupPinCode(AuthFactory.create(account), { pinCode: '123456' });

      expect(mocks.user.getForPinCode).toHaveBeenCalledWith(account.id);
      expect(mocks.crypto.hashBcrypt).toHaveBeenCalledWith('123456', SALT_ROUNDS);
      expect(mocks.user.setPinCodeAndLockSessions).toHaveBeenCalledWith(
        account.id,
        { pinCode: null, password: '' },
        expect.any(String),
      );
    });

    it('rejects setup when the account already has a PIN code', async () => {
      const account = UserFactory.create();
      mocks.user.getForPinCode.mockResolvedValue({ pinCode: '123456 (hashed)', password: '' });

      await expect(sut.setupPinCode(AuthFactory.create(account), { pinCode: '123456' })).rejects.toThrow(
        'User already has a PIN code',
      );
    });
  }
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
  describe('unlockSession', runMovedSuite_20);
  function runMovedSuite_20() {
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
  }
  describe('lockSession', runMovedSuite_21);
  function runMovedSuite_21() {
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
  }
  describe('PIN code rotation and reset (changePinCode / resetPinCode)', runMovedSuite_22);
  function runMovedSuite_22() {
    const wireHashedCompare = () => {
      mocks.crypto.compareBcrypt.mockImplementation((raw, hashed) => Promise.resolve(`${raw} (hashed)` === hashed));
    };

    it('updates the PIN code hash, locks sessions atomically, and broadcasts on_session_lock', async () => {
      const account = UserFactory.create();
      mocks.user.getForPinCode.mockResolvedValue({ pinCode: '123456 (hashed)', password: '' });
      mocks.user.setPinCodeAndLockSessions.mockResolvedValue(true);
      wireHashedCompare();
      mocks.session.lockAll.mockResolvedValue();

      await sut.changePinCode(AuthFactory.create(account), { pinCode: '123456', newPinCode: '012345' });

      expect(mocks.crypto.compareBcrypt).toHaveBeenCalledWith('123456', '123456 (hashed)');
      expect(mocks.user.setPinCodeAndLockSessions).toHaveBeenCalledWith(
        account.id,
        { pinCode: '123456 (hashed)', password: '' },
        '012345 (hashed)',
      );
      expect(mocks.session.lockAll).not.toHaveBeenCalled();
      expect(mocks.websocket.clientSend).toHaveBeenCalledWith('on_session_lock', account.id);
    });

    it('rejects changing the PIN code when the supplied current PIN is incorrect', async () => {
      const account = UserFactory.create();
      mocks.user.getForPinCode.mockResolvedValue({ pinCode: '123456 (hashed)', password: '' });
      wireHashedCompare();

      await expect(
        sut.changePinCode(AuthFactory.create(account), { pinCode: '000000', newPinCode: '012345' }),
      ).rejects.toThrow('Wrong PIN code');
    });

    it('clears the PIN code hash atomically and broadcasts on_session_lock on reset', async () => {
      const activeSession = SessionFactory.create();
      const account = UserFactory.create();
      mocks.user.getForPinCode.mockResolvedValue({ pinCode: '123456 (hashed)', password: '' });
      wireHashedCompare();
      mocks.session.lockAll.mockResolvedValue(undefined);
      mocks.session.update.mockResolvedValue(activeSession);
      mocks.user.setPinCodeAndLockSessions.mockResolvedValue(true);

      await sut.resetPinCode(AuthFactory.create(account), { pinCode: '123456' });

      expect(mocks.user.setPinCodeAndLockSessions).toHaveBeenCalledWith(
        account.id,
        { pinCode: '123456 (hashed)', password: '' },
        null,
      );
      expect(mocks.session.lockAll).not.toHaveBeenCalled();
      expect(mocks.websocket.clientSend).toHaveBeenCalledWith('on_session_lock', account.id);
    });

    it('rejects resetting the PIN code when the supplied PIN is incorrect', async () => {
      const account = UserFactory.create();
      mocks.user.getForPinCode.mockResolvedValue({ pinCode: '123456 (hashed)', password: '' });
      wireHashedCompare();

      await expect(sut.resetPinCode(AuthFactory.create(account), { pinCode: '000000' })).rejects.toThrow(
        'Wrong PIN code',
      );
    });
  }
  function resetOuterSuite_1() {
    const context = newTestService(AuthService);
    sut = context.sut;
    mocks = context.mocks;
    mocks.oauth.authorize.mockResolvedValue({ url: 'http://test', state: 'state', codeVerifier: 'codeVerifier' });
    mocks.oauth.getLogoutEndpoint.mockResolvedValue('https://end-session-endpoint');
    mocks.lockedKey.read.mockResolvedValue(null);
    mocks.lockedKey.exists.mockResolvedValue(false);
    mocks.lockedKey.write.mockResolvedValue();
    mocks.lockedKey.delete.mockResolvedValue();
    mocks.lockedKey.pepper.mockResolvedValue(PIN_PEPPER);
    mocks.session.getPinUnlockedUntil.mockResolvedValue(null);
  }
}
function buildFixture_email_1() {
  return 'test@immich.com';
}
function buildFixture_loginDetails_2() {
  return {
    isSecure: true,
    clientIp: '127.0.0.1',
    deviceOS: '',
    deviceType: '',
    appVersion: null,
  };
}
function registerCases(entries: ReadonlyArray<readonly [string, () => Promise<void> | void, number?]>) {
  for (const [label, run, timeout] of entries) {
    it(label, run, timeout);
  }
}
function makeValue<T>(factory: () => T): T {
  return factory();
}
