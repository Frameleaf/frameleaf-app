<script lang="ts">
  import { AssetMediaSize, viewAsset, type AssetResponseDto } from '@frameleaf/sdk';
  import { LoadingSpinner } from '@frameleaf/ui';
  import { t } from 'svelte-i18n';
  import { motionFade } from '$lib/frameleaf/motion';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { getAssetUrl } from '$lib/utils';

  interface Props {
    asset: AssetResponseDto;
  }

  const { asset }: Props = $props();

  const currentAssetId = $derived(asset.id);
  const originalSource = $derived(getAssetUrl({ asset, forceOriginal: true }));
  const adapterModule = import('./PhotoSphereViewerAdapter.svelte');

  let previewUrlPromise = $state<Promise<string>>();

  $effect(() => {
    const abortController = new AbortController();
    let activeBlobUrl: string | undefined;

    previewUrlPromise = viewAsset(
      { ...authManager.params, id: currentAssetId, size: AssetMediaSize.Preview },
      { signal: abortController.signal },
    ).then((blob) => {
      abortController.signal.throwIfAborted();
      activeBlobUrl = URL.createObjectURL(blob);
      return activeBlobUrl;
    });

    return () => {
      abortController.abort();
      if (activeBlobUrl) {
        URL.revokeObjectURL(activeBlobUrl);
      }
    };
  });
</script>

{#if previewUrlPromise}
  {#key previewUrlPromise}
    <div
      transition:motionFade={{ duration: 150 }}
      class="flex h-full place-content-center place-items-center select-none"
    >
      {#await Promise.all([previewUrlPromise, adapterModule])}
        <LoadingSpinner />
      {:then [previewUrl, { default: PhotoSphereViewer }]}
        <PhotoSphereViewer panorama={previewUrl} originalPanorama={originalSource} />
      {:catch}
        {$t('errors.failed_to_load_asset')}
      {/await}
    </div>
  {/key}
{/if}
