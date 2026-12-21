import { BadRequestException } from '@nestjs/common';
import { hash } from 'bcrypt';
import { Kysely } from 'kysely';
import { AuthType } from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { ClusterGroupRepository } from 'src/repositories/cluster-group.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { SessionRepository } from 'src/repositories/session.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { DB } from 'src/schema/index.js';
import { AuthService } from 'src/services/auth.service.js';
import { mediumFactory, newMediumService } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

let sharedDb: Kysely<DB>;

const createHarness = (database?: Kysely<DB>) =>
  newMediumService(AuthService, {
    database: database ?? sharedDb,
    real: [
      AccessRepository,
      ClusterGroupRepository,
      ConfigRepository,
      CryptoRepository,
      DatabaseRepository,
      SessionRepository,
      SystemMetadataRepository,
      UserRepository,
    ],
    mock: [LoggingRepository, StorageRepository, EventRepository],
  });

const buildAuthRequest = (rawToken: string) => ({
  headers: { cookie: `frameleaf_access_token=${rawToken}` },
  queryParams: {},
  metadata: { adminRoute: false, sharedLinkRoute: false, uri: 'test' },
});

const pauseTokenLookup = (sessions: SessionRepository) => {
  const originalGetByToken = sessions.getByToken.bind(sessions);
  const lookupCaptured = Promise.withResolvers<void>();
  const resumeLookup = Promise.withResolvers<void>();
  const spy = vi.spyOn(sessions, 'getByToken').mockImplementationOnce(async (hashedToken) => {
    const record = await originalGetByToken(hashedToken);
    lookupCaptured.resolve();
    await resumeLookup.promise;
    return record;
  });
  return { lookupCaptured, resumeLookup, spy };
};

beforeAll(async () => {
  sharedDb = await getKyselyDB();
});

