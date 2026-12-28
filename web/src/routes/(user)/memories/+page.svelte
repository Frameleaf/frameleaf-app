<script lang="ts">
  import MemoriesPanel from '$lib/components/frameleaf/MemoriesPanel.svelte';
  import SurfaceTheme from '$lib/components/frameleaf/Theme.svelte';
  import PageShell from '$lib/components/layouts/UserPageLayout.svelte';
  import { look } from '$lib/frameleaf/look.svelte';
  import { Theme as UiTheme, themeManager } from '@frameleaf/ui';
  import type { PageData as MemoriesPageData } from './$types';

  const { data }: { data: MemoriesPageData } = $props();

  /** 2.0 only, so the classic look never downloads it. */
  const memories2 = $derived(look.isV2 ? import('$lib/components/frameleaf/look2/MemoriesPage.svelte') : undefined);
</script>

<PageShell scrollbar>
  {#if memories2}
    <SurfaceTheme theme={themeManager.value === UiTheme.Dark ? 'dark' : 'light'}>
      {#await memories2 then { default: MemoriesPage }}
        <MemoriesPage loadFailed={data.loadFailed} />
      {/await}
    </SurfaceTheme>
  {:else}
    <MemoriesPanel loadFailed={data.loadFailed} />
  {/if}
</PageShell>
