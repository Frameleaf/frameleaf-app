import {
  WorkflowTrigger,
  WorkflowType,
  type PluginMethodResponseDto,
  type PluginTemplateResponseDto,
  type WorkflowResponseDto,
} from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { goto } from '$app/navigation';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { confirmFrameleaf } from '$lib/frameleaf/confirm';
import { getWorkflowSuggestions } from '$lib/frameleaf/workflow-suggestions';
import { renderWithTooltips } from '$tests/helpers';
import en from '../../../../../../i18n/en.json';
import AutomationTemplates from './AutomationTemplates.svelte';
import AutomationsHome from './AutomationsHome.svelte';

vi.mock('$app/navigation', () => ({ beforeNavigate: vi.fn(), goto: vi.fn() }));
vi.mock('$lib/frameleaf/confirm', () => ({ confirmFrameleaf: vi.fn() }));
vi.mock('$lib/frameleaf/workflow-suggestions', () => ({
  getWorkflowSuggestions: vi.fn(),
  dismissWorkflowSuggestion: vi.fn(),
}));

const method = (name: string, title: string): PluginMethodResponseDto => ({
  key: `core#${name}`,
  name,
  title,
  description: '',
  types: [WorkflowType.AssetV1],
  frameleafEvents: false,
  uiHints: [],
  hostFunctions: false,
  allowedHosts: [],
  schema: { type: 'object', properties: {} },
});

const plugins = vi.hoisted(() => ({
  pluginManager: {
    methods: [] as PluginMethodResponseDto[],
    triggers: [{ trigger: 'AssetCreate', types: ['AssetV1'] }],
    eventTriggers: [],
    templates: [] as unknown[],
    ready: () => Promise.resolve(),
  },
}));
vi.mock('$lib/managers/plugin-manager.svelte', () => plugins);

const template = (overrides: Partial<PluginTemplateResponseDto> = {}): PluginTemplateResponseDto => ({
  key: 'third-party#archive-everything',
  title: 'Archive everything',
  description: 'Every new photo',
  trigger: WorkflowTrigger.AssetCreate,
  uiHints: [],
  categories: ['tidy'],
  steps: [{ method: 'core#assetArchive', config: {}, enabled: true }],
  ...overrides,
});

const many = (count: number) =>
  Array.from({ length: count }, (_, index) =>
    template({
      key: `third-party#t-${index + 1}`,
      title: `Template ${index + 1}`,
      categories: index % 2 === 0 ? ['video'] : ['tidy'],
    }),
  );

const cards = () => within(screen.getByRole('tabpanel')).queryAllByRole('listitem');

/** A template with one text blank: the web address its webhook sends to. */
const webhook = template({
  key: 'immich-plugin-core#webhook-new',
  title: 'Tell my home server about new photos',
  description: 'Any photo',
  icon: 'mdiWebhook',
  categories: ['safety', 'work'],
  steps: [{ method: 'core#webhook', config: { url: '', method: 'POST' } }],
  blanks: [{ key: 'url', kind: 'text', label: 'Web address to send to', path: 'steps.0.config.url' }],
});

const created = (overrides: Partial<WorkflowResponseDto> = {}): WorkflowResponseDto => ({
  id: '00000000-0000-4000-8000-000000000081',
  name: 'Tell my home server about new photos',
  description: null,
  trigger: WorkflowTrigger.AssetCreate,
  enabled: false,
  logging: true,
  createdAt: '2026-12-07T00:00:00.000Z',
  updatedAt: '2026-12-07T00:00:00.000Z',
  extra: {},
  issues: [],
  needsAdvanced: false,
  steps: [],
  ...overrides,
});

beforeEach(() => {
  addMessages('dev', en);
  vi.resetAllMocks();
  plugins.pluginManager.methods = [method('assetArchive', 'Archive'), method('webhook', 'Send to a web address')];
  plugins.pluginManager.templates = [];
  sdkMock.getWorkflowCapabilities.mockResolvedValue({ timezone: 'UTC', sourceFilters: true } as never);
  sdkMock.previewWorkflow.mockReturnValue(new Promise(() => {}) as never);
  vi.mocked(getWorkflowSuggestions).mockResolvedValue([]);
  Element.prototype.scrollIntoView ??= () => {};
});

