<script lang="ts">
  import { afterNavigate } from '$app/navigation';
  import { page } from '$app/state';
  import AppCard from '$lib/components/frameleaf/AppCard.svelte';
  import GetCloudHost from '$lib/components/frameleaf/cloud/GetCloudHost.svelte';
  import DragDropUploadOverlay from '$lib/components/frameleaf/DragDropUploadOverlay.svelte';
  import { look } from '$lib/frameleaf/look.svelte';
  import { provideUserShell } from '$lib/components/layouts/user-shell.svelte';
  import UserShell from '$lib/components/layouts/UserShell.svelte';
  import { arrivedFromSetup, offerNextSteps } from '$lib/components/timeline/next-steps.svelte';
  import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { createDropUploadContext } from '$lib/stores/drag-and-drop-files.store';
  import { mediaQueryManager } from '$lib/stores/media-query-manager.svelte';
  import { sidebarStore } from '$lib/stores/sidebar.svelte';
  import { missingItemNotice } from '$lib/utils/navigation';
  import { toastManager } from '@frameleaf/ui';
  import { onMount, type Snippet } from 'svelte';
  import { t } from 'svelte-i18n';

  const { children }: { children?: Snippet } = $props();

  createDropUploadContext();
  const userShell = provideUserShell();

  function flushMissingItemNotice(): void {
    if (!missingItemNotice.due) {
      return;
    }
    missingItemNotice.due = false;
    toastManager.warning($t('frameleaf_viewer_item_unavailable'));
  }

  onMount(() => {
    flushMissingItemNotice();
  });

  afterNavigate((navigation) => {
    flushMissingItemNotice();

    if (arrivedFromSetup(navigation.from) && authManager.authenticated && authManager.user.isAdmin) {
      offerNextSteps(authManager.user.id);
    }

    if (sidebarStore.isOpen && !mediaQueryManager.isFullSidebar) {
      sidebarStore.reset();
    }
  });

  let lastViewerRoute: { routeId: string | null; hadRouteAsset: boolean } | undefined;

  $effect.pre(() => {
    const activeRouteId = page.route.id;
    const loadedAsset = page.data.asset;

    if (loadedAsset) {
      assetViewerManager.setAsset(loadedAsset);
    } else if (!lastViewerRoute || lastViewerRoute.routeId !== activeRouteId || lastViewerRoute.hadRouteAsset) {
      assetViewerManager.showAssetViewer(false);
    }

    lastViewerRoute = { routeId: activeRouteId, hadRouteAsset: Boolean(loadedAsset) };
    assetViewerManager.gridScrollTarget = { at: page.url.searchParams.get('at') };
  });

  const isShareRoute = $derived.by(() => {
    const id = page.route.id;
    return Boolean(id && (id.startsWith('/(user)/share/') || id.startsWith('/(user)/s/')));
  });

  const viewerOpen = $derived(assetViewerManager.isViewing);
</script>

<div class:shell-obscured={viewerOpen} inert={viewerOpen} aria-hidden={viewerOpen || undefined}>
  {#if authManager.authenticated && !isShareRoute}
    {#await import('$lib/components/frameleaf/LegacyClaimBanner.svelte') then module}
      <module.default />
    {/await}
  {/if}
  <UserShell page={userShell.current}>
    {@render children?.()}
  </UserShell>
</div>
<DragDropUploadOverlay />
{#if look.noteDue && !isShareRoute && !viewerOpen}
  {#await import('$lib/components/frameleaf/look2/NewLookNote.svelte') then module}
    <module.default />
  {/await}
{/if}
<AppCard />
<GetCloudHost />

<style>
  :root {
    overscroll-behavior: none;
  }

  .shell-obscured {
    visibility: hidden;
    pointer-events: none;
  }
</style>
