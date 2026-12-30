<script lang="ts">
  import { Theme as UiTheme, themeManager } from '@frameleaf/ui';
  import { untrack } from 'svelte';
  import { t } from '$lib/frameleaf/american';
  import { page } from '$app/state';
  import Theme from '$lib/components/frameleaf/Theme.svelte';
  import SettingsHost from '$lib/components/frameleaf/settings/SettingsHost.svelte';
  import UserPageLayout from '$lib/components/layouts/UserPageLayout.svelte';
  import NavigationBar from '$lib/components/shared-components/navigation-bar/NavigationBar.svelte';
  import {
    isPlaceArea,
    presentedArea,
    resolveSettingsArea,
    type SettingsHostSection,
  } from '$lib/frameleaf/settings-areas';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { openFileUploadDialog } from '$lib/utils/file-uploader';
  import type { PageData } from './$types';
  import SystemSettings from './SystemSettings.svelte';
  import { personalSections } from './personal-sections';
  import SectionBody from './sections/SectionBody.svelte';
  import { createSystemSettingsDraft } from './system-settings-draft.svelte';

  interface SettingsPageProps {
    data: PageData;
  }

  let { data }: SettingsPageProps = $props();

  const renderInLibraryShell = $derived.by(() => {
    const sectionParam = page.url.searchParams.get('section');
    const resolvedArea = resolveSettingsArea({
      area: page.url.searchParams.get('area'),
      section: sectionParam,
      isOpen: page.url.searchParams.get('isOpen'),
      isAdmin: authManager.user.isAdmin,
    });
    const targetArea = presentedArea(resolvedArea, sectionParam);
    return isPlaceArea(targetArea) || (!authManager.user.isAdmin && isPlaceArea(resolvedArea));
  });

  const adminDraft = untrack(
    () => data.system && createSystemSettingsDraft(data.system.current, data.system.defaultConfig),
  );

  const currentTheme = $derived(themeManager.value === UiTheme.Dark ? 'dark' : 'light');
  const accountSections = $derived(personalSections($t, { oauth: featureFlagsManager.value.oauth }));
</script>

{#snippet renderSectionBody(section: SettingsHostSection)}
  <SectionBody {section} />
{/snippet}

{#snippet settingsContainer()}
  <Theme theme={currentTheme}>
    <div class="command-page" class:in-shell={renderInLibraryShell}>
      {#if data.system && adminDraft}
        <SystemSettings settingsDraft={adminDraft} personal={accountSections} sectionBody={renderSectionBody} />
      {:else}
        <SettingsHost sections={accountSections} sectionBody={renderSectionBody} />
      {/if}
    </div>
  </Theme>
{/snippet}

{#if renderInLibraryShell}
  <UserPageLayout fill>{@render settingsContainer()}</UserPageLayout>
{:else}
  <NavigationBar noBorder onUploadClick={() => void openFileUploadDialog()} />
  {@render settingsContainer()}
{/if}

<style>
  .command-page {
    height: calc(100dvh - var(--fl-topbar-height));
  }

  :global(.fl-scope > .frameleaf:has(> .command-page.in-shell)) {
    display: flex;
    flex: 1;
    flex-direction: column;
    min-height: 0;
  }

  .command-page.in-shell {
    flex: 1;
    height: auto;
    min-height: 0;
  }

  @media (max-width: 767px) {
    .command-page {
      height: calc(100dvh - var(--fl-topbar-height-phone));
    }
  }
</style>
