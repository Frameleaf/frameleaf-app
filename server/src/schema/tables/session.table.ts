import * as sql from '@frameleaf/sql-tools';
import * as schema from 'src/decorators.js';
import * as fn from 'src/schema/functions.js';
import { UserTable } from 'src/schema/tables/user.table.js';

const UPDATED_AT_TRIGGER: Omit<sql.TriggerFunctionOptions, 'timing' | 'actions'> = {
  name: 'session_updatedAt',
  scope: 'row',
  function: fn.session_updated_at,
};

/** Frameleaf 1.4.0 authenticated device sessions, lock PIN windows, and OAuth token linkage. */
@sql.Table({ name: 'session' })
@sql.BeforeUpdateTrigger(UPDATED_AT_TRIGGER)
export class SessionTable {
  @sql.PrimaryGeneratedColumn({ strategy: 'uuid' })
  id!: sql.Generated<string>;

  @sql.Column({ type: 'bytea', index: true })
  token!: Buffer;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  createdAt!: sql.Generated<sql.Timestamp>;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  updatedAt!: sql.Generated<sql.Timestamp>;

  @sql.Column({ type: 'timestamp with time zone', nullable: true })
  expiresAt!: sql.Timestamp | null;

  @sql.ForeignKeyColumn(() => UserTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE' })
  userId!: string;

  @sql.ForeignKeyColumn(() => SessionTable, { nullable: true, onDelete: 'CASCADE', onUpdate: 'CASCADE' })
  parentId!: string | null;

  @sql.Column({ type: 'character varying', default: '' })
  deviceType!: sql.Generated<string>;

  @sql.Column({ type: 'character varying', default: '' })
  deviceOS!: sql.Generated<string>;

  @sql.Column({ type: 'character varying', nullable: true })
  appVersion!: string | null;

  @schema.UpdateIdColumn({ index: true })
  updateId!: sql.Generated<string>;

  @sql.Column({ type: 'boolean', default: false })
  isPendingSyncReset!: sql.Generated<boolean>;

  @sql.Column({ type: 'timestamp with time zone', nullable: true })
  pinExpiresAt!: sql.Timestamp | null;

  @sql.Column({ type: 'character varying', nullable: true, index: true })
  oauthSid!: string | null;

  @sql.Column({ type: 'character varying', nullable: true })
  oauthBearerToken!: string | null;
}
