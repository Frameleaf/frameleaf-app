import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { AuthDto } from 'src/dtos/auth.dto.js';
import {
  UserGroupAlbumDto,
  UserGroupCreateDto,
  UserGroupMembersDto,
  UserGroupResponseDto,
  UserGroupUpdateDto,
} from 'src/dtos/user-group.dto.js';
import { AlbumUserRole, Permission } from 'src/enum.js';
import { UserGroup } from 'src/repositories/album-user.repository.js';
import { BaseService } from 'src/services/base.service.js';
import { LockedEncryptionService } from 'src/services/locked-encryption.service.js';
import { endSpaceMemberSync, getSpaceSyncMembers } from 'src/services/partner-copy.service.js';
import { everyOwnersRules } from 'src/utils/hidden-content.js';
import { isSharedSpace } from 'src/utils/shared-space.js';

/**
 * FL-777: household groups. Administrators make groups of accounts; anyone who may share an album or space can share
 * it with a group they are in, and every member gets access, including people added to the group later. Access is
 * ordinary album membership (or a space invitation), so nothing else in the server needs to know about groups.
 */
@Injectable()
export class UserGroupService extends BaseService {
  @Inject(LockedEncryptionService)
  private lockedEncryption?: LockedEncryptionService;

  /* administrators */

  async getAllAdmin(auth?: AuthDto): Promise<UserGroupResponseDto[]> {
    return this.mapGroups(await this.albumUserRepository.getUserGroups(), { withAlbums: true, auth });
  }

  async getAdmin(id: string, auth?: AuthDto): Promise<UserGroupResponseDto> {
    const [group] = await this.mapGroups([await this.findOrFail(id)], { withAlbums: true, auth });
    return group;
  }

  async create(auth: AuthDto, { name, color, userIds = [] }: UserGroupCreateDto): Promise<UserGroupResponseDto> {
    await this.requireUsers(userIds);
    const group = await this.albumUserRepository.createUserGroup({ name, color: color ?? null }, userIds);
    return this.getAdmin(group.id, auth);
  }

  async update(id: string, dto: UserGroupUpdateDto, auth?: AuthDto): Promise<UserGroupResponseDto> {
    await this.findOrFail(id);
    await this.albumUserRepository.updateUserGroup(id, {
      ...(dto.name !== undefined && { name: dto.name }),
      ...(dto.color !== undefined && { color: dto.color }),
    });
    return this.getAdmin(id, auth);
  }

  /** Deleting a group takes away only the access it gave; direct shares stay. */
  async delete(auth: AuthDto, id: string): Promise<void> {
    await this.findOrFail(id);
    // each grant goes with the access it gave, in one transaction per album; the group itself goes only once nothing
    // is shared with it, so a grant added meanwhile is taken away on the next pass. If this stops part way, the group
    // is still there with its remaining grants, and deleting it again finishes.
    // ponytail: loops while concurrent shares keep adding grants; each pass is bounded by the grants that exist
    do {
      await this.reconcile(auth, await this.grantedAlbumIds(id), id);
    } while (!(await this.albumUserRepository.deleteUserGroup(id)));
  }

  async addMembers(auth: AuthDto, id: string, { userIds }: UserGroupMembersDto): Promise<UserGroupResponseDto> {
    await this.findOrFail(id);
    await this.requireUsers(userIds);
    await this.albumUserRepository.addUserGroupMembers(id, userIds);
    await this.reconcile(auth, await this.grantedAlbumIds(id));
    return this.getAdmin(id, auth);
  }

  async removeMembers(auth: AuthDto, id: string, { userIds }: UserGroupMembersDto): Promise<UserGroupResponseDto> {
    await this.findOrFail(id);
    await this.albumUserRepository.removeUserGroupMembers(id, userIds);
    // reconciling works from the roster as it now stands, so if this stops part way, removing the same people again
    // finishes taking their access away
    await this.reconcile(auth, await this.grantedAlbumIds(id));
    return this.getAdmin(id, auth);
  }

  /* members */

  /** The groups I am in, for the share sheet and the member's groups list. Members see each other by name, never by email. */
  async getMine(auth: AuthDto): Promise<UserGroupResponseDto[]> {
    return this.mapGroups(await this.albumUserRepository.getUserGroups(auth.user.id), { withAlbums: true, auth });
  }

  /** One group I belong to (or any group for an administrator), read-only for members. */
  async getOne(auth: AuthDto, id: string): Promise<UserGroupResponseDto> {
    if (!auth.user.isAdmin && !(await this.albumUserRepository.isUserGroupMember(id, auth.user.id))) {
      throw new NotFoundException('Group not found');
    }
    const [group] = await this.mapGroups([await this.findOrFail(id)], { withAlbums: true, auth });
    return group;
  }

