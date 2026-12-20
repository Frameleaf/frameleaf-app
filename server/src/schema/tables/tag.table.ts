import * as sql from '@frameleaf/sql-tools';
import * as schema from 'src/decorators.js';
import * as fn from 'src/schema/functions.js';
import { UserTable } from 'src/schema/tables/user.table.js';

const DELETE_AUDIT_TRIGGER: Omit<sql.TriggerFunctionOptions, 'timing' | 'actions'> = {
  scope: 'statement',
  function: fn.tag_delete_audit,
  referencingOldTableAs: 'old',
};

const USER_VALUE_UNIQUE: sql.UniqueOptions = {
  columns: ['userId', 'value'],
};

/** Frameleaf 1.4.0 hierarchical user-defined tag catalog. */
@sql.AfterDeleteTrigger(DELETE_AUDIT_TRIGGER)
@sql.Table({ name: 'tag' })
@schema.UpdatedAtTrigger('tag_updatedAt')
@sql.Unique(USER_VALUE_UNIQUE)
@schema.TimelineChangeTrigger('tag_timeline_change')
export class TagTable {
  @sql.PrimaryGeneratedColumn({ strategy: 'uuid' })
  id!: sql.Generated<string>;

  /** Covered by (`userId`, `value`) unique constraint; separate FK index suppressed. */
  @sql.ForeignKeyColumn(() => UserTable, {
    onDelete: 'CASCADE',
    onUpdate: 'CASCADE',
    index: false,
  })
  userId!: string;

  @sql.Column({ type: 'character varying' })
  value!: string;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  createdAt!: sql.Generated<sql.Timestamp>;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  updatedAt!: sql.Generated<sql.Timestamp>;

  @sql.Column({ type: 'character varying', nullable: true })
  color!: string | null;

  @sql.ForeignKeyColumn(() => TagTable, { nullable: true, onDelete: 'CASCADE' })
  parentId!: string | null;

  @schema.UpdateIdColumn({ index: true })
  updateId!: sql.Generated<string>;
}
