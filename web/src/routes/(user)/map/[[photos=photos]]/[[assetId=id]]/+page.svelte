<script lang="ts">
  import { goto } from '$app/navigation';
  import MapScreen from '$lib/components/frameleaf/MapScreen.svelte';
  import PlacesRestoringNotice from '$lib/components/frameleaf/PlacesRestoringNotice.svelte';
  import SurfaceTheme from '$lib/components/frameleaf/Theme.svelte';
  import PageShell from '$lib/components/layouts/UserPageLayout.svelte';
  import Portal from '$lib/elements/Portal.svelte';
  import { formatMapArea, type MapArea } from '$lib/frameleaf/map-settings';
  import { filmstripPlaceholder } from '$lib/frameleaf/viewer-filmstrip';
  import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { Route } from '$lib/route';
  import { handlePromiseError } from '$lib/utils';
  import { navigate } from '$lib/utils/navigation';
  import { getAssetInfo, type AssetResponseDto } from '@frameleaf/sdk';
  import { Icon, Theme as UiTheme, themeManager } from '@frameleaf/ui';
  import { mdiMapMarkerOffOutline } from '@mdi/js';
  import { onDestroy } from 'svelte';
  import { t } from 'svelte-i18n';
  import type { PageData as MapPageData } from './$types';

  const { data }: { data: MapPageData } = $props();

  onDestroy(() => {
    assetViewerManager.showAssetViewer(false);
  });

  let visibleIds = $state<string[]>([]);
  let adjacentItems = $state<{ nextAsset?: AssetResponseDto; previousAsset?: AssetResponseDto }>({});
  let fetchMoreVisibleIds: (() => Promise<string[]>) | undefined;
  let isFetchingMoreIds = false;

  const surfaceTheme = $derived(themeManager.value === UiTheme.Dark ? 'dark' : 'light');

  const filmstripItems = $derived(
    authManager.authenticated && visibleIds.length > 1
      ? visibleIds.map((assetId) => filmstripPlaceholder({ id: assetId, ownerId: authManager.user.id }))
      : [],
  );

  function handleOpenAsset(assetId: string, currentViewIds: string[] = [], fetchMore?: () => Promise<string[]>): void {
    visibleIds = currentViewIds.includes(assetId) ? currentViewIds : [];
    fetchMoreVisibleIds = visibleIds.length > 0 ? fetchMore : undefined;
    isFetchingMoreIds = false;
    handlePromiseError(assetViewerManager.setAssetId(assetId));
  }

  function loadAdditionalVisibleIds(): void {
    const loader = fetchMoreVisibleIds;
    if (!loader || isFetchingMoreIds) {
      return;
    }

    isFetchingMoreIds = true;
    loader()
      .then((extraIds) => {
        if (fetchMoreVisibleIds !== loader) {
          return;
        }
        isFetchingMoreIds = false;
        if (extraIds.length === 0) {
          fetchMoreVisibleIds = undefined;
          return;
        }
        visibleIds = [...visibleIds, ...extraIds];
      })
      .catch(() => {
        if (fetchMoreVisibleIds === loader) {
          isFetchingMoreIds = false;
        }
      });
  }

  function fetchOptionalAsset(assetId: string | undefined): Promise<AssetResponseDto | undefined> {
    if (!assetId) {
      return Promise.resolve(undefined);
    }
    return getAssetInfo({ ...authManager.params, id: assetId }).catch(() => undefined);
  }

  $effect(() => {
    const activeAsset = assetViewerManager.isViewing ? assetViewerManager.asset : undefined;
    const activeIndex = activeAsset ? visibleIds.indexOf(activeAsset.id) : -1;
    adjacentItems = {};

    if (activeIndex === -1) {
      return;
    }

    if (activeIndex === visibleIds.length - 1) {
      loadAdditionalVisibleIds();
    }

    let aborted = false;
    void Promise.all([
      fetchOptionalAsset(visibleIds[activeIndex + 1]),
      fetchOptionalAsset(visibleIds[activeIndex - 1]),
    ]).then(([nextAsset, previousAsset]) => {
      if (!aborted) {
        adjacentItems = { nextAsset, previousAsset };
      }
    });

    return () => {
      aborted = true;
    };
  });

  function handleSearchArea(area: MapArea): void {
    handlePromiseError(goto(Route.photos({ area: formatMapArea(area) })));
  }

  async function handleViewerNavigate(target: { id: string }): Promise<void> {
    await assetViewerManager.setAssetId(target.id);
  }

  function handleViewerClose(): void {
    assetViewerManager.showAssetViewer(false);
    handlePromiseError(navigate({ targetRoute: 'current', assetId: null }));
  }

  function handleViewerAssetUpdate(updated: AssetResponseDto): void {
    assetViewerManager.setAsset(updated);
  }
</script>

{#if featureFlagsManager.value.map}
  <PageShell fill>
    <div class="flex min-h-0 flex-1 flex-col">
      <PlacesRestoringNotice layout="map" />
      <div class="min-h-0 flex-1 [&>.frameleaf]:size-full">
        <SurfaceTheme theme={surfaceTheme}>
          <MapScreen
            title={data.meta.title}
            albumId={data.album?.id}
            onOpenAsset={handleOpenAsset}
            onSearchArea={handleSearchArea}
          />
        </SurfaceTheme>
      </div>
    </div>
  </PageShell>

  <Portal target="body">
    {#if assetViewerManager.isViewing}
      {#await import('$lib/components/asset-viewer/AssetViewer.svelte') then module}
        <module.default
          cursor={{ current: assetViewerManager.asset!, ...adjacentItems }}
          showNavigation={visibleIds.length > 1}
          filmstripAssets={filmstripItems}
          onNavigateToAsset={handleViewerNavigate}
          onClose={handleViewerClose}
          onAssetUpdate={handleViewerAssetUpdate}
          isShared={false}
        />
      {/await}
    {/if}
  </Portal>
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
