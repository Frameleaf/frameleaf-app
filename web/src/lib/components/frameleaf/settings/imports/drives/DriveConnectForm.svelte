<script lang="ts">
  /**
   * Connect a Nextcloud or another WebDAV server with an app password (FL-1016; the approved
   * prototype's `ConnectForm`, states 02a to 02f). The server tries the sign-in once before it keeps
   * anything, so a wrong password or address is said here. Given a `connection`, the same form
   * replaces the app password of one the server stopped accepting: the server keeps no part of the
   * old sign-in to fill in, so the address and username are typed again.
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import { guardUnsavedChanges } from '$lib/components/frameleaf/settings/unsaved-guard.svelte';
  import SegmentedControl from '$lib/components/frameleaf/SegmentedControl.svelte';
  import DriveField from '$lib/components/frameleaf/settings/imports/drives/DriveField.svelte';
  import DriveFoot from '$lib/components/frameleaf/settings/imports/drives/DriveFoot.svelte';
  import Advanced from '$lib/components/frameleaf/settings/kit/Advanced.svelte';
  import Notice from '$lib/components/frameleaf/settings/kit/Notice.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import {
    APP_PASSWORD_MIN,
    connectProblem,
    driveIdentity,
    isPlainHttp,
    webdavDisplayName,
  } from '$lib/frameleaf/cloud-drives';
  import { getServerErrorMessage } from '$lib/utils/handle-error';
  import { createImportConnection, updateImportConnection, type ImportConnectionResponseDto } from '@frameleaf/sdk';
  import { onDestroy, untrack } from 'svelte';
  import { t } from 'svelte-i18n';

  let {
    connection,
    onConnected,
  }: {
    /** The connection whose app password is being replaced; absent for a new one. */
    connection?: ImportConnectionResponseDto;
    onConnected: (connection: ImportConnectionResponseDto) => void;
  } = $props();

  const initialKind = untrack(() => (!connection || driveIdentity(connection).nextcloud ? 'nextcloud' : 'other'));
  let kind = $state(initialKind);
  let address = $state('');
  let username = $state('');
  let password = $state('');
  let homeNetwork = $state(false);
  let passwordLeft = $state(false);

  const unsaved = $derived(
    kind !== initialKind || address.trim() !== '' || username.trim() !== '' || password.length > 0 || homeNetwork,
  );
  guardUnsavedChanges(() => unsaved, {
    onDiscard: () => {
      kind = initialKind;
      address = '';
      username = '';
      password = '';
      homeNetwork = false;
    },
  });
  let busy = $state(false);
  /** What the server said about the last try, and which box it is about. */
  let refused = $state<{ field: 'address' | 'password'; text: string }>();
  /** The server asked for the home-network say-so on an https address. */
  let privateAddress = $state(false);
  // Both were about the address as it was typed then.
  $effect(() => {
    void address;
    untrack(() => (privateAddress = homeNetwork = false));
  });

  let gone = false;
  onDestroy(() => (gone = true));

  const nextcloud = $derived(kind === 'nextcloud');
  const plainHttp = $derived(isPlainHttp(address));
  const needsSaySo = $derived(plainHttp || privateAddress);
  const short = $derived(password.length > 0 && password.length < APP_PASSWORD_MIN);
  const ready = $derived(
    address.trim() !== '' &&
      username.trim() !== '' &&
      password.length >= APP_PASSWORD_MIN &&
      (!needsSaySo || homeNetwork) &&
      !busy,
  );

  const passwordError = $derived(
    short && passwordLeft
      ? $t('frameleaf_drive_error_short', { values: { count: password.length } })
      : refused?.field === 'password'
        ? refused.text
        : undefined,
  );

  const hostOf = (value: string) => {
    try {
      return new URL(value.trim()).host || value.trim();
    } catch {
      return value.trim();
    }
  };

  const connect = async (event: SubmitEvent) => {
    event.preventDefault();
    if (!ready) {
      return;
    }
    busy = true;
    refused = undefined;
    const credentials = {
      url: address.trim(),
      username: username.trim(),
      password,
      nextcloud,
      allowPrivateAddress: needsSaySo && homeNetwork,
    };
    const displayName = webdavDisplayName(nextcloud, credentials.username, credentials.url);
    try {
      const saved = connection
        ? await updateImportConnection({
            id: connection.id,
            importConnectionUpdateDto: { credentials, displayName },
          })
        : await createImportConnection({
            importConnectionCreateDto: { provider: 'webdav', displayName, credentials },
          });
      if (!gone) {
        onConnected(saved);
      }
    } catch (error) {
      const message = getServerErrorMessage(error);
      switch (connectProblem(message)) {
        case 'refused': {
          refused = { field: 'password', text: $t('frameleaf_drive_error_refused') };
          break;
        }
        case 'unreachable': {
          refused = {
            field: 'address',
            text: $t('frameleaf_drive_error_unreachable', { values: { host: hostOf(address) } }),
          };
          break;
        }
        case 'private': {
          privateAddress = true;
          break;
        }
        default: {
          refused = { field: 'address', text: message ?? $t('frameleaf_drive_error_connect') };
        }
      }
    } finally {
      busy = false;
    }
  };
