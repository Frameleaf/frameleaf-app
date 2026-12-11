import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import type {
  WorkflowDefinitionDocument,
  WorkflowDefinitionStep,
} from 'src/schema/tables/workflow-definition.table.js';
import type { WorkflowIssue } from 'src/utils/workflow-definition.js';
import { PluginTemplateResponseSchema } from 'src/dtos/plugin.dto.js';
import {
  LegacyWorkflowTriggerSchema,
  WorkflowIssueCodeSchema,
  WorkflowResultSchema,
  WorkflowRunErrorCodeSchema,
  WorkflowTriggerSchema,
  WorkflowTypeSchema,
} from 'src/enum.js';
import {
  mapWorkflowActions,
  needsAdvanced,
  redactCredentials,
  workflowActions,
} from 'src/utils/workflow-definition.js';
import { WorkflowScheduleInputSchema, WorkflowSourceSchema } from 'src/utils/workflow-source.js';
import { isoDatetimeToDate } from 'src/validation.js';

const ExtraFieldsSchema = z
  .record(z.string(), z.unknown())
  .describe('Additional fields of an imported definition, kept and exported unchanged');

const WorkflowTriggerResponseSchema = z
  .object({
    trigger: WorkflowTriggerSchema.describe('Trigger type'),
    types: z.array(WorkflowTypeSchema).describe('Workflow types'),
  })
  .meta({ id: 'WorkflowTriggerResponseDto' });

const WorkflowSearchSchema = z
  .object({
    id: z.uuidv4().optional().describe('Workflow ID'),
    // FL-819: Frameleaf event triggers are WorkflowTrigger values too, so the enum already covers them
    trigger: WorkflowTriggerSchema.optional().describe('Workflow trigger type'),
    name: z.string().optional().describe('Workflow name'),
    description: z.string().optional().describe('Workflow description'),
    enabled: z.boolean().optional().describe('Workflow enabled'),
    logging: z.boolean().optional().describe('Workflow logs run results'),
  })
  .meta({ id: 'WorkflowSearchDto' });

const WorkflowStepSchema = z
  .object({
    id: z
      .uuid()
      .optional()
      .describe('Step ID from a previous response. A credential left out of its configuration keeps its stored value'),
    method: z.string().min(1).max(300).describe('Step plugin method, as plugin#method'),
    config: z.record(z.string(), z.unknown()).nullable().describe('Step configuration'),
    enabled: z.boolean().optional().describe('Step is enabled'),
    extra: ExtraFieldsSchema.optional(),
  })
  .meta({ id: 'WorkflowStepDto' });

const WorkflowStepResponseSchema = z
  .object({
    id: z.uuid().describe('Step ID'),
    method: z.string().describe('Step plugin method, as plugin#method'),
    config: z
      .record(z.string(), z.unknown())
      .nullable()
      .describe('Step configuration, without stored credential values'),
    enabled: z.boolean().describe('Step is enabled'),
    extra: ExtraFieldsSchema,
    storedSecrets: z
      .array(z.string())
      .describe('Configuration paths (keys joined with ".") holding a stored credential that is never returned'),
    generatedSecret: z
      .string()
      .optional()
      .describe(
        'The signing secret this save made for a step that sends a Frameleaf event and had none. Returned once, by that save only',
      ),
  })
  .meta({ id: 'WorkflowStepResponseDto' });

const WorkflowShareStepSchema = z
  .object({
    method: z.string().describe('Step plugin method'),
    config: z.record(z.string(), z.unknown()).nullable().describe('Step configuration, without credentials'),
    enabled: z.boolean().optional().describe('Step is enabled'),
    extra: ExtraFieldsSchema,
  })
  .meta({ id: 'WorkflowShareStepDto' });

const WorkflowIssueSchema = z
  .object({
    step: z.int().nonnegative().optional().describe('Index of the step the issue belongs to'),
    code: WorkflowIssueCodeSchema,
    message: z.string().describe('What prevents the workflow from running'),
  })
  .meta({ id: 'WorkflowIssueDto' });

const TriggerInputSchema = z
  .string()
  .min(1)
  .max(100)
  .describe('Workflow trigger type. An unavailable trigger is kept, but the workflow cannot be enabled');

