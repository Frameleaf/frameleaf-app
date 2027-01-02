<script lang="ts">
  import DesignView from '$lib/components/frameleaf/prints/designer/DesignView.svelte';
  import { placeName } from '$lib/components/frameleaf/prints/designer/side-names';
  import { t } from '$lib/frameleaf/american';
  import { LINE_HEIGHT, shapePath, type DesignElement } from '$lib/frameleaf/prints/design';
  import type { DesignEditor } from '$lib/frameleaf/prints/design.svelte';
  import type { PrintPhoto } from '$lib/frameleaf/prints/photos';

  /**
   * The side being designed (FL-2552): every photo and every line of words is a button over the drawing, to drag or to
   * move with the arrow keys; the corner of words, or of a photo on clothing, resizes it.
   */
  let { editor, photos }: { editor: DesignEditor; photos: Record<string, PrintPhoto | undefined> } = $props();

  /** One press of an arrow key, in pixels. */
  const NUDGE = 6;
  /** A letter is about this share of the size wide; only the frame round the words needs it. */
  const LETTER = { sans: 0.58, serif: 0.56, script: 0.44 };
  let width = $state(0);
  let height = $state(0);
  let drag: { x: number; y: number; resize: boolean } | undefined;

  const area = $derived(editor.area);
  const shape = $derived(area.widthMm / area.heightMm);

  function frameOf(element: DesignElement) {
    if (element.t === 'image') {
      return element.box;
    }
    const lines = element.text.split('\n');
    const longest = Math.max(1, ...lines.map((line) => line.length));
    const wide = Math.max(0.08, (longest * LETTER[element.font] * element.size) / shape);
    const tall = lines.length * LINE_HEIGHT * element.size;
    return [element.x - wide / 2, element.y - tall / 2, wide, tall];
  }
  /** The part of it on the side: long words must not cover the tools beside it. */
  function onSide(element: DesignElement) {
    const [x, y, wide, tall] = frameOf(element);
    const [left, top] = [Math.max(0, x), Math.max(0, y)];
    return [left, top, Math.min(1, x + wide) - left, Math.min(1, y + tall) - top];
  }
  const photoOf = (element: DesignElement | undefined) =>
    element?.t === 'image' && element.assetId ? photos[element.assetId] : undefined;
  function nameOf(element: DesignElement) {
    const name =
      element.t === 'text'
        ? element.text
        : element.assetId
          ? (photoOf(element)?.name ?? $t('frameleaf_prints_design_photo'))
          : $t('frameleaf_prints_design_empty');
    const place = placeName($t, element, editor.side);
    return place ? $t('frameleaf_prints_design_place', { values: { name, place } }) : name;
  }

  function grab(event: PointerEvent, index: number, resize = false) {
    if (event.button !== 0) {
      return;
    }
    event.stopPropagation();
    if (editor.index !== index) {
      editor.select(index);
    }
    (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
    drag = { x: event.clientX, y: event.clientY, resize };
  }
  function pull(event: PointerEvent) {
    const { element } = editor;
    if (!drag || !element || !width) {
      return;
    }
    event.stopPropagation();
    const [x, y] = [(event.clientX - drag.x) / width, (event.clientY - drag.y) / height];
    drag = { ...drag, x: event.clientX, y: event.clientY };
    if (!drag.resize) {
      editor.move(x, y, photoOf(element), 'drag');
    } else if (element.t === 'image') {
      editor.resize(element.box[2] + x * 2, 'drag');
    } else {
      const tall = frameOf(element)[3];
      editor.resize(element.size * (1 + (y * 2) / tall), 'drag');
    }
  }
  function drop() {
    drag = undefined;
    editor.settle();
  }
  function onkeydown(event: KeyboardEvent) {
    const by = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
    if (by) {
      event.preventDefault();
      editor.move(
        (by[0] * NUDGE) / (width || 600),
        (by[1] * NUDGE) / (height || 600),
        photoOf(editor.element),
        'nudge',
      );
    } else if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault();
      const at = editor.index;
      editor.remove();
      // this button now stands for what came after it
      if (editor.index === -1 && at < editor.side.elements.length) {
        editor.select(at);
      }
    }
  }
</script>

<div class="pb-stage">
  <div class="pb-stage-side" style:--pb-shape={shape} bind:clientWidth={width} bind:clientHeight={height}>
    <DesignView
      side={editor.side}
      {area}
      {photos}
      productId={editor.product.id}
      empty={$t('frameleaf_prints_design_add_photo')}
    />
    <svg class="pb-stage-guides" viewBox="0 0 {area.widthMm} {area.heightMm}" aria-hidden="true">
      {#if area.safeMm > 0 && !editor.free}
        {@const { safeMm: safe, widthMm, heightMm } = area}
        {@const line = shapePath(area.shape, safe, safe, widthMm - safe * 2, heightMm - safe * 2)}
        <path class="is-under" d={line} /><path class="is-safe" d={line} />
      {/if}
      {#if editor.side.areaId === 'page'}
        <path class="is-fold" d="M{area.widthMm / 2} 0v{area.heightMm}" />
      {/if}
    </svg>
    {#each editor.side.elements as element, index (index)}
      {@const [x, y, w, h] = onSide(element)}
      {@const on = editor.index === index}
      <button
        type="button"
        class="pb-stage-item"
        class:is-on={on}
        aria-pressed={on}
        aria-label={nameOf(element)}
        style:left="{x * 100}%"
        style:top="{y * 100}%"
        style:width="{w * 100}%"
        style:height="{h * 100}%"
        onfocus={() => editor.index !== index && editor.select(index)}
        onpointerdown={(event) => grab(event, index)}
        onpointermove={pull}
        onpointerup={drop}
        onpointercancel={drop}
        {onkeydown}
      >
        {#if on && (editor.free || element.t === 'text')}
          <span
            class="pb-stage-corner"
            role="presentation"
            onpointerdown={(event) => grab(event, index, true)}
            onpointermove={pull}
            onpointerup={drop}
            onpointercancel={drop}
          ></span>
        {/if}
      </button>
    {/each}
  </div>
</div>
