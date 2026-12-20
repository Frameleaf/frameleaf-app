import { type Kysely, sql } from 'kysely';
import type { AssetFile } from 'src/database.js';
import type { VideoEditVersion } from 'src/repositories/asset-edit.repository.js';
import type { AssetLedgerReason } from 'src/repositories/asset-ledger.repository.js';
import type { SmartAlbumRepository } from 'src/repositories/smart-album.repository.js';
import type { DB } from 'src/schema/index.js';
import { AssetFileType, AssetPathType, AssetStatus, AssetVisibility, StudioExportVersionState } from 'src/enum.js';
import { recordLedgerAccountRemoved, recordLedgerRemoved } from 'src/repositories/asset-ledger.repository.js';
import { lockFilePath } from 'src/repositories/physical-file.repository.js';
import { companionFileName } from 'src/utils/asset-companion.js';
import { anyUuid, asUuid, hiddenByOwnerRules } from 'src/utils/database.js';
import { isLocked } from 'src/utils/locked.js';
import { getEditedMasterLineagePath } from 'src/utils/media-policy.js';

// ============================================================================
// Removal, Move & Studio HDR Types & Constants
// ============================================================================

export type AssetMovePathType = AssetPathType | AssetFileType;

export type AssetPendingMove = {
  pathType: AssetMovePathType;
  oldPath: string;
  newPath: string;
  stagedPath: string;
};

export type RemovedAsset = {
  originalPath: string;
  reservationTemporaryPath: string | null;
  additionalOriginals: { path: string; originalFileName: string; checksum: Buffer; sizeInBytes: number }[];
  files: AssetFile[];
  derivedPaths: string[];
  videoEditPaths?: string[];
  pendingMoves: AssetPendingMove[];
};

export type AssetFileMove = {
  moveId: string;
  assetId: string;
  pathType: AssetMovePathType;
  from: string;
  source: string;
  to: string;
};

export type AssetFileMoveResult = 'moved' | 'failed' | 'removed' | 'changed' | 'deferred' | 'mismatched' | 'taken';

export type AssetFileMoveOperations = {
  rename: () => Promise<boolean>;
  finish: () => Promise<void>;
  undo: () => Promise<void>;
};

export type AssetFileRelease = {
  files: (removed: RemovedAsset) => string[];
  queue: (files: string[]) => Promise<void>;
  deletedAt?: Date | null;
};

export type DeletedOwnerAsset = {
  id: string;
  originalPath: string;
  originalFileName: string;
  checksum: Buffer;
  sizeInBytes: number;
  reservationTemporaryPath: string | null;
  libraryId: string | null;
  isOffline: boolean;
};

export const getStagedMovePath = (to: string, moveId: string) => `${to}.${moveId}.moving`;

export const ASSET_MOVE_PATH_TYPES: ReadonlySet<string> = new Set<string>([
  ...Object.values(AssetPathType),
  ...Object.values(AssetFileType),
]);

export const studioHdrSourceFingerprint = sql<Buffer>`sha256(a.checksum || convert_to(extract(epoch FROM a."fileModifiedAt")::text, 'UTF8'))`;

const REMOVE_ATTEMPTS = 3;
const DELETE_ALL_BATCH_SIZE = 2000;

class RemovalLocksChanged extends Error {
  constructor() {
    super('The paths or stack of the asset changed during its removal');
  }
}

// ============================================================================
// Derived Path & Preservation Helpers
// ============================================================================

export const getStudioHdrIntermediatePathsTx = async (ids: string[], db: Kysely<DB>): Promise<string[]> => {
  const { rows } = await sql<{ path: string | null }>`
      SELECT path FROM public.studio_hdr_intermediate WHERE "assetId" = ANY(${ids}::uuid[])
    `.execute(db);
  return rows.map(({ path }) => path).filter((path): path is string => Boolean(path));
};

export const deleteStudioHdrIntermediatesTx = async (ids: string[], db: Kysely<DB>): Promise<string[]> => {
  if (ids.length === 0) {
    return [];
  }
  const paths = await getStudioHdrIntermediatePathsTx(ids, db);
  await sql`DELETE FROM public.studio_hdr_intermediate WHERE "assetId" = ANY(${ids}::uuid[])`.execute(db);
  return paths;
};

