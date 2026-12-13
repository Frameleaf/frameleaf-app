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
import { AccountKind, accessHasEnded, isChildAccount } from 'src/utils/account-kind.js';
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

/** One entry for the administrator audit trail about an account (FL-76). */
const accountEvent = (
  auth: AuthDto,
  user: { id: string; name: string },
  action: AdminAuditAction,
  detail: string | null = null,
) => ({ userId: user.id, actorId: auth.user.id, action, subject: user.name, detail });

type AccountEvent = ReturnType<typeof accountEvent>;
/** FL-793: the `account-updated` detail for an administrator's two-step sign-in reset. */
export const TWO_FACTOR_RESET_DETAIL = 'two-factor-reset';
/** FL-836: the `account-updated` detail for an administrator's removal of every passkey. */
export const PASSKEYS_REMOVED_DETAIL = 'passkeys-removed';
type Preferences = ReturnType<typeof getPreferences>;

/** The default page size of an account's history (FL-76). */
const HISTORY_PAGE_SIZE = 50;

/** FL-814: guardians are only for child accounts. */
const ONLY_CHILD_GUARDIANS = 'Only a child account has guardians';

/** FL-790: the refusal for a password link to an account without email; the administrator sets a password instead. */
const NO_EMAIL_FOR_LINK =
  'This person has no email address, so a link cannot be sent. Set a password for them instead.';

/** FL-538: how long an emailed "choose a password" link works. */
const PASSWORD_LINK_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;

@Injectable()
export class UserAdminService extends BaseService {
  /** Unified sign-in: "confirmed recently" before removing a person. */
  @Inject(AuthService)
  private authService!: AuthService;

  /** FL-721: an administrator can't clear or change the PIN of someone with Locked encryption on. */
  @Inject(LockedEncryptionService)
  private lockedEncryption!: LockedEncryptionService;

  /** FL-836: an administrator removes someone's passkeys. */
  @Inject(PasskeyRepository)
  private passkeyRepository!: PasskeyRepository;

  /** FL-814 / FL-833: converting an account to a child removes any legacy contact and waiting claims. */
  @Optional()
  @Inject(LegacyContactRepository)
  private legacyContactRepository?: LegacyContactRepository;

  /** FL-721 (spec §10): the admin user response shows whether Locked encryption is on, nothing else. */
  private async mapAdmin(user: UserAdmin): Promise<UserAdminResponseDto> {
    // FL-814: a child's guardians are part of the account
    const guardianIds = isChildAccount(user) ? await this.userRepository.getGuardianIds(user.id) : [];
    return mapUserAdmin({ ...user, guardianIds, lockedEncryption: await this.lockedEncryption.isOn(user.id) });
  }

  async search(auth: AuthDto, dto: UserAdminSearchDto): Promise<UserAdminResponseDto[]> {
    const users = await this.userRepository.getList({
      id: dto.id,
      withDeleted: dto.withDeleted,
    });
    const encrypted = await this.lockedEncryption.usersWithEncryption(users.map(({ id }) => id));
    const guardians = await this.userRepository.getGuardianIdsByChild(
      users.filter((user) => isChildAccount(user)).map(({ id }) => id),
    );
    return users.map((user) =>
      mapUserAdmin({ ...user, guardianIds: guardians.get(user.id) ?? [], lockedEncryption: encrypted.has(user.id) }),
    );
  }

