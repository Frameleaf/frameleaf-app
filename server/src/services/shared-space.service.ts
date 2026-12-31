import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { DateTime } from 'luxon';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { HiddenContentQueryOptions } from 'src/utils/hidden-content.js';
import { AlbumResponseDto, mapAlbum } from 'src/dtos/album.dto.js';
import { UserVisibility, effectiveUserVisibility } from 'src/dtos/config.dto.js';
import {
  RecipientGroupCreateDto,
  RecipientGroupResponseDto,
  RecipientGroupUpdateDto,
  SharedSpaceActivityResponseDto,
  SharedSpaceActivitySearchDto,
  SharedSpaceAlbumLinkDto,
  SharedSpaceAlbumResponseDto,
  SharedSpaceAlbumsResponseDto,
  SharedSpaceAssetUpdateDto,
  SharedSpaceChangeResponseDto,
  SharedSpaceChangeSearchDto,
  SharedSpaceChangesResponseDto,
  SharedSpaceCommentCreateDto,
  SharedSpaceCommentResponseDto,
  SharedSpaceCommentSearchDto,
  SharedSpaceCommentUpdateDto,
  SharedSpaceCommentsResponseDto,
  SharedSpaceCreateDto,
  SharedSpaceEventResponseDto,
  SharedSpaceMemberResponseDto,
  SharedSpaceMembersResponseDto,
  SharedSpaceNewResponseDto,
  SharedSpacePeopleResponseDto,
  SharedSpacePersonLinkDto,
  SharedSpacePersonRenameDto,
  SharedSpacePersonResponseDto,
  SharedSpacePreviewResponseDto,
  SharedSpaceSettingsDto,
  SharedSpaceSyncResponseDto,
  SharedSpaceSyncUpdateDto,
} from 'src/dtos/shared-space.dto.js';
import { UserResponseDto, mapMember, mapUser } from 'src/dtos/user.dto.js';
import {
  AlbumKind,
  AlbumUserRole,
  AssetFileType,
  AssetVisibility,
  CacheControl,
  JobName,
  Permission,
  SharedSpaceEventType,
  UserAvatarColor,
} from 'src/enum.js';
import { RecipientGroup, SharedSpaceEvent, SharedSpaceInvite } from 'src/repositories/album-user.repository.js';
import { CopyCleanupState, PartnerBackfillState } from 'src/repositories/partner-origin.repository.js';
import { SharedSpaceChangeValue } from 'src/schema/tables/shared-space-change.table.js';
import { AssetService } from 'src/services/asset.service.js';
import { BaseService } from 'src/services/base.service.js';
import { LockedEncryptionService } from 'src/services/locked-encryption.service.js';
import {
  queueSharedSpaceAlbumCopies,
  startSharedSpaceSync,
  stopRemovedSpaceContentFollowing,
  stopSharedSpaceSync,
} from 'src/services/partner-copy.service.js';
import { requireEntityAccess } from 'src/utils/access.js';
import { sharedViewerCoverScope } from 'src/utils/cover-references.js';
import { asDateString, asDateTimeString, withDateTimeOffset } from 'src/utils/date.js';
import { FileDownloadResponse, getFilenameExtension } from 'src/utils/file.js';
import { everyOwnersRules, getOthersRulesQueryOptions, isSuppressedWhileLocked } from 'src/utils/hidden-content.js';
import { JXL_MIME_TYPE, JXL_VARIANT_FORMAT } from 'src/utils/jxl-variant.js';
import { mimeTypes } from 'src/utils/mime-types.js';
import { getPreferences } from 'src/utils/preferences.js';
import {
  type CommentThreadInfo,
  type SpaceLike,
  canDeleteSpaceComment,
  canEditSpaceComment,
  canEditSpaceDetails,
  canUnlink,
  isCommentEventType,
  isNewSpaceEvent,
  isSharedSpace,
  isSpaceMember,
  narrowSpaceEvent,
  parseMentions,
  replyRecipient,
  requireCommentDeleteRights,
  requireCommentEditRights,
  requireInvitableRole,
  requireLinkableAlbum,
  requireMentionableMembers,
  requireReplyOnSameItem,
  requireSharedSpace,
  requireSpaceContributor,
  requireSpaceDetailEditor,
  requireSpaceMember,
  requireSpaceOwner,
  requireUnlinkRights,
  spaceOwnerId,
  threadComments,
} from 'src/utils/shared-space.js';
import { readSpaceLinkedContent } from 'src/utils/space-content.js';
import { getSupporters } from 'src/utils/supporter.js';

/**
 * What every read of a shared space's content excludes.
 *
 * `excludeNsfw` drops media marked sensitive and, through the default
 * visibility filter the same queries apply, Locked media — for every owner, not
 * only the viewer. A space is shared by definition, so the panels err towards
 * the stricter reading: a member's sensitive photo is never counted, mapped,
 * used as somebody's face, or announced as "new" to anybody else, and it does
 * not shift a number either. Every query these options are handed is also
 * confined to the space's own assets, so nothing outside the space can reach a
 * panel in the first place. FL-446: likewise an item matching its owner's Locked rules (people, pets
 * and tags marked Locked) is left out of every panel, for every member; such items reach partners only.
 */
export const SPACE_CONTENT_OPTIONS: HiddenContentQueryOptions = { excludeNsfw: true, ...everyOwnersRules };

/** How many "new since your last visit" ids the client is given to filter a timeline with. */
const NEW_ASSET_LIMIT = 500;

/** FL-349: how many pictures the invitation preview shows. */
const PREVIEW_ASSET_LIMIT = 12;

/** How many feed events a page carries by default, and the most the unread count will inspect. */
const ACTIVITY_PAGE = 50;
const UNREAD_EVENT_LIMIT = 500;
/** A bound on the events one millisecond can add to a feed page (see `eventPage`). */
const MILLISECOND_EVENT_LIMIT = 1000;

/** FL-794: how many detail changes a list carries. */
const CHANGE_LIMIT = 100;

type SpaceChange = {
  id: string;
  createdAt: Date;
  actorId: string | null;
  assetId: string | null;
  personLinkId: string | null;
  before: SharedSpaceChangeValue;
  after: SharedSpaceChangeValue;
  undoOfId: string | null;
};

/** Whether two values of the same field are the same: dates by instant (offsets read as the server stores them), places to about a metre. */
const sameValue = (field: string, left: unknown, right: unknown): boolean => {
  if (field === 'dateTimeOriginal' && typeof left === 'string' && typeof right === 'string') {
    const instant = (value: string) =>
      DateTime.fromISO(withDateTimeOffset(value)!.split('[', 1)[0], { setZone: true, zone: 'UTC' }).toMillis();
    return instant(left) === instant(right);
  }
  if ((field === 'latitude' || field === 'longitude') && typeof left === 'number' && typeof right === 'number') {
    return Math.abs(left - right) < 1e-5;
  }
  // the zone travels with the date, which is compared by instant above
  return field === 'timeZone' || left === right;
};

/**
 * What one member may see of a space's media, for the feed and the comments.
 *
 * Their own hidden-content settings apply, and on top of them the space's
 * stricter reading: media marked sensitive is excluded even for a member who
 * has turned that off for their own library, exactly as the other panels do
 * with `SPACE_CONTENT_OPTIONS`. Locked media is excluded by the default
 * visibility filter the same queries apply, and another member's item that matches its owner's
 * Locked rules is never shown to them (FL-446).
 */
const spaceViewerOptions = (auth: AuthDto): HiddenContentQueryOptions =>
  auth.hiddenContent
    ? { hiddenContent: { ...auth.hiddenContent, includeNsfw: true }, ...getOthersRulesQueryOptions(auth) }
    : { ...SPACE_CONTENT_OPTIONS, ...getOthersRulesQueryOptions(auth) };

/** A comment with no thread row: top level, and no replies the caller can see. */
const TOP_LEVEL: CommentThreadInfo = { parentId: null, replyCount: 0 };

/** A per-request cache of user lookups, so a feed page names each person once. */
type UserMemo = { get: (userId: string | null) => Promise<UserResponseDto | null> };

/** What the comment endpoints need of an `activity` row. */
type CommentRow = {
  id: string;
  createdAt: Date;
  updatedAt: Date;
  userId: string | null;
  user: Parameters<typeof mapUser>[0];
  assetId: string | null;
  comment: string | null;
};

/**
 * Shared spaces (FL-55).
 *
 * A shared space is an album row with `kind = 'space'`, so everything about its
 * photos — membership, roles, activity, cover, download, sensitive and Locked
 * semantics — is the album behaviour, checked by the album access rules. This
 * service owns only the part a space adds: you are invited to a space, you see
 * what it exposes, and then you accept or decline.
 *
 * The invitation is not a membership. Until it is accepted the recipient has no
 * `album_user` row, so no access check, listing, sync feed or activity rule can
 * reach the space through it, and the preview below is the only thing they can
 * read. Its counts exclude media marked sensitive and Locked media, and the only
 * items it names (FL-349) are a dozen of the newest ones under that same rule,
 * whose small thumbnails alone open to the invitation; no file name, place,
 * person, original or other size does.
 */
