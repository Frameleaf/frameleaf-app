import type { SearchFacetField, SearchHistogramBucketDto } from '@frameleaf/sdk';
import { emptyDiscoveryQuery, type DiscoveryQuery } from '$lib/components/discovery/query';
import { onLibraryAccessChange } from '$lib/frameleaf/library-access';
import {
  emptyFilterPanelOptions,
  loadFilterPanelOptions,
  loadPaletteFacets,
  loadPaletteMonths,
} from '$lib/frameleaf/search-options';
import {
  bucketsByYear,
  buildPaletteCatalog,
  paletteSearchBody,
  type PaletteFacets,
} from '$lib/frameleaf/search-palette';
import { eventManager } from '$lib/managers/event-manager.svelte';

const SEARCH_LISTS_FRESH_MS = 5 * 60_000;

/**
 * Who, what and where can be searched for, for 2.0's search box, its labels and the filters over the
 * results (FL-2484). Read once per freshness window and dropped at once when access changes, so
 * a name from the Locked area never outlives a lock.
 */
class SearchLists {
  options = $state.raw(emptyFilterPanelOptions());
  loaded = $state(false);
  /** How many of each there are in the whole library. */
  facets = $state.raw<PaletteFacets>({});
  months = $state.raw<SearchHistogramBucketDto[]>([]);
  readonly catalog = $derived(buildPaletteCatalog(this.options, this.facets, bucketsByYear(this.months)));
  #request?: AbortController;
  #loadedAt = 0;
  #wanted = false;

  constructor() {
    onLibraryAccessChange((change) => {
      this.#request?.abort();
      this.#request = undefined;
      this.#loadedAt = 0;
      this.options = emptyFilterPanelOptions();
      this.facets = {};
      this.months = [];
      this.loaded = false;
      if (this.#wanted && change !== 'revoked') {
        this.refresh();
      }
    });
    const invalidateFreshness = () => {
      this.#loadedAt = 0;
    };
    eventManager.on({
      AlbumCreate: invalidateFreshness,
      AlbumUpdate: invalidateFreshness,
      AlbumDelete: invalidateFreshness,
      PersonUpdate: invalidateFreshness,
    });
  }

  ensure() {
    if (!this.#request || Date.now() - this.#loadedAt >= SEARCH_LISTS_FRESH_MS) {
      this.refresh();
    }
  }

  refresh() {
    this.#wanted = true;
    this.#loadedAt = Date.now();
    this.#request?.abort();
    const request = new AbortController();
    this.#request = request;
    const { signal } = request;
    const settle = <T>(work: Promise<T>, apply: (value: T) => void) =>
      void work
        .then((value) => !signal.aborted && apply(value))
        .catch(() => {
          // Allow the next opening to retry failed sections once the connection recovers.
          if (!signal.aborted && this.#request === request) {
            this.#loadedAt = 0;
          }
        });
    settle(loadFilterPanelOptions(signal), (options) => {
      this.options = options;
      this.loaded = true;
    });
    const body = paletteSearchBody(emptyDiscoveryQuery());
    settle(loadPaletteFacets(body, signal, 100), (facets) => (this.facets = facets));
    settle(loadPaletteMonths(body, signal), (months) => (this.months = months));
  }
}

export const searchLists = new SearchLists();

/** How many match a search now, for the menus above its results. The date list ignores the date picked. */
export const loadResultFacets = async (
  query: DiscoveryQuery,
  includeArchived: boolean,
  signal: AbortSignal,
  { fields, dates }: { fields: readonly SearchFacetField[]; dates: boolean },
) => {
  const undated = { ...query.filter };
  delete undated.localDateTime;
  delete undated.takenAt;
  const [facets, months] = await Promise.all([
    fields.length > 0 ? loadPaletteFacets(paletteSearchBody(query, includeArchived), signal, 1000, fields) : {},
    dates ? loadPaletteMonths(paletteSearchBody({ ...query, filter: undated }, includeArchived), signal) : [],
  ]);
  return { facets, months };
};
