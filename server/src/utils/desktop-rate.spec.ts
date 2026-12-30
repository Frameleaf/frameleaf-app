import { describe, expect, it } from 'vitest';
import {
  desktopScanPerHour,
  parseDesktopWorkloadRates,
  rateFromDurationMs,
  recordJobRate,
  recordQualificationRate,
} from 'src/utils/desktop-rate.js';

describe('desktop-rate (FL-2380)', () => {
  it('converts plausible item durations to items per hour and rejects invalid durations', () => {
    expect(rateFromDurationMs(100)).toBe(36_000);
    expect(rateFromDurationMs(400)).toBe(9000);
    expect(rateFromDurationMs(0)).toBeNull();
    expect(rateFromDurationMs(-10)).toBeNull();
    expect(rateFromDurationMs(700_000)).toBeNull();
    expect(rateFromDurationMs(NaN)).toBeNull();
  });

  it('records qualification rates without overwriting established job-based rates for the same model', () => {
    const initial = recordQualificationRate({}, { workload: 'clip', modelKey: 'clip:v1', durationMs: 100, now: 't1' });
    expect(initial?.clip).toEqual({
      perHour: 36_000,
      durationMs: 100,
      samples: 1,
      source: 'qualification',
      modelKey: 'clip:v1',
      updatedAt: 't1',
    });

    // Once 3+ jobs ran for the same model, re-qualification keeps the job-measured rate.
    const established = {
      clip: {
        perHour: 24_000,
        durationMs: 150,
        samples: 4,
        source: 'jobs' as const,
        modelKey: 'clip:v1',
        updatedAt: 't2',
      },
    };
    expect(
      recordQualificationRate(established, { workload: 'clip', modelKey: 'clip:v1', durationMs: 100, now: 't3' }),
    ).toBeNull();

    // Switching to a different model replaces the rate.
    const switched = recordQualificationRate(established, {
      workload: 'clip',
      modelKey: 'clip:v2',
      durationMs: 200,
      now: 't4',
    });
    expect(switched?.clip.perHour).toBe(18_000);
    expect(switched?.clip.source).toBe('qualification');
  });

  it('averages initial jobs, transitions to EMA, and throttles persistence after the first 5 samples', () => {
    let rates = {};
    for (let index = 1; index <= 6; index++) {
      const result = recordJobRate(rates, { workload: 'clip', modelKey: 'clip:v1', durationMs: 100, now: `t${index}` });
      expect(result).not.toBeNull();
      rates = result!.rates;
      expect(result!.shouldPersist).toBe(index <= 5);
    }
    expect((rates as Record<string, { samples: number; perHour: number }>).clip).toMatchObject({
      samples: 6,
      perHour: 36_000,
    });
  });

  it('computes overall first-scan perHour from clip alone or combined clip+face+ocr measurements', () => {
    expect(desktopScanPerHour({})).toBeNull();
    // Clip only (100ms): uses 4x full-scan factor -> 3_600_000 / 400 = 9,000 items/hr
    expect(
      desktopScanPerHour({
        clip: { perHour: 36_000, durationMs: 100, samples: 1, source: 'qualification', modelKey: 'c', updatedAt: 't' },
      }),
    ).toBe(9000);
    // Clip (100ms) + face (150ms) + ocr (150ms) = 400ms total -> 9,000 items/hr
    expect(
      desktopScanPerHour({
        clip: { perHour: 36_000, durationMs: 100, samples: 1, source: 'qualification', modelKey: 'c', updatedAt: 't' },
        face: { perHour: 24_000, durationMs: 150, samples: 1, source: 'qualification', modelKey: 'f', updatedAt: 't' },
        ocr: { perHour: 24_000, durationMs: 150, samples: 1, source: 'qualification', modelKey: 'o', updatedAt: 't' },
      }),
    ).toBe(9000);
  });

  it('drops malformed entries when parsing stored workload rates', () => {
    const parsed = parseDesktopWorkloadRates({
      clip: { perHour: 9000, durationMs: 400, samples: 2, source: 'jobs', modelKey: 'clip:v1', updatedAt: 't' },
      broken: { perHour: -5 },
    });
    expect(Object.keys(parsed)).toEqual(['clip']);
  });
});
