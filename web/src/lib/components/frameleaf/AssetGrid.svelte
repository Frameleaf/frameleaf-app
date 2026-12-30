<script lang="ts">
  /**
   * The Frameleaf grid over a flat, paged list of results (FL-33 cleanup).
   *
   * `LibraryTimeline` draws the library, where the timeline manager owns buckets, months and days.
   * Search results, the Best Photos ranking and a collection's photos are not that: they are an
   * ordered page of assets the page itself fetched, with no date buckets and no scrubber. This is
   * the same justified layout and the same `AssetTile` for that shape, bound to the same library
   * session, so a selection made here reaches the Frameleaf selection bar exactly as one made in
   * the timeline does.
   *
   * It replaces the legacy shared gallery grid. In the Timeline layout it lays out with
   * `getJustifiedLayoutFromAssets`; in Browse and Work it draws the same cell grids as the library
   * (FL-33: Browse's dense square grid, Work's 3:2 grid with captions), scaled by the per-device
   * Thumbnail size, and mounts only the rows in or near the viewport. It asks the page for the next
   * page when the end comes into view; it owns no viewer, no keyboard map and no actions — the page
   * mounts the viewer and the session carries the selection.
   */
  import BookmarkCard from '$lib/components/frameleaf/BookmarkCard.svelte';
  import { libraryGridEntries, type LibraryGridEntry } from '$lib/frameleaf/library-grid-items';
  import type { BookmarkResponseDto, LibraryItemDto } from '@frameleaf/sdk';
  import AssetTile from '$lib/components/frameleaf/AssetTile.svelte';
  import { bindGridZoom } from '$lib/frameleaf/grid-zoom';
  import {
    cellGrid,
    cellGridOptions,
    timelineRowHeight,
    type CellGridOptions,
    type TileLayout,
    LOOK2_GAP,
  } from '$lib/frameleaf/library-grid';
  import { libraryGridPreferences, type LibraryGridPreferences } from '$lib/frameleaf/library-grid-preferences.svelte';
  import { captionsFor } from '$lib/frameleaf/library-view';
  import { libraryView } from '$lib/frameleaf/library-view.svelte';
  import { animateFlip } from '$lib/frameleaf/motion';
  import type { LibrarySessionStore } from '$lib/frameleaf/library-session.svelte';
  import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { mediaQueryManager } from '$lib/stores/media-query-manager.svelte';
  import type { TimelineAsset } from '$lib/managers/timeline-manager/types';
  import { filledJustifiedLayout } from '$lib/frameleaf/justified-rows';
  import type { Snippet } from 'svelte';

  type Props = {
    /** The results, in the order the page loaded them. */
    assets?: TimelineAsset[];
    items?: LibraryItemDto[];
    preferences?: LibraryGridPreferences;
    onOpenBookmark?: (bookmark: BookmarkResponseDto) => void;
    session: LibrarySessionStore;
    /** Ask for the next page. Fired once per end-of-list intersection. */
    onEndReached?: () => void;
    /** Open an item. Nothing opens when it is absent, so a picking grid simply selects. */
    onOpen?: (asset: TimelineAsset) => void;
    /** Picking mode: a plain click selects instead of opening. */
    selectionMode?: boolean;
    /** With `selectionMode`, a pick replaces the selection instead of adding to it. */
    singleSelect?: boolean;
    onSelect?: (asset: TimelineAsset) => void;
    /** Rating override; by default each tile shows the asset's own rating. */
    ratingFor?: (asset: TimelineAsset) => number | null;
    /** The tile layout; by default the session's (Timeline, Browse or Work). */
    layout?: TileLayout;
    /** Frameleaf 2.0's photos: a hairline between them, and a caption in Work only when View asks for one. */
    look2?: boolean;
    /**
     * A public shared-link page: the plain Browse grid whatever this device last used, and no zoom
     * (LibraryView `publicView`). Defaults to whether this session is a shared link.
     */
    publicView?: boolean;
    /** Extra chrome drawn over every tile. */
    tileOverlay?: Snippet<[TimelineAsset]>;
    /**
     * Drawn in a tile's cell, before the tile and outside it, so it can sit on the seam with the tile
     * before and take keyboard focus (FL-1936 "Add text"). `rowStart` says the tile begins a row.
     */
    cellOverlay?: Snippet<[TimelineAsset, { rowStart: boolean }]>;
    /** Right-click (or Shift+F10) on a tile. */
    onContextMenu?: (asset: TimelineAsset, event: MouseEvent) => void;
    /**
     * A fixed cell grid of square tiles, whatever the session's layout or Thumbnail size (the
     * Folders file grid, FL-46: `discovery.css` `.dv-file-grid`). Its `captionHeight` is the space
     * under each tile where `caption` is drawn. No pinch or keyboard zoom applies to it.
     */
    cellOptions?: CellGridOptions;
    /** Drawn under each tile of a `cellOptions` grid, inside its caption space. */
    caption?: Snippet<[TimelineAsset]>;
    /** Whether an item's original is offline (an external library file that went missing). */
    offlineFor?: (asset: TimelineAsset) => boolean;
    /** Rendered above the grid, inside the same scroll container. */
    header?: Snippet;
    empty?: Snippet;
    /**
     * Every id in visible order when this grid shows one section of a longer list (FL-1393), so a
     * shift-click range can start in one section and end in another. By default the grid's own order.
     */
    rangeIds?: string[];
  };

  let {
    assets = [],
    items,
    preferences = libraryGridPreferences,
    onOpenBookmark,
    session,
    onEndReached,
    onOpen,
    selectionMode = false,
    singleSelect = false,
    onSelect,
    ratingFor,
    layout,
    look2 = false,
    publicView = authManager.isSharedLink,
    tileOverlay,
    cellOverlay,
    onContextMenu,
    cellOptions,
    caption,
    offlineFor,
    header,
    empty,
    rangeIds,
  }: Props = $props();

  /** Rows mounted above and below the viewport, so a fast scroll does not show empty cells. */
  const OVERSCAN_ROWS = 3;

  let width = $state(0);
  let sentinel = $state<HTMLElement>();
  let rowsElement = $state<HTMLElement>();
  let root = $state<HTMLElement>();

  const entries = $derived<LibraryGridEntry[]>(
    items ? libraryGridEntries(items) : assets.map((asset) => ({ kind: 'asset', key: asset.id, asset })),
  );
  const maxMd = $derived(mediaQueryManager.maxMd);
  const selection = $derived(session.selection);
  const selected = $derived(session.selectionSet);
  const selecting = $derived(selection.length > 0 || (selectionMode && !singleSelect));

  const tileLayout = $derived<TileLayout>(publicView || cellOptions ? 'browse' : (layout ?? session.layout));
  const cells = $derived.by(() => {
    if (cellOptions || tileLayout === 'timeline') {
      return cellOptions ?? null;
    }
    const options = cellGridOptions(tileLayout, preferences.thumbnailSize, preferences.phone);
    if (!look2 || tileLayout === 'list') {
      return options;
    }
    const { time, names } = captionsFor(libraryView.value, tileLayout);
    return { ...options, gap: LOOK2_GAP, captionHeight: time || names ? options.captionHeight : 0 };
  });
  const grid = $derived(cells ? cellGrid(entries.length, width, cells) : null);

  /**
   * Where the rows sit in their scroller and how tall its frame is, measured when either resizes;
   * the scroll offset alone is read while scrolling, so scrolling never forces a layout.
   */
  let scrollTop = $state(0);
  let rowsOffset = $state(0);
  // The window until the scroller is measured, so the first render mounts one screen, not every result.
  let frameHeight = $state(typeof innerHeight === 'number' && innerHeight > 0 ? innerHeight : Infinity);
  /** The viewport, in the grid's own coordinates; the whole grid until it has been measured. */
  const viewTop = $derived(frameHeight === Infinity ? 0 : scrollTop - rowsOffset);
  const viewBottom = $derived(frameHeight === Infinity ? Infinity : viewTop + frameHeight);

  const scrollParentOf = (element: HTMLElement): HTMLElement | null => {
    for (let node = element.parentElement; node; node = node.parentElement) {
      const overflow = getComputedStyle(node).overflowY;
      if (overflow === 'auto' || overflow === 'scroll') {
        return node;
      }
    }
    return null;
  };

  $effect(() => {
    const element = rowsElement;
    if (!element) {
      return;
    }
    const scroller = scrollParentOf(element);
    const frame = scroller ?? document.documentElement;
    const readScroll = () => {
      scrollTop = scroller ? scroller.scrollTop : scrollY;
    };
    const measure = () => {
      readScroll();
      const frameTop = scroller ? scroller.getBoundingClientRect().top : 0;
      rowsOffset = element.getBoundingClientRect().top - frameTop + scrollTop;
      // Nothing measurable (a hidden page, or a test DOM): mount everything rather than nothing.
      frameHeight = frame.clientHeight > 0 ? frame.clientHeight : Infinity;
    };
    measure();
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : undefined;
    observer?.observe(frame);
    observer?.observe(element);
    const target: HTMLElement | typeof globalThis = scroller ?? globalThis;
    target.addEventListener('scroll', readScroll, { passive: true });
    return () => {
      observer?.disconnect();
      target.removeEventListener('scroll', readScroll);
    };
  });

  /**
   * Browse and Work zoom with pinch, Ctrl-scroll and + / − (template `App.jsx` `zoomGrid`): one
   * step of the per-device Thumbnail size, with the tiles sliding to their new boxes (instant under
   * Reduce Motion).
   */
  $effect(() => {
    const element = root;
    if (!element || !cells || publicView || cellOptions) {
      return;
    }
    return bindGridZoom(element, {
      onZoom: (direction) => {
        const next = preferences.nextSize(direction);
        if (next !== null) {
          animateFlip(element, () => (preferences.thumbnailSize = next));
        }
      },
      // No zoom under any open viewer: a video viewer leaves + and − unclaimed.
      enabled: () => !assetViewerManager.isViewing,
    });
  });

  const justifiedRowHeight = $derived(timelineRowHeight(maxMd ? 100 : 235, preferences.thumbnailSize));
  const geometry = $derived(
    filledJustifiedLayout(grid ? [] : entries.map((entry) => (entry.kind === 'asset' ? entry.asset.ratio : 1)), {
      spacing: look2 ? LOOK2_GAP : maxMd ? 8 : 12,
      heightTolerance: 0.5,
      // Thumbnail size scales the Timeline rows too, as in the library.
      rowHeight: justifiedRowHeight,
      rowWidth: Math.floor(width),
      fillRowWidth: true,
    }),
  );

  /** The cells to mount: the rows in or near the viewport, never the whole result list. */
  const mounted = $derived.by(() => {
    if (grid) {
      const { start, end } = grid.range(viewTop, viewBottom, OVERSCAN_ROWS);
      return entries.slice(start, end).map((entry, offset) => ({ entry, index: start + offset }));
    }
    const count = entries.length;
    if (count === 0) {
      return [];
    }
    if (frameHeight === Infinity) {
      return entries.map((entry, index) => ({ entry, index }));
    }
    const overscanPx = OVERSCAN_ROWS * justifiedRowHeight;
    const minTop = viewTop - overscanPx;
    const maxBottom = viewBottom + overscanPx;
    let lo = 0;
    let hi = count;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const pos = geometry.getPosition(mid);
      if (pos.top + pos.height < minTop) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    const start = lo;
    lo = start;
    hi = count;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (geometry.getTop(mid) <= maxBottom) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    const end = lo;
    return entries.slice(start, end).map((entry, offset) => ({ entry, index: start + offset }));
  });

  /**
   * The end of the list asks for the next page. An observer rather than a scroll handler, so a
   * short result set that already ends inside the viewport still pages without a scroll event.
   */
  $effect(() => {
    const target = sentinel;
    if (!target || !onEndReached || typeof IntersectionObserver !== 'function') {
      return;
    }
    // An observer only reports a change: look again after each page, or an end still in view stops paging.
    void entries.length;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          onEndReached();
        }
      },
      { rootMargin: '600px 0px' },
    );
    observer.observe(target);
    return () => observer.disconnect();
  });

  /** Every id in visible order: what a shift-click range is taken against. */
  const orderedIds = $derived(rangeIds ?? entries.map((entry) => entry.key));

  const pick = (asset: TimelineAsset) => {
    if (singleSelect) {
      session.dispatch({ type: 'selection', ids: [asset.id] });
    } else {
      session.select(asset.id);
    }
    session.setScrollAnchor(asset.id);
    onSelect?.(asset);
  };

  const toggleSelect = (asset: TimelineAsset, event: MouseEvent | KeyboardEvent) => {
    if (!singleSelect && 'shiftKey' in event && event.shiftKey) {
      // The whole result set is loaded here, so the range is taken from the list itself.
      session.select(asset.id, { range: true, orderedIds });
      return;
    }
    if (singleSelect) {
      pick(asset);
      return;
    }
    session.select(asset.id);
  };

  const handleOpen = (asset: TimelineAsset) => {
    if (selectionMode || !onOpen) {
      pick(asset);
      return;
    }
    session.setScrollAnchor(asset.id);
    onOpen(asset);
  };
  const toggleBookmark = (bookmark: BookmarkResponseDto, event: MouseEvent | KeyboardEvent) => {
    const key = `bookmark:${bookmark.id}`;
    session.select(key, { range: event.shiftKey, orderedIds });
    session.setScrollAnchor(key);
  };
  const openBookmark = (bookmark: BookmarkResponseDto) => {
    if (selectionMode || !onOpenBookmark) {
      const key = `bookmark:${bookmark.id}`;
      if (singleSelect) {
        session.dispatch({ type: 'selection', ids: [key] });
      } else {
        session.select(key);
      }
    } else {
      session.setScrollAnchor(`bookmark:${bookmark.id}`);
      onOpenBookmark(bookmark);
    }
  };
