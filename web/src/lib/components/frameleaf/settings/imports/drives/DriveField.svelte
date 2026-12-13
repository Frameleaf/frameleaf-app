<script lang="ts">
  /**
   * A labelled text box of the connect form, with its hint under it or, when something is wrong, what
   * is wrong in its place (`.ic-field`). The error is announced when it appears.
   */
  import { Icon } from '@frameleaf/ui';
  import { mdiAlertCircleOutline } from '@mdi/js';
  import type { HTMLInputAttributes } from 'svelte/elements';

  let {
    label,
    value = $bindable(''),
    type = 'text',
    hint,
    error,
    autocomplete = 'off',
    disabled = false,
    onblur,
  }: {
    label: string;
    value?: string;
    type?: 'text' | 'url' | 'password';
    hint?: string;
    error?: string;
    autocomplete?: HTMLInputAttributes['autocomplete'];
    disabled?: boolean;
    onblur?: () => void;
  } = $props();

  const id = $props.id();
</script>

<div class="drive-field">
  <label for="{id}-input">{label}</label>
  <input
    id="{id}-input"
    {type}
    bind:value
    {autocomplete}
    {disabled}
    spellcheck="false"
    autocapitalize="off"
    aria-invalid={error ? true : undefined}
    aria-describedby={error || hint ? `${id}-help` : undefined}
    {onblur}
  />
  {#if error}
    <small id="{id}-help" class="error" role="alert">
      <Icon icon={mdiAlertCircleOutline} size="16" aria-hidden />{error}
    </small>
  {:else if hint}
    <small id="{id}-help">{hint}</small>
  {/if}
</div>

<style>
  .drive-field {
    display: grid;
    gap: var(--fl-space-2);
  }
  label {
    font-size: var(--fl-font-callout);
    font-weight: 600;
  }
  input {
    width: 100%;
    min-height: 44px;
    padding: 0 var(--fl-space-3);
    color: var(--fl-text);
    font: inherit;
    font-size: var(--fl-font-callout);
    background: var(--fl-raised);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
  }
  input[aria-invalid='true'] {
    border-color: var(--fl-danger);
  }
  input:disabled {
    opacity: 0.6;
  }
  input:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
  small {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    line-height: 1.45;
  }
  small.error {
    display: flex;
    align-items: flex-start;
    gap: var(--fl-space-2);
    color: var(--fl-danger);
  }
  small.error :global(svg) {
    flex-shrink: 0;
    margin-top: 1px; /* fl-tokens-allow: lines the icon up with the text */
  }
</style>
