<script lang="ts">
  import BrokenAsset from '$lib/components/assets/BrokenAsset.svelte';
  import DelayedLoadingSpinner from '$lib/components/DelayedLoadingSpinner.svelte';
  import { assetViewerFadeDuration } from '$lib/constants';
  import { motionFade } from '$lib/frameleaf/motion';
  import type { TimelineAsset } from '$lib/managers/timeline-manager/types';
  import { getAssetMediaUrl } from '$lib/utils';
  import { getAltText } from '$lib/utils/thumbnail-util';
  import { AssetMediaSize } from '@frameleaf/sdk';
  import { on } from 'svelte/events';

  interface Props {
    asset: TimelineAsset;
    onImageLoad: () => void;
    /** Additional classes forwarded to the displayed image element for player motion effects. */
    motionClass?: string;
    /** Inline style forwarded to the displayed image element. */
    motionStyle?: string;
  }

  const { asset, onImageLoad, motionClass = '', motionStyle = '' }: Props = $props();

  const previewSrc = $derived(getAssetMediaUrl({ id: asset.id, size: AssetMediaSize.Preview }));

  let resolvedSrc = $state('');
  let loadState = $state<'loading' | 'ready' | 'error'>('loading');
  let preloadImg = $state<HTMLImageElement>();

  const markReady = (src: string) => {
    if (loadState !== 'loading') {
      return;
    }
    resolvedSrc = src;
    loadState = 'ready';
    onImageLoad();
  };

  const markFailed = () => {
    if (loadState !== 'loading') {
      return;
    }
    loadState = 'error';
    onImageLoad();
  };

  $effect(() => {
    const img = preloadImg;
    const src = previewSrc;
    if (!img) {
      return;
    }

    if (img.complete) {
      if (img.naturalWidth > 0) {
        markReady(src);
      } else {
        markFailed();
      }
      return;
    }

    const offLoad = on(img, 'load', () => markReady(src));
    const offError = on(img, 'error', markFailed);
    return () => {
      offLoad();
      offError();
    };
  });
</script>

{#if loadState === 'loading'}
  <!-- svelte-ignore a11y_missing_attribute -->
  <img bind:this={preloadImg} style="display:none" src={previewSrc} aria-hidden="true" />
  <DelayedLoadingSpinner />
{:else if loadState === 'error'}
  <BrokenAsset class="size-full" />
{:else}
  <div class="size-full" transition:motionFade={{ duration: assetViewerFadeDuration }}>
    <img
      class={['size-full object-contain transition-all', motionClass]}
      style={motionStyle}
      src={resolvedSrc}
      alt={$getAltText(asset)}
      draggable="false"
    />
  </div>
{/if}
