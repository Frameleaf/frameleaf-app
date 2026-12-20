import { ConflictException, ForbiddenException } from '@nestjs/common';
import { Kysely, Transaction, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { randomUUID } from 'node:crypto';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { HiddenContentQueryOptions } from 'src/utils/hidden-content.js';
import type { TrashBookmarkRow, TrashReviewRow, TrashScopeRow } from 'src/utils/trash-review.js';
import { DummyValue, GenerateSql } from 'src/decorators.js';
import { TrashItemSort, UtilityActivityAction, UtilityActivityTool } from 'src/dtos/trash.dto.js';
import { AssetStatus, AssetType, AssetVisibility, LibraryScope } from 'src/enum.js';
import { AssetLocalEffectRepository } from 'src/repositories/asset-local-effect.repository.js';
import { owned as ownedBookmark } from 'src/repositories/bookmark.repository.js';
import {
  type DuplicateUndoClaim,
  requireDuplicateUndoClaim,
  requireDuplicateUndoSelection,
} from 'src/repositories/duplicate-undo-authority.js';
import {
  type DuplicateUndoEffects,
  completeDuplicateUndo,
  lockDuplicateUndoMetadata,
  requireDuplicateUndoFamily,
  restoreDuplicateUndoMetadata,
} from 'src/repositories/duplicate-undo-completion.js';
import { lockDuplicateOwner } from 'src/repositories/duplicate.repository.js';
import { currentAuth } from 'src/repositories/icloud-audit.repository.js';
import {
  associatedSeeds,
  requireEditFamilyCoverage,
  withEditFamilyTransaction,
} from 'src/repositories/icloud-edit-transaction.js';
import { DB } from 'src/schema/index.js';
import { anyUuid, asUuid, withHiddenContentFilter } from 'src/utils/database.js';
import { getHiddenContentQueryOptions } from 'src/utils/hidden-content.js';
import { clearICloudSuccessor } from 'src/utils/icloud-successor.js';
import { getLockedOwnerId, isLocked, isNotLocked } from 'src/utils/locked.js';
import { resendSharedDetails } from 'src/utils/shared-details.js';
import {
  TrashReviewAction,
  bookmarkName,
  escapeLikeTerm,
  toByteCount,
  trashActionSourceStatus,
  trashActionTargetStatus,
} from 'src/utils/trash-review.js';

/** Visibility and ownership scope applied to every trash read and mutation. */
export type TrashScopeOptions = {
  /** Owner id when the current session is PIN-unlocked so locked items are included. */
  lockedOwnerId?: string;
  /** Hidden-content filters applied for non-elevated sessions. */
  privacy?: HiddenContentQueryOptions;
  /** Optional library scope restriction (for example keeping personal and board trash separate). */
  libraryScope?: LibraryScope;
};

/** Bookmark participation descriptor for reviewed trash actions. */
export type TrashBookmarkChange = {
  auth: AuthDto;
  /** Selected bookmark ids, or undefined for all visible trashed bookmarks. */
  ids?: string[];
  /** Callback invoked inside the transaction with the mutated bookmark ids. */
  changed: (bookmarkIds: string[]) => void;
};

export type TrashItemsOptions = TrashScopeOptions & {
  terms: string[];
  type?: AssetType;
  /** Restricts results to items deleted at or before this timestamp. */
  deletedBefore?: Date;
  order: TrashItemSort;
  page: number;
  size: number;
  /** Includes or isolates saved links alongside media items. */
  bookmarks?: { auth: AuthDto; only: boolean };
};

export type TrashItemRow = {
  id: string;
  originalFileName: string;
  type: AssetType;
  status: AssetStatus;
  fileSizeInByte: number | string | null;
  deletedAt: Date | null;
  isLocked: boolean;
  isOffline: boolean;
  bookmark?: { url: string; previewAssetId: string | null; libraryScope: LibraryScope; albumNames: string[] };
};

/** Recorded metadata for a single item in a utility activity log entry. */
export type UtilityActivityItem = {
  assetId: string;
  fileName: string;
  bytes: number;
};

export type UtilityActivityRow = {
  id: string;
  action: UtilityActivityAction;
  createdAt: Date;
  items: UtilityActivityItem[];
};

/** Retention horizon and entry cap per owner and utility tool. */
export const UTILITY_ACTIVITY_RETENTION_DAYS = 365;
export const UTILITY_ACTIVITY_LIMIT = 500;

const SEQUENCED_TRASH_ACTIONS = new Set<TrashReviewAction>([
  TrashReviewAction.Trash,
  TrashReviewAction.Restore,
  TrashReviewAction.RestoreAll,
]);

const buildCombinedSearchPredicate = (columnExpr: ReturnType<typeof sql>, terms: string[]) =>
  sql<boolean>`${sql.join(
    [
      sql`true`,
      ...terms.map((term) => sql`f_unaccent(${columnExpr}) ilike '%' || f_unaccent(${escapeLikeTerm(term)}) || '%'`),
    ],
    sql` and `,
  )}`;

export class TrashRepository {
  constructor(
    @InjectKysely()
    private db: Kysely<DB>,
  ) {}

  getDeletedIds(): AsyncIterableIterator<{ id: string }> {
    return this.db.selectFrom('asset').select(['id']).where('status', '=', AssetStatus.Deleted).stream();
  }

  /** Returns narrowed sync state projections across the visible trash scope. */
  @GenerateSql({ params: [DummyValue.UUID] })
  getSyncStates(userId: string, options: TrashScopeOptions = {}, assetId?: string | string[]) {
    return this.scopedAssets(this.db, userId, 'listed', options)
      .$if(Boolean(assetId), (qb) =>
        qb.where('asset.id', '=', Array.isArray(assetId) ? anyUuid(assetId) : asUuid(assetId!)),
      )
      .select('asset.id as assetId')
      .select(
        sql<{
          assetId: string;
          deletedAt: string;
          status: AssetStatus;
          isOffline: boolean;
        }>`jsonb_build_object('assetId', asset.id, 'deletedAt', asset."deletedAt", 'status', asset.status, 'isOffline', asset."isOffline")`.as(
          'data',
        ),
      )
      .orderBy('asset.deletedAt', 'desc')
      .orderBy('asset.id', 'desc')
      .execute();
  }

  /** Summarizes visible trashed items, offline external items, total bytes, and pending deletions. */
  async getSummary(userId: string, options: TrashScopeOptions = {}) {
    const listedRow = await this.scopedAssets(this.db, userId, 'listed', options)
      .leftJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
      .select((eb) => [
        eb.fn.countAll<number>().as('count'),
        sql<string>`count(*) filter (where asset."isOffline" and asset.status = ${sql.lit(AssetStatus.Active)})`.as(
          'offline',
        ),
        sql<string>`coalesce(sum(asset_exif."fileSizeInByte"), 0)`.as('bytes'),
        sql<Date | null>`min(asset."deletedAt")`.as('oldestDeletedAt'),
      ])
      .executeTakeFirstOrThrow();

    const pendingRow = await this.scopedAssets(this.db, userId, AssetStatus.Deleted, options)
      .select((eb) => eb.fn.countAll<number>().as('count'))
      .executeTakeFirstOrThrow();

    return {
      count: Number(listedRow.count),
      offline: Number(listedRow.offline),
      bytes: toByteCount(listedRow.bytes),
      pendingDeletion: Number(pendingRow.count),
      oldestDeletedAt: listedRow.oldestDeletedAt ? new Date(listedRow.oldestDeletedAt) : null,
    };
  }

  /** Aggregates per-account trash counts, sizes, and items older than `before` across all users. */
  getEveryone(before: Date, holdBookmarks = false) {
    const trashedItems = this.db
      .selectFrom('asset')
      .leftJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
      .where('asset.status', '=', AssetStatus.Trashed)
      .where('asset.deletedAt', 'is not', null)
      .where('asset.visibility', '!=', AssetVisibility.Hidden)
      .select([
        'asset.ownerId',
        'asset.deletedAt',
        sql<string>`coalesce(asset_exif."fileSizeInByte", 0)`.as('bytes'),
        sql<boolean>`asset."deletedAt" < ${before}`.as('goes'),
      ])
      .unionAll(
        this.db
          .selectFrom('bookmark')
          .where('bookmark.deletedAt', 'is not', null)
          .select([
            'bookmark.ownerId',
            'bookmark.deletedAt',
            sql<string>`0::bigint`.as('bytes'),
            (holdBookmarks ? sql<boolean>`false` : sql<boolean>`bookmark."deletedAt" < ${before}`).as('goes'),
          ]),
      );

    return this.db
      .selectFrom(trashedItems.as('item'))
      .innerJoin('user', 'user.id', 'item.ownerId')
      .groupBy(['user.id', 'user.name'])
      .select((eb) => [
        'user.id as userId',
        'user.name as name',
        eb.fn.countAll<string>().as('count'),
        sql<string>`coalesce(sum(item.bytes), 0)`.as('bytes'),
        sql<Date | null>`min(item."deletedAt")`.as('oldestDeletedAt'),
        sql<string>`count(*) filter (where item.goes)`.as('older'),
      ])
      .orderBy(sql`count(*)`, 'desc')
      .execute();
  }

  /** Returns one paginated slice of trashed assets (and optionally saved links) with total count. */
  async getItems(userId: string, options: TrashItemsOptions) {
    if (options.bookmarks) {
      return this.getItemsWithBookmarks(userId, { ...options, bookmarks: options.bookmarks });
    }

    const filtered = this.scopedAssets(this.db, userId, 'listed', options)
      .leftJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
      .$if(Boolean(options.type), (qb) => qb.where('asset.type', '=', options.type as AssetType))
      .$if(Boolean(options.deletedBefore), (qb) => qb.where('asset.deletedAt', '<=', options.deletedBefore as Date))
      .$call((qb) => {
        let query = qb;
        for (const term of options.terms) {
          query = query.where(
            sql`f_unaccent(asset."originalFileName")`,
            'ilike',
            sql`'%' || f_unaccent(${escapeLikeTerm(term)}) || '%'`,
          );
        }
        return query;
      });

    const { count } = await filtered.select((eb) => eb.fn.countAll<number>().as('count')).executeTakeFirstOrThrow();

    let ordered = filtered.select([
      'asset.id',
      'asset.originalFileName',
      'asset.type',
      'asset.status',
      'asset.deletedAt',
      'asset.isOffline',
      'asset_exif.fileSizeInByte',
      isLocked('asset').as('isLocked'),
    ]);

    switch (options.order) {
      case TrashItemSort.Size: {
        ordered = ordered
          .orderBy('asset_exif.fileSizeInByte', (ob) => ob.desc().nullsLast())
          .orderBy('asset.id', 'asc');
        break;
      }
      case TrashItemSort.Name: {
        ordered = ordered.orderBy('asset.originalFileName', 'asc').orderBy('asset.id', 'asc');
        break;
      }
      case TrashItemSort.Soonest: {
        ordered = ordered.orderBy('asset.deletedAt', (ob) => ob.asc().nullsLast()).orderBy('asset.id', 'asc');
        break;
      }
      default: {
        ordered = ordered.orderBy('asset.deletedAt', (ob) => ob.desc().nullsLast()).orderBy('asset.id', 'desc');
        break;
      }
    }

    const rows: TrashItemRow[] = await ordered
      .limit(options.size + 1)
      .offset((options.page - 1) * options.size)
      .execute();

    const hasNextPage = rows.length > options.size;
    rows.splice(options.size);
    return { items: rows, hasNextPage, total: Number(count) };
  }

  /** Counts visible trashed bookmarks and returns the earliest deletion timestamp. */
  async getBookmarkSummary(auth: AuthDto) {
    const { count, oldestDeletedAt } = await this.scopedBookmarks(this.db, auth, true)
      .select((eb) => [
        eb.fn.countAll<string>().as('count'),
        sql<Date | null>`min(bookmark."deletedAt")`.as('oldestDeletedAt'),
      ])
      .executeTakeFirstOrThrow();
    return { count: Number(count), oldestDeletedAt: oldestDeletedAt ? new Date(oldestDeletedAt) : null };
  }

  /** Lists saved links targeted by a reviewed trash or restore action. */
  getReviewBookmarks(
    auth: AuthDto,
    action: TrashReviewAction,
    ids: string[] | undefined,
  ): Promise<(TrashBookmarkRow & { title: string; url: string })[]> {
    return this.scopedBookmarks(this.db, auth, action !== TrashReviewAction.Trash)
      .$if(ids !== undefined, (qb) => qb.where('bookmark.id', '=', anyUuid(ids ?? [])))
      .select([
        'bookmark.id',
        'bookmark.ownerId',
        'bookmark.deletedAt',
        'bookmark.isLocked',
        'bookmark.title',
        'bookmark.url',
      ])
      .orderBy('bookmark.id')
      .execute();
  }

  /** Initializes the bookmark trash retention clock once per library and returns its start instant. */
  async startBookmarkClock(): Promise<Date> {
    await sql`with started as (
        insert into system_metadata (key, value)
        values ('bookmark-trash-clock', jsonb_build_object('startedAt', now()))
        on conflict (key) do nothing returning key
      )
      update bookmark set "deletedAt" = now()
      where "deletedAt" is not null and exists (select 1 from started)`.execute(this.db);

    const { rows } = await sql<{ startedAt: Date }>`
      select (value->>'startedAt')::timestamptz as "startedAt" from system_metadata where key = 'bookmark-trash-clock'`.execute(
      this.db,
    );
    return new Date(rows[0].startedAt);
  }

  /** Permanently deletes bookmarks trashed at or before `cutoff` after ensuring the trash clock started. */
  async deleteExpiredBookmarks(cutoff: Date): Promise<number> {
    await this.startBookmarkClock();
    const result = await this.db.deleteFrom('bookmark').where('deletedAt', '<=', cutoff).executeTakeFirst();
    return Number(result.numDeletedRows);
  }

  /** Counts trashed assets and bookmarks deleted strictly before `cutoff`. */
  @GenerateSql({ params: [DummyValue.DATE] })
  async countTrashedBefore(cutoff: Date): Promise<number> {
    const { count } = await this.db
      .selectNoFrom((eb) =>
        eb(
          eb
            .selectFrom('asset')
            .select((innerEb) => innerEb.fn.countAll<number>().as('count'))
            .where('status', '=', AssetStatus.Trashed)
            .where('deletedAt', '<', cutoff)
            .$asScalar(),
          '+',
          eb
            .selectFrom('bookmark')
            .select((innerEb) => innerEb.fn.countAll<number>().as('count'))
            .where('deletedAt', '<', cutoff)
            .$asScalar(),
        ).as('count'),
      )
      .executeTakeFirstOrThrow();
    return Number(count);
  }

  /** Counts non-deleted assets added to any library at or after `since`. */
  @GenerateSql({ params: [DummyValue.DATE] })
  async countAddedSince(since: Date): Promise<number> {
    const { count } = await this.db
      .selectFrom('asset')
      .select((eb) => eb.fn.countAll<number>().as('count'))
      .where('createdAt', '>=', since)
      .where('deletedAt', 'is', null)
      .executeTakeFirstOrThrow();
    return Number(count);
  }

  /** Reads the review details for assets targeted by `action`. */
  async getReviewRows(
    userId: string,
    action: TrashReviewAction,
    ids: string[] | undefined,
    options: TrashScopeOptions = {},
  ): Promise<TrashReviewRow[]> {
    const rows = await this.buildReviewRowsQuery(userId, action, ids, options).orderBy('asset.id', 'asc').execute();
    return rows.map((row) => ({
      ...row,
      isLocked: row.isLocked,
      sharesOriginal: row.sharesOriginal,
    }));
  }

  /** Computes total bytes freed by `action` across the entire visible trash, excluding shared originals. */
  async getFreedBytes(userId: string, action: TrashReviewAction, options: TrashScopeOptions = {}): Promise<number> {
    const { bytes } = await this.db
      .selectFrom(this.buildReviewRowsQuery(userId, action, undefined, options).as('review'))
      .select(
        sql<string>`coalesce(sum(greatest(review."fileSizeInByte", 0)) filter (where not review."sharesOriginal"), 0)`.as(
          'bytes',
        ),
      )
      .executeTakeFirstOrThrow();
    return toByteCount(bytes);
  }

  /** Applies a reviewed trash, restore, or delete action under row and edit-family locks. */
  async applyReviewed(
    userId: string,
    action: TrashReviewAction,
    ids: string[] | undefined,
    options: TrashScopeOptions,
    verify: (rows: TrashScopeRow[], bookmarks: TrashBookmarkRow[]) => boolean,
    auth?: AuthDto,
    capture?: (sequencedAssetIds: string[]) => void,
    duplicateUndo?: DuplicateUndoClaim,
    captureUndoEffects?: (effects: DuplicateUndoEffects) => void,
    bookmarks?: TrashBookmarkChange,
  ): Promise<string[] | null> {
    if (!duplicateUndo && (!auth || !SEQUENCED_TRASH_ACTIONS.has(action))) {
      return this.db
        .transaction()
        .execute((trx) => this.applyReviewedWithin(trx, userId, action, ids, options, verify, bookmarks));
    }

    if (duplicateUndo && (action !== TrashReviewAction.Restore || ids === undefined)) {
      throw new ForbiddenException('duplicate_undo_claim_required');
    }
    if (!duplicateUndo && (auth!.user.id !== userId || auth!.sharedLink)) {
      throw new ForbiddenException('trash_owner_required');
    }

    const sourceStatus = trashActionSourceStatus(action);
    const initialRows = await this.scopedAssets(this.db, userId, sourceStatus, options)
      .$if(ids !== undefined, (qb) => qb.where('asset.id', '=', anyUuid(ids ?? [])))
      .select('asset.id')
      .execute();

    const selectedIds = initialRows.map(({ id }) => id).sort();
    const seedHint = await associatedSeeds(this.db, userId, duplicateUndo?.memberIds ?? selectedIds);
    const familySeed = duplicateUndo
      ? { ...seedHint, assetIds: [...new Set([...seedHint.assetIds, ...duplicateUndo.memberIds])].sort() }
      : seedHint;

    const committed = await withEditFamilyTransaction(
      this.db,
      userId,
      familySeed,
      async (tx) => {
        const binding = requireEditFamilyCoverage(tx, familySeed, familySeed.items.length > 0);
        if (duplicateUndo) {
          await sql`SET LOCAL lock_timeout = '5s'`.execute(tx);
          await requireDuplicateUndoClaim(tx, userId, duplicateUndo);
          await lockDuplicateUndoMetadata(tx, duplicateUndo);
        }

        const lockedIds = [
          ...new Set([...selectedIds, ...binding.family.assetIds, ...(duplicateUndo?.memberIds ?? [])]),
        ].sort();

        if (duplicateUndo) {
          await lockDuplicateOwner(tx, userId);
          for (const assetId of lockedIds) {
            await sql`SELECT pg_advisory_xact_lock(-1, hashtext(${assetId})::int)`.execute(tx);
          }
        }

        if (lockedIds.length > 0) {
          await tx
            .selectFrom('asset')
            .select('id')
            .where('ownerId', '=', userId)
            .where('id', '=', anyUuid(lockedIds))
            .orderBy('id')
            .forUpdate()
            .execute();
        }

        if (duplicateUndo) {
          await requireDuplicateUndoFamily(tx, userId, lockedIds);
        }

        const refreshedSeeds = await associatedSeeds(tx, userId, duplicateUndo ? lockedIds : selectedIds);
        requireEditFamilyCoverage(tx, refreshedSeeds, refreshedSeeds.items.length > 0);

        const liveAuth = await this.resolveLiveTrashAuth(tx, userId, auth, Boolean(duplicateUndo));
        const freshOptions = duplicateUndo
          ? await requireDuplicateUndoClaim(tx, userId, duplicateUndo)
          : {
              lockedOwnerId: getLockedOwnerId(liveAuth!),
              privacy: getHiddenContentQueryOptions(liveAuth!),
              libraryScope: options.libraryScope,
            };

        if (duplicateUndo) {
          await requireDuplicateUndoSelection(tx, userId, duplicateUndo, ids!, freshOptions);
        }

        const eligibleRows = await this.scopedAssets(tx, userId, sourceStatus, freshOptions)
          .$if(ids !== undefined, (qb) => qb.where('asset.id', '=', anyUuid(ids ?? [])))
          .select('asset.id')
          .execute();

        const selectedLookup = new Set(selectedIds);
        if (
          eligibleRows.some((row) => !selectedLookup.has(row.id)) ||
          (duplicateUndo && eligibleRows.length !== ids!.length)
        ) {
          throw new ConflictException('trash_selection_changed');
        }

        if (refreshedSeeds.items.length > 0 && action === TrashReviewAction.Trash && !binding.epoch?.trashEnabled) {
          throw new ConflictException('edit_trash_disabled');
        }

        const changed = await this.applyReviewedWithin(
          tx,
          userId,
          action,
          eligibleRows.map(({ id }) => id),
          freshOptions,
          verify,
          bookmarks && { ...bookmarks, auth: liveAuth! },
        );

        let undoEffects: DuplicateUndoEffects | undefined;
        if (duplicateUndo) {
          undoEffects = await restoreDuplicateUndoMetadata(tx, userId, duplicateUndo);
          const relinked = await tx
            .updateTable('asset')
            .set({ duplicateId: duplicateUndo.duplicateId })
            .where('ownerId', '=', userId)
            .where('id', 'in', duplicateUndo.memberIds)
            .where((eb) => eb.or([eb('duplicateId', 'is', null), eb('duplicateId', '=', duplicateUndo.duplicateId)]))
            .returning('id')
            .execute();
          if (relinked.length !== duplicateUndo.memberIds.length) {
            throw new ConflictException('duplicate_undo_selection_changed');
          }
        }

        const sequenced =
          binding.family.items.length > 0 ? (changed?.filter((id) => binding.family.assetIds.includes(id)) ?? []) : [];

        if (sequenced.length > 0) {
          const targetStatus = trashActionTargetStatus(action) as AssetStatus.Active | AssetStatus.Trashed;
          await this.appendStatusEffects(tx, userId, sequenced, targetStatus, binding.family.assetIds);

          const finalAuth = await this.resolveLiveTrashAuth(tx, userId, auth, Boolean(duplicateUndo));
          const finalScopeOptions = duplicateUndo
            ? await requireDuplicateUndoClaim(tx, userId, duplicateUndo)
            : {
                lockedOwnerId: getLockedOwnerId(finalAuth!),
                privacy: getHiddenContentQueryOptions(finalAuth!),
              };
          const verifiedRows = await this.scopedAssets(tx, userId, targetStatus, finalScopeOptions)
            .where('asset.id', '=', anyUuid(changed ?? []))
            .select('asset.id')
            .execute();
          if (verifiedRows.length !== changed!.length) {
            throw new ConflictException('trash_selection_changed');
          }
        }

        if (duplicateUndo) {
          await requireDuplicateUndoFamily(tx, userId, lockedIds);
          const finalOptions = await requireDuplicateUndoClaim(tx, userId, duplicateUndo);
          await requireDuplicateUndoSelection(tx, userId, duplicateUndo, ids!, finalOptions, true);
          const restoredRows = await this.scopedAssets(tx, userId, AssetStatus.Active, finalOptions)
            .where('asset.id', '=', anyUuid(ids!))
            .select('asset.id')
            .execute();
          if (restoredRows.length !== ids!.length) {
            throw new ConflictException('trash_selection_changed');
          }
          await requireDuplicateUndoClaim(tx, userId, duplicateUndo);
          await completeDuplicateUndo(tx, userId, duplicateUndo);
        }

        return { changed, sequenced, undoEffects };
      },
      familySeed.items.length > 0,
    );

    if (trashActionTargetStatus(action) === AssetStatus.Active) {
      await resendSharedDetails(this.db, committed.changed ?? []);
    }

    capture?.(committed.sequenced);
    if (committed.undoEffects) {
      captureUndoEffects?.(committed.undoEffects);
    }
    return committed.changed;
  }

  /** Appends status-transition local effects inside an already-locked edit family transaction. */
  async appendStatusEffects(
    tx: Transaction<DB>,
    userId: string,
    sequenced: string[],
    target: AssetStatus.Active | AssetStatus.Trashed,
    coveredAssetIds: string[],
  ) {
    const assetStackRows = await tx.selectFrom('asset').select('stackId').where('id', 'in', sequenced).execute();
    const stackIds = [...new Set(assetStackRows.flatMap((row) => (row.stackId ? [row.stackId] : [])))];

    const stacks =
      stackIds.length > 0
        ? await tx
            .selectFrom('stack')
            .select(['id', 'primaryAssetId'])
            .where('ownerId', '=', userId)
            .where('id', 'in', stackIds)
            .orderBy('id')
            .forUpdate()
            .execute()
        : [];

    const snapshots = [];
    for (const stack of stacks) {
      const members = await tx.selectFrom('asset').select('id').where('stackId', '=', stack.id).orderBy('id').execute();
      if (members.some((member) => !coveredAssetIds.includes(member.id))) {
        throw new ConflictException('edit_family_unstable');
      }
      snapshots.push({
        stackId: stack.id,
        primaryAssetId: stack.primaryAssetId,
        memberAssetIds: members.map(({ id }) => id),
      });
    }

    await new AssetLocalEffectRepository(tx).append(tx, userId, randomUUID(), {
      origin: { kind: target === AssetStatus.Trashed ? 'trash' : 'restore' },
      assets: sequenced.map((assetId) => ({ assetId, status: target, revoke: target === AssetStatus.Trashed })),
      stacks: snapshots,
    });
  }

  /** Restores trashed duplicate members authorized by a recorded duplicate-undo claim. */
  async restoreDuplicateUndo(
    userId: string,
    ids: string[],
    claim: DuplicateUndoClaim,
    capture?: (ids: string[]) => void,
    captureEffects?: (effects: DuplicateUndoEffects) => void,
  ): Promise<string[]> {
    const changed = await this.applyReviewed(
      userId,
      TrashReviewAction.Restore,
      ids,
      { lockedOwnerId: userId },
      () => true,
      undefined,
      capture,
      claim,
      captureEffects,
    );
    if (!changed) {
      throw new ConflictException('duplicate_undo_selection_changed');
    }
    return changed;
  }

  async enqueueLocalEffects(): Promise<number> {
    return new AssetLocalEffectRepository(this.db).enqueuePending();
  }

  /** Executes a reviewed trash/restore/delete transition inside an existing transaction. */
  async applyReviewedWithin(
    trx: Transaction<DB>,
    userId: string,
    action: TrashReviewAction,
    ids: string[] | undefined,
    options: TrashScopeOptions,
    verify: (rows: TrashScopeRow[], bookmarks: TrashBookmarkRow[]) => boolean,
    bookmarks?: TrashBookmarkChange,
  ): Promise<string[] | null> {
    const sourceStatus = trashActionSourceStatus(action);
    const targetStatus = trashActionTargetStatus(action);

    const lockedAssets = await this.scopedAssets(trx, userId, sourceStatus, options)
      .$if(ids !== undefined, (qb) => qb.where('asset.id', '=', anyUuid(ids ?? [])))
      .select(['asset.id', 'asset.ownerId', 'asset.status', 'asset.deletedAt', isLocked('asset').as('isLocked')])
      .orderBy('asset.id', 'asc')
      .forUpdate()
      .execute();

    const assetRows = lockedAssets.map((row) => ({ ...row, isLocked: row.isLocked }));
    const bookmarkRows = bookmarks
      ? await this.scopedBookmarks(trx, bookmarks.auth, action !== TrashReviewAction.Trash)
          .$if(bookmarks.ids !== undefined, (qb) => qb.where('bookmark.id', '=', anyUuid(bookmarks.ids ?? [])))
          .select(['bookmark.id', 'bookmark.ownerId', 'bookmark.deletedAt', 'bookmark.isLocked'])
          .orderBy('bookmark.id')
          .forUpdate()
          .execute()
      : [];

    if (!verify(assetRows, bookmarkRows)) {
      return null;
    }

    if (bookmarks) {
      bookmarks.changed(await this.mutateBookmarks(trx, action, bookmarkRows));
    }

    if (assetRows.length === 0) {
      return [];
    }

    const patch =
      targetStatus === AssetStatus.Active
        ? { status: targetStatus, deletedAt: null }
        : targetStatus === AssetStatus.Trashed
          ? { status: targetStatus, deletedAt: new Date() }
          : { status: targetStatus };

    const updated = await trx
      .updateTable('asset')
      .where('asset.id', '=', anyUuid(assetRows.map(({ id }) => id)))
      .where('asset.status', '=', sourceStatus)
      .set(patch)
      .returning('asset.id')
      .execute();

    const updatedIds = updated.map(({ id }) => id);
    if (targetStatus === AssetStatus.Active) {
      await clearICloudSuccessor(trx, updatedIds);
    }
    return updatedIds;
  }

  /** Restores selected trashed assets and returns the ids that transitioned back to active. */
  @GenerateSql({ params: [[DummyValue.UUID]] })
  async restoreAll(ids: string[], auth?: AuthDto, capture?: (ids: string[]) => void): Promise<string[]> {
    if (auth) {
      return (
        (await this.applyReviewed(
          auth.user.id,
          TrashReviewAction.Restore,
          ids,
          { lockedOwnerId: getLockedOwnerId(auth), privacy: getHiddenContentQueryOptions(auth) },
          () => true,
          auth,
          capture,
        )) ?? []
      );
    }

    if (ids.length === 0) {
      return [];
    }

    const restored = await this.db
      .updateTable('asset')
      .where('status', '=', AssetStatus.Trashed)
      .where('id', 'in', ids)
      .set({ status: AssetStatus.Active, deletedAt: null })
      .returning('id')
      .execute();

    const restoredIds = restored.map(({ id }) => id);
    await clearICloudSuccessor(this.db, restoredIds);
    await resendSharedDetails(this.db, restoredIds);
    return restoredIds;
  }

  /** Reads file names and byte sizes for owner assets to populate a utility activity record. */
  async getActivityItems(userId: string, ids: string[]): Promise<UtilityActivityItem[]> {
    if (ids.length === 0) {
      return [];
    }
    const rows = await this.db
      .selectFrom('asset')
      .leftJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
      .where('asset.ownerId', '=', asUuid(userId))
      .where('asset.id', '=', anyUuid(ids))
      .select(['asset.id', 'asset.originalFileName', 'asset_exif.fileSizeInByte'])
      .orderBy('asset_exif.fileSizeInByte', (ob) => ob.desc().nullsLast())
      .orderBy('asset.id')
      .execute();

    return rows.map((row) => ({
      assetId: row.id,
      fileName: row.originalFileName,
      bytes: toByteCount(row.fileSizeInByte),
    }));
  }

  /** Inserts a utility activity log entry and prunes entries exceeding retention days or entry cap. */
  async addUtilityActivity(entry: {
    userId: string;
    tool: UtilityActivityTool;
    action: UtilityActivityAction;
    items: UtilityActivityItem[];
  }): Promise<boolean> {
    const totalBytes = entry.items.reduce((sum, item) => sum + item.bytes, 0);
    return this.db.transaction().execute(async (tx) => {
      await sql`
        INSERT INTO public.utility_activity ("userId", tool, action, "itemCount", bytes, items)
        VALUES (${entry.userId}::uuid, ${entry.tool}, ${entry.action}, ${entry.items.length}, ${totalBytes},
          ${JSON.stringify(entry.items)}::text::jsonb)
      `.execute(tx);

      await sql`
        DELETE FROM public.utility_activity
        WHERE "userId" = ${entry.userId}::uuid
          AND tool = ${entry.tool}
          AND (
            "createdAt" < clock_timestamp() - make_interval(days => ${UTILITY_ACTIVITY_RETENTION_DAYS})
            OR id NOT IN (
              SELECT id FROM public.utility_activity
              WHERE "userId" = ${entry.userId}::uuid AND tool = ${entry.tool}
              ORDER BY "createdAt" DESC, id DESC
              LIMIT ${UTILITY_ACTIVITY_LIMIT}
            )
          )
      `.execute(tx);
      return true;
    });
  }

  /** Lists an account's recent utility activity for a given tool within the retention window. */
  async getUtilityActivity(userId: string, tool: UtilityActivityTool): Promise<UtilityActivityRow[]> {
    const { rows } = await sql<UtilityActivityRow>`
      SELECT id, action, "createdAt", items
      FROM public.utility_activity
      WHERE "userId" = ${userId}::uuid
        AND tool = ${tool}
        AND "createdAt" >= clock_timestamp() - make_interval(days => ${UTILITY_ACTIVITY_RETENTION_DAYS})
      ORDER BY "createdAt" DESC, id DESC
      LIMIT ${UTILITY_ACTIVITY_LIMIT}
    `.execute(this.db);
    return rows;
  }

  /** Returns the subset of `ids` currently visible to `userId` under the given lock and privacy scope. */
  async getVisibleIds(
    userId: string,
    ids: string[],
    { lockedOwnerId, privacy }: TrashScopeOptions,
  ): Promise<Set<string>> {
    if (ids.length === 0) {
      return new Set();
    }
    const rows = await this.db
      .selectFrom('asset')
      .where('asset.ownerId', '=', asUuid(userId))
      .where('asset.id', '=', anyUuid(ids))
      .where('asset.status', '!=', AssetStatus.Deleted)
      .where('asset.visibility', '!=', AssetVisibility.Hidden)
      .$if(lockedOwnerId !== userId, (qb) => qb.where(isNotLocked('asset')))
      .$call((qb) => withHiddenContentFilter(qb, privacy))
      .select('asset.id')
      .execute();
    return new Set(rows.map(({ id }) => id));
  }

  private scopedAssets(
    db: Kysely<DB>,
    userId: string,
    status: AssetStatus | 'listed',
    { lockedOwnerId, privacy, libraryScope }: TrashScopeOptions,
  ) {
    return db
      .selectFrom('asset')
      .where('asset.ownerId', '=', asUuid(userId))
      .$if(status === 'listed', (qb) =>
        qb.where('asset.deletedAt', 'is not', null).where('asset.status', '!=', AssetStatus.Deleted),
      )
      .$if(status !== 'listed', (qb) => qb.where('asset.status', '=', status as AssetStatus))
      .$if(status === AssetStatus.Active, (qb) => qb.where('asset.deletedAt', 'is', null))
      .where('asset.visibility', '!=', AssetVisibility.Hidden)
      .$if(lockedOwnerId !== userId, (qb) => qb.where(isNotLocked('asset')))
      .$if(Boolean(libraryScope), (qb) => qb.where('asset.libraryScope', '=', libraryScope!))
      .$call((qb) => withHiddenContentFilter(qb, privacy));
  }

  private scopedBookmarks(db: Kysely<DB>, auth: AuthDto, trashed: boolean) {
    return db
      .selectFrom('bookmark')
      .where(ownedBookmark(auth))
      .where('bookmark.deletedAt', trashed ? 'is not' : 'is', null);
  }

  private async getItemsWithBookmarks(
    userId: string,
    options: TrashItemsOptions & { bookmarks: { auth: AuthDto; only: boolean } },
  ) {
    const { auth, only } = options.bookmarks;

    const assetEntries = this.scopedAssets(this.db, userId, 'listed', options)
      .leftJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
      .where(sql<boolean>`${!only}`)
      .$if(Boolean(options.deletedBefore), (qb) => qb.where('asset.deletedAt', '<=', options.deletedBefore as Date))
      .where(buildCombinedSearchPredicate(sql`asset."originalFileName"`, options.terms))
      .select([
        'asset.id',
        sql<boolean>`false`.as('isBookmark'),
        'asset.deletedAt',
        sql<string | null>`asset_exif."fileSizeInByte"`.as('bytes'),
        sql<string>`asset."originalFileName"::text`.as('name'),
      ]);

    const bookmarkEntries = this.scopedBookmarks(this.db, auth, true)
      .$if(Boolean(options.deletedBefore), (qb) => qb.where('bookmark.deletedAt', '<=', options.deletedBefore as Date))
      .where(buildCombinedSearchPredicate(sql`concat_ws(' ', bookmark.title, bookmark.url)`, options.terms))
      .select([
        'bookmark.id',
        sql<boolean>`true`.as('isBookmark'),
        'bookmark.deletedAt',
        sql<string | null>`null::bigint`.as('bytes'),
        sql<string>`coalesce(nullif(btrim(bookmark.title), ''), bookmark.url)`.as('name'),
      ]);

    const orderByExpr = {
      [TrashItemSort.Size]: sql`bytes desc nulls last, id`,
      [TrashItemSort.Name]: sql`name, id`,
      [TrashItemSort.Soonest]: sql`"deletedAt", id`,
      [TrashItemSort.Recent]: sql`"deletedAt" desc, id desc`,
    }[options.order];

    const unionQuery = this.db.selectFrom(assetEntries.unionAll(bookmarkEntries).as('item'));
    const { count } = await unionQuery.select((eb) => eb.fn.countAll<string>().as('count')).executeTakeFirstOrThrow();

    const pageEntries = await unionQuery
      .select(['item.id', 'item.isBookmark'])
      .orderBy(orderByExpr)
      .limit(options.size + 1)
      .offset((options.page - 1) * options.size)
      .execute();

    const hasNextPage = pageEntries.length > options.size;
    pageEntries.splice(options.size);

    const hydrated = new Map<string, TrashItemRow>();
    const assetIds = pageEntries.filter((entry) => !entry.isBookmark).map((entry) => entry.id);
    if (assetIds.length > 0) {
      const assets = await this.scopedAssets(this.db, userId, 'listed', options)
        .leftJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
        .where('asset.id', '=', anyUuid(assetIds))
        .select([
          'asset.id',
          'asset.originalFileName',
          'asset.type',
          'asset.status',
          'asset.deletedAt',
          'asset.isOffline',
          'asset_exif.fileSizeInByte',
          isLocked('asset').as('isLocked'),
        ])
        .execute();
      for (const asset of assets) {
        hydrated.set(asset.id, asset);
      }
    }

    const bookmarkIds = pageEntries.filter((entry) => entry.isBookmark).map((entry) => entry.id);
    if (bookmarkIds.length > 0) {
      const canSeeLockedCollections = getLockedOwnerId(auth) === auth.user.id;
      const bookmarks = await this.scopedBookmarks(this.db, auth, true)
        .where('bookmark.id', '=', anyUuid(bookmarkIds))
        .select([
          'bookmark.id',
          'bookmark.title',
          'bookmark.url',
          'bookmark.deletedAt',
          'bookmark.isLocked',
          'bookmark.previewAssetId',
          'bookmark.libraryScope',
          sql<string[]>`array(select album."albumName" from album_bookmark membership
            join album on album.id = membership."albumId" and album."deletedAt" is null
              and (not album."isLocked" or ${canSeeLockedCollections})
            join album_user member on member."albumId" = album.id and member."userId" = ${auth.user.id}::uuid
            where membership."bookmarkId" = bookmark.id order by membership."createdAt", album.id limit 3)`.as(
            'albumNames',
          ),
        ])
        .execute();

      for (const { title, url, previewAssetId, libraryScope, albumNames, ...rest } of bookmarks) {
        hydrated.set(rest.id, {
          ...rest,
          originalFileName: bookmarkName({ title, url }),
          type: AssetType.Other,
          status: AssetStatus.Trashed,
          fileSizeInByte: null,
          isOffline: false,
          bookmark: { url, previewAssetId, libraryScope, albumNames },
        });
      }
    }

    return {
      items: pageEntries.flatMap(({ id }) => {
        const item = hydrated.get(id);
        return item ? [item] : [];
      }),
      hasNextPage,
      total: Number(count),
    };
  }

  private async mutateBookmarks(trx: Transaction<DB>, action: TrashReviewAction, rows: TrashBookmarkRow[]) {
    const ids = rows.map(({ id }) => id);
    if (ids.length === 0) {
      return ids;
    }

    if (trashActionTargetStatus(action) === AssetStatus.Deleted) {
      await trx.deleteFrom('bookmark').where('id', '=', anyUuid(ids)).execute();
      return ids;
    }

    await trx
      .updateTable('bookmark')
      .set({ deletedAt: action === TrashReviewAction.Trash ? new Date() : null })
      .where('id', '=', anyUuid(ids))
      .execute();
    return ids;
  }

  private buildReviewRowsQuery(
    userId: string,
    action: TrashReviewAction,
    ids: string[] | undefined,
    options: TrashScopeOptions,
  ) {
    return this.scopedAssets(this.db, userId, trashActionSourceStatus(action), options)
      .$if(ids !== undefined, (qb) => qb.where('asset.id', '=', anyUuid(ids ?? [])))
      .leftJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
      .select([
        'asset.id',
        'asset.ownerId',
        'asset.status',
        'asset.deletedAt',
        'asset.originalFileName',
        'asset_exif.fileSizeInByte',
        isLocked('asset').as('isLocked'),
        sql<boolean>`exists (
          select 1
          from asset as other
          where other.id != asset.id
            and other.status != ${sql.lit(AssetStatus.Deleted)}
            ${ids === undefined ? sql`` : sql`and not (other.id = ${anyUuid(ids)})`}
            and (
              other."originalPath" = asset."originalPath"
              or (
                asset."physicalOriginalFileId" is not null
                and other."physicalOriginalFileId" = asset."physicalOriginalFileId"
              )
            )
        )`.as('sharesOriginal'),
      ]);
  }

  private async resolveLiveTrashAuth(
    tx: Transaction<DB>,
    userId: string,
    auth: AuthDto | undefined,
    isDuplicateUndo: boolean,
  ): Promise<AuthDto | undefined> {
    if (isDuplicateUndo) {
      return undefined;
    }

    const live = auth!.session && !auth!.system ? await currentAuth(tx, userId, auth!.session.id, false) : auth;
    if (!live) {
      throw new ForbiddenException('trash_owner_session_required');
    }
    return live;
  }
}
