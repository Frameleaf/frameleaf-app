import { describe, expect, it } from 'vitest';
import { buildDateChart, yearRange } from './quick-filters';

const months = [
  { year: 2026, month: 2, assetCount: 40 },
  { year: 2025, month: 8, assetCount: 30 },
  { year: 2025, month: 6, assetCount: 10 },
  { year: 1970, month: 1, assetCount: 5, toCheck: true },
];

describe('quick filters date chart', () => {
  it('draws every year of the library, oldest first, without dates to check', () => {
    const chart = buildDateChart(months, undefined);
    expect(chart).toMatchObject({ year: null, canGoBack: true });
    expect(chart.bars.map(({ label, count }) => [label, count])).toEqual([
      ['2025', 40],
      ['2026', 40],
    ]);
  });

  it('opens the months of the year a date is chosen in', () => {
    const chart = buildDateChart(months, yearRange(2025));
    expect(chart.year).toBe(2025);
    expect(chart.bars).toMatchObject([
      { key: '2025-06', from: '2025-06-01', to: '2025-06-30', count: 10, heightPercent: 33 },
      { key: '2025-08', from: '2025-08-01', to: '2025-08-31', count: 30, heightPercent: 100 },
    ]);
    expect(buildDateChart(months, { gte: '2026-02-01', lte: '2026-02-28' }).bars[0].to).toBe('2026-02-28');
  });

  it('keeps the years for a range across two of them', () => {
    expect(buildDateChart(months, { gte: '2025-06-01', lte: '2026-02-01' }).year).toBeNull();
  });

  it('starts a library of one year on its months, with nothing to go back to', () => {
    expect(buildDateChart(months.slice(1), undefined)).toMatchObject({ year: 2025, canGoBack: false });
  });
});
