<script lang="ts">
  import { invalidate } from '$app/navigation';
  import SharedSpacesWorkspace from '$lib/components/frameleaf/SharedSpacesWorkspace.svelte';
  import SharedWithYouSection from '$lib/components/frameleaf/SharedWithYouSection.svelte';
  import Theme from '$lib/components/frameleaf/Theme.svelte';
  import UserPageLayout from '$lib/components/layouts/UserPageLayout.svelte';
  import { pollAlbumStats } from '$lib/frameleaf/album-stats-poll.svelte';
  import { Theme as AppTheme, themeManager } from '@frameleaf/ui';
  import type { PageData } from './$types';

  interface Props {
    data: PageData;
  }

  let { data }: Props = $props();

  // The Shared spaces workspace (FL-55): every top-level shared space plus the
  // account's partners, then the albums and single items shared with you (FL-83 AL-30b, FL-2121).
  // Mutations go through the album service and re-run this route's loader, the same pattern the Albums page (FL-52) uses.
  const refresh = () => invalidate('spaces:data');

  // A space just joined gets its count and dates in the background, and shows them when they arrive (FL-2121).
  pollAlbumStats(() => [...data.spaces, ...data.sharedAlbums.map(({ album }) => album)], refresh);
</script>

<UserPageLayout>
  <Theme theme={themeManager.value === AppTheme.Dark ? 'dark' : 'light'}>
    <!-- The page surface reaches the foot of the window however little is shared. -->
    <div class="fl-page-fill">
      <SharedSpacesWorkspace
        spaces={data.spaces}
        partners={data.partners}
        sharingWith={data.sharingWith}
        invitations={data.invitations}
        onRefresh={refresh}
      />
      <!-- FL-83 (AL-30b): albums and single items people shared with you; share notifications link here. -->
      <SharedWithYouSection albums={data.sharedAlbums} />
    </div>
  </Theme>
</UserPageLayout>

<style>
  /*
   * Everything below the top bar, less the layout's 8px gutter above and below, so the Frameleaf
   * surface never stops short of the window with the page background showing under it.
   */
  .fl-page-fill {
    min-height: calc(100dvh - var(--fl-topbar-height) - 1rem);
  }
  @media (max-width: 767px) {
    .fl-page-fill {
      min-height: calc(100dvh - var(--fl-topbar-height-phone) - 0.5rem - max(0.5rem, var(--fl-tabbar-space, 0px)));
    }
  }
</style>
