<script lang="ts">
  /**
   * The viewer footer (V-13), ported from `MediaViewer.jsx:1693-1797` and `media-viewer.css:750-830`:
   * playback on the left (Play/Pause slideshow, "n of N", slideshow settings, filmstrip), the key hint
   * in the middle, and the view controls on the right (video source, panorama, zoom, full screen).
   *
   * It only drives state that already exists: the slideshow through `slideshowStore` (the slideshow
   * itself is not changed here), its settings through the store's settings-open flag, the filmstrip
   * preference, the zoom of `assetViewerManager`, the panorama view and the video source.
   */
  import { sendCopyPermitted } from '$lib/frameleaf/send-copy';
  import { getSharedLink } from '$lib/utils';
  import { isImageAsset, isPanorama, isVideoAsset } from '$lib/frameleaf/viewer-media';
  import { showFilmstrip } from '$lib/frameleaf/viewer-preferences';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
  import { canPlaySlideshow } from '$lib/services/asset.service';
  import { SlideshowState, slideshowStore } from '$lib/stores/slideshow.store';
  import type { AssetResponseDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiCogOutline,
    mdiFilmstrip,
    mdiFullscreen,
    mdiFullscreenExit,
    mdiMagnifyMinusOutline,
    mdiMagnifyPlusOutline,
    mdiPanorama,
    mdiPanoramaVariantOutline,
    mdiPause,
    mdiPlay,
  } from '@mdi/js';
  import { t } from 'svelte-i18n';

  /** The wheel zoom's maximum (`PhotoViewer` keyboard steps share it). */
  const MAX_ZOOM = 10;
  const STEP = 1.25;

  interface Props {
    asset: AssetResponseDto;
    canNavigateCollection: boolean;
    canShowFilmstrip: boolean;
    hasStack: boolean;
    /** The photo viewer or a zoomable video is showing, so the zoom controls act on something. */
    zoomable: boolean;
    isPlayingOriginalVideo: boolean;
    setPlayOriginalVideo: (value: boolean) => void;
    fullscreen: boolean;
    onToggleFullscreen: () => void;
  }

  let {
    asset,
    canNavigateCollection,
    canShowFilmstrip,
    hasStack,
    zoomable,
    isPlayingOriginalVideo,
    setPlayOriginalVideo,
    fullscreen,
    onToggleFullscreen,
  }: Props = $props();

  const sharedLink = getSharedLink();
  const canPlayOriginal = $derived(!sharedLink || sendCopyPermitted(sharedLink));
  // FL-630: without a playback copy the server plays the original, so that is what is selected, unless
  // real-time playback makes a copy as the video plays
  const hasPlaybackCopy = $derived(asset.playbackCopy !== false || featureFlagsManager.value.realtimeTranscoding);
  const { slideshowState, settingsOpen } = slideshowStore;
  const playing = $derived($slideshowState === SlideshowState.PlaySlideshow);
  // The same gates as the menu's and the shared link's Play slideshow: never Locked, downloads on a link.
  const canPlay = $derived(canNavigateCollection && canPlaySlideshow(asset));
  const zoom = $derived(assetViewerManager.zoom);
  /** FL-801: the zoom controls act on a playing or paused video. */
  const videoZoom = $derived(zoomable && isVideoAsset(asset));
  const lookingAround = $derived(!assetViewerManager.isPanoramaFlattened);

  const togglePlay = () => {
    assetViewerManager.animatedZoom(1);
    slideshowState.set(playing ? SlideshowState.PauseSlideshow : SlideshowState.PlaySlideshow);
  };

  const setZoom = (value: number) => assetViewerManager.animatedZoom(Math.min(MAX_ZOOM, Math.max(1, value)));
</script>

