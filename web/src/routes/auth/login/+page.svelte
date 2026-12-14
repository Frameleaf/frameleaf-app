<script lang="ts">
  import { appPath } from '$lib/utils/base-path';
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
  import { goto } from '$app/navigation';
  import AuthShell from '$lib/components/frameleaf/AuthShell.svelte';
  import AuthPasswordField from '$lib/components/frameleaf/AuthPasswordField.svelte';
  import Logo from '$lib/components/frameleaf/Logo.svelte';
  import PasskeySignIn from '$lib/components/frameleaf/PasskeySignIn.svelte';
  import TwoStepCodeStep from '$lib/components/frameleaf/TwoStepCodeStep.svelte';
  import WelcomeMessage from '$lib/components/frameleaf/WelcomeMessage.svelte';
  import {
    clearRememberMePreference,
    clearOAuthContinue,
    getOAuthContinue,
    rememberMePreference,
    restoreOAuthRequest,
    setOAuthContinue,
    setRememberMePreference,
  } from '$lib/frameleaf/auth-session-preference';
  import {
    REMEMBER_PARAM,
    VERIFIED_PARAM,
    bounceReturn,
    bounceUrl,
    handBack,
    startFrameleaf,
    takeFrameleafCallbackRequest,
    takeHandoffCode,
  } from '$lib/frameleaf/frameleaf-sign-in';
  import { passkeysInThisBrowser } from '$lib/frameleaf/passkeys';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import { eventManager } from '$lib/managers/event-manager.svelte';
  import { serverConfigManager } from '$lib/managers/server-config-manager.svelte';
  import { Route } from '$lib/route';
  import { oauth } from '$lib/utils';
  import { getServerErrorMessage, handleError } from '$lib/utils/handle-error';
  import {
    finishFrameleafSignIn,
    getAuthStatus,
    login,
    redeemFrameleafHandoff,
    type LoginResponseDto,
  } from '@frameleaf/sdk';
  import { onDestroy, onMount } from 'svelte';
  import { t } from 'svelte-i18n';
  import { takeAuthNotice } from '../auth-notice';
  import type { PageData } from './$types';

  let { data }: { data: PageData } = $props();
  let errorMessage = $state('');
  /** Which field the message is about, so only that one is marked: an empty password must not turn the email red. */
  let errorField = $state<'email' | 'password' | 'both' | null>(null);
  let email = $state('');
  let password = $state('');
  let oauthError = $state('');
  let loading = $state(false);
  let oauthLoading = $state(true);
  let forgot = $state(false);
  let rememberMe = $state(true);
  /** A rejected sign-in nudges the card once (auth.css; no movement under Reduce Motion). */
  let rejected = $state(false);
  let alive = true;
  const isCurrent = () => alive;
  onDestroy(() => {
    alive = false;
  });
  /**
   * FL-831: the password was right and the account uses two-step sign-in: the code step shows with the
   * token that proves the password, kept in memory only.
   */
  let twoStep = $state<{ token: string; email: string } | null>(null);
  /** Set when a forced password change just ended the session (change-password page). */
  let passwordChanged = $state(false);

  const serverConfig = $derived(serverConfigManager.value);
  /** FL-655: signing in from Save to Frameleaf, in the browser's sign-in window; Allow comes next. */
  const forExtension = $derived(
    appPath(new URL(String(data.continueUrl), data.serverUrl).pathname) === '/auth/allow-extension',
  );
  const publicConfig = $derived(data.publicConfig);

  // FL-158: Sign in with Frameleaf. Through remote access it is the only way in; at home it is offered
  // when the administrator turned "Show Sign in with Frameleaf at home" on.
  const frameleaf = $derived(publicConfig.frameleaf);
  const relayOnly = $derived(frameleaf.signInRequired);
  const frameleafButtonText = $derived(publicConfig.frameleafCloud.signIn.buttonText);
  const showFrameleafAtHome = $derived(
    frameleaf.signInAvailable && publicConfig.frameleafCloud.signIn.showOnLocalLogin,
  );
  let frameleafLoading = $state(false);
  let frameleafError = $state('');
  let stayRemote = $state(false);
  // FL-859: Sign in with a passkey, at home and through remote access (owner, 2026-11-07)
  let passkeyShown = $state(false);
  /** A passkey can be used here; false when only the note saying it cannot is shown. */
  let passkeyOffered = $state(false);
  let passkeyBusy = $state(false);
  const passkeysHere = passkeysInThisBrowser().ok;
  /** The secure address the http note links to: the external domain, else the Frameleaf address. */
  const secureUrl = $derived(serverConfigManager.value.externalDomain || frameleaf.signInOrigin);
  const localHost = $derived.by(() => {
    try {
      return frameleaf.localUrl ? new URL(frameleaf.localUrl).host : '';
    } catch {
      return '';
    }
  });

  const onSuccess = async (user: LoginResponseDto, continueTo?: string) => {
    if (!alive) {
      return;
    }
    await goto(continueTo ?? (oauth.isCallback(location) ? getOAuthContinue(data.continueUrl) : data.continueUrl), {
      invalidateAll: true,
    });
    // FL-80: the continue address is cleared once a navigation lands outside the login page (the root
    // layout). The sign-in's auth change reloads this page's data, and that reload can supersede the
    // navigation above and redirect from here instead: it reads the address again and must find it.
    // Cleared here or when this page unmounts, it sent the callback to the library instead.
    clearRememberMePreference({ keepContinue: true });
    eventManager.emit('AuthLogin', user);
  };

  const onFirstLogin = () => goto(Route.changePassword({ continue: setupContinue() }));
  /**
   * FL-146 (FL-30): the page the person asked for, carried through the one-time setup so they land on
   * it afterwards; nothing when that is the Library anyway.
   */
  const setupContinue = () => {
    const requested = oauth.isCallback(location) ? getOAuthContinue(data.continueUrl) : data.continueUrl;
    const path = Route.setupContinue(requested, location.href);
    return path === Route.photos() ? undefined : path;
  };
  const onOnboarding = () => goto(Route.onboarding({ continue: setupContinue() }));

  const finishUser = async (user: LoginResponseDto) => {
    if (!alive) {
      return;
    }
    if (user.isAdmin) {
      const status = await getAuthStatus().catch(() => undefined);
      if (!alive) {
        return;
      }
      // The setup page can retry an unavailable status without losing the authenticated session.
      if (!status || status.localPasswordRequired) {
        await goto(Route.changePassword({ local: '1', continue: setupContinue() }), { invalidateAll: true });
        return;
      }
    }
    if (!user.isOnboarded) {
      await onOnboarding();
      return;
    }
    await onSuccess(user);
  };

  onMount(async () => {
    const notice = takeAuthNotice();
    if (notice?.kind === 'password-changed') {
      passwordChanged = true;
      email = notice.email;
    }
    const frameleafRequest = oauth.isCallback(location) ? takeFrameleafCallbackRequest(location.href) : null;
    const frameleafCallback = frameleafRequest?.purpose ?? null;
    if (oauth.isCallback(location)) {
      // FL-80: a callback that lands in another tab takes the choices its sign-in started with
      restoreOAuthRequest(location.href);
    }
    rememberMe = rememberMePreference();

    // FL-167: back on the home address with a code from the public address's sign-in
    const handoff = takeHandoffCode(location);
    if (handoff) {
      try {
        await finishUser(await redeemFrameleafHandoff({ frameleafHandoffRedeemDto: { code: handoff, rememberMe } }));
        return;
      } catch (error) {
        if (!alive) {
          return;
        }
        frameleafError = getServerErrorMessage(error) || $t('frameleaf_auth_frameleaf_failed');
        oauthLoading = false;
        return;
      }
    }

    // FL-167: sent here from a home address to sign in with Frameleaf, then to go back there
    const bounce = bounceReturn(location);
    if (bounce && frameleaf.signInAvailable && !oauth.isCallback(location)) {
      rememberMe = new URLSearchParams(location.search).get(REMEMBER_PARAM) !== '0';
      await startFrameleafFrom(bounce, new URLSearchParams(location.search).get(VERIFIED_PARAM) === '1');
      oauthLoading = false;
      return;
    }

    if (frameleafCallback === 'sign-in') {
      try {
        const user = await finishFrameleafSignIn({ oAuthCallbackDto: { url: location.href, rememberMe } });
        if (!alive) {
          return;
        }
        if (frameleafRequest?.bounce) {
          try {
            await handBack(frameleafRequest.bounce, isCurrent);
            return;
          } catch {
            // the home address is not published any more: stay signed in here
          }
        }
        await finishUser(user);
        return;
      } catch (error) {
        if (!alive) {
          return;
        }
        clearOAuthContinue();
        frameleafError = getServerErrorMessage(error) || $t('frameleaf_auth_frameleaf_failed');
        oauthLoading = false;
        return;
      }
    }
    // the administrator's own provider is not offered through remote access
    if (!publicConfig.oauth.enabled || relayOnly) {
      oauthLoading = false;
      return;
    }

    if (oauth.isCallback(location)) {
      try {
        const user = await oauth.login(location, rememberMe);
        if (!alive) {
          return;
        }
        // Upstream behaviour: an OAuth user is never sent to the forced password change.
        if (!user.isOnboarded) {
          await onOnboarding();
          return;
        }
        await onSuccess(user);
        return;
      } catch (error) {
        if (!alive) {
          return;
        }
        console.error('Error [login-form] [oauth.callback]', error);
        clearOAuthContinue();
        oauthError = getServerErrorMessage(error) || $t('errors.unable_to_complete_oauth_login');
        oauthLoading = false;
        return;
      }
    }

    try {
      if (
        (publicConfig.oauth.autoLaunch && !oauth.isAutoLaunchDisabled(location)) ||
        oauth.isAutoLaunchEnabled(location)
      ) {
        const continueUrl = data.continueUrl;
        if (!setRememberMePreference(rememberMe) || !setOAuthContinue(continueUrl)) {
          oauthError = $t('frameleaf_auth_error_storage_sign_in');
          oauthLoading = false;
          return;
        }
        await goto(Route.login({ continue: String(continueUrl), autoLaunch: 0 }), { replaceState: true });
        if (alive) {
          await oauth.authorize(location, isCurrent);
        }
        return;
      }
    } catch (error) {
      if (!alive) {
        return;
      }
      handleError(error, $t('errors.unable_to_connect'));
    }
    oauthLoading = false;
  });

  const handleLogin = async () => {
    if (!alive || loading) {
      return;
    }
    // The server validates the address or username (FL-790: a value without @ signs in by username).
    const address = email.trim();
    if (!address) {
      errorMessage = $t('frameleaf_auth_error_email_or_username_required');
      errorField = 'email';
      return;
    }
    if (!password) {
      errorMessage = $t('frameleaf_auth_error_password_required');
      errorField = 'password';
      return;
    }
    if (!setRememberMePreference(rememberMe)) {
      errorMessage = $t('frameleaf_auth_error_storage_session_choice');
      errorField = null;
      return;
    }
    try {
      errorMessage = '';
      errorField = null;
      passwordChanged = false;
      loading = true;
      const user = await login({
        loginCredentialDto: {
          email: address,
          password,
          rememberMe,
          twoFactor: true,
          // FL-2100: this page can ask for the new password an administrator required
          capabilities: ['password_change'],
        },
      });
      if (!alive) {
        return;
      }
      if (user.twoFactorRequired && user.twoFactorToken) {
        twoStep = { token: user.twoFactorToken, email: address };
        password = '';
        return;
      }
      await afterPassword(user);
    } catch (error) {
      if (!alive) {
        return;
      }
      errorMessage = getServerErrorMessage(error) || $t('errors.incorrect_email_or_password');
      errorField = 'both';
      password = '';
      rejected = true;
    } finally {
      if (alive) {
        loading = false;
      }
    }
  };

  /** Signed in with the password (and, when it is on, the two-step code). */
  const afterPassword = async (user: LoginResponseDto, continueTo?: string) => {
    if (!alive) {
      return;
    }
    if (user.isAdmin && !serverConfig.isOnboarded) {
      await onOnboarding();
      return;
    }
    if (!user.isAdmin && user.shouldChangePassword) {
      await onFirstLogin();
      return;
    }
    if (!user.isOnboarded) {
      await onOnboarding();
      return;
    }
    await onSuccess(user, continueTo);
  };

  /** FL-831: back from the code step to the password, keeping the email. */
  const leaveTwoStep = () => {
    twoStep = null;
    password = '';
    errorMessage = '';
    errorField = null;
  };

  const handleOAuthLogin = async () => {
    oauthLoading = true;
    oauthError = '';
    if (!setRememberMePreference(rememberMe) || !setOAuthContinue(data.continueUrl)) {
      oauthError = $t('frameleaf_auth_error_storage_sign_in');
      oauthLoading = false;
      return;
    }
    const success = await oauth.authorize(location, isCurrent);
    if (!alive) {
      return;
    }
    if (!success) {
      clearOAuthContinue();
      oauthLoading = false;
      oauthError = $t('errors.unable_to_login_with_oauth');
    }
  };

  const startFrameleafFrom = async (bounce?: { returnTo: string; nonce: string }, verified?: boolean) => {
    frameleafLoading = true;
    frameleafError = '';
    if (!setRememberMePreference(rememberMe) || !setOAuthContinue(data.continueUrl)) {
      frameleafError = $t('frameleaf_auth_error_storage_sign_in');
      frameleafLoading = false;
      return;
    }
    try {
      await startFrameleaf('sign-in', location, bounce, isCurrent, verified);
    } catch (error) {
      if (!alive) {
        return;
      }
      clearOAuthContinue();
      frameleafLoading = false;
      frameleafError = getServerErrorMessage(error) || $t('frameleaf_auth_frameleaf_failed');
    }
  };

  // FL-167: a home address is not a registered sign-in address: sign in on the public one, then come back
  const handleFrameleafLogin = async () => {
    const signInOrigin = frameleaf.signInOrigin;
    if (signInOrigin && new URL(signInOrigin).origin !== location.origin) {
      frameleafLoading = true;
      location.assign(bounceUrl(signInOrigin, location, rememberMe));
      return;
    }
    await startFrameleafFrom();
  };

  // a local passkey can't exist at this address (an IP, http or a home name): use the one Frameleaf holds
  const handleFrameleafPasskey = async () => {
    const signInOrigin = frameleaf.signInOrigin;
    if (signInOrigin && new URL(signInOrigin).origin !== location.origin) {
      frameleafLoading = true;
      location.assign(bounceUrl(signInOrigin, location, rememberMe, true));
      return;
    }
    await startFrameleafFrom(undefined, true);
  };

  const continueAtHome = () => {
    if (frameleaf.localUrl) {
      location.assign(new URL(Route.login(), frameleaf.localUrl).href);
    }
  };

  const onsubmit = async (event: SubmitEvent) => {
    event.preventDefault();
    await handleLogin();
  };