@Injectable()
export class SharedSpaceService extends BaseService {
  /** FL-794: for the AssetService this builds by hand, as Nest gives one to its own (FL-721, see `BaseService.create`). */
  @Inject(LockedEncryptionService)
  private lockedEncryption!: LockedEncryptionService;

  /* ------------------------------------------------------------------------ */
  /* Named recipient shortcuts (FL-55)                                         */
  /* ------------------------------------------------------------------------ */

  /**
   * The owner's saved groups of people to invite together. Only ever the caller's own: a group, its
   * name and who is in it are never shown to anyone else, the people in it included.
   */
  async getRecipientGroups(auth: AuthDto): Promise<RecipientGroupResponseDto[]> {
    const [groups, users] = await Promise.all([
      this.albumUserRepository.getRecipientGroups(auth.user.id),
      this.loadVisibleRecipientUsers(auth),
    ]);
    return groups.map((group) => this.mapRecipientGroup(group, users));
  }

  /**
   * Save a named group. It is a shortcut only: nothing is shared and nobody is invited until the
   * owner applies it to a space and sends the invitations it proposes.
   */
  async createRecipientGroup(auth: AuthDto, dto: RecipientGroupCreateDto): Promise<RecipientGroupResponseDto> {
    const users = await this.loadVisibleRecipientUsers(auth);
    const userIds = this.recipientIds(auth, dto.userIds, users);
    const group = await this.albumUserRepository.createRecipientGroup(auth.user.id, dto.name, userIds);
    return this.mapRecipientGroup(group, users);
  }

  /**
   * Rename a group or change who is in it. Only the group changes: people already invited to or
   * members of a space keep exactly the access they have, and people added here are not invited
   * anywhere until the owner applies the group again.
   */
  async updateRecipientGroup(
    auth: AuthDto,
    id: string,
    dto: RecipientGroupUpdateDto,
  ): Promise<RecipientGroupResponseDto> {
    const users = await this.loadVisibleRecipientUsers(auth);
    const userIds = dto.userIds === undefined ? undefined : this.recipientIds(auth, dto.userIds, users);
    const group = await this.albumUserRepository.updateRecipientGroup(auth.user.id, id, { name: dto.name, userIds });
    if (!group) {
      throw new NotFoundException('Recipient group not found');
    }
    return this.mapRecipientGroup(group, users);
  }

  private async loadVisibleRecipientUsers(auth: AuthDto) {
    if (auth.user.isAdmin) {
      return this.userRepository.getList({ withDeleted: false });
    }
    const { server } = await this.getConfig({ withCache: false });
    const visibility = effectiveUserVisibility(server);
    if (visibility === UserVisibility.Everyone) {
      return this.userRepository.getList({ withDeleted: false });
    }
    if (visibility === UserVisibility.SharedWith) {
      return this.userRepository.getVisibleUsers(auth.user.id);
    }
    return [];
  }

  /** Delete a group. Nobody loses access to anything. */
  async deleteRecipientGroup(auth: AuthDto, id: string): Promise<void> {
    const deleted = await this.albumUserRepository.deleteRecipientGroup(auth.user.id, id);
    if (!deleted) {
      throw new NotFoundException('Recipient group not found');
    }
  }

  /** The people a group may hold: existing accounts other than the owner, each once. */
  private recipientIds(auth: AuthDto, ids: string[], users: { id: string }[]): string[] {
    const known = new Set(users.map(({ id }) => id));
    const wanted = [...new Set(ids)].filter((id) => id !== auth.user.id);
    if (wanted.some((id) => !known.has(id))) {
      throw new BadRequestException('Invalid user');
    }
    return wanted;
  }

  private mapRecipientGroup(group: RecipientGroup, users: Parameters<typeof mapUser>[0][]): RecipientGroupResponseDto {
    const byId = new Map(users.map((user) => [user.id, user]));
    return {
      id: group.id,
      name: group.name,
      users: group.userIds
        .map((id) => byId.get(id))
        .filter((user) => user !== undefined)
        .map((user) => mapMember(user))
        .sort((left, right) => left.name.localeCompare(right.name)),
      createdAt: asDateTimeString(group.createdAt),
      updatedAt: asDateTimeString(group.updatedAt),
    };
  }

  /** Every space this person has been invited to and has not answered. */
  async getInvitations(auth: AuthDto): Promise<SharedSpacePreviewResponseDto[]> {
    const invites = await this.albumUserRepository.getInvitesForUser(auth.user.id);
    const previews: SharedSpacePreviewResponseDto[] = [];
    for (const invite of invites) {
      const preview = await this.buildPreview(invite.albumId, invite, false);
      if (preview) {
        previews.push(preview);
      }
    }
    return previews;
  }

  /**
   * What the space exposes, for someone holding an invitation to it or already
   * in it. Anyone else is told nothing, including whether the space exists.
   */
  async getPreview(auth: AuthDto, id: string): Promise<SharedSpacePreviewResponseDto> {
    const invite = await this.albumUserRepository.getInvite({ albumId: id, userId: auth.user.id });
    const album = await this.albumRepository.getById(id, { withAssets: false }, auth.user.id);
    if (!album) {
      throw new NotFoundException('Shared space not found');
    }
    requireSharedSpace(album);

    const accepted = isSpaceMember(album, auth.user.id);
    if (!invite && !accepted) {
      throw new NotFoundException('Shared space not found');
    }

    const preview = await this.buildPreview(id, invite, accepted);
    if (!preview) {
      throw new NotFoundException('Shared space not found');
    }
    return preview;
  }

  /**
   * FL-349: the small thumbnail of one preview item, for someone holding an invitation to the space
   * (or already in it). Only the ids the preview lists right now are served, so this never opens the
   * rest of the space, the item's other sizes, its original or its file name; anything else is 404.
   */
  async getPreviewThumbnail(
    auth: AuthDto,
    id: string,
    assetId: string,
    negotiation?: { acceptsJxl?: boolean },
  ): Promise<FileDownloadResponse> {
    const invite = await this.albumUserRepository.getInvite({ albumId: id, userId: auth.user.id });
    const album = await this.albumRepository.getById(id, { withAssets: false }, auth.user.id);
    if (!album || !isSharedSpace(album) || (!invite && !isSpaceMember(album, auth.user.id))) {
      throw new NotFoundException('Shared space not found');
    }

    const previewIds = await this.albumRepository.getSpacePreviewAssetIds(id, PREVIEW_ASSET_LIMIT);
    if (!previewIds.includes(assetId)) {
      throw new NotFoundException('Preview item not found');
    }

    const { path } = await this.assetRepository.getForThumbnail(assetId, AssetFileType.Thumbnail, true);
    if (!path) {
      throw new NotFoundException('Preview item not found');
    }

    let servePath = path;
    let serveContentType = mimeTypes.lookup(path);
    let serveExtension = getFilenameExtension(path);
    if (negotiation?.acceptsJxl) {
      const config = await this.getConfig({ withCache: true });
      if (config.image.thumbnail.jxlVariant) {
        const variant = await this.assetFileRepository.getVariantByAssetFilePath(path, JXL_VARIANT_FORMAT);
        if (variant?.path && (await this.storageRepository.checkFileExists(variant.path))) {
          servePath = variant.path;
          serveContentType = JXL_MIME_TYPE;
          serveExtension = '.jxl';
        }
      }
    }

    return new FileDownloadResponse({
      fileName: `${assetId}_${AssetFileType.Thumbnail}${serveExtension}`,
      path: servePath,
      contentType: serveContentType,
      cacheControl: CacheControl.PrivateWithCache,
      vary: 'Accept',
    });
  }

  /**
   * Join the space with the role the owner offered. The invitation is the only
   * way in, so there is nothing to check beyond holding one: the role comes from
   * the stored invitation, never from the request.
   */
  async accept(auth: AuthDto, id: string): Promise<AlbumResponseDto> {
    const invite = await this.albumUserRepository.getInvite({ albumId: id, userId: auth.user.id });
    if (!invite) {
      throw new NotFoundException('No invitation to this shared space');
    }

    const album = await this.albumRepository.getById(id, { withAssets: false }, auth.user.id);
    if (!album) {
      throw new NotFoundException('Shared space not found');
    }
    requireSharedSpace(album);

    const accepted = await this.albumUserRepository.acceptInvite({ albumId: id, userId: auth.user.id });
    if (!accepted) {
      throw new NotFoundException('No invitation to this shared space');
    }

    await this.announceSubAlbumAccess(auth, accepted);

    const joined = await this.albumRepository.getById(id, { withAssets: false }, auth.user.id);
    if (!joined) {
      throw new NotFoundException('Shared space not found');
    }
    const userIds = joined.albumUsers.map(({ user }) => user.id);
    const lockedOwners = (await this.partnerOriginRepository.getSpaceLockedSyncUserIds(id)).filter(
      (ownerId) => ownerId !== auth.user.id,
    );
    for (const ownerId of lockedOwners) {
      await this.lockedEncryption.onPartnershipStarted(ownerId, auth.user.id);
    }
    await this.eventRepository.emit('AlbumUpdate', { id, userIds, recipientIds: [] });

    // the stored cover is the owner's: the new member gets the one they can open, as the album routes answer
    const coverId = joined.albumThumbnailAssetId;
    const covers = await this.albumRepository.getSharedViewerCovers(
      coverId ? [{ albumId: id, coverId }] : [],
      sharedViewerCoverScope(auth),
      spaceViewerOptions(auth),
    );
    return mapAlbum({ ...joined, albumThumbnailAssetId: covers.get(id) ?? null });
  }

