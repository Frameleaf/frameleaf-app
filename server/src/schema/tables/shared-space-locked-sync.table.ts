import { Column, ForeignKeyConstraint, Index, PrimaryColumn, Table } from '@frameleaf/sql-tools';
import type { Generated, Timestamp } from '@frameleaf/sql-tools';
import { AlbumUserTable } from 'src/schema/tables/album-user.table.js';

/**
 * Per-contributor opt-in allowing their Locked items (including Locked-rule/sensitive items)
 * in `spaceId` to sync to other members syncing `spaceId`, staying Locked behind each
 * recipient's own PIN.
 */
@Table('shared_space_locked_sync')
@ForeignKeyConstraint({
  columns: ['spaceId', 'userId'],
  referenceTable: () => AlbumUserTable,
  referenceColumns: ['albumId', 'userId'],
  onUpdate: 'CASCADE',
  onDelete: 'CASCADE',
})
@Index({
  name: 'shared_space_locked_sync_user_idx',
  columns: ['userId'],
})
export class SharedSpaceLockedSyncTable {
  @PrimaryColumn({ type: 'uuid' })
  spaceId!: string;

  @PrimaryColumn({ type: 'uuid' })
  userId!: string;

  @Column({ type: 'timestamp with time zone', default: () => 'clock_timestamp()' })
  createdAt!: Generated<Timestamp>;
}
