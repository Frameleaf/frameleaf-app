import { WorkflowType, type PluginMethodResponseDto } from '@frameleaf/sdk';
import { fireEvent, render, screen, within } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { emptyDraft, type WorkflowDraft, type WorkflowDraftStep } from '$lib/frameleaf/workflows';
import en from '../../../../../../i18n/en.json';
import AutomationActions from './AutomationActions.svelte';

const EMPTY_SCHEMA: Record<string, unknown> = { type: 'object', properties: {} };

const method = (
  name: string,
  title: string,
  uiHints: string[] = [],
  schema: Record<string, unknown> = EMPTY_SCHEMA,
): PluginMethodResponseDto => ({
  key: `core#${name}`,
  name,
  title,
  description: '',
  types: [WorkflowType.AssetV1],
  frameleafEvents: false,
  uiHints,
  hostFunctions: false,
  allowedHosts: [],
  schema,
});

const methods = [
  method('assetFileFilter', 'Filter by file', ['Filter']),
  method('assetArchive', 'Archive', [], {
    type: 'object',
    properties: { reason: { type: 'string', default: 'tidy' } },
  }),
  method('assetFavorite', 'Favorite'),
];

const step = (key: string, n: number, extra: Partial<WorkflowDraftStep> = {}): WorkflowDraftStep => ({
  id: `00000000-0000-4000-8000-00000000006${n}`,
  method: key,
  config: {},
  enabled: n !== 2,
  extra: { note: `kept ${n}` },
  storedSecrets: ['token'],
  ...extra,
});

const setup = (steps: WorkflowDraftStep[]) => {
  const draft: WorkflowDraft = { ...emptyDraft(), steps };
  const onChange = vi.fn();
  render(AutomationActions, { draft, methods, onChange });
  return { draft, onChange };
};

beforeEach(() => {
  addMessages('dev', en);
  Element.prototype.scrollIntoView ??= () => {};
});

