import { BadRequestException, ConflictException, HttpStatus, Injectable } from '@nestjs/common';
import { Kysely, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { stat } from 'node:fs/promises';
import type { BatchReturnAdmission } from 'src/repositories/develop-batch.repository.js';
import {
  type AssetDevelopRecipe,
  AssetDevelopRevisionKind,
  AssetDevelopRevisionStatus,
} from 'src/dtos/asset-develop.dto.js';
import { MediaOperationKind, Permission } from 'src/enum.js';
import { publicationDatabase, publicationTransaction } from 'src/queue/transaction.js';
import { countPathReferences, lockFilePath } from 'src/repositories/physical-file.repository.js';
import { DB } from 'src/schema/index.js';
import { liveBatchGrant } from 'src/utils/develop-batch-grant.js';
import { assertRenderableDevelopRecipe, developEnvelope, preserveDevelopEnvelope } from 'src/utils/develop-envelope.js';
import { hdrRecipeFor } from 'src/utils/develop-hdr-upgrade.js';
import { developRenderArtifacts } from 'src/utils/develop-recipe.js';
import {
  DEVELOP_RENDER_LEASE_MS,
  MEDIA_OPERATION_LEASE_EXPIRED,
  TERMINAL_MEDIA_OPERATION_STATUSES,
} from 'src/utils/media-operation.js';
import { applySavedDevelop } from 'src/utils/saved-develop.js';

export type AssetDevelopRevision = {
  id: string;
  assetId: string;
  ownerId: string;
  revision: number;
  recipeVersion: number;
  recipe: AssetDevelopRecipe;
  label: string | null;
  status: AssetDevelopRevisionStatus;
  progress: number;
  cancelRequested: boolean;
  error: string | null;
  rendererVersion: string | null;
  masterPath: string | null;
  previewPath: string | null;
  hdrMasterPath?: string | null;
  hdrPreviewPath?: string | null;
  hdrRenditionChecksum?: Buffer | null;
  /** FL-2104: the small thumbnail of this version and its thumbhash; null until made. */
  thumbnailPath?: string | null;
  thumbhash?: Buffer | null;
  width: number | null;
  height: number | null;
  isCurrent: boolean;
  kind: AssetDevelopRevisionKind;
  sourceAssetId?: string | null;
  sourceChecksum: Buffer | null;
  renditionChecksum: Buffer | null;
  exportId: string | null;
  fileName: string | null;
  software: string | null;
  attempts: number;
  batchChargedBytes?: number;
  styleBatchId?: string | null;
  createdAt: Date;
  updatedAt: Date;
  renderedAt: Date | null;
};
export type AssetDevelopRevisionUpdate = Partial<
  Pick<
    AssetDevelopRevision,
    | 'status'
    | 'progress'
    | 'cancelRequested'
    | 'error'
    | 'rendererVersion'
    | 'masterPath'
    | 'previewPath'
    | 'hdrMasterPath'
    | 'hdrPreviewPath'
    | 'hdrRenditionChecksum'
    | 'thumbnailPath'
    | 'thumbhash'
    | 'width'
    | 'height'
    | 'renderedAt'
    | 'sourceAssetId'
    | 'sourceChecksum'
    | 'renditionChecksum'
    | 'attempts'
  >
>;
export class BatchDevelopCancelled extends Error {}

/** FL-871: what a generative edit asked for and, once its master arrived, what made it. */
export type AssetGenerativeEdit = {
  id: string;
  assetId: string;
  ownerId: string;
  revisionId: string;
  mode: string;
  prompt: string;
  params: Record<string, unknown>;
  seed: number;
  model: string | null;
  destination: string | null;
  referenceAssetId: string | null;
  createdAt: Date;
  /** FL-1903: set while the try is unsaved; null once saved (and for edits from before the mark existed). */
  unsavedAt: Date | null;
  /** FL-1903: the working version from before its session's first try; null is the original. */
  baselineRevisionId: string | null;
};
const TABLE = sql`public.asset_develop_revision`;
const ARTIFACTS = sql`public.asset_develop_artifact`;
const GENERATIVE = sql`public.asset_generative_edit`;
const GENERATIVE_MASK_LOCK = 'asset_generative_edit:masks';
/** FL-233: the artifact ids a recipe's masks and Clean Up name (whether or not they render). */
const referencedArtifacts = (recipe: AssetDevelopRecipe): string[] => {
  const ids = new Set<string>();
  const value = recipe as {
    masks?: unknown;
    cleanup?: unknown;
  };
  for (const [list, key] of [
    [value.masks, 'artifact'],
    [value.cleanup, 'fill'],
  ] as const) {
    for (const item of Array.isArray(list) ? list : []) {
      const id = item && typeof item === 'object' ? (item as Record<string, unknown>)[key] : undefined;
      if (typeof id === 'string' && /^[0-9a-f]{64}$/.test(id)) {
        ids.add(id);
      }
    }
  }
  return [...ids];
};
/** FL-233: a photo keeps at most this many develop artifacts. */
export const DEVELOP_ARTIFACT_PER_ASSET = 64;
/** FL-233: a stored develop artifact (fork migration 0000000000212). */
export type AssetDevelopArtifact = {
  assetId: string;
  id: string;
  ownerId: string;
  kind: 'mask' | 'fill';
  path: string;
  bytes: number;
  width: number;
  height: number;
  createdAt: Date;
};
/**
 * Storage for still-image develop revisions (FL-113). Rows are append-only history: a new
 * save always creates the next revision number, revert only moves the `isCurrent` flag, and
 * nothing here ever points at the original file.
 */
@Injectable()
export class AssetDevelopRepository {
  constructor(
    @InjectKysely()
    private db: Kysely<DB>,
  ) {
    this.db = publicationDatabase(db);
  }
  /** Includes photo, video, reset and external revisions: an unedited current copy may still have history. */
  async getAssetIdsWithHistory(assetIds: string[]): Promise<Set<string>> {
    if (assetIds.length === 0) return new Set();
    const { rows } = await sql<{ assetId: string }>`
      SELECT DISTINCT "assetId" FROM ${TABLE} WHERE "assetId" = ANY(${assetIds}::uuid[])
      UNION SELECT "assetId" FROM public.video_edit_version WHERE "assetId" = ANY(${assetIds}::uuid[])
    `.execute(this.db);
    return new Set(rows.map(({ assetId }) => assetId));
  }
  async listByAsset(assetId: string): Promise<AssetDevelopRevision[]> {
    const { rows } = await sql<AssetDevelopRevision>`
      SELECT * FROM ${TABLE} WHERE "assetId" = ${assetId}::uuid ORDER BY revision DESC
    `.execute(this.db);
    return rows;
  }
  async get(id: string): Promise<AssetDevelopRevision | undefined> {
    const { rows } = await sql<AssetDevelopRevision>`SELECT * FROM ${TABLE} WHERE id = ${id}::uuid`.execute(this.db);
    return rows[0];
  }
  async getCurrent(assetId: string): Promise<AssetDevelopRevision | undefined> {
    const { rows } = await sql<AssetDevelopRevision>`
      SELECT * FROM ${TABLE} WHERE "assetId" = ${assetId}::uuid AND "isCurrent" LIMIT 1
    `.execute(this.db);
    return rows[0];
  }
  /**
   * FL-871: record a generative edit, with the masks it names checked in the same transaction. The artifact cleanup
   * takes the same lock exclusively before it looks, so either it ran first (and a released mask makes this answer
   * undefined) or it runs after and sees the edit that keeps them.
   */
  async createGenerativeEdit(
    input: Omit<
      AssetGenerativeEdit,
      'id' | 'model' | 'destination' | 'createdAt' | 'unsavedAt' | 'baselineRevisionId'
    > & {
      /** FL-906: `cloud` for an edit Frameleaf Cloud makes, set when it is asked for; the local worker sets its own. */
      destination?: string | null;
    },
    masks: string[],
  ): Promise<AssetGenerativeEdit | undefined> {
    return this.db.transaction().execute(async (trx) => {
      if (masks.length > 0) {
        await sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${GENERATIVE_MASK_LOCK}, 0))`.execute(trx);
        const { rows: found } = await sql<{ id: string }>`
          SELECT id FROM ${ARTIFACTS} WHERE "assetId" = ${input.assetId}::uuid AND kind = 'mask'
            AND id IN (${sql.join(masks)})
        `.execute(trx);
        if (found.length !== new Set(masks).size) return;
      }
      // FL-1903: unsaved from the start, with the working version from before its session's first try: the one
      // current now, or, while an unsaved try is current (a later try of the same session), that try's baseline
      const { rows } = await sql<AssetGenerativeEdit>`
        WITH current AS (
          SELECT r.id, g."unsavedAt", g."baselineRevisionId" FROM ${TABLE} r
            LEFT JOIN ${GENERATIVE} g ON g."revisionId" = r.id
          WHERE r."assetId" = ${input.assetId}::uuid AND r."isCurrent"
        )
        INSERT INTO ${GENERATIVE} ("assetId", "ownerId", "revisionId", mode, prompt, params, seed, "referenceAssetId",
          destination, "unsavedAt", "baselineRevisionId")
        VALUES (${input.assetId}::uuid, ${input.ownerId}::uuid, ${input.revisionId}::uuid, ${input.mode}, ${input.prompt},
          ${JSON.stringify(input.params)}::text::jsonb, ${input.seed}, ${input.referenceAssetId}::uuid,
          ${input.destination ?? null}, now(),
          (SELECT CASE WHEN "unsavedAt" IS NULL THEN id ELSE "baselineRevisionId" END FROM current))
        RETURNING *
      `.execute(trx);
      return rows[0];
    });
  }
  async getGenerativeEdit(id: string): Promise<AssetGenerativeEdit | undefined> {
    const { rows } = await sql<AssetGenerativeEdit>`SELECT * FROM ${GENERATIVE} WHERE id = ${id}::uuid`.execute(
      this.db,
    );
    return rows[0];
  }
  async getGenerativeEditOfRevision(revisionId: string): Promise<AssetGenerativeEdit | undefined> {
    const { rows } = await sql<AssetGenerativeEdit>`
      SELECT * FROM ${GENERATIVE} WHERE "revisionId" = ${revisionId}::uuid
    `.execute(this.db);
    return rows[0];
  }
  async getGenerativeEdits(assetId: string): Promise<AssetGenerativeEdit[]> {
    const { rows } = await sql<AssetGenerativeEdit>`
      SELECT * FROM ${GENERATIVE} WHERE "assetId" = ${assetId}::uuid ORDER BY "createdAt" DESC
    `.execute(this.db);
    return rows;
  }
  /**
   * FL-871: attach a generated master to its version and record what made it, together, in one statement that also
   * checks the attempt still holds the render (`attempts` is its number; a newer attempt raises it) and the edit is
   * not cancelled. `attached`: it is the version's master. `taken`: another attempt attached one first, while this one
   * still holds the render. `stale`: this attempt lost the render or the edit was cancelled.
   */
  async attachGenerativeMaster(input: {
    revisionId: string;
    attempt: number;
    editId: string;
    masterPath: string;
    renditionChecksum: Buffer;
    model: string;
    destination: string;
  }): Promise<'attached' | 'taken' | 'stale'> {
    return this.db.transaction().execute(async (trx) => {
      const { rows } = await sql<{ id: string }>`
        UPDATE ${TABLE} SET "masterPath" = ${input.masterPath}, "renditionChecksum" = ${input.renditionChecksum},
          "updatedAt" = now()
        WHERE id = ${input.revisionId}::uuid AND "masterPath" IS NULL AND status = ${AssetDevelopRevisionStatus.Rendering}
          AND attempts = ${input.attempt} AND NOT "cancelRequested"
        RETURNING id
      `.execute(trx);
      if (rows.length === 0) {
        const { rows: held } = await sql<{ id: string }>`
          SELECT id FROM ${TABLE} WHERE id = ${input.revisionId}::uuid AND "masterPath" IS NOT NULL
            AND status = ${AssetDevelopRevisionStatus.Rendering} AND attempts = ${input.attempt} AND NOT "cancelRequested"
        `.execute(trx);
        return held.length > 0 ? 'taken' : 'stale';
      }
      await sql`UPDATE ${GENERATIVE} SET model = ${input.model}, destination = ${input.destination}
        WHERE id = ${input.editId}::uuid`.execute(trx);
      return 'attached';
    });
  }
  /**
   * FL-906: attach the master Frameleaf Cloud made to its version and queue the version for its preview, in the
   * transaction that completes the Cloud job. Only while the version still waits for it (saved, no master, not
   * cancelled); false otherwise, and the file is then the caller's to remove.
   */
  async attachCloudGenerativeMaster(
    input: { revisionId: string; editId: string; masterPath: string; renditionChecksum: Buffer; model: string },
    db: Kysely<DB> = this.db,
  ): Promise<boolean> {
    const { rows } = await sql<{ id: string }>`
      UPDATE ${TABLE} SET "masterPath" = ${input.masterPath}, "renditionChecksum" = ${input.renditionChecksum},
        status = ${AssetDevelopRevisionStatus.Queued}, progress = 0, error = NULL, attempts = 0, "updatedAt" = now()
      WHERE id = ${input.revisionId}::uuid AND "masterPath" IS NULL AND status = ${AssetDevelopRevisionStatus.Saved}
        AND NOT "cancelRequested"
      RETURNING id
    `.execute(db);
    if (rows.length === 0) return false;
    await sql`UPDATE ${GENERATIVE} SET model = ${input.model}, destination = 'cloud'
      WHERE id = ${input.editId}::uuid`.execute(db);
    return true;
  }
  /**
   * FL-906: a Cloud generative edit that ended without a master: failed (with why) or cancelled. Only a version that
   * still waits for its master changes.
   */
  async settleCloudGenerative(
    revisionId: string,
    status: AssetDevelopRevisionStatus.Failed | AssetDevelopRevisionStatus.Cancelled,
    error: string | null,
  ): Promise<boolean> {
    const { rows } = await sql<{ id: string }>`
      UPDATE ${TABLE} SET status = ${status}, error = ${error}, progress = 0,
        "cancelRequested" = ${status === AssetDevelopRevisionStatus.Cancelled}, "updatedAt" = now()
      WHERE id = ${revisionId}::uuid AND status = ${AssetDevelopRevisionStatus.Saved} AND "masterPath" IS NULL
      RETURNING id
    `.execute(this.db);
    return rows.length > 0;
  }
  /**
   * FL-945: remove a generative try the person discarded: the edit and its version, together, only while the version
   * is not the working one and nothing is making it (rendered, failed or cancelled). Waits for the photo's version
   * changes (`setCurrent`), so a Revert to this try either happens first, and the try stays, or finds it gone. Its
   * files are queued for deletion in the same transaction, holding their path locks (FL-169): a failure to queue keeps
   * the try for another attempt. Answers the files it released, or null when it may not be removed now.
   */
  async deleteGenerativeTry(
    assetId: string,
    revisionId: string,
    queue: (files: string[]) => Promise<void>,
  ): Promise<string[] | 'missing' | 'in-use'> {
    return this.db.transaction().execute(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`asset_develop_revision:${assetId}`},0))`.execute(trx);
      return this.deleteGenerativeTryIn(trx, assetId, revisionId, queue);
    });
  }
  /** `deleteGenerativeTry` inside a transaction that already holds the photo's version lock. */
  private async deleteGenerativeTryIn(
    trx: Kysely<DB>,
    assetId: string,
    revisionId: string,
    queue: (files: string[]) => Promise<void>,
  ): Promise<string[] | 'missing' | 'in-use'> {
    const { rows } = await sql<
      Pick<AssetDevelopRevision, 'masterPath' | 'previewPath' | 'hdrMasterPath' | 'hdrPreviewPath' | 'thumbnailPath'>
    >`
      DELETE FROM ${TABLE} WHERE id = ${revisionId}::uuid AND "assetId" = ${assetId}::uuid AND NOT "isCurrent"
        AND status IN (${AssetDevelopRevisionStatus.Rendered}, ${AssetDevelopRevisionStatus.Failed},
          ${AssetDevelopRevisionStatus.Cancelled})
        AND EXISTS (SELECT 1 FROM ${GENERATIVE} WHERE "revisionId" = ${revisionId}::uuid)
      RETURNING "masterPath", "previewPath", "hdrMasterPath", "hdrPreviewPath", "thumbnailPath"
    `.execute(trx);
    if (rows.length === 0) {
      // under the lock: a try removed meanwhile is gone, one that is current or still being made is in use
      const { rows: left } = await sql`
        SELECT 1 FROM ${TABLE} WHERE id = ${revisionId}::uuid AND "assetId" = ${assetId}::uuid
      `.execute(trx);
      return left.length > 0 ? 'in-use' : 'missing';
    }
    await sql`DELETE FROM ${GENERATIVE} WHERE "revisionId" = ${revisionId}::uuid`.execute(trx);
    const row = rows[0];
    const files = [
      ...new Set([row.masterPath, row.previewPath, row.hdrMasterPath, row.hdrPreviewPath, row.thumbnailPath]),
    ]
      .filter((file): file is string => !!file)
      .toSorted();
    if (files.length > 0) {
      for (const file of files) await lockFilePath(trx, file);
      await queue(files);
    }
    return files;
  }
  /**
   * FL-1903: photos whose unsaved generative tries were all asked for before `before` (none newer, so no session is
   * still trying), oldest first, at most `limit`.
   */
  async getAbandonedGenerativeAssets(before: Date, limit: number): Promise<string[]> {
    const { rows } = await sql<{ assetId: string }>`
      SELECT "assetId" FROM ${GENERATIVE} WHERE "unsavedAt" IS NOT NULL
      GROUP BY "assetId" HAVING max("unsavedAt") < ${before}
      ORDER BY min("unsavedAt") LIMIT ${limit}
    `.execute(this.db);
    return rows.map(({ assetId }) => assetId);
  }
  /**
   * FL-1903: remove a photo's unsaved tries left since before `before`, in one transaction under its version lock, so
   * a Save in between is seen: only tries still unsaved count, and none if any is newer (a session is trying again).
   * While one of them is the working version, that try's baseline goes back first (the original when the baseline is
   * gone or not rendered); a version made current elsewhere stays. A try still being made stays for a later pass.
   */
  async removeAbandonedGenerativeTries(
    assetId: string,
    before: Date,
    queue: (files: string[]) => Promise<void>,
  ): Promise<{ changed: boolean; removed: number }> {
    return this.db.transaction().execute(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`asset_develop_revision:${assetId}`},0))`.execute(trx);
      const { rows: tries } = await sql<{
        revisionId: string;
        baselineRevisionId: string | null;
        unsavedAt: Date;
        isCurrent: boolean | null;
        destination: string | null;
      }>`
        SELECT g."revisionId", g."baselineRevisionId", g."unsavedAt", r."isCurrent", g.destination
        FROM ${GENERATIVE} g
          LEFT JOIN ${TABLE} r ON r.id = g."revisionId"
        WHERE g."assetId" = ${assetId}::uuid AND g."unsavedAt" IS NOT NULL
      `.execute(trx);
      if (tries.length === 0 || tries.some(({ unsavedAt }) => new Date(unsavedAt) >= before)) {
        return { changed: false, removed: 0 };
      }
      const ids = tries.map(({ revisionId }) => revisionId);
      const current = tries.find(({ isCurrent }) => isCurrent);
      let changed = false;
      if (current) {
        let result = await this.setCurrentIn(trx, assetId, current.baselineRevisionId, ids);
        if (result === false || result === 'not-rendered') {
          result = await this.setCurrentIn(trx, assetId, null, ids);
        }
        changed = result === true;
      }
      let removed = 0;
      for (const { revisionId, destination } of tries) {
        const files = await this.deleteGenerativeTryIn(trx, assetId, revisionId, queue);
        if (Array.isArray(files)) {
          removed += 1;
        } else if (files === 'in-use' && destination !== 'cloud') {
          // a try made here whose render was never queued (its queueing and its removal both failed) waits as a saved
          // version with nothing to make it: it goes now. Queued work, and Frameleaf Cloud tries, which wait saved
          // until Cloud's result arrives, stay.
          const { rows: unqueued } = await sql`
            DELETE FROM ${TABLE} WHERE id = ${revisionId}::uuid AND status = ${AssetDevelopRevisionStatus.Saved}
              AND NOT "isCurrent" AND "masterPath" IS NULL RETURNING id
          `.execute(trx);
          if (unqueued.length > 0) {
            await sql`DELETE FROM ${GENERATIVE} WHERE "revisionId" = ${revisionId}::uuid`.execute(trx);
            removed += 1;
          }
        } else if (files === 'missing') {
          // its version is gone already: the request left behind goes too, or every pass would see it again
          await sql`DELETE FROM ${GENERATIVE} WHERE "revisionId" = ${revisionId}::uuid`.execute(trx);
        }
      }
      return { changed, removed };
    });
  }
  /** FL-871: a version saved for a generative edit whose request could not be recorded; nothing refers to it yet. */
  async discardUnstartedRevision(id: string): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      // FL-1903: only a version still waiting unqueued goes, with its request; one queued meanwhile keeps both
      const { rows } =
        await sql`DELETE FROM ${TABLE} WHERE id = ${id}::uuid AND status = ${AssetDevelopRevisionStatus.Saved}
        AND NOT "isCurrent" AND "masterPath" IS NULL RETURNING id`.execute(trx);
      const { rows: version } = await sql`SELECT 1 FROM ${TABLE} WHERE id = ${id}::uuid`.execute(trx);
      if (rows.length > 0 || version.length === 0) {
        await sql`DELETE FROM ${GENERATIVE} WHERE "revisionId" = ${id}::uuid`.execute(trx);
      }
    });
  }
  /**
   * FL-871: clear a cancelled generative version's master, only while it is still cancelled, not current and still
   * holds that file; `true` when it did, and the file is then the caller's to remove.
   */
  async clearCancelledGenerativeMaster(id: string, masterPath: string): Promise<boolean> {
    const { rows } = await sql<{ id: string }>`
      UPDATE ${TABLE} SET "masterPath" = NULL, "renditionChecksum" = NULL, "updatedAt" = now()
      WHERE id = ${id}::uuid AND "masterPath" = ${masterPath} AND status = ${AssetDevelopRevisionStatus.Cancelled}
        AND NOT "isCurrent"
      RETURNING id
    `.execute(this.db);
    return rows.length > 0;
  }
  /** Inserts the next revision for the asset; the number is assigned inside the statement. */
  async create(input: {
    assetId: string;
    ownerId: string;
    recipe: AssetDevelopRecipe;
    recipeVersion: number;
    sourceRevisionId?: string;
    /** FL-431: undefined skips the check; null expects no current revision. */
    expectedCurrentRevisionId?: string | null;
    replaceRecipe?: boolean;
    /** The photo is HDR: a stored version 1 source is carried to HDR before its envelope is preserved. */
    hdrSource?: boolean;
    requireRenderable?: boolean;
    label: string | null;
    status: AssetDevelopRevisionStatus;
    kind?: AssetDevelopRevisionKind;
    sourceChecksum?: Buffer | null;
    renditionChecksum?: Buffer | null;
    exportId?: string | null;
    fileName?: string | null;
    software?: string | null;
    masterPath?: string | null;
    batchReturn?: BatchReturnAdmission;
    styleBatchId?: string;
    importChecksum?: string;
  }): Promise<AssetDevelopRevision> {
    // Serialised per asset: two saves racing for the same next number would otherwise collide on
    // the (assetId, revision) unique key and one of them would fail.
    return this.db.transaction().execute(async (trx) => {
      if (input.batchReturn) {
        const b = input.batchReturn;
        const batch = await trx
          .selectFrom('develop_batch')
          .selectAll()
          .where('id', '=', b.batchId)
          .where('ownerId', '=', input.ownerId)
          .forUpdate()
          .executeTakeFirst();
        if (!batch || batch.status === 'cancelled')
          throw new ConflictException('This editing batch is unavailable or cancelled');
        const { rows } = await sql<{
          revisionId: string | null;
          pendingMasterPath: string | null;
        }>`SELECT returned."revisionId",returned."pendingMasterPath" FROM develop_batch_return returned JOIN develop_batch_item item ON item.id=returned."itemId" JOIN develop_export exported ON exported.id=item."exportId"
          WHERE item.id=${b.itemId}::uuid AND item."batchId"=${b.batchId}::uuid AND item."assetId"=${input.assetId}::uuid AND item."exportId"=${input.exportId}::uuid
          AND exported."ownerId"=${input.ownerId}::uuid AND exported."sourceChecksum"=${input.sourceChecksum}
          AND returned."confirmationId"=${b.confirmationId}::uuid AND returned.checksum=${b.checksum} AND returned.status<>'cancelled'`.execute(
          trx,
        );
        if (!rows[0]) throw new ConflictException('Review and confirm this returned file before importing');
        if (rows[0].revisionId) {
          const existing =
            await sql<AssetDevelopRevision>`SELECT * FROM ${TABLE} WHERE id=${rows[0].revisionId}::uuid`.execute(trx);
          if (!existing.rows[0]) throw new ConflictException('The previously imported version is unavailable');
          return existing.rows[0];
        }
        if (rows[0].pendingMasterPath !== input.masterPath)
          throw new ConflictException('This pending upload was cancelled; review and retry');
      }
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`asset_develop_revision:${input.assetId}`}, 0))`.execute(
        trx,
      );
      const asset = await trx
        .selectFrom('asset')
        .select(['id', 'checksum'])
        .where('id', '=', input.assetId)
        .where('ownerId', '=', input.ownerId)
        .where('deletedAt', 'is', null)
        .forShare()
        .executeTakeFirst();
      if (!asset) throw new BadRequestException('Develop source asset is no longer available');
      if (input.batchReturn?.sourceIdentity && !Buffer.from(asset.checksum).equals(input.batchReturn.sourceIdentity))
        throw new ConflictException({ message: 'The original changed during import', code: 'source_changed' });
      if (input.expectedCurrentRevisionId !== undefined) {
        // FL-431: read under the per-asset lock above, in the inserting transaction, so the
        // precondition and the new row are one decision. Saving never moves `isCurrent`, so a
        // render or revert that commits after this read is ordered after this save.
        const current = await sql<{ id: string }>`
          SELECT id FROM ${TABLE} WHERE "assetId" = ${input.assetId}::uuid AND "isCurrent" LIMIT 1
        `.execute(trx);
        const currentRevisionId = current.rows[0]?.id ?? null;
        if (currentRevisionId !== input.expectedCurrentRevisionId) {
          throw new ConflictException({
            message: 'This photo has a newer current version than the one this edit started from',
            error: 'Conflict',
            statusCode: HttpStatus.CONFLICT,
            code: 'develop_current_revision_changed',
            currentRevisionId,
          });
        }
      }
      if (input.importChecksum) {
        const prior = await sql<AssetDevelopRevision>`SELECT * FROM ${TABLE}
          WHERE "assetId" = ${input.assetId}::uuid AND "ownerId" = ${input.ownerId}::uuid
            AND kind = 'recipe' AND software = ${input.software ?? null}
            AND recipe->'imported'->>'checksum' = ${input.importChecksum}`.execute(trx);
        if (prior.rows[0]) return prior.rows[0];
      }
      if (input.styleBatchId) {
        const prior = await sql<AssetDevelopRevision>`SELECT * FROM ${TABLE}
          WHERE "styleBatchId" = ${input.styleBatchId}::uuid AND "assetId" = ${input.assetId}::uuid AND "ownerId" = ${input.ownerId}::uuid`.execute(
          trx,
        );
        if (prior.rows[0]) return prior.rows[0];
      }
      let recipe = developEnvelope(input.recipe);
      if (input.sourceRevisionId) {
        const source =
          await sql<AssetDevelopRevision>`SELECT revision.* FROM ${TABLE} revision JOIN public.asset asset ON asset.id = revision."assetId" WHERE revision.id = ${input.sourceRevisionId}::uuid AND revision."assetId" = ${input.assetId}::uuid AND revision."ownerId" = ${input.ownerId}::uuid AND asset."ownerId" = ${input.ownerId}::uuid AND asset."deletedAt" IS NULL FOR SHARE OF revision, asset`.execute(
            trx,
          );
        if (!source.rows[0]) throw new BadRequestException('Develop source revision is not available for this asset');
        if (!input.replaceRecipe)
          recipe = preserveDevelopEnvelope(
            input.hdrSource ? hdrRecipeFor(source.rows[0].recipe, true) : source.rows[0].recipe,
            recipe,
          );
      }
      const projection = input.requireRenderable ? assertRenderableDevelopRecipe(recipe) : undefined;
      // FL-233: the artifacts this version names start their grace period again, under their row
      // locks, so the nightly release (which re-checks `createdAt` once these commit) never takes
      // one a version is being saved with; a render needs those its active masks and enabled
      // Clean Up read, each of the right kind
      const artifactIds = referencedArtifacts(recipe);
      const touched =
        artifactIds.length > 0
          ? await sql<{
              id: string;
              kind: string;
            }>`
              UPDATE ${ARTIFACTS} SET "createdAt" = clock_timestamp()
              WHERE "assetId" = ${input.assetId}::uuid AND id IN (${sql.join(artifactIds)})
              RETURNING id, kind
            `.execute(trx)
          : { rows: [] };
      if (projection && projection.version !== 2) {
        const needed = developRenderArtifacts(projection);
        const kinds = new Map(touched.rows.map((row) => [row.id, row.kind]));
        if (needed.mask.some((id) => kinds.get(id) !== 'mask') || needed.fill.some((id) => kinds.get(id) !== 'fill')) {
          throw new BadRequestException({
            message: 'This recipe uses a develop artifact that was not uploaded for this photo',
            code: 'develop_artifact_missing',
          });
        }
      }
      if (input.batchReturn && input.masterPath) {
        await lockFilePath(trx, input.masterPath);
        if (!(await stat(input.masterPath).catch(() => null))?.isFile())
          throw new ConflictException('The pending master is no longer available; review and retry');
      }
      const { rows } = await sql<AssetDevelopRevision>`
        INSERT INTO ${TABLE} (
          "assetId", "ownerId", revision, "recipeVersion", recipe, label, status,
          kind, "sourceChecksum", "renditionChecksum", "exportId", "fileName", software, "masterPath", "styleBatchId"
        )
        VALUES (
          ${input.assetId}::uuid,
          ${input.ownerId}::uuid,
          (SELECT COALESCE(MAX(revision), 0) + 1 FROM ${TABLE} WHERE "assetId" = ${input.assetId}::uuid),
          ${recipe.version},
          ${JSON.stringify(recipe)}::text::jsonb,
          ${input.label},
          ${input.status},
          ${input.kind ?? AssetDevelopRevisionKind.Recipe},
          ${input.sourceChecksum ?? null},
          ${input.renditionChecksum ?? null},
          ${input.exportId ?? null}::uuid,
          ${input.fileName ?? null},
          ${input.software ?? null},
          ${input.masterPath ?? null},
          ${input.styleBatchId ?? null}::uuid
        )
        RETURNING *
      `.execute(trx);
      if (input.batchReturn) {
        const b = input.batchReturn;
        const charged = await trx
          .updateTable('user')
          .set({ quotaUsageInBytes: sql`"quotaUsageInBytes" + ${b.bytes}` })
          .where('id', '=', input.ownerId)
          .where(sql<boolean>`"quotaSizeInBytes" IS NULL OR "quotaUsageInBytes" + ${b.bytes} <= "quotaSizeInBytes"`)
          .returning('id')
          .executeTakeFirst();
        if (!charged) throw new BadRequestException({ message: 'Your storage is full', code: 'develop_batch_quota' });
        await sql`UPDATE ${TABLE} SET "batchChargedBytes"=${b.bytes} WHERE id=${rows[0].id}::uuid`.execute(trx);
        await sql`UPDATE develop_batch_return SET "revisionId"=${rows[0].id}::uuid,"sourceIdentity"=${b.sourceIdentity ?? null},"pendingMasterPath"=NULL,"stagedAt"=NULL,status='imported',error=NULL,"errorCode"=NULL WHERE "itemId"=${b.itemId}::uuid AND checksum=${b.checksum}`.execute(
          trx,
        );
      }
      return rows[0];
    });
  }
  async getStyleBatch(ownerId: string, batchId: string): Promise<AssetDevelopRevision[]> {
    const result = await sql<AssetDevelopRevision>`SELECT * FROM ${TABLE}
      WHERE "ownerId" = ${ownerId}::uuid AND "styleBatchId" = ${batchId}::uuid ORDER BY "assetId"`.execute(this.db);
    return result.rows;
  }

  async discardStyleRevision(ownerId: string, revision: AssetDevelopRevision) {
    return this.db.transaction().execute(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`asset_develop_revision:${revision.assetId}`}, 0))`.execute(
        trx,
      );
      const result = await sql<AssetDevelopRevision>`DELETE FROM ${TABLE} WHERE id = ${revision.id}::uuid
        AND "ownerId" = ${ownerId}::uuid AND "styleBatchId" IS NOT NULL AND NOT "isCurrent"
        AND status NOT IN ('queued', 'rendering')
        AND NOT EXISTS (
          SELECT 1 FROM public.photography_workflow workflow WHERE workflow."ownerId" = ${ownerId}::uuid
          AND strpos(workflow.value::text, ${revision.id}) > 0
        ) RETURNING *`.execute(trx);
      return result.rows[0];
    });
  }

  /** Revisions whose render the queue may have lost (a restart, a flushed queue): queued or rendering. */
  async listUnfinished(): Promise<Pick<AssetDevelopRevision, 'id' | 'status' | 'updatedAt' | 'recipe' | 'kind'>[]> {
    const { rows } = await sql<Pick<AssetDevelopRevision, 'id' | 'status' | 'updatedAt' | 'recipe' | 'kind'>>`
      SELECT id, status, "updatedAt", recipe, kind FROM ${TABLE}
      WHERE status IN (${AssetDevelopRevisionStatus.Queued}, ${AssetDevelopRevisionStatus.Rendering})
      ORDER BY "updatedAt"
    `.execute(this.db);
    return rows;
  }
  /**
   * Records the start of a render attempt and returns the attempt number, or undefined when the
   * revision is gone, finished, cancelled meanwhile, or held by a render whose lease has not
   * lapsed. One guarded statement, so two deliveries of the same job can never both claim it.
   */
  async beginAttempt(
    id: string,
    rendererVersion: string,
    leaseSeconds: number,
  ): Promise<AssetDevelopRevision | undefined> {
    const { rows } = await sql<AssetDevelopRevision>`
      UPDATE ${TABLE}
      SET status = ${AssetDevelopRevisionStatus.Rendering}, progress = 5, error = NULL,
          attempts = attempts + 1, "rendererVersion" = ${rendererVersion}, "updatedAt" = now()
      WHERE id = ${id}::uuid
        AND NOT "cancelRequested"
        AND (
          status = ${AssetDevelopRevisionStatus.Queued}
          OR (
            status = ${AssetDevelopRevisionStatus.Rendering}
            AND "updatedAt" < now() - make_interval(secs => ${leaseSeconds})
          )
        )
      RETURNING *
    `.execute(this.db);
    return rows[0];
  }
  /** Return only this attempt; cancellation and a replacement lease win. Progress may change its timestamp. */
  async deferAttempt(revision: Pick<AssetDevelopRevision, 'id' | 'attempts'>): Promise<boolean> {
    const { rows } = await sql`
      UPDATE ${TABLE} SET status = ${AssetDevelopRevisionStatus.Queued}, progress = 0, error = NULL,
        attempts = greatest(0, attempts - 1), "updatedAt" = now()
      WHERE id = ${revision.id}::uuid AND status = ${AssetDevelopRevisionStatus.Rendering}
        AND attempts = ${revision.attempts} AND NOT "cancelRequested"
      RETURNING id
    `.execute(this.db);
    return rows.length === 1;
  }
  /** A busy worker can acknowledge only its own cancelled attempt, never a newer render. */
  async cancelAttempt(
    revision: Pick<AssetDevelopRevision, 'id' | 'attempts'>,
    actorCancelled = false,
  ): Promise<boolean> {
    const { rows } = await sql`
      UPDATE ${TABLE} SET status = ${AssetDevelopRevisionStatus.Cancelled}, progress = 0, error = NULL,
        "cancelRequested" = true, "updatedAt" = now()
      WHERE id = ${revision.id}::uuid AND status = ${AssetDevelopRevisionStatus.Rendering}
        AND attempts = ${revision.attempts} AND ("cancelRequested" OR ${actorCancelled})
      RETURNING id
    `.execute(this.db);
    return rows.length === 1;
  }
  async update(id: string, patch: AssetDevelopRevisionUpdate): Promise<AssetDevelopRevision | undefined> {
    const entries = Object.entries(patch).filter(([, value]) => value !== undefined);
    if (entries.length === 0) {
      return this.get(id);
    }
    const assignments = entries.map(([key, value]) => sql`${sql.ref(key)} = ${value}`);
    const { rows } = await sql<AssetDevelopRevision>`
      UPDATE ${TABLE}
      SET ${sql.join(assignments, sql`, `)}, "updatedAt" = now()
      WHERE id = ${id}::uuid
      RETURNING *
    `.execute(this.db);
    return rows[0];
  }
  /**
   * A job cancelled before it ran cancels its version, unless the version finished or another job was queued for it
   * since. True when the version reads cancelled.
   */
  async cancelUnlessQueuedAgain(id: string, operationId: string): Promise<boolean> {
    const { rows } = await sql`
      UPDATE ${TABLE} revision
      SET status = ${AssetDevelopRevisionStatus.Cancelled}, "cancelRequested" = true, progress = 0, "updatedAt" = now()
      WHERE id = ${id}::uuid
        AND status IN (${AssetDevelopRevisionStatus.Queued}, ${AssetDevelopRevisionStatus.Rendering},
          ${AssetDevelopRevisionStatus.Cancelled})
        AND NOT EXISTS (${this.activeRender(operationId)})
      RETURNING id
    `.execute(this.db);
    return rows.length > 0;
  }
  /** The unfinished Activity job rendering `revision`, other than `exceptId`. */
  private activeRender(exceptId?: string) {
    return sql`
      SELECT 1 FROM media_operation operation
      WHERE operation."revisionId" = revision.id::text AND operation.kind = ${MediaOperationKind.QuickEdit}
        AND operation.status NOT IN (${sql.join([...TERMINAL_MEDIA_OPERATION_STATUSES])})
        ${exceptId ? sql`AND operation.id <> ${exceptId}::uuid` : sql``}`;
  }
  /** Versions still rendering after the lease without a sign of life and with no job left to recover them. */
  async failAbandonedRenders(id?: string): Promise<Pick<AssetDevelopRevision, 'id' | 'status'>[]> {
    const { rows } = await sql<Pick<AssetDevelopRevision, 'id' | 'status'>>`
      UPDATE ${TABLE} revision
      SET status = CASE WHEN "cancelRequested" THEN ${AssetDevelopRevisionStatus.Cancelled}
          ELSE ${AssetDevelopRevisionStatus.Failed} END,
        error = CASE WHEN "cancelRequested" THEN error ELSE ${MEDIA_OPERATION_LEASE_EXPIRED.error} END, progress = 0, "updatedAt" = now()
      WHERE status = ${AssetDevelopRevisionStatus.Rendering}
        AND "updatedAt" < now() - ${DEVELOP_RENDER_LEASE_MS}::double precision * interval '1 millisecond'
        ${id ? sql`AND id = ${id}::uuid` : sql``}
        AND NOT EXISTS (${this.activeRender()})
      RETURNING id, status
    `.execute(this.db);
    return rows;
  }
  /**
   * Fails a version that is waiting for its render, in one statement: a cancel that lands meanwhile is kept, and a
   * version that has since finished or failed is left as it is.
   */
  async failUnlessCancelled(id: string, error: string): Promise<boolean> {
    const { rows } = await sql`
      UPDATE ${TABLE}
      SET status = ${AssetDevelopRevisionStatus.Failed}, error = ${error}, "updatedAt" = now()
      WHERE id = ${id}::uuid AND NOT "cancelRequested"
        AND status IN (${AssetDevelopRevisionStatus.Queued}, ${AssetDevelopRevisionStatus.Rendering})
      RETURNING id
    `.execute(this.db);
    return rows.length > 0;
  }
  /** Rewrites a revision's recipe and its version together, for HDR carry-over before a render. */
  /** `updatedAt` is the render lease: it is left alone, or a recovered attempt would refuse its own claim. */
  async updateRecipe(id: string, recipe: AssetDevelopRecipe, recipeVersion: number): Promise<void> {
    await sql`
      UPDATE ${TABLE}
      SET recipe = ${JSON.stringify(recipe)}::text::jsonb, "recipeVersion" = ${recipeVersion}
      WHERE id = ${id}::uuid
    `.execute(this.db);
  }
  /**
   * Moves the asset's current flag to the given revision, or clears it entirely for the
   * original. One statement pair inside a transaction so the partial unique index never
   * sees two current rows.
   */
  /**
   * Make `revisionId` (null: the original) the working version; false when it was removed meanwhile. With
   * `onlyIfCurrent`, only while one of those versions is the working version; otherwise nothing changes ('kept'), and
   * only to a rendered version ('not-rendered' otherwise). `keep` (FL-1903): the person chose this version, so a
   * generative try it is stops being unsaved, in the same lock.
   */
  async setCurrent(
    assetId: string,
    revisionId: string | null,
    onlyIfCurrent?: string[],
    keep = false,
  ): Promise<boolean | 'kept' | 'not-rendered'> {
    return this.db.transaction().execute(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`asset_develop_revision:${assetId}`},0))`.execute(trx);
      return this.setCurrentIn(trx, assetId, revisionId, onlyIfCurrent, keep);
    });
  }
  /** `setCurrent` inside a transaction that already holds the photo's version lock. */
  private async setCurrentIn(
    trx: Kysely<DB>,
    assetId: string,
    revisionId: string | null,
    onlyIfCurrent?: string[],
    keep = false,
  ): Promise<boolean | 'kept' | 'not-rendered'> {
    const current = await sql<{
      id: string;
    }>`SELECT id FROM ${TABLE} WHERE "assetId"=${assetId}::uuid AND "isCurrent"`.execute(trx);
    const currentId = current.rows[0]?.id ?? null;
    // first: a version made current elsewhere is kept, whether or not the one to put back still exists
    if (onlyIfCurrent && !(currentId && onlyIfCurrent.includes(currentId))) return 'kept';
    // FL-945: a version removed meanwhile (a discarded generative try) is never made current; nothing changes
    if (revisionId) {
      const target = await sql<{ status: string }>`
        SELECT status FROM ${TABLE} WHERE id = ${revisionId}::uuid AND "assetId" = ${assetId}::uuid
      `.execute(trx);
      if (target.rows.length === 0) return false;
      if (onlyIfCurrent && target.rows[0].status !== AssetDevelopRevisionStatus.Rendered) return 'not-rendered';
    }
    if (currentId !== revisionId) await this.invalidateBatchConfirmations(trx, assetId);
    await sql`
      UPDATE ${TABLE} SET "isCurrent" = false, "updatedAt" = now()
      WHERE "assetId" = ${assetId}::uuid AND "isCurrent"
    `.execute(trx);
    if (revisionId) {
      await sql`
        UPDATE ${TABLE} SET "isCurrent" = true, "updatedAt" = now()
        WHERE id = ${revisionId}::uuid AND "assetId" = ${assetId}::uuid
      `.execute(trx);
      if (keep) {
        await sql`UPDATE ${GENERATIVE} SET "unsavedAt" = NULL WHERE "revisionId" = ${revisionId}::uuid`.execute(trx);
      }
    }
    await applySavedDevelop(trx, assetId);
    return true;
  }
  private async invalidateBatchConfirmations(tx: Kysely<DB>, assetId: string, except?: string) {
    await sql`UPDATE develop_batch_return r SET "activationInvalidated"=true FROM develop_batch_item item WHERE item.id=r."itemId" AND item."assetId"=${assetId}::uuid AND r.status IN ('confirmed','imported','failed') ${except ? sql`AND r.id<>${except}::uuid` : sql``}`.execute(
      tx,
    );
  }
  /** FL-2104: photos whose current version was saved before versions had a thumbnail (or copied without one). */
  async getAssetsMissingVersionThumbnail(limit: number): Promise<string[]> {
    const { rows } = await sql<{ assetId: string }>`
      SELECT "assetId" FROM ${TABLE}
      WHERE "isCurrent" AND "thumbnailPath" IS NULL AND "previewPath" IS NOT NULL
        AND status = ${AssetDevelopRevisionStatus.Rendered}
      ORDER BY random() LIMIT ${limit}
    `.execute(this.db);
    return rows.map(({ assetId }) => assetId);
  }
  /** Keeps a thumbnail made for an existing version, unless another was kept meanwhile; false: the file is spare. */
  async keepVersionThumbnail(id: string, previewPath: string, thumbnailPath: string, thumbhash: Buffer) {
    const { rows } = await sql`
      UPDATE ${TABLE} SET "thumbnailPath" = ${thumbnailPath}, thumbhash = ${thumbhash}
      WHERE id = ${id}::uuid AND "previewPath" = ${previewPath} AND "thumbnailPath" IS NULL RETURNING id
    `.execute(this.db);
    return rows.length > 0;
  }
  applySavedVersion(assetId: string) {
    return applySavedDevelop(this.db, assetId);
  }
  /** A moved master remains discoverable even if the process dies before inserting its version. */
  async reserveBatchMaster(
    ownerId: string,
    admission: BatchReturnAdmission,
    candidate: string,
  ): Promise<{ target: string; token: string | null }> {
    return this.db.transaction().execute(async (tx) => {
      const batch = await tx
        .selectFrom('develop_batch')
        .select('status')
        .where('id', '=', admission.batchId)
        .where('ownerId', '=', ownerId)
        .forUpdate()
        .executeTakeFirst();
      if (!batch || batch.status === 'cancelled')
        throw new ConflictException({ message: 'This batch was cancelled', code: 'batch_cancelled' });
      const returned = await tx
        .selectFrom('develop_batch_return as returned')
        .innerJoin('develop_batch_item as item', 'item.id', 'returned.itemId')
        .select(['returned.id', 'returned.revisionId', 'returned.pendingMasterPath'])
        .where('item.batchId', '=', admission.batchId)
        .where('item.id', '=', admission.itemId)
        .where('returned.confirmationId', '=', admission.confirmationId)
        .where('returned.checksum', '=', admission.checksum)
        .forUpdate('returned')
        .executeTakeFirst();
      if (!returned) throw new ConflictException('Review this returned file before importing');
      if (returned.revisionId) {
        const revision = await sql<{
          masterPath: string | null;
        }>`SELECT "masterPath" FROM ${TABLE} WHERE id=${returned.revisionId}::uuid`.execute(tx);
        if (!revision.rows[0]?.masterPath)
          throw new ConflictException({ message: 'The stored master is no longer available', code: 'source_changed' });
        return { target: revision.rows[0].masterPath, token: null };
      }
      const target = returned.pendingMasterPath ?? candidate;
      await lockFilePath(tx, target);
      const reservation = await tx
        .updateTable('develop_batch_return')
        .set({
          pendingMasterPath: target,
          stagedAt: sql<Date>`GREATEST(clock_timestamp(), COALESCE("stagedAt" + interval '1 microsecond', clock_timestamp()))`,
          status: 'confirmed',
          error: null,
          errorCode: null,
        })
        .where('id', '=', returned.id)
        .returning(sql<string>`(extract(epoch from "stagedAt") * 1000000)::bigint::text`.as('token'))
        .executeTakeFirstOrThrow();
      return { target, token: reservation.token };
    });
  }
  /** Serialize rename and adoption with cancellation, selection and failed-master cleanup. */
  async moveBatchMaster<T>(
    ownerId: string,
    admission: BatchReturnAdmission,
    target: string,
    token: string | null,
    move: () => Promise<void>,
    adopt: () => Promise<T>,
  ): Promise<{ quotaExceeded: true } | { value: T }> {
    return this.db.transaction().execute(async (tx) => {
      const batch = await tx
        .selectFrom('develop_batch')
        .select('status')
        .where('id', '=', admission.batchId)
        .where('ownerId', '=', ownerId)
        .forUpdate()
        .executeTakeFirst();
      if (!batch || batch.status === 'cancelled') throw new ConflictException('This batch was cancelled');
      const item = await tx
        .selectFrom('develop_batch_item')
        .select('assetId')
        .where('id', '=', admission.itemId)
        .where('batchId', '=', admission.batchId)
        .executeTakeFirst();
      if (!item) throw new ConflictException('Review this returned file before importing');
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`asset_develop_revision:${item.assetId}`},0))`.execute(
        tx,
      );
      const asset = await tx
        .selectFrom('asset')
        .select('id')
        .where('id', '=', item.assetId)
        .where('ownerId', '=', ownerId)
        .where('deletedAt', 'is', null)
        .forShare()
        .executeTakeFirst();
      if (!asset) throw new BadRequestException('Develop source asset is no longer available');
      const returned = await tx
        .selectFrom('develop_batch_return')
        .select([
          'revisionId',
          'pendingMasterPath',
          sql<string | null>`(extract(epoch from "stagedAt") * 1000000)::bigint::text`.as('token'),
        ])
        .where('itemId', '=', admission.itemId)
        .where('confirmationId', '=', admission.confirmationId)
        .where('checksum', '=', admission.checksum)
        .forUpdate()
        .executeTakeFirst();
      if (!returned) throw new ConflictException('Review this returned file before importing');
      if (returned.revisionId) return { value: await publicationTransaction.run(tx, adopt) };
      if (returned.pendingMasterPath !== target)
        throw new ConflictException('This pending upload was cancelled; review and retry');
      await lockFilePath(tx, target);
      const user = await tx
        .selectFrom('user')
        .select(
          sql<boolean>`"quotaSizeInBytes" IS NULL OR "quotaUsageInBytes" + ${admission.bytes} <= "quotaSizeInBytes"`.as(
            'allowed',
          ),
        )
        .where('id', '=', ownerId)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!user?.allowed) {
        if (returned.token === token)
          await tx
            .updateTable('develop_batch_return')
            .set({ status: 'failed', error: 'Import failed', errorCode: 'develop_batch_quota' })
            .where('itemId', '=', admission.itemId)
            .where('checksum', '=', admission.checksum)
            .execute();
        return { quotaExceeded: true };
      }
      await move();
      return { value: await publicationTransaction.run(tx, adopt) };
    });
  }
  /** A reservation remains durable until this locked unlink commits or another attempt adopts it. */
  async cleanupFailedBatchMaster(
    ownerId: string,
    admission: BatchReturnAdmission,
    target: string,
    token: string | null,
    remove: () => Promise<void>,
  ) {
    await this.db.transaction().execute(async (tx) => {
      const batch = await tx
        .selectFrom('develop_batch')
        .select('id')
        .where('id', '=', admission.batchId)
        .where('ownerId', '=', ownerId)
        .forUpdate()
        .executeTakeFirst();
      if (!batch) return;
      const returned = await tx
        .selectFrom('develop_batch_return')
        .select([
          'id',
          'revisionId',
          'pendingMasterPath',
          sql<string | null>`(extract(epoch from "stagedAt") * 1000000)::bigint::text`.as('token'),
        ])
        .where('itemId', '=', admission.itemId)
        .where('confirmationId', '=', admission.confirmationId)
        .where('checksum', '=', admission.checksum)
        .forUpdate()
        .executeTakeFirst();
      if (!returned || returned.revisionId || returned.pendingMasterPath !== target || returned.token !== token) return;
      await lockFilePath(tx, target);
      await tx
        .updateTable('develop_batch_return')
        .set({ pendingMasterPath: null, stagedAt: null })
        .where('id', '=', returned.id)
        .execute();
      if ((await countPathReferences(tx, target)) === 0) await remove();
    });
  }
  async failBatchRender(id: string, code: string) {
    await sql`UPDATE develop_batch_return SET "errorCode"=${code},error=CASE WHEN ${code}='source_changed' THEN 'The original or returned master changed' ELSE 'Preview rendering failed' END WHERE "revisionId"=${id}::uuid AND status NOT IN ('completed','conflict','cancelled')`.execute(
      this.db,
    );
  }
  async recoverBatchImports() {
    const { rows } = await sql<{
      id: string;
    }>`UPDATE ${TABLE} revision SET status='queued' FROM develop_batch_return r JOIN develop_batch_item item ON item.id=r."itemId" JOIN develop_batch batch ON batch.id=item."batchId" WHERE r."revisionId"=revision.id AND revision.status='saved' AND NOT revision."cancelRequested" AND batch.status='open' RETURNING revision.id`.execute(
      this.db,
    );
    return rows;
  }
  async queueBatchRevision(id: string) {
    const { rows } = await sql<{
      id: string;
    }>`UPDATE ${TABLE} SET status='queued' WHERE id=${id}::uuid AND status='saved' RETURNING id`.execute(this.db);
    return rows.length > 0;
  }
  async releaseBatchMaster(id: string): Promise<string | undefined> {
    return this.db.transaction().execute(async (tx) => {
      const { rows } = await sql<{
        ownerId: string;
        batchChargedBytes: number;
        masterPath: string | null;
      }>`SELECT "ownerId","batchChargedBytes","masterPath" FROM ${TABLE} WHERE id=${id}::uuid FOR UPDATE`.execute(tx);
      const revision = rows[0];
      if (!revision || !revision.masterPath || Number(revision.batchChargedBytes) === 0) return;
      await tx
        .updateTable('user')
        .set({ quotaUsageInBytes: sql`GREATEST("quotaUsageInBytes"-${revision.batchChargedBytes},0)` })
        .where('id', '=', revision.ownerId)
        .execute();
      await sql`UPDATE ${TABLE} SET "batchChargedBytes"=0,"masterPath"=NULL WHERE id=${id}::uuid`.execute(tx);
      return revision.masterPath;
    });
  }
  /** Batch previews publish under the same locks as confirmation/import/cancellation and current-version changes. */
  async publishBatchRendered(revision: AssetDevelopRevision, patch: AssetDevelopRevisionUpdate): Promise<boolean> {
    return this.db.transaction().execute(async (tx) =>
      publicationTransaction.run(tx, async () => {
        const found = await sql<{
          batchId: string;
          returnId: string;
        }>`SELECT item."batchId",r.id AS "returnId" FROM develop_batch_return r JOIN develop_batch_item item ON item.id=r."itemId" WHERE r."revisionId"=${revision.id}::uuid`.execute(
          tx,
        );
        const batchReturn = found.rows[0];
        if (!batchReturn) return false;
        const batch = await tx
          .selectFrom('develop_batch')
          .selectAll()
          .where('id', '=', batchReturn.batchId)
          .forUpdate()
          .executeTakeFirstOrThrow();
        await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`asset_develop_revision:${revision.assetId}`},0))`.execute(
          tx,
        );
        const returned = await tx
          .selectFrom('develop_batch_return')
          .selectAll()
          .where('id', '=', batchReturn.returnId)
          .forUpdate()
          .executeTakeFirstOrThrow();
        if (batch.status === 'cancelled' || returned.status === 'cancelled')
          throw new BatchDevelopCancelled('Batch cancelled');
        const asset = await tx
          .selectFrom('asset')
          .select(['id', 'ownerId', 'deletedAt', 'isOffline', 'visibility', 'checksum'])
          .where('id', '=', revision.assetId)
          .forShare()
          .executeTakeFirst();
        const locked = await tx
          .selectFrom('asset_lock')
          .select('assetId')
          .where('assetId', '=', revision.assetId)
          .executeTakeFirst();
        const grant = await liveBatchGrant(
          tx,
          revision.ownerId,
          returned.sessionId,
          returned.apiKeyId,
          Permission.AssetEditCreate,
          true,
        );
        const current = await sql<{
          id: string;
        }>`SELECT id FROM ${TABLE} WHERE "assetId"=${revision.assetId}::uuid AND "isCurrent"`.execute(tx);
        const grantUnavailable = grant === null || (returned.locked && !grant);
        const error =
          batch.status === 'cancelled' || returned.status === 'cancelled'
            ? 'Batch cancelled'
            : grantUnavailable
              ? 'The confirming session or API key is no longer authorized; this version was kept inactive'
              : !asset ||
                  asset.ownerId !== revision.ownerId ||
                  !returned.sourceIdentity ||
                  !Buffer.from(asset.checksum).equals(returned.sourceIdentity) ||
                  asset.deletedAt ||
                  asset.isOffline ||
                  asset.visibility === 'hidden' ||
                  !!locked !== returned.locked
                ? 'The original is no longer available for this confirmed edit'
                : returned.activationInvalidated || (current.rows[0]?.id ?? null) !== returned.expectedCurrentRevisionId
                  ? 'A newer working version was selected after confirmation; this returned version was kept inactive'
                  : null;
        await this.update(revision.id, patch);
        if (!error) {
          if ((current.rows[0]?.id ?? null) !== revision.id)
            await this.invalidateBatchConfirmations(tx, revision.assetId, returned.id);
          await sql`UPDATE ${TABLE} SET "isCurrent"=false,"updatedAt"=now() WHERE "assetId"=${revision.assetId}::uuid AND "isCurrent"`.execute(
            tx,
          );
          await sql`UPDATE ${TABLE} SET "isCurrent"=true,"updatedAt"=now() WHERE id=${revision.id}::uuid`.execute(tx);
          await applySavedDevelop(tx, revision.assetId);
        }
        await tx
          .updateTable('develop_batch_return')
          .set({
            status: error ? 'conflict' : 'completed',
            error,
            errorCode: error
              ? batch.status === 'cancelled' || returned.status === 'cancelled'
                ? 'batch_cancelled'
                : grantUnavailable
                  ? 'credential_unavailable'
                  : !asset ||
                      asset.ownerId !== revision.ownerId ||
                      !returned.sourceIdentity ||
                      !Buffer.from(asset.checksum).equals(returned.sourceIdentity) ||
                      asset.deletedAt ||
                      asset.isOffline ||
                      asset.visibility === 'hidden' ||
                      !!locked !== returned.locked
                    ? 'source_unavailable'
                    : 'current_revision_changed'
              : null,
          })
          .where('id', '=', returned.id)
          .execute();
        return true;
      }),
    );
  }
  /** Marks a revision as wanting to stop; the renderer checks the flag between stages. */
  async requestCancel(id: string): Promise<void> {
    await sql`UPDATE ${TABLE} SET "cancelRequested" = true, "updatedAt" = now() WHERE id = ${id}::uuid`.execute(
      this.db,
    );
  }
  async isCancelRequested(id: string): Promise<boolean> {
    const { rows } = await sql<{
      cancelRequested: boolean;
    }>`
      SELECT "cancelRequested" FROM ${TABLE} WHERE id = ${id}::uuid
    `.execute(this.db);
    return rows[0]?.cancelRequested;
  }
  /** Every rendered file path for an asset, used when the asset itself is deleted. */
  /**
   * Deletes the revisions of assets that no longer exist (of `assetId` only, when given) and queues
   * the deletion of their rendered files in the same transaction, holding those files' path locks
   * (FL-169): a failure to queue keeps the rows for the next attempt, and FileDelete cannot act before
   * the rows are gone. The revisions have no foreign key to the asset. FL-179: nothing is deleted while
   * fork writes are refused (a disabled phase, or a handoff or return reconciliation running), as the
   * asset's removal does; the nightly sweep releases those revisions later. Returns the released files.
   */
  async releaseRemovedAssetRevisions(queue: (files: string[]) => Promise<void>, assetId?: string): Promise<string[]> {
    return this.db.transaction().execute(async (tx) => {
      const { rows } = await sql<{
        ownerId: string;
        batchChargedBytes: number;
        masterPath: string | null;
        previewPath: string | null;
        hdrMasterPath: string | null;
        hdrPreviewPath: string | null;
        thumbnailPath: string | null;
      }>`
        DELETE FROM ${TABLE} revision
        WHERE NOT EXISTS (SELECT 1 FROM public.asset asset WHERE asset.id = revision."assetId")
        ${assetId ? sql`AND revision."assetId" = ${assetId}::uuid` : sql``}
        RETURNING revision."masterPath", revision."previewPath", revision."hdrMasterPath", revision."hdrPreviewPath",revision."thumbnailPath",revision."ownerId",revision."batchChargedBytes"
      `.execute(tx);
      for (const row of rows)
        if (Number(row.batchChargedBytes) > 0)
          await tx
            .updateTable('user')
            .set({ quotaUsageInBytes: sql`GREATEST("quotaUsageInBytes"-${row.batchChargedBytes},0)` })
            .where('id', '=', row.ownerId)
            .execute();
      const files = [
        ...new Set(
          rows
            .flatMap((row) => [
              row.masterPath,
              row.previewPath,
              row.hdrMasterPath,
              row.hdrPreviewPath,
              row.thumbnailPath,
            ])
            .filter((path): path is string => !!path),
        ),
      ];
      if (files.length > 0) {
        for (const path of files.toSorted()) {
          await lockFilePath(tx, path);
        }
        await queue(files);
      }
      return files;
    });
  }
  // ------------------------------------------------------------------ develop artifacts (FL-233)
  /** The stored artifacts of an asset among `ids`. */
  async getArtifacts(assetId: string, ids: string[]): Promise<AssetDevelopArtifact[]> {
    if (ids.length === 0) {
      return [];
    }
    const { rows } = await sql<AssetDevelopArtifact>`
      SELECT * FROM ${ARTIFACTS} WHERE "assetId" = ${assetId}::uuid AND id IN (${sql.join(ids)})
    `.execute(this.db);
    return rows.map((row) => ({ ...row, bytes: Number(row.bytes) }));
  }
  /**
   * Record a stored artifact. `true` when it is new; `false` when the asset already had it (the
   * same bitmap uploaded again, which restarts its grace period). Refused while fork writes are.
   *
   * FL-304: a new artifact is counted against the photo's limit and charged to its owner's storage
   * usage in the transaction that inserts it. Uploads for one photo wait for each other, and the
   * owner's usage only rises while it stays within the quota, so uploads sent at the same time can
   * pass neither; a refused one leaves no row.
   */
  async addArtifact(artifact: Omit<AssetDevelopArtifact, 'createdAt'>): Promise<boolean> {
    return this.db.transaction().execute(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`asset_develop_artifact:${artifact.assetId}`}, 0))`.execute(
        trx,
      );
      const { rows } = await sql<{
        inserted: boolean;
      }>`
        INSERT INTO ${ARTIFACTS} ("assetId", id, "ownerId", kind, path, bytes, width, height)
        VALUES (
          ${artifact.assetId}::uuid, ${artifact.id}, ${artifact.ownerId}::uuid, ${artifact.kind}, ${artifact.path},
          ${artifact.bytes}, ${artifact.width}, ${artifact.height}
        )
        ON CONFLICT ("assetId", id) DO UPDATE SET "createdAt" = clock_timestamp()
        RETURNING (xmax = 0) AS inserted
      `.execute(trx);
      if (!rows[0]?.inserted) {
        return false;
      }
      const count = await sql<{
        count: string;
      }>`
        SELECT count(*) AS count FROM ${ARTIFACTS} WHERE "assetId" = ${artifact.assetId}::uuid
      `.execute(trx);
      if (Number(count.rows[0].count) > DEVELOP_ARTIFACT_PER_ASSET) {
        throw new BadRequestException({
          message: `This photo has as many edit masks and fills as it may keep (${DEVELOP_ARTIFACT_PER_ASSET}); ones no saved version uses are released a week after their last use`,
          code: 'develop_artifact_limit',
        });
      }
      // the artifact row first, the owner's row second: the order `releaseArtifacts` takes them in
      const charged = await trx
        .updateTable('user')
        .set({ quotaUsageInBytes: sql`"quotaUsageInBytes" + ${artifact.bytes}` })
        .where('id', '=', artifact.ownerId)
        .where(
          sql<boolean>`("quotaSizeInBytes" IS NULL OR "quotaUsageInBytes" + ${artifact.bytes} <= "quotaSizeInBytes")`,
        )
        .returning('id')
        .executeTakeFirst();
      if (!charged) {
        throw new BadRequestException({ message: 'Your storage is full', code: 'develop_artifact_quota' });
      }
      return true;
    });
  }
  /**
   * Release artifacts and queue their files' deletion in the same transaction, holding the files'
   * path locks: those of removed assets (or of `assetId` once it is removed), and those no saved
   * version of their asset references any more after `unreferencedBefore`. Nothing is released while
   * fork writes are refused. FL-304: their bytes leave their owners' storage usage in that
   * transaction too. Returns the released files.
   */
  async releaseArtifacts(
    queue: (files: string[]) => Promise<void>,
    options: {
      assetId?: string;
      unreferencedBefore?: Date;
    },
  ): Promise<string[]> {
    return this.db.transaction().execute(async (tx) => {
      // FL-871: wait for generative edits being recorded, so the DELETE below sees the masks they name.
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${GENERATIVE_MASK_LOCK}, 0))`.execute(tx);
      const { rows } = await sql<{
        path: string;
        ownerId: string;
        bytes: string;
      }>`
        DELETE FROM ${ARTIFACTS} artifact
        WHERE (
          NOT EXISTS (SELECT 1 FROM public.asset asset WHERE asset.id = artifact."assetId")
          ${
            options.unreferencedBefore
              ? sql`OR (
                  artifact."createdAt" < ${options.unreferencedBefore}
                  AND NOT EXISTS (
                    SELECT 1 FROM ${TABLE} revision
                    WHERE revision."assetId" = artifact."assetId" AND strpos(revision.recipe::text, artifact.id) > 0
                  )
                  -- FL-871: a mask a generative edit names is in use while its version exists: a cancelled or failed
                  -- version can be made again, and reads the mask again.
                  AND NOT EXISTS (
                    SELECT 1 FROM ${GENERATIVE} edit JOIN ${TABLE} revision ON revision.id = edit."revisionId"
                    WHERE edit."assetId" = artifact."assetId" AND strpos(edit.params::text, artifact.id) > 0
                  )
                )`
              : sql``
          }
        )
        ${options.assetId ? sql`AND artifact."assetId" = ${options.assetId}::uuid` : sql``}
        RETURNING artifact.path, artifact."ownerId", artifact.bytes
      `.execute(tx);
      const released = new Map<string, number>();
      for (const { ownerId, bytes } of rows) {
        released.set(ownerId, (released.get(ownerId) ?? 0) + Number(bytes));
      }
      // one owner at a time in a fixed order; never below zero, as an artifact stored before FL-304
      // was not charged until the nightly usage sync counted it
      for (const [ownerId, bytes] of [...released].toSorted(([a], [b]) => a.localeCompare(b))) {
        await tx
          .updateTable('user')
          .set({ quotaUsageInBytes: sql`GREATEST("quotaUsageInBytes" - ${bytes}, 0)` })
          .where('id', '=', ownerId)
          .execute();
      }
      const files = [...new Set(rows.map(({ path }) => path))];
      if (files.length > 0) {
        for (const path of files.toSorted()) {
          await lockFilePath(tx, path);
        }
        await queue(files);
      }
      return files;
    });
  }
  /**
   * FL-304: recount storage usage (of user `id`, or of every live user) as `UserRepository.syncUsage`
   * does, plus the develop artifacts each owner keeps, in one statement, so an upload committing
   * meanwhile is never counted twice. `false`, having changed nothing, while the fork schema cannot
   * be used (not installed, or a handoff holds it): the caller then recounts the photos alone.
   */
  async syncUsage(id?: string): Promise<boolean> {
    if (id === undefined) {
      // FL-2202: one account at a time; together, every upload on the server waited for the whole recount
      const users = await this.db
        .selectFrom('user')
        .select('id')
        .where('deletedAt', 'is', null)
        .orderBy('id')
        .execute();
      for (const user of users) {
        if (!(await this.syncUsage(user.id))) return false;
      }
      return true;
    }
    return this.db.transaction().execute(async (tx) => {
      await tx
        .selectFrom('user')
        .select('id')
        .where('deletedAt', 'is', null)
        .where('id', '=', id)
        .forNoKeyUpdate()
        .execute();
      await sql`
        UPDATE public."user" AS "user"
        SET
          "quotaUsageInBytes" = (
            SELECT COALESCE(sum(exif."fileSizeInByte"), 0)
            FROM public.asset asset
            LEFT JOIN public.asset_exif exif ON exif."assetId" = asset.id
            WHERE asset."libraryId" IS NULL AND asset."ownerId" = "user".id
          ) + (
            SELECT COALESCE(sum(file."sizeInBytes"), 0)
            FROM public.asset_original original
            JOIN public.asset asset ON asset.id = original."assetId"
            JOIN public.physical_file file ON file.id = original."physicalFileId"
            WHERE asset."libraryId" IS NULL AND asset."ownerId" = "user".id
          ) + (
            -- FL-1036: an iPhone photo's unedited original is charged like an original
            SELECT COALESCE(sum(companion.size), 0)
            FROM public.asset_companion_file companion
            JOIN public.asset asset ON asset.id = companion."assetId"
            WHERE companion.kind = 'ios-unadjusted' AND asset."libraryId" IS NULL AND asset."ownerId" = "user".id
          ) + (
            SELECT COALESCE(sum(artifact.bytes), 0) FROM ${ARTIFACTS} artifact WHERE artifact."ownerId" = "user".id
          ) + (
            SELECT COALESCE(sum(revision."batchChargedBytes"),0) FROM ${TABLE} revision WHERE revision."ownerId"="user".id
          ),
          "updatedAt" = now()
        WHERE "user"."deletedAt" IS NULL
          AND "user".id = ${id}::uuid
      `.execute(tx);
      return true;
    });
  }
}
