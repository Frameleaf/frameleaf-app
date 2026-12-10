/**
 * Pure data helpers for the Composable Visual Query Ribbon & Date Density Sparkline.
 */
import { formatDate } from '$lib/frameleaf/date-format';

export type SparklineMonthInput = {
  year: number;
  month: number;
  assetCount: number;
  toCheck?: boolean;
};

export type SparklineBucket = {
  key: string;
  label: string;
  from: string;
  to: string;
  count: number;
  heightPercent: number;
};

/**
 * Converts timeline scrubber months into chronological sparkline bars (capped to the most recent 18
 * dated months so the toolbar sparkline stays scannable on multi-decade libraries).
 */
export const buildSparklineBuckets = (
  months: readonly SparklineMonthInput[],
  localeCode = 'en',
  maxBars = 18,
): SparklineBucket[] => {
  const dated = months
    .filter(
      (month) => !month.toCheck && month.year > 0 && month.month >= 1 && month.month <= 12 && month.assetCount > 0,
    )
    .sort((a, b) => a.year - b.year || a.month - b.month)
    .slice(-maxBars);

  if (dated.length === 0) {
    return [];
  }

  const maxCount = Math.max(1, ...dated.map((m) => m.assetCount));

  return dated.map((m) => {
    const monthStr = String(m.month).padStart(2, '0');
    const lastDay = new Date(Date.UTC(m.year, m.month, 0)).getUTCDate();
    const key = `${m.year}-${monthStr}`;
    return {
      key,
      label: formatDate(
        new Date(Date.UTC(m.year, m.month - 1, 15)),
        { month: 'short', year: '2-digit', timeZone: 'UTC' },
        localeCode,
      ),
      from: `${key}-01`,
      to: `${key}-${String(lastDay).padStart(2, '0')}`,
      count: m.assetCount,
      heightPercent: Math.max(18, Math.round((m.assetCount / maxCount) * 100)),
    };
  });
};
