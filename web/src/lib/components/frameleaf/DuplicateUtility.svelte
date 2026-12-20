<script lang="ts">
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import DuplicateReview from '$lib/components/frameleaf/DuplicateReview.svelte';
  import Portal from '$lib/elements/Portal.svelte';
  import type { ReviewGroup } from '$lib/frameleaf/duplicate-review';
  import type { UtilityData } from '$lib/frameleaf/utilities-load';
  import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { Route } from '$lib/route';
  import { handlePromiseError } from '$lib/utils';
  import { getNextAsset, getPreviousAsset } from '$lib/utils/asset-utils';
  import { handleError } from '$lib/utils/handle-error';
  import { navigate } from '$lib/utils/navigation';
  import { toTimelineAsset } from '$lib/utils/timeline-util';
  import { getAssetInfo, QueueName, type AssetResponseDto } from '@frameleaf/sdk';
  import { t } from 'svelte-i18n';

  type DuplicatesPageData = Extract<UtilityData, { tool: 'duplicates' }>;

  interface Props {
    data: DuplicatesPageData;
  }

  const { data }: Props = $props();

  let activeGroupAssets = $state<AssetResponseDto[]>([]);

  const viewerCursor = $derived({
    current: assetViewerManager.asset!,
    nextAsset: getNextAsset(activeGroupAssets, assetViewerManager.asset),
    previousAsset: getPreviousAsset(activeGroupAssets, assetViewerManager.asset),
  });

  const stripAssets = $derived(activeGroupAssets.map((item) => toTimelineAsset(item)));

  const handleOpenAsset = async (asset: AssetResponseDto, group: ReviewGroup) => {
    activeGroupAssets = group.assets;
    try {
      const detailed = await getAssetInfo({ ...authManager.params, id: asset.id });
      assetViewerManager.setAsset(detailed);
      await navigate({ targetRoute: 'current', assetId: detailed.id });
    } catch (error) {
      handleError(error, $t('errors.failed_to_load_asset'));
    }
  };

  const handlePickRandom = async () => {
    if (activeGroupAssets.length === 0) {
      return undefined;
    }
    const picked = activeGroupAssets[Math.floor(Math.random() * activeGroupAssets.length)];
    const detailed = await getAssetInfo({ ...authManager.params, id: picked.id });
    assetViewerManager.setAsset(detailed);
    await navigate({ targetRoute: 'current', assetId: detailed.id });
    return { id: detailed.id };
  };

  const handleCloseViewer = () => {
    assetViewerManager.showAssetViewer(false);
    handlePromiseError(navigate({ targetRoute: 'current', assetId: null }));
  };

  const handleAssetUpdated = (updated: AssetResponseDto) => {
    assetViewerManager.setAsset(updated);
  };

  $effect(() => {
    return () => {
      assetViewerManager.showAssetViewer(false);
    };
  });

  $effect(() => {
    const requestedId = page.url.searchParams.get('assetId');
    if (!requestedId) {
      assetViewerManager.showAssetViewer(false);
      return;
    }
    let current = true;
    void getAssetInfo({ ...authManager.params, id: requestedId })
      .then((detailed) => {
        if (current) {
          assetViewerManager.setAsset(detailed);
        }
      })
      .catch(() => {
        if (current) {
          assetViewerManager.showAssetViewer(false);
        }
      });
    return () => {
      current = false;
    };
  });
</script>

<div class="fl-duplicates-page">
  <DuplicateReview
    groups={data.groups}
    figures={data.figures}
    history={data.history}
    trashEnabled={featureFlagsManager.value.trash}
    keyboardPaused={assetViewerManager.isViewing}
    onOpen={(asset, group) => void handleOpenAsset(asset, group)}
    onOpenTrash={() => void goto(Route.trash())}
    onRunDetection={authManager.user.isAdmin
      ? () => void goto(Route.viewQueue({ name: QueueName.DuplicateDetection }))
      : undefined}
  />
</div>

{#if assetViewerManager.isViewing}
  {#await import('$lib/components/asset-viewer/AssetViewer.svelte') then { default: AssetViewer }}
    <Portal target="body">
      <AssetViewer
        cursor={viewerCursor}
        filmstripAssets={stripAssets}
        showNavigation={activeGroupAssets.length > 1}
        onRandom={handlePickRandom}
        onClose={handleCloseViewer}
        onAssetUpdate={handleAssetUpdated}
      />
    </Portal>
  {/await}
{/if}

<style>
  .fl-duplicates-page {
    padding: var(--fl-space-1) 0 var(--fl-space-6);
  }
</style>
