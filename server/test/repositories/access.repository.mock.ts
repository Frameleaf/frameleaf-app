import { type Mocked, vi } from 'vitest';
import type { AccessRepository } from 'src/repositories/access.repository.js';
import type { RepositoryInterface } from 'src/types.js';

type AccessScopes = {
  [Scope in keyof AccessRepository]: RepositoryInterface<AccessRepository[Scope]>;
};

export type IAccessRepositoryMock = {
  [Scope in keyof AccessScopes]: Mocked<AccessScopes[Scope]>;
};

function resolvedEmptySet() {
  return vi.fn().mockResolvedValue(new Set());
}

function ownerOnlyAccess() {
  return {
    checkOwnerAccess: resolvedEmptySet(),
  };
}

export function newAccessRepositoryMock(): IAccessRepositoryMock {
  return {
    activity: {
      checkOwnerAccess: resolvedEmptySet(),
      checkAlbumOwnerAccess: resolvedEmptySet(),
      checkCreateAccess: resolvedEmptySet(),
    },
    album: {
      checkOwnerAccess: resolvedEmptySet(),
      checkUnlockedOwnerAccess: resolvedEmptySet(),
      checkSharedAlbumAccess: resolvedEmptySet(),
      checkSharedLinkAccess: resolvedEmptySet(),
    },
    asset: {
      checkOwnerAccess: resolvedEmptySet(),
      checkPrintBacks: resolvedEmptySet(),
      checkAlbumAccess: resolvedEmptySet(),
      checkSharedLinkAccess: resolvedEmptySet(),
      checkItemShareAccess: resolvedEmptySet(),
    },
    assetFile: ownerOnlyAccess(),
    authDevice: ownerOnlyAccess(),
    clusterGroup: {
      checkOwnerAccess: resolvedEmptySet(),
      checkInviteAccess: resolvedEmptySet(),
    },
    clusterGroupRequest: {
      checkOwnerAccess: resolvedEmptySet(),
      checkGroupAccess: resolvedEmptySet(),
    },
    duplicate: ownerOnlyAccess(),
    memory: ownerOnlyAccess(),
    notification: ownerOnlyAccess(),
    partner: {
      checkUpdateAccess: resolvedEmptySet(),
    },
    person: {
      checkOwnerAccess: resolvedEmptySet(),
      checkFaceOwnerAccess: resolvedEmptySet(),
    },
    session: ownerOnlyAccess(),
    stack: ownerOnlyAccess(),
    tag: ownerOnlyAccess(),
    workflow: ownerOnlyAccess(),
  };
}
