<script lang="ts">
  /**
   * The Adjust panel's histogram (FL-113). It samples the image the stage is showing: the
   * server's rendered preview when one has arrived for the current recipe, otherwise the
   * original with the CSS approximation applied to the sampled pixels, and says which it is.
   * Sampling runs on the next animation frame after any input changes.
   */
  import { drawHistogram, histogramBins, tonePixels, type CssFilterInfo } from '$lib/frameleaf/develop';
  import type { HdrHistogram } from '$lib/frameleaf/develop-api';
  import { t } from 'svelte-i18n';

  let {
    source,
    approximation,
    fromServer,
    tick = 0,
    hdrMode = false,
    rendered,
  }: {
    /** The image or video element currently shown on the stage, once it has loaded (a clip samples its current frame). */
    source: HTMLImageElement | HTMLVideoElement | undefined;
    /** Applied to sampled pixels only while the stage shows the CSS approximation. */
    approximation: CssFilterInfo;
    fromServer: boolean;
    /** Bumped by the owner when the stage image finishes loading, so the sample is fresh. */
    tick?: number;
    hdrMode?: boolean;
    rendered?: HdrHistogram;
  } = $props();

  let canvas: HTMLCanvasElement | undefined = $state();
  let status = $state<'idle' | 'ok' | 'unavailable'>('idle');
  let clipped = $state({ shadows: 0, highlights: 0 });
  let sampler: HTMLCanvasElement | undefined;

  $effect(() => {
    const target = canvas;
    const image = source;
    const hdr = hdrMode;
    const bins = rendered;
    const info = approximation;
    const server = fromServer;
    void tick;
    if (!target) {
      return;
    }
    if (hdr) {
      if (!bins) {
        status = 'unavailable';
        return;
      }
      drawHistogram(target, bins);
      clipped = bins.clipped;
      status = 'ok';
      return;
    }
    if (!image) {
      return;
    }
    const frame = requestAnimationFrame(() => {
      const isVideo = image instanceof HTMLVideoElement;
      const sourceWidth = isVideo ? image.videoWidth : image.naturalWidth;
      const sourceHeight = isVideo ? image.videoHeight : image.naturalHeight;
      if ((isVideo ? image.readyState < 2 : !image.complete) || sourceWidth === 0) {
        return;
      }
      try {
        const width = 128;
        const height = Math.max(1, Math.round((width * sourceHeight) / sourceWidth));
        sampler ??= document.createElement('canvas');
        sampler.width = width;
        sampler.height = height;
        const context = sampler.getContext('2d', { willReadFrequently: true });
        if (!context) {
          status = 'unavailable';
          return;
        }
        context.drawImage(image, 0, 0, width, height);
        const pixels = context.getImageData(0, 0, width, height);
        if (!server) {
          tonePixels(pixels.data, info.numeric, info.params);
        }
        const bins = histogramBins(pixels, 64);
        drawHistogram(target, bins);
        clipped = bins.clipped;
        status = 'ok';
      } catch {
        // A cross-origin or not-yet-decoded image taints the canvas; say so instead of guessing.
        status = 'unavailable';
      }
    });
    return () => cancelAnimationFrame(frame);
  });
</script>

<div
  class="ed-histogram"
  role="img"
  aria-label={$t(hdrMode ? 'frameleaf_editor_histogram_hdr' : 'frameleaf_editor_histogram_label')}
>
  <canvas bind:this={canvas}></canvas>
  {#if hdrMode && rendered}
    <div class="ed-hdr-stops"><span>−10 EV</span><span>0 EV</span><span>+6 EV</span></div>
  {/if}
  {#if status === 'ok' && clipped.shadows > 0.01}
    <span class="ed-clip left" title={$t('frameleaf_editor_histogram_shadows_clipping')}></span>
  {/if}
  {#if status === 'ok' && clipped.highlights > 0.01}
    <span class="ed-clip right" title={$t('frameleaf_editor_histogram_highlights_clipping')}></span>
  {/if}
  {#if status === 'unavailable'}
    <span class="ed-histogram-note">{$t('frameleaf_editor_histogram_unavailable')}</span>
  {:else if status === 'ok'}
    <span class="ed-histogram-source">
      {fromServer ? $t('frameleaf_editor_histogram_from_render') : $t('frameleaf_editor_histogram_approximate')}
    </span>
  {/if}
</div>

<style>
  .ed-hdr-stops {
    /* Histogram stops increase with the plotted bins in either UI direction. */
    direction: ltr;
    position: absolute;
    bottom: 18px;
    left: 3px;
    right: 3px;
    color: var(--fl-viewer-text);
    display: grid;
    grid-template-columns: 10fr 6fr;
    font-size: 10px;
  }
  .ed-hdr-stops span:nth-child(2) {
    grid-column: 2;
    grid-row: 1;
  }
  .ed-hdr-stops span:last-child {
    grid-column: 2;
    grid-row: 1;
    text-align: end;
  }
</style>
