import * as sql from '@frameleaf/sql-tools';
import { WorkflowResult } from 'src/enum.js';
import { WorkflowStepTable } from 'src/schema/tables/workflow-step.table.js';
import { WorkflowTable } from 'src/schema/tables/workflow.table.js';

/** Frameleaf 1.4.0 execution log entries recorded for workflow runs and step outcomes. */
@sql.Table({ name: 'workflow_log' })
export class WorkflowLogTable {
  @sql.PrimaryGeneratedColumn({ strategy: 'uuid' })
  id!: sql.Generated<string>;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  createdAt!: sql.Generated<sql.Timestamp>;

  @sql.ForeignKeyColumn(() => WorkflowTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE', index: true })
  workflowId!: string;

  @sql.Column({ type: 'character varying' })
  result!: WorkflowResult;

  @sql.ForeignKeyColumn(() => WorkflowStepTable, { nullable: true, onDelete: 'SET NULL', onUpdate: 'CASCADE' })
  workflowStepId!: string | null;

  @sql.Column({ type: 'uuid', nullable: true })
  triggerDataId!: string | null;

  @sql.Column({ type: 'uuid' })
  runId!: string;
}
