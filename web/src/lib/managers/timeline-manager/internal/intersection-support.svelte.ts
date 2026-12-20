import { TUNABLES } from '$lib/utils/tunables';
import type { TimelineManager } from '../timeline-manager.svelte';
import type { TimelineMonth } from '../timeline-month.svelte';

const EXPAND_TOP = TUNABLES.TIMELINE.INTERSECTION_EXPAND_TOP;
const EXPAND_BOTTOM = TUNABLES.TIMELINE.INTERSECTION_EXPAND_BOTTOM;

export enum ViewportProximity {
  FarFromViewport,
  NearViewport,
  InViewport,
}

export function isIntersecting(
  regionTop: number,
  regionBottom: number,
  otherTop: number,
  otherBottom: number,
): boolean {
  return regionBottom >= otherTop && regionTop < otherBottom;
}

export function isInViewport(proximity: ViewportProximity): boolean {
  return proximity === ViewportProximity.InViewport;
}

export function isInOrNearViewport(proximity: ViewportProximity): boolean {
  return proximity !== ViewportProximity.FarFromViewport;
}

function classifyProximity(top: number, bottom: number, winTop: number, winBottom: number): ViewportProximity {
  if (bottom < winTop - EXPAND_TOP || top >= winBottom + EXPAND_BOTTOM) {
    return ViewportProximity.FarFromViewport;
  }
  if (bottom < winTop || top >= winBottom) {
    return ViewportProximity.NearViewport;
  }
  return ViewportProximity.InViewport;
}

export function updateTimelineMonthViewportProximity(timelineManager: TimelineManager, month: TimelineMonth): void {
  const monthTop = month.top;
  const monthBottom = monthTop + month.height;
  const { top, bottom } = timelineManager.visibleWindow;
  const proximity = classifyProximity(monthTop, monthBottom, top, bottom);

  month.viewportProximity = proximity;
  if (proximity !== ViewportProximity.FarFromViewport) {
    timelineManager.clearDeferredLayout(month);
  }
}
