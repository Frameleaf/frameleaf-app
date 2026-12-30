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

  const scrolls = (element: Element) =>
    element.scrollHeight > element.clientHeight && /auto|scroll/.test(getComputedStyle(element).overflowY);

  /**
   * The dialog's own last buttons: its footer, or what stands for one where the whole dialog scrolls. Nothing in a
   * list that scrolls inside the dialog counts.
   */
  const buttonBar = (dialog: HTMLElement) => {
    const bars = dialog.querySelectorAll('footer, .dialog-actions, [class*="-dialog-actions"], .actions, .buttons');
    const own = [...bars].filter((bar) => {
      let parent = bar.parentElement;
      while (parent && parent !== dialog && !scrolls(parent)) {
        parent = parent.parentElement;
      }
      return parent === dialog;
    });
    return own.findLast((bar) => bar.matches('footer, .dialog-actions')) ?? own.at(-1);
  };

  // A modal dialog makes the rest of the page inert, a popover too, so the messages move into the one on top, where
  // they can be read, clicked and tabbed to, and back again when it closes. As a popover the panel is drawn above
  // the dialog, whatever the dialog clips or moves.
  $effect(() => {
    if (isEmpty || !panel || !home) {
      return;
    }
    const [node, base] = [panel, home];
    // Up, off the dialog's buttons (FL-2512), but never away from under a press on × or Undo.
    let pressed = false;
    let pressAbort: AbortController | undefined;
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    const settle = () => {
      if (pressed) {
        return;
      }
      node.style.translate = '';
      const dialog = node.closest('dialog');
      const bar = dialog && buttonBar(dialog)?.getBoundingClientRect();
      if (!bar) {
        return;
      }
      const { top, bottom } = node.getBoundingClientRect();
      const visible = bar.height > 0 && bar.top < dialog.getBoundingClientRect().bottom;
      if (visible && bar.top < bottom && bar.bottom > top) {
        node.style.translate = `0 ${-Math.min(bottom + GAP - bar.top, Math.max(top, 0))}px`;
      }
    };
    const release = () => {
      pressAbort?.abort();
      pressAbort = undefined;
      pressed = false;
      clearTimeout(settleTimer);
      // After the click that this may be.
      settleTimer = setTimeout(settle);
    };
    const press = () => {
      pressAbort?.abort();
      pressAbort = new AbortController();
      pressed = true;
      const { signal } = pressAbort;
      addEventListener('pointerup', release, { once: true, signal });
      addEventListener('pointercancel', release, { once: true, signal });
    };
    node.addEventListener('pointerdown', press);
    const sizes = new ResizeObserver(settle);
    let watched: HTMLElement | undefined;
    const opened = ({ target }: Event) => target === watched && settle();
    // Not while it scrolls: only once that has ended.
    const watch = (dialog?: HTMLElement) => {
      watched?.removeEventListener('animationend', opened);
      watched?.removeEventListener('scrollend', settle, true);
      sizes.disconnect();
      watched = dialog;
      if (dialog) {
        dialog.addEventListener('animationend', opened);
        dialog.addEventListener('scrollend', settle, true);
        for (const element of [node, dialog, buttonBar(dialog)]) {
          if (element) {
            sizes.observe(element);
          }
        }
      }
    };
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
      watch(target === base ? undefined : target);
      settle();
    };
    place();
    const observer = new MutationObserver(place);
    observer.observe(document.body, { subtree: true, childList: true, attributeFilter: ['open'] });
    return () => {
      pressAbort?.abort();
      clearTimeout(settleTimer);
      observer.disconnect();
      watch();
      node.removeEventListener('pointerdown', press);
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
