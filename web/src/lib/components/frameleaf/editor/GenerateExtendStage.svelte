<script lang="ts">
  /**
   * FL-945: Extend on the stage (mock `ExtendStage`): the new shape around the photo, the space to be filled shown
   * hatched. Drag the photo, or use the arrow keys, to choose where the new space goes along the axis that grows.
   */
  import type { ExtendBox } from '$lib/frameleaf/generative';
  import { t } from 'svelte-i18n';

  let {
    src,
    alt,
    box,
    aspect,
    offset = $bindable(0),
  }: { src: string; alt: string; box: ExtendBox; aspect: number; offset: number } = $props();

  let canvas = $state<HTMLElement>();
  let drag: { start: number; offset: number; span: number; pointer: number } | null = null;
  const sides = $derived(box.grows === 'sides');
  const free = $derived(sides ? 1 - box.w : 1 - box.h);

  const down = (event: PointerEvent) => {
    if (!canvas || free <= 0 || drag) {
      return;
    }
    const rect = canvas.getBoundingClientRect();
    drag = {
      start: sides ? event.clientX : event.clientY,
      offset,
      span: (sides ? rect.width : rect.height) * free,
      pointer: event.pointerId,
    };
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  };
  const move = (event: PointerEvent) => {
    if (drag?.pointer !== event.pointerId || drag.span <= 0) {
      return;
    }
    const delta = ((sides ? event.clientX : event.clientY) - drag.start) / (drag.span / 2);
    offset = Math.max(-1, Math.min(1, drag.offset + delta));
  };
  const up = (event: PointerEvent) => {
    if (drag?.pointer === event.pointerId) {
      drag = null;
    }
  };
  const key = (event: KeyboardEvent) => {
    const step =
      (event.shiftKey ? 0.25 : 0.05) * ({ ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key] ?? 0);
    if (step) {
      event.preventDefault();
      offset = Math.max(-1, Math.min(1, offset + step));
    } else if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      offset = event.key === 'Home' ? -1 : 1;
    }
  };
</script>

<div class="gx-stage">
  <div
    class="gx-canvas"
    style:aspect-ratio={aspect}
    style:width={`min(100cqw, calc(100cqh * ${aspect}))`}
    bind:this={canvas}
  >
    <div
      class="gx-photo"
      role="slider"
      tabindex="0"
      aria-label={$t('frameleaf_generate_extend_position')}
      aria-valuemin={-100}
      aria-valuemax={100}
      aria-valuenow={Math.round(offset * 100)}
      aria-orientation={sides ? 'horizontal' : 'vertical'}
      style:left={`${box.x * 100}%`}
      style:top={`${box.y * 100}%`}
      style:width={`${box.w * 100}%`}
      style:height={`${box.h * 100}%`}
      onpointerdown={down}
      onpointermove={move}
      onpointerup={up}
      onpointercancel={up}
      onlostpointercapture={up}
      onkeydown={key}
    >
      <img {src} {alt} draggable="false" />
    </div>
  </div>
</div>

<style>
  .gx-stage {
    position: absolute;
    inset: var(--fl-space-6, 24px);
    display: grid;
    place-items: center;
    container-type: size;
  }
  .gx-canvas {
    position: relative;
    background: repeating-linear-gradient(-45deg, rgb(255 255 255 / 6%) 0 8px, rgb(255 255 255 / 12%) 8px 16px);
    outline: 1px dashed rgb(255 255 255 / 50%);
  }
  .gx-photo {
    position: absolute;
    cursor: grab;
    touch-action: none;
    outline: 2px solid var(--fl-accent);
  }
  .gx-photo:focus-visible {
    outline-width: 3px;
    outline-offset: 2px;
  }
  .gx-photo img {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: fill;
    pointer-events: none;
  }
</style>
