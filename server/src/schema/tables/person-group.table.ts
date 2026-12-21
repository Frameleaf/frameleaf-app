import * as sql from '@frameleaf/sql-tools';
import * as schema from 'src/decorators.js';
import * as fn from 'src/schema/functions.js';
import { ClusterGroupTable } from 'src/schema/tables/cluster-group.table.js';

const DELETE_AUDIT_TRIGGER: Omit<sql.TriggerFunctionOptions, 'timing' | 'actions'> = {
  scope: 'statement',
  function: fn.person_group_delete_audit,
  referencingOldTableAs: 'old',
  when: 'pg_trigger_depth() = 0',
};

/** Frameleaf 1.4.0 face cluster entity scoped to a clustering group. */
@sql.Table({ name: 'person_group' })
@schema.UpdatedAtTrigger('person_group_updatedAt')
@sql.AfterDeleteTrigger(DELETE_AUDIT_TRIGGER)
export class PersonGroupTable {
  @sql.PrimaryGeneratedColumn({ strategy: 'uuid' })
  id!: sql.Generated<string>;

  @sql.ForeignKeyColumn(() => ClusterGroupTable, { nullable: false, onDelete: 'CASCADE', onUpdate: 'CASCADE' })
  clusterGroupId!: string;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  createdAt!: sql.Generated<sql.Timestamp>;

  @schema.CreateIdColumn({ index: true })
  createId!: sql.Generated<string>;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  updatedAt!: sql.Generated<sql.Timestamp>;

  @schema.UpdateIdColumn({ index: true })
  updateId!: sql.Generated<string>;
}
