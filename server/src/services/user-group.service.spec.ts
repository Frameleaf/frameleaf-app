import { BadRequestException, NotFoundException } from '@nestjs/common';
import { AlbumUserRole } from 'src/enum.js';
import { LockedEncryptionService } from 'src/services/locked-encryption.service.js';
import { UserGroupService } from 'src/services/user-group.service.js';
import { AlbumFactory } from 'test/factories/album.factory.js';
import { AuthFactory } from 'test/factories/auth.factory.js';
import { UserFactory } from 'test/factories/user.factory.js';
import { getForAlbum } from 'test/mappers.js';
import { newUuid } from 'test/small.factory.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

const group = { id: newUuid(), name: 'Family', color: 'green', createdAt: new Date(), updatedAt: new Date() };

describe(UserGroupService.name, () => {
  let sut: UserGroupService;
  let mocks: ServiceMocks;

  beforeEach(() => {
    ({ sut, mocks } = newTestService(UserGroupService));
    mocks.albumUser.getUserGroup.mockResolvedValue(group);
    mocks.albumUser.getUserGroupMembers.mockResolvedValue([]);
    mocks.albumUser.getGroupGrants.mockResolvedValue([]);
    mocks.albumUser.addUserGroupMembers.mockResolvedValue();
    mocks.albumUser.removeUserGroupMembers.mockResolvedValue();
    mocks.albumUser.upsertGroupGrant.mockResolvedValue();
    mocks.albumUser.deleteUserGroup.mockResolvedValue(true);
    mocks.albumUser.reconcileGroupAccess.mockResolvedValue({ added: [], removed: [], changed: [] });
  });

  it('shows members by name only', async () => {
    const ann = UserFactory.create({ name: 'Ann', email: 'ann@example.com' });
    mocks.albumUser.getUserGroups.mockResolvedValue([group]);
    mocks.albumUser.getUserGroupMembers.mockResolvedValue([{ groupId: group.id, userId: ann.id, name: ann.name }]);
    const [mine] = await sut.getMine(AuthFactory.create(ann));
    expect(mine.members).toEqual([{ id: ann.id, name: 'Ann' }]);
    expect(JSON.stringify(mine)).not.toContain('ann@example.com');
    expect(mine.albums).toEqual([]);
    expect(mocks.albumUser.getUserGroups).toHaveBeenCalledWith(ann.id);
  });

  it('returns one group with its members and shared rows (who shared it, count and cover) for a member', async () => {
    const ann = UserFactory.create({ name: 'Ann', email: 'ann@example.com' });
    const auth = AuthFactory.create(ann);
    const albumId = newUuid();
    const rawCoverId = newUuid();
    const safeCoverId = newUuid();
    mocks.albumUser.isUserGroupMember.mockResolvedValue(true);
    mocks.albumUser.getUserGroupMembers.mockResolvedValue([{ groupId: group.id, userId: ann.id, name: ann.name }]);
    mocks.albumUser.getGroupGrants.mockResolvedValue([
      {
        albumId,
        groupId: group.id,
        groupName: group.name,
        groupColor: group.color,
        role: AlbumUserRole.Editor,
        albumName: 'Summer at the lake',
        albumKind: 'album',
        albumThumbnailAssetId: rawCoverId,
        sharedByName: 'Taylor',
      },
    ]);
    mocks.album.getMetadataForIds.mockResolvedValue([{ albumId, assetCount: 412 } as never]);
    mocks.album.getNewestPictureIds.mockResolvedValue(new Map([[albumId, [safeCoverId]]]));

    const result = await sut.getOne(auth, group.id);

    expect(result.albums).toEqual([
      {
        albumId,
        albumName: 'Summer at the lake',
        isSpace: false,
        role: AlbumUserRole.Editor,
        sharedByName: 'Taylor',
        assetCount: 412,
        albumThumbnailAssetId: safeCoverId,
      },
    ]);
    expect(mocks.album.getMetadataForIds).toHaveBeenCalledWith([albumId], {
      excludeNsfw: true,
      othersRulesViewerId: null,
      hiddenContent: auth.suppressedContent,
    });
    expect(mocks.album.getNewestPictureIds).toHaveBeenCalledWith([albumId], 1, auth.suppressedContent, [rawCoverId]);
  });

  it('refuses getOne for a non-admin who is not in the group', async () => {
    const outsider = UserFactory.create({ name: 'Sam' });
    mocks.albumUser.isUserGroupMember.mockResolvedValue(false);

    await expect(sut.getOne(AuthFactory.create(outsider), group.id)).rejects.toBeInstanceOf(NotFoundException);
    expect(mocks.albumUser.getGroupGrants).not.toHaveBeenCalled();
  });

  it('refuses a member who is not a real account', async () => {
    mocks.user.get.mockResolvedValue(void 0);
    await expect(
      sut.addMembers(AuthFactory.create({ isAdmin: true }), group.id, { userIds: [newUuid()] }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(mocks.albumUser.addUserGroupMembers).not.toHaveBeenCalled();
  });

  it('reconciles every album shared with the group when a member is removed, and tells the removed person', async () => {
    const auth = AuthFactory.create({ isAdmin: true });
    const removed = newUuid();
    const album = AlbumFactory.create();
    mocks.albumUser.getGroupGrants.mockResolvedValue([
      { albumId: album.id, groupId: group.id, groupName: group.name, groupColor: null, role: AlbumUserRole.Viewer },
    ]);
    mocks.albumUser.reconcileGroupAccess.mockResolvedValueOnce({ added: [], removed: [removed], changed: [] });
    mocks.album.getById.mockResolvedValue(getForAlbum(album));

    await sut.removeMembers(auth, group.id, { userIds: [removed] });

    expect(mocks.albumUser.removeUserGroupMembers).toHaveBeenCalledWith(group.id, [removed]);
    expect(mocks.albumUser.reconcileGroupAccess).toHaveBeenCalledWith(album.id, auth.user.id, undefined);
    expect(mocks.event.emit).toHaveBeenCalledWith('AlbumUserRemove', {
      albumId: album.id,
      userId: removed,
      removedById: auth.user.id,
    });
  });

  it('stops the space sync and ends the Locked access of somebody who loses a space through a group', async () => {
    const auth = AuthFactory.create({ isAdmin: true });
    const [spaceId, removed, sharer] = [newUuid(), newUuid(), newUuid()];
    const onPartnershipEnded = vi.fn().mockResolvedValue(undefined);
    Object.assign(sut, { lockedEncryption: { onPartnershipEnded } as Partial<LockedEncryptionService> });
    mocks.albumUser.getGroupGrants.mockResolvedValue([
      { albumId: spaceId, groupId: group.id, groupName: group.name, groupColor: null, role: AlbumUserRole.Viewer },
    ]);
    mocks.partnerOrigin.getSpaceLockedSyncUserIds.mockResolvedValue([sharer]);
    mocks.partnerOrigin.getSyncedSpaceUserIds.mockResolvedValue([removed]);
    mocks.albumUser.reconcileGroupAccess.mockImplementationOnce(() => {
      // the sync rows go with the membership
      mocks.partnerOrigin.getSyncedSpaceUserIds.mockResolvedValue([]);
      return Promise.resolve({ added: [], removed: [removed], changed: [] });
    });
    mocks.album.getById.mockRejectedValueOnce(new Error('database away'));

    await sut.removeMembers(auth, group.id, { userIds: [removed] });

    expect(mocks.partnerOrigin.stopSpaceFollowing).toHaveBeenCalledWith(spaceId, removed);
    // the choices went with the membership; deleting them here could end those of somebody who came straight back
    expect(mocks.partnerOrigin.deleteSpaceSync).not.toHaveBeenCalled();
    expect(mocks.partnerOrigin.deleteSpaceLockedSync).not.toHaveBeenCalled();
    expect(onPartnershipEnded.mock.calls).toEqual([[sharer, removed]]);
  });

  it('tells a member whose group-given role changed, without inviting them again', async () => {
    const auth = AuthFactory.create();
    const album = AlbumFactory.from().owner(auth.user).build();
    const member = newUuid();
    mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
    mocks.albumUser.isUserGroupMember.mockResolvedValue(true);
    mocks.album.getById.mockResolvedValue(getForAlbum(album));
    mocks.albumUser.reconcileGroupAccess.mockResolvedValueOnce({
      added: [],
      removed: [],
      changed: [{ userId: member, role: AlbumUserRole.Editor }],
    });

    await sut.shareAlbum(auth, group.id, album.id, { role: AlbumUserRole.Editor });

    expect(mocks.websocket.clientSend).toHaveBeenCalledWith('AlbumUserUpdateV1', member, {
      albumId: album.id,
      userId: member,
      role: AlbumUserRole.Editor,
    });
    expect(mocks.event.emit).not.toHaveBeenCalledWith('AlbumInvite', expect.anything());
  });

  it('takes each grant away before deleting the group', async () => {
    const auth = AuthFactory.create({ isAdmin: true });
    const albumId = newUuid();
    mocks.albumUser.getGroupGrants.mockResolvedValue([
      { albumId, groupId: group.id, groupName: group.name, groupColor: null, role: AlbumUserRole.Viewer },
    ]);
    await sut.delete(auth, group.id);
    // the grant goes in the same transaction as the access it gave, before the group itself
    expect(mocks.albumUser.reconcileGroupAccess).toHaveBeenCalledWith(albumId, auth.user.id, group.id);
    expect(mocks.albumUser.reconcileGroupAccess.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.albumUser.deleteUserGroup.mock.invocationCallOrder[0],
    );
    expect(mocks.albumUser.deleteUserGroup).toHaveBeenCalledWith(group.id);
    expect(mocks.albumUser.deleteGroupGrant).not.toHaveBeenCalled();
  });

  it('takes away a grant added while the group was being deleted, before deleting it', async () => {
    const auth = AuthFactory.create({ isAdmin: true });
    const [first, second] = [newUuid(), newUuid()];
    const grant = (albumId: string) => ({
      albumId,
      groupId: group.id,
      groupName: group.name,
      groupColor: null,
      role: AlbumUserRole.Viewer,
    });
    mocks.albumUser.getGroupGrants.mockResolvedValueOnce([grant(first)]).mockResolvedValueOnce([grant(second)]);
    mocks.albumUser.deleteUserGroup.mockResolvedValueOnce(false).mockResolvedValueOnce(true);

    await sut.delete(auth, group.id);

    expect(mocks.albumUser.reconcileGroupAccess).toHaveBeenCalledWith(first, auth.user.id, group.id);
    expect(mocks.albumUser.reconcileGroupAccess).toHaveBeenCalledWith(second, auth.user.id, group.id);
    expect(mocks.albumUser.deleteUserGroup).toHaveBeenCalledTimes(2);
  });

  it('keeps the group when deleting it fails part way, and a retry finishes', async () => {
    const auth = AuthFactory.create({ isAdmin: true });
    const [done, failed] = [newUuid(), newUuid()];
    const grant = (albumId: string) => ({
      albumId,
      groupId: group.id,
      groupName: group.name,
      groupColor: null,
      role: AlbumUserRole.Viewer,
    });
    mocks.albumUser.getGroupGrants.mockResolvedValueOnce([grant(done), grant(failed)]);
    mocks.albumUser.reconcileGroupAccess
      .mockResolvedValueOnce({ added: [], removed: [], changed: [] })
      .mockRejectedValueOnce(new Error('connection lost'));

    await expect(sut.delete(auth, group.id)).rejects.toThrow('connection lost');
    expect(mocks.albumUser.deleteUserGroup).not.toHaveBeenCalled();

    // the failed album's grant is still there (its transaction rolled back), so the retry finds it
    mocks.albumUser.getGroupGrants.mockResolvedValueOnce([grant(failed)]);
    await sut.delete(auth, group.id);
    expect(mocks.albumUser.reconcileGroupAccess).toHaveBeenLastCalledWith(failed, auth.user.id, group.id);
    expect(mocks.albumUser.deleteUserGroup).toHaveBeenCalledWith(group.id);
  });

  describe('sharing with a group', () => {
    it('needs membership of the group', async () => {
      const auth = AuthFactory.create();
      const album = AlbumFactory.from().owner(auth.user).build();
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.albumUser.isUserGroupMember.mockResolvedValue(false);
      await expect(sut.shareAlbum(auth, group.id, album.id, {})).rejects.toBeInstanceOf(NotFoundException);
      expect(mocks.albumUser.upsertGroupGrant).not.toHaveBeenCalled();
    });

    it('needs share rights on the album', async () => {
      const auth = AuthFactory.create();
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set());
      mocks.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set());
      mocks.albumUser.isUserGroupMember.mockResolvedValue(true);
      await expect(sut.shareAlbum(auth, group.id, newUuid(), {})).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.albumUser.upsertGroupGrant).not.toHaveBeenCalled();
    });

    it('writes a viewer grant by default and reaches the members', async () => {
      const auth = AuthFactory.create();
      const album = AlbumFactory.from().owner(auth.user).build();
      const member = newUuid();
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.albumUser.isUserGroupMember.mockResolvedValue(true);
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.albumUser.reconcileGroupAccess.mockResolvedValueOnce({
        added: [{ userId: member, role: AlbumUserRole.Viewer }],
        removed: [],
        changed: [],
      });

      await sut.shareAlbum(auth, group.id, album.id, {});

      expect(mocks.albumUser.upsertGroupGrant).toHaveBeenCalledWith({
        albumId: album.id,
        groupId: group.id,
        role: AlbumUserRole.Viewer,
        createdById: auth.user.id,
      });
      expect(mocks.event.emit).toHaveBeenCalledWith('AlbumInvite', {
        id: album.id,
        userId: member,
        senderId: auth.user.id,
        senderName: auth.user.name,
      });
    });

    it('says nothing of a removal a direct share has since undone', async () => {
      const auth = AuthFactory.create();
      const album = AlbumFactory.from().owner(auth.user).build();
      const kept = UserFactory.create();
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.albumUser.isUserGroupMember.mockResolvedValue(true);
      mocks.album.getById.mockResolvedValue(
        getForAlbum({
          ...album,
          albumUsers: [...album.albumUsers, { user: kept, role: AlbumUserRole.Editor, createdAt: new Date() }],
        } as never),
      );
      mocks.albumUser.reconcileGroupAccess.mockResolvedValueOnce({ added: [], removed: [kept.id], changed: [] });

      await sut.unshareAlbum(auth, group.id, album.id);

      expect(mocks.albumUser.reconcileGroupAccess).toHaveBeenCalledWith(album.id, auth.user.id, group.id);
      expect(mocks.event.emit).not.toHaveBeenCalledWith('AlbumUserRemove', expect.anything());
      expect(mocks.websocket.clientSend).not.toHaveBeenCalled();
    });

    it('still ends access when the album cannot be read after a removal', async () => {
      const auth = AuthFactory.create();
      const album = AlbumFactory.from().owner(auth.user).build();
      const removed = newUuid();
      mocks.access.album.checkOwnerAccess.mockImplementation((userId) =>
        Promise.resolve(userId === auth.user.id ? new Set([album.id]) : new Set()),
      );
      mocks.albumUser.isUserGroupMember.mockResolvedValue(true);
      mocks.album.getById.mockRejectedValue(new Error('read failed'));
      mocks.albumUser.reconcileGroupAccess.mockResolvedValueOnce({ added: [], removed: [removed], changed: [] });

      mocks.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set());

      await sut.unshareAlbum(auth, group.id, album.id);

      expect(mocks.access.album.checkSharedAlbumAccess).toHaveBeenCalledWith(
        removed,
        new Set([album.id]),
        AlbumUserRole.Viewer,
      );
      expect(mocks.event.emit).toHaveBeenCalledWith('AlbumUserRemove', {
        albumId: album.id,
        userId: removed,
        removedById: auth.user.id,
      });
    });

    it('when the album cannot be read, says nothing of a removal to a former member who now owns the album', async () => {
      const auth = AuthFactory.create();
      const album = AlbumFactory.from().owner(auth.user).build();
      const owner = newUuid();
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.albumUser.isUserGroupMember.mockResolvedValue(true);
      mocks.album.getById.mockRejectedValue(new Error('read failed'));
      mocks.albumUser.reconcileGroupAccess.mockResolvedValueOnce({ added: [], removed: [owner], changed: [] });
      mocks.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set());

      await sut.unshareAlbum(auth, group.id, album.id);

      expect(mocks.access.album.checkOwnerAccess).toHaveBeenCalledWith(owner, new Set([album.id]));
      expect(mocks.event.emit).not.toHaveBeenCalledWith('AlbumUserRemove', expect.anything());
      expect(mocks.websocket.clientSend).not.toHaveBeenCalled();
    });

    it('when the album cannot be read, keeps a restored membership even if the owner check fails', async () => {
      const auth = AuthFactory.create();
      const album = AlbumFactory.from().owner(auth.user).build();
      const kept = newUuid();
      mocks.access.album.checkOwnerAccess.mockImplementation((userId) =>
        userId === auth.user.id
          ? Promise.resolve(new Set([album.id]))
          : Promise.reject(new Error('owner check failed')),
      );
      mocks.albumUser.isUserGroupMember.mockResolvedValue(true);
      mocks.album.getById.mockRejectedValue(new Error('read failed'));
      mocks.albumUser.reconcileGroupAccess.mockResolvedValueOnce({ added: [], removed: [kept], changed: [] });
      mocks.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set([album.id]));

      await sut.unshareAlbum(auth, group.id, album.id);

      expect(mocks.event.emit).not.toHaveBeenCalledWith('AlbumUserRemove', expect.anything());
      expect(mocks.websocket.clientSend).not.toHaveBeenCalled();
    });

    it('when the album cannot be read, still says nothing of a removal a direct share has since undone', async () => {
      const auth = AuthFactory.create();
      const album = AlbumFactory.from().owner(auth.user).build();
      const kept = newUuid();
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.albumUser.isUserGroupMember.mockResolvedValue(true);
      mocks.album.getById.mockRejectedValue(new Error('read failed'));
      mocks.albumUser.reconcileGroupAccess.mockResolvedValueOnce({ added: [], removed: [kept], changed: [] });
      mocks.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set([album.id]));

      await sut.unshareAlbum(auth, group.id, album.id);

      expect(mocks.event.emit).not.toHaveBeenCalledWith('AlbumUserRemove', expect.anything());
      expect(mocks.websocket.clientSend).not.toHaveBeenCalled();
    });

    it('creates a group with its first members in one write', async () => {
      const auth = AuthFactory.create({ isAdmin: true });
      const member = UserFactory.create();
      mocks.user.get.mockResolvedValue(member as never);
      mocks.albumUser.createUserGroup.mockResolvedValue(group);

      await sut.create(auth, { name: 'Family', userIds: [member.id] });

      expect(mocks.albumUser.createUserGroup).toHaveBeenCalledWith({ name: 'Family', color: null }, [member.id]);
      expect(mocks.albumUser.addUserGroupMembers).not.toHaveBeenCalled();
    });
  });
});
