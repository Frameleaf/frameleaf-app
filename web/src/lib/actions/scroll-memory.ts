import { toStore } from 'svelte/store';
import { navigating } from '$app/state';
import { SessionStorageKey } from '$lib/constants';
import { handlePromiseError } from '$lib/utils';

interface ScrollMemoryBaseOptions {
  /** Shared route prefix used to detect navigation within the same page group. */
  routeStartsWith: string;
  /** Optional hook executed before clearing stored scroll state. */
  beforeClear?: () => void;
}

interface ScrollMemoryOptions extends ScrollMemoryBaseOptions {
  /** Optional hook executed before persisting the current scroll offset. */
  beforeSave?: () => void;
  /** Optional async loader awaited prior to restoring the saved scroll offset. */
  beforeScroll?: () => Promise<void>;
}

const readStoredScroll = (): string | null => sessionStorage.getItem(SessionStorageKey.SCROLL_POSITION);

const clearStoredScroll = (beforeClear?: () => void) => {
  beforeClear?.();
  sessionStorage.removeItem(SessionStorageKey.SCROLL_POSITION);
};

/**
 * Persists a scroll container's vertical offset when navigating into a child route
 * and restores it when returning to the parent route.
 */
export function scrollMemory(node: HTMLElement, options: ScrollMemoryOptions) {
  const { routeStartsWith, beforeSave, beforeClear, beforeScroll } = options;
  let disposed = false;

  const unsubscribe = toStore(() => navigating.to).subscribe((destination) => {
    if (!destination || readStoredScroll()) {
      return;
    }

    if (destination.url.pathname.startsWith(routeStartsWith)) {
      beforeSave?.();
      sessionStorage.setItem(SessionStorageKey.SCROLL_POSITION, String(node.scrollTop));
    } else {
      clearStoredScroll(beforeClear);
    }
  });

  const restoreScrollPosition = async () => {
    await beforeScroll?.();
    if (disposed) {
      return;
    }

    const savedOffset = readStoredScroll();
    if (savedOffset) {
      node.scroll({ top: Number(savedOffset), behavior: 'instant' });
    }
    clearStoredScroll(beforeClear);
  };

  handlePromiseError(restoreScrollPosition());

  return {
    destroy() {
      disposed = true;
      unsubscribe();
    },
  };
}

/** Clears saved scroll memory when navigating away from a subpage's route group. */
export function scrollMemoryClearer(_node: HTMLElement, options: ScrollMemoryBaseOptions) {
  const { routeStartsWith, beforeClear } = options;

  const unsubscribe = toStore(() => navigating.to).subscribe((destination) => {
    if (!destination || destination.url.pathname.startsWith(routeStartsWith)) {
      return;
    }
    clearStoredScroll(beforeClear);
  });

  return {
    destroy() {
      unsubscribe();
    },
  };
}
