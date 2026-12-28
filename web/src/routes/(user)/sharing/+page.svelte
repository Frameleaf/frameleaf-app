<script lang="ts">
  import SharedSpacesWorkspace from '$lib/components/frameleaf/SharedSpacesWorkspace.svelte';
  import SharedWithYouSection from '$lib/components/frameleaf/SharedWithYouSection.svelte';
  import SurfaceTheme from '$lib/components/frameleaf/Theme.svelte';
  import PageShell from '$lib/components/layouts/UserPageLayout.svelte';
  import { refreshAlbumTrees } from '$lib/frameleaf/album-tree-cache';
  import { pollAlbumStats } from '$lib/frameleaf/album-stats-poll.svelte';
  import { look } from '$lib/frameleaf/look.svelte';
  import { Theme as UiTheme, themeManager } from '@frameleaf/ui';
  import type { PageData as SharingPageData } from './$types';

  const { data }: { data: SharingPageData } = $props();

  const surfaceTheme = $derived(themeManager.value === UiTheme.Dark ? 'dark' : 'light');

  function reloadSpaces() {
    return refreshAlbumTrees();
  }

  pollAlbumStats(() => [...data.spaces, ...data.sharedAlbums.map((entry) => entry.album)], reloadSpaces);
</script>

{#snippet sharedWithYou()}
  <SharedWithYouSection albums={data.sharedAlbums} />
{/snippet}

<PageShell>
  <SurfaceTheme theme={surfaceTheme}>
    <div class="spaces-surface">
      <SharedSpacesWorkspace
        spaces={data.spaces}
        partners={data.partners}
        sharingWith={data.sharingWith}
        invitations={data.invitations}
        onRefresh={reloadSpaces}
        sharedWithYou={look.isV2 ? sharedWithYou : undefined}
      />
      {#if !look.isV2}{@render sharedWithYou()}{/if}
    </div>
  </SurfaceTheme>
</PageShell>

<style>
  .spaces-surface {
    min-height: calc(100dvh - var(--fl-topbar-height) - 1rem);
  }

  @media (max-width: 767px) {
    .spaces-surface {
      min-height: calc(100dvh - var(--fl-topbar-height-phone) - 0.5rem - max(0.5rem, var(--fl-tabbar-space, 0px)));
    }
  }
</style>
