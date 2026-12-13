<script lang="ts">
  /**
   * FL-2021: Add a frame (prototype `settings-v2/server/frames.jsx` AddFrame). Two directions, one result:
   * Settings shows a code (and a square to scan) for the frame to type, or the person types the code a frame
   * with no keyboard shows. Then the frame is named, with the cursor in the name field.
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import QrCode from '$lib/components/frameleaf/QrCode.svelte';
  import TextLink from '$lib/components/frameleaf/settings/kit/TextLink.svelte';
  import {
    framePairAddress,
    framesApi,
    FramesApiError,
    looksLikeCode,
    normalizeCode,
    PAIR_CODE_LENGTH,
    PAIR_CODE_MINUTES,
    type FrameDevice,
  } from '$lib/frameleaf/frames-api';
  import { Icon } from '@frameleaf/ui';
  import { mdiAlertCircleOutline, mdiCheck, mdiClockAlertOutline, mdiHomeOutline } from '@mdi/js';
  import { onDestroy, onMount, tick } from 'svelte';
  import { t } from 'svelte-i18n';

  type AddState = 'waiting' | 'expired' | 'enter' | 'checking' | 'wrong' | 'failed' | 'paired';

  let {
    homeOnly = false,
    onPaired,
    onClosed,
  }: {
    /** The server has no Frameleaf Cloud plan: say a frame works on the home network. */
    homeOnly?: boolean;
    onPaired: (device: FrameDevice) => void;
    onClosed: () => void;
  } = $props();

  const POLL_MS = 3000;

  let open = $state(true);
  let step = $state<AddState>('waiting');
  let offer = $state<{ offerId: string; code: string; expiresAt: string }>();
  let offerError = $state('');
  let now = $state(Date.now());
  let typed = $state('');
  let device = $state<FrameDevice>();
  let name = $state('');
  let saving = $state(false);
  let nameFailed = $state(false);
  let codeInput: HTMLInputElement | undefined = $state();
  let nameInput: HTMLInputElement | undefined = $state();
  let poll: ReturnType<typeof setInterval> | undefined;
  let clock: ReturnType<typeof setInterval> | undefined;
  let destroyed = false;
  // counts up with each code and each switch to typing one: an answer about an earlier code is dropped
  let attempt = 0;

  const origin = typeof location === 'undefined' ? '' : location.origin;
  const address = framePairAddress(origin);
  const minutesLeft = $derived(
    offer ? Math.max(1, Math.ceil((new Date(offer.expiresAt).getTime() - now) / 60_000)) : PAIR_CODE_MINUTES,
  );
  const entering = $derived(['enter', 'checking', 'wrong', 'failed'].includes(step));

  const stopPolling = () => {
    clearInterval(poll);
    poll = undefined;
  };

  const paired = async (next: FrameDevice) => {
    stopPolling();
    device = next;
    name = next.name;
    step = 'paired';
    // it is paired from here on, however the dialog is closed
    onPaired(next);
    await tick();
    nameInput?.focus();
    nameInput?.select();
  };

  const check = async () => {
    if (!offer || step !== 'waiting') {
      return;
    }
    now = Date.now();
    const asked = attempt;
    const { offerId, expiresAt } = offer;
    // a missed check is tried again with the next one, until the code has run out
    const answer = await framesApi.getOffer(offerId).catch(() => undefined);
    if (destroyed || asked !== attempt || step !== 'waiting') {
      return;
    }
    if (answer?.status === 'paired' && answer.device) {
      await paired(answer.device);
    } else if (answer ? answer.status === 'expired' : new Date(expiresAt).getTime() <= Date.now()) {
      stopPolling();
      step = 'expired';
    }
  };

  const makeCode = async () => {
    stopPolling();
    const asked = ++attempt;
    offer = undefined;
    offerError = '';
    step = 'waiting';
    try {
      const made = await framesApi.createOffer();
      if (destroyed || asked !== attempt) {
        return;
      }
      offer = made;
      poll = setInterval(() => void check(), POLL_MS);
    } catch (error) {
      if (asked !== attempt) {
        return;
      }
      offerError =
        error instanceof FramesApiError && error.code === 'frame_limit'
          ? $t('frameleaf_frames_limit', { values: { count: 10 } })
          : $t('frameleaf_frames_add_offer_failed');
    }
  };

  const enterInstead = async () => {
    stopPolling();
    attempt++;
    step = 'enter';
    await tick();
    codeInput?.focus();
  };

  const pair = async () => {
    if (!looksLikeCode(typed)) {
      return;
    }
    step = 'checking';
    try {
      await paired(await framesApi.claim(normalizeCode(typed)));
    } catch (error) {
      step = error instanceof FramesApiError && error.status === 400 ? 'wrong' : 'failed';
      await tick();
      codeInput?.focus();
    }
  };

  const done = async () => {
    if (!device) {
      return;
    }
    const wanted = name.trim();
    if (!wanted || wanted === device.name) {
      open = false;
      return;
    }
    saving = true;
    nameFailed = false;
    try {
      onPaired(await framesApi.rename(device.id, wanted));
      open = false;
    } catch {
      // the frame is paired either way; closing keeps the name the server gave it
      nameFailed = true;
    } finally {
      saving = false;
    }
  };

  onMount(() => {
    clock = setInterval(() => (now = Date.now()), 15_000);
    void makeCode();
  });
  onDestroy(() => {
    destroyed = true;
    stopPolling();
    clearInterval(clock);
  });
