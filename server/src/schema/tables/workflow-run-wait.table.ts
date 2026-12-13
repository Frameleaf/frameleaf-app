import { Check, Column, CreateDateColumn, ForeignKeyColumn, Index, PrimaryColumn, Table } from '@frameleaf/sql-tools';
import type { Generated, Timestamp } from '@frameleaf/sql-tools';
import { UserTable } from 'src/schema/tables/user.table.js';
import { WorkflowTable } from 'src/schema/tables/workflow.table.js';

/**
 * FL-1976: a run that stopped at a Wait, Ask me first or At most block. Mirrors migration
 * 1796127000000-WorkflowRunWait.
 *
 * `id` comes from the job that paused and the block it paused at, so a replay of that job writes the
 * same row. `state` is the job the run carries on as. The once-a-minute pass sets `resumedAt` when it
 * queues that job and the job sets `finishedAt` when it ends; finished rows are forgotten by the nightly
 * cleanup. A photo At most let straight through has a row too, already finished: the rows of the last
 * hour or day are how the cap is counted.
 */
@Table('workflow_run_wait')
@Check({ name: 'workflow_run_wait_reason_check', expression: "reason IN ('wait','ask','limit')" })
// the once-a-minute pass reads unfinished rows oldest first (claimDueWaits)
@Index({ name: 'workflow_run_wait_due', columns: ['createdAt'], where: '"finishedAt" IS NULL' })
@Index({ name: 'workflow_run_wait_step', columns: ['workflowId', 'stepId', 'resumedAt'] })
@Index({ name: 'workflow_run_wait_asking', columns: ['ownerId'], where: `reason = 'ask' AND "resumedAt" IS NULL` })
export class WorkflowRunWaitTable {
  @PrimaryColumn({ type: 'uuid' }) id!: string;
  @ForeignKeyColumn(() => WorkflowTable, { onDelete: 'CASCADE', index: false }) workflowId!: string;
  @ForeignKeyColumn(() => UserTable, { onDelete: 'CASCADE', index: false }) ownerId!: string;
  @Column({ type: 'uuid' }) assetId!: string;
  @Column({ type: 'uuid' }) runId!: string;
  /** The block the run stopped at; a block's id is any text. */
  @Column({ type: 'text' }) stepId!: string;
  @Column({ type: 'text' }) reason!: string;
  /** When the wait is over, or when an unanswered request gives up. Null: waiting its turn at At most. */
  @Column({ type: 'timestamp with time zone', nullable: true }) resumeAt!: Timestamp | null;
  /** Ask me first: `yes` or `no`, once answered. */
  @Column({ type: 'text', nullable: true }) answer!: string | null;
  @Column({ type: 'timestamp with time zone', nullable: true }) resumedAt!: Timestamp | null;
  @Column({ type: 'timestamp with time zone', nullable: true }) finishedAt!: Timestamp | null;
  @Column({ type: 'jsonb' }) state!: unknown;
  @CreateDateColumn() createdAt!: Generated<Timestamp>;
}
