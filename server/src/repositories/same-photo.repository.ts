import { Injectable } from '@nestjs/common';
import { Kysely, Transaction, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { createHash, randomUUID } from 'node:crypto';
import { normalize } from 'node:path';
import type { FoundFileStep } from 'src/schema/tables/found-file.table.js';
import type { SamePhotoDecisionKind, SamePhotoDecisionTable } from 'src/schema/tables/same-photo-decision.table.js';
import {
  AssetFileType,
  AssetStatus,
  ChecksumAlgorithm,
  IntegrityReport,
  MediaHealthCategory,
  MediaHealthSeverity,
  MediaHealthStatus,
  PhysicalFileType,
} from 'src/enum.js';
import { lockFilePath } from 'src/repositories/physical-file.repository.js';
import { DB } from 'src/schema/index.js';
import { asUuid } from 'src/utils/database.js';
import { libraryPathOnRelink } from 'src/utils/library-path.js';
import { isLocked } from 'src/utils/locked.js';

export type RawSamePhotoCandidateRow = {
  assetId: string;
  assetFileName: string;
  assetTakenAt: Date | null;
  assetMake: string | null;
  assetModel: string | null;
  assetWidth: number | null;
  assetHeight: number | null;
  assetSizeInBytes: string | number | null;
  assetFavorite: boolean;
  foundFileId: string;
  foundPath: string;
  foundOutcome: string;
  foundReason: string | null;
  foundSortedAt: Date;
  addedAssetId: string | null;
  foundTakenAt: Date | null;
  foundMake: string | null;
  foundModel: string | null;
  foundWidth: number | null;
  foundHeight: number | null;
  foundSizeInBytes: string | number | null;
};

export type AssetKeepsInfo = {
  albumCount: number;
  personCount: number;
  isEdited: boolean;
  hasPreview: boolean;
};

export type AddedAssetBlockInfo = {
  reason: 'edited' | 'favorited' | 'in-album';
  albumName: string | null;
};

export type SamePhotoDecisionRecord = {
  id: string;
  ownerId: string;
  assetId: string;
  assetFileName: string;
  foundFileId: string;
  foundPath: string;
  decision: SamePhotoDecisionKind;
  batchId: string | null;
  previousPath: string | null;
  previousChecksum: Buffer | null;
  previousChecksumAlgorithm: string | null;
  previousOutcome: string | null;
  previousReason: string | null;
  mergedAssetId: string | null;
  decidedAt: Date;
  undoneAt: Date | null;
};

/**
 * FL-2467: High-performance equijoin matching queries and transactional Confirm / Reject / Undo
 * persistence for Library Care's Same Photo? workflow.
 */
type SamePhotoDB = DB & { same_photo_decision: SamePhotoDecisionTable };

@Injectable()
export class SamePhotoRepository {
  private readonly spDb: Kysely<SamePhotoDB>;

  constructor(@InjectKysely() private db: Kysely<DB>) {
    this.spDb = db as unknown as Kysely<SamePhotoDB>;
  }

  /**
   * Finds candidate (missing photo, found file) pairs for one account using two indexed/hash equijoins:
   * 1. Same capture second (`date_trunc('second', dateTimeOriginal)`).
   * 2. Same normalized filename + same file size (for photos without capture timestamps).
   *
   * Strictly scoped to `ownerId`: candidates come only from the same account's folders and never
   * cross account boundaries.
   */
  async findCandidateRows(ownerId: string): Promise<RawSamePhotoCandidateRow[]> {
    const { rows } = await sql<RawSamePhotoCandidateRow>`
      WITH missing_assets AS (
        SELECT
          a.id AS "assetId",
          a."originalFileName" AS "assetFileName",
          a."isFavorite" AS "assetFavorite",
          ae."dateTimeOriginal" AS "assetTakenAt",
          date_trunc('second', ae."dateTimeOriginal") AS capture_sec,
          ae.make AS "assetMake",
          ae.model AS "assetModel",
          ae."exifImageWidth" AS "assetWidth",
          ae."exifImageHeight" AS "assetHeight",
          ae."fileSizeInByte" AS "assetSizeInBytes",
          lower(
            regexp_replace(
              a."originalFileName",
              '(?:\\+[0-9]+|\\s*\\([0-9]+\\))(\\.[^.]+)$',
              '\\1'
            )
          ) AS norm_name
        FROM public.asset a
        INNER JOIN public.asset_health ah
          ON ah."assetId" = a.id
          AND ah.category = ${MediaHealthCategory.Missing}
          AND ah."resolvedAt" IS NULL
          AND ah."dismissedAt" IS NULL
        LEFT JOIN public.asset_exif ae ON ae."assetId" = a.id
        WHERE a."ownerId" = ${ownerId}::uuid
          AND a."deletedAt" IS NULL
          AND a.status = ${AssetStatus.Active}
          AND a."isExternal" = false
          AND a."libraryId" IS NULL
          AND NOT EXISTS (SELECT 1 FROM public.asset_lock al WHERE al."assetId" = a.id)
      ),
      candidate_files AS (
        SELECT
          ff.id AS "foundFileId",
          ff."path" AS "foundPath",
          ff.outcome AS "foundOutcome",
          ff.reason AS "foundReason",
          ff."sortedAt" AS "foundSortedAt",
          CASE WHEN ff.outcome = 'added' THEN ff."assetId" ELSE NULL END AS "addedAssetId",
          COALESCE(added_ae."dateTimeOriginal", ff."dateTimeOriginal") AS "foundTakenAt",
          date_trunc('second', COALESCE(added_ae."dateTimeOriginal", ff."dateTimeOriginal")) AS capture_sec,
          COALESCE(added_ae.make, ff."cameraMake") AS "foundMake",
          COALESCE(added_ae.model, ff."cameraModel") AS "foundModel",
          COALESCE(added_ae."exifImageWidth", ff."exifImageWidth") AS "foundWidth",
          COALESCE(added_ae."exifImageHeight", ff."exifImageHeight") AS "foundHeight",
          COALESCE(added_ae."fileSizeInByte", ff."sizeInBytes") AS "foundSizeInBytes",
          COALESCE(
            ff."normalizedName",
            lower(
              regexp_replace(
                regexp_replace(ff."path", '^.*/', ''),
                '(?:\\+[0-9]+|\\s*\\([0-9]+\\))(\\.[^.]+)$',
                '\\1'
              )
            )
          ) AS norm_name
        FROM public.found_file ff
        LEFT JOIN public.asset added_a
          ON ff.outcome = 'added'
          AND ff."assetId" = added_a.id
        LEFT JOIN public.asset_exif added_ae
          ON added_a.id = added_ae."assetId"
        WHERE ff."ownerId" = ${ownerId}::uuid
          AND ff.outcome IN ('added', 'needs', 'read', 'left')
          AND (ff.reason IS NULL OR ff.reason NOT IN ('wont-open', 'no-owner'))
          AND (
            ff.outcome <> 'added'
            OR (
              added_a.id IS NOT NULL
              AND added_a."ownerId" = ${ownerId}::uuid
              AND added_a."deletedAt" IS NULL
              AND added_a.status = ${AssetStatus.Active}
              AND NOT EXISTS (SELECT 1 FROM public.asset_lock al WHERE al."assetId" = added_a.id)
            )
          )
      ),
      matched_by_time AS (
        SELECT m.*, c."foundFileId", c."foundPath", c."foundOutcome", c."foundReason", c."foundSortedAt",
               c."addedAssetId", c."foundTakenAt", c."foundMake", c."foundModel", c."foundWidth",
               c."foundHeight", c."foundSizeInBytes"
        FROM missing_assets m
        INNER JOIN candidate_files c
          ON m.capture_sec IS NOT NULL
          AND c.capture_sec IS NOT NULL
          AND m.capture_sec = c.capture_sec
          AND (c."addedAssetId" IS NULL OR c."addedAssetId" <> m."assetId")
      ),
      matched_by_name_size AS (
        SELECT m.*, c."foundFileId", c."foundPath", c."foundOutcome", c."foundReason", c."foundSortedAt",
               c."addedAssetId", c."foundTakenAt", c."foundMake", c."foundModel", c."foundWidth",
               c."foundHeight", c."foundSizeInBytes"
        FROM missing_assets m
        INNER JOIN candidate_files c
          ON m.norm_name = c.norm_name
          AND m."assetSizeInBytes" IS NOT NULL
          AND c."foundSizeInBytes" = m."assetSizeInBytes"
          AND (m.capture_sec IS NULL OR c.capture_sec IS NULL)
          AND (c."addedAssetId" IS NULL OR c."addedAssetId" <> m."assetId")
      ),
      combined AS (
        SELECT * FROM matched_by_time
        UNION
        SELECT * FROM matched_by_name_size
      )
      SELECT
        c."assetId",
        c."assetFileName",
        c."assetTakenAt",
        c."assetMake",
        c."assetModel",
        c."assetWidth",
        c."assetHeight",
        c."assetSizeInBytes",
        c."assetFavorite",
        c."foundFileId",
        c."foundPath",
        c."foundOutcome",
        c."foundReason",
        c."foundSortedAt",
        c."addedAssetId",
        c."foundTakenAt",
        c."foundMake",
        c."foundModel",
        c."foundWidth",
        c."foundHeight",
        c."foundSizeInBytes"
      FROM combined c
      WHERE NOT EXISTS (
        SELECT 1
        FROM public.same_photo_decision d
        WHERE d."assetId" = c."assetId"
          AND d."foundFileId" = c."foundFileId"
          AND d."undoneAt" IS NULL
      )
      ORDER BY c."assetTakenAt" DESC NULLS LAST, c."assetId", c."foundFileId"
    `.execute(this.db);

    return rows;
  }

  /**
   * Administrator-only anonymized counts of other people's waiting pairs.
   * Returns ONLY how many other accounts have waiting pairs and how many total pairs — never any
   * names, IDs, pictures, or file names.
   */
  async countOtherPeopleWaiting(excludeOwnerId: string): Promise<{ peopleCount: number; pairCount: number }> {
    const { rows } = await sql<{ peopleCount: string; pairCount: string }>`
      WITH missing_assets AS (
        SELECT
          a."ownerId",
          a.id AS "assetId",
          date_trunc('second', ae."dateTimeOriginal") AS capture_sec,
          ae."fileSizeInByte" AS "assetSizeInBytes",
          lower(
            regexp_replace(
              a."originalFileName",
              '(?:\\+[0-9]+|\\s*\\([0-9]+\\))(\\.[^.]+)$',
              '\\1'
            )
          ) AS norm_name
        FROM public.asset a
        INNER JOIN public.asset_health ah
          ON ah."assetId" = a.id
          AND ah.category = ${MediaHealthCategory.Missing}
          AND ah."resolvedAt" IS NULL
          AND ah."dismissedAt" IS NULL
        LEFT JOIN public.asset_exif ae ON ae."assetId" = a.id
        WHERE a."ownerId" <> ${excludeOwnerId}::uuid
          AND a."deletedAt" IS NULL
          AND a.status = ${AssetStatus.Active}
          AND a."isExternal" = false
          AND a."libraryId" IS NULL
          AND NOT EXISTS (SELECT 1 FROM public.asset_lock al WHERE al."assetId" = a.id)
      ),
      candidate_files AS (
        SELECT
          ff."ownerId",
          ff.id AS "foundFileId",
          CASE WHEN ff.outcome = 'added' THEN ff."assetId" ELSE NULL END AS "addedAssetId",
          date_trunc('second', COALESCE(added_ae."dateTimeOriginal", ff."dateTimeOriginal")) AS capture_sec,
          COALESCE(added_ae."fileSizeInByte", ff."sizeInBytes") AS "foundSizeInBytes",
          COALESCE(
            ff."normalizedName",
            lower(
              regexp_replace(
                regexp_replace(ff."path", '^.*/', ''),
                '(?:\\+[0-9]+|\\s*\\([0-9]+\\))(\\.[^.]+)$',
                '\\1'
              )
            )
          ) AS norm_name
        FROM public.found_file ff
        LEFT JOIN public.asset added_a
          ON ff.outcome = 'added'
          AND ff."assetId" = added_a.id
        LEFT JOIN public.asset_exif added_ae
          ON added_a.id = added_ae."assetId"
        WHERE ff."ownerId" IS NOT NULL
          AND ff."ownerId" <> ${excludeOwnerId}::uuid
          AND ff.outcome IN ('added', 'needs', 'read', 'left')
          AND (ff.reason IS NULL OR ff.reason NOT IN ('wont-open', 'no-owner'))
          AND (
            ff.outcome <> 'added'
            OR (
              added_a.id IS NOT NULL
              AND added_a."ownerId" = ff."ownerId"
              AND added_a."deletedAt" IS NULL
              AND added_a.status = ${AssetStatus.Active}
              AND NOT EXISTS (SELECT 1 FROM public.asset_lock al WHERE al."assetId" = added_a.id)
            )
          )
      ),
      pairs AS (
        SELECT DISTINCT m."ownerId", m."assetId"
        FROM missing_assets m
        INNER JOIN candidate_files c
          ON c."ownerId" = m."ownerId"
          AND (c."addedAssetId" IS NULL OR c."addedAssetId" <> m."assetId")
          AND (
            (m.capture_sec IS NOT NULL AND c.capture_sec IS NOT NULL AND m.capture_sec = c.capture_sec)
            OR (
              m.norm_name = c.norm_name
              AND m."assetSizeInBytes" IS NOT NULL
              AND c."foundSizeInBytes" = m."assetSizeInBytes"
              AND (m.capture_sec IS NULL OR c.capture_sec IS NULL)
            )
          )
        WHERE NOT EXISTS (
          SELECT 1
          FROM public.same_photo_decision d
          WHERE d."assetId" = m."assetId"
            AND d."foundFileId" = c."foundFileId"
            AND d."undoneAt" IS NULL
        )
      )
      SELECT
        count(DISTINCT "ownerId")::text AS "peopleCount",
        count(*)::text AS "pairCount"
      FROM pairs
    `.execute(this.db);

    return {
      peopleCount: Number(rows[0]?.peopleCount ?? 0),
      pairCount: Number(rows[0]?.pairCount ?? 0),
    };
  }

  /** Fetches keeps metadata (albums, people, edits, saved preview) for a page of missing assets. */
  async getAssetKeeps(assetIds: string[]): Promise<Map<string, AssetKeepsInfo>> {
    if (assetIds.length === 0) {
      return new Map();
    }
    const { rows } = await sql<{
      assetId: string;
      albumCount: string;
      personCount: string;
      isEdited: boolean;
      hasPreview: boolean;
    }>`
      SELECT
        id AS "assetId",
        (SELECT count(*)::text FROM public.album_asset aa WHERE aa."assetId" = id) AS "albumCount",
        (SELECT count(DISTINCT af."personGroupId")::text FROM public.asset_face af WHERE af."assetId" = id AND af."personGroupId" IS NOT NULL AND af."deletedAt" IS NULL) AS "personCount",
        (
          EXISTS (SELECT 1 FROM public.asset_edit ae WHERE ae."assetId" = id)
          OR EXISTS (SELECT 1 FROM public.asset_develop_revision dr WHERE dr."assetId" = id)
        ) AS "isEdited",
        EXISTS (
          SELECT 1 FROM public.asset_file af
          WHERE af."assetId" = id AND af.type IN (${AssetFileType.Thumbnail}, ${AssetFileType.Preview})
        ) AS "hasPreview"
      FROM unnest(${assetIds}::uuid[]) AS id
    `.execute(this.db);

    return new Map(
      rows.map((row) => [
        row.assetId,
        {
          albumCount: Number(row.albumCount),
          personCount: Number(row.personCount),
          isEdited: row.isEdited,
          hasPreview: row.hasPreview,
        },
      ]),
    );
  }

  /**
   * Checks whether any already-added assets have been edited, favorited, or put in an album since
   * they were added. Such photos are shown in Same Photo? but cannot be confirmed.
   */
  async getAddedAssetBlocks(assetIds: string[]): Promise<Map<string, AddedAssetBlockInfo>> {
    if (assetIds.length === 0) {
      return new Map();
    }
    const { rows } = await sql<{
      assetId: string;
      isFavorite: boolean;
      isEdited: boolean;
      albumName: string | null;
    }>`
      SELECT
        a.id AS "assetId",
        a."isFavorite" AS "isFavorite",
        (
          EXISTS (SELECT 1 FROM public.asset_edit ae WHERE ae."assetId" = a.id)
          OR EXISTS (SELECT 1 FROM public.asset_develop_revision dr WHERE dr."assetId" = a.id)
        ) AS "isEdited",
        (
          SELECT al."albumName"
          FROM public.album_asset aa
          INNER JOIN public.album al ON al.id = aa."albumId"
          WHERE aa."assetId" = a.id AND al."deletedAt" IS NULL
          ORDER BY aa."createdAt" DESC
          LIMIT 1
        ) AS "albumName"
      FROM public.asset a
      WHERE a.id = ANY(${assetIds}::uuid[])
    `.execute(this.db);

    const blocks = new Map<string, AddedAssetBlockInfo>();
    for (const row of rows) {
      if (row.albumName !== null) {
        blocks.set(row.assetId, { reason: 'in-album', albumName: row.albumName });
      } else if (row.isEdited) {
        blocks.set(row.assetId, { reason: 'edited', albumName: null });
      } else if (row.isFavorite) {
        blocks.set(row.assetId, { reason: 'favorited', albumName: null });
      }
    }
    return blocks;
  }

  /** Checks whether `assetId` is owned by `ownerId`. */
  async isAssetOwnedBy(assetId: string, ownerId: string): Promise<boolean> {
    const row = await this.db
      .selectFrom('asset')
      .select('id')
      .where('id', '=', asUuid(assetId))
      .where('ownerId', '=', asUuid(ownerId))
      .executeTakeFirst();
    return row !== undefined;
  }

  /**
   * Checks whether a found file is linked to any locked asset (`asset_lock`), either via its
   * `assetId` or because a non-deleted asset shares its `originalPath`.
   */
  async isFoundFileLockedByAsset(foundFileAssetId: string | null, filePath: string): Promise<boolean> {
    const { rows } = await sql<{ locked: boolean }>`
      SELECT (
        (${foundFileAssetId}::uuid IS NOT NULL AND EXISTS (
          SELECT 1 FROM public.asset_lock al WHERE al."assetId" = ${foundFileAssetId}::uuid
        ))
        OR EXISTS (
          SELECT 1
          FROM public.asset a
          INNER JOIN public.asset_lock al ON al."assetId" = a.id
          WHERE a."originalPath" = ${filePath}
            AND a."deletedAt" IS NULL
        )
      ) AS locked
    `.execute(this.db);
    return rows[0]?.locked === true;
  }

  /** Finds unadded found files for one account that still lack extracted EXIF metadata. */
  async findUnaddedFilesNeedingMetadata(ownerId: string, limit = 100): Promise<Array<{ id: string; path: string }>> {
    const { rows } = await sql<{ id: string; path: string }>`
      SELECT ff.id, ff."path"
      FROM public.found_file ff
      WHERE ff."ownerId" = ${ownerId}::uuid
        AND ff.outcome IN ('needs', 'read', 'left')
        AND (ff.reason IS NULL OR ff.reason NOT IN ('wont-open', 'no-owner'))
        AND ff."dateTimeOriginal" IS NULL
        AND ff."cameraMake" IS NULL
        AND ff."cameraModel" IS NULL
        AND ff."exifImageWidth" IS NULL
        AND ff."exifImageHeight" IS NULL
        AND NOT COALESCE((ff.steps->-1->'facts'->>'metaRead')::boolean, false)
      ORDER BY ff.id
      LIMIT ${limit}
    `.execute(this.db);
    return rows;
  }

  /** Persists extracted EXIF metadata on an unadded `found_file` row so it is never re-read. */
  async updateFoundFileMetadata(
    foundFileId: string,
    meta: {
      dateTimeOriginal: Date | null;
      cameraMake: string | null;
      cameraModel: string | null;
      exifImageWidth: number | null;
      exifImageHeight: number | null;
    },
  ): Promise<void> {
    const step = JSON.stringify([{ step: 'meta', at: new Date().toISOString(), facts: { metaRead: true } }]);
    await sql`
      UPDATE public.found_file
      SET "dateTimeOriginal" = ${meta.dateTimeOriginal},
          "cameraMake" = ${meta.cameraMake},
          "cameraModel" = ${meta.cameraModel},
          "exifImageWidth" = ${meta.exifImageWidth},
          "exifImageHeight" = ${meta.exifImageHeight},
          steps = COALESCE(steps, '[]'::jsonb) || ${step}::text::jsonb
      WHERE id = ${foundFileId}::uuid
    `.execute(this.db);
  }

  /** Counts active (not undone) answers for an account. */
  async countActiveDecisions(ownerId: string): Promise<number> {
    const row = await this.spDb
      .selectFrom('same_photo_decision')
      .select((eb) => eb.fn.countAll<string>().as('count'))
      .where('ownerId', '=', asUuid(ownerId))
      .where('undoneAt', 'is', null)
      .executeTakeFirstOrThrow();
    return Number(row.count);
  }

  /** Lists active batch summaries + individual answers for the Answered tab. */
  async listAnswered(
    ownerId: string,
    skip: number,
    take: number,
  ): Promise<{
    batches: Array<{ batchId: string; count: number; decidedAt: Date }>;
    items: SamePhotoDecisionRecord[];
    total: number;
  }> {
    const { rows: batchRows } = await sql<{ batchId: string; count: string; decidedAt: Date }>`
      SELECT
        "batchId",
        count(*)::text AS count,
        max("decidedAt") AS "decidedAt"
      FROM public.same_photo_decision
      WHERE "ownerId" = ${ownerId}::uuid
        AND "undoneAt" IS NULL
        AND "batchId" IS NOT NULL
      GROUP BY "batchId"
      ORDER BY max("decidedAt") DESC
    `.execute(this.db);

    const countRow = await this.spDb
      .selectFrom('same_photo_decision')
      .select((eb) => eb.fn.countAll<string>().as('count'))
      .where('ownerId', '=', asUuid(ownerId))
      .where('undoneAt', 'is', null)
      .executeTakeFirstOrThrow();

    const { rows: itemRows } = await sql<SamePhotoDecisionRecord>`
      SELECT
        d.id,
        d."ownerId",
        d."assetId",
        a."originalFileName" AS "assetFileName",
        d."foundFileId",
        ff."path" AS "foundPath",
        d.decision,
        d."batchId",
        d."previousPath",
        d."previousChecksum",
        d."previousChecksumAlgorithm",
        d."previousOutcome",
        d."previousReason",
        d."mergedAssetId",
        d."decidedAt",
        d."undoneAt"
      FROM public.same_photo_decision d
      INNER JOIN public.asset a ON a.id = d."assetId"
      INNER JOIN public.found_file ff ON ff.id = d."foundFileId"
      WHERE d."ownerId" = ${ownerId}::uuid
        AND d."undoneAt" IS NULL
      ORDER BY d."decidedAt" DESC, d.id DESC
      OFFSET ${skip}
      LIMIT ${take}
    `.execute(this.db);

    return {
      batches: batchRows.map((row) => ({
        batchId: row.batchId,
        count: Number(row.count),
        decidedAt: new Date(row.decidedAt),
      })),
      items: itemRows,
      total: Number(countRow.count),
    };
  }

  async getDecision(id: string): Promise<SamePhotoDecisionRecord | undefined> {
    const { rows } = await sql<SamePhotoDecisionRecord>`
      SELECT
        d.id,
        d."ownerId",
        d."assetId",
        a."originalFileName" AS "assetFileName",
        d."foundFileId",
        ff."path" AS "foundPath",
        d.decision,
        d."batchId",
        d."previousPath",
        d."previousChecksum",
        d."previousChecksumAlgorithm",
        d."previousOutcome",
        d."previousReason",
        d."mergedAssetId",
        d."decidedAt",
        d."undoneAt"
      FROM public.same_photo_decision d
      INNER JOIN public.asset a ON a.id = d."assetId"
      INNER JOIN public.found_file ff ON ff.id = d."foundFileId"
      WHERE d.id = ${id}::uuid
      LIMIT 1
    `.execute(this.db);
    return rows[0];
  }

  async getActiveBatchDecisions(ownerId: string, batchId: string): Promise<SamePhotoDecisionRecord[]> {
    const { rows } = await sql<SamePhotoDecisionRecord>`
      SELECT
        d.id,
        d."ownerId",
        d."assetId",
        a."originalFileName" AS "assetFileName",
        d."foundFileId",
        ff."path" AS "foundPath",
        d.decision,
        d."batchId",
        d."previousPath",
        d."previousChecksum",
        d."previousChecksumAlgorithm",
        d."previousOutcome",
        d."previousReason",
        d."mergedAssetId",
        d."decidedAt",
        d."undoneAt"
      FROM public.same_photo_decision d
      INNER JOIN public.asset a ON a.id = d."assetId"
      INNER JOIN public.found_file ff ON ff.id = d."foundFileId"
      WHERE d."ownerId" = ${ownerId}::uuid
        AND d."batchId" = ${batchId}::uuid
        AND d."undoneAt" IS NULL
      ORDER BY d."decidedAt" DESC
    `.execute(this.db);
    return rows;
  }

  /** Records a "Not the same" decision for (assetId, foundFileId). */
  async recordRejection(ownerId: string, assetId: string, foundFileId: string): Promise<SamePhotoDecisionRecord> {
    const inserted = await this.spDb
      .insertInto('same_photo_decision')
      .values({
        ownerId: asUuid(ownerId),
        assetId: asUuid(assetId),
        foundFileId: asUuid(foundFileId),
        decision: 'rejected',
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    return (await this.getDecision(inserted.id))!;
  }

  /** Marks a rejected decision as undone so the pair is offered again. */
  async undoRejection(id: string, ownerId: string): Promise<boolean> {
    const updated = await this.spDb
      .updateTable('same_photo_decision')
      .set({ undoneAt: sql`now()` })
      .where('id', '=', asUuid(id))
      .where('ownerId', '=', asUuid(ownerId))
      .where('decision', '=', 'rejected')
      .where('undoneAt', 'is', null)
      .returning('id')
      .executeTakeFirst();
    return updated !== undefined;
  }

  /**
   * Atomically relinks a missing photo to a user-confirmed found file, preserving the missing
   * photo's albums, people, and edits. If the found file was already added as a separate photo,
   * marks that added photo as deleted (without deleting the file on disk) and remembers it for Undo.
   */
  async confirmMatch(input: {
    ownerId: string;
    assetId: string;
    foundFileId: string;
    foundPath: string;
    sha1: Buffer;
    sha256: Buffer;
    sizeInBytes: number;
    batchId: string | null;
  }): Promise<
    | { ok: true; decision: SamePhotoDecisionRecord }
    | { ok: false; reason: 'not-found' | 'locked' | 'changed' | 'blocked-added' }
  > {
    const restored = normalize(input.foundPath);
    const result = await this.db.transaction().execute(async (trx) => {
      const missingAsset = await trx
        .selectFrom('asset')
        .select([
          'id',
          'ownerId',
          'originalPath',
          'originalFileName',
          'libraryId',
          'isExternal',
          'physicalOriginalFileId',
          'checksum',
          'checksumAlgorithm',
          'deletedAt',
          'status',
        ])
        .select(isLocked('asset').as('isLocked'))
        .where('id', '=', asUuid(input.assetId))
        .forUpdate()
        .executeTakeFirst();

      if (
        !missingAsset ||
        missingAsset.ownerId !== input.ownerId ||
        missingAsset.deletedAt ||
        missingAsset.status !== AssetStatus.Active ||
        missingAsset.libraryId ||
        missingAsset.isExternal
      ) {
        return { ok: false as const, reason: 'not-found' as const };
      }
      if (missingAsset.isLocked) {
        return { ok: false as const, reason: 'locked' as const };
      }

      // Require an unresolved missing finding inside the transaction so concurrent confirms cannot double-relink
      const openMissing = await trx
        .selectFrom('asset_health')
        .select('id')
        .where('assetId', '=', missingAsset.id)
        .where('category', '=', MediaHealthCategory.Missing)
        .where('resolvedAt', 'is', null)
        .where('dismissedAt', 'is', null)
        .forUpdate()
        .executeTakeFirst();
      if (!openMissing) {
        return { ok: false as const, reason: 'changed' as const };
      }

      const foundFile = await trx
        .selectFrom('found_file')
        .selectAll()
        .where('id', '=', asUuid(input.foundFileId))
        .forUpdate()
        .executeTakeFirst();

      if (!foundFile || foundFile.ownerId !== input.ownerId || foundFile.outcome === 'back') {
        return { ok: false as const, reason: 'changed' as const };
      }

      const previousPath = missingAsset.originalPath;
      for (const path of [previousPath, restored].sort()) {
        await lockFilePath(trx, path);
      }

      let mergedAssetId: string | null = null;
      if (foundFile.outcome === 'added' && foundFile.assetId) {
        const addedAsset = await trx
          .selectFrom('asset')
          .select(['id', 'ownerId', 'isFavorite', 'deletedAt', 'status', 'physicalOriginalFileId'])
          .select(isLocked('asset').as('isLocked'))
          .where('id', '=', asUuid(foundFile.assetId))
          .forUpdate()
          .executeTakeFirst();

        if (
          !addedAsset ||
          addedAsset.ownerId !== input.ownerId ||
          addedAsset.deletedAt ||
          addedAsset.status !== AssetStatus.Active
        ) {
          return { ok: false as const, reason: 'changed' as const };
        }
        if (addedAsset.isLocked) {
          return { ok: false as const, reason: 'locked' as const };
        }
        const blocked = await this.isAddedAssetBlockedInTrx(trx, addedAsset.id, addedAsset.isFavorite);
        if (blocked) {
          return { ok: false as const, reason: 'blocked-added' as const };
        }
        mergedAssetId = addedAsset.id;
        // Release the unique (ownerId, checksum) key on the added asset before transferring it to missingAsset
        const releasedChecksum = createHash('sha256').update(`same-photo-merged:${addedAsset.id}`).digest();
        await trx
          .updateTable('asset')
          .set({ deletedAt: new Date(), status: AssetStatus.Deleted, checksum: releasedChecksum })
          .where('id', '=', addedAsset.id)
          .execute();
      }

      // Snapshot prior asset_checksum & physical_file metadata so Undo restores them faithfully
      const { rows: priorChecksumRows } = await sql<{
        sha1: Buffer;
        sha256: Buffer;
        sizeInBytes: string | number;
        verifiedPaths: string[];
        evidence: Record<string, unknown>;
      }>`
        SELECT sha1, sha256, "sizeInBytes", "verifiedPaths", evidence
        FROM public.asset_checksum
        WHERE "assetId" = ${missingAsset.id}::uuid
        LIMIT 1
      `.execute(trx);
      const priorChecksumRow = priorChecksumRows[0];

      // Reuse or create physical_file for the restored path without mutating a row shared by other assets
      const existingAtRestored = await trx
        .selectFrom('physical_file')
        .select(['id', 'path'])
        .where('path', '=', restored)
        .forUpdate()
        .executeTakeFirst();

      let physicalId: string;
      let priorPhysicalSize: number | null = null;
      if (existingAtRestored) {
        physicalId = existingAtRestored.id;
        await trx
          .updateTable('physical_file')
          .set({ canonicalAssetId: missingAsset.id, checksum: input.sha256, sizeInBytes: input.sizeInBytes })
          .where('id', '=', physicalId)
          .execute();
      } else {
        const existingPhysical = missingAsset.physicalOriginalFileId
          ? await trx
              .selectFrom('physical_file')
              .select(['id', 'path', 'sizeInBytes'])
              .where('id', '=', missingAsset.physicalOriginalFileId)
              .forUpdate()
              .executeTakeFirst()
          : undefined;
        const physicalShared = existingPhysical
          ? (await trx
              .selectFrom('asset')
              .select('id')
              .where('physicalOriginalFileId', '=', existingPhysical.id)
              .where('id', '!=', missingAsset.id)
              .limit(1)
              .executeTakeFirst()) !== undefined
          : false;
        if (existingPhysical?.path === previousPath && !physicalShared) {
          physicalId = existingPhysical.id;
          priorPhysicalSize = Number(existingPhysical.sizeInBytes);
          await trx
            .updateTable('physical_file')
            .set({ path: restored, checksum: input.sha256, sizeInBytes: input.sizeInBytes })
            .where('id', '=', physicalId)
            .execute();
        } else {
          physicalId = randomUUID();
          await trx
            .insertInto('physical_file')
            .values({
              id: physicalId,
              canonicalAssetId: missingAsset.id,
              checksum: input.sha256,
              path: restored,
              sizeInBytes: input.sizeInBytes,
              type: PhysicalFileType.Original,
            })
            .execute();
        }
      }

      await trx
        .updateTable('asset')
        .set({
          originalPath: restored,
          physicalOriginalFileId: physicalId,
          isOffline: false,
          checksum: input.sha256,
          checksumAlgorithm: ChecksumAlgorithm.sha256File,
          libraryPath: libraryPathOnRelink(restored, true),
        })
        .where('id', '=', missingAsset.id)
        .execute();

      await sql`
        INSERT INTO asset_checksum ("assetId", sha1, sha256, "sizeInBytes", "verifiedPaths", "linkCount", evidence, "verifiedAt", "updatedAt")
        VALUES (${missingAsset.id}::uuid, ${input.sha1}, ${input.sha256}, ${input.sizeInBytes}, ARRAY[${restored}]::text[], 1,
          jsonb_build_object('source', 'same-photo'), now(), now())
        ON CONFLICT ("assetId") DO UPDATE SET
          sha1 = EXCLUDED.sha1,
          sha256 = EXCLUDED.sha256,
          "sizeInBytes" = EXCLUDED."sizeInBytes",
          "verifiedPaths" = EXCLUDED."verifiedPaths",
          evidence = EXCLUDED.evidence,
          "verifiedAt" = now(),
          "updatedAt" = now()
      `.execute(trx);

      const evidence = { reason: 'same-photo', previousPath };
      const { rows: resolved } = await sql<{ id: string }>`
        UPDATE public.asset_health
        SET "runId" = NULL,
            status = ${MediaHealthStatus.Relinked},
            severity = ${MediaHealthSeverity.Info},
            "originalPath" = ${restored},
            evidence = coalesce(evidence, '{}'::jsonb) || ${JSON.stringify(evidence)}::text::jsonb,
            "checkedAt" = now(),
            "resolvedAt" = now()
        WHERE "assetId" = ${missingAsset.id}::uuid
          AND category = ${MediaHealthCategory.Missing}
          AND "resolvedAt" IS NULL
        RETURNING id
      `.execute(trx);

      if (resolved.length > 0) {
        await trx
          .insertInto('asset_health_step')
          .values(
            resolved.map(({ id }) => ({
              healthId: id,
              assetId: missingAsset.id,
              step: 'same-photo',
              outcome: 'ok',
              facts: { previousPath, foundPath: restored },
              undo: null,
            })),
          )
          .execute();
      }

      await trx
        .deleteFrom('integrity_report')
        .where((eb) =>
          eb.or([
            eb.and([eb('assetId', '=', missingAsset.id), eb('type', '=', IntegrityReport.MissingFile)]),
            eb.and([eb('path', '=', restored), eb('type', '=', IntegrityReport.UntrackedFile)]),
          ]),
        )
        .execute();

      const nextSteps: FoundFileStep[] = [
        ...(foundFile.steps ?? []),
        {
          step: 'same-photo',
          at: new Date().toISOString(),
          facts: {
            previousPath,
            ...(priorPhysicalSize !== null ? { priorPhysicalSize } : {}),
            ...(priorChecksumRow
              ? {
                  priorAssetChecksum: {
                    sha1: priorChecksumRow.sha1.toString('hex'),
                    sha256: priorChecksumRow.sha256.toString('hex'),
                    sizeInBytes: Number(priorChecksumRow.sizeInBytes),
                    verifiedPaths: priorChecksumRow.verifiedPaths,
                    evidence: priorChecksumRow.evidence,
                  },
                }
              : { hadNoAssetChecksum: true }),
          },
        },
      ];
      await trx
        .updateTable('found_file')
        .set({
          outcome: 'back',
          reason: null,
          assetId: missingAsset.id,
          previousPath,
          steps: sql<FoundFileStep[]>`${JSON.stringify(nextSteps)}::text::jsonb`,
          sortedAt: sql`now()`,
        })
        .where('id', '=', foundFile.id)
        .execute();

      const inserted = await (trx as unknown as Kysely<SamePhotoDB>)
        .insertInto('same_photo_decision')
        .values({
          ownerId: asUuid(input.ownerId),
          assetId: missingAsset.id,
          foundFileId: foundFile.id,
          decision: 'confirmed',
          batchId: input.batchId ? asUuid(input.batchId) : null,
          previousPath,
          previousChecksum: missingAsset.checksum,
          previousChecksumAlgorithm: missingAsset.checksumAlgorithm,
          previousOutcome: foundFile.outcome,
          previousReason: foundFile.reason,
          mergedAssetId: mergedAssetId ? asUuid(mergedAssetId) : null,
        })
        .returning('id')
        .executeTakeFirstOrThrow();

      return { ok: true as const, decisionId: inserted.id };
    });

    if (!result.ok) {
      return result;
    }
    return { ok: true, decision: (await this.getDecision(result.decisionId))! };
  }

  /**
   * Atomically undoes a confirmed Same Photo? decision: restores the missing photo's previous path
   * and checksum, reopens its missing finding, restores any merged added photo, and restores the
   * found_file row so the pair is waiting for an answer again.
   */
  async undoConfirmation(
    decisionId: string,
    ownerId: string,
  ): Promise<{ ok: true } | { ok: false; reason: 'not-found' | 'locked' | 'changed' | 'shared' }> {
    return this.db.transaction().execute(async (trx) => {
      const decision = await (trx as unknown as Kysely<SamePhotoDB>)
        .selectFrom('same_photo_decision')
        .selectAll()
        .where('id', '=', asUuid(decisionId))
        .where('ownerId', '=', asUuid(ownerId))
        .where('decision', '=', 'confirmed')
        .where('undoneAt', 'is', null)
        .forUpdate()
        .executeTakeFirst();

      if (!decision || !decision.previousPath) {
        return { ok: false as const, reason: 'not-found' as const };
      }

      const foundFile = await trx
        .selectFrom('found_file')
        .selectAll()
        .where('id', '=', decision.foundFileId)
        .forUpdate()
        .executeTakeFirst();

      if (!foundFile) {
        return { ok: false as const, reason: 'changed' as const };
      }

      const foundPath = normalize(foundFile.path);
      const previousPath = decision.previousPath;
      for (const path of [previousPath, foundPath].sort()) {
        await lockFilePath(trx, path);
      }

      const asset = await trx
        .selectFrom('asset')
        .select(['id', 'originalPath', 'libraryId', 'isExternal', 'physicalOriginalFileId', 'status'])
        .select(isLocked('asset').as('isLocked'))
        .where('id', '=', decision.assetId)
        .forUpdate()
        .executeTakeFirst();

      if (
        !asset ||
        asset.status === AssetStatus.Deleted ||
        asset.originalPath !== foundPath ||
        asset.libraryId ||
        asset.isExternal
      ) {
        return { ok: false as const, reason: 'changed' as const };
      }
      if (asset.isLocked) {
        return { ok: false as const, reason: 'locked' as const };
      }

      // Check whether another active photo shares this file path
      const sharer = await trx
        .selectFrom('asset')
        .select('id')
        .where('originalPath', '=', foundPath)
        .where('id', '!=', asset.id)
        .where('status', '!=', AssetStatus.Deleted)
        .limit(1)
        .executeTakeFirst();
      if (sharer) {
        return { ok: false as const, reason: 'shared' as const };
      }

      const confirmStepFacts = (foundFile.steps ?? []).findLast((s) => s.step === 'same-photo')?.facts as
        | {
            priorPhysicalSize?: number;
            hadNoAssetChecksum?: boolean;
            priorAssetChecksum?: {
              sha1: string;
              sha256: string;
              sizeInBytes: number;
              verifiedPaths: string[];
              evidence: Record<string, unknown>;
            };
          }
        | undefined;

      // Restore missing asset FIRST so its checksum key is released before restoring any merged added asset
      let restoredAdded = false;
      const merged = decision.mergedAssetId
        ? await trx
            .selectFrom('asset')
            .select(['id', 'physicalOriginalFileId'])
            .where('id', '=', decision.mergedAssetId)
            .forUpdate()
            .executeTakeFirst()
        : undefined;
      if (merged) {
        restoredAdded = true;
      }

      await trx
        .updateTable('asset')
        .set({
          originalPath: previousPath,
          libraryPath: libraryPathOnRelink(previousPath, true),
          ...(decision.previousChecksum ? { checksum: decision.previousChecksum } : {}),
          ...(decision.previousChecksumAlgorithm
            ? { checksumAlgorithm: decision.previousChecksumAlgorithm as ChecksumAlgorithm }
            : {}),
          ...(restoredAdded ? { physicalOriginalFileId: null } : {}),
        })
        .where('id', '=', asset.id)
        .execute();

      // Restore prior asset_checksum evidence or remove the one created by Confirm
      if (confirmStepFacts?.priorAssetChecksum) {
        const prior = confirmStepFacts.priorAssetChecksum;
        await sql`
          INSERT INTO asset_checksum ("assetId", sha1, sha256, "sizeInBytes", "verifiedPaths", "linkCount", evidence, "verifiedAt", "updatedAt")
          VALUES (${asset.id}::uuid, ${Buffer.from(prior.sha1, 'hex')}, ${Buffer.from(prior.sha256, 'hex')}, ${prior.sizeInBytes}, ${prior.verifiedPaths}::text[], 1,
            ${JSON.stringify(prior.evidence)}::text::jsonb, now(), now())
          ON CONFLICT ("assetId") DO UPDATE SET
            sha1 = EXCLUDED.sha1,
            sha256 = EXCLUDED.sha256,
            "sizeInBytes" = EXCLUDED."sizeInBytes",
            "verifiedPaths" = EXCLUDED."verifiedPaths",
            evidence = EXCLUDED.evidence,
            "updatedAt" = now()
        `.execute(trx);
      } else {
        await sql`DELETE FROM public.asset_checksum WHERE "assetId" = ${asset.id}::uuid`.execute(trx);
      }

      if (merged) {
        await trx
          .updateTable('asset')
          .set({
            deletedAt: null,
            status: AssetStatus.Active,
            originalPath: foundPath,
            ...(foundFile.sha256 ? { checksum: foundFile.sha256 } : {}),
          })
          .where('id', '=', merged.id)
          .execute();
        if (asset.physicalOriginalFileId) {
          await trx
            .updateTable('physical_file')
            .set({ canonicalAssetId: merged.id })
            .where('id', '=', asset.physicalOriginalFileId)
            .execute();
        }
      } else if (asset.physicalOriginalFileId) {
        const conflict = await trx
          .selectFrom('physical_file')
          .select('id')
          .where('path', '=', previousPath)
          .where('id', '!=', asset.physicalOriginalFileId)
          .executeTakeFirst();
        if (!conflict) {
          await trx
            .updateTable('physical_file')
            .set({
              path: previousPath,
              ...(decision.previousChecksum ? { checksum: decision.previousChecksum } : {}),
              ...(confirmStepFacts?.priorPhysicalSize !== undefined
                ? { sizeInBytes: confirmStepFacts.priorPhysicalSize }
                : {}),
            })
            .where('id', '=', asset.physicalOriginalFileId)
            .where('path', '=', foundPath)
            .execute();
        }
      }

      const { rows: reopened } = await sql<{ id: string }>`
        UPDATE public.asset_health
        SET status = ${MediaHealthStatus.Missing},
            severity = ${MediaHealthSeverity.Warning},
            "originalPath" = ${previousPath},
            "resolvedAt" = NULL,
            "checkedAt" = now()
        WHERE "assetId" = ${asset.id}::uuid
          AND category = ${MediaHealthCategory.Missing}
        RETURNING id
      `.execute(trx);

      if (reopened.length > 0) {
        await trx
          .insertInto('asset_health_step')
          .values(
            reopened.map(({ id }) => ({
              healthId: id,
              assetId: asset.id,
              step: 'undone',
              outcome: 'info',
              facts: { was: 'same-photo' },
              undo: null,
            })),
          )
          .execute();
      }

      const nextOutcome = restoredAdded
        ? 'added'
        : ((decision.previousOutcome as 'needs' | 'left' | 'read') ?? 'needs');
      const nextReason = restoredAdded ? null : decision.previousReason;
      const nextAssetId = restoredAdded ? decision.mergedAssetId : null;
      const nextSteps: FoundFileStep[] = [
        ...(foundFile.steps ?? []),
        { step: 'undone', at: new Date().toISOString(), facts: { was: 'same-photo' } },
      ];
      await trx
        .updateTable('found_file')
        .set({
          outcome: nextOutcome as 'added' | 'needs',
          reason: nextReason,
          assetId: nextAssetId,
          previousPath: null,
          steps: sql<FoundFileStep[]>`${JSON.stringify(nextSteps)}::text::jsonb`,
          sortedAt: sql`now()`,
        })
        .where('id', '=', foundFile.id)
        .execute();

      await (trx as unknown as Kysely<SamePhotoDB>)
        .updateTable('same_photo_decision')
        .set({ undoneAt: sql`now()` })
        .where('id', '=', decision.id)
        .execute();

      return { ok: true as const };
    });
  }

  private async isAddedAssetBlockedInTrx(trx: Transaction<DB>, assetId: string, isFavorite: boolean): Promise<boolean> {
    if (isFavorite) {
      return true;
    }
    const { rows } = await sql<{ blocked: boolean }>`
      SELECT (
        EXISTS (
          SELECT 1 FROM public.album_asset aa
          INNER JOIN public.album al ON al.id = aa."albumId"
          WHERE aa."assetId" = ${assetId}::uuid AND al."deletedAt" IS NULL
        )
        OR EXISTS (SELECT 1 FROM public.asset_edit ae WHERE ae."assetId" = ${assetId}::uuid)
        OR EXISTS (SELECT 1 FROM public.asset_develop_revision dr WHERE dr."assetId" = ${assetId}::uuid)
      ) AS blocked
    `.execute(trx);
    return rows[0]?.blocked === true;
  }
}
