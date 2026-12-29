<script lang="ts">
  /**
   * Expert and operator fields: kept, and closed until asked for. Most people never open it, so
   * nothing a household needs belongs inside.
   */
  import type { Snippet } from 'svelte';
  import { foldName } from '$lib/components/frameleaf/settings/kit/heading-name';
  import { look } from '$lib/frameleaf/look.svelte';

  /** `open` can be bound, so a caller that opens it learns when the person closes it again. */
  let {
    summary,
    open = $bindable(look.isAdvanced),
    beside,
    children,
  }: {
    summary?: string;
    open?: boolean;
    /** What is said beside the group's name, open or closed. */
    beside?: Snippet;
    children: Snippet;
  } = $props();

  // 2.0's Advanced view shows everything: a group the page closed is opened, and stays the person's to close.
  // The view alone: the look is read from the preferences, and saving any of them would open the group again.
  const all = $derived(look.isAdvanced);
  $effect(() => {
    if (all) {
      open = true;
    }
  });
</script>

<details class="kit-advanced" {open} ontoggle={(event) => (open = event.currentTarget.open)}>
  <summary>{$foldName(summary)}{@render beside?.()}</summary>
  <div class="body">{@render children()}</div>
</details>

<style>
  .kit-advanced {
    padding: var(--fl-space-1) 0;
    border-top: 1px solid var(--fl-border);
  }
  summary {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
    min-height: var(--fl-control-height);
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
    font-weight: 600;
    cursor: pointer;
    list-style: none;
  }
  summary::-webkit-details-marker {
    display: none;
  }
  /* The disclosure mark, drawn so it is the same in every browser and turns when open. */
  summary::before {
    content: '';
    width: 0;
    height: 0;
    border-block: 4px solid transparent;
    border-inline-start: 6px solid currentcolor;
    transition: transform var(--fl-motion-fast) var(--fl-ease);
  }
  .kit-advanced[open] > summary::before {
    transform: rotate(90deg);
  }
  summary:hover {
    color: var(--fl-text);
  }
  summary:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
    border-radius: var(--fl-radius-sm);
  }
  .body {
    padding-bottom: var(--fl-space-4);
  }
  /* Rows inside start under the summary, which already draws the rule above the group. */
  .body > :global(.kit-row:first-child) {
    border-top: 0;
    padding-top: var(--fl-space-2);
  }
</style>
