import { BadRequestException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { Updateable } from 'kysely';
import { cloneDeep, get, isEqual, omit } from 'lodash-es';
import { DateTime } from 'luxon';
import z from 'zod';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { ArgOf } from 'src/repositories/event.repository.js';
import type { TrashedOriginal } from 'src/repositories/physical-file.repository.js';
import type { JobItem, JobOf, UserMetadataItem } from 'src/types.js';
import { SALT_ROUNDS } from 'src/constants.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { OnEvent, OnJob } from 'src/decorators.js';
import { CalendarHeatmapDto, CalendarHeatmapResponseDto } from 'src/dtos/calendar-heatmap.dto.js';
import { UserVisibility, effectiveUserVisibility } from 'src/dtos/config.dto.js';
import { OnboardingDto, OnboardingResponseDto } from 'src/dtos/onboarding.dto.js';
import {
  UploadSkipAllowDto,
  UploadSkipAllowResponseDto,
  UploadSkipListDto,
  UploadSkipListResponseDto,
} from 'src/dtos/upload-skip.dto.js';
import {
  LockedRulesCountResponseDto,
  LockedRulesDraftDto,
  type PreferencesAudience,
  UserPreferenceHistoryResponseDto,
  UserPreferencesResponseDto,
  UserPreferencesUpdateDto,
  mapPreferences,
} from 'src/dtos/user-preferences.dto.js';
import { CreateProfileImageDto, CreateProfileImageResponseDto } from 'src/dtos/user-profile.dto.js';
import {
  UnseenCountResponseDto,
  UserAdminResponseDto,
  UserChildPasswordDto,
  UserMeResponseDto,
  UserResponseDto,
  UserSearchDto,
  UserUpdateMeDto,
  mapMember,
  mapUser,
  mapUserAdmin,
} from 'src/dtos/user.dto.js';
import {
  AccountEventAction,
  CacheControl,
  JobName,
  JobStatus,
  Permission,
  QueueName,
  StorageFolder,
  UserMetadataKey,
  UserStatus,
} from 'src/enum.js';
import { UserFindOptions } from 'src/repositories/user.repository.js';
import { UserTable } from 'src/schema/tables/user.table.js';
import { BaseService } from 'src/services/base.service.js';
import { LockedEncryptionService } from 'src/services/locked-encryption.service.js';
import { getCalendarHeatmap } from 'src/services/shared/user-methods.js';
import { isChildAccount } from 'src/utils/account-kind.js';
import { companionFileName } from 'src/utils/asset-companion.js';
import { CONFIG_HISTORY_LIMITS, describeObjectChanges } from 'src/utils/config-history.js';
import { moveFileWithin } from 'src/utils/file-trash.js';
import { FileDownloadResponse } from 'src/utils/file.js';
import { readCloudLink } from 'src/utils/frameleaf-cloud-gateway.js';
import {
  emptyHiddenContentFilter,
  getHiddenContentQueryOptions,
  getOthersRulesQueryOptions,
} from 'src/utils/hidden-content.js';
import { turnOnBoardsInPhotos } from 'src/utils/library-scope.js';
import { isLockedAsset } from 'src/utils/locked-state.js';
import { getLockedOwnerId, getLockedVisibilityOptions } from 'src/utils/locked-visibility.js';
import { mimeTypes } from 'src/utils/mime-types.js';
import { findOrFail } from 'src/utils/misc.js';
import {
  type FrameleafUserPreferences,
  LOCKED_RULES_REQUIRE_UNLOCK_MESSAGE,
  changesLockedRules,
  changesSyncVisibility,
  getPreferences,
  getPreferencesPartial,
  mergePreferences,
  uploadSkipSince,
} from 'src/utils/preferences.js';
import { generateProfileImage } from 'src/utils/profile-image.js';
import { canUploadWith, getServerRole } from 'src/utils/server-role.js';
import { mustChangePassword, passwordChangeRefusal, passwordChangeRequired } from 'src/utils/session.js';

/** FL-67: an account sees its own Locked people, pets and tags only while its session is unlocked. */
const preferencesAudience = (auth: AuthDto): PreferencesAudience =>
  auth.session?.hasElevatedPermission ? 'self' : 'locked';

/** At most this many changed preferences per history entry, as the settings history keeps. */
const PREFERENCE_HISTORY_CHANGE_LIMIT = CONFIG_HISTORY_LIMITS.changes;

/** Sections whose Locked-content values never enter the preference history, only that they changed. */
const PROTECTED_PREFERENCE_SECTIONS = ['privacy.suppression', 'savedSearches'] as const;

/**
 * FL-71 (CC-10): what a preferences save changed, for the account's own history. Values come from
 * the view a session without Locked access sees, redacted like the settings history; a Locked
 * change is listed by its section only.
 */
export const describePreferenceChanges = (before: FrameleafUserPreferences, after: FrameleafUserPreferences) => {
  const visibleBefore = omit(mapPreferences(before, 'locked'), 'revision');
  const visibleAfter = omit(mapPreferences(after, 'locked'), 'revision');
  const changes: Array<{ path: string; before: string | null; after: string | null; protected?: boolean }> =
    describeObjectChanges(visibleBefore, visibleAfter).map(({ path, before, after }) => ({ path, before, after }));
  for (const section of PROTECTED_PREFERENCE_SECTIONS) {
    if (
      isEqual(get(visibleBefore, section), get(visibleAfter, section)) &&
      !isEqual(get(before, section), get(after, section))
    ) {
      changes.push({ path: section, before: null, after: null, protected: true });
    }
  }
  return changes;
};

@Injectable()
export class UserService extends BaseService {
  /** FL-721: your own response says whether you have Locked encryption on. */
  @Inject(LockedEncryptionService)
  private lockedEncryption!: LockedEncryptionService;

  /**
   * FL-1871: other people's email addresses go only to administrators. Everyone else gets names, and finds
   * someone by address only by typing it in full (`email`), which returns that one account.
   *
   * FL-865: who is listed follows "Who people can see when sharing" (`server.userVisibility`): everyone,
   * only the people this person already shares with (partners, album and space co-members, household),
   * or nobody but themselves. Administrators always see everyone. Typing an exact address finds that
   * account whatever the choice, so a member can still share with someone new.
   */
  async search(auth: AuthDto, dto: UserSearchDto = {}): Promise<UserResponseDto[]> {
    if (dto.email) {
      const user = await this.userRepository.getByEmail(dto.email);
      return user ? [mapUser(user)] : [];
    }

    const { server } = await this.getConfig({ withCache: false });
    const visibility = auth.user.isAdmin ? UserVisibility.Everyone : effectiveUserVisibility(server);

    let users;
    switch (visibility) {
      case UserVisibility.Everyone: {
        users = await this.userRepository.getList({ withDeleted: false });
        break;
      }
      case UserVisibility.SharedWith: {
        users = await this.userRepository.getVisibleUsers(auth.user.id);
        break;
      }
      default: {
        const authUser = await this.userRepository.get(auth.user.id, {});
        users = authUser ? [authUser] : [];
      }
    }

    return users.map((user) => (auth.user.isAdmin || user.id === auth.user.id ? mapUser(user) : mapMember(user)));
  }

  /**
   * FL-1748: what is new for this account across its shared spaces, for a badge in a phone's account
   * switcher. Always answered as a locked session (`suppressedContent` is set whether or not this one
   * is unlocked), so unlocking, or opening a Locked item, never moves the number.
   */
  async getUnseenCount(auth: AuthDto): Promise<UnseenCountResponseDto> {
    const count = await this.albumUserRepository.getUnseenCount(auth.user.id, {
      hiddenContent: { ...(auth.suppressedContent ?? emptyHiddenContentFilter(auth.user.id)), includeNsfw: true },
      ...getOthersRulesQueryOptions(auth),
    });
    return { count };
  }

  async getMe(auth: AuthDto): Promise<UserMeResponseDto> {
    const user = await this.userRepository.get(auth.user.id, {});
    if (!user) {
      throw new BadRequestException('User not found');
    }

    // FL-235: the role here, so an app can label the server and show backup only where it may upload
    const link = await this.frameleafAccountRepository.getLinkByUser(user.id);
    const { link: cloudLink, linked } = await readCloudLink({
      configRepository: this.configRepository,
      systemMetadataRepository: this.systemMetadataRepository,
    });
    const serverRole = getServerRole(user.isAdmin, link, linked ? cloudLink?.accountId : undefined);
    const lockedEncryption = await this.lockedEncryption.isOn(user.id);
    // FL-814: a child sees who their guardians are
    const guardianIds = isChildAccount(user) ? await this.userRepository.getGuardianIds(user.id) : [];
    return {
      ...mapUserAdmin({ ...user, guardianIds, lockedEncryption }),
      serverRole,
      canUpload: canUploadWith(auth.apiKey?.permissions),
      // the account as just read: it may have changed since the request was authenticated
      ...(mustChangePassword(user) && passwordChangeRequired(auth) && { passwordChangeRequired: true }),
    };
  }

  getCalendarHeatmap(auth: AuthDto, dto: CalendarHeatmapDto): Promise<CalendarHeatmapResponseDto> {
    // the caller's own Locked media counts only once they have unlocked it
    return getCalendarHeatmap(auth.user.id, dto, { asset: this.assetRepository }, getLockedVisibilityOptions(auth));
  }

  async updateMe(auth: AuthDto, dto: UserUpdateMeDto): Promise<UserAdminResponseDto> {
    const { user } = auth;
    // FL-2100: this route stays open to set the new password, and for nothing else
    const { password, ...profile } = dto;
    if (passwordChangeRequired(auth) && (!password || Object.values(profile).some((value) => value !== undefined))) {
      throw passwordChangeRefusal();
    }

    if (dto.email) {
      const duplicate = await this.userRepository.getByEmail(dto.email, { withDeleted: true });
      if (duplicate && duplicate.id !== user.id) {
        this.logger.warn('Email already in use by another account');
        throw new BadRequestException('Email is not available');
      }
    }

    const update: Updateable<UserTable> = {
      email: dto.email,
      name: dto.name,
      avatarColor: dto.avatarColor,
    };

    if (dto.password) {
      // FL-1767: setting a password here needs no proof of the old one, so it is only for the forced change
      // after an administrator set or reset it (the first sign-in page). Any other change goes through
      // `POST /auth/change-password`, which checks the current password and can sign other devices out.
      const current = await this.userRepository.get(user.id, {});
      if (!current?.shouldChangePassword) {
        throw new BadRequestException(
          'Change your password with your current one (POST /auth/change-password); this endpoint only sets a password you were asked to change',
        );
      }
      const hashedPassword = await this.cryptoRepository.hashBcrypt(dto.password, SALT_ROUNDS);
      update.password = hashedPassword;
      update.shouldChangePassword = false;
    }

    const updatedUser = await this.userRepository.update(user.id, update);

    return mapUserAdmin({ ...updatedUser, lockedEncryption: await this.lockedEncryption.isOn(updatedUser.id) });
  }

  async getMyPreferences(auth: AuthDto): Promise<UserPreferencesResponseDto> {
    const metadata = await this.userRepository.getMetadata(auth.user.id);
    return mapPreferences(getPreferences(metadata), preferencesAudience(auth));
  }

  /**
   * FL-541: how many of your photos and videos a draft of your Locked rules keeps Locked, before it is
   * saved. Like editing the rules, it needs an unlocked session.
   */
  async countLockedRules(auth: AuthDto, dto: LockedRulesDraftDto): Promise<LockedRulesCountResponseDto> {
    if (!auth.session?.hasElevatedPermission) {
      throw new ForbiddenException(LOCKED_RULES_REQUIRE_UNLOCK_MESSAGE);
    }
    if (dto.tagIds.length + dto.personIds.length + dto.petIds.length === 0) {
      return { photos: 0, videos: 0 };
    }
    return this.assetRepository.countLockedRuleMatches({ userId: auth.user.id, ...dto });
  }

  /**
   * FL-67: Locked rules change only from an unlocked session, and the whole read, revision check
   * and write happen under the account's preferences lock, so a save made against a revision that
   * another tab or device has since replaced is refused (409) rather than written over it.
   */
  async updateMyPreferences(auth: AuthDto, dto: UserPreferencesUpdateDto) {
    if (changesLockedRules(dto) && !auth.session?.hasElevatedPermission) {
      throw new ForbiddenException(LOCKED_RULES_REQUIRE_UNLOCK_MESSAGE);
    }

    const { previous, updated } = await this.databaseRepository.withUserPreferencesLock(auth.user.id, async (trx) => {
      const metadata = await this.userRepository.getMetadata(auth.user.id, trx);
      const current = getPreferences(metadata);
      // mergePreferences may write into the object it is given; the history needs the values before.
      const previous = cloneDeep(current);
      const merged = mergePreferences(current, dto, 'user', {
        lockedSession: !auth.session?.hasElevatedPermission,
      });
      await this.userRepository.upsertMetadata(
        auth.user.id,
        { key: UserMetadataKey.Preferences, value: getPreferencesPartial(merged) },
        trx,
      );
      // FL-1986: turned on, the Boards albums that exist and what is in them show in Photos now. Turning it
      // off changes nothing that is already shared.
      // ponytail: one statement inside the save; move it to a job if a very large Boards library makes it slow.
      if (!previous.boards.showInPhotos && merged.boards.showInPhotos) {
        await turnOnBoardsInPhotos(trx, auth.user.id);
      }
      return { previous, updated: merged };
    });
    // FL-218: a full re-sync of every session is only needed when the Locked rules that filter the sync
    // stream changed; other preferences reach devices as an ordinary user metadata upsert.
    if (changesSyncVisibility(previous, updated)) {
      await this.sessionRepository.requestSyncResetForUser(auth.user.id);
      await this.eventRepository.emit('LockedRulesChanged', { userId: auth.user.id });
    }
    await this.recordPreferenceHistory(auth, previous, updated);
    // FL-953: turned on (or rules changed while on), stack now; turned off, automatic stacks (and only those) are removed
    const autoStackRulesChanged =
      previous.autoStack.rawJpeg !== updated.autoStack.rawJpeg ||
      previous.autoStack.rawJpegPrimary !== updated.autoStack.rawJpegPrimary ||
      previous.autoStack.preferSuffixOnTop !== updated.autoStack.preferSuffixOnTop ||
      !isEqual(previous.autoStack.filenameSuffixes, updated.autoStack.filenameSuffixes);
    if (
      previous.autoStack.enabled !== updated.autoStack.enabled ||
      (updated.autoStack.enabled && autoStackRulesChanged)
    ) {
      await this.jobRepository.queue({ name: JobName.AutoStack, data: { userId: auth.user.id } });
    }
    this.websocketRepository.clientSend('on_speech_index_change', auth.user.id);

    return mapPreferences(updated, preferencesAudience(auth));
  }

  /**
   * FL-813: what this account permanently deleted since it asked for deleted items not to be uploaded again.
   * An item deleted while Locked is listed, and counted, only for an unlocked session. FL-1625: with its file
   * name, and when asked what is still in the Trash with its id, so it can be brought back.
   */
  async getUploadSkips(auth: AuthDto, dto: UploadSkipListDto): Promise<UploadSkipListResponseDto> {
    const since = uploadSkipSince(getPreferences(await this.userRepository.getMetadata(auth.user.id)));
    if (!since) {
      return { enabled: false, items: [], total: 0 };
    }
    const { items, total } = await this.assetRepository.getUploadSkipList(auth.user.id, since, {
      limit: dto.limit,
      offset: dto.offset,
      includeLocked: !!getLockedOwnerId(auth),
      ...(dto.includeTrashed && { trashed: getHiddenContentQueryOptions(auth) }),
    });
    return {
      enabled: true,
      items: items.map(({ checksum, deletedAt, wasLocked, originalFileName, assetId }) => ({
        checksum: checksum.toString('hex'),
        deletedAt: deletedAt.toISOString(),
        wasLocked,
        // a deletion doesn't record that a hidden person, pet or tag was in it, so its name stays out of this session
        ...(originalFileName && (assetId || !auth.hiddenContent) && { originalFileName }),
        ...(assetId && { assetId }),
      })),
      total,
    };
  }

  /**
   * FL-813: "Allow again": the next upload of each of these items is accepted. Only items this session can
   * see on the list are allowed, so a session that is not unlocked never changes a Locked one.
   */
  async allowUploadSkips(auth: AuthDto, dto: UploadSkipAllowDto): Promise<UploadSkipAllowResponseDto> {
    const since = uploadSkipSince(getPreferences(await this.userRepository.getMetadata(auth.user.id)));
    if (!since) {
      return { allowed: 0 };
    }
    const checksums = dto.checksums.map((checksum) => Buffer.from(checksum, 'hex'));
    const allowed = await this.assetRepository.allowUploadSkips(auth.user.id, checksums, since, {
      includeLocked: !!getLockedOwnerId(auth),
    });
    return { allowed };
  }

  /** FL-71 (CC-10): the signed-in account's own preference history, newest first. */
  async getMyPreferenceHistory(auth: AuthDto): Promise<UserPreferenceHistoryResponseDto> {
    const rows = await this.userRepository.getPreferenceHistory(auth.user.id);
    return {
      entries: rows.map((row) => ({
        id: row.id,
        createdAt: new Date(row.createdAt).toISOString(),
        deviceLabel: row.deviceLabel,
        changes: row.changes,
        omittedChanges: row.omittedChanges,
      })),
    };
  }

  /**
   * Records a preferences save in the account's own history with the device that saved it. A
   * failure is logged and never undoes the save.
   */
  private async recordPreferenceHistory(
    auth: AuthDto,
    before: FrameleafUserPreferences,
    after: FrameleafUserPreferences,
  ) {
    const changes = describePreferenceChanges(before, after);
    if (changes.length === 0) {
      return;
    }
    try {
      let deviceLabel: string | null = null;
      if (auth.session) {
        const session = (await this.sessionRepository.getByUserId(auth.user.id)).find(
          ({ id }) => id === auth.session?.id,
        );
        deviceLabel = [session?.deviceOS, session?.deviceType].filter(Boolean).join(' · ') || null;
      }
      const kept = changes.slice(0, PREFERENCE_HISTORY_CHANGE_LIMIT);
      const written = await this.userRepository.addPreferenceHistory({
        userId: auth.user.id,
        deviceLabel,
        changes: kept,
        omittedChanges: changes.length - kept.length,
      });
      if (!written) {
        this.logger.warn(
          `Preference history not recorded for user ${auth.user.id}: the fork schema is not writable (database handoff)`,
        );
      }
    } catch (error) {
      this.logger.error(`Unable to record the preferences change in the history: ${error}`);
    }
  }

  /**
   * FL-1743, FL-1871: an id from an album or space member list must not turn into that person's address. Their
   * email goes only to themselves or an administrator.
   */
  async get(auth: AuthDto, id: string): Promise<UserResponseDto> {
    const user = await this.findOrFail(id, { withDeleted: false });
    return auth.user.isAdmin || auth.user.id === user.id ? mapUser(user) : mapMember(user);
  }

  async createProfileImage(
    auth: AuthDto,
    file: Express.Multer.File,
    dto: Partial<CreateProfileImageDto> = {},
  ): Promise<CreateProfileImageResponseDto> {
    const unused = [file.path];
    let oldPath: string;
    let user: Awaited<ReturnType<typeof this.userRepository.update>>;
    try {
      ({ profileImagePath: oldPath } = await this.findOrFail(auth.user.id, { withDeleted: false }));
      const profileImageAssetId = await this.resolveProfileImageSource(auth, dto.assetId);
      // A new crop of the current picture keeps the photo it came from, so a later Lock still replaces it.
      const keepSource = !dto.assetId && (dto.keepSource === true || dto.keepSource === 'true');

      let profileImagePath: string;
      try {
        const config = await this.getConfig({ withCache: true });
        profileImagePath = await generateProfileImage(
          { media: this.mediaRepository, crypto: this.cryptoRepository, storageCore: this.storageCore },
          config,
          auth.user.id,
          file.path,
        );
      } catch (error) {
        throw new BadRequestException('Unable to process profile image', { cause: error });
      }
      unused.push(profileImagePath);

      user = await this.userRepository.update(auth.user.id, {
        profileImagePath,
        ...(!keepSource && { profileImageAssetId }),
        profileChangedAt: new Date(),
      });
    } catch (error) {
      // FileDelete keeps a picture the account names, should the update have gone through despite the error
      await this.jobRepository.queue({ name: JobName.FileDelete, data: { files: unused } });
      throw error;
    }

    const toDelete = [file.path, ...(oldPath ? [oldPath] : [])];
    await this.jobRepository.queue({ name: JobName.FileDelete, data: { files: toDelete } });

    return {
      userId: user.id,
      profileImagePath: user.profileImagePath,
      profileChangedAt: user.profileChangedAt,
    };
  }

  async deleteProfileImage(auth: AuthDto): Promise<void> {
    const user = await this.findOrFail(auth.user.id, { withDeleted: false });
    if (user.profileImagePath === '') {
      throw new BadRequestException("Can't delete a missing profile Image");
    }
    await this.userRepository.update(auth.user.id, {
      profileImagePath: '',
      profileImageAssetId: null,
      profileChangedAt: new Date(),
    });
    await this.jobRepository.queue({ name: JobName.FileDelete, data: { files: [user.profileImagePath] } });
  }

  /**
   * The photo a new profile picture was copied from, when the client names one (FL-53): one of the
   * caller's own photos that is not Locked. Profile pictures are shown to every account on the server,
   * so a partner's or shared photo is refused. It is recorded so the picture can be replaced if that photo
   * becomes Locked later.
   */
  private async resolveProfileImageSource(auth: AuthDto, assetId: string | undefined): Promise<string | null> {
    if (!assetId) {
      return null;
    }

    if (!z.uuid().safeParse(assetId).success) {
      throw new BadRequestException('Invalid profile picture source');
    }

    await this.requireAccess({ auth, permission: Permission.AssetRead, ids: [assetId] });
    const asset = await this.assetRepository.getById(assetId);
    if (!asset) {
      throw new BadRequestException('Invalid profile picture source');
    }
    if (asset.ownerId !== auth.user.id) {
      throw new BadRequestException('Only your own photo can be a profile picture');
    }
    if (isLockedAsset(asset)) {
      throw new BadRequestException('A Locked photo cannot be a profile picture');
    }

    return asset.id;
  }

  async getProfileImage(id: string): Promise<FileDownloadResponse> {
    const user = await this.userRepository.get(id, {});
    if (!user || !user.profileImagePath) {
      this.logger.debug('User or profile image not found');
      throw new NotFoundException();
    }

    // a picture copied from a photo that became Locked is never served; it is being replaced (FL-53)
    if (await this.userRepository.hasLockedProfileImageSource(id)) {
      this.logger.debug('Profile image was copied from a Locked photo');
      throw new NotFoundException();
    }

    return new FileDownloadResponse({
      path: user.profileImagePath,
      contentType: mimeTypes.lookup(user.profileImagePath),
      cacheControl: CacheControl.None,
    });
  }

  async getOnboarding(auth: AuthDto): Promise<OnboardingResponseDto> {
    const metadata = await this.userRepository.getMetadata(auth.user.id);

    const onboardingData = metadata.find(
      (item): item is UserMetadataItem<UserMetadataKey.Onboarding> => item.key === UserMetadataKey.Onboarding,
    )?.value;

    if (!onboardingData) {
      return { isOnboarded: false };
    }

    return {
      isOnboarded: onboardingData.isOnboarded,
    };
  }

  async deleteOnboarding({ user }: AuthDto): Promise<void> {
    await this.userRepository.deleteMetadata(user.id, UserMetadataKey.Onboarding);
  }

  async setOnboarding(auth: AuthDto, onboarding: OnboardingDto): Promise<OnboardingResponseDto> {
    await this.userRepository.upsertMetadata(auth.user.id, {
      key: UserMetadataKey.Onboarding,
      value: {
        isOnboarded: onboarding.isOnboarded,
      },
    });

    return {
      isOnboarded: onboarding.isOnboarded,
    };
  }

  @OnEvent({ name: 'AssetCreate' })
  async onAssetCreate({ asset, file }: ArgOf<'AssetCreate'>) {
    if (file) {
      await this.userRepository.updateUsage(asset.ownerId, file.size);
    }
  }

  @OnJob({ name: JobName.UserSyncUsage, queue: QueueName.BackgroundTask })
  async handleUserSyncUsage(): Promise<JobStatus> {
    await this.syncUsage();
    return JobStatus.Success;
  }

  /**
   * FL-814: a guardian sets their child's password, as an administrator can. Every session the child had is signed
   * out, as after any password change.
   */
  async setChildPassword(auth: AuthDto, id: string, dto: UserChildPasswordDto): Promise<void> {
    const child = await this.userRepository.get(id, {});
    if (!child || !isChildAccount(child) || !(await this.userRepository.isGuardian(auth.user.id, id))) {
      throw new ForbiddenException("Only a child account's guardian can set its password");
    }
    const password = await this.cryptoRepository.hashBcrypt(dto.password, SALT_ROUNDS);
    await this.userRepository.update(id, { password, shouldChangePassword: false, updatedAt: new Date() });
    await this.eventRepository.emit('AuthChangePassword', { userId: id, invalidateSessions: true });
    await this.recordAccountEvent({
      userId: id,
      action: AccountEventAction.PasswordChanged,
      subject: child.name,
      detail: 'guardian',
    });
  }

  /**
   * FL-814: every night, accounts whose access ended (a guest's end date) are signed out everywhere. Nothing of
   * theirs is deleted, and sign-in stays refused until an administrator sets a later date or removes it.
   */
  @OnJob({ name: JobName.UserAccessEnd, queue: QueueName.BackgroundTask })
  async handleUserAccessEnd(): Promise<JobStatus> {
    const users = await this.userRepository.getAccessEnded(new Date());
    for (const user of users) {
      const deletedIds = await this.sessionRepository.invalidateAll({ userId: user.id });
      for (const sessionId of deletedIds) {
        await this.eventRepository.emit('SessionDelete', { sessionId });
      }
      if (deletedIds.length > 0) {
        this.logger.log(`Signed out ${user.id}: their access to this server ended`);
      }
    }
    return JobStatus.Success;
  }

  @OnJob({ name: JobName.UserDeleteCheck, queue: QueueName.BackgroundTask })
  async handleUserDeleteCheck(): Promise<JobStatus> {
    const config = await this.getConfig({ withCache: false });
    const users = await this.userRepository.getDeletedAfter(DateTime.now().minus({ days: config.user.deleteDelay }));
    await this.jobRepository.queueAll(users.map((user) => ({ name: JobName.UserDelete, data: { id: user.id } })));

    // FL-71, FL-55: fork rows of accounts removed while the fork schema was not writable.
    const swept = await this.userRepository.sweepRemovedAccountForkRows();
    if (swept === undefined) {
      this.logger.warn('Removed-account fork rows not swept: the fork schema is not writable (database handoff)');
    } else if (
      swept.preferenceHistory +
        swept.recipientGroups +
        swept.memoryShowLess +
        swept.memoryCurations +
        swept.peopleAndPets +
        swept.workspaceLayouts +
        swept.utilityActivity >
      0
    ) {
      this.logger.log(
        `Swept fork rows of removed accounts: ${swept.preferenceHistory} preference history entries, ${swept.recipientGroups} recipient groups, ${swept.memoryShowLess} memory show-less rules, ${swept.memoryCurations} memory curations, ${swept.peopleAndPets} face correction, merge answer and pet recognition rows, ${swept.workspaceLayouts} Studio workspace layouts, ${swept.utilityActivity} utility activity entries`,
      );
    }
    return JobStatus.Success;
  }

  @OnJob({ name: JobName.UserDelete, queue: QueueName.BackgroundTask })
  async handleUserDelete({ id, force }: JobOf<JobName.UserDelete>) {
    const config = await this.getConfig({ withCache: false });
    const user = await this.userRepository.get(id, { withDeleted: true });
    if (!user) {
      return;
    }

    // FL-71: checked against the account as it is now, since a failed deletion can be retried after
    // the account was restored. A forced removal (UserAdminService.delete) marks it Removing.
    const ready = force
      ? !!user.deletedAt && user.status === UserStatus.Removing
      : this.isReadyForDeletion(user, config.user.deleteDelay);
    if (!ready) {
      this.logger.warn(`Skipped user that was not ready for deletion: id=${id}`);
      return JobStatus.Skipped;
    }

    if (await this.userRepository.hasPendingImportCleanup(user.id)) {
      this.logger.warn(`Deferred user deletion while Studio import cleanup is pending: ${user.id}`);
      return JobStatus.Skipped;
    }

    this.logger.log(`Deleting user: ${user.id}`);

    this.logger.warn(`Removing user from database: ${user.id}`);
    // universal storage: shared files this account's assets were primary for are handed on per batch
    // (and any orphaned null-primary shared files left by a prior interrupted batch are swept too).
    const primaryOriginals = (await this.physicalFileRepository.getOriginalIdsWithPrimaryOwnedBy(user.id)) ?? [];
    const orphanedOriginals = (await this.physicalFileRepository.getOriginalIdsWithoutPrimary?.()) ?? [];
    const handledPrimaryIds = new Set<string>();
    const originals = new Map<string, TrashedOriginal>();
    const queuedAssetIds = new Set<string>();

    const handoverOriginals = async (physicalFileIds: string[]) => {
      const handovers: JobItem[] = [];
      for (const physicalFileId of physicalFileIds) {
        if (handledPrimaryIds.has(physicalFileId)) continue;
        handledPrimaryIds.add(physicalFileId);
        const next = await this.physicalFileRepository.electNextCanonical(physicalFileId);
        if (next) {
          handovers.push({ name: JobName.StorageTemplateMigrationSingle, data: { id: next.assetId } });
        }
      }
      if (handovers.length > 0) {
        await this.jobRepository.queueAll(handovers);
      }
    };

    const queueBatchOriginalDeletes = async (
      batch: {
        id: string;
        originalPath: string;
        originalFileName: string;
        checksum: Buffer;
        sizeInBytes: number;
        reservationTemporaryPath: string | null;
        libraryId: string | null;
        isOffline: boolean;
      }[],
    ) => {
      const originalJobs: JobItem[] = [];
      for (const removed of batch) {
        if (removed.libraryId || removed.isOffline || queuedAssetIds.has(removed.id)) {
          continue;
        }
        queuedAssetIds.add(removed.id);
        const original = {
          checksum: removed.checksum,
          sizeInBytes: removed.sizeInBytes,
          ownerId: user.id,
          assetId: removed.id,
          originalFileName: removed.originalFileName,
        };
        originals.set(removed.originalPath, original);
        originalJobs.push({
          name: JobName.FileDelete,
          data: {
            files: removed.reservationTemporaryPath
              ? [removed.originalPath, removed.reservationTemporaryPath]
              : [removed.originalPath],
            original: { ...original, path: removed.originalPath, checksum: removed.checksum.toString('hex') },
          },
        });
      }
      if (originalJobs.length > 0) {
        await this.jobRepository.queueAll(originalJobs);
      }
    };

    // FL-1036: iPhone companions live under the shared upload folder, which the sweep below never walks, so they
    // are read before their rows cascade away and queued once the assets are gone. ponytail: a purge interrupted
    // between the two leaves them for the upload folder's own sweep, which does not use the file trash.
    const companions = (await this.assetRepository.getCompanionFilesByOwner(user.id)) ?? [];

    const removedAssets =
      (await this.assetRepository.deleteAll(user.id, async (batch, batchPrimaryIds) => {
        await handoverOriginals(batchPrimaryIds);
        await queueBatchOriginalDeletes(batch);
      })) ?? [];
    // Finish any remaining handovers/deletes (covers prior interrupted retries and mocked deleteAll in unit tests).
    await handoverOriginals([...primaryOriginals, ...orphanedOriginals]);
    await queueBatchOriginalDeletes(removedAssets);
    if (companions.length > 0) {
      await this.jobRepository.queueAll(
        companions.map((companion) => ({
          name: JobName.FileDelete,
          data: {
            files: [companion.path],
            // the unedited original goes to the file trash like the original it was edited from
            ...(companion.kind === 'ios-unadjusted' && {
              original: {
                path: companion.path,
                checksum: companion.checksum.toString('hex'),
                sizeInBytes: Number(companion.size),
                ownerId: user.id,
                assetId: companion.assetId,
                originalFileName: companionFileName(companion.assetFileName, companion.kind, companion.path),
              },
            }),
          },
        })),
      );
    }

    await this.albumRepository.deleteAll(user.id);
    await this.albumUserRepository.forgetRecipient(user.id);
    // FL-71 (CC-10), FL-47: the account's own preference history and utility activity go with it. While the fork schema is
    // not writable it stays behind and the next user cleanup sweeps it (handleUserDeleteCheck).
    if (!(await this.userRepository.deletePreferenceHistory(user.id))) {
      this.logger.warn(`Preference history of user ${user.id} kept until the fork schema is writable again`);
    }
    await this.userRepository.delete(user, true);

    // The sweep runs once the account's own rows are gone: its Studio exports, media operation
    // attempts and other rows still name its files until the account row cascades, and would keep
    // them. ponytail: a sweep that fails from here leaves strays for Library Care's integrity check.
    // FL-44 (FN-304): media folders can hold files other accounts still reference — a deduplicated
    // original or derivative, a fork mapping's upstream path, a retained render. Each file goes
    // through the same reference-guarded delete as FileDelete, and only emptied folders are removed.
    const sharedFolders = [
      StorageCore.getLibraryFolder(user),
      StorageCore.getFolderLocation(StorageFolder.Upload, user.id),
      StorageCore.getFolderLocation(StorageFolder.Thumbnails, user.id),
      StorageCore.getFolderLocation(StorageFolder.EncodedVideo, user.id),
      // Exports may hold journal stages, retained imports, Buddy pins and shared derivatives.
      StorageCore.getFolderLocation(StorageFolder.Exports, user.id),
    ];
    for (const folder of sharedFolders) {
      this.logger.warn(`Removing user from filesystem: ${folder}`);
      await this.removeUnreferencedFiles(folder, originals);
    }

    const privateFolders = [StorageCore.getFolderLocation(StorageFolder.Profile, user.id)];
    for (const folder of privateFolders) {
      this.logger.warn(`Removing user from filesystem: ${folder}`);
      await this.storageRepository.unlinkDir(folder, { recursive: true, force: true });
    }

    await this.eventRepository.emit('UserDelete', user);
  }

  /**
   * Deletes every file under `folder` that nothing references any more, then the folders left empty.
   * A file another account still references is kept, and so is the folder holding it.
   */
  private async removeUnreferencedFiles(folder: string, originals: Map<string, TrashedOriginal>) {
    let kept = 0;
    const move = (from: string, to: string) => moveFileWithin(this.storageRepository, from, to);
    for await (const file of this.storageRepository.walkFiles(folder)) {
      const original = originals.get(file);
      const { deleted } = await this.physicalFileRepository.deleteUnreferencedPath(
        file,
        () => this.storageRepository.unlink(file),
        { trash: { move, ...(original && { original }) } },
      );
      if (!deleted) {
        kept++;
      }
    }
    if (kept > 0) {
      this.logger.warn(`Kept ${kept} file(s) in ${folder} that other accounts still reference`);
    }
    try {
      await this.storageRepository.removeEmptyDirs(folder, true);
    } catch (error: any) {
      if (error?.code !== 'ENOENT') {
        throw error;
      }
    }
  }

  private isReadyForDeletion(user: { id: string; deletedAt?: Date | null }, delayUntilDeletion: number): boolean {
    if (!user.deletedAt) {
      return false;
    }

    return DateTime.now().minus({ days: delayUntilDeletion }) > DateTime.fromJSDate(user.deletedAt);
  }

  private findOrFail(id: string, options: UserFindOptions) {
    return findOrFail(() => this.userRepository.get(id, options), 'User');
  }
}
