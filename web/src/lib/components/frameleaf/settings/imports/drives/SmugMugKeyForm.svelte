<script lang="ts">
  /**
   * Connect SmugMug with the person's own API key (FL-1047; the approved prototype's variant B, states
   * 08b and 08e). The key and its access token are kept on this server and never sent to Frameleaf. The
   * server checks them with one request before it keeps anything, so a wrong value is said here. Given
   * a `connection`, the same form replaces the key of one SmugMug stopped accepting; the server keeps no
   * part of the old one to fill in.
   *
   * ponytail: the prototype opens SmugMug's authorise window after the key and secret. The server has
   * no authorise step yet, so the access token and its secret are typed here too; they go when it does.
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import DriveAllowed from '$lib/components/frameleaf/settings/imports/drives/DriveAllowed.svelte';
  import DriveField from '$lib/components/frameleaf/settings/imports/drives/DriveField.svelte';
  import DriveFoot from '$lib/components/frameleaf/settings/imports/drives/DriveFoot.svelte';
  import Advanced from '$lib/components/frameleaf/settings/kit/Advanced.svelte';
  import Notice from '$lib/components/frameleaf/settings/kit/Notice.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import { createImportConnection, updateImportConnection, type ImportConnectionResponseDto } from '@frameleaf/sdk';
  import { mdiShieldLockOutline } from '@mdi/js';
  import { t } from 'svelte-i18n';

  let {
    connection,
    onConnected,
  }: {
    /** The connection whose key is being replaced; absent for a new one. */
    connection?: ImportConnectionResponseDto;
    onConnected: (connection: ImportConnectionResponseDto) => void;
  } = $props();

  let apiKey = $state('');
  let apiSecret = $state('');
  let accessToken = $state('');
  let accessTokenSecret = $state('');
  let busy = $state(false);
  let refused = $state(false);

  const ready = $derived(
    [apiKey, apiSecret, accessToken, accessTokenSecret].every((value) => value.trim() !== '') && !busy,
  );

  const connect = async (event: SubmitEvent) => {
    event.preventDefault();
    if (!ready) {
      return;
    }
    busy = true;
    refused = false;
    const credentials = {
      apiKey: apiKey.trim(),
      apiSecret: apiSecret.trim(),
      accessToken: accessToken.trim(),
      accessTokenSecret: accessTokenSecret.trim(),
    };
    try {
      const saved = connection
        ? await updateImportConnection({ id: connection.id, importConnectionUpdateDto: { credentials } })
        : await createImportConnection({
            importConnectionCreateDto: { provider: 'smugmug', displayName: 'SmugMug', credentials },
          });
      onConnected(saved);
    } catch {
      // The server names which value it refused without repeating it; the mock says one thing for all.
      refused = true;
    } finally {
      busy = false;
    }
  };
</script>

<Section title={$t('frameleaf_smugmug_key_title')} description={$t('frameleaf_smugmug_key_description')}>
  <form onsubmit={connect} novalidate>
    <div class="form">
      <DriveField label={$t('frameleaf_smugmug_api_key')} bind:value={apiKey} disabled={busy} autocomplete="off" />
      <DriveField
        label={$t('frameleaf_smugmug_api_secret')}
        type="password"
        bind:value={apiSecret}
        disabled={busy}
        autocomplete="off"
        hint={$t('frameleaf_smugmug_api_secret_hint')}
      />
      <DriveField
        label={$t('frameleaf_smugmug_access_token')}
        bind:value={accessToken}
        disabled={busy}
        autocomplete="off"
      />
      <DriveField
        label={$t('frameleaf_smugmug_access_token_secret')}
        type="password"
        bind:value={accessTokenSecret}
        disabled={busy}
        autocomplete="off"
        hint={$t('frameleaf_smugmug_access_token_hint')}
        error={refused ? $t('frameleaf_smugmug_key_refused') : undefined}
      />
      <Advanced summary={$t('frameleaf_smugmug_key_help_summary')}>
        <p class="hint">{$t('frameleaf_smugmug_key_help')}</p>
      </Advanced>
      <Notice icon={mdiShieldLockOutline} title={$t('frameleaf_smugmug_kept_title')}>
        {$t('frameleaf_smugmug_kept_body')}
      </Notice>
      <div>
        <p class="lead">{$t('frameleaf_drive_allowed_title')}</p>
        <DriveAllowed
          rows={[
            { can: true, text: $t('frameleaf_smugmug_allowed_see') },
            { can: false, text: $t('frameleaf_drive_allowed_change', { values: { name: 'SmugMug' } }) },
          ]}
        />
      </div>
    </div>
    <DriveFoot>
      <Button variant="primary" type="submit" disabled={!ready}>{$t('frameleaf_smugmug_save')}</Button>
    </DriveFoot>
  </form>
</Section>

<style>
  .form {
    display: grid;
    gap: var(--fl-space-5);
    max-width: 640px;
    padding-bottom: var(--fl-space-6);
  }
  .hint {
    margin: 0;
    padding-bottom: var(--fl-space-3);
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
    line-height: 1.5;
  }
  .lead {
    margin: 0 0 var(--fl-space-3);
    font-size: var(--fl-font-callout);
    font-weight: 600;
  }
</style>
