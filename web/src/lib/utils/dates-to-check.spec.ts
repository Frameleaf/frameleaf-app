import type { MessageFormatter } from 'svelte-i18n';
import { datesToCheckReason, futureDatesToCheck } from '$lib/utils/dates-to-check';

const $t = ((key: string, options?: { values?: { count?: number } }) =>
  options?.values?.count === undefined ? key : `${key}:${options.values.count}`) as MessageFormatter;

describe('dates to check reason', () => {
  it('counts the photos in months a camera clock does not reset to as dated in the future', () => {
    expect(
      futureDatesToCheck([
        { timeBucket: '2031-06-01', count: 2 },
        { timeBucket: '1970-01-01', count: 1 },
        { timeBucket: '1980-01-01', count: 4 },
        { timeBucket: '2000-01-01', count: 3 },
        { timeBucket: '2027-01-01', count: 5 },
      ]),
    ).toBe(7);
  });

  it('says the clock was wrong for dates a camera clock resets to', () => {
    expect(datesToCheckReason({ count: 3, future: 0 }, $t)).toBe('frameleaf_library_dates_to_check_reason');
    expect(datesToCheckReason(undefined, $t)).toBe('frameleaf_library_dates_to_check_reason');
  });

  it('gives a date in the future the Doctor card reason', () => {
    expect(datesToCheckReason({ count: 1, future: 1 }, $t)).toBe('frameleaf_date_doctor_cause_future:1');
  });

  it('names both reasons for a group that holds both', () => {
    expect(datesToCheckReason({ count: 3, future: 2 }, $t, 'en')).toBe(
      'frameleaf_library_dates_to_check_reason and frameleaf_date_doctor_cause_future:2',
    );
  });
});
