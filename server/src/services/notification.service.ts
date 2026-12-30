import { BadRequestException, Injectable } from '@nestjs/common';
import { validate as isUUID } from 'uuid';
import type { MapAlbumDto } from 'src/dtos/album.dto.js';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { SystemConfigSmtpDto } from 'src/dtos/config.dto.js';
import type {
  NotificationDeleteAllDto,
  NotificationDto,
  NotificationRestoreDto,
  NotificationSearchDto,
  NotificationUpdateAllDto,
  NotificationUpdateDto,
} from 'src/dtos/notification.dto.js';
import type { EmailMessageKey } from 'src/emails/components/email-locale.js';
import type { AdminNotice, ArgOf } from 'src/repositories/event.repository.js';
import type { PhotoSource } from 'src/repositories/notification.repository.js';
import type { EmailImageAttachment, IEmailJob, JobOf, UserMetadataItem } from 'src/types.js';
import type { HiddenContentFilter } from 'src/utils/hidden-content.js';
import type { NotificationText, SystemNotificationTemplate } from 'src/utils/notification-locale.js';
import { JOBS_WITH_SENSITIVE_DATA } from 'src/constants.js';
import { OnEvent, OnJob } from 'src/decorators.js';
import { mapAsset } from 'src/dtos/asset-response.dto.js';
import { mapNotification, mapNotificationSummary } from 'src/dtos/notification.dto.js';
import { mapMember } from 'src/dtos/user.dto.js';
import { emailLocale, emailText } from 'src/emails/components/email-locale.js';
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
import { isGranted } from 'src/utils/access.js';
import { getFilenameExtension } from 'src/utils/file.js';
import { hasHiddenContentFilter } from 'src/utils/hidden-content.js';
import {
  MailAccountNotConnectedError,
  readMailConnection,
  sendConnectedEmail,
  signInProviderOf,
} from 'src/utils/mail-connection.js';
import { isNsfwHidingEnabled } from 'src/utils/misc.js';
import { notificationLocaleOf, renderSystemNotification } from 'src/utils/notification-locale.js';
import { isEqualObject } from 'src/utils/object.js';
import { getPreferences, localeOf } from 'src/utils/preferences.js';
import { serverTimeZone } from 'src/utils/server-time-zone.js';
import { isSharedSpace } from 'src/utils/shared-space.js';

/** The notice, and its dedupe key, for a library data snapshot that didn't finish (FL-657). */
const LIBRARY_SNAPSHOT_FAILED = 'library-snapshot-failed';

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
/** FL-2491: a notification shows this many photos, chosen from the newest candidates the receiver may see. */
const PHOTOS_SHOWN = 4;
const PHOTO_CANDIDATES = 24;
const DETAILED_NOTIFICATIONS = 200;
const NOTIFICATIONS_WITH_PHOTOS = 30;
const SESSION_DELETE_NOTIFY_DELAY_MS = 500;
const SESSION_DELETE_DISCONNECT_DELAY_MS = 1500;
const ALBUM_THUMBNAIL_CID = 'album-thumbnail';

/** FL-1972: when each automation last emailed its owner, by `<userId>:<workflowId>`. */
const automationEmailSentAt = new Map<string, number>();

/** FL-2491: what a notification is about, from its stored data (an object, or JSON text in older handlers). */
const notificationFacts = ({ data }: NotificationDto) => {
  let value: unknown = data;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      value = undefined;
    }
  }
  const facts = (value ?? {}) as Record<string, unknown>;
  const id = (key: string) => {
    const found = facts[key];
    return typeof found === 'string' && isUUID(found) ? found : undefined;
  };
  return {
    albumId: id('albumId'),
    activityId: id('activityId'),
    senderId: id('senderId') ?? id('ownerId'),
    // whoever made the notification chose it, and it becomes a SQL limit
    count:
      typeof facts.count === 'number'
        ? Math.trunc(Math.min(PHOTO_CANDIDATES, Math.max(0, facts.count)))
        : PHOTO_CANDIDATES,
  };
};

const isLegacyUnboundAlbumEmail = (payload: JobOf<JobName.SendMail>): boolean =>
  !payload.albumMailContext &&
  (payload.subject.startsWith('You have been added to a shared album - ') ||
    payload.subject.startsWith('New media has been added to an album - ') ||
    Boolean(payload.imageAttachments?.some((attachment) => attachment.cid === ALBUM_THUMBNAIL_CID)));

