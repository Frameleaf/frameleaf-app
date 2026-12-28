<script lang="ts">
  import { Icon } from '@frameleaf/ui';
  import type { Snippet } from 'svelte';

  type Props = {
    label: string;
    /** What a screen reader hears, where it says more than the label ("Filter, 2 on"). */
    name?: string;
    icon: string;
    count?: number;
    open?: boolean;
    children: Snippet;
  };

  /**
   * A button in a 2.0 page row and the panel it opens. The browser's own popover: it is drawn above everything
   * on the page (the timeline clips what is inside it), and a press elsewhere closes it.
   */
  let { label, name = label, icon, count = 0, open = $bindable(false), children }: Props = $props();

  let button = $state<HTMLButtonElement>();
  let panel = $state<HTMLElement>();
  /** When a press on the button closes the open panel, the click that follows must not open it again. */
  let closedAt = 0;

  const MARGIN = 8;
  const place = () => {
    if (!button || !panel) {
      return;
    }
    const from = button.getBoundingClientRect();
    const left = Math.min(Math.max(MARGIN, from.right - panel.offsetWidth), innerWidth - panel.offsetWidth - MARGIN);
    panel.style.left = `${Math.max(MARGIN, left)}px`;
    panel.style.top = `${Math.round(from.bottom + 6)}px`;
    panel.style.maxHeight = `${Math.max(200, Math.round(innerHeight - from.bottom - 6 - MARGIN * 2))}px`;
  };

  $effect(() => {
    if (!open || !panel) {
      return;
    }
    panel.showPopover();
    place();
    panel.querySelector<HTMLElement>('button, a, input')?.focus({ preventScroll: true });
    addEventListener('resize', place);
    return () => removeEventListener('resize', place);
  });
</script>

<div class="fl2-pop-host">
  <button
    bind:this={button}
    type="button"
    class="fl2-tool fl-control"
    class:is-on={open || count > 0}
    aria-haspopup="dialog"
    aria-expanded={open}
    aria-label={name}
    title={label}
    onclick={(event) => {
      if (event.timeStamp - closedAt > 300) {
        open = true;
      }
    }}
  >
    <Icon {icon} size="18" aria-hidden />
    <span class="fl2-tool-label">{label}</span>
    {#if count > 0}<span class="fl2-count" aria-hidden="true">{count}</span>{/if}
  </button>
  {#if open}
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <div
      bind:this={panel}
      class="fl2-pop"
      popover="auto"
      role="dialog"
      tabindex="-1"
      aria-label={label}
      ontoggle={(event) => {
        if (event.newState === 'closed') {
          closedAt = event.timeStamp;
          open = false;
        }
      }}
      onkeydown={(event) => {
        // Escape is the panel's, not the library's clear-selection.
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          open = false;
          button?.focus({ preventScroll: true });
        }
      }}
    >
      {@render children()}
    </div>
  {/if}
</div>