// FL-1975: the tree is ordinary JSON in the API: nested steps are checked by the server, and a block kind
// it does not know is kept as written
const TreeInputSchema = z
  .array(z.record(z.string(), z.unknown()))
  .max(100)
  .nullable()
  .optional()
  .describe(
    'Definition version 2: actions ({ id?, method, config, enabled?, extra? }) and blocks ({ id?, kind, name?, config?, paths: [{ id?, name?, source?, steps }] }). "split" and "switch": a photo takes the first path whose source matches it; a path without a source takes every photo left. FL-1977: "setVar" (config { name, value }) remembers a value later steps use as {{name}}; "run" (config { workflowId }) hands the photo to another of your automations; "onError" (config { retries }, one path) guards the action before it. FL-1976: a run stops at "wait" (config { minutes } or { until: "HH:mm" }), "ask" (config { by: notification | email | both, days: 1 | 3 | 7, onTimeout: skip | continue }) and "limit" (config { count, per: hour | day }) and carries on later; a "split" with config { on: "answer" } takes its first path when Ask me first was answered yes. Given, it replaces steps',
  );
const LayoutSchema = z.unknown().optional().describe('Where each block sits in the Advanced canvas, kept as written');

const WorkflowCreateSchema = z
  .object({
    source: WorkflowSourceSchema.nullable().optional(),
    schedule: WorkflowScheduleInputSchema.nullable().optional(),
    trigger: TriggerInputSchema,
    name: z.string().max(300).nullable().optional().describe('Workflow name'),
    description: z.string().max(2000).nullable().optional().describe('Workflow description'),
    enabled: z.boolean().optional().describe('Workflow enabled'),
    logging: z.boolean().optional().describe('Workflow logs run results'),
    steps: z.array(WorkflowStepSchema).max(100).optional(),
    tree: TreeInputSchema,
    layout: LayoutSchema,
    extra: ExtraFieldsSchema.optional(),
  })
  .meta({ id: 'WorkflowCreateDto' });

const WorkflowUpdateSchema = z
  .object({
    source: WorkflowSourceSchema.nullable().optional(),
    schedule: WorkflowScheduleInputSchema.nullable().optional(),
    trigger: TriggerInputSchema.optional(),
    name: z.string().max(300).nullable().optional().describe('Workflow name'),
    description: z.string().max(2000).nullable().optional().describe('Workflow description'),
    enabled: z.boolean().optional().describe('Workflow enabled'),
    logging: z.boolean().optional().describe('Workflow logs run results'),
    steps: z.array(WorkflowStepSchema).max(100).optional(),
    tree: TreeInputSchema,
    layout: LayoutSchema,
    extra: ExtraFieldsSchema.optional(),
  })
  .meta({ id: 'WorkflowUpdateDto' });

const WorkflowResponseSchema = z
  .object({
    id: z.uuidv4().describe('Workflow ID'),
    source: WorkflowSourceSchema.nullable().optional(),
    schedule: WorkflowScheduleInputSchema.nullable().optional(),
    nextRunAt: z.string().nullable().optional(),
    trigger: z.string().describe('Workflow trigger type'),
    name: z.string().nullable().describe('Workflow name'),
    description: z.string().nullable().describe('Workflow description'),
    createdAt: z.string().describe('Creation date'),
    updatedAt: z.string().describe('Update date'),
    enabled: z.boolean().describe('Workflow enabled'),
    logging: z.boolean().describe('Workflow logs run results'),
    steps: z.array(WorkflowStepResponseSchema).describe('Every action, in order, including those inside blocks'),
    tree: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe('FL-1975: the actions and blocks, when the definition has a block; credentials left out'),
    layout: LayoutSchema,
    needsAdvanced: z.boolean().describe('FL-1975: the definition has a block, so only the Advanced view can edit it'),
    extra: ExtraFieldsSchema,
    issues: z
      .array(WorkflowIssueSchema)
      .describe('What prevents this definition from running on this server; empty when it can run'),
  })
  .meta({ id: 'WorkflowResponseDto' });

const WorkflowShareResponseSchema = z
  .object({
    source: WorkflowSourceSchema.nullable().optional(),
    schedule: WorkflowScheduleInputSchema.nullable().optional(),
    nextRunAt: z.string().nullable().optional(),
    trigger: z.string().describe('Workflow trigger type'),
    name: z.string().nullable().describe('Workflow name'),
    description: z.string().nullable().describe('Workflow description'),
    steps: z.array(WorkflowShareStepSchema).describe('Every action, in order, including those inside blocks'),
    tree: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe('FL-1975: the actions and blocks, when the definition has a block'),
    layout: LayoutSchema,
    extra: ExtraFieldsSchema,
  })
  .meta({ id: 'WorkflowShareResponseDto' });

