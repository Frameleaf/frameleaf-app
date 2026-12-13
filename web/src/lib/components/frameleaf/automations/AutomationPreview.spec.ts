import { WorkflowType, type PluginMethodResponseDto } from '@frameleaf/sdk';
import { fireEvent, render, screen } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { emptyDraft, type WorkflowDraft } from '$lib/frameleaf/workflows';
import en from '../../../../../../i18n/en.json';
import AutomationPreview from './AutomationPreview.svelte';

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
const methods = [method('assetFavorite', 'Favorite it'), method('assetArchive', 'Archive it')];
const draftWith = (name: string): WorkflowDraft => ({
  ...emptyDraft(),
  steps: [{ method: `core#${name}`, config: {}, enabled: true, extra: {}, storedSecrets: [] }],
});
const response = (overrides = {}) => ({
  actions: [],
  count: 214,
  evaluatedAt: '2026-12-07T00:00:00.000Z',
  exampleAssetIds: ['a1', 'a2'],
  issues: [],
  partial: false,
  steps: [],
  ...overrides,
});

beforeEach(() => {
  addMessages('dev', en);
  vi.resetAllMocks();
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

describe('AutomationPreview', () => {
  it('names who a share goes to', async () => {
    sdkMock.previewWorkflow.mockResolvedValue(response() as never);
    sdkMock.searchUsers.mockResolvedValue([{ id: 'sam', name: 'Sam Rivers' }] as never);
    const draft = draftWith('assetShare');
    draft.steps[0].config = { userIds: ['sam'] };
    render(AutomationPreview, { draft, methods: [...methods, method('assetShare', 'Share with')] });
    await vi.runAllTimersAsync();
    expect(screen.getByText(/, share with Sam Rivers\.$/)).toBeInTheDocument();
  });

  it('shows the match count and photos after the draft stops changing', async () => {
    sdkMock.previewWorkflow.mockResolvedValue(response() as never);
    render(AutomationPreview, { draft: draftWith('assetFavorite'), methods, workflowId: 'wf' });

    expect(sdkMock.previewWorkflow).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(400);

    expect(await screen.findByText('214 matching photos')).toBeInTheDocument();
    expect(sdkMock.previewWorkflow).toHaveBeenCalledOnce();
    expect(sdkMock.previewWorkflow.mock.calls[0][0].workflowPreviewDto).toMatchObject({ workflowId: 'wf' });
    expect(document.querySelectorAll('img')).toHaveLength(2);
    expect(screen.getByText('When a photo or video is added, favorite it.')).toBeInTheDocument();
  });

  it('says at least when the count is partial', async () => {
    sdkMock.previewWorkflow.mockResolvedValue(response({ partial: true }) as never);
    render(AutomationPreview, { draft: draftWith('assetFavorite'), methods });
    await vi.advanceTimersByTimeAsync(400);

    expect(await screen.findByText('At least 214 matching photos')).toBeInTheDocument();
  });

  it('sends one request for two quick changes', async () => {
    sdkMock.previewWorkflow.mockResolvedValue(response() as never);
    const { rerender } = render(AutomationPreview, { draft: draftWith('assetFavorite'), methods });
    await vi.advanceTimersByTimeAsync(200);
    await rerender({ draft: { ...draftWith('assetFavorite'), name: 'A' }, methods });
    await vi.advanceTimersByTimeAsync(200);
    await rerender({ draft: { ...draftWith('assetFavorite'), name: 'AB' }, methods });
    await vi.advanceTimersByTimeAsync(400);

    expect(sdkMock.previewWorkflow).toHaveBeenCalledOnce();
    expect(sdkMock.previewWorkflow.mock.calls[0][0].workflowPreviewDto).toMatchObject({ name: 'AB' });
  });

  it('shows a failed preview with Try again, which asks again', async () => {
    sdkMock.previewWorkflow.mockRejectedValueOnce(new Error('down')).mockResolvedValue(response() as never);
    render(AutomationPreview, { draft: draftWith('assetFavorite'), methods });
    await vi.advanceTimersByTimeAsync(400);

    expect(await screen.findByText('The preview is not available right now')).toBeInTheDocument();
    expect(screen.getByText('When a photo or video is added, favorite it.')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await vi.advanceTimersByTimeAsync(400);

    expect(await screen.findByText('214 matching photos')).toBeInTheDocument();
  });

  it('sends nothing while paused, and still shows the summary', async () => {
    render(AutomationPreview, { draft: draftWith('assetFavorite'), methods, paused: true });
    await vi.advanceTimersByTimeAsync(1000);

    expect(sdkMock.previewWorkflow).not.toHaveBeenCalled();
    expect(screen.getByText('When a photo or video is added, favorite it.')).toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).toBeNull();
  });

  it('offers to run on photos already in the library, and warns when the action changes them', async () => {
    sdkMock.previewWorkflow.mockResolvedValue(response() as never);
    render(AutomationPreview, { draft: draftWith('assetArchive'), methods });
    await vi.advanceTimersByTimeAsync(400);

    const box = await screen.findByRole('checkbox', { name: 'Also run on photos already in my library' });
    expect(screen.queryByText(/This will change/)).toBeNull();
    await fireEvent.click(box);
    expect(screen.getByText('This will change 214 photos already in your library')).toBeInTheDocument();
  });

  it('does not warn for an action that changes nothing', async () => {
    sdkMock.previewWorkflow.mockResolvedValue(response() as never);
    render(AutomationPreview, { draft: draftWith('assetFavorite'), methods });
    await vi.advanceTimersByTimeAsync(400);

    await fireEvent.click(await screen.findByRole('checkbox', { name: /already in my library/ }));
    expect(screen.queryByText(/This will change/)).toBeNull();
  });
});
