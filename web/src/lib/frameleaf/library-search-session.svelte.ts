import {
  askAssistant,
  askSearch,
  recordAssistantSwitchBack,
  searchLibraryItems,
  LibraryAssetItemKind,
  LibraryItemSearchMode,
  type LibraryItemDto,
  type LibraryItemSearchDto,
  AssetVisibility,
  searchAssets,
  searchSmart,
  type AlbumResponseDto,
  type AskSearchResponseDto,
  type AssistantAskResponseDto,
  type AssetResponseDto,
  type MetadataSearchDto,
  type SmartSearchDto,
} from '@frameleaf/sdk';
import { withSearchDefaults } from '$lib/components/discovery/query';
import { withAllText } from '$lib/frameleaf/search-palette';

export type LibrarySearchTerms = MetadataSearchDto & Pick<SmartSearchDto, 'query' | 'queryAssetId'>;
export type LibrarySearchQuery =
  | { kind: 'ask'; query: string }
  /** FL-918: the Library Assistant answers in one page; it has no next page. */
  | { kind: 'assistant'; query: string }
  | { kind: 'metadata' | 'smart'; terms: LibrarySearchTerms }
  | { kind: 'library'; terms: LibraryItemSearchDto };

/**
 * FL-1403: the same search matched by text, for a server where search by meaning is off or does not
 * answer. Null when there is no text form of it: nothing was typed (a similar-photo search), or the
 * text cannot be added to the filter inside the server's limits.
 */
export const textSearchTerms = (terms: LibrarySearchTerms): LibrarySearchTerms | null => {
  const { query, ...rest } = terms;
  const text = query?.trim();
  if (!text || rest.queryAssetId) {
    return null;
  }
  // A link that is only its text (an old `?query=` address) takes the filter shape, so it is matched
  // by all text like any other; the filter then carries the defaults the flat request had.
  if (rest.filter !== undefined || Object.keys(rest).length === 0) {
    const filter = withAllText(rest.filter ?? withSearchDefaults({}), text);
    return filter ? { ...rest, filter } : null;
  }
  // ponytail: an old link with other flat fields is matched by file name only; "All text" needs the
  // filter shape, which flat fields cannot ride beside.
  return rest.originalFileName ? null : { ...rest, originalFileName: text };
};

/** One route-owned result set. Neither queries nor private assets are persisted to device storage. */
export class LibrarySearchSession {
  items = $state.raw<LibraryItemDto[]>([]);
  count = $state<number | null>(null);
  countCapped = $state(false);
  /** FL-1403: these results were matched by text, because search by meaning was off or did not answer. */
  textFallback = $state(false);
  /**
   * FL-1393: how many of the leading `assets` are close matches, from the first page of a search by
   * meaning. Null when the server gave no count (a text search, an older server), so the page shows
   * one undivided grid.
   */
  closeMatches = $state<number | null>(null);
  assets = $state.raw<AssetResponseDto[]>([]);
  albums = $state<AlbumResponseDto[]>([]);
  askResponse = $state<AskSearchResponseDto>();
  assistantResponse = $state<AssistantAskResponseDto>();
  loading = $state(false);
  /** A live refresh of the same library query: what is on screen stays until the new first page replaces it. */
  refreshing = $state(false);
  nextPage = $state<number | null>(null);
  nextCursor = $state<string | null>(null);
  #destroyed = false;
  #query: LibrarySearchQuery | null = null;
  #request?: AbortController;
  #switchBack?: { token: string; isCurrent: () => boolean };
  #libraryPagesLoaded = 0;
  #retainTailOnRefresh = false;
  /** Number of leading `items` confirmed by the current server pagination sequence. */
  #authoritativeLibraryCount = 0;

  reset(query: LibrarySearchQuery | null = null, { keepResults = false, retainTail = false } = {}) {
    this.#request?.abort();
    this.#request = undefined;
    this.#query = query;
    // ponytail: library queries only; the other kinds still clear, add when they get live refreshes.
    this.refreshing = keepResults && query?.kind === 'library';
    this.#retainTailOnRefresh = this.refreshing && retainTail;
    if (!this.refreshing) {
      this.items = [];
      this.count = null;
      this.countCapped = false;
      this.#libraryPagesLoaded = 0;
      this.#authoritativeLibraryCount = 0;
    }
    this.textFallback = false;
    this.closeMatches = null;
    this.assets = [];
    this.albums = [];
    this.askResponse = undefined;
    this.assistantResponse = undefined;
    this.#switchBack = undefined;
    this.nextPage = query ? 1 : null;
    this.nextCursor = null;
    this.loading = false;
  }

