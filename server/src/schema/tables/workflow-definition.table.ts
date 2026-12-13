import { Column, ForeignKeyColumn, Table, UpdateDateColumn } from '@frameleaf/sql-tools';
import type { Generated, Timestamp } from '@frameleaf/sql-tools';
import type { WorkflowSchedule, WorkflowSource } from 'src/utils/workflow-source.js';
import { WorkflowTable } from 'src/schema/tables/workflow.table.js';

/** One ordered step of a stored workflow definition (FL-82). */
export type WorkflowDefinitionStep = {
  /** Stable step id. A step whose method is installed runs as the `workflow_step` row with this id. */
  id: string;
  /** `plugin#method`, kept exactly as written even when no installed plugin provides it. */
  method: string;
  config: Record<string, unknown> | null;
  enabled: boolean;
  /** Fields of the imported step this server does not use, returned unchanged on export. */
  extra: Record<string, unknown>;
};

/** FL-1975: one path of a block: the photos its condition matches run its own ordered steps. */
export type WorkflowDefinitionPath = {
  id: string;
  name: string | null;
  /** Which photos take this path, checked like the workflow's own source. None: every photo left. */
  source: WorkflowSource | null;
  steps: WorkflowDefinitionNode[];
  extra: Record<string, unknown>;
};

/**
 * FL-1975: a block (`split` is If / otherwise, `switch` is Choose a path). A photo takes the first path
 * whose condition it matches, then carries on to the step after the block. A kind this server does not
 * know is kept as written, and the workflow refuses to run.
 *
 * FL-1977: `setVar` (Remember a value) and `run` (Run another automation) have settings and no paths;
 * `onError` (If a step fails) guards the action before it and has one path, run when that action fails.
 */
export type WorkflowDefinitionBlock = {
  id: string;
  kind: string;
  name: string | null;
  /** FL-1977: the block's own settings, for the kinds that have them. */
  config?: Record<string, unknown> | null;
  paths: WorkflowDefinitionPath[];
  extra: Record<string, unknown>;
};

export type WorkflowDefinitionNode = WorkflowDefinitionStep | WorkflowDefinitionBlock;

export type WorkflowDefinitionDocument = {
  /** FL-1975: 1 is read as 2 with every step an action; the server writes 2. */
  version: 1 | 2;
  /** FL-1975: where each block sits in the Advanced canvas, stored and returned untouched. */
  layout?: unknown;
  source?: WorkflowSource | null;
  schedule?: WorkflowSchedule | null;
  /** The trigger as written, including one this server does not offer. */
  trigger: string;
  /** Top-level fields of the imported definition this server does not use. */
  extra: Record<string, unknown>;
  /** FL-1975: actions and blocks; `workflowActions` lists the actions in run order. */
  steps: WorkflowDefinitionNode[];
};

/**
 * The complete workflow definition as its owner wrote or imported it (FL-82). Mirrors migration
 * 2100000000570-AddWorkflowDefinitions.
 *
 * `workflow_step` only holds steps an installed plugin can run, and a plugin upgrade that drops a
 * method deletes that method's steps with it. This row keeps every step — unknown methods, their
 * parameters and any additional fields — so nothing is lost on import, export or a plugin change,
 * and execution compares the two to refuse a workflow whose definition it cannot run completely.
 */
@Table('workflow_definition')
export class WorkflowDefinitionTable {
  @ForeignKeyColumn(() => WorkflowTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE', primary: true, index: false })
  workflowId!: string;

  @Column({ type: 'jsonb' })
  definition!: WorkflowDefinitionDocument;

  @UpdateDateColumn()
  updatedAt!: Generated<Timestamp>;
}
