import { isEqual } from 'lodash-es';
import { PersistedLocalStorage } from '$lib/utils/persisted';

export type MemoriesPreferences = {
  showUpcoming: boolean;
  onlyFavorites: boolean;
};

// FL-62: show upcoming memories by default.
const DEFAULT_MEMORIES_PREFERENCES: MemoriesPreferences = {
  showUpcoming: true,
  onlyFavorites: false,
};

class UserPreferencesManager {
  #detailPanel = new PersistedLocalStorage<boolean>('asset-viewer-state', false);
  #assetPath = new PersistedLocalStorage<boolean>('asset-viewer-show-path', false);
  #assetOwners = new PersistedLocalStorage<boolean>('album-show-asset-owners', false);
  #memoriesPrefs = new PersistedLocalStorage<MemoriesPreferences>(
    'memories-settings',
    { ...DEFAULT_MEMORIES_PREFERENCES },
    { upgrade: 'merge' },
  );

  get showDetailPanel(): boolean {
    return this.#detailPanel.current;
  }

  set showDetailPanel(enabled: boolean) {
    this.#detailPanel.current = enabled;
  }

  get showAssetPath(): boolean {
    return this.#assetPath.current;
  }

  set showAssetPath(enabled: boolean) {
    this.#assetPath.current = enabled;
  }

  get showAssetOwners(): boolean {
    return this.#assetOwners.current;
  }

  set showAssetOwners(enabled: boolean) {
    this.#assetOwners.current = enabled;
  }

  get memories(): MemoriesPreferences {
    return this.#memoriesPrefs.current;
  }

  set memories(preferences: MemoriesPreferences) {
    this.#memoriesPrefs.current = preferences;
  }

  hasMemoryPreferences(): boolean {
    return !isEqual(this.memories, DEFAULT_MEMORIES_PREFERENCES);
  }
}

export const userPreferencesManager = new UserPreferencesManager();
