import { AssetVisibility, type TimeBucketAssetResponseDto } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { tick } from 'svelte';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import LibraryTimeline from '$lib/components/frameleaf/LibraryTimeline.svelte';
import { captureLibraryAnchor } from '$lib/frameleaf/library-layout';
import { LibrarySessionStore } from '$lib/frameleaf/library-session.svelte';
import { TimelineManager } from '$lib/managers/timeline-manager/timeline-manager.svelte';
import type { TimelineAsset } from '$lib/managers/timeline-manager/types';
import { fromISODateTimeUTCToObject } from '$lib/utils/timeline-util';
import { timelineAssetFactory, toResponseDto } from '@test-data/factories/asset-factory';
import TimelineHeaderHarness from '@test-data/frameleaf/TimelineHeaderHarness.svelte';

vi.mock('$app/navigation', () => ({ afterNavigate: vi.fn(), beforeNavigate: vi.fn(), goto: vi.fn() }));
const routerStarted = vi.hoisted(() => ({ value: false }));
vi.mock('$lib/utils/router-started', () => ({ hasRouterStarted: () => routerStarted.value }));
vi.mock('$lib/managers/feature-flags-manager.svelte', () => ({
  featureFlagsManager: { value: { nsfwHiding: true } },
}));

/**
 * A year group whose older month is not loaded when the checkbox is clicked: the load is held open
 * so the test can act while it is pending.
 */
const inMonth = (month: string, count: number): TimelineAsset[] =>
  timelineAssetFactory.buildList(count).map((asset) => {
    const at = fromISODateTimeUTCToObject(`${month}-10T12:00:00.000Z`);
    return { ...asset, fileCreatedAt: at, localDateTime: at };
  });

