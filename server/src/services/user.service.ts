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
  UserChildResponseDto,
  UserMeResponseDto,
  UserResponseDto,
  UserSearchDto,
  UserUpdateMeDto,
  mapChildUser,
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
import { noteOwnChange } from 'src/utils/own-changes.js';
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

const MAX_PREFERENCE_HISTORY_CHANGES = CONFIG_HISTORY_LIMITS.changes;
const LOCKED_PREFERENCE_SECTIONS = ['privacy.suppression', 'savedSearches'] as const;

interface RemovedOriginalAsset {
  id: string;
  originalPath: string;
  originalFileName: string;
  checksum: Buffer;
  sizeInBytes: number;
  reservationTemporaryPath: string | null;
  libraryId: string | null;
  isOffline: boolean;
}

const resolvePreferencesAudience = (auth: AuthDto): PreferencesAudience =>
  auth.session?.hasElevatedPermission ? 'self' : 'locked';

const hasAutoStackRulesChanged = (
  before: FrameleafUserPreferences['autoStack'],
  after: FrameleafUserPreferences['autoStack'],
): boolean =>
  before.rawJpeg !== after.rawJpeg ||
  before.rawJpegPrimary !== after.rawJpegPrimary ||
  before.preferSuffixOnTop !== after.preferSuffixOnTop ||
  !isEqual(before.filenameSuffixes, after.filenameSuffixes);

const isAccountPastDeleteDelay = (user: { id: string; deletedAt?: Date | null }, delayDays: number): boolean => {
  if (!user.deletedAt) {
    return false;
  }
  return DateTime.now().minus({ days: delayDays }) > DateTime.fromJSDate(user.deletedAt);
};

export const describePreferenceChanges = (
  before: FrameleafUserPreferences,
  after: FrameleafUserPreferences,
): Array<{ path: string; before: string | null; after: string | null; protected?: boolean }> => {
  const lockedBefore = omit(mapPreferences(before, 'locked'), 'revision', 'look.noteSeen');
  const lockedAfter = omit(mapPreferences(after, 'locked'), 'revision', 'look.noteSeen');

  const diffEntries: Array<{ path: string; before: string | null; after: string | null; protected?: boolean }> =
    describeObjectChanges(lockedBefore, lockedAfter).map((item) => ({
      path: item.path,
      before: item.before,
      after: item.after,
    }));

  for (const section of LOCKED_PREFERENCE_SECTIONS) {
    const visibleUnchanged = isEqual(get(lockedBefore, section), get(lockedAfter, section));
    const underlyingChanged = !isEqual(get(before, section), get(after, section));
    if (visibleUnchanged && underlyingChanged) {
      diffEntries.push({ path: section, before: null, after: null, protected: true });
    }
  }

  return diffEntries;
};

@Injectable()
export class UserService extends BaseService {
  @Inject(LockedEncryptionService)
  private lockedEncryption!: LockedEncryptionService;

  async search(auth: AuthDto, dto: UserSearchDto = {}): Promise<UserResponseDto[]> {
    if (dto.email) {
      const match = await this.userRepository.getByEmail(dto.email);
      return match ? [mapUser(match)] : [];
    }

    const { server } = await this.getConfig({ withCache: false });
    const visibility = auth.user.isAdmin ? UserVisibility.Everyone : effectiveUserVisibility(server);
    const users = await this.loadVisibleUsers(auth.user.id, visibility);

    return users.map((entry) => (auth.user.isAdmin || entry.id === auth.user.id ? mapUser(entry) : mapMember(entry)));
  }

  async getUnseenCount(auth: AuthDto): Promise<UnseenCountResponseDto> {
    const suppressed = auth.suppressedContent ?? emptyHiddenContentFilter(auth.user.id);
    const count = await this.albumUserRepository.getUnseenCount(auth.user.id, {
      hiddenContent: { ...suppressed, includeNsfw: true },
      ...getOthersRulesQueryOptions(auth),
    });
    return { count };
  }

