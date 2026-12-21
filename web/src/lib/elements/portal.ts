import { tick } from 'svelte';
import { handlePromiseError } from '$lib/utils';

type PortalTarget = HTMLElement | string;

/**
 * Moves `element` into a target `HTMLElement` or CSS selector container and
 * un-hides it once mounted. Supports deferred selector targets on the next tick.
 */
export function portal(element: HTMLElement, initialTarget: PortalTarget = 'body') {
  let requestToken = 0;
  let disposed = false;

  const update = async (nextTarget: PortalTarget) => {
    if (disposed) {
      return;
    }

    const token = ++requestToken;
    let host: Element | null;

    if (typeof nextTarget === 'string') {
      host = document.querySelector(nextTarget);
      if (host === null) {
        await tick();
        if (disposed || token !== requestToken) {
          return;
        }
        host = document.querySelector(nextTarget);
      }
      if (host === null) {
        throw new Error(`No element found matching css selector: "${nextTarget}"`);
      }
    } else if (nextTarget instanceof HTMLElement) {
      host = nextTarget;
    } else {
      const kind = nextTarget === null ? 'null' : typeof nextTarget;
      throw new TypeError(`Unknown portal target type: ${kind}. Allowed types: string (CSS selector) or HTMLElement.`);
    }

    host.append(element);
    element.hidden = false;
  };

  const destroy = () => {
    disposed = true;
    element.remove();
  };

  handlePromiseError(update(initialTarget));

  return { update, destroy };
}