describe('LibraryTimeline "all" grouping', () => {
  const march = inMonth('2024-03', 40);
  const february = inMonth('2024-02', 3);
  let releaseFebruary: () => void;
  let manager: TimelineManager;
  let session: LibrarySessionStore;

  beforeEach(async () => {
    vi.resetAllMocks();
    let respond!: (value: TimeBucketAssetResponseDto) => void;
    const pendingFebruary = new Promise<TimeBucketAssetResponseDto>((resolve) => (respond = resolve));
    releaseFebruary = () => respond(toResponseDto(...february));
    sdkMock.getTimeBuckets.mockResolvedValue([
      { timeBucket: '2024-03-01', count: march.length },
      { timeBucket: '2024-02-01', count: february.length },
    ]);
    sdkMock.getTimeBucket.mockImplementation(({ timeBucket }) =>
      timeBucket.startsWith('2024-03') ? Promise.resolve(toResponseDto(...march)) : pendingFebruary,
    );
    manager = new TimelineManager();
    await manager.updateViewport({ width: 1000, height: 200 });
    await tick();
    session = new LibrarySessionStore({ userId: 'user-1', pageSize: 10 });
  });

  // Years and Months are curated cards (September 24); "all" is the group whose checkbox reaches
  // months that are not loaded yet.
  const renderYears = () =>
    render(LibraryTimeline, {
      timelineManager: manager,
      session,
      grouping: 'all',
      onGroupingChange: vi.fn(),
    });

  const yearCheckbox = () =>
    screen.getByRole('checkbox', { name: 'frameleaf_library_select_all_in_group' }) as HTMLInputElement;
  const scroller = (container: HTMLElement) => container.querySelector('.fl-timeline-scroll')!;

  it('starts with the older month of the year not loaded', () => {
    expect(manager.months.map((month) => month.isLoaded)).toEqual([true, false]);
  });

  it('marks a menu open in the header, so the scrubber steps aside, and clears it when it closes', async () => {
    const { container } = renderYears();
    await tick();
    const root = container.querySelector('.fl-timeline')!;
    const menu = document.createElement('div');
    menu.setAttribute('role', 'menu');
    expect(root.classList.contains('has-header-menu')).toBe(false);

    container.querySelector('.fl-timeline-top')!.append(menu);
    await waitFor(() => expect(root.classList.contains('has-header-menu')).toBe(true));

    menu.remove();
    await waitFor(() => expect(root.classList.contains('has-header-menu')).toBe(false));
  });

  it('bounds the physical scroll surface for a timeline beyond the browser height limit', async () => {
    const { container } = renderYears();
    await tick();
    manager.months[0].height = 59_000_000;
    await tick();
    const body = container.querySelector<HTMLElement>('.fl-timeline-body')!;
    // eslint-disable-next-line unicorn/prefer-number-coercion -- CSS lengths include px.
    expect(Number.parseFloat(body.style.height)).toBeLessThanOrEqual(8_000_000);
    const scrollBy = vi.spyOn(manager, 'scrollBy');
    await fireEvent.keyDown(scroller(container), { key: 'PageDown' });
    expect(scrollBy).toHaveBeenCalledWith(manager.viewportHeight * 0.9);
    scrollBy.mockClear();
    await fireEvent.keyDown(scroller(container), { key: ' ' });
    expect(scrollBy).toHaveBeenLastCalledWith(manager.viewportHeight * 0.9);
    await fireEvent.keyDown(scroller(container), { key: ' ', shiftKey: true });
    expect(scrollBy).toHaveBeenLastCalledWith(-manager.viewportHeight * 0.9);
    const button = document.createElement('button');
    scroller(container).append(button);
    scrollBy.mockClear();
    await fireEvent.keyDown(button, { key: ' ' });
    expect(scrollBy).not.toHaveBeenCalled();
    for (const band of container.querySelectorAll<HTMLElement>('.fl-group-band')) {
      // eslint-disable-next-line unicorn/prefer-number-coercion -- CSS lengths include px.
      expect(Number.parseFloat(band.style.height)).toBeLessThanOrEqual(8_000_000);
    }
  });

  it('is busy only while the newest group request loads: check, then uncheck mid-load', async () => {
    const { container } = renderYears();
    await tick();
    await fireEvent.click(yearCheckbox());
    await waitFor(() => expect(scroller(container).getAttribute('aria-busy')).toBe('true'));
    expect(screen.getByText('loading')).toBeTruthy();

    // Unchecking supersedes the pending load: not busy any more, although the load still runs.
    await fireEvent.click(yearCheckbox());
    await waitFor(() => expect(scroller(container).getAttribute('aria-busy')).toBe('false'));

    releaseFebruary();
    await waitFor(() => expect(manager.months[1].isLoaded).toBe(true));
    await tick();
    expect(scroller(container).getAttribute('aria-busy')).toBe('false');
    expect(screen.queryByText('loading')).toBeNull();
    // The superseded load selects nothing.
    expect(session.selection).toEqual([]);
    expect(yearCheckbox().checked).toBe(false);
  });

  it('selects the whole year once the pending month loads', async () => {
    renderYears();
    await tick();
    await fireEvent.click(yearCheckbox());
    releaseFebruary();
    await waitFor(() => expect(session.selection).toHaveLength(march.length + february.length));
    expect(yearCheckbox().checked).toBe(true);
  });

  it('puts the checkbox back and says so when the view changes during the load', async () => {
    const { container } = renderYears();
    await tick();
    await fireEvent.click(yearCheckbox());
    expect(yearCheckbox().checked).toBe(true);
    session.patchView({ sort: 'rating' });
    releaseFebruary();
    await waitFor(() =>
      expect(container.ownerDocument.querySelector('[data-testid="frameleaf-grouping-status"]')?.textContent).toBe(
        'frameleaf_library_group_select_failed',
      ),
    );
    expect(session.selection).toEqual([]);
    expect(yearCheckbox().checked).toBe(false);
    expect(scroller(container).getAttribute('aria-busy')).toBe('false');
  });
});

// FL-34 (ported from PR131 8c6bf6bb31): the session privacy gate can mount a routed timeline after
// the router's first navigation, when no `afterNavigate` call will come for it
describe('LibraryTimeline mounted after the first navigation', () => {
  let manager: TimelineManager;
  let session: LibrarySessionStore;

  beforeEach(() => {
    vi.resetAllMocks();
    sdkMock.getTimeBuckets.mockResolvedValue([]);
    manager = new TimelineManager();
    session = new LibrarySessionStore({ userId: 'user-1', pageSize: 10 });
    session.dispatch({ type: 'anchor', id: 'asset-anchor' });
  });

  afterEach(() => {
    routerStarted.value = false;
  });

  const renderRouted = () =>
    render(LibraryTimeline, {
      timelineManager: manager,
      session,
      grouping: 'days',
      onGroupingChange: vi.fn(),
      enableRouting: true,
    });

  it('places the grid on mount once the router has started', async () => {
    routerStarted.value = true;
    const find = vi.spyOn(manager, 'findTimelineMonthForAsset').mockResolvedValue(undefined);

    renderRouted();

    await waitFor(() => expect(find).toHaveBeenCalledWith({ id: 'asset-anchor' }));
  });

  it('leaves the first placement to the router while it has not started', async () => {
    const find = vi.spyOn(manager, 'findTimelineMonthForAsset').mockResolvedValue(undefined);

    renderRouted();
    await tick();

    expect(find).not.toHaveBeenCalled();
  });
});

