import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { isDeepStrictEqual } from 'node:util';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { SALT_ROUNDS } from 'src/constants.js';
import { UserAdmin } from 'src/database.js';
import { AssetStatsDto, AssetStatsResponseDto, mapStats } from 'src/dtos/asset.dto.js';
import { MIN_PASSWORD_LENGTH } from 'src/dtos/auth.dto.js';
import { CalendarHeatmapDto, CalendarHeatmapResponseDto } from 'src/dtos/calendar-heatmap.dto.js';
import { SessionResponseDto, mapSession } from 'src/dtos/session.dto.js';
import { UserPreferencesResponseDto, UserPreferencesUpdateDto, mapPreferences } from 'src/dtos/user-preferences.dto.js';
import {
  UserAdminCreateDto,
  UserAdminDeleteDto,
  UserAdminHistoryResponseDto,
  UserAdminHistorySearchDto,
  UserAdminPasswordLinkResponseDto,
  UserAdminPinCodeStateResponseDto,
  UserAdminResponseDto,
  UserAdminSearchDto,
  UserAdminUpdateDto,
  mapUserAdmin,
} from 'src/dtos/user.dto.js';
import { emailText } from 'src/emails/components/email-locale.js';
import {
  AccountEventAction,
  AdminAuditAction,
  AssetVisibility,
  JobName,
  UserMetadataKey,
  UserStatus,
} from 'src/enum.js';
import { EmailTemplate } from 'src/repositories/email.repository.js';
import { LegacyContactRepository } from 'src/repositories/legacy-contact.repository.js';
import { PasskeyRepository } from 'src/repositories/passkey.repository.js';
import { UserFindOptions } from 'src/repositories/user.repository.js';
import { AuthService, type LoginDetails } from 'src/services/auth.service.js';
import { BaseService } from 'src/services/base.service.js';
import { LockedEncryptionService } from 'src/services/locked-encryption.service.js';
import { startPartnerBackfill, stopPartnerSharing } from 'src/services/partner-copy.service.js';
import { getCalendarHeatmap } from 'src/services/shared/user-methods.js';
import { AccountKind, type AccountKindValue, accessHasEnded, isChildAccount } from 'src/utils/account-kind.js';
import { DecimalSize } from 'src/utils/bytes.js';
import { asDateTimeString } from 'src/utils/date.js';
import { turnOnBoardsInPhotos } from 'src/utils/library-scope.js';
import { getLockedOwnerId } from 'src/utils/locked-visibility.js';
import { findOrFail } from 'src/utils/misc.js';
import {
  changesSyncVisibility,
  getPreferences,
  getPreferencesPartial,
  localeOf,
  mergePreferences,
} from 'src/utils/preferences.js';

export const TWO_FACTOR_RESET_DETAIL = 'two-factor-reset';
export const PASSKEYS_REMOVED_DETAIL = 'passkeys-removed';

const DEFAULT_HISTORY_LIMIT = 50;
const PASSWORD_LINK_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const CHILD_ONLY_GUARDIANS_ERROR = 'Only a child account has guardians';
const MISSING_EMAIL_LINK_ERROR =
  'This person has no email address, so a link cannot be sent. Set a password for them instead.';
const LOCKED_ENCRYPTION_PIN_ERROR =
  'This person has Locked encryption on, so their PIN can’t be cleared or changed. They can reset it with their recovery key.';

type ResolvedPreferences = ReturnType<typeof getPreferences>;

interface AuditEventPayload {
  userId: string;
  actorId: string;
  action: AdminAuditAction;
  subject: string;
  detail: string | null;
}

const buildAuditEntry = (
  auth: AuthDto,
  subjectUser: { id: string; name: string },
  action: AdminAuditAction,
  detail: string | null = null,
): AuditEventPayload => ({
  userId: subjectUser.id,
  actorId: auth.user.id,
  action,
  subject: subjectUser.name,
  detail,
});

