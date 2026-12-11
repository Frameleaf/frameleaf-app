import { WorkflowTrigger, type PluginTemplateResponseDto } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { dismissWorkflowSuggestion, getWorkflowSuggestions } from '$lib/frameleaf/workflow-suggestions';
import en from '../../../../../../i18n/en.json';
import AutomationSuggestions from './AutomationSuggestions.svelte';

vi.mock('$lib/frameleaf/workflow-suggestions', () => ({
  getWorkflowSuggestions: vi.fn(),
  dismissWorkflowSuggestion: vi.fn(),
}));

const template = (key: string, title: string): PluginTemplateResponseDto => ({
  key,
  title,
  description: title,
  trigger: WorkflowTrigger.AssetCreate,
  uiHints: [],
  steps: [],
});
const templates = [
  template('third-party#screenshots', 'Archive old screenshots'),
  template('third-party#receipts', 'File receipts'),
  template('third-party#pets', 'Pets album'),
  template('third-party#other', 'Something else'),
];

beforeEach(() => {
  addMessages('dev', en);
  vi.resetAllMocks();
  vi.mocked(dismissWorkflowSuggestion).mockResolvedValue();
});

const cards = () => within(screen.getByRole('list')).getAllByRole('listitem');

describe('AutomationSuggestions', () => {
  it('shows the three suggestions in order, each with its photo count', async () => {
    vi.mocked(getWorkflowSuggestions).mockResolvedValue([
      { templateKey: 'third-party#screenshots', count: 1240 },
      { templateKey: 'third-party#receipts', count: 1 },
      { templateKey: 'third-party#pets', count: 412 },
    ]);
    render(AutomationSuggestions, { templates, onChoose: vi.fn() });

    expect(await screen.findByRole('heading', { level: 2, name: en.automation_suggested })).toBeInTheDocument();
    expect(cards().map((card) => card.querySelector('strong')?.textContent)).toEqual([
      'Archive old screenshots',
      'File receipts',
      'Pets album',
    ]);
    expect(cards()[0]).toHaveTextContent('You have 1,240 photos this could help with.');
    expect(cards()[1]).toHaveTextContent('You have 1 photo this could help with.');
  });

  it('shows nothing when there is nothing to suggest, or only templates this server cannot run', async () => {
    vi.mocked(getWorkflowSuggestions).mockResolvedValue([{ templateKey: 'gone#template', count: 9 }]);
    render(AutomationSuggestions, { templates, onChoose: vi.fn() });

    await waitFor(() => expect(getWorkflowSuggestions).toHaveBeenCalledOnce());
    expect(screen.queryByRole('heading')).not.toBeInTheDocument();
    expect(screen.queryByRole('list')).not.toBeInTheDocument();
  });

  it('shows nothing when the suggestions cannot be read', async () => {
    vi.mocked(getWorkflowSuggestions).mockRejectedValue(new Error('down'));
    render(AutomationSuggestions, { templates, onChoose: vi.fn() });

    await waitFor(() => expect(getWorkflowSuggestions).toHaveBeenCalledOnce());
    expect(screen.queryByRole('heading')).not.toBeInTheDocument();
  });

  it('takes a dismissed card away at once and tells the server', async () => {
    vi.mocked(getWorkflowSuggestions).mockResolvedValue([
      { templateKey: 'third-party#screenshots', count: 3 },
      { templateKey: 'third-party#pets', count: 2 },
    ]);
    // the server has not answered yet; the card is already gone
    vi.mocked(dismissWorkflowSuggestion).mockReturnValue(new Promise(() => {}));
    render(AutomationSuggestions, { templates, onChoose: vi.fn() });

    await fireEvent.click(await screen.findByRole('button', { name: 'Dismiss Archive old screenshots' }));

    expect(dismissWorkflowSuggestion).toHaveBeenCalledWith({
      workflowSuggestionDismissDto: { templateKey: 'third-party#screenshots' },
    });
    expect(cards()).toHaveLength(1);
    expect(cards()[0]).toHaveTextContent('Pets album');

    await fireEvent.click(screen.getByRole('button', { name: 'Dismiss Pets album' }));
    expect(screen.queryByRole('heading')).not.toBeInTheDocument();
  });

  it('hands the chosen template to the page on Set up', async () => {
    vi.mocked(getWorkflowSuggestions).mockResolvedValue([{ templateKey: 'third-party#receipts', count: 5 }]);
    const onChoose = vi.fn();
    render(AutomationSuggestions, { templates, onChoose });

    await fireEvent.click(await screen.findByRole('button', { name: 'Set up File receipts' }));

    expect(onChoose).toHaveBeenCalledWith(templates[1]);
    expect(dismissWorkflowSuggestion).not.toHaveBeenCalled();
  });
});
