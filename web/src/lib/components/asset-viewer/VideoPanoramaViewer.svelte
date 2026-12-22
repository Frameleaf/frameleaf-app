<script lang="ts">
  import type { AssetResponseDto } from '@frameleaf/sdk';
  import { LoadingSpinner } from '@frameleaf/ui';
  import { t } from 'svelte-i18n';
  import { motionFade } from '$lib/frameleaf/motion';
  import { isStitchedVideoProjection } from '$lib/frameleaf/viewer-media';
  import { getAssetPlaybackUrl, getAssetUrl } from '$lib/utils';

  interface Props {
    asset: AssetResponseDto;
    projectionType?: string | null;
  }

  const { asset, projectionType = asset.exifInfo?.projectionType }: Props = $props();

  const playbackPanorama = $derived({ source: getAssetPlaybackUrl({ id: asset.id }) });

  // Stitched 360 projections (dual fisheye, equirectangular cubemap) must stay on the stitched playback stream.
  const originalPanorama = $derived.by(() => {
    if (isStitchedVideoProjection(projectionType)) {
      return undefined;
    }
    const source = getAssetUrl({ asset, forceOriginal: true });
    return source ? { source } : undefined;
  });

  const viewerBundle = Promise.all([
    import('./PhotoSphereViewerAdapter.svelte').then((mod) => mod.default),
    import('@photo-sphere-viewer/equirectangular-video-adapter').then((mod) => mod.EquirectangularVideoAdapter),
    import('@photo-sphere-viewer/video-plugin').then((mod) => mod.VideoPlugin),
    import('@photo-sphere-viewer/video-plugin/index.css'),
  ]);
</script>

<div transition:motionFade={{ duration: 150 }} class="flex h-full place-content-center place-items-center select-none">
  {#await viewerBundle}
    <LoadingSpinner />
  {:then [PhotoSphereViewer, videoAdapter, videoPlugin]}
    {#key asset.id}
      <PhotoSphereViewer
        panorama={playbackPanorama}
        {originalPanorama}
        adapter={videoAdapter}
        plugins={[videoPlugin]}
        navbar
      />
    {/key}
  {:catch}
    {$t('errors.failed_to_load_asset')}
  {/await}
</div>
