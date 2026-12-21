import * as sql from '@frameleaf/sql-tools';
import * as schema from 'src/decorators.js';
import * as fn from 'src/schema/functions.js';
import { UserTable } from 'src/schema/tables/user.table.js';

const DELETE_AUDIT_TRIGGER: Omit<sql.TriggerFunctionOptions, 'timing' | 'actions'> = {
  scope: 'statement',
  function: fn.partner_delete_audit,
  referencingOldTableAs: 'old',
  when: 'pg_trigger_depth() = 0',
};

/** Frameleaf 1.4.0 directed partner-sharing relationships between user accounts. */
@sql.Table({ name: 'partner' })
@schema.UpdatedAtTrigger('partner_updatedAt')
@sql.AfterDeleteTrigger(DELETE_AUDIT_TRIGGER)
@schema.TimelineChangeTrigger('partner_timeline_change')
export class PartnerTable {
  /** Leading key of composite primary key (`sharedById`, `sharedWithId`); separate FK index suppressed. */
  @sql.ForeignKeyColumn(() => UserTable, {
    primary: true,
    onDelete: 'CASCADE',
    index: false,
  })
  sharedById!: string;

  @sql.ForeignKeyColumn(() => UserTable, { primary: true, onDelete: 'CASCADE' })
  sharedWithId!: string;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  createdAt!: sql.Generated<sql.Timestamp>;

  @schema.CreateIdColumn({ index: true })
  createId!: sql.Generated<string>;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  updatedAt!: sql.Generated<sql.Timestamp>;

  /** Retained for sync payload compatibility (`SyncPartnerV1`) after copy-based partner sharing (FL-326). */
  @sql.Column({ type: 'boolean', default: false })
  inTimeline!: sql.Generated<boolean>;

  /** Retained for row compatibility; partner sharing always includes location metadata (FL-326). */
  @sql.Column({ type: 'boolean', default: false })
  shareLocation!: sql.Generated<boolean>;

  @schema.UpdateIdColumn({ index: true })
  updateId!: sql.Generated<string>;
}