  async create(auth: AuthDto, dto: UserAdminCreateDto): Promise<UserAdminResponseDto> {
    const { notify, passwordLink, guardianIds, accountKind = AccountKind.Standard, accessEndsAt, ...userDto } = dto;
    // FL-814: a child needs adult guardians, and only a child has them
    const guardians =
      accountKind === AccountKind.Child ? await this.requireAdultGuardians(guardianIds ?? []) : guardianIds;
    if (accountKind !== AccountKind.Child && guardians?.length) {
      throw new BadRequestException(ONLY_CHILD_GUARDIANS);
    }
    const config = await this.getConfig({ withCache: false });
    // FL-538: with a link they choose their own password, so none is set here (and none is emailed)
    if (passwordLink && !userDto.email) {
      throw new BadRequestException(NO_EMAIL_FOR_LINK);
    }
    // FL-790: someone without email signs in with the password set here, so it must be a real one
    if (!userDto.email && (userDto.password ?? '').length < MIN_PASSWORD_LENGTH) {
      throw new BadRequestException(
        `An account without email needs a password of at least ${MIN_PASSWORD_LENGTH} characters`,
      );
    }
    const linkBase = passwordLink ? await this.requirePasswordLinkBase() : undefined;
    if (linkBase !== undefined) {
      userDto.password = '';
      userDto.shouldChangePassword = false;
    } else if (!config.oauth.enabled && !userDto.password) {
      throw new BadRequestException('password is required');
    }

    // FL-516: an account added without a space of its own starts with "Space for new people"
    const newUserStorageQuota = config.user.newUserStorageQuota ?? null;
    const isGuest = accountKind === AccountKind.Guest;
    const user = await this.createUser({
      ...userDto,
      accountKind,
      accessEndsAt: accessEndsAt ?? null,
      // FL-814: a guest starts with uploads paused and no space, until an administrator gives them some
      ...(isGuest ? { uploadsPaused: true } : {}),
      quotaSizeInBytes:
        userDto.quotaSizeInBytes === undefined
          ? isGuest
            ? 0
            : newUserStorageQuota === null
              ? null
              : newUserStorageQuota * DecimalSize.GB
          : userDto.quotaSizeInBytes,
    });
    if (accountKind === AccountKind.Child) {
      await this.changeGuardians(user, guardians ?? []);
    }

    const events = [accountEvent(auth, user, AdminAuditAction.AccountCreated)];
    if (linkBase === undefined) {
      // FL-1769: the typed password stays out of the welcome email, whose job data is stored in the database
      await this.eventRepository.emit('UserSignup', { notify: !!notify, id: user.id });
    } else {
      await this.emailPasswordLink(auth, user, linkBase, true);
      events.push(accountEvent(auth, user, AdminAuditAction.PasswordReset, 'link'));
    }

    await this.recordAdminEvents(events);

    return this.mapAdmin(user);
  }

  /**
   * FL-538: email the person a single-use link to choose their own password. A new link replaces any
   * earlier one. The administrator never sees the link or the password.
   */
  async sendPasswordLink(auth: AuthDto, id: string): Promise<void> {
    const user = await this.findOrFail(id, {});
    if (!user.email) {
      throw new BadRequestException(NO_EMAIL_FOR_LINK);
    }
    const base = await this.requirePasswordLinkBase();
    await this.emailPasswordLink(auth, user, base, false);
    await this.recordAdminEvents([accountEvent(auth, user, AdminAuditAction.PasswordReset, 'link')]);
  }

  /** The address a link points at; refused when email is off or the server has no public address. */
  private async requirePasswordLinkBase(): Promise<string> {
    const { notifications, server } = await this.getConfig({ withCache: false });
    if (!notifications.smtp.enabled) {
      throw new BadRequestException('Email is not set up on this server, so a link cannot be sent');
    }
    const base = await this.getPublicUrl(server);
    if (!base) {
      throw new BadRequestException('This server needs a public address before it can email a link');
    }
    return base;
  }

  private async emailPasswordLink(
    auth: AuthDto,
    user: Pick<UserAdmin, 'id' | 'name' | 'email' | 'metadata'>,
    baseUrl: string,
    isNew: boolean,
  ) {
    const token = this.cryptoRepository.randomBytes(32).toString('base64url');
    const issued = await this.userRepository.setPasswordLink(
      user.id,
      user.email,
      this.cryptoRepository.hashSha256(token),
      new Date(Date.now() + PASSWORD_LINK_LIFETIME_MS),
    );
    if (!issued) throw new ConflictException('This account changed; send a new password link');
    const { templates } = await this.getConfig({ withCache: true });
    const locale = localeOf(user.metadata);
    const { html, text } = await this.emailRepository.renderEmail({
      template: EmailTemplate.PASSWORD_LINK,
      data: {
        locale,
        baseUrl,
        displayName: user.name,
        username: user.email,
        link: `${baseUrl}/auth/choose-password#${token}`,
        senderName: auth.user.name,
        isNew,
        showBranding: templates.email.showBranding,
      },
    });
    await this.jobRepository.queue({
      name: JobName.SendMail,
      data: {
        to: user.email,
        subject: emailText(locale, isNew ? 'password_link_new_subject' : 'password_link_reset_subject'),
        html,
        text,
      },
    });
  }

