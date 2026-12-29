import { Injectable, NotFoundException } from '@nestjs/common';
import { Kysely, type RawBuilder, type SqlBool, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import type { DB } from 'src/schema/index.js';
import { AlbumKind, AlbumUserRole, AssetType, LibraryScope } from 'src/enum.js';
import { uuidV7Floor } from 'src/repositories/album-summary.repository.js';
import { ALL_CREATORS, type BoardsChoices, type BoardsLibraryChoices, chooseBoards } from 'src/utils/boards-library.js';
import { BOARDS_LIBRARY_KEY } from 'src/utils/library-scope.js';

const NOTHING_CHOSEN: BoardsLibraryChoices = { collections: {}, creators: {}, changedAt: new Date(0).toISOString() };

const storedChoices = async (db: Kysely<DB>, ownerId: string): Promise<BoardsLibraryChoices | undefined> => {
  const { rows } = await sql<{ value: BoardsLibraryChoices }>`
    select value from user_metadata where "userId" = ${ownerId}::uuid and key = ${BOARDS_LIBRARY_KEY}`.execute(db);
  return rows[0]?.value;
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
  select key::uuid as id, (value ->> 'shown')::boolean as shown, (value ->> 'at')::timestamptz as at
  from jsonb_each(${JSON.stringify(choices)}::text::jsonb)`;

/**
 * `reason ("assetId", at)`: each item a shown collection or creator holds, with when that was chosen. A collection
 * without a choice of its own follows the one it is in.
 */
const reasons = (ownerId: string, { collections, creators }: BoardsLibraryChoices): RawBuilder<unknown> => {
  const everyone = creators[ALL_CREATORS];
  return sql`collection_choice as (${choiceRows(collections)}), creator_choice as (${choiceRows(creators)}),
  board (id, at) as (
    select album.id, choice.at from collection_choice choice join album on album.id = choice.id
    where choice.shown and ${ownedAlbum('album', ownerId)}
    union
    select album.id, board.at from board join album on album."parentId" = board.id
    where not exists (select 1 from collection_choice choice where choice.id = album.id) and ${ownedAlbum('album', ownerId)}
  ),
  creator (id, at) as (
    select media_creator.id, coalesce(choice.at, ${everyone?.at ?? null}::timestamptz)
    from media_creator left join creator_choice choice on choice.id = media_creator.id
    where media_creator."ownerId" = ${ownerId}::uuid and coalesce(choice.shown, ${everyone?.shown ?? false}::boolean)
  ),
  reason ("assetId", at) as materialized (
    select held."assetId", max(held.at) from (
      select album_asset."assetId", board.at from board join album_asset on album_asset."albumId" = board.id
      union all
      select asset_source."assetId", creator.at from creator
        join asset_source on asset_source."mediaCreatorId" = creator.id
    ) held group by held."assetId"
  )`;
};

/** Boards items a shown collection or creator holds and that are not in the Library yet. */
const toShow = (ownerId: string) => sql`
  from reason join asset on asset.id = reason."assetId"
    left join asset_metadata mark on mark."assetId" = asset.id and mark.key = ${BOARDS_LIBRARY_KEY}
  where asset."ownerId" = ${ownerId}::uuid and asset."libraryScope" = ${LibraryScope.Design}
    and asset.type in (${AssetType.Image}, ${AssetType.Video})
    and coalesce((mark.value ->> 'offAt')::timestamptz < reason.at, true)`;

/**
 * Items only a choice had shown, and none does any more. `not in` on purpose: it looks each one up in a hashed list,
 * where `not exists` made PostgreSQL compare every item with every other one in a large collection.
 */
const toHide = (ownerId: string) => sql`
  from asset join asset_metadata mark on mark."assetId" = asset.id and mark.key = ${BOARDS_LIBRARY_KEY}
  where asset."ownerId" = ${ownerId}::uuid and asset."libraryScope" = ${LibraryScope.Both}
    and mark.value ->> 'shown' = 'true'
    and asset.id not in (
      select reason."assetId" from reason
        left join asset_metadata held on held."assetId" = reason."assetId" and held.key = ${BOARDS_LIBRARY_KEY}
      where coalesce((held.value ->> 'offAt')::timestamptz < reason.at, true)
    )`;

/**
 * An item's own choice, made on the item, noted before its scope changes: it wins over the choices already made for
 * what holds it. Taken out, it stays out until a later choice. Put back in, it is as it was: shown by the choice that
 * had brought it in, or in the Library by itself (`own`).
 */
export const noteOwnLibraryChoice = async (db: Kysely<DB>, ownerId: string, ids: string[], scope: LibraryScope) => {
  const choices = await storedChoices(db, ownerId);
  if (!choices) return;
  if (scope === LibraryScope.Design) {
    const offAt = new Date().toISOString();
    await sql`insert into asset_metadata ("assetId", key, value)
      select id, ${BOARDS_LIBRARY_KEY},
        jsonb_build_object('offAt', ${offAt}::text, 'own', "libraryScope" != ${LibraryScope.Design})
      from asset where id = any(${ids}::uuid[])
      on conflict ("assetId", key) do update set value = jsonb_build_object(
        'offAt', ${offAt}::text, 'own', coalesce(asset_metadata.value -> 'own', 'false'::jsonb)
      )`.execute(db);
    return;
  }
  const marked = sql`"assetId" = any(${ids}::uuid[]) and key = ${BOARDS_LIBRARY_KEY}`;
  const { rows: back } =
    scope === LibraryScope.Both
      ? await sql<{ id: string }>`with recursive ${reasons(ownerId, choices)}
          update asset_metadata set value = '{"shown": true}'::jsonb
          where ${marked} and value ? 'offAt' and not value ? 'shown' and value ->> 'own' = 'false'
            and exists (select 1 from reason where reason."assetId" = asset_metadata."assetId")
          returning "assetId" as id`.execute(db)
      : { rows: [] };
  await sql`delete from asset_metadata where ${marked} and "assetId" != all(${back.map(({ id }) => id)}::uuid[])`.execute(
    db,
  );
};

/**
 * FL-2493: which collections and creators show their photos and videos in the Library too.
 *
 * The choices are one `user_metadata` row. An item a choice brought in carries a mark in `asset_metadata`
 * (`{ shown: true }`), so taking the choice back never touches an item that was in the Library by itself. An item its
 * owner took out by itself carries `{ offAt, own }`, and only a later choice brings it back.
 */
@Injectable()
export class BoardsLibraryRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {}

  async getChoices(ownerId: string, db: Kysely<DB> = this.db): Promise<BoardsLibraryChoices> {
    return (await storedChoices(db, ownerId)) ?? NOTHING_CHOSEN;
  }

  /** Every account that ever chose, for the check that keeps new items right. */
  async getOwners(): Promise<{ ownerId: string; choices: BoardsLibraryChoices }[]> {
    const { rows } = await sql<{ ownerId: string; choices: BoardsLibraryChoices }>`
      select "userId" as "ownerId", value as choices from user_metadata where key = ${BOARDS_LIBRARY_KEY}`.execute(
      this.db,
    );
    return rows;
  }

  /** Whether any album or its items changed since then: a few index reads. */
  async hasChangedSince(since: Date): Promise<boolean> {
    const floor = uuidV7Floor(since);
    const { rows } = await sql<{ changed: boolean }>`select (
      exists (select 1 from album_asset where "updateId" > ${floor}::uuid)
      or exists (select 1 from album where "updateId" > ${floor}::uuid)
      or exists (select 1 from album_asset_audit where "deletedAt" > ${since})
      or exists (select 1 from album_audit where "deletedAt" > ${since})
    ) as changed`.execute(this.db);
    return rows[0].changed;
  }

  chooseCollection(ownerId: string, albumId: string, shown: boolean) {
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
      return { ...choices, collections: chooseBoards(choices.collections, albumId, shown, at, place) };
    });
  }

  /** One creator, or every one of them, those added later included. */
  chooseCreator(ownerId: string, creatorId: string | typeof ALL_CREATORS, shown: boolean) {
    return this.save(ownerId, async (tx, choices, at) => {
      if (creatorId === ALL_CREATORS) {
        const inside = Object.keys(choices.creators).filter((id) => id !== ALL_CREATORS);
        return { ...choices, creators: chooseBoards(choices.creators, creatorId, shown, at, { inside, above: [] }) };
      }
      const creator = await tx
        .selectFrom('media_creator')
        .select('id')
        .where('id', '=', creatorId)
        .where('ownerId', '=', ownerId)
        .executeTakeFirst();
      if (!creator) throw new NotFoundException('Creator unavailable');
      const place = { inside: [], above: [ALL_CREATORS] };
      return { ...choices, creators: chooseBoards(choices.creators, creatorId, shown, at, place) };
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

  /** Whether items still have to come into the Library or leave it. */
  async isUpdating(ownerId: string, choices: BoardsLibraryChoices): Promise<boolean> {
    const { rows } = await sql<{ updating: boolean }>`with recursive ${reasons(ownerId, choices)}
      select (exists (select 1 ${toShow(ownerId)}) or exists (select 1 ${toHide(ownerId)})) as updating`.execute(
      this.db,
    );
    return rows[0].updating;
  }

  /**
   * Brings up to `limit` items in line with the choices as they are now, in one transaction, and returns every item
   * it changed, the videos of Live Photos included. None is left when that is empty. Undefined means another server
   * process is doing the same for this account. Trash, albums and files are never touched.
   */
  async applyBatch(ownerId: string, limit: number): Promise<string[] | undefined> {
    return this.db.transaction().execute(async (tx) => {
      const lock = await sql<{ free: boolean }>`
        select pg_try_advisory_xact_lock(-2493, hashtext(${ownerId})::int) as free`.execute(tx);
      if (!lock.rows[0].free) return;
      const choices = await this.getChoices(ownerId, tx);
      type Row = { id: string; motionId: string | null };
      const { rows: shown } = await sql<Row>`with recursive ${reasons(ownerId, choices)}
        select asset.id, asset."livePhotoVideoId" as "motionId" ${toShow(ownerId)}
        order by asset.id limit ${limit} for update of asset skip locked`.execute(tx);
      const { rows: hidden } = await sql<Row>`with recursive ${reasons(ownerId, choices)}
        select asset.id, asset."livePhotoVideoId" as "motionId" ${toHide(ownerId)}
        order by asset.id limit ${limit - shown.length} for update of asset skip locked`.execute(tx);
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
      return [...shownIds, ...hiddenIds, ...motionIds];
    });
  }
}
