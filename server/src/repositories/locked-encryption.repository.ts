import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { isAbsolute, normalize } from 'node:path';
import type { Insertable, Kysely, Updateable } from 'kysely';
import { StorageCore } from 'src/cores/storage.core.js';
import { DummyValue, GenerateSql } from 'src/decorators.js';
import { StorageFolder } from 'src/enum.js';
import { DB } from 'src/schema/index.js';
import { LockedEncryptionTable } from 'src/schema/tables/locked-encryption.table.js';
import { asUuid } from 'src/utils/database.js';
import { holdsEncryptedOriginal } from 'src/utils/locked-encryption-set.js';
import { isPathWithin } from 'src/utils/media-health-roots.js';
import { uuidV7Floor } from 'src/utils/video-understanding.js';

/** One of the person's own Locked items, as the settings API counts and queues them. */
export interface LockedEncryptionAsset {
  id: string;
  originalPath: string;
  /** False for a file Frameleaf doesn't own (an external or read-only library), which stays plain (spec §6.3). */
  encryptable: boolean;
  /** Set while the item is on its way out of Locked: its files are decrypted, then the lock goes (spec §7.3). */
  pendingUnlockAt: Date | null;
}

/**
 * FL-721 (spec §4.2): the `locked_encryption` rows, which mirror a person's Locked encryption state
 * only. No key material is ever read from or written to the database.
 */
