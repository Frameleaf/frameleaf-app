import {
  getTimeBucket,
  getTimelineOrdered,
  TimelineDatesToCheck,
  type TimeBucketAssetResponseDto,
} from '@frameleaf/sdk';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { toISOYearMonthUTC } from '$lib/utils/timeline-util';
import type { TimelineManager } from '../timeline-manager.svelte';
import type { TimelineMonth } from '../timeline-month.svelte';
import type { TimelineManagerOptions } from '../types';

/** Retry cap when concurrent live updates invalidate an in-flight month read. */
const MAX_STALE_ATTEMPTS = 3;

/** Page size used by flat ordered timelines and paginated calendar buckets. */
export const ORDERED_PAGE_SIZE = 500;

/**
 * Synthetic year/month key for flat-ordered pages, positioned above real capture dates
 * so newest-first sorting keeps pages in ascending index order.
 */
export const orderedPageYearMonth = (page: number) => ({
  year: 9999 - Math.floor(page / 12),
  month: 12 - (page % 12),
});

type PageCursorBounds = { start?: string; end?: string };

// Tied to the active months array reference so refreshes and option changes drop stale cursors automatically.
const pageCursorCache = new WeakMap<TimelineMonth[], Map<number, PageCursorBounds>>();

export function clearOrderedPageCursors(months: TimelineMonth[]): void {
  pageCursorCache.delete(months);
}

const createSupersededError = () => new DOMException('Timeline month load superseded', 'AbortError');

const isConflictError = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && (error as { status?: number }).status === 409;

export async function loadFromTimeBuckets(
  timelineManager: TimelineManager,
  timelineMonth: TimelineMonth,
  bucketOptions: TimelineManagerOptions,
  signal: AbortSignal,
  { reconcile = false } = {},
): Promise<{ changed: boolean }> {
  const calendarPage = timelineMonth.calendarPage;
  const pinnedPage = Boolean(
    calendarPage && (calendarPage.firstAssetId !== undefined || calendarPage.lastAssetId !== undefined),
  );
  const isDatesToCheckPage = timelineMonth.toCheck && Boolean(calendarPage);
  const timeBucket = isDatesToCheckPage ? calendarPage!.timeBucket : toISOYearMonthUTC(timelineMonth.yearMonth);
  const queryOptions = isDatesToCheckPage
    ? { ...bucketOptions, datesToCheck: TimelineDatesToCheck.Only }
    : bucketOptions;

  for (let attempt = 1; ; attempt++) {
    const startProjection = timelineManager.projectionGeneration;
    const startSummary = timelineManager.summaryGeneration;
    const startMutationSequence = timelineManager.assetMutationSequence;
    const bucketResponse = await getTimeBucket(
      {
        ...authManager.params,
        ...queryOptions,
        timeBucket,
        ...(calendarPage && {
          take: calendarPage.count,
          after: calendarPage.after ?? undefined,
          firstAssetId: calendarPage.firstAssetId,
          lastAssetId: calendarPage.lastAssetId,
          membershipAlbumId: queryOptions.timelineAlbumId,
        }),
      },
      { signal },
    ).catch(async (error: unknown) => {
      if (calendarPage && isConflictError(error)) {
        if (timelineManager.months.includes(timelineMonth) && timelineMonth.calendarPage === calendarPage) {
          await timelineManager.refresh();
        }
        throw createSupersededError();
      }
      throw error;
    });

    const albumMembershipResponse =
      !calendarPage && queryOptions.timelineAlbumId && bucketResponse
        ? await getTimeBucket(
            {
              ...authManager.params,
              albumId: queryOptions.timelineAlbumId,
              timeBucket,
            },
            { signal },
          )
        : undefined;

    if (
      signal.aborted ||
      !timelineManager.months.includes(timelineMonth) ||
      timelineMonth.calendarPage !== calendarPage
    ) {
      throw createSupersededError();
    }

    const mutatedInResponse = Boolean(
      bucketResponse && bucketResponse.id.some((id) => timelineManager.wasAssetMutatedSince(id, startMutationSequence)),
    );
    const stale =
      reconcile || pinnedPage
        ? startSummary !== timelineManager.summaryGeneration || mutatedInResponse
        : startProjection !== timelineManager.projectionGeneration;

    if (stale) {
      if (attempt < MAX_STALE_ATTEMPTS) {
        continue;
      }
      throw createSupersededError();
    }

    if (!bucketResponse || (!calendarPage && queryOptions.timelineAlbumId && !albumMembershipResponse)) {
      return { changed: false };
    }

    const nextAlbumAssetIds = new Set<string>(albumMembershipResponse?.id);
    if (bucketResponse.inAlbum) {
      for (const [index, id] of bucketResponse.id.entries()) {
        if (bucketResponse.inAlbum[index]) {
          nextAlbumAssetIds.add(id);
        }
      }
    }
    timelineManager.syncMonthAlbumAssets(timelineMonth, nextAlbumAssetIds);

    if (reconcile) {
      if (isDatesToCheckPage) {
        return timelineMonth.reconcileOrderedAssets(bucketResponse);
      }
      const result = timelineMonth.reconcileAssets(bucketResponse);
      warnUnexpectedAssets(timelineMonth, result.unprocessedAssets);
      return { changed: result.changed };
    }

    if (isDatesToCheckPage) {
      timelineMonth.addOrderedAssets(bucketResponse);
      return { changed: true };
    }

    const existingIds = new Set(timelineMonth.getAssets().map((asset) => asset.id));
    ingestBucketResponse(timelineMonth, bucketResponse, existingIds);
    return { changed: true };
  }
}

