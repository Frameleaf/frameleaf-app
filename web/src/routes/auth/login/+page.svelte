<script lang="ts">
  import { goto } from '$app/navigation';
  import AuthPasswordField from '$lib/components/frameleaf/AuthPasswordField.svelte';
  import AuthShell from '$lib/components/frameleaf/AuthShell.svelte';
  import LocalHttpsSwitch from '$lib/components/frameleaf/LocalHttpsSwitch.svelte';
  import Logo from '$lib/components/frameleaf/Logo.svelte';
  import PasskeySignIn from '$lib/components/frameleaf/PasskeySignIn.svelte';
  import FrameleafSymbol from '$lib/components/frameleaf/setup/FrameleafSymbol.svelte';
  import TwoStepCodeStep from '$lib/components/frameleaf/TwoStepCodeStep.svelte';
  import WelcomeMessage from '$lib/components/frameleaf/WelcomeMessage.svelte';
  import {
    clearOAuthContinue,
    clearRememberMePreference,
    getOAuthContinue,
    rememberMePreference,
    restoreOAuthRequest,
    setOAuthContinue,
    setRememberMePreference,
  } from '$lib/frameleaf/auth-session-preference';
  import {
    bounceReturn,
    bounceUrl,
    handBack,
    REMEMBER_PARAM,
    startFrameleaf,
    takeFrameleafCallbackRequest,
    takeHandoffCode,
    VERIFIED_PARAM,
  } from '$lib/frameleaf/frameleaf-sign-in';
  import { forgetMessages } from '$lib/frameleaf/forget-messages.svelte';
  import { look } from '$lib/frameleaf/look.svelte';
  import { passkeysInThisBrowser } from '$lib/frameleaf/passkeys';
  import { pointTo } from '$lib/frameleaf/point-to';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import { eventManager } from '$lib/managers/event-manager.svelte';
  import { serverConfigManager } from '$lib/managers/server-config-manager.svelte';
  import { Route } from '$lib/route';
  import { oauth } from '$lib/utils';
  import { revokeSessionView } from '$lib/utils/session-privacy';
  import { appPath } from '$lib/utils/base-path';
  import { getServerErrorMessage, handleError } from '$lib/utils/handle-error';
  import {
    finishFrameleafSignIn,
    getAuthStatus,
    login,
    redeemFrameleafHandoff,
    type LoginResponseDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiAlertCircleOutline,
    mdiCheckCircleOutline,
    mdiEarth,
    mdiInformationOutline,
    mdiLanConnect,
    mdiServerOutline,
    mdiShieldAccountOutline,
  } from '@mdi/js';
  import { onDestroy, onMount } from 'svelte';
  import { t } from 'svelte-i18n';
  import { takeAuthNotice } from '../auth-notice';
  import type { PageData } from './$types';

  type InvalidTarget = 'email' | 'password' | 'both' | null;

  interface LoginPageProps {
    data: PageData;
  }

  let { data }: LoginPageProps = $props();

  let credential = $state('');
  let secret = $state('');
  let formError = $state('');
  let invalidTarget = $state<InvalidTarget>(null);
  let providerError = $state('');
  let isSubmitting = $state(false);
  let isCheckingOAuth = $state(true);
  let showForgotHelp = $state(false);
  let keepSignedIn = $state(true);
  let shakeCard = $state(false);
  let twoFactorChallenge = $state<{ token: string; email: string } | null>(null);
  let showPasswordChangedBanner = $state(false);

  let isFrameleafPending = $state(false);
  let frameleafAuthError = $state('');
  let preferRemote = $state(false);

  let passkeyVisible = $state(false);
  let passkeyAvailable = $state(false);
  let passkeyPending = $state(false);

  let mounted = true;
  const isActive = () => mounted;
  onDestroy(() => {
    mounted = false;
  });

  const browserSupportsPasskeys = passkeysInThisBrowser().ok;

  const config = $derived(serverConfigManager.value);
  const publicSettings = $derived(data.publicConfig);
  const frameleafAuth = $derived(publicSettings.frameleaf);
  const isRelayMode = $derived(frameleafAuth.signInRequired);
  const frameleafButtonLabel = $derived(publicSettings.frameleafCloud.signIn.buttonText);
  const offerFrameleafLocally = $derived(
    frameleafAuth.signInAvailable && publicSettings.frameleafCloud.signIn.showOnLocalLogin,
  );
  const isExtensionFlow = $derived(
    appPath(new URL(String(data.continueUrl), data.serverUrl).pathname) === '/auth/allow-extension',
  );
  const secureOrigin = $derived(serverConfigManager.value.externalDomain || frameleafAuth.signInOrigin);
  const lanHostLabel = $derived.by(() => {
    if (!frameleafAuth.localUrl) {
      return '';
    }
    try {
      return new URL(frameleafAuth.localUrl).host;
    } catch {
      return '';
    }
  });
  const relayHostLabel = $derived(frameleafAuth.relayHost ?? new URL(data.serverUrl).host);
  const hasAnyExternalMethod = $derived(publicSettings.oauth.enabled || offerFrameleafLocally);
  const hasNoSignInMethods = $derived(!publicSettings.passwordLogin.enabled && !hasAnyExternalMethod);

  /** Frameleaf 2.0: what is missing is said at its field, and the focus goes there. */
  const missingAt = (field: 'email' | 'password') => (look.isV2 && invalidTarget === field ? formError : '');
  forgetMessages(
    () => ({ email: [credential, missingAt('email')], password: [secret, missingAt('password')] }),
    () => {
      // both, or the words would move up into the general line
      formError = '';
      invalidTarget = null;
    },
  );
  const pointToProblem = (selector: string) => {
    if (look.isV2) {
      void pointTo(selector);
    }
  };

  const resolveContinueUrl = () => (oauth.isCallback(location) ? getOAuthContinue(data.continueUrl) : data.continueUrl);

  const buildSetupContinue = () => {
    const safePath = Route.setupContinue(resolveContinueUrl(), location.href);
    return safePath === Route.photos() ? undefined : safePath;
  };

  const completeNavigation = async (user: LoginResponseDto, overrideTarget?: string) => {
    if (!mounted) {
      return;
    }
    const target = overrideTarget ?? resolveContinueUrl();
    await goto(target, { invalidateAll: true });
    clearRememberMePreference({ keepContinue: true });
    eventManager.emit('AuthLogin', user);
  };

  const navigateToOnboarding = () => goto(Route.onboarding({ continue: buildSetupContinue() }));
  const navigateToPasswordChange = () => goto(Route.changePassword({ continue: buildSetupContinue() }));

  const finalizeSignIn = async (user: LoginResponseDto) => {
    if (!mounted) {
      return;
    }
    if (user.isAdmin) {
      const status = await getAuthStatus().catch(() => undefined);
      if (!mounted) {
        return;
      }
      if (!status || status.localPasswordRequired) {
        await goto(Route.changePassword({ local: '1', continue: buildSetupContinue() }), { invalidateAll: true });
        return;
      }
    }
    if (!user.isOnboarded) {
      await navigateToOnboarding();
      return;
    }
    await completeNavigation(user);
  };

  const completePasswordSignIn = async (user: LoginResponseDto, overrideTarget?: string) => {
    if (!mounted) {
      return;
    }
    if (user.isAdmin && !config.isOnboarded) {
      await navigateToOnboarding();
      return;
    }
    if (!user.isAdmin && user.shouldChangePassword) {
      await navigateToPasswordChange();
      return;
    }
    if (!user.isOnboarded) {
      await navigateToOnboarding();
      return;
    }
    await completeNavigation(user, overrideTarget);
  };

  const beginFrameleafFlow = async (bounce?: { returnTo: string; nonce: string }, verified?: boolean) => {
    isFrameleafPending = true;
    frameleafAuthError = '';

    if (!setRememberMePreference(keepSignedIn) || !setOAuthContinue(data.continueUrl)) {
      frameleafAuthError = $t('frameleaf_auth_error_storage_sign_in');
      isFrameleafPending = false;
      return;
    }

    try {
      await startFrameleaf('sign-in', location, bounce, isActive, verified);
    } catch (error) {
      if (!mounted) {
        return;
      }
      clearOAuthContinue();
      isFrameleafPending = false;
      frameleafAuthError = getServerErrorMessage(error) || $t('frameleaf_auth_frameleaf_failed');
    }
  };

  const launchFrameleafAuth = async (preferPasskey: boolean) => {
    const origin = frameleafAuth.signInOrigin;
    if (origin && new URL(origin).origin !== location.origin) {
      isFrameleafPending = true;
      location.assign(bounceUrl(origin, location, keepSignedIn, preferPasskey || undefined));
      return;
    }
    await beginFrameleafFlow(undefined, preferPasskey || undefined);
  };

  onMount(async () => {
    const pendingNotice = takeAuthNotice();
    if (pendingNotice?.kind === 'password-changed') {
      showPasswordChangedBanner = true;
      credential = pendingNotice.email;
    }

    const isCallbackPage = oauth.isCallback(location);
    const frameleafCallbackRequest = isCallbackPage ? takeFrameleafCallbackRequest(location.href) : null;
    if (isCallbackPage) {
      restoreOAuthRequest(location.href);
    }
    keepSignedIn = rememberMePreference();

    const handoffCode = takeHandoffCode(location);
    if (handoffCode) {
      try {
        const user = await redeemFrameleafHandoff({
          frameleafHandoffRedeemDto: { code: handoffCode, rememberMe: keepSignedIn },
        });
        await finalizeSignIn(user);
      } catch (error) {
        if (!mounted) {
          return;
        }
        frameleafAuthError = getServerErrorMessage(error) || $t('frameleaf_auth_frameleaf_failed');
        isCheckingOAuth = false;
      }
      return;
    }

    const bounceInfo = bounceReturn(location);
    if (bounceInfo && frameleafAuth.signInAvailable && !isCallbackPage) {
      const searchParams = new URLSearchParams(location.search);
      keepSignedIn = searchParams.get(REMEMBER_PARAM) !== '0';
      await beginFrameleafFlow(bounceInfo, searchParams.get(VERIFIED_PARAM) === '1');
      isCheckingOAuth = false;
      return;
    }

    if (frameleafCallbackRequest?.purpose === 'sign-in') {
      try {
        const user = await finishFrameleafSignIn({
          oAuthCallbackDto: { url: location.href, rememberMe: keepSignedIn },
        });
        if (!mounted) {
          return;
        }
        if (frameleafCallbackRequest.bounce) {
          try {
            await handBack(frameleafCallbackRequest.bounce, isActive);
            return;
          } catch {
            // Fall through and stay signed in on this origin when home handback is rejected.
          }
        }
        await finalizeSignIn(user);
      } catch (error) {
        if (!mounted) {
          return;
        }
        clearOAuthContinue();
        frameleafAuthError = getServerErrorMessage(error) || $t('frameleaf_auth_frameleaf_failed');
        isCheckingOAuth = false;
      }
      return;
    }

    if (!publicSettings.oauth.enabled || isRelayMode) {
      isCheckingOAuth = false;
      return;
    }

    if (isCallbackPage) {
      try {
        const user = await oauth.login(location, keepSignedIn);
        if (!mounted) {
          return;
        }
        if (data.signedInUserId && data.signedInUserId !== user.userId) {
          // the provider signed in another person: nothing of the last one may stay on screen
          revokeSessionView(String(resolveContinueUrl()));
          return;
        }
        if (!user.isOnboarded) {
          await navigateToOnboarding();
          return;
        }
        await completeNavigation(user);
      } catch (error) {
        if (!mounted) {
          return;
        }
        console.error('Error [login-form] [oauth.callback]', error);
        // someone who only had to sign in again is still signed in: a reload takes them back where they were
        if (!data.signedInUserId) {
          clearOAuthContinue();
        }
        providerError = getServerErrorMessage(error) || $t('errors.unable_to_complete_oauth_login');
        isCheckingOAuth = false;
      }
      return;
    }

    try {
      const shouldAutoLaunch =
        (publicSettings.oauth.autoLaunch && !oauth.isAutoLaunchDisabled(location)) ||
        oauth.isAutoLaunchEnabled(location);
      if (shouldAutoLaunch) {
        const targetContinue = data.continueUrl;
        if (!setRememberMePreference(keepSignedIn) || !setOAuthContinue(targetContinue)) {
          providerError = $t('frameleaf_auth_error_storage_sign_in');
          isCheckingOAuth = false;
          return;
        }
        await goto(Route.login({ continue: String(targetContinue), autoLaunch: 0 }), { replaceState: true });
        if (mounted) {
          await oauth.authorize(location, isActive);
        }
        return;
      }
    } catch (error) {
      if (!mounted) {
        return;
      }
      handleError(error, $t('errors.unable_to_connect'));
    }

    isCheckingOAuth = false;
  });

  const submitPasswordLogin = async (event: SubmitEvent) => {
    event.preventDefault();
    if (!mounted || isSubmitting) {
      return;
    }

    const trimmedCredential = credential.trim();
    if (!trimmedCredential) {
      formError = $t('frameleaf_auth_error_email_or_username_required');
      invalidTarget = 'email';
      pointToProblem('#auth-email');
      return;
    }
    if (!secret) {
      formError = $t('frameleaf_auth_error_password_required');
      invalidTarget = 'password';
      pointToProblem('#auth-password');
      return;
    }
    if (!setRememberMePreference(keepSignedIn)) {
      formError = $t('frameleaf_auth_error_storage_session_choice');
      invalidTarget = null;
      return;
    }

    formError = '';
    invalidTarget = null;
    showPasswordChangedBanner = false;
    isSubmitting = true;

    try {
      const user = await login({
        loginCredentialDto: {
          email: trimmedCredential,
          password: secret,
          rememberMe: keepSignedIn,
          twoFactor: true,
          capabilities: ['password_change'],
        },
      });
      if (!mounted) {
        return;
      }
      if (user.twoFactorRequired && user.twoFactorToken) {
        twoFactorChallenge = { token: user.twoFactorToken, email: trimmedCredential };
        secret = '';
        return;
      }
      await completePasswordSignIn(user);
    } catch (error) {
      if (!mounted) {
        return;
      }
      formError = getServerErrorMessage(error) || $t('errors.incorrect_email_or_password');
      invalidTarget = 'both';
      secret = '';
      if (look.isV2) {
        pointToProblem('#auth-password');
      } else {
        shakeCard = true;
      }
    } finally {
      if (mounted) {
        isSubmitting = false;
      }
    }
  };

  const exitTwoStep = () => {
    twoFactorChallenge = null;
    secret = '';
    formError = '';
    invalidTarget = null;
  };

  const startOAuthProvider = async () => {
    isCheckingOAuth = true;
    providerError = '';

    if (!setRememberMePreference(keepSignedIn) || !setOAuthContinue(data.continueUrl)) {
      providerError = $t('frameleaf_auth_error_storage_sign_in');
      isCheckingOAuth = false;
      return;
    }

    const authorized = await oauth.authorize(location, isActive, !!data.signedInUserId);
    if (!mounted) {
      return;
    }
    if (!authorized) {
      clearOAuthContinue();
      isCheckingOAuth = false;
      providerError = $t('errors.unable_to_login_with_oauth');
    }
  };

  const switchToLocalNetwork = () => {
    if (frameleafAuth.localUrl) {
      location.assign(new URL(Route.login(), frameleafAuth.localUrl).href);
    }
  };
