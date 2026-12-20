<script lang="ts">
  import FolderBrowser from '$lib/components/frameleaf/folders/FolderBrowser.svelte';
  import SurfaceTheme from '$lib/components/frameleaf/Theme.svelte';
  import PageShell from '$lib/components/layouts/UserPageLayout.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { Theme as UiTheme, themeManager } from '@frameleaf/ui';
  import type { PageData as FoldersPageData } from './$types';

  const { data }: { data: FoldersPageData } = $props();

  const surfaceTheme = $derived(themeManager.value === UiTheme.Dark ? 'dark' : 'light');

  const accountLabels = $derived.by(() => {
    const labels: Record<string, string> = {
      [authManager.user.id]: authManager.user.name,
    };
    for (const partner of data.partners) {
      labels[partner.id] = partner.name;
    }
    return labels;
  });
</script>

<PageShell scrollbar>
  <SurfaceTheme theme={surfaceTheme}>
    <div class="folders-surface">
      <FolderBrowser
        tree={data.tree}
        path={data.path}
        assets={data.assets}
        assetsFailed={data.assetsFailed}
        assetsDeferred={data.assetsDeferred}
        accounts={accountLabels}
      />
    </div>
  </SurfaceTheme>
</PageShell>

<style>
  .folders-surface {
    min-height: calc(100dvh - var(--fl-topbar-height) - 1rem);
  }

  @media (max-width: 767px) {
    .folders-surface {
      min-height: calc(100dvh - var(--fl-topbar-height-phone) - 0.5rem - max(0.5rem, var(--fl-tabbar-space, 0px)));
    }
  }
</style>