</script>

<div
  class="fl-grid"
  class:is-zoomable={!!cells && !publicView && !cellOptions}
  data-testid="frameleaf-asset-grid"
  data-layout={tileLayout}
  bind:this={root}
  bind:clientWidth={width}
>
  {@render header?.()}

  {#if entries.length === 0}
    {@render empty?.()}
  {:else if width > 0}
    <!-- The justified layout needs a measured container; the first frame only measures. -->
    <div class="fl-grid-rows" bind:this={rowsElement} style:height="{grid ? grid.height : geometry.containerHeight}px">
      {#each mounted as { entry, index } (entry.key)}
        {@const position = grid ? grid.position(index) : geometry.getPosition(index)}
        <div
          class="fl-grid-cell"
          style:top="{position.top}px"
          style:inset-inline-start="{position.left}px"
          style:width="{position.width}px"
          style:height="{position.height}px"
        >
          {#if entry.kind === 'bookmark'}
            <BookmarkCard
              bookmark={entry.bookmark}
              selected={selected.has(entry.key)}
              {selecting}
              onOpen={openBookmark}
              onToggleSelect={toggleBookmark}
              onFocus={() => session.setScrollAnchor(entry.key)}
            />
          {:else}
            {@const asset = entry.asset}
            {@render cellOverlay?.(asset, { rowStart: position.left <= 0 })}
            <AssetTile
              {asset}
              width={position.width}
              height={caption && cellOptions
                ? Math.max(1, position.height - cellOptions.captionHeight)
                : position.height}
              selected={selected.has(asset.id)}
              {selecting}
              layout={tileLayout}
              rating={ratingFor?.(asset)}
              captionHeight={cellOptions ? 0 : (cells?.captionHeight ?? 0)}
              offline={offlineFor?.(asset) ?? false}
              showFileName={preferences === libraryGridPreferences
                ? libraryView.value.workNames
                : preferences.showFileNames}
              showTime={!look2 ||
                !cells ||
                tileLayout === 'list' ||
                tileLayout === 'timeline' ||
                captionsFor(libraryView.value, tileLayout).time}
              onOpen={handleOpen}
              onToggleSelect={toggleSelect}
              onFocus={(focused) => session.setScrollAnchor(focused.id)}
              overlay={tileOverlay}
              quickActions={onContextMenu ? { onContextMenu: (event) => onContextMenu(asset, event) } : null}
            />
            {#if caption && cellOptions}
              <div class="fl-grid-caption" style:height="{cellOptions.captionHeight}px">{@render caption(asset)}</div>
            {/if}
          {/if}
        </div>
      {/each}
    </div>
    <div class="fl-grid-end" bind:this={sentinel} aria-hidden="true"></div>
  {/if}
</div>

<style>
  .fl-grid {
    position: relative;
    width: 100%;
  }
  /* A two-finger pinch zooms the grid, not the page. */
  .fl-grid.is-zoomable {
    touch-action: pan-y;
  }
  .fl-grid-rows {
    position: relative;
    overflow: clip;
  }
  .fl-grid-cell {
    position: absolute;
  }
  .fl-grid-caption {
    min-width: 0;
    overflow: hidden;
  }
  .fl-grid-end {
    height: 1px;
  }
</style>
