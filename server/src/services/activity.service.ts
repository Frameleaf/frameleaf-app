import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { Activity } from 'src/database.js';
import {
  ActivityCreateDto,
  ActivityDto,
  ActivityResponseDto,
  ActivitySearchDto,
  ActivityStatisticsResponseDto,
  ActivityUpdateDto,
  CommentDetails,
  MaybeDuplicate,
  ReactionLevel,
  ReactionType,
  mapActivity,
} from 'src/dtos/activity.dto.js';
import { mapMember } from 'src/dtos/user.dto.js';
import { Permission, SharedSpaceEventType } from 'src/enum.js';
import { BaseService } from 'src/services/base.service.js';
import { getHiddenContentQueryOptions, getOthersRulesQueryOptions } from 'src/utils/hidden-content.js';
import { getLockedVisibilityOptions } from 'src/utils/locked-visibility.js';
import {
  isSharedSpace,
  parseMentions,
  replyRecipient,
  requireMentionableMembers,
  requireReplyOnSameItem,
  requireSpaceMember,
} from 'src/utils/shared-space.js';

const buildViewerVisibilityFilters = (auth: AuthDto) => ({
  ...getHiddenContentQueryOptions(auth),
  ...getLockedVisibilityOptions(auth),
  ...getOthersRulesQueryOptions(auth),
});

@Injectable()
export class ActivityService extends BaseService {
  async getAll(auth: AuthDto, dto: ActivitySearchDto): Promise<ActivityResponseDto[]> {
    await this.requireAccess({ auth, permission: Permission.AlbumRead, ids: [dto.albumId] });

    const assetFilter = dto.level === ReactionLevel.ALBUM ? null : dto.assetId;
    const likedFilter = dto.type ? dto.type === ReactionType.LIKE : undefined;
    const rows = await this.activityRepository.search({
      userId: dto.userId,
      albumId: dto.albumId,
      assetId: assetFilter,
      isLiked: likedFilter,
      ...buildViewerVisibilityFilters(auth),
    });

    return this.withCommentDetails(rows);
  }

  async getStatistics(auth: AuthDto, dto: ActivityDto): Promise<ActivityStatisticsResponseDto> {
    await this.requireAccess({ auth, permission: Permission.AlbumRead, ids: [dto.albumId] });

    return this.activityRepository.getStatistics({
      albumId: dto.albumId,
      assetId: dto.assetId,
      ...buildViewerVisibilityFilters(auth),
    });
  }

  async create(auth: AuthDto, dto: ActivityCreateDto): Promise<MaybeDuplicate<ActivityResponseDto>> {
    await this.requireAccess({ auth, permission: Permission.ActivityCreate, ids: [dto.albumId] });

    const targetAssetId = dto.assetId ? dto.assetId.toLowerCase() : dto.assetId;
    if (targetAssetId) {
      dto.assetId = targetAssetId;
    }

    const isLike = dto.type === ReactionType.LIKE;
    const reactionKey = {
      userId: auth.user.id,
      albumId: dto.albumId,
      assetId: targetAssetId,
    };

    const existing = isLike ? await this.findExistingLike(auth, reactionKey) : undefined;
    if (existing) {
      return { duplicate: true, value: mapActivity(existing) };
    }

    const root = dto.parentId ? await this.getThreadRoot(auth, dto.albumId, dto.parentId) : undefined;
    if (root) {
      requireReplyOnSameItem(root, targetAssetId);
      reactionKey.assetId = root.assetId ?? undefined;
    } else if (targetAssetId) {
      await this.assertAssetInAlbum(auth, dto.albumId, targetAssetId);
    }

    const mentioned = parseMentions(dto.comment ?? '');
    const album = await this.albumRepository.getById(dto.albumId, { withAssets: false });
    if (mentioned.length > 0) {
      requireMentionableMembers(album ?? { kind: '', albumUsers: [] }, mentioned);
    }

    const entry = { ...reactionKey, isLiked: isLike, comment: isLike ? undefined : dto.comment };
    const created = root
      ? await this.activityRepository.createReply(entry, root.id)
      : await this.activityRepository.create(entry);
    if (!created) {
      throw new NotFoundException('Comment not found');
    }

    await this.albumUserRepository.createMentions(created.id, mentioned);
    if (album && isSharedSpace(album)) {
      await this.albumUserRepository.createSpaceEvent({
        albumId: dto.albumId,
        actorId: auth.user.id,
        type: root ? SharedSpaceEventType.Reply : isLike ? SharedSpaceEventType.Like : SharedSpaceEventType.Comment,
        activityId: created.id,
        ...(root && { targetUserId: root.userId }),
      });
    }
    await this.notifyMentioned(auth, created, mentioned);
    const answered = root && album ? replyRecipient(album, root, auth.user.id, mentioned) : null;
    if (root && answered) {
      await this.eventRepository.emit('SharedSpaceReply', {
        id: dto.albumId,
        assetId: created.assetId,
        activityId: created.id,
        parentActivityId: root.id,
        userId: answered,
        senderName: auth.user.name,
      });
    }
    await this.eventRepository.emit('HouseholdFeedComments', {
      albumId: dto.albumId,
      activityIds: [created.id],
      deleted: false,
    });

    return { duplicate: false, value: await this.mapWithDetails(created) };
  }

