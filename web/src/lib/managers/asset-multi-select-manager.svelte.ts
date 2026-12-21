import { SvelteMap } from 'svelte/reactivity';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { eventManager } from '$lib/managers/event-manager.svelte';
import type { TimelineAsset } from '$lib/managers/timeline-manager/types';

export type AssetMultiSelectOptions = {
  resetOnNavigate?: boolean;
};

export class AssetMultiSelectManager {
  #selected = new SvelteMap<string, TimelineAsset>();

  selectionActive = $derived(this.#selected.size > 0);
  assets = $derived([...this.#selected.values()]);
  ownedAssets = $derived.by(() => {
    if (!authManager.authenticated) {
      return this.assets;
    }

    const currentUserId = authManager.user.id;
    return this.assets.filter(({ ownerId }) => ownerId === currentUserId);
  });

  constructor(options: AssetMultiSelectOptions = {}) {
    if (options.resetOnNavigate) {
      eventManager.on({ AppNavigate: () => this.clear() });
    }
  }

  hasSelectedAsset(assetId: string): boolean {
    return this.#selected.has(assetId);
  }

  selectAsset(asset: TimelineAsset): void {
    this.#selected.set(asset.id, asset);
  }

  selectAssets(assets: TimelineAsset[]): void {
    for (const asset of assets) {
      this.#selected.set(asset.id, asset);
    }
  }

  removeAssetFromMultiselectGroup(assetId: string): void {
    this.#selected.delete(assetId);
  }

  clear(): void {
    this.#selected.clear();
  }
}

export const assetMultiSelectManager = new AssetMultiSelectManager({ resetOnNavigate: true });