  async get(auth: AuthDto, id: string): Promise<UserAdminResponseDto> {
    const user = await this.findOrFail(id, { withDeleted: true });
    return this.mapAdmin(user);
  }

  async update(auth: AuthDto, id: string, updateDto: UserAdminUpdateDto): Promise<UserAdminResponseDto> {
    const { guardianIds, ...dto } = updateDto;
    const user = await this.findOrFail(id, {});

    // FL-814: a child keeps at least one adult guardian; only a child has guardians
    const accountKind = dto.accountKind ?? user.accountKind;
    let guardians: string[] | undefined;
    if (accountKind === AccountKind.Child) {
      if (guardianIds !== undefined || user.accountKind !== AccountKind.Child) {
        guardians = await this.requireAdultGuardians(guardianIds ?? (await this.userRepository.getGuardianIds(id)), id);
      }
    } else if (guardianIds?.length) {
      throw new BadRequestException(ONLY_CHILD_GUARDIANS);
    }

    if (dto.isAdmin !== undefined && dto.isAdmin !== auth.user.isAdmin && auth.user.id === id) {
      throw new BadRequestException('Admin status can only be changed by another admin');
    }

    if (dto.quotaSizeInBytes && user.quotaSizeInBytes !== dto.quotaSizeInBytes) {
      await this.syncUsage(id);
    }

    if (dto.email) {
      const duplicate = await this.userRepository.getByEmail(dto.email, { withDeleted: true });
      if (duplicate && duplicate.id !== id) {
        this.logger.debug('Email already in use by another account');
        throw new BadRequestException('Email is not available');
      }
    }

    // FL-790: an account keeps an email address, a username or both
    if (dto.username) {
      const duplicate = await this.userRepository.getByUsername(dto.username, { withDeleted: true });
      if (duplicate && duplicate.id !== id) {
        throw new BadRequestException('Username is not available');
      }
    }
    const email = dto.email === undefined ? user.email || null : dto.email;
    const username = dto.username === undefined ? user.username : dto.username;
    if (!email && !username) {
      throw new BadRequestException('Add an email address or a username');
    }

    if (dto.storageLabel) {
      const duplicate = await this.userRepository.getByStorageLabel(dto.storageLabel, true);
      if (duplicate && duplicate.id !== id) {
        throw new BadRequestException('Storage label already in use by another account');
      }
    }

    // FL-721 (spec §10, owner): their PIN wraps the key to their files, so neither clearing nor
    // replacing it is left to an administrator; the person resets it with their recovery key
    if (dto.pinCode !== undefined && (await this.lockedEncryption.isOn(id))) {
      throw new ConflictException(
        'This person has Locked encryption on, so their PIN can’t be cleared or changed. They can reset it with their recovery key.',
      );
    }

    if (dto.password) {
      dto.password = await this.cryptoRepository.hashBcrypt(dto.password, SALT_ROUNDS);
    }

    if (dto.pinCode) {
      dto.pinCode = await this.cryptoRepository.hashBcrypt(dto.pinCode, SALT_ROUNDS);
    }

    if (dto.storageLabel === '') {
      dto.storageLabel = null;
    }

    // FL-836 (FL-767 design): a password reset also removes their passkeys, so only the new password gets
    // in. Removed before the password changes: if this fails the reset fails, and nothing is left half done.
    if (dto.password) {
      await this.removeAllPasskeys(auth, user);
    }

    const updatedUser = await this.userRepository.update(id, { ...dto, updatedAt: new Date() });

    if (guardians) {
      await this.changeGuardians(updatedUser, guardians);
    } else if (user.accountKind === AccountKind.Child && accountKind !== AccountKind.Child) {
      // no longer a child: guardians are gone, and sharing with them is an ordinary partnership they can end
      await this.userRepository.setGuardians(id, []);
    }
    if (accountKind === AccountKind.Child && user.accountKind !== AccountKind.Child && this.legacyContactRepository) {
      const { revoked } = await this.legacyContactRepository.withOwnerLock(id, async (locked) => {
        await locked.cancelWaitingClaims(id);
        const revokedReleases = await locked.revokeUnfinishedReleases(id);
        await locked.removeContact(id);
        return { revoked: revokedReleases };
      });
      await this.lockedEncryption.onLegacyReleasesRevoked(id, revoked);
    }

    // FL-814: an end date already passed signs the account out now, not at the next nightly check
    if (dto.accessEndsAt && accessHasEnded({ accessEndsAt: dto.accessEndsAt })) {
      await this.endSessions(id);
    }

    /*
     * FL-76: setting, changing or clearing a PIN has to drop the elevated state of that
     * account's existing sessions, the same way `AuthService.resetPinCode` does for the
     * owner's own reset. Without this an administrator "reset PIN" would leave a session
     * that had already unlocked with the old PIN holding `pinExpiresAt` in the future, and
     * that session keeps reaching Locked content for the rest of its elevation window.
     * `undefined` means the update never mentioned the PIN, so nothing is locked then.
     * FL-34: a password reset revokes elevation the same way, and the account's open tabs are
     * told (`on_session_lock`) so none keeps showing what it had unlocked.
     */
    if (dto.password !== undefined || dto.pinCode !== undefined) {
      await this.sessionRepository.lockAll(id);
      this.websocketRepository.clientSend('on_session_lock', id);
      await this.lockedEncryption.onSessionsLocked(id);
    }

    await this.recordAdminEvents(this.getUpdateEvents(auth, user, updatedUser, dto));

    return this.mapAdmin(updatedUser);
  }

