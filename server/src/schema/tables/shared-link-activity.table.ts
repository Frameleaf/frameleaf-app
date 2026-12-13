import { Column, ForeignKeyColumn, Table } from '@frameleaf/sql-tools';
import type { Generated, Timestamp } from '@frameleaf/sql-tools';
import { SharedLinkTable } from 'src/schema/tables/shared-link.table.js';

/**
 * FL-915: how often a shared link was opened and downloaded from by people other than its owner, and
 * when that last happened. Totals only: nothing about who the visitors were is kept. A link without a
 * row was never opened. Kept out of `DB` (TS2590); see `SharedLinkActivityDB`.
 */
@Table('shared_link_activity')
export class SharedLinkActivityTable {
  @ForeignKeyColumn(() => SharedLinkTable, { primary: true, onDelete: 'CASCADE', onUpdate: 'CASCADE', index: false })
  sharedLinkId!: string;

  @Column({ type: 'integer', default: 0 })
  viewCount!: Generated<number>;

  @Column({ type: 'integer', default: 0 })
  downloadCount!: Generated<number>;

  @Column({ type: 'timestamp with time zone', nullable: true })
  lastViewedAt!: Timestamp | null;

  @Column({ type: 'timestamp with time zone', nullable: true })
  lastDownloadedAt!: Timestamp | null;
}
