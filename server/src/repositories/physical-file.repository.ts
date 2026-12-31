import { ConflictException, Injectable } from '@nestjs/common';
import { Kysely, Selectable, Transaction, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { createHash, randomUUID } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { join, normalize, parse } from 'node:path';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { FindingStep } from 'src/utils/file-steps.js';
import type { ReleasingPublicationRole } from 'src/utils/studio-import-reference-roles.js';
import { StorageCore } from 'src/cores/storage.core.js';
import {
  AssetFileType,
  AssetStatus,
  AssetType,
  AssetVisibility,
  DatabaseLock,
  MediaOperationCheckpointState,
  PhysicalFileType,
  StudioExportScope,
  StudioExportVersionState,
} from 'src/enum.js';
import { publicationDatabase } from 'src/queue/transaction.js';
import { putBackUndone } from 'src/repositories/found-file.repository.js';
import { DB } from 'src/schema/index.js';
import { PhysicalFileTable } from 'src/schema/tables/physical-file.table.js';
import { sweepAttemptOutputs } from 'src/utils/attempt-sweep.js';
import { asUuid, hiddenFromSession } from 'src/utils/database.js';
import { isSameDirectoryEntry } from 'src/utils/file-identity.js';
import { getHiddenContentQueryOptions } from 'src/utils/hidden-content.js';
import { libraryPathOnRelink } from 'src/utils/library-path.js';
import { encryptsFilesOf, holdsEncryptedOriginal } from 'src/utils/locked-encryption-set.js';
import { isLockedPath } from 'src/utils/locked-read.js';
import { isNotLocked } from 'src/utils/locked.js';
import { LIBRARY_CARE_FOLDER } from 'src/utils/media-health-roots.js';

type PhysicalFile = Selectable<PhysicalFileTable>;
/** `linkUploadedOriginal`: the candidate is not the file that was proven; prove it and try again. */
const RETRY_LINK = Symbol('retry-link');
/** Trashed copies of one content looked at for an upload; a sealed one is passed over (FL-721). */
const UNTRASH_CANDIDATES = 5;
export const BUDDY_CAPTURE_LOCK = -311;
/**
 * Takes the transaction-scoped advisory lock that guards one file path against concurrent reference
 * changes (see `deleteUnreferencedPath`). Released on commit or rollback. The key is derived in JS
 * rather than via `hashtext` so every caller agrees on it without depending on an undocumented
 * Postgres builtin. A caller taking several paths takes them in sorted order.
 */
export const lockFilePath = async (db: Kysely<DB>, path: string): Promise<void> => {
  await sql`SELECT pg_advisory_xact_lock_shared(${BUDDY_CAPTURE_LOCK}::bigint)`.execute(db);
  await sql`SELECT pg_advisory_xact_lock(${filePathLockKey(path)}::bigint)`.execute(db);
};
/** The advisory-lock key of one file path, shared by `lockFilePath` and the Locked file jobs (FL-721). */
export const filePathLockKey = (path: string): string =>
  createHash('sha256').update(normalize(path)).digest().readBigInt64BE(0).toString();
/**
 * Serializes universal-storage linking per content hash (see `linkUploadedOriginal`). Taken before any
 * path lock, never after one.
 */
export const lockChecksum = async (db: Kysely<DB>, checksum: Buffer): Promise<void> => {
  const key = createHash('sha256').update(checksum).digest().readInt32BE(0);
  await sql`SELECT pg_advisory_xact_lock(${DatabaseLock.UniversalStorageChecksum}::int, ${key}::int)`.execute(db);
};
/**
 * Every row that keeps `path` on disk. The caller holds the path's lock (`lockFilePath`), so the count
 * stays true until its transaction ends.
 */
export const countPathReferences = async (
  trx: Transaction<DB>,
  path: string,
  physicalFileId?: string,
  releasing?: ReleasingPublicationRole,
  options?: { excludeHealthAssetId?: string },
): Promise<number> => {
  // A path can be the live original of an asset that has no `physical_file`
  // link at all — both upload-time dedup and the dedup migration point
  // `asset.originalPath` at a file owned by another asset. Counting only
  // physical-file links misses those references entirely.
  const assetRefs = await trx
    .selectFrom('asset')
    .select((eb) => eb.fn.countAll<number>().as('count'))
    .where((eb) =>
      eb.or([
        eb('asset.originalPath', '=', path),
        ...(physicalFileId ? [eb('asset.physicalOriginalFileId', '=', asUuid(physicalFileId))] : []),
      ]),
    )
    .executeTakeFirstOrThrow();
  const fileRefs = await trx
    .selectFrom('asset_file')
    .select((eb) => eb.fn.countAll<number>().as('count'))
    .where((eb) =>
      eb.or([
        eb('asset_file.path', '=', path),
        ...(physicalFileId ? [eb('asset_file.physicalFileId', '=', asUuid(physicalFileId))] : []),
      ]),
    )
    .executeTakeFirstOrThrow();
  const originalRefs = await trx
    .selectFrom('asset_original')
    .innerJoin('physical_file', 'physical_file.id', 'asset_original.physicalFileId')
    .select((eb) => eb.fn.countAll<number>().as('count'))
    .where((eb) =>
      eb.or([
        eb('physical_file.path', '=', path),
        ...(physicalFileId ? [eb('asset_original.physicalFileId', '=', asUuid(physicalFileId))] : []),
      ]),
    )
    .executeTakeFirstOrThrow();
  // Saved versions remain owners of their rendered files (and a master's lineage sidecar) even
  // after they leave the current asset projection. A version's source is its asset's original,
  // which the asset row already protects, so the recorded source path is not a reference.
  // The file a lineage sidecar sits beside, asked for by its own path: `f.path || '.lineage.json' = path` reads
  // every row of `asset_file`, once for each stray file the untracked-file check asks about.
  const lineageOwner = path.endsWith('.lineage.json') ? path.slice(0, -'.lineage.json'.length) : null;
  const historyRefs = await sql<{
    count: string;
  }>`SELECT count(*) FROM (
    SELECT 1 FROM public.video_edit_version v
    WHERE v."masterPath"=${path} OR v."proxyPath"=${path} OR v."masterPath" || '.lineage.json'=${path}
      OR EXISTS(SELECT 1 FROM jsonb_array_elements(v.files) f WHERE f->>'path'=${path})

    UNION ALL SELECT 1 FROM public.asset_develop_revision r
    WHERE r."masterPath"=${path} OR r."previewPath"=${path} OR r."hdrMasterPath"=${path} OR r."hdrPreviewPath"=${path}
      OR r."thumbnailPath"=${path}
    UNION ALL SELECT 1 FROM public.develop_batch_return returned WHERE returned."pendingMasterPath"=${path}
    UNION ALL SELECT 1 FROM public.asset_file f
    WHERE f."isEdited" AND f.type='encoded_video' AND f.path=${lineageOwner}
  ) retained`.execute(trx);
  // Outputs served by Frameleaf features and retained Buddy snapshots are live file owners.
  // Their references are released only when the owning rows are removed or cleared.
  const retainedRefs = await sql<{
    count: string;
  }>`SELECT count(*) FROM (
    SELECT 1 FROM public.buddy_backup_reference reference WHERE reference.path = ${path} AND NOT reference.released
    UNION ALL SELECT 1 FROM public.person person WHERE person."thumbnailPath"=${path}
    UNION ALL SELECT 1 FROM public."user" owner WHERE owner."profileImagePath"=${path}
    UNION ALL SELECT 1 FROM public.video_moment_frame frame WHERE frame.path=${path}
    UNION ALL SELECT 1 FROM public.media_creator creator
    WHERE creator."avatarPath"=${path} OR creator."bannerPath"=${path}
    UNION ALL SELECT 1 FROM public.asset_source source
    WHERE source."posterPath"=${path}
      OR source.captions @> jsonb_build_array(jsonb_build_object('path', ${path}::text))
    UNION ALL SELECT 1 FROM public.photography_workflow workflow
    WHERE workflow.value->'published'->>'logoPath'=${path}
      OR workflow.value->'publication'->>'logoPath'=${path}
      OR EXISTS (SELECT 1 FROM jsonb_array_elements(
        COALESCE(workflow.value->'published'->'photos','[]'::jsonb) ||
        COALESCE(workflow.value->'publication'->'photos','[]'::jsonb)) photo
        WHERE photo->>'previewPath'=${path} OR photo->>'thumbnailPath'=${path})
      OR EXISTS (SELECT 1 FROM jsonb_array_elements(workflow.value->'orders') orders,
        jsonb_array_elements(orders->'items') item
        WHERE item->>'finalPath'=${path} OR EXISTS (
          SELECT 1 FROM jsonb_array_elements(COALESCE(item->'outputs','[]'::jsonb)) output
          WHERE output->>'approvalPreviewPath'=${path} OR output->>'finalPath'=${path}))
    UNION ALL SELECT 1 FROM public.studio_export_version version WHERE version."outputPath" = ${path}
    UNION ALL SELECT 1 FROM public.studio_export_version version WHERE version."subtitlePath" = ${path}
    UNION ALL SELECT 1 FROM public.media_operation_checkpoint checkpoint WHERE checkpoint."outputPath" = ${path}
    UNION ALL SELECT 1 FROM public.media_operation_checkpoint checkpoint WHERE checkpoint."subtitlePath" = ${path}
    UNION ALL SELECT 1 FROM public.studio_project_import imported WHERE imported.path = ${path}
    UNION ALL SELECT 1 FROM public.studio_import_publication journal
    WHERE journal."stagedPath"=${path} AND journal.state IN ('preparing','aborted','published')
      AND NOT ((journal.id=${releasing?.publicationId ?? null}::uuid AND ${releasing?.role === 'stage'}) IS TRUE)
    UNION ALL SELECT 1 FROM public.studio_import_publication journal
    WHERE journal."targetPath"=${path} AND journal.state IN ('preparing','aborted')
      AND NOT ((journal.id=${releasing?.publicationId ?? null}::uuid AND ${releasing?.role === 'target'}) IS TRUE)
    UNION ALL SELECT 1 FROM public.studio_generated_resource generated WHERE generated.path = ${path}
    UNION ALL SELECT 1 FROM public.studio_hdr_intermediate intermediate WHERE intermediate.path = ${path}
    UNION ALL SELECT 1 FROM public.asset_develop_artifact artifact WHERE artifact.path = ${path}
    UNION ALL SELECT 1 FROM public.physical_file_trash trashed WHERE trashed.path = ${path}
    UNION ALL SELECT 1 FROM public.move_history move
    WHERE move."pathType" = 'file_trash' AND ${path} IN (move."oldPath", move."newPath")
    UNION ALL SELECT 1 FROM public.preservation_package package
    WHERE package.path = ${path} AND package."removedAt" IS NULL
    UNION ALL SELECT 1 FROM public.asset_restoration restoration
    WHERE ${path} IN (
      restoration."previewBeforePath", restoration."previewAfterPath",
      restoration."resultPath", restoration."resultPreviewPath"
    )
    UNION ALL SELECT 1 FROM public.asset_companion_file companion WHERE companion.path = ${path}
    UNION ALL SELECT 1 FROM public.asset_upload_resource upload
    WHERE upload."finalPath" = ${path} AND upload."ownerId" IS NOT NULL
      AND ((upload.state IN ('receiving', 'pair-receiving', 'finalizing', 'pair-finalizing', 'verified', 'pair-verified')
            AND upload."expiresAt" > clock_timestamp())
        OR (upload.state = 'published' AND NOT upload.ingested))
    UNION ALL SELECT 1 FROM public.asset_upload_part part
    JOIN public.asset_upload_resource upload ON upload.id = part."resourceId"
    WHERE part.path = ${path} AND upload."ownerId" IS NOT NULL
      AND ((upload.state IN ('receiving', 'pair-receiving', 'finalizing', 'pair-finalizing', 'verified', 'pair-verified')
            AND upload."expiresAt" > clock_timestamp())
        OR (upload.state = 'published' AND NOT upload.ingested))
    UNION ALL SELECT 1 FROM public.asset_health health
    WHERE health.evidence->>'retainedPath' = ${path}
      AND (${options?.excludeHealthAssetId ?? null}::uuid IS NULL OR health."assetId" <> ${options?.excludeHealthAssetId ?? null}::uuid)
    UNION ALL SELECT 1 FROM public.asset_health_step step
    WHERE jsonb_typeof(step.undo) = 'object'
      AND (${options?.excludeHealthAssetId ?? null}::uuid IS NULL OR step."assetId" <> ${options?.excludeHealthAssetId ?? null}::uuid)
      AND (step.undo->>'previousPath' = ${path}
        OR step.undo->>'retainedPath' = ${path}
        OR (step.undo->>'originalPath' = ${path}
          AND strpos(step.undo->>'originalPath', ${`/${LIBRARY_CARE_FOLDER}/`}) > 0))
  ) retained`.execute(trx);
  return (
    Number(assetRefs.count) +
    Number(fileRefs.count) +
    Number(originalRefs.count) +
    Number(historyRefs.rows[0].count) +
    Number(retainedRefs.rows[0].count)
  );
};
/** Moves (or copies and removes) a file; rejects with ENOENT when the source is gone. */
export type PhysicalFileTrashMove = (from: string, to: string) => Promise<void>;
/** An original that is not (or no longer) registered as a physical file, described by the asset that held it. */
export type TrashedOriginal = {
  checksum: Buffer;
  sizeInBytes: number;
  ownerId: string | null;
  assetId: string | null;
  originalFileName: string;
};
/** ENOENT alone proves absence; an unreadable mount must retain the recovery intent. */
const trashPathExists = async (path: string): Promise<boolean> => {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
    throw error;
  }
};

