import * as sql from '@frameleaf/sql-tools';
import * as schema from 'src/decorators.js';
import * as fn from 'src/schema/functions.js';
import { AssetTable } from 'src/schema/tables/asset.table.js';
import { MemoryTable } from 'src/schema/tables/memory.table.js';

const DELETE_AUDIT_TRIGGER: Omit<sql.TriggerFunctionOptions, 'timing' | 'actions'> = {
  scope: 'statement',
  function: fn.memory_asset_delete_audit,
  referencingOldTableAs: 'old',
  when: 'pg_trigger_depth() <= 1',
};

/** Frameleaf 1.4.0 join table linking generated memories to their included assets. */
@sql.Table({ name: 'memory_asset' })
@schema.UpdatedAtTrigger('memory_asset_updatedAt')
@sql.AfterDeleteTrigger(DELETE_AUDIT_TRIGGER)
export class MemoryAssetTable {
  @sql.ForeignKeyColumn(() => MemoryTable, { primary: true, onDelete: 'CASCADE', onUpdate: 'CASCADE' })
  memoriesId!: string;

  @sql.ForeignKeyColumn(() => AssetTable, { primary: true, onDelete: 'CASCADE', onUpdate: 'CASCADE' })
  assetId!: string;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  createdAt!: sql.Generated<sql.Timestamp>;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  updatedAt!: sql.Generated<sql.Timestamp>;

  @schema.UpdateIdColumn({ index: true })
  updateId!: sql.Generated<string>;
}
