<script lang="ts">
  /**
   * Connect a SmugMug account with the owner's own SmugMug API key and secret (FL-1047, Option B).
   *
   * Step 1 asks for the SmugMug API key and secret plus whether hidden photos and non-public
   * galleries should go into Locked, then starts OAuth 1.0a PIN-based authorization on the server
   * (`POST /import-connections/smugmug/sign-in`).
   * Step 2 opens SmugMug's read-only authorization window and asks for the 6-digit verification code,
   * finishing through `POST /import-connections/smugmug/sign-in/complete`.
   *
   * Power users who already have an OAuth 1.0a access token and secret can expand the Advanced
   * disclosure to connect directly (`POST /import-connections` or `PATCH /import-connections/:id`).
   * Credentials are sealed on the server and never returned.
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import { guardUnsavedChanges } from '$lib/components/frameleaf/settings/unsaved-guard.svelte';
  import DriveAllowed from '$lib/components/frameleaf/settings/imports/drives/DriveAllowed.svelte';
  import DriveField from '$lib/components/frameleaf/settings/imports/drives/DriveField.svelte';
  import DriveFoot from '$lib/components/frameleaf/settings/imports/drives/DriveFoot.svelte';
  import Advanced from '$lib/components/frameleaf/settings/kit/Advanced.svelte';
  import Notice from '$lib/components/frameleaf/settings/kit/Notice.svelte';
  import Row from '$lib/components/frameleaf/settings/kit/Row.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import Switch from '$lib/components/frameleaf/settings/kit/Switch.svelte';
  import { APP_PASSWORD_MIN } from '$lib/frameleaf/cloud-drives';
  import { getServerErrorMessage } from '$lib/utils/handle-error';
  import {
    completeImportSignIn,
    createImportConnection,
    startImportSignIn,
    updateImportConnection,
    type ImportConnectionResponseDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiOpenInNew } from '@mdi/js';
  import { onDestroy } from 'svelte';
  import { t } from 'svelte-i18n';

  let {
    connection,
    onConnected,
  }: {
    /** The connection being signed in to again; absent for a new one. */
    connection?: ImportConnectionResponseDto;
    onConnected: (connectionId: string) => void;
  } = $props();

  let apiKey = $state('');
  let apiSecret = $state('');
  let lockPrivate = $state(false);
  let accessToken = $state('');
  let accessTokenSecret = $state('');
  let verifier = $state('');

  let keyLeft = $state(false);
  let secretLeft = $state(false);
  let busy = $state(false);
  let errorText = $state<string>();
  let pending = $state<{ url: string; token: string; expiresAt: number }>();

  let popup: Window | null = null;
  let gone = false;
  onDestroy(() => {
    gone = true;
    popup?.close();
  });

  const unsaved = $derived(
    apiKey.trim() !== '' ||
      apiSecret.trim() !== '' ||
      accessToken.trim() !== '' ||
      accessTokenSecret.trim() !== '' ||
      verifier.trim() !== '' ||
      lockPrivate ||
      !!pending,
  );
  guardUnsavedChanges(() => unsaved, {
    onDiscard: () => {
      apiKey = '';
      apiSecret = '';
      accessToken = '';
      accessTokenSecret = '';
      verifier = '';
      lockPrivate = false;
      pending = undefined;
      errorText = undefined;
    },
  });

  const trimmedKey = $derived(apiKey.trim());
  const trimmedSecret = $derived(apiSecret.trim());
  const trimmedToken = $derived(accessToken.trim());
  const trimmedTokenSecret = $derived(accessTokenSecret.trim());
  const usingDirectTokens = $derived(trimmedToken.length > 0 || trimmedTokenSecret.length > 0);

  const keyError = $derived(
    keyLeft && trimmedKey.length > 0 && trimmedKey.length < APP_PASSWORD_MIN
      ? $t('frameleaf_smugmug_error_short', { values: { count: trimmedKey.length } })
      : undefined,
  );
  const secretError = $derived(
    secretLeft && trimmedSecret.length > 0 && trimmedSecret.length < APP_PASSWORD_MIN
      ? $t('frameleaf_smugmug_error_short', { values: { count: trimmedSecret.length } })
      : undefined,
  );

  const readyStart = $derived(
    trimmedKey.length >= APP_PASSWORD_MIN &&
      trimmedSecret.length >= APP_PASSWORD_MIN &&
      (!usingDirectTokens ||
        (trimmedToken.length >= APP_PASSWORD_MIN && trimmedTokenSecret.length >= APP_PASSWORD_MIN)) &&
      !busy,
  );
  const readyVerify = $derived(verifier.trim().length > 0 && !busy);

  const allowedRows = $derived([
    { can: true, text: $t('frameleaf_drive_allowed_see') },
    { can: false, text: $t('frameleaf_drive_allowed_change', { values: { name: 'SmugMug' } }) },
  ]);

  const openWindow = (url?: string) => {
    popup = window.open(url ?? '', 'frameleaf-smugmug-sign-in', 'popup,width=600,height=740');
    if (popup && url) {
      popup.opener = null;
    }
    return popup;
  };

  const connectDirect = async () => {
    const credentials = {
      apiKey: trimmedKey,
      apiSecret: trimmedSecret,
      accessToken: trimmedToken,
      accessTokenSecret: trimmedTokenSecret,
      lockPrivate,
    };
    const saved = connection
      ? await updateImportConnection({
          id: connection.id,
          importConnectionUpdateDto: { credentials },
        })
      : await createImportConnection({
          importConnectionCreateDto: { provider: 'smugmug', displayName: 'SmugMug', credentials },
        });
    if (!gone) {
      onConnected(saved.id);
    }
  };

  const start = async (event: SubmitEvent) => {
    event.preventDefault();
    if (!readyStart) {
      return;
    }
    busy = true;
    errorText = undefined;
    if (usingDirectTokens) {
      try {
        await connectDirect();
      } catch (error) {
        errorText = getServerErrorMessage(error) ?? $t('frameleaf_drive_failed');
      } finally {
        busy = false;
      }
      return;
    }

    const opened = openWindow();
    try {
      const started = await startImportSignIn({
        provider: 'smugmug',
        importSignInStartDto: {
          ...(connection ? { connectionId: connection.id } : {}),
          apiKey: trimmedKey,
          apiSecret: trimmedSecret,
          lockPrivate,
        },
      });
      if (gone) {
        opened?.close();
        return;
      }
      if (opened) {
        opened.opener = null;
        opened.location.replace(started.authorizationUrl);
      }
      pending = {
        url: started.authorizationUrl,
        token: started.signInToken,
        expiresAt: Date.parse(started.expiresAt) || Date.now() + 10 * 60_000,
      };
      verifier = '';
    } catch (error) {
      opened?.close();
      errorText = getServerErrorMessage(error) ?? $t('frameleaf_drive_failed');
    } finally {
      busy = false;
    }
  };

  const finish = async (event: SubmitEvent) => {
    event.preventDefault();
    if (!pending || !readyVerify) {
      return;
    }
    busy = true;
    errorText = undefined;
    try {
      const answer = await completeImportSignIn({
        provider: 'smugmug',
        importSignInCompleteDto: {
          signInToken: pending.token,
          verifier: verifier.trim(),
        },
      });
      if (gone) {
        return;
      }
      if (answer?.state === 'connected' && answer.connectionId) {
        popup?.close();
        pending = undefined;
        onConnected(answer.connectionId);
        return;
      }
      pending = undefined;
      errorText = $t('frameleaf_smugmug_expired');
    } catch (error) {
      errorText = getServerErrorMessage(error) ?? $t('frameleaf_drive_failed');
    } finally {
      busy = false;
    }
  };

  const backToKeys = () => {
    popup?.close();
    pending = undefined;
    verifier = '';
    errorText = undefined;
  };
