import { Injectable } from '@nestjs/common';
import { Kysely, RawBuilder, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import type { HiddenContentQueryOptions } from 'src/utils/hidden-content.js';
import { AlbumUserRole, AssetVisibility } from 'src/enum.js';
import { publicationDatabase } from 'src/queue/transaction.js';
import { DB } from 'src/schema/index.js';
import { assignMissingAlbumCovers } from 'src/utils/cover-references.js';
import { hiddenByOwnerRules, withHiddenContentFilter } from 'src/utils/database.js';
import { isNotLocked } from 'src/utils/locked.js';

/** FL-522: sample pictures shown for an album or a change. */
export const SMART_ALBUM_SAMPLES = 4;

/** FL-856: a person-rule smart album holds the owner's photos of one person; its kind names the person. */
const PERSON_KIND_PREFIX = 'person:';
const PERSON_SYNC_CHUNK = 5000;
export const personAlbumKind = (personGroupId: string) => `${PERSON_KIND_PREFIX}${personGroupId}`;
/** The person a person-rule kind names, or undefined for a built-in kind. */
export const personOfAlbumKind = (kind: string): string | undefined =>
  kind.startsWith(PERSON_KIND_PREFIX) ? kind.slice(PERSON_KIND_PREFIX.length) : undefined;

export type SmartAlbumRulePreview = {
  current: number;
  matched: number;
  adds: number;
  removes: number;
  addSamples: string[];
  removeSamples: string[];
};

@Injectable()
export class SmartAlbumRepository {
  constructor(
    @InjectKysely()
    private db: Kysely<DB>,
  ) {
    this.db = publicationDatabase(this.db);
  }
  /**
   * Idempotent: for each (ownerId, kind) pair that doesn't already have a
   * smart_album row, create the backing album + album_user (owner) + smart_album
   * in a single transaction guarded by a per-(ownerId, kind) advisory lock.
   *
   * The advisory lock is required because ON CONFLICT DO NOTHING on the
   * smart_album insert silently skips the row on conflict, but the data-modifying
   * CTEs above it (new_album, new_album_owner) have already executed by then.
   * Without serialization, two concurrent callers would each create an album +
   * album_user row, only one of which ends up referenced by smart_album — the
   * other becomes orphaned. The advisory lock serializes per (ownerId, kind),
   * so the SELECT-then-INSERT path is race-safe.
   */
  async ensureForUser(
    ownerId: string,
    kinds: {
      kind: string;
      name: string;
    }[],
  ): Promise<void> {
    if (kinds.length === 0) {
      return;
    }
    for (const { kind, name } of kinds) {
      await this.db.transaction().execute(async (trx) => {
        // Serialize this (ownerId, kind) pair across concurrent callers. Released
        // automatically at end-of-transaction.
        await sql`SELECT pg_advisory_xact_lock(hashtext(${`${ownerId}:${kind}`}))`.execute(trx);
        const existing = await this.getSmartAlbumIdForOwnerAndKind(ownerId, kind, trx);
        if (existing) {
          return;
        }
        // Create backing album + album_user (owner) + smart_album in one CTE
        // chain. The final INSERT references both `new_album` and `new_album_owner`
        // so PostgreSQL is forced to execute every data-modifying CTE.

        const album = await trx
          .with('new_album', (qb) => qb.insertInto('album').values({ albumName: name }).returning('id'))
          .with('new_album_owner', (qb) =>
            qb
              .insertInto('album_user')
              .expression((eb) =>
                eb
                  .selectFrom('new_album')
                  .select((eb) => [
                    eb.ref('new_album.id').as('albumId'),
                    sql`${ownerId}::uuid`.as('userId'),
                    sql`${AlbumUserRole.Owner}::album_user_role_enum`.as('role'),
                  ]),
              )
              .returning('albumId'),
          )
          .selectFrom('new_album_owner')
          .select('albumId')
          .executeTakeFirstOrThrow();
        await trx
          .insertInto('album_closure')
          .values({ id_ancestor: album.albumId, id_descendant: album.albumId })
          .onConflict((oc) => oc.doNothing())
          .execute();
        {
          await trx
            .insertInto('smart_album')
            .values({ albumId: album.albumId, ownerId, kind })
            .returning('id')
            .executeTakeFirstOrThrow();
        }
      });
    }
  }
  async getSmartAlbumIdForOwnerAndKind(
    ownerId: string,
    kind: string,
    kysely: Kysely<DB> = this.db,
  ): Promise<string | null> {
    const row = await kysely
      .selectFrom('smart_album')
      .select('id')
      .where('ownerId', '=', ownerId)
      .where('kind', '=', kind)
      .executeTakeFirst();
    return row?.id ?? null;
  }
  /**
   * Return a map of kind -> smart_album.id for all built-in kinds belonging to
   * `ownerId`. Replaces N round-trips to `getSmartAlbumIdForOwnerAndKind` with
   * a single query.
   */
  async getAllSmartAlbumIdsForOwner(ownerId: string): Promise<Map<string, string>> {
    const rows = await this.db
      .selectFrom('smart_album')
      .select(['id', 'kind'])
      .where('ownerId', '=', ownerId)
      .execute();
    return new Map(rows.map((r) => [r.kind, r.id]));
  }
  /**
   * Which of `albumIds` are backed by a built-in smart album rule (and therefore filled
   * automatically), mapped to the rule's kind. Read from the authoritative side for the current phase.
   */
  async getSmartBackedAlbumKinds(albumIds: string[]): Promise<Map<string, string>> {
    if (albumIds.length === 0) {
      return new Map();
    }
    const rows = await this.db
      .selectFrom('smart_album')
      .select(['albumId', 'kind'])
      .where('albumId', 'in', albumIds)
      .execute();
    return new Map(rows.map((row) => [row.albumId, row.kind]));
  }
  async isExcluded(smartAlbumId: string, assetId: string): Promise<boolean> {
    const row = await this.db
      .selectFrom('smart_album_exclusion')
      .select('smartAlbumId')
      .where('smartAlbumId', '=', smartAlbumId)
      .where('assetId', '=', assetId)
      .executeTakeFirst();
    return !!row;
  }
  /**
   * Return the subset of `smartAlbumIds` that have the given asset excluded.
   * Single query equivalent of calling `isExcluded` per smart album.
   */
  async getExcludedSmartAlbumIds(assetId: string, smartAlbumIds: string[]): Promise<Set<string>> {
    if (smartAlbumIds.length === 0) {
      return new Set();
    }
    const rows = await this.db
      .selectFrom('smart_album_exclusion')
      .select('smartAlbumId')
      .where('assetId', '=', assetId)
      .where('smartAlbumId', 'in', smartAlbumIds)
      .execute();
    return new Set(rows.map((r) => r.smartAlbumId));
  }
  /**
   * Add asset to smart_album_asset AND mirror into album_asset so it shows
   * up in normal album browsing. Both inserts run in a single transaction so
   * we never end up with a half-applied membership. Returns the album when it did not hold the asset before.
   */
  async addAssetToSmartAlbum(
    smartAlbumId: string,
    assetId: string,
    matchReason: 'tag' | 'clip' | 'both' | 'person',
  ): Promise<string | undefined> {
    return this.db.transaction().execute(async (trx) => {
      const smartAlbum = await this.getRule(smartAlbumId, trx, assetId);
      if (!smartAlbum) {
        return;
      }
      const excluded = await trx
        .selectFrom('smart_album_exclusion')
        .select('smartAlbumId')
        .where('smartAlbumId', '=', smartAlbumId)
        .where('assetId', '=', assetId)
        .executeTakeFirst();
      if (excluded) return;
      {
        await trx
          .insertInto('smart_album_asset')
          .values({ smartAlbumId, assetId, matchReason })
          .onConflict((oc) => oc.columns(['smartAlbumId', 'assetId']).doUpdateSet({ matchReason }))
          .execute();
      }
      const placed = await trx
        .insertInto('album_asset')
        .values({ albumId: smartAlbum.albumId, assetId })
        .onConflict((oc) => oc.doNothing())
        .returning('albumId')
        .executeTakeFirst();
      await assignMissingAlbumCovers(trx, [smartAlbum.albumId]);
      return placed?.albumId;
    });
  }
  /**
   * Remove asset from smart_album_asset AND from the backing album_asset.
   *
   * Wrapped in a transaction so we never leave the mirror half-applied. The
   * mirror is deleted FIRST so that, if a transaction aborts midway, the
   * remaining `smart_album_asset` row will let the next `evaluate` call
   * either re-add the mirror or remove the smart-album-asset row — i.e. the
   * orphan self-heals. Deleting in the opposite order would leave a stuck
   * `album_asset` row that no future evaluate could clean up. Returns the album.
   */
  async removeAssetFromSmartAlbum(smartAlbumId: string, assetId: string): Promise<string | undefined> {
    return this.db.transaction().execute(async (trx) => {
      const smartAlbum = await this.getRule(smartAlbumId, trx, assetId);
      if (smartAlbum) {
        await trx
          .deleteFrom('album_asset')
          .where('albumId', '=', smartAlbum.albumId)
          .where('assetId', '=', assetId)
          .execute();
        await assignMissingAlbumCovers(trx, [smartAlbum.albumId]);
      }
      {
        await trx
          .deleteFrom('smart_album_asset')
          .where('smartAlbumId', '=', smartAlbumId)
          .where('assetId', '=', assetId)
          .execute();
      }
      return smartAlbum?.albumId;
    });
  }
  /**
   * Return the smart-album kinds the asset is currently in for this owner.
   */
  async getMatchingKinds(assetId: string, ownerId: string): Promise<string[]> {
    const rows = await this.db
      .selectFrom('smart_album_asset')
      .innerJoin('smart_album', 'smart_album.id', 'smart_album_asset.smartAlbumId')
      .select('smart_album.kind')
      .where('smart_album_asset.assetId', '=', assetId)
      .where('smart_album.ownerId', '=', ownerId)
      .execute();
    return rows.map((r) => r.kind);
  }
  /**
   * Add to smart_album_exclusion and remove from smart_album_asset + album_asset
   * atomically. Stub for PR 7 (admin UI opt-out endpoint).
   */
  async excludeAsset(smartAlbumId: string, assetId: string): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      const smartAlbum = await this.getRule(smartAlbumId, trx, assetId);
      if (!smartAlbum) {
        return;
      }
      {
        await trx
          .insertInto('smart_album_exclusion')
          .values({ smartAlbumId, assetId })
          .onConflict((oc) => oc.doNothing())
          .execute();
      }
      await trx
        .deleteFrom('album_asset')
        .where('albumId', '=', smartAlbum.albumId)
        .where('assetId', '=', assetId)
        .execute();
      {
        await trx
          .deleteFrom('smart_album_asset')
          .where('smartAlbumId', '=', smartAlbumId)
          .where('assetId', '=', assetId)
          .execute();
      }
    });
  }
  /**
   * The owner took items out of a built-in smart album by hand (FL-60): exclude them, so no later
   * evaluation puts them back. Does nothing for an album that is not a built-in smart album.
   */
  async excludeFromAlbum(albumId: string, assetIds: string[]): Promise<void> {
    if (assetIds.length === 0) {
      return;
    }
    const ruleId = await this.getRuleIdForAlbum(albumId);
    if (!ruleId) {
      return;
    }
    for (const assetId of assetIds) {
      await this.excludeAsset(ruleId, assetId);
    }
  }
  private async getRuleIdForAlbum(albumId: string): Promise<string | undefined> {
    const row = await this.db.selectFrom('smart_album').select('id').where('albumId', '=', albumId).executeTakeFirst();
    return row?.id;
  }
  async deleteAssets(assetIds: string[], kysely: Kysely<DB> = this.db): Promise<void> {
    if (assetIds.length === 0) return;
    await kysely.deleteFrom('smart_album_asset').where('assetId', 'in', assetIds).execute();
    await kysely.deleteFrom('smart_album_exclusion').where('assetId', 'in', assetIds).execute();
  }
  async deleteAlbums(albumIds: string[], kysely: Kysely<DB> = this.db): Promise<void> {
    if (albumIds.length > 0) await kysely.deleteFrom('smart_album').where('albumId', 'in', albumIds).execute();
  }
  async deleteOwner(ownerId: string, kysely: Kysely<DB> = this.db): Promise<void> {
    await kysely.deleteFrom('smart_album').where('ownerId', '=', ownerId).execute();
  }

  /**
   * FL-522: the owner's smart albums with how many photos each holds and a few of the newest, as the
   * owner sees them: deleted, hidden and Locked photos are left out, and so is content the owner hides.
   */
  async listForOwner(
    ownerId: string,
    privacy?: HiddenContentQueryOptions,
    sampleSize = SMART_ALBUM_SAMPLES,
  ): Promise<{ kind: string; albumId: string; hidden: boolean; count: number; samples: string[] }[]> {
    const albums = await this.db
      .selectFrom('smart_album')
      .select(['id', 'kind', 'albumId', 'hiddenAt'])
      .where('ownerId', '=', ownerId)
      .orderBy('kind')
      .execute();
    const result = [];
    for (const album of albums) {
      const members = () =>
        this.db
          .selectFrom('smart_album_asset')
          .innerJoin('asset', 'asset.id', 'smart_album_asset.assetId')
          .where('smart_album_asset.smartAlbumId', '=', album.id)
          .where('asset.deletedAt', 'is', null)
          .where('asset.visibility', 'in', [AssetVisibility.Timeline, AssetVisibility.Archive])
          .where(isNotLocked())
          .$call((qb) => withHiddenContentFilter(qb, privacy));
      const [counted, samples] = await Promise.all([
        members()
          .select((eb) => eb.fn.countAll<number>().as('count'))
          .executeTakeFirst(),
        members().select('asset.id').orderBy('asset.fileCreatedAt', 'desc').limit(sampleSize).execute(),
      ]);
      result.push({
        kind: album.kind,
        albumId: album.albumId,
        hidden: album.hiddenAt !== null,
        count: Number(counted?.count ?? 0),
        samples: samples.map(({ id }) => id),
      });
    }
    return result;
  }

  /** FL-522: the owner shows or hides one smart album in their own library. False when they have none. */
  async setHidden(ownerId: string, kind: string, hidden: boolean): Promise<boolean> {
    const result = await this.db
      .updateTable('smart_album')
      .set({ hiddenAt: hidden ? new Date() : null })
      .where('ownerId', '=', ownerId)
      .where('kind', '=', kind)
      .executeTakeFirst();
    return Number(result.numUpdatedRows) > 0;
  }

  /** FL-522: the albums behind the smart albums this owner hid from their library. */
  async getHiddenAlbumIds(ownerId: string): Promise<Set<string>> {
    const rows = await this.db
      .selectFrom('smart_album')
      .select('albumId')
      .where('ownerId', '=', ownerId)
      .where('hiddenAt', 'is not', null)
      .execute();
    return new Set(rows.map(({ albumId }) => albumId));
  }

  /**
   * FL-522: for an administrator, each kind across the household: photos held (counted once even when
   * two people hold the same photo), how many people have one with photos in it, and how many hid it.
   * Counts only: no photo of anyone else is shown.
   */
  async getHouseholdCounts(): Promise<{ kind: string; count: number; people: number; hiddenBy: number }[]> {
    const { rows } = await sql<{ kind: string; count: number; people: number; hiddenBy: number }>`
      SELECT sa.kind,
        count(DISTINCT m."assetId") FILTER (WHERE a.id IS NOT NULL)::int AS count,
        count(DISTINCT sa."ownerId") FILTER (WHERE a.id IS NOT NULL)::int AS people,
        count(DISTINCT sa."ownerId") FILTER (WHERE sa."hiddenAt" IS NOT NULL)::int AS "hiddenBy"
      FROM public.smart_album sa
      LEFT JOIN public.smart_album_asset m ON m."smartAlbumId" = sa.id
      LEFT JOIN public.asset a ON a.id = m."assetId" AND a."deletedAt" IS NULL
      GROUP BY sa.kind
      ORDER BY sa.kind`.execute(this.db);
    return rows;
  }

  /** FL-856: the owner's person-rule smart album for this person, if they share the person's photos. */
  async getPersonAlbum(ownerId: string, personGroupId: string): Promise<{ id: string; albumId: string } | undefined> {
    return this.db
      .selectFrom('smart_album')
      .select(['id', 'albumId'])
      .where('ownerId', '=', ownerId)
      .where('kind', '=', personAlbumKind(personGroupId))
      .executeTakeFirst();
  }

  /**
   * FL-856: how many of the owner's photos and videos of this person a person-rule album holds, or would hold:
   * the same items `syncPersonAlbum` puts in it.
   */
  async countPersonAlbumItems(ownerId: string, personGroupId: string, smartAlbumId?: string): Promise<number> {
    const row = await this.personAlbumItems(this.db, ownerId, personGroupId, smartAlbumId)
      .select((eb) => eb.fn.countAll<number>().as('count'))
      .executeTakeFirst();
    return Number(row?.count ?? 0);
  }

  /** FL-856: the person-rule albums that may need to change because these items did (their owners' rules). */
  async getPersonAlbumIdsForAssets(assetIds: string[]): Promise<string[]> {
    if (assetIds.length === 0) {
      return [];
    }
    const rows = await this.db
      .selectFrom('smart_album')
      .select('smart_album.id')
      .where('smart_album.kind', 'like', `${PERSON_KIND_PREFIX}%`)
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom('asset')
            .select('asset.id')
            .whereRef('asset.ownerId', '=', 'smart_album.ownerId')
            .where('asset.id', 'in', assetIds),
        ),
      )
      .execute();
    return rows.map(({ id }) => id);
  }

  /** FL-856: every person-rule album, or one owner's. */
  async getPersonAlbumIds(ownerId?: string): Promise<string[]> {
    const rows = await this.db
      .selectFrom('smart_album')
      .select('id')
      .where('kind', 'like', `${PERSON_KIND_PREFIX}%`)
      .$if(!!ownerId, (qb) => qb.where('ownerId', '=', ownerId!))
      .execute();
    return rows.map(({ id }) => id);
  }

  /**
   * FL-856: bring a person-rule album up to date: it holds exactly the owner's photos and videos the person is
   * recognised in (a visible face of theirs), not trashed or hidden, never a Locked item or one matching the
   * owner's Locked rules (FL-446), and never one the owner took out of the album. With `assetIds`, only those
   * items are looked at. Nothing happens for a built-in smart album. Returns what changed.
   */
  async syncPersonAlbum(
    smartAlbumId: string,
    assetIds?: string[],
  ): Promise<{ albumId: string; placed: string[]; removed: boolean } | undefined> {
    if (assetIds?.length === 0) {
      return;
    }
    return this.db.transaction().execute(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtext(${`person-album:${smartAlbumId}`}))`.execute(trx);
      const rule = await trx
        .selectFrom('smart_album')
        .select(['albumId', 'ownerId', 'kind'])
        .where('id', '=', smartAlbumId)
        .executeTakeFirst();
      const personGroupId = rule && personOfAlbumKind(rule.kind);
      if (!rule || !personGroupId) {
        return;
      }
      const wanted = await this.personAlbumItems(trx, rule.ownerId, personGroupId, smartAlbumId)
        .$if(!!assetIds, (qb) => qb.where('asset.id', 'in', assetIds!))
        .select('asset.id')
        .execute();
      const current = await trx
        .selectFrom('smart_album_asset')
        .select('assetId')
        .where('smartAlbumId', '=', smartAlbumId)
        .$if(!!assetIds, (qb) => qb.where('assetId', 'in', assetIds!))
        .execute();
      const wantedIds = new Set(wanted.map(({ id }) => id));
      const currentIds = new Set(current.map(({ assetId }) => assetId));
      const stale = [...currentIds].filter((id) => !wantedIds.has(id));
      const added = [...wantedIds].filter((id) => !currentIds.has(id));
      for (let index = 0; index < stale.length; index += PERSON_SYNC_CHUNK) {
        const chunk = stale.slice(index, index + PERSON_SYNC_CHUNK);
        await trx.deleteFrom('album_asset').where('albumId', '=', rule.albumId).where('assetId', 'in', chunk).execute();
        await trx
          .deleteFrom('smart_album_asset')
          .where('smartAlbumId', '=', smartAlbumId)
          .where('assetId', 'in', chunk)
          .execute();
      }
      for (let index = 0; index < added.length; index += PERSON_SYNC_CHUNK) {
        const chunk = added.slice(index, index + PERSON_SYNC_CHUNK);
        await trx
          .insertInto('smart_album_asset')
          .values(chunk.map((assetId) => ({ smartAlbumId, assetId, matchReason: 'person' })))
          .onConflict((oc) => oc.doNothing())
          .execute();
        await trx
          .insertInto('album_asset')
          .values(chunk.map((assetId) => ({ albumId: rule.albumId, assetId })))
          .onConflict((oc) => oc.doNothing())
          .execute();
      }
      if (added.length > 0 || stale.length > 0) {
        await assignMissingAlbumCovers(trx, [rule.albumId]);
      }
      return { albumId: rule.albumId, placed: added, removed: stale.length > 0 };
    });
  }

  /**
   * FL-856: stop a person-rule album updating. The rule goes; the album, its items and who it is shared with
   * stay, as an ordinary album.
   */
  async freezePersonAlbum(smartAlbumId: string): Promise<void> {
    await this.db
      .deleteFrom('smart_album')
      .where('id', '=', smartAlbumId)
      .where('kind', 'like', `${PERSON_KIND_PREFIX}%`)
      .execute();
  }

  private personAlbumItems(kysely: Kysely<DB>, ownerId: string, personGroupId: string, smartAlbumId?: string) {
    return kysely
      .selectFrom('asset')
      .where('asset.ownerId', '=', ownerId)
      .where('asset.deletedAt', 'is', null)
      .where('asset.visibility', 'in', [AssetVisibility.Timeline, AssetVisibility.Archive])
      .where(isNotLocked())
      .where(sql<boolean>`not ${hiddenByOwnerRules('asset')}`)
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom('asset_face')
            .select('asset_face.id')
            .whereRef('asset_face.assetId', '=', 'asset.id')
            .where('asset_face.personGroupId', '=', personGroupId)
            .where('asset_face.deletedAt', 'is', null)
            .where('asset_face.isVisible', '=', true),
        ),
      )
      .$if(!!smartAlbumId, (qb) =>
        qb.where((eb) =>
          eb.not(
            eb.exists(
              eb
                .selectFrom('smart_album_exclusion')
                .select('smart_album_exclusion.assetId')
                .whereRef('smart_album_exclusion.assetId', '=', 'asset.id')
                .where('smart_album_exclusion.smartAlbumId', '=', smartAlbumId!),
            ),
          ),
        ),
      );
  }

  /**
   * FL-522: what a rule would hold in the owner's library, against what the album holds now: photos
   * whose tags include a word, or that look like a phrase (cosine similarity at least `threshold`).
   * Photos the owner took out of the album stay out. Counts and the newest few of each change.
   */
  async previewRule(
    ownerId: string,
    kind: string,
    rule: { tags: string[]; embeddings: string[]; threshold: number },
    privacy?: HiddenContentQueryOptions,
    sampleSize = SMART_ALBUM_SAMPLES,
  ): Promise<SmartAlbumRulePreview> {
    const smartAlbumId =
      (await this.getSmartAlbumIdForOwnerAndKind(ownerId, kind)) ?? '00000000-0000-4000-8000-000000000000';
    const tags = rule.tags.map((tag) => tag.toLowerCase());
    const looks =
      rule.embeddings.length > 0
        ? sql<boolean>`EXISTS (
            SELECT 1 FROM public.smart_search s
            WHERE s."assetId" = asset.id AND (${sql.join(
              rule.embeddings.map((embedding) => sql`1 - (s.embedding <=> ${embedding}::vector) >= ${rule.threshold}`),
              sql` OR `,
            )})
          )`
        : sql<boolean>`false`;
    const tagged =
      tags.length > 0
        ? sql<boolean>`EXISTS (
            SELECT 1 FROM public.asset_metadata md,
              jsonb_array_elements_text(coalesce(md.value -> 'description' -> 'result' -> 'tags', '[]'::jsonb)) AS tag(value)
            WHERE md."assetId" = asset.id AND md.key = 'ml-enrichment' AND lower(tag.value) = ANY (${tags}::text[])
          )`
        : sql<boolean>`false`;
    const visible = () =>
      this.db
        .selectFrom('asset')
        .where('asset.ownerId', '=', ownerId)
        .where('asset.deletedAt', 'is', null)
        .where('asset.visibility', 'in', [AssetVisibility.Timeline, AssetVisibility.Archive])
        .where(isNotLocked())
        .$call((qb) => withHiddenContentFilter(qb, privacy));
    const inAlbum = sql<boolean>`EXISTS (SELECT 1 FROM public.smart_album_asset m WHERE m."smartAlbumId" = ${smartAlbumId}::uuid AND m."assetId" = asset.id)`;
    const excluded = sql<boolean>`EXISTS (SELECT 1 FROM public.smart_album_exclusion x WHERE x."smartAlbumId" = ${smartAlbumId}::uuid AND x."assetId" = asset.id)`;
    const matches = sql<boolean>`((${tagged}) OR (${looks})) AND NOT ${excluded}`;
    const adding = sql<boolean>`${matches} AND NOT ${inAlbum}`;
    const removing = sql<boolean>`${inAlbum} AND NOT (${matches})`;

    const count = async (where: RawBuilder<boolean>) => {
      const row = await visible()
        .where(where)
        .select((eb) => eb.fn.countAll<number>().as('count'))
        .executeTakeFirst();
      return Number(row?.count ?? 0);
    };
    const samples = async (where: RawBuilder<boolean>) => {
      const rows = await visible()
        .where(where)
        .select('asset.id')
        .orderBy('asset.fileCreatedAt', 'desc')
        .limit(sampleSize)
        .execute();
      return rows.map(({ id }) => id);
    };
    const [current, matched, adds, removes, addSamples, removeSamples] = await Promise.all([
      count(inAlbum),
      count(matches),
      count(adding),
      count(removing),
      samples(adding),
      samples(removing),
    ]);
    return { current, matched, adds, removes, addSamples, removeSamples };
  }

  private async getRule(id: string, kysely: Kysely<DB>, assetId: string): Promise<{ albumId: string } | undefined> {
    // Matching, removal and owner exclusion share this lock before changing either membership mirror.
    await kysely.selectFrom('asset').select('id').where('id', '=', assetId).forUpdate().execute();
    return kysely.selectFrom('smart_album').select('albumId').where('id', '=', id).executeTakeFirst();
  }
}
