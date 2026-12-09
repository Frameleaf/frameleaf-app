import { WorkflowTrigger } from '@frameleaf/plugin-sdk';
import { WorkflowIssueCode, WorkflowType } from 'src/enum.js';
import {
  WORKFLOW_LIMITS,
  WorkflowParameterSchema,
  assertWorkflowJson,
  needsAdvanced,
  planWorkflowRun,
  toDefinition,
  validateStepConfig,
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
      tree: [{ id: 'w', kind: 'wait', value: '7 days' }],
    });
    expect(definition.steps[0]).toMatchObject({ kind: 'wait', extra: { value: '7 days' } });
    expect(workflowIssues(definition, methods)[0]?.message).toContain('"wait"');
  });

  it('refuses a split on an event trigger and a split without an otherwise path', () => {
    const onEvent = toDefinition({ trigger: WorkflowTrigger.CloudBackupFailed, steps: [], tree });
    expect(workflowIssues(onEvent, methods).map(({ message }) => message)).toContain(
      'If / otherwise and Choose a path need a trigger about a photo.',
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
});