// FL-33: the layout control scrolls with the results, so reaching it (a click scrolls it into view)
// can leave the session's anchored asset off screen. The switch must come back to that asset, not
// hold whatever happened to be at the top (the e2e deep link regression).
describe('LibraryTimeline layout switch', () => {
  const march = inMonth('2024-03', 40);
  const february = inMonth('2024-02', 40);
  let manager: TimelineManager;
  let session: LibrarySessionStore;

  beforeEach(async () => {
    vi.resetAllMocks();
    sdkMock.getTimeBuckets.mockResolvedValue([
      { timeBucket: '2024-03-01', count: march.length },
      { timeBucket: '2024-02-01', count: february.length },
    ]);
    sdkMock.getTimeBucket.mockImplementation(({ timeBucket }) =>
      Promise.resolve(toResponseDto(...(timeBucket.startsWith('2024-03') ? march : february))),
    );
    manager = new TimelineManager();
    await manager.updateViewport({ width: 1000, height: 400 });
    await manager.loadTimelineMonth({ year: 2024, month: 2 }, { cancelable: false });
    await tick();
    session = new LibrarySessionStore({ userId: 'user-1', pageSize: 10 });
  });

  const frames = async (count: number) => {
    for (let index = 0; index < count; index++) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
  };

  it('comes back to the session’s anchor when it is off screen, not to the top of the view', async () => {
    const anchor = february.at(-1)!;
    render(LibraryTimeline, { timelineManager: manager, session, grouping: 'days' });
    await tick();
    session.dispatch({ type: 'anchor', id: anchor.id });
    const scrollTo = vi.spyOn(manager, 'scrollTo');
    const anchorTop = () => manager.getTimelineMonthByAssetId(anchor.id)!.findAssetAbsolutePosition(anchor.id)!.top;

    session.setLayout('work');
    await tick();
    await frames(4);

    await waitFor(() => expect(scrollTo).toHaveBeenCalled());
    const landed = scrollTo.mock.calls.at(-1)![0];
    // the anchor is in the window the scroll lands on
    expect(landed).toBeGreaterThan(anchorTop() - 400);
    expect(landed).toBeLessThanOrEqual(anchorTop() + 1);
  });

  // The Timeline's rows only have an estimated height until they are laid out, so a place computed
  // once can be short of where the anchor ends up (a deep link, then a switch to Timeline).
  it('follows the anchor while the months above it settle after the switch', async () => {
    const anchor = february.at(-1)!;
    render(LibraryTimeline, { timelineManager: manager, session, grouping: 'days' });
    await tick();
    session.dispatch({ type: 'anchor', id: anchor.id });
    const scrollTo = vi.spyOn(manager, 'scrollTo');
    const anchorTop = () => manager.getTimelineMonthByAssetId(anchor.id)!.findAssetAbsolutePosition(anchor.id)!.top;

    session.setLayout('timeline');
    await tick();
    await waitFor(() => expect(scrollTo).toHaveBeenCalled());
    const placedAt = anchorTop();
    // The header above the months is measured only now, and everything below it moves down.
    manager.topSectionHeight += 900;
    expect(anchorTop()).toBe(placedAt + 900);

    await waitFor(() => {
      const landed = scrollTo.mock.calls.at(-1)![0];
      expect(landed).toBeGreaterThan(anchorTop() - 400);
      expect(landed).toBeLessThanOrEqual(anchorTop() + 1);
    });
  });

  // Each layout's header has its own height, so holding the first photo at its old height from the
  // top of the page pushed the layout control and the Timeline's grouping row off the top.
  it('stays at the head of the page when the switch is made there', async () => {
    await manager.loadTimelineMonth({ year: 2024, month: 3 }, { cancelable: false });
    render(LibraryTimeline, { timelineManager: manager, session, grouping: 'days' });
    await tick();
    manager.updateSlidingWindow();
    // There is a photo on screen that the switch could hold in place.
    expect(captureLibraryAnchor(manager)).toBeDefined();
    const scrollTo = vi.spyOn(manager, 'scrollTo');

    session.setLayout('timeline');
    await tick();
    await frames(4);

    expect(scrollTo).not.toHaveBeenCalled();
  });

  it('holds the photo in view when the switch is made further down, with no anchor of its own', async () => {
    render(LibraryTimeline, { timelineManager: manager, session, grouping: 'days' });
    await tick();
    const visible = february[0];
    const top = manager.getTimelineMonthByAssetId(visible.id)!.findAssetAbsolutePosition(visible.id)!.top;
    screen.getByTestId('frameleaf-timeline').querySelector<HTMLElement>('.fl-timeline-scroll')!.scrollTop = top;
    manager.updateSlidingWindow();
    const scrollTo = vi.spyOn(manager, 'scrollTo');

    session.setLayout('timeline');
    await tick();
    await frames(4);

    await waitFor(() => expect(scrollTo).toHaveBeenCalled());
  });
});

