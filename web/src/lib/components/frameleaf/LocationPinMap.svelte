<script lang="ts">
  /**
   * The pin map of "Edit location", for one item (ViewerLocationDialog) and for several
   * (BulkLocationDialog, FL-2126): a click places the pin, the arrow keys nudge it (Shift for larger
   * steps). The caller owns the point, so its fields and the pin stay one value.
   */
  import type Map from '$lib/components/shared-components/map/Map.svelte';
  import { timeToLoadTheMap } from '$lib/constants';
  import { delay } from '$lib/utils/asset-utils';
  import type { MapMarkerResponseDto } from '@frameleaf/sdk';
  import { LoadingSpinner } from '@frameleaf/ui';
  import { t } from 'svelte-i18n';

  interface Props {
    lat: number | null;
    lon: number | null;
    /** Where the map opens, and where the arrow keys start while there is no pin. */
    startPoint?: { lat: number; lng: number };
    /** The item's own place, shown where it is now. */
    marker?: MapMarkerResponseDto;
    onPlace: (lat: number, lon: number) => void;
  }

  const { lat, lon, startPoint, marker, onPlace }: Props = $props();
  const hintId = $props.id();
  let mapElement = $state<ReturnType<typeof Map>>();

  export const movePin = (longitude: number, latitude: number) => mapElement?.addClipMapMarker(longitude, latitude);
  export const centerOn = (longitude: number, latitude: number, zoom?: number) =>
    mapElement?.centerOn(longitude, latitude, zoom);

  // PinMap's arrow keys (MediaViewer.jsx:3525-3534): a small nudge, or a larger one with Shift.
  const nudge = (event: KeyboardEvent) => {
    const size = event.shiftKey ? 0.05 : 0.005;
    const baseLat = lat ?? startPoint?.lat ?? 0;
    const baseLon = lon ?? startPoint?.lng ?? 0;
    const moves: Record<string, [number, number]> = {
      ArrowUp: [size, 0],
      ArrowDown: [-size, 0],
      ArrowLeft: [0, -size],
      ArrowRight: [0, size],
    };
    const move = moves[event.key];
    if (!move) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    onPlace(Math.max(-90, Math.min(90, baseLat + move[0])), Math.max(-180, Math.min(180, baseLon + move[1])));
  };
</script>

<div class="mv-map-wrap">
  <!-- The pin map is an application widget: arrow keys move the pin (UtilityMapPicker.jsx:48-57). -->
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <div
    class="mv-map fl-continuous-corners"
    role="application"
    tabindex="0"
    aria-label={lat !== null && lon !== null
      ? $t('frameleaf_info_map_pin_at', { values: { latitude: lat.toFixed(4), longitude: lon.toFixed(4) } })
      : $t('frameleaf_info_map_no_pin')}
    aria-describedby={hintId}
    onkeydown={nudge}
  >
    {#await import('$lib/components/shared-components/map/Map.svelte')}
      {#await delay(timeToLoadTheMap) then}
        <div class="flex size-full items-center justify-center">
          <LoadingSpinner />
        </div>
      {/await}
    {:then { default: MapComponent }}
      <MapComponent
        bind:this={mapElement}
        mapMarkers={marker ? [marker] : []}
        zoom={marker ? 12.5 : 1}
        keepZoom={!marker}
        center={startPoint}
        simplified
        clickable
        onClickPoint={(point) => onPlace(point.lat, point.lng)}
        rounded
      />
    {/await}
  </div>
  <small id={hintId}>{$t('frameleaf_info_map_hint')}</small>
</div>

<style>
  .mv-map-wrap {
    display: grid;
    gap: var(--fl-space-2);
  }

  .mv-map {
    height: 300px;
    overflow: hidden;
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
  }

  .mv-map:focus-visible {
    outline: 2px solid var(--fl-accent);
    outline-offset: var(--fl-focus-offset);
  }

  .mv-map-wrap small {
    color: var(--fl-muted);
    font-size: var(--fl-font-micro);
  }

  @supports (corner-shape: squircle) {
    .mv-map {
      border-radius: calc(var(--fl-radius-card) * 1.8);
    }
  }
</style>
