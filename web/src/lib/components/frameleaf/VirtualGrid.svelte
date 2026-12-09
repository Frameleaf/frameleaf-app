<script lang="ts" generics="T">
  import type { Snippet } from 'svelte';
  import { VirtualGridWindow } from '$lib/frameleaf/virtual-grid.svelte';

  interface Props {
    items: readonly T[];
    key: (item: T) => string | number;
    class?: string;
    threshold?: number;
    overscanRows?: number;
    children: Snippet<[{ item: T; index: number }]>;
  }

  let { items, key, class: className = '', threshold = 60, overscanRows = 3, children }: Props = $props();

  let element = $state<HTMLElement>();
  const gridWindow = new VirtualGridWindow(() => items.length, {
    threshold: (() => threshold)(),
    overscanRows: (() => overscanRows)(),
  });
  const shown = $derived(gridWindow.slice(items));

  $effect(() => gridWindow.observe(element));
</script>

<div
  class={className}
  class:fl-virtual-grid-windowed={gridWindow.height > 0}
  style:padding-top={gridWindow.before > 0 ? `${gridWindow.before}px` : undefined}
  style:min-height={gridWindow.height > 0 ? `${gridWindow.height}px` : undefined}
  bind:this={element}
>
  {#each shown as item, offset (key(item))}
    {@render children({ item, index: gridWindow.start + offset })}
  {/each}
</div>

<style>
  .fl-virtual-grid-windowed {
    box-sizing: border-box;
    align-content: start;
  }
</style>
