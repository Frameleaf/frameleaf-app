import { getMyPreferences, updateMyPreferences, type SavedSearch } from '@frameleaf/sdk';
import type { DiscoveryQuery } from '$lib/components/discovery/query';
import { onLibraryAccessChange } from '$lib/frameleaf/library-access';
import { removeSavedSearch, toSavedSearch, upsertSavedSearch } from '$lib/frameleaf/search-palette';
import { authManager } from '$lib/managers/auth-manager.svelte';

/**
 * FL-49 (S-14): the account's saved searches, shared by the search palette and the rail's saved-search
 * list (`RailSavedSearches.svelte`). They live in the `savedSearches` preference, which the server trims
 * while the session is locked (a search naming a Locked person, pet or tag is withheld), so the list is
 * always read from the server and dropped on every access change instead of being kept across one.
 * FL-1798: the first read uses the preferences sign-in read moments ago (same server answer, same
 * access state) instead of asking for them a second time.
 */
class SavedSearchesStore {
  list = $state.raw<SavedSearch[]>([]);
  loaded = $state(false);
  #revision: string | undefined;
  #loading: Promise<void> | undefined;
  #queue: Promise<void> = Promise.resolve();
  #generation = 0;
  #needsRead = true;

  constructor() {
    onLibraryAccessChange((change) => {
      const wasLoaded = this.loaded;
      this.#generation += 1;
      this.list = [];
      this.loaded = false;
      this.#revision = undefined;
      this.#needsRead = true;
      this.#loading = undefined;
      this.#queue = Promise.resolve();
      if (wasLoaded && change !== 'revoked') {
        void this.load();
      }
    });
  }

  /** Reads the list from the server (once per access state unless `force`). */
  load(force = false): Promise<void> {
    if (this.#loading && !force) {
      return this.#loading;
    }
    const generation = this.#generation;
    const pending = this.#queue.then(async () => {
      if (!(await this.#read(generation, !force)) && generation === this.#generation && this.#loading === pending) {
        this.#loading = undefined;
      }
    });
    this.#loading = pending;
    this.#queue = pending;
    return pending;
  }

  async #read(generation: number, seed = false): Promise<boolean> {
    if (generation !== this.#generation) {
      return false;
    }
    try {
      const preferences = (seed ? authManager.takeFreshPreferences() : undefined) ?? (await getMyPreferences());
      if (generation !== this.#generation) {
        return false;
      }
      this.list = preferences.savedSearches ?? [];
      this.#revision = preferences.revision;
      this.loaded = true;
      this.#needsRead = false;
      return true;
    } catch {
      if (generation === this.#generation) {
        this.#needsRead = true;
      }
      // Saved searches are optional; the palette and the rail work without them.
      return false;
    }
  }

  #write(change: (list: SavedSearch[]) => SavedSearch[]): Promise<boolean> {
    const generation = this.#generation;
    const loading = this.#loading;
    const pending = this.#queue.then(async () => {
      if (generation !== this.#generation || (this.#needsRead && !(await this.#read(generation)))) {
        return false;
      }
      if (generation !== this.#generation) {
        return false;
      }
      try {
        const list = change(this.list);
        const response = await updateMyPreferences({
          userPreferencesUpdateDto: { savedSearches: list, expectedRevision: this.#revision },
        });
        if (generation !== this.#generation) {
          return false;
        }
        this.list = response.savedSearches ?? list;
        this.#revision = response.revision;
        this.loaded = true;
        this.#needsRead = false;
        this.#loading ??= Promise.resolve();
        return true;
      } catch {
        // Re-read conflicts before the next queued edit derives its list and revision.
        if (!(await this.#read(generation)) && generation === this.#generation && this.#loading === loading) {
          this.#loading = undefined;
        }
        return false;
      }
    });
    this.#queue = pending.then(() => {});
    return pending;
  }

  /** Saves (or replaces, by name) a compiled search. */
  save(name: string, query: DiscoveryQuery) {
    const entry = toSavedSearch(name, query);
    return this.#write((list) => upsertSavedSearch(list, entry));
  }

  /** Adds the search to the library's quick filters row, or takes it out. */
  pin(name: string, pinned: boolean) {
    return this.#write((list) => list.map((item) => (item.name === name ? { ...item, pinned } : item)));
  }

  /** Gives one another name, in its place and still pinned. */
  rename(name: string, next: string) {
    return this.#write((list) => list.map((item) => (item.name === name ? { ...item, name: next } : item)));
  }

  /** Puts a deleted one back where it was. */
  restore(entry: SavedSearch, index: number) {
    return this.#write((list) => {
      const others = removeSavedSearch(list, entry.name);
      return [...others.slice(0, index), entry, ...others.slice(index)];
    });
  }

  remove(name: string) {
    return this.#write((list) => removeSavedSearch(list, name));
  }
}

export const savedSearchesStore = new SavedSearchesStore();
