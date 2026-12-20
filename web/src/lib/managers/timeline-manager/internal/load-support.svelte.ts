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
): Promise<void> {
  const calendarPage = timelineMonth.calendarPage;
  const isDatesToCheckPage = timelineMonth.toCheck && Boolean(calendarPage);
  const timeBucket = isDatesToCheckPage ? calendarPage!.timeBucket : toISOYearMonthUTC(timelineMonth.yearMonth);
  const queryOptions = isDatesToCheckPage
    ? { ...bucketOptions, datesToCheck: TimelineDatesToCheck.Only }
    : bucketOptions;

  for (let attempt = 1; ; attempt++) {
    const startProjection = timelineManager.projectionGeneration;
    let bucketResponse: TimeBucketAssetResponseDto | undefined;

    try {
      bucketResponse = await getTimeBucket(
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
      );
    } catch (error: unknown) {
      if (calendarPage && isConflictError(error)) {
        if (timelineManager.months.includes(timelineMonth)) {
          await timelineManager.refresh();
        }
        throw createSupersededError();
      }
      throw error;
    }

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

    if (signal.aborted || !timelineManager.months.includes(timelineMonth)) {
      throw createSupersededError();
    }

    if (startProjection !== timelineManager.projectionGeneration) {
      if (attempt < MAX_STALE_ATTEMPTS) {
        continue;
      }
      throw createSupersededError();
    }

    if (!bucketResponse || (!calendarPage && queryOptions.timelineAlbumId && !albumMembershipResponse)) {
      return;
    }

    if (albumMembershipResponse) {
      for (const id of albumMembershipResponse.id) {
        timelineManager.albumAssets.add(id);
      }
    }

    if (bucketResponse.inAlbum) {
      for (let i = 0; i < bucketResponse.id.length; i++) {
        if (bucketResponse.inAlbum[i]) {
          timelineManager.albumAssets.add(bucketResponse.id[i]);
        }
      }
    }

    if (isDatesToCheckPage) {
      timelineMonth.addOrderedAssets(bucketResponse);
      return;
    }

    const existingIds = new Set(timelineMonth.getAssets().map((asset) => asset.id));
    ingestBucketResponse(timelineMonth, bucketResponse, existingIds);
    return;
  }
}

function ingestBucketResponse(
  timelineMonth: TimelineMonth,
  response: TimeBucketAssetResponseDto,
  existingIds: ReadonlySet<string>,
): void {
  const unexpected = timelineMonth.addAssets(response, existingIds.size === 0, existingIds);
  if (unexpected.length > 0) {
    const summary = unexpected.map(({ id, localDateTime }) => ({ id, localDateTime }));
    console.error(
      `Warning: getTimeBucket API returning assets not in requested month: ${timelineMonth.yearMonth.month}, ${JSON.stringify(summary)}`,
    );
  }
}

/** Loads a single page of a flat-ordered timeline into its synthetic month in server order. */
export async function loadOrderedPage(
  timelineMonth: TimelineMonth,
  months: TimelineMonth[],
  options: TimelineManagerOptions,
  signal: AbortSignal,
): Promise<void> {
  if (timelineMonth.getFirstAsset() || !options.orderedBy) {
    return;
  }

  const manager = timelineMonth.timelineManager;
  const pageIndex = months.indexOf(timelineMonth);
  if (pageIndex === -1) {
    return;
  }

  for (let attempt = 1; ; attempt++) {
    const startProjection = manager.projectionGeneration;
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

    if (startProjection !== manager.projectionGeneration) {
      if (attempt < MAX_STALE_ATTEMPTS) {
        continue;
      }
      throw createSupersededError();
    }

    if (!response) {
      return;
    }

    if (pageCursorCache.get(months) === cursors) {
      cursors.set(pageIndex, {
        start: response.startCursor ?? undefined,
        end: response.endCursor ?? undefined,
      });
    }

    timelineMonth.addOrderedAssets(response);
    return;
  }
}
