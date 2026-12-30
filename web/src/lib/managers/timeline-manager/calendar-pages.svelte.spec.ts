import { AssetVisibility, TimelineOrderedSort } from '@frameleaf/sdk';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { handleError } from '$lib/utils/handle-error';
import { fromISODateTimeUTCToObject } from '$lib/utils/timeline-util';
import { timelineAssetFactory, toResponseDto } from '@test-data/factories/asset-factory';
import { TimelineManager } from './timeline-manager.svelte';

const date = fromISODateTimeUTCToObject('2024-01-15T12:00:00.000Z');
const assets = Array.from({ length: 2 }, () =>
  timelineAssetFactory.build({ localDateTime: date, fileCreatedAt: date }),
);
const pages = assets.map((asset, page) => ({
  timeBucket: '2024-01-01',
  count: 500,
  page,
  after: page ? assets[0].id : null,
  firstAssetId: asset.id,
  lastAssetId: asset.id,
}));

vi.mock('$lib/utils/handle-error', () => ({ handleError: vi.fn() }));

beforeEach(() => vi.resetAllMocks());

/** New live items reload the timeline once they go quiet; the tests skip the wait. */
const liveAdd = (manager: TimelineManager, added: Parameters<TimelineManager['upsertAssetsFromLiveEvent']>[0]) => {
  vi.useFakeTimers();
  try {
    manager.upsertAssetsFromLiveEvent(added);
    vi.advanceTimersByTime(5000);
  } finally {
    vi.useRealTimers();
  }
};

it('keeps calendar dates while loading only the requested page and combining scrubber counts', async () => {
  sdkMock.getTimeBuckets.mockResolvedValue(pages);
  sdkMock.getTimeBucket.mockResolvedValue(toResponseDto(assets[1]));
  const manager = new TimelineManager();
  try {
    await manager.updateOptions({});
    expect(sdkMock.getTimeBuckets).toHaveBeenCalledWith(expect.objectContaining({ pageSize: 500 }));
    expect(new Set(manager.months.map((month) => month.viewId)).size).toBe(2);
    expect(manager.months.map((month) => month.yearMonth)).toEqual([
      { year: 2024, month: 1, page: 0 },
      { year: 2024, month: 1, page: 1 },
    ]);
    expect(manager.scrubberMonths).toEqual([expect.objectContaining({ year: 2024, month: 1, assetCount: 1000 })]);
    await manager.loadTimelineMonth(manager.months[1].yearMonth, { cancelable: false });
    expect(sdkMock.getTimeBucket).toHaveBeenCalledOnce();
    expect(sdkMock.getTimeBucket).toHaveBeenCalledWith(
      expect.objectContaining({
        take: 500,
        after: assets[0].id,
        firstAssetId: assets[1].id,
        lastAssetId: assets[1].id,
      }),
      expect.anything(),
    );
    expect(manager.months[0].getAssets()).toEqual([]);
    expect(manager.months[1].getAssets().map(({ id }) => id)).toEqual([assets[1].id]);
  } finally {
    manager.destroy();
  }
});

it('locates a deep-linked photo without reading earlier pages', async () => {
  sdkMock.getTimeBuckets.mockResolvedValueOnce(pages).mockResolvedValueOnce([pages[1]]);
  sdkMock.getTimeBucket.mockResolvedValue(toResponseDto(assets[1]));
  const manager = new TimelineManager();
  try {
    await manager.updateOptions({});
    expect(await manager.findTimelineMonthForAsset({ id: assets[1].id })).toBe(manager.months[1]);
    expect(sdkMock.getTimeBuckets).toHaveBeenLastCalledWith(
      expect.objectContaining({
        pageSize: 500,
        locateAssetId: assets[1].id,
      }),
    );
    expect(sdkMock.getAssetInfo).not.toHaveBeenCalled();
    expect(sdkMock.getTimeBucket).toHaveBeenCalledOnce();
  } finally {
    manager.destroy();
  }
});

it('reads album membership with the visible page rather than a second whole-month request', async () => {
  sdkMock.getTimeBuckets.mockResolvedValue(pages);
  sdkMock.getTimeBucket.mockResolvedValue({ ...toResponseDto(assets[1]), inAlbum: [true] });
  const manager = new TimelineManager();
  try {
    await manager.updateOptions({ timelineAlbumId: 'album' });
    await manager.loadTimelineMonth(manager.months[1].yearMonth, { cancelable: false });
    expect(sdkMock.getTimeBucket).toHaveBeenCalledOnce();
    expect(sdkMock.getTimeBucket).toHaveBeenCalledWith(
      expect.objectContaining({ membershipAlbumId: 'album' }),
      expect.anything(),
    );
    expect(manager.albumAssets.has(assets[1].id)).toBe(true);
  } finally {
    manager.destroy();
  }
});

it('releases distant page assets and album membership during a long traversal', async () => {
  const many = Array.from({ length: 20 }, () =>
    timelineAssetFactory.build({ localDateTime: date, fileCreatedAt: date }),
  );
  const summaries = many.map((asset, page) => ({
    timeBucket: '2024-01-01',
    count: 1,
    page,
    after: many[page - 1]?.id ?? null,
    firstAssetId: asset.id,
    lastAssetId: asset.id,
  }));
  sdkMock.getTimeBuckets.mockImplementation(async ({ locateAssetId }) =>
    locateAssetId ? summaries.filter((page) => page.firstAssetId === locateAssetId) : summaries,
  );
  sdkMock.getTimeBucket.mockImplementation(async ({ firstAssetId }) => ({
    ...toResponseDto(many.find(({ id }) => id === firstAssetId)!),
    inAlbum: [true],
  }));
  const manager = new TimelineManager();
  try {
    await manager.updateOptions({ timelineAlbumId: 'album' });
    for (const month of manager.months) {
      await manager.loadTimelineMonth(month.yearMonth, { cancelable: false });
    }
    expect(manager.months.filter((month) => month.isLoaded).length).toBeLessThanOrEqual(8);
    expect(manager.albumAssets.size).toBeLessThanOrEqual(8);
    expect(manager.assetCount).toBe(20);
    expect((await manager.retrieveRange({ id: many[0].id }, { id: many[19].id })).map(({ id }) => id)).toEqual(
      many.map(({ id }) => id),
    );
    expect(manager.months.filter((month) => month.isLoaded).length).toBeLessThanOrEqual(8);
    await manager.loadTimelineMonth(manager.months[0].yearMonth, { cancelable: false });
    expect(manager.months[0].getFirstAsset()?.id).toBe(many[0].id);
    let conflict = true;
    sdkMock.getTimeBucket.mockImplementation(async ({ firstAssetId }) => {
      if (conflict && firstAssetId === many[10].id) {
        conflict = false;
        throw { status: 409 };
      }
      return { ...toResponseDto(many.find(({ id }) => id === firstAssetId)!), inAlbum: [true] };
    });
    expect(await manager.retrieveRange({ id: many[0].id }, { id: many[19].id })).toEqual([]);
  } finally {
    manager.destroy();
  }
});

