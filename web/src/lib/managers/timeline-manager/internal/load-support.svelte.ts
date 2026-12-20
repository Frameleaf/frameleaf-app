import {
  getTimeBucket,
  getTimelineOrdered,
  TimelineDatesToCheck,
  type TimeBucketAssetResponseDto,
} from '@frameleaf/sdk';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { toISOYearMonthUTC } from '$lib/utils/timeline-util';
import { TimelineManager } from '../timeline-manager.svelte';
import type { TimelineMonth } from '../timeline-month.svelte';
import type { TimelineManagerOptions } from '../types';

/** Tries a load makes while live changes keep landing on it, before it gives way. */
const STALE_LOAD_ATTEMPTS = 3;

/**
 * A load a newer timeline (or a live change) overtook. Thrown, not returned, so the month's loader
 * ends cancelled and loads again later, instead of counting an empty month as loaded.
 */
const superseded = () => new DOMException('Timeline month load superseded', 'AbortError');

export async function loadFromTimeBuckets(
  timelineManager: TimelineManager,
  timelineMonth: TimelineMonth,
  bucketOptions: TimelineManagerOptions,
  signal: AbortSignal,
  { reconcile = false } = {},
): Promise<{ changed: boolean }> {
  const page = timelineMonth.calendarPage;
  const pinnedPage = !!page && (page.firstAssetId !== undefined || page.lastAssetId !== undefined);
  // FL-1410/FL-1452: a page of the dates to check reads the month its photos claim, and only them
  const toCheck = timelineMonth.toCheck && page;
  const timeBucket = toCheck ? toCheck.timeBucket : toISOYearMonthUTC(timelineMonth.yearMonth);
  const options = toCheck ? { ...bucketOptions, datesToCheck: TimelineDatesToCheck.Only } : bucketOptions;
  for (let attempt = 1; ; attempt++) {
    const projection = timelineManager.projectionGeneration;
    const summary = timelineManager.summaryGeneration;
    const mutationSequence = timelineManager.assetMutationSequence;
    const bucketResponse = await getTimeBucket(
      {
        ...authManager.params,
        ...options,
        timeBucket,
        ...(page && {
          take: page.count,
          after: page.after ?? undefined,
          firstAssetId: page.firstAssetId,
          lastAssetId: page.lastAssetId,
          membershipAlbumId: options.timelineAlbumId,
        }),
      },
      { signal },
    ).catch(async (error: unknown) => {
      if (page && (error as { status?: number } | null)?.status === 409) {
        // A page that a refresh has already replaced is only out of date, not a failed load.
        if (timelineManager.months.includes(timelineMonth) && timelineMonth.calendarPage === page) {
          await timelineManager.refresh();
        }
        throw superseded();
      }
      throw error;
    });
    const albumAssets =
      !page && options.timelineAlbumId && bucketResponse
        ? await getTimeBucket(
            {
              ...authManager.params,
              albumId: options.timelineAlbumId,
              timeBucket,
            },
            { signal },
          )
        : undefined;
    if (signal.aborted || !timelineManager.months.includes(timelineMonth) || timelineMonth.calendarPage !== page) {
      throw superseded();
    }
    const mutatedInResponse =
      !!bucketResponse && bucketResponse.id.some((id) => timelineManager.wasAssetMutatedSince(id, mutationSequence));
    const stale =
      reconcile || pinnedPage
        ? summary !== timelineManager.summaryGeneration || mutatedInResponse
        : projection !== timelineManager.projectionGeneration;
    if (stale) {
      // A live change landed while this was in flight: ask again rather than keep a stale read.
      if (attempt < STALE_LOAD_ATTEMPTS) {
        continue;
      }
      throw superseded();
    }
    if (!bucketResponse || (!page && options.timelineAlbumId && !albumAssets)) {
      return { changed: false };
    }
    const nextAlbumAssetIds = new Set<string>();
    for (const id of albumAssets?.id ?? []) {
      nextAlbumAssetIds.add(id);
    }
    for (const [index, id] of bucketResponse.id.entries()) {
      if (bucketResponse.inAlbum?.[index] === true) {
        nextAlbumAssetIds.add(id);
      }
    }
    timelineManager.syncMonthAlbumAssets(timelineMonth, nextAlbumAssetIds);
    if (reconcile) {
      if (toCheck) {
        return timelineMonth.reconcileOrderedAssets(bucketResponse);
      }
      const result = timelineMonth.reconcileAssets(bucketResponse);
      warnUnprocessedAssets(timelineMonth, result.unprocessedAssets);
      return { changed: result.changed };
    }
    // A month that is not loaded may still hold assets a live event put there (even during this
    // request): read what it holds now and add only what it does not hold yet.
    if (toCheck) {
      // Kept in the order the server sent: their dates are the thing in doubt, so nothing is grouped by them.
      timelineMonth.addOrderedAssets(bucketResponse);
      return { changed: true };
    }
    const held = new Set(timelineMonth.getAssets().map(({ id }) => id));
    addBucketAssets(timelineMonth, bucketResponse, held);
    return { changed: true };
  }
}

