<script lang="ts">
  import { goto, invalidateAll } from '$app/navigation';
  import { page } from '$app/state';
  import AuthPasswordField from '$lib/components/frameleaf/AuthPasswordField.svelte';
  import AuthPasswordQuality from '$lib/components/frameleaf/AuthPasswordQuality.svelte';
  import AuthShell from '$lib/components/frameleaf/AuthShell.svelte';
  import { passwordStrength } from '$lib/frameleaf/auth-password';
  import { preservePreferenceForPasswordChange } from '$lib/frameleaf/auth-session-preference';
  import { look } from '$lib/frameleaf/look.svelte';
  import { pointTo } from '$lib/frameleaf/point-to';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { Route } from '$lib/route';
  import { getServerErrorMessage } from '$lib/utils/handle-error';
  import { changePassword, updateMyUser } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiAlertCircleOutline } from '@mdi/js';
  import { t } from 'svelte-i18n';
  import { setAuthNotice } from '../auth-notice';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();

  let nextPassword = $state('');
  let confirmPassword = $state('');
  let isSubmitting = $state(false);
  let submitError = $state('');

  const accountIdentifier = $derived(authManager.user.email || authManager.user.username || '');
  const showInsecureHttpNote = $derived(data.local && page.url.protocol === 'http:');
  const hasMismatch = $derived(confirmPassword.length > 0 && nextPassword !== confirmPassword);
  const canSubmit = $derived(passwordStrength(nextPassword).acceptable && nextPassword === confirmPassword);

  /** Frameleaf 2.0: the button answers before the form is ready, and says what is missing at its field. */
  let tried = $state(false);
  const passwordProblem = $derived(
    look.isV2 && tried && !passwordStrength(nextPassword).acceptable ? $t('frameleaf_setup_error_password') : '',
  );
  const confirmProblem = $derived(
    look.isV2 && tried && !passwordProblem && nextPassword !== confirmPassword
      ? $t('frameleaf_setup_error_confirm')
      : '',
  );

  const headingTitle = $derived(
    $t(data.local ? 'frameleaf_auth_local_password_title' : 'frameleaf_auth_change_password_title'),
  );
  const headingBody = $derived(
    $t(data.local ? 'frameleaf_auth_local_password_body' : 'frameleaf_auth_change_password_body'),
  );
  const submitLabel = $derived(
    isSubmitting
      ? $t('frameleaf_auth_saving')
      : $t(data.local ? 'frameleaf_auth_local_password_continue' : 'frameleaf_auth_save_and_sign_in'),
  );

  const handleSubmit = async (event: SubmitEvent) => {
    event.preventDefault();
    if (look.isV2 && !canSubmit && !isSubmitting) {
      tried = true;
      void pointTo(passwordProblem ? '#new-password' : '#confirm-password');
      return;
    }
    if (!canSubmit || isSubmitting) {
      return;
    }

    if (!data.local && !preservePreferenceForPasswordChange()) {
      submitError = $t('frameleaf_auth_error_storage_session_choice');
      return;
    }

    isSubmitting = true;
    submitError = '';

    try {
      if (data.local) {
        await changePassword({
          changePasswordDto: {
            password: '',
            newPassword: nextPassword,
            invalidateSessions: true,
          },
        });
        await goto(data.destination, { invalidateAll: true });
        return;
      }

      await updateMyUser({ userUpdateMeDto: { password: nextPassword } });
      setAuthNotice({ kind: 'password-changed', email: accountIdentifier });

      const continueParam = data.destination === Route.photos() ? undefined : data.destination;
      await goto(Route.logout({ continue: continueParam }));
    } catch (error) {
      submitError = getServerErrorMessage(error) || $t('frameleaf_auth_change_password_failed');
    } finally {
      isSubmitting = false;
    }
  };
</script>

<AuthShell>
  <div class="auth-heading">
    <h1>{headingTitle}</h1>
    <p>{headingBody}</p>
  </div>

  {#if data.statusUnavailable}
    <div class="auth-card auth-form">
      <p class="auth-error" role="alert">{$t('frameleaf_auth_local_password_status_unavailable')}</p>
      <button type="button" class="button primary auth-submit" onclick={() => void invalidateAll()}>
        {$t('retry')}
      </button>
    </div>
  {:else}
    <form class="auth-card auth-form" onsubmit={handleSubmit} novalidate>
      {#if submitError}
        <p class="auth-error" role="alert">
          <Icon icon={mdiAlertCircleOutline} size="16" />
          <span>{submitError}</span>
        </p>
      {/if}

      <div class="auth-field">
        <label for="account-email">{$t('frameleaf_auth_account')}</label>
        <input id="account-email" value={accountIdentifier} readonly autocomplete="username" />
      </div>

      {#if showInsecureHttpNote}
        <p class="auth-info" id="http-password-warning" role="note">
          <Icon icon={mdiAlertCircleOutline} size="16" />
          <span>{$t('frameleaf_auth_local_password_http_warning')}</span>
        </p>
      {/if}

      <AuthPasswordField
        id="new-password"
        label={$t('frameleaf_auth_new_password')}
        autofocus
        bind:value={nextPassword}
        describedBy={showInsecureHttpNote ? 'http-password-warning new-password-quality' : 'new-password-quality'}
        error={passwordProblem}
      />

      <AuthPasswordQuality id="new-password-quality" password={nextPassword} />

      <AuthPasswordField
        id="confirm-password"
        label={$t('frameleaf_auth_confirm_new_password')}
        bind:value={confirmPassword}
        invalid={hasMismatch}
        describedBy={hasMismatch && !confirmProblem ? 'new-password-match' : undefined}
        error={confirmProblem}
      />

      {#if hasMismatch && !confirmProblem}
        <span class="auth-field-hint" id="new-password-match">
          {$t('frameleaf_auth_passwords_mismatch_hint')}
        </span>
      {/if}

      <button
        type="submit"
        class="button primary auth-submit"
        disabled={(!canSubmit && !look.isV2) || isSubmitting}
        aria-describedby={showInsecureHttpNote ? 'http-password-warning' : undefined}
      >
        {submitLabel}
      </button>

      {#if !data.local}
        <p class="auth-note">{$t('frameleaf_auth_change_password_signs_out')}</p>
      {/if}

      <a href={Route.logout()} class="auth-link sign-out-action">
        {$t('frameleaf_auth_sign_out_instead')}
      </a>
    </form>
  {/if}
</AuthShell>

<style>
  .sign-out-action {
    justify-self: center;
  }
</style>
