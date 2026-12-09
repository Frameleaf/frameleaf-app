import type { TimelineDay } from './timeline-day.svelte';
import { TimelineManager } from './timeline-manager.svelte';
import { TimelineMonth } from './timeline-month.svelte';

const setup = () => {
  const manager = new TimelineManager();
  vi.spyOn(manager, 'loadTimelineMonth').mockResolvedValue(undefined);
  manager.isInitialized = true;
  manager.visibleWindow = { top: 0, bottom: 500 };
  const month = new TimelineMonth(manager, { year: 2026, month: 10 }, 0, true);
  month.isLoaded = true;
  month.height = 500;
  manager.months = [month];
  return { manager, month };
};

afterEach(() => vi.restoreAllMocks());

it('allows the next viewport update after layout throws and preserves the original error', () => {
  const { manager, month } = setup();
  const failure = new Error('synthetic layout failure');
  const update = vi.fn().mockImplementationOnce(() => {
    throw failure;
  });
  month.timelineDays = [{ deferredLayout: false, updateAssetBoundaries: update } as unknown as TimelineDay];
  expect(() => manager.updateViewportProximities()).toThrow(failure);
  manager.updateViewportProximities();
  expect(update).toHaveBeenCalledTimes(2);
});

it('keeps an unchanged viewport intersection and replaces it when its ratios change', () => {
  const { manager, month } = setup();
  manager.updateViewportProximities();
  const intersection = manager.viewportTopMonthIntersection;
  manager.updateViewportProximities();
  expect(manager.viewportTopMonthIntersection).toBe(intersection);
  manager.visibleWindow = { top: 100, bottom: 600 };
  manager.updateViewportProximities();
  expect(manager.viewportTopMonthIntersection).not.toBe(intersection);
  expect(manager.viewportTopMonthIntersection).toMatchObject({
    month,
    viewportTopRatioInMonth: 0.2,
    monthBottomViewportRatio: 0.8,
  });
});

it('batches height updates into one O(M) position sync and transitions scrolled-past months back to far', () => {
  const manager = new TimelineManager();
  vi.spyOn(manager, 'loadTimelineMonth').mockResolvedValue(undefined);
  manager.isInitialized = true;
  manager.visibleWindow = { top: 0, bottom: 500 };

  const months = Array.from({ length: 40 }, (_, index) => {
    const year = 2026 - Math.floor(index / 12);
    const monthNumber = 12 - (index % 12);
    const month = new TimelineMonth(manager, { year, month: monthNumber }, 10, false);
    month.initializeGeometry(index, index * 100);
    month.height = 100;
    return month;
  });
  manager.months = months;

  manager.batchHeights(() => {
    for (const [index, month] of months.entries()) {
      month.height = 200 + (index % 5) * 10;
    }
  });

  let expectedTop = 0;
  for (const month of months) {
    expect(month.top).toBe(expectedTop);
    expectedTop += month.height;
  }

  manager.updateViewportProximities();
  expect(months[0].isInViewport).toBe(true);
  expect(months[39].isInOrNearViewport).toBe(false);

  // Scroll to the bottom so month 0 leaves the expanded viewport and month 39 enters it.
  manager.visibleWindow = { top: expectedTop - 500, bottom: expectedTop };
  manager.updateViewportProximities();
  expect(months[0].isInOrNearViewport).toBe(false);
  expect(months[39].isInViewport).toBe(true);
});
