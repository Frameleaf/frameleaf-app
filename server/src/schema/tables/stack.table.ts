import * as sql from '@frameleaf/sql-tools';
import * as schema from 'src/decorators.js';
import * as fn from 'src/schema/functions.js';
import { AssetTable } from 'src/schema/tables/asset.table.js';
import { UserTable } from 'src/schema/tables/user.table.js';

const DELETE_AUDIT_TRIGGER: Omit<sql.TriggerFunctionOptions, 'timing' | 'actions'> = {
  scope: 'statement',
  function: fn.stack_delete_audit,
  referencingOldTableAs: 'old',
  when: 'pg_trigger_depth() = 0',
};

/** Frameleaf 1.4.0 schema definition for manual and automatic burst asset stacks. */
@sql.Table({ name: 'stack' })
@schema.UpdatedAtTrigger('stack_updatedAt')
@sql.AfterDeleteTrigger(DELETE_AUDIT_TRIGGER)
@schema.TimelineChangeTrigger('stack_timeline_change')
export class StackTable {
  @sql.PrimaryGeneratedColumn({ strategy: 'uuid' })
  id!: sql.Generated<string>;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  createdAt!: sql.Generated<sql.Timestamp>;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  updatedAt!: sql.Generated<sql.Timestamp>;

  @schema.UpdateIdColumn()
  updateId!: sql.Generated<string>;

  /** Lead asset displayed as the stack cover; unique across all stacks. */
  @sql.ForeignKeyColumn(() => AssetTable, { nullable: false, unique: true })
  primaryAssetId!: string;

  @sql.ForeignKeyColumn(() => UserTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE' })
  ownerId!: string;

  /** Marks stacks created by automatic burst grouping so preferences and unstacking stay tracked (FL-953). */
  @sql.Column({ type: 'boolean', default: false })
  isAutomatic!: sql.Generated<boolean>;

  /** Cover-selection heuristic version for automatic stacks; null once manually overridden (FL-953). */
  @sql.Column({ type: 'smallint', nullable: true })
  autoVersion!: number | null;
}