it('refreshes page boundaries after a live insertion rather than inserting into an arbitrary page', async () => {
  sdkMock.getTimeBuckets.mockResolvedValue(pages);
  const manager = new TimelineManager();
  try {
    await manager.updateOptions({});
    liveAdd(manager, [assets[1]]);
    await vi.waitFor(() => expect(sdkMock.getTimeBuckets).toHaveBeenCalledTimes(2));
    expect(manager.months.every((month) => month.getAssets().length === 0)).toBe(true);
  } finally {
    manager.destroy();
  }
});

it('refreshes summaries after a stale page response and discards the obsolete load', async () => {
  sdkMock.getTimeBuckets.mockResolvedValue(pages);
  sdkMock.getTimeBucket.mockRejectedValueOnce({ status: 409 });
  const manager = new TimelineManager();
  try {
    await manager.updateOptions({});
    const obsolete = manager.months[1];
    await manager.loadTimelineMonth(obsolete.yearMonth, { cancelable: false });
    expect(sdkMock.getTimeBuckets).toHaveBeenCalledTimes(2);
    expect(manager.months).not.toContain(obsolete);
    expect(obsolete.getAssets()).toEqual([]);
  } finally {
    manager.destroy();
  }
});

it('lets a stale page conflict go quietly once a refresh has already replaced the page', async () => {
  sdkMock.getTimeBuckets.mockResolvedValue(pages);
  let conflict!: (error: unknown) => void;
  sdkMock.getTimeBucket.mockImplementationOnce(() => new Promise((_, reject) => (conflict = reject)));
  const manager = new TimelineManager();
  try {
    await manager.updateOptions({});
    const stale = manager.months[1];
    const load = manager.loadTimelineMonth(stale.yearMonth);
    // A stack change (or any other) reads the pages again while the old page is still loading.
    await manager.refresh();
    expect(manager.months).not.toContain(stale);
    conflict({ status: 409 });
    await load;
    expect(handleError).not.toHaveBeenCalled();
  } finally {
    manager.destroy();
  }
});

it('reads a page against the new summaries when Undo puts an archived item back', async () => {
  const [first, second] = assets;
  let onServer = [first, second];
  const summary = () => [
    { ...pages[0], count: onServer.length, firstAssetId: onServer[0].id, lastAssetId: onServer.at(-1)!.id },
  ];
  sdkMock.getTimeBuckets.mockImplementation(async () => summary());
  // The server answers 409 to a page read whose summary no longer matches, as `getTimeBucket` does.
  sdkMock.getTimeBucket.mockImplementation(async ({ take, lastAssetId }) => {
    if (take !== onServer.length || lastAssetId !== onServer.at(-1)!.id) {
      throw { status: 409 };
    }
    return toResponseDto(...onServer);
  });
  const manager = new TimelineManager();
  try {
    await manager.updateOptions({});
    await manager.loadTimelineMonth(manager.months[0].yearMonth, { cancelable: false });
    onServer = [first];
    manager.upsertAssets([{ ...second, visibility: AssetVisibility.Archive }]);
    await vi.waitFor(() => expect(sdkMock.getTimeBuckets).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(manager.months[0].calendarPage?.count).toBe(1));
    // Undo, and the viewer goes straight back to the item.
    onServer = [first, second];
    manager.upsertAssets([{ ...second, visibility: AssetVisibility.Timeline }]);
    await manager.loadTimelineMonth(manager.months[0].yearMonth, { cancelable: false });
    const reads = sdkMock.getTimeBucket.mock.calls.map(([args]) => args.take);
    expect(reads.at(-1)).toBe(2);
    expect(reads).not.toContain(1);
    expect(manager.months[0].getAssets().map(({ id }) => id)).toEqual([first.id, second.id]);
  } finally {
    manager.destroy();
  }
});

it('selects the exact server order across page boundaries when timestamps and names tie', async () => {
  const tied = Array.from({ length: 3 }, () =>
    timelineAssetFactory.build({ localDateTime: date, fileCreatedAt: date, originalFileName: 'same.jpg' }),
  );
  sdkMock.getTimeBuckets.mockResolvedValue([
    { ...pages[0], count: 2, firstAssetId: tied[0].id, lastAssetId: tied[1].id },
    { ...pages[1], count: 1, after: tied[1].id, firstAssetId: tied[2].id, lastAssetId: tied[2].id },
  ]);
  sdkMock.getTimeBucket.mockImplementation(async ({ after }) =>
    after ? toResponseDto(tied[2]) : toResponseDto(tied[0], tied[1]),
  );
  const manager = new TimelineManager();
  try {
    await manager.updateOptions({});
    for (const month of manager.months) {
      await manager.loadTimelineMonth(month.yearMonth, { cancelable: false });
    }
    expect((await manager.retrieveRange(tied[2], tied[0])).map(({ id }) => id)).toEqual(tied.map(({ id }) => id));
  } finally {
    manager.destroy();
  }
});

it('keeps a stable logical position when a huge timeline changes height', async () => {
  sdkMock.getTimeBuckets.mockResolvedValue(pages);
  const manager = new TimelineManager();
  try {
    await manager.updateOptions({});
    manager.months[0].height = 59_000_000;
    const element = Object.assign(document.createElement('div'), {
      scrollTo: ({ top }: { top: number }) => {
        element.scrollTop = top;
      },
      scrollBy: (_x: number, y: number) => {
        element.scrollTop += y;
      },
    });
    manager.scrollableElement = element;
    manager.scrollTo(30_000_000);
    expect(element.scrollTop).toBeLessThan(8_000_000);
    expect(manager.scrollTop).toBeCloseTo(30_000_000, 5);
    manager.months[0].height += 1_000_000;
    manager.updateSlidingWindow();
    expect(manager.scrollTop).toBeCloseTo(30_000_000, 5);
    manager.scrollBy(235);
    expect(manager.scrollTop).toBeCloseTo(30_000_235, 5);
    manager.scrollTo(manager.maxScroll);
    expect(manager.scrollTop).toBeCloseTo(manager.maxScroll, 5);
  } finally {
    manager.destroy();
  }
});

