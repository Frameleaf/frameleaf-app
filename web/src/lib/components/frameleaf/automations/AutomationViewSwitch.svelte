<script lang="ts">
  /**
   * Simple | Advanced (FL-1978, prototype Automations.jsx `ViewSwitch`): which view automations open in.
   * `locked` is an automation that uses a block only Advanced can show; Simple cannot be picked then.
   */
  import { Icon } from '@frameleaf/ui';
  import { mdiLockOutline } from '@mdi/js';
  import { t } from '$lib/frameleaf/american';

  let {
    view,
    locked = false,
    label,
    onChange,
  }: {
    view: 'simple' | 'advanced';
    locked?: boolean;
    /** The group's name; "View" unless the page says more. */
    label?: string;
    onChange: (view: 'simple' | 'advanced') => void;
  } = $props();
</script>

<div class="au-view" role="group" aria-label={label ?? $t('automation_view')}>
  <button
    type="button"
    aria-pressed={view === 'simple'}
    disabled={locked}
    title={locked ? $t('automation_view_locked') : undefined}
    onclick={() => onChange('simple')}
  >
    {#if locked}<Icon icon={mdiLockOutline} size="14" aria-hidden />{/if}
    {$t('automation_mode_simple')}
  </button>
  <button type="button" aria-pressed={view === 'advanced'} onclick={() => onChange('advanced')}>
    {$t('automation_mode_advanced')}
  </button>
</div>

<style>
  /* prototype automations.css `.au-view`, on the app's tokens */
  .au-view {
    display: inline-flex;
    flex: none;
    gap: var(--fl-space-half);
    padding: 3px; /* fl-tokens-allow: the mock's 3px inset around the two segments */
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    background: var(--fl-canvas);
  }
  button {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-1);
    min-height: 34px;
    padding: 0 var(--fl-space-4);
    border: 0;
    border-radius: calc(var(--fl-radius-control) - 3px);
    background: transparent;
    color: var(--fl-muted);
    font: inherit;
    white-space: nowrap;
    cursor: pointer;
  }
  button:hover:not(:disabled):not([aria-pressed='true']) {
    color: var(--fl-text);
  }
  button[aria-pressed='true'] {
    background: var(--fl-panel);
    box-shadow: var(--fl-shadow-1);
    color: var(--fl-text);
    font-weight: 600;
  }
  button:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }
  button:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
</style>
