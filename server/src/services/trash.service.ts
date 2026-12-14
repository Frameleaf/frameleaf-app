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

const CHANGED_MESSAGE = 'Trash changed since this review. Review the current items before continuing.';
const UNAVAILABLE_MESSAGE = 'A chosen item changed or is no longer available. Refresh and review again.';

@Injectable()
export class TrashService extends BaseService {
  /**
   * What this session may see of the caller's own trash (FL-47): their Locked media only from their
   * elevated session, and nothing their privacy filters hide from an ordinary one. Everything the
   * trash lists, counts, reviews or changes goes through this one scope.
   */
  private scopeOf(auth: AuthDto): TrashScopeOptions {
    const lockedOwnerId = getLockedOwnerId(auth);
    return {
      ...(lockedOwnerId && { lockedOwnerId }),
      privacy: getHiddenContentQueryOptions(auth),
    };
  }

  /** FL-2026: saved links are their owner's, and an API key needs its own bookmark permission for them. */
  private mayUseBookmarks(auth: AuthDto, permission: Permission) {
    return (
      !auth.sharedLink && (!auth.apiKey || isGranted({ requested: [permission], current: auth.apiKey.permissions }))
    );
  }

  private requireBookmarks(auth: AuthDto, permission: Permission) {
    if (!this.mayUseBookmarks(auth, permission)) {
      throw new ForbiddenException(`Missing required permission: ${permission}`);
    }
  }

  /**
   * FL-539: also when the next item goes for good (the oldest one, `trash.days` after it was
   * deleted; tonight with the Trash off), and the space emptying the Trash frees: the originals no
   * other item still uses, as the review of "Empty Trash" counts them.
   */
  async getSummary(auth: AuthDto): Promise<TrashSummaryResponseDto> {
    const scope = this.scopeOf(auth);
    const { oldestDeletedAt, ...summary } = await this.trashRepository.getSummary(auth.user.id, scope);
    const { trash } = await this.getConfig({ withCache: true });
    const goesAt = (oldest: Date | null) =>
      oldest &&
      (trash.enabled
        ? new Date(oldest.getTime() + trash.days * 86_400_000)
        : DateTime.now().endOf('day').toJSDate()
      ).toISOString();
    const nextGoesAt = goesAt(oldestDeletedAt);
    const freesBytes =
      summary.count > 0 ? await this.trashRepository.getFreedBytes(auth.user.id, TrashReviewAction.Empty, scope) : 0;
    if (!this.mayUseBookmarks(auth, Permission.BookmarkRead)) {
      return { ...summary, nextGoesAt, freesBytes };
    }
    const bookmarks = await this.trashRepository.getBookmarkSummary(auth);
    const bookmarksGoAt = goesAt(bookmarks.oldestDeletedAt);
    const heldUntil = bookmarksGoAt && !trash.enabled && (await this.bookmarksHeld());
    return {
      ...summary,
      nextGoesAt,
      freesBytes,
      bookmarks: { count: bookmarks.count, nextGoesAt: heldUntil ? heldUntil.toISOString() : bookmarksGoAt },
    };
  }

  /** FL-2026: with the Trash off, until when saved links are still kept; null once they go like the rest. */
  private async bookmarksHeld(): Promise<Date | null> {
    const until = bookmarksHeldUntil(await this.trashRepository.startBookmarkClock());
    return until.getTime() > Date.now() ? until : null;
  }

  /**
   * FL-365: Deleted items, for an administrator: what waits in every account's trash and how much a
   * keep time of `days` (default the saved one) would remove at the next overnight tidy-up.
   */
  async getEveryone(dto: TrashEveryoneQueryDto): Promise<TrashEveryoneResponseDto> {
    const config = await this.getConfig({ withCache: false });
    const days = dto.days ?? (config.trash.enabled ? config.trash.days : 0);
    const before = DateTime.now().minus({ days }).toJSDate();
    const holdBookmarks = dto.days === undefined && !config.trash.enabled && !!(await this.bookmarksHeld());
    const rows = await this.trashRepository.getEveryone(before, holdBookmarks);
    const accounts = rows.map((row) => ({
      userId: row.userId,
      name: row.name,
      count: Number(row.count),
      bytes: toByteCount(row.bytes),
      oldestDeletedAt: row.oldestDeletedAt ? new Date(row.oldestDeletedAt).toISOString() : null,
    }));
    return {
      count: accounts.reduce((sum, account) => sum + account.count, 0),
      bytes: accounts.reduce((sum, account) => sum + account.bytes, 0),
      days,
      removedTonight: rows.reduce((sum, row) => sum + Number(row.older), 0),
      trashEnabled: config.trash.enabled,
      tidyUpOn: config.nightlyTasks.databaseCleanup,
      accounts,
    };
  }

