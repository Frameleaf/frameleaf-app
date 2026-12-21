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

  readonly table = $derived(LAYERS.flatMap((layer) => this.#layers[layer] ?? []));

  set(layer: ViewerKeyLayer, keys: ShortcutOptions[]): void {
    this.#layers[layer] = keys;
  }

  clear(layer: ViewerKeyLayer): void {
    delete this.#layers[layer];
  }
}

export const viewerKeys = new ViewerKeys();

/** Adds a component's keys to the table for as long as it is mounted; call it during component setup. */
export const useViewerKeys = (layer: ViewerKeyLayer, keys: () => ShortcutOptions[]): void => {
  $effect(() => {
    viewerKeys.set(layer, keys());
  });
  $effect(() => () => viewerKeys.clear(layer));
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