it('discards an asset locator overtaken by a different filter', async () => {
  let resolve!: (value: typeof pages) => void;
  sdkMock.getTimeBuckets
    .mockResolvedValueOnce(pages)
    .mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    )
    .mockResolvedValueOnce(pages);
  sdkMock.getTimeBucket.mockResolvedValue(toResponseDto(assets[1]));
  const manager = new TimelineManager();
  try {
    await manager.updateOptions({});
    const locating = manager.findTimelineMonthForAsset({ id: assets[1].id });
    await manager.updateOptions({ isFavorite: true });
    resolve([pages[1]]);
    expect(await locating).toBeUndefined();
    expect(sdkMock.getTimeBucket).not.toHaveBeenCalled();
  } finally {
    manager.destroy();
  }
});

it('keeps paging mode while live updates replace an in-flight refresh', async () => {
  sdkMock.getTimeBuckets.mockResolvedValueOnce(pages);
  const manager = new TimelineManager();
  try {
    await manager.updateOptions({});
    let resolve!: (value: typeof pages) => void;
    sdkMock.getTimeBuckets.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    sdkMock.getTimeBuckets.mockResolvedValue(pages);
    liveAdd(manager, [assets[0]]);
    await vi.waitFor(() => expect(sdkMock.getTimeBuckets).toHaveBeenCalledTimes(2));
    expect(manager.calendarPaged).toBe(true);
    liveAdd(manager, [assets[1]]);
    resolve(pages);
    await vi.waitFor(() => expect(manager.months).toHaveLength(2));
    expect(manager.months.every((month) => month.calendarPage !== undefined)).toBe(true);
  } finally {
    manager.destroy();
  }
});

it('retains the scroll surface and connection while coalescing live refreshes', async () => {
  sdkMock.getTimeBuckets.mockResolvedValueOnce(pages);
  const manager = new TimelineManager();
  const connect = vi.spyOn(manager, 'connect');
  try {
    await manager.updateOptions({});
    const previous = manager.months;
    previous[0].height = 1000;
    let resolve!: (value: typeof pages) => void;
    sdkMock.getTimeBuckets.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    sdkMock.getTimeBuckets.mockResolvedValue(pages);
    const inserted = timelineAssetFactory.build({ localDateTime: date, fileCreatedAt: date });
    liveAdd(manager, [inserted]);
    await vi.waitFor(() => expect(sdkMock.getTimeBuckets).toHaveBeenCalledTimes(2));
    expect(manager.months).toBe(previous);
    expect(manager.bodySectionHeight).toBeGreaterThanOrEqual(1000);
    for (let n = 0; n < 20; n++) {
      liveAdd(manager, [inserted]);
    }
    expect(sdkMock.getTimeBuckets).toHaveBeenCalledTimes(2);
    resolve(pages);
    await vi.waitFor(() => expect(sdkMock.getTimeBuckets).toHaveBeenCalledTimes(3));
    await vi.waitFor(() => expect(manager.months).not.toBe(previous));
    expect(manager.initTask.executed).toBe(true);
    expect(connect).toHaveBeenCalledTimes(1);
  } finally {
    manager.destroy();
  }
});

it.each([TimelineOrderedSort.Filename, TimelineOrderedSort.Rating, TimelineOrderedSort.Quality])(
  'locates a deep link directly in %s order',
  async (orderedBy) => {
    sdkMock.getTimeBuckets
      .mockResolvedValueOnce([{ timeBucket: '2024-01-01', count: 1_000_001 }])
      .mockResolvedValueOnce([{ timeBucket: '1970-01-01', count: 1, page: 2000 }]);
    sdkMock.getTimelineOrdered.mockResolvedValue(toResponseDto(assets[1]));
    const manager = new TimelineManager();
    try {
      await manager.updateOptions({ orderedBy });
      expect(await manager.findTimelineMonthForAsset({ id: assets[1].id })).toBe(manager.months[2000]);
      expect(sdkMock.getAssetInfo).not.toHaveBeenCalled();
      expect(sdkMock.getTimelineOrdered).toHaveBeenCalledOnce();
      expect(sdkMock.getTimeBuckets).toHaveBeenLastCalledWith(
        expect.objectContaining({
          pageSize: 500,
          locateAssetId: assets[1].id,
          sort: orderedBy,
        }),
      );
    } finally {
      manager.destroy();
    }
  },
);

it('refreshes a cached ordered page when the located photo moved into it', async () => {
  const summaries = [{ timeBucket: '2024-01-01', count: 1000 }];
  const located = [{ timeBucket: '1970-01-01', count: 500, page: 1 }];
  sdkMock.getTimeBuckets
    .mockResolvedValueOnce(summaries)
    .mockResolvedValueOnce(located)
    .mockResolvedValueOnce(summaries)
    .mockResolvedValueOnce(located);
  sdkMock.getTimelineOrdered
    .mockResolvedValueOnce(toResponseDto(assets[0]))
    .mockResolvedValueOnce(toResponseDto(assets[1]));
  const manager = new TimelineManager();
  try {
    await manager.updateOptions({ orderedBy: TimelineOrderedSort.Rating });
    const previous = manager.months;
    await manager.loadTimelineMonth(previous[1].yearMonth, { cancelable: false });
    const found = await manager.findTimelineMonthForAsset({ id: assets[1].id });
    expect(found?.yearMonth).toEqual(previous[1].yearMonth);
    expect(manager.months).not.toBe(previous);
    expect(sdkMock.getTimeBuckets).toHaveBeenCalledTimes(4);
    expect(sdkMock.getTimelineOrdered).toHaveBeenCalledTimes(2);
  } finally {
    manager.destroy();
  }
});

