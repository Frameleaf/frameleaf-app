<script lang="ts">
  import { motionFade, prefersReducedMotion } from '$lib/frameleaf/motion';
  import { DURATION } from '$lib/frameleaf/tokens';
  import { onMount } from 'svelte';
  import { cubicOut } from 'svelte/easing';
  import { Tween } from 'svelte/motion';

  const SHOW_DELAY_MS = 100;
  const TARGET_PERCENT = 90;

  let visible = $state(false);
  const progress = new Tween(0, { duration: 1000, easing: cubicOut });

  onMount(() => {
    const timerId = setTimeout(() => {
      visible = true;
      void progress.set(TARGET_PERCENT, prefersReducedMotion() ? { duration: 0 } : undefined);
    }, SHOW_DELAY_MS);

    return () => clearTimeout(timerId);
  });
</script>

{#if visible}
  <div class="fl-nav-progress" aria-hidden="true" out:motionFade|global={{ duration: DURATION.fade }}>
    <span style:width={`${progress.current}%`}></span>
  </div>
{/if}

<style>
  .fl-nav-progress {
    position: fixed;
    inset-block-start: 0;
    inset-inline: 0;
    z-index: var(--fl-z-toast);
    height: 2px;
    pointer-events: none;
  }

  span {
    display: block;
    height: 100%;
    background: var(--fl-accent);
    border-start-end-radius: var(--fl-radius-pill);
    border-end-end-radius: var(--fl-radius-pill);
  }
</style>
