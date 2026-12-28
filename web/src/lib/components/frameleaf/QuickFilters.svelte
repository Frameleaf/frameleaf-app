<script lang="ts">
  /**
   * Quick filters, after the prototype's `QuickFilters.jsx`: one-click filters and a date chart in a
   * band directly above the library toolbar. Your preferences › Look & playback hides it.
   *
   * The chart draws the whole library by year and a year's months once it is chosen. Its bars stand
   * on a baseline between the first and last date, so it reads as a time axis, and each names its
   * date and count on hover or focus. The row is quiet next to the toolbar: no caption, and no
   * outlines on the buttons. The pencil
   * chooses the buttons and pins saved searches; both are kept with the account. "Clear all" beside
   * the active filters clears what is chosen here. Phones get one row that scrolls sideways.
   */
  import { goto } from '$app/navigation';
  import {
    destinationFilterFields,
    withoutDiscoveryFilter,
    withoutDiscoveryFilters,
    type DiscoveryDestination,
    type DiscoveryQuery,
  } from '$lib/components/discovery/query';
  import Menu from '$lib/components/frameleaf/Menu.svelte';
  import MenuItem from '$lib/components/frameleaf/MenuItem.svelte';
  import { formatDate } from '$lib/frameleaf/date-format';
  import { libraryView } from '$lib/frameleaf/library-view.svelte';
  import {
    buildDateChart,
    loadChartMonths,
    QUICK_FILTER_LIMIT,
    QUICK_FILTERS,
    yearRange,
    type ChartBar,
    type ChartMonth,
    type QuickFilter,
  } from '$lib/frameleaf/quick-filters';
  import { fromSavedSearch } from '$lib/frameleaf/search-palette';
  import { sessionAccess } from '$lib/frameleaf/session-access.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import type { TimelineManagerOptions } from '$lib/managers/timeline-manager/types';
  import { Route } from '$lib/route';
  import { savedSearchesStore } from '$lib/stores/saved-searches.svelte';
  import { Icon, toastManager } from '@frameleaf/ui';
  import { mdiChevronLeft, mdiFilterOutline, mdiPencilOutline } from '@mdi/js';
  import { isEqual } from 'lodash-es';
  import { onMount } from 'svelte';
  import { locale, t } from 'svelte-i18n';

  type Props = {
    query: DiscoveryQuery;
    /** A filter the page already stands for (Favorites) is not offered on it. */
    destination?: DiscoveryDestination;
    /** The timeline's own months. */
    months: readonly ChartMonth[];
    /** Whether those months are still being read; the chart keeps what it had until they are. */
    loading?: boolean;
    /** What to ask for the chart's months when the timeline's are narrowed by a date or not by capture date. */
    monthsQuery?: TimelineManagerOptions | null;
    onApply: (next: DiscoveryQuery) => void;
    /** A pinned search: the page applies it, or opens it as a search. */
    onOpenSearch: (saved: DiscoveryQuery) => void;
    /** In 2.0's Filter panel (FL-2482): every quick filter and saved search, no chooser and no date chart. */
    panel?: boolean;
  };

  let {
    query,
    destination,
    months,
    loading = false,
    monthsQuery = null,
    onApply,
    onOpenSearch,
    panel = false,
  }: Props = $props();

  onMount(() => {
    void savedSearchesStore.load();
  });

  const assistant = $derived(featureFlagsManager.value.search && !!featureFlagsManager.value.assistant);
  const offered = $derived.by(() => {
    const stated = new Set(destinationFilterFields(destination));
    return QUICK_FILTERS.filter(({ condition }) =>
      condition ? Object.keys(condition).every((field) => !stated.has(field)) : assistant,
    );
  });
  const chosen = $derived(libraryView.value.quickFilterButtons);
  const buttons = $derived(panel ? offered : offered.filter(({ id }) => chosen.includes(id)));
  const searches = $derived(
    savedSearchesStore.list.flatMap((item) => {
      const saved = fromSavedSearch(item);
      return saved ? [{ name: item.name, pinned: !!item.pinned, query: saved }] : [];
    }),
  );

  const isOn = ({ condition }: QuickFilter) =>
    !!condition &&
    Object.entries(condition).every(([field, value]) =>
      isEqual(query.filter[field as keyof DiscoveryQuery['filter']], value),
    );
  const toggle = (item: QuickFilter) => {
    if (!item.condition) {
      void goto(Route.askAssistant());
      return;
    }
    let next = query;
    if (isOn(item)) {
      for (const field of Object.keys(item.condition)) {
        next = withoutDiscoveryFilter(next, field);
      }
    } else {
      next = { ...query, filter: { ...query.filter, ...item.condition } };
    }
    onApply(next);
  };

  // Words, a similar photo and a shared space are never applied here, so such a search is never on.
  const isSearchOn = (saved: DiscoveryQuery) =>
    !saved.text.trim() &&
    isEqual(saved.filter, query.filter) &&
    saved.imageEnrichment === query.imageEnrichment &&
    !saved.queryAssetId &&
    !saved.spaceId;
  const toggleSearch = (saved: DiscoveryQuery) =>
    isSearchOn(saved) ? onApply(withoutDiscoveryFilters(query)) : onOpenSearch(saved);

  const choose = (id: string) => {
    if (chosen.includes(id)) {
      libraryView.set({ quickFilterButtons: chosen.filter((item) => item !== id) });
      return;
    }
    // Ids only a newer client knows are kept, and are the first to go at the server's limit.
    const isKnown = (item: string) => QUICK_FILTERS.some((filter) => filter.id === item);
    const next = [...chosen.filter((item) => !isKnown(item)), ...chosen.filter((item) => isKnown(item)), id];
    libraryView.set({ quickFilterButtons: next.slice(-QUICK_FILTER_LIMIT) });
  };
  const pin = async (name: string, pinned: boolean) => {
    if (!(await savedSearchesStore.pin(name, pinned))) {
      toastManager.warning($t('frameleaf_library_view_save_failed'));
    }
  };

  let asked = $state.raw<ChartMonth[] | null>(null);
  // A string, so a filter object rebuilt with the same content does not ask again.
  const request = $derived(monthsQuery && JSON.stringify(monthsQuery));
  $effect(() => {
    void sessionAccess.revision;
    if (!request) {
      asked = null;
      return;
    }
    let stale = false;
    loadChartMonths(JSON.parse(request))
      .then((result) => {
        if (!stale) {
          asked = result;
        }
      })
      .catch(() => {
        // The chart is an extra way in: without an answer it keeps what it had.
      });
    return () => {
      stale = true;
    };
  });
  /** The months last known in full, so the chart stays put while the narrowed page loads. */
  let known = $state.raw<readonly ChartMonth[]>([]);
  $effect(() => {
    if (request ? asked : !loading) {
      known = request ? asked! : months;
    }
  });

  const takenAt = $derived(query.filter.takenAt);
  const chart = $derived(buildDateChart(known, takenAt, $locale ?? 'en'));
  const active = $derived(chart.bars.find((bar) => takenAt?.gte === bar.from && takenAt?.lte === bar.to));
  const setDates = (value: { gte: string; lte: string } | null) =>
    onApply(
      value ? { ...query, filter: { ...query.filter, takenAt: value } } : withoutDiscoveryFilter(query, 'takenAt'),
    );
  /**
   * The axis ends: a year as it is; a month without its year where the back button names it, and
   * with it ("Jun 2025") in a library of one year, where there is no back button.
   */
  const endLabel = (bar: ChartBar) =>
    chart.year === null || !chart.canGoBack
      ? bar.label
      : formatDate(new Date(`${bar.key}-15T00:00:00Z`), { month: 'short', timeZone: 'UTC' }, $locale ?? 'en');
  const pickBar = (bar: ChartBar) => {
    if (bar !== active) {
      setDates({ gte: bar.from, lte: bar.to });
    } else {
      // The chosen month again: back to its year, or to every date in a library of one year.
      setDates(chart.canGoBack && chart.year !== null ? yearRange(chart.year) : null);
    }
  };
