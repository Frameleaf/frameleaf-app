import * as sql from '@frameleaf/sql-tools';
import type { UserMetadata, UserMetadataItem } from 'src/types.js';
import * as schema from 'src/decorators.js';
import { UserMetadataKey } from 'src/enum.js';
import * as fn from 'src/schema/functions.js';
import { UserTable } from 'src/schema/tables/user.table.js';

const DELETE_AUDIT_TRIGGER: Omit<sql.TriggerFunctionOptions, 'timing' | 'actions'> = {
  scope: 'statement',
  function: fn.user_metadata_audit,
  referencingOldTableAs: 'old',
  when: 'pg_trigger_depth() = 0',
};

/** Frameleaf 1.4.0 per-user key-value JSONB preferences and metadata store. */
@schema.UpdatedAtTrigger('user_metadata_updated_at')
@sql.Table({ name: 'user_metadata' })
@sql.AfterDeleteTrigger(DELETE_AUDIT_TRIGGER)
@schema.TimelineChangeTrigger('user_metadata_timeline_change')
export class UserMetadataTable<T extends keyof UserMetadata = UserMetadataKey> implements UserMetadataItem<T> {
  /** Leading key of composite primary key (`userId`, `key`); separate FK index suppressed. */
  @sql.ForeignKeyColumn(() => UserTable, {
    primary: true,
    onDelete: 'CASCADE',
    onUpdate: 'CASCADE',
    index: false,
  })
  userId!: string;

  @sql.PrimaryColumn({ type: 'character varying' })
  key!: T;

  @sql.Column({ type: 'jsonb' })
  value!: UserMetadata[T];

  @schema.UpdateIdColumn({ indexName: 'IDX_user_metadata_update_id' })
  updateId!: sql.Generated<string>;

  @sql.Column({
    type: 'timestamp with time zone',
    default: () => 'now()',
    indexName: 'IDX_user_metadata_updated_at',
  })
  updatedAt!: sql.Generated<sql.Timestamp>;
}