  /**
   * FL-814: the guardians a child account is given: at least one, each an adult (not a child account) other than
   * the child, existing and not removed.
   */
  private async requireAdultGuardians(guardianIds: string[], childId?: string): Promise<string[]> {
    const ids = [...new Set(guardianIds)];
    if (ids.length === 0) {
      throw new BadRequestException('A child account needs at least one adult guardian');
    }
    for (const guardianId of ids) {
      const guardian = guardianId === childId ? undefined : await this.userRepository.get(guardianId, {});
      if (!guardian || guardian.deletedAt) {
        throw new BadRequestException('A guardian must be another person on this server');
      }
      if (isChildAccount(guardian)) {
        throw new BadRequestException('A guardian must be an adult, not a child account');
      }
    }
    return ids;
  }

  /**
   * FL-814: make these the child's guardians. A new guardian becomes the child's partner (child → guardian, all of
   * the child's library), through the same path as partner sharing, so they receive copies of the child's photos;
   * a removed guardian's sharing stops and they keep the copies they have.
   */
  private async changeGuardians(child: { id: string; name: string }, guardianIds: string[]) {
    const { added, removed } = await this.userRepository.setGuardians(child.id, guardianIds);
    // FL-2023: a guardian never reads the child's Locked items. Any Locked grant they held as a partner ends first,
    // before a step below can fail (a retry no longer reports them as added), and the re-wrap that follows (which
    // leaves guardians out) drops their key entries from the child's encrypted files
    for (const sharedWithId of added) {
      await this.lockedEncryption.onPartnershipEnded(child.id, sharedWithId);
    }
    for (const sharedWithId of added) {
      const partnerId = { sharedById: child.id, sharedWithId };
      if (await this.partnerRepository.get(partnerId)) {
        // an existing partnership now sends everything
        await this.partnerRepository.setScope(partnerId, null);
      } else {
        await this.partnerRepository.create(partnerId);
      }
      await startPartnerBackfill(
        { partnerOrigin: this.partnerOriginRepository, job: this.jobRepository },
        child.id,
        sharedWithId,
      );
    }
    for (const sharedWithId of removed) {
      const partnerId = { sharedById: child.id, sharedWithId };
      if (!(await this.partnerRepository.get(partnerId))) {
        continue;
      }
      // the same removal as PartnerService.remove: a legacy release behind it is revoked with the row
      await this.lockedEncryption.removePartnership(child.id, sharedWithId, () =>
        stopPartnerSharing({ partnerOrigin: this.partnerOriginRepository }, child.id, sharedWithId),
      );
      for (const userId of [sharedWithId, child.id]) {
        this.websocketRepository.clientSend('PartnerRevokeV1', userId, partnerId);
      }
    }
  }

