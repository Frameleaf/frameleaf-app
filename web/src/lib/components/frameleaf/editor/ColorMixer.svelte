<script lang="ts">
  /** The Color Mixer (FL-2490): choose one color of the photo, then change its hue, saturation and luminance. */
  import { t } from 'svelte-i18n';
  import EditorSlider from '$lib/components/frameleaf/editor/EditorSlider.svelte';
  import { changeMix, COLOUR_BANDS, MIX_KEYS, type ColourMix } from '$lib/frameleaf/photo-colour';
  import { rovingFocus } from '$lib/frameleaf/roving-focus';

  let { hsl, onChange }: { hsl?: ColourMix[]; onChange: (hsl: ColourMix[] | undefined) => void } = $props();

  const LABELS = {
    hue: 'frameleaf_edit2_hue',
    saturation: 'frameleaf_editor_param_saturation',
    luminance: 'frameleaf_edit2_luminance',
  } as const;
  let band = $state(0);
  const changed = (index: number) => {
    const { hue, saturation, luminance } = hsl?.[index] ?? {};
    return !!(hue || saturation || luminance);
  };
</script>

<div class="fl2-mixer" role="radiogroup" use:rovingFocus aria-label={$t('frameleaf_edit2_mixer_channel')}>
  {#each COLOUR_BANDS as item, index (item.id)}
    <button
      type="button"
      role="radio"
      aria-checked={band === index}
      aria-label={$t(item.label)}
      title={$t(item.label)}
      class:changed={changed(index)}
      style="--band: {item.hue}"
      onclick={() => (band = index)}
    ></button>
  {/each}
</div>
<h3>{$t(COLOUR_BANDS[band].label)}</h3>
{#each MIX_KEYS as key (key)}
  <EditorSlider
    id="mix-{key}"
    label={$t(LABELS[key])}
    value={hsl?.[band]?.[key] ?? 0}
    min={-100}
    max={100}
    format={(value) => (value > 0 ? `+${value}` : String(value))}
    onChange={(value) => onChange(changeMix(hsl, band, { [key]: value }))}
  />
{/each}