/** Compensates interrupted trash moves. Conflicting or missing copies stay recorded for review. */
export const recoverFileTrashMoves = async (
  db: Kysely<DB>,
  move: PhysicalFileTrashMove,
  sourcePath?: string,
): Promise<number> => {
  const { rows: pending } = await sql<{ id: string; oldPath: string; newPath: string }>`
    SELECT id, "oldPath", "newPath" FROM public.move_history
    WHERE "pathType" = 'file_trash' ${sourcePath ? sql`AND "oldPath" = ${sourcePath}` : sql``}
    ORDER BY id`.execute(db);
  let deferred = 0;
  for (const intent of pending) {
    const recovered = await db.transaction().execute(async (trx) => {
      for (const path of [intent.oldPath, intent.newPath].toSorted()) await lockFilePath(trx, path);
      const { rows } = await sql`SELECT id FROM public.move_history
        WHERE id = ${intent.id}::uuid AND "pathType" = 'file_trash'
          AND "oldPath" = ${intent.oldPath} AND "newPath" = ${intent.newPath} FOR UPDATE`.execute(trx);
      if (rows.length === 0) return true;
      // Discount only this exact journal. Every other owner and intent continues protecting the target.
      const registered = await trx
        .selectFrom('physical_file')
        .select('id')
        .where('path', '=', intent.newPath)
        .executeTakeFirst();
      if (registered || (await countPathReferences(trx, intent.newPath)) > 1) return false;
      const [sourceExists, targetExists] = await Promise.all([
        trashPathExists(intent.oldPath),
        trashPathExists(intent.newPath),
      ]);
      if (sourceExists === targetExists) return false;
      if (targetExists) await move(intent.newPath, intent.oldPath);
      await sql`DELETE FROM public.move_history WHERE id = ${intent.id}::uuid`.execute(trx);
      return true;
    });
    if (!recovered) deferred++;
  }
  return deferred;
};

/**
 * The independent intent is committed before acquiring a transaction's pool connection.
 * FL-1497: another worker's recovery for the same path can clear a fresh intent in that gap. Nothing has moved
 * and the callback hasn't run then, so the reservation is simply made again (three tries in all).
 */
export const withFileTrashMove = async <T>(
  db: Kysely<DB>,
  path: string,
  originalFileName: string,
  move: PhysicalFileTrashMove,
  callback: (trx: Transaction<DB>, id: string) => Promise<T>,
  options: { targetPath?: string; checksum?: Buffer } = {},
): Promise<T> => {
  for (let attempt = 1; ; attempt++) {
    let started = false;
    try {
      return await reserveFileTrashMove(
        db,
        path,
        originalFileName,
        move,
        (trx, id) => {
          started = true;
          return callback(trx, id);
        },
        options,
      );
    } catch (error) {
      if (started || attempt >= 3 || !(error instanceof ConflictException) || error.message !== RESERVATION_CHANGED) {
        throw error;
      }
    }
  }
};

const RESERVATION_CHANGED = 'File trash reservation changed; retry';

const reserveFileTrashMove = async <T>(
  db: Kysely<DB>,
  path: string,
  originalFileName: string,
  move: PhysicalFileTrashMove,
  callback: (trx: Transaction<DB>, id: string) => Promise<T>,
  options: { targetPath?: string; checksum?: Buffer },
): Promise<T> => {
  if (await recoverFileTrashMoves(db, move, path)) {
    throw new ConflictException('An interrupted file trash move needs recovery');
  }
  const id = randomUUID();
  const target = options.targetPath ?? StorageCore.getFileTrashPath(id, originalFileName);
  await sql`INSERT INTO public.move_history (id, "entityId", "pathType", "oldPath", "newPath")
    VALUES (${id}::uuid, ${id}::uuid, 'file_trash', ${path}, ${target})`.execute(db);
  try {
    return await db.transaction().execute(async (trx) => {
      if (options.checksum) await lockChecksum(trx, options.checksum);
      for (const lockedPath of [path, target].toSorted()) await lockFilePath(trx, lockedPath);
      const { rows } = await sql`SELECT id FROM public.move_history
        WHERE id = ${id}::uuid AND "pathType" = 'file_trash'
          AND "oldPath" = ${path} AND "newPath" = ${target} FOR UPDATE`.execute(trx);
      if (rows.length === 0) throw new ConflictException(RESERVATION_CHANGED);
      const result = await callback(trx, id);
      // This includes returns without a move, and happens after every SQL operation in the caller.
      await sql`DELETE FROM public.move_history WHERE id = ${id}::uuid`.execute(trx);
      return result;
    });
  } catch (error) {
    await recoverFileTrashMoves(db, move, path).catch(() => void 0);
    throw error;
  }
};

/**
 * Records an original moved under withFileTrashMove; its intent survives any enclosing rollback.
 */