it.each(['favorite', 'rating', 'timestamp', 'filename', 'filtered', 'remove', 'unloaded'] as const)(
  'refreshes calendar boundaries only when needed for a %s edit',
  async (kind) => {
    sdkMock.getTimeBuckets.mockResolvedValue(pages);
    sdkMock.getTimeBucket.mockResolvedValue(toResponseDto(assets[0]));
    const manager = new TimelineManager();
    try {
      await manager.updateOptions(kind === 'filtered' ? { filter: JSON.stringify({ rating: { gte: 3 } }) } : {});
      await manager.loadTimelineMonth(manager.months[0].yearMonth, { cancelable: false });
      const months = manager.months;
      const refresh = vi.spyOn(manager, 'refresh').mockResolvedValue();
      if (kind === 'remove') {
        manager.removeAssets([assets[0].id]);
      } else {
        manager.update([kind === 'unloaded' ? assets[1].id : assets[0].id], (asset) => {
          switch (kind) {
            case 'favorite': {
              asset.isFavorite = !asset.isFavorite;
              break;
            }
            case 'timestamp': {
              asset.fileCreatedAt = { ...asset.fileCreatedAt, second: 30 };
              break;
            }
            case 'filename': {
              asset.originalFileName = 'changed.jpg';
              break;
            }
            default: {
              asset.rating = 4;
            }
          }
        });
      }
      if (kind === 'favorite' || kind === 'rating') {
        expect(refresh).not.toHaveBeenCalled();
        expect(manager.months).toBe(months);
        expect(manager.months[0].isLoaded).toBe(true);
      } else {
        expect(refresh).toHaveBeenCalledOnce();
      }
    } finally {
      manager.destroy();
    }
  },
);

it('publishes an in-flight upload summary after a harmless favorite edit', async () => {
  sdkMock.getTimeBuckets.mockResolvedValueOnce(pages);
  sdkMock.getTimeBucket.mockResolvedValue(toResponseDto(assets[0]));
  const manager = new TimelineManager();
  try {
    await manager.updateOptions({});
    await manager.loadTimelineMonth(manager.months[0].yearMonth, { cancelable: false });
    let resolve!: (value: typeof pages) => void;
    sdkMock.getTimeBuckets.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      }),
    );
    const refreshing = manager.refresh();
    await vi.waitFor(() => expect(sdkMock.getTimeBuckets).toHaveBeenCalledTimes(2));
    manager.update([assets[0].id], (asset) => {
      asset.isFavorite = !asset.isFavorite;
    });
    resolve([{ ...pages[0], count: 501 }, pages[1]]);
    await refreshing;
    expect(manager.assetCount).toBe(1001);
    expect(sdkMock.getTimeBuckets).toHaveBeenCalledTimes(2);
  } finally {
    manager.destroy();
  }
});

it('keeps a newly loaded distant page when eight nearby pages cannot be evicted', async () => {
  const many = timelineAssetFactory.buildList(10, { localDateTime: date, fileCreatedAt: date });
  sdkMock.getTimeBuckets.mockResolvedValue(
    many.map((asset, page) => ({
      timeBucket: '2024-01-01',
      count: 1,
      page,
      after: many[page - 1]?.id ?? null,
      firstAssetId: asset.id,
      lastAssetId: asset.id,
    })),
  );
  sdkMock.getTimeBucket.mockImplementation(async ({ firstAssetId }) =>
    toResponseDto(many.find(({ id }) => id === firstAssetId)!),
  );
  const manager = new TimelineManager();
  try {
    await manager.updateOptions({});
    for (const month of manager.months.slice(0, 8)) {
      vi.spyOn(month, 'isInOrNearViewport', 'get').mockReturnValue(true);
      await manager.loadTimelineMonth(month.yearMonth, { cancelable: false });
    }
    for (const month of manager.months.slice(8)) {
      await manager.loadTimelineMonth(month.yearMonth, { cancelable: false });
      expect(month.isLoaded).toBe(true);
      expect(month.getFirstAsset()?.id).toBe(many[month.yearMonth.page!].id);
    }
    expect(manager.months[8].isLoaded).toBe(false);
    expect(manager.months.slice(0, 8).every((month) => month.isLoaded)).toBe(true);
    expect(manager.months.filter((month) => month.isLoaded)).toHaveLength(9);
  } finally {
    manager.destroy();
  }
});

it.each([false, true])(
  'handles an absent range anchor without selecting after an interrupted lookup (%s)',
  async (interrupted) => {
    sdkMock.getTimeBuckets.mockResolvedValue(pages);
    sdkMock.getTimeBucket.mockResolvedValue(toResponseDto(assets[0]));
    const manager = new TimelineManager();
    try {
      await manager.updateOptions({});
      await manager.loadTimelineMonth(manager.months[0].yearMonth, { cancelable: false });
      sdkMock.getTimeBuckets.mockImplementation(async () => {
        if (interrupted) {
          manager.invalidateLiveProjection();
        }
        return [];
      });
      const range = await manager.retrieveRange({ id: 'absent-anchor' }, assets[0]);
      expect(range.map(({ id }) => id)).toEqual(interrupted ? [] : [assets[0].id]);
    } finally {
      manager.destroy();
    }
  },
);

it('updates loaded on-screen calendar tiles in place on non-structural live updates without refreshing', async () => {
  sdkMock.getTimeBuckets.mockResolvedValue(pages);
  sdkMock.getTimeBucket.mockResolvedValue(toResponseDto(assets[0]));
  const manager = new TimelineManager();
  try {
    await manager.updateOptions({});
    await manager.loadTimelineMonth(manager.months[0].yearMonth, { cancelable: false });
    const refresh = vi.spyOn(manager, 'refresh').mockResolvedValue();

    manager.upsertAssetsFromLiveEvent([{ ...assets[0], isFavorite: !assets[0].isFavorite, rating: 5 }]);

    expect(refresh).not.toHaveBeenCalled();
    expect(manager.months[0].getFirstAsset()?.isFavorite).toBe(!assets[0].isFavorite);
    expect(manager.months[0].getFirstAsset()?.rating).toBe(5);

    manager.upsertAssetsFromLiveEvent([{ ...assets[0], originalFileName: 'renamed.jpg' }]);
    expect(refresh).toHaveBeenCalledOnce();
  } finally {
    manager.destroy();
  }
});