<footer class="fl-viewer-foot dark" class:with-video-zoom={videoZoom} data-testid="viewer-footer">
  <div class="fl-foot-group">
    <button
      type="button"
      class="fl-tool"
      aria-label={playing ? $t('frameleaf_viewer_pause_slideshow') : $t('frameleaf_viewer_play_slideshow')}
      title={playing ? $t('frameleaf_viewer_pause_slideshow_title') : $t('frameleaf_viewer_play_slideshow_title')}
      aria-pressed={playing}
      disabled={!canPlay && !playing}
      onclick={togglePlay}
    >
      <Icon icon={playing ? mdiPause : mdiPlay} size="21" aria-hidden />
    </button>
    <!-- FL-707 item 14: one "N of M" counter, beside the file name at the top (ViewerTitle). -->
    <!-- Prototype phone footer: Play, the slideshow settings and the filmstrip, on every item. -->
    <button
      type="button"
      class="fl-tool"
      aria-label={$t('frameleaf_viewer_slideshow_settings')}
      title={$t('frameleaf_viewer_slideshow_settings')}
      data-slideshow-settings
      aria-expanded={$settingsOpen}
      class:active={$settingsOpen}
      onclick={(event) => slideshowStore.toggleSettings(event.currentTarget)}
    >
      <Icon icon={mdiCogOutline} size="21" aria-hidden />
    </button>
    <button
      type="button"
      class="fl-tool"
      aria-label={$showFilmstrip ? $t('frameleaf_viewer_hide_filmstrip') : $t('frameleaf_viewer_show_filmstrip')}
      title={$showFilmstrip ? $t('frameleaf_viewer_hide_filmstrip_title') : $t('frameleaf_viewer_show_filmstrip_title')}
      aria-pressed={$showFilmstrip}
      class:active={$showFilmstrip}
      disabled={!canShowFilmstrip}
      onclick={() => showFilmstrip.update((value) => !value)}
    >
      <Icon icon={mdiFilmstrip} size="21" aria-hidden />
    </button>
  </div>

  <span class="fl-key-hint" aria-hidden="true">
    {$t('frameleaf_viewer_hint_browse')}
    {#if hasStack}<span>·</span> {$t('frameleaf_viewer_hint_stack')}{/if}
    <span>·</span>
    {$t('frameleaf_viewer_hint_info')} <span>·</span>
    {$t('frameleaf_viewer_hint_close')}
  </span>

  <div class="fl-foot-group">
    {#if isVideoAsset(asset) && canPlayOriginal}
      <div class="fl-segment" role="group" aria-label={$t('frameleaf_viewer_video_source')}>
        <!-- Short words on the switch so the phone footer keeps the settings gear (prototype); the
             accessible names and tooltips keep the full meaning. -->
        <button
          type="button"
          aria-label={$t('frameleaf_viewer_source_original')}
          title={$t('frameleaf_viewer_source_original')}
          aria-pressed={isPlayingOriginalVideo || !hasPlaybackCopy}
          onclick={() => setPlayOriginalVideo(true)}
        >
          {$t('frameleaf_viewer_source_original_short')}
        </button>
        <button
          type="button"
          aria-label={$t('frameleaf_viewer_source_optimized')}
          aria-pressed={!isPlayingOriginalVideo && hasPlaybackCopy}
          disabled={!hasPlaybackCopy}
          title={hasPlaybackCopy ? $t('frameleaf_viewer_optimized_title') : $t('frameleaf_viewer_optimized_none')}
          onclick={() => setPlayOriginalVideo(false)}
        >
          {$t('frameleaf_viewer_source_optimized_short')}
        </button>
      </div>
    {/if}
    {#if isPanorama(asset) && isImageAsset(asset)}
      <button
        type="button"
        class="fl-tool"
        aria-label={lookingAround ? $t('frameleaf_viewer_fit_panorama') : $t('frameleaf_viewer_look_around_panorama')}
        title={lookingAround ? $t('frameleaf_viewer_fit_panorama') : $t('frameleaf_viewer_look_around_panorama')}
        aria-pressed={lookingAround}
        class:active={lookingAround}
        onclick={() => {
          assetViewerManager.resetZoomState();
          assetViewerManager.togglePanoramaView();
        }}
      >
        <Icon icon={lookingAround ? mdiPanoramaVariantOutline : mdiPanorama} size="21" aria-hidden />
      </button>
    {/if}
    {#if zoomable}
      <!-- Pinch and double-tap cover a photo's zoom on a phone, so these three stay off its footer. A video's
           zoom is new to people, so on a phone it keeps them, on a row of their own (prototype FL-801). -->
      <span class="fl-zoom" class:fl-video-zoom={videoZoom}>
        <button
          type="button"
          class="fl-tool"
          aria-label={$t('frameleaf_viewer_zoom_out')}
          title={$t('frameleaf_viewer_zoom_out')}
          disabled={zoom <= 1}
          onclick={() => setZoom(zoom / STEP)}
        >
          <Icon icon={mdiMagnifyMinusOutline} size="21" aria-hidden />
        </button>
        <button
          type="button"
          class="fl-fit"
          title={videoZoom ? $t('frameleaf_viewer_fit_video_title') : $t('frameleaf_viewer_fit_title')}
          onclick={() => setZoom(1)}
        >
          {#if zoom <= 1}
            {$t('frameleaf_viewer_fit')}
          {:else if videoZoom}
            {$t('frameleaf_viewer_percent', { values: { percent: Math.round(zoom * 100) } })}
          {:else}
            {$t('frameleaf_viewer_percent_of_fit', { values: { percent: Math.round(zoom * 100) } })}
          {/if}
        </button>
        <button
          type="button"
          class="fl-tool"
          aria-label={$t('frameleaf_viewer_zoom_in')}
          title={$t('frameleaf_viewer_zoom_in')}
          disabled={zoom >= MAX_ZOOM}
          onclick={() => setZoom(zoom * STEP)}
        >
          <Icon icon={mdiMagnifyPlusOutline} size="21" aria-hidden />
        </button>
      </span>
    {/if}
    <!-- FL-1833: always offered; a browser with no Fullscreen API (iPad browsers on WebKit's embedded
         view, iPhone) gets the viewer's own full screen instead. -->
    <button
      type="button"
      class="fl-tool fl-fullscreen"
      aria-label={fullscreen ? $t('frameleaf_viewer_exit_fullscreen') : $t('frameleaf_viewer_enter_fullscreen')}
      title={fullscreen ? $t('frameleaf_viewer_exit_fullscreen') : $t('frameleaf_viewer_enter_fullscreen')}
      aria-pressed={fullscreen}
      onclick={onToggleFullscreen}
    >
      <Icon icon={fullscreen ? mdiFullscreenExit : mdiFullscreen} size="21" aria-hidden />
    </button>
  </div>
</footer>

<style>
  /* media-viewer.css:750-830, frosted as the header (apple-style.css:383-392). */
  .fl-viewer-foot {
    position: relative;
    isolation: isolate;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-4);
    min-height: 60px;
    padding: var(--fl-space-2) max(var(--fl-space-5), env(safe-area-inset-right))
      max(var(--fl-space-2), env(safe-area-inset-bottom)) max(var(--fl-space-5), env(safe-area-inset-left));
    overflow-x: auto;
    color: var(--fl-viewer-text);
  }

  .fl-viewer-foot::before {
    content: '';
    position: absolute;
    inset: 0;
    z-index: -1;
    /* On the frost, not a border outside it, where the photo would show through (FL-2129). */
    box-shadow: inset 0 1px var(--fl-viewer-border);
    background: color-mix(in srgb, var(--fl-viewer-panel) 60%, transparent);
    backdrop-filter: var(--fl-material-blur);
    transition: opacity var(--fl-motion-slow) var(--fl-ease);
  }

  .fl-viewer-foot > * {
    transition: opacity var(--fl-motion-slow) var(--fl-ease);
  }

  :global(.chrome-hidden) .fl-viewer-foot::before,
  :global(.chrome-hidden) .fl-viewer-foot > * {
    opacity: 0;
  }

  .fl-foot-group {
    display: flex;
    flex-shrink: 0;
    align-items: center;
    gap: var(--fl-space-1);
  }

  .fl-tool {
    display: inline-flex;
    flex-shrink: 0;
    align-items: center;
    justify-content: center;
    min-width: 38px;
    height: 38px;
    padding: var(--fl-space-2);
    border: 1px solid transparent;
    border-radius: var(--fl-radius-control);
    background: transparent;
    color: inherit;
    cursor: pointer;
  }

  .fl-tool:hover:not(:disabled),
  .fl-fit:hover {
    background: var(--fl-viewer-border);
  }

  .fl-tool.active {
    background: color-mix(in srgb, var(--fl-viewer-text) 12%, transparent);
  }

  /* A pressed tool (a playing slideshow, the filmstrip shown, a panorama looked around) takes the accent; full screen, as in the template, does not (.mv-tool[aria-pressed], media-viewer.css:120-122). */
  .fl-tool[aria-pressed='true']:not(.fl-fullscreen) {
    color: var(--fl-accent);
  }

  .fl-tool:disabled {
    cursor: default;
    opacity: 0.4;
  }

  .fl-tool:focus-visible,
  .fl-fit:focus-visible,
  .fl-segment button:focus-visible {
    outline: 2px solid var(--fl-viewer-focus);
    outline-offset: var(--fl-focus-offset);
  }

  .fl-zoom {
    display: contents;
  }

  .fl-key-hint {
    color: var(--fl-on-material-muted);
    font-size: var(--fl-font-micro);
    white-space: nowrap;
    word-spacing: 3px;
  }

  .fl-key-hint span {
    padding: 0 var(--fl-space-2);
  }

  .fl-fit {
    min-width: 46px;
    height: 34px;
    padding: var(--fl-space-2);
    border: 0;
    border-radius: var(--fl-radius-control);
    background: transparent;
    color: inherit;
    font: inherit;
    font-size: var(--fl-font-micro);
    font-variant-numeric: var(--fl-numeric);
    cursor: pointer;
  }

  .fl-segment {
    display: inline-flex;
    margin-inline-end: var(--fl-space-2);
    padding: var(--fl-space-1);
    border: 1px solid var(--fl-viewer-border);
    border-radius: var(--fl-radius-control);
  }

  .fl-segment button {
    min-height: 28px;
    padding: var(--fl-space-1) var(--fl-space-3);
    border: 0;
    border-radius: var(--fl-radius-sm);
    background: transparent;
    color: var(--fl-on-material-muted);
    font: inherit;
    font-size: var(--fl-font-micro);
    cursor: pointer;
  }

  .fl-segment button:disabled {
    cursor: default;
    opacity: 0.5;
  }

  .fl-segment button[aria-pressed='true'] {
    background: color-mix(in srgb, var(--fl-viewer-text) 14%, transparent);
    color: var(--fl-viewer-text);
  }

  @media (max-width: 760px) {
    .fl-viewer-foot {
      gap: var(--fl-space-2);
      padding-inline: max(var(--fl-space-3), env(safe-area-inset-left))
        max(var(--fl-space-3), env(safe-area-inset-right));
    }

    .fl-key-hint {
      display: none;
    }
  }

  @media (max-width: 700px) {
    .fl-viewer-foot {
      overflow-x: visible;
    }

    .fl-tool {
      min-width: var(--fl-control-height);
      height: var(--fl-control-height);
    }

    /*
     * Prototype phone footer: Play, the slideshow settings and the filmstrip, then what the item needs
     * (the short Original / Optimized switch leaves room for all of them). Zoom is pinch and double-tap.
     */
    .fl-zoom {
      display: none;
    }

    /* media-viewer.css `.with-video-zoom`: the video's zoom wraps onto a centred row of its own. */
    .with-video-zoom {
      flex-wrap: wrap;
      row-gap: var(--fl-space-3);
    }

    .fl-zoom.fl-video-zoom {
      display: flex;
      flex: 1 1 100%;
      align-items: center;
      justify-content: center;
      gap: var(--fl-space-2);
    }

    .fl-segment button {
      min-height: 36px;
    }
  }

  /* Touch: every footer control, the video source segment included, is a 44px target. */
  @media (pointer: coarse) {
    .fl-tool {
      min-width: var(--fl-control-height);
      height: var(--fl-control-height);
    }

    .fl-fit {
      height: var(--fl-control-height);
    }

    .fl-segment {
      padding: 0;
    }

    .fl-segment button {
      min-height: var(--fl-control-height);
      padding-inline: var(--fl-space-3);
      border-radius: var(--fl-radius-control);
    }
  }

  @media (prefers-contrast: more), (prefers-reduced-transparency: reduce) {
    .fl-viewer-foot::before {
      background: var(--fl-viewer-panel);
      backdrop-filter: none;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .fl-viewer-foot::before,
    .fl-viewer-foot > * {
      transition: opacity var(--fl-duration-reduced) var(--fl-ease);
    }
  }
</style>