  /** Only its author may change what a comment says, while they can still see it in the album. */
  async update(auth: AuthDto, id: string, dto: ActivityUpdateDto): Promise<ActivityResponseDto> {
    await this.requireAccess({ auth, permission: Permission.ActivityUpdate, ids: [id] });
    const existing = await this.requireVisibleComment(auth, id, Permission.AlbumRead);

    const album = await this.albumRepository.getById(existing.albumId, { withAssets: false });
    if (!album) {
      throw new NotFoundException('Comment not found');
    }
    requireSpaceMember(album, auth.user.id);
    if (dto.comment === existing.comment) {
      return this.mapWithDetails(existing);
    }
    const mentioned = parseMentions(dto.comment);
    requireMentionableMembers(album, mentioned);

    const previous = new Set((await this.albumUserRepository.getMentions([id])).map(({ userId }) => userId));
    const updated = await this.activityRepository.update(id, { comment: dto.comment, editedAt: new Date() });
    await this.albumUserRepository.deleteMentions(id);
    await this.albumUserRepository.createMentions(id, mentioned);
    await this.notifyMentioned(
      auth,
      updated,
      mentioned.filter((userId) => !previous.has(userId)),
    );
    await this.eventRepository.emit('HouseholdFeedComments', {
      albumId: album.id,
      activityIds: [id],
      deleted: false,
    });
    return this.mapWithDetails(updated);
  }

  async like(auth: AuthDto, id: string): Promise<void> {
    await this.requireVisibleComment(auth, id, Permission.ActivityCreate);
    await this.activityRepository.likeComment(id, auth.user.id);
  }

  async unlike(auth: AuthDto, id: string): Promise<void> {
    await this.requireVisibleComment(auth, id, Permission.ActivityCreate);
    await this.activityRepository.unlikeComment(id, auth.user.id);
  }

  async delete(auth: AuthDto, id: string): Promise<void> {
    await this.requireAccess({ auth, permission: Permission.ActivityDelete, ids: [id] });

    const entry = await this.activityRepository.getById(id);
    const parentAlbum = entry ? await this.albumRepository.getById(entry.albumId, { withAssets: false }) : undefined;

    if (parentAlbum && isSharedSpace(parentAlbum)) {
      requireSpaceMember(parentAlbum, auth.user.id);
      const removedIds = await this.albumUserRepository.deleteCommentWithReplies(id);
      await this.eventRepository.emit('HouseholdFeedComments', {
        albumId: parentAlbum.id,
        activityIds: removedIds,
        deleted: true,
      });
      return;
    }

    await this.albumUserRepository.deleteCommentWithReplies(id);
  }

