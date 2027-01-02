<script lang="ts">
  import PageIcon from '$lib/components/frameleaf/look2/PageIcon.svelte';
  import { commandPageIcon, type PageIconName } from '$lib/frameleaf/page-icons';
  import { beforeNavigate, goto } from '$app/navigation';
  import {
    discoveryUrl,
    isEmptyDiscoverySearch,
    withoutDiscoveryFilters,
    type DiscoveryFoundIn,
    type DiscoveryQuery,
  } from '$lib/components/discovery/query';
  import PersonAvatar from '$lib/components/frameleaf/PersonAvatar.svelte';
  import SearchLabels from '$lib/components/frameleaf/look2/SearchLabels.svelte';
  import {
    buildCommandIndex,
    isCommandQuery,
    navigationCommands,
    searchCommands,
    type CommandItem,
  } from '$lib/frameleaf/command-palette';
  import { onLibraryAccessChange } from '$lib/frameleaf/library-access';
  import { isMacPlatform } from '$lib/frameleaf/library-shortcuts';
  import '$lib/frameleaf/look2-search.css';
  import { everywhereTerms, FOUND_IN_LABEL_KEYS, ONLY_IN, showsTrouble } from '$lib/frameleaf/search-everywhere';
  import { pageFinder } from '$lib/frameleaf/page-finder.svelte';
  import { searchLists } from '$lib/frameleaf/search-lists.svelte';
  import { loadPaletteCount, loadPaletteResults } from '$lib/frameleaf/search-options';
  import {
    availableSearchOperators,
    fromSavedSearch,
    isSmartBody,
    MAX_PALETTE_TEXT,
    paletteScopeOf,
    paletteSearchBody,
    rememberRecentSearch,
    suggestSearchTokens,
    withoutPaletteScope,
    withPaletteScope,
    type PaletteSuggestion,
  } from '$lib/frameleaf/search-palette';
  import {
    beyondExcluded,
    buildSearch,
    foundInOf,
    isQuestion,
    mergeFilters,
    pick,
    searchLabels,
    searchWords,
    understand,
    type SearchLabel,
  } from '$lib/frameleaf/search-picks';
  import { searchShortcutHintKey } from '$lib/frameleaf/search-shortcuts';
  import { labelOptions, searchWordsIn } from '$lib/frameleaf/search-words';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { Route } from '$lib/route';
  import { lang, locale } from '$lib/stores/preferences.store';
  import { savedSearchesStore } from '$lib/stores/saved-searches.svelte';
  import { searchStore } from '$lib/stores/search.svelte';
  import { getAssetMediaUrl, handlePromiseError } from '$lib/utils';
  import { withBase } from '$lib/utils/base-path';
  import {
    AssetMediaSize,
    AssetTypeEnum,
    SearchMatchStatus,
    searchEverywhere,
    type AssetResponseDto,
    type PersonResponseDto,
    type SearchMatchKindResultDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiAccountMultipleOutline,
    mdiAccountOutline,
    mdiAlertCircleOutline,
    mdiArrowRight,
    mdiCalendarRange,
    mdiCameraOutline,
    mdiClose,
    mdiCreation,
    mdiEyeOffOutline,
    mdiFilterOutline,
    mdiFolderSearchOutline,
    mdiHeartOutline,
    mdiHelpCircleOutline,
    mdiHistory,
    mdiImageAlbum,
    mdiImageMultipleOutline,
    mdiLockOutline,
    mdiMagnify,
    mdiMapMarker,
    mdiMapMarkerRadiusOutline,
    mdiPawOutline,
    mdiPlayCircleOutline,
    mdiPoundBox,
    mdiTagOutline,
  } from '@mdi/js';
  import { onDestroy, tick, untrack } from 'svelte';
  import { t } from '$lib/frameleaf/american';

  type Props = {
    open: boolean;
    onOpen: () => void;
    onClose: () => void;
    /** The page's own search, or the album, pet or filters the page stands for. */
    query: DiscoveryQuery;
    /** This is the results page, so its search shows in the box while it is closed too. */
    results: boolean;
    /** Parts of an older link's search that cannot be shown as labels (FL-48). */
    unsupported?: string[];
    commandIndex: CommandItem[];
    onCommand: (command: CommandItem) => void;
    onOpenPalette: (text: string) => void;
  };

  /**
   * The one search box (FL-2484, prototype `look2/SearchBox.jsx`). It looks everywhere. What it understood
   * becomes labels in the box, and the results are a page of the library. Under it, while it is open: what
   * the words find, one place to look in, things to pick, and before typing the recent and saved searches.
   */
  let {
    open,
    onOpen,
    onClose,
    query,
    results,
    unsupported = [],
    commandIndex,
    onCommand,
    onOpenPalette,
  }: Props = $props();

  const listId = $props.id();
  const HITS = 6;
  const FOUND_ON_PAGE = 5;
  const TYPING_PAUSE_MS = 250;
  const UNDO_MS = 6000;

  let wrap = $state<HTMLElement>();
  let input = $state<HTMLInputElement>();
  let strip = $state<HTMLElement>();
  let text = $state('');
  /** The row chosen with the arrows or the pointer. Until one is, Enter opens the first while typing, and none before. */
  let active = $state<string>();
  let help = $state(false);
  /** The page's search, or what its labels were changed to while the box is open. */
  let edited = $state.raw<DiscoveryQuery>();
  let failed = $state(false);
  let attempt = $state(0);
  let answer = $state.raw<{
    key: string;
    total: number;
    capped: boolean;
    assets: AssetResponseDto[];
    kinds: SearchMatchKindResultDto[];
  }>();
  let elsewhere = $state.raw<{ key: string; total: number; capped: boolean }>();

  const current = $derived(edited ?? query);
  /** The album, pet or shared album this page is; the results page shows its own as a label instead. */
  const scope = $derived(results ? undefined : paletteScopeOf(query));
  const unscoped = $derived(withoutPaletteScope(current, scope));

  $effect(() => {
    void query;
    edited = undefined;
  });

  const options = $derived(searchLists.options);
  const catalog = $derived(searchLists.catalog);
  const words = $derived(searchWordsIn($t, $locale));
  const naming = $derived(labelOptions($t, $locale, options, searchLists.facets));
  const labels = $derived<SearchLabel[]>(results || open ? searchLabels($t, unscoped, naming) : []);

  // A label with a name needs the lists; an open box reads them afresh.
  $effect(() => {
    if (labels.some(({ field }) => field)) {
      untrack(() => searchLists.ensure());
    }
  });
  $effect(() => {
    if (!open) {
      return;
    }
    untrack(() => {
      searchLists.ensure();
      void savedSearchesStore.load();
      active = undefined;
    });
    input?.focus();
    // Shortcut handlers elsewhere stand down while the box is open.
    searchStore.isSearchEnabled = true;
    const away = (event: Event) => {
      if (event.target instanceof Node && event.target.isConnected && !wrap?.contains(event.target)) {
        onClose();
      }
    };
    document.addEventListener('pointerdown', away);
    return () => {
      searchStore.isSearchEnabled = false;
      document.removeEventListener('pointerdown', away);
      help = false;
    };
  });
  // Back closes the box and stays on the page under it.
  beforeNavigate((navigation) => {
    if (navigation.type === 'popstate' && open) {
      navigation.cancel();
      onClose();
    }
  });
  // The end of a long search, where the typing is, stays in view.
  $effect(() => {
    void open;
    if (labels.length > 0 && strip) {
      void tick().then(() => strip?.scrollTo({ left: strip.scrollWidth }));
    }
  });

  /** The page under the box that is narrowed by what is typed: albums, people or places. Its own results come first. */
  const finder = $derived(results || scope ? undefined : pageFinder.current);
  // The page's filter is the box's text. Each follows the other: the page may clear its own, or arrive with one,
  // so what it has is read first.
  $effect(() => {
    const filter = finder?.text ?? '';
    untrack(() => (text = filter));
  });
  $effect(() => {
    const typed = text;
    untrack(() => finder && (finder.text = typed));
  });
  const PLACEHOLDERS = {
    albums: 'frameleaf_search2_find_albums',
    people: 'frameleaf_search2_find_people',
    places: 'frameleaf_search2_find_places',
  } as const;
  const FOUND_TITLES = {
    albums: 'albums',
    people: 'frameleaf_look_name_people_pets',
    places: 'places',
  } as const;

  const includeArchived = $derived(authManager.authenticated && !!authManager.preferences.search?.includeArchived);
  const typing = $derived(text.trim().length > 0);
  const cut = $derived(text.length > MAX_PALETTE_TEXT);

  /** The search with what is being typed added to it. "typed" reads only shortcuts such as `person:Jamie`. */
  const build = (typed: string, where: DiscoveryFoundIn | 'typed' = 'all', base = current): DiscoveryQuery => {
    const clipped = typed.slice(0, MAX_PALETTE_TEXT);
    const added =
      where === 'typed'
        ? understand(clipped, catalog, words, foundInFilterOnly)
        : understand(clipped, catalog, words, where);
    const now = searchWords(base);
    return buildSearch(
      { ...now.base, filter: mergeFilters(now.base.filter, added.filter) },
      { text: [now.text, added.text].filter(Boolean).join(' '), excluded: [...now.excluded, ...added.excluded] },
      where === 'typed' ? foundInOf(base) : where,
    );
  };
  // Any one place: names and dates are then left as typed, and shortcuts are still read.
  const foundInFilterOnly = ONLY_IN[0];

  /** A word that cannot be left out as well: nothing is searched for until it is taken away. */
  const refused = $derived.by(() => {
    const now = searchWords(current);
    return beyondExcluded(now.base, [...now.excluded, ...understand(text, catalog, words).excluded]).length > 0;
  });
  const inLibrary = (search: DiscoveryQuery) => withoutPaletteScope(search, scope);
  const inScope = (search: DiscoveryQuery) => withPaletteScope(search, scope);

  /* ---- What the words find ---- */

  const next = $derived(typing && !refused ? inScope(build(text)) : undefined);
  const ask = $derived(next && JSON.stringify([next, scope, includeArchived, attempt]));
  let generation = $state(0);
  $effect(() => {
    const key = ask;
    void generation;
    if (!open || !key) {
      answer = undefined;
      elsewhere = undefined;
      failed = false;
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const [search] = JSON.parse(key) as [DiscoveryQuery];
    const timer = setTimeout(() => {
      find(search, HITS, signal)
        .then((found) => {
          if (!signal.aborted) {
            answer = { key, ...found };
            failed = false;
          }
        })
        .catch(() => {
          if (!signal.aborted) {
            answer = undefined;
            failed = true;
          }
        });
      if (scope) {
        find(inLibrary(search), 1, signal)
          .then((found) => !signal.aborted && (elsewhere = { key, ...found }))
          .catch(() => !signal.aborted && (elsewhere = undefined));
      }
    }, TYPING_PAUSE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  });
  const find = async (search: DiscoveryQuery, size: number, signal: AbortSignal) => {
    const terms = everywhereTerms(search, includeArchived);
    if (terms) {
      const { total, capped, items, kinds } = await searchEverywhere(
        { everywhereSearchDto: { ...terms, language: $lang, size } },
        { signal },
      );
      return { total, capped, kinds, assets: items.map(({ asset }) => asset) };
    }
    // Everything typed was understood: a filtered library, without words to look for.
    const body = paletteSearchBody(search, includeArchived);
    const smart = isSmartBody(body);
    const [count, assets] = await Promise.all([
      loadPaletteCount(body, smart, signal),
      loadPaletteResults(body, smart, size, signal),
    ]);
    return { ...count, assets, kinds: [] as SearchMatchKindResultDto[] };
  };
  const stopAccess = onLibraryAccessChange(() => {
    answer = undefined;
    elsewhere = undefined;
    edited = undefined;
    generation += 1;
  });
  onDestroy(() => {
    stopAccess();
    clearTimeout(undoTimer);
  });

  const amount = (found: { key?: string; total: number; capped: boolean } | undefined) =>
    found &&
    // never what earlier words found
    (found.key === undefined || found.key === ask) &&
    $t('frameleaf_search_results_count', { values: { count: found.total, more: found.capped ? 'yes' : 'no' } });
  const waiting = $derived(typing && !failed && !refused && answer?.key !== ask);
  const trouble = $derived(
    showsTrouble(answer?.kinds ?? []) ?? (featureFlagsManager.value.smartSearch ? undefined : 'off'),
  );
  const isAdmin = $derived(authManager.authenticated && authManager.user.isAdmin);
  const understood = $derived.by(() => {
    if (!typing) {
      return [];
    }
    const added = understand(text, catalog, words);
    const meant = searchLabels(
      $t,
      buildSearch({ ...searchWords(query).base, filter: added.filter, imageEnrichment: undefined }, added, 'all'),
      naming,
    );
    return meant.some(({ field }) => field) ? meant : [];
  });
  const onlyIn = $derived(
    ONLY_IN.filter((kind) => {
      const status = answer?.kinds.find((item) => item.kind === kind)?.status;
      return status !== SearchMatchStatus.Off && !(kind === ONLY_IN[0] && trouble === 'off');
    }),
  );

  /* ---- Rows ---- */

  type Row = {
    key: string;
    section: 'page' | 'first' | 'library' | 'pick' | 'hit' | 'go' | 'recent' | 'saved' | 'ask';
    icon?: string;
    /** A page of ours, or an album: drawn with our own icon. */
    page?: PageIconName;
    label: string;
    note?: string;
    person?: PersonResponseDto;
    asset?: AssetResponseDto;
    suggestion?: PaletteSuggestion;
    remove?: { label: string; run: () => void };
    run: () => void;
  };

  const KIND_ICONS = {
    person: mdiAccountOutline,
    place: mdiMapMarker,
    tag: mdiTagOutline,
    category: mdiAccountMultipleOutline,
    camera: mdiCameraOutline,
    year: mdiCalendarRange,
    type: mdiImageMultipleOutline,
    is: mdiHeartOutline,
    albums: mdiImageMultipleOutline,
    operator: mdiPoundBox,
  };
  const operators = $derived(
    availableSearchOperators({
      smartSearch: featureFlagsManager.value.smartSearch,
      ocr: featureFlagsManager.value.ocr,
      speech: true,
    }),
  );
  // Two pets of one name ask for the same thing, so they are one row.
  const suggestions = $derived(
    typing
      ? suggestSearchTokens(text, catalog, 5, operators).filter(
          ({ personId, insert }, index, all) => personId || all.findIndex((item) => item.insert === insert) === index,
        )
      : [],
  );
  // Who and what the page itself finds is listed once.
  const picks = $derived(finder?.kind === 'people' ? suggestions.filter(({ kind }) => kind !== 'person') : suggestions);
  // The person's own albums and pets, found by name alone, then pages and settings.
  const own = $derived(
    buildCommandIndex({
      collections: (finder?.kind === 'albums' ? [] : options.albums).map(({ value, label }) => ({
        id: value,
        title: label,
        subtitle: $t('album'),
        icon: mdiImageAlbum,
        href: Route.viewAlbum({ id: value }),
      })),
      people: (finder?.kind === 'people' ? [] : options.pets).map(({ id, name }) => ({
        id,
        title: name,
        subtitle: $t('frameleaf_pets_title'),
        icon: mdiPawOutline,
        href: Route.viewPet({ id }),
      })),
    }).map((item) => ({ ...item, haystack: '' })),
  );
  const destinations = $derived(
    text.trim().length > 1 && !/\S:/.test(text)
      ? [...searchCommands(own, text, 4, false), ...searchCommands(navigationCommands(commandIndex), text, 3, false)]
      : [],
  );
  const askOffered = $derived(
    featureFlagsManager.value.search &&
      (featureFlagsManager.value.assistant ||
        (featureFlagsManager.value.smartSearch && featureFlagsManager.value.askSearch)),
  );
  const scopeName = $derived(
    scope &&
      ((scope.kind === 'pet'
        ? options.pets.find(({ id }) => id === scope.id)?.name
        : options.albums.find(({ value }) => value === scope.id)?.label) ||
        $t(scope.kind === 'pet' ? 'frameleaf_pets_title' : 'album')),
  );
  const EXAMPLES = $derived([
    ...(featureFlagsManager.value.smartSearch
      ? [$t('frameleaf_search_example_smart'), $t('frameleaf_search_example_video')]
      : []),
    ...(featureFlagsManager.value.ocr ? [`"${$t('frameleaf_search_example_ocr')}"`] : []),
  ]);
  const nameOf = (search: DiscoveryQuery) =>
    searchLabels($t, search, naming)
      .map(({ label, exclude }) => (exclude ? $t('frameleaf_search_op_not', { values: { value: label } }) : label))
      .join(', ');

  const rows = $derived.by((): Row[] => {
    if (!open) {
      return [];
    }
    const typed = text.trim();
    if (!typing) {
      const recent = searchStore.recentSearches.slice(0, 5);
      return [
        ...(recent.length > 0
          ? recent.map((item): Row => {
              const name = nameOf(item.query);
              return {
                key: `recent-${JSON.stringify(item.query)}`,
                section: 'recent',
                icon: mdiHistory,
                label: name,
                remove: {
                  label: $t('frameleaf_search_recent_remove', { values: { name } }),
                  run: () =>
                    (searchStore.recentSearches = searchStore.recentSearches.filter((entry) => entry !== item)),
                },
                run: () => run(item.query),
              };
            })
          : EXAMPLES.map((item): Row => ({
              key: `try-${item}`,
              section: 'recent',
              icon: mdiMagnify,
              label: item,
              run: () => run(build(item)),
            }))),
        ...savedSearchesStore.list.flatMap((item): Row[] => {
          const search = fromSavedSearch(item);
          return search
            ? [
                {
                  key: `saved-${item.name}`,
                  section: 'saved',
                  icon: mdiFolderSearchOutline,
                  label: item.name,
                  remove: {
                    label: $t('frameleaf_search_delete_saved', { values: { name: item.name } }),
                    run: () => void deleteSaved(item.name, search),
                  },
                  run: () => run(search),
                },
              ]
            : [];
        }),
        ...(askOffered
          ? [
              {
                key: 'ask',
                section: 'ask' as const,
                icon: mdiCreation,
                label: $t('frameleaf_search_ask_title'),
                run: () => openAsk(''),
              },
            ]
          : []),
      ];
    }
    // In the page's own order, those whose name starts with the words first.
    const starts = ({ label }: { label: string }) =>
      label.toLocaleLowerCase($locale).startsWith(typed.toLocaleLowerCase($locale));
    const found = [...(finder?.found ?? [])].sort((a, b) => Number(starts(b)) - Number(starts(a)));
    return [
      ...found.slice(0, FOUND_ON_PAGE).map((item): Row => ({
        ...item,
        key: `page-${item.id}`,
        section: 'page',
        run: () => {
          text = '';
          onClose();
          item.run();
        },
      })),
      ...(finder?.narrows && found.length > 1
        ? [
            {
              key: 'page',
              section: 'page' as const,
              icon: mdiFilterOutline,
              label: $t('frameleaf_albums_show_all', { values: { count: found.length.toLocaleString($locale) } }),
              // The page already shows them; the words stay, in the box and on the page.
              run: () => {
                input?.blur();
                onClose();
              },
            },
          ]
        : []),
      ...(askOffered && isQuestion(typed)
        ? [
            {
              key: 'ask',
              section: 'first' as const,
              icon: mdiCreation,
              label: $t('frameleaf_search2_ask', { values: { text: typed } }),
              note: $t('frameleaf_search_ask_title'),
              run: () => openAsk(typed),
            },
          ]
        : []),
      {
        key: 'all',
        section: 'first',
        icon: mdiMagnify,
        label: scope
          ? $t('frameleaf_search2_search_in', { values: { place: scopeName ?? '', text: typed } })
          : $t('frameleaf_search2_search_all', { values: { text: typed } }),
        note: amount(answer) || undefined,
        run: () => run(inScope(build(text))),
      },
      ...(scope
        ? [
            {
              key: 'library',
              section: 'library' as const,
              icon: mdiImageMultipleOutline,
              label: $t('frameleaf_search2_search_library'),
              note: amount(elsewhere) || undefined,
              run: () => run(inLibrary(build(text))),
            },
          ]
        : []),
      ...picks.map((item): Row => ({
        key: `pick-${item.kind}-${item.personId ?? item.insert}`,
        section: 'pick',
        icon: item.yourPlace ? mdiMapMarkerRadiusOutline : KIND_ICONS[item.kind],
        person: item.personId ? options.people.find(({ id }) => id === item.personId) : undefined,
        label: item.labelKey ? $t(item.labelKey) : item.label,
        note:
          item.kind === 'operator'
            ? item.detail
            : item.count === undefined
              ? undefined
              : amount({ total: item.count, capped: false }) || undefined,
        suggestion: item,
        run: () => choose(item),
      })),
      ...(answer?.assets ?? []).slice(0, HITS).map((asset): Row => ({
        key: `hit-${asset.id}`,
        section: 'hit',
        label: asset.originalFileName,
        asset,
        run: () => openAsset(asset),
      })),
      ...destinations.map((item): Row => ({
        key: `go-${item.id}`,
        section: 'go',
        icon: item.icon || mdiArrowRight,
        page: item.icon === mdiImageAlbum ? 'allAlbums' : commandPageIcon(item.id),
        label: item.title,
        note: item.subtitle,
        run: () => {
          text = '';
          onClose();
          onCommand(item);
        },
      })),
    ];
  });
  const has = (section: Row['section']) => rows.some((row) => row.section === section);

  $effect(() => {
    void text;
    active = undefined;
  });
  // By its key: rows come and go as answers arrive, and Enter must open the one that is highlighted.
  const at = $derived.by(() => {
    const chosen = rows.findIndex(({ key }) => key === active);
    return chosen === -1 && typing ? 0 : chosen;
  });
  const rowId = (index: number) => `${listId}-row-${index}`;

  const faces = $derived(
    [...catalog.people]
      .filter(({ name }) => name)
      .sort((a, b) => (b.count ?? -1) - (a.count ?? -1))
      .flatMap(({ id }) => options.people.find((person) => person.id === id && !person.isHidden) ?? [])
      .slice(0, 7),
  );
  const places = $derived([...catalog.places].sort((a, b) => (b.count ?? 0) - (a.count ?? 0)).slice(0, 8));

  /* ---- Doing it ---- */

  /** Goes to the results; an empty search is the library itself. `keep` leaves the box as it is. */
  const run = (search: DiscoveryQuery, keep = false) => {
    if (typing && refused) {
      // The box says why.
      input?.focus();
      return;
    }
    if (!keep) {
      text = '';
      input?.blur();
      onClose();
    }
    // A label's button is gone after it is used, so the box keeps the keyboard.
    if (isEmptyDiscoverySearch(search)) {
      handlePromiseError(goto(Route.photos(), { reset: !keep }));
      return;
    }
    searchStore.recentSearches = rememberRecentSearch(searchStore.recentSearches, { query: search });
    handlePromiseError(goto(discoveryUrl(search), { reset: !keep }));
  };
  const pickNow = (field: string, value: string) =>
    run(inScope({ ...current, filter: pick(current.filter, field, value, 'with') }));
  const onLabels = (search: DiscoveryQuery) => {
    if (results) {
      run(search, true);
    } else {
      edited = inScope(search);
    }
    if (open) {
      input?.focus();
    }
  };
  const choose = (item: PaletteSuggestion) => {
    if (item.insert.endsWith(':')) {
      // The shortcut still needs its value.
      text = item.insert;
      input?.focus();
      return;
    }
    run(inScope(build(item.insert, 'typed')));
  };
  const openAsk = (question: string) => {
    text = '';
    onClose();
    handlePromiseError(goto(withBase(question ? `/search?${new URLSearchParams({ ask: question })}` : '/search')));
  };
  const openAsset = (asset: AssetResponseDto) => {
    const search = inScope(build(text));
    text = '';
    onClose();
    searchStore.recentSearches = rememberRecentSearch(searchStore.recentSearches, { query: search });
    const [path, parameters] = discoveryUrl(search).split('?', 2);
    handlePromiseError(goto(`${path}/photos/${asset.id}?${parameters}`));
  };
  const clear = () => {
    if (text) {
      text = '';
    } else if (results) {
      run(withoutDiscoveryFilters({ ...current, text: '', queryAssetId: undefined, spaceId: undefined }));
      return;
    } else {
      edited = inScope(withoutDiscoveryFilters({ ...current, text: '' }));
    }
    input?.focus();
  };

  /* ---- Saved searches: deleting one can be undone for a moment ---- */

  let deleted = $state.raw<{ name: string; query: DiscoveryQuery }>();
  let deleteFailed = $state(false);
  let undoTimer: ReturnType<typeof setTimeout> | undefined;
  const deleteSaved = async (name: string, search: DiscoveryQuery) => {
    const removed = await savedSearchesStore.remove(name);
    clearTimeout(undoTimer);
    deleteFailed = !removed;
    deleted = removed ? { name, query: search } : undefined;
    undoTimer = setTimeout(() => {
      deleted = undefined;
      deleteFailed = false;
    }, UNDO_MS);
  };
  const undoDelete = async () => {
    const item = deleted;
    clearTimeout(undoTimer);
    deleted = undefined;
    if (item && !(await savedSearchesStore.save(item.name, item.query))) {
      // Not saved back: Undo stays on offer.
      deleted = item;
      undoTimer = setTimeout(() => (deleted = undefined), UNDO_MS);
    }
    input?.focus();
  };

  /* ---- Keys ---- */

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.isComposing) {
      return;
    }
    switch (event.key) {
      case 'Escape': {
        if (!open && !text) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        if (text) {
          text = '';
        } else {
          input?.blur();
          onClose();
        }
        break;
      }
      case 'ArrowDown':
      case 'ArrowUp': {
        event.preventDefault();
        if (rows.length > 0) {
          const next = at + (event.key === 'ArrowDown' ? 1 : -1);
          active = rows.at(next < 0 ? -1 : next % rows.length)?.key;
          void tick().then(() =>
            document.querySelector(`#${CSS.escape(rowId(at))}`)?.scrollIntoView({ block: 'nearest' }),
          );
        }
        break;
      }
      case 'Enter': {
        event.preventDefault();
        if (typing && (event.metaKey || event.ctrlKey)) {
          run(inScope(build(text)));
        } else if (at >= 0) {
          rows[at]?.run();
        } else if (edited) {
          run(edited);
        }
        break;
      }
      case 'Tab': {
        if (!event.shiftKey && picks.length > 0) {
          event.preventDefault();
          choose(rows[at]?.suggestion ?? picks[0]);
        }
        break;
      }
      case 'Backspace': {
        if (!text && labels.length > 0) {
          event.preventDefault();
          onLabels(labels.at(-1)!.remove);
        }
        break;
      }
    }
  };
  const onInput = (event: Event & { currentTarget: HTMLInputElement }) => {
    const { value } = event.currentTarget;
    if (!open) {
      onOpen();
    }
    text = value;
    if (isCommandQuery(value)) {
      // What is typed while the command window loads goes along with it.
      onOpenPalette(value);
    }
  };
  const insert = (snippet: string) => {
    help = false;
    if (snippet === '>') {
      onOpenPalette('>');
      return;
    }
    text = `${text ? `${text.trim()} ` : ''}${snippet}`;
    input?.focus();
  };
  const SYNTAX = $derived([
    ...operators.map(({ key, hint, labelKey }) => ({ hint, label: $t(labelKey), snippet: `${key}:` })),
    { hint: '"…"', label: $t('frameleaf_search2_exact_phrase'), snippet: '"' },
    { hint: '-…', label: $t('frameleaf_search2_leave_word_out'), snippet: '-' },
    { hint: '>', label: $t('frameleaf_search2_run_command'), snippet: '>' },
  ]);
  /** A press on a row must not take the keyboard away from the box. */
  const keepFocus = (event: MouseEvent) => event.preventDefault();