  /** Decline the invitation. Nothing else changes and the owner keeps the space. */
  async decline(auth: AuthDto, id: string): Promise<void> {
    const invite = await this.albumUserRepository.getInvite({ albumId: id, userId: auth.user.id });
    if (!invite) {
      throw new NotFoundException('No invitation to this shared space');
    }
    await this.albumUserRepository.deleteInvite({ albumId: id, userId: auth.user.id });
  }

  /**
   * Who is in the space and who has been invited. Any member may see the roster —
   * they can already see each other on the album — but only the owner may change it.
   */
  async getMembers(auth: AuthDto, id: string): Promise<SharedSpaceMembersResponseDto> {
    await this.requireAccess({ auth, permission: Permission.AlbumRead, ids: [id] });
    const album = await this.albumRepository.getById(id, { withAssets: false }, auth.user.id);
    if (!album) {
      throw new NotFoundException('Shared space not found');
    }
    requireSharedSpace(album);

    const members: SharedSpaceMemberResponseDto[] = album.albumUsers.map(({ user, role }) => ({
      user: mapMember(user),
      role,
      pending: false,
    }));

    const invites = await this.albumUserRepository.getInvitesForAlbum(id);
    for (const invite of invites) {
      const user = await this.userRepository.get(invite.userId, {});
      if (!user) {
        continue;
      }
      members.push({
        user: mapMember(user),
        role: invite.role,
        pending: true,
        invitedAt: asDateTimeString(invite.createdAt),
      });
    }

    // supporter option (b): the "Supporter" tag beside each member who is one
    const isSupporter = await getSupporters(
      {
        systemMetadataRepository: this.systemMetadataRepository,
        frameleafUserLicenseRepository: this.frameleafUserLicenseRepository,
      },
      members.map(({ user }) => user.id),
    );
    const includeInMemories = await this.albumUserRepository.getIncludeInMemories(id, auth.user.id);
    return {
      members: members.map((member) => ({ ...member, supporter: isSupporter(member.user.id) })),
      editorsCanEditDetails: album.editorsCanEditDetails,
      canEditDetails: canEditSpaceDetails(album, auth.user.id),
      ...(includeInMemories !== undefined && { includeInMemories }),
    };
  }

  /**
   * Withdraw a pending invitation. Removing someone who has already joined is the
   * album's own remove-member endpoint; this only reaches people who never joined.
   */
  async removeInvitation(auth: AuthDto, id: string, userId: string): Promise<void> {
    await this.requireAccess({ auth, permission: Permission.AlbumRead, ids: [id] });
    const album = await this.albumRepository.getById(id, { withAssets: false }, auth.user.id);
    if (!album) {
      throw new NotFoundException('Shared space not found');
    }
    requireSharedSpace(album);
    requireSpaceOwner(album, auth.user.id);

    const invite = await this.albumUserRepository.getInvite({ albumId: id, userId });
    if (!invite) {
      throw new BadRequestException('No invitation to withdraw');
    }
    await this.albumUserRepository.deleteInvite({ albumId: id, userId });
  }

  /* ------------------------------------------------------------------ */
  /* The space page's panels (FL-55)                                     */
  /* ------------------------------------------------------------------ */

  /**
   * FL-2485: share several albums as one: a new space with them in it, and its invitations. All or nothing, so a
   * refusal half way leaves no space behind. The caller must own every album and none may be Locked; Locked items inside
   * are left out of every space and link by the reads themselves.
   */
  async create(auth: AuthDto, dto: SharedSpaceCreateDto): Promise<AlbumResponseDto> {
    if (auth.oauthApp) {
      throw new ForbiddenException('Connected apps can’t share, nest or make shared spaces');
    }
    const albumIds = [...new Set(dto.albumIds)];
    await this.requireAccess({ auth, permission: Permission.AlbumShare, ids: albumIds });
    const albums: { id: string; albumName: string }[] = [];
    for (const albumId of albumIds) {
      const album = await this.albumRepository.getById(albumId, { withAssets: false }, auth.user.id);
      if (!album) {
        throw new NotFoundException('Album not found');
      }
      requireLinkableAlbum(album, auth.user.id);
      albums.push(album);
    }

    const invited = new Map(
      (dto.albumUsers ?? []).filter(({ userId }) => userId !== auth.user.id).map(({ userId, role }) => [userId, role]),
    );
    for (const [userId, role] of invited) {
      requireInvitableRole(role);
      if (!(await this.userRepository.get(userId, {}))) {
        throw new BadRequestException('Invalid user');
      }
    }

    const { albums: preferences } = getPreferences(await this.userRepository.getMetadata(auth.user.id));
    const space = await this.albumUserRepository.createSpaceWithAlbums({
      name: dto.albumName,
      ownerId: auth.user.id,
      order: preferences.defaultAssetOrder,
      albums,
      invites: [...invited].map(([userId, role]) => ({ userId, role })),
    });

    for (const userId of invited.keys()) {
      await this.eventRepository.emit('AlbumInvite', {
        id: space.id,
        userId,
        senderId: auth.user.id,
        senderName: auth.user.name,
      });
    }
    return mapAlbum(space);
  }

  /** The albums in this space. */
  async getLinkedAlbums(auth: AuthDto, id: string): Promise<SharedSpaceAlbumsResponseDto> {
    const space = await this.requireSpaceMembership(auth, id);

    const links = await this.albumUserRepository.getLinkedAlbums(id);
    const counts = await this.albumUserRepository.getLinkedAlbumCounts(
      id,
      links.map(({ linkedAlbumId }) => linkedAlbumId),
      SPACE_CONTENT_OPTIONS,
    );
    const countById = new Map(counts.map((count) => [count.albumId, count]));

    // a member who linked several albums is looked up once
    const users = this.userMemo();
    const albums: SharedSpaceAlbumResponseDto[] = [];
    for (const link of links) {
      const count = countById.get(link.linkedAlbumId);
      albums.push({
        id: link.linkedAlbumId,
        albumName: link.linkedAlbumName,
        icon: link.linkedAlbumIcon,
        linkedBy: await users.get(link.linkedById),
        linkedAt: asDateTimeString(link.createdAt),
        assetCount: count?.assetCount ?? 0,
        thumbnailAssetId: count?.thumbnailAssetId ?? null,
        includeSubAlbums: link.includeSubAlbums,
        canUnlink: canUnlink(space, auth.user.id, link.linkedById),
      });
    }

    return { albums };
  }

  /**
   * Put one of the caller's own albums in the space, or change whether its sub-albums come along (FL-2070).
   *
   * The caller must be able to contribute to the space and own the album: from then on everyone in the space can view
   * it, so this is a share. No asset moves, a direct share of the album is untouched, and the album stays exactly where
   * its owner put it in their own tree.
   */
  async linkAlbum(
    auth: AuthDto,
    id: string,
    albumId: string,
    dto?: SharedSpaceAlbumLinkDto,
  ): Promise<SharedSpaceAlbumsResponseDto> {
    const space = await this.requireSpaceMembership(auth, id);
    requireSpaceContributor(space, auth.user.id);

    await this.requireAccess({ auth, permission: Permission.AlbumShare, ids: [albumId] });
    const album = await this.albumRepository.getById(albumId, { withAssets: false }, auth.user.id);
    if (!album) {
      throw new NotFoundException('Album not found');
    }
    requireLinkableAlbum(album, auth.user.id);

    const before = await this.albumUserRepository.getLinkedAlbum(id, albumId);
    const changes = await this.albumUserRepository.createLinkedAlbum({
      albumId: id,
      linkedAlbumId: albumId,
      userId: auth.user.id,
      // a collection has no items of its own, so sharing one always brings its albums
      includeSubAlbums:
        dto?.includeSubAlbums === undefined ? null : dto.includeSubAlbums || album.kind === AlbumKind.Collection,
    });
    await this.announceSubAlbumAccess(auth, changes);
    const sharesNow = dto?.includeSubAlbums !== undefined && before?.includeSubAlbums === null;
    if (!before || sharesNow) {
      await this.albumUserRepository.createSpaceEvent({
        albumId: id,
        actorId: auth.user.id,
        type: SharedSpaceEventType.AlbumLinked,
        subject: album.albumName,
      });
    }
    if (before?.includeSubAlbums) {
      // shared again without its sub-albums: copies of those stop following
      await stopRemovedSpaceContentFollowing({ partnerOrigin: this.partnerOriginRepository }, id);
    }
    await queueSharedSpaceAlbumCopies(
      { partnerOrigin: this.partnerOriginRepository, job: this.jobRepository },
      id,
      albumId,
    );

    return this.getLinkedAlbums(auth, id);
  }

