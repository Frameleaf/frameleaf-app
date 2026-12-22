<script lang="ts">
  /**
   * The draggable year and month scrubber beside the library timeline.
   *
   * Ported for FL-33 from `TimelineScrubber` in `design/frameleaf/template/src/TimelineLibrary.jsx`.
   * The prototype positions months by how many items they hold, because it has the whole library in
   * memory. Production does not: months are positioned by their measured scroll height, taken from
   * the timeline manager's own `scrubberMonths`, so the marker tracks the real scroll position and
   * a month that has not been loaded yet still occupies its estimated share of the track.
   *
   * It speaks the same `ScrubberListener` contract as the upstream scrubber, so the host keeps one
   * scroll implementation for both.
   */
  import type { TimelineManager } from '$lib/managers/timeline-manager/timeline-manager.svelte';
  import type { ScrubberMonth, ViewportTopMonth } from '$lib/managers/timeline-manager/types';
  import { getAssetMediaUrl } from '$lib/utils';
  import type { ScrubberListener } from '$lib/utils/timeline-util';
  import { AssetMediaSize } from '@frameleaf/sdk';
  import { t } from 'svelte-i18n';

  type Props = {
    timelineManager: TimelineManager;
    /** Track height in pixels. */
    height?: number;
    viewportTopMonth?: ViewportTopMonth;
    viewportTopMonthScrollPercent?: number;
    timelineScrollPercent?: number;
    onScrub?: ScrubberListener;
    /**
     * Jump to the start of a month, for the keyboard (prototype `TimelineScrubber` keyDown →
     * `jumpTo`). Without it the keys scrub to the month's place on the track.
     */
    onJump?: (month: { year: number; month: number }) => void;
    scrubberWidth?: number;
    /** Whether the track is being dragged; bound by the timeline to hold back thumbnails meanwhile. */
    dragging?: boolean;
    /** Touch and narrow screens: a thin line with a dot in a slim column, without the year labels. */
    thin?: boolean;
    /**
     * Pixels at the top the track keeps out of: what is still on screen of the page header, the
     * toolbar band and the grouping row, which span the scrubber's column (LIB-P4) and whose
     * controls reach the edge it sits at.
     */
    clear?: number;
    /**
     * FL-1452: the dated months only. The Years and Months cards leave the dates to check out, so their
     * scrubber has no segment for them.
     */
    datedOnly?: boolean;
  };

  let {
    timelineManager,
    height = 0,
    viewportTopMonth = undefined,
    viewportTopMonthScrollPercent = 0,
    timelineScrollPercent = 0,
    onScrub,
    onJump,
    scrubberWidth = $bindable(),
    dragging = $bindable(false),
    thin = false,
    clear = 0,
    datedOnly = false,
  }: Props = $props();

  /**
   * The column the host leaves for the scrubber. A hidden scrubber (the viewer is open over the
   * library) measures 0, and reporting that handed its column to the photos for a frame on the way
   * back: every month was laid out twice and the grid came back a row or two from where it was.
   * Only a visible measurement is passed on.
   */
  let measuredWidth = $state(0);
  $effect(() => {
    if (measuredWidth > 0 && measuredWidth !== scrubberWidth) {
      scrubberWidth = measuredWidth;
    }
  });

  const MIN_YEAR_LABEL_GAP = 18;
  /** A label's line height and the space under it before the next label (12px type, 12px apart). */
  const MIN_YEAR_LABEL_SPACING = 28;

  let track = $state<HTMLElement>();
  let hover = $state<{ fraction: number; month: Marked } | null>(null);

  type Marked = ScrubberMonth & { start: number; end: number; center: number; key: string };

  const shownMonths = $derived(
    datedOnly ? timelineManager.scrubberMonths.filter((month) => !month.toCheck) : timelineManager.scrubberMonths,
  );
  const leftOut = $derived(
    datedOnly
      ? timelineManager.scrubberMonths.reduce((height, month) => height + (month.toCheck ? month.height : 0), 0)
      : 0,
  );
  const total = $derived(Math.max(1, timelineManager.scrubberTimelineHeight - leftOut));
  const leadIn = $derived(timelineManager.topSectionHeight / total);

  /** Months laid along a 0..1 track in proportion to the scroll distance they occupy. */
  const months = $derived.by(() => {
    let offset = timelineManager.topSectionHeight;
    return shownMonths.map((month) => {
      const start = offset / total;
      offset += month.height;
      const end = offset / total;
      return { ...month, start, end, center: (start + end) / 2, key: `${month.year}-${month.month}` };
    });
  });

  /** One entry per year, spanning its months, for the labelled ticks. */
  const years = $derived.by(() => {
    const result: { year: number; start: number; end: number; assetCount: number }[] = [];
    for (const month of months) {
      // FL-1410: the dates to check keep their place on the track, and claim no year
      if (month.toCheck) {
        continue;
      }
      const last = result.at(-1);
      if (!last || last.year !== month.year) {
        result.push({ year: month.year, start: month.start, end: month.end, assetCount: month.assetCount });
        continue;
      }
      last.end = month.end;
      last.assetCount += month.assetCount;
    }
    return result;
  });

  /**
   * The years that get a label: each must have room of its own and sit a clear line below the last
   * label drawn, so a run of short years (the List view's rows, a few photos a year) never stacks
   * its labels on top of each other. The ticks stay for every year.
   */
  const labelledYears = $derived.by(() => {
    const shown = new Set<number>();
    let lastTop = -Infinity;
    for (const year of years) {
      const top = year.start * height;
      if ((year.end - year.start) * height >= MIN_YEAR_LABEL_GAP && top - lastTop >= MIN_YEAR_LABEL_SPACING) {
        shown.add(year.year);
        lastTop = top;
      }
    }
    return shown;
  });

  const maxCount = $derived(Math.max(1, ...months.map((month) => month.assetCount)));

  /** FL-1452: scrolled to the very bottom, past the last month: the marker stays at its end. */
  const atEnd = $derived(viewportTopMonth === 'lead-out');
  const currentKey = $derived(
    atEnd
      ? (months.at(-1)?.key ?? null)
      : viewportTopMonth && typeof viewportTopMonth === 'object'
        ? `${viewportTopMonth.year}-${viewportTopMonth.month}`
        : null,
  );
  const currentIndex = $derived(
    Math.max(
      0,
      months.findIndex((month) => month.key === currentKey),
    ),
  );
  const current = $derived(months[currentIndex]);
  /** Where the marker sits: inside the current month, or the overall position when there is none. */
  const markerFraction = $derived.by(() => {
    if (!current) {
      return leadIn + timelineScrollPercent * (1 - leadIn);
    }
    const percent = atEnd ? 1 : viewportTopMonthScrollPercent;
    return current.start + (current.end - current.start) * Math.min(1, Math.max(0, percent));
  });

  const clamp01 = (value: number) => Math.min(1, Math.max(0, value));

  const monthAt = (fraction: number): Marked | null => {
    if (months.length === 0) {
      return null;
    }
    const value = clamp01(fraction);
    // Above the first month is the lead-in (the page header): that is still the newest month, not
    // the fallback to the last one.
    if (value < months[0].start) {
      return months[0];
    }
    return months.find((month) => value >= month.start && value < month.end) ?? (months.at(-1) as Marked);
  };

  /**
   * FL-2227: the track's box while a press or drag lasts. The page header collapses as the timeline
   * scrolls away from the top, which moves the track up under a pointer that has not moved; measured
   * afresh, the next pointer event read that same spot as a later month and carried the scroll on.
   */
  let pressRect: DOMRect | null = null;

  const fractionAt = (clientY: number) => {
    const rect = pressRect ?? track?.getBoundingClientRect();
    return rect && rect.height ? clamp01((clientY - rect.top) / rect.height) : 0;
  };

  /** The newest month of a year, which its label stands for. */
  const firstMonthOf = (year: number) => months.find((month) => !month.toCheck && month.year === year) ?? null;

  /** The year whose label is under the pointer, if any (FL-2227: a label is its own hit target). */
  const labelYear = (target: EventTarget | null) => {
    const label = target instanceof Element ? target.closest<HTMLElement>('[data-scrub-year]') : null;
    return label ? Number(label.dataset.scrubYear) : null;
  };

  /** Go to the start of a month: the host's month jump, or its place on the track. */
  const jumpTo = (month: Marked) => {
    if (onJump) {
      onJump({ year: month.year, month: month.month });
      return;
    }
    scrubTo(month, month.start);
  };

  /** Report a track position to the host, which owns the one scroll implementation. */
  const scrubTo = (month: Marked | null, fraction: number) => {
    if (!month) {
      void onScrub?.({ scrubberMonth: undefined, overallScrollPercent: fraction, scrubberMonthScrollPercent: 0 });
      return;
    }
    const span = month.end - month.start;
    void onScrub?.({
      scrubberMonth: { year: month.year, month: month.month },
      overallScrollPercent: fraction,
      scrubberMonthScrollPercent: span > 0 ? clamp01((fraction - month.start) / span) : 0,
    });
  };

  const onPointerDown = (event: PointerEvent) => {
    if (event.pointerType === 'mouse' && event.button !== 0) {
      return;
    }
    event.preventDefault();
    const year = labelYear(event.target);
    const yearStart = year === null ? null : firstMonthOf(year);
    if (yearStart) {
      // A year label goes to its year's first month, wherever on the label the press landed.
      hover = { fraction: yearStart.start, month: yearStart };
      if (yearStart === months[0]) {
        // The newest year is the top of the timeline, page header included.
        scrubTo(null, 0);
      } else {
        jumpTo(yearStart);
      }
      return;
    }
    track?.setPointerCapture?.(event.pointerId);
    pressRect = track?.getBoundingClientRect() ?? null;
    dragging = true;
    const fraction = fractionAt(event.clientY);
    const month = monthAt(fraction);
    hover = month ? { fraction, month } : null;
    scrubTo(month, fraction);
  };

  const onPointerMove = (event: PointerEvent) => {
    const year = dragging ? null : labelYear(event.target);
    const yearStart = year === null ? null : firstMonthOf(year);
    if (yearStart) {
      hover = { fraction: yearStart.start, month: yearStart };
      return;
    }
    const fraction = fractionAt(event.clientY);
    const month = monthAt(fraction);
    hover = month ? { fraction, month } : null;
    if (dragging) {
      scrubTo(month, fraction);
    }
  };

  const onPointerUp = (event: PointerEvent) => {
    if (!dragging) {
      return;
    }
    dragging = false;
    pressRect = null;
    track?.releasePointerCapture?.(event.pointerId);
    if (event.pointerType === 'touch') {
      hover = null;
    }
  };

  const onPointerLeave = () => {
    if (!dragging) {
      hover = null;
    }
  };

  const onKeyDown = (event: KeyboardEvent) => {
    const step = { ArrowUp: -1, ArrowDown: 1, PageUp: -3, PageDown: 3 }[event.key];
    let next: number | null = null;
    if (step !== undefined) {
      next = Math.min(months.length - 1, Math.max(0, currentIndex + step));
    } else if (event.key === 'Home') {
      next = 0;
    } else if (event.key === 'End') {
      next = months.length - 1;
    }
    const month = next === null ? undefined : months[next];
    if (!month) {
      return;
    }
    event.preventDefault();
    jumpTo(month);
  };

  /**
   * The slider was reached with the keyboard (focus that did not come from a press on the track).
   * The thin line has no year labels, so the bubble names the month it is on meanwhile.
   */
  let keyboardFocus = $state(false);
  const bubble = $derived(hover?.month ?? (dragging || (thin && keyboardFocus) ? current : null));
  const bubbleFraction = $derived(hover ? hover.fraction : (current?.center ?? 0));
  const bubbleThumbs = $derived.by(() => {
    if (!bubble) {
      return [];
    }
    const matched = timelineManager.months?.find((month) => month.title === bubble.title);
    if (!matched) {
      return [];
    }
    const thumbs: string[] = [];
    for (const day of matched.timelineDays ?? []) {
      for (const viewerAsset of day.viewerAssets ?? []) {
        const asset = viewerAsset.asset;
        thumbs.push(getAssetMediaUrl({ id: asset.id, size: AssetMediaSize.Thumbnail, cacheKey: asset.thumbhash }));
        if (thumbs.length >= 3) {
          return thumbs;
        }
      }
    }
    return thumbs;
  });
