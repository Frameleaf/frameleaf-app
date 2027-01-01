import { QueueIdleReason, QueueName, QueueProblemCause, QueueProblemUnit, type QueueResponseDto } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { init, register, waitLocale } from 'svelte-i18n';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import JobsManager from '$lib/components/frameleaf/JobsManager.svelte';
import { runningJobsSession } from '$lib/frameleaf/running-jobs-session.svelte';

/** Background Work in 2.0 (FL-2491): one list; the app's own view switch decides how much of it opens. */
const state = vi.hoisted(() => ({ url: new URL('https://example.test/user-settings?section=queues') }));
const look = vi.hoisted(() => ({ isV2: true, isAdvanced: false, set: vi.fn(() => Promise.resolve()) }));
const flags = vi.hoisted(() => ({ facialRecognition: true, smartSearch: true, ocr: true }) as Record<string, boolean>);
const queues = vi.hoisted(() => ({ list: [] as QueueResponseDto[] }));
vi.mock('$app/state', () => ({
  page: {
    get url() {
      return state.url;
    },
  },
}));
vi.mock('$app/navigation', () => ({ goto: vi.fn(() => Promise.resolve()) }));
vi.mock('$lib/frameleaf/look.svelte', () => ({ look }));
vi.mock('$lib/managers/queue-manager.svelte', () => ({
  queueManager: {
    get queues() {
      return queues.list;
    },
    snapshots: [{ timestamp: 0, snapshot: [] }],
    listen: () => () => {},
    refresh: vi.fn(),
  },
}));
vi.mock('$lib/managers/feature-flags-manager.svelte', () => ({
  featureFlagsManager: {
    get value() {
      return flags;
    },
  },
}));

const queue = (name: QueueName, statistics: Partial<QueueResponseDto['statistics']> = {}, isPaused = false) =>
  ({
    name,
    isPaused,
    hasUnfinishedWork: false,
    statistics: { active: 0, completed: 0, delayed: 0, failed: 0, paused: 0, waiting: 0, ...statistics },
  }) as QueueResponseDto;

const spokenWords = { done: 6, waiting: 4, failed: 1, perHour: 2, isPaused: false };

