import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  asDateString,
  asDateTimeString,
  extractTimeZone,
  getAssetDateTimeUpdates,
  getPeriodStart,
  isApproximateYear,
  withApproximateDate,
  withDateTimeOffset,
} from 'src/utils/date.js';

describe('date formatting and timezone helpers', () => {
  describe('asDateString', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('returns null when input is null', () => {
      expect(asDateString(null)).toBeNull();
    });

    it('returns an already-formatted date string untouched', () => {
      expect(asDateString('2000-01-15')).toBe('2000-01-15');
    });

    const serverZones = ['UTC', 'America/Los_Angeles', 'America/New_York', 'Europe/Istanbul', 'Pacific/Kiritimati'];

    it.each(serverZones)('formats a UTC midnight Date consistently regardless of server TZ (%s)', (tz) => {
      vi.stubEnv('TZ', tz);
      expect(asDateString(new Date('2000-01-15'))).toBe('2000-01-15');
    });

    it('zero-pads years shorter than four digits', () => {
      expect(asDateString(new Date('0280-12-12'))).toBe('0280-12-12');
    });
  });

  describe('asDateTimeString', () => {
    it('returns null when input is null', () => {
      expect(asDateTimeString(null)).toBeNull();
    });

    it('returns a pre-serialized ISO timestamp untouched', () => {
      const stamp = '2000-01-15T12:00:00.000Z';
      expect(asDateTimeString(stamp)).toBe(stamp);
    });

    it('serializes a Date object to ISO 8601 UTC format', () => {
      const value = new Date('2000-01-15T12:00:00.000Z');
      expect(asDateTimeString(value)).toBe('2000-01-15T12:00:00.000Z');
    });
  });

  describe('extractTimeZone', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it.each(['America/Edmonton', 'Asia/Tokyo'])(
      'resolves UTC fallback and explicit offsets/zones independently of server TZ (%s)',
      (serverZone) => {
        vi.stubEnv('TZ', serverZone);
        expect(extractTimeZone('2020-06-10T12:30:00')?.name).toBe('UTC');
        expect(extractTimeZone('2020-06-10T12:30:00-06:00')?.offset(0)).toBe(-360);
        expect(extractTimeZone('2020-06-10T12:30:00Z')?.offset(0)).toBe(0);
        expect(extractTimeZone('2020-06-10t12:30:00+02:00[Europe/Paris]')?.name).toBe('Europe/Paris');
        expect(extractTimeZone('2020-12-10T12:30:00[Europe/Paris]')?.name).toBe('Europe/Paris');
        expect(extractTimeZone('2020-12-10T12:30:00[Invalid/Zone]')).toBeUndefined();
        expect(extractTimeZone()).toBeUndefined();
        expect(extractTimeZone('not-a-date')).toBeUndefined();
      },
    );
  });

  describe('withDateTimeOffset', () => {
    const offsetCases: Array<[string | undefined, string | undefined]> = [
      ['2020-06-10T12:30:00.123456', '2020-06-10T12:30:00.123456Z'],
      ['2020-06-10t12:30:00.123456Z', '2020-06-10T12:30:00.123456Z'],
      ['2020-06-10t12:30:00.123456', '2020-06-10T12:30:00.123456Z'],
      ['2020-06-10t12:30:00.123456+02:00[Europe/Paris]', '2020-06-10T12:30:00.123456+02:00'],
      ['2020-06-10T12:30:00.123456[Europe/Paris]', '2020-06-10T12:30:00.123456+02:00'],
      ['2020-12-10T12:30:00.123456[Europe/Paris]', '2020-12-10T12:30:00.123456+01:00'],
      ['2020-06-10T12:30:00.123456-06:00', '2020-06-10T12:30:00.123456-06:00'],
      ['2020-06-10T12:30:00.123456+0530', '2020-06-10T12:30:00.123456+05:30'],
      ['2020-06-10T12:30:00.123456Z', '2020-06-10T12:30:00.123456Z'],
      ['2020-06-10', '2020-06-10T00:00:00Z'],
      ['2020-06-10t12:30:00,123456', '2020-06-10T12:30:00.123456Z'],
      ['2020-06-10T12:30:00,123456+02:00', '2020-06-10T12:30:00.123456+02:00'],
      ['20200610T123000.123456+0200', '2020-06-10T12:30:00.123456+02:00'],
      ['2020-11-01T01:30:00.123456-04:00[America/New_York]', '2020-11-01T01:30:00.123456-04:00'],
      ['2020-11-01T01:30:00.123456-05:00[America/New_York]', '2020-11-01T01:30:00.123456-05:00'],
      ['2020-11-01T01:30:00.123456-07:00[America/Edmonton]', '2020-11-01T01:30:00.123456-07:00'],
      ['not-a-date', 'not-a-date'],
      [undefined, undefined],
    ];

    it.each(offsetCases)('normalizes %s to %s while preserving sub-second precision', (raw, expected) => {
      expect(withDateTimeOffset(raw)).toBe(expected);
    });

    it('handles pathological repeated t characters in linear time without backtracking', () => {
      const pathological = `${'t'.repeat(50_000)}[UTC]`;
      expect(withDateTimeOffset(pathological)).toBe(pathological);
    });
  });

  describe('approximate dates (FL-936)', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    const sampleInputs = [
      '1975-06-15T23:30:00-11:00',
      '1975-01-01T00:30:00+14:00',
      '1975-12-31T23:59:59.999-12:00',
      '1975-12-31T23:59:59',
      '1975-07-01T00:00:00Z',
      '1975-07-01',
    ];

    it.each(['UTC', 'Pacific/Kiritimati', 'Pacific/Pago_Pago', 'America/Edmonton', 'Asia/Kolkata'])(
      'anchors year and decade approximations to Jan 1 00:00:00Z under server TZ %s',
      (serverZone) => {
        vi.stubEnv('TZ', serverZone);
        for (const dateTimeOriginal of sampleInputs) {
          for (const [dateAccuracy, anchor] of [
            ['year', '1975-01-01T00:00:00.000Z'],
            ['decade', '1970-01-01T00:00:00.000Z'],
          ] as const) {
            const normalized = withApproximateDate({ dateTimeOriginal, dateAccuracy });
            expect(normalized).toEqual({ dateTimeOriginal: anchor, dateAccuracy, dateDetail: null });
            expect(withDateTimeOffset(normalized.dateTimeOriginal)).toBe(anchor);
            expect(extractTimeZone(normalized.dateTimeOriginal)?.name).toBe('UTC');

            const expectedDates = { fileCreatedAt: new Date(anchor), localDateTime: new Date(anchor) };
            expect(getAssetDateTimeUpdates(normalized.dateTimeOriginal)).toEqual(expectedDates);
            expect(getAssetDateTimeUpdates(normalized.dateTimeOriginal, 'UTC')).toEqual(expectedDates);
            expect(expectedDates.localDateTime.toISOString().slice(0, 10)).toBe(anchor.slice(0, 10));
          }
        }
      },
    );

    it('clears accuracy on exact date edits and returns unrelated patches unchanged', () => {
      expect(withApproximateDate({ dateTimeOriginal: '1975-06-15T10:00:00+02:00' })).toEqual({
        dateTimeOriginal: '1975-06-15T10:00:00+02:00',
        dateAccuracy: null,
        dateDetail: null,
      });
      expect(withApproximateDate({ dateTimeOriginal: '1975-06-15T10:00:00', dateAccuracy: null })).toEqual({
        dateTimeOriginal: '1975-06-15T10:00:00',
        dateAccuracy: null,
        dateDetail: null,
      });
      expect(withApproximateDate({ dateAccuracy: null })).toEqual({ dateAccuracy: null, dateDetail: null });

      const unrelatedPatch: { dateTimeOriginal?: string; isFavorite: boolean } = { isFavorite: true };
      expect(withApproximateDate(unrelatedPatch)).toBe(unrelatedPatch);
    });

    describe('month and circa-year details (FL-1814)', () => {
      it('anchors month precision to the 1st at midnight UTC in the input wall-clock month', () => {
        const monthCases = [
          ['1987-03-15T10:00:00', '1987-03-01T00:00:00.000Z'],
          ['1987-03-31T23:30:00-07:00', '1987-03-01T00:00:00.000Z'],
          ['1987-03-01T00:30:00+09:00', '1987-03-01T00:00:00.000Z'],
          ['2024-02-29T12:00:00Z', '2024-02-01T00:00:00.000Z'],
          ['1987-12-31T23:59:59', '1987-12-01T00:00:00.000Z'],
        ] as const;

        for (const [dateTimeOriginal, anchor] of monthCases) {
          expect(withApproximateDate({ dateTimeOriginal, dateAccuracy: 'year', dateDetail: 'month' })).toEqual({
            dateTimeOriginal: anchor,
            dateAccuracy: 'year',
            dateDetail: 'month',
          });
        }
      });

      it('retains the about detail alongside year accuracy', () => {
        expect(
          withApproximateDate({ dateTimeOriginal: '1987-06-15T10:00:00', dateAccuracy: 'year', dateDetail: 'about' }),
        ).toEqual({
          dateTimeOriginal: '1987-01-01T00:00:00.000Z',
          dateAccuracy: 'year',
          dateDetail: 'about',
        });
      });

      it('clears dateDetail for non-year accuracies and ordinary date updates', () => {
        expect(
          withApproximateDate({ dateTimeOriginal: '1987-06-15T10:00:00', dateAccuracy: 'decade', dateDetail: 'month' }),
        ).toEqual({
          dateTimeOriginal: '1980-01-01T00:00:00.000Z',
          dateAccuracy: 'decade',
          dateDetail: null,
        });
        expect(withApproximateDate({ dateTimeOriginal: '1987-06-15T10:00:00', dateDetail: 'month' })).toMatchObject({
          dateAccuracy: null,
          dateDetail: null,
        });
        expect(withApproximateDate({ dateTimeOriginal: '1987-06-15T10:00:00', dateAccuracy: 'year' })).toMatchObject({
          dateDetail: null,
        });
      });
    });

    it('validates approximate year/decade bounds and computes period start timestamps', () => {
      const referenceNow = new Date('2026-11-22T12:00:00.000Z');
      expect(isApproximateYear(1800, 'year', referenceNow)).toBe(true);
      expect(isApproximateYear(1799, 'year', referenceNow)).toBe(false);
      expect(isApproximateYear(1799, 'decade', referenceNow)).toBe(false);
      expect(isApproximateYear(2026, 'year', referenceNow)).toBe(true);
      expect(isApproximateYear(2027, 'year', referenceNow)).toBe(false);
      expect(isApproximateYear(2029, 'decade', referenceNow)).toBe(true);
      expect(isApproximateYear(2030, 'decade', referenceNow)).toBe(false);

      expect(getPeriodStart(1805, 'decade')).toBe('1800-01-01T00:00:00.000Z');
      expect(getPeriodStart(1989, 'decade')).toBe('1980-01-01T00:00:00.000Z');
      expect(getPeriodStart(2000, 'year')).toBe('2000-01-01T00:00:00.000Z');
    });
  });
});