  destroy() {
    this.#destroyed = true;
    this.reset();
  }

  /** Drop results that left the search (deleted, or moved out of what it matches), keeping the close-match count true. */
  removeAssets(ids: string[]) {
    const gone = new Set(ids);
    if (this.closeMatches !== null) {
      this.closeMatches -= this.assets.slice(0, this.closeMatches).filter(({ id }) => gone.has(id)).length;
    }
    this.assets = this.assets.filter(({ id }) => !gone.has(id));
  }

  /** Replace an asset in-place by reassigning the raw array so reactive readers update cleanly. */
  replaceAsset(updated: AssetResponseDto) {
    const index = this.assets.findIndex((asset) => asset.id === updated.id);
    if (index !== -1) {
      const next = [...this.assets];
      next[index] = updated;
      this.assets = next;
    }
  }

  async reportSwitchBack() {
    const pending = this.#switchBack;
    this.#switchBack = undefined;
    if (pending?.isCurrent()) {
      await recordAssistantSwitchBack({ assistantSwitchBackDto: { token: pending.token } }).catch(() => {});
    }
  }

  /**
   * FL-1403: a search by meaning, or the same search by text when the server has search by meaning
   * turned off (`smartOff`), refuses it or fails it. Only a first page may change how it is matched,
   * so a list never mixes the two; later pages keep the first page's choice.
   */
  async #byMeaningOrText<T>(
    request: AbortController,
    smartOff: boolean,
    smart: () => Promise<T>,
    text: (() => Promise<T>) | null,
  ): Promise<{ response: T; byText: boolean }> {
    if (!text) {
      return { response: await smart(), byText: false };
    }
    if (smartOff || this.textFallback) {
      return { response: await text(), byText: true };
    }
    const firstPage = !this.nextCursor && (this.nextPage ?? 1) <= 1;
    try {
      return { response: await smart(), byText: false };
    } catch (error) {
      if (this.#request !== request || !firstPage) {
        throw error;
      }
      return { response: await text(), byText: true };
    }
  }

  /** `smartSearch`: the server's feature flag; false sends a search by meaning straight to text. */
  async loadNextPage(options: { language: string; smartSearch?: boolean; isCurrent?: () => boolean }) {
    const query = this.#query;
    if (this.#destroyed || !query || (!this.nextPage && !this.nextCursor) || this.loading) {
      return;
    }

    const request = new AbortController();
    this.#request = request;
    this.loading = true;
    try {
      const smartOff = options.smartSearch === false;
      if (query.kind === 'library') {
        const searchItems = (mode: LibraryItemSearchDto['mode']) => () =>
          searchLibraryItems(
            { libraryItemSearchDto: { ...query.terms, mode, cursor: this.nextCursor ?? undefined } },
            { signal: request.signal },
          );
        const typed =
          query.terms.mode === LibraryItemSearchMode.Smart && !!query.terms.query?.trim() && !query.terms.queryAssetId;
        const { response, byText } = await this.#byMeaningOrText(
          request,
          smartOff,
          searchItems(query.terms.mode),
          typed ? searchItems(LibraryItemSearchMode.Text) : null,
        );
        if (this.#request !== request) {
          return;
        }
        this.textFallback = byText;
        const key = (item: LibraryItemDto) =>
          item.kind === LibraryAssetItemKind.Asset ? item.asset.id : `bookmark:${item.bookmark.id}`;
        if (this.refreshing) {
          const previousItems = this.items;
          const keepTail = this.#retainTailOnRefresh && this.#libraryPagesLoaded > 1 && response.nextCursor !== null;
          this.refreshing = false;
          this.#retainTailOnRefresh = false;
          const seen = new Set<string>();
          const next: LibraryItemDto[] = [];
          for (const item of response.items) {
            const itemKey = key(item);
            if (!seen.has(itemKey)) {
              seen.add(itemKey);
              next.push(item);
            }
          }
          this.#authoritativeLibraryCount = next.length;
          // When scrolled past page 1 during an additions-only live import, keep already-loaded
          // trailing items mounted and reconcile them in server order as continuation pages arrive.
          if (keepTail) {
            for (const item of previousItems) {
              const itemKey = key(item);
              if (!seen.has(itemKey)) {
                seen.add(itemKey);
                next.push(item);
              }
            }
          }
          this.items = next;
          this.#libraryPagesLoaded = keepTail ? this.#libraryPagesLoaded : 1;
        } else if (this.#authoritativeLibraryCount < this.items.length) {
          // Reconcile this continuation page into the authoritative prefix in exact server order,
          // preserving any unconfirmed retained tail only while further pages remain.
          const prefix = this.items.slice(0, this.#authoritativeLibraryCount);
          const retainedTail = this.items.slice(this.#authoritativeLibraryCount);
          const seen = new Set(prefix.map((item) => key(item)));
          const next = [...prefix];
          for (const item of response.items) {
            const itemKey = key(item);
            if (!seen.has(itemKey)) {
              seen.add(itemKey);
              next.push(item);
            }
          }
          this.#authoritativeLibraryCount = next.length;
          if (response.nextCursor !== null) {
            for (const item of retainedTail) {
              const itemKey = key(item);
              if (!seen.has(itemKey)) {
                seen.add(itemKey);
                next.push(item);
              }
            }
          }
          this.items = next;
          this.#libraryPagesLoaded += 1;
        } else {
          const known = new Set(this.items.map((item) => key(item)));
          const added: LibraryItemDto[] = [];
          for (const item of response.items) {
            if (!known.has(key(item))) {
              known.add(key(item));
              added.push(item);
            }
          }
          if (added.length > 0) {
            this.items = [...this.items, ...added];
          }
          this.#authoritativeLibraryCount = this.items.length;
          this.#libraryPagesLoaded += 1;
        }
        this.count = response.count;
        this.countCapped = response.countCapped;
        this.nextPage = null;
        this.nextCursor = response.nextCursor;
        return;
      }
      if (query.kind === 'assistant') {
        const answer = await askAssistant(
          { assistantAskDto: { query: query.query, language: options.language } },
          { signal: request.signal },
        );
        if (this.#request !== request) {
          return;
        }
        this.assets = answer.results.assets.items;
        this.assistantResponse = answer;
        if (answer.switchBackToken && options.isCurrent) {
          this.#switchBack = { token: answer.switchBackToken, isCurrent: options.isCurrent };
        }
        this.nextPage = null;
        this.nextCursor = null;
        return;
      }
      let response;
      let byText = false;
      let askResponse: AskSearchResponseDto | undefined;
      const search = query;
      if (search.kind === 'ask') {
        askResponse = await askSearch(
          { askSearchDto: { query: search.query, page: this.nextPage ?? 1, language: options.language } },
          { signal: request.signal },
        );
        response = askResponse.results;
      } else {
        // The API rejects deprecated page/visibility fields alongside its structured filter shape.
        const searchDto = (source: LibrarySearchTerms) => {
          const structured = source.filter !== undefined || source.orderBy !== undefined || source.cursor !== undefined;
          const terms = { ...source };
          delete terms.cursor;
          delete terms.page;
          return structured
            ? { ...terms, ...(this.nextCursor && { cursor: this.nextCursor }), withExif: true }
            : { visibility: AssetVisibility.Timeline, ...terms, page: this.nextPage ?? 1, withExif: true };
        };
        const metadata = (terms: LibrarySearchTerms) => () =>
          searchAssets({ metadataSearchDto: searchDto(terms) }, { signal: request.signal });
        if (search.kind === 'smart') {
          const textTerms = textSearchTerms(search.terms);
          ({ response, byText } = await this.#byMeaningOrText(
            request,
            smartOff,
            () =>
              searchSmart(
                { smartSearchDto: { ...searchDto(search.terms), language: options.language } },
                { signal: request.signal },
              ),
            textTerms && metadata(textTerms),
          ));
        } else {
          response = await metadata(search.terms)();
        }
      }

      // Abort is advisory: a completed response can still arrive after a scope switch.
      if (this.#request !== request) {
        return;
      }
      if (this.assets.length === 0) {
        this.closeMatches = (!byText && search.kind === 'smart' && response.assets.closeMatches) || null;
      }
      const known = new Set(this.assets.map(({ id }) => id));
      const added: AssetResponseDto[] = [];
      for (const asset of response.assets.items) {
        if (known.has(asset.id)) {
          continue;
        }

        known.add(asset.id);
        added.push(asset);
      }
      if (added.length > 0) {
        this.assets = [...this.assets, ...added];
      }
      this.albums.push(...response.albums.items);
      this.textFallback = byText;
      this.askResponse = askResponse;
      this.nextPage = Number(response.assets.nextPage) || null;
      this.nextCursor = response.assets.nextCursor ?? null;
    } catch (error) {
      if (this.#request === request) {
        throw error;
      }
    } finally {
      if (this.#request === request) {
        this.loading = false;
        this.refreshing = false;
      }
    }
  }
}
