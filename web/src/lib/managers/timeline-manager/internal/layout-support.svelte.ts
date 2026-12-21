import { cellGrid } from '$lib/frameleaf/library-grid';
import { getJustifiedLayoutFromAssets } from '$lib/utils/layout-utils';
import type { TimelineManager } from '../timeline-manager.svelte';
import type { TimelineMonth } from '../timeline-month.svelte';
import type { UpdateGeometryOptions } from '../types';
import { leaveFlow, requestFlowLayout } from './flow-support.svelte';

const ESTIMATED_ASPECT_FACTOR = (3 / 2) * (7 / 10);

type MonthFlowGeometry = {
  containerWidth: number;
  containerHeight: number;
  getPosition: (index: number) => { top: number; left: number; width: number; height: number };
};

export function updateGeometry(
  timelineManager: TimelineManager,
  month: TimelineMonth,
  options: UpdateGeometryOptions,
): void {
  const { invalidateHeight, noDefer = false } = options;
  if (invalidateHeight) {
    month.isHeightActual = false;
  }

  if (!month.isLoaded) {
    if (!month.isHeightActual) {
      month.height = estimateMonthHeight(timelineManager, month);
    }
    return;
  }

  layoutTimelineMonth(timelineManager, month, noDefer);
}

function estimateMonthHeight(timelineManager: TimelineManager, month: TimelineMonth): number {
  const viewportWidth = timelineManager.viewportWidth;
  if (timelineManager.cells) {
    const grid = cellGrid(month.assetsCount, viewportWidth, timelineManager.cells);
    return month.groupHeaderHeight + grid.height;
  }
  const estimatedWidth = ESTIMATED_ASPECT_FACTOR * month.assetsCount * timelineManager.rowHeight;
  const rows = Math.max(1, Math.ceil(estimatedWidth / viewportWidth));
  const rowPitch = timelineManager.rowHeight + timelineManager.captionHeight;
  return month.groupHeaderHeight + rows * rowPitch;
}

export function layoutTimelineMonth(timelineManager: TimelineManager, month: TimelineMonth, noDefer = false): void {
  if (timelineManager.continuousGroups) {
    requestFlowLayout(timelineManager, month);
    return;
  }

  leaveFlow(month);

  if (timelineManager.grouping !== 'days') {
    layoutMonthAsSingleFlow(timelineManager, month);
    return;
  }

  layoutMonthByDay(timelineManager, month, noDefer);
}

function layoutMonthByDay(timelineManager: TimelineManager, month: TimelineMonth, noDefer: boolean): void {
  const layoutOptions = timelineManager.justifiedLayoutOptions;
  const { dayRows, gap, headerHeight, viewportWidth } = timelineManager;

  let yOffset = 0;
  let xOffset = 0;
  let bandHeight = 0;
  let rowIndex = 0;
  let colIndex = 0;

  for (const day of month.timelineDays) {
    day.layout(layoutOptions, noDefer);
    const extraHeader = day.headerExtra;
    const requiredWidth = day.width + (colIndex > 0 ? gap : 0);
    const fitsCurrentBand = (!dayRows || colIndex === 0) && xOffset + requiredWidth <= viewportWidth;

    if (!fitsCurrentBand) {
      yOffset += bandHeight;
      xOffset = 0;
      rowIndex++;
      colIndex = 0;
    }

    day.row = rowIndex;
    day.col = colIndex++;
    day.start = xOffset;
    day.top = yOffset + extraHeader;

    xOffset += day.width + gap;
    bandHeight = day.height + headerHeight + extraHeader;
  }

  month.height = yOffset + bandHeight;
  month.isHeightActual = true;
}

/**
 * Lays out a non-day-grouped month as a single justified flow beneath its group header,
 * while retaining day ownership for selection, navigation, and live updates.
 */
function layoutMonthAsSingleFlow(timelineManager: TimelineManager, month: TimelineMonth): void {
  const viewerAssets = month.timelineDays.flatMap((day) => day.viewerAssets);
  const geometry = getJustifiedLayoutFromAssets(
    viewerAssets.map((entry) => entry.asset),
    timelineManager.justifiedLayoutOptions,
  );
  assignMonthFlowPositions(month, geometry);
}

function assignMonthFlowPositions(month: TimelineMonth, geometry: MonthFlowGeometry): void {
  let cursor = 0;
  let hasAssets = false;
  for (const day of month.timelineDays) {
    if (day.viewerAssets.length > 0) {
      hasAssets = true;
    }
  }
  const contentHeight = hasAssets ? geometry.containerHeight : 0;

  for (const day of month.timelineDays) {
    for (const viewerAsset of day.viewerAssets) {
      viewerAsset.position = geometry.getPosition(cursor++);
    }
    day.deferredLayout = false;
    day.row = 0;
    day.col = 0;
    day.start = 0;
    day.top = 0;
    day.width = geometry.containerWidth;
    day.height = contentHeight;
    day.updateAssetBoundaries();
  }

  month.height = hasAssets ? month.groupHeaderHeight + contentHeight : 0;
  month.isHeightActual = true;
}