const WorkflowLogEntrySchema = z
  .object({
    id: z.uuidv4().describe('Workflow log entry ID'),
    at: isoDatetimeToDate.describe('Workflow run date/time'),
    result: WorkflowResultSchema.describe('Workflow run result'),
    runId: z.uuid().describe('Run ID shared by every attempt of one run'),
    attempt: z.int().nonnegative().describe('0 for the first attempt, 1 for the automatic retry, then manual retries'),
    errorCode: WorkflowRunErrorCodeSchema.optional(),
    error: z.string().optional().describe('Why the run failed, without stored credentials'),
    triggerDataId: z.uuid().optional().describe('Workflow trigger data ID'),
    path: z
      .array(
        z
          .object({
            blockId: z.string(),
            pathId: z.string().nullable().describe('The path taken; null when no path took the photo'),
          })
          .meta({ id: 'WorkflowRunPathDto' }),
      )
      .optional()
      .describe('FL-1975: the path the photo took at each block it reached'),
    lastStep: z
      .object({
        method: z.string().describe('Method of the step'),
        index: z.int().nonnegative().describe('Index of the step in the workflow'),
      })
      .optional()
      .describe('Last step ran, if the workflow ended early'),
  })
  .meta({ id: 'WorkflowLogEntryDto' });

const WorkflowGetLogsSchema = z.object({
  result: WorkflowResultSchema.optional().describe('Filter by run result'),
  before: isoDatetimeToDate.optional().describe('Filter by runs before a date/time'),
  limit: z.coerce.number().int().positive().max(200).default(50).describe('Maximum number of logs'),
});

const WorkflowRunParamsSchema = z.object({
  id: z.uuid().describe('Workflow ID'),
  runId: z.uuid().describe('Run ID'),
});

export class WorkflowTriggerResponseDto extends createZodDto(WorkflowTriggerResponseSchema) {}
export class LegacyWorkflowTriggerResponseDto extends createZodDto(
  WorkflowTriggerResponseSchema.extend({ trigger: LegacyWorkflowTriggerSchema }).meta({
    id: 'LegacyWorkflowTriggerResponseDto',
  }),
) {}
export class WorkflowDiscoveryResponseDto extends createZodDto(
  z
    .object({
      triggers: z.array(WorkflowTriggerResponseSchema),
      templates: z.array(PluginTemplateResponseSchema),
      otherTemplates: z
        .array(
          PluginTemplateResponseSchema.extend({
            trigger: z.string().describe('Trigger to store on a workflow, for example CloudBackupFailed'),
          }).meta({ id: 'PluginOtherTemplateResponseDto' }),
        )
        .describe(
          'FL-1972: templates whose trigger is not in the WorkflowTrigger enum (Frameleaf events and newer triggers), with the trigger as plain text. Leave out any template whose trigger you do not know',
        ),
      photoTriggers: z
        .array(
          z
            .object({
              trigger: z.string().describe('Trigger to store on a workflow, for example AssetFavorited'),
              types: z.array(WorkflowTypeSchema).describe('Workflow types'),
            })
            .meta({ id: 'WorkflowPhotoTriggerResponseDto' }),
        )
        .describe(
          'FL-1974: triggers for photos newer than the WorkflowTrigger enum (a person is named, marked favourite, added to an album), with the trigger as plain text',
        ),
      unavailableMethods: z
        .array(z.string())
        .describe(
          'FL-1973: method keys this account cannot use, for a product it does not have (such as Cloud Backup); leave them out of the editor',
        ),
      eventTriggers: z
        .array(
          z
            .object({
              trigger: z.string().describe('Trigger to store on a workflow, for example CloudBackupFailed'),
              event: z.string().describe('Event name the webhook step sends, for example cloud.backup.failed'),
            })
            .meta({ id: 'WorkflowEventTriggerResponseDto' }),
        )
        .describe(
          'Frameleaf events a workflow can start on (FL-819); they feed only the webhook step. Listed to administrators only',
        ),
    })
    .meta({ id: 'WorkflowDiscoveryResponseDto' }),
) {}
export class WorkflowSearchDto extends createZodDto(WorkflowSearchSchema) {}
export class WorkflowStepDto extends createZodDto(WorkflowStepSchema) {}
export class WorkflowCreateDto extends createZodDto(WorkflowCreateSchema) {}
export class WorkflowPreviewDto extends createZodDto(
  WorkflowCreateSchema.extend({ workflowId: z.uuid().optional() }).meta({ id: 'WorkflowPreviewDto' }),
) {}
export class WorkflowUpdateDto extends createZodDto(WorkflowUpdateSchema) {}
export class WorkflowResponseDto extends createZodDto(WorkflowResponseSchema) {}
export class WorkflowShareResponseDto extends createZodDto(WorkflowShareResponseSchema) {}
export class WorkflowLogEntryDto extends createZodDto(WorkflowLogEntrySchema) {}
export class WorkflowGetLogsDto extends createZodDto(WorkflowGetLogsSchema) {}
export class WorkflowRunParamsDto extends createZodDto(WorkflowRunParamsSchema) {}

