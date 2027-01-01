import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Insertable } from 'kysely';
import { isEqual } from 'lodash-es';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { TagMergeResult, TagSearchOptions } from 'src/repositories/tag.repository.js';
import type { SavedSearch } from 'src/types.js';
import { OnJob } from 'src/decorators.js';
import { BulkIdResponseDto, BulkIdsDto } from 'src/dtos/asset-ids.response.dto.js';
import {
  TagBulkAssetsDto,
  TagBulkAssetsResponseDto,
  TagCreateDto,
  TagMergeDto,
  TagResponseDto,
  TagSearchDto,
  TagStatisticsResponseDto,
  TagUpdateDto,
  TagUpsertDto,
  mapTag,
} from 'src/dtos/tag.dto.js';
import { AssetVisibility, JobName, JobStatus, Permission, QueueName, UserMetadataKey } from 'src/enum.js';
import { costReusedRead } from 'src/queue/coalesced-task.js';
import { AssetOriginField } from 'src/repositories/partner-origin.repository.js';
import { TagAssetTable } from 'src/schema/tables/tag-asset.table.js';
import { BaseService } from 'src/services/base.service.js';
import { recordAssetEdit } from 'src/services/partner-copy.service.js';
import { isGranted, requireEntityAccess } from 'src/utils/access.js';
import { addAssets, removeAssets } from 'src/utils/asset.util.js';
import { asDateTimeString } from 'src/utils/date.js';
import { getHiddenContentQueryOptions } from 'src/utils/hidden-content.js';
import { getLockedOwnerId } from 'src/utils/locked.js';
import {
  type FrameleafUserPreferences,
  changesSyncVisibility,
  getPreferences,
  getPreferencesPartial,
} from 'src/utils/preferences.js';
import { upsertTags } from 'src/utils/tag.js';

const extractSucceededIds = (results: BulkIdResponseDto[]): string[] =>
  results.filter((entry) => entry.success).map((entry) => entry.id);

const uniqueAssetIds = (rows: { assetId: string }[]): string[] => [...new Set(rows.map((row) => row.assetId))];

/**
 * Rewrites user privacy suppression tag IDs and saved search payloads so merged tag IDs point to
 * their surviving targets. Returns `undefined` if nothing changed.
 */
export const followMergedTags = (
  preferences: FrameleafUserPreferences,
  merged: TagMergeResult['merged'],
): FrameleafUserPreferences | undefined => {
  const redirectMap = new Map(merged.map(({ id, targetId }) => [id.toLowerCase(), targetId]));

  const lookupTarget = (candidate: unknown): string | undefined =>
    typeof candidate === 'string' ? redirectMap.get(candidate.toLowerCase()) : undefined;

  const rewriteNode = (node: unknown): unknown => {
    if (Array.isArray(node)) {
      const mapped = node.map((element) => rewriteNode(element));
      return node.some((element) => lookupTarget(element)) ? [...new Set(mapped)] : mapped;
    }
    if (node && typeof node === 'object') {
      return Object.fromEntries(Object.entries(node).map(([key, value]) => [key, rewriteNode(value)]));
    }
    return lookupTarget(node) ?? node;
  };

  const { suppression } = preferences.privacy;
  const nextTagIds = rewriteNode(suppression.tagIds) as string[];
  const nextSavedSearches = preferences.savedSearches.map((saved) => ({
    ...saved,
    query: rewriteNode(saved.query) as SavedSearch['query'],
  }));

  if (isEqual(nextTagIds, suppression.tagIds) && isEqual(nextSavedSearches, preferences.savedSearches)) {
    return undefined;
  }

  return {
    ...preferences,
    privacy: {
      ...preferences.privacy,
      suppression: { ...suppression, tagIds: nextTagIds },
    },
    savedSearches: nextSavedSearches,
  };
};

