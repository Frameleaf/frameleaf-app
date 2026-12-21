<script lang="ts">
  import MemoriesPanel from '$lib/components/frameleaf/MemoriesPanel.svelte';
  import PageShell from '$lib/components/layouts/UserPageLayout.svelte';
  import type { PageData as MemoriesPageData } from './$types';

  const { data }: { data: MemoriesPageData } = $props();
</script>

<PageShell scrollbar>
  <MemoriesPanel loadFailed={data.loadFailed} />
</PageShell>
