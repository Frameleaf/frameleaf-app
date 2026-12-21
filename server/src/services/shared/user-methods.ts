import { DateTime } from 'luxon';
import type { LockedVisibilityOptions } from 'src/utils/locked-visibility.js';
import { CalendarHeatmapDto } from 'src/dtos/calendar-heatmap.dto.js';
import { CalendarHeatmapType } from 'src/enum.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { asDateString } from 'src/utils/date.js';

const DEFAULT_HEATMAP_WEEKS = 52;

const resolveDateRange = (dto: CalendarHeatmapDto): { start: DateTime; end: DateTime } => {
  const end = DateTime.fromJSDate(dto.to ?? new Date(), { zone: 'utc' }).startOf('day');
  const start = (
    dto.from
      ? DateTime.fromJSDate(dto.from, { zone: 'utc' })
      : end.minus({ weeks: DEFAULT_HEATMAP_WEEKS }).plus({ days: 1 })
  ).startOf('day');
  return { start, end };
};

/**
 * Computes a daily activity series across the requested UTC date window.
 * Locked media is included only when `lockedOwnerId` is provided for an elevated owner session.
 */
export const getCalendarHeatmap = async (
  userId: string,
  dto: CalendarHeatmapDto,
  repos: { asset: AssetRepository },
  { lockedOwnerId }: LockedVisibilityOptions = {},
) => {
  const { start, end } = resolveDateRange(dto);
  const rows = await repos.asset.getCalendarHeatmap(userId, {
    from: start.toJSDate(),
    to: end.plus({ days: 1 }).toJSDate(),
    type: dto.type ?? CalendarHeatmapType.Upload,
    lockedOwnerId,
  });

  const countByDate = new Map<string, number>();
  for (const row of rows) {
    const isoDay = asDateString(row.date);
    if (isoDay) {
      countByDate.set(isoDay, row.count);
    }
  }

  const series: Array<{ date: string; count: number }> = [];
  let totalCount = 0;

  for (let cursor = start; cursor <= end; cursor = cursor.plus({ days: 1 })) {
    const isoDay = cursor.toISODate()!;
    const count = countByDate.get(isoDay) ?? 0;
    series.push({ date: isoDay, count });
    totalCount += count;
  }

  return {
    from: start.toISODate()!,
    to: end.toISODate()!,
    series,
    totalCount,
  };
};
