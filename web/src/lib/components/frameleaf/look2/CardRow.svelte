<script lang="ts">
  import RowArrows from '$lib/components/frameleaf/look2/RowArrows.svelte';
  import type { Snippet } from 'svelte';

  /** A section of the 2.0 Memories page whose cards run past the edge (FL-2489). */
  let { title, children }: { title: string; children: Snippet } = $props();
  let row = $state<HTMLElement>();
</script>

<section class="fl2-me-section" aria-label={title}>
  <h2>{title}</h2>
  <div class="fl2-arrow-row">
    <div class="fl2-me-row" bind:this={row}>{@render children()}</div>
    <RowArrows {row} />
  </div>
</section>
