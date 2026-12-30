<script lang="ts">
  import {
    AssetOrder,
    ImageEnrichmentFilter,
    isHttpError,
    SearchOrderField,
    updateMyPreferences,
    type AssetResponseDto,
    type MetadataSearchDto,
    type SmartSearchDto,
    SearchMatchKind,
  } from '@frameleaf/sdk';
  import { Icon, Theme as UiTheme, themeManager } from '@frameleaf/ui';
  import { mdiContentSaveOutline, mdiImageSearchOutline, mdiMagnify } from '@mdi/js';
  import { onDestroy, onMount, tick, untrack } from 'svelte';
  import { t } from 'svelte-i18n';
  import { afterNavigate, goto } from '$app/navigation';
  import { page } from '$app/state';
  import OnEvents from '$lib/components/OnEvents.svelte';
  import {
    activeFilterFields,
    DISCOVERY_QUERY_PARAMETER,
    discoveryUrl,
    emptyDiscoveryQuery,
    filterSectionForField,
    isEmptyDiscoverySearch,
    readSearchParameters,
    structuredSearchRequest,
    toSearchDto,
    withoutDiscoveryFilter,
    type DiscoveryFilterSection,
    type DiscoveryQuery,
  } from '$lib/components/discovery/query';
  import AssistantModeSwitch from '$lib/components/frameleaf/AssistantModeSwitch.svelte';
  import AssistantSearch from '$lib/components/frameleaf/AssistantSearch.svelte';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import EmptyState from '$lib/components/frameleaf/EmptyState.svelte';
  import FilterChip from '$lib/components/frameleaf/FilterChip.svelte';
  import GridSkeleton from '$lib/components/frameleaf/GridSkeleton.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import LibraryLayoutSwitch, {
    LAYOUT_HINTS,
    showLibraryLayout,
  } from '$lib/components/frameleaf/LibraryLayoutSwitch.svelte';
  import LibraryStatusBar from '$lib/components/frameleaf/LibraryStatusBar.svelte';
  import LibraryWorkInspector from '$lib/components/frameleaf/LibraryWorkInspector.svelte';
  import ListSkeleton from '$lib/components/frameleaf/ListSkeleton.svelte';
  import ResultsAssetViewer from '$lib/components/frameleaf/ResultsAssetViewer.svelte';
  import ResultsToolbar from '$lib/components/frameleaf/ResultsToolbar.svelte';
  import ResultsView from '$lib/components/frameleaf/ResultsView.svelte';
  import SearchAsk from '$lib/components/frameleaf/SearchAsk.svelte';
  import SearchByTextNotice from '$lib/components/frameleaf/SearchByTextNotice.svelte';
  import SearchChip from '$lib/components/frameleaf/SearchChip.svelte';
  import SearchSaveDialog from '$lib/components/frameleaf/SearchSaveDialog.svelte';
  import Skeleton from '$lib/components/frameleaf/Skeleton.svelte';
  import SpokenWordsResults from '$lib/components/frameleaf/SpokenWordsResults.svelte';
  import ThumbnailSizeControl from '$lib/components/frameleaf/ThumbnailSizeControl.svelte';
  import VideoMomentResults from '$lib/components/frameleaf/VideoMomentResults.svelte';
  import SearchVideoHits from '$lib/components/frameleaf/video-understanding/SearchVideoHits.svelte';
  import UserPageLayout from '$lib/components/layouts/UserPageLayout.svelte';
  import { QueryParameter } from '$lib/constants';
  import { brandedArchiveName, namedEntitySegments } from '$lib/frameleaf/archive-name';
  import { formatLuxon } from '$lib/frameleaf/date-format';
  import { forgetEntityNames, resolveEntityName, resolveEntityNames } from '$lib/frameleaf/filter-entity-names';
  import { cellGrid, cellGridOptions, timelineRowHeight } from '$lib/frameleaf/library-grid';
  import { libraryGridPreferences } from '$lib/frameleaf/library-grid-preferences.svelte';
  import { LibrarySearchSession, type LibrarySearchQuery } from '$lib/frameleaf/library-search-session.svelte';
  import type { LibrarySort } from '$lib/frameleaf/library-session';
  import Portal from '$lib/elements/Portal.svelte';
  import { look } from '$lib/frameleaf/look.svelte';
  import { librarySession } from '$lib/frameleaf/library-session.svelte';
  import type { SearchAskProblem } from '$lib/frameleaf/search-ask';
  import {
    discoveryContextChips,
    entityNameKey,
    FILTER_ENTITY_FALLBACK_KEYS,
    FILTER_ENTITY_FIELDS,
    filterEntityIds,
    legacyTermValueKey,
    withoutDiscoveryContext,
    withoutFilterField,
    type SearchContextKey,
  } from '$lib/frameleaf/search-chips';
  import type { describeFilterChips } from '$lib/frameleaf/search-filter-chips';
  import { isSmartBody, paletteSearchBody, readAllText, withArchivePreference } from '$lib/frameleaf/search-palette';
  import { searchSplit } from '$lib/frameleaf/search-results';
  import { everywhereTerms, matchReason } from '$lib/frameleaf/search-everywhere';
  import { loadPaletteCount, type PaletteCount } from '$lib/frameleaf/search-options';
  import { foundInOf } from '$lib/frameleaf/search-picks';
  import { requestFilterPanel, SEARCH_SHORTCUT_EVENT } from '$lib/frameleaf/search-shortcuts';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import type { TimelineAsset } from '$lib/managers/timeline-manager/types';
  import { Route } from '$lib/route';
  import { mediaQueryManager } from '$lib/stores/media-query-manager.svelte';
  import { lang, locale } from '$lib/stores/preferences.store';
  import { SlideshowState, slideshowStore } from '$lib/stores/slideshow.store';
  import { handlePromiseError } from '$lib/utils';
  import { navigateToAsset } from '$lib/utils/asset-utils';
  import { parseUtcDate } from '$lib/utils/date-time';
  import { handleError } from '$lib/utils/handle-error';
  import { isAlbumsRoute, isPeopleRoute } from '$lib/utils/navigation';
  import { toTimelineAsset } from '$lib/utils/timeline-util';

  type CombinedSearchTerms = MetadataSearchDto & Pick<SmartSearchDto, 'query' | 'queryAssetId'>;

  const ASK_PARAM = 'ask';
  const LOADING_TILE_SLOTS = Array.from({ length: 18 }, (_, idx) => idx);
  const ALL_TEXT_CHIP_FIELDS = new Set(['or', 'text']);
  const INLINE_TABS_MIN_WIDTH = 960;

  const SORT_ORDER_MAP: Partial<Record<LibrarySort, { field: SearchOrderField; direction: AssetOrder }>> = {
    'captured-desc': { field: SearchOrderField.FileCreatedAt, direction: AssetOrder.Desc },
    'captured-asc': { field: SearchOrderField.FileCreatedAt, direction: AssetOrder.Asc },
    rating: { field: SearchOrderField.Rating, direction: AssetOrder.Desc },
  };
  const SUPPORTED_SORTS = Object.keys(SORT_ORDER_MAP) as LibrarySort[];

  const triggerPalette = () => dispatchEvent(new CustomEvent(SEARCH_SHORTCUT_EVENT));

  const session = new LibrarySearchSession();
  let scrollEpoch = 0;

  onDestroy(() => {
    scrollEpoch += 1;
    session.destroy();
  });

  let returnHref = $state<string>(Route.explore());
  let askInput = $state('');
  let askDisabledByServer = $state(false);
  let askError = $state(false);
  let assistantDisabledByServer = $state(false);
  let classicOverride = $state<boolean | undefined>(page.url.searchParams.has('assistant') ? false : undefined);
  let cloudConsentOverride = $state<boolean | undefined>();
  let cloudConsentBusy = $state(false);
  let initialLoadFailed = $state(false);
  let saveDialogOpen = $state(false);
  let actionsSheetOpen = $state(false);
  let resolvedEntitySegments = $state<string[]>([]);
  let entityNameCache = $state<Record<string, string | null>>({});
  let personNameEpoch = $state(0);
  let chipDescriber = $state<typeof describeFilterChips>();
  let inspectorVisible = $state(untrack(() => librarySession.layout === 'work' && mediaQueryManager.wideInspector));
  let viewportWidth = $state(0);
  let resultsWidth = $state(0);
  let paginationWidth = $state(0);
  let videoMomentCount = $state<number | undefined>(0);

  let scrollContainer: HTMLElement | undefined;
  let savedScrollTop = 0;
  let classicSaveQueue: Promise<void> = Promise.resolve();
  let syncedUrlQuestion: string | undefined;
  let trackedInspectorLayout: string | undefined;
  let pendingWorkAssetId: string | undefined;

  function trackScrollPosition(node: HTMLElement) {
    scrollContainer = node;
    const handleScroll = () => {
      if (!assetViewerManager.isViewing) {
        savedScrollTop = node.scrollTop;
      }
    };
    node.addEventListener('scroll', handleScroll, { passive: true });
    return {
      destroy: () => {
        node.removeEventListener('scroll', handleScroll);
        scrollContainer = undefined;
      },
    };
  }

  const assets = $derived(session.assets);
  const loading = $derived(session.loading);
  const askResult = $derived(session.askResponse);
  const assistantResult = $derived(session.assistantResponse);
  const activeTheme = $derived(themeManager.value === UiTheme.Dark ? 'dark' : 'light');
  const moreResultsAvailable = $derived(session.nextPage !== null || session.nextCursor !== null);

  const rawQueryParam = $derived(page.url.searchParams.get(QueryParameter.QUERY));
  const rawDiscoveryParam = $derived(page.url.searchParams.get(DISCOVERY_QUERY_PARAMETER));
  const rawAskParam = $derived(page.url.searchParams.get(ASK_PARAM) ?? '');
  const visualSearchActive = $derived(featureFlagsManager.value.smartSearch);

  const parsedLocation = $derived(readSearchParameters(rawDiscoveryParam, rawQueryParam));
  const discovery = $derived<DiscoveryQuery | undefined>(
    parsedLocation.kind === 'discovery' && !isEmptyDiscoverySearch(parsedLocation.query)
      ? parsedLocation.query
      : // 2.0 shows an older link's search as labels too, unless a part of it cannot be one.
        look.isV2 && parsedLocation.kind === 'legacy' && parsedLocation.migration.unsupported.length === 0
        ? parsedLocation.migration.query
        : undefined,
  );
  const terms = $derived<CombinedSearchTerms>(
    discovery
      ? toSearchDto(discovery)
      : parsedLocation.kind === 'legacy'
        ? (parsedLocation.terms as CombinedSearchTerms)
        : {},
  );
  const hasStructuredOrLegacyQuery = $derived(discovery !== undefined || Object.keys(terms).length > 0);

  const askFeatureAvailable = $derived(featureFlagsManager.value.search && featureFlagsManager.value.smartSearch);
  const askUsable = $derived(askFeatureAvailable && featureFlagsManager.value.askSearch && !askDisabledByServer);
  const askProblemState = $derived<SearchAskProblem | undefined>(
    askUsable ? (askError ? 'failed' : undefined) : 'disabled',
  );

  const preferClassic = $derived(classicOverride ?? authManager.preferences?.search?.classic);
  const assistantCloudConsent = $derived(
    cloudConsentOverride ?? (authManager.authenticated ? authManager.preferences.search?.cloudConsent : false) ?? false,
  );
  const assistantAvailable = $derived(
    featureFlagsManager.value.search && featureFlagsManager.value.assistant && !assistantDisabledByServer,
  );
  const assistantModeActive = $derived(assistantAvailable && !preferClassic);
  const askBusy = $derived(!hasStructuredOrLegacyQuery && session.loading);

  async function allowCloudAssistant() {
    if (cloudConsentBusy) {
      return;
    }
    cloudConsentBusy = true;
    const sessionStillCurrent = authManager.captureSession();
    try {
      const updated = await updateMyPreferences({ userPreferencesUpdateDto: { search: { cloudConsent: true } } });
      if (sessionStillCurrent()) {
        authManager.setPreferences(updated);
      }
      cloudConsentOverride = true;
      retryAskQuery();
    } catch (error) {
      handleError(error, $t('frameleaf_assistant_cloud_consent_failed'));
    } finally {
      cloudConsentBusy = false;
    }
  }

  function updateClassicPreference(useClassic: boolean) {
    if (useClassic && currentSearchSpec?.kind === 'assistant') {
      void session.reportSwitchBack();
    }
    classicOverride = useClassic;
    const sessionStillCurrent = authManager.captureSession();
    classicSaveQueue = classicSaveQueue.then(async () => {
      try {
        const updated = await updateMyPreferences({ userPreferencesUpdateDto: { search: { classic: useClassic } } });
        if (sessionStillCurrent()) {
          authManager.setPreferences(updated);
        }
      } catch (error) {
        handleError(error, $t('frameleaf_assistant_switch_failed'));
      }
    });
    return classicSaveQueue;
  }

  onMount(() => {
    if (
      !hasStructuredOrLegacyQuery &&
      !askFeatureAvailable &&
      !assistantModeActive &&
      parsedLocation.kind !== 'rejected'
    ) {
      void tick().then(triggerPalette);
    }
  });

  const activeSort = $derived<LibrarySort>(
    SUPPORTED_SORTS.includes(librarySession.state.sort) ? librarySession.state.sort : 'captured-desc',
  );
  const includeArchivedPref = $derived(authManager.authenticated && authManager.preferences.search?.includeArchived);

  /** 2.0 looks for words everywhere, or in the one place Found In names (FL-2484). */
  const everywhere = $derived(look.isV2 && discovery ? everywhereTerms(discovery, !!includeArchivedPref) : null);

  const currentSearchSpec = $derived.by((): LibrarySearchQuery | null => {
    if (everywhere) {
      return { kind: 'everywhere', terms: everywhere };
    }
    if (discovery?.mode === 'speech') {
      return null;
    }
    if (hasStructuredOrLegacyQuery) {
      const payload = discovery
        ? structuredSearchRequest(withArchivePreference(toSearchDto(discovery), includeArchivedPref), null)
        : terms.filter !== undefined || terms.orderBy !== undefined || terms.cursor !== undefined
          ? structuredSearchRequest(withArchivePreference(terms, includeArchivedPref), null)
          : terms;

      const isSmart = 'query' in payload || 'queryAssetId' in payload;
      const orderedPayload =
        !isSmart && 'filter' in payload ? { ...payload, orderBy: SORT_ORDER_MAP[activeSort] } : payload;
      return { kind: isSmart ? 'smart' : 'metadata', terms: orderedPayload };
    }

    const question = rawAskParam.trim();
    if (question && assistantModeActive) {
      return { kind: 'assistant', query: question };
    }
    return question && askUsable ? { kind: 'ask', query: question } : null;
  });

  const serializedSearchSpec = $derived(JSON.stringify(currentSearchSpec));

  $effect(() => {
    const specKey = serializedSearchSpec;
    void (currentSearchSpec?.kind === 'smart' && visualSearchActive);

    untrack(() => {
      const parsed = JSON.parse(specKey) as LibrarySearchQuery | null;
      session.reset(parsed);
      askError = false;
      initialLoadFailed = false;
      if ((parsed?.kind === 'ask' || parsed?.kind === 'assistant') && parsed.query !== syncedUrlQuestion) {
        askInput = parsed.query;
      }
      syncedUrlQuestion = parsed?.kind === 'ask' || parsed?.kind === 'assistant' ? parsed.query : undefined;
      handlePromiseError(loadNextPage());
    });
  });

  afterNavigate(({ from }) => {
    const restoreToken = ++scrollEpoch;
    if (from?.url && from.route.id !== page.route.id) {
      returnHref = from.url.href;
    }

    const sourceRoute = from?.route?.id;
    if (isPeopleRoute(sourceRoute)) {
      returnHref = Route.photos();
    }
    if (isAlbumsRoute(sourceRoute)) {
      returnHref = Route.explore();
    }

    tick()
      .then(() => {
        if (restoreToken === scrollEpoch) {
          scrollContainer?.scrollTo(0, savedScrollTop);
        }
      })
      .catch(() => {});
  });

  /** The number for a search by filters is read once, so what leaves the results comes off it here. */
  const handleAssetsRemoved = (assetIds: string[]) => {
    const before = session.assets.length;
    session.removeAssets(assetIds);
    const removed = before - session.assets.length;
    if (removed === 0) {
      return;
    }
    if (filterOnlyCount) {
      filterOnlyCount = { ...filterOnlyCount, total: Math.max(0, filterOnlyCount.total - removed) };
    } else {
      // The number on its way may still count them.
      countAgain++;
    }
  };
  const selectLoadedResults = () => librarySession.selectAll(assets.map((item) => item.id));
  const timelineItems = $derived(assets.map((item) => toTimelineAsset(item)));
  const relevanceSplit = $derived(searchSplit(timelineItems, session.closeMatches));

  const downloadLabelText = $derived.by(() => {
    const askedText = askResult ? askInput.trim() : '';
    if (askedText) {
      return askedText;
    }
    const freeText = typeof terms.query === 'string' ? terms.query.trim() : '';
    if (freeText) {
      return freeText;
    }
    const candidateFields: (keyof CombinedSearchTerms)[] = [
      'originalFileName',
      'city',
      'country',
      'state',
      'make',
      'model',
    ];
    for (const field of candidateFields) {
      const val = terms[field];
      if (typeof val === 'string' && val.trim()) {
        return val.trim();
      }
    }
    return undefined;
  });

  function extractTargetEntityIds(
    searchTerms: CombinedSearchTerms,
    field: 'personIds' | 'petIds' | 'tagIds',
  ): string[] {
    const direct = searchTerms[field];
    if (Array.isArray(direct)) {
      return direct;
    }
    const clause = searchTerms.filter?.[field];
    return [...new Set([...(clause?.any ?? []), ...(clause?.all ?? [])])];
  }

  // FL-2283: "Moments in your videos" keeps to the same filter the grid is searched with
  const videoHitsFilter = $derived(
    currentSearchSpec && 'terms' in currentSearchSpec ? currentSearchSpec.terms.filter : undefined,
  );

  /** Moments are found by what they show or what is said in them, so looking in any other one place leaves them out. */
  const momentsWanted = $derived(
    !everywhere || !discovery || ['all', SearchMatchKind.Shows, SearchMatchKind.Spoken].includes(foundInOf(discovery)),
  );
  const singlePersonVideoFilter = $derived.by(() => {
    const ids = extractTargetEntityIds(terms, 'personIds');
    return ids.length === 1 ? ids[0] : null;
  });

  $effect(() => {
    const personIds = extractTargetEntityIds(terms, 'personIds');
    const petIds = extractTargetEntityIds(terms, 'petIds');
    const tagIds = extractTargetEntityIds(terms, 'tagIds');

    if (personIds.length === 0 && petIds.length === 0 && tagIds.length === 0) {
      resolvedEntitySegments = [];
      return;
    }

    let aborted = false;
    const formatRemainder = (remaining: number) =>
      $t('frameleaf_archive_name_and_n_more', { values: { count: remaining } });

    handlePromiseError(
      (async () => {
        const peopleParts =
          personIds.length > 0
            ? namedEntitySegments(await resolveEntityNames('person', personIds), personIds.length, formatRemainder)
            : [];
        const petParts =
          petIds.length > 0
            ? namedEntitySegments(await resolveEntityNames('pet', petIds), petIds.length, formatRemainder)
            : [];
        const tagParts =
          tagIds.length > 0
            ? namedEntitySegments(await resolveEntityNames('tag', tagIds), tagIds.length, formatRemainder)
            : [];
        if (!aborted) {
          resolvedEntitySegments = [...peopleParts, ...petParts, ...tagParts];
        }
      })(),
    );

    return () => {
      aborted = true;
    };
  });

  const chipSourceQuery = $derived<DiscoveryQuery | undefined>(
    discovery ?? (terms.filter ? { ...emptyDiscoveryQuery(), filter: terms.filter } : undefined),
  );

  $effect(() => {
    void personNameEpoch;
    const entityGroups = filterEntityIds(chipSourceQuery?.filter);
    if (entityGroups.length === 0) {
      return;
    }

    let aborted = false;
    handlePromiseError(
      (async () => {
        const pairs = await Promise.all(
          entityGroups.flatMap(({ field, kind, ids }) =>
            ids.map(async (id) => [entityNameKey(field, id), await resolveEntityName(kind, id)] as const),
          ),
        );
        if (!aborted) {
          entityNameCache = { ...entityNameCache, ...Object.fromEntries(pairs) };
        }
      })(),
    );

    return () => {
      aborted = true;
    };
  });

  const allTextSearchWords = $derived(
    discovery && !discovery.text.trim() && discovery.mode === 'text'
      ? (readAllText(discovery.filter)?.trim() ?? '')
      : '',
  );

  $effect(() => {
    if (chipSourceQuery && !chipDescriber) {
      handlePromiseError(
        import('$lib/frameleaf/search-filter-chips').then((mod) => {
          chipDescriber = mod.describeFilterChips;
        }),
      );
    }
  });

  const activeFilterChips = $derived(
    chipSourceQuery && chipDescriber
      ? chipDescriber($t, chipSourceQuery, {
          locale: $locale,
          nameFor: (field, id) => {
            const entityKind = FILTER_ENTITY_FIELDS[field];
            if (!entityKind) {
              return undefined;
            }
            const cacheKey = entityNameKey(field, id);
            if (!Object.hasOwn(entityNameCache, cacheKey)) {
              return '…';
            }
            return entityNameCache[cacheKey] ?? $t(FILTER_ENTITY_FALLBACK_KEYS[entityKind]);
          },
        }).filter((chip) => !(allTextSearchWords && ALL_TEXT_CHIP_FIELDS.has(chip.field)))
      : [],
  );

  const archiveFilename = $derived(
    brandedArchiveName($t('frameleaf_archive_name_search'), [downloadLabelText, ...resolvedEntitySegments], {
      withDate: true,
    }),
  );

  const handleAssetUpdated = (asset: AssetResponseDto) => {
    session.replaceAsset(asset);
  };

  // eslint-disable-next-line svelte/valid-prop-names-in-kit-pages
  export const loadNextPage = async () => {
    const isConversational = currentSearchSpec?.kind === 'ask' || currentSearchSpec?.kind === 'assistant';
    const isAssistant = currentSearchSpec?.kind === 'assistant';
    try {
      await session.loadNextPage({
        language: $lang,
        smartSearch: visualSearchActive,
        allowCloud: assistantCloudConsent,
        isCurrent: authManager.captureSession(),
      });
    } catch (error) {
      if (!isConversational) {
        if (assets.length === 0) {
          initialLoadFailed = true;
        } else {
          handleError(error, $t('loading_search_results_failed'));
        }
        return;
      }

      if (isAssistant && isHttpError(error) && error.status === 400 && /turned off/i.test(error.data?.message ?? '')) {
        assistantDisabledByServer = true;
        return;
      }
      if (isHttpError(error) && error.status === 400 && /not enabled/i.test(error.data?.message ?? '')) {
        askDisabledByServer = true;
        return;
      }
      askError = true;
    }
  };

  function retryCurrentSearch() {
    initialLoadFailed = false;
    session.reset(JSON.parse(serializedSearchSpec) as LibrarySearchQuery | null);
    handlePromiseError(loadNextPage());
  }

  function resetToLibrary() {
    librarySession.clearSelection();
    void goto(Route.photos());
  }

  const headingQuery = $derived(
    discovery
      ? discovery.mode === 'speech'
        ? ''
        : discovery.text.trim() || allTextSearchWords
      : typeof terms.query === 'string'
        ? terms.query.trim()
        : '',
  );

  const activeContextChips = $derived(
    discovery ? discoveryContextChips(discovery).filter((chip) => !(headingQuery && chip.key === 'text')) : [],
  );

  const fallbackTextChipLabel = $derived(
    (session.textFallback || allTextSearchWords) && headingQuery
      ? `${$t('frameleaf_search_mode_all_text')}: ${headingQuery}`
      : '',
  );

  function typedKeys<T extends object>(record: T): (keyof T)[] {
    return Object.keys(record) as (keyof T)[];
  }

  const legacyFilterKeys = $derived(
    discovery ? [] : typedKeys(terms).filter((key) => key !== 'filter' && !(headingQuery && key === 'query')),
  );

  function removeQueryText() {
    if (discovery) {
      let updated = withoutDiscoveryContext(discovery, 'text');
      if (allTextSearchWords) {
        updated = withoutDiscoveryFilter(withoutDiscoveryFilter(updated, 'or'), 'text');
      }
      if (isEmptyDiscoverySearch(updated)) {
        resetToLibrary();
        return;
      }
      librarySession.clearSelection();
      void goto(discoveryUrl(updated));
      return;
    }

    const updatedTerms = { ...terms };
    delete updatedTerms.query;
    if (Object.keys(updatedTerms).length === 0) {
      resetToLibrary();
      return;
    }
    librarySession.clearSelection();
    void goto(Route.search(updatedTerms));
  }

  const activeFilterBadgeCount = $derived(
    activeFilterChips.length +
      (discovery
        ? discoveryContextChips(discovery).filter((chip) => chip.key !== 'text').length
        : typedKeys(terms).filter((key) => key !== 'filter' && key !== 'query').length),
  );

  const isRelevanceRanked = $derived(currentSearchSpec?.kind === 'smart' || !!everywhere);
  /** 2.0's own head over the results; a search it cannot show as labels keeps the classic one. */
  const look2 = $derived(discovery ? look.shell : undefined);
  const everyday = $derived(!!look2 && !look.isAdvanced);
  const isListView = $derived(
    (everyday || librarySession.layout !== 'timeline') && librarySession.state.view === 'list',
  );
  let picking = $state(false);
  let filterSection = $state<DiscoveryFilterSection>();
  let filterOnlyCount = $state.raw<PaletteCount | null>(null);
  let countFailed = $state(false);
  let countAgain = $state(0);

  // How many match, before every page of them is loaded.
  $effect(() => {
    void countAgain;
    filterOnlyCount = null;
    countFailed = false;
    if (!look.isV2 || !discovery || everywhere || discovery.mode === 'speech') {
      return;
    }
    const body = paletteSearchBody(discovery, !!includeArchivedPref);
    const controller = new AbortController();
    loadPaletteCount(body, visualSearchActive && isSmartBody(body), controller.signal)
      .then((count) => !controller.signal.aborted && (filterOnlyCount = count))
      .catch(() => {
        if (!controller.signal.aborted) {
          countFailed = true;
        }
      });
    return () => controller.abort();
  });
  const look2Count = $derived<PaletteCount | null>(
    everywhere
      ? session.count === null
        ? null
        : { total: session.count, capped: session.countCapped }
      : (filterOnlyCount ??
          (countFailed && assets.length > 0
            ? { total: assets.length, capped: moreResultsAvailable }
            : moreResultsAvailable || loading || initialLoadFailed
              ? null
              : { total: assets.length, capped: false })),
  );

  const openQuery = (query: DiscoveryQuery, replaceState = false) => {
    librarySession.clearSelection();
    if (isEmptyDiscoverySearch(query)) {
      resetToLibrary();
      return;
    }
    void goto(discoveryUrl(query), { replaceState, reset: false });
  };
  const chooseLayout = (layout: typeof librarySession.layout | 'list') => {
    if (layout === 'list' || everyday) {
      if (everyday) {
        librarySession.patchView({ view: layout === 'list' ? 'list' : 'grid' });
      } else {
        switchViewMode('list');
      }
      return;
    }
    librarySession.patchView({ view: 'grid' });
    showLibraryLayout(librarySession, layout);
  };
  const reasonFor = (id: string) =>
    discovery ? matchReason($t, session.matches.get(id) ?? [], foundInOf(discovery)) : '';

  function switchViewMode(view: 'grid' | 'list') {
    if (view === 'list' && librarySession.layout === 'timeline') {
      showLibraryLayout(librarySession, 'browse');
    }
    librarySession.patchView({ view });
  }

  const inspectorSupported = $derived(!mediaQueryManager.maxMd);

  $effect(() => {
    const currentLayout = librarySession.layout;
    if (trackedInspectorLayout !== undefined && currentLayout !== trackedInspectorLayout) {
      inspectorVisible = currentLayout === 'work' && untrack(() => mediaQueryManager.wideInspector);
    }
    trackedInspectorLayout = currentLayout;
  });

  const inspectorShown = $derived(
    inspectorSupported &&
      !everyday &&
      !filterSection &&
      inspectorVisible &&
      hasStructuredOrLegacyQuery &&
      timelineItems.length > 0,
  );

  const activeInspectorAsset = $derived.by(() => {
    const focusId = librarySession.selection.at(-1) ?? librarySession.session.scrollAnchor;
    return (focusId ? timelineItems.find((item) => item.id === focusId) : undefined) ?? timelineItems[0] ?? null;
  });

  function handleResultOpen(asset: TimelineAsset) {
    if (librarySession.layout === 'work' && inspectorShown && pendingWorkAssetId !== asset.id) {
      pendingWorkAssetId = asset.id;
      librarySession.setScrollAnchor(asset.id);
      return;
    }
    void navigateToAsset(asset);
  }

  const inlineLayoutTabs = $derived(
    (inspectorShown && resultsWidth ? resultsWidth : viewportWidth) >= INLINE_TABS_MIN_WIDTH,
  );

  const paginationSkeletonGrid = $derived.by(() => {
    const size = libraryGridPreferences.thumbnailSize;
    const compact = mediaQueryManager.maxMd;
    const gridCfg =
      librarySession.layout === 'timeline'
        ? {
            minCellWidth: timelineRowHeight(compact ? 100 : 235, size),
            aspect: 1,
            gap: compact ? 8 : 12,
            captionHeight: 0,
          }
        : cellGridOptions(librarySession.layout, size, libraryGridPreferences.phone);
    return { columns: cellGrid(1, paginationWidth, gridCfg).columns, aspect: String(gridCfg.aspect) };
  });

  const draftFilterFields = $derived(['text', ...activeFilterFields(librarySession.query)]);

  async function launchSlideshow() {
    const firstItem = timelineItems[0];
    if (!firstItem) {
      return;
    }
    await navigateToAsset(firstItem);
    slideshowStore.slideshowState.set(SlideshowState.PlaySlideshow);
  }

  const expandedScopeQuery = $derived.by((): DiscoveryQuery | undefined => {
    if (!discovery) {
      return undefined;
    }
    if (discovery.spaceId) {
      return withoutDiscoveryContext(discovery, 'spaceId');
    }
    return discovery.filter.albumIds ? withoutDiscoveryFilter(discovery, 'albumIds') : undefined;
  });

  const textOnlyQuery = $derived(
    discovery?.text.trim() && activeFilterChips.length > 0
      ? { ...discovery, filter: {}, imageEnrichment: undefined }
      : undefined,
  );

  const isEmptyResultState = $derived(
    hasStructuredOrLegacyQuery && discovery?.mode !== 'speech' && !loading && !initialLoadFailed && assets.length === 0,
  );

  const hasActiveFilters = $derived(activeContextChips.length + activeFilterChips.length + legacyFilterKeys.length > 0);

  const emptyScopeSentence = $derived.by(() => {
    if (!headingQuery) {
      return '';
    }
    if (session.textFallback || allTextSearchWords) {
      return $t('frameleaf_search_empty_all_text', { values: { query: headingQuery } });
    }
    if (everywhere) {
      return '';
    }
    if (isRelevanceRanked) {
      return $t('frameleaf_search_empty_meaning', { values: { query: headingQuery } });
    }
    return discovery?.mode === 'text' && !discovery.textField
      ? $t('frameleaf_search_empty_file_name', { values: { query: headingQuery } })
      : '';
  });

  const emptySuggestionSentence = $derived(
    headingQuery
      ? hasActiveFilters
        ? $t('frameleaf_search_empty_fewer_words_or_filters')
        : emptyScopeSentence && !/\s/.test(headingQuery)
          ? ''
          : $t('frameleaf_search_empty_fewer_words')
      : $t('frameleaf_library_empty_filtered_message'),
  );

  const combinedEmptyMessage = $derived([emptyScopeSentence, emptySuggestionSentence].filter(Boolean).join(' '));

  const visualSearchOffHint = $derived(
    !look2 && Boolean(headingQuery) && !visualSearchActive && !session.textFallback && discovery?.mode !== 'speech',
  );

  const videoMomentsPending = $derived(
    momentsWanted && videoMomentCount === undefined && typeof terms.query === 'string' && Boolean(terms.query.trim()),
  );

  const clearAllAction = $derived({ label: $t('frameleaf_library_empty_filtered_clear'), onClick: resetToLibrary });

  const broadenAction = $derived(
    expandedScopeQuery
      ? {
          label: $t('frameleaf_search_results_entire_library'),
          onClick: () => void goto(routeForDiscovery(expandedScopeQuery)),
        }
      : textOnlyQuery
        ? {
            label: $t('frameleaf_search_results_remove_filters'),
            onClick: () => void goto(routeForDiscovery(textOnlyQuery)),
          }
        : undefined,
  );

  function retryAskQuery() {
    const trimmed = rawAskParam.trim();
    if (!trimmed) {
      return;
    }
    askError = false;
    session.reset({ kind: assistantModeActive ? 'assistant' : 'ask', query: trimmed });
    handlePromiseError(loadNextPage());
  }

  function formatSearchDate(isoDate: string) {
    return formatLuxon(
      parseUtcDate(isoDate).startOf('day'),
      { year: 'numeric', month: 'long', day: 'numeric' },
      $locale,
    );
  }

  function labelForSearchKey(key: keyof CombinedSearchTerms): string {
    const labels: Partial<Record<keyof CombinedSearchTerms, string>> = {
      takenAfter: $t('start_date'),
      takenBefore: $t('end_date'),
      visibility: $t('in_archive'),
      isFavorite: $t('favorite'),
      isNotInAlbum: $t('not_in_any_album'),
      type: $t('media_type'),
      query: $t('search'),
      city: $t('city'),
      country: $t('country'),
      state: $t('state'),
      make: $t('camera_brand'),
      model: $t('camera_model'),
      lensModel: $t('lens_model'),
      personIds: $t('people'),
      petIds: $t('frameleaf_pets_title'),
      tagIds: $t('tags'),
      originalFileName: $t('file_name_text'),
      originalPath: $t('full_path_or_folder'),
      description: $t('description'),
      queryAssetId: $t('frameleaf_search_bridge_similar_photo'),
      ocr: $t('frameleaf_search_mode_ocr'),
      imageEnrichment: $t('frameleaf_search_enrichment'),
    };
    return labels[key] || key;
  }

  function labelForEnrichmentFilter(value: string) {
    switch (value) {
      case ImageEnrichmentFilter.Nsfw: {
        return $t('image_enrichment_filter_nsfw');
      }
      case ImageEnrichmentFilter.NsfwReview: {
        return $t('image_enrichment_filter_nsfw_review');
      }
      case ImageEnrichmentFilter.NsfwReviewed: {
        return $t('image_enrichment_filter_nsfw_reviewed');
      }
      case ImageEnrichmentFilter.NsfwOverridden: {
        return $t('image_enrichment_filter_nsfw_overridden');
      }
      case ImageEnrichmentFilter.ImageDescriptionFailed: {
        return $t('image_enrichment_filter_description_failed');
      }
      case ImageEnrichmentFilter.NsfwDetectionFailed: {
        return $t('image_enrichment_filter_nsfw_failed');
      }
      case ImageEnrichmentFilter.MissingImageDescription: {
        return $t('image_enrichment_filter_missing_description');
      }
      case ImageEnrichmentFilter.MissingNsfwDetection: {
        return $t('image_enrichment_filter_missing_nsfw');
      }
      default: {
        return value;
      }
    }
  }

  async function resolvePersonLabels(ids: string[]) {
    await Promise.resolve();
    const names = await resolveEntityNames('person', ids);
    return names.map((name) => name ?? $t('no_name')).join(', ');
  }

  async function resolvePetLabels(ids: string[]) {
    await Promise.resolve();
    const names = await resolveEntityNames('pet', ids);
    return names.map((name) => name ?? $t('frameleaf_pets_unnamed')).join(', ');
  }

  async function resolveTagLabels(ids: string[] | null) {
    if (ids === null) {
      return $t('untagged');
    }
    await Promise.resolve();
    const names = await resolveEntityNames('tag', ids);
    return names.map((name) => name ?? $t('tags')).join(', ');
  }

  function invalidatePersonNames(ids: string[]) {
    forgetEntityNames('person', ids);
    personNameEpoch += 1;
  }

  const handlePersonUpdated = ({ id }: { id: string }) => invalidatePersonNames([id]);
  const handlePersonFacesChanged = ({ removedPersonIds = [] }: { removedPersonIds?: string[] }) => {
    if (removedPersonIds.length > 0) {
      invalidatePersonNames(removedPersonIds);
    }
  };

  const handleAlbumAssetsAdded = ({ assetIds }: { assetIds: string[] }) => {
    librarySession.clearSelection();
    if (terms.isNotInAlbum || terms.filter?.hasAlbums?.eq === false) {
      handleAssetsRemoved(assetIds);
    }
  };

  function routeForDiscovery(query: DiscoveryQuery) {
    return isEmptyDiscoverySearch(query) ? Route.search() : discoveryUrl(query);
  }

  function dropLegacyFilter(key: keyof CombinedSearchTerms) {
    const next = { ...terms };
    delete next[key];
    librarySession.clearSelection();
    void goto(Route.search(next));
  }

  function dropStructuredFilter(field: string) {
    librarySession.clearSelection();
    if (discovery) {
      void goto(routeForDiscovery(withoutDiscoveryFilter(discovery, field)));
      return;
    }
    void goto(Route.search(withoutFilterField(terms, field)));
  }

  function dropContextFilter(key: SearchContextKey) {
    if (!discovery) {
      return;
    }
    librarySession.clearSelection();
    void goto(routeForDiscovery(withoutDiscoveryContext(discovery, key)));
  }

  async function submitAskUrl(question: string) {
    const trimmed = question.trim();
    if (!trimmed || askBusy) {
      return;
    }

    const nextUrl = new URL(page.url.href);
    nextUrl.searchParams.delete(QueryParameter.QUERY);
    nextUrl.searchParams.delete(DISCOVERY_QUERY_PARAMETER);
    nextUrl.searchParams.set(ASK_PARAM, trimmed);

    if (nextUrl.href === page.url.href) {
      session.reset({ kind: assistantModeActive ? 'assistant' : 'ask', query: trimmed });
      await loadNextPage();
      return;
    }

    await goto(nextUrl, { reset: false });
  }
