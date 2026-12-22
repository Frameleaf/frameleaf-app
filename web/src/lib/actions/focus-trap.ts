import { tick } from 'svelte';
import { getTabbable } from '$lib/utils/focus-util';

interface FocusTrapOptions {
  /** Whether keyboard focus should currently be constrained within the container. */
  active?: boolean;
  /**
   * Where focus goes when the trap activates: its first tabbable control (the default), or the
   * container itself (it needs a `tabindex`). FL-2304: the viewer opened with focus on its first
   * control, "Close viewer", so Space closed it instead of reaching the viewer's own Space key.
   */
  initialFocus?: 'first' | 'container';
}

type SentinelRole = 'start' | 'backup' | 'end';

const isSentinelNode = (element: HTMLElement | SVGElement): boolean =>
  element instanceof HTMLElement && Object.hasOwn(element.dataset, 'focusTrap');

const createSentinel = (role: SentinelRole): HTMLDivElement => {
  const element = document.createElement('div');
  element.dataset.focusTrap = role;
  if (role === 'backup') {
    element.setAttribute('tabindex', '-1');
  } else {
    element.style.outline = 'none';
  }
  return element;
};

/**
 * Constrains Tab focus within `container` using boundary sentinels and restores
 * focus to the previously active element when destroyed.
 */
export function focusTrap(container: HTMLElement, initialOptions?: FocusTrapOptions) {
  const returnTarget = document.activeElement;
  let active = initialOptions?.active ?? true;
  let initialFocus = initialOptions?.initialFocus ?? 'first';
  let disposed = false;
  let activationToken = 0;

  const startGuard = createSentinel('start');
  const fallbackGuard = createSentinel('backup');
  const endGuard = createSentinel('end');
  const boundaryGuards = [startGuard, endGuard] as const;

  const syncBoundaryGuards = (enabled: boolean) => {
    for (const guard of boundaryGuards) {
      guard.setAttribute('tabindex', enabled ? '0' : '-1');
      guard.setAttribute('aria-hidden', String(!enabled));
    }
  };

  syncBoundaryGuards(active);

  container.prepend(startGuard, fallbackGuard);
  container.append(endGuard);

  const listInnerTabbables = () => getTabbable(container, false).filter((element) => !isSentinelNode(element));

  const focusBoundary = (edge: 'first' | 'last', fallbackToGuard: boolean) => {
    if (!active) {
      return;
    }
    const candidates = listInnerTabbables();
    const target = edge === 'first' ? candidates.at(0) : candidates.at(-1);
    if (target) {
      target.focus();
    } else if (fallbackToGuard) {
      fallbackGuard.focus();
    }
  };

  const scheduleInitialFocus = async () => {
    const token = ++activationToken;
    // Wait a tick so containers mounted inside a <Portal> are settled in the DOM.
    await tick();
    if (disposed || !active || token !== activationToken) {
      return;
    }

    if (initialFocus === 'container') {
      container.focus();
      return;
    }

    const firstTarget = listInnerTabbables().at(0);
    if (firstTarget) {
      firstTarget.focus();
    } else {
      fallbackGuard.setAttribute('tabindex', '-1');
      fallbackGuard.focus();
    }
  };

  const listeners = new AbortController();
  const { signal } = listeners;

  // Tab from the focused container lands on the start guard first; that is a step forward, not a wrap.
  startGuard.addEventListener(
    'focus',
    (event) => focusBoundary(event.relatedTarget === container ? 'first' : 'last', true),
    { signal },
  );
  fallbackGuard.addEventListener('focus', () => focusBoundary('first', false), { signal });
  endGuard.addEventListener('focus', () => focusBoundary('first', true), { signal });

  if (active) {
    void scheduleInitialFocus();
  }

  return {
    update(nextOptions?: FocusTrapOptions) {
      active = nextOptions?.active ?? true;
      initialFocus = nextOptions?.initialFocus ?? 'first';
      syncBoundaryGuards(active);
      if (active) {
        void scheduleInitialFocus();
      }
    },
    destroy() {
      disposed = true;
      listeners.abort();
      startGuard.remove();
      fallbackGuard.remove();
      endGuard.remove();

      if (returnTarget instanceof HTMLElement) {
        returnTarget.focus();
      }
    },
  };
}
