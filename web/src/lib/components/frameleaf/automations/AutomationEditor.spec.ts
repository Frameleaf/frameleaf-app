import { WorkflowTrigger, WorkflowType, type PluginMethodResponseDto, type WorkflowResponseDto } from '@frameleaf/sdk';
import { toastManager } from '@frameleaf/ui';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { get } from 'svelte/store';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { emptyDiscoveryQuery } from '$lib/components/discovery/query';
import { confirmFrameleaf } from '$lib/frameleaf/confirm';
import { workflowFromSearch } from '$lib/frameleaf/workflow-source';
import { draftFromWorkflow, draftToUpdateDto, emptyDraft, type WorkflowDraft } from '$lib/frameleaf/workflows';
import { automationsView } from '$lib/stores/preferences.store';
import { renderWithTooltips } from '$tests/helpers';
import en from '../../../../../../i18n/en.json';
import AutomationEditor from './AutomationEditor.svelte';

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

const plugins = vi.hoisted(() => ({
  pluginManager: {
    methods: [] as PluginMethodResponseDto[],
    triggers: [
      { trigger: 'AssetCreate', types: ['AssetV1'] },
      { trigger: 'Schedule', types: ['AssetV1'] },
      { trigger: 'SomethingNew', types: ['AssetV1'] },
    ],
    eventTriggers: [],
    ready: () => Promise.resolve(),
  },
}));
vi.mock('$lib/managers/plugin-manager.svelte', () => plugins);
vi.mock('$lib/frameleaf/confirm', () => ({ confirmFrameleaf: vi.fn() }));
const flags = vi.hoisted(() => ({ featureFlagsManager: { value: { smartSearch: true } } }));
vi.mock('$lib/managers/feature-flags-manager.svelte', () => flags);

const id = '00000000-0000-4000-8000-000000000041';

const archive = {
  id: '00000000-0000-4000-8000-000000000049',
  method: 'core#assetArchive',
  config: {},
  enabled: true,
  extra: {},
  storedSecrets: [],
};

/** A new automation that can be saved: it has a name and something to do (FL-2119). */
const readyDraft = (): WorkflowDraft => ({
  ...emptyDraft(),
  name: 'Receipts',
  steps: [{ method: 'core#assetArchive', config: {}, enabled: true, extra: {}, storedSecrets: [] }],
});

const workflow = (overrides: Partial<WorkflowResponseDto> = {}): WorkflowResponseDto => ({
  id,
  name: 'Receipts',
  description: null,
  trigger: WorkflowTrigger.AssetCreate,
  enabled: false,
  logging: true,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  extra: {},
  issues: [],
  needsAdvanced: false,
  steps: [archive],
  ...overrides,
});

const setup = (draft: WorkflowDraft, stored?: WorkflowResponseDto) => {
  const onSaved = vi.fn();
  const { unmount } = renderWithTooltips(AutomationEditor, { workflow: stored, draft, onSaved, onBack: vi.fn() });
  return { onSaved, unmount };
};

beforeEach(() => {
  addMessages('dev', en);
  vi.resetAllMocks();
  plugins.pluginManager.methods = [
    method('assetFileFilter', 'Filter by file', ['Filter']),
    method('assetArchive', 'Archive'),
  ];
  sdkMock.getWorkflowCapabilities.mockResolvedValue({ timezone: 'UTC', sourceFilters: true } as never);
  flags.featureFlagsManager.value.smartSearch = true;
  automationsView.set('simple');
  Element.prototype.scrollIntoView ??= () => {};
});

const step = (method: string, config: Record<string, unknown>, n: number) => ({
  id: `00000000-0000-4000-8000-00000000005${n}`,
  method,
  config,
  enabled: true,
  extra: { note: 'kept' },
  storedSecrets: [],
});

