<script lang="ts">
  /**
   * FL-876: "Request an account" from the sign-in page (approved mock: prototype `RequestAccount.jsx`,
   * notes/sharing-scope README §7, screens 91–96). Name, email and an optional message; never a password.
   * The confirmation says the same thing whatever happens next, so it never tells a stranger whether an
   * address already has an account. While the server is not taking requests the page says so.
   */
  import { Icon } from '@frameleaf/ui';
  import { mdiAlertCircleOutline, mdiArrowLeft, mdiEmailCheckOutline, mdiInformationOutline } from '@mdi/js';
  import AuthShell from '$lib/components/frameleaf/AuthShell.svelte';
  import { look } from '$lib/frameleaf/look.svelte';
  import { pointTo } from '$lib/frameleaf/point-to';
  import FormatMessage from '$lib/elements/FormatMessage.svelte';
  import { serverConfigManager } from '$lib/managers/server-config-manager.svelte';
  import { Route } from '$lib/route';
  import { createAccountRequest, isHttpError } from '@frameleaf/sdk';
  import { t } from 'svelte-i18n';

  /** The longest message (the server refuses more). */
  const MESSAGE_LIMIT = 300;
  /** The longest name (the server refuses more). */
  const NAME_LIMIT = 100;
  /** A plain host name is fine, as on the server: `me@nas`. */
  const EMAIL = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)*$/;

  type State = 'form' | 'sending' | 'sent' | 'error' | 'off';
  let phase = $state<State>(serverConfigManager.value.accountRequests ? 'form' : 'off');
  let name = $state('');
  let email = $state('');
  let message = $state('');
  let errors = $state<{ name?: string; email?: string; message?: string }>({});
  /** This address has sent its five requests for the hour. */
  let tooMany = $state(false);
  const sending = $derived(phase === 'sending');

  const check = () => {
    const found: typeof errors = {};
    if (!name.trim()) {
      found.name = $t('frameleaf_account_request_name_problem');
    } else if (name.trim().length > NAME_LIMIT) {
      found.name = $t('frameleaf_account_request_name_too_long', { values: { limit: NAME_LIMIT } });
    }
    if (!EMAIL.test(email.trim())) {
      found.email = $t('frameleaf_account_request_email_problem');
    }
    if (message.length > MESSAGE_LIMIT) {
      found.message = $t('frameleaf_account_request_message_problem', { values: { limit: MESSAGE_LIMIT } });
    }
    return found;
  };

  const onsubmit = async (event: SubmitEvent) => {
    event.preventDefault();
    if (sending) {
      return;
    }
    errors = check();
    if (Object.keys(errors).length > 0) {
      if (look.isV2) {
        void pointTo('.auth-form [aria-invalid]');
      }
      return;
    }
    phase = 'sending';
    try {
      await createAccountRequest({
        accountRequestCreateDto: { name: name.trim(), email: email.trim(), message: message.trim() || undefined },
      });
      phase = 'sent';
    } catch (error) {
      // turned off since the page opened; anything else can be sent again, later when there were too many
      const status = isHttpError(error) ? error.status : undefined;
      tooMany = status === 429;
      phase = status === 404 ? 'off' : 'error';
    }
  };
</script>

