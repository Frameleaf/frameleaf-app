<script lang="ts">
  import {
    deleteMergeVerdict,
    deleteSplitVerdict,
    getAllPeople,
    getMergeSuggestions,
    getSplitSuggestions,
    mergePeople,
    PeopleSort,
    PersonMergeVerdict,
    PersonSplitVerdict,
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
    mdiAccountOffOutline,
    mdiAccountOutline,
    mdiAccountSearchOutline,
    mdiCallMerge,
    mdiCheckboxMultipleMarkedOutline,
    mdiDotsHorizontal,
    mdiEyeOffOutline,
    mdiEyeOutline,
    mdiFamilyTree,
    mdiPawOutline,
    mdiPencilOutline,
    mdiRestore,
    mdiTagMultipleOutline,
  } from '@mdi/js';
  import { onDestroy, onMount, untrack } from 'svelte';
  import { t } from '$lib/frameleaf/american';
  import { get } from 'svelte/store';
  import { goto } from '$app/navigation';
  import { page as currentRoute } from '$app/state';
  import { scrollMemory } from '$lib/actions/scroll-memory';
  import OnEvents from '$lib/components/OnEvents.svelte';
  import FrameleafButton from '$lib/components/frameleaf/Button.svelte';
  import EmptyState from '$lib/components/frameleaf/EmptyState.svelte';
  import type { PeoplePageTools } from '$lib/components/frameleaf/look2/PeoplePage.svelte';
  import Menu from '$lib/components/frameleaf/Menu.svelte';
  import MenuItem from '$lib/components/frameleaf/MenuItem.svelte';
  import BirthdayDialog from '$lib/components/frameleaf/people/BirthdayDialog.svelte';
  import ManageCategoriesDialog from '$lib/components/frameleaf/people/ManageCategoriesDialog.svelte';
  import MergePeopleDialog from '$lib/components/frameleaf/people/MergePeopleDialog.svelte';
  import MergeSelectedDialog from '$lib/components/frameleaf/people/MergeSelectedDialog.svelte';
  import MergeSuggestionBanner from '$lib/components/frameleaf/people/MergeSuggestionBanner.svelte';
  import MixedPersonBanner from '$lib/components/frameleaf/people/MixedPersonBanner.svelte';
  import PersonCard from '$lib/components/frameleaf/people/PersonCard.svelte';
  import ResetNotice from '$lib/components/frameleaf/people/ResetNotice.svelte';
  import ResetPeopleDialog from '$lib/components/frameleaf/people/ResetPeopleDialog.svelte';
  import UserPageLayout from '$lib/components/layouts/UserPageLayout.svelte';
  import { QueryParameter } from '$lib/constants';
  import { faceRecognitionWork, tonightLabel } from '$lib/frameleaf/background-work';
  import {
    asPeopleGridSort,
    filterPeopleByName,
    isUnnamedPerson,
    sortPeopleForGrid,
    type PeopleGridSort,
  } from '$lib/frameleaf/people';
  import { look } from '$lib/frameleaf/look.svelte';
  import { needsMergeConfirmation, personResets } from '$lib/frameleaf/person-resets.svelte';
  import { categoryColour, personCategories, refreshPersonCategories } from '$lib/frameleaf/person-categories.svelte';
  import { runningJobsSession } from '$lib/frameleaf/running-jobs-session.svelte';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import { toastAction, toastUndo } from '$lib/frameleaf/toast';
  import { ICON_SIZE } from '$lib/frameleaf/tokens';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { eventManager } from '$lib/managers/event-manager.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { Route } from '$lib/route';
  import { locale, peopleGridSort } from '$lib/stores/preferences.store';
  import { websocketEvents } from '$lib/stores/websocket';
  import { handlePromiseError } from '$lib/utils';
  import { withBase } from '$lib/utils/base-path';
  import { handleError } from '$lib/utils/handle-error';
  import type { PageData } from './$types';
  import PeopleInfiniteScroll from '$lib/components/frameleaf/people/PeopleInfiniteScroll.svelte';
  import { PEOPLE_PAGE_SIZE, WAITING_REFRESH_MS } from './people-page';

  interface PeoplePageProps {
    data: PageData;
  }

  type ActivePersonModal = {
    type: 'merge' | 'birthday';
    person: PersonResponseDto & { assetCount?: number };
    /** The person already chosen to merge into. */
    into?: string;
  };

  const DEBOUNCE_DELAY_MS = 250;

  let { data }: PeoplePageProps = $props();

  let mounted = true;
  const sessionGuard = authManager.captureSession();
  const isViewActive = () => mounted && sessionGuard();

  let peopleList = $state.raw<PeopleListItemDto[]>(untrack(() => data.people.people));
  let upcomingPage = $state<number | null>(untrack(() => (data.people.hasNextPage ? 2 : null)));
  let fetchedPageCount = 1;
  let isFetchingNextPage = $state(false);
  let isRefreshing = $state(false);
  let refreshError = $state(false);
  let isScanning = $state(untrack(() => data.people.scanning ?? false));

  let queryInput = $state(untrack(() => currentRoute.url.searchParams.get(QueryParameter.SEARCHED_PEOPLE) ?? ''));
  let committedQuery = $state(
    untrack(() => currentRoute.url.searchParams.get(QueryParameter.SEARCHED_PEOPLE)?.trim() ?? ''),
  );
  let hasServerSearch = $state(
    untrack(() => Boolean(currentRoute.url.searchParams.get(QueryParameter.SEARCHED_PEOPLE)?.trim())),
  );

  let sortOrder = $state<PeopleGridSort>(asPeopleGridSort(get(peopleGridSort)));
  let committedSort = $state<PeopleGridSort>(untrack(() => sortOrder));
  let revealHidden = $state(false);
  let renamingPersonId = $state<string | undefined>();
  let activeModal = $state<ActivePersonModal | undefined>();
  let modalOpen = $state(false);
  /** FL-2385: what to do with the people selected; a new object each time, so its dialog starts afresh. */
  let bulkModal = $state.raw<{ type: 'merge' | 'reset'; people: PeopleListItemDto[] }>();
  let bulkModalOpen = $state(false);

  let selectedCategoryIds = $state<string[]>([]);
  let categoriesDialogOpen = $state(false);

  let selectionMode = $state(false);
  let checkedIds = $state<string[]>([]);
  let rangeAnchorId: string | undefined;
  let bulkHiding = $state(false);

  let mergeQueue = $state<PersonMergeSuggestionDto[]>([]);
  let mergeBusy = $state(false);
  let splitQueue = $state<PersonSplitSuggestionDto[]>([]);
  let splitBusy = $state(false);

  let requestEpoch = 0;
  let activeRequest: AbortController | undefined;
  let pendingMutationMap: Map<string, PersonResponseDto> | undefined;

  const recognitionDisabled = $derived(!featureFlagsManager.value.facialRecognition);
  const faceQueueStatus = $derived(faceRecognitionWork(runningJobsSession.summary));
  const canManageQueues = $derived(runningJobsSession.summary.canManageQueues);

  const scanStatusBanner = $derived.by(() => {
    const withState = (state: string) => $t('frameleaf_people_scan_state_description', { values: { state } });
    switch (faceQueueStatus?.state) {
      case 'running': {
        return {
          title: $t('frameleaf_people_scanning_title'),
          message: $t('frameleaf_people_scanning_description'),
          showQueueLink: false,
        };
      }
      case 'paused': {
        return {
          title: $t('frameleaf_people_scan_paused_title'),
          message: $t('frameleaf_people_scan_paused_description'),
          showQueueLink: true,
        };
      }
      case 'tonight': {
        return {
          title: $t('frameleaf_people_scan_tonight_title'),
          message: withState(tonightLabel(faceQueueStatus.tonight?.startsAt ?? null, $t, $locale ?? undefined)),
          showQueueLink: false,
        };
      }
      case 'waiting':
      case 'stuck': {
        return {
          title: $t('frameleaf_people_scan_waiting_title'),
          message: withState($t(faceQueueStatus.statusKey ?? 'frameleaf_activity_work_up_next')),
          showQueueLink: faceQueueStatus.state === 'stuck',
        };
      }
      default: {
        return {
          title: $t('frameleaf_people_scan_pending_title'),
          message: $t('frameleaf_people_scan_pending_description'),
          showQueueLink: false,
        };
      }
    }
  });

  const displayNameFor = (person: { name: string }) => (isUnnamedPerson(person) ? $t('unnamed_person') : person.name);

  const notifyUser = (message: string, onUndo?: () => unknown) => {
    if (!sessionGuard()) {
      return;
    }
    if (onUndo) {
      toastUndo(message, onUndo);
    } else {
      toastManager.primary(message);
    }
  };

  const hiddenTotal = $derived(peopleList.filter((item) => item.isHidden).length);
  const visiblePeople = $derived(peopleList.filter((item) => revealHidden || !item.isHidden));

  const activeCategoryIds = $derived(
    selectedCategoryIds.filter((catId) => personCategories.list.some((category) => category.id === catId)),
  );

  const matchesActiveCategories = (person: PeopleListItemDto) =>
    activeCategoryIds.length === 0 || activeCategoryIds.some((catId) => person.categoryIds?.includes(catId));

  const categoryTotals = $derived(
    new Map(
      personCategories.list.map((category) => [
        category.id,
        visiblePeople.filter((person) => person.categoryIds?.includes(category.id)).length,
      ]),
    ),
  );

  const noOneInChosenCategories = $derived(
    activeCategoryIds.length > 0 &&
      visiblePeople.length > 0 &&
      visiblePeople.every((person) => !matchesActiveCategories(person)),
  );

  const displayedCards = $derived(
    sortPeopleForGrid(
      filterPeopleByName(
        visiblePeople.filter((person) => matchesActiveCategories(person)),
        queryInput,
      ),
      sortOrder,
    ),
  );

  const libraryIsEmpty = $derived(
    !upcomingPage && !hasServerSearch && !isRefreshing && !refreshError && peopleList.length === 0,
  );

  const headerSummary = $derived(
    [
      $t('frameleaf_people_count', { values: { count: visiblePeople.length } }),
      hiddenTotal > 0 && !revealHidden ? $t('frameleaf_people_hidden_count', { values: { count: hiddenTotal } }) : '',
    ]
      .filter(Boolean)
      .join(' · '),
  );

  const selectedCards = $derived.by(() => {
    const checked = new Set(checkedIds);
    return displayedCards.filter(({ id }) => checked.has(id));
  });
  const visibleUnnamedCards = $derived(displayedCards.filter((item) => isUnnamedPerson(item) && !item.isHidden));
  const cardsEligibleToHide = $derived(selectedCards.filter((item) => !item.isHidden));

  function mapSortToSdk(value: PeopleGridSort): PeopleSort {
    if (value === 'count') {
      return PeopleSort.Count;
    }
    if (value === 'recent') {
      return PeopleSort.Recent;
    }
    return PeopleSort.Name;
  }

  function buildPageParams(pageNumber?: number) {
    return {
      withHidden: true,
      ...(pageNumber && pageNumber > 1 && { page: pageNumber }),
      size: PEOPLE_PAGE_SIZE,
      sort: mapSortToSdk(committedSort),
      ...(committedQuery && { name: committedQuery }),
    };
  }

  function removeDeletedCategoryIds(removedIds: string[]) {
    if (removedIds.length === 0) {
      return;
    }
    peopleList = peopleList.map((person) =>
      person.categoryIds?.some((id) => removedIds.includes(id))
        ? { ...person, categoryIds: person.categoryIds.filter((id) => !removedIds.includes(id)) }
        : person,
    );
  }

  function toggleCategoryFilter(categoryId: string) {
    selectedCategoryIds = activeCategoryIds.includes(categoryId)
      ? activeCategoryIds.filter((id) => id !== categoryId)
      : [...activeCategoryIds, categoryId];
  }

  function applyPersonPatch(updated: PersonResponseDto) {
    if (!isViewActive()) {
      return;
    }
    peopleList = peopleList.map((item) => (item.id === updated.id ? { ...item, ...updated } : item));
    pendingMutationMap?.set(updated.id, updated);
  }

  async function fetchNextPage() {
    if (!upcomingPage || isFetchingNextPage || !isViewActive()) {
      return;
    }

    const targetPage = upcomingPage;
    activeRequest?.abort();
    const controller = new AbortController();
    activeRequest = controller;
    const epoch = ++requestEpoch;
    const stillCurrent = () => isViewActive() && epoch === requestEpoch && !controller.signal.aborted;

    isFetchingNextPage = true;
    try {
      const response = await getAllPeople(buildPageParams(targetPage), { signal: controller.signal });
      if (!stillCurrent()) {
        return;
      }

      const existingIds = new Set(peopleList.map(({ id }) => id));
      const freshItems = response.people.filter(({ id }) => !existingIds.has(id));
      peopleList = [...peopleList, ...freshItems];
      fetchedPageCount = Math.max(fetchedPageCount, targetPage);
      upcomingPage = response.hasNextPage && freshItems.length > 0 ? targetPage + 1 : null;
    } catch (error) {
      if (stillCurrent()) {
        upcomingPage = null;
        handleError(error, $t('errors.failed_to_load_people'));
      }
    } finally {
      if (epoch === requestEpoch) {
        isFetchingNextPage = false;
      }
    }
  }

  async function refreshPeople({ quiet = false, pages }: { quiet?: boolean; pages?: number } = {}) {
    if (!isViewActive()) {
      return;
    }

    activeRequest?.abort();
    const controller = new AbortController();
    activeRequest = controller;
    const epoch = ++requestEpoch;
    const stillCurrent = () => isViewActive() && epoch === requestEpoch && !controller.signal.aborted;

    const pageLimit = Math.max(1, pages ?? fetchedPageCount);
    const localMutations = new Map<string, PersonResponseDto>();
    pendingMutationMap = localMutations;
    isFetchingNextPage = false;

    if (!quiet) {
      isRefreshing = true;
      refreshError = false;
    }

    try {
      const collected: PeopleListItemDto[] = [];
      const seenIds = new Set<string>();
      let scanInProgress = false;
      let completedPages = 0;
      let morePagesAvailable = false;

      for (let pageIndex = 1; pageIndex <= pageLimit; pageIndex++) {
        const isFirst = pageIndex === 1;
        const signal = quiet
          ? AbortSignal.any([controller.signal, AbortSignal.timeout(WAITING_REFRESH_MS * 2)])
          : controller.signal;

        const response = await getAllPeople(buildPageParams(isFirst ? undefined : pageIndex), { signal });
        if (!stillCurrent()) {
          return;
        }

        if (isFirst) {
          scanInProgress = response.scanning ?? false;
        }

        const uniqueBatch = response.people.filter(({ id }) => !seenIds.has(id));
        for (const item of uniqueBatch) {
          seenIds.add(item.id);
          collected.push(item);
        }

        completedPages = pageIndex;
        morePagesAvailable = Boolean(response.hasNextPage) && uniqueBatch.length > 0;
        if (!morePagesAvailable) {
          break;
        }
      }

      peopleList =
        localMutations.size > 0
          ? collected.map((item) => (localMutations.has(item.id) ? { ...item, ...localMutations.get(item.id) } : item))
          : collected;
      isScanning = scanInProgress;
      fetchedPageCount = Math.max(1, completedPages);
      upcomingPage = morePagesAvailable ? completedPages + 1 : null;
      hasServerSearch = committedQuery !== '';
      refreshError = false;
    } catch (error) {
      if (!quiet && stillCurrent()) {
        refreshError = true;
        handleError(error, $t('errors.failed_to_load_people'));
      }
    } finally {
      if (pendingMutationMap === localMutations) {
        pendingMutationMap = undefined;
      }
      if (!quiet && epoch === requestEpoch) {
        isRefreshing = false;
      }
    }
  }

  $effect(() => {
    if (!isScanning || recognitionDisabled) {
      return;
    }

    const stopWatch = untrack(() => runningJobsSession.watch());
    let pollInFlight = false;
    const pollTimer = setInterval(() => {
      if (pollInFlight || document.visibilityState === 'hidden') {
        return;
      }
      pollInFlight = true;
      void refreshPeople({ quiet: true, pages: 1 }).finally(() => {
        pollInFlight = false;
      });
    }, WAITING_REFRESH_MS);

    return () => {
      clearInterval(pollTimer);
      stopWatch();
    };
  });

  $effect(() => {
    const chosenSort = sortOrder;
    if (chosenSort === untrack(() => committedSort)) {
      return;
    }
    untrack(() => {
      committedSort = chosenSort;
      peopleGridSort.set(chosenSort);
      if (upcomingPage !== null || hasServerSearch) {
        void refreshPeople({ pages: 1 });
      }
    });
  });

  $effect(() => {
    const normalized = queryInput.trim();
    if (normalized === untrack(() => committedQuery)) {
      return;
    }
    if (untrack(() => upcomingPage === null && !hasServerSearch)) {
      committedQuery = normalized;
      return;
    }
    const debounceHandle = setTimeout(() => {
      committedQuery = normalized;
      if (normalized !== '') {
        hasServerSearch = true;
      }
      void refreshPeople({ pages: 1 });
    }, DEBOUNCE_DELAY_MS);
    return () => clearTimeout(debounceHandle);
  });

  $effect(() => {
    if (
      displayedCards.length === 0 &&
      upcomingPage !== null &&
      !isFetchingNextPage &&
      queryInput.trim() === committedQuery
    ) {
      untrack(() => void fetchNextPage());
    }
  });

  onDestroy(() => {
    mounted = false;
    requestEpoch += 1;
    activeRequest?.abort();
  });

  onMount(() => {
    if (!recognitionDisabled) {
      handlePromiseError(fetchMergeSuggestions());
      handlePromiseError(fetchSplitSuggestions());
    }
    refreshPersonCategories().catch(() => {});

    return websocketEvents.on('on_person_thumbnail', (personId: string) => {
      if (peopleList.some((item) => item.id === personId)) {
        const timestamp = new Date().toISOString();
        peopleList = peopleList.map((item) => (item.id === personId ? { ...item, updatedAt: timestamp } : item));
      }
    });
  });

  const pairKeyFor = (entry: PersonMergeSuggestionDto) => [entry.person.id, entry.suggestion.id].sort().join('|');

  async function fetchMergeSuggestions() {
    try {
      const { suggestions } = await getMergeSuggestions();
      if (isViewActive()) {
        mergeQueue = suggestions;
      }
    } catch (error) {
      if (isViewActive()) {
        handleError(error, $t('errors.failed_to_load_people'));
      }
    }
  }

  function showMergedToast(removed: { name: string }, kept: { id: string; name: string }) {
    if (!sessionGuard()) {
      return;
    }
    const text = $t('frameleaf_people_merged_status', {
      values: { from: displayNameFor(removed), into: displayNameFor(kept) },
    });
    toastAction(text, {
      label: $t('frameleaf_people_merged_open'),
      onAction: () => goto(Route.viewPerson(kept, { previousRoute: Route.people() })),
    });
  }

  /** FL-2385: past the limit a suggestion is not one tap; the merge dialog asks whether the faces were checked. */
  function confirmMergeSuggestion({ person, suggestion }: PersonMergeSuggestionDto) {
    const [kept, removed] =
      isUnnamedPerson(person) && !isUnnamedPerson(suggestion) ? [suggestion, person] : [person, suggestion];
    activeModal = { type: 'merge', person: removed, into: kept.id };
    modalOpen = true;
  }

  function forgetSuggestionsAbout(removedId: string) {
    mergeQueue = mergeQueue.filter((item) => item.person.id !== removedId && item.suggestion.id !== removedId);
    splitQueue = splitQueue.filter((item) => item.person.id !== removedId);
  }

  async function acceptMergeSuggestion(entry: PersonMergeSuggestionDto) {
    if (!sessionGuard()) {
      return;
    }
    mergeBusy = true;
    try {
      const { personId: keptId, suggestionId: removedId } = await setMergeVerdict({
        personMergeVerdictCreateDto: {
          personId: entry.person.id,
          suggestionId: entry.suggestion.id,
          verdict: PersonMergeVerdict.Same,
        },
      });
      if (!sessionGuard()) {
        return;
      }

      const [kept, removed] =
        keptId === entry.person.id ? [entry.person, entry.suggestion] : [entry.suggestion, entry.person];

      forgetSuggestionsAbout(removedId);
      eventManager.emit('PersonFacesChange', { personIds: [keptId, removedId], removedPersonIds: [removedId] });
      showMergedToast(removed, kept);
      void refreshPeople();
    } catch (error) {
      if (!sessionGuard()) {
        return;
      }
      if (needsMergeConfirmation(error)) {
        confirmMergeSuggestion(entry);
      } else {
        handleError(error, $t('errors.unable_to_merge_people'));
      }
    } finally {
      mergeBusy = false;
    }
  }

  async function submitMergeVerdict(entry: PersonMergeSuggestionDto, verdict: PersonMergeVerdict) {
    if (!sessionGuard()) {
      return;
    }

    const pairPayload =
      verdict === PersonMergeVerdict.Ignore
        ? { personId: entry.person.id, suggestionId: entry.person.id }
        : { personId: entry.person.id, suggestionId: entry.suggestion.id };

    mergeBusy = true;
    try {
      await setMergeVerdict({ personMergeVerdictCreateDto: { ...pairPayload, verdict } });
    } catch (error) {
      if (sessionGuard()) {
        handleError(error, $t('frameleaf_people_verdict_error'));
      }
      return;
    } finally {
      mergeBusy = false;
    }

    if (!sessionGuard()) {
      return;
    }

    const targetKey = pairKeyFor(entry);
    const dismissed =
      verdict === PersonMergeVerdict.Ignore
        ? mergeQueue.filter((item) => item.person.id === entry.person.id || item.suggestion.id === entry.person.id)
        : [entry];
    const dismissedKeys = new Set(dismissed.map((item) => pairKeyFor(item)));
    mergeQueue = mergeQueue.filter((item) => !dismissedKeys.has(pairKeyFor(item)));

    const feedback =
      verdict === PersonMergeVerdict.Different
        ? $t('frameleaf_people_merge_suggestion_rejected_toast')
        : verdict === PersonMergeVerdict.Ignore
          ? $t('frameleaf_people_merge_suggestion_ignored_toast', { values: { name: displayNameFor(entry.person) } })
          : $t('frameleaf_people_merge_suggestion_later_toast');

    const revertVerdict = async () => {
      if (!sessionGuard()) {
        return;
      }
      try {
        await deleteMergeVerdict({ personMergeVerdictDeleteDto: pairPayload });
        if (!sessionGuard()) {
          return;
        }
        mergeQueue = [...dismissed, ...mergeQueue.filter((item) => pairKeyFor(item) !== targetKey)];
        toastManager.primary($t('frameleaf_people_verdict_undone'));
      } catch (error) {
        if (sessionGuard()) {
          handleError(error, $t('frameleaf_people_verdict_error'));
        }
      }
    };

    toastUndo(feedback, () => void revertVerdict());
  }

  async function fetchSplitSuggestions() {
    try {
      const { suggestions } = await getSplitSuggestions();
      if (isViewActive()) {
        splitQueue = suggestions;
      }
    } catch (error) {
      if (isViewActive()) {
        handleError(error, $t('errors.failed_to_load_people'));
      }
    }
  }

  async function submitSplitVerdict(entry: PersonSplitSuggestionDto, verdict: PersonSplitVerdict) {
    if (!sessionGuard()) {
      return;
    }

    const targetId = entry.person.id;
    const unnamed = isUnnamedPerson(entry.person);
    const personName = entry.person.name;
    let createdPersonId: string | null;
    let movedCount: number;

    splitBusy = true;
    try {
      const result = await setSplitVerdict({ personSplitVerdictCreateDto: { personId: targetId, verdict } });
      createdPersonId = result.newPersonId;
      movedCount = result.movedFaceCount;
    } catch (error) {
      if (sessionGuard()) {
        handleError(error, $t('frameleaf_people_verdict_error'));
        await fetchSplitSuggestions();
      }
      return;
    } finally {
      splitBusy = false;
    }

    if (!sessionGuard()) {
      return;
    }

    splitQueue = splitQueue.filter((item) => item.person.id !== targetId);

    if (verdict !== PersonSplitVerdict.Split || !createdPersonId) {
      const feedback =
        verdict === PersonSplitVerdict.Same
          ? unnamed
            ? $t('frameleaf_people_split_suggestion_same_toast_unnamed')
            : $t('frameleaf_people_split_suggestion_same_toast', { values: { name: personName } })
          : unnamed
            ? $t('frameleaf_people_split_suggestion_later_toast_unnamed')
            : $t('frameleaf_people_split_suggestion_later_toast', { values: { name: personName } });

      const revertSplitVerdict = async () => {
        if (!sessionGuard()) {
          return;
        }
        try {
          await deleteSplitVerdict({ personSplitVerdictDeleteDto: { personId: targetId } });
          if (!sessionGuard()) {
            return;
          }
          splitQueue = [entry, ...splitQueue.filter((item) => item.person.id !== targetId)];
          toastManager.primary($t('frameleaf_people_verdict_undone'));
        } catch (error) {
          if (sessionGuard()) {
            handleError(error, $t('frameleaf_people_verdict_error'));
          }
        }
      };

      toastUndo(feedback, () => void revertSplitVerdict());
      return;
    }

    eventManager.emit('PersonFacesChange', { personIds: [targetId, createdPersonId], removedPersonIds: [] });
    const splitTargetId = createdPersonId;

    const revertSplit = async () => {
      if (!sessionGuard()) {
        return;
      }
      try {
        const mergeOutcome = await mergePeople({ mergePersonDto: { ids: [targetId, splitTargetId], undoSplit: true } });
        if (!mergeOutcome.find(({ id }) => id === splitTargetId)?.success) {
          throw new Error('Could not merge split person back');
        }
        if (!sessionGuard()) {
          return;
        }
        eventManager.emit('PersonFacesChange', {
          personIds: [targetId, splitTargetId],
          removedPersonIds: [splitTargetId],
        });
        toastManager.primary($t('frameleaf_people_split_suggestion_undone'));
        await refreshPeople();
      } catch (error) {
        if (sessionGuard()) {
          handleError(error, $t('frameleaf_people_split_suggestion_undo_error'));
        }
      }
    };

    toastUndo(
      unnamed
        ? $t('frameleaf_people_split_suggestion_split_toast_unnamed', { values: { count: movedCount } })
        : $t('frameleaf_people_split_suggestion_split_toast', { values: { count: movedCount, name: personName } }),
      () => void revertSplit(),
    );
    await refreshPeople();
  }

  async function updatePersonHidden(person: PeopleListItemDto, isHidden: boolean, allowUndo = true) {
    if (!sessionGuard()) {
      return;
    }
    try {
      applyPersonPatch(await updatePerson({ id: person.id, personUpdateDto: { isHidden } }));
      notifyUser(
        isHidden
          ? $t('frameleaf_people_hidden_status', { values: { name: displayNameFor(person) } })
          : $t('frameleaf_people_shown_status', { values: { name: displayNameFor(person) } }),
        allowUndo ? () => void updatePersonHidden(person, !isHidden, false) : undefined,
      );
    } catch (error) {
      if (sessionGuard()) {
        handleError(error, $t('errors.unable_to_hide_person'));
      }
    }
  }

  function exitSelectionMode() {
    selectionMode = false;
    checkedIds = [];
    rangeAnchorId = undefined;
  }

  /** Only those an action was about: in 2.0 more may be ticked, on another tab or since. */
  function leaveSelection(asked: { id: string }[]) {
    const settled = new Set(asked.map(({ id }) => id));
    const left = look.isV2 ? checkedIds.filter((id) => !settled.has(id)) : [];
    if (left.length > 0) {
      checkedIds = left;
    } else {
      exitSelectionMode();
    }
  }

  function toggleCardSelection(person: PeopleListItemDto, extendRange: boolean) {
    if (bulkHiding) {
      return;
    }
    const orderedIds = displayedCards.map(({ id }) => id);
    const startIdx = rangeAnchorId === undefined ? -1 : orderedIds.indexOf(rangeAnchorId);
    const targetIdx = orderedIds.indexOf(person.id);

    if (extendRange && startIdx !== -1) {
      const span = orderedIds.slice(Math.min(startIdx, targetIdx), Math.max(startIdx, targetIdx) + 1);
      checkedIds = [...new Set([...checkedIds, ...span])];
    } else if (checkedIds.includes(person.id)) {
      checkedIds = checkedIds.filter((id) => id !== person.id);
    } else {
      checkedIds = [...checkedIds, person.id];
    }
    rangeAnchorId = person.id;
  }

  async function batchSetHidden(ids: string[], isHidden: boolean) {
    const response = await updatePeople({ peopleUpdateDto: { people: ids.map((id) => ({ id, isHidden })) } });
    const succeededIds = new Set(response.filter(({ success }) => success).map(({ id }) => id));
    if (isViewActive()) {
      peopleList = peopleList.map((item) => (succeededIds.has(item.id) ? { ...item, isHidden } : item));
      for (const item of peopleList) {
        if (succeededIds.has(item.id)) {
          pendingMutationMap?.set(item.id, item);
        }
      }
    }
    return { updated: [...succeededIds], failed: ids.length - succeededIds.size };
  }

  /** Hides exactly the people given: those the button or the dialog counted. */
  async function hideSelectedPeople(asked: PeopleListItemDto[] = selectedCards) {
    const targetIds = asked.filter((item) => !item.isHidden).map(({ id }) => id);
    if (!sessionGuard() || bulkHiding || targetIds.length === 0) {
      return;
    }
    bulkHiding = true;
    try {
      const { updated, failed } = await batchSetHidden(targetIds, true);
      if (!sessionGuard()) {
        return;
      }
      leaveSelection(asked);
      if (failed > 0) {
        toastManager.warning($t('frameleaf_people_bulk_hide_failed', { values: { count: failed } }));
      }
      if (updated.length > 0) {
        notifyUser($t('frameleaf_people_bulk_hidden_status', { values: { count: updated.length } }), async () => {
          try {
            const restored = await batchSetHidden(updated, false);
            if (restored.failed > 0 && sessionGuard()) {
              toastManager.warning($t('frameleaf_people_bulk_show_failed', { values: { count: restored.failed } }));
            }
            if (restored.updated.length > 0) {
              notifyUser($t('frameleaf_people_bulk_shown_status', { values: { count: restored.updated.length } }));
            }
          } catch (error) {
            if (sessionGuard()) {
              handleError(error, $t('errors.unable_to_change_visibility', { values: { count: updated.length } }));
            }
          }
        });
      }
    } catch (error) {
      if (sessionGuard()) {
        handleError(error, $t('errors.unable_to_change_visibility', { values: { count: targetIds.length } }));
      }
    } finally {
      bulkHiding = false;
    }
  }

  async function updatePersonFavorite(person: PeopleListItemDto, isFavorite: boolean, allowUndo = true) {
    if (!sessionGuard()) {
      return;
    }
    try {
      applyPersonPatch(await updatePerson({ id: person.id, personUpdateDto: { isFavorite } }));
      notifyUser(
        isFavorite
          ? $t('frameleaf_people_favorited_status', { values: { name: displayNameFor(person) } })
          : $t('frameleaf_people_unfavorited_status', { values: { name: displayNameFor(person) } }),
        allowUndo ? () => void updatePersonFavorite(person, !isFavorite, false) : undefined,
      );
    } catch (error) {
      if (sessionGuard()) {
        handleError(error, $t('errors.unable_to_add_remove_favorites', { values: { favorite: !isFavorite } }));
      }
    }
  }

  function showBulkModal(type: 'merge' | 'reset', people: PeopleListItemDto[]) {
    bulkModal = { type, people };
    bulkModalOpen = true;
  }

  async function finishBulkMerge(target: PeopleListItemDto, mergedIds: string[], asked: PeopleListItemDto[]) {
    leaveSelection(asked);
    for (const id of mergedIds) {
      forgetSuggestionsAbout(id);
    }
    notifyUser(
      $t('frameleaf_people_merged_count_status', { values: { count: mergedIds.length, name: displayNameFor(target) } }),
      () =>
        personResets
          .undoMerge(target.id, mergedIds)
          .catch((error: unknown) => handleError(error, $t('frameleaf_people_correction_undo_error'))),
    );
    await refreshPeople();
  }
  function showPersonModal(type: 'merge' | 'birthday', person: PeopleListItemDto) {
    activeModal = { type, person };
    modalOpen = true;
  }

  async function commitRename(nextName: string, person: PeopleListItemDto, allowUndo = true) {
    if (!sessionGuard() || nextName === person.name) {
      return;
    }
    try {
      applyPersonPatch(await updatePerson({ id: person.id, personUpdateDto: { name: nextName } }));
      const message = nextName
        ? isUnnamedPerson(person)
          ? $t('frameleaf_people_named_status', { values: { name: nextName } })
          : $t('frameleaf_people_renamed_status', { values: { from: person.name, to: nextName } })
        : $t('frameleaf_people_name_removed_status');

      notifyUser(
        message,
        allowUndo ? () => void commitRename(person.name, { ...person, name: nextName }, false) : undefined,
      );

      if (!isViewActive() || recognitionDisabled) {
        return;
      }

      await fetchMergeSuggestions();
      const matchesRenamed = (entry: PersonMergeSuggestionDto) =>
        entry.distance === 0 && (entry.person.id === person.id || entry.suggestion.id === person.id);
      mergeQueue = [
        ...mergeQueue.filter((entry) => matchesRenamed(entry)),
        ...mergeQueue.filter((entry) => !matchesRenamed(entry)),
      ];
    } catch (error) {
      if (sessionGuard()) {
        handleError(error, $t('errors.unable_to_save_name'));
      }
    }
  }

  /** What the 2.0 page draws and does; the classic markup below reads the same state. */
  const tools: PeoplePageTools = {
    get people() {
      return peopleList;
    },
    get sort() {
      return sortOrder;
    },
    set sort(value) {
      sortOrder = value;
    },
    get showHidden() {
      return revealHidden;
    },
    set showHidden(value) {
      revealHidden = value;
    },
    get hasNextPage() {
      return upcomingPage !== null;
    },
    get loading() {
      return isFetchingNextPage || isRefreshing;
    },
    loadNextPage: () => void fetchNextPage(),
    get selecting() {
      return selectionMode;
    },
    set selecting(value) {
      selectionMode = value;
    },
    get checkedIds() {
      return checkedIds;
    },
    set checkedIds(value) {
      checkedIds = value;
    },
    exitSelection: exitSelectionMode,
    // One question at a time: suggestions wait while a person needs a look or a reset is being shown.
    get asking() {
      return !recognitionDisabled && personResets.shown.length === 0 && personResets.toCheck.length === 0;
    },
    get merges() {
      return mergeQueue;
    },
    get splits() {
      return splitQueue;
    },
    get answering() {
      return mergeBusy || splitBusy;
    },
    acceptMerge: acceptMergeSuggestion,
    answerMerge: submitMergeVerdict,
    answerSplit: submitSplitVerdict,
    rename: commitRename,
    favorite: (person) => updatePersonFavorite(person, !person.isFavorite),
    saveHidden: batchSetHidden,
    askAbout: showBulkModal,
    mergeInto: (person) => showPersonModal('merge', person),
    dates: (person) => showPersonModal('birthday', person),
    editCategories: () => (categoriesDialogOpen = true),
    changed: applyPersonPatch,
    mergedAway: (id) => {
      forgetSuggestionsAbout(id);
      void refreshPeople();
    },
    empty: nobodyFound,
    notice,
  };
