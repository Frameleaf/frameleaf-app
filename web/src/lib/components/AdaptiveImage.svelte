<script module lang="ts">
  import { TUNABLES } from '$lib/utils/tunables';

  // Chromium HDR tile rasterization shows grid seams under zoom unless promoted to a GPU layer.
  // Oversize and counter-scale the layer within a WebGL-derived pixel budget to keep zoomed output crisp.
  const isChromiumEngine = 'chrome' in globalThis;

  function computeRasterPixelBudget(): number {
    const configured = TUNABLES.IMAGE_RASTER.MAX_PIXELS;
    if (configured > 0) {
      return configured;
    }
    if (configured < 0 || !isChromiumEngine) {
      return 0;
    }

    try {
      const probeCanvas = document.createElement('canvas');
      const webgl = probeCanvas.getContext('webgl');
      const maxDim = webgl?.getParameter(webgl.MAX_TEXTURE_SIZE) ?? 0;
      if (maxDim >= 16_384) {
        return 16_000_000;
      }
      if (maxDim >= 8192) {
        return 10_000_000;
      }
      return 4_000_000;
    } catch {
      return 4_000_000;
    }
  }

  const rasterPixelBudget = computeRasterPixelBudget();
</script>

<script lang="ts">
  import type { AssetResponseDto, SharedLinkResponseDto } from '@frameleaf/sdk';
  import { untrack, type Snippet } from 'svelte';
  import AlphaBackground from '$lib/components/AlphaBackground.svelte';
  import BrokenAsset from '$lib/components/assets/BrokenAsset.svelte';
  import DelayedLoadingSpinner from '$lib/components/DelayedLoadingSpinner.svelte';
  import ImageLayer from '$lib/components/ImageLayer.svelte';
  import Thumbhash from '$lib/components/Thumbhash.svelte';
  import { playbackCacheKey } from '$lib/frameleaf/playback-revision.svelte';
  import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
  import { languageManager } from '$lib/managers/language-manager.svelte';
  import { getAssetUrls, showsSdrForHdr } from '$lib/utils';
  import { AdaptiveImageLoader, type QualityList } from '$lib/utils/adaptive-image-loader.svelte';
  import { scaleToCover, scaleToFit, type Size } from '$lib/utils/container-utils';
  import { getAltText } from '$lib/utils/thumbnail-util';
  import { toTimelineAsset } from '$lib/utils/timeline-util';

  type AdaptiveImageProps = {
    asset: AssetResponseDto;
    sharedLink?: SharedLinkResponseDto;
    objectFit?: 'contain' | 'cover';
    dynamicRange?: 'auto' | 'sdr';
    container: Size;
    onUrlChange?: (url: string) => void;
    onImageReady?: () => void;
    onError?: () => void;
    /** Delays preview/original requests until the caller confirms the asset address is settled. */
    holdFullSize?: boolean;
    ref?: HTMLDivElement;
    imgRef?: HTMLImageElement;
    backdrop?: Snippet;
    overlays?: Snippet;
  };

  let {
    ref = $bindable(),
    // eslint-disable-next-line no-useless-assignment
    imgRef = $bindable(),
    asset,
    sharedLink,
    objectFit = 'contain',
    dynamicRange,
    container,
    onUrlChange,
    onImageReady,
    onError,
    holdFullSize = false,
    backdrop,
    overlays,
  }: AdaptiveImageProps = $props();

  // Tracks a loader whose thumbnail finished while full-size requests were deferred (intentionally non-reactive).
  let deferredLoader: AdaptiveImageLoader | undefined;

  const startHigherQuality = (loader: AdaptiveImageLoader) => {
    loader.trigger(assetViewerManager.zoom > 1 ? 'original' : 'preview');
  };

  const onThumbnailSettled = (loader: AdaptiveImageLoader) => {
    if (holdFullSize) {
      deferredLoader = loader;
      return;
    }
    startHigherQuality(loader);
  };

  const createQualityChain = (range: typeof dynamicRange): QualityList => {
    const urls = getAssetUrls(asset, sharedLink, range);
    return [
      {
        quality: 'thumbnail',
        url: urls.thumbnail,
        onAfterLoad: onThumbnailSettled,
        onAfterError: onThumbnailSettled,
      },
      {
        quality: 'preview',
        url: urls.preview,
        onAfterError: (loader) => loader.trigger('original'),
      },
      { quality: 'original', url: urls.original },
    ];
  };

  // Rebuilds the loader when the asset identity, playback revision, or share link changes.
  const identityKey = $derived(`${asset.id}:${playbackCacheKey(asset)}:${sharedLink?.id}`);
  const rangeSetting = $derived(dynamicRange);
  // Tracks dynamic-range and HDR rendition readiness so in-place swaps preserve zoom and current pixels.
  const renditionKey = $derived(`${dynamicRange}:${showsSdrForHdr(asset, dynamicRange)}`);

  let retainedFrame = $state<{ key: string; variant: string; url: string }>();

  const imageLoader = $derived.by(() => {
    const key = identityKey;
    const range = rangeSetting;
    const variant = renditionKey;

    return untrack(
      () =>
        new AdaptiveImageLoader(createQualityChain(range), {
          onImageReady,
          onError,
          onUrlChange: (url) => {
            const thumbUrl = getAssetUrls(asset, sharedLink, range).thumbnail;
            const keepRetained =
              Boolean(range) &&
              Boolean(retainedFrame) &&
              retainedFrame?.key === key &&
              retainedFrame?.variant !== variant &&
              url === thumbUrl;

            if (!keepRetained) {
              retainedFrame = { key, variant, url };
            }
            onUrlChange?.(url);
          },
        }),
    );
  });

  let lastIdentityKey: string | undefined;
  $effect.pre(() => {
    const activeLoader = imageLoader;
    const key = identityKey;
    if (key !== lastIdentityKey) {
      untrack(() => assetViewerManager.resetZoomState());
    }
    lastIdentityKey = key;
    return () => activeLoader.destroy();
  });

  const intrinsicSize = $derived.by<Size>(() => {
    const w = asset.width;
    const h = asset.height;
    return w && w > 0 && h && h > 0 ? { width: w, height: h } : { width: 1, height: 1 };
  });

  const frameLayout = $derived.by(() => {
    const fitSize = (objectFit === 'cover' ? scaleToCover : scaleToFit)(intrinsicSize, container);
    const offsetStart = `${(container.width - fitSize.width) / 2}px`;
    const offsetTop = `${(container.height - fitSize.height) / 2}px`;
    const displayW = `${fitSize.width}px`;
    const displayH = `${fitSize.height}px`;

    if (rasterPixelBudget === 0) {
      return {
        offsetStart,
        offsetTop,
        displayW,
        displayH,
        rasterW: displayW,
        rasterH: displayH,
        rasterScale: 1,
      };
    }

    const nativeMultiplier = intrinsicSize.width / fitSize.width;
    const budgetMultiplier = Math.sqrt(rasterPixelBudget / Math.max(fitSize.width * fitSize.height, 1));
    const factor = Math.max(1, Math.min(nativeMultiplier, budgetMultiplier));

    return {
      offsetStart,
      offsetTop,
      displayW,
      displayH,
      rasterW: `${fitSize.width * factor}px`,
      rasterH: `${fitSize.height * factor}px`,
      rasterScale: 1 / factor,
    };
  });

  const loaderStatus = $derived(imageLoader.status);
  const altLabel = $derived(loaderStatus.urls.preview ? $getAltText(toTimelineAsset(asset)) : '');

  const layerVisibility = $derived.by(() => {
    const { quality, started, hasError, urls } = loaderStatus;
    const previewReady = quality.preview === 'success';
    const originalReady = quality.original === 'success';
    return {
      backdropFill: !hasError && started,
      loadingSpinner: !asset.thumbhash && !started,
      errorFallback: hasError,
      placeholder: quality.thumbnail !== 'success' && !previewReady && !originalReady,
      thumbnail: quality.thumbnail !== 'error' && !previewReady && !originalReady,
      preview: quality.preview !== 'error' && !originalReady,
      original: quality.original !== 'error' && urls.original !== undefined,
    };
  });

  const showRetainedOverlay = $derived(
    Boolean(dynamicRange) &&
      retainedFrame?.key === identityKey &&
      retainedFrame?.variant !== renditionKey &&
      loaderStatus.quality.preview !== 'success' &&
      loaderStatus.quality.original !== 'success',
  );

  $effect(() => {
    assetViewerManager.imageLoaderStatus = loaderStatus;
  });

  $effect(() => {
    const activeLoader = imageLoader;
    if (holdFullSize || !deferredLoader) {
      return;
    }
    const waiting = deferredLoader;
    deferredLoader = undefined;
    if (waiting === activeLoader) {
      untrack(() => startHigherQuality(activeLoader));
    }
  });

  $effect(() => {
    if (holdFullSize) {
      return;
    }
    if (assetViewerManager.zoom > 1 && loaderStatus.quality.original !== 'success') {
      untrack(() => void imageLoader.trigger('original'));
    }
  });

  let thumbImg = $state<HTMLImageElement>();
  let previewImg = $state<HTMLImageElement>();
  let originalImg = $state<HTMLImageElement>();

  $effect(() => {
    const { original, preview, thumbnail } = loaderStatus.quality;
    imgRef =
      (original === 'success' ? originalImg : undefined) ??
      (preview === 'success' ? previewImg : undefined) ??
      (thumbnail === 'success' ? thumbImg : undefined);
  });
