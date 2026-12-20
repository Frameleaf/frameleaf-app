<script lang="ts">
  import SharedLinkView from '$lib/components/pages/SharedLinkPage.svelte';
  import type { PageData as SharePageData } from './$types';

  const { data: shareData }: { data: SharePageData } = $props();
</script>

<SharedLinkView data={shareData} />
