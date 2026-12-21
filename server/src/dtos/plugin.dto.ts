import { WorkflowTrigger } from '@frameleaf/plugin-sdk';
import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import { JsonSchemaDto } from 'src/dtos/json-schema.dto.js';
import { type SearchFilter, SearchFilterSchema } from 'src/dtos/search.dto.js';
import { LegacyWorkflowTriggerSchema, WorkflowTriggerSchema, WorkflowType, WorkflowTypeSchema } from 'src/enum.js';
import { WorkflowScheduleInputSchema, type WorkflowSource, WorkflowSourceSchema } from 'src/utils/workflow-source.js';
import { asPluginKey } from 'src/utils/workflow.js';

// ============================================================================
// Template Gallery Constants & Shared Shapes
// ============================================================================

export const PLUGIN_TEMPLATE_CATEGORIES = [
  'tidy',
  'people',
  'sharing',
  'documents',
  'travel',
  'video',
  'memories',
  'work',
  'safety',
  'advanced',
] as const;

export type PluginTemplateCategory = (typeof PLUGIN_TEMPLATE_CATEGORIES)[number];

/**
 * Dotted destination path inside a template (`source.filter.<field>...` or `steps.<index>.config.<field>...`).
 * Alphanumeric path segments prevent prototype-chain traversal when writing user answers.
 */
export const PLUGIN_TEMPLATE_BLANK_PATH = /^(source\.filter|steps\.(0|[1-9]\d{0,2})\.config)(\.[A-Za-z][A-Za-z0-9]*)+$/;

export const PluginTemplateCategorySchema = z
  .enum(PLUGIN_TEMPLATE_CATEGORIES)
  .describe('Gallery category')
  .meta({ id: 'PluginTemplateCategory' });

const PluginTemplateBlankKindSchema = z
  .enum(['person', 'album', 'tag', 'place', 'text', 'user', 'space', 'preset', 'board'])
  .describe(
    'What the person chooses: a person, album, tag, named place, someone with an account here (user), shared space, editing preset or Board (a list of ids), or text',
  )
  .meta({ id: 'PluginTemplateBlankKind' });

export const PluginTemplateBlankSchema = z
  .object({
    key: z.string().min(1).max(100).describe('Blank key (unique within the template)'),
    kind: PluginTemplateBlankKindSchema,
    label: z.string().min(1).describe('What to ask, in plain words'),
    path: z
      .string()
      .regex(PLUGIN_TEMPLATE_BLANK_PATH, 'Choose a path into source.filter or a step config')
      .describe(
        'Where the answer goes: a dotted path into source.filter or steps.<index>.config, for example steps.1.config.albumIds. Ids are written as a list, text as text',
      ),
  })
  .meta({ id: 'PluginManifestTemplateBlankDto' });

export type PluginTemplateBlank = z.infer<typeof PluginTemplateBlankSchema>;

// Response blank kinds are open strings so strict clients remain forward-compatible with new kinds.
const PluginTemplateBlankResponseSchema = PluginTemplateBlankSchema.extend({
  kind: z
    .string()
    .describe(
      'What the person chooses: person, album, tag or place (a list of ids), or text. Treat any other value as text',
    ),
}).meta({ id: 'PluginTemplateBlankDto' });

export const PluginTemplateSuggestSchema = z
  .object({
    filter: SearchFilterSchema.describe('Photos this template would help with today'),
    minimum: z.int().min(1).describe('Suggest the template once at least this many photos match'),
  })
  .meta({ id: 'PluginTemplateSuggestDto' });

/** Optional gallery metadata fields shared between manifest definitions and template API responses. */
export const pluginTemplateGalleryShape = {
  icon: z.string().min(1).max(100).optional().describe('Icon, as an @mdi/js export name such as mdiImageAlbum'),
  categories: z.array(PluginTemplateCategorySchema).optional().describe('Gallery categories'),
  source: WorkflowSourceSchema.optional().describe('Which photos, as a workflow source'),
  schedule: WorkflowScheduleInputSchema.optional().describe('When a scheduled template runs, as a workflow schedule'),
  blanks: z
    .array(PluginTemplateBlankSchema)
    .optional()
    .describe('What the person must choose before the automation can be turned on'),
  suggest: PluginTemplateSuggestSchema.optional().describe('When to suggest this template'),
  tree: z
    .array(z.record(z.string(), z.unknown()))
    .max(100)
    .optional()
    .describe(
      'For a template that needs Advanced: its actions and blocks, as a workflow tree. Build the automation from this instead of steps; a blank path steps.<index> means the action at that position in steps',
    ),
};

