import * as sql from '@frameleaf/sql-tools';
import * as schema from 'src/decorators.js';
import { SyncEntityType } from 'src/enum.js';
import { SessionTable } from 'src/schema/tables/session.table.js';

/** Frameleaf 1.4.0 per-session incremental sync acknowledgement watermarks. */
@sql.Table({ name: 'session_sync_checkpoint' })
@schema.UpdatedAtTrigger('session_sync_checkpoint_updatedAt')
export class SessionSyncCheckpointTable {
  @sql.ForeignKeyColumn(() => SessionTable, { primary: true, onDelete: 'CASCADE', onUpdate: 'CASCADE' })
  sessionId!: string;

  @sql.PrimaryColumn({ type: 'character varying' })
  type!: SyncEntityType;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  createdAt!: sql.Generated<sql.Timestamp>;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  updatedAt!: sql.Generated<sql.Timestamp>;

  @sql.Column({ type: 'character varying' })
  ack!: string;

  @schema.UpdateIdColumn({ index: true })
  updateId!: sql.Generated<string>;
}
