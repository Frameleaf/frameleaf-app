import { AssetOrder, TimeBucketDateType } from '@frameleaf/sdk';
import { cellGrid } from '$lib/frameleaf/library-grid';
import type { CommonLayoutOptions, CommonPosition } from '$lib/utils/layout-utils';
import { getJustifiedLayoutFromAssets } from '$lib/utils/layout-utils';
import { getOrderingDate, getTimelineGroupDay, plainDateTimeCompare } from '$lib/utils/timeline-util';
import { TUNABLES } from '$lib/utils/tunables';
import type { TimelineMonth } from './timeline-month.svelte';
import type { Direction, MoveAsset, TimelineAsset } from './types';
import { ViewerAsset } from './viewer-asset.svelte';

const EXPAND_TOP = TUNABLES.TIMELINE.INTERSECTION_EXPAND_TOP;
const EXPAND_BOTTOM = TUNABLES.TIMELINE.INTERSECTION_EXPAND_BOTTOM;

function findFirstIndexAtOrAfter(
  assets: ViewerAsset[],
  threshold: number,
  coord: (position: CommonPosition) => number,
): number {
  let left = 0;
  let right = assets.length;
  while (left < right) {
    const mid = (left + right) >>> 1;
    if (coord(assets[mid].position!) < threshold) {
      left = mid + 1;
    } else {
      right = mid;
    }
  }
  return left;
}

export class TimelineDay {
  viewerAssets: ViewerAsset[] = $state([]);
  activeViewerAssets: ViewerAsset[] = $state([]);
  isInOrNearViewport = $state(false);

  height = $state(0);
  width = $state(0);
  top = $state(0);
  start = $state(0);
  row = $state(0);
  col = $state(0);
  deferredLayout = false;

  constructor(
    readonly timelineMonth: TimelineMonth,
    readonly index: number,
    readonly day: number,
    readonly groupTitle: string,
    readonly dateType: TimeBucketDateType,
    readonly timeZone?: string,
  ) {}

  get absoluteTimelineDayTop(): number {
    return this.timelineMonth.top + this.top;
  }

  /** Distinct non-empty city names present in this day, in asset order. */
  get cities(): string[] {
    const seen = new Set<string>();
    const list: string[] = [];
    for (const entry of this.viewerAssets) {
      const city = entry.asset?.city;
      if (city && !seen.has(city)) {
        seen.add(city);
        list.push(city);
      }
    }
    return list;
  }

  /** Extra vertical header allowance on mobile when a day displays a places line or dates-to-check subtitle. */
  get headerExtra(): number {
    const manager = this.timelineMonth.timelineManager;
    const perDayHeader = manager.dayRows && manager.grouping === 'days' && manager.placeLineHeight > 0;
    return perDayHeader && (this.cities.length > 0 || this.timelineMonth.toCheck) ? manager.placeLineHeight : 0;
  }

  sortAssets(sortOrder: AssetOrder = AssetOrder.Desc): void {
    const ascending = sortOrder === AssetOrder.Asc;
    this.viewerAssets.sort((a, b) =>
      this.dateType === TimeBucketDateType.Added
        ? plainDateTimeCompare(ascending, a.asset.createdAt, b.asset.createdAt)
        : plainDateTimeCompare(ascending, a.asset.fileCreatedAt, b.asset.fileCreatedAt),
    );
  }

  getFirstAsset(): TimelineAsset | undefined {
    return this.viewerAssets[0]?.asset;
  }

  getAssets(): TimelineAsset[] {
    return this.viewerAssets.map((entry) => entry.asset);
  }

  *assetsIterator(options: { startAsset?: TimelineAsset; direction?: Direction } = {}): Generator<TimelineAsset> {
    const forward = (options.direction ?? 'earlier') === 'earlier';
    let cursor = options.startAsset
      ? this.viewerAssets.findIndex((entry) => entry.asset.id === options.startAsset!.id)
      : forward
        ? 0
        : this.viewerAssets.length - 1;

    const step = forward ? 1 : -1;
    while (cursor >= 0 && cursor < this.viewerAssets.length) {
      yield this.viewerAssets[cursor].asset;
      cursor += step;
    }
  }

