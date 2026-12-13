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
  isLinkPictureName,
  toByteCount,
  trashActionSourceStatus,
  trashActionTargetStatus,
} from 'src/utils/trash-review.js';
/**
 * Who is looking (FL-47). Everything this repository reads or changes is one owner's own media, and
 * only what that owner's session may see: Locked media only for the owner's elevated session
 * (`lockedOwnerId`), and nothing the owner's privacy filters hide from an ordinary session.
 */
export type TrashScopeOptions = {
  /** The owner, when their session is unlocked; their Locked media is then included. */
  lockedOwnerId?: string;
  /** Suppressed people, pets and tags, and hidden sensitive detections, for an ordinary session. */
  privacy?: HiddenContentQueryOptions;
  /** FL-1986: only items with this scope; a trash asked from Photos never takes an item that is also in Boards. */
  libraryScope?: LibraryScope;
};
/** FL-2026: the saved links a reviewed action also covers, read with this session's bookmark rules. */
export type TrashBookmarkChange = {
  auth: AuthDto;
  /** The chosen links; without it every link in the trash the session can see. */
  ids?: string[];
  /** Told, inside the transaction, what changed: the links, and the pictures deleted with them. */
  changed: (bookmarkIds: string[], pictureIds: string[]) => void;
};
export type TrashItemsOptions = TrashScopeOptions & {
  terms: string[];
  type?: AssetType;
  /** Only items deleted at or before this moment (those going within a number of days). */
  deletedBefore?: Date;
  order: TrashItemSort;
  page: number;
  size: number;
  /** FL-2026: also, or only, this session's saved links. */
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
/** One item of a utility activity entry, as stored: what it was when it was moved. */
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
/** How long, and how much, utility activity is kept per owner and tool (FL-47, FL-146). */
export const UTILITY_ACTIVITY_RETENTION_DAYS = 365;
export const UTILITY_ACTIVITY_LIMIT = 500;
export class TrashRepository {
  constructor(
    @InjectKysely()
    private db: Kysely<DB>,
  ) {}
  getDeletedIds(): AsyncIterableIterator<{
    id: string;
  }> {
    return this.db.selectFrom('asset').select(['id']).where('status', '=', AssetStatus.Deleted).stream();
  }
  /**
   * The owner's items in one lifecycle state, as far as this session may see them. The hidden video
   * part of a live photo follows its photo and is never listed or changed on its own.
   *
   * `listed` is what the trash shows, as the trash timeline always has: everything with a deletion
   * date that is not yet permanently deleted. That includes external-library originals the library
   * scan found missing: they stay `active` with a deletion date, and the scan brings them back. They
   * are listed but no action here changes them, because every action starts from `trashed` (or, for
   * a move to the trash, from `active` without a deletion date). An item the owner trashed whose file
   * went missing afterwards is `trashed` and is restored or deleted like any other.
   */
  private scope(
    db: Kysely<DB>,
    userId: string,
    status: AssetStatus | 'listed',
    { lockedOwnerId, privacy, libraryScope }: TrashScopeOptions,
  ) {
    return (
      db
        .selectFrom('asset')
        .where('asset.ownerId', '=', asUuid(userId))
        .$if(status === 'listed', (qb) =>
          qb.where('asset.deletedAt', 'is not', null).where('asset.status', '!=', AssetStatus.Deleted),
        )
        .$if(status !== 'listed', (qb) => qb.where('asset.status', '=', status as AssetStatus))
        // a missing external original is active with a deletion date; it is the library scan's, not the library's
        .$if(status === AssetStatus.Active, (qb) => qb.where('asset.deletedAt', 'is', null))
        .where('asset.visibility', '!=', AssetVisibility.Hidden)
        .$if(lockedOwnerId !== userId, (qb) => qb.where(isNotLocked('asset')))
        .$if(!!libraryScope, (qb) => qb.where('asset.libraryScope', '=', libraryScope!))
        .$call((qb) => withHiddenContentFilter(qb, privacy))
    );
  }
  /** Narrow mirror state over precisely the same owner/Locked/privacy scope as the trash counts. */
  @GenerateSql({ params: [DummyValue.UUID] })
  getSyncStates(userId: string, options: TrashScopeOptions = {}, assetId?: string | string[]) {
    return this.scope(this.db, userId, 'listed', options)
      .$if(!!assetId, (qb) => qb.where('asset.id', '=', Array.isArray(assetId) ? anyUuid(assetId) : asUuid(assetId!)))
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
  /** The trash counts the page shows: what is in it, and what is still being removed from storage. */
  async getSummary(userId: string, options: TrashScopeOptions = {}) {
    const listed = await this.scope(this.db, userId, 'listed', options)
      .leftJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
      .select((eb) => [
        eb.fn.countAll<number>().as('count'),
        // missing external originals the library scan put here; they are listed but no action changes them
        sql<string>`count(*) filter (where asset."isOffline" and asset.status = ${sql.lit(AssetStatus.Active)})`.as(
          'offline',
        ),
        sql<string>`coalesce(sum(asset_exif."fileSizeInByte"), 0)`.as('bytes'),
        // FL-539: the oldest item, which is removed for good first
        sql<Date | null>`min(asset."deletedAt")`.as('oldestDeletedAt'),
      ])
      .executeTakeFirstOrThrow();
    const deleted = await this.scope(this.db, userId, AssetStatus.Deleted, options)
      .select((eb) => eb.fn.countAll<number>().as('count'))
      .executeTakeFirstOrThrow();
    return {
      count: Number(listed.count),
      offline: Number(listed.offline),
      bytes: toByteCount(listed.bytes),
      pendingDeletion: Number(deleted.count),
      oldestDeletedAt: listed.oldestDeletedAt ? new Date(listed.oldestDeletedAt) : null,
    };
  }
  /**
   * FL-365: what waits in every account's trash, per account (counts and sizes only, never the
   * items), and how many were deleted before `before`: what a shorter keep time removes tonight.
   */
  getEveryone(before: Date) {
    // FL-2026: saved links wait here too; they take next to no space.
    const waiting = this.db
      .selectFrom('asset')
      .leftJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
      .where('asset.status', '=', AssetStatus.Trashed)
      .where('asset.deletedAt', 'is not', null)
      .where('asset.visibility', '!=', AssetVisibility.Hidden)
      .select(['asset.ownerId', 'asset.deletedAt', sql<string>`coalesce(asset_exif."fileSizeInByte", 0)`.as('bytes')])
      .unionAll(
        this.db
          .selectFrom('bookmark')
          .where('bookmark.deletedAt', 'is not', null)
          .select(['bookmark.ownerId', 'bookmark.deletedAt', sql<string>`0::bigint`.as('bytes')]),
      );
    return this.db
      .selectFrom(waiting.as('item'))
      .innerJoin('user', 'user.id', 'item.ownerId')
      .groupBy(['user.id', 'user.name'])
      .select((eb) => [
        'user.id as userId',
        'user.name as name',
        eb.fn.countAll<string>().as('count'),
        sql<string>`coalesce(sum(item.bytes), 0)`.as('bytes'),
        sql<Date | null>`min(item."deletedAt")`.as('oldestDeletedAt'),
        sql<string>`count(*) filter (where item."deletedAt" < ${before})`.as('older'),
      ])
      .orderBy(sql`count(*)`, 'desc')
      .execute();
  }
  /** One page of the owner's trash, filtered and ordered as the page asks, with the matching total. */
  async getItems(userId: string, options: TrashItemsOptions) {
    if (options.bookmarks) {
      return this.getItemsWithBookmarks(userId, { ...options, bookmarks: options.bookmarks });
    }
    const filtered = this.scope(this.db, userId, 'listed', options)
      .leftJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
      .$if(!!options.type, (qb) => qb.where('asset.type', '=', options.type as AssetType))
      .$if(!!options.deletedBefore, (qb) => qb.where('asset.deletedAt', '<=', options.deletedBefore as Date))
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
    let query = filtered.select([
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
        query = query.orderBy('asset_exif.fileSizeInByte', (ob) => ob.desc().nullsLast()).orderBy('asset.id', 'asc');
        break;
      }
      case TrashItemSort.Name: {
        query = query.orderBy('asset.originalFileName', 'asc').orderBy('asset.id', 'asc');
        break;
      }
      case TrashItemSort.Soonest: {
        query = query.orderBy('asset.deletedAt', (ob) => ob.asc().nullsLast()).orderBy('asset.id', 'asc');
        break;
      }
      default: {
        query = query.orderBy('asset.deletedAt', (ob) => ob.desc().nullsLast()).orderBy('asset.id', 'desc');
        break;
      }
    }
    const rows: TrashItemRow[] = await query
      .limit(options.size + 1)
      .offset((options.page - 1) * options.size)
      .execute();
    const hasNextPage = rows.length > options.size;
    rows.splice(options.size);
    return { items: rows, hasNextPage, total: Number(count) };
  }
  /** This session's own saved links, in the trash or out of it (FL-2026), by the bookmark rules. */
  private bookmarkScope(db: Kysely<DB>, auth: AuthDto, trashed: boolean) {
    return db
      .selectFrom('bookmark')
      .where(ownedBookmark(auth))
      .where('bookmark.deletedAt', trashed ? 'is not' : 'is', null);
  }

  /** FL-2026: how many saved links this session sees in its trash, and the one that goes first. */
  async getBookmarkSummary(auth: AuthDto) {
    const { count, oldestDeletedAt } = await this.bookmarkScope(this.db, auth, true)
      .select((eb) => [
        eb.fn.countAll<string>().as('count'),
        sql<Date | null>`min(bookmark."deletedAt")`.as('oldestDeletedAt'),
      ])
      .executeTakeFirstOrThrow();
    return { count: Number(count), oldestDeletedAt: oldestDeletedAt ? new Date(oldestDeletedAt) : null };
  }

  /**
   * FL-2026: one page of the trash with saved links among, or instead of, the other items. The page
   * is cut over both kinds together, in one order, and each kind is then read by its own rules.
   */
  private async getItemsWithBookmarks(
    userId: string,
    options: TrashItemsOptions & { bookmarks: { auth: AuthDto; only: boolean } },
  ) {
    const { auth, only } = options.bookmarks;
    const matches = (name: ReturnType<typeof sql>) =>
      sql<boolean>`${sql.join(
        [
          sql`true`,
          ...options.terms.map(
            (term) => sql`f_unaccent(${name}) ilike '%' || f_unaccent(${escapeLikeTerm(term)}) || '%'`,
          ),
        ],
        sql` and `,
      )}`;
    const assets = this.scope(this.db, userId, 'listed', options)
      .leftJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
      .where(sql<boolean>`${!only}`)
      .$if(!!options.deletedBefore, (qb) => qb.where('asset.deletedAt', '<=', options.deletedBefore as Date))
      .where(matches(sql`asset."originalFileName"`))
      .select([
        'asset.id',
        sql<boolean>`false`.as('isBookmark'),
        'asset.deletedAt',
        sql<string | null>`asset_exif."fileSizeInByte"`.as('bytes'),
        sql<string>`asset."originalFileName"::text`.as('name'),
      ]);
    const links = this.bookmarkScope(this.db, auth, true)
      .$if(!!options.deletedBefore, (qb) => qb.where('bookmark.deletedAt', '<=', options.deletedBefore as Date))
      .where(matches(sql`concat_ws(' ', bookmark.title, bookmark.url)`))
      .select([
        'bookmark.id',
        sql<boolean>`true`.as('isBookmark'),
        'bookmark.deletedAt',
        sql<string | null>`null::bigint`.as('bytes'),
        sql<string>`coalesce(nullif(btrim(bookmark.title), ''), bookmark.url)`.as('name'),
      ]);
    const order = {
      [TrashItemSort.Size]: sql`bytes desc nulls last, id`,
      [TrashItemSort.Name]: sql`name, id`,
      [TrashItemSort.Soonest]: sql`"deletedAt", id`,
      [TrashItemSort.Recent]: sql`"deletedAt" desc, id desc`,
    }[options.order];
    const matched = this.db.selectFrom(assets.unionAll(links).as('item'));
    const { count } = await matched.select((eb) => eb.fn.countAll<string>().as('count')).executeTakeFirstOrThrow();
    const page = await matched
      .select(['item.id', 'item.isBookmark'])
      .orderBy(order)
      .limit(options.size + 1)
      .offset((options.page - 1) * options.size)
      .execute();
    const hasNextPage = page.length > options.size;
    page.splice(options.size);
    const idsOf = (bookmarks: boolean) => page.filter((row) => row.isBookmark === bookmarks).map((row) => row.id);

    const rows = new Map<string, TrashItemRow>();
    const assetIds = idsOf(false);
    if (assetIds.length > 0) {
      const found = await this.scope(this.db, userId, 'listed', options)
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
      for (const row of found) rows.set(row.id, row);
    }
    const bookmarkIds = idsOf(true);
    if (bookmarkIds.length > 0) {
      const found = await this.bookmarkScope(this.db, auth, true)
        .where('bookmark.id', '=', anyUuid(bookmarkIds))
        .select([
          'bookmark.id',
          'bookmark.title',
          'bookmark.url',
          'bookmark.deletedAt',
          'bookmark.isLocked',
          'bookmark.previewAssetId',
          'bookmark.libraryScope',
          // Only collections this account is in; a Locked one is named only in an unlocked session.
          sql<string[]>`array(select album."albumName" from album_bookmark membership
            join album on album.id = membership."albumId" and album."deletedAt" is null
              and (not album."isLocked" or ${getLockedOwnerId(auth) === auth.user.id})
            join album_user member on member."albumId" = album.id and member."userId" = ${auth.user.id}::uuid
            where membership."bookmarkId" = bookmark.id order by membership."createdAt", album.id limit 3)`.as(
            'albumNames',
          ),
        ])
        .execute();
      for (const { title, url, previewAssetId, libraryScope, albumNames, ...row } of found) {
        rows.set(row.id, {
          ...row,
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
      items: page.flatMap(({ id }) => {
        const row = rows.get(id);
        return row ? [row] : [];
      }),
      hasNextPage,
      total: Number(count),
    };
  }

  /** FL-2026: the saved links an action would change, with what the review shows about each. */
  getReviewBookmarks(
    auth: AuthDto,
    action: TrashReviewAction,
    ids: string[] | undefined,
  ): Promise<(TrashBookmarkRow & { title: string; url: string })[]> {
    return this.bookmarkScope(this.db, auth, action !== TrashReviewAction.Trash)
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

  /** Change the links `rows` names, which this transaction has locked. Restoring keeps everything else about them. */
  private async changeBookmarks(trx: Transaction<DB>, action: TrashReviewAction, rows: TrashBookmarkRow[]) {
    const ids = rows.map((row) => row.id);
    if (ids.length === 0) {
      return { ids, pictureIds: [] };
    }
    if (trashActionTargetStatus(action) === AssetStatus.Deleted) {
      return { ids, pictureIds: await this.deleteBookmarks(trx, ids) };
    }
    await trx
      .updateTable('bookmark')
      .set({ deletedAt: action === TrashReviewAction.Trash ? new Date() : null })
      .where('id', '=', anyUuid(ids))
      .execute();
    return { ids, pictureIds: [] };
  }

  /**
   * Remove links for good, with their notes, tags and places in collections (the database cascades).
   * The picture Save a link stored for a card goes too: it is never shown on its own, and would
   * turn up in Boards as a file nobody added. Only that picture: one the owner filed, tagged,
   * rated, shared or locked apart from its link, or that any other link shows, is left alone.
   */
  private async deleteBookmarks(trx: Transaction<DB>, ids: string[]): Promise<string[]> {
    const pictures = await trx
      .selectFrom('bookmark')
      .innerJoin('asset', (join) =>
        join.onRef('asset.id', '=', 'bookmark.previewAssetId').onRef('asset.ownerId', '=', 'bookmark.ownerId'),
      )
      .where('bookmark.id', '=', anyUuid(ids))
      .where('asset.status', '=', AssetStatus.Active)
      .where('asset.deletedAt', 'is', null)
      .where('asset.libraryScope', '=', LibraryScope.Design)
      .where('asset.isFavorite', '=', false)
      .where('asset.stackId', 'is', null)
      .where(
        sql<boolean>`not exists (select 1 from bookmark other where other."previewAssetId" = asset.id and not (other.id = ${anyUuid(ids)}))
          and not exists (select 1 from album_asset where album_asset."assetId" = asset.id)
          and not exists (select 1 from tag_asset where tag_asset."assetId" = asset.id)
          and not exists (select 1 from shared_link_asset where shared_link_asset."assetId" = asset.id)
          and not exists (select 1 from asset_exif where asset_exif."assetId" = asset.id and asset_exif.rating is not null)
          and (bookmark."isLocked" or not exists (select 1 from asset_lock where asset_lock."assetId" = asset.id))`,
      )
      .select(['asset.id', 'asset.originalFileName', 'bookmark.url'])
      .execute();
    const pictureIds = [
      ...new Set(pictures.filter((row) => isLinkPictureName(row.url, row.originalFileName)).map((row) => row.id)),
    ];
    await trx.deleteFrom('bookmark').where('id', '=', anyUuid(ids)).where('deletedAt', 'is not', null).execute();
    if (pictureIds.length > 0) {
      await trx
        .updateTable('asset')
        .set({ status: AssetStatus.Deleted, deletedAt: new Date() })
        .where('id', '=', anyUuid(pictureIds))
        .execute();
    }
    return pictureIds;
  }

  /**
   * FL-2026: before this release a trashed link could not be seen or restored, and nothing cleaned it
   * out. Those links start their days in the Trash now, once per library, so none goes before its owner
   * could have seen it. A plain key, as `frameleaf-served`: src/enum.ts is pinned by the schema catalog.
   */
  async startBookmarkClock(): Promise<void> {
    await sql`with started as (
        insert into system_metadata (key, value)
        values ('bookmark-trash-clock', jsonb_build_object('startedAt', now()))
        on conflict (key) do nothing returning key
      )
      update bookmark set "deletedAt" = now()
      where "deletedAt" is not null and exists (select 1 from started)`.execute(this.db);
  }

  /**
   * FL-2026: the automatic clean-out. Removes every account's saved links trashed at or before
   * `cutoff` for good; a link restored since is not in the trash and is never touched. Returns the
   * pictures that went with them, whose files the caller removes.
   */
  async deleteExpiredBookmarks(cutoff: Date): Promise<{ count: number; pictureIds: string[] }> {
    await this.startBookmarkClock();
    return this.db.transaction().execute(async (trx) => {
      const expired = await trx
        .selectFrom('bookmark')
        .where('deletedAt', '<=', cutoff)
        .select('id')
        .orderBy('id')
        .forUpdate()
        .execute();
      const ids = expired.map((row) => row.id);
      return { count: ids.length, pictureIds: ids.length > 0 ? await this.deleteBookmarks(trx, ids) : [] };
    });
  }

  /** FL-518: items in every account's Trash deleted before `cutoff` (what the tidy-up removes), saved links included. */
  @GenerateSql({ params: [DummyValue.DATE] })
  async countTrashedBefore(cutoff: Date): Promise<number> {
    const { count } = await this.db
      .selectNoFrom((eb) =>
        eb(
          eb
            .selectFrom('asset')
            .select((eb) => eb.fn.countAll<number>().as('count'))
            .where('status', '=', AssetStatus.Trashed)
            .where('deletedAt', '<', cutoff)
            .$asScalar(),
          '+',
          eb
            .selectFrom('bookmark')
            .select((eb) => eb.fn.countAll<number>().as('count'))
            .where('deletedAt', '<', cutoff)
            .$asScalar(),
        ).as('count'),
      )
      .executeTakeFirstOrThrow();
    return Number(count);
  }

  /** FL-518: photos and videos added to any library since `since` and still there. */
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

  /**
   * The set an action would change, with what the review shows about each item. `ids` names the
   * items for the actions that take them; without it the whole visible trash is the set.
   */
  async getReviewRows(
    userId: string,
    action: TrashReviewAction,
    ids: string[] | undefined,
    options: TrashScopeOptions = {},
  ): Promise<TrashReviewRow[]> {
    const rows = await this.reviewRowsQuery(userId, action, ids, options).orderBy('asset.id', 'asc').execute();
    return rows.map((row) => ({ ...row, isLocked: !!row.isLocked, sharesOriginal: !!row.sharesOriginal }));
  }

  /**
   * FL-539: the bytes an action over the whole visible trash frees, counted the way its review counts
   * them (`summarizeTrashReview`: every item's size, less the originals another item still uses), in
   * the database instead of reading every row of the trash for each summary.
   */
  async getFreedBytes(userId: string, action: TrashReviewAction, options: TrashScopeOptions = {}): Promise<number> {
    const { bytes } = await this.db
      .selectFrom(this.reviewRowsQuery(userId, action, undefined, options).as('review'))
      .select(
        sql<string>`coalesce(sum(greatest(review."fileSizeInByte", 0)) filter (where not review."sharesOriginal"), 0)`.as(
          'bytes',
        ),
      )
      .executeTakeFirstOrThrow();
    return toByteCount(bytes);
  }

  private reviewRowsQuery(
    userId: string,
    action: TrashReviewAction,
    ids: string[] | undefined,
    options: TrashScopeOptions,
  ) {
    return this.scope(this.db, userId, trashActionSourceStatus(action), options)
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
        // Another asset naming the same original keeps it on disk; `FileDelete` refuses a path a
        // live row still names (see PhysicalFileRepository.deleteUnreferencedPath). A row already
        // being removed, or one of the chosen items itself, does not keep it. Items of a whole-trash
        // review are still counted, so the review can under-report freed space but never promise it.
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
  /**
   * Apply a reviewed action. The set is found again inside the transaction and its rows are locked
   * before `verify` compares it with the review, so nothing can join or leave it between the check
   * and the change. Returns the changed ids, or null when `verify` refused the set.
   */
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
    if (
      !duplicateUndo &&
      (!auth || ![TrashReviewAction.Trash, TrashReviewAction.Restore, TrashReviewAction.RestoreAll].includes(action))
    )
      return this.db
        .transaction()
        .execute((trx) => this.applyReviewedWithin(trx, userId, action, ids, options, verify, bookmarks));
    if (duplicateUndo && (action !== TrashReviewAction.Restore || ids === undefined))
      throw new ForbiddenException('duplicate_undo_claim_required');
    if (!duplicateUndo && (auth!.user.id !== userId || auth!.sharedLink))
      throw new ForbiddenException('trash_owner_required');
    const source = trashActionSourceStatus(action);
    const hints = await this.scope(this.db, userId, source, options)
      .$if(ids !== undefined, (qb) => qb.where('asset.id', '=', anyUuid(ids ?? [])))
      .select('asset.id')
      .execute();
    const selected = hints.map((row) => row.id).sort();
    const associated = await associatedSeeds(this.db, userId, duplicateUndo?.memberIds ?? selected);
    const seed = duplicateUndo
      ? { ...associated, assetIds: [...new Set([...associated.assetIds, ...duplicateUndo.memberIds])].sort() }
      : associated;
    const committed = await withEditFamilyTransaction(
      this.db,
      userId,
      seed,
      async (tx) => {
        const binding = requireEditFamilyCoverage(tx, seed, seed.items.length > 0);
        if (duplicateUndo) {
          await sql`SET LOCAL lock_timeout = '5s'`.execute(tx);
          await requireDuplicateUndoClaim(tx, userId, duplicateUndo);
          await lockDuplicateUndoMetadata(tx, duplicateUndo);
        }
        const locked = [
          ...new Set([...selected, ...binding.family.assetIds, ...(duplicateUndo?.memberIds ?? [])]),
        ].sort();
        if (duplicateUndo) {
          await lockDuplicateOwner(tx, userId);
          for (const id of locked) await sql`SELECT pg_advisory_xact_lock(-1, hashtext(${id})::int)`.execute(tx);
        }
        if (locked.length > 0)
          await tx
            .selectFrom('asset')
            .select('id')
            .where('ownerId', '=', userId)
            // one array parameter: a whole-trash action can name more items than PostgreSQL allows parameters
            .where('id', '=', anyUuid(locked))
            .orderBy('id')
            .forUpdate()
            .execute();
        if (duplicateUndo) await requireDuplicateUndoFamily(tx, userId, locked);
        const refreshed = await associatedSeeds(tx, userId, duplicateUndo ? locked : selected);
        requireEditFamilyCoverage(tx, refreshed, refreshed.items.length > 0);
        const live = duplicateUndo
          ? undefined
          : auth!.session && !auth!.system
            ? await currentAuth(tx, userId, auth!.session.id, false)
            : auth;
        if (!duplicateUndo && !live) throw new ForbiddenException('trash_owner_session_required');
        const freshOptions = duplicateUndo
          ? await requireDuplicateUndoClaim(tx, userId, duplicateUndo)
          : {
              lockedOwnerId: getLockedOwnerId(live!),
              privacy: getHiddenContentQueryOptions(live!),
              libraryScope: options.libraryScope,
            };
        if (duplicateUndo) await requireDuplicateUndoSelection(tx, userId, duplicateUndo, ids!, freshOptions);
        const eligible = await this.scope(tx, userId, source, freshOptions)
          .$if(ids !== undefined, (qb) => qb.where('asset.id', '=', anyUuid(ids ?? [])))
          .select('asset.id')
          .execute();
        const selectedIds = new Set(selected);
        if (eligible.some((row) => !selectedIds.has(row.id)) || (duplicateUndo && eligible.length !== ids!.length))
          throw new ConflictException('trash_selection_changed');
        if (refreshed.items.length > 0 && action === TrashReviewAction.Trash && !binding.epoch?.trashEnabled)
          throw new ConflictException('edit_trash_disabled');
        const changed = await this.applyReviewedWithin(
          tx,
          userId,
          action,
          eligible.map((row) => row.id),
          freshOptions,
          verify,
          // the links follow the session as it is now, like the assets
          bookmarks && { ...bookmarks, auth: live! },
        );
        let undoEffects: DuplicateUndoEffects | undefined;
        if (duplicateUndo) {
          undoEffects = await restoreDuplicateUndoMetadata(tx, userId, duplicateUndo);
          const linked = await tx
            .updateTable('asset')
            .set({ duplicateId: duplicateUndo.duplicateId })
            .where('ownerId', '=', userId)
            .where('id', 'in', duplicateUndo.memberIds)
            .where((eb) => eb.or([eb('duplicateId', 'is', null), eb('duplicateId', '=', duplicateUndo.duplicateId)]))
            .returning('id')
            .execute();
          if (linked.length !== duplicateUndo.memberIds.length)
            throw new ConflictException('duplicate_undo_selection_changed');
        }
        const sequenced =
          binding.family.items.length > 0 ? (changed?.filter((id) => binding.family.assetIds.includes(id)) ?? []) : [];
        if (sequenced.length > 0) {
          const target = trashActionTargetStatus(action) as AssetStatus.Active | AssetStatus.Trashed;
          await this.appendStatusEffects(tx, userId, sequenced, target, binding.family.assetIds);
          // A stream counter wait must not preserve expired elevation or stale privacy at COMMIT.
          const finalAuth = duplicateUndo
            ? undefined
            : auth!.session && !auth!.system
              ? await currentAuth(tx, userId, auth!.session.id, false)
              : auth;
          if (!duplicateUndo && !finalAuth) throw new ForbiddenException('trash_owner_session_required');
          const safe = await this.scope(
            tx,
            userId,
            target,
            duplicateUndo
              ? await requireDuplicateUndoClaim(tx, userId, duplicateUndo)
              : {
                  lockedOwnerId: getLockedOwnerId(finalAuth!),
                  privacy: getHiddenContentQueryOptions(finalAuth!),
                },
          )
            .where('asset.id', '=', anyUuid(changed ?? []))
            .select('asset.id')
            .execute();
          if (safe.length !== changed!.length) throw new ConflictException('trash_selection_changed');
        }
        if (duplicateUndo) {
          await requireDuplicateUndoFamily(tx, userId, locked);
          const finalOptions = await requireDuplicateUndoClaim(tx, userId, duplicateUndo);
          await requireDuplicateUndoSelection(tx, userId, duplicateUndo, ids!, finalOptions, true);
          const safe = await this.scope(tx, userId, AssetStatus.Active, finalOptions)
            .where('asset.id', '=', anyUuid(ids!))
            .select('asset.id')
            .execute();
          if (safe.length !== ids!.length) throw new ConflictException('trash_selection_changed');
          await requireDuplicateUndoClaim(tx, userId, duplicateUndo);
          await completeDuplicateUndo(tx, userId, duplicateUndo);
        }
        return { changed, sequenced, undoEffects };
      },
      seed.items.length > 0,
    );
    if (trashActionTargetStatus(action) === AssetStatus.Active) {
      await resendSharedDetails(this.db, committed.changed ?? []);
    }
    capture?.(committed.sequenced);
    if (committed.undoEffects) captureUndoEffects?.(committed.undoEffects);
    return committed.changed;
  }

  /** Same-transaction effects; the caller already holds current authority and the complete asset family. */
  async appendStatusEffects(
    tx: Transaction<DB>,
    userId: string,
    sequenced: string[],
    target: AssetStatus.Active | AssetStatus.Trashed,
    coveredAssetIds: string[],
  ) {
    const stackIds = (await tx.selectFrom('asset').select('stackId').where('id', 'in', sequenced).execute()).flatMap(
      (row) => (row.stackId ? [row.stackId] : []),
    );
    const stacks =
      stackIds.length > 0
        ? await tx
            .selectFrom('stack')
            .select(['id', 'primaryAssetId'])
            .where('ownerId', '=', userId)
            .where('id', 'in', [...new Set(stackIds)])
            .orderBy('id')
            .forUpdate()
            .execute()
        : [];
    const snapshots = [];
    for (const stack of stacks) {
      const members = await tx.selectFrom('asset').select('id').where('stackId', '=', stack.id).orderBy('id').execute();
      if (members.some((row) => !coveredAssetIds.includes(row.id))) throw new ConflictException('edit_family_unstable');
      snapshots.push({
        stackId: stack.id,
        primaryAssetId: stack.primaryAssetId,
        memberAssetIds: members.map((row) => row.id),
      });
    }
    await new AssetLocalEffectRepository(tx).append(tx, userId, randomUUID(), {
      origin: { kind: target === AssetStatus.Trashed ? 'trash' : 'restore' },
      assets: sequenced.map((assetId) => ({ assetId, status: target, revoke: target === AssetStatus.Trashed })),
      stacks: snapshots,
    });
  }

  /** Narrow worker entry: sessionless restoration requires this exact recorded Undo's live claim. */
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
    if (!changed) throw new ConflictException('duplicate_undo_selection_changed');
    return changed;
  }

  async enqueueLocalEffects(): Promise<number> {
    return new AssetLocalEffectRepository(this.db).enqueuePending();
  }

  /** Same-transaction primitive: caller retains configuration/family and current-session authority. */
  async applyReviewedWithin(
    trx: Transaction<DB>,
    userId: string,
    action: TrashReviewAction,
    ids: string[] | undefined,
    options: TrashScopeOptions,
    verify: (rows: TrashScopeRow[], bookmarks: TrashBookmarkRow[]) => boolean,
    bookmarks?: TrashBookmarkChange,
  ): Promise<string[] | null> {
    const source = trashActionSourceStatus(action);
    const target = trashActionTargetStatus(action);
    const found = await this.scope(trx, userId, source, options)
      .$if(ids !== undefined, (qb) => qb.where('asset.id', '=', anyUuid(ids ?? [])))
      .select(['asset.id', 'asset.ownerId', 'asset.status', 'asset.deletedAt', isLocked('asset').as('isLocked')])
      .orderBy('asset.id', 'asc')
      .forUpdate()
      .execute();
    const rows = found.map((row) => ({ ...row, isLocked: !!row.isLocked }));
    const links = bookmarks
      ? await this.bookmarkScope(trx, bookmarks.auth, action !== TrashReviewAction.Trash)
          .$if(bookmarks.ids !== undefined, (qb) => qb.where('bookmark.id', '=', anyUuid(bookmarks.ids ?? [])))
          .select(['bookmark.id', 'bookmark.ownerId', 'bookmark.deletedAt', 'bookmark.isLocked'])
          .orderBy('bookmark.id')
          .forUpdate()
          .execute()
      : [];
    if (!verify(rows, links)) {
      return null;
    }
    if (bookmarks) {
      const { ids: changed, pictureIds } = await this.changeBookmarks(trx, action, links);
      bookmarks.changed(changed, pictureIds);
    }
    if (rows.length === 0) {
      return [];
    }
    const changes =
      target === AssetStatus.Active
        ? { status: target, deletedAt: null }
        : target === AssetStatus.Trashed
          ? { status: target, deletedAt: new Date() }
          : { status: target };
    const updated = await trx
      .updateTable('asset')
      .where('asset.id', '=', anyUuid(rows.map((row) => row.id)))
      .where('asset.status', '=', source)
      .set(changes)
      .returning('asset.id')
      .execute();
    if (target === AssetStatus.Active) {
      await clearICloudSuccessor(
        trx,
        updated.map((row) => row.id),
      );
    }
    return updated.map((row) => row.id);
  }
  /** Restores chosen items that are still in the trash, and says which ones actually were. */
  @GenerateSql({ params: [[DummyValue.UUID]] })
  async restoreAll(ids: string[], auth?: AuthDto, capture?: (ids: string[]) => void): Promise<string[]> {
    if (auth)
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
  /**
   * The name and size of each changed original, for a utility activity entry. Read after the change,
   * from the owner's own rows only.
   */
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
  /**
   * Record one utility change (FL-47): a move to the trash or its undo, with its items. Keeps the
   * newest `UTILITY_ACTIVITY_LIMIT` entries of the owner's tool from the last
   * `UTILITY_ACTIVITY_RETENTION_DAYS` days. Returns false, recording nothing, while the fork schema
   * is not writable (a database handoff); the change itself has already been made.
   */
  async addUtilityActivity(entry: {
    userId: string;
    tool: UtilityActivityTool;
    action: UtilityActivityAction;
    items: UtilityActivityItem[];
  }): Promise<boolean> {
    const bytes = entry.items.reduce((sum, item) => sum + item.bytes, 0);
    return this.db.transaction().execute(async (trx) => {
      await sql`
        INSERT INTO public.utility_activity ("userId", tool, action, "itemCount", bytes, items)
        VALUES (${entry.userId}::uuid, ${entry.tool}, ${entry.action}, ${entry.items.length}, ${bytes},
          ${JSON.stringify(entry.items)}::text::jsonb)
      `.execute(trx);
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
      `.execute(trx);
      return true;
    });
  }
  /** The owner's utility activity for one tool, newest first, within the retention window. */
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
  /**
   * Which of these items the session may still see (FL-47): the owner's own, not the hidden part of
   * a live photo, Locked media only for the owner's unlocked session, and nothing the privacy filters
   * hide. Utility activity names only these; a permanently deleted item has no row and is not named.
   */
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
}
