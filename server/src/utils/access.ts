import { BadRequestException, ForbiddenException, NotFoundException, UnauthorizedException } from '@nestjs/common';
import type { HiddenContentFilter } from 'src/utils/hidden-content.js';
import { AuthSharedLink } from 'src/database.js';
import { AuthDto } from 'src/dtos/auth.dto.js';
import { AlbumUserRole, Permission } from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { getLockedOwnerId } from 'src/utils/locked.js';

export type GrantedRequest = {
  requested: Permission[];
  current: Permission[];
};

export type AccessRequest = {
  auth: AuthDto;
  permission: Permission;
  ids: Set<string> | string[];
  /**
   * Bypass hidden-content / NSFW privacy filtering when evaluating access.
   * Intended strictly for endpoints that directly manage filtered content.
   */
  ignorePrivacy?: boolean;
};

type PrivacyFilter = boolean | HiddenContentFilter | undefined;

type SharedLinkQuery = {
  sharedLink: AuthSharedLink;
  privacyFilter?: boolean | HiddenContentFilter;
  permission: Permission;
  ids: Set<string>;
};

type UserAccessQuery = {
  auth: AuthDto;
  permission: Permission;
  ids: Set<string>;
};

export const SHARED_LINK_FULL_MESSAGE = 'This link can’t take any more photos';

export const UPLOADS_PAUSED_MESSAGE = 'New uploads are paused for this account';

export const isGranted = ({ requested, current }: GrantedRequest): boolean => {
  if (current.includes(Permission.All)) {
    return true;
  }
  const held = new Set(current);
  return held.isSupersetOf(new Set(requested));
};

export const requireUploadAccess = (auth: AuthDto | null): AuthDto => {
  if (!auth || (auth.sharedLink && !auth.sharedLink.allowUpload)) {
    throw new UnauthorizedException();
  }
  return auth;
};

export const requireUploadsNotPaused = (auth: AuthDto): void => {
  if (auth.user.uploadsPaused) {
    throw new ForbiddenException(UPLOADS_PAUSED_MESSAGE);
  }
};

export const requireAccess = async (access: AccessRepository, request: AccessRequest): Promise<void> => {
  const permitted = await checkAccess(access, request);
  const requested = new Set(request.ids);
  if (requested.size !== permitted.size || !requested.isSupersetOf(permitted)) {
    throw new BadRequestException(`Not found or no ${request.permission} access`);
  }
};

export const requireEntityAccess = async (
  access: AccessRepository,
  request: AccessRequest,
  entity: string,
): Promise<void> => {
  const permitted = await checkAccess(access, request);
  const requested = new Set(request.ids);
  if (requested.size !== permitted.size || !requested.isSupersetOf(permitted)) {
    throw new NotFoundException(`${entity} not found`);
  }
};

export const requireElevatedPermission = (auth: AuthDto): void => {
  if (!auth.session?.hasElevatedPermission) {
    throw new UnauthorizedException('Elevated permission is required');
  }
};

export const checkAccess = async (
  access: AccessRepository,
  { ids, auth, permission, ignorePrivacy }: AccessRequest,
): Promise<Set<string>> => {
  const targetIds = Array.isArray(ids) ? new Set(ids) : ids;
  if (targetIds.size === 0) {
    return new Set<string>();
  }

  const scopedAuth = ignorePrivacy ? { ...auth, hiddenContent: undefined, hideNsfwAssets: undefined } : auth;

  if (scopedAuth.sharedLink) {
    return evaluateSharedLinkAccess(access, {
      sharedLink: scopedAuth.sharedLink,
      privacyFilter: resolvePrivacyFilter(scopedAuth),
      permission,
      ids: targetIds,
    });
  }

  return evaluateUserAccess(access, { auth: scopedAuth, permission, ids: targetIds });
};

const resolvePrivacyFilter = (auth: AuthDto): PrivacyFilter => auth.hiddenContent ?? auth.hideNsfwAssets;

const matchSelfId = (userId: string, ids: Set<string>): Set<string> =>
  ids.has(userId) ? new Set([userId]) : new Set<string>();

