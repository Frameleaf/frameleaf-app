import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import type { SharedSpaceEvent } from 'src/repositories/album-user.repository.js';
import { AlbumKind, AlbumUserRole, AssetFileType, JobName, SharedSpaceEventType, UserMetadataKey } from 'src/enum.js';
import { CopyCleanupState, PartnerBackfillState } from 'src/repositories/partner-origin.repository.js';
import { AssetService } from 'src/services/asset.service.js';
import { SPACE_CONTENT_OPTIONS, SharedSpaceService } from 'src/services/shared-space.service.js';
import { emptyHiddenContentFilter } from 'src/utils/hidden-content.js';
import { ActivityFactory } from 'test/factories/activity.factory.js';
import { AlbumFactory } from 'test/factories/album.factory.js';
import { AuthFactory } from 'test/factories/auth.factory.js';
import { UserFactory } from 'test/factories/user.factory.js';
import { getForActivity, getForAlbum } from 'test/mappers.js';
import { newDate, newUuid } from 'test/small.factory.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

const metadata = (albumId: string, assetCount = 4) => ({
  albumId,
  assetCount,
  startDate: null,
  endDate: null,
  lastModifiedAssetTimestamp: null,
});

describe(SharedSpaceService.name, () => {
  let sut: SharedSpaceService;
  let mocks: ServiceMocks;

  beforeEach(() => {
    ({ sut, mocks } = newTestService(SharedSpaceService));

    // The album-user repository mock is strict. These are the plain writes and lookups every
    // comment path makes; a test that cares about one sets or asserts it itself.
    mocks.albumUser.createMentions.mockResolvedValue();
    mocks.albumUser.getIncludeInMemories.mockResolvedValue(true);
    mocks.albumUser.setIncludeInMemories.mockResolvedValue();
    mocks.albumUser.deleteMentions.mockResolvedValue();
    mocks.albumUser.getMentions.mockResolvedValue([]);
    mocks.albumUser.createSpaceEvent.mockResolvedValue();
    mocks.albumUser.createCommentThread.mockResolvedValue();
    mocks.albumUser.getCommentParents.mockResolvedValue([]);
    mocks.albumUser.getLinkedAlbums.mockResolvedValue([]);
    mocks.albumUser.getLinkedAlbumCounts.mockResolvedValue([]);
    mocks.albumUser.getCommentReplies.mockResolvedValue([]);
    mocks.albumUser.deleteCommentWithReplies.mockResolvedValue([]);
  });

  it('should work', () => {
    expect(sut).toBeDefined();
  });

  describe('recipient groups (FL-55)', () => {
    const group = (ownerId: string, userIds: string[], name = 'Family') => ({
      id: newUuid(),
      ownerId,
      name,
      userIds,
      createdAt: newDate(),
      updatedAt: newDate(),
    });

    it('lists only the caller’s own groups, with the people who still have an account', async () => {
      const owner = UserFactory.create();
      const jamie = UserFactory.create({ name: 'Jamie' });
      const saved = group(owner.id, [jamie.id, newUuid()]);
      mocks.albumUser.getRecipientGroups.mockResolvedValue([saved]);
      mocks.user.getVisibleUsers.mockResolvedValue([owner, jamie] as never);

      const groups = await sut.getRecipientGroups(AuthFactory.create(owner));

      expect(mocks.albumUser.getRecipientGroups).toHaveBeenCalledWith(owner.id);
      expect(groups).toEqual([expect.objectContaining({ id: saved.id, name: 'Family' })]);
      // A deleted account drops out of the group rather than failing it.
      expect(groups[0].users.map(({ id }) => id)).toEqual([jamie.id]);
    });

    it('saves a group without inviting anybody or changing any access', async () => {
      const owner = UserFactory.create();
      const jamie = UserFactory.create();
      mocks.user.getVisibleUsers.mockResolvedValue([owner, jamie] as never);
      mocks.albumUser.createRecipientGroup.mockResolvedValue(group(owner.id, [jamie.id]));

      await sut.createRecipientGroup(AuthFactory.create(owner), {
        name: 'Family',
        userIds: [jamie.id, jamie.id, owner.id],
      });

      // Yourself and repeats are dropped; the strict album-user mock proves nothing else was written.
      expect(mocks.albumUser.createRecipientGroup).toHaveBeenCalledWith(owner.id, 'Family', [jamie.id]);
      expect(mocks.event.emit).not.toHaveBeenCalled();
    });

    it('refuses an unknown person', async () => {
      const owner = UserFactory.create();
      mocks.user.getVisibleUsers.mockResolvedValue([owner] as never);

      await expect(
        sut.createRecipientGroup(AuthFactory.create(owner), { name: 'Family', userIds: [newUuid()] }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.albumUser.createRecipientGroup).not.toHaveBeenCalled();
    });

    it('refuses invisible users when userVisibility is nobody or shared-with', async () => {
      const owner = UserFactory.create();
      const hidden = UserFactory.create();
      mocks.systemMetadata.get.mockResolvedValue({ server: { publicUsers: false, userVisibility: 'nobody' } });

      await expect(
        sut.createRecipientGroup(AuthFactory.create(owner), { name: 'Family', userIds: [hidden.id] }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.user.getList).not.toHaveBeenCalled();

      mocks.systemMetadata.get.mockResolvedValue({ server: { publicUsers: false, userVisibility: 'sharedWith' } });
      mocks.user.getVisibleUsers.mockResolvedValue([owner] as never);

      await expect(
        sut.createRecipientGroup(AuthFactory.create(owner), { name: 'Family', userIds: [hidden.id] }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.user.getList).not.toHaveBeenCalled();
    });

    it('edits a group without touching invitations or memberships made from it', async () => {
      const owner = UserFactory.create();
      const jamie = UserFactory.create();
      const sam = UserFactory.create();
      const saved = group(owner.id, [sam.id], 'Hiking');
      mocks.user.getVisibleUsers.mockResolvedValue([owner, jamie, sam] as never);
      mocks.albumUser.updateRecipientGroup.mockResolvedValue(saved);

      await sut.updateRecipientGroup(AuthFactory.create(owner), saved.id, { name: 'Hiking', userIds: [sam.id] });

      expect(mocks.albumUser.updateRecipientGroup).toHaveBeenCalledWith(owner.id, saved.id, {
        name: 'Hiking',
        userIds: [sam.id],
      });
      // Jamie was taken out of the group, but nobody is removed from or invited to any space.
      expect(mocks.albumUser.delete).not.toHaveBeenCalled();
      expect(mocks.albumUser.deleteInvite).not.toHaveBeenCalled();
      expect(mocks.albumUser.createInvite).not.toHaveBeenCalled();
    });

    it('treats somebody else’s group as not found, for reading, editing and deleting', async () => {
      const stranger = UserFactory.create();
      mocks.user.getVisibleUsers.mockResolvedValue([stranger] as never);
      mocks.albumUser.updateRecipientGroup.mockResolvedValue(undefined);
      mocks.albumUser.deleteRecipientGroup.mockResolvedValue(false);
      const id = newUuid();

      await expect(
        sut.updateRecipientGroup(AuthFactory.create(stranger), id, { name: 'Mine now' }),
      ).rejects.toBeInstanceOf(NotFoundException);
      await expect(sut.deleteRecipientGroup(AuthFactory.create(stranger), id)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      // The lookups are always scoped to the caller as owner.
      expect(mocks.albumUser.updateRecipientGroup).toHaveBeenCalledWith(stranger.id, id, {
        name: 'Mine now',
        userIds: undefined,
      });
      expect(mocks.albumUser.deleteRecipientGroup).toHaveBeenCalledWith(stranger.id, id);
    });
  });

  describe('getPreview', () => {
    it('counts what the albums linked into the space bring to the person invited (FL-2302)', async () => {
      const recipient = UserFactory.create();
      const space = AlbumFactory.from({ kind: AlbumKind.Space, albumName: 'QA walk space' }).build();
      const owner = space.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!.user;
      const linkedAlbumId = newUuid();
      mocks.albumUser.getInvite.mockResolvedValue({
        albumId: space.id,
        userId: recipient.id,
        role: AlbumUserRole.Viewer,
        invitedById: owner.id,
        createdAt: newDate(),
      });
      mocks.album.getById.mockResolvedValue(getForAlbum(space));
      mocks.album.getMetadataForIds.mockResolvedValue([metadata(space.id, 0)]);
      mocks.album.getSpacePreviewAssetIds.mockResolvedValue([]);
      mocks.user.get.mockResolvedValue(owner);
      mocks.albumUser.getLinkedAlbums.mockResolvedValue([
        {
          albumId: space.id,
          linkedAlbumId,
          linkedAlbumName: 'Summer',
          linkedAlbumIcon: null,
          linkedById: owner.id,
          includeSubAlbums: false,
          createdAt: new Date(),
        },
      ]);
      mocks.albumUser.getLinkedAlbumCounts.mockResolvedValue([
        { albumId: linkedAlbumId, assetCount: 6, thumbnailAssetId: newUuid() },
      ]);

      const preview = await sut.getPreview(AuthFactory.create(recipient), space.id);

      expect(preview.assetCount).toBe(6);
      expect(mocks.albumUser.getLinkedAlbumCounts).toHaveBeenCalledWith(
        space.id,
        [linkedAlbumId],
        SPACE_CONTENT_OPTIONS,
      );
    });

    it('shows an invited recipient what the space exposes, with only the preview item ids', async () => {
      const recipient = UserFactory.create();
      const space = AlbumFactory.from({ kind: AlbumKind.Space, albumName: 'Family', icon: 'mdiHomeHeart' }).build();
      const owner = space.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!.user;
      const invitedAt = newDate();

      mocks.albumUser.getInvite.mockResolvedValue({
        albumId: space.id,
        userId: recipient.id,
        role: AlbumUserRole.Viewer,
        invitedById: owner.id,
        createdAt: invitedAt,
      });
      mocks.album.getById.mockResolvedValue(getForAlbum(space));
      mocks.album.getMetadataForIds.mockResolvedValue([metadata(space.id, 12)]);
      const previewAssetIds = [newUuid(), newUuid()];
      mocks.album.getSpacePreviewAssetIds.mockResolvedValue(previewAssetIds);
      mocks.user.get.mockResolvedValue(owner);

      const preview = await sut.getPreview(AuthFactory.create(recipient), space.id);

      expect(preview).toEqual(
        expect.objectContaining({
          id: space.id,
          albumName: 'Family',
          icon: 'mdiHomeHeart',
          role: AlbumUserRole.Viewer,
          accepted: false,
          assetCount: 12,
          memberCount: 1,
          previewAssetIds,
        }),
      );
      // FL-349: a dozen newest ids at most, read under the preview rule
      expect(mocks.album.getSpacePreviewAssetIds).toHaveBeenCalledWith(space.id, 12);
      // Beyond those ids the preview is a summary: no asset objects, cover or full id list.
      expect(preview).not.toHaveProperty('assets');
      expect(preview).not.toHaveProperty('albumThumbnailAssetId');
      expect(preview).not.toHaveProperty('assetIds');
    });

    it('counts with sensitive and Locked media excluded', async () => {
      const recipient = UserFactory.create();
      const space = AlbumFactory.from({ kind: AlbumKind.Space }).build();

      mocks.albumUser.getInvite.mockResolvedValue({
        albumId: space.id,
        userId: recipient.id,
        role: AlbumUserRole.Editor,
        invitedById: null,
        createdAt: newDate(),
      });
      mocks.album.getById.mockResolvedValue(getForAlbum(space));
      mocks.album.getMetadataForIds.mockResolvedValue([metadata(space.id, 3)]);

      await sut.getPreview(AuthFactory.create(recipient), space.id);

      expect(mocks.album.getMetadataForIds).toHaveBeenCalledWith([space.id], {
        excludeNsfw: true,
        othersRulesViewerId: null,
      });
    });

    it('tells a stranger nothing, not even that the space exists', async () => {
      const space = AlbumFactory.from({ kind: AlbumKind.Space }).build();
      mocks.albumUser.getInvite.mockResolvedValue(void 0);
      mocks.album.getById.mockResolvedValue(getForAlbum(space));

      await expect(sut.getPreview(AuthFactory.create(), space.id)).rejects.toBeInstanceOf(NotFoundException);
      expect(mocks.album.getMetadataForIds).not.toHaveBeenCalled();
    });

    it('refuses an album that is not a shared space', async () => {
      const album = AlbumFactory.from({ kind: AlbumKind.Album }).build();
      mocks.albumUser.getInvite.mockResolvedValue(void 0);
      mocks.album.getById.mockResolvedValue(getForAlbum(album));

      await expect(sut.getPreview(AuthFactory.create(), album.id)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('marks the preview accepted for someone already in the space', async () => {
      const memberId = newUuid();
      const space = AlbumFactory.from({ kind: AlbumKind.Space })
        .albumUser({ userId: memberId, role: AlbumUserRole.Editor })
        .build();
      const member = space.albumUsers.find(({ user }) => user.id === memberId)!.user;

      mocks.albumUser.getInvite.mockResolvedValue(void 0);
      mocks.album.getById.mockResolvedValue(getForAlbum(space));
      mocks.album.getMetadataForIds.mockResolvedValue([metadata(space.id)]);

      const preview = await sut.getPreview(AuthFactory.create(member), space.id);

      expect(preview.accepted).toBe(true);
      expect(preview.memberCount).toBe(2);
    });
  });

  describe('getPreviewThumbnail (FL-349)', () => {
    const invited = () => {
      const recipient = UserFactory.create();
      const space = AlbumFactory.from({ kind: AlbumKind.Space }).build();
      mocks.albumUser.getInvite.mockResolvedValue({
        albumId: space.id,
        userId: recipient.id,
        role: AlbumUserRole.Viewer,
        invitedById: null,
        createdAt: newDate(),
      });
      mocks.album.getById.mockResolvedValue(getForAlbum(space));
      return { recipient, space };
    };

    it('serves the small thumbnail of a listed preview item, without its file name', async () => {
      const { recipient, space } = invited();
      const assetId = newUuid();
      mocks.album.getSpacePreviewAssetIds.mockResolvedValue([newUuid(), assetId]);
      mocks.asset.getForThumbnail.mockResolvedValue({
        ownerId: newUuid(),
        isEdited: false,
        originalPath: '/originals/secret-name.jpg',
        originalFileName: 'secret-name.jpg',
        path: '/thumbs/a.webp',
        renditionIdentity: null,
        imageEncoding: null,
      } as never);

      const file = await sut.getPreviewThumbnail(AuthFactory.create(recipient), space.id, assetId);

      expect(mocks.asset.getForThumbnail).toHaveBeenCalledWith(assetId, AssetFileType.Thumbnail, true);
      expect(file).toEqual(expect.objectContaining({ path: '/thumbs/a.webp', fileName: `${assetId}_thumbnail.webp` }));
      expect(file.fileName).not.toContain('secret-name');
    });

    it('refuses an item of the space that the preview does not list', async () => {
      const { recipient, space } = invited();
      mocks.album.getSpacePreviewAssetIds.mockResolvedValue([newUuid()]);

      await expect(sut.getPreviewThumbnail(AuthFactory.create(recipient), space.id, newUuid())).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(mocks.asset.getForThumbnail).not.toHaveBeenCalled();
    });

    it('refuses anyone without an invitation or membership', async () => {
      const space = AlbumFactory.from({ kind: AlbumKind.Space }).build();
      const assetId = newUuid();
      mocks.albumUser.getInvite.mockResolvedValue(void 0);
      mocks.album.getById.mockResolvedValue(getForAlbum(space));
      mocks.album.getSpacePreviewAssetIds.mockResolvedValue([assetId]);

      await expect(sut.getPreviewThumbnail(AuthFactory.create(), space.id, assetId)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(mocks.album.getSpacePreviewAssetIds).not.toHaveBeenCalled();
    });

    it('refuses an ordinary album, even for an invitation row', async () => {
      const album = AlbumFactory.from({ kind: AlbumKind.Album }).build();
      const recipient = UserFactory.create();
      mocks.albumUser.getInvite.mockResolvedValue({
        albumId: album.id,
        userId: recipient.id,
        role: AlbumUserRole.Viewer,
        invitedById: null,
        createdAt: newDate(),
      });
      mocks.album.getById.mockResolvedValue(getForAlbum(album));

      await expect(sut.getPreviewThumbnail(AuthFactory.create(recipient), album.id, newUuid())).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });
  });

  describe('accept', () => {
    it('joins with the role the owner offered, not one from the request', async () => {
      const recipient = UserFactory.create();
      const space = AlbumFactory.from({ kind: AlbumKind.Space }).build();

      mocks.albumUser.getInvite.mockResolvedValue({
        albumId: space.id,
        userId: recipient.id,
        role: AlbumUserRole.Viewer,
        invitedById: null,
        createdAt: newDate(),
      });
      mocks.album.getById.mockResolvedValue(getForAlbum(space));
      mocks.albumUser.acceptInvite.mockResolvedValue([]);
      mocks.album.getSharedViewerCovers.mockResolvedValue(new Map());

      await sut.accept(AuthFactory.create(recipient), space.id);

      expect(mocks.albumUser.acceptInvite).toHaveBeenCalledWith({ albumId: space.id, userId: recipient.id });
      expect(mocks.albumUser.create).not.toHaveBeenCalled();
    });

    it("answers with a cover the new member can open, never the owner's own (FL-2195)", async () => {
      const recipient = UserFactory.create();
      const lockedCoverId = newUuid();
      const space = AlbumFactory.from({ kind: AlbumKind.Space, albumThumbnailAssetId: lockedCoverId }).build();
      mocks.albumUser.getInvite.mockResolvedValue({ role: AlbumUserRole.Viewer } as never);
      mocks.album.getById.mockResolvedValue(getForAlbum(space));
      mocks.albumUser.acceptInvite.mockResolvedValue([]);
      mocks.album.getSharedViewerCovers.mockResolvedValue(new Map([[space.id, null]]));

      await expect(sut.accept(AuthFactory.create(recipient), space.id)).resolves.toMatchObject({
        id: space.id,
        albumThumbnailAssetId: null,
      });
      expect(mocks.album.getSharedViewerCovers).toHaveBeenCalledWith(
        [{ albumId: space.id, coverId: lockedCoverId }],
        { viewerUserId: recipient.id },
        expect.objectContaining({ othersRulesViewerId: recipient.id }),
      );
    });

    it('refuses an invitation withdrawn before the atomic acceptance', async () => {
      const space = AlbumFactory.from({ kind: AlbumKind.Space }).build();
      mocks.albumUser.getInvite.mockResolvedValue({ role: AlbumUserRole.Editor } as never);
      mocks.album.getById.mockResolvedValue(getForAlbum(space));
      mocks.albumUser.acceptInvite.mockResolvedValue(undefined);
      await expect(sut.accept(AuthFactory.create(), space.id)).rejects.toBeInstanceOf(NotFoundException);
      expect(mocks.event.emit).not.toHaveBeenCalled();
    });

    it('refuses without an invitation, so membership is never self-granted', async () => {
      const space = AlbumFactory.from({ kind: AlbumKind.Space }).build();
      mocks.albumUser.getInvite.mockResolvedValue(void 0);

      await expect(sut.accept(AuthFactory.create(), space.id)).rejects.toBeInstanceOf(NotFoundException);
      expect(mocks.albumUser.create).not.toHaveBeenCalled();
    });
  });

  describe('decline', () => {
    it('removes the invitation and nothing else', async () => {
      const recipient = UserFactory.create();
      const space = AlbumFactory.from({ kind: AlbumKind.Space }).build();
      mocks.albumUser.getInvite.mockResolvedValue({
        albumId: space.id,
        userId: recipient.id,
        role: AlbumUserRole.Editor,
        invitedById: null,
        createdAt: newDate(),
      });

      mocks.albumUser.deleteInvite.mockResolvedValue();

      await sut.decline(AuthFactory.create(recipient), space.id);

      expect(mocks.albumUser.deleteInvite).toHaveBeenCalledWith({ albumId: space.id, userId: recipient.id });
      expect(mocks.albumUser.delete).not.toHaveBeenCalled();
      expect(mocks.album.delete).not.toHaveBeenCalled();
    });

    it('refuses when there is nothing to decline', async () => {
      mocks.albumUser.getInvite.mockResolvedValue(void 0);
      await expect(sut.decline(AuthFactory.create(), newUuid())).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('getMembers', () => {
    it('lists members and pending invitations', async () => {
      const editorId = newUuid();
      const invitedUser = UserFactory.create();
      const space = AlbumFactory.from({ kind: AlbumKind.Space })
        .albumUser({ userId: editorId, role: AlbumUserRole.Editor })
        .build();
      const owner = space.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!.user;

      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([space.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(space));
      mocks.albumUser.getInvitesForAlbum.mockResolvedValue([
        {
          albumId: space.id,
          userId: invitedUser.id,
          role: AlbumUserRole.Viewer,
          invitedById: owner.id,
          createdAt: newDate(),
        },
      ]);
      mocks.user.get.mockResolvedValue(invitedUser);
      mocks.frameleafUserLicense.getUserIds.mockResolvedValue([invitedUser.id]);

      const { members } = await sut.getMembers(AuthFactory.create(owner), space.id);

      expect(members).toHaveLength(3);
      expect(members.filter(({ pending }) => pending)).toEqual([
        expect.objectContaining({ role: AlbumUserRole.Viewer, pending: true, supporter: true }),
      ]);
      // supporter option (b): the tag follows each member's own Individual licence on an unlicensed server
      expect(members.filter(({ supporter }) => supporter).map(({ user }) => user.id)).toEqual([invitedUser.id]);
      // FL-1743: nobody on the roster, joined or invited, comes with their email address (Noodle Gallery bug #890)
      expect(members.map(({ user }) => user.email)).toEqual(['', '', '']);
      expect(invitedUser.email).not.toBe('');
    });
  });

  describe('removeInvitation', () => {
    it('lets the owner withdraw a pending invitation', async () => {
      const invitedId = newUuid();
      const space = AlbumFactory.from({ kind: AlbumKind.Space }).build();
      const owner = space.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!.user;

      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([space.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(space));
      mocks.albumUser.getInvite.mockResolvedValue({
        albumId: space.id,
        userId: invitedId,
        role: AlbumUserRole.Viewer,
        invitedById: owner.id,
        createdAt: newDate(),
      });

      mocks.albumUser.deleteInvite.mockResolvedValue();

      await sut.removeInvitation(AuthFactory.create(owner), space.id, invitedId);

      expect(mocks.albumUser.deleteInvite).toHaveBeenCalledWith({ albumId: space.id, userId: invitedId });
    });

    it('refuses an editor of the space', async () => {
      const editorId = newUuid();
      const space = AlbumFactory.from({ kind: AlbumKind.Space })
        .albumUser({ userId: editorId, role: AlbumUserRole.Editor })
        .build();
      const editor = space.albumUsers.find(({ user }) => user.id === editorId)!.user;

      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set());
      mocks.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set([space.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(space));

      await expect(sut.removeInvitation(AuthFactory.create(editor), space.id, newUuid())).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(mocks.albumUser.deleteInvite).not.toHaveBeenCalled();
    });
  });

  describe('getInvitations', () => {
    it('skips an invitation whose space has been deleted', async () => {
      const recipient = UserFactory.create();
      mocks.albumUser.getInvitesForUser.mockResolvedValue([
        {
          albumId: newUuid(),
          userId: recipient.id,
          role: AlbumUserRole.Viewer,
          invitedById: null,
          createdAt: newDate(),
        },
      ]);
      mocks.album.getById.mockResolvedValue(void 0);

      await expect(sut.getInvitations(AuthFactory.create(recipient))).resolves.toEqual([]);
    });
  });

  /* ---------------------------------------------------------------- */
  /* The space page's panels (FL-55, third slice)                      */
  /* ---------------------------------------------------------------- */

  /** A space with an owner and one editor, both already members. */
  const spaceWithEditor = () => {
    const editorId = newUuid();
    const space = AlbumFactory.from({ kind: AlbumKind.Space })
      .albumUser({ userId: editorId, role: AlbumUserRole.Editor })
      .build();
    const owner = space.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!.user;
    const editor = space.albumUsers.find(({ user }) => user.id === editorId)!.user;
    return { space, owner, editor };
  };

  const asOwner = (space: ReturnType<typeof spaceWithEditor>['space']) => {
    mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([space.id]));
    mocks.album.getById.mockResolvedValue(getForAlbum(space));
  };

  /** The access check answers only for the ids it is asked about, as the real one does. */
  const asEditor = (space: ReturnType<typeof spaceWithEditor>['space']) => {
    mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set());
    mocks.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set([space.id]));
    mocks.album.getById.mockResolvedValue(getForAlbum(space));
  };

  describe('getLinkedAlbums', () => {
    it('counts only what is in both the album and the space, with sensitive and Locked media excluded', async () => {
      const { space, owner } = spaceWithEditor();
      const linkedAlbumId = newUuid();
      asOwner(space);
      mocks.albumUser.getLinkedAlbums.mockResolvedValue([
        {
          albumId: space.id,
          linkedAlbumId,
          linkedAlbumName: 'Summer',
          linkedAlbumIcon: 'mdiBeach',
          linkedById: owner.id,
          includeSubAlbums: true,
          createdAt: newDate(),
        },
      ]);
      mocks.albumUser.getLinkedAlbumCounts.mockResolvedValue([
        { albumId: linkedAlbumId, assetCount: 7, thumbnailAssetId: null },
      ]);
      mocks.user.get.mockResolvedValue(owner);

      const { albums } = await sut.getLinkedAlbums(AuthFactory.create(owner), space.id);

      expect(albums).toEqual([
        expect.objectContaining({
          id: linkedAlbumId,
          albumName: 'Summer',
          assetCount: 7,
          includeSubAlbums: true,
          canUnlink: true,
        }),
      ]);
      expect(mocks.albumUser.getLinkedAlbumCounts).toHaveBeenCalledWith(space.id, [linkedAlbumId], {
        excludeNsfw: true,
        othersRulesViewerId: null,
      });
    });

    it('looks each member up once however many albums they linked', async () => {
      const { space, owner } = spaceWithEditor();
      asOwner(space);
      const link = (linkedById: string | null) => ({
        albumId: space.id,
        linkedAlbumId: newUuid(),
        linkedAlbumName: 'Album',
        linkedAlbumIcon: null,
        linkedById,
        includeSubAlbums: null,
        createdAt: newDate(),
      });
      mocks.albumUser.getLinkedAlbums.mockResolvedValue([link(owner.id), link(owner.id), link(null), link(owner.id)]);
      mocks.albumUser.getLinkedAlbumCounts.mockResolvedValue([]);
      mocks.user.get.mockResolvedValue(owner);

      const { albums } = await sut.getLinkedAlbums(AuthFactory.create(owner), space.id);

      expect(albums.map(({ linkedBy }) => linkedBy?.id ?? null)).toEqual([owner.id, owner.id, null, owner.id]);
      expect(mocks.user.get).toHaveBeenCalledTimes(1);
    });

    it('refuses somebody who is not a member, even with an invitation', async () => {
      const { space } = spaceWithEditor();
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([space.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(space));

      await expect(sut.getLinkedAlbums(AuthFactory.create(), space.id)).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  describe('linkAlbum', () => {
    const adding = (role: AlbumUserRole, kind: AlbumKind, options: { isLocked?: boolean } = {}) => {
      const { space, editor } = spaceWithEditor();
      const factory = AlbumFactory.from({ kind, ...options });
      const album = (
        role === AlbumUserRole.Owner ? factory.owner(editor) : factory.albumUser({ userId: editor.id, role })
      ).build();
      asEditor(space);
      mocks.access.album.checkOwnerAccess.mockImplementation((_, ids) =>
        Promise.resolve(new Set([album.id].filter((id) => ids.has(id)))),
      );
      mocks.album.getById.mockResolvedValueOnce(getForAlbum(space)).mockResolvedValue(getForAlbum(album));
      mocks.albumUser.getLinkedAlbums.mockResolvedValue([]);
      mocks.albumUser.getLinkedAlbumCounts.mockResolvedValue([]);
      mocks.albumUser.getLinkedAlbum.mockResolvedValue(undefined);
      mocks.albumUser.createLinkedAlbum.mockResolvedValue([]);
      mocks.albumUser.createSpaceEvent.mockResolvedValue(undefined as never);
      return { space, editor, album };
    };

    it('shares the member’s own album with the space, and tells the people it reaches (FL-2070)', async () => {
      const { space, editor, album } = adding(AlbumUserRole.Owner, AlbumKind.Collection);
      const userId = newUuid();
      mocks.albumUser.createLinkedAlbum.mockResolvedValue([{ albumId: album.id, userId, role: AlbumUserRole.Viewer }]);
      mocks.album.getById.mockReset();
      mocks.album.getById
        .mockResolvedValueOnce(getForAlbum(space))
        .mockResolvedValueOnce(getForAlbum(album))
        .mockResolvedValueOnce(getForAlbum(space));

      await sut.linkAlbum(AuthFactory.create(editor), space.id, album.id, { includeSubAlbums: true });

      expect(mocks.albumUser.createLinkedAlbum).toHaveBeenCalledWith({
        albumId: space.id,
        linkedAlbumId: album.id,
        userId: editor.id,
        includeSubAlbums: true,
      });
      expect(mocks.websocket.clientSend).toHaveBeenCalledWith('AlbumUserUpdateV1', userId, {
        albumId: album.id,
        userId,
        role: AlbumUserRole.Viewer,
      });
      expect(mocks.albumUser.createSpaceEvent).toHaveBeenCalledWith(
        expect.objectContaining({ type: SharedSpaceEventType.AlbumLinked, subject: album.albumName }),
      );
      expect(mocks.album.update).not.toHaveBeenCalled();
    });

    it('stops copies of the sub-albums when the album is shared again without them', async () => {
      const { space, editor, album } = adding(AlbumUserRole.Owner, AlbumKind.Album);
      mocks.album.getById.mockReset();
      mocks.album.getById
        .mockResolvedValueOnce(getForAlbum(space))
        .mockResolvedValueOnce(getForAlbum(album))
        .mockResolvedValueOnce(getForAlbum(space));
      mocks.albumUser.getLinkedAlbum.mockResolvedValue({
        albumId: space.id,
        linkedAlbumId: album.id,
        linkedAlbumName: album.albumName,
        linkedAlbumIcon: null,
        linkedById: editor.id,
        includeSubAlbums: true,
        createdAt: newDate(),
      });

      await sut.linkAlbum(AuthFactory.create(editor), space.id, album.id, { includeSubAlbums: false });

      expect(mocks.partnerOrigin.stopUnlinkedSpaceAlbumFollowing).toHaveBeenCalledWith(space.id);
      expect(mocks.partnerOrigin.stopSpaceAssetFollowing).toHaveBeenCalledWith(space.id);
    });

    it('always brings the albums of a collection, which has no photos of its own', async () => {
      const { space, editor, album } = adding(AlbumUserRole.Owner, AlbumKind.Collection);
      mocks.albumUser.createLinkedAlbum.mockResolvedValue([]);
      mocks.album.getById.mockReset();
      mocks.album.getById
        .mockResolvedValueOnce(getForAlbum(space))
        .mockResolvedValueOnce(getForAlbum(album))
        .mockResolvedValueOnce(getForAlbum(space));

      await sut.linkAlbum(AuthFactory.create(editor), space.id, album.id, { includeSubAlbums: false });

      expect(mocks.albumUser.createLinkedAlbum).toHaveBeenCalledWith(
        expect.objectContaining({ includeSubAlbums: true }),
      );
    });

    it('only lists the album for an app that does not say, which was promised nothing is shared', async () => {
      const { space, editor, album } = adding(AlbumUserRole.Owner, AlbumKind.Album);
      mocks.albumUser.createLinkedAlbum.mockResolvedValue([]);
      mocks.album.getById.mockReset();
      mocks.album.getById
        .mockResolvedValueOnce(getForAlbum(space))
        .mockResolvedValueOnce(getForAlbum(album))
        .mockResolvedValueOnce(getForAlbum(space));

      await sut.linkAlbum(AuthFactory.create(editor), space.id, album.id);

      expect(mocks.albumUser.createLinkedAlbum).toHaveBeenCalledWith(
        expect.objectContaining({ linkedAlbumId: album.id, includeSubAlbums: null }),
      );
    });

    it.each([
      ['another shared space', AlbumUserRole.Owner, AlbumKind.Space, {}, BadRequestException],
      ['an album somebody else owns', AlbumUserRole.Editor, AlbumKind.Album, {}, ForbiddenException],
      ['a Locked album', AlbumUserRole.Owner, AlbumKind.Album, { isLocked: true }, BadRequestException],
    ] as const)('refuses %s', async (_, role, kind, options, error) => {
      const { space, editor, album } = adding(role, kind, options);
      await expect(sut.linkAlbum(AuthFactory.create(editor), space.id, album.id)).rejects.toBeInstanceOf(error);
      expect(mocks.albumUser.createLinkedAlbum).not.toHaveBeenCalled();
    });
  });

  describe('unlinkAlbum', () => {
    it('lets the space owner remove somebody else’s link, and removes only the link', async () => {
      const { space, owner, editor } = spaceWithEditor();
      const linkedAlbumId = newUuid();
      asOwner(space);
      mocks.albumUser.getLinkedAlbum.mockResolvedValue({
        albumId: space.id,
        linkedAlbumId,
        linkedAlbumName: 'Summer',
        linkedAlbumIcon: null,
        linkedById: editor.id,
        includeSubAlbums: false,
        createdAt: newDate(),
      });

      mocks.albumUser.deleteLinkedAlbum.mockResolvedValue([]);

      await sut.unlinkAlbum(AuthFactory.create(owner), space.id, linkedAlbumId);

      expect(mocks.albumUser.deleteLinkedAlbum).toHaveBeenCalledWith(space.id, linkedAlbumId);
      expect(mocks.partnerOrigin.stopUnlinkedSpaceAlbumFollowing).toHaveBeenCalledWith(space.id);
      expect(mocks.album.delete).not.toHaveBeenCalled();
      expect(mocks.albumUser.delete).not.toHaveBeenCalled();
    });

    it('refuses a member who neither made the link nor owns the space', async () => {
      const { space, editor } = spaceWithEditor();
      const linkedAlbumId = newUuid();
      asEditor(space);
      mocks.albumUser.getLinkedAlbum.mockResolvedValue({
        albumId: space.id,
        linkedAlbumId,
        linkedAlbumName: 'Summer',
        linkedAlbumIcon: null,
        linkedById: newUuid(),
        includeSubAlbums: false,
        createdAt: newDate(),
      });

      await expect(sut.unlinkAlbum(AuthFactory.create(editor), space.id, linkedAlbumId)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(mocks.albumUser.deleteLinkedAlbum).not.toHaveBeenCalled();
    });
  });

  describe('getPeople', () => {
    it('shows the space’s own identity for a linked person and never the owner’s person record', async () => {
      const { space, owner, editor } = spaceWithEditor();
      const personGroupId = newUuid();
      const linkId = newUuid();
      const coverAssetId = newUuid();
      asOwner(space);
      mocks.albumUser.getLinkedPeople.mockResolvedValue([
        {
          id: linkId,
          albumId: space.id,
          personOwnerId: editor.id,
          personGroupId,
          name: 'Gran',
          coverAssetId,
          createdAt: newDate(),
        },
      ]);
      mocks.albumUser.getLinkedPersonCounts.mockResolvedValue([{ personGroupId, assetCount: 9 }]);
      mocks.albumUser.getSpacePersonCandidates.mockResolvedValue([]);
      mocks.user.get.mockResolvedValue(editor);

      const { linked } = await sut.getPeople(AuthFactory.create(owner), space.id);

      expect(linked).toEqual([
        expect.objectContaining({ id: linkId, name: 'Gran', coverAssetId, assetCount: 9, canUnlink: true }),
      ]);
      // The person's own identity never crosses the space.
      expect(JSON.stringify(linked)).not.toContain(personGroupId);
    });

    it('looks each member up once however many people they linked, and drops removed accounts', async () => {
      const { space, owner, editor } = spaceWithEditor();
      asOwner(space);
      const gone = newUuid();
      const link = (personOwnerId: string) => ({
        id: newUuid(),
        albumId: space.id,
        personOwnerId,
        personGroupId: newUuid(),
        name: 'Someone',
        coverAssetId: null,
        createdAt: newDate(),
      });
      mocks.albumUser.getLinkedPeople.mockResolvedValue([link(editor.id), link(gone), link(editor.id), link(gone)]);
      mocks.albumUser.getLinkedPersonCounts.mockResolvedValue([]);
      mocks.albumUser.getSpacePersonCandidates.mockResolvedValue([]);
      mocks.user.get.mockImplementation(
        (id: string) => Promise.resolve(id === editor.id ? editor : undefined) as never,
      );

      const { linked } = await sut.getPeople(AuthFactory.create(owner), space.id);

      expect(linked.map(({ linkedBy }) => linkedBy.id)).toEqual([editor.id, editor.id]);
      expect(mocks.user.get).toHaveBeenCalledTimes(2);
    });

    it('offers only the caller’s own people as candidates, and not ones they already linked', async () => {
      const { space, editor } = spaceWithEditor();
      const alreadyLinked = newUuid();
      const fresh = newUuid();
      asEditor(space);
      mocks.albumUser.getLinkedPeople.mockResolvedValue([
        {
          id: newUuid(),
          albumId: space.id,
          personOwnerId: editor.id,
          personGroupId: alreadyLinked,
          name: 'Gran',
          coverAssetId: null,
          createdAt: newDate(),
        },
      ]);
      mocks.albumUser.getLinkedPersonCounts.mockResolvedValue([]);
      mocks.user.get.mockResolvedValue(editor);
      mocks.user.getMetadata.mockResolvedValue([
        { key: UserMetadataKey.Preferences, value: { people: { suggestInSpaces: true } } },
      ]);
      mocks.albumUser.getSpacePersonCandidates.mockResolvedValue([
        {
          personGroupId: alreadyLinked,
          name: 'Gran',
          thumbnailPath: '/thumb-a',
          isHidden: false,
          isFavorite: false,
          color: null,
          birthDate: null,
          updatedAt: newDate(),
          assetCount: 4,
        },
        {
          personGroupId: fresh,
          name: 'Sam',
          thumbnailPath: '/thumb-b',
          isHidden: false,
          isFavorite: false,
          color: null,
          birthDate: null,
          updatedAt: newDate(),
          assetCount: 2,
        },
      ]);

      const { candidates } = await sut.getPeople(AuthFactory.create(editor), space.id);

      expect(candidates).toEqual([expect.objectContaining({ id: fresh, name: 'Sam' })]);
      const lockedAuth = AuthFactory.create(editor);
      lockedAuth.hiddenContent = { ...emptyHiddenContentFilter(editor.id), personIds: [fresh] };
      expect((await sut.getPeople(lockedAuth, space.id)).candidates).toEqual([]);

      // Candidates are scoped to the caller's own people, inside the space, without sensitive/Locked media.
      expect(mocks.albumUser.getSpacePersonCandidates).toHaveBeenCalledWith(space.id, editor.id, {
        excludeNsfw: true,
        othersRulesViewerId: null,
      });
    });

    it('suggests nobody unless the account turned "Suggest matching people in shared Spaces" on (ACCOUNT-P2)', async () => {
      const { space, editor } = spaceWithEditor();
      asEditor(space);
      mocks.albumUser.getLinkedPeople.mockResolvedValue([]);
      mocks.albumUser.getLinkedPersonCounts.mockResolvedValue([]);
      mocks.user.getMetadata.mockResolvedValue([]);

      await expect(sut.getPeople(AuthFactory.create(editor), space.id)).resolves.toEqual({
        linked: [],
        candidates: [],
      });
      expect(mocks.user.getMetadata).toHaveBeenCalledWith(editor.id);
      expect(mocks.albumUser.getSpacePersonCandidates).not.toHaveBeenCalled();
    });
  });

  describe('linkPerson', () => {
    it('refuses a suppressed person before reading or publishing their identity', async () => {
      const { space, editor } = spaceWithEditor();
      asEditor(space);
      const personId = newUuid();
      const auth = AuthFactory.create(editor);
      auth.hiddenContent = { ...emptyHiddenContentFilter(editor.id), personIds: [personId] };
      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set());
      await expect(sut.linkPerson(auth, space.id, { personId })).rejects.toBeInstanceOf(NotFoundException);
      expect(mocks.person.getByGroupId).not.toHaveBeenCalled();
      expect(mocks.albumUser.createLinkedPerson).not.toHaveBeenCalled();
    });

    it('refuses a person the caller does not own', async () => {
      const { space, editor } = spaceWithEditor();
      asEditor(space);
      mocks.person.getByGroupId.mockResolvedValue(void 0);

      await expect(
        sut.linkPerson(AuthFactory.create(editor), space.id, { personId: newUuid() }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(mocks.albumUser.createLinkedPerson).not.toHaveBeenCalled();
    });
  });

  describe('unlinkPerson', () => {
    it('removes only the link', async () => {
      const { space, editor } = spaceWithEditor();
      const linkId = newUuid();
      asEditor(space);
      mocks.albumUser.getLinkedPerson.mockResolvedValue({
        id: linkId,
        albumId: space.id,
        personOwnerId: editor.id,
        personGroupId: newUuid(),
        name: 'Gran',
        coverAssetId: null,
        createdAt: newDate(),
      });

      mocks.albumUser.deleteLinkedPerson.mockResolvedValue();

      await sut.unlinkPerson(AuthFactory.create(editor), space.id, linkId);

      expect(mocks.albumUser.deleteLinkedPerson).toHaveBeenCalledWith(linkId);
      expect(mocks.person.delete).not.toHaveBeenCalled();
      expect(mocks.person.update).not.toHaveBeenCalled();
    });

    it('refuses a link belonging to another space', async () => {
      const { space, owner } = spaceWithEditor();
      const linkId = newUuid();
      asOwner(space);
      mocks.albumUser.getLinkedPerson.mockResolvedValue({
        id: linkId,
        albumId: newUuid(),
        personOwnerId: owner.id,
        personGroupId: newUuid(),
        name: 'Gran',
        coverAssetId: null,
        createdAt: newDate(),
      });

      await expect(sut.unlinkPerson(AuthFactory.create(owner), space.id, linkId)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(mocks.albumUser.deleteLinkedPerson).not.toHaveBeenCalled();
    });
  });

  describe('getNew', () => {
    it('treats the whole space as new when the member has never marked it seen', async () => {
      const { space, editor } = spaceWithEditor();
      asEditor(space);
      mocks.albumUser.getSpaceVisit.mockResolvedValue(void 0);
      mocks.albumUser.getSpaceNewAssetCount.mockResolvedValue(12);
      mocks.albumUser.getSpaceNewAssetIds.mockResolvedValue([]);

      const result = await sut.getNew(AuthFactory.create(editor), space.id);

      expect(result).toEqual({ lastVisitedAt: null, assetCount: 12, assetIds: [] });
      // No marker means no `since`; the caller's own additions are still excluded.
      expect(mocks.albumUser.getSpaceNewAssetCount).toHaveBeenCalledWith(
        space.id,
        { since: undefined, viewerId: editor.id },
        { excludeNsfw: true, othersRulesViewerId: null },
      );
    });

    it('counts from the member’s own marker', async () => {
      const { space, editor } = spaceWithEditor();
      const lastSeenAt = newDate();
      asEditor(space);
      mocks.albumUser.getSpaceVisit.mockResolvedValue({ albumId: space.id, userId: editor.id, lastSeenAt });
      mocks.albumUser.getSpaceNewAssetCount.mockResolvedValue(3);
      mocks.albumUser.getSpaceNewAssetIds.mockResolvedValue([]);

      await sut.getNew(AuthFactory.create(editor), space.id);

      expect(mocks.albumUser.getSpaceNewAssetCount).toHaveBeenCalledWith(
        space.id,
        { since: lastSeenAt, viewerId: editor.id },
        { excludeNsfw: true, othersRulesViewerId: null },
      );
    });
  });

  describe('markVisited', () => {
    it('moves only this member’s marker', async () => {
      const { space, editor } = spaceWithEditor();
      asEditor(space);
      mocks.albumUser.getSpaceVisit.mockResolvedValue(void 0);
      mocks.albumUser.getSpaceNewAssetCount.mockResolvedValue(0);
      mocks.albumUser.getSpaceNewAssetIds.mockResolvedValue([]);

      mocks.albumUser.setSpaceVisit.mockResolvedValue();

      await sut.markVisited(AuthFactory.create(editor), space.id);

      expect(mocks.albumUser.setSpaceVisit).toHaveBeenCalledWith(
        { albumId: space.id, userId: editor.id },
        expect.any(Date),
      );
    });
  });

  describe('getActivity', () => {
    const event = (overrides: Partial<SharedSpaceEvent>): SharedSpaceEvent => ({
      id: newUuid(),
      albumId: newUuid(),
      actorId: null,
      type: SharedSpaceEventType.AssetsAdded,
      targetUserId: null,
      activityId: null,
      assetIds: [],
      subject: null,
      createdAt: newDate(),
      activityAssetId: null,
      activityComment: null,
      ...overrides,
    });

    it('FL-1012: names a remote author in the shape of a member, with no email or picture', async () => {
      const { space, editor } = spaceWithEditor();
      asEditor(space);
      const remoteAuthorId = newUuid();
      mocks.albumUser.getSpaceVisit.mockResolvedValue(void 0);
      mocks.albumUser.getSpaceEvents
        .mockResolvedValueOnce([
          event({
            albumId: space.id,
            type: SharedSpaceEventType.Comment,
            activityId: newUuid(),
            activityComment: 'From the other household',
            remoteAuthorId,
            remoteAuthorName: 'Ben',
          }),
        ])
        .mockResolvedValueOnce([]);
      mocks.albumUser.filterVisibleSpaceAssetIds.mockResolvedValue(new Set());
      mocks.albumUser.getMentions.mockResolvedValue([]);

      const result = await sut.getActivity(AuthFactory.create(editor), space.id, {});

      expect(result.events[0].actor).toEqual(
        expect.objectContaining({ id: remoteAuthorId, name: 'Ben', email: '', profileImagePath: '' }),
      );
      expect(mocks.user.get).not.toHaveBeenCalledWith(remoteAuthorId, expect.anything());
    });

    it('names only the items the member may see, and drops an event with none left', async () => {
      const { space, owner, editor } = spaceWithEditor();
      asEditor(space);
      const visibleId = newUuid();
      const lockedId = newUuid();
      mocks.albumUser.getSpaceVisit.mockResolvedValue(void 0);
      mocks.albumUser.getSpaceEvents
        .mockResolvedValueOnce([
          event({ albumId: space.id, actorId: owner.id, assetIds: [visibleId, lockedId] }),
          event({ albumId: space.id, actorId: owner.id, assetIds: [lockedId] }),
          event({
            albumId: space.id,
            actorId: owner.id,
            type: SharedSpaceEventType.Comment,
            activityId: newUuid(),
            activityAssetId: lockedId,
            activityComment: 'about the locked one',
          }),
        ])
        .mockResolvedValueOnce([]);
      // Only the visible item survives the viewer's filter, whichever set is asked for.
      mocks.albumUser.filterVisibleSpaceAssetIds.mockResolvedValue(new Set([visibleId]));
      mocks.albumUser.getMentions.mockResolvedValue([]);
      mocks.user.get.mockResolvedValue(owner);

      const result = await sut.getActivity(AuthFactory.create(editor), space.id, {});

      expect(result.events).toHaveLength(1);
      expect(result.events[0]).toEqual(expect.objectContaining({ assetIds: [visibleId], assetCount: 1 }));
      // Nothing about the Locked item leaks: not its id, not the comment about it, not a count.
      expect(JSON.stringify(result)).not.toContain(lockedId);
      expect(JSON.stringify(result)).not.toContain('about the locked one');
      // Additions are checked against what is still in the space, with the space's own exclusions.
      expect(mocks.albumUser.filterVisibleSpaceAssetIds).toHaveBeenCalledWith(
        space.id,
        expect.arrayContaining([visibleId, lockedId]),
        { excludeNsfw: true, othersRulesViewerId: editor.id },
        { inSpace: true },
      );
    });

    it('never ends a page inside a millisecond, so the millisecond `before` cursor skips nothing', async () => {
      const { space, owner, editor } = spaceWithEditor();
      asEditor(space);
      const at = (iso: string) => new Date(iso);
      // stored with microseconds, read back by the driver at millisecond precision
      const boundary = '2026-10-16T10:00:00.123Z';
      const newest = event({
        albumId: space.id,
        actorId: owner.id,
        type: SharedSpaceEventType.AlbumLinked,
        subject: 'Album',
        createdAt: at('2026-10-16T10:00:01.000Z'),
      });
      const tied = [1, 2, 3].map(() =>
        event({
          albumId: space.id,
          actorId: owner.id,
          type: SharedSpaceEventType.AlbumLinked,
          subject: 'Album',
          createdAt: at(boundary),
        }),
      );
      const older = event({
        albumId: space.id,
        actorId: owner.id,
        type: SharedSpaceEventType.AlbumLinked,
        subject: 'Album',
        createdAt: at('2026-10-16T09:00:00.000Z'),
      });
      const all = [newest, ...tied, older];
      mocks.albumUser.getSpaceVisit.mockResolvedValue(void 0);
      mocks.albumUser.getSpaceEvents.mockImplementation((_id, { before, since, from, take }) =>
        Promise.resolve(
          since
            ? []
            : all
                .filter(({ createdAt }) => (!before || createdAt < before) && (!from || createdAt >= from))
                .slice(0, take),
        ),
      );
      mocks.albumUser.filterVisibleSpaceAssetIds.mockResolvedValue(new Set());
      mocks.user.get.mockResolvedValue(owner);

      const first = await sut.getActivity(AuthFactory.create(editor), space.id, { take: 2 });
      expect(first.events.map(({ id }) => id)).toEqual([newest.id, ...tied.map(({ id }) => id)]);
      expect(first.hasMore).toBe(true);

      // the web pages on with the oldest event's millisecond timestamp
      const second = await sut.getActivity(AuthFactory.create(editor), space.id, {
        before: first.events.at(-1)!.createdAt,
        take: 2,
      });
      expect(second.events.map(({ id }) => id)).toEqual([older.id]);
      expect(second.hasMore).toBe(false);
    });

    it('counts as unread only what others did after the member’s marker, among what they may see', async () => {
      const { space, owner, editor } = spaceWithEditor();
      asEditor(space);
      const lastSeenAt = new Date('2026-09-20T00:00:00Z');
      const after = new Date('2026-09-21T00:00:00Z');
      mocks.albumUser.getSpaceVisit.mockResolvedValue({ albumId: space.id, userId: editor.id, lastSeenAt });
      mocks.albumUser.getSpaceEvents.mockResolvedValueOnce([]).mockResolvedValueOnce([
        event({
          albumId: space.id,
          actorId: owner.id,
          type: SharedSpaceEventType.MemberJoined,
          targetUserId: owner.id,
          createdAt: after,
        }),
        // The member's own doing is not news to them.
        event({ albumId: space.id, actorId: editor.id, type: SharedSpaceEventType.AlbumLinked, createdAt: after }),
        // Somebody else added something the member cannot see: not counted either.
        event({ albumId: space.id, actorId: owner.id, assetIds: [newUuid()], createdAt: after }),
      ]);
      mocks.albumUser.filterVisibleSpaceAssetIds.mockResolvedValue(new Set());
      mocks.albumUser.getMentions.mockResolvedValue([]);

      const result = await sut.getActivity(AuthFactory.create(editor), space.id, {});

      expect(result.unreadCount).toBe(1);
      expect(result.lastVisitedAt).not.toBeNull();
      expect(mocks.albumUser.getSpaceEvents).toHaveBeenCalledWith(space.id, { since: lastSeenAt, take: 500 });
    });

    it('is for members only, even for somebody who can read the album row', async () => {
      const { space } = spaceWithEditor();
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([space.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(space));

      await expect(sut.getActivity(AuthFactory.create(), space.id, {})).rejects.toBeInstanceOf(ForbiddenException);
      expect(mocks.albumUser.getSpaceEvents).not.toHaveBeenCalled();
    });
  });

  describe('createComment', () => {
    it('refuses a mention of somebody who is not a member, before writing anything', async () => {
      const { space, editor } = spaceWithEditor();
      asEditor(space);
      mocks.access.activity.checkCreateAccess.mockResolvedValue(new Set([space.id]));

      await expect(
        sut.createComment(AuthFactory.create(editor), space.id, { comment: `look @{${newUuid()}}` }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.activity.create).not.toHaveBeenCalled();
      expect(mocks.event.emit).not.toHaveBeenCalled();
    });

    it('stores mentions by id, records the feed event and notifies the mentioned member, never the author', async () => {
      const { space, owner, editor } = spaceWithEditor();
      asEditor(space);
      mocks.access.activity.checkCreateAccess.mockResolvedValue(new Set([space.id]));
      const activity = ActivityFactory.from({ albumId: space.id, userId: editor.id, comment: 'x' })
        .user({ id: editor.id, name: editor.name })
        .build();
      mocks.activity.create.mockResolvedValue(getForActivity(activity));
      mocks.user.get.mockResolvedValue(owner);
      const comment = `Look @{${owner.id}}, and me @{${editor.id}}`;

      const result = await sut.createComment(AuthFactory.create(editor), space.id, { comment });

      expect(mocks.activity.create).toHaveBeenCalledWith({
        userId: editor.id,
        albumId: space.id,
        assetId: null,
        isLiked: false,
        comment,
      });
      expect(mocks.albumUser.createMentions).toHaveBeenCalledWith(activity.id, [owner.id, editor.id]);
      expect(mocks.albumUser.createSpaceEvent).toHaveBeenCalledWith({
        albumId: space.id,
        actorId: editor.id,
        type: SharedSpaceEventType.Comment,
        activityId: activity.id,
      });
      expect(mocks.event.emit).toHaveBeenCalledWith('SharedSpaceMention', {
        id: space.id,
        assetId: null,
        activityId: activity.id,
        userIds: [owner.id],
        senderName: editor.name,
      });
      expect(result).toEqual(expect.objectContaining({ canEdit: true, canDelete: true }));
    });

    it('will not comment on an item the member cannot see or that is not in the space', async () => {
      const { space, editor } = spaceWithEditor();
      asEditor(space);
      mocks.access.activity.checkCreateAccess.mockResolvedValue(new Set([space.id]));
      mocks.albumUser.filterVisibleSpaceAssetIds.mockResolvedValue(new Set());

      await expect(
        sut.createComment(AuthFactory.create(editor), space.id, { assetId: newUuid(), comment: 'nice' }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(mocks.activity.create).not.toHaveBeenCalled();
    });
  });

  describe('updateComment', () => {
    it('lets only the author change the text', async () => {
      const { space, owner, editor } = spaceWithEditor();
      asOwner(space);
      const editorsComment = ActivityFactory.from({ albumId: space.id, userId: editor.id, comment: 'x' })
        .user({ id: editor.id, name: editor.name })
        .build();
      mocks.activity.getById.mockResolvedValue(getForActivity(editorsComment));

      await expect(
        sut.updateComment(AuthFactory.create(owner), space.id, editorsComment.id, { comment: 'y' }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(mocks.activity.update).not.toHaveBeenCalled();
    });

    it('re-reads mentions and tells only the newly mentioned', async () => {
      const { space, owner, editor } = spaceWithEditor();
      asEditor(space);
      const existing = ActivityFactory.from({ albumId: space.id, userId: editor.id, comment: `@{${owner.id}}` })
        .user({ id: editor.id, name: editor.name })
        .build();
      mocks.activity.getById.mockResolvedValue(getForActivity(existing));
      mocks.albumUser.getMentions.mockResolvedValue([{ activityId: existing.id, userId: owner.id }]);
      mocks.activity.update.mockResolvedValue(getForActivity({ ...existing, comment: `@{${owner.id}} still` }));
      mocks.user.get.mockResolvedValue(owner);

      await sut.updateComment(AuthFactory.create(editor), space.id, existing.id, { comment: `@{${owner.id}} still` });

      expect(mocks.albumUser.deleteMentions).toHaveBeenCalledWith(existing.id);
      expect(mocks.albumUser.createMentions).toHaveBeenCalledWith(existing.id, [owner.id]);
      // The owner was already mentioned, so they are not told twice.
      expect(mocks.event.emit).not.toHaveBeenCalledWith('SharedSpaceMention', expect.anything());
    });
  });

  describe('deleteComment', () => {
    it('lets an editor remove somebody else’s comment, and a viewer only their own', async () => {
      const viewerId = newUuid();
      const space = AlbumFactory.from({ kind: AlbumKind.Space })
        .albumUser({ userId: viewerId, role: AlbumUserRole.Viewer })
        .build();
      const owner = space.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!.user;
      const viewer = space.albumUsers.find(({ user }) => user.id === viewerId)!.user;
      asEditor(space);

      const ownersComment = ActivityFactory.from({ albumId: space.id, userId: owner.id, comment: 'mine' }).build();
      mocks.activity.getById.mockResolvedValue(getForActivity(ownersComment));
      await expect(sut.deleteComment(AuthFactory.create(viewer), space.id, ownersComment.id)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(mocks.albumUser.deleteCommentWithReplies).not.toHaveBeenCalled();

      const viewersComment = ActivityFactory.from({ albumId: space.id, userId: viewerId, comment: 'x' }).build();
      mocks.activity.getById.mockResolvedValue(getForActivity(viewersComment));
      await sut.deleteComment(AuthFactory.create(owner), space.id, viewersComment.id);
      // The thread goes with its top-level comment, in one statement.
      expect(mocks.albumUser.deleteCommentWithReplies).toHaveBeenCalledWith(viewersComment.id);
      expect(mocks.activity.delete).not.toHaveBeenCalled();
    });

    it('does not treat another album’s comment, or a like, as one of this space’s', async () => {
      const { space, owner } = spaceWithEditor();
      asOwner(space);

      mocks.activity.getById.mockResolvedValue(
        getForActivity(ActivityFactory.from({ albumId: newUuid(), comment: 'x' }).build()),
      );
      await expect(sut.deleteComment(AuthFactory.create(owner), space.id, newUuid())).rejects.toBeInstanceOf(
        NotFoundException,
      );

      mocks.activity.getById.mockResolvedValue(
        getForActivity(ActivityFactory.from({ albumId: space.id, isLiked: true }).build()),
      );
      await expect(sut.deleteComment(AuthFactory.create(owner), space.id, newUuid())).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(mocks.albumUser.deleteCommentWithReplies).not.toHaveBeenCalled();
    });
  });

  describe('threaded replies', () => {
    const commentBy = (spaceId: string, user: { id: string; name: string }, assetId: string | null = null) =>
      ActivityFactory.from({ albumId: spaceId, userId: user.id, comment: `said by ${user.name}`, assetId })
        .user({ id: user.id, name: user.name })
        .build();

    it('lists comments flat, with each reply naming its top-level comment and the count on the parent', async () => {
      const { space, owner, editor } = spaceWithEditor();
      asEditor(space);
      const root = commentBy(space.id, owner);
      const reply = commentBy(space.id, editor);
      const other = commentBy(space.id, editor);
      mocks.activity.search.mockResolvedValue([getForActivity(root), getForActivity(reply), getForActivity(other)]);
      mocks.albumUser.getMentions.mockResolvedValue([]);
      mocks.albumUser.getCommentParents.mockResolvedValue([{ activityId: reply.id, parentActivityId: root.id }]);

      const { comments } = await sut.getComments(AuthFactory.create(editor), space.id, {});

      expect(comments.map(({ id, parentId, replyCount }) => ({ id, parentId, replyCount }))).toEqual([
        { id: root.id, parentId: null, replyCount: 1 },
        { id: reply.id, parentId: root.id, replyCount: 0 },
        { id: other.id, parentId: null, replyCount: 0 },
      ]);
      expect(mocks.albumUser.getCommentParents).toHaveBeenCalledWith([root.id, reply.id, other.id]);
    });

    it('stores a reply under its comment, announces it as a reply and tells the comment’s author in the app', async () => {
      const { space, owner, editor } = spaceWithEditor();
      asEditor(space);
      mocks.access.activity.checkCreateAccess.mockResolvedValue(new Set([space.id]));
      const root = commentBy(space.id, owner);
      const created = commentBy(space.id, editor);
      mocks.activity.getById.mockResolvedValue(getForActivity(root));
      mocks.albumUser.getCommentParents.mockResolvedValue([]);
      mocks.activity.create.mockResolvedValue(getForActivity(created));

      const result = await sut.createComment(AuthFactory.create(editor), space.id, {
        comment: 'agreed',
        parentId: root.id,
      });

      expect(mocks.activity.create).toHaveBeenCalledWith(
        expect.objectContaining({ albumId: space.id, userId: editor.id, assetId: null, comment: 'agreed' }),
      );
      expect(mocks.albumUser.createCommentThread).toHaveBeenCalledWith({
        activityId: created.id,
        parentActivityId: root.id,
        albumId: space.id,
      });
      expect(mocks.albumUser.createSpaceEvent).toHaveBeenCalledWith({
        albumId: space.id,
        actorId: editor.id,
        type: SharedSpaceEventType.Reply,
        activityId: created.id,
        targetUserId: owner.id,
      });
      expect(mocks.event.emit.mock.calls.filter(([name]) => name === 'SharedSpaceReply')).toHaveLength(1);
      expect(mocks.event.emit).toHaveBeenCalledWith('SharedSpaceReply', {
        id: space.id,
        assetId: null,
        activityId: created.id,
        parentActivityId: root.id,
        userId: owner.id,
        senderName: editor.name,
      });
      expect(result).toEqual(expect.objectContaining({ parentId: root.id, replyCount: 0 }));
    });

    it('keeps a reply to a reply in the same thread, under the top-level comment', async () => {
      const { space, owner, editor } = spaceWithEditor();
      asOwner(space);
      mocks.access.activity.checkCreateAccess.mockResolvedValue(new Set([space.id]));
      const root = commentBy(space.id, owner);
      const firstReply = commentBy(space.id, editor);
      const created = commentBy(space.id, owner);
      const byId = new Map([
        [root.id, getForActivity(root)],
        [firstReply.id, getForActivity(firstReply)],
      ]);
      mocks.activity.getById.mockImplementation((id: string) => Promise.resolve(byId.get(id)));
      mocks.albumUser.getCommentParents.mockResolvedValue([{ activityId: firstReply.id, parentActivityId: root.id }]);
      mocks.activity.create.mockResolvedValue(getForActivity(created));
      mocks.user.get.mockResolvedValue(editor);

      await sut.createComment(AuthFactory.create(owner), space.id, {
        comment: `@{${editor.id}} yes`,
        parentId: firstReply.id,
      });

      expect(mocks.albumUser.createCommentThread).toHaveBeenCalledWith({
        activityId: created.id,
        parentActivityId: root.id,
        albumId: space.id,
      });
      // The owner wrote the top-level comment, so no reply notice; the editor is told by the mention.
      expect(mocks.event.emit.mock.calls.filter(([name]) => name === 'SharedSpaceMention')).toHaveLength(1);
      expect(mocks.event.emit).toHaveBeenCalledWith(
        'SharedSpaceMention',
        expect.objectContaining({ userIds: [editor.id] }),
      );
    });

    it('says only "not found" for a comment on an item the member cannot see, and writes nothing', async () => {
      const { space, owner, editor } = spaceWithEditor();
      asEditor(space);
      mocks.access.activity.checkCreateAccess.mockResolvedValue(new Set([space.id]));
      const root = commentBy(space.id, owner, newUuid());
      mocks.activity.getById.mockResolvedValue(getForActivity(root));
      mocks.albumUser.getCommentParents.mockResolvedValue([]);
      mocks.albumUser.filterVisibleSpaceAssetIds.mockResolvedValue(new Set());

      await expect(
        sut.createComment(AuthFactory.create(editor), space.id, { comment: 'hm', parentId: root.id }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(mocks.activity.create).not.toHaveBeenCalled();
      expect(mocks.albumUser.createCommentThread).not.toHaveBeenCalled();
    });

    it('refuses a reply that names a different item from the comment it answers', async () => {
      const { space, owner, editor } = spaceWithEditor();
      asEditor(space);
      mocks.access.activity.checkCreateAccess.mockResolvedValue(new Set([space.id]));
      const assetId = newUuid();
      const root = commentBy(space.id, owner, assetId);
      mocks.activity.getById.mockResolvedValue(getForActivity(root));
      mocks.albumUser.getCommentParents.mockResolvedValue([]);
      mocks.albumUser.filterVisibleSpaceAssetIds.mockResolvedValue(new Set([assetId]));

      await expect(
        sut.createComment(AuthFactory.create(editor), space.id, {
          comment: 'hm',
          parentId: root.id,
          assetId: newUuid(),
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.activity.create).not.toHaveBeenCalled();
    });

    it('does not answer a like, or another album’s comment', async () => {
      const { space, editor } = spaceWithEditor();
      asEditor(space);
      mocks.access.activity.checkCreateAccess.mockResolvedValue(new Set([space.id]));

      mocks.activity.getById.mockResolvedValue(
        getForActivity(ActivityFactory.from({ albumId: space.id, isLiked: true }).build()),
      );
      await expect(
        sut.createComment(AuthFactory.create(editor), space.id, { comment: 'hm', parentId: newUuid() }),
      ).rejects.toBeInstanceOf(NotFoundException);

      mocks.activity.getById.mockResolvedValue(
        getForActivity(ActivityFactory.from({ albumId: newUuid(), comment: 'x' }).build()),
      );
      await expect(
        sut.createComment(AuthFactory.create(editor), space.id, { comment: 'hm', parentId: newUuid() }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(mocks.activity.create).not.toHaveBeenCalled();
    });

    it('takes the reply back out when its thread row cannot be written', async () => {
      const { space, owner, editor } = spaceWithEditor();
      asEditor(space);
      mocks.access.activity.checkCreateAccess.mockResolvedValue(new Set([space.id]));
      const root = commentBy(space.id, owner);
      const created = commentBy(space.id, editor);
      mocks.activity.getById.mockResolvedValue(getForActivity(root));
      mocks.albumUser.getCommentParents.mockResolvedValue([]);
      mocks.activity.create.mockResolvedValue(getForActivity(created));
      mocks.albumUser.createCommentThread.mockRejectedValue(new Error('boom'));
      mocks.activity.delete.mockResolvedValue();

      await expect(
        sut.createComment(AuthFactory.create(editor), space.id, { comment: 'x', parentId: root.id }),
      ).rejects.toThrow('boom');
      expect(mocks.activity.delete).toHaveBeenCalledWith(created.id);
      expect(mocks.albumUser.createSpaceEvent).not.toHaveBeenCalled();
      expect(mocks.event.emit).not.toHaveBeenCalled();
    });

    it('says "not found" when the comment being answered was removed meanwhile', async () => {
      const { space, owner, editor } = spaceWithEditor();
      asEditor(space);
      mocks.access.activity.checkCreateAccess.mockResolvedValue(new Set([space.id]));
      const root = commentBy(space.id, owner);
      const created = commentBy(space.id, editor);
      mocks.activity.getById.mockResolvedValueOnce(getForActivity(root)).mockResolvedValueOnce(void 0);
      mocks.activity.create.mockResolvedValue(getForActivity(created));
      mocks.albumUser.createCommentThread.mockRejectedValue(new Error('foreign key violation'));
      mocks.activity.delete.mockResolvedValue();

      await expect(
        sut.createComment(AuthFactory.create(editor), space.id, { comment: 'x', parentId: root.id }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(mocks.activity.delete).toHaveBeenCalledWith(created.id);
    });

    it('reports where an edited comment already sits in its thread', async () => {
      const { space, editor } = spaceWithEditor();
      asEditor(space);
      const existing = commentBy(space.id, editor);
      mocks.activity.getById.mockResolvedValue(getForActivity(existing));
      mocks.albumUser.getMentions.mockResolvedValue([]);
      mocks.activity.update.mockResolvedValue(getForActivity({ ...existing, comment: 'edited' }));
      mocks.albumUser.getCommentParents.mockResolvedValue([]);
      mocks.albumUser.getCommentReplies.mockResolvedValue([
        { activityId: newUuid(), parentActivityId: existing.id },
        { activityId: newUuid(), parentActivityId: existing.id },
      ]);

      const result = await sut.updateComment(AuthFactory.create(editor), space.id, existing.id, { comment: 'edited' });

      expect(result).toEqual(expect.objectContaining({ parentId: null, replyCount: 2 }));
    });
  });
  describe('editors change details (FL-794)', () => {
    const spaceWith = (editorsCanEditDetails = true) => {
      const editorId = newUuid();
      const viewerId = newUuid();
      const space = AlbumFactory.from({ kind: AlbumKind.Space, editorsCanEditDetails })
        .albumUser({ userId: editorId, role: AlbumUserRole.Editor })
        .albumUser({ userId: viewerId, role: AlbumUserRole.Viewer })
        .build();
      const member = (id: string) => space.albumUsers.find(({ user }) => user.id === id)!.user;
      const owner = space.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!.user;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set());
      mocks.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set([space.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(space));
      return { space, owner, editor: member(editorId), viewer: member(viewerId) };
    };

    const assetId = newUuid();
    const assetOwnerId = newUuid();
    const inSpace = (...ids: string[]) => mocks.albumUser.filterVisibleSpaceAssetIds.mockResolvedValue(new Set(ids));
    const currently = (exif: Record<string, unknown>) =>
      mocks.asset.getById.mockResolvedValue({ id: assetId, ownerId: assetOwnerId, exifInfo: exif } as never);
    const saved = (values: Record<string, unknown>) =>
      mocks.albumUser.createSpaceChange.mockImplementation((change) =>
        Promise.resolve({
          id: newUuid(),
          createdAt: newDate(),
          actorId: null,
          assetId: null,
          personLinkId: null,
          undoOfId: null,
          ...change,
          ...values,
        } as never),
      );
    let applied: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      applied = vi.spyOn(AssetService.prototype, 'updateSpaceDetails').mockResolvedValue();
      mocks.albumUser.getUndoneChangeIds.mockResolvedValue(new Set());
      mocks.albumUser.renameLinkedPerson.mockResolvedValue();
      mocks.user.get.mockResolvedValue(UserFactory.create());
      saved({});
    });

    afterEach(() => applied.mockRestore());

    it('lets an editor change an item’s date for everyone, on the owner’s item, keeping the old value', async () => {
      const { space, editor } = spaceWith();
      inSpace(assetId);
      currently({ dateTimeOriginal: new Date('2026-08-14T10:00:00.000Z'), timeZone: 'UTC', description: 'Beach' });

      const change = await sut.updateAsset(AuthFactory.create(editor), space.id, assetId, {
        dateTimeOriginal: '2026-08-15T10:00:00.000Z',
      });

      expect(applied).toHaveBeenCalledWith(assetOwnerId, assetId, { dateTimeOriginal: '2026-08-15T10:00:00.000Z' });
      expect(mocks.albumUser.createSpaceChange).toHaveBeenCalledWith({
        albumId: space.id,
        actorId: editor.id,
        assetId,
        before: { dateTimeOriginal: '2026-08-14T10:00:00.000Z', timeZone: 'UTC' },
        after: { dateTimeOriginal: '2026-08-15T10:00:00.000Z' },
      });
      expect(change.canUndo).toBe(true);
    });

    it('refuses a viewer with 403 on every edit path', async () => {
      const { space, viewer } = spaceWith();
      const auth = AuthFactory.create(viewer);
      inSpace(assetId);

      await expect(sut.updateAsset(auth, space.id, assetId, { description: 'x' })).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      await expect(sut.renamePerson(auth, space.id, newUuid(), { name: 'Rosa' })).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      await expect(sut.undoChange(auth, space.id, newUuid())).rejects.toBeInstanceOf(ForbiddenException);
      expect(applied).not.toHaveBeenCalled();
      expect(mocks.albumUser.renameLinkedPerson).not.toHaveBeenCalled();
    });

    it('refuses an editor once the owner turns the switch off, but not the owner', async () => {
      const { space, editor, owner } = spaceWith(false);
      inSpace(assetId);
      currently({ description: 'Beach' });

      await expect(
        sut.updateAsset(AuthFactory.create(editor), space.id, assetId, { description: 'x' }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      await sut.updateAsset(AuthFactory.create(owner), space.id, assetId, { description: 'x' });
      expect(applied).toHaveBeenCalledTimes(1);
    });

    it('treats an item not visible in this space (Locked, sensitive, hidden or elsewhere) as not found', async () => {
      const { space, editor } = spaceWith();
      inSpace();

      await expect(
        sut.updateAsset(AuthFactory.create(editor), space.id, assetId, { description: 'x' }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(mocks.albumUser.filterVisibleSpaceAssetIds).toHaveBeenCalledWith(
        space.id,
        [assetId],
        expect.objectContaining({ excludeNsfw: true }),
        { inSpace: true },
      );
      expect(applied).not.toHaveBeenCalled();
    });

    it('only the owner changes the switch, and the members response says who may edit', async () => {
      const { space, editor, owner } = spaceWith();
      mocks.album.update.mockResolvedValue(getForAlbum(space) as never);
      mocks.albumUser.getInvitesForAlbum.mockResolvedValue([]);

      await expect(
        sut.updateSettings(AuthFactory.create(editor), space.id, { editorsCanEditDetails: false }),
      ).rejects.toBeInstanceOf(ForbiddenException);

      const result = await sut.updateSettings(AuthFactory.create(owner), space.id, { editorsCanEditDetails: false });
      expect(mocks.album.update).toHaveBeenCalledWith(space.id, { editorsCanEditDetails: false }, owner.id);
      expect(result).toEqual(expect.objectContaining({ editorsCanEditDetails: true, canEditDetails: true }));
      // FL-1743: still no email addresses on the roster
      expect(result.members.every(({ user }) => user.email === '')).toBe(true);

      const asEditorView = await sut.getMembers(AuthFactory.create(editor), space.id);
      expect(asEditorView.canEditDetails).toBe(true);
    });

    it('lets any member change only their own Show in my memories switch (FL-829)', async () => {
      const { space, editor } = spaceWith();
      mocks.albumUser.getInvitesForAlbum.mockResolvedValue([]);
      mocks.albumUser.getIncludeInMemories.mockResolvedValue(false);

      const result = await sut.updateSettings(AuthFactory.create(editor), space.id, { includeInMemories: false });

      expect(mocks.albumUser.setIncludeInMemories).toHaveBeenCalledWith(
        { albumId: space.id, userId: editor.id },
        false,
      );
      expect(mocks.album.update).not.toHaveBeenCalled();
      expect(result).toEqual(expect.objectContaining({ includeInMemories: false }));
    });

    it('names a linked person for the space only, and logs the old name', async () => {
      const { space, editor } = spaceWith();
      const linkId = newUuid();
      mocks.albumUser.getLinkedPerson.mockResolvedValue({
        id: linkId,
        albumId: space.id,
        personOwnerId: newUuid(),
        personGroupId: newUuid(),
        name: 'Emma',
        coverAssetId: null,
        createdAt: newDate(),
      });
      mocks.albumUser.getLinkedPeople.mockResolvedValue([]);
      mocks.albumUser.getLinkedPersonCounts.mockResolvedValue([]);
      mocks.user.getMetadata.mockResolvedValue([]);

      await sut.renamePerson(AuthFactory.create(editor), space.id, linkId, { name: 'Aunt Rosa' });

      expect(mocks.albumUser.renameLinkedPerson).toHaveBeenCalledWith(linkId, 'Aunt Rosa');
      expect(mocks.person.update).not.toHaveBeenCalled();
      expect(mocks.albumUser.createSpaceChange).toHaveBeenCalledWith(
        expect.objectContaining({ personLinkId: linkId, before: { name: 'Emma' }, after: { name: 'Aunt Rosa' } }),
      );
    });

    it('undo restores the previous value and logs a second change', async () => {
      const { space, editor } = spaceWith();
      const changeId = newUuid();
      inSpace(assetId);
      mocks.albumUser.getSpaceChange.mockResolvedValue({
        id: changeId,
        albumId: space.id,
        actorId: editor.id,
        assetId,
        personLinkId: null,
        before: { latitude: null, longitude: null },
        after: { latitude: 51.05, longitude: -114.07 },
        undoOfId: null,
        createdAt: newDate(),
      });
      currently({ latitude: 51.050001, longitude: -114.07 });

      await sut.undoChange(AuthFactory.create(editor), space.id, changeId);

      expect(applied).toHaveBeenCalledWith(assetOwnerId, assetId, { latitude: null, longitude: null });
      expect(mocks.albumUser.createSpaceChange).toHaveBeenCalledWith(
        expect.objectContaining({
          undoOfId: changeId,
          before: { latitude: 51.050001, longitude: -114.07 },
          after: { latitude: null, longitude: null },
        }),
      );
    });

    it('undoes a date in its own named time zone, whatever offset the new date was written with', async () => {
      const { space, editor } = spaceWith();
      const changeId = newUuid();
      inSpace(assetId);
      mocks.albumUser.getSpaceChange.mockResolvedValue({
        id: changeId,
        albumId: space.id,
        actorId: editor.id,
        assetId,
        personLinkId: null,
        before: { dateTimeOriginal: '2026-08-14T12:00:00.000+02:00', timeZone: 'Europe/Paris' },
        after: { dateTimeOriginal: '2026-08-15T10:00:00' },
        undoOfId: null,
        createdAt: newDate(),
      });
      currently({ dateTimeOriginal: new Date('2026-08-15T10:00:00.000Z'), timeZone: 'UTC+0' });

      await sut.undoChange(AuthFactory.create(editor), space.id, changeId);

      expect(applied).toHaveBeenCalledWith(assetOwnerId, assetId, {
        dateTimeOriginal: '2026-08-14T12:00:00.000+02:00',
        timeZone: 'Europe/Paris',
      });
    });

    it('answers 409 when another undo of the same change was recorded first', async () => {
      const { space, editor } = spaceWith();
      const changeId = newUuid();
      inSpace(assetId);
      mocks.albumUser.getSpaceChange.mockResolvedValue({
        id: changeId,
        albumId: space.id,
        actorId: editor.id,
        assetId,
        personLinkId: null,
        before: { description: 'Beach' },
        after: { description: 'Lake' },
        undoOfId: null,
        createdAt: newDate(),
      });
      currently({ description: 'Lake' });
      mocks.albumUser.createSpaceChange.mockRejectedValue(Object.assign(new Error('duplicate'), { code: '23505' }));

      await expect(sut.undoChange(AuthFactory.create(editor), space.id, changeId)).rejects.toBeInstanceOf(
        ConflictException,
      );
    });

    it('refuses to undo twice, or over a later change', async () => {
      const { space, editor } = spaceWith();
      const changeId = newUuid();
      inSpace(assetId);
      mocks.albumUser.getSpaceChange.mockResolvedValue({
        id: changeId,
        albumId: space.id,
        actorId: editor.id,
        assetId,
        personLinkId: null,
        before: { description: 'Beach' },
        after: { description: 'Lake' },
        undoOfId: null,
        createdAt: newDate(),
      });
      currently({ description: 'River' });
      const auth = AuthFactory.create(editor);

      await expect(sut.undoChange(auth, space.id, changeId)).rejects.toBeInstanceOf(ConflictException);
      mocks.albumUser.getUndoneChangeIds.mockResolvedValue(new Set([changeId]));
      await expect(sut.undoChange(auth, space.id, changeId)).rejects.toBeInstanceOf(ConflictException);
      expect(applied).not.toHaveBeenCalled();
    });

    it('lists only changes to items the reader can see, with undo for editors only', async () => {
      const { space, viewer, editor } = spaceWith();
      const hiddenId = newUuid();
      const change = (forAsset: string) => ({
        id: newUuid(),
        albumId: space.id,
        actorId: editor.id,
        assetId: forAsset,
        personLinkId: null,
        before: { description: 'a' },
        after: { description: 'b' },
        undoOfId: null,
        createdAt: newDate(),
      });
      mocks.albumUser.getSpaceChanges.mockResolvedValue([change(assetId), change(hiddenId)]);
      inSpace(assetId);

      const { changes } = await sut.getChanges(AuthFactory.create(viewer), space.id, {});
      expect(changes.map(({ assetId }) => assetId)).toEqual([assetId]);
      expect(changes[0].canUndo).toBe(false);
      expect(changes[0].actor?.email).toBe('');

      const forEditor = await sut.getChanges(AuthFactory.create(editor), space.id, {});
      expect(forEditor.changes[0].canUndo).toBe(true);
    });
  });

  describe('library sync', () => {
    const setupSpace = () => {
      const viewerId = newUuid();
      const space = AlbumFactory.from({ kind: AlbumKind.Space })
        .albumUser({ userId: viewerId, role: AlbumUserRole.Viewer })
        .build();
      const owner = space.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!.user;
      const viewer = space.albumUsers.find(({ user }) => user.id === viewerId)!.user;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set());
      mocks.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set([space.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(space));
      mocks.partnerOrigin.getSpaceCopySummary.mockResolvedValue({
        assetCount: 0,
        albumCount: 0,
        lockedCount: 0,
        editedCount: 0,
        cleanup: null,
      });
      return { space, owner, viewer };
    };

    it('lets any accepted member enable library sync and queues SharedSpaceSyncBackfill', async () => {
      const { space, viewer } = setupSpace();
      mocks.partnerOrigin.getSpaceSync.mockResolvedValueOnce(undefined).mockResolvedValueOnce({
        spaceId: space.id,
        userId: viewer.id,
        syncAlbums: true,
        state: PartnerBackfillState.Pending,
        cursor: null,
        total: 4,
        done: 0,
        version: 'v1',
      });
      mocks.partnerOrigin.countSpaceEligibleAssets.mockResolvedValue(4);

      const result = await sut.updateSync(AuthFactory.create(viewer), space.id, { enabled: true, syncAlbums: true });

      expect(mocks.partnerOrigin.startSpaceSync).toHaveBeenCalledWith(space.id, viewer.id, true, 4);
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.SharedSpaceSyncBackfill,
        data: { spaceId: space.id, userId: viewer.id },
      });
      expect(result.enabled).toBe(true);
      expect(result.syncAlbums).toBe(true);
      expect(result.backfill).toEqual({ state: PartnerBackfillState.Pending, total: 4, done: 0 });
    });

    it('queues linked album copies when enabling syncAlbums on an active sync, and stops album following when disabling syncAlbums', async () => {
      const { space, viewer } = setupSpace();
      const linkedAlbumId = newUuid();
      mocks.partnerOrigin.getSpaceSync
        .mockResolvedValueOnce({
          spaceId: space.id,
          userId: viewer.id,
          syncAlbums: false,
          state: PartnerBackfillState.Done,
          cursor: null,
          total: 2,
          done: 2,
          version: 'v1',
        })
        .mockResolvedValueOnce({
          spaceId: space.id,
          userId: viewer.id,
          syncAlbums: true,
          state: PartnerBackfillState.Done,
          cursor: null,
          total: 2,
          done: 2,
          version: 'v1',
        });
      mocks.partnerOrigin.getSpaceLinkedAlbumIds.mockResolvedValue([linkedAlbumId]);

      await sut.updateSync(AuthFactory.create(viewer), space.id, { enabled: true, syncAlbums: true });

      expect(mocks.partnerOrigin.updateSpaceSyncAlbums).toHaveBeenCalledWith(space.id, viewer.id, true);
      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        {
          name: JobName.SharedSpaceCopyAlbum,
          data: { spaceId: space.id, sourceAlbumId: linkedAlbumId, targetOwnerId: viewer.id },
        },
      ]);

      mocks.partnerOrigin.getSpaceSync
        .mockResolvedValueOnce({
          spaceId: space.id,
          userId: viewer.id,
          syncAlbums: true,
          state: PartnerBackfillState.Done,
          cursor: null,
          total: 2,
          done: 2,
          version: 'v1',
        })
        .mockResolvedValueOnce({
          spaceId: space.id,
          userId: viewer.id,
          syncAlbums: false,
          state: PartnerBackfillState.Done,
          cursor: null,
          total: 2,
          done: 2,
          version: 'v1',
        });

      await sut.updateSync(AuthFactory.create(viewer), space.id, { enabled: true, syncAlbums: false });
      expect(mocks.partnerOrigin.stopSpaceAlbumFollowing).toHaveBeenCalledWith(space.id, undefined, viewer.id);
    });

    it('stops sync and queues SharedSpaceRemoveCopies when removing synced copies', async () => {
      const { space, viewer } = setupSpace();
      mocks.partnerOrigin.getSpaceCopySummary.mockResolvedValue({
        assetCount: 6,
        albumCount: 1,
        lockedCount: 0,
        editedCount: 0,
        cleanup: {
          ownerId: viewer.id,
          targetId: space.id,
          state: CopyCleanupState.Pending,
          cursor: null,
          total: 6,
          done: 0,
        },
      });
      mocks.partnerOrigin.getSpaceCopyCleanup.mockResolvedValue(undefined);
      mocks.partnerOrigin.countSpaceCopyAssetsTotal.mockResolvedValue(6);

      const result = await sut.removeSyncedCopies(AuthFactory.create(viewer), space.id);

      expect(mocks.partnerOrigin.deleteSpaceSync).toHaveBeenCalledWith(space.id, viewer.id);
      expect(mocks.partnerOrigin.stopSpaceFollowing).toHaveBeenCalledWith(space.id, viewer.id);
      expect(mocks.partnerOrigin.startSpaceCopyCleanup).toHaveBeenCalledWith(viewer.id, space.id, 6);
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.SharedSpaceRemoveCopies,
        data: { ownerId: viewer.id, sharedSpaceId: space.id },
      });
      expect(result.copies.cleanup).toEqual({ state: CopyCleanupState.Pending, total: 6, done: 0 });
    });

    it('allows a contributor with an unlocked session to opt into syncing their Locked items and queues uncopied items for syncing members', async () => {
      const { space, owner, viewer } = setupSpace();
      const lockedAssetId = newUuid();
      mocks.partnerOrigin.isSpaceLockedSyncEnabled.mockResolvedValueOnce(false);
      mocks.partnerOrigin.getSpaceLockedSyncUserIds.mockResolvedValue([owner.id]);
      mocks.partnerOrigin.getSyncedSpaceUserIds.mockResolvedValue([owner.id, viewer.id]);
      mocks.partnerOrigin.getSpaceUncopiedAssetIdsForOwner.mockResolvedValue([lockedAssetId]);

      const result = await sut.updateSync(
        { ...AuthFactory.create(owner), session: { id: 'sess-1', hasElevatedPermission: true } },
        space.id,
        { shareLockedItems: true },
      );

      expect(mocks.partnerOrigin.setSpaceLockedSync).toHaveBeenCalledWith(space.id, owner.id, true);
      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        {
          name: JobName.SharedSpaceCopyAsset,
          data: { spaceId: space.id, sourceAssetId: lockedAssetId, targetOwnerId: viewer.id },
        },
      ]);
      expect(result.shareLockedItems).toBe(true);
      expect(result.lockedItemsShared).toBe(false);

      const viewerSync = await sut.getSync(AuthFactory.create(viewer), space.id);
      expect(viewerSync.shareLockedItems).toBe(false);
      expect(viewerSync.lockedItemsShared).toBe(true);
    });

    it('refuses shareLockedItems for a Viewer or when the contributor has a PIN and the session is not unlocked', async () => {
      const { space, owner, viewer } = setupSpace();
      await expect(sut.updateSync(AuthFactory.create(viewer), space.id, { shareLockedItems: true })).rejects.toThrow(
        ForbiddenException,
      );

      mocks.user.getForPinCode.mockResolvedValue({ pinCode: 'hashed-pin', password: null });
      mocks.asset.getStatistics.mockResolvedValue({ IMAGE: 0, VIDEO: 0, AUDIO: 0, OTHER: 0 } as never);
      await expect(
        sut.updateSync(
          { ...AuthFactory.create(owner), session: { id: 'sess-1', hasElevatedPermission: false } },
          space.id,
          { shareLockedItems: true },
        ),
        // the web app reads these words to ask for the PIN (`locked-access.ts`)
      ).rejects.toThrow('Unlock your session');
      expect(mocks.partnerOrigin.setSpaceLockedSync).not.toHaveBeenCalled();
    });
  });
});
