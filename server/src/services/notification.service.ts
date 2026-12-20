import { BadRequestException, Injectable } from '@nestjs/common';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { AdminNotice, ArgOf } from 'src/repositories/event.repository.js';
import type { EmailImageAttachment, IEmailJob, JobOf, UserMetadataItem } from 'src/types.js';
import { JOBS_WITH_SENSITIVE_DATA } from 'src/constants.js';
import { OnEvent, OnJob } from 'src/decorators.js';
import { MapAlbumDto } from 'src/dtos/album.dto.js';
import { mapAsset } from 'src/dtos/asset-response.dto.js';
import { SystemConfigSmtpDto } from 'src/dtos/config.dto.js';
import {
  NotificationDeleteAllDto,
  NotificationDto,
  NotificationSearchDto,
  NotificationUpdateAllDto,
  NotificationUpdateDto,
  mapNotification,
  mapNotificationSummary,
} from 'src/dtos/notification.dto.js';
import { type EmailMessageKey, emailLocale, emailText } from 'src/emails/components/email-locale.js';
import {
  AlbumKind,
  AssetFileType,
  JobName,
  JobStatus,
  LibraryScope,
  NotificationLevel,
  NotificationType,
  Permission,
  QueueName,
} from 'src/enum.js';
import { EmailTemplate } from 'src/repositories/email.repository.js';
import { BaseService } from 'src/services/base.service.js';
import { getFilenameExtension } from 'src/utils/file.js';
import { type HiddenContentFilter, hasHiddenContentFilter } from 'src/utils/hidden-content.js';
import {
  MailAccountNotConnectedError,
  readMailConnection,
  sendConnectedEmail,
  signInProviderOf,
} from 'src/utils/mail-connection.js';
import { isNsfwHidingEnabled } from 'src/utils/misc.js';
import {
  type NotificationText,
  type SystemNotificationTemplate,
  notificationLocaleOf,
  renderSystemNotification,
} from 'src/utils/notification-locale.js';
import { isEqualObject } from 'src/utils/object.js';
import { getPreferences, localeOf } from 'src/utils/preferences.js';
import { serverTimeZone } from 'src/utils/server-time-zone.js';

/** The notice, and its dedupe key, for a library data snapshot that didn't finish (FL-657). */
const LIBRARY_SNAPSHOT_FAILED = 'library-snapshot-failed';

const HOUR_MS = 60 * 60 * 1000;
/** FL-1972: when each automation last emailed its owner, by `<userId>:<workflowId>`. */
const automationEmailSentAt = new Map<string, number>();

@Injectable()
export class NotificationService extends BaseService {
  private static albumUpdateEmailDelayMs = 300_000;

  async search(auth: AuthDto, dto: NotificationSearchDto): Promise<NotificationDto[]> {
    const items = await this.notificationRepository.search(auth.user.id, dto);
    return items.map((item) => mapNotificationSummary(item));
  }

  async updateAll(auth: AuthDto, dto: NotificationUpdateAllDto) {
    await this.requireAccess({ auth, ids: dto.ids, permission: Permission.NotificationUpdate });
    await this.notificationRepository.updateAll(dto.ids, {
      readAt: dto.readAt,
    });
  }

  async deleteAll(auth: AuthDto, dto: NotificationDeleteAllDto) {
    await this.requireAccess({ auth, ids: dto.ids, permission: Permission.NotificationDelete });
    await this.notificationRepository.deleteAll(dto.ids);
  }

  async get(auth: AuthDto, id: string) {
    await this.requireAccess({ auth, ids: [id], permission: Permission.NotificationRead });
    const item = await this.notificationRepository.get(id);
    if (!item) {
      throw new BadRequestException('Notification not found');
    }
    return mapNotification(item);
  }

  async update(auth: AuthDto, id: string, dto: NotificationUpdateDto) {
    await this.requireAccess({ auth, ids: [id], permission: Permission.NotificationUpdate });
    const item = await this.notificationRepository.update(id, {
      readAt: dto.readAt,
    });
    return mapNotificationSummary(item);
  }

  async delete(auth: AuthDto, id: string) {
    await this.requireAccess({ auth, ids: [id], permission: Permission.NotificationDelete });
    await this.notificationRepository.delete(id);
  }

  @OnJob({ name: JobName.NotificationsCleanup, queue: QueueName.BackgroundTask })
  async onNotificationsCleanup() {
    await this.notificationRepository.cleanup();
  }

