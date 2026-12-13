<script lang="ts">
  /**
   * FL-1082: a looping stand-in for a movement, on the person's own photo (prototype `Motion`). CSS movement only,
   * to show where the real clip goes; it stops under Reduce Motion (create.css).
   */
  import type { CreateMovement } from '$lib/frameleaf/create';

  let { src, movement, paused = false }: { src: string; movement: CreateMovement; paused?: boolean } = $props();
</script>

<span
  class="crt-motion"
  class:is-gentle={movement === 'gentle'}
  class:is-zoom={movement === 'zoom'}
  class:is-natural={movement === 'natural'}
  class:is-cinemagraph={movement === 'cinemagraph'}
  class:is-paused={paused}
>
  <img {src} alt="" draggable="false" />
  {#if movement === 'cinemagraph'}
    <img class="crt-motion-part" {src} alt="" draggable="false" />
  {/if}
</span>
