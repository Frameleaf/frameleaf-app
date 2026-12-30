import { Injectable } from '@nestjs/common';
import { Expression, Insertable, Kysely, Selectable, Transaction, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import type {
  FoundFileOutcome as SortedOutcome,
  FoundFileReason as SortedReason,
  FoundFileStep,
  FoundFileTable,
} from 'src/schema/tables/found-file.table.js';
import { AssetFileType, IntegrityReport, MediaHealthCategory } from 'src/enum.js';
import { DB } from 'src/schema/index.js';
import { asUuid } from 'src/utils/database.js';
import { normalizePhotoFileName } from 'src/utils/same-photo.js';

/**
 * FL-1537: `outcome` and `reason` are text columns, and these are the values the review adds to them.
 * They are declared here, not on the table: the table's file is part of the captured schema, and no
 * column changed. `left`: a person undid what was done, or chose to leave the file; it is not sorted
 * again while it stays the same file. `tidied`: a file Frameleaf makes itself, cleared (`preview`) or
 * joined to its photo (`sidecar`). `asked`: putting found photos back is switched off, so it waits.
 *
 * FL-1534: `read`: a search for a missing original read the file and its digests are kept, so no search
 * reads it again while it stays the same file. It has not been sorted, and no review lists it.
 */
export type FoundFileOutcome = SortedOutcome | 'left' | 'leftover' | 'tidied' | 'read';
export type FoundFileReason = SortedReason | 'asked' | 'preview' | 'sidecar';

export type FoundFile = Omit<Selectable<FoundFileTable>, 'outcome'> & { outcome: FoundFileOutcome };
export type FoundFileWrite = Omit<Insertable<FoundFileTable>, 'outcome'> & { outcome: FoundFileOutcome };
/** A found file as it was read, with what changes at every write of its row, whatever the row's time says. */
export type FoundFileRead = FoundFile & { revision: string };
/** A found file with the account it belongs to: its folder's, else its photo's. */
export type FoundFileListed = FoundFile & { effectiveOwnerId: string | null; revision?: string };

export type FoundFileFilter = {
  outcome: FoundFileOutcome;
  reason?: FoundFileReason;
  /** The account folder the files are in. */
  folder?: string;
  ownerId?: string;
  /** The id of the last file of the page before. */
  cursor?: string;
  size: number;
};

/**
 * The account folder a found file is in: everything up to the folder under `upload` or `library`.
 * ponytail: read from the path each time; store it in a column if the review ever gets slow.
 */
const accountFolder = sql<string | null>`substring(found_file."path" from '^(.*/(?:upload|library)/[^/]+)/')`;

/**
 * FL-2458: whether a file was left alone only because its account permanently deleted its photo, not at a person's
 * word about the file: it is never added by itself, but may go back under a photo that needs it later.
 */
export const isLeftAsDeleted = (file: Pick<FoundFile, 'outcome' | 'previousPath' | 'steps'>): boolean =>
  file.outcome === 'left' && !file.previousPath && file.steps.at(-1)?.step === 'was-deleted';

/**
 * FL-2458: SQL: a `found_file` is in no library, so it may go back under a photo that lost its original. The last
 * part is `isLeftAsDeleted`.
 */
export const isKnownCopy = sql<boolean>`(found_file.outcome IN ('read', 'spare', 'needs')
  OR (found_file.outcome = 'left' AND found_file."previousPath" IS NULL
    AND found_file.steps->-1->>'step' = 'was-deleted'))`;

/** FL-2458, FL-2463: SQL: a person undid putting a found file back under this photo, and has not chosen Try again since. */
export const putBackUndone = (assetId: Expression<unknown>) =>
  sql<boolean>`EXISTS (SELECT 1 FROM public.found_file undone
    WHERE undone.outcome = 'left' AND undone."previousPath" IS NOT NULL AND undone."assetId" = ${assetId}
      AND NOT EXISTS (SELECT 1 FROM public.asset_health retried
        WHERE retried."assetId" = ${assetId} AND retried.category = 'missing'
          AND retried."resolvedAt" IS NULL AND retried."dismissedAt" IS NULL
          AND (retried.evidence->>'retriedAt')::timestamptz > undone."sortedAt"))`;

/** FL-1532: what Frameleaf remembers about each file it found on the drive that no library lists. */
@Injectable()
export class FoundFileRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {}

  /** The files among `paths` that were read before. */
  getByPaths(paths: string[]): Promise<FoundFileRead[]> {
    if (paths.length === 0) {
      return Promise.resolve([]);
    }
    return this.db
      .selectFrom('found_file')
      .selectAll()
      .select(sql<string>`found_file.xmin::text`.as('revision'))
      .where(sql<boolean>`"path" = any(${paths}::text[])`)
      .execute() as Promise<FoundFileRead[]>;
  }

  /** FL-2458: the files with these contents that are in no library, as they were when they were read. */
  getByDigests(digests: Buffer[]): Promise<FoundFileRead[]> {
    if (digests.length === 0) {
      return Promise.resolve([]);
    }
    return this.db
      .selectFrom('found_file')
      .selectAll()
      .select(sql<string>`found_file.xmin::text`.as('revision'))
      .where((eb) => eb.or([eb('sha1', 'in', digests), eb('sha256', 'in', digests)]))
      .where(isKnownCopy)
      .orderBy('id')
      .execute() as Promise<FoundFileRead[]>;
  }

  /** FL-2458: whether a person undid putting a found file back under this photo. */
  async isPutBackUndone(assetId: string): Promise<boolean> {
    const { rows } = await sql<{ undone: boolean }>`
      SELECT ${putBackUndone(sql`${assetId}::uuid`)} AS undone`.execute(this.db);
    return rows[0].undone;
  }

  /** FL-2467: whether this found file is currently linked by an active Same Photo? confirmation. */
  async hasActiveSamePhotoConfirmation(foundFileId: string): Promise<boolean> {
    const { rows } = await sql<{ id: string }>`
      SELECT id FROM public.same_photo_decision
      WHERE "foundFileId" = ${foundFileId}::uuid
        AND decision = 'confirmed'
        AND "undoneAt" IS NULL
      LIMIT 1
    `.execute(this.db);
    return rows.length > 0;
  }

  /** FL-2466: the found file currently recorded as put back under this photo, if any. */
  getBackForAsset(assetId: string, transaction: Kysely<DB> = this.db): Promise<FoundFile | undefined> {
    return transaction
      .selectFrom('found_file')
      .selectAll()
      .where('assetId', '=', asUuid(assetId))
      .where('outcome', '=', 'back')
      .orderBy('id', 'desc')
      .executeTakeFirst() as Promise<FoundFile | undefined>;
  }

  /** FL-2466: Try again re-enables automatic recovery for this photo while the undone file stays Left Alone. */
  async clearPutBackUndone(assetId: string, transaction: Kysely<DB> = this.db): Promise<void> {
    await transaction
      .updateTable('found_file')
      .set({ previousPath: null })
      .where('assetId', '=', asUuid(assetId))
      .where('outcome', '=', 'left' as SortedOutcome)
      .where('previousPath', 'is not', null)
      .execute();
  }

  /** FL-2458: what is written with `run`'s transaction is written all together, or not at all when it throws. */
  transaction<T>(run: (trx: Transaction<DB>) => Promise<T>): Promise<T> {
    return this.db.transaction().execute(run);
  }

  /** What was learned about the file at this path replaces what was known about it; in the caller's transaction, if any. */
  async upsert(file: FoundFileWrite, transaction: Kysely<DB> = this.db): Promise<void> {
    await this.write(file, transaction).execute();
  }

  /**
   * FL-2458: as `upsert`, for a sort that read `known` about the file before it began. When a fix put the file back
   * under a photo since, that row stays, for its Undo, and so does a person's Undo or choice to leave the file.
   * Whether the row was written.
   */
  async upsertSorted(
    file: FoundFileWrite,
    known: { revision?: string } | undefined,
    transaction: Kysely<DB> = this.db,
  ): Promise<boolean> {
    const written = await this.write(file, transaction, known?.revision ?? 'new')
      .returning('id')
      .executeTakeFirst();
    return written !== undefined;
  }

  /** With `read` a file that was put back or left alone keeps its row, unless it is the row of that revision. */
  private write(file: FoundFileWrite, db: Kysely<DB>, read?: string) {
    // A JSON array has to be sent as JSON text: the driver would send a JavaScript array as a Postgres
    // array, and JSON cast straight to jsonb would be stored as one JSON string (see jsonb-cast.spec.ts).
    const row = {
      ...(file as Insertable<FoundFileTable>),
      normalizedName: file.normalizedName ?? normalizePhotoFileName(file.path),
      steps: sql<FoundFileStep[]>`${JSON.stringify(file.steps ?? [])}::text::jsonb`,
    };
    const { path: _path, ...changes } = row;
    return db
      .insertInto('found_file')
      .values(row)
      .onConflict((oc) => {
        const update = oc.column('path').doUpdateSet({ ...changes, sortedAt: sql`now()` });
        return read
          ? update.where(sql<boolean>`found_file.outcome NOT IN ('back', 'left') OR found_file.xmin::text = ${read}`)
          : update;
      });
  }

  /**
   * FL-1534: keep the digests a search just read from this file. A file that is already remembered as it
   * is now (same size, same modified time) keeps its row, with what was done with it; one that changed
   * since starts again as only read. FL-2458: an account's file with the same contents keeps its row too,
   * so whose it is is never forgotten.
   */
  async remember(file: { path: string; sizeInBytes: number; modifiedAt: Date; sha1: Buffer; sha256: Buffer }) {
    await this.keepAsModified(file);
    const outcome: FoundFileOutcome = 'read';
    const normalizedName = normalizePhotoFileName(file.path);
    await sql`
      INSERT INTO found_file ("path", "sizeInBytes", "modifiedAt", sha1, sha256, outcome, "normalizedName")
      VALUES (${file.path}, ${file.sizeInBytes}, ${file.modifiedAt}, ${file.sha1}, ${file.sha256}, ${outcome}, ${normalizedName})
      ON CONFLICT ("path") DO UPDATE SET
        "sizeInBytes" = excluded."sizeInBytes", "modifiedAt" = excluded."modifiedAt",
        sha1 = excluded.sha1, sha256 = excluded.sha256, outcome = excluded.outcome,
        "normalizedName" = excluded."normalizedName",
        reason = NULL, "ownerId" = NULL, "assetId" = NULL, "previousPath" = NULL,
        steps = DEFAULT, "sortedAt" = now()
      WHERE found_file."sizeInBytes" <> excluded."sizeInBytes" OR found_file."modifiedAt" <> excluded."modifiedAt"
    `.execute(this.db);
  }

  /**
   * FL-2458: an account's file that was read again and has the same contents: only its modified time is new, so
   * the row stays what it was and speaks for the file as it is now. Any other file's row is not changed.
   */
  async keepAsModified({ path, sha256, modifiedAt }: { path: string; sha256: Buffer; modifiedAt: Date }) {
    await this.db
      .updateTable('found_file')
      .set({ modifiedAt })
      .where('path', '=', path)
      .where('sha256', '=', sha256)
      .where('ownerId', 'is not', null)
      .execute();
  }

  private listed() {
    return this.db
      .selectFrom('found_file')
      .leftJoin('asset', 'asset.id', 'found_file.assetId')
      .selectAll('found_file')
      .select(sql<string>`found_file.xmin::text`.as('revision'))
      .select((eb) => eb.fn.coalesce('found_file.ownerId', 'asset.ownerId').as('effectiveOwnerId'));
  }

  /** FL-1537: one found file. */
  get(id: string): Promise<FoundFileListed | undefined> {
    return this.listed().where('found_file.id', '=', asUuid(id)).executeTakeFirst() as Promise<
      FoundFileListed | undefined
    >;
  }

  /** FL-2458: the account the file at this path belongs to, as far as it was found and is recorded. */
  async getOwnerByPath(path: string): Promise<string | null> {
    const file = await this.listed().where('found_file.path', '=', path).executeTakeFirst();
    return file?.effectiveOwnerId ?? null;
  }

  /** FL-2468: the accounts recorded for these paths, for the older file lists. */
  async getOwnersByPaths(paths: string[]): Promise<Map<string, string>> {
    if (paths.length === 0) {
      return new Map();
    }
    const rows = await this.listed()
      .where(sql<boolean>`found_file."path" = any(${paths}::text[])`)
      .execute();
    const owners = new Map<string, string>();
    for (const row of rows) {
      if (row.effectiveOwnerId) {
        owners.set(row.path, row.effectiveOwnerId);
      }
    }
    return owners;
  }

  /** FL-1537: a page of the found files with one outcome, oldest first. */
  list({ outcome, reason, folder, ownerId, cursor, size }: FoundFileFilter): Promise<FoundFileListed[]> {
    return this.listed()
      .where('found_file.outcome', '=', outcome as SortedOutcome)
      .$if(!!reason, (qb) => qb.where('found_file.reason', '=', reason!))
      .$if(!!ownerId, (qb) => qb.where('found_file.ownerId', '=', asUuid(ownerId!)))
      .$if(!!folder, (qb) => qb.where(sql<boolean>`starts_with(found_file."path", ${folder + '/'})`))
      .$if(!!cursor, (qb) => qb.where('found_file.id', '>', asUuid(cursor!)))
      .orderBy('found_file.id')
      .limit(size)
      .execute() as Promise<FoundFileListed[]>;
  }

  /** FL-1537: how many files, and how many bytes, each outcome and reason holds. */
  async counts(): Promise<{ outcome: string; reason: string | null; count: number; sizeInBytes: number }[]> {
    const rows = await this.db
      .selectFrom('found_file')
      .select(['outcome', 'reason'])
      .select((eb) => [
        eb.fn.countAll<string>().as('count'),
        eb.fn.coalesce(eb.fn.sum<string>('sizeInBytes'), sql.lit('0')).as('sizeInBytes'),
      ])
      .groupBy(['outcome', 'reason'])
      .execute();
    return rows.map((row) => ({ ...row, count: Number(row.count), sizeInBytes: Number(row.sizeInBytes) }));
  }

  /**
   * FL-1537: the files waiting for a person, as the groups one decision covers: the files in one folder
   * no account uses, or the files of one account for one reason.
   */
  async needsGroups(): Promise<
    { reason: string | null; ownerId: string | null; folder: string | null; count: number; sizeInBytes: number }[]
  > {
    const folder = sql<string | null>`CASE WHEN found_file."ownerId" IS NULL THEN ${accountFolder} END`;
    const rows = await this.db
      .selectFrom('found_file')
      .select(['reason', 'ownerId'])
      .select(folder.as('folder'))
      .select((eb) => [
        eb.fn.countAll<string>().as('count'),
        eb.fn.coalesce(eb.fn.sum<string>('sizeInBytes'), sql.lit('0')).as('sizeInBytes'),
      ])
      .where('outcome', '=', 'needs')
      .groupBy(['reason', 'ownerId', folder])
      .orderBy(sql`count(*)`, 'desc')
      .limit(200)
      .execute();
    return rows.map((row) => ({ ...row, count: Number(row.count), sizeInBytes: Number(row.sizeInBytes) }));
  }

  /** FL-1537: the file is forgotten: it was deleted, at a person's word; in the caller's transaction, if any. */
  async delete(id: string, transaction: Kysely<DB> = this.db): Promise<void> {
    await transaction.deleteFrom('found_file').where('id', '=', asUuid(id)).execute();
  }

  /** FL-2468: forget rows for these paths (optionally only those with one outcome). */
  async deleteByPaths(paths: string[], outcome?: FoundFileOutcome): Promise<void> {
    if (paths.length === 0) {
      return;
    }
    await this.db
      .deleteFrom('found_file')
      .where(sql<boolean>`"path" = any(${paths}::text[])`)
      .$if(outcome !== undefined, (qb) => qb.where('outcome', '=', outcome as SortedOutcome))
      .execute();
  }

  /** FL-1537: which of these photos are still in a library (in the Trash counts). */
  async existingAssetIds(ids: string[]): Promise<Set<string>> {
    if (ids.length === 0) {
      return new Set();
    }
    const rows = await this.db
      .selectFrom('asset')
      .select('id')
      .where(sql<boolean>`"id" = any(${ids}::uuid[])`)
      .execute();
    return new Set(rows.map(({ id }) => id));
  }

  /**
   * FL-2458: which of these photos have a missing or damaged original on record, from either check. What
   * Frameleaf made from such a photo may be all there is left of it, also once a person dismissed the problem.
   */
  async troubledAssetIds(ids: string[]): Promise<Set<string>> {
    if (ids.length === 0) {
      return new Set();
    }
    const rows = await this.db
      .selectFrom('asset_health')
      .select('assetId')
      .where(sql<boolean>`"assetId" = any(${ids}::uuid[])`)
      .where('category', 'in', [MediaHealthCategory.Missing, MediaHealthCategory.Corrupt])
      .where('resolvedAt', 'is', null)
      .union(
        this.db
          .selectFrom('integrity_report')
          .select((eb) => eb.ref('assetId').$notNull().as('assetId'))
          .where(sql<boolean>`"assetId" = any(${ids}::uuid[])`)
          .where('type', 'in', [IntegrityReport.MissingFile, IntegrityReport.ChecksumFail]),
      )
      .execute();
    return new Set(rows.map(({ assetId }) => assetId));
  }

  /** FL-1537: the photos kept at these paths that have no XMP file of their own yet. */
  assetsWithoutSidecar(originalPaths: string[]): Promise<{ id: string; originalPath: string }[]> {
    if (originalPaths.length === 0) {
      return Promise.resolve([]);
    }
    return this.db
      .selectFrom('asset')
      .select(['asset.id', 'asset.originalPath'])
      .where('asset.originalPath', 'in', originalPaths)
      .where('asset.deletedAt', 'is', null)
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('asset_file')
              .select('asset_file.id')
              .whereRef('asset_file.assetId', '=', 'asset.id')
              .where('asset_file.type', '=', AssetFileType.Sidecar),
          ),
        ),
      )
      .execute();
  }

  /**
   * FL-1579: the photos whose file is one of `stems` plus a photo or video ending (`…/photo` for
   * `…/photo.jpg`), each with the stem it matched and whether it has an XMP file of its own. For an XMP
   * named `photo.xmp`, which says nothing of its photo's ending.
   *
   * ponytail: every stem is tried with every ending as an exact path, because the only index on
   * `asset."originalPath"` is a plain btree, which a search by the start of a path cannot use under the
   * database's collation. That is stems × endings index lookups per call (about 100,000 for 500 stems),
   * so callers send a few hundred stems at a time; and an ending written in mixed case (`.Jpg`) is not
   * found. A `text_pattern_ops` index on the path would lift both, at the price of a schema change.
   */
  async assetsNamed(
    stems: string[],
    endings: string[],
  ): Promise<{ id: string; originalPath: string; stem: string; hasSidecar: boolean }[]> {
    if (stems.length === 0 || endings.length === 0) {
      return [];
    }
    const { rows } = await sql<{ id: string; originalPath: string; stem: string; hasSidecar: boolean }>`
      SELECT a.id, a."originalPath", s.stem,
        EXISTS (
          SELECT 1 FROM asset_file f WHERE f."assetId" = a.id AND f.type = ${AssetFileType.Sidecar}
        ) AS "hasSidecar"
      FROM unnest(${stems}::text[]) AS s(stem)
      CROSS JOIN unnest(${endings}::text[]) AS e(ending)
      JOIN asset a ON a."originalPath" = s.stem || e.ending
      WHERE a."deletedAt" IS NULL`.execute(this.db);
    return rows;
  }

  /**
   * FL-2468: which of these original paths belong to any photo in a library (Trash and missing included).
   * Used to decide whether `photo.jpg.xmp` is unmatched.
   */
  async anyAssetsAtPaths(originalPaths: string[]): Promise<Set<string>> {
    if (originalPaths.length === 0) {
      return new Set();
    }
    const rows = await this.db
      .selectFrom('asset')
      .select('originalPath')
      .where(sql<boolean>`"originalPath" = any(${originalPaths}::text[])`)
      .execute();
    return new Set(rows.map(({ originalPath }) => originalPath));
  }

  /**
   * FL-2468: which of `stems` match any photo in a library (Trash and missing included) with any asset ending.
   * Used to decide whether `photo.xmp` is unmatched.
   */
  async anyAssetsNamed(stems: string[], endings: string[]): Promise<Set<string>> {
    if (stems.length === 0 || endings.length === 0) {
      return new Set();
    }
    const { rows } = await sql<{ stem: string }>`
      SELECT DISTINCT s.stem
      FROM unnest(${stems}::text[]) AS s(stem)
      CROSS JOIN unnest(${endings}::text[]) AS e(ending)
      JOIN asset a ON a."originalPath" = s.stem || e.ending`.execute(this.db);
    return new Set(rows.map(({ stem }) => stem));
  }
}
