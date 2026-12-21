<script lang="ts">
  import { formatApproximateDate, groupDayAccuracy } from '$lib/frameleaf/approximate-date';
  /**
   * One day group inside a month bucket: a sticky header with a select-all checkbox, and the
   * justified rows beneath it.
   *
   * Ported for FL-33 from the group markup in `design/frameleaf/template/src/TimelineLibrary.jsx`.
   * Only the assets the timeline manager has marked active for this day are rendered — the day is
   * virtualized inside a bucket that is itself only mounted while it is in or near the viewport.
   */
  import AssetTile from '$lib/components/frameleaf/AssetTile.svelte';
  import LibraryGroupHeader from '$lib/components/frameleaf/LibraryGroupHeader.svelte';
  import { formatLuxon } from '$lib/frameleaf/date-format';
  import { groupPlaces } from '$lib/frameleaf/group-places';
  import type { TileLayout } from '$lib/frameleaf/library-grid';
  import type { TileQuickActions } from '$lib/frameleaf/tile-actions';
  import { groupSelectionState } from '$lib/frameleaf/library-session';
  import type { TimelineDay } from '$lib/managers/timeline-manager/timeline-day.svelte';
  import type { TimelineAsset } from '$lib/managers/timeline-manager/types';
  import type { ViewerAsset } from '$lib/managers/timeline-manager/viewer-asset.svelte';
  import { fromTimelinePlainDate } from '$lib/utils/timeline-util';
  import type { Snippet } from 'svelte';
  import { datesToCheckReason } from '$lib/utils/dates-to-check';
  import { locale, t } from 'svelte-i18n';

  type Props = {
    timelineDay: TimelineDay;
    selection?: string[];
    selectionSet?: ReadonlySet<string>;
    groupCount?: number;
    groupState?: ReturnType<typeof groupSelectionState>;
    selecting: boolean;
    /** Browse hides the day header; Timeline and Work keep it sticky above the rows. */
    showHeader?: boolean;
    /** The space the timeline manager reserves above the rows; the header fills exactly this. */
    headerHeight?: number;
    /**
     * The header's width when the day has a row of its own (the Frameleaf Timeline's `dayRows`): the
     * timeline's, so a day of one or two photos still shows its whole date. By default, the rows'.
     */
    headerWidth?: number;
    /**
     * Month, year or "all" grouping: the day's tiles are part of its month's single flow, drawn
     * under the month's group header, so the day draws no header and names no region of its own.
     */
    grouped?: boolean;
    /** The layout the tiles are drawn in (FL-33 tile variants). */
    layout?: TileLayout;
    /** Timeline and Work: the caption row under each tile. */
    captionHeight?: number;
    /**
     * Timeline: the caption sits below the laid-out photo (the manager left room for it), so the tile
     * is the photo plus the caption. Work's cells already include their caption row.
     */
    captionBelow?: boolean;
    /** The captions name the file, and show the time taken (FL-1398, the View menu). */
    showFileNames?: boolean;
    showTimes?: boolean;
    /** Work with the panel beside the grid: the item the panel describes gets a neutral ring. */
    inPanelId?: string | null;
    /** Rating override for an asset; by default each tile shows the asset's own rating. */
    ratingFor?: (asset: TimelineAsset) => number | null;
    /** FL-34: tiles that carry the Sensitive badge without a lock (the Locked view's rule matches). */
    sensitiveFor?: (asset: TimelineAsset) => boolean;
    onOpen?: (asset: TimelineAsset, event: MouseEvent | KeyboardEvent) => void;
    onToggleSelect?: (asset: TimelineAsset, event: MouseEvent | KeyboardEvent) => void;
    onSelectGroup?: (ids: string[], checked: boolean) => void | Promise<boolean>;
    onFocusAsset?: (asset: TimelineAsset) => void;
    /** Extra chrome drawn over every tile by the page that mounts the timeline. */
    tileOverlay?: Snippet<[TimelineAsset]>;
    /** The hover quick actions each tile may offer. */
    quickActions?: (asset: TimelineAsset) => TileQuickActions | null;
    /**
     * All (and Years when not shown as cards), and the Browse and Work grids (FL-143): this day's
     * tiles that a later month lays out at the start of its rows, where a row runs on across the
     * month boundary. The later month draws them, measured from its
     * own first row, inside its rows (`hostedWidth` by `hostedHeight`). Without it the day draws its
     * own tiles.
     */
    hosted?: ViewerAsset[];
    hostedWidth?: number;
    hostedHeight?: number;
    /** Tiles drawn now wait for their thumbnails (the scrubber is being dragged); see `AssetTile`. */
    deferImages?: boolean;
  };

  let {
    timelineDay,
    selection,
    selectionSet,
    groupCount,
    groupState,
    selecting,
    showHeader = true,
    headerHeight = 48,
    headerWidth,
    grouped = false,
    layout = 'timeline',
    captionHeight = 0,
    captionBelow = false,
    showFileNames = false,
    showTimes = true,
    inPanelId = null,
    ratingFor,
    sensitiveFor,
    onOpen,
    onToggleSelect,
    onSelectGroup,
    onFocusAsset,
    tileOverlay,
    quickActions,
    hosted,
    hostedWidth = 0,
    hostedHeight = 0,
    deferImages = false,
  }: Props = $props();

  // A tile laid out in a later month's rows is drawn there, not here.
  const tiles = $derived(hosted ?? timelineDay.activeViewerAssets.filter((viewerAsset) => !viewerAsset.flowHost));

  const dayIds = $derived(timelineDay.viewerAssets.map((viewerAsset) => viewerAsset.id));
  const selected = $derived(selectionSet ?? new Set(selection));
  const state = $derived(groupState ?? groupSelectionState(dayIds, selected));
  const headingId = $derived(`fl-day-${timelineDay.timelineMonth.viewId}-${timelineDay.day}`);
  /** FL-1410: the group of photos whose date cannot be right; it is no day, and its title says what it is. */
  const toCheck = $derived(timelineDay.timelineMonth.toCheck);
  /**
   * The day's title as the prototype writes it (`explore-timeline.mjs` `timelineGroups`): the full
   * date, e.g. "Wednesday, December 11, 2024". Only this header uses it; the manager's shorter
   * `groupTitle` stays as it is for everything else. It follows the person's date format (FL-783).
   */
  const approximate = $derived(groupDayAccuracy(timelineDay.day));
  const dayTitle = $derived(
    toCheck
      ? $t('frameleaf_library_dates_to_check')
      : approximate
        ? // FL-936: "1975" or "Circa 1970s", the group's period and no day
          (formatApproximateDate(timelineDay.timelineMonth.yearMonth.year, approximate, $locale ?? undefined, {
            heading: true,
            $t,
          }) ?? '')
        : formatLuxon(
            fromTimelinePlainDate({
              year: timelineDay.timelineMonth.yearMonth.year,
              month: timelineDay.timelineMonth.yearMonth.month,
              day: timelineDay.day,
            }),
            { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' },
            $locale ?? undefined,
          ),
  );
  /** FL-1392 (B3): where the day was spent, beside its date; under it on phones (`headerExtra`). */
  const places = $derived(showHeader && !grouped && !toCheck ? groupPlaces(timelineDay.cities, $t) : '');
  const headerExtra = $derived(showHeader && !grouped ? timelineDay.headerExtra : 0);
</script>

<section
  class="fl-day"
  class:is-selecting={selecting}
  class:is-grouped={grouped}
  data-group
  data-testid="frameleaf-day-group"
  aria-labelledby={showHeader && !grouped ? headingId : undefined}
  aria-label={showHeader || grouped ? undefined : dayTitle}
  style:position="absolute"
  style:inset-inline-start="{timelineDay.start}px"
  style:top="{timelineDay.top - headerExtra}px"
>
  {#if showHeader && !grouped}
    <LibraryGroupHeader
      id={headingId}
      title={dayTitle}
      {places}
      flag={toCheck
        ? datesToCheckReason(timelineDay.timelineMonth.timelineManager.datesToCheck, $t, $locale ?? undefined)
        : ''}
      stacked={timelineDay.timelineMonth.timelineManager.placeLineHeight > 0}
      count={groupCount ?? dayIds.length}
      {state}
      {selecting}
      width={Math.max(timelineDay.width, headerWidth ?? 0)}
      height={headerHeight + headerExtra}
      onSelect={(checked) => onSelectGroup?.(dayIds, checked)}
    />
  {:else}
    <div style:height="{headerHeight}px" aria-hidden="true"></div>
  {/if}

  <div
    class="fl-day-rows"
    style:width="{hosted ? hostedWidth : timelineDay.width}px"
    style:height="{hosted ? hostedHeight : timelineDay.height}px"
  >
    {#each tiles as viewerAsset (viewerAsset.id)}
      {@const position = hosted ? viewerAsset.flowPosition : viewerAsset.position}
      {@const asset = viewerAsset.asset}
      {#if position && asset}
        {@const tileHeight = captionBelow ? position.height + captionHeight : position.height}
        <div
          class="fl-day-cell"
          style:top="{position.top}px"
          style:inset-inline-start="{position.left}px"
          style:width="{position.width}px"
          style:height="{tileHeight}px"
        >
          <AssetTile
            {asset}
            dateType={timelineDay.dateType}
            width={position.width}
            height={tileHeight}
            selected={selected.has(asset.id)}
            {selecting}
            {layout}
            rating={ratingFor?.(asset)}
            sensitive={sensitiveFor?.(asset) ?? false}
            {captionHeight}
            showFileName={showFileNames}
            showTime={showTimes}
            {onOpen}
            {onToggleSelect}
            onFocus={onFocusAsset}
            overlay={tileOverlay}
            quickActions={quickActions?.(asset)}
            deferImage={deferImages}
            inPanel={inPanelId === asset.id}
          />
        </div>
      {/if}
    {/each}
  </div>
</section>

<style>
  .fl-day {
    contain: layout paint style;
  }
  .fl-day-rows {
    position: relative;
    overflow: clip;
  }
  .fl-day-cell {
    position: absolute;
  }
  /* The days of a grouped month overlap: only their tiles take the pointer. */
  .fl-day.is-grouped {
    pointer-events: none;
  }
  .fl-day.is-grouped .fl-day-cell {
    pointer-events: auto;
  }
</style>
