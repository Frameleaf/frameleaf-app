import {
  AssetOrder,
  TimeBucketDateType,
  type TimeBucketAssetResponseDto,
  type TimeBucketsResponseDto,
} from '@frameleaf/sdk';
import { t } from 'svelte-i18n';
import { get } from 'svelte/store';
import { dateAccuracyOf, formatApproximateDate, groupDayAccuracy } from '$lib/frameleaf/approximate-date';
import type { CollageState } from '$lib/frameleaf/collage-rows';
import {
  ViewportProximity,
  isInOrNearViewport as isProximityNearby,
  isInViewport as isProximityVisible,
} from '$lib/managers/timeline-manager/internal/intersection-support.svelte';
import { locale } from '$lib/stores/preferences.store';
import { CancellableTask } from '$lib/utils/cancellable-task';
import { handleError } from '$lib/utils/handle-error';
import {
  formatGroupTitle,
  formatTimelineMonthHeading,
  formatTimelineMonthTitle,
  fromISODateTimeUTCToObject,
  fromTimelinePlainDate,
  fromTimelinePlainYearMonth,
  getOrderingDate,
  getTimelineGroupDay,
  getTimes,
} from '$lib/utils/timeline-util';
import { GroupInsertionCache } from './group-insertion-cache.svelte';
import { leaveFlow } from './internal/flow-support.svelte';
import { updateGeometry } from './internal/layout-support.svelte';
import { updateObject } from './internal/utils.svelte';
import { TimelineDay } from './timeline-day.svelte';
import type { TimelineManager } from './timeline-manager.svelte';
import type { AssetDescriptor, Direction, FlowItem, MoveAsset, TimelineAsset, TimelinePageKey } from './types';
import { ViewerAsset } from './viewer-asset.svelte';

export class TimelineMonth {
  readonly timelineManager: TimelineManager;
  readonly yearMonth: TimelinePageKey;
  /** Short month label for the scrubber (e.g. "Oct 2026"). */
  readonly title: string;
  /** Full month heading for loading placeholders (e.g. "October 2026"). */
  readonly heading: string;
  calendarPage: TimeBucketsResponseDto | undefined = $state.raw();
  /** Album membership IDs owned by this loaded month/page (used to derive `timelineManager.albumAssets` order-independently). */
  albumAssetIds = new Set<string>();
  /** Set when a refresh updates this loaded month's snapshot or a structural live update dirties it. */
  needsSync = false;

  isLoaded = $state(false);
  isHeightActual = $state(false);
  percent = $state(0);
  timelineDays: TimelineDay[] = $state([]);
  loader: CancellableTask | undefined;
  #initialCount = $state(0);
  #syncController: AbortController | undefined;
  #syncNonCancelableWaiters = 0;

  assetsCount: number = $derived(
    this.isLoaded ? this.timelineDays.reduce((total, day) => total + day.viewerAssets.length, 0) : this.#initialCount,
  );

  // Cross-month flow state managed by `internal/flow-support.svelte.ts`.
  flowLinkedTo: TimelineMonth | undefined = undefined;
  flowTail: FlowItem[] = [];
  flowCollage: CollageState | undefined = undefined;
  flowCollageFrom: CollageState | undefined = undefined;
  flowClosed = true;
  flowHandOff: number | undefined = undefined;
  flowShownAt: number | undefined = undefined;
  flowCarried: FlowItem[] = $state.raw([]);
  flowContentWidth = $state(0);
  flowContentHeight = $state(0);

  /** Marks synthetic pages belonging to the trailing "Dates to check" bucket. */
  toCheck = false;

  #viewportProximity: ViewportProximity = $state(ViewportProximity.FarFromViewport);
  #height = $state(0);
  #top = $state(0);
  #sortOrder: AssetOrder;
  #dateType: TimeBucketDateType;
  #indexHint = -1;
  #initializingGeometry = false;

