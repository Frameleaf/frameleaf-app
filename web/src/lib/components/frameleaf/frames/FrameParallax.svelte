<script lang="ts">
  import {
    depthMapUrl,
    ellipticalOffset,
    FrameBudget,
    loadDepthImage,
    TARGET_FPS_HIGH,
    WebGL2ParallaxRenderer,
  } from '$lib/frameleaf/frame-parallax';
  import { onMount } from 'svelte';

  /**
   * FL-1029: 2.5D depth parallax canvas for web frame mode.
   *
   * Renders a WebGL2 depth-displaced photo along a slow elliptical camera path (max 2% offset)
   * when depth motion is enabled, Reduce Motion is off, WebGL2 is available and a depth map
   * exists for the photo. Gracefully falls back to a gentle CSS Ken Burns pan when WebGL2 or
   * the depth map is missing, and stays completely still under Reduce Motion. Pauses all GPU
   * rendering when the tab is hidden or frame mode is paused, and drops to 30 fps on slow devices.
   */

  let {
    src,
    assetId,
    depthUrl,
    paired = false,
    headers,
    enabled = false,
    paused = false,
    reducedMotion = false,
    class: containerClass = '',
    imgClass = 'fr-photo',
  }: {
    src: string;
    assetId: string;
    depthUrl?: string;
    paired?: boolean;
    headers?: Record<string, string>;
    enabled?: boolean;
    paused?: boolean;
    reducedMotion?: boolean;
    class?: string;
    imgClass?: string;
  } = $props();

  let wrapperEl = $state<HTMLDivElement>();
  let imgEl = $state<HTMLImageElement>();
  let canvasEl = $state<HTMLCanvasElement>();

  let mode = $state<'static' | 'ken-burns' | 'webgl'>('static');
  let targetFps = $state<0 | 30 | 60>(0);
  let imageReady = $state(false);
  let webglFailed = $state(false);
  let tabHidden = $state(typeof document !== 'undefined' ? document.hidden : false);

  const active = $derived(enabled && !reducedMotion);
  const suspended = $derived(paused || tabHidden);
  const resolvedDepthUrl = $derived(depthUrl ?? depthMapUrl(assetId, paired));

  let renderer: WebGL2ParallaxRenderer | null = null;
  let rafId = 0;
  let elapsedMs = 0;
  let lastFrameAt: number | undefined;
  const budget = new FrameBudget();

  const stopLoop = () => {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    lastFrameAt = undefined;
  };

  const destroyRenderer = () => {
    stopLoop();
    renderer?.destroy();
    renderer = null;
  };

  const syncCanvasSize = () => {
    if (!renderer || !wrapperEl) {
      return;
    }
    const { clientWidth, clientHeight } = wrapperEl;
    if (clientWidth > 0 && clientHeight > 0) {
      renderer.resize(clientWidth, clientHeight, globalThis.devicePixelRatio || 1);
    }
  };

  const startLoop = () => {
    if (!renderer || !imgEl || rafId || suspended || !active) {
      return;
    }
    budget.reset();
    lastFrameAt = undefined;

    const tick = (now: number) => {
      rafId = 0;
      if (!renderer || !imgEl || suspended || !active) {
        return;
      }
      if (lastFrameAt !== undefined) {
        const delta = now - lastFrameAt;
        if (delta > 0 && delta < 250) {
          elapsedMs += delta;
        }
      }
      lastFrameAt = now;

      if (budget.shouldDraw(now)) {
        targetFps = budget.targetFps;
        const { x, y } = ellipticalOffset(elapsedMs);
        renderer.render(x, y, imgEl.naturalWidth || imgEl.width, imgEl.naturalHeight || imgEl.height);
      }

      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
  };

  const onImageLoad = () => {
    imageReady = true;
  };

  onMount(() => {
    if (imgEl?.complete && imgEl.naturalWidth > 0) {
      imageReady = true;
    }
    const onVisibility = () => {
      tabHidden = document.hidden;
    };
    document.addEventListener('visibilitychange', onVisibility);

    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== 'undefined' && wrapperEl) {
      observer = new ResizeObserver(() => {
        syncCanvasSize();
        if (renderer && imgEl && mode === 'webgl') {
          const { x, y } = ellipticalOffset(elapsedMs);
          renderer.render(x, y, imgEl.naturalWidth || imgEl.width, imgEl.naturalHeight || imgEl.height);
        }
      });
      observer.observe(wrapperEl);
    }

    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      observer?.disconnect();
      destroyRenderer();
    };
  });

  // React to active/disabled/reduced-motion state and load the depth map + WebGL2 context.
  $effect(() => {
    if (!active) {
      destroyRenderer();
      mode = 'static';
      targetFps = 0;
      return;
    }

    // Immediate Ken Burns fallback while WebGL2 & depth map initialize (or if either is missing).
    if (mode === 'static') {
      mode = 'ken-burns';
      targetFps = 0;
    }

    if (!imageReady || !imgEl || !canvasEl || webglFailed) {
      return;
    }

    const url = resolvedDepthUrl;
    const reqHeaders = headers;
    const img = imgEl;
    const canvas = canvasEl;
    const controller = new AbortController();
    let cancelled = false;

    const onContextLost = (event: Event) => {
      event.preventDefault();
      webglFailed = true;
      destroyRenderer();
      if (active) {
        mode = 'ken-burns';
        targetFps = 0;
      }
    };
    canvas.addEventListener('webglcontextlost', onContextLost);

    void (async () => {
      const depthImg = await loadDepthImage(url, { headers: reqHeaders, signal: controller.signal });
      if (cancelled || !depthImg) {
        return;
      }
      const nextRenderer = WebGL2ParallaxRenderer.create(canvas);
      if (cancelled) {
        nextRenderer?.destroy();
        return;
      }
      if (!nextRenderer) {
        webglFailed = true;
        return;
      }
      destroyRenderer();
      renderer = nextRenderer;
      syncCanvasSize();
      renderer.setTextures(img, depthImg);
      const { x, y } = ellipticalOffset(elapsedMs);
      renderer.render(x, y, img.naturalWidth || img.width, img.naturalHeight || img.height);
      mode = 'webgl';
      targetFps = TARGET_FPS_HIGH;
      if (!suspended) {
        startLoop();
      }
    })();

    return () => {
      cancelled = true;
      controller.abort();
      canvas.removeEventListener('webglcontextlost', onContextLost);
      destroyRenderer();
    };
  });

  // Pause and resume rAF loop cleanly when tab visibility or paused state changes.
  $effect(() => {
    if (mode !== 'webgl' || !active) {
      stopLoop();
      return;
    }
    if (suspended) {
      stopLoop();
    } else {
      startLoop();
    }
  });
