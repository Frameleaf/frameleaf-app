import { MediaQuery } from 'svelte/reactivity';
import { fromStore } from 'svelte/store';
import { reduceMotion } from '$lib/stores/reduce-motion.store';

/**
 * Reactive media-query facade combining CSS viewport/input queries with the user's
 * per-device reduced-motion preference.
 */
class MediaQueryManager {
  readonly #coarsePointer = new MediaQuery('pointer:coarse');
  readonly #compactViewport = new MediaQuery('max-width: 767px');
  readonly #fullSidebarViewport = new MediaQuery('min-width: 850px');
  readonly #wideInspectorViewport = new MediaQuery('min-width: 1001px');
  readonly #systemReducedMotion = new MediaQuery('prefers-reduced-motion: reduce');
  readonly #userReducedMotion = fromStore(reduceMotion);

  get pointerCoarse(): boolean {
    return this.#coarsePointer.current;
  }

  get maxMd(): boolean {
    return this.#compactViewport.current;
  }

  get isFullSidebar(): boolean {
    return this.#fullSidebarViewport.current;
  }

  get reducedMotion(): boolean {
    return this.#systemReducedMotion.current || this.#userReducedMotion.current;
  }

  get wideInspector(): boolean {
    return this.#wideInspectorViewport.current;
  }
}

export const mediaQueryManager = new MediaQueryManager();