  /** Take an album out of the space, with the access the space gave to it. Nothing is deleted. */
  async unlinkAlbum(auth: AuthDto, id: string, albumId: string): Promise<void> {
    const space = await this.requireSpaceMembership(auth, id);

    const link = await this.albumUserRepository.getLinkedAlbum(id, albumId);
    if (!link) {
      throw new NotFoundException('That album is not in this shared space');
    }
    requireUnlinkRights(space, auth.user.id, link.linkedById);

    await this.announceSubAlbumAccess(auth, await this.albumUserRepository.deleteLinkedAlbum(id, albumId));
    await stopRemovedSpaceContentFollowing({ partnerOrigin: this.partnerOriginRepository }, id);
    await this.albumUserRepository.createSpaceEvent({
      albumId: id,
      actorId: auth.user.id,
      type: SharedSpaceEventType.AlbumUnlinked,
      subject: link.linkedAlbumName,
    });
  }

  /* ------------------------------------------------------------------ */
  /* Per-member library sync for a shared space                          */
  /* ------------------------------------------------------------------ */

  async getSync(auth: AuthDto, id: string): Promise<SharedSpaceSyncResponseDto> {
    await this.requireSpaceMembership(auth, id);
    return this.buildSyncResponse(auth.user.id, id);
  }

  async updateSync(auth: AuthDto, id: string, dto: SharedSpaceSyncUpdateDto): Promise<SharedSpaceSyncResponseDto> {
    const space = await this.requireSpaceMembership(auth, id);

    if (dto.shareLockedItems !== undefined) {
      requireSpaceContributor(space, auth.user.id);
      if (dto.shareLockedItems) {
        await this.assertSessionUnlockedForLockedSharing(auth);
      }
      const wasEnabled = await this.partnerOriginRepository.isSpaceLockedSyncEnabled(id, auth.user.id);
      if (wasEnabled !== dto.shareLockedItems) {
        await this.partnerOriginRepository.setSpaceLockedSync(id, auth.user.id, dto.shareLockedItems);
        const syncedRecipients = (await this.partnerOriginRepository.getSyncedSpaceUserIds(id)).filter(
          (recipientId) => recipientId !== auth.user.id,
        );
        const memberRecipients = space.albumUsers
          .map(({ user }) => user.id)
          .filter((recipientId) => recipientId !== auth.user.id);
        const encryptionRecipients = [...new Set([...memberRecipients, ...syncedRecipients])];
        if (dto.shareLockedItems) {
          for (const recipientId of encryptionRecipients) {
            await this.lockedEncryption.onPartnershipStarted(auth.user.id, recipientId);
          }
          for (const recipientId of syncedRecipients) {
            const uncopied = await this.partnerOriginRepository.getSpaceUncopiedAssetIdsForOwner(
              id,
              auth.user.id,
              recipientId,
            );
            if (uncopied.length > 0) {
              await this.jobRepository.queueAll(
                uncopied.map((sourceAssetId) => ({
                  name: JobName.SharedSpaceCopyAsset as const,
                  data: { spaceId: id, sourceAssetId, targetOwnerId: recipientId },
                })),
              );
            }
          }
        } else {
          for (const recipientId of encryptionRecipients) {
            await this.lockedEncryption.onPartnershipEnded(auth.user.id, recipientId);
          }
        }
      }
    }

    if (dto.enabled !== undefined) {
      const existing = await this.partnerOriginRepository.getSpaceSync(id, auth.user.id);
      const lockedOwners = (await this.partnerOriginRepository.getSpaceLockedSyncUserIds(id)).filter(
        (ownerId) => ownerId !== auth.user.id,
      );
      if (!dto.enabled) {
        await stopSharedSpaceSync({ partnerOrigin: this.partnerOriginRepository }, id, auth.user.id);
        for (const ownerId of lockedOwners) {
          await this.lockedEncryption.onPartnershipEnded(ownerId, auth.user.id);
        }
      } else {
        const syncAlbums = dto.syncAlbums ?? existing?.syncAlbums ?? true;
        if (!existing || existing.state === PartnerBackfillState.Stopped) {
          await startSharedSpaceSync(
            { partnerOrigin: this.partnerOriginRepository, job: this.jobRepository },
            id,
            auth.user.id,
            syncAlbums,
          );
          for (const ownerId of lockedOwners) {
            await this.lockedEncryption.onPartnershipStarted(ownerId, auth.user.id);
          }
        } else if (existing.syncAlbums !== syncAlbums) {
          await this.partnerOriginRepository.updateSpaceSyncAlbums(id, auth.user.id, syncAlbums);
          if (syncAlbums) {
            const linkedAlbumIds = await this.partnerOriginRepository.getSpaceLinkedAlbumIds(id);
            if (linkedAlbumIds.length > 0) {
              await this.jobRepository.queueAll(
                linkedAlbumIds.map((sourceAlbumId) => ({
                  name: JobName.SharedSpaceCopyAlbum as const,
                  data: { spaceId: id, sourceAlbumId, targetOwnerId: auth.user.id },
                })),
              );
            }
          } else {
            await this.partnerOriginRepository.stopSpaceAlbumFollowing(id, undefined, auth.user.id);
          }
        }
      }
    }

    return this.buildSyncResponse(auth.user.id, id);
  }

  private async assertSessionUnlockedForLockedSharing(auth: AuthDto): Promise<void> {
    if (auth.session?.hasElevatedPermission) {
      return;
    }
    const pinRecord = await this.userRepository.getForPinCode(auth.user.id);
    const lockedStats = await this.assetRepository.getStatistics(auth.user.id, {
      visibility: AssetVisibility.Locked,
    });
    const hasLockedItems = Object.values(lockedStats).some((total) => Number(total) > 0);
    if (pinRecord.pinCode || hasLockedItems) {
      throw new ForbiddenException('Unlock your session before sharing Locked items');
    }
  }

  async removeSyncedCopies(auth: AuthDto, id: string): Promise<SharedSpaceSyncResponseDto> {
    await this.requireSpaceMembership(auth, id);
    const summary = await this.partnerOriginRepository.getSpaceCopySummary(auth.user.id, id);
    if (summary.lockedCount > 0 && !auth.session?.hasElevatedPermission) {
      const credentials = await this.userRepository.getForPinCode(auth.user.id);
      if (credentials.pinCode) {
        throw new ForbiddenException('Unlock your session before removing Locked copies');
      }
    }

    await stopSharedSpaceSync({ partnerOrigin: this.partnerOriginRepository }, id, auth.user.id);
    const lockedOwners = (await this.partnerOriginRepository.getSpaceLockedSyncUserIds(id)).filter(
      (ownerId) => ownerId !== auth.user.id,
    );
    for (const ownerId of lockedOwners) {
      await this.lockedEncryption.onPartnershipEnded(ownerId, auth.user.id);
    }

    const existingCleanup = await this.partnerOriginRepository.getSpaceCopyCleanup(auth.user.id, id);
    if (
      existingCleanup &&
      (existingCleanup.state === CopyCleanupState.Pending || existingCleanup.state === CopyCleanupState.Running)
    ) {
      await this.jobRepository.queue({
        name: JobName.SharedSpaceRemoveCopies,
        data: { ownerId: auth.user.id, sharedSpaceId: id },
      });
      return this.buildSyncResponse(auth.user.id, id);
    }

    const total = await this.partnerOriginRepository.countSpaceCopyAssetsTotal(auth.user.id, id);
    await this.partnerOriginRepository.startSpaceCopyCleanup(auth.user.id, id, total);
    await this.jobRepository.queue({
      name: JobName.SharedSpaceRemoveCopies,
      data: { ownerId: auth.user.id, sharedSpaceId: id },
    });
    return this.buildSyncResponse(auth.user.id, id);
  }

  private async buildSyncResponse(userId: string, spaceId: string): Promise<SharedSpaceSyncResponseDto> {
    const [sync, copies, lockedOwnerIds] = await Promise.all([
      this.partnerOriginRepository.getSpaceSync(spaceId, userId),
      this.partnerOriginRepository.getSpaceCopySummary(userId, spaceId),
      this.partnerOriginRepository.getSpaceLockedSyncUserIds(spaceId),
    ]);
    const enabled = Boolean(sync && sync.state !== PartnerBackfillState.Stopped);
    const shareLockedItems = lockedOwnerIds.includes(userId);
    const lockedItemsShared = lockedOwnerIds.some((id) => id !== userId);
    return {
      enabled,
      syncAlbums: sync ? sync.syncAlbums : true,
      shareLockedItems,
      lockedItemsShared,
      backfill: enabled && sync ? { state: sync.state, total: sync.total, done: sync.done } : null,
      copies: {
        assetCount: copies.assetCount,
        albumCount: copies.albumCount,
        lockedCount: copies.lockedCount,
        editedCount: copies.editedCount,
        cleanup: copies.cleanup
          ? { state: copies.cleanup.state, total: copies.cleanup.total, done: copies.cleanup.done }
          : null,
      },
    };
  }

