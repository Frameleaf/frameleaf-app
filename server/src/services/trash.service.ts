import { BadRequestException, ConflictException, ForbiddenException, Injectable } from '@nestjs/common';
import { DateTime } from 'luxon';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { DuplicateUndoClaim } from 'src/repositories/duplicate-undo-authority.js';
import type { DuplicateUndoEffects } from 'src/repositories/duplicate-undo-completion.js';
import type { TrashScopeOptions } from 'src/repositories/trash.repository.js';
import { OnEvent, OnJob } from 'src/decorators.js';
import { BulkIdsDto } from 'src/dtos/asset-ids.response.dto.js';
import {
  TrashApplyDto,
  TrashBookmarkFilter,
  TrashEveryoneQueryDto,
  TrashEveryoneResponseDto,
  TrashItemSort,
  TrashItemsDto,
  TrashItemsResponseDto,
  TrashResponseDto,
  TrashReviewDto,
  TrashReviewResponseDto,
  TrashSummaryResponseDto,
  UtilityActivityAction,
  UtilityActivityQueryDto,
  UtilityActivityResponseDto,
  UtilityActivityTool,
} from 'src/dtos/trash.dto.js';
import { AssetStatus, FrameleafWorker, JobName, JobStatus, Permission, QueueName } from 'src/enum.js';
import { advanceJobProgress } from 'src/queue/context.js';
import { AlbumOriginField } from 'src/repositories/partner-origin.repository.js';
import { BaseService } from 'src/services/base.service.js';
import { isGranted } from 'src/utils/access.js';
import { getHiddenContentQueryOptions } from 'src/utils/hidden-content.js';
import { getLockedOwnerId } from 'src/utils/locked.js';
import { batched } from 'src/utils/misc.js';
import {
  TRASH_ACTIONS_WITH_IDS,
  TRASH_REVIEW_NAME_LIMIT,
  TrashReviewAction,
  bookmarkName,
  bookmarksHeldUntil,
  summarizeTrashReview,
  toByteCount,
  trashReviewToken,
  trashReviewTokenWithBookmarks,
  trashSearchTerms,
} from 'src/utils/trash-review.js';

const MS_PER_DAY = 86_400_000;
const DEFAULT_TRASH_PAGE = 1;
const DEFAULT_TRASH_PAGE_SIZE = 200;
const REVIEW_CONFLICT_MESSAGE = 'Trash changed since this review. Review the current items before continuing.';
const ITEM_UNAVAILABLE_MESSAGE = 'A chosen item changed or is no longer available. Refresh and review again.';

const computeNextExpiryIso = (
  oldestDeletedAt: Date | null,
  trashConfig: { enabled: boolean; days: number },
): string | null => {
  if (!oldestDeletedAt) {
    return null;
  }
  const expiresAt = trashConfig.enabled
    ? new Date(oldestDeletedAt.getTime() + trashConfig.days * MS_PER_DAY)
    : DateTime.now().endOf('day').toJSDate();
  return expiresAt.toISOString();
};

const mapActivityAction = (action: TrashReviewAction): UtilityActivityAction | undefined => {
  if (action === TrashReviewAction.Trash) {
    return UtilityActivityAction.Trash;
  }
  if (action === TrashReviewAction.Restore) {
    return UtilityActivityAction.Restore;
  }
  return undefined;
};