</script>

<Dialog
  bind:open
  title={step === 'paired' ? $t('frameleaf_frames_add_paired_title') : $t('frameleaf_frames_add')}
  closeLabel={$t('close')}
  size="medium"
  {onClosed}
>
  <div class="add" data-add-state={step}>
    {#if step === 'waiting'}
      <p class="lead">
        {$t('frameleaf_frames_add_lead', { values: { address: address.replace(/^https?:\/\//, '') } })}
      </p>
      {#if offerError}
        <p class="error" role="alert">
          <Icon icon={mdiAlertCircleOutline} size="18" aria-hidden />
          {offerError}
        </p>
      {:else}
        <div class="code-card">
          <div>
            <span class="label">{$t('frameleaf_frames_add_code_label')}</span>
            {#if offer}
              <output
                class="code"
                aria-label={$t('frameleaf_frames_add_code_aria', { values: { code: offer.code.split('').join(' ') } })}
              >
                {#each offer.code.split('') as letter, index (index)}
                  <span class:gap={index === PAIR_CODE_LENGTH / 2}>{letter}</span>
                {/each}
              </output>
            {:else}
              <div class="code" aria-hidden="true">
                {#each Array.from({ length: PAIR_CODE_LENGTH }, (_, index) => index) as index (index)}
                  <span class="empty" class:gap={index === PAIR_CODE_LENGTH / 2}></span>
                {/each}
              </div>
            {/if}
            <p class="wait" role="status">
              <span class="spinner" aria-hidden="true"></span>
              {$t('frameleaf_frames_add_waiting')}
            </p>
            <p class="fine">{$t('frameleaf_frames_add_expires', { values: { count: minutesLeft } })}</p>
          </div>
          {#if offer}
            <QrCode
              value={`${address}?code=${offer.code}`}
              size={148}
              label={$t('frameleaf_frames_add_code_label')}
              copyLabel={$t('frameleaf_frames_add_code_label')}
              downloadLabel={$t('frameleaf_frames_add_code_label')}
              errorLabel={$t('frameleaf_frames_add_offer_failed')}
              showActions={false}
            />
          {/if}
        </div>
      {/if}
      {#if homeOnly}
        <p class="home">
          <Icon icon={mdiHomeOutline} size="18" aria-hidden />
          {$t('frameleaf_frames_add_home_only')}
        </p>
      {/if}
      <TextLink onclick={() => void enterInstead()}>{$t('frameleaf_frames_add_other')}</TextLink>
    {:else if step === 'expired'}
      <div class="result">
        <span class="mark off"><Icon icon={mdiClockAlertOutline} size="28" aria-hidden /></span>
        <strong>{$t('frameleaf_frames_add_expired_title')}</strong>
        <p>{$t('frameleaf_frames_add_expired_body', { values: { count: PAIR_CODE_MINUTES } })}</p>
      </div>
    {:else if entering}
      <p class="lead">{$t('frameleaf_frames_add_enter_lead')}</p>
      <form
        id="frames-add-enter"
        onsubmit={(event) => {
          event.preventDefault();
          void pair();
        }}
      >
        <label class="field">
          <span class="label">{$t('frameleaf_frames_add_enter_label')}</span>
          <input
            bind:this={codeInput}
            class="code-input"
            class:wrong={step === 'wrong'}
            value={typed}
            maxlength={PAIR_CODE_LENGTH + 1}
            placeholder="ABC 234"
            autocomplete="off"
            autocapitalize="characters"
            spellcheck={false}
            disabled={step === 'checking'}
            aria-invalid={step === 'wrong' || undefined}
            data-initial-focus
            oninput={(event) => {
              typed = event.currentTarget.value.toUpperCase();
              if (step !== 'enter') {
                step = 'enter';
              }
            }}
          />
        </label>
      </form>
      {#if step === 'checking'}
        <p class="wait" role="status">
          <span class="spinner" aria-hidden="true"></span>
          {$t('frameleaf_frames_add_checking')}
        </p>
      {:else if step === 'wrong' || step === 'failed'}
        <p class="error" role="alert">
          <Icon icon={mdiAlertCircleOutline} size="18" aria-hidden />
          {step === 'wrong' ? $t('frameleaf_frames_add_wrong') : $t('frameleaf_frames_add_failed')}
        </p>
      {/if}
      <TextLink onclick={() => void makeCode()}>{$t('frameleaf_frames_add_other_back')}</TextLink>
    {:else if step === 'paired'}
      <div class="result">
        <span class="mark"><Icon icon={mdiCheck} size="28" aria-hidden /></span>
        <p>{$t('frameleaf_frames_add_paired_body')}</p>
      </div>
      <form
        id="frames-add-name"
        onsubmit={(event) => {
          event.preventDefault();
          void done();
        }}
      >
        <label class="field">
          <span class="label">{$t('frameleaf_frames_name')}</span>
          <input bind:this={nameInput} class="name-input" bind:value={name} maxlength={40} />
        </label>
      </form>
      {#if nameFailed}
        <p class="error" role="alert">
          <Icon icon={mdiAlertCircleOutline} size="18" aria-hidden />
          {$t('frameleaf_frames_save_failed')}
        </p>
      {/if}
    {/if}
  </div>

  {#snippet actions()}
    {#if step === 'paired'}
      <Button variant="primary" type="submit" form="frames-add-name" disabled={saving}>
        {$t('frameleaf_frames_done')}
      </Button>
    {:else if step === 'expired'}
      <Button onclick={() => (open = false)}>{$t('cancel')}</Button>
      <Button variant="primary" onclick={() => void makeCode()}>{$t('frameleaf_frames_add_new_code')}</Button>
    {:else if entering}
      <Button onclick={() => (open = false)}>{$t('cancel')}</Button>
      <Button
        variant="primary"
        type="submit"
        form="frames-add-enter"
        disabled={step === 'checking' || !looksLikeCode(typed)}
      >
        {$t('frameleaf_frames_add_enter_action')}
      </Button>
    {:else}
      <Button onclick={() => (open = false)}>{$t('cancel')}</Button>
    {/if}
  {/snippet}
</Dialog>

<style>
  .add {
    display: grid;
    /* the text wraps on a phone instead of pushing the column wider than the dialog */
    grid-template-columns: minmax(0, 1fr);
    gap: var(--fl-space-4);
  }
  .add > :global(button.kit-link) {
    justify-self: start;
    text-align: start;
  }
  .lead,
  .result p {
    margin: 0;
    color: var(--fl-muted);
    line-height: 1.55;
  }
  .code-card {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-5);
    padding: var(--fl-space-6);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
  }
  .label {
    display: block;
    margin-bottom: var(--fl-space-2);
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
  }
  /* the code's box gives way, so that six letters fit a phone */
  .code-card > div {
    min-width: 0;
  }
  .code {
    display: flex;
    gap: var(--fl-space-2);
    margin: 0 0 var(--fl-space-3);
  }
  /* the UI font in large, evenly spaced letters, never a typewriter face */
  .code span {
    display: grid;
    place-items: center;
    width: 44px;
    min-width: 0;
    height: 56px;
    font-size: 28px;
    font-weight: 600;
    background: var(--fl-raised);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-sm);
  }
  .code span.gap {
    margin-inline-start: var(--fl-space-2);
  }
  .wait,
  .error,
  .home {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
    margin: 0;
  }
  .fine,
  .home {
    margin: var(--fl-space-2) 0 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
  }
  .error {
    color: var(--fl-danger);
  }
  .spinner {
    width: 16px;
    height: 16px;
    border: 2px solid var(--fl-border-strong);
    border-top-color: var(--fl-text);
    border-radius: 50%;
    animation: spin var(--fl-duration-spin, 1s) linear infinite;
  }
  @keyframes spin {
    to {
      transform: rotate(360deg);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .spinner {
      animation: none;
    }
  }
  .field {
    display: grid;
  }
  .code-input,
  .name-input {
    height: var(--fl-control-height-touch);
    padding: 0 var(--fl-space-3);
    color: var(--fl-text);
    background: var(--fl-raised);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
  }
  .code-input {
    max-width: 300px;
    font-weight: 600;
    letter-spacing: 0.2em;
  }
  .code-input.wrong {
    border-color: var(--fl-danger);
  }
  .result {
    display: grid;
    justify-items: start;
    gap: var(--fl-space-2);
  }
  .mark {
    display: grid;
    place-items: center;
    width: 48px;
    height: 48px;
    color: var(--fl-accent);
    background: var(--fl-accent-soft);
    border-radius: 50%;
  }
  .mark.off {
    color: var(--fl-muted);
    background: var(--fl-raised);
  }
</style>
