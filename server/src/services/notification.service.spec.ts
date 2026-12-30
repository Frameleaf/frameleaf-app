import type { AdminNotice } from 'src/repositories/event.repository.js';
import type { JobItem } from 'src/types.js';
import { AdminConfigDto, SystemConfig, defaults } from 'src/dtos/config.dto.js';
import {
  AlbumKind,
  AlbumUserRole,
  AssetFileType,
  JobName,
  JobStatus,
  LibraryScope,
  NotificationLevel,
  NotificationType,
  PushEventType,
  UserMetadataKey,
} from 'src/enum.js';
import { NotificationService as NotificationSvc } from 'src/services/notification.service.js';
import { clearConfigCache } from 'src/utils/config.js';
import { NOTIFICATION_CATALOGS, type NotificationCatalogs } from 'src/utils/notification-locale.js';
import { tryPromise } from 'src/utils/promise.js';
import * as albumFactoryMod from 'test/factories/album.factory.js';
import * as assetFileFactoryMod from 'test/factories/asset-file.factory.js';
import * as assetFactoryMod from 'test/factories/asset.factory.js';
import * as authFactoryMod from 'test/factories/auth.factory.js';
import * as userFactoryMod from 'test/factories/user.factory.js';
import * as notificationFixtureMod from 'test/fixtures/notification.stub.js';
import localeFixtures from 'test/fixtures/system-notification-locale.json' with { type: 'json' };
import * as userFixtureMod from 'test/fixtures/user.stub.js';
import { getForAlbum, getForAsset } from 'test/mappers.js';
import * as smallFactoryMod from 'test/small.factory.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

const { newUuid } = smallFactoryMod;

const { AlbumFactory } = albumFactoryMod;
const { AssetFileFactory } = assetFileFactoryMod;
const { AssetFactory } = assetFactoryMod;
const { AuthFactory } = authFactoryMod;
const { UserFactory } = userFactoryMod;
const { notificationStub } = notificationFixtureMod;
const { userStub } = userFixtureMod;

