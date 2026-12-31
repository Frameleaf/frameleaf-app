import { ConflictException, Injectable } from '@nestjs/common';
import { Kysely, Transaction, sql } from 'kysely';
import { omit, pick } from 'lodash-es';
import { InjectKysely } from 'nestjs-kysely';
import { createHash } from 'node:crypto';
import {
  AlbumKind,
  AssetFileType,
  AssetLockReason,
  AssetMetadataKey,
  AssetOrder,
  AssetStatus,
  AssetType,
  AssetVisibility,
  LibraryScope,
} from 'src/enum.js';
import { publicationDatabase, publicationTransaction } from 'src/queue/transaction.js';

import { recordLedgerAdded } from 'src/repositories/asset-ledger.repository.js';
import { lockFilePath } from 'src/repositories/physical-file.repository.js';
import { DB } from 'src/schema/index.js';
import { albumContentIds, sharedAlbumIds } from 'src/utils/album-subtree.js';
import { lockAssetRowsForExif } from 'src/utils/database.js';
import { isInOwnerFolder, ownLibraryPath } from 'src/utils/library-path.js';
import { libraryScopePredicate } from 'src/utils/library-scope.js';
import { onStacksJoined } from 'src/utils/locked-stacks.js';
import { isNotLocked, lockedAssetIdExists } from 'src/utils/locked.js';
import { deriveIsNsfwFromMetadata } from 'src/utils/nsfw.js';
import { activeScopes, inScope, partnerScopePredicate } from 'src/utils/partner-scope.js';
import { archivedAllowedInPeople } from 'src/utils/people-visibility.js';
import { savedDevelopId } from 'src/utils/saved-develop.js';
/** What kind of copy an origin row describes (FL-326, spec §4.2). */
export type OriginKind = 'asset' | 'album';
/**
 * Fields a copy follows from its source until its owner changes them. `isFavorite` and trash are never
 * here: they are always the copy owner's own (spec §4.2).
 */
export enum AssetOriginField {
  Description = 'description',
  Title = 'title',
  Artist = 'artist',
  Copyright = 'copyright',
  Location = 'location',
  DateTimeOriginal = 'dateTimeOriginal',
  Rating = 'rating',
  Tags = 'tags',
  Faces = 'faces',
  Visibility = 'visibility',
  Sensitive = 'sensitive',
  /** The recipient also added this item themselves: removing the received copies leaves it in their library. */
  AddedByOwner = 'addedByOwner',
}
export enum AlbumOriginField {
  Title = 'title',
  Description = 'description',
  Membership = 'membership',
  Cover = 'cover',
  Icon = 'icon',
  Color = 'color',
  /** Which album or collection it sits in; `AlbumRepository.reparentIn` marks a move by the copy's owner. */
  Parent = 'parent',
}
export type OriginRow = {
  /** The copy: `assetId` or `albumId`. */
  id: string;
  /** The row it was copied from, null once that is gone. */
  sourceId: string | null;
  ownerId: string;
  rootOwnerId: string;
  partnerSharedById: string | null;
  sharedSpaceId?: string | null;
  overriddenFields: string[];
  following: boolean;
};
export type OriginInput = Omit<OriginRow, 'overriddenFields' | 'following' | 'sharedSpaceId'> & {
  sourceId: string;
  sharedSpaceId?: string | null;
};
/** A person copy, keyed as a person is (owner + person group). */
export type PersonOriginRow = {
  ownerId: string;
  personGroupId: string;
  sourceOwnerId: string;
  sourcePersonGroupId: string;
  rootOwnerId: string;
  partnerSharedById: string | null;
  sharedSpaceId?: string | null;
  overriddenFields: string[];
  following: boolean;
};
export type PersonOriginInput = Omit<PersonOriginRow, 'overriddenFields' | 'following' | 'sharedSpaceId'> & {
  sharedSpaceId?: string | null;
};
export type PersonCopyInput = Omit<PersonOriginInput, 'personGroupId'> & {
  name: string;
  birthDate: Date | null;
  isHidden: boolean;
};
export type PersonCopyUndo = { correctionId: string; personGroupId: string; faceIds: string[] };
/** `created`: the person was made now, so it starts with the source's details; otherwise it was there already. */
export type PersonCopyResult =
  { personGroupId: string; created: boolean } | { conflict: 'already-undone' | 'person-gone' };
