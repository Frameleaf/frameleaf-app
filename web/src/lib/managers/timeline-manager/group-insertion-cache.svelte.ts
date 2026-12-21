import { AssetOrder } from '@frameleaf/sdk';
import type { TimelineDate } from '$lib/utils/timeline-util';
import type { TimelineDay } from './timeline-day.svelte';
import type { TimelineMonth } from './timeline-month.svelte';
import type { TimelineAsset } from './types';

const dayKey = ({ year, month, day }: TimelineDate): string => `${year}:${month}:${day}`;

export class GroupInsertionCache {
  #dayIndex = new Map<string, TimelineDay>();
  unprocessedAssets: TimelineAsset[] = [];
  changedTimelineDays = new Set<TimelineDay>();
  newTimelineDays = new Set<TimelineDay>();

  getTimelineDay(date: TimelineDate): TimelineDay | undefined {
    return this.#dayIndex.get(dayKey(date));
  }

  setTimelineDay(timelineDay: TimelineDay, date: TimelineDate): void {
    this.#dayIndex.set(dayKey(date), timelineDay);
  }

  get existingTimelineDays(): Set<TimelineDay> {
    const existing = new Set<TimelineDay>();
    for (const day of this.changedTimelineDays) {
      if (!this.newTimelineDays.has(day)) {
        existing.add(day);
      }
    }
    return existing;
  }

  get updatedBuckets(): Set<TimelineMonth> {
    const months = new Set<TimelineMonth>();
    for (const day of this.changedTimelineDays) {
      months.add(day.timelineMonth);
    }
    return months;
  }

  get bucketsWithNewTimelineDays(): Set<TimelineMonth> {
    const months = new Set<TimelineMonth>();
    for (const day of this.newTimelineDays) {
      months.add(day.timelineMonth);
    }
    return months;
  }

  sort(timelineMonth: TimelineMonth, sortOrder: AssetOrder = AssetOrder.Desc): void {
    for (const day of this.changedTimelineDays) {
      day.sortAssets(sortOrder);
    }
    for (const day of this.newTimelineDays) {
      if (!this.changedTimelineDays.has(day)) {
        day.sortAssets(sortOrder);
      }
    }
    if (this.newTimelineDays.size > 0) {
      timelineMonth.sortTimelineDays();
    }
  }
}
