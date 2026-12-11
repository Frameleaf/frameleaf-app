import { WorkflowTrigger } from '@frameleaf/plugin-sdk';
import { createZodDto } from 'nestjs-zod';
import { isDeepStrictEqual } from 'node:util';
import z from 'zod';
import { JsonSchemaSchema } from 'src/dtos/json-schema.dto.js';
import { pluginTemplateGalleryShape } from 'src/dtos/plugin.dto.js';
import { PluginManifestWorkflowTypeSchema } from 'src/enum.js';
import { toDefinition, workflowActions } from 'src/utils/workflow-definition.js';
import { WorkflowScheduleSchema } from 'src/utils/workflow-source.js';

const pluginNameRegex = /^[a-z0-9-]+[a-z0-9]$/;
const semverRegex =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

export const PluginManifestMethodSchemaSchema = JsonSchemaSchema.nullable().optional();

const PluginManifestMethodSchema = z
  .object({
    name: z.string().min(1).describe('Method name'),
    title: z.string().min(1).describe('Method title'),
    description: z.string().min(1).describe('Method description'),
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
    method: z.string().min(1).describe('Step plugin method (pluginName#methodName)'),
    config: z.record(z.string(), z.unknown()).nullable().optional().describe('Step configuration'),
    enabled: z.boolean().optional().describe('Whether the step is enabled'),
  })
  .meta({ id: 'PluginManifestTemplateStepDto' });

const PluginManifestTemplateSchema = z
  .object({
    name: z.string().min(1).describe('Template name (must be unique within the manifest)'),
    title: z.string().min(1).describe('Template title'),
    description: z.string().min(1).describe('Template description'),
    // FL-1972: any trigger, Frameleaf events included; discovery lists those outside the published enum apart
    trigger: z.enum(WorkflowTrigger).describe('Workflow trigger'),
    steps: z.array(PluginManifestTemplateStepSchema).describe('Workflow steps'),
    uiHints: z.array(z.string()).optional().default([]).describe('Ui hints, for example "smart-album"'),
    // FL-1970: the automation gallery fields; a manifest's schedule must already be a valid cron schedule
    ...pluginTemplateGalleryShape,
    schedule: WorkflowScheduleSchema.optional().describe('When a scheduled template runs, as a workflow schedule'),
  })
  .superRefine((template, context) => {
    // FL-1979: a tree must read as a workflow's tree does, and `steps` must be its actions, in order
    if (template.tree) {
      try {
        const actions = workflowActions(
          toDefinition({ trigger: template.trigger, steps: [], tree: template.tree }).steps,
        );
        const same =
          actions.length === template.steps.length &&
          actions.every(
            (action, index) =>
              action.method === template.steps[index].method &&
              isDeepStrictEqual(action.config, template.steps[index].config ?? null),
          );
        if (!same) {
          context.addIssue({
            code: 'custom',
            path: ['steps'],
            message: 'Steps must list the actions of the tree, in order',
          });
        }
      } catch (error) {
        context.addIssue({ code: 'custom', path: ['tree'], message: (error as Error).message });
      }
    }
    const keys = new Set<string>();
    for (const [index, blank] of (template.blanks ?? []).entries()) {
      if (keys.has(blank.key)) {
        context.addIssue({ code: 'custom', path: ['blanks', index, 'key'], message: 'Blank keys must be unique' });
      }
      keys.add(blank.key);
      const [root, step] = blank.path.split('.', 2);
      if (root === 'steps' && Number(step) >= template.steps.length) {
        context.addIssue({ code: 'custom', path: ['blanks', index, 'path'], message: 'The template has no such step' });
      }
      if (root === 'source' && !template.source) {
        context.addIssue({
          code: 'custom',
          path: ['blanks', index, 'path'],
          message: 'The template has no photo conditions to fill in',
        });
      }
    }
  })
  .meta({ id: 'PluginManifestTemplateDto' });

const PluginManifestSchema = z
  .object({
    name: z
      .string()
      .min(1)
      .regex(
        pluginNameRegex,
        'Plugin name must contain only lowercase letters, numbers, and hyphens, and cannot end with a hyphen',
      )
      .describe('Plugin name (lowercase, numbers, hyphens only)'),
    version: z.string().regex(semverRegex).describe('Plugin version (semver)'),
    title: z.string().min(1).describe('Plugin title'),
    description: z.string().min(1).describe('Plugin description'),
    wasmPath: z.string().min(1).describe('WASM file path'),
    author: z.string().min(1).describe('Plugin author'),
    methods: z.array(PluginManifestMethodSchema).optional().default([]).describe('Plugin methods'),
    templates: z
      .array(PluginManifestTemplateSchema)
      .optional()
      .default([])
      .refine((templates) => new Set(templates.map((t) => t.name)).size === templates.length, {
        error: 'Template names must be unique within the manifest',
      })
      .describe('Workflow templates'),
  })
  .meta({ id: 'PluginManifestDto' });

export class PluginManifestDto extends createZodDto(PluginManifestSchema) {}