</script>

{#snippet frameleafAction(focusOnMount: boolean)}
  {#if frameleafAuthError}
    <p class="auth-error" role="alert">
      <Icon icon={mdiAlertCircleOutline} size="16" />
      <span>{frameleafAuthError}</span>
    </p>
  {/if}
  <!-- svelte-ignore a11y_autofocus (primary action in remote-access sign-in) -->
  <button
    type="button"
    class="button auth-frameleaf"
    autofocus={focusOnMount}
    disabled={isSubmitting || isFrameleafPending}
    onclick={() => void launchFrameleafAuth(false)}
  >
    {#if look.isV2}<FrameleafSymbol size={18} />{:else}<Logo variant="icon" size="tiny" decorative />{/if}
    {isFrameleafPending ? $t('frameleaf_auth_opening_frameleaf') : frameleafButtonLabel}
  </button>
  {#if !browserSupportsPasskeys && frameleafAuth.signInAvailable}
    <button
      type="button"
      class="auth-link"
      disabled={isSubmitting || isFrameleafPending}
      onclick={() => void launchFrameleafAuth(true)}
    >
      {$t('frameleaf_auth_use_frameleaf_passkey')}
    </button>
  {/if}
{/snippet}

{#if twoFactorChallenge}
  <AuthShell hero="summit">
    {#key twoFactorChallenge.token}
      <TwoStepCodeStep
        email={twoFactorChallenge.email}
        twoFactorToken={twoFactorChallenge.token}
        onBack={exitTwoStep}
        onSignedIn={(user, generateNewCodes) =>
          void completePasswordSignIn(
            user,
            generateNewCodes ? commandCenterUrl('privacy', 'two-step', { show: 'new-codes' }) : undefined,
          )}
      />
    {/key}
  </AuthShell>
{:else}
  <AuthShell hero="summit" arrive>
    <div class="auth-heading hero">
      <h1>{$t('frameleaf_auth_welcome_title')}</h1>
      <p>{$t('frameleaf_auth_welcome_body')}</p>
    </div>

    {#if publicSettings.server.loginPageMessage.trim()}
      <div class="auth-info">
        <WelcomeMessage
          message={publicSettings.server.loginPageMessage}
          format={publicSettings.server.loginPageMessageFormat ?? 'plain'}
        />
      </div>
    {/if}

    {#if isCheckingOAuth}
      <p class="auth-info" role="status">
        <Icon icon={mdiInformationOutline} size="16" />
        <span>{$t('frameleaf_auth_oauth_connecting')}</span>
      </p>
    {:else if isRelayMode}
      {#if frameleafAuth.sameNetwork && lanHostLabel && !preferRemote}
        <div class="auth-lan" role="status">
          <Icon icon={mdiLanConnect} size="18" />
          <div>
            <strong>{$t('frameleaf_auth_same_network_title')}</strong>
            <span>{$t('frameleaf_auth_same_network_body')}</span>
          </div>
          <div class="auth-lan-actions">
            <button type="button" class="button primary" onclick={switchToLocalNetwork}>
              {$t('frameleaf_auth_continue_on', { values: { host: lanHostLabel } })}
            </button>
            <button type="button" class="auth-link" onclick={() => (preferRemote = true)}>
              {$t('frameleaf_auth_stay_remote')}
            </button>
          </div>
        </div>
      {/if}

      <div class="auth-card auth-form">
        <p class="auth-info">
          <Icon icon={mdiInformationOutline} size="16" />
          <span>{passkeyVisible ? $t('frameleaf_passkey_relay_note') : $t('frameleaf_auth_relay_note')}</span>
        </p>

        {#if publicSettings.passwordLogin.enabled}
          <PasskeySignIn
            rememberMe={keepSignedIn}
            disabled={isFrameleafPending}
            onSignedIn={finalizeSignIn}
            onBusy={(busy) => (passkeyPending = busy)}
            onShown={(shown) => (passkeyVisible = shown)}
          />
        {/if}

        {#if frameleafAuth.signInAvailable}
          {@render frameleafAction(true)}
          <label class="auth-check">
            <input type="checkbox" bind:checked={keepSignedIn} />
            {$t('frameleaf_auth_keep_signed_in')}
          </label>
        {:else}
          <p class="auth-error" role="alert">
            <Icon icon={mdiAlertCircleOutline} size="16" />
            <span>{$t('frameleaf_auth_frameleaf_unavailable')}</span>
          </p>
        {/if}
      </div>
    {:else}
      <form
        class="auth-card auth-form"
        class:auth-shake={shakeCard}
        onanimationend={() => (shakeCard = false)}
        onsubmit={submitPasswordLogin}
        novalidate
      >
        {#if isExtensionFlow}
          <p class="auth-info" role="note">
            <Icon icon={mdiInformationOutline} size="16" />
            <span>{$t('frameleaf_auth_extension_note')}</span>
          </p>
        {/if}

        {#if publicSettings.passwordLogin.enabled}
          {#if showPasswordChangedBanner}
            <p class="auth-info auth-success" role="status">
              <Icon icon={mdiCheckCircleOutline} size="16" />
              <span>{$t('frameleaf_auth_password_changed')}</span>
            </p>
          {/if}

          {#if formError && !missingAt('email') && !missingAt('password')}
            <p class="auth-error" role="alert">
              <Icon icon={mdiAlertCircleOutline} size="16" />
              <span>{formError}</span>
            </p>
          {/if}

          <div class="auth-field">
            <label for="auth-email">{$t('frameleaf_auth_email_or_username')}</label>
            <!-- svelte-ignore a11y_autofocus (initial sign-in identifier field) -->
            <input
              id="auth-email"
              name="email"
              type="text"
              autocapitalize="none"
              autocorrect="off"
              spellcheck="false"
              autocomplete={browserSupportsPasskeys ? 'username webauthn' : 'username'}
              autofocus
              bind:value={credential}
              aria-invalid={(Boolean(formError) && (invalidTarget === 'email' || invalidTarget === 'both')) ||
                undefined}
              aria-describedby={missingAt('email') ? 'auth-email-error' : undefined}
              placeholder={$t('frameleaf_auth_email_or_username_placeholder')}
            />
            {#if missingAt('email')}
              <span class="auth-field-problem" id="auth-email-error" role="alert">{missingAt('email')}</span>
            {/if}
          </div>

          <AuthPasswordField
            id="auth-password"
            label={$t('frameleaf_auth_password')}
            autocomplete="current-password"
            bind:value={secret}
            invalid={Boolean(formError) && (invalidTarget === 'password' || invalidTarget === 'both')}
            error={missingAt('password')}
          />

          <div class="auth-row">
            <label class="auth-check">
              <input type="checkbox" bind:checked={keepSignedIn} />
              {$t('frameleaf_auth_keep_signed_in')}
            </label>
            <button
              type="button"
              class="auth-link"
              aria-expanded={showForgotHelp}
              onclick={() => (showForgotHelp = !showForgotHelp)}
            >
              {$t('frameleaf_auth_forgot_password')}
            </button>
          </div>

          {#if showForgotHelp}
            <p class="auth-info">
              <Icon icon={mdiInformationOutline} size="16" />
              <span>{$t('frameleaf_auth_forgot_password_help')}</span>
            </p>
          {/if}

          <button type="submit" class="button primary auth-submit" disabled={isSubmitting || passkeyPending}>
            {isSubmitting ? $t('frameleaf_auth_signing_in') : $t('frameleaf_auth_sign_in')}
          </button>

          {#if passkeyAvailable && !hasAnyExternalMethod}
            <div class="auth-divider" aria-hidden="true">{$t('frameleaf_auth_or')}</div>
          {/if}
        {/if}

        {#if publicSettings.passwordLogin.enabled && hasAnyExternalMethod}
          <div class="auth-divider" aria-hidden="true">{$t('frameleaf_auth_or')}</div>
        {/if}

        {#if publicSettings.passwordLogin.enabled}
          <PasskeySignIn
            rememberMe={keepSignedIn}
            autofill
            secureUrl={secureOrigin}
            disabled={isSubmitting}
            onSignedIn={finalizeSignIn}
            onBusy={(busy) => (passkeyPending = busy)}
            onShown={(shown, offered) => {
              passkeyVisible = shown;
              passkeyAvailable = offered;
            }}
          />
        {/if}

        {#if hasAnyExternalMethod}
          {#if !publicSettings.passwordLogin.enabled}
            <label class="auth-check">
              <input type="checkbox" bind:checked={keepSignedIn} />
              {$t('frameleaf_auth_keep_signed_in')}
            </label>
          {/if}

          {#if offerFrameleafLocally}
            {@render frameleafAction(false)}
          {/if}

          {#if publicSettings.oauth.enabled}
            {#if providerError}
              <p class="auth-error" role="alert">
                <Icon icon={mdiAlertCircleOutline} size="16" />
                <span>{providerError}</span>
              </p>
            {/if}
            <button
              type="button"
              class="button auth-oauth"
              disabled={isSubmitting || isCheckingOAuth}
              onclick={startOAuthProvider}
            >
              <Icon icon={mdiShieldAccountOutline} size="20" />
              {publicSettings.oauth.buttonText}
            </button>
          {/if}

          {#if offerFrameleafLocally}
            <p class="auth-note auth-frameleaf-note">{$t('frameleaf_auth_frameleaf_optional')}</p>
          {/if}
        {/if}

        {#if hasNoSignInMethods}
          <p class="auth-error" role="alert">
            <Icon icon={mdiAlertCircleOutline} size="16" />
            <span>{$t('login_has_been_disabled')}</span>
          </p>
        {/if}
      </form>
    {/if}

    {#if isRelayMode}
      <div class="auth-server">
        <Icon icon={mdiEarth} size="16" />
        <span>{$t('frameleaf_auth_remote_access')}</span>
        <code>{relayHostLabel}</code>
      </div>
    {:else}
      <div class="auth-server">
        <Icon icon={mdiServerOutline} size="16" />
        <span>{$t('frameleaf_auth_server')}</span>
        <code>{data.serverUrl}</code>
      </div>
    {/if}

    <!-- FL-2371: at a plain home address, move to the server's secure address before a password is typed. -->
    <LocalHttpsSwitch />

    {#if config.accountRequests && !isExtensionFlow}
      <p class="auth-row account-request-prompt">
        <span class="auth-note">{$t('frameleaf_account_request_new_here')}</span>
        <a class="auth-link" href={Route.requestAccount()}>{$t('frameleaf_account_request_link')}</a>
      </p>
    {/if}
  </AuthShell>
{/if}

<style>
  .account-request-prompt {
    justify-content: flex-start;
    margin: 0;
  }
</style>
