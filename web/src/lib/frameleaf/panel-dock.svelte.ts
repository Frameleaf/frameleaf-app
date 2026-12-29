import type { Action } from 'svelte/action';

/**
 * How many selection capsules are open (SelectionBar); the transfer dock (PanelDock) rises above
 * them. Not a `:root:has(.selection-bar.is-open)` rule: Chrome checks a `:has()` on the root again
 * whenever a span or input is added anywhere, and re-styles every span and input in the page, so each
 * frame of a photo grid scroll re-styled the whole sidebar.
 */
export const dockLift = $state({ selections: 0 });

/** `use:` for a selection bar of a page's own: the dock stands above it while it is there. */
export const liftsDock: Action = () => {
  dockLift.selections++;
  return { destroy: () => void dockLift.selections-- };
};
