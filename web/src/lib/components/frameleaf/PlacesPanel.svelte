<script lang="ts">
  /**
   * Places (FL-51), a port of the prototype's `Places.jsx` and its `discovery.css` styles.
   *
   * Real data only: one representative photo per city from `GET /search/cities`, per-city counts of
   * photos and videos from `GET /search/cities/counts` (the same owners and privacy rules: Locked,
   * trashed and hidden items and the places of partners who hide their locations never count), and
   * the number of items with no place from the search statistics. Grouped by country and then
   * state (the default, remembered per device), or one grid of every place.
   *
   * A place card opens the search for that place; its map button opens the Map centred on it. A
   * state card shows its located cities on a small drawn map (the prototype's offline stylised base;
   * no tiles are fetched) and opens the search for the state; a country's "View all" opens the
   * search for the country.
   */
  import { goto } from '$app/navigation';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import EmptyState from '$lib/components/frameleaf/EmptyState.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import LandmarkBadge from '$lib/components/frameleaf/LandmarkBadge.svelte';
  import VirtualGrid from '$lib/components/frameleaf/VirtualGrid.svelte';
  import YourPlaces from '$lib/components/frameleaf/YourPlaces.svelte';
  import { landmarkKind, landmarkStateId, type LandmarkCard } from '$lib/frameleaf/landmarks';
  import {
    buildPlacesTree,
    filterPlacesTree,
    placeNameMatches,
    stateMapDots,
    type PlaceCity,
  } from '$lib/frameleaf/places';
  import { Route } from '$lib/route';
  import { PlacesGroupBy, placesViewSettings } from '$lib/stores/preferences.store';
  import { getAssetMediaUrl } from '$lib/utils';
  import {
    collapseAllPlacesGroups,
    expandAllPlacesGroups,
    isPlacesGroupCollapsed,
    togglePlacesGroupCollapsing,
  } from '$lib/utils/places-utils';
  import { AssetMediaSize, type AssetResponseDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiArrowCollapseAll,
    mdiArrowExpandAll,
    mdiChevronDown,
    mdiChevronRight,
    mdiEarth,
    mdiMagnify,
    mdiMapMarkerOutline,
    mdiMapOutline,
    mdiMapSearchOutline,
  } from '@mdi/js';
  import { t } from 'svelte-i18n';

  interface Props {
    places: AssetResponseDto[];
    /** photos and videos per city name */
    counts: Map<string, number>;
    /** FL-354: landmarks and attractions the account has photos at, listed under their region. */
    landmarks?: LandmarkCard[];
    /** timeline items with no place, or null when unknown */
    unplaced: number | null;
    /** The places could not be loaded: say so with a retry, never "no places yet". */
    failed?: boolean;
    onRetry?: () => unknown;
    retrying?: boolean;
  }

  let { places, counts, landmarks = [], unplaced, failed = false, onRetry, retrying = false }: Props = $props();

  let search = $state('');

  const MAP_WIDTH = 240;
  const MAP_HEIGHT = 180;

  const tree = $derived(
    buildPlacesTree(places, counts, {
      unknownCountry: $t('frameleaf_places_unknown_country'),
      unknownState: $t('frameleaf_places_unknown_state'),
    }),
  );
  // A landmark shows while the search box is empty or names it; one that is named keeps its region open.
  const shownLandmarks = $derived(
    search.trim() ? landmarks.filter((landmark) => placeNameMatches(landmark.label, search)) : landmarks,
  );
  const landmarksByState = $derived.by(() => {
    const byState = new Map<string, LandmarkCard[]>();
    for (const landmark of shownLandmarks) {
      const id = landmarkStateId(landmark);
      let list = byState.get(id);
      if (!list) {
        list = [];
        byState.set(id, list);
      }
      list.push(landmark);
    }
    return byState;
  });
  const visible = $derived(filterPlacesTree(tree, search, (stateId) => landmarksByState.has(stateId)));
  const grouped = $derived($placesViewSettings.groupBy !== PlacesGroupBy.None);
  const groupIds = $derived(visible.countries.map((country) => country.id));
  const allCollapsed = $derived(
    groupIds.length > 0 && groupIds.every((id) => isPlacesGroupCollapsed($placesViewSettings, id)),
  );
  const visibleCount = $derived(
    grouped
      ? visible.countries.reduce(
          (sum, country) =>
            sum +
            country.states.reduce(
              (inner, state) => inner + state.cities.length + (landmarksByState.get(state.id)?.length ?? 0),
              0,
            ),
          0,
        )
      : visible.cities.length + shownLandmarks.length,
  );
  const summary = $derived(
    failed
      ? ''
      : tree.cities.length === 0
        ? $t('frameleaf_places_subtitle_empty')
        : [
            $t('frameleaf_places_summary', {
              values: { places: tree.cities.length, items: tree.total },
            }),
            unplaced ? $t('frameleaf_places_unplaced', { values: { count: unplaced } }) : null,
          ]
            .filter(Boolean)
            .join(' · '),
  );

  // FL-1019: what Your places says each named place is near
  const towns = $derived(
    tree.countries.flatMap((country) =>
      country.states.flatMap((state) =>
        state.cities.map((city) => ({
          latitude: city.latitude,
          longitude: city.longitude,
          label: `${city.name}, ${state.name}`,
        })),
      ),
    ),
  );

  const setGrouped = (value: boolean) =>
    placesViewSettings.update((settings) => ({
      ...settings,
      groupBy: value ? PlacesGroupBy.CountryState : PlacesGroupBy.None,
    }));

  /** A cover without a thumbnail shows the card's own surface, not the browser's broken-image icon. */
  const hideBroken = (event: Event) => ((event.currentTarget as HTMLImageElement).style.visibility = 'hidden');

  const mapHref = (city: PlaceCity) =>
    city.latitude !== null && city.longitude !== null
      ? Route.map({ zoom: 11, lat: city.latitude, lng: city.longitude })
      : undefined;
