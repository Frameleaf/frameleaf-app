<script lang="ts">
  /**
   * FL-2381: A second sign-in step for the new-server admin account, on the same screen as the
   * password (approved mock: frameleaf-prototype PR 171). Passkey is recommended and preselected
   * over HTTPS; over plain HTTP it is unavailable and the authenticator app is preselected.
   * The admin account is created and signed in first, then the passkey or authenticator app is
   * registered with the existing `/auth/passkeys/*` and `/auth/two-factor/*` endpoints.
   */
  import QrCode from '$lib/components/frameleaf/QrCode.svelte';
  import { headingName } from '$lib/components/frameleaf/settings/kit/heading-name';
  import SetupRadio from '$lib/components/frameleaf/setup/SetupRadio.svelte';
  import { t } from '$lib/frameleaf/american';
  import type { AdminSecurityChoice } from '$lib/frameleaf/first-run-setup';
  import { groupKey } from '$lib/frameleaf/two-step';
  import { Icon } from '@frameleaf/ui';
  import { mdiCheckCircle, mdiFingerprint, mdiLoading } from '@mdi/js';

  type Props = {
    mode: AdminSecurityChoice;
    passkeyAvailable: boolean;
    passkeyAdded: boolean;
    authenticatorAdded: boolean;
    totpSetup: { otpauthUri: string; secret: string } | null;
    totpCode: string;
    recoveryCodes: string[];
    busy: boolean;
    error: string;
    onMode: (mode: AdminSecurityChoice) => void;
    onAddPasskey: () => void;
    onStartAuthenticator: () => void;
    onCode: (code: string) => void;
    onVerifyCode: () => void;
    onDownloadCodes: () => void;
  };

  const {
    mode,
    passkeyAvailable,
    passkeyAdded,
    authenticatorAdded,
    totpSetup,
    totpCode,
    recoveryCodes,
    busy,
    error,
    onMode,
    onAddPasskey,
    onStartAuthenticator,
    onCode,
    onVerifyCode,
    onDownloadCodes,
  }: Props = $props();
</script>

<section class="frs-security" aria-labelledby="frs-security-heading">
  <div>
    <h2 id="frs-security-heading">{$headingName($t('frameleaf_setup_security_title'))}</h2>
    <p>{$t('frameleaf_setup_security_lead')}</p>
  </div>
  <div class="frs-radios" role="radiogroup" aria-labelledby="frs-security-heading">
    <SetupRadio
      name="frs-security"
      value="passkey"
      checked={mode === 'passkey'}
      onchange={() => onMode('passkey')}
      title={$t('frameleaf_setup_security_passkey')}
      detail={passkeyAvailable
        ? $t('frameleaf_setup_security_passkey_detail')
        : $t('frameleaf_setup_security_passkey_http')}
      recommended={passkeyAvailable}
      disabled={!passkeyAvailable}
    />
    {#if mode === 'passkey'}
      <div class="frs-security-setup">
        {#if passkeyAdded}
          <p class="frs-security-ok">
            <Icon icon={mdiCheckCircle} size="16" aria-hidden={true} />
            <span>{$t('frameleaf_setup_security_passkey_added')}</span>
          </p>
        {:else}
          <div>
            <button type="button" class="button primary" disabled={busy} onclick={onAddPasskey}>
              {#if busy}
                <Icon icon={mdiLoading} size="16" class="frs-spin" aria-hidden={true} />
              {:else}
                <Icon icon={mdiFingerprint} size="16" aria-hidden={true} />
              {/if}
              {$t('frameleaf_setup_security_passkey_add')}
            </button>
            <span class="frs-security-hint">{$t('frameleaf_setup_security_passkey_hint')}</span>
            {#if error}
              <p class="auth-error frs-field-error" role="alert">{error}</p>
            {/if}
          </div>
        {/if}
      </div>
    {/if}

    <SetupRadio
      name="frs-security"
      value="authenticator"
      checked={mode === 'authenticator'}
      onchange={() => onMode('authenticator')}
      title={$t('frameleaf_setup_security_authenticator')}
      detail={$t('frameleaf_setup_security_authenticator_detail')}
      recommended={!passkeyAvailable}
    />
    {#if mode === 'authenticator'}
      <div class="frs-security-setup">
        {#if authenticatorAdded}
          <p class="frs-security-ok">
            <Icon icon={mdiCheckCircle} size="16" aria-hidden={true} />
            <span>{$t('frameleaf_setup_security_authenticator_added')}</span>
            {#if recoveryCodes.length > 0}
              <button type="button" class="auth-link" onclick={onDownloadCodes}>
                {$t('frameleaf_setup_security_download_codes')}
              </button>
            {/if}
          </p>
        {:else if totpSetup}
          <QrCode
            value={totpSetup.otpauthUri}
            size={132}
            label={$t('frameleaf_two_step_qr_label')}
            copyLabel=""
            downloadLabel=""
            errorLabel={$t('frameleaf_two_step_qr_error')}
            showActions={false}
          />
          <div>
            <div class="auth-field">
              <label for="frs-security-code">{$t('frameleaf_setup_security_code_label')}</label>
              <input
                id="frs-security-code"
                inputmode="numeric"
                autocomplete="one-time-code"
                maxlength="6"
                value={totpCode}
                disabled={busy}
                aria-invalid={error ? true : undefined}
                aria-describedby={error ? 'frs-security-code-error' : undefined}
                oninput={(event) => onCode(event.currentTarget.value.replaceAll(/\D/g, ''))}
              />
            </div>
            <details class="frs-security-key">
              <summary>{$t('frameleaf_two_step_scan_cant')}</summary>
              <code>{groupKey(totpSetup.secret)}</code>
            </details>
            {#if error}
              <p id="frs-security-code-error" class="auth-error frs-field-error" role="alert">{error}</p>
            {/if}
            <button
              type="button"
              class="button primary"
              disabled={busy || totpCode.trim().length !== 6}
              onclick={onVerifyCode}
            >
              {#if busy}
                <Icon icon={mdiLoading} size="16" class="frs-spin" aria-hidden={true} />
              {/if}
              {$t('frameleaf_setup_security_code_verify')}
            </button>
          </div>
        {:else}
          <div>
            <button type="button" class="button primary" disabled={busy} onclick={onStartAuthenticator}>
              {#if busy}
                <Icon icon={mdiLoading} size="16" class="frs-spin" aria-hidden={true} />
              {/if}
              {$t('frameleaf_setup_security_authenticator_start')}
            </button>
            <span class="frs-security-hint">{$t('frameleaf_setup_security_authenticator_hint')}</span>
            {#if error}
              <p class="auth-error frs-field-error" role="alert">{error}</p>
            {/if}
          </div>
        {/if}
      </div>
    {/if}

    <SetupRadio
      name="frs-security"
      value="later"
      checked={mode === 'later'}
      onchange={() => onMode('later')}
      title={$t('frameleaf_setup_security_later')}
      detail={$t('frameleaf_setup_security_later_detail')}
    />
  </div>
</section>
