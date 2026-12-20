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
  isInOrNearViewport as isInOrNearViewportUtil,
  isInViewport as isInViewportUtil,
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
  getTimes,
  getOrderingDate,
  getTimelineGroupDay,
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
  #viewportProximity: ViewportProximity = $state(ViewportProximity.FarFromViewport);
  isLoaded: boolean = $state(false);
  timelineDays: TimelineDay[] = $state([]);
  readonly timelineManager: TimelineManager;

  #height: number = $state(0);
  #top: number = $state(0);

  #initialCount: number = $state(0);
  #sortOrder: AssetOrder = AssetOrder.Desc;
  #dateType: TimeBucketDateType = TimeBucketDateType.Taken;
  percent: number = $state(0);
  calendarPage: TimeBucketsResponseDto | undefined = $state.raw();
  /** Album membership IDs owned by this loaded month/page (used to derive `timelineManager.albumAssets` order-independently). */
  albumAssetIds = new Set<string>();
  /** Set when a refresh updates this loaded month's snapshot or a structural live update dirties it. */
  needsSync = false;
  #syncController: AbortController | undefined;
  #syncNonCancelableWaiters = 0;

  assetsCount: number = $derived(
    this.isLoaded
      ? this.timelineDays.reduce((accumulator, g) => accumulator + g.viewerAssets.length, 0)
      : this.#initialCount,
  );
  loader: CancellableTask | undefined;
  isHeightActual: boolean = $state(false);

  /** The short form ("Oct 2026"), for the scrubber. */
  readonly title: string;
  /** The long form ("October 2026"), for the loading placeholder's heading. */
  readonly heading: string;
  readonly yearMonth: TimelinePageKey;

  /*
   * FL-143: in All (and Years when not shown as cards) and the Browse and Work grids, a group's rows
   * run on from one month bucket into the next, as the prototype lays the whole group out as one
   * flow. `internal/flow-support.svelte.ts` owns these.
   */
  /** The month this one's rows run on from: the month before it, once both are loaded. */
  flowLinkedTo: TimelineMonth | undefined = undefined;
  /** The unfinished last row of this month's flow; the next month carries it on when it runs on. */
  flowTail: FlowItem[] = [];
  /** Comfortable's collage where this month's flow leaves off, for the month that carries its tail. */
  flowCollage: CollageState | undefined = undefined;
  /** The collage state this month was last laid out from, so a change there lays it out again. */
  flowCollageFrom: CollageState | undefined = undefined;
  /** Whether this month lays its unfinished last row out itself (nothing runs on from it). */
  flowClosed = true;
  /**
   * A hold: while set, this month hands exactly this many of its last tiles to the next month and
   * closes the rest itself, so a change here does not move the next month's rows on screen.
   */
  flowHandOff: number | undefined = undefined;
  /** When this month was first laid out as part of a flow; see `FLOW_SETTLE_MS`. */
  flowShownAt: number | undefined = undefined;
  /** Earlier months' tiles laid out at the start of this month's rows, and drawn with this month. */
  flowCarried: FlowItem[] = $state.raw([]);
  /** The size of this month's rows, under its group header or gap. */
  flowContentWidth = $state(0);
  flowContentHeight = $state(0);

  /**
   * FL-1410: set on the pages of the one group that holds the photos whose date cannot be right, which
   * waits at the end of a dated timeline. Each page is read from the month its photos claim
   * (`calendarPage.timeBucket`, `datesToCheck=only`). It is not a calendar month; its photos keep the
   * wrong dates they claim.
   */
  toCheck = false;

  constructor(
    timelineManager: TimelineManager,
    /** FL-1452: a page of the dates to check brings its own place in the group (`page`). */
    yearMonth: TimelinePageKey,
    initialCount: number,
    loaded: boolean,
    order: AssetOrder = AssetOrder.Desc,
    dateType: TimeBucketDateType = TimeBucketDateType.Taken,
    /** A page of a flat order (S-15) is not a calendar month and has no title. */
    title?: string,
    calendarPage?: TimeBucketsResponseDto,
  ) {
    this.timelineManager = timelineManager;
    this.#initialCount = initialCount;
    this.#sortOrder = order;
    this.#dateType = dateType;
    this.calendarPage = calendarPage;

    this.yearMonth = {
      year: yearMonth.year,
      month: yearMonth.month,
      ...((yearMonth.page ?? calendarPage?.page) !== undefined && { page: yearMonth.page ?? calendarPage?.page }),
    };
    this.title = title ?? formatTimelineMonthTitle(fromTimelinePlainYearMonth(yearMonth));
    this.heading = title ?? formatTimelineMonthHeading(fromTimelinePlainYearMonth(yearMonth));

    this.loader = new CancellableTask(
      () => {
        this.isLoaded = true;
      },
      () => {
        this.timelineDays = [];
        this.isLoaded = false;
      },
      this.#handleLoadError,
    );
    if (loaded) {
      this.isLoaded = true;
    }
  }

  set viewportProximity(newValue: ViewportProximity) {
    const old = this.#viewportProximity;
    if (old === newValue) {
      return;
    }
    this.#viewportProximity = newValue;
    if (isInOrNearViewportUtil(newValue)) {
      void this.timelineManager.loadTimelineMonth(this.yearMonth);
    } else {
      this.cancel();
    }
  }

  get isInOrNearViewport() {
    return isInOrNearViewportUtil(this.#viewportProximity);
  }

  get isInViewport() {
    return isInViewportUtil(this.#viewportProximity);
  }

  get lastTimelineDay() {
    return this.timelineDays.at(-1);
  }

  getFirstAsset() {
    return this.timelineDays[0]?.getFirstAsset();
  }

  getAssets() {
    return this.timelineDays.flatMap((day) => day.getAssets());
  }

  sortTimelineDays() {
    if (this.#sortOrder === AssetOrder.Asc) {
      return this.timelineDays.sort((a, b) => a.day - b.day);
    }

    return this.timelineDays.sort((a, b) => b.day - a.day);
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
    const { timelineDays } = this;
    let combinedChangedGeometry = false;
    const idsToProcess = new Set(ids);
    const idsProcessed = new Set<string>();
    const combinedMoveAssets: MoveAsset[][] = [];
    let index = timelineDays.length;
    while (index--) {
      if (idsToProcess.size === 0) {
        break;
      }

      const group = timelineDays[index];
      const { moveAssets, processedIds, changedGeometry } = group.runAssetCallback(ids, callback);
      if (moveAssets.length > 0) {
        combinedMoveAssets.push(moveAssets);
      }
      for (const id of processedIds) {
        idsToProcess.delete(id);
        idsProcessed.add(id);
      }
      combinedChangedGeometry ||= changedGeometry;
      if (group.viewerAssets.length === 0) {
        timelineDays.splice(index, 1);
        combinedChangedGeometry = true;
      }
    }
    return {
      moveAssets: combinedMoveAssets.flat(),
      unprocessedIds: idsToProcess,
      processedIds: idsProcessed,
      changedGeometry: combinedChangedGeometry,
    };
  }

  /** Update server page metadata for a loaded month so it can reconcile in place without unmounting tiles. */
  updateCalendarPage(calendarPage: TimeBucketsResponseDto | undefined, initialCount: number) {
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

  addSyncWaiter(cancelable: boolean) {
    if (!cancelable) {
      this.#syncNonCancelableWaiters += 1;
    }
  }

  removeSyncWaiter(cancelable: boolean) {
    if (!cancelable && this.#syncNonCancelableWaiters > 0) {
      this.#syncNonCancelableWaiters -= 1;
    }
  }

  finishSync(signal: AbortSignal) {
    if (this.#syncController?.signal === signal) {
      this.#syncController = undefined;
    }
  }

  /** Cancel an in-flight sync; viewport cancellation (`force = false`) respects noncancelable waiters. */
  cancelSync(force = false) {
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
  #reconcileBucketAsset(target: TimelineAsset, source: TimelineAsset, hasDimensions: boolean) {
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
      const dateTime = getOrderingDate(timelineAsset, this.#dateType);
      if (month !== dateTime.month || year !== dateTime.year) {
        unprocessedAssets.push(timelineAsset);
        continue;
      }

      const groupDay = getTimelineGroupDay(timelineAsset, this.#dateType);
      let entry = grouped.get(groupDay);
      if (!entry) {
        entry = { day: groupDay, dateTime, viewerAssets: [] };
        grouped.set(groupDay, entry);
      }

      const existing = existingAssets.get(timelineAsset.id);
      if (existing) {
        const previousRatio = existing.asset.ratio;
        const previousCity = existing.asset.city;
        this.#reconcileBucketAsset(existing.asset, timelineAsset, !!bucketAssets.width);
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
        day = new TimelineDay(this, index, entry.day, groupTitle, this.#dateType);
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
        this.#reconcileBucketAsset(existing.asset, timelineAsset, !!bucketAssets.width);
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
      timelineDay = new TimelineDay(this, 0, 1, this.toCheck ? this.title : '', this.#dateType);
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

  /** `skipIds`: assets the month already holds, left out rather than added twice. */
  addAssets(bucketAssets: TimeBucketAssetResponseDto, preSorted: boolean, skipIds?: ReadonlySet<string>) {
    const addContext = new GroupInsertionCache();
    for (const timelineAsset of bucketTimelineAssets(bucketAssets)) {
      if (skipIds?.has(timelineAsset.id) || this.timelineManager.isExcluded(timelineAsset)) {
        continue;
      }

      this.addTimelineAsset(timelineAsset, addContext);
    }
    if (preSorted) {
      return addContext.unprocessedAssets;
    }

    for (const group of addContext.existingTimelineDays) {
      group.sortAssets(this.#sortOrder);
    }

    if (addContext.newTimelineDays.size > 0) {
      this.sortTimelineDays();
    }

    addContext.sort(this, this.#sortOrder);

    return addContext.unprocessedAssets;
  }

  /**
   * One page of a flat order (S-15): every asset in one group, in exactly the order the server sent
   * them. Nothing is regrouped by date or re-sorted. The dates to check (FL-1410) are one such group,
   * under this month's title.
   */
  addOrderedAssets(bucketAssets: TimeBucketAssetResponseDto) {
    let timelineDay = this.timelineDays[0];
    if (!timelineDay) {
      timelineDay = new TimelineDay(this, 0, 1, this.toCheck ? this.title : '', this.#dateType);
      this.timelineDays.push(timelineDay);
    }
    for (const timelineAsset of bucketTimelineAssets(bucketAssets)) {
      if (!this.timelineManager.isExcluded(timelineAsset)) {
        timelineDay.viewerAssets.push(new ViewerAsset(timelineAsset));
      }
    }
  }

  addTimelineAsset(timelineAsset: TimelineAsset, addContext: GroupInsertionCache) {
    const dateTime = getOrderingDate(timelineAsset, this.#dateType);

    const { year, month } = this.yearMonth;
    if (month !== dateTime.month || year !== dateTime.year) {
      addContext.unprocessedAssets.push(timelineAsset);
      return;
    }

    // FL-936: a year or a decade is its own group, keyed apart from the real 1 January
    const groupDay = getTimelineGroupDay(timelineAsset, this.#dateType);
    const groupDate = groupDay === dateTime.day ? dateTime : { year, month, day: groupDay };
    let timelineDay = addContext.getTimelineDay(groupDate) || this.findTimelineDayByDay(groupDay);
    if (timelineDay) {
      addContext.setTimelineDay(timelineDay, groupDate);
    } else {
      const accuracy = groupDayAccuracy(groupDay);
      const groupTitle = accuracy
        ? (formatApproximateDate(year, accuracy, get(locale), { heading: true }) ?? '')
        : formatGroupTitle(fromTimelinePlainDate(dateTime));
      timelineDay = new TimelineDay(this, this.timelineDays.length, groupDay, groupTitle, this.#dateType);
      this.timelineDays.push(timelineDay);
      addContext.setTimelineDay(timelineDay, groupDate);
      addContext.newTimelineDays.add(timelineDay);
    }

    const viewerAsset = new ViewerAsset(timelineAsset);
    timelineDay.viewerAssets.push(viewerAsset);
    addContext.changedTimelineDays.add(timelineDay);
  }

  get viewId() {
    const { year, month, page } = this.yearMonth;
    return year + '-' + month + (page === undefined ? '' : `-${page}`);
  }

  #initializingGeometry = false;

  initializeGeometry(index: number, top: number) {
    this.#indexHint = index;
    this.#top = top;
    this.#initializingGeometry = true;
    try {
      updateGeometry(this.timelineManager, this, { invalidateHeight: false });
    } finally {
      this.#initializingGeometry = false;
    }
  }

  /** Sync cached index and cumulative top in a single O(M) pass after batched height updates. */
  syncPosition(index: number, top: number) {
    this.#indexHint = index;
    if (this.#top !== top) {
      this.#top = top;
    }
  }

  set height(height: number) {
    if (this.#height === height) {
      return;
    }
    const timelineManager = this.timelineManager;
    const index = this.#index;
    const heightDelta = height - this.#height;
    this.#height = height;
    // A month a refresh replaced is no longer laid out: moving the current months by it would shift them.
    if (index === -1 || this.#initializingGeometry) {
      return;
    }
    if (timelineManager.isHeightBatched) {
      timelineManager.markHeightBatchDirty();
      return;
    }
    const previousTimelineMonth = timelineManager.months[index - 1];
    if (previousTimelineMonth) {
      const newTop = previousTimelineMonth.#top + previousTimelineMonth.#height;
      if (this.#top !== newTop) {
        this.#top = newTop;
      }
    }
    if (heightDelta === 0) {
      return;
    }
    for (let cursor = index + 1; cursor < timelineManager.months.length; cursor++) {
      const timelineMonth = this.timelineManager.months[cursor];
      const newTop = timelineMonth.#top + heightDelta;
      if (timelineMonth.#top !== newTop) {
        timelineMonth.#top = newTop;
      }
    }
    // A flow change (FL-143) keeps the scroll position itself: it knows which part of the month moved.
    if (!timelineManager.viewportTopMonthIntersection || timelineManager.flowHoldsScroll || timelineManager.isAtStart) {
      return;
    }
    const { month, monthBottomViewportRatio, viewportTopRatioInMonth } = timelineManager.viewportTopMonthIntersection;
    const currentIndex = month ? timelineManager.months.indexOf(month) : -1;
    if (!month || currentIndex < 0 || index > currentIndex) {
      return;
    }
    if (index < currentIndex || monthBottomViewportRatio < 1) {
      timelineManager.scrollBy(heightDelta);
    } else if (index === currentIndex) {
      const scrollTo = this.top + height * viewportTopRatioInMonth;
      timelineManager.scrollTo(scrollTo);
    }
  }

  get height() {
    return this.#height;
  }

  #indexHint = -1;

  /** Where this month is in the manager's months, found once and checked on every read. */
  get #index(): number {
    const months = this.timelineManager.months;
    if (months[this.#indexHint] !== this) {
      this.#indexHint = months.indexOf(this);
    }
    return this.#indexHint;
  }

  /**
   * Whether this month opens a display group: every month when grouping by month, the newest loaded
   * month of each year when grouping by year (in the display order), the first month for "all".
   * Day grouping draws a header per day instead.
   */
  get startsGroup(): boolean {
    const { grouping, months } = this.timelineManager;
    // FL-1410: the dates to check are a group of their own, whatever the grouping; its pages are one
    // group with one header (FL-1452)
    if (this.toCheck) {
      const at = this.#index;
      return at <= 0 || !months[at - 1].toCheck;
    }
    if (grouping === 'days') {
      return true;
    }
    const index = this.#index;
    if (index <= 0) {
      return true;
    }
    if (grouping === 'months') {
      const previous = months[index - 1].yearMonth;
      return previous.year !== this.yearMonth.year || previous.month !== this.yearMonth.month;
    }
    return grouping === 'years' && months[index - 1].yearMonth.year !== this.yearMonth.year;
  }

  /**
   * The space above this month's rows: a group header, or the gap between months of one group. When
   * a group's rows run on across months (All, and Years when not shown as cards; FL-143) that gap is
   * the row gap, so a month boundary inside the group leaves no seam.
   */
  get groupHeaderHeight(): number {
    const manager = this.timelineManager;
    if (this.startsGroup) {
      return manager.headerHeight;
    }
    return manager.continuousGroups && !manager.cells ? manager.justifiedLayoutOptions.spacing : manager.gap;
  }

  get top(): number {
    return this.#top + this.timelineManager.topSectionHeight;
  }

  #handleLoadError(error: unknown) {
    const _$t = get(t);
    handleError(error, _$t('errors.failed_to_load_assets'));
  }

  findTimelineDayForAsset(asset: TimelineAsset) {
    for (const group of this.timelineDays) {
      if (group.viewerAssets.some((viewerAsset) => viewerAsset.id === asset.id)) {
        return group;
      }
    }
  }

  findTimelineDayByDay(day: number) {
    return this.timelineDays.find((group) => group.day === day);
  }

  findAssetAbsolutePosition(assetId: string) {
    this.timelineManager.clearDeferredLayout(this);
    for (const group of this.timelineDays) {
      const viewerAsset = group.viewerAssets.find((viewAsset) => viewAsset.id === assetId);
      if (viewerAsset) {
        if (!viewerAsset.position) {
          console.warn('No position for asset');
          return;
        }
        return {
          top: this.top + group.top + viewerAsset.position.top + this.groupHeaderHeight,
          height: viewerAsset.position.height,
        };
      }
    }
  }

  *assetsIterator(options?: { startTimelineDay?: TimelineDay; startAsset?: TimelineAsset; direction?: Direction }) {
    const direction = options?.direction ?? 'earlier';
    let { startAsset } = options ?? {};
    const isEarlier = direction === 'earlier';
    let groupIndex = options?.startTimelineDay
      ? this.timelineDays.indexOf(options.startTimelineDay)
      : isEarlier
        ? 0
        : this.timelineDays.length - 1;

    while (groupIndex >= 0 && groupIndex < this.timelineDays.length) {
      const group = this.timelineDays[groupIndex];
      yield* group.assetsIterator({ startAsset, direction });
      startAsset = undefined;
      groupIndex += isEarlier ? 1 : -1;
    }
  }

  findAssetById(assetDescriptor: AssetDescriptor) {
    for (const asset of this.assetsIterator()) {
      if (asset.id === assetDescriptor.id) {
        return asset;
      }
    }
  }

  cancel() {
    this.cancelSync(false);
    this.loader?.cancel();
  }

  releaseAssets() {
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

/** The time bucket's columnar response as timeline assets, in the order the server sent them. */
export function* bucketTimelineAssets(bucketAssets: TimeBucketAssetResponseDto): Generator<TimelineAsset> {
  for (let i = 0; i < bucketAssets.id.length; i++) {
    const { localDateTime, fileCreatedAt } = getTimes(bucketAssets.fileCreatedAt[i], bucketAssets.localOffsetHours[i]);

    const timelineAsset: TimelineAsset = {
      city: bucketAssets.city?.[i] ?? null,
      country: bucketAssets.country?.[i] ?? null,
      duration: bucketAssets.duration[i],
      id: bucketAssets.id[i],
      visibility: bucketAssets.visibility[i],
      lockReason: bucketAssets.lockReason?.[i] ?? null,
      isFavorite: bucketAssets.isFavorite[i],
      isImage: bucketAssets.isImage[i],
      isTrashed: bucketAssets.isTrashed[i],
      isVideo: !bucketAssets.isImage[i],
      livePhotoVideoId: bucketAssets.livePhotoVideoId[i],
      localDateTime,
      createdAt: fromISODateTimeUTCToObject(bucketAssets.createdAt[i]),
      fileCreatedAt,
      ownerId: bucketAssets.ownerId[i],
      projectionType: bucketAssets.projectionType[i],
      ratio: bucketAssets.ratio[i],
      stack: bucketAssets.stack?.at(i)
        ? {
            id: bucketAssets.stack[i]![0],
            primaryAssetId: bucketAssets.id[i],
            assetCount: Number.parseInt(bucketAssets.stack[i]![1]),
          }
        : null,
      thumbhash: bucketAssets.thumbhash[i],
      people: null, // People are not included in the bucket assets
      rating: bucketAssets.rating?.[i] ?? null,
      isOffline: bucketAssets.isOffline?.[i] ?? false,
      originalFileName: bucketAssets.originalFileName?.[i] ?? null,
    };

    const latitude = bucketAssets.latitude?.[i];
    const longitude = bucketAssets.longitude?.[i];
    if (latitude !== undefined && latitude !== null && longitude !== undefined && longitude !== null) {
      timelineAsset.latitude = latitude;
      timelineAsset.longitude = longitude;
    }
    // FL-1838: an album made from a folder that shows each photo once: the versions behind this one
    const versionCount = bucketAssets.versionCount?.[i];
    if (versionCount && versionCount > 1) {
      timelineAsset.versionCount = versionCount;
    }
    // FL-936: the column is null on nearly every page, and then nothing is added to the asset
    const dateAccuracy = bucketAssets.dateAccuracy?.[i];
    if (dateAccuracy) {
      timelineAsset.dateAccuracy = dateAccuracyOf(dateAccuracy);
    }
    // FL-804: the column is null on pages with no AI credentials, and absent when metadata is withheld
    const aiContent = bucketAssets.aiContent?.[i];
    if (aiContent) {
      timelineAsset.aiContent = aiContent;
    }
    // The list view's columns (S-15), where the source sends them.
    if (bucketAssets.width) {
      timelineAsset.width = bucketAssets.width[i] ?? null;
      timelineAsset.height = bucketAssets.height?.[i] ?? null;
      timelineAsset.fileSizeInByte = bucketAssets.fileSizeInByte?.[i] ?? null;
    }
    yield timelineAsset;
  }
}