  async getMe(auth: AuthDto): Promise<UserMeResponseDto> {
    const account = await this.userRepository.get(auth.user.id, {});
    if (!account) {
      throw new BadRequestException('User not found');
    }

    const accountLink = await this.frameleafAccountRepository.getLinkByUser(account.id);
    const { link: cloudLink, linked } = await readCloudLink({
      configRepository: this.configRepository,
      systemMetadataRepository: this.systemMetadataRepository,
    });

    const serverRole = getServerRole(account.isAdmin, accountLink, linked ? cloudLink?.accountId : undefined);
    const lockedEncryption = await this.lockedEncryption.isOn(account.id);
    const guardianIds = isChildAccount(account) ? await this.userRepository.getGuardianIds(account.id) : [];

    return {
      ...mapUserAdmin({ ...account, guardianIds, lockedEncryption }),
      serverRole,
      canUpload: canUploadWith(auth.apiKey?.permissions),
      ...(mustChangePassword(account) && passwordChangeRequired(auth) && { passwordChangeRequired: true }),
    };
  }

  getCalendarHeatmap(auth: AuthDto, dto: CalendarHeatmapDto): Promise<CalendarHeatmapResponseDto> {
    return getCalendarHeatmap(auth.user.id, dto, { asset: this.assetRepository }, getLockedVisibilityOptions(auth));
  }

  async updateMe(auth: AuthDto, dto: UserUpdateMeDto): Promise<UserAdminResponseDto> {
    const { password, ...profileUpdates } = dto;
    const hasProfileChanges = Object.values(profileUpdates).some((value) => value !== undefined);

    if (passwordChangeRequired(auth) && (!password || hasProfileChanges)) {
      throw passwordChangeRefusal();
    }

    if (dto.email) {
      const conflict = await this.userRepository.getByEmail(dto.email, { withDeleted: true });
      if (conflict && conflict.id !== auth.user.id) {
        this.logger.warn('Email already in use by another account');
        throw new BadRequestException('Email is not available');
      }
    }

    const patch: Updateable<UserTable> = {
      email: dto.email,
      name: dto.name,
      avatarColor: dto.avatarColor,
    };

    if (dto.password) {
      const current = await this.userRepository.get(auth.user.id, {});
      if (!current?.shouldChangePassword) {
        throw new BadRequestException(
          'Change your password with your current one (POST /auth/change-password); this endpoint only sets a password you were asked to change',
        );
      }
      patch.password = await this.cryptoRepository.hashBcrypt(dto.password, SALT_ROUNDS);
      patch.shouldChangePassword = false;
    }

    const saved = await this.userRepository.update(auth.user.id, patch);
    if (dto.password) {
      await this.eventRepository.emit('AuthChangePassword', {
        userId: auth.user.id,
        currentSessionId: auth.session?.id,
        invalidateSessions: true,
      });
    }
    return mapUserAdmin({ ...saved, lockedEncryption: await this.lockedEncryption.isOn(saved.id) });
  }

  async getMyPreferences(auth: AuthDto): Promise<UserPreferencesResponseDto> {
    const metadata = await this.userRepository.getMetadata(auth.user.id);
    return mapPreferences(getPreferences(metadata), resolvePreferencesAudience(auth));
  }

  async countLockedRules(auth: AuthDto, dto: LockedRulesDraftDto): Promise<LockedRulesCountResponseDto> {
    if (!auth.session?.hasElevatedPermission) {
      throw new ForbiddenException(LOCKED_RULES_REQUIRE_UNLOCK_MESSAGE);
    }

    if (dto.tagIds.length + dto.personIds.length + dto.petIds.length === 0) {
      return { photos: 0, videos: 0 };
    }

    return this.assetRepository.countLockedRuleMatches({ userId: auth.user.id, ...dto });
  }

