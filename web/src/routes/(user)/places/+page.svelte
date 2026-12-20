<script lang="ts">
  import { invalidateAll } from '$app/navigation';
  import PlacesPanel from '$lib/components/frameleaf/PlacesPanel.svelte';
  import PlacesRestoringNotice from '$lib/components/frameleaf/PlacesRestoringNotice.svelte';
  import SurfaceTheme from '$lib/components/frameleaf/Theme.svelte';
  import PageShell from '$lib/components/layouts/UserPageLayout.svelte';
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
