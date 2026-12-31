<script lang="ts">
  import Button from '$lib/components/frameleaf/Button.svelte';
  import { askForPin, ensureLockedPin } from '$lib/frameleaf/locked-access';
  import { sessionAccess } from '$lib/frameleaf/session-access.svelte';
  import { Icon } from '@frameleaf/ui';
  import { mdiLockOutline } from '@mdi/js';
  import { t } from 'svelte-i18n';

  interface Props {
    lockedItemsShared: boolean;
    onUnlocked?: () => void;
  }

  let { lockedItemsShared, onUnlocked }: Props = $props();
  let unlocking = $state(false);

  const visible = $derived(lockedItemsShared && !sessionAccess.isElevated);

  const unlock = async () => {
    if (unlocking) {
      return;
    }
    unlocking = true;
    try {
      const hasPin = await ensureLockedPin();
      if (!hasPin) {
        return;
      }
      if (sessionAccess.isElevated) {
        onUnlocked?.();
        return;
      }
      const ok = await askForPin(async () => {});
      if (ok) {
        onUnlocked?.();
      }
    } finally {
      unlocking = false;
    }
  };
</script>

{#if visible}
  <div class="space-locked-notice" role="status">
    <span class="space-locked-notice-text">
      <Icon icon={mdiLockOutline} size="18" aria-hidden />
      <span>{$t('frameleaf_spaces_locked_notice')}</span>
    </span>
    <Button variant="default" disabled={unlocking} onclick={() => void unlock()}>
      {$t('frameleaf_spaces_locked_unlock')}
    </Button>
  </div>
{/if}

<style>
  .space-locked-notice {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem 1rem;
    padding: 0.75rem 1rem;
    margin-bottom: 1rem;
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card, 0.75rem);
    background: var(--fl-raised, var(--fl-surface));
    color: var(--fl-text);
    font-size: 0.875rem;
  }
  .space-locked-notice-text {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    color: var(--fl-text);
  }
</style>
