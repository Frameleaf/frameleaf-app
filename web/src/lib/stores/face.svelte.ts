import { getFaces, type AssetFaceResponseDto, type PersonResponseDto } from '@frameleaf/sdk';
import { SvelteMap } from 'svelte/reactivity';
import { onLibraryAccessChange } from '$lib/frameleaf/library-access';
import { assetCacheManager } from '$lib/managers/AssetCacheManager.svelte';

function createDeferredGate(): { promise: Promise<void>; release: () => void } {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

/**
 * Reactive face metadata store for the active asset view, including owner-only hidden faces
 * and generation-guarded concurrency control across asset switches and access-boundary changes.
 */
class FaceStore {
  #visibleFaces = $state<AssetFaceResponseDto[]>([]);
  #hiddenFaces = $state<AssetFaceResponseDto[]>([]);
  #hiddenController: AbortController | undefined;
  #inflightVisible: Promise<void> | undefined;
  #epoch = 0;

  readonly people = $derived.by(() => {
    const uniqueById = new Map<string, PersonResponseDto>();
    for (const face of this.#visibleFaces) {
      if (face.person) {
        uniqueById.set(face.person.id, face.person);
      }
    }
    return [...uniqueById.values()];
  });

  readonly facesByPersonId = $derived.by(() => {
    const grouped = new SvelteMap<string, AssetFaceResponseDto[]>();
    for (const face of this.#visibleFaces) {
      const personId = face.person?.id;
      if (!personId) {
        continue;
      }
      const bucket = grouped.get(personId);
      if (bucket) {
        bucket.push(face);
      } else {
        grouped.set(personId, [face]);
      }
    }
    return grouped;
  });

  constructor() {
    onLibraryAccessChange(() => {
      this.#discardHiddenFaces();
    });
  }

  get data(): AssetFaceResponseDto[] {
    return this.#visibleFaces;
  }

  get hiddenFaces(): AssetFaceResponseDto[] {
    return this.#hiddenFaces;
  }

  /** Fetches owner-hidden faces for an asset, aborting any superseded hidden-face request. */
  async loadHiddenFaces(assetId: string): Promise<void> {
    const prior = this.#hiddenController;
    const controller = new AbortController();
    this.#hiddenController = controller;
    prior?.abort();

    if (this.#hiddenController !== controller) {
      return;
    }

    try {
      const allFaces = await getFaces({ id: assetId, withHidden: true }, { signal: controller.signal });
      if (this.#hiddenController === controller && !controller.signal.aborted) {
        this.#hiddenFaces = allFaces.filter((face) => Boolean(face.hiddenAt));
      }
    } catch {
      if (this.#hiddenController === controller && !controller.signal.aborted) {
        this.#hiddenFaces = [];
      }
    } finally {
      if (this.#hiddenController === controller) {
        this.#hiddenController = undefined;
      }
    }
  }

  /** Loads visible faces for an asset once per clear cycle; concurrent callers share the active request. */
  async getAssetFaces(id: string): Promise<void> {
    if (this.#inflightVisible) {
      await this.#inflightVisible;
      return;
    }

    const requestEpoch = this.#epoch;
    const gate = createDeferredGate();
    this.#inflightVisible = gate.promise;

    try {
      const faces = await assetCacheManager.getAssetFaces(id);
      if (requestEpoch === this.#epoch && this.#inflightVisible === gate.promise) {
        this.#visibleFaces = faces;
      }
    } catch {
      if (requestEpoch === this.#epoch && this.#inflightVisible === gate.promise) {
        this.#inflightVisible = undefined;
      }
    } finally {
      gate.release();
    }
  }

  /** Resets face request ownership and cache; `keepShown` keeps current faces rendered until replaced. */
  clear(keepShown = false): void {
    this.#epoch += 1;
    this.#inflightVisible = undefined;
    assetCacheManager.clearFaceCache();
    if (!keepShown) {
      this.#visibleFaces = [];
    }
    this.#discardHiddenFaces();
  }

  #discardHiddenFaces(): void {
    const prior = this.#hiddenController;
    this.#hiddenController = undefined;
    this.#hiddenFaces = [];
    prior?.abort();
  }
}

export const faceManager = new FaceStore();
