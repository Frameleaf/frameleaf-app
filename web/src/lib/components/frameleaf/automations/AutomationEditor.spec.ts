import { WorkflowTrigger, WorkflowType, type PluginMethodResponseDto, type WorkflowResponseDto } from '@frameleaf/sdk';
import { fireEvent, screen, within } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { confirmFrameleaf } from '$lib/frameleaf/confirm';
import { draftFromWorkflow, draftToUpdateDto, emptyDraft, type WorkflowDraft } from '$lib/frameleaf/workflows';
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

const id = '00000000-0000-4000-8000-000000000041';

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
  steps: [],
  ...overrides,
});

const setup = (draft: WorkflowDraft, stored?: WorkflowResponseDto) => {
  const onSaved = vi.fn();
  renderWithTooltips(AutomationEditor, { workflow: stored, draft, onSaved, onBack: vi.fn() });
  return { onSaved };
};

beforeEach(() => {
  addMessages('dev', en);
  vi.resetAllMocks();
  plugins.pluginManager.methods = [
    method('assetFileFilter', 'Filter by file', ['Filter']),
    method('assetArchive', 'Archive'),
  ];
  sdkMock.getWorkflowCapabilities.mockResolvedValue({ timezone: 'UTC', sourceFilters: true } as never);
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
    setup(emptyDraft());
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(sdkMock.createWorkflow).toHaveBeenCalledTimes(1);
    expect(sdkMock.updateWorkflow).not.toHaveBeenCalled();
  });

  it('cannot save while there is a problem, and says what it is', async () => {
    setup({ ...emptyDraft('Schedule'), source: { filter: {} }, schedule: null });
    expect(screen.getByText(en.frameleaf_workflows.validation_schedule_required)).toBeInTheDocument();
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

  it('lets the closeness of a "looks like" search be changed', async () => {
    sdkMock.updateWorkflow.mockResolvedValue(workflow());
    const stored = workflow({ source: { filter: {}, semantic: { query: 'dog', maxDistance: 0.4 } } });
    setup(draftFromWorkflow(stored), stored);
    const which = screen.getByRole('region', { name: 'Which photos' });
    expect(within(which).getByText('Matches “dog”')).toBeInTheDocument();
    await fireEvent.change(within(which).getByRole('spinbutton', { name: 'Maximum semantic distance' }), {
      target: { value: '0.3' },
    });
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(sdkMock.updateWorkflow.mock.calls[0][0].workflowUpdateDto.source?.semantic).toEqual({
      query: 'dog',
      maxDistance: 0.3,
    });
  });

  it('saves an old filter step and its settings unchanged', async () => {
    sdkMock.updateWorkflow.mockResolvedValue(workflow());
    const stored = workflow({ steps: [step('core#assetFileFilter', { types: ['IMAGE'], minimum: 2 }, 1)] });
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
    const { onSaved } = setup(emptyDraft());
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
    const { onSaved } = setup(emptyDraft());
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
    const stored = workflow({ steps: [step('core#assetFileFilter', { types: ['IMAGE'] }, 1)] });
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
    ]);
  });

  describe('also run on photos already in my library', () => {
    const archive = () => step('core#assetArchive', {}, 3);
    const tick = () => screen.getByRole('checkbox', { name: 'Also run on photos already in my library' });

    it('runs the saved automation once, then unticks', async () => {
      const stored = workflow({ enabled: true });
      sdkMock.updateWorkflow.mockResolvedValue(stored);
      sdkMock.runWorkflow.mockResolvedValue({} as never);
      setup(draftFromWorkflow(stored), stored);
      await fireEvent.click(tick());
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));

      await vi.waitFor(() => expect(sdkMock.runWorkflow).toHaveBeenCalledOnce());
      expect(sdkMock.runWorkflow).toHaveBeenCalledWith({ id });
      await vi.waitFor(() => expect(tick()).not.toBeChecked());
      expect(confirmFrameleaf).not.toHaveBeenCalled();

      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await vi.waitFor(() => expect(sdkMock.updateWorkflow).toHaveBeenCalledTimes(2));
      expect(sdkMock.runWorkflow).toHaveBeenCalledOnce();
    });

    it('does not run anything for an automation that is off', async () => {
      const stored = workflow({ enabled: false });
      sdkMock.updateWorkflow.mockResolvedValue(stored);
      setup(draftFromWorkflow(stored), stored);
      expect(tick()).toBeDisabled();
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await vi.waitFor(() => expect(sdkMock.updateWorkflow).toHaveBeenCalled());
      expect(sdkMock.runWorkflow).not.toHaveBeenCalled();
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
      expect(vi.mocked(confirmFrameleaf).mock.calls[0][0].title).toBe(
        'This will change 214 photos already in your library',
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
});
