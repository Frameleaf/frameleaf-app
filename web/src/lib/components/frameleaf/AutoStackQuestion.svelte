<script lang="ts">
  /**
   * FL-953 (prototype `TimelineLibrary.jsx` `tl-stack-notice`, approved in frameleaf-prototype #71): an account
   * from before automatic stacking starts with it off and is asked once, at the top of the timeline. Either
   * answer clears `autoStack.ask`, so the question is gone on every device.
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { updateMyPreferences } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiLayersTripleOutline } from '@mdi/js';
  import { t } from 'svelte-i18n';

  let answered = $state(false);
  const show = $derived(!answered && authManager.authenticated && !!authManager.preferences.autoStack?.ask);

  const answer = async (enabled: boolean) => {
    answered = true;
    const isCurrent = authManager.captureSession();
    try {
      const response = await updateMyPreferences({
        userPreferencesUpdateDto: { autoStack: { ask: false, ...(enabled && { enabled }) } },
      });
      if (isCurrent()) {
        authManager.setPreferences(response);
      }
    } catch {
      // asked again next time; nothing else depends on it
      answered = false;
    }
  };
</script>

{#if show}
  <section class="as-question" role="status" aria-label={$t('frameleaf_auto_stack_question_label')}>
    <Icon icon={mdiLayersTripleOutline} size="18" aria-hidden />
    <p>
      <strong>{$t('frameleaf_auto_stack_question_title')}</strong>
      <span>{$t('frameleaf_auto_stack_question_body')}</span>
    </p>
    <Button variant="primary" onclick={() => void answer(true)}>{$t('frameleaf_auto_stack_question_turn_on')}</Button>
    <Button onclick={() => void answer(false)}>{$t('frameleaf_auto_stack_question_not_now')}</Button>
  </section>
{/if}

<style>
  /* messy-1110.css `.tl-dates-notice.tl-stack-notice`, in the place of the Library's other one-time notices */
  .as-question {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    margin: 0 0 var(--fl-space-4);
    padding: var(--fl-space-3) var(--fl-space-3) var(--fl-space-3) var(--fl-space-4);
    border-radius: var(--fl-radius-card);
    background: var(--fl-panel);
    box-shadow: inset 0 0 0 1px var(--fl-border);
    color: var(--fl-muted);
    font-size: 13px;
  }
  .as-question > :global(svg) {
    flex: none;
    color: var(--fl-accent);
  }
  .as-question p {
    flex: 1;
    min-width: 0;
    margin: 0;
  }
  .as-question strong {
    color: var(--fl-text);
    font-weight: 600;
  }
  .as-question > :global(button) {
    flex: none;
  }
  @media (max-width: 760px) {
    .as-question {
      flex-wrap: wrap;
      padding: var(--fl-space-3) var(--fl-space-4);
    }
    .as-question p {
      flex: 1 1 calc(100% - 40px);
    }
    .as-question > :global(button:first-of-type) {
      margin-inline-start: var(--fl-space-8);
    }
  }
</style>
