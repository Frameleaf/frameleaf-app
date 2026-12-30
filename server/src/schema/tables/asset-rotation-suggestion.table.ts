import { Column, ForeignKeyColumn, Index, Table } from '@frameleaf/sql-tools';
import { AssetTable } from 'src/schema/tables/asset.table.js';

/**
 * FL-958: Zero-shot CLIP sideways/upside-down rotation suggestions per photo.
 * Stores the suggested clockwise rotation angle (90, 180, or 270 degrees), calibrated
 * confidence score, and optional dismissal timestamp.
 */
@Table({ name: 'asset_rotation_suggestion', primaryConstraintName: 'asset_rotation_suggestion_pkey' })
@Index({
  name: 'IDX_asset_rotation_suggestion_active',
  columns: ['assetId'],
  where: '"dismissedAt" IS NULL',
})
export class AssetRotationSuggestionTable {
  @ForeignKeyColumn(() => AssetTable, { primary: true, onDelete: 'CASCADE', onUpdate: 'CASCADE', index: false })
  assetId!: string;

  @Column({ type: 'integer' })
  degrees!: number;

  @Column({ type: 'double precision' })
  confidence!: number;

  @Column({ type: 'timestamp with time zone', nullable: true })
  dismissedAt!: Date | null;

  @Column({ type: 'timestamp with time zone', default: () => 'now()' })
  createdAt!: Date;

  @Column({ type: 'timestamp with time zone', default: () => 'now()' })
  updatedAt!: Date;
}

/** Typed outside `DB` (TS2590). */
export type RotationSuggestionTables = { asset_rotation_suggestion: AssetRotationSuggestionTable };
