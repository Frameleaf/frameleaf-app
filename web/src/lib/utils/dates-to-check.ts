import { getTimeBucket, getTimelineDatesToCheck, TimelineDatesToCheck } from '@frameleaf/sdk';
import type { MessageFormatter } from 'svelte-i18n';

type DatesToCheckQuery = Omit<Parameters<typeof getTimelineDatesToCheck>[0], 'pageSize'>;

const ATTEMPTS = 2;

/**
 * FL-1452: the ids of every photo whose date cannot be right, for these filters, read a page at a time
 * (`datesToCheck=only`). For "Fix dates" where no "Dates to check" group is drawn: a mixed album, or a
 * timeline in another order than the capture date. Each page is read with its bounds, so a page that
 * changed since the summary answers 409 and the whole read starts again from a fresh summary.
 */
export const readDatesToCheckIds = async (query: DatesToCheckQuery): Promise<string[]> => {
  for (let attempt = 1; ; attempt++) {
    try {
      const { pages = [] } = await getTimelineDatesToCheck({ ...query, pageSize: 500 });
      const ids: string[] = [];
      // One page at a time: a large import has many pages, and only their ids are wanted.
      for (const page of pages) {
        const bucket = await getTimeBucket({
          ...query,
          timeBucket: page.timeBucket,
          datesToCheck: TimelineDatesToCheck.Only,
          take: page.count,
          after: page.after ?? undefined,
          firstAssetId: page.firstAssetId,
          lastAssetId: page.lastAssetId,
        });
        ids.push(...bucket.id);
      }
      return ids;
    } catch (error) {
      if (attempt >= ATTEMPTS || (error as { status?: number } | null)?.status !== 409) {
        throw error;
      }
    }
  }
};

/**
 * The months a camera clock resets to, from `RESET_DAYS` in `server/src/utils/date-sanity.ts`. Every other
 * photo whose date cannot be right is there because its date has not happened yet.
 */
const RESET_MONTHS = new Set(['1970-01', '1980-01', '2000-01']);

/** How many of the "Dates to check" photos are dated in the future, from the summary's pages. */
export const futureDatesToCheck = (pages: ReadonlyArray<{ timeBucket: string; count: number }>): number => {
  let total = 0;
  for (const page of pages) {
    if (!RESET_MONTHS.has(page.timeBucket.slice(0, 7))) {
      total += page.count;
    }
  }
  return total;
};

/**
 * Why the "Dates to check" group waits apart, for its header: the reason the Date & Time Doctor's card gives
 * for each kind of photo in it. A date a camera clock resets to is "The camera's clock was wrong"; a date in
 * the future is the Doctor's future-date reason; a group holding both names both.
 */
export const datesToCheckReason = (
  summary: { count: number; future: number } | undefined,
  $t: MessageFormatter,
  locale?: string,
): string => {
  const reset = $t('frameleaf_library_dates_to_check_reason');
  const future = summary?.future ?? 0;
  if (future <= 0) {
    return reset;
  }
  const inFuture = $t('frameleaf_date_doctor_cause_future', { values: { count: future } });
  return future >= summary!.count
    ? inFuture
    : new Intl.ListFormat(locale, { type: 'conjunction' }).format([reset, inFuture]);
};
