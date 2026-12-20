<script lang="ts">
  import { cleanClass } from '$lib';
  import type { ClassValue } from 'svelte/elements';

  type AlphaBackgroundProps = {
    class?: ClassValue;
  };

  let { class: extraClass }: AlphaBackgroundProps = $props();
</script>

<div class={cleanClass('absolute inset-0 size-full bg-gray-300 dark:bg-gray-700', extraClass)}></div>