const collectUpdateAuditEvents = (
  auth: AuthDto,
  before: UserAdmin,
  after: UserAdmin,
  dto: UserAdminUpdateDto,
): AuditEventPayload[] => {
  const entries: AuditEventPayload[] = [];
  const push = (action: AdminAuditAction, detail: string | null = null) => {
    entries.push(buildAuditEntry(auth, after, action, detail));
  };

  const identityFieldChanged =
    (dto.name !== undefined && dto.name !== before.name) ||
    (dto.email !== undefined && (dto.email ?? '') !== before.email) ||
    (dto.username !== undefined && dto.username !== before.username) ||
    (dto.avatarColor !== undefined && dto.avatarColor !== before.avatarColor) ||
    (!dto.password &&
      dto.shouldChangePassword !== undefined &&
      dto.shouldChangePassword !== before.shouldChangePassword);

  if (identityFieldChanged) {
    push(AdminAuditAction.AccountUpdated);
  }

  if (dto.isAdmin !== undefined && after.isAdmin !== before.isAdmin) {
    push(after.isAdmin ? AdminAuditAction.AdminGranted : AdminAuditAction.AdminRevoked);
  }

  if (dto.quotaSizeInBytes !== undefined && after.quotaSizeInBytes !== before.quotaSizeInBytes) {
    push(AdminAuditAction.QuotaChanged, after.quotaSizeInBytes === null ? null : String(after.quotaSizeInBytes));
  }

  if (dto.accountKind !== undefined && after.accountKind !== before.accountKind) {
    push(AdminAuditAction.AccountUpdated, `account-kind-${after.accountKind}`);
  }

  if (
    dto.accessEndsAt !== undefined &&
    (after.accessEndsAt?.valueOf() ?? null) !== (before.accessEndsAt?.valueOf() ?? null)
  ) {
    push(AdminAuditAction.AccountUpdated, after.accessEndsAt ? 'access-end-set' : 'access-end-removed');
  }

  if (dto.uploadsPaused !== undefined && after.uploadsPaused !== before.uploadsPaused) {
    push(AdminAuditAction.AccountUpdated, after.uploadsPaused ? 'uploads-paused' : 'uploads-resumed');
  }

  if (dto.storageLabel !== undefined && after.storageLabel !== before.storageLabel) {
    push(AdminAuditAction.StorageLabelChanged, after.storageLabel);
  }

  if (dto.password) {
    push(AdminAuditAction.PasswordReset, after.shouldChangePassword ? 'change-required' : null);
  }

  if (dto.pinCode !== undefined) {
    push(dto.pinCode === null ? AdminAuditAction.PinReset : AdminAuditAction.PinSet);
  }

  return entries;
};

const collectPreferencesAuditEvents = (
  auth: AuthDto,
  subjectUser: UserAdmin,
  previous: ResolvedPreferences,
  next: ResolvedPreferences,
): AuditEventPayload[] => {
  const entries: AuditEventPayload[] = [];
  const sectionKeys = Object.keys(next) as Array<keyof ResolvedPreferences>;

  const touchedSections = sectionKeys
    .filter((section) => {
      if (section === 'cast') {
        return previous.cast.gCastEnabled !== next.cast.gCastEnabled;
      }
      return !isDeepStrictEqual(previous[section], next[section]);
    })
    .toSorted((left, right) => left.localeCompare(right));

  if (touchedSections.length > 0) {
    entries.push(buildAuditEntry(auth, subjectUser, AdminAuditAction.PreferencesUpdated, touchedSections.join(',')));
  }

  if (previous.cast.adminDisabled !== next.cast.adminDisabled) {
    const action = next.cast.adminDisabled ? AdminAuditAction.CastingDisabled : AdminAuditAction.CastingAllowed;
    entries.push(buildAuditEntry(auth, subjectUser, action));
  }

  return entries;
};

const computeInitialQuota = (
  requestedQuota: number | null | undefined,
  accountKind: AccountKindValue,
  defaultQuotaGb: number | null,
): number | null => {
  if (requestedQuota !== undefined) {
    return requestedQuota;
  }
  if (accountKind === AccountKind.Guest) {
    return 0;
  }
  return defaultQuotaGb === null ? null : defaultQuotaGb * DecimalSize.GB;
};

@Injectable()
export class UserAdminService extends BaseService {
  @Inject(AuthService)
  private authService!: AuthService;

  @Inject(LockedEncryptionService)
  private lockedEncryption!: LockedEncryptionService;

