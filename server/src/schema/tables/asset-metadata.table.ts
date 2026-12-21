import * as sql from '@frameleaf/sql-tools';
import * as schema from 'src/decorators.js';
import { AssetMetadataKey } from 'src/enum.js';
import * as fn from 'src/schema/functions.js';
import { AssetTable } from 'src/schema/tables/asset.table.js';

const DELETE_AUDIT_TRIGGER: Omit<sql.TriggerFunctionOptions, 'timing' | 'actions'> = {
  scope: 'statement',
  function: fn.asset_metadata_audit,
  referencingOldTableAs: 'old',
  when: 'pg_trigger_depth() = 0',
};

/** Frameleaf 1.4.0 key-value JSONB metadata store attached to individual assets. */
@schema.UpdatedAtTrigger('asset_metadata_updated_at')
@sql.Table({ name: 'asset_metadata' })
@sql.AfterDeleteTrigger(DELETE_AUDIT_TRIGGER)
export class AssetMetadataTable {
  /** Leading column of composite primary key (`assetId`, `key`); separate FK index suppressed. */
  @sql.ForeignKeyColumn(() => AssetTable, {
    primary: true,
    onDelete: 'CASCADE',
    onUpdate: 'CASCADE',
    index: false,
  })
  assetId!: string;

  @sql.PrimaryColumn({ type: 'character varying' })
  key!: AssetMetadataKey | string;

  @sql.Column({ type: 'jsonb' })
  value!: Record<string, unknown>;

  @schema.UpdateIdColumn({ index: true })
  updateId!: sql.Generated<string>;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()', index: true })
  updatedAt!: sql.Generated<sql.Timestamp>;
}
