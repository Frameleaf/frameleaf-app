import {
  WorkflowIssueCode,
  WorkflowTrigger,
  WorkflowType,
  type PluginMethodResponseDto,
  type WorkflowApprovalResponseDto,
  type WorkflowResponseDto,
} from '@frameleaf/sdk';
import { toastManager } from '@frameleaf/ui';
import { fireEvent, screen, waitFor, within } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { beforeNavigate, goto } from '$app/navigation';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { emptyDiscoveryQuery } from '$lib/components/discovery/query';
import { confirmFrameleaf } from '$lib/frameleaf/confirm';
import { ensureLockedPin } from '$lib/frameleaf/locked-access';
import { workflowFromSearch } from '$lib/frameleaf/workflow-source';
import { renderWithTooltips } from '$tests/helpers';
import en from '../../../../../../i18n/en.json';
import AutomationsHome from './AutomationsHome.svelte';

vi.mock('$app/navigation', () => ({ beforeNavigate: vi.fn(), goto: vi.fn() }));
vi.mock('$lib/frameleaf/locked-access', () => ({ ensureLockedPin: vi.fn() }));
vi.mock('$lib/frameleaf/confirm', () => ({ confirmFrameleaf: vi.fn() }));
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
  needsAdvanced: false,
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
  sdkMock.getWorkflowSuggestions.mockResolvedValue([]);
  Element.prototype.scrollIntoView ??= () => {};
});

