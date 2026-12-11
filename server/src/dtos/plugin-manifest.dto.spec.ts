import { PluginManifestDto, PluginManifestMethodSchemaSchema } from 'src/dtos/plugin-manifest.dto.js';

it('keeps missing, null and empty method schemas compatible', () => {
  expect(PluginManifestMethodSchemaSchema.parse(undefined)).toBeUndefined();
  expect(PluginManifestMethodSchemaSchema.parse(null)).toBeNull();
  expect(PluginManifestMethodSchemaSchema.parse({})).toEqual({ type: 'object', precision: 1 });
});

it('preserves nested method schema constraints', () => {
  const schema = {
    type: 'object',
    properties: { count: { type: 'integer', title: 'Count', description: 'Count to process', minimum: 0 } },
    required: ['count'],
  };
  expect(PluginManifestMethodSchemaSchema.parse(schema)).toEqual({
    ...schema,
    precision: 1,
    properties: { count: { ...schema.properties.count, precision: 1 } },
  });
});

it.each([[], 1, 'object', { type: 'invalid' }, { properties: { count: { type: 'number' } } }])(
  'rejects an invalid schema %j',
  (schema) => expect(PluginManifestMethodSchemaSchema.safeParse(schema).success).toBe(false),
);

describe('manifest templates', () => {
  const template = {
    name: 'sample',
    title: 'Sample',
    description: 'A sample template',
    trigger: 'AssetCreate',
    steps: [{ method: 'sample-plugin#assetAddToAlbums', config: { albumIds: [] } }],
  };
  const manifest = (templates: unknown[]) => ({
    name: 'sample-plugin',
    version: '1.0.0',
    title: 'Sample plugin',
    description: 'A sample plugin',
    wasmPath: 'dist/plugin.wasm',
    author: 'Someone',
    templates,
  });
  const extras = {
    icon: 'mdiCellphoneScreenshot',
    categories: ['tidy', 'people'],
    source: { filter: { isScreenshot: { eq: true } } },
    schedule: { cron: '0 2 * * *' },
    blanks: [{ key: 'album', kind: 'album', label: 'Which album', path: 'steps.0.config.albumIds' }],
    suggest: { filter: { isScreenshot: { eq: true } }, minimum: 10 },
  };
  const parse = (templates: unknown[]) => PluginManifestDto.schema.safeParse(manifest(templates));

  it('keeps a template with none of the optional automation fields valid', () => {
    const result = parse([template]);
    expect(result.success).toBe(true);
    expect(result.data?.templates[0]).not.toHaveProperty('icon');
  });

  it('accepts a template with an icon, categories, photos, schedule, blanks and a suggestion', () => {
    const result = parse([{ ...template, ...extras }]);
    expect(result.success).toBe(true);
    expect(result.data?.templates[0]).toMatchObject(extras);
  });

  it('rejects a blank of an unknown kind', () => {
    const blanks = [{ key: 'camera', kind: 'camera', label: 'Which camera', path: 'source.filter.model.like' }];
    expect(parse([{ ...template, blanks }]).success).toBe(false);
  });

  it.each([
    ['an unknown category', { categories: ['gallery'] }],
    ['an invalid schedule', { schedule: { cron: 'every day' } }],
    ['an unknown photo condition', { source: { filter: { colour: 'teal' } } }],
    ['a blank outside the photos and step settings', { blanks: [{ ...extras.blanks[0], path: 'trigger' }] }],
    ['a blank for a step the template does not have', { blanks: [{ ...extras.blanks[0], path: 'steps.3.config.x' }] }],
    ['a blank with an unsafe path', { blanks: [{ ...extras.blanks[0], path: 'steps.0.config.__proto__' }] }],
    ['two blanks with the same key', { blanks: [extras.blanks[0], extras.blanks[0]] }],
    ['a suggestion with no minimum', { suggest: { filter: {} } }],
  ])('rejects %s', (_label, change) => {
    expect(parse([{ ...template, ...change }]).success).toBe(false);
  });

  describe('a template with blocks (FL-1979)', () => {
    const archive = { method: 'sample-plugin#assetArchive', config: { inverse: false } };
    const tree = [
      {
        kind: 'split',
        paths: [
          { source: { filter: { isScreenshot: { eq: true } } }, steps: [archive] },
          { source: null, steps: [template.steps[0]] },
        ],
      },
    ];

    it('accepts a tree whose actions are its steps, in order', () => {
      const result = parse([{ ...template, categories: ['advanced'], steps: [archive, template.steps[0]], tree }]);
      expect(result.success).toBe(true);
      expect(result.data?.templates[0].tree).toEqual(tree);
    });

    it('rejects steps that are not the actions of the tree', () => {
      expect(parse([{ ...template, tree }]).success).toBe(false);
    });

    it('rejects a tree that is not a list of steps', () => {
      expect(parse([{ ...template, steps: [], tree: [{ paths: [] }] }]).success).toBe(false);
    });
  });
});