describe('AutomationActions', () => {
  it('lists only the actions, in order, by title', () => {
    setup([step('core#assetFileFilter', 1), step('core#assetFavorite', 2), step('core#assetArchive', 3)]);
    const items = screen.getAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent('Favorite');
    expect(items[1]).toHaveTextContent('Archive');
    expect(screen.queryByText('Filter by file')).not.toBeInTheDocument();
    expect(screen.queryByText(/core#/)).not.toBeInTheDocument();
  });

  it('adds a picked action with its default settings', async () => {
    const { draft, onChange } = setup([step('core#assetFileFilter', 1)]);
    await fireEvent.click(screen.getByRole('button', { name: 'Add an action' }));
    const picker = screen.getByRole('group', { name: 'Add an action' });
    expect(within(picker).queryByRole('button', { name: /Filter by file/ })).not.toBeInTheDocument();
    await fireEvent.click(within(picker).getByRole('button', { name: /Archive/ }));
    const next = onChange.mock.calls[0][0] as WorkflowDraft;
    expect(next.steps).toHaveLength(2);
    expect(next.steps[0]).toBe(draft.steps[0]);
    expect(next.steps[1]).toEqual({
      method: 'core#assetArchive',
      config: { reason: 'tidy' },
      enabled: true,
      extra: {},
      storedSecrets: [],
    });
  });

  it('puts the cursor in the search field when the picker opens and filters by it', async () => {
    setup([]);
    await fireEvent.click(screen.getByRole('button', { name: 'Add an action' }));
    const search = screen.getByRole('searchbox', { name: 'Search actions' });
    await vi.waitFor(() => expect(search).toHaveFocus());
    await fireEvent.input(search, { target: { value: 'fav' } });
    expect(within(screen.getByRole('group', { name: 'Add an action' })).getAllByRole('button')).toHaveLength(1);
    await fireEvent.input(search, { target: { value: 'zzz' } });
    expect(screen.getByText('No matching actions')).toBeInTheDocument();
  });

  it('is a labelled group of plain buttons, with no list-box roles', async () => {
    setup([]);
    await fireEvent.click(screen.getByRole('button', { name: 'Add an action' }));
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(screen.queryByRole('option')).toBeNull();
    expect(screen.getByRole('searchbox', { name: 'Search actions' })).not.toHaveAttribute('aria-controls');
    expect(within(screen.getByRole('group', { name: 'Add an action' })).getAllByRole('button')).toHaveLength(2);
  });

  it('closes on Escape and after a pick, and puts the cursor back on Add an action', async () => {
    setup([]);
    const add = screen.getByRole('button', { name: 'Add an action' });
    await fireEvent.click(add);
    const search = screen.getByRole('searchbox', { name: 'Search actions' });
    await vi.waitFor(() => expect(search).toHaveFocus());
    await fireEvent.keyDown(search, { key: 'Escape' });
    expect(screen.queryByRole('group', { name: 'Add an action' })).toBeNull();
    await vi.waitFor(() => expect(add).toHaveFocus());

    await fireEvent.click(add);
    await fireEvent.click(
      within(screen.getByRole('group', { name: 'Add an action' })).getByRole('button', { name: /Favorite/ }),
    );
    expect(screen.queryByRole('group', { name: 'Add an action' })).toBeNull();
    await vi.waitFor(() => expect(add).toHaveFocus());
  });

  it('turns one action off and on with its own switch, and keeps everything else about it', async () => {
    const steps = [step('core#assetFavorite', 1), step('core#assetArchive', 2)];
    const { onChange } = setup(steps);
    const favorite = screen.getByRole('switch', { name: 'Favorite on or off' });
    const archive = screen.getByRole('switch', { name: 'Archive on or off' });
    // the step that is off says so in words, not by colour alone
    expect(archive).toHaveAttribute('aria-checked', 'false');
    expect(archive).toHaveTextContent('Off');
    expect(archive.closest('li')).toHaveClass('au-off');
    expect(favorite.closest('li')).not.toHaveClass('au-off');

    await fireEvent.click(favorite);
    expect((onChange.mock.calls[0][0] as WorkflowDraft).steps).toEqual([{ ...steps[0], enabled: false }, steps[1]]);
    await fireEvent.click(archive);
    expect((onChange.mock.calls[1][0] as WorkflowDraft).steps).toEqual([steps[0], { ...steps[1], enabled: true }]);
  });

  it('moves an action down without moving the filter step or changing the steps', async () => {
    const steps = [step('core#assetFileFilter', 1), step('core#assetFavorite', 2), step('core#assetArchive', 3)];
    const { onChange } = setup(steps);
    await fireEvent.click(screen.getByRole('button', { name: 'Move Favorite down' }));
    const next = onChange.mock.calls[0][0] as WorkflowDraft;
    expect(next.steps).toEqual([steps[0], steps[2], steps[1]]);
    expect(screen.getByRole('button', { name: 'Move Favorite up' })).toBeDisabled();
  });

  it('removes only the chosen action', async () => {
    const steps = [step('core#assetFileFilter', 1), step('core#assetFavorite', 2), step('core#assetArchive', 3)];
    const { onChange } = setup(steps);
    await fireEvent.click(screen.getByRole('button', { name: 'Remove Archive' }));
    expect((onChange.mock.calls[0][0] as WorkflowDraft).steps).toEqual([steps[0], steps[1]]);
  });

  it('edits settings of one action and keeps its id, switch, extra and stored secrets', async () => {
    const steps = [step('core#assetArchive', 1, { config: { reason: 'tidy' } })];
    const { onChange } = setup(steps);
    await fireEvent.input(screen.getByRole('textbox'), { target: { value: 'old' } });
    const next = onChange.mock.calls.at(-1)![0] as WorkflowDraft;
    expect(next.steps[0]).toEqual({ ...steps[0], config: { reason: 'old' } });
  });

  it('keeps a step that is not installed, says so, and never shows its key', async () => {
    const gone = step('gone#thing', 2, { config: { a: 1 } });
    const steps = [step('core#assetFavorite', 1), gone];
    const { onChange } = setup(steps);
    expect(screen.getByText('This action is not available')).toBeInTheDocument();
    expect(screen.queryByText(/gone#thing/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove an action that is not available' })).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Move Favorite down' }));
    const next = onChange.mock.calls[0][0] as WorkflowDraft;
    expect(next.steps).toContain(gone);
    expect(next.steps).toHaveLength(2);
  });
});
