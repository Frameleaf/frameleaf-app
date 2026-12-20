import {
  AssetLockReason,
  AssetOrder,
  AssetOrderBy,
  AssetTypeEnum,
  AssetVisibility,
  getAssetInfo,
  getTimeBuckets,
  getTimelineDatesToCheck,
  TimeBucketDateType,
  TimelineDatesToCheck,
  type AssetResponseDto,
  type TimeBucketsResponseDto,
} from '@frameleaf/sdk';
import { clamp, debounce, isEqual } from 'lodash-es';
import { t } from 'svelte-i18n';
import { SvelteSet } from 'svelte/reactivity';
import { get } from 'svelte/store';
import { LIVE_ADDITIONS_MAX_WAIT_MS, LIVE_ADDITIONS_QUIET_MS } from '$lib/constants';
import { revealsLocks, sessionAccess, trackSessionLockRefresh } from '$lib/frameleaf/session-access.svelte';
import { VirtualScrollManager } from '$lib/managers/VirtualScrollManager/VirtualScrollManager.svelte';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { eventManager } from '$lib/managers/event-manager.svelte';
import { GroupInsertionCache } from '$lib/managers/timeline-manager/group-insertion-cache.svelte';
import {
  batchFlow,
  leaveFlow,
  linkFlows,
  releaseFlowHolds,
} from '$lib/managers/timeline-manager/internal/flow-support.svelte';
import { updateTimelineMonthViewportProximity } from '$lib/managers/timeline-manager/internal/intersection-support.svelte';
import { updateGeometry } from '$lib/managers/timeline-manager/internal/layout-support.svelte';
import {
  clearOrderedPageCursors,
  loadFromTimeBuckets,
  loadOrderedPage,
  ORDERED_PAGE_SIZE,
  orderedPageYearMonth,
} from '$lib/managers/timeline-manager/internal/load-support.svelte';
import {
  findTimelineMonthForAsset as findTimelineMonthForAssetUtil,
  getAssetWithOffset,
  getTimelineMonthByDate,
  retrieveRange as retrieveRangeUtil,
} from '$lib/managers/timeline-manager/internal/search-support.svelte';
import { WebsocketSupport } from '$lib/managers/timeline-manager/internal/websocket-support.svelte';
import { userPreferencesManager } from '$lib/managers/user-preferences-manager.svelte';
import { CancellableTask } from '$lib/utils/cancellable-task';
import { readDatesToCheckIds } from '$lib/utils/dates-to-check';
import { handleError } from '$lib/utils/handle-error';
import {
  getOrderingDate,
  isAssetResponseDto,
  setDifference,
  toTimelineAsset,
  type TimelineDateTime,
  type TimelineYearMonth,
} from '$lib/utils/timeline-util';
import { TUNABLES } from '$lib/utils/tunables';
import { physicalTimelineHeight, toPhysicalScroll, toTimelineScroll } from './internal/scroll-range';
import { isMismatched, updateObject } from './internal/utils.svelte';
import { TimelineDay } from './timeline-day.svelte';
import { TimelineMonth } from './timeline-month.svelte';
import type {
  AssetDescriptor,
  DatesToCheck,
  Direction,
  MoveAsset,
  ScrubberMonth,
  TimelineAsset,
  TimelineGrouping,
  TimelineManagerOptions,
  TimelinePageKey,
  Viewport,
} from './types';

type ViewportTopMonthIntersection = {
  month: TimelineMonth | undefined;
  // Where viewport top intersects month (0 = month top, 1 = month bottom)
  viewportTopRatioInMonth: number;
  // Where month bottom is in viewport (0 = viewport top, 1 = viewport bottom)
  monthBottomViewportRatio: number;
};
/** Loads of one month a caller makes while live changes keep overtaking them, before it gives up. */
const SUPERSEDED_LOAD_ATTEMPTS = 3;

const {
  TIMELINE: { INTERSECTION_EXPAND_TOP, INTERSECTION_EXPAND_BOTTOM },
} = TUNABLES;

const dateTimeEqual = (a: TimelineDateTime, b: TimelineDateTime) =>
  a.year === b.year &&
  a.month === b.month &&
  a.day === b.day &&
  a.hour === b.hour &&
  a.minute === b.minute &&
  a.second === b.second &&
  a.millisecond === b.millisecond;

const stackEqual = (a: TimelineAsset['stack'], b: TimelineAsset['stack']) =>
  (a ?? null) === (b ?? null) ||
  (!!a && !!b && a.id === b.id && a.primaryAssetId === b.primaryAssetId && a.assetCount === b.assetCount);

type CalendarStructureSnapshot = {
  ownerId: string;
  localDateTime: TimelineDateTime;
  fileCreatedAt: TimelineDateTime;
  createdAt: TimelineDateTime;
  dateAccuracy?: TimelineAsset['dateAccuracy'];
  visibility: TimelineAsset['visibility'];
  lockReason?: TimelineAsset['lockReason'];
  isTrashed: boolean;
  isImage: boolean;
  isVideo: boolean;
  originalFileName?: TimelineAsset['originalFileName'];
  stack?: TimelineAsset['stack'];
};

const snapshotCalendarStructure = (asset: TimelineAsset): CalendarStructureSnapshot => ({
  ownerId: asset.ownerId,
  localDateTime: { ...asset.localDateTime },
  fileCreatedAt: { ...asset.fileCreatedAt },
  createdAt: { ...asset.createdAt },
  dateAccuracy: asset.dateAccuracy ?? null,
  visibility: asset.visibility,
  lockReason: asset.lockReason ?? null,
  isTrashed: asset.isTrashed,
  isImage: asset.isImage,
  isVideo: asset.isVideo,
  originalFileName: asset.originalFileName ?? null,
  stack: asset.stack ? { ...asset.stack } : null,
});

const hasCalendarStructureChanged = (before: CalendarStructureSnapshot, after: TimelineAsset) =>
  before.ownerId !== after.ownerId ||
  (before.dateAccuracy ?? null) !== (after.dateAccuracy ?? null) ||
  before.visibility !== after.visibility ||
  (after.lockReason !== undefined && (before.lockReason ?? null) !== (after.lockReason ?? null)) ||
  before.isTrashed !== after.isTrashed ||
  before.isImage !== after.isImage ||
  before.isVideo !== after.isVideo ||
  (before.originalFileName ?? null) !== (after.originalFileName ?? null) ||
  !dateTimeEqual(before.localDateTime, after.localDateTime) ||
  !dateTimeEqual(before.fileCreatedAt, after.fileCreatedAt) ||
  !dateTimeEqual(before.createdAt, after.createdAt) ||
  (after.stack !== undefined && !stackEqual(before.stack, after.stack));

const sameCalendarPageDays = (a: TimeBucketsResponseDto['days'], b: TimeBucketsResponseDto['days']) =>
  a === b ||
  (!!a &&
    !!b &&
    a.length === b.length &&
    a.every((entry, index) => entry.day === b[index].day && entry.count === b[index].count));

const sameCalendarPage = (a?: TimeBucketsResponseDto, b?: TimeBucketsResponseDto) =>
  !!a &&
  !!b &&
  a.timeBucket === b.timeBucket &&
  a.count === b.count &&
  a.page === b.page &&
  (a.after ?? null) === (b.after ?? null) &&
  a.firstAssetId === b.firstAssetId &&
  a.lastAssetId === b.lastAssetId &&
  sameCalendarPageDays(a.days, b.days);

const monthReuseKey = (viewId: string, toCheck: boolean) => (toCheck ? `toCheck:${viewId}` : viewId);

const pageKeyViewId = (yearMonth: TimelinePageKey) =>
  `${yearMonth.year}-${yearMonth.month}${yearMonth.page === undefined ? '' : `-${yearMonth.page}`}`;

export class TimelineManager extends VirtualScrollManager {
  override bottomSectionHeight = $state(60);

  override bodySectionHeight = $derived.by(() => {
    let height = 0;
    for (const month of this.months) {
      height += month.height;
    }
    return height;
  });

  assetCount = $derived.by(() => {
    let count = 0;
    for (const month of this.months) {
      count += month.assetsCount;
    }
    return count;
  });

  isInitialized = $state(false);
  isScrollingOnLoad = false;
  months: TimelineMonth[] = $state([]);
  #grouping: TimelineGrouping = $state('days');

  /** How the months are grouped for display; changing it lays every month out again. */
  get grouping(): TimelineGrouping {
    return this.#grouping;
  }

  set grouping(value: TimelineGrouping) {
    if (this.#grouping === value) {
      return;
    }
    this.#grouping = value;
    this.refreshLayout();
  }

