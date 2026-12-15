import {
  WorkflowBatchStatus,
  WorkflowResult,
  WorkflowRunErrorCode,
  WorkflowTrigger,
  WorkflowType,
  type PluginMethodResponseDto,
  type WorkflowResponseDto,
} from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { confirmFrameleaf } from '$lib/frameleaf/confirm';
import en from '../../../../../../i18n/en.json';
import AutomationActivity from './AutomationActivity.svelte';

const plugins = vi.hoisted(() => ({
  pluginManager: { methods: [] as PluginMethodResponseDto[] },
}));
vi.mock('$lib/managers/plugin-manager.svelte', () => plugins);
vi.mock('$lib/frameleaf/confirm', () => ({ confirmFrameleaf: vi.fn() }));
vi.mock('$lib/utils', async (original) => ({
  ...(await original<typeof import('$lib/utils')>()),
  getAssetMediaUrl: ({ id, size }: { id: string; size?: string }) => `/api/assets/${id}/thumbnail?size=${size}`,
}));

const id = '00000000-0000-4000-8000-000000000010';
const runId = '00000000-0000-4000-8000-000000000020';
const assetId = '00000000-0000-4000-8000-000000000030';

const workflow = (overrides: Partial<WorkflowResponseDto> = {}): WorkflowResponseDto => ({
  id,
  name: 'Notify',
  description: null,
  trigger: WorkflowTrigger.AssetCreate,
  enabled: true,
  logging: true,
  createdAt: '2026-09-01T00:00:00.000Z',
  updatedAt: '2026-09-01T00:00:00.000Z',
  extra: {},
  issues: [],
  needsAdvanced: false,
  steps: [],
  ...overrides,
});

beforeEach(() => {
  addMessages('dev', en);
  vi.resetAllMocks();
  plugins.pluginManager.methods = [
    {
      key: 'core#webhook',
      name: 'webhook',
      title: 'Send a web request',
      description: '',
      types: [WorkflowType.AssetV1],
      frameleafEvents: false,
      uiHints: [],
      hostFunctions: false,
      allowedHosts: [],
      schema: { type: 'object', properties: {} },
    },
  ];
  sdkMock.getWorkflowCapabilities.mockResolvedValue({ batchRuns: true } as never);
  sdkMock.getWorkflowBatches.mockResolvedValue([]);
});