  constructor(
    timelineManager: TimelineManager,
    yearMonth: TimelinePageKey,
    initialCount: number,
    loaded: boolean,
    order: AssetOrder = AssetOrder.Desc,
    dateType: TimeBucketDateType = TimeBucketDateType.Taken,
    title?: string,
    calendarPage?: TimeBucketsResponseDto,
  ) {
    this.timelineManager = timelineManager;
    this.#initialCount = initialCount;
    this.#sortOrder = order;
    this.#dateType = dateType;
    this.calendarPage = calendarPage;

    const resolvedPage = yearMonth.page ?? calendarPage?.page;
    this.yearMonth =
      resolvedPage === undefined
        ? { year: yearMonth.year, month: yearMonth.month }
        : { year: yearMonth.year, month: yearMonth.month, page: resolvedPage };

    const plainYearMonth = fromTimelinePlainYearMonth(yearMonth);
    this.title = title ?? formatTimelineMonthTitle(plainYearMonth);
    this.heading = title ?? formatTimelineMonthHeading(plainYearMonth);

    this.loader = new CancellableTask(
      () => {
        this.isLoaded = true;
      },
      () => {
        this.timelineDays = [];
        this.isLoaded = false;
      },
      (error: unknown) => {
        handleError(error, get(t)('errors.failed_to_load_assets'));
      },
    );

    this.isLoaded = loaded;
  }

  get viewId(): string {
    const { year, month, page } = this.yearMonth;
    return page === undefined ? `${year}-${month}` : `${year}-${month}-${page}`;
  }

  get #index(): number {
    const months = this.timelineManager.months;
    if (months[this.#indexHint] !== this) {
      this.#indexHint = months.indexOf(this);
    }
    return this.#indexHint;
  }

  set viewportProximity(proximity: ViewportProximity) {
    if (this.#viewportProximity === proximity) {
      return;
    }
    this.#viewportProximity = proximity;
    if (isProximityNearby(proximity)) {
      void this.timelineManager.loadTimelineMonth(this.yearMonth);
    } else {
      this.cancel();
    }
  }

