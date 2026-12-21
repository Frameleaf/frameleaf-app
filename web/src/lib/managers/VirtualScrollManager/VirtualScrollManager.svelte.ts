import { debounce, isEqual } from 'lodash-es';
import type { CellGridOptions } from '$lib/frameleaf/library-grid';

type LayoutConfig = {
  headerHeight: number;
  rowHeight: number;
  gap: number;
  /** Stretch the final row of each day group to fill available timeline width. */
  fillRowWidth: boolean;
  /** Fixed cell grid layout (Browse/Work square grids), or `null` for justified rows. */
  cells: CellGridOptions | null;
  /** Extra vertical pitch below each justified row for caption text. */
  captionHeight: number;
  /** Place every day group on its own full-width row rather than packing short days side by side. */
  dayRows: boolean;
  /** Extra day header height on mobile when place names wrap onto a second line. */
  placeLineHeight: number;
  /** Flow justified rows continuously across month boundaries (Comfortable Browse/Work). */
  continuousRows: boolean;
};

const DEFAULT_LAYOUT: LayoutConfig = {
  headerHeight: 48,
  rowHeight: 235,
  gap: 12,
  fillRowWidth: false,
  cells: null,
  captionHeight: 0,
  dayRows: false,
  placeLineHeight: 0,
  continuousRows: false,
};

const IDLE_RESET_MS = 1000;

export abstract class VirtualScrollManager {
  topSectionHeight = $state(0);
  bodySectionHeight = $state(0);
  bottomSectionHeight = $state(0);
  totalViewerHeight = $derived(this.topSectionHeight + this.bodySectionHeight + this.bottomSectionHeight);

  #viewHeight = $state(0);
  #viewWidth = $state(0);
  #scrollPosition = $state(0);

  visibleWindow = $derived({
    top: this.#scrollPosition,
    bottom: this.#scrollPosition + this.#viewHeight,
  });

  #layout = $state<Omit<LayoutConfig, 'cells'>>({
    headerHeight: DEFAULT_LAYOUT.headerHeight,
    rowHeight: DEFAULT_LAYOUT.rowHeight,
    gap: DEFAULT_LAYOUT.gap,
    fillRowWidth: DEFAULT_LAYOUT.fillRowWidth,
    captionHeight: DEFAULT_LAYOUT.captionHeight,
    dayRows: DEFAULT_LAYOUT.dayRows,
    placeLineHeight: DEFAULT_LAYOUT.placeLineHeight,
    continuousRows: DEFAULT_LAYOUT.continuousRows,
  });
  #cells = $state.raw<CellGridOptions | null>(DEFAULT_LAYOUT.cells);

  #isScrolling = $state(false);
  #transitionsSuspended = $state(false);

  #clearScrolling = debounce(() => {
    this.#isScrolling = false;
  }, IDLE_RESET_MS);

  #clearSuspendTransitions = debounce(() => {
    this.suspendTransitions = false;
  }, IDLE_RESET_MS);

  #justifiedOptions = $derived({
    spacing: this.#layout.continuousRows ? this.#layout.gap : 2,
    heightTolerance: 0.5,
    balanced: this.#layout.continuousRows,
    rowHeight: this.#layout.rowHeight,
    rowWidth: Math.floor(this.#viewWidth),
    fillRowWidth: this.#layout.fillRowWidth,
    captionHeight: this.#layout.captionHeight,
  });

  constructor() {
    this.setLayoutOptions();
  }

  get scrollTop(): number {
    return 0;
  }

  get justifiedLayoutOptions() {
    return this.#justifiedOptions;
  }

  get maxScroll(): number {
    return this.totalViewerHeight - this.#viewHeight;
  }

  get maxScrollPercent(): number {
    const total = this.totalViewerHeight;
    return (total - this.#viewHeight) / total;
  }

  get headerHeight(): number {
    return this.#layout.headerHeight;
  }

  get gap(): number {
    return this.#layout.gap;
  }

  get rowHeight(): number {
    return this.#layout.rowHeight;
  }

  get fillRowWidth(): boolean {
    return this.#layout.fillRowWidth;
  }

  /** Height reserved below each justified row for captions, or 0. */
  get captionHeight(): number {
    return this.#layout.captionHeight;
  }

  /** Active cell grid options for Browse/Work, or `null` for justified rows. */
  get cells(): CellGridOptions | null {
    return this.#cells;
  }

  /** Whether every day group starts on its own full-width row. */
  get dayRows(): boolean {
    return this.#layout.dayRows;
  }

  /** Extra header height on mobile for a day's places line, or 0. */
  get placeLineHeight(): number {
    return this.#layout.placeLineHeight;
  }

  /** Whether justified rows flow continuously across the full library. */
  get continuousRows(): boolean {
    return this.#layout.continuousRows;
  }

  get scrolling(): boolean {
    return this.#isScrolling;
  }

  set scrolling(active: boolean) {
    this.#isScrolling = active;
    if (active) {
      this.suspendTransitions = true;
      this.#clearScrolling();
    }
  }

  get suspendTransitions(): boolean {
    return this.#transitionsSuspended;
  }

  set suspendTransitions(suspended: boolean) {
    this.#transitionsSuspended = suspended;
    if (suspended) {
      this.#clearSuspendTransitions();
    }
  }

  get viewportWidth(): number {
    return this.#viewWidth;
  }

  set viewportWidth(width: number) {
    const widthChanged = width !== this.#viewWidth;
    this.#viewWidth = width;
    this.suspendTransitions = true;
    this.updateViewportGeometry(widthChanged);
  }

  get viewportHeight(): number {
    return this.#viewHeight;
  }

  set viewportHeight(height: number) {
    this.#viewHeight = height;
    this.suspendTransitions = true;
    this.updateViewportGeometry(false);
  }

  /** Updates both viewport axes in one pass so geometry only recalculates once. */
  protected setViewportSize(width: number, height: number): void {
    const widthChanged = width !== this.#viewWidth;
    this.#viewWidth = width;
    this.#viewHeight = height;
    this.suspendTransitions = true;
    this.updateViewportGeometry(widthChanged);
  }

  get hasEmptyViewport(): boolean {
    return this.#viewWidth === 0 || this.#viewHeight === 0;
  }

  protected updateViewportProximities(): void {}

  protected updateViewportGeometry(_: boolean): void {}

  setLayoutOptions(options: Partial<LayoutConfig> = {}): void {
    const next: LayoutConfig = { ...DEFAULT_LAYOUT, ...options };
    const scalarKeys = [
      'headerHeight',
      'gap',
      'rowHeight',
      'fillRowWidth',
      'captionHeight',
      'dayRows',
      'placeLineHeight',
      'continuousRows',
    ] as const;

    let changed = false;
    for (const key of scalarKeys) {
      if (this.#layout[key] !== next[key]) {
        (this.#layout[key] as LayoutConfig[typeof key]) = next[key];
        changed = true;
      }
    }

    if (!isEqual(this.#cells, next.cells)) {
      this.#cells = next.cells;
      changed = true;
    }

    if (changed) {
      this.refreshLayout();
    }
  }

  updateSlidingWindow(): void {
    const top = this.scrollTop;
    if (this.#scrollPosition !== top) {
      this.#scrollPosition = top;
      this.updateViewportProximities();
    }
  }

  refreshLayout(): void {
    this.updateViewportProximities();
  }

  destroy(): void {
    this.#clearScrolling.cancel();
    this.#clearSuspendTransitions.cancel();
  }
}
