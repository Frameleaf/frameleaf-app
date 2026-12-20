import { WorkflowStepConfig } from '@frameleaf/plugin-sdk';
import * as sql from '@frameleaf/sql-tools';
import { PluginMethodTable } from 'src/schema/tables/plugin-method.table.js';
import { WorkflowTable } from 'src/schema/tables/workflow.table.js';

/** Frameleaf 1.4.0 ordered plugin method invocation steps belonging to a workflow. */
@sql.Table({ name: 'workflow_step' })
export class WorkflowStepTable {
  @sql.PrimaryGeneratedColumn({ strategy: 'uuid' })
  id!: sql.Generated<string>;

  @sql.Column({ type: 'boolean', default: true })
  enabled!: boolean;

  @sql.ForeignKeyColumn(() => WorkflowTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE' })
  workflowId!: string;

  @sql.ForeignKeyColumn(() => PluginMethodTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE' })
  pluginMethodId!: string;

  @sql.Column({ type: 'jsonb', nullable: true })
  config!: WorkflowStepConfig | null;

  @sql.Column({ type: 'integer' })
  order!: number;
}
