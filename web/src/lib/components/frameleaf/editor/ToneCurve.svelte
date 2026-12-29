<script lang="ts">
  /** The Tone Curve (FL-2490): drag its five points, or focus one and use the arrow keys. */
  import { t, type Translations } from 'svelte-i18n';
  import { moveCurve } from '$lib/frameleaf/photo-colour';
  import { CURVE_PRESETS, CURVE_X, curveLevels, sampleCurve, type CurvePoint } from '$lib/frameleaf/raw-develop';

  let { curve, onChange }: { curve?: CurvePoint[]; onChange: (curve: CurvePoint[] | undefined) => void } = $props();

  const POINTS: Translations[] = [
    'frameleaf_editor_param_blacks',
    'frameleaf_develop_curve_shadows',
    'frameleaf_develop_curve_midtones',
    'frameleaf_develop_curve_highlights',
    'frameleaf_editor_param_whites',
  ];
  const PRESETS = [
    ['linear', 'frameleaf_develop_curve_linear'],
    ['soft', 'frameleaf_develop_curve_soft'],
    ['lifted', 'frameleaf_develop_curve_lifted'],
  ] as const;

  let box = $state<HTMLDivElement>();
  /** The point being dragged, and the curve it started on: a drag there and back leaves the curve as it was. */
  let dragged = $state.raw<{ index: number; curve?: CurvePoint[] } | null>(null);
  const levels = $derived(curveLevels(curve));
  const line = $derived(
    Array.from({ length: 65 }, (_, step) => `${(step / 64) * 100},${100 - sampleCurve(curve, step / 64) * 100}`),
  );
  const set = (index: number, value: number, from = curve) => {
    const y = Math.round(Math.max(0, Math.min(1, value)) * 100) / 100;
    if (y !== levels[index]) {
      onChange(
        moveCurve(
          from,
          curveLevels(from).map((level, at) => (at === index ? y : level)),
        ),
      );
    }
  };
  const drag = (event: PointerEvent) => {
    if (dragged !== null && box) {
      const { top, height } = box.getBoundingClientRect();
      set(dragged.index, 1 - (event.clientY - top) / height, dragged.curve);
    }
  };
  const nudge = (event: KeyboardEvent, index: number) => {
    const step = { ArrowUp: 0.01, ArrowRight: 0.01, ArrowDown: -0.01, ArrowLeft: -0.01 }[event.key];
    if (step) {
      event.preventDefault();
      event.stopPropagation();
      set(index, levels[index] + step * (event.shiftKey ? 5 : 1));
    }
  };
</script>

<div class="fl2-curve" bind:this={box} role="group" aria-label={$t('frameleaf_develop_curve_label')}>
  <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
    <path d="M25 0V100M50 0V100M75 0V100M0 25H100M0 50H100M0 75H100M0 100L100 0" />
    <polyline points={line.join(' ')} />
  </svg>
  {#each levels as level, index (index)}
    <button
      type="button"
      role="slider"
      aria-label={$t(POINTS[index])}
      title={$t(POINTS[index])}
      aria-orientation="vertical"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(level * 100)}
      style="left: {index * 25}%; top: {100 - level * 100}%"
      ondblclick={() => set(index, CURVE_X[index])}
      onkeydown={(event) => nudge(event, index)}
      onpointerdown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId);
        dragged = { index, curve };
      }}
      onpointermove={drag}
      onpointerup={() => (dragged = null)}
      onpointercancel={() => (dragged = null)}
    ></button>
  {/each}
</div>
<div class="ed-row">
  {#each PRESETS as [id, label] (id)}
    <button
      type="button"
      class="ed-chip"
      aria-pressed={CURVE_PRESETS[id].every((y, index) => y === levels[index])}
      onclick={() => onChange(moveCurve(undefined, CURVE_PRESETS[id]))}>{$t(label)}</button
    >
  {/each}
</div>
