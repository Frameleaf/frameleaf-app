import { WorkflowTrigger } from '@frameleaf/plugin-sdk';
import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import { JsonSchemaDto } from 'src/dtos/json-schema.dto.js';
import { type SearchFilter, SearchFilterSchema } from 'src/dtos/search.dto.js';
import { LegacyWorkflowTriggerSchema, WorkflowTriggerSchema, WorkflowType, WorkflowTypeSchema } from 'src/enum.js';
import { WorkflowScheduleInputSchema, type WorkflowSource, WorkflowSourceSchema } from 'src/utils/workflow-source.js';
import { asPluginKey } from 'src/utils/workflow.js';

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
    // TODO fix this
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

// FL-1970: what the automation template gallery shows and asks for. All optional, so a manifest without them stays valid.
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
  // FL-1979: templates that use blocks only Advanced can show
  'advanced',
] as const;
export type PluginTemplateCategory = (typeof PLUGIN_TEMPLATE_CATEGORIES)[number];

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

/**
 * Where a blank's answer goes: a dotted path into the template, either into the photo conditions
 * (`source.filter.<condition>…`, for example `source.filter.personIds.any`) or into a step's settings
 * (`steps.<index>.config.<setting>…`, for example `steps.1.config.albumIds`). Missing objects on the way are
 * created when the answer is written. Letters and digits only, so no path can reach an object prototype.
 */
export const PLUGIN_TEMPLATE_BLANK_PATH = /^(source\.filter|steps\.(0|[1-9]\d{0,2})\.config)(\.[A-Za-z][A-Za-z0-9]*)+$/;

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

/**
 * FL-1970: in responses the category and blank kind are plain text, not closed lists, so a later value
 * does not break a client that reads them strictly; the manifest still checks them against the lists.
 */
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

/** The optional gallery fields, shared by manifest templates and template responses. */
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
  // FL-1979: ordinary JSON, as a workflow's tree is; the manifest checks it, and `steps` lists its actions in order
  tree: z
    .array(z.record(z.string(), z.unknown()))
    .max(100)
    .optional()
    .describe(
      'For a template that needs Advanced: its actions and blocks, as a workflow tree. Build the automation from this instead of steps; a blank path steps.<index> means the action at that position in steps',
    ),
};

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

export class PluginSearchDto extends createZodDto(PluginSearchSchema) {}
export class PluginResponseDto extends createZodDto(PluginResponseSchema) {}
export class PluginMethodSearchDto extends createZodDto(PluginMethodSearchSchema) {}
export class PluginMethodResponseDto extends createZodDto(PluginMethodResponseSchema) {}
export class PluginTemplateResponseDto extends createZodDto(PluginTemplateResponseSchema) {}
export class LegacyPluginTemplateResponseDto extends createZodDto(
  PluginTemplateResponseSchema.extend({ trigger: LegacyWorkflowTriggerSchema }).meta({
    id: 'LegacyPluginTemplateResponseDto',
  }),
) {}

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

export const mapTemplate = (plugin: { name: string }, template: PluginTemplate): PluginTemplateResponseDto => {
  return {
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
    // FL-1970: only the gallery fields the template has, so older templates read exactly as before
    ...(template.icon !== undefined && { icon: template.icon }),
    ...(template.categories !== undefined && { categories: template.categories }),
    ...(template.source !== undefined && { source: template.source }),
    ...(template.schedule !== undefined && { schedule: template.schedule }),
    ...(template.blanks !== undefined && { blanks: template.blanks }),
    ...(template.suggest !== undefined && { suggest: template.suggest }),
    ...(template.tree !== undefined && { tree: template.tree }),
  };
};

type Plugin = {
  id: string;
  name: string;
  title: string;
  description: string;
  author: string;
  version: string;
  createdAt: Date;
  updatedAt: Date;
  methods: PluginMethod[];
};

type PluginMethod = {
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

export function mapPlugin(plugin: Plugin): PluginResponseDto {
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

export const mapMethod = (method: PluginMethod): PluginMethodResponseDto => {
  return {
    key: asPluginKey({ pluginName: method.pluginName, name: method.name }),
    name: method.name,
    title: method.title,
    hostFunctions: method.hostFunctions,
    allowedHosts: method.allowedHosts ?? [],
    uiHints: method.uiHints,
    description: method.description,
    // FL-819: `EventV1` is not in the published enum; it is reported as `frameleafEvents`
    types: method.types.filter((type) => type !== WorkflowType.EventV1),
    frameleafEvents: method.types.includes(WorkflowType.EventV1),
    schema: method.schema as any,
  };
};