type Workflow = {
  id: string;
  createdAt: Date;
  updatedAt: Date;
  name: string | null;
  description: string | null;
  enabled: boolean;
  logging: boolean;
};

/** Unknown fields are kept as written, but a credential-shaped value in them is never returned. */
const redactExtra = (extra: Record<string, unknown>): Record<string, unknown> => redactCredentials(extra).config ?? {};

export const mapWorkflow = (
  workflow: Workflow,
  definition: WorkflowDefinitionDocument,
  issues: WorkflowIssue[],
): WorkflowResponseDto => ({
  id: workflow.id,
  enabled: workflow.enabled,
  source: definition.source,
  schedule: definition.schedule,
  trigger: definition.trigger,
  logging: workflow.logging,
  name: workflow.name,
  description: workflow.description,
  createdAt: workflow.createdAt.toISOString(),
  updatedAt: workflow.updatedAt.toISOString(),
  extra: redactExtra(definition.extra),
  issues,
  steps: workflowActions(definition.steps).map((step) => mapResponseStep(step)),
  needsAdvanced: needsAdvanced(definition),
  ...(needsAdvanced(definition) && {
    tree: mapWorkflowActions(definition.steps, (step) => mapResponseStep(step)) as Record<string, unknown>[],
  }),
  ...(definition.layout !== undefined && { layout: definition.layout }),
});

const mapResponseStep = (step: WorkflowDefinitionStep) => {
  const { config, storedSecrets } = redactCredentials(step.config);
  return {
    id: step.id,
    method: step.method,
    config,
    enabled: step.enabled,
    extra: redactExtra(step.extra),
    storedSecrets,
  };
};

const mapShareStep = (step: WorkflowDefinitionStep) => ({
  method: step.method,
  config: redactCredentials(step.config).config,
  enabled: step.enabled ? undefined : false,
  extra: redactExtra(step.extra),
});

/** The portable definition: no ids, no stored credentials, every additional field. */
export const mapWorkflowShare = (
  workflow: Pick<Workflow, 'name' | 'description'>,
  definition: WorkflowDefinitionDocument,
): WorkflowShareResponseDto => ({
  source: definition.source,
  schedule: definition.schedule,
  trigger: definition.trigger,
  name: workflow.name,
  description: workflow.description,
  extra: redactExtra(definition.extra),
  steps: workflowActions(definition.steps).map((step) => mapShareStep(step)),
  ...(needsAdvanced(definition) && {
    tree: mapWorkflowActions(definition.steps, (step) => mapShareStep(step)) as Record<string, unknown>[],
  }),
  ...(definition.layout !== undefined && { layout: definition.layout }),
});

