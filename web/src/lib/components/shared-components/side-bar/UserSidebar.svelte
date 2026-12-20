<script lang="ts">
  import LibraryRail from '$lib/components/frameleaf/LibraryRail.svelte';
  import type { Snippet } from 'svelte';

  interface Props {
    /** Optional content inserted below primary navigation inside the library rail. */
    children?: Snippet;
  }

  const { children }: Props = $props();
</script>

<LibraryRail>
  {@render children?.()}
</LibraryRail>
