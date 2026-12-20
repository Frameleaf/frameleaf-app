/** Timeline date and formatting tests. */
import { DateTime, Settings } from 'luxon';
import { get } from 'svelte/store';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { locale as localeStore } from '$lib/stores/preferences.store';
import { parseUtcDate as toUtcDateTime } from '$lib/utils/date-time';
import {
  formatGroupTitle,
  formatTimelineMonthHeading,
  formatTimelineMonthTitle,
  getTimes,
  plainDateTimeCompare,
  toTimelineAsset,
  toISOYearMonthUTC,
  type TimelineDateTime,
} from '$lib/utils/timeline-util';
import { assetFactory as buildAsset } from '@test-data/factories/asset-factory';

const assetFactory = buildAsset;
const locale = localeStore;
const BASE_NOW_UTC = '2024-07-27T12:00:00Z';
const MAY_ROLLOVER_UTC = '2024-05-01T12:00:00Z';
const setupFakeUtcClock = () => {
  vi.useFakeTimers();
  vi.stubEnv('TZ', 'UTC');
};
const resetFakeUtcClock = () => {
  vi.setSystemTime(new Date(BASE_NOW_UTC));
  localeStore.set('en');
};
const teardownFakeUtcClock = () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
};
function groupTitleSuite() {
  beforeAll(setupFakeUtcClock);
  beforeEach(resetFakeUtcClock);
  afterAll(teardownFakeUtcClock);
  function verifiesFormattedTitle(_label: string, iso: string, lang: string, expected: string) {
    localeStore.set(lang);
    expect(formatGroupTitle(toUtcDateTime(iso))).toBe(expected);
  }
  function verifiesYesterdayAcrossMonthRollover() {
    vi.setSystemTime(new Date(MAY_ROLLOVER_UTC));
    expect(formatGroupTitle(toUtcDateTime('2024-04-30T23:59:59Z'))).toBe('yesterday');
  }
  function verifiesInvalidDateTitle(lang: string) {
    localeStore.set(lang);
    expect(formatGroupTitle(DateTime.invalid('test'))).toBe('Invalid DateTime');
  }
  it.each([
    ['today (en)', '2024-07-27T01:00:00Z', 'en', 'today'],
    ['today (es)', '2024-07-27T01:00:00Z', 'es', 'hoy'],
    ['yesterday (en)', '2024-07-26T23:59:59Z', 'en', 'yesterday'],
    ['yesterday (fr)', '2024-07-26T23:59:59Z', 'fr', 'hier'],
    ['within the past week (en)', '2024-07-21T00:00:00Z', 'en', 'Sunday'],
    ['within the past week (ar-SA)', '2024-07-21T00:00:00Z', 'ar-SA', 'الأحد'],
    ['seven days ago (en)', '2024-07-20T00:00:00Z', 'en', 'Sat, Jul 20'],
    ['seven days ago (de)', '2024-07-20T00:00:00Z', 'de', 'Sa., 20. Juli'],
    ['prior year (en)', '2020-01-01T00:00:00Z', 'en', 'Wed, Jan 1, 2020'],
    ['prior year (ja)', '2020-01-01T00:00:00Z', 'ja', '2020年1月1日(水)'],
    ['tomorrow', '2024-07-28T00:00:00Z', 'en', 'Sun, Jul 28'],
    ['next month', '2024-08-28T00:00:00Z', 'en', 'Wed, Aug 28'],
    ['next year', '2025-01-10T12:00:00Z', 'en', 'Fri, Jan 10, 2025'],
  ] as const)('formats %s as "%s"', verifiesFormattedTitle);
  it('identifies yesterday across a month rollover', verifiesYesterdayAcrossMonthRollover);
  it.each(['en', 'es'])('returns Invalid DateTime for invalid inputs under locale %s', verifiesInvalidDateTitle);
}
function isoYearMonthSuite() {
  function verifiesIsoYearMonth(_label: string, input: { year: number; month: number }, expected: string) {
    expect(toISOYearMonthUTC(input)).toBe(expected);
  }
  it.each([
    ['pads short years to four digits', { year: 28, month: 1 }, '0028-01-01T00:00:00.000Z'],
    ['pads single-digit months to two digits', { year: 2025, month: 1 }, '2025-01-01T00:00:00.000Z'],
  ] as const)('%s', verifiesIsoYearMonth);
}
describe('timeline day group titles', groupTitleSuite);
describe('formatTimelineMonthHeading', () => {
  it('writes the month in full for the loading heading, and keeps the short form for the scrubber', () => {
    locale.set('en');
    const october = DateTime.fromObject({ year: 2026, month: 10, day: 1 });
    expect(formatTimelineMonthHeading(october)).toBe('October 2026');
    expect(formatTimelineMonthTitle(october)).toBe('Oct 2026');
  });
});

describe('ISO UTC year-month serialization', isoYearMonthSuite);

