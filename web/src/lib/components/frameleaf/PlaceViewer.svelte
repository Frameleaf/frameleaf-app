<script lang="ts">
  import Portal from '$lib/elements/Portal.svelte';
  import { filmstripPlaceholder } from '$lib/frameleaf/viewer-filmstrip';
  import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { handlePromiseError } from '$lib/utils';
  import { getAssetInfo, type AssetResponseDto } from '@frameleaf/sdk';
  import { onDestroy } from 'svelte';

  /**
   * The viewer over the Map, and in 2.0 over Places: it steps through the items it was opened from, given by id, and
   * reads on with `fetchMore` when it reaches the last of them (FL-1216).
   */
  let { onClosed }: { onClosed?: () => void } = $props();

  onDestroy(() => {
    assetViewerManager.showAssetViewer(false);
  });

  let visibleIds = $state<string[]>([]);
  let adjacentItems = $state<{ nextAsset?: AssetResponseDto; previousAsset?: AssetResponseDto }>({});
  let fetchMoreVisibleIds: (() => Promise<string[]>) | undefined;
  let isFetchingMoreIds = false;

  const filmstripItems = $derived(
    authManager.authenticated && visibleIds.length > 1
      ? visibleIds.map((assetId) => filmstripPlaceholder({ id: assetId, ownerId: authManager.user.id }))
      : [],
  );

  export function open(assetId: string, currentViewIds: string[] = [], fetchMore?: () => Promise<string[]>): void {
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

  async function handleViewerNavigate(target: { id: string }): Promise<void> {
    await assetViewerManager.setAssetId(target.id);
  }

  function handleViewerClose(): void {
    assetViewerManager.showAssetViewer(false);
    onClosed?.();
  }

  function handleViewerAssetUpdate(updated: AssetResponseDto): void {
    assetViewerManager.setAsset(updated);
  }
</script>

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
