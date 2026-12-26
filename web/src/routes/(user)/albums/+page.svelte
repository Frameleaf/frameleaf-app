<script lang="ts">
  import { scrollMemory } from '$lib/actions/scroll-memory';
  import AlbumDirectory, { albumDirectoryHeadingId } from '$lib/components/frameleaf/AlbumDirectory.svelte';
  import SurfaceTheme from '$lib/components/frameleaf/Theme.svelte';
  import PageShell from '$lib/components/layouts/UserPageLayout.svelte';
  import SkipLink from '$lib/elements/SkipLink.svelte';
  import { refreshAlbumTrees } from '$lib/frameleaf/album-tree-cache';
  import { Route } from '$lib/route';
  import { Theme as UiTheme, themeManager } from '@frameleaf/ui';
  import { t } from 'svelte-i18n';
  import type { PageData as AlbumsPageData } from './$types';

  const { data }: { data: AlbumsPageData } = $props();

  const surfaceTheme = $derived(themeManager.value === UiTheme.Dark ? 'dark' : 'light');

  $effect(() => {
    void data.complete?.();
  });

  function handleDirectoryRefresh() {
    return refreshAlbumTrees();
  }
</script>

<PageShell use={[[scrollMemory, { routeStartsWith: Route.albums() }]]}>
  {#snippet railExtra()}
    <SkipLink target={`#${albumDirectoryHeadingId}`} text={$t('skip_to_albums')} breakpoint="md" />
  {/snippet}

  <SurfaceTheme theme={surfaceTheme}>
    <div class="albums-surface">
      <AlbumDirectory
        tree={data.tree}
        partial={data.partial}
        spaceInvitations={data.spaceInvitations}
        onRefresh={handleDirectoryRefresh}
      />
    </div>
  </SurfaceTheme>
</PageShell>

<style>
  .albums-surface {
    min-height: calc(100dvh - var(--fl-topbar-height) - 1rem);
  }

  @media (max-width: 767px) {
    .albums-surface {
      min-height: calc(100dvh - var(--fl-topbar-height-phone) - 0.5rem - max(0.5rem, var(--fl-tabbar-space, 0px)));
    }
  }
</style>