const getReleasableDevelopPathsTx = async (id: string, db: Kysely<DB>): Promise<string[]> => {
  const { rows } = await sql<{
    masterPath: string | null;
    previewPath: string | null;
    hdrMasterPath: string | null;
    hdrPreviewPath: string | null;
    thumbnailPath: string | null;
  }>`
      SELECT "masterPath", "previewPath", "hdrMasterPath", "hdrPreviewPath", "thumbnailPath" FROM public.asset_develop_revision WHERE "assetId" = ${id}::uuid
    `.execute(db);
  return rows
    .flatMap((row) => [row.masterPath, row.previewPath, row.hdrMasterPath, row.hdrPreviewPath, row.thumbnailPath])
    .filter((path): path is string => Boolean(path));
};

const deleteDevelopRevisionsTx = async (id: string, db: Kysely<DB>): Promise<string[]> => {
  const { rows } = await sql<{
    ownerId: string;
    batchChargedBytes: number;
    masterPath: string | null;
    previewPath: string | null;
    hdrMasterPath: string | null;
    hdrPreviewPath: string | null;
    thumbnailPath: string | null;
  }>`
      DELETE FROM public.asset_develop_revision WHERE "assetId" = ${id}::uuid
      RETURNING "masterPath", "previewPath", "hdrMasterPath", "hdrPreviewPath", "thumbnailPath","ownerId","batchChargedBytes"
    `.execute(db);

  for (const row of rows) {
    if (Number(row.batchChargedBytes) > 0) {
      await db
        .updateTable('user')
        .set({ quotaUsageInBytes: sql`GREATEST("quotaUsageInBytes"-${row.batchChargedBytes},0)` })
        .where('id', '=', row.ownerId)
        .execute();
    }
  }

  return rows
    .flatMap((row) => [row.masterPath, row.previewPath, row.hdrMasterPath, row.hdrPreviewPath, row.thumbnailPath])
    .filter((path): path is string => Boolean(path));
};

const getReleasableVideoEditVersionsTx = async (
  ids: string[],
  db: Kysely<DB>,
): Promise<{ count: number; paths: string[] } | undefined> => {
  if (ids.length === 0) {
    return;
  }
  const retained = await sql<Pick<VideoEditVersion, 'masterPath' | 'proxyPath' | 'files'>>`
    SELECT "masterPath", "proxyPath", files FROM public.video_edit_version WHERE "assetId" = ANY(${ids}::uuid[])
  `.execute(db);
  const paths = retained.rows
    .flatMap((version) => [
      version.masterPath,
      version.masterPath && getEditedMasterLineagePath(version.masterPath),
      version.proxyPath,
      ...version.files.map((file) => file.path),
    ])
    .filter((path): path is string => Boolean(path));
  return { count: retained.rows.length, paths: [...new Set(paths)] };
};

const deleteVideoEditVersionsTx = async (ids: string[], db: Kysely<DB>): Promise<string[]> => {
  const releasable = await getReleasableVideoEditVersionsTx(ids, db);
  if (!releasable || releasable.count === 0) {
    return [];
  }
  await sql`DELETE FROM public.video_edit_selection WHERE "assetId"=ANY(${ids}::uuid[])`.execute(db);
  await sql`DELETE FROM public.video_edit_version WHERE "assetId"=ANY(${ids}::uuid[])`.execute(db);
  return releasable.paths;
};

const deleteForkDerivedResultsTx = async (ids: string[], db: Kysely<DB>): Promise<void> => {
  await sql`DELETE FROM public.asset_checksum WHERE "assetId" = ANY(${ids}::uuid[])`.execute(db);
};

const retainPreservationLocksTx = async (ids: string[], db: Kysely<DB>): Promise<void> => {
  if (ids.length === 0) {
    return;
  }
  const { rows } = await sql<{ id: string }>`
      WITH RECURSIVE preservation_lineage ("assetId") AS (
        SELECT asset.id FROM asset
        WHERE asset.id = ANY(${ids}::uuid[])
          AND (${isLocked()} OR ${hiddenByOwnerRules()})
        UNION
        SELECT version."resultAssetId"
        FROM preservation_lineage
        JOIN studio_export_version_source source ON source."assetId" = preservation_lineage."assetId"
        JOIN studio_export_version version ON version.id = source."versionId"
        WHERE version.state = ${StudioExportVersionState.Published} AND version."resultAssetId" IS NOT NULL
      )
      SELECT asset.id FROM asset
      JOIN preservation_lineage ON preservation_lineage."assetId" = asset.id
      WHERE ${isLocked()} OR ${hiddenByOwnerRules()}
    `.execute(db);
  const retainedIds = rows.map(({ id }) => id);
  if (retainedIds.length === 0) {
    return;
  }
  await db
    .updateTable('preservation_item')
    .set({ locked: true })
    .where('assetId', '=', anyUuid(retainedIds))
    .where('locked', '=', false)
    .execute();
  await db
    .updateTable('preservation_restore_item')
    .set({ locked: true })
    .where('assetId', '=', anyUuid(retainedIds))
    .where('locked', '=', false)
    .execute();
};