</script>

{#if pending}
  <Section
    title={$t('frameleaf_smugmug_verify_title')}
    description={$t('frameleaf_smugmug_verify_description')}
  >
    <form onsubmit={finish} novalidate>
      <div class="form">
        {#if errorText}
          <Notice tone="warn" title={$t('frameleaf_drive_failed')}>{errorText}</Notice>
        {/if}
        <div class="reopen">
          <Button type="button" onclick={() => openWindow(pending?.url)}>
            <Icon icon={mdiOpenInNew} size="18" aria-hidden />
            {$t('frameleaf_smugmug_reopen')}
          </Button>
        </div>
        <DriveField
          label={$t('frameleaf_smugmug_verifier')}
          bind:value={verifier}
          disabled={busy}
          hint={$t('frameleaf_smugmug_verifier_hint')}
        />
      </div>
      <DriveFoot>
        {#snippet back()}
          <Button type="button" disabled={busy} onclick={backToKeys}>{$t('back')}</Button>
        {/snippet}
        <Button variant="primary" type="submit" disabled={!readyVerify}>
          {$t('frameleaf_smugmug_finish')}
        </Button>
      </DriveFoot>
    </form>
  </Section>
{:else}
  <Section
    title={$t('frameleaf_smugmug_connect_title')}
    description={$t('frameleaf_smugmug_connect_description')}
  >
    <form onsubmit={start} novalidate>
      <div class="form">
        {#if errorText}
          <Notice tone="warn" title={$t('frameleaf_drive_failed')}>{errorText}</Notice>
        {/if}
        <div>
          <p class="lead">{$t('frameleaf_drive_allowed_title')}</p>
          <DriveAllowed rows={allowedRows} />
        </div>
        <DriveField
          label={$t('frameleaf_smugmug_api_key')}
          bind:value={apiKey}
          disabled={busy}
          hint={$t('frameleaf_smugmug_api_key_hint')}
          error={keyError}
          onblur={() => (keyLeft = true)}
        />
        <DriveField
          label={$t('frameleaf_smugmug_api_secret')}
          type="password"
          bind:value={apiSecret}
          disabled={busy}
          hint={$t('frameleaf_smugmug_api_secret_hint')}
          error={secretError}
          onblur={() => (secretLeft = true)}
        />
        <Row
          label={$t('frameleaf_smugmug_locked_label')}
          help={lockPrivate ? $t('frameleaf_smugmug_locked_help_on') : $t('frameleaf_smugmug_locked_help_off')}
        >
          <Switch
            label={$t('frameleaf_smugmug_locked_label')}
            checked={lockPrivate}
            held={busy}
            onChange={(value) => (lockPrivate = value)}
          />
        </Row>
        <Advanced summary={$t('frameleaf_smugmug_help_summary')}>
          <p class="hint">{$t('frameleaf_smugmug_help_body')}</p>
          <p class="hint">
            <a
              class="external"
              href="https://api.smugmug.com/api/developer/apply"
              target="_blank"
              rel="noopener noreferrer"
            >
              {$t('frameleaf_smugmug_help_link')}
              <Icon icon={mdiOpenInNew} size="16" aria-hidden />
            </a>
          </p>
        </Advanced>
        <Advanced summary={$t('frameleaf_smugmug_direct_summary')}>
          <div class="advanced-fields">
            <p class="hint">{$t('frameleaf_smugmug_direct_body')}</p>
            <DriveField
              label={$t('frameleaf_smugmug_access_token')}
              bind:value={accessToken}
              disabled={busy}
            />
            <DriveField
              label={$t('frameleaf_smugmug_access_token_secret')}
              type="password"
              bind:value={accessTokenSecret}
              disabled={busy}
            />
          </div>
        </Advanced>
      </div>
      <DriveFoot>
        <Button variant="primary" type="submit" disabled={!readyStart}>
          {usingDirectTokens ? $t('frameleaf_drive_test_connect') : $t('frameleaf_smugmug_continue')}
        </Button>
      </DriveFoot>
    </form>
  </Section>
{/if}

<style>
  .form {
    display: grid;
    gap: var(--fl-space-5);
    max-width: 640px;
    padding-bottom: var(--fl-space-6);
  }
  .lead {
    margin: 0 0 var(--fl-space-3);
    font-size: var(--fl-font-callout);
    font-weight: 600;
  }
  .hint {
    margin: 0;
    padding-bottom: var(--fl-space-3);
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
    line-height: 1.5;
  }
  .reopen {
    justify-self: start;
  }
  .advanced-fields {
    display: grid;
    gap: var(--fl-space-4);
    padding-bottom: var(--fl-space-3);
  }
  .external {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-1);
    color: var(--fl-accent);
    font-weight: 600;
    text-decoration: none;
  }
  .external:hover {
    text-decoration: underline;
  }
  @container kit (max-width: 620px) {
    .form {
      padding-bottom: var(--fl-space-4);
    }
  }
</style>