@Injectable()
export class TrashService extends BaseService {
  async getSummary(auth: AuthDto): Promise<TrashSummaryResponseDto> {
    const scope = this.buildScope(auth);
    const { oldestDeletedAt, ...summary } = await this.trashRepository.getSummary(auth.user.id, scope);
    const { trash } = await this.getConfig({ withCache: true });

    const nextGoesAt = computeNextExpiryIso(oldestDeletedAt, trash);
    const freesBytes =
      summary.count > 0 ? await this.trashRepository.getFreedBytes(auth.user.id, TrashReviewAction.Empty, scope) : 0;

    if (!this.canAccessBookmarks(auth, Permission.BookmarkRead)) {
      return { ...summary, nextGoesAt, freesBytes };
    }

    const bookmarkSummary = await this.trashRepository.getBookmarkSummary(auth);
    const bookmarksGoAt = computeNextExpiryIso(bookmarkSummary.oldestDeletedAt, trash);
    const holdDeadline = bookmarksGoAt && !trash.enabled ? await this.getBookmarkHoldDeadline() : null;

    return {
      ...summary,
      nextGoesAt,
      freesBytes,
      bookmarks: {
        count: bookmarkSummary.count,
        nextGoesAt: holdDeadline ? holdDeadline.toISOString() : bookmarksGoAt,
      },
    };
  }

  async getEveryone(dto: TrashEveryoneQueryDto): Promise<TrashEveryoneResponseDto> {
    const config = await this.getConfig({ withCache: false });
    const retentionDays = dto.days ?? (config.trash.enabled ? config.trash.days : 0);
    const cutoffDate = DateTime.now().minus({ days: retentionDays }).toJSDate();
    const holdBookmarks =
      dto.days === undefined && !config.trash.enabled && Boolean(await this.getBookmarkHoldDeadline());

    const rows = await this.trashRepository.getEveryone(cutoffDate, holdBookmarks);
    const accounts = rows.map((row) => ({
      userId: row.userId,
      name: row.name,
      count: Number(row.count),
      bytes: toByteCount(row.bytes),
      oldestDeletedAt: row.oldestDeletedAt ? new Date(row.oldestDeletedAt).toISOString() : null,
    }));

    return {
      count: accounts.reduce((total, entry) => total + entry.count, 0),
      bytes: accounts.reduce((total, entry) => total + entry.bytes, 0),
      days: retentionDays,
      removedTonight: rows.reduce((total, row) => total + Number(row.older), 0),
      trashEnabled: config.trash.enabled,
      tidyUpOn: config.nightlyTasks.databaseCleanup,
      accounts,
    };
  }

  async getItems(auth: AuthDto, dto: TrashItemsDto): Promise<TrashItemsResponseDto> {
    const page = dto.page ?? DEFAULT_TRASH_PAGE;
    const size = dto.size ?? DEFAULT_TRASH_PAGE_SIZE;

    if (dto.bookmarks) {
      this.assertBookmarkPermission(auth, Permission.BookmarkRead);
    }

    const includeBookmarks =
      Boolean(dto.bookmarks) && !dto.type && !(await this.areBookmarksHeldBeyond(dto.goingWithinDays));
    if (dto.bookmarks === TrashBookmarkFilter.Only && !includeBookmarks) {
      return { items: [], total: 0, nextPage: null };
    }

    const { items, hasNextPage, total } = await this.trashRepository.getItems(auth.user.id, {
      ...this.buildScope(auth),
      terms: trashSearchTerms(dto.query),
      type: dto.type,
      ...(includeBookmarks && { bookmarks: { auth, only: dto.bookmarks === TrashBookmarkFilter.Only } }),
      deletedBefore: await this.resolveDeletionCutoff(dto.goingWithinDays),
      order: dto.sort ?? TrashItemSort.Recent,
      page,
      size,
    });

    const previewIds = items.flatMap(({ bookmark }) => (bookmark?.previewAssetId ? [bookmark.previewAssetId] : []));
    const allowedPreviews =
      previewIds.length > 0
        ? await this.checkAccess({ auth, permission: Permission.AssetRead, ids: previewIds })
        : new Set<string>();

    return {
      items: items.map((entry) => ({
        id: entry.id,
        originalFileName: entry.originalFileName,
        type: entry.type,
        fileSizeInByte: entry.fileSizeInByte === null ? null : toByteCount(entry.fileSizeInByte),
        trashedAt: entry.deletedAt ? new Date(entry.deletedAt).toISOString() : null,
        isLocked: entry.isLocked,
        isOffline: entry.isOffline && entry.status === AssetStatus.Active,
        ...(entry.bookmark && {
          bookmark: {
            ...entry.bookmark,
            previewAssetId:
              entry.bookmark.previewAssetId && allowedPreviews.has(entry.bookmark.previewAssetId)
                ? entry.bookmark.previewAssetId
                : null,
          },
        }),
      })),
      total,
      nextPage: hasNextPage ? String(page + 1) : null,
    };
  }