@Injectable()
export class LockedEncryptionRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {}

  @GenerateSql({ params: [DummyValue.UUID] })
  get(userId: string) {
    return this.db.selectFrom('locked_encryption').selectAll().where('userId', '=', asUuid(userId)).executeTakeFirst();
  }

  /** FL-721: which of these people have Locked encryption on (a row exists). */
  @GenerateSql({ params: [[DummyValue.UUID]] })
  async getUserIds(userIds: string[]): Promise<Set<string>> {
    if (userIds.length === 0) {
      return new Set();
    }
    const rows = await this.db
      .selectFrom('locked_encryption')
      .select('userId')
      .where(
        'userId',
        'in',
        userIds.map((id) => asUuid(id)),
      )
      .execute();
    return new Set(rows.map(({ userId }) => userId));
  }

  /** Everyone with Locked encryption on, turning on or turning off. */
  @GenerateSql()
  async getAllUserIds(): Promise<string[]> {
    const rows = await this.db.selectFrom('locked_encryption').select('userId').execute();
    return rows.map(({ userId }) => userId);
  }

  /**
   * FL-721 (spec §6.2): the people with Locked encryption on (or turning on or off) who share their
   * library with `partnerId`, so their encrypted Locked items may carry an entry for that partner's key.
   */
  @GenerateSql({ params: [DummyValue.UUID] })
  async getOwnersSharingWith(partnerId: string): Promise<string[]> {
    const { rows } = await sql<{ userId: string }>`
      SELECT DISTINCT owner_id AS "userId"
      FROM (
        SELECT le."userId" AS owner_id
        FROM public.locked_encryption le
        JOIN public.partner p ON p."sharedById" = le."userId"
        JOIN public."user" u ON u.id = le."userId"
        WHERE p."sharedWithId" = ${asUuid(partnerId)} AND u."deletedAt" IS NULL
        UNION
        SELECT le."userId" AS owner_id
        FROM public.locked_encryption le
        JOIN public.shared_space_locked_sync ssls ON ssls."userId" = le."userId"
        JOIN public.album space_album
          ON space_album.id = ssls."spaceId"
          AND space_album.kind = 'space'
          AND space_album."deletedAt" IS NULL
        JOIN public.album_user au
          ON au."albumId" = ssls."spaceId"
          AND au."userId" = ${asUuid(partnerId)}
          AND au."userId" <> le."userId"
        JOIN public."user" u ON u.id = le."userId"
        WHERE u."deletedAt" IS NULL
      ) owners
      -- FL-2023: a guardian is never a partner for the child's Locked items
      WHERE NOT EXISTS (
        SELECT 1 FROM public.user_guardian ug
        WHERE ug."childId" = owners.owner_id AND ug."guardianId" = ${asUuid(partnerId)}
      )
      ORDER BY owner_id
    `.execute(this.db);
    return rows.map(({ userId }) => userId);
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async delete(userId: string): Promise<void> {
    await this.db.deleteFrom('locked_encryption').where('userId', '=', asUuid(userId)).execute();
  }

  create(values: Insertable<LockedEncryptionTable>) {
    return this.db.insertInto('locked_encryption').values(values).returningAll().executeTakeFirstOrThrow();
  }

  update(userId: string, values: Updateable<LockedEncryptionTable>) {
    return this.db
      .updateTable('locked_encryption')
      .set(values)
      .where('userId', '=', asUuid(userId))
      .returningAll()
      .executeTakeFirstOrThrow();
  }

  /** Every Locked item is encrypted: `on`, unless turning off began since the caller looked. */
  async finishTurningOn(userId: string): Promise<boolean> {
    const updated = await this.db
      .updateTable('locked_encryption')
      .set({ status: 'on' })
      .where('userId', '=', asUuid(userId))
      .where('status', '=', 'encrypting')
      .returning('userId')
      .execute();
    return updated.length > 0;
  }

  /** The files in Unused files, of everyone: only a file's header says whose key opens it. */
  async getTrashedOriginalPaths(): Promise<string[]> {
    const { rows } = await sql<{ path: string }>`select path from public.physical_file_trash order by path`.execute(
      this.db,
    );
    return rows.map(({ path }) => path);
  }

  /**
   * FL-721: the original and `asset_file` paths of the person's items that are no longer Locked, on
   * storage Frameleaf owns. A seal or unseal that stopped before its rename may have left a `.fllk.tmp`
   * beside one of them; the start-up sweep clears those so they never hold up a backup.
   */
  @GenerateSql({ params: [DummyValue.UUID] })
  async getUnlockedFilePaths(ownerId: string): Promise<string[]> {
    const { rows } = await sql<{ path: string; kept: boolean }>`
      select a."originalPath" as path, false as kept from public.asset a
      where a."ownerId" = ${asUuid(ownerId)} and a."libraryId" is null
        and not exists (select 1 from public.asset_lock l where l."assetId" = a.id)
        and not exists (select 1 from public.asset_origin o where o."assetId" = a.id)
      union
      select f.path, false from public.asset_file f join public.asset a on a.id = f."assetId"
      where a."ownerId" = ${asUuid(ownerId)} and a."libraryId" is null
        and not exists (select 1 from public.asset_lock l where l."assetId" = a.id)
        and not exists (select 1 from public.asset_origin o where o."assetId" = a.id)
      union
      select c.path, false from public.asset_companion_file c join public.asset a on a.id = c."assetId"
      where a."ownerId" = ${asUuid(ownerId)} and a."libraryId" is null
        and not exists (select 1 from public.asset_lock l where l."assetId" = a.id)
        and not exists (select 1 from public.asset_origin o where o."assetId" = a.id)
      union
      select kept.path, true from public.asset_health h join public.asset a on a.id = h."assetId"
      cross join lateral (
        select h.evidence->>'retainedPath'
        union all
        select p.path from public.asset_health_step s
        cross join lateral (values (s.undo->>'previousPath'), (s.undo->>'retainedPath'), (s.undo->>'originalPath')) as p(path)
        where s."healthId" = h.id and jsonb_typeof(s.undo) = 'object'
      ) as kept(path)
      where a."ownerId" = ${asUuid(ownerId)} and a."libraryId" is null and kept.path like '/%'
        and not exists (select 1 from public.asset_lock l where l."assetId" = a.id)
        and not exists (select 1 from public.asset_origin o where o."assetId" = a.id)
    `.execute(this.db);
    if (rows.every(({ kept }) => !kept)) {
      return rows.map(({ path }) => path);
    }
    // FL-1364: a path Library care's records name is only cleaned beside when it is written in normal form
    // inside the owner's own upload or library folder (as the seal jobs confine it); a recorded former
    // original elsewhere is never a folder Frameleaf wrote a temporary file in. Lexical, so a file that is
    // gone is still cleaned beside.
    const user = await this.db
      .selectFrom('user')
      .select('storageLabel')
      .where('id', '=', asUuid(ownerId))
      .executeTakeFirst();
    const roots = [
      StorageCore.getFolderLocation(StorageFolder.Upload, ownerId),
      StorageCore.getLibraryFolder({ id: ownerId, storageLabel: user?.storageLabel ?? null }),
    ];
    return [
      ...new Set(
        rows
          .filter(
            ({ path, kept }) =>
              !kept || (isAbsolute(path) && normalize(path) === path && roots.some((root) => isPathWithin(root, path))),
          )
          .map(({ path }) => path),
      ),
    ];
  }

  /**
   * FL-1364: the person's own items that are no longer Locked and have Library care records, on storage
   * Frameleaf owns. A file Library care kept of one may still be sealed (its drive was away when the item
   * left Locked); the sweep opens it again, and start-up clears temporary files left beside it.
   */
  @GenerateSql({ params: [DummyValue.UUID] })
  async getUnlockedCareAssetIds(ownerId: string): Promise<string[]> {
    const { rows } = await sql<{ id: string }>`
      select a.id from public.asset a
      where a."ownerId" = ${asUuid(ownerId)} and a."libraryId" is null
        and exists (select 1 from public.asset_health h where h."assetId" = a.id)
        and not exists (select 1 from public.asset_lock l where l."assetId" = a.id)
        and not exists (select 1 from public.asset_origin o where o."assetId" = a.id)
      order by a.id
    `.execute(this.db);
    return rows.map(({ id }) => id);
  }

  /**
   * The person's own Locked items, oldest lock first, trashed ones included (their files are still on
   * disk). A partner's copy is left out: its files are the partner's (spec §6.1).
   *
   * `only` (FL-2529) keeps those being unlocked, those in `ids`, and, with `since`, those locked since or with a
   * file added or changed since. Every table `LockedFileRepository.filesOf` reads is looked at here too. A develop
   * revision and a video version are made before their files and don't all record when those land, so both are
   * looked at for a week.
   */
  @GenerateSql(
    { params: [DummyValue.UUID] },
    { name: 'changed', params: [DummyValue.UUID, { since: DummyValue.DATE, ids: [DummyValue.UUID] }] },
  )
  getLockedAssets(ownerId: string, only?: { since: Date | null; ids: string[] }): Promise<LockedEncryptionAsset[]> {
    const changedSince = (since: Date) => sql<boolean>`"asset"."id" in (
      select id from public.asset where "updateId" >= ${uuidV7Floor(since)}::uuid
      union all select "assetId" from public.asset_file where "updateId" >= ${uuidV7Floor(since)}::uuid
      union all select "assetId" from public.asset_lock where "lockedAt" >= ${since}
      union all select "assetId" from public.asset_develop_revision
        where greatest("createdAt", "updatedAt", "renderedAt") >= ${since}::timestamptz - interval '7 days'
      union all select "assetId" from public.video_edit_version
        where "createdAt" >= ${since}::timestamptz - interval '7 days'
      union all select "assetId" from public.asset_develop_artifact where "createdAt" >= ${since}
      union all select "assetId" from public.studio_hdr_intermediate where "createdAt" >= ${since}
      union all select "assetId" from public.asset_restoration where "updatedAt" >= ${since}
      union all select "assetId" from public.video_moment_frame where "updatedAt" >= ${since}
      union all select "assetId" from public.asset_companion_file where "createdAt" >= ${since}
      union all select "assetId" from public.asset_health where "updatedAt" >= ${since}
      union all select "assetId" from public.asset_health_step where at >= ${since}
    )`;
    return this.db
      .selectFrom('asset')
      .innerJoin('asset_lock', 'asset_lock.assetId', 'asset.id')
      .select(['asset.id', 'asset.originalPath', 'asset_lock.pendingUnlockAt'])
      .select((eb) => eb('asset.libraryId', 'is', null).$castTo<boolean>().as('encryptable'))
      .where('asset.ownerId', '=', asUuid(ownerId))
      .where(sql<boolean>`not exists (select 1 from public.asset_origin o where o."assetId" = "asset"."id")`)
      .$if(only !== undefined, (qb) =>
        qb.where((eb) =>
          eb.or([
            eb('asset_lock.pendingUnlockAt', 'is not', null),
            sql<boolean>`"asset"."id" = any(${only!.ids}::uuid[])`,
            ...(only!.since ? [changedSince(only!.since)] : []),
          ]),
        ),
      )
      .orderBy('asset_lock.lockedAt', 'asc')
      .orderBy('asset.id', 'asc')
      .execute() as Promise<LockedEncryptionAsset[]>;
  }

  /**
   * FL-721 (I3): the person's Locked copies of a partner's items whose file stays plain. A copy reads its
   * owner's file (spec §6.1), which is encrypted only while a Locked item whose owner's encryption covers
   * it reads that file. The partner may not encrypt, or the item is Locked only here; either way this
   * person's setting doesn't encrypt it, and the settings page says so.
   */
  @GenerateSql({ params: [DummyValue.UUID] })
  async countPlainPartnerCopies(ownerId: string): Promise<number> {
    const { count } = await this.db
      .selectFrom('asset')
      .innerJoin('asset_lock', 'asset_lock.assetId', 'asset.id')
      .select((eb) => eb.fn.countAll<number>().as('count'))
      .where('asset.ownerId', '=', asUuid(ownerId))
      .where(sql<boolean>`exists (select 1 from public.asset_origin o where o."assetId" = "asset"."id")`)
      .where(sql<boolean>`not ${holdsEncryptedOriginal('asset')}`)
      .executeTakeFirstOrThrow();
    return Number(count);
  }
}