  /**
   * The people panel: who this space has been told about, and who the caller
   * could tell it about next.
   *
   * The two halves are deliberately asymmetric. `linked` is what members have
   * published into the space and carries only the space's own identity for
   * somebody — a name, a picture already in the space and a count. `candidates`
   * is the caller's *own* people, seen on the space's assets: their own library,
   * their own names, disclosed to nobody. There is no third list of "people
   * other members have in their libraries", because that would be exactly the
   * disclosure this shape exists to avoid.
   */
  async getPeople(auth: AuthDto, id: string): Promise<SharedSpacePeopleResponseDto> {
    const space = await this.requireSpaceMembership(auth, id);

    const links = await this.albumUserRepository.getLinkedPeople(id);
    const counts = await this.albumUserRepository.getLinkedPersonCounts(
      id,
      links.map(({ personGroupId }) => personGroupId),
      SPACE_CONTENT_OPTIONS,
    );
    const countByGroup = new Map(counts.map(({ personGroupId, assetCount }) => [personGroupId, assetCount]));

    // a member who linked several people is looked up once
    const users = this.userMemo();
    const linked: SharedSpacePersonResponseDto[] = [];
    for (const link of links) {
      const linkedBy = await users.get(link.personOwnerId);
      if (!linkedBy) {
        continue;
      }
      linked.push({
        id: link.id,
        name: link.name,
        coverAssetId: link.coverAssetId,
        assetCount: countByGroup.get(link.personGroupId) ?? 0,
        linkedBy,
        linkedAt: asDateTimeString(link.createdAt),
        canUnlink: canUnlink(space, auth.user.id, link.personOwnerId),
      });
    }

    // ACCOUNT-P2: suggestions only for an account that turned "Suggest matching people in shared Spaces" on
    const { people } = getPreferences((await this.userRepository.getMetadata(auth.user.id)) ?? []);
    if (!people.suggestInSpaces) {
      return { linked, candidates: [] };
    }

    const alreadyLinked = new Set(
      links.filter(({ personOwnerId }) => personOwnerId === auth.user.id).map(({ personGroupId }) => personGroupId),
    );
    const candidates = await this.albumUserRepository.getSpacePersonCandidates(id, auth.user.id, SPACE_CONTENT_OPTIONS);

    return {
      linked,
      candidates: candidates
        .filter(
          ({ personGroupId }) =>
            !alreadyLinked.has(personGroupId) && !isSuppressedWhileLocked(auth, 'person', personGroupId),
        )
        .map((candidate) => ({
          id: candidate.personGroupId,
          name: candidate.name,
          birthDate: asDateString(candidate.birthDate),
          thumbnailPath: candidate.thumbnailPath,
          isHidden: candidate.isHidden,
          isFavorite: candidate.isFavorite,
          color: candidate.color ?? undefined,
          updatedAt: asDateTimeString(candidate.updatedAt),
        })),
    };
  }

  /**
   * Publish one of the caller's own people into the space.
   *
   * The person must be theirs: `getByGroupId` is scoped to the caller, so there
   * is no way to link somebody else's identity. What the space stores is a name
   * of its own — the caller's name for them by default, but theirs to change —
   * and a cover chosen from the assets already in the space. The caller's own
   * `person` row is not touched, and re-linking the same person rewrites this
   * link rather than creating a second one.
   */
  async linkPerson(auth: AuthDto, id: string, dto: SharedSpacePersonLinkDto): Promise<SharedSpacePeopleResponseDto> {
    const space = await this.requireSpaceMembership(auth, id);
    requireSpaceContributor(space, auth.user.id);

    await requireEntityAccess(
      this.accessRepository,
      { auth, permission: Permission.PersonRead, ids: [dto.personId] },
      'Person',
    );
    const person = await this.personRepository.getByGroupId({
      ownerId: auth.user.id,
      personGroupId: dto.personId,
    });
    if (!person) {
      throw new NotFoundException('Person not found');
    }

    const coverAssetId = await this.albumUserRepository.getLinkedPersonCoverAssetId(
      id,
      dto.personId,
      SPACE_CONTENT_OPTIONS,
    );

    const name = dto.name?.trim() || person.name;
    const personLink = await this.albumUserRepository.createLinkedPerson({
      albumId: id,
      personOwnerId: auth.user.id,
      personGroupId: dto.personId,
      name,
      coverAssetId,
    });
    await this.eventRepository.emit('HouseholdFeedPerson', { albumId: id, personLinkId: personLink.id });
    // The feed carries the space's own name for them, never the person's id or private name.
    await this.albumUserRepository.createSpaceEvent({
      albumId: id,
      actorId: auth.user.id,
      type: SharedSpaceEventType.PersonLinked,
      subject: name,
    });

    return this.getPeople(auth, id);
  }

  /**
   * Take a person back out of the space.
   *
   * This deletes the link row and nothing else. The person, their name, their
   * faces, every asset that shows them and the space's own contents are all
   * exactly as they were; the space simply stops naming that face.
   */
  async unlinkPerson(auth: AuthDto, id: string, linkId: string): Promise<void> {
    const space = await this.requireSpaceMembership(auth, id);

    const link = await this.albumUserRepository.getLinkedPerson(linkId);
    if (!link || link.albumId !== id) {
      throw new NotFoundException('That person is not linked into this shared space');
    }
    requireUnlinkRights(space, auth.user.id, link.personOwnerId);

    await this.albumUserRepository.deleteLinkedPerson(linkId);
    await this.eventRepository.emit('HouseholdFeedPerson', { albumId: id, personLinkId: linkId });
    await this.albumUserRepository.createSpaceEvent({
      albumId: id,
      actorId: auth.user.id,
      type: SharedSpaceEventType.PersonUnlinked,
      subject: link.name,
    });
  }

  /** What other members have added since this member last marked the space seen. */
  async getNew(auth: AuthDto, id: string): Promise<SharedSpaceNewResponseDto> {
    await this.requireSpaceMembership(auth, id);

    const visit = await this.albumUserRepository.getSpaceVisit({ albumId: id, userId: auth.user.id });
    const since = visit?.lastSeenAt;
    const args = { since, viewerId: auth.user.id };

    const [assetCount, assetIds] = await Promise.all([
      this.albumUserRepository.getSpaceNewAssetCount(id, args, SPACE_CONTENT_OPTIONS),
      this.albumUserRepository.getSpaceNewAssetIds(id, { ...args, take: NEW_ASSET_LIMIT }, SPACE_CONTENT_OPTIONS),
    ]);

    return {
      lastVisitedAt: visit ? asDateTimeString(visit.lastSeenAt) : null,
      assetCount,
      assetIds,
    };
  }

  /**
   * Mark the space seen, now.
   *
   * This is an explicit acknowledgement, not something loading the page does.
   * If opening a space cleared the badge, somebody who glanced at it on a phone
   * would lose the list of what they had not looked at yet.
   */
  async markVisited(auth: AuthDto, id: string): Promise<SharedSpaceNewResponseDto> {
    await this.requireSpaceMembership(auth, id);
    await this.albumUserRepository.setSpaceVisit({ albumId: id, userId: auth.user.id }, new Date());
    return this.getNew(auth, id);
  }

  /* ------------------------------------------------------------------ */
  /* Editors change details (FL-794)                                     */
  /* ------------------------------------------------------------------ */

  /**
   * The owner's switch: whether editors may name people and change items' date, place and description. And
   * (FL-829) each member's own switch: whether the space's items may appear in their memories.
   */
  async updateSettings(auth: AuthDto, id: string, dto: SharedSpaceSettingsDto): Promise<SharedSpaceMembersResponseDto> {
    const space = await this.requireSpaceMembership(auth, id);
    if (dto.editorsCanEditDetails !== undefined) {
      if (spaceOwnerId(space) !== auth.user.id) {
        throw new ForbiddenException("Only the shared space owner can change the space's settings");
      }
      await this.albumRepository.update(id, { editorsCanEditDetails: dto.editorsCanEditDetails }, auth.user.id);
    }
    if (dto.includeInMemories !== undefined) {
      await this.albumUserRepository.setIncludeInMemories({ albumId: id, userId: auth.user.id }, dto.includeInMemories);
    }
    return this.getMembers(auth, id);
  }

  /**
   * Change the date, place or description of an item in the space, for everyone who sees it. The caller
   * must be allowed to change details here, and the item must be in the space and visible to them, so a
   * Locked, sensitive or rule-hidden item is never reachable: it is not there as far as they know. Being
   * an editor of another space the item is in grants nothing here. The value replaced is kept, so the
   * change can be undone.
   */
  async updateAsset(
    auth: AuthDto,
    id: string,
    assetId: string,
    dto: SharedSpaceAssetUpdateDto,
  ): Promise<SharedSpaceChangeResponseDto> {
    const space = await this.requireSpaceMembership(auth, id);
    requireSpaceDetailEditor(space, auth.user.id);
    await this.requireVisibleSpaceAsset(auth, id, assetId);

    const after: SharedSpaceChangeValue = Object.fromEntries(
      Object.entries(dto).filter(([, value]) => value !== undefined),
    );
    const { ownerId, before } = await this.currentDetails(assetId, after);
    await BaseService.create(AssetService, this).updateSpaceDetails(ownerId, assetId, dto);
    const change = await this.albumUserRepository.createSpaceChange({
      albumId: id,
      actorId: auth.user.id,
      assetId,
      before,
      after,
    });
    return this.mapChange(change, { canEdit: true, undone: new Set(), users: this.userMemo() });
  }