// FL-33: Thumbnail size zoom in Browse and Work (template `App.jsx` "#12 grid zoom").
describe('LibraryTimeline grid zoom', () => {
  let manager: TimelineManager;
  let session: LibrarySessionStore;

  beforeEach(async () => {
    vi.resetAllMocks();
    sdkMock.getTimeBuckets.mockResolvedValue([]);
    manager = new TimelineManager();
    await manager.updateViewport({ width: 1000, height: 400 });
    session = new LibrarySessionStore({ userId: 'user-1', pageSize: 10 });
  });

  const renderLayout = (tileLayout: 'browse' | 'work' | 'timeline', thumbnailSize = 200) => {
    const onThumbnailSizeChange = vi.fn();
    render(LibraryTimeline, {
      timelineManager: manager,
      session,
      tileLayout,
      thumbnailSize,
      showDayHeaders: tileLayout === 'timeline',
      onThumbnailSizeChange,
    });
    return onThumbnailSizeChange;
  };
  const press = (key: string, init: KeyboardEventInit = {}) => fireEvent.keyDown(document.body, { key, ...init });

  it('steps the Thumbnail size with + and − in Browse and Work', async () => {
    const browse = renderLayout('browse');
    await press('+');
    expect(browse).toHaveBeenLastCalledWith(230);
    await press('-');
    expect(browse).toHaveBeenLastCalledWith(170);
  });

  it('never takes ⌘/Ctrl + or −, which stay with browser zoom', async () => {
    const work = renderLayout('work');
    await press('+', { ctrlKey: true });
    await press('-', { metaKey: true });
    expect(work).not.toHaveBeenCalled();
  });

  it('holds at the size limits', async () => {
    const atMax = renderLayout('browse', 290);
    await press('+');
    expect(atMax).not.toHaveBeenCalled();
  });

  it('leaves + and − alone in the Timeline', async () => {
    const timeline = renderLayout('timeline');
    await press('+');
    expect(timeline).not.toHaveBeenCalled();
  });

  it('zooms again once the viewer has closed, though its item stays open to resume (FL-31)', async () => {
    const browse = renderLayout('browse');
    session.open('asset-1');
    await press('+');
    expect(browse).toHaveBeenCalled();
  });

  it('scales the Timeline row height with the Thumbnail size, keeping the default at the default size', async () => {
    const { rerender } = render(LibraryTimeline, { timelineManager: manager, session, thumbnailSize: 200 });
    await tick();
    const base = manager.rowHeight;
    await rerender({ thumbnailSize: 290 });
    expect(manager.rowHeight).toBe(Math.round(base * (290 / 200)));
    await rerender({ thumbnailSize: 200 });
    expect(manager.rowHeight).toBe(base);
  });

  it('leaves + and − alone while any viewer is open', async () => {
    const { assetViewerManager } = await import('$lib/managers/asset-viewer-manager.svelte');
    const viewing = vi.spyOn(assetViewerManager, 'isViewing', 'get').mockReturnValue(true);
    const browse = renderLayout('browse');
    await press('+');
    expect(browse).not.toHaveBeenCalled();
    viewing.mockRestore();
  });

  it('lays Browse out as a square cell grid', async () => {
    renderLayout('browse');
    await tick();
    expect(manager.cells).toMatchObject({ aspect: 1, gap: 2 });
  });
});

