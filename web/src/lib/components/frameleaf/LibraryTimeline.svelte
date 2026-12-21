<script lang="ts">
  import { groupDayAccuracy } from '$lib/frameleaf/approximate-date';
  /**
   * The Frameleaf timeline: justified rows that respect each item's aspect, sticky day headers with
   * a day select-all, and a draggable year and month scrubber.
   *
   * Ported for FL-33 from `design/frameleaf/template/src/TimelineLibrary.jsx`. The prototype holds
   * the whole library in memory and lays all of it out; production does not. This component drives
   * the existing `TimelineManager`, so months are loaded, laid out and mounted a bucket at a time,
   * and the justified layout runs inside the manager (`fillRowWidth`) rather than over a list of
   * assets here.
   *
   * Selection, the open item and the page state come from the one live library session, so the
   * Browse and Work layouts show the same state without rebuilding it.
   */
  import { afterNavigate, beforeNavigate } from '$app/navigation';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import LibraryDayGroup from '$lib/components/frameleaf/LibraryDayGroup.svelte';
  import LibraryGroupHeader from '$lib/components/frameleaf/LibraryGroupHeader.svelte';
  import TimelineCards from '$lib/components/frameleaf/TimelineCards.svelte';
  import { bindGridZoom } from '$lib/frameleaf/grid-zoom';
  import {
    cellGridOptions,
    stepThumbnailSize,
    THUMBNAIL_SIZE_DEFAULT,
    timelineRowHeight,
    type TileLayout,
    WORK_CAPTION_HEIGHT,
  } from '$lib/frameleaf/library-grid';
  import type { TileQuickActions } from '$lib/frameleaf/tile-actions';
  import { formatLuxon } from '$lib/frameleaf/date-format';
  import { libraryGridPreferences } from '$lib/frameleaf/library-grid-preferences.svelte';
  import { captureLibraryAnchor, restoreLibraryAnchor, type LibraryAnchor } from '$lib/frameleaf/library-layout';
  import { groupSelectionState } from '$lib/frameleaf/library-session';
  import { selectGroupAfterLoading, type GroupLoadOutcome } from '$lib/frameleaf/timeline-group-load';
  import { isMacPlatform } from '$lib/frameleaf/library-shortcuts';
  import { animateFlip, motionScrollBehavior } from '$lib/frameleaf/motion';
  import { slidingPlate } from '$lib/components/timeline/sliding-plate';
  import { dissolveView } from '$lib/components/timeline/view-dissolve';
  import type { TimelineCardTarget } from '$lib/frameleaf/timeline-cards';
  import YearScrubber from '$lib/components/frameleaf/YearScrubber.svelte';
  import Skeleton from '$lib/elements/Skeleton.svelte';
  import type { LibrarySessionStore } from '$lib/frameleaf/library-session.svelte';
  import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
  import { isIntersecting } from '$lib/managers/timeline-manager/internal/intersection-support.svelte';
  import type { TimelineDay } from '$lib/managers/timeline-manager/timeline-day.svelte';
  import type { TimelineManager } from '$lib/managers/timeline-manager/timeline-manager.svelte';
  import type { TimelineMonth } from '$lib/managers/timeline-manager/timeline-month.svelte';
  import type { TimelineAsset, TimelineGrouping, ViewportTopMonth } from '$lib/managers/timeline-manager/types';
  import { filterIsInOrNearViewport } from '$lib/managers/timeline-manager/utils.svelte';
  import type { ViewerAsset } from '$lib/managers/timeline-manager/viewer-asset.svelte';
  import { mediaQueryManager } from '$lib/stores/media-query-manager.svelte';
  import { handleError } from '$lib/utils/handle-error';
  import { isAssetViewerRoute } from '$lib/utils/navigation';
  import { hasRouterStarted } from '$lib/utils/router-started';
  import { fromTimelinePlainYearMonth, type ScrubberListener } from '$lib/utils/timeline-util';
  import { Icon } from '@frameleaf/ui';
  import { mdiArrowUp, mdiCalendarAlert } from '@mdi/js';
  import { onMount, tick, untrack, type Snippet } from 'svelte';
  import { SvelteMap } from 'svelte/reactivity';
  import { datesToCheckReason } from '$lib/utils/dates-to-check';
  import { locale, t, type Translations } from 'svelte-i18n';

  type Props = {
    timelineManager: TimelineManager;
    session: LibrarySessionStore;
    /** Rating override for an asset; by default each tile shows the asset's own rating. */
    ratingFor?: (asset: TimelineAsset) => number | null;
    /** FL-34: tiles that carry the Sensitive badge without a lock (the Locked view's rule matches). */
    sensitiveFor?: (asset: TimelineAsset) => boolean;
    /** Only the Timeline layout draws the sticky day headers; the Browse and Work grids have none. */
    showDayHeaders?: boolean;
    /**
     * The tile layout (FL-33): Timeline's justified rows, Browse's square grid or Work's 3:2 grid with
     * captions. Browse and Work are cell grids, still laid out and mounted a month at a time.
     */
    tileLayout?: TileLayout;
    /** Browse and Work in justified rows of whole photos at their own shape, as the Timeline lays them. */
    comfortable?: boolean;
    /** The per-device Thumbnail size (140–290) the grids and Timeline rows scale with. */
    thumbnailSize?: number;
    /** The captions name the file, and show the time taken (FL-1398, the View menu, per layout). */
    showFileNames?: boolean;
    showTimes?: boolean;
    /** FL-1398 "Group by": Browse and Work in sections by day, month or year. Null is one bare grid. */
    sections?: Exclude<TimelineGrouping, 'all'> | null;
    /** FL-1398: the View menu turned the year scrubber off. */
    hideScrubber?: boolean;
    /**
     * There is no Timeline to switch to (a public share is always Browse): touch and narrow screens
     * keep the thin scrubber here, so a long share can still be moved through by date.
     */
    keepThinScrubber?: boolean;
    /** Work with the panel beside the grid: the item the panel describes gets a neutral ring. */
    inPanelId?: string | null;
    /**
     * Called with a new Thumbnail size when a pinch, Ctrl-scroll or + / − zooms the Browse or Work
     * grid. Without it the grids do not zoom.
     */
    onThumbnailSizeChange?: (size: number) => void;
    /**
     * Group by day, month, year or everything (prototype `TimelineLibrary.jsx`). Applies where group
     * headers show; Browse, which has none, keeps its day flow.
     */
    grouping?: TimelineGrouping;
    /** Show the grouping control and accept ⌘/Ctrl+wheel and pinch; called with the new grouping. */
    onGroupingChange?: (grouping: TimelineGrouping) => void;
    /** Restore the scroll position from the URL's asset and from the session's scroll anchor. */
    enableRouting?: boolean;
    onOpen?: (asset: TimelineAsset) => void;
    /**
     * Picking mode: a plain click selects instead of opening the viewer. The album "add photos"
     * step, the person feature-photo picker and the geolocation utility all work this way.
     */
    selectionMode?: boolean;
    /** With `selectionMode`, a pick replaces the selection instead of adding to it. */
    singleSelect?: boolean;
    /** Called after a pick in `selectionMode`, with the asset that was picked. */
    onSelect?: (asset: TimelineAsset) => void;
    /**
     * Intercept a plain click on a tile. Return `true` when the page handled it, and the timeline
     * does nothing further; the geolocation utility reads an item's coordinates this way.
     */
    onTileClick?: (asset: TimelineAsset, event?: MouseEvent | KeyboardEvent) => boolean;
    /** Extra chrome drawn over every tile by the page that mounts the timeline. */
    tileOverlay?: Snippet<[TimelineAsset]>;
    /** The hover quick actions each tile may offer (prototype `AssetTile.jsx` `.at-actions`). */
    quickActions?: (asset: TimelineAsset) => TileQuickActions | null;
    /**
     * Timeline captions (prototype `TimelineLibrary.jsx` `showCaptions`, on in every layout but
     * Browse). Work's cell grid reserves its own caption row.
     */
    timelineCaptions?: boolean;
    /**
     * Rendered above the timeline; the results toolbar and any page header go here. With
     * `groupingInHeader` it is handed the grouping control to draw in its toolbar (FL-1391 B1).
     */
    header?: Snippet<[Snippet | undefined]>;
    /** The header has room for the Years / Months / Days / All control, so its own row is not drawn. */
    groupingInHeader?: boolean;
    empty?: Snippet;
    /**
     * FL-1410: the page can fix dates here. The Timeline then says, above its photos, how many have a
     * date that cannot be right and which years they claim, and offers this ("Fix dates").
     */
    onFixDates?: () => void;
    /**
     * The page gutter in pixels, kept inside the scroll area on both sides (LIB-P4). The scroll area
     * then reaches the page's edges, so the frosted toolbar band in `header` can span them, while
     * the header, the rows and the scrubber keep this much room from them.
     */
    gutter?: number;
    /** Rendered below the last photo, inside the scroll area (FL-1838: an album's folders in sections of their own). */
    footer?: Snippet;
  };

  let {
    timelineManager,
    session,
    ratingFor,
    sensitiveFor,
    showDayHeaders = true,
    tileLayout = 'timeline',
    comfortable = false,
    thumbnailSize = THUMBNAIL_SIZE_DEFAULT,
    showFileNames = false,
    showTimes = true,
    sections = null,
    hideScrubber = false,
    keepThinScrubber = false,
    inPanelId = null,
    onThumbnailSizeChange,
    grouping = 'days',
    onGroupingChange,
    enableRouting = false,
    onOpen,
    selectionMode = false,
    singleSelect = false,
    onSelect,
    onTileClick,
    tileOverlay,
    quickActions,
    timelineCaptions = false,
    header,
    groupingInHeader = false,
    empty,
    onFixDates,
    gutter = 0,
    footer,
  }: Props = $props();
  /** The bottom spacer's height without a footer (`TimelineManager.bottomSectionHeight`). */
  const BOTTOM_SPACE = 60;
  let footerHeight = $state(0);
  $effect(() => {
    timelineManager.bottomSectionHeight = footer ? Math.max(BOTTOM_SPACE, footerHeight) : BOTTOM_SPACE;
  });

  let scrollable = $state<HTMLElement>();
  let root = $state<HTMLElement>();
  let scrubberWidth = $state(0);
  /** While the scrubber is dragged, tiles drawn meanwhile wait for their thumbnails (`AssetTile`). */
  let scrubbing = $state(false);
  let viewportTopMonth: ViewportTopMonth = $state(undefined);
  let viewportTopMonthScrollPercent = $state(0);
  let timelineScrollPercent = $state(0);
  let rangePending = $state(false);
  /** The tile clicked last without ticking it: where a shift-click ranges from, as in a file manager. */
  let clickedId: string | undefined;

  const maxMd = $derived(mediaQueryManager.maxMd);
  const coarsePointer = $derived(mediaQueryManager.pointerCoarse);
  /**
   * On touch and on narrow screens the scrubber is the prototype's thin line in a slim column
   * (timeline-library.css, 700px). Only Timeline has one, at any width (UI review 2026-11-10, A6; FL-1457: the
   * prototype's Browse and Work grids have none): they keep the whole width for the photos. A page with no Timeline
   * to switch to keeps it (`keepThinScrubber`).
   */
  const thinScrubber = $derived(coarsePointer || maxMd);
  const isEmpty = $derived(timelineManager.isInitialized && timelineManager.months.length === 0);
  const selection = $derived(session.selection);
  const selectionSet = $derived(session.selectionSet);
  // In picking mode the tiles show their checkboxes from the start, as the legacy grid did.
  const selecting = $derived(selection.length > 0 || (selectionMode && !singleSelect));

  /**
   * Browse and Work lay each month out as a cell grid; `null` keeps Timeline's justified rows. A cell
   * has a caption row when the View menu shows the time or the file name there (FL-1398).
   */
  const cells = $derived.by(() => {
    if (tileLayout === 'timeline' || (comfortable && tileLayout !== 'list')) {
      return null;
    }
    const grid = cellGridOptions(tileLayout, thumbnailSize, libraryGridPreferences.phone);
    return tileLayout === 'list'
      ? grid
      : { ...grid, captionHeight: showTimes || showFileNames ? WORK_CAPTION_HEIGHT : 0 };
  });
  /**
   * Timeline captions sit under each justified row (template timeline-library.css: the photo keeps
   * `--tl-h` and `.at-caption` follows it), so the manager adds the caption to the row pitch.
   */
  const rowCaptionHeight = $derived(!cells && timelineCaptions ? WORK_CAPTION_HEIGHT : 0);
  /** FL-1398 "Group by": the cell grid breaks into sections, each under a group header. */
  const sectioned = $derived(!!cells && tileLayout !== 'list' && !!sections);
  /** Group headers are drawn: the Timeline's own, or the sections of Browse and Work. */
  const withHeaders = $derived(showDayHeaders || sectioned);

  /** Comfortable rows keep the gutter of the Browse or Work grid they stand in for. */
  const comfortableGap = $derived(
    comfortable && tileLayout !== 'timeline' && tileLayout !== 'list'
      ? cellGridOptions(tileLayout, thumbnailSize, libraryGridPreferences.phone).gap
      : null,
  );
  const groupHeaderLead = $derived(maxMd ? 8 : 16);
  /**
   * FL-1392 (B3): on phones a day's places sit on a second line under its date (`LibraryGroupHeader`
   * `.is-stacked`: a 2px gap and a 17px line), so the header of a day that has places is this much taller.
   */
  const PLACE_LINE_HEIGHT = 19;

  $effect(() => {
    if (cells) {
      // One gutter between months, so the grid reads as one surface (apple-style.css `gap: 2px`);
      // in sections, each group starts under a header the height of the Timeline's.
      timelineManager.setLayoutOptions({
        headerHeight: sectioned ? (maxMd ? 32 : 48) + groupHeaderLead : cells.gap,
        gap: cells.gap,
        fillRowWidth: true,
        cells,
        dayRows: sectioned,
        placeLineHeight: sectioned && maxMd ? PLACE_LINE_HEIGHT : 0,
      });
      return;
    }
    // The filling justified layout is what makes a short day group span the timeline. The space the
    // manager reserves above each day's rows is exactly what the day group draws there: its header
    // in the Timeline, a plain gap where there is none.
    // Thumbnail size scales the row height too; the default size keeps the default height.
    // A header's height includes `groupHeaderLead` above its title, the room between one group's
    // last row and the next group (template `.tl-group` margin-bottom; 24px between sections, 16px
    // on phones).
    // With day headers every day starts its own full-width row (template `.tl-group`), so a day of
    // one or two photos never sits beside another one and its heading has the whole width.
    timelineManager.setLayoutOptions(
      maxMd
        ? {
            rowHeight: timelineRowHeight(100, thumbnailSize),
            headerHeight: showDayHeaders ? 32 + groupHeaderLead : (comfortableGap ?? 8),
            gap: comfortableGap ?? 8,
            fillRowWidth: true,
            captionHeight: rowCaptionHeight,
            dayRows: showDayHeaders,
            placeLineHeight: showDayHeaders ? PLACE_LINE_HEIGHT : 0,
            continuousRows: comfortable,
          }
        : {
            rowHeight: timelineRowHeight(235, thumbnailSize),
            headerHeight: showDayHeaders ? 48 + groupHeaderLead : (comfortableGap ?? 12),
            gap: comfortableGap ?? 12,
            fillRowWidth: true,
            captionHeight: rowCaptionHeight,
            dayRows: showDayHeaders,
            continuousRows: comfortable,
          },
    );
  });

  /*
   * A Thumbnail size change, or Comfortable switched on or off, reflows every row, so the asset in
   * view is held at the same height on screen (template `App.jsx` restores its scroll anchor whenever
   * `size` changes). The anchor is read before the layout options change and put back once the months
   * have been laid out again, which happens synchronously: the width does not change, so nothing has
   * to be measured.
   */
  const reflowKey = $derived(`${thumbnailSize}:${comfortable}`);
  let lastReflowKey = untrack(() => reflowKey);
  let sizeAnchor: LibraryAnchor | undefined;
  $effect.pre(() => {
    if (reflowKey === lastReflowKey) {
      return;
    }
    sizeAnchor = untrack(
      () =>
        captureLibraryAnchor(timelineManager, session.session.scrollAnchor) ?? captureLibraryAnchor(timelineManager),
    );
  });
  $effect(() => {
    const key = reflowKey;
    if (key === lastReflowKey) {
      return;
    }
    lastReflowKey = key;
    const anchor = sizeAnchor;
    sizeAnchor = undefined;
    untrack(() => restoreLibraryAnchor(timelineManager, anchor));
  });

  /**
   * Grid zoom (template `App.jsx` `zoomGrid`, `interactions.js` `animateGridChange`): one step of
   * the Thumbnail size, with the visible tiles sliding from their old boxes to their new ones.
   * Under Reduce Motion the change is instant (`animateFlip`).
   */
  const zoomGrid = (direction: 1 | -1) => {
    const next = stepThumbnailSize(thumbnailSize, direction);
    if (next === thumbnailSize || !onThumbnailSizeChange) {
      return;
    }
    animateFlip(scrollable, () => onThumbnailSizeChange(next));
  };

  // Browse and Work zoom with pinch, Ctrl-scroll and + / −; the Timeline keeps them for grouping.
  $effect(() => {
    const element = root;
    if (!element || tileLayout === 'timeline' || tileLayout === 'list' || !onThumbnailSizeChange) {
      return;
    }
    return bindGridZoom(element, {
      onZoom: zoomGrid,
      enabled: () => !assetViewerManager.isViewing,
    });
  });

  $effect(() => {
    const element = scrollable;
    untrack(() => {
      timelineManager.scrollableElement = element;
      if (element) {
        timelineManager.updateSlidingWindow();
      }
    });
  });

  $effect(() => {
    void timelineManager.totalViewerHeight;
    void timelineManager.viewportHeight;
    untrack(() => timelineManager.updateSlidingWindow());
  });

  $effect(() => {
    const element = scrollable;
    if (!element) {
      return;
    }
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.metaKey || timelineManager.totalViewerHeight <= timelineManager.physicalViewerHeight) {
        return;
      }
      // Keep wheel motion in photo pixels while the scrollbar spans the entire library.
      event.preventDefault();
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? timelineManager.viewportHeight : 1;
      timelineManager.scrollBy(event.deltaY * unit);
    };
    const keydown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        timelineManager.totalViewerHeight <= timelineManager.physicalViewerHeight ||
        (event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable="true"]'))
      ) {
        return;
      }
      const space = event.key === ' ' && event.target === element;
      if (event.key !== 'PageDown' && event.key !== 'PageUp' && !space) {
        return;
      }
      event.preventDefault();
      const forward = event.key === 'PageDown' || (space && !event.shiftKey);
      timelineManager.scrollBy(timelineManager.viewportHeight * 0.9 * (forward ? 1 : -1));
    };
    element.addEventListener('wheel', wheel, { passive: false });
    element.addEventListener('keydown', keydown);
    return () => {
      element.removeEventListener('wheel', wheel);
      element.removeEventListener('keydown', keydown);
    };
  });

  /**
   * The page hides this subtree (`display: none`) while the viewer is open, and a hidden element
   * measures 0 × 0. Handing those zeros to the manager would lay the library out for no width and
   * drop the header's height, so coming back from the viewer would land somewhere else. Only a
   * visible measurement is passed on.
   */
  let measuredHeight = $state(0);
  let measuredWidth = $state(0);
  let measuredTop = $state(0);
  let topElement = $state<HTMLElement>();
  let topEnd = $state<HTMLElement>();
  /** The header content's height: where its end marker sits, re-read whenever a part resizes. */
  $effect(() => {
    const element = topElement;
    const end = topEnd;
    if (!element || !end || typeof ResizeObserver !== 'function') {
      return;
    }
    const measure = () => {
      // Hidden (e.g. under the viewer) reads 0; keep the last real height.
      if (!end.offsetParent) {
        return;
      }
      measuredTop = end.offsetTop;
    };
    const resize = new ResizeObserver(measure);
    const observeChildren = () => {
      resize.disconnect();
      for (const child of element.children) {
        resize.observe(child);
      }
      measure();
    };
    const mutations = new MutationObserver(observeChildren);
    mutations.observe(element, { childList: true });
    observeChildren();
    return () => {
      resize.disconnect();
      mutations.disconnect();
    };
  });
  /**
   * A menu open in the scrolling header (see `.has-header-menu`). Watched here rather than with a
   * `.fl-timeline:has(...)` rule: Chrome checks a `:has()` anchor again whenever a span or input is
   * added below it, and re-styles its spans and inputs, so every frame of a scroll re-styled the grid.
   */
  let headerMenuOpen = $state(false);
  $effect(() => {
    const element = topElement;
    if (!element) {
      // The cards draw no header here: a menu left open in the rows must not keep the scrubber hidden.
      headerMenuOpen = false;
      return;
    }
    const check = () => (headerMenuOpen = !!element.querySelector("[role='menu'], .fl-pop"));
    const mutations = new MutationObserver(check);
    mutations.observe(element, { childList: true, subtree: true });
    check();
    return () => mutations.disconnect();
  });
  /**
   * The year labels sit beside the track, towards the photos (YearScrubber `.fl-scrub-year`): the
   * column keeps room for them, as the scroll area's margin and the scrubber's own column did before.
   */
  const SCRUBBER_LABEL_ROOM = 34;
  /** The scrubber is drawn: a flat order (filename, rating) has no dates to scrub through. */
  const showScrubber = $derived(
    timelineManager.months.length > 0 &&
      !timelineManager.ordered &&
      !hideScrubber &&
      (showDayHeaders || keepThinScrubber),
  );
  /**
   * The rows' scrubber only where there is something to scrub through: photos that fit on one
   * screen (a handful of results, a person with three photos) have no scrubber floating beside them.
   * Hiding it widens the rows, which only makes them shorter, so the choice never flips back.
   */
  const rowsScroll = $derived(
    timelineManager.viewportHeight === 0 || timelineManager.totalViewerHeight > timelineManager.viewportHeight + 1,
  );
  /**
   * Years and Months are curated cards (September 24; template `TimelineLibrary.jsx` `curated`), not
   * tile flows: the manager keeps its day layout underneath, ready for a card that opens Days.
   */
  const curated = $derived(showDayHeaders && !cells && (grouping === 'years' || grouping === 'months'));
  /** The Years and Months cards, which draw their own scroller (and scrubber) in place of the rows. */
  const curatedCards = $derived(curated && (grouping === 'years' || grouping === 'months'));
  const showRowsScrubber = $derived(showScrubber && (curatedCards || rowsScroll));
  /**
   * The column the rows leave at their end for the scrubber (LIB-P4). The header block above them
   * (page header, toolbar, grouping) spans it, as the template's does; the scrubber keeps below
   * that block while it is on screen. The thin scrubber has no year labels to leave room for.
   */
  const scrubberSpace = $derived(
    !showRowsScrubber || !scrubberWidth ? 0 : scrubberWidth + (thinScrubber ? 0 : SCRUBBER_LABEL_ROOM),
  );
  /** The width the rows are laid out in: the scroll area less the gutters and the scrubber column. */
  const layoutWidth = $derived(Math.max(0, measuredWidth - 2 * gutter - scrubberSpace));
  $effect(() => {
    if (measuredWidth === 0 || measuredHeight === 0 || layoutWidth === 0) {
      return;
    }
    if (timelineManager.viewportWidth !== layoutWidth) {
      timelineManager.viewportWidth = layoutWidth;
    }
    if (timelineManager.viewportHeight !== measuredHeight) {
      timelineManager.viewportHeight = measuredHeight;
    }
    timelineManager.topSectionHeight = measuredTop;
  });
  /**
   * How much of the header above the photos is still on screen. The scrubber starts below that
   * (LIB-P4): the header block spans its column, and lying over the header the scrubber took the
   * clicks and taps meant for the toolbar's last control. While the track is dragged it keeps its
   * place, so the header scrolling away does not move the track under the pointer.
   */
  let headOnScreen = $derived(Math.max(0, measuredTop - untrack(() => timelineManager.scrollTop)));
  $effect(() => {
    if (!scrubbing && scrollable) {
      headOnScreen = Math.max(0, measuredTop - untrack(() => timelineManager.scrollTop));
    }
  });

  /**
   * The Years and Months cards draw the header block in their own scroller: where its grouping row
   * ends on screen, measured as the cards scroll, is where the scrubber beside them starts.
   */
  let cardsHost = $state<HTMLElement>();
  let cardsClear = $state(0);
  const measureCardsClear = () => {
    const end = cardsHost?.querySelector('.fl-dates-notice') ?? cardsHost?.querySelector('.fl-grouping');
    if (!root || !end) {
      cardsClear = 0;
      return;
    }
    cardsClear = Math.max(0, Math.round(end.getBoundingClientRect().bottom - root.getBoundingClientRect().top));
  };
  $effect(() => {
    if (!cardsHost) {
      return;
    }
    void tick().then(measureCardsClear);
  });

  /* ------------------------------------------------------------------ */
  /* Grouping                                                            */
  /* ------------------------------------------------------------------ */

  // Coarse to fine, as the prototype's MODES: ⌘/Ctrl+wheel and pinch step through this list.
  const MODES: TimelineGrouping[] = ['all', 'years', 'months', 'days'];
  const CONTROL_ORDER: TimelineGrouping[] = ['years', 'months', 'days', 'all'];
  const MODE_LABELS: Record<TimelineGrouping, Translations> = {
    years: 'frameleaf_library_grouping_years',
    months: 'frameleaf_library_grouping_months',
    days: 'frameleaf_library_grouping_days',
    all: 'frameleaf_library_grouping_all',
  };
  const ANNOUNCEMENTS: Record<TimelineGrouping, Translations> = {
    years: 'frameleaf_library_grouped_by_years',
    months: 'frameleaf_library_grouped_by_months',
    days: 'frameleaf_library_grouped_by_days',
    all: 'frameleaf_library_grouped_by_all',
  };
  const WHEEL_STEP = 60;
  const PINCH_STEP = 56;

  let announcement = $state('');

  const effectiveGrouping = $derived<TimelineGrouping>(
    sectioned && sections ? sections : showDayHeaders && !curated ? grouping : 'days',
  );
  $effect(() => {
    timelineManager.grouping = effectiveGrouping;
  });

  const groupable = $derived(!!onGroupingChange && showDayHeaders);

  /**
   * FL-1410: what the Timeline says of the photos whose date cannot be right: how many, and the years
   * those dates claim ("1970 and 2031"). Only where the page can fix them, and only over the Timeline.
   */
  const datesNotice = $derived.by(() => {
    const toCheck = timelineManager.datesToCheck;
    if (!toCheck || !onFixDates || tileLayout !== 'timeline') {
      return null;
    }
    const years = new Intl.ListFormat($locale ?? undefined, { style: 'long', type: 'conjunction' }).format(
      toCheck.years.map(String),
    );
    return { count: toCheck.count, years };
  });
  const groupingHint = $derived(
    $t(isMacPlatform() ? 'frameleaf_library_grouping_hint_mac' : 'frameleaf_library_grouping_hint'),
  );
  const changeGrouping = (value: TimelineGrouping) => {
    if (!onGroupingChange || value === grouping) {
      return;
    }
    announcement = $t(ANNOUNCEMENTS[value]);
    onGroupingChange(value);
  };

  /*
   * Years, Months, Days and All, and Timeline, Browse and Work, dissolve in rather than cut
   * (`dissolveView`). The effect runs once the new content is in the document, in the same frame,
   * so it is never seen at full strength first; the library takes input throughout.
   */
  let shownView = untrack(() => `${tileLayout}:${grouping}:${sections}`);
  $effect(() => {
    const view = `${tileLayout}:${grouping}:${sections}`;
    if (view !== shownView) {
      shownView = view;
      untrack(() => dissolveView(root));
    }
  });

  const stepGrouping = (delta: number) => {
    const index = MODES.indexOf(grouping);
    changeGrouping(MODES[Math.min(MODES.length - 1, Math.max(0, index + delta))]);
  };

  /** The year a Years card opened, whose months the Months cards bring to the top. */
  let focusYear = $state<number | null>(null);
  /** The month a Months card opened, which Days scrolls to once it is laid out. */
  let pendingMonth = $state<{ year: number; month: number } | null>(null);

  /** Template `openCard`: a card steps one level finer and scrolls to its period. */
  const openCard = (target: TimelineCardTarget) => {
    if (target.grouping === 'months') {
      focusYear = target.year;
    } else {
      pendingMonth = { year: target.year, month: target.month };
    }
    changeGrouping(target.grouping);
  };

  /**
   * Counts the places the scrubber has sent the timeline (`onScrub`, `onJump`). A scroll position
   * that is put back some frames after a layout or grouping change is dropped when this has moved
   * on: the person has since chosen where to be, and putting the old place back would undo it.
   */
  let scrubberMoves = 0;

  /*
   * Leaving the tile flow for the cards unmounts it, and coming back would start at the top. The
   * asset in view is remembered on the way out (read before the flow unmounts) and put back at the
   * same height on screen on the way in, unless a month card chose where Days opens.
   */
  let wasCurated = untrack(() => curated);
  let flowAnchor: LibraryAnchor | undefined;
  let flowScrollTop = 0;
  $effect.pre(() => {
    const now = curated;
    if (now && !wasCurated) {
      untrack(() => {
        flowAnchor =
          captureLibraryAnchor(timelineManager, session.session.scrollAnchor) ?? captureLibraryAnchor(timelineManager);
        flowScrollTop = timelineManager.scrollTop;
      });
    }
  });
  $effect(() => {
    if (curated) {
      wasCurated = true;
      return;
    }
    // The flow mounts (and binds its scroll area) after the switch; wait for it before settling.
    if (!wasCurated || !scrollable) {
      return;
    }
    wasCurated = false;
    const anchor = flowAnchor;
    const top = flowScrollTop;
    flowAnchor = undefined;
    if (untrack(() => pendingMonth)) {
      return;
    }
    const moves = scrubberMoves;
    void tick()
      .then(nextFrame)
      .then(nextFrame)
      .then(() => {
        if (moves !== scrubberMoves) {
          return;
        }
        if (!restoreLibraryAnchor(timelineManager, anchor) && top > 0) {
          timelineManager.scrollTo(top);
        }
      });
  });

  /** The card at the top of the Years or Months view, as the scrubber's current month. */
  let cardTopMonth = $state<ViewportTopMonth>(undefined);
  let cards = $state<{ jumpTo: (month: { year: number; month: number }) => boolean }>();

  const onCardPeriod = (period: { year: number; month?: number } | undefined) => {
    if (!period) {
      cardTopMonth = undefined;
      return;
    }
    // A year card stands for the first of its months in display order.
    const month =
      period.month ?? timelineManager.months.find(({ yearMonth }) => yearMonth.year === period.year)?.yearMonth.month;
    cardTopMonth = month === undefined ? undefined : { year: period.year, month };
  };

  /** The scrubber over the cards: a month goes to its month card, or its year's (template `jumpTo`). */
  const onCardScrub: ScrubberListener = ({ scrubberMonth, overallScrollPercent }) => {
    if (scrubberMonth && typeof scrubberMonth === 'object') {
      cards?.jumpTo(scrubberMonth);
      return;
    }
    // FL-2227: the newest year's label asks for the very top, which over the cards is the first one.
    const first = timelineManager.months.find((month) => !month.toCheck)?.yearMonth;
    if (!scrubberMonth && overallScrollPercent <= 0 && first) {
      cards?.jumpTo(first);
    }
  };
  const onCardJump = (month: { year: number; month: number }) => {
    if (cards?.jumpTo(month)) {
      cardTopMonth = month;
    }
  };

  $effect(() => {
    const month = pendingMonth;
    if (!month || curated || !scrollable) {
      return;
    }
    pendingMonth = null;
    // The day layout mounts, is measured and laid out over the next frames; then the month's first
    // row goes to the top, as the scrubber's month jump does.
    void tick()
      .then(nextFrame)
      .then(nextFrame)
      .then(() => onJump(month));
  });

  // ⌘/Ctrl + wheel (also a trackpad pinch) and a two-finger pinch step the grouping.
  $effect(() => {
    const element = root;
    if (!element || !onGroupingChange || !showDayHeaders) {
      return;
    }
    let wheelTotal = 0;
    let cooldown = 0;
    const onWheel = (event: WheelEvent) => {
      if (!(event.ctrlKey || event.metaKey)) {
        return;
      }
      event.preventDefault();
      const now = Date.now();
      if (now < cooldown) {
        return;
      }
      wheelTotal += event.deltaY;
      if (Math.abs(wheelTotal) < WHEEL_STEP) {
        return;
      }
      stepGrouping(wheelTotal > 0 ? -1 : 1);
      wheelTotal = 0;
      cooldown = now + 300;
    };
    const touches = new Map<number, { x: number; y: number }>();
    let pinchStart = 0;
    const distance = () => {
      const [a, b] = [...touches.values()];
      return a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0;
    };
    const onPointerDown = (event: PointerEvent) => {
      if (event.pointerType !== 'touch') {
        return;
      }
      touches.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (touches.size === 2) {
        pinchStart = distance();
      }
    };
    const onPointerMove = (event: PointerEvent) => {
      if (!touches.has(event.pointerId)) {
        return;
      }
      touches.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (touches.size !== 2 || !pinchStart) {
        return;
      }
      const delta = distance() - pinchStart;
      if (Math.abs(delta) < PINCH_STEP) {
        return;
      }
      stepGrouping(delta > 0 ? 1 : -1);
      pinchStart = distance();
    };
    const onPointerEnd = (event: PointerEvent) => {
      touches.delete(event.pointerId);
      if (touches.size < 2) {
        pinchStart = 0;
      }
    };
    element.addEventListener('wheel', onWheel, { passive: false });
    element.addEventListener('pointerdown', onPointerDown);
    element.addEventListener('pointermove', onPointerMove);
    element.addEventListener('pointerup', onPointerEnd);
    element.addEventListener('pointercancel', onPointerEnd);
    return () => {
      element.removeEventListener('wheel', onWheel);
      element.removeEventListener('pointerdown', onPointerDown);
      element.removeEventListener('pointermove', onPointerMove);
      element.removeEventListener('pointerup', onPointerEnd);
      element.removeEventListener('pointercancel', onPointerEnd);
    };
  });

  /**
   * The earlier months' tiles a month lays out at the start of its rows (FL-143: All, Years when not
   * shown as cards, and the Browse and Work grids), gathered by the day that owns them.
   */
  const carriedDays = (month: TimelineMonth) => {
    const days: { key: string; day: TimelineDay; tiles: ViewerAsset[] }[] = [];
    for (const { viewerAsset, day } of month.flowCarried) {
      const current = days.at(-1);
      if (current?.day === day) {
        current.tiles.push(viewerAsset);
      } else {
        days.push({ key: `${day.timelineMonth.viewId}-${day.day}`, day, tiles: [viewerAsset] });
      }
    }
    return days;
  };

  const monthIds = (month: TimelineMonth) =>
    month.timelineDays.flatMap((day) => day.viewerAssets.map((viewerAsset) => viewerAsset.id));

  const visibleMonths = $derived(timelineManager.months.filter((month) => month.isInOrNearViewport));

  /** O(1) lookup of calendar month pages by `year-month`, plus all `toCheck` pages. */
  const monthsByYearMonth = $derived.by(() => {
    const map = new Map<string, TimelineMonth[]>();
    const toCheck: TimelineMonth[] = [];
    for (const page of timelineManager.months) {
      if (page.toCheck) {
        toCheck.push(page);
      }
      const key = `${page.yearMonth.year}-${page.yearMonth.month}`;
      let list = map.get(key);
      if (!list) {
        list = [];
        map.set(key, list);
      }
      list.push(page);
    }
    return { map, toCheck };
  });

  /**
   * A month, year or "all" group: the months it covers, in display order. Prototype
   * `explore-timeline.mjs` `timelineGroups` keys a group by the capture month, year or "all"; the
   * manager lays the group out as one flow that runs on across its months (FL-143) and reserves the
   * header's space above the group's first month (`TimelineMonth.startsGroup`).
   */
  type DisplayGroup = { key: string; title: string; months: TimelineMonth[]; day?: number; toCheck?: boolean };
  const dayGroup = (day: TimelineDay): DisplayGroup => {
    // FL-1452: the dates to check are one group over all their pages, whatever days their dates claim
    if (day.timelineMonth.toCheck) {
      return {
        key: 'dates-to-check',
        title: day.groupTitle,
        day: day.day,
        months: monthsByYearMonth.toCheck,
      };
    }
    const { year, month } = day.timelineMonth.yearMonth;
    const candidates = monthsByYearMonth.map.get(`${year}-${month}`) ?? [];
    // FL-936: the server counts a year or a decade under the day it is stored on, the 1st
    const targetDay = groupDayAccuracy(day.day) ? 1 : day.day;
    return {
      key: `day-${year}-${month}-${day.day}`,
      title: day.groupTitle,
      day: day.day,
      months: candidates.filter(
        (page) =>
          !page.toCheck &&
          (!page.calendarPage?.days || page.calendarPage.days.some((entry) => entry.day === targetDay)),
      ),
    };
  };
  const idsForGroupPage = (group: DisplayGroup, month: TimelineMonth) =>
    group.day === undefined
      ? monthIds(month)
      : (month.timelineDays.find((day) => day.day === group.day)?.viewerAssets.map(({ id }) => id) ?? []);

  /** Prototype `monthTitle`: the full month name and the year, e.g. "December 2024". */
  const monthTitle = (month: TimelineMonth) =>
    formatLuxon(fromTimelinePlainYearMonth(month.yearMonth), { month: 'long', year: 'numeric' }, $locale ?? undefined);

  const displayGroups = $derived.by<DisplayGroup[]>(() => {
    if (effectiveGrouping === 'days') {
      return [];
    }
    const groups: DisplayGroup[] = [];
    for (const month of timelineManager.months) {
      // FL-1410: the photos whose date cannot be right are one group of their own, after every other
      if (month.toCheck) {
        // FL-1452: its pages are one group
        const last = groups.at(-1);
        if (last?.toCheck) {
          last.months.push(month);
          continue;
        }
        groups.push({
          key: 'dates-to-check',
          title: $t('frameleaf_library_dates_to_check'),
          months: [month],
          toCheck: true,
        });
        continue;
      }
      const { year } = month.yearMonth;
      const key =
        effectiveGrouping === 'all'
          ? 'all'
          : effectiveGrouping === 'years'
            ? String(year)
            : `${year}-${month.yearMonth.month}`;
      const current = groups.at(-1);
      if (current?.key === key) {
        current.months.push(month);
        continue;
      }
      groups.push({
        key,
        title:
          effectiveGrouping === 'all'
            ? $t('frameleaf_library_group_all')
            : effectiveGrouping === 'years'
              ? String(year)
              : monthTitle(month),
        months: [month],
      });
    }
    return groups;
  });

  const groupHeadingId = (group: DisplayGroup) => `fl-group-${group.key}`;

  /** Each month's display group, for the months loop. */
  const groupOf = $derived(
    new Map(displayGroups.flatMap((group) => group.months.map((month) => [month.viewId, group] as const))),
  );

  /**
   * The loaded month that carries the group's region: one region per group, named by its heading,
   * so a year does not show up as a dozen regions of the same name.
   */
  const regionHosts = $derived.by(() => {
    const hosts = new Map<string, string>();
    if (effectiveGrouping === 'days') {
      return hosts;
    }
    for (const month of visibleMonths) {
      if (!month.isLoaded) {
        continue;
      }
      const group = groupOf.get(month.viewId);
      if (group && !hosts.has(group.key)) {
        hosts.set(group.key, month.viewId);
      }
    }
    return hosts;
  });

  /** The month each group's header is drawn before: the group's first month within reach. */
  const bandHosts = $derived.by(() => {
    const hosts = new Map<string, string>();
    if (effectiveGrouping === 'days') {
      return hosts;
    }
    for (const month of visibleMonths) {
      const group = groupOf.get(month.viewId);
      if (group && !hosts.has(group.key)) {
        hosts.set(group.key, month.viewId);
      }
    }
    return hosts;
  });

  const selectedGroupIds = new SvelteMap<string, string[]>();
  $effect(() => {
    void timelineManager.months;
    untrack(() => selectedGroupIds.clear());
  });
  const groupIds = (group: DisplayGroup) =>
    selectedGroupIds.get(group.key) ?? group.months.flatMap((month) => idsForGroupPage(group, month));

  /** Months not loaded yet hold ids the timeline has not seen, so such a group is never "all" selected. */
  const displayGroupState = (group: DisplayGroup) => {
    const state = groupSelectionState(groupIds(group), selectionSet);
    return state === 'all' && !selectedGroupIds.has(group.key) && group.months.some((month) => !month.isLoaded)
      ? 'some'
      : state;
  };

  /**
   * The newest pending request of each group whose months are loading. A group has at most one:
   * a newer click on the same group supersedes it, and a click on another group leaves it alone.
   */
  const groupRequests = new SvelteMap<string, number>();
  let nextGroupRequest = 0;
  /** A group checkbox is loading months; drives `aria-busy` and the loading status with ranges. */
  const groupPending = $derived(groupRequests.size > 0);

  /**
   * The prototype's group checkbox selects every item in the group. A year or "all" group can reach
   * months that are not loaded yet: they are loaded one at a time, cancellably, and the result is
   * dropped when the view moved on meanwhile (`selectGroupAfterLoading`). "All" takes the same path
   * rather than select-all-matching: the timeline also serves albums, archive, favorites and the
   * pickers, where no server-side matching selection exists, and the tiles and group checkboxes
   * show a selection only through concrete ids.
   *
   * Resolves `false` when the click did not take effect (a month did not load, or the view changed),
   * so the header puts its checkbox back; a click superseded by a newer one on the same group
   * resolves `true`, since the newer click owns the checkbox now.
   */
  const selectDisplayGroup = async (group: DisplayGroup, checked: boolean): Promise<boolean> => {
    const request = ++nextGroupRequest;
    if (!checked && (selectedGroupIds.has(group.key) || selection.length === 0)) {
      groupRequests.delete(group.key);
      session.selectGroup(selectedGroupIds.get(group.key) ?? [], false);
      selectedGroupIds.delete(group.key);
      return true;
    }
    const loading = group.months.some((month) => !month.isLoaded);
    if (loading) {
      groupRequests.set(group.key, request);
    } else {
      // Unchecking, or checking a fully loaded group, supersedes a load still running for it.
      groupRequests.delete(group.key);
    }
    let outcome: GroupLoadOutcome;
    try {
      const months = timelineManager.months;
      outcome = await selectGroupAfterLoading(
        {
          get revision() {
            return session.revision;
          },
          selectGroup: (ids, selected) => {
            session.selectGroup(ids, selected);
            if (selected) {
              selectedGroupIds.set(group.key, ids);
            } else {
              selectedGroupIds.delete(group.key);
            }
          },
        },
        {
          months: group.months,
          checked,
          isLoaded: (month) => month.isLoaded,
          load: (month) => timelineManager.loadTimelineMonth(month.yearMonth),
          idsOf: (month) => idsForGroupPage(group, month),
          isLatest: () => timelineManager.months === months && (!loading || groupRequests.get(group.key) === request),
        },
      );
    } catch {
      outcome = 'incomplete';
    }
    const superseded = loading && groupRequests.get(group.key) !== request;
    if (!superseded) {
      groupRequests.delete(group.key);
    }
    if (outcome === 'done' || superseded) {
      return true;
    }
    announcement = $t('frameleaf_library_group_select_failed', { values: { title: group.title } });
    return false;
  };

  /**
   * The header moves to another month as the group scrolls (`bandHosts`), which draws it anew. A
   * group checkbox that had keyboard focus keeps it: the new header's checkbox takes it back.
   */
  let focusedGroupKey = $state<string | null>(null);
  $effect(() => {
    const hosts = bandHosts;
    const key = untrack(() => focusedGroupKey);
    if (!key) {
      return;
    }
    // The group scrolled away entirely: its header is gone, so the claim ends rather than pulling
    // focus back when the group returns much later.
    if (!hosts.has(key)) {
      focusedGroupKey = null;
      return;
    }
    void tick().then(() => {
      // Only focus that was lost with the old header is given back, never focus taken elsewhere.
      const active = document.activeElement;
      if (active && active !== document.body) {
        return;
      }
      root
        ?.querySelector<HTMLInputElement>(`[data-group-key="${CSS.escape(key)}"] input[type="checkbox"]`)
        ?.focus({ preventScroll: true });
    });
  });

  // A press anywhere outside the group headers ends the claim, even on something not focusable.
  $effect(() => {
    const release = (event: PointerEvent) => {
      if (!(event.target instanceof Element && event.target.closest('.fl-group-band'))) {
        focusedGroupKey = null;
      }
    };
    document.addEventListener('pointerdown', release, { capture: true });
    return () => document.removeEventListener('pointerdown', release, { capture: true });
  });

  /** The group under the pointer shows its checkbox, as the prototype's `.tl-group:hover`. */
  let hoveredMonth = $state<string | null>(null);

  /* ------------------------------------------------------------------ */
  /* Scroll restoration                                                  */
  /* ------------------------------------------------------------------ */

  // Ported from the upstream timeline so the Frameleaf layouts keep the same behaviour: coming
  // back from the viewer, or following a link that names an asset, lands on that asset rather than
  // at the top. The layout sets `display: none` on this subtree while the viewer is open and
  // browsers drop the scroll offset of a hidden element, hence the remembered offset.
  let lastVisibleScrollTop = 0;

  /**
   * The edge the last scroll-to-asset aligned the asset with. While the layout is still settling
   * the asset is kept on that same edge, rather than on whichever edge happens to be nearer after
   * the months around it moved.
   */
  let alignedEdge: 'top' | 'bottom' | null = null;

  /** Height of the sticky toolbar strip LibraryView publishes as `--fl-sticky-offset`, or 0. */
  const stickyOffset = () => {
    if (!scrollable) {
      return 0;
    }
    // Published as whole pixels ("64px"); unset reads as an empty string, which is 0.
    const value = Number(getComputedStyle(scrollable).getPropertyValue('--fl-sticky-offset').trim().replace(/px$/, ''));
    return Number.isFinite(value) ? value : 0;
  };

  const scrollToAssetPosition = (assetId: string, month: TimelineMonth, keepEdge = false) => {
    const position = month.findAssetAbsolutePosition(assetId);
    if (!position) {
      return;
    }
    // <Portal> may have gone from invisible to visible, so the window positions are stale.
    timelineManager.updateSlidingWindow();
    const assetTop = position.top;
    const assetBottom = position.top + position.height;
    // The frosted results toolbar sticks over the top of the scroller (LibraryView publishes its
    // height), so the part it covers is not "on screen" and a top alignment lands just below it.
    const covered = stickyOffset();
    const visibleTop = timelineManager.visibleWindow.top + covered;
    const visibleBottom = timelineManager.visibleWindow.bottom;
    const viewportHeight = visibleBottom - visibleTop;
    const alignTop = assetTop - covered;
    const alignBottom = assetBottom - viewportHeight - covered;
    const scrollTop = visibleTop - covered;
    if (keepEdge && alignedEdge) {
      const target = alignedEdge === 'top' ? alignTop : alignBottom;
      if (Math.abs(target - scrollTop) > 1) {
        timelineManager.scrollTo(target);
      }
      return;
    }
    if (isIntersecting(assetTop, assetBottom, visibleTop, visibleBottom)) {
      alignedEdge = null;
      return;
    }
    const currentTop = timelineManager.scrollTop;
    // Whichever alignment moves the least.
    alignedEdge = Math.abs(alignTop - currentTop) < Math.abs(alignBottom - currentTop) ? 'top' : 'bottom';
    timelineManager.scrollTo(alignedEdge === 'top' ? alignTop : alignBottom);
  };

  const scrollToAssetId = async (
    assetId: string,
    load = true,
    keepEdge = false,
    current: () => boolean = () => true,
  ) => {
    const known = timelineManager.getTimelineMonthByAssetId(assetId);
    if (known) {
      scrollToAssetPosition(assetId, known, keepEdge);
      return true;
    }
    if (!load) {
      return false;
    }
    try {
      // Disabling layout deferral keeps the scroll height in step with the position we compute.
      timelineManager.isScrollingOnLoad = true;
      const month = await timelineManager.findTimelineMonthForAsset({ id: assetId });
      // A late answer must not move a grid the person has since moved themselves.
      if (!month || !current()) {
        return false;
      }
      scrollToAssetPosition(assetId, month);
      return true;
    } finally {
      timelineManager.isScrollingOnLoad = false;
    }
  };

  /** Put keyboard focus on an asset's tile, so the arrow keys continue from the asset that was linked. */
  const focusTile = (assetId: string) => {
    const tile = scrollable?.querySelector<HTMLElement>(`[data-asset-id="${CSS.escape(assetId)}"] button`);
    tile?.focus({ preventScroll: true });
  };

  const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));

  /**
   * Months measured or loaded after a scroll still move what was just placed: for a few frames, or,
   * in a flow that runs on across months (FL-143), for as long as the months around it take to load
   * and lay the rows out again. The Timeline's justified rows only have an estimated height until
   * then, so a place computed once lands short. `place` puts it back until the height holds and
   * nothing near the viewport is loading; `current` ends it when the person has chosen elsewhere.
   */
  let mounted = true;
  $effect(() => () => void (mounted = false));
  const holdWhileSettling = async (place: () => unknown, current: () => boolean = () => true) => {
    const monthsLoading = () => timelineManager.months.some((month) => month.isInOrNearViewport && !month.isLoaded);
    let lastHeight = -1;
    for (
      let attempt = 0;
      attempt < 30 && (timelineManager.totalViewerHeight !== lastHeight || monthsLoading());
      attempt++
    ) {
      lastHeight = timelineManager.totalViewerHeight;
      await nextFrame();
      await nextFrame();
      if (!mounted || !current()) {
        return;
      }
      await place();
    }
  };

  /** The newest placement after a navigation; an older one still waiting stops. */
  let navigationPlacement = 0;
  const scrollAfterNavigate = async () => {
    // Opening the viewer hides the grid; there is nothing to place until it shows again.
    if (!mounted || assetViewerManager.isViewing) {
      return;
    }
    const placement = ++navigationPlacement;
    const moves = scrubberMoves;
    const current = () =>
      mounted && placement === navigationPlacement && moves === scrubberMoves && !assetViewerManager.isViewing;
    if (timelineManager.viewportHeight === 0 || timelineManager.viewportWidth === 0) {
      const rect = scrollable?.getBoundingClientRect();
      if (rect) {
        timelineManager.viewportHeight = rect.height;
        timelineManager.viewportWidth = rect.width;
      }
    }
    // Coming back from the viewer the grid was hidden and lost its offset: put it back first, so the
    // asset below is only scrolled to when it is no longer where the grid was left.
    if (lastVisibleScrollTop > 0 && timelineManager.scrollTop === 0) {
      timelineManager.scrollTo(lastVisibleScrollTop);
    }
    // The URL's asset wins; otherwise the session's own scroll anchor decides where we land.
    const target = assetViewerManager.gridScrollTarget?.at ?? session.session.scrollAnchor;
    const scrolled = target ? await scrollToAssetId(target, true, false, current) : false;
    if (!current()) {
      return;
    }
    if (scrolled && target) {
      // Months measured as the grid shows again can still move the asset: keep it in view meanwhile.
      await holdWhileSettling(() => scrollToAssetId(target, false, true), current);
      if (!current()) {
        return;
      }
    }
    if (scrolled && assetViewerManager.gridScrollTarget?.at) {
      await tick();
      focusTile(assetViewerManager.gridScrollTarget.at);
    } else if (!scrolled && lastVisibleScrollTop > 0) {
      timelineManager.scrollTo(lastVisibleScrollTop);
    }
  };

  beforeNavigate(({ from, to }) => {
    if (!enableRouting) {
      return;
    }
    timelineManager.suspendTransitions = true;
    if (isAssetViewerRoute(to) && !isAssetViewerRoute(from) && scrollable?.clientHeight) {
      // Going into or out of the viewer: remember where the grid was so we can come back to it.
      lastVisibleScrollTop = scrollable ? timelineManager.scrollTop : lastVisibleScrollTop;
    }
  });

  afterNavigate(() => {
    if (!enableRouting) {
      return;
    }
    void scrollAfterNavigate();
  });

  // FL-34: the session privacy gate can mount this after the router's first navigation completed;
  // place the grid now rather than waiting for the next navigation
  onMount(() => {
    if (enableRouting && hasRouterStarted()) {
      void scrollAfterNavigate();
    }
  });

  // A layout switch changes the geometry but not the session: come back to the same asset, at the
  // same height on screen (FL-33). The anchor is read before the new layout options are applied —
  // a pre-effect runs ahead of the effect that sets them — so it describes what was on screen.
  let lastLayout = session.layout;
  let layoutAnchor: LibraryAnchor | undefined;
  /**
   * The switch was made at the head of the page, where the layout control is: the header above the
   * results has not scrolled away under the sticky toolbar. Each layout's header has its own height
   * (the Timeline adds its grouping row and day headings), so holding a photo at its old height
   * from here would push the control and that row off the top. The page stays where it is instead.
   */
  let layoutAtHead = false;
  $effect.pre(() => {
    const layout = session.layout;
    if (layout === lastLayout) {
      return;
    }
    untrack(() => {
      layoutAnchor = captureLibraryAnchor(timelineManager, session.session.scrollAnchor);
      const top = timelineManager.scrollTop;
      layoutAtHead = top <= 0 || top < timelineManager.topSectionHeight - stickyOffset();
    });
  });
  $effect(() => {
    const layout = session.layout;
    if (layout === lastLayout) {
      return;
    }
    lastLayout = layout;
    const anchor = layoutAnchor;
    layoutAnchor = undefined;
    const anchorId = untrack(() => session.session.scrollAnchor);
    if (!anchor && !anchorId) {
      return;
    }
    // At the head only an anchor that is off screen moves the page: the person went there before
    // coming up for the control, and the switch still returns to it.
    if (layoutAtHead && anchor) {
      return;
    }
    // Work narrows the timeline for its panel and adds captions: the new width is measured and
    // the months laid out again over the next frames, so the asset is found after that settles.
    // A month chosen on the scrubber in the meantime (G, then a key), or a newer switch, wins over
    // the old place.
    const moves = scrubberMoves;
    const current = () => moves === scrubberMoves && lastLayout === layout;
    void tick()
      .then(nextFrame)
      .then(nextFrame)
      .then(async () => {
        if (!current()) {
          return;
        }
        if (restoreLibraryAnchor(timelineManager, anchor)) {
          await holdWhileSettling(() => restoreLibraryAnchor(timelineManager, anchor), current);
        } else if (anchorId && (await scrollToAssetId(anchorId, false))) {
          await holdWhileSettling(() => scrollToAssetId(anchorId, false, true), current);
        }
      });
  });

  const scrollToSegmentPercentage = (segmentTop: number, segmentHeight: number, percent: number) => {
    const maxScrollPercent = timelineManager.maxScrollPercent;
    timelineManager.scrollTo((segmentTop + segmentHeight * percent) * maxScrollPercent);
  };

  /**
   * Scrubber positions map onto the manager's own segments. Shared with the upstream timeline so
   * there is one scroll implementation, not two.
   */
  const onScrub: ScrubberListener = ({ scrubberMonth, overallScrollPercent, scrubberMonthScrollPercent }) => {
    scrubberMoves++;
    if (!scrubberMonth || timelineManager.limitedScroll) {
      const offset = timelineManager.maxScrollPercent * overallScrollPercent * timelineManager.totalViewerHeight;
      timelineManager.scrollTo(offset);
      return;
    }
    if (scrubberMonth === 'lead-in') {
      scrollToSegmentPercentage(0, timelineManager.topSectionHeight, scrubberMonthScrollPercent);
      return;
    }
    if (scrubberMonth === 'lead-out') {
      scrollToSegmentPercentage(
        timelineManager.topSectionHeight + timelineManager.bodySectionHeight,
        timelineManager.bottomSectionHeight,
        scrubberMonthScrollPercent,
      );
      return;
    }
    const pages = monthsByYearMonth.map.get(`${scrubberMonth.year}-${scrubberMonth.month}`) ?? [];
    if (pages[0]) {
      scrollToSegmentPercentage(
        pages[0].top,
        pages.reduce((height, page) => height + page.height, 0),
        scrubberMonthScrollPercent,
      );
    }
  };

  /** The keyboard's month jump: the month's first row at the top of the timeline. */
  const onJump = ({ year, month }: { year: number; month: number }) => {
    const target = monthsByYearMonth.map.get(`${year}-${month}`)?.[0];
    if (!target) {
      return;
    }
    const moves = ++scrubberMoves;
    const place = () => timelineManager.scrollTo(Math.min(target.top, timelineManager.maxScroll));
    place();
    // The months reached load after the scroll and outgrow their estimates (every day has a row of
    // its own), so End would stop a month short of the oldest one: keep the month in place meanwhile.
    void holdWhileSettling(place, () => moves === scrubberMoves);
  };

  /**
   * Back to top (prototype `BackToTop.jsx`): the library reopens where it was left, so a long way
   * down needs a one-step way back to the newest photos. It appears after a screen and a half of
   * scrolling, leaves again at the top, and steps aside while photos are selected, as the status
   * bar does for the selection bar.
   */
  const showBackToTop = $derived(
    selection.length === 0 &&
      timelineManager.viewportHeight > 0 &&
      timelineManager.visibleWindow.top > timelineManager.viewportHeight * 1.5,
  );
  /** Set by the button: the first photo takes focus once the top is on screen. */
  let focusFirstAtTop = false;
  const backToTop = () => {
    if (!scrollable) {
      return;
    }
    focusFirstAtTop = true;
    // A scrubber jump or a restore still settling would put the grid back where it was.
    scrubberMoves++;
    // Keyboard users carry on from the photos, not from a button that is about to leave.
    scrollable.focus({ preventScroll: true });
    // ponytail: a glide only from nearby. From years down it would load every month it passes, so
    // that jumps, as the scrubber does.
    if (!mediaQueryManager.reducedMotion && timelineManager.scrollTop <= timelineManager.viewportHeight * 4) {
      scrollable.scrollTo({ top: 0, behavior: motionScrollBehavior() });
    } else {
      timelineManager.scrollTo(0);
    }
  };
  $effect(() => {
    if (timelineManager.visibleWindow.top > 0 || !focusFirstAtTop) {
      return;
    }
    focusFirstAtTop = false;
    void tick().then(() => {
      // Focus moved elsewhere meanwhile stays where the person put it.
      if (scrollable && document.activeElement === scrollable) {
        scrollable.querySelector<HTMLElement>(':scope [data-asset-id] button')?.focus({ preventScroll: true });
      }
    });
  });

  /** Cumulative heights of `scrubberMonths` for O(log M) lookup on scroll. */
  const scrubberPrefix = $derived.by(() => {
    const months = timelineManager.scrubberMonths;
    const prefix = new Float64Array(months.length + 1);
    let sum = 0;
    for (let index = 0; index < months.length; index++) {
      sum += months[index].height;
      prefix[index + 1] = sum;
    }
    return prefix;
  });

  // note: don't throttle or debounce - it causes flicker
  const handleScroll = () => {
    // A hidden grid (the viewer is open) must not update layout or overwrite the saved scroll offset.
    if (!scrollable || scrollable.clientHeight === 0 || assetViewerManager.isViewing) {
      return;
    }
    timelineManager.updateSlidingWindow();
    timelineManager.scrolling = true;
    if (!scrubbing) {
      headOnScreen = Math.max(0, measuredTop - timelineManager.scrollTop);
    }
    if (!assetViewerManager.isViewing) {
      lastVisibleScrollTop = timelineManager.scrollTop;
    }

    if (timelineManager.limitedScroll) {
      timelineScrollPercent = Math.min(1, timelineManager.scrollTop / Math.max(1, timelineManager.maxScroll));
      viewportTopMonth = undefined;
      viewportTopMonthScrollPercent = 0;
      return;
    }
    timelineScrollPercent = 0;
    const scrollTop = timelineManager.scrollTop;
    const maxScrollPercent = timelineManager.maxScrollPercent;
    const leadInScaled = timelineManager.topSectionHeight * maxScrollPercent;
    // a little wiggle room for subpixel resolution
    if (scrollTop - leadInScaled < -1) {
      viewportTopMonth = 'lead-in';
      viewportTopMonthScrollPercent = Math.max(0, scrollTop / Math.max(1, leadInScaled));
      return;
    }

    const bodyTop = scrollTop - leadInScaled;
    const months = timelineManager.scrubberMonths;
    const prefix = scrubberPrefix;
    // First month whose cumulative scaled bottom passes `bodyTop + 1` (matches `remaining - seg * maxScrollPercent < -1`).
    let lo = 0;
    let hi = months.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (prefix[mid + 1] * maxScrollPercent <= bodyTop + 1) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    if (lo < months.length) {
      const remaining = bodyTop - prefix[lo] * maxScrollPercent;
      viewportTopMonth = months[lo];
      viewportTopMonthScrollPercent = Math.max(0, remaining / Math.max(1, months[lo].height * maxScrollPercent));
      return;
    }
    const leadOutRemaining = bodyTop - prefix[months.length] * maxScrollPercent;
    const leadOutScaled = timelineManager.bottomSectionHeight * maxScrollPercent;
    if (leadOutRemaining - leadOutScaled < -1) {
      viewportTopMonth = 'lead-out';
      viewportTopMonthScrollPercent = Math.max(0, leadOutRemaining / Math.max(1, leadOutScaled));
    }
  };

  /**
   * Shift-click selects a range. The range may reach across months that are not loaded, so the
   * manager retrieves it — the component never walks the library itself. As in the prototype
   * (`App.jsx` toggleSelect), the range leaves the anchor where it was, so a chain of shift-clicks
   * all range from the same original anchor.
   */
  const selectRange = async (asset: TimelineAsset) => {
    const anchorId = clickedId ?? session.session.anchorId;
    const start = anchorId ? { id: anchorId } : undefined;
    if (!start) {
      // No anchor: a plain toggle, which sets one. An anchor that is no longer in the timeline adds
      // just the clicked item and stays the anchor (prototype `selectRange` outside visible order).
      session.select(asset.id, { range: true, orderedIds: [asset.id] });
      return;
    }
    rangePending = true;
    // A range retrieved for another scope, query or sort must not land in this view's selection.
    const revision = session.revision;
    try {
      const range = await timelineManager.retrieveRange(start, asset);
      if (session.revision !== revision) {
        return;
      }
      const ids = range.map((item) => item.id);
      session.dispatch({ type: 'selection', ids: [...new Set([...session.selection, ...ids])] });
    } catch (error) {
      handleError(error, $t('failed_to_load_assets'));
    } finally {
      rangePending = false;
    }
  };

  /** A pick in single-select mode is the whole selection, so the previous one is replaced. */
  const pick = (asset: TimelineAsset) => {
    clickedId = undefined;
    if (singleSelect) {
      session.dispatch({ type: 'selection', ids: [asset.id] });
    } else {
      session.select(asset.id);
    }
    session.setScrollAnchor(asset.id);
    onSelect?.(asset);
  };

  const onToggleSelect = (asset: TimelineAsset, event: MouseEvent | KeyboardEvent) => {
    if (!singleSelect && 'shiftKey' in event && event.shiftKey) {
      void selectRange(asset);
      return;
    }
    if (singleSelect) {
      pick(asset);
      return;
    }
    // A tick is the newer anchor.
    clickedId = undefined;
    session.select(asset.id);
  };

  const handleOpen = (asset: TimelineAsset, event?: MouseEvent | KeyboardEvent) => {
    clickedId = selectionMode ? undefined : asset.id;
    // The page may claim a plain click for itself before anything else happens.
    if (onTileClick?.(asset, event)) {
      session.setScrollAnchor(asset.id);
      return;
    }
    // While picking, a plain click selects rather than opening the viewer.
    if (selectionMode) {
      pick(asset);
      return;
    }
    // Opening an item is not selecting it; the viewer (FL-35) reads the session's open asset.
    session.open(asset.id);
    session.setScrollAnchor(asset.id);
    onOpen?.(asset);
  };