  async updateMyPreferences(auth: AuthDto, dto: UserPreferencesUpdateDto) {
    if (changesLockedRules(dto) && !auth.session?.hasElevatedPermission) {
      throw new ForbiddenException(LOCKED_RULES_REQUIRE_UNLOCK_MESSAGE);
    }

    const { previous, updated } = await this.databaseRepository.withUserPreferencesLock(auth.user.id, async (trx) => {
      const metadata = await this.userRepository.getMetadata(auth.user.id, trx);
      const current = getPreferences(metadata);
      const snapshot = cloneDeep(current);
      const merged = mergePreferences(current, dto, 'user', {
        lockedSession: !auth.session?.hasElevatedPermission,
      });

      await this.userRepository.upsertMetadata(
        auth.user.id,
        { key: UserMetadataKey.Preferences, value: getPreferencesPartial(merged) },
        trx,
      );

      if (!snapshot.boards.showInPhotos && merged.boards.showInPhotos) {
        await turnOnBoardsInPhotos(trx, auth.user.id);
      }

      return { previous: snapshot, updated: merged };
    });

    if (!previous.boards.showInPhotos && updated.boards.showInPhotos) {
      // the one preference that moves photos; `OwnChangeInterceptor` takes the others for changing nothing
      noteOwnChange(auth.user.id);
    }

    if (changesSyncVisibility(previous, updated)) {
      await this.sessionRepository.requestSyncResetForUser(auth.user.id);
      await this.eventRepository.emit('LockedRulesChanged', { userId: auth.user.id });
    }

    await this.savePreferenceHistoryEntry(auth, previous, updated);

    const shouldQueueAutoStack =
      previous.autoStack.enabled !== updated.autoStack.enabled ||
      (updated.autoStack.enabled && hasAutoStackRulesChanged(previous.autoStack, updated.autoStack));
    if (shouldQueueAutoStack) {
      await this.jobRepository.queue({ name: JobName.AutoStack, data: { userId: auth.user.id } });
    }

    this.websocketRepository.clientSend('on_speech_index_change', auth.user.id);
    return mapPreferences(updated, resolvePreferencesAudience(auth));
  }

  async getUploadSkips(auth: AuthDto, dto: UploadSkipListDto): Promise<UploadSkipListResponseDto> {
    const metadata = await this.userRepository.getMetadata(auth.user.id);
    const since = uploadSkipSince(getPreferences(metadata));
    if (!since) {
      return { enabled: false, items: [], total: 0 };
    }

    const { items, total } = await this.assetRepository.getUploadSkipList(auth.user.id, since, {
      limit: dto.limit,
      offset: dto.offset,
      includeLocked: Boolean(getLockedOwnerId(auth)),
      ...(dto.includeTrashed && { trashed: getHiddenContentQueryOptions(auth) }),
    });

    return {
      enabled: true,
      items: items.map(({ checksum, deletedAt, wasLocked, originalFileName, assetId }) => ({
        checksum: checksum.toString('hex'),
        deletedAt: deletedAt.toISOString(),
        wasLocked,
        ...(originalFileName && (assetId || !auth.hiddenContent) && { originalFileName }),
        ...(assetId && { assetId }),
      })),
      total,
    };
  }

  async allowUploadSkips(auth: AuthDto, dto: UploadSkipAllowDto): Promise<UploadSkipAllowResponseDto> {
    const metadata = await this.userRepository.getMetadata(auth.user.id);
    const since = uploadSkipSince(getPreferences(metadata));
    if (!since) {
      return { allowed: 0 };
    }

    const checksumBuffers = dto.checksums.map((hex) => Buffer.from(hex, 'hex'));
    const allowed = await this.assetRepository.allowUploadSkips(auth.user.id, checksumBuffers, since, {
      includeLocked: Boolean(getLockedOwnerId(auth)),
    });
    return { allowed };
  }

  async getMyPreferenceHistory(auth: AuthDto): Promise<UserPreferenceHistoryResponseDto> {
    const entries = await this.userRepository.getPreferenceHistory(auth.user.id);
    return {
      entries: entries.map((entry) => ({
        id: entry.id,
        createdAt: new Date(entry.createdAt).toISOString(),
        deviceLabel: entry.deviceLabel,
        changes: entry.changes,
        omittedChanges: entry.omittedChanges,
      })),
    };
  }

  async get(auth: AuthDto, id: string): Promise<UserResponseDto> {
    if (!auth.user.isAdmin && auth.user.id !== id) {
      const { server } = await this.getConfig({ withCache: false });
      const visibility = effectiveUserVisibility(server);
      if (visibility === UserVisibility.Nobody) {
        throw new BadRequestException('User not found');
      }
      if (visibility === UserVisibility.SharedWith) {
        const visible = await this.userRepository.getVisibleUsers(auth.user.id);
        const match = visible.find((entry) => entry.id === id);
        if (!match) {
          throw new BadRequestException('User not found');
        }
        return mapMember(match);
      }
    }
    const target = await this.loadUserOrFail(id, { withDeleted: false });
    return auth.user.isAdmin || auth.user.id === target.id ? mapUser(target) : mapMember(target);
  }