  /**
   * FL-519: the cut-off for "going within N days". An item is removed for good `trash.days` after it
   * was deleted, so it goes within N days when it was deleted at or before now + N - days. With the
   * trash off, everything goes tonight, so there is no cut-off.
   */
  private async goingBy(withinDays: number | undefined): Promise<Date | undefined> {
    if (withinDays === undefined) {
      return undefined;
    }
    const { trash } = await this.getConfig({ withCache: true });
    if (!trash.enabled) {
      return undefined;
    }
    return new Date(Date.now() + (withinDays - trash.days) * 86_400_000);
  }

  /** FL-2026: whether the Trash is off and saved links are still kept for longer than `withinDays`. */
  private async keptPast(withinDays: number | undefined): Promise<boolean> {
    if (withinDays === undefined || (await this.getConfig({ withCache: true })).trash.enabled) {
      return false;
    }
    const until = await this.bookmarksHeld();
    return !!until && until.getTime() > Date.now() + withinDays * 86_400_000;
  }

  async getItems(auth: AuthDto, dto: TrashItemsDto): Promise<TrashItemsResponseDto> {
    const page = dto.page ?? 1;
    const size = dto.size ?? 200;
    if (dto.bookmarks) {
      this.requireBookmarks(auth, Permission.BookmarkRead);
    }
    // a link is neither a photo nor a video, and with the Trash off it may be kept past the days asked for
    const withBookmarks = !!dto.bookmarks && !dto.type && !(await this.keptPast(dto.goingWithinDays));
    if (dto.bookmarks === TrashBookmarkFilter.Only && !withBookmarks) {
      return { items: [], total: 0, nextPage: null };
    }
    const { items, hasNextPage, total } = await this.trashRepository.getItems(auth.user.id, {
      ...this.scopeOf(auth),
      terms: trashSearchTerms(dto.query),
      type: dto.type,
      ...(withBookmarks && { bookmarks: { auth, only: dto.bookmarks === TrashBookmarkFilter.Only } }),
      deletedBefore: await this.goingBy(dto.goingWithinDays),
      order: dto.sort ?? TrashItemSort.Recent,
      page,
      size,
    });

    const previewIds = items.flatMap(({ bookmark }) => (bookmark?.previewAssetId ? [bookmark.previewAssetId] : []));
    const previews =
      previewIds.length > 0
        ? await this.checkAccess({ auth, permission: Permission.AssetRead, ids: previewIds })
        : new Set<string>();

    return {
      items: items.map((item) => ({
        id: item.id,
        originalFileName: item.originalFileName,
        type: item.type,
        fileSizeInByte: item.fileSizeInByte === null ? null : toByteCount(item.fileSizeInByte),
        trashedAt: item.deletedAt ? new Date(item.deletedAt).toISOString() : null,
        isLocked: !!item.isLocked,
        // only the library scan's missing originals; one the owner trashed is an ordinary trash item
        isOffline: !!item.isOffline && item.status === AssetStatus.Active,
        ...(item.bookmark && {
          bookmark: {
            ...item.bookmark,
            previewAssetId:
              item.bookmark.previewAssetId && previews.has(item.bookmark.previewAssetId)
                ? item.bookmark.previewAssetId
                : null,
          },
        }),
      })),
      total,
      nextPage: hasNextPage ? String(page + 1) : null,
    };
  }

  /**
   * The ids an action names, or undefined for the actions over the whole visible trash. Chosen ids
   * are checked like any other asset change: owned by the caller, Locked only when unlocked.
   */
  private async chosenIds(auth: AuthDto, action: TrashReviewAction, ids: string[] | undefined, bookmarks: number) {
    if (!TRASH_ACTIONS_WITH_IDS.has(action)) {
      return;
    }

    const unique = [...new Set(ids)];
    if (unique.length === 0 && bookmarks === 0) {
      throw new BadRequestException('Choose at least one item');
    }

    if (unique.length > 0) {
      await this.requireAccess({ auth, permission: Permission.AssetDelete, ids: unique });
    }
    return unique;
  }

