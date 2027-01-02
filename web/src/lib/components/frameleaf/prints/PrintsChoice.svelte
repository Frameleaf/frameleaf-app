<script lang="ts" generics="T extends string">
  /** One choice out of a few, as a row of radio buttons (mock `Choice`). Arrow keys move between them. */
  type Option = { value: T; label: string; detail?: string; hex?: string; disabled?: boolean };
  let {
    label,
    value,
    options,
    onChange,
    wrap = false,
    stack = false,
  }: {
    label: string;
    value: T;
    options: Option[];
    onChange: (value: T) => void;
    wrap?: boolean;
    stack?: boolean;
  } = $props();

  /** The one Tab goes to: the choice made, or the first there is when what was chosen is not offered any more. */
  const entry = $derived.by(() => {
    const enabled = options.filter((option) => !option.disabled);
    return (enabled.find((option) => option.value === value) ?? enabled[0])?.value;
  });

  function onkeydown(event: KeyboardEvent) {
    const by = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
    if (!by) {
      return;
    }
    event.preventDefault();
    const enabled = options.filter((option) => !option.disabled);
    const at = enabled.findIndex((option) => option.value === entry);
    const next = enabled[(at + by + enabled.length) % enabled.length];
    if (next) {
      onChange(next.value);
      const group = event.currentTarget as HTMLElement;
      queueMicrotask(() => group.querySelector<HTMLElement>('[aria-checked="true"]')?.focus());
    }
  }
</script>

<div
  class="pb-choice"
  class:is-wrap={wrap}
  class:is-stack={stack}
  role="radiogroup"
  aria-label={label}
  tabindex="-1"
  {onkeydown}
>
  {#each options as option (option.value)}
    <button
      type="button"
      role="radio"
      aria-checked={value === option.value}
      tabindex={entry === option.value ? 0 : -1}
      disabled={option.disabled}
      onclick={() => onChange(option.value)}
    >
      {#if option.hex}<i style:background={option.hex} aria-hidden="true"></i>{/if}
      <span>{option.label}</span>
      {#if option.detail}<small>{option.detail}</small>{/if}
    </button>
  {/each}
</div>