  /** FL-814: sign an account out everywhere (its access ended). */
  private async endSessions(userId: string) {
    const deletedIds = await this.sessionRepository.invalidateAll({ userId });
    for (const sessionId of deletedIds) {
      await this.eventRepository.emit('SessionDelete', { sessionId });
    }
  }

  /**
   * FL-76: what an account update changed, one audit entry per kind of change. It compares the
   * account before and after, so a field sent unchanged records nothing. A password or PIN is
   * recorded as having been reset or set, never with its value.
   */
  private getUpdateEvents(auth: AuthDto, before: UserAdmin, after: UserAdmin, dto: UserAdminUpdateDto) {
    const events: AccountEvent[] = [];
    const add = (action: AdminAuditAction, detail: string | null = null) => {
      events.push(accountEvent(auth, after, action, detail));
    };

    const profileChanged =
      (dto.name !== undefined && dto.name !== before.name) ||
      (dto.email !== undefined && (dto.email ?? '') !== before.email) ||
      (dto.username !== undefined && dto.username !== before.username) ||
      (dto.avatarColor !== undefined && dto.avatarColor !== before.avatarColor) ||
      (!dto.password &&
        dto.shouldChangePassword !== undefined &&
        dto.shouldChangePassword !== before.shouldChangePassword);
    if (profileChanged) {
      add(AdminAuditAction.AccountUpdated);
    }

    if (dto.isAdmin !== undefined && after.isAdmin !== before.isAdmin) {
      add(after.isAdmin ? AdminAuditAction.AdminGranted : AdminAuditAction.AdminRevoked);
    }

    if (dto.quotaSizeInBytes !== undefined && after.quotaSizeInBytes !== before.quotaSizeInBytes) {
      add(AdminAuditAction.QuotaChanged, after.quotaSizeInBytes === null ? null : String(after.quotaSizeInBytes));
    }

    // FL-814: recorded as account changes, so the API gains no new action values
    if (dto.accountKind !== undefined && after.accountKind !== before.accountKind) {
      add(AdminAuditAction.AccountUpdated, `account-kind-${after.accountKind}`);
    }
    if (
      dto.accessEndsAt !== undefined &&
      (after.accessEndsAt?.valueOf() ?? null) !== (before.accessEndsAt?.valueOf() ?? null)
    ) {
      add(AdminAuditAction.AccountUpdated, after.accessEndsAt ? 'access-end-set' : 'access-end-removed');
    }

    if (dto.uploadsPaused !== undefined && after.uploadsPaused !== before.uploadsPaused) {
      // FL-538: recorded as an account change, so the API gains no new action values
      add(AdminAuditAction.AccountUpdated, after.uploadsPaused ? 'uploads-paused' : 'uploads-resumed');
    }

    if (dto.storageLabel !== undefined && after.storageLabel !== before.storageLabel) {
      add(AdminAuditAction.StorageLabelChanged, after.storageLabel);
    }

    if (dto.password) {
      add(AdminAuditAction.PasswordReset, after.shouldChangePassword ? 'change-required' : null);
    }

    if (dto.pinCode !== undefined) {
      add(dto.pinCode === null ? AdminAuditAction.PinReset : AdminAuditAction.PinSet);
    }

    return events;
  }

