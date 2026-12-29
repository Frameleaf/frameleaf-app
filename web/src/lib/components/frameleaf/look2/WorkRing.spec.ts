import { QueueName } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { init, register, waitLocale } from 'svelte-i18n';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import WorkRing from '$lib/components/frameleaf/look2/WorkRing.svelte';
import { activitySession } from '$lib/frameleaf/activity-session.svelte';
import { cloudWorkSession } from '$lib/frameleaf/cloud-work-session.svelte';
import { runningJobsSession } from '$lib/frameleaf/running-jobs-session.svelte';
import { spokenWordsSession } from '$lib/frameleaf/spoken-words-session.svelte';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { preferencesFactory } from '@test-data/factories/preferences-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';

const EMPTY = { operations: [], memoryExports: [], queues: [], canManageQueues: false };
const busy = {
  ...EMPTY,
  canManageQueues: true,
  queues: [
    {
      name: QueueName.Ocr,
      isPaused: false,
      canPause: true,
      active: 1,
      waiting: 9,
      processed: 0,
      total: 10,
      startedAt: null,
    },
  ],
  spokenWords: { done: 1, waiting: 2, failed: 0, perHour: 0, isPaused: false },
};

describe('the ring beside the bell (FL-2491)', () => {
  beforeAll(async () => {
    await init({ fallbackLocale: 'en-US' });
    register('en-US', () => import('$i18n/en.json'));
    await waitLocale('en-US');
  });
  beforeEach(() => {
    vi.resetAllMocks();
    runningJobsSession.summary = EMPTY;
    runningJobsSession.loading = true;
    activitySession.operations = [];
    activitySession.loading = false;
    cloudWorkSession.status = null;
    spokenWordsSession.clear();
    sdkMock.searchMediaOperations.mockResolvedValue({ items: [], total: 0 });
    sdkMock.getRunningJobs.mockResolvedValue(busy as never);
  });

  it('is always there and always leads to Activity', async () => {
    authManager.setUser(userAdminFactory.build({ isAdmin: false }));
    authManager.setPreferences(preferencesFactory.build());
    render(WorkRing);
    await fireEvent.click(screen.getByTestId('frameleaf-work-ring'));
    expect(screen.getByRole('link', { name: 'Open Activity' })).toHaveAttribute('href', '/activity');
  });

  it('never asks about, shows or pauses server work for a member', async () => {
    authManager.setUser(userAdminFactory.build({ isAdmin: false }));
    authManager.setPreferences(preferencesFactory.build());
    render(WorkRing);
    await waitFor(() => expect(sdkMock.searchMediaOperations).toHaveBeenCalled());
    await fireEvent.click(screen.getByTestId('frameleaf-work-ring'));
    expect(sdkMock.getRunningJobs).not.toHaveBeenCalled();
    expect(sdkMock.getCloudBackupStatus).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Pause all' })).toBeNull();
    expect(screen.queryByText(/Text, documents/)).toBeNull();
  });

  const openAsAdmin = async (jobs: object) => {
    sdkMock.getRunningJobs.mockResolvedValue({ ...EMPTY, canManageQueues: true, ...jobs } as never);
    authManager.setUser(userAdminFactory.build({ isAdmin: true }));
    authManager.setPreferences(preferencesFactory.build());
    render(WorkRing);
    await waitFor(() => expect(runningJobsSession.loading).toBe(false));
    await fireEvent.click(screen.getByTestId('frameleaf-work-ring'));
  };

  it('offers to resume when only spoken words are paused', async () => {
    await openAsAdmin({ spokenWords: { done: 1, waiting: 2, failed: 0, perHour: 0, isPaused: true } });
    await fireEvent.click(screen.getByRole('button', { name: 'Resume everything' }));
    await waitFor(() => expect(sdkMock.updateQueues).toHaveBeenCalledWith({ queueUpdateAllDto: { isPaused: false } }));
  });

  it('draws how far a cloud backup has got, and says when the last one finished, not that all is safe', async () => {
    sdkMock.getCloudBackupStatus.mockResolvedValue({
      lastSuccessAt: new Date().toISOString(),
      activeRun: { operationId: 'b1', task: 'backup', state: 'running', progress: 60, uploaded: 6, bytesUploaded: 9 },
      activeRestore: null,
    } as never);
    await openAsAdmin({});
    expect(await screen.findByRole('progressbar', { name: /Cloud backup/ })).toHaveAttribute('aria-valuenow', '60');
    expect(document.querySelector('.fl2-ring circle + circle')).toHaveAttribute('stroke-dasharray', '60 100');
    expect(screen.getByText(/^Last cloud backup finished/)).toBeInTheDocument();
  });

  it('names other work running beside what came in', async () => {
    const counts = { completed: 5, failed: 0, needsAttention: 0, cancelled: 0, active: 1, retrying: 0, delayed: 0 };
    const all = { ...counts, paused: 0, waiting: 4, blocked: 0, total: 10 };
    const run = {
      ...all,
      id: 'r1',
      kind: 'upload',
      origin: 'phone',
      label: 'Pixel 8',
      itemCount: 10,
      createdAt: new Date().toISOString(),
      state: 'running',
      reasons: [],
      stageTotals: all,
      steps: [{ queue: QueueName.ThumbnailGeneration, ...all }],
    };
    const thumbnails = { ...busy.queues[0], name: QueueName.ThumbnailGeneration, waiting: 4 };
    await openAsAdmin({ canReadJobRuns: true, durableRuns: [run], queues: [thumbnails, ...busy.queues] });
    expect(screen.getByText('10 photos from Pixel 8')).toBeInTheDocument();
    expect(screen.getByText('Text, documents & receipts')).toBeInTheDocument();
    expect(screen.queryByText('Ready to browse')).toBeNull();
  });

  it('never says up to date when a member’s videos could not be read', async () => {
    sdkMock.getSpeechStatus.mockRejectedValue(new Error('offline'));
    authManager.setUser(userAdminFactory.build({ isAdmin: false }));
    authManager.setPreferences(preferencesFactory.build());
    render(WorkRing);
    await waitFor(() =>
      expect(screen.getByTestId('frameleaf-work-ring')).toHaveAccessibleName('Activity: Couldn’t be read'),
    );
  });

  it('lets an administrator pause everything, listening to videos included', async () => {
    authManager.setUser(userAdminFactory.build({ isAdmin: true }));
    authManager.setPreferences(preferencesFactory.build());
    render(WorkRing);
    await waitFor(() => expect(runningJobsSession.loading).toBe(false));
    await fireEvent.click(screen.getByTestId('frameleaf-work-ring'));
    expect(screen.getByText('Text, documents & receipts')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Pause all' }));
    await waitFor(() => expect(sdkMock.updateQueues).toHaveBeenCalledWith({ queueUpdateAllDto: { isPaused: true } }));
  });
});
