import * as sql from '@frameleaf/sql-tools';
import * as schema from 'src/decorators.js';
import { AlbumUserRole } from 'src/enum.js';
import * as enums from 'src/schema/enums.js';
import * as fn from 'src/schema/functions.js';
import { AlbumTable } from 'src/schema/tables/album.table.js';
import { UserTable } from 'src/schema/tables/user.table.js';

const UNIQUE_OWNER_INDEX: sql.IndexOptions = {
  name: 'album_user_unique_owner',
  columns: ['albumId'],
  unique: true,
  where: `role = 'owner'`,
};

const AFTER_INSERT_TRIGGER: Omit<sql.TriggerFunctionOptions, 'timing' | 'actions'> = {
  name: 'album_user_after_insert',
  scope: 'statement',
  referencingNewTableAs: 'inserted_rows',
  function: fn.album_user_after_insert,
};

const DELETE_AUDIT_TRIGGER: Omit<sql.TriggerFunctionOptions, 'timing' | 'actions'> = {
  scope: 'statement',
  function: fn.album_user_delete_audit,
  referencingOldTableAs: 'old',
  when: 'pg_trigger_depth() <= 1',
};

const DELETE_SYNC_TRIGGER: Omit<sql.TriggerFunctionOptions, 'timing' | 'actions'> = {
  scope: 'row',
  function: fn.album_user_delete,
  referencingOldTableAs: 'old',
};

/** Frameleaf 1.4.0 membership table mapping users and roles onto albums and spaces. */
@sql.Table({ name: 'album_user' })
@sql.Index(UNIQUE_OWNER_INDEX)
@schema.UpdatedAtTrigger('album_user_updatedAt')
@sql.AfterInsertTrigger(AFTER_INSERT_TRIGGER)
@sql.AfterDeleteTrigger(DELETE_AUDIT_TRIGGER)
@sql.AfterDeleteTrigger(DELETE_SYNC_TRIGGER)
@schema.TimelineChangeTrigger('album_user_timeline_change')
export class AlbumUserTable {
  @sql.ForeignKeyColumn(() => AlbumTable, {
    primary: true,
    nullable: false,
    onDelete: 'CASCADE',
    onUpdate: 'CASCADE',
  })
  albumId!: string;

  @sql.ForeignKeyColumn(() => UserTable, {
    primary: true,
    nullable: false,
    onDelete: 'CASCADE',
    onUpdate: 'CASCADE',
  })
  userId!: string;

  @sql.Column({ enum: enums.album_user_role_enum, default: AlbumUserRole.Editor })
  role!: sql.Generated<AlbumUserRole>;

  /** Per-member toggle controlling whether items in a shared space appear in memories (FL-829). */
  @sql.Column({ type: 'boolean', default: true })
  includeInMemories!: sql.Generated<boolean>;

  @schema.CreateIdColumn({ index: true })
  createId!: sql.Generated<string>;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  createdAt!: sql.Generated<sql.Timestamp>;

  @schema.UpdateIdColumn({ index: true })
  updateId!: sql.Generated<string>;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  updatedAt!: sql.Generated<sql.Timestamp>;
}
