<script lang="ts" module>
  import type { Component } from 'svelte';

  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- section components declare distinct prop shapes
  type SectionLoader = () => Promise<{ default: Component<any> }>;

  const importSignInPage: SectionLoader = () => import('$lib/components/frameleaf/access/HowYouSignInPage.svelte');
  const importApiKeysSection: SectionLoader = () => import('$lib/components/frameleaf/access/ApiKeysSection.svelte');
  const importDevicesSection: SectionLoader = () => import('$lib/components/frameleaf/access/DevicesSection.svelte');

  const SECTION_LOADERS: Record<string, SectionLoader> = {
    'app-settings': () => import('./AppSettings.svelte'),
    account: () => import('$lib/components/frameleaf/access/ProfileSection.svelte'),
    children: () => import('$lib/components/frameleaf/settings/people/GuardianChildrenPage.svelte'),
    'user-usage-info': () => import('./UserUsageStatistic.svelte'),
    'connected-apps': () => import('$lib/components/frameleaf/access/ConnectedAppsSection.svelte'),
    'account-activity': () => import('$lib/components/frameleaf/settings/security/AccountActivity.svelte'),
    'legacy-contact': () => import('$lib/components/frameleaf/settings/security/LegacyContactPage.svelte'),
    'download-settings': () => import('./DownloadSettings.svelte'),
    'shared-link-defaults': () => import('./SharedLinkDefaults.svelte'),
    'cloud-processing': () => import('./CloudProcessingSettings.svelte'),
    preservation: () => import('$lib/components/frameleaf/PreservationPanel.svelte'),
    feature: () => import('./FeatureSettings.svelte'),
    'email-preferences': () => import('./NotificationsSettings.svelte'),
    password: importSignInPage,
    oauth: importSignInPage,
    passkeys: () => import('$lib/components/frameleaf/access/PasskeysSection.svelte'),
    'two-step': () => import('$lib/components/frameleaf/access/TwoStepSection.svelte'),
    'frameleaf-account': () => import('$lib/components/frameleaf/access/FrameleafAccountSection.svelte'),
    'user-pin-code-settings': () => import('$lib/components/frameleaf/access/PinSection.svelte'),
    'suppressed-content': () => import('$lib/components/frameleaf/access/LockedRulesPanel.svelte'),
    'locked-encryption': () =>
      import('$lib/components/frameleaf/settings/security/locked-encryption/LockedEncryptionPage.svelte'),
    'user-purchase-settings': () => import('$lib/components/frameleaf/access/SupporterSection.svelte'),
    sharing: () => import('./SharingSettings.svelte'),
    takeout: () => import('$lib/components/frameleaf/settings/TakeoutSettingsSection.svelte'),
    'cloud-backup-choice': () => import('$lib/components/frameleaf/backup/CloudBackupChoiceSection.svelte'),
    'cloud-drive': () => import('$lib/components/frameleaf/settings/imports/drives/CloudDrivePage.svelte'),
    flickr: () => import('$lib/components/frameleaf/settings/imports/exports/FlickrImportPage.svelte'),
    'chat-export': () => import('$lib/components/frameleaf/settings/imports/exports/ChatImportPage.svelte'),
  };
</script>

<script lang="ts">
  import { getApiKeys, getSessions, type ApiKeyResponseDto, type SessionResponseDto } from '@frameleaf/sdk';
  import Lazy from '$lib/components/frameleaf/settings/Lazy.svelte';
  import Loader from '$lib/components/frameleaf/settings/Loader.svelte';
  import KitPage from '$lib/components/frameleaf/settings/kit/KitPage.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';

  interface UserSettingsListProps {
    section: string;
    keys?: ApiKeyResponseDto[];
    sessions?: SessionResponseDto[];
  }

  let { section, keys = $bindable([]), sessions = $bindable([]) }: UserSettingsListProps = $props();

  let loadingDevices = $state(false);
  let deviceLoadFailed = $state(false);

  async function reloadSessions() {
    loadingDevices = true;
    try {
      sessions = await getSessions();
      deviceLoadFailed = false;
    } catch {
      deviceLoadFailed = true;
    } finally {
      loadingDevices = false;
    }
  }

  $effect(() => {
    if (section === 'api-keys') {
      void getApiKeys()
        .then((list) => {
          keys = list;
        })
        .catch(() => {});
    } else if (section === 'authorized-devices') {
      void reloadSessions();
    }
  });

  const activeLoader = $derived(Object.hasOwn(SECTION_LOADERS, section) ? SECTION_LOADERS[section] : undefined);

  const componentProps = $derived.by((): Record<string, unknown> => {
    if (section === 'takeout') {
      return { showRoots: authManager.user.isAdmin };
    }
    if (['password', 'oauth', 'two-step'].includes(section)) {
      return { onSessionsChanged: reloadSessions };
    }
    if (section === 'frameleaf-account') {
      return { view: 'page' };
    }
    return {};
  });
</script>

{#if section === 'api-keys'}
  <Loader load={importApiKeysSection}>
    {#snippet children({ default: ApiKeysSection })}
      <ApiKeysSection bind:keys />
    {/snippet}
  </Loader>
{:else if section === 'authorized-devices'}
  <Loader load={importDevicesSection}>
    {#snippet children({ default: DevicesSection })}
      <DevicesSection bind:sessions loading={loadingDevices} failed={deviceLoadFailed} onRetry={reloadSessions} />
    {/snippet}
  </Loader>
{:else if section === 'cloud-backup-choice' && activeLoader}
  <KitPage><Lazy load={activeLoader} /></KitPage>
{:else if activeLoader}
  <Lazy load={activeLoader} props={componentProps} />
{/if}
