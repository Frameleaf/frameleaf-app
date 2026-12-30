<script lang="ts">
  import { withBase } from '$lib/utils/base-path';
  import { locale } from '$lib/stores/preferences.store';
  import { beforeNavigate, goto } from '$app/navigation';
  import { clickOutside } from '$lib/actions/click-outside';
  import FilterPanel from '$lib/components/frameleaf/FilterPanel.svelte';
  import PersonAvatar from '$lib/components/frameleaf/PersonAvatar.svelte';
  import SearchChip from '$lib/components/frameleaf/SearchChip.svelte';
  import { getSpeechCapabilities } from '@frameleaf/sdk';
  import SearchSaveDialog from '$lib/components/frameleaf/SearchSaveDialog.svelte';
  import SearchPaletteSide from '$lib/components/frameleaf/SearchPaletteSide.svelte';
  import {
    DISCOVERY_QUERY_PARAMETER,
    discoveryUrl,
    emptyDiscoveryQuery,
    isEmptyDiscoverySearch,
    withDiscoveryEnrichment,
    withDiscoveryFacet,
    withoutDiscoveryFilter,
    withoutDiscoveryFilters,
    type DiscoveryFilterSection,
    type DiscoveryQuery,
  } from '$lib/components/discovery/query';
  import {
    buildCommandIndex,
    isCommandQuery,
    navigationCommands,
    searchCommands,
    type CommandItem,
  } from '$lib/frameleaf/command-palette';
  import { onLibraryAccessChange } from '$lib/frameleaf/library-access';
  import { applyFilterQuery } from '$lib/frameleaf/search-shortcuts';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import { isMacPlatform } from '$lib/frameleaf/library-shortcuts';
  import { leave, pop, prefersReducedMotion } from '$lib/frameleaf/motion';
  import { describeFilterChips } from '$lib/frameleaf/search-filter-chips';
  import {
    emptyFilterPanelOptions,
    loadEnrichmentCounts,
    loadFilterPanelOptions,
    loadPaletteCount,
    isMixedPaletteSearch,
    loadPaletteFacets,
    loadPaletteHistogram,
    loadPaletteResults,
    loadPaletteYears,
    type PaletteCount,
  } from '$lib/frameleaf/search-options';
  import {
    availablePaletteModes,
    availableSearchOperators,
    buildPaletteCatalog,
    commitCompletedTokens,
    compilePaletteQuery,
    formatScopeCount,
    fromSavedSearch,
    MAX_PALETTE_TEXT,
    paletteSearchLabel,
    typedTokensFromQuery,
    isPaletteModeAvailable,
    isSmartBody,
    narrowToBar,
    operatorToken,
    PALETTE_ENRICHMENT_FILTERS,
    PALETTE_MODES,
    paletteScopeOf,
    paletteSearchBody,
    paletteSideAnswers,
    parseSearchInput,
    readExcludedWords,
    readPaletteState,
    rememberRecentSearch,
    suggestSearchTokens,
    tokenLabel,
    withoutPaletteScope,
    withoutTokensForFields,
    withPaletteScope,
    type HistogramUnit,
    type PaletteCapabilities,
    type PaletteFacets,
    type PaletteMode,
    type PaletteSearch,
    type PaletteSuggestion,
  } from '$lib/frameleaf/search-palette';
  import '$lib/frameleaf/tokens.css';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { Route } from '$lib/route';
  import { savedSearchesStore } from '$lib/stores/saved-searches.svelte';
  import { searchStore } from '$lib/stores/search.svelte';
  import { getAssetMediaUrl, handlePromiseError } from '$lib/utils';
  import {
    AssetMediaSize,
    LibraryViewScope,
    AssetTypeEnum,
    ImageEnrichmentFilter,
    type AssetResponseDto,
    type SearchHistogramBucketDto,
  } from '@frameleaf/sdk';
  import { Icon, Theme as AppTheme, themeManager } from '@frameleaf/ui';
  import {
    mdiAccountOutline,
    mdiAlertCircleOutline,
    mdiArrowRight,
    mdiBookmarkOutline,
    mdiCalendarRange,
    mdiCameraOutline,
    mdiChevronDown,
    mdiClose,
    mdiContentSaveOutline,
    mdiFolderOutline,
    mdiHeartOutline,
    mdiHelpCircleOutline,
    mdiHistory,
    mdiImageAlbum,
    mdiImageMultipleOutline,
    mdiImageSearchOutline,
    mdiMagnify,
    mdiMapMarker,
    mdiMapMarkerRadiusOutline,
    mdiPawOutline,
    mdiPlayCircleOutline,
    mdiPoundBox,
    mdiTagMultipleOutline,
    mdiTagOutline,
    mdiTextBoxOutline,
    mdiTextRecognition,
    mdiTuneVariant,
  } from '@mdi/js';
  import { onDestroy, onMount, tick, untrack } from 'svelte';
  import type { Attachment } from 'svelte/attachments';
  import { t } from '$lib/frameleaf/american';

  /**
   * The Spotlight-style search palette (FL-49), ported from `design/frameleaf/template/src/SearchPalette.jsx`,
   * `search-palette.mjs` and `search-palette.css` (September 24, 2026 Apple-style refinements).
   *
   * One glass panel: typed operators that become removable chips, typeahead suggestions with counts,
   * live results with a preview, a date histogram that narrows on click, facet refinement, scope counts
   * for the current collection and the entire library, the enrichment quick filters, "Go to" results
   * from the shared command index (a leading ">" hands off to the command palette), recent and saved
   * searches, and an Advanced view that embeds the filter panel. Every count, facet, bar and result is
   * a real, access-scoped server answer for the same structured body the results page sends; nothing is
   * computed from sample data, and answers are dropped whenever the session's access changes, so a count
   * never outlives a lock.
   *
   * Production differences, each for a real contract rather than taste:
   * - The prototype's "Understood" chips come from its sample phrase resolver. Production smart search
   *   interprets text on the server, so that row shows the non-typed filters the search carries instead.
   * - The prototype's note "Sample library…" is replaced by a note in smart mode. The facet and histogram
   *   endpoints take no smart text, so in smart mode the facets refine without numbers and the histogram
   *   is left out (FL-2329).
   * - "Save search" offers the prototype's Smart album, Album snapshot and saved search
   *   (`SearchSaveDialog.svelte`); the saved search is the compiled query in the `savedSearches`
   *   preference, with ids rather than typed names, so the server can withhold it while locked.
   */

  let {
    query: initialQuery,
    commandIndex = [],
    section,
    unsupported = [],
    onClose: closed,
    onCommand,
    onOpenPalette,
  }: {
    query: DiscoveryQuery;
    commandIndex?: CommandItem[];
    /** The filter-panel section a Filter control deep-linked into: opens the Advanced view there. */
    section?: DiscoveryFilterSection;
    /**
     * FL-48: fields of the page's current (legacy) search that the query cannot carry. The palette says
     * so, and submitting without an edit keeps that search rather than a narrower one.
     */
    unsupported?: string[];
    onClose: () => void;
    onCommand?: (command: CommandItem) => void;
    onOpenPalette?: (text: string) => void;
  } = $props();

  /**
   * Closing plays the Pop exit (a short fade of the panel and its backdrop) before the palette is
   * taken away, so it leaves the way it arrived. Instant where nothing can animate.
   */
  let leaving = false;
  const onClose = () => {
    if (leaving) {
      return;
    }
    leaving = true;
    leave(dialog, 'pop', closed, { backdrop: true });
  };

  // FL-2330: Back (a phone's system Back above all) closes the palette and stays on the page under it
  beforeNavigate((navigation) => {
    if (navigation.type === 'popstate' && !leaving) {
      navigation.cancel();
      onClose();
    }
  });

  const TOP_HITS = 12;
  const PENDING_TILES = Array.from({ length: TOP_HITS }, (_, index) => index);
  /** How long "Deleted … · Undo" stays after a saved search is deleted. */
  const UNDO_MS = 6000;
  /** The platform's modifier for "all results" (both ⌘⏎ and Ctrl+⏎ work). */
  const MOD_ENTER = isMacPlatform() ? '⌘⏎' : 'Ctrl ⏎';
  const INPUT_DEFER_MS = 120;
  const REMOTE_DEBOUNCE_MS = 200;
  const ADVANCED_KEY = 'frameleaf.search.advanced';
  const QUICK_ENRICHMENT = PALETTE_ENRICHMENT_FILTERS.map((item) => item.value);
  const ALL_ENRICHMENT = Object.values(ImageEnrichmentFilter);

  const MODE_ICONS = {
    smart: mdiImageSearchOutline,
    all: mdiMagnify,
    file: mdiImageMultipleOutline,
    description: mdiTextBoxOutline,
    ocr: mdiTextRecognition,
    path: mdiFolderOutline,
  };
  const SUGGESTION_ICONS = {
    person: mdiAccountOutline,
    place: mdiMapMarker,
    tag: mdiTagOutline,
    category: mdiTagMultipleOutline,
    camera: mdiCameraOutline,
    year: mdiCalendarRange,
    type: mdiImageMultipleOutline,
    is: mdiHeartOutline,
    albums: mdiImageMultipleOutline,
    operator: mdiPoundBox,
  };

  const smartEnabled = $derived(featureFlagsManager.value.smartSearch);
  /**
   * What the server can answer. A mode, an example or an operator is offered only when a search with
   * it can find something: smart search needs its model, and the text in photos is only read while
   * text recognition is on.
   */
  let speechAvailable = $state(false);
  onMount(() => {
    const valid = authManager.captureSession();
    void Promise.resolve(getSpeechCapabilities())
      .then((value) => {
        if (valid()) {
          speechAvailable = value?.version === 1;
        }
      })
      .catch(() => {});
  });
  const capabilities = $derived<PaletteCapabilities>({
    speech: speechAvailable,
    smartSearch: smartEnabled,
    ocr: featureFlagsManager.value.ocr,
  });
  const modes = $derived(availablePaletteModes(capabilities));
  const operators = $derived(availableSearchOperators(capabilities));
  const appTheme = $derived(themeManager.value === AppTheme.Dark ? 'dark' : 'light');
  // FL-139: follows the system setting while the palette is open, not only when it first renders
  const reducedMotion = $derived(prefersReducedMotion());
  const listId = $props.id();

  /* ---------------------------------------------------------------------- */
  /* State                                                                   */
  /* ---------------------------------------------------------------------- */

  const opened = untrack(() => readPaletteState(initialQuery));
  /** The collection the page stands for; "Entire library" searches without it. */
  const scope = paletteScopeOf(opened.base);

  let dialog = $state<HTMLDialogElement>();
  let input = $state<HTMLInputElement>();
  let resultsList = $state<HTMLElement>();
  /** Everything the search carries besides the typed text: the scope and graphical picks. */
  let base = $state.raw<DiscoveryQuery>(opened.base);
  let tokens = $state<string[]>([]);
  let text = $state(opened.input);
  // A fresh search starts in smart search, as the prototype's `searchBy` defaults to "semantic". A page
  // search the palette cannot fully carry (FL-48) keeps its own mode, so reopening it changes nothing.
  // FL-1870 (FL-1403): with smart search off a fresh search matches all text (file name, description,
  // text in the picture, folder), as a search by meaning does when it falls back; never file name alone.
  let mode = $state<PaletteMode>(
    untrack(
      () => !opened.input && unsupported.length === 0 && opened.base.filter.libraryScope !== LibraryViewScope.Design,
    )
      ? untrack(() => featureFlagsManager.value.smartSearch)
        ? 'smart'
        : 'all'
      : opened.mode,
  );
  /** Whether the base's typeable conditions have been read back as typed chips (needs the vocabulary). */
  let decompiled = false;
  /**
   * Tokens naming a person, a tag or a category of people, held back across an access change until they
   * are checked again.
   */
  const NAMED_TOKEN = /^-?(?:person|tag|category):/i;
  let recheck: string[] = [];
  /** How many held-back chips no longer resolve and were removed, for the notice. */
  let droppedChips = $state(0);
  let scopeChoice = $state<'current' | 'library'>('current');
  let active = $state(-1);
  let modeMenu = $state(false);
  let help = $state(false);
  let saving = $state(false);
  /** The last settled match count, which is all the live region announces. */
  let settledLabel = $state('');
  // Graphical filters for people who would rather pick than type; remembered per device
  let advanced = $state(readAdvanced() || !!section);

  let options = $state.raw(emptyFilterPanelOptions());
  let optionsLoaded = $state(false);
  let catalogFacets = $state.raw<PaletteFacets>({});
  let catalogYears = $state.raw<SearchHistogramBucketDto[]>([]);
  let facets = $state.raw<PaletteFacets>({});
  let histogram = $state.raw<{ unit: HistogramUnit; buckets: SearchHistogramBucketDto[] }>({
    unit: 'month',
    buckets: [],
  });
  let results = $state.raw<AssetResponseDto[]>([]);
  let counts = $state<{ current: PaletteCount | null; library: PaletteCount | null }>({ current: null, library: null });
  let enrichmentCounts = $state.raw<Partial<Record<ImageEnrichmentFilter, number>>>({});
  let loading = $state(false);
  /**
   * The last search could not be answered (offline, server down). The palette says so and offers a
   * retry; it never reports "no matches" for a question it could not ask.
   */
  let failed = $state(false);
  /** Bumped by Retry: asks the same search again. */
  let attempt = $state(0);
  /** Bumped on every access change: everything loaded before it is dropped and loaded again. */
  let generation = $state(0);

  function readAdvanced() {
    try {
      return localStorage.getItem(ADVANCED_KEY) === '1';
    } catch {
      return false;
    }
  }

  const toggleAdvanced = () => {
    advanced = !advanced;
    try {
      localStorage.setItem(ADVANCED_KEY, advanced ? '1' : '0');
    } catch {
      // A per-device convenience only
    }
  };

  /* ---------------------------------------------------------------------- */
  /* Derived search                                                          */
  /* ---------------------------------------------------------------------- */

  const catalog = $derived(buildPaletteCatalog(options, catalogFacets, catalogYears));

  /**
   * One chip per typed token, each parsed on its own and keyed by its position and text, so removing
   * one never removes a neighbour. A token that does not resolve is left out of the search (a person or
   * tag chip is held back across an access change and dropped if it no longer resolves).
   */
  const chips = $derived(tokens.map((raw, index) => ({ raw, index, token: parseSearchInput(raw, catalog).tokens[0] })));
  /** Only the first MAX_PALETTE_TEXT characters of free text are searched, and the palette says so. */
  const textCut = $derived(text.length > MAX_PALETTE_TEXT);
  const liveInput = $derived(
    [...chips.filter((chip) => chip.token).map((chip) => chip.raw), text.slice(0, MAX_PALETTE_TEXT)].join(' ').trim(),
  );
  // Large libraries: typing stays responsive while the result work trails behind (useDeferredValue)
  let deferredInput = $state(untrack(() => liveInput));
  $effect(() => {
    const value = liveInput;
    const timer = setTimeout(() => (deferredInput = value), INPUT_DEFER_MS);
    return () => clearTimeout(timer);
  });

  const parsed = $derived.by(() => {
    if (mode !== 'speech') {
      return parseSearchInput(deferredInput, catalog);
    }
    // Keep the chips' tokens so their filters aren't shown again as a separate, unlinked Filters chip.
    const fromChips = parseSearchInput(tokens.join(' '), catalog);
    return { text: text.slice(0, MAX_PALETTE_TEXT), filter: fromChips.filter, tokens: fromChips.tokens };
  });

  const compileFor = (target: DiscoveryQuery) =>
    compilePaletteQuery(target, parsed, mode) ??
    // "All text" cannot be ANDed with a filter's own `or` inside the server's branch limit; the file
    // name is searched instead of widening or dropping the filter
    compilePaletteQuery(target, parsed, 'originalFileName')!;

  const currentQuery = $derived(compileFor(base));
  const libraryQuery = $derived(compileFor(withoutPaletteScope(base, scope)));
  const next = $derived(scopeChoice === 'library' ? libraryQuery : currentQuery);

  // ACCOUNT-P3: Search › "Include archived items"; every count, facet, histogram and hit follows it.
  const includeArchived = $derived(authManager.authenticated && !!authManager.preferences.search?.includeArchived);
  const body = $derived(paletteSearchBody(next, includeArchived));
  const smart = $derived(smartEnabled && isSmartBody(body));
  const mixedSearch = $derived(isMixedPaletteSearch(body));
  const typing = $derived(text.trim().length > 0 || tokens.length > 0);
  const pending = $derived(mode !== 'speech' && (deferredInput !== liveInput || loading));

  const selectedCount = $derived(
    mode === 'speech' ? null : scopeChoice === 'library' ? counts.library : counts.current,
  );
  // FL-2329: no refinements for a search with no matches, and no library-wide numbers beside smart matches
  const side = $derived(
    paletteSideAnswers({ facets, histogram, enrichmentCounts }, { smart, total: selectedCount?.total }),
  );
  const otherCount = $derived(mode === 'speech' ? null : scopeChoice === 'library' ? counts.current : counts.library);

  const suggestions = $derived<PaletteSuggestion[]>(
    mode !== 'speech' && text.trim() ? suggestSearchTokens(text, catalog, 6, operators) : [],
  );
  // "Go to" reuses the shared command index; a filter being typed ("person:…") is not a destination
  // FL-2114: the person's own albums and pets come first, then pages and settings
  const ownDestinations = $derived(
    buildCommandIndex({
      collections: options.albums.map((album) => ({
        id: album.value,
        title: album.label,
        subtitle: $t('album'),
        icon: mdiImageAlbum,
        href: Route.viewAlbum({ id: album.value }),
      })),
      people: options.pets.map((pet) => ({
        id: pet.id,
        title: pet.name,
        subtitle: $t('frameleaf_pets_title'),
        icon: mdiPawOutline,
        href: Route.viewPet({ id: pet.id }),
      })),
      // found by name alone: "album" is not every album
    }).map((item) => ({ ...item, haystack: '' })),
  );
  const destinations = $derived(
    text.trim().length >= 2 && !isCommandQuery(text) && !/\S:/.test(text)
      ? [
          ...searchCommands(ownDestinations, text, 4, false),
          ...searchCommands(navigationCommands(commandIndex), text, 4, false),
        ]
      : [],
  );

  const example = (text: string, textMode: PaletteMode): PaletteSearch => ({
    query: {
      ...emptyDiscoveryQuery(),
      text,
      mode: textMode === 'smart' ? 'smart' : 'text',
      ...(textMode !== 'speech' &&
        textMode !== 'smart' &&
        textMode !== 'all' &&
        textMode !== 'originalFileName' && { textField: textMode }),
    },
  });
  const EXAMPLES = $derived(
    (
      [
        [$t('frameleaf_search_example_smart'), 'smart'],
        [$t('frameleaf_search_example_video'), 'smart'],
        [$t('frameleaf_search_example_ocr'), 'ocr'],
      ] as const
    )
      // An example that could find nothing on this server is not offered.
      .filter(([, exampleMode]) => isPaletteModeAvailable(exampleMode, capabilities))
      .map(([exampleText, exampleMode]) => example(exampleText, exampleMode)),
  );
  const recent = $derived(searchStore.recentSearches.slice(0, 5));
  const idleSearches = $derived((recent.length > 0 ? recent : EXAMPLES).slice(0, 5));
  /** Rows are labelled from the query's ids, so a name is shown only while the viewer can resolve it. */
  const searchRow = (query: DiscoveryQuery) => ({
    label: paletteSearchLabel(query, catalog),
    mode: readPaletteState(query).mode,
  });
  const saved = $derived(
    savedSearchesStore.list.flatMap((item) => {
      const query = fromSavedSearch(item);
      return query ? [{ name: item.name, query }] : [];
    }),
  );

  type Entry =
    | { kind: 'suggestion'; item: PaletteSuggestion }
    | { kind: 'asset'; item: AssetResponseDto }
    | { kind: 'destination'; item: CommandItem }
    | { kind: 'recent'; item: PaletteSearch }
    | { kind: 'saved'; item: { name: string; query: DiscoveryQuery } };

  // One flat list drives arrow-key navigation across every section
  const items = $derived<Entry[]>([
    ...suggestions.map((item) => ({ kind: 'suggestion' as const, item })),
    ...(typing ? results.slice(0, TOP_HITS).map((item) => ({ kind: 'asset' as const, item })) : []),
    ...destinations.map((item) => ({ kind: 'destination' as const, item })),
    ...(typing ? [] : idleSearches.map((item) => ({ kind: 'recent' as const, item }))),
    ...(typing ? [] : saved.map((item) => ({ kind: 'saved' as const, item }))),
  ]);
  // The Advanced view hides the results, so arrows and Enter never move through them
  const navItems = $derived(advanced || mode === 'speech' ? [] : items);
  const indexOf = (entry: Entry) => items.indexOf(entry);
  const activeEntry = $derived(active >= 0 ? navItems[active] : undefined);
  const previewAsset = $derived(
    activeEntry?.kind === 'asset' ? activeEntry.item : typing ? (results[0] ?? undefined) : undefined,
  );

  $effect(() => {
    // Any change to what is searched starts the list over, as `setActive(-1)` in the prototype
    void deferredInput;
    void scopeChoice;
    void mode;
    void advanced;
    active = -1;
  });

  $effect(() => {
    void active;
    resultsList?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  });

  const modeEntry = $derived(PALETTE_MODES.find((entry) => entry.value === mode) ?? PALETTE_MODES[0]);
  const placeholder = $derived(
    tokens.length > 0
      ? $t('frameleaf_search_placeholder_more')
      : mode === 'smart'
        ? $t('frameleaf_search_placeholder_smart')
        : mode === 'ocr'
          ? $t('frameleaf_search_placeholder_ocr')
          : mode === 'all'
            ? $t('frameleaf_search_title')
            : $t('frameleaf_search_placeholder_mode', { values: { mode: $t(modeEntry.labelKey).toLowerCase() } }),
  );

  /** Scope labels: the collection's own name where the vocabulary has it. */
  const scopeLabel = $derived.by(() => {
    if (!scope) {
      return $t('library');
    }
    if (scope.kind === 'pet') {
      return options.pets.find((pet) => pet.id === scope.id)?.name || $t('frameleaf_pets_title');
    }
    const album = options.albums.find((item) => item.value === scope.id)?.label;
    return album || $t(scope.kind === 'space' ? 'frameleaf_search_kind_space' : 'album');
  });

  /** The non-typed filters the search carries, shown so nothing narrows the search out of sight. */
  const baseChips = $derived.by(() => {
    const scoped = withoutPaletteScope(next, scope);
    // FL-2282: a typed "-word" is in the field already, not a filter beside it
    const scopeless = { ...scoped, filter: readExcludedWords(scoped.filter).filter };
    const typed = new Set(parsed.tokens.flatMap((token) => token.fields as string[]));
    return describeFilterChips($t, scopeless, {
      nameFor: (field, id) => {
        if (field === 'personIds') {
          return options.people.find((person) => person.id === id)?.name || undefined;
        }
        if (field === 'petIds') {
          const pet = options.pets.find((item) => item.id === id);
          return pet ? pet.name || $t('frameleaf_pets_unnamed') : undefined;
        }
        if (field === 'personCategoryIds') {
          return options.personCategories?.find((category) => category.id === id)?.name;
        }
        const list = field === 'tagIds' ? options.tags : field === 'albumIds' ? options.albums : [];
        return list.find((item) => item.value === id)?.label;
      },
    }).filter((chip) => !typed.has(chip.field) && chip.field !== 'or');
  });

  /* ---------------------------------------------------------------------- */
  /* Loading                                                                 */
  /* ---------------------------------------------------------------------- */

  const isAbort = (error: unknown, signal: AbortSignal) =>
    signal.aborted || (error instanceof DOMException && error.name === 'AbortError');

  const libraryScope = $derived(base.filter.libraryScope);
  let optionsController: AbortController | undefined;
  let catalogController: AbortController | undefined;
  let remoteController: AbortController | undefined;
  let remoteTimer: ReturnType<typeof setTimeout> | undefined;

  $effect(() => {
    void generation;
    const scope = libraryScope;
    untrack(() => {
      options = emptyFilterPanelOptions();
      optionsLoaded = false;
      optionsController?.abort();
      const controller = new AbortController();
      optionsController = controller;
      void loadFilterPanelOptions(controller.signal, scope)
        .then((result) => {
          if (controller.signal.aborted) {
            return;
          }

          options = result;
          optionsLoaded = true;
          restoreRechecked();
          // A reopened search's conditions read back as typed chips once the vocabulary they name arrives,
          // and operators typed before it arrived become chips now
          readBackChips();
          if (text) {
            onInput(text);
          }
        })
        .catch(() => {
          // Aborted: the palette closed or access changed
        });
      void savedSearchesStore.load(true);
    });
  });

  // Typeahead counts: the collection (or library) as a whole, not narrowed by what is typed
  const catalogBody = $derived(
    paletteSearchBody(
      scopeChoice === 'library'
        ? { ...emptyDiscoveryQuery(), filter: { libraryScope: base.filter.libraryScope } }
        : withPaletteScope({ ...emptyDiscoveryQuery(), filter: { libraryScope: base.filter.libraryScope } }, scope),
      includeArchived,
    ),
  );
  const catalogKey = $derived(JSON.stringify([catalogBody, generation]));
  $effect(() => {
    void catalogKey;
    untrack(() => {
      catalogController?.abort();
      const controller = new AbortController();
      catalogController = controller;
      const { signal } = controller;
      if (isMixedPaletteSearch(catalogBody)) {
        catalogFacets = {};
        catalogYears = [];
        return;
      }
      void loadPaletteFacets(catalogBody, signal, 100)
        .then((result) => !signal.aborted && (catalogFacets = result))
        .catch(() => !signal.aborted && (catalogFacets = {}));
      void loadPaletteYears(catalogBody, signal)
        .then((result) => !signal.aborted && (catalogYears = result))
        .catch(() => !signal.aborted && (catalogYears = []));
    });
  });

  const remoteKey = $derived(
    JSON.stringify([
      paletteSearchBody(currentQuery, includeArchived),
      paletteSearchBody(libraryQuery, includeArchived),
      scopeChoice,
      mode,
      smartEnabled,
      typing,
      advanced,
      generation,
      attempt,
    ]),
  );

  $effect(() => {
    void remoteKey;
    untrack(() => {
      remoteController?.abort();
      clearTimeout(remoteTimer);
      const controller = new AbortController();
      remoteController = controller;
      if (mode === 'speech') {
        runRemote(controller.signal);
        return;
      }
      loading = true;
      remoteTimer = setTimeout(() => runRemote(controller.signal), REMOTE_DEBOUNCE_MS);
    });
  });

  const runRemote = (signal: AbortSignal) => {
    if (mode === 'speech') {
      loading = false;
      counts = { current: null, library: null };
      results = [];
      failed = false;
      facets = {};
      histogram = { unit: 'month', buckets: [] };
      enrichmentCounts = {};
      settledLabel = $t('frameleaf_speech_palette_hint');
      return;
    }
    const currentBody = paletteSearchBody(currentQuery, includeArchived);
    const libraryBody = paletteSearchBody(libraryQuery, includeArchived);
    const searchBody = scopeChoice === 'library' ? libraryBody : currentBody;
    const smartFor = (target: typeof searchBody) => smartEnabled && isSmartBody(target);
    // The count and the results are the answer; if either cannot be had, the search failed. The
    // facets, histogram and quick-filter counts are refinements and simply stay empty.
    let failedNow = false;
    const settle = <T,>(work: Promise<T>, apply: (value: T | null) => void, answer = false) =>
      work
        .then((value) => !signal.aborted && apply(value))
        .catch((error: unknown) => {
          if (isAbort(error, signal)) {
            return;
          }
          failedNow ||= answer;
          apply(null);
        });

    const tasks = [
      settle(
        loadPaletteCount(currentBody, smartFor(currentBody), signal),
        (value) => {
          counts.current = value;
          if (!scope) {
            counts.library = value;
          }
        },
        scopeChoice === 'current' || !scope,
      ),
      scope
        ? settle(
            loadPaletteCount(libraryBody, smartFor(libraryBody), signal),
            (value) => (counts.library = value),
            scopeChoice === 'library',
          )
        : Promise.resolve(),
      settle(
        isMixedPaletteSearch(searchBody) ? Promise.resolve({}) : loadPaletteFacets(searchBody, signal),
        (value) => (facets = value ?? {}),
      ),
      settle(
        isMixedPaletteSearch(searchBody)
          ? Promise.resolve({ unit: 'month' as const, buckets: [] })
          : loadPaletteHistogram(searchBody, signal),
        (value) => (histogram = value ?? { unit: 'month', buckets: [] }),
      ),
      settle(
        isMixedPaletteSearch(searchBody)
          ? Promise.resolve({})
          : loadEnrichmentCounts(searchBody, advanced ? ALL_ENRICHMENT : QUICK_ENRICHMENT, signal),
        (value) => (enrichmentCounts = value ?? {}),
      ),
      typing && !isMixedPaletteSearch(searchBody)
        ? settle(
            loadPaletteResults(searchBody, smartFor(searchBody), TOP_HITS, signal),
            // A failed search keeps the last good hits on screen (dimmed) rather than emptying the list
            (value) => value && (results = value),
            true,
          )
        : Promise.resolve((results = [])),
    ];
    void Promise.all(tasks).finally(() => {
      if (signal.aborted) {
        return;
      }
      failed = failedNow;
      loading = false;
    });
  };

  /** Access changed (locked, unlocked, another account): drop every answer and ask again. */
  const stopAccess = onLibraryAccessChange(() => {
    // Person, tag and category chips carry a name. They leave the field at once, so a Locked name is never on
    // screen, and come back only if the vocabulary for the new access state still has them
    const named = tokens.filter((raw) => NAMED_TOKEN.test(raw));
    recheck = [...recheck, ...named];
    tokens = tokens.filter((raw) => !NAMED_TOKEN.test(raw));
    optionsController?.abort();
    catalogController?.abort();
    remoteController?.abort();
    options = emptyFilterPanelOptions();
    optionsLoaded = false;
    decompiled = false;
    catalogFacets = {};
    catalogYears = [];
    facets = {};
    histogram = { unit: 'month', buckets: [] };
    results = [];
    counts = { current: null, library: null };
    enrichmentCounts = {};
    settledLabel = '';
    failed = false;
    generation += 1;
  });

  onDestroy(() => {
    stopAccess();
    optionsController?.abort();
    catalogController?.abort();
    remoteController?.abort();
    clearTimeout(remoteTimer);
    clearTimeout(undoTimer);
  });

  $effect(() => {
    if (!dialog || dialog.open) {
      return;
    }
    const previous = document.activeElement;
    dialog.showModal();
    input?.focus();
    // Shortcut handlers elsewhere stand down while the search surface has focus
    searchStore.isSearchEnabled = true;
    return () => {
      searchStore.isSearchEnabled = false;
      if (previous instanceof HTMLElement && previous.isConnected) {
        previous.focus({ preventScroll: true });
      }
    };
  });

  /* ---------------------------------------------------------------------- */
  /* Editing                                                                 */
  /* ---------------------------------------------------------------------- */

  /** Completed operators become chips as they are typed; ">" hands off to the command palette. */
  const onInput = (value: string, field?: HTMLInputElement) => {
    if (mode === 'speech') {
      text = value;
      return;
    }
    if (isCommandQuery(value) && onOpenPalette) {
      onOpenPalette(value);
      return;
    }
    const committed = commitCompletedTokens(value, catalog);
    const added = [...new Set(committed.tokens)].filter((raw) => !tokens.includes(raw));
    if (added.length > 0) {
      tokens = [...tokens, ...added];
    }
    text = committed.rest;
    // The field is one-way bound: when a chip takes the typed token, the text left behind may equal
    // the previous state, which would leave the token visible in the field
    if (field && field.value !== text) {
      field.value = text;
    }
  };

  /** After an access change, bring back the held-back chips the new vocabulary still resolves. */
  const restoreRechecked = () => {
    if (recheck.length === 0) {
      return;
    }
    const kept = recheck.filter((raw) => parseSearchInput(raw, catalog).tokens.length > 0);
    droppedChips += recheck.length - kept.length;
    recheck = [];
    tokens = [...tokens, ...kept.filter((raw) => !tokens.includes(raw))];
  };

  /**
   * Moves every condition of the base an operator can say exactly into typed chips (FL-48: a search
   * reopened from the URL, from Back, from a recent or a saved search comes back as typed chips).
   */
  const readBackChips = () => {
    if (mode === 'speech' || decompiled || !optionsLoaded) {
      return;
    }
    const scoped = scope ? withoutPaletteScope(base, scope) : base;
    const { tokens: typed, base: rest } = typedTokensFromQuery(scoped, catalog);
    decompiled = true;
    if (typed.length === 0) {
      return;
    }
    tokens = [...tokens, ...typed.filter((raw) => !tokens.includes(raw))];
    base = scope ? withPaletteScope(rest, scope) : rest;
  };

  // Speech mode parses the same chips (`tokens.join(' ')`), so repeated person/tag/date tokens combine.
  const addToken = (raw: string) => {
    if (!tokens.includes(raw)) {
      tokens = [...tokens, raw];
    }
    input?.focus();
  };

  /** A pressed refine facet is a toggle: a second click takes its chip away again. */
  const dropToken = (raw: string) => {
    tokens = tokens.filter((item) => item !== raw);
    input?.focus();
  };

  const removeToken = (index: number, raw: string) => {
    tokens = tokens.filter((item, position) => !(position === index && item === raw));
    input?.focus();
  };

  const clearAll = () => {
    text = '';
    tokens = [];
    droppedChips = 0;
    base = withPaletteScope(withoutDiscoveryFilters(base), scope);
    input?.focus();
  };

  /**
   * A graphical pick in the Advanced view: the fields it changed replace any typed chip for them, so
   * the two never disagree (`setAdvancedCondition` in the prototype), and the scope stays unless the
   * library scope is chosen.
   */
  const onAdvancedChange = (changed: DiscoveryQuery) => {
    const before = next.filter as Record<string, unknown>;
    const after = changed.filter as Record<string, unknown>;
    const fields = new Set(
      [...Object.keys(before), ...Object.keys(after)].filter(
        (field) => field !== 'or' && JSON.stringify(before[field]) !== JSON.stringify(after[field]),
      ),
    );
    tokens = withoutTokensForFields(tokens, fields, catalog);
    let result = structuredClone(base);
    for (const field of fields) {
      result =
        after[field] === undefined
          ? withoutDiscoveryFilter(result, field)
          : { ...result, filter: { ...result.filter, [field]: after[field] } };
    }
    if (changed.imageEnrichment !== next.imageEnrichment) {
      result = withDiscoveryEnrichment(result, changed.imageEnrichment);
    }
    base = scopeChoice === 'current' ? withPaletteScope(result, scope) : result;
  };

  const toggleEnrichment = (value: ImageEnrichmentFilter) => {
    base = withDiscoveryEnrichment(base, base.imageEnrichment === value ? undefined : value);
  };

  const removeBaseChip = (field: string) => {
    base = withPaletteScope(withoutDiscoveryFilter(base, field), scopeChoice === 'current' ? scope : undefined);
  };

  const pickPerson = (id: string, name: string | undefined) => {
    // A person already in the search is taken out again, however their chip was typed
    const typed = chips.find((chip) => chip.token?.key === 'person' && chip.token.id === id && !chip.token.exclude);
    if (typed) {
      removeToken(typed.index, typed.raw);
    } else if (base.filter.personIds?.any?.includes(id)) {
      const any = base.filter.personIds.any.filter((item) => item !== id);
      const rest = { ...base.filter.personIds, any: any.length > 0 ? any : undefined };
      base =
        rest.any || rest.all?.length || rest.none?.length
          ? { ...base, filter: { ...base.filter, personIds: rest } }
          : withoutDiscoveryFilter(base, 'personIds');
    } else if (name) {
      addToken(operatorToken('person', name));
    } else {
      // Unnamed people have no name to type, so they are picked as a filter instead
      base = withDiscoveryFacet(base, 'personIds', id);
    }
  };

  /* ---------------------------------------------------------------------- */
  /* Running                                                                 */
  /* ---------------------------------------------------------------------- */

  /** Recent searches keep the compiled query (ids, not names); their rows are labelled from it. */
  const remember = () => {
    if (mode === 'speech') {
      return;
    }
    searchStore.recentSearches = rememberRecentSearch(searchStore.recentSearches, { query: submitted() });
  };

  /** The query submitted now, compiled from the live input rather than the deferred one. */
  const submitted = () => {
    const live =
      mode === 'speech'
        ? { text: text.slice(0, MAX_PALETTE_TEXT), filter: parseSearchInput(tokens.join(' '), catalog).filter }
        : parseSearchInput(liveInput, catalog);
    const target = scopeChoice === 'library' ? withoutPaletteScope(base, scope) : base;
    return compilePaletteQuery(target, live, mode) ?? compilePaletteQuery(target, live, 'originalFileName')!;
  };

  /**
   * FL-2114: nothing is asked for, so there are no results to show. A palette opened on a search or for a
   * page's filters still applies, which is how the last filter is taken off.
   */
  const openedBlank = untrack(
    () => !section && unsupported.length === 0 && isEmptyDiscoverySearch(withoutPaletteScope(initialQuery, scope)),
  );
  const isBlank = (query: DiscoveryQuery) =>
    openedBlank && isEmptyDiscoverySearch(query) && query.filter.libraryScope !== LibraryViewScope.Design;
  const blank = $derived(isBlank(next));

  const run = () => {
    const query = submitted();
    // FL-48: until something is edited, "Show results" keeps the page's own (wider) search. Searches are
    // compared as the server receives them, so reading conditions back as chips is not an edit.
    if (
      unsupported.length > 0 &&
      JSON.stringify(paletteSearchBody(query, includeArchived)) ===
        JSON.stringify(paletteSearchBody(initialQuery, includeArchived))
    ) {
      onClose();
      return;
    }
    if (isBlank(query)) {
      return;
    }
    remember();
    if (query.mode !== 'speech' && section && applyFilterQuery(query)) {
      onClose();
      return;
    }
    handlePromiseError(
      goto(
        isEmptyDiscoverySearch(query) && query.filter.libraryScope !== LibraryViewScope.Design
          ? withBase('/search')
          : discoveryUrl(query),
      ),
    );
    onClose();
  };

  const openAsset = (asset: AssetResponseDto) => {
    remember();
    const parameters = new URLSearchParams({ [DISCOVERY_QUERY_PARAMETER]: JSON.stringify(submitted()) });
    handlePromiseError(
      goto(
        withBase(
          `${submitted().filter.libraryScope === LibraryViewScope.Design ? '/pro' : '/search'}/photos/${asset.id}?${parameters}`,
        ),
      ),
    );
    onClose();
  };

  const restore = (query: DiscoveryQuery) => {
    const state = readPaletteState($state.snapshot(query) as DiscoveryQuery);
    base = state.base;
    mode = state.mode === 'smart' && !smartEnabled ? 'all' : state.mode;
    text = state.input;
    tokens = [];
    decompiled = false;
    readBackChips();
    input?.focus();
  };

  const activate = (entry: Entry | undefined) => {
    if (!entry) {
      run();
      return;
    }
    switch (entry.kind) {
      case 'suggestion': {
        if (entry.item.insert.endsWith(':')) {
          text = entry.item.insert;
        } else {
          onInput(entry.item.insert);
        }
        input?.focus();
        break;
      }
      case 'asset': {
        openAsset(entry.item);
        break;
      }
      case 'destination': {
        onCommand?.(entry.item);
        onClose();
        break;
      }
      case 'recent': {
        restore(entry.item.query);
        break;
      }
      case 'saved': {
        restore(entry.item.query);
        break;
      }
    }
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      active = Math.max(-1, Math.min(navItems.length - 1, active + step));
    } else if (event.key === 'Enter' && event.target === input) {
      event.preventDefault();
      if (event.metaKey || event.ctrlKey) {
        run();
      } else {
        activate(activeEntry);
      }
    } else if (
      event.key === 'Tab' &&
      !event.shiftKey &&
      !advanced &&
      suggestions.length > 0 &&
      event.target === input
    ) {
      event.preventDefault();
      const suggestion = activeEntry?.kind === 'suggestion' ? activeEntry.item : suggestions[0];
      activate({ kind: 'suggestion', item: suggestion });
    } else if (event.key === 'Backspace' && !text && tokens.length > 0 && event.target === input) {
      event.preventDefault();
      tokens = tokens.slice(0, -1);
    }
  };

  /* ---------------------------------------------------------------------- */
  /* Saved searches                                                          */
  /* ---------------------------------------------------------------------- */

  /**
   * Deleting a saved search fades its row away and leaves "Deleted … · Undo" in its place for a few
   * seconds; Undo saves the same search again under the same name.
   */
  type SavedEntry = { name: string; query: DiscoveryQuery };
  let deletedSaved = $state.raw<SavedEntry | null>(null);
  let deleteFailed = $state(false);
  let undoTimer: ReturnType<typeof setTimeout> | undefined;
  const deleteSavedSearch = (item: SavedEntry, row: Element | null) => {
    leave(row, 'reveal', () => {
      void savedSearchesStore.remove(item.name).then((removed) => {
        clearTimeout(undoTimer);
        deleteFailed = !removed;
        deletedSaved = removed ? item : null;
        undoTimer = setTimeout(() => {
          deletedSaved = null;
          deleteFailed = false;
        }, UNDO_MS);
      });
    });
  };
  const undoDeleteSaved = async () => {
    const item = deletedSaved;
    clearTimeout(undoTimer);
    deletedSaved = null;
    if (item && !(await savedSearchesStore.save(item.name, $state.snapshot(item.query) as DiscoveryQuery))) {
      // Not saved back: keep Undo on offer instead of losing the search without a word.
      deletedSaved = item;
      undoTimer = setTimeout(() => (deletedSaved = null), UNDO_MS);
    }
    input?.focus();
  };

  /** Recent searches can be taken off the list one at a time or all at once (a shared computer). */
  const forgetRecent = (item: PaletteSearch) => {
    const key = JSON.stringify(item.query);
    searchStore.recentSearches = searchStore.recentSearches.filter((entry) => JSON.stringify(entry.query) !== key);
    input?.focus();
  };
  const clearRecent = () => {
    searchStore.recentSearches = [];
    input?.focus();
  };

  /* ---------------------------------------------------------------------- */
  /* Mode menu and syntax help                                               */
  /* ---------------------------------------------------------------------- */

  /** The mode menu takes focus on its checked item and moves with the arrow keys, Home and End. */
  const focusCheckedMode: Attachment<HTMLElement> = (menu) => {
    (menu.querySelector<HTMLElement>('[aria-checked="true"]') ?? menu.querySelector<HTMLElement>('button'))?.focus();
  };
  const onModeMenuKey = (event: KeyboardEvent) => {
    const options = [...(event.currentTarget as HTMLElement).querySelectorAll<HTMLElement>('[role="menuitemradio"]')];
    const at = options.indexOf(document.activeElement as HTMLElement);
    const target =
      event.key === 'ArrowDown'
        ? options[(at + 1) % options.length]
        : event.key === 'ArrowUp'
          ? options[(at - 1 + options.length) % options.length]
          : event.key === 'Home'
            ? options[0]
            : event.key === 'End'
              ? options.at(-1)
              : undefined;
    if (target) {
      event.preventDefault();
      event.stopPropagation();
      target.focus();
    } else if (event.key === 'Tab') {
      modeMenu = false;
    }
  };

  /** A syntax example goes into the field, which keeps the caret so typing carries on from it. */
  const insertSyntax = async (snippet: string) => {
    const value = `${text ? `${text} ` : ''}${snippet}`;
    if (/[:-]$/.test(snippet)) {
      text = value;
    } else {
      onInput(value);
    }
    await tick();
    input?.focus();
    input?.setSelectionRange(input.value.length, input.value.length);
  };

  /** Save search needs something to save: text, a chip or a filter. */
  const canSave = $derived(mode !== 'speech' && (typing || baseChips.length > 0 || !!base.imageEnrichment));

  /** The compiled search the save dialog keeps, frozen when it opens. */
  let saveQuery = $state.raw<DiscoveryQuery>(emptyDiscoveryQuery());
  const openSave = () => {
    if (mode === 'speech') {
      return;
    }
    saveQuery = submitted();
    saving = true;
  };

  const selectedPeople = $derived(
    new Set([...(next.filter.personIds?.any ?? []), ...(next.filter.personIds?.all ?? [])]),
  );

  const idlePeople = $derived(
    [...catalog.people]
      .filter((person) => person.name)
      .sort((a, b) => (b.count ?? -1) - (a.count ?? -1) || a.name.localeCompare(b.name))
      .slice(0, 12)
      .map((entry) => options.people.find((person) => person.id === entry.id))
      .filter((person) => person !== undefined),
  );

  const thumbnail = (asset: AssetResponseDto, size = AssetMediaSize.Thumbnail) =>
    getAssetMediaUrl({ id: asset.id, size, cacheKey: asset.thumbhash });

  const countLabel = (count: PaletteCount) =>
    $t('frameleaf_search_palette_matches', { values: { count: count.total, capped: count.capped ? 'yes' : 'no' } });
  const matchesLabel = $derived(
    mode === 'speech'
      ? $t('frameleaf_speech_palette_hint')
      : pending
        ? $t('frameleaf_search_searching')
        : failed
          ? $t('frameleaf_search_failed')
          : selectedCount
            ? countLabel(selectedCount)
            : $t('frameleaf_search_searching'),
  );
  // The live region speaks only settled answers, never "Searching…" on every keystroke
  $effect(() => {
    if (mode === 'speech') {
      settledLabel = $t('frameleaf_speech_palette_hint');
      return;
    }
    if (pending) {
      return;
    }
    if (failed) {
      settledLabel = $t('frameleaf_search_failed');
    } else if (selectedCount) {
      settledLabel = countLabel(selectedCount);
    }
  });
