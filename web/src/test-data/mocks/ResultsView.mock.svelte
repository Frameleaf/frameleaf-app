<script lang="ts">
  import type { Snippet } from 'svelte';

  /** The results grid without its photos: one mark for each, and the page's own empty state when there are none. */
  let { assets, empty }: { assets: { id: string }[]; empty?: Snippet } = $props();
</script>

{#each assets as { id } (id)}
  <span data-testid="result"></span>
{:else}
  {@render empty?.()}
{/each}
