import { DateTime, type Zone } from 'luxon';
import { isoDateToDate, isoDatetimeToDate } from 'src/validation.js';

export const DATE_ACCURACIES = ['year', 'decade'] as const;
export type DateAccuracy = (typeof DATE_ACCURACIES)[number];

export const DATE_DETAILS = ['month', 'about'] as const;
export type DateDetail = (typeof DATE_DETAILS)[number];

export const LIFE_DATE_PRECISIONS = ['month', 'year', 'about'] as const;
export type LifeDatePrecision = (typeof LIFE_DATE_PRECISIONS)[number];

export const MIN_APPROXIMATE_YEAR = 1800;

const TRAILING_OFFSET_PATTERN = /(?:Z|[+-]\d{2}(?::?\d{2})?)$/iu;
const FRACTIONAL_SECONDS_PATTERN = /^[^.,[]*[.,](\d+)/u;
const MONTH_START_PATTERN = /^\d{4}-\d{2}-01$/;
const YEAR_START_PATTERN = /^\d{4}-01-01$/;

const hasExplicitOffsetWithBracketZone = (value: string): boolean => {
  const timeSeparator = value.search(/[tT]/u);
  if (timeSeparator === -1) {
    return false;
  }
  const bracketIndex = value.indexOf('[', timeSeparator + 1);
  if (bracketIndex <= timeSeparator + 1) {
    return false;
  }
  return TRAILING_OFFSET_PATTERN.test(value.slice(timeSeparator + 1, bracketIndex));
};

const extractFractionalSeconds = (value: string): string | undefined => {
  const timeSeparator = value.search(/[tT]/u);
  if (timeSeparator === -1) {
    return undefined;
  }
  return FRACTIONAL_SECONDS_PATTERN.exec(value.slice(timeSeparator + 1))?.[1];
};

export const asDateTimeString = <T extends Date | string | undefined | null>(value: T): Exclude<T, Date> =>
  (value instanceof Date ? isoDatetimeToDate.encode(value) : value) as Exclude<T, Date>;

export const asDateString = (value: Date | string | null): string | null =>
  value instanceof Date ? isoDateToDate.encode(value) : value;

export const withDateTimeOffset = (value?: string): string | undefined => {
  if (!value) {
    return value;
  }

  const initial = DateTime.fromISO(value, { setZone: true, zone: 'UTC' });
  if (!initial.isValid) {
    return value;
  }

  const hasBracketedOffset = hasExplicitOffsetWithBracketZone(value);
  const resolved = hasBracketedOffset
    ? DateTime.fromISO(value.split('[', 1)[0], { setZone: true, zone: 'UTC' })
    : initial;
  if (!resolved.isValid) {
    return value;
  }

  const fractionalDigits = extractFractionalSeconds(value);
  const serialized = resolved.toISO({ suppressMilliseconds: !fractionalDigits })!;
  return fractionalDigits ? serialized.replace(/\.\d+(?=[Z+-])/u, () => `.${fractionalDigits}`) : serialized;
};

export const extractTimeZone = (dateTimeOriginal?: string | null): Zone | undefined => {
  if (!dateTimeOriginal) {
    return undefined;
  }
  const parsed = DateTime.fromISO(dateTimeOriginal, { setZone: true, zone: 'UTC' });
  if (!parsed.isValid) {
    return undefined;
  }
  return parsed.zone.type === 'fixed' || parsed.zone.type === 'iana' ? parsed.zone : undefined;
};

export const mergeTimeZone = (dateTimeOriginal?: string | null, timeZone?: string | null): DateTime | undefined =>
  dateTimeOriginal ? DateTime.fromISO(dateTimeOriginal, { zone: 'UTC' }).setZone(timeZone ?? undefined) : undefined;

export const isDateEstimated = ({
  dateTimeOriginal,
  estimatedDateTimeOriginal,
}: {
  dateTimeOriginal?: Date | string | null;
  estimatedDateTimeOriginal?: Date | string | null;
}): boolean =>
  Boolean(dateTimeOriginal) &&
  Boolean(estimatedDateTimeOriginal) &&
  new Date(dateTimeOriginal!).getTime() === new Date(estimatedDateTimeOriginal!).getTime();

export const getAssetDateTimeUpdates = (
  dateTimeOriginal?: string,
  timeZone?: string | null,
  previous?: { fileCreatedAt: Date; localDateTime: Date },
): { fileCreatedAt?: Date; localDateTime?: Date } => {
  if (!dateTimeOriginal) {
    return {};
  }

  const parsed = DateTime.fromISO(withDateTimeOffset(dateTimeOriginal)!, { setZone: true, zone: 'UTC' });
  if (!parsed.isValid) {
    return {};
  }

  const inTargetZone = timeZone ? parsed.setZone(timeZone) : undefined;
  let localDateTime: Date;
  if (inTargetZone?.isValid) {
    localDateTime = inTargetZone.setZone('UTC', { keepLocalTime: true }).toJSDate();
  } else if (previous) {
    const offsetMs = previous.localDateTime.getTime() - previous.fileCreatedAt.getTime();
    localDateTime = new Date(parsed.toMillis() + offsetMs);
  } else {
    localDateTime = parsed.setZone('UTC', { keepLocalTime: true }).toJSDate();
  }

  return {
    fileCreatedAt: parsed.toUTC().toJSDate(),
    localDateTime,
  };
};

export const isLifeDatePeriodStart = (date: string, precision: LifeDatePrecision): boolean =>
  precision === 'month' ? MONTH_START_PATTERN.test(date) : YEAR_START_PATTERN.test(date);

export const getPeriodStartYear = (year: number, accuracy: DateAccuracy): number =>
  accuracy === 'decade' ? Math.floor(year / 10) * 10 : year;

export const isApproximateYear = (year: number, accuracy: DateAccuracy, now = new Date()): boolean =>
  Number.isSafeInteger(year) &&
  year >= MIN_APPROXIMATE_YEAR &&
  getPeriodStartYear(year, accuracy) <= now.getUTCFullYear();

export const getPeriodStart = (year: number, accuracy: DateAccuracy): string =>
  `${String(getPeriodStartYear(year, accuracy)).padStart(4, '0')}-01-01T00:00:00.000Z`;

export const getCaptureYear = (dateTimeOriginal: string): number =>
  DateTime.fromISO(dateTimeOriginal, { setZone: true, zone: 'UTC' }).year;

export const getMonthStart = (dateTimeOriginal: string): string => {
  const parsed = DateTime.fromISO(dateTimeOriginal, { setZone: true, zone: 'UTC' });
  const yyyy = String(parsed.year).padStart(4, '0');
  const mm = String(parsed.month).padStart(2, '0');
  return `${yyyy}-${mm}-01T00:00:00.000Z`;
};

export const withApproximateDate = <
  T extends { dateTimeOriginal?: string; dateAccuracy?: DateAccuracy | null; dateDetail?: DateDetail | null },
>(
  dto: T,
): T => {
  if (dto.dateTimeOriginal === undefined && dto.dateAccuracy === undefined) {
    return dto;
  }

  const dateAccuracy = dto.dateAccuracy ?? null;
  const dateDetail = dateAccuracy === 'year' ? (dto.dateDetail ?? null) : null;

  let normalizedStart: string | undefined;
  if (dateAccuracy && dto.dateTimeOriginal) {
    normalizedStart =
      dateDetail === 'month'
        ? getMonthStart(dto.dateTimeOriginal)
        : getPeriodStart(getCaptureYear(dto.dateTimeOriginal), dateAccuracy);
  }

  return {
    ...dto,
    dateAccuracy,
    dateDetail,
    ...(normalizedStart && { dateTimeOriginal: normalizedStart }),
  };
};