  async review(auth: AuthDto, dto: TrashReviewDto): Promise<TrashReviewResponseDto> {
    await this.ensureTrashEnabledForAction(dto.action);
    const bookmarkSelection = this.resolveBookmarkSelection(auth, dto);
    const selectedIds = await this.resolveSelectedAssetIds(
      auth,
      dto.action,
      dto.ids,
      bookmarkSelection?.ids?.length ?? 0,
    );

    const scope = this.buildScope(auth);
    const assetRows = await this.trashRepository.getReviewRows(auth.user.id, dto.action, selectedIds, scope);
    const bookmarkRows = bookmarkSelection
      ? await this.trashRepository.getReviewBookmarks(auth, dto.action, bookmarkSelection.ids)
      : [];

    const missingAssets = Boolean(selectedIds && assetRows.length !== selectedIds.length);
    const missingBookmarks = Boolean(bookmarkSelection?.ids && bookmarkRows.length !== bookmarkSelection.ids.length);
    if (missingAssets || missingBookmarks) {
      throw new BadRequestException(ITEM_UNAVAILABLE_MESSAGE);
    }

    if (assetRows.length + bookmarkRows.length === 0) {
      throw new BadRequestException('Your trash is already empty');
    }

    const baseSummary = summarizeTrashReview(assetRows);
    if (!bookmarkSelection) {
      return {
        action: dto.action,
        ...baseSummary,
        token: trashReviewToken(auth.user.id, dto.action, assetRows),
      };
    }

    const combinedNames = [
      ...assetRows.map((row) => row.originalFileName),
      ...bookmarkRows.map((link) => bookmarkName(link)),
    ]
      .sort((left, right) => left.localeCompare(right))
      .slice(0, TRASH_REVIEW_NAME_LIMIT);

    return {
      action: dto.action,
      ...baseSummary,
      count: assetRows.length + bookmarkRows.length,
      bookmarkCount: bookmarkRows.length,
      names: combinedNames,
      token: trashReviewTokenWithBookmarks(auth.user.id, dto.action, assetRows, bookmarkRows),
    };
  }

  async apply(auth: AuthDto, dto: TrashApplyDto): Promise<TrashResponseDto> {
    await this.ensureTrashEnabledForAction(dto.action);
    const bookmarkSelection = this.resolveBookmarkSelection(auth, dto);
    const selectedIds = await this.resolveSelectedAssetIds(
      auth,
      dto.action,
      dto.ids,
      bookmarkSelection?.ids?.length ?? 0,
    );

    let sequencedIds: string[] = [];
    let updatedBookmarkIds: string[] = [];

    const updatedAssetIds = await this.trashRepository.applyReviewed(
      auth.user.id,
      dto.action,
      selectedIds,
      this.buildScope(auth),
      (rows, links) => {
        if (rows.length + links.length === 0) {
          return false;
        }
        if (selectedIds && rows.length !== selectedIds.length) {
          return false;
        }
        if (bookmarkSelection?.ids && links.length !== bookmarkSelection.ids.length) {
          return false;
        }
        const computedToken = bookmarkSelection
          ? trashReviewTokenWithBookmarks(auth.user.id, dto.action, rows, links)
          : trashReviewToken(auth.user.id, dto.action, rows);
        return computedToken === dto.token;
      },
      auth,
      (ids) => {
        sequencedIds = ids;
      },
      undefined,
      undefined,
      bookmarkSelection && {
        auth,
        ids: bookmarkSelection.ids,
        changed: (ids) => {
          updatedBookmarkIds = ids;
        },
      },
    );

    if (updatedAssetIds === null) {
      throw new ConflictException(REVIEW_CONFLICT_MESSAGE);
    }

    await this.publishTrashEffects(auth, dto.action, updatedAssetIds, sequencedIds);
    await this.logUtilityActivity(auth, dto, updatedAssetIds);
    return { count: updatedAssetIds.length + updatedBookmarkIds.length };
  }

