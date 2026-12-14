import {
  BeforeUpdateTrigger,
  Column,
  CreateDateColumn,
  ForeignKeyColumn,
  PrimaryGeneratedColumn,
  Table,
  UpdateDateColumn,
} from '@frameleaf/sql-tools';
import type { Generated, Timestamp } from '@frameleaf/sql-tools';
import { UpdateIdColumn } from 'src/decorators.js';
import { updated_at } from 'src/schema/functions.js';
import { UserTable } from 'src/schema/tables/user.table.js';

@Table({ name: 'session' })
// `updatedAt` is when the device was last used. Asking every device to sync again is not a use (FL-2103).
@BeforeUpdateTrigger({
  name: 'session_updatedAt',
  scope: 'row',
  function: updated_at,
  when: 'OLD."isPendingSyncReset" IS NOT DISTINCT FROM NEW."isPendingSyncReset"',
})
export class SessionTable {
  @PrimaryGeneratedColumn()
  id!: Generated<string>;

  @Column({ type: 'bytea', index: true })
  token!: Buffer;

  @CreateDateColumn()
  createdAt!: Generated<Timestamp>;

  @UpdateDateColumn()
  updatedAt!: Generated<Timestamp>;

  @Column({ type: 'timestamp with time zone', nullable: true })
  expiresAt!: Timestamp | null;

  @ForeignKeyColumn(() => UserTable, { onUpdate: 'CASCADE', onDelete: 'CASCADE' })
  userId!: string;

  @ForeignKeyColumn(() => SessionTable, { onUpdate: 'CASCADE', onDelete: 'CASCADE', nullable: true })
  parentId!: string | null;

  @Column({ default: '' })
  deviceType!: Generated<string>;

  @Column({ default: '' })
  deviceOS!: Generated<string>;

  @Column({ nullable: true })
  appVersion!: string | null;

  @UpdateIdColumn({ index: true })
  updateId!: Generated<string>;

  @Column({ type: 'boolean', default: false })
  isPendingSyncReset!: Generated<boolean>;

  @Column({ type: 'timestamp with time zone', nullable: true })
  pinExpiresAt!: Timestamp | null;

  @Column({ nullable: true, index: true })
  oauthSid!: string | null;

  @Column({ nullable: true })
  oauthBearerToken!: string | null;
}
