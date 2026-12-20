import { WorkflowTrigger, WorkflowType, type PluginMethodResponseDto, type WorkflowResponseDto } from '@frameleaf/sdk';
import { addMessages } from 'svelte-i18n';
import { beforeAll } from 'vitest';
import en from '$i18n/en.json';
import {
  addSwitchPath,
  buildActionIndexMap,
  createSplitBlock,
  createSwitchBlock,
  hasOtherwisePath,
  reconcileSavedDraftIds,
  removeSwitchPath,
  toggleSwitchOtherwise,
} from '$lib/frameleaf/automation-tree';
import { automationSummary, changesLibraryPhotos } from '$lib/frameleaf/automations';
import {
  countTreeNodes,
  draftFromDocument,
  draftFromWorkflow,
  draftHasBlocks,
  draftToCreateDto,
  draftToDocument,
  draftToUpdateDto,
  emptyDraft,
  exportDocument,
  exportDraft,
  withDraftTree,
  workflowProblems,
  type WorkflowDraftBlock,
  type WorkflowDraftStep,
} from '$lib/frameleaf/workflows';

const method = (name: string, title = name, schema?: Record<string, unknown>): PluginMethodResponseDto => ({
  key: `frameleaf-plugin-core#${name}`,
  name,
  title,
  description: '',
  types: [WorkflowType.AssetV1],
  frameleafEvents: name === 'webhook',
  uiHints: [],
  hostFunctions: false,
  allowedHosts: [],
  schema,
});

const step = (name: string, config: Record<string, unknown> | null = {}, id?: string): WorkflowDraftStep => ({
  ...(id && { id }),
  method: `frameleaf-plugin-core#${name}`,
  config,
  enabled: true,
  extra: {},
  storedSecrets: [],
});

const methods = [
  method('assetArchive', 'Archive'),
  method('assetTrash', 'Move to trash'),
  method('webhook', 'Trigger Webhook', {
    type: 'object',
    properties: { url: { type: 'string', title: 'URL' }, headerValue: { type: 'string' } },
    required: ['url'],
  }),
];
const triggers = [{ trigger: WorkflowTrigger.AssetCreate, types: [WorkflowType.AssetV1] }];
const events = [{ trigger: 'CloudBackupFailed', event: 'cloud.backup.failed' }];

beforeAll(() => addMessages('dev', en));

