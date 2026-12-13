import { WorkflowTrigger, type PluginTemplateResponseDto } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import en from '../../../../../../i18n/en.json';
import AutomationSuggestions from './AutomationSuggestions.svelte';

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
  sdkMock.dismissWorkflowSuggestion.mockResolvedValue(undefined as never);
});

const cards = () => within(screen.getByRole('list')).getAllByRole('listitem');

describe('AutomationSuggestions', () => {
  it('shows the three suggestions in order, each with its photo count', async () => {
    sdkMock.getWorkflowSuggestions.mockResolvedValue([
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
    sdkMock.getWorkflowSuggestions.mockResolvedValue([{ templateKey: 'gone#template', count: 9 }]);
    render(AutomationSuggestions, { templates, onChoose: vi.fn() });

    await waitFor(() => expect(sdkMock.getWorkflowSuggestions).toHaveBeenCalledOnce());
    expect(screen.queryByRole('heading')).not.toBeInTheDocument();
    expect(screen.queryByRole('list')).not.toBeInTheDocument();
  });

  it('shows nothing when the suggestions cannot be read', async () => {
    sdkMock.getWorkflowSuggestions.mockRejectedValue(new Error('down'));
    render(AutomationSuggestions, { templates, onChoose: vi.fn() });

    await waitFor(() => expect(sdkMock.getWorkflowSuggestions).toHaveBeenCalledOnce());
    expect(screen.queryByRole('heading')).not.toBeInTheDocument();
  });

  it('takes a dismissed card away at once and tells the server', async () => {
    sdkMock.getWorkflowSuggestions.mockResolvedValue([
      { templateKey: 'third-party#screenshots', count: 3 },
      { templateKey: 'third-party#pets', count: 2 },
    ]);
    // the server has not answered yet; the card is already gone
    sdkMock.dismissWorkflowSuggestion.mockReturnValue(new Promise(() => {}));
    render(AutomationSuggestions, { templates, onChoose: vi.fn() });

    await fireEvent.click(await screen.findByRole('button', { name: 'Dismiss Archive old screenshots' }));

    expect(sdkMock.dismissWorkflowSuggestion).toHaveBeenCalledWith({
      workflowSuggestionDismissDto: { templateKey: 'third-party#screenshots' },
    });
    expect(cards()).toHaveLength(1);
    expect(cards()[0]).toHaveTextContent('Pets album');

    await fireEvent.click(screen.getByRole('button', { name: 'Dismiss Pets album' }));
    expect(screen.queryByRole('heading')).not.toBeInTheDocument();
  });

  it('hands the chosen template to the page on Set up', async () => {
    sdkMock.getWorkflowSuggestions.mockResolvedValue([{ templateKey: 'third-party#receipts', count: 5 }]);
    const onChoose = vi.fn();
    render(AutomationSuggestions, { templates, onChoose });

    await fireEvent.click(await screen.findByRole('button', { name: 'Set up File receipts' }));

    expect(onChoose).toHaveBeenCalledWith(templates[1]);
    expect(sdkMock.dismissWorkflowSuggestion).not.toHaveBeenCalled();
  });
});
