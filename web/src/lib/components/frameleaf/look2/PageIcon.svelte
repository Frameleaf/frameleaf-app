<script lang="ts">
  import { PAGE_ICONS, type PageIconName } from '$lib/frameleaf/page-icons';

  interface Props {
    name: PageIconName;
    size?: string | number;
    /** Everything in the color of the text, for an album that has a color of its own. */
    plain?: boolean;
    class?: string;
  }
  let { name, size = '24', plain = false, class: className = '' }: Props = $props();
</script>

<!-- One of our own page icons (FL-2554). Decorative: the page's name is always beside it or on its link. -->
<svg width={size} height={size} viewBox="0 0 24 24" class="fl2-page-icon {className}" class:plain aria-hidden="true">
  {#each PAGE_ICONS[name] as [part, d] (d)}
    <path class={part} {d} />
  {/each}
</svg>

<style>
  path {
    fill: none;
    stroke: currentColor;
    stroke-width: 1.7;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
  .p,
  .z {
    fill: var(--fl-accent);
    stroke: none;
  }
  .plain :is(.p, .z),
  :global([aria-current='page']) :is(.b, .z) {
    fill: currentColor;
  }
  :global([aria-current='page']) .l {
    stroke: var(--fl2-icon-cut, var(--fl-accent));
  }
  :global([aria-current='page']) .p {
    fill: var(--fl2-icon-cut, var(--fl-accent));
  }
</style>
