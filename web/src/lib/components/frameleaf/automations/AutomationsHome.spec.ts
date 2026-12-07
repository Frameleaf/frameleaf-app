import {
  WorkflowIssueCode,
  WorkflowTrigger,
  WorkflowType,
  type PluginMethodResponseDto,
  type WorkflowResponseDto,
} from '@frameleaf/sdk';
import { fireEvent, screen, waitFor, within } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { goto } from '$app/navigation';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { emptyDiscoveryQuery } from '$lib/components/discovery/query';
import { workflowFromSearch } from '$lib/frameleaf/workflow-source';
import { renderWithTooltips } from '$tests/helpers';
import en from '../../../../../../i18n/en.json';
import AutomationsHome from './AutomationsHome.svelte';

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$lib/frameleaf/workflow-source', async (original) => {
  const actual = await original<typeof import('$lib/frameleaf/workflow-source')>();
  return { ...actual, workflowFromSearch: vi.fn(actual.workflowFromSearch) };
});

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
      { trigger: 'AssetChanged', types: ['AssetV1'] },
    ],
    eventTriggers: [],
    templates: [] as unknown[],
    ready: () => Promise.resolve(),
  },
}));
vi.mock('$lib/managers/plugin-manager.svelte', () => plugins);

const workflow = (overrides: Partial<WorkflowResponseDto> = {}): WorkflowResponseDto => ({
  id: '00000000-0000-4000-8000-000000000061',
  name: 'Receipts',
  description: null,
  trigger: WorkflowTrigger.AssetCreate,
  enabled: true,
  logging: true,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  extra: {},
  issues: [],
  steps: [{ id: 's1', method: 'core#assetArchive', config: {}, enabled: true, extra: {}, storedSecrets: [] }],
  ...overrides,
});

const paused = workflow({ id: '00000000-0000-4000-8000-000000000062', name: 'Old screenshots', enabled: false });
const broken = workflow({
  id: '00000000-0000-4000-8000-000000000063',
  name: 'Faces',
  enabled: false,
  issues: [{ step: 0, code: WorkflowIssueCode.MethodUnavailable, message: 'gone' }],
  steps: [{ id: 's2', method: 'third-party#faces', config: {}, enabled: true, extra: {}, storedSecrets: [] }],
});

const opener = (name: string) => screen.getByRole('button', { name: new RegExp(`^${name}`) });
const row = (name: string) => opener(name).closest('li')!;

beforeEach(() => {
  addMessages('dev', en);
  vi.resetAllMocks();
  plugins.pluginManager.methods = [method('assetArchive', 'Archive')];
  plugins.pluginManager.templates = [];
  sdkMock.getWorkflowCapabilities.mockResolvedValue({ timezone: 'UTC', sourceFilters: true } as never);
  sdkMock.previewWorkflow.mockReturnValue(new Promise(() => {}) as never);
  Element.prototype.scrollIntoView ??= () => {};
});

