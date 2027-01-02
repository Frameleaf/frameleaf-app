<script lang="ts">
  import type { Translations } from 'svelte-i18n';
  import { t } from '$lib/frameleaf/american';
  import { INK } from '$lib/frameleaf/prints/design';

  /** The printed colours to choose from, by name. */
  let {
    label,
    colors,
    value,
    onChange,
  }: { label: string; colors: string[]; value: string | null; onChange: (color: string) => void } = $props();

  // fl-tokens-allow: printed inks and papers, the same in every theme
  const NAMES: Record<string, string> = {
    '#ffffff': 'white',
    [INK]: 'black',
    '#157b40': 'green',
    '#b3261e': 'red',
    '#1f4e9c': 'blue',
    '#c98a00': 'gold',
    '#f4efe4': 'cream',
    '#e6eee6': 'sage',
    '#dde8f2': 'sky',
    '#f6dfdc': 'rose',
  };
</script>

<div class="pb-colors" role="radiogroup" aria-label={label}>
  {#each colors as color (color)}
    <button
      type="button"
      role="radio"
      aria-checked={value === color}
      aria-label={$t(`frameleaf_prints_design_color_${NAMES[color]}` as Translations)}
      style:background={color}
      onclick={() => onChange(color)}
    ></button>
  {/each}
</div>
