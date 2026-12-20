<script lang="ts">
  import { page } from '$app/state';
  import type { Action } from '$lib/components/asset-viewer/actions/action';
  import LargeFilesReview from '$lib/components/frameleaf/LargeFilesReview.svelte';
  import { AssetAction } from '$lib/constants';
  import Portal from '$lib/elements/Portal.svelte';
  import type { UtilityData } from '$lib/frameleaf/utilities-load';
  import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { handlePromiseError } from '$lib/utils';
  import { getNextAsset, getPreviousAsset, navigateToAsset } from '$lib/utils/asset-utils';
  import { handleError } from '$lib/utils/handle-error';
  import { navigate } from '$lib/utils/navigation';
  import { toTimelineAsset } from '$lib/utils/timeline-util';
  import { getAssetInfo, type AssetResponseDto } from '@frameleaf/sdk';
  import { t } from 'svelte-i18n';
  import { SvelteSet } from 'svelte/reactivity';

  type LargeFilesPageData = Extract<UtilityData, { tool: 'large-files' }>;

  interface Props {
    data: LargeFilesPageData;
  }

  const { data }: Props = $props();

  const items = $derived(data.assets);
  const trashedIds = new SvelteSet<string>();
  const removedIds = new SvelteSet<string>();

  const remainingAssets = $derived(items.filter((item) => !trashedIds.has(item.id) && !removedIds.has(item.id)));
  const filmstripItems = $derived(remainingAssets.map((item) => toTimelineAsset(item)));

  const viewerCursor = $derived({
    current: assetViewerManager.asset!,
    nextAsset: getNextAsset(remainingAssets, assetViewerManager.asset),
    previousAsset: getPreviousAsset(remainingAssets, assetViewerManager.asset),
  });

  let openSequence = 0;

  const openAssetInViewer = async (target: AssetResponseDto) => {
    const seq = ++openSequence;
    const isSessionValid = authManager.captureSession();
    const isStillActive = () => seq === openSequence && isSessionValid();

    try {
      const detailed = await getAssetInfo({ ...authManager.params, id: target.id });
      if (!isStillActive()) {
        return false;
      }

      await navigate({ targetRoute: 'current', assetId: target.id });
      if (!isStillActive() || page.url.searchParams.get('assetId') !== target.id) {
        return false;
      }

      assetViewerManager.setAsset(detailed);
      return true;
    } catch (error) {
      if (isStillActive()) {
        handleError(error, $t('errors.failed_to_load_asset'));
      }
      return false;
    }
  };

  const pickRandomAsset = async () => {
    if (remainingAssets.length === 0) {
      return undefined;
    }
    const chosen = remainingAssets[Math.floor(Math.random() * remainingAssets.length)];
    return (await openAssetInViewer(chosen)) ? chosen : undefined;
  };

  const handleBeforeViewerAction = async (action: Action) => {
    if (action.type !== AssetAction.TRASH && action.type !== AssetAction.DELETE) {
      return;
    }
    const movedNext = await navigateToAsset(viewerCursor.nextAsset);
    if (movedNext) {
      return;
    }
    const movedPrev = await navigateToAsset(viewerCursor.previousAsset);
    if (!movedPrev) {
      assetViewerManager.showAssetViewer(false);
    }
  };

  const handleCloseViewer = () => {
    openSequence += 1;
    assetViewerManager.showAssetViewer(false);
    handlePromiseError(navigate({ targetRoute: 'current', assetId: null }));
  };

  const handleAssetUpdated = (updated: AssetResponseDto) => {
    assetViewerManager.setAsset(updated);
  };

  $effect(() => {
    return () => {
      openSequence += 1;
      assetViewerManager.showAssetViewer(false);
    };
  });

  $effect(() => {
    const queryAssetId = page.url.searchParams.get('assetId');
    if (!queryAssetId) {
      assetViewerManager.showAssetViewer(false);
      return;
    }
    let mounted = true;
    void getAssetInfo({ ...authManager.params, id: queryAssetId })
      .then((detailed) => {
        if (mounted) {
          assetViewerManager.setAsset(detailed);
        }
      })
      .catch(() => {
        if (mounted) {
          assetViewerManager.showAssetViewer(false);
        }
      });
    return () => {
      mounted = false;
    };
  });
</script>

<LargeFilesReview
  assets={items}
  trashed={trashedIds}
  removed={removedIds}
  onOpen={(asset) => void openAssetInViewer(asset)}
/>

{#if assetViewerManager.isViewing}
  {#await import('$lib/components/asset-viewer/AssetViewer.svelte') then { default: AssetViewer }}
    <Portal target="body">
      <AssetViewer
        cursor={viewerCursor}
        filmstripAssets={filmstripItems}
        showNavigation={remainingAssets.length > 1}
        onRandom={pickRandomAsset}
        preAction={handleBeforeViewerAction}
        onClose={handleCloseViewer}
        onAssetUpdate={handleAssetUpdated}
      />
    </Portal>
  {/await}
{/if}
