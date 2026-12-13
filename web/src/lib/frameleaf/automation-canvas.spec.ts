import { addMessages, t } from 'svelte-i18n';
import { get } from 'svelte/store';
import {
  advancedKinds,
  advancedReason,
  canvasPositions,
  COL,
  createBlock,
  ENGLISH_WORDS,
  formatLimit,
  formatWait,
  insertNode,
  layoutCanvas,
  PHOTOS_ID,
  parseLimit,
  parseWait,
  removeNode,
  ROW,
  START_ID,
  testRunCounts,
  testRunDto,
  unitWords,
  valueNames,
  walkTree,
  withCanvasPosition,
  withoutCanvasPosition,
} from '$lib/frameleaf/automation-canvas';
import {
  emptyDraft,
  withDraftTree,
  type WorkflowDraftBlock,
  type WorkflowDraftNode,
  type WorkflowDraftStep,
} from '$lib/frameleaf/workflows';
import en from '../../../../i18n/en.json';

const action = (id: string | undefined, method = 'core#assetArchive'): WorkflowDraftStep => ({
  ...(id && { id }),
  method,
  config: {},
  enabled: true,
  extra: {},
  storedSecrets: [],
});

const path = (id: string, steps: WorkflowDraftNode[] = [], name: string | null = null) => ({
  id,
  name,
  source: { filter: {} },
  steps,
  extra: {},
});

const block = (id: string, kind: string, paths: WorkflowDraftBlock['paths'] = []): WorkflowDraftBlock => ({
  id,
  kind,
  name: null,
  config: {},
  paths,
  extra: {},
});

const layout = (tree: WorkflowDraftNode[], positions = {}) =>
  layoutCanvas(tree, {
    photos: true,
    isFilter: (step) => step.method.includes('Filter'),
    pathLabel: (_, item, index) => item.name ?? `path ${index + 1}`,
    positions,
  });

const at = (graph: ReturnType<typeof layout>, id: string) => {
  const node = graph.nodes.find((item) => item.id === id);
  return node && { col: node.x / COL, row: node.y / ROW };
};

beforeEach(() => addMessages('dev', en));

describe('Wait', () => {
  it('reads a length or a time', () => {
    expect(parseWait('7 days')).toEqual({ minutes: 10_080 });
    expect(parseWait('  2 Hours ')).toEqual({ minutes: 120 });
    expect(parseWait('45min')).toEqual({ minutes: 45 });
    expect(parseWait('1 week')).toEqual({ minutes: 10_080 });
    expect(parseWait('until 6:00 pm')).toEqual({ until: '18:00' });
    expect(parseWait('until 18:00')).toEqual({ until: '18:00' });
    expect(parseWait('12:05 am')).toEqual({ until: '00:05' });
  });

  it('refuses what it cannot read and what the server would refuse', () => {
    for (const text of ['', 'soon', '0 days', '7 fortnights', 'until 25:00', 'until 13 pm', '53 weeks']) {
      expect(parseWait(text), text).toBeUndefined();
    }
    expect(parseWait('52 weeks')).toEqual({ minutes: 524_160 });
    // a count as it is shown, and "until" in two words
    for (const text of ['1,001 minutes', '1.001 minutes', '1 001 minutes', '1\u{A0}001 minutes']) {
      expect(parseWait(text), text).toEqual({ minutes: 1001 });
    }
    const german = { ...ENGLISH_WORDS, until: ['bis', 'bis um'] };
    expect(parseWait('bis um 18:00', german)).toEqual({ until: '18:00' });
    expect(parseWait('bis 18:00', german)).toEqual({ until: '18:00' });
  });

  it('writes the settings back as the text that reads to the same settings', () => {
    const words = unitWords(get(t));
    for (const config of [
      { minutes: 1440 },
      { minutes: 90 },
      { minutes: 120 },
      { minutes: 20_160 },
      { until: '06:30' },
    ]) {
      const text = formatWait(config, get(t), 'en');
      expect(text).not.toBe('');
      expect(parseWait(text, words), text).toEqual(config);
    }
    expect(formatWait({ minutes: 10_080 }, get(t), 'en')).toBe('1 week');
    expect(formatWait({ minutes: 4320 }, get(t), 'en')).toBe('3 days');
    expect(formatWait({}, get(t), 'en')).toBe('');
  });

  it('understands the words of another language, and English with them', () => {
    const polish = { minutes: ['minut'], hours: ['godzinę'], days: ['dni'], weeks: ['tygodnie'], until: ['do'] };
    expect(parseWait('7 dni', polish)).toEqual({ minutes: 10_080 });
    expect(parseWait('do 18:00', polish)).toEqual({ until: '18:00' });
    expect(unitWords(get(t)).days).toContain('day');
  });
});

