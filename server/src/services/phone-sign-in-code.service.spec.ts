import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { StoredPhoneSignInCode } from 'src/repositories/phone-sign-in-code.repository.js';
import type { LoginDetails } from 'src/services/auth.service.js';
import { SystemMetadataKey } from 'src/enum.js';
import {
  PHONE_APP_GET_URL,
  PHONE_SIGN_IN_CODE_TTL_SECONDS,
  PhoneSignInCodeService,
  buildPhoneAppLink,
} from 'src/services/phone-sign-in-code.service.js';
import { clearConfigCache } from 'src/utils/config.js';
import { AuthFactory } from 'test/factories/auth.factory.js';
import { SessionFactory } from 'test/factories/session.factory.js';
import { UserFactory } from 'test/factories/user.factory.js';
import { type ServiceMocks, newTestService } from 'test/utils.js';

const EXTERNAL_ORIGIN = 'https://photos.example.com';
const LAN_ORIGIN = 'http://192.168.1.50:2283';

const lanDetails: LoginDetails = {
  isSecure: false,
  clientIp: '192.168.1.25',
  deviceType: 'Safari',
  deviceOS: 'macOS',
  browserFamily: 'Safari',
  deviceOSFamily: 'macOS',
  appVersion: null,
};

const remoteDetails: LoginDetails = {
  isSecure: true,
  clientIp: '203.0.113.42',
  via: 'wan',
  deviceType: 'Frameleaf',
  deviceOS: 'iOS',
  browserFamily: undefined,
  deviceOSFamily: 'iOS',
  appVersion: '2.0.0',
};