  /**
   * FL-2026: the saved links an action covers, or undefined for none. A client says it shows them:
   * it names the chosen ones, or sets `includeBookmarks` for the whole trash. One that does neither
   * never removes a link it did not show.
   */
  private chosenBookmarks(auth: AuthDto, dto: TrashReviewDto): { ids?: string[] } | undefined {
    const chosen = TRASH_ACTIONS_WITH_IDS.has(dto.action);
    const ids = [...new Set(dto.bookmarkIds)];
    if (chosen ? ids.length === 0 : !dto.includeBookmarks) {
      return;
    }
    const restoring = dto.action === TrashReviewAction.Restore || dto.action === TrashReviewAction.RestoreAll;
    this.requireBookmarks(auth, restoring ? Permission.BookmarkUpdate : Permission.BookmarkDelete);
    return chosen ? { ids } : {};
  }

  /**
   * Moving to the trash needs the trash. With it turned off a deletion is permanent, which is a
   * different decision with its own confirmation, so a large-file review refuses rather than hiding it.
   */
  private async requireTrashFor(action: TrashReviewAction) {
    if (action !== TrashReviewAction.Trash) {
      return;
    }
    const { trash } = await this.getConfig({ withCache: true });
    if (!trash.enabled) {
      throw new BadRequestException('Trash is turned off');
    }
  }

  /**
   * Resolve the set an action would change and fingerprint it. A chosen item that is not in the
   * state the action starts from (already restored, already deleted, locked or hidden since it was
   * shown) makes the review fail, so the person is never shown a count the apply would not match.
   */
  async review(auth: AuthDto, dto: TrashReviewDto): Promise<TrashReviewResponseDto> {
    await this.requireTrashFor(dto.action);
    const bookmarks = this.chosenBookmarks(auth, dto);
    const ids = await this.chosenIds(auth, dto.action, dto.ids, bookmarks?.ids?.length ?? 0);
    const rows = await this.trashRepository.getReviewRows(auth.user.id, dto.action, ids, this.scopeOf(auth));
    const links = bookmarks ? await this.trashRepository.getReviewBookmarks(auth, dto.action, bookmarks.ids) : [];

    if ((ids && rows.length !== ids.length) || (bookmarks?.ids && links.length !== bookmarks.ids.length)) {
      throw new BadRequestException(UNAVAILABLE_MESSAGE);
    }
    if (rows.length + links.length === 0) {
      throw new BadRequestException('Your trash is already empty');
    }

    const summary = summarizeTrashReview(rows);
    if (!bookmarks) {
      return { action: dto.action, ...summary, token: trashReviewToken(auth.user.id, dto.action, rows) };
    }
    return {
      action: dto.action,
      ...summary,
      count: rows.length + links.length,
      bookmarkCount: links.length,
      names: [...rows.map((row) => row.originalFileName), ...links.map((link) => bookmarkName(link))]
        .sort((a, b) => a.localeCompare(b))
        .slice(0, TRASH_REVIEW_NAME_LIMIT),
      token: trashReviewTokenWithBookmarks(auth.user.id, dto.action, rows, links),
    };
  }

  /**
   * Apply a reviewed action to exactly the reviewed set, or refuse. The set is resolved again in the
   * same transaction that changes it, with the same scope; any difference from the review — an item
   * restored or deleted elsewhere, locked or unlocked, hidden or revealed by a privacy filter, or a
   * session that is no longer unlocked — is a conflict and nothing changes.
   */
  async apply(auth: AuthDto, dto: TrashApplyDto): Promise<TrashResponseDto> {
    await this.requireTrashFor(dto.action);
    const bookmarks = this.chosenBookmarks(auth, dto);
    const ids = await this.chosenIds(auth, dto.action, dto.ids, bookmarks?.ids?.length ?? 0);
    let sequenced: string[] = [];
    let changedBookmarks: string[] = [];
    const changed = await this.trashRepository.applyReviewed(
      auth.user.id,
      dto.action,
      ids,
      this.scopeOf(auth),
      (rows, links) =>
        rows.length + links.length > 0 &&
        (!ids || rows.length === ids.length) &&
        (!bookmarks?.ids || links.length === bookmarks.ids.length) &&
        (bookmarks
          ? trashReviewTokenWithBookmarks(auth.user.id, dto.action, rows, links)
          : trashReviewToken(auth.user.id, dto.action, rows)) === dto.token,
      auth,
      (ids) => {
        sequenced = ids;
      },
      undefined,
      undefined,
      bookmarks && {
        auth,
        ids: bookmarks.ids,
        changed: (ids) => {
          changedBookmarks = ids;
        },
      },
    );

    if (changed === null) {
      throw new ConflictException(CHANGED_MESSAGE);
    }

    await this.afterChange(auth, dto.action, changed, sequenced);
    await this.recordUtilityActivity(auth, dto, changed);
    return { count: changed.length + changedBookmarks.length };
  }

