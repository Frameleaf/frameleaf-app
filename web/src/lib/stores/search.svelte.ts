import { onLibraryAccessChange } from '$lib/frameleaf/library-access';
import type { PaletteSearch } from '$lib/frameleaf/search-palette';

/**
 * In-memory reactive state for the command/search palette.
 * Recent searches are cleared whenever session access narrows or switches accounts
 * so locked terms never leak across access states.
 */
class SearchStore {
  recentSearches = $state.raw<PaletteSearch[]>([]);
  isSearchEnabled = $state(false);

  constructor() {
    onLibraryAccessChange((transition) => {
      if (transition === 'revoked') {
        this.clearCache();
        return;
      }
      if (transition !== 'expanded') {
        this.recentSearches = [];
      }
    });
  }

  clearCache(): void {
    this.recentSearches = [];
    this.isSearchEnabled = false;
  }
}

export const searchStore = new SearchStore();
