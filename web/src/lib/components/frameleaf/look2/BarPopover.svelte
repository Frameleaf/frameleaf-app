<script lang="ts">
  import { clickOutside } from '$lib/actions/click-outside';
  import Portal from '$lib/elements/Portal.svelte';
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
   * A button in a 2.0 page row and the panel it opens, drawn on the body: the timeline clips what is inside it.
   * A press elsewhere closes it.
   */
  let { label, name = label, icon, count = 0, open = $bindable(false), children }: Props = $props();

  let button = $state<HTMLButtonElement>();
  let panel = $state<HTMLElement>();

  const MARGIN = 8;
  const place = () => {
    if (!button || !panel) {
      return;
    }
    const from = button.getBoundingClientRect();
    // It opens towards the middle of the page.
    const wanted = from.left + from.right < innerWidth ? from.left : from.right - panel.offsetWidth;
    const left = Math.min(Math.max(MARGIN, wanted), innerWidth - panel.offsetWidth - MARGIN);
    panel.style.left = `${Math.max(MARGIN, left)}px`;
    const below = innerHeight - from.bottom - 6 - MARGIN * 2;
    const above = from.top - 6 - MARGIN * 2;
    // Under the button, unless that leaves too little to use and there is more room over it.
    const over = below < 200 && above > below;
    panel.style.top = over ? 'auto' : `${Math.round(from.bottom + 6)}px`;
    panel.style.bottom = over ? `${Math.round(innerHeight - from.top + 6)}px` : 'auto';
    panel.style.maxHeight = `${Math.round(over ? above : below)}px`;
  };

  $effect(() => {
    if (!open || !panel) {
      return;
    }
    place();
    panel.querySelector<HTMLElement>('button, a, input')?.focus({ preventScroll: true });
    const size = new ResizeObserver(place);
    size.observe(document.documentElement);
    return () => size.disconnect();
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
    onclick={() => (open = !open)}
  >
    <Icon {icon} size="18" aria-hidden />
    <span class="fl2-tool-label">{label}</span>
    {#if count > 0}<span class="fl2-count" aria-hidden="true">{count}</span>{/if}
  </button>
</div>
{#if open}
  <Portal target="body">
    <div
      bind:this={panel}
      class="frameleaf fl2-pop"
      role="dialog"
      tabindex="-1"
      aria-label={label}
      use:clickOutside={{
        // The button closes it by itself.
        onOutclick: () => !button?.matches(':hover') && (open = false),
        onEscape: () => {
          open = false;
          button?.focus({ preventScroll: true });
        },
      }}
    >
      {@render children()}
    </div>
  </Portal>
{/if}
