<script lang="ts">
  import { bellCount } from '$lib/frameleaf/look2-bell';
  import { look2Bell } from '$lib/frameleaf/look2-bell.svelte';
  import { Icon } from '@frameleaf/ui';
  import { mdiBellOutline } from '@mdi/js';
  import { t } from 'svelte-i18n';

  /** The 2.0 bell (FL-2491). Its panel loads the first time it opens. */
  let open = $state(false);
  let root = $state<HTMLElement>();
  let button = $state<HTMLButtonElement>();

  look2Bell.watch();
  const count = $derived(look2Bell.count);
  const needs = $derived(bellCount(look2Bell.items.filter((item) => item.needs)));
  const label = $derived(
    count === 0
      ? $t('notifications')
      : needs > 0
        ? $t('frameleaf_bell_label_needs', { values: { count, needs } })
        : $t('frameleaf_notifications_bell_unread', { values: { count } }),
  );
  /** The Undo message is drawn on the page itself, outside the app's own element. */
  const isToast = (target: Element) => target.closest('.fl-toast-panel') !== null;
  const close = (returnFocus = false) => {
    open = false;
    if (returnFocus) {
      button?.focus();
    }
  };

  $effect(() => {
    if (!open) {
      return;
    }
    // A menu or the Undo message belongs to the bell: using one does not close it.
    const onDown = ({ target }: MouseEvent) => {
      if (
        target instanceof Element &&
        !root?.contains(target) &&
        !target.closest('[role="menu"]') &&
        !isToast(target)
      ) {
        close();
      }
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  });
</script>

<div bind:this={root}>
  <button
    bind:this={button}
    type="button"
    class="fl2-bell-button"
    class:is-open={open}
    aria-label={label}
    title={$t('notifications')}
    aria-haspopup="dialog"
    aria-expanded={open}
    onclick={() => (open = !open)}
  >
    <Icon icon={mdiBellOutline} size="22" aria-hidden="true" />
    {#if count > 0}<span class="fl2-bell-count" aria-hidden="true">{count > 99 ? '99+' : count}</span>{/if}
  </button>
  {#if open}
    {#await import('$lib/components/frameleaf/look2/BellPanel.svelte') then { default: BellPanel }}
      <BellPanel onClose={close} />
    {:catch}
      <!-- Offline, or an update replaced the file while this tab was open. -->
      <div class="fl2-bell-failed"><p role="alert">{$t('frameleaf_explore_section_failed')}</p></div>
    {/await}
  {/if}
</div>

<style>
  .fl2-bell-button {
    position: relative;
    display: grid;
    flex-shrink: 0;
    place-items: center;
    width: 44px;
    height: 44px;
    padding: 0;
    border: 0;
    border-radius: 14px;
    background: none;
    color: var(--fl-text);
    cursor: pointer;
  }
  .fl2-bell-button:is(:hover, .is-open) {
    background: var(--fl-raised);
  }
  .fl2-bell-count {
    position: absolute;
    top: var(--fl-space-1h);
    right: var(--fl-space-1h);
    min-width: 17px;
    height: 17px;
    padding: 0 var(--fl-space-1);
    border-radius: var(--fl-radius-pill);
    background: var(--fl-accent);
    box-shadow: 0 0 0 2px var(--fl-canvas);
    color: var(--fl-accent-text);
    font-size: 11px;
    font-weight: 700;
    line-height: 17px;
    text-align: center;
    pointer-events: none;
  }
  .fl2-bell-failed {
    position: absolute;
    top: 100%;
    right: var(--fl-gutter);
    padding: var(--fl-space-4);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-shape-card);
    background: var(--fl-overlay);
    color: var(--fl-text);
  }
  @media (max-width: 700px) {
    .fl2-bell-button {
      width: 40px;
    }
  }
</style>