describe('AutomationEditor', () => {
  it('shows the four cards in order, then the preview', async () => {
    setup(emptyDraft());
    // the settings have loaded and the conditions can be changed
    expect(await screen.findAllByRole('button', { name: 'Add a condition' })).toHaveLength(2);
    const headings = screen.getAllByRole('heading').map((heading) => heading.textContent?.trim());
    expect(headings).toEqual(['When', 'Which photos', 'Only if', 'Do this', 'Preview']);
  });

  it('names triggers in plain words and never shows a trigger code', () => {
    setup(emptyDraft());
    const when = screen.getByRole('combobox', { name: 'When' });
    const options = within(when)
      .getAllByRole('option')
      .map((option) => option.textContent?.trim());
    expect(options).toEqual(['A photo or video is added', 'On a schedule', 'Something else happens']);
  });

  it('shows an old filter step as a chip under Which photos, named by its title', () => {
    const stored = workflow({
      steps: [
        {
          id: '00000000-0000-4000-8000-000000000042',
          method: 'core#assetFileFilter',
          config: {},
          enabled: true,
          extra: {},
          storedSecrets: [],
        },
      ],
    });
    setup(draftFromWorkflow(stored), stored);
    const which = screen.getByRole('region', { name: 'Which photos' });
    expect(within(which).getByText('Filter by file')).toBeInTheDocument();
    expect(within(which).getByRole('button', { name: 'Remove Filter by file' })).toBeInTheDocument();
  });

  it('splits search conditions between Which photos and Only if', () => {
    const stored = workflow({
      source: { filter: { rating: { gte: 4 }, isFavorite: { eq: true } } },
      extra: { automations: { onlyIf: ['isFavorite'] } },
    });
    setup(draftFromWorkflow(stored), stored);
    const which = screen.getByRole('region', { name: 'Which photos' });
    const onlyIf = screen.getByRole('region', { name: 'Only if' });
    expect(within(which).getByRole('button', { name: 'Remove Star rating: 4 or more' })).toBeInTheDocument();
    expect(within(which).queryByRole('button', { name: /^Remove Favorite/ })).toBeNull();
    expect(within(onlyIf).getByRole('button', { name: /^Remove Favorite/ })).toBeInTheDocument();
  });

  it('removing the last Only if condition forgets that it sat there', async () => {
    sdkMock.updateWorkflow.mockResolvedValue(workflow());
    const stored = workflow({
      source: { filter: { isFavorite: { eq: true } } },
      extra: { automations: { onlyIf: ['isFavorite'] } },
    });
    setup(draftFromWorkflow(stored), stored);
    const onlyIf = screen.getByRole('region', { name: 'Only if' });
    await fireEvent.click(within(onlyIf).getByRole('button', { name: /^Remove Favorite/ }));
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    const dto = sdkMock.updateWorkflow.mock.calls[0][0].workflowUpdateDto;
    expect(dto.source?.filter).toEqual({});
    expect(dto.extra).toEqual({});
  });

  it('saves a changed name to the stored automation', async () => {
    const stored = workflow();
    sdkMock.updateWorkflow.mockResolvedValue({ ...stored, name: 'Holiday' });
    const { onSaved } = setup(draftFromWorkflow(stored), stored);
    await fireEvent.input(screen.getByRole('textbox', { name: 'Automation name' }), { target: { value: 'Holiday' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(sdkMock.updateWorkflow).toHaveBeenCalledTimes(1);
    expect(sdkMock.updateWorkflow).toHaveBeenCalledWith({
      id,
      workflowUpdateDto: expect.objectContaining({ name: 'Holiday' }),
    });
    expect(sdkMock.createWorkflow).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(onSaved).toHaveBeenCalledWith({ ...stored, name: 'Holiday' }));
  });

  it('creates a new automation', async () => {
    sdkMock.createWorkflow.mockResolvedValue(workflow());
    setup(readyDraft());
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(sdkMock.createWorkflow).toHaveBeenCalledTimes(1);
    expect(sdkMock.updateWorkflow).not.toHaveBeenCalled();
  });

  it('asks for a name and an action before it saves, and points at what is missing (FL-2119)', async () => {
    sdkMock.createWorkflow.mockResolvedValue(workflow());
    setup(emptyDraft());
    const name = screen.getByRole('textbox', { name: 'Automation name' });
    const save = screen.getByRole('button', { name: 'Save' });
    expect(screen.queryByText(en.automation_name_missing)).toBeNull();

    await fireEvent.click(save);
    expect(sdkMock.createWorkflow).not.toHaveBeenCalled();
    await waitFor(() => expect(name).toHaveFocus());
    expect(name).toHaveAccessibleDescription(en.automation_name_missing);
    expect(name).toBeInvalid();
    const doThis = screen.getByRole('region', { name: 'Do this' });
    expect(within(doThis).getByText(en.automation_action_missing)).toBeInTheDocument();

    // spaces are not a name; with one, the action is pointed at
    await fireEvent.input(name, { target: { value: ' '.repeat(3) } });
    expect(screen.getByText(en.automation_name_missing)).toBeInTheDocument();
    await fireEvent.input(name, { target: { value: 'Holiday' } });
    expect(screen.queryByText(en.automation_name_missing)).toBeNull();
    await fireEvent.click(save);
    expect(sdkMock.createWorkflow).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByText(en.automation_action_missing)).toHaveFocus());

    await fireEvent.click(screen.getByRole('button', { name: 'Add an action' }));
    await fireEvent.click(screen.getByRole('button', { name: /Archive/ }));
    expect(screen.queryByText(en.automation_action_missing)).toBeNull();
    await fireEvent.click(save);
    expect(sdkMock.createWorkflow).toHaveBeenCalledTimes(1);
  });

  it('cannot save while there is a problem, and says what it is', async () => {
    setup({ ...emptyDraft('Schedule'), source: { filter: {} }, schedule: null });
    expect(screen.getByText(en.frameleaf_workflows.validation_schedule_required)).toBeInTheDocument();
    const save = screen.getByRole('button', { name: 'Save' });
    expect(save).toBeDisabled();
    await fireEvent.click(save);
    expect(sdkMock.createWorkflow).not.toHaveBeenCalled();
  });

  it('will not save an action whose required field is empty, and says so under it (FL-2242)', async () => {
    plugins.pluginManager.methods = [
      ...plugins.pluginManager.methods,
      {
        ...method('assetAddTags', 'Add tags'),
        schema: {
          type: 'object',
          required: ['tags'],
          properties: { tags: { type: 'string', title: 'Tags', array: true, uiHint: { type: 'TagId' } } },
        },
      },
    ];
    sdkMock.createWorkflow.mockResolvedValue(workflow());
    setup({ ...emptyDraft(), name: 'Tag uploads' });

    await fireEvent.click(screen.getByRole('button', { name: 'Add an action' }));
    await fireEvent.click(screen.getByRole('button', { name: /Add tags/ }));
    const doThis = screen.getByRole('region', { name: 'Do this' });
    expect(within(doThis).getByText('Step 1: Tags is required.')).toBeInTheDocument();
    const save = screen.getByRole('button', { name: 'Save' });
    expect(save).toBeDisabled();
    await fireEvent.click(save);
    expect(sdkMock.createWorkflow).not.toHaveBeenCalled();
  });

  it('offers Activity only for a stored automation', () => {
    setup(emptyDraft());
    expect(screen.queryByRole('button', { name: 'Activity' })).toBeNull();
  });

  it('says when the settings could not be loaded, and tries again', async () => {
    sdkMock.getWorkflowCapabilities
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ timezone: 'UTC', sourceFilters: true } as never);
    setup({ ...emptyDraft('Schedule'), source: { filter: {} }, schedule: { cron: '0 9 * * *' } });
    const alerts = await screen.findAllByText('Conditions and schedules could not be loaded.');
    expect(alerts).toHaveLength(2);
    expect(screen.queryByRole('button', { name: 'Add a condition' })).toBeNull();
    await fireEvent.click(screen.getAllByRole('button', { name: 'Try again' })[0]);
    expect(await screen.findAllByRole('button', { name: 'Add a condition' })).toHaveLength(2);
    expect(screen.getByRole('combobox', { name: 'How often' })).toBeInTheDocument();
  });

  it('shows the schedule choices when "On a schedule" is chosen', async () => {
    setup(emptyDraft());
    await screen.findAllByRole('button', { name: 'Add a condition' });
    expect(screen.queryByRole('combobox', { name: 'How often' })).toBeNull();
    await fireEvent.change(screen.getByRole('combobox', { name: 'When' }), { target: { value: 'Schedule' } });
    expect(screen.getByRole('combobox', { name: 'How often' })).toBeInTheDocument();
    expect(screen.queryByText('0 9 * * *')).toBeNull();
  });

  it('removes a schedule from an automation that starts on something else', async () => {
    sdkMock.updateWorkflow.mockResolvedValue(workflow());
    const stored = workflow({ source: { filter: {} }, schedule: { cron: '0 9 * * *' } });
    setup(draftFromWorkflow(stored), stored);
    await fireEvent.click(screen.getByRole('button', { name: 'Remove schedule' }));
    expect(screen.queryByRole('button', { name: 'Remove schedule' })).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(sdkMock.updateWorkflow.mock.calls[0][0].workflowUpdateDto.schedule).toBeNull();
  });

  it('puts a condition added from Only if under Only if', async () => {
    setup(emptyDraft());
    const onlyIf = screen.getByRole('region', { name: 'Only if' });
    await fireEvent.click(await within(onlyIf).findByRole('button', { name: 'Add a condition' }));
    await fireEvent.click(within(onlyIf).getByRole('button', { name: 'In more than one album' }));
    expect(within(onlyIf).getByRole('button', { name: /^Remove .*album/i })).toBeInTheDocument();
    const which = screen.getByRole('region', { name: 'Which photos' });
    expect(within(which).queryByRole('button', { name: /^Remove .*album/i })).toBeNull();
  });

  describe('only photos taken in the last N days', () => {
    const open = async (stored: WorkflowResponseDto) => {
      sdkMock.updateWorkflow.mockResolvedValue(workflow());
      setup(draftFromWorkflow(stored), stored);
      const which = screen.getByRole('region', { name: 'Which photos' });
      await fireEvent.click(await within(which).findByRole('button', { name: 'Add a condition' }));
      return which;
    };
    const saved = async () => {
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      return sdkMock.updateWorkflow.mock.calls[0][0].workflowUpdateDto.source;
    };

    it('adds a 30 day rule, drops a fixed taken date, changes the days and removes it again', async () => {
      const which = await open(workflow({ source: { filter: { takenAt: { gte: '2026-01-01T00:00:00Z' } } } }));
      const box = within(which).getByRole('checkbox', { name: 'Only photos taken in the last' });
      expect(box).not.toBeChecked();
      await fireEvent.click(box);
      const days = within(which).getByRole('spinbutton', { name: 'Number of days' });
      expect(days).toHaveValue(30);
      expect(days).toHaveAttribute('min', '1');
      expect(days).toHaveAttribute('max', '36500');
      await fireEvent.change(days, { target: { value: '7' } });
      expect(within(which).getByRole('spinbutton', { name: 'Number of days' })).toHaveValue(7);
      expect(await saved()).toEqual({ filter: {}, rollingDates: [{ field: 'takenAt', days: 7 }] });
    });

    it('shows the number of days that is kept when a number out of range is typed', async () => {
      const which = await open(
        workflow({ source: { filter: {}, rollingDates: [{ field: 'takenAt', days: 30 } as never] } }),
      );
      const days = () => within(which).getByRole('spinbutton', { name: 'Number of days' });
      for (const [typed, kept] of [
        ['0', 30],
        ['', 30],
        ['99999', 36_500],
      ] as const) {
        await fireEvent.change(days(), { target: { value: typed } });
        expect(days()).toHaveValue(kept);
      }
      expect((await saved())?.rollingDates).toEqual([{ field: 'takenAt', days: 36_500 }]);
    });

    it('unticking removes the rule', async () => {
      const which = await open(
        workflow({ source: { filter: {}, rollingDates: [{ field: 'takenAt', days: 14 } as never] } }),
      );
      const box = within(which).getByRole('checkbox', { name: 'Only photos taken in the last' });
      expect(box).toBeChecked();
      expect(within(which).getByRole('spinbutton', { name: 'Number of days' })).toHaveValue(14);
      await fireEvent.click(box);
      expect(within(which).queryByRole('spinbutton', { name: 'Number of days' })).toBeNull();
      expect((await saved())?.rollingDates ?? []).toEqual([]);
    });
  });

  it('lets the closeness of a "looks like" search be changed, in words', async () => {
    sdkMock.updateWorkflow.mockResolvedValue(workflow());
    const stored = workflow({ source: { filter: {}, semantic: { query: 'dog', maxDistance: 0.4 } } });
    setup(draftFromWorkflow(stored), stored);
    const which = screen.getByRole('region', { name: 'Which photos' });
    expect(within(which).getByText('Matches “dog”')).toBeInTheDocument();
    expect(within(which).getByText(en.automation_closeness_closer)).toBeInTheDocument();
    expect(within(which).getByText(en.automation_closeness_looser)).toBeInTheDocument();
    expect(within(which).getByText(en.automation_closeness_help)).toBeInTheDocument();
    expect(which.textContent).not.toMatch(/semantic|distance/i);
    await fireEvent.change(within(which).getByRole('slider', { name: en.automation_closeness }), {
      target: { value: '0.3' },
    });
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(sdkMock.updateWorkflow.mock.calls[0][0].workflowUpdateDto.source?.semantic).toEqual({
      query: 'dog',
      maxDistance: 0.3,
    });
  });

  describe('"Looks like…" (FL-1970)', () => {
    // the field is always shown in the card, never inside the "Add a condition" panel
    const openWhich = async (stored: WorkflowResponseDto) => {
      sdkMock.updateWorkflow.mockResolvedValue(stored);
      setup(draftFromWorkflow(stored), stored);
      const which = screen.getByRole('region', { name: 'Which photos' });
      await within(which).findByRole('button', { name: 'Add a condition' });
      return which;
    };
    const field = (which: HTMLElement) => within(which).getByRole('textbox', { name: en.automation_looks_like });
    const savedSource = async () => {
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await vi.waitFor(() => expect(sdkMock.updateWorkflow).toHaveBeenCalled());
      return sdkMock.updateWorkflow.mock.calls[0][0].workflowUpdateDto.source;
    };

    const suggest = (suggestions: Record<string, { suggestedMaxDistance: number; loosestMaxDistance: number }>) =>
      sdkMock.previewWorkflow.mockImplementation(({ workflowPreviewDto }) =>
        Promise.resolve({
          count: 0,
          exampleAssetIds: [],
          issues: [],
          partial: false,
          steps: [],
          ...suggestions[workflowPreviewDto.source?.semantic?.query ?? ''],
        } as never),
      );
    const previewAsked = (query: string) =>
      vi.waitFor(() =>
        expect(sdkMock.previewWorkflow).toHaveBeenCalledWith({
          workflowPreviewDto: expect.objectContaining({
            source: expect.objectContaining({ semantic: expect.objectContaining({ query }) }),
          }),
        }),
      );

    it('sits under the chips, above "Add a condition", with its closeness next to it, the panel closed', async () => {
      suggest({ dog: { suggestedMaxDistance: 0.92, loosestMaxDistance: 0.96 } });
      const which = await openWhich(workflow({ source: { filter: {}, semantic: { query: 'dog', maxDistance: 0.9 } } }));
      const add = within(which).getByRole('button', { name: 'Add a condition' });
      expect(add).toHaveAttribute('aria-pressed', 'false');
      const input = field(which);
      const chip = within(which).getByText('Matches “dog”');
      const slider = within(which).getByRole('slider', { name: en.automation_closeness });
      const follows = (a: Node, b: Node) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
      expect(follows(chip, input)).toBe(true);
      expect(follows(input, slider)).toBe(true);
      expect(follows(slider, add)).toBe(true);
    });

    it('never lets the closeness go looser than nonsense words get, when the suggestion is that far', async () => {
      suggest({ dog: { suggestedMaxDistance: 0.96, loosestMaxDistance: 0.96 } });
      const which = await openWhich(workflow({ source: { filter: {} } }));
      await fireEvent.input(field(which), { target: { value: 'dog' } });
      await vi.waitFor(() =>
        expect(within(which).getByRole('slider', { name: en.automation_closeness })).toHaveValue('0.96'),
      );
      const slider = within(which).getByRole('slider', { name: en.automation_closeness });
      expect(Number(slider.getAttribute('max'))).toBeCloseTo(0.96);
      expect(Number(slider.getAttribute('min'))).toBeCloseTo(0.91);
    });

    it('adds what the photos look like, trimmed, as close as the library suggests', async () => {
      suggest({ 'a dog on a beach': { suggestedMaxDistance: 0.93, loosestMaxDistance: 0.96 } });
      const which = await openWhich(workflow({ source: { filter: {} } }));
      expect(field(which)).toHaveAttribute('placeholder', en.automation_looks_like_placeholder);
      expect(field(which)).toHaveAttribute('maxlength', '200');
      await fireEvent.input(field(which), { target: { value: '  a dog on a beach ' } });

      expect(await within(which).findByText('Matches “a dog on a beach”')).toBeInTheDocument();
      expect(await within(which).findByText(en.automation_looks_like_checking)).toBeInTheDocument();
      await vi.waitFor(() =>
        expect(within(which).getByRole('slider', { name: en.automation_closeness })).toHaveValue('0.93'),
      );
      const slider = within(which).getByRole('slider', { name: en.automation_closeness });
      expect(Number(slider.getAttribute('min'))).toBeCloseTo(0.9);
      expect(Number(slider.getAttribute('max'))).toBeCloseTo(0.96);
      expect(within(which).queryByText(en.automation_looks_like_checking)).toBeNull();
      expect((await savedSource())?.semantic).toEqual({ query: 'a dog on a beach', maxDistance: 0.93 });
    });

    it('takes the suggestion again when the words are changed', async () => {
      suggest({
        dog: { suggestedMaxDistance: 0.92, loosestMaxDistance: 0.96 },
        'a dog in the snow': { suggestedMaxDistance: 0.91, loosestMaxDistance: 0.95 },
      });
      const which = await openWhich(
        workflow({ source: { filter: {}, semantic: { query: 'dog', maxDistance: 0.85 } } }),
      );
      expect(field(which)).toHaveValue('dog');
      await fireEvent.input(field(which), { target: { value: 'a dog in the snow' } });
      await fireEvent.change(field(which));
      await vi.waitFor(() =>
        expect(within(which).getByRole('slider', { name: en.automation_closeness })).toHaveValue('0.91'),
      );

      expect((await savedSource())?.semantic).toEqual({ query: 'a dog in the snow', maxDistance: 0.91 });
    });

    it('keeps a closeness set by hand while the words stay the same', async () => {
      suggest({ dog: { suggestedMaxDistance: 0.92, loosestMaxDistance: 0.96 } });
      const which = await openWhich(
        workflow({ source: { filter: {}, semantic: { query: 'dog', maxDistance: 0.85 } } }),
      );
      await previewAsked('dog');
      // the range reaches the stored closeness, so it is not moved
      const slider = within(which).getByRole('slider', { name: en.automation_closeness });
      expect(slider).toHaveValue('0.85');
      expect(Number(slider.getAttribute('min'))).toBeLessThanOrEqual(0.85);

      expect((await savedSource())?.semantic).toEqual({ query: 'dog', maxDistance: 0.85 });
    });

    it('says so when nothing in the library looks like the words, and keeps the strict fallback', async () => {
      suggest({});
      const which = await openWhich(workflow({ source: { filter: {} } }));
      await fireEvent.input(field(which), { target: { value: 'a giraffe' } });
      const nothing = await within(which).findByText(en.automation_looks_like_nothing);
      expect(within(which).queryByText(en.automation_looks_like_checking)).toBeNull();
      // the field says it too
      expect(field(which).getAttribute('aria-describedby')?.split(' ')).toContain(nothing.id);

      expect((await savedSource())?.semantic).toEqual({ query: 'a giraffe', maxDistance: 0.4 });
    });

    it('opens a stored automation at 0.4 as it is: nothing unsaved, and Run once still works', async () => {
      suggest({ dog: { suggestedMaxDistance: 0.92, loosestMaxDistance: 0.96 } });
      sdkMock.getWorkflowCapabilities.mockResolvedValue({
        timezone: 'UTC',
        sourceFilters: true,
        batchRuns: true,
      } as never);
      sdkMock.getWorkflowLogs.mockResolvedValue([]);
      sdkMock.getWorkflowBatches.mockResolvedValue([]);
      const stored = workflow({ source: { filter: {}, semantic: { query: 'dog', maxDistance: 0.4 } } });
      const onDirtyChange = vi.fn();
      renderWithTooltips(AutomationEditor, {
        workflow: stored,
        draft: draftFromWorkflow(stored),
        onSaved: vi.fn(),
        onBack: vi.fn(),
        onDirtyChange,
      });
      await previewAsked('dog');
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(screen.getByRole('slider', { name: en.automation_closeness })).toHaveValue('0.4');
      expect(onDirtyChange).not.toHaveBeenCalledWith(true);
      await fireEvent.click(screen.getByRole('button', { name: 'Activity' }));
      expect(await screen.findByRole('button', { name: en.automation_run_once })).toBeEnabled();
    });

    it('keeps a closeness set by hand before the suggestion arrives', async () => {
      suggest({ 'a cat': { suggestedMaxDistance: 0.92, loosestMaxDistance: 0.96 } });
      const which = await openWhich(workflow({ source: { filter: {} } }));
      await fireEvent.input(field(which), { target: { value: 'a cat' } });
      await fireEvent.change(field(which));
      await fireEvent.change(within(which).getByRole('slider', { name: en.automation_closeness }), {
        target: { value: '0.5' },
      });
      await previewAsked('a cat');
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect((await savedSource())?.semantic).toEqual({ query: 'a cat', maxDistance: 0.5 });
    });

    it('stops saying it is checking when the preview fails', async () => {
      sdkMock.previewWorkflow.mockRejectedValue(new Error('offline'));
      const which = await openWhich(workflow({ source: { filter: {} } }));
      await fireEvent.input(field(which), { target: { value: 'a cat' } });
      expect(await within(which).findByText(en.automation_looks_like_checking)).toBeInTheDocument();
      expect(await screen.findByText(en.automation_preview_failed)).toBeInTheDocument();
      expect(within(which).queryByText(en.automation_looks_like_checking)).toBeNull();
    });

    it('names where the closeness sits in words, in a hundred steps', async () => {
      suggest({ dog: { suggestedMaxDistance: 0.92, loosestMaxDistance: 0.96 } });
      const which = await openWhich(
        workflow({ source: { filter: {}, semantic: { query: 'dog', maxDistance: 0.95 } } }),
      );
      await previewAsked('dog');
      const slider = within(which).getByRole('slider', { name: en.automation_closeness });
      await vi.waitFor(() => expect(Number(slider.getAttribute('step'))).toBeCloseTo(0.0008));
      expect(slider).toHaveAttribute('aria-valuetext', en.automation_closeness_looser);
      await fireEvent.change(slider, { target: { value: '0.89' } });
      await vi.waitFor(() => expect(slider).toHaveAttribute('aria-valuetext', en.automation_closeness_closer));
    });

    it('asks for the suggestion when a search saved as an automation is opened', async () => {
      suggest({ receipt: { suggestedMaxDistance: 0.92, loosestMaxDistance: 0.95 } });
      sdkMock.createWorkflow.mockResolvedValue(workflow());
      const fromSearch = workflowFromSearch({ ...emptyDiscoveryQuery(), mode: 'smart', text: 'receipt' }, 'Receipts');
      // this test's plugin list has no "edited or changed" trigger, which would pause the preview
      setup({ ...fromSearch, trigger: 'AssetCreate', steps: readyDraft().steps });
      const which = screen.getByRole('region', { name: 'Which photos' });
      await vi.waitFor(() =>
        expect(within(which).getByRole('slider', { name: en.automation_closeness })).toHaveValue('0.92'),
      );
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await vi.waitFor(() => expect(sdkMock.createWorkflow).toHaveBeenCalled());
      expect(sdkMock.createWorkflow.mock.calls[0][0].workflowCreateDto.source?.semantic).toEqual({
        query: 'receipt',
        maxDistance: 0.92,
      });
    });

    it('removes the condition when the words are cleared', async () => {
      const which = await openWhich(
        workflow({ source: { filter: {}, semantic: { query: 'dog', maxDistance: 0.85 } } }),
      );
      await fireEvent.input(field(which), { target: { value: ' '.repeat(3) } });
      await vi.waitFor(() => expect(within(which).queryByText('Matches “dog”')).toBeNull());

      expect((await savedSource())?.semantic).toBeUndefined();
    });

    it('keeps a similar-photo condition through a save that does not touch it, and replaces it with words', async () => {
      const queryAssetId = '00000000-0000-4000-8000-000000000071';
      const stored = workflow({ source: { filter: {}, semantic: { queryAssetId, maxDistance: 0.3 } } });
      const which = await openWhich(stored);
      expect(within(which).getByText(en.frameleaf_workflows.similar_photo)).toBeInTheDocument();
      expect(field(which)).toHaveValue('');
      await fireEvent.change(field(which));
      expect((await savedSource())?.semantic).toEqual({ queryAssetId, maxDistance: 0.3 });

      await fireEvent.input(field(which), { target: { value: 'a cat' } });
      await fireEvent.change(field(which));
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await vi.waitFor(() => expect(sdkMock.updateWorkflow).toHaveBeenCalledTimes(2));
      // no suggestion has come back for the words, so the strict fallback is what is stored
      expect(sdkMock.updateWorkflow.mock.calls[1][0].workflowUpdateDto.source?.semantic).toEqual({
        query: 'a cat',
        maxDistance: 0.4,
      });
    });

    it('cannot be used while smart search is off, and warns that a stored one matches nothing', async () => {
      flags.featureFlagsManager.value.smartSearch = false;
      const which = await openWhich(
        workflow({ source: { filter: {}, semantic: { query: 'dog', maxDistance: 0.85 } } }),
      );
      expect(field(which)).toBeDisabled();
      expect(within(which).getByText(en.automation_looks_like_unavailable)).toBeInTheDocument();
      expect(within(which).getByText(en.automation_looks_like_off_warning)).toBeInTheDocument();
      expect(within(which).queryByText(en.automation_looks_like_added_help)).toBeNull();
    });

    it('says a photo just added is checked a little later, once Frameleaf has looked at it', async () => {
      const which = await openWhich(workflow({ source: { filter: {} } }));
      expect(within(which).queryByText(en.automation_looks_like_added_help)).toBeNull();
      await fireEvent.input(field(which), { target: { value: 'a receipt' } });
      expect(await within(which).findByText(en.automation_looks_like_added_help)).toBeInTheDocument();
    });

    it('says the same for a condition on what Frameleaf finds in the photo, and not for others', async () => {
      const which = await openWhich(workflow({ source: { filter: { or: [{ hasPeople: { eq: true } }] } } }));
      expect(within(which).getByText(en.automation_looks_like_added_help)).toBeInTheDocument();
      cleanup();
      const plain = await openWhich(workflow({ source: { filter: { isFavorite: { eq: true } } } }));
      expect(within(plain).queryByText(en.automation_looks_like_added_help)).toBeNull();
    });

    it('counts it in the sentence and sends it to the preview', async () => {
      sdkMock.previewWorkflow.mockResolvedValue({
        count: 3,
        exampleAssetIds: [],
        issues: [],
        partial: false,
        steps: [],
      } as never);
      const which = await openWhich(workflow({ source: { filter: {} }, steps: [] }));
      await fireEvent.input(field(which), { target: { value: 'a receipt' } });
      expect(
        await screen.findByText('When a photo or video is added, and it matches 1 condition, do nothing yet.'),
      ).toBeInTheDocument();
      await vi.waitFor(() =>
        expect(sdkMock.previewWorkflow).toHaveBeenLastCalledWith({
          workflowPreviewDto: expect.objectContaining({
            source: expect.objectContaining({ semantic: { query: 'a receipt', maxDistance: 0.4 } }),
          }),
        }),
      );
    });
  });

  it('saves an old filter step and its settings unchanged', async () => {
    sdkMock.updateWorkflow.mockResolvedValue(workflow());
    const stored = workflow({ steps: [step('core#assetFileFilter', { types: ['IMAGE'], minimum: 2 }, 1), archive] });
    setup(draftFromWorkflow(stored), stored);
    await fireEvent.input(screen.getByRole('textbox', { name: 'Automation name' }), { target: { value: 'Holiday' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    // everything but the changed name goes back exactly as it was stored
    expect(sdkMock.updateWorkflow.mock.calls[0][0].workflowUpdateDto).toEqual({
      ...draftToUpdateDto(draftFromWorkflow(stored)),
      name: 'Holiday',
    });
  });

  it('keeps a step whose action is not installed, warns about it and still saves', async () => {
    sdkMock.updateWorkflow.mockResolvedValue(workflow());
    const stored = workflow({ steps: [step('gone#thing', { a: 1 }, 2)] });
    setup(draftFromWorkflow(stored), stored);
    const doThis = screen.getByRole('region', { name: 'Do this' });
    expect(within(doThis).getByText(/not installed|not available|unavailable/i)).toBeInTheDocument();
    const save = screen.getByRole('button', { name: 'Save' });
    expect(save).toBeEnabled();
    await fireEvent.click(save);
    expect(sdkMock.updateWorkflow.mock.calls[0][0].workflowUpdateDto.steps).toEqual(
      draftToUpdateDto(draftFromWorkflow(stored)).steps,
    );
  });

  it('updates, not creates again, when a new automation is saved twice', async () => {
    const created = workflow();
    sdkMock.createWorkflow.mockResolvedValue(created);
    sdkMock.updateWorkflow.mockResolvedValue(created);
    const { onSaved } = setup(readyDraft());
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await vi.waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await vi.waitFor(() => expect(onSaved).toHaveBeenCalledTimes(2));
    expect(sdkMock.createWorkflow).toHaveBeenCalledTimes(1);
    expect(sdkMock.updateWorkflow).toHaveBeenCalledWith(expect.objectContaining({ id }));
  });

  it('shows the preview beside the cards', () => {
    setup(emptyDraft());
    expect(screen.getByRole('region', { name: 'Preview' })).toBeInTheDocument();
  });

  it('shows Activity for a stored automation', async () => {
    sdkMock.getWorkflowLogs.mockResolvedValue([]);
    const stored = workflow();
    setup(draftFromWorkflow(stored), stored);
    await fireEvent.click(screen.getByRole('button', { name: 'Activity' }));
    expect(await screen.findByText(en.automation_activity_empty)).toBeInTheDocument();
    expect(sdkMock.getWorkflowLogs).toHaveBeenCalledWith(expect.objectContaining({ id }));
  });

  it('sends the step ids of the first save with the next one', async () => {
    const created = workflow({
      steps: [{ ...step('core#assetArchive', {}, 7), extra: {} }],
    });
    sdkMock.createWorkflow.mockResolvedValue(created);
    sdkMock.updateWorkflow.mockResolvedValue(created);
    const { onSaved } = setup({ ...emptyDraft(), name: 'Receipts' });
    await fireEvent.click(screen.getByRole('button', { name: 'Add an action' }));
    await fireEvent.click(screen.getByRole('button', { name: /Archive/ }));
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await vi.waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(sdkMock.createWorkflow.mock.calls[0][0].workflowCreateDto.steps?.[0]).not.toHaveProperty('id');

    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await vi.waitFor(() => expect(sdkMock.updateWorkflow).toHaveBeenCalledOnce());
    expect(sdkMock.updateWorkflow.mock.calls[0][0].workflowUpdateDto.steps).toEqual([
      expect.objectContaining({ id: created.steps[0].id, method: 'core#assetArchive' }),
    ]);
  });

  it('says Saved after a save, and stops saying it after the next change', async () => {
    const stored = workflow();
    sdkMock.updateWorkflow.mockResolvedValue({ ...stored, name: 'Holiday' });
    setup(draftFromWorkflow(stored), stored);
    const name = screen.getByRole('textbox', { name: 'Automation name' });
    await fireEvent.input(name, { target: { value: 'Holiday' } });
    expect(screen.queryByText(en.automation_saved)).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText(en.automation_saved)).toHaveAttribute('role', 'status');
    await fireEvent.input(name, { target: { value: 'Holiday 2' } });
    expect(screen.queryByText(en.automation_saved)).toBeNull();
  });

  it('saves a description, and keeps one that was stored', async () => {
    const stored = workflow({ description: 'Bills and receipts' });
    sdkMock.updateWorkflow.mockResolvedValue(stored);
    setup(draftFromWorkflow(stored), stored);
    const description = screen.getByRole('textbox', { name: en.automation_description });
    expect(description).toHaveValue('Bills and receipts');
    expect(description).toHaveAttribute('maxlength', '2000');
    await fireEvent.input(description, { target: { value: 'Only the bills' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(sdkMock.updateWorkflow.mock.calls[0][0].workflowUpdateDto.description).toBe('Only the bills');
  });

  it('asks to turn off an automation that is on before saving it with a step that is not available', async () => {
    const stored = workflow({ enabled: true, steps: [step('gone#thing', { a: 1 }, 2)] });
    setup(draftFromWorkflow(stored), stored);
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByRole('alert')).toHaveTextContent(en.automation_attention_turn_off);
    expect(sdkMock.updateWorkflow).not.toHaveBeenCalled();

    sdkMock.updateWorkflow.mockResolvedValue({ ...stored, enabled: false });
    await fireEvent.click(screen.getByRole('switch', { name: en.automation_switch }));
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(sdkMock.updateWorkflow.mock.calls[0][0].workflowUpdateDto.enabled).toBe(false);
  });

  it('turns a filter step off and on, keeping it, and shows it as Off', async () => {
    sdkMock.updateWorkflow.mockResolvedValue(workflow());
    const stored = workflow({ steps: [step('core#assetFileFilter', { types: ['IMAGE'] }, 1), archive] });
    setup(draftFromWorkflow(stored), stored);
    const which = screen.getByRole('region', { name: 'Which photos' });
    const toggle = within(which).getByRole('switch', { name: 'Filter by file on or off' });
    expect(toggle).toHaveTextContent('On');
    await fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    expect(toggle).toHaveTextContent('Off');
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(sdkMock.updateWorkflow.mock.calls[0][0].workflowUpdateDto.steps).toEqual([
      { ...draftToUpdateDto(draftFromWorkflow(stored)).steps![0], enabled: false },
      draftToUpdateDto(draftFromWorkflow(stored)).steps![1],
    ]);
  });

  describe('also run on photos already in my library', () => {
    const archive = () => step('core#assetArchive', {}, 3);
    const tick = () => screen.getByRole('checkbox', { name: 'Also run on photos already in my library' });

    it('asks first, then runs the saved automation once, then unticks', async () => {
      plugins.pluginManager.methods.push(method('assetFavorite', 'Favorite'));
      const stored = workflow({ enabled: true, steps: [step('core#assetFavorite', {}, 4)] });
      sdkMock.updateWorkflow.mockResolvedValue(stored);
      sdkMock.runWorkflow.mockResolvedValue({} as never);
      vi.mocked(confirmFrameleaf).mockResolvedValue(true);
      setup(draftFromWorkflow(stored), stored);
      await fireEvent.click(tick());
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));

      await vi.waitFor(() => expect(sdkMock.runWorkflow).toHaveBeenCalledOnce());
      expect(sdkMock.runWorkflow).toHaveBeenCalledWith({ id });
      await vi.waitFor(() => expect(tick()).not.toBeChecked());
      expect(vi.mocked(confirmFrameleaf).mock.calls[0][0]).toEqual(
        expect.objectContaining({ title: en.automation_run_once_confirm_title, danger: false }),
      );
      // the first save has finished
      await new Promise((resolve) => setTimeout(resolve, 0));

      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await vi.waitFor(() => expect(sdkMock.updateWorkflow).toHaveBeenCalledTimes(2));
      expect(sdkMock.runWorkflow).toHaveBeenCalledOnce();
    });

    it('runs an automation that is off once, and it stays off (FL-1970)', async () => {
      const stored = workflow({ enabled: false });
      sdkMock.updateWorkflow.mockResolvedValue(stored);
      sdkMock.runWorkflow.mockResolvedValue({} as never);
      vi.mocked(confirmFrameleaf).mockResolvedValue(true);
      setup(draftFromWorkflow(stored), stored);
      expect(tick()).toBeEnabled();
      expect(screen.getByText(en.automation_backfill_once_off)).toBeInTheDocument();
      await fireEvent.click(tick());
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));

      await vi.waitFor(() => expect(sdkMock.runWorkflow).toHaveBeenCalledWith({ id }));
      expect(sdkMock.updateWorkflow.mock.calls[0][0].workflowUpdateDto.enabled).toBe(false);
      expect(vi.mocked(confirmFrameleaf).mock.calls[0][0].prompt).toContain(en.automation_run_once_confirm_stays_off);
    });

    it('does not run anything for an automation that is off unless asked', async () => {
      const stored = workflow({ enabled: false });
      sdkMock.updateWorkflow.mockResolvedValue(stored);
      setup(draftFromWorkflow(stored), stored);
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await vi.waitFor(() => expect(sdkMock.updateWorkflow).toHaveBeenCalled());
      expect(sdkMock.runWorkflow).not.toHaveBeenCalled();
    });

    it('is not offered while a problem stops a save', () => {
      const stored = workflow({ enabled: false, trigger: 'AssetChanged' as WorkflowTrigger });
      setup(draftFromWorkflow(stored), stored);
      expect(screen.queryByRole('checkbox', { name: 'Also run on photos already in my library' })).toBeNull();
    });

    it('is not offered beside a step that is not installed, which the server would refuse to run', () => {
      const stored = workflow({ enabled: false, steps: [step('gone#thing', { a: 1 }, 2)] });
      setup(draftFromWorkflow(stored), stored);
      expect(screen.queryByRole('checkbox', { name: 'Also run on photos already in my library' })).toBeNull();
    });

    it('confirms with the match count before an archive action is saved and run', async () => {
      const stored = workflow({ enabled: true, steps: [archive()] });
      sdkMock.previewWorkflow.mockResolvedValue({
        count: 214,
        exampleAssetIds: [],
        issues: [],
        partial: false,
        steps: [],
      } as never);
      sdkMock.updateWorkflow.mockResolvedValue(stored);
      sdkMock.runWorkflow.mockResolvedValue({} as never);
      vi.mocked(confirmFrameleaf).mockResolvedValue(false);
      setup(draftFromWorkflow(stored), stored);
      expect(await screen.findByText('214 matching photos')).toBeInTheDocument();
      await fireEvent.click(tick());
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));

      await vi.waitFor(() => expect(confirmFrameleaf).toHaveBeenCalledOnce());
      expect(vi.mocked(confirmFrameleaf).mock.calls[0][0]).toEqual(
        expect.objectContaining({
          title: 'This will change 214 photos already in your library',
          prompt: 'This runs once on the 214 photos that match now.',
          danger: true,
        }),
      );
      // declined: nothing is saved or run, and the box stays ticked
      expect(sdkMock.updateWorkflow).not.toHaveBeenCalled();
      expect(sdkMock.runWorkflow).not.toHaveBeenCalled();
      expect(tick()).toBeChecked();

      vi.mocked(confirmFrameleaf).mockResolvedValue(true);
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await vi.waitFor(() => expect(sdkMock.runWorkflow).toHaveBeenCalledWith({ id }));
      expect(sdkMock.updateWorkflow).toHaveBeenCalledOnce();
    });

    it('keeps the save when running on the library fails, and says so', async () => {
      const stored = workflow({ enabled: true });
      sdkMock.updateWorkflow.mockResolvedValue(stored);
      sdkMock.runWorkflow.mockRejectedValue(new Error('down'));
      vi.mocked(confirmFrameleaf).mockResolvedValue(true);
      const { onSaved } = setup(draftFromWorkflow(stored), stored);
      await fireEvent.click(tick());
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));

      expect(await screen.findByText(en.automation_backfill_failed)).toBeInTheDocument();
      expect(onSaved).toHaveBeenCalledWith(stored);
      expect(tick()).not.toBeChecked();
    });

    /** An archive automation that is on, whose previews answer in turn, and whose confirmation is declined. */
    const confirmTitleFor = (previews: (object | Error)[]) => {
      const stored = workflow({ enabled: true, steps: [archive()] });
      for (const preview of previews) {
        if (preview instanceof Error) {
          sdkMock.previewWorkflow.mockRejectedValueOnce(preview);
        } else {
          sdkMock.previewWorkflow.mockResolvedValueOnce(preview as never);
        }
      }
      sdkMock.updateWorkflow.mockResolvedValue(stored);
      sdkMock.runWorkflow.mockResolvedValue({} as never);
      vi.mocked(confirmFrameleaf).mockResolvedValue(false);
      setup(draftFromWorkflow(stored), stored);
    };
    const good = (partial: boolean) => ({ count: 214, exampleAssetIds: [], issues: [], partial, steps: [] });

    it('says at least when the count is only a lower bound', async () => {
      confirmTitleFor([good(true)]);
      expect(await screen.findByText('At least 214 matching photos')).toBeInTheDocument();
      await fireEvent.click(tick());
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));

      await vi.waitFor(() => expect(confirmFrameleaf).toHaveBeenCalledOnce());
      expect(vi.mocked(confirmFrameleaf).mock.calls[0][0].title).toBe(
        'This will change at least 214 photos already in your library',
      );
    });

    it('does not quote an old count after a later preview failed', async () => {
      confirmTitleFor([good(false), new Error('down')]);
      expect(await screen.findByText('214 matching photos')).toBeInTheDocument();
      await fireEvent.click(tick());
      await fireEvent.input(screen.getByRole('textbox', { name: 'Automation name' }), { target: { value: 'Changed' } });
      expect(await screen.findByText(en.automation_preview_failed)).toBeInTheDocument();
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));

      await vi.waitFor(() => expect(confirmFrameleaf).toHaveBeenCalledOnce());
      expect(vi.mocked(confirmFrameleaf).mock.calls[0][0].title).toBe(en.automation_backfill_change_unknown);
    });

    it('does not quote the count of the previous draft while a new preview is pending', async () => {
      confirmTitleFor([good(false)]);
      expect(await screen.findByText('214 matching photos')).toBeInTheDocument();
      await fireEvent.click(tick());
      sdkMock.previewWorkflow.mockReturnValue(new Promise(() => {}) as never);
      await fireEvent.input(screen.getByRole('textbox', { name: 'Automation name' }), { target: { value: 'Changed' } });
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));

      await vi.waitFor(() => expect(confirmFrameleaf).toHaveBeenCalledOnce());
      expect(vi.mocked(confirmFrameleaf).mock.calls[0][0].title).toBe(en.automation_backfill_change_unknown);
    });

    it('opens one confirmation for two quick clicks on Save', async () => {
      confirmTitleFor([good(false)]);
      vi.mocked(confirmFrameleaf).mockReturnValue(new Promise(() => {}));
      await fireEvent.click(tick());
      const save = screen.getByRole('button', { name: 'Save' });
      await fireEvent.click(save);
      await fireEvent.click(save);

      expect(confirmFrameleaf).toHaveBeenCalledOnce();
    });
  });

  describe('Simple | Advanced (FL-1978)', () => {
    const switchStored = () =>
      workflow({
        needsAdvanced: true,
        tree: [
          {
            id: 'block-1',
            kind: 'switch',
            name: 'Route media',
            extra: {},
            paths: [
              { id: 'p-1', name: 'Videos', source: { filter: { type: { eq: 'VIDEO' } } }, steps: [], extra: {} },
              { id: 'p-2', name: 'Photos', source: { filter: { type: { eq: 'IMAGE' } } }, steps: [], extra: {} },
              { id: 'p-3', name: null, source: null, steps: [], extra: {} },
            ],
          },
        ],
      });
    const view = () => within(screen.getByRole('group', { name: 'View' }));
    const blocks = () => within(screen.getByRole('complementary', { name: 'Blocks' }));

    it('opens in Simple, and remembers Advanced once it is picked', async () => {
      setup(emptyDraft());
      expect(view().getByRole('button', { name: 'Simple' })).toHaveAttribute('aria-pressed', 'true');
      expect(screen.queryByRole('complementary', { name: 'Blocks' })).not.toBeInTheDocument();

      await fireEvent.click(view().getByRole('button', { name: 'Advanced' }));
      expect(view().getByRole('button', { name: 'Advanced' })).toHaveAttribute('aria-pressed', 'true');
      expect(screen.getByRole('complementary', { name: 'Blocks' })).toBeInTheDocument();
      expect(screen.queryByRole('heading', { name: 'Do this' })).not.toBeInTheDocument();
      expect(get(automationsView)).toBe('advanced');
    });

    it('opens the next automation in the view that was remembered', () => {
      automationsView.set('advanced');
      setup(emptyDraft());
      expect(screen.getByRole('complementary', { name: 'Blocks' })).toBeInTheDocument();
    });

    it("lists Simple's Advanced-only blocks in the action picker; picking one opens Advanced", async () => {
      setup(emptyDraft());
      await fireEvent.click(screen.getByRole('button', { name: 'Add an action' }));
      expect(screen.getByText(en.automation_picker_advanced_note)).toBeInTheDocument();

      await fireEvent.click(screen.getByRole('button', { name: 'Wait' }));
      expect(view().getByRole('button', { name: 'Advanced' })).toHaveAttribute('aria-pressed', 'true');
      expect(screen.getByRole('button', { name: 'Control: Wait, 1 day' })).toBeInTheDocument();
      expect(screen.getByRole('note')).toHaveTextContent('This automation uses a wait');
      expect(get(automationsView)).toBe('simple');
    });

    it('adds If / otherwise on the canvas, locks Simple, says why and saves the tree', async () => {
      sdkMock.createWorkflow.mockResolvedValue(workflow({ needsAdvanced: true }));
      setup(readyDraft());

      await fireEvent.click(view().getByRole('button', { name: 'Advanced' }));
      expect(screen.queryByRole('note')).not.toBeInTheDocument();
      await fireEvent.click(blocks().getByRole('button', { name: 'If / otherwise' }));

      expect(view().getByRole('button', { name: 'Simple' })).toBeDisabled();
      expect(view().getByRole('button', { name: 'Simple' })).toHaveAttribute(
        'title',
        'This automation uses blocks only Advanced can show',
      );
      expect(screen.getByRole('note')).toHaveTextContent(
        'This automation uses a split, so it opens in Advanced. Remove that block to edit it in Simple.',
      );
      expect(screen.getByRole('button', { name: /^Logic: If \/ otherwise/ })).toBeInTheDocument();

      await fireEvent.click(blocks().getByRole('button', { name: 'Wait' }));
      expect(screen.getByRole('note')).toHaveTextContent(
        'This automation uses a split and a wait, so it opens in Advanced. Remove those blocks to edit it in Simple.',
      );

      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await vi.waitFor(() => expect(sdkMock.createWorkflow).toHaveBeenCalledOnce());
      const dto = sdkMock.createWorkflow.mock.calls[0][0].workflowCreateDto;
      expect(dto.tree).toMatchObject([{ method: 'core#assetArchive' }, { kind: 'split' }]);
    });

    it('opens an automation only Advanced can show there without changing the remembered view', async () => {
      const stored = { ...switchStored(), tree: [...switchStored().tree!, { ...archive }] };
      sdkMock.updateWorkflow.mockResolvedValue(workflow({ needsAdvanced: false }));
      setup(draftFromWorkflow(stored), stored);

      expect(view().getByRole('button', { name: 'Advanced' })).toHaveAttribute('aria-pressed', 'true');
      expect(view().getByRole('button', { name: 'Simple' })).toBeDisabled();
      expect(screen.getByRole('note')).toHaveTextContent(
        'This automation uses a choice of paths, so it opens in Advanced.',
      );
      expect(get(automationsView)).toBe('simple');

      await fireEvent.click(screen.getByRole('button', { name: /^Logic: Choose a path/ }));
      expect(screen.getByDisplayValue('Route media')).toBeInTheDocument();
      expect(screen.getByRole('textbox', { name: 'Path 1' })).toHaveValue('Videos');

      // without the block the automation is one Simple can show again, and Simple is what is remembered
      await fireEvent.click(screen.getByRole('button', { name: 'Remove block' }));
      expect(screen.queryByRole('note')).not.toBeInTheDocument();
      expect(view().getByRole('button', { name: 'Simple' })).toHaveAttribute('aria-pressed', 'true');
      expect(screen.getByRole('heading', { name: 'Do this' })).toBeInTheDocument();

      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await vi.waitFor(() => expect(sdkMock.updateWorkflow).toHaveBeenCalledOnce());
      const dto = sdkMock.updateWorkflow.mock.calls[0][0].workflowUpdateDto;
      expect(dto.tree).toEqual([expect.objectContaining({ id: archive.id, method: archive.method })]);
    });

    it('lets Choose a path add and remove paths and Otherwise', async () => {
      const stored = switchStored();
      setup(draftFromWorkflow(stored), stored);
      await fireEvent.click(screen.getByRole('button', { name: /^Logic: Choose a path/ }));

      expect(screen.getByRole('textbox', { name: 'Path 1' })).toHaveValue('Videos');
      expect(screen.getByRole('textbox', { name: 'Path 2' })).toHaveValue('Photos');
      expect(screen.queryByRole('button', { name: 'Add Otherwise' })).not.toBeInTheDocument();

      await fireEvent.click(screen.getByRole('button', { name: 'Remove path 3' }));
      await fireEvent.click(screen.getByRole('button', { name: 'Add a path' }));
      expect(screen.getByRole('textbox', { name: 'Path 3' })).toBeInTheDocument();
      await fireEvent.click(screen.getByRole('button', { name: 'Add Otherwise' }));
      expect(screen.queryByRole('button', { name: 'Add Otherwise' })).not.toBeInTheDocument();
    });

    it('offers the blocks that need Advanced under the actions, and opens there when one is picked', async () => {
      setup(emptyDraft());
      await fireEvent.click(screen.getByRole('button', { name: 'Add an action' }));
      const needs = within(
        screen.getByRole('group', { name: 'These need Advanced, and the automation will open there:' }),
      );
      expect(needs.getAllByRole('button').map((button) => button.textContent?.trim())).toEqual([
        'If / otherwise',
        'Choose a path',
        'Wait',
        'Ask me first',
        'At most',
        'Remember a value',
        'Run another automation',
        'If a step fails',
      ]);

      await fireEvent.click(needs.getByRole('button', { name: 'Wait' }));
      expect(screen.getByRole('button', { name: 'Control: Wait, 1 day' })).toBeInTheDocument();
      expect(view().getByRole('button', { name: 'Simple' })).toBeDisabled();
      expect(screen.getByRole('note')).toHaveTextContent('This automation uses a wait, so it opens in Advanced.');
      expect(get(automationsView)).toBe('simple');
    });

    it('shows what starts the automation and which photos it is about beside the canvas', async () => {
      automationsView.set('advanced');
      setup(emptyDraft());
      await fireEvent.click(screen.getByRole('button', { name: /^Start: A photo or video is added/ }));
      const selected = () => within(screen.getByRole('complementary', { name: 'Selected block' }));
      await fireEvent.change(selected().getByRole('combobox', { name: 'Start when' }), {
        target: { value: 'Schedule' },
      });
      expect(screen.getByRole('button', { name: /^Start: On a schedule/ })).toBeInTheDocument();

      await fireEvent.click(screen.getByRole('button', { name: /^Photos: Which photos/ }));
      expect(selected().getByText(/Any search filter works here/)).toBeInTheDocument();
      expect(await selected().findAllByRole('button', { name: 'Add a condition' })).toHaveLength(2);
    });
  });

  describe('photos waiting (FL-2017)', () => {
    let toast: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      toast = vi.spyOn(toastManager, 'primary').mockImplementation(() => '' as never);
    });
    const dialog = () => screen.getByRole('dialog', { name: '12 photos are waiting in this automation' });
    const waitingIn = async (overrides: Partial<WorkflowResponseDto> = {}, count = 12) => {
      const stored = workflow(overrides);
      sdkMock.getWorkflowWaiting.mockResolvedValue({ count });
      sdkMock.updateWorkflow.mockResolvedValue(stored);
      const { onSaved, unmount } = setup(draftFromWorkflow(stored), stored);
      await waitFor(() => expect(sdkMock.getWorkflowWaiting).toHaveBeenCalledWith({ id }));
      return { onSaved, unmount };
    };

    it('asks before saving, and closing the question saves nothing', async () => {
      await waitingIn();
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));

      expect(dialog()).toHaveTextContent(en.automation_waiting_save_body);
      expect(dialog()).toHaveTextContent(en.automation_waiting_save_cancel_help);
      expect(within(dialog()).getByRole('button', { name: 'Keep them waiting' })).toHaveAttribute('data-initial-focus');
      expect(sdkMock.updateWorkflow).not.toHaveBeenCalled();

      await fireEvent.click(within(dialog()).getByRole('button', { name: 'Close' }));
      expect(sdkMock.updateWorkflow).not.toHaveBeenCalled();
      expect(sdkMock.cancelWorkflowWaiting).not.toHaveBeenCalled();
    });

    it('keeps them waiting: saves, and they carry on with the changes', async () => {
      const { onSaved } = await waitingIn();
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await fireEvent.click(within(dialog()).getByRole('button', { name: 'Keep them waiting' }));

      await waitFor(() => expect(onSaved).toHaveBeenCalled());
      expect(sdkMock.updateWorkflow).toHaveBeenCalledTimes(1);
      expect(sdkMock.cancelWorkflowWaiting).not.toHaveBeenCalled();
      expect(toast).toHaveBeenCalledWith('Saved. 12 photos carry on with your changes.');
    });

    it('cancels them after the save, and does not ask again', async () => {
      sdkMock.cancelWorkflowWaiting.mockResolvedValue(undefined as never);
      await waitingIn();
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await fireEvent.click(within(dialog()).getByRole('button', { name: 'Cancel them' }));

      await waitFor(() => expect(sdkMock.cancelWorkflowWaiting).toHaveBeenCalledWith({ id }));
      expect(sdkMock.updateWorkflow).toHaveBeenCalledTimes(1);
      expect(toast).toHaveBeenCalledWith('Saved. 12 photos were cancelled.');

      sdkMock.getWorkflowWaiting.mockResolvedValue({ count: 0 });
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(sdkMock.updateWorkflow).toHaveBeenCalledTimes(2));
    });

    it('says when cancelling failed after the save', async () => {
      sdkMock.cancelWorkflowWaiting.mockRejectedValue(new Error('down'));
      await waitingIn();
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await fireEvent.click(within(dialog()).getByRole('button', { name: 'Cancel them' }));

      expect(await screen.findByRole('alert')).toHaveTextContent(en.automation_waiting_cancel_failed);
      expect(toast).not.toHaveBeenCalled();
    });

    it('asks about photos that stopped in it after the editor opened', async () => {
      await waitingIn({}, 0);
      sdkMock.getWorkflowWaiting.mockResolvedValue({ count: 12 });
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(dialog()).toHaveTextContent(en.automation_waiting_save_body));
      expect(sdkMock.updateWorkflow).not.toHaveBeenCalled();
    });

    it('saves nothing once the editor was left while it counted the photos', async () => {
      const { unmount } = await waitingIn({}, 0);
      let counted: (value: { count: number }) => void = () => {};
      sdkMock.getWorkflowWaiting.mockReturnValue(new Promise((resolve) => (counted = resolve)));
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      unmount();
      counted({ count: 0 });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(sdkMock.updateWorkflow).not.toHaveBeenCalled();
    });

    it('saves without asking when nothing waits, or the automation is new', async () => {
      await waitingIn({}, 0);
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(sdkMock.updateWorkflow).toHaveBeenCalledTimes(1));
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('says that an automation that is off holds its waiting photos, under the switch', async () => {
      await waitingIn({ enabled: false }, 1);
      expect(await screen.findByRole('note')).toHaveTextContent('Off: 1 photo is held until you turn it back on.');

      await fireEvent.click(screen.getByRole('switch', { name: en.automation_switch }));
      expect(screen.queryByRole('note')).toBeNull();
    });
  });
});
