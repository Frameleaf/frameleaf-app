import { LibraryRedoQueue, LookDesign, LookView, OvernightStepResult, OvernightTonightWork } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { look } from '$lib/frameleaf/look.svelte';
import en from '../../../../../../../i18n/en.json';
import OvernightSchedule from './OvernightSchedule.svelte';
import {
  asTime,
  fromNoon,
  moveHandle,
  nightOutcome,
  nightStretches,
  nightWindow,
  overnightWords,
  startsNearBackups,
  usualMinutes,
} from './overnight';

const draft = vi.hoisted(() => ({ store: undefined as unknown }));
const sdk = vi.hoisted(() => ({
  getOvernight: vi.fn(),
  getBackupSchedule: vi.fn(),
  runOvernight: vi.fn(),
  stopOvernight: vi.fn(),
  cancelLibraryRedo: vi.fn(),
}));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$lib/managers/feature-flags-manager.svelte', () => ({
  featureFlagsManager: { value: { configFile: false } },
}));
vi.mock('@frameleaf/sdk', async (original) => ({ ...(await original<typeof import('@frameleaf/sdk')>()), ...sdk }));
vi.mock('$lib/frameleaf/system-config-draft.svelte', async (original) => {
  const actual = await original<typeof import('$lib/frameleaf/system-config-draft.svelte')>();
  return { ...actual, getSystemConfigDraft: () => draft.store };
});

const config = () => ({
  nightlyTasks: {
    startTime: '00:00',
    stopTime: '06:00',
    days: [0, 1, 2, 3, 4, 5, 6],
    weeklyDay: 0,
    emptyTrash: true,
    databaseCleanup: true,
    missingThumbnails: true,
    reprocessUnfinished: true,
    clusterNewFaces: true,
    generateMemories: true,
    syncQuotaUsage: true,
    steps: { cleanup: 'nightly', folders: 'nightly', icloud: 'nightly', fileChecks: 'nightly' },
  },
  trash: { enabled: true, days: 30 },
});

beforeAll(() => addMessages('dev', en));
beforeEach(() => {
  draft.store = { draft: config(), baseline: config() };
  sdk.getOvernight.mockReset().mockResolvedValue({
    timezone: 'UTC',
    nextRunAt: '2026-10-21T00:00:00.000Z',
    steps: [
      { id: 'cleanup', on: true, timing: 'nightly' },
      { id: 'folders', on: true, timing: 'nightly' },
      { id: 'icloud', on: false, timing: 'nightly' },
      { id: 'fileChecks', on: true, timing: 'nightly' },
    ],
    run: null,
    nights: [
      {
        startedAt: '2026-10-20T00:00:00.000Z',
        finishedAt: '2026-10-20T01:22:00.000Z',
        manual: false,
        results: { cleanup: 'done', folders: 'done', icloud: 'off', fileChecks: 'done' },
        removedFromTrash: 12,
        newFiles: 214,
      },
    ],
    redo: [],
    tonight: [],
  });
  sdk.getBackupSchedule.mockReset().mockResolvedValue({
    cronExpression: '0 2 * * *',
    chosen: true,
    timezone: 'UTC',
    nextRunAt: null,
    places: [{ id: 'local', on: true }],
    run: null,
    lastFinishedAt: null,
  });
  sdk.runOvernight.mockReset();
});