// FL-33 / FL-50: curated Years and Months cards from GET /timeline/highlights.
describe('LibraryTimeline curated Years and Months', () => {
  let manager: TimelineManager;
  let session: LibrarySessionStore;

  beforeEach(async () => {
    vi.resetAllMocks();
    sdkMock.getTimeBuckets.mockResolvedValue([{ timeBucket: '2024-03-01', count: 2 }]);
    sdkMock.getTimeBucket.mockResolvedValue(toResponseDto(...inMonth('2024-03', 2)));
    sdkMock.getTimelineHighlights.mockImplementation(({ grouping }) =>
      Promise.resolve(
        grouping === 'year'
          ? [{ timeBucket: '2024-01-01', count: 2, keyAssetId: 'key', highlightAssetIds: [], places: ['Banff'] }]
          : [
              {
                timeBucket: '2024-03-01',
                count: 2,
                keyAssetId: 'key',
                highlightAssetIds: ['h1'],
                places: ['Banff', 'Jasper'],
              },
            ],
      ),
    );
    manager = new TimelineManager();
    await manager.updateOptions({ visibility: AssetVisibility.Timeline });
    await manager.updateViewport({ width: 1000, height: 400 });
    session = new LibrarySessionStore({ userId: 'user-1', pageSize: 10 });
  });

  const renderGrouping = (grouping: 'years' | 'months' | 'days') => {
    const onGroupingChange = vi.fn();
    const view = render(LibraryTimeline, { timelineManager: manager, session, grouping, onGroupingChange });
    return { ...view, onGroupingChange };
  };

  it('hands the grouping control to a header with room for it (FL-1391 B1)', async () => {
    const onGroupingChange = vi.fn();
    const { container, rerender } = render(TimelineHeaderHarness, {
      timelineManager: manager,
      session,
      grouping: 'days',
      onGroupingChange,
    });
    await tick();
    const row = () => container.querySelector('.fl-grouping')!;
    const slot = () => within(screen.getByTestId('header-slot'));
    expect(row().querySelectorAll('button')).toHaveLength(4);
    expect(slot().queryAllByRole('button')).toHaveLength(0);

    // The header draws the control; the row stays as an empty marker of where the header block ends.
    await rerender({ groupingInHeader: true });
    expect(row()).toBeEmptyDOMElement();
    expect(slot().getAllByRole('button')).toHaveLength(4);
    await fireEvent.click(slot().getByRole('button', { name: 'frameleaf_library_grouping_months' }));
    expect(onGroupingChange).toHaveBeenCalledWith('months');
  });

  it('forgets a header menu left open in the rows when the view turns to cards', async () => {
    const { container, rerender } = renderGrouping('days');
    await tick();
    const root = container.querySelector('.fl-timeline')!;
    const menu = document.createElement('div');
    menu.setAttribute('role', 'menu');
    container.querySelector('.fl-timeline-top')!.append(menu);
    await waitFor(() => expect(root.classList.contains('has-header-menu')).toBe(true));

    await rerender({ grouping: 'years' });
    await screen.findByRole('button', { name: 'frameleaf_timeline_card_show_months' });
    expect(root.classList.contains('has-header-menu')).toBe(false);
  });

  it('shows a card per year with the same query as the time buckets, and opens Months', async () => {
    const { onGroupingChange } = renderGrouping('years');
    const card = await screen.findByRole('button', { name: 'frameleaf_timeline_card_show_months' });
    expect(sdkMock.getTimelineHighlights).toHaveBeenCalledWith(
      expect.objectContaining({ grouping: 'year', visibility: AssetVisibility.Timeline }),
    );
    expect(card.textContent).toContain('2024');
    expect(screen.queryByTestId('frameleaf-day-group')).toBeNull();
    await fireEvent.click(card);
    expect(onGroupingChange).toHaveBeenCalledWith('months');
  });

  it('adds a highlight strip to month cards and opens Days', async () => {
    const { container, onGroupingChange } = renderGrouping('months');
    const card = await screen.findByRole('button', { name: 'frameleaf_timeline_card_show_days' });
    expect(container.querySelectorAll(':scope .fl-tl-card-strip img')).toHaveLength(1);
    await fireEvent.click(card);
    expect(onGroupingChange).toHaveBeenCalledWith('days');
  });

  it('keeps the tile flow for Days', async () => {
    renderGrouping('days');
    await tick();
    expect(screen.queryByTestId('frameleaf-timeline-cards')).toBeNull();
    expect(sdkMock.getTimelineHighlights).not.toHaveBeenCalled();
  });

  it('keeps the scrubber beside the cards and jumps to a month card, or its year card', async () => {
    const { container } = renderGrouping('months');
    await screen.findByRole('button', { name: 'frameleaf_timeline_card_show_days' });
    const slider = await screen.findByRole('slider');
    const scroller = container.querySelector<HTMLElement>('.fl-tl-cards-scroll')!;
    const scrollBy = vi.fn();
    scroller.scrollBy = scrollBy as never;
    await fireEvent.keyDown(slider, { key: 'Home' });
    expect(scrollBy).toHaveBeenCalledTimes(1);
  });

  it('refetches the cards after the library changes, once the changes settle', async () => {
    vi.useFakeTimers();
    try {
      renderGrouping('years');
      await vi.waitFor(() => expect(sdkMock.getTimelineHighlights).toHaveBeenCalledTimes(1));
      const { eventManager } = await import('$lib/managers/event-manager.svelte');
      eventManager.emit('AssetsDelete', ['a']);
      eventManager.emit('AssetsDelete', ['b']);
      await vi.advanceTimersByTimeAsync(1600);
      expect(sdkMock.getTimelineHighlights).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('says so when the cards cannot load', async () => {
    sdkMock.getTimelineHighlights.mockRejectedValue(new Error('offline'));
    renderGrouping('years');
    expect(await screen.findByText('frameleaf_timeline_cards_failed')).toBeTruthy();
  });
});

// FL-34: the Locked view lists the owner's Locked-rule matches with the locks; the prototype badges a
// match Sensitive (`AssetTile.jsx`), though it carries no lock.
describe('LibraryTimeline badges in the Locked view', () => {
  it('badges a Locked-rule match Sensitive and a lock Locked', async () => {
    vi.resetAllMocks();
    const [locked, ruleMatch] = inMonth('2024-03', 2);
    locked.visibility = AssetVisibility.Locked;
    ruleMatch.visibility = AssetVisibility.Timeline;
    sdkMock.getTimeBuckets.mockResolvedValue([{ timeBucket: '2024-03-01', count: 2 }]);
    sdkMock.getTimeBucket.mockResolvedValue(toResponseDto(locked, ruleMatch));
    const manager = new TimelineManager();
    await manager.updateOptions({ visibility: AssetVisibility.Locked });
    await manager.updateViewport({ width: 1000, height: 400 });
    const session = new LibrarySessionStore({ userId: 'user-1', pageSize: 10 });

    render(LibraryTimeline, {
      timelineManager: manager,
      session,
      grouping: 'days',
      onGroupingChange: vi.fn(),
      sensitiveFor: (asset: TimelineAsset) => asset.visibility !== AssetVisibility.Locked,
    });

    await waitFor(() => expect(screen.getAllByText('frameleaf_library_badge_locked')).toHaveLength(1));
    expect(screen.getAllByText('frameleaf_library_badge_sensitive')).toHaveLength(1);
  });
});

it('selects a complete dense calendar day across bounded pages', async () => {
  vi.resetAllMocks();
  const assets = inMonth('2024-03', 1200);
  const pages = Array.from({ length: 3 }, (_, page) => {
    const slice = assets.slice(page * 500, (page + 1) * 500);
    return {
      timeBucket: '2024-03-01',
      count: slice.length,
      page,
      after: page ? assets[page * 500 - 1].id : null,
      firstAssetId: slice[0].id,
      lastAssetId: slice.at(-1)!.id,
      days: [{ day: 10, count: 1200 }],
    };
  });
  sdkMock.getTimeBuckets.mockResolvedValue(pages);
  sdkMock.getTimeBucket.mockImplementation(async ({ firstAssetId }) => {
    const start = assets.findIndex(({ id }) => id === firstAssetId);
    return toResponseDto(...assets.slice(start, start + 500));
  });
  const manager = new TimelineManager();
  const session = new LibrarySessionStore({ userId: 'user-1', pageSize: 10 });
  try {
    await manager.updateViewport({ width: 1000, height: 200 });
    await manager.loadTimelineMonth(manager.months[0].yearMonth, { cancelable: false });
    render(LibraryTimeline, { timelineManager: manager, session, grouping: 'days', onGroupingChange: vi.fn() });
    await tick();
    const checkbox = (await screen.findAllByRole('checkbox', { name: 'frameleaf_library_select_all_in_group' }))[0];
    await fireEvent.click(checkbox);
    await waitFor(() => expect(session.selection).toHaveLength(1200));
    expect(new Set(session.selection)).toEqual(new Set(assets.map(({ id }) => id)));
    await fireEvent.click(checkbox);
    await waitFor(() => expect(session.selection).toHaveLength(0));
  } finally {
    manager.destroy();
  }
});

it('keeps existing tile DOM nodes mounted while live imports add photos to the visible month', async () => {
  vi.resetAllMocks();
  const [first, second] = inMonth('2024-03', 2);
  const initialPage = [
    {
      timeBucket: '2024-03-01',
      count: 1,
      page: 0,
      after: null,
      firstAssetId: first.id,
      lastAssetId: first.id,
      days: [{ day: 10, count: 1 }],
    },
  ];
  const updatedPage = [
    {
      timeBucket: '2024-03-01',
      count: 2,
      page: 0,
      after: null,
      firstAssetId: second.id,
      lastAssetId: first.id,
      days: [{ day: 10, count: 2 }],
    },
  ];
  sdkMock.getTimeBuckets.mockResolvedValueOnce(initialPage).mockResolvedValueOnce(updatedPage);
  sdkMock.getTimeBucket.mockResolvedValueOnce(toResponseDto(first));

  const manager = new TimelineManager();
  const session = new LibrarySessionStore({ userId: 'user-1', pageSize: 10 });
  try {
    manager.viewportWidth = 1000;
    manager.viewportHeight = 800;
    await manager.updateOptions({});
    const { container } = render(LibraryTimeline, {
      timelineManager: manager,
      session,
      grouping: 'days',
      onGroupingChange: vi.fn(),
    });
    await waitFor(() => expect(container.querySelector(`[data-asset-id="${CSS.escape(first.id)}"]`)).not.toBeNull());
    const originalTile = container.querySelector(`[data-asset-id="${CSS.escape(first.id)}"]`)!;

    let resolveSync!: (value: ReturnType<typeof toResponseDto>) => void;
    sdkMock.getTimeBucket.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveSync = resolve;
      }),
    );

    await manager.refresh();
    await tick();

    // While the refreshed bucket is still in flight, the existing tile stays mounted (no skeleton flash).
    expect(originalTile.isConnected).toBe(true);
    expect(container.querySelector(`[data-asset-id="${CSS.escape(first.id)}"]`)).toBe(originalTile);

    resolveSync(toResponseDto(second, first));
    await waitFor(() => expect(container.querySelector(`[data-asset-id="${CSS.escape(second.id)}"]`)).not.toBeNull());

    // After the new photo lands, the original tile is still the exact same DOM node.
    expect(originalTile.isConnected).toBe(true);
    expect(container.querySelector(`[data-asset-id="${CSS.escape(first.id)}"]`)).toBe(originalTile);
  } finally {
    manager.destroy();
  }
});

