import { describe, expect, it } from 'vitest';
import { buildSparklineBuckets } from './visual-query-ribbon';

describe('visual query ribbon sparkline', () => {
  it('builds chronological normalized month buckets and skips toCheck entries', () => {
    const buckets = buildSparklineBuckets([
      { year: 2026, month: 8, assetCount: 40 },
      { year: 2026, month: 6, assetCount: 10 },
      { year: 1970, month: 1, assetCount: 5, toCheck: true },
    ]);

    expect(buckets).toHaveLength(2);
    expect(buckets[0]).toMatchObject({
      key: '2026-06',
      from: '2026-06-01',
      to: '2026-06-30',
      count: 10,
      heightPercent: 25,
    });
    expect(buckets[1]).toMatchObject({
      key: '2026-08',
      from: '2026-08-01',
      to: '2026-08-31',
      count: 40,
      heightPercent: 100,
    });
  });

  it('caps output to the most recent maxBars months', () => {
    const input = Array.from({ length: 24 }, (_, i) => ({
      year: 2024 + Math.floor(i / 12),
      month: (i % 12) + 1,
      assetCount: i + 1,
    }));
    const buckets = buildSparklineBuckets(input, 'en', 12);
    expect(buckets).toHaveLength(12);
    expect(buckets[0].key).toBe('2025-01');
    expect(buckets.at(-1)?.key).toBe('2025-12');
  });
});
