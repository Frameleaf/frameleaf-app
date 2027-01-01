import { Injectable } from '@nestjs/common';
import { Kysely, RawBuilder, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { FeedItemKind } from 'src/dtos/feed.dto.js';
import { AlbumKind, SharedSpaceEventType } from 'src/enum.js';
import { DB } from 'src/schema/index.js';
import { FeedTables } from 'src/schema/tables/asset-reaction.table.js';
import { linkAlbumIds, linkIncludesSubAlbums } from 'src/utils/album-subtree.js';
import { hiddenByOwnerRules, hiddenContentOrOthersRules, isPrintBack } from 'src/utils/database.js';
import { HiddenContentQueryOptions } from 'src/utils/hidden-content.js';
import { isDefaultVisible } from 'src/utils/locked.js';

/** How many item ids one grouped feed item carries; `count` still says how many there are. */
export const FEED_ASSET_ID_LIMIT = 50;
/**
 * A source row last written by a transaction older than this many transactions counts on every page without
 * the snapshot test: it committed long before any first page still being read, and its `xmin` may be frozen
 * or too old to place in the current transaction epoch.
 */
const FEED_SNAPSHOT_XID_AGE = 100_000_000;
/** The unseen badge counts no further than this. */
export const FEED_UNSEEN_LIMIT = 100;

/**
 * The last item shown, and what the traversal's first page saw: its database snapshot (`pg_snapshot` text)
 * when that fits in a cursor, or else a time cutoff (`cutoff`, the first page's own `now()`, to the millisecond).
 */
export type FeedCursor = { createdAt: Date; id: string; snapshot?: string; cutoff?: Date };

export type FeedRow = {
  id: string;
  kind: string;
  actorId: string | null;
  actorName: string | null;
  albumId: string | null;
  albumName: string | null;
  albumKind: AlbumKind | null;
  assetIds: string[];
  count: number;
  createdAt: Date;
  comment: string | null;
  emoji: string | null;
  /** The snapshot this page was read in, for the next page's cursor. */
  snapshot: string;
  /** This page's `now()` to the millisecond, the cursor's cutoff when the snapshot is too long to carry. */
  cutoff: Date;
};

export type AssetReactionRow = { userId: string; userName: string; emoji: string; createdAt: Date };

/** A shared album or space an item is in, with the activity on the item there. */
export type AssetSharingPlaceRow = {
  albumId: string;
  name: string;
  kind: AlbumKind;
  memberCount: number;
  reactionCount: number;
  commentCount: number;
  /** The newest reaction or comment there by someone other than the viewer. */
  latestActivityAt: Date | null;
};

export type AssetSharingPersonRow = { id: string; name: string };

const SPACE = sql.lit(AlbumKind.Space);
const NO_ALBUM = sql`'00000000-0000-0000-0000-000000000000'::uuid`;
// every time in the feed is cut to the millisecond, so a cursor read back from JSON names the exact row
const ms = (column: RawBuilder<unknown>) => sql`date_trunc('milliseconds', ${column})`;
const utcDay = (column: RawBuilder<unknown>) => sql`to_char(${column} at time zone 'UTC', 'YYYY-MM-DD')`;

/**
 * FL-861: the family feed. One query merges, for one viewer, what other people did that the viewer can
 * see: new items in shared albums and spaces, partner arrivals, comments and likes, and emoji reactions.
 *
 * Privacy is decided here, per viewer, on every read: an item that is trashed, Locked
 * (`isDefaultVisible`) or hidden by the viewer's hidden-content filter or by its owner's Locked rules
 * (`hiddenContentOrOthersRules`) is never named, and a group or comment left with nothing visible is
 * dropped. Feed items are ordered by (createdAt, id) and paged by that key, never by offset, so rows
 * written while someone reads do not shift the pages they have not read yet.
 */
@Injectable()
export class FeedRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {}

  private get feedDb() {
    return this.db.withTables<FeedTables>();
  }

  async getPage(
    viewerId: string,
    options: HiddenContentQueryOptions,
    { before, take }: { before?: FeedCursor; take: number },
  ): Promise<FeedRow[]> {
    const { rows } = await sql<FeedRow>`
      ${this.feedSql(viewerId, options, { snapshot: before?.snapshot, cutoff: before?.cutoff, beforeAt: before?.createdAt })}
      select feed.id, feed.kind, feed."actorId", actor.name as "actorName", feed."albumId",
        album."albumName" as "albumName", album.kind as "albumKind", feed."assetIds", feed.count, feed."createdAt",
        feed.comment, feed.emoji, pg_current_snapshot()::text as snapshot,
        date_trunc('milliseconds', now()) as cutoff
      from feed
      left join "user" actor on actor.id = feed."actorId"
      left join album on album.id = feed."albumId"
      ${before ? sql`where (feed."createdAt", feed.id) < (${before.createdAt}::timestamptz, ${before.id}::text)` : sql``}
      order by feed."createdAt" desc, feed.id desc
      limit ${take}
    `.execute(this.db);
    return rows;
  }

  async countSince(viewerId: string, options: HiddenContentQueryOptions, since: Date | undefined): Promise<number> {
    const { rows } = await sql<{ count: number }>`
      ${this.feedSql(viewerId, options, { since, includeAssetIds: false, branchLimit: FEED_UNSEEN_LIMIT })}
      select count(*)::int as count from (
        select 1 from feed ${since ? sql`where feed."createdAt" > ${since}::timestamptz` : sql``}
        limit ${FEED_UNSEEN_LIMIT}
      ) unseen
    `.execute(this.db);
    return rows[0]?.count ?? 0;
  }

  async getSeenAt(userId: string): Promise<Date | undefined> {
    const row = await this.feedDb
      .selectFrom('feed_seen')
      .select('seenAt')
      .where('userId', '=', userId)
      .executeTakeFirst();
    return row ? new Date(row.seenAt as unknown as Date) : undefined;
  }

  /** Moves the mark forward only: marking an older moment never makes seen items unseen again. */
  async setSeenAt(userId: string, seenAt: Date): Promise<void> {
    await this.feedDb
      .insertInto('feed_seen')
      .values({ userId, seenAt: seenAt as never })
      .onConflict((oc) =>
        oc.column('userId').doUpdateSet({ seenAt: sql`greatest(feed_seen."seenAt", excluded."seenAt")` as never }),
      )
      .execute();
  }

  async upsertReaction(dto: { userId: string; assetId: string; albumId: string | null; emoji: string }): Promise<void> {
    await sql`
      insert into asset_reaction ("userId", "assetId", "albumId", emoji)
      values (${dto.userId}::uuid, ${dto.assetId}::uuid, ${dto.albumId}::uuid, ${dto.emoji})
      on conflict ("userId", "assetId", (coalesce("albumId", ${NO_ALBUM})))
      do update set emoji = excluded.emoji, "createdAt" = now()
    `.execute(this.db);
  }

  async deleteReaction(dto: { userId: string; assetId: string; albumId: string | null }): Promise<void> {
    await this.feedDb
      .deleteFrom('asset_reaction')
      .where('userId', '=', dto.userId)
      .where('assetId', '=', dto.assetId)
      .where((eb) => (dto.albumId ? eb('albumId', '=', dto.albumId) : eb('albumId', 'is', null)))
      .execute();
  }

  /**
   * The reactions to an item in one album or space, from people who are still its members; or, with no
   * album, the reactions on the item itself from its owner and from people it is still shared with.
   */
  async getReactions(assetId: string, albumId: string | null): Promise<AssetReactionRow[]> {
    const { rows } = await sql<AssetReactionRow>`
      select r."userId", u.name as "userName", r.emoji, r."createdAt"
      from asset_reaction r
      inner join "user" u on u.id = r."userId" and u."deletedAt" is null
      inner join asset on asset.id = r."assetId"
      where r."assetId" = ${assetId}::uuid
        and ${
          albumId
            ? sql`r."albumId" = ${albumId}::uuid
              and exists (select 1 from album_user au where au."albumId" = r."albumId" and au."userId" = r."userId")`
            : sql`r."albumId" is null and ${this.directReactorStillHasAccess()}`
        }
      order by r."createdAt", r."userId"
    `.execute(this.db);
    return rows;
  }

  /** The item is in the album or space, and the viewer may see it there. */
  async isVisibleInAlbum(albumId: string, assetId: string, options: HiddenContentQueryOptions): Promise<boolean> {
    const { rows } = await sql<{ id: string }>`
      select asset.id from asset
      inner join album_asset aa on aa."assetId" = asset.id and aa."albumId" = ${albumId}::uuid
      where asset.id = ${assetId}::uuid and ${this.visible('asset', options)}
    `.execute(this.db);
    return rows.length > 0;
  }

  /** The item is the user's own, or its owner shares it with them directly (an item share). */
  async isOwnOrSharedDirectly(userId: string, assetId: string): Promise<boolean> {
    const { rows } = await sql<{ id: string }>`
      select asset.id from asset
      where asset.id = ${assetId}::uuid and asset."deletedAt" is null
        and (asset."ownerId" = ${userId}::uuid or exists (
          select 1 from asset_user_share share
          where share."assetId" = asset.id and share."ownerId" = asset."ownerId" and share."sharedWithId" = ${userId}::uuid
        ))
    `.execute(this.db);
    return rows.length > 0;
  }

  async getAssetOwnerId(assetId: string): Promise<string | undefined> {
    const row = await this.db.selectFrom('asset').select('ownerId').where('id', '=', assetId).executeTakeFirst();
    return row?.ownerId;
  }

  /**
   * The shared albums and spaces (a space always, an album or collection with more than one member) that hold
   * the item, that the viewer is in, and where the item reaches their members: never a Locked, trashed or
   * rule-hidden item, which reaches partners only. `options` adds the viewer's own filters (`feedViewerOptions`)
   * for someone else's item; the owner passes none, so their list names everyone who can see it. Reactions count
   * as `getReactions` does (people still in it) and comments as the activity panel does (0 when turned off).
   */
  async getSharingPlaces(
    viewerId: string,
    assetId: string,
    options: HiddenContentQueryOptions,
  ): Promise<AssetSharingPlaceRow[]> {
    const viewer = sql`${viewerId}::uuid`;
    const { rows } = await sql<AssetSharingPlaceRow>`
      with place as (
        select album.id, album."albumName", album.kind, album."isActivityEnabled", aa."createdAt" as "addedAt",
          (select count(*) from album_user member
            inner join "user" mu on mu.id = member."userId" and mu."deletedAt" is null
            where member."albumId" = album.id)::int as "memberCount"
        from album_asset aa
        inner join album on album.id = aa."albumId" and album."deletedAt" is null
        inner join asset on asset.id = aa."assetId"
        where aa."assetId" = ${assetId}::uuid
          and exists (select 1 from album_user me where me."albumId" = album.id and me."userId" = ${viewer})
          and ${this.shareable('asset')} and ${this.visible('asset', options)}
          and (album.kind <> ${SPACE} or asset.is_nsfw is not true)
      )
      select place.id as "albumId", place."albumName" as name, place.kind, place."memberCount",
        reactions.count as "reactionCount", comments.count as "commentCount",
        greatest(reactions.latest, comments.latest) as "latestActivityAt"
      from place
      cross join lateral (
        select count(*)::int as count, max(${ms(sql`r."createdAt"`)}) filter (where r."userId" <> ${viewer}) as latest
        from asset_reaction r
        inner join "user" ru on ru.id = r."userId" and ru."deletedAt" is null
        where r."albumId" = place.id and r."assetId" = ${assetId}::uuid
          and exists (select 1 from album_user au where au."albumId" = r."albumId" and au."userId" = r."userId")
      ) reactions
      cross join lateral (
        select count(*)::int as count,
          max(${ms(sql`activity."createdAt"`)}) filter (where activity."userId" is distinct from ${viewer}) as latest
        from activity
        left join "user" author on author.id = activity."userId" and author."deletedAt" is null
        where place."isActivityEnabled" and activity."albumId" = place.id and activity."assetId" = ${assetId}::uuid
          and not activity."isLiked" and (author.id is not null or activity."remoteAuthorId" is not null)
      ) comments
      where place.kind = ${SPACE} or place."memberCount" > 1
      order by place."addedAt", place.id
    `.execute(this.db);
    return rows;
  }

  /** The reactions on the item itself (no album), counted as `getReactions` does, and the newest by someone else. */
  async getOwnReactionSummary(
    viewerId: string,
    assetId: string,
  ): Promise<{ reactionCount: number; latestActivityAt: Date | null }> {
    const { rows } = await sql<{ reactionCount: number; latestActivityAt: Date | null }>`
      select count(*)::int as "reactionCount",
        max(${ms(sql`r."createdAt"`)}) filter (where r."userId" <> ${viewerId}::uuid) as "latestActivityAt"
      from asset_reaction r
      inner join "user" u on u.id = r."userId" and u."deletedAt" is null
      inner join asset on asset.id = r."assetId"
      where r."assetId" = ${assetId}::uuid and r."albumId" is null and ${this.directReactorStillHasAccess()}
    `.execute(this.db);
    return rows[0] ?? { reactionCount: 0, latestActivityAt: null };
  }

  /**
   * The owner's partners who hold a copy of the item (FL-326 copies already passed the partnership's scope, Locked
   * and guardian rules), while the partnership lasts (ending one stops its copies following) and the copy is not
   * trashed.
   */
  async getSharingPartners(assetId: string): Promise<AssetSharingPersonRow[]> {
    const { rows } = await sql<AssetSharingPersonRow>`
      select distinct u.id, u.name
      from asset
      inner join asset_origin origin on origin."sourceAssetId" = asset.id and origin.following
        and origin."partnerSharedById" = asset."ownerId"
      inner join asset copy on copy.id = origin."assetId" and copy."ownerId" = origin."ownerId" and copy."deletedAt" is null
      inner join partner on partner."sharedById" = asset."ownerId" and partner."sharedWithId" = origin."ownerId"
      inner join "user" u on u.id = origin."ownerId" and u."deletedAt" is null
      where asset.id = ${assetId}::uuid
      order by u.name, u.id
    `.execute(this.db);
    return rows;
  }

  /** The people the owner shares the item with directly, while it can reach them (never Locked or rule-hidden). */
  async getSharingDirectShares(assetId: string): Promise<AssetSharingPersonRow[]> {
    const { rows } = await sql<AssetSharingPersonRow>`
      select u.id, u.name
      from asset_user_share share
      inner join asset on asset.id = share."assetId" and asset."ownerId" = share."ownerId"
      inner join "user" u on u.id = share."sharedWithId" and u."deletedAt" is null
      where share."assetId" = ${assetId}::uuid and ${this.shareable('asset')}
      order by u.name, u.id
    `.execute(this.db);
    return rows;
  }

  /**
   * Live public links that show the item: links to it, and album links whose album (or another album the link
   * reaches) holds it. Upload-only and expired links show nothing; nor does any link a Locked or rule-hidden item.
   */
  async countSharingLinks(assetId: string): Promise<number> {
    const { rows } = await sql<{ count: number }>`
      select count(*)::int as count
      from shared_link
      inner join "user" link_owner on link_owner.id = shared_link."userId"
        and link_owner."deletedAt" is null
        and (link_owner."accessEndsAt" is null or link_owner."accessEndsAt" > now())
      inner join asset on asset.id = ${assetId}::uuid
      left join album on album.id = shared_link."albumId" and album."deletedAt" is null
      where not shared_link."uploadOnly" and (shared_link."expiresAt" is null or shared_link."expiresAt" > now())
        and ${this.shareable('asset')}
        and (
          exists (select 1 from shared_link_asset link_asset
            where link_asset."sharedLinkId" = shared_link.id and link_asset."assetId" = asset.id)
          or (album.id is not null and exists (select 1 from album_asset in_album
            where in_album."assetId" = asset.id
              and in_album."albumId" in ${linkAlbumIds(sql.ref('album.id'), sql.ref('shared_link.userId'), linkIncludesSubAlbums())}))
        )
    `.execute(this.db);
    return rows[0]?.count ?? 0;
  }

  /** The item can reach people other than its owner's partners: not trashed, not Locked, not a print back, not hidden by its owner's Locked rules. */
  private shareable(alias: string) {
    return sql<boolean>`(${sql.ref(`${alias}.deletedAt`)} is null and ${isDefaultVisible(alias)} and not ${isPrintBack(alias)} and not ${hiddenByOwnerRules(alias)})`;
  }

  /** A reaction with no album still counts while its author owns the item or it is still shared with them. */
  private directReactorStillHasAccess() {
    return sql<boolean>`(r."userId" = asset."ownerId" or exists (
      select 1 from asset_user_share share
      where share."assetId" = r."assetId" and share."ownerId" = asset."ownerId" and share."sharedWithId" = r."userId"
    ))`;
  }

  /** Not trashed, not Locked, and not hidden from this viewer by any filter or Locked rule. */
  private visible(alias: string, options: HiddenContentQueryOptions) {
    const hidden = hiddenContentOrOthersRules(options, alias);
    return sql<boolean>`(${sql.ref(`${alias}.deletedAt`)} is null and ${isDefaultVisible(alias)}${
      hidden ? sql` and not ${hidden}` : sql``
    })`;
  }

  /**
   * `snapshot` is the database snapshot the traversal's first page was read in. Later pages count a source row
   * only if it was committed in that snapshot (`pg_visible_in_snapshot` on the row's `xmin`), so a row
   * committed after the first page, whatever time it carries, cannot move a group the caller has not reached
   * yet past the cursor; it shows on the next first page instead. Privacy checks still run on every page.
   * A row updated after the first page also has a new `xmin`, so it leaves the later pages of that traversal.
   * Accepted limits (a family feed, where a missed group shows on the next refresh): a write made inside a
   * subtransaction (`pg_visible_in_snapshot` cannot place those), or one by a transaction older than
   * `FEED_SNAPSHOT_XID_AGE`, can still land mid-traversal.
   */
  private feedSql(
    viewerId: string,
    options: HiddenContentQueryOptions,
    {
      snapshot,
      cutoff,
      since,
      beforeAt,
      includeAssetIds = true,
      branchLimit,
    }: Partial<Pick<FeedCursor, 'snapshot' | 'cutoff'>> & {
      since?: Date;
      beforeAt?: Date;
      includeAssetIds?: boolean;
      branchLimit?: number;
    } = {},
  ) {
    const viewer = sql`${viewerId}::uuid`;
    const current = sql`pg_snapshot_xmax(pg_current_snapshot())::text::bigint`;
    const upTo = (alias: string) => {
      if (!snapshot) {
        // without a snapshot, a time cutoff: rows stamped no later than the first page's own time, so every row
        // that page could see stays on later pages. Keep raw column sargable for B-tree indexes.
        return cutoff
          ? sql`and ${sql.ref(`${alias}.createdAt`)} < date_trunc('milliseconds', ${cutoff}::timestamptz) + interval '1 millisecond'`
          : sql``;
      }
      const xmin = sql`${sql.ref(`${alias}.xmin`)}::text::bigint`;
      // the row's 32-bit xmin in the 64-bit form a snapshot holds: the current epoch, or the one before
      const xid8 = sql`((((${current} >> 32) - (case when ${xmin} > (${current} & 4294967295) then 1 else 0 end)) << 32) | ${xmin})::text::xid8`;
      return sql`and (age(${sql.ref(`${alias}.xmin`)}) >= ${sql.lit(FEED_SNAPSHOT_XID_AGE)} or pg_visible_in_snapshot(${xid8}, ${snapshot}::pg_snapshot))`;
    };
    // Push SARGable time bounds directly on raw createdAt columns so PostgreSQL can use B-tree indexes
    // instead of wrapping the column in date_trunc('milliseconds', ...).
    // Note: date_trunc('milliseconds', x) > d  <=>  x >= date_trunc('milliseconds', d) + interval '1 millisecond'
    //       date_trunc('milliseconds', x) <= b <=>  x <  date_trunc('milliseconds', b) + interval '1 millisecond'
    const timeWindow = (alias: string, groupedByUtcDay: boolean) => {
      const col = sql.ref(`${alias}.createdAt`);
      const after = since
        ? sql`and ${col} >= date_trunc('milliseconds', ${since}::timestamptz) + interval '1 millisecond'`
        : sql``;
      const before = !beforeAt
        ? sql``
        : groupedByUtcDay
          ? sql`and ${col} < ((date_trunc('day', ${beforeAt}::timestamptz at time zone 'UTC') + interval '1 day') at time zone 'UTC')`
          : sql`and ${col} < date_trunc('milliseconds', ${beforeAt}::timestamptz) + interval '1 millisecond'`;
      return sql`${after} ${before}`;
    };
    const cap = (branch: RawBuilder<unknown>) =>
      branchLimit ? sql`(select * from (${branch}) capped limit ${sql.lit(branchLimit)})` : branch;
    const visible = this.visible('asset', options);
    const assetIds = (order: RawBuilder<unknown>) =>
      includeAssetIds
        ? sql`(array_agg(asset.id order by ${order}))[1:${sql.lit(FEED_ASSET_ID_LIMIT)}]`
        : sql`'{}'::uuid[]`;

    const albumAddedBranch = sql`
        -- someone else's items added to a shared album, grouped per person, album and day
        select ${sql.lit(FeedItemKind.AssetsAdded)}::text as kind,
          'album:' || aa."albumId" || ':' || asset."ownerId" || ':' || ${utcDay(sql`aa."createdAt"`)} as id,
          asset."ownerId" as "actorId", aa."albumId" as "albumId",
          ${assetIds(sql`aa."createdAt" desc, asset.id desc`)} as "assetIds",
          count(*)::int as count, max(${ms(sql`aa."createdAt"`)}) as "createdAt",
          null::text as comment, null::text as emoji
        from member_album ma
        inner join album_asset aa on aa."albumId" = ma."albumId"
        inner join asset on asset.id = aa."assetId"
        where ma.kind <> ${SPACE} and asset."ownerId" <> ${viewer}
          and exists (select 1 from album_user owner_member
            where owner_member."albumId" = aa."albumId" and owner_member."userId" = asset."ownerId")
          and ${visible} ${upTo('aa')} ${timeWindow('aa', true)}
        group by aa."albumId", asset."ownerId", ${utcDay(sql`aa."createdAt"`)}`;

    const spaceAddedBranch = sql`
        -- items another member added to a shared space and still in it, grouped per person, space and day; an
        -- item added more than once that day counts once, at its latest addition
        select ${sql.lit(FeedItemKind.AssetsAdded)}::text as kind,
          'space:' || added."albumId" || ':' || added."actorId" || ':' || added.day as id,
          added."actorId" as "actorId", added."albumId" as "albumId",
          ${assetIds(sql`added."addedAt" desc, asset.id desc`)} as "assetIds",
          count(*)::int as count, max(added."addedAt") as "createdAt",
          null::text as comment, null::text as emoji
        from (
          select event."albumId", event."actorId", ${utcDay(sql`event."createdAt"`)} as day, item.id as "assetId",
            max(${ms(sql`event."createdAt"`)}) as "addedAt"
          from member_album ma
          inner join shared_space_event event on event."albumId" = ma."albumId"
          cross join lateral unnest(event."assetIds") as item(id)
          where ma.kind = ${SPACE} and event.type = ${sql.lit(SharedSpaceEventType.AssetsAdded)}
            and event."actorId" is not null and event."actorId" <> ${viewer} ${upTo('event')} ${timeWindow('event', true)}
          group by event."albumId", event."actorId", ${utcDay(sql`event."createdAt"`)}, item.id
        ) added
        inner join asset on asset.id = added."assetId"
        where exists (select 1 from album_asset in_space
            where in_space."albumId" = added."albumId" and in_space."assetId" = asset.id)
          and ${visible}
        group by added."albumId", added."actorId", added.day`;

    const partnerBranch = sql`
        -- a partner's items arriving in the viewer's library (their own copies), grouped per partner and day
        select ${sql.lit(FeedItemKind.PartnerAssets)}::text as kind,
          'partner:' || origin."partnerSharedById" || ':' || ${utcDay(sql`origin."createdAt"`)} as id,
          origin."partnerSharedById" as "actorId", null::uuid as "albumId",
          ${assetIds(sql`origin."createdAt" desc, asset.id desc`)} as "assetIds",
          count(*)::int as count, max(${ms(sql`origin."createdAt"`)}) as "createdAt",
          null::text as comment, null::text as emoji
        from asset_origin origin
        inner join asset on asset.id = origin."assetId" and asset."ownerId" = ${viewer}
        where origin."ownerId" = ${viewer} and origin."partnerSharedById" <> ${viewer} and ${visible}
          ${upTo('origin')} ${timeWindow('origin', true)}
        group by origin."partnerSharedById", ${utcDay(sql`origin."createdAt"`)}`;

    const activityBranch = sql`
        -- comments and likes in a shared album (a space's are read from its events below), on the album or an item still in it
        select case when activity."isLiked" then ${sql.lit(FeedItemKind.Like)} else ${sql.lit(FeedItemKind.Comment)} end as kind,
          'activity:' || activity.id as id, activity."userId" as "actorId", activity."albumId" as "albumId",
          case when activity."assetId" is null then '{}'::uuid[] else array[activity."assetId"] end as "assetIds",
          case when activity."assetId" is null then 0 else 1 end as count,
          ${ms(sql`activity."createdAt"`)} as "createdAt", activity.comment as comment, null::text as emoji
        from member_album ma
        inner join activity on activity."albumId" = ma."albumId"
        left join asset on asset.id = activity."assetId"
        where ma.kind <> ${SPACE} and activity."userId" is not null and activity."userId" <> ${viewer}
          and (activity."assetId" is null or (${visible} and exists (select 1 from album_asset in_album
            where in_album."albumId" = activity."albumId" and in_album."assetId" = asset.id)))
          ${upTo('activity')} ${timeWindow('activity', false)}`;

    const spaceEventBranch = sql`
        -- comments, replies and likes in a shared space, on the space or on an item still in it
        select case when event.type = ${sql.lit(SharedSpaceEventType.Like)} then ${sql.lit(FeedItemKind.Like)} else ${sql.lit(FeedItemKind.Comment)} end as kind,
          'space-event:' || event.id as id, event."actorId" as "actorId", event."albumId" as "albumId",
          case when activity."assetId" is null then '{}'::uuid[] else array[activity."assetId"] end as "assetIds",
          case when activity."assetId" is null then 0 else 1 end as count,
          ${ms(sql`event."createdAt"`)} as "createdAt", case when activity."isLiked" then null else activity.comment end as comment, null::text as emoji
        from member_album ma
        inner join shared_space_event event on event."albumId" = ma."albumId"
        inner join activity on activity.id = event."activityId"
        left join asset on asset.id = activity."assetId"
        where ma.kind = ${SPACE}
          and event.type in (${sql.lit(SharedSpaceEventType.Comment)}, ${sql.lit(SharedSpaceEventType.Reply)}, ${sql.lit(SharedSpaceEventType.Like)})
          and event."actorId" is not null and event."actorId" <> ${viewer} ${upTo('event')} ${timeWindow('event', false)}
          and (activity."assetId" is null or (${visible} and exists (select 1 from album_asset in_space
            where in_space."albumId" = event."albumId" and in_space."assetId" = asset.id)))`;

    const reactionBranch = sql`
        -- emoji reactions: in an album or space the viewer and the reactor are both still members of, on an
        -- item still in it; or on the viewer's own item, from someone it is still shared with
        select ${sql.lit(FeedItemKind.Reaction)}::text as kind, 'reaction:' || r.id as id,
          r."userId" as "actorId", r."albumId" as "albumId", array[r."assetId"] as "assetIds", 1 as count,
          ${ms(sql`r."createdAt"`)} as "createdAt", null::text as comment, r.emoji as emoji
        from asset_reaction r
        inner join asset on asset.id = r."assetId"
        left join member_album ma on ma."albumId" = r."albumId"
        where r."userId" <> ${viewer} and ${visible} ${upTo('r')} ${timeWindow('r', false)}
          and (
            (ma."albumId" is not null
              and exists (select 1 from album_user au where au."albumId" = r."albumId" and au."userId" = r."userId")
              and exists (select 1 from album_asset in_album
                where in_album."albumId" = r."albumId" and in_album."assetId" = r."assetId"))
            or (r."albumId" is null and asset."ownerId" = ${viewer} and ${this.directReactorStillHasAccess()})
          )`;

    return sql`
      with member_album as (
        select au."albumId", album.kind
        from album_user au
        inner join album on album.id = au."albumId" and album."deletedAt" is null
        where au."userId" = ${viewer}
      ),
      feed as (
        ${sql.join(
          [albumAddedBranch, spaceAddedBranch, partnerBranch, activityBranch, spaceEventBranch, reactionBranch].map(
            cap,
          ),
          sql` union all `,
        )}
      )
    `;
  }
}
