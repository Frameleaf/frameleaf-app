import { WorkflowTrigger } from '@frameleaf/plugin-sdk';
import { WorkflowIssueCode, WorkflowType } from 'src/enum.js';
import {
  WORKFLOW_LIMITS,
  WorkflowParameterSchema,
  assertWorkflowJson,
  builtInValues,
  choosePath,
  fillValues,
  incompleteStepIssues,
  missingRequiredFields,
  needsAdvanced,
  planWorkflowItems,
  resumeWorkflowItems,
  takenPath,
  toDefinition,
  validateStepConfig,
  waitResumeAt,
  workflowActions,
  workflowIssues,
} from 'src/utils/workflow-definition.js';

describe('workflow definition validation boundaries', () => {
  it.each(['é', '😀'])('limits serialized UTF-8 bytes for %s text', (character) => {
    const value = character.repeat(Math.floor(WORKFLOW_LIMITS.bytes / Buffer.byteLength(character, 'utf8')));
    expect(JSON.stringify(value).length).toBeLessThan(WORKFLOW_LIMITS.bytes);
    expect(() => assertWorkflowJson(value)).toThrow('smaller than 256 KB');
  });

  it('accepts ASCII and Unicode documents at the existing byte limit', () => {
    for (const value of ['a'.repeat(WORKFLOW_LIMITS.bytes - 2), 'é'.repeat((WORKFLOW_LIMITS.bytes - 2) / 2)]) {
      expect(Buffer.byteLength(JSON.stringify(value), 'utf8')).toBe(WORKFLOW_LIMITS.bytes);
      expect(() => assertWorkflowJson(value)).not.toThrow();
    }
  });

  it.each<WorkflowParameterSchema>([
    { type: 'string' },
    { type: 'boolean' },
    { type: 'number' },
    { type: 'integer' },
    { type: 'array', items: { type: 'string' } },
    { type: 'object' },
    { type: 'string', array: true },
    { properties: { name: { type: 'string' } } },
  ])('refuses null for a typed parameter %j', (schema) => {
    expect(validateStepConfig(schema, null)).not.toEqual([]);
  });

  it('reports invalid nested values before a workflow can run', () => {
    const issues = workflowIssues(
      {
        trigger: WorkflowTrigger.AssetCreate,
        steps: [{ id: 'step', method: 'test-plugin#requiredText', config: { url: null }, enabled: true, extra: {} }],
      },
      [
        {
          id: 'method',
          pluginName: 'test-plugin',
          name: 'requiredText',
          types: [WorkflowType.AssetV1],
          schema: { type: 'object', required: ['url'], properties: { url: { type: 'string' } } },
        },
      ],
    );
    expect(issues).toEqual([expect.objectContaining({ step: 0, code: WorkflowIssueCode.ConfigInvalid })]);
  });

  it('counts an empty required list or blank required text as missing (FL-2242)', () => {
    const schema = {
      type: 'object',
      required: ['tags', 'title', 'mode'],
      properties: {
        tags: { type: 'string', array: true, title: 'Tags' },
        title: { type: 'string', title: 'Title' },
        mode: { type: 'string', enum: ['', 'all'] },
      },
    };
    expect(validateStepConfig(schema, { tags: [], title: 'Hi', mode: '' })).toEqual(['Parameters: Tags is required.']);
    expect(validateStepConfig(schema, { tags: ['a'], title: ' ', mode: '' })).toEqual([
      'Parameters: Title is required.',
    ]);
    expect(validateStepConfig(schema, { tags: ['a'], title: 'Hi', mode: '' })).toEqual([]);
  });

  it('retains empty schema, nullable choice and valid nested configuration behavior', () => {
    expect(validateStepConfig({}, null)).toEqual([]);
    expect(validateStepConfig({ enum: [null, 'choice'] }, null)).toEqual([]);
    expect(validateStepConfig({ required: ['name'] }, null)).not.toEqual([]);
    expect(
      validateStepConfig(
        { type: 'object', required: ['url'], properties: { url: { type: 'string' } } },
        { url: 'example' },
      ),
    ).toEqual([]);
  });
});