/** What a partner or shared-space copy of one asset is made from (spec §4.3). */
export type AssetCopyInput = {
  sourceAssetId: string;
  ownerId: string;
  rootOwnerId: string;
  /** Null for a standalone or shared-space copy. */
  partnerSharedById: string | null;
  /** Set for a shared-space-synced copy. */
  sharedSpaceId?: string | null;
  /**
   * FL-837: the caller's own copy of an item they can see through a shared album, space or link ("Add to my
   * library"): no partner origin, never followed, never grouped with partner copies.
   */
  standalone?: boolean;
  /** The source's original `physical_file`; the copy links to it, nothing on disk is written. */
  original: {
    id: string;
    path: string;
  };
  /**
   * Spec §4.9: the lock the copy carries from the moment it exists (the source's lock reason, or `marked`
   * for an item the sharer's Locked rules hide), inserted in the same transaction as the copy.
   */
  lockReason?: AssetLockReason;
};
export enum CopyCleanupState {
  Pending = 'pending',
  Running = 'running',
  Done = 'done',
  Failed = 'failed',
}
export type CopyCleanupRow = {
  ownerId: string;
  targetId: string;
  state: CopyCleanupState;
  cursor: string | null;
  total: number;
  done: number;
};
export type CopySummary = {
  assetCount: number;
  albumCount: number;
  lockedCount: number;
  editedCount: number;
  cleanup: CopyCleanupRow | null;
};
export type FormerPartnerCopiesRow = {
  partnerSharedById: string;
  name: string;
  email: string;
  assetCount: number;
  albumCount: number;
  lockedCount: number;
  editedCount: number;
  cleanup: CopyCleanupRow | null;
};
export type SharedSpaceSyncRow = {
  spaceId: string;
  userId: string;
  syncAlbums: boolean;
  state: PartnerBackfillState;
  cursor: string | null;
  total: number;
  done: number;
  /** Changes with every write to the row, a restart that leaves the cursor empty included. */
  version: string;
};
/** Why a source may not be copied yet (Task 13 lifts the Locked and sensitive skip). */
const GENERATED_FILE_TYPES = [
  AssetFileType.Thumbnail,
  AssetFileType.Preview,
  AssetFileType.FullSize,
  AssetFileType.EncodedVideo,
];
/** What a thumbnail job renders; a copy with a live source shares these instead (FL-1287). */
const THUMBNAIL_FILE_TYPES = [
  AssetFileType.Thumbnail,
  AssetFileType.Preview,
  AssetFileType.FullSize,
  AssetFileType.HdrPreview,
  AssetFileType.HdrFullSize,
];
/** Copies form chains (A→B→C…); lineage walks stop here, far beyond any real chain, as a guard. */
const MAX_LINEAGE_DEPTH = 64;
const TAG_EDIT_LOCK_PREFIX = 'partner-tags:';
const lockIncomingTags = (tx: Kysely<DB>, ownerId: string) =>
  sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${TAG_EDIT_LOCK_PREFIX + ownerId}, 0))`.execute(tx);
/**
 * Whether `sharedById` still shares with `sharedWithId`, holding the partner row FOR SHARE until the
 * caller's transaction ends: `PartnerService.remove` deletes that row before it stops following, so a copy
 * either commits first (and then stops following with the rest) or sees no partnership and is not made.
 */
const lockPartnership = async (trx: Transaction<DB>, sharedById: string, sharedWithId: string) => {
  const { rows } = await sql<{
    present: number;
  }>`
    SELECT 1 AS present FROM partner
    WHERE "sharedById" = ${sharedById}::uuid AND "sharedWithId" = ${sharedWithId}::uuid
    FOR SHARE
  `.execute(trx);
  return rows.length > 0;
};
/**
 * Whether `userId` still syncs `spaceId`, holding the `shared_space_sync` row FOR SHARE until the
 * caller's transaction ends: stopping sync deletes that row before it stops following, so a copy
 * either commits first (and then stops following with the rest) or sees no active sync and is skipped.
 */
const lockSpaceSync = async (trx: Transaction<DB>, spaceId: string, userId: string, requireAlbums = false) => {
  const { rows } = await sql<{ present: number }>`
    SELECT 1 AS present FROM public.shared_space_sync
    WHERE "spaceId" = ${spaceId}::uuid AND "userId" = ${userId}::uuid
      AND state <> ${PartnerBackfillState.Stopped}
      ${requireAlbums ? sql`AND "syncAlbums" = true` : sql``}
    FOR SHARE
  `.execute(trx);
  return rows.length > 0;
};
/** Serializes copies of the same content into the same library (the one-copy rule under concurrency). */
const lockLibraryContent = async (trx: Transaction<DB>, ownerId: string, checksum: Buffer) => {
  const key = createHash('sha256').update(ownerId).update(checksum).digest().readBigInt64BE(0);
  await sql`SELECT pg_advisory_xact_lock(${key.toString()}::bigint)`.execute(trx);
};
export type AlbumForCopy = {
  id: string;
  ownerId: string;
  albumName: string;
  description: string | null;
  order: AssetOrder;
  kind: AlbumKind;
  albumThumbnailAssetId: string | null;
  icon: string | null;
  color: string | null;
  deletedAt: Date | null;
};
export enum PartnerBackfillState {
  Pending = 'pending',
  Running = 'running',
  Done = 'done',
  Stopped = 'stopped',
}
export type PartnerBackfillRow = {
  sharedById: string;
  sharedWithId: string;
  state: PartnerBackfillState;
  cursor: string | null;
  total: number;
  done: number;
  /** Changes with every write to the row, a restart that leaves the cursor empty included. */
  version: string;
};
const TABLES: Record<
  OriginKind,
  {
    table: string;
    key: string;
    source: string;
    copy: string;
  }
> = {
  asset: { table: 'public.asset_origin', key: 'assetId', source: 'sourceAssetId', copy: 'asset' },
  album: { table: 'public.album_origin', key: 'albumId', source: 'sourceAlbumId', copy: 'album' },
};

/** Whether item `a` of a shared space may be copied to a member syncing it: a Locked one only when its owner shares those. */
const spaceSyncEligible = (spaceId: string, userId: string) => sql<boolean>`(
  a."ownerId" <> ${userId}::uuid
  AND a."deletedAt" IS NULL
  AND a.status = ${AssetStatus.Active}
  AND ${libraryScopePredicate(LibraryScope.Personal, 'a')}
  AND a."libraryId" IS NULL AND a."isExternal" = false AND a."isOffline" = false
  AND a.visibility <> ${AssetVisibility.Hidden}
  AND (
      (
        a.visibility <> ${AssetVisibility.Locked}
        AND NOT a.is_nsfw
        AND NOT EXISTS (SELECT 1 FROM asset_lock l WHERE l."assetId" = a.id)
      )
      OR EXISTS (
        SELECT 1 FROM public.shared_space_locked_sync ssls
        WHERE ssls."spaceId" = ${spaceId}::uuid AND ssls."userId" = a."ownerId"
      )
    )
)`;

const selectOrigin = (kind: OriginKind) => {
  const { key, source } = TABLES[kind];
  return sql`origin.${sql.id(key)} AS id, origin.${sql.id(source)} AS "sourceId", origin."ownerId",
    origin."rootOwnerId", origin."partnerSharedById", origin."sharedSpaceId", origin."overriddenFields", origin.following`;
};
/** Received copies (`origin`) that removing them may take: not the ones their owner also added themselves. */
const notAddedByOwner = sql`NOT (${sql.lit(AssetOriginField.AddedByOwner)} = ANY(origin."overriddenFields"))`;

/**
 * Where a partner's copy came from (FL-326, spec §4.2), in the public origin tables,
 * and the resumable backfill of each partnership. The copy engine
 * (`PartnerCopyService`) decides what to copy; this only stores and reads the lineage.
 *
 * A copy whose row is gone is never returned: every read joins the live copy row.
 */
@Injectable()
export class PartnerOriginRepository {
  constructor(
    @InjectKysely()
    private db: Kysely<DB>,
  ) {
    this.db = publicationDatabase(this.db);
  }
  /** Recheck following and overrides under the row lock held until all propagation writes commit. */
  async withFollowingOrigin<T>(
    kind: OriginKind,
    sourceId: string,
    id: string,
    apply: (origin: OriginRow) => Promise<T>,
  ): Promise<T | undefined> {
    const { table, key, source, copy } = TABLES[kind];
    return this.db.transaction().execute(async (tx) => {
      if (kind === 'asset') {
        const { rows } = await sql<{ ownerId: string }>`
          SELECT "ownerId" FROM public.asset_origin WHERE "assetId" = ${id}::uuid
        `.execute(tx);
        if (!rows[0]) return;
        await lockIncomingTags(tx, rows[0].ownerId);
      }
      const { rows } = await sql<OriginRow>`
        SELECT ${selectOrigin(kind)} FROM ${sql.raw(table)} origin
        JOIN ${sql.raw(copy)} copy ON copy.id = origin.${sql.id(key)}
        WHERE origin.${sql.id(key)} = ${id}::uuid
          AND origin.${sql.id(source)} = ${sourceId}::uuid AND origin.following
        FOR UPDATE OF origin
      `.execute(tx);
      if (!rows[0]) return;
      // shortcut: in-flight recipient edits still need their value and override marker committed together.
      return publicationTransaction.run(tx, () => apply(rows[0]));
    });
  }
  /** The recipient's value and override marker commit together, ordered against propagation. */
  async withOriginEdit<T>(
    kind: OriginKind,
    ids: string[],
    fields: string[],
    write: (tx?: Transaction<DB>) => Promise<T>,
  ): Promise<T> {
    if (ids.length === 0) return write();
    const { table, key } = TABLES[kind];
    return this.db.transaction().execute(async (tx) => {
      if (kind === 'asset') {
        const owners = await tx
          .selectFrom('asset')
          .select('ownerId')
          .distinct()
          .where('id', 'in', ids)
          .orderBy('ownerId')
          .execute();
        for (const owner of owners) await lockIncomingTags(tx, owner.ownerId);
      }
      await sql`
        SELECT origin.${sql.id(key)} FROM ${sql.raw(table)} origin
        WHERE origin.${sql.id(key)} = ANY(${ids}::uuid[])
        ORDER BY origin.${sql.id(key)} FOR UPDATE
      `.execute(tx);
      // FL-994: a pull from a linked household takes these same rows before it writes a followed field
      await sql`
        SELECT 1 FROM public.household_origin origin
        WHERE origin."localId" = ANY(${ids}::uuid[]) AND origin.kind = ${kind}
        ORDER BY origin."linkId", origin."remoteId", origin.kind, origin."userId" FOR UPDATE
      `.execute(tx);
      return publicationTransaction.run(tx, async () => {
        const value = await write(tx);
        await this.markOverridden(kind, ids, fields);
        return value;
      });
    });
  }
  /** Tree edits exclude incoming copies and tag propagation, including origins not created yet. */
  async withOwnerTagEdit<T>(ownerId: string, write: () => Promise<T>): Promise<T> {
    return this.db.transaction().execute(async (tx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${TAG_EDIT_LOCK_PREFIX + ownerId}, 0))`.execute(tx);
      return publicationTransaction.run(tx, write);
    });
  }
  async createOrigin(kind: OriginKind, input: OriginInput, kysely: Kysely<DB> = this.db): Promise<void> {
    const { table, key, source } = TABLES[kind];
    await sql`
      INSERT INTO ${sql.raw(table)} (${sql.id(key)}, ${sql.id(source)}, "ownerId", "rootOwnerId", "partnerSharedById", "sharedSpaceId")
      VALUES (${input.id}::uuid, ${input.sourceId}::uuid, ${input.ownerId}::uuid, ${input.rootOwnerId}::uuid,
        ${input.partnerSharedById}::uuid, ${input.sharedSpaceId ?? null}::uuid)
      ON CONFLICT (${sql.id(key)}) DO NOTHING
    `.execute(kysely);
  }
  /** Album, membership and origin commit together while the partnership or shared-space sync is held FOR SHARE. */
  async createAlbumCopy(
    input: Omit<OriginInput, 'id'>,
    create: (trx: Transaction<DB>) => Promise<{ id: string }>,
  ): Promise<string | undefined> {
    return this.db.transaction().execute(async (trx) => {
      if (input.partnerSharedById) {
        if (!(await lockPartnership(trx, input.partnerSharedById, input.ownerId))) {
          return;
        }
      } else if (input.sharedSpaceId) {
        if (!(await lockSpaceSync(trx, input.sharedSpaceId, input.ownerId, true))) {
          return;
        }
      } else {
        return;
      }
      // ponytail: serial album admission per library; lock by root album if contention matters.
      await lockLibraryContent(trx, input.ownerId, Buffer.from('partner-albums'));
      if (await this.hasAlbumCopyOfRoot(input.sourceId, input.ownerId, trx)) {
        return;
      }
      const copy = await create(trx);
      await this.createOrigin('album', { ...input, id: copy.id }, trx);
      return copy.id;
    });
  }
  createAssetOrigin(input: OriginInput, kysely: Kysely<DB> = this.db): Promise<void> {
    return this.createOrigin('asset', input, kysely);
  }
  async getOrigin(kind: OriginKind, id: string): Promise<OriginRow | undefined> {
    const { table, key } = TABLES[kind];
    const { rows } = await sql<OriginRow>`
      SELECT ${selectOrigin(kind)} FROM ${sql.raw(table)} origin WHERE origin.${sql.id(key)} = ${id}::uuid
    `.execute(this.db);
    return rows[0];
  }
  /** Every live copy that still follows `sourceId`. */
  async getFollowers(kind: OriginKind, sourceId: string): Promise<OriginRow[]> {
    const { table, key, source, copy } = TABLES[kind];
    const { rows } = await sql<OriginRow>`
      SELECT ${selectOrigin(kind)}
      FROM ${sql.raw(table)} origin
      JOIN ${sql.raw(copy)} copy ON copy.id = origin.${sql.id(key)}
      WHERE origin.${sql.id(source)} = ${sourceId}::uuid AND origin.following
      ORDER BY origin.${sql.id(key)}
    `.execute(this.db);
    return rows;
  }
  /**
   * Sensitive or Locked items with a shared space copy that follows them but is not Locked. A copy whose member set
   * its visibility is theirs.
   */
  async getSourceIdsOfUnlockedSpaceCopies(): Promise<string[]> {
    const { rows } = await sql<{ id: string }>`
      SELECT DISTINCT source.id
      FROM public.asset_origin origin
      JOIN asset source ON source.id = origin."sourceAssetId"
      JOIN asset copy ON copy.id = origin."assetId"
      WHERE origin."sharedSpaceId" IS NOT NULL AND origin."partnerSharedById" IS NULL AND origin.following
        AND NOT ${AssetOriginField.Visibility} = ANY(origin."overriddenFields")
        AND (
          source.is_nsfw OR source.visibility = ${AssetVisibility.Locked}
          OR EXISTS (SELECT 1 FROM asset_lock l WHERE l."assetId" = source.id)
        )
        AND NOT EXISTS (SELECT 1 FROM asset_lock l WHERE l."assetId" = copy.id)
      ORDER BY source.id
    `.execute(this.db);
    return rows.map(({ id }) => id);
  }
  /** The live copies made directly from `sourceAssetId`, followed or not: they show its picture. */
  async getLiveCopyIds(sourceAssetId: string): Promise<string[]> {
    const { rows } = await sql<{ id: string }>`
      SELECT origin."assetId" AS id FROM public.asset_origin origin
      JOIN asset copy ON copy.id = origin."assetId"
      WHERE origin."sourceAssetId" = ${sourceAssetId}::uuid AND copy."deletedAt" IS NULL AND copy.status = ${AssetStatus.Active}
      ORDER BY origin."assetId"
    `.execute(this.db);
    return rows.map(({ id }) => id);
  }
  /** Of `ids`, those that have at least one live copy following them. */
  async getIdsWithFollowers(
    kind: OriginKind,
    ids: string[],
    /** Albums: the ones inside these too, at any depth. */
    { withSubAlbums = false }: { withSubAlbums?: boolean } = {},
  ): Promise<string[]> {
    const list = [...new Set(ids)];
    if (list.length === 0) {
      return [];
    }
    const { table, key, source, copy } = TABLES[kind];
    const { rows } = await sql<{
      id: string;
    }>`
      SELECT DISTINCT origin.${sql.id(source)} AS id
      FROM ${sql.raw(table)} origin
      JOIN ${sql.raw(copy)} copy ON copy.id = origin.${sql.id(key)}
      WHERE origin.following AND (
        origin.${sql.id(source)} = ANY(${list}::uuid[])
        ${
          withSubAlbums
            ? sql`OR origin.${sql.id(source)} IN (
                SELECT id_descendant FROM album_closure WHERE id_ancestor = ANY(${list}::uuid[])
              )`
            : sql``
        }
      )
    `.execute(this.db);
    return rows.map(({ id }) => id);
  }
  /**
   * Write the source's current values of these followed fields onto one copy (spec §4.6). Tags and
   * faces are written by the copy engine; favorites and trash are never touched.
   */
  async applyAssetFields(
    sourceAssetId: string,
    copyAssetId: string,
    fields: string[],
    { allowLockedVisibility = true }: { allowLockedVisibility?: boolean } = {},
  ): Promise<void> {
    const exifColumns = [
      ...(fields.includes(AssetOriginField.Description) ? ['description'] : []),
      ...(fields.includes(AssetOriginField.Title) ? ['title'] : []),
      ...(fields.includes(AssetOriginField.Artist) ? ['artist'] : []),
      ...(fields.includes(AssetOriginField.Copyright) ? ['copyright'] : []),
      ...(fields.includes(AssetOriginField.Location) ? ['latitude', 'longitude', 'city', 'state', 'country'] : []),
      ...(fields.includes(AssetOriginField.DateTimeOriginal) ? ['dateTimeOriginal', 'timeZone'] : []),
      ...(fields.includes(AssetOriginField.Rating) ? ['rating'] : []),
    ];
    const assetColumns = [
      // FL-936, FL-1814: a copy is dated to the same year or decade as its source, with the same month or "about"
      ...(fields.includes(AssetOriginField.DateTimeOriginal)
        ? ['fileCreatedAt', 'localDateTime', 'dateAccuracy', 'dateDetail']
        : []),
      ...(fields.includes(AssetOriginField.Visibility) ? ['visibility'] : []),
    ];
    const sensitive = fields.includes(AssetOriginField.Sensitive);
    if (exifColumns.length === 0 && assetColumns.length === 0 && !sensitive) {
      return;
    }
    const assignments = (columns: string[]) =>
      sql.join(
        columns.map((column) => sql`${sql.id(column)} = source.${sql.id(column)}`),
        sql`, `,
      );
    await this.db.transaction().execute(async (trx) => {
      if (sensitive) {
        // first, as every metadata writer takes this lock before the asset's row
        await sql`SELECT pg_advisory_xact_lock(-1, hashtext(${copyAssetId})::int)`.execute(trx);
        await this.copySensitiveVerdict(trx, sourceAssetId, copyAssetId);
      }
      if (exifColumns.length > 0) {
        // FL-2046: the copy's asset row before its exif row, as metadata extraction takes them
        await lockAssetRowsForExif(trx, [copyAssetId]);
        await sql`
          UPDATE asset_exif copy SET ${assignments(exifColumns)}
          FROM asset_exif source
          WHERE source."assetId" = ${sourceAssetId}::uuid AND copy."assetId" = ${copyAssetId}::uuid
        `.execute(trx);
      }
      if (assetColumns.length > 0) {
        await sql`
          UPDATE asset copy SET ${assignments(assetColumns)}
          FROM asset source
          WHERE source.id = ${sourceAssetId}::uuid AND copy.id = ${copyAssetId}::uuid
            AND source.visibility <> 'hidden'
            ${!allowLockedVisibility && fields.includes(AssetOriginField.Visibility) ? sql`AND source.visibility <> 'locked'` : sql``}
        `.execute(trx);
      }
    });
  }
  /**
   * The source's sensitive flag and the verdict and review behind it, or none when it has none. The copy's generated
   * description and its record of the tags applied to it stay its own: a copy without a description is still described
   * later. A failed check says nothing about the item, so the copy keeps the verdict it had.
   */
  private async copySensitiveVerdict(trx: Kysely<DB>, sourceAssetId: string, copyAssetId: string) {
    const read = async (assetId: string) => {
      const { rows } = await sql<{ isNsfw: boolean; metadata: { nsfwDetection?: Record<string, unknown> } | null }>`
        SELECT asset.is_nsfw AS "isNsfw", m.value AS metadata FROM asset
        LEFT JOIN asset_metadata m ON m."assetId" = asset.id AND m.key = ${AssetMetadataKey.MlEnrichment}
        WHERE asset.id = ${assetId}::uuid
      `.execute(trx);
      return rows[0];
    };
    const source = await read(sourceAssetId);
    const copy = await read(copyAssetId);
    const verdict = source?.metadata?.nsfwDetection;
    if (!source || !copy || (!source.isNsfw && verdict?.status === 'failed' && !verdict.review)) {
      return;
    }
    const { nsfwDetection: own, ...rest } = copy.metadata ?? {};
    const applied = ['appliedTagHash', 'appliedTagValues'];
    const nsfwDetection = {
      ...omit(verdict, applied, 'sourceIsNsfw'),
      ...(verdict?.status === 'success' && pick(own, applied)),
    };
    const next = { ...rest, ...(verdict && { nsfwDetection }) };
    if ((deriveIsNsfwFromMetadata(next) ?? false) !== source.isNsfw) {
      // the copy's own description says otherwise, and a later save would bring that back
      Object.assign(next, { nsfwDetection: { ...nsfwDetection, sourceIsNsfw: source.isNsfw } });
    }
    if (copy.metadata || Object.keys(next).length > 0) {
      const value = JSON.stringify(next);
      await sql`
        INSERT INTO asset_metadata ("assetId", key, value)
        VALUES (${copyAssetId}::uuid, ${AssetMetadataKey.MlEnrichment}, ${value}::text::jsonb)
        ON CONFLICT ("assetId", key) DO UPDATE SET value = excluded.value
      `.execute(trx);
    }
    await sql`
      UPDATE asset SET is_nsfw = ${source.isNsfw} WHERE id = ${copyAssetId}::uuid AND is_nsfw <> ${source.isNsfw}
    `.execute(trx);
  }
  /** FL-1287: the live source a copy shares its generated files with. A copy whose source is gone or trashed has none. */
  async getLiveSourceId(copyAssetId: string): Promise<string | undefined> {
    const { rows } = await sql<{ id: string }>`
      SELECT source.id FROM public.asset_origin origin
      JOIN asset source ON source.id = origin."sourceAssetId"
      WHERE origin."assetId" = ${copyAssetId}::uuid AND source."deletedAt" IS NULL AND source.status = ${AssetStatus.Active}
    `.execute(this.db);
    return rows[0]?.id;
  }
  /**
   * FL-1287: hand `assetId`'s generated thumbnail files (same path and physical file, as `insertAssetCopy` links
   * them) and thumbhash to every copy below it while each source on the way is live (A→B→C), so no copy renders
   * its own. Returns the paths copies stopped naming, for a FileDelete (which keeps any path still named).
   * FL-1487: `types` names other generated files to hand over the same way (the converted video).
   */
  async shareGeneratedFiles(assetId: string, types: AssetFileType[] = THUMBNAIL_FILE_TYPES): Promise<string[]> {
    return this.db.transaction().execute(async (trx) => {
      const files = await trx
        .selectFrom('asset_file')
        .select('path')
        .where('assetId', '=', assetId)
        .where('isEdited', '=', false)
        .where('type', 'in', types)
        .execute();
      // the paths gain references: a concurrent FileDelete must not count them unreferenced in between
      for (const path of [...new Set(files.map((file) => file.path))].toSorted()) {
        await lockFilePath(trx, path);
      }
      const { rows } = await sql<{ path: string }>`
        WITH RECURSIVE tree AS (
          -- an origin row outlives a permanently deleted copy: only copies that still exist take files
          SELECT origin."assetId" AS id, 1 AS depth
          FROM public.asset_origin origin
          JOIN asset source ON source.id = origin."sourceAssetId"
          JOIN asset recipient ON recipient.id = origin."assetId"
          WHERE origin."sourceAssetId" = ${assetId}::uuid
            AND source."deletedAt" IS NULL AND source.status = ${AssetStatus.Active}
          UNION ALL
          SELECT origin."assetId", tree.depth + 1
          FROM tree
          JOIN asset parent ON parent.id = tree.id
          JOIN public.asset_origin origin ON origin."sourceAssetId" = parent.id
          JOIN asset recipient ON recipient.id = origin."assetId"
          WHERE parent."deletedAt" IS NULL AND parent.status = ${AssetStatus.Active} AND tree.depth < ${MAX_LINEAGE_DEPTH}
        ),
        source_file AS (
          SELECT type, path, "physicalFileId", "isProgressive", "isTransparent", "renditionIdentity"
          FROM asset_file
          WHERE "assetId" = ${assetId}::uuid AND "isEdited" = false AND type = ANY(${types}::text[])
        ),
        previous AS (
          SELECT DISTINCT copy_file.path
          FROM asset_file copy_file
          JOIN tree ON tree.id = copy_file."assetId"
          JOIN source_file ON source_file.type = copy_file.type AND source_file.path <> copy_file.path
          WHERE copy_file."isEdited" = false
        ),
        linked AS (
          INSERT INTO asset_file ("assetId", type, path, "isEdited", "physicalFileId", "isProgressive",
            "isTransparent", "renditionIdentity")
          SELECT tree.id, source_file.type, source_file.path, false, source_file."physicalFileId",
            source_file."isProgressive", source_file."isTransparent", source_file."renditionIdentity"
          FROM tree CROSS JOIN source_file
          ON CONFLICT ("assetId", type, "isEdited") DO UPDATE SET path = excluded.path,
            "physicalFileId" = excluded."physicalFileId", "isProgressive" = excluded."isProgressive",
            "isTransparent" = excluded."isTransparent", "renditionIdentity" = excluded."renditionIdentity"
          WHERE (asset_file.path, asset_file."physicalFileId", asset_file."isProgressive", asset_file."isTransparent",
              asset_file."renditionIdentity")
            IS DISTINCT FROM (excluded.path, excluded."physicalFileId", excluded."isProgressive",
              excluded."isTransparent", excluded."renditionIdentity")
          RETURNING "assetId", type
        ),
        palette_reset AS (
          DELETE FROM asset_palette
          WHERE "assetId" IN (SELECT DISTINCT "assetId" FROM linked WHERE type = ${AssetFileType.Preview})
            AND status = 'unavailable'
        ),
        thumbhash AS (
          -- a copy its owner edited keeps the thumbhash of its own edited render
          UPDATE asset copy SET thumbhash = source.thumbhash
          FROM asset source
          WHERE source.id = ${assetId}::uuid AND source.thumbhash IS NOT NULL AND NOT copy."isEdited"
            AND copy.id IN (SELECT id FROM tree) AND copy.thumbhash IS DISTINCT FROM source.thumbhash
        )
        SELECT path FROM previous
      `.execute(trx);
      return rows.map(({ path }) => path);
    });
  }
  /** The copy `ownerId` holds of `sourceId`, if any (followed or not). */
  async getCopyId(kind: OriginKind, sourceId: string, ownerId: string): Promise<string | undefined> {
    const { table, key, source, copy } = TABLES[kind];
    const { rows } = await sql<{
      id: string;
    }>`
      SELECT origin.${sql.id(key)} AS id
      FROM ${sql.raw(table)} origin
      JOIN ${sql.raw(copy)} copy ON copy.id = origin.${sql.id(key)}
      WHERE origin.${sql.id(source)} = ${sourceId}::uuid AND origin."ownerId" = ${ownerId}::uuid
      LIMIT 1
    `.execute(this.db);
    return rows[0]?.id;
  }
  /**
   * The copy's owner changed these fields: from now on they are theirs (spec §4.6). Only rows that
   * are copies are touched, so callers can pass any ids the user edited. `ownerId` restricts the change
   * to copies that user owns.
   */
  async markOverridden(
    kind: OriginKind,
    ids: string | string[],
    fields: string[],
    ownerId?: string,
    kysely: Kysely<DB> = this.db,
  ): Promise<void> {
    const list = [...new Set(Array.isArray(ids) ? ids : [ids])];
    if (list.length === 0 || fields.length === 0) {
      return;
    }
    const { table, key } = TABLES[kind];
    await sql`
      UPDATE ${sql.raw(table)} origin
      SET "overriddenFields" = ARRAY(
        SELECT DISTINCT field FROM unnest(origin."overriddenFields" || ${fields}::text[]) AS field ORDER BY field
      )
      WHERE origin.${sql.id(key)} = ANY(${list}::uuid[])
        AND NOT (origin."overriddenFields" @> ${fields}::text[])
        ${ownerId ? sql`AND origin."ownerId" = ${ownerId}::uuid` : sql``}
    `.execute(kysely);
    // FL-994: the same edit makes the field the recipient's own on a copy from a linked household
    await sql`
      UPDATE public.household_origin origin
      SET "overriddenFields" = ARRAY(
        SELECT DISTINCT field FROM unnest(origin."overriddenFields" || ${fields}::text[]) AS field ORDER BY field
      )
      WHERE origin."localId" = ANY(${list}::uuid[]) AND origin.kind = ${kind}
        AND NOT (origin."overriddenFields" @> ${fields}::text[])
        ${ownerId ? sql`AND origin."userId" = ${ownerId}::uuid` : sql``}
    `.execute(kysely);
  }
  /**
   * The owner sent these bytes themselves while their library already held them as a received copy. The copy stands
   * for their own photo from now on, with its Live Photo video, so removing received copies keeps it.
   */
  async markAddedByOwner(ownerId: string, checksums: Buffer[], kysely: Kysely<DB> = this.db): Promise<void> {
    if (checksums.length === 0) {
      return;
    }
    await sql`
      WITH added AS (
        SELECT id, "livePhotoVideoId" FROM asset
        WHERE "ownerId" = ${ownerId}::uuid AND checksum IN (${sql.join(checksums)}) AND "libraryId" IS NULL
      )
      UPDATE public.asset_origin origin
      SET "overriddenFields" = array_append(origin."overriddenFields", ${AssetOriginField.AddedByOwner})
      WHERE origin."assetId" IN (SELECT id FROM added UNION SELECT "livePhotoVideoId" FROM added)
        AND origin."ownerId" = ${ownerId}::uuid AND ${notAddedByOwner}
    `.execute(kysely);
  }
  /**
   * A partnership ended (spec §4.7): every copy `ownerId` received through `partnerSharedById` stops
   * following. The copies stay.
   */
  async stopFollowing(partnerSharedById: string, ownerId: string): Promise<void> {
    for (const table of [...Object.values(TABLES).map(({ table }) => table), 'public.person_origin']) {
      await sql`
        UPDATE ${sql.raw(table)}
        SET following = false
        WHERE "partnerSharedById" = ${partnerSharedById}::uuid AND "ownerId" = ${ownerId}::uuid AND following
      `.execute(this.db);
    }
  }
  /** One live recipient identity per source; allocation, lineage, mapping and undo share this connection. */
  async createPersonCopy(input: PersonCopyInput, undo?: PersonCopyUndo): Promise<PersonCopyResult> {
    return this.db.transaction().execute(async (tx) => {
      const key = createHash('sha1')
        .update('partner-person-copy\0')
        .update(input.ownerId)
        .update(input.sourcePersonGroupId)
        .digest()
        .readBigInt64BE(0);
      await sql`SELECT pg_advisory_xact_lock(${key.toString()}::bigint)`.execute(tx);
      if (undo) {
        const {
          rows: [correction],
        } = await sql<{ undoneAt: Date | null }>`
          SELECT "undoneAt" FROM public.face_correction
          WHERE id = ${undo.correctionId}::uuid AND "ownerId" = ${input.ownerId}::uuid
            AND action = 'partner-merge' FOR UPDATE
        `.execute(tx);
        if (!correction || correction.undoneAt) return { conflict: 'already-undone' };
        const { rows } = await sql`
          SELECT 1 FROM public.partner_person_link link
          JOIN person ON person."ownerId" = link."ownerId" AND person."personGroupId" = link."personGroupId"
          WHERE link."ownerId" = ${input.ownerId}::uuid AND link."sourcePersonGroupId" = ${input.sourcePersonGroupId}::uuid
            AND link."personGroupId" = ${undo.personGroupId}::uuid AND link."correctionId" = ${undo.correctionId}::uuid
        `.execute(tx);
        if (rows.length === 0) return { conflict: 'person-gone' };
      } else {
        const { rows } = await sql<{ personGroupId: string }>`
          SELECT link."personGroupId" FROM public.partner_person_link link
          JOIN person ON person."ownerId" = link."ownerId" AND person."personGroupId" = link."personGroupId"
          WHERE link."ownerId" = ${input.ownerId}::uuid AND link."sourcePersonGroupId" = ${input.sourcePersonGroupId}::uuid
        `.execute(tx);
        if (rows[0]) return { personGroupId: rows[0].personGroupId, created: false };
      }
      const { rows } = await sql<{ personGroupId: string }>`
        SELECT origin."personGroupId" FROM public.person_origin origin
        JOIN person ON person."ownerId" = origin."ownerId" AND person."personGroupId" = origin."personGroupId"
        WHERE origin."ownerId" = ${input.ownerId}::uuid AND origin."sourcePersonGroupId" = ${input.sourcePersonGroupId}::uuid
      `.execute(tx);
      let personGroupId = rows[0]?.personGroupId;
      const created = !personGroupId;
      if (!personGroupId) {
        // A deleted recipient person is no longer a mapping, but its source unique key can remain.
        await sql`
          DELETE FROM public.person_origin origin
          WHERE origin."ownerId" = ${input.ownerId}::uuid AND origin."sourcePersonGroupId" = ${input.sourcePersonGroupId}::uuid
            AND NOT EXISTS (SELECT 1 FROM person WHERE person."ownerId" = origin."ownerId" AND person."personGroupId" = origin."personGroupId")
        `.execute(tx);
        const group = await tx
          .insertInto('person_group')
          .columns(['clusterGroupId'])
          .expression((eb) => eb.selectFrom('user').select('clusterGroupId').where('id', '=', input.ownerId))
          .returning('id')
          .executeTakeFirstOrThrow();
        personGroupId = group.id;
        await tx
          .insertInto('person')
          .values({
            ownerId: input.ownerId,
            personGroupId,
            name: input.name,
            birthDate: input.birthDate,
            isHidden: input.isHidden,
          })
          .execute();
        await this.createPersonOrigin({ ...input, personGroupId }, tx);
      }
      if (undo) {
        await sql`
          UPDATE public.face_correction SET "undoneAt" = clock_timestamp()
          WHERE id = ${undo.correctionId}::uuid AND "ownerId" = ${input.ownerId}::uuid
        `.execute(tx);
        if (undo.faceIds.length > 0) {
          await tx
            .updateTable('asset_face')
            .set({ personGroupId, correctedAt: sql`clock_timestamp()` })
            .where('id', 'in', undo.faceIds)
            .where('personGroupId', '=', undo.personGroupId)
            .where('assetId', 'in', (eb) => eb.selectFrom('asset').select('id').where('ownerId', '=', input.ownerId))
            .execute();
        }
      }
      await sql`
        INSERT INTO public.partner_person_link ("ownerId", "sourcePersonGroupId", "personGroupId", kind, "partnerSharedById", "sharedSpaceId", "sourceOwnerId", "correctionId")
        VALUES (${input.ownerId}::uuid, ${input.sourcePersonGroupId}::uuid, ${personGroupId}::uuid, 'created',
          ${input.partnerSharedById}::uuid, ${input.sharedSpaceId ?? null}::uuid, ${input.sourceOwnerId}::uuid, NULL)
        ON CONFLICT ("ownerId", "sourcePersonGroupId") DO UPDATE
        SET "personGroupId" = excluded."personGroupId", kind = excluded.kind,
          "partnerSharedById" = excluded."partnerSharedById", "sharedSpaceId" = excluded."sharedSpaceId",
          "sourceOwnerId" = excluded."sourceOwnerId", "correctionId" = excluded."correctionId"
      `.execute(tx);
      return { personGroupId, created };
    });
  }
  async createPersonOrigin(input: PersonOriginInput, kysely: Kysely<DB> = this.db): Promise<void> {
    await sql`
      INSERT INTO public.person_origin
        ("ownerId", "personGroupId", "sourceOwnerId", "sourcePersonGroupId", "rootOwnerId", "partnerSharedById", "sharedSpaceId")
      VALUES (${input.ownerId}::uuid, ${input.personGroupId}::uuid, ${input.sourceOwnerId}::uuid,
        ${input.sourcePersonGroupId}::uuid, ${input.rootOwnerId}::uuid, ${input.partnerSharedById}::uuid,
        ${input.sharedSpaceId ?? null}::uuid)
      ON CONFLICT ("ownerId", "personGroupId") DO NOTHING
    `.execute(kysely);
  }
  /** The person `targetOwnerId` holds as a copy of `sourcePersonGroupId`, if any. */
  async getPersonMapping(targetOwnerId: string, sourcePersonGroupId: string): Promise<PersonOriginRow | undefined> {
    const { rows } = await sql<PersonOriginRow>`
      SELECT origin."ownerId", origin."personGroupId", origin."sourceOwnerId", origin."sourcePersonGroupId",
        origin."rootOwnerId", origin."partnerSharedById", origin."sharedSpaceId", origin."overriddenFields", origin.following
      FROM public.person_origin origin
      JOIN person ON person."ownerId" = origin."ownerId" AND person."personGroupId" = origin."personGroupId"
      WHERE origin."ownerId" = ${targetOwnerId}::uuid AND origin."sourcePersonGroupId" = ${sourcePersonGroupId}::uuid
    `.execute(this.db);
    return rows[0];
  }
  /** Every live person copy that still follows the source person. */
  async getPersonFollowers(sourceOwnerId: string, sourcePersonGroupId: string): Promise<PersonOriginRow[]> {
    const { rows } = await sql<PersonOriginRow>`
      SELECT origin."ownerId", origin."personGroupId", origin."sourceOwnerId", origin."sourcePersonGroupId",
        origin."rootOwnerId", origin."partnerSharedById", origin."sharedSpaceId", origin."overriddenFields", origin.following
      FROM public.person_origin origin
      JOIN person ON person."ownerId" = origin."ownerId" AND person."personGroupId" = origin."personGroupId"
      WHERE origin."sourceOwnerId" = ${sourceOwnerId}::uuid
        AND origin."sourcePersonGroupId" = ${sourcePersonGroupId}::uuid AND origin.following
      ORDER BY origin."ownerId"
    `.execute(this.db);
    return rows;
  }
  /**
   * Gives `ownerId`'s copied people the thumbnail file of the person each was copied from, so nobody renders the same
   * face twice. Only when that face is on a photo the recipient holds a copy of (visible, neither trashed nor Locked)
   * and they have no other featured face. Their featured face becomes their own copy of it.
   *
   * Returns every person that now shares the file, with the path each named before. Rows another transaction holds are
   * left out rather than waited for: that one may be waiting for the path locked here.
   */
  async shareSourceThumbnails(
    ownerId: string,
    personGroupIds: string[],
  ): Promise<Array<{ personGroupId: string; path: string; previousPath: string }>> {
    if (personGroupIds.length === 0) {
      return [];
    }
    return this.db.transaction().execute(async (trx) => {
      const find = async () => {
        const { rows } = await sql<{ personGroupId: string; faceId: string; path: string; previousPath: string }>`
          SELECT DISTINCT ON (person."personGroupId") person."personGroupId", face.id AS "faceId",
            source."thumbnailPath" AS path, person."thumbnailPath" AS "previousPath"
          FROM public.person_origin origin
          JOIN person ON person."ownerId" = origin."ownerId" AND person."personGroupId" = origin."personGroupId"
          JOIN person source ON source."ownerId" = origin."sourceOwnerId"
            AND source."personGroupId" = origin."sourcePersonGroupId" AND source."thumbnailPath" <> ''
          JOIN asset_face source_face ON source_face.id = source."faceAssetId" AND source_face."deletedAt" IS NULL
          JOIN public.asset_origin photo ON photo."sourceAssetId" = source_face."assetId"
            AND photo."ownerId" = person."ownerId"
          JOIN asset ON asset.id = photo."assetId" AND asset."deletedAt" IS NULL AND asset.status = ${AssetStatus.Active}
          JOIN asset_face face ON face."assetId" = asset.id AND face."personGroupId" = person."personGroupId"
            AND face."deletedAt" IS NULL AND face."isVisible"
            AND face."boundingBoxX1" = source_face."boundingBoxX1" AND face."boundingBoxY1" = source_face."boundingBoxY1"
            AND face."boundingBoxX2" = source_face."boundingBoxX2" AND face."boundingBoxY2" = source_face."boundingBoxY2"
          WHERE person."ownerId" = ${ownerId}::uuid AND person."personGroupId" = ANY(${personGroupIds}::uuid[])
            AND (person."faceAssetId" IS NULL OR person."faceAssetId" = face.id)
            AND ${isNotLocked()} AND ${archivedAllowedInPeople(sql.ref('person.ownerId'))}
          ORDER BY person."personGroupId", face.id
        `.execute(trx);
        return rows;
      };
      const locked = new Set((await find()).map(({ path }) => path));
      if (locked.size === 0) {
        return [];
      }
      // the paths gain references: a concurrent FileDelete must not count them unreferenced in between
      for (const path of [...locked].toSorted()) {
        await lockFilePath(trx, path);
      }
      const shared: Array<{ personGroupId: string; path: string; previousPath: string }> = [];
      for (const { personGroupId, faceId, path, previousPath } of await find()) {
        // replaced while its lock was awaited: whoever replaced it passes the new one on
        if (!locked.has(path)) {
          continue;
        }
        const { rows } = await sql`
          UPDATE person SET "thumbnailPath" = ${path}, "faceAssetId" = ${faceId}::uuid
          WHERE ("ownerId", "personGroupId") IN (
            SELECT "ownerId", "personGroupId" FROM person
            WHERE "ownerId" = ${ownerId}::uuid AND "personGroupId" = ${personGroupId}::uuid
              AND "thumbnailPath" = ${previousPath} AND "thumbnailPath" <> ${path}
              AND ("faceAssetId" IS NULL OR "faceAssetId" = ${faceId}::uuid)
            FOR UPDATE SKIP LOCKED
          )
          RETURNING "personGroupId"
        `.execute(trx);
        if (rows.length > 0 || previousPath === path) {
          shared.push({ personGroupId, path, previousPath });
        }
      }
      return shared;
    });
  }

  /**
   * Of `ownerId`'s copied people, those whose source is still to hand its thumbnail over: the source has none yet, or
   * its featured face is on a photo (`coverAssetId`) not copied here so far. Whether that photo is coming at all is
   * for the caller to check against what the partnership or space sends.
   */
  async getPeopleAwaitingSourceThumbnail(
    ownerId: string,
    personGroupIds: string[],
  ): Promise<
    Array<{
      personGroupId: string;
      partnerSharedById: string | null;
      sharedSpaceId: string | null;
      coverAssetId: string | null;
    }>
  > {
    if (personGroupIds.length === 0) {
      return [];
    }
    const { rows } = await sql<{
      personGroupId: string;
      partnerSharedById: string | null;
      sharedSpaceId: string | null;
      coverAssetId: string | null;
    }>`
      SELECT origin."personGroupId", origin."partnerSharedById", origin."sharedSpaceId",
        CASE WHEN copied.present THEN NULL ELSE cover.id END AS "coverAssetId"
      FROM public.person_origin origin
      JOIN person source ON source."ownerId" = origin."sourceOwnerId"
        AND source."personGroupId" = origin."sourcePersonGroupId"
      LEFT JOIN asset_face face ON face.id = source."faceAssetId" AND face."deletedAt" IS NULL
      LEFT JOIN asset cover ON cover.id = face."assetId"
      CROSS JOIN LATERAL (SELECT EXISTS (
        SELECT 1 FROM public.asset_origin photo
        WHERE photo."sourceAssetId" = cover.id AND photo."ownerId" = origin."ownerId"
      ) AS present) copied
      WHERE origin."ownerId" = ${ownerId}::uuid AND origin."personGroupId" = ANY(${personGroupIds}::uuid[])
        AND origin.following
        AND CASE
          WHEN cover.id IS NULL OR copied.present THEN source."thumbnailPath" = ''
          ELSE cover."deletedAt" IS NULL AND cover.status = ${AssetStatus.Active}
            AND cover."libraryId" IS NULL AND NOT cover."isExternal" AND NOT cover."isOffline"
            AND ${isNotLocked('cover')} AND (origin."sharedSpaceId" IS NULL OR NOT cover.is_nsfw)
            AND NOT EXISTS (
              SELECT 1 FROM asset own WHERE own."ownerId" = origin."ownerId" AND own.checksum = cover.checksum
            )
        END
    `.execute(this.db);
    return rows;
  }

  /** FL-842: every live person `ownerId` holds as a copy of one of `sourceOwnerId`'s people. */
  async getPersonCopies(ownerId: string, sourceOwnerId: string): Promise<PersonOriginRow[]> {
    const { rows } = await sql<PersonOriginRow>`
      SELECT origin."ownerId", origin."personGroupId", origin."sourceOwnerId", origin."sourcePersonGroupId",
        origin."rootOwnerId", origin."partnerSharedById", origin."sharedSpaceId", origin."overriddenFields", origin.following
      FROM public.person_origin origin
      JOIN person ON person."ownerId" = origin."ownerId" AND person."personGroupId" = origin."personGroupId"
      WHERE origin."ownerId" = ${ownerId}::uuid AND origin."sourceOwnerId" = ${sourceOwnerId}::uuid
      ORDER BY origin."personGroupId"
    `.execute(this.db);
    return rows;
  }
  /** Owner edits and propagation share the live person's origin lock and writer transaction. */
  async withPersonOrigin<T>(
    ownerId: string,
    personGroupId: string,
    write: (origin: PersonOriginRow | undefined) => Promise<T>,
  ): Promise<T> {
    return this.db.transaction().execute(async (tx) => {
      const { rows } = await sql<PersonOriginRow>`
        SELECT origin.* FROM public.person_origin origin
        JOIN person ON person."ownerId" = origin."ownerId" AND person."personGroupId" = origin."personGroupId"
        WHERE origin."ownerId" = ${ownerId}::uuid AND origin."personGroupId" = ${personGroupId}::uuid
        FOR UPDATE OF origin
      `.execute(tx);
      return publicationTransaction.run(tx, () => write(rows[0]));
    });
  }
  async markPersonOverridden(ownerId: string, personGroupIds: string[], fields: string[]): Promise<void> {
    if (personGroupIds.length === 0 || fields.length === 0) {
      return;
    }
    await sql`
      UPDATE public.person_origin origin
      SET "overriddenFields" = ARRAY(
        SELECT DISTINCT field FROM unnest(origin."overriddenFields" || ${fields}::text[]) AS field ORDER BY field
      )
      WHERE origin."ownerId" = ${ownerId}::uuid AND origin."personGroupId" = ANY(${personGroupIds}::uuid[])
        AND NOT (origin."overriddenFields" @> ${fields}::text[])
    `.execute(this.db);
    // FL-994: a person received from a linked household follows the same rule
    await sql`
      UPDATE public.household_origin origin
      SET "overriddenFields" = ARRAY(
        SELECT DISTINCT field FROM unnest(origin."overriddenFields" || ${fields}::text[]) AS field ORDER BY field
      )
      WHERE origin."userId" = ${ownerId}::uuid AND origin.kind = 'person'
        AND origin."localId" = ANY(${personGroupIds}::uuid[])
        AND NOT (origin."overriddenFields" @> ${fields}::text[])
    `.execute(this.db);
  }
  /** FL-2506: whether this copy was never compared with the other photos of its own library. */
  async needsDuplicateCheck(copyId: string): Promise<boolean> {
    const status = await this.db
      .selectFrom('asset_job_status')
      .select('duplicatesDetectedAt')
      .where('assetId', '=', copyId)
      .executeTakeFirst();
    return !status?.duplicatesDetectedAt;
  }

  /**
   * The one-copy rule (spec §4.3): whether `ownerId`'s library already holds this content, live or in
   * their trash.
   */
  async libraryHasChecksum(ownerId: string, checksum: Buffer): Promise<boolean> {
    const { rows } = await sql<{
      present: boolean;
    }>`
      SELECT EXISTS (
        SELECT 1 FROM asset WHERE "ownerId" = ${ownerId}::uuid AND checksum = ${checksum}
      ) AS present
    `.execute(this.db);
    return rows[0]?.present ?? false;
  }
  /**
   * Of these source items, those whose content (or motion part) `ownerId`'s library holds only until a queued
   * permanent deletion has run: until then the one-copy rule keeps a new copy out.
   */
  async getSourceIdsAwaitingDeletion(sourceAssetIds: string[], ownerId: string): Promise<string[]> {
    if (sourceAssetIds.length === 0) {
      return [];
    }
    const { rows } = await sql<{ id: string }>`
      SELECT DISTINCT source.id
      FROM asset source
      LEFT JOIN asset motion ON motion.id = source."livePhotoVideoId"
      JOIN asset removed ON removed."ownerId" = ${ownerId}::uuid
        AND removed.checksum = ANY(ARRAY[source.checksum, motion.checksum])
        AND removed.status = ${AssetStatus.Deleted}
      WHERE source.id = ANY(${sourceAssetIds}::uuid[])
        -- a copy they deleted themselves is never made again
        AND NOT EXISTS (
          SELECT 1 FROM public.asset_origin origin
          LEFT JOIN asset copy ON copy.id = origin."assetId" AND copy.status <> ${AssetStatus.Deleted}
          WHERE origin."sourceAssetId" = source.id AND origin."ownerId" = ${ownerId}::uuid AND copy.id IS NULL
        )
      ORDER BY source.id
    `.execute(this.db);
    return rows.map(({ id }) => id);
  }
  /**
   * Whether `ownerId`'s library ever received a copy of `sourceAssetId`, even one its owner has since
   * permanently deleted: the origin row has no foreign key to the copy and outlives it.
   * A copy a library once had is never made again (a re-read of the source's
   * metadata, a retried job or a re-run backfill must not undo the recipient's delete).
   */
  async hasEverCopied(sourceAssetId: string, ownerId: string, kysely: Kysely<DB> = this.db): Promise<boolean> {
    const { rows } = await sql<{
      present: boolean;
    }>`
      SELECT EXISTS (
        SELECT 1 FROM public.asset_origin
        WHERE "sourceAssetId" = ${sourceAssetId}::uuid AND "ownerId" = ${ownerId}::uuid
      ) AS present
    `.execute(kysely);
    return rows[0]?.present ?? false;
  }
  /**
   * Create `ownerId`'s copy of one asset (spec §4.3): a new asset row of theirs linked to the source's
   * original and generated files, with the source's exif, smart-search embedding, OCR and job status
   * (so no machine learning runs again), and its `asset_origin` row. All in one transaction that holds
   * the file paths' locks (so a concurrent FileDelete cannot count a path unreferenced in between) and
   * a per-library content lock, re-checking the one-copy rule under it.
   *
   * Favorites and trash stay the recipient's own. Photo edits are snapshots; stacks and duplicate
   * groups use recipient-owned records. Live Photo pairing is completed by the copy engine.
   *
   * Returns the copy's id, or undefined when the library already holds the content (or once received a
   * copy of this source), or the partnership it is made for has ended.
   */
  /**
   * FL-837: the source's faces on a standalone copy, belonging to nobody yet (no names cross over); returns the new
   * face ids, for recognition to place among the copy owner's own people.
   */
  async copyFacesUnassigned(sourceAssetId: string, copyId: string): Promise<string[]> {
    const { rows } = await sql<{ id: string }>`
      WITH source AS (
        SELECT f.*, gen_random_uuid() AS "newId" FROM public.asset_face f
        WHERE f."assetId" = ${sourceAssetId}::uuid AND f."deletedAt" IS NULL AND f."isVisible" IS TRUE
      ), faces AS (
        INSERT INTO public.asset_face (id, "assetId", "personGroupId", "imageWidth", "imageHeight",
          "boundingBoxX1", "boundingBoxY1", "boundingBoxX2", "boundingBoxY2", "sourceType")
        SELECT "newId", ${copyId}::uuid, NULL, "imageWidth", "imageHeight",
          "boundingBoxX1", "boundingBoxY1", "boundingBoxX2", "boundingBoxY2", "sourceType" FROM source
        RETURNING id
      ), embeddings AS (
        INSERT INTO public.face_search ("faceId", embedding)
        SELECT source."newId", search.embedding FROM source
        JOIN public.face_search search ON search."faceId" = source.id
        WHERE source."newId" IN (SELECT id FROM faces)
      )
      SELECT id FROM faces
    `.execute(this.db);
    return rows.map(({ id }) => id);
  }

  async insertAssetCopy(input: AssetCopyInput): Promise<string | undefined> {
    return this.db.transaction().execute(async (trx) => {
      await lockIncomingTags(trx, input.ownerId);
      if (input.partnerSharedById && !(await lockPartnership(trx, input.partnerSharedById, input.ownerId))) {
        return;
      }
      if (input.sharedSpaceId && !(await lockSpaceSync(trx, input.sharedSpaceId, input.ownerId))) {
        return;
      }
      if (!input.standalone && !input.partnerSharedById && !input.sharedSpaceId) {
        return;
      }
      const source = await trx
        .selectFrom('asset')
        .selectAll()
        .where('id', '=', input.sourceAssetId)
        .where('deletedAt', 'is', null)
        .where(libraryScopePredicate(LibraryScope.Personal))
        .where('status', '=', AssetStatus.Active)
        .where('libraryId', 'is', null)
        .where('isExternal', '=', false)
        .where('isOffline', '=', false)
        .forShare()
        .executeTakeFirst();
      if (!source) {
        return;
      }
      const files = await trx
        .selectFrom('asset_file')
        .selectAll()
        .where('assetId', '=', source.id)
        .$if(source.type !== AssetType.Image, (qb) => qb.where('isEdited', '=', false))
        .where('type', 'in', GENERATED_FILE_TYPES)
        .execute();
      // Lock version rows and their paths too: a source prune cannot release a snapshot's files mid-copy.
      const revisions =
        source.type === AssetType.Image
          ? (
              await sql<{
                id: string;
                masterPath: string | null;
                previewPath: string | null;
                thumbnailPath: string | null;
              }>`
            SELECT id, "masterPath", "previewPath", "thumbnailPath"
            FROM public.asset_develop_revision revision WHERE "assetId" = ${source.id}::uuid
              -- FL-2099: a generative try its owner has not saved stays theirs
              AND NOT EXISTS (SELECT 1 FROM public.asset_generative_edit try
                WHERE try."revisionId" = revision.id AND try."unsavedAt" IS NOT NULL)
            FOR SHARE
          `.execute(trx)
            ).rows
          : [];
      const artifacts =
        source.type === AssetType.Image
          ? (
              await sql<{ id: string; path: string }>`
            SELECT id, path FROM public.asset_develop_artifact artifact
            WHERE "assetId" = ${source.id}::uuid FOR SHARE
          `.execute(trx)
            ).rows
          : [];
      const paths = [
        input.original.path,
        ...files.map((file) => file.path),
        ...revisions.flatMap((revision) => [revision.masterPath, revision.previewPath, revision.thumbnailPath]),
        ...artifacts.map((artifact) => artifact.path),
      ].filter((path): path is string => !!path);
      for (const path of [...new Set(paths)].toSorted()) {
        await lockFilePath(trx, path);
      }
      const physical = await trx
        .selectFrom('physical_file')
        .select('id')
        .where('id', '=', input.original.id)
        .where('path', '=', input.original.path)
        .executeTakeFirst();
      if (!physical) {
        throw new ConflictException('Partner copy source file changed');
      }
      await lockLibraryContent(trx, input.ownerId, source.checksum);
      const existing = await trx
        .selectFrom('asset')
        .select('id')
        .where('ownerId', '=', input.ownerId)
        .where('checksum', '=', source.checksum)
        .executeTakeFirst();
      if (existing || (!input.standalone && (await this.hasEverCopied(source.id, input.ownerId, trx)))) {
        return;
      }
      const {
        id: _id,
        createdAt: _createdAt,
        updatedAt: _updatedAt,
        updateId: _updateId,
        ...columns
      } = source as typeof source & {
        createId?: string;
      };
      delete (
        columns as {
          createId?: string;
        }
      ).createId;
      const copy = await trx
        .insertInto('asset')
        .values({
          ...columns,
          ownerId: input.ownerId,
          libraryScope: LibraryScope.Personal,
          originalPath: input.original.path,
          libraryPath: null,
          physicalOriginalFileId: input.original.id,
          libraryId: null,
          isExternal: false,
          isOffline: false,
          isFavorite: false,
          isEdited: false,
          deletedAt: null,
          stackId: null,
          duplicateId: null,
          livePhotoVideoId: null,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      // FL-921: the copy is an original of the recipient's own ledger, not the partner's a second time
      await recordLedgerAdded(
        trx,
        [copy.id],
        input.standalone || input.sharedSpaceId ? 'shared-copy' : 'partner-copy',
        input.standalone || input.sharedSpaceId ? input.ownerId : null,
      );
      // FL-417: the copy shows a path in its owner's own folder, never the partner's
      const recipient = await trx
        .selectFrom('user')
        .select(['id', 'storageLabel'])
        .where('id', '=', input.ownerId)
        .executeTakeFirstOrThrow();
      if (!isInOwnerFolder(input.original.path, recipient)) {
        await trx
          .updateTable('asset')
          .set({
            libraryPath: ownLibraryPath(
              {
                id: copy.id,
                originalPath: input.original.path,
                originalFileName: source.originalFileName,
                localDateTime: source.localDateTime as unknown as Date,
              },
              recipient,
            ),
          })
          .where('id', '=', copy.id)
          .execute();
      }
      if (input.lockReason) {
        // a brand-new row with no stack or Live Photo pairing yet: the lock record alone locks it
        await trx
          .insertInto('asset_lock')
          .values({ assetId: copy.id, reason: input.lockReason, lockedBy: null })
          .execute();
      }
      const exif = await trx.selectFrom('asset_exif').selectAll().where('assetId', '=', source.id).executeTakeFirst();
      if (exif) {
        const { updatedAt: _exifUpdatedAt, updateId: _exifUpdateId, ...exifColumns } = exif;
        await trx
          .insertInto('asset_exif')
          .values({ ...exifColumns, assetId: copy.id })
          .execute();
      }
      if (files.length > 0) {
        await trx
          .insertInto('asset_file')
          .values(
            files.map((file) => ({
              assetId: copy.id,
              type: file.type,
              path: file.path,
              isEdited: file.isEdited,
              physicalFileId: file.physicalFileId,
              isProgressive: file.isProgressive,
              isTransparent: file.isTransparent,
            })),
          )
          .execute();
      }
      if (source.type === AssetType.Image) {
        await sql`INSERT INTO asset_edit ("assetId", action, parameters, sequence)
          SELECT ${copy.id}::uuid, action, parameters, sequence FROM asset_edit
          WHERE "assetId" = ${source.id}::uuid`.execute(trx);
        await sql`INSERT INTO public.asset_develop_revision
          SELECT (jsonb_populate_record(NULL::public.asset_develop_revision,
            to_jsonb(snapshot) || jsonb_build_object('id', gen_random_uuid(),
              'assetId', ${copy.id}::uuid, 'ownerId', ${input.ownerId}::uuid, 'exportId', NULL,
              'cancelRequested', false, 'attempts', 0, 'error', NULL,
              'isCurrent', snapshot.id IS NOT DISTINCT FROM ${savedDevelopId(sql`${source.id}::uuid`)},
              'status', CASE WHEN snapshot.status = 'rendered' THEN 'rendered' ELSE 'saved' END,
              'progress', CASE WHEN snapshot.status = 'rendered' THEN 100 ELSE 0 END))).*
          FROM public.asset_develop_revision snapshot
          WHERE snapshot.id = ANY(${revisions.map(({ id }) => id)}::uuid[])`.execute(trx);
        await sql`INSERT INTO public.asset_develop_artifact
          SELECT (jsonb_populate_record(NULL::public.asset_develop_artifact,
            to_jsonb(snapshot) || jsonb_build_object('assetId', ${copy.id}::uuid,
              'ownerId', ${input.ownerId}::uuid))).*
          FROM public.asset_develop_artifact snapshot
          WHERE snapshot."assetId" = ${source.id}::uuid AND snapshot.id = ANY(${artifacts.map(({ id }) => id)}::text[])`.execute(
          trx,
        );
      }
      await sql`
        INSERT INTO smart_search ("assetId", embedding, "producerModelKey")
        SELECT ${copy.id}::uuid, embedding, "producerModelKey" FROM smart_search WHERE "assetId" = ${source.id}::uuid
      `.execute(trx);
      const ocr = await trx.selectFrom('asset_ocr').selectAll().where('assetId', '=', source.id).execute();
      if (ocr.length > 0) {
        await trx
          .insertInto('asset_ocr')
          .values(
            ocr.map(({ id: _ocrId, updatedAt: _ocrUpdatedAt, updateId: _ocrUpdateId, ...row }) => ({
              ...row,
              assetId: copy.id,
            })),
          )
          .execute();
      }
      await sql`
        INSERT INTO ocr_search ("assetId", text)
        SELECT ${copy.id}::uuid, text FROM ocr_search WHERE "assetId" = ${source.id}::uuid
      `.execute(trx);
      // the source's description, tags verdicts and description search too, so the copy is never described again
      await sql`
        INSERT INTO asset_metadata ("assetId", key, value)
        SELECT ${copy.id}::uuid, key, value FROM asset_metadata
        WHERE "assetId" = ${source.id}::uuid AND key = ${AssetMetadataKey.MlEnrichment}
        ON CONFLICT DO NOTHING
      `.execute(trx);
      await sql`
        INSERT INTO asset_video_fingerprint ("assetId", "durationMs", hashes)
        SELECT ${copy.id}::uuid, "durationMs", hashes FROM asset_video_fingerprint WHERE "assetId" = ${source.id}::uuid
        ON CONFLICT DO NOTHING
      `.execute(trx);
      await sql`
        INSERT INTO smart_search_description ("assetId", embedding, "producerModelKey")
        SELECT ${copy.id}::uuid, embedding, "producerModelKey" FROM smart_search_description
        WHERE "assetId" = ${source.id}::uuid
        ON CONFLICT DO NOTHING
      `.execute(trx);
      const jobStatus = await trx
        .selectFrom('asset_job_status')
        .selectAll()
        .where('assetId', '=', source.id)
        .executeTakeFirst();
      await trx
        .insertInto('asset_job_status')
        // FL-2506: the source was compared with its own library only, so the copy has yet to be compared with this one
        .values({ ...jobStatus, assetId: copy.id, duplicatesDetectedAt: null })
        .onConflict((oc) => oc.column('assetId').doNothing())
        .execute();
      // the stored checksum evidence names the same file, so the copy carries it too
      await sql`
        INSERT INTO public.asset_checksum
        SELECT (jsonb_populate_record(NULL::public.asset_checksum,
          to_jsonb(checksum) || jsonb_build_object('assetId', ${copy.id}::uuid))).*
        FROM public.asset_checksum checksum
        WHERE checksum."assetId" = ${source.id}::uuid
        ON CONFLICT DO NOTHING
      `.execute(trx);
      if (input.partnerSharedById || input.sharedSpaceId) {
        await this.createAssetOrigin(
          {
            id: copy.id,
            sourceId: source.id,
            ownerId: input.ownerId,
            rootOwnerId: input.rootOwnerId,
            partnerSharedById: input.partnerSharedById,
            sharedSpaceId: input.sharedSpaceId ?? null,
          },
          trx,
        );
        await this.copyGroups(trx, source.id, copy.id, input.ownerId);
      }
      // spec §4.3: every library is charged the full size; copying never fails on quota
      await sql`
        UPDATE "user"
        SET "quotaUsageInBytes" = "quotaUsageInBytes" + coalesce(${exif?.fileSizeInByte ?? null}::bigint, 0)
          + (SELECT coalesce(sum(bytes), 0) FROM public.asset_develop_artifact WHERE "assetId" = ${copy.id}::uuid)
        WHERE id = ${input.ownerId}::uuid
      `.execute(trx);
      return copy.id;
    });
  }
  /** Only new copies join groups. Replays never regroup media the recipient already changed. */
  private async copyGroups(trx: Transaction<DB>, sourceId: string, copyId: string, ownerId: string) {
    // ponytail: serial group admission per library; use per-source group locks if contention matters.
    await lockLibraryContent(trx, ownerId, Buffer.from('partner-groups'));
    const source = await trx
      .selectFrom('asset')
      .select(['stackId', 'duplicateId'])
      .where('id', '=', sourceId)
      .executeTakeFirstOrThrow();
    if (source.stackId) {
      // The primary must arrive before a stack exists; its earlier copied members join then.
      const { rows } = await sql<{ id: string; stackId: string | null; isPrimary: boolean }>`
        SELECT copy.id, copy."stackId", source.id = stack."primaryAssetId" AS "isPrimary"
        FROM asset source JOIN stack ON stack.id = source."stackId"
        JOIN asset copy ON copy.checksum = source.checksum AND copy."ownerId" = ${ownerId}::uuid
        JOIN public.asset_origin origin ON origin."assetId" = copy.id AND origin.following
        WHERE source."stackId" = ${source.stackId}::uuid AND copy."deletedAt" IS NULL
      `.execute(trx);
      const primary = rows.find((row) => row.isPrimary);
      const existing = rows.find((row) => row.stackId)?.stackId;
      if (existing) {
        await trx.updateTable('asset').set({ stackId: existing }).where('id', '=', copyId).execute();
        await onStacksJoined(trx, [existing]);
      } else if (primary) {
        const stack = await trx
          .insertInto('stack')
          .values({ ownerId, primaryAssetId: primary.id })
          .returning('id')
          .executeTakeFirstOrThrow();
        await trx
          .updateTable('asset')
          .set({ stackId: stack.id })
          .where(
            'id',
            'in',
            rows.map((row) => row.id),
          )
          .where('stackId', 'is', null)
          .execute();
        await onStacksJoined(trx, [stack.id]);
      }
    }
    if (source.duplicateId) {
      const { rows } = await sql<{ duplicateId: string }>`SELECT copy."duplicateId"
        FROM asset source JOIN asset copy ON copy.checksum = source.checksum AND copy."ownerId" = ${ownerId}::uuid
        JOIN public.asset_origin origin ON origin."assetId" = copy.id AND origin.following
        WHERE source."duplicateId" = ${source.duplicateId}::uuid AND copy."duplicateId" IS NOT NULL
        ORDER BY copy.id LIMIT 1`.execute(trx);
      await sql`UPDATE asset SET "duplicateId" = coalesce(${rows[0]?.duplicateId ?? null}::uuid, gen_random_uuid())
        WHERE id = ${copyId}::uuid`.execute(trx);
    }
  }

  /**
   * One page of `ownerId`'s assets after `cursor`, in id order, for the backfill: with `sharedWithId`, only the
   * ones that partnership's scope sends (FL-774).
   */
  async getOwnerAssetIdsAfter(
    ownerId: string,
    cursor: string | null,
    limit: number,
    sharedWithId?: string,
  ): Promise<string[]> {
    const { rows } = await sql<{
      id: string;
    }>`
      SELECT a.id FROM asset a
      WHERE a."ownerId" = ${ownerId}::uuid AND a."deletedAt" IS NULL AND ${libraryScopePredicate(LibraryScope.Personal, 'a')}
        ${sharedWithId ? sql`AND ${partnerScopePredicate(ownerId, sharedWithId)}` : sql``}
        ${cursor ? sql`AND a.id > ${cursor}::uuid` : sql``}
      ORDER BY a.id
      LIMIT ${limit}
    `.execute(this.db);
    return rows.map(({ id }) => id);
  }
  /** How many of `ownerId`'s assets the backfill walks; with `sharedWithId`, only that scope's (FL-774). */
  async countOwnerAssets(ownerId: string, sharedWithId?: string): Promise<number> {
    const { rows } = await sql<{
      count: number;
    }>`
      SELECT count(*)::int AS count FROM asset a
      WHERE a."ownerId" = ${ownerId}::uuid AND a."deletedAt" IS NULL AND ${libraryScopePredicate(LibraryScope.Personal, 'a')}
        ${sharedWithId ? sql`AND ${partnerScopePredicate(ownerId, sharedWithId)}` : sql``}
    `.execute(this.db);
    return rows[0]?.count ?? 0;
  }
  /**
   * FL-2317: how many of `sharedById`'s items this partnership sends now, counted as the receiver's copies are
   * (`countReceivedCopies`): Locked items included, a Live Photo once (its Hidden motion part is not counted). Read
   * from the sharer's own library only, so the sharer's "items copied" agrees with the partner's without reading it.
   */
  async countSharedItems(sharedById: string, sharedWithId: string): Promise<number> {
    const { rows } = await sql<{ count: number }>`
      SELECT count(*)::int AS count FROM asset a
      WHERE a."ownerId" = ${sharedById}::uuid AND a."deletedAt" IS NULL AND ${libraryScopePredicate(LibraryScope.Personal, 'a')}
        AND a.visibility <> ${AssetVisibility.Hidden}
        AND ${partnerScopePredicate(sharedById, sharedWithId)}
    `.execute(this.db);
    return rows[0]?.count ?? 0;
  }
  /**
   * FL-784: how many live items in `ownerId`'s own library are copies received from each partner, by the
   * partner who shares. A Live Photo counts once: its Hidden motion part has an origin row of its own. One query for all of `sharedByIds`, on asset_origin_partner_idx; only `ownerId`'s own
   * copies are counted, and nothing about a partner's library is read.
   */
  async countReceivedCopies(ownerId: string, sharedByIds: string[]): Promise<Map<string, number>> {
    const { rows } = await sql<{ sharedById: string; count: number }>`
      SELECT origin."partnerSharedById" AS "sharedById", count(*)::int AS count
      FROM public.asset_origin origin
      JOIN asset copy ON copy.id = origin."assetId"
      WHERE origin."partnerSharedById" = ANY(${sharedByIds}::uuid[]) AND origin."ownerId" = ${ownerId}::uuid
        AND copy."ownerId" = ${ownerId}::uuid AND copy."deletedAt" IS NULL
        AND copy.visibility <> ${AssetVisibility.Hidden}
      GROUP BY origin."partnerSharedById"
    `.execute(this.db);
    return new Map(rows.map(({ sharedById, count }) => [sharedById, count]));
  }
  /** FL-774: whether `sharedById`'s scope for `sharedWithId` sends this asset (always, when they share Everything). */
  async isInPartnerScope(assetId: string, sharedById: string, sharedWithId: string): Promise<boolean> {
    const { rows } = await sql<{ inScope: boolean }>`
      SELECT ${partnerScopePredicate(sharedById, sharedWithId)} AS "inScope" FROM asset a WHERE a.id = ${assetId}::uuid
    `.execute(this.db);
    return rows[0]?.inScope ?? false;
  }
  /**
   * FL-774 / FL-2508: partnerships (both Everything and scoped) that should receive these Library assets and do not
   * already have a copy (or a prior deleted-copy tombstone). An edit or a move from Boards into the Library can make
   * an item eligible; filtering out existing origins and live checksums avoids queuing duplicate copy jobs.
   */
  async getScopedRecipients(
    assetIds: string[],
  ): Promise<Array<{ assetId: string; sharedById: string; sharedWithId: string }>> {
    if (assetIds.length === 0) {
      return [];
    }
    const { rows } = await sql<{ assetId: string; sharedById: string; sharedWithId: string }>`
      SELECT a.id AS "assetId", p."sharedById", p."sharedWithId"
      FROM asset a
      JOIN public.partner p ON p."sharedById" = a."ownerId" AND p."sharedWithId" <> a."ownerId"
      LEFT JOIN ${activeScopes} s ON s."sharedById" = p."sharedById" AND s."sharedWithId" = p."sharedWithId"
      WHERE a.id = ANY(${assetIds}::uuid[])
        AND a."deletedAt" IS NULL
        AND a.status = ${AssetStatus.Active}
        AND a."libraryId" IS NULL AND a."isExternal" = false AND a."isOffline" = false
        AND a.visibility <> ${AssetVisibility.Hidden}
        AND ${libraryScopePredicate(LibraryScope.Personal, 'a')}
        AND (s."sharedWithId" IS NULL OR ${inScope})
        AND NOT EXISTS (
          SELECT 1 FROM public.asset_origin o
          WHERE o."sourceAssetId" = a.id AND o."ownerId" = p."sharedWithId"
        )
        AND NOT EXISTS (
          SELECT 1 FROM public.asset_origin self_origin
          WHERE self_origin."assetId" = a.id AND self_origin."rootOwnerId" = p."sharedWithId"
        )
        AND NOT EXISTS (
          SELECT 1 FROM asset existing
          WHERE existing."ownerId" = p."sharedWithId" AND existing.checksum = a.checksum
            AND existing.status <> ${AssetStatus.Deleted}
        )
    `.execute(this.db);
    return rows;
  }

  /**
   * FL-2516: live following partner copies (including transitive copies and paired Live Photo motion videos) of
   * source assets that are now Boards-only (`LibraryScope.Design`). Copies the recipient also added themselves
   * (`AddedByOwner`) or whose partnership stopped following are kept.
   */
  async getLivePartnerCopiesForBoardsSources(
    sourceAssetIds: string[],
  ): Promise<Array<{ id: string; ownerId: string; partnerSharedById: string }>> {
    if (sourceAssetIds.length === 0) {
      return [];
    }
    const { rows } = await sql<{ id: string; ownerId: string; partnerSharedById: string }>`
      WITH RECURSIVE
        boards_sources (id) AS (
          SELECT a.id
          FROM asset a
          WHERE a.id = ANY(${sourceAssetIds}::uuid[])
            AND a."libraryScope" = ${LibraryScope.Design}
        ),
        copies (id, "ownerId", "partnerSharedById", "livePhotoVideoId") AS (
          SELECT copy.id, origin."ownerId", origin."partnerSharedById", copy."livePhotoVideoId"
          FROM boards_sources bs
          JOIN public.asset_origin origin
            ON origin."sourceAssetId" = bs.id
            AND origin.following = true
            AND origin."partnerSharedById" IS NOT NULL
            AND ${notAddedByOwner}
          JOIN asset copy
            ON copy.id = origin."assetId"
            AND copy.status <> ${AssetStatus.Deleted}
          UNION
          SELECT copy.id, origin."ownerId", origin."partnerSharedById", copy."livePhotoVideoId"
          FROM copies parent
          JOIN public.asset_origin origin
            ON origin."sourceAssetId" = parent.id
            AND origin.following = true
            AND origin."partnerSharedById" IS NOT NULL
            AND ${notAddedByOwner}
          JOIN asset copy
            ON copy.id = origin."assetId"
            AND copy.status <> ${AssetStatus.Deleted}
        ),
        with_motion (id, "ownerId", "partnerSharedById") AS (
          SELECT id, "ownerId", "partnerSharedById" FROM copies
          UNION
          SELECT motion.id, origin."ownerId", origin."partnerSharedById"
          FROM copies c
          JOIN asset motion ON motion.id = c."livePhotoVideoId" AND motion.status <> ${AssetStatus.Deleted}
          JOIN public.asset_origin origin
            ON origin."assetId" = motion.id
            AND origin.following = true
            AND origin."partnerSharedById" IS NOT NULL
            AND ${notAddedByOwner}
        )
      SELECT DISTINCT id, "ownerId", "partnerSharedById"
      FROM with_motion
    `.execute(this.db);
    return rows;
  }
  /** An album as the copy engine needs it, with its owner (spec §4.4). A Locked cover is its owner's alone (FL-2210). */
  async getAlbumForCopy(albumId: string): Promise<AlbumForCopy | undefined> {
    const { rows } = await sql<AlbumForCopy>`
      SELECT album.id, owner."userId" AS "ownerId", album."albumName", album.description, album."order",
        album.kind, album.icon, album.color, album."deletedAt",
        CASE WHEN NOT ${lockedAssetIdExists(sql.ref('album.albumThumbnailAssetId'))} THEN album."albumThumbnailAssetId" END
          AS "albumThumbnailAssetId"
      FROM album
      JOIN album_user owner ON owner."albumId" = album.id AND owner.role = 'owner'
      WHERE album.id = ${albumId}::uuid AND ${libraryScopePredicate(LibraryScope.Personal, 'album')}
    `.execute(this.db);
    return rows[0];
  }
  /** The albums and collections `ownerId` owns, for the backfill. Shared spaces are not copied. */
  async getOwnedAlbumIds(ownerId: string): Promise<string[]> {
    const { rows } = await sql<{
      id: string;
    }>`
      SELECT album.id
      FROM album
      JOIN album_user owner ON owner."albumId" = album.id AND owner.role = 'owner'
      WHERE owner."userId" = ${ownerId}::uuid AND album."deletedAt" IS NULL AND album.kind <> ${AlbumKind.Space}
        AND ${libraryScopePredicate(LibraryScope.Personal, 'album')}
      ORDER BY album.id
    `.execute(this.db);
    return rows.map(({ id }) => id);
  }
  /** Whether `userId` already sees this album (any membership, owners included). */
  async isAlbumMember(albumId: string, userId: string): Promise<boolean> {
    const { rows } = await sql<{
      present: boolean;
    }>`
      SELECT EXISTS (
        SELECT 1 FROM album_user WHERE "albumId" = ${albumId}::uuid AND "userId" = ${userId}::uuid
      ) AS present
    `.execute(this.db);
    return rows[0]?.present ?? false;
  }
  /**
   * `ownerId`'s copies of the items in `sourceAlbumId`. An item counts as copied when the library holds a
   * copy of it or of anything it was itself copied from: with A→B, A→C and B→C, C's copy of A's photo is
   * the one that belongs in C's copy of B's album (the one-copy rule never gave C a copy of B's copy).
   */
  async getAlbumAssetCopyIds(sourceAlbumId: string, ownerId: string): Promise<string[]> {
    const { rows } = await sql<{
      id: string;
    }>`
      WITH RECURSIVE lineage(id, depth) AS (
        SELECT album_asset."assetId", 0 FROM album_asset WHERE album_asset."albumId" = ${sourceAlbumId}::uuid
        UNION
        SELECT up."sourceAssetId", lineage.depth + 1
        FROM lineage
        JOIN public.asset_origin up ON up."assetId" = lineage.id
        WHERE up."sourceAssetId" IS NOT NULL AND lineage.depth < ${MAX_LINEAGE_DEPTH}
      )
      SELECT DISTINCT origin."assetId" AS id
      FROM lineage
      JOIN public.asset_origin origin ON origin."sourceAssetId" = lineage.id
        AND origin."ownerId" = ${ownerId}::uuid
      JOIN asset copy ON copy.id = origin."assetId" AND copy."deletedAt" IS NULL
    `.execute(this.db);
    return rows.map(({ id }) => id);
  }
  /**
   * `ownerId`'s copies of this album or of any album it descends from or that descends from the same original
   * (the root album), however many partners pass it on. A copy they deleted is listed with `live` false: its
   * origin row outlives it.
   */
  private async getAlbumCopiesOfRoot(
    albumId: string,
    ownerId: string,
    kysely: Kysely<DB>,
  ): Promise<{ id: string; live: boolean }[]> {
    const { rows } = await sql<{ id: string; live: boolean }>`
      WITH RECURSIVE source_lineage(id, depth) AS (
        SELECT ${albumId}::uuid, 0
        UNION
        SELECT up."sourceAlbumId", source_lineage.depth + 1
        FROM source_lineage
        JOIN public.album_origin up ON up."albumId" = source_lineage.id
        WHERE up."sourceAlbumId" IS NOT NULL AND source_lineage.depth < ${MAX_LINEAGE_DEPTH}
      ),
      root AS (SELECT id FROM source_lineage ORDER BY depth DESC LIMIT 1),
      copy_lineage("copyId", id, depth) AS (
        SELECT origin."albumId", origin."sourceAlbumId", 1
        FROM public.album_origin origin
        WHERE origin."ownerId" = ${ownerId}::uuid AND origin."sourceAlbumId" IS NOT NULL
        UNION
        SELECT copy_lineage."copyId", up."sourceAlbumId", copy_lineage.depth + 1
        FROM copy_lineage
        JOIN public.album_origin up ON up."albumId" = copy_lineage.id
        WHERE up."sourceAlbumId" IS NOT NULL AND copy_lineage.depth < ${MAX_LINEAGE_DEPTH}
      )
      SELECT DISTINCT copy_lineage."copyId" AS id,
        EXISTS (SELECT 1 FROM album WHERE album.id = copy_lineage."copyId" AND album."deletedAt" IS NULL) AS live
      FROM copy_lineage WHERE copy_lineage.id IN (SELECT id FROM root)
    `.execute(kysely);
    return rows;
  }
  /**
   * Whether `ownerId` was ever given a copy of this album: one copy per library per root album (A→B, A→C, B→C must
   * not give C two), and a copy they deleted is never made again (FL-2203).
   */
  async hasAlbumCopyOfRoot(albumId: string, ownerId: string, kysely: Kysely<DB> = this.db): Promise<boolean> {
    const copies = await this.getAlbumCopiesOfRoot(albumId, ownerId, kysely);
    return copies.length > 0;
  }
  /**
   * FL-2203: where `ownerId`'s copy of `sourceAlbumId` belongs: in their copy of the nearest album or collection
   * above the source. A parent they were not sent, or deleted, is passed over; null is the top level.
   */
  async getParentCopyId(sourceAlbumId: string, ownerId: string, kysely: Kysely<DB> = this.db): Promise<string | null> {
    const { rows } = await sql<{ id: string }>`
      SELECT above.id_ancestor AS id
      FROM album_closure above
      WHERE above.id_descendant = ${sourceAlbumId}::uuid AND above.id_ancestor <> above.id_descendant
      ORDER BY (SELECT count(*) FROM album_closure up WHERE up.id_descendant = above.id_ancestor) DESC
    `.execute(kysely);
    for (const { id } of rows) {
      const copy = (await this.getAlbumCopiesOfRoot(id, ownerId, kysely)).find(({ live }) => live);
      if (copy) {
        return copy.id;
      }
    }
    return null;
  }
  /** The items in an album. */
  async getAlbumAssetIds(albumId: string): Promise<string[]> {
    const { rows } = await sql<{
      id: string;
    }>`
      SELECT "assetId" AS id FROM album_asset WHERE "albumId" = ${albumId}::uuid
    `.execute(this.db);
    return rows.map(({ id }) => id);
  }
  /**
   * `ownerId`'s album copies whose membership still follows a source album holding `sourceAssetId`: a
   * new copy of that item belongs in them (spec §4.4).
   */
  async getFollowingAlbumCopiesHolding(sourceAssetId: string, ownerId: string): Promise<string[]> {
    const { rows } = await sql<{
      id: string;
    }>`
      WITH RECURSIVE lineage(asset_id) AS (
        SELECT ${sourceAssetId}::uuid
        UNION
        SELECT CASE WHEN origin."assetId" = lineage.asset_id
          THEN origin."sourceAssetId" ELSE origin."assetId" END
        FROM lineage JOIN public.asset_origin origin
          ON origin."assetId" = lineage.asset_id OR origin."sourceAssetId" = lineage.asset_id
        WHERE origin."sourceAssetId" IS NOT NULL
      )
      SELECT DISTINCT origin."albumId" AS id
      FROM public.album_origin origin
      JOIN album copy ON copy.id = origin."albumId" AND copy."deletedAt" IS NULL
      JOIN album_asset membership ON membership."albumId" = origin."sourceAlbumId"
      JOIN lineage ON lineage.asset_id = membership."assetId"
      WHERE origin."ownerId" = ${ownerId}::uuid AND origin.following
        AND NOT (${AlbumOriginField.Membership} = ANY(origin."overriddenFields"))
        AND (
          origin."sharedSpaceId" IS NULL
          OR EXISTS (
            SELECT 1 FROM album_asset space_asset
            WHERE space_asset."albumId" IN ${albumContentIds(sql`origin."sharedSpaceId"`)}
              AND space_asset."assetId" = lineage.asset_id
          )
        )
    `.execute(this.db);
    return rows.map(({ id }) => id);
  }
  async getBackfill(sharedById: string, sharedWithId: string): Promise<PartnerBackfillRow | undefined> {
    const { rows } = await sql<PartnerBackfillRow>`
      SELECT "sharedById", "sharedWithId", state, cursor, total, done, "updatedAt"::text AS version
      FROM public.partner_backfill
      WHERE "sharedById" = ${sharedById}::uuid AND "sharedWithId" = ${sharedWithId}::uuid
    `.execute(this.db);
    return rows[0];
  }
  /** Batched copies and removals that have not finished, so a start-up can queue any whose job was lost. */
  async listUnfinishedCopyWork() {
    const unfinished = [CopyCleanupState.Pending, CopyCleanupState.Running];
    const [backfills, removals, spaceSyncs, spaceRemovals] = await Promise.all([
      sql<{ sharedById: string; sharedWithId: string }>`
        SELECT "sharedById", "sharedWithId" FROM public.partner_backfill WHERE state = ANY(${unfinished}::text[])
      `.execute(this.db),
      sql<{ ownerId: string; partnerSharedById: string }>`
        SELECT "ownerId", "partnerSharedById" FROM public.partner_copy_cleanup WHERE state = ANY(${unfinished}::text[])
      `.execute(this.db),
      sql<{ spaceId: string; userId: string }>`
        SELECT "spaceId", "userId" FROM public.shared_space_sync WHERE state = ANY(${unfinished}::text[])
      `.execute(this.db),
      sql<{ ownerId: string; sharedSpaceId: string }>`
        SELECT "ownerId", "sharedSpaceId" FROM public.shared_space_copy_cleanup WHERE state = ANY(${unfinished}::text[])
      `.execute(this.db),
    ]);
    return {
      backfills: backfills.rows,
      removals: removals.rows,
      spaceSyncs: spaceSyncs.rows,
      spaceRemovals: spaceRemovals.rows,
    };
  }
  /** Start (or restart from the beginning) a partnership's backfill. */
  async startBackfill(sharedById: string, sharedWithId: string, total: number): Promise<void> {
    await sql`
      INSERT INTO public.partner_backfill ("sharedById", "sharedWithId", state, cursor, total, done)
      VALUES (${sharedById}::uuid, ${sharedWithId}::uuid, ${PartnerBackfillState.Pending}, NULL, ${total}, 0)
      ON CONFLICT ("sharedById", "sharedWithId") DO UPDATE
      SET state = excluded.state, cursor = NULL, total = excluded.total, done = 0, "updatedAt" = clock_timestamp()
    `.execute(this.db);
  }
  /** Records a finished batch; false when the row changed since `version` was read, and nothing is written. */
  async advanceBackfill(
    sharedById: string,
    sharedWithId: string,
    update: {
      version: string;
      cursor: string | null;
      processed: number;
      state: PartnerBackfillState;
    },
  ): Promise<boolean> {
    const { rows } = await sql`
      UPDATE public.partner_backfill
      SET cursor = coalesce(${update.cursor}::uuid, cursor),
        done = done + ${update.processed},
        total = GREATEST(total, done + ${update.processed}),
        state = ${update.state},
        "updatedAt" = clock_timestamp()
      WHERE "sharedById" = ${sharedById}::uuid AND "sharedWithId" = ${sharedWithId}::uuid
        AND state <> ${PartnerBackfillState.Stopped}
        AND "updatedAt"::text = ${update.version}
      RETURNING "sharedById"
    `.execute(this.db);
    return rows.length > 0;
  }
  async stopBackfill(sharedById: string, sharedWithId: string): Promise<void> {
    await sql`
      UPDATE public.partner_backfill
      SET state = ${PartnerBackfillState.Stopped}, "updatedAt" = clock_timestamp()
      WHERE "sharedById" = ${sharedById}::uuid AND "sharedWithId" = ${sharedWithId}::uuid
    `.execute(this.db);
  }
  /**
   * FL-326 (spec §5.2, partner-people-locked): the "From {owner}'s library" label of `ownerId`'s own copies
   * among `ids`: the original uploader's id and current name. Copies of other owners are never labelled.
   */
  /** `ownerId`'s albums copied from a partner (not shared spaces), including ones whose original owner's account is gone. */
  async getPartnerAlbumIds(ownerId: string): Promise<string[]> {
    const { rows } = await sql<{ id: string }>`
      SELECT origin."albumId" AS id
      FROM public.album_origin origin
      WHERE origin."ownerId" = ${ownerId}::uuid AND origin."partnerSharedById" IS NOT NULL
    `.execute(this.db);
    return rows.map(({ id }) => id);
  }
  async getPartnerCopyAssetIds(ids: string[], ownerId: string): Promise<Set<string>> {
    if (ids.length === 0) {
      return new Set();
    }
    const { rows } = await sql<{ id: string }>`
      SELECT origin."assetId" AS id
      FROM public.asset_origin origin
      WHERE origin."assetId" = ANY(${ids}::uuid[]) AND origin."ownerId" = ${ownerId}::uuid
    `.execute(this.db);
    return new Set(rows.map(({ id }) => id));
  }

  async getOriginLabels(
    kind: OriginKind,
    ids: string[],
    ownerId: string,
  ): Promise<
    Map<
      string,
      {
        rootOwnerId: string;
        rootOwnerName: string;
        sharedSpaceId?: string;
        sharedSpaceName?: string;
      }
    >
  > {
    if (ids.length === 0) {
      return new Map();
    }
    const { table, key } = TABLES[kind];
    const { rows } = await sql<{
      id: string;
      rootOwnerId: string;
      rootOwnerName: string;
      sharedSpaceId: string | null;
      sharedSpaceName: string | null;
    }>`
      SELECT origin.${sql.id(key)} AS id, origin."rootOwnerId", root.name AS "rootOwnerName",
        origin."sharedSpaceId", space."albumName" AS "sharedSpaceName"
      FROM ${sql.raw(table)} origin
      JOIN public."user" root ON root.id = origin."rootOwnerId"
      LEFT JOIN public.album space ON space.id = origin."sharedSpaceId" AND space."deletedAt" IS NULL
      WHERE origin.${sql.id(key)} = ANY(${ids}::uuid[]) AND origin."ownerId" = ${ownerId}::uuid
    `.execute(this.db);
    return new Map(
      rows.map(({ id, rootOwnerId, rootOwnerName, sharedSpaceId, sharedSpaceName }) => [
        id,
        {
          rootOwnerId,
          rootOwnerName,
          ...(sharedSpaceId ? { sharedSpaceId, ...(sharedSpaceName ? { sharedSpaceName } : {}) } : {}),
        },
      ]),
    );
  }

  /* ------------------------------------------------------------------------ */
  /* Partner copy removal (recipient cleanup)                                 */
  /* ------------------------------------------------------------------------ */

  async getPartnerCopySummary(ownerId: string, partnerSharedById: string): Promise<CopySummary> {
    const [{ rows: assetRows }, { rows: albumRows }, cleanup] = await Promise.all([
      sql<{ assetCount: number; lockedCount: number; editedCount: number }>`
        SELECT
          count(*) FILTER (WHERE a.visibility <> ${AssetVisibility.Hidden})::int AS "assetCount",
          count(*) FILTER (
            WHERE a.visibility <> ${AssetVisibility.Hidden}
              AND (a.visibility = ${AssetVisibility.Locked} OR EXISTS (SELECT 1 FROM asset_lock l WHERE l."assetId" = a.id))
          )::int AS "lockedCount",
          count(*) FILTER (
            WHERE a.visibility <> ${AssetVisibility.Hidden} AND cardinality(origin."overriddenFields") > 0
          )::int AS "editedCount"
        FROM public.asset_origin origin
        JOIN asset a ON a.id = origin."assetId"
        WHERE origin."ownerId" = ${ownerId}::uuid
          AND origin."partnerSharedById" = ${partnerSharedById}::uuid
          AND a."ownerId" = ${ownerId}::uuid
          AND a.status <> ${AssetStatus.Deleted}
          AND ${notAddedByOwner}
      `.execute(this.db),
      sql<{ albumCount: number }>`
        SELECT count(*)::int AS "albumCount"
        FROM public.album_origin origin
        JOIN album al ON al.id = origin."albumId"
        WHERE origin."ownerId" = ${ownerId}::uuid
          AND origin."partnerSharedById" = ${partnerSharedById}::uuid
          AND al."deletedAt" IS NULL
      `.execute(this.db),
      this.getPartnerCopyCleanup(ownerId, partnerSharedById),
    ]);
    return {
      assetCount: assetRows[0]?.assetCount ?? 0,
      albumCount: albumRows[0]?.albumCount ?? 0,
      lockedCount: assetRows[0]?.lockedCount ?? 0,
      editedCount: assetRows[0]?.editedCount ?? 0,
      cleanup: cleanup ?? null,
    };
  }

  async listFormerPartnersWithCopies(ownerId: string): Promise<FormerPartnerCopiesRow[]> {
    const { rows } = await sql<{ partnerSharedById: string; name: string | null; email: string | null }>`
      WITH sources AS (
        SELECT DISTINCT origin."partnerSharedById"
        FROM public.asset_origin origin
        JOIN asset a ON a.id = origin."assetId"
        WHERE origin."ownerId" = ${ownerId}::uuid AND origin."partnerSharedById" IS NOT NULL
          AND a."ownerId" = ${ownerId}::uuid AND a.status <> ${AssetStatus.Deleted}
        UNION
        SELECT DISTINCT origin."partnerSharedById"
        FROM public.album_origin origin
        JOIN album al ON al.id = origin."albumId"
        WHERE origin."ownerId" = ${ownerId}::uuid AND origin."partnerSharedById" IS NOT NULL
          AND al."deletedAt" IS NULL
        UNION
        SELECT c."partnerSharedById"
        FROM public.partner_copy_cleanup c
        WHERE c."ownerId" = ${ownerId}::uuid AND c.state IN (${CopyCleanupState.Pending}, ${CopyCleanupState.Running})
      )
      SELECT s."partnerSharedById", u.name, u.email
      FROM sources s
      LEFT JOIN public."user" u ON u.id = s."partnerSharedById"
      WHERE NOT EXISTS (
        SELECT 1 FROM partner p
        WHERE p."sharedById" = s."partnerSharedById" AND p."sharedWithId" = ${ownerId}::uuid
      )
      ORDER BY coalesce(u.name, ''), s."partnerSharedById"
    `.execute(this.db);

    const summaries = await Promise.all(
      rows.map(async (row) => {
        const summary = await this.getPartnerCopySummary(ownerId, row.partnerSharedById);
        return {
          partnerSharedById: row.partnerSharedById,
          name: row.name ?? '',
          email: row.email ?? '',
          ...summary,
        };
      }),
    );
    return summaries.filter(
      (item) =>
        item.assetCount > 0 ||
        item.albumCount > 0 ||
        item.cleanup?.state === CopyCleanupState.Pending ||
        item.cleanup?.state === CopyCleanupState.Running,
    );
  }

  async getPartnerCopyCleanup(ownerId: string, partnerSharedById: string): Promise<CopyCleanupRow | undefined> {
    const { rows } = await sql<CopyCleanupRow>`
      SELECT "ownerId", "partnerSharedById" AS "targetId", state, cursor, total, done
      FROM public.partner_copy_cleanup
      WHERE "ownerId" = ${ownerId}::uuid AND "partnerSharedById" = ${partnerSharedById}::uuid
    `.execute(this.db);
    return rows[0];
  }

  async startPartnerCopyCleanup(ownerId: string, partnerSharedById: string, total: number): Promise<void> {
    await sql`
      INSERT INTO public.partner_copy_cleanup ("ownerId", "partnerSharedById", state, cursor, total, done)
      VALUES (${ownerId}::uuid, ${partnerSharedById}::uuid, ${CopyCleanupState.Pending}, NULL, ${total}, 0)
      ON CONFLICT ("ownerId", "partnerSharedById") DO UPDATE
      SET state = excluded.state, cursor = NULL, total = excluded.total, done = 0, "updatedAt" = clock_timestamp()
    `.execute(this.db);
  }

  /** A removal that is done, or was settled because sharing started again, stays done. */
  async advancePartnerCopyCleanup(
    ownerId: string,
    partnerSharedById: string,
    update: { cursor: string | null; processed: number; state: CopyCleanupState },
  ): Promise<void> {
    await sql`
      UPDATE public.partner_copy_cleanup
      SET cursor = coalesce(${update.cursor}::uuid, cursor),
        done = done + ${update.processed},
        total = GREATEST(total, done + ${update.processed}),
        state = ${update.state},
        "updatedAt" = clock_timestamp()
      WHERE "ownerId" = ${ownerId}::uuid AND "partnerSharedById" = ${partnerSharedById}::uuid
        AND state <> ${CopyCleanupState.Done}
    `.execute(this.db);
  }

  async countPartnerCopyAssetsTotal(ownerId: string, partnerSharedById: string): Promise<number> {
    const { rows } = await sql<{ count: number }>`
      SELECT count(*)::int AS count
      FROM public.asset_origin origin
      JOIN asset a ON a.id = origin."assetId"
      WHERE origin."ownerId" = ${ownerId}::uuid AND origin."partnerSharedById" = ${partnerSharedById}::uuid
        AND a."ownerId" = ${ownerId}::uuid AND a.status <> ${AssetStatus.Deleted}
        AND ${notAddedByOwner}
    `.execute(this.db);
    return rows[0]?.count ?? 0;
  }

  async getPartnerCopyAssetBatch(
    ownerId: string,
    partnerSharedById: string,
    cursor: string | null,
    limit: number,
  ): Promise<string[]> {
    const { rows } = await sql<{ id: string }>`
      SELECT a.id
      FROM public.asset_origin origin
      JOIN asset a ON a.id = origin."assetId"
      WHERE origin."ownerId" = ${ownerId}::uuid AND origin."partnerSharedById" = ${partnerSharedById}::uuid
        AND a."ownerId" = ${ownerId}::uuid AND a.status <> ${AssetStatus.Deleted}
        AND ${notAddedByOwner}
        ${cursor ? sql`AND a.id > ${cursor}::uuid` : sql``}
      ORDER BY a.id
      LIMIT ${limit}
    `.execute(this.db);
    return rows.map(({ id }) => id);
  }

  async clearPartnerAssetOrigins(ownerId: string, partnerSharedById: string, assetIds?: string[]): Promise<void> {
    if (assetIds && assetIds.length === 0) {
      return;
    }
    await sql`
      DELETE FROM public.asset_origin
      WHERE "ownerId" = ${ownerId}::uuid AND "partnerSharedById" = ${partnerSharedById}::uuid
        ${assetIds ? sql`AND "assetId" = ANY(${assetIds}::uuid[])` : sql``}
    `.execute(this.db);
  }

  async getPartnerCopiedAlbumIds(ownerId: string, partnerSharedById: string): Promise<string[]> {
    const { rows } = await sql<{ id: string }>`
      SELECT origin."albumId" AS id
      FROM public.album_origin origin
      JOIN album al ON al.id = origin."albumId"
      WHERE origin."ownerId" = ${ownerId}::uuid AND origin."partnerSharedById" = ${partnerSharedById}::uuid
        AND al."deletedAt" IS NULL
    `.execute(this.db);
    return rows.map(({ id }) => id);
  }

  async clearPartnerAlbumOrigins(ownerId: string, partnerSharedById: string): Promise<void> {
    await sql`
      DELETE FROM public.album_origin
      WHERE "ownerId" = ${ownerId}::uuid AND "partnerSharedById" = ${partnerSharedById}::uuid
    `.execute(this.db);
  }

  async cleanupPartnerPeople(ownerId: string, partnerSharedById: string): Promise<string[]> {
    return this.db.transaction().execute(async (trx) => {
      await sql`
        DELETE FROM public.partner_person_link
        WHERE "ownerId" = ${ownerId}::uuid AND "partnerSharedById" = ${partnerSharedById}::uuid
      `.execute(trx);
      const { rows } = await sql<{ personGroupId: string }>`
        DELETE FROM public.person_origin
        WHERE "ownerId" = ${ownerId}::uuid AND "partnerSharedById" = ${partnerSharedById}::uuid
        RETURNING "personGroupId"
      `.execute(trx);
      const groupIds = rows.map(({ personGroupId }) => personGroupId);
      if (groupIds.length === 0) {
        return [];
      }
      const { rows: empty } = await sql<{ personGroupId: string }>`
        DELETE FROM public.person p
        WHERE p."ownerId" = ${ownerId}::uuid AND p."personGroupId" = ANY(${groupIds}::uuid[])
          AND NOT EXISTS (
            SELECT 1 FROM asset_face f
            JOIN asset a ON a.id = f."assetId"
            WHERE f."personGroupId" = p."personGroupId" AND f."deletedAt" IS NULL
              AND a."ownerId" = ${ownerId}::uuid AND a.status <> ${AssetStatus.Deleted}
          )
        RETURNING "personGroupId"
      `.execute(trx);
      return empty.map(({ personGroupId }) => personGroupId);
    });
  }

  /* ------------------------------------------------------------------------ */
  /* Shared Space library sync & cleanup                                      */
  /* ------------------------------------------------------------------------ */

  async getSpaceSync(spaceId: string, userId: string): Promise<SharedSpaceSyncRow | undefined> {
    const { rows } = await sql<SharedSpaceSyncRow>`
      SELECT "spaceId", "userId", "syncAlbums", state, cursor, total, done, "updatedAt"::text AS version
      FROM public.shared_space_sync
      WHERE "spaceId" = ${spaceId}::uuid AND "userId" = ${userId}::uuid
    `.execute(this.db);
    return rows[0];
  }

  async startSpaceSync(spaceId: string, userId: string, syncAlbums: boolean, total: number): Promise<void> {
    await sql`
      INSERT INTO public.shared_space_sync ("spaceId", "userId", "syncAlbums", state, cursor, total, done)
      VALUES (${spaceId}::uuid, ${userId}::uuid, ${syncAlbums}, ${PartnerBackfillState.Pending}, NULL, ${total}, 0)
      ON CONFLICT ("spaceId", "userId") DO UPDATE
      SET "syncAlbums" = excluded."syncAlbums", state = excluded.state, cursor = NULL,
        total = excluded.total, done = 0, "updatedAt" = clock_timestamp()
    `.execute(this.db);
  }

  async updateSpaceSyncAlbums(spaceId: string, userId: string, syncAlbums: boolean): Promise<void> {
    await sql`
      UPDATE public.shared_space_sync
      SET "syncAlbums" = ${syncAlbums}, "updatedAt" = clock_timestamp()
      WHERE "spaceId" = ${spaceId}::uuid AND "userId" = ${userId}::uuid
    `.execute(this.db);
  }

  /** Records a finished batch; false when the row changed since `version` was read, and nothing is written. */
  async advanceSpaceSync(
    spaceId: string,
    userId: string,
    update: { version: string; cursor: string | null; processed: number; state: PartnerBackfillState },
  ): Promise<boolean> {
    const { rows } = await sql`
      UPDATE public.shared_space_sync
      SET cursor = coalesce(${update.cursor}::uuid, cursor),
        done = done + ${update.processed},
        total = GREATEST(total, done + ${update.processed}),
        state = ${update.state},
        "updatedAt" = clock_timestamp()
      WHERE "spaceId" = ${spaceId}::uuid AND "userId" = ${userId}::uuid
        AND state <> ${PartnerBackfillState.Stopped}
        AND "updatedAt"::text = ${update.version}
      RETURNING "spaceId"
    `.execute(this.db);
    return rows.length > 0;
  }

  async deleteSpaceSync(spaceId: string, userId?: string): Promise<void> {
    await sql`
      DELETE FROM public.shared_space_sync
      WHERE "spaceId" = ${spaceId}::uuid ${userId ? sql`AND "userId" = ${userId}::uuid` : sql``}
    `.execute(this.db);
  }

  async getSyncedSpaceUserIds(
    spaceId: string,
    { albumsOnly = false }: { albumsOnly?: boolean } = {},
  ): Promise<string[]> {
    const { rows } = await sql<{ userId: string }>`
      SELECT "userId" FROM public.shared_space_sync
      WHERE "spaceId" = ${spaceId}::uuid AND state <> ${PartnerBackfillState.Stopped}
        ${albumsOnly ? sql`AND "syncAlbums" = true` : sql``}
      ORDER BY "userId"
    `.execute(this.db);
    return rows.map(({ userId }) => userId);
  }

  async isSpaceLockedSyncEnabled(spaceId: string, userId: string): Promise<boolean> {
    const { rows } = await sql<{ present: boolean }>`
      SELECT EXISTS (
        SELECT 1 FROM public.shared_space_locked_sync
        WHERE "spaceId" = ${spaceId}::uuid AND "userId" = ${userId}::uuid
      ) AS present
    `.execute(this.db);
    return rows[0]?.present ?? false;
  }

  async getSpaceLockedSyncUserIds(spaceId: string): Promise<string[]> {
    const { rows } = await sql<{ userId: string }>`
      SELECT "userId" FROM public.shared_space_locked_sync
      WHERE "spaceId" = ${spaceId}::uuid
      ORDER BY "userId"
    `.execute(this.db);
    return rows.map(({ userId }) => userId);
  }

  async setSpaceLockedSync(spaceId: string, userId: string, enabled: boolean): Promise<void> {
    if (enabled) {
      await sql`
        INSERT INTO public.shared_space_locked_sync ("spaceId", "userId")
        VALUES (${spaceId}::uuid, ${userId}::uuid)
        ON CONFLICT ("spaceId", "userId") DO NOTHING
      `.execute(this.db);
      return;
    }
    await this.deleteSpaceLockedSync(spaceId, userId);
  }

  async deleteSpaceLockedSync(spaceId: string, userId?: string): Promise<void> {
    await sql`
      DELETE FROM public.shared_space_locked_sync
      WHERE "spaceId" = ${spaceId}::uuid ${userId ? sql`AND "userId" = ${userId}::uuid` : sql``}
    `.execute(this.db);
  }

  /**
   * Active personal assets owned by `sourceOwnerId` in `spaceId` (including Locked, sensitive, and
   * rule-hidden items) that `targetOwnerId` does not yet hold as a live copy or checksum match.
   * Used when a contributor opts into syncing their Locked items so existing items copy immediately.
   */
  async getSpaceUncopiedAssetIdsForOwner(
    spaceId: string,
    sourceOwnerId: string,
    targetOwnerId: string,
  ): Promise<string[]> {
    const { rows } = await sql<{ id: string }>`
      SELECT DISTINCT a.id
      FROM album_asset aa
      JOIN asset a ON a.id = aa."assetId"
      WHERE aa."albumId" IN ${albumContentIds(sql`${spaceId}::uuid`)}
        AND a."ownerId" = ${sourceOwnerId}::uuid
        AND a."ownerId" <> ${targetOwnerId}::uuid
        AND a."deletedAt" IS NULL
        AND a.status = ${AssetStatus.Active}
        AND ${libraryScopePredicate(LibraryScope.Personal, 'a')}
        AND a."libraryId" IS NULL AND a."isExternal" = false AND a."isOffline" = false
        AND a.visibility <> ${AssetVisibility.Hidden}
        AND NOT EXISTS (
          SELECT 1 FROM asset existing
          WHERE existing."ownerId" = ${targetOwnerId}::uuid
            AND existing.checksum = a.checksum
            AND existing."deletedAt" IS NULL
            AND existing.status = ${AssetStatus.Active}
        )
        AND NOT EXISTS (
          SELECT 1 FROM public.asset_origin origin
          WHERE origin."sourceAssetId" = a.id AND origin."ownerId" = ${targetOwnerId}::uuid
        )
      ORDER BY a.id
    `.execute(this.db);
    return rows.map(({ id }) => id);
  }

  async stopSpaceFollowing(spaceId: string, ownerId?: string): Promise<void> {
    for (const table of [...Object.values(TABLES).map(({ table }) => table), 'public.person_origin']) {
      // somebody who came back and turned the sync on again meanwhile keeps following
      await sql`
        UPDATE ${sql.raw(table)} copy
        SET following = false
        WHERE "sharedSpaceId" = ${spaceId}::uuid AND following
          ${ownerId ? sql`AND "ownerId" = ${ownerId}::uuid` : sql``}
          AND NOT EXISTS (
            SELECT 1 FROM public.shared_space_sync s
            WHERE s."spaceId" = copy."sharedSpaceId" AND s."userId" = copy."ownerId"
              AND s.state <> ${PartnerBackfillState.Stopped}
          )
      `.execute(this.db);
    }
  }

  /**
   * Copies of these items, or of any item, stop following once the space no longer holds the original. As for albums
   * (`stopUnlinkedSpaceAlbumFollowing`), an item in a linked album that is Locked or trashed is still held.
   */
  async stopSpaceAssetFollowing(spaceId: string, sourceAssetIds?: string[]): Promise<void> {
    if (sourceAssetIds?.length === 0) {
      return;
    }
    await sql`
      UPDATE public.asset_origin
      SET following = false
      WHERE "sharedSpaceId" = ${spaceId}::uuid AND following
        ${sourceAssetIds ? sql`AND "sourceAssetId" = ANY(${sourceAssetIds}::uuid[])` : sql``}
        AND NOT EXISTS (
          SELECT 1 FROM album_asset held
          WHERE held."assetId" = asset_origin."sourceAssetId"
            AND (
              held."albumId" = ${spaceId}::uuid
              OR EXISTS (
                SELECT 1 FROM shared_space_album link
                WHERE link."albumId" = ${spaceId}::uuid AND link."includeSubAlbums" IS NOT NULL
                  AND (
                    link."linkedAlbumId" = held."albumId"
                    OR (
                      link."includeSubAlbums" AND EXISTS (
                        SELECT 1 FROM album_closure below
                        WHERE below.id_ancestor = link."linkedAlbumId" AND below.id_descendant = held."albumId"
                      )
                    )
                  )
              )
            )
        )
    `.execute(this.db);
  }

  async stopSpaceAlbumFollowing(spaceId: string, sourceAlbumId?: string, ownerId?: string): Promise<void> {
    await sql`
      UPDATE public.album_origin
      SET following = false
      WHERE "sharedSpaceId" = ${spaceId}::uuid AND following
        ${sourceAlbumId ? sql`AND "sourceAlbumId" = ${sourceAlbumId}::uuid` : sql``}
        ${ownerId ? sql`AND "ownerId" = ${ownerId}::uuid` : sql``}
    `.execute(this.db);
  }

  /**
   * Album copies stop following once their source is no longer linked into the space, itself or inside a linked album.
   * A Locked or trashed album is still linked: that can be undone, while a copy that stopped never follows again.
   * Until then `isAlbumLinkedInSpace` keeps its changes back.
   */
  async stopUnlinkedSpaceAlbumFollowing(spaceId: string): Promise<void> {
    await sql`
      UPDATE public.album_origin
      SET following = false
      WHERE "sharedSpaceId" = ${spaceId}::uuid AND following
        AND NOT EXISTS (
          SELECT 1 FROM shared_space_album link
          WHERE link."albumId" = ${spaceId}::uuid
            AND (
              link."linkedAlbumId" = album_origin."sourceAlbumId"
              OR (
                link."includeSubAlbums" AND EXISTS (
                  SELECT 1 FROM album_closure below
                  WHERE below.id_ancestor = link."linkedAlbumId" AND below.id_descendant = album_origin."sourceAlbumId"
                )
              )
            )
        )
    `.execute(this.db);
  }

  /** Whether `userId` has direct (non-inherited) membership on `albumId` (owner or direct share). */
  async isDirectAlbumMember(albumId: string, userId: string): Promise<boolean> {
    const { rows } = await sql<{ present: boolean }>`
      SELECT EXISTS (
        SELECT 1 FROM album_user au
        WHERE au."albumId" = ${albumId}::uuid AND au."userId" = ${userId}::uuid
          AND NOT EXISTS (
            SELECT 1 FROM album_user_inherited inh
            WHERE inh."albumId" = au."albumId" AND inh."userId" = au."userId"
          )
      ) AS present
    `.execute(this.db);
    return rows[0]?.present ?? false;
  }

  /** Shared spaces whose `albumContentIds` include `albumId` (the space itself or an FL-2070 linked album/sub-album). */
  async getSyncedSpaceIdsForAlbum(albumId: string): Promise<string[]> {
    const { rows } = await sql<{ spaceId: string }>`
      SELECT DISTINCT s."spaceId"
      FROM public.shared_space_sync s
      WHERE s.state <> ${PartnerBackfillState.Stopped}
        AND (
          s."spaceId" = ${albumId}::uuid
          OR ${albumId}::uuid IN ${albumContentIds(sql`s."spaceId"`)}
        )
    `.execute(this.db);
    return rows.map(({ spaceId }) => spaceId);
  }

  /** Every member syncing a space that holds this item, in the space itself or through a linked album. */
  async getSpaceSyncsForAsset(assetId: string): Promise<{ spaceId: string; userId: string }[]> {
    const { rows } = await sql<{ spaceId: string; userId: string }>`
      SELECT s."spaceId", s."userId"
      FROM public.shared_space_sync s
      WHERE s.state <> ${PartnerBackfillState.Stopped}
        AND EXISTS (
          SELECT 1 FROM album_asset aa
          WHERE aa."assetId" = ${assetId}::uuid AND aa."albumId" IN ${albumContentIds(sql`s."spaceId"`)}
        )
      ORDER BY s."spaceId", s."userId"
    `.execute(this.db);
    return rows;
  }

  async countSpaceEligibleAssets(spaceId: string, userId: string): Promise<number> {
    const { rows } = await sql<{ count: number }>`
      SELECT count(DISTINCT a.id)::int AS count
      FROM album_asset aa
      JOIN asset a ON a.id = aa."assetId"
      WHERE aa."albumId" IN ${albumContentIds(sql`${spaceId}::uuid`)}
        AND ${spaceSyncEligible(spaceId, userId)}
    `.execute(this.db);
    return rows[0]?.count ?? 0;
  }

  async getSpaceEligibleAssetIdsAfter(
    spaceId: string,
    userId: string,
    cursor: string | null,
    limit: number,
  ): Promise<string[]> {
    const { rows } = await sql<{ id: string }>`
      SELECT DISTINCT a.id
      FROM album_asset aa
      JOIN asset a ON a.id = aa."assetId"
      WHERE aa."albumId" IN ${albumContentIds(sql`${spaceId}::uuid`)}
        AND ${spaceSyncEligible(spaceId, userId)}
        ${cursor ? sql`AND a.id > ${cursor}::uuid` : sql``}
      ORDER BY a.id
      LIMIT ${limit}
    `.execute(this.db);
    return rows.map(({ id }) => id);
  }

  /** Every finished sync of a shared space. */
  async getDoneSpaceSyncs(): Promise<{ spaceId: string; userId: string; syncAlbums: boolean }[]> {
    const { rows } = await sql<{ spaceId: string; userId: string; syncAlbums: boolean }>`
      SELECT "spaceId", "userId", "syncAlbums" FROM public.shared_space_sync
      WHERE state = ${PartnerBackfillState.Done}
      ORDER BY "spaceId", "userId"
    `.execute(this.db);
    return rows;
  }

  /**
   * Items of a synced space this member never got: not in their library in any state, and never copied to them, so a
   * copy they deleted does not come back. `sharesLocked`: the owner lets Locked items reach the members of this space.
   */
  async getMissingSpaceCopies(
    spaceId: string,
    userId: string,
    cursor: string | null,
    limit: number,
  ): Promise<{ id: string; ownerId: string; sharesLocked: boolean }[]> {
    const { rows } = await sql<{ id: string; ownerId: string; sharesLocked: boolean }>`
      SELECT a.id, a."ownerId", EXISTS (
        SELECT 1 FROM public.shared_space_locked_sync ssls
        WHERE ssls."spaceId" = ${spaceId}::uuid AND ssls."userId" = a."ownerId"
      ) AS "sharesLocked"
      FROM asset a
      WHERE a.id IN (
          SELECT aa."assetId" FROM album_asset aa WHERE aa."albumId" IN ${albumContentIds(sql`${spaceId}::uuid`)}
        )
        AND ${spaceSyncEligible(spaceId, userId)}
        AND NOT EXISTS (SELECT 1 FROM asset own WHERE own."ownerId" = ${userId}::uuid AND own.checksum = a.checksum)
        AND NOT EXISTS (
          SELECT 1 FROM public.asset_origin copied
          WHERE copied."sourceAssetId" = a.id AND copied."ownerId" = ${userId}::uuid
        )
        -- a copy of the member's own item never goes back to them
        AND NOT EXISTS (
          SELECT 1 FROM public.asset_origin origin
          WHERE origin."assetId" = a.id AND origin."rootOwnerId" = ${userId}::uuid
        )
        ${cursor ? sql`AND a.id > ${cursor}::uuid` : sql``}
      ORDER BY a.id
      LIMIT ${limit}
    `.execute(this.db);
    return rows;
  }

  /** Albums whose items still follow into the album copy of a member syncing a space. */
  async getSpaceSyncedAlbumIds(): Promise<string[]> {
    const { rows } = await sql<{ id: string }>`
      SELECT DISTINCT origin."sourceAlbumId" AS id
      FROM public.album_origin origin
      JOIN public.shared_space_sync s ON s."spaceId" = origin."sharedSpaceId" AND s."userId" = origin."ownerId"
      WHERE s.state = ${PartnerBackfillState.Done} AND s."syncAlbums"
        AND origin.following AND origin."sourceAlbumId" IS NOT NULL
        AND NOT ${AlbumOriginField.Membership} = ANY(origin."overriddenFields")
    `.execute(this.db);
    return rows.map(({ id }) => id);
  }

  async isAssetInSpace(spaceId: string, assetId: string): Promise<boolean> {
    const { rows } = await sql<{ present: boolean }>`
      SELECT EXISTS (
        SELECT 1 FROM album_asset
        WHERE "albumId" IN ${albumContentIds(sql`${spaceId}::uuid`)} AND "assetId" = ${assetId}::uuid
      ) AS present
    `.execute(this.db);
    return rows[0]?.present ?? false;
  }

  async getSpaceLinkedAlbumIds(spaceId: string): Promise<string[]> {
    const { rows } = await sql<{ id: string }>`
      SELECT DISTINCT al.id
      FROM (
        SELECT ssa."linkedAlbumId" AS id
        FROM shared_space_album ssa
        WHERE ssa."albumId" = ${spaceId}::uuid
        UNION
        SELECT linked.id
        FROM shared_space_album ssa
        CROSS JOIN LATERAL ${sharedAlbumIds(
          sql.ref('ssa.linkedAlbumId'),
          sql.ref('ssa.linkedById'),
          sql<boolean>`ssa."includeSubAlbums"`,
        )} linked
        WHERE ssa."albumId" = ${spaceId}::uuid AND ssa."includeSubAlbums" IS NOT NULL
      ) candidates
      JOIN album al ON al.id = candidates.id
      WHERE al."deletedAt" IS NULL AND NOT al."isLocked" AND al.kind = ${AlbumKind.Album}
      ORDER BY al.id
    `.execute(this.db);
    return rows.map(({ id }) => id);
  }

  async getSpaceLinkedAlbumIdsHolding(spaceId: string, assetIds: string[]): Promise<string[]> {
    if (assetIds.length === 0) {
      return [];
    }
    const { rows } = await sql<{ id: string }>`
      SELECT DISTINCT candidates.id
      FROM (
        SELECT ssa."linkedAlbumId" AS id
        FROM shared_space_album ssa
        WHERE ssa."albumId" = ${spaceId}::uuid
        UNION
        SELECT linked.id
        FROM shared_space_album ssa
        CROSS JOIN LATERAL ${sharedAlbumIds(
          sql.ref('ssa.linkedAlbumId'),
          sql.ref('ssa.linkedById'),
          sql<boolean>`ssa."includeSubAlbums"`,
        )} linked
        WHERE ssa."albumId" = ${spaceId}::uuid AND ssa."includeSubAlbums" IS NOT NULL
      ) candidates
      JOIN album_asset aa ON aa."albumId" = candidates.id
      WHERE aa."assetId" = ANY(${assetIds}::uuid[])
    `.execute(this.db);
    return rows.map(({ id }) => id);
  }

  /** Whether the space shows this album now: linked, itself or inside a linked album, and not Locked or trashed. */
  async isAlbumLinkedInSpace(spaceId: string, linkedAlbumId: string): Promise<boolean> {
    const { rows } = await sql<{ present: boolean }>`
      SELECT EXISTS (
        SELECT 1 FROM shared_space_album ssa
        JOIN album root ON root.id = ssa."linkedAlbumId" AND root."deletedAt" IS NULL AND NOT root."isLocked"
        WHERE ssa."albumId" = ${spaceId}::uuid AND ssa."linkedAlbumId" = ${linkedAlbumId}::uuid
        UNION ALL
        SELECT 1 FROM shared_space_album ssa
        JOIN album root ON root.id = ssa."linkedAlbumId" AND root."deletedAt" IS NULL AND NOT root."isLocked"
        CROSS JOIN LATERAL ${sharedAlbumIds(
          sql.ref('ssa.linkedAlbumId'),
          sql.ref('ssa.linkedById'),
          sql<boolean>`ssa."includeSubAlbums"`,
        )} linked
        WHERE ssa."albumId" = ${spaceId}::uuid AND ssa."includeSubAlbums" IS NOT NULL AND linked.id = ${linkedAlbumId}::uuid
      ) AS present
    `.execute(this.db);
    return rows[0]?.present ?? false;
  }

  /** Published space name for a person if a member explicitly named them in the space's People panel. */
  async getSpacePersonName(spaceId: string, personOwnerId: string, personGroupId: string): Promise<string | undefined> {
    const { rows } = await sql<{ name: string }>`
      SELECT name FROM shared_space_person
      WHERE "albumId" = ${spaceId}::uuid
        AND "personOwnerId" = ${personOwnerId}::uuid
        AND "personGroupId" = ${personGroupId}::uuid
      LIMIT 1
    `.execute(this.db);
    const trimmed = rows[0]?.name?.trim();
    return trimmed || undefined;
  }

  /**
   * `ownerId`'s live assets corresponding to eligible items in BOTH `spaceId`'s content and `sourceAlbumId`:
   * for FL-2070 linked albums all eligible album items are in `albumContentIds(spaceId)`; for pre-FL-2070
   * reference links only items also added directly to `spaceId` match. Resolves to `ownerId`'s own asset,
   * lineage copy, or existing checksum match.
   */
  async getSpaceAlbumAssetCopyIds(spaceId: string, sourceAlbumId: string, ownerId: string): Promise<string[]> {
    const { rows } = await sql<{ id: string }>`
      WITH RECURSIVE eligible AS (
        SELECT DISTINCT a.id, a."ownerId", a.checksum
        FROM album_asset sa
        JOIN album_asset la ON la."assetId" = sa."assetId" AND la."albumId" = ${sourceAlbumId}::uuid
        JOIN asset a ON a.id = sa."assetId"
        WHERE sa."albumId" IN ${albumContentIds(sql`${spaceId}::uuid`)}
          AND a."deletedAt" IS NULL
          AND a.status = ${AssetStatus.Active}
          AND ${libraryScopePredicate(LibraryScope.Personal, 'a')}
          AND a.visibility <> ${AssetVisibility.Hidden}
          AND (
            (
              a.visibility <> ${AssetVisibility.Locked}
              AND NOT a.is_nsfw
              AND NOT EXISTS (SELECT 1 FROM asset_lock l WHERE l."assetId" = a.id)
            )
            OR EXISTS (
              SELECT 1 FROM public.shared_space_locked_sync ssls
              WHERE ssls."spaceId" = ${spaceId}::uuid AND ssls."userId" = a."ownerId"
            )
          )
      ),
      lineage(id, depth) AS (
        SELECT id, 0 FROM eligible
        UNION
        SELECT up."sourceAssetId", lineage.depth + 1
        FROM lineage
        JOIN public.asset_origin up ON up."assetId" = lineage.id
        WHERE up."sourceAssetId" IS NOT NULL AND lineage.depth < ${MAX_LINEAGE_DEPTH}
      )
      SELECT DISTINCT id FROM (
        SELECT e.id FROM eligible e WHERE e."ownerId" = ${ownerId}::uuid
        UNION
        SELECT origin."assetId" AS id
        FROM lineage
        JOIN public.asset_origin origin ON origin."sourceAssetId" = lineage.id AND origin."ownerId" = ${ownerId}::uuid
        JOIN asset copy ON copy.id = origin."assetId" AND copy."deletedAt" IS NULL AND copy.status = ${AssetStatus.Active}
        UNION
        SELECT own.id
        FROM eligible e
        JOIN asset own ON own."ownerId" = ${ownerId}::uuid AND own.checksum = e.checksum
          AND own."deletedAt" IS NULL AND own.status = ${AssetStatus.Active}
      ) resolved
    `.execute(this.db);
    return rows.map(({ id }) => id);
  }

  async getSpaceCopySummary(ownerId: string, sharedSpaceId: string): Promise<CopySummary> {
    const [{ rows: assetRows }, { rows: albumRows }, cleanup] = await Promise.all([
      sql<{ assetCount: number; lockedCount: number; editedCount: number }>`
        SELECT
          count(*) FILTER (WHERE a.visibility <> ${AssetVisibility.Hidden})::int AS "assetCount",
          count(*) FILTER (
            WHERE a.visibility <> ${AssetVisibility.Hidden}
              AND (a.visibility = ${AssetVisibility.Locked} OR EXISTS (SELECT 1 FROM asset_lock l WHERE l."assetId" = a.id))
          )::int AS "lockedCount",
          count(*) FILTER (
            WHERE a.visibility <> ${AssetVisibility.Hidden} AND cardinality(origin."overriddenFields") > 0
          )::int AS "editedCount"
        FROM public.asset_origin origin
        JOIN asset a ON a.id = origin."assetId"
        WHERE origin."ownerId" = ${ownerId}::uuid
          AND origin."sharedSpaceId" = ${sharedSpaceId}::uuid
          AND a."ownerId" = ${ownerId}::uuid
          AND a.status <> ${AssetStatus.Deleted}
          AND ${notAddedByOwner}
      `.execute(this.db),
      sql<{ albumCount: number }>`
        SELECT count(*)::int AS "albumCount"
        FROM public.album_origin origin
        JOIN album al ON al.id = origin."albumId"
        WHERE origin."ownerId" = ${ownerId}::uuid
          AND origin."sharedSpaceId" = ${sharedSpaceId}::uuid
          AND al."deletedAt" IS NULL
      `.execute(this.db),
      this.getSpaceCopyCleanup(ownerId, sharedSpaceId),
    ]);
    return {
      assetCount: assetRows[0]?.assetCount ?? 0,
      albumCount: albumRows[0]?.albumCount ?? 0,
      lockedCount: assetRows[0]?.lockedCount ?? 0,
      editedCount: assetRows[0]?.editedCount ?? 0,
      cleanup: cleanup ?? null,
    };
  }

  async getSpaceCopyCleanup(ownerId: string, sharedSpaceId: string): Promise<CopyCleanupRow | undefined> {
    const { rows } = await sql<CopyCleanupRow>`
      SELECT "ownerId", "sharedSpaceId" AS "targetId", state, cursor, total, done
      FROM public.shared_space_copy_cleanup
      WHERE "ownerId" = ${ownerId}::uuid AND "sharedSpaceId" = ${sharedSpaceId}::uuid
    `.execute(this.db);
    return rows[0];
  }

  async startSpaceCopyCleanup(ownerId: string, sharedSpaceId: string, total: number): Promise<void> {
    await sql`
      INSERT INTO public.shared_space_copy_cleanup ("ownerId", "sharedSpaceId", state, cursor, total, done)
      VALUES (${ownerId}::uuid, ${sharedSpaceId}::uuid, ${CopyCleanupState.Pending}, NULL, ${total}, 0)
      ON CONFLICT ("ownerId", "sharedSpaceId") DO UPDATE
      SET state = excluded.state, cursor = NULL, total = excluded.total, done = 0, "updatedAt" = clock_timestamp()
    `.execute(this.db);
  }

  /** As `advancePartnerCopyCleanup`: a removal that is done stays done. */
  async advanceSpaceCopyCleanup(
    ownerId: string,
    sharedSpaceId: string,
    update: { cursor: string | null; processed: number; state: CopyCleanupState },
  ): Promise<void> {
    await sql`
      UPDATE public.shared_space_copy_cleanup
      SET cursor = coalesce(${update.cursor}::uuid, cursor),
        done = done + ${update.processed},
        total = GREATEST(total, done + ${update.processed}),
        state = ${update.state},
        "updatedAt" = clock_timestamp()
      WHERE "ownerId" = ${ownerId}::uuid AND "sharedSpaceId" = ${sharedSpaceId}::uuid
        AND state <> ${CopyCleanupState.Done}
    `.execute(this.db);
  }

  async countSpaceCopyAssetsTotal(ownerId: string, sharedSpaceId: string): Promise<number> {
    const { rows } = await sql<{ count: number }>`
      SELECT count(*)::int AS count
      FROM public.asset_origin origin
      JOIN asset a ON a.id = origin."assetId"
      WHERE origin."ownerId" = ${ownerId}::uuid AND origin."sharedSpaceId" = ${sharedSpaceId}::uuid
        AND a."ownerId" = ${ownerId}::uuid AND a.status <> ${AssetStatus.Deleted}
        AND ${notAddedByOwner}
    `.execute(this.db);
    return rows[0]?.count ?? 0;
  }

  async getSpaceCopyAssetBatch(
    ownerId: string,
    sharedSpaceId: string,
    cursor: string | null,
    limit: number,
  ): Promise<string[]> {
    const { rows } = await sql<{ id: string }>`
      SELECT a.id
      FROM public.asset_origin origin
      JOIN asset a ON a.id = origin."assetId"
      WHERE origin."ownerId" = ${ownerId}::uuid AND origin."sharedSpaceId" = ${sharedSpaceId}::uuid
        AND a."ownerId" = ${ownerId}::uuid AND a.status <> ${AssetStatus.Deleted}
        AND ${notAddedByOwner}
        ${cursor ? sql`AND a.id > ${cursor}::uuid` : sql``}
      ORDER BY a.id
      LIMIT ${limit}
    `.execute(this.db);
    return rows.map(({ id }) => id);
  }

  async clearSpaceAssetOrigins(ownerId: string, sharedSpaceId: string, assetIds?: string[]): Promise<void> {
    if (assetIds && assetIds.length === 0) {
      return;
    }
    await sql`
      DELETE FROM public.asset_origin
      WHERE "ownerId" = ${ownerId}::uuid AND "sharedSpaceId" = ${sharedSpaceId}::uuid
        ${assetIds ? sql`AND "assetId" = ANY(${assetIds}::uuid[])` : sql``}
    `.execute(this.db);
  }

  async getSpaceCopiedAlbumIds(ownerId: string, sharedSpaceId: string): Promise<string[]> {
    const { rows } = await sql<{ id: string }>`
      SELECT origin."albumId" AS id
      FROM public.album_origin origin
      JOIN album al ON al.id = origin."albumId"
      WHERE origin."ownerId" = ${ownerId}::uuid AND origin."sharedSpaceId" = ${sharedSpaceId}::uuid
        AND al."deletedAt" IS NULL
    `.execute(this.db);
    return rows.map(({ id }) => id);
  }

  async clearSpaceAlbumOrigins(ownerId: string, sharedSpaceId: string): Promise<void> {
    await sql`
      DELETE FROM public.album_origin
      WHERE "ownerId" = ${ownerId}::uuid AND "sharedSpaceId" = ${sharedSpaceId}::uuid
    `.execute(this.db);
  }

  async cleanupSpacePeople(ownerId: string, sharedSpaceId: string): Promise<string[]> {
    return this.db.transaction().execute(async (trx) => {
      await sql`
        DELETE FROM public.partner_person_link
        WHERE "ownerId" = ${ownerId}::uuid AND "sharedSpaceId" = ${sharedSpaceId}::uuid
      `.execute(trx);
      const { rows } = await sql<{ personGroupId: string }>`
        DELETE FROM public.person_origin
        WHERE "ownerId" = ${ownerId}::uuid AND "sharedSpaceId" = ${sharedSpaceId}::uuid
        RETURNING "personGroupId"
      `.execute(trx);
      const groupIds = rows.map(({ personGroupId }) => personGroupId);
      if (groupIds.length === 0) {
        return [];
      }
      const { rows: empty } = await sql<{ personGroupId: string }>`
        DELETE FROM public.person p
        WHERE p."ownerId" = ${ownerId}::uuid AND p."personGroupId" = ANY(${groupIds}::uuid[])
          AND NOT EXISTS (
            SELECT 1 FROM asset_face f
            JOIN asset a ON a.id = f."assetId"
            WHERE f."personGroupId" = p."personGroupId" AND f."deletedAt" IS NULL
              AND a."ownerId" = ${ownerId}::uuid AND a.status <> ${AssetStatus.Deleted}
          )
        RETURNING "personGroupId"
      `.execute(trx);
      return empty.map(({ personGroupId }) => personGroupId);
    });
  }
}