const warnUnprocessedAssets = (
  timelineMonth: TimelineMonth,
  unprocessedAssets: { id: string; localDateTime: unknown }[],
) => {
  if (unprocessedAssets.length > 0) {
    console.error(
      `Warning: getTimeBucket API returning assets not in requested month: ${timelineMonth.yearMonth.month}, ${JSON.stringify(
        unprocessedAssets.map((unprocessed) => ({
          id: unprocessed.id,
          localDateTime: unprocessed.localDateTime,
        })),
      )}`,
    );
  }
};

const addBucketAssets = (
  timelineMonth: TimelineMonth,
  bucketResponse: TimeBucketAssetResponseDto,
  held: ReadonlySet<string>,
) => {
  // Assets already held mean the response is merged in, so it is sorted rather than taken as sorted.
  const unprocessedAssets = timelineMonth.addAssets(bucketResponse, held.size === 0, held);
  warnUnprocessedAssets(timelineMonth, unprocessedAssets);
};

/** FL-30 (S-15): assets per page of a flat order. */
export const ORDERED_PAGE_SIZE = 500;

/**
 * The key of page `page` of a flat order. Pages are held as synthetic months whose keys sort in page
 * order the way the manager orders months (newest first), far past any real capture date.
 */
export const orderedPageYearMonth = (page: number) => ({ year: 9999 - Math.floor(page / 12), month: 12 - (page % 12) });

// Synthetic month arrays are replaced on refresh, filter/sort changes and session changes.
// Keep boundaries after a page unloads, but never share them with a new timeline generation.
const orderedPageCursors = new WeakMap<TimelineMonth[], Map<number, { start?: string; end?: string }>>();

export function clearOrderedPageCursors(months: TimelineMonth[]) {
  orderedPageCursors.delete(months);
}

/** Load one page of a flat order into its synthetic month, in the server's order. */
export async function loadOrderedPage(
  timelineMonth: TimelineMonth,
  months: TimelineMonth[],
  options: TimelineManagerOptions,
  signal: AbortSignal,
  { reconcile = false } = {},
): Promise<{ changed: boolean }> {
  if ((!reconcile && timelineMonth.getFirstAsset()) || !options.orderedBy) {
    return { changed: false };
  }
  const manager = timelineMonth.timelineManager;
  const page = months.indexOf(timelineMonth);
  if (page === -1) {
    return { changed: false };
  }
  for (let attempt = 1; ; attempt++) {
    const projection = manager.projectionGeneration;
    const summary = manager.summaryGeneration;
    const mutationSequence = manager.assetMutationSequence;
    // Read per attempt: a live change may have cleared the boundaries the last attempt used.
    let cursors = orderedPageCursors.get(months);
    if (!cursors) {
      cursors = new Map();
      orderedPageCursors.set(months, cursors);
    }
    const after = cursors.get(page - 1)?.end;
    const before = after ? undefined : cursors.get(page + 1)?.start;
    const response = await getTimelineOrdered(
      {
        ...authManager.params,
        ...options,
        sort: options.orderedBy,
        ...(after ? { after } : before ? { before } : { skip: page * ORDERED_PAGE_SIZE }),
        take: ORDERED_PAGE_SIZE,
      },
      { signal },
    );
    if (signal.aborted || manager.months !== months) {
      throw superseded();
    }
    const mutatedInResponse =
      !!response && response.id.some((id) => manager.wasAssetMutatedSince?.(id, mutationSequence));
    const stale = reconcile
      ? summary !== manager.summaryGeneration || mutatedInResponse
      : projection !== manager.projectionGeneration;
    if (stale) {
      if (attempt < STALE_LOAD_ATTEMPTS) {
        continue;
      }
      throw superseded();
    }
    if (!response) {
      return { changed: false };
    }
    // An update during this request may have invalidated its boundaries. Do not retain them.
    if (orderedPageCursors.get(months) === cursors) {
      cursors.set(page, { start: response.startCursor ?? undefined, end: response.endCursor ?? undefined });
    }
    if (reconcile) {
      return timelineMonth.reconcileOrderedAssets(response);
    }
    timelineMonth.addOrderedAssets(response);
    return { changed: true };
  }
}
