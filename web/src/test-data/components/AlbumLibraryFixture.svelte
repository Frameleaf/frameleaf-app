<script lang="ts">
  import type { Snippet } from 'svelte';
  import { albumLibraryFixture } from './album-library-fixture';
  let {
    // eslint-disable-next-line no-useless-assignment
    timelineManager = $bindable(),
    children,
    empty,
    selectAll,
    options,
  }: {
    timelineManager?: unknown;
    children?: Snippet;
    empty?: Snippet;
    selectAll?: string;
    options?: unknown;
  } = $props();
  $effect.pre(() => {
    albumLibraryFixture.selectAll = selectAll;
    albumLibraryFixture.options = options;
  });
  // eslint-disable-next-line no-useless-assignment
  timelineManager = albumLibraryFixture.manager;
</script>

{@render children?.()}
<!-- What the page gives the library to show when it has nothing (FL-1412). -->
{#if empty}<div data-testid="library-empty-slot">{@render empty()}</div>{/if}