  async shareAlbum(auth: AuthDto, id: string, albumId: string, { role }: UserGroupAlbumDto): Promise<void> {
    // the request schema allows editor or viewer only
    const grantRole = role ?? AlbumUserRole.Viewer;
    await this.requireGroupShare(auth, id, albumId);
    await this.albumUserRepository.upsertGroupGrant({
      albumId,
      groupId: id,
      role: grantRole,
      createdById: auth.user.id,
    });
    await this.reconcile(auth, [albumId]);
  }

  async unshareAlbum(auth: AuthDto, id: string, albumId: string): Promise<void> {
    await this.requireAccess({ auth, permission: Permission.AlbumShare, ids: [albumId] });
    // An album owner who was removed from the group (or received ownership later) must still be able to
    // revoke a grant currently on their own album; non-members only get 404 when no grant exists.
    if (!auth.user.isAdmin && !(await this.albumUserRepository.isUserGroupMember(id, auth.user.id))) {
      const existing = await this.albumUserRepository.getGroupGrants({ albumIds: [albumId], groupIds: [id] });
      if (existing.length === 0) {
        throw new NotFoundException('Group not found');
      }
    } else {
      await this.findOrFail(id);
    }
    await this.reconcile(auth, [albumId], id);
  }

  private async findOrFail(id: string): Promise<UserGroup> {
    const group = await this.albumUserRepository.getUserGroup(id);
    if (!group) {
      throw new NotFoundException('Group not found');
    }
    return group;
  }

  private async requireUsers(userIds: string[]) {
    for (const userId of new Set(userIds)) {
      if (!(await this.userRepository.get(userId, {}))) {
        throw new BadRequestException('Invalid user');
      }
    }
  }

  /**
   * Sharing with a group needs the right to share the album (its owner; for a space, the owner decides who is in it)
   * and, unless an administrator, membership of the group.
   */
  private async requireGroupShare(auth: AuthDto, groupId: string, albumId: string) {
    await this.requireAccess({ auth, permission: Permission.AlbumShare, ids: [albumId] });
    // a group a person is not in does not exist for them
    if (!auth.user.isAdmin && !(await this.albumUserRepository.isUserGroupMember(groupId, auth.user.id))) {
      throw new NotFoundException('Group not found');
    }
    await this.findOrFail(groupId);
  }

  private async grantedAlbumIds(groupId: string): Promise<string[]> {
    return (await this.albumUserRepository.getGroupGrants({ groupIds: [groupId] })).map(({ albumId }) => albumId);
  }

  /** Bring each album in line with its group grants, then tell the people whose access changed. */
  private async reconcile(auth: AuthDto, albumIds: string[], removeGroupId?: string) {
    for (const albumId of albumIds) {
      const syncMembers = await getSpaceSyncMembers(this.partnerOriginRepository, albumId);
      const { added, removed, changed } = await this.albumUserRepository.reconcileGroupAccess(
        albumId,
        auth.user.id,
        removeGroupId,
      );
      if (added.length === 0 && removed.length === 0 && changed.length === 0) {
        continue;
      }
      // the removal is already saved: a failed read here must never stop the events that end the person's access
      const album = await this.albumRepository.getById(albumId, { withAssets: false }).catch((error: unknown) => {
        this.logger.warn(`Could not read album ${albumId} after a group access change: ${error}`);
      });
      const space = album ? isSharedSpace(album) : false;
      for (const { userId, role } of added) {
        await this.eventRepository.emit('AlbumInvite', {
          id: albumId,
          userId,
          senderId: auth.user.id,
          senderName: auth.user.name,
        });
        if (!space) {
          this.sendAccessChange(albumId, album?.albumUsers ?? [], userId, role);
        }
      }
      for (const { userId, role } of changed) {
        this.sendAccessChange(albumId, album?.albumUsers ?? [], userId, role);
      }
      for (const userId of removed) {
        // their shared links and the space's feed entry went with the removal; a direct share made since keeps them in
        if (await this.stillMember(albumId, userId, album?.albumUsers)) {
          continue;
        }
        this.sendAccessChange(albumId, album?.albumUsers ?? [], userId, null);
        await this.eventRepository.emit('AlbumUserRemove', { albumId, userId, removedById: auth.user.id });
        // whatever kind of album it is, as the read above may have failed: outside a space there is nothing to end
        await endSpaceMemberSync(
          { partnerOrigin: this.partnerOriginRepository, lockedEncryption: this.lockedEncryption },
          albumId,
          userId,
          syncMembers,
        ).catch((error: unknown) => {
          // the others removed still need their events
          this.logger.error(`Could not end the space sync of ${userId} in ${albumId}: ${error}`);
        });
      }
    }
  }

