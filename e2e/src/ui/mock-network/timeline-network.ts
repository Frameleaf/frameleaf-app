import { AssetVisibility, type AssetResponseDto, type TimeBucketsResponseDto } from '@frameleaf/sdk';
import { type BrowserContext, type Page, type Request, type Route } from '@playwright/test';
import { basename, dirname } from 'node:path';
import {
  getAlbum,
  getAsset,
  getTimeBucket,
  getTimeBuckets,
  getTimelineHighlights,
  randomImageFromString,
  randomPreview,
  randomThumbnail,
  type Changes,
  type TimelineData,
} from 'src/ui/generators/timeline';
import { toColumnarFormat } from 'src/ui/generators/timeline/rest-response.js';
import { sleep } from 'src/ui/specs/timeline/utils.js';
import { MINIMAL_MP4_BUFFER } from './face-editor-network';

export class TimelineTestContext {
  slowBucket = false;
  adminId = '';
}

const THUMBNAIL_PATTERN =
  /\/api\/assets\/(?<assetId>[^/]+)\/thumbnail\?size=(?<size>preview|thumbnail|fullsize)(?:&|$)/;
const ALBUM_DETAIL_PATTERN = /^\/api\/albums\/(?<albumId>[0-9a-f-]{36})$/;
const ASSET_ALBUMS_PATTERN = /\/api\/albums\?assetId=(?<assetId>[^&]+)/;
const MS_PER_HOUR = 3_600_000;

const parseTimelineFilters = (params: URLSearchParams) => {
  const albumId = params.get('albumId') || undefined;
  const isTrashed = params.get('isTrashed') === 'true';
  const visibilityParam = params.get('visibility');
  const isArchived = visibilityParam ? visibilityParam === 'archive' : undefined;
  const favoriteParam = params.get('isFavorite');
  const isFavorite = favoriteParam ? favoriteParam === 'true' : undefined;
  return { albumId, isTrashed, isArchived, isFavorite };
};

const respondJson = (route: Route, json: unknown, status = 200) =>
  route.fulfill({ status, contentType: 'application/json', json });

const cloneTimelineData = (source: TimelineData): TimelineData => ({
  ...source,
  buckets: new Map(source.buckets),
  album: { ...source.album, assetIds: [...source.album.assetIds] },
});

const paginateBucketSummary = (
  data: TimelineData,
  timeBucket: string,
  filters: ReturnType<typeof parseTimelineFilters>,
  changes: Changes,
  pageSize: number,
  locator: string | null,
): TimeBucketsResponseDto[] => {
  const bucket = getTimeBucket(
    data,
    timeBucket,
    filters.isTrashed,
    filters.isArchived,
    filters.isFavorite,
    filters.albumId,
    changes,
  );
  const { id } = bucket;
  const localDays = bucket.fileCreatedAt.map((iso, idx) =>
    new Date(Date.parse(iso) + bucket.localOffsetHours[idx] * MS_PER_HOUR).getUTCDate(),
  );
  const dayTallies = new Map<number, number>();
  for (const day of localDays) {
    dayTallies.set(day, (dayTallies.get(day) ?? 0) + 1);
  }

  const slices: TimeBucketsResponseDto[] = [];
  for (let offset = 0; offset < id.length; offset += pageSize) {
    const pageIds = id.slice(offset, offset + pageSize);
    if (locator && !pageIds.includes(locator)) {
      continue;
    }
    const uniqueDays = [...new Set(localDays.slice(offset, offset + pageSize))];
    slices.push({
      timeBucket,
      count: pageIds.length,
      page: offset / pageSize,
      after: offset ? id[offset - 1] : null,
      firstAssetId: pageIds[0],
      lastAssetId: pageIds.at(-1),
      days: uniqueDays.map((day) => ({ day, count: dayTallies.get(day)! })),
    });
  }
  return slices;
};

