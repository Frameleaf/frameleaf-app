<script lang="ts">
  import { invalidateAll } from '$app/navigation';
  import PlacesPanel from '$lib/components/frameleaf/PlacesPanel.svelte';
  import PlaceViewer from '$lib/components/frameleaf/PlaceViewer.svelte';
  import PlacesRestoringNotice from '$lib/components/frameleaf/PlacesRestoringNotice.svelte';
  import SurfaceTheme from '$lib/components/frameleaf/Theme.svelte';
  import PageShell from '$lib/components/layouts/UserPageLayout.svelte';
  import { look } from '$lib/frameleaf/look.svelte';
  import { Theme as UiTheme, themeManager } from '@frameleaf/ui';
  import type { PageData as PlacesPageData } from './$types';

  const { data }: { data: PlacesPageData } = $props();

  const surfaceTheme = $derived(themeManager.value === UiTheme.Dark ? 'dark' : 'light');

  const cityCountLookup = $derived.by(() => {
    const map = new Map<string, number>();
    for (const entry of data.counts) {
      map.set(entry.city, entry.count);
    }
    return map;
  });

  let viewer = $state<ReturnType<typeof PlaceViewer>>();
  /** 2.0 only, so the classic look never downloads it. */
  const places2 = $derived(look.isV2 ? import('$lib/components/frameleaf/look2/PlacesPage.svelte') : undefined);
  // Each look loads its own things; a change of look on this page loads the other's.
  $effect(() => {
    if (look.isV2 !== data.look2) {
      void invalidateAll();
    }
  });

  let isRetrying = $state(false);

  async function retryLoad(): Promise<void> {
    isRetrying = true;
    try {
      await invalidateAll();
    } finally {
      isRetrying = false;
    }
  }
</script>

{#if places2}
  <!-- Advanced fills the page: its list and its map scroll by themselves. -->
  <PageShell fill={look.isAdvanced}>
    <div class="contents [&>.frameleaf]:h-full">
      <SurfaceTheme theme={surfaceTheme}>
        {#await places2 then { default: PlacesPage }}
          <PlacesPage onOpenAsset={(id, ids) => viewer?.open(id, ids)} />
        {/await}
      </SurfaceTheme>
    </div>
  </PageShell>
  <PlaceViewer bind:this={viewer} />
{:else}
  <PageShell>
    <SurfaceTheme theme={surfaceTheme}>
      <PlacesRestoringNotice />
      <PlacesPanel
        places={data.items}
        counts={cityCountLookup}
        landmarks={data.landmarks}
        unplaced={data.unplaced}
        failed={data.failed}
        onRetry={retryLoad}
        retrying={isRetrying}
      />
    </SurfaceTheme>
  </PageShell>
{/if}
