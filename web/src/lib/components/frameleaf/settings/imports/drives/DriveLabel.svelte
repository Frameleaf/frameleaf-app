<script lang="ts">
  /** A small label beside a name: Beta for a new source, Later for one that is planned (`.ic-label`). */
  import type { Snippet } from 'svelte';

  let { tone = 'beta', children }: { tone?: 'beta' | 'later'; children: Snippet } = $props();
</script>

<span class="drive-label" class:is-later={tone === 'later'}>{@render children()}</span>

<style>
  .drive-label {
    display: inline-flex;
    align-items: center;
    min-height: 22px;
    padding: 0 var(--fl-space-2);
    color: var(--fl-text);
    font-size: var(--fl-font-micro);
    font-weight: 600;
    letter-spacing: 0.4px;
    line-height: 1;
    text-transform: uppercase;
    white-space: nowrap;
    vertical-align: middle;
    background: var(--fl-accent-soft);
    border: 1px solid color-mix(in srgb, var(--fl-accent) 45%, var(--fl-border));
    border-radius: 999px;
  }
  .drive-label.is-later {
    color: var(--fl-muted);
    background: var(--fl-raised);
    border-color: var(--fl-border);
  }
</style>
