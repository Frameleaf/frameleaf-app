import { fireEvent, render, screen } from '@testing-library/svelte';
import { tick } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { uploadAssetsStore } from '$lib/stores/upload';
import ActivityIndicator from './ActivityIndicator.svelte';

const state = vi.hoisted(() => ({
  indicator: { count: 0, progress: null as number | null, running: undefined as number | undefined },
  isAdmin: false,
  cards: 0,
  cardStage: 'queued',
  cloudRows: [] as { operationId: string; stage: string; progress: number | null }[],
  items: [] as unknown[],
  watchRunningJobs: vi.fn(() => () => {}),
  watchCloudWork: vi.fn(() => () => {}),
}));
vi.mock('$lib/frameleaf/activity', async (importOriginal) => ({
  buildActivityList: () => [...state.items],
  activityIndicatorState: () => ({
    count: state.indicator.running ?? state.indicator.count,
    progress: state.indicator.progress,
  }),
  activityInProgressCount: (items: unknown[], background: { stage: string }[]) =>
    state.indicator.count + items.length + background.filter((card) => card.stage !== 'paused').length,
  ACTIVITY_STAGE_KEYS: (await importOriginal<typeof import('$lib/frameleaf/activity')>()).ACTIVITY_STAGE_KEYS,
  isShownAsCloudWork: (await importOriginal<typeof import('$lib/frameleaf/activity')>()).isShownAsCloudWork,
}));
vi.mock('$lib/frameleaf/cloud-work-session.svelte', () => ({
  cloudWorkSession: {
    get rows() {
      return state.cloudRows;
    },
    watch: state.watchCloudWork,
  },
}));
vi.mock('$lib/frameleaf/activity-session.svelte', () => ({
  activitySession: { operations: [], watch: () => () => {} },
}));
vi.mock('$lib/frameleaf/background-work', () => ({
  buildBackgroundWorkCards: () =>
    Array.from({ length: state.cards }, (_, index) => ({
      id: `queue:${index}`,
      queueName: ['smartSearch', 'ocr'][index],
      stage: state.cardStage,
      progress: null,
      statusKey: 'frameleaf_activity_stage_queued',
    })),
}));
vi.mock('$lib/frameleaf/running-jobs-session.svelte', () => ({
  runningJobsSession: { summary: {}, watch: state.watchRunningJobs },
}));
vi.mock('$lib/managers/auth-manager.svelte', () => ({
  authManager: {
    get authenticated() {
      return state.isAdmin;
    },
    get user() {
      return { isAdmin: state.isAdmin };
    },
  },
}));

/** The indicator reads the upload store, so writing to it makes the component ask again. */
const report = async (indicator: { count: number; progress: number | null; running?: number }) => {
  state.indicator = { running: undefined, ...indicator };
  uploadAssetsStore.reset();
  await tick();
};