const queryOwnedAssets = (
  access: AccessRepository,
  auth: AuthDto,
  ids: Set<string>,
  elevated: boolean | undefined,
): Promise<Set<string>> => {
  const privacy = resolvePrivacyFilter(auth);
  return privacy
    ? access.asset.checkOwnerAccess(auth.user.id, ids, elevated, privacy)
    : access.asset.checkOwnerAccess(auth.user.id, ids, elevated);
};

const queryOwnedAssetFiles = (access: AccessRepository, auth: AuthDto, ids: Set<string>): Promise<Set<string>> => {
  const privacy = resolvePrivacyFilter(auth);
  const elevated = auth.session?.hasElevatedPermission;
  return privacy
    ? access.assetFile.checkOwnerAccess(auth.user.id, ids, elevated, privacy)
    : access.assetFile.checkOwnerAccess(auth.user.id, ids, elevated);
};

const queryAlbumAssets = (access: AccessRepository, auth: AuthDto, ids: Set<string>): Promise<Set<string>> => {
  const privacy = resolvePrivacyFilter(auth);
  const elevated = Boolean(auth.session?.hasElevatedPermission);
  if (elevated) {
    return access.asset.checkAlbumAccess(auth.user.id, ids, privacy, true);
  }
  return privacy
    ? access.asset.checkAlbumAccess(auth.user.id, ids, privacy)
    : access.asset.checkAlbumAccess(auth.user.id, ids);
};

const queryItemShareAssets = (access: AccessRepository, auth: AuthDto, ids: Set<string>): Promise<Set<string>> => {
  const privacy = resolvePrivacyFilter(auth);
  return privacy
    ? access.asset.checkItemShareAccess(auth.user.id, ids, privacy)
    : access.asset.checkItemShareAccess(auth.user.id, ids);
};

const queryReadableAssets = async (access: AccessRepository, auth: AuthDto, ids: Set<string>): Promise<Set<string>> => {
  const owned = await queryOwnedAssets(access, auth, ids, auth.session?.hasElevatedPermission);
  if (auth.desktopOfflineGrant) {
    return owned;
  }
  const viaAlbum = await queryAlbumAssets(access, auth, ids.difference(owned));
  const viaDirectShare = await queryItemShareAssets(access, auth, ids.difference(owned).difference(viaAlbum));
  return owned.union(viaAlbum).union(viaDirectShare);
};

const querySharedAlbumAccess = async (
  access: AccessRepository,
  userId: string,
  ids: Set<string>,
  role: AlbumUserRole,
): Promise<Set<string>> => {
  const owned = await access.album.checkOwnerAccess(userId, ids);
  const shared = await access.album.checkSharedAlbumAccess(userId, ids.difference(owned), role);
  return owned.union(shared);
};

const queryOwnedPeople = (access: AccessRepository, auth: AuthDto, ids: Set<string>): Promise<Set<string>> => {
  const privacy = resolvePrivacyFilter(auth);
  return privacy
    ? access.person.checkOwnerAccess(auth.user.id, ids, privacy)
    : access.person.checkOwnerAccess(auth.user.id, ids);
};

const queryOwnedFaces = (access: AccessRepository, auth: AuthDto, ids: Set<string>): Promise<Set<string>> =>
  access.person.checkFaceOwnerAccess(
    auth.user.id,
    ids,
    resolvePrivacyFilter(auth),
    Boolean(auth.session?.hasElevatedPermission),
  );

const queryOwnedActivities = (access: AccessRepository, auth: AuthDto, ids: Set<string>): Promise<Set<string>> => {
  const privacy = resolvePrivacyFilter(auth);
  return privacy
    ? access.activity.checkOwnerAccess(auth.user.id, ids, privacy)
    : access.activity.checkOwnerAccess(auth.user.id, ids);
};

const queryAlbumOwnerActivities = (access: AccessRepository, auth: AuthDto, ids: Set<string>): Promise<Set<string>> => {
  const privacy = resolvePrivacyFilter(auth);
  return privacy
    ? access.activity.checkAlbumOwnerAccess(auth.user.id, ids, privacy)
    : access.activity.checkAlbumOwnerAccess(auth.user.id, ids);
};

