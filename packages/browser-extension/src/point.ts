import { tick } from 'svelte';

/** A button pressed too soon: brings the part that is missing into view and puts the keyboard there. */
export async function pointTo(find: () => HTMLElement | null | undefined) {
  await tick();
  const node = find();
  const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
  node?.scrollIntoView({
    block: 'center',
    behavior: still ? 'auto' : 'smooth',
  });
  // a part that takes the keyboard itself keeps it, so the next Enter presses nothing
  const field =
    '[tabindex="-1"], ' +
    'input:not(:disabled), select:not(:disabled), button:not(:disabled)';
  (node?.matches(field)
    ? node
    : node?.querySelector<HTMLElement>(field)
  )?.focus({ preventScroll: true });
}