  /**
   * Give a linked person the name the space uses for them, or correct it. The member's own person and
   * their own name for them are not touched: the name belongs to the space.
   */
  async renamePerson(
    auth: AuthDto,
    id: string,
    linkId: string,
    dto: SharedSpacePersonRenameDto,
  ): Promise<SharedSpacePeopleResponseDto> {
    const space = await this.requireSpaceMembership(auth, id);
    requireSpaceDetailEditor(space, auth.user.id);
    const link = await this.albumUserRepository.getLinkedPerson(linkId);
    if (!link || link.albumId !== id) {
      throw new NotFoundException('That person is not linked into this shared space');
    }

    await this.albumUserRepository.renameLinkedPerson(linkId, dto.name);
    await this.eventRepository.emit('HouseholdFeedPerson', { albumId: id, personLinkId: linkId });
    await this.albumUserRepository.createSpaceChange({
      albumId: id,
      actorId: auth.user.id,
      personLinkId: linkId,
      before: { name: link.name },
      after: { name: dto.name },
    });
    return this.getPeople(auth, id);
  }

  /**
   * The detail changes made in the space, newest first, or those to one item. A change to an item the
   * caller cannot see in the space is left out, like everything else about it.
   */
  async getChanges(auth: AuthDto, id: string, dto: SharedSpaceChangeSearchDto): Promise<SharedSpaceChangesResponseDto> {
    const space = await this.requireSpaceMembership(auth, id);
    const rows = await this.albumUserRepository.getSpaceChanges(id, { assetId: dto.assetId, take: CHANGE_LIMIT });
    const assetIds = [...new Set(rows.map(({ assetId }) => assetId).filter((assetId) => assetId !== null))];
    const visible = await this.albumUserRepository.filterVisibleSpaceAssetIds(id, assetIds, spaceViewerOptions(auth), {
      inSpace: true,
    });
    const shown = rows.filter(({ assetId }) => assetId === null || visible.has(assetId));
    const undone = await this.albumUserRepository.getUndoneChangeIds(shown.map(({ id }) => id));

    const options = { canEdit: canEditSpaceDetails(space, auth.user.id), undone, users: this.userMemo() };
    const changes: SharedSpaceChangeResponseDto[] = [];
    for (const change of shown) {
      changes.push(await this.mapChange(change, options));
    }
    return { changes };
  }

  /**
   * Put back what a change replaced, as a new change of its own. Only somebody allowed to change details
   * now may, and only while the value is still the one the change set: a later change is undone first.
   */
  async undoChange(auth: AuthDto, id: string, changeId: string): Promise<SharedSpaceChangeResponseDto> {
    const space = await this.requireSpaceMembership(auth, id);
    requireSpaceDetailEditor(space, auth.user.id);
    const change = await this.albumUserRepository.getSpaceChange(changeId);
    if (!change || change.albumId !== id) {
      throw new NotFoundException('Change not found');
    }
    if (change.assetId) {
      await this.requireVisibleSpaceAsset(auth, id, change.assetId);
    }
    const undone = await this.albumUserRepository.getUndoneChangeIds([changeId]);
    if (undone.has(changeId)) {
      throw new ConflictException('This change has already been undone');
    }
    if (!this.isUndoable(change)) {
      throw new BadRequestException('This change cannot be undone');
    }

    let current: SharedSpaceChangeValue;
    if (change.assetId) {
      const details = await this.currentDetails(change.assetId, change.after);
      current = details.before;
      this.requireUnchangedSince(change, current);
      const { dateTimeOriginal, timeZone, description, latitude, longitude } = change.before;
      await BaseService.create(AssetService, this).updateSpaceDetails(details.ownerId, change.assetId, {
        dateTimeOriginal: dateTimeOriginal ?? undefined,
        timeZone,
        description,
        latitude,
        longitude,
      });
    } else {
      const link = change.personLinkId
        ? await this.albumUserRepository.getLinkedPerson(change.personLinkId)
        : undefined;
      if (!link || link.albumId !== id) {
        throw new NotFoundException('That person is not linked into this shared space');
      }
      current = { name: link.name };
      this.requireUnchangedSince(change, current);
      await this.albumUserRepository.renameLinkedPerson(link.id, change.before.name ?? '');
      await this.eventRepository.emit('HouseholdFeedPerson', { albumId: id, personLinkId: link.id });
    }

    // ponytail: the undo is applied before it is recorded; two undos at the same moment both write the old
    // value back (harmless, it is the same value) but only one is recorded, the other answers 409.
    const reverted = await this.albumUserRepository
      .createSpaceChange({
        albumId: id,
        actorId: auth.user.id,
        assetId: change.assetId,
        personLinkId: change.personLinkId,
        before: current,
        after: change.before,
        undoOfId: change.id,
      })
      .catch((error: unknown) => {
        if ((error as { code?: string }).code === '23505') {
          throw new ConflictException('This change has already been undone');
        }
        throw error;
      });
    return this.mapChange(reverted, { canEdit: true, undone: new Set(), users: this.userMemo() });
  }

  /**
   * An item's owner and its current value of each field `fields` names. A date is given in the item's
   * own time zone; a place is null when the item has none.
   */
  private async currentDetails(assetId: string, fields: SharedSpaceChangeValue) {
    const asset = await this.assetRepository.getById(assetId, { exifInfo: true });
    if (!asset) {
      throw new NotFoundException('That item is not in this shared space');
    }
    const exif = asset.exifInfo;
    const taken = exif?.dateTimeOriginal ? new Date(exif.dateTimeOriginal) : null;
    const current: Required<Omit<SharedSpaceChangeValue, 'name' | 'timeZone'>> = {
      dateTimeOriginal: taken
        ? (DateTime.fromJSDate(taken, { zone: exif?.timeZone ?? 'UTC' }).toISO() ?? taken.toISOString())
        : null,
      description: exif?.description ?? '',
      latitude: exif?.latitude ?? null,
      longitude: exif?.longitude ?? null,
    };
    const before: SharedSpaceChangeValue = Object.fromEntries(
      Object.keys(fields)
        .filter((field) => field in current)
        .map((field) => [field, current[field as keyof typeof current]]),
    );
    if ('dateTimeOriginal' in fields) {
      before.timeZone = exif?.timeZone ?? null;
    }
    return { ownerId: asset.ownerId, before };
  }

  private requireUnchangedSince(change: SpaceChange, current: SharedSpaceChangeValue) {
    for (const [field, value] of Object.entries(change.after)) {
      if (!sameValue(field, current[field as keyof SharedSpaceChangeValue], value)) {
        throw new ConflictException('This was changed again since; undo the later change first');
      }
    }
  }

  /** A date can be changed but never removed, so a change that gave an item its first date stays. */
  private isUndoable(change: SpaceChange) {
    return change.assetId ? change.before.dateTimeOriginal !== null : change.personLinkId !== null;
  }

  private async mapChange(
    change: SpaceChange,
    { canEdit, undone, users }: { canEdit: boolean; undone: Set<string>; users: UserMemo },
  ): Promise<SharedSpaceChangeResponseDto> {
    const isUndone = undone.has(change.id);
    return {
      id: change.id,
      createdAt: asDateTimeString(change.createdAt),
      actor: await users.get(change.actorId),
      assetId: change.assetId,
      personLinkId: change.personLinkId,
      before: change.before,
      after: change.after,
      undoOfId: change.undoOfId,
      undone: isUndone,
      canUndo: canEdit && !isUndone && this.isUndoable(change),
    };
  }

  /* ------------------------------------------------------------------ */
  /* The activity feed (FL-55)                                           */
  /* ------------------------------------------------------------------ */

  /**
   * What happened in the space, newest first, as this member may see it.
   *
   * Every stored event is narrowed to the caller before it leaves: an asset
   * event keeps only the items they may see and that are still in the space,
   * a comment or like on an item they cannot see is dropped whole, and an
   * event with nothing visible left is not sent at all — so nothing about
   * Locked or sensitive media reaches a member through the feed, not even a
   * count. The unread count is computed the same way, over the events since
   * the caller's own last-seen marker, so it never counts what it would not
   * show.
   */
  async getActivity(
    auth: AuthDto,
    id: string,
    dto: SharedSpaceActivitySearchDto,
  ): Promise<SharedSpaceActivityResponseDto> {
    await this.requireSpaceMembership(auth, id);

    const take = dto.take ?? ACTIVITY_PAGE;
    const before = dto.before ? new Date(dto.before) : undefined;
    const visit = await this.albumUserRepository.getSpaceVisit({ albumId: id, userId: auth.user.id });
    const lastSeenAt = visit?.lastSeenAt;

    const [{ events: pageEvents, hasMore }, sinceVisit] = await Promise.all([
      this.eventPage(id, before, take),
      this.albumUserRepository.getSpaceEvents(id, { since: lastSeenAt, take: UNREAD_EVENT_LIMIT }),
    ]);

    const [visible, unread] = await Promise.all([
      this.narrowEvents(auth, id, pageEvents),
      this.narrowEvents(auth, id, sinceVisit),
    ]);

    const users = this.userMemo();
    const mentions = await this.mentionsByActivity(
      visible.filter(({ type }) => isCommentEventType(type)).map(({ activityId }) => activityId!),
    );
    const events: SharedSpaceEventResponseDto[] = [];
    for (const event of visible) {
      events.push({
        id: event.id,
        type: event.type,
        createdAt: asDateTimeString(event.createdAt),
        // FL-1012: a remote author by name, in the shape every member has: no email, no picture
        actor: event.remoteAuthorId
          ? {
              id: event.remoteAuthorId,
              name: event.remoteAuthorName ?? '',
              email: '',
              profileImagePath: '',
              avatarColor: UserAvatarColor.Primary,
              profileChangedAt: asDateTimeString(event.createdAt),
            }
          : await users.get(event.actorId),
        targetUser: await users.get(event.targetUserId),
        subject: event.subject,
        assetIds: event.assetIds,
        assetCount: event.assetCount,
        activityId: event.activityId,
        comment: isCommentEventType(event.type) ? event.activityComment : null,
        mentions: await this.mapMentions(mentions.get(event.activityId ?? '') ?? [], users),
      });
    }

    return {
      events,
      lastVisitedAt: visit ? asDateTimeString(visit.lastSeenAt) : null,
      unreadCount: unread.filter((event) => isNewSpaceEvent(event, auth.user.id, lastSeenAt)).length,
      hasMore,
    };
  }

