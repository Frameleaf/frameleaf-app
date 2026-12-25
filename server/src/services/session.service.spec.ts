import { generateKeyPair } from '@frameleaf/locked-crypto';
import { UnauthorizedException } from '@nestjs/common';
import { DatabaseLock, JobStatus } from 'src/enum.js';
import { SessionService } from 'src/services/session.service.js';
import { lockedKeys } from 'src/utils/locked-key-holder.js';
import * as authFactoryMod from 'test/factories/auth.factory.js';
import * as sessionFactoryMod from 'test/factories/session.factory.js';
import * as authStubMod from 'test/fixtures/auth.stub.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

const { AuthFactory } = authFactoryMod;
const { SessionFactory } = sessionFactoryMod;
const { authStub } = authStubMod;

describe('SessionService suite', suiteBlock_1);
function suiteBlock_1() {
  let service: SessionService;
  let deps: ServiceMocks;

  const initHarness = () => {
    const harness = newTestService(SessionService);
    service = harness.sut;
    deps = harness.mocks;
  };

  beforeEach(initHarness);

  it('constructs the service instance', specCase_2);
  function specCase_2() {
    expect(service).toBeDefined();
  }
  describe('onBootstrap', () => {
    it('locks sessions for all users holding locked key files or encrypted items (FL-721)', async () => {
      deps.lockedKey.userIds.mockResolvedValue(['user-1']);
      deps.lockedKey.list.mockResolvedValue([]);
      deps.lockedEncryption.getAllUserIds.mockResolvedValue(['user-2']);
      deps.session.lockAll.mockResolvedValue();

      await service.onBootstrap();

      expect(deps.session.lockAll).toHaveBeenCalledTimes(2);
      expect(deps.session.lockAll).toHaveBeenCalledWith('user-1');
      expect(deps.session.lockAll).toHaveBeenCalledWith('user-2');
      expect(deps.websocket.clientSend).toHaveBeenCalledWith('on_session_lock', 'user-1');
      expect(deps.websocket.clientSend).toHaveBeenCalledWith('on_session_lock', 'user-2');
    });

    it('skips locking when no users have locked key files', async () => {
      deps.lockedKey.userIds.mockResolvedValue([]);
      deps.lockedKey.list.mockResolvedValue([]);
      deps.lockedEncryption.getAllUserIds.mockResolvedValue([]);

      await service.onBootstrap();

      expect(deps.session.lockAll).not.toHaveBeenCalled();
    });
  });

  describe('onAuthChangePassword', () => {
    it('invalidates sibling sessions and tolerates Locked key hook failures (FL-721)', async () => {
      const caller = AuthFactory.from().session().build();
      const { publicKey, privateKey } = generateKeyPair();
      lockedKeys.load(caller.user.id, publicKey, privateKey, new Date(Date.now() + 3_600_000));
      deps.lockedKey.read.mockRejectedValue(new SyntaxError('bad json'));
      deps.lockedKey.exists.mockResolvedValue(true);
      deps.session.lockAll.mockResolvedValue();
      deps.session.invalidateAll.mockResolvedValue(['sibling-session']);

      await expect(
        service.onAuthChangePassword({
          userId: caller.user.id,
          currentSessionId: caller.session!.id,
          invalidateSessions: true,
        }),
      ).resolves.toBeUndefined();

      expect(deps.session.invalidateAll).toHaveBeenCalledWith({
        userId: caller.user.id,
        excludeId: caller.session!.id,
      });
      expect(deps.event.emit).toHaveBeenCalledWith('SessionDelete', { sessionId: 'sibling-session' });
      expect(lockedKeys.has(caller.user.id)).toBe(false);
      lockedKeys.clear();
    });

    it('keeps the other devices signed in when asked to, and still ends their Locked access', async () => {
      deps.session.lockAll.mockResolvedValue();

      await service.onAuthChangePassword({
        userId: 'user-1',
        currentSessionId: 'session-1',
        invalidateSessions: false,
      });

      expect(deps.session.lockAll).toHaveBeenCalledWith('user-1');
      expect(deps.session.invalidateAll).not.toHaveBeenCalled();
    });

    it('revokes elevation in the retained session and drops other sessions (FL-34)', async () => {
      deps.session.lockAll.mockResolvedValue();
      deps.session.invalidateAll.mockResolvedValue(['session-2']);

      await service.onAuthChangePassword({
        userId: 'user-1',
        currentSessionId: 'session-1',
        invalidateSessions: true,
      });

      expect(deps.session.lockAll).toHaveBeenCalledWith('user-1');
      expect(deps.websocket.clientSend).toHaveBeenCalledWith('on_session_lock', 'user-1');
      expect(deps.session.invalidateAll).toHaveBeenCalledWith({ userId: 'user-1', excludeId: 'session-1' });
      expect(deps.event.emit).toHaveBeenCalledWith('SessionDelete', { sessionId: 'session-2' });
      expect(deps.event.emit).not.toHaveBeenCalledWith('SessionDelete', { sessionId: 'session-1' });
    });
  });

  describe('create', () => {
    it('copies the parent session sign-in record onto the child session', async () => {
      const caller = AuthFactory.from().session({ id: 'parent-session' }).build();
      const signInRecord = {
        methods: ['passkey'],
        level: 'verified' as const,
        source: 'local' as const,
        legacy: false,
        authTime: new Date('2026-11-11T10:00:00Z'),
      };
      deps.session.getSignIn.mockResolvedValue(signInRecord);
      deps.session.create.mockResolvedValue(SessionFactory.create());

      await service.create(caller, {});

      expect(deps.session.getSignIn).toHaveBeenCalledWith(caller.session!.id);
      expect(deps.session.create).toHaveBeenCalledWith(
        expect.objectContaining({ parentId: caller.session!.id }),
        undefined,
        signInRecord,
      );
      expect(deps.frameleafAccount.tagSession).not.toHaveBeenCalled();
    });

    it('creates an untagged child when the parent session has no sign-in record', async () => {
      const caller = AuthFactory.from().session({ id: 'parent-session' }).build();
      deps.session.getSignIn.mockResolvedValue(undefined);
      deps.session.create.mockResolvedValue(SessionFactory.create());

      await service.create(caller, {});

      expect(deps.session.create).toHaveBeenCalledWith(expect.anything(), undefined, undefined);
      expect(deps.frameleafAccount.tagSession).not.toHaveBeenCalled();
    });

    it('deletes the child session and throws UnauthorizedException if unlinking won the race', async () => {
      const caller = AuthFactory.from().session({ id: 'parent-session' }).build();
      deps.session.getSignIn.mockResolvedValue({
        methods: ['email_code'],
        level: 'basic',
        source: 'frameleaf',
        legacy: false,
        authTime: new Date(),
      });
      deps.frameleafAccount.getSession.mockResolvedValue({ sessionId: 'parent-session', sub: 'fl-sub' } as never);
      deps.frameleafAccount.getLinkByUser.mockResolvedValue(undefined);
      deps.database.withLock.mockImplementation((_lock, fn) => fn() as never);
      deps.session.create.mockResolvedValue({ ...SessionFactory.create(), id: 'child-session' });
      deps.session.delete.mockResolvedValue();

      await expect(service.create(caller, {})).rejects.toBeInstanceOf(UnauthorizedException);

      expect(deps.database.withLock).toHaveBeenCalledWith(DatabaseLock.FrameleafLinkAuthority, expect.any(Function));
      expect(deps.frameleafAccount.tagSession).not.toHaveBeenCalled();
      expect(deps.session.delete).toHaveBeenCalledWith('child-session');
    });

    it('tags a child of a Frameleaf-linked session with matching account metadata', async () => {
      const caller = AuthFactory.from().session({ id: 'parent-session' }).build();
      const authTime = new Date('2026-11-11T10:00:00Z');
      deps.session.getSignIn.mockResolvedValue({
        methods: ['email_code'],
        level: 'basic',
        source: 'frameleaf',
        legacy: false,
        authTime,
      });
      deps.session.create.mockResolvedValue({ ...SessionFactory.create(), id: 'child-session' });
      deps.frameleafAccount.getSession.mockResolvedValue({
        sessionId: 'parent-session',
        userId: caller.user.id,
        sid: 'fl-sid',
        sub: 'fl-sub',
        authTime,
      } as never);
      deps.frameleafAccount.getLinkByUser.mockResolvedValue({ sub: 'fl-sub' } as never);
      deps.database.withLock.mockImplementation((_lock, fn) => fn() as never);

      await service.create(caller, {});

      expect(deps.frameleafAccount.tagSession).toHaveBeenCalledWith({
        sessionId: 'child-session',
        userId: caller.user.id,
        sid: 'fl-sid',
        sub: 'fl-sub',
        authTime,
      });
    });
  });

  describe('expired session cleanup', suiteBlock_3);
  function suiteBlock_3() {
    it('completes expired session cleanup with Success', specCase_4);
    async function specCase_4() {
      deps.session.cleanup.mockResolvedValue([]);

      await expect(service.handleCleanup()).resolves.toEqual(JobStatus.Success);
    }
  }

  describe('listing user sessions', suiteBlock_5);
  function suiteBlock_5() {
    it('lists active sessions and flags the current device', specCase_6);
    async function specCase_6() {
      const active = SessionFactory.create();
      const secondary = SessionFactory.create();
      const caller = AuthFactory.from().session(active).build();
      deps.session.getByUserId.mockResolvedValue([active, secondary]);

      const expectedSessions = [
        expect.objectContaining({ current: true, id: active.id }),
        expect.objectContaining({ current: false, id: secondary.id }),
      ];
      await expect(service.getAll(caller)).resolves.toEqual(expectedSessions);
      expect(deps.session.getByUserId).toHaveBeenCalledWith(caller.user.id);
    }
  }

  describe('deleteAll', suiteBlock_7);
  function suiteBlock_7() {
    it('revokes every non-current session, logs activity, and emits SessionDelete', specCase_8);
    async function specCase_8() {
      const active = SessionFactory.create();
      const secondary = SessionFactory.create();
      const caller = AuthFactory.from().session(active).build();

      deps.session.getByUserId.mockResolvedValue([active, secondary]);
      deps.session.invalidateAll.mockResolvedValue([secondary.id]);

      await service.deleteAll(caller);

      expect(deps.accountEvent.create).toHaveBeenCalledTimes(1);
      expect(deps.accountEvent.create).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'session-revoked',
          subject: 'android · mobile',
          userId: caller.user.id,
        }),
      );
      const invalidateFilter = { userId: caller.user.id, excludeId: active.id };
      expect(deps.session.invalidateAll).toHaveBeenCalledWith(invalidateFilter);
      expect(deps.event.emit).toHaveBeenCalledWith('SessionDelete', { sessionId: secondary.id });
      expect(deps.event.emit).not.toHaveBeenCalledWith('SessionDelete', { sessionId: active.id });
    }
  }

  describe('lock', () => {
    it('clears pin expiry and notifies only the target session when authorized', async () => {
      deps.access.session.checkOwnerAccess.mockResolvedValue(new Set(['session-1']));
      deps.session.update.mockResolvedValue(SessionFactory.create());

      await service.lock(authStub.user1, 'session-1');

      expect(deps.session.update).toHaveBeenCalledWith('session-1', { pinExpiresAt: null });
      expect(deps.websocket.clientSend).toHaveBeenCalledWith('on_session_lock', 'session-1');
    });

    it('refuses locking a session owned by someone else', async () => {
      deps.access.session.checkOwnerAccess.mockResolvedValue(new Set());

      await expect(service.lock(authStub.user1, 'session-1')).rejects.toThrow();
      expect(deps.session.update).not.toHaveBeenCalled();
      expect(deps.websocket.clientSend).not.toHaveBeenCalled();
    });
  });

  describe('delete', suiteBlock_9);
  function suiteBlock_9() {
    it('revokes an owned session, records the device label, and emits SessionDelete', specCase_10);
    async function specCase_10() {
      deps.access.authDevice.checkOwnerAccess.mockResolvedValue(new Set(['token-1']));
      deps.session.getByUserId.mockResolvedValue([
        SessionFactory.create({ id: 'token-1', deviceType: 'Safari', deviceOS: 'iOS' }),
      ]);
      deps.session.delete.mockResolvedValue();
      await service.delete(authStub.user1, 'token-1');
      expect(deps.accountEvent.create).toHaveBeenCalledTimes(1);
      expect(deps.accountEvent.create).toHaveBeenCalledWith({
        userId: authStub.user1.user.id,
        sessionId: authStub.user1.session?.id ?? null,
        action: 'session-revoked',
        subject: 'iOS · Safari',
      });
      const targetIds = new Set(['token-1']);
      expect(deps.access.authDevice.checkOwnerAccess).toHaveBeenCalledWith(authStub.user1.user.id, targetIds);
      expect(deps.session.delete).toHaveBeenCalledWith('token-1');
      expect(deps.event.emit).toHaveBeenCalledWith('SessionDelete', { sessionId: 'token-1' });
    }

    it('still deletes the session when device lookup fails for activity logging (FL-808)', async () => {
      deps.access.authDevice.checkOwnerAccess.mockResolvedValue(new Set(['token-1']));
      deps.session.getByUserId.mockRejectedValue(new Error('database busy'));
      deps.session.delete.mockResolvedValue();

      await service.delete(authStub.user1, 'token-1');

      expect(deps.session.delete).toHaveBeenCalledWith('token-1');
      expect(deps.event.emit).toHaveBeenCalledWith('SessionDelete', { sessionId: 'token-1' });
      expect(deps.accountEvent.create).not.toHaveBeenCalled();
    });

    it('refuses deletion and emits nothing for another user session', specCase_11);
    async function specCase_11() {
      deps.access.authDevice.checkOwnerAccess.mockResolvedValue(new Set());

      await expect(service.delete(authStub.user1, 'token-1')).rejects.toThrow();

      expect(deps.session.delete).not.toHaveBeenCalled();
      expect(deps.event.emit).not.toHaveBeenCalledWith('SessionDelete', expect.anything());
      expect(deps.accountEvent.create).not.toHaveBeenCalled();
    }
  }
}