/** Review finding 4 and motion item 6: one indicator, a ring that finishes. */
describe('ActivityIndicator', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    state.indicator = { count: 0, progress: null, running: undefined };
    state.isAdmin = false;
    state.cards = 0;
    state.cardStage = 'queued';
    state.cloudRows = [];
    state.items = [];
    state.watchRunningJobs.mockClear();
    state.watchCloudWork.mockClear();
  });
  afterEach(() => vi.useRealTimers());

  it('is not drawn while nothing is running', () => {
    render(ActivityIndicator);
    expect(screen.queryByTestId('frameleaf-activity-indicator')).toBeNull();
  });

  it('opens the status popover with a link to Activity and fills the ring to the measured progress', async () => {
    const { container } = render(ActivityIndicator);
    await report({ count: 2, progress: 50 });

    const trigger = screen.getByRole('button', { name: 'frameleaf_activity_indicator_progress' });
    expect(trigger).toHaveTextContent('2');
    const arc = container.querySelector('.fl-activity-arc')!;
    const ring = Number(arc.getAttribute('stroke-dasharray'));
    expect(Number(arc.getAttribute('stroke-dashoffset'))).toBeCloseTo(ring / 2, 3);
    expect(arc).not.toHaveClass('is-indeterminate');

    await fireEvent.click(trigger);
    const link = screen.getByRole('link', { name: 'frameleaf_status_open_activity' });
    expect(link).toHaveAttribute('href', '/activity');
  });

  it('counts an administrator’s background work, as Activity’s In progress does', async () => {
    state.isAdmin = true;
    state.cards = 2;
    const { container } = render(ActivityIndicator);
    await vi.waitFor(() => expect(state.watchCloudWork).toHaveBeenCalled());
    await report({ count: 1, progress: null });

    expect(state.watchRunningJobs).toHaveBeenCalled();
    // One job runs; the two background cards make three in progress.
    expect(screen.getByRole('button', { name: 'frameleaf_activity_indicator_in_progress' })).toHaveTextContent('3');
    expect(container.querySelector('.fl-activity-arc')).toHaveClass('is-indeterminate');

    // FL-2108: the panel lists that work, and never says everything is up to date beside a count
    await fireEvent.click(screen.getByTestId('frameleaf-activity-indicator'));
    expect(screen.getByText('frameleaf_work_smart_search')).toBeInTheDocument();
    expect(screen.getByText('frameleaf_work_ocr')).toBeInTheDocument();
    expect(screen.queryByText('frameleaf_status_no_tasks')).toBeNull();
  });

  it('counts the cloud backup Activity shows, even one another administrator owns', async () => {
    state.isAdmin = true;
    state.cloudRows = [{ operationId: 'scheduled-backup', stage: 'running', progress: 30 }];
    render(ActivityIndicator);
    await vi.waitFor(() => expect(state.watchCloudWork).toHaveBeenCalled());
    await report({ count: 0, progress: null });

    expect(state.watchCloudWork).toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'frameleaf_activity_indicator_in_progress' })).toHaveTextContent('1');
  });

  it('counts a cloud operation once when both its row and the admin’s own job show it', async () => {
    state.isAdmin = true;
    state.items = [{ operationId: 'op-1', cloudWork: true, finished: false }];
    state.cloudRows = [{ operationId: 'op-1', stage: 'running', progress: 30 }];
    render(ActivityIndicator);
    await vi.waitFor(() => expect(state.watchCloudWork).toHaveBeenCalled());
    await report({ count: 0, progress: null });

    expect(screen.getByTestId('frameleaf-activity-indicator')).toHaveTextContent('1');
  });

  it('does not ask for background work for anyone else: the server sends them none', async () => {
    state.cards = 2;
    render(ActivityIndicator);
    await report({ count: 1, progress: null });

    expect(state.watchRunningJobs).not.toHaveBeenCalled();
    expect(state.watchCloudWork).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'frameleaf_activity_indicator' })).toHaveTextContent('1');
  });

  it('says "in progress" and holds the arc still when nothing counted is running (waiting work)', async () => {
    const { container } = render(ActivityIndicator);
    await report({ count: 1, progress: null, running: 0 });

    expect(screen.getByRole('button', { name: 'frameleaf_activity_indicator_in_progress' })).toHaveTextContent('1');
    expect(container.querySelector('.fl-activity-arc')).not.toHaveClass('is-indeterminate');
  });

  it('turns a quarter arc while the work reports no progress', async () => {
    const { container } = render(ActivityIndicator);
    await report({ count: 1, progress: null });

    expect(screen.getByRole('button', { name: 'frameleaf_activity_indicator' })).toBeInTheDocument();
    expect(container.querySelector('.fl-activity-arc')).toHaveClass('is-indeterminate');
  });

  it('closes into a tick when the last job ends, then goes away', async () => {
    const { container } = render(ActivityIndicator);
    await report({ count: 1, progress: 80 });
    await report({ count: 0, progress: null });

    const trigger = screen.getByRole('button', { name: 'frameleaf_activity_indicator_done' });
    expect(trigger).toHaveClass('is-done');
    expect(container.querySelector('.fl-activity-tick')).not.toBeNull();
    expect(container.querySelector('.fl-activity-arc')?.getAttribute('stroke-dashoffset')).toBe('0');
    expect(container.querySelector('.fl-activity-count')).toBeNull();

    vi.advanceTimersByTime(1500);
    await tick();
    expect(screen.queryByTestId('frameleaf-activity-indicator')).toBeNull();
  });

  it('goes away without saying the work finished when it was paused (FL-2108)', async () => {
    state.isAdmin = true;
    state.cards = 1;
    render(ActivityIndicator);
    await vi.waitFor(() => expect(screen.getByTestId('frameleaf-activity-indicator')).toBeInTheDocument());

    state.cardStage = 'paused';
    await report({ count: 0, progress: null });
    expect(screen.queryByTestId('frameleaf-activity-indicator')).toBeNull();
  });

  it('still ticks for work that finished while something else stays paused (FL-2108)', async () => {
    state.isAdmin = true;
    state.cards = 1;
    state.cardStage = 'paused';
    render(ActivityIndicator);
    await vi.waitFor(() => expect(state.watchCloudWork).toHaveBeenCalled());
    await report({ count: 1, progress: null });
    await vi.waitFor(() => expect(screen.getByTestId('frameleaf-activity-indicator')).toBeInTheDocument());

    await report({ count: 0, progress: null });
    expect(screen.getByTestId('frameleaf-activity-indicator')).toBeInTheDocument();
  });

  it('goes straight back to the ring when work starts again during the tick', async () => {
    const { container } = render(ActivityIndicator);
    await report({ count: 1, progress: 80 });
    await report({ count: 0, progress: null });
    await report({ count: 3, progress: 10 });

    expect(container.querySelector('.fl-activity-tick')).toBeNull();
    expect(screen.getByRole('button', { name: 'frameleaf_activity_indicator_progress' })).toHaveTextContent('3');
    vi.advanceTimersByTime(2000);
    await tick();
    expect(screen.getByTestId('frameleaf-activity-indicator')).toBeInTheDocument();
  });
});
