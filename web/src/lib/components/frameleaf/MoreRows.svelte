<script lang="ts" module>
  import { canRevealNearby } from '$lib/frameleaf/reveal-near';

  /** Rows a long list draws at a time. Without IntersectionObserver nothing would ask for more, so it draws all. */
  export const rowPage = () => (canRevealNearby() ? 100 : Infinity);
</script>

<script lang="ts">
  import { createNearbyReveal } from '$lib/frameleaf/reveal-near';
  import { onDestroy } from 'svelte';

  /**
   * The end of what a long list has drawn: `onNear` is called once, when it is scrolled near, to draw more.
   * Key it by the number of rows drawn, so each page ends in a new one.
   */
  let { onNear, tag = 'li' }: { onNear: () => void; tag?: 'li' | 'span' } = $props();

  const nearby = createNearbyReveal(() => onNear());
  const watch = nearby.watch;
  onDestroy(() => nearby.disconnect());
</script>

<svelte:element this={tag} class="more" aria-hidden="true" use:watch={'more'}></svelte:element>

<style>
  .more {
    display: block;
    min-height: 1px;
  }
</style>