describe('dates that cannot be right (FL-1410)', () => {
  const august = inMonth('2026-08', 2);
  const wrong = [...inMonth('2031-06', 1), ...inMonth('1970-01', 1)];
  let manager: TimelineManager;
  let session: LibrarySessionStore;

  beforeEach(async () => {
    vi.resetAllMocks();
    sdkMock.getTimeBuckets.mockResolvedValue([{ timeBucket: '2026-08-01', count: august.length }]);
    sdkMock.getTimelineDatesToCheck.mockResolvedValue({
      count: 2,
      years: [1970, 2031],
      timeBuckets: ['2031-06-01', '1970-01-01'],
      // FL-1452: two pages, one group
      pages: [
        { timeBucket: '2031-06-01', count: 1, page: 0, after: null },
        { timeBucket: '1970-01-01', count: 1, page: 0, after: null },
      ],
    });
    sdkMock.getTimeBucket.mockImplementation(({ timeBucket, datesToCheck }) =>
      Promise.resolve(
        datesToCheck === 'only'
          ? toResponseDto(wrong[timeBucket.startsWith('2031') ? 0 : 1])
          : toResponseDto(...august),
      ),
    );
    manager = new TimelineManager();
    await manager.updateViewport({ width: 1000, height: 2000 });
    await tick();
    session = new LibrarySessionStore({ userId: 'user-1', pageSize: 10 });
  });
  afterEach(() => manager.destroy());

  const draw = (props: Record<string, unknown> = {}) =>
    render(LibraryTimeline, {
      timelineManager: manager,
      session,
      grouping: 'days',
      onGroupingChange: vi.fn(),
      onFixDates: vi.fn(),
      ...props,
    } as never);

  it('says how many and which years above the photos, and offers to fix them', async () => {
    const onFixDates = vi.fn();
    draw({ onFixDates });
    const notice = await screen.findByTestId('frameleaf-dates-notice');
    // the count and the years go to the sentence; the years as one list in the reader's language
    expect(notice.textContent).toContain('frameleaf_library_dates_notice');
    expect(notice.textContent).toContain('frameleaf_library_dates_notice_wait');
    await fireEvent.click(within(notice).getByRole('button', { name: 'frameleaf_library_dates_fix' }));
    expect(onFixDates).toHaveBeenCalledOnce();
  });

  it('keeps them in one group after the dated days, marked with why they wait', async () => {
    const { container } = draw();
    await waitFor(() => expect(manager.months.every((month) => month.isLoaded)).toBe(true));
    await tick();
    const headings = [...container.querySelectorAll(':scope [data-testid="frameleaf-day-group"] h2')].map(
      (heading) => heading.textContent,
    );
    expect(headings.at(-1)).toBe('frameleaf_library_dates_to_check');
    expect(headings).toHaveLength(2);
    expect(headings[0]).toContain('2026');
    expect(screen.getAllByTestId('frameleaf-group-flag')).toHaveLength(1);
    // the wrong dates' photos are there to open and select, last
    const tiles = [...container.querySelectorAll('[data-testid="frameleaf-asset-tile"]')];
    expect(tiles).toHaveLength(august.length + wrong.length);
  });

  it('keeps the group its own under month, year and all groupings', async () => {
    const { container } = draw({ grouping: 'all' });
    await waitFor(() => expect(manager.months.every((month) => month.isLoaded)).toBe(true));
    await tick();
    const titles = () =>
      [...container.querySelectorAll(':scope [data-testid="frameleaf-group"] h2')].map(
        (heading) => heading.textContent,
      );
    expect(titles()).toEqual(['frameleaf_library_group_all', 'frameleaf_library_dates_to_check']);
    expect(screen.getAllByTestId('frameleaf-group-flag')).toHaveLength(1);
    // its pages are one group: the first opens it, the next runs on under the same header (FL-1452)
    expect(manager.months.filter((month) => month.toCheck).map((month) => month.startsGroup)).toEqual([true, false]);
  });

  it('says nothing where the page cannot fix dates, or outside the Timeline', async () => {
    const { unmount } = draw({ onFixDates: undefined });
    await tick();
    expect(screen.queryByTestId('frameleaf-dates-notice')).toBeNull();
    unmount();
    draw({ tileLayout: 'browse', showDayHeaders: false });
    await tick();
    expect(screen.queryByTestId('frameleaf-dates-notice')).toBeNull();
  });
});