describe('At most', () => {
  it('reads a number and an hour or a day', () => {
    expect(parseLimit('200 photos an hour')).toEqual({ count: 200, per: 'hour' });
    expect(parseLimit('1,000 a day')).toEqual({ count: 1000, per: 'day' });
    expect(parseLimit('50 per hour')).toEqual({ count: 50, per: 'hour' });
  });

  it('refuses what it cannot read and what the server would refuse', () => {
    for (const text of ['', 'lots an hour', '200', '0 photos a day', '100001 an hour', '5 a week']) {
      expect(parseLimit(text), text).toBeUndefined();
    }
  });

  it('writes the settings back as the text that reads to the same settings', () => {
    const words = unitWords(get(t));
    for (const config of [
      { count: 1, per: 'hour' },
      { count: 50, per: 'hour' },
      { count: 2500, per: 'day' },
    ]) {
      const text = formatLimit(config, get(t));
      expect(parseLimit(text, words), text).toEqual(config);
    }
    expect(formatLimit({ count: 200, per: 'hour' }, get(t))).toBe('200 photos an hour');
    expect(formatLimit({}, get(t))).toBe('');
  });
});

describe('layoutCanvas', () => {
  it('lays Start, Photos and the steps out left to right', () => {
    const graph = layout([action('a'), action(undefined)]);
    expect(graph.nodes.map((node) => node.id)).toEqual([START_ID, PHOTOS_ID, 'a', 'at:1']);
    expect(at(graph, 'a')).toEqual({ col: 2, row: 0 });
    expect(at(graph, 'at:1')).toEqual({ col: 3, row: 0 });
    expect(graph.edges).toEqual([
      { from: START_ID, to: PHOTOS_ID },
      { from: PHOTOS_ID, to: 'a', label: undefined, path: undefined },
      { from: 'a', to: 'at:1', label: undefined, path: undefined },
    ]);
  });

  it('leaves Photos out for an automation an event starts', () => {
    const graph = layoutCanvas([action('a')], { photos: false, isFilter: () => false, pathLabel: () => '' });
    expect(graph.nodes.map((node) => node.id)).toEqual([START_ID, 'a']);
    expect(graph.edges[0]).toMatchObject({ from: START_ID, to: 'a' });
  });

  it('fans a split out one row a path and joins the paths again', () => {
    const graph = layout([
      block('if', 'split', [path('yes', [action('a'), action('b')], 'Yes'), path('no', [action('c')], 'No')]),
      action('end'),
    ]);
    expect(at(graph, 'if')).toEqual({ col: 2, row: 0 });
    expect(at(graph, 'a')).toEqual({ col: 3, row: 0 });
    expect(at(graph, 'b')).toEqual({ col: 4, row: 0 });
    expect(at(graph, 'c')).toEqual({ col: 3, row: 1 });
    // the step after the block sits past its longest path, and both paths lead to it
    expect(at(graph, 'end')).toEqual({ col: 5, row: 0 });
    expect(graph.edges).toContainEqual({ from: 'if', to: 'a', label: 'Yes', path: 'yes' });
    expect(graph.edges).toContainEqual({ from: 'if', to: 'c', label: 'No', path: 'no' });
    expect(graph.edges.filter((edge) => edge.to === 'end').map((edge) => edge.from)).toEqual(['b', 'c']);
    expect(graph.nodes.find((node) => node.id === 'a')?.depth).toBe(1);
  });

  it('gives every path of a switch a row, an empty one too', () => {
    const graph = layout([
      block('sw', 'switch', [path('p1', [action('a')]), path('p2'), path('p3', [action('c')])]),
      action('end'),
    ]);
    expect(at(graph, 'a')).toEqual({ col: 3, row: 0 });
    expect(graph.nodes.find((node) => node.id === 'end:p2')).toMatchObject({ kind: 'end' });
    expect(at(graph, 'c')).toEqual({ col: 3, row: 2 });
    expect(graph.edges).toContainEqual({ from: 'sw', to: 'end:p2', label: 'path 2', path: 'p2' });
    expect(graph.edges.filter((edge) => edge.to === 'end').map((edge) => edge.from)).toEqual(['a', 'end:p2', 'c']);
  });

  it('lets a step that did not fail carry straight on past If a step fails', () => {
    const graph = layout([
      action('a'),
      block('err', 'onError', [{ ...path('failed', [action('tell')], 'Failed'), source: null }]),
      action('next'),
    ]);
    expect(graph.nodes.find((node) => node.id === 'err')?.kind).toBe('branch');
    expect(graph.edges).toContainEqual({ from: 'err', to: 'tell', label: 'Failed', path: 'failed' });
    expect(graph.edges.filter((edge) => edge.to === 'next').map((edge) => edge.from)).toEqual(['tell', 'err']);
  });

  it('tells filters, actions, blocks with paths and blocks without apart', () => {
    const graph = layout([action('f', 'core#assetFileFilter'), action('a'), block('w', 'wait'), block('s', 'split')]);
    expect(graph.nodes.slice(2).map((node) => node.kind)).toEqual(['filter', 'action', 'control', 'branch']);
  });

  it('puts a dragged block where it was left and lays the rest out as before', () => {
    const tree = [action('a'), action('b')];
    const graph = layout(tree, { a: { x: 900, y: 333 }, [START_ID]: { x: 5, y: 7 } });
    expect(graph.nodes.find((node) => node.id === 'a')).toMatchObject({ x: 900, y: 333 });
    expect(graph.nodes.find((node) => node.id === START_ID)).toMatchObject({ x: 5, y: 7 });
    expect(at(graph, 'b')).toEqual({ col: 3, row: 0 });
    expect(graph.width).toBeGreaterThan(900);
  });
});