  @Inject(PasskeyRepository)
  private passkeyRepository!: PasskeyRepository;

  @Optional()
  @Inject(LegacyContactRepository)
  private legacyContactRepository?: LegacyContactRepository;

  async search(auth: AuthDto, dto: UserAdminSearchDto): Promise<UserAdminResponseDto[]> {
    const users = await this.userRepository.getList({
      id: dto.id,
      withDeleted: dto.withDeleted,
    });

    const encryptedUserIds = await this.lockedEncryption.usersWithEncryption(users.map((entry) => entry.id));
    const childIds = users.filter((entry) => isChildAccount(entry)).map((entry) => entry.id);
    const guardiansByChild = await this.userRepository.getGuardianIdsByChild(childIds);

    return users.map((entry) =>
      mapUserAdmin({
        ...entry,
        guardianIds: guardiansByChild.get(entry.id) ?? [],
        lockedEncryption: encryptedUserIds.has(entry.id),
      }),
    );
  }

  async create(auth: AuthDto, dto: UserAdminCreateDto): Promise<UserAdminResponseDto> {
    const {
      notify,
      passwordLink,
      returnPasswordLink,
      guardianIds,
      accountKind = AccountKind.Standard,
      accessEndsAt,
      ...userFields
    } = dto;

    const validatedGuardians =
      accountKind === AccountKind.Child ? await this.validateAdultGuardians(guardianIds ?? []) : guardianIds;
    if (accountKind !== AccountKind.Child && validatedGuardians?.length) {
      throw new BadRequestException(CHILD_ONLY_GUARDIANS_ERROR);
    }

    const config = await this.getConfig({ withCache: false });

    if ((passwordLink || returnPasswordLink) && !userFields.email) {
      throw new BadRequestException(MISSING_EMAIL_LINK_ERROR);
    }
    if (!userFields.email && (userFields.password ?? '').length < MIN_PASSWORD_LENGTH) {
      throw new BadRequestException(
        `An account without email needs a password of at least ${MIN_PASSWORD_LENGTH} characters`,
      );
    }

    const linkOrigin = returnPasswordLink
      ? ((await this.getPublicUrl(config.server)) ?? '')
      : passwordLink
        ? await this.resolvePasswordLinkOrigin()
        : undefined;
    if (linkOrigin !== undefined) {
      userFields.password = '';
      userFields.shouldChangePassword = false;
    } else if (!config.oauth.enabled && !userFields.password) {
      throw new BadRequestException('password is required');
    }

    const quotaSizeInBytes = computeInitialQuota(
      userFields.quotaSizeInBytes,
      accountKind,
      config.user.newUserStorageQuota ?? null,
    );

    const created = await this.createUser({
      ...userFields,
      accountKind,
      accessEndsAt: accessEndsAt ?? null,
      ...(accountKind === AccountKind.Guest ? { uploadsPaused: true } : {}),
      quotaSizeInBytes,
    });

    if (accountKind === AccountKind.Child) {
      await this.syncChildGuardians(created, validatedGuardians ?? []);
    }

    const auditEntries = [buildAuditEntry(auth, created, AdminAuditAction.AccountCreated)];
    let issuedLink: { link: string; expiresAt: Date } | undefined;
    if (returnPasswordLink) {
      issuedLink = await this.issuePasswordLink(created, linkOrigin ?? '');
      auditEntries.push(buildAuditEntry(auth, created, AdminAuditAction.PasswordReset, 'link'));
    } else if (linkOrigin === undefined) {
      await this.eventRepository.emit('UserSignup', { notify: Boolean(notify), id: created.id });
    } else {
      await this.dispatchPasswordLinkEmail(auth, created, linkOrigin, true);
      auditEntries.push(buildAuditEntry(auth, created, AdminAuditAction.PasswordReset, 'link'));
    }

    await this.recordAdminEvents(auditEntries);
    const response = await this.serializeAdminUser(created);
    return issuedLink
      ? {
          ...response,
          passwordLink: issuedLink.link,
          passwordLinkExpiresAt: issuedLink.expiresAt.toISOString(),
        }
      : response;
  }