describe(AuthService.name, () => {
  describe('PIN elevation and revocation races', () => {
    it('elevates a session only when the verified PIN and password hashes still match the user', async () => {
      const { ctx } = createHarness();
      const sessions = ctx.get(SessionRepository);
      const { user: account } = await ctx.newUser({ pinCode: 'initial-pin-hash', password: 'password-hash' });
      const { session } = await ctx.newSession({ userId: account.id });
      const elevatedUntil = new Date(Date.now() + 3_600_000);
      const verifiedSecrets = { pinCode: 'initial-pin-hash', password: 'password-hash' };

      await expect(sessions.elevate(session.id, account.id, verifiedSecrets, elevatedUntil)).resolves.toBe(true);
      await sessions.update(session.id, { pinExpiresAt: null });

      // Simulate a concurrent PIN rotation occurring between credential verification and elevation write.
      await ctx.get(UserRepository).update(account.id, { pinCode: 'rotated-pin-hash' });
      await expect(sessions.elevate(session.id, account.id, verifiedSecrets, elevatedUntil)).resolves.toBe(false);
      await expect(sessions.get(session.id)).resolves.toEqual(expect.objectContaining({ pinExpiresAt: null }));

      // Elevation must never apply across different user accounts.
      const { user: anotherAccount } = await ctx.newUser({
        pinCode: 'initial-pin-hash',
        password: 'password-hash',
      });
      await expect(sessions.elevate(session.id, anotherAccount.id, verifiedSecrets, elevatedUntil)).resolves.toBe(
        false,
      );
    });

    it('extends active PIN elevation without reviving expired or removed sessions', async () => {
      const { ctx } = createHarness();
      const sessions = ctx.get(SessionRepository);
      const { user: account } = await ctx.newUser();
      const { session } = await ctx.newSession({
        userId: account.id,
        pinExpiresAt: new Date(Date.now() + 60_000),
      });
      const extendedUntil = new Date(Date.now() + 3_600_000);

      await expect(sessions.refreshPinExpiry(session.id, extendedUntil)).resolves.toBe(true);
      await expect(sessions.get(session.id)).resolves.toEqual(expect.objectContaining({ pinExpiresAt: extendedUntil }));

      const pastExpiry = new Date(Date.now() - 1000);
      await sessions.update(session.id, { pinExpiresAt: pastExpiry });
      await expect(sessions.refreshPinExpiry(session.id, extendedUntil)).resolves.toBe(false);
      await expect(sessions.get(session.id)).resolves.toEqual(expect.objectContaining({ pinExpiresAt: pastExpiry }));

      await sessions.delete(session.id);
      await expect(sessions.refreshPinExpiry(session.id, extendedUntil)).resolves.toBe(false);
    });

    it.each(['lock', 'lockAll'] as const)(
      'prevents stale authentication reads from re-elevating after %s',
      async (revocationMode) => {
        const { sut, ctx } = createHarness();
        const sessions = ctx.get(SessionRepository);
        const { user: account } = await ctx.newUser();
        const rawToken = 'pin-refresh-race-token';
        const { session } = await ctx.newSession({
          userId: account.id,
          token: ctx.get(CryptoRepository).hashSha256(rawToken),
          pinExpiresAt: new Date(Date.now() + 60_000),
          updatedAt: new Date(),
        });

        const { lookupCaptured, resumeLookup, spy } = pauseTokenLookup(sessions);
        const inFlightAuth = sut.authenticate(buildAuthRequest(rawToken));

        try {
          await lookupCaptured.promise;
          if (revocationMode === 'lock') {
            await sessions.update(session.id, { pinExpiresAt: null });
          } else {
            await sessions.lockAll(account.id);
          }
          resumeLookup.resolve();

          const auth = await inFlightAuth;
          expect(auth.session?.hasElevatedPermission).toBe(false);

          const persisted = await sessions.get(session.id);
          expect(persisted?.pinExpiresAt).toBeNull();
        } finally {
          resumeLookup.resolve();
          await inFlightAuth.catch(() => {});
          spy.mockRestore();
        }
      },
    );

    it.each(['delete', 'expire'] as const)(
      'rejects authentication when a session is %sd after a stale PIN snapshot',
      async (invalidationMode) => {
        const { sut, ctx } = createHarness();
        const sessions = ctx.get(SessionRepository);
        const { user: account } = await ctx.newUser();
        const rawToken = `pin-refresh-${invalidationMode}`;
        const { session } = await ctx.newSession({
          userId: account.id,
          token: ctx.get(CryptoRepository).hashSha256(rawToken),
          pinExpiresAt: new Date(Date.now() + 60_000),
          updatedAt: new Date(),
        });

        const { lookupCaptured, resumeLookup, spy } = pauseTokenLookup(sessions);
        const inFlightAuth = sut.authenticate(buildAuthRequest(rawToken));

        try {
          await lookupCaptured.promise;
          if (invalidationMode === 'delete') {
            await sessions.delete(session.id);
          } else {
            await sessions.update(session.id, { expiresAt: new Date(Date.now() - 1000) });
          }
          resumeLookup.resolve();

          await expect(inFlightAuth).rejects.toThrow('Invalid user token');
        } finally {
          resumeLookup.resolve();
          await inFlightAuth.catch(() => {});
          spy.mockRestore();
        }
      },
    );
  });

  describe('bulk session invalidation reporting', () => {
    it('returns the exact set of session IDs removed during bulk revocation', async () => {
      const { ctx } = createHarness();
      const sessions = ctx.get(SessionRepository);
      const { user: account } = await ctx.newUser();
      const { user: separateAccount } = await ctx.newUser();
      const { session: activeSession } = await ctx.newSession({ userId: account.id });
      const { session: staleA } = await ctx.newSession({ userId: account.id });
      const { session: staleB } = await ctx.newSession({ userId: account.id });
      const { session: unrelatedSession } = await ctx.newSession({ userId: separateAccount.id });

      const removedOthers = await sessions.invalidateAll({ userId: account.id, excludeId: activeSession.id });
      expect(removedOthers.toSorted()).toEqual([staleA.id, staleB.id].toSorted());

      await expect(sessions.invalidateAll({ userId: account.id, excludeId: activeSession.id })).resolves.toEqual([]);
      await expect(sessions.invalidateAll({ userId: account.id })).resolves.toEqual([activeSession.id]);
      await expect(sessions.get(unrelatedSession.id)).resolves.toBeDefined();
    });
  });

  describe('adminSignUp', () => {
    it('provisions the initial administrator account', async () => {
      const { sut, ctx } = createHarness();
      ctx.getMock(EventRepository).emit.mockResolvedValue();
      const payload = { name: 'Admin', email: 'admin@example.com', password: 'password' };

      await expect(sut.adminSignUp(payload, { ip: '127.0.0.1', via: null })).resolves.toEqual(
        expect.objectContaining({
          id: expect.any(String),
          email: payload.email,
          name: payload.name,
          isAdmin: true,
        }),
      );
    });
  });

  describe('login', () => {
    it('rejects credentials with a mismatched password', async () => {
      const { sut, ctx } = createHarness();
      const hashedPassword = await hash('correct-password', 10);
      const { user: account } = await ctx.newUser({ password: hashedPassword });

      await expect(
        sut.login({ email: account.email, password: 'incorrect-password' }, mediumFactory.loginDetails()),
      ).rejects.toThrow('Incorrect email or password');
    });

    it('returns a populated login payload for valid credentials', async () => {
      const { sut, ctx } = createHarness();
      const plainPassword = 'valid-password';
      const hashedPassword = await hash(plainPassword, 10);
      const { user: account } = await ctx.newUser({ password: hashedPassword, shouldChangePassword: false });

      await expect(
        sut.login({ email: account.email, password: plainPassword }, mediumFactory.loginDetails()),
      ).resolves.toEqual({
        accessToken: expect.any(String),
        isAdmin: account.isAdmin,
        isOnboarded: false,
        name: account.name,
        profileImagePath: account.profileImagePath,
        userId: account.id,
        userEmail: account.email,
        shouldChangePassword: account.shouldChangePassword,
      });
    });
  });

  describe('logout', () => {
    it('returns the standard post-logout redirect payload', async () => {
      const { sut } = createHarness();

      await expect(sut.logout(factory.auth(), AuthType.Password)).resolves.toEqual({
        successful: true,
        redirectUri: '/auth/login?autoLaunch=0',
      });
    });

    it('deletes the persisted session record upon logout', async () => {
      const { sut, ctx } = createHarness();
      const sessions = ctx.get(SessionRepository);
      ctx.getMock(EventRepository).emit.mockResolvedValue();
      const { user: account } = await ctx.newUser();
      const { session } = await ctx.newSession({ userId: account.id });
      const auth = factory.auth({ session, user: account });

      await expect(sessions.get(session.id)).resolves.toEqual(expect.objectContaining({ id: session.id }));
      await expect(sut.logout(auth, AuthType.Password)).resolves.toEqual({
        successful: true,
        redirectUri: '/auth/login?autoLaunch=0',
      });
      await expect(sessions.get(session.id)).resolves.toBeUndefined();
    });
  });

  describe('changePassword', () => {
    it('updates the stored password hash, strips sensitive fields, and permits login with the new password', async () => {
      const { sut, ctx } = createHarness();
      ctx.getMock(EventRepository).emit.mockResolvedValue();
      const credentials = { password: 'old-password', newPassword: 'updated-password' };
      const hashedPassword = await hash(credentials.password, 10);
      const { user: account } = await ctx.newUser({ password: hashedPassword });

      const updatedUser = await sut.changePassword(factory.auth({ user: account }), credentials);

      expect(updatedUser).toEqual(expect.objectContaining({ id: account.id, email: account.email }));
      expect((updatedUser as unknown as Record<string, unknown>).password).toBeUndefined();
      await expect(
        sut.login({ email: account.email, password: credentials.newPassword }, mediumFactory.loginDetails()),
      ).resolves.toBeDefined();
    });

    it('rejects password changes when the supplied current password is invalid', async () => {
      const { sut, ctx } = createHarness();
      const hashedPassword = await hash('actual-password', 10);
      const { user: account } = await ctx.newUser({ password: hashedPassword });
      const attempt = sut.changePassword(factory.auth({ user: account }), {
        password: 'wrong-password',
        newPassword: 'updated-password',
      });

      await expect(attempt).rejects.toThrow(BadRequestException);
      await expect(attempt).rejects.toThrow('Wrong password');
    });
  });
});
