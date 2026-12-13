import { WorkflowType, type PluginMethodResponseDto } from '@frameleaf/sdk';
import { fireEvent, screen, waitFor, within } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import {
  draftNodes,
  emptyDraft,
  withDraftTree,
  type WorkflowDraft,
  type WorkflowDraftBlock,
  type WorkflowDraftNode,
  type WorkflowDraftStep,
} from '$lib/frameleaf/workflows';
import { handleError } from '$lib/utils/handle-error';
import { renderWithTooltips } from '$tests/helpers';
import en from '../../../../../../i18n/en.json';
import AutomationCanvas from './AutomationCanvas.svelte';

vi.mock('$lib/utils/handle-error', () => ({ handleError: vi.fn() }));

const method = (name: string, title: string, uiHints: string[] = []): PluginMethodResponseDto => ({
  key: `core#${name}`,
  name,
  title,
  description: '',
  types: [WorkflowType.AssetV1],
  frameleafEvents: false,
  uiHints,
  hostFunctions: false,
  allowedHosts: [],
  schema: { type: 'object', properties: {} },
});
const methods = [
  method('assetFileFilter', 'Filter by file', ['Filter']),
  method('assetArchive', 'Archive'),
  method('assetFavorite', 'Favourite'),
];

const action = (id: string, name = 'assetArchive'): WorkflowDraftStep => ({
  id,
  method: `core#${name}`,
  config: {},
  enabled: true,
  extra: {},
  storedSecrets: [],
});
const block = (
  id: string,
  kind: string,
  config: Record<string, unknown> = {},
  paths: WorkflowDraftBlock['paths'] = [],
): WorkflowDraftBlock => ({ id, kind, name: null, config, paths, extra: {} });
const path = (id: string, steps: WorkflowDraftNode[] = []) => ({
  id,
  name: null,
  source: { filter: {} },
  steps,
  extra: {},
});

/** The canvas being given the draft it just changed. */
let pending: Promise<void> = Promise.resolve();
type Fire = (element: Element, init?: object) => Promise<boolean>;
/** An event, and then the draft it changed going back into the canvas. */
const fire = Object.fromEntries(
  (['click', 'input', 'change', 'keyDown', 'pointerDown', 'pointerMove', 'pointerUp'] as const).map((name) => [
    name,
    async (element: Element, init?: object) => {
      const result = await fireEvent[name](element, init);
      await pending;
      return result;
    },
  ]),
) as Record<'click' | 'input' | 'change' | 'keyDown' | 'pointerDown' | 'pointerMove' | 'pointerUp', Fire>;

/** Renders the canvas over a draft that takes every change, as the editor does. */
const setup = (tree: WorkflowDraftNode[], props: Record<string, unknown> = {}) => {
  const state = { draft: withDraftTree(emptyDraft(), tree) as WorkflowDraft };
  const onChange = vi.fn();
  const all = { draft: state.draft, methods, timezone: 'UTC', onChange, ...props };
  const view = renderWithTooltips(AutomationCanvas, all);
  onChange.mockImplementation((next: WorkflowDraft) => {
    state.draft = next;
    // the wrapper that provides tooltips takes the canvas's properties as one
    pending = view.rerender({ componentProps: { ...all, draft: next } } as never);
  });
  return { state, onChange, tree: () => draftNodes(state.draft) };
};

const node = (name: string | RegExp) => screen.getByRole('button', { name });
const palette = () => within(screen.getByRole('complementary', { name: 'Blocks' }));

beforeEach(() => {
  addMessages('dev', en);
  vi.resetAllMocks();
});

