<script lang="ts">
  import type { Snippet } from 'svelte';

  let { title, children }: { title?: string; children?: Snippet } = $props();
</script>

<div data-testid="page-title">{title}</div>
{@render children?.()}