describe('EXIF timeline rating projection', () => {
  it.each([
    [{ rating: null, isRejected: true }, -1],
    [{ rating: -1 }, -1],
    [{ rating: 3, isRejected: false }, 3],
    [{ rating: null, isRejected: false }, null],
  ])('preserves tile/culling rating for %j', (exifInfo, expected) => {
    expect(toTimelineAsset(assetFactory.build({ exifInfo })).rating).toBe(expected);
  });
});

describe('plainDateTimeCompare', () => {
  const date: TimelineDateTime = { year: 2024, month: 2, day: 29, hour: 23, minute: 59, second: 58, millisecond: 123 };

  it.each(['year', 'month', 'day', 'hour', 'minute', 'second', 'millisecond'] as const)(
    'compares the %s field in both directions',
    (field) => {
      const later = { ...date, [field]: date[field] + 1 };
      expect(plainDateTimeCompare(true, date, later)).toBe(-1);
      expect(plainDateTimeCompare(false, date, later)).toBe(1);
    },
  );

  it('orders calendar dates before the time of day', () => {
    const later = { ...date, year: 2025, month: 1, day: 1, hour: 0, minute: 0, second: 0, millisecond: 0 };
    expect(plainDateTimeCompare(true, date, later)).toBe(-1);
    expect(plainDateTimeCompare(false, date, later)).toBe(1);
  });

  it('keeps equal dates tied and does not mutate input', () => {
    const frozen = Object.freeze({ ...date });
    expect(plainDateTimeCompare(true, frozen, frozen)).toBe(0);
    expect(plainDateTimeCompare(false, frozen, frozen)).toBe(0);
  });

  it('sorts a same-day collection by time in either direction', () => {
    const dates = [2, 0, 1].map((second) => ({ ...date, second }));
    expect([...dates].sort(plainDateTimeCompare.bind(undefined, true)).map((date) => date.second)).toEqual([0, 1, 2]);
    expect([...dates].sort(plainDateTimeCompare.bind(undefined, false)).map((date) => date.second)).toEqual([2, 1, 0]);
  });
});

describe('getTimes', () => {
  let previousLocale = get(locale);
  beforeEach(() => {
    previousLocale = get(locale);
  });
  afterEach(() => locale.set(previousLocale));

  it.each([
    [5.75, { year: 2024, month: 3, day: 1, hour: 4, minute: 45, second: 0, millisecond: 123 }],
    [-3.5, { year: 2024, month: 2, day: 29, hour: 19, minute: 30, second: 0, millisecond: 123 }],
    [1 / 3_600_000, { year: 2024, month: 2, day: 29, hour: 23, minute: 0, second: 0, millisecond: 124 }],
    [0, { year: 2024, month: 2, day: 29, hour: 23, minute: 0, second: 0, millisecond: 123 }],
  ])('applies an offset of %s hours across leap-day boundaries', (offset, expected) => {
    locale.set('ar-SA');
    expect(getTimes('2024-02-29T23:00:00.123Z', offset)).toEqual({
      fileCreatedAt: { year: 2024, month: 2, day: 29, hour: 23, minute: 0, second: 0, millisecond: 123 },
      localDateTime: expected,
    });
  });

  it('normalizes ISO offsets to UTC before applying the local offset', () => {
    expect(getTimes('2024-01-01T00:15:00.500+05:30', -3.5)).toEqual({
      fileCreatedAt: { year: 2023, month: 12, day: 31, hour: 18, minute: 45, second: 0, millisecond: 500 },
      localDateTime: { year: 2023, month: 12, day: 31, hour: 15, minute: 15, second: 0, millisecond: 500 },
    });
  });

  it.each(['2024-01-01', '2024-001', '2024-W01-1', '2024-01-01T00:00:00'])(
    'parses %s as UTC independently of the host zone',
    (iso) => {
      const previousZone = Settings.defaultZone;
      try {
        Settings.defaultZone = 'America/Edmonton';
        expect(getTimes(iso, -3.5)).toEqual({
          fileCreatedAt: { year: 2024, month: 1, day: 1, hour: 0, minute: 0, second: 0, millisecond: 0 },
          localDateTime: { year: 2023, month: 12, day: 31, hour: 20, minute: 30, second: 0, millisecond: 0 },
        });
      } finally {
        Settings.defaultZone = previousZone;
      }
    },
  );

  it('preserves invalid date and offset behavior', () => {
    expect(getTimes('invalid', 5.5)).toEqual({ fileCreatedAt: {}, localDateTime: {} });
    expect(getTimes('invalid', NaN)).toEqual({ fileCreatedAt: {}, localDateTime: {} });
    expect(() => getTimes('2024-01-01T00:00:00Z', NaN)).toThrow();
    expect(() => getTimes('2024-01-01T00:00:00Z', Infinity)).toThrow();
    expect(() => getTimes('2024-01-01T00:00:00Z', -Infinity)).toThrow();
  });
});
