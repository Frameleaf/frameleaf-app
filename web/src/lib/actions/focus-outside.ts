import { on } from 'svelte/events';

interface FocusOutsideOptions {
  onFocusOut?: (event: FocusEvent) => void;
}

const isDestinationOutside = (container: HTMLElement, destination: EventTarget | null): boolean =>
  destination === null || (destination instanceof Node && !container.contains(destination));

/**
 * Calls `onFocusOut` whenever keyboard or pointer focus leaves `node`,
 * reusing a single listener across option updates.
 */
export function focusOutside(node: HTMLElement, initialOptions: FocusOutsideOptions = {}) {
  let current = initialOptions;

  const detach = on(node, 'focusout', (event: FocusEvent) => {
    if (current.onFocusOut && isDestinationOutside(node, event.relatedTarget)) {
      current.onFocusOut(event);
    }
  });

  return {
    update(nextOptions: FocusOutsideOptions = {}) {
      current = nextOptions;
    },
    destroy() {
      detach();
    },
  };
}