describe('AutomationTemplates', () => {
  it('shows 24 cards, then all of them on "Show all"', async () => {
    render(AutomationTemplates, { templates: many(40), onChoose: vi.fn() });

    expect(cards()).toHaveLength(24);
    expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent('40');

    await fireEvent.click(screen.getByRole('button', { name: 'Show all 40 templates' }));

    expect(cards()).toHaveLength(40);
    expect(screen.queryByRole('button', { name: /^Show all/ })).not.toBeInTheDocument();
  });

  it('labels only a template that carries a tree as Advanced (FL-1978)', () => {
    const branching = { ...template({ key: 'x#split', title: 'Split' }), tree: [{ kind: 'split', paths: [] }] };
    render(AutomationTemplates, {
      templates: [template(), template({ key: 'x#empty', title: 'Empty tree' }), branching],
      onChoose: vi.fn(),
    });

    const [plain, empty, advanced] = cards();
    expect(within(plain).queryByText('Advanced')).not.toBeInTheDocument();
    expect(within(empty).queryByText('Advanced')).not.toBeInTheDocument();
    expect(within(advanced).getByText('Advanced')).toBeInTheDocument();
  });

  it('filters by category tab and by search, and says the selected tab', async () => {
    render(AutomationTemplates, { templates: many(40), onChoose: vi.fn() });
    const tabs = screen.getByRole('tablist', { name: en.automation_template_categories });
    // a category with no templates has no tab (FL-1970)
    expect(
      within(tabs)
        .getAllByRole('tab')
        .map((tab) => tab.textContent?.trim()),
    ).toEqual([en.automation_category_all, en.automation_category_tidy, en.automation_category_video]);
    expect(within(tabs).getByRole('tab', { name: en.automation_category_all })).toHaveAttribute(
      'aria-selected',
      'true',
    );

    await fireEvent.click(within(tabs).getByRole('tab', { name: en.automation_category_video }));

    expect(within(tabs).getByRole('tab', { name: en.automation_category_video })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(within(tabs).getByRole('tab', { name: en.automation_category_all })).toHaveAttribute(
      'aria-selected',
      'false',
    );
    // a category shows every match, without "Show all"
    expect(cards()).toHaveLength(20);

    await fireEvent.input(screen.getByRole('searchbox', { name: en.automation_templates_search }), {
      target: { value: 'template 3' },
    });
    // Template 3, 31, 33… among the video ones (odd numbers)
    expect(cards().map((card) => card.querySelector('strong')?.textContent)).toEqual([
      'Template 3',
      'Template 31',
      'Template 33',
      'Template 35',
      'Template 37',
      'Template 39',
    ]);

    await fireEvent.input(screen.getByRole('searchbox'), { target: { value: 'nothing like it' } });
    expect(screen.getByText('No templates match “nothing like it”.')).toBeInTheDocument();
  });

  it('gives a category it does not know no tab, and still shows the template under All (FL-1970)', () => {
    render(AutomationTemplates, {
      templates: [
        template({ categories: ['tidy'] }),
        template({ key: 'third-party#pets', title: 'Pets', categories: ['pets'] }),
      ],
      onChoose: vi.fn(),
    });

    const tabs = screen.getByRole('tablist', { name: en.automation_template_categories });
    expect(
      within(tabs)
        .getAllByRole('tab')
        .map((tab) => tab.textContent?.trim()),
    ).toEqual([en.automation_category_all, en.automation_category_tidy]);
    expect(cards()).toHaveLength(2);
  });

  it('lets the list of cards be reached with the keyboard', () => {
    render(AutomationTemplates, { templates: many(2), onChoose: vi.fn() });
    expect(screen.getByRole('tabpanel')).toHaveAttribute('tabindex', '0');
  });

  it('moves between the tabs with the arrow keys', async () => {
    render(AutomationTemplates, { templates: many(4), onChoose: vi.fn() });
    const all = screen.getByRole('tab', { name: en.automation_category_all });

    await fireEvent.keyDown(all, { key: 'ArrowRight' });

    const tidy = screen.getByRole('tab', { name: en.automation_category_tidy });
    expect(tidy).toHaveAttribute('aria-selected', 'true');
    expect(tidy).toHaveFocus();
    expect(tidy).toHaveAttribute('tabindex', '0');
    expect(all).toHaveAttribute('tabindex', '-1');
  });

  it('shows the translated title and description, and hands the chosen template on', async () => {
    const onChoose = vi.fn();
    const legacy = template({
      key: 'immich-plugin-core#screenshots-smart-album',
      title: 'Screenshots smart album',
      description: 'Automatically add screenshots to a Screenshots album without changing their visibility',
    });
    render(AutomationTemplates, { templates: [legacy], onChoose });

    const card = screen.getByRole('button', { name: new RegExp(en.automation_template_screenshots_smart_album_title) });
    expect(card).toHaveTextContent(en.automation_template_screenshots_smart_album_description);
    expect(card).not.toHaveTextContent(/asset/i);

    await fireEvent.click(card);
    expect(onChoose).toHaveBeenCalledWith(legacy);
  });
});

describe('templates on the Automations page', () => {
  it('leaves out a template needing an action that is not installed, or a trigger the server does not offer', async () => {
    sdkMock.searchWorkflows.mockResolvedValue([]);
    plugins.pluginManager.templates = [
      template({ title: 'Ready to use' }),
      template({ key: 'third-party#share', title: 'Share it', steps: [{ method: 'core#assetShare', config: {} }] }),
      template({ key: 'third-party#weekly', title: 'Every week', trigger: WorkflowTrigger.Schedule }),
    ];
    renderWithTooltips(AutomationsHome, {});

    expect(await screen.findByRole('button', { name: /Ready to use/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Share it/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Every week/ })).not.toBeInTheDocument();
  });

  it('opens a template with no blanks as an unsaved automation that is off; nothing is made until Save', async () => {
    sdkMock.searchWorkflows.mockResolvedValue([]);
    sdkMock.createWorkflow.mockResolvedValue(created({ name: 'Archive everything' }));
    plugins.pluginManager.templates = [template()];
    renderWithTooltips(AutomationsHome, {});

    await fireEvent.click(await screen.findByRole('button', { name: /Archive everything/ }));

    expect(await screen.findByLabelText(en.automation_name)).toHaveValue('Archive everything');
    expect(screen.getByRole('switch', { name: en.automation_switch })).toHaveAttribute('aria-checked', 'false');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(sdkMock.createWorkflow).not.toHaveBeenCalled();
    expect(goto).toHaveBeenLastCalledWith(
      '/automations?automation=new&template=third-party%23archive-everything',
      expect.objectContaining({ reset: false }),
    );

    await fireEvent.click(screen.getByRole('button', { name: en.automation_save }));
    await waitFor(() => expect(sdkMock.createWorkflow).toHaveBeenCalledOnce());
    expect(sdkMock.createWorkflow.mock.calls[0][0].workflowCreateDto).toMatchObject({
      name: 'Archive everything',
      enabled: false,
    });
  });

  it('asks for the blanks first; Cancel makes nothing and leaves the editor closed', async () => {
    sdkMock.searchWorkflows.mockResolvedValue([]);
    plugins.pluginManager.templates = [webhook];
    renderWithTooltips(AutomationsHome, {});

    await fireEvent.click(await screen.findByRole('button', { name: /Tell my home server/ }));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByLabelText(en.automation_template_blank_webhook_new_url)).toHaveFocus();
    expect(within(dialog).getByRole('button', { name: en.automation_template_blanks_continue })).toBeDisabled();
    expect(sdkMock.createWorkflow).not.toHaveBeenCalled();
    expect(screen.queryByLabelText(en.automation_name)).not.toBeInTheDocument();

    await fireEvent.click(within(dialog).getAllByRole('button', { name: en.cancel }).at(-1)!);

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.queryByLabelText(en.automation_name)).not.toBeInTheDocument();
    expect(sdkMock.createWorkflow).not.toHaveBeenCalled();
    expect(goto).not.toHaveBeenCalled();
  });

  it('opens the editor with the answers written in once every blank is answered', async () => {
    sdkMock.searchWorkflows.mockResolvedValue([]);
    sdkMock.createWorkflow.mockResolvedValue(created());
    vi.mocked(confirmFrameleaf).mockResolvedValue(true);
    plugins.pluginManager.templates = [webhook];
    renderWithTooltips(AutomationsHome, {});
    await fireEvent.click(await screen.findByRole('button', { name: /Tell my home server/ }));
    const dialog = await screen.findByRole('dialog');

    await fireEvent.input(within(dialog).getByLabelText(en.automation_template_blank_webhook_new_url), {
      target: { value: ' https://home.test/hook ' },
    });
    await fireEvent.click(within(dialog).getByRole('button', { name: en.automation_template_blanks_continue }));

    expect(await screen.findByLabelText(en.automation_name)).toHaveValue(en.automation_template_webhook_new_title);
    expect(sdkMock.createWorkflow).not.toHaveBeenCalled();
    await fireEvent.click(screen.getByRole('button', { name: en.automation_save }));
    await waitFor(() => expect(sdkMock.createWorkflow).toHaveBeenCalledOnce());
    expect(sdkMock.createWorkflow.mock.calls[0][0].workflowCreateDto.steps).toEqual([
      expect.objectContaining({ method: 'core#webhook', config: { url: 'https://home.test/hook', method: 'POST' } }),
    ]);
  });

  it('asks for the blanks when the address names a template with blanks, and goes back to the list on Cancel', async () => {
    sdkMock.searchWorkflows.mockResolvedValue([]);
    plugins.pluginManager.templates = [webhook];
    renderWithTooltips(AutomationsHome, { automation: 'new', template: webhook.key });

    const dialog = await screen.findByRole('dialog');
    expect(screen.queryByLabelText(en.automation_name)).not.toBeInTheDocument();

    // Escape: the native dialog's cancel
    await fireEvent(dialog, new Event('cancel', { cancelable: true }));

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.queryByLabelText(en.automation_name)).not.toBeInTheDocument();
    expect(sdkMock.createWorkflow).not.toHaveBeenCalled();
    expect(goto).toHaveBeenLastCalledWith('/automations', expect.objectContaining({ replace: true, reset: false }));
  });
});
