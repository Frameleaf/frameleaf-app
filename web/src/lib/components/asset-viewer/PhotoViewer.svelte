<script lang="ts">
  import { MediaKind, type SharedLinkResponseDto } from '@frameleaf/sdk';
  import { toastManager } from '@frameleaf/ui';
  import { untrack } from 'svelte';
  import { t } from 'svelte-i18n';
  import { shortcuts, type ShortcutOptions } from '$lib/actions/shortcut';
  import { zoomImageAction } from '$lib/actions/zoom-image';
  import AdaptiveImage from '$lib/components/AdaptiveImage.svelte';
  import AssetViewerEvents from '$lib/components/AssetViewerEvents.svelte';
  import OcrBoundingBox from '$lib/components/asset-viewer/OcrBoundingBox.svelte';
  import Thumbhash from '$lib/components/Thumbhash.svelte';
  import { hasMediaKind } from '$lib/frameleaf/media-kinds';
  import { prefersReducedMotion } from '$lib/frameleaf/motion';
  import { mayHaveDevelopPlaybackRevision } from '$lib/frameleaf/playback-revision.svelte';
  import { effectiveTransition, SlideshowTransition } from '$lib/frameleaf/slideshow-transitions';
  import { isControlTarget } from '$lib/frameleaf/viewer-keys';
  import { imageViewingPreference } from '$lib/frameleaf/viewer-preferences';
  import { assetViewerManager, type Faces } from '$lib/managers/asset-viewer-manager.svelte';
  import { castManager } from '$lib/managers/cast-manager.svelte';
  import { canPlaySlideshow } from '$lib/services/asset.service';
  import { faceManager } from '$lib/stores/face.svelte';
  import { ocrManager } from '$lib/stores/ocr.svelte';
  import { SlideshowLook, SlideshowState, slideshowStore } from '$lib/stores/slideshow.store';
  import { handlePromiseError } from '$lib/utils';
  import { canCopyImageToClipboard, copyImageToClipboard } from '$lib/utils/asset-utils';
  import { getNaturalSize, scaleToFit, type Size } from '$lib/utils/container-utils';
  import { handleError } from '$lib/utils/handle-error';
  import { getOcrBoundingBoxes } from '$lib/utils/ocr-utils';
  import { getBoundingBox, type BoundingBox } from '$lib/utils/people-utils';
  import type { AssetCursor } from './AssetViewer.svelte';

  interface Props {
    cursor: AssetCursor;
    element?: HTMLDivElement;
    sharedLink?: SharedLinkResponseDto;
    onReady?: () => void;
    onError?: () => void;
    /** Preview address is still settling; keep thumbnail visible before requesting full size. */
    holdFullSize?: boolean;
  }

  const PANORAMA_MAX_FILL_ZOOM = 6;
  const KEYBOARD_ZOOM_STEP = 1.25;
  const MAX_KEYBOARD_ZOOM = 10;

  let { cursor, element = $bindable(), sharedLink, onReady, onError, holdFullSize = false }: Props = $props();

  const { slideshowState, slideshowLook, slideshowTransition } = slideshowStore;
  const asset = $derived(cursor.current);
  const inSlideshow = $derived($slideshowState !== SlideshowState.None);

  let imageLoaded = $state(false);
  let viewportWidth = $state(0);
  let viewportHeight = $state(0);
  let previewUrl = $state<string>();
  let zoomTargetNode = $state<HTMLDivElement>();

  const viewportBounds = $derived<Size>({ width: viewportWidth, height: viewportHeight });

  let trackedAssetId: string | undefined;
  $effect.pre(() => {
    const id = asset.id;
    if (id === trackedAssetId) {
      return;
    }
    trackedAssetId = id;
    untrack(() => {
      assetViewerManager.resetZoomState();
      imageLoaded = false;
      assetViewerManager.clearHighlightedFaces();
    });
  });

  $effect(() => () => {
    assetViewerManager.clearHighlightedFaces();
    assetViewerManager.hideHiddenPeople();
  });

  // FL-1284: open wide panoramas filling the viewport height outside slideshows so they can be panned naturally.
  const applyPanoramaFillZoom = () => {
    const img = assetViewerManager.imgRef;
    if (inSlideshow || !img || !hasMediaKind(asset, MediaKind.Panorama)) {
      return;
    }
    const fitted = scaleToFit(getNaturalSize(img), viewportBounds);
    if (fitted.width <= 0 || fitted.height <= 0) {
      return;
    }
    const fillZoom = Math.min(
      PANORAMA_MAX_FILL_ZOOM,
      Math.max(viewportBounds.width / fitted.width, viewportBounds.height / fitted.height),
    );
    if (fillZoom > 1.2) {
      assetViewerManager.animatedZoom(fillZoom);
    }
  };

  const fittedOverlaySize = $derived.by((): Size => {
    const img = assetViewerManager.imgRef;
    if (!img || !imageLoaded) {
      return { width: 0, height: 0 };
    }
    return scaleToFit(getNaturalSize(img), viewportBounds);
  });

  const developCropped = $derived(mayHaveDevelopPlaybackRevision(asset));

  const activeFaceBoxes = $derived(
    developCropped ? [] : getBoundingBox(assetViewerManager.highlightedFaces, fittedOverlaySize),
  );
  const hasFaceHighlight = $derived(activeFaceBoxes.length > 0);

  let retainedFaceBoxes = $state<BoundingBox[]>([]);
  $effect(() => {
    if (hasFaceHighlight) {
      retainedFaceBoxes = activeFaceBoxes;
    }
  });

  const ocrRegions = $derived(ocrManager.showOverlay ? getOcrBoundingBoxes(ocrManager.data, fittedOverlaySize) : []);

  const highlightedDocRegion = $derived(
    ocrManager.highlight?.assetId === asset.id
      ? getOcrBoundingBoxes([ocrManager.highlight], fittedOverlaySize)[0]
      : undefined,
  );

  const visibleFaceNames = $derived.by(() => {
    const entries = new Map<Faces, string>();
    for (const face of faceManager.data) {
      if (!face.person) {
        continue;
      }
      if (face.person.isHidden && !assetViewerManager.isShowingHiddenPeople) {
        continue;
      }
      entries.set(face, face.person.name);
    }
    return entries;
  });

  const interactiveFaceBoxes = $derived.by(() => {
    if (developCropped || assetViewerManager.isFaceEditMode || ocrManager.showOverlay) {
      return [];
    }

    const knownFaces = Array.from(visibleFaceNames.keys());
    const combined = getBoundingBox(knownFaces, fittedOverlaySize).map((box, index) => ({
      ...box,
      face: knownFaces[index],
      name: visibleFaceNames.get(knownFaces[index]),
    }));

    if (assetViewerManager.highlightedFaces.length === 0) {
      return combined;
    }

    const knownIds = new Set(knownFaces.map((face) => face.id));
    const extraFaces = assetViewerManager.highlightedFaces.filter((face) => !knownIds.has(face.id));
    const extraBoxes = getBoundingBox(extraFaces, fittedOverlaySize);
    for (const [index, box] of extraBoxes.entries()) {
      combined.push({ ...box, face: extraFaces[index], name: undefined });
    }
    return combined;
  });

  const handleCopyPhoto = async () => {
    const img = assetViewerManager.imgRef;
    if (!img) {
      return;
    }
    if (!canCopyImageToClipboard()) {
      toastManager.info($t('errors.unable_to_copy_to_clipboard'));
      return;
    }

    try {
      await copyImageToClipboard(img);
      toastManager.info($t('copied_image_to_clipboard'));
    } catch (error) {
      handleError(error, $t('copy_error'));
    }
  };

  const handleToggleZoom = () => {
    assetViewerManager.animatedZoom(assetViewerManager.zoom > 1 ? 1 : 2);
  };

  const zoomInStep = () =>
    assetViewerManager.animatedZoom(Math.min(assetViewerManager.zoom * KEYBOARD_ZOOM_STEP, MAX_KEYBOARD_ZOOM));
  const zoomOutStep = () => assetViewerManager.animatedZoom(Math.max(assetViewerManager.zoom / KEYBOARD_ZOOM_STEP, 1));

  const startSlideshowFromPhoto = () => {
    if (!inSlideshow && (cursor.nextAsset || cursor.previousAsset) && canPlaySlideshow(asset)) {
      $slideshowState = SlideshowState.PlaySlideshow;
    }
  };

  const handleCopyShortcut = (event: KeyboardEvent) => {
    // eslint-disable-next-line unicorn/no-unnecessary-global-this
    if (globalThis.getSelection()?.type === 'Range') {
      return;
    }
    event.preventDefault();
    handlePromiseError(handleCopyPhoto());
  };

  // FL-1833: yield S and Space to SlideshowBar while a slideshow is active.
  const photoShortcuts = $derived.by((): ShortcutOptions[] => {
    const base: ShortcutOptions[] = [
      { shortcut: { key: 'z' }, onShortcut: handleToggleZoom, preventDefault: true },
      { shortcut: { key: '=' }, onShortcut: zoomInStep, preventDefault: true },
      { shortcut: { key: '+' }, onShortcut: zoomInStep, preventDefault: true },
      { shortcut: { key: '+', shift: true }, onShortcut: zoomInStep, preventDefault: true },
      { shortcut: { key: '-' }, onShortcut: zoomOutStep, preventDefault: true },
    ];

    if (!inSlideshow) {
      base.push(
        { shortcut: { key: 's' }, onShortcut: startSlideshowFromPhoto, preventDefault: true },
        {
          shortcut: { key: ' ' },
          preventDefault: false,
          onShortcut: (event: KeyboardEvent) => {
            if (isControlTarget(event.target)) {
              return;
            }
            event.preventDefault();
            startSlideshowFromPhoto();
          },
        },
      );
    }

    base.push(
      { shortcut: { key: 'c', ctrl: true }, onShortcut: handleCopyShortcut, preventDefault: false },
      { shortcut: { key: 'c', meta: true }, onShortcut: handleCopyShortcut, preventDefault: false },
    );

    return base;
  });

  const castCurrentPreview = async (url: string) => {
    if (!url || !castManager.isCasting) {
      return;
    }
    try {
      await castManager.loadMedia(new URL(url, location.href).href);
    } catch (error) {
      handleError(error, $t('frameleaf_cast_failed'));
    }
  };

  $effect(() => {
    if (previewUrl) {
      void castCurrentPreview(previewUrl);
    }
  });

  const usesMemoriesBackdrop = $derived(
    inSlideshow && effectiveTransition($slideshowTransition, prefersReducedMotion()) === SlideshowTransition.Memories,
  );
  const showBlurredBackdrop = $derived(
    inSlideshow &&
      ($slideshowLook === SlideshowLook.BlurredBackground || usesMemoriesBackdrop) &&
      Boolean(asset.thumbhash),
  );
  const imageFitMode = $derived(inSlideshow && $slideshowLook === SlideshowLook.Cover ? 'cover' : 'contain');

  const faceLabelPlacement = (box: BoundingBox) => {
    const img = assetViewerManager.imgRef;
    if (!img) {
      return `top: ${box.height + 4}px;`;
    }
    const edgeOffset =
      box.left >= 0 ? `right: ${Math.max(box.left + box.width - img.clientWidth, 0)}px;` : `left: ${-box.left}px;`;
    return `top: ${box.height + 4}px; ${edgeOffset}`;
  };