const leaveStackTx = async (tx: Kysely<DB>, id: string, stackId: string): Promise<void> => {
  const stack = await tx
    .selectFrom('stack')
    .select(['id', 'primaryAssetId'])
    .where('id', '=', asUuid(stackId))
    .executeTakeFirst();
  if (!stack) {
    return;
  }
  const others = await tx
    .selectFrom('asset')
    .select('id')
    .where('stackId', '=', asUuid(stackId))
    .where('id', '!=', asUuid(stack.primaryAssetId))
    .where('id', '!=', asUuid(id))
    .where('visibility', '=', sql.val(AssetVisibility.Timeline))
    .where('status', '!=', sql.val(AssetStatus.Deleted))
    .execute();
  const remaining = others.length + (stack.primaryAssetId === id ? 0 : 1);
  if (remaining < 2) {
    await tx.deleteFrom('stack').where('id', '=', asUuid(stackId)).execute();
  } else if (stack.primaryAssetId === id) {
    await tx.updateTable('stack').set({ primaryAssetId: others[0].id }).where('id', '=', asUuid(stackId)).execute();
  }
};

export const readRemovedPathsTx = async (
  tx: Kysely<DB>,
  id: string,
  lock: boolean,
): Promise<(RemovedAsset & { restorationPaths: string[] }) | undefined> => {
  const rows = await sql<{ originalPath: string; reservationTemporaryPath: string | null }>`
      SELECT
        asset."originalPath" AS "originalPath",
        NULL::text AS "reservationTemporaryPath"
      FROM public.asset asset
      WHERE asset.id = ${id}::uuid
      ${lock ? sql`FOR UPDATE OF asset` : sql``}
    `.execute(tx);
  const row = rows.rows[0];
  if (!row) {
    return;
  }

  const files = await tx
    .selectFrom('asset_file')
    .select(['id', 'type', 'path', 'isEdited'])
    .where('assetId', '=', asUuid(id))
    .execute();

  const additionalOriginals = await tx
    .selectFrom('asset_original')
    .innerJoin('physical_file', 'physical_file.id', 'asset_original.physicalFileId')
    .select([
      'physical_file.path',
      'physical_file.checksum',
      'physical_file.sizeInBytes',
      'asset_original.originalFileName',
    ])
    .where('asset_original.assetId', '=', asUuid(id))
    .execute();

  const restorations = await tx
    .selectFrom('asset_restoration')
    .select(['previewBeforePath', 'previewAfterPath', 'resultPath', 'resultPreviewPath'])
    .where('assetId', '=', asUuid(id))
    .execute();

  const companions = await sql<{ kind: string; path: string; checksum: Buffer; size: number; assetFileName: string }>`
      SELECT c.kind, c.path, c.checksum, c.size::float8 AS size, a."originalFileName" AS "assetFileName"
      FROM asset_companion_file c JOIN asset a ON a.id = c."assetId"
      WHERE c."assetId" = ${asUuid(id)}`.execute(tx);
  for (const companion of companions.rows) {
    if (companion.kind === 'ios-unadjusted') {
      additionalOriginals.push({
        path: companion.path,
        checksum: companion.checksum,
        sizeInBytes: Number(companion.size),
        originalFileName: companionFileName(companion.assetFileName, companion.kind, companion.path),
      });
    }
  }

  const developPaths = await getReleasableDevelopPathsTx(id, tx);
  const videoEditPaths = (await getReleasableVideoEditVersionsTx([id], tx))?.paths;
  const studioHdrPaths = await getStudioHdrIntermediatePathsTx([id], tx);
  const pendingMoves = await tx
    .selectFrom('move_history')
    .select(['id', 'pathType', 'oldPath', 'newPath'])
    .where('entityId', '=', asUuid(id))
    .where('pathType', 'in', [...ASSET_MOVE_PATH_TYPES] as AssetMovePathType[])
    .execute();

  const posters = await tx
    .selectFrom('asset_source')
    .select(['posterPath', 'captions'])
    .where('assetId', '=', asUuid(id))
    .where(sql<boolean>`("posterPath" is not null or captions <> '[]'::jsonb)`)
    .execute();

  const restorationPaths = [
    ...restorations.flatMap((restoration) => [
      restoration.previewBeforePath,
      restoration.previewAfterPath,
      restoration.resultPath,
      restoration.resultPreviewPath,
    ]),
    ...posters.flatMap(({ posterPath, captions }) => [posterPath, ...captions.map(({ path }) => path)]),
    ...companions.rows.filter(({ kind }) => kind !== 'ios-unadjusted').map(({ path }) => path),
  ].filter((path): path is string => Boolean(path));

  return {
    ...row,
    files,
    additionalOriginals,
    restorationPaths,
    derivedPaths: [...new Set([...restorationPaths, ...developPaths, ...studioHdrPaths])],
    ...(videoEditPaths && videoEditPaths.length > 0 && { videoEditPaths }),
    pendingMoves: pendingMoves.map(({ id: moveId, pathType, oldPath, newPath }) => ({
      pathType: pathType as AssetMovePathType,
      oldPath,
      newPath,
      stagedPath: getStagedMovePath(newPath, moveId),
    })),
  };
};