  /**
   * FL-47 (owner decision on FL-146): a move to the trash, or its undo, made from Large files is kept
   * in its persistent activity history. The change is already made, so a history that cannot be
   * written (a database handoff) is logged and never turns the change into a failure.
   */
  private async recordUtilityActivity(auth: AuthDto, dto: TrashApplyDto, changed: string[]) {
    const action =
      dto.action === TrashReviewAction.Trash
        ? UtilityActivityAction.Trash
        : dto.action === TrashReviewAction.Restore
          ? UtilityActivityAction.Restore
          : undefined;
    if (dto.source !== UtilityActivityTool.LargeFiles || !action || changed.length === 0) {
      return;
    }
    try {
      const items = await this.trashRepository.getActivityItems(auth.user.id, changed);
      const recorded = await this.trashRepository.addUtilityActivity({
        userId: auth.user.id,
        tool: dto.source,
        action,
        items,
      });
      if (!recorded) {
        this.logger.warn('Utility activity not recorded: the fork schema is not writable (database handoff)');
      }
    } catch (error) {
      this.logger.warn(`Utility activity not recorded: ${error}`);
    }
  }

  /**
   * The owner's activity history for a utility (FL-47), newest first. An item is listed with its name
   * and size only while this session may still see it (Locked media only in an unlocked session,
   * nothing the privacy filters hide, nothing permanently deleted); the others are only counted.
   */
  async getUtilityActivity(auth: AuthDto, dto: UtilityActivityQueryDto): Promise<UtilityActivityResponseDto> {
    const rows = await this.trashRepository.getUtilityActivity(auth.user.id, dto.tool);
    const ids = [...new Set(rows.flatMap((row) => row.items.map((item) => item.assetId)))];
    const visible = await this.trashRepository.getVisibleIds(auth.user.id, ids, this.scopeOf(auth));
    return {
      entries: rows.map((row) => {
        const items = row.items.filter((item) => visible.has(item.assetId));
        return {
          id: row.id,
          action: row.action,
          createdAt: new Date(row.createdAt).toISOString(),
          itemCount: items.length,
          bytes: items.reduce((sum, item) => sum + toByteCount(item.bytes), 0),
          items: items.map((item) => ({ ...item, bytes: toByteCount(item.bytes) })),
          unavailableCount: row.items.length - items.length,
        };
      }),
    };
  }

  /** Tell every open tab, and queue the removal of files for permanent deletions. */
  private async afterChange(auth: AuthDto, action: TrashReviewAction, assetIds: string[], sequenced: string[] = []) {
    if (sequenced.length > 0) await this.trashRepository.enqueueLocalEffects();
    // Only committed ordered transitions suppress the old broad event. Unassociated assets retain it.
    const sequencedIds = new Set(sequenced);
    assetIds = assetIds.filter((id) => !sequencedIds.has(id));
    if (assetIds.length === 0) {
      return;
    }

    switch (action) {
      case TrashReviewAction.Trash: {
        await this.eventRepository.emit('AssetTrashAll', { assetIds, userId: auth.user.id });
        this.logger.log(`Moved ${assetIds.length} asset(s) to the trash`);
        break;
      }
      case TrashReviewAction.Restore:
      case TrashReviewAction.RestoreAll: {
        await this.eventRepository.emit('AssetRestoreAll', { assetIds, userId: auth.user.id });
        this.logger.log(`Restored ${assetIds.length} asset(s) from trash`);
        break;
      }
      default: {
        // `AssetDeleteAll` queues the empty-trash job, which removes each asset and its files. A
        // file another asset still names is kept (StorageService.handleDeleteFiles).
        await this.eventRepository.emit('AssetDeleteAll', { assetIds, userId: auth.user.id });
        this.logger.log(`Permanently deleted ${assetIds.length} asset(s) from the trash`);
        break;
      }
    }
  }

  /**
   * Restores chosen items. Only items still in the trash are restored and reported, so a stale
   * restore (an item already restored or permanently deleted elsewhere) changes nothing. Albums,
   * favourites, archive, tags, the lock and every other property stay as they were: trashing never
   * removed them.
   */
  async restoreAssets(auth: AuthDto, dto: BulkIdsDto): Promise<TrashResponseDto> {
    const { ids } = dto;
    if (ids.length === 0) {
      return { count: 0 };
    }

    await this.requireAccess({ auth, permission: Permission.AssetDelete, ids });
    let sequenced: string[] = [];
    const restored = await this.trashRepository.restoreAll(ids, auth, (ids) => {
      sequenced = ids;
    });
    await this.afterChange(auth, TrashReviewAction.Restore, restored, sequenced);

    return { count: restored.length };
  }