</script>

<div bind:this={wrapperEl} class="fr-parallax {containerClass}" data-parallax-mode={mode} data-parallax-fps={targetFps}>
  <img
    bind:this={imgEl}
    class={imgClass}
    class:fr-ken-burns={mode === 'ken-burns'}
    class:is-paused={suspended}
    {src}
    alt=""
    draggable="false"
    onload={onImageLoad}
  />
  {#if active && !webglFailed}
    <canvas bind:this={canvasEl} class="fr-parallax-canvas" class:is-ready={mode === 'webgl'} aria-hidden="true"
    ></canvas>
  {/if}
</div>

<style>
  .fr-parallax {
    position: relative;
    width: 100%;
    height: 100%;
    overflow: hidden;
  }

  .fr-parallax img {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: cover;
  }

  .fr-parallax-canvas {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    opacity: 0;
    transition: opacity 0.35s ease;
    pointer-events: none;
  }

  .fr-parallax-canvas.is-ready {
    opacity: 1;
  }

  /* Gentle Ken Burns pan fallback when WebGL2 or a depth map is unavailable */
  .fr-ken-burns {
    transform-origin: center center;
    will-change: transform;
    animation: fr-ken-burns 26s ease-in-out infinite alternate;
  }

  .fr-ken-burns.is-paused {
    animation-play-state: paused;
  }

  @keyframes fr-ken-burns {
    0% {
      transform: scale(1.01) translate3d(-0.8%, -0.4%, 0);
    }
    50% {
      transform: scale(1.045) translate3d(0.6%, 0.4%, 0);
    }
    100% {
      transform: scale(1.02) translate3d(-0.4%, 0.6%, 0);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .fr-ken-burns {
      animation: none !important;
      transform: none !important;
    }

    .fr-parallax-canvas {
      display: none;
    }
  }
</style>
