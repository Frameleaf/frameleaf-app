import { AssetOrder, TimeBucketDateType, type AssetResponseDto } from '@frameleaf/sdk';
import { getOrderingDate, getTimelineGroupDay, plainDateTimeCompare } from '$lib/utils/timeline-util';
import type { TimelineManager } from '../timeline-manager.svelte';
import type { TimelineMonth } from '../timeline-month.svelte';
import type { AssetDescriptor, Direction, TimelineAsset, TimelinePageKey } from '../types';

export function findTimelineMonthForAsset(
  timelineManager: TimelineManager,
  id: string,
): { timelineMonth: TimelineMonth; asset: TimelineAsset } | undefined {
  const descriptor = { id };
  for (const timelineMonth of timelineManager.months) {
    const asset = timelineMonth.findAssetById(descriptor);
    if (asset) {
      return { timelineMonth, asset };
    }
  }
  return undefined;
}

export function getTimelineMonthByDate(
  timelineManager: TimelineManager,
  targetYearMonth: TimelinePageKey,
): TimelineMonth | undefined {
  for (const month of timelineManager.months) {
    if (
      month.yearMonth.year === targetYearMonth.year &&
      month.yearMonth.month === targetYearMonth.month &&
      (targetYearMonth.page === undefined || month.yearMonth.page === targetYearMonth.page)
    ) {
      return month;
    }
  }
  return undefined;
}

export async function getAssetWithOffset(
  timelineManager: TimelineManager,
  assetDescriptor: AssetDescriptor | AssetResponseDto,
  interval: 'asset' | 'day' | 'month' | 'year' = 'asset',
  direction: Direction,
): Promise<TimelineAsset | undefined> {
  const originMonth = await timelineManager.findTimelineMonthForAsset(assetDescriptor);
  if (!originMonth) {
    return undefined;
  }

  const originAsset = originMonth.findAssetById(assetDescriptor);
  if (!originAsset) {
    return undefined;
  }

  if (interval === 'asset') {
    return stepByAsset(timelineManager, originAsset, originMonth, direction);
  }
  if (interval === 'day') {
    return stepByDay(timelineManager, originAsset, originMonth, direction);
  }
  if (interval === 'month') {
    return stepByMonth(timelineManager, originMonth, direction);
  }
  return stepByYear(timelineManager, originMonth, direction);
}

async function stepByAsset(
  timelineManager: TimelineManager,
  originAsset: TimelineAsset,
  originMonth: TimelineMonth,
  direction: Direction,
): Promise<TimelineAsset | undefined> {
  const originDay = originMonth.findTimelineDayForAsset(originAsset);
  for await (const candidate of timelineManager.assetsIterator({
    startTimelineMonth: originMonth,
    startTimelineDay: originDay,
    startAsset: originAsset,
    direction,
  })) {
    if (candidate.id !== originAsset.id) {
      return candidate;
    }
  }
  return undefined;
}

async function stepByDay(
  timelineManager: TimelineManager,
  originAsset: TimelineAsset,
  originMonth: TimelineMonth,
  direction: Direction,
): Promise<TimelineAsset | undefined> {
  const dateType = timelineManager.getDateType();
  const timeZone = timelineManager.getAddedTimeZone?.();
  const originDate = getOrderingDate(originAsset, dateType, timeZone);
  const originGroupDay = getTimelineGroupDay(originAsset, dateType, timeZone);
  const originDay = originMonth.findTimelineDayForAsset(originAsset);

  for await (const candidate of timelineManager.assetsIterator({
    startTimelineMonth: originMonth,
    startTimelineDay: originDay,
    startAsset: originAsset,
    direction,
  })) {
    const candidateDate = getOrderingDate(candidate, dateType, timeZone);
    if (
      candidateDate.year !== originDate.year ||
      candidateDate.month !== originDate.month ||
      getTimelineGroupDay(candidate, dateType, timeZone) !== originGroupDay
    ) {
      return candidate;
    }
  }
  return undefined;
}

async function firstAssetInMonth(
  timelineManager: TimelineManager,
  month: TimelineMonth,
  direction: Direction,
): Promise<TimelineAsset | undefined> {
  for await (const asset of timelineManager.assetsIterator({ startTimelineMonth: month, direction })) {
    return asset;
  }
  return undefined;
}

async function stepByMonth(
  timelineManager: TimelineManager,
  originMonth: TimelineMonth,
  direction: Direction,
): Promise<TimelineAsset | undefined> {
  const { year, month } = originMonth.yearMonth;
  for (const candidateMonth of timelineManager.timelineMonthIterator({ startTimelineMonth: originMonth, direction })) {
    if (candidateMonth.yearMonth.year !== year || candidateMonth.yearMonth.month !== month) {
      return firstAssetInMonth(timelineManager, candidateMonth, direction);
    }
  }
  return undefined;
}