  async createProfileImage(
    auth: AuthDto,
    file: Express.Multer.File,
    dto: Partial<CreateProfileImageDto> = {},
  ): Promise<CreateProfileImageResponseDto> {
    const cleanupOnFailure = [file.path];
    let previousImagePath: string;
    let updated: Awaited<ReturnType<typeof this.userRepository.update>>;

    try {
      const existing = await this.loadUserOrFail(auth.user.id, { withDeleted: false });
      previousImagePath = existing.profileImagePath;

      const sourceAssetId = await this.validateProfileImageSource(auth, dto.assetId);
      const preserveSource = !dto.assetId && (dto.keepSource === true || dto.keepSource === 'true');

      let generatedPath: string;
      try {
        const config = await this.getConfig({ withCache: true });
        generatedPath = await generateProfileImage(
          { media: this.mediaRepository, crypto: this.cryptoRepository, storageCore: this.storageCore },
          config,
          auth.user.id,
          file.path,
        );
      } catch (error) {
        throw new BadRequestException('Unable to process profile image', { cause: error });
      }
      cleanupOnFailure.push(generatedPath);

      updated = await this.userRepository.update(auth.user.id, {
        profileImagePath: generatedPath,
        ...(!preserveSource && { profileImageAssetId: sourceAssetId }),
        profileChangedAt: new Date(),
      });
    } catch (error) {
      await this.jobRepository.queue({ name: JobName.FileDelete, data: { files: cleanupOnFailure } });
      throw error;
    }

    const obsoleteFiles = previousImagePath ? [file.path, previousImagePath] : [file.path];
    await this.jobRepository.queue({ name: JobName.FileDelete, data: { files: obsoleteFiles } });

    return {
      userId: updated.id,
      profileImagePath: updated.profileImagePath,
      profileChangedAt: updated.profileChangedAt,
    };
  }

  async deleteProfileImage(auth: AuthDto): Promise<void> {
    const account = await this.loadUserOrFail(auth.user.id, { withDeleted: false });
    if (account.profileImagePath === '') {
      throw new BadRequestException("Can't delete a missing profile Image");
    }

    await this.userRepository.update(auth.user.id, {
      profileImagePath: '',
      profileImageAssetId: null,
      profileChangedAt: new Date(),
    });
    await this.jobRepository.queue({ name: JobName.FileDelete, data: { files: [account.profileImagePath] } });
  }

  async getProfileImage(id: string): Promise<FileDownloadResponse> {
    const account = await this.userRepository.get(id, {});
    if (!account || !account.profileImagePath) {
      this.logger.debug('User or profile image not found');
      throw new NotFoundException();
    }

    if (await this.userRepository.hasLockedProfileImageSource(id)) {
      this.logger.debug('Profile image was copied from a Locked photo');
      throw new NotFoundException();
    }

    return new FileDownloadResponse({
      path: account.profileImagePath,
      contentType: mimeTypes.lookup(account.profileImagePath),
      cacheControl: CacheControl.None,
    });
  }

  async getOnboarding(auth: AuthDto): Promise<OnboardingResponseDto> {
    const metadata = await this.userRepository.getMetadata(auth.user.id);
    const entry = metadata.find(
      (item): item is UserMetadataItem<UserMetadataKey.Onboarding> => item.key === UserMetadataKey.Onboarding,
    );

    return { isOnboarded: entry?.value.isOnboarded ?? false };
  }

  async deleteOnboarding({ user }: AuthDto): Promise<void> {
    await this.userRepository.deleteMetadata(user.id, UserMetadataKey.Onboarding);
  }

  async setOnboarding(auth: AuthDto, onboarding: OnboardingDto): Promise<OnboardingResponseDto> {
    await this.userRepository.upsertMetadata(auth.user.id, {
      key: UserMetadataKey.Onboarding,
      value: { isOnboarded: onboarding.isOnboarded },
    });

    return { isOnboarded: onboarding.isOnboarded };
  }

  @OnEvent({ name: 'AssetCreate' })
  async onAssetCreate({ asset, file }: ArgOf<'AssetCreate'>): Promise<void> {
    if (file) {
      await this.userRepository.updateUsage(asset.ownerId, file.size);
    }
  }

  @OnJob({ name: JobName.UserSyncUsage, queue: QueueName.BackgroundTask })
  async handleUserSyncUsage(): Promise<JobStatus> {
    await this.syncUsage();
    return JobStatus.Success;
  }

