<script lang="ts">
  import type { AssetResponseDto } from '@frameleaf/sdk';
  import VideoNativeViewer from '$lib/components/asset-viewer/VideoNativeViewer.svelte';
  import VideoPanoramaViewer from '$lib/components/asset-viewer/VideoPanoramaViewer.svelte';
  import { isPanoramaVideoProjection } from '$lib/frameleaf/viewer-media';

  type Props = {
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
    onToggleFullscreen?: () => void;
    onPlayOriginalVideo?: (original: boolean) => void;
  };

  const {
    asset,
    assetId,
    projectionType,
    extendedControls = false,
    zoomable = false,
    ...playerProps
  }: Props = $props();

  const effectiveAssetId = $derived(assetId ?? asset.id);
  const isPanorama = $derived(isPanoramaVideoProjection(projectionType));
</script>

{#if isPanorama}
  <VideoPanoramaViewer {asset} {projectionType} />
{:else}
  <VideoNativeViewer {asset} assetId={effectiveAssetId} {extendedControls} {zoomable} {...playerProps} />
{/if}
