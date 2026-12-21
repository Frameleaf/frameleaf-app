import * as sql from '@frameleaf/sql-tools';
import * as schema from 'src/decorators.js';
import * as fn from 'src/schema/functions.js';
import { AssetTable } from 'src/schema/tables/asset.table.js';

const DELETE_AUDIT_TRIGGER: Omit<sql.TriggerFunctionOptions, 'timing' | 'actions'> = {
  scope: 'statement',
  function: fn.asset_ocr_delete_audit,
  referencingOldTableAs: 'old',
  when: 'pg_trigger_depth() = 0',
};

/**
 * Frameleaf 1.4.0 schema definition for recognized text regions per asset.
 * Quad corner coordinates (`x1..y4`) are normalized to the [0, 1] image range.
 */
@sql.Table({ name: 'asset_ocr' })
@schema.UpdatedAtTrigger('asset_ocr_updatedAt')
@sql.AfterDeleteTrigger(DELETE_AUDIT_TRIGGER)
export class AssetOcrTable {
  @sql.PrimaryGeneratedColumn({ strategy: 'uuid' })
  id!: sql.Generated<string>;

  @sql.ForeignKeyColumn(() => AssetTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE' })
  assetId!: string;

  @sql.Column({ type: 'real' })
  x1!: number;

  @sql.Column({ type: 'real' })
  y1!: number;

  @sql.Column({ type: 'real' })
  x2!: number;

  @sql.Column({ type: 'real' })
  y2!: number;

  @sql.Column({ type: 'real' })
  x3!: number;

  @sql.Column({ type: 'real' })
  y3!: number;

  @sql.Column({ type: 'real' })
  x4!: number;

  @sql.Column({ type: 'real' })
  y4!: number;

  @sql.Column({ type: 'real' })
  boxScore!: number;

  @sql.Column({ type: 'real' })
  textScore!: number;

  @sql.Column({ type: 'text' })
  text!: string;

  @sql.Column({ type: 'boolean', default: true })
  isVisible!: sql.Generated<boolean>;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  updatedAt!: sql.Generated<sql.Timestamp>;

  @schema.UpdateIdColumn({ index: true })
  updateId!: sql.Generated<string>;
}