  runAssetCallback(ids: Set<string>, callback: (asset: TimelineAsset) => void | { remove?: boolean }) {
    const unprocessedIds = new Set(ids);
    const processedIds = new Set<string>();
    const moveAssets: MoveAsset[] = [];
    let changedGeometry = false;

    if (ids.size === 0) {
      return { moveAssets, processedIds, unprocessedIds, changedGeometry };
    }

    const manager = this.timelineMonth.timelineManager;
    const tracksDates = !manager.ordered && !this.timelineMonth.toCheck;
    const initialHeaderExtra = this.headerExtra;

    for (let i = this.viewerAssets.length - 1; i >= 0; i--) {
      const { id: assetId, asset } = this.viewerAssets[i];
      if (!ids.has(assetId)) {
        continue;
      }

      const prevDate = { ...getOrderingDate(asset, this.dateType, this.timeZone) };
      const prevGroupDay = getTimelineGroupDay(asset, this.dateType, this.timeZone);
      const outcome = callback(asset);
      let shouldRemove = Boolean(outcome?.remove);

      if (tracksDates) {
        const nextDate = getOrderingDate(asset, this.dateType, this.timeZone);
        const nextGroupDay = getTimelineGroupDay(asset, this.dateType, this.timeZone);
        if (
          prevDate.year !== nextDate.year ||
          prevDate.month !== nextDate.month ||
          prevDate.day !== nextDate.day ||
          prevGroupDay !== nextGroupDay
        ) {
          shouldRemove = true;
          moveAssets.push({ asset, date: { year: nextDate.year, month: nextDate.month, day: nextDate.day } });
        }
      }

      unprocessedIds.delete(assetId);
      processedIds.add(assetId);

      if (shouldRemove || manager.isExcluded(asset)) {
        this.viewerAssets.splice(i, 1);
        changedGeometry = true;
      }
    }

    if (this.headerExtra !== initialHeaderExtra) {
      changedGeometry = true;
    }

    return { moveAssets, processedIds, unprocessedIds, changedGeometry };
  }

  layout(options: CommonLayoutOptions, noDefer: boolean): void {
    const manager = this.timelineMonth.timelineManager;
    if (!noDefer && !this.timelineMonth.isInOrNearViewport && !manager.isScrollingOnLoad) {
      this.deferredLayout = true;
      return;
    }

    if (manager.cells) {
      const grid = cellGrid(this.viewerAssets.length, manager.viewportWidth, manager.cells);
      this.width = grid.width;
      this.height = grid.height;
      for (let i = 0; i < this.viewerAssets.length; i++) {
        this.viewerAssets[i].position = grid.position(i);
      }
      this.updateAssetBoundaries();
      return;
    }

    const assets = this.viewerAssets.map((entry) => entry.asset);
    const geometry = getJustifiedLayoutFromAssets(assets, options);
    this.width = geometry.containerWidth;
    this.height = assets.length === 0 ? 0 : geometry.containerHeight;
    for (let i = 0; i < this.viewerAssets.length; i++) {
      this.viewerAssets[i].position = geometry.getPosition(i);
    }
    this.updateAssetBoundaries();
  }

  updateAssetBoundaries(): void {
    const assets = this.viewerAssets;
    if (assets.length === 0 || !assets[0].position) {
      if (this.activeViewerAssets.length > 0) {
        this.activeViewerAssets = [];
      }
      this.isInOrNearViewport = false;
      return;
    }

    const manager = this.timelineMonth.timelineManager;
    const { top: winTop, bottom: winBottom } = manager.visibleWindow;
    const offset = this.absoluteTimelineDayTop;
    const header = manager.headerHeight;
    const minVisible = winTop - header - EXPAND_TOP - offset;
    const maxVisible = winBottom + header + EXPAND_BOTTOM - offset;

    const startIdx = findFirstIndexAtOrAfter(assets, minVisible, (pos) => pos.top + pos.height);
    const endIdx = findFirstIndexAtOrAfter(assets, maxVisible, (pos) => pos.top) - 1;
    const visibleCount = endIdx >= startIdx && startIdx < assets.length ? endIdx - startIdx + 1 : 0;

    const current = this.activeViewerAssets;
    let sameSlice = current.length === visibleCount;
    if (sameSlice) {
      for (let i = 0; i < visibleCount; i++) {
        if (current[i] !== assets[startIdx + i]) {
          sameSlice = false;
          break;
        }
      }
    }

    if (!sameSlice) {
      this.activeViewerAssets = visibleCount > 0 ? assets.slice(startIdx, startIdx + visibleCount) : [];
    }
    this.isInOrNearViewport = visibleCount > 0;
  }
}
