<script lang="ts">
  /** The Frameleaf symbol beside words, in the look that is on. Without a size, the styles around it set one. */
  import symbolUrl from '$lib/assets/frameleaf/frameleaf-symbol.svg?url';
  import Look2Logo from '$lib/components/frameleaf/look2/Look2Logo.svelte';
  import { look } from '$lib/frameleaf/look.svelte';

  const { size }: { size?: number } = $props();
</script>

{#if look.isV2}
  <span class="symbol" style:width="{size ?? 42}px" aria-hidden="true"><Look2Logo symbolOnly /></span>
{:else}
  <img src={symbolUrl} alt="" width={size} height={size} />
{/if}

<style>
  .symbol {
    display: grid;
    flex: none;
  }
  /* Its own size and colour, whatever the 2.0 styles of the page say about the logo, or before they are there. */
  .symbol > :global(svg.fl2-logo) {
    width: 100% !important;
    height: auto;
    fill: var(--fl-brand-leaf);
  }
</style>