describe('AutomationCanvas', () => {
  it('shows Start, Photos and every block, with the hint while nothing is selected', () => {
    setup([action('a'), block('w', 'wait', { minutes: 1440 })]);
    expect(node(/^Start: /)).toBeInTheDocument();
    expect(node(/^Photos: Which photos/)).toBeInTheDocument();
    expect(node('Action: Archive')).toBeInTheDocument();
    expect(node('Control: Wait, 1 day')).toBeInTheDocument();
    expect(screen.getByText(/Select a block to change it/)).toBeInTheDocument();
    expect(screen.queryByRole('complementary', { name: 'Selected block' })).not.toBeInTheDocument();
  });

  it('opens a new automation on Photos while its "Looks like…" words wait for their closeness', () => {
    const source = { filter: {}, semantic: { query: 'a pet dog or cat', maxDistance: 0.4 } };
    setup([], { draft: { ...emptyDraft(), source } });
    expect(screen.getByRole('complementary', { name: 'Selected block' })).toBeInTheDocument();
  });

  it('lists the blocks in three groups and finds one by name', async () => {
    setup([]);
    expect(palette().getByText('Adds after the selected block.')).toBeInTheDocument();
    expect(
      palette()
        .getAllByRole('heading', { level: 3 })
        .map((heading) => heading.textContent),
    ).toEqual(['Logic', 'Photos', 'Do']);
    for (const name of [
      'If / otherwise',
      'Choose a path',
      'Wait',
      'Ask me first',
      'At most',
      'Remember a value',
      'Run another automation',
      'If a step fails',
      'Filter by file',
      'Archive',
    ]) {
      expect(palette().getByRole('button', { name })).toBeInTheDocument();
    }
    await fire.input(palette().getByRole('searchbox', { name: 'Find a block' }), { target: { value: 'wai' } });
    expect(
      palette()
        .getAllByRole('button')
        .map((button) => button.textContent?.trim())
        .filter(Boolean),
    ).toEqual(['Wait']);
  });

  it('offers no Logic blocks when the automation is not about a photo', () => {
    setup([], { allowBlocks: false, photos: false });
    expect(palette().queryByRole('button', { name: 'Wait' })).not.toBeInTheDocument();
    expect(palette().getByRole('button', { name: 'Archive' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Photos: / })).not.toBeInTheDocument();
  });

  it('adds a block at the end when none is selected, and selects it', async () => {
    const { tree } = setup([action('a')]);
    await fire.click(palette().getByRole('button', { name: 'Favourite' }));
    expect(tree().map((item) => (item as WorkflowDraftStep).method)).toEqual([
      'core#assetArchive',
      'core#assetFavorite',
    ]);
    expect(node('Action: Favourite')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('complementary', { name: 'Selected block' })).toBeInTheDocument();
  });

  it('adds a block after the selected one', async () => {
    const { tree } = setup([action('a'), action('b', 'assetFavorite')]);
    await fire.click(node('Action: Archive'));
    await fire.click(palette().getByRole('button', { name: 'Wait' }));
    expect(tree().map((item) => ('kind' in item ? item.kind : item.id))).toEqual(['a', 'wait', 'b']);
    expect(tree()[1]).toMatchObject({ config: { minutes: 1440 } });
  });

  it('selects a block with Enter', async () => {
    setup([action('a')]);
    await fire.keyDown(node('Action: Archive'), { key: 'Enter' });
    expect(node('Action: Archive')).toHaveAttribute('aria-pressed', 'true');
  });

  it('adds onto the first path of a selected block with paths, or after it when asked', async () => {
    const { tree } = setup([block('if', 'split', {}, [path('yes'), path('no')])]);
    await fire.click(node(/^Logic: If \/ otherwise/));
    await fire.click(palette().getByRole('button', { name: 'Archive' }));
    expect((tree()[0] as WorkflowDraftBlock).paths[0].steps).toHaveLength(1);

    await fire.click(node(/^Logic: If \/ otherwise/));
    await fire.change(screen.getByRole('combobox', { name: 'Add blocks to' }), { target: { value: 'after' } });
    await fire.click(palette().getByRole('button', { name: 'Favourite' }));
    expect(tree()).toHaveLength(2);
    expect(tree()[1]).toMatchObject({ method: 'core#assetFavorite' });
  });

  it('removes the selected block, paths and all, without asking', async () => {
    const { tree } = setup([action('a'), block('if', 'split', {}, [path('yes', [action('b', 'assetFavorite')])])]);
    await fire.click(node(/^Logic: If \/ otherwise/));
    await fire.click(screen.getByRole('button', { name: 'Remove block' }));
    expect(tree().map((item) => item.id)).toEqual(['a']);
    expect(screen.queryByRole('button', { name: 'Action: Favourite' })).not.toBeInTheDocument();
    expect(screen.queryByRole('complementary', { name: 'Selected block' })).not.toBeInTheDocument();
  });

  it('has no Remove block for Start or Photos', async () => {
    setup([action('a')]);
    await fire.click(node(/^Start: /));
    expect(screen.getByRole('complementary', { name: 'Selected block' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Remove block' })).not.toBeInTheDocument();
  });

  it('writes what is typed into Wait as the block settings', async () => {
    const { tree } = setup([block('w', 'wait', { minutes: 1440 })]);
    await fire.click(node(/^Control: Wait/));
    const field = within(screen.getByRole('complementary', { name: 'Selected block' })).getByRole('textbox', {
      name: 'Wait',
    });
    expect(field).toHaveValue('1 day');
    await fire.input(field, { target: { value: '2 hours' } });
    expect(tree()[0]).toMatchObject({ id: 'w', kind: 'wait', config: { minutes: 120 } });
    await fire.input(field, { target: { value: 'until 6:00 pm' } });
    expect((tree()[0] as WorkflowDraftBlock).config).toEqual({ until: '18:00' });
    expect(node('Control: Wait, until 6:00 PM')).toBeInTheDocument();
  });

  it('writes At most, Ask me first and If a step fails as block settings', async () => {
    const { tree } = setup([
      block('l', 'limit', { count: 50, per: 'hour' }),
      block('q', 'ask', { by: 'notification', days: 3 }),
      action('a'),
      block('e', 'onError', { retries: 2 }, [{ ...path('f'), name: 'Failed', source: null }]),
    ]);
    const inspector = () => within(screen.getByRole('complementary', { name: 'Selected block' }));

    await fire.click(node(/^Control: At most/));
    await fire.input(inspector().getByRole('textbox', { name: 'At most' }), {
      target: { value: '200 photos a day' },
    });
    expect((tree()[0] as WorkflowDraftBlock).config).toEqual({ count: 200, per: 'day' });

    await fire.click(node(/^Control: Ask me first/));
    await fire.change(inspector().getByRole('combobox', { name: 'Ask by' }), { target: { value: 'both' } });
    await fire.change(inspector().getByRole('combobox', { name: "If I don't answer in" }), {
      target: { value: '7' },
    });
    expect((tree()[1] as WorkflowDraftBlock).config).toEqual({ by: 'both', days: 7 });

    await fire.click(node(/^Logic: If a step fails/));
    await fire.change(inspector().getByRole('combobox', { name: 'Try again' }), { target: { value: '5' } });
    expect((tree()[3] as WorkflowDraftBlock).config).toEqual({ retries: 5 });
  });

  it('shows what is wrong with the selected block', async () => {
    setup([block('w', 'wait', {})], { problems: [{ blockId: 'w', message: 'Write a length.' }] });
    await fire.click(node(/^Control: Wait/));
    expect(screen.getByText('Write a length.')).toBeInTheDocument();
  });

  it('saves where a block is dragged to in the layout, and Fit keeps it', async () => {
    const { state } = setup([action('a')]);
    const dragged = node('Action: Archive');
    await fire.pointerDown(dragged, { clientX: 100, clientY: 100 });
    await fire.pointerMove(dragged, { clientX: 160, clientY: 130 });
    await fire.pointerUp(dragged, { clientX: 160, clientY: 130 });
    // the block started at column 2 of the automatic layout (480, 0)
    expect(state.draft.layout).toEqual({ a: { x: 540, y: 30 } });
    expect(node('Action: Archive')).toHaveStyle({ left: '540px', top: '30px' });
    await fire.click(screen.getByRole('button', { name: 'Fit' }));
    expect(state.draft.layout).toEqual({ a: { x: 540, y: 30 } });
  });

  it('saves where Start is dragged to as well', async () => {
    const { state } = setup([]);
    const start = node(/^Start: /);
    await fire.pointerDown(start, { clientX: 10, clientY: 10 });
    await fire.pointerMove(start, { clientX: 30, clientY: 50 });
    await fire.pointerUp(start, { clientX: 30, clientY: 50 });
    expect(state.draft.layout).toEqual({ start: { x: 20, y: 40 } });
  });

  it('zooms in and out between 40% and 140%', async () => {
    setup([]);
    const toolbar = within(screen.getByRole('toolbar', { name: 'Canvas' }));
    expect(toolbar.getByText('100%')).toBeInTheDocument();
    await fire.click(toolbar.getByRole('button', { name: 'Zoom out' }));
    expect(toolbar.getByText('90%')).toBeInTheDocument();
    for (let presses = 0; presses < 8; presses++) {
      await fire.click(toolbar.getByRole('button', { name: 'Zoom in' }));
    }
    expect(toolbar.getByText('140%')).toBeInTheDocument();
  });

  describe('test run', () => {
    const answer = {
      evaluatedAt: '2026-12-12T00:00:00.000Z',
      issues: [],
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
        { id: 'a', reached: 96, upTo: true, wouldWait: false, paths: [] },
      ],
    };
    const tree = () => [block('if', 'split', {}, [path('yes', [action('a')]), path('no')])];

    it('shows how many photos reach each block and take each path, and that nothing was changed', async () => {
      sdkMock.testRunWorkflow.mockResolvedValue(answer);
      setup(tree(), { workflowId: 'stored' });
      await fire.click(screen.getByRole('button', { name: 'Test run' }));
      expect(await screen.findByText('1,204 matching photos · nothing was changed')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Hide test run' })).toHaveAttribute('aria-pressed', 'true');

      const sent = sdkMock.testRunWorkflow.mock.calls[0][0].workflowPreviewDto as unknown as Record<string, unknown>;
      expect(sent.workflowId).toBe('stored');
      expect(sent.tree).toMatchObject([{ id: 'if', paths: [{ id: 'yes', steps: [{ id: 'a' }] }, { id: 'no' }] }]);

      expect(within(node(/^Action: Archive/)).getByText('up to 96')).toBeInTheDocument();
      expect(within(node(/^Logic: If \/ otherwise/)).getByText('1,204')).toBeInTheDocument();
      const wires = [...document.querySelectorAll('svg.au-wires text')].map((text) => text.textContent);
      expect(wires).toContain('Yes · 96');
      expect(wires).toContain('No · 1,108');

      await fire.click(node(/^Action: Archive/));
      expect(screen.getByText('In the test run, up to 96 photos reached this block.')).toBeInTheDocument();
      await fire.click(node(/^Logic: If \/ otherwise/));
      expect(screen.getByText('In the test run, 1,204 photos reached this block.')).toBeInTheDocument();

      await fire.click(screen.getByRole('button', { name: 'Hide test run' }));
      expect(screen.queryByText(/nothing was changed/)).not.toBeInTheDocument();
      expect(screen.queryByText(/In the test run/)).not.toBeInTheDocument();
    });

    it('runs again, after a pause, when the automation changes while it shows', async () => {
      vi.useFakeTimers();
      try {
        sdkMock.testRunWorkflow.mockResolvedValue(answer);
        setup(tree());
        await fire.click(screen.getByRole('button', { name: 'Test run' }));
        await vi.advanceTimersByTimeAsync(0);
        expect(sdkMock.testRunWorkflow).toHaveBeenCalledTimes(1);

        await fire.click(palette().getByRole('button', { name: 'Favourite' }));
        await vi.advanceTimersByTimeAsync(399);
        expect(sdkMock.testRunWorkflow).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(sdkMock.testRunWorkflow).toHaveBeenCalledTimes(2);

        // moving a block changes nothing a test run counts
        const dragged = node(/^Action: Archive/);
        await fire.pointerDown(dragged, { clientX: 0, clientY: 0 });
        await fire.pointerMove(dragged, { clientX: 50, clientY: 50 });
        await fire.pointerUp(dragged, { clientX: 50, clientY: 50 });
        await vi.advanceTimersByTimeAsync(1000);
        expect(sdkMock.testRunWorkflow).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('says so and stops showing the test run when it cannot be done', async () => {
      const failure = new Error('no');
      sdkMock.testRunWorkflow.mockRejectedValue(failure);
      setup(tree());
      await fire.click(screen.getByRole('button', { name: 'Test run' }));
      await waitFor(() => expect(handleError).toHaveBeenCalledWith(failure, 'The test run could not be done.'));
      expect(await screen.findByRole('button', { name: 'Test run' })).toHaveAttribute('aria-pressed', 'false');
      expect(screen.queryByText(/nothing was changed/)).not.toBeInTheDocument();
    });
  });
});
