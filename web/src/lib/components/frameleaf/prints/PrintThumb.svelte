<script lang="ts">
  import type { PrintCrop } from '$lib/frameleaf/prints/api';
  import { paperRatio, thumbBox } from '$lib/frameleaf/prints/prints';

  /** A photo shown the way it will be printed: cropped to the paper's shape, or whole with a border. */
  let {
    src,
    width,
    height,
    paper,
    crop,
    productId,
    size = 72,
  }: {
    src: string;
    width: number;
    height: number;
    paper: { long: number; short: number } | undefined;
    crop: PrintCrop;
    productId: string;
    size?: number;
  } = $props();
  const box = $derived(
    thumbBox(paper ? paperRatio({ width: width || 3, height: height || 2 }, paper, crop.turn) : 1, size),
  );
</script>

<span
  class="pb-print-thumb"
  class:is-canvas={productId === 'canvas'}
  class:is-metal={productId === 'metal'}
  class:is-framed={productId === 'framed'}
  class:is-fit={crop.fit === 'fit'}
  style:width="{box.width}px"
  style:height="{box.height}px"
>
  <img {src} alt="" style:object-position="{crop.x}% {crop.y}%" />
</span>
