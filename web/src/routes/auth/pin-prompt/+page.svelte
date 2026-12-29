<script lang="ts">
  import { beforeNavigate, goto } from '$app/navigation';
  import AuthPasswordField from '$lib/components/frameleaf/AuthPasswordField.svelte';
  import AuthShell from '$lib/components/frameleaf/AuthShell.svelte';
  import PinCells from '$lib/components/frameleaf/PinCells.svelte';
  import { forgetMessages } from '$lib/frameleaf/forget-messages.svelte';
  import { look } from '$lib/frameleaf/look.svelte';
  import { reveal, sheet } from '$lib/frameleaf/motion';
  import { pointTo } from '$lib/frameleaf/point-to';
  import {
    SESSION_UNLOCK_TIMEOUT_MS,
    sessionAccess,
    setSessionLockPending,
    trackSessionUnlock,
  } from '$lib/frameleaf/session-access.svelte';
  import { isWrongPinError, requestSessionLock } from '$lib/frameleaf/session-lock';
  import { DURATION } from '$lib/frameleaf/tokens';
  import { eventManager } from '$lib/managers/event-manager.svelte';
  import { Route } from '$lib/route';
  import { getServerErrorMessage } from '$lib/utils/handle-error';
  import { resetPinCode, setupPinCode, unlockAuthSession } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiAlertCircleOutline,
    mdiBackspaceOutline,
    mdiCheckCircleOutline,
    mdiInformationOutline,
    mdiShieldLockOutline,
  } from '@mdi/js';
  import { onDestroy, tick } from 'svelte';
  import { t } from 'svelte-i18n';
  import type { PageData } from './$types';

  const KEYPAD_TOP_DIGITS = [1, 2, 3, 4, 5, 6, 7, 8, 9] as const;
  const PIN_LENGTH = 6;

  interface PinPromptProps {
    data: PageData;
  }

  let { data }: PinPromptProps = $props();

  let hasExistingPin = $state(data.hasPinCode);
  let pinValue = $state('');
  let initialPin = $state('');
  let creationStep = $state<'enter' | 'confirm'>('enter');
  let errorText = $state('');
  let verified = $state(false);
  let busy = $state(false);
  let inResetView = $state(false);
  let pendingReset = $state(false);
  let relockError = $state(false);
  let accountPassword = $state('');
  let pendingExit = $state<string | URL | undefined>(undefined);

  let cardElement = $state<HTMLDivElement | undefined>(undefined);
  let keypadElement = $state<HTMLDivElement | undefined>(undefined);

  let mounted = true;
  let generation = 0;
  let activeTicket = 0;
  let unlockInFlight = false;

  forgetMessages(
    () => ({ password: [accountPassword, inResetView ? errorText : ''] }),
    () => (errorText = ''),
  );

  const isKeypadShown = $derived(keypadElement ? getComputedStyle(keypadElement).display !== 'none' : false);

  const titleText = $derived.by(() => {
    if (hasExistingPin) {
      return $t('frameleaf_pin_enter_title');
    }
    return creationStep === 'confirm' ? $t('frameleaf_pin_confirm_title') : $t('frameleaf_pin_create_title');
  });

  const subtitleText = $derived(hasExistingPin ? $t('frameleaf_pin_unlock_body') : $t('frameleaf_pin_create_body'));

  const hintText = $derived(
    creationStep === 'confirm' && !hasExistingPin ? $t('frameleaf_pin_hint_confirm') : $t('frameleaf_pin_hint_auto'),
  );

  const focusPinInput = () => {
    cardElement?.querySelector<HTMLInputElement>('.pin-input')?.focus();
  };

  const pauseForSuccess = () => new Promise<void>((resolve) => setTimeout(resolve, DURATION.fade));

  const clearEntry = () => {
    pinValue = '';
    errorText = '';
    focusPinInput();
  };

  const isCurrentTicket = (ticket: number) => mounted && ticket === generation;

  const startOperation = () => {
    busy = true;
    activeTicket = ++generation;
    return activeTicket;
  };

  const flushDeferredIntent = async () => {
    if (!mounted || relockError) {
      return;
    }
    if (pendingExit) {
      const target = pendingExit;
      pendingExit = undefined;
      if (target instanceof URL && target.origin !== location.origin) {
        location.assign(target.href);
        return;
      }
      await goto(target);
      return;
    }
    if (pendingReset) {
      pendingReset = false;
      inResetView = true;
      errorText = '';
    }
  };

  const endOperation = (ticket: number) => {
    if (!mounted || ticket !== activeTicket) {
      return;
    }
    busy = false;
    if (look.isV2 && errorText) {
      // the field could not take the focus while it was busy
      void (inResetView ? pointTo('#pin-reset-password') : tick().then(focusPinInput));
    }
    void flushDeferredIntent();
  };

  const enforceServerLock = async () => {
    await requestSessionLock();
    relockError = sessionAccess.lockPending;
    if (relockError && mounted) {
      errorText = $t('frameleaf_pin_relock_failed');
    }
  };

  const flagPendingLockIfUnlocking = () => {
    if (!unlockInFlight) {
      return;
    }
    setSessionLockPending(true);
    void requestSessionLock();
  };

  const abortAndLeave = (destination: string | URL) => {
    flagPendingLockIfUnlocking();
    generation += 1;
    pendingExit = destination;
    pendingReset = false;
    pinValue = '';
    initialPin = '';
    accountPassword = '';
    if (!busy) {
      void flushDeferredIntent();
    }
  };

  const handleCancel = () => {
    abortAndLeave(Route.photos());
  };

  const triggerResetMode = () => {
    flagPendingLockIfUnlocking();
    generation += 1;
    pinValue = '';
    initialPin = '';
    errorText = '';
    if (busy || relockError) {
      pendingReset = true;
      return;
    }
    inResetView = true;
  };

  const handleRetryLock = async () => {
    if (busy || !relockError) {
      return;
    }
    busy = true;
    await enforceServerLock();
    busy = false;
    await flushDeferredIntent();
  };

  const handleStartOver = () => {
    if (busy) {
      return;
    }
    initialPin = '';
    creationStep = 'enter';
    clearEntry();
  };

  const leaveResetView = () => {
    inResetView = false;
    errorText = '';
    accountPassword = '';
    focusPinInput();
  };

  $effect(() => {
    if (!relockError || sessionAccess.lockPending) {
      return;
    }
    relockError = false;
    void flushDeferredIntent();
  });

  beforeNavigate(({ cancel: preventNavigation, to }) => {
    if ((!busy && !relockError) || verified) {
      return;
    }
    preventNavigation();
    abortAndLeave(to?.url ?? Route.photos());
  });

  onDestroy(() => {
    if (unlockInFlight && !verified) {
      setSessionLockPending(true);
      void requestSessionLock();
    }
    mounted = false;
    generation += 1;
    pinValue = '';
    initialPin = '';
    accountPassword = '';
  });

  const handleCreatePin = async (code: string) => {
    if (creationStep === 'enter') {
      initialPin = code;
      creationStep = 'confirm';
      clearEntry();
      return;
    }

    if (code !== initialPin) {
      initialPin = '';
      creationStep = 'enter';
      pinValue = '';
      errorText = $t('frameleaf_pin_mismatch');
      focusPinInput();
      return;
    }

    const ticket = startOperation();
    try {
      await setupPinCode({ pinCodeSetupDto: { pinCode: code } });
      if (!isCurrentTicket(ticket)) {
        return;
      }
      hasExistingPin = true;
      initialPin = '';
      creationStep = 'enter';
      clearEntry();
    } catch (error) {
      if (!isCurrentTicket(ticket)) {
        return;
      }
      pinValue = '';
      errorText = getServerErrorMessage(error) || $t('frameleaf_pin_create_failed');
    } finally {
      endOperation(ticket);
    }
  };

  const handlePinComplete = async (code: string) => {
    if (!mounted || sessionAccess.lockPending || busy || inResetView || pendingReset || relockError) {
      return;
    }

    if (!hasExistingPin) {
      await handleCreatePin(code);
      return;
    }

    const ticket = startOperation();
    errorText = '';

    try {
      unlockInFlight = true;
      const accessSnapshot = sessionAccess.revision;
      await trackSessionUnlock(
        unlockAuthSession(
          { sessionUnlockDto: { pinCode: code } },
          { signal: AbortSignal.timeout(SESSION_UNLOCK_TIMEOUT_MS) },
        ),
      );

      if (!isCurrentTicket(ticket) || sessionAccess.lockPending || accessSnapshot !== sessionAccess.revision) {
        await enforceServerLock();
        return;
      }

      verified = true;
      pinValue = '';
      eventManager.emit('SessionAccessChanged', { isElevated: true });
      await pauseForSuccess();
      if (!mounted) {
        return;
      }
      await goto(data.continueUrl);
    } catch (error) {
      verified = false;
      const wrongPin = isWrongPinError(error);
      if (!wrongPin) {
        await enforceServerLock();
      }
      if (!isCurrentTicket(ticket) || relockError) {
        return;
      }
      pinValue = '';
      errorText = wrongPin ? $t('frameleaf_locked_dialog_wrong_pin') : $t('frameleaf_locked_dialog_unlock_failed');
      focusPinInput();
    } finally {
      unlockInFlight = false;
      endOperation(ticket);
    }
  };

  const handleKeypadInput = (input: string) => {
    if (!mounted || sessionAccess.lockPending || busy || verified || inResetView || pendingReset || relockError) {
      return;
    }

    const updated =
      input === 'back' ? pinValue.slice(0, -1) : `${pinValue}${input}`.replaceAll(/\D/g, '').slice(0, PIN_LENGTH);
    pinValue = updated;
    errorText = '';

    if (!isKeypadShown) {
      focusPinInput();
    }
    if (updated.length === PIN_LENGTH) {
      void handlePinComplete(updated);
    }
  };

  const handleResetSubmit = async (event: SubmitEvent) => {
    event.preventDefault();
    if (look.isV2 && mounted && !accountPassword && !busy) {
      errorText = $t('frameleaf_auth_error_password_required');
      void pointTo('#pin-reset-password');
      return;
    }
    if (!mounted || !accountPassword || busy) {
      return;
    }

    const ticket = startOperation();
    errorText = '';

    try {
      await resetPinCode({ pinCodeResetDto: { password: accountPassword } });
      if (!isCurrentTicket(ticket)) {
        return;
      }
      accountPassword = '';
      inResetView = false;
      hasExistingPin = false;
      initialPin = '';
      creationStep = 'enter';
      clearEntry();
    } catch (error) {
      if (!isCurrentTicket(ticket)) {
        return;
      }
      accountPassword = '';
      errorText = getServerErrorMessage(error) || $t('frameleaf_pin_reset_failed');
    } finally {
      endOperation(ticket);
    }
  };