  /**
   * A comment this person may see, in an album they have `permission` for. Whatever is missing, the answer is "not
   * found", so a guessed id says nothing about a comment on an item they cannot see.
   */
  private async requireVisibleComment(auth: AuthDto, id: string, permission: Permission): Promise<Activity> {
    const [comment] = await this.activityRepository.search({
      id,
      isLiked: false,
      ...buildViewerVisibilityFilters(auth),
    });
    if (!comment || !(await this.checkAccess({ auth, permission, ids: [comment.albumId] })).has(comment.albumId)) {
      throw new NotFoundException('Comment not found');
    }
    return comment;
  }

  /** The top-level comment a reply joins: answering a reply joins that reply's thread, so threads stay one deep. */
  private async getThreadRoot(auth: AuthDto, albumId: string, parentId: string): Promise<Activity> {
    const answered = await this.requireVisibleComment(auth, parentId, Permission.ActivityCreate);
    if (answered.albumId !== albumId) {
      throw new NotFoundException('Comment not found');
    }
    const [thread] = await this.albumUserRepository.getCommentParents([answered.id]);
    return thread ? this.requireVisibleComment(auth, thread.parentActivityId, Permission.ActivityCreate) : answered;
  }

  private async notifyMentioned(auth: AuthDto, comment: Activity, mentioned: string[]): Promise<void> {
    const userIds = mentioned.filter((userId) => userId !== auth.user.id);
    if (userIds.length > 0) {
      await this.eventRepository.emit('SharedSpaceMention', {
        id: comment.albumId,
        assetId: comment.assetId,
        activityId: comment.id,
        userIds,
        senderName: auth.user.name,
      });
    }
  }

  private async mapWithDetails(activity: Activity): Promise<ActivityResponseDto> {
    const [mapped] = await this.withCommentDetails([activity]);
    return mapped;
  }

  private async withCommentDetails(rows: Activity[]): Promise<ActivityResponseDto[]> {
    const details = new Map<string, CommentDetails>(
      rows.filter(({ isLiked }) => !isLiked).map(({ id }) => [id, { mentions: [], likes: [] }]),
    );
    if (details.size > 0) {
      const ids = details.keys().toArray();
      const [parents, mentions, likes] = await Promise.all([
        this.albumUserRepository.getCommentParents(ids),
        this.activityRepository.getMentionedUsers(ids),
        this.activityRepository.getCommentLikes(ids),
      ]);
      for (const { activityId, parentActivityId } of parents) {
        details.get(activityId)!.parentId = parentActivityId;
      }
      for (const { activityId, ...user } of mentions) {
        details.get(activityId)!.mentions.push(mapMember(user));
      }
      for (const { activityId, ...user } of likes) {
        details.get(activityId)!.likes.push(mapMember(user));
      }
    }
    return rows.map((row) => mapActivity(row, details.get(row.id)));
  }

  private async findExistingLike(
    auth: AuthDto,
    key: { userId: string; albumId: string; assetId?: string },
  ): Promise<Activity | undefined> {
    const matches = await this.activityRepository.search({
      ...key,
      ...getHiddenContentQueryOptions(auth),
      includeLocked: true,
      assetId: key.assetId ?? null,
      isLiked: true,
    });
    return matches[0];
  }

  private async assertAssetInAlbum(auth: AuthDto, albumId: string, assetId: string): Promise<void> {
    // Check read permission before album membership so locked items are never revealed.
    await this.requireAccess({ auth, permission: Permission.AssetRead, ids: [assetId] });
    const memberAssets = await this.albumRepository.getAssetIds(albumId, [assetId]);
    if (!memberAssets.has(assetId)) {
      throw new BadRequestException('Asset is not in the album');
    }
  }
}