@Injectable()
export class TagService extends BaseService {
  private readonly allTagReads = costReusedRead(
    async ({ userId, queryOptions }: { userId: string; queryOptions: TagSearchOptions }) => {
      const snapshot = await this.assetRepository.currentSnapshot?.().catch(() => {});
      const records = await this.tagRepository.getAll(userId, queryOptions);
      return { snapshot, records };
    },
    {
      factor: 2,
      minCostMs: 100,
      current: async ({ snapshot }) =>
        !!snapshot && (await this.assetRepository.timelineUnchangedSince?.(snapshot)) !== undefined,
    },
  );

  private readonly tagStatisticsReads = costReusedRead(
    async ({
      searchOptions,
      viewerOptions,
    }: {
      searchOptions: Parameters<TagService['searchRepository']['searchTagStatistics']>[0];
      viewerOptions: Parameters<TagService['searchRepository']['searchTagStatistics']>[1];
    }) => {
      const snapshot = await this.assetRepository.currentSnapshot?.().catch(() => {});
      const statistics = await this.searchRepository.searchTagStatistics(searchOptions, viewerOptions);
      return { snapshot, statistics };
    },
    {
      factor: 5,
      minCostMs: 100,
      current: async ({ snapshot }) =>
        !!snapshot && (await this.assetRepository.timelineUnchangedSince?.(snapshot)) !== undefined,
    },
  );

  async getAll(auth: AuthDto, { search, take }: Partial<TagSearchDto> = {}): Promise<TagResponseDto[]> {
    const queryOptions: TagSearchOptions = {
      ...getHiddenContentQueryOptions(auth),
      hideLocked: !getLockedOwnerId(auth),
      ...(search ? { search } : {}),
      ...(take ? { take } : {}),
    };
    const { records } = await this.allTagReads({ userId: auth.user.id, queryOptions });
    return records.map((record) => mapTag(record));
  }

  async getStatistics(auth: AuthDto): Promise<TagStatisticsResponseDto[]> {
    const { statistics } = await this.tagStatisticsReads({
      searchOptions: {
        ...getHiddenContentQueryOptions(auth),
        visibility: AssetVisibility.Timeline,
        lockedOwnerId: getLockedOwnerId(auth),
        hideLockedMotion: true,
        userIds: [auth.user.id],
        viewingUserId: auth.user.id,
      },
      viewerOptions: {
        viewerId: auth.user.id,
        suppressedTagIds: auth.hiddenContent?.tagIds ?? [],
      },
    });

    return statistics.map(({ tagId, startDate, endDate, ...metrics }) => ({
      id: tagId,
      ...metrics,
      startDate: asDateTimeString(startDate),
      endDate: asDateTimeString(endDate),
    }));
  }

  async get(auth: AuthDto, id: string): Promise<TagResponseDto> {
    await this.assertTagAccess(auth, Permission.TagRead, id);
    const record = await this.loadTagOrFail(id);
    return mapTag(record);
  }

  async create(auth: AuthDto, dto: TagCreateDto): Promise<TagResponseDto> {
    let parentTag;
    if (dto.parentId) {
      await this.requireAccess({ auth, permission: Permission.TagRead, ids: [dto.parentId] });
      parentTag = await this.tagRepository.get(dto.parentId);
      if (!parentTag) {
        throw new BadRequestException('Tag not found');
      }
    }

    const userId = auth.user.id;
    const fullPath = parentTag ? `${parentTag.value}/${dto.name}` : dto.name;
    const existing = await this.tagRepository.getByValue(userId, fullPath);
    if (existing) {
      return mapTag(existing);
    }

    try {
      const created = await this.tagRepository.create({
        userId,
        value: fullPath,
        color: dto.color,
        parentId: parentTag?.id,
      });
      return mapTag(created);
    } catch (error) {
      const concurrent = await this.tagRepository.getByValue(userId, fullPath);
      if (concurrent) {
        return mapTag(concurrent);
      }
      throw error;
    }
  }