// ============================================================================
// Single-Asset Removal, Storage Move & Account Bulk Deletion
// ============================================================================

const removeOnceTx = async (
  tx: Kysely<DB>,
  smartAlbums: SmartAlbumRepository,
  id: string,
  release: AssetFileRelease | undefined,
  restartOnChange: boolean,
  ledger?: { by?: string | null; reason?: AssetLedgerReason },
): Promise<RemovedAsset | undefined> => {
  const lockedPaths = new Set<string>();
  const lockPaths = async (paths: string[]) => {
    for (const path of [...new Set(paths)].filter((p) => !lockedPaths.has(p)).toSorted()) {
      await lockFilePath(tx, path);
      lockedPaths.add(path);
    }
  };

  const lockedStacks = new Set<string>();
  const lockStack = async (stackId: string | null | undefined) => {
    if (!stackId || lockedStacks.has(stackId)) {
      return;
    }
    await tx.selectFrom('stack').select('id').where('id', '=', asUuid(stackId)).forUpdate().execute();
    lockedStacks.add(stackId);
  };

  const lockLate = async (paths: string[], stackId?: string | null) => {
    const missing = paths.filter((p) => !lockedPaths.has(p));
    const stackMissing = Boolean(stackId) && !lockedStacks.has(stackId!);
    if (missing.length === 0 && !stackMissing) {
      return;
    }
    if (restartOnChange) {
      throw new RemovalLocksChanged();
    }
    await lockPaths(missing);
    await lockStack(stackId);
  };

  const readStackId = async () =>
    (await tx.selectFrom('asset').select('stackId').where('id', '=', asUuid(id)).executeTakeFirst())?.stackId;

  if (release) {
    const unlocked = await readRemovedPathsTx(tx, id, false);
    if (unlocked) {
      await lockPaths(release.files(unlocked));
    }
  }
  await lockStack(await readStackId());

  const lockedAsset = await readRemovedPathsTx(tx, id, true);
  if (!lockedAsset) {
    return;
  }

  if (release && release.deletedAt !== undefined) {
    const { deletedAt } = await tx
      .selectFrom('asset')
      .select('deletedAt')
      .where('id', '=', asUuid(id))
      .executeTakeFirstOrThrow();
    if ((deletedAt?.getTime() ?? null) !== (release.deletedAt?.getTime() ?? null)) {
      return;
    }
  }

  const stackId = await readStackId();
  await lockLate(release ? release.files(lockedAsset) : [], stackId);
  await retainPreservationLocksTx([id], tx);
  if (stackId) {
    await leaveStackTx(tx, id, stackId);
  }

  const videoEditPaths = await deleteVideoEditVersionsTx([id], tx);
  const developPaths = release ? await deleteDevelopRevisionsTx(id, tx) : [];
  const studioHdrPaths = await deleteStudioHdrIntermediatesTx([id], tx);
  await smartAlbums.deleteAssets([id], tx);
  await deleteForkDerivedResultsTx([id], tx);

  await tx
    .deleteFrom('move_history')
    .where('entityId', '=', asUuid(id))
    .where('pathType', 'in', [...ASSET_MOVE_PATH_TYPES] as AssetMovePathType[])
    .execute();
  await tx.deleteFrom('asset').where('id', '=', asUuid(id)).execute();
  await recordLedgerRemoved(tx, id, ledger);

  const removed: RemovedAsset = {
    originalPath: lockedAsset.originalPath,
    reservationTemporaryPath: lockedAsset.reservationTemporaryPath,
    files: lockedAsset.files,
    additionalOriginals: lockedAsset.additionalOriginals,
    derivedPaths: [...new Set([...lockedAsset.restorationPaths, ...developPaths, ...studioHdrPaths])],
    ...(videoEditPaths.length > 0 && { videoEditPaths }),
    pendingMoves: lockedAsset.pendingMoves,
  };

  if (release) {
    const files = release.files(removed);
    await lockLate(files);
    await release.queue(files);
  }
  return removed;
};