export const setupTimelineMockApiRoutes = async (
  context: BrowserContext,
  sourceData: TimelineData,
  changes: Changes,
  testContext: TimelineTestContext,
) => {
  const workingData = cloneTimelineData(sourceData);
  const purgedIds = new Set<string>();

  const purge = (ids: string[]) => {
    const toRemove = new Set(ids);
    for (const id of ids) {
      purgedIds.add(id);
    }
    changes.assetDeletions = changes.assetDeletions.filter((id) => !toRemove.has(id));
    changes.albumAdditions = changes.albumAdditions.filter((id) => !toRemove.has(id));
    workingData.album.assetIds = workingData.album.assetIds.filter((id) => !toRemove.has(id));

    for (const [bucketKey, items] of workingData.buckets) {
      const kept = items.filter((item) => !toRemove.has(item.id));
      if (kept.length > 0) {
        workingData.buckets.set(bucketKey, kept);
      } else {
        workingData.buckets.delete(bucketKey);
      }
    }
  };

  const resolveAlbum = (albumId: string | undefined) => {
    const album = getAlbum(workingData, testContext.adminId, albumId, changes);
    if (album?.albumThumbnailAssetId && purgedIds.has(album.albumThumbnailAssetId)) {
      album.albumThumbnailAssetId = null;
    }
    return album;
  };

  const collectOrderedAssets = (params: URLSearchParams) => {
    const expectedVisibility = params.get('visibility') ?? AssetVisibility.Timeline;
    const isTrashed = params.get('isTrashed') === 'true';
    const isArchived = params.get('visibility') === 'archive';
    const isFavorite = params.has('isFavorite') ? params.get('isFavorite') === 'true' : undefined;
    const albumId = params.get('albumId') || undefined;

    const merged = workingData.buckets
      .entries()
      .flatMap(([bucketKey, items]) => {
        const filtered = getTimeBucket(workingData, bucketKey, isTrashed, isArchived, isFavorite, albumId, changes);
        const lookup = new Map(items.map((item) => [item.id, item]));
        return filtered.id.map((id, idx) => ({
          ...lookup.get(id)!,
          isFavorite: filtered.isFavorite[idx],
          isTrashed: filtered.isTrashed[idx],
          visibility: filtered.visibility[idx],
        }));
      })
      .filter((item) => item.visibility === expectedVisibility)
      .toArray();

    return params.get('sort') === 'filename'
      ? merged.toSorted((left, right) => left.id.localeCompare(right.id))
      : merged;
  };

  await context.route('**/api/timeline**', async (route, req) => {
    const parsedUrl = new URL(req.url());
    const params = parsedUrl.searchParams;
    const pathname = parsedUrl.pathname;

    if (pathname === '/api/timeline/buckets') {
      const filters = parseTimelineFilters(params);
      const pageSize = Number(params.get('pageSize'));
      const sort = params.get('sort');
      const locateAssetId = params.get('locateAssetId');

      if (sort && locateAssetId && pageSize) {
        const flatAssets = collectOrderedAssets(params);
        const matchIdx = flatAssets.findIndex((item) => item.id === locateAssetId);
        const page = Math.floor(matchIdx / pageSize);
        return route.fulfill({
          json:
            matchIdx === -1
              ? []
              : [
                  {
                    timeBucket: '1970-01-01',
                    page,
                    count: Math.min(pageSize, flatAssets.length - page * pageSize),
                  },
                ],
        });
      }

      let summaries = getTimeBuckets(
        workingData,
        filters.isTrashed,
        filters.isArchived,
        filters.isFavorite,
        filters.albumId,
        changes,
      );

      if (pageSize) {
        summaries = summaries.flatMap(({ timeBucket }) =>
          paginateBucketSummary(workingData, timeBucket, filters, changes, pageSize, locateAssetId),
        );
      }

      return respondJson(route, summaries);
    }

    if (pathname === '/api/timeline/dates-to-check') {
      return route.fulfill({ json: { count: 0, years: [], timeBuckets: [], pages: [] } });
    }

    if (pathname === '/api/timeline/highlights') {
      const filters = parseTimelineFilters(params);
      const grouping = params.get('grouping') === 'month' ? 'month' : 'year';
      const highlightCount = Number(params.get('highlightCount') ?? 0);
      return respondJson(
        route,
        getTimelineHighlights(
          workingData,
          grouping,
          highlightCount,
          filters.isTrashed,
          filters.isArchived,
          filters.isFavorite,
          filters.albumId,
          changes,
        ),
      );
    }

    if (pathname === '/api/timeline/ordered') {
      const skip = Number(params.get('skip') ?? 0);
      const take = Number(params.get('take') ?? 500);
      const slice = collectOrderedAssets(params).slice(skip, skip + take);
      return respondJson(route, {
        ...toColumnarFormat(slice),
        originalFileName: slice.map((item) => `${item.id}.jpg`),
      });
    }

    if (pathname === '/api/timeline/bucket') {
      const timeBucket = params.get('timeBucket');
      if (!timeBucket) {
        return route.continue();
      }
      const filters = parseTimelineFilters(params);
      const columnar = getTimeBucket(
        workingData,
        timeBucket,
        filters.isTrashed,
        filters.isArchived,
        filters.isFavorite,
        filters.albumId,
        changes,
      );

      if (testContext.slowBucket) {
        await sleep(5000);
      }

      const take = Number(params.get('take'));
      if (!take) {
        return respondJson(route, columnar);
      }

      const afterCursor = params.get('after');
      const startIndex = afterCursor ? columnar.id.indexOf(afterCursor) + 1 : 0;
      if (afterCursor && startIndex === 0) {
        return route.fulfill({ status: 409 });
      }

      const sliceIds = columnar.id.slice(startIndex, startIndex + take);
      const expectedFirst = params.get('firstAssetId');
      const expectedLast = params.get('lastAssetId');
      const boundaryMismatch =
        (expectedFirst || expectedLast) &&
        ((expectedFirst && sliceIds[0] !== expectedFirst) ||
          (expectedLast && sliceIds.at(-1) !== expectedLast) ||
          sliceIds.length !== take);

      if (boundaryMismatch) {
        return route.fulfill({ status: 409 });
      }

      const pagedColumns = Object.fromEntries(
        Object.entries(columnar).map(([field, col]) => [
          field,
          Array.isArray(col) ? col.slice(startIndex, startIndex + take) : col,
        ]),
      );

      const membershipAlbumId = params.get('membershipAlbumId');
      const memberSet = new Set([
        ...(workingData.album?.id === membershipAlbumId ? workingData.album.assetIds : []),
        ...changes.albumAdditions,
      ]);

      return route.fulfill({
        json: {
          ...pagedColumns,
          startCursor: sliceIds[0] ?? null,
          endCursor: sliceIds.at(-1) ?? null,
          ...(membershipAlbumId ? { inAlbum: sliceIds.map((id) => memberSet.has(id)) } : {}),
        },
      });
    }

    return route.continue();
  });

  await context.route('**/api/assets/*', async (route, req) => {
    if (req.method() !== 'GET') {
      await route.fallback();
      return;
    }
    const assetId = basename(new URL(req.url()).pathname);
    if (purgedIds.has(assetId)) {
      return route.fulfill({ status: 404 });
    }
    let asset = getAsset(workingData, assetId);
    if (!asset) {
      return route.fallback();
    }
    if (changes.assetDeletions.includes(asset.id)) {
      asset = { ...asset, isTrashed: true } as AssetResponseDto;
    }
    if (changes.assetFavorites.includes(asset.id)) {
      asset = { ...asset, isFavorite: true } as AssetResponseDto;
    }
    if (changes.assetArchivals.includes(asset.id)) {
      asset = { ...asset, visibility: AssetVisibility.Archive } as AssetResponseDto;
    }
    return respondJson(route, asset);
  });

  await context.route('**/api/assets', async (route, req) => {
    if (req.method() !== 'DELETE') {
      await route.fallback();
      return;
    }
    const { ids, force } = req.postDataJSON();
    if (force) {
      purge(ids);
    } else {
      for (const id of ids) {
        if (!purgedIds.has(id) && !changes.assetDeletions.includes(id)) {
          changes.assetDeletions.push(id);
        }
      }
    }
    return route.fulfill({ status: 204 });
  });

  await context.route('**/api/assets/*/ocr', (route) => respondJson(route, []));

  await context.route('**/api/assets/*/develop', (route, req) => {
    if (req.method() !== 'GET') {
      return route.fallback();
    }
    const assetId = basename(dirname(new URL(req.url()).pathname));
    return route.fulfill({ status: 200, json: { assetId, currentRevisionId: null, revisions: [] } });
  });

  await context.route('**/api/assets/*/thumbnail?size=*', async (route, req) => {
    const match = req.url().match(THUMBNAIL_PATTERN);
    if (!match?.groups) {
      throw new Error(`Invalid URL for thumbnail endpoint: ${req.url()}`);
    }

    const { assetId, size } = match.groups;
    if (!route.request().serviceWorker()) {
      return route.continue();
    }

    const asset = getAsset(workingData, assetId);
    if (size === 'fullsize') {
      const width = asset?.exifInfo?.exifImageWidth;
      const height = asset?.exifInfo?.exifImageHeight;
      if (!width || !height) {
        throw new Error(`Missing fullsize dimensions for fixture asset: ${assetId}`);
      }
      return route.fulfill({
        status: 200,
        headers: { 'content-type': 'image/jpeg' },
        body: await randomImageFromString(assetId, { width, height }),
      });
    }

    const aspectRatio = (asset?.exifInfo?.exifImageWidth ?? 0) / (asset?.exifInfo?.exifImageHeight ?? 1);
    if (size === 'preview') {
      return route.fulfill({
        status: 200,
        headers: { 'content-type': 'image/jpeg', ETag: 'abc123', 'Cache-Control': 'public, max-age=3600' },
        body: await randomPreview(assetId, aspectRatio),
      });
    }
    if (size === 'thumbnail') {
      return route.fulfill({
        status: 200,
        headers: { 'content-type': 'image/jpeg' },
        body: await randomThumbnail(assetId, aspectRatio),
      });
    }

    return route.continue();
  });

  await context.route('**/api/assets/*/video/playback*', (route) =>
    route.fulfill({ status: 200, headers: { 'content-type': 'video/mp4' }, body: MINIMAL_MP4_BUFFER }),
  );

  await context.route('**/api/activities**', (route, req) => {
    if (req.method() !== 'GET') {
      return route.fallback();
    }
    const pathname = new URL(req.url()).pathname;
    return route.fulfill({ json: pathname.endsWith('/statistics') ? { comments: 0, likes: 0 } : [] });
  });

  await context.route('**/api/albums/**', (route, req) => {
    const pathname = new URL(req.url()).pathname;
    if (pathname === '/api/albums/tree') {
      const album = resolveAlbum(workingData.album.id);
      return route.fulfill({ json: { albums: [album], collections: [], spaces: [] } });
    }
    if (pathname === '/api/albums/hierarchy') {
      const album = resolveAlbum(workingData.album.id);
      return route.fulfill({ json: { roots: [{ album, children: [] }] } });
    }
    const detailMatch = pathname.match(ALBUM_DETAIL_PATTERN);
    if (detailMatch && req.method() === 'GET') {
      return respondJson(route, resolveAlbum(detailMatch.groups?.albumId));
    }
    return route.fallback();
  });

  await context.route('**/api/albums**', (route, req) =>
    ASSET_ALBUMS_PATTERN.test(req.url()) ? respondJson(route, []) : route.fallback(),
  );

  return { purge };
};

