<script lang="ts" generics="T extends PersonResponseDto">
  import type { PersonResponseDto } from '@frameleaf/sdk';
  import { onDestroy, untrack, type Snippet } from 'svelte';
  import { listEnter, listFlip, listLeave } from '$lib/components/frameleaf/people/list-motion';
  import { cellGrid } from '$lib/frameleaf/library-grid';
  import { FLIP_TILE_LIMIT } from '$lib/frameleaf/motion';

  interface GridMetrics {
    columns: number;
    gap: number;
    cellHeight: number;
    width: number;
    viewportHeight: number;
  }

  interface PeopleInfiniteScrollProps {
    people: T[];
    managed?: boolean;
    hasNextPage?: boolean;
    loadNextPage: () => void;
    children?: Snippet<[{ person: T; index: number }]>;
  }

  const ROW_OVERSCAN = 3;
  const INITIAL_UNMEASURED_COUNT = 60;

  let {
    people,
    managed = false,
    hasNextPage = undefined,
    loadNextPage,
    children,
  }: PeopleInfiniteScrollProps = $props();

  let containerEl = $state<HTMLElement | undefined>();
  let metrics = $state<GridMetrics | null | false>(null);
  let currentScrollTop = $state(0);
  let gridTopOffset = $state(0);

  const usesWindowing = $derived(people.length > FLIP_TILE_LIMIT);
  const motionConfig = $derived({ count: people.length });

  function findScrollAncestor(node: HTMLElement): HTMLElement | null {
    let cursor = node.parentElement;
    while (cursor) {
      const overflowY = getComputedStyle(cursor).overflowY;
      if (overflowY === 'auto' || overflowY === 'scroll') {
        return cursor;
      }
      cursor = cursor.parentElement;
    }
    return null;
  }

  function metricsChanged(prev: GridMetrics | null | false, next: GridMetrics): boolean {
    if (!prev) {
      return true;
    }
    return (
      prev.columns !== next.columns ||
      prev.gap !== next.gap ||
      prev.cellHeight !== next.cellHeight ||
      prev.width !== next.width ||
      prev.viewportHeight !== next.viewportHeight
    );
  }

  $effect(() => {
    const el = containerEl;
    if (!el || !usesWindowing) {
      metrics = null;
      return;
    }

    const scrollHost = findScrollAncestor(el);
    const viewportEl = scrollHost ?? document.documentElement;

    const syncScroll = (): number => {
      const pos = scrollHost ? scrollHost.scrollTop : scrollY;
      currentScrollTop = pos;
      return pos;
    };

    const computeLayout = () => {
      const scrollPos = syncScroll();
      const computed = getComputedStyle(el);
      const columnCount = computed.gridTemplateColumns.split(' ').filter(Boolean).length;
      const firstCellHeight = el.firstElementChild?.getBoundingClientRect().height ?? 0;

      if (viewportEl.clientHeight <= 0 || columnCount === 0 || firstCellHeight <= 0) {
        metrics = false;
        return;
      }

      const hostTop = scrollHost ? scrollHost.getBoundingClientRect().top : 0;
      gridTopOffset = el.getBoundingClientRect().top - hostTop + scrollPos;

      const snapshot: GridMetrics = {
        columns: columnCount,
        gap: Number(computed.rowGap.replace(/px$/i, '')) || 0,
        cellHeight: firstCellHeight,
        width: el.clientWidth,
        viewportHeight: viewportEl.clientHeight,
      };

      const previous = untrack(() => metrics);
      if (metricsChanged(previous, snapshot)) {
        metrics = snapshot;
      }
    };

    computeLayout();

    const resizeObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(computeLayout) : undefined;
    resizeObserver?.observe(viewportEl);
    resizeObserver?.observe(el);

    const scrollTarget: HTMLElement | typeof globalThis = scrollHost ?? globalThis;
    scrollTarget.addEventListener('scroll', syncScroll, { passive: true });

    return () => {
      resizeObserver?.disconnect();
      scrollTarget.removeEventListener('scroll', syncScroll);
    };
  });

  const windowSlice = $derived.by(() => {
    const fullRange = { start: 0, end: people.length, padTop: 0, totalHeight: 0 };
    if (!usesWindowing || metrics === false) {
      return fullRange;
    }
    if (metrics === null) {
      return { ...fullRange, end: Math.min(people.length, INITIAL_UNMEASURED_COUNT) };
    }

    const { columns, gap, cellHeight, width, viewportHeight } = metrics;
    const layout = cellGrid(people.length, width, {
      minCellWidth: 1,
      aspect: 1,
      gap,
      captionHeight: 0,
      columns,
      imageHeight: cellHeight,
    });

    const clampedTop = Math.min(Math.max(0, currentScrollTop - gridTopOffset), Math.max(0, layout.height - 1));
    const { start, end } = layout.range(clampedTop, clampedTop + viewportHeight, ROW_OVERSCAN);
    const padTop = (start / columns) * layout.rowPitch;
    return { start, end, padTop, totalHeight: layout.height };
  });

  const renderedPeople = $derived(
    windowSlice.start === 0 && windowSlice.end === people.length
      ? people
      : people.slice(windowSlice.start, windowSlice.end),
  );

  let sentinelEl: Element | undefined;
  let disposed = false;

  const sentinelObserver = new IntersectionObserver((entries) => {
    const matched = entries.find((entry) => entry.target === sentinelEl);
    if (!disposed && hasNextPage && matched?.isIntersecting) {
      loadNextPage();
    }
  });

  onDestroy(() => {
    disposed = true;
    sentinelObserver.disconnect();
  });

  $effect(() => {
    sentinelObserver.disconnect();
    sentinelEl = undefined;

    const tailMounted = people.length > 0 && windowSlice.end === people.length;
    const lastNode = tailMounted ? (containerEl?.lastElementChild ?? undefined) : undefined;
    if (!lastNode || !hasNextPage) {
      return;
    }

    sentinelEl = lastNode;
    sentinelObserver.observe(lastNode);
  });
</script>

<div
  class={managed ? 'managed-grid' : 'library-grid'}
  class:windowed={windowSlice.totalHeight > 0}
  style:padding-top={windowSlice.padTop > 0 ? `${windowSlice.padTop}px` : undefined}
  style:min-height={windowSlice.totalHeight > 0 ? `${windowSlice.totalHeight}px` : undefined}
  bind:this={containerEl}
>
  {#each renderedPeople as person, localIdx (person.id)}
    <div class="cell" animate:listFlip={motionConfig} in:listEnter={motionConfig} out:listLeave={motionConfig}>
      {@render children?.({ person, index: windowSlice.start + localIdx })}
    </div>
  {/each}
</div>

<style>
  .library-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(196px, 1fr));
    gap: var(--fl-space-5);
  }

  .managed-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(160px, 1fr));
    gap: var(--fl-space-4);
  }

  .windowed {
    box-sizing: border-box;
    align-content: start;
  }

  .cell {
    min-width: 0;
  }

  @media (max-width: 700px) {
    .library-grid {
      grid-template-columns: repeat(auto-fill, minmax(140px, 1fr));
      gap: var(--fl-space-2);
    }

    .managed-grid {
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: var(--fl-space-2);
    }
  }
</style>