  async sendPasswordLink(auth: AuthDto, id: string): Promise<void> {
    const target = await this.loadUserOrFail(id, {});
    if (!target.email) {
      throw new BadRequestException(MISSING_EMAIL_LINK_ERROR);
    }

    const linkOrigin = await this.resolvePasswordLinkOrigin();
    await this.dispatchPasswordLinkEmail(auth, target, linkOrigin, false);
    await this.recordAdminEvents([buildAuditEntry(auth, target, AdminAuditAction.PasswordReset, 'link')]);
  }

  async createSetupLink(auth: AuthDto, id: string): Promise<UserAdminPasswordLinkResponseDto> {
    const target = await this.loadUserOrFail(id, {});
    if (!target.email) {
      throw new BadRequestException(MISSING_EMAIL_LINK_ERROR);
    }

    const { server } = await this.getConfig({ withCache: false });
    const baseUrl = (await this.getPublicUrl(server)) ?? '';
    const issued = await this.issuePasswordLink(target, baseUrl);
    await this.recordAdminEvents([buildAuditEntry(auth, target, AdminAuditAction.PasswordReset, 'link')]);
    return {
      link: issued.link,
      expiresAt: issued.expiresAt.toISOString(),
    };
  }

  async get(auth: AuthDto, id: string): Promise<UserAdminResponseDto> {
    const target = await this.loadUserOrFail(id, { withDeleted: true });
    return this.serializeAdminUser(target);
  }

  async update(auth: AuthDto, id: string, updateDto: UserAdminUpdateDto): Promise<UserAdminResponseDto> {
    const { guardianIds, ...fields } = updateDto;
    const before = await this.loadUserOrFail(id, {});

    const nextAccountKind = (fields.accountKind ??
      before.accountKind) as (typeof AccountKind)[keyof typeof AccountKind];
    let nextGuardians: string[] | undefined;

    if (nextAccountKind === AccountKind.Child) {
      if (guardianIds !== undefined || before.accountKind !== AccountKind.Child) {
        const candidateIds = guardianIds ?? (await this.userRepository.getGuardianIds(id));
        nextGuardians = await this.validateAdultGuardians(candidateIds, id);
      }
    } else if (guardianIds?.length) {
      throw new BadRequestException(CHILD_ONLY_GUARDIANS_ERROR);
    }

    if (fields.isAdmin !== undefined && fields.isAdmin !== auth.user.isAdmin && auth.user.id === id) {
      throw new BadRequestException('Admin status can only be changed by another admin');
    }

    if (fields.quotaSizeInBytes && before.quotaSizeInBytes !== fields.quotaSizeInBytes) {
      await this.syncUsage(id);
    }

    await this.validateUniqueIdentifiers(id, before, fields);

    if (fields.pinCode !== undefined && (await this.lockedEncryption.isOn(id))) {
      throw new ConflictException(LOCKED_ENCRYPTION_PIN_ERROR);
    }

    if (fields.password) {
      fields.password = await this.cryptoRepository.hashBcrypt(fields.password, SALT_ROUNDS);
    }
    if (fields.pinCode) {
      fields.pinCode = await this.cryptoRepository.hashBcrypt(fields.pinCode, SALT_ROUNDS);
    }
    if (fields.storageLabel === '') {
      fields.storageLabel = null;
    }

    if (fields.password) {
      await this.clearUserPasskeys(auth, before);
    }

    const after = await this.userRepository.update(id, { ...fields, updatedAt: new Date() });

    await this.applyAccountKindTransitions(id, before, after, nextAccountKind, nextGuardians);

    if (
      fields.password !== undefined ||
      (fields.accessEndsAt && accessHasEnded({ accessEndsAt: fields.accessEndsAt }))
    ) {
      await this.revokeAllUserSessions(id);
    }

    if (fields.password !== undefined || fields.pinCode !== undefined) {
      await this.sessionRepository.lockAll(id);
      this.websocketRepository.clientSend('on_session_lock', id);
      await this.lockedEncryption.onSessionsLocked(id);
    }

    await this.recordAdminEvents(collectUpdateAuditEvents(auth, before, after, fields));
    return this.serializeAdminUser(after);
  }