  async getUtilityActivity(auth: AuthDto, dto: UtilityActivityQueryDto): Promise<UtilityActivityResponseDto> {
    const records = await this.trashRepository.getUtilityActivity(auth.user.id, dto.tool);
    const referencedIds = [...new Set(records.flatMap((entry) => entry.items.map((item) => item.assetId)))];
    const visibleAssetIds = await this.trashRepository.getVisibleIds(
      auth.user.id,
      referencedIds,
      this.buildScope(auth),
    );

    return {
      entries: records.map((entry) => {
        const visibleItems = entry.items.filter((item) => visibleAssetIds.has(item.assetId));
        return {
          id: entry.id,
          action: entry.action,
          createdAt: new Date(entry.createdAt).toISOString(),
          itemCount: visibleItems.length,
          bytes: visibleItems.reduce((total, item) => total + toByteCount(item.bytes), 0),
          items: visibleItems.map((item) => ({ ...item, bytes: toByteCount(item.bytes) })),
          unavailableCount: entry.items.length - visibleItems.length,
        };
      }),
    };
  }

  async restoreAssets(auth: AuthDto, dto: BulkIdsDto): Promise<TrashResponseDto> {
    if (dto.ids.length === 0) {
      return { count: 0 };
    }

    await this.requireAccess({ auth, permission: Permission.AssetDelete, ids: dto.ids });
    let sequencedIds: string[] = [];
    const restoredIds = await this.trashRepository.restoreAll(dto.ids, auth, (ids) => {
      sequencedIds = ids;
    });

    await this.publishTrashEffects(auth, TrashReviewAction.Restore, restoredIds, sequencedIds);
    return { count: restoredIds.length };
  }

  async restoreDuplicateUndo(auth: AuthDto, dto: BulkIdsDto, claim: DuplicateUndoClaim): Promise<TrashResponseDto> {
    let sequencedIds: string[] = [];
    let undoEffects: DuplicateUndoEffects | undefined;

    const restoredIds = await this.trashRepository.restoreDuplicateUndo(
      auth.user.id,
      dto.ids,
      claim,
      (ids) => {
        sequencedIds = ids;
      },
      (captured) => {
        undoEffects = captured;
      },
    );

    if (undoEffects) {
      await this.dispatchDuplicateUndoEffects(auth, undoEffects);
    }

    await this.publishTrashEffects(auth, TrashReviewAction.Restore, restoredIds, sequencedIds);
    return { count: restoredIds.length };
  }

  async restore(auth: AuthDto): Promise<TrashResponseDto> {
    return this.executeWholeTrashAction(auth, TrashReviewAction.RestoreAll);
  }

  async empty(auth: AuthDto): Promise<TrashResponseDto> {
    return this.executeWholeTrashAction(auth, TrashReviewAction.Empty);
  }

  @OnEvent({ name: 'AppBootstrap', workers: [FrameleafWorker.Microservices] })
  async onBootstrap(): Promise<void> {
    await this.trashRepository.startBookmarkClock();
  }

  @OnEvent({ name: 'AssetDeleteAll' })
  async onAssetsDelete(): Promise<void> {
    await this.jobRepository.queue({ name: JobName.AssetEmptyTrash, data: {} });
  }

  @OnJob({ name: JobName.AssetEmptyTrash, queue: QueueName.BackgroundTask })
  async handleEmptyTrash(): Promise<JobStatus> {
    let totalQueued = 0;
    for await (const chunk of batched(this.trashRepository.getDeletedIds())) {
      await this.jobRepository.queueAll(
        chunk.map(({ id }) => ({ name: JobName.AssetDelete, data: { id, deleteOnDisk: true } })),
      );
      totalQueued += chunk.length;
      advanceJobProgress(chunk.length);
    }

    this.logger.log(`Queued ${totalQueued} asset(s) for deletion from the trash`);
    return JobStatus.Success;
  }