  async getMyChildren(auth: AuthDto): Promise<UserChildResponseDto[]> {
    const children = await this.userRepository.getChildrenOfGuardian(auth.user.id);
    return children.map((child) => mapChildUser(child));
  }

  async getChildPreferences(auth: AuthDto, id: string): Promise<UserPreferencesResponseDto> {
    await this.requireGuardianOfChild(auth, id, "Only a child account's guardian can view its settings");
    const metadata = await this.userRepository.getMetadata(id);
    return mapPreferences(getPreferences(metadata), 'admin');
  }

  async updateChildPreferences(
    auth: AuthDto,
    id: string,
    dto: UserPreferencesUpdateDto,
  ): Promise<UserPreferencesResponseDto> {
    await this.requireGuardianOfChild(auth, id, "Only a child account's guardian can change its settings");
    let priorPreferences: FrameleafUserPreferences | undefined;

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

  async setChildPassword(auth: AuthDto, id: string, dto: UserChildPasswordDto): Promise<void> {
    const child = await this.requireGuardianOfChild(auth, id, "Only a child account's guardian can set its password");

    const passwordHash = await this.cryptoRepository.hashBcrypt(dto.password, SALT_ROUNDS);
    await this.userRepository.update(id, {
      password: passwordHash,
      shouldChangePassword: false,
      updatedAt: new Date(),
    });
    await this.eventRepository.emit('AuthChangePassword', { userId: id, invalidateSessions: true });
    await this.recordAccountEvent({
      userId: id,
      action: AccountEventAction.PasswordChanged,
      subject: child.name,
      detail: 'guardian',
    });
  }

  private async requireGuardianOfChild(auth: AuthDto, id: string, message: string) {
    const child = await this.userRepository.get(id, {});
    if (!child || !isChildAccount(child) || !(await this.userRepository.isGuardian(auth.user.id, id))) {
      throw new ForbiddenException(message);
    }
    return child;
  }

  @OnJob({ name: JobName.UserAccessEnd, queue: QueueName.BackgroundTask })
  async handleUserAccessEnd(): Promise<JobStatus> {
    const expiredAccounts = await this.userRepository.getAccessEnded(new Date());
    for (const account of expiredAccounts) {
      const revokedIds = await this.sessionRepository.invalidateAll({ userId: account.id });
      for (const sessionId of revokedIds) {
        await this.eventRepository.emit('SessionDelete', { sessionId });
      }
      if (revokedIds.length > 0) {
        this.logger.log(`Signed out ${account.id}: their access to this server ended`);
      }
    }
    return JobStatus.Success;
  }

  @OnJob({ name: JobName.UserDeleteCheck, queue: QueueName.BackgroundTask })
  async handleUserDeleteCheck(): Promise<JobStatus> {
    const config = await this.getConfig({ withCache: false });
    const dueAccounts = await this.userRepository.getDeletedAfter(
      DateTime.now().minus({ days: config.user.deleteDelay }),
    );
    await this.jobRepository.queueAll(
      dueAccounts.map((account) => ({ name: JobName.UserDelete, data: { id: account.id } })),
    );

    await this.sweepOrphanedForkData();
    return JobStatus.Success;
  }

  @OnJob({ name: JobName.UserDelete, queue: QueueName.BackgroundTask })
  async handleUserDelete({ id, force }: JobOf<JobName.UserDelete>) {
    const config = await this.getConfig({ withCache: false });
    const account = await this.userRepository.get(id, { withDeleted: true });
    if (!account) {
      return;
    }

    const canDelete = force
      ? Boolean(account.deletedAt) && account.status === UserStatus.Removing
      : isAccountPastDeleteDelay(account, config.user.deleteDelay);
    if (!canDelete) {
      this.logger.warn(`Skipped user that was not ready for deletion: id=${id}`);
      return JobStatus.Skipped;
    }

    if (await this.userRepository.hasPendingImportCleanup(account.id)) {
      this.logger.warn(`Deferred user deletion while Studio import cleanup is pending: ${account.id}`);
      return JobStatus.Skipped;
    }

    this.logger.log(`Deleting user: ${account.id}`);
    this.logger.warn(`Removing user from database: ${account.id}`);

    const originals = await this.purgeUserDatabaseRecords(account);
    await this.purgeUserStorageFolders(account, originals);
    await this.eventRepository.emit('UserDelete', account);
  }

  private async loadVisibleUsers(userId: string, visibility: UserVisibility) {
    if (visibility === UserVisibility.Everyone) {
      return this.userRepository.getList({ withDeleted: false });
    }
    if (visibility === UserVisibility.SharedWith) {
      return this.userRepository.getVisibleUsers(userId);
    }
    const self = await this.userRepository.get(userId, {});
    return self ? [self] : [];
  }

  private async savePreferenceHistoryEntry(
    auth: AuthDto,
    before: FrameleafUserPreferences,
    after: FrameleafUserPreferences,
  ): Promise<void> {
    const changes = describePreferenceChanges(before, after);
    if (changes.length === 0) {
      return;
    }

    try {
      let deviceLabel: string | null = null;
      if (auth.session) {
        const sessions = await this.sessionRepository.getByUserId(auth.user.id);
        const active = sessions.find((entry) => entry.id === auth.session?.id);
        deviceLabel = [active?.deviceOS, active?.deviceType].filter(Boolean).join(' · ') || null;
      }

      const capped = changes.slice(0, MAX_PREFERENCE_HISTORY_CHANGES);
      const written = await this.userRepository.addPreferenceHistory({
        userId: auth.user.id,
        deviceLabel,
        changes: capped,
        omittedChanges: changes.length - capped.length,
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

  private async validateProfileImageSource(auth: AuthDto, assetId: string | undefined): Promise<string | null> {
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

  private async sweepOrphanedForkData(): Promise<void> {
    const swept = await this.userRepository.sweepRemovedAccountForkRows();
    if (swept === undefined) {
      this.logger.warn('Removed-account fork rows not swept: the fork schema is not writable (database handoff)');
      return;
    }

    const totalSwept =
      swept.preferenceHistory +
      swept.recipientGroups +
      swept.memoryShowLess +
      swept.memoryCurations +
      swept.peopleAndPets +
      swept.workspaceLayouts +
      swept.utilityActivity;

    if (totalSwept > 0) {
      this.logger.log(
        `Swept fork rows of removed accounts: ${swept.preferenceHistory} preference history entries, ${swept.recipientGroups} recipient groups, ${swept.memoryShowLess} memory show-less rules, ${swept.memoryCurations} memory curations, ${swept.peopleAndPets} face correction, merge answer and pet recognition rows, ${swept.workspaceLayouts} Studio workspace layouts, ${swept.utilityActivity} utility activity entries`,
      );
    }
  }

  private async purgeUserDatabaseRecords(
    account: NonNullable<Awaited<ReturnType<typeof this.userRepository.get>>>,
  ): Promise<Map<string, TrashedOriginal>> {
    const primaryOriginals = (await this.physicalFileRepository.getOriginalIdsWithPrimaryOwnedBy(account.id)) ?? [];
    const orphanedOriginals = (await this.physicalFileRepository.getOriginalIdsWithoutPrimary?.()) ?? [];

    const processedPrimaryIds = new Set<string>();
    const originalsByPath = new Map<string, TrashedOriginal>();
    const queuedAssetIds = new Set<string>();

    const electReplacements = async (physicalFileIds: string[]) => {
      const migrationJobs: JobItem[] = [];
      for (const fileId of physicalFileIds) {
        if (processedPrimaryIds.has(fileId)) {
          continue;
        }
        processedPrimaryIds.add(fileId);
        const successor = await this.physicalFileRepository.electNextCanonical(fileId);
        if (successor) {
          migrationJobs.push({ name: JobName.StorageTemplateMigrationSingle, data: { id: successor.assetId } });
        }
      }
      if (migrationJobs.length > 0) {
        await this.jobRepository.queueAll(migrationJobs);
      }
    };

    const enqueueOriginalDeletions = async (batch: RemovedOriginalAsset[]) => {
      const deleteJobs: JobItem[] = [];
      for (const item of batch) {
        if (item.libraryId || item.isOffline || queuedAssetIds.has(item.id)) {
          continue;
        }
        queuedAssetIds.add(item.id);
        const trashed: TrashedOriginal = {
          checksum: item.checksum,
          sizeInBytes: item.sizeInBytes,
          ownerId: account.id,
          assetId: item.id,
          originalFileName: item.originalFileName,
        };
        originalsByPath.set(item.originalPath, trashed);
        deleteJobs.push({
          name: JobName.FileDelete,
          data: {
            files: item.reservationTemporaryPath
              ? [item.originalPath, item.reservationTemporaryPath]
              : [item.originalPath],
            original: {
              path: item.originalPath,
              checksum: item.checksum.toString('hex'),
              sizeInBytes: item.sizeInBytes,
              ownerId: account.id,
              assetId: item.id,
              originalFileName: item.originalFileName,
            },
          },
        });
      }
      if (deleteJobs.length > 0) {
        await this.jobRepository.queueAll(deleteJobs);
      }
    };

    const companions = (await this.assetRepository.getCompanionFilesByOwner(account.id)) ?? [];

    const removedAssets =
      (await this.assetRepository.deleteAll(account.id, async (batch, batchPrimaryIds) => {
        await electReplacements(batchPrimaryIds);
        await enqueueOriginalDeletions(batch);
      })) ?? [];

    await electReplacements([...primaryOriginals, ...orphanedOriginals]);
    await enqueueOriginalDeletions(removedAssets);

    if (companions.length > 0) {
      await this.jobRepository.queueAll(
        companions.map((companion) => ({
          name: JobName.FileDelete,
          data: {
            files: [companion.path],
            ...(companion.kind === 'ios-unadjusted' && {
              original: {
                path: companion.path,
                checksum: companion.checksum.toString('hex'),
                sizeInBytes: Number(companion.size),
                ownerId: account.id,
                assetId: companion.assetId,
                originalFileName: companionFileName(companion.assetFileName, companion.kind, companion.path),
              },
            }),
          },
        })),
      );
    }

    await this.albumRepository.deleteAll(account.id);
    await this.albumUserRepository.forgetRecipient(account.id);

    if (!(await this.userRepository.deletePreferenceHistory(account.id))) {
      this.logger.warn(`Preference history of user ${account.id} kept until the fork schema is writable again`);
    }

    await this.userRepository.delete(account, true);
    return originalsByPath;
  }

  private async purgeUserStorageFolders(
    account: NonNullable<Awaited<ReturnType<typeof this.userRepository.get>>>,
    originalsByPath: Map<string, TrashedOriginal>,
  ): Promise<void> {
    const sharedDirectories = [
      StorageCore.getLibraryFolder(account),
      StorageCore.getFolderLocation(StorageFolder.Upload, account.id),
      StorageCore.getFolderLocation(StorageFolder.Thumbnails, account.id),
      StorageCore.getFolderLocation(StorageFolder.EncodedVideo, account.id),
      StorageCore.getFolderLocation(StorageFolder.Exports, account.id),
    ];

    for (const directory of sharedDirectories) {
      this.logger.warn(`Removing user from filesystem: ${directory}`);
      await this.deleteUnreferencedDirectoryFiles(directory, originalsByPath);
    }

    const privateDirectories = [StorageCore.getFolderLocation(StorageFolder.Profile, account.id)];
    for (const directory of privateDirectories) {
      this.logger.warn(`Removing user from filesystem: ${directory}`);
      await this.storageRepository.unlinkDir(directory, { recursive: true, force: true });
    }
  }

  private async deleteUnreferencedDirectoryFiles(
    directory: string,
    originalsByPath: Map<string, TrashedOriginal>,
  ): Promise<void> {
    let retainedCount = 0;
    const moveToTrash = (from: string, to: string) => moveFileWithin(this.storageRepository, from, to);

    for await (const filePath of this.storageRepository.walkFiles(directory)) {
      const original = originalsByPath.get(filePath);
      const { deleted } = await this.physicalFileRepository.deleteUnreferencedPath(
        filePath,
        () => this.storageRepository.unlink(filePath),
        { trash: { move: moveToTrash, ...(original && { original }) } },
      );
      if (!deleted) {
        retainedCount += 1;
      }
    }

    if (retainedCount > 0) {
      this.logger.warn(`Kept ${retainedCount} file(s) in ${directory} that other accounts still reference`);
    }

    try {
      await this.storageRepository.removeEmptyDirs(directory, true);
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw error;
      }
    }
  }

  private loadUserOrFail(id: string, options: UserFindOptions) {
    return findOrFail(() => this.userRepository.get(id, options), 'User');
  }
}