  /** Internal recorded Undo only; the repository revalidates the persisted lease and exact group. */
  async restoreDuplicateUndo(auth: AuthDto, dto: BulkIdsDto, claim: DuplicateUndoClaim): Promise<TrashResponseDto> {
    let sequenced: string[] = [];
    let effects: DuplicateUndoEffects | undefined;
    const restored = await this.trashRepository.restoreDuplicateUndo(
      auth.user.id,
      dto.ids,
      claim,
      (ids) => {
        sequenced = ids;
      },
      (value) => {
        effects = value;
      },
    );
    if (effects) {
      for (const { assetId, fields } of effects.edits) {
        const sources =
          fields.length > 0 ? await this.partnerOriginRepository.getIdsWithFollowers('asset', [assetId]) : [];
        await this.jobRepository.queueAll([
          { name: JobName.SidecarWrite, data: { id: assetId } },
          ...sources.map((sourceId) => ({
            name: JobName.PartnerPropagate as const,
            data: { kind: 'asset' as const, sourceId, fields },
          })),
        ]);
      }
      for (const assetId of new Set(effects.untagged)) await this.eventRepository.emit('AssetUntag', { assetId });
      for (const album of effects.albums) {
        await this.eventRepository.emit('AlbumUpdate', album);
        const sources = await this.partnerOriginRepository.getIdsWithFollowers('album', [album.id]);
        await this.jobRepository.queueAll(
          sources.map((sourceId) => ({
            name: JobName.PartnerPropagate as const,
            data: { kind: 'album' as const, sourceId, fields: [AlbumOriginField.Membership] },
          })),
        );
      }
      await this.notifyAssetsUpdated(effects.visibility, auth.user.id);
    }
    await this.afterChange(auth, TrashReviewAction.Restore, restored, sequenced);
    return { count: restored.length };
  }

  /** Restores everything in the trash this session can see (FL-34, FL-47). */
  async restore(auth: AuthDto): Promise<TrashResponseDto> {
    return this.applyUnreviewed(auth, TrashReviewAction.RestoreAll);
  }

  /**
   * Empties the trash this session can see. Locked media and anything the privacy filters hide from
   * an ordinary session stay in the trash (FL-34, FL-47).
   */
  async empty(auth: AuthDto): Promise<TrashResponseDto> {
    return this.applyUnreviewed(auth, TrashReviewAction.Empty);
  }

  /** The whole-trash actions of the original API, over the same scope as a review, without one. */
  private async applyUnreviewed(auth: AuthDto, action: TrashReviewAction.RestoreAll | TrashReviewAction.Empty) {
    let sequenced: string[] = [];
    const changed =
      (await (action === TrashReviewAction.Empty
        ? this.trashRepository.applyReviewed(auth.user.id, action, undefined, this.scopeOf(auth), () => true)
        : this.trashRepository.applyReviewed(
            auth.user.id,
            action,
            undefined,
            this.scopeOf(auth),
            () => true,
            auth,
            (ids) => {
              sequenced = ids;
            },
          ))) ?? [];
    await this.afterChange(auth, action, changed, sequenced);
    return { count: changed.length };
  }

  /** FL-2026: so the Trash page never says an older link goes tonight. */
  @OnEvent({ name: 'AppBootstrap', workers: [FrameleafWorker.Microservices] })
  async onBootstrap() {
    await this.trashRepository.startBookmarkClock();
  }

  @OnEvent({ name: 'AssetDeleteAll' })
  async onAssetsDelete() {
    await this.jobRepository.queue({ name: JobName.AssetEmptyTrash, data: {} });
  }

  @OnJob({ name: JobName.AssetEmptyTrash, queue: QueueName.BackgroundTask })
  async handleEmptyTrash() {
    let count = 0;
    for await (const assets of batched(this.trashRepository.getDeletedIds())) {
      await this.jobRepository.queueAll(
        assets.map(({ id }) => ({ name: JobName.AssetDelete, data: { id, deleteOnDisk: true } })),
      );
      count += assets.length;
      advanceJobProgress(assets.length);
    }

    this.logger.log(`Queued ${count} asset(s) for deletion from the trash`);

    return JobStatus.Success;
  }
}
