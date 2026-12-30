<script lang="ts">
  import type { Snippet } from 'svelte';
  /**
   * One command inside a Menu. Focus is roving, so every item stays out of the tab order
   * and the owning Menu moves focus with the arrow keys. Menu closes and restores focus to
   * its trigger after activation, so `onSelect` only performs the caller's action.
   */
  let {
    onSelect,
    disabled = false,
    checked,
    keepOpen = false,
    href,
    children,
  }: {
    onSelect?: () => void;
    disabled?: boolean;
    /** Renders the item as a checkable command (role="menuitemcheckbox"). */
    checked?: boolean;
    /**
     * Set when the item swaps the popup's own content for a follow-up view (a search
     * picker, an inline form) instead of completing a command. The owning Menu leaves the
     * popup open and focus where `onSelect` put it; the item is responsible for its own
     * Escape/close handling from then on.
     */
    keepOpen?: boolean;
    /** Makes the item a link, which also opens in a new tab, in place of `onSelect`. */
    href?: string;
    children: Snippet;
  } = $props();
</script>

{#if href}
  <a
    {href}
    role="menuitem"
    tabindex="-1"
    onkeydown={(event) => {
      // A menu item is pressed with Space too, which a link does not do by itself.
      if (event.key === ' ') {
        event.preventDefault();
        event.currentTarget.click();
      }
    }}
  >
    {@render children()}
  </a>
{:else}
  <button
    type="button"
    role={checked === undefined ? 'menuitem' : 'menuitemcheckbox'}
    aria-checked={checked}
    aria-disabled={disabled ? 'true' : undefined}
    data-keep-open={keepOpen ? 'true' : undefined}
    tabindex="-1"
    onclick={() => !disabled && onSelect?.()}
  >
    {@render children()}
    {#if checked}
      <!-- The chosen item carries a tick as well as the accent colour. -->
      <svg class="tick" viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
        <path fill="currentColor" d="M21,7L9,19L3.5,13.5L4.91,12.09L9,16.17L19.59,5.59L21,7Z" />
      </svg>
    {/if}
  </button>
{/if}

<style>
  :is(button, a) {
    display: flex;
    align-items: center;
    gap: 0.625rem;
    width: 100%;
    padding: 0.5625rem 0.625rem;
    text-align: start;
    text-decoration: none;
    color: var(--fl-text);
    background: transparent;
    border: 0;
    border-radius: var(--fl-radius-control);
    transition: background var(--fl-motion-fast) var(--fl-ease);
  }
  :is(button, a):hover:not([aria-disabled='true']),
  :is(button, a):focus-visible {
    background: var(--fl-raised);
  }
  button[aria-checked='true'] {
    color: var(--fl-accent);
  }
  /* As tall as the buttons beside it, which tokens.css gives this height. */
  a {
    min-height: var(--fl-control-height);
  }
  @media (pointer: coarse) {
    a {
      min-height: 48px;
    }
  }
  .tick {
    flex: none;
    margin-inline-start: auto;
  }
  button[aria-disabled='true'] {
    color: var(--fl-muted);
    cursor: default;
  }
</style>
