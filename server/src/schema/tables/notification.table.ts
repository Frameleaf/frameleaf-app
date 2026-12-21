import * as sql from '@frameleaf/sql-tools';
import * as schema from 'src/decorators.js';
import { NotificationLevel, NotificationType } from 'src/enum.js';
import { UserTable } from 'src/schema/tables/user.table.js';

/** Frameleaf 1.4.0 schema definition for in-app user and system notifications. */
@sql.Table({ name: 'notification' })
@schema.UpdatedAtTrigger('notification_updatedAt')
export class NotificationTable {
  @sql.PrimaryGeneratedColumn({ strategy: 'uuid' })
  id!: sql.Generated<string>;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  createdAt!: sql.Generated<sql.Timestamp>;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  updatedAt!: sql.Generated<sql.Timestamp>;

  @sql.Column({ type: 'timestamp with time zone', nullable: true })
  deletedAt!: sql.Timestamp | null;

  @schema.UpdateIdColumn({ index: true })
  updateId!: sql.Generated<string>;

  @sql.ForeignKeyColumn(() => UserTable, { nullable: true, onDelete: 'CASCADE', onUpdate: 'CASCADE' })
  userId!: string;

  @sql.Column({ type: 'character varying', default: NotificationLevel.Info })
  level!: sql.Generated<NotificationLevel>;

  @sql.Column({ type: 'character varying', default: NotificationLevel.Info })
  type!: sql.Generated<NotificationType>;

  @sql.Column({ type: 'jsonb', nullable: true })
  data!: unknown | null;

  @sql.Column({ type: 'character varying' })
  title!: string;

  @sql.Column({ type: 'text', nullable: true })
  description!: string | null;

  @sql.Column({ type: 'timestamp with time zone', nullable: true })
  readAt!: sql.Timestamp | null;
}