function buildSmtpSystemConfig(
  enabled: boolean,
  transportOverrides: Partial<SystemConfig['notifications']['smtp']['transport']> = {},
): SystemConfig {
  const smtpBlock = {
    ...defaults.notifications.smtp,
    enabled,
    transport: { ...defaults.notifications.smtp.transport, ...transportOverrides },
  };
  return Object.freeze({ ...defaults, notifications: { ...defaults.notifications, smtp: smtpBlock } });
}
const smtpCreds = Object.freeze({
  host: 'localhost',
  ignoreCert: false,
  password: 'test',
  port: 587,
  secure: false,
  username: 'test',
});
const smtpFixtures = Object.freeze({
  disabled: buildSmtpSystemConfig(false),
  enabled: buildSmtpSystemConfig(true),
  withCredentials: buildSmtpSystemConfig(true, smtpCreds),
});
describe('NotificationService', suiteBlock_1);
function suiteBlock_1() {
  let sut: NotificationSvc, mocks: ServiceMocks;
  let service: NotificationSvc, deps: ServiceMocks;
  const initHarness = () => {
    const harness = newTestService(NotificationSvc);
    sut = service = harness.sut;
    mocks = deps = harness.mocks;
    deps.user.getMetadata.mockResolvedValue([]);
    deps.access.album.checkOwnerAccess.mockImplementation((_userId, ids) => Promise.resolve(new Set(ids)));
    deps.access.asset.checkOwnerAccess.mockImplementation((_userId, ids) => Promise.resolve(new Set(ids)));
  };

  beforeEach(initHarness);
  describe('import lost-originals report (FL-1313)', () => {
    const auth = AuthFactory.create();
    const report = {
      ...notificationStub.albumEvent,
      type: NotificationType.SystemMessage,
      data: { kind: 'immich-import-lost-originals', total: 2, items: [{ id: 'a' }, { id: 'b' }] },
    };
    const summary = { kind: 'immich-import-lost-originals', total: 2 };

    beforeEach(() => {
      mocks.access.notification.checkOwnerAccess.mockResolvedValue(new Set([report.id]));
    });

    it('leaves the files out of the list, keeping what the panel links with', async () => {
      mocks.notification.search.mockResolvedValue([report]);
      await expect(sut.search(auth, {})).resolves.toEqual([expect.objectContaining({ data: summary })]);
    });

    it('leaves the files out of the mark-read response', async () => {
      mocks.notification.update.mockResolvedValue(report);
      await expect(sut.update(auth, report.id, { readAt: new Date() })).resolves.toEqual(
        expect.objectContaining({ data: summary }),
      );
    });

    it('still returns the files for one notification', async () => {
      mocks.notification.get.mockResolvedValue(report);
      await expect(sut.get(auth, report.id)).resolves.toMatchObject({ data: report.data });
    });

    it('keeps items on other notification kinds', async () => {
      const other = { ...report, data: { kind: 'noodle-gallery-not-imported', items: ['Spaces'] } };
      mocks.notification.search.mockResolvedValue([other]);
      await expect(sut.search(auth, {})).resolves.toEqual([expect.objectContaining({ data: other.data })]);
    });
  });

  it('awaits client restart publication before sending and awaiting the worker restart', async () => {
    let delivered!: () => void;
    let committed!: () => void;
    mocks.websocket.clientBroadcastAndFlush.mockImplementation(
      () => new Promise<void>((resolve) => (delivered = resolve)),
    );
    mocks.websocket.serverSendAndFlush.mockImplementation(() => new Promise<void>((resolve) => (committed = resolve)));
    let settled = false;
    const restart = sut.onAppRestart({ isMaintenanceMode: true }).then(() => (settled = true));
    expect(mocks.websocket.serverSendAndFlush).not.toHaveBeenCalled();
    delivered();
    await Promise.resolve();
    expect(mocks.websocket.serverSendAndFlush).toHaveBeenCalledWith('AppRestart', { isMaintenanceMode: true });
    expect(settled).toBe(false);
    committed();
    await restart;
    expect(settled).toBe(true);
  });

  it('does not send the worker restart after client publication fails', async () => {
    const error = new Error('publication unavailable');
    mocks.websocket.clientBroadcastAndFlush.mockRejectedValueOnce(error);
    await expect(sut.onAppRestart({ isMaintenanceMode: true })).rejects.toBe(error);
    expect(mocks.websocket.serverSendAndFlush).not.toHaveBeenCalled();
  });

  it('constructs the service instance', specCase_2);
  function specCase_2() {
    expect(service).toBeDefined();
  }
  it('persists origin-rendered text without template metadata and falls back when locale lookup fails (FL-329)', async () => {
    mocks.user.get.mockResolvedValue({
      ...userStub.user1,
      metadata: [
        {
          key: UserMetadataKey.Preferences,
          value: {
            emailNotifications: { enabled: false },
          },
        },
      ],
    } as never);
    mocks.notification.create.mockResolvedValue(notificationStub.albumEvent as never);
    mocks.user.getMetadata.mockResolvedValue([
      {
        key: UserMetadataKey.Preferences,
        value: {
          notifications: { locale: 'en-XA' },
        },
      },
    ]);
    const event = { ownerId: 'owner', userId: userStub.user1.id, senderName: 'Zoë', count: 1, link: null };
    NOTIFICATION_CATALOGS['en-XA'] = (localeFixtures.catalogs as NotificationCatalogs)['en-XA'];
    try {
      await sut.onItemShare(event);
      const first = mocks.notification.create.mock.calls[0][0];
      expect(first).toMatchObject({ title: '[Fixture shared]', description: '[Fixture Zoë shared one item]' });
      expect(first).not.toHaveProperty('systemTemplate');
      mocks.user.getMetadata.mockRejectedValue(new Error('locale lookup unavailable'));
      await sut.onItemShare(event);
      expect(mocks.notification.create.mock.calls[1][0]).toMatchObject({
        title: 'Shared with you',
        description: 'Zoë shared an item with you',
      });
    } finally {
      delete NOTIFICATION_CATALOGS['en-XA'];
    }
  });

  describe('restore drill email (FL-900)', () => {
    const drill = {
      reportId: '00000000-0000-7000-8000-000000000001',
      result: 'failed' as const,
      target: 'managed',
      startedAt: '2026-11-08T03:40:00.000Z',
      backupFrom: '2026-11-08T02:00:00.000Z',
      sample: 0,
      matched: 0,
      durationSeconds: 372,
      failure: 'The recovery key on this server didn’t unlock the backup.',
      failedStep: 'unlock',
    };

    it('emails each administrator who gets emails, once, with the step that failed', async () => {
      const wants = UserFactory.create({ isAdmin: true, email: 'taylor@example.test' });
      const declined = {
        ...UserFactory.create({ isAdmin: true, email: 'off@example.test' }),
        metadata: [{ key: 'preferences', value: { emailNotifications: { enabled: false } } }],
      };
      mocks.user.getAdmins.mockResolvedValue([wants, declined] as never);
      mocks.systemMetadata.get.mockResolvedValue({ notifications: { smtp: { enabled: true } } });
      mocks.email.renderEmail.mockResolvedValue({ html: '<p/>', text: 'text' });

      await sut.onRestoreDrillFinished(drill);

      expect(mocks.email.renderEmail).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            result: 'failed',
            source: 'Frameleaf Cloud',
            stoppedAt: 'Unlock it with your recovery key',
            duration: '6 minutes 12 seconds',
            link: '/user-settings?area=backups&section=cloud',
          }),
        }),
      );
      const mails = mocks.job.queue.mock.calls.filter(([job]) => job.name === JobName.SendMail);
      expect(mails).toHaveLength(1);
      expect(mails[0][0].data).toMatchObject({
        to: 'taylor@example.test',
        subject: 'Your backup didn’t restore: please look',
      });
    });

    it('sends nothing when email is not set up', async () => {
      mocks.user.getAdmins.mockResolvedValue([UserFactory.create({ isAdmin: true })] as never);
      mocks.systemMetadata.get.mockResolvedValue({ notifications: { smtp: { enabled: false } } });
      await sut.onRestoreDrillFinished({ ...drill, result: 'passed', failedStep: null, failure: null });
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });
  });

  describe('sendAutomationMessage (FL-1972)', () => {
    it('notifies the owner at most once an hour per automation', async () => {
      const auth = AuthFactory.create();
      const workflowId = newUuid();
      mocks.notification.findRecentByDedupeKey.mockResolvedValueOnce(null);
      mocks.notification.create.mockResolvedValue(notificationStub.albumEvent as never);

      await expect(
        sut.sendAutomationMessage(auth, { channel: 'notify', workflowId, title: 'New photos', message: 'Three' }),
      ).resolves.toEqual({ sent: true });
      expect(mocks.notification.create).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: auth.user.id,
          type: NotificationType.Custom,
          title: 'New photos',
          data: { kind: 'automation', workflowId, dedupeKey: `automation:${workflowId}` },
        }),
      );

      mocks.notification.findRecentByDedupeKey.mockResolvedValueOnce(notificationStub.albumEvent as never);
      await expect(sut.sendAutomationMessage(auth, { channel: 'notify', workflowId, title: 'Again' })).resolves.toEqual(
        {
          sent: false,
        },
      );
      expect(mocks.notification.create).toHaveBeenCalledTimes(1);
    });

    it('marks only the notice that photos wait for an answer, never an automation’s own message (FL-2491)', async () => {
      const auth = AuthFactory.create();
      const workflowId = newUuid();
      mocks.notification.findRecentByDedupeKey.mockResolvedValue(null);
      mocks.notification.create.mockResolvedValue(notificationStub.albumEvent as never);
      // what an automation's own block sends cannot mark itself
      const message = { channel: 'notify' as const, workflowId, title: 'Hi', asksFirst: true };

      await sut.sendAutomationMessage(auth, message);
      await sut.sendAutomationMessage(auth, message, { asksFirst: true });

      const [[own], [asks]] = mocks.notification.create.mock.calls;
      expect(own.data).not.toHaveProperty('asksFirst');
      expect(asks.data).toMatchObject({ kind: 'automation', workflowId, asksFirst: true });
    });

    it('emails the owner once an hour, and says so when email is not set up', async () => {
      const user = UserFactory.create({ email: 'owner@example.test' });
      const auth = AuthFactory.create(user);
      const workflowId = newUuid();
      mocks.user.get.mockResolvedValue(user as never);
      mocks.systemMetadata.get.mockResolvedValue({ notifications: { smtp: { enabled: false } } });
      await expect(sut.sendAutomationMessage(auth, { channel: 'email', workflowId, title: 'Hi' })).rejects.toThrow(
        'Email is not set up',
      );

      clearConfigCache();
      mocks.systemMetadata.get.mockResolvedValue({ notifications: { smtp: { enabled: true } } });
      mocks.email.renderEmail.mockResolvedValue({ html: '<p/>', text: 'text' });
      await expect(sut.sendAutomationMessage(auth, { channel: 'email', workflowId, title: 'Hi' })).resolves.toEqual({
        sent: true,
      });
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.SendMail,
        data: { to: 'owner@example.test', subject: 'Hi', html: '<p/>', text: 'text' },
      });
      await expect(sut.sendAutomationMessage(auth, { channel: 'email', workflowId, title: 'Hi' })).resolves.toEqual({
        sent: false,
      });
      expect(mocks.job.queue).toHaveBeenCalledTimes(1);
    });
  });

  describe('notifyAdmins (FL-155)', () => {
    const notice = {
      type: NotificationType.SystemMessage,
      level: NotificationLevel.Warning,
      title: 'This server cannot reach Frameleaf Cloud',
      description: 'The last 3 check-ins failed.',
      dedupeKey: 'frameleaf-cloud:heartbeat-failing',
      dedupeDays: 1,
    };

    it('notifies every administrator and tags the notice with its dedupe key', async () => {
      const [first, second] = [UserFactory.create({ isAdmin: true }), UserFactory.create({ isAdmin: true })];
      mocks.user.getAdmins.mockResolvedValue([first, second] as never);
      mocks.notification.findRecentByDedupeKey.mockResolvedValue(null);
      mocks.notification.create.mockResolvedValue(notificationStub.albumEvent as never);

      await expect(sut.notifyAdmins(notice)).resolves.toBe(2);
      expect(mocks.notification.create).toHaveBeenCalledWith(
        expect.objectContaining({ userId: first.id, data: { dedupeKey: notice.dedupeKey } }),
      );
      expect(mocks.websocket.clientSend).toHaveBeenCalledWith('on_notification', second.id, expect.anything());
      expect(mocks.user.getMetadata).not.toHaveBeenCalled();
    });

    it('skips an administrator who already got the same notice within the window', async () => {
      const [first, second] = [UserFactory.create({ isAdmin: true }), UserFactory.create({ isAdmin: true })];
      mocks.user.getAdmins.mockResolvedValue([first, second] as never);
      mocks.notification.findRecentByDedupeKey.mockImplementation((userId) =>
        Promise.resolve(userId === first.id ? { id: 'n1' } : null),
      );
      mocks.notification.create.mockResolvedValue(notificationStub.albumEvent as never);

      await expect(sut.notifyAdmins(notice)).resolves.toBe(1);
      expect(mocks.notification.create).toHaveBeenCalledTimes(1);
      const since = mocks.notification.findRecentByDedupeKey.mock.calls[0][2];
      expect(Date.now() - since.getTime()).toBeGreaterThan(23 * 60 * 60 * 1000);
      expect(Date.now() - since.getTime()).toBeLessThan(25 * 60 * 60 * 1000);
    });

    it('renders current account locales per administrator after dedupe without persisting descriptors (FL-329)', async () => {
      const [first, second, skipped] = Array.from({ length: 3 }, () => UserFactory.create({ isAdmin: true }));
      const error = 'unavailable <b>now</b> $& {count}';
      const registered: AdminNotice = {
        ...notice,
        description: `The last 3 check-ins failed (${error}). Cloud features may pause; local features keep working.`,
        systemTemplate: { version: 1, key: 'cloud-heartbeat-failed', args: { count: 3, error } },
      };
      mocks.user.getAdmins.mockResolvedValue([first, second, skipped] as never);
      mocks.notification.findRecentByDedupeKey.mockImplementation((userId) =>
        Promise.resolve(userId === skipped.id ? { id: 'n1' } : null),
      );
      mocks.notification.create.mockResolvedValue(notificationStub.albumEvent as never);
      mocks.user.getMetadata.mockImplementation((userId) =>
        Promise.resolve([
          {
            key: UserMetadataKey.Preferences,
            value: {
              notifications: {
                locale: userId === first.id ? 'en-XA' : 'fr-CA',
                devices: [{ sessionId: newUuid(), locale: 'fr-CA' }],
              },
            },
          },
        ]),
      );
      NOTIFICATION_CATALOGS['en-XA'] = (localeFixtures.catalogs as NotificationCatalogs)['en-XA'];
      try {
        await expect(sut.notifyAdmins(registered)).resolves.toBe(2);
        expect(mocks.notification.create.mock.calls.map(([item]) => item)).toEqual([
          {
            userId: first.id,
            type: registered.type,
            level: registered.level,
            title: `[Fixture ${registered.title}]`,
            description: `[Fixture ${registered.description}]`,
            data: { dedupeKey: registered.dedupeKey },
          },
          {
            userId: second.id,
            type: registered.type,
            level: registered.level,
            title: registered.title,
            description: registered.description,
            data: { dedupeKey: registered.dedupeKey },
          },
        ]);
        expect(mocks.user.getMetadata.mock.calls).toEqual([[first.id], [second.id]]);
        expect(mocks.websocket.clientSend).toHaveBeenCalledTimes(2);

        mocks.user.getAdmins.mockResolvedValue([first] as never);
        mocks.user.getMetadata.mockRejectedValue(new Error('locale lookup unavailable'));
        await sut.notifyAdmins(registered);
        expect(mocks.notification.create).toHaveBeenLastCalledWith(
          expect.objectContaining({ title: registered.title, description: registered.description }),
        );
        mocks.notification.create.mockRejectedValue(new Error('storage unavailable'));
        await expect(sut.onAdminNotify(registered)).resolves.toBeUndefined();
        expect(mocks.logger.warn).toHaveBeenCalledWith(
          `Unable to notify administrators (${registered.title}): Error: storage unavailable`,
        );
        expect(JSON.stringify(mocks.logger.warn.mock.calls)).not.toContain(error);
      } finally {
        delete NOTIFICATION_CATALOGS['en-XA'];
      }
    });

    it('caps the window at 30 days and always sends a notice without a key', async () => {
      mocks.user.getAdmins.mockResolvedValue([UserFactory.create({ isAdmin: true })] as never);
      mocks.notification.findRecentByDedupeKey.mockResolvedValue(null);
      mocks.notification.create.mockResolvedValue(notificationStub.albumEvent as never);

      await sut.notifyAdmins({ ...notice, dedupeDays: 365 });
      const since = mocks.notification.findRecentByDedupeKey.mock.calls[0][2];
      expect(Date.now() - since.getTime()).toBeLessThanOrEqual(30 * 24 * 60 * 60 * 1000 + 1000);

      mocks.notification.findRecentByDedupeKey.mockClear();
      await sut.notifyAdmins({ ...notice, dedupeKey: undefined });
      expect(mocks.notification.findRecentByDedupeKey).not.toHaveBeenCalled();
      expect(mocks.notification.create).toHaveBeenLastCalledWith(expect.objectContaining({ data: null }));
    });
  });

  describe('live configuration updates (onConfigUpdate)', suiteBlock_3);
  function suiteBlock_3() {
    it('waits for configuration reconciliation before completing the update', async () => {
      let finish!: () => void;
      const reconcile = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
      Reflect.set(deps.websocket, 'awaitConfigUpdate', reconcile);
      const changeEvent = { newConfig: defaults, oldConfig: defaults };
      let completed = false;
      const pending = Promise.resolve(service.onConfigUpdate(changeEvent)).then(() => (completed = true));
      await Promise.resolve();
      expect(completed).toBe(false);
      expect(deps.websocket.clientBroadcast).toHaveBeenCalledWith('on_config_update');
      expect(reconcile).toHaveBeenCalledWith(changeEvent);
      finish();
      await pending;
      expect(completed).toBe(true);
    });

    it('propagates failed remote reconciliation to the configuration caller', specCase_4);
    async function specCase_4() {
      const failure = new Error('Remote configuration reconciliation failed');
      const reconcile = vi.fn().mockRejectedValue(failure);
      Reflect.set(deps.websocket, 'awaitConfigUpdate', reconcile);
      await expect(tryPromise(() => service.onConfigUpdate({ newConfig: defaults, oldConfig: defaults }))).rejects.toBe(
        failure,
      );
    }
  }
  describe('SMTP configuration validation', suiteBlock_5);
  function suiteBlock_5() {
    const verifySmtpCases = [
      { label: 'enabling SMTP', oldConfig: smtpFixtures.disabled, newConfig: smtpFixtures.enabled },
      {
        label: 'modifying SMTP transport fields',
        oldConfig: smtpFixtures.enabled,
        newConfig: smtpFixtures.withCredentials,
      },
    ];
    for (const { label, oldConfig, newConfig } of verifySmtpCases) {
      it(`verifies SMTP transport when ${label}`, runVerifySmtpCase);
      async function runVerifySmtpCase() {
        deps.email.verifySmtp.mockResolvedValue(true);
        await expect(service.onConfigValidate({ oldConfig, newConfig })).resolves.not.toThrow();
        expect(deps.email.verifySmtp).toHaveBeenCalledWith(newConfig.notifications.smtp.transport);
      }
    }
    it.each([
      { label: 'config is unchanged', oldConfig: { ...smtpFixtures.enabled }, newConfig: { ...smtpFixtures.enabled } },
      {
        label: 'AdminConfigDto is unchanged',
        oldConfig: { ...smtpFixtures.enabled },
        newConfig: smtpFixtures.enabled as AdminConfigDto,
      },
      { label: 'SMTP is turned off', oldConfig: { ...smtpFixtures.enabled }, newConfig: { ...smtpFixtures.disabled } },
    ])('skips SMTP verification when $label', async ({ oldConfig, newConfig }) => {
      await expect(service.onConfigValidate({ oldConfig, newConfig })).resolves.not.toThrow();
      expect(deps.email.verifySmtp).not.toHaveBeenCalled();
    });
    it('rejects config save when SMTP verification fails', specCase_6);
    async function specCase_6() {
      deps.email.verifySmtp.mockRejectedValue(new Error('Failed validating smtp'));
      await expect(
        service.onConfigValidate({ oldConfig: smtpFixtures.disabled, newConfig: smtpFixtures.enabled }),
      ).rejects.toBeInstanceOf(Error);
    }
  }
  describe('onJobError (FL-71)', () => {
    beforeEach(() => {
      mocks.user.getAdmin.mockResolvedValue(UserFactory.create({ isAdmin: true }));
      mocks.notification.deleteByDedupeKey.mockResolvedValue([]);
    });

    it.each([
      { name: JobName.NotifyUserSignup, data: { id: 'user-1', password: 'hunter2-secret' } },
      { name: JobName.SendMail, data: { to: 'a@b.c', subject: 's', html: 'hunter2-secret', text: 'hunter2-secret' } },
      {
        name: JobName.PushDeliver,
        data: {
          notice: {
            type: PushEventType.SharedActivity,
            title: 'private title',
            body: 'hunter2-secret',
            systemTemplate: { version: 1, key: 'item-share-one', args: { senderName: 'hunter2-secret' } },
          },
        },
      },
    ] satisfies JobItem[])('never logs the data of a $name job, which carries a password', async (job) => {
      await sut.onJobError({ job, error: new Error('smtp down') });

      expect(mocks.logger.error).toHaveBeenCalledWith(expect.any(String), expect.any(String), '[redacted]');
      expect(JSON.stringify(mocks.logger.error.mock.calls)).not.toContain('hunter2-secret');
    });

    it('tells the admin a library data snapshot did not finish, in plain words that open Backup (FL-657)', async () => {
      mocks.notification.create.mockResolvedValue(notificationStub.albumEvent as never);
      const error = new Error('spawn /usr/lib/postgresql/19/bin/pg_dump ENOENT');

      await sut.onJobError({ job: { name: JobName.DatabaseBackup, data: {} }, error });

      expect(mocks.notification.create).toHaveBeenCalledWith(
        expect.objectContaining({
          type: NotificationType.BackupFailed,
          level: NotificationLevel.Error,
          title: 'Library data snapshot didn’t finish',
          data: { kind: 'library-snapshot-failed', dedupeKey: 'library-snapshot-failed' },
        }),
      );
      // A retry of the same snapshot replaces the earlier notice instead of adding a second one.
      expect(mocks.notification.deleteByDedupeKey).toHaveBeenCalledWith(expect.any(String), 'library-snapshot-failed');
      expect(mocks.notification.deleteByDedupeKey.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.notification.create.mock.invocationCallOrder[0],
      );
      const notice = JSON.stringify(mocks.notification.create.mock.calls);
      expect(notice).not.toContain('pg_dump');
      expect(notice).not.toContain('DatabaseBackup');
      expect(mocks.logger.error).toHaveBeenCalledWith(expect.stringContaining('pg_dump'), expect.any(String), '{}');
    });

    it('removes the notice once a library data snapshot finishes, and ignores other jobs (FL-657)', async () => {
      const admin = UserFactory.create({ isAdmin: true });
      mocks.user.getAdmin.mockResolvedValue(admin);

      await sut.onJobSuccess({ job: { name: JobName.AssetGenerateThumbnails, data: { id: 'asset-1' } } } as never);
      expect(mocks.notification.deleteByDedupeKey).not.toHaveBeenCalled();

      await sut.onJobSuccess({ job: { name: JobName.DatabaseBackup, data: {} } } as never);
      expect(mocks.notification.deleteByDedupeKey).toHaveBeenCalledWith(admin.id, 'library-snapshot-failed');
      // Nothing was removed, so open lists need not read again.
      expect(mocks.websocket.clientSend).not.toHaveBeenCalled();

      // A stale notice was removed: open lists are told to read again, so it leaves them too.
      mocks.notification.deleteByDedupeKey.mockResolvedValue([notificationStub.albumEvent] as never);
      await sut.onJobSuccess({ job: { name: JobName.DatabaseBackup, data: {} } } as never);
      expect(mocks.websocket.clientSend).toHaveBeenCalledWith(
        'on_notification',
        admin.id,
        expect.objectContaining({ id: notificationStub.albumEvent.id }),
      );
    });

    it('still logs the data of other jobs', async () => {
      const job = { name: JobName.AssetGenerateThumbnails, data: { id: 'asset-1' } } as const;
      await sut.onJobError({ job, error: new Error('Input file is missing') });

      expect(mocks.logger.error).toHaveBeenCalledWith(expect.any(String), expect.any(String), JSON.stringify(job.data));
    });
  });

  it.each([undefined, 'Zoë'])('renders an album invitation with sender %s (FL-329)', async (senderName) => {
    const album = AlbumFactory.create({ albumName: 'Lake <b>trip</b> $& {senderName}' });
    mocks.notification.create.mockResolvedValue(notificationStub.albumEvent as never);

    await sut['sendAlbumLocalNotification'](
      { ...album, assets: [], albumUsers: [], sharedLinks: [] },
      userStub.user1.id,
      NotificationType.AlbumInvite,
      { senderName },
    );

    expect(mocks.notification.create).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Shared album invitation',
        description:
          senderName === undefined
            ? `An album (${album.albumName}) was shared with you`
            : `${senderName} shared an album (${album.albumName}) with you`,
      }),
    );
  });

  it.each([undefined, 'Alex'])(
    'invites to a shared space in its own words, and says where to open it, with sender %s (FL-2320)',
    async (senderName) => {
      const space = AlbumFactory.create({ albumName: 'QA walk space', kind: AlbumKind.Space });
      mocks.notification.create.mockResolvedValue(notificationStub.albumEvent as never);

      await sut['sendAlbumLocalNotification'](
        { ...space, assets: [], albumUsers: [], sharedLinks: [] },
        userStub.user1.id,
        NotificationType.AlbumInvite,
        { senderName },
      );

      expect(mocks.notification.create).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'Shared space invitation',
          description:
            senderName === undefined
              ? 'You were invited to join a shared space (QA walk space)'
              : 'Alex invited you to join a shared space (QA walk space)',
          data: JSON.stringify({ albumId: space.id, space: true }),
        }),
      );
    },
  );

  describe('asset visibility websocket events', suiteBlock_7);
  function suiteBlock_7() {
    it('broadcasts on_asset_hidden when an asset is hidden', specCase_8);
    function specCase_8() {
      service.onAssetHide({ assetId: 'asset-id', userId: 'user-id' });
      expect(deps.websocket.clientSend).toHaveBeenCalledWith('on_asset_hidden', 'user-id', 'asset-id');
    }
  }
  describe('onAssetMetadataExtracted', () => {
    it('routes designer updates away from legacy personal clients', async () => {
      const asset = AssetFactory.create({ libraryScope: LibraryScope.Design });
      mocks.asset.getByIdsWithAllRelationsButStacks.mockResolvedValue([{ ...getForAsset(asset), faces: [] }]);
      await sut.onAssetMetadataExtracted({ assetId: asset.id, userId: asset.ownerId, source: 'sidecar-write' });
      expect(mocks.websocket.clientSend).toHaveBeenCalledWith(
        'LibraryAssetUpdateV1',
        asset.ownerId,
        expect.objectContaining({ id: asset.id }),
      );
      expect(mocks.websocket.clientSend).not.toHaveBeenCalledWith(
        'on_asset_update',
        expect.anything(),
        expect.anything(),
      );
    });
    it.each([
      { source: undefined, sent: true },
      { source: 'upload' as const, sent: false },
    ])('announces a re-read that starts nothing else, not an upload (source: $source) (FL-2215)', async (options) => {
      const asset = AssetFactory.create();
      mocks.asset.getByIdsWithAllRelationsButStacks.mockResolvedValue([{ ...getForAsset(asset), faces: [] }] as never);
      mocks.search.getAssetLandmarks.mockResolvedValue([]);

      await sut.onAssetMetadataExtracted({ assetId: asset.id, userId: asset.ownerId, source: options.source });

      expect(mocks.websocket.clientSend.mock.calls.some(([name]) => name === 'on_asset_update')).toBe(options.sent);
    });

    it("sends a Locked item's details to the owner's unlocked sessions only (FL-1767)", async () => {
      const asset = AssetFactory.create();
      mocks.asset.getByIdsWithAllRelationsButStacks.mockResolvedValue([
        { ...getForAsset(asset), isLocked: true, faces: [] },
      ] as never);
      mocks.search.getAssetLandmarks.mockResolvedValue([]);
      mocks.session.getElevatedIds.mockResolvedValue(['unlocked-session']);

      await sut.onAssetMetadataExtracted({ assetId: asset.id, userId: asset.ownerId, source: 'sidecar-write' });

      expect(mocks.session.getElevatedIds).toHaveBeenCalledWith(asset.ownerId);
      expect(mocks.websocket.clientSend).toHaveBeenCalledWith(
        'on_asset_update',
        ['unlocked-session'],
        expect.objectContaining({ id: asset.id }),
      );
      expect(mocks.websocket.clientSend).not.toHaveBeenCalledWith('on_asset_update', asset.ownerId, expect.anything());
      expect(mocks.websocket.clientSendExcept).toHaveBeenCalledWith(
        'on_asset_hidden',
        asset.ownerId,
        ['unlocked-session'],
        asset.id,
      );
    });

    it("treats an item the owner's Locked rules hide like a Locked one (FL-1767)", async () => {
      const asset = AssetFactory.create();
      mocks.asset.getByIdsWithAllRelationsButStacks.mockResolvedValue([{ ...getForAsset(asset), faces: [] }] as never);
      mocks.search.getAssetLandmarks.mockResolvedValue([]);
      mocks.user.getMetadata.mockResolvedValue([
        {
          key: UserMetadataKey.Preferences,
          value: { privacy: { suppression: { tagIds: ['tag-1'], personIds: [], petIds: [], scope: 'owned' } } },
        },
      ] as never);
      mocks.asset.getHiddenContentAssetIds.mockResolvedValue(new Set([asset.id]));
      mocks.session.getElevatedIds.mockResolvedValue(['unlocked-session']);

      await sut.onAssetMetadataExtracted({ assetId: asset.id, userId: asset.ownerId, source: 'sidecar-write' });

      expect(mocks.asset.getHiddenContentAssetIds).toHaveBeenCalledWith(
        [asset.id],
        expect.objectContaining({ hiddenContent: expect.objectContaining({ tagIds: ['tag-1'] }) }),
      );
      // Marked, so the unlocked session never takes it for one that may be shown to others (FL-2499).
      expect(mocks.websocket.clientSend).toHaveBeenCalledWith(
        'on_asset_update',
        ['unlocked-session'],
        expect.objectContaining({ id: asset.id, hiddenByRules: true }),
      );
      expect(mocks.websocket.clientSend).not.toHaveBeenCalledWith('on_asset_update', asset.ownerId, expect.anything());
      expect(mocks.websocket.clientSendExcept).toHaveBeenCalledWith(
        'on_asset_hidden',
        asset.ownerId,
        ['unlocked-session'],
        asset.id,
      );
    });

    it('keeps the landmarks in the update a location edit sends back (LIB-12)', async () => {
      const asset = AssetFactory.from().exif({ latitude: 51.4254, longitude: -116.1773 }).build();
      const landmark = { id: 'Q41858', name: 'Banff National Park', kind: 'park' };
      mocks.asset.getByIdsWithAllRelationsButStacks.mockResolvedValue([getForAsset(asset)] as never);
      mocks.search.getAssetLandmarks.mockResolvedValue([landmark]);
      mocks.map.getLandmarkIcons.mockReturnValue(new Map());

      await sut.onAssetMetadataExtracted({ assetId: asset.id, userId: asset.ownerId, source: 'sidecar-write' });

      expect(mocks.search.getAssetLandmarks).toHaveBeenCalledWith(asset.id);
      expect(mocks.websocket.clientSend).toHaveBeenCalledWith(
        'on_asset_update',
        asset.ownerId,
        expect.objectContaining({ id: asset.id, landmarks: [{ ...landmark, icon: undefined }] }),
      );
    });

    it('sends the saved capture time, zone and people after a date edit (LIB-02)', async () => {
      const dateTimeOriginal = new Date('2026-06-22T23:30:00.000Z');
      const asset = AssetFactory.from()
        .exif({ dateTimeOriginal, timeZone: 'America/Edmonton' })
        .face({}, (face) => face.person({ name: 'Jamie' }))
        .build();
      mocks.asset.getByIdsWithAllRelationsButStacks.mockResolvedValue([getForAsset(asset)] as never);
      mocks.search.getAssetLandmarks.mockResolvedValue([]);

      await sut.onAssetMetadataExtracted({ assetId: asset.id, userId: asset.ownerId, source: 'sidecar-write' });

      expect(mocks.asset.getByIdsWithAllRelationsButStacks).toHaveBeenCalledWith([asset.id], asset.ownerId);
      expect(mocks.websocket.clientSend).toHaveBeenCalledWith(
        'on_asset_update',
        asset.ownerId,
        expect.objectContaining({
          id: asset.id,
          exifInfo: expect.objectContaining({
            dateTimeOriginal: dateTimeOriginal.toISOString(),
            timeZone: 'America/Edmonton',
          }),
          people: [expect.objectContaining({ name: 'Jamie' })],
        }),
      );
    });
  });

  describe('asset show, signup, and album event dispatchers', suiteBlock_9);
  function suiteBlock_9() {
    it('queues thumbnail generation with notify enabled on asset show', specCase_10);
    async function specCase_10() {
      const assetRef = 'show-asset-1';
      await service.onAssetShow({ assetId: assetRef, userId: 'user-id' });
      const expectedJob = { data: { id: assetRef, notify: true }, name: JobName.AssetGenerateThumbnails };
      expect(deps.job.queue).toHaveBeenCalledWith(expectedJob);
    }
    it('skips queuing welcome notification when signup notify flag is false', specCase_11);
    async function specCase_11() {
      await service.onUserSignup({ id: '', notify: false });
      expect(deps.job.queue).not.toHaveBeenCalled();
    }
    it('queues NotifyUserSignup without password data when notify is true', specCase_12);
    async function specCase_12() {
      await service.onUserSignup({ id: '', notify: true });
      expect(deps.job.queue).toHaveBeenCalledWith({ data: { id: '' }, name: JobName.NotifyUserSignup });
      expect(JSON.stringify(deps.job.queue.mock.calls)).not.toContain('password');
    }
    it('broadcasts on_album_update to all members and delays NotifyAlbumUpdate for recipients', specCase_13);
    async function specCase_13() {
      await service.onAlbumUpdate({ id: 'album', userIds: ['1', '42'], recipientIds: ['42'] });
      expect(deps.websocket.clientSend).toHaveBeenCalledWith('on_album_update', '1', 'album');
      expect(deps.websocket.clientSend).toHaveBeenCalledWith('on_album_update', '42', 'album');
      const delayedJob = { data: { delay: 300_000, id: 'album', recipientId: '42' }, name: JobName.NotifyAlbumUpdate };
      expect(deps.job.queue).toHaveBeenCalledExactlyOnceWith(delayedJob);
    }
    it('names the album and who added to it, in sentence case (FL-2126)', async () => {
      const user = UserFactory.create();
      const album = AlbumFactory.from({ albumName: 'Trip' }).albumUser({ userId: user.id }).build();
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.user.get.mockResolvedValue(user);
      mocks.notification.create.mockResolvedValue(notificationStub.albumEvent);
      mocks.email.renderEmail.mockResolvedValue({ html: '', text: '' });
      mocks.assetJob.getAlbumThumbnailFiles.mockResolvedValue([]);

      await sut.onAlbumUpdate({ id: album.id, userIds: [], recipientIds: [user.id], senderName: 'Anna' });
      const queued = mocks.job.queue.mock.calls[0][0];
      expect(queued).toMatchObject({ name: JobName.NotifyAlbumUpdate, data: { senderName: 'Anna' } });
      await sut.handleAlbumUpdate({ id: album.id, recipientId: user.id, senderName: 'Anna' });
      expect(mocks.notification.create).toHaveBeenLastCalledWith(
        expect.objectContaining({ title: 'New in Trip', description: 'Anna added new photos or videos' }),
      );

      // an upload through a shared link has no member to name
      await sut.handleAlbumUpdate({ id: album.id, recipientId: user.id });
      expect(mocks.notification.create).toHaveBeenLastCalledWith(
        expect.objectContaining({ title: 'New in Trip', description: 'New photos or videos were added' }),
      );
    });

    it('broadcasts album updates without queuing mail when recipientIds is empty', specCase_14);
    async function specCase_14() {
      await service.onAlbumUpdate({ id: 'album', userIds: ['1'], recipientIds: [] });
      expect(deps.websocket.clientSend).toHaveBeenCalledWith('on_album_update', '1', 'album');
      expect(deps.job.queue).not.toHaveBeenCalled();
    }
    it('queues NotifyAlbumInvite on album invite events', specCase_15);
    async function specCase_15() {
      await service.onAlbumInvite({ id: '', userId: '42', senderName: 'alice' });
      const inviteJob = { data: { id: '', recipientId: '42', senderName: 'alice' }, name: JobName.NotifyAlbumInvite };
      expect(deps.job.queue).toHaveBeenCalledWith(inviteJob);
    }
  }
  describe('onSharedSpaceReply', () => {
    it('tells the author of the answered comment in the app only, never by email', async () => {
      const album = AlbumFactory.create({ albumName: 'Family', kind: AlbumKind.Space });
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.notification.create.mockResolvedValue(notificationStub.albumEvent);

      await sut.onSharedSpaceReply({
        id: album.id,
        assetId: null,
        activityId: 'reply-1',
        parentActivityId: 'comment-1',
        userId: '42',
        senderName: 'Bo',
      });

      expect(mocks.notification.create).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: '42',
          type: 'SharedSpaceReply',
          description: 'Bo replied to your comment in Family',
          data: JSON.stringify({
            albumId: album.id,
            assetId: null,
            activityId: 'reply-1',
            parentActivityId: 'comment-1',
          }),
        }),
      );
      expect(mocks.websocket.clientSend).toHaveBeenCalledWith('on_notification', '42', expect.anything());
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });

    it.each([
      [AlbumKind.Space, NotificationType.SharedSpaceMention, 'Mentioned in a shared space'],
      [AlbumKind.Album, NotificationType.AlbumUpdate, 'Mentioned in an album'],
    ])('says where somebody was mentioned: %s', async (kind, type, title) => {
      const album = AlbumFactory.create({ albumName: 'Family', kind });
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.notification.create.mockResolvedValue(notificationStub.albumEvent);

      await sut.onSharedSpaceMention({
        id: album.id,
        assetId: null,
        activityId: 'c',
        userIds: ['42'],
        senderName: 'Bo',
      });

      expect(mocks.notification.create).toHaveBeenCalledWith(expect.objectContaining({ userId: '42', type, title }));
      const { data } = mocks.notification.create.mock.calls[0][0];
      expect(JSON.parse(data as string).about).toBe(kind === AlbumKind.Album ? 'mention' : undefined);
    });

    it('does nothing once the space is gone', async () => {
      mocks.album.getById.mockResolvedValue(void 0);

      await sut.onSharedSpaceReply({
        id: newUuid(),
        assetId: null,
        activityId: 'reply-1',
        parentActivityId: 'comment-1',
        userId: '42',
        senderName: 'Bo',
      });

      expect(mocks.notification.create).not.toHaveBeenCalled();
    });
  });

  describe('session, asset, and stack websocket relays', suiteBlock_16);
  function suiteBlock_16() {
    it('emits on_session_delete after 500ms and disconnects the socket after 1500ms', specCase_17);
    function specCase_17() {
      vi.useFakeTimers({ shouldAdvanceTime: false });
      try {
        service.onSessionDelete({ sessionId: 'id' });
        expect(deps.websocket.clientSend).not.toHaveBeenCalled();
        vi.advanceTimersByTime(500);
        expect(deps.websocket.clientSend).toHaveBeenCalledWith('on_session_delete', 'id', 'id');
        expect(deps.websocket.clientDisconnect).not.toHaveBeenCalled();

        vi.advanceTimersByTime(1000);
        expect(deps.websocket.clientDisconnect).toHaveBeenCalledWith('id');
      } finally {
        vi.useRealTimers();
      }
    }
    it.each([
      {
        label: 'onAssetTrash',
        trigger: () => service.onAssetTrash({ assetId: 'asset-id', userId: 'user-id' }),
        expected: ['on_asset_trash', 'user-id', ['asset-id']],
      },
      {
        label: 'onAssetDelete',
        trigger: () => service.onAssetDelete({ assetId: 'asset-id', userId: 'user-id' }),
        expected: ['on_asset_delete', 'user-id', 'asset-id'],
      },
      {
        label: 'onAssetsTrash',
        trigger: () => service.onAssetsTrash({ assetIds: ['asset-id'], userId: 'user-id' }),
        expected: ['on_asset_trash', 'user-id', ['asset-id']],
      },
      {
        label: 'onAssetsRestore',
        trigger: () => service.onAssetsRestore({ assetIds: ['asset-id'], userId: 'user-id' }),
        expected: ['on_asset_restore', 'user-id', ['asset-id']],
      },
      {
        label: 'onStackCreate',
        trigger: () => service.onStackCreate({ stackId: 'stack-id', userId: 'user-id' }),
        expected: ['on_asset_stack_update', 'user-id'],
      },
      {
        label: 'onStackUpdate',
        trigger: () => service.onStackUpdate({ stackId: 'stack-id', userId: 'user-id' }),
        expected: ['on_asset_stack_update', 'user-id'],
      },
      {
        label: 'onStackDelete',
        trigger: () => service.onStackDelete({ stackId: 'stack-id', userId: 'user-id' }),
        expected: ['on_asset_stack_update', 'user-id'],
      },
      {
        label: 'onStacksDelete',
        trigger: () => service.onStacksDelete({ stackIds: ['stack-id'], userId: 'user-id' }),
        expected: ['on_asset_stack_update', 'user-id'],
      },
    ])('forwards $label to websocket clients', ({ trigger, expected }) => {
      trigger();
      expect(deps.websocket.clientSend).toHaveBeenCalledWith(...expected);
    });
  }

  describe('welcome signup email job', suiteBlock_18);
  function suiteBlock_18() {
    it('skips when the newly signed-up user record cannot be found', specCase_19);
    async function specCase_19() {
      const outcome = await service.handleUserSignup({ id: '' });
      expect(outcome).toBe(JobStatus.Skipped);
    }
    it('renders and queues a Welcome to Frameleaf email', specCase_20);
    async function specCase_20() {
      deps.user.get.mockResolvedValue(userStub.admin);
      deps.systemMetadata.get.mockResolvedValue({ server: {} });
      deps.email.renderEmail.mockResolvedValue({ html: '', text: '' });
      const outcome = await service.handleUserSignup({ id: '' });
      expect(outcome).toBe(JobStatus.Success);
      const welcomeMail = {
        data: expect.objectContaining({ subject: 'Welcome to Frameleaf' }),
        name: JobName.SendMail,
      };
      expect(deps.job.queue).toHaveBeenCalledWith(welcomeMail);
    }

    it('never renders a password, even from a job an older version queued (FL-1769)', async () => {
      mocks.user.get.mockResolvedValue(userStub.admin);
      mocks.systemMetadata.get.mockResolvedValue({ server: {} });
      mocks.email.renderEmail.mockResolvedValue({ html: '', text: '' });

      await sut.handleUserSignup({ id: 'user-1', password: 'hunter2-secret' });

      expect(JSON.stringify(mocks.email.renderEmail.mock.calls)).not.toContain('hunter2-secret');
    });
  }
  describe('onItemShare (FL-83 AL-30b)', () => {
    const event = { ownerId: 'owner-1', userId: 'user-1', senderName: 'Taylor', count: 2, link: 'https://x/sharing' };
    const withPrefs = (albumInvite: boolean) =>
      mocks.user.get.mockResolvedValue({
        ...userStub.user1,
        metadata: [{ key: UserMetadataKey.Preferences, value: { emailNotifications: { enabled: true, albumInvite } } }],
      });

    it('notifies the recipient in the app, with the link and no item details', async () => {
      withPrefs(false);
      mocks.notification.create.mockResolvedValue(notificationStub.albumEvent);

      await sut.onItemShare(event);

      expect(mocks.notification.create).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'user-1',
          type: NotificationType.ItemShare,
          description: 'Taylor shared 2 items with you',
          data: JSON.stringify({ ownerId: 'owner-1', count: 2, link: 'https://x/sharing' }),
        }),
      );
      expect(mocks.websocket.clientSend).toHaveBeenCalledWith('on_notification', 'user-1', expect.anything());
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });

    it('emails the recipient when they allow album invitation emails', async () => {
      withPrefs(true);
      mocks.systemMetadata.get.mockResolvedValue({ server: {} });
      mocks.notification.create.mockResolvedValue(notificationStub.albumEvent);
      mocks.email.renderEmail.mockResolvedValue({ html: '', text: '' });

      await sut.onItemShare({ ...event, count: 1 });

      expect(mocks.email.renderEmail).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ count: 1, link: 'https://x/sharing' }) }),
      );
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.SendMail,
        data: expect.objectContaining({ subject: 'Taylor shared an item with you' }),
      });
    });

    it("opens the email with the server's first line of an invitation and its logo choice (FL-426)", async () => {
      withPrefs(true);
      mocks.systemMetadata.get.mockResolvedValue({
        templates: { email: { invitationFirstLine: 'Hi {recipientName}!', showBranding: false } },
      });
      mocks.notification.create.mockResolvedValue(notificationStub.albumEvent);
      mocks.email.renderEmail.mockResolvedValue({ html: '', text: '' });

      await sut.onItemShare({ ...event, count: 1 });

      expect(mocks.email.renderEmail).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ firstLine: 'Hi {recipientName}!', showBranding: false }),
        }),
      );
    });

    it('does nothing for a recipient who is gone', async () => {
      mocks.user.get.mockResolvedValue(void 0);
      await sut.onItemShare(event);
      expect(mocks.notification.create).not.toHaveBeenCalled();
    });
  });

  it('notifies a pending shared-space invitee without attaching private media and drops withdrawn invites', async () => {
    const album = AlbumFactory.create({ kind: AlbumKind.Space, albumThumbnailAssetId: newUuid() });
    const recipient = {
      ...userStub.user1,
      metadata: [
        { key: UserMetadataKey.Preferences, value: { emailNotifications: { enabled: true, albumInvite: true } } },
      ],
    };
    mocks.album.getById.mockResolvedValue(getForAlbum(album));
    mocks.user.get.mockResolvedValue(recipient as never);
    mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set());
    mocks.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set());
    mocks.albumUser.getInvite.mockResolvedValue({
      albumId: album.id,
      userId: recipient.id,
      role: AlbumUserRole.Editor,
      invitedById: null,
      createdAt: new Date(),
    });
    mocks.notification.create.mockResolvedValue(notificationStub.albumEvent);
    mocks.email.renderEmail.mockResolvedValue({ html: '', text: '' });
    mocks.systemMetadata.get.mockResolvedValue({ notifications: { smtp: { enabled: true } } });
    await expect(sut.handleAlbumInvite({ id: album.id, recipientId: recipient.id, senderName: 'Owner' })).resolves.toBe(
      JobStatus.Success,
    );
    expect(mocks.assetJob.getAlbumThumbnailFiles).not.toHaveBeenCalled();
    const queued = mocks.job.queue.mock.calls.find(([job]) => job.name === JobName.SendMail)![0];
    expect(queued.data).toMatchObject({ imageAttachments: undefined });
    mocks.albumUser.getInvite.mockResolvedValue(undefined);
    await expect(sut.handleSendEmail(queued.data as never)).resolves.toBe(JobStatus.Skipped);
    expect(mocks.email.sendEmail).not.toHaveBeenCalled();
  });

  describe('album invitation notification job', suiteBlock_21);
  function suiteBlock_21() {
    const inviteSubject = expect.stringContaining('You have been added to a shared album');
    const invitePayload = { id: '', recipientId: '', senderName: 'foo' };
    function userWithInvitePrefs(enabled: boolean, albumInvite: boolean) {
      const metadata = [{ key: UserMetadataKey.Preferences, value: { emailNotifications: { enabled, albumInvite } } }];
      return Object.assign({}, userStub.user1, { metadata });
    }
    it('skips when the referenced album does not exist', specCase_22);
    async function specCase_22() {
      const outcome = await service.handleAlbumInvite(invitePayload);
      expect(outcome).toBe(JobStatus.Skipped);
      expect(deps.user.get).not.toHaveBeenCalled();
    }
    it('skips when the recipient user cannot be resolved', specCase_23);
    async function specCase_23() {
      deps.album.getById.mockResolvedValue(getForAlbum(AlbumFactory.create()));
      const outcome = await service.handleAlbumInvite(invitePayload);
      expect(outcome).toBe(JobStatus.Skipped);
      expect(deps.job.queue).not.toHaveBeenCalled();
    }
    it.each([
      { label: 'all email notifications disabled', enabled: false, albumInvite: true },
      { label: 'album invite emails disabled', enabled: true, albumInvite: false },
    ])('skips sending mail when the recipient has $label', async ({ enabled, albumInvite }) => {
      deps.album.getById.mockResolvedValue(getForAlbum(AlbumFactory.create()));
      deps.user.get.mockResolvedValue(userWithInvitePrefs(enabled, albumInvite));
      deps.notification.create.mockResolvedValue(notificationStub.albumEvent);

      const outcome = await service.handleAlbumInvite(invitePayload);
      expect(outcome).toBe(JobStatus.Skipped);
    });

    it('queues an album invite email when enabled in recipient preferences', async () => {
      deps.album.getById.mockResolvedValue(getForAlbum(AlbumFactory.create()));
      deps.user.get.mockResolvedValue(userWithInvitePrefs(true, true));
      deps.systemMetadata.get.mockResolvedValue({ server: {} });
      deps.notification.create.mockResolvedValue(notificationStub.albumEvent);
      deps.email.renderEmail.mockResolvedValue({ html: '', text: '' });

      const outcome = await service.handleAlbumInvite(invitePayload);
      expect(outcome).toBe(JobStatus.Success);
      const sendMailJob = { data: expect.objectContaining({ subject: inviteSubject }), name: JobName.SendMail };
      expect(deps.job.queue).toHaveBeenCalledWith(sendMailJob);
    });

    it('omits image attachments when the album cover thumbnail file is missing', specCase_24);
    async function specCase_24() {
      const targetAlbum = AlbumFactory.create({ albumThumbnailAssetId: newUuid() });
      deps.album.getById.mockResolvedValue(getForAlbum(targetAlbum));
      deps.user.get.mockResolvedValue(userWithInvitePrefs(true, true));
      deps.systemMetadata.get.mockResolvedValue({ server: {} });
      deps.notification.create.mockResolvedValue(notificationStub.albumEvent);
      deps.email.renderEmail.mockResolvedValue({ html: '', text: '' });
      deps.assetJob.getAlbumThumbnailFiles.mockResolvedValue([]);

      const outcome = await service.handleAlbumInvite(invitePayload);
      expect(outcome).toBe(JobStatus.Success);
      const expectedThumbType = AssetFileType.Thumbnail;
      const sendMailJob = JobName.SendMail;
      const thumbAssetId = targetAlbum.albumThumbnailAssetId;
      expect(deps.assetJob.getAlbumThumbnailFiles).toHaveBeenCalledWith(thumbAssetId, expectedThumbType);
      const expectedMail = {
        data: expect.objectContaining({ imageAttachments: undefined, subject: inviteSubject }),
        name: sendMailJob,
      };
      expect(deps.job.queue).toHaveBeenCalledWith(expectedMail);
    }
    it('should send invite email without album thumbnail when thumbnail asset is NSFW', async () => {
      const assetFile = AssetFileFactory.create({ type: AssetFileType.Thumbnail });
      const album = AlbumFactory.create({ albumThumbnailAssetId: assetFile.assetId });
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.user.get.mockResolvedValue(userWithInvitePrefs(true, true));
      mocks.systemMetadata.get.mockResolvedValue({
        server: {},
        machineLearning: { nsfwDetection: { hideFromLibrary: true } },
      });
      mocks.notification.create.mockResolvedValue(notificationStub.albumEvent);
      mocks.email.renderEmail.mockResolvedValue({ html: '', text: '' });
      mocks.asset.getHiddenContentAssetIds.mockResolvedValue(new Set([assetFile.assetId]));

      await expect(sut.handleAlbumInvite({ id: '', recipientId: '', senderName: 'foo' })).resolves.toBe(
        JobStatus.Success,
      );
      expect(mocks.asset.getHiddenContentAssetIds).toHaveBeenCalledWith([album.albumThumbnailAssetId], {
        hiddenContent: {
          userId: userStub.user1.id,
          includeNsfw: true,
          tagIds: [],
          personIds: [],
          petIds: [],
          scope: 'owned',
        },
      });
      expect(mocks.assetJob.getAlbumThumbnailFiles).not.toHaveBeenCalled();
      expect(mocks.email.renderEmail).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ cid: undefined }),
        }),
      );
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.SendMail,
        data: expect.objectContaining({
          subject: expect.stringContaining('You have been added to a shared album'),
          imageAttachments: undefined,
        }),
      });
    });

    it('attaches album-thumbnail.jpg when a thumbnail file exists', specCase_25);
    async function specCase_25() {
      const thumbFile = AssetFileFactory.create({ type: AssetFileType.Thumbnail });
      const targetAlbum = AlbumFactory.create({ albumThumbnailAssetId: thumbFile.assetId });
      deps.album.getById.mockResolvedValue(getForAlbum(targetAlbum));
      deps.user.get.mockResolvedValue(userWithInvitePrefs(true, true));
      deps.systemMetadata.get.mockResolvedValue({ server: {} });
      deps.notification.create.mockResolvedValue(notificationStub.albumEvent);
      deps.email.renderEmail.mockResolvedValue({ html: '', text: '' });
      deps.assetJob.getAlbumThumbnailFiles.mockResolvedValue([thumbFile]);

      const outcome = await service.handleAlbumInvite(invitePayload);
      expect(outcome).toBe(JobStatus.Success);
      const expectedThumbType = AssetFileType.Thumbnail;
      const sendMailJob = JobName.SendMail;
      const thumbAssetId = targetAlbum.albumThumbnailAssetId;
      expect(deps.assetJob.getAlbumThumbnailFiles).toHaveBeenCalledWith(thumbAssetId, expectedThumbType);
      const expectedAttachment = [{ cid: expect.anything(), filename: 'album-thumbnail.jpg', path: expect.anything() }];
      const expectedMail = {
        data: expect.objectContaining({ imageAttachments: expectedAttachment, subject: inviteSubject }),
        name: sendMailJob,
      };
      expect(deps.job.queue).toHaveBeenCalledWith(expectedMail);
    }
    it('normalizes cover attachments with arbitrary source extensions to album-thumbnail.jpg', specCase_26);
    async function specCase_26() {
      const coverAsset = AssetFactory.from().file({ type: AssetFileType.Thumbnail }).build();
      const withExifCb = (b: { exif: () => unknown }) => b.exif();
      const baseAlbum = AlbumFactory.from({ albumThumbnailAssetId: coverAsset.id });
      const targetAlbum = baseAlbum.asset(coverAsset, withExifCb as never).build();
      deps.album.getById.mockResolvedValue(getForAlbum(targetAlbum));
      deps.user.get.mockResolvedValue(userWithInvitePrefs(true, true));
      deps.systemMetadata.get.mockResolvedValue({ server: {} });
      deps.notification.create.mockResolvedValue(notificationStub.albumEvent);
      deps.email.renderEmail.mockResolvedValue({ html: '', text: '' });
      deps.assetJob.getAlbumThumbnailFiles.mockResolvedValue([coverAsset.files[0]]);

      const outcome = await service.handleAlbumInvite(invitePayload);
      expect(outcome).toBe(JobStatus.Success);
      const expectedThumbType = AssetFileType.Thumbnail;
      const sendMailJob = JobName.SendMail;
      const thumbAssetId = targetAlbum.albumThumbnailAssetId;
      expect(deps.assetJob.getAlbumThumbnailFiles).toHaveBeenCalledWith(thumbAssetId, expectedThumbType);
      const expectedAttachment = [{ cid: expect.anything(), filename: 'album-thumbnail.jpg', path: expect.anything() }];
      const expectedMail = {
        data: expect.objectContaining({ imageAttachments: expectedAttachment, subject: inviteSubject }),
        name: sendMailJob,
      };
      expect(deps.job.queue).toHaveBeenCalledWith(expectedMail);
    }
  }

  describe('album update notification job', suiteBlock_27);
  function suiteBlock_27() {
    it('skips when the updated album does not exist', specCase_28);
    async function specCase_28() {
      const outcome = await service.handleAlbumUpdate({ id: '', recipientId: '1' });
      expect(outcome).toBe(JobStatus.Skipped);
      expect(deps.user.get).not.toHaveBeenCalled();
    }
    it('skips rendering mail when the recipient account cannot be found', specCase_29);
    async function specCase_29() {
      const missingUserId = 'missing-recipient';
      const targetAlbum = AlbumFactory.from().albumUser({ userId: missingUserId }).build();
      deps.album.getById.mockResolvedValue(getForAlbum(targetAlbum));
      deps.notification.create.mockResolvedValue(notificationStub.albumEvent);
      deps.email.renderEmail.mockResolvedValue({ html: '', text: '' });
      deps.assetJob.getAlbumThumbnailFiles.mockResolvedValue([]);
      await service.handleAlbumUpdate({ id: '', recipientId: missingUserId });
      expect(deps.user.get).toHaveBeenCalledWith(missingUserId, { withDeleted: false });
      expect(deps.email.renderEmail).not.toHaveBeenCalled();
    }
    it.each([
      { label: 'all email notifications disabled', enabled: false, albumUpdate: true },
      { label: 'albumUpdate emails disabled', enabled: true, albumUpdate: false },
    ])('skips rendering update mail when recipient has $label', async ({ enabled, albumUpdate }) => {
      const prefMeta = { key: UserMetadataKey.Preferences, value: { emailNotifications: { enabled, albumUpdate } } };
      const recipient = UserFactory.from().metadata(prefMeta).build();
      const targetAlbum = AlbumFactory.from().albumUser({ userId: recipient.id }).build();
      deps.album.getById.mockResolvedValue(getForAlbum(targetAlbum));
      deps.user.get.mockResolvedValue(recipient);
      deps.notification.create.mockResolvedValue(notificationStub.albumEvent);
      deps.email.renderEmail.mockResolvedValue({ html: '', text: '' });
      deps.assetJob.getAlbumThumbnailFiles.mockResolvedValue([]);

      await service.handleAlbumUpdate({ id: '', recipientId: recipient.id });

      expect(deps.user.get).toHaveBeenCalledWith(recipient.id, { withDeleted: false });
      expect(deps.email.renderEmail).not.toHaveBeenCalled();
    });

    it('renders and queues an album update email for subscribed recipients', specCase_30);
    async function specCase_30() {
      const recipient = UserFactory.create();
      const album = AlbumFactory.from().albumUser({ userId: recipient.id }).build();
      deps.album.getById.mockResolvedValue(getForAlbum(album));
      deps.user.get.mockResolvedValue(recipient);
      deps.notification.create.mockResolvedValue(notificationStub.albumEvent);
      deps.email.renderEmail.mockResolvedValue({ html: '', text: '' });
      deps.assetJob.getAlbumThumbnailFiles.mockResolvedValue([]);

      await service.handleAlbumUpdate({ id: '', recipientId: recipient.id });

      expect(deps.user.get).toHaveBeenCalledWith(recipient.id, { withDeleted: false });
      expect(deps.email.renderEmail).toHaveBeenCalled();
      expect(deps.job.queue).toHaveBeenCalled();
    }
    it('should send update email without album thumbnail when thumbnail asset is NSFW', async () => {
      const user = UserFactory.create();
      const assetFile = AssetFileFactory.create({ type: AssetFileType.Thumbnail });
      const album = AlbumFactory.from({ albumThumbnailAssetId: assetFile.assetId })
        .albumUser({ userId: user.id })
        .build();
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.user.get.mockResolvedValue(user);
      mocks.systemMetadata.get.mockResolvedValue({
        server: {},
        machineLearning: { nsfwDetection: { hideFromLibrary: true } },
      });
      mocks.notification.create.mockResolvedValue(notificationStub.albumEvent);
      mocks.email.renderEmail.mockResolvedValue({ html: '', text: '' });
      mocks.asset.getHiddenContentAssetIds.mockResolvedValue(new Set([assetFile.assetId]));

      await expect(sut.handleAlbumUpdate({ id: '', recipientId: user.id })).resolves.toBe(JobStatus.Success);
      expect(mocks.asset.getHiddenContentAssetIds).toHaveBeenCalledWith([album.albumThumbnailAssetId], {
        hiddenContent: {
          userId: user.id,
          includeNsfw: true,
          tagIds: [],
          personIds: [],
          petIds: [],
          scope: 'owned',
        },
      });
      expect(mocks.assetJob.getAlbumThumbnailFiles).not.toHaveBeenCalled();
      expect(mocks.email.renderEmail).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ cid: undefined }),
        }),
      );
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.SendMail,
        data: expect.objectContaining({
          subject: expect.stringContaining('New media has been added to an album'),
          imageAttachments: undefined,
        }),
      });
    });

    it('replaces any already-queued delayed album update job for the same recipient', specCase_31);
    async function specCase_31() {
      await service.onAlbumUpdate({ id: '1', userIds: ['2'], recipientIds: ['2'] });
      expect(deps.job.removeJob).toHaveBeenCalledWith(JobName.NotifyAlbumUpdate, '1/2');
      const queuedUpdate = { data: { delay: 300_000, id: '1', recipientId: '2' }, name: JobName.NotifyAlbumUpdate };
      expect(deps.job.queue).toHaveBeenCalledWith(queuedUpdate);
    }
  }
  describe('outbound email job handler', suiteBlock_32);
  function suiteBlock_32() {
    it('skips sending when SMTP notifications are turned off', specCase_33);
    async function specCase_33() {
      deps.systemMetadata.get.mockResolvedValue({ notifications: { smtp: { enabled: false } } });
      const outcome = await service.handleSendEmail({ html: '', subject: '', text: '', to: '' });
      expect(outcome).toBe(JobStatus.Skipped);
    }
    const replyToCases = [
      {
        label: 'defaults replyTo to the configured from address',
        smtp: { enabled: true, from: 'test@frameleaf.app' },
        expectedReplyTo: 'test@frameleaf.app',
      },
      {
        label: 'honors an explicit replyTo override',
        smtp: { enabled: true, from: 'test@frameleaf.app', replyTo: 'demo@frameleaf.app' },
        expectedReplyTo: 'demo@frameleaf.app',
      },
    ];
    for (const { label, smtp, expectedReplyTo } of replyToCases) {
      it(label, runReplyToCase);
      async function runReplyToCase() {
        deps.systemMetadata.get.mockResolvedValue({ notifications: { smtp } });
        deps.email.sendEmail.mockResolvedValue({ messageId: '', response: '' });
        const outcome = await service.handleSendEmail({ html: '', subject: '', text: '', to: 'someone@example.com' });
        expect(outcome).toBe(JobStatus.Success);
        expect(deps.email.sendEmail).toHaveBeenCalledWith(expect.objectContaining({ replyTo: expectedReplyTo }));
      }
    }

    it('sends nothing to an account without email (FL-790)', async () => {
      mocks.systemMetadata.get.mockResolvedValue({
        notifications: { smtp: { enabled: true, from: 'test@frameleaf.app' } },
      });

      await expect(sut.handleSendEmail({ html: '', subject: '', text: '', to: '' })).resolves.toBe(JobStatus.Skipped);
      expect(mocks.email.sendEmail).not.toHaveBeenCalled();
    });
  }
  describe('queued album current authority (FL-137)', () => {
    const album = getForAlbum(AlbumFactory.create());
    const recipient = userStub.user1;
    const context = { albumId: album.id, recipientId: recipient.id, kind: 'update' as const };
    const mail = {
      to: recipient.email,
      subject: 'New media has been added to an album - private',
      html: 'old private body',
      text: 'old private text',
      albumMailContext: context,
      imageAttachments: [{ path: '/old/private.webp', filename: 'old.webp', cid: 'album-thumbnail' }],
    };
    beforeEach(() => {
      mocks.album.getById.mockResolvedValue(album);
      mocks.user.get.mockResolvedValue(recipient);
      mocks.systemMetadata.get.mockResolvedValue({ notifications: { smtp: { enabled: true } } });
      mocks.notification.create.mockResolvedValue(notificationStub.albumEvent);
      mocks.email.renderEmail.mockResolvedValue({ html: 'current body', text: 'current text' });
      mocks.email.sendEmail.mockResolvedValue({ messageId: '', response: '' });
      mocks.access.album.checkOwnerAccess.mockImplementation((_user, ids) => Promise.resolve(new Set(ids)));
    });
    it.each(['invite', 'update'] as const)(
      'refuses a queued %s after membership revocation before notification/render',
      async (kind) => {
        mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set());
        mocks.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set());
        const result =
          kind === 'invite'
            ? await sut.handleAlbumInvite({ id: album.id, recipientId: recipient.id, senderName: 'Owner' })
            : await sut.handleAlbumUpdate({ id: album.id, recipientId: recipient.id });
        expect(result).toBe(JobStatus.Skipped);
        expect(mocks.notification.create).not.toHaveBeenCalled();
        expect(mocks.email.renderEmail).not.toHaveBeenCalled();
        expect(mocks.job.queue).not.toHaveBeenCalled();
      },
    );
    it('refuses already prepared album mail after membership revocation', async () => {
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set());
      mocks.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set());
      await expect(sut.handleSendEmail(mail)).resolves.toBe(JobStatus.Skipped);
      expect(mocks.email.sendEmail).not.toHaveBeenCalled();
    });
    it('rebuilds prepared mail rather than sending the old body or attachment path', async () => {
      await expect(sut.handleSendEmail(mail)).resolves.toBe(JobStatus.Success);
      expect(mocks.email.sendEmail).toHaveBeenCalledWith(
        expect.objectContaining({ html: 'current body', text: 'current text', imageAttachments: undefined }),
      );
    });
    it('rechecks membership after asynchronous rendering before sending', async () => {
      mocks.email.renderEmail.mockImplementation(() => {
        mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set());
        mocks.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set());
        return Promise.resolve({ html: 'current body', text: 'current text' });
      });
      await expect(sut.handleSendEmail(mail)).resolves.toBe(JobStatus.Skipped);
      expect(mocks.email.sendEmail).not.toHaveBeenCalled();
    });
    it('does not read a thumbnail file when actual current access is refused', async () => {
      const assetFile = AssetFileFactory.create({ type: AssetFileType.Thumbnail });
      mocks.album.getById.mockResolvedValue({ ...album, albumThumbnailAssetId: assetFile.assetId });
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set());
      await expect(sut.handleAlbumUpdate({ id: album.id, recipientId: recipient.id })).resolves.toBe(JobStatus.Success);
      expect(mocks.assetJob.getAlbumThumbnailFiles).not.toHaveBeenCalled();
      expect(mocks.job.queue).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ imageAttachments: undefined }) }),
      );
    });
    it('refuses a selected thumbnail locked while its mail is rendering', async () => {
      const assetFile = AssetFileFactory.create({ type: AssetFileType.Thumbnail });
      mocks.album.getById.mockResolvedValue({ ...album, albumThumbnailAssetId: assetFile.assetId });
      mocks.assetJob.getAlbumThumbnailFiles.mockResolvedValue([assetFile]);
      mocks.email.renderEmail.mockImplementation(() => {
        mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set());
        return Promise.resolve({ html: 'current body', text: 'current text' });
      });
      await expect(sut.handleSendEmail(mail)).resolves.toBe(JobStatus.Skipped);
      expect(mocks.email.sendEmail).not.toHaveBeenCalled();
    });
    it('rechecks membership after the final attachment lookup', async () => {
      const assetFile = AssetFileFactory.create({ type: AssetFileType.Thumbnail });
      mocks.album.getById.mockResolvedValue({ ...album, albumThumbnailAssetId: assetFile.assetId });
      mocks.assetJob.getAlbumThumbnailFiles.mockResolvedValueOnce([assetFile]).mockImplementationOnce(() => {
        mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set());
        mocks.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set());
        return Promise.resolve([assetFile]);
      });
      await expect(sut.handleSendEmail(mail)).resolves.toBe(JobStatus.Skipped);
      expect(mocks.email.sendEmail).not.toHaveBeenCalled();
    });
    it('rechecks actual access after the final attachment lookup', async () => {
      const assetFile = AssetFileFactory.create({ type: AssetFileType.Thumbnail });
      mocks.album.getById.mockResolvedValue({ ...album, albumThumbnailAssetId: assetFile.assetId });
      mocks.assetJob.getAlbumThumbnailFiles.mockResolvedValueOnce([assetFile]).mockImplementationOnce(() => {
        mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set());
        return Promise.resolve([assetFile]);
      });
      await expect(sut.handleSendEmail(mail)).resolves.toBe(JobStatus.Skipped);
      expect(mocks.email.sendEmail).not.toHaveBeenCalled();
    });
    it.each([
      { subject: 'You have been added to a shared album - secret' },
      { subject: 'New media has been added to an album - secret' },
      { subject: 'old custom album subject', imageAttachments: mail.imageAttachments },
    ])('fails closed on a known unbound legacy album payload %j', async (legacy) => {
      await expect(
        sut.handleSendEmail({ to: recipient.email, html: 'private', text: 'private', ...legacy }),
      ).resolves.toBe(JobStatus.Skipped);
      expect(mocks.email.sendEmail).not.toHaveBeenCalled();
    });
  });
}