  /**
   * FL-143: a group's rows run on from one month bucket into the next, as the prototype lays it out.
   * All (and Years when not shown as cards) over justified rows is one flow per group
   * (`TimelineLibrary.jsx` justifiedRows over `group.assets`); the Browse and Work cell grids are one
   * grid over the whole library (`App.jsx` `.media-grid`), or with `dayRows` one grid per month or
   * year group. Timeline month and day groups stay per month and per day.
   */
  get continuousGroups(): boolean {
    if (this.cells || this.continuousRows) {
      // FL-1398 "Group by": sections by month or year are one grid per group; by day, one per day.
      return !(this.dayRows && this.#grouping === 'days');
    }
    return this.fillRowWidth && (this.#grouping === 'years' || this.#grouping === 'all');
  }

  /** Flow bookkeeping for `internal/flow-support.svelte.ts` (FL-143). */
  flowDirty = new Set<TimelineMonth>();
  flowBatchDepth = 0;
  flowReconciling = false;
  /** While set, a month's new height leaves the scroll position alone; the flow compensates itself. */
  flowHoldsScroll = false;
  albumAssets: Set<string> = new SvelteSet();
  // Assets hidden in this view because they were just marked NSFW. The server
  // hides NSFW assets via a query-time filter (not the `visibility` enum), so a
  // subsequent `on_asset_update` websocket event would otherwise re-add them.
  // Tracking their ids lets isExcluded() keep them out until the next refresh.
  #nsfwHiddenAssetIds: Set<string> = new SvelteSet();
  scrubberMonths: ScrubberMonth[] = $state([]);
  scrubberTimelineHeight: number = $state(0);
  viewportTopMonthIntersection: ViewportTopMonthIntersection | undefined;
  limitedScroll = $derived(this.maxScrollPercent < 0.5);
  initTask = new CancellableTask(
    () => {
      this.isInitialized = true;
      if (this.#options.albumId || this.#options.personId) {
        return;
      }
      this.connect();
    },
    () => {
      this.disconnect();
      this.isInitialized = false;
    },
    () => void 0,
  );

  static #INIT_OPTIONS = {};
  #websocketSupport: WebsocketSupport | undefined;
  #options: TimelineManagerOptions = TimelineManager.#INIT_OPTIONS;
  /** The options last asked for: a load a newer request overtakes gives way to it (FL-33). */
  #requestedOptions: TimelineManagerOptions = TimelineManager.#INIT_OPTIONS;
  #removedListeners = new Set<(ids: string[]) => void>();
  #updatingViewportProximities = false;
  #activeProximityMonths = new Set<TimelineMonth>();
  #heightBatchDepth = 0;
  #heightBatchDirty = false;
  #scrollableElement: HTMLElement | undefined = $state();
  #scrollHeight: number | undefined;
  #scrollViewport = 0;
  #physicalScrollTop = $state(0);
  #unsubscribes: Array<() => void> = [];
  #loadedPages = new Set<TimelineMonth>();
  #pinnedPages = new Map<TimelineMonth, number>();

  #calendarPaged = $state(false);
  get calendarPaged() {
    return !this.ordered && this.#calendarPaged;
  }

  #releaseDistantPages(keep?: TimelineMonth) {
    for (const month of this.#loadedPages) {
      if (this.#loadedPages.size <= 8) {
        break;
      }
      if (
        month === keep ||
        month.isInOrNearViewport ||
        month.loader?.loading ||
        this.#pinnedPages.has(month) ||
        this.months.some(
          (other) => other.isInOrNearViewport && other.flowCarried.some((item) => item.day.timelineMonth === month),
        )
      ) {
        continue;
      }
      month.releaseAssets();
      for (const other of this.months) {
        if (other.flowLinkedTo === month) {
          other.flowLinkedTo = undefined;
        }
        other.flowCarried = other.flowCarried.filter((item) => item.day.timelineMonth !== month);
        other.flowTail = other.flowTail.filter((item) => item.day.timelineMonth !== month);
      }
      this.#loadedPages.delete(month);
    }
  }

  get showAssetOwners() {
    return userPreferencesManager.showAssetOwners;
  }

  setShowAssetOwners(value: boolean) {
    userPreferencesManager.showAssetOwners = value;
  }

  toggleShowAssetOwners() {
    userPreferencesManager.showAssetOwners = !userPreferencesManager.showAssetOwners;
  }

  constructor() {
    super();

    this.#unsubscribes.push(
      eventManager.on({
        AlbumAddAssets: ({ albumIds }) => {
          if (this.#requestedOptions.albumId && albumIds.includes(this.#requestedOptions.albumId)) {
            void this.refresh();
          }
        },
        AssetUpdate: (asset: AssetResponseDto) => {
          const timelineAsset = toTimelineAsset(asset);
          if (this.#options.albumId || this.#options.personId || this.#narrowedByServer) {
            this.#updateAssets([timelineAsset]);
          } else {
            this.upsertAssets([timelineAsset]);
          }
        },
        AssetsUnarchive: (assets) => this.upsertAssets(assets),
        AssetsMarkNsfw: (ids: string[]) => this.#handleMarkNsfw(ids),
        SessionLocked: () => {
          this.#summaryGeneration++;
          this.initTask.cancel();
          this.disconnect();
          this.isInitialized = false;
          this.#cancelMonthLoads();
          this.months = [];
          this.#activeProximityMonths.clear();
          this.#loadedPages.clear();
          this.albumAssets.clear();
        },
        SessionAccessChanged: () => void trackSessionLockRefresh(this.refresh()),
      }),
    );
  }

  /**
   * FL-1410: the photos in this view whose date cannot be right (the server's rule,
   * `utils/date-sanity.ts`): how many, and the years their dates claim. They are left out of the dated
   * order, the cards and the scrubber's years, and wait in one group at the end.
   */
  datesToCheck: DatesToCheck | undefined = $state();

  /**
   * FL-1452: how many photos in this view have a date that cannot be right, in any order. Headers say it
   * even where the timeline does not keep them apart (sorted by date added, name or rating).
   */
  datesToCheckCount = $state(0);

  /** FL-1452: the ids of this view's dates to check, read from the server, for Fix dates without a group. */
  readDatesToCheckIds() {
    return readDatesToCheckIds(this.#datesToCheckQuery);
  }

  /**
   * Whether the months held are for the options last asked for. Between a new request (a filter) and the
   * timeline taking it, the old months are still here (FL-1452: Fix dates must not act on them).
   */
  get settled() {
    return this.#requestedOptions === this.#options;
  }

  /** A timeline in capture-date order is where a wrong date would lead; upload dates and flat orders are not. */
  get #sortsByCaptureDate() {
    const { orderedBy, dateType, orderBy } = this.#options;
    return !orderedBy && dateType !== TimeBucketDateType.Added && orderBy !== AssetOrderBy.CreatedAt;
  }

  /**
   * Whether this timeline keeps the dates to check apart: one in capture-date order, unless the server
   * could not say which they are. Then every photo stays in the dated order, as before, sooner than
   * some go missing.
   */
  #datesToCheckApart = false;