  @OnEvent({ name: 'JobError' })
  async onJobError({ job, error }: ArgOf<'JobError'>) {
    const admin = await this.userRepository.getAdmin();
    if (!admin) {
      return;
    }

    // FL-71: the signup notice and its mail carry a password, which never goes to the log
    const data = JOBS_WITH_SENSITIVE_DATA.has(job.name) ? '[redacted]' : JSON.stringify(job.data);
    this.logger.error(`Unable to run job handler (${job.name}): ${error}`, error?.stack, data);

    switch (job.name) {
      // FL-657: retail wording; the error itself stays in the log above. A click opens Backup › On this server.
      // The queue retries a failed snapshot once and this event comes on every attempt, so the notice
      // replaces any earlier one, and a snapshot that then succeeds removes it (`onJobSuccess`).
      case JobName.DatabaseBackup: {
        await this.notificationRepository.deleteByDedupeKey(admin.id, LIBRARY_SNAPSHOT_FAILED);
        const text = await this.localText(
          admin.id,
          { version: 1, key: 'library-snapshot-failed', args: {} },
          {
            title: 'Library data snapshot didn’t finish',
            body: 'The snapshot of your albums, people, edits and settings didn’t finish. Open Backup › On this server to try again.',
          },
        );
        const item = await this.notificationRepository.create({
          userId: admin.id,
          type: NotificationType.BackupFailed,
          level: NotificationLevel.Error,
          ...text,
          data: { kind: LIBRARY_SNAPSHOT_FAILED, dedupeKey: LIBRARY_SNAPSHOT_FAILED },
        });

        this.websocketRepository.clientSend('on_notification', admin.id, mapNotification(item));
        break;
      }

      default: {
        return;
      }
    }
  }

  /** FL-657: a library data snapshot that finished makes an earlier "didn't finish" notice stale. */
  @OnEvent({ name: 'JobSuccess' })
  async onJobSuccess({ job }: ArgOf<'JobSuccess'>) {
    if (job.name !== JobName.DatabaseBackup) {
      return;
    }
    const admin = await this.userRepository.getAdmin();
    if (!admin) {
      return;
    }
    const [removed] = await this.notificationRepository.deleteByDedupeKey(admin.id, LIBRARY_SNAPSHOT_FAILED);
    if (removed) {
      // Open notification lists read the list again on this event, so the stale notice leaves them too.
      this.websocketRepository.clientSend('on_notification', admin.id, mapNotification(removed));
    }
  }

  @OnEvent({ name: 'ConfigUpdate' })
  async onConfigUpdate({ oldConfig, newConfig }: ArgOf<'ConfigUpdate'>) {
    this.websocketRepository.clientBroadcast('on_config_update');
    await this.websocketRepository.awaitConfigUpdate({ oldConfig, newConfig });
  }

  @OnEvent({ name: 'AppRestart' })
  async onAppRestart(state: ArgOf<'AppRestart'>) {
    await this.websocketRepository.clientBroadcastAndFlush('AppRestartV1', {
      isMaintenanceMode: state.isMaintenanceMode,
    });

    await this.websocketRepository.serverSendAndFlush('AppRestart', state);
  }

  @OnEvent({ name: 'ConfigValidate', priority: -100 })
  async onConfigValidate({ oldConfig, newConfig }: ArgOf<'ConfigValidate'>) {
    try {
      if (
        newConfig.notifications.smtp.enabled &&
        !isEqualObject(oldConfig.notifications.smtp, newConfig.notifications.smtp)
      ) {
        // FL-379: a connected account has no mail server to check; it must be connected instead
        const provider = signInProviderOf(newConfig.notifications.smtp.transport.type);
        if (provider) {
          const connection = await readMailConnection(this.mailDeps);
          if (connection?.provider !== provider) {
            throw new MailAccountNotConnectedError(provider);
          }
        } else {
          await this.emailRepository.verifySmtp(newConfig.notifications.smtp.transport);
        }
      }
    } catch (error: Error | any) {
      if (error instanceof MailAccountNotConnectedError) {
        throw error;
      }
      this.logger.error(`Failed to validate SMTP configuration: ${error}`, error?.stack);
      throw new Error('Invalid SMTP configuration', { cause: error });
    }
  }

  @OnEvent({ name: 'AssetHide' })
  onAssetHide({ assetId, userId }: ArgOf<'AssetHide'>) {
    this.websocketRepository.clientSend('on_asset_hidden', userId, assetId);
  }

  @OnEvent({ name: 'AssetShow' })
  async onAssetShow({ assetId }: ArgOf<'AssetShow'>) {
    await this.jobRepository.queue({ name: JobName.AssetGenerateThumbnails, data: { id: assetId, notify: true } });
  }

  @OnEvent({ name: 'AssetLocalEffects' })
  async onAssetLocalEffects(bundle: ArgOf<'AssetLocalEffects'>) {
    const removed = await this.mediaOperationRepository.listRevokedSourceAdmissions(bundle.revocations);
    const admissions = new Map(
      [...removed, ...(bundle.lockedCascade?.interactiveAdmissions ?? [])].map((row) => [row.id, row]),
    )
      .values()
      .toArray();
    const audiences = new Set([bundle.ownerId, ...admissions.map((row) => row.ownerId)]);
    for (const ownerId of audiences)
      this.websocketRepository.clientSend('AssetLocalEffectsV1', ownerId, {
        streamEpoch: bundle.streamEpoch,
        sequence: bundle.sequence,
        effectId: bundle.effectId,
        assetIds:
          ownerId === bundle.ownerId
            ? [
                ...new Set([
                  ...bundle.assets.map((row) => row.assetId),
                  ...bundle.stacks.flatMap((row) => row.memberAssetIds),
                ]),
              ]
            : [],
        revokedOperationIds: admissions.filter((row) => row.ownerId === ownerId).map((row) => row.id),
      });
  }

  @OnEvent({ name: 'AssetTrash' })
  onAssetTrash({ assetId, userId }: ArgOf<'AssetTrash'>) {
    this.websocketRepository.clientSend('on_asset_trash', userId, [assetId]);
  }