{#snippet back()}
  <a class="auth-link request-back" href={Route.login()}
    ><Icon icon={mdiArrowLeft} size="16" aria-hidden />{$t('frameleaf_two_step_back_to_sign_in')}</a
  >
{/snippet}

<AuthShell hero="summit">
  {#if phase === 'sent'}
    <div class="auth-heading">
      <h1>{$t('frameleaf_account_request_sent_title')}</h1>
      <p>{$t('frameleaf_account_request_sent_body')}</p>
    </div>
    <div class="auth-card" role="status">
      <div class="request-done">
        <Icon icon={mdiEmailCheckOutline} size="28" aria-hidden />
        <div>
          <p>
            <FormatMessage key="frameleaf_account_request_sent_email" values={{ email: email.trim() }}>
              {#snippet children({ message: part })}<strong>{part}</strong>{/snippet}
            </FormatMessage>
          </p>
          <p class="auth-note">{$t('frameleaf_account_request_sent_note')}</p>
        </div>
      </div>
    </div>
    {@render back()}
  {:else if phase === 'off'}
    <div class="auth-heading">
      <h1>{$t('frameleaf_account_request_off_title')}</h1>
      <p>{$t('frameleaf_account_request_off_body')}</p>
    </div>
    <div class="auth-card">
      <p class="auth-info">
        <Icon icon={mdiInformationOutline} size="16" /><span>{$t('frameleaf_account_request_off_note')}</span>
      </p>
    </div>
    {@render back()}
  {:else}
    <div class="auth-heading">
      <h1>{$t('frameleaf_account_request_title')}</h1>
      <p>{$t('frameleaf_account_request_body')}</p>
    </div>
    <form class="auth-card auth-form" {onsubmit} novalidate>
      {#if phase === 'error'}<p class="auth-error" role="alert">
          <Icon icon={mdiAlertCircleOutline} size="16" /><span
            >{tooMany ? $t('frameleaf_account_request_too_many') : $t('frameleaf_account_request_failed')}</span
          >
        </p>{/if}
      <div class="auth-field">
        <label for="request-name">{$t('frameleaf_account_request_name')}</label>
        <!-- svelte-ignore a11y_autofocus (the first field of the page) -->
        <input
          id="request-name"
          name="name"
          autocomplete="name"
          maxlength={NAME_LIMIT + 50}
          autofocus
          bind:value={name}
          oninput={() => (errors.name = undefined)}
          aria-invalid={errors.name ? true : undefined}
          aria-describedby={errors.name ? 'request-name-hint' : undefined}
          disabled={sending}
        />
        {#if errors.name}<span class="auth-field-hint problem" id="request-name-hint">{errors.name}</span>{/if}
      </div>
      <div class="auth-field">
        <label for="request-email">{$t('frameleaf_account_request_email')}</label>
        <input
          id="request-email"
          name="email"
          type="email"
          inputmode="email"
          autocomplete="email"
          autocapitalize="none"
          spellcheck="false"
          placeholder={$t('frameleaf_account_request_email_placeholder')}
          bind:value={email}
          oninput={() => (errors.email = undefined)}
          aria-invalid={errors.email ? true : undefined}
          aria-describedby="request-email-hint"
          disabled={sending}
        />
        <span class="auth-field-hint" class:problem={!!errors.email} id="request-email-hint"
          >{errors.email ?? $t('frameleaf_account_request_email_hint')}</span
        >
      </div>
      <div class="auth-field">
        <label for="request-message">{$t('frameleaf_account_request_message')}</label>
        <textarea
          id="request-message"
          name="message"
          rows="3"
          maxlength={MESSAGE_LIMIT + 50}
          placeholder={$t('frameleaf_account_request_message_placeholder')}
          bind:value={message}
          oninput={() => (errors.message = undefined)}
          aria-invalid={errors.message ? true : undefined}
          aria-describedby="request-message-hint"
          disabled={sending}></textarea>
        <span class="auth-field-hint" class:problem={!!errors.message} id="request-message-hint"
          >{errors.message ??
            $t('frameleaf_account_request_message_count', {
              values: { count: message.length, limit: MESSAGE_LIMIT },
            })}</span
        >
      </div>
      <button type="submit" class="button primary auth-submit" disabled={sending}
        >{sending ? $t('frameleaf_account_request_sending') : $t('frameleaf_account_request_send')}</button
      >
    </form>
    {@render back()}
  {/if}
</AuthShell>

<style>
  textarea {
    width: 100%;
    min-height: 88px;
    padding: var(--fl-space-3);
    border-radius: var(--fl-radius-control);
    font: inherit;
    font-size: var(--fl-font-size);
    font-weight: 400;
    line-height: 1.5;
    resize: vertical;
  }
  textarea[aria-invalid='true'] {
    border-color: var(--fl-danger);
  }
  .problem {
    color: var(--fl-danger);
  }
  .request-back {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
    justify-self: start;
  }
  .request-done {
    display: grid;
    grid-template-columns: 28px minmax(0, 1fr);
    gap: var(--fl-space-4);
    align-items: start;
  }
  .request-done :global(svg) {
    color: var(--fl-accent);
  }
  .request-done > div {
    display: grid;
    gap: var(--fl-space-3);
  }
  .request-done p {
    margin: 0;
    line-height: 1.6;
  }
</style>
