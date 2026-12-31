import { BadRequestException, Injectable } from '@nestjs/common';
import { Kysely, Transaction, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { createHash } from 'node:crypto';
import { columns } from 'src/database.js';
import { DummyValue, GenerateSql } from 'src/decorators.js';
import { AssetEditActionItem, AssetEditActionItemResponseDto } from 'src/dtos/editing.dto.js';
import { AssetFileType, AssetType } from 'src/enum.js';
import { publicationDatabase } from 'src/queue/transaction.js';
import { DB } from 'src/schema/index.js';
import { getEditedMasterLineagePath } from 'src/utils/media-policy.js';

export type VideoEditVersion = {
  id: string;
  assetId: string;
  ownerId: string;
  sourcePath: string;
  sourceChecksum: Buffer;
  recipe: AssetEditActionItem[];
  purpose: 'save' | 'export' | 'revert';
  status: 'pending' | 'ready' | 'failed';
  masterPath: string | null;
  proxyPath: string | null;
  files: Array<{ path: string }>;
  createdAt: Date;
};

export type VideoVersionPublication = {
  published: boolean;
  superseded?: boolean;
  releasedPaths: string[];
};

type VideoRenderOutput = {
  masterPath: string | null;
  files: Array<{
    assetId: string;
    type: AssetFileType;
    path: string;
    isEdited: boolean;
    isProgressive: boolean;
    isTransparent: boolean;
  }>;
  width: number;
  height: number;
  duration: number;
  thumbhash?: Buffer | null;
};

const VERSION_PROJECTION = sql`v.id, v."assetId", v."ownerId", a."originalPath" AS "sourcePath", v."sourceChecksum",
  v.recipe, v.purpose, v.status, v."masterPath", v."proxyPath", v.files, v."createdAt"`;

const MATCHING_SOURCE_JOIN = sql`JOIN public.asset a ON a.id=v."assetId" AND a."ownerId"=v."ownerId" AND a.checksum=v."sourceChecksum"`;

const collectVersionPaths = (record: Pick<VideoEditVersion, 'masterPath' | 'proxyPath' | 'files'>): string[] => {
  const candidates = [
    record.masterPath,
    record.masterPath ? getEditedMasterLineagePath(record.masterPath) : null,
    record.proxyPath,
    ...(record.files ?? []).map((entry) => entry.path),
  ];
  return candidates.filter((entry): entry is string => Boolean(entry));
};

const advisoryLockKeyForPath = (filePath: string): string =>
  createHash('sha256').update(filePath).digest().readBigInt64BE(0).toString();

@Injectable()
export class AssetEditRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {
    this.db = publicationDatabase(db);
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  replaceAll(
    assetId: string,
    edits: AssetEditActionItem[],
    purpose: 'save' | 'revert' = 'save',
  ): Promise<AssetEditActionItemResponseDto[]> {
    const run = async (tx: Transaction<DB>) => {
      const target = await tx
        .selectFrom('asset')
        .select('type')
        .where('id', '=', assetId)
        .where('deletedAt', 'is', null)
        .forUpdate()
        .executeTakeFirst();

      if (!target) {
        throw new BadRequestException('Edit source asset is no longer available');
      }

      if (target.type === AssetType.Video) {
        await this.enqueueVideoVersion(tx, assetId, edits, purpose);
      }

      await tx.deleteFrom('asset_edit').where('assetId', '=', assetId).execute();
      if (edits.length === 0) {
        return [];
      }

      return tx
        .insertInto('asset_edit')
        .values(edits.map((item, sequence) => ({ assetId, sequence, ...item })))
        .returning(['id', 'action', 'parameters'])
        .execute();
    };

    return this.db.isTransaction ? run(this.db as Transaction<DB>) : this.db.transaction().execute(run);
  }

  async getRequestedVideoVersion(assetId: string): Promise<VideoEditVersion | undefined> {
    const { rows } = await sql<VideoEditVersion>`
      SELECT ${VERSION_PROJECTION}
      FROM public.video_edit_selection s
      JOIN public.video_edit_version v ON v.id=s."requestedVersionId"
      ${MATCHING_SOURCE_JOIN}
      WHERE s."assetId"=${assetId}::uuid
    `.execute(this.db);

    if (!rows[0]) {
      const selection = await sql`
        SELECT 1 FROM public.video_edit_selection WHERE "assetId"=${assetId}::uuid
      `.execute(this.db);
      if (selection.rows.length > 0) {
        throw new Error('video_version_source_changed');
      }
    }

    return rows[0];
  }

  async publishVideoVersion(version: VideoEditVersion, output: VideoRenderOutput): Promise<VideoVersionPublication> {
    const rejected: VideoVersionPublication = { published: false, releasedPaths: [] };

    return this.db.transaction().execute(async (tx) => {
      const ownedPaths = [output.masterPath, ...output.files.map((file) => file.path)].filter(
        (value): value is string => value !== null,
      );

      for (const path of [...new Set(ownedPaths)].sort()) {
        await sql`SELECT pg_advisory_xact_lock(${advisoryLockKeyForPath(path)}::bigint)`.execute(tx);
      }

      const sourceAsset = await tx
        .selectFrom('asset')
        .select(['ownerId', 'originalPath', 'checksum'])
        .where('id', '=', version.assetId)
        .forUpdate()
        .executeTakeFirst();

      const markFailed = async () => {
        await sql`
          UPDATE public.video_edit_version SET status='failed'
          WHERE id=${version.id}::uuid AND status='pending'
        `.execute(tx);
        return rejected;
      };

      if (
        !sourceAsset ||
        sourceAsset.ownerId !== version.ownerId ||
        !sourceAsset.checksum.equals(version.sourceChecksum)
      ) {
        return markFailed();
      }

      const hasDuplicatePaths = new Set(ownedPaths).size !== ownedPaths.length;
      const overwritesOriginal = ownedPaths.includes(sourceAsset.originalPath);
      const hasForeignOrUneditedFile = output.files.some((file) => file.assetId !== version.assetId || !file.isEdited);
      if (overwritesOriginal || hasDuplicatePaths || hasForeignOrUneditedFile) {
        throw new Error('video_version_invalid_paths');
      }

      const proxyPath = output.files.find((file) => file.type === AssetFileType.EncodedVideo)?.path ?? null;
      const { rows: updated } = await sql<{ purpose: VideoEditVersion['purpose'] }>`
        UPDATE public.video_edit_version v
        SET status='ready', "masterPath"=${output.masterPath}, "proxyPath"=${proxyPath},
            files=${JSON.stringify(output.files)}::text::jsonb
        FROM public.video_edit_selection s
        WHERE v.id=${version.id}::uuid
          AND v.status IN ('pending','failed')
          AND v."assetId"=${version.assetId}::uuid
          AND v."ownerId"=${version.ownerId}::uuid
          AND v."sourceChecksum"=${sourceAsset.checksum}
          AND s."assetId"=v."assetId"
          AND s."ownerId"=v."ownerId"
          AND (s."requestedVersionId"=v.id OR v.purpose='export')
        RETURNING v.purpose
      `.execute(tx);

      if (updated.length === 0) {
        const { rows: supersededCheck } = await sql<{ superseded: boolean }>`
          SELECT EXISTS (
            SELECT 1
            FROM public.video_edit_selection s
            JOIN public.video_edit_version v ON v."assetId"=s."assetId"
            WHERE v.id=${version.id}::uuid
              AND v."assetId"=${version.assetId}::uuid
              AND v."ownerId"=${version.ownerId}::uuid
              AND v."sourceChecksum"=${sourceAsset.checksum}
              AND v.purpose IN ('save','revert')
              AND s."ownerId"=v."ownerId"
              AND s."requestedVersionId" IS DISTINCT FROM v.id
          ) AS superseded
        `.execute(tx);

        const base = await markFailed();
        return supersededCheck[0].superseded ? { ...base, superseded: true } : base;
      }

      if (updated[0].purpose === 'export') {
        return { published: true, releasedPaths: [] };
      }

      await sql`
        UPDATE public.video_edit_selection
        SET "currentVersionId"=${version.id}::uuid
        WHERE "assetId"=${version.assetId}::uuid
      `.execute(tx);

      const removedFiles = await tx
        .deleteFrom('asset_file')
        .where('assetId', '=', version.assetId)
        .where('isEdited', '=', true)
        .returning(['path', 'type'])
        .execute();

      const releasedPaths = await this.findUnownedReleasedPaths(tx, removedFiles, ownedPaths);

      if (output.files.length > 0) {
        await tx.insertInto('asset_file').values(output.files).execute();
      }

      await tx
        .updateTable('asset')
        .set({
          width: output.width,
          height: output.height,
          duration: output.duration,
          ...(output.thumbhash !== undefined && { thumbhash: output.thumbhash }),
        })
        .where('id', '=', version.assetId)
        .execute();

      return { published: true, releasedPaths };
    });
  }

  async failVideoVersion(assetId: string, versionId: string): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      await sql`
        UPDATE public.video_edit_version
        SET status='failed'
        WHERE id=${versionId}::uuid AND "assetId"=${assetId}::uuid AND status='pending'
      `.execute(tx);
    });
  }

  async listVideoVersions(
    assetId: string,
    ownerId: string,
  ): Promise<Array<VideoEditVersion & { isCurrent: boolean; isRequested: boolean }>> {
    const { rows } = await sql<VideoEditVersion & { isCurrent: boolean; isRequested: boolean }>`
      SELECT ${VERSION_PROJECTION},
        coalesce(s."currentVersionId"=v.id, false) AS "isCurrent",
        coalesce(s."requestedVersionId"=v.id, false) AS "isRequested"
      FROM public.video_edit_version v
      LEFT JOIN public.video_edit_selection s ON s."assetId"=v."assetId" AND s."ownerId"=v."ownerId"
      ${MATCHING_SOURCE_JOIN}
      WHERE v."assetId"=${assetId}::uuid AND v."ownerId"=${ownerId}::uuid
      ORDER BY v."createdAt" DESC, v.id DESC
    `.execute(this.db);

    return rows;
  }

  async getVideoVersion(assetId: string, versionId: string): Promise<VideoEditVersion | undefined> {
    const { rows } = await sql<VideoEditVersion>`
      SELECT ${VERSION_PROJECTION}
      FROM public.video_edit_version v
      ${MATCHING_SOURCE_JOIN}
      WHERE v."assetId"=${assetId}::uuid AND v.id=${versionId}::uuid
    `.execute(this.db);

    return rows[0];
  }

  async createVideoExport(assetId: string, ownerId: string): Promise<VideoEditVersion> {
    return this.db.transaction().execute(async (tx) => {
      const asset = await tx
        .selectFrom('asset')
        .select('id')
        .where('id', '=', assetId)
        .where('ownerId', '=', ownerId)
        .forUpdate()
        .executeTakeFirst();

      if (!asset) {
        throw new Error('video_version_not_found');
      }

      const { rows } = await sql<VideoEditVersion>`
        INSERT INTO public.video_edit_version ("assetId","ownerId","sourcePath","sourceChecksum",recipe,purpose)
        SELECT v."assetId", v."ownerId", a."originalPath", v."sourceChecksum", v.recipe, 'export'
        FROM public.video_edit_selection s
        JOIN public.video_edit_version v ON v.id=s."currentVersionId"
        ${MATCHING_SOURCE_JOIN}
        WHERE s."assetId"=${assetId}::uuid AND s."ownerId"=${ownerId}::uuid AND v.status='ready'
        RETURNING *
      `.execute(tx);

      if (!rows[0]) {
        throw new Error('video_version_not_ready');
      }

      return rows[0];
    });
  }

  async pruneVideoVersion(assetId: string, versionId: string, ownerId: string): Promise<string[]> {
    return this.db.transaction().execute(async (tx) => {
      const asset = await tx
        .selectFrom('asset')
        .select('id')
        .where('id', '=', assetId)
        .where('ownerId', '=', ownerId)
        .forUpdate()
        .executeTakeFirst();

      if (!asset) {
        throw new Error('video_version_not_found');
      }

      const { rows } = await sql<VideoEditVersion>`
        DELETE FROM public.video_edit_version v
        WHERE v.id=${versionId}::uuid
          AND v."assetId"=${assetId}::uuid
          AND v."ownerId"=${ownerId}::uuid
          AND NOT EXISTS (
            SELECT 1 FROM public.video_edit_selection s
            WHERE s."currentVersionId"=v.id OR s."requestedVersionId"=v.id
          )
        RETURNING *
      `.execute(tx);

      const pruned = rows[0];
      if (!pruned) {
        throw new Error('video_version_selected_or_missing');
      }

      const candidatePaths = new Set(
        [pruned.masterPath, ...pruned.files.map((entry) => entry.path)].filter((entry): entry is string =>
          Boolean(entry),
        ),
      );

      const unreferenced: string[] = [];
      for (const candidate of candidatePaths) {
        const refCheck = await sql`
          SELECT 1 FROM public.video_edit_version v
          WHERE v."masterPath"=${candidate} OR v."proxyPath"=${candidate}
            OR EXISTS (SELECT 1 FROM jsonb_array_elements(v.files) f WHERE f->>'path'=${candidate})
          UNION ALL SELECT 1 FROM public.asset WHERE "originalPath"=${candidate}
          UNION ALL SELECT 1 FROM public.asset_file WHERE path=${candidate}
          LIMIT 1
        `.execute(tx);

        if (refCheck.rows.length === 0) {
          unreferenced.push(candidate);
        }
      }

      if (pruned.masterPath && unreferenced.includes(pruned.masterPath)) {
        unreferenced.push(getEditedMasterLineagePath(pruned.masterPath));
      }

      return unreferenced;
    });
  }

  async releaseOrphanedVideoVersions(): Promise<string[]> {
    return this.db.transaction().execute(async (tx) => {
      await sql`
        DELETE FROM public.video_edit_selection s
        WHERE NOT EXISTS (SELECT 1 FROM public.asset a WHERE a.id=s."assetId" AND a."ownerId"=s."ownerId")
      `.execute(tx);

      const { rows } = await sql<Pick<VideoEditVersion, 'masterPath' | 'proxyPath' | 'files'>>`
        DELETE FROM public.video_edit_version v
        WHERE NOT EXISTS (SELECT 1 FROM public.asset a WHERE a.id=v."assetId" AND a."ownerId"=v."ownerId")
        RETURNING v."masterPath", v."proxyPath", v.files
      `.execute(tx);

      return [...new Set(rows.flatMap((row) => collectVersionPaths(row)))];
    });
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  getAll(assetId: string): Promise<AssetEditActionItemResponseDto[]> {
    return this.db
      .selectFrom('asset_edit')
      .select(['id', 'action', 'parameters'])
      .where('assetId', '=', assetId)
      .orderBy('sequence', 'asc')
      .execute();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  getWithSyncInfo(assetId: string) {
    return this.db
      .selectFrom('asset_edit')
      .select(columns.syncAssetEdit)
      .where('assetId', '=', assetId)
      .orderBy('sequence', 'asc')
      .execute();
  }

  private async enqueueVideoVersion(
    tx: Transaction<DB>,
    assetId: string,
    recipe: AssetEditActionItem[],
    purpose: 'save' | 'revert',
  ): Promise<void> {
    const asset = await tx
      .selectFrom('asset')
      .select(['id', 'ownerId', 'originalPath', 'checksum', 'type'])
      .where('id', '=', assetId)
      .forUpdate()
      .executeTakeFirst();

    if (!asset || asset.type !== AssetType.Video) {
      return;
    }

    await sql`
      UPDATE public.video_edit_version v SET status='failed'
      FROM public.video_edit_selection s
      WHERE s."assetId"=${asset.id}::uuid AND v.id=s."requestedVersionId" AND v.status='pending'
    `.execute(tx);

    const { rows } = await sql<VideoEditVersion>`
      INSERT INTO public.video_edit_version ("assetId","ownerId","sourcePath","sourceChecksum",recipe,purpose)
      VALUES (${asset.id}::uuid, ${asset.ownerId}::uuid, ${asset.originalPath}, ${asset.checksum}, ${JSON.stringify(recipe)}::text::jsonb, ${purpose})
      RETURNING *
    `.execute(tx);

    await sql`
      INSERT INTO public.video_edit_selection ("assetId","ownerId","requestedVersionId")
      VALUES (${asset.id}::uuid, ${asset.ownerId}::uuid, ${rows[0].id}::uuid)
      ON CONFLICT ("assetId") DO UPDATE SET "requestedVersionId"=excluded."requestedVersionId"
    `.execute(tx);
  }

  private async findUnownedReleasedPaths(
    tx: Transaction<DB>,
    removedFiles: Array<{ path: string; type: AssetFileType }>,
    retainedOwnedPaths: string[],
  ): Promise<string[]> {
    const released: string[] = [];

    for (const { path, type } of removedFiles) {
      if (retainedOwnedPaths.includes(path) || released.includes(path)) {
        continue;
      }

      const stillHeld = await sql`
        SELECT 1 FROM public.video_edit_version v
        WHERE v."masterPath"=${path} OR v."proxyPath"=${path}
          OR EXISTS (SELECT 1 FROM jsonb_array_elements(v.files) f WHERE f->>'path'=${path})
        LIMIT 1
      `.execute(tx);

      if (stillHeld.rows.length > 0) {
        continue;
      }

      released.push(path);
      if (type === AssetFileType.EncodedVideo) {
        released.push(getEditedMasterLineagePath(path));
      }
    }

    return released;
  }
}