describe('Overnight schedule (FL-363)', () => {
  it('opens on how last night went, with the steps in order and Backup mirrored', async () => {
    render(OvernightSchedule);
    expect(await screen.findByRole('heading', { name: /Last night’s work finished at/ })).toBeInTheDocument();
    expect(screen.getAllByText('Empty Trash and tidy up').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Check added folders').length).toBeGreaterThan(0);
    // iCloud Photos is not set up, so it is not in tonight's order
    expect(screen.queryByText('Bring in new iCloud photos')).not.toBeInTheDocument();
    expect(screen.getByText('Every night at 12:00 AM, stopping at 6:00 AM.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Change in Backup' })).toBeInTheDocument();
    // no schedule expression and no operator wording anywhere
    expect(screen.queryByText(/\* \* \*/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Database cleanup|Sync quota usage/)).not.toBeInTheDocument();
  });

  it('says a step that competes with a running backup is waiting for it (FL-540)', async () => {
    sdk.getOvernight.mockResolvedValueOnce({
      ...(await sdk.getOvernight()),
      run: {
        startedAt: '2026-10-21T00:00:00.000Z',
        manual: false,
        step: 'folders',
        waitingForBackupSince: '2026-10-21T00:05:00.000Z',
        results: { cleanup: 'done' },
      },
    });
    render(OvernightSchedule);
    expect(await screen.findByRole('heading', { name: 'Waiting for the backups to finish' })).toBeInTheDocument();
    expect(screen.getAllByText(/^Waits for the backups to finish, then starts ·/).length).toBeGreaterThan(0);
  });

  it('claims nothing about the night before the server answers, and says when one is due (FL-2543)', async () => {
    const night = await sdk.getOvernight();
    let answer: (status: unknown) => void = () => {};
    sdk.getOvernight.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    render(OvernightSchedule);
    expect(screen.queryByText('The first night is still to come')).toBeNull();
    answer({ ...night, nights: [], due: true });
    expect(await screen.findByText('Tonight’s work is about to start')).toBeVisible();
    expect(screen.queryByText('The first night is still to come')).toBeNull();
  });

  it('counts only the steps that are part of the night (FL-2543)', async () => {
    const night = await sdk.getOvernight();
    sdk.getOvernight.mockResolvedValue({
      ...night,
      run: {
        startedAt: '2026-10-21T00:00:00.000Z',
        manual: false,
        step: 'fileChecks',
        results: {},
        waitingForBackupSince: null,
      },
    });
    render(OvernightSchedule);
    expect(await screen.findByText(/step 3 of 3/)).toBeVisible();
  });

  it('says what each night removed and found (FL-518)', async () => {
    render(OvernightSchedule);
    expect(await screen.findByText(/12 items left Trash for good · 214 new files/)).toBeInTheDocument();
  });

  it('says Trash is not emptied while the tidy-up is off, and switches it back on', async () => {
    const store = draft.store as { draft: ReturnType<typeof config> };
    store.draft.nightlyTasks.databaseCleanup = false;
    render(OvernightSchedule);
    expect(await screen.findByText('Trash is not being emptied')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Switch it back on' }));
    expect(store.draft.nightlyTasks.databaseCleanup).toBe(true);
  });

  it('lets an administrator switch off the unfinished processing check', async () => {
    const store = draft.store as { draft: ReturnType<typeof config> };
    render(OvernightSchedule);
    const toggle = await screen.findByRole('switch', { name: "Finish anything that didn't process" });
    expect(toggle).toHaveAttribute('aria-checked', 'true');
    await fireEvent.click(toggle);
    expect(store.draft.nightlyTasks.reprocessUnfinished).toBe(false);
  });

  it('runs the night’s work now', async () => {
    sdk.runOvernight.mockResolvedValue({ ...(await sdk.getOvernight()), run: null });
    render(OvernightSchedule);
    await fireEvent.click(await screen.findByRole('button', { name: 'Run now' }));
    expect(sdk.runOvernight).toHaveBeenCalled();
    expect(await screen.findByText(/Every step that is on runs now/)).toBeInTheDocument();
  });
});

describe('Overnight schedule › Save and … tonight (FL-2290)', () => {
  beforeAll(() => addMessages('dev', en));
  beforeEach(() => {
    draft.store = { draft: config(), baseline: config() };
    sdk.getBackupSchedule.mockReset().mockResolvedValue(null);
    sdk.getOvernight.mockReset().mockResolvedValue({
      timezone: 'UTC',
      nextRunAt: '2026-10-21T00:00:00.000Z',
      steps: [{ id: 'cleanup', on: true, timing: 'nightly' }],
      run: null,
      nights: [],
      redo: [LibraryRedoQueue.VideoConversion, LibraryRedoQueue.SmartSearch],
      tonight: [OvernightTonightWork.VideoConversion, OvernightTonightWork.SmartSearch],
    });
  });

  it('lists what the next run also starts over, and cancels one of them', async () => {
    sdk.cancelLibraryRedo.mockReset().mockResolvedValue({ tonight: [LibraryRedoQueue.SmartSearch] });
    render(OvernightSchedule);

    expect(await screen.findByRole('heading', { name: 'Also tonight' })).toBeInTheDocument();
    expect(screen.getByText('Playback copies are remade')).toBeInTheDocument();
    expect(screen.getByText('Visual search reads every photo again')).toBeInTheDocument();

    await fireEvent.click(screen.getByRole('button', { name: 'Cancel: Playback copies are remade' }));
    expect(sdk.cancelLibraryRedo).toHaveBeenCalledWith({
      libraryRedoCancelDto: { queue: LibraryRedoQueue.VideoConversion },
    });
    await waitFor(() => expect(screen.queryByText('Playback copies are remade')).not.toBeInTheDocument());
    expect(screen.getByText('Visual search reads every photo again')).toBeInTheDocument();
    expect(screen.getByText('Cancelled. It no longer runs tonight.')).toBeInTheDocument();
  });

  it('lists Best Photos and Duplicates "… tonight" too, and cancels each (FL-2334)', async () => {
    sdk.getOvernight.mockResolvedValue({
      ...(await sdk.getOvernight()),
      redo: [LibraryRedoQueue.SmartSearch],
      tonight: [
        OvernightTonightWork.SmartSearch,
        OvernightTonightWork.BestPhotos,
        OvernightTonightWork.DuplicateDetection,
      ],
    });
    sdk.cancelLibraryRedo.mockReset().mockResolvedValue({ tonight: [LibraryRedoQueue.SmartSearch] });
    render(OvernightSchedule);

    expect(await screen.findByText('Best Photos is recalculated')).toBeInTheDocument();
    expect(screen.getByText('Look-alike photos are compared again')).toBeInTheDocument();

    await fireEvent.click(screen.getByRole('button', { name: 'Cancel: Best Photos is recalculated' }));
    expect(sdk.cancelLibraryRedo).toHaveBeenCalledWith({
      libraryRedoCancelDto: { queue: OvernightTonightWork.BestPhotos },
    });
    await waitFor(() => expect(screen.queryByText('Best Photos is recalculated')).not.toBeInTheDocument());
    // the reply lists only the redo queues; the Duplicates request stays until it is cancelled
    expect(screen.getByText('Look-alike photos are compared again')).toBeInTheDocument();

    await fireEvent.click(screen.getByRole('button', { name: 'Cancel: Look-alike photos are compared again' }));
    expect(sdk.cancelLibraryRedo).toHaveBeenLastCalledWith({
      libraryRedoCancelDto: { queue: OvernightTonightWork.DuplicateDetection },
    });
    await waitFor(() => expect(screen.queryByText('Look-alike photos are compared again')).not.toBeInTheDocument());
    expect(screen.getByText('Visual search reads every photo again')).toBeInTheDocument();
  });

  it('shows nothing extra when nothing waits for tonight', async () => {
    sdk.getOvernight.mockResolvedValue({ ...(await sdk.getOvernight()), redo: [], tonight: [] });
    render(OvernightSchedule);
    await waitFor(() => expect(sdk.getOvernight).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByRole('heading', { name: 'Also tonight' })).not.toBeInTheDocument();
  });
});

describe('overnight rules', () => {
  it('tells a finished night from one that did not finish', () => {
    const { Done, Off, Stopped } = OvernightStepResult;
    expect(nightOutcome({ cleanup: Done, folders: Off, fileChecks: Done })).toEqual({
      ran: ['cleanup', 'fileChecks'],
      notFinished: [],
      problem: false,
    });
    expect(nightOutcome({ cleanup: Done, folders: Stopped }).problem).toBe(true);
  });

  it('words the schedule and warns when it starts with the backups', () => {
    expect(overnightWords({ someDays: false, stop: true })).toBe('frameleaf_overnight_words_night_stop');
    expect(overnightWords({ someDays: true, stop: false })).toBe('frameleaf_overnight_words_days');
    expect(startsNearBackups('01:30', '02:00')).toBe(true);
    expect(startsNearBackups('23:30', '00:10')).toBe(true);
    expect(startsNearBackups('00:00', '02:00')).toBe(false);
  });
});

describe('the night as a line (FL-2541)', () => {
  const night = { from: 480, span: 720 };

  it('shows 8 PM to 8 AM, or the whole day when a time falls outside that', () => {
    expect(nightWindow(['00:00', '06:00'])).toEqual(night);
    expect(nightWindow(['14:00', '06:00'])).toEqual({ from: 0, span: 1440 });
    expect(asTime(fromNoon('23:45'))).toBe('23:45');
    expect(nightStretches(night, '00:00', '')).toEqual([{ at: 720, length: 480 }]);
    expect(nightStretches({ from: 0, span: 1440 }, '09:00', '13:00')).toEqual([
      { at: 1260, length: 180 },
      { at: 0, length: 60 },
    ]);
  });

  it('moves a handle in quarter hours, never past the line or the other handle', () => {
    expect(moveHandle('start', 728, night, '00:00', '06:00')).toBe('00:15');
    expect(moveHandle('start', 2000, night, '00:00', '06:00')).toBe('05:45');
    expect(moveHandle('stop', 0, night, '00:00', '06:00')).toBe('00:15');
    expect(moveHandle('start', 0, night, '00:00', '')).toBe('20:00');
  });

  it('takes the usual length from nights that finished, and makes none up', () => {
    const took = (minutes: number, more = {}) => ({
      startedAt: '2026-10-20T00:00:00.000Z',
      finishedAt: new Date(Date.parse('2026-10-20T00:00:00.000Z') + minutes * 60_000).toISOString(),
      manual: false,
      results: { cleanup: OvernightStepResult.Done },
      ...more,
    });
    expect(usualMinutes([])).toBeNull();
    expect(
      usualMinutes([took(5, { manual: true }), took(5, { results: { cleanup: OvernightStepResult.Failed } })]),
    ).toBeNull();
    expect(usualMinutes([took(80), took(300), took(70)])).toBe(80);
  });

  it('keeps the once-a-week day on a night that runs (FL-2555)', async () => {
    const settings = { draft: config(), baseline: config() };
    settings.draft.nightlyTasks.days = [0, 3];
    draft.store = settings;
    await look.set({ design: LookDesign.V2, view: LookView.Advanced });
    render(OvernightSchedule);
    const weekly = await screen.findByRole('combobox', { name: 'Once-a-week day' });
    expect([...weekly.querySelectorAll('option')].map(({ value }) => value)).toEqual(['0', '3']);
    await fireEvent.click(screen.getByRole('button', { name: 'Sunday' }));
    expect(settings.draft.nightlyTasks.days).toEqual([3]);
    expect(settings.draft.nightlyTasks.weeklyDay).toBe(3);
  });

  it('sets the schedule from the handles and each step’s timing from its own row', async () => {
    const settings = { draft: config(), baseline: config() };
    draft.store = settings;
    await look.set({ design: LookDesign.V2, view: LookView.Advanced });
    render(OvernightSchedule);
    expect(await screen.findByText('Usually done by 1:22 AM')).toBeInTheDocument();
    const start = screen.getByRole('slider', { name: 'Start time' });
    expect(start).toHaveAttribute('aria-valuetext', '12:00 AM');
    await fireEvent.keyDown(start, { key: 'ArrowRight' });
    expect(settings.draft.nightlyTasks.startTime).toBe('00:15');
    await fireEvent.change(screen.getByRole('combobox', { name: 'When Check files runs' }), {
      target: { value: 'weekly' },
    });
    expect(settings.draft.nightlyTasks.steps.fileChecks).toBe('weekly');
    for (const name of [/^trash$/i, /^added folders$/i, /^library care$/i, /^background work$/i]) {
      expect(screen.getByRole('link', { name })).toHaveAttribute('href');
    }
    await look.set({ design: LookDesign.Classic, view: LookView.Everyday });
  });
});