// ============================================================================
// Plugin, Method & Template Schemas
// ============================================================================

const PluginSearchSchema = z
  .object({
    id: z.uuidv4().optional().describe('Plugin ID'),
    enabled: z.boolean().optional().describe('Whether the plugin is enabled'),
    name: z.string().optional(),
    version: z.string().optional(),
    title: z.string().optional(),
    description: z.string().optional(),
  })
  .meta({ id: 'PluginSearchDto' });

const PluginMethodSearchSchema = z
  .object({
    id: z.uuidv4().optional().describe('Plugin method ID'),
    enabled: z.boolean().optional().describe('Whether the plugin method is enabled'),
    name: z.string().optional(),
    title: z.string().optional(),
    description: z.string().optional(),
    type: WorkflowTypeSchema.optional().describe('Workflow types'),
    trigger: WorkflowTriggerSchema.optional().describe('Workflow trigger'),
    pluginName: z.string().optional().describe('Plugin name'),
    pluginVersion: z.string().optional().describe('Plugin version'),
  })
  .meta({ id: 'PluginMethodSearchDto' });

const PluginMethodResponseSchema = z
  .object({
    key: z.string().describe('Key'),
    name: z.string().describe('Name'),
    title: z.string().describe('Title'),
    description: z.string().describe('Description'),
    types: z.array(WorkflowTypeSchema).describe('Workflow types'),
    frameleafEvents: z
      .boolean()
      .describe('Whether the method can run on Frameleaf events, such as a finished Studio export (FL-819)'),
    uiHints: z.array(z.string()).describe('Ui hints'),
    schema: z.object().optional(),
    hostFunctions: z.boolean(),
    allowedHosts: z
      .array(z.string())
      .describe('Hosts this method may send requests to; empty when it cannot reach other servers'),
  })
  .meta({ id: 'PluginMethodResponseDto' });

const PluginResponseSchema = z
  .object({
    id: z.uuidv4().describe('Plugin ID'),
    name: z.string().describe('Plugin name'),
    title: z.string().describe('Plugin title'),
    description: z.string().describe('Plugin description'),
    author: z.string().describe('Plugin author'),
    version: z.string().describe('Plugin version'),
    createdAt: z.string().describe('Creation date'),
    updatedAt: z.string().describe('Last update date'),
    methods: z.array(PluginMethodResponseSchema).describe('Plugin methods'),
  })
  .meta({ id: 'PluginResponseDto' });

const PluginTemplateStepResponseSchema = z
  .object({
    method: z.string().describe('Step plugin method'),
    config: z.record(z.string(), z.unknown()).nullable().describe('Step configuration'),
    enabled: z.boolean().optional().describe('Whether the step is enabled'),
  })
  .meta({ id: 'PluginTemplateStepResponseDto' });

export const PluginTemplateResponseSchema = z
  .object({
    key: z.string().describe('Template key (unique across all templates)'),
    title: z.string().describe('Template title'),
    description: z.string().describe('Template description'),
    trigger: WorkflowTriggerSchema.describe('Workflow trigger'),
    steps: z.array(PluginTemplateStepResponseSchema).describe('Workflow steps'),
    uiHints: z.array(z.string()).describe('Ui hints, for example "smart-album"'),
    ...pluginTemplateGalleryShape,
    categories: z
      .array(z.string())
      .optional()
      .describe(`Gallery categories, such as ${PLUGIN_TEMPLATE_CATEGORIES.join(', ')}; ignore any other value`),
    blanks: z
      .array(PluginTemplateBlankResponseSchema)
      .optional()
      .describe('What the person must choose before the automation can be turned on'),
  })
  .meta({ id: 'PluginTemplateResponseDto' });

