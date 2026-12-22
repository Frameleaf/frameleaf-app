import type { ScrubberMonth, ViewportTopMonth } from '$lib/managers/timeline-manager/types';

export type ViewportTopMonthInput = {
  scrollTop: number;
  /** The manager's `maxScrollPercent`: section heights are scaled by it to scroll offsets. */
  maxScrollPercent: number;
  topSectionHeight: number;
  bottomSectionHeight: number;
  months: readonly ScrubberMonth[];
  /** Cumulative month heights: `prefix[i]` is the height of the months before `months[i]`. */
  prefix: ArrayLike<number>;
};

export type ViewportTopMonthPosition = { month: ViewportTopMonth; percent: number };

/** Cumulative heights of `months`, for an O(log M) lookup on every scroll event. */
export const scrubberMonthPrefix = (months: readonly ScrubberMonth[]): Float64Array => {
  const prefix = new Float64Array(months.length + 1);
  let sum = 0;
  for (let index = 0; index < months.length; index++) {
    sum += months[index].height;
    prefix[index + 1] = sum;
  }
  return prefix;
};

/**
 * Which part of the timeline is at the top of the viewport, and how far into it: the year scrubber's
 * marker follows this. Every scroll position gets an answer.
 *
 * FL-2281: the very bottom (the whole lead-out scrolled past) used to get none, so the marker kept
 * whatever the previous scroll event reported. A wheel reaches the bottom through the lead-out and
 * left it right; a jump from the top (the "2025" label) landed there in one event and left the
 * marker at the top, reading "Sep 2026".
 */
export const locateViewportTopMonth = ({
  scrollTop,
  maxScrollPercent,
  topSectionHeight,
  bottomSectionHeight,
  months,
  prefix,
}: ViewportTopMonthInput): ViewportTopMonthPosition => {
  const leadInScaled = topSectionHeight * maxScrollPercent;
  // a little wiggle room for subpixel resolution
  if (scrollTop - leadInScaled < -1) {
    return { month: 'lead-in', percent: Math.max(0, scrollTop / Math.max(1, leadInScaled)) };
  }

  const bodyTop = scrollTop - leadInScaled;
  // First month whose cumulative scaled bottom passes `bodyTop + 1`.
  let lo = 0;
  let hi = months.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (prefix[mid + 1] * maxScrollPercent <= bodyTop + 1) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  if (lo < months.length) {
    const remaining = bodyTop - prefix[lo] * maxScrollPercent;
    return { month: months[lo], percent: Math.max(0, remaining / Math.max(1, months[lo].height * maxScrollPercent)) };
  }
  const leadOutRemaining = bodyTop - prefix[months.length] * maxScrollPercent;
  const leadOutScaled = bottomSectionHeight * maxScrollPercent;
  // No footer to scroll through: the bottom of the last month is the end.
  const percent = leadOutScaled > 1 ? leadOutRemaining / leadOutScaled : 1;
  return { month: 'lead-out', percent: Math.min(1, Math.max(0, percent)) };
};
