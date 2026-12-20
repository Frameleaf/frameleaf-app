import { BadRequestException, Injectable } from '@nestjs/common';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { Activity } from 'src/database.js';
import {
  ActivityCreateDto,
  ActivityDto,
  ActivityResponseDto,
  ActivitySearchDto,
  ActivityStatisticsResponseDto,
  MaybeDuplicate,
  ReactionLevel,
  ReactionType,
  mapActivity,
} from 'src/dtos/activity.dto.js';
import { Permission, SharedSpaceEventType } from 'src/enum.js';
import { BaseService } from 'src/services/base.service.js';
import { getHiddenContentQueryOptions, getOthersRulesQueryOptions } from 'src/utils/hidden-content.js';
import { getLockedVisibilityOptions } from 'src/utils/locked-visibility.js';
import { isSharedSpace, requireSpaceMember } from 'src/utils/shared-space.js';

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

    return rows.map((row) => mapActivity(row));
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

    if (targetAssetId) {
      await this.assertAssetInAlbum(auth, dto.albumId, targetAssetId);
    }

    const created = await this.activityRepository.create({
      ...reactionKey,
      isLiked: isLike,
      comment: isLike ? undefined : dto.comment,
    });

    await this.emitSharedSpaceReaction(auth, dto.albumId, created);
    await this.eventRepository.emit('HouseholdFeedComments', {
      albumId: dto.albumId,
      activityIds: [created.id],
      deleted: false,
    });

    return { duplicate: false, value: mapActivity(created) };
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

    await this.activityRepository.delete(id);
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

  private async emitSharedSpaceReaction(auth: AuthDto, albumId: string, record: Activity): Promise<void> {
    const album = await this.albumRepository.getById(albumId, { withAssets: false });
    if (!album || !isSharedSpace(album)) {
      return;
    }

    await this.albumUserRepository.createSpaceEvent({
      albumId,
      actorId: auth.user.id,
      type: record.isLiked ? SharedSpaceEventType.Like : SharedSpaceEventType.Comment,
      activityId: record.id,
    });
  }
}