  /* ------------------------------------------------------------------ */
  /* Comments on the space and its items (FL-55)                         */
  /* ------------------------------------------------------------------ */

  /**
   * The comments on one item in the space, or on the space itself. Oldest first,
   * flat: a reply names its top-level comment in `parentId`, and a top-level
   * comment carries how many replies the caller can see.
   */
  async getComments(
    auth: AuthDto,
    id: string,
    dto: SharedSpaceCommentSearchDto,
  ): Promise<SharedSpaceCommentsResponseDto> {
    const space = await this.requireSpaceMembership(auth, id);
    if (dto.assetId) {
      await this.requireVisibleSpaceAsset(auth, id, dto.assetId);
    }

    const rows = await this.activityRepository.search({
      albumId: id,
      assetId: dto.assetId ?? null,
      isLiked: false,
      ...spaceViewerOptions(auth),
    });
    const ids = rows.map(({ id }) => id);
    const [mentions, parents, likes] = await Promise.all([
      this.mentionsByActivity(ids),
      this.albumUserRepository.getCommentParents(ids),
      this.likesByActivity(ids),
    ]);
    const threads = threadComments(ids, parents);
    const users = this.userMemo();

    const comments: SharedSpaceCommentResponseDto[] = [];
    for (const row of rows) {
      comments.push({
        ...(await this.mapComment(
          space,
          auth,
          row,
          mentions.get(row.id) ?? [],
          users,
          threads.get(row.id) ?? TOP_LEVEL,
        )),
        likes: likes.get(row.id) ?? [],
      });
    }
    return { comments };
  }

  /**
   * Write a comment, on an item or on the space, or a reply to one.
   *
   * The comment is an `activity` row, so the album's own rule applies too:
   * commenting must be enabled on the space. The item, if any, must be one
   * the caller can see and that is in the space. Mentions are parsed from
   * `@{userId}` tokens, every one must name a current member, and each
   * mentioned member other than the author gets a notification through the
   * ordinary notification system.
   *
   * A reply (`parentId`) is stored under the top-level comment of the thread,
   * even when it answers another reply, and is on the same item as that
   * comment. It is announced in the feed as a reply, and the author of the
   * top-level comment is told — in the app only — unless that is the replier,
   * they have left the space, or the reply already mentions them.
   */
  async createComment(
    auth: AuthDto,
    id: string,
    dto: SharedSpaceCommentCreateDto,
  ): Promise<SharedSpaceCommentResponseDto> {
    const space = await this.requireSpaceMembership(auth, id);
    await this.requireAccess({ auth, permission: Permission.ActivityCreate, ids: [id] });

    const root = dto.parentId ? await this.requireThreadRoot(auth, id, dto.parentId, dto.assetId) : null;
    const assetId = root ? root.assetId : (dto.assetId ?? null);
    if (!root && assetId) {
      await this.requireVisibleSpaceAsset(auth, id, assetId);
    }

    const mentioned = parseMentions(dto.comment);
    requireMentionableMembers(space, mentioned);

    const activity = await this.activityRepository.create({
      userId: auth.user.id,
      albumId: id,
      assetId,
      isLiked: false,
      comment: dto.comment,
    });

    if (root) {
      try {
        await this.albumUserRepository.createCommentThread({
          activityId: activity.id,
          parentActivityId: root.id,
          albumId: id,
        });
      } catch (error) {
        // Never leave a reply behind as a stray top-level comment.
        try {
          await this.activityRepository.delete(activity.id);
        } catch {
          // Keep the original error below; it is the one that explains what happened.
        }
        // The comment being answered was removed meanwhile: that is "not found", as for any comment that is gone.
        const parentStillThere = await this.activityRepository
          .getById(root.id)
          .then((found) => !!found)
          .catch(() => true);
        throw parentStillThere ? error : new NotFoundException('Comment not found');
      }
    }

    await this.albumUserRepository.createMentions(activity.id, mentioned);
    await this.albumUserRepository.createSpaceEvent(
      root
        ? {
            albumId: id,
            actorId: auth.user.id,
            type: SharedSpaceEventType.Reply,
            activityId: activity.id,
            targetUserId: root.userId,
          }
        : { albumId: id, actorId: auth.user.id, type: SharedSpaceEventType.Comment, activityId: activity.id },
    );
    await this.notifyMentioned(auth, id, assetId, activity.id, mentioned, []);
    await this.eventRepository.emit('HouseholdFeedComments', {
      albumId: id,
      activityIds: [activity.id],
      deleted: false,
    });

    const recipient = root ? replyRecipient(space, root, auth.user.id, mentioned) : null;
    if (root && recipient) {
      await this.eventRepository.emit('SharedSpaceReply', {
        id,
        assetId,
        activityId: activity.id,
        parentActivityId: root.id,
        userId: recipient,
        senderName: auth.user.name,
      });
    }

    return this.mapComment(space, auth, activity, mentioned, this.userMemo(), {
      parentId: root?.id ?? null,
      replyCount: 0,
    });
  }

  /** Change what a comment says. Only its author may; newly mentioned members are told. */
  async updateComment(
    auth: AuthDto,
    id: string,
    commentId: string,
    dto: SharedSpaceCommentUpdateDto,
  ): Promise<SharedSpaceCommentResponseDto> {
    const space = await this.requireSpaceMembership(auth, id);
    const existing = await this.requireSpaceComment(id, commentId);
    requireCommentEditRights(existing, auth.user.id);

    const mentioned = parseMentions(dto.comment);
    requireMentionableMembers(space, mentioned);

    const previous = (await this.albumUserRepository.getMentions([commentId])).map(({ userId }) => userId);
    const updated = await this.activityRepository.update(commentId, {
      comment: dto.comment,
      ...(dto.comment !== existing.comment && { editedAt: new Date() }),
    });
    await this.albumUserRepository.deleteMentions(commentId);
    await this.albumUserRepository.createMentions(commentId, mentioned);
    await this.notifyMentioned(auth, id, updated.assetId, commentId, mentioned, previous);
    await this.eventRepository.emit('HouseholdFeedComments', { albumId: id, activityIds: [commentId], deleted: false });

    // Editing never moves a comment between threads; report where it already is.
    const [[parent], replies] = await Promise.all([
      this.albumUserRepository.getCommentParents([commentId]),
      this.albumUserRepository.getCommentReplies([commentId]),
    ]);

    const comment = await this.mapComment(space, auth, updated, mentioned, this.userMemo(), {
      parentId: parent?.parentActivityId ?? null,
      replyCount: parent ? 0 : replies.length,
    });
    return { ...comment, likes: (await this.likesByActivity([commentId])).get(commentId) ?? [] };
  }

  /**
   * Remove a comment. Its author may, and so may a space owner or editor —
   * that is moderation. The mentions and the feed entry go with it, and so do
   * its replies: removing a top-level comment removes its whole thread.
   */
  async deleteComment(auth: AuthDto, id: string, commentId: string): Promise<void> {
    const space = await this.requireSpaceMembership(auth, id);
    const existing = await this.requireSpaceComment(id, commentId);
    requireCommentDeleteRights(space, existing, auth.user.id);

    const removed = await this.albumUserRepository.deleteCommentWithReplies(commentId);
    await this.eventRepository.emit('HouseholdFeedComments', {
      albumId: id,
      activityIds: removed,
      deleted: true,
    });
  }

  /**
   * The top-level comment a reply joins.
   *
   * The comment being answered must be one of this space's comments, on an
   * item the caller can see (or on the space itself); anything else is "not
   * found", with the same answer whichever it was, so a guessed id says
   * nothing about a comment on an item the caller cannot see. Answering a reply
   * joins that reply's own thread, so threads stay one level deep.
   */
  private async requireThreadRoot(auth: AuthDto, spaceId: string, parentId: string, assetId: string | undefined) {
    const replied = await this.requireSpaceComment(spaceId, parentId);
    const [thread] = await this.albumUserRepository.getCommentParents([replied.id]);
    const root = thread ? await this.requireSpaceComment(spaceId, thread.parentActivityId) : replied;

    if (root.assetId) {
      const visible = await this.albumUserRepository.filterVisibleSpaceAssetIds(
        spaceId,
        [root.assetId],
        spaceViewerOptions(auth),
        { inSpace: true },
      );
      if (!visible.has(root.assetId)) {
        throw new NotFoundException('Comment not found');
      }
    }

    requireReplyOnSameItem(root, assetId);
    return root;
  }