  @OnEvent({ name: 'AssetDelete' })
  onAssetDelete({ assetId, userId }: ArgOf<'AssetDelete'>) {
    this.websocketRepository.clientSend('on_asset_delete', userId, assetId);
  }

  @OnEvent({ name: 'AssetTrashAll' })
  onAssetsTrash({ assetIds, userId }: ArgOf<'AssetTrashAll'>) {
    this.websocketRepository.clientSend('on_asset_trash', userId, assetIds);
  }

  @OnEvent({ name: 'AssetMetadataExtracted' })
  async onAssetMetadataExtracted({ assetId, userId, source }: ArgOf<'AssetMetadataExtracted'>) {
    // No source is a re-read that starts nothing else (FL-2215), so nothing later announces what it changed.
    if (source !== 'sidecar-write' && source !== undefined) {
      return;
    }

    const [asset] = await this.assetRepository.getByIdsWithAllRelationsButStacks([assetId], userId);
    if (asset) {
      this.sendOwnAssetEvent(
        await this.getOwnAssetAudience(userId, [asset]),
        asset.libraryScope === LibraryScope.Design ? 'LibraryAssetUpdateV1' : 'on_asset_update',
        asset.id,
        await this.withNamedPlace(
          await this.withLandmarks(mapAsset(asset, { auth: { user: { id: userId } } as AuthDto })),
          userId,
        ),
      );
    }
  }

  @OnEvent({ name: 'AssetRestoreAll' })
  onAssetsRestore({ assetIds, userId }: ArgOf<'AssetRestoreAll'>) {
    this.websocketRepository.clientSend('on_asset_restore', userId, assetIds);
  }

  @OnEvent({ name: 'StackCreate' })
  onStackCreate({ userId }: ArgOf<'StackCreate'>) {
    this.websocketRepository.clientSend('on_asset_stack_update', userId);
  }

  @OnEvent({ name: 'StackUpdate' })
  onStackUpdate({ userId }: ArgOf<'StackUpdate'>) {
    this.websocketRepository.clientSend('on_asset_stack_update', userId);
  }

  @OnEvent({ name: 'StackDelete' })
  onStackDelete({ userId }: ArgOf<'StackDelete'>) {
    this.websocketRepository.clientSend('on_asset_stack_update', userId);
  }

  @OnEvent({ name: 'StackDeleteAll' })
  onStacksDelete({ userId }: ArgOf<'StackDeleteAll'>) {
    this.websocketRepository.clientSend('on_asset_stack_update', userId);
  }

  @OnEvent({ name: 'UserSignup' })
  async onUserSignup({ notify, id }: ArgOf<'UserSignup'>) {
    if (notify) {
      await this.jobRepository.queue({ name: JobName.NotifyUserSignup, data: { id } });
    }
  }

  @OnEvent({ name: 'UserDelete' })
  onUserDelete({ id }: ArgOf<'UserDelete'>) {
    this.websocketRepository.clientBroadcast('on_user_delete', id);
  }

  @OnEvent({ name: 'AlbumUpdate' })
  async onAlbumUpdate({ id, userIds, recipientIds, senderName }: ArgOf<'AlbumUpdate'>) {
    for (const userId of userIds) {
      this.websocketRepository.clientSend('on_album_update', userId, id);
    }

    for (const recipientId of recipientIds) {
      await this.jobRepository.removeJob(JobName.NotifyAlbumUpdate, `${id}/${recipientId}`);
      await this.jobRepository.queue({
        name: JobName.NotifyAlbumUpdate,
        data: { id, recipientId, senderName, delay: NotificationService.albumUpdateEmailDelayMs },
      });
    }
  }

  /**
   * FL-1972: "Notify me" and "Email me" from an automation. They only ever reach the automation's owner
   * (the caller), never anyone else. An automation runs once per photo, so each automation sends at most
   * one notification and one email an hour; later ones in that hour are left out.
   */
  async sendAutomationMessage(
    auth: AuthDto,
    {
      channel,
      workflowId,
      title,
      message,
    }: { channel: 'notify' | 'email'; workflowId: string; title: string; message?: string },
  ): Promise<{ sent: boolean }> {
    const subject = title.trim().slice(0, 200) || 'Automation';
    const body = (message ?? '').trim().slice(0, 2000);
    const since = new Date(Date.now() - HOUR_MS);
    if (channel === 'notify') {
      const dedupeKey = `automation:${workflowId}`;
      if (await this.notificationRepository.findRecentByDedupeKey(auth.user.id, dedupeKey, since)) {
        return { sent: false };
      }
      const item = await this.notificationRepository.create({
        userId: auth.user.id,
        type: NotificationType.Custom,
        level: NotificationLevel.Info,
        title: subject,
        description: body || undefined,
        data: { kind: 'automation', workflowId, dedupeKey },
      });
      this.websocketRepository.clientSend('on_notification', auth.user.id, mapNotification(item));
      return { sent: true };
    }

    // ponytail: the hourly email limit is kept in this process; one worker runs automations today
    const key = `${auth.user.id}:${workflowId}`;
    const last = automationEmailSentAt.get(key);
    if (last && last > since.getTime()) {
      return { sent: false };
    }
    const { notifications, server, templates } = await this.getConfig({ withCache: true });
    const user = await this.userRepository.get(auth.user.id, { withDeleted: false });
    if (!notifications.smtp.enabled || !user?.email) {
      throw new Error('Email is not set up on this server. An administrator can set it up in Settings.');
    }
    automationEmailSentAt.set(key, Date.now());
    const locale = localeOf(user.metadata);
    const { html, text } = await this.emailRepository.renderEmail({
      template: EmailTemplate.AUTOMATION_MESSAGE,
      data: {
        locale,
        baseUrl: await this.getPublicUrl(server),
        showBranding: templates.email.showBranding,
        title: subject,
        message: body,
      },
    });
    await this.jobRepository.queue({ name: JobName.SendMail, data: { to: user.email, subject, html, text } });
    return { sent: true };
  }

