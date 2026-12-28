import {
  LookView,
  MediaOperationDestination,
  MediaOperationKind,
  MediaOperationStatus,
  QueueName,
} from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { init, register, waitLocale } from 'svelte-i18n';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import ActivityView from '$lib/components/frameleaf/ActivityView.svelte';
import { activitySession } from '$lib/frameleaf/activity-session.svelte';
import { look } from '$lib/frameleaf/look.svelte';
import { runningJobsSession } from '$lib/frameleaf/running-jobs-session.svelte';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { preferencesFactory } from '@test-data/factories/preferences-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';

const queue = (name: QueueName, values: object) => ({
  name,
  isPaused: false,
  canPause: true,
  active: 0,
  waiting: 0,
  processed: 0,
  total: 0,
  startedAt: null,
  ...values,
});
const running = {
  operations: [],
  memoryExports: [],
  canManageQueues: true,
  queues: [queue(QueueName.ThumbnailGeneration, { active: 1, waiting: 9, total: 10 })],
  spokenWords: { done: 6, waiting: 4, failed: 0, perHour: 0, isPaused: false },
};
const speech = {
  enabled: true,
  supported: true,
  generation: 3,
  indexed: 5,
  pending: 0,
  failed: 2,
  error: null,
  mode: 'all',
  albumIds: [],
};