export const executeAssetRemove = async (
  db: Kysely<DB>,
  smartAlbums: SmartAlbumRepository,
  id: string,
  release?: AssetFileRelease,
  ledger?: { by?: string | null; reason?: AssetLedgerReason },
): Promise<RemovedAsset | undefined> => {
  for (let attempt = 1; ; attempt++) {
    try {
      return await db
        .transaction()
        .execute((tx) => removeOnceTx(tx, smartAlbums, id, release, attempt < REMOVE_ATTEMPTS, ledger));
    } catch (error) {
      if (!(error instanceof RemovalLocksChanged) || attempt >= REMOVE_ATTEMPTS) {
        throw error;
      }
    }
  }
};

export const isPathNamedByOthersQuery = async (db: Kysely<DB>, assetId: string, path: string): Promise<boolean> => {
  const { rows } = await sql<{ named: boolean }>`
      SELECT
        EXISTS (
          SELECT 1 FROM public.asset other
          WHERE other."originalPath" = ${path} AND other.id <> ${assetId}::uuid
        )
        OR EXISTS (
          SELECT 1 FROM public.physical_file physical
          WHERE physical.path = ${path}
            AND physical.id IS DISTINCT FROM (
              SELECT own."physicalOriginalFileId" FROM public.asset own WHERE own.id = ${assetId}::uuid
            )
        ) AS named
    `.execute(db);
  return rows[0].named;
};

export const saveMovedPathTx = async (tx: Kysely<DB>, move: AssetFileMove): Promise<void> => {
  await (move.pathType === AssetPathType.Original
    ? tx.updateTable('asset').set({ originalPath: move.to }).where('originalPath', '=', move.from).execute()
    : tx.updateTable('asset_file').set({ path: move.to }).where('path', '=', move.from).execute());
  await tx.updateTable('physical_file').set({ path: move.to }).where('path', '=', move.from).execute();
};

export const executeAssetMoveFile = (
  db: Kysely<DB>,
  move: AssetFileMove,
  operations: AssetFileMoveOperations,
  saveMovedPath: (tx: Kysely<DB>, move: AssetFileMove) => Promise<void> = saveMovedPathTx,
): Promise<AssetFileMoveResult> =>
  db.transaction().execute(async (tx) => {
    for (const path of [...new Set([move.from, move.source, move.to])].toSorted()) {
      await lockFilePath(tx, path);
    }

    const { rows: backupRefs } = await sql`SELECT 1 FROM public.buddy_backup_reference
        WHERE path = ANY(${[move.from, move.source, move.to]}::text[]) AND NOT released LIMIT 1`.execute(tx);
    if (backupRefs.length > 0) {
      return 'deferred';
    }

    const asset = await tx
      .selectFrom('asset')
      .select(['id', 'originalPath'])
      .where('id', '=', asUuid(move.assetId))
      .forUpdate()
      .executeTakeFirst();
    if (!asset) {
      await tx.deleteFrom('move_history').where('id', '=', asUuid(move.moveId)).execute();
      return 'removed';
    }

    let currentPath: string | null = asset.originalPath;
    if (move.pathType !== AssetPathType.Original) {
      const file = await tx
        .selectFrom('asset_file')
        .select('path')
        .where('assetId', '=', asUuid(move.assetId))
        .where('type', '=', move.pathType as AssetFileType)
        .where('isEdited', '=', false)
        .executeTakeFirst();
      currentPath = file?.path ?? null;
    }

    if (currentPath !== move.from) {
      if (move.source === move.from) {
        await tx.deleteFrom('move_history').where('id', '=', asUuid(move.moveId)).execute();
      }
      return 'changed';
    }

    if (
      (move.source !== move.from && (await isPathNamedByOthersQuery(tx, move.assetId, move.source))) ||
      (await isPathNamedByOthersQuery(tx, move.assetId, move.to))
    ) {
      return 'taken';
    }

    if (!(await operations.rename())) {
      return 'failed';
    }

    try {
      await saveMovedPath(tx, move);
      await tx.deleteFrom('move_history').where('id', '=', asUuid(move.moveId)).execute();
    } catch (error) {
      await operations.undo();
      throw error;
    }

    await operations.finish();
    return 'moved';
  });