</script>

{#snippet line(row: Row)}
  {@const index = rows.indexOf(row)}
  <!-- The box moves through the rows and runs them. -->
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <div
    id={rowId(index)}
    role="option"
    tabindex="-1"
    aria-selected={index === at}
    class="fl2-row"
    class:is-active={index === at}
    onpointermove={() => (active = row.key)}
    onmousedown={keepFocus}
    onclick={row.run}
  >
    {#if row.person}
      <PersonAvatar person={row.person} size={24} />
    {:else if row.page}
      <PageIcon name={row.page} size="18" />
    {:else if row.icon}
      <Icon icon={row.icon} size="18" aria-hidden />
    {/if}
    <span class="fl2-row-text">{row.label}</span>
    {#if row.note}<small>{row.note}</small>{/if}
    {#if row.remove}
      {@const { label, run: remove } = row.remove}
      <button
        type="button"
        class="fl2-icon"
        aria-label={label}
        title={label}
        onclick={(event) => {
          event.stopPropagation();
          remove();
        }}
      >
        <Icon icon={mdiClose} size="16" aria-hidden />
      </button>
    {/if}
  </div>
{/snippet}

{#snippet lines(section: Row['section'])}
  {#each rows.filter((row) => row.section === section) as row (row.key)}{@render line(row)}{/each}
{/snippet}

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="frameleaf fl2-search"
  class:is-open={open}
  class:has-labels={labels.length > 0}
  data-testid="search-entry"
  role="search"
  bind:this={wrap}
  onfocusout={(event) => {
    // Tab out of the box closes it; a press on something that takes no focus does not.
    if (open && event.relatedTarget instanceof Node && !wrap?.contains(event.relatedTarget)) {
      onClose();
    }
  }}
>
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <div
    class="fl2-search-box"
    onclick={(event) => !(event.target as Element).closest('button, input, [role=menu]') && onOpen()}
  >
    <Icon icon={mdiMagnify} size="20" aria-hidden />
    <div class="fl2-search-in" bind:this={strip}>
      <SearchLabels {labels} people={options.people} onQuery={onLabels} />
      <input
        bind:this={input}
        type="text"
        role="combobox"
        autocomplete="off"
        autocapitalize="none"
        spellcheck="false"
        enterkeyhint="search"
        aria-label={$t('frameleaf_search_title')}
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls="{listId}-list"
        aria-activedescendant={open && at >= 0 ? rowId(at) : undefined}
        placeholder={$t(
          labels.length > 0
            ? 'frameleaf_search2_add_more'
            : finder
              ? PLACEHOLDERS[finder.kind]
              : 'frameleaf_look_search',
        )}
        value={text}
        onfocus={() => !open && onOpen()}
        onclick={() => !open && onOpen()}
        oninput={onInput}
        onkeydown={onKeyDown}
        onblur={() => {
          if (isCommandQuery(text)) {
            text = '';
          }
        }}
      />
    </div>
    {#if text || labels.length > 0}
      <button type="button" class="fl2-icon" aria-label={$t('frameleaf_search_clear')} onclick={clear}>
        <Icon icon={mdiClose} size="18" aria-hidden />
      </button>
    {:else}
      <kbd aria-hidden="true">{$t(searchShortcutHintKey())}</kbd>
    {/if}
    {#if open}
      <button
        type="button"
        class="fl2-link fl2-search-cancel"
        onclick={() => {
          text = '';
          onClose();
        }}
      >
        {$t('cancel')}
      </button>
    {/if}
  </div>
  {#if open}
    <div class="fl2-search-drop">
      {#if failed}
        <p class="fl2-quiet is-bad" role="alert">
          <Icon icon={mdiAlertCircleOutline} size="16" aria-hidden />
          <span>{$t('frameleaf_search_failed')}. {$t('frameleaf_search_failed_hint')}</span>
          <button type="button" class="fl2-link" onclick={() => (attempt += 1)}>{$t('retry')}</button>
        </p>
      {/if}
      {#if trouble}
        <p class="fl2-quiet" role="note">
          <Icon icon={mdiEyeOffOutline} size="16" aria-hidden />
          <span>
            {$t(trouble === 'off' ? 'frameleaf_search_meaning_off' : 'frameleaf_search2_shows_unavailable')}
          </span>
          {#if trouble === 'off' && isAdmin}
            <a class="fl2-link" href={commandCenterUrl('intelligence', 'smart-search')} onclick={onClose}>
              {$t('frameleaf_cp_model_row_search_open')}
            </a>
          {/if}
        </p>
      {/if}
      {#if cut}
        <p class="fl2-quiet" role="note">
          {$t('frameleaf_search_text_cut', { values: { count: MAX_PALETTE_TEXT } })}
        </p>
      {/if}
      {#if refused}
        <p class="fl2-quiet is-bad" role="alert">
          <Icon icon={mdiAlertCircleOutline} size="16" aria-hidden />
          <span>{$t('frameleaf_search2_two_words_left_out')}</span>
        </p>
      {/if}
      {#if unsupported.length > 0}
        <p class="fl2-quiet" role="note">{$t('frameleaf_search_bridge_unsupported')}</p>
      {/if}
      {#if help}
        <section class="fl2-shortcuts" aria-label={$t('frameleaf_search2_shortcuts')}>
          <h3>{$t('frameleaf_search2_shortcuts')}</h3>
          <p>{$t('frameleaf_search_syntax_intro')}</p>
          {#each SYNTAX as { hint, label, snippet } (snippet)}
            <button type="button" onclick={() => insert(snippet)}><b>{hint}</b>{label}</button>
          {/each}
        </section>
      {:else}
        <div id="{listId}-list" role="listbox" aria-label={$t('frameleaf_search_title')}>
          {#if typing}
            {#if finder && has('page')}
              <section>
                <h3>{$t(FOUND_TITLES[finder.kind])}</h3>
                {@render lines('page')}
              </section>
            {/if}
            {@render lines('first')}
            {#if understood.length > 0}
              <p class="fl2-understood">
                {$t('frameleaf_search2_understood')}
                {#each understood as { key, label, exclude } (key)}
                  <b>{exclude ? $t('frameleaf_search_op_not', { values: { value: label } }) : label}</b>
                {/each}
              </p>
            {/if}
            {@render lines('library')}
            <div class="fl2-only" role="group" aria-label={$t('frameleaf_search2_only_in')}>
              <span>{$t('frameleaf_search2_only_in')}</span>
              {#each onlyIn as kind (kind)}
                <button type="button" onmousedown={keepFocus} onclick={() => run(inScope(build(text, kind)))}>
                  {$t(FOUND_IN_LABEL_KEYS[kind])}
                </button>
              {/each}
            </div>
            {#if has('pick')}
              <section>
                <h3>{$t('frameleaf_search2_or_pick')}</h3>
                {@render lines('pick')}
              </section>
            {/if}
            {#if has('hit')}
              <section>
                <h3>{$t('frameleaf_search2_photos_and_videos')}</h3>
                <div class="fl2-hits">
                  {#each rows.filter(({ section }) => section === 'hit') as row (row.key)}
                    {@const index = rows.indexOf(row)}
                    <!-- svelte-ignore a11y_click_events_have_key_events -->
                    <div
                      id={rowId(index)}
                      role="option"
                      tabindex="-1"
                      aria-selected={index === at}
                      aria-label={row.label}
                      title={row.label}
                      class:is-active={index === at}
                      onpointermove={() => (active = row.key)}
                      onmousedown={keepFocus}
                      onclick={row.run}
                    >
                      <img
                        src={getAssetMediaUrl({
                          id: row.asset!.id,
                          size: AssetMediaSize.Thumbnail,
                          cacheKey: row.asset!.thumbhash,
                        })}
                        alt=""
                      />
                      {#if row.asset!.type === AssetTypeEnum.Video}
                        <Icon icon={mdiPlayCircleOutline} size="18" aria-hidden />
                      {/if}
                    </div>
                  {/each}
                </div>
              </section>
            {/if}
            {#if has('go')}
              <section>
                <h3>{$t('frameleaf_search_go_to')}</h3>
                {@render lines('go')}
              </section>
            {/if}
          {:else}
            {#if has('recent')}
              <section>
                <h3>
                  {$t(searchStore.recentSearches.length > 0 ? 'frameleaf_search2_recent' : 'frameleaf_search_try')}
                  {#if searchStore.recentSearches.length > 0}
                    <button
                      type="button"
                      class="fl2-link"
                      aria-label={$t('frameleaf_search_recent_clear')}
                      onmousedown={keepFocus}
                      onclick={() => (searchStore.recentSearches = [])}
                    >
                      {$t('clear')}
                    </button>
                  {/if}
                </h3>
                {@render lines('recent')}
              </section>
            {/if}
            {#if faces.length > 0}
              <section>
                <h3>{$t('frameleaf_look_name_people_pets')}</h3>
                <div class="fl2-faces">
                  {#each faces as person (person.id)}
                    <button type="button" onclick={() => pickNow('personIds', person.id)}>
                      <PersonAvatar {person} size={52} />
                      <span>{person.name}</span>
                    </button>
                  {/each}
                </div>
              </section>
            {/if}
            {#if places.length + options.namedPlaces.length > 0}
              <section>
                <h3>{$t('places')}</h3>
                <div class="fl2-chips">
                  {#each options.namedPlaces as { id, name } (id)}
                    <button
                      type="button"
                      class="fl2-chip"
                      title={$t('frameleaf_named_places_only_you')}
                      onclick={() => pickNow('namedPlaceIds', id)}
                    >
                      <Icon icon={mdiMapMarkerRadiusOutline} size="16" aria-hidden />
                      {name}
                    </button>
                  {/each}
                  {#each places as { value, count } (value)}
                    <button type="button" class="fl2-chip" onclick={() => pickNow('city', value)}>
                      {value}
                      {#if count}<small>{count.toLocaleString($locale)}</small>{/if}
                    </button>
                  {/each}
                </div>
                {#if options.namedPlaces.length > 0}
                  <p class="fl2-quiet">
                    <Icon icon={mdiLockOutline} size="14" aria-hidden />
                    {$t('frameleaf_named_places_only_you')}
                  </p>
                {/if}
              </section>
            {/if}
            {#if has('saved') || deleted || deleteFailed}
              <section>
                <h3>{$t('frameleaf_search2_saved')}</h3>
                {@render lines('saved')}
                {#if deleted}
                  <p class="fl2-quiet" role="status">
                    {$t('frameleaf_search_saved_deleted', { values: { name: deleted.name } })}
                    <button type="button" class="fl2-link" onclick={undoDelete}>{$t('undo')}</button>
                  </p>
                {:else if deleteFailed}
                  <p class="fl2-quiet is-bad" role="alert">{$t('frameleaf_search_saved_delete_failed')}</p>
                {/if}
              </section>
            {/if}
            {@render lines('ask')}
          {/if}
        </div>
      {/if}
      <footer>
        <span aria-hidden="true">
          {$t('frameleaf_search2_keys', { values: { all: isMacPlatform() ? '⌘⏎' : 'Ctrl ⏎' } })}
        </span>
        <span class="fl2-sr" role="status">
          {typing && !waiting ? (failed ? $t('frameleaf_search_failed') : amount(answer) || '') : ''}
        </span>
        <button type="button" class="fl2-link" aria-expanded={help} onclick={() => (help = !help)}>
          <Icon icon={mdiHelpCircleOutline} size="16" aria-hidden />
          {$t('frameleaf_search2_shortcuts')}
        </button>
      </footer>
    </div>
  {/if}
</div>
