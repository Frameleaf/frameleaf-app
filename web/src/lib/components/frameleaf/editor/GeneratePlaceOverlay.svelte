<script lang="ts">
  /**
   * FL-945: where Move in puts the subject (mock step 3): a box on the photo to drag and size. Keyboard: arrow keys
   * move it, Shift + arrow keys size it.
   */
  import { clampPlacement, screenToPicture, type Placement } from '$lib/frameleaf/generative';
  import { t } from 'svelte-i18n';

  let { place = $bindable(), style = '' }: { place: Placement; style?: string } = $props();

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
  /** Corner markers of the layer: where they land on screen says exactly how the photo is shown. */
  let corners = $state<HTMLElement[]>([]);
  /**
   * A drag on screen in the photo's own fractions. Both ends are mapped through where the layer's corners are on screen,
   * so turns, mirrors, Straighten and the keystone's perspective are all followed, wherever the drag is.
   */
  const local = (from: { x: number; y: number }, to: { x: number; y: number }) => {
    if (corners.length !== 4) {
      return { x: 0, y: 0 };
    }
    const map = screenToPicture(
      corners.map((corner) => {
        const box = corner.getBoundingClientRect();
        return { x: box.left, y: box.top };
      }) as Parameters<typeof screenToPicture>[0],
    );
    if (!map) {
      return { x: 0, y: 0 };
    }
    const start = map(from);
    const end = map(to);
    return { x: end.x - start.x, y: end.y - start.y };
  };
  const move = (event: PointerEvent) => {
    if (drag?.pointer !== event.pointerId) {
      return;
    }
    const { x: dx, y: dy } = local({ x: drag.x, y: drag.y }, { x: event.clientX, y: event.clientY });
    // a point on the photo's vanishing line has no place on it: the last good placement is kept
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) {
      return;
    }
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

<div class="gm-layer" {style}>
  {#each [[0, 0], [100, 0], [100, 100], [0, 100]] as [left, top], index (index)}
    <span class="gm-corner" style:left={`${left}%`} style:top={`${top}%`} bind:this={corners[index]} aria-hidden="true"
    ></span>
  {/each}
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
  .gm-corner {
    position: absolute;
    width: 0;
    height: 0;
    pointer-events: none;
  }
  .gm-box {
    position: absolute;
    border: 2px dashed var(--fl-viewer-text);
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
    padding: var(--fl-space-half) var(--fl-space-2);
    border-radius: 999px;
    background: rgb(0 0 0 / 60%);
    color: var(--fl-viewer-text);
    font-size: 12px;
    pointer-events: none;
  }
  .gm-handle {
    position: absolute;
    right: -12px;
    bottom: -12px;
    width: 24px;
    height: 24px;
    border: 2px solid var(--fl-viewer-text);
    border-radius: 50%;
    background: var(--fl-accent);
    cursor: nwse-resize;
  }
</style>
