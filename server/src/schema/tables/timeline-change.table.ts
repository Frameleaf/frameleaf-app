import { PrimaryColumn, Table } from '@frameleaf/sql-tools';

/**
 * FL-1817: one row per transaction that wrote a table a timeline reads (`timeline_change_log`), keyed by its
 * transaction ID (`xid8` as bigint). A timeline summary held in memory is reused while no row here is visible
 * now but was not visible in the snapshot the summary was read at. Rows are pruned once no trusted snapshot
 * can still need them.
 */
@Table({ name: 'timeline_change' })
export class TimelineChangeTable {
  @PrimaryColumn({ type: 'bigint' })
  xid!: string;
}
