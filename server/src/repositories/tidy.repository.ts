import { Injectable } from '@nestjs/common';
import { type Expression, type ExpressionBuilder, type Kysely, type SqlBool, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import type { SearchFilter } from 'src/dtos/search.dto.js';
import type { TidyLane } from 'src/dtos/tidy.dto.js';
import type { HiddenContentQueryOptions } from 'src/utils/hidden-content.js';
import { AssetType, AssetVisibility, LibraryScope } from 'src/enum.js';
import { DB } from 'src/schema/index.js';
import { searchFilterPredicate, withHiddenContentFilter } from 'src/utils/database.js';
import { hasGoodDate } from 'src/utils/date-sanity.js';
import { libraryScopePredicate } from 'src/utils/library-scope.js';
import { isNotLocked } from 'src/utils/locked.js';

/** What Rewind did to a photo today, kept on the photo (`asset_metadata`, a free-string key). */
export const REWIND_KEY = 'frameleaf.tidy-rewind';
export type RewindRecord = { date: string; decision: string; wasFavorite: boolean };

/**
 * Photos Tidy took out of Photos that stay in Boards (FL-1986) rather than going to the trash: Undo puts these
 * back in Photos instead of restoring them from the trash.
 */
export const KEPT_KEY = 'frameleaf.tidy-kept';

/**
 * Space Tidy moved to trash, per person (`system_metadata`, one row each): `pending` holds what is still in
 * the trash with the bytes it frees; it settles into `freedBytes` once the photo is gone for good.
 */
const LEDGER_PREFIX = 'tidy-ledger:';
export type TidyLedger = { since: string | null; freedBytes: number; pending: Record<string, number> };

export type RewindRow = {
  id: string;
  localDateTime: Date;
  isFavorite: boolean;
  city: string | null;
  bytes: number;
  rewind: RewindRecord | null;
};

export type LaneRow = {
  id: string;
  bytes: number;
  reason: string;
  originalFileName: string;
  localDateTime: Date;
  durationMs: number | null;
  stackId: string | null;
};

/** How a lane finds its photos: a filter on the photo, and visual phrases with the score they must reach. */
export type LaneCriteria = {
  lane: TidyLane;
  ownerId: string;
  /** The session's hidden content (Locked people, pets and tags; NSFW when hidden): never listed or counted. */
  hidden: HiddenContentQueryOptions;
  /** Encoded visual phrases per reason; reasons without phrases use only their filter. */
  visual: { reason: string; vectors: string[]; threshold: number; filter: SearchFilter }[];
  filters: { reason: string; filter: SearchFilter }[];
};

export const LARGE_VIDEO_BYTES = 200 * 1024 * 1024;

/** Bytes moving this photo to trash frees: nothing when another photo shares its original file. */
const freeableBytes = sql<number>`case when exists (
    select 1 from asset other where other.id <> asset.id and (
      other."originalPath" = asset."originalPath"
      or (asset."physicalOriginalFileId" is not null and other."physicalOriginalFileId" = asset."physicalOriginalFileId")))
  then 0 else coalesce(asset_exif."fileSizeInByte", 0) end`;

@Injectable()
export class TidyRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {}

  /**
   * The owner's own photos taken on any of `dates` (earlier years), newest year first, then by time. Never
   * Locked, archived, hidden, or behind a stack's top photo; in the trash only when Rewind put it there today.
   */
  async getRewind(
    ownerId: string,
    dates: string[],
    today: string,
    hidden: HiddenContentQueryOptions,
  ): Promise<RewindRow[]> {
    if (dates.length === 0) {
      return [];
    }
    const rows = await this.db
      .selectFrom('asset')
      .leftJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
      .leftJoin('asset_metadata', (join) =>
        join.onRef('asset_metadata.assetId', '=', 'asset.id').on('asset_metadata.key', '=', REWIND_KEY),
      )
      .select([
        'asset.id',
        'asset.localDateTime',
        'asset.isFavorite',
        'asset_exif.city',
        freeableBytes.as('bytes'),
        sql<RewindRecord | null>`case when asset_metadata.value->>'date' = ${today} then asset_metadata.value end`.as(
          'rewind',
        ),
      ])
      .where('asset.ownerId', '=', ownerId)
      .where(sql<boolean>`(asset."localDateTime" at time zone 'UTC')::date = any(${dates}::date[])`)
      .where('asset.visibility', '=', AssetVisibility.Timeline)
      .where(isNotLocked('asset'))
      .$call((qb) => withHiddenContentFilter(qb, hidden))
      .where(hasGoodDate('asset'))
      .where('asset.dateAccuracy', 'is', null)
      // in Photos and not in the trash, or taken out of Photos (to the trash, or Boards only) by Rewind today
      .where((eb) =>
        eb.or([
          eb.and([libraryScopePredicate(LibraryScope.Personal), eb('asset.deletedAt', 'is', null)]),
          eb.and([
            sql<boolean>`asset_metadata.value->>'date' = ${today}`,
            sql<boolean>`asset_metadata.value->>'decision' = 'trash'`,
          ]),
        ]),
      )
      .where(
        sql<boolean>`(asset."stackId" is null or exists (select 1 from stack where stack.id = asset."stackId" and stack."primaryAssetId" = asset.id))`,
      )
      .orderBy(sql`date_part('year', asset."localDateTime" at time zone 'UTC')`, 'desc')
      .orderBy('asset.localDateTime', 'asc')
      .execute();
    return rows.map((row) => ({ ...row, bytes: Number(row.bytes) }));
  }

  /** Remember what Rewind did, on photos the owner owns only. */
  async setRewind(ownerId: string, records: { assetId: string; record: RewindRecord }[]): Promise<void> {
    if (records.length === 0) {
      return;
    }
    const ids = records.map(({ assetId }) => assetId);
    const owned = new Set(
      (
        await this.db.selectFrom('asset').select('id').where('ownerId', '=', ownerId).where('id', 'in', ids).execute()
      ).map(({ id }) => id),
    );
    const values = records
      .filter(({ assetId }) => owned.has(assetId))
      .map(({ assetId, record }) => ({ assetId, key: REWIND_KEY, value: record }));
    if (values.length === 0) {
      return;
    }
    await this.db
      .insertInto('asset_metadata')
      .values(values)
      .onConflict((oc) => oc.columns(['assetId', 'key']).doUpdateSet((eb) => ({ value: eb.ref('excluded.value') })))
      .execute();
  }

  async getRewindRecords(ownerId: string, assetIds: string[]): Promise<Map<string, RewindRecord>> {
    if (assetIds.length === 0) {
      return new Map();
    }
    const rows = await this.db
      .selectFrom('asset_metadata')
      .innerJoin('asset', 'asset.id', 'asset_metadata.assetId')
      .select(['asset_metadata.assetId', 'asset_metadata.value'])
      .where('asset.ownerId', '=', ownerId)
      .where('asset_metadata.key', '=', REWIND_KEY)
      .where('asset_metadata.assetId', 'in', assetIds)
      .execute();
    return new Map(rows.map((row) => [row.assetId, row.value as RewindRecord]));
  }

  async clearRewind(ownerId: string, assetIds: string[]): Promise<void> {
    if (assetIds.length === 0) {
      return;
    }
    await this.db
      .deleteFrom('asset_metadata')
      .where('key', '=', REWIND_KEY)
      .where('assetId', 'in', assetIds)
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom('asset')
            .select('asset.id')
            .whereRef('asset.id', '=', 'asset_metadata.assetId')
            .where('asset.ownerId', '=', ownerId),
        ),
      )
      .execute();
  }

  /** The owner's own photos, with the bytes moving each to trash would free. */
  async getFreeableBytes(ownerId: string, assetIds: string[]): Promise<Map<string, number>> {
    if (assetIds.length === 0) {
      return new Map();
    }
    const rows = await this.db
      .selectFrom('asset')
      .leftJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
      .select(['asset.id', freeableBytes.as('bytes')])
      .where('asset.ownerId', '=', ownerId)
      .where('asset.id', 'in', assetIds)
      .execute();
    return new Map(rows.map((row) => [row.id, Number(row.bytes)]));
  }

  /** Remember photos that stayed in Boards when Tidy took them out of Photos. */
  async setKept(ownerId: string, assetIds: string[]): Promise<void> {
    if (assetIds.length === 0) {
      return;
    }
    const at = new Date().toISOString();
    await this.db
      .insertInto('asset_metadata')
      .columns(['assetId', 'key', 'value'])
      .expression((eb) =>
        eb
          .selectFrom('asset')
          .select(['asset.id', sql.lit(KEPT_KEY).as('key'), sql`jsonb_build_object('at', ${at}::text)`.as('value')])
          .where('asset.ownerId', '=', ownerId)
          .where('asset.id', 'in', assetIds),
      )
      .onConflict((oc) => oc.columns(['assetId', 'key']).doUpdateSet((eb) => ({ value: eb.ref('excluded.value') })))
      .execute();
  }

  /** Of these, the owner's photos Tidy kept in Boards; their marks are removed, as they go back to Photos now. */
  async takeKept(ownerId: string, assetIds: string[]): Promise<string[]> {
    if (assetIds.length === 0) {
      return [];
    }
    const rows = await this.db
      .deleteFrom('asset_metadata')
      .where('key', '=', KEPT_KEY)
      .where('assetId', 'in', assetIds)
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom('asset')
            .select('asset.id')
            .whereRef('asset.id', '=', 'asset_metadata.assetId')
            .where('asset.ownerId', '=', ownerId),
        ),
      )
      .returning('assetId')
      .execute();
    return rows.map(({ assetId }) => assetId);
  }

  /* ---------------- lanes ---------------- */

  /**
   * One page of a lane. Never favourites, photos with stars, Locked or hidden-content photos, photos in an album,
   * archived, hidden or Boards-only photos: filtered here, never by a client.
   */
  async getLane(criteria: LaneCriteria, page: { offset: number; limit: number }): Promise<LaneRow[]> {
    const items = await this.db
      .selectFrom(this.lane(criteria).as('lane'))
      .selectAll()
      .$call((qb) =>
        criteria.lane === 'videos'
          ? qb.orderBy('lane.size', 'desc')
          : criteria.lane === 'bursts'
            ? qb.orderBy('lane.stackId').orderBy('lane.localDateTime')
            : qb.orderBy('lane.localDateTime', 'desc'),
      )
      .orderBy('lane.id')
      .offset(page.offset)
      .limit(page.limit)
      .execute();
    return items.map(({ size: _size, ...row }) => ({ ...row, bytes: Number(row.bytes) }) as LaneRow);
  }

  async countLane(criteria: LaneCriteria): Promise<{ count: number; bytes: number }> {
    const row = await this.db
      .selectFrom(this.lane(criteria).as('lane'))
      .select((eb) => [eb.fn.countAll<number>().as('count'), sql<number>`coalesce(sum(lane.bytes), 0)`.as('bytes')])
      .executeTakeFirstOrThrow();
    return { count: Number(row.count), bytes: Number(row.bytes) };
  }

  private lane({ lane, ownerId, hidden, visual, filters }: LaneCriteria) {
    type Eb = ExpressionBuilder<DB, 'asset' | 'asset_exif'>;
    const tests: { reason: string; test: (eb: Eb) => Expression<SqlBool> }[] = [];
    // the predicate saved rules use; it reads the photo, its metadata and its own subqueries only
    const matches = (filter: SearchFilter) => (eb: Eb) =>
      searchFilterPredicate(eb, filter, ownerId, undefined, undefined, { paletteViewerId: null });

    for (const { reason, vectors, threshold, filter } of visual) {
      if (vectors.length === 0) {
        continue;
      }
      const score = sql`greatest(${sql.join(vectors.map((vector) => sql`1 - (smart_search.embedding <=> ${vector})`))})`;
      tests.push({
        reason,
        test: (eb) =>
          eb.and([
            matches(filter)(eb),
            sql<SqlBool>`exists (select 1 from smart_search where smart_search."assetId" = asset.id and ${score} >= ${threshold})`,
          ]),
      });
    }
    for (const { reason, filter } of filters) {
      tests.push({ reason, test: matches(filter) });
    }
    if (lane === 'videos') {
      tests.push({
        reason: 'large',
        test: () =>
          sql<SqlBool>`(asset.type = ${AssetType.Video} and coalesce(asset_exif."fileSizeInByte", 0) >= ${LARGE_VIDEO_BYTES})`,
      });
    } else if (lane === 'bursts') {
      // every frame of an automatic stack except the one on top, which Best Photos picked
      tests.push({
        reason: 'burst',
        test: () =>
          sql<SqlBool>`exists (select 1 from stack where stack.id = asset."stackId" and stack."isAutomatic" and stack."primaryAssetId" <> asset.id)`,
      });
    }

    const reasonOf = (eb: Eb) => {
      if (tests.length === 0) {
        return sql<string>`null`;
      }

      let builder: any = eb.case();
      for (const { reason, test } of tests) {
        builder = builder.when(test(eb)).then(sql.lit(reason));
      }
      return sql<string>`${builder.end()}`;
    };

    // each photo's reason is worked out once (the visual tests read its embedding); a photo with none is not listed
    const candidates = this.db
      .selectFrom('asset')
      .leftJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
      .select((eb) => [
        'asset.id',
        'asset.originalFileName',
        'asset.localDateTime',
        'asset.duration as durationMs',
        'asset.stackId',
        freeableBytes.as('bytes'),
        sql<number>`coalesce(asset_exif."fileSizeInByte", 0)`.as('size'),
        reasonOf(eb).as('reason'),
      ])
      .where('asset.ownerId', '=', ownerId)
      .where('asset.deletedAt', 'is', null)
      .where('asset.visibility', '=', AssetVisibility.Timeline)
      .where(libraryScopePredicate(LibraryScope.Personal))
      .where(isNotLocked('asset'))
      .$call((qb) => withHiddenContentFilter(qb, hidden))
      .where('asset.isFavorite', '=', false)
      .where(sql<boolean>`coalesce(asset_exif.rating, 0) < 1`)
      .where(sql<boolean>`not exists (select 1 from album_asset where album_asset."assetId" = asset.id)`)
      .$if(tests.length === 0, (qb) => qb.where(sql<SqlBool>`false`));
    return this.db.selectFrom(candidates.as('candidate')).selectAll().where('candidate.reason', 'is not', null);
  }

  /* ---------------- ledger ---------------- */

  async getLedger(ownerId: string): Promise<TidyLedger> {
    const row = await this.db
      .selectFrom('system_metadata')
      .select('value')
      .where('key', '=', `${LEDGER_PREFIX}${ownerId}` as never)
      .executeTakeFirst();
    return (row?.value as TidyLedger | undefined) ?? { since: null, freedBytes: 0, pending: {} };
  }

  /**
   * Add photos waiting in the trash, drop ones put back (`remove`), and settle ones gone for good (`freed`) into
   * the total: one statement, so two requests never lose or double-count each other's.
   */
  async changeLedger(
    ownerId: string,
    add: Record<string, number>,
    remove: string[],
    freed: string[] = [],
  ): Promise<void> {
    const key = `${LEDGER_PREFIX}${ownerId}`;
    const since = new Date().toISOString();
    const start = { since, freedBytes: 0, pending: add };
    await sql`insert into system_metadata (key, value) values (${key}, ${JSON.stringify(start)}::text::jsonb)
      on conflict (key) do update set value = jsonb_build_object(
        'since', coalesce(system_metadata.value->>'since', ${since}),
        'freedBytes', coalesce((system_metadata.value->>'freedBytes')::bigint, 0) + coalesce((
          select sum(entry.value::bigint) from jsonb_each_text(system_metadata.value->'pending') entry
          where entry.key = any(${freed}::text[])), 0),
        'pending', (coalesce(system_metadata.value->'pending', '{}'::jsonb) - ${[...remove, ...freed]}::text[])
          || ${JSON.stringify(add)}::text::jsonb)`.execute(this.db);
  }

  /** Whether each of the owner's photos is a favourite; photos of others are left out. */
  async getFavorites(ownerId: string, assetIds: string[]): Promise<Map<string, boolean>> {
    if (assetIds.length === 0) {
      return new Map();
    }
    const rows = await this.db
      .selectFrom('asset')
      .select(['id', 'isFavorite'])
      .where('ownerId', '=', ownerId)
      .where('id', 'in', assetIds)
      .execute();
    return new Map(rows.map((row) => [row.id, row.isFavorite]));
  }

  /** Which of these photos still exist, and whether each is in the trash. */
  async getTrashState(assetIds: string[]): Promise<Map<string, boolean>> {
    if (assetIds.length === 0) {
      return new Map();
    }
    const rows = await this.db.selectFrom('asset').select(['id', 'deletedAt']).where('id', 'in', assetIds).execute();
    return new Map(rows.map((row) => [row.id, row.deletedAt !== null]));
  }
}