  private buildScope(auth: AuthDto): TrashScopeOptions {
    const lockedOwnerId = getLockedOwnerId(auth);
    return {
      ...(lockedOwnerId && { lockedOwnerId }),
      privacy: getHiddenContentQueryOptions(auth),
    };
  }

  private canAccessBookmarks(auth: AuthDto, permission: Permission): boolean {
    if (auth.sharedLink) {
      return false;
    }
    return !auth.apiKey || isGranted({ requested: [permission], current: auth.apiKey.permissions });
  }

  private assertBookmarkPermission(auth: AuthDto, permission: Permission): void {
    if (!this.canAccessBookmarks(auth, permission)) {
      throw new ForbiddenException(`Missing required permission: ${permission}`);
    }
  }

  private async getBookmarkHoldDeadline(): Promise<Date | null> {
    const clockStart = await this.trashRepository.startBookmarkClock();
    const deadline = bookmarksHeldUntil(clockStart);
    return deadline.getTime() > Date.now() ? deadline : null;
  }

  private async resolveDeletionCutoff(withinDays: number | undefined): Promise<Date | undefined> {
    if (withinDays === undefined) {
      return undefined;
    }
    const { trash } = await this.getConfig({ withCache: true });
    if (!trash.enabled) {
      return undefined;
    }
    return new Date(Date.now() + (withinDays - trash.days) * MS_PER_DAY);
  }

  private async areBookmarksHeldBeyond(withinDays: number | undefined): Promise<boolean> {
    if (withinDays === undefined) {
      return false;
    }
    const { trash } = await this.getConfig({ withCache: true });
    if (trash.enabled) {
      return false;
    }
    const deadline = await this.getBookmarkHoldDeadline();
    return Boolean(deadline && deadline.getTime() > Date.now() + withinDays * MS_PER_DAY);
  }

  private async resolveSelectedAssetIds(
    auth: AuthDto,
    action: TrashReviewAction,
    ids: string[] | undefined,
    bookmarkCount: number,
  ): Promise<string[] | undefined> {
    if (!TRASH_ACTIONS_WITH_IDS.has(action)) {
      return undefined;
    }

    const deduplicated = [...new Set(ids)];
    if (deduplicated.length === 0 && bookmarkCount === 0) {
      throw new BadRequestException('Choose at least one item');
    }

    if (deduplicated.length > 0) {
      await this.requireAccess({ auth, permission: Permission.AssetDelete, ids: deduplicated });
    }
    return deduplicated;
  }

  private resolveBookmarkSelection(auth: AuthDto, dto: TrashReviewDto): { ids?: string[] } | undefined {
    const targetsSpecificIds = TRASH_ACTIONS_WITH_IDS.has(dto.action);
    const bookmarkIds = [...new Set(dto.bookmarkIds)];
    if (targetsSpecificIds ? bookmarkIds.length === 0 : !dto.includeBookmarks) {
      return undefined;
    }

    const isRestore = dto.action === TrashReviewAction.Restore || dto.action === TrashReviewAction.RestoreAll;
    this.assertBookmarkPermission(auth, isRestore ? Permission.BookmarkUpdate : Permission.BookmarkDelete);
    return targetsSpecificIds ? { ids: bookmarkIds } : {};
  }

  private async ensureTrashEnabledForAction(action: TrashReviewAction): Promise<void> {
    if (action !== TrashReviewAction.Trash) {
      return;
    }
    const { trash } = await this.getConfig({ withCache: true });
    if (!trash.enabled) {
      throw new BadRequestException('Trash is turned off');
    }
  }

