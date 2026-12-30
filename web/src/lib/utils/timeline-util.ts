import { AssetTypeEnum, TimeBucketDateType, type AssetResponseDto } from '@frameleaf/sdk';
import { DateTime } from 'luxon';
import { get } from 'svelte/store';
import { approximateGroupDay, dateAccuracyOf } from '$lib/frameleaf/approximate-date';
import { formatLuxon } from '$lib/frameleaf/date-format';
import { getExifRating } from '$lib/frameleaf/rating';
import type { AssetDescriptor, TimelineAsset, ViewportTopMonth } from '$lib/managers/timeline-manager/types';
import { locale } from '$lib/stores/preferences.store';
import { getAssetRatio } from '$lib/utils/asset-utils';

export type TimelineYearMonth = {
  year: number;
  month: number;
};

export type TimelineDate = TimelineYearMonth & {
  day: number;
};

export type TimelineDateTime = TimelineDate & {
  hour: number;
  minute: number;
  second: number;
  millisecond: number;
};

export type ScrubberListener = (scrubberData: {
  scrubberMonth: ViewportTopMonth;
  overallScrollPercent: number;
  scrubberMonthScrollPercent: number;
}) => void | Promise<void>;

const MS_PER_HOUR = 3_600_000;

export const fromISODateTime = (isoDateTime: string, timeZone: string): DateTime<true> =>
  DateTime.fromISO(isoDateTime, { zone: timeZone, locale: get(locale) }) as DateTime<true>;

export const fromISODateTimeUTC = (isoDateTimeUtc: string): DateTime<true> => fromISODateTime(isoDateTimeUtc, 'UTC');

export const fromISODateTimeUTCToObject = (isoDateTimeUtc: string): TimelineDateTime =>
  fromISODateTimeUTC(isoDateTimeUtc).toObject();

export const getTimes = (isoDateTimeUtc: string, localUtcOffsetHours: number) => {
  const utc = fromISODateTimeUTC(isoDateTimeUtc);
  const fileCreatedAt = utc.toObject();

  // Shift finite UTC offsets by elapsed milliseconds; non-finite offsets delegate to Luxon to preserve error handling.
  const shifted = Number.isFinite(localUtcOffsetHours)
    ? DateTime.fromMillis(utc.toMillis() + localUtcOffsetHours * MS_PER_HOUR, { zone: 'UTC' })
    : utc.plus({ hours: localUtcOffsetHours });

  return {
    fileCreatedAt,
    localDateTime: (shifted as DateTime<true>).toObject(),
  };
};

export const fromTimelinePlainDateTime = (timelineDateTime: TimelineDateTime): DateTime<true> =>
  DateTime.fromObject(timelineDateTime, { zone: 'local', locale: get(locale) }) as DateTime<true>;

export const fromTimelinePlainDate = ({ year, month, day }: TimelineDate): DateTime<true> =>
  DateTime.fromObject({ year, month, day }, { zone: 'local', locale: get(locale) }) as DateTime<true>;

export const fromTimelinePlainYearMonth = ({ year, month }: TimelineYearMonth): DateTime<true> =>
  DateTime.fromObject({ year, month }, { zone: 'local', locale: get(locale) }) as DateTime<true>;

export const toISOYearMonthUTC = ({ year, month }: TimelineYearMonth): string =>
  `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-01T00:00:00.000Z`;

export function formatTimelineMonthTitle(date: DateTime): string {
  if (!date.isValid) {
    return date.toString();
  }
  return formatLuxon(date as DateTime<true>, { month: 'short', year: 'numeric' }, get(locale));
}

/** Full month heading ("October 2026") for timeline loading placeholders. */
export function formatTimelineMonthHeading(date: DateTime): string {
  if (!date.isValid) {
    return date.toString();
  }
  return formatLuxon(date as DateTime<true>, { month: 'long', year: 'numeric' }, get(locale));
}

export const getDateLocaleString = (date: DateTime, activeLocale?: string): string =>
  formatLuxon(date, DateTime.DATE_MED_WITH_WEEKDAY, activeLocale);