</script>

{#snippet frameleafButton(autofocus: boolean)}
  {#if frameleafError}<p class="auth-error" role="alert">
      <Icon icon={mdiAlertCircleOutline} size="16" /><span>{frameleafError}</span>
    </p>{/if}
  <!-- svelte-ignore a11y_autofocus (the only sign-in action through remote access) -->
  <button
    type="button"
    class="button auth-frameleaf"
    {autofocus}
    disabled={loading || frameleafLoading}
    onclick={handleFrameleafLogin}
    ><Logo variant="icon" size="tiny" decorative />{frameleafLoading
      ? $t('frameleaf_auth_opening_frameleaf')
      : frameleafButtonText}</button
  >
  {#if !passkeysHere && frameleaf.signInAvailable}
    <button type="button" class="auth-link" disabled={loading || frameleafLoading} onclick={handleFrameleafPasskey}
      >{$t('frameleaf_auth_use_frameleaf_passkey')}</button
    >
  {/if}
{/snippet}

{#if twoStep}
  <AuthShell hero="summit">
    {#key twoStep.token}
      <TwoStepCodeStep
        email={twoStep.email}
        twoFactorToken={twoStep.token}
        onBack={leaveTwoStep}
        onSignedIn={(user, makeCodes) =>
          void afterPassword(
            user,
            makeCodes ? commandCenterUrl('privacy', 'two-step', { show: 'new-codes' }) : undefined,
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

    {#if publicConfig.server.loginPageMessage.trim()}
      <!-- FL-426: plain text, or web formatting cleaned of scripts and remote content. -->
      <div class="auth-info">
        <WelcomeMessage
          message={publicConfig.server.loginPageMessage}
          format={publicConfig.server.loginPageMessageFormat ?? 'plain'}
        />
      </div>
    {/if}

    {#if oauthLoading}
      <p class="auth-info" role="status">
        <Icon icon={mdiInformationOutline} size="16" /><span>{$t('frameleaf_auth_oauth_connecting')}</span>
      </p>
    {:else if relayOnly}
      {#if frameleaf.sameNetwork && localHost && !stayRemote}
        <div class="auth-lan" role="status">
          <Icon icon={mdiLanConnect} size="18" />
          <div>
            <strong>{$t('frameleaf_auth_same_network_title')}</strong>
            <span>{$t('frameleaf_auth_same_network_body')}</span>
          </div>
          <div class="auth-lan-actions">
            <button type="button" class="button primary" onclick={continueAtHome}
              >{$t('frameleaf_auth_continue_on', { values: { host: localHost } })}</button
            >
            <button type="button" class="auth-link" onclick={() => (stayRemote = true)}
              >{$t('frameleaf_auth_stay_remote')}</button
            >
          </div>
        </div>
      {/if}
      <div class="auth-card auth-form">
        <p class="auth-info">
          <Icon icon={mdiInformationOutline} size="16" /><span
            >{passkeyShown ? $t('frameleaf_passkey_relay_note') : $t('frameleaf_auth_relay_note')}</span
          >
        </p>
        {#if publicConfig.passwordLogin.enabled}
          <PasskeySignIn
            {rememberMe}
            disabled={frameleafLoading}
            onSignedIn={finishUser}
            onBusy={(busy) => (passkeyBusy = busy)}
            onShown={(shown) => (passkeyShown = shown)}
          />
        {/if}
        {#if frameleaf.signInAvailable}
          {@render frameleafButton(true)}
          <label class="auth-check"
            ><input type="checkbox" bind:checked={rememberMe} />{$t('frameleaf_auth_keep_signed_in')}</label
          >
        {:else}
          <p class="auth-error" role="alert">
            <Icon icon={mdiAlertCircleOutline} size="16" /><span>{$t('frameleaf_auth_frameleaf_unavailable')}</span>
          </p>
        {/if}
      </div>
    {:else}
      <form
        class="auth-card auth-form"
        class:auth-shake={rejected}
        onanimationend={() => (rejected = false)}
        {onsubmit}
        novalidate
      >
        {#if forExtension}
          <p class="auth-info" role="note">
            <Icon icon={mdiInformationOutline} size="16" /><span>{$t('frameleaf_auth_extension_note')}</span>
          </p>
        {/if}
        {#if publicConfig.passwordLogin.enabled}
          {#if passwordChanged}
            <p class="auth-info auth-success" role="status">
              <Icon icon={mdiCheckCircleOutline} size="16" /><span>{$t('frameleaf_auth_password_changed')}</span>
            </p>
          {/if}
          {#if errorMessage}<p class="auth-error" role="alert">
              <Icon icon={mdiAlertCircleOutline} size="16" /><span>{errorMessage}</span>
            </p>{/if}
          <div class="auth-field">
            <label for="auth-email">{$t('frameleaf_auth_email_or_username')}</label>
            <!-- svelte-ignore a11y_autofocus (first sign-in field) -->
            <input
              id="auth-email"
              name="email"
              type="text"
              autocapitalize="none"
              autocorrect="off"
              spellcheck="false"
              autocomplete={passkeysHere ? 'username webauthn' : 'username'}
              autofocus
              bind:value={email}
              aria-invalid={(!!errorMessage && (errorField === 'email' || errorField === 'both')) || undefined}
              placeholder={$t('frameleaf_auth_email_or_username_placeholder')}
            />
          </div>
          <AuthPasswordField
            id="auth-password"
            label={$t('frameleaf_auth_password')}
            autocomplete="current-password"
            bind:value={password}
            invalid={!!errorMessage && (errorField === 'password' || errorField === 'both')}
          />
          <div class="auth-row">
            <label class="auth-check"
              ><input type="checkbox" bind:checked={rememberMe} />{$t('frameleaf_auth_keep_signed_in')}</label
            >
            <button type="button" class="auth-link" aria-expanded={forgot} onclick={() => (forgot = !forgot)}
              >{$t('frameleaf_auth_forgot_password')}</button
            >
          </div>
          {#if forgot}
            <p class="auth-info">
              <Icon icon={mdiInformationOutline} size="16" /><span>{$t('frameleaf_auth_forgot_password_help')}</span>
            </p>
          {/if}
          <button type="submit" class="button primary auth-submit" disabled={loading || passkeyBusy}
            >{loading ? $t('frameleaf_auth_signing_in') : $t('frameleaf_auth_sign_in')}</button
          >
          <!-- "Or" only before another way to sign in, never before the note that passkeys need a secure address. -->
          {#if passkeyOffered && !publicConfig.oauth.enabled && !showFrameleafAtHome}
            <div class="auth-divider" aria-hidden="true">{$t('frameleaf_auth_or')}</div>
          {/if}
        {/if}

        {#if publicConfig.passwordLogin.enabled && (publicConfig.oauth.enabled || showFrameleafAtHome)}
          <div class="auth-divider" aria-hidden="true">{$t('frameleaf_auth_or')}</div>
        {/if}
        {#if publicConfig.passwordLogin.enabled}
          <PasskeySignIn
            {rememberMe}
            autofill
            {secureUrl}
            disabled={loading}
            onSignedIn={finishUser}
            onBusy={(busy) => (passkeyBusy = busy)}
            onShown={(shown, offered) => {
              passkeyShown = shown;
              passkeyOffered = offered;
            }}
          />
        {/if}
        {#if publicConfig.oauth.enabled || showFrameleafAtHome}
          {#if !publicConfig.passwordLogin.enabled}
            <label class="auth-check"
              ><input type="checkbox" bind:checked={rememberMe} />{$t('frameleaf_auth_keep_signed_in')}</label
            >
          {/if}
          {#if showFrameleafAtHome}
            {@render frameleafButton(false)}
          {/if}
          {#if publicConfig.oauth.enabled}
            {#if oauthError}<p class="auth-error" role="alert">
                <Icon icon={mdiAlertCircleOutline} size="16" /><span>{oauthError}</span>
              </p>{/if}
            <button
              type="button"
              class="button auth-oauth"
              disabled={loading || oauthLoading}
              onclick={handleOAuthLogin}
              ><Icon icon={mdiShieldAccountOutline} size="20" />{publicConfig.oauth.buttonText}</button
            >
          {/if}
          {#if showFrameleafAtHome}
            <p class="auth-note auth-frameleaf-note">{$t('frameleaf_auth_frameleaf_optional')}</p>
          {/if}
        {/if}
        {#if !publicConfig.passwordLogin.enabled && !publicConfig.oauth.enabled && !showFrameleafAtHome}
          <p class="auth-error" role="alert">
            <Icon icon={mdiAlertCircleOutline} size="16" /><span>{$t('login_has_been_disabled')}</span>
          </p>
        {/if}
      </form>
    {/if}

    {#if relayOnly}
      <div class="auth-server">
        <Icon icon={mdiEarth} size="16" /><span>{$t('frameleaf_auth_remote_access')}</span><code
          >{frameleaf.relayHost ?? new URL(data.serverUrl).host}</code
        >
      </div>
    {:else}
      <div class="auth-server">
        <Icon icon={mdiServerOutline} size="16" /><span>{$t('frameleaf_auth_server')}</span><code>{data.serverUrl}</code
        >
      </div>
    {/if}

    <!-- FL-876: only while an administrator lets people ask (Settings › Users › Account requests). -->
    {#if serverConfig.accountRequests && !forExtension}
      <p class="auth-row auth-request">
        <span class="auth-note">{$t('frameleaf_account_request_new_here')}</span>
        <a class="auth-link" href={Route.requestAccount()}>{$t('frameleaf_account_request_link')}</a>
      </p>
    {/if}
  </AuthShell>
{/if}

<style>
  p.auth-request {
    justify-content: flex-start;
    margin: 0;
  }
</style>
