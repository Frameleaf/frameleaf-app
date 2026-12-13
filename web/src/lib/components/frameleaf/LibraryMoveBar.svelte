<script lang="ts">
  /**
   * FL-2031 (prototype `LibraryMoveBar.jsx`): the row everyone sees above the top bar while the library
   * is being moved, and the way out when a move was left unfinished. It lifts by itself.
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import LibraryMoveResumeDialog from '$lib/components/frameleaf/LibraryMoveResumeDialog.svelte';
  import { formatTime } from '$lib/frameleaf/date-format';
  import { libraryMove } from '$lib/frameleaf/library-move.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { locale } from '$lib/stores/preferences.store';
  import { Icon } from '@frameleaf/ui';
  import { mdiAlertCircleOutline, mdiCheckCircle, mdiClose, mdiTruckFastOutline } from '@mdi/js';
  import { onDestroy, onMount } from 'svelte';
  import { t } from 'svelte-i18n';

  let height = $state(0);
  let asking = $state(false);
  const admin = $derived(authManager.authenticated && authManager.user.isAdmin);
  const visible = $derived(libraryMove.state !== 'none');
  const ends = $derived(
    libraryMove.notice?.leaseExpiresAt
      ? formatTime(new Date(libraryMove.notice.leaseExpiresAt), { hour: 'numeric', minute: '2-digit' }, $locale)
      : '',
  );
  const words = $derived.by(() => {
    switch (libraryMove.state) {
      case 'moving': {
        return {
          icon: mdiTruckFastOutline,
          title: $t('frameleaf_libmove_moving_title'),
          body: $t('frameleaf_libmove_moving_body'),
        };
      }
      case 'stalled': {
        return {
          icon: mdiAlertCircleOutline,
          title: $t(admin ? 'frameleaf_libmove_stalled_title' : 'frameleaf_libmove_member_title'),
          body: $t(admin ? 'frameleaf_libmove_stalled_body' : 'frameleaf_libmove_member_body', {
            values: { time: ends },
          }),
        };
      }
      default: {
        return {
          icon: mdiCheckCircle,
          title: $t('frameleaf_libmove_resumed_title'),
          body: $t('frameleaf_libmove_resumed_body'),
        };
      }
    }
  });

  onMount(() => libraryMove.watch());
  // Pages size themselves from --fl-topbar-height, which adds this bar's height (app.css).
  $effect(() => {
    document.documentElement.style.setProperty('--fl-move-bar-height', visible ? `${height}px` : '0px');
  });
  onDestroy(() => document.documentElement.style.removeProperty('--fl-move-bar-height'));
</script>

<!-- The region stays in the page so the bar is announced when it appears. It has no status role: it is empty on
     every page, where a page's own status is the one to find. -->
<div aria-live="polite" aria-atomic="true">
  {#if visible}
    <div class="move-bar" class:is-stalled={libraryMove.state === 'stalled'} bind:offsetHeight={height}>
      <Icon icon={words.icon} size="20" class="move-bar-icon" aria-hidden />
      <p>
        <strong>{words.title}</strong>
        <span>{words.body}</span>
      </p>
      {#if libraryMove.state === 'stalled' && admin}
        <Button onclick={() => (asking = true)}>{$t('frameleaf_libmove_resume')}</Button>
      {:else if libraryMove.state === 'resumed'}
        <Button label={$t('close')} onclick={libraryMove.dismiss}><Icon icon={mdiClose} size="18" aria-hidden /></Button
        >
      {/if}
    </div>
  {/if}
</div>
<LibraryMoveResumeDialog bind:open={asking} />

<style>
  /* SetupBar.svelte's row: above the top bar, on the bar's own gutters. */
  .move-bar {
    position: relative;
    z-index: 30;
    display: flex;
    align-items: center;
    gap: var(--fl-space-4);
    min-height: 56px;
    padding: var(--fl-space-2) max(1.5rem, var(--fl-safe-right)) var(--fl-space-2) max(1.125rem, var(--fl-safe-left));
    color: var(--fl-text);
    background: color-mix(in srgb, var(--fl-accent), var(--fl-panel) 92%);
    border-bottom: 1px solid var(--fl-border);
  }
  .move-bar.is-stalled {
    background: color-mix(in srgb, var(--fl-warning), var(--fl-panel) 90%);
  }
  .move-bar :global(.move-bar-icon) {
    flex: none;
    color: var(--fl-accent);
  }
  .move-bar.is-stalled :global(.move-bar-icon) {
    color: var(--fl-warning);
  }
  p {
    display: flex;
    flex: 1;
    flex-wrap: wrap;
    align-items: baseline;
    gap: var(--fl-space-1) var(--fl-space-3);
    min-width: 0;
    margin: 0;
  }
  strong {
    font-weight: 600;
  }
  span {
    color: var(--fl-muted);
  }
  @media (max-width: 700px) {
    .move-bar {
      flex-wrap: wrap;
      align-items: flex-start;
      gap: var(--fl-space-3);
      padding: var(--fl-space-3) max(1rem, var(--fl-safe-right)) var(--fl-space-3) max(1rem, var(--fl-safe-left));
    }
    p {
      flex-basis: calc(100% - 80px);
    }
    .is-stalled > :global(button) {
      min-height: 44px;
      margin-inline-start: var(--fl-space-8);
    }
  }
</style>
