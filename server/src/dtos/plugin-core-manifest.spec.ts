import { WorkflowTrigger } from '@frameleaf/plugin-sdk';
import { readFileSync } from 'node:fs';
import { PluginManifestDto } from 'src/dtos/plugin-manifest.dto.js';
import { PLUGIN_TEMPLATE_CATEGORIES } from 'src/dtos/plugin.dto.js';
import { SearchFilterSchema } from 'src/dtos/search.dto.js';
import { WorkflowType } from 'src/enum.js';
import {
  type WorkflowMethodDefinition,
  toDefinition,
  workflowActions,
  workflowIssues,
} from 'src/utils/workflow-definition.js';

// FL-1970: the automation templates the core plugin ships must open, fill in and run with no further input.
type Step = { method: string; config?: Record<string, unknown> | null };
type Blank = { key: string; kind: string; label: string; path: string };
type Template = {
  name: string;
  trigger: WorkflowTrigger;
  steps: Step[];
  categories?: string[];
  source?: { filter: Record<string, unknown> };
  schedule?: { cron: string };
  blanks?: Blank[];
  tree?: Record<string, unknown>[];
};
type Method = {
  name: string;
  types: WorkflowType[];
  schema?: { properties?: Record<string, unknown>; required?: string[] };
};

const raw = JSON.parse(
  readFileSync(new URL('../../../packages/plugin-core/manifest.json', import.meta.url), 'utf8'),
) as {
  name: string;
  methods: Method[];
  templates: Template[];
};
const methods = new Map(raw.methods.map((method) => [`${raw.name}#${method.name}`, method]));
const definitions: WorkflowMethodDefinition[] = raw.methods.map((method) => ({
  id: method.name,
  name: method.name,
  pluginName: raw.name,
  types: method.types,
  schema: (method.schema ?? null) as WorkflowMethodDefinition['schema'],
}));
const filterFields = new Set(Object.keys(SearchFilterSchema.shape));

/** Why `path` is not a place in `template` an answer can go, or undefined when it is. */
const blankProblem = (template: Template, path: string): string | undefined => {
  const [root, second, third] = path.split('.', 3);
  if (root === 'source') {
    if (second !== 'filter' || !template.source?.filter) return 'the template has no photo conditions';
    return filterFields.has(third) ? undefined : `${third} is not a photo condition`;
  }
  const step = template.steps[Number(second)];
  if (root !== 'steps' || !step) return 'no such step';
  if (third !== 'config') return 'answers go in step settings';
  const key = path.split('.', 4)[3];
  if (!Object.hasOwn(methods.get(step.method)?.schema?.properties ?? {}, key)) return `${key} is not a step setting`;
  return Object.hasOwn(step.config ?? {}, key) ? undefined : `the step has no ${key} setting to fill in`;
};

const sampleAnswer = (kind: string) => (kind === 'text' ? 'https://example.com/hook' : [crypto.randomUUID()]);

const fill = (template: Template): Template => {
  const copy = structuredClone(template);
  for (const blank of copy.blanks ?? []) {
    const keys = blank.path.split('.');
    let cursor = copy as unknown as Record<string, unknown>;
    for (const key of keys.slice(0, -1)) {
      cursor[key] ??= {};
      cursor = cursor[key] as Record<string, unknown>;
    }
    cursor[keys.at(-1)!] = sampleAnswer(blank.kind);
  }
  return copy;
};

/** The issues of a template's photo conditions once its blanks are answered (none when it has no conditions). */
const filledFilterIssues = (template: Template) => {
  const filter = fill(template).source?.filter;
  return filter === undefined ? [] : (SearchFilterSchema.safeParse(filter).error?.issues ?? []);
};

/**
 * FL-1979: the definition a template becomes once its blanks are answered. A template with a tree is built from
 * it, each action of the tree taking the answered settings of the step at its position.
 */
const filledDefinition = (template: Template) => {
  const filled = fill(template);
  if (!filled.tree) return filled;
  const definition = toDefinition({ ...filled, steps: [], tree: filled.tree });
  for (const [index, action] of workflowActions(definition.steps).entries()) {
    action.config = filled.steps[index].config ?? null;
  }
  return definition;
};

const isEmpty = (value: unknown) => value === '' || (Array.isArray(value) && value.length === 0);

