/**
 * The quick filters row above the library toolbar: its buttons and its date chart.
 */
import { AssetTypeEnum, getTimeBuckets, TimelineDatesToCheck, type SearchFilter } from '@frameleaf/sdk';
import {
  mdiAccountMultipleOutline,
  mdiCellphone,
  mdiCreation,
  mdiHeartOutline,
  mdiImageAlbum,
  mdiPanoramaVariantOutline,
  mdiPlayCircleOutline,
  mdiStarOutline,
} from '@mdi/js';
import type { Translations } from 'svelte-i18n';
import { formatDate } from '$lib/frameleaf/date-format';
import { authManager } from '$lib/managers/auth-manager.svelte';
import type { TimelineManagerOptions } from '$lib/managers/timeline-manager/types';

export type QuickFilter = {
  /** Stored in the account's `libraryView.quickFilterButtons`. */
  id: string;
  label: Translations;
  icon: string;
  /** The one condition the button sets or clears; "Ask…" has none. */
  condition?: SearchFilter;
};

/** The most button ids the server keeps (`libraryView.quickFilterButtons`). */
export const QUICK_FILTER_LIMIT = 50;

/** Every button on offer, in the order the row draws them. */
export const QUICK_FILTERS: readonly QuickFilter[] = [
  {
    id: 'favorites',
    label: 'frameleaf_quick_filters_favorites',
    icon: mdiHeartOutline,
    condition: { isFavorite: { eq: true } },
  },
  {
    id: 'topRated',
    label: 'frameleaf_quick_filters_top_rated',
    icon: mdiStarOutline,
    condition: { rating: { gte: 4 } },
  },
  {
    id: 'videos',
    label: 'frameleaf_quick_filters_videos',
    icon: mdiPlayCircleOutline,
    condition: { type: { eq: AssetTypeEnum.Video } },
  },
  {
    id: 'people',
    label: 'frameleaf_search_has_people',
    icon: mdiAccountMultipleOutline,
    condition: { hasPeople: { eq: true } },
  },
  {
    id: 'screenshots',
    label: 'frameleaf_tidy_kind_screenshots',
    icon: mdiCellphone,
    condition: { isScreenshot: { eq: true } },
  },
  {
    id: 'panoramas',
    label: 'frameleaf_media_kind_panorama',
    icon: mdiPanoramaVariantOutline,
    condition: { isPanorama: { eq: true } },
  },
  { id: 'noAlbum', label: 'not_in_any_album', icon: mdiImageAlbum, condition: { hasAlbums: { eq: false } } },
  { id: 'ask', label: 'frameleaf_quick_filters_ask', icon: mdiCreation },
];

export type ChartMonth = { year: number; month: number; assetCount: number; toCheck?: boolean };
export type ChartBar = { key: string; label: string; from: string; to: string; count: number; heightPercent: number };
export type DateChart = {
  /** The year whose months are drawn; null while the bars are years. */
  year: number | null;
  /** Whether there are other years to go back to. */
  canGoBack: boolean;
  bars: ChartBar[];
};

const isDated = (month: ChartMonth) =>
  !month.toCheck && month.year > 0 && month.month >= 1 && month.month <= 12 && month.assetCount > 0;

const withHeights = (bars: Omit<ChartBar, 'heightPercent'>[]): ChartBar[] => {
  const max = Math.max(1, ...bars.map((bar) => bar.count));
  return bars.map((bar) => ({ ...bar, heightPercent: Math.max(14, Math.round((bar.count / max) * 100)) }));
};

/** The whole calendar year, as a capture-date condition. */
export const yearRange = (year: number) => {
  const text = String(year).padStart(4, '0');
  return { gte: `${text}-01-01`, lte: `${text}-12-31` };
};

/**
 * One bar a year over the whole library; a date chosen inside one year draws that year's months. A
 * library of a single year starts on its months.
 */
export const buildDateChart = (
  months: readonly ChartMonth[],
  takenAt: SearchFilter['takenAt'],
  locale = 'en',
): DateChart => {
  const dated = months.filter((month) => isDated(month)).sort((a, b) => a.year - b.year || a.month - b.month);
  const years = new Map<number, number>();
  for (const { year, assetCount } of dated) {
    years.set(year, (years.get(year) ?? 0) + assetCount);
  }
  const from = takenAt?.gte?.slice(0, 4);
  const chosen = from && from === takenAt?.lte?.slice(0, 4) ? Number(from) : undefined;
  const only = years.size === 1 ? [...years.keys()][0] : undefined;
  const year = chosen !== undefined && (years.has(chosen) || dated.length === 0) ? chosen : (only ?? null);
  const canGoBack = years.size > 1;

  if (year === null) {
    const bars = [...years].map(([key, count]) => {
      const { gte, lte } = yearRange(key);
      return { key: String(key), label: String(key), from: gte, to: lte, count };
    });
    return { year, canGoBack, bars: withHeights(bars) };
  }

  const bars = dated
    .filter((month) => month.year === year)
    .map(({ month, assetCount }) => {
      const key = `${yearRange(year).gte.slice(0, 4)}-${String(month).padStart(2, '0')}`;
      const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
      return {
        key,
        label: formatDate(
          new Date(`${key}-15T00:00:00Z`),
          { month: 'short', year: 'numeric', timeZone: 'UTC' },
          locale,
        ),
        from: `${key}-01`,
        to: `${key}-${lastDay}`,
        count: assetCount,
      };
    });
  return { year, canGoBack, bars: withHeights(bars) };
};

/** The months a timeline request holds, for a chart the timeline's own months cannot draw. */
export const loadChartMonths = async (query: TimelineManagerOptions): Promise<ChartMonth[]> => {
  const options = { ...query };
  delete options.timelineAlbumId;
  delete options.deferInit;
  delete options.assetFilter;
  delete options.orderedBy;
  const buckets = await getTimeBuckets({
    ...authManager.params,
    ...options,
    datesToCheck: TimelineDatesToCheck.Exclude,
  });
  return buckets.map(({ timeBucket, count }) => {
    const date = new Date(timeBucket);
    return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, assetCount: count };
  });
};
