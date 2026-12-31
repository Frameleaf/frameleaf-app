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
  type TimelineDatesToCheckResponseDto,
} from '@frameleaf/sdk';
import { clamp, debounce, isEqual, omit } from 'lodash-es';
import { t } from 'svelte-i18n';
import { SvelteSet } from 'svelte/reactivity';
import { get } from 'svelte/store';
import { LIVE_ADDITIONS_MAX_WAIT_MS, LIVE_ADDITIONS_QUIET_MS } from '$lib/constants';
import { revealsLocks, sessionAccess, trackSessionLockRefresh } from '$lib/frameleaf/session-access.svelte';
import { browserTimeZone } from '$lib/frameleaf/time-zones';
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
  findTimelineMonthForAsset as findMonthForAsset,
  getAssetWithOffset,
  getTimelineMonthByDate,
  retrieveRange as collectAssetRange,
} from '$lib/managers/timeline-manager/internal/search-support.svelte';
import { WebsocketSupport } from '$lib/managers/timeline-manager/internal/websocket-support.svelte';
import { userPreferencesManager } from '$lib/managers/user-preferences-manager.svelte';
import { CancellableTask } from '$lib/utils/cancellable-task';
import { futureDatesToCheck, readDatesToCheckIds } from '$lib/utils/dates-to-check';
import { handleError } from '$lib/utils/handle-error';
import {
  getOrderingDate,
  isAssetResponseDto,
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
  /** Ratio of the viewport top within the anchored month (0 = top, 1 = bottom). */
  viewportTopRatioInMonth: number;
  /** Ratio of the anchored month bottom within the viewport (0 = viewport top, 1 = viewport bottom). */
  monthBottomViewportRatio: number;
};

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

const MAX_SUPERSEDED_LOAD_ATTEMPTS = 3;
const MAX_CACHED_PAGES = 8;
const EXPAND_TOP = TUNABLES.TIMELINE.INTERSECTION_EXPAND_TOP;
const EXPAND_BOTTOM = TUNABLES.TIMELINE.INTERSECTION_EXPAND_BOTTOM;

const sameDateTime = (a: TimelineDateTime, b: TimelineDateTime): boolean =>
  a.year === b.year &&
  a.month === b.month &&
  a.day === b.day &&
  a.hour === b.hour &&
  a.minute === b.minute &&
  a.second === b.second &&
  a.millisecond === b.millisecond;

const sameStack = (a: TimelineAsset['stack'], b: TimelineAsset['stack']): boolean =>
  (a ?? null) === (b ?? null) ||
  (Boolean(a && b) && a!.id === b!.id && a!.primaryAssetId === b!.primaryAssetId && a!.assetCount === b!.assetCount);

