<script lang="ts">
  import BulkFormDialog from '$lib/components/frameleaf/BulkFormDialog.svelte';
  import LocationPinMap from '$lib/components/frameleaf/LocationPinMap.svelte';
  import type { BulkPayload } from '$lib/frameleaf/bulk-operations';
  import { cityRows, MAP_SEARCH_DEBOUNCE_MS, type MapSearchRow } from '$lib/frameleaf/map-search';
  import { parseCoordinate } from '$lib/frameleaf/viewer-location';
  import { geolocationManager } from '$lib/managers/geolocation.manager.svelte';
  import { searchPlaces } from '@frameleaf/sdk';
  import { onDestroy, tick } from 'svelte';
  import { t } from 'svelte-i18n';

  /**
   * Change location. FL-2126: a place is found by name or pointed at on the map, as for one photo; the
   * coordinates follow and can still be typed. The bulk update endpoint takes coordinates only and the
   * server looks the place name up from them, so no name is sent: one the coordinates disagree with
   * would be a lie about the photo.
   */
  let {
    count,
    initialLatitude,
    initialLongitude,
    open = $bindable(true),
    onSubmit,
  }: {
    count: number;
    initialLatitude?: number;
    initialLongitude?: number;
    open?: boolean;
    onSubmit: (payload: BulkPayload) => void;
  } = $props();

  let latitude = $state(Number.isFinite(initialLatitude) ? String(initialLatitude) : '');
  let longitude = $state(Number.isFinite(initialLongitude) ? String(initialLongitude) : '');

  const lat = $derived(parseCoordinate(latitude, 90));
  const lng = $derived(parseCoordinate(longitude, 180));
  const latInvalid = $derived(latitude.trim() !== '' && lat === null);
  const lngInvalid = $derived(longitude.trim() !== '' && lng === null);
  const valid = $derived(lat !== null && lng !== null);
  // an empty field is not a mistake, only not filled in yet
  const preview = $derived(
    latInvalid
      ? $t('frameleaf_bulk_location_latitude_range')
      : lngInvalid
        ? $t('frameleaf_bulk_location_longitude_range')
        : valid
          ? $t('frameleaf_bulk_location_geocoded', { values: { count } })
          : $t('frameleaf_bulk_location_hint'),
  );

  let pinMap = $state<ReturnType<typeof LocationPinMap>>();
  const place = (nextLat: number, nextLng: number) => {
    latitude = String(Number(nextLat.toFixed(5)));
    longitude = String(Number(nextLng.toFixed(5)));
    pinMap?.movePin(Number(longitude), Number(latitude));
  };

  let query = $state('');
  let places = $state.raw<MapSearchRow[]>([]);
  let status = $state<'idle' | 'searching' | 'none' | 'failed'>('idle');
  let timer: ReturnType<typeof setTimeout> | undefined;
  let request: AbortController | undefined;

  const cancelSearch = () => {
    clearTimeout(timer);
    request?.abort();
    request = undefined;
  };
  onDestroy(cancelSearch);

  const search = async (name: string) => {
    const controller = new AbortController();
    request = controller;
    try {
      const found = cityRows((await searchPlaces({ name }, { signal: controller.signal })) ?? []);
      if (request === controller) {
        places = found;
        status = found.length > 0 ? 'idle' : 'none';
      }
    } catch {
      if (request === controller) {
        status = 'failed';
      }
    }
  };

  const onSearchInput = () => {
    cancelSearch();
    places = [];
    const name = query.trim();
    status = name ? 'searching' : 'idle';
    if (name) {
      timer = setTimeout(() => void search(name), MAP_SEARCH_DEBOUNCE_MS);
    }
  };

  const choose = async (row: MapSearchRow) => {
    cancelSearch();
    query = [row.name, row.where].filter(Boolean).join(', ');
    places = [];
    status = 'idle';
    place(row.latitude, row.longitude);
    // the pin centres the map first, which would stop the move towards the place
    await tick();
    pinMap?.centerOn(row.longitude, row.latitude, row.zoom);
  };

  /** Enter takes the first place found, rather than sending the form. */
  const onSearchKeydown = (event: KeyboardEvent) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      if (places.length > 0) {
        void choose(places[0]);
      }
    }
  };
</script>

<BulkFormDialog
  bind:open
  title={$t('frameleaf_bulk_change_location')}
  submitLabel={$t('frameleaf_bulk_apply_to', { values: { count } })}
  {valid}
  {preview}
  onSubmit={() => lat !== null && lng !== null && onSubmit({ latitude: lat, longitude: lng })}
>
  <label>
    {$t('frameleaf_utilities_find_place')}
    <input
      type="search"
      data-initial-focus
      autocomplete="off"
      bind:value={query}
      oninput={onSearchInput}
      onkeydown={onSearchKeydown}
    />
  </label>
  {#if places.length > 0}
    <ul class="places" aria-label={$t('frameleaf_utilities_places_found')}>
      {#each places as row (row.id)}
        <li>
          <button type="button" onclick={() => void choose(row)}>
            <strong>{row.name}</strong>
            {#if row.where}<small>{row.where}</small>{/if}
          </button>
        </li>
      {/each}
    </ul>
  {/if}
  <p class="status" role="status">
    {#if status === 'searching'}
      {$t('frameleaf_map_search_searching')}
    {:else if status === 'none'}
      {$t('frameleaf_map_search_none_title', { values: { query: query.trim() } })}
    {:else if status === 'failed'}
      {$t('frameleaf_map_search_failed')}
    {/if}
  </p>
  <LocationPinMap bind:this={pinMap} {lat} lon={lng} startPoint={geolocationManager.lastPoint} onPlace={place} />
  <div class="fl-grid">
    <label>
      {$t('latitude')}
      <input inputmode="decimal" placeholder="51.4254" bind:value={latitude} aria-invalid={latInvalid} />
    </label>
    <label>
      {$t('longitude')}
      <input inputmode="decimal" placeholder="-116.1773" bind:value={longitude} aria-invalid={lngInvalid} />
    </label>
  </div>
</BulkFormDialog>

<style>
  .places {
    display: grid;
    margin: 0;
    padding: var(--fl-space-1);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius);
    list-style: none;
  }
  .places button {
    display: grid;
    width: 100%;
    padding: var(--fl-space-2) var(--fl-space-3);
    border-radius: var(--fl-radius-sm);
    text-align: start;
  }
  .places button:hover,
  .places button:focus-visible {
    background: var(--fl-raised);
  }
  .places small {
    color: var(--fl-muted);
  }
  .status {
    margin: 0;
    color: var(--fl-muted);
    font-size: 0.75rem;
  }
  .status:empty {
    display: none;
  }
</style>
