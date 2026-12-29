import { untrack } from 'svelte';
import { cellGrid } from '$lib/frameleaf/library-grid';

export interface VirtualGridWindowOptions {
  /** Below or at this item count, every item is mounted without windowing. */
  threshold?: number;
  /** Extra rows kept mounted above and below the viewport. */
  overscanRows?: number;
  /** Initial slice mounted before the grid has been measured so a row height can be read. */
  unmeasuredCount?: number;
  /** When false, disables windowing and mounts every item (for example, a non-grid layout). */
  enabled?: () => boolean;
  /** Reactive value whose changes trigger a fresh measurement (for example, tile size or captions). */
  measureKey?: () => unknown;
}

type MeasuredGrid = {
  columns: number;
  gap: number;
  cellHeight: number;
  width: number;
  frameHeight: number;
};

const DEFAULT_THRESHOLD = 120;
const DEFAULT_OVERSCAN_ROWS = 3;
const DEFAULT_UNMEASURED_COUNT = 60;

/** Nearest ancestor that scrolls vertically, or null when the document scrolls. */
export const scrollParentOf = (element: HTMLElement): HTMLElement | null => {
  for (let node = element.parentElement; node; node = node.parentElement) {
    const overflow = getComputedStyle(node).overflowY;
    if (overflow === 'auto' || overflow === 'scroll') {
      return node;
    }
  }
  return null;
};

/**
 * Windowing state for a CSS Grid with uniform or near-uniform rows.
 *
 * Keeps only the visible rows plus an overscan buffer mounted in the DOM, reserving the space above
 * with `padding-top` and the full grid height with `min-height` (requires `box-sizing: border-box`
 * and `align-content: start` on the grid element when `height > 0`).
 *
 * When layout cannot be measured (for example in jsdom/happy-dom unit tests or a hidden container),
 * falls back to mounting every item rather than rendering nothing.
 */
export class VirtualGridWindow {
  readonly #count: () => number;
  readonly #threshold: number;
  readonly #overscanRows: number;
  readonly #unmeasuredCount: number;
  readonly #enabled: () => boolean;
  readonly #measureKey: (() => unknown) | undefined;

  /** `null` until measured; `false` when nothing is measurable (a hidden page, or a test DOM). */
  #measured = $state.raw<false | null | MeasuredGrid>(null);
  #scrollTop = $state(0);
  #rowsOffset = $state(0);

  constructor(count: () => number, options: VirtualGridWindowOptions = {}) {
    this.#count = count;
    this.#threshold = options.threshold ?? DEFAULT_THRESHOLD;
    this.#overscanRows = options.overscanRows ?? DEFAULT_OVERSCAN_ROWS;
    this.#unmeasuredCount = options.unmeasuredCount ?? DEFAULT_UNMEASURED_COUNT;
    this.#enabled = options.enabled ?? (() => true);
    this.#measureKey = options.measureKey;
  }

  readonly windowed = $derived.by(() => this.#enabled() && this.#count() > this.#threshold);

  readonly window = $derived.by(() => {
    const total = this.#count();
    const all = { start: 0, end: total, before: 0, height: 0 };
    if (!this.windowed || this.#measured === false) {
      return all;
    }
    if (this.#measured === null) {
      return { ...all, end: Math.min(total, this.#unmeasuredCount) };
    }
    const { columns, gap, cellHeight, width, frameHeight } = this.#measured;
    const rows = cellGrid(total, width, {
      minCellWidth: 1,
      aspect: 1,
      gap,
      captionHeight: 0,
      columns,
      imageHeight: cellHeight,
    });
    // Kept inside the grid: scrolled past either end, the rows at that end stay mounted, never all of them.
    const viewTop = Math.min(Math.max(0, this.#scrollTop - this.#rowsOffset), Math.max(0, rows.height - 1));
    const { start, end } = rows.range(viewTop, viewTop + frameHeight, this.#overscanRows);
    return { start, end, before: (start / columns) * rows.rowPitch, height: rows.height };
  });

  get start(): number {
    return this.window.start;
  }

  get end(): number {
    return this.window.end;
  }

  get before(): number {
    return this.window.before;
  }

  get height(): number {
    return this.window.height;
  }

  /** Slice `items` to the currently mounted window, returning `items` untouched when unwindowed. */
  slice<T>(items: readonly T[]): readonly T[] {
    const { start, end } = this.window;
    return start === 0 && end === items.length ? items : items.slice(start, end);
  }

  /**
   * Call inside a component `$effect(() => gridWindow.observe(element))` to measure the grid and
   * subscribe to scroll and resize events. Returns a cleanup function for the effect.
   */
  observe(element: HTMLElement | undefined): (() => void) | undefined {
    // Track optional layout changes (e.g. tile size or caption visibility) so geometry re-measures.
    this.#measureKey?.();
    if (!element || !this.windowed) {
      this.#measured = null;
      return;
    }
    const scroller = scrollParentOf(element);
    const frame = scroller ?? document.documentElement;
    // Only writes: reading reactive state here would re-run the caller's effect on every scroll.
    const readScroll = () => {
      const scrolled = (this.#scrollTop = scroller ? scroller.scrollTop : scrollY);
      // The grid's own top, without the room it leaves for the rows above the window. Read each time: what stands
      // above the grid may have grown without a change here.
      const frameTop = scroller ? scroller.getBoundingClientRect().top : 0;
      this.#rowsOffset = element.getBoundingClientRect().top - frameTop + scrolled;
    };
    const measure = () => {
      readScroll();
      const style = getComputedStyle(element);
      const tracks = style.gridTemplateColumns.trim();
      const columns = tracks && tracks !== 'none' ? tracks.split(/\s+/).filter(Boolean).length : 0;
      const sampleCount = Math.min(Math.max(1, columns), element.children.length);
      let cellHeight = 0;
      for (let index = 0; index < sampleCount; index++) {
        const height = element.children[index].getBoundingClientRect().height;
        if (height > cellHeight) {
          cellHeight = height;
        }
      }
      if (frame.clientHeight <= 0 || columns === 0 || cellHeight <= 0) {
        // If an offscreen ancestor uses `content-visibility: auto`, layout is intentionally skipped
        // until scrolled near the viewport — keep the bounded initial slice until ResizeObserver fires.
        if (
          typeof element.checkVisibility === 'function' &&
          !element.checkVisibility({ contentVisibilityAuto: true })
        ) {
          this.#measured = null;
          return;
        }
        // Nothing measurable: mount everything rather than nothing.
        this.#measured = false;
        return;
      }
      const next: MeasuredGrid = {
        columns,
        gap: Number(style.rowGap.replace('px', '')) || 0,
        cellHeight,
        width: element.clientWidth,
        frameHeight: frame.clientHeight,
      };
      // Untracked: this effect sets up measuring and must not re-run for what it just measured.
      const last = untrack(() => this.#measured);
      if (
        !last ||
        last.columns !== next.columns ||
        last.gap !== next.gap ||
        last.cellHeight !== next.cellHeight ||
        last.width !== next.width ||
        last.frameHeight !== next.frameHeight
      ) {
        this.#measured = next;
      }
    };
    measure();
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : undefined;
    observer?.observe(frame);
    observer?.observe(element);
    const target: HTMLElement | typeof globalThis = scroller ?? globalThis;
    // eslint-disable-next-line unicorn/prefer-observer-apis -- which rows are on screen changes with every step of the scroll
    target.addEventListener('scroll', readScroll, { passive: true });
    return () => {
      observer?.disconnect();
      target.removeEventListener('scroll', readScroll);
    };
  }
}