  async delete(
    auth: AuthDto,
    id: string,
    dto: UserAdminDeleteDto,
    details?: LoginDetails,
  ): Promise<UserAdminResponseDto> {
    if (details) {
      await this.authService.requireConfirmedRecently(auth, dto.confirmation, details);
    }

    const target = await this.loadUserOrFail(id, {});
    if (auth.user.id === id) {
      throw new ForbiddenException('Cannot delete your own account');
    }

    if (dto.confirmEmail !== undefined && dto.confirmEmail.toLowerCase() !== target.email.toLowerCase()) {
      throw new BadRequestException('The email typed does not match this account');
    }

    const deletedSubAlbums = await this.albumRepository.softDeleteAll(id);
    await this.announceSubAlbumAccess(auth, deletedSubAlbums);

    const status = dto.force ? UserStatus.Removing : UserStatus.Deleted;
    const removed = await this.userRepository.update(id, { status, deletedAt: new Date() });

    await this.revokeAllUserSessions(id);
    await this.eventRepository.emit('UserTrash', removed);

    if (dto.force) {
      await this.jobRepository.queue({ name: JobName.UserDelete, data: { id: removed.id, force: dto.force } });
      await this.recordAdminEvents([buildAuditEntry(auth, removed, AdminAuditAction.AccountRemovalScheduled)]);
    } else {
      const { user: userConfig } = await this.getConfig({ withCache: true });
      await this.recordAdminEvents([
        buildAuditEntry(auth, removed, AdminAuditAction.AccountDeleted, String(userConfig.deleteDelay)),
      ]);
    }

    return this.serializeAdminUser(removed);
  }

  async restore(auth: AuthDto, id: string): Promise<UserAdminResponseDto> {
    await this.loadUserOrFail(id, { withDeleted: true });
    const restoredSubAlbums = await this.albumRepository.restoreAll(id);
    const restored = await this.userRepository.restore(id);

    await this.eventRepository.emit('UserRestore', restored);
    await this.announceSubAlbumAccess(auth, restoredSubAlbums);
    await this.recordAdminEvents([buildAuditEntry(auth, restored, AdminAuditAction.AccountRestored)]);

    return this.serializeAdminUser(restored);
  }

  async getCalendarHeatmap(auth: AuthDto, id: string, dto: CalendarHeatmapDto): Promise<CalendarHeatmapResponseDto> {
    await this.loadUserOrFail(id, { withDeleted: false });
    return getCalendarHeatmap(id, dto, { asset: this.assetRepository });
  }

  async getSessions(auth: AuthDto, id: string): Promise<SessionResponseDto[]> {
    const sessions = await this.sessionRepository.getByUserId(id);
    const currentSessionId = auth.session?.id;
    return sessions.map((session) => mapSession(session, currentSessionId));
  }

  async deleteSession(auth: AuthDto, id: string, sessionId: string): Promise<void> {
    const target = await this.loadUserOrFail(id, { withDeleted: true });
    const sessions = await this.sessionRepository.getByUserId(id);
    const match = sessions.find((entry) => entry.id === sessionId);
    if (!match) {
      throw new NotFoundException('Session not found');
    }

    await this.sessionRepository.delete(sessionId);
    await this.eventRepository.emit('SessionDelete', { sessionId });

    const deviceLabel = [match.deviceOS, match.deviceType].filter(Boolean).join(' · ') || null;
    await this.recordAdminEvents([buildAuditEntry(auth, target, AdminAuditAction.SessionRevoked, deviceLabel)]);
  }

  async resetTwoFactor(auth: AuthDto, id: string): Promise<void> {
    const target = await this.loadUserOrFail(id, { withDeleted: true });
    const wasEnabled = await this.userRepository.deleteTwoFactor(id);

    if (wasEnabled) {
      await this.recordAdminEvents([
        buildAuditEntry(auth, target, AdminAuditAction.AccountUpdated, TWO_FACTOR_RESET_DETAIL),
      ]);
      await this.recordAccountEvent({
        userId: id,
        action: AccountEventAction.TwoFactorChanged,
        subject: target.name,
        detail: 'admin-reset',
        deviceType: null,
        deviceOS: null,
        via: null,
        ipPrefix: null,
      });
    }

    await this.eventRepository.emit('AuthChangePassword', { userId: id, invalidateSessions: true });
  }