  /** The view's options as the time buckets are asked: without the dates to check, where they are kept apart. */
  get #bucketOptions(): TimelineManagerOptions {
    return this.#datesToCheckApart ? { ...this.#options, datesToCheck: TimelineDatesToCheck.Exclude } : this.#options;
  }

  /** The view's filters and the viewer's key alone, as `GET /timeline/dates-to-check` takes them. */
  get #datesToCheckQuery() {
    const options = { ...this.#options };
    delete options.timelineAlbumId;
    delete options.deferInit;
    delete options.assetFilter;
    delete options.orderedBy;
    delete options.datesToCheck;
    return { ...authManager.params, ...options };
  }

  /**
   * The query the time buckets were asked with (the view's filters and the viewer's key), for a
   * request that must cover exactly the same assets — the curated Years and Months cards (FL-33).
   */
  get bucketQuery() {
    const options = { ...this.#bucketOptions };
    delete options.timelineAlbumId;
    delete options.deferInit;
    delete options.assetFilter;
    return { ...authManager.params, ...options };
  }

  override get scrollTop(): number {
    const height = this.#scrollHeight ?? this.totalViewerHeight;
    if (physicalTimelineHeight(height) === height) {
      return this.#scrollableElement?.scrollTop ?? 0;
    }
    return toTimelineScroll(
      this.#scrollableElement?.scrollTop ?? 0,
      height,
      this.#scrollHeight === undefined ? this.viewportHeight : this.#scrollViewport,
    );
  }

  get physicalViewerHeight() {
    return physicalTimelineHeight(this.totalViewerHeight);
  }

  get scrollOffset() {
    return this.visibleWindow.top - this.#physicalScrollTop;
  }

  override updateSlidingWindow() {
    const top = this.scrollTop;
    const wasCompressed =
      this.#scrollHeight !== undefined && physicalTimelineHeight(this.#scrollHeight) !== this.#scrollHeight;
    this.#scrollHeight = this.totalViewerHeight;
    this.#scrollViewport = this.viewportHeight;
    const physicalTop = toPhysicalScroll(top, this.#scrollHeight, this.#scrollViewport);
    if (
      (wasCompressed || this.physicalViewerHeight !== this.totalViewerHeight) &&
      this.#scrollableElement &&
      Math.abs(this.#scrollableElement.scrollTop - physicalTop) > 0.01
    ) {
      this.#scrollableElement.scrollTop = physicalTop;
    }
    this.#physicalScrollTop = this.#scrollableElement?.scrollTop ?? 0;
    super.updateSlidingWindow();
  }

  set scrollableElement(element: HTMLElement | undefined) {
    this.#scrollableElement = element;
    this.#scrollHeight = this.totalViewerHeight;
    this.#scrollViewport = this.viewportHeight;
    this.#physicalScrollTop = element?.scrollTop ?? 0;
  }

  scrollTo(top: number) {
    this.#scrollHeight = this.totalViewerHeight;
    this.#scrollViewport = this.viewportHeight;
    this.#scrollableElement?.scrollTo({
      top:
        this.physicalViewerHeight === this.totalViewerHeight
          ? top
          : toPhysicalScroll(top, this.#scrollHeight, this.#scrollViewport),
    });
    this.updateSlidingWindow();
  }

  scrollBy(y: number) {
    this.scrollTo(this.scrollTop + y);
  }

  async *assetsIterator(options?: {
    startTimelineMonth?: TimelineMonth;
    startTimelineDay?: TimelineDay;
    startAsset?: TimelineAsset;
    direction?: Direction;
  }) {
    const direction = options?.direction ?? 'earlier';
    let { startTimelineDay, startAsset } = options ?? {};
    for (const timelineMonth of this.timelineMonthIterator({
      direction,
      startTimelineMonth: options?.startTimelineMonth,
    })) {
      this.#pinnedPages.set(timelineMonth, (this.#pinnedPages.get(timelineMonth) ?? 0) + 1);
      try {
        await this.loadTimelineMonth(timelineMonth.yearMonth, { cancelable: false });
        yield* timelineMonth.assetsIterator({ startTimelineDay, startAsset, direction });
      } finally {
        const pins = (this.#pinnedPages.get(timelineMonth) ?? 1) - 1;
        if (pins) {
          this.#pinnedPages.set(timelineMonth, pins);
        } else {
          this.#pinnedPages.delete(timelineMonth);
        }
        this.#releaseDistantPages();
      }
      startTimelineDay = startAsset = undefined;
    }
  }

  *timelineMonthIterator(options?: { direction?: Direction; startTimelineMonth?: TimelineMonth }) {
    const isEarlier = options?.direction === 'earlier';
    let startIndex = options?.startTimelineMonth
      ? this.months.indexOf(options.startTimelineMonth)
      : isEarlier
        ? 0
        : this.months.length - 1;

    while (startIndex >= 0 && startIndex < this.months.length) {
      yield this.months[startIndex];
      startIndex += isEarlier ? 1 : -1;
    }
  }

  connect() {
    if (this.#websocketSupport) {
      throw new Error('TimelineManager already connected');
    }
    this.#websocketSupport = new WebsocketSupport(this);
    this.#websocketSupport.connectWebsocketEvents();
  }

  disconnect() {
    if (!this.#websocketSupport) {
      return;
    }
    this.#websocketSupport.disconnectWebsocketEvents();
    this.#websocketSupport = undefined;
  }

  #calculateMonthBottomViewportRatio(month: TimelineMonth | undefined) {
    if (!month) {
      return 0;
    }
    const windowHeight = this.visibleWindow.bottom - this.visibleWindow.top;
    const bottomOfMonth = month.top + month.height;
    const bottomOfMonthInViewport = bottomOfMonth - this.visibleWindow.top;
    return clamp(bottomOfMonthInViewport / windowHeight, 0, 1);
  }

  #calculateVewportTopRatioInMonth(month: TimelineMonth | undefined) {
    // A month whose tiles all run on into the next one (FL-143) can be 0 tall.
    if (!month || month.height <= 0) {
      return 0;
    }
    return clamp((this.visibleWindow.top - month.top) / month.height, 0, 1);
  }

  /**
   * The reader is at the start: above the photos, or at their very top. What arrives there belongs below
   * them, so nothing moves the page to keep a photo in place (FL-2127).
   */
  get isAtStart() {
    return this.scrollTop <= this.topSectionHeight;
  }

  get isHeightBatched() {
    return this.#heightBatchDepth > 0;
  }

  markHeightBatchDirty() {
    this.#heightBatchDirty = true;
  }

  /**
   * Batch height updates across many months so `#top` positions are recomputed in one O(M) pass
   * instead of O(M²) cascading shifts.
   */
  batchHeights(update: () => void) {
    const isOutermost = this.#heightBatchDepth === 0;
    const anchor = isOutermost ? this.viewportTopMonthIntersection : undefined;
    const anchorMonth = anchor?.month;
    const anchorIndex = anchorMonth ? this.months.indexOf(anchorMonth) : -1;
    const oldAnchorTop = anchorIndex >= 0 ? anchorMonth!.top : 0;
    const oldAnchorHeight = anchorIndex >= 0 ? anchorMonth!.height : 0;
    this.#heightBatchDepth++;
    try {
      update();
    } finally {
      this.#heightBatchDepth--;
    }
    if (isOutermost && this.#heightBatchDirty) {
      this.#heightBatchDirty = false;
      let top = 0;
      for (const [index, month] of this.months.entries()) {
        month.syncPosition(index, top);
        top += month.height;
      }
      if (
        anchor &&
        anchorMonth &&
        anchorIndex >= 0 &&
        !this.flowHoldsScroll &&
        !this.isAtStart &&
        this.months[anchorIndex] === anchorMonth
      ) {
        const deltaAbove = anchorMonth.top - oldAnchorTop;
        const deltaCurrent = anchorMonth.height - oldAnchorHeight;
        if (deltaAbove !== 0 || deltaCurrent !== 0) {
          if (anchor.monthBottomViewportRatio < 1) {
            this.scrollBy(deltaAbove + deltaCurrent);
          } else if (deltaCurrent !== 0) {
            this.scrollTo(anchorMonth.top + anchorMonth.height * anchor.viewportTopRatioInMonth);
          } else {
            this.scrollBy(deltaAbove);
          }
        }
      }
    }
  }

  override updateViewportProximities() {
    if (
      this.#updatingViewportProximities ||
      !this.isInitialized ||
      this.visibleWindow.bottom === this.visibleWindow.top
    ) {
      return;
    }
    this.#updatingViewportProximities = true;
    try {
      const months = this.months;
      const expandedTop = this.visibleWindow.top - INTERSECTION_EXPAND_TOP;

      // Binary search for the first month whose bottom reaches the expanded viewport top.
      let lo = 0;
      let hi = months.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        const candidate = months[mid];
        if (candidate.top + candidate.height < expandedTop) {
          lo = mid + 1;
        } else {
          hi = mid;
        }
      }

      const nextActive = new Set<TimelineMonth>();
      let firstInViewport: TimelineMonth | undefined;

      for (let i = lo; i < months.length; i++) {
        const month = months[i];
        if (month.top >= this.visibleWindow.bottom + INTERSECTION_EXPAND_BOTTOM) {
          break;
        }
        updateTimelineMonthViewportProximity(this, month);
        if (month.isInOrNearViewport) {
          nextActive.add(month);
          if (month.isLoaded) {
            for (const day of month.timelineDays) {
              day.updateAssetBoundaries();
            }
          }
          if (!firstInViewport && month.isInViewport) {
            firstInViewport = month;
          }
        }
      }

      for (const prevMonth of this.#activeProximityMonths) {
        if (nextActive.has(prevMonth)) {
          continue;
        }
        updateTimelineMonthViewportProximity(this, prevMonth);
        if (prevMonth.isInOrNearViewport) {
          nextActive.add(prevMonth);
          if (prevMonth.isLoaded) {
            for (const day of prevMonth.timelineDays) {
              day.updateAssetBoundaries();
            }
          }
        }
      }
      this.#activeProximityMonths = nextActive;

      if (!firstInViewport && nextActive.size > 0) {
        for (const candidate of nextActive) {
          if (candidate.isInViewport) {
            firstInViewport = candidate;
            break;
          }
        }
      }

      const viewportTopRatioInMonth = this.#calculateVewportTopRatioInMonth(firstInViewport);
      const monthBottomViewportRatio = this.#calculateMonthBottomViewportRatio(firstInViewport);
      const current = this.viewportTopMonthIntersection;
      if (
        current?.month !== firstInViewport ||
        current?.viewportTopRatioInMonth !== viewportTopRatioInMonth ||
        current?.monthBottomViewportRatio !== monthBottomViewportRatio
      ) {
        this.viewportTopMonthIntersection = {
          month: firstInViewport,
          monthBottomViewportRatio,
          viewportTopRatioInMonth,
        };
      }
    } finally {
      this.#updatingViewportProximities = false;
    }
    // A row that could not run on across a month boundary while that part of the timeline was on
    // screen runs on once it has scrolled away (FL-143).
    linkFlows(this);
  }

  clearDeferredLayout(month: TimelineMonth) {
    const hasDeferred = month.timelineDays.some((group) => group.deferredLayout);
    if (hasDeferred) {
      updateGeometry(this, month, { invalidateHeight: true, noDefer: true });
      for (const group of month.timelineDays) {
        group.deferredLayout = false;
      }
    }
  }

  /** FL-30 (S-15): the flat order the assets are laid out in, or undefined for the dated timeline. */
  get ordered() {
    return this.#options.orderedBy;
  }

  #projectionGeneration = 0;
  #summaryGeneration = 0;
  #assetMutationSequence = 0;
  #assetMutationRevisions = new Map<string, number>();
  #viewAccessRevision = sessionAccess.revision;
  #refreshPromise: Promise<void> | undefined;
  #refreshAgain = false;
  #inFlightSyncs = new Map<TimelineMonth, Promise<'completed' | 'aborted' | 'failed'>>();
  get projectionGeneration() {
    return this.#projectionGeneration;
  }
  get summaryGeneration() {
    return this.#summaryGeneration;
  }
  get assetMutationSequence() {
    return this.#assetMutationSequence;
  }
  wasAssetMutatedSince(id: string, sequence: number) {
    return (this.#assetMutationRevisions.get(id) ?? 0) > sequence;
  }
  #markAssetMutated(id: string) {
    this.#assetMutationRevisions.set(id, ++this.#assetMutationSequence);
  }
  invalidateLiveProjection() {
    this.#projectionGeneration++;
  }

  /**
   * Update the album membership owned by `month` and keep `this.albumAssets` accurate regardless
   * of the order concurrent page reconciliations complete in.
   */
  syncMonthAlbumAssets(month: TimelineMonth, nextIds: Set<string>) {
    const previousIds = month.albumAssetIds;
    month.albumAssetIds = nextIds;
    for (const id of nextIds) {
      this.albumAssets.add(id);
    }
    for (const id of previousIds) {
      if (!nextIds.has(id) && this.months.every((other) => other === month || !other.albumAssetIds.has(id))) {
        this.albumAssets.delete(id);
      }
    }
  }

  /** Drop album membership owned only by `month` when it is released or replaced. */
  releaseMonthAlbumAssets(month: TimelineMonth) {
    if (month.albumAssetIds.size === 0) {
      return;
    }
    const previousIds = month.albumAssetIds;
    month.albumAssetIds = new Set();
    for (const id of previousIds) {
      if (this.months.every((other) => other === month || !other.albumAssetIds.has(id))) {
        this.albumAssets.delete(id);
      }
    }
  }

  #commitRefreshedMonths(
    months: TimelineMonth[],
    previousMonths: TimelineMonth[],
    previousStartsGroup: Map<TimelineMonth, boolean>,
    refreshing: boolean,
    restoreScroll: () => void,
  ) {
    const reused = new Set(months.filter((month) => previousMonths.includes(month)));
    if (this.#options.orderedBy) {
      clearOrderedPageCursors(previousMonths);
    }
    this.months = months;
    for (const previous of previousMonths) {
      if (reused.has(previous)) {
        continue;
      }
      previous.cancelSync(true);
      previous.loader?.cancel();
      this.#inFlightSyncs.delete(previous);
      this.releaseMonthAlbumAssets(previous);
      leaveFlow(previous);
    }
    if (!refreshing || reused.size === 0) {
      this.albumAssets.clear();
    }
    for (const loaded of this.#loadedPages) {
      if (!reused.has(loaded)) {
        this.#loadedPages.delete(loaded);
      }
    }
    for (const active of this.#activeProximityMonths) {
      if (!reused.has(active)) {
        this.#activeProximityMonths.delete(active);
      }
    }
    for (const [index, month] of months.entries()) {
      if (!reused.has(month)) {
        continue;
      }
      if (month.flowLinkedTo && month.flowLinkedTo !== months[index - 1]) {
        leaveFlow(month);
        month.isHeightActual = false;
      }
      if (previousStartsGroup.get(month) !== month.startsGroup) {
        month.isHeightActual = false;
      }
    }
    this.#geometryNeedsInitialization = true;
    this.updateViewportGeometry(false);
    restoreScroll();
    for (const month of this.months) {
      if (month.isLoaded && month.needsSync && month.isInOrNearViewport) {
        void this.#syncTimelineMonth(month);
      }
    }
  }

  async #initializeTimelineMonths(signal: AbortSignal, refreshing = false) {
    const projection = this.#projectionGeneration;
    const summary = this.#summaryGeneration;
    const options = this.#requestedOptions;
    const revision = sessionAccess.revision;
    const order = this.#options.order;
    const readBuckets = () =>
      getTimeBuckets({
        ...authManager.params,
        ...this.#bucketOptions,
        ...(!this.ordered && { pageSize: ORDERED_PAGE_SIZE }),
      });
    // FL-1410: the dates to check: what the notice counts and names, and where the group reads them
    const readDatesToCheck = async () => {
      try {
        return await getTimelineDatesToCheck({ ...this.#datesToCheckQuery, pageSize: ORDERED_PAGE_SIZE });
      } catch {
        return null;
      }
    };
    this.#datesToCheckApart = this.#sortsByCaptureDate;
    // FL-1452: read in every order, for the count headers show; kept apart only in capture-date order
    let [timebuckets, toCheck] = await Promise.all([readBuckets(), readDatesToCheck()]);
    if (toCheck === null && this.#datesToCheckApart && options === this.#requestedOptions) {
      this.#datesToCheckApart = false;
      toCheck = null;
      timebuckets = await readBuckets();
    }

    // A load cancelled by newer options, or a session lock, must not replace what replaced it.
    if (
      signal.aborted ||
      revision !== sessionAccess.revision ||
      options !== this.#requestedOptions ||
      (refreshing ? summary !== this.#summaryGeneration : projection !== this.#projectionGeneration)
    ) {
      return;
    }

    this.#viewAccessRevision = revision;
    const top = refreshing ? this.scrollTop : undefined;
    // A refresh can rebuild unloaded months at estimated heights, so hold the month on screen rather than pixel offset.
    const anchor = refreshing && !this.isAtStart ? this.viewportTopMonthIntersection : undefined;
    const anchorKey = anchor?.month?.yearMonth;
    const restoreScroll = () => {
      const month = anchorKey && this.months.find((candidate) => isEqual(candidate.yearMonth, anchorKey));
      if (month && anchor) {
        this.scrollTo(month.top + month.height * anchor.viewportTopRatioInMonth);
      } else if (top !== undefined) {
        this.scrollTo(top);
      }
    };
    const previousMonths = this.months;
    const loadedByKey = new Map<string, TimelineMonth>();
    const previousStartsGroup = new Map<TimelineMonth, boolean>();
    if (refreshing) {
      for (const month of previousMonths) {
        if (month.isLoaded && !month.loader?.loading) {
          loadedByKey.set(monthReuseKey(month.viewId, month.toCheck), month);
          previousStartsGroup.set(month, month.startsGroup);
        }
      }
    }
    this.#nsfwHiddenAssetIds.clear();
    if (timebuckets.length > 0) {
      this.#calendarPaged = timebuckets.some((bucket) => bucket.page !== undefined);
    }
    // FL-1452: where they are kept apart only the server knows whether a new or changed date is right,
    // so every live change reads it again (a live upload dated 2031 never leads, even in an empty library)
    if (this.#datesToCheckApart && toCheck) {
      this.#calendarPaged = true;
    }
    this.datesToCheckCount = toCheck?.count ?? 0;

    if (this.#options.orderedBy) {
      // The same assets, counted by the buckets, paged in the flat order: one synthetic "month" per
      // page, in page order, so loading, layout, selection and the viewer work unchanged.
      const total = timebuckets.reduce((sum, bucket) => sum + bucket.count, 0);
      const pages = Math.ceil(total / ORDERED_PAGE_SIZE);
      const months = Array.from({ length: pages }, (_, page) => {
        const yearMonth = orderedPageYearMonth(page);
        const count = Math.min(ORDERED_PAGE_SIZE, total - page * ORDERED_PAGE_SIZE);
        const existing = loadedByKey.get(monthReuseKey(pageKeyViewId(yearMonth), false));
        if (existing?.isInOrNearViewport) {
          existing.cancelSync(true);
          this.#inFlightSyncs.delete(existing);
          existing.updateCalendarPage(undefined, count);
          existing.needsSync = true;
          return existing;
        }
        return new TimelineMonth(this, yearMonth, count, false, this.#options.order, this.#options.dateType, '');
      });
      this.datesToCheck = undefined;
      this.#commitRefreshedMonths(months, previousMonths, previousStartsGroup, refreshing, restoreScroll);
      return;
    }

    const resolveMonth = (
      yearMonth: TimelinePageKey,
      count: number,
      calendarPage: TimeBucketsResponseDto | undefined,
      toCheckGroup: boolean,
      title?: string,
    ) => {
      const existing = loadedByKey.get(monthReuseKey(pageKeyViewId(yearMonth), toCheckGroup));
      if (existing) {
        const unchanged =
          !existing.needsSync &&
          !this.#options.timelineAlbumId &&
          sameCalendarPage(existing.calendarPage, calendarPage) &&
          existing.assetsCount === count;
        if (unchanged) {
          return existing;
        }
        if (existing.isInOrNearViewport) {
          existing.cancelSync(true);
          this.#inFlightSyncs.delete(existing);
          existing.updateCalendarPage(calendarPage, count);
          existing.needsSync = true;
          return existing;
        }
      }
      const created = new TimelineMonth(
        this,
        yearMonth,
        count,
        false,
        this.#options.order,
        this.#options.dateType,
        title,
        calendarPage,
      );
      if (toCheckGroup) {
        created.toCheck = true;
      }
      return created;
    };

    const months = timebuckets.map((timeBucket) => {
      const date = new Date(timeBucket.timeBucket);
      const calendarPage = timeBucket.page === undefined ? undefined : timeBucket;
      const yearMonth: TimelinePageKey = {
        year: date.getUTCFullYear(),
        month: date.getUTCMonth() + 1,
        ...(calendarPage?.page !== undefined && { page: calendarPage.page }),
      };
      return resolveMonth(yearMonth, timeBucket.count, calendarPage, false);
    });
    const toCheckPages = (this.#datesToCheckApart && toCheck?.pages) || [];
    if (toCheckPages.length > 0) {
      // One group after every dated month, whichever way the timeline runs, held as the pages of one
      // month (FL-1452): each is read and released on its own, as a calendar month's pages are. Its key
      // is no calendar month (no date has a year 0 or 10000): it sorts past the last real one.
      const key = order === AssetOrder.Asc ? { year: 10_000, month: 1 } : { year: 0, month: 1 };
      const title = get(t)('frameleaf_library_dates_to_check');
      for (const [index, page] of toCheckPages.entries()) {
        months.push(resolveMonth({ ...key, page: index }, page.count, page, true, title));
      }
    }
    this.datesToCheck = toCheck && toCheckPages.length > 0 ? { count: toCheck.count, years: toCheck.years } : undefined;
    this.#commitRefreshedMonths(months, previousMonths, previousStartsGroup, refreshing, restoreScroll);
  }

  async updateOptions(options: TimelineManagerOptions) {
    if (options.deferInit) {
      return;
    }
    if (this.#requestedOptions !== TimelineManager.#INIT_OPTIONS && isEqual(this.#requestedOptions, options)) {
      return;
    }

    // A page can ask twice before the first load starts (its own options, then the query a link
    // restored): the latest request wins, and an overtaken one gives way instead of loading.
    this.#requestedOptions = options;
    const overtaken = () => this.#requestedOptions !== options;
    this.suspendTransitions = true;
    try {
      await this.initTask.reset();
      if (overtaken()) {
        return;
      }
      await this.#init(options);
      if (overtaken()) {
        return;
      }
      this.updateViewportGeometry(false);
      this.#createScrubberMonths();
    } finally {
      if (!overtaken()) {
        this.suspendTransitions = false;
      }
    }
  }

  async refresh() {
    const options = this.#requestedOptions;
    if (options === TimelineManager.#INIT_OPTIONS || options.deferInit) {
      return;
    }
    if (this.#viewAccessRevision !== sessionAccess.revision) {
      this.#summaryGeneration++;
      this.initTask.cancel();
      this.disconnect();
      this.isInitialized = false;
      this.#cancelMonthLoads();
      this.months = [];
      this.#activeProximityMonths.clear();
      this.#loadedPages.clear();
      this.albumAssets.clear();
    }
    if (!this.isInitialized) {
      if (this.initTask.loading) {
        await this.initTask.waitUntilCompletion();
      } else {
        await this.initTask.reset();
        if (options !== this.#requestedOptions) {
          return;
        }
        await this.#init(options);
        if (this.isInitialized && options === this.#requestedOptions) {
          this.updateViewportGeometry(false);
          this.#createScrubberMonths();
        }
        return;
      }
      if (!this.isInitialized || options !== this.#requestedOptions) {
        return;
      }
    }
    if (this.#refreshPromise) {
      this.#refreshAgain = true;
      return this.#refreshPromise;
    }
    const revision = sessionAccess.revision;
    const current = () => options === this.#requestedOptions && revision === sessionAccess.revision;
    this.suspendTransitions = true;
    this.#refreshPromise = this.#initializeTimelineMonths(new AbortController().signal, true)
      .then(() => {
        if (current()) {
          this.#createScrubberMonths();
        }
      })
      .catch((error: unknown) => {
        if (current()) {
          handleError(error, get(t)('errors.failed_to_load_assets'));
        }
      })
      .finally(() => {
        this.#refreshPromise = undefined;
        if (current()) {
          this.suspendTransitions = false;
        }
        const again = this.#refreshAgain;
        this.#refreshAgain = false;
        if (again) {
          void this.refresh();
        }
      });
    return this.#refreshPromise;
  }

  /** Months about to be replaced stop reading: their answers are discarded anyway. A waited-on load keeps going. */
  #cancelMonthLoads() {
    for (const month of this.months) {
      month.cancelSync(true);
      this.#inFlightSyncs.delete(month);
      if (month.loader?.loading) {
        month.cancel();
      }
    }
  }

  async #init(options: TimelineManagerOptions) {
    this.disconnect();
    this.isInitialized = false;
    this.#cancelMonthLoads();
    this.months = [];
    this.#activeProximityMonths.clear();
    this.#loadedPages.clear();
    this.#assetMutationRevisions.clear();
    this.albumAssets.clear();
    // The server re-applies its NSFW filter on reload, so drop the locally
    // tracked ids to avoid hiding assets that may since have been marked safe.
    this.#nsfwHiddenAssetIds.clear();
    await this.initTask.execute(async (signal) => {
      this.#options = options;
      await this.#initializeTimelineMonths(signal);
    }, true);
  }

  public override destroy() {
    this.#requestedOptions = TimelineManager.#INIT_OPTIONS;
    this.invalidateLiveProjection();
    this.#refreshWhenQuiet.cancel();
    this.initTask.cancel();
    for (const month of this.months) {
      month.loader?.cancelToken?.abort();
      month.cancelSync(true);
      month.cancel();
    }
    this.months = [];
    this.#activeProximityMonths.clear();
    this.#loadedPages.clear();
    this.#pinnedPages.clear();
    this.#inFlightSyncs.clear();
    this.#assetMutationRevisions.clear();
    this.albumAssets.clear();
    this.disconnect();
    this.isInitialized = false;

    for (const unsubscribe of this.#unsubscribes) {
      unsubscribe();
    }

    super.destroy();
  }

  async updateViewport(viewport: Viewport) {
    if (viewport.height === 0 && viewport.width === 0) {
      return;
    }

    if (this.viewportHeight === viewport.height && this.viewportWidth === viewport.width) {
      return;
    }

    if (!this.initTask.executed) {
      await (this.initTask.loading ? this.initTask.waitUntilCompletion() : this.#init(this.#requestedOptions));
    }

    this.setViewportSize(viewport.width, viewport.height);
  }

  #geometryNeedsInitialization = false;

  protected override updateViewportGeometry(changedWidth: boolean) {
    if (!this.isInitialized || this.hasEmptyViewport) {
      return;
    }
    if (changedWidth) {
      releaseFlowHolds(this);
    }
    if (this.#geometryNeedsInitialization) {
      // Initialize positions once instead of shifting all following pages for each new height.
      batchFlow(this, () => {
        let top = 0;
        for (const [index, month] of this.months.entries()) {
          if (month.isLoaded && month.isHeightActual && !changedWidth) {
            month.syncPosition(index, top);
          } else {
            month.initializeGeometry(index, top);
          }
          top += month.height;
        }
      });
      this.#geometryNeedsInitialization = false;
    } else {
      batchFlow(this, () => {
        this.batchHeights(() => {
          for (const month of this.months) {
            updateGeometry(this, month, { invalidateHeight: changedWidth });
          }
        });
      });
    }
    this.updateViewportProximities();
    if (changedWidth) {
      this.#createScrubberMonths();
    }
  }

  #createScrubberMonths() {
    // A flat order has no dates to scrub through.
    const summaries: ScrubberMonth[] = [];
    for (const month of this.ordered ? [] : this.months) {
      const previous = summaries.at(-1);
      if (previous?.year === month.yearMonth.year && previous.month === month.yearMonth.month) {
        previous.assetCount += month.assetsCount;
        previous.height += month.height;
      } else {
        summaries.push({
          assetCount: month.assetsCount,
          year: month.yearMonth.year,
          month: month.yearMonth.month,
          title: month.title,
          height: month.height,
          ...(month.toCheck && { toCheck: true }),
        });
      }
    }
    this.scrubberMonths = summaries;
    this.scrubberTimelineHeight = this.totalViewerHeight;
  }

  /**
   * Reconcile an already-loaded month's assets from the server in the background without ever
   * flipping `isLoaded` to false or unmounting existing tiles.
   */
  async #syncTimelineMonth(timelineMonth: TimelineMonth, cancelable = true): Promise<void> {
    const startOptions = this.#requestedOptions;
    const startRevision = sessionAccess.revision;
    const isStillCurrent = () =>
      this.#requestedOptions === startOptions &&
      sessionAccess.revision === startRevision &&
      this.months.includes(timelineMonth);

    timelineMonth.addSyncWaiter(cancelable);
    try {
      for (let followAttempt = 0; timelineMonth.needsSync && isStillCurrent(); followAttempt++) {
        const existing = this.#inFlightSyncs.get(timelineMonth);
        if (existing) {
          const outcome = await existing;
          // A noncancelable waiter that joined an aborted sync follows any replacement or retries cleanly.
          if (cancelable || outcome !== 'aborted' || followAttempt + 1 >= SUPERSEDED_LOAD_ATTEMPTS) {
            return;
          }
          continue;
        }
        const run = (async (): Promise<'completed' | 'aborted' | 'failed'> => {
          for (let attempt = 1; ; attempt++) {
            if (!timelineMonth.needsSync || !isStillCurrent()) {
              return 'completed';
            }
            const signal = timelineMonth.startSync();
            try {
              const result = this.#options.orderedBy
                ? await loadOrderedPage(timelineMonth, this.months, this.#options, signal, { reconcile: true })
                : await loadFromTimeBuckets(this, timelineMonth, this.#bucketOptions, signal, { reconcile: true });
              if (signal.aborted) {
                return 'aborted';
              }
              if (!isStillCurrent()) {
                return 'completed';
              }
              timelineMonth.needsSync = false;
              if (result.changed) {
                batchFlow(this, () => {
                  this.batchHeights(() => {
                    updateGeometry(this, timelineMonth, { invalidateHeight: true });
                  });
                });
              }
              this.#createScrubberMonths();
              this.updateViewportProximities();
              if (timelineMonth.calendarPage || this.ordered) {
                this.#loadedPages.delete(timelineMonth);
                this.#loadedPages.add(timelineMonth);
                this.#releaseDistantPages(timelineMonth);
              }
              return 'completed';
            } catch (error: unknown) {
              const isAbort = error instanceof DOMException && error.name === 'AbortError';
              if (!isAbort) {
                if (this.months.includes(timelineMonth)) {
                  handleError(error, get(t)('errors.failed_to_load_assets'));
                }
                return 'failed';
              }
              if (signal.aborted) {
                return 'aborted';
              }
              const wanted =
                timelineMonth.needsSync && isStillCurrent() && (!cancelable || timelineMonth.isInOrNearViewport);
              if (!wanted || attempt >= SUPERSEDED_LOAD_ATTEMPTS) {
                return 'failed';
              }
            } finally {
              timelineMonth.finishSync(signal);
            }
          }
        })();
        this.#inFlightSyncs.set(timelineMonth, run);
        let outcome: 'completed' | 'aborted' | 'failed';
        try {
          outcome = await run;
        } finally {
          if (this.#inFlightSyncs.get(timelineMonth) === run) {
            this.#inFlightSyncs.delete(timelineMonth);
          }
        }
        // When a refresh force-cancels this sync to replace it on the same still-registered month,
        // a noncancelable starter follows the replacement before returning.
        if (cancelable || outcome !== 'aborted' || followAttempt + 1 >= SUPERSEDED_LOAD_ATTEMPTS) {
          return;
        }
      }
    } finally {
      timelineMonth.removeSyncWaiter(cancelable);
    }
  }

  async loadTimelineMonth(yearMonth: TimelinePageKey, options?: { cancelable: boolean }): Promise<void> {
    const cancelable = options?.cancelable ?? true;
    const timelineMonth = getTimelineMonthByDate(this, yearMonth);
    if (!timelineMonth) {
      return;
    }

    for (let attempt = 1; ; attempt++) {
      if (timelineMonth.loader?.executed) {
        if (timelineMonth.needsSync) {
          await this.#syncTimelineMonth(timelineMonth, cancelable);
        }
        if (timelineMonth.calendarPage || this.ordered) {
          this.#loadedPages.delete(timelineMonth);
          this.#loadedPages.add(timelineMonth);
        }
        return;
      }
      const executionStatus = await timelineMonth.loader?.execute(async (signal: AbortSignal) => {
        await (this.#options.orderedBy
          ? loadOrderedPage(timelineMonth, this.months, this.#options, signal)
          : loadFromTimeBuckets(this, timelineMonth, this.#bucketOptions, signal));
      }, cancelable);
      if (executionStatus === 'LOADED' && this.months.includes(timelineMonth)) {
        updateGeometry(this, timelineMonth, { invalidateHeight: false });
        this.#createScrubberMonths();
        this.updateViewportProximities();
        if (timelineMonth.calendarPage || this.ordered) {
          this.#loadedPages.delete(timelineMonth);
          this.#loadedPages.add(timelineMonth);
          this.#releaseDistantPages(timelineMonth);
        }
        return;
      }
      if (executionStatus !== 'CANCELED') {
        return;
      }
      // Live changes kept overtaking the load, or another caller's load was cancelled. Ask again while
      // the month is still wanted: a caller that waits for it (not cancellable), or a month in view.
      const wanted = this.months.includes(timelineMonth) && (!cancelable || timelineMonth.isInOrNearViewport);
      if (!wanted) {
        return;
      }
      if (attempt >= SUPERSEDED_LOAD_ATTEMPTS) {
        if (!cancelable) {
          throw new Error(`Could not load timeline month ${timelineMonth.viewId}: live changes kept overtaking it`);
        }
        return;
      }
    }
  }

  upsertAssets(assets: TimelineAsset[]) {
    if (this.calendarPaged && assets.length > 0) {
      this.#refreshPagedAssets(assets);
      return;
    }
    const notUpdated = this.#updateAssets(assets);
    // A flat order only learns where a new item belongs from the server, on the next load.
    if (this.ordered) {
      return;
    }
    const notExcluded = notUpdated.filter((asset) => !this.isExcluded(asset));
    this.addAssetsUpsertSegments([...notExcluded]);
  }

  upsertAssetsFromLiveEvent(assets: TimelineAsset[]) {
    this.invalidateLiveProjection();
    if (this.calendarPaged && assets.length > 0) {
      this.#refreshPagedAssets(assets);
      return;
    }
    const notUpdated = this.#updateAssets(assets);
    if (this.ordered) {
      return;
    }
    const insertable = notUpdated.filter((asset) => this.canInsertAssetFromLiveEvent(asset));
    this.addAssetsUpsertSegments(insertable);
  }

  #refreshPagedAssets(assets: TimelineAsset[]) {
    this.invalidateLiveProjection();
    const incomingById = new Map<string, TimelineAsset>(assets.map((asset) => [asset.id, asset]));
    const lockedView = this.#options.visibility === AssetVisibility.Locked;
    const serverScoped =
      this.#narrowedByServer ||
      !!this.#options.albumId ||
      !!this.#options.personId ||
      !!this.#options.timelineAlbumId ||
      !!this.#options.bestPhotos;
    let accessOrExclusionOnScreen = false;
    let structuralOnScreen = false;
    const dirtyAssetIds = new Set<string>();
    // Retain unaffected tiles while reading new boundaries; access/exclusion changes remove the tile
    // immediately and re-authorize, while authorized metadata/date/stack updates stay visible and
    // reconcile through the coalesced refresh without vanishing first.
    const result = this.#runAssetCallbackInPlace(new Set(incomingById.keys()), (existing) => {
      const incoming = incomingById.get(existing.id);
      if (
        !incoming ||
        lockedView ||
        this.isExcluded(incoming) ||
        (this.#options.userId && incoming.ownerId !== this.#options.userId)
      ) {
        accessOrExclusionOnScreen = true;
        return { remove: true };
      }
      if (serverScoped || hasCalendarStructureChanged(existing, incoming)) {
        structuralOnScreen = true;
        dirtyAssetIds.add(existing.id);
      }
      updateObject(existing, incoming);
    });
    for (const id of dirtyAssetIds) {
      const month = result.updatedMonths.get(id);
      if (month) {
        month.needsSync = true;
      }
    }
    const excluded = assets.filter((asset) => this.isExcluded(asset)).map(({ id }) => id);
    const immediateRefresh = accessOrExclusionOnScreen || excluded.length > 0;
    if (immediateRefresh) {
      this.#summaryGeneration++;
    }
    if (excluded.length > 0) {
      for (const listener of this.#removedListeners) {
        listener(excluded);
      }
    }
    if (immediateRefresh) {
      this.#refreshWhenQuiet.cancel();
      void this.refresh();
    } else if (structuralOnScreen || result.notUpdated.size > 0) {
      this.#refreshWhenQuiet();
    }
  }

  /**
   * New items only (an upload in progress): one reload at once, so the first photos show without a wait
   * (FL-2127), then one once they stop arriving, not one per photo.
   * ponytail: a time window, not the upload queue, so imports from other devices settle the same way;
   * maxWait keeps a long import showing progress.
   */
  #refreshWhenQuiet = debounce(() => void this.refresh(), LIVE_ADDITIONS_QUIET_MS, {
    leading: true,
    maxWait: LIVE_ADDITIONS_MAX_WAIT_MS,
  });

  async findTimelineMonthForAsset(asset: AssetDescriptor | AssetResponseDto) {
    if (!this.isInitialized) {
      await this.initTask.waitUntilExecution();
    }

    const { id } = asset;
    let { timelineMonth } = findTimelineMonthForAssetUtil(this, id) ?? {};
    if (timelineMonth) {
      return timelineMonth;
    }

    if (this.calendarPaged || this.ordered) {
      const options = this.#requestedOptions;
      const revision = sessionAccess.revision;
      const overtaken = () => options !== this.#requestedOptions || revision !== sessionAccess.revision;
      for (let attempt = 0; attempt < 2; attempt++) {
        const months = this.months;
        const [page] = await getTimeBuckets({
          ...authManager.params,
          ...this.#bucketOptions,
          pageSize: ORDERED_PAGE_SIZE,
          locateAssetId: id,
          ...(this.ordered && { sort: this.ordered }),
        });
        if (overtaken()) {
          return;
        }
        if (!page) {
          // FL-1410: not in the dated order; it may be waiting among the dates to check (FL-1452: on one
          // of their pages, read until it is found)
          for (const toCheck of months) {
            if (!toCheck.toCheck) {
              continue;
            }
            if (months !== this.months) {
              return;
            }
            await this.loadTimelineMonth(toCheck.yearMonth, { cancelable: false });
            if (overtaken()) {
              return;
            }
            if (toCheck.findAssetById({ id })) {
              return toCheck;
            }
          }
          return;
        }
        if (months !== this.months) {
          continue;
        }
        timelineMonth = this.ordered
          ? months[page.page ?? -1]
          : months.find(
              (month) =>
                !month.toCheck &&
                month.calendarPage?.timeBucket === page.timeBucket &&
                month.calendarPage.page === page.page,
            );
        if (
          !timelineMonth ||
          (!this.ordered &&
            (timelineMonth.calendarPage?.firstAssetId !== page.firstAssetId ||
              timelineMonth.calendarPage?.lastAssetId !== page.lastAssetId))
        ) {
          await this.refresh();
          if (overtaken()) {
            return;
          }
          continue;
        }
        await this.loadTimelineMonth(timelineMonth.yearMonth, { cancelable: false });
        if (overtaken()) {
          return;
        }
        if (months !== this.months) {
          continue;
        }
        if (timelineMonth.findAssetById({ id })) {
          return timelineMonth;
        }
        if (!this.ordered || attempt === 1) {
          return;
        }
        await this.refresh();
        if (overtaken()) {
          return;
        }
      }
      return;
    }

    const response = isAssetResponseDto(asset)
      ? asset
      : await getAssetInfo({ ...authManager.params, id }).catch(() => null);
    if (!response) {
      return;
    }

    const timelineAsset = toTimelineAsset(response);
    if (this.isExcluded(timelineAsset)) {
      return;
    }

    timelineMonth = await this.#loadTimelineMonthAtTime(
      getOrderingDate(timelineAsset, this.#options.dateType || TimeBucketDateType.Taken),
      { cancelable: false },
    );
    if (timelineMonth?.findAssetById({ id })) {
      return timelineMonth;
    }
  }

  async #loadTimelineMonthAtTime(yearMonth: TimelineYearMonth, options?: { cancelable: boolean }) {
    await this.loadTimelineMonth(yearMonth, options);
    return getTimelineMonthByDate(this, yearMonth);
  }

  getTimelineMonthByAssetId(assetId: string) {
    const timelineMonthInfo = findTimelineMonthForAssetUtil(this, assetId);
    return timelineMonthInfo?.timelineMonth;
  }

  // note: the `index` input is expected to be in the range [0, assetCount). This
  // value can be passed to make the method deterministic, which is mainly useful
  // for testing.
  async getRandomAsset(index?: number): Promise<TimelineAsset | undefined> {
    let offset = index ?? Math.floor(Math.random() * this.assetCount);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset >= this.assetCount) {
      return;
    }
    for (const month of this.months) {
      const count = month.assetsCount;
      if (offset >= count) {
        offset -= count;
        continue;
      }
      await this.loadTimelineMonth(month.yearMonth, { cancelable: false });
      // A reset can replace the timeline while the month is loading.
      if (!this.months.includes(month)) {
        return;
      }
      for (const day of month.timelineDays) {
        if (offset < day.viewerAssets.length) {
          return day.viewerAssets[offset]?.asset;
        }
        offset -= day.viewerAssets.length;
      }
      return;
    }
  }

  /**
   * Executes callback on assets, handling moves between groups and removals due to filter criteria.
   */
  update(ids: string[], callback: (asset: TimelineAsset) => void) {
    return this.#runAssetCallback(new Set(ids), callback);
  }

  removeAssets(ids: string[]) {
    this.invalidateLiveProjection();
    if (ids.length > 0) {
      this.#summaryGeneration++;
    }
    const result = this.#runAssetCallback(new Set(ids), () => ({ remove: true }));
    if (ids.length > 0) {
      for (const listener of this.#removedListeners) {
        listener(ids);
      }
    }
    return [...result.notUpdated];
  }

  /**
   * Hear about assets leaving this timeline, whatever removed them: a bulk action, a trash or delete
   * on another device (the live events), or a lock (FL-33). Every id asked for is passed on, loaded
   * or not, so a selection can drop an item whose month is not loaded here.
   */
  onRemoved(listener: (ids: string[]) => void) {
    this.#removedListeners.add(listener);
    return () => {
      this.#removedListeners.delete(listener);
    };
  }

  /**
   * Whether an item whose lock just changed still belongs in this view (FL-34). A newly locked item
   * stays in the Locked view and in every ordinary view of an unlocked session, which reveals the
   * owner's marks (FL-195); a newly unlocked item leaves the Locked view only.
   */
  keepsAfterLockChange(locked: boolean): boolean {
    const isLockedView = this.#options.visibility === AssetVisibility.Locked;
    return locked ? isLockedView || revealsLocks(this.#options) : !isLockedView;
  }

  // Marking an item sensitive locks it (FL-34), so every view drops it except the Locked view, which
  // is where it now lives, and an unlocked session's ordinary views, which reveal the owner's marks
  // (FL-195): there it stays, badged as sensitive, exactly as the server returns it on the next load.
  #handleMarkNsfw(ids: string[]) {
    if (this.#options.visibility === AssetVisibility.Locked) {
      return;
    }
    if (revealsLocks(this.#options)) {
      this.update(ids, (asset) => {
        asset.visibility = AssetVisibility.Locked;
        asset.lockReason = AssetLockReason.Marked;
      });
      return;
    }
    for (const id of ids) {
      this.#nsfwHiddenAssetIds.add(id);
    }
    this.removeAssets(ids);
  }

  /**
   * Adds assets to existing segments, creating new segments as needed.
   *
   * This is an internal method that assumes the provided assets are not already
   * present in the timeline. For updating existing assets, use updateAssetOperation().
   */
  protected addAssetsUpsertSegments(assets: TimelineAsset[]) {
    if (assets.length === 0 || this.ordered) {
      return;
    }
    const context = new GroupInsertionCache();
    const monthCount = this.months.length;
    const monthLookup = assets.length > 1 ? new Map<string, TimelineMonth>() : undefined;
    if (monthLookup) {
      for (const month of this.months) {
        const { year, month: calendarMonth } = month.yearMonth;
        const key = `${year}/${calendarMonth}`;
        // Preserve the first strict calendar match; NaN never matches itself.
        if (!Number.isNaN(year) && !Number.isNaN(calendarMonth) && !monthLookup.has(key)) {
          monthLookup.set(key, month);
        }
      }
    }
    for (const asset of assets) {
      const dateTime = getOrderingDate(asset, this.#options.dateType || TimeBucketDateType.Taken);
      const key = `${dateTime.year}/${dateTime.month}`;
      let month = monthLookup ? monthLookup.get(key) : getTimelineMonthByDate(this, dateTime);
      if (!month) {
        month = new TimelineMonth(this, dateTime, 1, true, this.#options.order, this.#options.dateType);
        this.months.push(month);
        monthLookup?.set(key, month);
      }
      month.addTimelineAsset(asset, context);
    }
    if (this.months.length !== monthCount) {
      this.postCreateSegments();
    }
    this.postUpsert(context);
  }

  #updateAssets(assets: TimelineAsset[]) {
    const cache = new Map<string, TimelineAsset>(assets.map((asset) => [asset.id, asset]));
    const idsToUpdate = new Set(cache.keys());
    const result = this.#runAssetCallback(idsToUpdate, (asset) => void updateObject(asset, cache.get(asset.id)));
    const notUpdated: TimelineAsset[] = Array.from(result.notUpdated, (assetId) => cache.get(assetId)!);
    return notUpdated;
  }

  #runAssetCallback(ids: Set<string>, callback: (asset: TimelineAsset) => void | { remove?: boolean }) {
    if (ids.size === 0) {
      return { updated: new Set<string>(), notUpdated: ids, changedGeometry: false };
    }
    if (this.calendarPaged) {
      let changedPage = this.#narrowedByServer || this.#options.visibility === AssetVisibility.Locked;
      const dirtyAssetIds = new Set<string>();
      const result = this.#runAssetCallbackInPlace(ids, (asset) => {
        // Favorite/rating edits cannot reorder calendar pages; other structural edits refresh boundaries.
        const before = snapshotCalendarStructure(asset);
        const outcome = callback(asset);
        const structural =
          !!outcome?.remove || !this.canInsertAssetFromLiveEvent(asset) || hasCalendarStructureChanged(before, asset);
        if (structural || this.#narrowedByServer || this.#options.visibility === AssetVisibility.Locked) {
          dirtyAssetIds.add(asset.id);
        }
        changedPage ||= structural;
        return outcome;
      });
      for (const id of dirtyAssetIds) {
        const month = result.updatedMonths.get(id);
        if (month?.loader?.executed) {
          month.needsSync = true;
        }
      }
      this.invalidateLiveProjection();
      if (changedPage || result.notUpdated.size > 0) {
        this.#summaryGeneration++;
        void this.refresh();
      }
      return result;
    }
    this.#summaryGeneration++;
    clearOrderedPageCursors(this.months);
    if (this.#options.orderedBy === 'rating') {
      // Ordered by rating, a new rating moves the item: the pages are read again in the new order.
      let reordered = false;
      const result = this.#runAssetCallbackInPlace(ids, (asset) => {
        const before = asset.rating ?? null;
        const outcome = callback(asset);
        reordered ||= (asset.rating ?? null) !== before;
        return outcome;
      });
      if (reordered) {
        void this.refresh();
      }
      return result;
    }
    return this.#runAssetCallbackInPlace(ids, callback);
  }

  #runAssetCallbackInPlace(ids: Set<string>, callback: (asset: TimelineAsset) => void | { remove?: boolean }) {
    const changedTimelineMonths = new Set<TimelineMonth>();
    let notUpdated = new Set(ids);
    const updated = new Set<string>();
    const updatedMonths = new Map<string, TimelineMonth>();
    const assetsToMoveSegments: MoveAsset[][] = [];
    for (const month of this.months) {
      if (notUpdated.size === 0) {
        break;
      }
      const result = month.runAssetCallback(notUpdated, callback);
      if (result.moveAssets.length > 0) {
        assetsToMoveSegments.push(result.moveAssets);
      }
      if (result.changedGeometry) {
        changedTimelineMonths.add(month);
      }
      notUpdated = setDifference(notUpdated, result.processedIds);
      for (const id of result.processedIds) {
        updated.add(id);
        updatedMonths.set(id, month);
        this.#markAssetMutated(id);
      }
    }
    const assetsToAdd = [];
    for (const segment of assetsToMoveSegments) {
      for (const moveAsset of segment) {
        assetsToAdd.push(moveAsset.asset);
      }
    }
    this.addAssetsUpsertSegments(assetsToAdd);
    const changedGeometry = changedTimelineMonths.size > 0;
    batchFlow(this, () => {
      this.batchHeights(() => {
        for (const month of changedTimelineMonths) {
          updateGeometry(this, month, { invalidateHeight: true });
        }
      });
    });
    if (changedGeometry) {
      this.updateViewportProximities();
    }
    return { updated, updatedMonths, notUpdated, changedGeometry };
  }

  override refreshLayout() {
    releaseFlowHolds(this);
    batchFlow(this, () => {
      this.batchHeights(() => {
        for (const month of this.months) {
          updateGeometry(this, month, { invalidateHeight: true });
        }
      });
    });
    this.updateViewportProximities();
  }

  getFirstAsset(): TimelineAsset | undefined {
    return this.months[0]?.getFirstAsset();
  }

  async getLaterAsset(
    assetDescriptor: AssetDescriptor | AssetResponseDto,
    interval: 'asset' | 'day' | 'month' | 'year' = 'asset',
  ): Promise<TimelineAsset | undefined> {
    return await getAssetWithOffset(this, assetDescriptor, interval, 'later');
  }

  async getEarlierAsset(
    assetDescriptor: AssetDescriptor | AssetResponseDto,
    interval: 'asset' | 'day' | 'month' | 'year' = 'asset',
  ): Promise<TimelineAsset | undefined> {
    return await getAssetWithOffset(this, assetDescriptor, interval, 'earlier');
  }

  async retrieveRange(start: AssetDescriptor, end: AssetDescriptor) {
    const projection = this.#projectionGeneration;
    const revision = sessionAccess.revision;
    const options = this.#requestedOptions;
    const pinned: TimelineMonth[] = [];
    let missingStart = false;
    const overtaken = () =>
      projection !== this.#projectionGeneration ||
      revision !== sessionAccess.revision ||
      options !== this.#requestedOptions;
    try {
      for (const asset of [start, end]) {
        const month = await this.findTimelineMonthForAsset(asset);
        if (overtaken()) {
          return [];
        }
        if (!month) {
          if (asset === start) {
            missingStart = true;
            continue;
          }
          return [];
        }
        this.#pinnedPages.set(month, (this.#pinnedPages.get(month) ?? 0) + 1);
        pinned.push(month);
      }
      const months = this.months;
      const range = await retrieveRangeUtil(
        this,
        missingStart ? end : start,
        end,
        this.ordered || this.calendarPaged ? this.#orderedPositions() : undefined,
      );
      return overtaken() || months !== this.months ? [] : range;
    } finally {
      for (const month of pinned) {
        const pins = (this.#pinnedPages.get(month) ?? 1) - 1;
        if (pins) {
          this.#pinnedPages.set(month, pins);
        } else {
          this.#pinnedPages.delete(month);
        }
      }
      this.#releaseDistantPages();
    }
  }

  /**
   * Where each item sits in a flat order (page, then place on the page), as one id → index map for a
   * whole range. Pages the range loads on the way are indexed when first asked about, not rescanned.
   */
  #orderedPositions() {
    const positions = new Map<string, number>();
    const indexed = new Set<TimelineMonth>();
    const index = () => {
      for (const [page, month] of this.months.entries()) {
        if (indexed.has(month) || !month.isLoaded) {
          continue;
        }
        indexed.add(month);
        for (const [place, asset] of month.getAssets().entries()) {
          positions.set(asset.id, page * ORDERED_PAGE_SIZE + place);
        }
      }
    };
    index();
    return (asset: TimelineAsset): number => {
      if (!positions.has(asset.id)) {
        index();
      }
      return positions.get(asset.id) ?? Infinity;
    };
  }

  /**
   * FL-34/FL-195: an unlocked session reveals the owner's own Locked items — marks, detections and
   * items moved from the old Locked folder — in every ordinary view: the timeline, the archive, a
   * person, a tag. The server sends them with visibility `locked` and their reason, and only where
   * their stored visibility matches the view and the session is unlocked. The Locked view also lists
   * the owner's Locked-rule matches (the prototype's `classifyLocked`), which keep their stored
   * visibility.
   */
  #isVisibilityMismatch(asset: TimelineAsset) {
    const revealed =
      this.#options.visibility !== undefined &&
      this.#options.visibility !== AssetVisibility.Locked &&
      asset.visibility === AssetVisibility.Locked &&
      !!asset.lockReason;
    return !revealed && !this.#isLockedRuleMatch(asset) && isMismatched(this.#options.visibility, asset.visibility);
  }

  /**
   * FL-425: the view is narrowed by a search filter or an enrichment state. Only the server can tell
   * whether an item matches (a camera, a place, several people), so a changed item is updated where it
   * is shown but never added from a live event.
   */
  get #narrowedByServer() {
    return !!this.#options.filter || !!this.#options.imageEnrichment;
  }

  #isLockedRuleMatch(asset: TimelineAsset) {
    return (
      this.#options.visibility === AssetVisibility.Locked &&
      (asset.visibility === AssetVisibility.Timeline || asset.visibility === AssetVisibility.Archive)
    );
  }

  isExcluded(asset: TimelineAsset) {
    return (
      this.#nsfwHiddenAssetIds.has(asset.id) ||
      this.#isVisibilityMismatch(asset) ||
      (this.#options.assetType === AssetTypeEnum.Image && !asset.isImage) ||
      (this.#options.assetType === AssetTypeEnum.Video && !asset.isVideo) ||
      isMismatched(this.#options.isFavorite, asset.isFavorite) ||
      isMismatched(this.#options.isTrashed, asset.isTrashed) ||
      (this.#options.tagId && asset.tags && !asset.tags.includes(this.#options.tagId)) ||
      (this.#options.assetFilter !== undefined && !this.#options.assetFilter.has(asset.id))
    );
  }

  canInsertAssetFromLiveEvent(asset: TimelineAsset) {
    if (this.isExcluded(asset)) {
      return false;
    }
    // only the server knows what the owner's Locked rules match; the next load brings those in
    if (this.#isLockedRuleMatch(asset)) {
      return false;
    }
    // Only the server knows an album's, a person's or Best Photos' members (LIB-P3: a new upload has
    // no quality score yet), and what the Filters panel's search filter matches (FL-425); the next
    // load brings them in.
    if (
      this.#options.albumId ||
      this.#options.personId ||
      this.#options.timelineAlbumId ||
      this.#options.bestPhotos ||
      this.#narrowedByServer
    ) {
      return false;
    }
    if (this.#options.userId && asset.ownerId !== this.#options.userId) {
      return false;
    }
    return true;
  }

  getAssetOrder() {
    return this.#options.order ?? AssetOrder.Desc;
  }

  getDateType() {
    return this.#options.dateType ?? TimeBucketDateType.Taken;
  }

  protected postCreateSegments(): void {
    // An oldest-first album keeps its order when a live change adds a month.
    const direction = this.getAssetOrder() === AssetOrder.Asc ? -1 : 1;
    this.months.sort((a, b) => {
      return (
        direction *
        (a.yearMonth.year === b.yearMonth.year
          ? b.yearMonth.month - a.yearMonth.month
          : b.yearMonth.year - a.yearMonth.year)
      );
    });
  }

  protected postUpsert(context: GroupInsertionCache): void {
    for (const group of context.existingTimelineDays) {
      group.sortAssets(this.#options.order);
    }

    for (const timelineMonth of context.bucketsWithNewTimelineDays) {
      timelineMonth.sortTimelineDays();
    }

    batchFlow(this, () => {
      this.batchHeights(() => {
        for (const month of context.updatedBuckets) {
          month.sortTimelineDays();
          updateGeometry(this, month, { invalidateHeight: true });
        }
      });
    });
    this.updateViewportProximities();
  }
}