</script>

<OnEvents
  onAlbumAddAssets={handleAlbumAssetsAdded}
  onPersonUpdate={handlePersonUpdated}
  onPersonFacesChange={handlePersonFacesChanged}
/>

{#snippet moreResultsSkeleton(listMode: boolean)}
  {#if loading}
    <div class="frameleaf search-more" data-theme={activeTheme} bind:clientWidth={paginationWidth}>
      {#if listMode}
        <ListSkeleton rows={3} />
      {:else}
        <GridSkeleton
          tiles={paginationSkeletonGrid.columns}
          columns={paginationSkeletonGrid.columns}
          aspect={paginationSkeletonGrid.aspect}
        />
      {/if}
    </div>
  {/if}
{/snippet}

{#snippet bestMatchHeader()}
  <h2 class="search-section">{$t('frameleaf_search_results_best')} <small>{relevanceSplit?.best.length}</small></h2>
{/snippet}

{#snippet looserMatchHeader()}
  <h2 class="search-section">
    {$t('frameleaf_search_results_more')}
    <small>{$t('frameleaf_search_results_looser', { values: { count: relevanceSplit?.rest.length ?? 0 } })}</small>
  </h2>
{/snippet}

{#snippet inlineTabs()}
  <LibraryLayoutSwitch session={librarySession} />
{/snippet}

{#snippet whyFound(asset: TimelineAsset)}
  {@const reason = reasonFor(asset.id)}
  {#if reason}<span class="fl2-why" title={reason} data-testid="search-reason">{reason}</span>{/if}
{/snippet}

{#snippet partialCountBadge()}
  <p class="search-count" role="status">
    {$t('frameleaf_search_results_count', { values: { count: assets.length, more: 'yes' } })}
  </p>
{/snippet}

<UserPageLayout use={[trackScrollPosition]}>
  <div
    class="search-page"
    class:fl2-search-page={look2}
    class:has-filters={look2 && filterSection}
    class:has-info={look2 && inspectorShown && assets.length > 0 && discovery?.mode !== 'speech'}
    bind:clientWidth={viewportWidth}
  >
    {#if look2 && discovery}
      <look2.SearchHead
        query={discovery}
        {everyday}
        words={!!everywhere}
        kinds={session.kinds}
        count={look2Count}
        loaded={discovery.mode === 'speech' ? 0 : timelineItems.length}
        sorts={isRelevanceRanked || discovery.mode === 'speech' ? undefined : SUPPORTED_SORTS}
        sort={activeSort}
        onSort={(sort) => librarySession.patchView({ sort })}
        layout={isListView ? 'list' : librarySession.layout}
        onLayout={chooseLayout}
        selecting={picking}
        onSelecting={(on) => {
          picking = on;
          if (!on) {
            librarySession.clearSelection();
          }
        }}
        onSelectAll={selectLoadedResults}
        onSlideshow={() => handlePromiseError(launchSlideshow())}
        inspector={inspectorSupported ? inspectorVisible : undefined}
        onInspector={() => (inspectorVisible = !inspectorVisible)}
        onSave={discovery.mode === 'speech' ? undefined : () => (saveDialogOpen = true)}
        filtersOpen={!!filterSection}
        onFilters={(section) => (filterSection = section ?? (filterSection ? undefined : 'people'))}
        onQuery={(query) => openQuery(query)}
      />
    {:else if hasStructuredOrLegacyQuery}
      <header class="search-head">
        {#if headingQuery}
          <h1 class="search-title">{$t('frameleaf_search_results_for', { values: { query: headingQuery } })}</h1>
          <button type="button" class="search-clear-text" onclick={removeQueryText}>
            {$t('frameleaf_search_results_clear')}
          </button>
        {:else}
          <h1 class="search-title">{$t('library')}</h1>
        {/if}
      </header>

      {#if !isEmptyResultState && !inlineLayoutTabs}
        <div class="frameleaf search-layouts" data-theme={activeTheme}>
          <p class="search-layout-hint">{$t(LAYOUT_HINTS[librarySession.layout])}</p>
          <LibraryLayoutSwitch session={librarySession} />
        </div>
      {/if}

      {#if activeContextChips.length + activeFilterChips.length + legacyFilterKeys.length > 0 || fallbackTextChipLabel}
        <section
          id="search-chips"
          class="frameleaf search-chips"
          data-theme={activeTheme}
          aria-label={$t('frameleaf_search_active_filters')}
        >
          <div class="search-chip-list">
            {#if fallbackTextChipLabel}
              <FilterChip
                label={fallbackTextChipLabel}
                removeLabel={$t('frameleaf_search_remove_filter', { values: { filter: fallbackTextChipLabel } })}
                onRemove={removeQueryText}
              />
            {/if}

            {#if discovery}
              {#each activeContextChips as chip (chip.key)}
                {@const chipText =
                  chip.key === 'text' && discovery.mode !== 'speech' && chip.value
                    ? chip.value
                    : chip.value
                      ? `${$t(chip.labelKey)}: ${chip.value}`
                      : $t(chip.labelKey)}
                <FilterChip
                  label={chipText}
                  icon={chip.key === 'text' ? mdiMagnify : undefined}
                  removeLabel={$t('frameleaf_search_remove_filter', { values: { filter: chipText } })}
                  onRemove={() => dropContextFilter(chip.key)}
                />
              {/each}
            {/if}

            {#each activeFilterChips as chip (chip.field)}
              <FilterChip
                label={chip.label}
                removeLabel={$t('frameleaf_search_remove_filter', { values: { filter: chip.label } })}
                onRemove={() => dropStructuredFilter(chip.field)}
                onOpen={discovery ? () => requestFilterPanel(filterSectionForField(chip.field)) : undefined}
              />
            {/each}

            {#if !discovery}
              {#each legacyFilterKeys as key (key)}
                {@const val = terms[key]}
                {@const fieldLabel = labelForSearchKey(key)}
                {@const valueKey = legacyTermValueKey(key, val)}
                <SearchChip
                  removeLabel={$t('frameleaf_search_remove_filter', { values: { filter: fieldLabel } })}
                  onRemove={() => dropLegacyFilter(key)}
                >
                  {fieldLabel}{#if val !== true && key !== 'queryAssetId'}:
                    {#if valueKey}
                      {$t(valueKey)}
                    {:else if (key === 'takenAfter' || key === 'takenBefore') && typeof val === 'string'}
                      {formatSearchDate(val)}
                    {:else if key === 'personIds' && Array.isArray(val)}
                      {#key personNameEpoch}
                        {#await resolvePersonLabels(val) then personLabel}
                          {personLabel}
                        {/await}
                      {/key}
                    {:else if key === 'petIds' && Array.isArray(val)}
                      {#await resolvePetLabels(val) then petLabel}
                        {petLabel}
                      {/await}
                    {:else if key === 'tagIds' && (Array.isArray(val) || val === null)}
                      {#await resolveTagLabels(val) then tagLabel}
                        {tagLabel}
                      {/await}
                    {:else if key === 'rating'}
                      {$t('rating_count', { values: { count: val ?? 0 } })}
                    {:else if key === 'imageEnrichment' && typeof val === 'string'}
                      {labelForEnrichmentFilter(val)}
                    {:else if val === null || val === ''}
                      {$t('unknown')}
                    {:else}
                      {val}
                    {/if}
                  {/if}
                </SearchChip>
              {/each}
            {/if}
          </div>

          <button type="button" class="search-clear" onclick={resetToLibrary}>{$t('clear_all')}</button>
        </section>
      {/if}

      {#if !isEmptyResultState}
        <div class="frameleaf search-toolbar" data-theme={activeTheme}>
          <ResultsToolbar
            session={librarySession}
            activeCount={activeFilterBadgeCount}
            unappliedFields={draftFilterFields}
            onOpenFilterPanel={(section) => requestFilterPanel(section)}
            onSlideshow={discovery?.mode === 'speech' || timelineItems.length === 0
              ? undefined
              : () => handlePromiseError(launchSlideshow())}
            inspectorOpen={inspectorSupported ? inspectorVisible : undefined}
            onToggleInspector={() => (inspectorVisible = !inspectorVisible)}
            sorts={isRelevanceRanked || discovery?.mode === 'speech' ? undefined : SUPPORTED_SORTS}
            sort={activeSort}
            onSortChange={(sort) => librarySession.patchView({ sort })}
            view={isListView ? 'list' : 'grid'}
            onViewChange={switchViewMode}
            onMoreActions={() => (actionsSheetOpen = true)}
            count={moreResultsAvailable || loading || initialLoadFailed ? null : assets.length}
            leading={moreResultsAvailable && assets.length > 0 ? partialCountBadge : undefined}
            start={inlineLayoutTabs ? inlineTabs : undefined}
          >
            {#if discovery && discovery.mode !== 'speech'}
              <button type="button" class="search-tool" onclick={() => (saveDialogOpen = true)}>
                <Icon icon={mdiContentSaveOutline} size="16" aria-hidden />
                <span class="search-tool-label">{$t('frameleaf_search_save_search')}</span>
              </button>
            {/if}
          </ResultsToolbar>
        </div>
      {/if}
    {/if}

    <section id="search-content" class="search-content">
      {#if parsedLocation.kind === 'rejected'}
        <p class="mx-auto mt-24 max-w-3xl px-6 text-center text-sm text-(--fl-muted)" role="status">
          {$t(
            parsedLocation.problem === 'unsupported-version'
              ? 'frameleaf_search_bridge_link_newer'
              : 'frameleaf_search_bridge_link_damaged',
          )}
        </p>
      {/if}

      {#if hasStructuredOrLegacyQuery && session.textFallback}
        <SearchByTextNotice />
      {/if}

      {#if momentsWanted && typeof terms.query === 'string' && terms.query.trim()}
        <VideoMomentResults
          query={terms.query}
          filter={videoHitsFilter}
          {assets}
          onFound={(count) => (videoMomentCount = count)}
        />
      {/if}

      {#if momentsWanted && featureFlagsManager.value.videoUnderstanding && (singlePersonVideoFilter || (typeof terms.query === 'string' && terms.query.trim()))}
        <SearchVideoHits
          query={typeof terms.query === 'string' ? terms.query : ''}
          personId={singlePersonVideoFilter}
          filter={videoHitsFilter}
        />
      {/if}

      {#if discovery?.mode === 'speech'}
        <SpokenWordsResults query={discovery} />
      {:else if !hasStructuredOrLegacyQuery && assistantModeActive}
        <div class="mt-16 flex w-full flex-col px-4 pb-16 sm:px-6">
          <AssistantSearch
            bind:query={askInput}
            response={assistantResult}
            loading={askBusy}
            problem={askError ? 'failed' : undefined}
            {cloudConsentBusy}
            onAsk={(query) => handlePromiseError(submitAskUrl(query))}
            onRetry={retryAskQuery}
            onClassic={() => handlePromiseError(updateClassicPreference(true))}
            onAllowCloud={allowCloudAssistant}
            onOpen={(asset) => void navigateToAsset(asset)}
          />
        </div>
      {:else if !hasStructuredOrLegacyQuery && askFeatureAvailable}
        <div class="mx-auto mt-24 flex w-full max-w-5xl flex-col gap-8 px-2 sm:px-6">
          {#if assistantAvailable}
            <div class="flex justify-end">
              <AssistantModeSwitch
                classic
                onChange={(classic) => handlePromiseError(updateClassicPreference(classic))}
              />
            </div>
          {/if}
          <SearchAsk
            bind:query={askInput}
            response={askResult}
            loading={askBusy}
            problem={askProblemState}
            matches={assets.length}
            onAsk={(query) => handlePromiseError(submitAskUrl(query))}
            onRetry={retryAskQuery}
          />

          {#if askResult && assets.length > 0}
            <ResultsView
              assets={timelineItems}
              downloadFileName={archiveFilename}
              onEndReached={() => void loadNextPage()}
              onRemoved={handleAssetsRemoved}
              onSelectAll={selectLoadedResults}
              onOpen={(asset) => void navigateToAsset(asset)}
            />
            {@render moreResultsSkeleton(false)}
          {/if}
        </div>
      {:else if hasStructuredOrLegacyQuery && assets.length > 0}
        <div class="search-body">
          <div class="search-grid" class:is-flush={look2 && !isListView} bind:clientWidth={resultsWidth}>
            <ResultsView
              assets={timelineItems}
              sections={relevanceSplit
                ? [
                    { assets: relevanceSplit.best, header: bestMatchHeader },
                    { assets: relevanceSplit.rest, header: looserMatchHeader },
                  ]
                : undefined}
              layout={isListView ? 'list' : everyday ? 'timeline' : undefined}
              look2={!!look2}
              tileOverlay={everywhere ? whyFound : undefined}
              selectionMode={everyday && picking}
              downloadFileName={archiveFilename}
              onEndReached={() => void loadNextPage()}
              onRemoved={handleAssetsRemoved}
              onSelectAll={selectLoadedResults}
              onOpen={handleResultOpen}
            />
            {@render moreResultsSkeleton(isListView)}
          </div>

          {#if inspectorShown}
            <aside
              class="frameleaf search-panel"
              data-theme={activeTheme}
              aria-label={$t('frameleaf_work_inspector_title')}
            >
              <LibraryWorkInspector
                asset={activeInspectorAsset}
                selectedCount={librarySession.selection.length}
                onOpen={(asset) => void navigateToAsset(asset)}
                onClose={() => (inspectorVisible = false)}
              />
            </aside>
          {/if}
        </div>
      {:else if hasStructuredOrLegacyQuery && initialLoadFailed}
        <div class="frameleaf search-state" data-theme={activeTheme}>
          <InlineError
            title={$t('frameleaf_search_results_failed_title')}
            message={$t('frameleaf_search_failed_hint')}
            onRetry={retryCurrentSearch}
          />
        </div>
      {:else if hasStructuredOrLegacyQuery && !loading && videoMomentsPending}
        <!-- Awaiting video moment search results before deciding empty state -->
      {:else if hasStructuredOrLegacyQuery && !loading && (videoMomentCount ?? 0) > 0 && typeof terms.query === 'string' && terms.query.trim()}
        <p class="frameleaf search-moments-only" data-theme={activeTheme} role="status">
          {$t('frameleaf_search_moments_only', { values: { query: headingQuery, count: videoMomentCount } })}
        </p>
      {:else if hasStructuredOrLegacyQuery && !loading}
        <div class="frameleaf search-state" data-theme={activeTheme}>
          <EmptyState
            icon={mdiImageSearchOutline}
            title={$t('frameleaf_library_empty_filtered_title')}
            message={combinedEmptyMessage}
            action={broadenAction ?? clearAllAction}
            secondaryAction={broadenAction ? clearAllAction : undefined}
          >
            {#if visualSearchOffHint}
              <p class="search-meaning-off" data-testid="search-meaning-off">
                {$t('frameleaf_search_meaning_off')}
                {#if authManager.authenticated && authManager.user.isAdmin}
                  <a href={commandCenterUrl('intelligence', 'smart-search')}>
                    {$t('frameleaf_cp_model_row_search_open')}
                  </a>
                {/if}
              </p>
            {/if}
          </EmptyState>
        </div>
      {:else if !hasStructuredOrLegacyQuery && !askFeatureAvailable && (assistantAvailable || parsedLocation.kind !== 'rejected')}
        <div class="frameleaf search-state" data-theme={activeTheme}>
          {#if assistantAvailable}
            <AssistantModeSwitch classic onChange={(classic) => handlePromiseError(updateClassicPreference(classic))} />
          {/if}
          {#if parsedLocation.kind !== 'rejected'}
            <EmptyState
              icon={mdiMagnify}
              title={$t('frameleaf_search_title')}
              message={$t('frameleaf_search_results_start_body')}
              action={{ label: $t('search'), icon: mdiMagnify, onClick: triggerPalette }}
            />
          {/if}
        </div>
      {/if}

      {#if loading && hasStructuredOrLegacyQuery && assets.length === 0 && discovery?.mode !== 'speech'}
        <div class="frameleaf search-skeleton" data-theme={activeTheme} aria-busy="true">
          <span class="sr-only">{$t('loading')}</span>
          {#each LOADING_TILE_SLOTS as slot (slot)}
            <Skeleton variant="tile" />
          {/each}
        </div>
      {/if}
    </section>
  </div>

  <!-- 2.0 has the count in the title and the size in View. -->
  {#if !look2 && hasStructuredOrLegacyQuery && discovery?.mode !== 'speech' && !isEmptyResultState}
    <div class="frameleaf search-status" data-theme={activeTheme}>
      <LibraryStatusBar
        count={assets.length}
        more={moreResultsAvailable}
        selected={librarySession.selection.length}
        saved
        hidden={librarySession.selection.length > 0}
      >
        {#snippet controls()}
          <ThumbnailSizeControl />
        {/snippet}
      </LibraryStatusBar>
    </div>
  {/if}
</UserPageLayout>

{#if look2 && discovery && filterSection}
  {#await import('$lib/components/frameleaf/LibraryFilterPanel.svelte') then { default: LibraryFilterPanel }}
    <Portal>
      <div class="frameleaf fl2-filter-dock" data-theme={activeTheme}>
        <LibraryFilterPanel
          query={discovery}
          countQuery={discovery}
          counted={!everywhere}
          results
          section={filterSection}
          matchingLabel={look2Count
            ? $t('frameleaf_search_results_count', {
                values: { count: look2Count.total, more: look2Count.capped ? 'yes' : 'no' },
              })
            : undefined}
          count={look2Count?.total ?? null}
          onChange={(query) => openQuery(query, true)}
          onClose={() => (filterSection = undefined)}
        />
      </div>
    </Portal>
  {/await}
{/if}

{#if actionsSheetOpen}
  <div class="frameleaf search-dialogs" data-theme={activeTheme}>
    <Dialog bind:open={actionsSheetOpen} title={$t('frameleaf_library_view_actions_title')} closeLabel={$t('close')}>
      <div class="search-action-list">
        <Button
          disabled={timelineItems.length === 0}
          onclick={() => {
            actionsSheetOpen = false;
            selectLoadedResults();
          }}
        >
          {$t('frameleaf_library_select_all_matching_count', { values: { count: timelineItems.length } })}
        </Button>

        {#if discovery?.mode !== 'speech'}
          <Button
            disabled={timelineItems.length === 0}
            onclick={() => {
              actionsSheetOpen = false;
              handlePromiseError(launchSlideshow());
            }}
          >
            {$t('slideshow')}
          </Button>
        {/if}

        <Button
          onclick={() => {
            actionsSheetOpen = false;
            switchViewMode(isListView ? 'grid' : 'list');
          }}
        >
          {$t(isListView ? 'frameleaf_library_grid_view' : 'frameleaf_library_list_view')}
        </Button>

        {#if inspectorSupported}
          <Button
            onclick={() => {
              actionsSheetOpen = false;
              inspectorVisible = !inspectorVisible;
            }}
          >
            {$t(inspectorVisible ? 'frameleaf_work_inspector_hide' : 'frameleaf_work_inspector_show')}
          </Button>
        {/if}

        {#if discovery && discovery.mode !== 'speech'}
          <Button
            onclick={() => {
              actionsSheetOpen = false;
              saveDialogOpen = true;
            }}
          >
            {$t('frameleaf_search_save_search')}
          </Button>
        {/if}
      </div>
    </Dialog>
  </div>
{/if}

{#if discovery}
  <div class="frameleaf search-dialogs" data-theme={activeTheme}>
    <SearchSaveDialog
      bind:open={saveDialogOpen}
      query={discovery}
      defaultName={discovery.text.trim()}
      results={look.isV2}
    />
  </div>
{/if}

<ResultsAssetViewer
  {assets}
  onAssetChange={handleAssetUpdated}
  onRemove={(id) => handleAssetsRemoved([id])}
  emptyRoute={returnHref}
/>

<style>
  .search-page {
    --search-bleed: calc(-1 * (var(--fl-page-inline, var(--fl-space-4)) + var(--fl-space-2)));
    display: flex;
    flex-direction: column;
    padding: 0 var(--fl-page-inline, var(--fl-space-4)) var(--fl-space-12);
  }

  .search-head,
  .search-layouts,
  .search-chips {
    position: relative;
  }

  .search-head {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: var(--fl-space-1) var(--fl-space-4);
    padding: calc(var(--fl-page-top) - var(--fl-space-2)) 0 var(--fl-space-3);
  }

  .search-head::after,
  .search-layouts::after,
  .search-chips::after {
    content: '';
    position: absolute;
    bottom: 0;
    inset-inline: var(--search-bleed);
    border-bottom: 1px solid var(--fl-border);
    pointer-events: none;
  }

  .search-title {
    min-width: 0;
    margin: 0;
    overflow-wrap: anywhere;
    color: var(--fl-text);
    font-size: 30px;
    font-weight: 700;
    letter-spacing: -0.02em;
    line-height: 1.15;
  }

  .search-clear-text {
    flex-shrink: 0;
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--fl-accent);
    font-size: 14px;
    white-space: nowrap;
  }

  .search-clear-text:hover {
    text-decoration: underline;
  }

  .search-section {
    display: flex;
    align-items: baseline;
    gap: var(--fl-space-2);
    margin: 0;
    padding: var(--fl-space-5) 0 var(--fl-space-3);
    color: var(--fl-text);
    font-size: 17px;
    font-weight: 600;
  }

  .search-section small {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    font-weight: 400;
  }

  .search-layouts {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-4);
    padding-block: var(--fl-space-2);
    background: transparent;
  }

  .search-layout-hint {
    min-width: 0;
    margin: 0;
    overflow: hidden;
    color: var(--fl-muted);
    font-size: 13px;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .search-layouts > :global(.fl-layouts) {
    margin-inline-start: auto;
  }

  .search-chips {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-3);
    min-height: calc(var(--fl-control-height) + var(--fl-space-4));
    padding-block: var(--fl-space-2);
    background: transparent;
  }

  .search-chip-list {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-2);
    min-width: 0;
  }

  .search-clear {
    flex-shrink: 0;
    min-height: var(--fl-control-height);
    padding: 0 var(--fl-space-3);
    border: 0;
    border-radius: var(--fl-radius-control);
    background: transparent;
    color: var(--fl-accent);
    font-size: var(--fl-font-small);
    white-space: nowrap;
  }

  .search-clear:hover {
    background: var(--fl-raised);
  }

  .search-toolbar {
    position: sticky;
    top: 0;
    z-index: 5;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-2) var(--fl-space-3);
    background: transparent;
  }

  .search-toolbar > :global(*) {
    flex: 1 1 auto;
    min-width: 0;
  }

  .search-toolbar::before {
    content: '';
    position: absolute;
    inset-block: 0;
    inset-inline: var(--search-bleed);
    z-index: -1;
    border-bottom: 1px solid var(--fl-material-edge);
    background: var(--fl-material);
    -webkit-backdrop-filter: var(--fl-material-blur);
    backdrop-filter: var(--fl-material-blur);
  }

  .search-count {
    margin: 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }

  .search-tool {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
    min-height: var(--fl-control-height);
    padding: 0 var(--fl-space-3);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius);
    background: transparent;
    color: var(--fl-text);
    font-size: var(--fl-font-size);
  }

  .search-tool:hover:not(:disabled) {
    background: var(--fl-raised);
  }

  .search-tool:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }

  .search-content {
    padding-top: var(--fl-space-half);
  }

  .search-moments-only {
    margin: var(--fl-space-3) 0 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
    background: transparent;
  }

  .search-body {
    display: flex;
    align-items: flex-start;
    gap: var(--fl-space-4);
  }

  .search-grid {
    flex: 1 1 auto;
    min-width: 0;
  }

  .search-panel {
    position: sticky;
    top: calc(var(--fl-control-height) + var(--fl-space-6));
    flex: 0 0 320px;
    max-height: calc(100vh - 12rem);
    overflow-y: auto;
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius);
    background: var(--fl-panel);
  }

  .search-status,
  .search-state,
  .search-more,
  .search-dialogs {
    background: transparent;
  }

  .search-action-list {
    display: grid;
    gap: var(--fl-space-2);
  }

  .search-state {
    display: grid;
    min-height: calc(66vh - 11rem);
    place-content: center;
  }

  .search-meaning-off {
    margin: var(--fl-space-3) 0 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    line-height: 1.5;
  }

  .search-meaning-off a {
    color: var(--fl-accent);
    text-decoration: underline;
    white-space: nowrap;
  }

  .search-more {
    padding: var(--fl-space-3) 0 var(--fl-space-8);
  }

  .search-skeleton {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(10rem, 1fr));
    gap: var(--fl-space-half);
    background: transparent;
  }

  @media (max-width: 767px) {
    .search-page {
      padding-bottom: var(--fl-space-8);
    }

    .search-layout-hint,
    .search-tool {
      display: none;
    }

    .search-layouts > :global(.fl-layouts) {
      margin-inline-start: 0;
    }
  }

  @media (pointer: coarse) {
    .search-tool,
    .search-clear,
    .search-clear-text {
      min-height: var(--fl-control-height-touch);
    }
  }
</style>
