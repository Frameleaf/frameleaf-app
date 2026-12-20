import { writable as createStore } from 'svelte/store';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { locale as localeStore } from '$lib/stores/preferences.store';
import * as dateTime from './date-time';

vi.mock('$lib/stores/preferences.store', () => ({ locale: createStore('en') }));
const THIN_EN_DASH = '\u{2009}–\u{2009}';
const resetClockAndLocale = () => {
  vi.stubEnv('TZ', 'UTC');
  localeStore.set('en');
};
const restoreClockAndLocale = () => {
  vi.unstubAllEnvs();
  localeStore.set('en');
};
function shortRangeSuite() {
  beforeEach(resetClockAndLocale);
  afterAll(restoreClockAndLocale);
  it.each([
    ['same month in UTC', 'UTC', '2022-01-01T00:00:00.000Z', '2022-01-31T00:00:00.000Z', 'January 2022'],
    [
      'same month under positive TZ offset',
      'UTC+6',
      '2022-01-01T00:00:00.000Z',
      '2022-01-31T00:00:00.000Z',
      'January 2022',
    ],
    [
      'same month under negative TZ offset',
      'UTC-6',
      '2022-01-01T00:00:00.000Z',
      '2022-01-31T00:00:00.000Z',
      'January 2022',
    ],
    [
      'different months in the same year (UTC)',
      'UTC',
      '2022-01-01T00:00:00.000Z',
      '2022-02-01T00:00:00.000Z',
      `Jan${THIN_EN_DASH}Feb 2022`,
    ],
    [
      'different months in the same year (UTC+6)',
      'UTC+6',
      '2022-01-01T00:00:00.000Z',
      '2022-02-01T00:00:00.000Z',
      `Jan${THIN_EN_DASH}Feb 2022`,
    ],
    [
      'spanning years in UTC',
      'UTC',
      '2021-12-01T00:00:00.000Z',
      '2022-01-01T00:00:00.000Z',
      `Dec 2021${THIN_EN_DASH}Jan 2022`,
    ],
    [
      'spanning years under UTC+6',
      'UTC+6',
      '2021-12-01T00:00:00.000Z',
      '2022-01-01T00:00:00.000Z',
      `Dec 2021${THIN_EN_DASH}Jan 2022`,
    ],
    [
      'spanning years under UTC-6',
      'UTC-6',
      '2021-12-01T00:00:00.000Z',
      '2022-01-01T00:00:00.000Z',
      `Dec 2021${THIN_EN_DASH}Jan 2022`,
    ],
  ] as const)('formats %s independently of host time zone', (_label, tz, start, end, expected) => {
    vi.stubEnv('TZ', tz);
    expect(dateTime.getShortDateRange(start, end)).toBe(expected);
  });
  it.each([
    ['same-year month span in French', '2022-01-01T00:00:00.000Z', '2022-02-01T00:00:00.000Z', 'janv.–févr. 2022'],
    [
      'cross-year month span in French',
      '2021-12-01T00:00:00.000Z',
      '2022-01-01T00:00:00.000Z',
      `déc. 2021${THIN_EN_DASH}janv. 2022`,
    ],
  ] as const)('respects the active locale for %s', (_label, start, end, expected) => {
    localeStore.set('fr');
    expect(dateTime.getShortDateRange(start, end)).toBe(expected);
  });
}
function albumRangeSuite() {
  beforeEach(resetClockAndLocale);
  afterAll(restoreClockAndLocale);
  it.each([
    [
      'multi-day span within one month',
      'UTC',
      'en',
      '2021-01-01T00:00:00Z',
      '2021-01-05T00:00:00Z',
      `Jan 1${THIN_EN_DASH}5, 2021`,
    ],
    ['single-day span', 'UTC', 'en', '2021-01-01T09:00:00Z', '2021-01-01T10:00:00Z', 'Jan 1, 2021'],
    [
      'localized French multi-year span',
      'UTC',
      'fr',
      '2020-03-26T12:00:00Z',
      '2021-12-01T00:00:00Z',
      `26 mars 2020${THIN_EN_DASH}1 déc. 2021`,
    ],
    [
      'cross-year span ignoring UTC+6',
      'UTC+6',
      'en',
      '2021-12-01T00:00:00Z',
      '2022-01-01T00:00:00Z',
      `Dec 1, 2021${THIN_EN_DASH}Jan 1, 2022`,
    ],
    [
      'cross-year span ignoring UTC-6',
      'UTC-6',
      'en',
      '2021-12-01T00:00:00Z',
      '2022-01-01T00:00:00Z',
      `Dec 1, 2021${THIN_EN_DASH}Jan 1, 2022`,
    ],
  ] as const)('formats %s', (_label, tz, lang, start, end, expected) => {
    vi.stubEnv('TZ', tz);
    localeStore.set(lang);
    expect(dateTime.getAlbumDateRange(start, end)).toBe(expected);
  });
}
describe('short date range formatting', shortRangeSuite);
describe('album date range formatting', albumRangeSuite);
