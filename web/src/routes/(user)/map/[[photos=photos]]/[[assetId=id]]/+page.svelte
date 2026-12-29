<script lang="ts">
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import type { EarlyStops } from '$lib/components/frameleaf/look2/AtlasMap.svelte';
  import MapScreen from '$lib/components/frameleaf/MapScreen.svelte';
  import PlaceViewer from '$lib/components/frameleaf/PlaceViewer.svelte';
  import PlacesRestoringNotice from '$lib/components/frameleaf/PlacesRestoringNotice.svelte';
  import SurfaceTheme from '$lib/components/frameleaf/Theme.svelte';
  import PageShell from '$lib/components/layouts/UserPageLayout.svelte';
  import { look } from '$lib/frameleaf/look.svelte';
  import { onLibraryAccessChange } from '$lib/frameleaf/library-access';
  import { formatMapArea, type MapArea } from '$lib/frameleaf/map-settings';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { Route } from '$lib/route';
  import { handlePromiseError } from '$lib/utils';
  import { navigate } from '$lib/utils/navigation';
  import { getMemoryStops } from '@frameleaf/sdk';
  import { Icon, Theme as UiTheme, themeManager } from '@frameleaf/ui';
  import { mdiMapMarkerOffOutline } from '@mdi/js';
  import { onDestroy, onMount } from 'svelte';
  import { t } from 'svelte-i18n';
  import type { PageData as MapPageData } from './$types';

  const { data }: { data: MapPageData } = $props();

  let viewer = $state<ReturnType<typeof PlaceViewer>>();

  const surfaceTheme = $derived(themeManager.value === UiTheme.Dark ? 'dark' : 'light');

  function handleSearchArea(area: MapArea): void {
    handlePromiseError(goto(Route.photos({ area: formatMapArea(area) })));
  }

  /** 2.0 only, so the classic look never downloads it. */
  const atlasMap = $derived(look.isV2 ? import('$lib/components/frameleaf/look2/AtlasMap.svelte') : undefined);

  /** The trip in the address, asked for beside the map's code rather than after it. */
  const askEarly = (): EarlyStops | undefined => {
    const id = page.url.searchParams.get('trip');
    if (!id || data.album || !look.isV2 || !featureFlagsManager.value.map) {
      return;
    }
    const request = new AbortController();
    const stops = getMemoryStops({ id }, { signal: request.signal });
    // The map says so when it has the answer; without the map there is nothing to say.
    stops.catch(() => {});
    return { id, stops, request };
  };
  const early = askEarly();
  // Its photos may have been locked since; the map then asks again.
  onMount(() =>
    onLibraryAccessChange(() => early?.request.abort(), authManager.authenticated ? authManager.user.id : undefined),
  );
  onDestroy(() => early?.request.abort());
</script>

{#if featureFlagsManager.value.map}
  <PageShell fill>
    <div class="flex min-h-0 flex-1 flex-col">
      <PlacesRestoringNotice layout="map" />
      <div class="min-h-0 flex-1 [&>.frameleaf]:size-full">
        <SurfaceTheme theme={surfaceTheme}>
          {#if atlasMap}
            {#await atlasMap then { default: AtlasMap }}
              {#key data.album?.id}
                <AtlasMap
                  title={data.meta.title}
                  album={data.album}
                  {early}
                  onOpenAsset={(id, ids, more) => viewer?.open(id, ids, more)}
                  onSearchArea={handleSearchArea}
                />
              {/key}
            {/await}
          {:else}
            <MapScreen
              title={data.meta.title}
              albumId={data.album?.id}
              onOpenAsset={(id, ids, more) => viewer?.open(id, ids, more)}
              onSearchArea={handleSearchArea}
            />
          {/if}
        </SurfaceTheme>
      </div>
    </div>
  </PageShell>

  <PlaceViewer
    bind:this={viewer}
    onClosed={() => handlePromiseError(navigate({ targetRoute: 'current', assetId: null }))}
  />
{:else}
  <PageShell>
    <SurfaceTheme theme={surfaceTheme}>
      <div class="map-disabled-card" role="status">
        <Icon icon={mdiMapMarkerOffOutline} size="30" />
        <strong>{$t('frameleaf_map_disabled_title')}</strong>
        <p>{$t('frameleaf_map_disabled_help')}</p>
        <a class="map-disabled-link" href={Route.places()}>{$t('frameleaf_map_disabled_places')}</a>
      </div>
    </SurfaceTheme>
  </PageShell>
{/if}

<style>
  .map-disabled-card {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: var(--fl-space-2);
    width: min(360px, calc(100% - 32px));
    margin: 18vh auto 0;
    padding: var(--fl-space-6);
    border-radius: var(--fl-radius-card);
    background: var(--fl-panel);
    box-shadow: var(--fl-shadow-1);
    text-align: center;
    color: var(--fl-muted);
  }

  .map-disabled-card strong {
    color: var(--fl-text);
  }

  .map-disabled-card p {
    margin: 0;
    font-size: var(--fl-font-small);
    line-height: 1.5;
  }

  .map-disabled-link {
    color: var(--fl-accent);
    font-weight: 560;
  }
</style>