  async resetSignIn(auth: AuthDto, id: string): Promise<void> {
    const target = await this.loadUserOrFail(id, {});
    const linkOrigin = await this.resolvePasswordLinkOrigin();

    await this.dispatchPasswordLinkEmail(auth, target, linkOrigin, false);
    await this.recordAdminEvents([buildAuditEntry(auth, target, AdminAuditAction.PasswordReset, 'link')]);
    await this.userRepository.update(id, { password: '' });
    await this.clearUserPasskeys(auth, target);
    await this.resetTwoFactor(auth, id);
  }

  async removePasskeys(auth: AuthDto, id: string): Promise<void> {
    const target = await this.loadUserOrFail(id, { withDeleted: true });
    await this.clearUserPasskeys(auth, target);
  }

  async getHistory(auth: AuthDto, id: string, dto: UserAdminHistorySearchDto): Promise<UserAdminHistoryResponseDto> {
    await this.loadUserOrFail(id, { withDeleted: true });
    const limit = dto.take ?? DEFAULT_HISTORY_LIMIT;
    const rows = await this.adminAuditRepository.getByUserId(id, { before: dto.before, take: limit + 1 });

    return {
      events: rows.slice(0, limit).map((row) => ({
        id: row.id,
        action: row.action,
        subject: row.subject,
        detail: row.detail,
        libraryId: row.libraryId,
        actorId: row.actorId,
        actorName: row.actorName,
        createdAt: asDateTimeString(row.createdAt),
      })),
      hasMore: rows.length > limit,
    };
  }

  async getPinCodeState(auth: AuthDto, id: string): Promise<UserAdminPinCodeStateResponseDto> {
    const hasPin = await this.userRepository.hasPinCode(id);
    if (hasPin === undefined) {
      throw new NotFoundException('User not found');
    }

    const twoFactor = await this.userRepository.getTwoFactor(id);
    const passkeys = await this.passkeyRepository.countByUser(id);

    return {
      pinCode: hasPin,
      twoFactorEnabled: Boolean(twoFactor?.enabledAt),
      passkeys,
    };
  }

  async getStatistics(auth: AuthDto, id: string, dto: AssetStatsDto): Promise<AssetStatsResponseDto> {
    if (dto.visibility === AssetVisibility.Locked && !(id === auth.user.id && getLockedOwnerId(auth))) {
      throw new ForbiddenException('Locked media statistics are only available to their owner');
    }

    const stats = await this.assetRepository.getStatistics(id, dto);
    return mapStats(stats);
  }

  async getPreferences(auth: AuthDto, id: string): Promise<UserPreferencesResponseDto> {
    await this.loadUserOrFail(id, { withDeleted: true });
    const metadata = await this.userRepository.getMetadata(id);
    return mapPreferences(getPreferences(metadata), 'admin');
  }

  async updatePreferences(auth: AuthDto, id: string, dto: UserPreferencesUpdateDto) {
    const target = await this.loadUserOrFail(id, { withDeleted: false });
    let priorPreferences: ResolvedPreferences | undefined;

    const updatedPreferences = await this.databaseRepository.withUserPreferencesLock(id, async (trx) => {
      const metadata = await this.userRepository.getMetadata(id, trx);
      priorPreferences = getPreferences(metadata);
      const merged = mergePreferences(getPreferences(metadata), dto, 'admin');

      await this.userRepository.upsertMetadata(
        id,
        { key: UserMetadataKey.Preferences, value: getPreferencesPartial(merged) },
        trx,
      );

      if (!priorPreferences.boards.showInPhotos && merged.boards.showInPhotos) {
        await turnOnBoardsInPhotos(trx, id);
      }

      return merged;
    });

    const auditEvents = collectPreferencesAuditEvents(
      auth,
      target,
      priorPreferences ?? updatedPreferences,
      updatedPreferences,
    );
    await this.recordAdminEvents(auditEvents);

    if (priorPreferences && changesSyncVisibility(priorPreferences, updatedPreferences)) {
      await this.eventRepository.emit('LockedRulesChanged', { userId: id });
    }

    try {
      this.websocketRepository.clientSend('on_user_preferences_update', id);
    } catch (error) {
      this.logger.warn(`Could not tell ${id}'s open sessions about their changed preferences: ${error}`);
    }

    return mapPreferences(updatedPreferences, 'admin');
  }