export class WorkflowPreviewResponseDto extends createZodDto(
  z
    .object({
      count: z.int().nonnegative(),
      exampleAssetIds: z.array(z.uuid()),
      /** FL-729: built-in filters were checked on the first matches only, so `count` is a lower bound. */
      partial: z.boolean(),
      /** FL-729: what the dry run did at each step, in definition order. */
      steps: z.array(
        z.object({
          method: z.string(),
          /** `filtered`: a built-in filter, checked; `skipped`: an action, not run; `unchecked`: another plugin's step, assumed to let everything through; `disabled`. */
          result: z.enum(['filtered', 'skipped', 'unchecked', 'disabled']).meta({ id: 'WorkflowPreviewStepResult' }),
          /** Matches still in the run after this step, when the preview checked filters. */
          remaining: z.int().nonnegative().nullable(),
        }),
      ),
      actions: z.array(z.string()),
      evaluatedAt: z.string(),
      issues: z.array(WorkflowIssueSchema),
      /** FL-1970: for typed words, the closeness search would draw in this library; absent when nothing looks like them. */
      suggestedMaxDistance: z.number().min(0).max(2).optional().meta({ format: 'double' }),
      /** FL-1970: with a suggestion, how close nonsense words get to this library; a looser closeness matches anything. */
      loosestMaxDistance: z.number().min(0).max(2).optional().meta({ format: 'double' }),
    })
    .meta({ id: 'WorkflowPreviewResponseDto' }),
) {}
export class WorkflowTestRunResponseDto extends createZodDto(
  z
    .object({
      count: z.int().nonnegative().describe('Photos that match Which photos today'),
      evaluatedAt: z.string(),
      issues: z.array(WorkflowIssueSchema),
      nodes: z
        .array(
          z
            .object({
              id: z.string().describe('The action or block'),
              reached: z.int().nonnegative().describe('Photos that reach it'),
              upTo: z
                .boolean()
                .describe('An earlier step can stop a photo (a filter, a failure), so `reached` is the most it can be'),
              wouldWait: z
                .boolean()
                .describe('A run pauses here (Wait, Ask me first, At most); the test passes straight through'),
              paths: z
                .array(
                  z
                    .object({ id: z.string(), count: z.int().nonnegative().describe('Photos that take this path') })
                    .meta({ id: 'WorkflowTestRunPathDto' }),
                )
                .describe('For a block with paths, the photos on each'),
            })
            .meta({ id: 'WorkflowTestRunNodeDto' }),
        )
        .describe('Every action and block, in definition order'),
    })
    .meta({ id: 'WorkflowTestRunResponseDto' }),
) {}
export class WorkflowApprovalResponseDto extends createZodDto(
  z
    .object({
      id: z.uuid(),
      workflowId: z.uuid(),
      workflowName: z.string(),
      assetId: z.uuid().describe('The photo the automation asks about'),
      askedAt: z.string(),
      answerBy: z.string().describe('When the request gives up waiting for an answer'),
    })
    .meta({ id: 'WorkflowApprovalResponseDto' }),
) {}
export class WorkflowApprovalAnswerDto extends createZodDto(
  z
    .object({ answer: z.enum(['yes', 'no']).meta({ id: 'WorkflowApprovalAnswer' }) })
    .meta({ id: 'WorkflowApprovalAnswerDto' }),
) {}
export class WorkflowWaitingResponseDto extends createZodDto(
  z
    .object({ count: z.int().nonnegative().describe('Photos stopped at a Wait, Ask me first or At most block') })
    .meta({ id: 'WorkflowWaitingResponseDto' }),
) {}
export class WorkflowSuggestionResponseDto extends createZodDto(
  z
    .object({
      templateKey: z.string().describe('The suggested template'),
      count: z.int().nonnegative().describe('How many photos in your library it would help with'),
    })
    .meta({ id: 'WorkflowSuggestionResponseDto' }),
) {}
export class WorkflowSuggestionDismissDto extends createZodDto(
  z
    .object({ templateKey: z.string().min(1).max(300).describe('The template not to suggest again') })
    .meta({ id: 'WorkflowSuggestionDismissDto' }),
) {}
export class WorkflowCapabilitiesDto extends createZodDto(
  z
    .object({
      version: z.int().min(1).max(1),
      sourceFilters: z.boolean(),
      semanticThreshold: z.boolean(),
      rollingDates: z.boolean(),
      assetChanged: z.boolean(),
      schedules: z.boolean(),
      batchRuns: z.boolean(),
      timezone: z.string(),
    })
    .meta({ id: 'WorkflowCapabilitiesDto' }),
) {}
export class WorkflowBatchParamsDto extends createZodDto(z.object({ id: z.uuid(), batchId: z.uuid() })) {}
export class WorkflowBatchResponseDto extends createZodDto(
  z
    .object({
      id: z.uuid(),
      workflowId: z.uuid(),
      status: z.enum(['pending', 'running', 'completed', 'cancelled', 'failed']).meta({ id: 'WorkflowBatchStatus' }),
      reason: z.enum(['manual', 'schedule']).meta({ id: 'WorkflowBatchReason' }),
      createdAt: z.string(),
      updatedAt: z.string(),
      finishedAt: z.string().nullable(),
      total: z.int().nonnegative(),
      completed: z.int().nonnegative(),
      skipped: z.int().nonnegative(),
      failed: z.int().nonnegative(),
      snapshotAt: z.string(),
      error: z.string().nullable(),
    })
    .meta({ id: 'WorkflowBatchResponseDto' }),
) {}