describe(PhoneSignInCodeService.name, () => {
  let sut: PhoneSignInCodeService;
  let mocks: ServiceMocks;
  let stored: Map<string, StoredPhoneSignInCode>;

  const user = UserFactory.create({ isAdmin: true });
  const parentSession = SessionFactory.create({ id: 'session-parent-1', userId: user.id });

  const sessionAuth = (): AuthDto => ({
    ...AuthFactory.create(user),
    session: { id: parentSession.id, hasElevatedPermission: false },
  });

  beforeEach(() => {
    clearConfigCache();
    ({ sut, mocks } = newTestService(PhoneSignInCodeService));
    stored = new Map();

    mocks.crypto.randomBytesAsText.mockReturnValue('generated-phone-code-token');
    mocks.crypto.hashSha256.mockImplementation((value: string | Buffer) => createHash('sha256').update(value).digest());

    mocks.systemMetadata.get.mockImplementation((key) => {
      if (key === SystemMetadataKey.SystemConfig) {
        return Promise.resolve({ server: { externalDomain: '' } } as never);
      }
      return Promise.resolve(null);
    });

    mocks.phoneSignInCode.create.mockImplementation((hashHex, record) => {
      for (const [existingHash, existing] of stored) {
        if (existing.sessionId === record.sessionId) {
          stored.delete(existingHash);
        }
      }
      stored.set(hashHex, record);
      return Promise.resolve();
    });

    mocks.phoneSignInCode.take.mockImplementation((hashHex) => {
      const value = stored.get(hashHex) ?? null;
      stored.delete(hashHex);
      return Promise.resolve(value);
    });

    mocks.session.get.mockResolvedValue(parentSession);
    mocks.session.getSignIn.mockResolvedValue({
      methods: ['pwd'],
      level: 'basic',
      source: 'local',
      authTime: new Date(),
      legacy: false,
    });
    mocks.session.create.mockResolvedValue(SessionFactory.create({ id: 'session-phone-1', userId: user.id }));
    mocks.user.get.mockResolvedValue(user);
    mocks.frameleafAccount.getSession.mockResolvedValue(undefined);
  });

  it('creates a single-use 10-minute code on the home network and stores only its SHA-256 hash', async () => {
    const before = Date.now();
    const res = await sut.createCode(sessionAuth(), lanDetails, {
      origin: LAN_ORIGIN,
      host: '192.168.1.50:2283',
    });

    expect(res.code).toBe('generated-phone-code-token');
    expect(res.serverUrl).toBe(LAN_ORIGIN);
    expect(res.url).toBe(buildPhoneAppLink(LAN_ORIGIN, res.code));
    expect(res.url).toContain(`${PHONE_APP_GET_URL}#server=`);

    const expiresMs = new Date(res.expiresAt).getTime();
    expect(expiresMs).toBeGreaterThanOrEqual(before + PHONE_SIGN_IN_CODE_TTL_SECONDS * 1000 - 1000);
    expect(expiresMs).toBeLessThanOrEqual(Date.now() + PHONE_SIGN_IN_CODE_TTL_SECONDS * 1000 + 1000);

    const expectedHash = createHash('sha256').update(res.code).digest('hex');
    expect(stored.has(expectedHash)).toBe(true);
    expect(stored.has(res.code)).toBe(false);
    expect(stored.get(expectedHash)).toEqual({
      userId: user.id,
      sessionId: parentSession.id,
      expiresAt: res.expiresAt,
    });
  });

  it('allows creating and redeeming from the server’s external domain over remote access', async () => {
    mocks.systemMetadata.get.mockImplementation((key) => {
      if (key === SystemMetadataKey.SystemConfig) {
        return Promise.resolve({ server: { externalDomain: EXTERNAL_ORIGIN } } as never);
      }
      return Promise.resolve(null);
    });

    const created = await sut.createCode(sessionAuth(), remoteDetails, {
      origin: EXTERNAL_ORIGIN,
      host: 'photos.example.com',
    });

    expect(created.serverUrl).toBe(EXTERNAL_ORIGIN);
    expect(created.url).toBe(buildPhoneAppLink(EXTERNAL_ORIGIN, created.code));

    const redeemed = await sut.redeemCode({ code: created.code }, remoteDetails, {
      origin: EXTERNAL_ORIGIN,
      host: 'photos.example.com',
    });

    expect(redeemed.userId).toBe(user.id);
    expect(redeemed.accessToken).toBeTruthy();
    expect(mocks.session.create).toHaveBeenCalledTimes(1);
  });

  it('rejects API keys and shared links when creating a phone code', async () => {
    const apiKeyAuth: AuthDto = {
      ...AuthFactory.create(user),
      apiKey: { id: 'key-1', permissions: [] },
    };

    await expect(sut.createCode(apiKeyAuth, lanDetails, { host: '192.168.1.50:2283' })).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('rejects creating or redeeming from an untrusted remote address', async () => {
    await expect(
      sut.createCode(sessionAuth(), remoteDetails, { origin: 'https://evil.example', host: 'evil.example' }),
    ).rejects.toThrow(ForbiddenException);

    await expect(
      sut.redeemCode({ code: 'any-code' }, remoteDetails, { origin: 'https://evil.example', host: 'evil.example' }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('consumes the code on the first redeem and rejects replays', async () => {
    const created = await sut.createCode(sessionAuth(), lanDetails, { host: '192.168.1.50:2283' });

    const first = await sut.redeemCode({ code: created.code }, lanDetails, { host: '192.168.1.50:2283' });
    expect(first.userId).toBe(user.id);

    await expect(sut.redeemCode({ code: created.code }, lanDetails, { host: '192.168.1.50:2283' })).rejects.toThrow(
      UnauthorizedException,
    );
  });

  it('rejects an expired code', async () => {
    const created = await sut.createCode(sessionAuth(), lanDetails, { host: '192.168.1.50:2283' });
    const hash = createHash('sha256').update(created.code).digest('hex');
    stored.set(hash, {
      userId: user.id,
      sessionId: parentSession.id,
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    });

    await expect(sut.redeemCode({ code: created.code }, lanDetails, { host: '192.168.1.50:2283' })).rejects.toThrow(
      UnauthorizedException,
    );
  });

  it('rejects redeeming when the issuing session was signed out', async () => {
    const created = await sut.createCode(sessionAuth(), lanDetails, { host: '192.168.1.50:2283' });
    mocks.session.get.mockResolvedValue(undefined);

    await expect(sut.redeemCode({ code: created.code }, lanDetails, { host: '192.168.1.50:2283' })).rejects.toThrow(
      UnauthorizedException,
    );
  });

  it('does not use localhost as the phone server URL', async () => {
    const res = await sut.createCode(sessionAuth(), lanDetails, {
      origin: 'http://localhost:2283',
      host: 'localhost:2283',
    });

    expect(res.serverUrl).toBeNull();
    expect(res.url).toBeNull();
    expect(res.expiresInSeconds).toBe(PHONE_SIGN_IN_CODE_TTL_SECONDS);
  });

  it('preserves parent OAuth sid and notifies sign-in security on redeem', async () => {
    mocks.session.get.mockResolvedValue({ ...parentSession, oauthSid: 'oidc-sid-42' });
    const created = await sut.createCode(sessionAuth(), lanDetails, { host: '192.168.1.50:2283' });

    await sut.redeemCode({ code: created.code }, lanDetails, { host: '192.168.1.50:2283' });

    expect(mocks.session.create).toHaveBeenCalledWith(
      expect.objectContaining({ oauthSid: 'oidc-sid-42' }),
      undefined,
      expect.anything(),
    );
    expect(mocks.signInSecurity.signedIn).toHaveBeenCalledWith(
      user,
      expect.objectContaining({ clientIp: '192.168.1.25' }),
    );
  });
});