</script>

{#snippet groupingModes()}
  <!-- In the header's toolbar the hint line is the control's tooltip (FL-1391 B1). -->
  <div
    class="fl-grouping-modes"
    role="group"
    aria-label={$t('frameleaf_library_grouping')}
    title={groupingInHeader ? groupingHint : undefined}
    use:slidingPlate={grouping}
  >
    {#each CONTROL_ORDER as value (value)}
      <button type="button" aria-pressed={grouping === value} onclick={() => changeGrouping(value)}>
        {$t(MODE_LABELS[value])}
      </button>
    {/each}
  </div>
{/snippet}

{#snippet top()}
  {@render header?.(groupable && groupingInHeader ? groupingModes : undefined)}
  {#if groupable}
    <!-- Kept, empty, when the control is in the header: it marks where the header block ends. -->
    <div
      class="fl-grouping"
      class:is-flow={!curated}
      class:is-in-header={groupingInHeader}
      class:has-notice={!!datesNotice}
    >
      {#if !groupingInHeader}
        <span class="fl-grouping-hint">{groupingHint}</span>
        {@render groupingModes()}
      {/if}
    </div>
  {/if}
  {#if datesNotice}
    <!-- messy-1110.css M4 `.tl-dates-notice`: wrong clocks never lead the timeline; this says where they went. -->
    <p class="fl-dates-notice" class:is-flow={!curated} class:is-lone={!groupable} data-testid="frameleaf-dates-notice">
      <Icon icon={mdiCalendarAlert} size="18" aria-hidden />
      <span>
        <strong>{$t('frameleaf_library_dates_notice', { values: datesNotice })}</strong>
        {$t('frameleaf_library_dates_notice_wait', { values: datesNotice })}
      </span>
      <Button onclick={onFixDates}>{$t('frameleaf_library_dates_fix')}</Button>
    </p>
  {/if}
{/snippet}

<!--
  LIB-P4: the scroll area spans the page; the gutter is its padding, the rows leave the scrubber's
  column (`--fl-tl-scrubber-space`), and the header block above them spans it.
-->
<div
  class="fl-timeline"
  class:is-groupable={groupable}
  class:is-zoomable={tileLayout !== 'timeline' && tileLayout !== 'list' && !!onThumbnailSizeChange}
  class:has-header-menu={headerMenuOpen}
  data-testid="frameleaf-timeline"
  style:--fl-group-header-lead="{groupHeaderLead}px"
  style:--fl-library-gutter-start="{gutter}px"
  style:--fl-library-gutter-end="{gutter}px"
  style:--fl-tl-scrubber-space="{scrubberSpace}px"
  bind:this={root}
>
  {#if curatedCards}
    <div
      class="fl-timeline-cards"
      bind:this={cardsHost}
      bind:clientHeight={measuredHeight}
      bind:clientWidth={measuredWidth}
      onscrollcapture={measureCardsClear}
    >
      <TimelineCards
        bind:this={cards}
        {timelineManager}
        grouping={grouping === 'years' ? 'years' : 'months'}
        {focusYear}
        onOpen={openCard}
        onCurrentPeriod={onCardPeriod}
        header={top}
        {empty}
      />
    </div>
    <!-- Template TimelineLibrary.jsx:460: the scrubber stays beside the cards. It has only the dated
         months (FL-1452), so none is drawn when every photo waits among the dates to check. -->
    {#if showScrubber && timelineManager.months.some((month) => !month.toCheck)}
      <YearScrubber
        {timelineManager}
        height={measuredHeight}
        viewportTopMonth={cardTopMonth}
        datedOnly
        onScrub={onCardScrub}
        onJump={onCardJump}
        thin={thinScrubber}
        clear={cardsClear}
        bind:scrubberWidth
      />
    {/if}
  {:else}
    <section
      class="fl-timeline-scroll"
      tabindex="-1"
      bind:this={scrollable}
      bind:clientHeight={measuredHeight}
      bind:clientWidth={measuredWidth}
      onscroll={handleScroll}
      aria-busy={rangePending || groupPending}
    >
      <div class="fl-timeline-body" style:height="{timelineManager.physicalViewerHeight}px">
        <!--
          The header block spans the whole scroll height so a host's toolbar inside it can stick for
          the length of the library (apple-style.css "#3 materials"); the rows paint over it. Its
          measured height is where its content ends, marked by the last element.
        -->
        <div
          class="fl-timeline-top"
          style:top="{-Math.min(timelineManager.topSectionHeight, timelineManager.scrollOffset)}px"
          bind:this={topElement}
        >
          {@render top()}
          {#if isEmpty}
            {@render empty?.()}
          {/if}
          <div class="fl-timeline-top-end" bind:this={topEnd}></div>
        </div>

        {#each visibleMonths as month (month.viewId)}
          {@const group = groupOf.get(month.viewId)}
          <!--
          A month, year or "all" group's header comes first in the document, before its tiles, as
          the prototype's header opens its <section>. The band spans every month of the group so the
          header sticks through all of them; only the header takes the pointer.
        -->
          {#if group && bandHosts.get(group.key) === month.viewId}
            {@const first = group.months[0]}
            {@const last = group.months.at(-1)!}
            <div
              class="fl-group-band"
              data-testid="frameleaf-group"
              data-group-key={group.key}
              onfocusin={() => (focusedGroupKey = group.key)}
              onfocusout={(event) => {
                // Focus moving to another element ends the claim; the header being drawn anew does not.
                if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget as Node)) {
                  focusedGroupKey = null;
                }
              }}
              style:top="{Math.max(0, first.top - timelineManager.scrollOffset)}px"
              style:height="{Math.max(
                0,
                Math.min(timelineManager.physicalViewerHeight, last.top + last.height - timelineManager.scrollOffset) -
                  Math.max(0, first.top - timelineManager.scrollOffset),
              )}px"
            >
              <LibraryGroupHeader
                id={groupHeadingId(group)}
                title={group.title}
                flag={group.toCheck ? datesToCheckReason(timelineManager.datesToCheck, $t, $locale ?? undefined) : ''}
                count={group.months.reduce((total, groupMonth) => total + groupMonth.assetsCount, 0)}
                state={displayGroupState(group)}
                {selecting}
                stacked={maxMd}
                hovered={group.months.some((groupMonth) => groupMonth.viewId === hoveredMonth)}
                width={timelineManager.viewportWidth}
                height={first.groupHeaderHeight}
                onSelect={(checked) => selectDisplayGroup(group, checked)}
              />
            </div>
          {/if}
          {#if !month.isLoaded && month.isInOrNearViewport}
            <div
              class="fl-month"
              style:height="{month.height}px"
              style:transform={`translate3d(0,${month.top - timelineManager.scrollOffset}px,0)`}
            >
              <Skeleton height={month.height} title={month.heading} headerHeight={month.groupHeaderHeight} />
            </div>
          {:else if month.isInOrNearViewport}
            <div
              class="fl-month"
              role={group && regionHosts.get(group.key) === month.viewId ? 'region' : undefined}
              aria-labelledby={group && regionHosts.get(group.key) === month.viewId ? groupHeadingId(group) : undefined}
              style:height="{month.height}px"
              style:transform={`translate3d(0,${month.top - timelineManager.scrollOffset}px,0)`}
              style:--fl-month-top="{month.top - timelineManager.scrollOffset}px"
              onpointerenter={() => (hoveredMonth = month.viewId)}
              onpointerleave={() => {
                if (hoveredMonth === month.viewId) {
                  hoveredMonth = null;
                }
              }}
            >
              <!--
                All (and Years when not shown as cards), and the Browse and Work grids (FL-143): a row
                that runs on from the months before this one starts with their tiles; this month lays
                them out and draws them, ahead of its own in reading order.
              -->
              {#each carriedDays(month) as carried (carried.key)}
                <LibraryDayGroup
                  timelineDay={carried.day}
                  hosted={carried.tiles}
                  hostedWidth={month.flowContentWidth}
                  hostedHeight={month.flowContentHeight}
                  {selectionSet}
                  {selecting}
                  {ratingFor}
                  {sensitiveFor}
                  layout={tileLayout}
                  captionHeight={cells ? cells.captionHeight : rowCaptionHeight}
                  captionBelow={!cells}
                  {showFileNames}
                  {showTimes}
                  {inPanelId}
                  showHeader={false}
                  grouped
                  headerHeight={month.groupHeaderHeight}
                  onOpen={handleOpen}
                  {onToggleSelect}
                  onFocusAsset={(asset) => session.setScrollAnchor(asset.id)}
                  {tileOverlay}
                  {quickActions}
                  deferImages={scrubbing}
                />
              {/each}
              {#each filterIsInOrNearViewport(month.timelineDays) as timelineDay (timelineDay.day)}
                <LibraryDayGroup
                  {timelineDay}
                  {selectionSet}
                  {selecting}
                  {ratingFor}
                  {sensitiveFor}
                  layout={tileLayout}
                  captionHeight={cells ? cells.captionHeight : rowCaptionHeight}
                  captionBelow={!cells}
                  {showFileNames}
                  {showTimes}
                  {inPanelId}
                  showHeader={withHeaders && month.startsGroup}
                  grouped={effectiveGrouping !== 'days' || (!!cells && !sectioned)}
                  headerHeight={month.groupHeaderHeight}
                  headerWidth={timelineManager.dayRows ? timelineManager.viewportWidth : undefined}
                  onOpen={handleOpen}
                  {onToggleSelect}
                  groupCount={month.toCheck
                    ? timelineManager.datesToCheck?.count
                    : groupDayAccuracy(timelineDay.day)
                      ? undefined
                      : month.calendarPage?.days?.find((entry) => entry.day === timelineDay.day)?.count}
                  groupState={displayGroupState(dayGroup(timelineDay))}
                  onSelectGroup={(_ids, checked) => selectDisplayGroup(dayGroup(timelineDay), checked)}
                  onFocusAsset={(asset) => session.setScrollAnchor(asset.id)}
                  {tileOverlay}
                  {quickActions}
                  deferImages={scrubbing}
                />
              {/each}
            </div>
          {/if}
        {/each}

        <div
          class="fl-timeline-bottom"
          style:height="{timelineManager.bottomSectionHeight}px"
          style:transform={`translate3d(0,${timelineManager.physicalViewerHeight - timelineManager.bottomSectionHeight}px,0)`}
        >
          {#if footer}
            <div bind:clientHeight={footerHeight}>{@render footer()}</div>
          {/if}
        </div>
      </div>
    </section>

    {#if showRowsScrubber}
      <YearScrubber
        {timelineManager}
        height={timelineManager.viewportHeight}
        {viewportTopMonth}
        {viewportTopMonthScrollPercent}
        {timelineScrollPercent}
        {onScrub}
        {onJump}
        thin={thinScrubber}
        clear={headOnScreen}
        bind:scrubberWidth
        bind:dragging={scrubbing}
      />
    {/if}
    <button
      type="button"
      class="fl-back-to-top"
      class:is-shown={showBackToTop}
      inert={!showBackToTop}
      onclick={backToTop}
      data-testid="library-back-to-top"
    >
      <Icon icon={mdiArrowUp} size="18" aria-hidden={true} />
      <span>{$t('frameleaf_back_to_top')}</span>
    </button>
  {/if}
</div>

<span class="fl-sr" role="status" aria-live="polite">
  {#if rangePending || groupPending}{$t('loading')}{/if}
</span>
<!-- Prototype `.tl-live`: the grouping announcement has a live region of its own. -->
<span class="fl-sr" role="status" aria-live="polite" data-testid="frameleaf-grouping-status">{announcement}</span>

<style>
  .fl-timeline {
    container: fl-timeline / inline-size;
    position: relative;
    display: flex;
    height: 100%;
    min-height: 0;
  }
  /*
   * A menu open in the scrolling header (an album's More, the toolbar's filter or View menu) is
   * painted inside the scroller, whose `contain: strict` makes it one layer under the scrubber, so
   * the scrubber steps aside until the menu closes rather than drawing its year over the menu.
   */
  .fl-timeline.has-header-menu :global(.fl-scrubber) {
    visibility: hidden;
  }
  /*
   * Back to top (prototype back-to-top.css): a frosted capsule at the bottom end of the photos,
   * level with the status bar (44px tall, centred on its 52px, which sits 18px up) and 8px clear
   * of the year scrubber where there is one. The photo area ends 8px above the window's edge (the
   * page shell's padding), which the status bar and tab bar, fixed to the window, do not.
   */
  .fl-back-to-top {
    --fl-back-to-top-shell: 8px;
    position: absolute;
    inset-inline-end: max(24px, var(--fl-tl-scrubber-space, 0px) + 8px);
    bottom: calc(max(22px, var(--fl-safe-bottom)) - var(--fl-back-to-top-shell));
    z-index: 5;
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
    height: 44px;
    padding: 0 var(--fl-space-5) 0 var(--fl-space-4);
    border: 1px solid var(--fl-material-edge);
    border-radius: 999px;
    background: var(--fl-material);
    -webkit-backdrop-filter: var(--fl-material-blur);
    backdrop-filter: var(--fl-material-blur);
    box-shadow: var(--fl-shadow-3);
    color: var(--fl-text);
    font: inherit;
    font-size: var(--fl-font-small);
    white-space: nowrap;
    cursor: pointer;
    opacity: 0;
    pointer-events: none;
    translate: 0 12px;
    transition:
      opacity var(--fl-duration-fade) var(--fl-ease),
      translate var(--fl-duration-dock) var(--fl-spring);
  }
  .fl-back-to-top.is-shown {
    opacity: 1;
    translate: 0 0;
    pointer-events: auto;
  }
  .fl-back-to-top:hover {
    background: var(--fl-panel);
  }
  .fl-back-to-top:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
  /* Narrower windows and phones: no room for the words beside the status bar, so the arrow alone. */
  @media (max-width: 1320px) {
    .fl-back-to-top {
      inset-inline-end: max(16px, var(--fl-tl-scrubber-space, 0px) + 8px);
      width: 44px;
      padding: 0;
      justify-content: center;
    }
    .fl-back-to-top > span {
      position: absolute;
      width: 1px;
      height: 1px;
      overflow: hidden;
      clip-path: inset(50%);
    }
  }
  /* Phones: the photo area already ends above the tab bar, so 12px up from its own edge. */
  @media (max-width: 700px) {
    .fl-back-to-top {
      bottom: 12px;
    }
  }
  @media (prefers-contrast: more), (prefers-reduced-transparency: reduce) {
    .fl-back-to-top {
      -webkit-backdrop-filter: none;
      backdrop-filter: none;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .fl-back-to-top {
      translate: none;
      transition: opacity var(--fl-duration-reduced) var(--fl-ease);
    }
  }
  .fl-timeline-scroll {
    flex: 1 1 auto;
    height: 100%;
    /* The page gutter (LIB-P4): what is drawn in it, the toolbar band, is not clipped. */
    padding-inline: var(--fl-library-gutter-start) var(--fl-library-gutter-end);
    overflow-y: auto;
    outline: none;
    contain: strict;
    scrollbar-width: none;
  }
  /*
   * Keyboard focus and scrollIntoView stop below the sticky results toolbar. What scrolls under the
   * toolbar asks for that room itself. As padding on the scroller it also counted the toolbar's own
   * controls as out of view, so focus returning to one (a menu or dialog closing, Tab) moved the
   * photos by half a screen.
   */
  .fl-month :global(:is([data-asset-id], a, button, input, select, [tabindex])),
  .fl-group-band :global(:is(a, button, input, [tabindex])),
  .fl-grouping button {
    scroll-margin-top: var(--fl-sticky-offset, 0px);
  }
  .fl-timeline-body {
    position: relative;
    /*
     * At least the scroller's height: the header's menus hang over the photos and are clipped by
     * this box, so a short album (one row) must not cut the "…" menu off under its last photo.
     */
    min-height: 100%;
    /* Block axis only: the toolbar band reaches into the page gutter on both sides (LIB-P4). */
    overflow: visible clip;
  }
  .fl-timeline-cards {
    flex: 1 1 auto;
    min-width: 0;
    height: 100%;
  }
  /* As the rows' scroll area: the gutter inside, the cards clear of the scrubber's column. */
  .fl-timeline-cards > :global(.fl-tl-cards-scroll) {
    padding-inline: var(--fl-library-gutter-start) var(--fl-library-gutter-end);
  }
  .fl-timeline-cards :global(.fl-tl-cards) {
    margin-inline-end: var(--fl-tl-scrubber-space);
  }
  .fl-timeline-top,
  .fl-timeline-bottom {
    position: absolute;
    inset-inline: 0;
  }
  .fl-timeline-top {
    top: 0;
    bottom: 0;
    pointer-events: none;
  }
  .fl-timeline-top > :global(*) {
    pointer-events: auto;
  }
  /* Months and the bottom spacer are placed by their transform alone, from the body's top; the
     full-height header block is absolutely positioned and doesn't push them down. */
  .fl-timeline-bottom {
    top: 0;
  }
  .fl-timeline.is-groupable,
  .fl-timeline.is-zoomable {
    /* Prototype `.timeline-library`: a two-finger pinch reaches the grouping (or the grid zoom), not the page zoom. */
    touch-action: pan-y;
  }
  .fl-group-band {
    position: absolute;
    inset-inline: 0;
    z-index: 3;
    pointer-events: none;
  }
  .fl-month {
    position: absolute;
    top: 0;
    inset-inline: 0;
    contain: layout size paint;
    backface-visibility: hidden;
  }
  /* Prototype `timeline-library.css` .tl-toolbar / .tl-hint / .tl-segmented. */
  .fl-grouping {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-4);
    /* Clear of the toolbar band above it (the prototype's `.timeline-library` starts 20px under it). */
    margin-block: var(--fl-space-5) var(--fl-space-3);
  }
  /* Over photos the first group header's own lead is the room under the control. */
  .fl-grouping.is-flow {
    margin-block-end: 0;
  }
  /* The control is in the header's toolbar (FL-1391 B1): only the room under the toolbar is left. */
  .fl-grouping.is-in-header {
    margin-block: 0 var(--fl-space-3);
  }
  .fl-grouping.is-in-header.is-flow {
    margin-block-end: 0;
  }
  /* messy-1110.css M4: one quiet row above the photos, its action at the end. */
  .fl-dates-notice {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    margin: 0 0 var(--fl-space-4);
    padding: var(--fl-space-3) var(--fl-space-3) var(--fl-space-3) var(--fl-space-4);
    border-radius: var(--fl-radius-card);
    background: var(--fl-panel);
    box-shadow: inset 0 0 0 1px var(--fl-border);
    color: var(--fl-muted);
    font-size: 13px;
  }
  /* Over photos the first group header's own lead is most of the room under the notice. */
  .fl-dates-notice.is-flow {
    margin-block-end: var(--fl-space-2);
  }
  /* The notice starts 20px under the toolbar band, or 12px under the grouping row when that is drawn. */
  .fl-dates-notice.is-lone {
    margin-block-start: var(--fl-space-5);
  }
  .fl-grouping.has-notice {
    margin-block-end: var(--fl-space-3);
  }
  .fl-grouping.is-in-header.has-notice {
    margin-block-end: var(--fl-space-5);
  }
  .fl-dates-notice > :global(svg) {
    flex: none;
    color: var(--fl-warning);
  }
  .fl-dates-notice > span {
    flex: 1;
    min-width: 0;
  }
  .fl-dates-notice strong {
    color: var(--fl-text);
    font-weight: 600;
  }
  .fl-dates-notice > :global(button) {
    flex: none;
  }
  @container fl-timeline (max-width: 760px) {
    .fl-dates-notice {
      flex-wrap: wrap;
      padding: var(--fl-space-3) var(--fl-space-4);
    }
    .fl-dates-notice > span {
      flex: 1 1 calc(100% - 40px);
    }
    .fl-dates-notice > :global(button) {
      margin-inline-start: 30px; /* fl-tokens-allow: lines up with the text after the 18px icon and its 12px gap */
    }
  }
  .fl-grouping-hint {
    /* On the line of the toolbar's count and the photos' edge. */
    color: var(--fl-muted);
    font-size: var(--fl-font-micro);
  }
  .fl-grouping-modes {
    position: relative;
    display: flex;
    padding: var(--fl-space-half);
    border-radius: var(--fl-radius-control-compact);
    background: var(--fl-panel);
    box-shadow: inset 0 0 0 1px var(--fl-border);
  }
  /* The pressed plate slides between segments (sliding-plate.ts); Reduce Motion makes it jump. */
  .fl-grouping-modes::before {
    content: '';
    position: absolute;
    top: 2px;
    bottom: 2px;
    left: 0;
    width: var(--plate-w, 0);
    /* Concentric with the control: its corner less the 2px inset. */
    border-radius: calc(var(--fl-radius-control-compact) - 2px);
    background: var(--fl-raised);
    box-shadow: 0 0 0 1px var(--fl-border);
    translate: var(--plate-x, 0) 0;
    opacity: 0;
  }
  .fl-grouping-modes:global([data-plate-ready])::before {
    opacity: 1;
    transition:
      translate var(--fl-duration-pop) var(--fl-spring),
      width var(--fl-duration-pop) var(--fl-spring);
  }
  .fl-grouping-modes:global([data-plate-ready]) button[aria-pressed='true'] {
    background: transparent;
    box-shadow: none;
  }
  .fl-grouping-modes button {
    position: relative;
    min-height: 30px;
    padding: 0 var(--fl-space-3);
    border: 0;
    border-radius: calc(var(--fl-radius-control-compact) - 2px);
    background: transparent;
    color: var(--fl-muted);
    font: inherit;
    font-size: var(--fl-font-small);
    cursor: pointer;
  }
  .fl-grouping-modes button:hover {
    color: var(--fl-text);
  }
  .fl-grouping-modes button[aria-pressed='true'] {
    background: var(--fl-raised);
    color: var(--fl-text);
    box-shadow: 0 0 0 1px var(--fl-border);
  }
  /* Prototype `timeline-library.css` `@container (max-width: 600px)`. */
  @container fl-timeline (max-width: 600px) {
    .fl-grouping {
      justify-content: flex-end;
      /* With the toolbar's controls, at the page gutter rather than the photos' edge. */
      padding-inline: var(--fl-space-2);
    }
    .fl-grouping-hint {
      display: none;
    }
    .fl-grouping-modes button {
      min-height: 36px;
    }
  }
  .fl-sr {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
</style>
