<script lang="ts">
  import { withBase } from '$lib/utils/base-path';
  import { goto } from '$app/navigation';
  import { page as appPage } from '$app/state';
  import { scrollMemory } from '$lib/actions/scroll-memory';
  import FrameleafButton from '$lib/components/frameleaf/Button.svelte';
  import EmptyState from '$lib/components/frameleaf/EmptyState.svelte';
  import BirthdayDialog from '$lib/components/frameleaf/people/BirthdayDialog.svelte';
  import ManageCategoriesDialog from '$lib/components/frameleaf/people/ManageCategoriesDialog.svelte';
  import MergePeopleDialog from '$lib/components/frameleaf/people/MergePeopleDialog.svelte';
  import MergeSuggestionBanner from '$lib/components/frameleaf/people/MergeSuggestionBanner.svelte';
  import MixedPersonBanner from '$lib/components/frameleaf/people/MixedPersonBanner.svelte';
  import PersonCard from '$lib/components/frameleaf/people/PersonCard.svelte';
  import UserPageLayout from '$lib/components/layouts/UserPageLayout.svelte';
  import OnEvents from '$lib/components/OnEvents.svelte';
  import { QueryParameter } from '$lib/constants';
  import { faceRecognitionWork, tonightLabel } from '$lib/frameleaf/background-work';
  import { categoryColour, personCategories, refreshPersonCategories } from '$lib/frameleaf/person-categories.svelte';
  import {
    asPeopleGridSort,
    filterPeopleByName,
    isUnnamedPerson,
    sortPeopleForGrid,
    type PeopleGridSort,
  } from '$lib/frameleaf/people';
  import { peopleGridSort } from '$lib/stores/preferences.store';
  import { get } from 'svelte/store';
  import { runningJobsSession } from '$lib/frameleaf/running-jobs-session.svelte';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { eventManager } from '$lib/managers/event-manager.svelte';
  import { toastAction, toastUndo } from '$lib/frameleaf/toast';
  import { ICON_SIZE } from '$lib/frameleaf/tokens';
  import { Route } from '$lib/route';
  import { locale } from '$lib/stores/preferences.store';
  import { websocketEvents } from '$lib/stores/websocket';
  import { handlePromiseError } from '$lib/utils';
  import { handleError } from '$lib/utils/handle-error';
  import { normalizeSearchString } from '$lib/utils/string-utils';
  import {
    AssetVisibility,
    deleteMergeVerdict,
    deleteSplitVerdict,
    getAllPeople,
    getAssetStatistics,
    getMergeSuggestions,
    getSplitSuggestions,
    mergePeople,
    PeopleSort,
    PersonMergeVerdict,
    PersonSplitVerdict,
    searchPerson,
    setMergeVerdict,
    setSplitVerdict,
    updatePeople,
    updatePerson,
    type PeopleListItemDto,
    type PersonMergeSuggestionDto,
    type PersonResponseDto,
    type PersonSplitSuggestionDto,
  } from '@frameleaf/sdk';
  import { Icon, toastManager } from '@frameleaf/ui';
  import {
    mdiAccountMultipleOutline,
    mdiPawOutline,
    mdiAccountOffOutline,
    mdiAccountOutline,
    mdiAccountSearchOutline,
    mdiCheckboxMultipleMarkedOutline,
    mdiEyeOffOutline,
    mdiEyeOutline,
    mdiFamilyTree,
    mdiPencilOutline,
    mdiTagMultipleOutline,
  } from '@mdi/js';
  import { onDestroy, onMount, untrack } from 'svelte';
  import { t } from 'svelte-i18n';
  import PeopleInfiniteScroll from './PeopleInfiniteScroll.svelte';
  import { PEOPLE_PAGE_SIZE, WAITING_REFRESH_MS } from './people-page';
  import type { PageData } from './$types';

  /**
   * The Frameleaf People library (FL-37), ported from `PeopleLibrary` in
   * design/frameleaf/template/src/People.jsx:651-979: the one-row header (title and summary line,
   * then "Find a person", the Name / Photo count / Recently seen sort, the Show hidden switch and
   * "Choose who appears"), per-card
   * counts, the merge-suggestion banner (FL-57), inline rename, and the Frameleaf merge and
   * date-of-birth dialogs. Sorting and searching run over the whole list, so every page of
   * people is read up front rather than on scroll.
   *
   * With nobody to show, the page says why (FL-1408, M9): face recognition is turned off on this
   * server (with the way to turn it on, for whoever runs it), or photos still wait to be looked
   * through. Whether that work is running, paused, saved for the night or waiting its turn is read from
   * the queue state Activity and Background work show, so the three never disagree; someone the server
   * sends no queue state to is told only that photos still wait. While face recognition is off there
   * are no merge or split prompts either.
   */

  interface Props {
    data: PageData;
  }

  let { data }: Props = $props();
  let alive = true;
  const isCurrentSession = authManager.captureSession();
  const isCurrentView = () => alive && isCurrentSession();

  let people: PeopleListItemDto[] = $state.raw(untrack(() => data.people.people));
  let nextPage: number | null = $state(untrack(() => (data.people.hasNextPage ? 2 : null)));
  let loadedPages = 1;
  let loadingMore = $state(false);
  const facesOff = $derived(!featureFlagsManager.value.facialRecognition);
  /** The server found nobody yet and still has photos of this account to look through. */
  let scanning = $state(untrack(() => data.people.scanning ?? false));
  const faceWork = $derived(faceRecognitionWork(runningJobsSession.summary));
  const canManageWork = $derived(runningJobsSession.summary.canManageQueues);
  /** What the page says while photos still wait for face recognition, in Activity's words for its state. */
  const waitingNotice = $derived.by(() => {
    const told = (state: string) => $t('frameleaf_people_scan_state_description', { values: { state } });
    switch (faceWork?.state) {
      case 'running': {
        return {
          title: $t('frameleaf_people_scanning_title'),
          message: $t('frameleaf_people_scanning_description'),
          manage: false,
        };
      }
      case 'paused': {
        return {
          title: $t('frameleaf_people_scan_paused_title'),
          message: $t('frameleaf_people_scan_paused_description'),
          manage: true,
        };
      }
      case 'tonight': {
        return {
          title: $t('frameleaf_people_scan_tonight_title'),
          message: told(tonightLabel(faceWork.tonight?.startsAt ?? null, $t, $locale ?? undefined)),
          manage: false,
        };
      }
      case 'waiting':
      case 'stuck': {
        return {
          title: $t('frameleaf_people_scan_waiting_title'),
          message: told($t(faceWork.statusKey ?? 'frameleaf_activity_work_up_next')),
          manage: faceWork.state === 'stuck',
        };
      }
      default: {
        return {
          title: $t('frameleaf_people_scan_pending_title'),
          message: $t('frameleaf_people_scan_pending_description'),
          manage: false,
        };
      }
    }
  });
  let search = $state(untrack(() => appPage.url.searchParams.get(QueryParameter.SEARCHED_PEOPLE) ?? ''));
  let appliedSearch = $state(untrack(() => appPage.url.searchParams.get(QueryParameter.SEARCHED_PEOPLE)?.trim() ?? ''));
  let serverFiltered = $state(
    untrack(() => Boolean(appPage.url.searchParams.get(QueryParameter.SEARCHED_PEOPLE)?.trim())),
  );
  // The sort is remembered until it is changed; the loader read the first page in the same order.
  let sort: PeopleGridSort = $state(asPeopleGridSort(get(peopleGridSort)));
  let appliedSort: PeopleGridSort = $state(untrack(() => sort));
  let showHidden = $state(false);
  let editingId: string | undefined = $state();
  let librarySize: number | undefined = $state();
  let dialog: { type: 'merge' | 'birthday'; person: PeopleListItemDto } | undefined = $state();
  let dialogOpen = $state(false);

  const nameOf = (person: { name: string }) => (isUnnamedPerson(person) ? $t('unnamed_person') : person.name);

  /**
   * What an action did: said in a toast at the foot of the page, where the person is looking. The
   * toast is a live region, so screen readers hear it once. `undo` puts the change back.
   */
  const announce = (message: string, undo?: () => unknown) => {
    if (!isCurrentSession()) {
      return;
    }
    if (undo) {
      toastUndo(message, undo);
    } else {
      toastManager.primary(message);
    }
  };

  const hiddenCount = $derived(people.filter((person) => person.isHidden).length);
  const visible = $derived(people.filter((person) => showHidden || !person.isHidden));
  /** FL-874: the categories picked above the grid; none means everyone, more than one means any of them. */
  let picked: string[] = $state([]);
  let editCategoriesOpen = $state(false);
  // a category deleted since it was picked (here, or by a save that failed part way) no longer narrows
  const chosenCategories = $derived(
    picked.filter((id) => personCategories.list.some((category) => category.id === id)),
  );
  const inChosen = (person: PeopleListItemDto) =>
    chosenCategories.length === 0 || chosenCategories.some((id) => person.categoryIds?.includes(id));
  const categoryCounts = $derived(
    new Map(
      personCategories.list.map((category) => [
        category.id,
        visible.filter((person) => person.categoryIds?.includes(category.id)).length,
      ]),
    ),
  );
  /** The picked categories hold nobody shown, so an empty grid is theirs, not the name search's. */
  const chosenCategoriesEmpty = $derived(
    chosenCategories.length > 0 && visible.length > 0 && visible.every((person) => !inChosen(person)),
  );
  /** Deleting a category takes it off people; nobody else changes. */
  const dropDeletedCategories = (removed: string[]) => {
    if (removed.length === 0) {
      return;
    }
    people = people.map((person) =>
      person.categoryIds?.some((id) => removed.includes(id))
        ? { ...person, categoryIds: person.categoryIds.filter((id) => !removed.includes(id)) }
        : person,
    );
  };
  const toggleCategory = (id: string) => {
    picked = chosenCategories.includes(id)
      ? chosenCategories.filter((other) => other !== id)
      : [...chosenCategories, id];
  };
  const cards = $derived(
    sortPeopleForGrid(
      filterPeopleByName(
        visible.filter((person) => inChosen(person)),
        search,
      ),
      sort,
    ),
  );
  let reloading = $state(false);
  let reloadFailed = $state(false);
  /** FL-1412 (M13): nobody at all, so nothing to find, sort or hide: the page is its empty state. */
  const nobody = $derived(!nextPage && !serverFiltered && !reloading && !reloadFailed && people.length === 0);
  const summary = $derived(
    [
      $t('frameleaf_people_count', { values: { count: visible.length } }),
      librarySize === undefined ? '' : $t('frameleaf_people_library_size', { values: { count: librarySize } }),
      hiddenCount > 0 && !showHidden ? $t('frameleaf_people_hidden_count', { values: { count: hiddenCount } }) : '',
    ]
      .filter(Boolean)
      .join(' · '),
  );

  // Pages load on demand as the grid scrolls (avoiding an unbounded sequential waterfall on mount
  // and during scanning polls). While every page fits in memory, search and sort stay instant and
  // client-side; once a library spans multiple pages, search and sort query the server directly.
  const SEARCH_DEBOUNCE_MS = 250;
  let loadGeneration = 0;
  /** The changes `replacePerson` made since the re-read in flight began; see `reloadPeople`. */
  let changedDuringReload: Map<string, PersonResponseDto> | undefined;
  let loadRequest: AbortController | undefined;

  const peopleSortParam = (value: PeopleGridSort): PeopleSort => {
    switch (value) {
      case 'count': {
        return PeopleSort.Count;
      }
      case 'recent': {
        return PeopleSort.Recent;
      }
      default: {
        return PeopleSort.Name;
      }
    }
  };

  const pageQuery = (pageNumber?: number) => ({
    withHidden: true,
    ...(pageNumber && pageNumber > 1 && { page: pageNumber }),
    size: PEOPLE_PAGE_SIZE,
    sort: peopleSortParam(appliedSort),
    ...(appliedSearch && { name: appliedSearch }),
  });

  /**
   * Reads the next single page of people on scroll. Each run owns a generation: a reload, filter
   * change, or leaving the page aborts any in-flight request so pages from two runs never mix.
   */
  const loadNextPage = async () => {
    if (!nextPage || loadingMore || !isCurrentView()) {
      return;
    }
    const pageNumber = nextPage;
    loadRequest?.abort();
    const request = new AbortController();
    loadRequest = request;
    const generation = ++loadGeneration;
    const current = () => isCurrentView() && generation === loadGeneration && !request.signal.aborted;
    loadingMore = true;
    try {
      const result = await getAllPeople(pageQuery(pageNumber), { signal: request.signal });
      if (!current()) {
        return;
      }
      const known = new Set(people.map(({ id }) => id));
      const added = result.people.filter(({ id }) => !known.has(id));
      people = people.concat(added);
      loadedPages = Math.max(loadedPages, pageNumber);
      // A page that adds nobody new means the list shifted under us; stop rather than loop.
      nextPage = result.hasNextPage && added.length > 0 ? pageNumber + 1 : null;
    } catch (error) {
      if (current()) {
        nextPage = null;
        handleError(error, $t('errors.failed_to_load_people'));
      }
    } finally {
      if (generation === loadGeneration) {
        loadingMore = false;
      }
    }
  };

  /**
   * Re-reads up to `pages` pages (defaulting to the pages currently loaded, never unbounded) and
   * replaces `people` in one step (FL-1801) so cards whose people remain stay mounted.
   *
   * `quiet`: a background re-read. Each page gives up after a while, and failures are silent: the
   * page keeps what it has and the next turn asks again.
   */
  const reloadPeople = async ({ quiet = false, pages }: { quiet?: boolean; pages?: number } = {}) => {
    if (!isCurrentView()) {
      return;
    }
    loadRequest?.abort();
    const request = new AbortController();
    loadRequest = request;
    const generation = ++loadGeneration;
    const current = () => isCurrentView() && generation === loadGeneration && !request.signal.aborted;
    const maxPages = Math.max(1, pages ?? loadedPages);
    // what the person changes while the pages are read (a rename, hide, favorite) is newer than a page
    // read before it: it is put back over the list this re-read gathers
    const changed = new Map<string, PersonResponseDto>();
    changedDuringReload = changed;
    loadingMore = false;
    if (!quiet) {
      reloading = true;
      reloadFailed = false;
    }
    try {
      const all: PeopleListItemDto[] = [];
      const known = new Set<string>();
      let stillScanning = false;
      let pagesRead = 0;
      let hasMore = false;
      for (let pageNumber = 1; pageNumber <= maxPages; pageNumber++) {
        const first = pageNumber === 1;
        const result = await getAllPeople(pageQuery(first ? undefined : pageNumber), {
          // every page of a quiet re-read gives up after a while: one that never answered would
          // keep the next turn from asking
          signal: quiet
            ? AbortSignal.any([request.signal, AbortSignal.timeout(WAITING_REFRESH_MS * 2)])
            : request.signal,
        });
        if (!current()) {
          return;
        }
        if (first) {
          stillScanning = result.scanning ?? false;
        }
        const added = result.people.filter(({ id }) => !known.has(id));
        for (const person of added) {
          known.add(person.id);
          all.push(person);
        }
        pagesRead = pageNumber;
        // A page that adds nobody new means the list shifted under us; stop rather than loop.
        hasMore = Boolean(result.hasNextPage) && added.length > 0;
        if (!hasMore) {
          break;
        }
      }
      people =
        changed.size > 0
          ? all.map((person) => (changed.has(person.id) ? { ...person, ...changed.get(person.id) } : person))
          : all;
      scanning = stillScanning;
      loadedPages = Math.max(1, pagesRead);
      nextPage = hasMore ? pagesRead + 1 : null;
      serverFiltered = appliedSearch !== '';
      reloadFailed = false;
    } catch (error) {
      if (!quiet && current()) {
        reloadFailed = true;
        handleError(error, $t('errors.failed_to_load_people'));
      }
    } finally {
      if (changedDuringReload === changed) {
        changedDuringReload = undefined;
      }
      if (!quiet && generation === loadGeneration) {
        reloading = false;
      }
    }
  };

  /**
   * FL-1419: while photos still wait for face recognition the page re-reads People, so it shows the
   * first people (or "No people yet") without a reload. Bounded to the first page so polling never
   * creates a multi-page waterfall on large libraries.
   */
  $effect(() => {
    if (!scanning || facesOff) {
      return;
    }
    // untracked: starting the watch registers listeners, which is reactive state of its own
    const stopWatchingWork = untrack(() => runningJobsSession.watch());
    // One re-read at a time: a turn that started another would discard the answer still on its way,
    // and a slow server would then never be heard.
    let asking = false;
    const timer = setInterval(() => {
      if (asking || document.visibilityState === 'hidden') {
        return;
      }
      asking = true;
      void reloadPeople({ quiet: true, pages: 1 }).finally(() => (asking = false));
    }, WAITING_REFRESH_MS);
    return () => {
      clearInterval(timer);
      stopWatchingWork();
    };
  });

  // When more pages exist on the server (or a server search is active), changing sort re-queries page 1.
  $effect(() => {
    const nextSort = sort;
    if (nextSort === untrack(() => appliedSort)) {
      return;
    }
    untrack(() => {
      appliedSort = nextSort;
      peopleGridSort.set(nextSort);
      if (nextPage !== null || serverFiltered) {
        void reloadPeople({ pages: 1 });
      }
    });
  });

  // When more pages exist on the server (or a server search is active), name search queries the server after a pause.
  $effect(() => {
    const trimmed = search.trim();
    if (trimmed === untrack(() => appliedSearch)) {
      return;
    }
    if (untrack(() => nextPage === null && !serverFiltered)) {
      appliedSearch = trimmed;
      return;
    }
    const timer = setTimeout(() => {
      appliedSearch = trimmed;
      if (trimmed !== '') {
        serverFiltered = true;
      }
      void reloadPeople({ pages: 1 });
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  });

  // If client-side filters (hidden toggle or category chips) leave zero cards on screen while more pages
  // remain on the server, advance automatically so the grid does not stall without a scroll sentinel.
  $effect(() => {
    if (cards.length === 0 && nextPage !== null && !loadingMore && search.trim() === appliedSearch) {
      untrack(() => void loadNextPage());
    }
  });

  onDestroy(() => {
    alive = false;
    loadGeneration++;
    loadRequest?.abort();
  });

  const loadLibrarySize = async () => {
    try {
      const { images, videos } = await getAssetStatistics({ visibility: AssetVisibility.Timeline });
      if (isCurrentView()) {
        librarySize = images + videos;
      }
    } catch {
      // The summary reads fine without the library size.
    }
  };

  onMount(() => {
    if (!facesOff) {
      handlePromiseError(loadMergeSuggestions());
      handlePromiseError(loadSplitSuggestions());
    }
    handlePromiseError(loadLibrarySize());
    // FL-874: the chips wait for the categories; a page without them still works
    refreshPersonCategories().catch(() => {});

    return websocketEvents.on('on_person_thumbnail', (personId: string) => {
      if (people.some((person) => person.id === personId)) {
        const updatedAt = new Date().toISOString();
        people = people.map((person) => (person.id === personId ? { ...person, updatedAt } : person));
      }
    });
  });

  const replacePerson = (updated: PersonResponseDto) => {
    if (!isCurrentView()) {
      return;
    }
    people = people.map((person) => (person.id === updated.id ? { ...person, ...updated } : person));
    changedDuringReload?.set(updated.id, updated);
  };

  // FL-57: guided merge-suggestion verdicts. "No" and "Ask me later" are stored on the server
  // (`PUT /people/merge-suggestions/verdicts`: "different" never suggests the pair again,
  // "later" skips it for 30 days) and can be undone from the toast (`DELETE` of the verdict).
  let mergeSuggestions: PersonMergeSuggestionDto[] = $state([]);
  let mergeSuggestionBusy = $state(false);
  const suggestionKey = (suggestion: PersonMergeSuggestionDto) =>
    [suggestion.person.id, suggestion.suggestion.id].sort().join('|');

  const loadMergeSuggestions = async () => {
    try {
      const { suggestions } = await getMergeSuggestions();
      if (isCurrentView()) {
        mergeSuggestions = suggestions;
      }
    } catch (error) {
      // Non-critical: the People grid works fine without suggestions.
      if (isCurrentView()) {
        handleError(error, $t('errors.failed_to_load_people'));
      }
    }
  };

  /** A merge is kept in the survivor's correction history, which is where it can be taken back. */
  const announceMerge = (merged: { name: string }, survivor: { id: string; name: string }) => {
    if (!isCurrentSession()) {
      return;
    }
    const message = $t('frameleaf_people_merged_status', { values: { from: nameOf(merged), into: nameOf(survivor) } });
    toastAction(message, {
      label: $t('frameleaf_people_merged_open'),
      onAction: () => goto(Route.viewPerson(survivor, { previousRoute: Route.people() })),
    });
  };

  // FL-57: "Yes, merge" answers `same`: the server merges (the named person survives) and keeps
  // the merge in the survivor's correction history.
  const handleAcceptSuggestion = async (suggestion: PersonMergeSuggestionDto) => {
    if (!isCurrentSession()) {
      return;
    }
    mergeSuggestionBusy = true;
    try {
      const { personId: survivorId, suggestionId: mergedId } = await setMergeVerdict({
        personMergeVerdictCreateDto: {
          personId: suggestion.person.id,
          suggestionId: suggestion.suggestion.id,
          verdict: PersonMergeVerdict.Same,
        },
      });
      if (!isCurrentSession()) {
        return;
      }
      const [survivor, merged] =
        survivorId === suggestion.person.id
          ? [suggestion.person, suggestion.suggestion]
          : [suggestion.suggestion, suggestion.person];
      mergeSuggestions = mergeSuggestions.filter(
        (entry) => entry.person.id !== mergedId && entry.suggestion.id !== mergedId,
      );
      // FL-1385: a person merged away has no "Is this all one person?" left to answer
      splitSuggestions = splitSuggestions.filter((entry) => entry.person.id !== mergedId);
      // as the merge dialog does: open viewers, search chips and person pages follow the merge
      eventManager.emit('PersonFacesChange', { personIds: [survivorId, mergedId], removedPersonIds: [mergedId] });
      announceMerge(merged, survivor);
      // not awaited: the next suggestion can be answered while the grid catches up
      void reloadPeople();
    } catch (error) {
      if (isCurrentSession()) {
        handleError(error, $t('errors.unable_to_merge_people'));
      }
    } finally {
      mergeSuggestionBusy = false;
    }
  };

  const recordVerdict = async (suggestion: PersonMergeSuggestionDto, verdict: PersonMergeVerdict) => {
    if (!isCurrentSession()) {
      return;
    }
    // "ignore" is about the reviewed person alone: the server keeps it as that person paired with itself
    const pair =
      verdict === PersonMergeVerdict.Ignore
        ? { personId: suggestion.person.id, suggestionId: suggestion.person.id }
        : { personId: suggestion.person.id, suggestionId: suggestion.suggestion.id };
    mergeSuggestionBusy = true;
    try {
      await setMergeVerdict({ personMergeVerdictCreateDto: { ...pair, verdict } });
    } catch (error) {
      if (isCurrentSession()) {
        handleError(error, $t('frameleaf_people_verdict_error'));
      }
      return;
    } finally {
      mergeSuggestionBusy = false;
    }

    if (!isCurrentSession()) {
      return;
    }
    const key = suggestionKey(suggestion);
    const removed =
      verdict === PersonMergeVerdict.Ignore
        ? mergeSuggestions.filter(
            (entry) => entry.person.id === suggestion.person.id || entry.suggestion.id === suggestion.person.id,
          )
        : [suggestion];
    const removedKeys = new Set(removed.map((entry) => suggestionKey(entry)));
    mergeSuggestions = mergeSuggestions.filter((entry) => !removedKeys.has(suggestionKey(entry)));
    const message =
      verdict === PersonMergeVerdict.Different
        ? $t('frameleaf_people_merge_suggestion_rejected_toast')
        : verdict === PersonMergeVerdict.Ignore
          ? $t('frameleaf_people_merge_suggestion_ignored_toast', { values: { name: nameOf(suggestion.person) } })
          : $t('frameleaf_people_merge_suggestion_later_toast');

    const undo = async () => {
      if (!isCurrentSession()) {
        return;
      }
      try {
        await deleteMergeVerdict({ personMergeVerdictDeleteDto: pair });
        if (!isCurrentSession()) {
          return;
        }
        mergeSuggestions = [...removed, ...mergeSuggestions.filter((entry) => suggestionKey(entry) !== key)];
        toastManager.primary($t('frameleaf_people_verdict_undone'));
      } catch (error) {
        if (isCurrentSession()) {
          handleError(error, $t('frameleaf_people_verdict_error'));
        }
      }
    };
    toastUndo(message, () => void undo());
  };

  // FL-1385: "Is this all one person?". The question waits behind the merge suggestions. "No, split
  // them" moves the faces that look like someone else to a new, unnamed person on the server
  // (`PUT /people/split-suggestions/verdicts`); the toast's Undo merges that person back. "Yes, all
  // {name}" and "Ask me later" are stored answers, undone by deleting them.
  let splitSuggestions: PersonSplitSuggestionDto[] = $state([]);
  let splitSuggestionBusy = $state(false);

  const loadSplitSuggestions = async () => {
    try {
      const { suggestions } = await getSplitSuggestions();
      if (isCurrentView()) {
        splitSuggestions = suggestions;
      }
    } catch (error) {
      // Non-critical: the People grid works fine without suggestions.
      if (isCurrentView()) {
        handleError(error, $t('errors.failed_to_load_people'));
      }
    }
  };

  const answerSplit = async (suggestion: PersonSplitSuggestionDto, verdict: PersonSplitVerdict) => {
    if (!isCurrentSession()) {
      return;
    }
    const personId = suggestion.person.id;
    const unnamed = isUnnamedPerson(suggestion.person);
    const name = suggestion.person.name;
    let newPersonId: string | null;
    let movedFaceCount: number;
    splitSuggestionBusy = true;
    try {
      ({ newPersonId, movedFaceCount } = await setSplitVerdict({ personSplitVerdictCreateDto: { personId, verdict } }));
    } catch (error) {
      if (isCurrentSession()) {
        handleError(error, $t('frameleaf_people_verdict_error'));
        // the suggestion may have gone stale (the person was merged away, the faces moved): read them
        // again, so one that can no longer be answered does not hold the others back
        await loadSplitSuggestions();
      }
      return;
    } finally {
      splitSuggestionBusy = false;
    }
    if (!isCurrentSession()) {
      return;
    }
    splitSuggestions = splitSuggestions.filter((entry) => entry.person.id !== personId);

    if (verdict !== PersonSplitVerdict.Split || !newPersonId) {
      const message =
        verdict === PersonSplitVerdict.Same
          ? unnamed
            ? $t('frameleaf_people_split_suggestion_same_toast_unnamed')
            : $t('frameleaf_people_split_suggestion_same_toast', { values: { name } })
          : unnamed
            ? $t('frameleaf_people_split_suggestion_later_toast_unnamed')
            : $t('frameleaf_people_split_suggestion_later_toast', { values: { name } });
      const undo = async () => {
        if (!isCurrentSession()) {
          return;
        }
        try {
          await deleteSplitVerdict({ personSplitVerdictDeleteDto: { personId } });
          if (!isCurrentSession()) {
            return;
          }
          splitSuggestions = [suggestion, ...splitSuggestions.filter((entry) => entry.person.id !== personId)];
          toastManager.primary($t('frameleaf_people_verdict_undone'));
        } catch (error) {
          if (isCurrentSession()) {
            handleError(error, $t('frameleaf_people_verdict_error'));
          }
        }
      };
      toastUndo(message, () => void undo());
      return;
    }

    // open viewers, search chips and person pages follow the faces to the new person
    eventManager.emit('PersonFacesChange', { personIds: [personId, newPersonId], removedPersonIds: [] });
    const createdId = newPersonId;
    const undoSplit = async () => {
      if (!isCurrentSession()) {
        return;
      }
      try {
        // merging the new person back is the undo: the faces return and the new person goes. A merge
        // that could not be done comes back as a result, not an error
        const results = await mergePeople({ mergePersonDto: { ids: [personId, createdId] } });
        if (!results.find(({ id }) => id === createdId)?.success) {
          throw new Error('The new person could not be merged back');
        }
        if (!isCurrentSession()) {
          return;
        }
        eventManager.emit('PersonFacesChange', { personIds: [personId, createdId], removedPersonIds: [createdId] });
        toastManager.primary($t('frameleaf_people_split_suggestion_undone'));
        await reloadPeople();
      } catch (error) {
        if (isCurrentSession()) {
          handleError(error, $t('frameleaf_people_split_suggestion_undo_error'));
        }
      }
    };
    toastUndo(
      unnamed
        ? $t('frameleaf_people_split_suggestion_split_toast_unnamed', { values: { count: movedFaceCount } })
        : $t('frameleaf_people_split_suggestion_split_toast', { values: { count: movedFaceCount, name } }),
      () => void undoSplit(),
    );
    await reloadPeople();
  };

  /** Hide, show and favorite are one field each, so their toast can put the old value back. */
  const setHidden = async (person: PeopleListItemDto, isHidden: boolean, undoable = true) => {
    if (!isCurrentSession()) {
      return;
    }
    try {
      replacePerson(await updatePerson({ id: person.id, personUpdateDto: { isHidden } }));
      announce(
        isHidden
          ? $t('frameleaf_people_hidden_status', { values: { name: nameOf(person) } })
          : $t('frameleaf_people_shown_status', { values: { name: nameOf(person) } }),
        undoable ? () => void setHidden(person, !isHidden, false) : undefined,
      );
    } catch (error) {
      if (isCurrentSession()) {
        handleError(error, $t('errors.unable_to_hide_person'));
      }
    }
  };
  const handleToggleHidden = (person: PeopleListItemDto) => setHidden(person, !person.isHidden);

  /*
   * FL-2141: select several people and hide them at once (a parade leaves dozens of strangers here).
   * Select turns the cards into tick targets; Shift-click takes everyone between two clicks. Only the
   * people on screen count, so nobody a search or category has filtered out is hidden unseen.
   */
  let selecting = $state(false);
  let pickedIds: string[] = $state([]);
  let anchorId: string | undefined;
  let hidingPicked = $state(false);
  const ticked = $derived(cards.filter(({ id }) => pickedIds.includes(id)));
  const shownUnnamed = $derived(cards.filter((person) => isUnnamedPerson(person) && !person.isHidden));
  const stopSelecting = () => {
    selecting = false;
    pickedIds = [];
    anchorId = undefined;
  };
  /** The selected people a hide would change: the ones not hidden already (Show hidden lists those too). */
  const hideable = $derived(ticked.filter((person) => !person.isHidden));
  const togglePicked = (person: PeopleListItemDto, range: boolean) => {
    // The selection holds still while its hide is on its way, so the answer never clears a newer one.
    if (hidingPicked) {
      return;
    }
    const ids = cards.map(({ id }) => id);
    const from = anchorId === undefined ? -1 : ids.indexOf(anchorId);
    const to = ids.indexOf(person.id);
    if (range && from !== -1) {
      pickedIds = [...new Set([...pickedIds, ...ids.slice(Math.min(from, to), Math.max(from, to) + 1)])];
    } else {
      pickedIds = pickedIds.includes(person.id)
        ? pickedIds.filter((id) => id !== person.id)
        : [...pickedIds, person.id];
    }
    anchorId = person.id;
  };
  /** One request for them all; the people the server could not change are counted, not lost. */
  const setHiddenForMany = async (ids: string[], isHidden: boolean) => {
    const results = await updatePeople({ peopleUpdateDto: { people: ids.map((id) => ({ id, isHidden })) } });
    const done = new Set(results.filter(({ success }) => success).map(({ id }) => id));
    if (isCurrentView()) {
      people = people.map((person) => (done.has(person.id) ? { ...person, isHidden } : person));
      for (const person of people) {
        if (done.has(person.id)) {
          changedDuringReload?.set(person.id, person);
        }
      }
    }
    return { done: [...done], failed: ids.length - done.size };
  };
  const hidePicked = async () => {
    const ids = hideable.map(({ id }) => id);
    if (!isCurrentSession() || hidingPicked || ids.length === 0) {
      return;
    }
    hidingPicked = true;
    try {
      const { done, failed } = await setHiddenForMany(ids, true);
      if (!isCurrentSession()) {
        return;
      }
      stopSelecting();
      if (failed > 0) {
        toastManager.warning($t('frameleaf_people_bulk_hide_failed', { values: { count: failed } }));
      }
      if (done.length > 0) {
        announce($t('frameleaf_people_bulk_hidden_status', { values: { count: done.length } }), async () => {
          try {
            const shown = await setHiddenForMany(done, false);
            if (shown.failed > 0 && isCurrentSession()) {
              toastManager.warning($t('frameleaf_people_bulk_show_failed', { values: { count: shown.failed } }));
            }
            if (shown.done.length > 0) {
              announce($t('frameleaf_people_bulk_shown_status', { values: { count: shown.done.length } }));
            }
          } catch (error) {
            if (isCurrentSession()) {
              handleError(error, $t('errors.unable_to_change_visibility', { values: { count: done.length } }));
            }
          }
        });
      }
    } catch (error) {
      if (isCurrentSession()) {
        handleError(error, $t('errors.unable_to_change_visibility', { values: { count: ids.length } }));
      }
    } finally {
      hidingPicked = false;
    }
  };

  const setFavorite = async (person: PeopleListItemDto, isFavorite: boolean, undoable = true) => {
    if (!isCurrentSession()) {
      return;
    }
    try {
      replacePerson(await updatePerson({ id: person.id, personUpdateDto: { isFavorite } }));
      announce(
        isFavorite
          ? $t('frameleaf_people_favorited_status', { values: { name: nameOf(person) } })
          : $t('frameleaf_people_unfavorited_status', { values: { name: nameOf(person) } }),
        undoable ? () => void setFavorite(person, !isFavorite, false) : undefined,
      );
    } catch (error) {
      if (isCurrentSession()) {
        handleError(error, $t('errors.unable_to_add_remove_favorites', { values: { favorite: !isFavorite } }));
      }
    }
  };
  const handleToggleFavorite = (person: PeopleListItemDto) => setFavorite(person, !person.isFavorite);

  const openDialog = (type: 'merge' | 'birthday', person: PeopleListItemDto) => {
    dialog = { type, person };
    dialogOpen = true;
  };

  const findPeopleWithSameName = async (name: string, personId: string) => {
    const searchResult = await searchPerson({ name, withHidden: true });
    const normalizedName = normalizeSearchString(name);
    return searchResult.find(
      (person) => normalizeSearchString(person.name) === normalizedName && person.id !== personId && person.name,
    );
  };

  // FL-57: a rename commits immediately. If the new name matches another person, that pair
  // goes to the front of the merge-suggestion banner instead of a separate merge prompt.
  const onNameChangeSubmit = async (name: string, person: PeopleListItemDto, undoable = true) => {
    if (!isCurrentSession() || name === person.name) {
      return;
    }
    try {
      replacePerson(await updatePerson({ id: person.id, personUpdateDto: { name } }));
      announce(
        name
          ? isUnnamedPerson(person)
            ? $t('frameleaf_people_named_status', { values: { name } })
            : $t('frameleaf_people_renamed_status', { values: { from: person.name, to: name } })
          : $t('frameleaf_people_name_removed_status'),
        undoable ? () => void onNameChangeSubmit(person.name, { ...person, name }, false) : undefined,
      );
      if (!isCurrentView() || !name) {
        return;
      }
      const sameName = await findPeopleWithSameName(name, person.id);
      if (isCurrentView() && sameName) {
        const renamed = { ...person, name };
        // a name match, not a face match: there is no reference face to show
        const entry = {
          person: renamed,
          suggestion: sameName,
          distance: 0,
          personEvidence: null,
          suggestionEvidence: null,
        };
        const key = suggestionKey(entry);
        mergeSuggestions = [entry, ...mergeSuggestions.filter((other) => suggestionKey(other) !== key)];
      }
    } catch (error) {
      if (isCurrentSession()) {
        handleError(error, $t('errors.unable_to_save_name'));
      }
    }
  };

  const onPersonUpdate = (response: PersonResponseDto) => replacePerson(response);
</script>

<OnEvents {onPersonUpdate} />

<UserPageLayout use={[[scrollMemory, { routeStartsWith: Route.people() }]]}>
  <section class="pl-page" aria-label={$t('frameleaf_people_library_label')}>
    <!--
      The prototype's one-row header (People.jsx:766-806, styles.css `.people-header`): the large title
      with the summary under it, the controls on the right of the same row, a hairline below.
    -->
    <header class="pl-header">
      <div class="pl-heading">
        <h1 class="fl-type-display">{$t('people')}</h1>
        {#if summary}<p class="pl-summary">{summary}</p>{/if}
      </div>
      <div class="pl-toolbar">
        {#if !nobody}
          <input
            type="search"
            aria-label={$t('frameleaf_people_find_a_person')}
            placeholder={$t('frameleaf_people_find_a_person')}
            bind:value={search}
          />
          <select aria-label={$t('frameleaf_people_sort')} bind:value={sort}>
            <option value="name">{$t('name')}</option>
            <option value="count">{$t('frameleaf_people_sort_count')}</option>
            <option value="recent">{$t('frameleaf_people_sort_recent')}</option>
          </select>
          <!-- Always offered, as in the prototype (People.jsx:791-798): a view switch named for what it does next. -->
          <FrameleafButton pressed={showHidden} onclick={() => (showHidden = !showHidden)}>
            <Icon icon={showHidden ? mdiEyeOutline : mdiEyeOffOutline} size={ICON_SIZE.lg} aria-hidden="true" />
            {showHidden ? $t('frameleaf_people_hide_hidden') : $t('frameleaf_people_show_hidden')}
          </FrameleafButton>
          <!-- FL-2141: tick several people, then hide them together from the bar at the foot of the page. -->
          <FrameleafButton
            pressed={selecting}
            disabled={hidingPicked}
            onclick={() => {
              if (selecting) {
                stopSelecting();
              } else {
                selecting = true;
                editingId = undefined;
              }
            }}
          >
            <Icon icon={mdiCheckboxMultipleMarkedOutline} size={ICON_SIZE.lg} aria-hidden="true" />
            {$t('select')}
          </FrameleafButton>
          <!-- FL-981: the prototype's People header (6g), between Show hidden and Choose who appears. -->
          <FrameleafButton onclick={() => goto(Route.familyTree())}>
            <Icon icon={mdiFamilyTree} size={ICON_SIZE.lg} aria-hidden="true" />
            {$t('frameleaf_family_tree')}
          </FrameleafButton>
          <FrameleafButton onclick={() => goto(withBase('/people/manage'))}>
            <Icon icon={mdiAccountMultipleOutline} size={ICON_SIZE.lg} aria-hidden="true" />
            <!-- FL-1394 (S1): was "Show and hide people", which read like "Show hidden" beside it. -->
            {$t('frameleaf_people_choose_who_appears')}
          </FrameleafButton>
        {/if}
        <!-- FL-1806: the rail's "People & pets" opens this page, so Pets is one click from here. -->
        <FrameleafButton onclick={() => goto(Route.pets())}>
          <Icon icon={mdiPawOutline} size={ICON_SIZE.lg} aria-hidden="true" />
          {$t('frameleaf_pets_title')}
        </FrameleafButton>
      </div>
    </header>
    {#if !nobody && personCategories.loaded}
      <!-- FL-874: the prototype's `CategoryChips` (QuickWinsJanMar.jsx). With every category deleted,
           Edit categories stays so one can be made again. -->
      <div class="pl-categories" role="group" aria-label={$t('frameleaf_person_categories_show')}>
        {#if personCategories.list.length > 0}
          <FrameleafButton pressed={chosenCategories.length === 0} onclick={() => (picked = [])}>
            {$t('frameleaf_person_categories_everyone')}
          </FrameleafButton>
          {#each personCategories.list as category, index (category.id)}
            <FrameleafButton
              pressed={chosenCategories.includes(category.id)}
              onclick={() => toggleCategory(category.id)}
            >
              <span class="pl-dot" style:background={categoryColour(category, index)} aria-hidden="true"></span>
              {category.name}
              <small class="pl-chip-count">{(categoryCounts.get(category.id) ?? 0).toLocaleString($locale)}</small>
            </FrameleafButton>
          {/each}
        {/if}
        <FrameleafButton onclick={() => (editCategoriesOpen = true)}>
          <Icon icon={mdiPencilOutline} size={ICON_SIZE.lg} aria-hidden="true" />
          {$t('frameleaf_person_categories_edit')}
        </FrameleafButton>
      </div>
    {/if}
    {#if facesOff}
      <!-- FL-1408: nothing is being compared while face recognition is off, so nothing is asked. -->
    {:else if mergeSuggestions.length > 0}
      <MergeSuggestionBanner
        suggestion={mergeSuggestions[0]}
        remaining={mergeSuggestions.length - 1}
        busy={mergeSuggestionBusy}
        onAccept={() => handleAcceptSuggestion(mergeSuggestions[0])}
        onReject={() => recordVerdict(mergeSuggestions[0], PersonMergeVerdict.Different)}
        onSkip={() => recordVerdict(mergeSuggestions[0], PersonMergeVerdict.Later)}
        onIgnore={() => recordVerdict(mergeSuggestions[0], PersonMergeVerdict.Ignore)}
      />
    {:else if splitSuggestions.length > 0}
      <MixedPersonBanner
        suggestion={splitSuggestions[0]}
        remaining={splitSuggestions.length - 1}
        busy={splitSuggestionBusy}
        onSplit={() => answerSplit(splitSuggestions[0], PersonSplitVerdict.Split)}
        onSame={() => answerSplit(splitSuggestions[0], PersonSplitVerdict.Same)}
        onSkip={() => answerSplit(splitSuggestions[0], PersonSplitVerdict.Later)}
      />
    {/if}
    {#if cards.length > 0}
      <PeopleInfiniteScroll people={cards} hasNextPage={nextPage !== null} loadNextPage={() => void loadNextPage()}>
        {#snippet children({ person })}
          <PersonCard
            {person}
            editing={editingId === person.id}
            onOpen={() => goto(Route.viewPerson(person, { previousRoute: Route.people() }))}
            onStartRename={() => (editingId = person.id)}
            onCommitRename={async (name) => {
              editingId = undefined;
              await onNameChangeSubmit(name, person);
            }}
            onCancelRename={() => (editingId = undefined)}
            onToggleFavorite={() => handleToggleFavorite(person)}
            onToggleHide={() => handleToggleHidden(person)}
            onMerge={() => openDialog('merge', person)}
            onSetBirthday={() => openDialog('birthday', person)}
            {selecting}
            selected={selecting && pickedIds.includes(person.id)}
            onToggleSelect={(event) => togglePicked(person, event.shiftKey)}
          />
        {/snippet}
      </PeopleInfiniteScroll>
    {:else if !nextPage && !serverFiltered && people.length === 0 && facesOff}
      <EmptyState
        icon={mdiAccountOffOutline}
        title={$t('frameleaf_people_faces_off_title')}
        message={authManager.user.isAdmin
          ? $t('frameleaf_people_faces_off_description')
          : $t('frameleaf_people_faces_off_description_member')}
        action={authManager.user.isAdmin
          ? { label: $t('frameleaf_people_faces_off_action'), href: commandCenterUrl('intelligence', 'faces') }
          : undefined}
      />
    {:else if !nextPage && !serverFiltered && people.length === 0 && scanning}
      <EmptyState
        icon={mdiAccountSearchOutline}
        title={waitingNotice.title}
        message={waitingNotice.message}
        action={waitingNotice.manage && canManageWork
          ? { label: $t('frameleaf_activity_work_settings'), href: commandCenterUrl('processing', 'queues') }
          : undefined}
      />
    {:else if !nextPage && chosenCategoriesEmpty}
      <!-- the picked categories hold nobody shown; with members there, it is the name that matched nobody -->
      <EmptyState icon={mdiTagMultipleOutline} message={$t('frameleaf_person_categories_nobody')} />
    {:else if !nextPage && search.trim()}
      <EmptyState icon={mdiAccountSearchOutline} message={$t('frameleaf_people_no_match')} />
    {:else if !nextPage && hiddenCount > 0}
      <EmptyState icon={mdiEyeOffOutline} message={$t('frameleaf_people_everyone_hidden')} />
    {:else if !nextPage}
      <!-- FL-1412 (M13): face recognition is on and has found nobody yet. -->
      <EmptyState
        icon={mdiAccountOutline}
        title={$t('frameleaf_people_empty_title')}
        message={$t('frameleaf_people_empty_description')}
      />
    {/if}
    {#if selecting}
      <footer class="pl-select-bar" aria-label={$t('frameleaf_people_selection_label')}>
        <span class="pl-select-status" role="status" aria-live="polite">
          {ticked.length > 0
            ? $t('frameleaf_people_selected_count', { values: { count: ticked.length } })
            : $t('frameleaf_people_select_hint')}
        </span>
        <div class="pl-select-actions">
          {#if shownUnnamed.length > 0}
            <FrameleafButton
              disabled={hidingPicked}
              onclick={() => (pickedIds = [...new Set([...pickedIds, ...shownUnnamed.map(({ id }) => id)])])}
            >
              <Icon icon={mdiAccountOffOutline} size={ICON_SIZE.lg} aria-hidden="true" />
              {$t('frameleaf_people_select_unnamed', { values: { count: shownUnnamed.length } })}
            </FrameleafButton>
          {/if}
          <FrameleafButton disabled={hidingPicked} onclick={stopSelecting}>{$t('cancel')}</FrameleafButton>
          <FrameleafButton
            variant="primary"
            disabled={hideable.length === 0 || hidingPicked}
            onclick={() => void hidePicked()}
          >
            <Icon icon={mdiEyeOffOutline} size={ICON_SIZE.lg} aria-hidden="true" />
            {$t('frameleaf_people_hide_selected', { values: { count: hideable.length } })}
          </FrameleafButton>
        </div>
      </footer>
    {/if}
  </section>
</UserPageLayout>

<ManageCategoriesDialog
  bind:open={editCategoriesOpen}
  people={visible}
  onSaved={(_, removed) => {
    dropDeletedCategories(removed);
    announce($t('frameleaf_person_categories_saved'));
  }}
  onPartlySaved={dropDeletedCategories}
/>

{#if dialog?.type === 'merge'}
  <MergePeopleDialog
    person={dialog.person}
    bind:open={dialogOpen}
    onMerged={async (target) => {
      announceMerge(dialog!.person, target);
      await reloadPeople();
    }}
  />
{:else if dialog?.type === 'birthday'}
  <BirthdayDialog
    person={dialog.person}
    bind:open={dialogOpen}
    onSaved={(updated, hasDates) => {
      replacePerson(updated);
      announce(
        hasDates
          ? $t('frameleaf_people_dates_saved_for', { values: { name: nameOf(updated) } })
          : $t('frameleaf_people_dates_removed_for', { values: { name: nameOf(updated) } }),
      );
    }}
  />
{/if}

<style>
  /* template/src/people.css `.pl-page`, `.pl-toolbar`; styles.css `.people-header`. */
  .pl-header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-3) var(--fl-space-5);
    /* With the layout's own 8px, the prototype's 32px above the title. */
    padding: var(--fl-space-6) 0;
    /* With the page's 12px gap, 24px from the hairline to what follows. */
    margin-bottom: var(--fl-space-3);
    border-bottom: 1px solid var(--fl-border);
  }
  .pl-heading {
    min-width: 0;
  }
  .pl-heading h1 {
    margin: 0;
    color: var(--fl-text);
  }
  .pl-summary {
    margin: var(--fl-space-2) 0 0;
    color: var(--fl-muted);
    /* One subtitle size under every discovery page title (the prototype's 13px). */
    font-size: var(--fl-font-callout);
    line-height: 1.6;
  }
  .pl-toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-3) var(--fl-space-2);
  }
  .pl-toolbar input,
  .pl-toolbar select {
    min-height: var(--fl-control-height);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    background: var(--fl-raised);
    color: var(--fl-text);
    font: var(--fl-type-body);
  }
  .pl-toolbar input {
    flex: 1;
    min-width: 12rem;
    max-width: 24rem;
    padding: var(--fl-space-2) var(--fl-space-3);
  }
  .pl-toolbar input::placeholder {
    color: var(--fl-muted);
  }
  .pl-toolbar select {
    padding: 0 var(--fl-space-3);
  }
  .pl-toolbar input:focus-visible,
  .pl-toolbar select:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
  /* FL-874: quick-wins.css `.qw-chips`, `.qw-dot`, `.qw-chip-count`. */
  .pl-categories {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-2);
    margin-bottom: var(--fl-space-3);
  }
  .pl-categories :global(button) {
    gap: var(--fl-space-2);
  }
  .pl-dot {
    display: inline-block;
    flex: none;
    width: 10px;
    height: 10px;
    border-radius: 50%;
  }
  .pl-chip-count {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .pl-page {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-3);
    /* The one page gutter: the page area's 8px + --fl-page-inline = 24px desktop, 16px phone. */
    padding: 0 var(--fl-page-inline) 2.5rem;
  }
  /* FL-2141 (people.css `.pm-footer`): the selection bar stays at the foot of the window while the grid scrolls. */
  .pl-select-bar {
    position: sticky;
    bottom: 0;
    z-index: 5;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-3);
    margin: 0 calc(-1 * var(--fl-page-inline));
    padding: var(--fl-space-3) var(--fl-page-inline);
    background: color-mix(in srgb, var(--fl-canvas), transparent 8%);
    backdrop-filter: blur(12px);
    border-top: 1px solid var(--fl-border);
  }
  /* the bar sits on the window's edge: no page padding under it for cards to show through */
  .pl-page:has(.pl-select-bar) {
    padding-bottom: 0;
  }
  .pl-select-status {
    color: var(--fl-muted);
  }
  .pl-select-actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-2);
  }
  @media (max-width: 700px) {
    /* people.css:1011-1016: the controls take the row under the title, the search field its own line. */
    .pl-header {
      padding: var(--fl-space-2) 0 var(--fl-space-4);
      margin-bottom: var(--fl-space-1);
    }
    .pl-heading h1 {
      font-size: var(--fl-font-title);
    }
    .pl-toolbar {
      width: 100%;
    }
    .pl-toolbar input {
      flex: 1 1 100%;
      max-width: none;
    }
  }
  /* FL-707 P1: one top padding above every library-side page heading (28px, 16px on phones);
     the page area already adds 8px. */
  .pl-header {
    padding-top: calc(var(--fl-page-top) - var(--fl-space-2));
  }
</style>