</script>

<AuthShell withHeader={false} keypad="auto">
  <div class="auth-card pin-card" bind:this={cardElement}>
    <span class="pin-mark">
      <Icon icon={mdiShieldLockOutline} size="26" />
    </span>

    <div class="auth-heading">
      <h1>{titleText}</h1>
      <p>{subtitleText}</p>
    </div>

    {#if relockError}
      <div class="pin-stage" in:reveal>
        <p class="auth-error" role="alert">
          <Icon icon={mdiAlertCircleOutline} size="16" />
          <span>{errorText}</span>
        </p>
        <button type="button" class="button primary auth-submit" disabled={busy} onclick={handleRetryLock}>
          {$t('frameleaf_pin_retry_lock')}
        </button>
      </div>
    {:else if pendingExit || pendingReset}
      <p class="auth-info" role="status" in:reveal>
        <Icon icon={mdiInformationOutline} size="16" />
        <span>{$t('frameleaf_pin_securing')}</span>
      </p>
    {/if}

    {#if verified}
      <div class="pin-stage" in:sheet>
        <PinCells value="" success disabled label={titleText} softKeyboard={false} />
        <p class="auth-info auth-success" role="status">
          <Icon icon={mdiCheckCircleOutline} size="16" />
          <span>{$t('frameleaf_pin_unlocked')}</span>
        </p>
      </div>
    {:else if inResetView}
      <form class="auth-form" onsubmit={handleResetSubmit} novalidate in:sheet>
        <p class="auth-info">
          <Icon icon={mdiInformationOutline} size="16" />
          <span>{$t('frameleaf_pin_reset_help')}</span>
        </p>

        <AuthPasswordField
          id="pin-reset-password"
          label={$t('frameleaf_pin_account_password')}
          autocomplete="current-password"
          autofocus
          bind:value={accountPassword}
          invalid={look.isV2 && !!errorText}
          describedBy={look.isV2 && errorText ? 'pin-reset-error' : undefined}
        />

        {#if errorText}
          <p class="auth-error" id="pin-reset-error" role="alert">
            <Icon icon={mdiAlertCircleOutline} size="16" />
            <span>{errorText}</span>
          </p>
        {/if}

        <button type="submit" class="button primary auth-submit" disabled={busy || (!accountPassword && !look.isV2)}>
          {busy ? $t('frameleaf_pin_resetting') : $t('frameleaf_pin_reset')}
        </button>

        <button type="button" class="auth-link" disabled={busy} onclick={leaveResetView}>
          {$t('frameleaf_pin_back')}
        </button>
      </form>
    {:else}
      <div class="pin-stage" in:sheet>
        <PinCells
          bind:value={pinValue}
          autofocus
          error={Boolean(errorText)}
          disabled={busy || relockError}
          label={titleText}
          describedBy={errorText && !relockError ? 'pin-prompt-hint pin-prompt-error' : 'pin-prompt-hint'}
          softKeyboard={!isKeypadShown}
          oncomplete={handlePinComplete}
        />

        <p id="pin-prompt-hint" class="sr-only">{$t('frameleaf_pin_hint')}</p>

        {#if errorText && !relockError}
          <p id="pin-prompt-error" class="auth-error" role="alert" in:reveal>
            <Icon icon={mdiAlertCircleOutline} size="16" />
            <span>{errorText}</span>
          </p>
        {:else}
          <p class="auth-field-hint">{hintText}</p>
        {/if}

        <div class="pin-keypad" bind:this={keypadElement}>
          {#each KEYPAD_TOP_DIGITS as digit (digit)}
            <button
              type="button"
              aria-label={$t('frameleaf_pin_digit', { values: { digit } })}
              disabled={busy || relockError}
              onclick={() => handleKeypadInput(String(digit))}
            >
              {digit}
            </button>
          {/each}

          <button type="button" class="pin-key-soft" onclick={handleCancel}>
            {$t('cancel')}
          </button>

          <button
            type="button"
            aria-label={$t('frameleaf_pin_digit', { values: { digit: 0 } })}
            disabled={busy || relockError}
            onclick={() => handleKeypadInput('0')}
          >
            0
          </button>

          <button
            type="button"
            class="pin-key-soft"
            aria-label={$t('frameleaf_pin_delete_digit')}
            disabled={busy || relockError}
            onclick={() => handleKeypadInput('back')}
          >
            <Icon icon={mdiBackspaceOutline} size="20" />
          </button>
        </div>

        <div class="pin-actions">
          <button type="button" class="button pin-cancel" onclick={handleCancel}>
            {$t('cancel')}
          </button>

          {#if hasExistingPin && data.hasPassword}
            <button type="button" class="auth-link" disabled={pendingReset} onclick={triggerResetMode}>
              {$t('frameleaf_pin_reset')}
            </button>
          {/if}

          {#if !hasExistingPin && creationStep === 'confirm'}
            <button type="button" class="auth-link" disabled={busy} onclick={handleStartOver}>
              {$t('frameleaf_pin_start_over')}
            </button>
          {/if}
        </div>

        {#if hasExistingPin && !data.hasPassword}
          <p class="auth-field-hint">{$t('frameleaf_pin_ask_admin')}</p>
        {/if}
      </div>
    {/if}
  </div>
</AuthShell>