it('reconciles a loaded visible calendar page in place during live imports without blanking or refetching unchanged pages', async () => {
  const added = timelineAssetFactory.build({
    localDateTime: { ...date, hour: 13 },
    fileCreatedAt: { ...date, hour: 13 },
  });
  const initialPages = [
    {
      timeBucket: '2024-01-01',
      count: 1,
      page: 0,
      after: null,
      firstAssetId: assets[0].id,
      lastAssetId: assets[0].id,
    },
    {
      timeBucket: '2024-01-01',
      count: 1,
      page: 1,
      after: assets[0].id,
      firstAssetId: assets[1].id,
      lastAssetId: assets[1].id,
    },
  ];
  const updatedPages = [
    {
      ...initialPages[0],
      count: 2,
      firstAssetId: added.id,
      lastAssetId: assets[0].id,
    },
    initialPages[1],
  ];

  sdkMock.getTimeBuckets.mockResolvedValueOnce(initialPages).mockResolvedValueOnce(updatedPages);
  sdkMock.getTimeBucket.mockResolvedValueOnce(toResponseDto(assets[0])).mockResolvedValueOnce(toResponseDto(assets[1]));

  const manager = new TimelineManager();
  try {
    manager.viewportWidth = 1000;
    manager.viewportHeight = 1000;
    await manager.updateOptions({});
    await vi.waitFor(() => expect(manager.months.every((month) => month.isLoaded)).toBe(true));

    const page0 = manager.months[0];
    const page1 = manager.months[1];
    const existingDay = page0.timelineDays[0];
    const existingViewerAsset = existingDay.viewerAssets[0];
    expect(sdkMock.getTimeBucket).toHaveBeenCalledTimes(2);

    let resolveSync!: (value: ReturnType<typeof toResponseDto>) => void;
    sdkMock.getTimeBucket.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveSync = resolve;
      }),
    );

    await manager.refresh();

    // Unchanged page 1 is reused untouched; changed visible page 0 stays loaded while syncing in background.
    expect(manager.months[0]).toBe(page0);
    expect(manager.months[1]).toBe(page1);
    expect(page0.isLoaded).toBe(true);
    expect(page1.isLoaded).toBe(true);
    expect(page0.getAssets().map(({ id }) => id)).toEqual([assets[0].id]);
    // Only page 0 is refetched; unchanged page 1 makes no network request.
    await vi.waitFor(() => expect(sdkMock.getTimeBucket).toHaveBeenCalledTimes(3));

    resolveSync(toResponseDto(added, assets[0]));
    await vi.waitFor(() => expect(page0.getAssets().map(({ id }) => id)).toEqual([added.id, assets[0].id]));

    // Existing day and viewer asset instances are preserved so unchanged tiles never unmount.
    expect(page0.isLoaded).toBe(true);
    expect(page0.timelineDays[0]).toBe(existingDay);
    expect(existingDay.viewerAssets[1]).toBe(existingViewerAsset);
  } finally {
    manager.destroy();
  }
});

it('keeps authorized on-screen tiles visible during processing updates and ignores omitted stacks', async () => {
  const stacked = timelineAssetFactory.build({
    localDateTime: date,
    fileCreatedAt: date,
    stack: { id: 'stack-1', primaryAssetId: 'primary-1', assetCount: 3 },
  });
  const stackedPage = [
    {
      timeBucket: '2024-01-01',
      count: 1,
      page: 0,
      after: null,
      firstAssetId: stacked.id,
      lastAssetId: stacked.id,
    },
  ];
  sdkMock.getTimeBuckets.mockResolvedValue(stackedPage);
  sdkMock.getTimeBucket.mockResolvedValue({
    ...toResponseDto(stacked),
    stack: [['stack-1', '3']],
  });

  const manager = new TimelineManager();
  try {
    await manager.updateOptions({});
    await manager.loadTimelineMonth(manager.months[0].yearMonth, { cancelable: false });
    const refresh = vi.spyOn(manager, 'refresh').mockResolvedValue();

    // Partial websocket update omitting stack (as getByIdsWithAllRelationsButStacks emits) does not refresh or drop stack.
    const { stack: _, ...withoutStack } = stacked;
    manager.upsertAssetsFromLiveEvent([{ ...withoutStack, city: 'Edmonton' }]);
    expect(refresh).not.toHaveBeenCalled();
    expect(manager.months[0].getFirstAsset()?.stack).toEqual({
      id: 'stack-1',
      primaryAssetId: stacked.id,
      assetCount: 3,
    });

    // A structural processing update (e.g. EXIF timestamp refinement) keeps the tile on screen and coalesces refreshes.
    vi.useFakeTimers();
    try {
      manager.upsertAssetsFromLiveEvent([
        { ...withoutStack, fileCreatedAt: { ...date, second: 45 }, localDateTime: { ...date, second: 45 } },
      ]);
      expect(manager.months[0].getFirstAsset()?.id).toBe(stacked.id);
      expect(refresh).toHaveBeenCalledOnce();

      manager.upsertAssetsFromLiveEvent([{ ...withoutStack, originalFileName: 'processed.jpg' }]);
      expect(manager.months[0].getFirstAsset()?.id).toBe(stacked.id);
      expect(refresh).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  } finally {
    manager.destroy();
  }
});

it('does not discard a pinned calendar-page fetch when concurrent uploads arrive', async () => {
  sdkMock.getTimeBuckets.mockResolvedValue(pages);
  let resolveBucket!: (value: ReturnType<typeof toResponseDto>) => void;
  sdkMock.getTimeBucket.mockReturnValueOnce(
    new Promise((resolve) => {
      resolveBucket = resolve;
    }),
  );

  const manager = new TimelineManager();
  try {
    await manager.updateOptions({});
    const loading = manager.loadTimelineMonth(manager.months[0].yearMonth, { cancelable: false });
    await vi.waitFor(() => expect(sdkMock.getTimeBucket).toHaveBeenCalledOnce());

    for (let index = 0; index < 5; index++) {
      manager.invalidateLiveProjection();
    }
    resolveBucket(toResponseDto(assets[0]));
    await loading;

    expect(sdkMock.getTimeBucket).toHaveBeenCalledOnce();
    expect(manager.months[0].isLoaded).toBe(true);
    expect(manager.months[0].getFirstAsset()?.id).toBe(assets[0].id);
  } finally {
    manager.destroy();
  }
});

it('reconciles a loaded visible flat-ordered page in place on refresh without blanking', async () => {
  const added = timelineAssetFactory.build({ localDateTime: date, fileCreatedAt: date });
  sdkMock.getTimeBuckets
    .mockResolvedValueOnce([{ timeBucket: '2024-01-01', count: 1 }])
    .mockResolvedValueOnce([{ timeBucket: '2024-01-01', count: 2 }]);
  sdkMock.getTimelineOrdered.mockResolvedValueOnce(toResponseDto(assets[0]));

  const manager = new TimelineManager();
  try {
    manager.viewportWidth = 1000;
    manager.viewportHeight = 1000;
    await manager.updateOptions({ orderedBy: TimelineOrderedSort.Filename });
    await vi.waitFor(() => expect(manager.months[0].isLoaded).toBe(true));

    const page0 = manager.months[0];
    const existingViewerAsset = page0.timelineDays[0].viewerAssets[0];

    let resolveSync!: (value: ReturnType<typeof toResponseDto>) => void;
    sdkMock.getTimelineOrdered.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveSync = resolve;
      }),
    );

    await manager.refresh();
    expect(manager.months[0]).toBe(page0);
    expect(page0.isLoaded).toBe(true);
    await vi.waitFor(() => expect(sdkMock.getTimelineOrdered).toHaveBeenCalledTimes(2));

    resolveSync(toResponseDto(added, assets[0]));
    await vi.waitFor(() => expect(page0.getAssets().map(({ id }) => id)).toEqual([added.id, assets[0].id]));
    expect(page0.timelineDays[0].viewerAssets[1]).toBe(existingViewerAsset);
  } finally {
    manager.destroy();
  }
});

