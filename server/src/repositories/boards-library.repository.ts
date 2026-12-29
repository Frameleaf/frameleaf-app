import { Injectable, NotFoundException } from '@nestjs/common';
import { Kysely, type RawBuilder, type SqlBool, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import type { DB } from 'src/schema/index.js';
import { AlbumKind, AlbumUserRole, AssetType, AssetVisibility, LibraryScope } from 'src/enum.js';
import { uuidV7Floor } from 'src/repositories/album-summary.repository.js';
import {
  ALL_CREATORS,
  type BoardsChoices,
  type BoardsLibraryChoices,
  chooseBoards,
  noteUndo,
  undoBoards,
} from 'src/utils/boards-library.js';
import { BOARDS_LIBRARY_KEY } from 'src/utils/library-scope.js';

const NOTHING_CHOSEN: BoardsLibraryChoices = { collections: {}, creators: {}, changedAt: new Date(0).toISOString() };

const storedChoices = async (db: Kysely<DB>, ownerId: string): Promise<BoardsLibraryChoices | undefined> => {
  const { rows } = await sql<{ value: BoardsLibraryChoices }>`
    select value from user_metadata where "userId" = ${ownerId}::uuid and key = ${BOARDS_LIBRARY_KEY}`.execute(db);
  return rows[0]?.value;
};

const choose = (
  choices: BoardsLibraryChoices,
  kind: 'collections' | 'creators',
  id: string,
  { shown, at, undo }: { shown: boolean; at: string; undo?: string },
  place: { inside: string[]; above: string[] },
): BoardsLibraryChoices => {
  const was = choices[kind];
  const notes = choices.undo?.[kind] ?? {};
  // Changed again since: that later choice stands.
  const now = undo ? (undoBoards(was, notes, id, undo) ?? was) : chooseBoards(was, id, shown, at, place);
  const { [id]: _, ...others } = notes;
  return {
    ...choices,
    [kind]: now,
    undo: {
      ...choices.undo,
      [kind]: undo ? (now === was ? notes : others) : noteUndo(notes, id, at, [was, now], place),
    },
  };
};

const ownedAlbum = (alias: string, ownerId: string) => sql<SqlBool>`(
  ${sql.ref(`${alias}.deletedAt`)} is null and ${sql.ref(`${alias}.kind`)} != ${AlbumKind.Space}
  and ${sql.ref(`${alias}.libraryScope`)} in (${LibraryScope.Design}, ${LibraryScope.Both})
  and exists (
    select 1 from album_user where album_user."albumId" = ${sql.ref(`${alias}.id`)}
      and album_user."userId" = ${ownerId}::uuid and album_user.role = ${AlbumUserRole.Owner}
  )
)`;

const choiceRows = ({ [ALL_CREATORS]: _, ...choices }: BoardsChoices) => sql`
  select key::uuid as id, value ->> 'shown' = 'true' as shown, (value ->> 'at') collate "C" as at
  from jsonb_each(${JSON.stringify(choices)}::text::jsonb)`;

/**
 * `reason ("assetId", at)`: each item a shown collection or creator holds, with when that was chosen. A collection
 * without a choice of its own follows the one it is in. With `ids`, only for those items.
 *
 * Times are compared as the text `toISOString` wrote, so a mark that is not one cannot make the query fail.
 */
const reasons = (
  ownerId: string,
  { collections, creators }: BoardsLibraryChoices,
  ids?: string[],
): RawBuilder<unknown> => {
  const everyone = creators[ALL_CREATORS];
  const only = (assetId: string) => (ids ? sql`where ${sql.ref(assetId)} = any(${ids}::uuid[])` : sql``);
  return sql`collection_choice as (${choiceRows(collections)}), creator_choice as (${choiceRows(creators)}),
  board (id, at) as (
    select album.id, choice.at from collection_choice choice join album on album.id = choice.id
    where choice.shown and ${ownedAlbum('album', ownerId)}
    union
    select album.id, board.at from board join album on album."parentId" = board.id
    where not exists (select 1 from collection_choice choice where choice.id = album.id) and ${ownedAlbum('album', ownerId)}
  ),
  creator (id, at) as (
    select media_creator.id, coalesce(choice.at, ${everyone?.at ?? null}::text) collate "C"
    from media_creator left join creator_choice choice on choice.id = media_creator.id
    where media_creator."ownerId" = ${ownerId}::uuid and coalesce(choice.shown, ${everyone?.shown ?? false}::boolean)
  ),
  reason ("assetId", at) as materialized (
    select held."assetId", max(held.at) from (
      select album_asset."assetId", board.at from board join album_asset on album_asset."albumId" = board.id
        ${only('album_asset.assetId')}
      union all
      select asset_source."assetId", creator.at from creator
        join asset_source on asset_source."mediaCreatorId" = creator.id
        ${only('asset_source.assetId')}
    ) held group by held."assetId"
  )`;
};

/** The video of a Live Photo follows its photos (`applyBatch`), also when a collection holds it by itself. */
const notMotionVideo = sql`asset.visibility != ${AssetVisibility.Hidden}`;

/** Boards items a shown collection or creator holds and that are not in the Library yet. */
const toShow = (ownerId: string) => sql`
  from reason join asset on asset.id = reason."assetId"
    left join asset_metadata mark on mark."assetId" = asset.id and mark.key = ${BOARDS_LIBRARY_KEY}
  where asset."ownerId" = ${ownerId}::uuid and asset."libraryScope" = ${LibraryScope.Design}
    and asset.type in (${AssetType.Image}, ${AssetType.Video}) and ${notMotionVideo}
    and coalesce((mark.value ->> 'offAt') collate "C" < reason.at, true)`;

/**
 * Items only a choice had shown, and none does any more. One grouping of both lists on purpose: right after a large
 * change PostgreSQL has no idea how many items there are, and any join between the two lists (an anti-join too) could
 * make it compare every item with every other one.
 */
const toHide = (ownerId: string, ids?: string[]) => sql`
  select item.id from (
    select asset.id, true as marked, mark.value ->> 'offAt' as "offAt", null::text as at
    from asset join asset_metadata mark on mark."assetId" = asset.id and mark.key = ${BOARDS_LIBRARY_KEY}
    where asset."ownerId" = ${ownerId}::uuid and asset."libraryScope" = ${LibraryScope.Both} and ${notMotionVideo}
      and mark.value ->> 'shown' = 'true' ${ids ? sql`and asset.id = any(${ids}::uuid[])` : sql``}
    union all select "assetId", false, null, at from reason
  ) item group by item.id
  having bool_or(item.marked)
    and not coalesce(max(item."offAt") collate "C" < max(item.at) collate "C", max(item.at) is not null)`;

/**
 * An item's own choice, made on the item, noted before its scope changes: it wins over the choices already made for
 * what holds it. Taken out, it stays out until a later choice. Put in, it stays in, whatever happens to a choice.
 */
export const noteOwnLibraryChoice = async (db: Kysely<DB>, ownerId: string, ids: string[], scope: LibraryScope) => {
  if (!(await storedChoices(db, ownerId))) return;
  if (scope === LibraryScope.Design) {
    const mark = JSON.stringify({ offAt: new Date().toISOString() });
    await sql`insert into asset_metadata ("assetId", key, value)
      select id, ${BOARDS_LIBRARY_KEY}, ${mark}::text::jsonb from unnest(${ids}::uuid[]) as item(id)
      on conflict ("assetId", key) do update set value = excluded.value`.execute(db);
    return;
  }
  await sql`delete from asset_metadata
    where "assetId" = any(${ids}::uuid[]) and key = ${BOARDS_LIBRARY_KEY}`.execute(db);
};

/**
 * FL-2493: which collections and creators show their photos and videos in the Library too.
 *
 * The choices are one `user_metadata` row. An item a choice brought in carries a mark in `asset_metadata`
 * (`{ shown: true }`), so taking the choice back never touches an item that was in the Library by itself. An item its
 * owner took out by itself carries `{ offAt }`, and only a later choice brings it back.
 */
@Injectable()
export class BoardsLibraryRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {}

  async getChoices(ownerId: string, db: Kysely<DB> = this.db): Promise<BoardsLibraryChoices> {
    return (await storedChoices(db, ownerId)) ?? NOTHING_CHOSEN;
  }

  /**
   * From when on a write may be missing from a read made now: what was written before it is visible to the next query.
   * That is the start of the oldest transaction still going, at most two minutes back (a backup can take hours).
   */
  async getChangeFloor(): Promise<Date> {
    const { rows } = await sql<{ floor: Date }>`select greatest(now() - interval '2 minutes', min(xact_start)) as floor
      from pg_stat_activity where datname = current_database() and backend_type = 'client backend'`.execute(this.db);
    return rows[0].floor;
  }

  /**
   * The accounts that ever chose. With `since`, only those whose choices, or a collection they own or may add to,
   * changed since then, or its items did: a few index reads.
   */
  async getOwners(since?: Date): Promise<string[]> {
    const chose = sql`select "userId" from user_metadata where key = ${BOARDS_LIBRARY_KEY}`;
    const floor = since && uuidV7Floor(since);
    const { rows } = await sql<{ userId: string }>`${
      since
        ? sql`with changed (id) as (
            select "albumId" from album_asset where "updateId" >= ${floor}::uuid
            union select id from album where "updateId" >= ${floor}::uuid
            union select "albumId" from album_asset_audit where "deletedAt" >= ${since}
          )
          ${chose} and ("updateId" >= ${floor}::uuid or "userId" in (
            select album_user."userId" from changed join album_user on album_user."albumId" = changed.id
            union select "userId" from album_audit where "deletedAt" >= ${since}
          ))`
        : chose
    }`.execute(this.db);
    return rows.map(({ userId }) => userId);
  }

  /** `undo`: when the choice to take back was made. It puts back what was there before, as it was. */
  chooseCollection(ownerId: string, albumId: string, shown: boolean, undo?: string) {
    return this.save(ownerId, async (tx, choices, at) => {
      const { rows } = await sql<{ id: string; relation: 'self' | 'inside' | 'above' }>`
        with recursive above (id, "parentId", depth) as (
          select id, "parentId", 0 from album where id = ${albumId}::uuid and ${ownedAlbum('album', ownerId)}
          union all
          select album.id, album."parentId", above.depth + 1 from above join album on album.id = above."parentId"
          where ${ownedAlbum('album', ownerId)}
        )
        select id, case when depth = 0 then 'self' else 'above' end as relation, depth from above
        union all
        select id_descendant, 'inside', 0 from album_closure
        where id_ancestor = ${albumId}::uuid and id_descendant != ${albumId}::uuid
        order by depth`.execute(tx);
      const idsOf = (relation: string) => rows.filter((row) => row.relation === relation).map(({ id }) => id);
      if (idsOf('self').length === 0) throw new NotFoundException('Collection unavailable');
      const place = { inside: idsOf('inside'), above: idsOf('above') };
      return choose(choices, 'collections', albumId, { shown, at, undo }, place);
    });
  }

  /** One creator, or every one of them, those added later included. */
  chooseCreator(ownerId: string, creatorId: string | typeof ALL_CREATORS, shown: boolean, undo?: string) {
    return this.save(ownerId, async (tx, choices, at) => {
      if (creatorId === ALL_CREATORS) {
        const inside = Object.keys({ ...choices.creators, ...choices.undo?.creators }).filter(
          (id) => id !== ALL_CREATORS,
        );
        return choose(choices, 'creators', creatorId, { shown, at, undo }, { inside, above: [] });
      }
      const creator = await tx
        .selectFrom('media_creator')
        .select('id')
        .where('id', '=', creatorId)
        .where('ownerId', '=', ownerId)
        .executeTakeFirst();
      if (!creator) throw new NotFoundException('Creator unavailable');
      return choose(choices, 'creators', creatorId, { shown, at, undo }, { inside: [], above: [ALL_CREATORS] });
    });
  }

  private save(
    ownerId: string,
    change: (tx: Kysely<DB>, choices: BoardsLibraryChoices, at: string) => Promise<BoardsLibraryChoices>,
  ): Promise<BoardsLibraryChoices> {
    return this.db.transaction().execute(async (tx) => {
      // The row first, so two choices made at once are both kept.
      await sql`insert into user_metadata ("userId", key, value)
        values (${ownerId}::uuid, ${BOARDS_LIBRARY_KEY}, ${JSON.stringify(NOTHING_CHOSEN)}::text::jsonb)
        on conflict ("userId", key) do nothing`.execute(tx);
      await sql`select 1 from user_metadata where "userId" = ${ownerId}::uuid and key = ${BOARDS_LIBRARY_KEY}
        for update`.execute(tx);
      const at = new Date().toISOString();
      const next = { ...(await change(tx, await this.getChoices(ownerId, tx), at)), changedAt: at };
      await sql`update user_metadata set value = ${JSON.stringify(next)}::text::jsonb
        where "userId" = ${ownerId}::uuid and key = ${BOARDS_LIBRARY_KEY}`.execute(tx);
      return next;
    });
  }

  /** Items that still have to come into the Library or leave it, at most `limit`. */
  async getPending(ownerId: string, limit: number): Promise<string[]> {
    const choices = await this.getChoices(ownerId);
    const { rows } = await sql<{ id: string }>`with recursive ${reasons(ownerId, choices)}
      (select asset.id ${toShow(ownerId)} limit ${limit}) union all (${toHide(ownerId)} limit ${limit})
      limit ${limit}`.execute(this.db);
    return rows.map(({ id }) => id);
  }

  /**
   * Brings these items in line with the choices as they are now, in one transaction, and returns the ones it changed
   * with the videos of their Live Photos. Undefined means another server process is doing the same for this account.
   * Trash, albums and files are never touched.
   */
  async applyBatch(ownerId: string, ids: string[]): Promise<{ items: string[]; videos: string[] } | undefined> {
    return this.db.transaction().execute(async (tx) => {
      const lock = await sql<{ free: boolean }>`
        select pg_try_advisory_xact_lock(-2493, hashtext(${ownerId})::int) as free`.execute(tx);
      if (!lock.rows[0].free) return;
      const choices = await this.getChoices(ownerId, tx);
      type Row = { id: string; motionId: string | null };
      const { rows: shown } = await sql<Row>`with recursive ${reasons(ownerId, choices, ids)}
        select asset.id, asset."livePhotoVideoId" as "motionId" ${toShow(ownerId)} and asset.id = any(${ids}::uuid[])
        order by asset.id for update of asset skip locked`.execute(tx);
      const { rows: hidden } = await sql<Row>`with recursive ${reasons(ownerId, choices, ids)}
        select asset.id, asset."livePhotoVideoId" as "motionId" from asset
        where asset.id in (${toHide(ownerId, ids)})
        order by asset.id for update of asset skip locked`.execute(tx);
      const shownIds = shown.map(({ id }) => id);
      const hiddenIds = hidden.map(({ id }) => id);

      if (shownIds.length > 0) {
        await sql`update asset set "libraryScope" = ${LibraryScope.Both} where id = any(${shownIds}::uuid[])`.execute(
          tx,
        );
        await sql`insert into asset_metadata ("assetId", key, value)
          select id, ${BOARDS_LIBRARY_KEY}, '{"shown": true}'::jsonb from unnest(${shownIds}::uuid[]) as item(id)
          on conflict ("assetId", key) do update set value = asset_metadata.value || excluded.value`.execute(tx);
      }
      if (hiddenIds.length > 0) {
        await sql`update asset set "libraryScope" = ${LibraryScope.Design} where id = any(${hiddenIds}::uuid[])`.execute(
          tx,
        );
        // An item its owner had taken out before the choice stays out, as it was.
        await sql`update asset_metadata set value = value - 'shown'
          where "assetId" = any(${hiddenIds}::uuid[]) and key = ${BOARDS_LIBRARY_KEY} and value ? 'offAt'`.execute(tx);
        await sql`delete from asset_metadata
          where "assetId" = any(${hiddenIds}::uuid[]) and key = ${BOARDS_LIBRARY_KEY} and not value ? 'offAt'`.execute(
          tx,
        );
      }

      const motionIds = [...new Set([...shown, ...hidden].flatMap(({ motionId }) => motionId ?? []))];
      if (motionIds.length > 0) {
        // A Live Photo's video goes where its photos are; two photos can share one.
        await sql`update asset motion set "libraryScope" = still.scope from (
            select "livePhotoVideoId" as id, case when count(distinct "libraryScope") > 1 then ${LibraryScope.Both}
              else min("libraryScope"::text) end::library_scope_enum as scope
            from asset where "livePhotoVideoId" = any(${motionIds}::uuid[]) group by 1
          ) still where motion.id = still.id and motion."libraryScope" != still.scope`.execute(tx);
      }
      return { items: [...shownIds, ...hiddenIds], videos: motionIds };
    });
  }
}