describe('saved positions', () => {
  it('reads only what is a position', () => {
    expect(canvasPositions({ a: { x: 1, y: 2 }, b: { x: 'no' }, c: null, d: 4 })).toEqual({ a: { x: 1, y: 2 } });
    expect(canvasPositions(undefined)).toEqual({});
    expect(canvasPositions([{ x: 1, y: 2 }])).toEqual({});
  });

  it('writes one into the layout beside what is there, and takes one out', () => {
    const draft = { ...emptyDraft(), layout: { a: { x: 1, y: 2 }, zoom: 0.8 } };
    const moved = withCanvasPosition(draft, 'b', { x: 10.4, y: 20.6 });
    expect(moved.layout).toEqual({ a: { x: 1, y: 2 }, zoom: 0.8, b: { x: 10, y: 21 } });
    expect(withoutCanvasPosition(moved, 'a').layout).toEqual({ zoom: 0.8, b: { x: 10, y: 21 } });
    expect(withoutCanvasPosition(draft, 'missing')).toBe(draft);
    expect(withCanvasPosition(emptyDraft(), 'a', { x: 1, y: 2 }).layout).toEqual({ a: { x: 1, y: 2 } });
  });
});

describe('insertNode and removeNode', () => {
  const tree = [action('a'), block('if', 'split', [path('yes', [action('b')]), path('no')]), action('c')];
  const keys = (nodes: WorkflowDraftNode[]) => walkTree(nodes).map((found) => found.key);
  const added = action('new');

  it('adds at the end when nothing is selected', () => {
    expect(keys(insertNode(tree, null, added))).toEqual(['a', 'if', 'b', 'c', 'new']);
  });

  it('adds at the start after Start or Photos', () => {
    expect(keys(insertNode(tree, START_ID, added))).toEqual(['new', 'a', 'if', 'b', 'c']);
    expect(keys(insertNode(tree, PHOTOS_ID, added))).toEqual(['new', 'a', 'if', 'b', 'c']);
  });

  it('adds after the selected block, inside a path too', () => {
    expect(keys(insertNode(tree, 'a', added))).toEqual(['a', 'new', 'if', 'b', 'c']);
    const inside = insertNode(tree, 'b', added);
    expect((inside[1] as WorkflowDraftBlock).paths[0].steps.map((node) => node.id)).toEqual(['b', 'new']);
  });

  it('adds onto a path of the selected block, or after the block', () => {
    const onNo = insertNode(tree, 'if', added, 1);
    expect((onNo[1] as WorkflowDraftBlock).paths[1].steps).toEqual([added]);
    const first = insertNode(tree, 'if', added, 0);
    expect((first[1] as WorkflowDraftBlock).paths[0].steps.map((node) => node.id)).toEqual(['new', 'b']);
    expect(insertNode(tree, 'if', added).map((node) => node.id)).toEqual(['a', 'if', 'new', 'c']);
  });

  it('finds an action that has no id yet by its place', () => {
    const unsaved = [action(undefined), action(undefined)];
    expect(insertNode(unsaved, 'at:0', added).map((node) => node.id)).toEqual([undefined, 'new', undefined]);
    expect(removeNode(unsaved, 'at:1')).toHaveLength(1);
  });

  it('removes a block, and a block with paths takes them with it', () => {
    expect(keys(removeNode(tree, 'b'))).toEqual(['a', 'if', 'c']);
    expect(keys(removeNode(tree, 'if'))).toEqual(['a', 'c']);
    expect(removeNode(tree, 'missing')).toEqual(tree);
    // the tree given is never changed
    expect(keys(tree)).toEqual(['a', 'if', 'b', 'c']);
  });
});

