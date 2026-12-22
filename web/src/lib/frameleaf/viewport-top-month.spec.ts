import { locateViewportTopMonth, scrubberMonthPrefix } from '$lib/frameleaf/viewport-top-month';
import type { ScrubberMonth } from '$lib/managers/timeline-manager/types';

const month = (year: number, value: number, height: number): ScrubberMonth => ({
  year,
  month: value,
  title: `${year}-${value}`,
  height,
  assetCount: 5,
});

// Sep 2026 (newest, at the top) down to Oct 2025 (oldest, at the bottom), under a 100px header and
// over a 50px footer, scrolled 1:1.
const months = [month(2026, 9, 400), month(2026, 7, 300), month(2025, 10, 200)];
const layout = {
  maxScrollPercent: 1,
  topSectionHeight: 100,
  bottomSectionHeight: 50,
  months,
  prefix: scrubberMonthPrefix(months),
};
const bottom = 100 + 400 + 300 + 200 + 50;
const at = (scrollTop: number) => locateViewportTopMonth({ ...layout, scrollTop });

describe('locateViewportTopMonth', () => {
  it('reports the header, then each month, by scroll position', () => {
    expect(at(50)).toEqual({ month: 'lead-in', percent: 0.5 });
    expect(at(100).month).toBe(months[0]);
    expect(at(500)).toEqual({ month: months[1], percent: 0 });
    expect(at(650)).toEqual({ month: months[1], percent: 0.5 });
    expect(at(800)).toEqual({ month: months[2], percent: 0 });
    expect(at(1020)).toEqual({ month: 'lead-out', percent: 0.4 });
  });

  // FL-2281: a jump from the top straight to the bottom is one scroll event at the very end. It got
  // no answer, so the marker stayed on Sep 2026 at the top of the track.
  it('reports the end of the timeline at the very bottom, past the footer', () => {
    expect(at(bottom)).toEqual({ month: 'lead-out', percent: 1 });
    expect(at(bottom + 5)).toEqual({ month: 'lead-out', percent: 1 });
  });

  it('reports the end when the timeline has no footer', () => {
    expect(locateViewportTopMonth({ ...layout, bottomSectionHeight: 0, scrollTop: bottom - 50 })).toEqual({
      month: 'lead-out',
      percent: 1,
    });
  });
});