async function stepByYear(
  timelineManager: TimelineManager,
  originMonth: TimelineMonth,
  direction: Direction,
): Promise<TimelineAsset | undefined> {
  const { year } = originMonth.yearMonth;
  for (const candidateMonth of timelineManager.timelineMonthIterator({ startTimelineMonth: originMonth, direction })) {
    if (candidateMonth.yearMonth.year !== year) {
      return firstAssetInMonth(timelineManager, candidateMonth, direction);
    }
  }
  return undefined;
}

/**
 * Compares two assets in timeline iteration order: by ordering year/month, grouped day,
 * and then `fileCreatedAt` within the day, reversed for descending timelines.
 */
function compareIterationOrder(
  order: AssetOrder,
  dateType: TimeBucketDateType,
  left: TimelineAsset,
  right: TimelineAsset,
  timeZone?: string,
): number {
  const leftDate = getOrderingDate(left, dateType, timeZone);
  const rightDate = getOrderingDate(right, dateType, timeZone);
  const ascendingDiff =
    leftDate.year - rightDate.year ||
    leftDate.month - rightDate.month ||
    getTimelineGroupDay(left, dateType, timeZone) - getTimelineGroupDay(right, dateType, timeZone) ||
    plainDateTimeCompare(
      true,
      dateType === TimeBucketDateType.Added ? left.createdAt : left.fileCreatedAt,
      dateType === TimeBucketDateType.Added ? right.createdAt : right.fileCreatedAt,
    );
  return order === AssetOrder.Desc ? -ascendingDiff : ascendingDiff;
}

export async function retrieveRange(
  timelineManager: TimelineManager,
  start: AssetDescriptor,
  end: AssetDescriptor,
  /** Flat or calendar-paged timelines compare index positions instead of dates. */
  position?: (asset: TimelineAsset) => number,
): Promise<TimelineAsset[]> {
  const startMatch = findTimelineMonthForAsset(timelineManager, start.id);
  const endMatch = findTimelineMonthForAsset(timelineManager, end.id);
  if (!startMatch || !endMatch) {
    return [];
  }

  let fromAsset = startMatch.asset;
  let fromMonth = startMatch.timelineMonth;
  let toAsset = endMatch.asset;

  const order = timelineManager.getAssetOrder();
  const dateType = timelineManager.getDateType();
  const timeZone = timelineManager.getAddedTimeZone?.();
  const displayOrder = (left: TimelineAsset, right: TimelineAsset): number => {
    if (left.id === right.id) {
      return 0;
    }
    const leftMonth = findTimelineMonthForAsset(timelineManager, left.id)?.timelineMonth;
    const rightMonth = findTimelineMonthForAsset(timelineManager, right.id)?.timelineMonth;
    if (!leftMonth || !rightMonth) {
      return 0;
    }
    const monthDiff = timelineManager.months.indexOf(leftMonth) - timelineManager.months.indexOf(rightMonth);
    if (monthDiff !== 0) {
      return monthDiff;
    }
    const leftDay = leftMonth.findTimelineDayForAsset(left);
    const rightDay = rightMonth.findTimelineDayForAsset(right);
    if (!leftDay || !rightDay) {
      return 0;
    }
    const dayDiff = leftMonth.timelineDays.indexOf(leftDay) - rightMonth.timelineDays.indexOf(rightDay);
    if (dayDiff !== 0) {
      return dayDiff;
    }
    return (
      leftDay.viewerAssets.findIndex((entry) => entry.id === left.id) -
      rightDay.viewerAssets.findIndex((entry) => entry.id === right.id)
    );
  };
  const compare = position
    ? (left: TimelineAsset, right: TimelineAsset) => position(left) - position(right)
    : (left: TimelineAsset, right: TimelineAsset) =>
        compareIterationOrder(order, dateType, left, right, timeZone) || displayOrder(left, right);

  if (compare(fromAsset, toAsset) > 0) {
    [fromAsset, toAsset] = [toAsset, fromAsset];
    fromMonth = endMatch.timelineMonth;
  }

  const collected: TimelineAsset[] = [];
  const startTimelineDay = fromMonth.findTimelineDayForAsset(fromAsset);
  for await (const current of timelineManager.assetsIterator({
    startTimelineMonth: fromMonth,
    startTimelineDay,
    startAsset: fromAsset,
  })) {
    if (compare(current, toAsset) > 0) {
      break;
    }
    collected.push(current);
    if (current.id === toAsset.id) {
      break;
    }
  }

  return collected;
}
