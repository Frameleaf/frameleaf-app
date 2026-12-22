import { shortcuts, type ShortcutOptions } from '$lib/actions/shortcut';

/**
 * FL-2262: who adds keys to the viewer's one key table. Earlier layers win a key: the video's own keys
 * (Space, Shift with an arrow, zoom) come before the viewer's arrows, and the slideshow's come last.
 */
const LAYERS = ['video', 'viewer', 'slideshow'] as const;
export type ViewerKeyLayer = (typeof LAYERS)[number];

/**
 * The viewer's single key table (viewer rewrite, design section 4). The viewer frame listens once with
 * `use:shortcuts={viewerKeys.table}`; the video player and the slideshow bar add their keys here
 * instead of registering listeners of their own, so one key press is decided in one place.
 */
class ViewerKeys {
  #layers = $state<Partial<Record<ViewerKeyLayer, ShortcutOptions[]>>>({});
  #owners: Partial<Record<ViewerKeyLayer, symbol>> = {};

  readonly table = $derived(LAYERS.flatMap((layer) => this.#layers[layer] ?? []));

  set(layer: ViewerKeyLayer, keys: ShortcutOptions[], owner?: symbol): void {
    this.#layers[layer] = keys;
    if (owner === undefined) {
      delete this.#owners[layer];
    } else {
      this.#owners[layer] = owner;
    }
  }

  clear(layer: ViewerKeyLayer, owner?: symbol): void {
    if (owner !== undefined && this.#owners[layer] !== owner) {
      return;
    }
    delete this.#layers[layer];
    delete this.#owners[layer];
  }
}

export const viewerKeys = new ViewerKeys();

/** Adds a component's keys to the table for as long as it is mounted; call it during component setup. */
export const useViewerKeys = (layer: ViewerKeyLayer, keys: () => ShortcutOptions[]): void => {
  const owner = Symbol(layer);
  $effect(() => {
    viewerKeys.set(layer, keys(), owner);
  });
  $effect(() => () => viewerKeys.clear(layer, owner));
};

/**
 * Listens for the table's keys on `node` until the returned function is called. The viewer frame
 * listens on the document; a test that renders the player or the slideshow bar alone does the same.
 */
export const listenToViewerKeys = (node: Document | HTMLElement): (() => void) => {
  const action = shortcuts(node as HTMLElement, viewerKeys.table);
  const stop = $effect.root(() => {
    $effect(() => action.update?.(viewerKeys.table));
  });
  return () => {
    stop();
    action.destroy?.();
  };
};