  @OnEvent({ name: 'AlbumInvite' })
  async onAlbumInvite({ id, userId, senderName }: ArgOf<'AlbumInvite'>) {
    await this.jobRepository.queue({ name: JobName.NotifyAlbumInvite, data: { id, recipientId: userId, senderName } });
  }

  /**
   * FL-83 (AL-30b): items were shared with a person. The notification album invitations use: one
   * in-app notification, and an email when the recipient allows album invitation emails. Both carry
   * the share link (`resolveShareBaseUrl`); neither names or shows an item, so nothing about the
   * items reaches the recipient outside the access checks.
   */
  @OnEvent({ name: 'ItemShare' })
  async onItemShare({ ownerId, userId, senderName, count, link, fromAutomation }: ArgOf<'ItemShare'>) {
    const recipient = await this.userRepository.get(userId, { withDeleted: false });
    if (!recipient) {
      return;
    }
    // FL-1972: an automation shares one photo at a time; the recipient hears about it at most once an hour
    const dedupeKey = fromAutomation ? `item-share-automation:${ownerId}` : undefined;
    if (
      dedupeKey &&
      (await this.notificationRepository.findRecentByDedupeKey(userId, dedupeKey, new Date(Date.now() - HOUR_MS)))
    ) {
      return;
    }

    const item = await this.notificationRepository.create({
      userId,
      type: NotificationType.ItemShare,
      level: NotificationLevel.Success,
      ...(await this.localText(
        userId,
        count === 1
          ? { version: 1, key: 'item-share-one', args: { senderName } }
          : { version: 1, key: 'item-share-many', args: { senderName, count } },
        {
          title: 'Shared with you',
          body: count === 1 ? `${senderName} shared an item with you` : `${senderName} shared ${count} items with you`,
        },
      )),
      data: JSON.stringify({ ownerId, count, link, ...(dedupeKey && { dedupeKey }) }),
    });
    this.websocketRepository.clientSend('on_notification', userId, mapNotification(item));

    const { emailNotifications } = getPreferences(recipient.metadata);
    if (!emailNotifications.enabled || !emailNotifications.albumInvite) {
      return;
    }

    const { server, templates } = await this.getConfig({ withCache: false });
    const locale = localeOf(recipient.metadata);
    const { html, text } = await this.emailRepository.renderEmail({
      template: EmailTemplate.ITEM_SHARE,
      data: {
        locale,
        baseUrl: await this.getPublicUrl(server),
        senderName,
        recipientName: recipient.name,
        count,
        link: link ?? undefined,
        showBranding: templates.email.showBranding,
        firstLine: templates.email.invitationFirstLine,
      },
      customTemplate: '',
    });

    await this.jobRepository.queue({
      name: JobName.SendMail,
      data: {
        to: recipient.email,
        subject: emailText(locale, count === 1 ? 'item_share_subject_one' : 'item_share_subject_many', {
          senderName,
          count,
        }),
        html,
        text,
      },
    });
  }

  @OnEvent({ name: 'ClusterGroupRequest' })
  async onClusterGroupRequest({ clusterGroupId, userId, senderName }: ArgOf<'ClusterGroupRequest'>) {
    const item = await this.notificationRepository.create({
      userId,
      type: NotificationType.ClusterGroupRequest,
      level: NotificationLevel.Info,
      ...(await this.localText(
        userId,
        { version: 1, key: 'cluster-request', args: { senderName } },
        { title: 'Cluster Group Request', body: `${senderName} asked you to join their cluster group` },
      )),
      data: JSON.stringify({ clusterGroupId }),
    });

    this.websocketRepository.clientSend('on_notification', userId, mapNotification(item));
  }

  /**
   * Somebody was named in a shared space comment (FL-55). One in-app
   * notification per mentioned member, through the same repository and socket
   * as every other notification. This reads only the space's name — never an
   * asset — so it runs for every comment whatever the item's visibility, and
   * needs no elevated session; the client decides what to show when the
   * notification is opened.
   */
  @OnEvent({ name: 'SharedSpaceMention' })
  async onSharedSpaceMention({ id, assetId, activityId, userIds, senderName }: ArgOf<'SharedSpaceMention'>) {
    const album = await this.albumRepository.getById(id, { withAssets: false });
    if (!album) {
      return;
    }

    for (const userId of userIds) {
      const item = await this.notificationRepository.create({
        userId,
        type: NotificationType.SharedSpaceMention,
        level: NotificationLevel.Info,
        ...(await this.localText(
          userId,
          { version: 1, key: 'space-mention', args: { senderName, albumName: album.albumName } },
          { title: 'Mentioned in a shared space', body: `${senderName} mentioned you in ${album.albumName}` },
        )),
        data: JSON.stringify({ albumId: id, assetId, activityId }),
      });

      this.websocketRepository.clientSend('on_notification', userId, mapNotification(item));
    }
  }

