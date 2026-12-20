import { DateTime } from 'luxon';
import { get } from 'svelte/store';
import { dateFormats } from '$lib/constants';
import { formatDateRange, formatLuxon } from '$lib/frameleaf/date-format';
import { locale } from '$lib/stores/preferences.store';

export function parseUtcDate(date: string) {
  return DateTime.fromISO(date, { zone: 'UTC' }).toUTC();
}

const formatUtcDateSpan = (startIso: string, endIso: string, style: 'short' | 'long'): string => {
  const activeLocale = get(locale);
  const from = DateTime.fromISO(startIso).setZone('UTC');
  const to = DateTime.fromISO(endIso).setZone('UTC');

  if (style === 'short' && from.year === to.year && from.month === to.month) {
    return formatLuxon(to.setLocale(activeLocale), { month: 'long', year: 'numeric' });
  }

  const formatOptions = style === 'short' ? dateFormats.albumShort : dateFormats.album;
  return formatDateRange(from.toJSDate(), to.toJSDate(), formatOptions, activeLocale);
};

/**
 * Formats a UTC date-only span compactly (e.g. 'Oct – Nov 2026', or 'October 2026' within one month).
 */
export const getShortDateRange = (start: string, end: string): string => formatUtcDateSpan(start, end, 'short');

/**
 * Formats a localized full UTC date-only span for album headers and cards.
 */
export const getAlbumDateRange = (start: string, end: string): string => formatUtcDateSpan(start, end, 'long');