</script>

{#snippet placeCard(city: PlaceCity)}
  {@const map = mapHref(city)}
  <!-- Places.jsx:11-45 -->
  <div class="dv-place">
    <a
      class="dv-place-main"
      href={Route.search(city.query)}
      aria-label={$t('frameleaf_places_card_label', { values: { name: city.name, count: city.count } })}
    >
      <img
        src={getAssetMediaUrl({ id: city.coverId, size: AssetMediaSize.Thumbnail })}
        alt=""
        loading="lazy"
        onerror={hideBroken}
      />
      <span class="dv-shade" aria-hidden="true"></span>
      <span class="dv-place-copy">
        <strong>{city.name}</strong>
        <small>{$t('frameleaf_places_items', { values: { count: city.count } })}</small>
      </span>
    </a>
    {#if map}
      <a
        class="dv-place-map"
        href={map}
        aria-label={$t('frameleaf_places_show_on_map', { values: { name: city.name } })}
        title={$t('frameleaf_places_view_on_map')}
      >
        <Icon icon={mdiMapOutline} size="16" />
      </a>
    {/if}
  </div>
{/snippet}

{#snippet landmarkCard(landmark: LandmarkCard)}
  {@const kind = $t(landmarkKind(landmark.kind).labelKey)}
  <div class="dv-place">
    <a
      class="dv-place-main"
      href={landmark.href}
      aria-label={$t('frameleaf_landmarks_card_label', {
        values: { name: landmark.label, kind, count: landmark.count },
      })}
    >
      <img
        src={getAssetMediaUrl({ id: landmark.coverAssetId, size: AssetMediaSize.Thumbnail })}
        alt=""
        loading="lazy"
        onerror={hideBroken}
      />
      <span class="dv-shade" aria-hidden="true"></span>
      <span class="dv-landmark-kind">
        <LandmarkBadge {landmark} size={24} />
        {kind}
      </span>
      <span class="dv-place-copy">
        <strong>{landmark.label}</strong>
        <small>{$t('frameleaf_places_items', { values: { count: landmark.count } })}</small>
      </span>
    </a>
    <a
      class="dv-place-map"
      href={Route.map({ zoom: 14, lat: landmark.latitude, lng: landmark.longitude })}
      aria-label={$t('frameleaf_places_show_on_map', { values: { name: landmark.label } })}
      title={$t('frameleaf_places_view_on_map')}
    >
      <Icon icon={mdiMapOutline} size="16" />
    </a>
  </div>
{/snippet}

<section class="discovery dv-places" aria-label={$t('places')}>
  <header class="dv-header">
    <div>
      <h1>{$t('places')}</h1>
      {#if summary}<p>{summary}</p>{/if}
    </div>
    <div class="dv-header-actions">
      <!-- FL-1412 (M13): with no places there is nothing to find or group, so only the Map button. -->
      {#if failed || tree.cities.length > 0}
        <label class="dv-search">
          <Icon icon={mdiMagnify} size="16" />
          <input
            type="search"
            placeholder={$t('frameleaf_places_find')}
            aria-label={$t('frameleaf_places_find')}
            bind:value={search}
          />
        </label>
        <Button pressed={grouped} onclick={() => setGrouped(!grouped)}>
          <Icon icon={mdiEarth} size="16" />
          {$t('frameleaf_places_group_by_country')}
        </Button>
        {#if grouped && groupIds.length > 0}
          <Button onclick={() => (allCollapsed ? expandAllPlacesGroups() : collapseAllPlacesGroups(groupIds))}>
            <Icon icon={allCollapsed ? mdiArrowExpandAll : mdiArrowCollapseAll} size="16" />
            {allCollapsed ? $t('expand_all') : $t('collapse_all')}
          </Button>
        {/if}
      {/if}
      <!-- FL-1960 (C20): the rail's "Places & map" opens this page, so the Map is one click from here. -->
      <Button onclick={() => goto(Route.map())}>
        <Icon icon={mdiMapOutline} size="16" />
        {$t('map')}
      </Button>
    </div>
  </header>

  {#if !failed}
    <YourPlaces {towns} />
  {/if}

  {#if failed}
    <InlineError
      title={$t('frameleaf_places_failed_title')}
      message={$t('frameleaf_places_failed_body')}
      {onRetry}
      {retrying}
    />
  {:else if tree.cities.length === 0}
    <EmptyState
      icon={mdiMapMarkerOutline}
      title={$t('frameleaf_places_empty_title')}
      message={$t('frameleaf_places_empty_help')}
    />
  {:else if visibleCount === 0}
    <EmptyState
      icon={mdiMapSearchOutline}
      title={$t('frameleaf_places_no_match_title', { values: { query: search.trim() } })}
      message={$t('frameleaf_places_no_match_help')}
    />
  {:else if grouped}
    {#each visible.countries as country (country.id)}
      {@const open = !isPlacesGroupCollapsed($placesViewSettings, country.id)}
      <section class="dv-section dv-country" aria-label={country.name}>
        <div class="dv-section-heading">
          <h2>
            <button
              type="button"
              class="dv-group-toggle"
              aria-expanded={open}
              onclick={() => togglePlacesGroupCollapsing(country.id)}
            >
              <Icon icon={open ? mdiChevronDown : mdiChevronRight} size="18" />
              <span class="dv-group-name"
                ><span>{country.name}</span>
                <small>{$t('frameleaf_places_items', { values: { count: country.count } })}</small></span
              >
            </button>
          </h2>
          <a class="dv-link" href={Route.search(country.query)}>
            {$t('frameleaf_explore_view_all')}
            <Icon icon={mdiChevronRight} size="16" />
          </a>
        </div>
        {#if open}
          {#each country.states as state (state.id)}
            {@const dots = stateMapDots(state.cities, MAP_WIDTH, MAP_HEIGHT)}
            <!-- A place name can hold spaces ("British Columbia"), which break a url(#id) reference. -->
            {@const gridId = `dv-grid-${state.id.replaceAll(/[^\w-]/g, '_')}`}
            <div class="dv-state">
              <div class="dv-state-map">
                <!-- Places.jsx:141-145: the prototype's offline stylised map of the state's places. -->
                <svg
                  class="dv-state-art"
                  viewBox="0 0 {MAP_WIDTH} {MAP_HEIGHT}"
                  preserveAspectRatio="xMidYMid slice"
                  aria-hidden="true"
                >
                  <defs>
                    <pattern id={gridId} width="24" height="24" patternUnits="userSpaceOnUse">
                      <path d="M 24 0 L 0 0 0 24" fill="none" class="dv-grid-line" />
                    </pattern>
                  </defs>
                  <rect width={MAP_WIDTH} height={MAP_HEIGHT} fill="url(#{gridId})" />
                  {#each dots as dot (dot.id)}
                    <circle cx={dot.x} cy={dot.y} r={dot.r} class="dv-dot" />
                  {/each}
                </svg>
                <a
                  class="dv-state-label"
                  href={Route.search(state.query)}
                  aria-label={$t('frameleaf_places_state_label', {
                    values: { name: state.name, count: state.count },
                  })}
                >
                  <strong>{state.name}</strong>
                  <small>
                    {$t('frameleaf_places_items', { values: { count: state.count } })} ·
                    {$t('frameleaf_places_place_count', { values: { count: state.cities.length } })}
                  </small>
                </a>
              </div>
              <div>
                <VirtualGrid items={state.cities} key={(city) => city.id} class="dv-place-grid">
                  {#snippet children({ item: city })}
                    {@render placeCard(city)}
                  {/snippet}
                </VirtualGrid>
                {#if landmarksByState.has(state.id)}
                  <h3 class="dv-landmarks-title">{$t('frameleaf_landmarks_title')}</h3>
                  <VirtualGrid
                    items={landmarksByState.get(state.id) ?? []}
                    key={(landmark) => landmark.id}
                    class="dv-place-grid"
                  >
                    {#snippet children({ item: landmark })}
                      {@render landmarkCard(landmark)}
                    {/snippet}
                  </VirtualGrid>
                {/if}
              </div>
            </div>
          {/each}
        {/if}
      </section>
    {/each}
  {:else}
    <section class="dv-section" aria-label={$t('frameleaf_places_all')}>
      <VirtualGrid items={visible.cities} key={(city) => city.id} class="dv-place-grid wide">
        {#snippet children({ item: city })}
          {@render placeCard(city)}
        {/snippet}
      </VirtualGrid>
    </section>
    {#if shownLandmarks.length > 0}
      <section class="dv-section" aria-label={$t('frameleaf_landmarks_title')}>
        <h3 class="dv-landmarks-title">{$t('frameleaf_landmarks_title')}</h3>
        <VirtualGrid items={shownLandmarks} key={(landmark) => landmark.id} class="dv-place-grid wide">
          {#snippet children({ item: landmark })}
            {@render landmarkCard(landmark)}
          {/snippet}
        </VirtualGrid>
      </section>
    {/if}
  {/if}
</section>

<style>
  /* discovery.css (Places) */
  .discovery {
    width: 100%;
    max-width: 1400px;
    min-width: 0;
    margin: 0 auto;
    /* The one page gutter: the page area's 8px + --fl-page-inline = 24px desktop, 16px phone. */
    padding: var(--fl-space-8) var(--fl-page-inline) var(--fl-space-10);
    box-sizing: border-box;
    color: var(--fl-text);
    font-size: var(--fl-font-size);
  }
  .discovery h1 {
    margin: 0;
    /* One page-title size across the discovery pages (prototype People, Pets, Tags, Folders). */
    font: var(--fl-type-display);
    letter-spacing: var(--fl-tracking-display);
  }
  .discovery h2 {
    margin: 0;
    font-size: 15px;
    font-weight: 580;
  }
  /* FL-707 P5: explanatory text is at least 12px. */
  .discovery small {
    font-size: var(--fl-font-small);
    color: var(--fl-muted);
  }
  .discovery strong {
    font-weight: 560;
  }
  .dv-header {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-start;
    justify-content: space-between;
    gap: var(--fl-space-4);
    margin-bottom: var(--fl-space-6);
  }
  .dv-header p {
    margin: var(--fl-space-2) 0 0;
    color: var(--fl-muted);
    font-size: 13px;
    line-height: 1.6;
  }
  .dv-header-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-3) var(--fl-space-2);
  }
  .dv-search {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
    min-height: 34px;
    padding: 0 var(--fl-space-3);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    background: var(--fl-raised);
    color: var(--fl-muted);
  }
  .dv-search input {
    min-width: 150px;
    padding: var(--fl-space-2) 0;
    border: 0;
    background: none;
    color: var(--fl-text);
    font: inherit;
    font-size: var(--fl-font-small);
  }
  .dv-search input:focus-visible {
    outline: none;
  }
  .dv-search:focus-within {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
  .dv-section {
    min-width: 0;
    margin: 0 0 var(--fl-space-8);
  }
  .dv-section-heading {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-3);
    margin-bottom: var(--fl-space-4);
  }
  /* The heading takes the row's free space so the full country name shows; the name is cut short
     only when it really can't fit beside its count and View all (a long name on a phone). */
  .dv-country .dv-section-heading h2 {
    flex: 1 1 auto;
    min-width: 0;
    font-size: 17px;
  }
  .dv-group-toggle {
    width: max-content;
    /* The button hangs 8px outside the heading (margin below), so it may use those 8px too. */
    max-width: calc(100% + var(--fl-space-2));
    min-width: 0;
    text-align: start;
  }
  /* Name and count flow as one line of text, so a name too long for the row wraps with its count
     after it instead of being cut short. */
  .dv-group-name {
    min-width: 0;
  }
  .dv-group-name small {
    margin-inline-start: var(--fl-space-2);
    white-space: nowrap;
  }
  .dv-group-toggle :global(svg),
  .dv-section-heading .dv-link {
    flex-shrink: 0;
    white-space: nowrap;
  }
  .dv-group-toggle {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
    min-height: 34px;
    /* The hover box hangs outside, so the chevron stays on the content edge. */
    margin-inline-start: calc(-1 * var(--fl-space-2));
    padding: var(--fl-space-1) var(--fl-space-2);
    border: 0;
    border-radius: var(--fl-radius-control);
    background: none;
    color: inherit;
    font: inherit;
    cursor: pointer;
  }
  .dv-group-name small {
    font-weight: 400;
  }
  .dv-group-toggle:hover {
    background: var(--fl-raised);
  }
  .dv-link {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-1);
    min-height: 30px;
    padding: var(--fl-space-2) 0 var(--fl-space-2) var(--fl-space-2);
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .dv-link:hover {
    color: var(--fl-text);
  }
  /* FL-1870 (EXP-33): a finger gets the shared touch target; the link looks the same. */
  @media (pointer: coarse) {
    .dv-link {
      min-height: var(--fl-control-height-touch);
    }
  }
  .dv-country {
    content-visibility: auto;
    contain-intrinsic-size: auto 260px;
  }
  .dv-state {
    display: grid;
    grid-template-columns: 240px minmax(0, 1fr);
    gap: var(--fl-space-4);
    margin-bottom: var(--fl-space-5);
    content-visibility: auto;
    contain-intrinsic-size: auto 200px;
  }
  .dv-state-map {
    position: relative;
    height: 180px;
    overflow: hidden;
    border-radius: var(--fl-radius-card);
    background: var(--fl-panel);
  }
  .dv-state-art {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
  }
  .dv-grid-line {
    stroke: var(--fl-border);
    stroke-width: 1;
  }
  .dv-dot {
    fill: color-mix(in srgb, var(--fl-accent), transparent 30%);
    stroke: var(--fl-panel);
    stroke-width: 2;
  }
  .dv-state-label {
    position: absolute;
    right: 0;
    bottom: 0;
    left: 0;
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-1);
    padding: var(--fl-space-8) var(--fl-space-4) var(--fl-space-3);
    background: linear-gradient(180deg, transparent, color-mix(in srgb, var(--fl-panel) 92%, transparent) 55%);
    color: var(--fl-text);
    text-align: start;
  }
  .dv-state-label:hover strong {
    text-decoration: underline;
  }
  .dv-places :global(.dv-place-grid) {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(170px, 1fr));
    gap: var(--fl-space-4);
  }
  .dv-places :global(.dv-place-grid.wide) {
    grid-template-columns: repeat(auto-fill, minmax(200px, 1fr));
  }
  .dv-place {
    position: relative;
    min-height: 180px;
    /* A large library visits hundreds of landmarks: a card far off screen is not styled, laid out or
       painted until it comes near. Its size never depends on its content (min-height, absolute
       children), so nothing moves when it is drawn. */
    content-visibility: auto;
    contain-intrinsic-size: auto 180px;
    overflow: hidden;
    border-radius: var(--fl-radius-card);
    background: var(--fl-raised);
  }
  .dv-place-main {
    position: absolute;
    inset: 0;
    color: var(--fl-viewer-text);
    background: var(--fl-raised);
  }
  .dv-place-main > img {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: cover;
    transition: transform var(--fl-motion-slow) var(--fl-ease);
  }
  .dv-place-main:hover > img {
    transform: scale(1.04);
  }
  .dv-shade {
    position: absolute;
    inset: 0;
    background: linear-gradient(180deg, transparent 30%, rgb(0 0 0 / 0.74));
    pointer-events: none;
  }
  .dv-place-copy {
    position: absolute;
    right: 16px;
    bottom: 14px;
    left: 16px;
  }
  .dv-place-copy strong,
  .dv-place-copy small {
    display: block;
  }
  .dv-place-copy strong {
    font-size: 15px;
  }
  .dv-place-copy small {
    margin-top: var(--fl-space-1);
    color: var(--fl-viewer-text);
  }
  /* FL-354: landmarks under a region: a quiet row title, and each card names its kind beside its badge. */
  .dv-landmarks-title {
    margin: var(--fl-space-5) 0 var(--fl-space-3);
    color: var(--fl-muted);
    font-size: 12px;
    font-weight: 600;
    letter-spacing: 0.04em;
    text-transform: uppercase;
  }
  .dv-landmark-kind {
    position: absolute;
    top: 10px;
    left: 10px;
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
    padding: var(--fl-space-1) var(--fl-space-3) var(--fl-space-1) var(--fl-space-1);
    border-radius: var(--fl-radius-pill);
    background: rgb(10 14 12 / 62%);
    backdrop-filter: blur(12px);
    font-size: 11px;
    font-weight: 600;
  }
  .dv-place-map {
    position: absolute;
    top: 8px;
    right: 8px;
    display: grid;
    place-items: center;
    width: 34px;
    height: 34px;
    border-radius: var(--fl-radius-control);
    background: rgb(0 0 0 / 0.55);
    color: var(--fl-viewer-text);
    opacity: 0;
    transition: opacity var(--fl-motion) var(--fl-ease);
  }
  .dv-place:hover .dv-place-map,
  .dv-place:focus-within .dv-place-map {
    opacity: 1;
  }
  @media (hover: none) {
    .dv-place-map {
      opacity: 1;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .dv-place-main:hover > img {
      transform: none;
    }
  }
  @media (max-width: 1000px) {
    .dv-state {
      grid-template-columns: 1fr;
    }
    .dv-state-map {
      height: 150px;
    }
  }
  @media (max-width: 700px) {
    .discovery {
      padding-bottom: var(--fl-space-8);
    }
    .discovery h1 {
      font-size: var(--fl-font-title);
    }
    /* Places.jsx phone: the search field gives way to Group by country and Collapse all, so the
       three stay on one row (the field shrinks to its magnifier); the Map button wraps under them. */
    .dv-header-actions {
      width: 100%;
    }
    .dv-search {
      flex: 1 1 0;
      min-width: 44px;
      min-height: var(--fl-control-height);
    }
    .dv-search input {
      width: 100%;
      min-width: 0;
    }
    .dv-header-actions > :global(*) {
      flex-shrink: 0;
    }
    .dv-header-actions > .dv-search {
      flex-shrink: 1;
    }
  }
  /* FL-707 P1: one top padding above every library-side page heading (28px, 16px on phones);
     the page area already adds 8px. */
  .discovery {
    padding-top: calc(var(--fl-page-top) - var(--fl-space-2));
  }
</style>