function warnUnexpectedAssets(
  timelineMonth: TimelineMonth,
  unexpected: { id: string; localDateTime: unknown }[],
): void {
  if (unexpected.length > 0) {
    const summary = unexpected.map(({ id, localDateTime }) => ({ id, localDateTime }));
    console.error(
      `Warning: getTimeBucket API returning assets not in requested month: ${timelineMonth.yearMonth.month}, ${JSON.stringify(summary)}`,
    );
  }
}

function ingestBucketResponse(
  timelineMonth: TimelineMonth,
  response: TimeBucketAssetResponseDto,
  existingIds: ReadonlySet<string>,
): void {
  const unexpected = timelineMonth.addAssets(response, existingIds.size === 0, existingIds);
  warnUnexpectedAssets(timelineMonth, unexpected);
}

/** Loads a single page of a flat-ordered timeline into its synthetic month in server order. */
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
  const pageIndex = months.indexOf(timelineMonth);
  if (pageIndex === -1) {
    return { changed: false };
  }

  for (let attempt = 1; ; attempt++) {
    const startProjection = manager.projectionGeneration;
    const startSummary = manager.summaryGeneration;
    const startMutationSequence = manager.assetMutationSequence;
    let cursors = pageCursorCache.get(months);
    if (!cursors) {
      cursors = new Map();
      pageCursorCache.set(months, cursors);
    }

    const after = cursors.get(pageIndex - 1)?.end;
    const before = after ? undefined : cursors.get(pageIndex + 1)?.start;
    const seekParams = after ? { after } : before ? { before } : { skip: pageIndex * ORDERED_PAGE_SIZE };

    const response = await getTimelineOrdered(
      {
        ...authManager.params,
        ...options,
        sort: options.orderedBy,
        ...seekParams,
        take: ORDERED_PAGE_SIZE,
      },
      { signal },
    );

    if (signal.aborted || manager.months !== months) {
      throw createSupersededError();
    }

    const mutatedInResponse = Boolean(
      response && response.id.some((id) => manager.wasAssetMutatedSince?.(id, startMutationSequence)),
    );
    const stale = reconcile
      ? startSummary !== manager.summaryGeneration || mutatedInResponse
      : startProjection !== manager.projectionGeneration;

    if (stale) {
      if (attempt < MAX_STALE_ATTEMPTS) {
        continue;
      }
      throw createSupersededError();
    }

    if (!response) {
      return { changed: false };
    }

    if (pageCursorCache.get(months) === cursors) {
      cursors.set(pageIndex, {
        start: response.startCursor ?? undefined,
        end: response.endCursor ?? undefined,
      });
    }

    if (reconcile) {
      return timelineMonth.reconcileOrderedAssets(response);
    }

    timelineMonth.addOrderedAssets(response);
    return { changed: true };
  }
}