</script>

<div
  class="fl-quick-filters"
  role="group"
  aria-label={$t('frameleaf_quick_filters_label')}
  data-testid="frameleaf-quick-filters"
>
  <div class="fl-quick-scroll">
    {#each buttons as item (item.id)}
      {@const on = isOn(item)}
      <button
        type="button"
        class="fl-quick-chip"
        class:is-on={on}
        class:is-ask={!item.condition}
        aria-pressed={item.condition ? on : undefined}
        onclick={() => toggle(item)}
      >
        <Icon icon={item.icon} size="14" aria-hidden />
        {$t(item.label)}
      </button>
    {/each}
    {#each searches.filter(({ pinned }) => panel || pinned) as saved (saved.name)}
      {@const on = isSearchOn(saved.query)}
      <button
        type="button"
        class="fl-quick-chip"
        class:is-on={on}
        aria-pressed={on}
        onclick={() => toggleSearch(saved.query)}
      >
        <Icon icon={mdiFilterOutline} size="14" aria-hidden />
        <span class="fl-quick-name">{saved.name}</span>
      </button>
    {/each}
  </div>

  {#if !panel}
    <div class="fl-quick-choose">
      <Menu label={$t('frameleaf_quick_filters_choose')}>
        {#snippet trigger()}<Icon icon={mdiPencilOutline} size="16" aria-hidden />{/snippet}
        <p role="presentation">{$t('frameleaf_quick_filters_buttons')}</p>
        {#each offered as item (item.id)}
          <MenuItem checked={chosen.includes(item.id)} keepOpen onSelect={() => choose(item.id)}>
            <Icon icon={item.icon} size="16" aria-hidden />
            {$t(item.label)}
          </MenuItem>
        {/each}
        {#if searches.length > 0}
          <p role="presentation">{$t('frameleaf_search_saved_searches')}</p>
          {#each searches as saved (saved.name)}
            <MenuItem checked={saved.pinned} keepOpen onSelect={() => void pin(saved.name, !saved.pinned)}>
              <Icon icon={mdiFilterOutline} size="16" aria-hidden />
              <span class="fl-quick-name">{saved.name}</span>
            </MenuItem>
          {/each}
        {/if}
      </Menu>
    </div>
  {/if}

  {#if !panel && (chart.bars.length > 1 || chart.canGoBack)}
    <div class="fl-quick-dates">
      {#if chart.year !== null && chart.canGoBack}
        <button
          type="button"
          class="fl-quick-back"
          title={$t('frameleaf_quick_filters_all_years')}
          aria-label={$t('frameleaf_quick_filters_all_years')}
          onclick={() => setDates(null)}
        >
          <Icon icon={mdiChevronLeft} size="16" aria-hidden />
          {active?.label ?? chart.year}
        </button>
      {/if}
      <span class="fl-quick-end">{endLabel(chart.bars[0])}</span>
      <div
        class="fl-quick-bars"
        role="group"
        aria-label={chart.year === null
          ? $t('frameleaf_quick_filters_years')
          : $t('frameleaf_quick_filters_months', { values: { year: String(chart.year) } })}
      >
        {#each chart.bars as bar (bar.key)}
          <button
            type="button"
            class:is-on={bar === active}
            class:is-dim={active && bar !== active}
            aria-pressed={bar === active}
            aria-label={$t('frameleaf_quick_filters_bar', { values: { label: bar.label, count: bar.count } })}
            data-tip={`${bar.label} · ${$t('frameleaf_memories_item_count', { values: { count: bar.count } })}`}
            onclick={() => pickBar(bar)}
          >
            <span style:height="{bar.heightPercent}%"></span>
          </button>
        {/each}
      </div>
      <span class="fl-quick-end">{endLabel(chart.bars.at(-1)!)}</span>
    </div>
  {/if}
</div>

<style>
  .fl-quick-filters {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
    /* As the toolbar's band under it: edge to edge over the page gutters, its controls on the gutter line. */
    margin-inline: calc(-1 * var(--fl-library-gutter-start, 0px)) calc(-1 * var(--fl-library-gutter-end, 0px));
    padding-block: var(--fl-space-2);
    padding-inline: var(--fl-library-gutter-start, 0px) var(--fl-library-gutter-end, 0px);
    border-bottom: 1px solid var(--fl-border);
    background: var(--fl-panel);
  }
  /* Buttons that do not fit scroll sideways; the fade falls on the row's own end padding until they do. */
  .fl-quick-scroll {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
    min-width: 0;
    padding-inline-end: var(--fl-space-4);
    overflow-x: auto;
    scrollbar-width: none;
    mask-image: linear-gradient(to right, black calc(100% - var(--fl-space-4)), transparent);
  }
  .fl-quick-scroll:dir(rtl) {
    mask-image: linear-gradient(to left, black calc(100% - var(--fl-space-4)), transparent);
  }
  .fl-quick-chip {
    display: inline-flex;
    flex: none;
    align-items: center;
    gap: var(--fl-space-1);
    height: var(--fl-chip-height);
    min-height: 0;
    padding: 0 var(--fl-space-3);
    border: none;
    border-radius: var(--fl-radius-control);
    background: transparent;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    font-weight: 500;
    line-height: 1;
    white-space: nowrap;
    cursor: pointer;
    transition:
      background-color var(--fl-motion-fast) var(--fl-ease),
      color var(--fl-motion-fast) var(--fl-ease);
  }
  /* Quiet until used: the toolbar below keeps the outlined buttons. */
  .fl-quick-chip:hover {
    background: var(--fl-raised);
    color: var(--fl-text);
  }
  /* Inside the scroller, which would clip a ring drawn outside the button. */
  .fl-quick-chip:focus-visible {
    outline-offset: -2px;
  }
  .fl-quick-chip.is-on {
    background: var(--fl-accent-soft);
    color: var(--fl-accent);
  }
  .fl-quick-chip.is-ask {
    color: var(--fl-ai-ink);
  }
  .fl-quick-chip.is-ask:hover {
    background: var(--fl-ai-soft);
  }
  .fl-quick-name {
    max-width: 12rem;
    overflow: hidden;
    line-height: 1.4;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .fl-quick-choose {
    flex: none;
    /* The row's fading end is already the space between them. */
    margin-inline-start: calc(-1 * var(--fl-space-2));
  }
  .fl-quick-choose p {
    margin: 0;
    padding: var(--fl-space-2) var(--fl-space-3) var(--fl-space-1);
    color: var(--fl-muted);
    font-size: var(--fl-font-micro);
    font-weight: 600;
  }
  .fl-quick-dates {
    display: flex;
    flex: none;
    align-items: center;
    gap: var(--fl-space-2);
    margin-inline-start: auto;
  }
  .fl-quick-end,
  .fl-quick-back {
    color: var(--fl-muted);
    font-size: var(--fl-font-micro);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .fl-quick-back {
    display: inline-flex;
    align-items: center;
    min-height: 28px;
    padding: 0 var(--fl-space-1);
    border: none;
    border-radius: var(--fl-radius-sm);
    background: transparent;
    color: var(--fl-accent);
    cursor: pointer;
  }
  /* A time axis, not a boxed control: bars stand on a baseline between the first and last date. */
  .fl-quick-bars {
    display: flex;
    max-width: 280px;
    height: 26px;
    border-bottom: 1px solid var(--fl-border);
  }
  /* The whole column is the target, not only the drawn bar; a long library's bars get thinner. */
  .fl-quick-bars button {
    position: relative;
    display: flex;
    flex: 0 1 11px;
    align-items: flex-end;
    justify-content: center;
    width: 11px;
    min-width: 0;
    min-height: 0;
    height: 100%;
    padding: 0;
    border: none;
    background: transparent;
    cursor: pointer;
  }
  .fl-quick-bars span {
    width: calc(100% - 2px);
    border-radius: var(--fl-radius-xs) var(--fl-radius-xs) 0 0;
    background: color-mix(in srgb, var(--fl-accent) 50%, transparent);
    transition: background-color var(--fl-motion-fast) var(--fl-ease);
  }
  .fl-quick-bars .is-dim:not(:hover, :focus-visible) span {
    background: color-mix(in srgb, var(--fl-accent) 22%, transparent);
  }
  .fl-quick-bars button:is(:hover, :focus-visible) span,
  .fl-quick-bars .is-on span {
    background: var(--fl-accent);
  }
  /* The date and count show at once; a title tooltip waits a second and never shows on focus. */
  .fl-quick-bars button:is(:hover, :focus-visible)::after {
    content: attr(data-tip);
    position: absolute;
    inset-block-start: calc(100% + var(--fl-space-2));
    inset-inline-end: 0;
    z-index: var(--fl-z-popover);
    padding: var(--fl-space-1) var(--fl-space-2);
    border-radius: var(--fl-radius-control);
    background: var(--fl-text);
    color: var(--fl-canvas);
    font-size: var(--fl-font-micro);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
    pointer-events: none;
  }
  /* Phones: one row, without the chart. The photos run to 8px from the edge; controls sit at the 16px gutter. */
  @media (max-width: 767px) {
    .fl-quick-filters {
      padding-inline: calc(var(--fl-library-gutter-start, 0px) + var(--fl-space-2))
        calc(var(--fl-library-gutter-end, 0px) + var(--fl-space-2));
    }
    .fl-quick-scroll {
      flex: 1;
    }
    .fl-quick-dates {
      display: none;
    }
  }
</style>