const queryOwnedDuplicates = (access: AccessRepository, auth: AuthDto, ids: Set<string>): Promise<Set<string>> => {
  const privacy = resolvePrivacyFilter(auth);
  return privacy
    ? access.duplicate.checkOwnerAccess(auth.user.id, ids, privacy)
    : access.duplicate.checkOwnerAccess(auth.user.id, ids);
};

const queryOwnedMemories = (access: AccessRepository, auth: AuthDto, ids: Set<string>): Promise<Set<string>> =>
  access.memory.checkOwnerAccess(auth.user.id, ids, resolvePrivacyFilter(auth), getLockedOwnerId(auth));

const queryOwnedStacks = (access: AccessRepository, auth: AuthDto, ids: Set<string>): Promise<Set<string>> => {
  const privacy = resolvePrivacyFilter(auth);
  return privacy
    ? access.stack.checkOwnerAccess(auth.user.id, ids, privacy)
    : access.stack.checkOwnerAccess(auth.user.id, ids);
};

const querySharedLinkAssets = (
  access: AccessRepository,
  sharedLinkId: string,
  ids: Set<string>,
  privacyFilter?: boolean | HiddenContentFilter,
): Promise<Set<string>> =>
  privacyFilter
    ? access.asset.checkSharedLinkAccess(sharedLinkId, ids, privacyFilter)
    : access.asset.checkSharedLinkAccess(sharedLinkId, ids);

const evaluateSharedLinkAccess = async (access: AccessRepository, query: SharedLinkQuery): Promise<Set<string>> => {
  const { sharedLink, privacyFilter, permission, ids } = query;

  if (sharedLink.uploadOnly && permission !== Permission.AssetUpload && permission !== Permission.AlbumAssetCreate) {
    return new Set();
  }

  switch (permission) {
    case Permission.AssetRead:
    case Permission.AssetView: {
      return querySharedLinkAssets(access, sharedLink.id, ids, privacyFilter);
    }

    case Permission.AssetDownload: {
      return sharedLink.allowDownload ? querySharedLinkAssets(access, sharedLink.id, ids, privacyFilter) : new Set();
    }

    case Permission.AssetUpload: {
      return sharedLink.allowUpload ? ids : new Set();
    }

    case Permission.AlbumRead: {
      return access.album.checkSharedLinkAccess(sharedLink.id, ids);
    }

    case Permission.AlbumDownload: {
      return sharedLink.allowDownload ? access.album.checkSharedLinkAccess(sharedLink.id, ids) : new Set();
    }

    case Permission.AlbumAssetCreate: {
      return sharedLink.allowUpload ? access.album.checkSharedLinkAccess(sharedLink.id, ids) : new Set();
    }

    default: {
      return new Set<string>();
    }
  }
};