  /** From the album just read, or, when that read failed, from the membership itself; unknown counts as removed. */
  private async stillMember(albumId: string, userId: string, albumUsers?: { user: { id: string } }[]) {
    if (albumUsers) {
      return albumUsers.some(({ user }) => user.id === userId);
    }
    // an owner is not an album user row, so ask both: a removed member may since have been given the album
    const ids = new Set([albumId]);
    const none = () => new Set<string>();
    const [shared, owned] = await Promise.all([
      this.accessRepository.album.checkSharedAlbumAccess(userId, ids, AlbumUserRole.Viewer).catch(none),
      this.accessRepository.album.checkOwnerAccess(userId, ids).catch(none),
    ]);
    return shared.has(albumId) || owned.has(albumId);
  }

  private sendAccessChange(
    albumId: string,
    albumUsers: { user: { id: string } }[],
    userId: string,
    role: AlbumUserRole | null,
  ) {
    for (const recipient of new Set([userId, ...albumUsers.map(({ user }) => user.id)])) {
      this.websocketRepository.clientSend('AlbumUserUpdateV1', recipient, { albumId, userId, role });
    }
  }

  private async mapGroups(
    groups: UserGroup[],
    { withAlbums, auth }: { withAlbums: boolean; auth?: AuthDto },
  ): Promise<UserGroupResponseDto[]> {
    const ids = groups.map(({ id }) => id);
    const members = await this.albumUserRepository.getUserGroupMembers(ids);
    const grants = withAlbums ? await this.albumUserRepository.getGroupGrants({ groupIds: ids }) : [];
    const albums = new Map<string, { albumName: string; kind: string; albumThumbnailAssetId: string | null }>();
    const missingAlbumIds: string[] = [];
    for (const grant of grants) {
      if (albums.has(grant.albumId)) {
        continue;
      }
      if (grant.albumName !== undefined && grant.albumKind !== undefined) {
        albums.set(grant.albumId, {
          albumName: grant.albumName,
          kind: grant.albumKind,
          albumThumbnailAssetId: grant.albumThumbnailAssetId ?? null,
        });
      } else {
        missingAlbumIds.push(grant.albumId);
      }
    }
    for (const albumId of new Set(missingAlbumIds)) {
      const album = await this.albumRepository.getById(albumId, { withAssets: false });
      if (album) {
        albums.set(albumId, {
          albumName: album.albumName,
          kind: album.kind,
          albumThumbnailAssetId: album.albumThumbnailAssetId ?? null,
        });
      }
    }

    const albumIds = albums.keys().toArray();
    const countByAlbum = new Map<string, number>();
    const coverByAlbum = new Map<string, string | null>();
    if (withAlbums && albumIds.length > 0) {
      const viewer = auth?.suppressedContent;
      const [metadata, covers] = await Promise.all([
        this.albumRepository.getMetadataForIds(albumIds, {
          excludeNsfw: true,
          ...everyOwnersRules,
          hiddenContent: viewer,
        }),
        this.albumRepository.getNewestPictureIds(
          albumIds,
          1,
          viewer,
          albumIds.map((albumId) => albums.get(albumId)?.albumThumbnailAssetId ?? null),
        ),
      ]);
      for (const row of metadata ?? []) {
        countByAlbum.set(row.albumId, row.assetCount);
      }
      if (covers) {
        for (const [albumId, pictureIds] of covers) {
          coverByAlbum.set(albumId, pictureIds[0] ?? null);
        }
      }
    }

    return groups.map((group) => ({
      id: group.id,
      name: group.name,
      color: group.color,
      createdAt: new Date(group.createdAt).toISOString(),
      updatedAt: new Date(group.updatedAt).toISOString(),
      members: members.filter(({ groupId }) => groupId === group.id).map(({ userId, name }) => ({ id: userId, name })),
      ...(withAlbums && {
        albums: grants
          .filter(({ groupId, albumId }) => groupId === group.id && albums.has(albumId))
          .map(({ albumId, role, sharedByName }) => ({
            albumId,
            albumName: albums.get(albumId)!.albumName,
            isSpace: isSharedSpace({ kind: albums.get(albumId)!.kind }),
            role,
            sharedByName: sharedByName ?? null,
            assetCount: countByAlbum.get(albumId) ?? 0,
            albumThumbnailAssetId: coverByAlbum.get(albumId) ?? null,
          })),
      }),
    }));
  }
}
