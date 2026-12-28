import { CreateDateColumn, ForeignKeyColumn, Table } from '@frameleaf/sql-tools';
import type { Generated, Timestamp } from '@frameleaf/sql-tools';
import { ActivityTable } from 'src/schema/tables/activity.table.js';
import { UserTable } from 'src/schema/tables/user.table.js';

/**
 * FL-2487: a member's like on a comment, in an album or a shared space. A like on an album or an item is an `activity`
 * row of its own; one on a comment is not, so it never counts among the album's likes.
 */
@Table({ name: 'activity_comment_like' })
export class ActivityCommentLikeTable {
  @ForeignKeyColumn(() => ActivityTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE', nullable: false, primary: true })
  activityId!: string;

  @ForeignKeyColumn(() => UserTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE', nullable: false, primary: true })
  userId!: string;

  @CreateDateColumn()
  createdAt!: Generated<Timestamp>;
}

/** Typed outside `DB` (TS2590). */
export type ActivityCommentLikeTables = { activity_comment_like: ActivityCommentLikeTable };