describe('definition version 2 (FL-1975)', () => {
  const methods = [
    { id: 'm1', name: 'assetArchive', pluginName: 'core', types: [WorkflowType.AssetV1], schema: null },
    {
      id: 'm2',
      name: 'webhook',
      pluginName: 'core',
      types: [WorkflowType.AssetV1, WorkflowType.EventV1],
      schema: null,
    },
  ];
  const favourites = { filter: { isFavorite: { eq: true } } };
  const tree = [
    {
      id: 'split',
      kind: 'split',
      paths: [
        {
          id: 'yes',
          name: 'Favourites',
          source: favourites,
          steps: [{ id: 'a', method: 'core#assetArchive', config: {} }],
        },
        { id: 'no', steps: [] },
      ],
    },
    { id: 'b', method: 'core#webhook', config: {} },
  ];

  it('writes version 2, keeps ids, and lists the actions in order', () => {
    const definition = toDefinition({ trigger: WorkflowTrigger.AssetCreate, steps: [], tree });
    expect(definition.version).toBe(2);
    expect(workflowActions(definition.steps).map(({ id }) => id)).toEqual(['a', 'b']);
    expect(needsAdvanced(definition)).toBe(true);
    expect(workflowIssues(definition, methods)).toEqual([]);
  });

  it('reads a list of actions as a definition that needs no Advanced view', () => {
    const definition = toDefinition({
      trigger: WorkflowTrigger.AssetCreate,
      steps: [{ method: 'core#webhook', config: {} }],
    });
    expect(needsAdvanced(definition)).toBe(false);
  });

  it('keeps an unknown block kind with its fields, and refuses to run it', () => {
    const definition = toDefinition({
      trigger: WorkflowTrigger.AssetCreate,
      steps: [],
      tree: [{ id: 'w', kind: 'teleport', value: '7 days' }],
    });
    expect(definition.steps[0]).toMatchObject({ kind: 'teleport', extra: { value: '7 days' } });
    expect(workflowIssues(definition, methods)[0]?.message).toContain('"teleport"');
  });

  it('refuses a split on an event trigger and a split without an otherwise path', () => {
    const onEvent = toDefinition({ trigger: WorkflowTrigger.CloudBackupFailed, steps: [], tree });
    expect(workflowIssues(onEvent, methods).map(({ message }) => message)).toContain(
      'Blocks only Advanced can show need a trigger about a photo.',
    );
    const lopsided = toDefinition({
      trigger: WorkflowTrigger.AssetCreate,
      steps: [],
      tree: [{ kind: 'split', paths: [{ source: favourites, steps: [] }] }],
    });
    expect(workflowIssues(lopsided, methods)[0]?.message).toBe(
      'If / otherwise needs a condition and an otherwise path.',
    );
  });

  const idsOf = (items: ReturnType<typeof planWorkflowItems>) =>
    items.map((item) => (item.type === 'block' ? item.block.id : item.step.id));

  it('a photo takes the first matching path; one no path takes goes straight on (FL-1975)', async () => {
    const [split] = toDefinition({ trigger: WorkflowTrigger.AssetCreate, steps: [], tree }).steps as any[];
    expect((await choosePath(split, () => Promise.resolve(true)))?.id).toBe('yes');
    expect((await choosePath(split, () => Promise.resolve(false)))?.id).toBe('no');
    const closed = { ...split, paths: split.paths.slice(0, 1) };
    expect(await choosePath(closed, () => Promise.resolve(false))).toBeNull();
  });

  it('an If / otherwise on the answer never asks the photo (FL-1976)', async () => {
    const [split] = toDefinition({ trigger: WorkflowTrigger.AssetCreate, steps: [], tree }).steps as any[];
    const answered = { ...split, config: { on: 'answer' } };
    const matches = vi.fn(() => Promise.resolve(true));
    expect((await choosePath(answered, matches, 'yes'))?.id).toBe('yes');
    expect((await choosePath(answered, matches, 'no'))?.id).toBe('no');
    expect(matches).not.toHaveBeenCalled();
  });

  it('a block with paths is one item, decided when the photo gets there (FL-2008)', () => {
    const definition = toDefinition({ trigger: WorkflowTrigger.AssetCreate, steps: [], tree });
    expect(idsOf(planWorkflowItems(definition.steps))).toEqual(['split', 'b']);
  });

  it('a path taken is kept, unless the block no longer has it (FL-1977)', () => {
    const [split] = toDefinition({ trigger: WorkflowTrigger.AssetCreate, steps: [], tree }).steps as any[];
    expect(takenPath(split, new Map([['split', 'yes']]))?.id).toBe('yes');
    expect(takenPath(split, new Map([['split', null]]))).toBeNull();
    expect(takenPath(split, new Map([['split', 'gone']]))).toBeUndefined();
    expect(takenPath(split, new Map())).toBeUndefined();
  });

  it('If a step fails after a block guards nothing inside that block (FL-1977)', () => {
    const definition = toDefinition({
      trigger: WorkflowTrigger.AssetCreate,
      steps: [],
      tree: [...tree.slice(0, 1), { id: 'e', kind: 'onError', paths: [{ id: 'failed', steps: [] }] }],
    });
    expect(idsOf(planWorkflowItems(definition.steps))).toEqual(['split']);
  });

  it('If a step fails guards the action before it; Remember and Run are kept in order (FL-1977)', () => {
    const definition = toDefinition({
      trigger: WorkflowTrigger.AssetCreate,
      steps: [],
      tree: [
        { id: 'v', kind: 'setVar', config: { name: 'trip', value: '{{city}} {{year}}' } },
        { id: 'a', method: 'core#webhook', config: { url: 'https://example.test/{{trip}}' } },
        {
          id: 'e',
          kind: 'onError',
          config: { retries: 2 },
          paths: [{ id: 'failed', steps: [{ id: 'f', method: 'core#webhook', config: {} }] }],
        },
        { id: 'r', kind: 'run', config: { workflowId: 'other' } },
      ],
    });
    expect(workflowIssues(definition, methods)).toEqual([]);
    const items = planWorkflowItems(definition.steps);
    // the failure path is not part of the normal run
    expect(idsOf(items)).toEqual(['v', 'a', 'r']);
    expect(items[1]).toMatchObject({
      onError: { blockId: 'e', pathId: 'failed', retries: 2, items: [{ step: { id: 'f' } }] },
    });
  });

  it.each([
    [{ kind: 'setVar', config: { name: '9lives', value: 'x' } }, 'needs a name'],
    [{ kind: 'setVar', config: { name: 'year', value: 'x' } }, 'already fills that one in'],
    [{ kind: 'run', config: {} }, 'needs an automation to run'],
    [{ kind: 'onError', config: { retries: 9 }, paths: [{ steps: [] }] }, 'up to 5 times'],
    [{ kind: 'onError', paths: [] }, 'needs one path'],
  ])('refuses the settings of %j (FL-1977)', (block, message) => {
    const definition = toDefinition({ trigger: WorkflowTrigger.AssetCreate, steps: [], tree: [block] });
    expect(workflowIssues(definition, methods)[0]?.message).toContain(message);
  });

  it.each([
    [{ kind: 'wait', config: {} }, 'Wait needs a length'],
    [{ kind: 'wait', config: { minutes: 0 } }, 'Wait needs a length'],
    [{ kind: 'wait', config: { until: '24:00' } }, 'Wait needs a length'],
    [{ kind: 'ask', config: { days: 2 } }, 'Ask me first needs'],
    [{ kind: 'limit', config: { count: 0, per: 'hour' } }, 'At most needs'],
    [{ kind: 'limit', config: { count: 5, per: 'week' } }, 'At most needs'],
    [
      { kind: 'split', config: { on: 'answer' }, paths: [{ source: { filter: {} }, steps: [] }, { steps: [] }] },
      'needs an Ask me first block',
    ],
  ])('refuses the settings of %j (FL-1976)', (block, message) => {
    const definition = toDefinition({ trigger: WorkflowTrigger.AssetCreate, steps: [], tree: [block] });
    expect(workflowIssues(definition, methods)[0]?.message).toContain(message);
  });

  it('refuses an If / otherwise on the answer that comes before its question (FL-1976)', () => {
    const split = {
      kind: 'split',
      config: { on: 'answer' },
      paths: [{ source: { filter: {} }, steps: [] }, { steps: [] }],
    };
    const definition = toDefinition({
      trigger: WorkflowTrigger.AssetCreate,
      steps: [],
      tree: [split, { kind: 'ask', config: { days: 1 }, paths: [] }],
    });
    expect(workflowIssues(definition, methods)[0]?.message).toContain('needs an Ask me first block');
  });

  it('a run that stops carries on from its block, down the paths it took (FL-1976)', () => {
    const step = (id: string) => ({ id, method: 'core#webhook', config: {} });
    const definition = toDefinition({
      trigger: WorkflowTrigger.AssetCreate,
      steps: [],
      tree: [
        {
          id: 'first',
          kind: 'split',
          paths: [
            { id: 'first-yes', source: { filter: {} }, steps: [step('a'), { id: 'ask', kind: 'ask', config: {} }] },
            { id: 'first-no', steps: [] },
          ],
        },
        { id: 'wait', kind: 'wait', config: { until: '18:00' } },
        {
          id: 'answer',
          kind: 'split',
          config: { on: 'answer' },
          paths: [
            { id: 'said-yes', source: { filter: {} }, steps: [step('b')] },
            { id: 'said-no', steps: [step('c')] },
          ],
        },
        step('d'),
        {
          id: 'guard',
          kind: 'onError',
          paths: [{ id: 'failed', steps: [{ id: 'retry', kind: 'wait', config: { minutes: 60 } }, step('e')] }],
        },
        step('f'),
      ],
    });
    expect(workflowIssues(definition, methods)).toEqual([]);
    const ids = (items: Array<{ item: any; afterFailure: boolean }> | undefined) =>
      items?.map(({ item, afterFailure }) => `${item.block?.id ?? item.step.id}${afterFailure ? '!' : ''}`);

    const from = (blockId: string, taken: Array<[string, string | null]>) =>
      resumeWorkflowItems(
        definition.steps,
        new Map(taken),
        (item) => item.type === 'block' && item.block.id === blockId,
        blockId,
      );

    const ask = from('ask', [['first', 'first-yes']]);
    expect(ids(ask?.pending)).toEqual(['ask', 'wait', 'answer', 'd', 'f']);
    expect(ask?.path).toEqual([{ blockId: 'first', pathId: 'first-yes' }]);
    expect(idsOf(ask!.skipped)).toEqual(['first', 'a']);
    // the path that led to the next stop has the answer's path too
    const answer = from('answer', [['first', 'first-no']]);
    expect(ids(answer?.pending)).toEqual(['answer', 'd', 'f']);
    expect(answer?.path).toEqual([{ blockId: 'first', pathId: 'first-no' }]);
    // stopped inside a failure path: the rest of it, then what follows the guarded step
    const retry = from('retry', [
      ['first', 'first-no'],
      ['answer', 'said-yes'],
    ]);
    expect(ids(retry?.pending)).toEqual(['retry!', 'e!', 'f']);
    expect(retry?.path).toEqual([
      { blockId: 'first', pathId: 'first-no' },
      { blockId: 'answer', pathId: 'said-yes' },
      { blockId: 'guard', pathId: 'failed' },
    ]);
    expect(from('gone', [])).toBeUndefined();
    // an If / otherwise put around the stop while the photo waited: its condition was never checked
    expect(from('ask', [])).toBeUndefined();
  });

  it('Wait is over after its minutes, or at its next time of day where the server is (FL-1976)', () => {
    const now = new Date('2026-12-10T17:30:00.000Z');
    expect(waitResumeAt({ minutes: 90 }, now, 'UTC').toISOString()).toBe('2026-12-10T19:00:00.000Z');
    expect(waitResumeAt({ until: '18:00' }, now, 'UTC').toISOString()).toBe('2026-12-10T18:00:00.000Z');
    expect(waitResumeAt({ until: '09:05' }, now, 'UTC').toISOString()).toBe('2026-12-11T09:05:00.000Z');
    // 6 pm in Tokyo is 09:00 UTC
    expect(waitResumeAt({ until: '18:00' }, now, 'Asia/Tokyo').toISOString()).toBe('2026-12-11T09:00:00.000Z');
  });

  it('names a value nothing fills in before the automation is saved turned on (FL-1977)', () => {
    const uses = (trigger: string, text: string) =>
      workflowIssues(
        toDefinition({
          trigger,
          steps: [],
          tree: [
            { kind: 'setVar', config: { name: 'trip', value: '{{place}}' } },
            { method: 'core#webhook', config: { url: text } },
          ],
        }),
        methods,
      ).map(({ message }) => message);
    expect(uses(WorkflowTrigger.AssetCreate, '{{trip}} {{ year }}')).toEqual([]);
    expect(uses(WorkflowTrigger.AssetCreate, '{{tirp}}')[0]).toContain('Nothing fills in {{tirp}}');
    expect(uses(WorkflowTrigger.AssetCreate, '{{album}}')[0]).toContain('added to an album');
    expect(uses(WorkflowTrigger.AssetAddedToAlbum, '{{album}}')).toEqual([]);
  });

  it('fills in the values of a photo, and leaves a name it does not know as written (FL-1977)', () => {
    const values = builtInValues(
      {
        localDateTime: '2026-06-09T18:30:00.000Z',
        exifInfo: { city: 'Lisbon', country: 'Portugal', make: 'Canon', model: 'Canon EOS R6' },
      },
      ['Ada', 'Emma', 'Noah'],
    );
    expect(values).toMatchObject({
      date: '2026-06-09',
      year: '2026',
      month: '06',
      decade: '2020s',
      place: 'Lisbon',
      people: 'Ada, Emma and Noah',
      camera: 'Canon EOS R6',
    });
    expect(values).not.toHaveProperty('album');
    expect(fillValues({ name: '{{place}} {{ year }}', nested: ['{{people}}', 3], other: '{{nope}}' }, values)).toEqual({
      name: 'Lisbon 2026',
      nested: ['Ada, Emma and Noah', 3],
      other: '{{nope}}',
    });
    expect(builtInValues({}, ['Emma', 'Noah']).people).toBe('Emma and Noah');
  });

  it('treats null/undefined values as missing required fields and rejects non-object step configs even when disabled', () => {
    const schema: WorkflowParameterSchema = {
      type: 'object',
      required: ['albumIds'],
      properties: {
        albumIds: { type: 'array', title: 'Albums' },
        albumName: { type: 'string', title: 'Album name' },
      },
    };
    expect(missingRequiredFields(schema, { albumIds: null })).toEqual(['Albums']);
    expect(missingRequiredFields(schema, { albumIds: undefined })).toEqual(['Albums']);
    expect(missingRequiredFields(schema, { albumIds: null, albumName: null })).toEqual(['Albums']);
    expect(missingRequiredFields(schema, { albumIds: null, albumName: 'Trips' })).toEqual([]);

    const stepMethods = [
      {
        id: 'm-albums',
        pluginName: 'core',
        name: 'addToAlbums',
        types: [WorkflowType.AssetV1],
        schema,
      },
      {
        id: 'm-fav',
        pluginName: 'core',
        name: 'favorite',
        types: [WorkflowType.AssetV1],
        schema: { type: 'object', properties: {} },
      },
    ];

    for (const malformedConfig of [[], 'not-an-object', 42, true]) {
      const issues = incompleteStepIssues(
        {
          steps: [
            {
              id: 's1',
              method: 'core#addToAlbums',
              config: malformedConfig as unknown as Record<string, unknown>,
              enabled: true,
              extra: {},
            },
          ],
        },
        stepMethods,
      );
      expect(issues).toEqual([
        {
          step: 0,
          code: WorkflowIssueCode.ConfigInvalid,
          message: 'Step 1 must be an object.',
        },
      ]);
    }

    // Null config on a required-field step reports the missing required field; on a parameterless step it is valid.
    expect(
      incompleteStepIssues(
        {
          steps: [
            { id: 's1', method: 'core#addToAlbums', config: null, enabled: true, extra: {} },
            { id: 's2', method: 'core#favorite', config: null, enabled: true, extra: {} },
          ],
        },
        stepMethods,
      ),
    ).toEqual([
      {
        step: 0,
        code: WorkflowIssueCode.ConfigInvalid,
        message: 'Step 1: Albums is required.',
      },
    ]);
  });
});
