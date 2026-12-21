import { tick } from 'svelte';
import type { Action } from 'svelte/action';
import { shortcuts } from '$lib/actions/shortcut';

interface ContextMenuNavigationOptions {
  /** Invoked when keyboard interaction requests closing the menu. */
  closeDropdown: () => void;
  /** Menu list container whose direct menuitem children are navigable. */
  container?: HTMLElement;
  /** Whether the dropdown menu is currently open. */
  isOpen: boolean;
  /** Custom Escape handler; replaces the default close behavior when supplied. */
  onEscape?: (event: KeyboardEvent) => void;
  /** Invoked when arrow navigation opens a closed dropdown before advancing. */
  openDropdown?: (event: KeyboardEvent) => void;
  /** Element ID of the currently highlighted menuitem. */
  selectedId: string | undefined;
  /** Reports the newly highlighted menuitem ID (or `undefined` when cleared). */
  selectionChanged: (id: string | undefined) => void;
}

const MENU_ITEM_SELECTOR = '[role^="menuitem"]';

const collectMenuItems = (container: HTMLElement): HTMLElement[] =>
  [...container.children].filter((child): child is HTMLElement => child.matches(MENU_ITEM_SELECTOR));

const findItemById = (container: HTMLElement | undefined, id: string | undefined): HTMLElement | undefined =>
  container && id !== undefined ? collectMenuItems(container).find((item) => item.id === id) : undefined;

const highlightItem = (item: HTMLElement, onSelect: (id: string | undefined) => void) => {
  item.scrollIntoView({ block: 'nearest' });
  onSelect(item.id);
};

export const contextMenuNavigation: Action<HTMLElement, ContextMenuNavigationOptions> = (node, initialOptions) => {
  let current = initialOptions;
  let previouslyOpen = initialOptions.isOpen;
  let sessionVersion = 0;
  let disposed = false;

  const invalidateSession = () => {
    sessionVersion += 1;
  };

  const dismissMenu = () => {
    invalidateSession();
    current.selectionChanged(undefined);
    current.closeDropdown();
  };

  const stepSelection = async (delta: -1 | 1, event: KeyboardEvent) => {
    const capturedVersion = sessionVersion;
    const priorContainer = current.isOpen ? current.container : undefined;

    if (current.openDropdown) {
      current.openDropdown(event);
      await tick();
    }

    if (disposed || capturedVersion !== sessionVersion || !current.isOpen) {
      return;
    }

    const { container, selectedId, selectionChanged } = current;
    if (!container || (priorContainer && priorContainer !== container)) {
      return;
    }

    const items = collectMenuItems(container);
    if (items.length === 0) {
      return;
    }

    const activeIndex = items.findIndex((item) => item.id === selectedId);
    const nextIndex =
      activeIndex + delta < 0 ? items.length - 1 : activeIndex + delta >= items.length ? 0 : activeIndex + delta;

    highlightItem(items[nextIndex], selectionChanged);
  };

  const jumpToBoundary = (edge: 'start' | 'end', event: KeyboardEvent) => {
    if (!current.isOpen || !current.container) {
      return;
    }
    event.preventDefault();

    const target = collectMenuItems(current.container).at(edge === 'start' ? 0 : -1);
    if (target) {
      highlightItem(target, current.selectionChanged);
    }
  };

  const handleEscape = (event: KeyboardEvent) => {
    if (current.onEscape) {
      current.onEscape(event);
      return;
    }
    event.stopPropagation();
    dismissMenu();
  };

  const handleActivate = (event: KeyboardEvent) => {
    if (current.isOpen && !current.selectedId) {
      invalidateSession();
      current.closeDropdown();
      return;
    }

    if (!current.selectedId) {
      void stepSelection(1, event);
      return;
    }

    findItemById(current.container, current.selectedId)?.click();
  };

  const shortcutBinding = shortcuts(node, [
    { shortcut: { key: 'ArrowUp' }, onShortcut: (event) => stepSelection(-1, event) },
    { shortcut: { key: 'ArrowDown' }, onShortcut: (event) => stepSelection(1, event) },
    { shortcut: { key: 'Home' }, onShortcut: (event) => jumpToBoundary('start', event), preventDefault: false },
    { shortcut: { key: 'End' }, onShortcut: (event) => jumpToBoundary('end', event), preventDefault: false },
    { shortcut: { key: 'Escape' }, onShortcut: handleEscape, preventDefault: false },
    { shortcut: { key: ' ' }, onShortcut: handleActivate },
    { shortcut: { key: 'Enter' }, onShortcut: handleActivate },
  ]);

  return {
    update(nextOptions) {
      if (previouslyOpen && !nextOptions.isOpen) {
        invalidateSession();
      }
      previouslyOpen = nextOptions.isOpen;
      current = nextOptions;
    },
    destroy() {
      disposed = true;
      shortcutBinding.destroy?.();
    },
  };
};