</script>

<AssetViewerEvents onCopy={handleCopyPhoto} onZoom={handleToggleZoom} />

<svelte:document use:shortcuts={photoShortcuts} />

<div
  bind:this={element}
  bind:clientWidth={viewportWidth}
  bind:clientHeight={viewportHeight}
  class="relative size-full select-none"
  role="presentation"
  use:zoomImageAction={{ zoomTarget: zoomTargetNode }}
>
  <AdaptiveImage
    dynamicRange={$imageViewingPreference}
    {asset}
    {sharedLink}
    container={viewportBounds}
    {holdFullSize}
    objectFit={imageFitMode}
    onUrlChange={(url) => (previewUrl = url)}
    onImageReady={() => {
      imageLoaded = true;
      applyPanoramaFillZoom();
      onReady?.();
    }}
    onError={() => {
      onError?.();
      onReady?.();
    }}
    bind:imgRef={assetViewerManager.imgRef}
    bind:ref={zoomTargetNode}
  >
    {#snippet backdrop()}
      {#if showBlurredBackdrop}
        <Thumbhash
          base64ThumbHash={asset.thumbhash!}
          class="absolute inset-s-0 top-0 left-0 h-dvh w-dvw {usesMemoriesBackdrop
            ? 'brightness-50 saturate-[1.15]'
            : ''}"
        />
      {/if}
    {/snippet}

    {#snippet overlays()}
      <div
        class="pointer-events-none absolute inset-0 transition-opacity duration-150"
        style:opacity={hasFaceHighlight ? 1 : 0}
      >
        <svg class="absolute inset-0 size-full">
          <defs>
            <mask id="face-dim-mask">
              <rect width="100%" height="100%" fill="white" />
              {#each retainedFaceBoxes as region (region.id)}
                <rect x={region.left} y={region.top} width={region.width} height={region.height} fill="black" rx="8" />
              {/each}
            </mask>
          </defs>
          <rect width="100%" height="100%" fill="rgba(0,0,0,0.4)" mask="url(#face-dim-mask)" />
        </svg>
      </div>

      {#each interactiveFaceBoxes as hotspot (hotspot.id)}
        {@const highlighted = assetViewerManager.highlightedFaces.some((entry) => entry.id === hotspot.id)}
        <!-- svelte-ignore a11y_no_static_element_interactions -->
        <div
          data-testid="face-hotspot"
          class="pointer-events-auto absolute rounded-lg {highlighted ? 'border-3 border-solid border-white' : ''}"
          style="top: {hotspot.top}px; left: {hotspot.left}px; height: {hotspot.height}px; width: {hotspot.width}px;"
          onpointerenter={() => assetViewerManager.setHighlightedFaces([hotspot.face])}
          onpointerleave={() => assetViewerManager.clearHighlightedFaces()}
        >
          {#if highlighted && hotspot.name}
            <div aria-hidden="true" class="fl-face-label" style={faceLabelPlacement(hotspot)}>
              {hotspot.name}
            </div>
          {/if}
        </div>
      {/each}

      {#each ocrRegions as ocrBox (ocrBox.id)}
        <OcrBoundingBox {ocrBox} />
      {/each}

      {#if highlightedDocRegion}
        <svg
          class="pointer-events-none absolute top-0 left-0 overflow-visible"
          width={fittedOverlaySize.width}
          height={fittedOverlaySize.height}
          aria-hidden="true"
          data-testid="document-region-highlight"
        >
          <polygon
            points={highlightedDocRegion.points.map((pt) => `${pt.x},${pt.y}`).join(' ')}
            style:fill="color-mix(in srgb, var(--fl-teal) 18%, transparent)"
            style:stroke="var(--fl-teal)"
            stroke-width="2"
            stroke-dasharray="6 4"
          />
        </svg>
      {/if}
    {/snippet}
  </AdaptiveImage>
</div>

<style>
  /* Dark glass chip matching the viewer's always-dark surfaces. */
  .fl-face-label {
    position: absolute;
    padding: var(--fl-space-1) var(--fl-space-2);
    border: 1px solid var(--fl-viewer-border);
    border-radius: var(--fl-radius-sm);
    background: color-mix(in srgb, var(--fl-viewer-panel) 82%, transparent);
    backdrop-filter: var(--fl-material-blur);
    box-shadow: var(--fl-shadow-1);
    color: var(--fl-viewer-text);
    font: var(--fl-type-caption);
    font-weight: 550;
    white-space: nowrap;
  }

  @media (prefers-contrast: more), (prefers-reduced-transparency: reduce) {
    .fl-face-label {
      background: var(--fl-viewer-panel);
      backdrop-filter: none;
    }
  }
</style>