describe('AutomationsHome', () => {
  it('lists the automations with their summary and On, Paused or Needs attention with the reason', async () => {
    sdkMock.searchWorkflows.mockResolvedValue([workflow(), paused, broken]);
    renderWithTooltips(AutomationsHome, {});

    expect(await screen.findByRole('heading', { level: 1, name: 'Automations' })).toBeInTheDocument();
    await screen.findByRole('button', { name: /^Receipts/ });
    expect(opener('Receipts')).toHaveTextContent(/^Receipts\s*When a photo or video is added, archive\.\s*On$/);
    expect(opener('Old screenshots')).toHaveTextContent(/Paused$/);
    expect(within(opener('Faces')).getByText(/^Needs attention · Step 1/)).toBeInTheDocument();
    // a paused automation the server cannot run cannot be turned on from the list
    expect(within(row('Faces')).getByRole('switch')).toBeDisabled();
    expect(within(row('Receipts')).getByRole('switch')).toBeEnabled();
  });

  it('invites a first automation when there are none, and says so in place when the list cannot load', async () => {
    sdkMock.searchWorkflows.mockRejectedValueOnce(new Error('down')).mockResolvedValue([]);
    renderWithTooltips(AutomationsHome, {});

    expect(await screen.findByText(en.automation_load_failed)).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText(en.automation_empty_title)).toBeInTheDocument();
    expect(sdkMock.searchWorkflows).toHaveBeenCalledTimes(2);
  });

  it('turns an automation off and on with its switch', async () => {
    sdkMock.searchWorkflows.mockResolvedValue([workflow()]);
    sdkMock.updateWorkflow.mockResolvedValue(workflow({ enabled: false }));
    renderWithTooltips(AutomationsHome, {});

    await fireEvent.click(await screen.findByRole('switch', { name: 'Receipts on or off' }));

    expect(sdkMock.updateWorkflow).toHaveBeenCalledWith({ id: workflow().id, workflowUpdateDto: { enabled: false } });
    await waitFor(() => expect(opener('Receipts')).toHaveTextContent(/Paused$/));
  });

  it('puts the switch back when the change fails', async () => {
    sdkMock.searchWorkflows.mockResolvedValue([paused]);
    sdkMock.updateWorkflow.mockRejectedValue(new Error('down'));
    renderWithTooltips(AutomationsHome, {});

    const toggle = await screen.findByRole('switch', { name: 'Old screenshots on or off' });
    await fireEvent.click(toggle);

    expect(sdkMock.updateWorkflow).toHaveBeenCalledWith({ id: paused.id, workflowUpdateDto: { enabled: true } });
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(toggle).toHaveAttribute('aria-checked', 'false');
  });

  it('opens ?automation=<id> in the editor, and Back returns to the list without the parameter', async () => {
    sdkMock.searchWorkflows.mockResolvedValue([workflow(), paused]);
    renderWithTooltips(AutomationsHome, { automation: paused.id });

    expect(await screen.findByLabelText(en.automation_name)).toHaveValue('Old screenshots');
    await fireEvent.click(screen.getByRole('button', { name: en.automation_back }));

    expect(await screen.findByRole('heading', { level: 1, name: 'Automations' })).toBeInTheDocument();
    expect(goto).toHaveBeenLastCalledWith('/automations', expect.anything());
  });

  it('opens a row in the editor and puts its id in the address', async () => {
    sdkMock.searchWorkflows.mockResolvedValue([workflow()]);
    renderWithTooltips(AutomationsHome, {});

    await fireEvent.click(await screen.findByRole('button', { name: /^Receipts/ }));

    expect(await screen.findByLabelText(en.automation_name)).toHaveValue('Receipts');
    expect(goto).toHaveBeenLastCalledWith(`/automations?automation=${workflow().id}`, expect.anything());
  });

  it('opens ?automation=new&workflowQuery=… as a new draft built from the search', async () => {
    sdkMock.searchWorkflows.mockResolvedValue([]);
    const query = { ...emptyDiscoveryQuery(), text: 'dog' };
    renderWithTooltips(AutomationsHome, {
      automation: 'new',
      workflowQuery: JSON.stringify(query),
      workflowName: 'Dogs',
    });

    expect(await screen.findByLabelText(en.automation_name)).toHaveValue('Dogs');
    expect(workflowFromSearch).toHaveBeenCalledWith(query, 'Dogs');
  });

  it('opens a new automation from New automation and from a template', async () => {
    sdkMock.searchWorkflows.mockResolvedValue([]);
    plugins.pluginManager.templates = [
      {
        key: 'core#archive-screenshots',
        title: 'Archive screenshots',
        description: 'Moves screenshots out of the way.',
        trigger: 'AssetCreate',
        uiHints: [],
        steps: [{ method: 'core#assetArchive', config: {}, enabled: true }],
      },
    ];
    renderWithTooltips(AutomationsHome, {});

    await fireEvent.click(await screen.findByRole('button', { name: /Archive screenshots/ }));

    expect(await screen.findByLabelText(en.automation_name)).toHaveValue('Archive screenshots');
    expect(goto).toHaveBeenLastCalledWith(
      '/automations?automation=new&template=core%23archive-screenshots',
      expect.anything(),
    );

    await fireEvent.click(screen.getByRole('button', { name: en.automation_back }));
    // the heading's button; the empty list offers the same one
    await fireEvent.click((await screen.findAllByRole('button', { name: en.automation_new }))[0]);
    expect(await screen.findByLabelText(en.automation_name)).toHaveValue('');
  });

  it('imports a file as a paused new automation', async () => {
    sdkMock.searchWorkflows.mockResolvedValue([]);
    renderWithTooltips(AutomationsHome, {});
    await screen.findByText(en.automation_empty_title);
    const file = new File(
      [JSON.stringify({ name: 'From elsewhere', trigger: 'AssetCreate', enabled: true, steps: [] })],
      'automation.json',
      { type: 'application/json' },
    );

    await fireEvent.change(screen.getByTestId('automation-import-input'), { target: { files: [file] } });

    expect(await screen.findByLabelText(en.automation_name)).toHaveValue('From elsewhere');
    expect(screen.getByRole('switch', { name: en.automation_switch })).toHaveAttribute('aria-checked', 'false');
  });
});
