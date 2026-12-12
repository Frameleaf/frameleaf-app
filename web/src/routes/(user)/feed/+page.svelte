<script lang="ts">
  import FamilyFeed from '$lib/components/frameleaf/FamilyFeed.svelte';
  import Theme from '$lib/components/frameleaf/Theme.svelte';
  import UserPageLayout from '$lib/components/layouts/UserPageLayout.svelte';
  import { Theme as AppTheme, themeManager } from '@frameleaf/ui';
</script>

<UserPageLayout>
  <Theme theme={themeManager.value === AppTheme.Dark ? 'dark' : 'light'}>
    <div class="fl-page-fill">
      <FamilyFeed />
    </div>
  </Theme>
</UserPageLayout>

<style>
  .fl-page-fill {
    min-height: calc(100dvh - var(--fl-topbar-height) - 1rem);
  }
  @media (max-width: 767px) {
    .fl-page-fill {
      min-height: calc(100dvh - var(--fl-topbar-height-phone) - 0.5rem - max(0.5rem, var(--fl-tabbar-space, 0px)));
    }
  }
</style>