</script>

<div class="relative size-full overflow-hidden" bind:this={ref}>
  {@render backdrop?.()}

  <!-- Fitted hero frame targeted by viewer zoom transitions ($lib/frameleaf/viewer-zoom). -->
  <div
    class="pointer-events-none absolute overflow-hidden"
    data-viewer-hero
    style:inset-inline-start={frameLayout.offsetStart}
    style:top={frameLayout.offsetTop}
    style:width={frameLayout.displayW}
    style:height={frameLayout.displayH}
  >
    <div
      style:width={frameLayout.rasterW}
      style:height={frameLayout.rasterH}
      style:transform="scale({frameLayout.rasterScale})"
      style:transform-origin={languageManager.rtl ? 'right top' : 'left top'}
      style:will-change={rasterPixelBudget > 0 ? 'transform' : undefined}
      style:dynamic-range-limit={dynamicRange === 'sdr' ? 'standard' : 'no-limit'}
    >
      {#if layerVisibility.backdropFill}
        <AlphaBackground />
      {/if}

      {#if layerVisibility.placeholder}
        {#if asset.thumbhash}
          <Thumbhash base64ThumbHash={asset.thumbhash} class="absolute size-full" />
        {:else if layerVisibility.loadingSpinner}
          <DelayedLoadingSpinner />
        {/if}
      {/if}

      {#if layerVisibility.thumbnail}
        <ImageLayer
          adaptiveImageLoader={imageLoader}
          width={frameLayout.rasterW}
          height={frameLayout.rasterH}
          quality="thumbnail"
          src={loaderStatus.urls.thumbnail}
          alt=""
          role="presentation"
          bind:ref={thumbImg}
        />
      {/if}

      {#if layerVisibility.preview}
        <ImageLayer
          adaptiveImageLoader={imageLoader}
          alt={altLabel}
          width={frameLayout.rasterW}
          height={frameLayout.rasterH}
          quality="preview"
          src={loaderStatus.urls.preview}
          bind:ref={previewImg}
        />
      {/if}

      {#if layerVisibility.original}
        <ImageLayer
          adaptiveImageLoader={imageLoader}
          alt={altLabel}
          width={frameLayout.rasterW}
          height={frameLayout.rasterH}
          quality="original"
          src={loaderStatus.urls.original}
          bind:ref={originalImg}
        />
      {/if}

      {#if showRetainedOverlay && retainedFrame}
        <img src={retainedFrame.url} alt="" aria-hidden="true" class="pointer-events-none absolute inset-0 size-full" />
      {/if}
    </div>

    {#if layerVisibility.errorFallback}
      <BrokenAsset class="absolute inset-0 z-10 size-full text-xl" />
    {/if}

    {#if overlays}
      <div class="pointer-events-none absolute inset-0">
        {@render overlays()}
      </div>
    {/if}
  </div>
</div>
