<script lang="ts">
  import type { AssetResponseDto } from '@frameleaf/sdk';
  import VideoNativeViewer from '$lib/components/asset-viewer/VideoNativeViewer.svelte';
  import VideoPanoramaViewer from '$lib/components/asset-viewer/VideoPanoramaViewer.svelte';
  import { isPanoramaVideoProjection } from '$lib/frameleaf/viewer-media';

  interface Props {
    asset: AssetResponseDto;
    assetId?: string;
    projectionType: string | null | undefined;
    cacheKey: string | null;
    loopVideo: boolean;
    playOriginalVideo: boolean;
    extendedControls?: boolean;
    zoomable?: boolean;
    onClose?: () => void;
    onPreviousAsset?: () => void;
    onNextAsset?: () => void;
    onVideoEnded?: () => void;
    onVideoStarted?: () => void;
    onPlayEncoded?: () => void;
  }

  const {
    asset,
    assetId,
    projectionType,
    cacheKey,
    loopVideo,
    playOriginalVideo,
    extendedControls = false,
    zoomable = false,
    onClose,
    onPreviousAsset,
    onNextAsset,
    onVideoEnded,
    onVideoStarted,
    onPlayEncoded,
  }: Props = $props();

  const resolvedAssetId = $derived(assetId ?? asset.id);
  const usePanoramaPlayer = $derived(isPanoramaVideoProjection(projectionType));
</script>

{#if usePanoramaPlayer}
  <VideoPanoramaViewer {asset} {projectionType} />
{:else}
  <VideoNativeViewer
    {asset}
    assetId={resolvedAssetId}
    {cacheKey}
    {loopVideo}
    {playOriginalVideo}
    {extendedControls}
    {zoomable}
    {onClose}
    {onPreviousAsset}
    {onNextAsset}
    {onVideoEnded}
    {onVideoStarted}
    {onPlayEncoded}
  />
{/if}