describe('Background Work in 2.0 (FL-2491)', () => {
  beforeAll(async () => {
    await init({ fallbackLocale: 'en-US' });
    register('en-US', () => import('$i18n/en.json'));
    await waitLocale('en-US');
  });
  beforeEach(() => {
    vi.resetAllMocks();
    look.isAdvanced = false;
    Object.assign(flags, { facialRecognition: true, smartSearch: true, ocr: true, petRecognition: true });
    state.url = new URL('https://example.test/user-settings?section=queues');
    queues.list = [
      queue(QueueName.ThumbnailGeneration, { active: 2, waiting: 5 }),
      queue(QueueName.SmartSearch, { waiting: 8 }),
      queue(QueueName.Ocr, {}, true),
      queue(QueueName.BackupDatabase),
    ];
    runningJobsSession.loading = true;
    sdkMock.getRunningJobs.mockResolvedValue({
      operations: [],
      memoryExports: [],
      queues: [],
      canManageQueues: true,
      spokenWords,
    } as never);
    sdkMock.getQueueOverview.mockResolvedValue({
      problems: [
        {
          cause: QueueProblemCause.Other,
          count: 3,
          unit: QueueProblemUnit.Photos,
          queues: [QueueName.ThumbnailGeneration],
          message: 'spawn ffmpeg ENOENT',
        },
      ],
      tasks: [{ name: QueueName.SmartSearch, reason: QueueIdleReason.QuietHours, closedUntil: null }],
    } as never);
    sdkMock.listMlDestinations.mockResolvedValue([]);
    sdkMock.getMlWorkloadRoutes.mockResolvedValue({ routes: [] } as never);
    sdkMock.searchUsersAdmin.mockResolvedValue([]);
    sdkMock.updateQueue.mockResolvedValue({} as never);
  });
  const mount = async () => {
    render(JobsManager);
    await screen.findByRole('region', { name: 'Working Now' });
    await screen.findByText('Spoken Words');
  };
  const feature = (id: string) => document.querySelector<HTMLElement>(`[data-feature="${CSS.escape(id)}"]`)!;

  it('has no view switch of its own, and groups the features', async () => {
    await mount();
    expect(screen.queryByRole('button', { name: 'Advanced' })).toBeNull();
    expect(screen.getByRole('region', { name: 'Working Now' })).toContainElement(feature('ready'));
    const waiting = screen.getByRole('region', { name: 'Waiting' });
    expect(waiting).toContainElement(feature('search'));
    expect(waiting).toContainElement(feature('text'));
    expect(within(feature('search')).getByText(/tonight/i)).toBeInTheDocument();
  });

  it('puts what is turned off apart, never under Up to Date, with or without photos left', async () => {
    Object.assign(flags, { smartSearch: false, ocr: false, petRecognition: false });
    queues.list = [
      ...queues.list.filter(({ name }) => name !== QueueName.Ocr),
      queue(QueueName.Ocr),
      queue(QueueName.FaceDetection),
      queue(QueueName.PetRecognition, { waiting: 22 }),
    ];
    await mount();
    const off = screen.getByRole('region', { name: 'Turned Off' });
    for (const id of ['search', 'text']) {
      expect(off).toContainElement(feature(id));
      expect(within(feature(id)).getByText('Turned off')).toBeInTheDocument();
      expect(within(feature(id)).queryByText(/left$/)).toBeNull();
      expect(within(feature(id)).queryByRole('button', { name: /^Pause/ })).toBeNull();
    }
    // one task of Faces is off, and what waits for it does nothing: the rest of it is up to date
    const done = screen.getByRole('region', { name: 'Up to Date' });
    expect(within(done).getByText(/Faces/)).toBeInTheDocument();
    expect(within(done).queryByText(/Visual search/)).toBeNull();
  });

  it('keeps Everyday simple: no tasks, no server words', async () => {
    await mount();
    await screen.findByRole('heading', { name: /Needs a Look/ });
    expect(screen.queryByText('Show every task')).toBeNull();
    expect(screen.queryByText(/ffmpeg/)).toBeNull();
    expect(within(feature('ready')).queryByRole('button', { expanded: false })).toHaveAttribute('aria-haspopup');
  });

  it('pauses, resumes and starts a feature with one press', async () => {
    await mount();
    await fireEvent.click(screen.getByRole('button', { name: 'Resume Text, documents & receipts' }));
    await waitFor(() =>
      expect(sdkMock.updateQueue).toHaveBeenCalledWith({ name: QueueName.Ocr, queueUpdateDto: { isPaused: false } }),
    );
    await waitFor(() => expect(screen.getByRole('status')).toBeInTheDocument());
    await fireEvent.click(screen.getByRole('button', { name: 'Start Visual search now' }));
    await waitFor(() =>
      expect(sdkMock.updateQueue).toHaveBeenCalledWith({
        name: QueueName.SmartSearch,
        queueUpdateDto: { isPaused: false },
      }),
    );
  });

  it('pauses listening to videos, on its own and with everything', async () => {
    await mount();
    await fireEvent.click(screen.getByRole('button', { name: 'Pause Spoken Words' }));
    await waitFor(() =>
      expect(sdkMock.updateSpeechWork).toHaveBeenCalledWith({ speechWorkUpdateDto: { isPaused: true } }),
    );
    await waitFor(() => expect(screen.getByRole('button', { name: 'Pause everything' })).toBeEnabled());
    await fireEvent.click(screen.getByRole('button', { name: 'Pause everything' }));
    await waitFor(() => expect(sdkMock.updateQueues).toHaveBeenCalledWith({ queueUpdateAllDto: { isPaused: true } }));
  });

  it('takes one press at a time: the other buttons wait instead of doing nothing', async () => {
    look.isAdvanced = true;
    let answer = () => {};
    sdkMock.updateQueue.mockReturnValue(new Promise((resolve) => (answer = () => resolve({} as never))) as never);
    await mount();
    const resume = screen.getByRole('button', { name: 'Resume Text, documents & receipts' });
    const others = () => [
      screen.getByRole('button', { name: 'Start Visual search now' }),
      screen.getByRole('button', { name: 'Pause Spoken Words' }),
      screen.getByRole('button', { name: 'Pause everything' }),
    ];
    await fireEvent.click(resume);
    for (const button of [resume, ...others()]) {
      expect(button).toBeDisabled();
    }
    answer();
    await waitFor(() => expect(resume).toBeEnabled());
    for (const button of others()) {
      expect(button).toBeEnabled();
    }
  });

  it('opens each feature to its tasks in Advanced, and finds one', async () => {
    look.isAdvanced = true;
    await mount();
    await fireEvent.click(feature('ready').querySelector(':scope .fl2-bw-name > button')!);
    expect(feature('ready').querySelectorAll('.fl2-bw-task')).toHaveLength(1);
    await fireEvent.click(screen.getByRole('button', { name: 'Show every task' }));
    // the one with nothing to do is named on a line of its own, and still opens
    expect(document.querySelectorAll('.fl2-bw-task')).toHaveLength(3);
    const quiet = screen.getByText('Nothing to do').closest('li')!;
    expect(within(quiet).getAllByRole('button')).toHaveLength(1);
    await fireEvent.input(screen.getByRole('searchbox'), { target: { value: 'zzz' } });
    expect(screen.getByText('No task matches “zzz”.')).toBeInTheDocument();
    for (const name of ['Search and recognition tasks', 'Create a job', 'Set each task']) {
      expect(screen.getByRole('button', { name })).toBeInTheDocument();
    }
  });

  it('shows no progress for a task that is turned off, whatever waits for it', async () => {
    look.isAdvanced = true;
    // recognizing pets follows visual search
    Object.assign(flags, { smartSearch: false });
    queues.list = [...queues.list, queue(QueueName.FaceDetection), queue(QueueName.PetRecognition, { waiting: 22 })];
    await mount();
    await fireEvent.click(screen.getByRole('button', { name: 'Show every task' }));
    const off = within(feature('faces')).getByText('This feature is off').closest('li')!;
    expect(within(off).getByRole('button', { name: 'Recognizing pets' })).toBeInTheDocument();
    expect(screen.queryByText('22 left')).toBeNull();
  });

  it('opens a row’s menu with a right-click, and leaves a link its own', async () => {
    look.isAdvanced = true;
    await mount();
    const row = feature('search').querySelector('.fl2-bw-row')!;
    await fireEvent.contextMenu(row.querySelector('a')!);
    expect(screen.queryByRole('menu')).toBeNull();
    await fireEvent.contextMenu(row.querySelector('.fl2-bw-name')!);
    expect(await screen.findByRole('menu')).toBeInTheDocument();
  });

  it('takes a feature to its tasks by turning Advanced on', async () => {
    await mount();
    await fireEvent.click(within(feature('ready')).getByRole('button', { name: /Ready to browse.*/, expanded: false }));
    await fireEvent.click(await screen.findByRole('menuitem', { name: /in Advanced/ }));
    expect(look.set).toHaveBeenCalledWith({ view: 'advanced' });
  });
});