it('reconciles a page dirtied by an interior structural update even when page boundaries stay equal', async () => {
  const [first, second, third, fourth] = [15, 14, 13, 12].map((hour) =>
    timelineAssetFactory.build({
      localDateTime: { ...date, hour },
      fileCreatedAt: { ...date, hour },
    }),
  );
  const page = [
    {
      timeBucket: '2024-01-01',
      count: 4,
      page: 0,
      after: null,
      firstAssetId: first.id,
      lastAssetId: fourth.id,
      days: [{ day: 15, count: 4 }],
    },
  ];
  const movedSecond = {
    ...second,
    localDateTime: { ...date, hour: 12, minute: 30 },
    fileCreatedAt: { ...date, hour: 12, minute: 30 },
  };
  sdkMock.getTimeBuckets.mockResolvedValue(page);
  sdkMock.getTimeBucket
    .mockResolvedValueOnce(toResponseDto(first, second, third, fourth))
    .mockResolvedValueOnce(toResponseDto(first, third, movedSecond, fourth));

  const manager = new TimelineManager();
  try {
    manager.viewportWidth = 1000;
    manager.viewportHeight = 1000;
    await manager.updateOptions({});
    await vi.waitFor(() => expect(manager.months[0].isLoaded).toBe(true));

    const month = manager.months[0];
    manager.upsertAssetsFromLiveEvent([movedSecond]);
    await vi.waitFor(() =>
      expect(month.getAssets().map(({ id }) => id)).toEqual([first.id, third.id, movedSecond.id, fourth.id]),
    );
    expect(manager.months[0]).toBe(month);
  } finally {
    manager.destroy();
  }
});

it('clears optional snapshot fields when reconciling a full bucket response', async () => {
  const enriched = timelineAssetFactory.build({
    localDateTime: date,
    fileCreatedAt: date,
    dateAccuracy: 'year',
    aiContent: 'generated',
    latitude: 53.5,
    longitude: -113.5,
    versionCount: 3,
  });
  const initialPage = [
    {
      timeBucket: '2024-01-01',
      count: 1,
      page: 0,
      after: null,
      firstAssetId: enriched.id,
      lastAssetId: enriched.id,
    },
  ];
  const clearedPage = [
    {
      ...initialPage[0],
      days: [{ day: 15, count: 1 }],
    },
  ];
  sdkMock.getTimeBuckets.mockResolvedValueOnce(initialPage).mockResolvedValueOnce(clearedPage);
  sdkMock.getTimeBucket
    .mockResolvedValueOnce({
      ...toResponseDto(enriched),
      dateAccuracy: ['year'],
      aiContent: ['generated'],
      latitude: [53.5],
      longitude: [-113.5],
      versionCount: [3],
      hiddenByRules: [true],
    })
    .mockResolvedValueOnce({
      ...toResponseDto(enriched),
      dateAccuracy: [null],
      aiContent: [null],
      latitude: [null],
      longitude: [null],
      versionCount: [1],
    });

  const manager = new TimelineManager();
  try {
    manager.viewportWidth = 1000;
    manager.viewportHeight = 1000;
    await manager.updateOptions({});
    await vi.waitFor(() => expect(manager.months[0].isLoaded).toBe(true));
    expect(manager.months[0].getFirstAsset()).toMatchObject({
      dateAccuracy: 'year',
      aiContent: 'generated',
      latitude: 53.5,
      longitude: -113.5,
      versionCount: 3,
      hiddenByRules: true,
    });

    await manager.refresh();
    await vi.waitFor(() => expect(manager.months[0].getFirstAsset()?.dateAccuracy).toBeNull());
    expect(manager.months[0].getFirstAsset()?.aiContent).toBeNull();
    expect(manager.months[0].getFirstAsset()?.latitude).toBeNull();
    expect(manager.months[0].getFirstAsset()?.longitude).toBeNull();
    expect(manager.months[0].getFirstAsset()?.versionCount).toBeUndefined();
    expect(manager.months[0].getFirstAsset()?.hiddenByRules).toBeUndefined();
  } finally {
    manager.destroy();
  }
});