describe('core plugin manifest', () => {
  it('is a valid manifest', () => {
    const result = PluginManifestDto.schema.safeParse(raw);
    expect(result.error?.issues ?? []).toEqual([]);
  });

  it('ships about a hundred templates, 16 of them Advanced', () => {
    expect(raw.templates.length).toBeGreaterThanOrEqual(95);
    expect(raw.templates.filter((template) => template.tree)).toHaveLength(16);
  });

  it('marks exactly the templates with blocks as Advanced', () => {
    for (const template of raw.templates) {
      expect(template.categories?.includes('advanced'), template.name).toBe(!!template.tree);
    }
  });

  it('keeps the four original templates', () => {
    expect(raw.templates.map(({ name }) => name)).toEqual(
      expect.arrayContaining([
        'screenshots-smart-album',
        'missing-timezone-smart-album',
        'screenshots-collection-smart-album',
        'location-smart-album',
      ]),
    );
  });

  it('names only icons the web gallery can draw', () => {
    // the gallery maps icon names through an explicit lookup; any other name falls back to the automation icon
    const source = readFileSync(
      new URL('../../../web/src/lib/components/frameleaf/automations/AutomationTemplates.svelte', import.meta.url),
      'utf8',
    );
    const lookup = /const ICONS: Record<string, string> = \{([^}]*)\}/.exec(source)?.[1] ?? '';
    const known = new Set(lookup.split(',').map((name) => name.trim()));
    for (const { name, icon } of raw.templates as Array<Template & { icon?: string }>) {
      expect(icon, name).toBeDefined();
      expect(known, `${name}: ${icon}`).toContain(icon);
    }
  });

  it('gives every template its own icon', () => {
    const icons = raw.templates.map((template) => (template as Template & { icon?: string }).icon);
    expect(new Set(icons).size).toBe(icons.length);
  });

  it('gives every template a category', () => {
    for (const template of raw.templates) {
      expect(template.categories?.length, template.name).toBeGreaterThan(0);
    }
  });

  it('never says "asset" in anything a person reads', () => {
    const visible: string[] = [];
    const collect = (value: unknown, key?: string) => {
      if (typeof value === 'string' && key && ['title', 'description', 'label'].includes(key)) visible.push(value);
      else if (value && typeof value === 'object') {
        for (const [childKey, child] of Object.entries(value)) collect(child, Array.isArray(value) ? key : childKey);
      }
    };
    collect(raw.methods);
    collect(raw.templates);
    expect(visible.filter((text) => /\basset/i.test(text))).toEqual([]);
  });

  it('gives every template a unique name', () => {
    const names = raw.templates.map(({ name }) => name);
    expect(new Set(names).size).toBe(names.length);
  });

  describe('the answered photo conditions check', () => {
    const base: Template = { name: 'check', trigger: WorkflowTrigger.AssetCreate, steps: [], source: { filter: {} } };
    const blank = (kind: string, path: string): Template => ({
      ...base,
      blanks: [{ key: 'k', kind, label: 'L', path }],
    });

    it.each([
      ['a place list at the condition itself', blank('place', 'source.filter.namedPlaceIds')],
      ['text at the condition itself', blank('text', 'source.filter.model')],
      ['a tag list where text belongs', blank('tag', 'source.filter.model.like')],
      ['text where a list of ids belongs', blank('text', 'source.filter.personIds.any')],
      ['an unknown sub-key', blank('person', 'source.filter.personIds.some')],
    ])('fails %s', (_label, template) => {
      expect(filledFilterIssues(template)).not.toEqual([]);
    });

    it.each([
      ['a place list', blank('place', 'source.filter.namedPlaceIds.any')],
      ['camera text', blank('text', 'source.filter.model.like')],
    ])('passes %s', (_label, template) => {
      expect(filledFilterIssues(template)).toEqual([]);
    });
  });

  describe.each(raw.templates.map((template) => [template.name, template] as const))('%s', (_name, template) => {
    it('only uses methods this manifest has', () => {
      for (const step of template.steps) {
        expect(methods.has(step.method), step.method).toBe(true);
      }
    });

    it('says what it does, not only which photos', () => {
      const description = (template as Template & { description: string }).description;
      // a description that states only the condition reads "Taken with…", "Pictures…", "Video…"
      expect(description).toMatch(
        /^(Adds|Archives|Marks|Sends|Every|Stacks|Moves|Writes|Takes|Tells|Shares|Emails|Notifies|Sets|Fixes|Applies|Exports|Backs|Tags|Starts|Asks|Sorts) /,
      );
      for (const step of template.steps) {
        const albumName = step.config?.albumName;
        // an album named from the photo ({{city}} {{year}}) is described in words instead
        if (typeof albumName === 'string' && albumName !== '' && !albumName.includes('{{')) {
          expect(description).toContain(`an album called ${albumName}`);
        }
      }
    });

    it('only uses known categories', () => {
      for (const category of template.categories ?? []) {
        expect(PLUGIN_TEMPLATE_CATEGORIES).toContain(category);
      }
    });

    it('puts every blank somewhere the template has', () => {
      for (const blank of template.blanks ?? []) {
        expect(blankProblem(template, blank.path), blank.path).toBeUndefined();
      }
    });

    it('asks for every setting it leaves empty', () => {
      const asked = new Set((template.blanks ?? []).map(({ path }) => path));
      for (const [index, step] of template.steps.entries()) {
        const config = step.config ?? {};
        for (const key of methods.get(step.method)?.schema?.required ?? []) {
          const albumByName = key === 'albumIds' && typeof config.albumName === 'string' && config.albumName !== '';
          if (isEmpty(config[key]) && !albumByName) {
            expect(asked, `steps.${index}.config.${key}`).toContain(`steps.${index}.config.${key}`);
          }
        }
      }
    });

    it('has photo conditions that are a valid search filter once its blanks are answered', () => {
      expect(filledFilterIssues(template)).toEqual([]);
    });

    it('can be turned on once its blanks are answered', () => {
      expect(workflowIssues(filledDefinition(template) as never, definitions)).toEqual([]);
    });

    it('moves photos to the Trash only after asking first when it is Advanced', () => {
      const trashes = template.steps.some((step) => step.method.endsWith('#assetTrash'));
      if (template.tree && trashes) {
        expect(template.tree[0]?.kind).toBe('ask');
      }
    });

    it('does nothing to a photo after moving it to Locked, where automations do not reach it', () => {
      type Node = { method?: string; paths?: Array<{ steps: Node[] }> };
      const sequences = (nodes: Node[]): Node[][] => [
        nodes,
        ...nodes.flatMap((node) => (node.paths ?? []).flatMap((path) => sequences(path.steps))),
      ];
      for (const nodes of sequences((template.tree ?? template.steps) as Node[])) {
        const lock = nodes.findIndex((node) => node.method?.endsWith('#assetLock'));
        expect([-1, nodes.length - 1]).toContain(lock);
      }
    });

    it('never runs another automation, which a template cannot name', () => {
      expect(JSON.stringify(template.tree ?? [])).not.toContain('"run"');
    });
  });
});
