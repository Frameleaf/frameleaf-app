import { describe, expect, it } from 'vitest';
import { AssetMultiSelectManager as MultiSelectManager } from '$lib/managers/asset-multi-select-manager.svelte';
import { authManager as sessionAuth } from '$lib/managers/auth-manager.svelte';
import { timelineAssetFactory as assetBuilder } from '@test-data/factories/asset-factory';
import { preferencesFactory as prefsBuilder } from '@test-data/factories/preferences-factory';
import { userAdminFactory as userBuilder } from '@test-data/factories/user-factory';

describe('AssetMultiSelectManager selection state', () => {
  it('tracks selection state as assets are selected and cleared', () => {
    const manager = new MultiSelectManager();
    const item = assetBuilder.build();
    expect(manager.selectionActive).toBe(false);
    manager.selectAsset(item);
    expect(manager.selectionActive).toBe(true);
    expect(manager.hasSelectedAsset(item.id)).toBe(true);
    manager.clear();
    expect(manager.selectionActive).toBe(false);
    expect(manager.hasSelectedAsset(item.id)).toBe(false);
  });

  it('filters ownedAssets to the active user once authenticated', () => {
    const manager = new MultiSelectManager();
    const [owner, otherUser] = userBuilder.buildList(2);
    manager.selectAsset(assetBuilder.build({ ownerId: owner.id }));
    const stopEffect = $effect.root(() => {
      // Unauthenticated visitors (such as shared-link viewers) see the full selected list.
      expect(manager.ownedAssets).toHaveLength(1);
      sessionAuth.setUser(owner);
      sessionAuth.setPreferences(prefsBuilder.build());
      expect(manager.ownedAssets).toHaveLength(1);
      sessionAuth.setUser(otherUser);
      expect(manager.ownedAssets).toHaveLength(0);
    });
    try {
      expect(manager.selectionActive).toBe(true);
    } finally {
      stopEffect();
      sessionAuth.reset();
    }
  });
});
