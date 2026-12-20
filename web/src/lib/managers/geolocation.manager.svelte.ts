import { getPrivateBrowserStateGeneration } from '$lib/frameleaf/private-browser-state';
import type { LatLng } from '$lib/types';

class GeolocationManager {
  #recorded = $state<{ point: LatLng; generation: number }>();

  get lastPoint(): LatLng | undefined {
    const entry = this.#recorded;
    if (!entry || entry.generation !== getPrivateBrowserStateGeneration()) {
      return undefined;
    }

    return entry.point;
  }

  onSelected(point: LatLng, generation: number): void {
    if (generation !== getPrivateBrowserStateGeneration()) {
      return;
    }

    this.#recorded = { point, generation };
  }
}

export const geolocationManager = new GeolocationManager();