describe('AutomationsHome', () => {
  it('lists the automations with their summary and switch, and what needs attention with the reason', async () => {
    sdkMock.searchWorkflows.mockResolvedValue([workflow(), paused, broken]);
    renderWithTooltips(AutomationsHome, {});

    expect(await screen.findByRole('heading', { level: 1, name: 'Automations' })).toBeInTheDocument();
    await screen.findByRole('button', { name: /^Receipts/ });
    // On or off is said by the switch alone
    expect(opener('Receipts')).toHaveTextContent(/^Receipts\s*When a photo or video is added, archive\.$/);
    expect(within(row('Receipts')).getByRole('switch')).toHaveAttribute('aria-checked', 'true');
    expect(within(row('Old screenshots')).getByRole('switch')).toHaveAttribute('aria-checked', 'false');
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
    await waitFor(() => expect(within(row('Receipts')).getByRole('switch')).toHaveAttribute('aria-checked', 'false'));
    expect(screen.getByRole('status')).toHaveTextContent(en.automation_paused_toast);
  });

  it('does not turn on an automation that locks photos until there is a PIN (FL-2107)', async () => {
    plugins.pluginManager.methods = [method('assetLock', 'Lock')];
    const locking = workflow({
      enabled: false,
      steps: [{ id: 's1', method: 'core#assetLock', config: {}, enabled: true, extra: {}, storedSecrets: [] }],
    });
    sdkMock.searchWorkflows.mockResolvedValue([locking]);
    vi.mocked(ensureLockedPin).mockResolvedValue(false);
    renderWithTooltips(AutomationsHome, {});

    await fireEvent.click(await screen.findByRole('switch', { name: 'Receipts on or off' }));

    await waitFor(() => expect(ensureLockedPin).toHaveBeenCalled());
    expect(sdkMock.updateWorkflow).not.toHaveBeenCalled();
    await waitFor(() => expect(within(row('Receipts')).getByRole('switch')).toHaveAttribute('aria-checked', 'false'));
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
    expect(goto).toHaveBeenLastCalledWith('/automations', expect.objectContaining({ reset: false }));
  });

  it('opens a row in the editor and puts its id in the address', async () => {
    sdkMock.searchWorkflows.mockResolvedValue([workflow()]);
    renderWithTooltips(AutomationsHome, {});

    await fireEvent.click(await screen.findByRole('button', { name: /^Receipts/ }));

    expect(await screen.findByLabelText(en.automation_name)).toHaveValue('Receipts');
    // Kit 3 throws on `noScroll`/`keepFocus`; the page keeps its scroll and focus with `reset: false`
    expect(goto).toHaveBeenLastCalledWith(`/automations?automation=${workflow().id}`, { replace: false, reset: false });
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
    vi.mocked(confirmFrameleaf).mockResolvedValue(true);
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
      expect.objectContaining({ reset: false }),
    );

    // a template's automation is not stored yet, so going back asks before dropping it
    await fireEvent.click(screen.getByRole('button', { name: en.automation_back }));
    await waitFor(() => expect(confirmFrameleaf).toHaveBeenCalledOnce());
    // the heading's button; the empty list offers the same one
    await fireEvent.click((await screen.findAllByRole('button', { name: en.automation_new }))[0]);
    expect(await screen.findByLabelText(en.automation_name)).toHaveValue('');
  });

  it('opens a suggested template as the gallery does (FL-1979)', async () => {
    sdkMock.searchWorkflows.mockResolvedValue([]);
    sdkMock.getWorkflowSuggestions.mockResolvedValue([{ templateKey: 'core#archive-screenshots', count: 1240 }]);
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

    const suggested = await screen.findByRole('region', { name: en.automation_suggested });
    await fireEvent.click(within(suggested).getByRole('button', { name: 'Set up Archive screenshots' }));

    expect(await screen.findByLabelText(en.automation_name)).toHaveValue('Archive screenshots');
    expect(goto).toHaveBeenLastCalledWith(
      '/automations?automation=new&template=core%23archive-screenshots',
      expect.objectContaining({ reset: false }),
    );
  });

  it('imports a file as a paused, unsaved new automation in the address', async () => {
    sdkMock.searchWorkflows.mockResolvedValue([]);
    vi.mocked(confirmFrameleaf).mockResolvedValue(false);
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
    expect(goto).toHaveBeenLastCalledWith('/automations?automation=new', expect.objectContaining({ reset: false }));

    // nothing is stored yet, so going back asks first, and keeping it stays in the editor
    await fireEvent.click(screen.getByRole('button', { name: en.automation_back }));
    await waitFor(() => expect(confirmFrameleaf).toHaveBeenCalledOnce());
    expect(screen.getByLabelText(en.automation_name)).toHaveValue('From elsewhere');
  });
  it('says an unknown ?automation=<id> no longer exists and replaces the address with the list', async () => {
    sdkMock.searchWorkflows.mockResolvedValue([workflow()]);
    renderWithTooltips(AutomationsHome, { automation: 'gone' });

    expect(await screen.findByRole('alert')).toHaveTextContent(en.automation_not_found);
    expect(screen.queryByLabelText(en.automation_name)).not.toBeInTheDocument();
    expect(goto).toHaveBeenLastCalledWith('/automations', expect.objectContaining({ replace: true, reset: false }));
  });

  it('takes the deleted automation off the list without loading the list again', async () => {
    sdkMock.searchWorkflows.mockResolvedValue([workflow(), paused]);
    sdkMock.deleteWorkflow.mockResolvedValue(undefined as never);
    vi.mocked(confirmFrameleaf).mockResolvedValue(true);
    renderWithTooltips(AutomationsHome, { automation: workflow().id });
    await screen.findByLabelText(en.automation_name);

    await fireEvent.click(screen.getByRole('button', { name: 'More' }));
    await fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete' }));

    expect(await screen.findByRole('status')).toHaveTextContent(en.automation_deleted);
    expect(sdkMock.deleteWorkflow).toHaveBeenCalledWith({ id: workflow().id });
    expect(screen.queryByRole('button', { name: /^Receipts/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Old screenshots/ })).toBeInTheDocument();
    expect(sdkMock.searchWorkflows).toHaveBeenCalledTimes(1);
    expect(goto).toHaveBeenLastCalledWith('/automations', expect.objectContaining({ reset: false }));
    // FL-2245: the counts read again afterwards never ask about the automation that is gone
    const deletedAt = sdkMock.deleteWorkflow.mock.invocationCallOrder[0];
    const askedAfter = sdkMock.getWorkflowWaiting.mock.calls.filter(
      (_, i) => sdkMock.getWorkflowWaiting.mock.invocationCallOrder[i] > deletedAt,
    );
    expect(askedAfter).toEqual([[{ id: paused.id }]]);
  });

  it('takes an automation made and deleted in the same visit off the list', async () => {
    const created = workflow({ id: '00000000-0000-4000-8000-000000000070', name: 'Archive screenshots' });
    sdkMock.searchWorkflows.mockResolvedValue([paused]);
    sdkMock.createWorkflow.mockResolvedValue(created);
    sdkMock.deleteWorkflow.mockResolvedValue(undefined as never);
    vi.mocked(confirmFrameleaf).mockResolvedValue(true);
    plugins.pluginManager.templates = [
      {
        key: 'core#archive-screenshots',
        title: 'Archive screenshots',
        description: '',
        trigger: 'AssetCreate',
        uiHints: [],
        steps: [{ method: 'core#assetArchive', config: {}, enabled: true }],
      },
    ];
    renderWithTooltips(AutomationsHome, { automation: 'new', template: 'core#archive-screenshots' });
    await screen.findByLabelText(en.automation_name);
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(sdkMock.createWorkflow).toHaveBeenCalled());

    await fireEvent.click(await screen.findByRole('button', { name: 'More' }));
    await fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete' }));

    expect(await screen.findByRole('status')).toHaveTextContent(en.automation_deleted);
    expect(sdkMock.deleteWorkflow).toHaveBeenCalledWith({ id: created.id });
    // the template of the same name is still offered below; the list of automations is what matters
    const list = screen.getAllByRole('list')[0];
    expect(within(list).queryByRole('button', { name: /^Archive screenshots/ })).not.toBeInTheDocument();
    expect(within(list).getByRole('button', { name: /^Old screenshots/ })).toBeInTheDocument();
  });

  it('adds a saved new automation to the list and replaces the address with its id', async () => {
    const created = workflow({ id: '00000000-0000-4000-8000-000000000069', name: 'Archive screenshots' });
    sdkMock.searchWorkflows.mockResolvedValue([paused]);
    sdkMock.createWorkflow.mockResolvedValue(created);
    plugins.pluginManager.templates = [
      {
        key: 'core#archive-screenshots',
        title: 'Archive screenshots',
        description: '',
        trigger: 'AssetCreate',
        uiHints: [],
        steps: [{ method: 'core#assetArchive', config: {}, enabled: true }],
      },
    ];
    renderWithTooltips(AutomationsHome, { automation: 'new', template: 'core#archive-screenshots' });
    await screen.findByLabelText(en.automation_name);

    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() =>
      expect(goto).toHaveBeenLastCalledWith(
        `/automations?automation=${created.id}`,
        expect.objectContaining({ replace: true, reset: false }),
      ),
    );
    // the editor says it saved; the list does not say it again later
    expect(screen.getByText(en.automation_saved)).toHaveAttribute('role', 'status');
    await fireEvent.click(screen.getByRole('button', { name: en.automation_back }));
    // the first list is the automations; the templates follow
    const list = (await screen.findAllByRole('list'))[0];
    expect(within(list).getByRole('button', { name: /^Archive screenshots/ })).toBeInTheDocument();
    expect(within(list).getByRole('button', { name: /^Old screenshots/ })).toBeInTheDocument();
    expect(screen.queryByText(en.automation_saved)).not.toBeInTheDocument();
    expect(confirmFrameleaf).not.toHaveBeenCalled();
  });

  it('deletes an automation from its menu once confirmed, and keeps it when declined (FL-2119)', async () => {
    sdkMock.searchWorkflows.mockResolvedValue([workflow(), paused]);
    sdkMock.deleteWorkflow.mockResolvedValue(undefined as never);
    renderWithTooltips(AutomationsHome, {});
    const remove = async () => {
      await fireEvent.click(await screen.findByRole('button', { name: 'More for Receipts' }));
      await fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete' }));
    };

    vi.mocked(confirmFrameleaf).mockResolvedValueOnce(false);
    await remove();
    expect(sdkMock.deleteWorkflow).not.toHaveBeenCalled();
    expect(opener('Receipts')).toBeInTheDocument();

    vi.mocked(confirmFrameleaf).mockResolvedValueOnce(true);
    await remove();
    expect(await screen.findByText(en.automation_deleted)).toBeInTheDocument();
    expect(sdkMock.deleteWorkflow).toHaveBeenCalledWith({ id: workflow().id });
    expect(screen.queryByRole('button', { name: /^Receipts/ })).not.toBeInTheDocument();
    expect(opener('Old screenshots')).toBeInTheDocument();
  });

  it('duplicates an automation as a copy that is off and not stored until it is saved (FL-2119)', async () => {
    const warn = vi.spyOn(toastManager, 'warning');
    const stored = { ...workflow().steps[0], storedSecrets: ['headerValue'] };
    sdkMock.searchWorkflows.mockResolvedValue([workflow({ steps: [stored] })]);
    sdkMock.createWorkflow.mockResolvedValue(workflow({ id: '00000000-0000-4000-8000-000000000071' }));
    sdkMock.getWorkflowForShare.mockResolvedValue({
      name: 'Receipts',
      description: null,
      trigger: WorkflowTrigger.AssetCreate,
      extra: {},
      steps: [{ method: 'core#assetArchive', config: {}, enabled: true, extra: {} }],
    } as never);
    renderWithTooltips(AutomationsHome, {});

    await fireEvent.click(await screen.findByRole('button', { name: 'More for Receipts' }));
    await fireEvent.click(await screen.findByRole('menuitem', { name: 'Duplicate' }));

    expect(await screen.findByLabelText(en.automation_name)).toHaveValue('Receipts (copy)');
    expect(warn).toHaveBeenCalledWith(en.automation_duplicate_secrets);
    expect(sdkMock.createWorkflow).not.toHaveBeenCalled();
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(sdkMock.createWorkflow).toHaveBeenCalled());
    expect(sdkMock.createWorkflow.mock.calls[0][0].workflowCreateDto).toMatchObject({
      name: 'Receipts (copy)',
      enabled: false,
      steps: [{ method: 'core#assetArchive' }],
    });
    expect(sdkMock.updateWorkflow).not.toHaveBeenCalled();
  });

  it('says so when an export fails', async () => {
    sdkMock.searchWorkflows.mockResolvedValue([workflow()]);
    sdkMock.getWorkflowForShare.mockRejectedValue(new Error('down'));
    renderWithTooltips(AutomationsHome, {});

    await fireEvent.click(await screen.findByRole('button', { name: 'More for Receipts' }));
    await fireEvent.click(await screen.findByRole('menuitem', { name: 'Export' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(en.automation_export_failed);
  });

  describe('run once on my library (FL-1970)', () => {
    const runOnce = async (name: string) => {
      await fireEvent.click(await screen.findByRole('button', { name: `More for ${name}` }));
      await fireEvent.click(await screen.findByRole('menuitem', { name: en.automation_run_once }));
    };
    const tidy = workflow({ id: '00000000-0000-4000-8000-000000000064', name: 'Tidy', enabled: false, steps: [] });

    it('asks first, saying what will happen, then runs an automation that is off once, leaving it off', async () => {
      sdkMock.searchWorkflows.mockResolvedValue([tidy]);
      sdkMock.runWorkflow.mockResolvedValue({} as never);
      vi.mocked(confirmFrameleaf).mockResolvedValue(true);
      renderWithTooltips(AutomationsHome, {});

      await runOnce('Tidy');

      await waitFor(() => expect(sdkMock.runWorkflow).toHaveBeenCalledExactlyOnceWith({ id: tidy.id }));
      expect(await screen.findByRole('status')).toHaveTextContent(
        en.automation_run_once_started.replace('{name}', 'Tidy'),
      );
      // nothing is hidden, locked or archived, so the button is the normal one
      expect(vi.mocked(confirmFrameleaf).mock.calls[0][0]).toEqual({
        title: en.automation_run_once_confirm_title,
        prompt: `${en.automation_run_once_confirm_prompt_unknown} ${en.automation_run_once_confirm_stays_off}`,
        confirmText: en.automation_backfill_confirm,
        cancelText: en.cancel,
        danger: false,
      });
      expect(sdkMock.updateWorkflow).not.toHaveBeenCalled();
      expect(within(row('Tidy')).getByRole('switch')).toHaveAttribute('aria-checked', 'false');
    });

    it('asks first for one that archives photos, and runs nothing when declined', async () => {
      sdkMock.searchWorkflows.mockResolvedValue([paused]);
      vi.mocked(confirmFrameleaf).mockResolvedValue(false);
      renderWithTooltips(AutomationsHome, {});

      await runOnce('Old screenshots');

      await waitFor(() => expect(confirmFrameleaf).toHaveBeenCalledOnce());
      expect(vi.mocked(confirmFrameleaf).mock.calls[0][0]).toEqual(
        expect.objectContaining({
          title: en.automation_backfill_change_unknown,
          prompt: expect.stringContaining(en.automation_run_once_confirm_prompt_unknown),
          danger: true,
        }),
      );
      expect(sdkMock.runWorkflow).not.toHaveBeenCalled();
    });

    it('says what went wrong when it cannot run', async () => {
      sdkMock.searchWorkflows.mockResolvedValue([tidy]);
      sdkMock.runWorkflow.mockRejectedValue(new Error('down'));
      vi.mocked(confirmFrameleaf).mockResolvedValue(true);
      renderWithTooltips(AutomationsHome, {});

      await runOnce('Tidy');

      expect(await screen.findByRole('alert')).toHaveTextContent(en.automation_run_once_failed);
    });

    it('is not offered for an automation that needs attention', async () => {
      sdkMock.searchWorkflows.mockResolvedValue([broken]);
      renderWithTooltips(AutomationsHome, {});

      await fireEvent.click(await screen.findByRole('button', { name: 'More for Faces' }));
      await screen.findByRole('menuitem', { name: 'Export' });
      expect(screen.queryByRole('menuitem', { name: en.automation_run_once })).toBeNull();
    });
  });

  describe('a template the address names (FL-1970)', () => {
    const hidden = {
      key: 'core#share-everything',
      title: 'Share everything',
      description: 'Every photo',
      trigger: 'AssetCreate',
      uiHints: [],
      steps: [{ method: 'core#assetShare', config: {}, enabled: true }],
    };

    it('does not open one the gallery leaves out, says so, and keeps saying so on the list', async () => {
      sdkMock.searchWorkflows.mockResolvedValue([]);
      plugins.pluginManager.templates = [hidden];
      const { rerender } = renderWithTooltips(AutomationsHome, { automation: 'new', template: hidden.key });

      expect(await screen.findByRole('alert')).toHaveTextContent(en.automation_template_unusable);
      expect(screen.queryByLabelText(en.automation_name)).not.toBeInTheDocument();
      expect(goto).toHaveBeenLastCalledWith('/automations', expect.objectContaining({ replace: true, reset: false }));

      // the address follows: the list is shown with the error still there
      await rerender({ componentProps: { automation: undefined, template: undefined } } as never);
      await screen.findByText(en.automation_empty_title);
      expect(screen.getByRole('alert')).toHaveTextContent(en.automation_template_unusable);
    });
  });

  it('says so when a file cannot be imported, and stays on the list', async () => {
    sdkMock.searchWorkflows.mockResolvedValue([]);
    renderWithTooltips(AutomationsHome, {});
    await screen.findByText(en.automation_empty_title);
    const file = new File(['not json'], 'automation.json', { type: 'application/json' });

    await fireEvent.change(screen.getByTestId('automation-import-input'), { target: { files: [file] } });

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(en.frameleaf_workflows.validation_json_syntax);
    expect(alert.textContent).not.toMatch(/json/i);
    expect(screen.queryByLabelText(en.automation_name)).not.toBeInTheDocument();
  });

  it('opens ?automation=new&workflowAlbum=… as a draft that adds matching photos to that album', async () => {
    sdkMock.searchWorkflows.mockResolvedValue([]);
    sdkMock.createWorkflow.mockResolvedValue(workflow());
    renderWithTooltips(AutomationsHome, { automation: 'new', workflowAlbum: 'album-1', workflowName: 'Summer' });
    expect(await screen.findByLabelText(en.automation_name)).toHaveValue('Summer');

    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(sdkMock.createWorkflow).toHaveBeenCalled());
    // FL-2119: it starts when a photo is added, with no conditions copied from a search that was never made
    const dto = sdkMock.createWorkflow.mock.calls[0][0].workflowCreateDto;
    expect(dto.trigger).toBe('AssetCreate');
    expect(dto.source).toBeUndefined();
    expect(dto.steps).toEqual([
      expect.objectContaining({ method: 'frameleaf-plugin-core#assetAddToAlbums', config: { albumIds: ['album-1'] } }),
    ]);
  });

  describe('leaving unsaved changes', () => {
    const leave = (url: string, type = 'link') => {
      const cancel = vi.fn();
      const guard = vi.mocked(beforeNavigate).mock.calls.at(-1)![0];
      guard({ cancel, to: { url: new URL(url, location.origin) }, type } as never);
      return cancel;
    };

    const editName = async () => {
      sdkMock.searchWorkflows.mockResolvedValue([workflow()]);
      renderWithTooltips(AutomationsHome, { automation: workflow().id });
      const name = await screen.findByLabelText(en.automation_name);
      await fireEvent.input(name, { target: { value: 'Receipts and bills' } });
      return name;
    };

    it('asks first, and keeping the changes stays in the editor with the draft', async () => {
      vi.mocked(confirmFrameleaf).mockResolvedValue(false);
      const name = await editName();

      const cancel = leave('/photos');

      expect(cancel).toHaveBeenCalled();
      await waitFor(() => expect(confirmFrameleaf).toHaveBeenCalledOnce());
      expect(name).toHaveValue('Receipts and bills');
      expect(goto).not.toHaveBeenCalledWith(expect.objectContaining({ pathname: '/photos' }));
    });

    it('goes on once the changes are discarded, by a link or the browser’s Back', async () => {
      vi.mocked(confirmFrameleaf).mockResolvedValue(true);
      await editName();

      expect(leave('/automations', 'popstate')).toHaveBeenCalled();

      await waitFor(() => expect(goto).toHaveBeenLastCalledWith(new URL('/automations', location.origin)));
      expect(confirmFrameleaf).toHaveBeenCalledOnce();
    });

    it('leaves for another site with a full page load, not the app router', async () => {
      vi.mocked(confirmFrameleaf).mockResolvedValue(true);
      await editName();
      const calls = vi.mocked(goto).mock.calls.length;
      const assign = vi.fn();
      vi.stubGlobal('location', { origin: location.origin, assign });
      try {
        expect(leave('https://elsewhere.example/help')).toHaveBeenCalled();

        await waitFor(() => expect(assign).toHaveBeenCalledWith('https://elsewhere.example/help'));
        expect(vi.mocked(goto).mock.calls.length).toBe(calls);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('lets the page go without asking when nothing changed', async () => {
      sdkMock.searchWorkflows.mockResolvedValue([workflow()]);
      renderWithTooltips(AutomationsHome, { automation: workflow().id });
      await screen.findByLabelText(en.automation_name);

      expect(leave('/photos')).not.toHaveBeenCalled();
      expect(confirmFrameleaf).not.toHaveBeenCalled();
    });
  });

  describe('photos waiting (FL-2017)', () => {
    const day = 24 * 3_600_000;
    const request = (workflowId: string, n: number, askedAgo = 0, daysLeft = 3): WorkflowApprovalResponseDto => ({
      id: `${workflowId}-${n}`,
      workflowId,
      workflowName: 'stale name',
      assetId: `asset-${workflowId}-${n}`,
      askedAt: new Date(Date.now() - askedAgo * day).toISOString(),
      answerBy: new Date(Date.now() + daysLeft * day + 60_000).toISOString(),
    });
    const section = () => screen.queryByRole('region', { name: /^Waiting for your answer/ });
    const group = (name: string) => within(section()!).getByRole('article', { name });

    let toast: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      toast = vi.spyOn(toastManager, 'primary').mockImplementation(() => '' as never);
    });

    it('groups the requests by automation in list order, the earliest deadline saying when it gives up, eight photos at first', async () => {
      sdkMock.searchWorkflows.mockResolvedValue([workflow(), paused]);
      sdkMock.getWorkflowApprovals.mockResolvedValue([
        request(paused.id, 1),
        ...Array.from({ length: 11 }, (_, i) => request(workflow().id, i + 1, 0, 6)),
        // gives up first, so its deadline is the group's
        request(workflow().id, 12, 2, 2),
      ]);
      renderWithTooltips(AutomationsHome, {});

      await waitFor(() => expect(section()).toBeInTheDocument());
      expect(within(section()!).getByRole('heading', { level: 2 })).toHaveTextContent('Waiting for your answer 13');
      expect(
        within(section()!)
          .getAllByRole('article')
          .map((item) => item.getAttribute('aria-label')),
      ).toEqual(['Receipts', 'Old screenshots']);
      expect(group('Receipts')).toHaveTextContent('12 photos · gives up in 2 days');
      expect(group('Old screenshots')).toHaveTextContent('1 photo · gives up in 3 days');
      expect(within(group('Receipts')).getAllByRole('button', { name: /^Yes, photo/ })).toHaveLength(8);
      expect(within(group('Receipts')).getByRole('link', { name: 'Open photo 1 of 12' })).toHaveAttribute(
        'href',
        `/photos/asset-${workflow().id}-1`,
      );

      await fireEvent.click(within(group('Receipts')).getByRole('button', { name: 'Show all 12' }));
      expect(within(group('Receipts')).getAllByRole('button', { name: /^No, photo/ })).toHaveLength(12);
      expect(within(group('Receipts')).queryByRole('button', { name: /^Show all/ })).not.toBeInTheDocument();
    });

    it('answers one photo, which leaves the list and its count; an emptied group and section go', async () => {
      sdkMock.searchWorkflows.mockResolvedValue([workflow(), paused]);
      sdkMock.getWorkflowApprovals
        .mockResolvedValueOnce([request(workflow().id, 1), request(paused.id, 1)])
        .mockResolvedValueOnce([request(paused.id, 1)])
        .mockResolvedValue([]);
      // the server counts an answered photo until its next pass; the automation that is off holds it after that too
      sdkMock.getWorkflowWaiting.mockImplementation(({ id }) => Promise.resolve({ count: id === paused.id ? 3 : 1 }));
      sdkMock.answerWorkflowApproval.mockResolvedValueOnce(undefined as never).mockRejectedValueOnce({ status: 400 });
      renderWithTooltips(AutomationsHome, {});

      await waitFor(() => expect(section()).toBeInTheDocument());
      expect(within(row('Receipts')).getByText('1 waiting')).toBeInTheDocument();
      await fireEvent.click(within(group('Receipts')).getByRole('button', { name: 'No, photo 1' }));

      expect(sdkMock.answerWorkflowApproval).toHaveBeenCalledWith({
        id: `${workflow().id}-1`,
        workflowApprovalAnswerDto: { answer: 'no' },
      });
      await waitFor(() => expect(within(section()!).queryByRole('article', { name: 'Receipts' })).toBeNull());
      expect(toast).toHaveBeenCalledWith(en.automation_approvals_answered);
      await waitFor(() => expect(within(row('Receipts')).queryByText(/waiting/)).toBeNull());
      expect(within(row('Old screenshots')).getByText('3 waiting')).toBeInTheDocument();

      // answered already somewhere else (400): it goes as an answered one does, and so does the section
      await fireEvent.click(within(group('Old screenshots')).getByRole('button', { name: 'Yes, photo 1' }));
      await waitFor(() => expect(section()).toBeNull());
      expect(within(row('Old screenshots')).getByText('3 waiting')).toBeInTheDocument();
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it('answers a whole group with Yes to all, and keeps what failed with a message', async () => {
      sdkMock.searchWorkflows.mockResolvedValue([workflow()]);
      sdkMock.getWorkflowApprovals
        .mockResolvedValueOnce([1, 2, 3].map((n) => request(workflow().id, n)))
        .mockResolvedValue([request(workflow().id, 2)]);
      sdkMock.answerWorkflowApproval.mockImplementation(({ id }) =>
        id.endsWith('-2') ? Promise.reject(new Error('down')) : Promise.resolve(undefined as never),
      );
      renderWithTooltips(AutomationsHome, {});

      await waitFor(() => expect(section()).toBeInTheDocument());
      await fireEvent.click(within(group('Receipts')).getByRole('button', { name: 'Yes to all' }));

      expect(sdkMock.answerWorkflowApproval).toHaveBeenCalledTimes(3);
      expect(sdkMock.answerWorkflowApproval).toHaveBeenCalledWith({
        id: `${workflow().id}-3`,
        workflowApprovalAnswerDto: { answer: 'yes' },
      });
      expect(await within(section()!).findByRole('alert')).toHaveTextContent(en.automation_approvals_failed);
      expect(group('Receipts')).toHaveTextContent('1 photo ·');
      expect(toast).toHaveBeenCalledTimes(1);
    });

    it('shows the next requests once the ones it was handed are answered', async () => {
      sdkMock.searchWorkflows.mockResolvedValue([workflow()]);
      sdkMock.getWorkflowApprovals
        .mockResolvedValueOnce([request(workflow().id, 1)])
        .mockResolvedValue([request(workflow().id, 2), request(workflow().id, 3)]);
      sdkMock.answerWorkflowApproval.mockResolvedValue(undefined as never);
      renderWithTooltips(AutomationsHome, {});

      await waitFor(() => expect(section()).toBeInTheDocument());
      await fireEvent.click(within(group('Receipts')).getByRole('button', { name: 'Yes to all' }));
      await waitFor(() => expect(group('Receipts')).toHaveTextContent('2 photos ·'));
    });

    it('shows nothing to answer, no count and no held note when nothing waits', async () => {
      sdkMock.searchWorkflows.mockResolvedValue([workflow(), paused]);
      sdkMock.getWorkflowApprovals.mockRejectedValue(new Error('down'));
      sdkMock.getWorkflowWaiting.mockResolvedValue({ count: 0 });
      renderWithTooltips(AutomationsHome, {});

      await screen.findByRole('button', { name: /^Receipts/ });
      await waitFor(() => expect(sdkMock.getWorkflowWaiting).toHaveBeenCalledTimes(2));
      expect(section()).toBeNull();
      expect(screen.queryByText(/waiting|held/)).toBeNull();
    });

    it('says how many photos wait in a row, and that an automation that is off holds them', async () => {
      sdkMock.searchWorkflows.mockResolvedValue([workflow(), paused]);
      sdkMock.getWorkflowWaiting.mockResolvedValue({ count: 1200 });
      renderWithTooltips(AutomationsHome, {});

      await screen.findByRole('button', { name: /^Receipts/ });
      expect(await within(row('Receipts')).findByText('1,200 waiting')).toBeInTheDocument();
      // on: the photos are only waiting, nothing is held
      expect(within(row('Receipts')).queryByText(/held/)).toBeNull();
      expect(within(row('Old screenshots')).getByText('1,200 waiting')).toBeInTheDocument();
      expect(
        within(row('Old screenshots')).getByText('Off: 1,200 photos are held until you turn it back on.'),
      ).toBeInTheDocument();
    });
  });
});