const captureStructureSnapshot = (asset: TimelineAsset): CalendarStructureSnapshot => ({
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

const didStructureChange = (before: CalendarStructureSnapshot, after: TimelineAsset): boolean =>
  before.ownerId !== after.ownerId ||
  (before.dateAccuracy ?? null) !== (after.dateAccuracy ?? null) ||
  before.visibility !== after.visibility ||
  (after.lockReason !== undefined && (before.lockReason ?? null) !== (after.lockReason ?? null)) ||
  before.isTrashed !== after.isTrashed ||
  before.isImage !== after.isImage ||
  before.isVideo !== after.isVideo ||
  (before.originalFileName ?? null) !== (after.originalFileName ?? null) ||
  !sameDateTime(before.localDateTime, after.localDateTime) ||
  !sameDateTime(before.fileCreatedAt, after.fileCreatedAt) ||
  !sameDateTime(before.createdAt, after.createdAt) ||
  (after.stack !== undefined && !sameStack(before.stack, after.stack));

const sameCalendarPageDays = (a: TimeBucketsResponseDto['days'], b: TimeBucketsResponseDto['days']): boolean =>
  a === b ||
  (Boolean(a && b) &&
    a!.length === b!.length &&
    a!.every((entry, index) => entry.day === b![index].day && entry.count === b![index].count));

const sameCalendarPage = (a?: TimeBucketsResponseDto, b?: TimeBucketsResponseDto): boolean =>
  Boolean(a && b) &&
  a!.timeBucket === b!.timeBucket &&
  a!.count === b!.count &&
  a!.page === b!.page &&
  (a!.after ?? null) === (b!.after ?? null) &&
  a!.firstAssetId === b!.firstAssetId &&
  a!.lastAssetId === b!.lastAssetId &&
  sameCalendarPageDays(a!.days, b!.days);

const monthReuseKey = (viewId: string, toCheck: boolean): string => (toCheck ? `toCheck:${viewId}` : viewId);

const pageKeyViewId = (yearMonth: TimelinePageKey): string =>
  `${yearMonth.year}-${yearMonth.month}${yearMonth.page === undefined ? '' : `-${yearMonth.page}`}`;

export class TimelineManager extends VirtualScrollManager {
  static readonly #EMPTY_OPTIONS: TimelineManagerOptions = {};

  override bottomSectionHeight = $state(60);

  isInitialized = $state(false);
  isScrollingOnLoad = false;
  months: TimelineMonth[] = $state([]);

  override bodySectionHeight = $derived(this.months.reduce((sum, month) => sum + month.height, 0));

  assetCount = $derived(this.months.reduce((sum, month) => sum + month.assetsCount, 0));
  scrubberMonths: ScrubberMonth[] = $state([]);
  scrubberTimelineHeight = $state(0);
  datesToCheck: DatesToCheck | undefined = $state();
  datesToCheckCount = $state(0);
  limitedScroll = $derived(this.maxScrollPercent < 0.5);

  albumAssets: Set<string> = new SvelteSet();
  #albumAssetCounts = new Map<string, number>();
  viewportTopMonthIntersection: ViewportTopMonthIntersection | undefined;

  // Cross-month flow coordination state owned by `internal/flow-support.svelte.ts`.
  flowDirty = new Set<TimelineMonth>();
  flowBatchDepth = 0;
  flowReconciling = false;
  flowHoldsScroll = false;

  initTask = new CancellableTask(
    () => {
      this.isInitialized = true;
      if (!this.#options.albumId && !this.#options.personId) {
        this.connect();
      }
    },
    () => {
      this.disconnect();
      this.isInitialized = false;
    },
    () => void 0,
  );

  #grouping: TimelineGrouping = $state('days');
  #plainAll = $state(false);
  #calendarPaged = $state(false);
  #scrollableElement: HTMLElement | undefined = $state();
  #physicalScrollTop = $state(0);

  #nsfwHiddenIds: Set<string> = new SvelteSet();
  #websocketSupport: WebsocketSupport | undefined;
  #options: TimelineManagerOptions = TimelineManager.#EMPTY_OPTIONS;
  #requestedOptions: TimelineManagerOptions = TimelineManager.#EMPTY_OPTIONS;
  #removedListeners = new Set<(ids: string[]) => void>();
  #activeProximityMonths = new Set<TimelineMonth>();
  #loadedPages = new Set<TimelineMonth>();
  #pinnedPages = new Map<TimelineMonth, number>();
  #unsubscribes: Array<() => void> = [];

  #updatingProximities = false;
  #heightBatchDepth = 0;
  #heightBatchDirty = false;
  #geometryNeedsInit = false;
  #scrollHeight: number | undefined;
  #scrollViewport = 0;
  #datesToCheckApart = false;

  #projectionGeneration = 0;
  #summaryGeneration = 0;
  #datesToCheckLoadId = 0;
  #assetMutationSequence = 0;
  #assetMutationRevisions = new Map<string, number>();
  #viewAccessRevision = sessionAccess.revision;
  #refreshPromise: Promise<void> | undefined;
  #refreshAgain = false;
  #inFlightSyncs = new Map<TimelineMonth, Promise<'completed' | 'aborted' | 'failed'>>();

  #refreshWhenQuiet = debounce(
    () => {
      void this.refresh();
    },
    LIVE_ADDITIONS_QUIET_MS,
    { leading: true, maxWait: LIVE_ADDITIONS_MAX_WAIT_MS },
  );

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
          this.#clearActiveTimeline();
        },
        SessionAccessChanged: () => void trackSessionLockRefresh(this.refresh()),
      }),
    );
  }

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

  /** Whether the undivided "All" starts straight with its photos, without a heading over them (2.0 Everyday). */
  get plainAll(): boolean {
    return this.#plainAll && this.#grouping === 'all';
  }

  set plainAll(value: boolean) {
    if (this.#plainAll === value) {
      return;
    }
    this.#plainAll = value;
    this.refreshLayout();
  }

  get continuousGroups(): boolean {
    if (this.cells || this.continuousRows) {
      return !(this.dayRows && this.#grouping === 'days');
    }
    return this.fillRowWidth && (this.#grouping === 'years' || this.#grouping === 'all');
  }

  get calendarPaged(): boolean {
    return !this.ordered && this.#calendarPaged;
  }

  get ordered() {
    return this.#options.orderedBy;
  }

  get settled(): boolean {
    return this.#requestedOptions === this.#options;
  }

  get projectionGeneration(): number {
    return this.#projectionGeneration;
  }

  get summaryGeneration(): number {
    return this.#summaryGeneration;
  }

  get assetMutationSequence(): number {
    return this.#assetMutationSequence;
  }

  wasAssetMutatedSince(id: string, sequence: number): boolean {
    return (this.#assetMutationRevisions.get(id) ?? 0) > sequence;
  }

  #markAssetMutated(id: string): void {
    this.#assetMutationRevisions.set(id, ++this.#assetMutationSequence);
  }

  #clearAlbumAssets(): void {
    this.albumAssets.clear();
    this.#albumAssetCounts.clear();
  }

  /**
   * Update the album membership owned by `month` and keep `this.albumAssets` accurate regardless
   * of the order concurrent page reconciliations complete in.
   */
  syncMonthAlbumAssets(month: TimelineMonth, nextIds: Set<string>): void {
    const previousIds = month.albumAssetIds;
    month.albumAssetIds = nextIds;
    for (const id of nextIds) {
      if (!previousIds.has(id)) {
        const nextCount = (this.#albumAssetCounts.get(id) ?? 0) + 1;
        this.#albumAssetCounts.set(id, nextCount);
        if (nextCount === 1) {
          this.albumAssets.add(id);
        }
      }
    }
    for (const id of previousIds) {
      if (!nextIds.has(id)) {
        const nextCount = (this.#albumAssetCounts.get(id) ?? 0) - 1;
        if (nextCount <= 0) {
          this.#albumAssetCounts.delete(id);
          this.albumAssets.delete(id);
        } else {
          this.#albumAssetCounts.set(id, nextCount);
        }
      }
    }
  }

  /** Drop album membership owned only by `month` when it is released or replaced. */
  releaseMonthAlbumAssets(month: TimelineMonth): void {
    if (month.albumAssetIds.size === 0) {
      return;
    }
    const previousIds = month.albumAssetIds;
    month.albumAssetIds = new Set();
    for (const id of previousIds) {
      const nextCount = (this.#albumAssetCounts.get(id) ?? 0) - 1;
      if (nextCount <= 0) {
        this.#albumAssetCounts.delete(id);
        this.albumAssets.delete(id);
      } else {
        this.#albumAssetCounts.set(id, nextCount);
      }
    }
  }

  get showAssetOwners(): boolean {
    return userPreferencesManager.showAssetOwners;
  }

  setShowAssetOwners(value: boolean): void {
    userPreferencesManager.showAssetOwners = value;
  }

  toggleShowAssetOwners(): void {
    userPreferencesManager.showAssetOwners = !userPreferencesManager.showAssetOwners;
  }

  readDatesToCheckIds() {
    return readDatesToCheckIds(this.#datesToCheckQuery);
  }

  readonly #browserTimeZone = browserTimeZone();

  get #isAddedDateView(): boolean {
    return this.#options.dateType === TimeBucketDateType.Added || this.#options.orderBy === AssetOrderBy.CreatedAt;
  }

  getAddedTimeZone(): string | undefined {
    return this.#isAddedDateView ? (this.#options.timeZone ?? this.#browserTimeZone) : undefined;
  }

  get #sortsByCaptureDate(): boolean {
    const { orderedBy } = this.#options;
    return !orderedBy && !this.#isAddedDateView;
  }

  get #bucketOptions(): TimelineManagerOptions {
    const timeZone = this.getAddedTimeZone();
    const base = timeZone ? { ...this.#options, timeZone } : this.#options;
    return this.#datesToCheckApart ? { ...base, datesToCheck: TimelineDatesToCheck.Exclude } : base;
  }

  get #datesToCheckQuery() {
    const rest = omit(this.#options, ['timelineAlbumId', 'deferInit', 'assetFilter', 'orderedBy', 'datesToCheck']);
    return { ...authManager.params, ...rest };
  }

  get bucketQuery() {
    const rest = omit(this.#bucketOptions, ['timelineAlbumId', 'deferInit', 'assetFilter']);
    return { ...authManager.params, ...rest };
  }

  get #narrowedByServer(): boolean {
    return Boolean(this.#options.filter || this.#options.imageEnrichment);
  }

  override get scrollTop(): number {
    const height = this.#scrollHeight ?? this.totalViewerHeight;
    const rawTop = this.#scrollableElement?.scrollTop ?? 0;
    if (physicalTimelineHeight(height) === height) {
      return rawTop;
    }
    const viewport = this.#scrollHeight === undefined ? this.viewportHeight : this.#scrollViewport;
    return toTimelineScroll(rawTop, height, viewport);
  }

  get physicalViewerHeight(): number {
    return physicalTimelineHeight(this.totalViewerHeight);
  }

  get scrollOffset(): number {
    return this.visibleWindow.top - this.#physicalScrollTop;
  }

  get isAtStart(): boolean {
    return this.scrollTop <= this.topSectionHeight;
  }

  get isHeightBatched(): boolean {
    return this.#heightBatchDepth > 0;
  }

  markHeightBatchDirty(): void {
    this.#heightBatchDirty = true;
  }

  invalidateLiveProjection(): void {
    this.#projectionGeneration++;
  }

  set scrollableElement(element: HTMLElement | undefined) {
    this.#scrollableElement = element;
    this.#scrollHeight = this.totalViewerHeight;
    this.#scrollViewport = this.viewportHeight;
    this.#physicalScrollTop = element?.scrollTop ?? 0;
  }

  override updateSlidingWindow(): void {
    const logicalTop = this.scrollTop;
    const wasCompressed =
      this.#scrollHeight !== undefined && physicalTimelineHeight(this.#scrollHeight) !== this.#scrollHeight;

    this.#scrollHeight = this.totalViewerHeight;
    this.#scrollViewport = this.viewportHeight;

    const physicalTop = toPhysicalScroll(logicalTop, this.#scrollHeight, this.#scrollViewport);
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

  scrollTo(top: number): void {
    this.#scrollHeight = this.totalViewerHeight;
    this.#scrollViewport = this.viewportHeight;
    const targetTop =
      this.physicalViewerHeight === this.totalViewerHeight
        ? top
        : toPhysicalScroll(top, this.#scrollHeight, this.#scrollViewport);
    this.#scrollableElement?.scrollTo({ top: targetTop });
    this.updateSlidingWindow();
  }

  scrollBy(deltaY: number): void {
    this.scrollTo(this.scrollTop + deltaY);
  }

  connect(): void {
    if (this.#websocketSupport) {
      throw new Error('TimelineManager already connected');
    }
    this.#websocketSupport = new WebsocketSupport(this);
    this.#websocketSupport.connectWebsocketEvents();
  }

  disconnect(): void {
    if (!this.#websocketSupport) {
      return;
    }
    this.#websocketSupport.disconnectWebsocketEvents();
    this.#websocketSupport = undefined;
  }

  #pinPage(month: TimelineMonth): void {
    this.#pinnedPages.set(month, (this.#pinnedPages.get(month) ?? 0) + 1);
  }

  #unpinPage(month: TimelineMonth): void {
    const remaining = (this.#pinnedPages.get(month) ?? 1) - 1;
    if (remaining > 0) {
      this.#pinnedPages.set(month, remaining);
    } else {
      this.#pinnedPages.delete(month);
    }
  }

  #releaseDistantPages(keep?: TimelineMonth): void {
    if (this.#loadedPages.size <= MAX_CACHED_PAGES) {
      return;
    }
    const candidates = new Set<TimelineMonth>([...this.#loadedPages, ...this.#activeProximityMonths]);
    for (const month of this.#loadedPages) {
      if (this.#loadedPages.size <= MAX_CACHED_PAGES) {
        break;
      }
      if (month === keep || month.isInOrNearViewport || month.loader?.loading || this.#pinnedPages.has(month)) {
        continue;
      }
      let carriedByActive = false;
      for (const other of candidates) {
        if (
          other !== month &&
          other.isInOrNearViewport &&
          other.flowCarried.some((item) => item.day.timelineMonth === month)
        ) {
          carriedByActive = true;
          break;
        }
      }
      if (carriedByActive) {
        continue;
      }
      month.releaseAssets();
      for (const other of candidates) {
        if (other.flowLinkedTo === month) {
          other.flowLinkedTo = undefined;
        }
        if (other.flowCarried.some((item) => item.day.timelineMonth === month)) {
          other.flowCarried = other.flowCarried.filter((item) => item.day.timelineMonth !== month);
        }
        if (other.flowTail.some((item) => item.day.timelineMonth === month)) {
          other.flowTail = other.flowTail.filter((item) => item.day.timelineMonth !== month);
        }
      }
      this.#loadedPages.delete(month);
      candidates.delete(month);
    }
  }

  *timelineMonthIterator(options?: {
    direction?: Direction;
    startTimelineMonth?: TimelineMonth;
  }): Generator<TimelineMonth> {
    const forward = options?.direction === 'earlier';
    let cursor = options?.startTimelineMonth
      ? this.months.indexOf(options.startTimelineMonth)
      : forward
        ? 0
        : this.months.length - 1;

    const step = forward ? 1 : -1;
    while (cursor >= 0 && cursor < this.months.length) {
      yield this.months[cursor];
      cursor += step;
    }
  }

  async *assetsIterator(options?: {
    startTimelineMonth?: TimelineMonth;
    startTimelineDay?: TimelineDay;
    startAsset?: TimelineAsset;
    direction?: Direction;
  }): AsyncGenerator<TimelineAsset> {
    const direction = options?.direction ?? 'earlier';
    let startTimelineDay = options?.startTimelineDay;
    let startAsset = options?.startAsset;

    for (const month of this.timelineMonthIterator({
      direction,
      startTimelineMonth: options?.startTimelineMonth,
    })) {
      this.#pinPage(month);
      try {
        await this.loadTimelineMonth(month.yearMonth, { cancelable: false });
        yield* month.assetsIterator({ startTimelineDay, startAsset, direction });
      } finally {
        this.#unpinPage(month);
        this.#releaseDistantPages();
      }
      startTimelineDay = undefined;
      startAsset = undefined;
    }
  }

  #computeMonthBottomRatio(month: TimelineMonth | undefined): number {
    if (!month) {
      return 0;
    }
    const { top, bottom } = this.visibleWindow;
    return clamp((month.top + month.height - top) / (bottom - top), 0, 1);
  }

  #computeViewportTopRatio(month: TimelineMonth | undefined): number {
    if (!month || month.height <= 0) {
      return 0;
    }
    return clamp((this.visibleWindow.top - month.top) / month.height, 0, 1);
  }

  /**
   * Batches height changes across multiple months so cumulative top offsets recalculate
   * in a single O(M) sweep rather than cascading O(M²) shifts.
   */
  batchHeights(update: () => void): void {
    const outermost = this.#heightBatchDepth === 0;
    const anchor = outermost ? this.viewportTopMonthIntersection : undefined;
    const anchorMonth = anchor?.month;
    const anchorIndex = anchorMonth ? this.months.indexOf(anchorMonth) : -1;
    const prevTop = anchorIndex >= 0 ? anchorMonth!.top : 0;
    const prevHeight = anchorIndex >= 0 ? anchorMonth!.height : 0;

    this.#heightBatchDepth++;
    try {
      update();
    } finally {
      this.#heightBatchDepth--;
    }

    if (!outermost || !this.#heightBatchDirty) {
      return;
    }

    this.#heightBatchDirty = false;
    let cumulativeTop = 0;
    for (let i = 0; i < this.months.length; i++) {
      const month = this.months[i];
      month.syncPosition(i, cumulativeTop);
      cumulativeTop += month.height;
    }

    if (
      !anchor ||
      !anchorMonth ||
      anchorIndex < 0 ||
      this.flowHoldsScroll ||
      this.isAtStart ||
      this.months[anchorIndex] !== anchorMonth
    ) {
      return;
    }

    const deltaAbove = anchorMonth.top - prevTop;
    const deltaCurrent = anchorMonth.height - prevHeight;
    if (deltaAbove === 0 && deltaCurrent === 0) {
      return;
    }

    if (anchor.monthBottomViewportRatio < 1) {
      this.scrollBy(deltaAbove + deltaCurrent);
    } else if (deltaCurrent !== 0) {
      this.scrollTo(anchorMonth.top + anchorMonth.height * anchor.viewportTopRatioInMonth);
    } else {
      this.scrollBy(deltaAbove);
    }
  }

  override updateViewportProximities(): void {
    const { top: winTop, bottom: winBottom } = this.visibleWindow;
    if (this.#updatingProximities || !this.isInitialized || winBottom === winTop) {
      return;
    }

    this.#updatingProximities = true;
    try {
      const months = this.months;
      const expandedTop = winTop - EXPAND_TOP;

      let left = 0;
      let right = months.length;
      while (left < right) {
        const mid = (left + right) >>> 1;
        const candidate = months[mid];
        if (candidate.top + candidate.height < expandedTop) {
          left = mid + 1;
        } else {
          right = mid;
        }
      }

      const nextActive = new Set<TimelineMonth>();
      let firstVisible: TimelineMonth | undefined;

      for (let i = left; i < months.length; i++) {
        const month = months[i];
        // read each time: a month above that grows while this runs moves the window's bottom
        if (month.top >= this.visibleWindow.bottom + EXPAND_BOTTOM) {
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
          if (!firstVisible && month.isInViewport) {
            firstVisible = month;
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

      if (!firstVisible) {
        for (const activeMonth of nextActive) {
          if (activeMonth.isInViewport) {
            firstVisible = activeMonth;
            break;
          }
        }
      }

      const topRatio = this.#computeViewportTopRatio(firstVisible);
      const bottomRatio = this.#computeMonthBottomRatio(firstVisible);
      const existing = this.viewportTopMonthIntersection;

      if (
        existing?.month !== firstVisible ||
        existing?.viewportTopRatioInMonth !== topRatio ||
        existing?.monthBottomViewportRatio !== bottomRatio
      ) {
        this.viewportTopMonthIntersection = {
          month: firstVisible,
          viewportTopRatioInMonth: topRatio,
          monthBottomViewportRatio: bottomRatio,
        };
      }
    } finally {
      this.#updatingProximities = false;
    }

    linkFlows(this);
  }

  clearDeferredLayout(month: TimelineMonth): void {
    if (month.timelineDays.every((day) => !day.deferredLayout)) {
      return;
    }
    updateGeometry(this, month, { invalidateHeight: true, noDefer: true });
    for (const day of month.timelineDays) {
      day.deferredLayout = false;
    }
  }

  #cancelMonthLoads(abortNonCancelable = false): void {
    for (const month of this.months) {
      month.cancelSync(true);
      this.#inFlightSyncs.delete(month);
      if (abortNonCancelable) {
        month.loader?.cancelToken?.abort();
        month.cancel();
      } else if (month.loader?.loading) {
        month.cancel();
      }
    }
  }

  #clearActiveTimeline(): void {
    this.initTask.cancel();
    this.disconnect();
    this.isInitialized = false;
    this.#cancelMonthLoads();
    this.months = [];
    this.#activeProximityMonths.clear();
    this.#loadedPages.clear();
    this.#assetMutationRevisions.clear();
    this.#clearAlbumAssets();
  }

  #commitRefreshedMonths(
    months: TimelineMonth[],
    previousMonths: TimelineMonth[],
    previousStartsGroup: Map<TimelineMonth, boolean>,
    refreshing: boolean,
    restoreScroll: () => void,
  ): void {
    // FL-2263: one lookup set, not a scan of the previous pages per page. `previousMonths` is the reactive
    // array, so a per-page `includes` read every element through its proxy: millions of reads that froze a
    // 2,000,000-photo library for seconds on each live refresh.
    const previousSet = new Set(previousMonths);
    const reused = new Set(months.filter((month) => previousSet.has(month)));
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
      this.#clearAlbumAssets();
      if (!refreshing) {
        for (const month of reused) {
          month.albumAssetIds = new Set();
        }
      }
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
    this.#geometryNeedsInit = true;
    this.updateViewportGeometry(false);
    restoreScroll();
    for (const month of this.months) {
      if (month.isLoaded && month.needsSync && month.isInOrNearViewport) {
        void this.#syncTimelineMonth(month);
      }
    }
  }

  async #initializeTimelineMonths(signal: AbortSignal, refreshing = false): Promise<void> {
    const startProjection = this.#projectionGeneration;
    const startSummary = this.#summaryGeneration;
    const requestedOptions = this.#requestedOptions;
    const revision = sessionAccess.revision;
    const order = this.#options.order;

    const fetchBuckets = () =>
      getTimeBuckets({
        ...authManager.params,
        ...this.#bucketOptions,
        ...(!this.ordered && { pageSize: ORDERED_PAGE_SIZE }),
      });

    const fetchDatesToCheck = async () => {
      try {
        return await getTimelineDatesToCheck({ ...this.#datesToCheckQuery, pageSize: ORDERED_PAGE_SIZE });
      } catch {
        return null;
      }
    };

    this.#datesToCheckApart = this.#sortsByCaptureDate;
    const datesToCheckLoadId = ++this.#datesToCheckLoadId;
    const isCurrentLoad = () =>
      !signal.aborted &&
      revision === sessionAccess.revision &&
      requestedOptions === this.#requestedOptions &&
      (refreshing ? startSummary === this.#summaryGeneration : startProjection === this.#projectionGeneration);

    let buckets: TimeBucketsResponseDto[];
    let toCheck: TimelineDatesToCheckResponseDto | null = null;
    if (this.#datesToCheckApart) {
      const [initialBuckets, checked] = await Promise.all([fetchBuckets(), fetchDatesToCheck()]);
      buckets = initialBuckets;
      toCheck = checked;
      if (toCheck === null && requestedOptions === this.#requestedOptions) {
        this.#datesToCheckApart = false;
        buckets = await fetchBuckets();
      }
    } else {
      // Non-capture-date views only use `datesToCheck` for the header badge count, so do not block first paint on it.
      const pendingDatesToCheck = fetchDatesToCheck();
      buckets = await fetchBuckets();
      void pendingDatesToCheck.then((checked) => {
        if (datesToCheckLoadId === this.#datesToCheckLoadId && isCurrentLoad()) {
          this.datesToCheckCount = checked?.count ?? 0;
        }
      });
    }

    if (!isCurrentLoad()) {
      return;
    }

    this.#viewAccessRevision = revision;
    const savedScrollTop = refreshing ? this.scrollTop : undefined;
    const anchor = refreshing && !this.isAtStart ? this.viewportTopMonthIntersection : undefined;
    const anchorKey = anchor?.month?.yearMonth;

    const restoreViewportAnchor = () => {
      const matched = anchorKey ? this.months.find((month) => isEqual(month.yearMonth, anchorKey)) : undefined;
      if (matched && anchor) {
        this.scrollTo(matched.top + matched.height * anchor.viewportTopRatioInMonth);
      } else if (savedScrollTop !== undefined) {
        this.scrollTo(savedScrollTop);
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
    this.#nsfwHiddenIds.clear();

    if (buckets.length > 0) {
      this.#calendarPaged = buckets.some((bucket) => bucket.page !== undefined);
    }
    if (this.#datesToCheckApart && toCheck) {
      this.#calendarPaged = true;
    }
    this.datesToCheckCount = toCheck?.count ?? 0;

    if (this.#options.orderedBy) {
      let totalAssets = 0;
      for (const bucket of buckets) {
        totalAssets += bucket.count;
      }
      const pageCount = Math.ceil(totalAssets / ORDERED_PAGE_SIZE);
      const months = Array.from({ length: pageCount }, (_, page) => {
        const yearMonth = orderedPageYearMonth(page);
        const count = Math.min(ORDERED_PAGE_SIZE, totalAssets - page * ORDERED_PAGE_SIZE);
        const existing = loadedByKey.get(monthReuseKey(pageKeyViewId(yearMonth), false));
        if (existing?.isInOrNearViewport) {
          existing.cancelSync(true);
          this.#inFlightSyncs.delete(existing);
          existing.updateCalendarPage(undefined, count);
          existing.needsSync = true;
          return existing;
        }
        return new TimelineMonth(this, yearMonth, count, false, this.#options.order, this.getDateType(), '');
      });
      this.datesToCheck = undefined;
      this.#commitRefreshedMonths(months, previousMonths, previousStartsGroup, refreshing, restoreViewportAnchor);
      return;
    }

    const resolveMonth = (
      yearMonth: TimelinePageKey,
      count: number,
      calendarPage: TimeBucketsResponseDto | undefined,
      toCheckGroup: boolean,
      title?: string,
    ): TimelineMonth => {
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
        this.getDateType(),
        title,
        calendarPage,
      );
      if (toCheckGroup) {
        created.toCheck = true;
      }
      return created;
    };

    const builtMonths = buckets.map((bucket) => {
      const date = new Date(bucket.timeBucket);
      const calendarPage = bucket.page === undefined ? undefined : bucket;
      const yearMonth: TimelinePageKey = {
        year: date.getUTCFullYear(),
        month: date.getUTCMonth() + 1,
        ...(calendarPage?.page !== undefined && { page: calendarPage.page }),
      };
      return resolveMonth(yearMonth, bucket.count, calendarPage, false);
    });

    const toCheckPages = (this.#datesToCheckApart && toCheck?.pages) || [];
    if (toCheckPages.length > 0) {
      const syntheticKey = order === AssetOrder.Asc ? { year: 10_000, month: 1 } : { year: 0, month: 1 };
      const title = get(t)('frameleaf_library_dates_to_check');
      for (const [index, page] of toCheckPages.entries()) {
        builtMonths.push(resolveMonth({ ...syntheticKey, page: index }, page.count, page, true, title));
      }
    }

    this.datesToCheck =
      toCheck && toCheckPages.length > 0
        ? { count: toCheck.count, years: toCheck.years, future: futureDatesToCheck(toCheckPages) }
        : undefined;
    this.#commitRefreshedMonths(builtMonths, previousMonths, previousStartsGroup, refreshing, restoreViewportAnchor);
  }

  async updateOptions(options: TimelineManagerOptions): Promise<void> {
    if (options.deferInit) {
      return;
    }
    if (this.#requestedOptions !== TimelineManager.#EMPTY_OPTIONS && isEqual(this.#requestedOptions, options)) {
      return;
    }

    this.#requestedOptions = options;
    const isStale = () => this.#requestedOptions !== options;
    this.suspendTransitions = true;

    try {
      await this.initTask.reset();
      if (isStale()) {
        return;
      }
      await this.#init(options);
      if (isStale()) {
        return;
      }
      this.updateViewportGeometry(false);
      this.#rebuildScrubberMonths();
    } finally {
      if (!isStale()) {
        this.suspendTransitions = false;
      }
    }
  }

  async refresh(): Promise<void> {
    const options = this.#requestedOptions;
    if (options === TimelineManager.#EMPTY_OPTIONS || options.deferInit) {
      return;
    }

    if (this.#viewAccessRevision !== sessionAccess.revision) {
      this.#summaryGeneration++;
      this.#clearActiveTimeline();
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
          this.#rebuildScrubberMonths();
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
    const isStillCurrent = () => options === this.#requestedOptions && revision === sessionAccess.revision;
    this.suspendTransitions = true;

    this.#refreshPromise = this.#initializeTimelineMonths(new AbortController().signal, true)
      .then(() => {
        if (isStillCurrent()) {
          this.#rebuildScrubberMonths();
        }
      })
      .catch((error: unknown) => {
        if (isStillCurrent()) {
          handleError(error, get(t)('errors.failed_to_load_assets'));
        }
      })
      .finally(() => {
        this.#refreshPromise = undefined;
        if (isStillCurrent()) {
          this.suspendTransitions = false;
        }
        const needsFollowup = this.#refreshAgain;
        this.#refreshAgain = false;
        if (needsFollowup) {
          void this.refresh();
        }
      });

    return this.#refreshPromise;
  }

  async #init(options: TimelineManagerOptions): Promise<void> {
    this.disconnect();
    this.isInitialized = false;
    this.#cancelMonthLoads();
    this.months = [];
    this.#activeProximityMonths.clear();
    this.#loadedPages.clear();
    this.#assetMutationRevisions.clear();
    this.#clearAlbumAssets();
    this.#nsfwHiddenIds.clear();

    await this.initTask.execute(async (signal) => {
      this.#options = options;
      await this.#initializeTimelineMonths(signal);
    }, true);
  }

  public override destroy(): void {
    this.#requestedOptions = TimelineManager.#EMPTY_OPTIONS;
    this.invalidateLiveProjection();
    this.#refreshWhenQuiet.cancel();
    this.initTask.cancel();
    this.#cancelMonthLoads(true);
    this.months = [];
    this.#activeProximityMonths.clear();
    this.#loadedPages.clear();
    this.#pinnedPages.clear();
    this.#inFlightSyncs.clear();
    this.#assetMutationRevisions.clear();
    this.#clearAlbumAssets();
    this.disconnect();
    this.isInitialized = false;

    for (const unsubscribe of this.#unsubscribes) {
      unsubscribe();
    }

    super.destroy();
  }

  async updateViewport(viewport: Viewport): Promise<void> {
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

  protected override updateViewportGeometry(changedWidth: boolean): void {
    if (!this.isInitialized || this.hasEmptyViewport) {
      return;
    }
    if (changedWidth) {
      releaseFlowHolds(this);
    }

    if (this.#geometryNeedsInit) {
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
      this.#geometryNeedsInit = false;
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
      this.#rebuildScrubberMonths();
    }
  }

  #rebuildScrubberMonths(): void {
    const summaries: ScrubberMonth[] = [];
    if (!this.ordered) {
      for (const month of this.months) {
        const previous = summaries.at(-1);
        if (previous && previous.year === month.yearMonth.year && previous.month === month.yearMonth.month) {
          previous.assetCount += month.assetsCount;
          previous.height += month.height;
        } else {
          summaries.push({
            year: month.yearMonth.year,
            month: month.yearMonth.month,
            title: month.title,
            height: month.height,
            assetCount: month.assetsCount,
            ...(month.toCheck && { toCheck: true }),
          });
        }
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
          if (cancelable || outcome !== 'aborted' || followAttempt + 1 >= MAX_SUPERSEDED_LOAD_ATTEMPTS) {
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
              this.#rebuildScrubberMonths();
              this.updateViewportProximities();
              if (timelineMonth.calendarPage || this.ordered) {
                this.#touchLoadedPage(timelineMonth);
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
              if (!wanted || attempt >= MAX_SUPERSEDED_LOAD_ATTEMPTS) {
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
        if (cancelable || outcome !== 'aborted' || followAttempt + 1 >= MAX_SUPERSEDED_LOAD_ATTEMPTS) {
          return;
        }
      }
    } finally {
      timelineMonth.removeSyncWaiter(cancelable);
    }
  }

  async loadTimelineMonth(yearMonth: TimelinePageKey, options?: { cancelable: boolean }): Promise<void> {
    const cancelable = options?.cancelable ?? true;
    // A calendar page is read against its summary (count, first and last item). While the summaries are
    // being read again (an Undo put an item back, say), the old page would only earn a 409 and a second
    // refresh: wait for the new pages first, including a follow-up refresh one queued behind another. The
    // refresh never awaits a page load, so this cannot wait on itself.
    while (this.calendarPaged && this.#refreshPromise) {
      await this.#refreshPromise;
    }
    const month = getTimelineMonthByDate(this, yearMonth);
    if (!month) {
      return;
    }

    for (let attempt = 1; ; attempt++) {
      if (month.loader?.executed) {
        if (month.needsSync) {
          await this.#syncTimelineMonth(month, cancelable);
        }
        if (month.calendarPage || this.ordered) {
          this.#touchLoadedPage(month);
        }
        return;
      }

      const status = await month.loader?.execute(async (signal: AbortSignal) => {
        if (this.#options.orderedBy) {
          await loadOrderedPage(month, this.months, this.#options, signal);
        } else {
          await loadFromTimeBuckets(this, month, this.#bucketOptions, signal);
        }
      }, cancelable);

      if (status === 'LOADED' && this.months.includes(month)) {
        updateGeometry(this, month, { invalidateHeight: false });
        this.#rebuildScrubberMonths();
        this.updateViewportProximities();
        if (month.calendarPage || this.ordered) {
          this.#touchLoadedPage(month);
          this.#releaseDistantPages(month);
        }
        return;
      }

      if (status !== 'CANCELED') {
        return;
      }

      const stillNeeded = this.months.includes(month) && (!cancelable || month.isInOrNearViewport);
      if (!stillNeeded) {
        return;
      }

      if (attempt >= MAX_SUPERSEDED_LOAD_ATTEMPTS) {
        if (!cancelable) {
          throw new Error(`Could not load timeline month ${month.viewId}: live changes kept overtaking it`);
        }
        return;
      }
    }
  }

  #touchLoadedPage(month: TimelineMonth): void {
    this.#loadedPages.delete(month);
    this.#loadedPages.add(month);
  }

  upsertAssets(assets: TimelineAsset[]): void {
    if (this.calendarPaged && assets.length > 0) {
      this.#refreshPagedAssets(assets, { live: false });
      return;
    }
    const unmatched = this.#updateAssets(assets);
    if (this.ordered) {
      return;
    }
    const eligible = unmatched.filter((asset) => !this.isExcluded(asset));
    this.addAssetsUpsertSegments(eligible);
  }

  upsertAssetsFromLiveEvent(assets: TimelineAsset[]): void {
    this.invalidateLiveProjection();
    if (this.calendarPaged && assets.length > 0) {
      this.#refreshPagedAssets(assets, { live: true });
      return;
    }
    const unmatched = this.#updateAssets(assets);
    if (this.ordered) {
      return;
    }
    const insertable = unmatched.filter((asset) => this.canInsertAssetFromLiveEvent(asset));
    this.addAssetsUpsertSegments(insertable);
  }

  /**
   * `live`: from another device, batched until it goes quiet. Otherwise a change made here (an Undo
   * putting an archived item back) that no loaded page holds makes the summaries stale at once: read
   * them now, before the viewer asks for the item's page against the old ones.
   */
  #refreshPagedAssets(assets: TimelineAsset[], { live }: { live: boolean }): void {
    this.invalidateLiveProjection();
    const byId = new Map<string, TimelineAsset>(assets.map((asset) => [asset.id, asset]));
    const lockedView = this.#options.visibility === AssetVisibility.Locked;
    const serverScoped =
      this.#narrowedByServer ||
      Boolean(this.#options.albumId) ||
      Boolean(this.#options.personId) ||
      Boolean(this.#options.timelineAlbumId) ||
      Boolean(this.#options.bestPhotos);
    let accessOrExclusionOnScreen = false;
    let structuralOnScreen = false;
    const dirtyAssetIds = new Set<string>();

    const result = this.#runAssetCallbackInPlace(new Set(byId.keys()), (existing) => {
      const incoming = byId.get(existing.id);
      if (
        !incoming ||
        lockedView ||
        this.isExcluded(incoming) ||
        (this.#options.userId && incoming.ownerId !== this.#options.userId)
      ) {
        accessOrExclusionOnScreen = true;
        return { remove: true };
      }
      if (serverScoped || didStructureChange(existing, incoming)) {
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

    const excludedIds = assets.filter((asset) => this.isExcluded(asset)).map((asset) => asset.id);
    const immediateRefresh =
      accessOrExclusionOnScreen || excludedIds.length > 0 || (!live && result.notUpdated.size > 0);

    if (immediateRefresh) {
      this.#summaryGeneration++;
    }
    if (excludedIds.length > 0) {
      this.#notifyRemoved(excludedIds);
    }

    if (immediateRefresh) {
      this.#refreshWhenQuiet.cancel();
      void this.refresh();
    } else if (structuralOnScreen || result.notUpdated.size > 0) {
      this.#refreshWhenQuiet();
    }
  }

  async findTimelineMonthForAsset(asset: AssetDescriptor | AssetResponseDto): Promise<TimelineMonth | undefined> {
    if (!this.isInitialized) {
      await this.initTask.waitUntilExecution();
    }

    const { id } = asset;
    const loadedMatch = findMonthForAsset(this, id);
    if (loadedMatch) {
      return loadedMatch.timelineMonth;
    }

    if (this.calendarPaged || this.ordered) {
      return this.#locatePagedAssetMonth(id);
    }

    const dto = isAssetResponseDto(asset) ? asset : await getAssetInfo({ ...authManager.params, id }).catch(() => null);
    if (!dto) {
      return undefined;
    }

    const timelineAsset = toTimelineAsset(dto);
    if (this.isExcluded(timelineAsset)) {
      return undefined;
    }

    const targetMonth = await this.#loadMonthForDate(
      getOrderingDate(timelineAsset, this.getDateType(), this.getAddedTimeZone()),
      { cancelable: false },
    );
    return targetMonth?.findAssetById({ id }) ? targetMonth : undefined;
  }

  async #locatePagedAssetMonth(id: string): Promise<TimelineMonth | undefined> {
    const requestedOptions = this.#requestedOptions;
    const revision = sessionAccess.revision;
    const isStale = () => requestedOptions !== this.#requestedOptions || revision !== sessionAccess.revision;

    for (let attempt = 0; attempt < 2; attempt++) {
      const snapshotMonths = this.months;
      const [locatedPage] = await getTimeBuckets({
        ...authManager.params,
        ...this.#bucketOptions,
        pageSize: ORDERED_PAGE_SIZE,
        locateAssetId: id,
        ...(this.ordered && { sort: this.ordered }),
      });

      if (isStale()) {
        return undefined;
      }

      if (!locatedPage) {
        for (const toCheckMonth of snapshotMonths) {
          if (!toCheckMonth.toCheck) {
            continue;
          }
          if (snapshotMonths !== this.months) {
            return undefined;
          }
          await this.loadTimelineMonth(toCheckMonth.yearMonth, { cancelable: false });
          if (isStale()) {
            return undefined;
          }
          if (toCheckMonth.findAssetById({ id })) {
            return toCheckMonth;
          }
        }
        return undefined;
      }

      if (snapshotMonths !== this.months) {
        continue;
      }

      const targetMonth = this.ordered
        ? snapshotMonths[locatedPage.page ?? -1]
        : snapshotMonths.find(
            (month) =>
              !month.toCheck &&
              month.calendarPage?.timeBucket === locatedPage.timeBucket &&
              month.calendarPage.page === locatedPage.page,
          );

      const boundaryMismatch =
        !targetMonth ||
        (!this.ordered &&
          (targetMonth.calendarPage?.firstAssetId !== locatedPage.firstAssetId ||
            targetMonth.calendarPage?.lastAssetId !== locatedPage.lastAssetId));

      if (boundaryMismatch) {
        await this.refresh();
        if (isStale()) {
          return undefined;
        }
        continue;
      }

      await this.loadTimelineMonth(targetMonth.yearMonth, { cancelable: false });
      if (isStale()) {
        return undefined;
      }
      if (snapshotMonths !== this.months) {
        continue;
      }
      if (targetMonth.findAssetById({ id })) {
        return targetMonth;
      }
      if (!this.ordered || attempt === 1) {
        return undefined;
      }
      await this.refresh();
      if (isStale()) {
        return undefined;
      }
    }

    return undefined;
  }

  async #loadMonthForDate(
    yearMonth: TimelineYearMonth,
    options?: { cancelable: boolean },
  ): Promise<TimelineMonth | undefined> {
    await this.loadTimelineMonth(yearMonth, options);
    return getTimelineMonthByDate(this, yearMonth);
  }

  getTimelineMonthByAssetId(assetId: string): TimelineMonth | undefined {
    return findMonthForAsset(this, assetId)?.timelineMonth;
  }

  async getRandomAsset(index?: number): Promise<TimelineAsset | undefined> {
    let remaining = index ?? Math.floor(Math.random() * this.assetCount);
    if (!Number.isSafeInteger(remaining) || remaining < 0 || remaining >= this.assetCount) {
      return undefined;
    }

    for (const month of this.months) {
      const count = month.assetsCount;
      if (remaining >= count) {
        remaining -= count;
        continue;
      }

      await this.loadTimelineMonth(month.yearMonth, { cancelable: false });
      if (!this.months.includes(month)) {
        return undefined;
      }

      for (const day of month.timelineDays) {
        if (remaining < day.viewerAssets.length) {
          return day.viewerAssets[remaining]?.asset;
        }
        remaining -= day.viewerAssets.length;
      }
      return undefined;
    }

    return undefined;
  }

  update(ids: string[], callback: (asset: TimelineAsset) => void) {
    return this.#runAssetCallback(new Set(ids), callback);
  }

  removeAssets(ids: string[]): string[] {
    this.invalidateLiveProjection();
    if (ids.length > 0) {
      this.#summaryGeneration++;
    }
    const result = this.#runAssetCallback(new Set(ids), () => ({ remove: true }));
    if (ids.length > 0) {
      this.#notifyRemoved(ids);
    }
    return [...result.notUpdated];
  }

  onRemoved(listener: (ids: string[]) => void): () => void {
    this.#removedListeners.add(listener);
    return () => {
      this.#removedListeners.delete(listener);
    };
  }

  #notifyRemoved(ids: string[]): void {
    for (const listener of this.#removedListeners) {
      listener(ids);
    }
  }

  keepsAfterLockChange(locked: boolean): boolean {
    const isLockedView = this.#options.visibility === AssetVisibility.Locked;
    return locked ? isLockedView || revealsLocks(this.#options) : !isLockedView;
  }

  #handleMarkNsfw(ids: string[]): void {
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
      this.#nsfwHiddenIds.add(id);
    }
    this.removeAssets(ids);
  }

  protected addAssetsUpsertSegments(assets: TimelineAsset[]): void {
    if (assets.length === 0 || this.ordered) {
      return;
    }

    const cache = new GroupInsertionCache();
    const initialMonthCount = this.months.length;
    const dateType = this.getDateType();

    // Only build a lookup table for multi-asset batches so single-asset inserts avoid scanning unrelated months.
    let monthIndex: Map<string, TimelineMonth> | undefined;
    if (assets.length > 1) {
      monthIndex = new Map<string, TimelineMonth>();
      for (const month of this.months) {
        const { year, month: monthNum } = month.yearMonth;
        if (!Number.isNaN(year) && !Number.isNaN(monthNum)) {
          const key = `${year}/${monthNum}`;
          if (!monthIndex.has(key)) {
            monthIndex.set(key, month);
          }
        }
      }
    }

    const addedTimeZone = this.getAddedTimeZone();
    for (const asset of assets) {
      const orderingDate = getOrderingDate(asset, dateType, addedTimeZone);
      const key = `${orderingDate.year}/${orderingDate.month}`;
      let month = monthIndex ? monthIndex.get(key) : getTimelineMonthByDate(this, orderingDate);
      if (!month) {
        month = new TimelineMonth(this, orderingDate, 1, true, this.#options.order, dateType);
        this.months.push(month);
        monthIndex?.set(key, month);
      }
      month.addTimelineAsset(asset, cache);
    }

    if (this.months.length !== initialMonthCount) {
      this.postCreateSegments();
    }
    this.postUpsert(cache);
  }

  #updateAssets(assets: TimelineAsset[]): TimelineAsset[] {
    const incomingById = new Map<string, TimelineAsset>(assets.map((asset) => [asset.id, asset]));
    const result = this.#runAssetCallback(
      new Set(incomingById.keys()),
      (asset) => void updateObject(asset, incomingById.get(asset.id)),
    );
    return Array.from(result.notUpdated, (id) => incomingById.get(id)!);
  }

  #runAssetCallback(ids: Set<string>, callback: (asset: TimelineAsset) => void | { remove?: boolean }) {
    if (ids.size === 0) {
      return { updated: new Set<string>(), notUpdated: ids, changedGeometry: false };
    }

    if (this.calendarPaged) {
      let boundaryChanged = this.#narrowedByServer || this.#options.visibility === AssetVisibility.Locked;
      const dirtyAssetIds = new Set<string>();
      const result = this.#runAssetCallbackInPlace(ids, (asset) => {
        const before = captureStructureSnapshot(asset);
        const outcome = callback(asset);
        const structural =
          Boolean(outcome?.remove) || !this.canInsertAssetFromLiveEvent(asset) || didStructureChange(before, asset);
        if (structural || this.#narrowedByServer || this.#options.visibility === AssetVisibility.Locked) {
          dirtyAssetIds.add(asset.id);
        }
        boundaryChanged ||= structural;
        return outcome;
      });
      for (const id of dirtyAssetIds) {
        const month = result.updatedMonths.get(id);
        if (month?.loader?.executed) {
          month.needsSync = true;
        }
      }
      this.invalidateLiveProjection();
      if (boundaryChanged || result.notUpdated.size > 0) {
        this.#summaryGeneration++;
        void this.refresh();
      }
      return result;
    }

    this.#summaryGeneration++;
    clearOrderedPageCursors(this.months);

    if (this.#options.orderedBy === 'rating') {
      let ratingChanged = false;
      const result = this.#runAssetCallbackInPlace(ids, (asset) => {
        const prevRating = asset.rating ?? null;
        const outcome = callback(asset);
        if ((asset.rating ?? null) !== prevRating) {
          ratingChanged = true;
        }
        return outcome;
      });
      if (ratingChanged) {
        void this.refresh();
      }
      return result;
    }

    return this.#runAssetCallbackInPlace(ids, callback);
  }

  #runAssetCallbackInPlace(ids: Set<string>, callback: (asset: TimelineAsset) => void | { remove?: boolean }) {
    const affectedMonths = new Set<TimelineMonth>();
    const remainingIds = new Set(ids);
    const updatedIds = new Set<string>();
    const updatedMonths = new Map<string, TimelineMonth>();
    const relocated: MoveAsset[] = [];

    for (const month of this.months) {
      if (remainingIds.size === 0) {
        break;
      }
      const outcome = month.runAssetCallback(remainingIds, callback);
      if (outcome.moveAssets.length > 0) {
        relocated.push(...outcome.moveAssets);
      }
      if (outcome.changedGeometry) {
        affectedMonths.add(month);
      }
      for (const id of outcome.processedIds) {
        remainingIds.delete(id);
        updatedIds.add(id);
        updatedMonths.set(id, month);
        this.#markAssetMutated(id);
      }
    }

    if (relocated.length > 0) {
      this.addAssetsUpsertSegments(relocated.map((entry) => entry.asset));
    }

    const changedGeometry = affectedMonths.size > 0;
    if (changedGeometry) {
      batchFlow(this, () => {
        this.batchHeights(() => {
          for (const month of affectedMonths) {
            updateGeometry(this, month, { invalidateHeight: true });
          }
        });
      });
      this.updateViewportProximities();
    }

    return { updated: updatedIds, updatedMonths, notUpdated: remainingIds, changedGeometry };
  }

  override refreshLayout(): void {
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
    return getAssetWithOffset(this, assetDescriptor, interval, 'later');
  }

  async getEarlierAsset(
    assetDescriptor: AssetDescriptor | AssetResponseDto,
    interval: 'asset' | 'day' | 'month' | 'year' = 'asset',
  ): Promise<TimelineAsset | undefined> {
    return getAssetWithOffset(this, assetDescriptor, interval, 'earlier');
  }

  async retrieveRange(start: AssetDescriptor, end: AssetDescriptor): Promise<TimelineAsset[]> {
    const startProjection = this.#projectionGeneration;
    const revision = sessionAccess.revision;
    const requestedOptions = this.#requestedOptions;
    const pinned: TimelineMonth[] = [];
    let missingStart = false;

    const isStale = () =>
      startProjection !== this.#projectionGeneration ||
      revision !== sessionAccess.revision ||
      requestedOptions !== this.#requestedOptions;

    try {
      for (const endpoint of [start, end]) {
        const month = await this.findTimelineMonthForAsset(endpoint);
        if (isStale()) {
          return [];
        }
        if (!month) {
          if (endpoint === start) {
            missingStart = true;
            continue;
          }
          return [];
        }
        this.#pinPage(month);
        pinned.push(month);
      }

      const snapshotMonths = this.months;
      const range = await collectAssetRange(
        this,
        missingStart ? end : start,
        end,
        this.ordered || this.calendarPaged ? this.#buildPositionLookup() : undefined,
      );
      return isStale() || snapshotMonths !== this.months ? [] : range;
    } finally {
      for (const month of pinned) {
        this.#unpinPage(month);
      }
      this.#releaseDistantPages();
    }
  }

  #buildPositionLookup(): (asset: TimelineAsset) => number {
    const positions = new Map<string, number>();
    const indexedMonths = new Set<TimelineMonth>();

    const syncIndex = () => {
      for (let page = 0; page < this.months.length; page++) {
        const month = this.months[page];
        if (indexedMonths.has(month) || !month.isLoaded) {
          continue;
        }
        indexedMonths.add(month);
        const assets = month.getAssets();
        for (let slot = 0; slot < assets.length; slot++) {
          positions.set(assets[slot].id, page * ORDERED_PAGE_SIZE + slot);
        }
      }
    };

    syncIndex();
    return (asset: TimelineAsset) => {
      if (!positions.has(asset.id)) {
        syncIndex();
      }
      return positions.get(asset.id) ?? Infinity;
    };
  }

  #isLockedRuleMatch(asset: TimelineAsset): boolean {
    return (
      this.#options.visibility === AssetVisibility.Locked &&
      (asset.visibility === AssetVisibility.Timeline || asset.visibility === AssetVisibility.Archive)
    );
  }

  #isVisibilityMismatch(asset: TimelineAsset): boolean {
    const revealedLock =
      this.#options.visibility !== undefined &&
      this.#options.visibility !== AssetVisibility.Locked &&
      asset.visibility === AssetVisibility.Locked &&
      Boolean(asset.lockReason);
    return !revealedLock && !this.#isLockedRuleMatch(asset) && isMismatched(this.#options.visibility, asset.visibility);
  }

  isExcluded(asset: TimelineAsset): boolean {
    return Boolean(
      this.#nsfwHiddenIds.has(asset.id) ||
      this.#isVisibilityMismatch(asset) ||
      (this.#options.assetType === AssetTypeEnum.Image && !asset.isImage) ||
      (this.#options.assetType === AssetTypeEnum.Video && !asset.isVideo) ||
      isMismatched(this.#options.isFavorite, asset.isFavorite) ||
      isMismatched(this.#options.isTrashed, asset.isTrashed) ||
      (this.#options.tagId && asset.tags && !asset.tags.includes(this.#options.tagId)) ||
      (this.#options.assetFilter !== undefined && !this.#options.assetFilter.has(asset.id)),
    );
  }

  canInsertAssetFromLiveEvent(asset: TimelineAsset): boolean {
    if (this.isExcluded(asset) || this.#isLockedRuleMatch(asset)) {
      return false;
    }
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

  getAssetOrder(): AssetOrder {
    return this.#options.order ?? AssetOrder.Desc;
  }

  getDateType(): TimeBucketDateType {
    if (this.#options.dateType) {
      return this.#options.dateType;
    }
    return this.#options.orderBy === AssetOrderBy.CreatedAt ? TimeBucketDateType.Added : TimeBucketDateType.Taken;
  }

  protected postCreateSegments(): void {
    const sign = this.getAssetOrder() === AssetOrder.Asc ? -1 : 1;
    this.months.sort((a, b) => {
      const diff =
        a.yearMonth.year === b.yearMonth.year
          ? b.yearMonth.month - a.yearMonth.month
          : b.yearMonth.year - a.yearMonth.year;
      return sign * diff;
    });
  }

  protected postUpsert(context: GroupInsertionCache): void {
    for (const day of context.existingTimelineDays) {
      day.sortAssets(this.#options.order);
    }
    for (const month of context.bucketsWithNewTimelineDays) {
      month.sortTimelineDays();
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
