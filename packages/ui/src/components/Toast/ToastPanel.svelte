<script lang="ts">
  import { zIndex } from '../../constants.js';
  import { isCustomToast } from '../../services/toast-manager.svelte.js';
  import type { ToastPanelProps } from '../../types.js';
  import { cleanClass } from '../../utilities/internal.js';
  import TooltipProvider from '../Tooltip/TooltipProvider.svelte';
  import Toast from './Toast.svelte';

  const { items, class: className, ...props }: ToastPanelProps = $props();

  const isEmpty = $derived(items.length === 0);

  let home: HTMLElement | undefined = $state();
  let panel: HTMLElement | undefined = $state();

  /**
   * The modal dialog on top, if one is open. Everything outside it is inert, which hit testing skips, and its
   * backdrop covers the window, so whatever is found in the corner belongs to it.
   */
  const topDialog = () => {
    const modals = document.querySelectorAll<HTMLElement>('dialog:modal');
    return modals.length > 1
      ? (document.elementFromPoint(0, 0)?.closest<HTMLElement>('dialog:modal') ?? [...modals].at(-1))
      : modals[0];
  };

  // A modal dialog makes the rest of the page inert, a popover too, so the messages move into the one on top, where
  // they can be read, clicked and tabbed to, and back again when it closes. As a popover the panel is drawn above
  // the dialog, whatever the dialog clips or moves.
  $effect(() => {
    if (isEmpty || !panel || !home) {
      return;
    }
    const [node, base] = [panel, home];
    const place = () => {
      const target = topDialog() ?? base;
      if (node.parentElement === target) {
        return;
      }
      const focused = node.contains(document.activeElement) ? document.activeElement : null;
      target.append(node);
      if (target !== base) {
        node.showPopover?.();
      }
      (focused as HTMLElement | null)?.focus();
    };
    place();
    const observer = new MutationObserver(place);
    observer.observe(document.body, { subtree: true, childList: true, attributeFilter: ['open'] });
    return () => {
      observer.disconnect();
      if (node.parentElement !== base) {
        base.append(node);
      }
    };
  });
</script>

<TooltipProvider>
  <div bind:this={home} class="contents">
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
  </div>
</TooltipProvider>