export const trashUnreferencedOriginal = async (
  trx: Transaction<DB>,
  path: string,
  move: PhysicalFileTrashMove,
  entry: {
    physicalFileId: string | null;
    checksum: Buffer;
    sizeInBytes: number;
    lastOwnerId: string | null;
    lastAssetId: string | null;
    originalFileName: string;
  },
  id: string,
): Promise<false | { id: string; path: string }> => {
  const target = StorageCore.getFileTrashPath(id, entry.originalFileName);
  const { rows: pending } = await sql`SELECT id FROM public.move_history
    WHERE "pathType" = 'file_trash' AND id <> ${id}::uuid AND ${path} IN ("oldPath", "newPath")`.execute(trx);
  if (pending.length > 0 || (await trashPathExists(target))) {
    throw new ConflictException('An interrupted file trash move needs recovery');
  }
  try {
    await move(path, target);
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException)?.code === 'ENOENT' &&
      !(await trashPathExists(target)) &&
      !(await trashPathExists(path))
    ) {
      return false;
    }
    throw error;
  }
  await sql`
    INSERT INTO public.physical_file_trash
      (id, "physicalFileId", path, checksum, "sizeInBytes", "lastOwnerId", "lastAssetId", "originalFileName")
    VALUES (${id}::uuid, ${entry.physicalFileId}::uuid, ${target}, ${entry.checksum}, ${entry.sizeInBytes}::bigint,
      ${entry.lastOwnerId}::uuid, ${entry.lastAssetId}::uuid, ${entry.originalFileName})`.execute(trx);
  return { id, path: target };
};
export interface PhysicalFileInput {
  canonicalAssetId: string | null;
  checksum: Buffer;
  path: string;
  sizeInBytes: number;
  type: PhysicalFileType;
}
@Injectable()
export class PhysicalFileRepository {
  constructor(
    @InjectKysely()
    private db: Kysely<DB>,
  ) {}
  /** Job -> Buddy barrier -> path is the same order as claim-fenced publication. */
  async sweepAttempts(roots: string[], options?: { cooldownMs?: number }) {
    return sweepAttemptOutputs(
      this.db,
      roots,
      async (trx, path, unlink) => {
        await lockFilePath(trx, path);
        const physical = await trx
          .selectFrom('physical_file')
          .select(['id', 'type'])
          .where('path', '=', path)
          .executeTakeFirst();
        // An unexpected registered original is never disposable generated output.
        if (physical?.type === PhysicalFileType.Original || (await countPathReferences(trx, path, physical?.id)) > 0)
          return false;
        if (!(await unlink())) return false;
        if (physical) await trx.deleteFrom('physical_file').where('id', '=', physical.id).execute();
        return true;
      },
      options,
    );
  }
  /**
   * Universal storage: the asset whose original file the server keeps for this content. Any active,
   * non-external, online asset with the same SHA-256 and size qualifies, whoever owns it; the oldest (the
   * photo added first, then the lowest id) wins, so upload linking and the identical-files engine (FL-413)
   * always agree on one file. `excludeAssetId` leaves out the asset being linked.
   */
  getServerOriginalCandidate(
    checksum: Buffer,
    sizeInBytes: number,
    options: {
      excludeAssetId?: string;
      kysely?: Kysely<DB>;
    } = {},
  ) {
    return (
      (options.kysely ?? this.db)
        .selectFrom('asset')
        .innerJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
        .select(['asset.id', 'asset.originalPath', 'asset.physicalOriginalFileId'])
        .where('asset.libraryId', 'is', null)
        .where('asset.isExternal', '=', false)
        .where('asset.isOffline', '=', false)
        .where('asset.deletedAt', 'is', null)
        .where('asset.status', '=', AssetStatus.Active)
        .where('asset.checksum', '=', checksum)
        .where('asset_exif.fileSizeInByte', '=', sizeInBytes)
        // FL-721 (spec §6.1): a file an encrypted Locked item reads is never a dedupe target
        .where(sql<boolean>`not ${holdsEncryptedOriginal('asset')}`)
        .$if(!!options.excludeAssetId, (qb) => qb.where('asset.id', '!=', asUuid(options.excludeAssetId!)))
        .orderBy('asset.createdAt', 'asc')
        .orderBy('asset.id', 'asc')
        .limit(1)
        .executeTakeFirst()
    );
  }
  /**
   * Universal storage upload linking (one file per content hash, server-wide). Under a per-checksum lock,
   * an uploaded asset is pointed at the file the server already keeps for its content when another
   * library holds it and that file is proven to hold the same bytes (`linked: true`; the caller releases
   * the temporary upload). Otherwise the upload's own file is registered with the asset as its primary
   * (`linked: false`). Returns undefined for an asset that is not an eligible upload (external, offline,
   * trashed).
   *
   * FL-412: the existing file is read and hashed (`verify`) before any lock is taken, since hashing a large
   * file must not hold the checksum lock or a connection; under the path lock only its identity
   * (`identify`) is checked again. A file that is gone, damaged, changed since it was proven, or that is
   * not the one proven never takes the place of the upload's own copy: the upload keeps its file.
   *
   * `ingestion` re-checks a resumable upload's durable claim before linking, as the claim may have expired.
   */
  async linkUploadedOriginal(
    assetId: string,
    file: {
      checksum: Buffer;
      sizeInBytes: number;
    },
    options: {
      /** Proves the file at `path` holds these bytes; its identity, or null when it does not. */
      verify: (path: string) => Promise<string | null>;
      /** The identity of the file at `path` now, without reading it; null when it is gone. */
      identify: (path: string) => Promise<string | null>;
      /** Moves a file out of the file trash; given, content found there is restored and linked. */
      untrash?: (from: string, to: string) => Promise<void>;
      ingestion?: {
        resourceId: string;
        token: string;
        ownerId: string;
      };
    },
    adoption?: {
      transaction: Transaction<DB>;
      proof: { path: string; identity: string | null } | undefined;
    },
  ): Promise<
    | {
        physicalFile: PhysicalFile;
        linked: boolean;
      }
    | undefined
  > {
    // A candidate can appear, or change, between the proof and the transaction (a concurrent upload of the
    // same content): the proof is made once more for it, then the upload keeps its own file.
    for (let attempt = 0; ; attempt++) {
      const lastAttempt = !!adoption || attempt > 0;
      const proof = adoption ? adoption.proof : await this.proveStoredCopy(assetId, file, options.verify);
      if (!adoption && options.untrash && !proof?.identity && !lastAttempt) {
        const trashed = await this.tryLinkUploadedOriginalFromTrash(assetId, file, options, proof?.path).catch(
          (): typeof RETRY_LINK => RETRY_LINK,
        );
        if (trashed !== RETRY_LINK) {
          return trashed;
        }
      }
      const result = await this.linkUploadedOriginalOnce(
        assetId,
        file,
        options,
        proof,
        lastAttempt,
        adoption?.transaction,
      );
      if (result !== RETRY_LINK) {
        return result;
      }
    }
  }
  /**
   * The file the content's existing candidate keeps, and its identity when it is proven to hold these
   * bytes (FL-412); the identity is null when the file is gone or holds other bytes.
   */
  async proveStoredCopy(
    assetId: string,
    file: { checksum: Buffer; sizeInBytes: number },
    verify: (path: string) => Promise<string | null>,
  ): Promise<{ path: string; identity: string | null } | undefined> {
    const candidate = await this.getServerOriginalCandidate(file.checksum, file.sizeInBytes, {
      excludeAssetId: assetId,
    });
    if (!candidate) {
      return;
    }
    const target = candidate.physicalOriginalFileId
      ? await this.getPhysicalFile(candidate.physicalOriginalFileId)
      : undefined;
    const path = target?.path ?? candidate.originalPath;
    return { path, identity: await verify(path) };
  }
  /**
   * FL-2160: proves a matching non-locked entry in `physical_file_trash` actually holds the expected
   * bytes on disk before it can take the place of a fresh upload. Damaged, missing or sealed entries
   * are passed over so the fresh healthy upload is never replaced by bad bytes.
   */
  private async proveTrashedCopy(
    file: { checksum: Buffer; sizeInBytes: number },
    verify: (path: string) => Promise<string | null>,
  ): Promise<{ id: string; path: string; originalFileName: string; identity: string } | undefined> {
    const { rows } = await sql<{ id: string; path: string; originalFileName: string }>`
      SELECT id, path, "originalFileName" FROM public.physical_file_trash
      WHERE checksum = ${file.checksum} AND "sizeInBytes" = ${file.sizeInBytes}::bigint
      ORDER BY "trashedAt" DESC, id
      LIMIT ${UNTRASH_CANDIDATES}`.execute(this.db);
    for (const row of rows) {
      if (await isLockedPath(row.path)) {
        continue;
      }
      const identity = await verify(row.path);
      if (identity) {
        return { ...row, identity };
      }
    }
    return undefined;
  }
  /**
   * Takes a proven file-trash copy back out under a durable `withFileTrashMove` journal, re-checking
   * identity under the path locks. Returns `RETRY_LINK` when no proven trash copy can be adopted so
   * the caller falls through to active-candidate linking or registering the upload's own healthy file.
   */
  private async tryLinkUploadedOriginalFromTrash(
    assetId: string,
    file: { checksum: Buffer; sizeInBytes: number },
    options: Parameters<PhysicalFileRepository['linkUploadedOriginal']>[2],
    failedCandidatePath?: string,
  ): Promise<undefined | typeof RETRY_LINK | { physicalFile: PhysicalFile; linked: boolean }> {
    const untrash = options.untrash;
    if (!untrash) {
      return RETRY_LINK;
    }
    const assetRow = await this.db
      .selectFrom('asset')
      .select(['asset.id', 'asset.originalPath', 'asset.physicalOriginalFileId'])
      .select(
        sql<boolean>`exists (select 1 from public.asset_lock l where l."assetId" = asset.id) and ${encryptsFilesOf('asset')}`.as(
          'encrypted',
        ),
      )
      .where('asset.id', '=', asUuid(assetId))
      .where('asset.checksum', '=', file.checksum)
      .where('asset.libraryId', 'is', null)
      .where('asset.isExternal', '=', false)
      .where('asset.isOffline', '=', false)
      .where('asset.deletedAt', 'is', null)
      .executeTakeFirst();
    if (!assetRow || assetRow.physicalOriginalFileId || assetRow.encrypted) {
      return RETRY_LINK;
    }
    const proven = await this.proveTrashedCopy(file, options.verify);
    if (!proven || (await isSameDirectoryEntry(proven.path, assetRow.originalPath))) {
      return RETRY_LINK;
    }
    const upload = parse(assetRow.originalPath);
    const target = join(upload.dir, `${upload.name}-restored${upload.ext}`);
    if (await trashPathExists(target)) {
      return RETRY_LINK;
    }
    return withFileTrashMove(
      this.db,
      proven.path,
      proven.originalFileName || parse(proven.path).base,
      untrash,
      async (trx) => {
        const asset = await trx
          .selectFrom('asset')
          .select(['asset.id', 'asset.originalPath', 'asset.physicalOriginalFileId'])
          .select(
            sql<boolean>`exists (select 1 from public.asset_lock l where l."assetId" = asset.id) and ${encryptsFilesOf('asset')}`.as(
              'encrypted',
            ),
          )
          .where('asset.id', '=', asUuid(assetId))
          .where('asset.checksum', '=', file.checksum)
          .where('asset.libraryId', 'is', null)
          .where('asset.isExternal', '=', false)
          .where('asset.isOffline', '=', false)
          .where('asset.deletedAt', 'is', null)
          .forUpdate()
          .executeTakeFirst();
        if (!asset) {
          return;
        }
        if (asset.physicalOriginalFileId) {
          const physicalFile = await this.getPhysicalFile(asset.physicalOriginalFileId, trx);
          if (physicalFile && options.ingestion) {
            await this.requireIngestionClaim(trx, asset.id, file.checksum, options.ingestion);
          }
          return physicalFile ? { physicalFile, linked: physicalFile.canonicalAssetId !== asset.id } : undefined;
        }
        if (asset.encrypted || asset.originalPath !== assetRow.originalPath) {
          return RETRY_LINK;
        }
        const candidate = await this.getServerOriginalCandidate(file.checksum, file.sizeInBytes, {
          excludeAssetId: asset.id,
          kysely: trx,
        });
        if (candidate) {
          const candidateTarget = candidate.physicalOriginalFileId
            ? await this.getPhysicalFile(candidate.physicalOriginalFileId, trx)
            : undefined;
          const candidatePath = candidateTarget?.path ?? candidate.originalPath;
          if (candidatePath !== failedCandidatePath) {
            return RETRY_LINK;
          }
        }
        const { rows } = await sql<{ id: string; path: string }>`
          SELECT id, path FROM public.physical_file_trash
          WHERE id = ${proven.id}::uuid AND path = ${proven.path}
          FOR UPDATE`.execute(trx);
        const entry = rows[0];
        if (!entry || (await isLockedPath(entry.path)) || (await options.identify(entry.path)) !== proven.identity) {
          return RETRY_LINK;
        }
        if (options.ingestion) {
          await this.requireIngestionClaim(trx, asset.id, file.checksum, options.ingestion);
        }
        try {
          await untrash(entry.path, target);
        } catch (error) {
          if (
            (error as NodeJS.ErrnoException)?.code === 'ENOENT' &&
            !(await trashPathExists(entry.path)) &&
            !(await trashPathExists(target))
          ) {
            return RETRY_LINK;
          }
          throw error;
        }
        await sql`DELETE FROM public.physical_file_trash WHERE id = ${entry.id}::uuid`.execute(trx);
        const physicalFile = await this.registerOriginal(trx, {
          canonicalAssetId: asset.id,
          checksum: file.checksum,
          path: target,
          sizeInBytes: file.sizeInBytes,
        });
        await trx
          .updateTable('asset')
          .set({
            physicalOriginalFileId: physicalFile.id,
            originalPath: physicalFile.path,
            libraryPath: libraryPathOnRelink(physicalFile.path, true),
          })
          .where('id', '=', asUuid(asset.id))
          .execute();
        return { physicalFile, linked: true };
      },
      { targetPath: target, checksum: file.checksum },
    );
  }
  private linkUploadedOriginalOnce(
    assetId: string,
    file: { checksum: Buffer; sizeInBytes: number },
    options: Parameters<PhysicalFileRepository['linkUploadedOriginal']>[2],
    proof: { path: string; identity: string | null } | undefined,
    lastAttempt: boolean,
    kysely?: Transaction<DB>,
  ): Promise<undefined | typeof RETRY_LINK | { physicalFile: PhysicalFile; linked: boolean }> {
    const execute = async (trx: Transaction<DB>) => {
      await lockChecksum(trx, file.checksum);
      const asset = await trx
        .selectFrom('asset')
        .select(['asset.id', 'asset.originalPath', 'asset.physicalOriginalFileId'])
        // FL-721 (spec §6.1): an upload into an encrypted Locked keeps its own file, which is sealed next
        .select(
          sql<boolean>`exists (select 1 from public.asset_lock l where l."assetId" = asset.id) and ${encryptsFilesOf('asset')}`.as(
            'encrypted',
          ),
        )
        .where('asset.id', '=', asUuid(assetId))
        .where('asset.checksum', '=', file.checksum)
        .where('asset.libraryId', 'is', null)
        .where('asset.isExternal', '=', false)
        .where('asset.isOffline', '=', false)
        .where('asset.deletedAt', 'is', null)
        .forUpdate()
        .executeTakeFirst();
      if (!asset) {
        return;
      }
      if (asset.physicalOriginalFileId) {
        // already linked: a concurrent upload of the same content linked this one onto its file
        const physicalFile = await this.getPhysicalFile(asset.physicalOriginalFileId, trx);
        if (physicalFile && options.ingestion) {
          await this.requireIngestionClaim(trx, asset.id, file.checksum, options.ingestion);
        }
        return physicalFile ? { physicalFile, linked: physicalFile.canonicalAssetId !== asset.id } : undefined;
      }
      const candidate = asset.encrypted
        ? undefined
        : await this.getServerOriginalCandidate(file.checksum, file.sizeInBytes, {
            excludeAssetId: asset.id,
            kysely: trx,
          });
      if (candidate) {
        const target = candidate.physicalOriginalFileId
          ? await this.getPhysicalFile(candidate.physicalOriginalFileId, trx)
          : undefined;
        const path = target?.path ?? candidate.originalPath;
        if (proof?.path !== path && !lastAttempt) {
          // not the file whose proof was attempted: prove this one first, nothing is written yet
          return RETRY_LINK;
        }
        const proven = proof?.path === path ? proof.identity : null;
        // checked again under the path lock: a FileDelete that held it may have moved the file to the file
        // trash meanwhile, and a file changed since it was proven is not trusted; either way the upload
        // keeps its own file (or takes the trashed one back, below)
        const unchangedUnderLock = async (identity: string) => {
          await this.lockPath(trx, path);
          return (await options.identify(path)) === identity;
        };
        if (
          path !== asset.originalPath &&
          proven &&
          !(await isSameDirectoryEntry(path, asset.originalPath)) &&
          (await unchangedUnderLock(proven))
        ) {
          if (options.ingestion) {
            await this.requireIngestionClaim(trx, asset.id, file.checksum, options.ingestion);
          }
          const physicalFile =
            target ??
            (await this.registerOriginal(trx, {
              canonicalAssetId: candidate.id,
              checksum: file.checksum,
              path,
              sizeInBytes: file.sizeInBytes,
            }));
          // the candidate may have had no physical file yet: it becomes the primary of the one just made
          await trx
            .updateTable('asset')
            .set({
              physicalOriginalFileId: physicalFile.id,
              originalPath: physicalFile.path,
              libraryPath: libraryPathOnRelink(physicalFile.path, false),
            })
            .where('physicalOriginalFileId', 'is', null)
            .where((eb) => eb.or([eb('id', '=', asUuid(candidate.id)), eb('id', '=', asUuid(asset.id))]))
            .execute();
          return { physicalFile, linked: true };
        }
      }
      await this.lockPath(trx, asset.originalPath);
      if (options.ingestion) {
        await this.requireIngestionClaim(trx, asset.id, file.checksum, options.ingestion);
      }
      const physicalFile = await this.registerOriginal(trx, {
        canonicalAssetId: asset.id,
        checksum: file.checksum,
        path: asset.originalPath,
        sizeInBytes: file.sizeInBytes,
      });
      await trx
        .updateTable('asset')
        .set({ physicalOriginalFileId: physicalFile.id })
        .where('id', '=', asUuid(asset.id))
        .execute();
      return { physicalFile, linked: false };
    };
    return kysely ? execute(kysely) : this.db.transaction().execute(execute);
  }
  /**
   * For a generated file with no `physical_file` row (made before universal storage, and inherited by a
   * partner copy of such an asset): the asset that owns the file at `path`, chosen as a primary is
   * (`electNextCanonical`): the oldest live asset whose unedited generated file is there. Undefined when
   * no asset names the path.
   */
  async getGeneratedPathPrimaryAssetId(path: string): Promise<string | undefined> {
    const row = await this.db
      .selectFrom('asset_file')
      .innerJoin('asset', 'asset.id', 'asset_file.assetId')
      .select('asset.id')
      .where('asset_file.path', '=', path)
      .where('asset_file.isEdited', '=', false)
      .orderBy(sql`asset."deletedAt" IS NOT NULL`)
      .orderBy('asset.createdAt', 'asc')
      .orderBy('asset.id', 'asc')
      .limit(1)
      .executeTakeFirst();
    return row?.id;
  }
  /**
   * The stored originals whose primary asset is one of `ownerId`'s: read before that account's assets are
   * removed, so each can be handed to its next primary afterwards (`electNextCanonical`).
   */
  async getOriginalIdsWithPrimaryOwnedBy(ownerId: string): Promise<string[]> {
    const rows = await this.db
      .selectFrom('physical_file')
      .innerJoin('asset', 'asset.id', 'physical_file.canonicalAssetId')
      .select('physical_file.id')
      .where('asset.ownerId', '=', asUuid(ownerId))
      .where('physical_file.type', '=', PhysicalFileType.Original)
      .orderBy('physical_file.id')
      .execute();
    return rows.map(({ id }) => id);
  }
  /**
   * Shared stored originals whose primary asset was already deleted (canonicalAssetId IS NULL) but that
   * still have at least one referencing asset — catches partial-batch user-delete retries.
   */
  async getOriginalIdsWithoutPrimary(): Promise<string[]> {
    const rows = await this.db
      .selectFrom('physical_file')
      .select('physical_file.id')
      .where('physical_file.type', '=', PhysicalFileType.Original)
      .where('physical_file.canonicalAssetId', 'is', null)
      .where((eb) =>
        eb.exists(
          eb.selectFrom('asset').select('asset.id').whereRef('asset.physicalOriginalFileId', '=', 'physical_file.id'),
        ),
      )
      .orderBy('physical_file.id')
      .execute();
    return rows.map(({ id }) => id);
  }
  /**
   * Universal storage primary handover: once a shared original's primary asset is gone (its
   * `canonicalAssetId` was set null by the asset's removal), the oldest remaining asset that references
   * the file becomes primary, live assets before trashed ones. The generated files the new primary
   * shares follow it. Returns undefined when the file still has a primary or nothing references it.
   * The caller queues the new primary's storage-template move, so the file follows its new owner.
   */
  async electNextCanonical(physicalFileId: string): Promise<
    | {
        assetId: string;
      }
    | undefined
  > {
    const database = publicationDatabase(this.db);
    const physicalFile = await this.getPhysicalFile(physicalFileId, database);
    if (!physicalFile || physicalFile.canonicalAssetId) {
      return;
    }
    return database.transaction().execute(async (trx) => {
      await this.lockPath(trx, physicalFile.path);
      const current = await trx
        .selectFrom('physical_file')
        .select(['id', 'canonicalAssetId'])
        .where('id', '=', asUuid(physicalFileId))
        .forUpdate()
        .executeTakeFirst();
      if (!current || current.canonicalAssetId) {
        return;
      }
      const next = await trx
        .selectFrom('asset')
        .select('id')
        .where('physicalOriginalFileId', '=', asUuid(physicalFileId))
        .orderBy(sql`"deletedAt" IS NOT NULL`)
        .orderBy('createdAt', 'asc')
        .orderBy('id', 'asc')
        .limit(1)
        .executeTakeFirst();
      if (!next) {
        return;
      }
      await trx
        .updateTable('physical_file')
        .set({ canonicalAssetId: next.id })
        .where('id', '=', asUuid(physicalFileId))
        .execute();
      await trx
        .updateTable('physical_file')
        .set({ canonicalAssetId: next.id })
        .where('canonicalAssetId', 'is', null)
        .where('type', '!=', PhysicalFileType.Original)
        .where('id', 'in', (eb) =>
          eb
            .selectFrom('asset_file')
            .select('asset_file.physicalFileId')
            .where('asset_file.assetId', '=', asUuid(next.id))
            .where('asset_file.physicalFileId', 'is not', null),
        )
        .execute();
      return { assetId: next.id };
    });
  }
  private registerOriginal(
    trx: Transaction<DB>,
    values: {
      canonicalAssetId: string;
      checksum: Buffer;
      path: string;
      sizeInBytes: number;
    },
  ): Promise<PhysicalFile> {
    return trx
      .insertInto('physical_file')
      .values({ ...values, type: PhysicalFileType.Original })
      .onConflict((oc) =>
        oc.column('path').doUpdateSet((eb) => ({
          checksum: eb.ref('excluded.checksum'),
          sizeInBytes: eb.ref('excluded.sizeInBytes'),
          // FL-412: an existing primary keeps the file; only a row without one takes this asset
          canonicalAssetId: eb.fn.coalesce('physical_file.canonicalAssetId', 'excluded.canonicalAssetId'),
        })),
      )
      .returningAll()
      .executeTakeFirstOrThrow();
  }
  private async requireIngestionClaim(
    trx: Transaction<DB>,
    assetId: string,
    checksum: Buffer,
    ingestion: {
      resourceId: string;
      token: string;
      ownerId: string;
    },
  ) {
    const claim = await trx
      .selectFrom('asset_upload_resource')
      .innerJoin('user as uploadOwner', 'uploadOwner.id', 'asset_upload_resource.ownerId')
      .select('asset_upload_resource.id')
      .where('asset_upload_resource.id', '=', ingestion.resourceId)
      .where('asset_upload_resource.ownerId', '=', ingestion.ownerId)
      .where('resultAssetId', '=', assetId)
      .where('verifiedChecksum', '=', checksum)
      .where('ingestionToken', '=', ingestion.token)
      .where('ingestionLeaseExpiresAt', '>', sql<Date>`clock_timestamp()`)
      .where('state', '=', 'published')
      .where('ingested', '=', false)
      .where('uploadOwner.deletedAt', 'is', null)
      // the account's row only as far as keeping it from being deleted: its other uploads charge it meanwhile
      .forShare('asset_upload_resource')
      .forKeyShare('uploadOwner')
      .executeTakeFirst();
    if (!claim) {
      throw new ConflictException('Upload ingestion claim expired');
    }
  }
  /**
   * FL-412: whether another asset, live or in the trash, uses `assetId`'s original (the same stored file,
   * or the same path). Read before the asset is removed.
   */
  async isOriginalShared(assetId: string, kysely: Kysely<DB> = this.db): Promise<boolean> {
    const { rows } = await sql`SELECT 1 FROM public.asset removed
      JOIN public.asset other ON other.id <> removed.id AND (
        other."originalPath" = removed."originalPath"
        OR (removed."physicalOriginalFileId" IS NOT NULL
          AND other."physicalOriginalFileId" = removed."physicalOriginalFileId"))
      WHERE removed.id = ${assetId}::uuid
      LIMIT 1`.execute(kysely);
    return rows.length > 0;
  }
  /**
   * FL-2465: one photo of the signed-in person's own that uses `assetId`'s original too and that this session
   * shows them, to say which photo is in the way of an Undo. Never one that is Locked, hidden or in the trash,
   * and never another account's: `isOriginalShared` alone says that there is one.
   */
  async getOwnOriginalSharer(auth: AuthDto, assetId: string): Promise<{ id: string; name: string } | undefined> {
    return this.db
      .selectFrom('asset')
      .innerJoin('asset as shared', (join) =>
        join
          .on('shared.id', '=', asUuid(assetId))
          .on((eb) =>
            eb.or([
              eb('asset.originalPath', '=', eb.ref('shared.originalPath')),
              eb('asset.physicalOriginalFileId', '=', eb.ref('shared.physicalOriginalFileId')),
            ]),
          ),
      )
      .where('asset.id', '!=', asUuid(assetId))
      .where('asset.ownerId', '=', auth.user.id)
      .where('asset.deletedAt', 'is', null)
      .where('asset.status', '=', AssetStatus.Active)
      .where('asset.visibility', '!=', AssetVisibility.Hidden)
      .where(isNotLocked('asset'))
      .where(sql<boolean>`not ${hiddenFromSession(getHiddenContentQueryOptions(auth))}`)
      .select(['asset.id', 'asset.originalFileName as name'])
      .orderBy('asset.createdAt')
      .orderBy('asset.id')
      .limit(1)
      .executeTakeFirst();
  }

