<script lang="ts">
  import { cleanClass } from '$lib';
  import type { ClassValue } from 'svelte/elements';

  type LoadingDotsProps = {
    class?: ClassValue;
  };

  const DOT_DELAYS = ['0s', '0.25s', '0.5s'] as const;

  let { class: extraClass }: LoadingDotsProps = $props();
</script>

<div class={cleanClass('dots-gate inline-flex items-center gap-1', extraClass)}>
  {#each DOT_DELAYS as delay (delay)}
    <span
      class="dot-pulse block size-1.5 rounded-full bg-white shadow-[0_0_3px_rgba(0,0,0,0.6)]"
      style:--dot-delay={delay}
    ></span>
  {/each}
</div>

<style>
  .dots-gate {
    visibility: hidden;
    animation: dots-appear 0s linear 400ms forwards;
  }

  .dot-pulse {
    animation: dot-wave 1.6s var(--dot-delay, 0s) ease-in-out infinite;
  }

  @keyframes dots-appear {
    to {
      visibility: visible;
    }
  }

  @keyframes dot-wave {
    0%,
    80%,
    100% {
      opacity: 0.3;
      transform: scale(0.8);
    }

    40% {
      opacity: 1;
      transform: scale(1.15);
    }
  }
</style>
