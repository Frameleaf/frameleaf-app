<script lang="ts">
  import { afterNavigate } from '$app/navigation';
  import { page } from '$app/state';
  import AppCard from '$lib/components/frameleaf/AppCard.svelte';
  import UploadCover from '$lib/components/frameleaf/DragDropUploadOverlay.svelte';
  import GetCloudHost from '$lib/components/frameleaf/cloud/GetCloudHost.svelte';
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
  interface Props {
    children?: Snippet;
  }

  let { children }: Props = $props();
  createDropUploadContext();
  // FL-1796: the top bar and the library rail are drawn here, once, for whichever page asks for them.
  const shell = provideUserShell();

  const sayMissingItem = () => {
    if (missingItemNotice.due) {
      missingItemNotice.due = false;
      toastManager.warning($t('frameleaf_viewer_item_unavailable'));
    }
  };
  // A link opened in a new tab: the library rewrites its address as it starts, so `afterNavigate` may not run.
  onMount(sayMissingItem);

  // First-run setup hands off into the app: the administrator who arrives that way is offered the
  // library's one-time "Next steps" card (LibraryNextSteps), wherever setup sent them first.
  afterNavigate(({ from }) => {
    sayMissingItem();
    if (arrivedFromSetup(from) && authManager.authenticated && authManager.user.isAdmin) {
      offerNextSteps(authManager.user.id);
    }
    // The rail used to be rebuilt with each page, which closed the phone menu; it still closes.
    if (sidebarStore.isOpen && !mediaQueryManager.isFullSidebar) {
      sidebarStore.reset();
    }
  });

  // $page.data.asset is loaded by route specific +page.ts loaders if that
  // route contains the assetId path.
  //
  // Without one, the viewer closes only when the navigation leaves the page or the asset its route
  // loaded. A page that opens the viewer itself on the same route (Command Center utilities and Trash
  // step through `?assetId=`) keeps it open: closing it on every step remounted the viewer, and a key
  // pressed in between reached the page behind it instead (the duplicate review took an ArrowRight
  // meant for the viewer as "next group").
  let previous: { routeId: string | null; hadAsset: boolean } | undefined;
  $effect.pre(() => {
    const routeId = page.route.id;
    const routeAsset = page.data.asset;
    if (routeAsset) {
      assetViewerManager.setAsset(routeAsset);
    } else if (!previous || previous.routeId !== routeId || previous.hadAsset) {
      assetViewerManager.showAssetViewer(false);
    }
    previous = { routeId, hadAsset: !!routeAsset };
    const asset = page.url.searchParams.get('at');
    assetViewerManager.gridScrollTarget = { at: asset };
  });
  const isPublicShare = $derived(
    page.route.id?.startsWith('/(user)/share/') || page.route.id?.startsWith('/(user)/s/'),
  );
</script>

<div
  class:viewer-hidden={assetViewerManager.isViewing}
  inert={assetViewerManager.isViewing}
  aria-hidden={assetViewerManager.isViewing || undefined}
>
  <!-- FL-851: a waiting request from your legacy contact is said on every page until it is decided (never on public shared links). -->
  {#if authManager.authenticated && !isPublicShare}
    {#await import('$lib/components/frameleaf/LegacyClaimBanner.svelte') then { default: LegacyClaimBanner }}
      <LegacyClaimBanner />
    {/await}
  {/if}
  <UserShell page={shell.current}>
    {@render children?.()}
  </UserShell>
</div>
<UploadCover />
<!-- The phone "Get the app" sheet: it opens only on the Photos library (rules in app-card.ts). -->
<AppCard />
<!-- FL-544: the Get Frameleaf Cloud sheet, opened from any cloud gate. -->
<GetCloudHost />

<style>
  :root {
    overscroll-behavior: none;
  }
  /*
   * Keep the underlying page's layout and scroll offsets intact while the viewer is open:
   * `display: none` resets `scrollTop` to 0 on every inner scroll container and tears down
   * virtualized grid geometry, breaking both scroll position and the return view transition.
   */
  .viewer-hidden {
    visibility: hidden;
    pointer-events: none;
  }
</style>