describe('blocks', () => {
  it('starts each of the eight kinds with settings a save accepts or asks for', () => {
    expect(createBlock('wait')).toMatchObject({ kind: 'wait', config: { minutes: 1440 }, paths: [] });
    expect(createBlock('limit').config).toEqual({ count: 50, per: 'hour' });
    expect(createBlock('ask').config).toEqual({ by: 'notification', days: 3 });
    expect(createBlock('split').paths).toHaveLength(2);
    const onError = createBlock('onError');
    expect(onError.config).toEqual({ retries: 2 });
    expect(onError.paths).toHaveLength(1);
    expect(onError.paths[0]).toMatchObject({ name: 'Failed', source: null });
  });

  it('says why an automation opens in Advanced', () => {
    const tree = [block('1', 'split', [path('p', [block('2', 'wait'), block('3', 'split')])]), block('4', 'mystery')];
    expect(advancedKinds(tree)).toEqual(['split', 'wait', 'mystery']);
    expect(advancedKinds([action('a')])).toEqual([]);
    expect(advancedReason(['split'], get(t), 'en')).toBe('a split');
    expect(advancedReason(['split', 'wait'], get(t), 'en')).toBe('a split and a wait');
    expect(advancedReason(['split', 'wait', 'ask'], get(t), 'en')).toBe('a split, a wait and an approval');
  });

  it('offers the values every photo has, then the ones saved before the block', () => {
    const remember = (id: string, name: string) => ({ ...block(id, 'setVar'), config: { name, value: 'x' } });
    const tree = [remember('1', 'trip'), action('a'), remember('2', 'later')];
    const names = valueNames(tree, 'a', 'AssetCreate');
    expect(names.slice(0, 3)).toEqual(['person', 'place', 'city']);
    expect(names).toContain('trip');
    expect(names).not.toContain('later');
    expect(names).not.toContain('album');
    expect(valueNames(tree, 'a', 'AssetAddedToAlbum')).toContain('album');
  });
});

describe('test run', () => {
  it('sends the tree with every block and path named, and nothing about where blocks sit', () => {
    const tree = [action(undefined), block('if', 'split', [path('yes', [action(undefined)]), path('no')])];
    const draft = { ...withDraftTree(emptyDraft(), tree), layout: { if: { x: 1, y: 2 } } };
    const dto = testRunDto(draft, tree, 'stored') as unknown as {
      tree: Array<{ id: string; paths?: Array<{ id: string; steps: Array<{ id: string }> }> }>;
      steps?: unknown;
      layout?: unknown;
      workflowId?: string;
    };
    expect(dto.workflowId).toBe('stored');
    expect(dto.steps).toBeUndefined();
    expect(dto.layout).toBeUndefined();
    expect(dto.tree.map((node) => node.id)).toEqual(['at:0', 'if']);
    expect(dto.tree[1].paths?.map((item) => item.id)).toEqual(['yes', 'no']);
    expect(dto.tree[1].paths?.[0].steps[0].id).toBe('at:1.0.0');
    // the same automation with a block moved sends the same thing, so moving one does not run it again
    const moved = { ...draft, layout: { if: { x: 500, y: 2 } } };
    expect(JSON.stringify(testRunDto(moved, tree, 'stored'))).toBe(JSON.stringify(dto));
  });

  it('keeps the counts by block and by path', () => {
    const counts = testRunCounts({
      count: 1204,
      nodes: [
        {
          id: 'if',
          reached: 1204,
          upTo: false,
          wouldWait: false,
          paths: [
            { id: 'yes', count: 96 },
            { id: 'no', count: 1108 },
          ],
        },
        { id: 'a', reached: 96, upTo: true, wouldWait: true, paths: [] },
      ],
    });
    expect(counts.count).toBe(1204);
    expect(counts.nodes.get('a')).toEqual({ reached: 96, upTo: true, wouldWait: true });
    expect(counts.paths.get('no')).toEqual({ count: 1108, upTo: false });
  });
});