  get isInOrNearViewport(): boolean {
    return isProximityNearby(this.#viewportProximity);
  }

  get isInViewport(): boolean {
    return isProximityVisible(this.#viewportProximity);
  }

  get lastTimelineDay(): TimelineDay | undefined {
    return this.timelineDays.at(-1);
  }

  get top(): number {
    return this.#top + this.timelineManager.topSectionHeight;
  }

  get height(): number {
    return this.#height;
  }

  set height(nextHeight: number) {
    if (this.#height === nextHeight) {
      return;
    }

    const manager = this.timelineManager;
    const index = this.#index;
    const delta = nextHeight - this.#height;
    this.#height = nextHeight;

    if (index === -1 || this.#initializingGeometry) {
      return;
    }

    if (manager.isHeightBatched) {
      manager.markHeightBatchDirty();
      return;
    }

    const prevMonth = manager.months[index - 1];
    if (prevMonth) {
      const alignedTop = prevMonth.#top + prevMonth.#height;
      if (this.#top !== alignedTop) {
        this.#top = alignedTop;
      }
    }

    if (delta === 0) {
      return;
    }

    for (let cursor = index + 1; cursor < manager.months.length; cursor++) {
      const following = manager.months[cursor];
      following.#top += delta;
    }

    const intersection = manager.viewportTopMonthIntersection;
    if (!intersection || manager.flowHoldsScroll || manager.isAtStart) {
      return;
    }

    const anchorMonth = intersection.month;
    const anchorIndex = anchorMonth ? manager.months.indexOf(anchorMonth) : -1;
    if (!anchorMonth || anchorIndex < 0 || index > anchorIndex) {
      return;
    }

    if (index < anchorIndex || intersection.monthBottomViewportRatio < 1) {
      manager.scrollBy(delta);
    } else if (index === anchorIndex) {
      manager.scrollTo(this.top + nextHeight * intersection.viewportTopRatioInMonth);
    }
  }

  /** Whether this month opens a visual section header under the current grouping mode. */
  get startsGroup(): boolean {
    const { grouping, months } = this.timelineManager;
    if (this.toCheck) {
      const index = this.#index;
      return index <= 0 || !months[index - 1].toCheck;
    }
    if (grouping === 'days') {
      return true;
    }
    const index = this.#index;
    if (index <= 0) {
      return true;
    }
    const previous = months[index - 1].yearMonth;
    if (grouping === 'months') {
      return previous.year !== this.yearMonth.year || previous.month !== this.yearMonth.month;
    }
    return grouping === 'years' && previous.year !== this.yearMonth.year;
  }

  /** Space above this month's first row: either a group header or the inter-month seam gap. */
  get groupHeaderHeight(): number {
    const manager = this.timelineManager;
    if (this.startsGroup) {
      return manager.plainAll && !this.toCheck ? manager.gap : manager.headerHeight;
    }
    return manager.continuousGroups && !manager.cells ? manager.justifiedLayoutOptions.spacing : manager.gap;
  }

  initializeGeometry(index: number, top: number): void {
    this.#indexHint = index;
    this.#top = top;
    this.#initializingGeometry = true;
    try {
      updateGeometry(this.timelineManager, this, { invalidateHeight: false });
    } finally {
      this.#initializingGeometry = false;
    }
  }

  /** Updates cached list index and cumulative top in a single pass after batched height updates. */
  syncPosition(index: number, top: number): void {
    this.#indexHint = index;
    if (this.#top !== top) {
      this.#top = top;
    }
  }

  getFirstAsset(): TimelineAsset | undefined {
    return this.timelineDays[0]?.getFirstAsset();
  }

  getAssets(): TimelineAsset[] {
    const collected: TimelineAsset[] = [];
    for (const day of this.timelineDays) {
      collected.push(...day.getAssets());
    }
    return collected;
  }

  sortTimelineDays(): TimelineDay[] {
    const ascending = this.#sortOrder === AssetOrder.Asc;
    return this.timelineDays.sort((a, b) => (ascending ? a.day - b.day : b.day - a.day));
  }

  runAssetCallback(ids: Set<string>, callback: (asset: TimelineAsset) => void | { remove?: boolean }) {
    if (ids.size === 0) {
      return {
        moveAssets: [] as MoveAsset[],
        processedIds: new Set<string>(),
        unprocessedIds: ids,
        changedGeometry: false,
      };
    }

    const remainingIds = new Set(ids);
    const processedIds = new Set<string>();
    const moved: MoveAsset[] = [];
    let changedGeometry = false;

    for (let i = this.timelineDays.length - 1; i >= 0 && remainingIds.size > 0; i--) {
      const day = this.timelineDays[i];
      const dayResult = day.runAssetCallback(ids, callback);
      if (dayResult.moveAssets.length > 0) {
        moved.push(...dayResult.moveAssets);
      }
      for (const id of dayResult.processedIds) {
        remainingIds.delete(id);
        processedIds.add(id);
      }
      if (dayResult.changedGeometry) {
        changedGeometry = true;
      }
      if (day.viewerAssets.length === 0) {
        this.timelineDays.splice(i, 1);
        changedGeometry = true;
      }
    }

    return {
      moveAssets: moved,
      unprocessedIds: remainingIds,
      processedIds,
      changedGeometry,
    };
  }

  /** Update server page metadata for a loaded month so it can reconcile in place without unmounting tiles. */
  updateCalendarPage(calendarPage: TimeBucketsResponseDto | undefined, initialCount: number): void {
    this.calendarPage = calendarPage;
    this.#initialCount = initialCount;
  }

  /** Begin a background in-place sync, aborting any older in-flight sync for this month. */
  startSync(): AbortSignal {
    this.#syncController?.abort();
    const controller = new AbortController();
    this.#syncController = controller;
    return controller.signal;
  }

  addSyncWaiter(cancelable: boolean): void {
    if (!cancelable) {
      this.#syncNonCancelableWaiters += 1;
    }
  }

  removeSyncWaiter(cancelable: boolean): void {
    if (!cancelable && this.#syncNonCancelableWaiters > 0) {
      this.#syncNonCancelableWaiters -= 1;
    }
  }

  finishSync(signal: AbortSignal): void {
    if (this.#syncController?.signal === signal) {
      this.#syncController = undefined;
    }
  }

  /** Cancel an in-flight sync; viewport cancellation (`force = false`) respects noncancelable waiters. */
  cancelSync(force = false): void {
    if (!force && this.#syncNonCancelableWaiters > 0) {
      return;
    }
    this.#syncController?.abort();
    this.#syncController = undefined;
  }

  /**
   * Merge a full bucket snapshot into an existing asset, clearing optional snapshot fields that
   * `bucketTimelineAssets` omits when the server cleared them (unlike partial websocket updates).
   */
  #reconcileBucketAsset(target: TimelineAsset, source: TimelineAsset, hasDimensions: boolean): void {
    const normalized: TimelineAsset = {
      ...source,
      dateAccuracy: source.dateAccuracy ?? null,
      aiContent: source.aiContent ?? null,
      latitude: source.latitude ?? null,
      longitude: source.longitude ?? null,
      ...(hasDimensions && {
        width: source.width ?? null,
        height: source.height ?? null,
        fileSizeInByte: source.fileSizeInByte ?? null,
      }),
    };
    updateObject(target, normalized);
    if (source.versionCount === undefined && target.versionCount !== undefined) {
      delete target.versionCount;
    }
    // The timeline's own answer says which photos a Locked rule hides: one it no longer names is hidden no more.
    if (source.hiddenByRules === undefined && target.hiddenByRules !== undefined) {
      delete target.hiddenByRules;
    }
  }

  /**
   * Reconcile a fresh bucket response into this already-loaded month in place, reusing existing
   * `TimelineDay` and `ViewerAsset` instances so unchanged tiles stay mounted without flicker.
   */
  reconcileAssets(bucketAssets: TimeBucketAssetResponseDto) {
    const existingAssets = new Map<string, ViewerAsset>();
    const existingDays = new Map<number, TimelineDay>();
    for (const day of this.timelineDays) {
      existingDays.set(day.day, day);
      for (const viewerAsset of day.viewerAssets) {
        existingAssets.set(viewerAsset.id, viewerAsset);
      }
    }

    const { year, month } = this.yearMonth;
    const unprocessedAssets: TimelineAsset[] = [];
    const grouped = new Map<
      number,
      { day: number; dateTime: ReturnType<typeof getOrderingDate>; viewerAssets: ViewerAsset[] }
    >();
    let layoutChanged = false;

    for (const timelineAsset of bucketTimelineAssets(bucketAssets)) {
      if (this.timelineManager.isExcluded(timelineAsset)) {
        continue;
      }
      const timeZone = this.timelineManager?.getAddedTimeZone?.();
      const dateTime = getOrderingDate(timelineAsset, this.#dateType, timeZone);
      if (month !== dateTime.month || year !== dateTime.year) {
        unprocessedAssets.push(timelineAsset);
        continue;
      }

      const groupDay = getTimelineGroupDay(timelineAsset, this.#dateType, timeZone);
      let entry = grouped.get(groupDay);
      if (!entry) {
        entry = { day: groupDay, dateTime, viewerAssets: [] };
        grouped.set(groupDay, entry);
      }

      const existing = existingAssets.get(timelineAsset.id);
      if (existing) {
        const previousRatio = existing.asset.ratio;
        const previousCity = existing.asset.city;
        this.#reconcileBucketAsset(existing.asset, timelineAsset, Boolean(bucketAssets.width));
        if (existing.asset.ratio !== previousRatio || existing.asset.city !== previousCity) {
          layoutChanged = true;
        }
        entry.viewerAssets.push(existing);
      } else {
        layoutChanged = true;
        entry.viewerAssets.push(new ViewerAsset(timelineAsset));
      }
    }

    const sortedEntries = [...grouped.values()].sort((a, b) =>
      this.#sortOrder === AssetOrder.Asc ? a.day - b.day : b.day - a.day,
    );

    const nextDays: TimelineDay[] = [];
    for (const [index, entry] of sortedEntries.entries()) {
      let day = existingDays.get(entry.day);
      if (!day) {
        const accuracy = groupDayAccuracy(entry.day);
        const groupTitle = accuracy
          ? (formatApproximateDate(year, accuracy, get(locale), { heading: true }) ?? '')
          : formatGroupTitle(fromTimelinePlainDate(entry.dateTime));
        day = new TimelineDay(
          this,
          index,
          entry.day,
          groupTitle,
          this.#dateType,
          this.timelineManager?.getAddedTimeZone?.(),
        );
        layoutChanged = true;
      }
      if (
        day.viewerAssets.length !== entry.viewerAssets.length ||
        day.viewerAssets.some((viewerAsset, itemIndex) => viewerAsset !== entry.viewerAssets[itemIndex])
      ) {
        day.viewerAssets = entry.viewerAssets;
        layoutChanged = true;
      }
      nextDays.push(day);
    }

    if (
      this.timelineDays.length !== nextDays.length ||
      this.timelineDays.some((day, dayIndex) => day !== nextDays[dayIndex])
    ) {
      this.timelineDays = nextDays;
      layoutChanged = true;
    }

    return { changed: layoutChanged, unprocessedAssets };
  }

  /**
   * Reconcile a fresh flat-ordered or dates-to-check page response into this already-loaded month
   * in place, keeping existing `ViewerAsset` instances mounted.
   */
  reconcileOrderedAssets(bucketAssets: TimeBucketAssetResponseDto) {
    const existingAssets = new Map<string, ViewerAsset>();
    for (const day of this.timelineDays) {
      for (const viewerAsset of day.viewerAssets) {
        existingAssets.set(viewerAsset.id, viewerAsset);
      }
    }

    const nextViewerAssets: ViewerAsset[] = [];
    let layoutChanged = false;
    for (const timelineAsset of bucketTimelineAssets(bucketAssets)) {
      if (this.timelineManager.isExcluded(timelineAsset)) {
        continue;
      }
      const existing = existingAssets.get(timelineAsset.id);
      if (existing) {
        const previousRatio = existing.asset.ratio;
        this.#reconcileBucketAsset(existing.asset, timelineAsset, Boolean(bucketAssets.width));
        if (existing.asset.ratio !== previousRatio) {
          layoutChanged = true;
        }
        nextViewerAssets.push(existing);
      } else {
        layoutChanged = true;
        nextViewerAssets.push(new ViewerAsset(timelineAsset));
      }
    }

    if (nextViewerAssets.length === 0) {
      if (this.timelineDays.length > 0) {
        this.timelineDays = [];
        layoutChanged = true;
      }
      return { changed: layoutChanged };
    }

    let timelineDay = this.timelineDays[0];
    if (!timelineDay) {
      timelineDay = new TimelineDay(
        this,
        0,
        1,
        this.toCheck ? this.title : '',
        this.#dateType,
        this.timelineManager?.getAddedTimeZone?.(),
      );
      this.timelineDays = [timelineDay];
      layoutChanged = true;
    } else if (this.timelineDays.length > 1) {
      this.timelineDays = [timelineDay];
      layoutChanged = true;
    }

    if (
      timelineDay.viewerAssets.length !== nextViewerAssets.length ||
      timelineDay.viewerAssets.some((viewerAsset, index) => viewerAsset !== nextViewerAssets[index])
    ) {
      timelineDay.viewerAssets = nextViewerAssets;
      layoutChanged = true;
    }

    return { changed: layoutChanged };
  }

  /** Inserts assets from a columnar bucket response, skipping any IDs already held or excluded. */
  addAssets(
    bucketAssets: TimeBucketAssetResponseDto,
    preSorted: boolean,
    skipIds?: ReadonlySet<string>,
  ): TimelineAsset[] {
    const cache = new GroupInsertionCache();
    for (const asset of bucketTimelineAssets(bucketAssets)) {
      if (skipIds?.has(asset.id) || this.timelineManager.isExcluded(asset)) {
        continue;
      }
      this.addTimelineAsset(asset, cache);
    }

    if (!preSorted) {
      cache.sort(this, this.#sortOrder);
    }

    return cache.unprocessedAssets;
  }

  /** Appends all assets into a single day group preserving exact server order (flat orders & dates-to-check). */
  addOrderedAssets(bucketAssets: TimeBucketAssetResponseDto): void {
    let day = this.timelineDays[0];
    if (!day) {
      day = new TimelineDay(
        this,
        0,
        1,
        this.toCheck ? this.title : '',
        this.#dateType,
        this.timelineManager?.getAddedTimeZone?.(),
      );
      this.timelineDays.push(day);
    }

    for (const asset of bucketTimelineAssets(bucketAssets)) {
      if (!this.timelineManager.isExcluded(asset)) {
        day.viewerAssets.push(new ViewerAsset(asset));
      }
    }
  }

  addTimelineAsset(timelineAsset: TimelineAsset, addContext: GroupInsertionCache): void {
    const timeZone = this.timelineManager?.getAddedTimeZone?.();
    const orderingDate = getOrderingDate(timelineAsset, this.#dateType, timeZone);
    const { year, month } = this.yearMonth;

    if (orderingDate.year !== year || orderingDate.month !== month) {
      addContext.unprocessedAssets.push(timelineAsset);
      return;
    }

    const groupDay = getTimelineGroupDay(timelineAsset, this.#dateType, timeZone);
    const lookupDate = groupDay === orderingDate.day ? orderingDate : { year, month, day: groupDay };

    let day = addContext.getTimelineDay(lookupDate) ?? this.findTimelineDayByDay(groupDay);
    if (day) {
      addContext.setTimelineDay(day, lookupDate);
    } else {
      const accuracy = groupDayAccuracy(groupDay);
      const groupTitle = accuracy
        ? (formatApproximateDate(year, accuracy, get(locale), { heading: true }) ?? '')
        : formatGroupTitle(fromTimelinePlainDate(orderingDate));
      day = new TimelineDay(this, this.timelineDays.length, groupDay, groupTitle, this.#dateType, timeZone);
      this.timelineDays.push(day);
      addContext.setTimelineDay(day, lookupDate);
      addContext.newTimelineDays.add(day);
    }

    day.viewerAssets.push(new ViewerAsset(timelineAsset));
    addContext.changedTimelineDays.add(day);
  }

  findTimelineDayForAsset(asset: TimelineAsset): TimelineDay | undefined {
    for (const day of this.timelineDays) {
      if (day.viewerAssets.some((entry) => entry.id === asset.id)) {
        return day;
      }
    }
    return undefined;
  }

  findTimelineDayByDay(dayNumber: number): TimelineDay | undefined {
    return this.timelineDays.find((day) => day.day === dayNumber);
  }

  findAssetAbsolutePosition(assetId: string): { top: number; height: number } | undefined {
    this.timelineManager.clearDeferredLayout(this);
    for (const day of this.timelineDays) {
      const entry = day.viewerAssets.find((candidate) => candidate.id === assetId);
      if (!entry) {
        continue;
      }
      if (!entry.position) {
        console.warn('No position for asset');
        return undefined;
      }
      return {
        top: this.top + day.top + entry.position.top + this.groupHeaderHeight,
        height: entry.position.height,
      };
    }
    return undefined;
  }

  *assetsIterator(options?: {
    startTimelineDay?: TimelineDay;
    startAsset?: TimelineAsset;
    direction?: Direction;
  }): Generator<TimelineAsset> {
    const direction = options?.direction ?? 'earlier';
    const forward = direction === 'earlier';
    let startAsset = options?.startAsset;
    let dayIndex = options?.startTimelineDay
      ? this.timelineDays.indexOf(options.startTimelineDay)
      : forward
        ? 0
        : this.timelineDays.length - 1;

    const step = forward ? 1 : -1;
    while (dayIndex >= 0 && dayIndex < this.timelineDays.length) {
      yield* this.timelineDays[dayIndex].assetsIterator({ startAsset, direction });
      startAsset = undefined;
      dayIndex += step;
    }
  }

  findAssetById(assetDescriptor: AssetDescriptor): TimelineAsset | undefined {
    const targetId = assetDescriptor.id;
    for (const day of this.timelineDays) {
      for (const entry of day.viewerAssets) {
        if (entry.asset.id === targetId) {
          return entry.asset;
        }
      }
    }
    return undefined;
  }

  cancel(): void {
    this.cancelSync(false);
    this.loader?.cancel();
  }

  releaseAssets(): void {
    if (this.loader?.loading) {
      return;
    }
    this.cancelSync(true);
    this.needsSync = false;
    this.timelineManager.releaseMonthAlbumAssets(this);
    leaveFlow(this);
    this.timelineDays = [];
    this.isLoaded = false;
    void this.loader?.reset();
  }
}

/** Yields timeline assets unpacked from a columnar time-bucket API payload in server order. */
export function* bucketTimelineAssets(bucketAssets: TimeBucketAssetResponseDto): Generator<TimelineAsset> {
  const count = bucketAssets.id.length;
  for (let i = 0; i < count; i++) {
    const id = bucketAssets.id[i];
    const isImage = bucketAssets.isImage[i];
    const { localDateTime, fileCreatedAt } = getTimes(bucketAssets.fileCreatedAt[i], bucketAssets.localOffsetHours[i]);
    const stackTuple = bucketAssets.stack?.[i];

    const asset: TimelineAsset = {
      id,
      ownerId: bucketAssets.ownerId[i],
      ratio: bucketAssets.ratio[i],
      thumbhash: bucketAssets.thumbhash[i],
      localDateTime,
      createdAt: fromISODateTimeUTCToObject(bucketAssets.createdAt[i]),
      fileCreatedAt,
      visibility: bucketAssets.visibility[i],
      lockReason: bucketAssets.lockReason?.[i] ?? null,
      ...(bucketAssets.hiddenByRules?.[i] && { hiddenByRules: true }),
      isFavorite: bucketAssets.isFavorite[i],
      isTrashed: bucketAssets.isTrashed[i],
      isImage,
      isVideo: !isImage,
      isOffline: bucketAssets.isOffline?.[i] ?? false,
      duration: bucketAssets.duration[i],
      projectionType: bucketAssets.projectionType[i],
      livePhotoVideoId: bucketAssets.livePhotoVideoId[i],
      city: bucketAssets.city?.[i] ?? null,
      country: bucketAssets.country?.[i] ?? null,
      people: null,
      rating: bucketAssets.rating?.[i] ?? null,
      originalFileName: bucketAssets.originalFileName?.[i] ?? null,
      stack: stackTuple
        ? {
            id: stackTuple[0],
            primaryAssetId: id,
            assetCount: Math.trunc(Number(stackTuple[1])),
          }
        : null,
    };

    const lat = bucketAssets.latitude?.[i];
    const lng = bucketAssets.longitude?.[i];
    if (lat !== undefined && lat !== null && lng !== undefined && lng !== null) {
      asset.latitude = lat;
      asset.longitude = lng;
    }

    const versionCount = bucketAssets.versionCount?.[i];
    if (versionCount && versionCount > 1) {
      asset.versionCount = versionCount;
    }

    const accuracy = bucketAssets.dateAccuracy?.[i];
    if (accuracy) {
      asset.dateAccuracy = dateAccuracyOf(accuracy);
    }

    const aiContent = bucketAssets.aiContent?.[i];
    if (aiContent) {
      asset.aiContent = aiContent;
    }

    if (bucketAssets.width) {
      asset.width = bucketAssets.width[i] ?? null;
      asset.height = bucketAssets.height?.[i] ?? null;
      asset.fileSizeInByte = bucketAssets.fileSizeInByte?.[i] ?? null;
    }

    yield asset;
  }
}