  async update(auth: AuthDto, id: string, dto: TagUpdateDto): Promise<TagResponseDto> {
    await this.assertTagAccess(auth, Permission.TagUpdate, id);

    const { name, color, parentId } = dto;
    if (parentId) {
      await this.assertTagAccess(auth, Permission.TagRead, parentId);
    }

    if (name === undefined && parentId === undefined) {
      const updatedColorOnly = await this.tagRepository.update(id, { name, color, parentId });
      return mapTag(updatedColorOnly);
    }

    const { updatedTag, affectedAssetIds } = await this.partnerOriginRepository.withOwnerTagEdit(
      auth.user.id,
      async () => {
        const updatedTag = await this.tagRepository.update(id, { name, color, parentId });
        const affectedAssetIds = await this.tagRepository.getSubtreeAssetIds(id);
        await this.syncAssetTagsAndOverrides(affectedAssetIds, auth.user.id);
        return { updatedTag, affectedAssetIds };
      },
    );

    await this.propagateTagEdits(auth, affectedAssetIds);
    return mapTag(updatedTag);
  }

  async upsert(auth: AuthDto, dto: TagUpsertDto): Promise<TagResponseDto[]> {
    const records = await upsertTags(this.tagRepository, { userId: auth.user.id, tags: dto.tags });
    return records.map((record) => mapTag(record));
  }

  async remove(auth: AuthDto, id: string): Promise<void> {
    await this.assertTagAccess(auth, Permission.TagDelete, id);

    const affectedAssetIds = await this.partnerOriginRepository.withOwnerTagEdit(auth.user.id, async () => {
      const assetIds = await this.tagRepository.delete(id);
      await this.syncAssetTagsAndOverrides(assetIds, auth.user.id);
      return assetIds;
    });

    for (const assetId of affectedAssetIds) {
      await this.eventRepository.emit('AssetUntag', { assetId });
    }
    await this.propagateTagEdits(auth, affectedAssetIds);
  }

  async merge(auth: AuthDto, id: string, dto: TagMergeDto): Promise<TagResponseDto> {
    if (auth.apiKey && !isGranted({ requested: [Permission.TagUpdate], current: auth.apiKey.permissions })) {
      throw new ForbiddenException(`Missing required permission: ${Permission.TagUpdate}`);
    }

    await this.assertTagAccess(auth, Permission.TagDelete, id);
    await this.assertTagAccess(auth, Permission.TagUpdate, dto.targetId);

    const userId = auth.user.id;
    const { mergeResult, visibilityChanged } = await this.partnerOriginRepository.withOwnerTagEdit(userId, async () => {
      const txOutcome = await this.databaseRepository.withUserPreferencesLock(userId, async (tx) => {
        const mergeResult = await this.tagRepository.merge(tx, id, dto.targetId);
        const currentPrefs = getPreferences(await this.userRepository.getMetadata(userId, tx));
        const rewrittenPrefs = followMergedTags(currentPrefs, mergeResult.merged);
        if (!rewrittenPrefs) {
          return { mergeResult, visibilityChanged: false };
        }

        await this.userRepository.upsertMetadata(
          userId,
          { key: UserMetadataKey.Preferences, value: getPreferencesPartial(rewrittenPrefs) },
          tx,
        );
        return {
          mergeResult,
          visibilityChanged: changesSyncVisibility(currentPrefs, rewrittenPrefs),
        };
      });

      await this.syncAssetTagsAndOverrides(txOutcome.mergeResult.assetIds, userId);
      return txOutcome;
    });

    if (visibilityChanged) {
      await this.sessionRepository.requestSyncResetForUser(userId);
      await this.eventRepository.emit('LockedRulesChanged', { userId });
    }

    const newlyTaggedSet = new Set(mergeResult.taggedAssetIds);
    for (const assetId of mergeResult.assetIds) {
      if (newlyTaggedSet.has(assetId)) {
        await this.eventRepository.emit('AssetTag', { assetId, userId });
      } else {
        await this.eventRepository.emit('AssetUntag', { assetId });
      }
    }
    await this.propagateTagEdits(auth, mergeResult.assetIds);

    return mapTag(mergeResult.tag);
  }

