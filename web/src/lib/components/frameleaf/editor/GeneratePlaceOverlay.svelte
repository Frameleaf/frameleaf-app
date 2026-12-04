<script lang="ts">
  /**
   * FL-945: where Move in puts the subject (mock step 3): a box on the photo to drag and size. Keyboard: arrow keys
   * move it, Shift + arrow keys size it.
   */
  import { clampPlacement, type Placement } from '$lib/frameleaf/generative';
  import { t } from 'svelte-i18n';

  let { place = $bindable(), style = '' }: { place: Placement; style?: string } = $props();

  let layer = $state<HTMLElement>();
  let drag: { x: number; y: number; start: Placement; resize: boolean; pointer: number } | null = null;

  const down = (event: PointerEvent, resize: boolean) => {
    event.stopPropagation();
    if (drag) {
      return;
    }
    drag = { x: event.clientX, y: event.clientY, start: place, resize, pointer: event.pointerId };
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  };
  const up = (event: PointerEvent) => {
    if (drag?.pointer === event.pointerId) {
      drag = null;
    }
  };
  /**
   * A movement on screen in the photo's own fractions: the layer turns and mirrors with the photo, and the photo itself
   * turns and scales with Straighten. A movement needs only the linear part of every transform on the way up, so
   * transform origins and offsets drop out.
   */
  const local = (dx: number, dy: number) => {
    if (!layer?.offsetWidth || !layer.offsetHeight) {
      return { x: 0, y: 0 };
    }
    let matrix = new DOMMatrix();
    for (let element: Element | null = layer; element; element = element.parentElement) {
      const transform = getComputedStyle(element).transform;
      if (transform && transform !== 'none') {
        matrix = new DOMMatrix(transform).multiply(matrix);
      }
    }
    const inverse = matrix.inverse();
    const to = inverse.transformPoint({ x: dx, y: dy });
    const from = inverse.transformPoint({ x: 0, y: 0 });
    return { x: (to.x - from.x) / layer.offsetWidth, y: (to.y - from.y) / layer.offsetHeight };
  };
  const move = (event: PointerEvent) => {
    if (drag?.pointer !== event.pointerId) {
      return;
    }
    const { x: dx, y: dy } = local(event.clientX - drag.x, event.clientY - drag.y);
    const { start } = drag;
    place = clampPlacement(
      drag.resize ? { ...start, w: start.w + dx, h: start.h + dy } : { ...start, x: start.x + dx, y: start.y + dy },
    );
  };
  const key = (event: KeyboardEvent) => {
    const dx = { ArrowRight: 0.02, ArrowLeft: -0.02 }[event.key] ?? 0;
    const dy = { ArrowDown: 0.02, ArrowUp: -0.02 }[event.key] ?? 0;
    if (!dx && !dy) {
      return;
    }
    event.preventDefault();
    place = clampPlacement(
      event.shiftKey ? { ...place, w: place.w + dx, h: place.h + dy } : { ...place, x: place.x + dx, y: place.y + dy },
    );
  };
</script>

<div class="gm-layer" {style} bind:this={layer}>
  <div
    class="gm-box"
    role="button"
    tabindex="0"
    aria-label={$t('frameleaf_generate_move_box')}
    aria-roledescription={$t('frameleaf_generate_move_box_role')}
    style:left={`${place.x * 100}%`}
    style:top={`${place.y * 100}%`}
    style:width={`${place.w * 100}%`}
    style:height={`${place.h * 100}%`}
    onpointerdown={(event) => down(event, false)}
    onpointermove={move}
    onpointerup={up}
    onpointercancel={up}
    onlostpointercapture={up}
    onkeydown={key}
  >
    <span class="gm-label">{$t('frameleaf_generate_move_box')}</span>
    <span
      class="gm-handle"
      aria-hidden="true"
      onpointerdown={(event) => down(event, true)}
      onpointermove={move}
      onpointerup={up}
      onpointercancel={up}
      onlostpointercapture={up}
    ></span>
  </div>
</div>

<style>
  .gm-layer {
    /* centred like the photo, whose size and transform it is given */
    position: absolute;
    left: 50%;
    top: 50%;
  }
  .gm-box {
    position: absolute;
    border: 2px dashed #fff;
    border-radius: 6px;
    background: rgb(255 255 255 / 12%);
    box-shadow: 0 0 0 1px rgb(0 0 0 / 45%);
    cursor: move;
    touch-action: none;
  }
  .gm-box:focus-visible {
    outline: 3px solid var(--fl-accent);
    outline-offset: 2px;
  }
  .gm-label {
    position: absolute;
    left: 8px;
    top: 8px;
    padding: 2px 8px;
    border-radius: 999px;
    background: rgb(0 0 0 / 60%);
    color: #fff;
    font-size: 12px;
    pointer-events: none;
  }
  .gm-handle {
    position: absolute;
    right: -12px;
    bottom: -12px;
    width: 24px;
    height: 24px;
    border: 2px solid #fff;
    border-radius: 50%;
    background: var(--fl-accent);
    cursor: nwse-resize;
  }
</style>
