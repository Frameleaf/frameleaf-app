import { QueueName } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { init, register, waitLocale } from 'svelte-i18n';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import WorkRing from '$lib/components/frameleaf/look2/WorkRing.svelte';
import { activitySession } from '$lib/frameleaf/activity-session.svelte';
import { runningJobsSession } from '$lib/frameleaf/running-jobs-session.svelte';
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

  it('lets an administrator pause everything, listening to videos included', async () => {
    authManager.setUser(userAdminFactory.build({ isAdmin: true }));
    authManager.setPreferences(preferencesFactory.build());
    render(WorkRing);
    await waitFor(() => expect(runningJobsSession.loading).toBe(false));
    await fireEvent.click(screen.getByTestId('frameleaf-work-ring'));
    expect(screen.getByText('Text, documents & receipts')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Pause all' }));
    await waitFor(() =>
      expect(sdkMock.updateSpeechWork).toHaveBeenCalledWith({ speechWorkUpdateDto: { isPaused: true } }),
    );
    expect(sdkMock.updateQueue).toHaveBeenCalledWith({ name: QueueName.Ocr, queueUpdateDto: { isPaused: true } });
  });
});