it('preserves a noncancelable sync waiter when the month leaves the viewport', async () => {
  const added = timelineAssetFactory.build({
    localDateTime: { ...date, hour: 13 },
    fileCreatedAt: { ...date, hour: 13 },
  });
  const initialPage = [
    {
      timeBucket: '2024-01-01',
      count: 1,
      page: 0,
      after: null,
      firstAssetId: assets[0].id,
      lastAssetId: assets[0].id,
    },
  ];
  const updatedPage = [
    {
      ...initialPage[0],
      count: 2,
      firstAssetId: added.id,
      lastAssetId: assets[0].id,
    },
  ];
  sdkMock.getTimeBuckets.mockResolvedValueOnce(initialPage).mockResolvedValueOnce(updatedPage);
  sdkMock.getTimeBucket.mockResolvedValueOnce(toResponseDto(assets[0]));

  const manager = new TimelineManager();
  try {
    manager.viewportWidth = 1000;
    manager.viewportHeight = 1000;
    await manager.updateOptions({});
    await vi.waitFor(() => expect(manager.months[0].isLoaded).toBe(true));

    let resolveSync!: (value: ReturnType<typeof toResponseDto>) => void;
    sdkMock.getTimeBucket.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveSync = resolve;
      }),
    );

    await manager.refresh();
    const month = manager.months[0];
    const waiting = manager.loadTimelineMonth(month.yearMonth, { cancelable: false });
    // Viewport cancellation must not abort a sync awaited by a noncancelable caller.
    month.cancel();

    resolveSync(toResponseDto(added, assets[0]));
    await waiting;
    expect(month.needsSync).toBe(false);
    expect(month.getAssets().map(({ id }) => id)).toEqual([added.id, assets[0].id]);
  } finally {
    manager.destroy();
  }
});

it('does not overwrite a newer favorite edit with an older in-flight reconciliation response', async () => {
  const added = timelineAssetFactory.build({
    localDateTime: { ...date, hour: 13 },
    fileCreatedAt: { ...date, hour: 13 },
  });
  const initialPage = [
    {
      timeBucket: '2024-01-01',
      count: 1,
      page: 0,
      after: null,
      firstAssetId: assets[0].id,
      lastAssetId: assets[0].id,
    },
  ];
  const updatedPage = [
    {
      ...initialPage[0],
      count: 2,
      firstAssetId: added.id,
      lastAssetId: assets[0].id,
    },
  ];
  sdkMock.getTimeBuckets.mockResolvedValueOnce(initialPage).mockResolvedValueOnce(updatedPage);
  sdkMock.getTimeBucket.mockResolvedValueOnce(toResponseDto({ ...assets[0], isFavorite: false }));

  const manager = new TimelineManager();
  try {
    manager.viewportWidth = 1000;
    manager.viewportHeight = 1000;
    await manager.updateOptions({});
    await vi.waitFor(() => expect(manager.months[0].isLoaded).toBe(true));

    let resolveStale!: (value: ReturnType<typeof toResponseDto>) => void;
    sdkMock.getTimeBucket
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveStale = resolve;
        }),
      )
      .mockResolvedValueOnce(toResponseDto(added, { ...assets[0], isFavorite: true }));

    await manager.refresh();
    await vi.waitFor(() => expect(sdkMock.getTimeBucket).toHaveBeenCalledTimes(2));

    // User favorites assets[0] while reconciliation is in flight.
    manager.update([assets[0].id], (asset) => {
      asset.isFavorite = true;
    });
    resolveStale(toResponseDto(added, { ...assets[0], isFavorite: false }));

    await vi.waitFor(() => expect(sdkMock.getTimeBucket).toHaveBeenCalledTimes(3));
    await vi.waitFor(() => expect(manager.months[0].getAssets().map(({ id }) => id)).toEqual([added.id, assets[0].id]));
    expect(manager.months[0].findAssetById({ id: assets[0].id })?.isFavorite).toBe(true);
  } finally {
    manager.destroy();
  }
});

it('preserves album membership moved across pages regardless of reconciliation completion order', async () => {
  const added = timelineAssetFactory.build({
    localDateTime: { ...date, hour: 13 },
    fileCreatedAt: { ...date, hour: 13 },
  });
  const initialPages = [
    {
      timeBucket: '2024-01-01',
      count: 1,
      page: 0,
      after: null,
      firstAssetId: assets[0].id,
      lastAssetId: assets[0].id,
    },
    {
      timeBucket: '2024-01-01',
      count: 1,
      page: 1,
      after: assets[0].id,
      firstAssetId: assets[1].id,
      lastAssetId: assets[1].id,
    },
  ];
  const shiftedPages = [
    {
      timeBucket: '2024-01-01',
      count: 1,
      page: 0,
      after: null,
      firstAssetId: added.id,
      lastAssetId: added.id,
    },
    {
      timeBucket: '2024-01-01',
      count: 2,
      page: 1,
      after: added.id,
      firstAssetId: assets[0].id,
      lastAssetId: assets[1].id,
    },
  ];
  sdkMock.getTimeBuckets.mockResolvedValueOnce(initialPages).mockResolvedValueOnce(shiftedPages);
  sdkMock.getTimeBucket
    .mockResolvedValueOnce({ ...toResponseDto(assets[0]), inAlbum: [true] })
    .mockResolvedValueOnce({ ...toResponseDto(assets[1]), inAlbum: [false] });

  const manager = new TimelineManager();
  try {
    manager.viewportWidth = 1000;
    manager.viewportHeight = 1000;
    await manager.updateOptions({ timelineAlbumId: 'album-1' });
    await vi.waitFor(() => expect(manager.months.every((month) => month.isLoaded)).toBe(true));
    expect(manager.albumAssets.has(assets[0].id)).toBe(true);

    let resolvePage0!: (value: ReturnType<typeof toResponseDto>) => void;
    let resolvePage1!: (value: ReturnType<typeof toResponseDto>) => void;
    sdkMock.getTimeBucket
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolvePage0 = resolve;
        }),
      )
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolvePage1 = resolve;
        }),
      );

    await manager.refresh();
    await vi.waitFor(() => expect(sdkMock.getTimeBucket).toHaveBeenCalledTimes(4));

    // Page 1 finishes first (now owns assets[0] with inAlbum=true), then page 0 finishes without assets[0].
    resolvePage1({ ...toResponseDto(assets[0], assets[1]), inAlbum: [true, false] });
    await vi.waitFor(() =>
      expect(manager.months[1].getAssets().map(({ id }) => id)).toEqual([assets[0].id, assets[1].id]),
    );
    resolvePage0({ ...toResponseDto(added), inAlbum: [false] });
    await vi.waitFor(() => expect(manager.months[0].getAssets().map(({ id }) => id)).toEqual([added.id]));

    expect(manager.albumAssets.has(assets[0].id)).toBe(true);
  } finally {
    manager.destroy();
  }
});