export const setupTrashMockApiRoutes = async (
  context: BrowserContext,
  timelineRestData: TimelineData,
  changes: Changes,
  purge: (ids: string[]) => void,
) => {
  const listTrashItems = () =>
    changes.assetDeletions
      .map((id) => getAsset(timelineRestData, id))
      .filter((item): item is AssetResponseDto => Boolean(item))
      .map((item) => ({
        id: item.id,
        originalFileName: item.originalFileName,
        fileSizeInByte: null,
        isLocked: false,
        isOffline: false,
        trashedAt: new Date().toISOString(),
        type: item.type,
      }));

  const isBulkTrashAction = (action: string) => action === 'empty' || action === 'restore-all';

  const resolveAffectedIds = (action: string, requestedIds: string[]) => {
    const chosen = new Set(requestedIds);
    return listTrashItems()
      .map((item) => item.id)
      .filter((id) => isBulkTrashAction(action) || chosen.has(id));
  };

  const pendingReviews = new Map<string, { action: string; sortedIdsKey: string; idSet: Set<string> }>();
  let reviewCounter = 0;

  await context.route('**/api/trash/**', (route, req) => {
    const pathname = new URL(req.url()).pathname;

    if (pathname === '/api/trash/summary') {
      return route.fulfill({ json: { bytes: 0, count: listTrashItems().length, offline: 0, pendingDeletion: 0 } });
    }

    if (pathname === '/api/trash/items') {
      const items = listTrashItems();
      return route.fulfill({ json: { items, nextPage: null, total: items.length } });
    }

    if (pathname === '/api/trash/review') {
      const { action, ids = [] } = req.postDataJSON();
      const affected = resolveAffectedIds(action, ids);
      const bulk = isBulkTrashAction(action);

      if (affected.length === 0 || (!bulk && new Set(ids).size !== affected.length)) {
        return route.fulfill({
          status: 400,
          json: { message: 'A chosen item changed or is no longer available. Refresh and review again.' },
        });
      }

      const token = `timeline-review-${++reviewCounter}`;
      const sortedKey = JSON.stringify(affected.toSorted((left, right) => left.localeCompare(right)));
      pendingReviews.set(token, { action, sortedIdsKey: sortedKey, idSet: new Set(affected) });

      return route.fulfill({
        json: {
          action,
          bytes: 0,
          count: affected.length,
          names: [],
          retainedBytes: 0,
          retainedOriginals: 0,
          token,
        },
      });
    }

    if (pathname === '/api/trash/apply') {
      const { action, ids = [], token } = req.postDataJSON();
      const affected = resolveAffectedIds(action, ids);
      const bulk = isBulkTrashAction(action);
      const review = pendingReviews.get(token);
      const currentSortedKey = JSON.stringify(affected.toSorted((left, right) => left.localeCompare(right)));

      const staleOrInvalid =
        (!bulk && new Set(ids).size !== affected.length) ||
        !review ||
        review.action !== action ||
        review.sortedIdsKey !== currentSortedKey;

      if (staleOrInvalid) {
        return route.fulfill({
          status: 409,
          json: { message: 'Trash changed since this review. Review the current items before continuing.' },
        });
      }

      const mutatedIds = new Set(affected);
      for (const [reviewToken, entry] of pendingReviews) {
        if ([...entry.idSet].some((id) => mutatedIds.has(id))) {
          pendingReviews.delete(reviewToken);
        }
      }

      if (action === 'restore' || action === 'restore-all') {
        changes.assetDeletions = changes.assetDeletions.filter((id) => !mutatedIds.has(id));
      } else if (action === 'delete' || action === 'empty') {
        purge(affected);
      }

      return route.fulfill({ json: { count: affected.length } });
    }

    return route.fallback();
  });
};

export const pageRoutePromise = async (
  page: Page,
  route: string,
  callback: (route: Route, request: Request) => Promise<void>,
) => {
  let settle: ((value: unknown | PromiseLike<unknown>) => void) | undefined;
  const captured = new Promise((resolve) => {
    settle = resolve;
  });

  await page.route(route, async (interceptedRoute, req) => {
    await callback(interceptedRoute, req);
    settle?.(req.postDataJSON());
  });

  return captured;
};
