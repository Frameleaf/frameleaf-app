<script lang="ts">
  /**
   * Your preferences (FL-368, after the approved prototype `settings-v2/server/preferences.jsx`):
   * the everyday pages first, then the account's own, each row saying its current state where the
   * app knows it, and a pointer to the two things people look for here that are kept elsewhere.
   */
  import KitPage from '$lib/components/frameleaf/settings/kit/KitPage.svelte';
  import Links, { type LinkRow } from '$lib/components/frameleaf/settings/kit/Links.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import { isChildAccount } from '$lib/frameleaf/child-account';
  import { look } from '$lib/frameleaf/look.svelte';
  import { commandCenterUrl, type SettingsHostSection } from '$lib/frameleaf/settings-areas';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { getByteUnitString } from '$lib/utils/byte-units';
  import { getMyChildren, type UserChildResponseDto } from '@frameleaf/sdk';
  import {
    mdiAccountChildOutline,
    mdiAccountCircleOutline,
    mdiChartBoxOutline,
    mdiCloudCheckOutline,
    mdiDownloadOutline,
    mdiEmailOutline,
    mdiHeartOutline,
    mdiHomeOutline,
    mdiLinkVariant,
    mdiPuzzleOutline,
    mdiShieldLockOutline,
    mdiThemeLightDark,
  } from '@mdi/js';
  import { onMount } from 'svelte';
  import { t } from '$lib/frameleaf/american';
  import { locale } from 'svelte-i18n';

  let { sections }: { sections: SettingsHostSection[] } = $props();

  /** The pages about the account itself; the rest are everyday choices. */
  const ACCOUNT = new Set(['frameleaf-account', 'children', 'user-usage-info', 'user-purchase-settings']);

  let myChildren = $state<UserChildResponseDto[]>([]);
  onMount(() => {
    if (isChildAccount()) {
      return;
    }
    void getMyChildren()
      .then((list) => {
        if (Array.isArray(list)) {
          myChildren = list;
        }
      })
      .catch(() => {});
  });

  const user = $derived(authManager.user);
  const size = (bytes: number) => getByteUnitString(bytes, $locale ?? undefined);
  /** What a row says under its name: the current state where it is known, else what the page holds. */
  const rowState = (section: SettingsHostSection) => {
    switch (section.key) {
      case 'account': {
        // a child, or anyone who signs in with a username, may have no email
        return user.email
          ? $t('frameleaf_prefs_landing_profile', { values: { name: user.name, email: user.email } })
          : user.name;
      }
      case 'children': {
        return myChildren.map((child) => child.name).join(', ') || section.subtitle;
      }
      case 'user-usage-info': {
        const used = size(user.quotaUsageInBytes ?? 0);
        return user.quotaSizeInBytes
          ? $t('frameleaf_prefs_landing_numbers_limit', { values: { used, limit: size(user.quotaSizeInBytes) } })
          : $t('frameleaf_prefs_landing_numbers_no_limit', { values: { used } });
      }
      case 'cloud-processing': {
        return $t(
          authManager.authenticated && authManager.preferences.cloudProcessing?.enabled === false
            ? 'frameleaf_prefs_processing_home'
            : 'frameleaf_prefs_processing_anywhere',
        );
      }
      case 'user-purchase-settings': {
        return user.license
          ? $t('frameleaf_prefs_landing_supporter_yes')
          : featureFlagsManager.value.supporter
            ? $t('frameleaf_prefs_landing_supporter_server')
            : $t('frameleaf_prefs_landing_supporter_no');
      }
      default: {
        return section.subtitle;
      }
    }
  };
  /** The prototype's icon for each row (preferences.jsx Landing); search and the rail keep the section's own. */
  const ICONS: Record<string, string> = {
    account: mdiAccountCircleOutline,
    'app-settings': mdiThemeLightDark,
    feature: mdiPuzzleOutline,
    'download-settings': mdiDownloadOutline,
    'shared-link-defaults': mdiLinkVariant,
    'cloud-processing': mdiHomeOutline,
    'frameleaf-account': mdiCloudCheckOutline,
    children: mdiAccountChildOutline,
    'user-usage-info': mdiChartBoxOutline,
    'user-purchase-settings': mdiHeartOutline,
  };
  const rows = (account: boolean) =>
    sections
      .filter((section) => ACCOUNT.has(section.key) === account)
      .filter((section) => section.key !== 'children' || myChildren.length > 0)
      .map((section): LinkRow => ({
        icon: ICONS[section.key] ?? section.icon,
        title: section.title,
        body: rowState(section),
        href: commandCenterUrl('preferences', section.key),
      }));
</script>

<KitPage>
  <Section
    title={$t(look.isV2 ? 'frameleaf_settings2_look_tools' : 'frameleaf_prefs_landing_everyday')}
    description={$t('frameleaf_prefs_landing_everyday_description')}
  >
    <Links stacked rows={rows(false)} />
  </Section>

  <Section title={$t('frameleaf_prefs_landing_account')}>
    <Links stacked rows={rows(true)} />
  </Section>

  <Section title={$t('frameleaf_prefs_landing_elsewhere')}>
    <Links
      rows={[
        {
          icon: mdiEmailOutline,
          title: $t('frameleaf_prefs_landing_emails'),
          body: $t('frameleaf_prefs_landing_emails_where'),
          href: commandCenterUrl('notifications', 'email-preferences'),
        },
        {
          icon: mdiShieldLockOutline,
          title: $t('frameleaf_prefs_landing_security'),
          body: $t('frameleaf_prefs_landing_security_where'),
          href: commandCenterUrl('privacy'),
        },
      ]}
    />
  </Section>
</KitPage>