it('reconciles a calendar-paged month after a local structural edit that preserves summary boundaries', async () => {
  const localAssets = Array.from({ length: 4 }, (_, index) => {
    const timestamp = fromISODateTimeUTCToObject(`2024-01-10T12:0${index}:00.000Z`);
    return timelineAssetFactory.build({
      id: `local-reorder-${index}`,
      localDateTime: timestamp,
      fileCreatedAt: timestamp,
    });
  });
  const summary = [
    {
      timeBucket: '2024-01-01',
      count: 4,
      page: 0,
      after: null,
      firstAssetId: localAssets[0].id,
      lastAssetId: localAssets[3].id,
      days: [{ day: 10, count: 4 }],
    },
  ];
  sdkMock.getTimeBuckets.mockResolvedValueOnce(summary).mockResolvedValueOnce(summary);
  sdkMock.getTimeBucket
    .mockResolvedValueOnce(toResponseDto(...localAssets))
    .mockResolvedValueOnce(toResponseDto(localAssets[0], localAssets[2], localAssets[1], localAssets[3]));

  const manager = new TimelineManager();
  try {
    manager.viewportWidth = 1000;
    manager.viewportHeight = 800;
    await manager.updateOptions({});
    await vi.waitFor(() => expect(manager.months[0].isLoaded).toBe(true));

    // Local structural edit (fileCreatedAt change) on an interior asset whose same-day reorder keeps summary equal.
    const movedTimestamp = fromISODateTimeUTCToObject('2024-01-10T12:00:30.000Z');
    manager.update([localAssets[2].id], (asset) => {
      asset.fileCreatedAt = movedTimestamp;
      asset.localDateTime = movedTimestamp;
    });
    await vi.waitFor(() =>
      expect(manager.months[0].getAssets().map(({ id }) => id)).toEqual([
        localAssets[0].id,
        localAssets[2].id,
        localAssets[1].id,
        localAssets[3].id,
      ]),
    );
    expect(sdkMock.getTimeBucket).toHaveBeenCalledTimes(2);
  } finally {
    manager.destroy();
  }
});

it('follows a replacement sync when a noncancelable starter is force-cancelled by refresh on the same month', async () => {
  const starterAssets = Array.from({ length: 3 }, (_, index) => {
    const timestamp = fromISODateTimeUTCToObject(`2024-01-10T12:0${index}:00.000Z`);
    return timelineAssetFactory.build({
      id: `starter-${index}`,
      localDateTime: timestamp,
      fileCreatedAt: timestamp,
    });
  });
  const page = [
    {
      timeBucket: '2024-01-01',
      count: 3,
      page: 0,
      after: null,
      firstAssetId: starterAssets[0].id,
      lastAssetId: starterAssets[2].id,
      days: [{ day: 10, count: 3 }],
    },
  ];
  sdkMock.getTimeBuckets.mockResolvedValueOnce(page).mockResolvedValueOnce(page);
  sdkMock.getTimeBucket.mockResolvedValueOnce(toResponseDto(...starterAssets));

  const manager = new TimelineManager();
  try {
    manager.viewportWidth = 1000;
    manager.viewportHeight = 800;
    await manager.updateOptions({});
    await vi.waitFor(() => expect(manager.months[0].isLoaded).toBe(true));

    let resolveInitialSync!: (value: ReturnType<typeof toResponseDto>) => void;
    let resolveReplacementSync!: (value: ReturnType<typeof toResponseDto>) => void;
    let initialSignal: AbortSignal | null | undefined;
    sdkMock.getTimeBucket
      .mockImplementationOnce((_, options) => {
        initialSignal = options?.signal;
        return new Promise((resolve) => {
          resolveInitialSync = resolve;
        });
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveReplacementSync = resolve;
          }),
      );

    // Mark the loaded month dirty and start a noncancelable load (as assetsIterator does) before refresh runs.
    manager.months[0].needsSync = true;
    let starterDone = false;
    const starter = manager.loadTimelineMonth(manager.months[0].yearMonth, { cancelable: false }).then(() => {
      starterDone = true;
    });
    await vi.waitFor(() => expect(sdkMock.getTimeBucket).toHaveBeenCalledTimes(2));

    // A refresh reuses the same month, force-cancels the starter's sync, and starts a replacement sync.
    await manager.refresh();
    await vi.waitFor(() => expect(sdkMock.getTimeBucket).toHaveBeenCalledTimes(3));
    expect(initialSignal?.aborted).toBe(true);

    // Resolving the aborted first fetch must NOT let the noncancelable starter return while the replacement is pending.
    resolveInitialSync(toResponseDto(...starterAssets));
    await Promise.resolve();
    await Promise.resolve();
    expect(starterDone).toBe(false);

    // Once the replacement sync completes with the updated order, the starter resolves with the fresh assets.
    resolveReplacementSync(toResponseDto(starterAssets[0], starterAssets[2], starterAssets[1]));
    await starter;
    expect(starterDone).toBe(true);
    expect(manager.months[0].getAssets().map(({ id }) => id)).toEqual([
      starterAssets[0].id,
      starterAssets[2].id,
      starterAssets[1].id,
    ]);
  } finally {
    manager.destroy();
  }
});

it('matches the pages a refresh keeps with one lookup, not a scan of every earlier page per page', async () => {
  // FL-2263: a 2,000,000-photo library has 4,000 pages; scanning the reactive page list once per page
  // froze each live refresh for seconds, so the new photo's page loaded too late.
  const summary = (total: number) =>
    Array.from({ length: Math.ceil(total / 500) }, (_, page) => ({
      timeBucket: '2024-01-01',
      count: Math.min(500, total - page * 500),
      page,
      after: page ? `after-${page}` : null,
      firstAssetId: `first-${page}`,
      lastAssetId: `last-${page}`,
    }));
  sdkMock.getTimeBuckets.mockResolvedValueOnce(summary(2_000_000)).mockResolvedValueOnce(summary(2_000_001));
  const manager = new TimelineManager();
  try {
    await manager.updateOptions({});
    expect(manager.months).toHaveLength(4000);
    const includes = vi.spyOn(Array.prototype, 'includes');
    let pageListScans: number;
    try {
      await manager.refresh();
      pageListScans = includes.mock.contexts.filter((list) => (list as unknown[]).length >= 4000).length;
    } finally {
      includes.mockRestore();
    }
    expect(manager.months).toHaveLength(4001);
    expect(pageListScans).toBeLessThan(100);
  } finally {
    manager.destroy();
  }
});
