import * as sql from '@frameleaf/sql-tools';
import * as schema from 'src/decorators.js';
import { AssetEditAction, type AssetEditParameters } from 'src/dtos/editing.dto.js';
import * as fn from 'src/schema/functions.js';
import { AssetTable } from 'src/schema/tables/asset.table.js';

const INSERT_SYNC_TRIGGER: Omit<sql.TriggerFunctionOptions, 'timing' | 'actions'> = {
  scope: 'statement',
  function: fn.asset_edit_insert,
  referencingNewTableAs: 'inserted_edit',
};

const DELETE_SYNC_TRIGGER: Omit<sql.TriggerFunctionOptions, 'timing' | 'actions'> = {
  scope: 'statement',
  function: fn.asset_edit_delete,
  referencingOldTableAs: 'deleted_edit',
  when: 'pg_trigger_depth() = 0',
};

const DELETE_AUDIT_TRIGGER: Omit<sql.TriggerFunctionOptions, 'timing' | 'actions'> = {
  scope: 'statement',
  function: fn.asset_edit_audit,
  referencingOldTableAs: 'old',
  when: 'pg_trigger_depth() = 0',
};

const SEQUENCE_UNIQUE_CONSTRAINT: sql.UniqueOptions = {
  columns: ['assetId', 'sequence'],
};

/** Frameleaf 1.4.0 schema definition for ordered non-destructive asset edit steps. */
@sql.Table({ name: 'asset_edit' })
@schema.UpdatedAtTrigger('asset_edit_updatedAt')
@sql.AfterInsertTrigger(INSERT_SYNC_TRIGGER)
@sql.AfterDeleteTrigger(DELETE_SYNC_TRIGGER)
@sql.AfterDeleteTrigger(DELETE_AUDIT_TRIGGER)
@sql.Unique(SEQUENCE_UNIQUE_CONSTRAINT)
export class AssetEditTable {
  @sql.PrimaryGeneratedColumn({ strategy: 'uuid' })
  id!: sql.Generated<string>;

  @sql.ForeignKeyColumn(() => AssetTable, { nullable: false, onDelete: 'CASCADE', onUpdate: 'CASCADE' })
  assetId!: string;

  @sql.Column({ type: 'character varying' })
  action!: AssetEditAction;

  @sql.Column({ type: 'jsonb' })
  parameters!: AssetEditParameters;

  @sql.Column({ type: 'integer' })
  sequence!: number;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  updatedAt!: sql.Generated<sql.Timestamp>;

  @schema.UpdateIdColumn({ index: true })
  updateId!: sql.Generated<string>;
}
