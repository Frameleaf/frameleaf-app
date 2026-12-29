import { tick } from 'svelte';
import { mediaQueryManager } from '$lib/stores/media-query-manager.svelte';

const FIELD = 'input, textarea, select, button';

/**
 * Frameleaf 2.0: somebody pressed on before the page had what it needs. Brings the part that is missing into
 * view, puts the focus in it and shakes it once (not with reduced motion), after its message has been drawn.
 */
export const pointTo = async (selector: string) => {
  await tick();
  const part = document.querySelector<HTMLElement>(selector);
  if (!part) {
    return;
  }
  const calm = mediaQueryManager.reducedMotion;
  const field = part.matches(FIELD) ? part : part.querySelector<HTMLElement>(FIELD);
  field?.focus({ preventScroll: true });
  part.scrollIntoView?.({ block: 'center', behavior: calm ? 'auto' : 'smooth' });
  if (!calm) {
    const shaken = part.closest('.auth-field') ?? part;
    shaken.animate?.(
      {
        transform: ['none', 'translateX(-8px)', 'translateX(7px)', 'translateX(-4px)', 'translateX(2px)', 'none'],
      },
      { duration: 420, easing: 'ease-out' },
    );
  }
};