</script>

<div
  class="fl-scrubber"
  class:is-thin={thin}
  bind:clientWidth={measuredWidth}
  style:height={height ? `${height}px` : undefined}
  style:--fl-scrub-clear="{clear}px"
  data-testid="frameleaf-year-scrubber"
>
  <div
    bind:this={track}
    class="fl-scrub-track"
    class:is-dragging={dragging}
    role="slider"
    tabindex="0"
    aria-label={$t('frameleaf_library_jump_to_month')}
    aria-orientation="vertical"
    aria-valuemin={0}
    aria-valuemax={Math.max(0, months.length - 1)}
    aria-valuenow={currentIndex}
    aria-valuetext={current ? `${current.title}, ${$t('items_count', { values: { count: current.assetCount } })}` : ''}
    onpointerdown={onPointerDown}
    onpointermove={onPointerMove}
    onpointerup={onPointerUp}
    onpointercancel={onPointerUp}
    onpointerleave={onPointerLeave}
    onkeydown={onKeyDown}
    onfocus={() => (keyboardFocus = !dragging)}
    onblur={() => (keyboardFocus = false)}
  >
    {#each years as year (year.year)}
      <i class="fl-scrub-yeartick" style:top="{year.start * 100}%" aria-hidden="true"></i>
      {#if labelledYears.has(year.year)}
        <span class="fl-scrub-year" data-scrub-year={year.year} style:top="{year.start * 100}%" aria-hidden="true"
          >{year.year}</span
        >
      {/if}
    {/each}
    {#each months as month (month.key)}
      <i
        class="fl-scrub-tick"
        class:is-current={month.key === currentKey}
        data-year-month={month.key}
        style:top="{month.center * 100}%"
        style:width="{4 + Math.round((month.assetCount / maxCount) * 8)}px"
        aria-hidden="true"
      ></i>
    {/each}
    <span class="fl-scrub-marker" style:top="{markerFraction * 100}%" aria-hidden="true"></span>
    {#if bubble}
      <div
        class="fl-scrub-bubble"
        class:has-thumbs={bubbleThumbs.length > 0}
        style:top="{bubbleFraction * 100}%"
        aria-hidden="true"
      >
        {bubble.title}
        <small>{$t('items_count', { values: { count: bubble.assetCount } })}</small>
        {#if bubbleThumbs.length > 0}
          <div class="fl-scrub-thumbs">
            {#each bubbleThumbs as src, index (index)}
              <img {src} alt="" loading="lazy" decoding="async" />
            {/each}
          </div>
        {/if}
      </div>
    {/if}
  </div>
</div>

<style>
  /*
   * The column at the end of the rows, inside the page gutter (LIB-P4: the timeline leaves it free
   * of photos as `--fl-tl-scrubber-space`). The track starts below the stuck frosted toolbar, or
   * below the page header, toolbar and grouping row while they are on screen, since they span this
   * column (apple-style.css `.tl-scrubber` top). Only the track takes the pointer.
   */
  .fl-scrubber {
    position: absolute;
    inset-block: 0;
    inset-inline-end: var(--fl-library-gutter-end, 0px);
    z-index: 4;
    width: 34px;
    padding: calc(max(var(--fl-sticky-offset, 0px), var(--fl-scrub-clear, 0px)) + var(--fl-space-2)) 0 var(--fl-space-2);
    pointer-events: none;
    touch-action: none;
  }
  .fl-scrub-track {
    pointer-events: auto;
  }
  .fl-scrub-track {
    position: relative;
    height: 100%;
    width: 100%;
    cursor: ns-resize;
  }
  /*
   * Touch and narrow screens (prototype timeline-library.css, 700px): a 1px line with the months as
   * short ticks and a dot where the library is, in a 28px column beside the photos. The year labels
   * are left out (the bubble names the month while dragging).
   */
  .fl-scrubber.is-thin {
    width: 28px;
  }
  .fl-scrubber.is-thin .fl-scrub-track::before {
    content: '';
    position: absolute;
    inset-block: 0;
    inset-inline-end: 12px;
    width: 1px;
    background: var(--fl-border);
  }
  .fl-scrubber.is-thin .fl-scrub-year,
  .fl-scrubber.is-thin .fl-scrub-yeartick {
    display: none;
  }
  .fl-scrubber.is-thin .fl-scrub-tick {
    inset-inline-end: 12px;
    height: 1px;
    border-radius: 0;
  }
  .fl-scrubber.is-thin .fl-scrub-marker {
    inset-inline-end: 8px;
    width: 9px;
    height: 9px;
    border-radius: 50%;
    box-shadow: 0 0 0 2px var(--fl-canvas);
  }
  .fl-scrub-yeartick {
    position: absolute;
    inset-inline-end: 4px;
    width: 14px;
    height: 1px;
    background: var(--fl-border);
  }
  /*
   * FL-2227: the label hangs just below its tick, inside its own year (a labelled year has at least
   * MIN_YEAR_LABEL_GAP of track), rather than centred on the boundary with its top half over the
   * previous year's last month.
   */
  .fl-scrub-year {
    position: absolute;
    inset-inline-end: 20px;
    line-height: 1;
    cursor: pointer;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    font-variant-numeric: tabular-nums;
  }
  .fl-scrub-tick {
    position: absolute;
    inset-inline-end: 6px;
    height: 2px;
    border-radius: 1px;
    background: var(--fl-border);
    transform: translateY(-50%);
  }
  .fl-scrub-tick.is-current {
    background: var(--fl-accent);
  }
  .fl-scrub-marker {
    position: absolute;
    inset-inline-end: 2px;
    width: 18px;
    height: 3px;
    border-radius: 2px;
    background: var(--fl-accent);
    transform: translateY(-50%);
  }
  /*
   * FL-2275: the bubble is drawn inside the track beside the pointer, over the year label that
   * overhangs the track's edge. It only shows what is under the pointer, so presses go through it
   * to the label or the track.
   */
  .fl-scrub-bubble {
    position: absolute;
    inset-inline-end: 28px;
    transform: translateY(-50%);
    pointer-events: none;
    display: grid;
    padding: var(--fl-space-1) var(--fl-space-2);
    border-radius: var(--fl-radius-control-compact);
    background: var(--fl-raised);
    color: var(--fl-text);
    border: 1px solid var(--fl-border);
    white-space: nowrap;
    font-size: var(--fl-font-small);
  }
  .fl-scrub-bubble small {
    color: var(--fl-muted);
  }
  .fl-scrub-bubble.has-thumbs {
    width: 196px;
    padding: var(--fl-space-2);
    border-radius: var(--fl-radius-card);
    background: var(--fl-panel);
    box-shadow: var(--fl-shadow-2);
    white-space: normal;
  }
  .fl-scrub-thumbs {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: var(--fl-space-1);
    margin-top: var(--fl-space-2);
    height: 44px;
  }
  .fl-scrub-thumbs img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    border-radius: var(--fl-radius-sm);
    display: block;
  }
</style>