  /**
   * Somebody answered a member's comment in a shared space (FL-55, threaded
   * replies). One in-app notification to the author of the comment that was
   * answered, and no email, as for mentions. Like the mention handler this
   * reads only the space's name, never an asset, so it needs no elevated
   * session; the service has already checked the recipient is still a member.
   */
  @OnEvent({ name: 'SharedSpaceReply' })
  async onSharedSpaceReply({
    id,
    assetId,
    activityId,
    parentActivityId,
    userId,
    senderName,
  }: ArgOf<'SharedSpaceReply'>) {
    const album = await this.albumRepository.getById(id, { withAssets: false });
    if (!album) {
      return;
    }

    const item = await this.notificationRepository.create({
      userId,
      type: NotificationType.SharedSpaceReply,
      level: NotificationLevel.Info,
      ...(await this.localText(
        userId,
        { version: 1, key: 'space-reply', args: { senderName, albumName: album.albumName } },
        { title: 'Reply in a shared space', body: `${senderName} replied to your comment in ${album.albumName}` },
      )),
      data: JSON.stringify({ albumId: id, assetId, activityId, parentActivityId }),
    });

    this.websocketRepository.clientSend('on_notification', userId, mapNotification(item));
  }

  /**
   * FL-155: one notice to every administrator. With a `dedupeKey`, an administrator who already got
   * a notice with that key in the last `dedupeDays` (1 to 30, default 7) is skipped, so a repeating
   * condition (a failing check-in, a clone warning) notifies once per window.
   */
  async notifyAdmins(notice: AdminNotice): Promise<number> {
    const days = Math.min(30, Math.max(1, Math.floor(notice.dedupeDays ?? 7)));
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    let sent = 0;
    for (const admin of await this.userRepository.getAdmins()) {
      if (
        notice.dedupeKey &&
        (await this.notificationRepository.findRecentByDedupeKey(admin.id, notice.dedupeKey, since))
      ) {
        continue;
      }
      const item = await this.notificationRepository.create({
        userId: admin.id,
        type: notice.type,
        level: notice.level,
        ...(notice.systemTemplate
          ? await this.localText(admin.id, notice.systemTemplate, { title: notice.title, body: notice.description })
          : { title: notice.title, description: notice.description }),
        data: notice.dedupeKey ? { dedupeKey: notice.dedupeKey } : null,
      });
      this.websocketRepository.clientSend('on_notification', admin.id, mapNotification(item));
      sent++;
    }
    return sent;
  }

  @OnEvent({ name: 'AdminNotify' })
  async onAdminNotify(notice: ArgOf<'AdminNotify'>) {
    try {
      await this.notifyAdmins(notice);
    } catch (error) {
      this.logger.warn(`Unable to notify administrators (${notice.title}): ${error}`);
    }
  }

  /**
   * FL-900: after each scheduled restore drill, every administrator who gets emails hears how it went,
   * with a link to the signed report (or, when the backup could not be unlocked, to the recovery key).
   */
  @OnEvent({ name: 'RestoreDrillFinished' })
  async onRestoreDrillFinished(drill: ArgOf<'RestoreDrillFinished'>) {
    try {
      const { notifications, server, templates } = await this.getConfig({ withCache: false });
      if (!notifications.smtp.enabled) {
        return;
      }
      const baseUrl = await this.getPublicUrl(server);
      const timeZone = serverTimeZone(server);
      const minutes = Math.floor(drill.durationSeconds / 60);
      const seconds = drill.durationSeconds % 60;
      const passed = drill.result === 'passed';
      const step = drill.failedStep && RESTORE_DRILL_STEPS[drill.failedStep];
      for (const admin of await this.userRepository.getAdmins()) {
        if (!getPreferences(admin.metadata).emailNotifications.enabled) {
          continue;
        }
        // dates and durations follow the language the email is written in
        const locale = emailLocale(localeOf(admin.metadata));
        const when = (iso: string) =>
          new Intl.DateTimeFormat(locale, { dateStyle: 'full', timeStyle: 'short', timeZone }).format(new Date(iso));
        const span = (value: number, unit: 'minute' | 'second') =>
          new Intl.NumberFormat(locale, { style: 'unit', unit, unitDisplay: 'long' }).format(value);
        const { html, text } = await this.emailRepository.renderEmail({
          template: EmailTemplate.RESTORE_REPORT,
          data: {
            locale,
            baseUrl,
            showBranding: templates.email.showBranding,
            result: drill.result,
            source: drill.target === 'managed' ? 'Frameleaf Cloud' : emailText(locale, 'own_storage'),
            ranAt: when(drill.startedAt),
            backupFrom: drill.backupFrom ? when(drill.backupFrom) : null,
            sample: drill.sample,
            matched: drill.matched,
            duration: [minutes > 0 ? span(minutes, 'minute') : '', span(seconds, 'second')].filter(Boolean).join(' '),
            failure: drill.failure,
            stoppedAt: step ? emailText(locale, step) : null,
            link:
              passed || drill.failedStep !== 'unlock'
                ? `/user-settings?area=backups&section=restore&drill=${encodeURIComponent(drill.reportId)}`
                : '/user-settings?area=backups&section=cloud',
          },
        });
        await this.jobRepository.queue({
          name: JobName.SendMail,
          data: {
            to: admin.email,
            subject: emailText(locale, passed ? 'restore_passed_preview' : 'restore_failed_subject'),
            html,
            text,
          },
        });
      }
    } catch (error) {
      this.logger.warn(`Unable to email the restore drill report: ${error}`);
    }
  }

