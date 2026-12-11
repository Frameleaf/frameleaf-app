<script lang="ts">
  /**
   * FL-784: what a partner receives, in a few words ("3 albums, 2 people, since 2020" or
   * "Everything"), after the approved prototype's `ScopeChip` (SharingScope.jsx). With `onclick` it
   * is the button that opens the scope sheet; without, it only says it (the partner's own view).
   */
  import { Icon } from '@frameleaf/ui';
  import { mdiCheckAll, mdiFilterVariant } from '@mdi/js';

  let {
    summary,
    everything,
    label,
    onclick,
  }: {
    summary: string;
    everything: boolean;
    /** The button's accessible name, when the summary alone would not say whose it is. */
    label?: string;
    onclick?: () => void;
  } = $props();
</script>

{#snippet content()}
  <Icon icon={everything ? mdiCheckAll : mdiFilterVariant} size="14" aria-hidden={true} />
  <span>{summary}</span>
{/snippet}

{#if onclick}
  <button type="button" class="scope-chip" aria-label={label} {onclick}>{@render content()}</button>
{:else}
  <span class="scope-chip">{@render content()}</span>
{/if}

<style>
  .scope-chip {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
    max-width: 100%;
    min-height: 28px;
    padding: 0 var(--fl-space-3);
    color: var(--fl-text);
    font: inherit;
    font-size: var(--fl-font-small);
    font-weight: 500;
    background: var(--fl-raised);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-pill);
  }
  .scope-chip > :global(svg) {
    flex-shrink: 0;
    color: var(--fl-accent);
  }
  .scope-chip > span {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  button.scope-chip {
    cursor: pointer;
  }
  button.scope-chip:hover {
    border-color: var(--fl-accent);
  }
  button.scope-chip:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
</style>
