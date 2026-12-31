import { Injectable } from '@nestjs/common';
import { Kysely, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import type { DB } from 'src/schema/index.js';
import type { RotationSuggestionTables } from 'src/schema/tables/asset-rotation-suggestion.table.js';
import { AssetFileType, AssetType, AssetVisibility } from 'src/enum.js';

export type RotationSuggestionRow = {
  assetId: string;
  degrees: number;
  confidence: number;
  originalFileName: string;
  thumbhash: Buffer | null;
  fileCreatedAt: Date;
  width: number | null;
  height: number | null;
  createdAt: Date;
};

export type AssetForRotationDetection = {
  id: string;
  ownerId: string;
  type: AssetType;
  visibility: AssetVisibility;
  originalPath: string;
  livePhotoVideoId: string | null;
  isLocked: boolean;
  orientation: string | null;
  projectionType: string | null;
  hasEdits: boolean;
  dismissedAt: Date | null;
  previewPath: string | null;
};

@Injectable()
export class RotationSuggestionRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {}

  private table() {
    return this.db.withTables<RotationSuggestionTables>();
  }

  async getAssetForDetection(assetId: string): Promise<AssetForRotationDetection | null> {
    const db = this.table();
    const row = await db
      .selectFrom('asset')
      .leftJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
      .leftJoin('asset_rotation_suggestion', 'asset_rotation_suggestion.assetId', 'asset.id')
      .leftJoin('asset_file', (join) =>
        join.onRef('asset_file.assetId', '=', 'asset.id').on('asset_file.type', '=', AssetFileType.Preview),
      )
      .select([
        'asset.id',
        'asset.ownerId',
        'asset.type',
        'asset.visibility',
        'asset.originalPath',
        'asset.livePhotoVideoId',
        'asset_exif.orientation',
        'asset_exif.projectionType',
        'asset_rotation_suggestion.dismissedAt',
        'asset_file.path as previewPath',
        sql<boolean>`EXISTS (SELECT 1 FROM asset_edit WHERE asset_edit."assetId" = asset.id)`.as('hasEdits'),
      ])
      .where('asset.id', '=', assetId)
      .where('asset.deletedAt', 'is', null)
      .executeTakeFirst();

    if (!row) {
      return null;
    }

    return {
      id: row.id,
      ownerId: row.ownerId,
      type: row.type,
      visibility: row.visibility,
      originalPath: row.originalPath,
      livePhotoVideoId: row.livePhotoVideoId,
      isLocked: row.visibility === AssetVisibility.Locked,
      orientation: row.orientation,
      projectionType: row.projectionType,
      hasEdits: Boolean(row.hasEdits),
      dismissedAt: row.dismissedAt ?? null,
      previewPath: row.previewPath ?? null,
    };
  }

  async listCandidateAssetIds(options: { userId?: string; force?: boolean; limit?: number }): Promise<string[]> {
    const db = this.table();
    let query = db
      .selectFrom('asset')
      .leftJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
      .leftJoin('asset_rotation_suggestion', 'asset_rotation_suggestion.assetId', 'asset.id')
      .select('asset.id')
      .where('asset.deletedAt', 'is', null)
      .where('asset.type', '=', AssetType.Image)
      .where('asset.visibility', '!=', AssetVisibility.Hidden)
      .where('asset.livePhotoVideoId', 'is', null)
      .where(sql<boolean>`NOT EXISTS (SELECT 1 FROM asset_edit WHERE asset_edit."assetId" = asset.id)`)
      .where((eb) =>
        eb.or([
          eb('asset_exif.orientation', 'is', null),
          eb('asset_exif.orientation', '=', ''),
          eb('asset_exif.orientation', '=', '1'),
          eb('asset_exif.orientation', '=', 'Horizontal (normal)'),
        ]),
      );

    if (options.userId) {
      query = query.where('asset.ownerId', '=', options.userId);
    }

    if (!options.force) {
      query = query.where('asset_rotation_suggestion.assetId', 'is', null);
    }

    query = query.orderBy('asset.fileCreatedAt', 'desc');
    if (options.limit) {
      query = query.limit(options.limit);
    }

    const rows = await query.execute();
    return rows.map((r) => r.id);
  }

  async upsert(assetId: string, degrees: number, confidence: number): Promise<void> {
    const db = this.table();
    const now = new Date();
    await db
      .insertInto('asset_rotation_suggestion')
      .values({
        assetId,
        degrees,
        confidence,
        dismissedAt: null,
        createdAt: now,
        updatedAt: now,
      })
      .onConflict((oc) =>
        oc.column('assetId').doUpdateSet({
          degrees,
          confidence,
          dismissedAt: null,
          updatedAt: now,
        }),
      )
      .execute();
  }

  async deleteIfPending(assetId: string): Promise<void> {
    const db = this.table();
    await db
      .deleteFrom('asset_rotation_suggestion')
      .where('assetId', '=', assetId)
      .where('dismissedAt', 'is', null)
      .execute();
  }

  async deleteForAssets(assetIds: string[]): Promise<void> {
    if (assetIds.length === 0) {
      return;
    }
    const db = this.table();
    await db.deleteFrom('asset_rotation_suggestion').where('assetId', 'in', assetIds).execute();
  }

  async dismissForUser(userId: string, assetIds: string[]): Promise<number> {
    if (assetIds.length === 0) {
      return 0;
    }
    const db = this.table();
    const now = new Date();
    const updated = await db
      .updateTable('asset_rotation_suggestion')
      .set({ dismissedAt: now, updatedAt: now })
      .where('assetId', 'in', assetIds)
      .where('dismissedAt', 'is', null)
      .where(
        sql<boolean>`EXISTS (SELECT 1 FROM asset WHERE asset.id = asset_rotation_suggestion."assetId" AND asset."ownerId" = ${userId} AND asset."deletedAt" IS NULL)`,
      )
      .returning('assetId')
      .execute();
    return updated.length;
  }

  async listForUser(
    userId: string,
    { includeLocked = false, limit = 200 }: { includeLocked?: boolean; limit?: number } = {},
  ): Promise<RotationSuggestionRow[]> {
    const db = this.table();
    let query = db
      .selectFrom('asset_rotation_suggestion')
      .innerJoin('asset', 'asset.id', 'asset_rotation_suggestion.assetId')
      .leftJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
      .select([
        'asset_rotation_suggestion.assetId',
        'asset_rotation_suggestion.degrees',
        'asset_rotation_suggestion.confidence',
        'asset_rotation_suggestion.createdAt',
        'asset.originalFileName',
        'asset.thumbhash',
        'asset.fileCreatedAt',
        'asset_exif.exifImageWidth as width',
        'asset_exif.exifImageHeight as height',
      ])
      .where('asset.ownerId', '=', userId)
      .where('asset.deletedAt', 'is', null)
      .where('asset.visibility', '!=', AssetVisibility.Hidden)
      .where('asset_rotation_suggestion.dismissedAt', 'is', null);

    if (!includeLocked) {
      query = query.where('asset.visibility', '!=', AssetVisibility.Locked);
    }

    const rows = await query
      .orderBy('asset_rotation_suggestion.confidence', 'desc')
      .orderBy('asset.fileCreatedAt', 'desc')
      .limit(limit)
      .execute();

    return rows.map((row) => ({
      assetId: row.assetId,
      degrees: row.degrees,
      confidence: row.confidence,
      originalFileName: row.originalFileName,
      thumbhash: row.thumbhash,
      fileCreatedAt: row.fileCreatedAt,
      width: row.width ?? null,
      height: row.height ?? null,
      createdAt: row.createdAt,
    }));
  }

  async getForUserAsset(
    userId: string,
    assetId: string,
    { includeLocked = false }: { includeLocked?: boolean } = {},
  ): Promise<RotationSuggestionRow | null> {
    const db = this.table();
    let query = db
      .selectFrom('asset_rotation_suggestion')
      .innerJoin('asset', 'asset.id', 'asset_rotation_suggestion.assetId')
      .leftJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
      .select([
        'asset_rotation_suggestion.assetId',
        'asset_rotation_suggestion.degrees',
        'asset_rotation_suggestion.confidence',
        'asset_rotation_suggestion.createdAt',
        'asset.originalFileName',
        'asset.thumbhash',
        'asset.fileCreatedAt',
        'asset_exif.exifImageWidth as width',
        'asset_exif.exifImageHeight as height',
      ])
      .where('asset.id', '=', assetId)
      .where('asset.ownerId', '=', userId)
      .where('asset.deletedAt', 'is', null)
      .where('asset.visibility', '!=', AssetVisibility.Hidden)
      .where('asset_rotation_suggestion.dismissedAt', 'is', null);

    if (!includeLocked) {
      query = query.where('asset.visibility', '!=', AssetVisibility.Locked);
    }

    const row = await query.executeTakeFirst();
    if (!row) {
      return null;
    }
    return {
      assetId: row.assetId,
      degrees: row.degrees,
      confidence: row.confidence,
      originalFileName: row.originalFileName,
      thumbhash: row.thumbhash,
      fileCreatedAt: row.fileCreatedAt,
      width: row.width ?? null,
      height: row.height ?? null,
      createdAt: row.createdAt,
    };
  }
}