export function formatGroupTitle(rawDate: DateTime): string {
  if (!rawDate.isValid) {
    return rawDate.toString();
  }

  const date = rawDate as DateTime<true>;
  const activeLocale = get(locale);
  const today = DateTime.now().startOf('day');

  if (today.hasSame(date, 'day')) {
    return date.toRelativeCalendar({ locale: activeLocale });
  }
  if (today.minus({ days: 1 }).hasSame(date, 'day')) {
    return date.toRelativeCalendar({ locale: activeLocale, unit: 'days' });
  }
  if (date >= today.minus({ days: 6 }) && date < today) {
    return formatLuxon(date, { weekday: 'long' }, activeLocale);
  }
  if (today.hasSame(date, 'year')) {
    return formatLuxon(date, { weekday: 'short', month: 'short', day: 'numeric' }, activeLocale);
  }
  return getDateLocaleString(date, activeLocale);
}

export const isTimelineAsset = (
  candidate: AssetDescriptor | AssetResponseDto | TimelineAsset,
): candidate is TimelineAsset => (candidate as TimelineAsset).ratio !== undefined;

export const isAssetResponseDto = (
  candidate: AssetDescriptor | AssetResponseDto | TimelineAsset,
): candidate is AssetResponseDto => (candidate as AssetResponseDto).type !== undefined;

export const isTimelineAssets = (assets: AssetResponseDto[] | TimelineAsset[]): assets is TimelineAsset[] =>
  assets.length === 0 || 'ratio' in assets[0];

export const toTimelineAsset = (input: AssetResponseDto | TimelineAsset): TimelineAsset => {
  if (isTimelineAsset(input)) {
    return input;
  }

  const exif = input.exifInfo;
  return {
    id: input.id,
    ownerId: input.ownerId,
    tags: input.tags?.map((tag) => tag.id),
    ratio: getAssetRatio(input) ?? 1,
    thumbhash: input.thumbhash,
    localDateTime: fromISODateTimeUTCToObject(input.localDateTime),
    dateAccuracy: dateAccuracyOf(input.dateAccuracy),
    createdAt: fromISODateTimeUTCToObject(input.createdAt),
    fileCreatedAt: fromISODateTimeUTCToObject(input.fileCreatedAt),
    isFavorite: input.isFavorite,
    visibility: input.visibility,
    ...(input.hiddenByRules && { hiddenByRules: true }),
    isTrashed: input.isTrashed,
    isVideo: input.type === AssetTypeEnum.Video,
    isImage: input.type === AssetTypeEnum.Image,
    ...(input.stack !== undefined && { stack: input.stack }),
    duration: input.duration || null,
    projectionType: exif?.projectionType || null,
    livePhotoVideoId: input.livePhotoVideoId || null,
    city: exif?.city || null,
    country: exif?.country || null,
    people: input.people?.map((person) => person.name) ?? [],
    latitude: exif?.latitude || null,
    longitude: exif?.longitude || null,
    rating: getExifRating(exif),
    isOffline: input.isOffline,
    originalFileName: input.originalFileName ?? null,
  };
};

export const plainDateTimeCompare = (ascending: boolean, a: TimelineDateTime, b: TimelineDateTime): number => {
  const left = ascending ? a : b;
  const right = ascending ? b : a;
  return (
    left.year - right.year ||
    left.month - right.month ||
    left.day - right.day ||
    left.hour - right.hour ||
    left.minute - right.minute ||
    left.second - right.second ||
    left.millisecond - right.millisecond
  );
};

export function setDifference<T>(setA: Set<T>, setB: Set<T>): Set<T> {
  const diff = new Set<T>();
  for (const item of setA) {
    if (!setB.has(item)) {
      diff.add(item);
    }
  }
  return diff;
}

export const getOrderingDate = (
  asset: TimelineAsset,
  dateType: TimeBucketDateType = TimeBucketDateType.Taken,
  timeZone?: string,
): TimelineDateTime => {
  if (dateType !== TimeBucketDateType.Added) {
    return asset.localDateTime;
  }
  if (!timeZone || timeZone === 'UTC') {
    return asset.createdAt;
  }
  const shifted = DateTime.fromObject(asset.createdAt, { zone: 'UTC' }).setZone(timeZone);
  return shifted.isValid ? shifted.toObject() : asset.createdAt;
};

/** FL-936: places approximate-dated photos in their period group unless viewing by upload date. */
export const getTimelineGroupDay = (
  asset: TimelineAsset,
  dateType: TimeBucketDateType = TimeBucketDateType.Taken,
  timeZone?: string,
): number =>
  asset.dateAccuracy && dateType !== TimeBucketDateType.Added
    ? approximateGroupDay(asset.dateAccuracy)
    : getOrderingDate(asset, dateType, timeZone).day;
