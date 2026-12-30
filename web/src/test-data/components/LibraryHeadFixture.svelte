<script lang="ts">
  import LibraryView from '$lib/components/frameleaf/LibraryView.svelte';
  import type { ComponentProps } from 'svelte';

  let props: ComponentProps<typeof LibraryView> = $props();
</script>

<!-- A page whose own head takes the row above the photos into itself, as an album's does (FL-2499). -->
<LibraryView {...props} headHoldsRow>
  {#snippet children(head)}
    <div data-testid="head" data-bar={!!head?.bar}>
      {@render head?.tools?.()}
    </div>
  {/snippet}
</LibraryView>