const evaluateUserAccess = async (access: AccessRepository, query: UserAccessQuery): Promise<Set<string>> => {
  const { auth, permission, ids } = query;
  const userId = auth.user.id;

  switch (permission) {
    case Permission.ActivityCreate: {
      return access.activity.checkCreateAccess(userId, ids);
    }

    case Permission.ActivityUpdate: {
      return queryOwnedActivities(access, auth, ids);
    }

    case Permission.ActivityDelete: {
      const ownActivities = await queryOwnedActivities(access, auth, ids);
      const albumOwned = await queryAlbumOwnerActivities(access, auth, ids.difference(ownActivities));
      return ownActivities.union(albumOwned);
    }

    case Permission.AssetRead:
    case Permission.AssetView:
    case Permission.AssetDownload: {
      return queryReadableAssets(access, auth, ids);
    }

    case Permission.AssetShare: {
      const owned = await queryOwnedAssets(access, auth, ids, Boolean(auth.session?.hasElevatedPermission));
      const printBacks = await access.asset.checkPrintBacks(owned);
      return owned.difference(printBacks);
    }

    case Permission.AssetUpdate:
    case Permission.AssetDelete:
    case Permission.AssetCopy:
    case Permission.AssetEditGet:
    case Permission.AssetEditCreate:
    case Permission.AssetEditDelete: {
      return queryOwnedAssets(access, auth, ids, auth.session?.hasElevatedPermission);
    }

    case Permission.AssetFileDownload:
    case Permission.AssetFileRead:
    case Permission.AssetFileDelete: {
      return queryOwnedAssetFiles(access, auth, ids);
    }

    case Permission.AlbumRead:
    case Permission.AlbumDownload: {
      return auth.desktopOfflineGrant
        ? access.album.checkUnlockedOwnerAccess(userId, ids)
        : querySharedAlbumAccess(access, userId, ids, AlbumUserRole.Viewer);
    }

    case Permission.AlbumAssetCreate:
    case Permission.AlbumUpdate:
    case Permission.AlbumAssetDelete: {
      return querySharedAlbumAccess(access, userId, ids, AlbumUserRole.Editor);
    }

    case Permission.AlbumDelete:
    case Permission.AlbumShare: {
      return access.album.checkOwnerAccess(userId, ids);
    }

    case Permission.AssetUpload:
    case Permission.ArchiveRead:
    case Permission.TimelineRead:
    case Permission.TimelineDownload: {
      return matchSelfId(userId, ids);
    }

    case Permission.DuplicateRead:
    case Permission.DuplicateDelete: {
      return queryOwnedDuplicates(access, auth, ids);
    }

    case Permission.AuthDeviceDelete: {
      return access.authDevice.checkOwnerAccess(userId, ids);
    }

    case Permission.FaceUpdate:
    case Permission.FaceDelete:
    case Permission.PersonCreate:
    case Permission.PersonReassign: {
      return queryOwnedFaces(access, auth, ids);
    }

    case Permission.NotificationRead:
    case Permission.NotificationUpdate:
    case Permission.NotificationDelete: {
      return access.notification.checkOwnerAccess(userId, ids);
    }

    case Permission.TagAsset: {
      return access.tag.checkOwnerAccess(userId, ids);
    }

    case Permission.TagRead:
    case Permission.TagUpdate:
    case Permission.TagDelete: {
      return access.tag.checkOwnerAccess(userId, ids, resolvePrivacyFilter(auth), !getLockedOwnerId(auth));
    }

    case Permission.MemoryRead:
    case Permission.MemoryUpdate:
    case Permission.MemoryDelete: {
      return queryOwnedMemories(access, auth, ids);
    }

    case Permission.PersonRead:
    case Permission.PersonUpdate:
    case Permission.PersonDelete:
    case Permission.PersonMerge: {
      return queryOwnedPeople(access, auth, ids);
    }

    case Permission.ClusterGroupRead: {
      const memberIds = await access.clusterGroup.checkOwnerAccess(userId, ids);
      const invitedIds = await access.clusterGroup.checkInviteAccess(userId, ids.difference(memberIds));
      return memberIds.union(invitedIds);
    }

    case Permission.ClusterGroupLeave:
    case Permission.ClusterGroupRequestCreate: {
      return access.clusterGroup.checkOwnerAccess(userId, ids);
    }

    case Permission.ClusterGroupRequestDelete: {
      const ownedRequests = await access.clusterGroupRequest.checkOwnerAccess(userId, ids);
      const groupRequests = await access.clusterGroupRequest.checkGroupAccess(userId, ids);
      return ownedRequests.union(groupRequests);
    }

    case Permission.ClusterGroupRequestRead: {
      return access.clusterGroupRequest.checkOwnerAccess(userId, ids);
    }

    case Permission.PartnerUpdate: {
      return access.partner.checkUpdateAccess(userId, ids);
    }

    case Permission.SessionRead:
    case Permission.SessionUpdate:
    case Permission.SessionDelete:
    case Permission.SessionLock: {
      return access.session.checkOwnerAccess(userId, ids);
    }

    case Permission.StackRead:
    case Permission.StackUpdate:
    case Permission.StackDelete: {
      return queryOwnedStacks(access, auth, ids);
    }

    case Permission.WorkflowRead:
    case Permission.WorkflowUpdate:
    case Permission.WorkflowDelete:
    case Permission.WorkflowLogs: {
      return access.workflow.checkOwnerAccess(userId, ids);
    }

    default: {
      return new Set<string>();
    }
  }
};
