import { WorkflowTrigger, WorkflowType, type PluginMethodResponseDto, type WorkflowResponseDto } from '@frameleaf/sdk';
import { fireEvent, render, screen, within } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { draftFromWorkflow, emptyDraft, type WorkflowDraft } from '$lib/frameleaf/workflows';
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
  render(AutomationEditor, { workflow: stored, draft, onSaved, onBack: vi.fn() });
  return { onSaved };
};

beforeEach(() => {
  addMessages('dev', en);
  vi.resetAllMocks();
  plugins.pluginManager.methods = [
    method('assetFileFilter', 'Filter by file', ['Filter']),
    method('assetArchive', 'Archive'),
  ];
});

describe('AutomationEditor', () => {
  it('shows the four cards in order', () => {
    setup(emptyDraft());
    const headings = screen.getAllByRole('heading').map((heading) => heading.textContent?.trim());
    expect(headings).toEqual(['When', 'Which photos', 'Only if', 'Do this']);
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
});
