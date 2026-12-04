<script lang="ts">
  /**
   * FL-828: paints Redact strokes on the stage. It sits in the media layer with the photo's own size
   * and transform, so a pointer's position inside it is already a fraction of the original image —
   * the coordinates Redact strokes use. It only shows where you painted; the hidden look itself
   * comes back from the server preview.
   */
  import { appendPoint, type EditorRedaction, type RedactStroke } from '$lib/frameleaf/redact';
  import { t } from 'svelte-i18n';

  let {
    redactions,
    radius,
    width,
    height,
    style,
    settled = false,
    disabled = false,
    onStroke,
  }: {
    redactions: EditorRedaction[];
    /** Brush radius, a fraction of the original's shorter side. */
    radius: number;
    /** The original's size in pixels (only its shape matters). */
    width: number;
    height: number;
    /** The photo's own box: size and transform, so this layer lines up with it. */
    style: string;
    /** The server preview shows these strokes already: draw only a faint mark of where they are. */
    settled?: boolean;
    disabled?: boolean;
    onStroke: (stroke: RedactStroke) => void;
  } = $props();

  let layer = $state<HTMLDivElement>();
  let live = $state<[number, number][] | null>(null);
  // the one pointer that owns the stroke being painted; others are ignored until it lifts
  let owner: number | null = null;
  const shorter = $derived(Math.min(width, height));

  const at = (event: PointerEvent): [number, number] | null => {
    if (!layer || !layer.offsetWidth || !layer.offsetHeight) {
      return null;
    }
    // offsetX/Y are in this element's own (untransformed) box, whatever the turns and flips
    return [event.offsetX / layer.offsetWidth, event.offsetY / layer.offsetHeight];
  };
  // fractions of each axis, so a step of a third of the radius on the shorter side
  const step = $derived((radius / 3) * (shorter / Math.max(width, height)));

  const down = (event: PointerEvent) => {
    if (disabled || event.button !== 0 || live) {
      return;
    }
    const point = at(event);
    if (!point) {
      return;
    }
    event.preventDefault();
    layer?.setPointerCapture?.(event.pointerId);
    owner = event.pointerId;
    live = appendPoint([], point, step);
  };
  const move = (event: PointerEvent) => {
    if (!live || event.pointerId !== owner) {
      return;
    }
    const point = at(event);
    if (point) {
      live = appendPoint(live, point, step);
    }
  };
  const up = (event: PointerEvent) => {
    if (event.pointerId !== owner) {
      return;
    }
    if (live && live.length > 0) {
      onStroke({ points: live, radius });
    }
    live = null;
    owner = null;
  };
  const cancel = (event: PointerEvent) => {
    if (event.pointerId === owner) {
      live = null;
      owner = null;
    }
  };

  const path = (points: [number, number][]) =>
    points.map(([x, y], index) => `${index === 0 ? 'M' : 'L'}${x * width} ${y * height}`).join(' ') +
    (points.length === 1 ? ` l0.01 0` : '');
</script>

<div
  bind:this={layer}
  class={['ed-redact', !disabled && 'painting', settled && 'settled']}
  {style}
  role="application"
  aria-label={$t('frameleaf_editor_redact_paint_label')}
  onpointerdown={down}
  onpointermove={move}
  onpointerup={up}
  onpointercancel={cancel}
>
  <svg viewBox="0 0 {width} {height}" preserveAspectRatio="none" aria-hidden="true">
    {#each redactions as redaction (redaction.id)}
      {#if redaction.enabled}
        {#each redaction.strokes as stroke, index (index)}
          <path d={path(stroke.points)} stroke-width={stroke.radius * shorter * 2} />
        {/each}
      {/if}
    {/each}
    {#if live}
      <path class="live" d={path(live)} stroke-width={radius * shorter * 2} />
    {/if}
  </svg>
</div>
