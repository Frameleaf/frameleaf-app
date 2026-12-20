<script lang="ts">
  import { t } from 'svelte-i18n';
  import { goto } from '$app/navigation';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import OwnPreferencesForm from '$lib/components/frameleaf/settings/OwnPreferencesForm.svelte';
  import KitPage from '$lib/components/frameleaf/settings/kit/KitPage.svelte';
  import Notice from '$lib/components/frameleaf/settings/kit/Notice.svelte';
  import Row from '$lib/components/frameleaf/settings/kit/Row.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import Switch from '$lib/components/frameleaf/settings/kit/Switch.svelte';
  import Tell, { type TellRow } from '$lib/components/frameleaf/settings/kit/Tell.svelte';
  import { SECTION_KEYS } from '$lib/frameleaf/account-preferences';
  import { createOwnPreferencesDraft } from '$lib/frameleaf/own-preferences-draft';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';

  type EmailCategoryKey = `emailNotifications.${'albumInvite' | 'albumUpdate' | 'newSignIn'}`;

  const EMAIL_PREF_BY_ROW = new Map<string, EmailCategoryKey>([
    ['shares', 'emailNotifications.albumInvite'],
    ['updates', 'emailNotifications.albumUpdate'],
    ['newSignIn', 'emailNotifications.newSignIn'],
  ]);

  const prefs = createOwnPreferencesDraft(SECTION_KEYS.notifications);
  const current = $derived(prefs.draft);

  const serverEmailEnabled = $derived(featureFlagsManager.value.email);
  const userEmailEnabled = $derived(current['emailNotifications.enabled']);
  const userHasEmailAddress = $derived(Boolean(authManager.user.email));

  const notificationRows = $derived<TellRow[]>([
    { id: 'shares', label: $t('frameleaf_notify_yours_shares'), help: $t('frameleaf_notify_yours_shares_help') },
    { id: 'updates', label: $t('frameleaf_notify_yours_updates'), help: $t('frameleaf_notify_yours_updates_help') },
    {
      id: 'newSignIn',
      label: $t('frameleaf_notify_yours_new_sign_in'),
      help: $t('frameleaf_notify_yours_new_sign_in_help'),
    },
    { id: 'mentions', label: $t('frameleaf_notify_yours_mentions'), help: $t('frameleaf_notify_yours_mentions_help') },
    { id: 'faces', label: $t('frameleaf_notify_yours_faces'), help: $t('frameleaf_notify_yours_faces_help') },
  ]);
</script>

<OwnPreferencesForm store={prefs}>
  <KitPage>
    {#if !serverEmailEnabled}
      <Notice tone="warn" title={$t('frameleaf_notify_yours_cannot_send')}>
        {authManager.user.isAdmin
          ? $t('frameleaf_notify_yours_cannot_send_admin')
          : $t('frameleaf_notify_yours_cannot_send_member')}
        {#snippet action()}
          {#if authManager.user.isAdmin}
            <Button onclick={() => goto(commandCenterUrl('notifications', 'notifications'))}>
              {$t('frameleaf_notify_setup')}
            </Button>
          {/if}
        {/snippet}
      </Notice>
    {/if}

    <Section title={$t('frameleaf_notify_yours_email')}>
      <Row
        label={$t('frameleaf_notify_yours_send')}
        help={userHasEmailAddress
          ? $t('frameleaf_notify_yours_send_help', { values: { email: authManager.user.email } })
          : $t('frameleaf_notify_yours_no_email_help')}
        link={{ text: $t('frameleaf_notify_yours_change_address'), href: commandCenterUrl('preferences', 'account') }}
      >
        <Switch
          label={$t('frameleaf_notify_yours_send')}
          checked={userHasEmailAddress && userEmailEnabled}
          held={!serverEmailEnabled || !userHasEmailAddress}
          onChange={(val) => prefs.setEmailNotifications(val)}
        />
      </Row>
    </Section>

    <Section title={$t('frameleaf_notify_yours_tell')} description={$t('frameleaf_notify_yours_tell_description')}>
      <Tell
        heading={$t('frameleaf_notify_yours_tell')}
        columns={[$t('frameleaf_notify_yours_in_app'), $t('frameleaf_notify_yours_by_email')]}
        rows={notificationRows}
      >
        {#snippet cell(row, colIndex)}
          {@const prefKey = EMAIL_PREF_BY_ROW.get(row.id)}
          {#if colIndex === 0}
            {row.id === 'newSignIn' ? '—' : $t('frameleaf_notify_yours_always')}
          {:else if prefKey}
            <Switch
              label={$t('frameleaf_notify_yours_email_label', { values: { kind: row.label } })}
              checked={current[prefKey]}
              held={!serverEmailEnabled || !userEmailEnabled}
              onChange={(val) => prefs.set(prefKey, val)}
            />
          {:else}
            {$t('frameleaf_notify_yours_app_only')}
          {/if}
        {/snippet}
      </Tell>
    </Section>
  </KitPage>
</OwnPreferencesForm>