</script>

<OnEvents onPersonUpdate={applyPersonPatch} onPersonResetFinish={() => void refreshPeople()} />

{#snippet nobodyFound()}
  {#if recognitionDisabled}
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
  {:else if isScanning}
    <EmptyState
      icon={mdiAccountSearchOutline}
      title={scanStatusBanner.title}
      message={scanStatusBanner.message}
      action={scanStatusBanner.showQueueLink && canManageQueues
        ? { label: $t('frameleaf_activity_work_settings'), href: commandCenterUrl('processing', 'queues') }
        : undefined}
    />
  {:else}
    <EmptyState
      icon={mdiAccountOutline}
      title={$t('frameleaf_people_empty_title')}
      message={$t('frameleaf_people_empty_description')}
    />
  {/if}
{/snippet}

{#snippet notice()}<ResetNotice />{/snippet}

<UserPageLayout use={[[scrollMemory, { routeStartsWith: Route.people() }]]}>
  {#if look.isV2}
    {#await import('$lib/components/frameleaf/look2/PeoplePage.svelte') then { default: People2 }}
      <!-- Somebody who turned People off still has their pets here. -->
      <People2 page={authManager.preferences.people.enabled ? tools : undefined} bind:search={queryInput} />
    {/await}
  {:else}
    {@render classic()}
  {/if}
</UserPageLayout>

{#snippet classic()}
  <section class="pl-page" aria-label={$t('frameleaf_people_library_label')}>
    <header class="pl-header">
      <div class="pl-heading">
        <h1 class="fl-type-display">{$t('people')}</h1>
        {#if headerSummary}
          <p class="pl-summary">{headerSummary}</p>
        {/if}
      </div>

      <div class="pl-toolbar">
        {#if !libraryIsEmpty}
          <input
            type="search"
            aria-label={$t('frameleaf_people_find_a_person')}
            placeholder={$t('frameleaf_people_find_a_person')}
            bind:value={queryInput}
          />
          <select aria-label={$t('frameleaf_people_sort')} bind:value={sortOrder}>
            <option value="name">{$t('name')}</option>
            <option value="count">{$t('frameleaf_people_sort_count')}</option>
            <option value="recent">{$t('frameleaf_people_sort_recent')}</option>
          </select>

          <FrameleafButton
            pressed={selectionMode}
            disabled={bulkHiding}
            onclick={() => {
              if (selectionMode) {
                exitSelectionMode();
              } else {
                selectionMode = true;
                renamingPersonId = undefined;
              }
            }}
          >
            <Icon icon={mdiCheckboxMultipleMarkedOutline} size={ICON_SIZE.lg} aria-hidden="true" />
            {$t('select')}
          </FrameleafButton>

          <FrameleafButton onclick={() => goto(withBase('/people/manage'))}>
            <Icon icon={mdiAccountMultipleOutline} size={ICON_SIZE.lg} aria-hidden="true" />
            {$t('frameleaf_people_manage')}
          </FrameleafButton>
        {/if}

        <Menu label={$t('frameleaf_people_more_label')} align="end">
          {#snippet trigger()}
            <Icon icon={mdiDotsHorizontal} size={ICON_SIZE.lg} aria-hidden="true" />
          {/snippet}
          {#if !libraryIsEmpty}
            <MenuItem onSelect={() => (revealHidden = !revealHidden)}>
              <Icon icon={revealHidden ? mdiEyeOffOutline : mdiEyeOutline} size="16" aria-hidden="true" />
              <span>{revealHidden ? $t('frameleaf_people_hide_hidden') : $t('frameleaf_people_show_hidden')}</span>
            </MenuItem>
            <MenuItem onSelect={() => void goto(Route.familyTree())}>
              <Icon icon={mdiFamilyTree} size="16" aria-hidden="true" />
              <span>{$t('frameleaf_family_tree')}</span>
            </MenuItem>
          {/if}
          <MenuItem onSelect={() => void goto(Route.pets())}>
            <Icon icon={mdiPawOutline} size="16" aria-hidden="true" />
            <span>{$t('frameleaf_pets_title')}</span>
          </MenuItem>
        </Menu>
      </div>
    </header>

    {#if !libraryIsEmpty && personCategories.loaded}
      <div class="pl-categories" role="group" aria-label={$t('frameleaf_person_categories_show')}>
        {#if personCategories.list.length > 0}
          <FrameleafButton pressed={activeCategoryIds.length === 0} onclick={() => (selectedCategoryIds = [])}>
            {$t('frameleaf_person_categories_everyone')}
          </FrameleafButton>
          {#each personCategories.list as category, idx (category.id)}
            <FrameleafButton
              pressed={activeCategoryIds.includes(category.id)}
              onclick={() => toggleCategoryFilter(category.id)}
            >
              <span class="pl-dot" style:background={categoryColour(category, idx)} aria-hidden="true"></span>
              {category.name}
              <small class="pl-chip-count">{(categoryTotals.get(category.id) ?? 0).toLocaleString($locale)}</small>
            </FrameleafButton>
          {/each}
        {/if}

        <FrameleafButton onclick={() => (categoriesDialogOpen = true)}>
          <Icon icon={mdiPencilOutline} size={ICON_SIZE.lg} aria-hidden="true" />
          {$t('frameleaf_person_categories_edit')}
        </FrameleafButton>
      </div>
    {/if}

    <ResetNotice />

    <!-- One question at a time: suggestions wait while a person needs a look or a reset is being shown. -->
    {#if recognitionDisabled || personResets.shown.length > 0 || personResets.toCheck.length > 0}
      <!-- nothing to ask -->
    {:else if mergeQueue.length > 0}
      <MergeSuggestionBanner
        suggestion={mergeQueue[0]}
        remaining={mergeQueue.length - 1}
        busy={mergeBusy}
        onAccept={() => acceptMergeSuggestion(mergeQueue[0])}
        onReject={() => submitMergeVerdict(mergeQueue[0], PersonMergeVerdict.Different)}
        onSkip={() => submitMergeVerdict(mergeQueue[0], PersonMergeVerdict.Later)}
        onIgnore={() => submitMergeVerdict(mergeQueue[0], PersonMergeVerdict.Ignore)}
      />
    {:else if splitQueue.length > 0}
      <MixedPersonBanner
        suggestion={splitQueue[0]}
        remaining={splitQueue.length - 1}
        busy={splitBusy}
        onSplit={() => submitSplitVerdict(splitQueue[0], PersonSplitVerdict.Split)}
        onSame={() => submitSplitVerdict(splitQueue[0], PersonSplitVerdict.Same)}
        onSkip={() => submitSplitVerdict(splitQueue[0], PersonSplitVerdict.Later)}
      />
    {/if}

    {#if displayedCards.length > 0}
      <PeopleInfiniteScroll
        people={displayedCards}
        hasNextPage={upcomingPage !== null}
        loadNextPage={() => void fetchNextPage()}
      >
        {#snippet children({ person })}
          <PersonCard
            {person}
            editing={renamingPersonId === person.id}
            onOpen={() => goto(Route.viewPerson(person, { previousRoute: Route.people() }))}
            onStartRename={() => (renamingPersonId = person.id)}
            onCommitRename={async (nextName) => {
              renamingPersonId = undefined;
              await commitRename(nextName, person);
            }}
            onCancelRename={() => (renamingPersonId = undefined)}
            onToggleFavorite={() => updatePersonFavorite(person, !person.isFavorite)}
            onToggleHide={() => updatePersonHidden(person, !person.isHidden)}
            onMerge={() => showPersonModal('merge', person)}
            onReset={() => showBulkModal('reset', [person])}
            resetting={personResets.isActive(person.id)}
            onSetBirthday={() => showPersonModal('birthday', person)}
            selecting={selectionMode}
            selected={selectionMode && checkedIds.includes(person.id)}
            onToggleSelect={(event) => toggleCardSelection(person, event.shiftKey)}
          />
        {/snippet}
      </PeopleInfiniteScroll>
    {:else if !upcomingPage && !hasServerSearch && peopleList.length === 0 && recognitionDisabled}
      {@render nobodyFound()}
    {:else if !upcomingPage && !hasServerSearch && peopleList.length === 0 && isScanning}
      {@render nobodyFound()}
    {:else if !upcomingPage && noOneInChosenCategories}
      <EmptyState icon={mdiTagMultipleOutline} message={$t('frameleaf_person_categories_nobody')} />
    {:else if !upcomingPage && queryInput.trim()}
      <EmptyState icon={mdiAccountSearchOutline} message={$t('frameleaf_people_no_match')} />
    {:else if !upcomingPage && hiddenTotal > 0}
      <EmptyState icon={mdiEyeOffOutline} message={$t('frameleaf_people_everyone_hidden')} />
    {:else if !upcomingPage}
      {@render nobodyFound()}
    {/if}

    {#if selectionMode}
      <footer class="pl-select-bar" aria-label={$t('frameleaf_people_selection_label')}>
        <span class="pl-select-status" role="status" aria-live="polite">
          {selectedCards.length > 0
            ? $t('frameleaf_people_selected_count', { values: { count: selectedCards.length } })
            : $t('frameleaf_people_select_hint')}
        </span>

        <div class="pl-select-actions">
          {#if visibleUnnamedCards.length > 0}
            <FrameleafButton
              disabled={bulkHiding}
              onclick={() => {
                checkedIds = [...new Set([...checkedIds, ...visibleUnnamedCards.map(({ id }) => id)])];
              }}
            >
              <Icon icon={mdiAccountOffOutline} size={ICON_SIZE.lg} aria-hidden="true" />
              {$t('frameleaf_people_select_unnamed', { values: { count: visibleUnnamedCards.length } })}
            </FrameleafButton>
          {/if}

          <FrameleafButton disabled={bulkHiding} onclick={exitSelectionMode}>{$t('cancel')}</FrameleafButton>

          <FrameleafButton
            disabled={selectedCards.length < 2 || bulkHiding}
            onclick={() => showBulkModal('merge', selectedCards)}
          >
            <Icon icon={mdiCallMerge} size={ICON_SIZE.lg} aria-hidden="true" />
            {$t('frameleaf_people_merge_selected')}
          </FrameleafButton>
          <FrameleafButton
            disabled={selectedCards.length === 0 || bulkHiding}
            onclick={() => showBulkModal('reset', selectedCards)}
          >
            <Icon icon={mdiRestore} size={ICON_SIZE.lg} aria-hidden="true" />
            {$t('frameleaf_people_reset')}
          </FrameleafButton>

          <FrameleafButton
            variant="primary"
            disabled={cardsEligibleToHide.length === 0 || bulkHiding}
            onclick={() => void hideSelectedPeople()}
          >
            <Icon icon={mdiEyeOffOutline} size={ICON_SIZE.lg} aria-hidden="true" />
            {$t('frameleaf_people_hide_selected', { values: { count: cardsEligibleToHide.length } })}
          </FrameleafButton>
        </div>
      </footer>
    {/if}
  </section>
{/snippet}

<ManageCategoriesDialog
  bind:open={categoriesDialogOpen}
  people={visiblePeople}
  onSaved={(_, removedIds) => {
    removeDeletedCategoryIds(removedIds);
    notifyUser($t('frameleaf_person_categories_saved'));
  }}
  onPartlySaved={removeDeletedCategoryIds}
/>

{#if bulkModal}
  {#key bulkModal}
    {#if bulkModal.type === 'reset'}
      <ResetPeopleDialog people={bulkModal.people} bind:open={bulkModalOpen} onStarted={leaveSelection} />
    {:else}
      <MergeSelectedDialog
        people={bulkModal.people}
        bind:open={bulkModalOpen}
        onMerged={(target, mergedIds, asked) => void finishBulkMerge(target, mergedIds, asked)}
        onHide={() => void hideSelectedPeople(bulkModal?.people)}
      />
    {/if}
  {/key}
{/if}

{#if activeModal?.type === 'merge'}
  <MergePeopleDialog
    person={activeModal.person}
    initialChoice={activeModal.into}
    bind:open={modalOpen}
    onMerged={async (survivor) => {
      forgetSuggestionsAbout(activeModal!.person.id);
      showMergedToast(activeModal!.person, survivor);
      await refreshPeople();
    }}
  />
{:else if activeModal?.type === 'birthday'}
  <BirthdayDialog
    person={activeModal.person}
    bind:open={modalOpen}
    onSaved={(updated, hasDates) => {
      applyPersonPatch(updated);
      notifyUser(
        hasDates
          ? $t('frameleaf_people_dates_saved_for', { values: { name: displayNameFor(updated) } })
          : $t('frameleaf_people_dates_removed_for', { values: { name: displayNameFor(updated) } }),
      );
    }}
  />
{/if}

<style>
  .pl-page {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-3);
    padding: 0 var(--fl-page-inline) 2.5rem;
  }

  .pl-page:has(.pl-select-bar) {
    padding-bottom: 0;
  }

  .pl-header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-3) var(--fl-space-5);
    padding: calc(var(--fl-page-top) - var(--fl-space-2)) 0 var(--fl-space-6);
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

  .pl-select-status {
    color: var(--fl-muted);
  }

  .pl-select-actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-2);
  }

  @media (max-width: 700px) {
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
</style>