  async delete(
    auth: AuthDto,
    id: string,
    dto: UserAdminDeleteDto,
    details?: LoginDetails,
  ): Promise<UserAdminResponseDto> {
    const { force, confirmEmail } = dto;
    // removing a person: confirmed recently (a session that predates the unified rule keeps today's rights)
    if (details) {
      await this.authService.requireConfirmedRecently(auth, dto.confirmation, details);
    }
    const target = await this.findOrFail(id, {});
    if (auth.user.id === id) {
      throw new ForbiddenException('Cannot delete your own account');
    }
    // FL-146 (CC-32): the dialog asks for the account's email; the server checks it too, so a request
    // aimed at the wrong account is refused. Optional for older clients, which never sent it.
    if (confirmEmail !== undefined && confirmEmail.toLowerCase() !== target.email.toLowerCase()) {
      throw new BadRequestException('The email typed does not match this account');
    }

    await this.announceSubAlbumAccess(auth, await this.albumRepository.softDeleteAll(id));

    const status = force ? UserStatus.Removing : UserStatus.Deleted;
    const user = await this.userRepository.update(id, { status, deletedAt: new Date() });

    // FL-76: deleting an account signs out its devices, as the delete dialog says, so a restored
    // account signs in again rather than resuming the sessions it had before
    const deletedIds = await this.sessionRepository.invalidateAll({ userId: id });
    for (const sessionId of deletedIds) {
      await this.eventRepository.emit('SessionDelete', { sessionId });
    }

    await this.eventRepository.emit('UserTrash', user);

    if (force) {
      await this.jobRepository.queue({ name: JobName.UserDelete, data: { id: user.id, force } });
      await this.recordAdminEvents([accountEvent(auth, user, AdminAuditAction.AccountRemovalScheduled)]);
    } else {
      const { user: userConfig } = await this.getConfig({ withCache: true });
      await this.recordAdminEvents([
        accountEvent(auth, user, AdminAuditAction.AccountDeleted, String(userConfig.deleteDelay)),
      ]);
    }

    return this.mapAdmin(user);
  }

  async restore(auth: AuthDto, id: string): Promise<UserAdminResponseDto> {
    await this.findOrFail(id, { withDeleted: true });
    const subAlbums = await this.albumRepository.restoreAll(id);
    const user = await this.userRepository.restore(id);
    await this.eventRepository.emit('UserRestore', user);
    await this.announceSubAlbumAccess(auth, subAlbums);
    await this.recordAdminEvents([accountEvent(auth, user, AdminAuditAction.AccountRestored)]);
    return this.mapAdmin(user);
  }

  async getCalendarHeatmap(auth: AuthDto, id: string, dto: CalendarHeatmapDto): Promise<CalendarHeatmapResponseDto> {
    await this.findOrFail(id, { withDeleted: false });
    // an administrator never counts anyone's Locked media, their own included: there is no elevated
    // owner to name here (FL-34)
    return getCalendarHeatmap(id, dto, { asset: this.assetRepository });
  }

  async getSessions(auth: AuthDto, id: string): Promise<SessionResponseDto[]> {
    const sessions = await this.sessionRepository.getByUserId(id);
    // `auth.session` is always the administrator's own current session. It only ever matches one
    // of `id`'s sessions when the administrator is looking at their own account, so this is safe
    // to pass unconditionally rather than branching on `id === auth.user.id` (FL-76).
    return sessions.map((session) => mapSession(session, auth.session?.id));
  }

  /**
   * FL-76: the admin revoke endpoint `SessionService.delete` cannot offer, because that one is
   * scoped to the caller's own sessions (`Permission.AuthDeviceDelete`). Confirming the session
   * belongs to `id` first keeps this from becoming a delete-any-session-by-id endpoint.
   */
  async deleteSession(auth: AuthDto, id: string, sessionId: string): Promise<void> {
    const user = await this.findOrFail(id, { withDeleted: true });
    const sessions = await this.sessionRepository.getByUserId(id);
    const session = sessions.find((session) => session.id === sessionId);
    if (!session) {
      throw new NotFoundException('Session not found');
    }

    await this.sessionRepository.delete(sessionId);
    await this.eventRepository.emit('SessionDelete', { sessionId });

    // the device as the Security tab names it: operating system · device type
    const device = [session.deviceOS, session.deviceType].filter(Boolean).join(' · ') || null;
    await this.recordAdminEvents([accountEvent(auth, user, AdminAuditAction.SessionRevoked, device)]);
  }

  /**
   * FL-793: turn off an account's two-step sign-in for someone who lost their phone and recovery codes.
   * Every session of the account is signed out too: the lost phone may still be signed in, and a reset
   * may follow a suspected break-in. The sign-out runs on every call, so if it fails after the reset an
   * administrator's retry still signs the account out. Recorded in the account's history only when it was on.
   */
  async resetTwoFactor(auth: AuthDto, id: string): Promise<void> {
    const user = await this.findOrFail(id, { withDeleted: true });
    // recorded before the sign-out, which can fail: a retry finds two-step sign-in already off
    if (await this.userRepository.deleteTwoFactor(id)) {
      await this.recordAdminEvents([
        accountEvent(auth, user, AdminAuditAction.AccountUpdated, TWO_FACTOR_RESET_DETAIL),
      ]);
      // FL-808: the owner's own log shows it too
      await this.recordAccountEvent({
        userId: id,
        action: AccountEventAction.TwoFactorChanged,
        subject: user.name,
        detail: 'admin-reset',
        // not the administrator's device
        deviceType: null,
        deviceOS: null,
        via: null,
        ipPrefix: null,
      });
    }
    // the password-change handler is what signs an account out everywhere (and drops Locked access)
    await this.eventRepository.emit('AuthChangePassword', { userId: id, invalidateSessions: true });
  }