describe('LibraryTimeline Comfortable rows', () => {
  it('lets the pointer through every day but its own photos, since the days overlap (FL-2482)', async () => {
    vi.resetAllMocks();
    const march = inMonth('2024-03', 4).map((asset, index) => {
      const at = fromISODateTimeUTCToObject(`2024-03-${index < 2 ? 11 : 10}T12:00:00.000Z`);
      return { ...asset, fileCreatedAt: at, localDateTime: at };
    });
    sdkMock.getTimeBuckets.mockResolvedValue([{ timeBucket: '2024-03-01', count: march.length }]);
    sdkMock.getTimeBucket.mockResolvedValue(toResponseDto(...march));
    const manager = new TimelineManager();
    await manager.updateViewport({ width: 1000, height: 600 });
    const session = new LibrarySessionStore({ storage: null });
    session.setLayout('browse');
    session.patchView({ grouping: 'days' });
    const { container } = render(LibraryTimeline, {
      timelineManager: manager,
      session,
      tileLayout: 'browse',
      comfortable: true,
      showDayHeaders: false,
    });
    // `is-grouped` takes the pointer from the day and `.fl-day-cell` gives it back to each photo.
    await waitFor(() => expect(container.querySelectorAll(':scope .fl-day.is-grouped .fl-day-cell')).toHaveLength(4));
    expect(container.querySelectorAll(':scope .fl-day')).toHaveLength(2);
    expect(container.querySelectorAll(':scope .fl-day:not(.is-grouped)')).toHaveLength(0);
  });
});
