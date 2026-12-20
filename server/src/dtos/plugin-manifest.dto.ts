import { WorkflowTrigger } from '@frameleaf/plugin-sdk';
import { createZodDto } from 'nestjs-zod';
import { isDeepStrictEqual } from 'node:util';
import z from 'zod';
import { JsonSchemaSchema } from 'src/dtos/json-schema.dto.js';
import { pluginTemplateGalleryShape } from 'src/dtos/plugin.dto.js';
import { PluginManifestWorkflowTypeSchema } from 'src/enum.js';
import { toDefinition, workflowActions } from 'src/utils/workflow-definition.js';
import { WorkflowScheduleSchema } from 'src/utils/workflow-source.js';

// ============================================================================
// Validation Constants & Helpers
// ============================================================================

const PLUGIN_NAME_PATTERN = /^[a-z0-9-]+[a-z0-9]$/;
const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

const nonEmptyText = (description: string) => z.string().min(1).describe(description);

// ============================================================================
// Method & Template Manifest Schemas
// ============================================================================

export const PluginManifestMethodSchemaSchema = JsonSchemaSchema.nullable().optional();

const PluginManifestMethodSchema = z
  .object({
    name: nonEmptyText('Method name'),
    title: nonEmptyText('Method title'),
    description: nonEmptyText('Method description'),
    types: z.array(PluginManifestWorkflowTypeSchema).min(1).describe('Workflow type'),
    hostFunctions: z.boolean().optional().default(false).describe('Method uses host functions'),
    allowedHosts: z
      .array(z.string())
      .optional()
      .default([])
      .describe('Hostnames the method can access (use * for wildcards)'),
    schema: PluginManifestMethodSchemaSchema.describe('Schema'),
    uiHints: z.array(z.string()).optional().describe('Ui hints, for example "filter"'),
  })
  .meta({ id: 'PluginManifestMethodDto' });

const PluginManifestTemplateStepSchema = z
  .object({
    method: nonEmptyText('Step plugin method (pluginName#methodName)'),
    config: z.record(z.string(), z.unknown()).nullable().optional().describe('Step configuration'),
    enabled: z.boolean().optional().describe('Whether the step is enabled'),
  })
  .meta({ id: 'PluginManifestTemplateStepDto' });

const PluginManifestTemplateBaseSchema = z.object({
  name: nonEmptyText('Template name (must be unique within the manifest)'),
  title: nonEmptyText('Template title'),
  description: nonEmptyText('Template description'),
  trigger: z.enum(WorkflowTrigger).describe('Workflow trigger'),
  steps: z.array(PluginManifestTemplateStepSchema).describe('Workflow steps'),
  uiHints: z.array(z.string()).optional().default([]).describe('Ui hints, for example "smart-album"'),
  ...pluginTemplateGalleryShape,
  schedule: WorkflowScheduleSchema.optional().describe('When a scheduled template runs, as a workflow schedule'),
});

type ManifestTemplateInput = z.infer<typeof PluginManifestTemplateBaseSchema>;

function validateTemplateTree(template: ManifestTemplateInput, ctx: z.RefinementCtx) {
  if (!template.tree) {
    return;
  }

  try {
    const parsedActions = workflowActions(
      toDefinition({ trigger: template.trigger, steps: [], tree: template.tree }).steps,
    );
    const matchesOrder =
      parsedActions.length === template.steps.length &&
      parsedActions.every(
        (action, idx) =>
          action.method === template.steps[idx].method &&
          isDeepStrictEqual(action.config, template.steps[idx].config ?? null),
      );
    if (!matchesOrder) {
      ctx.addIssue({
        code: 'custom',
        path: ['steps'],
        message: 'Steps must list the actions of the tree, in order',
      });
    }
  } catch (error) {
    ctx.addIssue({
      code: 'custom',
      path: ['tree'],
      message: (error as Error).message,
    });
  }
}

function validateTemplateBlanks(template: ManifestTemplateInput, ctx: z.RefinementCtx) {
  const seenKeys = new Set<string>();
  for (const [idx, blank] of (template.blanks ?? []).entries()) {
    if (seenKeys.has(blank.key)) {
      ctx.addIssue({
        code: 'custom',
        path: ['blanks', idx, 'key'],
        message: 'Blank keys must be unique',
      });
    }
    seenKeys.add(blank.key);

    const [section, stepSegment] = blank.path.split('.', 2);
    if (section === 'steps' && Number(stepSegment) >= template.steps.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['blanks', idx, 'path'],
        message: 'The template has no such step',
      });
    }
    if (section === 'source' && !template.source) {
      ctx.addIssue({
        code: 'custom',
        path: ['blanks', idx, 'path'],
        message: 'The template has no photo conditions to fill in',
      });
    }
  }
}

const PluginManifestTemplateSchema = PluginManifestTemplateBaseSchema.superRefine((template, ctx) => {
  validateTemplateTree(template, ctx);
  validateTemplateBlanks(template, ctx);
}).meta({ id: 'PluginManifestTemplateDto' });

// ============================================================================
// Top-Level Manifest Schema & DTO
// ============================================================================

const PluginManifestSchema = z
  .object({
    name: z
      .string()
      .min(1)
      .regex(
        PLUGIN_NAME_PATTERN,
        'Plugin name must contain only lowercase letters, numbers, and hyphens, and cannot end with a hyphen',
      )
      .describe('Plugin name (lowercase, numbers, hyphens only)'),
    version: z.string().regex(SEMVER_PATTERN).describe('Plugin version (semver)'),
    title: nonEmptyText('Plugin title'),
    description: nonEmptyText('Plugin description'),
    wasmPath: nonEmptyText('WASM file path'),
    author: nonEmptyText('Plugin author'),
    methods: z.array(PluginManifestMethodSchema).optional().default([]).describe('Plugin methods'),
    templates: z
      .array(PluginManifestTemplateSchema)
      .optional()
      .default([])
      .refine((templates) => new Set(templates.map((item) => item.name)).size === templates.length, {
        error: 'Template names must be unique within the manifest',
      })
      .describe('Workflow templates'),
  })
  .meta({ id: 'PluginManifestDto' });

export class PluginManifestDto extends createZodDto(PluginManifestSchema) {}
