<script lang="ts">
  import EmptyRow from '$lib/components/frameleaf/EmptyRow.svelte';
  import Skeleton from '$lib/components/frameleaf/Skeleton.svelte';
  import { timeToLoadTheMap } from '$lib/constants';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { delay } from '$lib/utils/asset-utils';
  import { handleError } from '$lib/utils/handle-error';
  import { getAlbumMapMarkers, type AlbumResponseDto, type MapMarkerResponseDto } from '@frameleaf/sdk';
  import { spacePlaces, type SpacePlace } from '$lib/frameleaf/shared-space';
  import { getAssetMediaUrl } from '$lib/utils';
  import { Icon } from '@frameleaf/ui';
  import { mdiMapMarkerOutline } from '@mdi/js';
  import { onDestroy, onMount } from 'svelte';
  import { t } from 'svelte-i18n';

  /**
   * Where this shared space's photos were taken (FL-55).
   *
   * This is the existing album map endpoint, unchanged: a space is an album, so
   * `GET /albums/{id}/map-marker` already answers exactly this question, and it
   * already answers it safely. The server applies the caller's hidden-content
   * options and the album access check, so the pins can only ever come from
   * items inside this space, and a shared link that is not allowed to see EXIF
   * gets nothing at all.
   *
   * Nothing on this panel is a second copy of the map: the production MapLibre
   * component and the configured tile source are the ones every other map in
   * the app uses, loaded on demand so a member who never opens Places does not
   * pay for it.
   */
  interface Props {
    space: AlbumResponseDto;
    /** Open an item from a pin. The space page owns navigation. */
    onSelect?: (assetIds: string[]) => void;
    /** 2.0: each place as a picture above the map; choosing one shows its photos. */
    onPlace?: (place: SpacePlace) => void;
  }

  let { space, onSelect, onPlace }: Props = $props();

  let markers = $state<MapMarkerResponseDto[]>([]);
  const places = $derived(onPlace ? spacePlaces(markers) : []);
  let loading = $state(true);
  let cancelable: AbortController | undefined;

  onMount(async () => {
    cancelable = new AbortController();
    try {
      markers = await getAlbumMapMarkers({ ...authManager.params, id: space.id }, { signal: cancelable.signal });
    } catch (error) {
      if (!cancelable.signal.aborted) {
        handleError(error, $t('errors.something_went_wrong'));
      }
    } finally {
      loading = false;
    }
  });

  onDestroy(() => cancelable?.abort());
</script>

<section class="space-map" aria-labelledby="frameleaf-space-map">
  <h2 id="frameleaf-space-map">{$t('frameleaf_spaces_places')}</h2>
  <p class="hint">{$t('frameleaf_spaces_places_hint')}</p>

  {#if loading}
    <div class="canvas" aria-busy="true"><Skeleton variant="block" height="100%" /></div>
  {:else if markers.length === 0}
    <EmptyRow title={$t('frameleaf_spaces_places_empty')} />
  {:else}
    {#if places.length > 0}
      <ul class="places">
        {#each places as place (place.assetIds[0])}
          <li>
            <button type="button" onclick={() => onPlace?.(place)}>
              <img src={getAssetMediaUrl({ id: place.assetIds[0] })} alt="" loading="lazy" draggable="false" />
              <strong><Icon icon={mdiMapMarkerOutline} size="16" aria-hidden />{place.name}</strong>
              <small>{$t('frameleaf_albums_items', { values: { count: place.assetIds.length } })}</small>
            </button>
          </li>
        {/each}
      </ul>
    {/if}
    <div class="canvas">
      {#await import('$lib/components/shared-components/map/Map.svelte')}
        {#await delay(timeToLoadTheMap) then}
          <Skeleton variant="block" height="100%" />
        {/await}
      {:then { default: Map }}
        <Map
          clickable={false}
          mapMarkers={markers}
          onSelect={(assetIds: string[]) => onSelect?.(assetIds)}
          rounded
          autoFitBounds
        />
      {/await}
    </div>
  {/if}
</section>

<style>
  .space-map {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    color: var(--fl-text);
  }
  h2 {
    margin: 0;
    font-size: 1rem;
    font-weight: 700;
  }
  .hint {
    margin: 0;
    color: var(--fl-muted);
    font-size: 0.8125rem;
  }
  .canvas {
    height: min(60vh, 32rem);
    min-height: 18rem;
    width: 100%;
    overflow: hidden;
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius);
  }
</style>