  private async logUtilityActivity(auth: AuthDto, dto: TrashApplyDto, changedIds: string[]): Promise<void> {
    const activityAction = mapActivityAction(dto.action);
    if (dto.source !== UtilityActivityTool.LargeFiles || !activityAction || changedIds.length === 0) {
      return;
    }

    try {
      const items = await this.trashRepository.getActivityItems(auth.user.id, changedIds);
      const saved = await this.trashRepository.addUtilityActivity({
        userId: auth.user.id,
        tool: dto.source,
        action: activityAction,
        items,
      });
      if (!saved) {
        this.logger.warn('Utility activity not recorded: the fork schema is not writable (database handoff)');
      }
    } catch (error) {
      this.logger.warn(`Utility activity not recorded: ${error}`);
    }
  }

  private async dispatchDuplicateUndoEffects(auth: AuthDto, effects: DuplicateUndoEffects): Promise<void> {
    for (const { assetId, fields } of effects.edits) {
      const followerSources =
        fields.length > 0 ? await this.partnerOriginRepository.getIdsWithFollowers('asset', [assetId]) : [];
      await this.jobRepository.queueAll([
        { name: JobName.SidecarWrite, data: { id: assetId } },
        ...followerSources.map((sourceId) => ({
          name: JobName.PartnerPropagate as const,
          data: { kind: 'asset' as const, sourceId, fields },
        })),
      ]);
    }

    for (const assetId of new Set(effects.untagged)) {
      await this.eventRepository.emit('AssetUntag', { assetId });
    }

    for (const album of effects.albums) {
      await this.eventRepository.emit('AlbumUpdate', album);
      const followerSources = await this.partnerOriginRepository.getIdsWithFollowers('album', [album.id]);
      await this.jobRepository.queueAll(
        followerSources.map((sourceId) => ({
          name: JobName.PartnerPropagate as const,
          data: { kind: 'album' as const, sourceId, fields: [AlbumOriginField.Membership] },
        })),
      );
    }

    await this.notifyAssetsUpdated(effects.visibility, auth.user.id);
  }

  private async publishTrashEffects(
    auth: AuthDto,
    action: TrashReviewAction,
    assetIds: string[],
    sequenced: string[] = [],
  ): Promise<void> {
    if (sequenced.length > 0) {
      await this.trashRepository.enqueueLocalEffects();
    }

    const sequencedSet = new Set(sequenced);
    const remainingIds = assetIds.filter((id) => !sequencedSet.has(id));
    if (remainingIds.length === 0) {
      return;
    }

    switch (action) {
      case TrashReviewAction.Trash: {
        await this.eventRepository.emit('AssetTrashAll', { assetIds: remainingIds, userId: auth.user.id });
        this.logger.log(`Moved ${remainingIds.length} asset(s) to the trash`);
        break;
      }
      case TrashReviewAction.Restore:
      case TrashReviewAction.RestoreAll: {
        await this.eventRepository.emit('AssetRestoreAll', { assetIds: remainingIds, userId: auth.user.id });
        this.logger.log(`Restored ${remainingIds.length} asset(s) from trash`);
        break;
      }
      default: {
        await this.eventRepository.emit('AssetDeleteAll', { assetIds: remainingIds, userId: auth.user.id });
        this.logger.log(`Permanently deleted ${remainingIds.length} asset(s) from the trash`);
        break;
      }
    }
  }

  private async executeWholeTrashAction(
    auth: AuthDto,
    action: TrashReviewAction.RestoreAll | TrashReviewAction.Empty,
  ): Promise<TrashResponseDto> {
    let sequencedIds: string[] = [];
    const scope = this.buildScope(auth);

    const updatedIds =
      (await (action === TrashReviewAction.Empty
        ? this.trashRepository.applyReviewed(auth.user.id, action, undefined, scope, () => true)
        : this.trashRepository.applyReviewed(
            auth.user.id,
            action,
            undefined,
            scope,
            () => true,
            auth,
            (ids) => {
              sequencedIds = ids;
            },
          ))) ?? [];

    await this.publishTrashEffects(auth, action, updatedIds, sequencedIds);
    return { count: updatedIds.length };
  }
}
