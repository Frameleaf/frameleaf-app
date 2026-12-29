<script lang="ts">
  import type { PrintCrop } from '$lib/frameleaf/prints/api';
  import { cropFrame, dragCrop, nudgeCrop, paperRatio } from '$lib/frameleaf/prints/prints';
  import { t } from '$lib/frameleaf/american';

  /**
   * Where the paper sits on the photo (mock `CropFrame`). Fill: a frame the paper's shape that can be
   * dragged, or moved with the arrow keys. Fit: the whole photo on the paper, with a white border.
   */
  let {
    src,
    alt,
    width,
    height,
    paper,
    crop,
    onChange,
  }: {
    src: string;
    alt: string;
    width: number;
    height: number;
    paper: { long: number; short: number };
    crop: PrintCrop;
    onChange: (change: Partial<PrintCrop>) => void;
  } = $props();

  let box = $state<HTMLDivElement>();
  const photo = $derived({ width: width || 3, height: height || 2 });
  const frame = $derived(cropFrame(photo, paper, crop));

  function drag(event: PointerEvent) {
    if (!box || event.button !== 0) {
      return;
    }
    event.preventDefault();
    const rect = box.getBoundingClientRect();
    const start = { x: crop.x, y: crop.y, clientX: event.clientX, clientY: event.clientY };
    const current = frame;
    const move = (moveEvent: PointerEvent) =>
      onChange(
        dragCrop(
          current,
          start,
          ((moveEvent.clientX - start.clientX) / rect.width) * 100,
          ((moveEvent.clientY - start.clientY) / rect.height) * 100,
        ),
      );
    const up = () => {
      removeEventListener('pointermove', move);
      removeEventListener('pointerup', up);
    };
    addEventListener('pointermove', move);
    addEventListener('pointerup', up);
  }

  function nudge(event: KeyboardEvent) {
    const next = nudgeCrop(event.key, crop);
    if (next) {
      event.preventDefault();
      onChange(next);
    }
  }
</script>

{#if crop.fit === 'fit'}
  <div class="pb-crop is-fit">
    <div class="pb-paper" style:aspect-ratio={String(paperRatio(photo, paper, crop.turn))}>
      <img {src} {alt} />
    </div>
    <p class="pb-muted">{$t('frameleaf_prints_crop_fit_hint')}</p>
  </div>
{:else}
  <div class="pb-crop">
    <div class="pb-crop-photo" bind:this={box} style:aspect-ratio={String(frame.photoRatio)}>
      <img {src} {alt} draggable="false" />
      <div
        class="pb-crop-frame"
        role="slider"
        tabindex="0"
        aria-label={$t('frameleaf_prints_crop_position')}
        aria-valuenow={Math.round(frame.width < 100 ? crop.x : crop.y)}
        aria-valuemin={0}
        aria-valuemax={100}
        style:left="{frame.left}%"
        style:top="{frame.top}%"
        style:width="{frame.width}%"
        style:height="{frame.height}%"
        onpointerdown={drag}
        onkeydown={nudge}
      >
        <i></i>
        <i></i>
      </div>
    </div>
    <p class="pb-muted">{$t('frameleaf_prints_crop_fill_hint')}</p>
  </div>
{/if}