  /**
   * Media health: a verified copy of an asset's lost original (a re-upload, or an untracked file found
   * in the owner's storage) becomes its original again. Every record that pointed at the lost file
   * follows it, and their open "missing" findings resolve. False when the asset changed meanwhile.
   * The caller has checked the copy's digests and that the lost file is really gone.
   */
  async restoreLostOriginal(
    input: {
      assetId: string;
      expectedOriginalPath: string;
      originalPath: string;
      sha1: Buffer;
      sha256: Buffer;
      sizeInBytes: number;
      reason: 'restored_by_upload' | 'restored_from_untracked_file';
      /** FL-1337: what the history of each missing finding this resolves gains, written with it. */
      finding?: { evidence: Record<string, unknown>; steps: FindingStep[] };
      /** FL-2463: automatic restore: refuse inside the transaction if a person undid or kept the photo. */
      respectDeclined?: boolean;
    },
    /** FL-2458: the caller's own transaction, for a file that is only there if this succeeds. */
    transaction?: Transaction<DB>,
  ): Promise<boolean> {
    const restored = normalize(input.originalPath);
    const execute = async (trx: Transaction<DB>) => {
      for (const path of [input.expectedOriginalPath, restored].sort()) {
        await lockFilePath(trx, path);
      }
      const asset = await trx
        .selectFrom('asset')
        .select([
          'id',
          'originalPath',
          'libraryId',
          'isExternal',
          'physicalOriginalFileId',
          'checksum',
          'deletedAt',
          'status',
        ])
        .where('id', '=', asUuid(input.assetId))
        .forUpdate()
        .executeTakeFirst();
      // A photo in the Trash or awaiting removal (a resolved duplicate, say) is never brought back.
      if (
        !asset ||
        asset.deletedAt ||
        asset.status !== AssetStatus.Active ||
        asset.originalPath !== input.expectedOriginalPath ||
        asset.libraryId ||
        asset.isExternal ||
        !(asset.checksum.equals(input.sha256) || asset.checksum.equals(input.sha1))
      ) {
        return false;
      }
      if (input.respectDeclined) {
        const { rows } = await sql<{ declined: boolean }>`
          SELECT (
            ${putBackUndone(sql`${asset.id}::uuid`)}
            OR EXISTS (
              SELECT 1 FROM public.asset_health h
              WHERE h."assetId" = ${asset.id}::uuid AND h.category = 'missing'
                AND (
                  h.evidence->>'fixState' = 'left-as-is'
                  OR h.evidence->'autoRepairDeclined' = 'true'::jsonb
                  OR EXISTS (
                    SELECT 1 FROM public.asset_health_step s
                    WHERE s."healthId" = h.id AND s.step = 'undone'
                      AND s.facts->'redo' IS DISTINCT FROM 'true'::jsonb
                      AND (h.evidence->>'retriedAt' IS NULL
                        OR (h.evidence->>'retriedAt')::timestamptz <= s.at)
                  )
                )
            )
          ) AS declined`.execute(trx);
        if (rows[0]?.declined) {
          return false;
        }
      }
      const physical = asset.physicalOriginalFileId
        ? await trx
            .selectFrom('physical_file')
            .select(['id', 'path'])
            .where('id', '=', asset.physicalOriginalFileId)
            .forUpdate()
            .executeTakeFirst()
        : undefined;
      let physicalId: string;
      if (physical?.path === input.expectedOriginalPath) {
        physicalId = physical.id;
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
            canonicalAssetId: asset.id,
            checksum: input.sha256,
            path: restored,
            sizeInBytes: input.sizeInBytes,
            type: PhysicalFileType.Original,
          })
          .execute();
      }
      const moved = await trx
        .updateTable('asset')
        .set({
          originalPath: restored,
          physicalOriginalFileId: physicalId,
          isOffline: false,
          // The restored photo now owns its file; others sharing the lost file keep showing their own path.
          libraryPath: sql`CASE WHEN id = ${asset.id}::uuid THEN ${libraryPathOnRelink(restored, true)}
            ELSE ${libraryPathOnRelink(restored, false)} END`,
        })
        .where('originalPath', '=', input.expectedOriginalPath)
        .where('libraryId', 'is', null)
        .where('isExternal', '=', false)
        // Trashed sharers follow the file (they stay in the Trash); rows awaiting removal do not.
        .where('status', '!=', AssetStatus.Deleted)
        .returning('id')
        .execute();
      const ids = moved.map(({ id }) => id);
      await sql`INSERT INTO asset_checksum ("assetId", sha1, sha256, "sizeInBytes", "verifiedPaths", "linkCount", evidence, "verifiedAt", "updatedAt")
        SELECT id, ${input.sha1}, ${input.sha256}, ${input.sizeInBytes}, ARRAY[${restored}]::text[], 1,
          jsonb_build_object('source', 'recovery'), now(), now() FROM unnest(${ids}::uuid[]) id
        ON CONFLICT ("assetId") DO UPDATE SET sha1=EXCLUDED.sha1, sha256=EXCLUDED.sha256, "sizeInBytes"=EXCLUDED."sizeInBytes",
          "verifiedPaths"=EXCLUDED."verifiedPaths", evidence=EXCLUDED.evidence, "verifiedAt"=now(), "updatedAt"=now()`.execute(
        trx,
      );
      // The evidence is merged, so what the fix recorded (fixState, autoRepairDeclined) stays
      const evidence = {
        ...input.finding?.evidence,
        reason: input.reason,
        previousPath: input.expectedOriginalPath,
      };
      const { rows: resolved } = await sql<{
        id: string;
        assetId: string;
      }>`UPDATE asset_health SET "runId"=NULL, status='relinked', severity='info', "originalPath"=${restored},
          evidence=coalesce(evidence, '{}'::jsonb) || ${JSON.stringify(evidence)}::text::jsonb,
          "checkedAt"=now(), "resolvedAt"=now()
        WHERE "assetId"=ANY(${ids}::uuid[]) AND category='missing' AND "resolvedAt" IS NULL
        RETURNING id, "assetId"`.execute(trx);
      if (input.finding?.steps.length && resolved.length > 0) {
        await trx
          .insertInto('asset_health_step')
          .values(
            resolved.flatMap(({ id, assetId }) =>
              input.finding!.steps.map(({ step, outcome, facts, undo, assetId: stepAsset }) => ({
                healthId: id,
                assetId: stepAsset ?? assetId,
                step,
                outcome,
                facts: facts ?? {},
                undo: undo ?? null,
              })),
            ),
          )
          .execute();
      }
      return true;
    };
    return transaction ? execute(transaction) : this.db.transaction().execute(execute);
  }

  /**
   * FL-1537: undoes `restoreLostOriginal` for a file found on the drive. The photo and its file's record
   * point at the path the photo had before again, so the photo is missing as it was and the found file is
   * in nobody's library. No file is touched. False when the photo has moved on since (deleted, moved by the
   * storage template, or pointed elsewhere). FL-2458: only ever this one photo changes, so also false while
   * another photo uses its file, which would go missing with it. Part of the caller's transaction, which records it.
   */
  async revertRestoredOriginal(
    input: { assetId: string; foundPath: string; previousPath: string },
    transaction?: Transaction<DB>,
  ): Promise<boolean> {
    const found = normalize(input.foundPath);
    const execute = async (trx: Transaction<DB>) => {
      for (const path of [input.previousPath, found].sort()) {
        await lockFilePath(trx, path);
      }
      const asset = await trx
        .selectFrom('asset')
        .select(['id', 'originalPath', 'libraryId', 'isExternal', 'physicalOriginalFileId', 'status'])
        .where('id', '=', asUuid(input.assetId))
        .forUpdate()
        .executeTakeFirst();
      if (
        !asset ||
        asset.status === AssetStatus.Deleted ||
        asset.originalPath !== found ||
        asset.libraryId ||
        asset.isExternal
      ) {
        return false;
      }
      // under the paths' locks, which linking a photo to a file takes too
      if (await this.isOriginalShared(asset.id, trx)) {
        return false;
      }
      // a file path has one record: when another record has either path meanwhile, this is not undone
      const records = await trx
        .selectFrom('physical_file')
        .select('id')
        .where('path', 'in', [input.previousPath, found])
        .execute();
      if (records.some(({ id }) => id !== asset.physicalOriginalFileId)) {
        return false;
      }
      if (asset.physicalOriginalFileId) {
        await trx
          .updateTable('physical_file')
          .set({ path: input.previousPath })
          .where('id', '=', asset.physicalOriginalFileId)
          .where('path', '=', found)
          .execute();
      }
      await trx
        .updateTable('asset')
        .set({
          originalPath: input.previousPath,
          libraryPath: libraryPathOnRelink(input.previousPath, true),
        })
        .where('id', '=', asset.id)
        .execute();
      return true;
    };
    return transaction ? execute(transaction) : this.db.transaction().execute(execute);
  }

  getPhysicalFile(id: string, kysely: Kysely<DB> = this.db): Promise<PhysicalFile | undefined> {
    return kysely.selectFrom('physical_file').selectAll().where('id', '=', asUuid(id)).executeTakeFirst();
  }
  getOriginalPhysicalFile(assetId: string): Promise<PhysicalFile | undefined> {
    return this.db
      .selectFrom('asset')
      .innerJoin('physical_file', 'physical_file.id', 'asset.physicalOriginalFileId')
      .selectAll('physical_file')
      .where('asset.id', '=', asUuid(assetId))
      .executeTakeFirst();
  }
  async upsertPhysicalFile(input: PhysicalFileInput): Promise<PhysicalFile> {
    return this.db.transaction().execute((trx) =>
      trx
        .insertInto('physical_file')
        .values(input)
        .onConflict((oc) =>
          oc.column('path').doUpdateSet((eb) => ({
            checksum: eb.ref('excluded.checksum'),
            sizeInBytes: eb.ref('excluded.sizeInBytes'),
            type: eb.ref('excluded.type'),
            // FL-412: an existing primary keeps the file; only a row without one takes this asset
            canonicalAssetId: eb.fn.coalesce('physical_file.canonicalAssetId', 'excluded.canonicalAssetId'),
          })),
        )
        .returningAll()
        .executeTakeFirstOrThrow(),
    );
  }
  async ensureOriginalPhysicalFile(assetId: string): Promise<PhysicalFile | undefined> {
    const execute = async (trx: Transaction<DB>) => {
      const asset = await trx
        .selectFrom('asset')
        .innerJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
        .leftJoin('physical_file', 'physical_file.id', 'asset.physicalOriginalFileId')
        .select([
          'asset.id',
          'asset.originalPath',
          'asset.checksum',
          'asset.physicalOriginalFileId',
          'asset_exif.fileSizeInByte as sizeInBytes',
          'physical_file.id as existingPhysicalFileId',
        ])
        .where('asset.id', '=', asUuid(assetId))
        .where('asset.libraryId', 'is', null)
        .where('asset.isExternal', '=', false)
        .where('asset.isOffline', '=', false)
        .where('asset.deletedAt', 'is', null)
        .executeTakeFirst();
      if (!asset || !asset.sizeInBytes) {
        return;
      }
      if (asset.existingPhysicalFileId) {
        return trx
          .selectFrom('physical_file')
          .selectAll()
          .where('id', '=', asUuid(asset.existingPhysicalFileId))
          .executeTakeFirst();
      }
      const physicalFile = await trx
        .insertInto('physical_file')
        .values({
          canonicalAssetId: asset.id,
          checksum: asset.checksum,
          path: asset.originalPath,
          sizeInBytes: Number(asset.sizeInBytes),
          type: PhysicalFileType.Original,
        })
        .onConflict((oc) =>
          oc.column('path').doUpdateSet((eb) => ({
            checksum: eb.ref('excluded.checksum'),
            sizeInBytes: eb.ref('excluded.sizeInBytes'),
            // FL-412: an existing primary keeps the file; only a row without one takes this asset
            canonicalAssetId: eb.fn.coalesce('physical_file.canonicalAssetId', 'excluded.canonicalAssetId'),
          })),
        )
        .returningAll()
        .executeTakeFirstOrThrow();
      await trx
        .updateTable('asset')
        .set({
          physicalOriginalFileId: physicalFile.id,
          originalPath: physicalFile.path,
          libraryPath: libraryPathOnRelink(physicalFile.path, physicalFile.canonicalAssetId === asset.id),
        })
        .where('id', '=', asUuid(asset.id))
        .execute();
      return physicalFile;
    };
    return this.db.isTransaction ? execute(this.db as Transaction<DB>) : this.db.transaction().execute(execute);
  }
  // Aliases an asset onto a file another asset already owns, so it takes the
  // path lock: without it this can add a reference to a path a concurrent
  // FileDelete job has already counted as unreferenced.
  async linkAssetToOriginalPhysicalFile(
    assetId: string,
    physicalFile: Pick<PhysicalFile, 'id' | 'path'>,
    expected?: {
      masterOwnerId: string;
      checksum: Buffer;
      size: number;
      ingestion: {
        resourceId: string;
        token: string;
        ownerId: string;
      };
    },
  ) {
    await this.withPathLock(physicalFile.path, async (trx) => {
      if (expected) {
        const claim = await trx
          .selectFrom('asset_upload_resource')
          .innerJoin('user as uploadOwner', 'uploadOwner.id', 'asset_upload_resource.ownerId')
          .select('asset_upload_resource.id')
          .where('asset_upload_resource.id', '=', expected.ingestion.resourceId)
          .where('asset_upload_resource.ownerId', '=', expected.ingestion.ownerId)
          .where('resultAssetId', '=', assetId)
          .where('verifiedChecksum', '=', expected.checksum)
          .where('ingestionToken', '=', expected.ingestion.token)
          .where('ingestionLeaseExpiresAt', '>', sql<Date>`clock_timestamp()`)
          .where('state', '=', 'published')
          .where('ingested', '=', false)
          .where('uploadOwner.deletedAt', 'is', null)
          .forShare('asset_upload_resource')
          .forKeyShare('uploadOwner')
          .executeTakeFirst();
        if (!claim) {
          throw new ConflictException('Upload ingestion claim expired');
        }
        const current = await trx
          .selectFrom('physical_file')
          .innerJoin('asset', 'asset.id', 'physical_file.canonicalAssetId')
          .innerJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
          .innerJoin('user as masterOwner', 'masterOwner.id', 'asset.ownerId')
          .select('physical_file.id')
          .where('physical_file.id', '=', physicalFile.id)
          .where('physical_file.path', '=', physicalFile.path)
          .where('physical_file.checksum', '=', expected.checksum)
          .where('physical_file.sizeInBytes', '=', expected.size)
          .where('asset.ownerId', '=', expected.masterOwnerId)
          .where('asset.libraryId', 'is', null)
          .where('asset.isExternal', '=', false)
          .where('asset.isOffline', '=', false)
          .where('asset.deletedAt', 'is', null)
          .where('asset.status', '=', AssetStatus.Active)
          .where('asset.checksum', '=', expected.checksum)
          .where('asset_exif.fileSizeInByte', '=', expected.size)
          .where('asset.originalPath', '=', physicalFile.path)
          .where('masterOwner.deletedAt', 'is', null)
          .forShare(['physical_file', 'asset', 'asset_exif'])
          .forKeyShare('masterOwner')
          .executeTakeFirst();
        if (!current) {
          throw new ConflictException('Physical upload target changed');
        }
      }
      const linked = await trx
        .updateTable('asset')
        .set({
          physicalOriginalFileId: physicalFile.id,
          originalPath: physicalFile.path,
          libraryPath: libraryPathOnRelink(physicalFile.path, false),
        })
        .where('id', '=', asUuid(assetId))
        .$if(!!expected, (qb) =>
          qb
            .where('ownerId', '=', expected!.ingestion.ownerId)
            .where('checksum', '=', expected!.checksum)
            .where('deletedAt', 'is', null),
        )
        .executeTakeFirst();
      if (expected && linked.numUpdatedRows !== 1n) {
        throw new ConflictException('Upload destination changed');
      }
    });
  }
  async isOriginalCanonical(assetId: string, physicalFileId: string, kysely: Kysely<DB> = this.db): Promise<boolean> {
    const physicalFile = await this.getPhysicalFile(physicalFileId, kysely);
    return physicalFile?.canonicalAssetId === assetId;
  }
  /**
   * Point an asset back at its own original file (FL-73): the rollback a verified physical
   * deduplication offers for a copy whose own file is still on disk. The file gets its own physical
   * file row with the asset as canonical owner (or, when another asset already owns that row, the
   * asset shares it: FL-412), under the path's lock so a concurrent removal cannot count the path
   * unreferenced in between. Nothing on disk is written.
   */
  async restoreOriginalPhysicalFile(
    assetId: string,
    file: {
      path: string;
      checksum: Buffer;
      sizeInBytes: number;
    },
    kysely?: Transaction<DB>,
  ): Promise<PhysicalFile> {
    const execute = async (trx: Transaction<DB>) => {
      const asset = await trx
        .selectFrom('asset')
        .select('id')
        .where('id', '=', asUuid(assetId))
        .forUpdate()
        .executeTakeFirst();
      if (!asset) {
        throw new ConflictException('The photo no longer exists; nothing can be restored');
      }
      const physicalFile = await trx
        .insertInto('physical_file')
        .values({
          canonicalAssetId: assetId,
          checksum: file.checksum,
          path: file.path,
          sizeInBytes: file.sizeInBytes,
          type: PhysicalFileType.Original,
        })
        .onConflict((oc) =>
          oc.column('path').doUpdateSet((eb) => ({
            checksum: eb.ref('excluded.checksum'),
            sizeInBytes: eb.ref('excluded.sizeInBytes'),
            // FL-412: an existing primary keeps the file; only a row without one takes this asset
            canonicalAssetId: eb.fn.coalesce('physical_file.canonicalAssetId', 'excluded.canonicalAssetId'),
          })),
        )
        .returningAll()
        .executeTakeFirstOrThrow();
      await trx
        .updateTable('asset')
        .set({
          physicalOriginalFileId: physicalFile.id,
          originalPath: physicalFile.path,
          libraryPath: libraryPathOnRelink(physicalFile.path, physicalFile.canonicalAssetId === assetId),
        })
        .where('id', '=', asUuid(assetId))
        .execute();
      return physicalFile;
    };
    return kysely ? execute(kysely) : this.withPathLock(file.path, execute);
  }
  // Moves a physical file onto `path`, which makes that path referenced. Locks both old and new paths
  // and scopes strictly to the asset's own `physicalOriginalFileId`.
  async updateOriginalPhysicalPathForAsset(assetId: string, path: string) {
    const current = await this.db
      .selectFrom('asset')
      .innerJoin('physical_file', 'physical_file.id', 'asset.physicalOriginalFileId')
      .select(['physical_file.id', 'physical_file.path'])
      .where('asset.id', '=', asUuid(assetId))
      .where('physical_file.canonicalAssetId', '=', asUuid(assetId))
      .where('physical_file.type', '=', PhysicalFileType.Original)
      .executeTakeFirst();
    if (!current || current.path === path) {
      return;
    }
    await this.db.transaction().execute(async (trx) => {
      for (const lockedPath of [...new Set([current.path, path])].toSorted()) {
        await this.lockPath(trx, lockedPath);
      }
      const physicalFile = await trx
        .selectFrom('asset')
        .innerJoin('physical_file', 'physical_file.id', 'asset.physicalOriginalFileId')
        .select(['physical_file.id', 'physical_file.path'])
        .where('asset.id', '=', asUuid(assetId))
        .where('physical_file.id', '=', asUuid(current.id))
        .where('physical_file.canonicalAssetId', '=', asUuid(assetId))
        .where('physical_file.type', '=', PhysicalFileType.Original)
        .forUpdate()
        .executeTakeFirst();
      if (!physicalFile || physicalFile.path === path || physicalFile.path !== current.path) {
        return;
      }
      await trx.updateTable('physical_file').set({ path }).where('id', '=', physicalFile.id).execute();
      await trx
        .updateTable('asset')
        .set({ originalPath: path })
        .where('physicalOriginalFileId', '=', physicalFile.id)
        .execute();
    });
  }
  async getCanonicalGeneratedFile(assetId: string, type: AssetFileType, renditionIdentity?: string | null) {
    const hdr = type === AssetFileType.HdrPreview || type === AssetFileType.HdrFullSize;
    if (hdr && !renditionIdentity) return;
    const videoCover = type === AssetFileType.Preview || type === AssetFileType.Thumbnail;
    const identified = hdr || !!renditionIdentity;
    const physicalType = this.toPhysicalFileType(type);
    const registered = await this.db
      .selectFrom('asset as duplicateAsset')
      .innerJoin('physical_file as originalPhysical', 'originalPhysical.id', 'duplicateAsset.physicalOriginalFileId')
      .innerJoin('physical_file as generatedPhysical', (join) =>
        join
          .onRef('generatedPhysical.canonicalAssetId', '=', 'originalPhysical.canonicalAssetId')
          .on('generatedPhysical.type', '=', physicalType),
      )
      .$if(identified, (query) =>
        query
          .innerJoin('asset_file as generatedFile', (join) =>
            join.onRef('generatedFile.physicalFileId', '=', 'generatedPhysical.id').on('generatedFile.type', '=', type),
          )
          .where('generatedFile.renditionIdentity', '=', renditionIdentity!),
      )
      .select(['generatedPhysical.id', 'generatedPhysical.path', 'generatedPhysical.canonicalAssetId'])
      .where('duplicateAsset.id', '=', asUuid(assetId))
      .$if(videoCover && !renditionIdentity, (query) => query.where('duplicateAsset.type', '!=', AssetType.Video))
      .whereRef('duplicateAsset.id', '!=', 'originalPhysical.canonicalAssetId')
      .executeTakeFirst();
    if (registered) {
      return registered;
    }
    // Pre-upgrade derivatives still belong to the original's primary, even before registration.
    return this.db
      .selectFrom('asset as duplicateAsset')
      .innerJoin('physical_file as originalPhysical', 'originalPhysical.id', 'duplicateAsset.physicalOriginalFileId')
      .innerJoin('asset_file as generated', 'generated.assetId', 'originalPhysical.canonicalAssetId')
      .select(['generated.physicalFileId as id', 'generated.path', 'originalPhysical.canonicalAssetId'])
      .where('duplicateAsset.id', '=', asUuid(assetId))
      .$if(videoCover && !renditionIdentity, (query) => query.where('duplicateAsset.type', '!=', AssetType.Video))
      .whereRef('duplicateAsset.id', '!=', 'originalPhysical.canonicalAssetId')
      .where('generated.type', '=', type)
      .where('generated.isEdited', '=', false)
      .$if(identified, (query) => query.where('generated.renditionIdentity', '=', renditionIdentity!))
      .executeTakeFirst();
  }
  // Same aliasing hazard as linkAssetToOriginalPhysicalFile, for derivatives.
  async linkGeneratedFile(
    assetId: string,
    type: AssetFileType,
    physicalFileId: string,
    path: string,
    expected?: { path: string; renditionIdentity?: string | null },
  ) {
    await this.withPathLock(path, (trx) =>
      trx
        .updateTable('asset_file')
        .set({ physicalFileId, path })
        .where('assetId', '=', asUuid(assetId))
        .where('type', '=', type)
        .where('isEdited', '=', false)
        .$if(!!expected, (query) =>
          query
            .where('path', '=', expected!.path)
            .where(sql<boolean>`"renditionIdentity" IS NOT DISTINCT FROM ${expected!.renditionIdentity ?? null}`),
        )
        .execute(),
    );
  }
  private countPathReferencesIn(trx: Transaction<DB>, path: string, physicalFileId?: string): Promise<number> {
    return countPathReferences(trx, path, physicalFileId);
  }
  /** Advisory lock guarding one path against concurrent reference changes (`lockFilePath`). */
  private async lockPath(trx: Transaction<DB>, path: string): Promise<void> {
    await lockFilePath(trx, path);
  }
  // Keep the path lock and reference-changing writes in the same transaction.
  private async withPathLock<T>(path: string, callback: (trx: Transaction<DB>) => Promise<T>): Promise<T> {
    return this.db.transaction().execute(async (trx) => {
      await this.lockPath(trx, path);
      return callback(trx);
    });
  }
  /** Owner restore runs after remote staging, under the existing reference-writer path lock. */
  async withOwnerRestorePath<T>(
    path: string,
    assetId: string,
    ownerId: string,
    callback: () => Promise<T>,
    derivative?: {
      type: AssetFileType;
      isEdited: boolean;
    },
  ): Promise<T> {
    const execute = async (trx: Transaction<DB>) => {
      const access = await this.ownerRestorePathAccess(trx, path, assetId, ownerId, derivative);
      if (!access.mutable) throw new Error('Owner restore destination unavailable');
      return callback();
    };
    return this.db.isTransaction ? execute(this.db as Transaction<DB>) : this.db.transaction().execute(execute);
  }
  /** Buddy's recomputed immutable project target, under its live administrator/project transaction. */
  async withStudioRestorePath<T>(
    path: string,
    projectId: string,
    ownerId: string,
    sha256: string,
    callback: () => Promise<T>,
  ): Promise<T> {
    if (!this.db.isTransaction || !/^[a-f0-9]{64}$/.test(sha256))
      throw new Error('Studio restore requires its authorization transaction');
    const trx = this.db as Transaction<DB>;
    await lockFilePath(trx, path);
    const physical = await trx.selectFrom('physical_file').select('id').where('path', '=', path).executeTakeFirst();
    const references = await this.countPathReferencesIn(trx, path, physical?.id);
    const { rows } = await sql<{
      count: string;
    }>`SELECT count(*) FROM (
      SELECT 1 FROM public.studio_project_import imported
      WHERE imported.path=${path} AND imported."projectId"=${projectId}::uuid
        AND imported."ownerId"=${ownerId}::uuid AND imported.checksum=${sha256}
      UNION ALL SELECT 1 FROM public.studio_generated_resource generated
      WHERE generated.path=${path} AND generated."projectId"=${projectId}::uuid
        AND generated."ownerId"=${ownerId}::uuid AND generated.checksum=${sha256}
      UNION ALL SELECT 1 FROM public.studio_export_version exported
      WHERE exported."outputPath"=${path} AND exported."projectId"=${projectId}::uuid
        AND exported."ownerId"=${ownerId}::uuid AND exported."outputChecksum"=${Buffer.from(sha256, 'hex')}
      UNION ALL SELECT 1 FROM public.studio_export_version exported
      WHERE exported."subtitlePath"=${path} AND exported."projectId"=${projectId}::uuid
        AND exported."ownerId"=${ownerId}::uuid AND exported."subtitleChecksum"=${Buffer.from(sha256, 'hex')}
    ) owned`.execute(trx);
    if (physical || references !== Number(rows[0].count))
      throw new Error('Studio restore destination is shared or pinned');
    return callback();
  }
  /** Inspection has no mutation callback. A supplied transaction keeps the path lock for its metadata checks. */
  async inspectOwnerRestorePath(
    path: string,
    assetId: string,
    ownerId: string,
    derivative?: {
      type: AssetFileType;
      isEdited: boolean;
    },
  ): Promise<void> {
    const execute = async (trx: Transaction<DB>) => {
      const access = await this.ownerRestorePathAccess(trx, path, assetId, ownerId, derivative);
      if (!access.inspectable) throw new Error('Owner restore destination unavailable');
    };
    return this.db.isTransaction ? execute(this.db as Transaction<DB>) : this.db.transaction().execute(execute);
  }
  private async ownerRestorePathAccess(
    trx: Transaction<DB>,
    path: string,
    assetId: string,
    ownerId: string,
    derivative?: {
      type: AssetFileType;
      isEdited: boolean;
    },
  ) {
    const barrier = await sql<{
      locked: boolean;
    }>`SELECT pg_try_advisory_xact_lock_shared(${BUDDY_CAPTURE_LOCK}::bigint) AS locked`.execute(trx);
    if (!barrier.rows[0]?.locked) throw new Error('Backup is capturing file ownership; retry this restore');
    const lock = await sql<{
      locked: boolean;
    }>`SELECT pg_try_advisory_xact_lock(${filePathLockKey(path)}::bigint) AS locked`.execute(trx);
    if (!lock.rows[0]?.locked) throw new Error('Owner restore destination is changing');
    const physical = await trx.selectFrom('physical_file').select('id').where('path', '=', path).executeTakeFirst();
    const references = await this.countPathReferencesIn(trx, path, physical?.id);
    const own = await trx
      .selectFrom('asset')
      .select('id')
      .where('id', '=', assetId)
      .where('ownerId', '=', ownerId)
      .where('originalPath', '=', path)
      .executeTakeFirst();
    const ownFiles = await trx
      .selectFrom('asset_file')
      .innerJoin('asset', 'asset.id', 'asset_file.assetId')
      .select(['asset_file.assetId', 'asset_file.physicalFileId'])
      .where('asset_file.assetId', '=', assetId)
      .where('asset.ownerId', '=', ownerId)
      .where('asset_file.path', '=', path)
      .where('asset_file.type', '=', derivative?.type ?? AssetFileType.Sidecar)
      .$if(!!derivative, (query) => query.where('asset_file.isEdited', '=', derivative!.isEdited))
      .execute();
    // Any other original, derivative, history or retained reference refuses publication, even same-owner.
    return {
      inspectable: (!physical && references === 0) || !!own || ownFiles.length > 0,
      mutable:
        references <= (own ? 1 : 0) + ownFiles.length &&
        (!physical || !!own || ownFiles.some((file) => derivative && file.physicalFileId === physical.id)),
    };
  }
  /**
   * Unlinks `path` only while nothing references it, holding the path's
   * advisory lock across the count and the unlink so a writer cannot introduce
   * a reference in between. Every method that can point a new row at an
   * existing file takes the same lock, which is what makes the count still
   * true at the moment `unlink` runs.
   *
   * The physical_file row is cleaned up in the same transaction, so a failed
   * unlink leaves both the file and its row intact.
   *
   * FL-169: `removedAssetId` names an asset whose removal queued this delete inside its transaction
   * while holding this path's lock. Holding the lock here means that transaction has ended; if the
   * asset still exists it rolled back, and the path is kept even when no counted row names it (a
   * video duplicate frame, a develop revision output: those are not counted
   * by `countPathReferencesIn`, which is why the asset's survival keeps them).
   */
  async deleteUnreferencedPath(
    path: string,
    unlink: () => Promise<void>,
    options: {
      removedAssetId?: string;
      orphanStudioImport?: {
        projectId: string;
        id: string;
        ownerId: string;
        checksum: string;
        sizeBytes: number;
      };
      retiredStudioExport?: {
        id: string;
        ownerId: string;
        checksum: Buffer | null;
        sizeBytes: number | null;
        role?: 'media' | 'subtitle';
      };
      /**
       * Moves an unreferenced original into the file trash instead of unlinking it. An original is a path
       * with an `original` physical file row, or `original` here (an unregistered original being removed).
       */
      trash?: {
        move: PhysicalFileTrashMove;
        original?: TrashedOriginal;
      };
    } = {},
  ): Promise<{
    deleted: boolean;
    references: number;
    trashed?: boolean;
  }> {
    const shouldTrash =
      options.trash &&
      (options.trash.original ||
        (await this.db.selectFrom('physical_file').select('type').where('path', '=', path).executeTakeFirst())?.type ===
          PhysicalFileType.Original);
    const execute = async (trx: Transaction<DB>, trashId?: string) => {
      if (options.removedAssetId) {
        const kept = await trx
          .selectFrom('asset')
          .select('id')
          .where('id', '=', asUuid(options.removedAssetId))
          .executeTakeFirst();
        if (kept) {
          return { deleted: false, references: 1 };
        }
      }
      const imported = options.orphanStudioImport;
      const exported = options.retiredStudioExport;
      if (imported && exported) throw new Error('Only one Studio file identity can be released');
      if (imported) {
        // A restored project can recreate an absent ID. Do not wait in the reverse lock order
        // of its project-before-path transaction, or credit an import that has since changed.
        const lock = await sql<{
          locked: boolean;
        }>`SELECT pg_try_advisory_xact_lock(hashtextextended(
          ${`buddy-studio:${imported.projectId}`},0)) AS locked`.execute(trx);
        if (!lock.rows[0]?.locked) return { deleted: false, references: 1 };
        const orphan = await sql`SELECT item.id FROM public.studio_project_import item
          WHERE item."projectId"=${imported.projectId}::uuid AND item.id=${imported.id}::uuid
            AND item."ownerId"=${imported.ownerId}::uuid AND item.path=${path}
            AND item.checksum=${imported.checksum} AND item."sizeBytes"=${imported.sizeBytes}
            AND NOT EXISTS (SELECT 1 FROM public.studio_project project WHERE project.id=item."projectId")
          FOR UPDATE`.execute(trx);
        if (orphan.rows.length === 0) return { deleted: false, references: 1 };
      }
      if (exported) {
        const subtitle = exported.role === 'subtitle';
        const retired = await trx
          .selectFrom('studio_export_version')
          .select(['id', 'renderOperationId'])
          .where('id', '=', exported.id)
          .where('ownerId', '=', exported.ownerId)
          .where(subtitle ? 'subtitlePath' : 'outputPath', '=', path)
          .where(subtitle ? 'subtitleRemovedAt' : 'outputRemovedAt', 'is', null)
          .where(
            sql<boolean>`${sql.ref(subtitle ? 'subtitleChecksum' : 'outputChecksum')} IS NOT DISTINCT FROM ${exported.checksum}::bytea`,
          )
          .where(
            sql<boolean>`${sql.ref(subtitle ? 'subtitleSizeInBytes' : 'outputSizeInBytes')} IS NOT DISTINCT FROM ${exported.sizeBytes}::bigint`,
          )
          .where((eb) =>
            eb.or([
              eb('state', 'in', [StudioExportVersionState.Failed, StudioExportVersionState.Cancelled]),
              eb.and([
                eb('state', '=', StudioExportVersionState.Published),
                eb('scope', '=', StudioExportScope.Project),
                eb('projectId', 'is', null),
              ]),
              ...(subtitle
                ? [
                    eb.and([
                      eb('state', '=', StudioExportVersionState.Published),
                      eb('scope', '=', StudioExportScope.Library),
                      eb('resultAssetId', 'is', null),
                    ]),
                  ]
                : []),
            ]),
          )
          .forUpdate()
          .executeTakeFirst();
        if (!retired) return { deleted: false, references: 1 };
        // The terminal version may share its exact staging inode with its own retained seq0 receipt.
        // Release only that matching role; other operations, attempts and Buddy pins still count.
        if (retired.renderOperationId)
          await trx
            .updateTable('media_operation_checkpoint')
            .set(
              subtitle
                ? {
                    subtitlePath: null,
                    subtitleChecksum: null,
                    subtitleSizeInBytes: null,
                    state: MediaOperationCheckpointState.Invalid,
                  }
                : {
                    outputPath: null,
                    outputChecksum: null,
                    sizeInBytes: null,
                    state: MediaOperationCheckpointState.Invalid,
                  },
            )
            .where('operationId', '=', retired.renderOperationId)
            .where('sequence', '=', 0)
            .where(subtitle ? 'subtitlePath' : 'outputPath', '=', path)
            .where(
              sql<boolean>`${sql.ref(subtitle ? 'subtitleChecksum' : 'outputChecksum')} IS NOT DISTINCT FROM ${exported.checksum}::bytea`,
            )
            .where(
              sql<boolean>`${sql.ref(subtitle ? 'subtitleSizeInBytes' : 'sizeInBytes')} IS NOT DISTINCT FROM ${exported.sizeBytes}::bigint`,
            )
            .execute();
      }
      const physicalFile = await trx
        .selectFrom('physical_file')
        .select(['id', 'type', 'checksum', 'sizeInBytes'])
        .where('path', '=', path)
        .executeTakeFirst();
      // Only this exact orphan row may be released. Other imports, generated outputs, live
      // assets and Buddy capture pins remain references, even when owned by the same person.
      const references =
        (await this.countPathReferencesIn(trx, path, physicalFile?.id)) -
        (imported || exported ? 1 : 0) -
        (trashId ? 1 : 0);
      if (references > 0) {
        await sql`UPDATE public.buddy_backup_reference SET "deleteRequested" = true WHERE path = ${path} AND NOT released`.execute(
          trx,
        );
        return { deleted: false, references };
      }
      // universal storage: an original is never unlinked by a job. Its last copy goes to the file trash,
      // which only an administrator empties (spec §3.5); generated files are deleted as before.
      const original = options.trash?.original;
      if (options.trash && !trashId && (physicalFile?.type === PhysicalFileType.Original || original)) {
        throw new ConflictException('Original registration changed; retry file trash');
      }
      const trashed =
        options.trash && !imported && !exported && (physicalFile?.type === PhysicalFileType.Original || original)
          ? await trashUnreferencedOriginal(
              trx,
              path,
              options.trash.move,
              {
                physicalFileId: physicalFile?.id ?? null,
                checksum: physicalFile?.checksum ?? original!.checksum,
                sizeInBytes: physicalFile ? Number(physicalFile.sizeInBytes) : original!.sizeInBytes,
                lastOwnerId: original?.ownerId ?? null,
                lastAssetId: original?.assetId ?? options.removedAssetId ?? null,
                originalFileName: original?.originalFileName ?? parse(path).base,
              },
              trashId!,
            )
          : undefined;
      if (!trashed) {
        await unlink();
      }
      if (imported) {
        // The row is the durable retry intent: retain it through pin deferral and unlink failure.
        // A crash after unlink but before commit retries the same idempotent unlink next sweep.
        await sql`DELETE FROM public.studio_project_import
          WHERE "projectId"=${imported.projectId}::uuid AND id=${imported.id}::uuid`.execute(trx);
      }
      if (exported)
        await trx
          .updateTable('studio_export_version')
          .set({
            ...(exported.role === 'subtitle'
              ? {
                  subtitlePath: null,
                  subtitleChecksum: null,
                  subtitleSizeInBytes: null,
                  subtitleRemovedAt: sql<Date>`clock_timestamp()`,
                }
              : { outputPath: null, outputRemovedAt: sql<Date>`clock_timestamp()` }),
            updatedAt: sql<Date>`clock_timestamp()`,
          })
          .where('id', '=', exported.id)
          .execute();
      if (physicalFile) {
        await trx.deleteFrom('physical_file').where('id', '=', physicalFile.id).execute();
      }
      return trashed ? { deleted: true, references: 0, trashed: true } : { deleted: true, references: 0 };
    };
    return shouldTrash
      ? withFileTrashMove(
          this.db,
          path,
          options.trash!.original?.originalFileName ?? parse(path).base,
          options.trash!.move,
          execute,
        )
      : this.withPathLock(path, execute);
  }
  private toPhysicalFileType(type: AssetFileType) {
    switch (type) {
      case AssetFileType.Thumbnail: {
        return PhysicalFileType.Thumbnail;
      }
      case AssetFileType.HdrPreview: {
        return PhysicalFileType.HdrPreview;
      }
      case AssetFileType.HdrFullSize: {
        return PhysicalFileType.HdrFullSize;
      }
      case AssetFileType.Preview: {
        return PhysicalFileType.Preview;
      }
      case AssetFileType.FullSize: {
        return PhysicalFileType.FullSize;
      }
      case AssetFileType.EncodedVideo: {
        return PhysicalFileType.EncodedVideo;
      }
      default: {
        throw new Error(`Unsupported physical generated file type: ${type}`);
      }
    }
  }
}
