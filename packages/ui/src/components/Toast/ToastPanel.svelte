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

  const GAP = 8;

  /**
   * How far up the messages go so none of the dialog's buttons is under them (FL-2512): past the ones they would
   * cover, and on to the first free place. A dialog with no free place keeps at least its lowest buttons clear.
   */
  const liftAbove = (dialog: HTMLElement, node: HTMLElement) => {
    const panel = node.getBoundingClientRect();
    const messages = [...node.children].map((child) => child.getBoundingClientRect());
    const left = Math.min(...messages.map((rect) => rect.left));
    const right = Math.max(...messages.map((rect) => rect.right));
    const buttons = [...dialog.querySelectorAll('button, a[href], [role="button"]')]
      .filter((button) => !node.contains(button))
      .map((button) => ({ button, rect: button.getBoundingClientRect() }))
      .filter(({ button, rect }) => {
        if (rect.width === 0 || rect.left >= right || rect.right <= left) {
          return false;
        }
        // Not the ones that are scrolled out of sight.
        const [x, y] = [rect.left + rect.width / 2, rect.top + rect.height / 2];
        return button.contains(document.elementsFromPoint(x, y).find((found) => !node.contains(found)) ?? null);
      });
    let top = panel.top;
    let lowest: number | undefined;
    for (;;) {
      const covered = buttons.filter(({ rect }) => rect.top < top + panel.height && rect.bottom > top);
      if (covered.length === 0) {
        return panel.top - top;
      }
      top = Math.min(...covered.map(({ rect }) => rect.top)) - GAP - panel.height;
      lowest ??= Math.max(top, 0);
      if (top < 0) {
        return panel.top - lowest;
      }
    }
  };

  // A modal dialog makes the rest of the page inert, a popover too, so the messages move into the one on top, where
  // they can be read, clicked and tabbed to, and back again when it closes. As a popover the panel is drawn above
  // the dialog, whatever the dialog clips or moves.
  $effect(() => {
    if (isEmpty || !panel || !home) {
      return;
    }
    const [node, base] = [panel, home];
    const settle = () => {
      const dialog = node.closest('dialog');
      node.style.translate = '';
      const lift = dialog ? liftAbove(dialog, node) : 0;
      node.style.translate = lift > 0 ? `0 ${-lift}px` : '';
    };
    const sizes = new ResizeObserver(settle);
    // A dialog's buttons are where they stay once it has finished opening, or scrolling.
    const moves = ['animationend', 'scrollend'];
    let watched: HTMLElement | undefined;
    const watch = (dialog?: HTMLElement) => {
      for (const move of moves) {
        watched?.removeEventListener(move, settle, true);
        dialog?.addEventListener(move, settle, true);
      }
      sizes.disconnect();
      if (dialog) {
        sizes.observe(node);
        sizes.observe(dialog);
      }
      watched = dialog;
    };
    const place = () => {
      const target = topDialog() ?? base;
      if (node.parentElement === target) {
        settle();
        return;
      }
      const focused = node.contains(document.activeElement) ? document.activeElement : null;
      target.append(node);
      if (target !== base) {
        node.showPopover?.();
      }
      (focused as HTMLElement | null)?.focus();
      watch(target === base ? undefined : target);
      settle();
    };
    place();
    const observer = new MutationObserver(place);
    observer.observe(document.body, { subtree: true, childList: true, attributeFilter: ['open'] });
    return () => {
      observer.disconnect();
      watch();
      node.style.translate = '';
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
