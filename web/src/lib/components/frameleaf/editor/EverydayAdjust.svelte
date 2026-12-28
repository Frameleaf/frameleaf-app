<script lang="ts">
  /**
   * Adjust in Frameleaf 2.0's Everyday view (FL-2490): four sliders, and everything else one press away. The button
   * says how many of the hidden settings are changed, so nothing works on the photo unseen.
   */
  import type { Snippet } from 'svelte';
  import { t } from 'svelte-i18n';
  import EditorSlider from '$lib/components/frameleaf/editor/EditorSlider.svelte';
  import { DEVELOP_PARAMS, formatParam, type DevelopValues } from '$lib/frameleaf/develop';

  let {
    values,
    alsoChanged = 0,
    onChange,
    children,
  }: {
    values: DevelopValues;
    /** Changed settings the sliders do not cover, such as a curve. */
    alsoChanged?: number;
    onChange: (patch: Partial<DevelopValues>) => void;
    /** Every group, shown in place of the four sliders. */
    children: Snippet;
  } = $props();

  const KEYS = new Set<string>(['exposure', 'contrast', 'temperature', 'saturation']);
  let more = $state(false);
  const hidden = $derived(
    alsoChanged + DEVELOP_PARAMS.filter((spec) => !KEYS.has(spec.id) && values[spec.id] !== spec.default).length,
  );
</script>

{#if more}
  {@render children()}
{:else}
  {#each DEVELOP_PARAMS.filter(({ id }) => KEYS.has(id)) as spec (spec.id)}
    <EditorSlider
      id={spec.id}
      label={$t(spec.label)}
      value={values[spec.id]}
      min={spec.min}
      max={spec.max}
      step={spec.step}
      defaultValue={spec.default}
      format={(value) => formatParam(spec, value)}
      onChange={(value) => onChange({ [spec.id]: value })}
    />
  {/each}
{/if}
<button type="button" class="ed-text-button" aria-expanded={more} onclick={() => (more = !more)}>
  {#if more}
    {$t('frameleaf_edit2_fewer')}
  {:else if hidden > 0}
    {$t('frameleaf_edit2_more_changed', { values: { count: hidden } })}
  {:else}
    {$t('frameleaf_edit2_more')}
  {/if}
</button>