  private async serializeAdminUser(user: UserAdmin): Promise<UserAdminResponseDto> {
    const guardianIds = isChildAccount(user) ? await this.userRepository.getGuardianIds(user.id) : [];
    const lockedEncryption = await this.lockedEncryption.isOn(user.id);
    return mapUserAdmin({ ...user, guardianIds, lockedEncryption });
  }

  private async resolvePasswordLinkOrigin(): Promise<string> {
    const { notifications, server } = await this.getConfig({ withCache: false });
    if (!notifications.smtp.enabled) {
      throw new BadRequestException('Email is not set up on this server, so a link cannot be sent');
    }

    const publicUrl = await this.getPublicUrl(server);
    if (!publicUrl) {
      throw new BadRequestException('This server needs a public address before it can email a link');
    }

    return publicUrl;
  }

  private async issuePasswordLink(
    recipient: Pick<UserAdmin, 'id' | 'email'>,
    baseUrl: string,
  ): Promise<{ link: string; expiresAt: Date }> {
    const rawToken = this.cryptoRepository.randomBytes(32).toString('base64url');
    const tokenHash = this.cryptoRepository.hashSha256(rawToken);
    const expiresAt = new Date(Date.now() + PASSWORD_LINK_TTL_MS);

    const saved = await this.userRepository.setPasswordLink(recipient.id, recipient.email, tokenHash, expiresAt);
    if (!saved) {
      throw new ConflictException('This account changed; send a new password link');
    }

    const normalizedBase = baseUrl.replace(/\/+$/u, '');
    return {
      link: `${normalizedBase}/auth/choose-password#${rawToken}`,
      expiresAt,
    };
  }

  private async dispatchPasswordLinkEmail(
    auth: AuthDto,
    recipient: Pick<UserAdmin, 'id' | 'name' | 'email' | 'metadata'>,
    baseUrl: string,
    isNewAccount: boolean,
  ): Promise<void> {
    const { link } = await this.issuePasswordLink(recipient, baseUrl);

    const { templates } = await this.getConfig({ withCache: true });
    const locale = localeOf(recipient.metadata);
    const rendered = await this.emailRepository.renderEmail({
      template: EmailTemplate.PASSWORD_LINK,
      data: {
        locale,
        baseUrl,
        displayName: recipient.name,
        username: recipient.email,
        link,
        senderName: auth.user.name,
        isNew: isNewAccount,
        showBranding: templates.email.showBranding,
      },
    });

    await this.jobRepository.queue({
      name: JobName.SendMail,
      data: {
        to: recipient.email,
        subject: emailText(locale, isNewAccount ? 'password_link_new_subject' : 'password_link_reset_subject'),
        html: rendered.html,
        text: rendered.text,
      },
    });
  }

  private async validateUniqueIdentifiers(
    userId: string,
    existing: UserAdmin,
    dto: Omit<UserAdminUpdateDto, 'guardianIds'>,
  ): Promise<void> {
    if (dto.email) {
      const conflict = await this.userRepository.getByEmail(dto.email, { withDeleted: true });
      if (conflict && conflict.id !== userId) {
        this.logger.debug('Email already in use by another account');
        throw new BadRequestException('Email is not available');
      }
    }

    if (dto.username) {
      const conflict = await this.userRepository.getByUsername(dto.username, { withDeleted: true });
      if (conflict && conflict.id !== userId) {
        throw new BadRequestException('Username is not available');
      }
    }

    const resolvedEmail = dto.email === undefined ? existing.email || null : dto.email;
    const resolvedUsername = dto.username === undefined ? existing.username : dto.username;
    if (!resolvedEmail && !resolvedUsername) {
      throw new BadRequestException('Add an email address or a username');
    }

    if (dto.storageLabel) {
      const conflict = await this.userRepository.getByStorageLabel(dto.storageLabel, true);
      if (conflict && conflict.id !== userId) {
        throw new BadRequestException('Storage label already in use by another account');
      }
    }
  }