const buildAlbumNotificationCopy = (
  albumName: string,
  isInvite: boolean,
  senderName?: string,
  isSpace = false,
): { template: SystemNotificationTemplate; fallback: NotificationText } => {
  // FL-2320: a shared space is joined from an invitation, not shared like an album, and says so.
  if (isInvite && isSpace) {
    return {
      template:
        senderName === undefined
          ? { version: 1, key: 'space-invite-anonymous', args: { albumName } }
          : { version: 1, key: 'space-invite', args: { senderName, albumName } },
      fallback: {
        title: 'Shared space invitation',
        body:
          senderName === undefined
            ? `You were invited to join a shared space (${albumName})`
            : `${senderName} invited you to join a shared space (${albumName})`,
      },
    };
  }
  if (isInvite) {
    return {
      template:
        senderName === undefined
          ? { version: 1, key: 'album-invite-anonymous', args: { albumName } }
          : { version: 1, key: 'album-invite', args: { senderName, albumName } },
      fallback: {
        title: 'Shared album invitation',
        body:
          senderName === undefined
            ? `An album (${albumName}) was shared with you`
            : `${senderName} shared an album (${albumName}) with you`,
      },
    };
  }

  return {
    template:
      senderName === undefined
        ? { version: 1, key: 'album-update', args: { albumName } }
        : { version: 1, key: 'album-update-by', args: { senderName, albumName } },
    fallback: {
      title: `New in ${albumName}`,
      body: senderName === undefined ? 'New photos or videos were added' : `${senderName} added new photos or videos`,
    },
  };
};

@Injectable()
export class NotificationService extends BaseService {
  private static albumUpdateEmailDelayMs = 300_000;

  async search(auth: AuthDto, query: NotificationSearchDto): Promise<NotificationDto[]> {
    const records = await this.notificationRepository.search(auth.user.id, query);
    return this.withDetails(
      auth,
      records.map((record) => mapNotificationSummary(record)),
    );
  }

  async updateAll(auth: AuthDto, payload: NotificationUpdateAllDto): Promise<void> {
    await this.requireAccess({ auth, ids: payload.ids, permission: Permission.NotificationUpdate });
    await this.notificationRepository.updateAll(payload.ids, { readAt: payload.readAt });
  }

  async deleteAll(auth: AuthDto, payload: NotificationDeleteAllDto): Promise<void> {
    await this.requireAccess({ auth, ids: payload.ids, permission: Permission.NotificationDelete });
    await this.notificationRepository.deleteAll(payload.ids);
  }

  /** FL-2491: Undo after dismissing. What was cleaned up for good since does not keep the rest away. */
  async restore(auth: AuthDto, payload: NotificationRestoreDto): Promise<void> {
    const ids = await this.checkAccess({ auth, ids: payload.ids, permission: Permission.NotificationUpdate });
    if (ids.size > 0) {
      await this.notificationRepository.restoreAll([...ids]);
    }
  }

  async get(auth: AuthDto, notificationId: string) {
    await this.requireAccess({ auth, ids: [notificationId], permission: Permission.NotificationRead });
    const record = await this.notificationRepository.get(notificationId);
    if (!record) {
      throw new BadRequestException('Notification not found');
    }
    const [detailed] = await this.withDetails(auth, [mapNotification(record)]);
    return detailed;
  }

  async update(auth: AuthDto, notificationId: string, payload: NotificationUpdateDto) {
    await this.requireAccess({ auth, ids: [notificationId], permission: Permission.NotificationUpdate });
    const updated = await this.notificationRepository.update(notificationId, { readAt: payload.readAt });
    return mapNotificationSummary(updated);
  }