  @OnEvent({ name: 'SessionDelete' })
  onSessionDelete({ sessionId }: ArgOf<'SessionDelete'>) {
    // after the response is sent
    setTimeout(() => this.websocketRepository.clientSend('on_session_delete', sessionId, sessionId), 500);
    // a moment later, so the client hears why; its reconnect then fails, the session being gone
    setTimeout(() => this.websocketRepository.clientDisconnect(sessionId), 1500);
  }

  async sendTestEmail(id: string, dto: SystemConfigSmtpDto, tempTemplate?: string) {
    const user = await this.userRepository.get(id, { withDeleted: false });
    if (!user) {
      throw new Error('User not found');
    }
    if (!user.email) {
      throw new BadRequestException('Your account has no email address, so a test email cannot be sent to you');
    }

    try {
      await this.emailRepository.verifySmtp(dto.transport);
    } catch (error) {
      throw new BadRequestException('Failed to verify SMTP configuration', { cause: error });
    }

    const { server, templates } = await this.getConfig({ withCache: false });
    const { html, text } = await this.emailRepository.renderEmail({
      template: EmailTemplate.TEST_EMAIL,
      data: {
        locale: localeOf(user.metadata),
        baseUrl: await this.getPublicUrl(server),
        displayName: user.name,
        showBranding: templates.email.showBranding,
      },
      customTemplate: tempTemplate!,
    });
    const { messageId } = await this.emailRepository.sendEmail({
      to: user.email,
      subject: emailText(localeOf(user.metadata), 'test_subject'),
      html,
      text,
      from: dto.from,
      replyTo: dto.replyTo || dto.from,
      smtp: dto.transport,
    });

    return { messageId };
  }

  @OnJob({ name: JobName.NotifyUserSignup, queue: QueueName.Notification })
  async handleUserSignup({ id }: JobOf<JobName.NotifyUserSignup>) {
    const user = await this.userRepository.get(id, { withDeleted: false });
    // FL-790: no welcome email for an account without email
    if (!user || !user.email) {
      return JobStatus.Skipped;
    }

    const { server, templates } = await this.getConfig({ withCache: true });
    const { html, text } = await this.emailRepository.renderEmail({
      template: EmailTemplate.WELCOME,
      data: {
        locale: localeOf(user.metadata),
        baseUrl: await this.getPublicUrl(server),
        displayName: user.name,
        username: user.email,
        // FL-1769: no password: a job queued by an older version is rendered without the one it holds
        showBranding: templates.email.showBranding,
      },
      customTemplate: templates.email.welcomeTemplate,
    });

    await this.jobRepository.queue({
      name: JobName.SendMail,
      data: {
        to: user.email,
        subject: emailText(localeOf(user.metadata), 'welcome_subject'),
        html,
        text,
      },
    });

    return JobStatus.Success;
  }

  @OnJob({ name: JobName.NotifyAlbumInvite, queue: QueueName.Notification })
  async handleAlbumInvite({ id, recipientId, senderName }: JobOf<JobName.NotifyAlbumInvite>) {
    const context = { albumId: id, recipientId, senderName, kind: 'invite' as const };
    const current = await this.getCurrentAlbumNotification(context);
    if (!current) {
      return JobStatus.Skipped;
    }
    await this.sendAlbumLocalNotification(current.album, recipientId, NotificationType.AlbumInvite, senderName);
    const mail = await this.prepareAlbumNotificationEmail(context);
    if (!mail || !(await this.isAlbumEmailCurrent(mail))) {
      return JobStatus.Skipped;
    }
    await this.jobRepository.queue({ name: JobName.SendMail, data: mail });
    return JobStatus.Success;
  }

  @OnJob({ name: JobName.NotifyAlbumUpdate, queue: QueueName.Notification })
  async handleAlbumUpdate({ id, recipientId, senderName }: JobOf<JobName.NotifyAlbumUpdate>) {
    const context = { albumId: id, recipientId, kind: 'update' as const };
    const current = await this.getCurrentAlbumNotification(context);
    if (!current) {
      return JobStatus.Skipped;
    }
    await this.sendAlbumLocalNotification(current.album, recipientId, NotificationType.AlbumUpdate, senderName);
    const mail = await this.prepareAlbumNotificationEmail(context);
    if (!mail || !(await this.isAlbumEmailCurrent(mail))) {
      return JobStatus.Skipped;
    }
    await this.jobRepository.queue({ name: JobName.SendMail, data: mail });
    return JobStatus.Success;
  }