  private async validateAdultGuardians(guardianIds: string[], childId?: string): Promise<string[]> {
    const uniqueIds = [...new Set(guardianIds)];
    if (uniqueIds.length === 0) {
      throw new BadRequestException('A child account needs at least one adult guardian');
    }

    for (const guardianId of uniqueIds) {
      const candidate = guardianId === childId ? undefined : await this.userRepository.get(guardianId, {});
      if (!candidate || candidate.deletedAt) {
        throw new BadRequestException('A guardian must be another person on this server');
      }
      if (isChildAccount(candidate)) {
        throw new BadRequestException('A guardian must be an adult, not a child account');
      }
    }

    return uniqueIds;
  }

  private async applyAccountKindTransitions(
    userId: string,
    before: UserAdmin,
    after: UserAdmin,
    nextKind: AccountKindValue,
    nextGuardians: string[] | undefined,
  ): Promise<void> {
    if (nextGuardians) {
      await this.syncChildGuardians(after, nextGuardians);
    } else if (before.accountKind === AccountKind.Child && nextKind !== AccountKind.Child) {
      await this.userRepository.setGuardians(userId, []);
    }

    if (nextKind === AccountKind.Child && before.accountKind !== AccountKind.Child && this.legacyContactRepository) {
      const { revoked } = await this.legacyContactRepository.withOwnerLock(userId, async (locked) => {
        await locked.cancelWaitingClaims(userId);
        const revokedReleases = await locked.revokeUnfinishedReleases(userId);
        await locked.removeContact(userId);
        return { revoked: revokedReleases };
      });
      await this.lockedEncryption.onLegacyReleasesRevoked(userId, revoked);
    }
  }

  private async syncChildGuardians(child: { id: string; name: string }, guardianIds: string[]): Promise<void> {
    const { added, removed } = await this.userRepository.setGuardians(child.id, guardianIds);

    for (const sharedWithId of added) {
      await this.lockedEncryption.onPartnershipEnded(child.id, sharedWithId);
    }

    for (const sharedWithId of added) {
      const partnership = { sharedById: child.id, sharedWithId };
      if (await this.partnerRepository.get(partnership)) {
        await this.partnerRepository.setScope(partnership, null);
      } else {
        await this.partnerRepository.create(partnership);
      }
      await startPartnerBackfill(
        { partnerOrigin: this.partnerOriginRepository, job: this.jobRepository },
        child.id,
        sharedWithId,
      );
    }

    for (const sharedWithId of removed) {
      const partnership = { sharedById: child.id, sharedWithId };
      if (!(await this.partnerRepository.get(partnership))) {
        continue;
      }

      await this.lockedEncryption.removePartnership(child.id, sharedWithId, () =>
        stopPartnerSharing({ partnerOrigin: this.partnerOriginRepository }, child.id, sharedWithId),
      );

      for (const participantId of [sharedWithId, child.id]) {
        this.websocketRepository.clientSend('PartnerRevokeV1', participantId, partnership);
      }
    }
  }

  private async revokeAllUserSessions(userId: string): Promise<void> {
    const deletedIds = await this.sessionRepository.invalidateAll({ userId });
    for (const sessionId of deletedIds) {
      await this.eventRepository.emit('SessionDelete', { sessionId });
    }
  }

  private async clearUserPasskeys(auth: AuthDto, target: { id: string; name: string }): Promise<void> {
    const { count, sessionIds } = await this.passkeyRepository.deleteAll(target.id);
    for (const sessionId of sessionIds) {
      await this.eventRepository.emit('SessionDelete', { sessionId });
    }

    if (count === 0) {
      return;
    }

    await this.recordAdminEvents([
      buildAuditEntry(auth, target, AdminAuditAction.AccountUpdated, PASSKEYS_REMOVED_DETAIL),
    ]);
    await this.recordAccountEvent({
      userId: target.id,
      action: AccountEventAction.PasskeysRemovedByAdmin,
      subject: target.name,
      detail: String(count),
      deviceType: null,
      deviceOS: null,
      via: null,
      ipPrefix: null,
    });
  }

  private loadUserOrFail(id: string, options: UserFindOptions) {
    return findOrFail(() => this.userRepository.get(id, options), 'User');
  }
}