</script>

<Section
  title={nextcloud ? $t('frameleaf_drive_connect_nextcloud_title') : $t('frameleaf_drive_connect_webdav_title')}
  description={$t('frameleaf_drive_connect_password_description')}
>
  <form onsubmit={connect} novalidate>
    <div class="form">
      <div class="kind">
        <SegmentedControl
          label={$t('frameleaf_drive_kind_label')}
          bind:value={kind}
          disabled={busy}
          options={[
            { value: 'nextcloud', label: 'Nextcloud' },
            { value: 'other', label: $t('frameleaf_drive_kind_other') },
          ]}
        />
      </div>
      <DriveField
        label={nextcloud ? $t('frameleaf_drive_address_nextcloud') : $t('frameleaf_drive_address_server')}
        type="url"
        bind:value={address}
        disabled={busy}
        hint={nextcloud ? $t('frameleaf_drive_address_nextcloud_hint') : $t('frameleaf_drive_address_server_hint')}
        error={refused?.field === 'address' ? refused.text : undefined}
      />
      <DriveField label={$t('frameleaf_drive_username')} bind:value={username} disabled={busy} />
      <DriveField
        label={$t('frameleaf_drive_app_password')}
        type="password"
        bind:value={password}
        disabled={busy}
        hint={$t('frameleaf_drive_app_password_hint')}
        error={passwordError}
        onblur={() => (passwordLeft = true)}
      />
      {#if nextcloud}
        <Advanced summary={$t('frameleaf_drive_nextcloud_help_summary')}>
          <p class="hint">{$t('frameleaf_drive_nextcloud_help')}</p>
        </Advanced>
      {/if}
      {#if needsSaySo}
        <Notice tone="warn" title={plainHttp ? $t('frameleaf_drive_http_title') : $t('frameleaf_drive_private_title')}>
          {plainHttp ? $t('frameleaf_drive_http_body') : $t('frameleaf_drive_private_body')}
          <label class="check">
            <input type="checkbox" bind:checked={homeNetwork} disabled={busy} />
            {$t('frameleaf_drive_http_check')}
          </label>
        </Notice>
      {/if}
    </div>
    <DriveFoot>
      <Button variant="primary" type="submit" disabled={!ready}>{$t('frameleaf_drive_test_connect')}</Button>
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
  .kind {
    justify-self: start;
  }
  .hint {
    margin: 0;
    padding-bottom: var(--fl-space-3);
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
    line-height: 1.5;
  }
  .check {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
    min-height: 44px;
    margin-top: var(--fl-space-2);
    color: var(--fl-text);
    font-weight: 600;
    cursor: pointer;
  }
  .check input {
    flex-shrink: 0;
    width: 20px;
    height: 20px;
    margin: 0;
    accent-color: var(--fl-accent);
  }
  @container kit (max-width: 620px) {
    .form {
      padding-bottom: var(--fl-space-4);
    }
  }
</style>