  /**
   * Unified sign-in "Reset sign-in": one action for a person who can't get in. Emails them a link to choose a
   * new password (the old one stops working), removes their authenticator and passkeys, and signs out every
   * session. The three separate
   * actions remain for precision. The link comes first: with no email set up it is refused before anything is
   * removed, so nobody is left with no way back in.
   */
  async resetSignIn(auth: AuthDto, id: string): Promise<void> {
    const user = await this.findOrFail(id, {});
    const base = await this.requirePasswordLinkBase();
    await this.emailPasswordLink(auth, user, base, false);
    await this.recordAdminEvents([accountEvent(auth, user, AdminAuditAction.PasswordReset, 'link')]);
    // the old password stops working too: only the emailed link sets a new one
    await this.userRepository.update(id, { password: '' });
    await this.removeAllPasskeys(auth, user);
    // removes the authenticator and signs the account out everywhere
    await this.resetTwoFactor(auth, id);
  }

  /**
   * FL-836: remove every passkey of an account, for someone who lost a device and can't sign in to
   * remove its passkey. The sessions those passkeys started are signed out. Recorded in the account's
   * history (and its own activity log) only when there were any.
   */
  async removePasskeys(auth: AuthDto, id: string): Promise<void> {
    const user = await this.findOrFail(id, { withDeleted: true });
    await this.removeAllPasskeys(auth, user);
  }

  private async removeAllPasskeys(auth: AuthDto, user: { id: string; name: string }) {
    const { count, sessionIds } = await this.passkeyRepository.deleteAll(user.id);
    for (const sessionId of sessionIds) {
      await this.eventRepository.emit('SessionDelete', { sessionId });
    }
    if (count === 0) {
      return;
    }
    await this.recordAdminEvents([accountEvent(auth, user, AdminAuditAction.AccountUpdated, PASSKEYS_REMOVED_DETAIL)]);
    await this.recordAccountEvent({
      userId: user.id,
      action: AccountEventAction.PasskeysRemovedByAdmin,
      subject: user.name,
      detail: String(count),
      // not the administrator's device
      deviceType: null,
      deviceOS: null,
      via: null,
      ipPrefix: null,
    });
  }

  /**
   * FL-76: the account's administrator history, newest first, for the account detail's Activity
   * tab. Admin-only (`AdminUserRead`). It names what was changed, never a password, PIN or photo.
   */
  async getHistory(auth: AuthDto, id: string, dto: UserAdminHistorySearchDto): Promise<UserAdminHistoryResponseDto> {
    await this.findOrFail(id, { withDeleted: true });
    const take = dto.take ?? HISTORY_PAGE_SIZE;
    // one extra row says whether an older page exists
    const rows = await this.adminAuditRepository.getByUserId(id, { before: dto.before, take: take + 1 });

    return {
      events: rows.slice(0, take).map((row) => ({
        id: row.id,
        action: row.action,
        subject: row.subject,
        detail: row.detail,
        libraryId: row.libraryId,
        actorId: row.actorId,
        actorName: row.actorName,
        createdAt: asDateTimeString(row.createdAt),
      })),
      hasMore: rows.length > take,
    };
  }

  /**
   * FL-76 (CC-30): whether the account has a PIN, so its Security tab offers Set PIN or Change PIN
   * and Reset PIN. Admin-only (`AdminUserRead`); only the presence is read, never the PIN.
   */
  async getPinCodeState(auth: AuthDto, id: string): Promise<UserAdminPinCodeStateResponseDto> {
    const pinCode = await this.userRepository.hasPinCode(id);
    if (pinCode === undefined) {
      throw new NotFoundException('User not found');
    }
    return {
      pinCode,
      twoFactorEnabled: !!(await this.userRepository.getTwoFactor(id))?.enabledAt,
      passkeys: await this.passkeyRepository.countByUser(id),
    };
  }

