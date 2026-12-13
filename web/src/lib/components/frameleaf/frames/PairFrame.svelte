<script lang="ts">
  import Logo from '$lib/components/frameleaf/Logo.svelte';
  import '$lib/frameleaf/frame-message.css';
  import {
    FRAME_LIMIT,
    FramesApiError,
    PAIR_CODE_LENGTH,
    framePairAddress,
    framesApi,
    looksLikeCode,
    normalizeCode,
  } from '$lib/frameleaf/frames-api';
  import { Icon } from '@frameleaf/ui';
  import { mdiAlertCircleOutline, mdiLinkVariantOff } from '@mdi/js';
  import { onMount } from 'svelte';
  import { t } from 'svelte-i18n';

  /** FL-858: a browser that becomes a frame types (or scanned) the code Settings shows (FL-812 mock). */
  let {
    scanned = '',
    removed = false,
    onPaired,
  }: {
    /** The code from the square the camera read; it is tried at once. */
    scanned?: string;
    /** This frame was paired and an adult removed it. */
    removed?: boolean;
    onPaired: (token: string) => void;
  } = $props();

  let again = $state(false);
  let code = $state('');
  let busy = $state(false);
  let problem = $state('');

  const boxes = $derived([...code.padEnd(PAIR_CODE_LENGTH)]);

  const pair = async () => {
    if (busy || !looksLikeCode(code)) {
      return;
    }
    busy = true;
    problem = '';
    try {
      const { token } = await framesApi.redeem(code, navigator.maxTouchPoints > 1 ? 'tablet' : 'browser');
      onPaired(token);
    } catch (error) {
      const status = error instanceof FramesApiError ? error.status : undefined;
      if (status === 400) {
        problem = $t('frameleaf_frame_pair_wrong');
      } else if (status === 409) {
        problem = $t('frameleaf_frames_limit', { values: { count: FRAME_LIMIT } });
      } else {
        problem = $t('frameleaf_frames_add_failed');
      }
    } finally {
      busy = false;
    }
  };

  onMount(() => {
    code = normalizeCode(scanned).slice(0, PAIR_CODE_LENGTH);
    void pair();
  });
</script>

<div class="fr-frame" data-frame-state={removed && !again ? 'removed' : 'connect'}>
  {#if removed && !again}
    <div class="fr-message" role="status">
      <span class="fr-message-icon"><Icon icon={mdiLinkVariantOff} size="28" aria-hidden={true} /></span>
      <h1>{$t('frameleaf_frame_removed_title')}</h1>
      <p>{$t('frameleaf_frame_removed_body')}</p>
      <div class="fr-message-actions">
        <button type="button" class="fr-button is-primary" onclick={() => (again = true)}>
          {$t('frameleaf_frame_removed_action')}
        </button>
      </div>
    </div>
  {:else}
    <form
      class="fr-message"
      onsubmit={(event) => {
        event.preventDefault();
        void pair();
      }}
    >
      <Logo variant="symbol" surface="dark" class="fr-brand" decorative />
      <h1>{$t('frameleaf_frame_pair_title')}</h1>
      <p>{$t('frameleaf_frame_pair_body')}</p>
      <label class="code" class:is-wrong={problem !== ''}>
        <!-- the one field of a screen that is only for typing it -->
        <!-- svelte-ignore a11y_autofocus -->
        <input
          aria-label={$t('frameleaf_frames_add_code_label')}
          value={code}
          maxlength={PAIR_CODE_LENGTH + 1}
          autocapitalize="characters"
          autocomplete="off"
          spellcheck={false}
          autofocus
          aria-invalid={problem ? true : undefined}
          aria-describedby={problem ? 'fr-code-problem' : undefined}
          oninput={(event) => {
            code = normalizeCode(event.currentTarget.value).slice(0, PAIR_CODE_LENGTH);
            event.currentTarget.value = code;
            problem = '';
          }}
        />
        <span class="boxes" aria-hidden="true">
          {#each boxes as letter, index (index)}
            <span class:is-next={index === Math.min(code.length, PAIR_CODE_LENGTH - 1)}>{letter.trim()}</span>
          {/each}
        </span>
      </label>
      {#if problem}
        <p class="problem" id="fr-code-problem" role="alert">
          <Icon icon={mdiAlertCircleOutline} size="18" aria-hidden={true} />
          {problem}
        </p>
      {/if}
      <div class="fr-message-actions">
        <button type="submit" class="fr-button is-primary" disabled={busy || !looksLikeCode(code)}>
          {$t('frameleaf_frames_add_enter_action')}
        </button>
      </div>
      <p class="fine">{framePairAddress(location.origin)}</p>
    </form>
  {/if}
</div>

<style>
  .code {
    position: relative;
    display: block;
    margin-top: clamp(4px, 2cqh, 16px); /* fl-tokens-allow: follows the screen height */
  }
  .code input {
    position: absolute;
    inset: 0;
    width: 100%;
    opacity: 0;
  }
  .boxes {
    display: flex;
    gap: clamp(4px, 1.4cqw, 12px); /* fl-tokens-allow: follows the screen height */
  }
  .boxes span {
    display: grid;
    place-items: center;
    /* six boxes and their gaps inside the message, on a narrow screen too */
    width: clamp(26px, min(7.5cqh, 12cqw), 64px);
    height: clamp(34px, 10cqh, 80px);
    border: 2px solid color-mix(in srgb, white 28%, transparent);
    border-radius: var(--fl-radius-control);
    background: color-mix(in srgb, white 6%, transparent);
    font-size: clamp(16px, 5cqh, 36px);
    font-weight: 600;
  }
  .code:focus-within .is-next {
    border-color: var(--fl-viewer-focus);
  }
  .code.is-wrong .boxes span {
    border-color: var(--fl-danger);
  }
  .fr-message .problem {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
    color: white;
    text-align: start;
  }
  .problem :global(svg) {
    flex: none;
    color: var(--fl-danger);
  }
  .fr-message .fine {
    font-size: clamp(10px, 2.1cqh, 14px);
  }
</style>