const LegacyPluginTemplateResponseSchema = PluginTemplateResponseSchema.extend({
  trigger: LegacyWorkflowTriggerSchema,
}).meta({ id: 'LegacyPluginTemplateResponseDto' });

// ============================================================================
// DTO Classes
// ============================================================================

export class PluginSearchDto extends createZodDto(PluginSearchSchema) {}
export class PluginResponseDto extends createZodDto(PluginResponseSchema) {}
export class PluginMethodSearchDto extends createZodDto(PluginMethodSearchSchema) {}
export class PluginMethodResponseDto extends createZodDto(PluginMethodResponseSchema) {}
export class PluginTemplateResponseDto extends createZodDto(PluginTemplateResponseSchema) {}
export class LegacyPluginTemplateResponseDto extends createZodDto(LegacyPluginTemplateResponseSchema) {}

// ============================================================================
// Domain Types & Mappers
// ============================================================================

export type PluginTemplate = {
  name: string;
  title: string;
  description: string;
  trigger: WorkflowTrigger;
  steps: Array<{
    method: string;
    config?: Record<string, unknown> | null;
    enabled?: boolean;
  }>;
  uiHints: string[];
  icon?: string;
  categories?: PluginTemplateCategory[];
  source?: WorkflowSource;
  schedule?: { cron: string };
  blanks?: PluginTemplateBlank[];
  suggest?: { filter: SearchFilter; minimum: number };
  tree?: Record<string, unknown>[];
};

type PluginMethodRecord = {
  pluginName: string;
  name: string;
  title: string;
  description: string;
  types: WorkflowType[];
  schema: JsonSchemaDto | null;
  hostFunctions: boolean;
  allowedHosts?: string[] | null;
  uiHints: string[];
};

type PluginRecord = {
  id: string;
  name: string;
  title: string;
  description: string;
  author: string;
  version: string;
  createdAt: Date;
  updatedAt: Date;
  methods: PluginMethodRecord[];
};

export const mapMethod = (method: PluginMethodRecord): PluginMethodResponseDto => ({
  key: asPluginKey({ pluginName: method.pluginName, name: method.name }),
  name: method.name,
  title: method.title,
  hostFunctions: method.hostFunctions,
  allowedHosts: method.allowedHosts ?? [],
  uiHints: method.uiHints,
  description: method.description,
  // `EventV1` is exposed via `frameleafEvents` rather than the published WorkflowType enum.
  types: method.types.filter((entry) => entry !== WorkflowType.EventV1),
  frameleafEvents: method.types.includes(WorkflowType.EventV1),
  schema: method.schema as any,
});

export function mapPlugin(plugin: PluginRecord): PluginResponseDto {
  return {
    id: plugin.id,
    name: plugin.name,
    title: plugin.title,
    description: plugin.description,
    author: plugin.author,
    version: plugin.version,
    createdAt: plugin.createdAt.toISOString(),
    updatedAt: plugin.updatedAt.toISOString(),
    methods: plugin.methods.map((method) => mapMethod(method)),
  };
}

export const mapTemplate = (plugin: { name: string }, template: PluginTemplate): PluginTemplateResponseDto => {
  const response: PluginTemplateResponseDto = {
    key: asPluginKey({ pluginName: plugin.name, name: template.name }),
    title: template.title,
    description: template.description,
    trigger: template.trigger,
    steps: template.steps.map((step) => ({
      method: step.method,
      config: step.config ?? null,
      enabled: step.enabled,
    })),
    uiHints: template.uiHints ?? [],
  };

  if (template.icon !== undefined) response.icon = template.icon;
  if (template.categories !== undefined) response.categories = template.categories;
  if (template.source !== undefined) response.source = template.source;
  if (template.schedule !== undefined) response.schedule = template.schedule;
  if (template.blanks !== undefined) response.blanks = template.blanks;
  if (template.suggest !== undefined) response.suggest = template.suggest;
  if (template.tree !== undefined) response.tree = template.tree;

  return response;
};
