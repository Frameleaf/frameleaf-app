<script lang="ts">
  import { assetViewerFadeDuration } from '$lib/constants';
  import { motionFade } from '$lib/frameleaf/motion';
  import type { TimelineAsset } from '$lib/managers/timeline-manager/types';
  import { autoPlayVideo } from '$lib/stores/preferences.store';
  import { getAssetMediaUrl, getAssetPlaybackUrl } from '$lib/utils';
  import { AssetMediaSize } from '@frameleaf/sdk';
  import 'media-chrome/media-controller';
  import { onMount } from 'svelte';
  import { on } from 'svelte/events';

  interface Props {
    asset: TimelineAsset;
    videoPlayer: HTMLVideoElement | undefined;
    /** Optional starting offset in milliseconds, applied once when metadata is ready. */
    startAtMs?: number | null;
  }

  let { asset, videoPlayer = $bindable(), startAtMs = null }: Props = $props();

  const videoSrc = $derived(getAssetPlaybackUrl({ id: asset.id }));
  const posterSrc = $derived(getAssetMediaUrl({ id: asset.id, size: AssetMediaSize.Preview }));

  let mounted = $state(false);
  let initialSeekDone = false;

  onMount(() => {
    mounted = true;
  });

  $effect(() => {
    const element = videoPlayer;
    const offsetMs = startAtMs;
    if (!element || offsetMs === null || offsetMs <= 0 || initialSeekDone) {
      return;
    }

    const applyInitialSeek = () => {
      if (initialSeekDone) {
        return;
      }
      initialSeekDone = true;
      element.currentTime = offsetMs / 1000;
    };

    if (element.readyState >= HTMLMediaElement.HAVE_METADATA) {
      applyInitialSeek();
      return;
    }

    return on(element, 'loadedmetadata', applyInitialSeek, { once: true });
  });
</script>

{#if mounted}
  <div class="size-full" transition:motionFade={{ duration: assetViewerFadeDuration }}>
    <media-controller id="memory-video" nohotkeys class="size-full object-contain transition-all">
      <video
        bind:this={videoPlayer}
        slot="media"
        autoplay={$autoPlayVideo}
        muted
        playsinline
        disablepictureinpicture
        class="size-full"
        src={videoSrc}
        poster={posterSrc}
        draggable="false"
      ></video>
    </media-controller>
  </div>
{/if}
