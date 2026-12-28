<script lang="ts">
  /**
   * A small group of mutually exclusive view choices, matching the prototype's filter
   * segments. Each segment is an ordinary button carrying aria-pressed inside a labelled
   * group, so every segment is reachable with Tab and needs no roving-focus contract; the
   * pressed segment is distinguished by an elevated surface as well as the accent, so the
   * state is not carried by colour alone.
   *
   * Options and their counts come from the caller and are already translated.
   */
  let {
    label,
    options,
    value = $bindable(),
    disabled = false,
    onChange,
  }: {
    /** Accessible name for the group, for example "Media type". */
    label: string;
    /**
     * `label` is the segment's accessible name. `hint` is a decorative count, hidden from
     * assistive technology; callers that need the count announced fold it into `label`,
     * the way Picker options read "Camera A (12)".
     */
    options: { value: string; label: string; hint?: string }[];
    value?: string;
    disabled?: boolean;
    onChange?: (value: string) => void;
  } = $props();

  const select = (next: string) => {
    value = next;
    onChange?.(next);
  };
</script>

<div role="group" aria-label={label} class="segments">
  {#each options as option (option.value)}
    <button
      type="button"
      class="fl-control"
      {disabled}
      aria-pressed={value === option.value}
      onclick={() => select(option.value)}
    >
      {option.label}{#if option.hint}<small aria-hidden="true">{option.hint}</small>{/if}
    </button>
  {/each}
</div>

<style>
  .segments {
    display: inline-flex;
    padding: 0.1875rem;
    background: var(--fl-raised);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-shape-button, var(--fl-radius-control));
  }
  button {
    flex: 1;
    /*
     * A segment is never narrower than its label. The touch-size floor (tokens.css) would replace
     * that automatic minimum, and equal shares of the row then run long labels into each other.
     */
    min-width: min-content;
    padding: 0.3125rem 0.625rem;
    white-space: nowrap;
    font-size: var(--fl-font-small);
    color: var(--fl-muted);
    background: transparent;
    border: 0;
    /* Concentric with the track: its corner less its padding. */
    border-radius: var(--fl-shape-button, calc(var(--fl-radius-control) - 0.1875rem));
    transition:
      background var(--fl-motion-fast) var(--fl-ease),
      color var(--fl-motion-fast) var(--fl-ease);
  }
  /*
   * FL-1390: with a mouse the track is the control height, so a segment is that less the track's
   * padding and border (28px, the prototype's segment); what is pressed is still the 44px target.
   */
  @media (pointer: fine) {
    button {
      min-height: calc(var(--fl-control-height) - 0.375rem - 2px);
    }
  }
  button:hover:not(:disabled) {
    color: var(--fl-text);
  }
  button[aria-pressed='true'] {
    font-weight: 600;
    color: var(--fl-text);
    background: var(--fl-tab-on, var(--fl-panel));
    box-shadow: var(--fl-shadow-1);
  }
  button:disabled {
    color: var(--fl-muted);
    box-shadow: none;
  }
  small {
    margin-inline-start: 0.3125rem;
    font-size: var(--fl-font-micro);
    font-variant-numeric: var(--fl-numeric);
    color: var(--fl-muted);
  }
</style>