  /**
   * FL-2491: who a notification is from, a few photos and the words of a mention. Worked out each time it is read, so a
   * photo locked, hidden or taken out of the album since, or a comment since deleted, is never shown. Locked and hidden
   * photos are left out in an unlocked session too: a notification is read over somebody's shoulder.
   */
  private async withDetails(auth: AuthDto, notifications: NotificationDto[]): Promise<NotificationDto[]> {
    const may = (permission: Permission) =>
      !auth.apiKey || isGranted({ requested: [permission], current: auth.apiKey.permissions });
    // ponytail: the newest ones only; older read notifications keep their plain words
    const facts = new Map(
      notifications.slice(0, DETAILED_NOTIFICATIONS).map((item) => [item.id, notificationFacts(item)]),
    );
    const all = facts.values().toArray();
    const albumIds = new Set(all.flatMap(({ albumId }) => albumId ?? []));
    if (all.every((fact) => !fact.albumId && !fact.senderId)) {
      return notifications;
    }

    const receiver: AuthDto = { user: auth.user };
    const albums = await this.checkAccess({ auth: receiver, permission: Permission.AlbumRead, ids: albumIds });
    const activityIds = all.flatMap(({ activityId }) => activityId ?? []);
    const comments = new Map(
      (activityIds.length > 0 ? await this.notificationRepository.getComments(activityIds) : [])
        .filter(({ albumId }) => albums.has(albumId))
        .map((comment) => [comment.id, comment]),
    );
    const sources = notifications.flatMap(({ id, type, createdAt }): PhotoSource[] => {
      const fact = facts.get(id);
      if (!fact || fact.activityId || (fact.albumId && !albums.has(fact.albumId))) {
        return [];
      }
      const until = new Date(createdAt);
      const window = { until, limit: PHOTO_CANDIDATES };
      if (type === NotificationType.ItemShare) {
        const since = new Date(until.getTime() - MINUTE_MS);
        return fact.senderId ? [{ ...window, id, ownerId: fact.senderId, since, limit: fact.count }] : [];
      }
      if (!fact.albumId) {
        return [];
      }
      // an invitation shows the album; "new photos" only what is new
      const since = type === NotificationType.AlbumInvite ? new Date(0) : new Date(until.getTime() - HOUR_MS);
      return [{ ...window, id, albumId: fact.albumId, since }];
    });
    const candidates = await this.notificationRepository.getPhotoCandidates(
      auth.user.id,
      sources.slice(0, NOTIFICATIONS_WITH_PHOTOS),
    );
    const commentRows = comments.values().toArray();
    const visible = await this.visiblePhotos(receiver, [
      ...candidates.values().toArray().flat(),
      ...commentRows.flatMap(({ assetId }) => assetId ?? []),
    ]);
    const senderIds = new Set([
      ...all.flatMap(({ senderId }) => senderId ?? []),
      ...commentRows.flatMap(({ userId }) => userId ?? []),
    ]);
    const senders = new Map(
      (may(Permission.UserRead) && senderIds.size > 0
        ? await this.notificationRepository.getSenders([...senderIds])
        : []
      ).map((user) => [user.id, mapMember(user)]),
    );

    return notifications.map((item) => {
      const fact = facts.get(item.id);
      if (!fact) {
        return item;
      }
      const found = fact.activityId ? comments.get(fact.activityId) : undefined;
      // what is said about a photo the receiver may not see is not shown either
      const comment = found && (!found.assetId || visible.has(found.assetId)) ? found : undefined;
      const from = senders.get(found?.userId ?? fact.senderId ?? '');
      const photos = comment?.assetId ? [comment.assetId] : (candidates.get(item.id) ?? []);
      const assetIds = photos.filter((id) => visible.has(id)).slice(0, PHOTOS_SHOWN);
      return {
        ...item,
        ...(from && { from }),
        ...(assetIds.length > 0 && may(Permission.AssetRead) && { assetIds }),
        ...(comment?.comment && may(Permission.ActivityRead) && { comment: comment.comment }),
      };
    });
  }

  private async visiblePhotos(receiver: AuthDto, ids: string[]): Promise<Set<string>> {
    if (ids.length === 0) {
      return new Set();
    }
    const viewable = await this.checkAccess({ auth: receiver, permission: Permission.AssetView, ids });
    const metadata = await this.userRepository.getMetadata(receiver.user.id);
    const hiddenContent = await this.getEmailHiddenContentFilter({ id: receiver.user.id, metadata });
    const hidden = await this.assetRepository.getHiddenContentAssetIds([...viewable], {
      hiddenContent,
      othersRulesViewerId: receiver.user.id,
    });
    return viewable.difference(hidden);
  }

  async delete(auth: AuthDto, notificationId: string): Promise<void> {
    await this.requireAccess({ auth, ids: [notificationId], permission: Permission.NotificationDelete });
    await this.notificationRepository.delete(notificationId);
  }

  @OnJob({ name: JobName.NotificationsCleanup, queue: QueueName.BackgroundTask })
  async onNotificationsCleanup(): Promise<void> {
    await this.notificationRepository.cleanup();
  }