  async bulkTagAssets(auth: AuthDto, dto: TagBulkAssetsDto): Promise<TagBulkAssetsResponseDto> {
    const [allowedTagIds, allowedAssetIds] = await Promise.all([
      this.checkAccess({ auth, permission: Permission.TagAsset, ids: dto.tagIds }),
      this.checkAccess({ auth, permission: Permission.AssetUpdate, ids: dto.assetIds }),
    ]);

    const pairs: Insertable<TagAssetTable>[] = [];
    for (const tagId of allowedTagIds) {
      for (const assetId of allowedAssetIds) {
        pairs.push({ tagId, assetId });
      }
    }

    const inserted = await this.partnerOriginRepository.withOriginEdit('asset', [...allowedAssetIds], [], async () => {
      const rows = await this.tagRepository.upsertAssetIds(pairs);
      await this.syncAssetTagsAndOverrides(uniqueAssetIds(rows), auth.user.id);
      return rows;
    });

    const changedAssetIds = uniqueAssetIds(inserted);
    for (const assetId of changedAssetIds) {
      await this.eventRepository.emit('AssetTag', { assetId, userId: auth.user.id });
    }
    await this.propagateTagEdits(auth, changedAssetIds);

    return { count: inserted.length };
  }

  async addAssets(auth: AuthDto, id: string, dto: BulkIdsDto): Promise<BulkIdResponseDto[]> {
    await this.assertTagAccess(auth, Permission.TagAsset, id);

    const outcomes = await this.partnerOriginRepository.withOriginEdit('asset', dto.ids, [], async () => {
      const bulkResults = await addAssets(
        auth,
        { access: this.accessRepository, bulk: this.tagRepository },
        { parentId: id, assetIds: dto.ids, permission: Permission.AssetUpdate },
      );
      await this.syncAssetTagsAndOverrides(extractSucceededIds(bulkResults), auth.user.id);
      return bulkResults;
    });

    const succeededIds = extractSucceededIds(outcomes);
    for (const assetId of succeededIds) {
      await this.eventRepository.emit('AssetTag', { assetId, userId: auth.user.id });
    }
    await this.propagateTagEdits(auth, succeededIds);

    return outcomes;
  }

  async removeAssets(auth: AuthDto, id: string, dto: BulkIdsDto): Promise<BulkIdResponseDto[]> {
    await this.assertTagAccess(auth, Permission.TagAsset, id);

    const outcomes = await this.partnerOriginRepository.withOriginEdit('asset', dto.ids, [], async () => {
      const bulkResults = await removeAssets(
        auth,
        { access: this.accessRepository, bulk: this.tagRepository },
        { parentId: id, assetIds: dto.ids, canAlwaysRemove: Permission.TagDelete },
      );
      await this.syncAssetTagsAndOverrides(extractSucceededIds(bulkResults), auth.user.id);
      return bulkResults;
    });

    const succeededIds = extractSucceededIds(outcomes);
    for (const assetId of succeededIds) {
      await this.eventRepository.emit('AssetUntag', { assetId });
    }
    await this.propagateTagEdits(auth, succeededIds);

    return outcomes;
  }

  @OnJob({ name: JobName.TagCleanup, queue: QueueName.BackgroundTask })
  async handleTagCleanup(): Promise<JobStatus> {
    await this.tagRepository.deleteEmptyTags();
    return JobStatus.Success;
  }

  private async syncAssetTagsAndOverrides(assetIds: string[], userId: string): Promise<void> {
    await this.assetRepository.updateTagsForAssets(assetIds);
    await this.partnerOriginRepository.markOverridden('asset', assetIds, [AssetOriginField.Tags], userId);
  }

  private propagateTagEdits(auth: AuthDto, assetIds: string[]) {
    return recordAssetEdit(
      { partnerOrigin: this.partnerOriginRepository, job: this.jobRepository },
      auth.user.id,
      assetIds,
      [AssetOriginField.Tags],
    );
  }

  private assertTagAccess(auth: AuthDto, permission: Permission, id: string) {
    return requireEntityAccess(this.accessRepository, { auth, permission, ids: [id] }, 'Tag');
  }

  private async loadTagOrFail(id: string) {
    const tag = await this.tagRepository.get(id);
    if (!tag) {
      throw new NotFoundException('Tag not found');
    }
    return tag;
  }
}