  private async getCurrentAlbumNotification(context: NonNullable<IEmailJob['albumMailContext']>) {
    const album = await this.albumRepository.getById(context.albumId, { withAssets: false });
    if (!album) {
      return;
    }
    const recipient = await this.userRepository.get(context.recipientId, { withDeleted: false });
    if (!recipient) {
      return;
    }
    const pendingInvite =
      context.kind === 'invite' &&
      album.kind === AlbumKind.Space &&
      !!(await this.albumUserRepository.getInvite({ albumId: album.id, userId: recipient.id }));
    if (pendingInvite) {
      return { album, recipient, pendingInvite: true };
    }
    const allowed = await this.checkAccess({
      auth: { user: recipient },
      permission: Permission.AlbumRead,
      ids: [album.id],
    });
    if (!allowed.has(album.id)) {
      return;
    }
    return { album, recipient, pendingInvite: false };
  }

  private async prepareAlbumNotificationEmail(
    context: NonNullable<IEmailJob['albumMailContext']>,
  ): Promise<IEmailJob | undefined> {
    const current = await this.getCurrentAlbumNotification(context);
    if (!current) {
      return;
    }
    const { album, recipient } = current;
    const invite = context.kind === 'invite';
    const { emailNotifications } = getPreferences(recipient.metadata);
    if (!emailNotifications.enabled || !(invite ? emailNotifications.albumInvite : emailNotifications.albumUpdate)) {
      return;
    }
    const attachment = current.pendingInvite
      ? undefined
      : await this.getAlbumThumbnailAttachment(album, await this.getEmailHiddenContentFilter(recipient), recipient);
    const { server, templates } = await this.getConfig({ withCache: false });
    const locale = localeOf(recipient.metadata);
    const data = {
      locale,
      baseUrl: await this.getPublicUrl(server),
      albumId: album.id,
      albumName: album.albumName,
      recipientName: recipient.name,
      senderName: context.senderName ?? '',
      cid: attachment?.cid,
      showBranding: templates.email.showBranding,
    };
    const { html, text } = await this.emailRepository.renderEmail(
      invite
        ? {
            template: EmailTemplate.ALBUM_INVITE,
            data: { ...data, firstLine: templates.email.invitationFirstLine },
            customTemplate: templates.email.albumInviteTemplate,
          }
        : { template: EmailTemplate.ALBUM_UPDATE, data, customTemplate: templates.email.albumUpdateTemplate },
    );
    return {
      albumMailContext: context,
      to: recipient.email,
      subject: emailText(locale, invite ? 'album_invite_subject' : 'album_update_subject', {
        albumName: album.albumName,
      }),
      html,
      text,
      imageAttachments: attachment ? [attachment] : undefined,
    };
  }

  private async isAlbumEmailCurrent(mail: IEmailJob) {
    const context = mail.albumMailContext;
    if (!context) {
      return false;
    }
    const current = await this.getCurrentAlbumNotification(context);
    if (!current || mail.to !== current.recipient.email) {
      return false;
    }
    const { emailNotifications } = getPreferences(current.recipient.metadata);
    if (
      !emailNotifications.enabled ||
      !(context.kind === 'invite' ? emailNotifications.albumInvite : emailNotifications.albumUpdate)
    ) {
      return false;
    }
    const attachment = current.pendingInvite
      ? undefined
      : await this.getAlbumThumbnailAttachment(
          current.album,
          await this.getEmailHiddenContentFilter(current.recipient),
          current.recipient,
        );
    if (!isEqualObject(mail.imageAttachments ?? [], attachment ? [attachment] : [])) {
      return false;
    }
    // Recheck the invitation or membership after the attachment/configuration reads.
    if (!(await this.getCurrentAlbumNotification(context))) {
      return false;
    }
    if (attachment && current.album.albumThumbnailAssetId) {
      const visible = await this.checkAccess({
        auth: { user: current.recipient },
        permission: Permission.AssetView,
        ids: [current.album.albumThumbnailAssetId],
      });
      return visible.has(current.album.albumThumbnailAssetId);
    }
    return true;
  }

  @OnJob({ name: JobName.SendMail, queue: QueueName.Notification })
  async handleSendEmail(data: JobOf<JobName.SendMail>): Promise<JobStatus> {
    const { notifications } = await this.getConfig({ withCache: false });
    if (!notifications.smtp.enabled) {
      return JobStatus.Skipped;
    }

    // Only known legacy album payloads are identifiable without the new durable binding. Unknown
    // custom legacy mail remains the existing generic path; this does not certify its provenance.
    if (
      !data.albumMailContext &&
      (data.subject.startsWith('You have been added to a shared album - ') ||
        data.subject.startsWith('New media has been added to an album - ') ||
        data.imageAttachments?.some(({ cid }) => cid === 'album-thumbnail'))
    ) {
      return JobStatus.Skipped;
    }
    const mail = data.albumMailContext ? await this.prepareAlbumNotificationEmail(data.albumMailContext) : data;
    if (!mail || (mail.albumMailContext && !(await this.isAlbumEmailCurrent(mail)))) {
      return JobStatus.Skipped;
    }
    // FL-790: an account without email (it signs in with a username) is sent nothing
    if (!mail.to) {
      return JobStatus.Skipped;
    }
    // Current authority was checked immediately before transport; no transaction spans SMTP I/O.
    const { to, subject, html, text: plain } = mail;
    const message = {
      to,
      subject,
      html,
      text: plain,
      from: notifications.smtp.from,
      replyTo: notifications.smtp.replyTo || notifications.smtp.from,
      imageAttachments: mail.imageAttachments,
    };
    // FL-379: a connected Gmail or Microsoft account sends through its own service. A refused
    // renewal marks the account as needing sign-in, tells the administrators and fails this job, so
    // the email is never dropped without a trace.
    const provider = signInProviderOf(notifications.smtp.transport.type);
    const response = provider
      ? await sendConnectedEmail(this.mailDeps, provider, message)
      : await this.emailRepository.sendEmail({ ...message, smtp: notifications.smtp.transport });

    this.logger.log(`Sent mail with id: ${response.messageId} status: ${response.response}`);

    return JobStatus.Success;
  }