  /**
   * One page of the feed, newest first. The next page is asked for with `before` set to the oldest
   * event's time, which clients only hold to the millisecond, so a page never ends inside a
   * millisecond: it carries every event of its last one (a few more than `take` at most), and the
   * next page starts strictly before it.
   */
  private async eventPage(spaceId: string, before: Date | undefined, take: number) {
    const page = await this.albumUserRepository.getSpaceEvents(spaceId, { before, take: take + 1 });
    if (page.length <= take) {
      return { events: page, hasMore: false };
    }
    const last = page[take - 1].createdAt.getTime();
    if (page[take].createdAt.getTime() !== last) {
      return { events: page.slice(0, take), hasMore: true };
    }
    const millisecond = await this.albumUserRepository.getSpaceEvents(spaceId, {
      from: new Date(last),
      before: new Date(last + 1),
      take: MILLISECOND_EVENT_LIMIT,
    });
    const shown = new Set(page.slice(0, take).map(({ id }) => id));
    const events = [...page.slice(0, take), ...millisecond.filter(({ id }) => !shown.has(id))];
    const older = await this.albumUserRepository.getSpaceEvents(spaceId, { before: new Date(last), take: 1 });
    return { events, hasMore: older.length > 0 };
  }

  /** Narrow a page of stored events to what this member may see, dropping what they may not. */
  private async narrowEvents(auth: AuthDto, spaceId: string, events: SharedSpaceEvent[]) {
    const options = spaceViewerOptions(auth);
    const inSpace = new Set<string>();
    const anywhere = new Set<string>();
    for (const event of events) {
      if (event.type === SharedSpaceEventType.AssetsRemoved) {
        for (const assetId of event.assetIds) {
          anywhere.add(assetId);
        }
      } else if (event.type === SharedSpaceEventType.AssetsAdded) {
        for (const assetId of event.assetIds) {
          inSpace.add(assetId);
        }
      } else if (event.activityAssetId) {
        inSpace.add(event.activityAssetId);
      }
    }

    const [visibleInSpace, visibleAnywhere] = await Promise.all([
      this.albumUserRepository.filterVisibleSpaceAssetIds(spaceId, [...inSpace], options, { inSpace: true }),
      this.albumUserRepository.filterVisibleSpaceAssetIds(spaceId, [...anywhere], options, { inSpace: false }),
    ]);

    return events
      .map((event) =>
        narrowSpaceEvent(event, event.type === SharedSpaceEventType.AssetsRemoved ? visibleAnywhere : visibleInSpace),
      )
      .filter((event): event is NonNullable<typeof event> => event !== null);
  }

  /** The item must be in the space and visible to this member, or it is not there as far as they know. */
  private async requireVisibleSpaceAsset(auth: AuthDto, spaceId: string, assetId: string) {
    const visible = await this.albumUserRepository.filterVisibleSpaceAssetIds(
      spaceId,
      [assetId],
      spaceViewerOptions(auth),
      { inSpace: true },
    );
    if (!visible.has(assetId)) {
      throw new NotFoundException('That item is not in this shared space');
    }
  }

  /** A comment of this space's, or 404: a like, or another album's comment, is not one. */
  private async requireSpaceComment(spaceId: string, commentId: string) {
    const activity = await this.activityRepository.getById(commentId);
    if (!activity || activity.albumId !== spaceId || activity.isLiked) {
      throw new NotFoundException('Comment not found');
    }
    return activity;
  }

  /** Tell the members newly named in a comment, never the author about themselves. */
  private async notifyMentioned(
    auth: AuthDto,
    spaceId: string,
    assetId: string | null,
    activityId: string,
    mentioned: string[],
    alreadyMentioned: string[],
  ) {
    const userIds = mentioned.filter((userId) => userId !== auth.user.id && !alreadyMentioned.includes(userId));
    if (userIds.length === 0) {
      return;
    }
    await this.eventRepository.emit('SharedSpaceMention', {
      id: spaceId,
      assetId,
      activityId,
      userIds,
      senderName: auth.user.name,
    });
  }

  private async likesByActivity(activityIds: string[]): Promise<Map<string, UserResponseDto[]>> {
    const byActivity = new Map<string, UserResponseDto[]>();
    for (const { activityId, ...user } of (await this.activityRepository.getCommentLikes(activityIds)) ?? []) {
      byActivity.set(activityId, [...(byActivity.get(activityId) ?? []), mapMember(user)]);
    }
    return byActivity;
  }

  private async mentionsByActivity(activityIds: string[]): Promise<Map<string, string[]>> {
    const byActivity = new Map<string, string[]>();
    for (const { activityId, userId } of await this.albumUserRepository.getMentions(activityIds)) {
      byActivity.set(activityId, [...(byActivity.get(activityId) ?? []), userId]);
    }
    return byActivity;
  }

  private async mapMentions(userIds: string[], users: UserMemo): Promise<UserResponseDto[]> {
    const mentions: UserResponseDto[] = [];
    for (const userId of userIds) {
      const user = await users.get(userId);
      if (user) {
        mentions.push(user);
      }
    }
    return mentions;
  }

  private async mapComment(
    space: SpaceLike,
    auth: AuthDto,
    row: CommentRow,
    mentionIds: string[],
    users: UserMemo,
    thread: CommentThreadInfo,
  ): Promise<SharedSpaceCommentResponseDto> {
    return {
      id: row.id,
      createdAt: asDateTimeString(row.createdAt),
      updatedAt: asDateTimeString(row.updatedAt),
      user: mapMember(row.user),
      assetId: row.assetId,
      comment: row.comment ?? '',
      mentions: await this.mapMentions(mentionIds, users),
      canEdit: canEditSpaceComment(row, auth.user.id),
      canDelete: canDeleteSpaceComment(space, row, auth.user.id),
      parentId: thread.parentId,
      replyCount: thread.replyCount,
    };
  }

  private userMemo(): UserMemo {
    const cache = new Map<string, Promise<UserResponseDto | null>>();
    return {
      get: (userId) => {
        if (!userId) {
          return Promise.resolve(null);
        }
        if (!cache.has(userId)) {
          cache.set(
            userId,
            this.userRepository.get(userId, {}).then((user) => (user ? mapMember(user) : null)),
          );
        }
        return cache.get(userId)!;
      },
    };
  }

  /**
   * Every panel starts here: this must be a shared space, and the caller must
   * be in it. Holding an invitation is not enough — the preview is all an
   * invitation gets — and neither is a shared link, which is never a member.
   */
  private async requireSpaceMembership(auth: AuthDto, id: string) {
    await this.requireAccess({ auth, permission: Permission.AlbumRead, ids: [id] });
    const album = await this.albumRepository.getById(id, { withAssets: false }, auth.user.id);
    if (!album) {
      throw new NotFoundException('Shared space not found');
    }
    requireSharedSpace(album);
    requireSpaceMember(album, auth.user.id);
    return album;
  }

  /**
   * The safe summary. Counts and dates come from the album metadata query with
   * `excludeNsfw`, which also drops Locked media through the default visibility
   * filter, so a sensitive item never appears in, and never shifts, what a
   * recipient is shown.
   */
  private async buildPreview(
    id: string,
    invite: SharedSpaceInvite | undefined,
    accepted: boolean,
  ): Promise<SharedSpacePreviewResponseDto | null> {
    const album = await this.albumRepository.getById(id, { withAssets: false });
    if (!album) {
      return null;
    }

    const ownerId = spaceOwnerId(album);
    const owner = album.albumUsers.find(({ user }) => user.id === ownerId)?.user;
    if (!owner) {
      return null;
    }

    const [metadata] = await this.albumRepository.getMetadataForIds([id], SPACE_CONTENT_OPTIONS);
    // FL-2302: what joining brings, as the space's tile and page count it after joining: its own items and
    // those of the albums linked into it.
    const linked = await readSpaceLinkedContent(this.albumUserRepository, id, SPACE_CONTENT_OPTIONS);
    const invitedBy = invite?.invitedById ? ((await this.userRepository.get(invite.invitedById, {})) ?? null) : null;

    return {
      id: album.id,
      albumName: album.albumName,
      description: album.description ?? '',
      icon: album.icon,
      owner: mapMember(owner),
      invitedBy: invitedBy ? mapMember(invitedBy) : null,
      role: invite?.role ?? AlbumUserRole.Viewer,
      invitedAt: asDateTimeString(invite?.createdAt ?? album.createdAt),
      accepted,
      memberCount: album.albumUsers.length,
      assetCount: (metadata?.assetCount ?? 0) + linked.assetCount,
      startDate: asDateTimeString(metadata?.startDate ?? undefined),
      endDate: asDateTimeString(metadata?.endDate ?? undefined),
      previewAssetIds: await this.albumRepository.getSpacePreviewAssetIds(id, PREVIEW_ASSET_LIMIT),
    };
  }
}
