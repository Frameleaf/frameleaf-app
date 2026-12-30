<script lang="ts">
  import { zIndex } from '../../constants.js';
  import { isCustomToast } from '../../services/toast-manager.svelte.js';
  import type { ToastPanelProps } from '../../types.js';
  import { cleanClass } from '../../utilities/internal.js';
  import TooltipProvider from '../Tooltip/TooltipProvider.svelte';
  import Toast from './Toast.svelte';

  const { items, class: className, ...props }: ToastPanelProps = $props();

  const isEmpty = $derived(items.length === 0);

  let panel: HTMLElement | undefined = $state();
  let shown = 0;

  // A modal dialog and its backdrop cover the whole page, so a message that arrives while one is open is
  // raised above it: the last popover shown is on top.
  $effect(() => {
    const arrived = items.length > shown;
    shown = items.length;
    if (arrived && panel?.showPopover && document.querySelector('dialog:modal')) {
      panel.hidePopover();
      panel.showPopover();
    }
  });
</script>

<TooltipProvider>
  <div
    bind:this={panel}
    popover="manual"
    class={cleanClass(
      'overflow-visible border-0 bg-transparent text-inherit',
      isEmpty ? 'hidden' : 'absolute top-0 right-0 flex flex-col items-end justify-end gap-2 p-4',
      zIndex.ToastPanel,
      className,
    )}
    {...props}
  >
    {#each items as item (item.id)}
      {#if isCustomToast(item)}
        <item.component {...item.props} />
      {:else}
        <Toast {...item} />
      {/if}
    {/each}
  </div>
</TooltipProvider>
