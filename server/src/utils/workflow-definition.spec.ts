import { WorkflowTrigger } from '@frameleaf/plugin-sdk';
import { WorkflowIssueCode, WorkflowType } from 'src/enum.js';
import {
  WORKFLOW_LIMITS,
  WorkflowParameterSchema,
  assertWorkflowJson,
  builtInValues,
  fillValues,
  itemsAfterBlock,
  needsAdvanced,
  planWorkflowRun,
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

  it('takes the first matching path, and every photo carries on after the block', async () => {
    const definition = toDefinition({ trigger: WorkflowTrigger.AssetCreate, steps: [], tree });
    const favourite = await planWorkflowRun(definition.steps, () => Promise.resolve(true));
    expect(favourite.actions.map(({ id }) => id)).toEqual(['a', 'b']);
    expect(favourite.path).toEqual([{ blockId: 'split', pathId: 'yes' }]);
    const other = await planWorkflowRun(definition.steps, () => Promise.resolve(false));
    expect(other.actions.map(({ id }) => id)).toEqual(['b']);
    expect(other.path).toEqual([{ blockId: 'split', pathId: 'no' }]);
  });

  it('a retry takes the paths the photo was on instead of checking again (FL-1977)', async () => {
    const definition = toDefinition({ trigger: WorkflowTrigger.AssetCreate, steps: [], tree });
    const matches = vi.fn(() => Promise.resolve(false));
    const retry = await planWorkflowRun(definition.steps, matches, [{ blockId: 'split', pathId: 'yes' }]);
    expect(retry.actions.map(({ id }) => id)).toEqual(['a', 'b']);
    expect(matches).not.toHaveBeenCalled();
  });

  it('a retry decides again at a block that no longer has the path it was on (FL-1977)', async () => {
    const definition = toDefinition({ trigger: WorkflowTrigger.AssetCreate, steps: [], tree });
    const retry = await planWorkflowRun(definition.steps, () => Promise.resolve(false), [
      { blockId: 'split', pathId: 'gone' },
    ]);
    expect(retry.path).toEqual([{ blockId: 'split', pathId: 'no' }]);
  });

  it('If a step fails after a block guards nothing inside that block (FL-1977)', async () => {
    const definition = toDefinition({
      trigger: WorkflowTrigger.AssetCreate,
      steps: [],
      tree: [...tree.slice(0, 1), { id: 'e', kind: 'onError', paths: [{ id: 'failed', steps: [] }] }],
    });
    const plan = await planWorkflowRun(definition.steps, () => Promise.resolve(true));
    expect(plan.items.some((item) => item.type === 'action' && item.onError)).toBe(false);
  });

  it('If a step fails guards the action before it; Remember and Run are kept in order (FL-1977)', async () => {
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
    const plan = await planWorkflowRun(definition.steps, () => Promise.resolve(true));
    expect(plan.items.map((item) => (item.type === 'block' ? item.block.id : item.step.id))).toEqual(['v', 'a', 'r']);
    expect(plan.items[1]).toMatchObject({
      onError: { blockId: 'e', pathId: 'failed', retries: 2, items: [{ step: { id: 'f' } }] },
    });
    // the failure path is not part of the normal run
    expect(plan.actions.map(({ id }) => id)).toEqual(['a']);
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

  it('a run that stops carries on after the block, down paths decided as it resumes (FL-1976)', async () => {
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
    const matches = vi.fn(() => Promise.resolve(true));
    const ids = (items: Array<{ item: any; afterFailure: boolean }> | undefined) =>
      items?.map(({ item, afterFailure }) => `${item.block?.id ?? item.step.id}${afterFailure ? '!' : ''}`);

    const started = await planWorkflowRun(definition.steps, matches);
    const ask = started.items.find((item) => item.type === 'block' && item.block.id === 'ask');
    // the photo had taken one path when it reached Ask me first, and keeps it
    expect(ask).toMatchObject({ decided: 1 });
    expect(started.path.slice(0, 1)).toEqual([{ blockId: 'first', pathId: 'first-yes' }]);

    // answered: the first split is not checked again, the answer picks the path of the second
    matches.mockClear();
    const resumed = await planWorkflowRun(definition.steps, matches, started.path.slice(0, 1), 'yes');
    expect(matches).not.toHaveBeenCalled();
    expect(ids(itemsAfterBlock(resumed.items, 'ask'))).toEqual(['wait', 'b', 'd', 'f']);
    const declined = await planWorkflowRun(definition.steps, matches, started.path.slice(0, 1), 'no');
    expect(ids(itemsAfterBlock(declined.items, 'wait'))).toEqual(['c', 'd', 'f']);
    // stopped inside a failure path: the rest of it, then what follows the guarded step
    expect(ids(itemsAfterBlock(resumed.items, 'retry'))).toEqual(['e!', 'f']);
    expect(itemsAfterBlock(resumed.items, 'gone')).toBeUndefined();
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
});