describe('FL-1975 automation tree helpers & serialization', () => {
  it('builds split and switch blocks and manages switch paths safely', () => {
    const split = createSplitBlock();
    expect(split.kind).toBe('split');
    expect(split.paths).toHaveLength(2);
    expect(split.paths[0].source).toEqual({ filter: {} });
    expect(split.paths[1].source).toBeNull();

    let sw = createSwitchBlock();
    expect(sw.kind).toBe('switch');
    expect(sw.paths).toHaveLength(3);
    expect(hasOtherwisePath(sw)).toBe(true);

    // adding a path inserts before Otherwise
    sw = addSwitchPath(sw);
    expect(sw.paths).toHaveLength(4);
    expect(sw.paths.at(-1)?.source).toBeNull();

    // toggling Otherwise off and back on
    sw = toggleSwitchOtherwise(sw);
    expect(hasOtherwisePath(sw)).toBe(false);
    expect(sw.paths).toHaveLength(3);
    sw = toggleSwitchOtherwise(sw);
    expect(hasOtherwisePath(sw)).toBe(true);
    expect(sw.paths).toHaveLength(4);

    // removing never drops below 2 paths
    sw = removeSwitchPath(sw, 0);
    sw = removeSwitchPath(sw, 0);
    expect(sw.paths).toHaveLength(2);
    expect(removeSwitchPath(sw, 0).paths).toHaveLength(2);
  });

  it('round-trips branching definitions through workflow DTOs, documents and portable exports', () => {
    const split = createSplitBlock();
    split.name = 'Photos vs videos';
    split.paths[0].steps = [step('webhook', { url: 'https://a.test', headerValue: 'Bearer s3cret' }, 'step-1')];
    split.paths[1].steps = [step('assetTrash', {}, 'step-2')];

    const draft = withDraftTree(emptyDraft(), [split]);
    expect(draftHasBlocks(draft)).toBe(true);
    expect(countTreeNodes(draft.tree!)).toBe(3);
    expect(buildActionIndexMap(draft.tree!).get(split.paths[1].steps[0] as WorkflowDraftStep)).toBe(1);
    expect(changesLibraryPhotos(draft, methods)).toBe(true);

    const dto = draftToCreateDto(draft);
    expect(dto.tree).toHaveLength(1);
    expect(dto.steps).toHaveLength(2);

    // portable export strips action ids and credentials inside tree
    const exported = exportDraft(draft);
    expect(JSON.stringify(exported)).not.toContain('s3cret');
    expect(JSON.stringify(exported)).not.toContain('step-1');
    const reimported = draftFromDocument(exported);
    expect(draftHasBlocks(reimported)).toBe(true);
    expect(reimported.steps).toHaveLength(2);

    // document round-trip preserves structure
    const doc = draftToDocument(draft);
    const parsedDoc = draftFromDocument(JSON.stringify(doc), draft);
    expect(draftHasBlocks(parsedDoc)).toBe(true);
    expect(parsedDoc.steps.map((s) => s.method)).toEqual([
      'frameleaf-plugin-core#webhook',
      'frameleaf-plugin-core#assetTrash',
    ]);

    // server exportDocument keeps tree
    const shareExport = exportDocument({
      name: 'Branch',
      description: null,
      trigger: 'AssetCreate',
      extra: {},
      steps: [{ method: 'frameleaf-plugin-core#assetTrash', config: {}, enabled: true, extra: {} }],
      tree: dto.tree as Record<string, unknown>[],
    });
    expect(shareExport.tree).toHaveLength(1);
  });

  it('parses WorkflowResponseDto with tree and sends tree when downgrading back to flat', () => {
    const stored: WorkflowResponseDto = {
      id: '00000000-0000-4000-8000-000000000099',
      name: 'Branched',
      description: null,
      trigger: WorkflowTrigger.AssetCreate,
      enabled: false,
      logging: true,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      extra: {},
      issues: [],
      needsAdvanced: true,
      steps: [
        {
          id: 'step-a',
          method: 'frameleaf-plugin-core#assetArchive',
          config: {},
          enabled: true,
          extra: {},
          storedSecrets: [],
        },
      ],
      tree: [
        {
          id: 'block-1',
          kind: 'split',
          name: null,
          extra: {},
          paths: [
            {
              id: 'path-1',
              name: null,
              source: { filter: { type: { eq: 'VIDEO' } } },
              extra: {},
              steps: [
                {
                  id: 'step-a',
                  method: 'frameleaf-plugin-core#assetArchive',
                  config: {},
                  enabled: true,
                  extra: {},
                  storedSecrets: [],
                },
              ],
            },
            { id: 'path-2', name: null, source: null, extra: {}, steps: [] },
          ],
        },
      ],
    };

    const draft = draftFromWorkflow(stored);
    expect(draftHasBlocks(draft)).toBe(true);
    expect(
      automationSummary(draft, methods, (key: string) => (en as unknown as Record<string, string>)[key] ?? key),
    ).toContain('archive');

    // removing the block yields a flat draft; sending sendTree=true clears needsAdvanced on server
    const flattened = withDraftTree(draft, [step('assetArchive')]);
    expect(draftHasBlocks(flattened)).toBe(false);
    expect(draftToUpdateDto(flattened).tree).toBeUndefined();
    expect(draftToUpdateDto(flattened, { sendTree: true }).tree).toHaveLength(1);
  });

  it('validates block trigger compatibility, shape and unknown block kinds', () => {
    const split = createSplitBlock();
    const draft = withDraftTree(emptyDraft('CloudBackupFailed'), [split]);
    const eventProblems = workflowProblems(draft, methods, triggers, events);
    expect(eventProblems.some((p) => p.message === en.automation_problem_blocks_need_photo_trigger)).toBe(true);

    const unknownBlock: WorkflowDraftBlock = {
      id: 'b-future',
      kind: 'parallel',
      name: null,
      paths: [],
      extra: {},
    };
    const unknownProblems = workflowProblems(withDraftTree(emptyDraft(), [unknownBlock]), methods, triggers);
    expect(unknownProblems).toEqual([
      {
        blockId: 'b-future',
        unavailable: true,
        message: 'This server cannot run the “parallel” block. Its definition is retained.',
      },
    ]);
  });

  it('refuses the block settings the server refuses', () => {
    const block = (kind: string, config: Record<string, unknown>, paths: WorkflowDraftBlock['paths'] = []) => ({
      id: `b-${kind}`,
      kind,
      name: null,
      config,
      paths,
      extra: {},
    });
    const problemsOf = (...nodes: Array<WorkflowDraftBlock | WorkflowDraftStep>) =>
      workflowProblems(withDraftTree(emptyDraft(), nodes), methods, triggers).map(({ message }) => message);
    const failed = [{ id: 'failed', name: null, source: null, steps: [], extra: {} }];
    const answer = { ...createSplitBlock(), id: 'answer', config: { on: 'answer' } };
    answer.paths[0].source = { filter: {} };

    expect(problemsOf(block('wait', { minutes: 5 }))).toEqual([]);
    expect(problemsOf(block('wait', { minutes: 5, until: '18:00' }))).toEqual([en.automation_wait_problem]);
    expect(problemsOf(block('ask', {}))).toEqual([]);
    expect(problemsOf(block('ask', { days: 2 }))).toEqual([en.automation_problem_ask]);
    expect(problemsOf(step('assetArchive'), block('onError', { retries: 5 }, failed))).toEqual([]);
    expect(problemsOf(step('assetArchive'), block('onError', { retries: 6 }, failed))).toEqual([
      en.automation_problem_on_error_retries,
    ]);
    expect(problemsOf(answer)).toEqual([en.automation_problem_split_answer]);
    expect(problemsOf(block('ask', {}), answer)).toEqual([]);
  });

  it('reconciles saved ids inside nested tree nodes', () => {
    const split = createSplitBlock();
    split.paths[0].steps = [step('assetArchive')];
    const current = withDraftTree(emptyDraft(), [split]);

    const freshSplit = createSplitBlock();
    freshSplit.id = split.id;
    freshSplit.paths[0].id = split.paths[0].id;
    freshSplit.paths[0].steps = [step('assetArchive', {}, 'server-step-id')];
    const fresh = withDraftTree(emptyDraft(), [freshSplit]);

    const reconciled = reconcileSavedDraftIds(current, fresh);
    expect(reconciled.steps[0].id).toBe('server-step-id');
  });
});