describe('AutomationActivity', () => {
  it('follows a run on the library until it ends, then reads the log again (FL-2119)', async () => {
    vi.useFakeTimers();
    try {
      const run = (status: WorkflowBatchStatus, completed: number) =>
        [
          { id: 'b1', status, total: 2, completed, skipped: 0, failed: 0, createdAt: '2026-12-13T10:00:00.000Z' },
        ] as never;
      sdkMock.getWorkflowLogs.mockResolvedValue([]);
      sdkMock.getWorkflowBatches
        .mockResolvedValueOnce(run(WorkflowBatchStatus.Pending, 0))
        .mockRejectedValueOnce(new Error('offline'))
        .mockResolvedValueOnce(run(WorkflowBatchStatus.Running, 1))
        .mockResolvedValue(run(WorkflowBatchStatus.Completed, 2));
      const { unmount } = render(AutomationActivity, { workflow: workflow() });

      await vi.advanceTimersByTimeAsync(0);
      expect(screen.getByText(/Pending/)).toBeInTheDocument();
      expect(sdkMock.getWorkflowLogs).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(4000);
      expect(screen.getByText(/Running/)).toBeInTheDocument();
      await vi.advanceTimersByTimeAsync(2000);
      expect(screen.getByText(/2 completed/)).toBeInTheDocument();
      expect(sdkMock.getWorkflowLogs).toHaveBeenCalledTimes(2);

      // nothing is left to follow
      const reads = sdkMock.getWorkflowBatches.mock.calls.length;
      await vi.advanceTimersByTimeAsync(20_000);
      expect(sdkMock.getWorkflowBatches).toHaveBeenCalledTimes(reads);
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads the log again for a run that had already ended when first seen (FL-2119)', async () => {
    const done = { id: 'b2', status: WorkflowBatchStatus.Completed, total: 1, completed: 1, skipped: 0, failed: 0 };
    sdkMock.getWorkflowLogs.mockResolvedValue([]);
    sdkMock.getWorkflowBatches
      .mockResolvedValueOnce([])
      .mockResolvedValue([{ ...done, createdAt: '2026-12-13T10:00:00.000Z' }] as never);
    vi.mocked(confirmFrameleaf).mockResolvedValue(true);
    render(AutomationActivity, { workflow: workflow() });
    const run = await screen.findByRole('button', { name: en.automation_activity_run_now });
    await waitFor(() => expect(run).toBeEnabled());
    expect(sdkMock.getWorkflowLogs).toHaveBeenCalledTimes(1);

    await fireEvent.click(run);
    await waitFor(() => expect(sdkMock.getWorkflowLogs).toHaveBeenCalledTimes(2));
    expect(sdkMock.runWorkflow).toHaveBeenCalledWith({ id });
  });

  it('names the path each photo took at a block (FL-1975)', async () => {
    sdkMock.getWorkflowLogs.mockResolvedValue([
      {
        id: '00000000-0000-4000-8000-000000000042',
        at: '2026-09-22T10:00:00.000Z',
        result: WorkflowResult.Completed,
        runId,
        attempt: 0,
        path: [
          { blockId: 'b1', pathId: 'p2' },
          { blockId: 'b2', pathId: 'p3' },
        ],
      },
    ] as never);
    const tree = [
      {
        id: 'b1',
        kind: 'split',
        paths: [
          { id: 'p1', name: 'Favourites', source: { filter: {} }, steps: [] },
          {
            id: 'p2',
            name: null,
            source: null,
            steps: [
              { id: 'b2', kind: 'switch', paths: [{ id: 'p3', name: 'Videos', source: { filter: {} }, steps: [] }] },
            ],
          },
        ],
      },
    ];
    render(AutomationActivity, { workflow: workflow({ tree, needsAdvanced: true }) });
    expect(await screen.findByText('Took: Otherwise › Videos')).toBeInTheDocument();
  });

  it('shows a failed run with its reason, the step by title, and retries it', async () => {
    sdkMock.getWorkflowLogs.mockResolvedValue([
      {
        id: '00000000-0000-4000-8000-000000000040',
        at: '2026-09-22T10:00:00.000Z',
        result: WorkflowResult.Error,
        runId,
        attempt: 1,
        errorCode: WorkflowRunErrorCode.StepFailed,
        error: 'Webhook answered 500',
        triggerDataId: assetId,
        lastStep: { index: 0, method: 'core#webhook' },
      },
      {
        id: '00000000-0000-4000-8000-000000000041',
        at: '2026-09-22T09:00:00.000Z',
        result: WorkflowResult.Error,
        runId: '00000000-0000-4000-8000-000000000021',
        attempt: 0,
        errorCode: WorkflowRunErrorCode.Unsupported,
        error: 'Step 2: this plugin method is unavailable. Its definition is retained.',
      },
    ] as never);
    sdkMock.retryWorkflowRun.mockResolvedValue(undefined as never);
    render(AutomationActivity, { workflow: workflow() });

    expect(await screen.findByText('Webhook answered 500')).toBeInTheDocument();
    expect(screen.getByText(en.automation_activity_attempt_retry)).toBeInTheDocument();
    expect(screen.getByText(en.automation_activity_not_run)).toBeInTheDocument();
    // the step is named by its title, never by a plugin#method key
    expect(screen.getByText(/at Send a web request/)).toBeInTheDocument();
    expect(document.body.textContent).not.toContain('core#webhook');
    const photo = screen.getByRole('link', { name: en.automation_activity_open_photo });
    expect(photo.querySelector('img')).toHaveAttribute('src', expect.stringContaining(`/assets/${assetId}/thumbnail`));
    expect(sdkMock.getWorkflowLogs).toHaveBeenCalledWith({ id, limit: 50, before: undefined, result: undefined });

    const retries = screen.getAllByRole('button', { name: en.automation_activity_retry });
    expect(retries).toHaveLength(1);
    await fireEvent.click(retries[0]);

    expect(sdkMock.retryWorkflowRun).toHaveBeenCalledWith({ id, runId });
    expect(await screen.findByText(en.automation_activity_retry_queued)).toBeInTheDocument();
  });

  it('names a step whose method is gone in plain words', async () => {
    sdkMock.getWorkflowLogs.mockResolvedValue([
      {
        id: 'e1',
        at: '2026-09-22T10:00:00.000Z',
        result: WorkflowResult.Error,
        runId,
        attempt: 0,
        errorCode: WorkflowRunErrorCode.StepFailed,
        lastStep: { index: 1, method: 'gone#thing' },
      },
    ] as never);
    render(AutomationActivity, { workflow: workflow() });

    expect(await screen.findByText(/at This action is not available/)).toBeInTheDocument();
    expect(document.body.textContent).not.toContain('gone#thing');
  });

  it('applies a history filter chosen while the first page is still loading', async () => {
    const entry = (result: WorkflowResult, error: string) => ({
      id: `${result}-entry`,
      at: '2026-09-22T10:00:00.000Z',
      result,
      runId,
      attempt: 0,
      errorCode: null,
      error,
      triggerDataId: assetId,
      lastStep: null,
    });
    let first!: (value: never) => void;
    sdkMock.getWorkflowLogs
      .mockReturnValueOnce(new Promise((resolve) => (first = resolve)) as never)
      .mockResolvedValue([entry(WorkflowResult.Error, 'Only the failure')] as never);
    render(AutomationActivity, { workflow: workflow() });

    await fireEvent.change(screen.getByRole('combobox', { name: en.automation_activity_filter_label }), {
      target: { value: WorkflowResult.Error },
    });
    first([entry(WorkflowResult.Completed, 'Unfiltered success')] as never);

    expect(await screen.findByText('Only the failure')).toBeInTheDocument();
    expect(screen.queryByText('Unfiltered success')).toBeNull();
    expect(sdkMock.getWorkflowLogs).toHaveBeenLastCalledWith({
      id,
      limit: 50,
      before: undefined,
      result: WorkflowResult.Error,
    });
  });

  it('says so when run history is off, and shows nothing to load', async () => {
    render(AutomationActivity, { workflow: workflow({ logging: false }) });

    expect(await screen.findByText(en.automation_activity_off)).toBeInTheDocument();
    expect(sdkMock.getWorkflowLogs).not.toHaveBeenCalled();
  });

  it('runs a saved automation on the library and cancels only its active batch', async () => {
    sdkMock.getWorkflowLogs.mockResolvedValue([]);
    const batch = {
      id: 'batch-id',
      workflowId: id,
      status: WorkflowBatchStatus.Running,
      createdAt: '2026-10-28T00:00:00Z',
      updatedAt: '2026-10-28T00:00:00Z',
      snapshotAt: '2026-10-28T00:00:00Z',
      finishedAt: null,
      error: null,
      total: 25_001,
      completed: 2,
      skipped: 1,
      failed: 0,
    };
    sdkMock.runWorkflow.mockResolvedValue(batch as never);
    vi.mocked(confirmFrameleaf).mockResolvedValue(true);
    render(AutomationActivity, { workflow: workflow() });
    const start = await screen.findByRole('button', { name: en.automation_activity_run_now });
    await waitFor(() => expect(start).toBeEnabled());

    sdkMock.getWorkflowBatches.mockResolvedValue([batch] as never);
    await fireEvent.click(start);
    expect(await screen.findByText(/2 completed.*1 skipped/)).toBeInTheDocument();
    expect(sdkMock.runWorkflow).toHaveBeenCalledExactlyOnceWith({ id });

    sdkMock.cancelWorkflowBatch.mockResolvedValue({ ...batch, status: WorkflowBatchStatus.Cancelled } as never);
    await fireEvent.click(screen.getByRole('button', { name: en.cancel }));
    expect(sdkMock.cancelWorkflowBatch).toHaveBeenCalledExactlyOnceWith({ id, batchId: batch.id });
  });

  it('names the results filter by what it does, not by its first choice', async () => {
    sdkMock.getWorkflowLogs.mockResolvedValue([]);
    render(AutomationActivity, { workflow: workflow() });

    const filter = await screen.findByRole('combobox', { name: 'Show' });
    expect(filter).toHaveDisplayValue(en.automation_activity_filter_all);
    expect(screen.queryByRole('combobox', { name: en.automation_activity_filter_all })).toBeNull();
  });

  describe('Run now for an automation that archives photos', () => {
    const archiving = () =>
      workflow({
        steps: [
          {
            id: '00000000-0000-4000-8000-000000000050',
            method: 'core#assetArchive',
            config: {},
            enabled: true,
            extra: {},
            storedSecrets: [],
          },
        ],
      });
    const start = async () => {
      plugins.pluginManager.methods.push({
        ...plugins.pluginManager.methods[0],
        key: 'core#assetArchive',
        name: 'assetArchive',
        title: 'Archive',
      });
      sdkMock.getWorkflowLogs.mockResolvedValue([]);
      sdkMock.runWorkflow.mockResolvedValue({} as never);
      render(AutomationActivity, { workflow: archiving() });
      const button = await screen.findByRole('button', { name: en.automation_activity_run_now });
      await waitFor(() => expect(button).toBeEnabled());
      await fireEvent.click(button);
      await waitFor(() => expect(confirmFrameleaf).toHaveBeenCalledOnce());
      expect(vi.mocked(confirmFrameleaf).mock.calls[0][0]).toEqual(
        expect.objectContaining({
          title: en.automation_backfill_change_unknown,
          confirmText: en.automation_backfill_confirm,
          danger: true,
        }),
      );
    };

    it('runs it once the person confirms', async () => {
      vi.mocked(confirmFrameleaf).mockResolvedValue(true);
      await start();
      await waitFor(() => expect(sdkMock.runWorkflow).toHaveBeenCalledExactlyOnceWith({ id }));
    });

    it('does not run it when the person declines', async () => {
      vi.mocked(confirmFrameleaf).mockResolvedValue(false);
      await start();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(sdkMock.runWorkflow).not.toHaveBeenCalled();
    });

    it('asks for one that changes nothing in the library too, with the normal button (FL-1970)', async () => {
      sdkMock.getWorkflowLogs.mockResolvedValue([]);
      sdkMock.runWorkflow.mockResolvedValue({} as never);
      vi.mocked(confirmFrameleaf).mockResolvedValue(true);
      render(AutomationActivity, { workflow: workflow() });
      const button = await screen.findByRole('button', { name: en.automation_activity_run_now });
      await waitFor(() => expect(button).toBeEnabled());
      await fireEvent.click(button);
      await waitFor(() => expect(sdkMock.runWorkflow).toHaveBeenCalledOnce());
      expect(vi.mocked(confirmFrameleaf).mock.calls[0][0]).toEqual(
        expect.objectContaining({
          title: en.automation_run_once_confirm_title,
          prompt: en.automation_run_once_confirm_prompt_unknown,
          danger: false,
        }),
      );
    });
  });

  it('runs an automation that is off once on the library, and says it stays off (FL-1970)', async () => {
    sdkMock.getWorkflowLogs.mockResolvedValue([]);
    sdkMock.runWorkflow.mockResolvedValue({} as never);
    vi.mocked(confirmFrameleaf).mockResolvedValue(true);
    render(AutomationActivity, { workflow: workflow({ enabled: false }) });

    const button = await screen.findByRole('button', { name: en.automation_run_once });
    await waitFor(() => expect(button).toBeEnabled());
    expect(screen.getByText(en.automation_activity_run_once_help)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: en.automation_activity_run_now })).toBeNull();
    await fireEvent.click(button);
    await waitFor(() => expect(sdkMock.runWorkflow).toHaveBeenCalledExactlyOnceWith({ id }));
    expect(vi.mocked(confirmFrameleaf).mock.calls[0][0].prompt).toBe(
      `${en.automation_run_once_confirm_prompt_unknown} ${en.automation_run_once_confirm_stays_off}`,
    );
  });

  it('asks to save changes before running', async () => {
    sdkMock.getWorkflowLogs.mockResolvedValue([]);
    render(AutomationActivity, { workflow: workflow(), dirty: true });

    expect(await screen.findByText(en.automation_activity_save_before_run)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: en.automation_activity_run_now })).toBeDisabled();
  });
});
