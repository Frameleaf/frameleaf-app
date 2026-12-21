<script lang="ts">
  import SharedLinksPanel from '$lib/components/frameleaf/SharedLinkList.svelte';
  import PageShell from '$lib/components/layouts/UserPageLayout.svelte';
  import type { Snippet } from 'svelte';

  const { children }: { children?: Snippet } = $props();
</script>

<PageShell>
  <SharedLinksPanel />
  {@render children?.()}
</PageShell>
