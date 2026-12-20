<script lang="ts">
  import type { HTMLCanvasAttributes } from 'svelte/elements';
  import { thumbHashToRGBA } from 'thumbhash';
  import { prefersReducedMotion, REDUCED_MOTION_FADE_MS } from '$lib/frameleaf/motion';
  import { decodeBase64 } from '$lib/utils';
  import { TUNABLES } from '$lib/utils/tunables';

  type ThumbhashProps = HTMLCanvasAttributes & {
    base64ThumbHash: string;
    fadeOut?: boolean;
  };

  let { base64ThumbHash, fadeOut = false, class: extraClass, ...canvasAttrs }: ThumbhashProps = $props();

  // Matches the base motion duration token unless overridden via local tunable storage.
  const defaultFadeMs = TUNABLES.IMAGE_THUMBNAIL.THUMBHASH_FADE_DURATION;

  // Avoid getComputedStyle reads during scroll-heavy grid updates; placeholders always start fully opaque.
  const dissolveOut = (_node: Element, params: { duration: number }) => ({
    duration: prefersReducedMotion() ? REDUCED_MOTION_FADE_MS : params.duration,
    css: (progress: number) => `opacity: ${progress}`,
  });

  let canvasEl = $state<HTMLCanvasElement>();

  $effect(() => {
    const context = canvasEl?.getContext('2d');
    if (!canvasEl || !context) {
      return;
    }

    const decoded = thumbHashToRGBA(decodeBase64(base64ThumbHash));
    canvasEl.width = decoded.w;
    canvasEl.height = decoded.h;
    const imageData = context.createImageData(decoded.w, decoded.h);
    imageData.data.set(decoded.rgba);
    context.putImageData(imageData, 0, 0);
  });
</script>

<canvas
  bind:this={canvasEl}
  class={extraClass}
  out:dissolveOut={{ duration: fadeOut ? defaultFadeMs : 0 }}
  {...canvasAttrs}
></canvas>
