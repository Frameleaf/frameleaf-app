import { Column, ForeignKeyColumn, Index, PrimaryColumn, Table } from '@frameleaf/sql-tools';
import type { Timestamp } from '@frameleaf/sql-tools';
import { UserTable } from 'src/schema/tables/user.table.js';

/**
 * FL-1907: what one duplicate group adds to the review's figures (its lane, and what "Keep best copy in
 * all" would remove from it), stored when the review builds the group. The review's lane counts and
 * totals add these up instead of building every group's photos.
 *
 * `memberKey` is a hash of the photos the group was built from and the owner's keep rules; a group whose
 * photos or rules have changed since is built again before it is counted.
 */
@Index({ columns: ['ownerId'] })
@Table({ name: 'duplicate_review_summary' })
export class DuplicateReviewSummaryTable {
  // a group can hold photos of more than one owner, and each owner reviews it for their own photos
  @ForeignKeyColumn(() => UserTable, { primary: true, onDelete: 'CASCADE', onUpdate: 'CASCADE', nullable: false })
  ownerId!: string;

  @PrimaryColumn({ type: 'uuid' })
  duplicateId!: string;

  @Column({ type: 'text' })
  memberKey!: string;

  /** Copies of one photo (the "Same photo" lane), not a burst or look-alikes. */
  @Column({ type: 'boolean' })
  same!: boolean;

  /** "Keep best copy in all" would decide it: one suggested keeper and nothing asking for a closer look. */
  @Column({ type: 'boolean' })
  suggestable!: boolean;

  /** The copies a suggestion removes, and their bytes; 0 when not suggestable. */
  @Column({ type: 'integer' })
  removeCount!: number;

  @Column({ type: 'bigint' })
  removeBytes!: number;

  @Column({ type: 'timestamp with time zone' })
  computedAt!: Timestamp;
}