describe('Activity in 2.0 (FL-2491)', () => {
  beforeAll(async () => {
    await init({ fallbackLocale: 'en-US' });
    register('en-US', () => import('$i18n/en.json'));
    await waitLocale('en-US');
  });
  beforeEach(() => {
    vi.resetAllMocks();
    activitySession.operations = [];
    activitySession.loading = false;
    runningJobsSession.summary = { operations: [], memoryExports: [], queues: [], canManageQueues: false };
    sdkMock.searchMediaOperations.mockResolvedValue({ items: [], total: 0 });
    sdkMock.getRunningJobs.mockResolvedValue(running as never);
    sdkMock.getSpeechStatus.mockResolvedValue({ ...speech, failed: 0 } as never);
    sdkMock.getSpeechFailures.mockResolvedValue({ items: [] });
  });
  afterEach(() => vi.restoreAllMocks());

  const mount = async (view: LookView, isAdmin = true) => {
    vi.spyOn(look, 'isV2', 'get').mockReturnValue(true);
    vi.spyOn(look, 'isAdvanced', 'get').mockReturnValue(view === LookView.Advanced);
    authManager.setUser(userAdminFactory.build({ isAdmin }));
    authManager.setPreferences(preferencesFactory.build());
    render(ActivityView, { props: { filter: 'all' } });
    await screen.findByRole('heading', { name: 'Activity', level: 1 });
  };

  it('gives one answer and the work itself in Everyday, without the controls of Advanced', async () => {
    await mount(LookView.Everyday);
    expect(await screen.findByText('Spoken Words')).toBeInTheDocument();
    expect(screen.queryByLabelText('Group by')).toBeNull();
  });

  it('lists other work below what came in, since the heading counts it, and lets it be paused', async () => {
    const counts = {
      completed: 5,
      failed: 0,
      needsAttention: 0,
      cancelled: 0,
      active: 1,
      retrying: 0,
      delayed: 0,
      paused: 0,
      waiting: 4,
      blocked: 0,
      total: 10,
    };
    const run = {
      ...counts,
      id: 'r1',
      kind: 'upload',
      origin: 'phone',
      label: 'Pixel 8',
      itemCount: 10,
      createdAt: new Date().toISOString(),
      state: 'running',
      reasons: [],
      stageTotals: counts,
      steps: [{ queue: QueueName.ThumbnailGeneration, ...counts }],
    };
    sdkMock.getRunningJobs.mockResolvedValue({
      ...running,
      canReadJobRuns: true,
      durableRuns: [run],
      queues: [
        queue(QueueName.ThumbnailGeneration, { active: 1, waiting: 4, total: 10 }),
        queue(QueueName.Ocr, { active: 2, waiting: 998, total: 1000 }),
      ],
    } as never);
    await mount(LookView.Everyday);
    expect(await screen.findByText('10 photos from Pixel 8')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Pause Text, documents & receipts' })).toBeInTheDocument();
    // the phone's own photos are the card above
    expect(screen.queryByRole('button', { name: 'Pause Ready to browse' })).toBeNull();
  });

  it('adds the filters, the grouping and the technical details in Advanced', async () => {
    await mount(LookView.Advanced);
    expect(await screen.findByLabelText('Group by')).toBeInTheDocument();
    expect(screen.getAllByText('Technical details').length).toBeGreaterThan(0);
  });

  it('pauses spoken words like any other work', async () => {
    sdkMock.updateSpeechWork.mockResolvedValue(undefined as never);
    await mount(LookView.Everyday);
    const row = (await screen.findByText('Spoken Words')).closest('.fw3-feature')!;
    await fireEvent.click(row.querySelector('button')!);
    await waitFor(() =>
      expect(sdkMock.updateSpeechWork).toHaveBeenCalledWith({ speechWorkUpdateDto: { isPaused: true } }),
    );
  });

  it('shows a member no server work, nor any way to pause it, in Advanced either', async () => {
    // the server answers a member with their own exports only
    sdkMock.getRunningJobs.mockResolvedValue({
      ...running,
      canManageQueues: false,
      queues: [],
      spokenWords: undefined,
    });
    await mount(LookView.Advanced, false);
    await waitFor(() => expect(sdkMock.getSpeechStatus).toHaveBeenCalled());
    expect(sdkMock.getCloudBackupStatus).not.toHaveBeenCalled();
    expect(screen.queryByText('Ready to browse')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Pause all' })).toBeNull();
  });

  it('says which videos could not be listened to, and tries them again', async () => {
    sdkMock.getSpeechStatus.mockResolvedValue(speech as never);
    sdkMock.getSpeechFailures.mockResolvedValue({
      items: [
        { assetId: 'a1', fileName: 'Birthday.mov', reason: 'unavailable', failedAt: '2026-12-01T00:00:00.000Z' },
        { assetId: 'a2', fileName: 'Lake.mp4', reason: 'failed', failedAt: '2026-12-01T00:00:00.000Z' },
      ],
    } as never);
    await mount(LookView.Everyday, false);
    expect(await screen.findByText('2 videos could not be listened to')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Birthday.mov', hidden: true })).toHaveAttribute('href', '/photos/a1');
    await fireEvent.click(screen.getByRole('button', { name: 'Try the failed videos again' }));
    await waitFor(() =>
      expect(sdkMock.retrySpeechIndexing).toHaveBeenCalledWith({ speechRevisionDto: { expectedGeneration: 3 } }),
    );
  });

  it('names the album of photos sent out to edit, and how many are back', async () => {
    sdkMock.getDevelopBatches.mockResolvedValue({
      items: [
        {
          id: 'b1',
          itemCount: 12,
          returnedCount: 5,
          albumName: 'Lake Week',
          status: 'open',
          createdAt: new Date().toISOString(),
          includeSidecars: false,
        },
      ],
      nextCursor: null,
    } as never);
    await mount(LookView.Everyday);
    const row = (await screen.findByText('12 photos from Lake Week')).closest('li');
    expect(row).toHaveTextContent('5 of 12 back');
  });

  it('keeps a failed job with its reason and Retry in Everyday', async () => {
    sdkMock.searchMediaOperations.mockResolvedValue({
      items: [
        {
          id: 'job',
          kind: MediaOperationKind.Restoration,
          status: MediaOperationStatus.Failed,
          destination: MediaOperationDestination.Local,
          label: 'Summer in the Rockies',
          settings: {},
          progress: 0,
          attempt: 1,
          maxAttempts: 3,
          error: 'The disk is full',
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-01T00:00:00.000Z',
        },
      ],
      total: 1,
    } as never);
    await mount(LookView.Everyday, false);
    expect(await screen.findByText(/The disk is full/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /retry|try again/i })).toBeInTheDocument();
  });
});