  @OnEvent({ name: 'JobError' })
  async onJobError({ job, error }: ArgOf<'JobError'>): Promise<void> {
    const adminAccount = await this.userRepository.getAdmin();
    if (!adminAccount) {
      return;
    }

    // FL-71: redact payloads for jobs carrying credentials before logging.
    const serializedData = JOBS_WITH_SENSITIVE_DATA.has(job.name) ? '[redacted]' : JSON.stringify(job.data);
    this.logger.error(`Unable to run job handler (${job.name}): ${error}`, error?.stack, serializedData);

    if (job.name !== JobName.DatabaseBackup) {
      return;
    }

    // FL-657: replace any prior snapshot-failure notice so retries never stack duplicates.
    await this.notificationRepository.deleteByDedupeKey(adminAccount.id, LIBRARY_SNAPSHOT_FAILED);
    const localizedCopy = await this.localText(
      adminAccount.id,
      { version: 1, key: 'library-snapshot-failed', args: {} },
      {
        title: 'Library data snapshot didn’t finish',
        body: 'The snapshot of your albums, people, edits and settings didn’t finish. Open Backup › On this server to try again.',
      },
    );
    const notice = await this.notificationRepository.create({
      userId: adminAccount.id,
      type: NotificationType.BackupFailed,
      level: NotificationLevel.Error,
      ...localizedCopy,
      data: { kind: LIBRARY_SNAPSHOT_FAILED, dedupeKey: LIBRARY_SNAPSHOT_FAILED },
    });

    this.websocketRepository.clientSend('on_notification', adminAccount.id, mapNotification(notice));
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
  async onConfigUpdate({ oldConfig, newConfig }: ArgOf<'ConfigUpdate'>): Promise<void> {
    this.websocketRepository.clientBroadcast('on_config_update');
    await this.websocketRepository.awaitConfigUpdate({ oldConfig, newConfig });
  }

  @OnEvent({ name: 'AppRestart' })
  async onAppRestart(payload: ArgOf<'AppRestart'>): Promise<void> {
    await this.websocketRepository.clientBroadcastAndFlush('AppRestartV1', {
      isMaintenanceMode: payload.isMaintenanceMode,
    });
    await this.websocketRepository.serverSendAndFlush('AppRestart', payload);
  }

  @OnEvent({ name: 'ConfigValidate', priority: -100 })
  async onConfigValidate({ oldConfig, newConfig }: ArgOf<'ConfigValidate'>): Promise<void> {
    const nextSmtp = newConfig.notifications.smtp;
    if (!nextSmtp.enabled || isEqualObject(oldConfig.notifications.smtp, nextSmtp)) {
      return;
    }

    try {
      // FL-379: connected OAuth providers verify via stored connection rather than SMTP handshake.
      const connectedProvider = signInProviderOf(nextSmtp.transport.type);
      if (connectedProvider) {
        const activeConnection = await readMailConnection(this.mailDeps);
        if (activeConnection?.provider !== connectedProvider) {
          throw new MailAccountNotConnectedError(connectedProvider);
        }
        return;
      }

      await this.emailRepository.verifySmtp(nextSmtp.transport);
    } catch (error: unknown) {
      if (error instanceof MailAccountNotConnectedError) {
        throw error;
      }
      const stack = error instanceof Error ? error.stack : undefined;
      this.logger.error(`Failed to validate SMTP configuration: ${error}`, stack);
      throw new Error(
        'The mail server did not accept these settings. Check the address, port, username and password.',
        {
          cause: error,
        },
      );
    }
  }

  @OnEvent({ name: 'AssetHide' })
  onAssetHide({ assetId, userId }: ArgOf<'AssetHide'>): void {
    this.websocketRepository.clientSend('on_asset_hidden', userId, assetId);
  }

  @OnEvent({ name: 'AssetShow' })
  async onAssetShow({ assetId }: ArgOf<'AssetShow'>): Promise<void> {
    await this.jobRepository.queue({
      name: JobName.AssetGenerateThumbnails,
      data: { id: assetId, notify: true },
    });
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
  onAssetTrash({ assetId, userId }: ArgOf<'AssetTrash'>): void {
    this.websocketRepository.clientSend('on_asset_trash', userId, [assetId]);
  }

  @OnEvent({ name: 'AssetDelete' })
  onAssetDelete({ assetId, userId }: ArgOf<'AssetDelete'>): void {
    this.websocketRepository.clientSend('on_asset_delete', userId, assetId);
  }

  @OnEvent({ name: 'AssetTrashAll' })
  onAssetsTrash({ assetIds, userId }: ArgOf<'AssetTrashAll'>): void {
    this.websocketRepository.clientSend('on_asset_trash', userId, assetIds);
  }

  @OnEvent({ name: 'AssetMetadataExtracted' })
  async onAssetMetadataExtracted({ assetId, userId, source }: ArgOf<'AssetMetadataExtracted'>): Promise<void> {
    // FL-2215: only sidecar-write and direct re-reads emit asset update broadcasts here.
    if (source !== 'sidecar-write' && source !== undefined) {
      return;
    }

    const [hydrated] = await this.assetRepository.getByIdsWithAllRelationsButStacks([assetId], userId);
    if (!hydrated) {
      return;
    }

    const audience = await this.getOwnAssetAudience(userId, [hydrated]);
    const channel = hydrated.libraryScope === LibraryScope.Design ? 'LibraryAssetUpdateV1' : 'on_asset_update';
    const mapped = mapAsset(hydrated, { auth: { user: { id: userId } } as AuthDto });
    const enriched = await this.withNamedPlace(await this.withLandmarks(mapped), userId);
    this.sendOwnAssetEvent(audience, channel, hydrated.id, enriched);
  }

  @OnEvent({ name: 'AssetRestoreAll' })
  onAssetsRestore({ assetIds, userId }: ArgOf<'AssetRestoreAll'>): void {
    this.websocketRepository.clientSend('on_asset_restore', userId, assetIds);
  }

  @OnEvent({ name: 'StackCreate' })
  onStackCreate({ userId }: ArgOf<'StackCreate'>): void {
    this.notifyStackUpdate(userId);
  }

  @OnEvent({ name: 'StackUpdate' })
  onStackUpdate({ userId }: ArgOf<'StackUpdate'>): void {
    this.notifyStackUpdate(userId);
  }

  @OnEvent({ name: 'StackDelete' })
  onStackDelete({ userId }: ArgOf<'StackDelete'>): void {
    this.notifyStackUpdate(userId);
  }

  @OnEvent({ name: 'StackDeleteAll' })
  onStacksDelete({ userId }: ArgOf<'StackDeleteAll'>): void {
    this.notifyStackUpdate(userId);
  }

  @OnEvent({ name: 'UserSignup' })
  async onUserSignup({ notify, id }: ArgOf<'UserSignup'>): Promise<void> {
    if (!notify) {
      return;
    }
    await this.jobRepository.queue({ name: JobName.NotifyUserSignup, data: { id } });
  }

  @OnEvent({ name: 'UserDelete' })
  onUserDelete({ id }: ArgOf<'UserDelete'>): void {
    this.websocketRepository.clientBroadcast('on_user_delete', id);
  }

  @OnEvent({ name: 'AlbumUpdate' })
  async onAlbumUpdate({ id, userIds, recipientIds, senderId, senderName }: ArgOf<'AlbumUpdate'>): Promise<void> {
    for (const memberId of userIds) {
      this.websocketRepository.clientSend('on_album_update', memberId, id);
    }

    for (const recipientId of recipientIds) {
      await this.jobRepository.removeJob(JobName.NotifyAlbumUpdate, `${id}/${recipientId}`);
      await this.jobRepository.queue({
        name: JobName.NotifyAlbumUpdate,
        data: {
          id,
          recipientId,
          senderId,
          senderName,
          delay: NotificationService.albumUpdateEmailDelayMs,
        },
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
    /** FL-2491: the message only says photos wait for an answer, so the 2.0 bell shows the answers in its place. */
    { asksFirst = false } = {},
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
        data: { kind: 'automation', workflowId, dedupeKey, ...(asksFirst && { asksFirst }) },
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
  async onAlbumInvite({ id, userId, senderId, senderName }: ArgOf<'AlbumInvite'>): Promise<void> {
    await this.jobRepository.queue({
      name: JobName.NotifyAlbumInvite,
      data: { id, recipientId: userId, senderId, senderName },
    });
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
  async onClusterGroupRequest({
    clusterGroupId,
    userId,
    senderId,
    senderName,
  }: ArgOf<'ClusterGroupRequest'>): Promise<void> {
    const copy = await this.localText(
      userId,
      { version: 1, key: 'cluster-request', args: { senderName } },
      { title: 'Cluster Group Request', body: `${senderName} asked you to join their cluster group` },
    );
    const created = await this.notificationRepository.create({
      userId,
      type: NotificationType.ClusterGroupRequest,
      level: NotificationLevel.Info,
      ...copy,
      data: JSON.stringify({ clusterGroupId, senderId }),
    });

    this.websocketRepository.clientSend('on_notification', userId, mapNotification(created));
  }

  /**
   * Somebody was named in a comment, in a shared space (FL-55) or an album (FL-2487). One in-app
   * notification per mentioned member, through the same repository and socket
   * as every other notification. This reads only the album's name — never an
   * asset — so it runs for every comment whatever the item's visibility, and
   * needs no elevated session; the client decides what to show when the
   * notification is opened. In an album it is an `AlbumUpdate`, which every app
   * already opens at the album, and `about` says it was a mention or a reply.
   */
  @OnEvent({ name: 'SharedSpaceMention' })
  async onSharedSpaceMention({ id, assetId, activityId, userIds, senderName }: ArgOf<'SharedSpaceMention'>) {
    const album = await this.albumRepository.getById(id, { withAssets: false });
    if (!album) {
      return;
    }

    const inSpace = isSharedSpace(album);
    for (const userId of userIds) {
      const item = await this.notificationRepository.create({
        userId,
        type: inSpace ? NotificationType.SharedSpaceMention : NotificationType.AlbumUpdate,
        level: NotificationLevel.Info,
        ...(await this.localText(
          userId,
          {
            version: 1,
            key: inSpace ? 'space-mention' : 'album-mention',
            args: { senderName, albumName: album.albumName },
          },
          {
            title: inSpace ? 'Mentioned in a shared space' : 'Mentioned in an album',
            body: `${senderName} mentioned you in ${album.albumName}`,
          },
        )),
        data: JSON.stringify({ albumId: id, assetId, activityId, ...(!inSpace && { about: 'mention' }) }),
      });

      this.websocketRepository.clientSend('on_notification', userId, mapNotification(item));
    }
  }

  /**
   * Somebody answered a member's comment, in a shared space (FL-55) or an album
   * (FL-2487). One in-app notification to the author of the comment that was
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

    const inSpace = isSharedSpace(album);
    const item = await this.notificationRepository.create({
      userId,
      type: inSpace ? NotificationType.SharedSpaceReply : NotificationType.AlbumUpdate,
      level: NotificationLevel.Info,
      ...(await this.localText(
        userId,
        {
          version: 1,
          key: inSpace ? 'space-reply' : 'push-space-reply',
          args: { senderName, albumName: album.albumName },
        },
        {
          title: inSpace ? 'Reply in a shared space' : 'New reply',
          body: `${senderName} replied to your comment in ${album.albumName}`,
        },
      )),
      data: JSON.stringify({
        albumId: id,
        assetId,
        activityId,
        parentActivityId,
        ...(!inSpace && { about: 'reply' }),
      }),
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

  /** FL-2491: what these notices were about works again, so nobody has to put them away. */
  @OnEvent({ name: 'AdminNoticeSettled' })
  async onAdminNoticeSettled({ dedupeKeys }: ArgOf<'AdminNoticeSettled'>) {
    try {
      for (const { userId, ...notice } of await this.notificationRepository.settle(dedupeKeys)) {
        this.websocketRepository.clientSend('on_notification', userId, mapNotification(notice));
      }
    } catch (error) {
      this.logger.warn(`Unable to clear settled notifications: ${error}`);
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
  onSessionDelete({ sessionId }: ArgOf<'SessionDelete'>): void {
    // Allow the HTTP response to flush before notifying and disconnecting the removed session.
    setTimeout(
      () => this.websocketRepository.clientSend('on_session_delete', sessionId, sessionId),
      SESSION_DELETE_NOTIFY_DELAY_MS,
    );
    setTimeout(() => this.websocketRepository.clientDisconnect(sessionId), SESSION_DELETE_DISCONNECT_DELAY_MS);
  }

  async sendTestEmail(userId: string, smtpConfig: SystemConfigSmtpDto, draftTemplate?: string) {
    const recipient = await this.userRepository.get(userId, { withDeleted: false });
    if (!recipient) {
      throw new Error('User not found');
    }
    if (!recipient.email) {
      throw new BadRequestException('Your account has no email address, so a test email cannot be sent to you');
    }

    try {
      await this.emailRepository.verifySmtp(smtpConfig.transport);
    } catch (error) {
      throw new BadRequestException('Failed to verify SMTP configuration', { cause: error });
    }

    const { server, templates } = await this.getConfig({ withCache: false });
    const recipientLocale = localeOf(recipient.metadata);
    const rendered = await this.emailRepository.renderEmail({
      template: EmailTemplate.TEST_EMAIL,
      data: {
        locale: recipientLocale,
        baseUrl: await this.getPublicUrl(server),
        displayName: recipient.name,
        showBranding: templates.email.showBranding,
      },
      customTemplate: draftTemplate!,
    });

    const delivery = await this.emailRepository.sendEmail({
      to: recipient.email,
      subject: emailText(recipientLocale, 'test_subject'),
      html: rendered.html,
      text: rendered.text,
      from: smtpConfig.from,
      replyTo: smtpConfig.replyTo || smtpConfig.from,
      smtp: smtpConfig.transport,
    });

    return { messageId: delivery.messageId };
  }

  @OnJob({ name: JobName.NotifyUserSignup, queue: QueueName.Notification })
  async handleUserSignup({ id }: JobOf<JobName.NotifyUserSignup>): Promise<JobStatus> {
    const account = await this.userRepository.get(id, { withDeleted: false });
    // FL-790: accounts without an email address skip welcome emails.
    if (!account?.email) {
      return JobStatus.Skipped;
    }

    const { server, templates } = await this.getConfig({ withCache: true });
    const accountLocale = localeOf(account.metadata);
    const rendered = await this.emailRepository.renderEmail({
      template: EmailTemplate.WELCOME,
      data: {
        locale: accountLocale,
        baseUrl: await this.getPublicUrl(server),
        displayName: account.name,
        username: account.email,
        // FL-1769: never include a plaintext password in rendered welcome messages.
        showBranding: templates.email.showBranding,
      },
      customTemplate: templates.email.welcomeTemplate,
    });

    await this.jobRepository.queue({
      name: JobName.SendMail,
      data: {
        to: account.email,
        subject: emailText(accountLocale, 'welcome_subject'),
        html: rendered.html,
        text: rendered.text,
      },
    });

    return JobStatus.Success;
  }

  @OnJob({ name: JobName.NotifyAlbumInvite, queue: QueueName.Notification })
  async handleAlbumInvite({
    id,
    recipientId,
    senderId,
    senderName,
  }: JobOf<JobName.NotifyAlbumInvite>): Promise<JobStatus> {
    return this.deliverAlbumNotification(
      { albumId: id, recipientId, senderName, kind: 'invite' },
      NotificationType.AlbumInvite,
      { senderId, senderName },
    );
  }

  @OnJob({ name: JobName.NotifyAlbumUpdate, queue: QueueName.Notification })
  async handleAlbumUpdate({
    id,
    recipientId,
    senderId,
    senderName,
  }: JobOf<JobName.NotifyAlbumUpdate>): Promise<JobStatus> {
    return this.deliverAlbumNotification({ albumId: id, recipientId, kind: 'update' }, NotificationType.AlbumUpdate, {
      senderId,
      senderName,
    });
  }

  private async deliverAlbumNotification(
    context: NonNullable<IEmailJob['albumMailContext']>,
    type: NotificationType.AlbumInvite | NotificationType.AlbumUpdate,
    sender: { senderId?: string; senderName?: string },
  ): Promise<JobStatus> {
    const resolved = await this.getCurrentAlbumNotification(context);
    if (!resolved) {
      return JobStatus.Skipped;
    }

    await this.sendAlbumLocalNotification(resolved.album, context.recipientId, type, sender);
    const emailPayload = await this.prepareAlbumNotificationEmail(context);
    if (!emailPayload || !(await this.isAlbumEmailCurrent(emailPayload))) {
      return JobStatus.Skipped;
    }

    await this.jobRepository.queue({ name: JobName.SendMail, data: emailPayload });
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
      return undefined;
    }

    const { album, recipient } = current;
    const isInvite = context.kind === 'invite';
    const { emailNotifications } = getPreferences(recipient.metadata);
    const prefersEmail = isInvite ? emailNotifications.albumInvite : emailNotifications.albumUpdate;
    if (!emailNotifications.enabled || !prefersEmail) {
      return undefined;
    }

    const thumbnailAttachment = current.pendingInvite
      ? undefined
      : await this.getAlbumThumbnailAttachment(album, await this.getEmailHiddenContentFilter(recipient), recipient);

    const runtimeConfig = await this.getConfig({ withCache: false });
    const recipientLocale = localeOf(recipient.metadata);
    const templateData = {
      locale: recipientLocale,
      baseUrl: await this.getPublicUrl(runtimeConfig.server),
      albumId: album.id,
      albumName: album.albumName,
      recipientName: recipient.name,
      senderName: context.senderName ?? '',
      cid: thumbnailAttachment?.cid,
      showBranding: runtimeConfig.templates.email.showBranding,
    };

    const rendered = await this.emailRepository.renderEmail(
      isInvite
        ? {
            template: EmailTemplate.ALBUM_INVITE,
            data: { ...templateData, firstLine: runtimeConfig.templates.email.invitationFirstLine },
            customTemplate: runtimeConfig.templates.email.albumInviteTemplate,
          }
        : {
            template: EmailTemplate.ALBUM_UPDATE,
            data: templateData,
            customTemplate: runtimeConfig.templates.email.albumUpdateTemplate,
          },
    );

    return {
      albumMailContext: context,
      to: recipient.email,
      subject: emailText(recipientLocale, isInvite ? 'album_invite_subject' : 'album_update_subject', {
        albumName: album.albumName,
      }),
      html: rendered.html,
      text: rendered.text,
      imageAttachments: thumbnailAttachment ? [thumbnailAttachment] : undefined,
    };
  }

  private async isAlbumEmailCurrent(mail: IEmailJob): Promise<boolean> {
    const context = mail.albumMailContext;
    if (!context) {
      return false;
    }

    const active = await this.getCurrentAlbumNotification(context);
    if (!active || mail.to !== active.recipient.email) {
      return false;
    }

    const { emailNotifications } = getPreferences(active.recipient.metadata);
    const allowedByPrefs = context.kind === 'invite' ? emailNotifications.albumInvite : emailNotifications.albumUpdate;
    if (!emailNotifications.enabled || !allowedByPrefs) {
      return false;
    }

    const expectedAttachment = active.pendingInvite
      ? undefined
      : await this.getAlbumThumbnailAttachment(
          active.album,
          await this.getEmailHiddenContentFilter(active.recipient),
          active.recipient,
        );
    const expectedList = expectedAttachment ? [expectedAttachment] : [];
    if (!isEqualObject(mail.imageAttachments ?? [], expectedList)) {
      return false;
    }

    // Reconfirm album membership or invite after attachment and config reads.
    if (!(await this.getCurrentAlbumNotification(context))) {
      return false;
    }

    if (expectedAttachment && active.album.albumThumbnailAssetId) {
      const visibleAssets = await this.checkAccess({
        auth: { user: active.recipient },
        permission: Permission.AssetView,
        ids: [active.album.albumThumbnailAssetId],
      });
      return visibleAssets.has(active.album.albumThumbnailAssetId);
    }

    return true;
  }

  @OnJob({ name: JobName.SendMail, queue: QueueName.Notification })
  async handleSendEmail(payload: JobOf<JobName.SendMail>): Promise<JobStatus> {
    const { notifications } = await this.getConfig({ withCache: false });
    if (!notifications.smtp.enabled) {
      return JobStatus.Skipped;
    }

    // Reject identifiable legacy album payloads lacking durable context bindings.
    if (isLegacyUnboundAlbumEmail(payload)) {
      return JobStatus.Skipped;
    }

    const resolvedMail = payload.albumMailContext
      ? await this.prepareAlbumNotificationEmail(payload.albumMailContext)
      : payload;
    if (!resolvedMail || (resolvedMail.albumMailContext && !(await this.isAlbumEmailCurrent(resolvedMail)))) {
      return JobStatus.Skipped;
    }

    // FL-790: skip accounts without an email address.
    if (!resolvedMail.to) {
      return JobStatus.Skipped;
    }

    const outbound = {
      to: resolvedMail.to,
      subject: resolvedMail.subject,
      html: resolvedMail.html,
      text: resolvedMail.text,
      from: notifications.smtp.from,
      replyTo: notifications.smtp.replyTo || notifications.smtp.from,
      imageAttachments: resolvedMail.imageAttachments,
    };

    // FL-379: connected OAuth providers send through their API; SMTP sends via configured transport.
    const connectedProvider = signInProviderOf(notifications.smtp.transport.type);
    const delivery = connectedProvider
      ? await sendConnectedEmail(this.mailDeps, connectedProvider, outbound)
      : await this.emailRepository.sendEmail({ ...outbound, smtp: notifications.smtp.transport });

    this.logger.log(`Sent mail with id: ${delivery.messageId} status: ${delivery.response}`);
    return JobStatus.Success;
  }

  private async getAlbumThumbnailAttachment(
    album: { albumThumbnailAssetId: string | null },
    hiddenContent: HiddenContentFilter,
    recipient: AuthDto['user'],
  ): Promise<EmailImageAttachment | undefined> {
    const coverAssetId = album.albumThumbnailAssetId;
    if (!coverAssetId) {
      return undefined;
    }

    const suppressedIds = hasHiddenContentFilter(hiddenContent)
      ? await this.assetRepository.getHiddenContentAssetIds([coverAssetId], { hiddenContent })
      : new Set<string>();
    if (suppressedIds.has(coverAssetId)) {
      return undefined;
    }

    // Background mail delivery runs without PIN elevation, excluding Locked content.
    const viewableIds = await this.checkAccess({
      auth: { user: recipient },
      permission: Permission.AssetView,
      ids: [coverAssetId],
    });
    if (!viewableIds.has(coverAssetId)) {
      return undefined;
    }

    const thumbnailFiles = await this.assetJobRepository.getAlbumThumbnailFiles(coverAssetId, AssetFileType.Thumbnail);
    if (thumbnailFiles.length !== 1) {
      return undefined;
    }

    const [thumbnailFile] = thumbnailFiles;
    return {
      filename: `${ALBUM_THUMBNAIL_CID}${getFilenameExtension(thumbnailFile.path)}`,
      path: thumbnailFile.path,
      cid: ALBUM_THUMBNAIL_CID,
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
    recipientId: string,
    notificationType: NotificationType.AlbumInvite | NotificationType.AlbumUpdate,
    { senderId, senderName }: { senderId?: string; senderName?: string },
  ): Promise<void> {
    const isInvite = notificationType === NotificationType.AlbumInvite;
    const isSpace = album.kind === AlbumKind.Space;
    const { template, fallback } = buildAlbumNotificationCopy(album.albumName, isInvite, senderName, isSpace);
    const localized = await this.localText(recipientId, template, fallback);

    const created = await this.notificationRepository.create({
      userId: recipientId,
      type: notificationType,
      level: isInvite ? NotificationLevel.Success : NotificationLevel.Info,
      ...localized,
      // FL-2320: `space` sends a click to the space (and its invitation), not to the album page it cannot open yet
      data: JSON.stringify({ albumId: album.id, ...(isSpace && { space: true }), senderId }),
    });

    this.websocketRepository.clientSend('on_notification', recipientId, mapNotification(created));
  }

  private notifyStackUpdate(userId: string): void {
    this.websocketRepository.clientSend('on_asset_stack_update', userId);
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
