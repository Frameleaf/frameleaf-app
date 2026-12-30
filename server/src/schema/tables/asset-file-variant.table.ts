import * as sql from '@frameleaf/sql-tools';
import * as schema from 'src/decorators.js';
import { AssetFileTable } from 'src/schema/tables/asset-file.table.js';

const ASSET_FILE_FORMAT_UNIQUE: sql.UniqueOptions = {
  name: 'asset_file_variant_assetFileId_format_uq',
  columns: ['assetFileId', 'format'],
};

const FORMAT_INDEX: sql.IndexOptions = {
  name: 'asset_file_variant_format_idx',
  columns: ['format'],
};

/**
 * FL-1031: format-negotiated sibling variants (such as JPEG XL) for generated preview and thumbnail
 * `asset_file` rows. Kept in its own table so `AssetFileType` never changes and strict clients are unaffected.
 */
@sql.Table({ name: 'asset_file_variant', primaryConstraintName: 'asset_file_variant_pkey' })
@sql.Unique(ASSET_FILE_FORMAT_UNIQUE)
@sql.Index(FORMAT_INDEX)
@schema.UpdatedAtTrigger('asset_file_variant_updatedAt')
export class AssetFileVariantTable {
  @sql.PrimaryGeneratedColumn({ strategy: 'uuid' })
  id!: sql.Generated<string>;

  @sql.ForeignKeyColumn(() => AssetFileTable, {
    onDelete: 'CASCADE',
    onUpdate: 'CASCADE',
    index: false,
  })
  assetFileId!: string;

  @sql.Column({ type: 'text' })
  format!: string;

  @sql.Column({ type: 'text' })
  path!: string;

  @sql.Column({ type: 'bigint' })
  size!: number;

  /** Byte size of the primary preview/thumbnail file when this variant was written, for bytes-saved analytics. */
  @sql.Column({ type: 'bigint', nullable: true })
  sourceSize!: number | null;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  createdAt!: sql.Generated<sql.Timestamp>;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  updatedAt!: sql.Generated<sql.Timestamp>;
}

/** Typed outside `DB` (TS2590). */
export type AssetFileVariantTables = { asset_file_variant: AssetFileVariantTable };