</script>

{#snippet meaningOff()}
  <p class="sp-meaning-off">
    {$t('frameleaf_search_meaning_off')}
    {#if authManager.authenticated && authManager.user.isAdmin}
      <a href={commandCenterUrl('intelligence', 'smart-search')} onclick={onClose}>
        {$t('frameleaf_cp_model_row_search_open')}
      </a>
    {/if}
  </p>
{/snippet}

<dialog
  bind:this={dialog}
  class="search-palette frameleaf fl-continuous-corners"
  class:reduced-motion={reducedMotion}
  data-theme={appTheme}
  aria-label={$t('frameleaf_search_title')}
  oncancel={(event) => {
    event.preventDefault();
    if (modeMenu || help || saving) {
      modeMenu = false;
      help = false;
      saving = false;
      input?.focus();
    } else {
      onClose();
    }
  }}
  onclick={(event) => {
    if (event.target === event.currentTarget) {
      onClose();
    }
  }}
>
  <form
    onsubmit={(event) => {
      event.preventDefault();
      run();
    }}
  >
    <div class="sp-field">
      <Icon icon={mdiMagnify} size="22" aria-hidden={true} />
      <div class="sp-tokens">
        {#each chips as chip (`${chip.index}:${chip.raw}`)}
          {#if chip.token}
            {@const label = tokenLabel($t, chip.token)}
            <SearchChip
              {label}
              exclude={chip.token.exclude}
              person={chip.token.key === 'person'
                ? options.people.find((person) => person.id === chip.token?.id)
                : undefined}
              removeLabel={$t('frameleaf_search_remove_filter', { values: { filter: label } })}
              onRemove={() => removeToken(chip.index, chip.raw)}
            />
          {/if}
        {/each}
        <input
          bind:this={input}
          aria-label={$t('frameleaf_search_query')}
          role="combobox"
          aria-expanded={navItems.length > 0}
          aria-controls={mode === 'speech' ? undefined : `${listId}-results`}
          aria-autocomplete="list"
          aria-activedescendant={!advanced && active >= 0 && activeEntry ? `${listId}-item-${active}` : undefined}
          autocomplete="off"
          spellcheck="false"
          value={text}
          {placeholder}
          oninput={(event) => onInput(event.currentTarget.value, event.currentTarget)}
          onkeydown={onKeyDown}
        />
      </div>
      {#if text || tokens.length > 0}
        <button type="button" class="sp-icon-button" aria-label={$t('frameleaf_search_clear')} onclick={clearAll}>
          <Icon icon={mdiClose} size="16" aria-hidden={true} />
        </button>
      {/if}
      <div class="sp-mode" use:clickOutside={{ onOutclick: () => (modeMenu = false) }}>
        <button
          type="button"
          aria-label={$t('frameleaf_search_mode_label', { values: { mode: $t(modeEntry.labelKey) } })}
          aria-haspopup="menu"
          aria-expanded={modeMenu}
          onclick={() => (modeMenu = !modeMenu)}
        >
          <Icon icon={MODE_ICONS[modeEntry.icon]} size="16" aria-hidden={true} />
          <span class="sp-button-label">{$t(modeEntry.labelKey)}</span>
          <Icon icon={mdiChevronDown} size="14" aria-hidden={true} />
        </button>
        {#if modeMenu}
          <!-- svelte-ignore a11y_interactive_supports_focus -->
          <div
            role="menu"
            class="sp-menu fl-pop fl-origin-top-end"
            out:pop
            onkeydown={onModeMenuKey}
            {@attach focusCheckedMode}
          >
            {#each modes as entry (entry.value)}
              <button
                type="button"
                role="menuitemradio"
                aria-checked={mode === entry.value}
                onclick={() => {
                  mode = entry.value;
                  modeMenu = false;
                  input?.focus();
                }}
              >
                <Icon icon={MODE_ICONS[entry.icon]} size="16" aria-hidden={true} />
                {$t(entry.labelKey)}
              </button>
            {/each}
          </div>
        {/if}
      </div>
      <button
        type="button"
        class="sp-advanced-toggle"
        aria-label={$t('frameleaf_search_advanced_filters')}
        aria-pressed={advanced}
        onclick={toggleAdvanced}
      >
        <Icon icon={mdiTuneVariant} size="16" aria-hidden={true} />
        <span class="sp-button-label">{$t('frameleaf_search_advanced')}</span>
      </button>
      <button
        type="button"
        class="sp-icon-button"
        aria-label={$t('frameleaf_search_syntax')}
        aria-expanded={help}
        onclick={() => (help = !help)}
      >
        <Icon icon={mdiHelpCircleOutline} size="18" aria-hidden={true} />
      </button>
      <!-- FL-2330: phones and touch screens have no Esc key, so the palette offers its own way out -->
      <button type="button" class="sp-cancel" data-testid="search-palette-cancel" onclick={() => onClose()}>
        {$t('cancel')}
      </button>
    </div>

    <div class="sp-bar">
      <div class="sp-scope" role="radiogroup" aria-label={$t('frameleaf_search_scope_label')}>
        {#each [{ value: 'current' as const, label: scopeLabel, count: counts.current }, { value: 'library' as const, label: $t('frameleaf_search_entire_library'), count: counts.library }] as option (option.value)}
          <button
            type="button"
            role="radio"
            aria-checked={scopeChoice === option.value}
            onclick={() => (scopeChoice = option.value)}
          >
            {option.label}
            {#if mode !== 'speech'}<small>{formatScopeCount(option.count)}</small>{/if}
          </button>
        {/each}
      </div>
      {#if baseChips.length > 0}
        <div class="sp-understood" aria-label={$t('frameleaf_search_active_filters')}>
          <span>{$t('frameleaf_search_filters')}</span>
          {#each baseChips as chip (chip.field)}
            <button
              type="button"
              aria-label={$t('frameleaf_search_remove_filter', { values: { filter: chip.label } })}
              onclick={() => removeBaseChip(chip.field)}
            >
              {chip.label}
              <Icon icon={mdiClose} size="12" aria-hidden={true} />
            </button>
          {/each}
        </div>
      {/if}
      <span class="sp-status">{matchesLabel}</span>
      <span class="sr-only" aria-live="polite">{settledLabel}</span>
    </div>

    {#if droppedChips > 0}
      <p class="sp-note-row" role="status">
        {$t('frameleaf_search_chips_removed', { values: { count: droppedChips } })}
      </p>
    {/if}

    {#if textCut}
      <p class="sp-note-row" role="status">
        {$t('frameleaf_search_text_cut', { values: { count: MAX_PALETTE_TEXT } })}
      </p>
    {/if}

    {#if unsupported.length > 0}
      <p class="sp-note-row" role="note">{$t('frameleaf_search_bridge_unsupported')}</p>
    {/if}

    {#if help}
      <section class="sp-help" aria-label={$t('frameleaf_search_syntax')}>
        <p>{$t('frameleaf_search_syntax_intro')}</p>
        <div>
          {#each operators as operator (operator.key)}
            <button type="button" onclick={() => void insertSyntax(`${operator.key}:`)}>
              <code>{operator.hint}</code>
              <span>{$t(operator.labelKey)}</span>
            </button>
          {/each}
          <button type="button" onclick={() => void insertSyntax(`"${$t('frameleaf_search_exact_phrase')}"`)}>
            <code>"{$t('frameleaf_search_exact_phrase')}"</code>
            <span>{$t('frameleaf_search_phrase')}</span>
          </button>
          <button type="button" onclick={() => void insertSyntax('-')}>
            <code>-{$t('frameleaf_search_word')}</code>
            <span>{$t('frameleaf_search_exclude_word')}</span>
          </button>
        </div>
      </section>
    {/if}

    {#if advanced}
      <div class="sp-advanced">
        <FilterPanel
          showEnrichment={!mixedSearch}
          embedded
          query={next}
          {options}
          {section}
          {facets}
          {enrichmentCounts}
          onChange={onAdvancedChange}
        />
      </div>
    {/if}

    <div class="sp-body" hidden={advanced || mode === 'speech'}>
      <div
        class="sp-results"
        id="{listId}-results"
        role="listbox"
        aria-label={$t('frameleaf_search_results')}
        bind:this={resultsList}
      >
        {#if failed && !pending}
          <p class="sp-failed fl-reveal">
            <Icon icon={mdiAlertCircleOutline} size="18" aria-hidden={true} />
            <span>
              <strong>{$t('frameleaf_search_failed')}</strong>
              {$t('frameleaf_search_failed_hint')}
            </span>
            <button type="button" class="sp-secondary" onclick={() => (attempt += 1)}>
              {$t('frameleaf_error_retry')}
            </button>
          </p>
        {/if}

        {#if suggestions.length > 0}
          <section>
            <h3>{$t('frameleaf_search_suggestions')}</h3>
            {#each items as entry (entry)}
              {#if entry.kind === 'suggestion'}
                {@const at = indexOf(entry)}
                <!-- svelte-ignore a11y_click_events_have_key_events -->
                <div
                  id="{listId}-item-{at}"
                  role="option"
                  tabindex="-1"
                  aria-selected={at === active}
                  class="sp-row"
                  class:active={at === active}
                  onmouseenter={() => (active = at)}
                  onclick={() => activate(entry)}
                >
                  {#if entry.item.kind === 'person'}
                    <PersonAvatar
                      person={options.people.find((person) => person.id === entry.item.personId)}
                      size={20}
                    />
                  {:else}
                    <Icon
                      icon={entry.item.yourPlace ? mdiMapMarkerRadiusOutline : SUGGESTION_ICONS[entry.item.kind]}
                      size="16"
                      aria-hidden={true}
                    />
                  {/if}
                  <span
                    >{entry.item.labelKey ? $t(entry.item.labelKey) : entry.item.label}{#if entry.item.yourPlace}<small
                        class="sp-yours"
                      >
                        · {$t('frameleaf_named_places_your_place')}</small
                      >{/if}</span
                  >
                  <code>{entry.item.detail}</code>
                  {#if entry.item.count !== undefined}
                    <small>{entry.item.count.toLocaleString($locale)}</small>
                  {/if}
                  {#if at === active}<kbd aria-hidden="true">⇥</kbd>{/if}
                </div>
              {/if}
            {/each}
          </section>
        {/if}

        {#if typing && mode !== 'speech' && !mixedSearch}
          <section>
            <h3>
              {$t('frameleaf_search_photos_and_videos')}
              {#if selectedCount && selectedCount.total > TOP_HITS}
                <button type="button" class="sp-link" onclick={run}>
                  {$t('frameleaf_search_show_all', { values: { count: formatScopeCount(selectedCount) } })}
                  <kbd aria-hidden="true">{MOD_ENTER}</kbd>
                </button>
              {/if}
            </h3>
            {#if results.length > 0}
              <!--
                Keyed by the item, so a hit that stays in the answer keeps its tile (and its loaded
                photo) while the list around it changes; each photo fades in as it loads.
              -->
              <div class="sp-hits" class:stale={failed && !pending}>
                {#each results.slice(0, TOP_HITS) as asset, position (asset.id)}
                  {@const at = suggestions.length + position}
                  <!-- svelte-ignore a11y_click_events_have_key_events -->
                  <div
                    id="{listId}-item-{at}"
                    role="option"
                    tabindex="-1"
                    aria-selected={at === active}
                    aria-label={asset.originalFileName}
                    class="sp-hit"
                    class:active={at === active}
                    title={asset.originalFileName}
                    style:--i={position}
                    onmouseenter={() => (active = at)}
                    onclick={() => activate({ kind: 'asset', item: asset })}
                  >
                    <img
                      src={thumbnail(asset)}
                      alt=""
                      loading="lazy"
                      onload={(event) => event.currentTarget.classList.add('loaded')}
                      onerror={(event) => event.currentTarget.classList.add('loaded')}
                    />
                    {#if asset.type === AssetTypeEnum.Video}
                      <Icon icon={mdiPlayCircleOutline} size="16" aria-hidden={true} />
                    {/if}
                  </div>
                {/each}
              </div>
            {:else if pending}
              <!-- The first answer is on its way: the grid's shape, not a bare heading. -->
              <div class="sp-hits" aria-hidden="true">
                {#each PENDING_TILES as index (index)}
                  <span class="sp-hit sp-hit-pending fl-skeleton"></span>
                {/each}
              </div>
            {:else if !failed}
              <p class="sp-empty">
                {scopeChoice === 'current'
                  ? $t('frameleaf_search_no_matches_in_scope', { values: { scope: scopeLabel } })
                  : $t('frameleaf_search_no_matches_in_library')}
                {#if scopeChoice === 'current' && scope && otherCount && otherCount.total > 0}
                  <button type="button" class="sp-link" onclick={() => (scopeChoice = 'library')}>
                    {$t('frameleaf_search_in_entire_library', { values: { count: formatScopeCount(otherCount) } })}
                  </button>
                {/if}
              </p>
              {#if !smartEnabled}{@render meaningOff()}{/if}
            {/if}
          </section>
        {/if}

        {#if destinations.length > 0}
          <section>
            <h3>{$t('frameleaf_search_go_to')}</h3>
            {#each items as entry (entry)}
              {#if entry.kind === 'destination'}
                {@const at = indexOf(entry)}
                <!-- svelte-ignore a11y_click_events_have_key_events -->
                <div
                  id="{listId}-item-{at}"
                  role="option"
                  tabindex="-1"
                  aria-selected={at === active}
                  class="sp-row"
                  class:active={at === active}
                  onmouseenter={() => (active = at)}
                  onclick={() => activate(entry)}
                >
                  <Icon icon={entry.item.icon || mdiArrowRight} size="16" aria-hidden={true} />
                  <span>{entry.item.title}</span>
                  {#if entry.item.subtitle}<small>{entry.item.subtitle}</small>{/if}
                  <Icon icon={mdiArrowRight} size="14" aria-hidden={true} />
                </div>
              {/if}
            {/each}
          </section>
        {/if}

        {#if !typing}
          <!-- FL-1870 (EXP-01, EXP-03): with search by meaning off the pane says what typing matches, and
               where to turn the rest on, in place of the examples that could find nothing. -->
          {#if !smartEnabled}
            <div class="sp-text-only">
              <p>{$t('frameleaf_search_text_only_hint')}</p>
              {@render meaningOff()}
            </div>
          {/if}
          <!-- Recent searches, or examples to try; no heading over nothing when no example can work here. -->
          {#if idleSearches.length > 0}
            <section>
              <h3>
                {recent.length > 0 ? $t('recent_searches') : $t('frameleaf_search_try')}
                {#if recent.length > 0}
                  <button
                    type="button"
                    class="sp-link"
                    aria-label={$t('frameleaf_search_recent_clear')}
                    onclick={clearRecent}
                  >
                    {$t('clear')}
                  </button>
                {/if}
              </h3>
              {#each items as entry (entry)}
                {#if entry.kind === 'recent'}
                  {@const at = indexOf(entry)}
                  {@const row = searchRow(entry.item.query)}
                  <div class="sp-saved" role="presentation">
                    <!-- svelte-ignore a11y_click_events_have_key_events -->
                    <div
                      id="{listId}-item-{at}"
                      role="option"
                      tabindex="-1"
                      aria-selected={at === active}
                      class="sp-row"
                      class:active={at === active}
                      onmouseenter={() => (active = at)}
                      onclick={() => activate(entry)}
                    >
                      <!-- A search that was run carries the history mark; an example to try does not. -->
                      <Icon icon={recent.length > 0 ? mdiHistory : mdiMagnify} size="16" aria-hidden={true} />
                      <span>{row.label}</span>
                      <small>
                        {$t(PALETTE_MODES.find((item) => item.value === row.mode)?.labelKey ?? 'search')}
                      </small>
                    </div>
                    {#if recent.length > 0}
                      <button
                        type="button"
                        class="sp-row-action sp-row-quiet"
                        aria-label={$t('frameleaf_search_recent_remove', { values: { name: row.label } })}
                        onclick={() => forgetRecent(entry.item)}
                      >
                        <Icon icon={mdiClose} size="14" aria-hidden={true} />
                      </button>
                    {/if}
                  </div>
                {/if}
              {/each}
            </section>
          {/if}
          {#if saved.length > 0 || deletedSaved || deleteFailed}
            <section>
              <h3>{$t('frameleaf_search_saved_searches')}</h3>
              {#if deletedSaved}
                <p class="sp-undo fl-reveal" role="status">
                  <span>{$t('frameleaf_search_saved_deleted', { values: { name: deletedSaved.name } })}</span>
                  <button type="button" class="sp-link" onclick={() => void undoDeleteSaved()}>{$t('undo')}</button>
                </p>
              {:else if deleteFailed}
                <p class="sp-undo fl-reveal" role="alert">{$t('frameleaf_search_saved_delete_failed')}</p>
              {/if}
              {#each items as entry (entry)}
                {#if entry.kind === 'saved'}
                  {@const at = indexOf(entry)}
                  <div class="sp-saved" role="presentation">
                    <!-- svelte-ignore a11y_click_events_have_key_events -->
                    <div
                      id="{listId}-item-{at}"
                      role="option"
                      tabindex="-1"
                      aria-selected={at === active}
                      class="sp-row"
                      class:active={at === active}
                      onmouseenter={() => (active = at)}
                      onclick={() => activate(entry)}
                    >
                      <Icon icon={mdiBookmarkOutline} size="16" aria-hidden={true} />
                      <span>{entry.item.name}</span>
                      <small>{searchRow(entry.item.query).label}</small>
                    </div>
                    <button
                      type="button"
                      class="sp-row-action"
                      aria-label={$t('frameleaf_search_delete_saved', { values: { name: entry.item.name } })}
                      onclick={(event) => deleteSavedSearch(entry.item, event.currentTarget.closest('.sp-saved'))}
                    >
                      <Icon icon={mdiClose} size="14" aria-hidden={true} />
                    </button>
                  </div>
                {/if}
              {/each}
            </section>
          {/if}
          {#if idlePeople.length > 0}
            <section>
              <h3>{$t('people')}</h3>
              <div class="sp-people">
                {#each idlePeople as person (person.id)}
                  <button type="button" onclick={() => pickPerson(person.id, person.name)}>
                    <PersonAvatar {person} size={48} />
                    <span>{person.name}</span>
                  </button>
                {/each}
              </div>
            </section>
          {/if}
        {/if}
      </div>

      <SearchPaletteSide
        {previewAsset}
        histogram={side.histogram}
        {typing}
        facets={side.facets}
        showCounts={side.showCounts}
        people={options.people}
        namedPlaces={options.namedPlaces}
        {selectedPeople}
        {tokens}
        enrichment={base.imageEnrichment}
        enrichmentCounts={side.enrichmentCounts}
        onNarrow={(bar) => (tokens = narrowToBar(tokens, bar))}
        onAddToken={addToken}
        onRemoveToken={dropToken}
        onPickPerson={pickPerson}
        onToggleEnrichment={toggleEnrichment}
      />
    </div>

    <footer class="sp-footer">
      <span class="sp-keys" aria-hidden="true">
        <!-- The Advanced view has no list to move through, so only the keys that still act are named. -->
        {#if !advanced && mode !== 'speech'}
          <kbd>↑</kbd><kbd>↓</kbd>
          {$t('frameleaf_search_key_move')}
          <kbd>⏎</kbd>
          {$t('frameleaf_search_key_open')}
          <kbd>⇥</kbd>
          {$t('frameleaf_search_key_complete')}
        {/if}
        {#if !blank}
          <kbd>{MOD_ENTER}</kbd>
          {$t('frameleaf_search_key_all')}
        {/if}
        <kbd>esc</kbd>
        {$t('frameleaf_search_key_close')}
      </span>
      <span class="sp-note">{smart ? $t('frameleaf_search_smart_note') : ''}</span>
      <button type="button" class="sp-secondary" disabled={!canSave} onclick={openSave}>
        <Icon icon={mdiContentSaveOutline} size="16" aria-hidden={true} />
        {$t('frameleaf_search_save_search')}
      </button>
      {#if !blank}
        <button type="submit" class="sp-primary">
          {selectedCount
            ? $t('frameleaf_search_show_count', {
                values: { count: selectedCount.total, label: formatScopeCount(selectedCount) },
              })
            : $t('frameleaf_search_show_results')}
        </button>
      {/if}
    </footer>
  </form>
</dialog>

<SearchSaveDialog
  bind:open={saving}
  query={saveQuery}
  defaultName={liveInput}
  count={selectedCount?.capped ? null : selectedCount?.total}
  onSaved={(_, navigated) => (navigated ? onClose() : input?.focus())}
/>

<style>
  /* Spotlight-style glass panel anchored near the top of the window (search-palette.css). */
  .search-palette {
    --sp-glass: color-mix(in srgb, var(--fl-panel) 74%, transparent);
    --sp-edge: color-mix(in srgb, var(--fl-text) 14%, transparent);
    --sp-row: color-mix(in srgb, var(--fl-text) 8%, transparent);
    --sp-active: color-mix(in srgb, var(--fl-accent) 22%, transparent);
    width: min(980px, calc(100vw - 32px));
    max-width: none;
    max-height: min(760px, calc(100dvh - 12vh - 24px));
    margin: 10vh auto auto;
    padding: 0;
    overflow: hidden;
    color: var(--fl-text);
    background: none;
    border: 1px solid var(--sp-edge);
    border-radius: 20px;
    box-shadow:
      0 30px 120px color-mix(in srgb, var(--fl-viewer-canvas) 67%, transparent),
      inset 0 1px 0 color-mix(in srgb, var(--fl-viewer-text) 8%, transparent);
    font-size: 13px;
    /* `backwards`: a scale kept after the entrance would move the filter pickers' lists, as below. */
    animation: sp-in var(--fl-duration-dock) var(--fl-spring) backwards;
  }
  /*
   * The glass is its own layer (FL-2071): a backdrop-filter on the palette itself would make it the
   * containing block of the filter pickers' fixed lists, which moves them away from their fields.
   */
  .search-palette::before {
    content: '';
    position: absolute;
    inset: 0;
    z-index: -1;
    background: var(--sp-glass);
    backdrop-filter: blur(40px) saturate(180%);
  }
  @keyframes sp-in {
    from {
      opacity: 0;
      scale: 0.97;
    }
    to {
      opacity: 1;
      scale: 1;
    }
  }
  @keyframes sp-fade {
    from {
      opacity: 0;
    }
    to {
      opacity: 1;
    }
  }
  .search-palette.reduced-motion {
    animation: sp-fade var(--fl-duration-reduced) var(--fl-ease) both;
  }
  @media (prefers-reduced-motion: reduce) {
    .search-palette {
      animation: sp-fade var(--fl-duration-reduced) var(--fl-ease) both !important;
    }
  }
  .search-palette::backdrop {
    background: color-mix(in srgb, var(--fl-viewer-canvas) 33%, transparent);
    backdrop-filter: blur(10px);
  }
  @supports (corner-shape: squircle) {
    .search-palette {
      border-radius: 36px;
    }
  }
  @media (prefers-contrast: more), (prefers-reduced-transparency: reduce) {
    .search-palette {
      --sp-glass: var(--fl-panel);
    }
    .search-palette::before {
      backdrop-filter: none;
    }
    .search-palette::backdrop {
      background: rgb(0 0 0 / 67%);
      backdrop-filter: none;
    }
  }
  .search-palette form {
    display: flex;
    flex-direction: column;
    max-height: inherit;
  }
  .search-palette button {
    font: inherit;
    color: inherit;
    cursor: pointer;
  }
  .search-palette h3 {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin: 0 0 var(--fl-space-2);
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    color: var(--fl-muted);
  }
  .search-palette kbd {
    display: inline-grid;
    place-items: center;
    min-width: 18px;
    height: 18px;
    padding: 0 var(--fl-space-1);
    border-radius: 5px;
    background: var(--sp-row);
    border: 1px solid var(--sp-edge);
    font-size: 11px;
    line-height: 1;
    font-variant-numeric: tabular-nums;
  }
  .search-palette small,
  .search-palette code {
    color: var(--fl-muted);
    font-variant-numeric: tabular-nums;
  }
  .search-palette code {
    font: 11px var(--fl-family-ui);
    font-variant-numeric: tabular-nums;
  }

  /* field */
  .sp-field {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    padding: var(--fl-space-4) var(--fl-space-4) var(--fl-space-3) var(--fl-space-5);
    border-bottom: 1px solid var(--sp-edge);
    color: var(--fl-muted);
  }
  .sp-tokens {
    flex: 1;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-2);
    min-width: 0;
  }
  .sp-tokens input {
    flex: 1;
    min-width: 180px;
    padding: var(--fl-space-2) 0;
    border: 0;
    border-radius: 0;
    outline: 0;
    box-shadow: none;
    background: transparent;
    color: var(--fl-text);
    font-size: 21px;
    line-height: 1.2;
    letter-spacing: -0.01em;
  }
  .sp-understood button {
    display: inline-grid;
    place-items: center;
    border: 0;
    background: transparent;
    padding: var(--fl-space-half);
    border-radius: 4px;
  }
  .sp-icon-button {
    display: grid;
    place-items: center;
    width: 32px;
    height: 32px;
    border: 0;
    border-radius: 8px;
    background: transparent;
  }
  .sp-cancel {
    display: none;
    flex: none;
    height: 32px;
    padding: 0 var(--fl-space-2);
    border: 0;
    border-radius: 8px;
    background: transparent;
    color: inherit;
    font: inherit;
    font-weight: 600;
  }
  @media (pointer: coarse) {
    .sp-cancel {
      display: block;
    }
  }
  .sp-icon-button:hover,
  .sp-cancel:hover,
  .sp-mode > button:hover {
    background: var(--sp-row);
  }
  .sp-mode {
    position: relative;
  }
  .sp-mode > button {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
    height: 32px;
    padding: 0 var(--fl-space-3);
    border: 1px solid var(--sp-edge);
    border-radius: var(--fl-radius-control-compact);
    background: transparent;
    white-space: nowrap;
  }
  .sp-menu {
    position: absolute;
    inset-inline-end: 0;
    top: calc(100% + var(--fl-space-2));
    z-index: 3;
    display: grid;
    min-width: 200px;
    padding: var(--fl-space-2);
    border: 1px solid var(--sp-edge);
    border-radius: var(--fl-radius-control);
    background: color-mix(in srgb, var(--fl-panel) 92%, transparent);
    backdrop-filter: blur(30px);
    box-shadow: var(--fl-shadow-2);
  }
  .sp-menu button {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    padding: var(--fl-space-2) var(--fl-space-3);
    border: 0;
    border-radius: 7px;
    background: transparent;
    text-align: start;
  }
  .sp-menu button:hover,
  .sp-menu button[aria-checked='true'] {
    background: var(--sp-active);
  }
  .sp-advanced-toggle {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
    height: 32px;
    padding: 0 var(--fl-space-3);
    border: 1px solid transparent;
    border-radius: 8px;
    background: transparent;
    font-size: 13px;
    white-space: nowrap;
  }
  .sp-advanced-toggle:hover {
    background: var(--sp-row);
  }
  .sp-advanced-toggle[aria-pressed='true'] {
    border-color: color-mix(in srgb, var(--fl-accent), transparent 50%);
    background: color-mix(in srgb, var(--fl-accent), transparent 86%);
    color: var(--fl-text);
  }

  /* scope, filters, status */
  .sp-bar {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--fl-space-3) var(--fl-space-4);
    padding: var(--fl-space-3) var(--fl-space-5);
    border-bottom: 1px solid var(--sp-edge);
  }
  .sp-scope {
    display: inline-flex;
    padding: var(--fl-space-half);
    border-radius: var(--fl-radius-control-compact);
    background: var(--sp-row);
  }
  .sp-scope button {
    display: flex;
    gap: var(--fl-space-2);
    align-items: baseline;
    /* The label and its count share a baseline, and the line sits in the middle of the 44/48px
       target (tokens.css) rather than at its top. */
    flex-wrap: wrap;
    align-content: center;
    padding: var(--fl-space-1) var(--fl-space-3);
    border: 0;
    border-radius: calc(var(--fl-radius-control-compact) - 2px);
    background: transparent;
    color: var(--fl-muted);
  }
  .sp-scope button[aria-checked='true'] {
    background: var(--fl-raised);
    color: var(--fl-text);
    box-shadow: var(--fl-shadow-1);
  }
  .sp-understood {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-2);
  }
  .sp-understood > span {
    color: var(--fl-muted);
  }
  .sp-understood button {
    display: inline-flex;
    gap: var(--fl-space-1);
    padding: var(--fl-space-1) var(--fl-space-2) var(--fl-space-1) var(--fl-space-3);
    border: 1px dashed var(--sp-edge);
    border-radius: 999px;
  }
  .sp-status {
    margin-inline-start: auto;
    color: var(--fl-muted);
    font-variant-numeric: tabular-nums;
  }
  .sp-note-row {
    margin: 0;
    padding: var(--fl-space-2) var(--fl-space-5);
    font-size: 12px;
    color: var(--fl-muted);
    border-bottom: 1px solid var(--sp-edge);
  }

  /* syntax help */
  .sp-help {
    padding: var(--fl-space-3) var(--fl-space-5) var(--fl-space-4);
    border-bottom: 1px solid var(--sp-edge);
    background: var(--sp-row);
  }
  .sp-help p {
    margin: 0 0 var(--fl-space-2);
    color: var(--fl-muted);
  }
  .sp-help > div {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(200px, 1fr));
    gap: var(--fl-space-1) var(--fl-space-3);
  }
  .sp-help button {
    display: flex;
    justify-content: space-between;
    gap: var(--fl-space-2);
    padding: var(--fl-space-2);
    border: 0;
    border-radius: 6px;
    background: transparent;
    text-align: start;
  }
  .sp-help button:hover {
    background: var(--sp-row);
  }
  .sp-help code {
    color: var(--fl-accent);
  }

  /* body */
  .sp-body {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 312px;
    min-height: 0;
    flex: 1;
  }
  .sp-body[hidden] {
    display: none;
  }
  /* Switching between the results and the Advanced view is a short crossfade, not a cut. */
  .sp-body:not([hidden]),
  .sp-advanced {
    animation: sp-fade var(--fl-motion) var(--fl-ease) both;
  }
  .sp-results {
    overflow: auto;
    padding: var(--fl-space-4) var(--fl-space-5);
    display: grid;
    align-content: start;
    gap: var(--fl-space-5);
  }
  .sp-row {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    min-height: 36px;
    padding: var(--fl-space-2) var(--fl-space-3);
    border-radius: 8px;
    cursor: pointer;
  }
  .sp-row > span {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .sp-row.active {
    background: var(--sp-active);
  }
  .sp-saved {
    display: flex;
    align-items: center;
    gap: var(--fl-space-1);
  }
  .sp-saved .sp-row {
    flex: 1;
    min-width: 0;
  }
  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip: rect(0 0 0 0);
    white-space: nowrap;
  }
  .sp-row-action {
    display: grid;
    place-items: center;
    width: 24px;
    height: 24px;
    border: 0;
    border-radius: 6px;
    background: transparent;
  }
  .sp-row-action:hover {
    background: var(--sp-row);
  }
  /* A recent search's remove control stays out of the way until its row is pointed at or focused. */
  .sp-row-quiet {
    opacity: 0;
    transition: opacity var(--fl-motion-fast) var(--fl-ease);
  }
  .sp-saved:hover .sp-row-quiet,
  .sp-row-quiet:focus-visible {
    opacity: 1;
  }
  @media (hover: none) {
    .sp-row-quiet {
      opacity: 1;
    }
  }
  .sp-undo {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
    min-height: 36px;
    margin: 0;
    padding: 0 var(--fl-space-3);
    color: var(--fl-muted);
  }
  .sp-failed {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    margin: 0;
    padding: var(--fl-space-2) var(--fl-space-3);
    border: 1px solid var(--sp-edge);
    border-radius: var(--fl-radius-card);
    background: var(--sp-row);
    color: var(--fl-muted);
  }
  .sp-failed > :global(svg) {
    color: var(--fl-danger);
  }
  .sp-failed > span {
    flex: 1;
    min-width: 0;
  }
  .sp-failed strong {
    display: block;
    color: var(--fl-text);
    font-weight: 600;
  }
  .sp-link {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
    border: 0;
    background: transparent;
    color: var(--fl-accent) !important;
    font-size: 12px;
    font-weight: 500;
    text-transform: none;
    letter-spacing: 0;
  }
  .sp-hits {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(92px, 1fr));
    gap: var(--fl-space-2);
  }
  .sp-hit {
    position: relative;
    aspect-ratio: 1;
    border-radius: 10px;
    overflow: hidden;
    cursor: pointer;
    outline: 2px solid transparent;
    outline-offset: 2px;
    background: color-mix(in srgb, var(--sp-row) 40%, transparent);
    transition: outline-color var(--fl-motion-fast) var(--fl-ease);
  }
  .sp-hit img {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: cover;
    opacity: 0;
    transition: opacity var(--fl-motion) var(--fl-ease);
    transition-delay: calc(min(var(--i, 0), 8) * var(--fl-stagger));
  }
  .sp-hit :global(img.loaded) {
    opacity: 1;
  }
  .sp-hit-pending {
    cursor: default;
    border-radius: 10px;
  }
  /* The last good answer, while the newer one could not be had. */
  .sp-hits.stale {
    opacity: 0.6;
  }
  .sp-hits {
    transition: opacity var(--fl-motion) var(--fl-ease);
  }
  .sp-hit :global(svg) {
    position: absolute;
    right: 5px;
    bottom: 5px;
    color: var(--fl-viewer-text);
    filter: drop-shadow(0 1px 3px color-mix(in srgb, var(--fl-viewer-canvas) 67%, transparent));
  }
  .sp-hit.active {
    outline-color: var(--fl-accent);
  }
  .sp-empty {
    margin: 0;
    color: var(--fl-muted);
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-2);
    align-items: baseline;
  }
  .sp-text-only {
    display: grid;
    gap: var(--fl-space-1);
    padding: var(--fl-space-1) 0 var(--fl-space-2);
  }
  .sp-text-only p,
  .sp-meaning-off {
    margin: 0;
    color: var(--fl-muted);
    line-height: 1.5;
  }
  .sp-text-only > p:first-child {
    color: var(--fl-text);
  }
  .sp-meaning-off a {
    color: var(--fl-accent);
    text-decoration: underline;
    white-space: nowrap;
  }
  .sp-people {
    display: flex;
    gap: var(--fl-space-2);
    flex-wrap: wrap;
  }
  .sp-people button {
    display: grid;
    justify-items: center;
    gap: var(--fl-space-2);
    border: 0;
    background: transparent;
    /* The name keeps its room inside the hover plate; the faces stay as far apart as they were. */
    padding: var(--fl-space-1) var(--fl-space-2);
    border-radius: 10px;
  }
  .sp-people button:hover {
    background: var(--sp-row);
  }

  /* Advanced: the graphical filters from the original design (the panel lays itself out) */
  .sp-advanced {
    flex: 1;
    min-height: 0;
    overflow: auto;
  }

  /* footer */
  .sp-footer {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    padding: var(--fl-space-3) var(--fl-space-4) var(--fl-space-3) var(--fl-space-5);
    border-top: 1px solid var(--sp-edge);
  }
  .sp-keys {
    display: flex;
    align-items: center;
    gap: var(--fl-space-1);
    color: var(--fl-muted);
    font-size: 12px;
    white-space: nowrap;
  }
  .sp-note {
    flex: 1;
    color: var(--fl-muted);
    font-size: 11px;
    text-align: end;
  }
  .sp-secondary,
  .sp-primary {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
    height: 34px;
    padding: 0 var(--fl-space-4);
    border-radius: 10px;
    font-weight: 600;
    white-space: nowrap;
  }
  .sp-secondary {
    border: 1px solid var(--sp-edge);
    background: transparent;
  }
  .sp-primary {
    border: 0;
    background: var(--fl-accent);
    color: var(--fl-accent-text) !important;
  }
  .sp-primary:disabled {
    opacity: 0.5;
    cursor: default;
  }

  @media (max-width: 760px) {
    .search-palette {
      width: calc(100vw - 16px);
      margin-top: max(var(--fl-space-2), env(safe-area-inset-top));
      max-height: calc(100dvh - 16px);
    }
    .sp-body {
      grid-template-columns: 1fr;
    }
    .sp-keys,
    .sp-note {
      display: none;
    }
    .sp-tokens input {
      font-size: 17px;
      min-width: 120px;
    }
    /* phones: mode and Advanced become icon buttons so the query keeps its room */
    .sp-field .sp-button-label {
      display: none;
    }
    .sp-advanced-toggle {
      width: 32px;
      padding: 0;
      justify-content: center;
    }
    .sp-cancel {
      display: block;
    }
    .sp-mode > button {
      gap: var(--fl-space-half);
      padding: 0 var(--fl-space-2);
    }
  }
</style>