  private async getAlbumThumbnailAttachment(
    album: {
      albumThumbnailAssetId: string | null;
    },
    hiddenContent: HiddenContentFilter,
    recipient: AuthDto['user'],
  ): Promise<EmailImageAttachment | undefined> {
    if (!album.albumThumbnailAssetId) {
      return;
    }

    const nsfwThumbnailIds = hasHiddenContentFilter(hiddenContent)
      ? await this.assetRepository.getHiddenContentAssetIds([album.albumThumbnailAssetId], { hiddenContent })
      : new Set<string>();
    if (nsfwThumbnailIds.has(album.albumThumbnailAssetId)) {
      return;
    }

    // Background delivery never inherits a recipient's PIN elevation. The access predicates exclude
    // Locked media and another owner's Locked-rule matches (FL-446: those reach partners only).
    const allowed = await this.checkAccess({
      auth: { user: recipient },
      permission: Permission.AssetView,
      ids: [album.albumThumbnailAssetId],
    });
    if (!allowed.has(album.albumThumbnailAssetId)) {
      return;
    }
    const albumThumbnailFiles = await this.assetJobRepository.getAlbumThumbnailFiles(
      album.albumThumbnailAssetId,
      AssetFileType.Thumbnail,
    );

    if (albumThumbnailFiles.length !== 1) {
      return;
    }

    return {
      filename: `album-thumbnail${getFilenameExtension(albumThumbnailFiles[0].path)}`,
      path: albumThumbnailFiles[0].path,
      cid: 'album-thumbnail',
    };
  }

  private async getEmailHiddenContentFilter(user: {
    id: string;
    metadata: UserMetadataItem[];
  }): Promise<HiddenContentFilter> {
    const { machineLearning } = await this.getConfig({ withCache: true });
    const suppression = getPreferences(user.metadata).privacy.suppression;

    return {
      userId: user.id,
      includeNsfw: isNsfwHidingEnabled(machineLearning),
      tagIds: suppression.tagIds,
      personIds: suppression.personIds,
      petIds: suppression.petIds,
      scope: suppression.scope,
    };
  }

  private async sendAlbumLocalNotification(
    album: MapAlbumDto,
    userId: string,
    type: NotificationType.AlbumInvite | NotificationType.AlbumUpdate,
    senderName?: string,
  ) {
    const isInvite = type === NotificationType.AlbumInvite;
    const item = await this.notificationRepository.create({
      userId,
      type,
      level: isInvite ? NotificationLevel.Success : NotificationLevel.Info,
      ...(await this.localText(
        userId,
        isInvite
          ? senderName === undefined
            ? { version: 1, key: 'album-invite-anonymous', args: { albumName: album.albumName } }
            : { version: 1, key: 'album-invite', args: { senderName, albumName: album.albumName } }
          : senderName === undefined
            ? { version: 1, key: 'album-update', args: { albumName: album.albumName } }
            : { version: 1, key: 'album-update-by', args: { senderName, albumName: album.albumName } },
        {
          title: isInvite ? 'Shared album invitation' : `New in ${album.albumName}`,
          body: isInvite
            ? senderName === undefined
              ? `An album (${album.albumName}) was shared with you`
              : `${senderName} shared an album (${album.albumName}) with you`
            : senderName === undefined
              ? 'New photos or videos were added'
              : `${senderName} added new photos or videos`,
        },
      )),
      data: JSON.stringify({ albumId: album.id }),
    });

    this.websocketRepository.clientSend('on_notification', userId, mapNotification(item));
  }

  private async localText(userId: string, template: SystemNotificationTemplate, fallback: NotificationText) {
    const preferences = getPreferences((await this.userRepository.getMetadata(userId).catch(() => [])) ?? []);
    const { title, body } = renderSystemNotification(template, notificationLocaleOf(preferences), fallback);
    return { title, description: body };
  }
}

/** FL-900: the drill's steps as the report names them (FL-879). */
const RESTORE_DRILL_STEPS: Record<string, EmailMessageKey> = {
  fetch: 'restore_step_fetch',
  unlock: 'restore_step_unlock',
  rebuild: 'restore_step_rebuild',
  compare: 'restore_step_compare',
};