export const executeDeleteAllOwnerAssets = async (
  db: Kysely<DB>,
  smartAlbums: SmartAlbumRepository,
  ownerId: string,
  onBatch?: (batch: DeletedOwnerAsset[], primaryOriginalIds: string[]) => Promise<void>,
): Promise<DeletedOwnerAsset[]> => {
  const removed: DeletedOwnerAsset[] = [];

  for (;;) {
    const batchResult = await db.transaction().execute(async (tx) => {
      const candidates = await sql<{ id: string }>`
          SELECT asset.id
          FROM public.asset asset
          WHERE asset."ownerId" = ${ownerId}::uuid
          ORDER BY asset.id
          LIMIT ${DELETE_ALL_BATCH_SIZE}
        `.execute(tx);
      const candidateIds = candidates.rows.map(({ id }) => id);
      if (candidateIds.length === 0) {
        return { count: 0, batch: [] as DeletedOwnerAsset[], primaryOriginalIds: [] as string[] };
      }

      await sql`
          SELECT stack.id
          FROM public.stack stack
          WHERE stack."primaryAssetId" = ANY(${candidateIds}::uuid[])
          ORDER BY stack.id
          FOR UPDATE OF stack
        `.execute(tx);

      const locked = await sql<DeletedOwnerAsset>`
          SELECT
            asset.id,
            asset."originalPath" AS "originalPath",
            asset."originalFileName",
            asset.checksum,
            coalesce(exif."fileSizeInByte", 0)::float8 AS "sizeInBytes",
            NULL::text AS "reservationTemporaryPath",
            asset."libraryId",
            asset."isOffline"
          FROM public.asset asset
          LEFT JOIN public.asset_exif exif ON exif."assetId" = asset.id
          WHERE asset.id = ANY(${candidateIds}::uuid[]) AND asset."ownerId" = ${ownerId}::uuid
          ORDER BY asset.id
          FOR UPDATE OF asset
        `.execute(tx);

      const assets = locked.rows;
      let primaryOriginalIds: string[] = [];
      if (assets.length > 0) {
        const ids = assets.map(({ id }) => id);
        if (onBatch) {
          const primaries = await sql<{ id: string }>`
              SELECT pf.id
              FROM public.physical_file pf
              WHERE pf."canonicalAssetId" = ANY(${ids}::uuid[]) AND pf.type = 'original'
              ORDER BY pf.id
            `.execute(tx);
          primaryOriginalIds = primaries.rows.map(({ id }) => id);
        }
        await retainPreservationLocksTx(ids, tx);
        await smartAlbums.deleteAssets(ids, tx);
        await deleteForkDerivedResultsTx(ids, tx);
        await deleteStudioHdrIntermediatesTx(ids, tx);
        await tx.deleteFrom('stack').where('primaryAssetId', '=', anyUuid(ids)).execute();
        await tx.deleteFrom('asset').where('id', '=', anyUuid(ids)).execute();
      }
      return { count: candidateIds.length, batch: assets, primaryOriginalIds };
    });

    if (batchResult.batch.length > 0) {
      removed.push(...batchResult.batch);
      if (onBatch) {
        await onBatch(batchResult.batch, batchResult.primaryOriginalIds);
      }
    }
    if (batchResult.count === 0) {
      break;
    }
  }

  await db.transaction().execute(async (tx) => {
    await sql`
        SELECT stack.id
        FROM public.stack stack
        WHERE stack."ownerId" = ${ownerId}::uuid
        ORDER BY stack.id
        FOR UPDATE OF stack
      `.execute(tx);
    await tx.deleteFrom('stack').where('ownerId', '=', asUuid(ownerId)).execute();
    await recordLedgerAccountRemoved(tx, ownerId);
  });

  return removed;
};