  async getStatistics(auth: AuthDto, id: string, dto: AssetStatsDto): Promise<AssetStatsResponseDto> {
    // an administrator never counts someone's Locked media: only its owner's elevated session does (FL-34)
    if (dto.visibility === AssetVisibility.Locked && !(id === auth.user.id && getLockedOwnerId(auth))) {
      throw new ForbiddenException('Locked media statistics are only available to their owner');
    }

    const stats = await this.assetRepository.getStatistics(id, dto);
    return mapStats(stats);
  }

  async getPreferences(auth: AuthDto, id: string): Promise<UserPreferencesResponseDto> {
    await this.findOrFail(id, { withDeleted: true });
    const metadata = await this.userRepository.getMetadata(id);
    return mapPreferences(getPreferences(metadata), 'admin');
  }

  async updatePreferences(auth: AuthDto, id: string, dto: UserPreferencesUpdateDto) {
    const user = await this.findOrFail(id, { withDeleted: false });
    // FL-67: under the account's preferences lock, so an administrator's save can never write back
    // Locked rules (or anything else) the account changed between this read and the write.
    // FL-76: `mergePreferences` changes the object it is given, so keep a separate copy to compare with.
    let previous: Preferences | undefined;
    const newPreferences = await this.databaseRepository.withUserPreferencesLock(id, async (trx) => {
      const metadata = await this.userRepository.getMetadata(id, trx);
      previous = getPreferences(metadata);
      const merged = mergePreferences(getPreferences(metadata), dto, 'admin');
      await this.userRepository.upsertMetadata(
        id,
        { key: UserMetadataKey.Preferences, value: getPreferencesPartial(merged) },
        trx,
      );
      // FL-1986: the same off-to-on step as the account's own save (`UserService.updateMyPreferences`)
      if (!previous.boards.showInPhotos && merged.boards.showInPhotos) {
        await turnOnBoardsInPhotos(trx, id);
      }
      return merged;
    });

    await this.recordAdminEvents(this.getPreferencesEvents(auth, user, previous ?? newPreferences, newPreferences));
    if (previous && changesSyncVisibility(previous, newPreferences)) {
      await this.eventRepository.emit('LockedRulesChanged', { userId: id });
    }

    // FL-146 (FL-77): the account's open sessions apply the change now rather than on their next load
    try {
      this.websocketRepository.clientSend('on_user_preferences_update', id);
    } catch (error) {
      this.logger.warn(`Could not tell ${id}'s open sessions about their changed preferences: ${error}`);
    }

    return mapPreferences(newPreferences, 'admin');
  }

  /**
   * FL-76: what an administrator's preferences save changed. Turning casting off or on is its own
   * entry; every other change is one entry naming the preference sections it touched.
   */
  private getPreferencesEvents(auth: AuthDto, user: UserAdmin, previous: Preferences, next: Preferences) {
    const events: AccountEvent[] = [];

    const changed = (key: keyof Preferences) => {
      if (key === 'cast') {
        // turning casting off or on is its own entry below; only the account's own choice counts here
        return previous.cast.gCastEnabled !== next.cast.gCastEnabled;
      }
      return !isDeepStrictEqual(previous[key], next[key]);
    };
    const keys = Object.keys(next) as Array<keyof Preferences>;
    const sections = keys.filter((key) => changed(key)).toSorted((a, b) => a.localeCompare(b));
    if (sections.length > 0) {
      events.push(accountEvent(auth, user, AdminAuditAction.PreferencesUpdated, sections.join(',')));
    }

    if (previous.cast.adminDisabled !== next.cast.adminDisabled) {
      const action = next.cast.adminDisabled ? AdminAuditAction.CastingDisabled : AdminAuditAction.CastingAllowed;
      events.push(accountEvent(auth, user, action));
    }

    return events;
  }

  private findOrFail(id: string, options: UserFindOptions) {
    return findOrFail(() => this.userRepository.get(id, options), 'User');
  }
}
