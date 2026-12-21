import type { ActionReturn } from 'svelte/action';
import { matchesShortcut } from '$lib/actions/shortcut';

interface ClickOutsideOptions {
  onOutclick?: () => void;
  onEscape?: () => void;
}

const ESCAPE_KEY = { key: 'Escape' } as const;

/**
 * Invokes callbacks when pointer clicks land outside `node` or when Escape is
 * pressed inside `node`, keeping listener bindings stable across option updates.
 */
export function clickOutside(
  node: HTMLElement,
  initialOptions: ClickOutsideOptions = {},
): ActionReturn<ClickOutsideOptions | undefined> {
  let current = initialOptions;
  const abortController = new AbortController();
  const { signal } = abortController;

  const onDocumentMouseDown = (event: MouseEvent) => {
    const target = event.target as Node | null;
    if (target && node.contains(target)) {
      return;
    }
    current.onOutclick?.();
  };

  const onNodeKeyDown = (event: KeyboardEvent) => {
    if (!current.onEscape || !matchesShortcut(event, ESCAPE_KEY)) {
      return;
    }
    event.stopPropagation();
    current.onEscape();
  };

  document.addEventListener('mousedown', onDocumentMouseDown, { signal });
  node.addEventListener('keydown', onNodeKeyDown, { signal });

  return {
    update(nextOptions: ClickOutsideOptions = {}) {
      current = nextOptions;
    },
    destroy() {
      abortController.abort();
    },
  };
}
