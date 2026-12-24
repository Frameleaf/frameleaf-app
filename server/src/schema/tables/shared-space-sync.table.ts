import { Check, Column, ForeignKeyConstraint, PrimaryColumn, Table } from '@frameleaf/sql-tools';
import type { Generated, Timestamp } from '@frameleaf/sql-tools';
import { AlbumUserTable } from 'src/schema/tables/album-user.table.js';

/**
 * Per-member opt-in library sync for a shared space: copies eligible assets (and optionally linked
 * albums) from `spaceId` into `userId`'s own library as native items linked to the same physical files.
 */
@Table('shared_space_sync')
@ForeignKeyConstraint({
  columns: ['spaceId', 'userId'],
  referenceTable: () => AlbumUserTable,
  referenceColumns: ['albumId', 'userId'],
  onUpdate: 'CASCADE',
  onDelete: 'CASCADE',
})
@Check({
  name: 'shared_space_sync_state_check',
  expression: `state = ANY (ARRAY['pending'::text, 'running'::text, 'done'::text, 'stopped'::text])`,
})
export class SharedSpaceSyncTable {
  @PrimaryColumn({ type: 'uuid' })
  spaceId!: string;

  @PrimaryColumn({ type: 'uuid' })
  userId!: string;

  @Column({ type: 'boolean', default: true })
  syncAlbums!: Generated<boolean>;

  @Column({ type: 'text', default: 'pending' })
  state!: Generated<string>;

  @Column({ type: 'uuid', nullable: true })
  cursor!: string | null;

  @Column({ type: 'integer', default: 0 })
  total!: Generated<number>;

  @Column({ type: 'integer', default: 0 })
  done!: Generated<number>;

  @Column({ type: 'timestamp with time zone', default: () => 'clock_timestamp()' })
  createdAt!: Generated<Timestamp>;

  @Column({ type: 'timestamp with time zone', default: () => 'clock_timestamp()' })
  updatedAt!: Generated<Timestamp>;
}
