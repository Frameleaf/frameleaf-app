import { Injectable } from '@nestjs/common';
import { InjectKysely } from 'nestjs-kysely';
import { sql, type Kysely } from 'kysely';
import { AssetFileSearchDto } from 'src/dtos/asset-file.dto.js';
import { AssetFileType } from 'src/enum.js';
import { DB } from 'src/schema/index.js';

const OPTIONAL_FILTERS = ['type', 'isEdited', 'isProgressive', 'isTransparent'] as const;

export type AssetFileVariantRecord = {
  path: string;
  size: number;
};

export type MissingAssetFileVariant = {
  id: string;
  type: AssetFileType;
  path: string;
};

@Injectable()
export class AssetFileRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {}

  get(id: string) {
    return this.db.selectFrom('asset_file').where('id', '=', id).selectAll().executeTakeFirst();
  }

  search(criteria: AssetFileSearchDto) {
    let builder = this.db.selectFrom('asset_file').where('assetId', '=', criteria.assetId).selectAll();

    for (const column of OPTIONAL_FILTERS) {
      const candidate = criteria[column];
      if (candidate !== undefined) {
        builder = builder.where(column, '=', candidate);
      }
    }

    return builder.execute();
  }

  async delete(id: string): Promise<boolean> {
    const outcome = await this.db.deleteFrom('asset_file').where('id', '=', id).executeTakeFirst();
    return Number(outcome.numDeletedRows) === 1;
  }

  /** FL-1031: record or update a sibling format variant (e.g. JPEG XL) for an `asset_file` by its path. */
  async upsertVariantByAssetFilePath(input: {
    assetFilePath: string;
    format: string;
    path: string;
    size: number;
    sourceSize: number | null;
  }): Promise<void> {
    await sql`
      INSERT INTO public.asset_file_variant ("assetFileId", format, path, size, "sourceSize")
      SELECT af.id, ${input.format}, ${input.path}, ${input.size}, ${input.sourceSize}
      FROM public.asset_file af
      WHERE af.path = ${input.assetFilePath}
      ON CONFLICT ("assetFileId", format) DO UPDATE
      SET path = EXCLUDED.path,
          size = EXCLUDED.size,
          "sourceSize" = EXCLUDED."sourceSize",
          "updatedAt" = now()
    `.execute(this.db);
  }

  /** FL-1031: record or update a sibling format variant for a known `asset_file.id`. */
  async upsertVariant(input: {
    assetFileId: string;
    format: string;
    path: string;
    size: number;
    sourceSize: number | null;
  }): Promise<void> {
    await sql`
      INSERT INTO public.asset_file_variant ("assetFileId", format, path, size, "sourceSize")
      VALUES (${input.assetFileId}::uuid, ${input.format}, ${input.path}, ${input.size}, ${input.sourceSize})
      ON CONFLICT ("assetFileId", format) DO UPDATE
      SET path = EXCLUDED.path,
          size = EXCLUDED.size,
          "sourceSize" = EXCLUDED."sourceSize",
          "updatedAt" = now()
    `.execute(this.db);
  }

  /** FL-1031: look up a negotiated variant (e.g. `jxl`) by its primary `asset_file.path`. */
  async getVariantByAssetFilePath(assetFilePath: string, format: string): Promise<AssetFileVariantRecord | undefined> {
    const { rows } = await sql<{ path: string; size: string | number }>`
      SELECT v.path, v.size
      FROM public.asset_file_variant v
      INNER JOIN public.asset_file af ON af.id = v."assetFileId"
      WHERE af.path = ${assetFilePath} AND v.format = ${format}
      LIMIT 1
    `.execute(this.db);
    const row = rows[0];
    return row ? { path: row.path, size: Number(row.size) } : undefined;
  }

  /** FL-1031: find variant file paths for `asset_file` paths being replaced or removed. */
  async getVariantPathsByAssetFilePaths(assetFilePaths: string[]): Promise<string[]> {
    if (assetFilePaths.length === 0) {
      return [];
    }
    const { rows } = await sql<{ path: string }>`
      SELECT DISTINCT v.path
      FROM public.asset_file_variant v
      INNER JOIN public.asset_file af ON af.id = v."assetFileId"
      WHERE af.path = ANY(${assetFilePaths}::text[])
    `.execute(this.db);
    return rows.map((row) => row.path);
  }

  /**
   * FL-1031: delete variant rows for disabled `AssetFileType`s (e.g. when `jxlVariant` is turned off)
   * and return their file paths so the caller can remove them from disk.
   */
  async deleteDisabledVariants(disabledTypes: AssetFileType[], format: string, limit = 5000): Promise<string[]> {
    if (disabledTypes.length === 0) {
      return [];
    }
    const { rows } = await sql<{ path: string }>`
      DELETE FROM public.asset_file_variant
      WHERE id IN (
        SELECT v.id
        FROM public.asset_file_variant v
        INNER JOIN public.asset_file af ON af.id = v."assetFileId"
        WHERE v.format = ${format} AND af.type = ANY(${disabledTypes}::text[])
        LIMIT ${limit}
      )
      RETURNING path
    `.execute(this.db);
    return rows.map((row) => row.path);
  }

  /** FL-1031: find existing preview/thumbnail `asset_file` rows that still lack a variant of `format`. */
  async getAssetFilesMissingVariant(
    enabledTypes: AssetFileType[],
    format: string,
    limit: number,
  ): Promise<MissingAssetFileVariant[]> {
    if (enabledTypes.length === 0 || limit <= 0) {
      return [];
    }
    const { rows } = await sql<MissingAssetFileVariant>`
      SELECT af.id, af.type, af.path
      FROM public.asset_file af
      LEFT JOIN public.asset_file_variant v
        ON v."assetFileId" = af.id AND v.format = ${format}
      WHERE af.type = ANY(${enabledTypes}::text[])
        AND v.id IS NULL
      ORDER BY af."createdAt" DESC
      LIMIT ${limit}
    `.execute(this.db);
    return rows;
  }
}
