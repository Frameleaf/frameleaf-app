<script lang="ts">
  import { formatDate, formatLuxon } from '$lib/frameleaf/date-format';
  import { locale } from '$lib/stores/preferences.store';
  import { DateTime } from 'luxon';
  /**
   * Your trash (FL-47), ported from the design template's `TrashManager.jsx`.
   *
   * An owner-only asset browser over the real trash: summary, retention, search, media and sort
   * filters, selection, quick restore, a preview, and permanent deletion behind a typed
   * confirmation. The template kept a sample trash in localStorage; this page reads the server's
   * own view of the trash (`getTrashSummary`, `getTrashItems`) and changes it only through a review
   * (`reviewTrash`) and an apply of that review (`applyTrashReview`), which the server refuses with
   * 409 when anything changed in between.
   *
   * What the page may show is the server's decision: Locked media only while this session is
   * unlocked, never another account's items, and nothing the owner's privacy filters hide. The page
   * reloads when the session is locked or unlocked, and when another tab, the viewer or a background
   * job trashes, restores or removes something.
   */
  import { goto } from '$app/navigation';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Hero from '$lib/components/frameleaf/settings/kit/Hero.svelte';
  import KitPage from '$lib/components/frameleaf/settings/kit/KitPage.svelte';
  import Notice from '$lib/components/frameleaf/settings/kit/Notice.svelte';
  import Pill from '$lib/components/frameleaf/settings/kit/Pill.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import EmptyState from '$lib/components/frameleaf/EmptyState.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import Skeleton from '$lib/components/frameleaf/Skeleton.svelte';
  import TypedConfirmation from '$lib/components/frameleaf/settings/TypedConfirmation.svelte';
  import { matchesTyped } from '$lib/components/frameleaf/settings/typed-confirmation';
  import { animateFlip, canAnimate, dock, FLIP_TILE_LIMIT, leave } from '$lib/frameleaf/motion';
  import { formatBytes } from '$lib/frameleaf/format-bytes';
  import { sessionAccess } from '$lib/frameleaf/session-access.svelte';
  import { VirtualGridWindow } from '$lib/frameleaf/virtual-grid.svelte';
  import {
    deleteConfirmationPhrase,
    isStaleReview,
    mergeTrashPage,
    pruneSelection,
    remainingNames,
    toggleSelection,
    TRASH_MAX_PAGE_SIZE,
    TRASH_PAGE_SIZE,
    TRASH_SELECTION_LIMIT,
    TRASH_SOON_DAYS,
    trashAgeLabel,
    trashBookmarkFilter,
    trashGoingWithin,
    trashTargets,
    trashKind,
    trashTimeLeft,
    trashTypeFilter,
    withoutIds,
    type TrashMediaFilter,
    type TrashTargets,
  } from '$lib/frameleaf/trash';
  import { libraryReferenceUrl } from '$lib/frameleaf/library-reference';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { eventManager } from '$lib/managers/event-manager.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { serverConfigManager } from '$lib/managers/server-config-manager.svelte';
  import { websocketEvents, type AssetLocalEffectsV1 } from '$lib/stores/websocket';
  import { getAssetMediaUrl } from '$lib/utils';
  import {
    applyTrashReview,
    AssetMediaSize,
    AssetTypeEnum,
    getTrashItems,
    getTrashSummary,
    LibraryScope,
    reviewTrash,
    TrashBookmarkFilter,
    TrashItemSort,
    TrashReviewAction,
    type TrashItemResponseDto,
    type TrashReviewResponseDto,
    type TrashSummaryResponseDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiBackupRestore,
    mdiCheck,
    mdiCheckCircleOutline,
    mdiClose,
    mdiDeleteOutline,
    mdiTrashCanOutline,
    mdiDeleteRestore,
    mdiLinkVariant,
    mdiMagnify,
    mdiMovieOpenOutline,
  } from '@mdi/js';
  import { onDestroy, onMount, untrack } from 'svelte';
  import { t } from 'svelte-i18n';

  type Props = {
    /** The rows on the page, for the viewer's next and previous item. */
    items?: TrashItemResponseDto[];
  };

  let { items = $bindable([]) }: Props = $props();

  /** `ids`: the chosen rows; `chosen`: the same set as the request names it. */
  type Review = TrashReviewResponseDto & { ids?: string[]; chosen: ReturnType<typeof requestOf> };

  let summary = $state<TrashSummaryResponseDto | null>(null);
  let total = $state(0);
  let nextPage = $state<string | null>(null);
  let pageSize = $state(TRASH_PAGE_SIZE);
  let loading = $state(true);
  let loadFailed = $state(false);

  let query = $state('');
  let appliedQuery = $state('');
  let media = $state<TrashMediaFilter>('all');
  // FL-519: what goes first leads, so nothing is lost by surprise.
  let sort = $state<TrashItemSort>(TrashItemSort.Soonest);

  let selected = $state.raw<string[]>([]);
  let notice = $state('');
  /** What the last restore put back, so it can be undone while its notice is shown. */
  let undoIds = $state<TrashTargets | null>(null);
  let error = $state('');
  let busy = $state(false);

  let review = $state<Review | null>(null);
  let reviewOpen = $state(false);
  let reviewError = $state('');
  let confirmation = $state('');

  let inspect = $state<TrashItemResponseDto | null>(null);
  let inspectOpen = $state(false);

  /** Discards answers to requests a newer one has replaced. */
  let generation = 0;
  /** Bumped only when the view starts over (filters, lock): background reloads do not cancel a review. */
  let viewGeneration = 0;
  const localSequences = new Map<string, bigint>();
  let queryTimer: ReturnType<typeof setTimeout> | undefined;
  let reloadTimer: ReturnType<typeof setTimeout> | undefined;

  const trashEnabled = $derived(featureFlagsManager.value.trash);
  const days = $derived(serverConfigManager.value.trashDays);
  /** FL-2026: saved links wait here beside photos and videos; the server counts them apart. */
  const linkCount = $derived(summary?.bookmarks?.count ?? 0);
  const available = $derived((summary?.count ?? 0) + linkCount);
  const nextGoesAt = $derived(
    [summary?.nextGoesAt, summary?.bookmarks?.nextGoesAt]
      .filter((at): at is string => !!at)
      .sort((a, b) => Date.parse(a) - Date.parse(b))[0],
  );
  /** FL-2026: with the Trash off photos go tonight, but saved links may be kept longer: until then, or null. */
  const linksKeptUntil = $derived.by(() => {
    const at = summary?.bookmarks?.nextGoesAt;
    return !trashEnabled && at && Date.parse(at) > Date.now() + 86_400_000 ? at : null;
  });
  /**
   * "8 files and 2 saved links", leaving out whichever there are none of. FL-2236: the Trash holds fonts, design files
   * and audio beside photos and videos, so they are counted as items and files, never as "photos and videos".
   */
  const inWords = (count: number, links: number) => {
    const media = $t('frameleaf_trash_count_media', { values: { count: count - links } });
    const saved = $t('frameleaf_trash_count_links', { values: { count: links } });
    if (links === 0) {
      return media;
    }
    return count === links ? saved : $t('frameleaf_trash_count_both', { values: { media, links: saved } });
  };
  const heroTitle = $derived(
    available === 0
      ? $t('frameleaf_trash_hero_empty_title')
      : linkCount === 0
        ? $t('frameleaf_trash_hero_title', { values: { count: available } })
        : linkCount === available
          ? $t('frameleaf_trash_hero_title_links', { values: { count: linkCount } })
          : $t('frameleaf_trash_hero_title_both', { values: { items: inWords(available, linkCount) } }),
  );
  /** Missing external-library originals are listed but managed by the library scan, not from here. */
  const actionable = $derived(Math.max(0, available - (summary?.offline ?? 0)));
  const selectable = $derived(items.filter((row) => !row.isOffline));
  const filtered = $derived(appliedQuery.trim() !== '' || media !== 'all');
  /** Nothing in the Trash at all: no search, selection or bulk controls with nothing to act on. */
  const nothingHere = $derived(!loading && !loadFailed && !busy && items.length === 0 && available === 0 && !filtered);
  /** "Everything in your Trash": what Restore all and Empty Trash cover, and what emptying frees. */
  const everythingHelp = $derived(
    [
      $t('frameleaf_trash_manage_all_help', { values: { count: actionable } }),
      actionable > 0 && summary
        ? $t('frameleaf_trash_frees', { values: { size: formatBytes(summary.freesBytes) } })
        : '',
      $t('frameleaf_trash_retention_sizes'),
      (summary?.pendingDeletion ?? 0) > 0
        ? $t('frameleaf_trash_pending_deletion', { values: { count: summary?.pendingDeletion ?? 0 } })
        : '',
      sessionAccess.isElevated ? '' : $t('frameleaf_trash_manage_all_locked'),
    ]
      .filter(Boolean)
      .join(' '),
  );
  const selectedSet = $derived(new Set(selected));
  const chosen = $derived(selectable.filter((row) => selectedSet.has(row.id)));
  const everythingChosen = $derived(selectable.length > 0 && chosen.length === selectable.length && nextPage === null);
  /**
   * Two tiers of confirmation (design review finding 74). A bounded set of the account's own
   * selected items is confirmed with a clear summary and a danger button. Emptying the trash, or a
   * large selection, also asks for the count to be typed; capitals do not matter.
   */
  const TYPED_CONFIRMATION_FROM = 50;
  const typedConfirmation = $derived(
    !!review && (review.action === TrashReviewAction.Empty || review.count >= TYPED_CONFIRMATION_FROM),
  );
  /** FL-1771: the server refused this review's token (the items changed); only a new review can delete. */
  let reviewStale = $state(false);
  const canConfirm = $derived(
    !!review &&
      !busy &&
      !reviewStale &&
      (!typedConfirmation || matchesTyped(deleteConfirmationPhrase(review.count), confirmation)),
  );
  let gridElement = $state<HTMLElement>();
  const gridWindow = new VirtualGridWindow(() => items.length, {
    threshold: FLIP_TILE_LIMIT,
    overscanRows: 3,
  });
  const shownItems = $derived(gridWindow.slice(items));
  $effect(() => gridWindow.observe(gridElement));
  /** Above this many rows at once, they are simply removed: a move that large is noise. */
  const MOVING_ROWS_LIMIT = 24;
  /**
   * Takes rows off the page as one move: they fade, then the rest close the gap (design review
   * finding 76). Without the Web Animations API, or for a large set, the rows are just removed.
   * Under Reduce Motion the fade is the shared crossfade and nothing slides.
   */
  const removeRows = (ids: string[], apply: () => void) =>
    new Promise<void>((resolve) => {
      const rows = [...(gridElement?.querySelectorAll<HTMLElement>('article[data-row-id]') ?? [])];
      const idSet = new Set(ids);
      const leaving = rows.filter((row) => idSet.has(row.dataset.rowId ?? ''));
      const close = () => {
        animateFlip(gridElement, apply, { selector: 'article[data-row-id]' });
        resolve();
      };
      if (
        ids.length > MOVING_ROWS_LIMIT ||
        leaving.length === 0 ||
        leaving.length > MOVING_ROWS_LIMIT ||
        !canAnimate(leaving[0])
      ) {
        close();
        return;
      }
      let pending = leaving.length;
      for (const row of leaving) {
        leave(row, 'pop', () => {
          if (--pending === 0) {
            close();
          }
        });
      }
    });

  /** FL-539: the day the next item goes for good, as the prototype says it ("Thursday, 14 November"). */
  const dayOf = (iso: string) =>
    formatLuxon(DateTime.fromISO(iso), { weekday: 'long', month: 'long', day: 'numeric' }, $locale);

  const fetchPage = (page: number, size: number) =>
    getTrashItems({
      page,
      size,
      sort,
      ...(appliedQuery.trim() && { query: appliedQuery.trim() }),
      ...(trashTypeFilter(media) && { $type: trashTypeFilter(media) }),
      ...(trashBookmarkFilter(media) && { bookmarks: trashBookmarkFilter(media) }),
      ...(trashGoingWithin(media) !== undefined && { goingWithinDays: trashGoingWithin(media) }),
    });

  /**
   * Load the summary and the list from the first page, until `target` rows are shown or the trash
   * runs out. Every page of one load has the same size, so "Show more" continues where it ended.
   */
  const loadRows = async (target: number): Promise<boolean> => {
    const run = ++generation;
    const size = target <= TRASH_MAX_PAGE_SIZE ? Math.max(TRASH_PAGE_SIZE, target) : TRASH_MAX_PAGE_SIZE;
    loading = true;
    try {
      const [nextSummary, first] = await Promise.all([getTrashSummary(), fetchPage(1, size)]);
      let answer = first;
      let rows = mergeTrashPage([], answer.items, true);
      let page = 1;
      while (answer.nextPage && rows.length < target && rows.length < TRASH_SELECTION_LIMIT) {
        if (run !== generation) {
          return false;
        }
        page++;
        answer = await fetchPage(page, size);
        rows = mergeTrashPage(rows, answer.items, false);
      }
      if (run !== generation) {
        return false;
      }
      summary = nextSummary;
      items = rows;
      total = answer.total;
      nextPage = answer.nextPage;
      pageSize = size;
      selected = pruneSelection(selected, rows);
      loadFailed = false;
      return true;
    } catch {
      if (run === generation) {
        loadFailed = true;
      }
      return false;
    } finally {
      if (run === generation) {
        loading = false;
      }
    }
  };

  /** Reload, keeping as many rows as are shown so a refresh does not collapse a long list. */
  const refresh = ({ keep = true }: { keep?: boolean } = {}) => loadRows(keep ? items.length : TRASH_PAGE_SIZE);

  const showMore = async () => {
    if (!nextPage || loading) {
      return;
    }
    const run = ++generation;
    loading = true;
    try {
      const page = await fetchPage(Number(nextPage), pageSize);
      if (run !== generation) {
        return;
      }
      items = mergeTrashPage(items, page.items, false);
      total = page.total;
      nextPage = page.nextPage;
    } catch {
      if (run === generation) {
        loadFailed = true;
      }
    } finally {
      if (run === generation) {
        loading = false;
      }
    }
  };

  const toggleAll = async () => {
    if (everythingChosen) {
      selected = [];
      return;
    }
    // "Select all" means every matching item, not only the loaded pages
    if (nextPage !== null && !(await loadRows(TRASH_SELECTION_LIMIT))) {
      return;
    }
    selected = selectable.slice(0, TRASH_SELECTION_LIMIT).map((row) => row.id);
  };

  /** A filter change starts over: new list, no selection, no open review (as in the template). */
  const resetView = () => {
    viewGeneration++;
    selected = [];
    review = null;
    reviewOpen = false;
    inspectOpen = false;
    error = '';
    notice = '';
    undoIds = null;
    void refresh({ keep: false });
  };

  const onQueryInput = () => {
    clearTimeout(queryTimer);
    queryTimer = setTimeout(() => {
      if (appliedQuery === query) {
        return;
      }

      appliedQuery = query;
      resetView();
    }, 300);
  };

  const clearFilters = () => {
    query = '';
    appliedQuery = '';
    media = 'all';
    resetView();
  };

  /** Coalesce bursts of lifecycle events (a large empty removes items one by one). */
  const scheduleRefresh = () => {
    clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => void refresh(), 600);
  };

  const onLocalEffects = (bundle: AssetLocalEffectsV1) => {
    if (!/^[1-9][0-9]{0,18}$/.test(bundle.sequence)) {
      return;
    }
    const sequence = BigInt(bundle.sequence);
    if ((localSequences.get(bundle.streamEpoch) ?? 0n) >= sequence) {
      return;
    }
    localSequences.set(bundle.streamEpoch, sequence);
    // Fence every currently awaited page/action before the debounce, then reconcile actual current state.
    generation++;
    scheduleRefresh();
  };

  const failureMessage = (cause: unknown) =>
    isStaleReview(cause) ? $t('frameleaf_trash_error_changed') : $t('frameleaf_trash_error_unavailable');

  /** Above this many items, restoring everything is not offered an Undo: listing them first would hold it up. */
  const RESTORE_ALL_UNDO_LIMIT = 5000;
  /**
   * Every item "Restore all" will put back, when that can be known cheaply: the rows on the page if
   * they are the whole trash, otherwise the trash read page by page. `null` when it cannot be known.
   */
  const everyRestorable = async (onPage: TrashTargets, whole: boolean): Promise<TrashTargets | null> => {
    if (whole) {
      return onPage;
    }
    if (actionable > RESTORE_ALL_UNDO_LIMIT) {
      return null;
    }
    try {
      const rows: TrashItemResponseDto[] = [];
      for (let page = 1; ; page++) {
        const answer = await getTrashItems({
          page,
          size: TRASH_MAX_PAGE_SIZE,
          sort: TrashItemSort.Recent,
          bookmarks: TrashBookmarkFilter.Include,
        });
        rows.push(...answer.items.filter((row) => !row.isOffline));
        if (!answer.nextPage || rows.length > RESTORE_ALL_UNDO_LIMIT) {
          break;
        }
      }
      return rows.length > RESTORE_ALL_UNDO_LIMIT ? null : trashTargets(rows);
    } catch {
      return null;
    }
  };

  /**
   * What a request names: the chosen photos and links, or the whole trash, links included only when
   * this page has counted them. A set without links is asked for as it always was.
   */
  const requestOf = (targets: TrashTargets | null) =>
    targets
      ? {
          ids: targets.ids,
          ...(targets.bookmarkIds.length > 0 && { bookmarkIds: targets.bookmarkIds }),
        }
      : { ids: undefined, ...(linkCount > 0 && { includeBookmarks: true }) };

  /** FL-2026: what came back, and for a link where to: "“Quiet cabins” is back in Boards, in Warm outdoors." */
  const restoredText = (count: number, links: number, only?: TrashItemResponseDto) => {
    if (only?.bookmark) {
      const { libraryScope, albumNames } = only.bookmark;
      if (libraryScope !== LibraryScope.Personal) {
        const name = only.originalFileName;
        return albumNames.length > 0
          ? $t('frameleaf_trash_link_restored_in', { values: { name, collection: albumNames.join(', ') } })
          : $t('frameleaf_trash_link_restored', { values: { name } });
      }
    } else if (links > 0) {
      return $t('frameleaf_trash_restored_with_links', { values: { items: inWords(count, links) } });
    }
    return $t('frameleaf_trash_restored', { values: { count } });
  };

  /**
   * Restore goes straight through its review, without a confirmation (as in the template): nothing is
   * lost by it, and the apply still refuses if the items changed in between.
   *
   * The items leave the page at once and come back, with the reason, if the restore fails (design
   * review finding 76); that holds for "Restore all" too. The notice that follows offers Undo, which
   * moves the same items back to the trash.
   */
  const restore = async (targets: string[] | null) => {
    if (busy || (targets !== null && targets.length === 0)) {
      return;
    }
    busy = true;
    error = '';
    const run = generation;
    notice = '';
    undoIds = null;
    const before = { items, selected };
    const leaving = targets ?? selectable.map((row) => row.id);
    const leavingIds = new Set(leaving);
    const rows = items.filter((row) => leavingIds.has(row.id));
    const chosenTargets = targets && trashTargets(rows);
    const request = requestOf(chosenTargets);
    // Read before the page is cleared: "Restore all" covers the whole trash, whatever is filtered.
    const restorable = chosenTargets ?? everyRestorable(trashTargets(rows), !filtered && nextPage === null);
    inspectOpen = false;
    await removeRows(leaving, () => {
      items = withoutIds(items, leaving);
      if (targets === null) {
        selected = [];
      } else {
        const leavingSet = new Set(leaving);
        selected = selected.filter((id) => !leavingSet.has(id));
      }
    });
    try {
      const restored = await restorable;
      const action = targets === null ? TrashReviewAction.RestoreAll : TrashReviewAction.Restore;
      // A newer load only fences the rows; the person's restore still goes ahead (the review token
      // refuses it if the items changed), and what it did is always said.
      const reviewed = await reviewTrash({ trashReviewDto: { action, ...request } });
      const { count } = await applyTrashReview({ trashApplyDto: { action, ...request, token: reviewed.token } });
      notice = restoredText(count, reviewed.bookmarkCount ?? 0, count === 1 && rows.length === 1 ? rows[0] : undefined);
      // Undo is offered only when the items it would move back are exactly the ones restored.
      undoIds = restored && restored.ids.length + restored.bookmarkIds.length === count && count > 0 ? restored : null;
    } catch (error_) {
      // A newer load has replaced the page; putting the old rows back would show stale items.
      if (run === generation) {
        items = before.items;
        selected = before.selected;
      }
      error = failureMessage(error_);
    } finally {
      busy = false;
      void refresh();
    }
  };

  /** Moves what the last restore put back into the trash again. */
  const undoRestore = async () => {
    const targets = undoIds;
    if (!targets || busy) {
      return;
    }
    busy = true;
    error = '';
    try {
      const action = TrashReviewAction.Trash;
      const request = requestOf(targets);
      const reviewed = await reviewTrash({ trashReviewDto: { action, ...request } });
      const { count } = await applyTrashReview({ trashApplyDto: { action, ...request, token: reviewed.token } });
      undoIds = null;
      notice = $t('frameleaf_trash_restore_undone', { values: { count } });
    } catch {
      undoIds = null;
      notice = '';
      error = $t('frameleaf_trash_restore_undo_failed');
    } finally {
      busy = false;
      void refresh();
    }
  };

  const restoreChosen = () => restore(chosen.map((row) => row.id));

  /** Freeze the set to delete and show it. Empty always covers the whole visible trash, whatever the filters. */
  const prepare = async (action: TrashReviewAction.Delete | TrashReviewAction.Empty) => {
    if (busy) {
      return;
    }
    const ids = action === TrashReviewAction.Delete ? chosen.map((row) => row.id) : undefined;
    if (ids && ids.length === 0) {
      return;
    }
    const request = requestOf(ids ? trashTargets(chosen) : null);
    busy = true;
    error = '';
    // Not `generation`: any trash event bumps that, and the person's Delete would then do nothing. The
    // reviewed set is frozen by the server, and its token is refused if the items changed.
    const run = viewGeneration;
    try {
      const reviewed = await reviewTrash({ trashReviewDto: { action, ...request } });
      if (run !== viewGeneration) {
        return;
      }
      review = { ...reviewed, ids, chosen: request };
      reviewStale = false;
      confirmation = '';
      reviewError = '';
      reviewOpen = true;
    } catch (error_) {
      error = failureMessage(error_);
      void refresh();
    } finally {
      busy = false;
    }
  };

  const remove = async () => {
    if (!review || !canConfirm) {
      return;
    }
    const current = review;
    const run = generation;
    busy = true;
    reviewError = '';
    try {
      const { count } = await applyTrashReview({
        trashApplyDto: { action: current.action, ...current.chosen, token: current.token },
      });
      // The deletion happened: its review closes and is reported even when a newer load (often this
      // deletion's own change, arriving first) has replaced the rows, which are then left to that load.
      if (run === generation) {
        const removed = current.ids;
        await removeRows(removed ?? [], () => {
          items = removed ? withoutIds(items, removed) : [];
          if (removed) {
            const removedSet = new Set(removed);
            selected = selected.filter((id) => !removedSet.has(id));
          } else {
            selected = [];
          }
        });
      }
      reviewOpen = false;
      review = null;
      notice = $t('frameleaf_trash_deleted', { values: { count } });
      undoIds = null;
    } catch (error_) {
      reviewError = failureMessage(error_);
      reviewStale = review === current && isStaleReview(error_);
    } finally {
      busy = false;
      void refresh();
    }
  };

  const openPreview = (row: TrashItemResponseDto) => {
    inspect = row;
    inspectOpen = true;
  };

  const ageText = (row: TrashItemResponseDto) => {
    const { key, values } = trashAgeLabel(row.trashedAt);
    return $t(key, { values });
  };

  /** FL-519: "4 days left" and the day it goes, or "Goes tonight" while the Trash is off. */
  const leftOf = (row: TrashItemResponseDto) => (trashEnabled ? trashTimeLeft(row.trashedAt, days) : null);
  const leftText = (daysLeft: number) =>
    daysLeft === 0
      ? $t('frameleaf_trash_goes_tonight')
      : $t('frameleaf_trash_days_left', { values: { count: daysLeft } });
  // FL-1870: day and month only. With the weekday the line wrapped on every card, and the hero
  // already names the next day in full.
  const removedText = (removedOn: Date) =>
    $t('frameleaf_trash_removed_on', {
      values: { date: formatDate(removedOn, { month: 'short', day: 'numeric' }, $locale) },
    });

  const sizeText = (row: TrashItemResponseDto) =>
    row.fileSizeInByte === null ? $t('frameleaf_trash_size_unknown') : formatBytes(row.fileSizeInByte);

  const siteOf = (row: TrashItemResponseDto) => {
    const url = libraryReferenceUrl(row.bookmark?.url);
    return url ? new URL(url).hostname.replace(/^www\./, '') : '';
  };
  /** A link shows its site, not a size (it takes next to no space). */
  const detailText = (row: TrashItemResponseDto) =>
    row.bookmark
      ? [siteOf(row), row.bookmark.libraryScope === LibraryScope.Personal ? '' : $t('frameleaf_pro_title')]
          .filter(Boolean)
          .join(' · ')
      : `${sizeText(row)} · ${kindText(row)}`;
  /** The picture of a photo or video, or of a link's card; a link without one shows its icon. */
  const pictureOf = (row: TrashItemResponseDto) => (row.bookmark ? row.bookmark.previewAssetId : row.id);

  const kindText = (row: TrashItemResponseDto) => {
    const { key, values } = trashKind(row);
    return $t(key, { values });
  };

  onMount(() => {
    void refresh({ keep: false });
    const unsubscribers = [
      websocketEvents.on('AssetLocalEffectsV1', onLocalEffects),
      // the viewer's own delete, and the server's trash and delete events (another tab, a job)
      eventManager.on({
        AssetsDelete: (ids) => {
          items = withoutIds(items, ids);
          selected = pruneSelection(selected, items);
          scheduleRefresh();
        },
      }),
      websocketEvents.on('on_asset_restore', (ids) => {
        items = withoutIds(items, ids);
        selected = pruneSelection(selected, items);
        scheduleRefresh();
      }),
    ];
    return () => {
      for (const unsubscribe of unsubscribers) {
        unsubscribe();
      }
    };
  });

  // Locking or unlocking the session changes what the trash may show.
  let lastElevated: boolean | undefined;
  $effect(() => {
    const elevated = sessionAccess.isElevated;
    if (lastElevated !== undefined && lastElevated !== elevated) {
      untrack(() => {
        // Locked media leaves the page at once, not when the reload answers.
        if (!elevated) {
          items = items.filter((row) => !row.isLocked);
          if (inspect?.isLocked) {
            inspect = null;
          }
        }
        resetView();
      });
    }
    lastElevated = elevated;
  });

  onDestroy(() => {
    clearTimeout(queryTimer);
    clearTimeout(reloadTimer);
  });
</script>

<section class="trash-manager" aria-label={$t('frameleaf_trash_label')}>
  <KitPage>
    <!-- FL-539: the prototype's Hero (trash.jsx) in place of the three summary numbers. FL-1412 (M13):
         an empty Trash is the one empty-page pattern instead, drawn where the items would be. -->
    {#if nothingHere}
      <!-- the empty state below speaks for the page -->
    {:else if summary && trashEnabled}
      <Hero
        label={$t('frameleaf_trash_hero_label')}
        icon={available > 0 ? mdiDeleteRestore : mdiDeleteOutline}
        title={heroTitle}
        body={available > 0
          ? `${$t('frameleaf_trash_hero_body', { values: { days } })}${
              nextGoesAt ? ` ${$t('frameleaf_trash_hero_next', { values: { date: dayOf(nextGoesAt) } })}` : ''
            }${
              summary.count > 0
                ? ` ${$t('frameleaf_trash_hero_size', { values: { size: formatBytes(summary.bytes) } })}`
                : ''
            }`
          : $t('frameleaf_trash_hero_empty_body', { values: { days } })}
        actions={authManager.user.isAdmin ? changeKept : undefined}
      />
    {:else if summary && actionable > 0}
      <!-- FL-519: with the Trash off, what is still here goes tonight; say so first, with the way out. -->
      <Hero
        tone="bad"
        label={$t('frameleaf_trash_hero_label')}
        icon={mdiDeleteOutline}
        title={$t('frameleaf_trash_off_title')}
        body={[
          linksKeptUntil && actionable <= linkCount
            ? ''
            : $t('frameleaf_trash_off_body', { values: { count: actionable - (linksKeptUntil ? linkCount : 0) } }),
          linksKeptUntil ? $t('frameleaf_trash_off_links', { values: { date: dayOf(linksKeptUntil) } }) : '',
        ]
          .filter(Boolean)
          .join(' ')}
      >
        {#snippet actions()}
          <Button variant="primary" disabled={busy} onclick={() => void restore(null)}>
            {$t('frameleaf_trash_restore_all', { values: { count: actionable } })}
          </Button>
          {#if authManager.user.isAdmin}{@render changeKept()}{/if}
        {/snippet}
      </Hero>
    {:else if summary}
      <Hero
        tone="quiet"
        label={$t('frameleaf_trash_hero_label')}
        icon={mdiDeleteOutline}
        title={$t('frameleaf_trash_hero_empty_title')}
        body={$t('frameleaf_trash_retention_disabled')}
        actions={authManager.user.isAdmin ? changeKept : undefined}
      />
    {/if}

    {#if error && !reviewOpen}
      <p role="alert" class="tm-error">{error}</p>
    {/if}
    {#if loadFailed}
      <InlineError
        compact
        message={$t('frameleaf_trash_error_load')}
        retryLabel={$t('frameleaf_trash_try_again')}
        retrying={loading}
        onRetry={() => void refresh()}
      />
    {/if}
    {#if notice}
      <div class="tm-notice" role="status" in:dock={{ y: -8 }}>
        <Icon icon={mdiCheckCircleOutline} size="1rem" aria-hidden={true} />
        <span>{notice}</span>
        {#if undoIds}
          <Button disabled={busy} onclick={() => void undoRestore()}>{$t('undo')}</Button>
        {/if}
        <Button
          variant="quiet"
          label={$t('frameleaf_trash_dismiss')}
          onclick={() => {
            notice = '';
            undoIds = null;
          }}
        >
          <Icon icon={mdiClose} size="1rem" aria-hidden={true} />
        </Button>
      </div>
    {/if}

    {#if !nothingHere}
      <!-- The prototype's one "In your Trash" card: what to show, the items, and choosing several. -->
      <Section title={$t('frameleaf_trash_in_your_trash')}>
        <div class="tm-body">
          <div class="tm-toolbar">
            <input
              type="search"
              aria-label={$t('frameleaf_trash_find')}
              bind:value={query}
              oninput={onQueryInput}
              placeholder={$t('frameleaf_trash_find_placeholder')}
              maxlength="255"
            />
            <select aria-label={$t('frameleaf_trash_media')} bind:value={media} onchange={resetView}>
              <option value="all">{$t('frameleaf_trash_media_all')}</option>
              <option value="soon">{$t('frameleaf_trash_media_soon', { values: { count: TRASH_SOON_DAYS } })}</option>
              <option value="image">{$t('frameleaf_trash_media_photos')}</option>
              <option value="video">{$t('frameleaf_trash_media_videos')}</option>
              <option value="audio">{$t('frameleaf_trash_media_audio')}</option>
              <option value="other">{$t('frameleaf_trash_media_other')}</option>
              <option value="links">{$t('frameleaf_trash_media_links')}</option>
            </select>
            <select aria-label={$t('frameleaf_trash_sort')} bind:value={sort} onchange={resetView}>
              <option value={TrashItemSort.Soonest}>{$t('frameleaf_trash_sort_soonest')}</option>
              <option value={TrashItemSort.Recent}>{$t('frameleaf_trash_sort_recent')}</option>
              <option value={TrashItemSort.Size}>{$t('frameleaf_trash_sort_size')}</option>
              <option value={TrashItemSort.Name}>{$t('frameleaf_trash_sort_name')}</option>
            </select>
            <span class="tm-count" aria-live="polite">
              {$t('frameleaf_trash_of_items', { values: { count: total, total: available } })}
            </span>
          </div>

          <div class="tm-actions">
            <label>
              <input
                type="checkbox"
                aria-label={$t('frameleaf_trash_select_all')}
                checked={everythingChosen}
                disabled={selectable.length === 0 || busy}
                onchange={() => void toggleAll()}
              />
              {chosen.length > 0
                ? $t('frameleaf_trash_selected', { values: { count: chosen.length } })
                : $t('frameleaf_trash_choose_all')}
            </label>
            <Button variant="primary" disabled={chosen.length === 0 || busy} onclick={() => void restoreChosen()}>
              {$t('frameleaf_trash_restore_selected', { values: { count: chosen.length } })}
            </Button>
            <span class="tm-danger">
              <Button disabled={chosen.length === 0 || busy} onclick={() => void prepare(TrashReviewAction.Delete)}>
                {$t('frameleaf_trash_delete_selected', { values: { count: chosen.length } })}
              </Button>
            </span>
            {#if selected.length > 0}
              <Button onclick={() => (selected = [])}>{$t('frameleaf_trash_clear_selection')}</Button>
            {/if}
          </div>

          {@render grid()}
        </div>
      </Section>

      <Section title={$t('frameleaf_trash_manage_all')} description={everythingHelp}>
        <div class="tm-all">
          <Button disabled={actionable === 0 || busy} onclick={() => void restore(null)}>
            {$t('frameleaf_trash_restore_all', { values: { count: actionable } })}
          </Button>
          <span class="tm-danger">
            <Button disabled={actionable === 0 || busy} onclick={() => void prepare(TrashReviewAction.Empty)}>
              {$t('frameleaf_trash_empty', { values: { count: actionable } })}
            </Button>
          </span>
        </div>
      </Section>
    {:else}
      {@render grid()}
    {/if}
  </KitPage>
</section>

{#snippet changeKept()}
  <Button onclick={() => void goto(commandCenterUrl('storage', 'trash'))}>
    {$t('frameleaf_trash_hero_change')}
  </Button>
{/snippet}

{#snippet grid()}
  <div
    class="tm-grid"
    class:windowed={gridWindow.height > 0}
    style:padding-top={gridWindow.before > 0 ? `${gridWindow.before}px` : undefined}
    style:min-height={gridWindow.height > 0 ? `${gridWindow.height}px` : undefined}
    aria-busy={loading}
    bind:this={gridElement}
  >
    {#each shownItems as row (row.id)}
      {@const isSelected = selectedSet.has(row.id)}
      {@const picture = pictureOf(row)}
      <article class:selected={isSelected} class:offline={row.isOffline} data-row-id={row.id}>
        <div class="tm-photo">
          <button
            type="button"
            aria-label={$t('frameleaf_trash_preview', { values: { name: row.originalFileName } })}
            onclick={() => openPreview(row)}
          >
            {#if picture}
              <img
                src={getAssetMediaUrl({ id: picture, size: AssetMediaSize.Thumbnail })}
                alt={row.originalFileName}
                loading="lazy"
                draggable="false"
              />
            {:else}
              <span class="tm-blank"><Icon icon={mdiLinkVariant} size="2rem" aria-hidden={true} /></span>
            {/if}
          </button>
          {#if !row.isOffline}
            <!-- The photo grid's selection circle (asset-tile.css `.at-select`), always shown here. -->
            <label class="tm-pick">
              <input
                type="checkbox"
                aria-label={$t('frameleaf_trash_select_item', { values: { name: row.originalFileName } })}
                checked={isSelected}
                onchange={() => (selected = toggleSelection(selected, row.id))}
              />
              <span aria-hidden="true">
                {#if isSelected}<Icon icon={mdiCheck} size="0.875rem" aria-hidden={true} />{/if}
              </span>
            </label>
          {/if}
          {#if row.bookmark}
            <span>
              <Icon icon={mdiLinkVariant} size="0.9375rem" aria-hidden={true} />
              {$t('frameleaf_boards_saved_link')}
            </span>
          {:else if row.type === AssetTypeEnum.Video}
            <span>
              <Icon icon={mdiMovieOpenOutline} size="0.9375rem" aria-hidden={true} />
              {$t('frameleaf_trash_kind_video')}
            </span>
          {/if}
        </div>
        <div class="tm-detail">
          <strong>{row.originalFileName}</strong>
          <span>{detailText(row)}</span>
          <small>{ageText(row)}</small>
          {#if !row.isOffline}
            {@const left = leftOf(row)}
            {#if row.bookmark && linksKeptUntil}
              <small>{removedText(new Date(linksKeptUntil))}</small>
            {:else if !trashEnabled}
              <Pill tone="bad">{$t('frameleaf_trash_goes_tonight')}</Pill>
            {:else if left}
              <Pill tone={left.daysLeft <= TRASH_SOON_DAYS ? 'warn' : 'good'}>{leftText(left.daysLeft)}</Pill>
              <small>{removedText(left.removedOn)}</small>
            {/if}
          {/if}
          {#if row.isOffline}
            <!-- No checkbox and no Restore here on purpose: the library scan owns this item. -->
            <span class="tm-badge">{$t('frameleaf_trash_offline_badge')}</span>
            <small>{$t('frameleaf_trash_offline')}</small>
          {:else}
            <Button disabled={busy} onclick={() => void restore([row.id])}>
              <Icon icon={mdiBackupRestore} size="1rem" aria-hidden={true} />
              {$t('frameleaf_trash_restore')}
            </Button>
          {/if}
        </div>
      </article>
    {/each}
    {#if loading && items.length === 0 && !loadFailed}
      <!-- The grid's shape while the first page is read, so the page does not sit empty. -->
      {#each [0, 1, 2, 3, 4, 5, 6, 7] as tile (tile)}
        <div class="tm-placeholder">
          <Skeleton variant="tile" aspect="4 / 3" />
          <Skeleton variant="text" lines={2} />
        </div>
      {/each}
    {/if}
  </div>

  {#if nextPage !== null}
    <div class="tm-more">
      <Button disabled={loading} onclick={() => void showMore()}>
        {$t('frameleaf_trash_show_more', { values: { shown: items.length, total } })}
      </Button>
    </div>
  {/if}

  {#if !loading && !loadFailed && !busy && items.length === 0}
    <!-- An empty trash is a page with nothing on it, so it carries the brand's empty state; a
         search or filter with no matches stays plain and offers the way back. -->
    {#if available > 0 || filtered}
      <EmptyState
        compact
        icon={mdiMagnify}
        title={$t('frameleaf_trash_no_matches')}
        message={$t('frameleaf_trash_no_matches_help')}
        action={filtered ? { label: $t('frameleaf_trash_clear_filters'), onClick: clearFilters } : undefined}
      />
    {:else}
      <!-- With the Trash on, how long things wait; with it off, an administrator gets the way to turn it on. -->
      <EmptyState
        icon={mdiTrashCanOutline}
        title={$t('frameleaf_trash_empty_title')}
        message={trashEnabled
          ? $t('frameleaf_trash_empty_help', { values: { days } })
          : $t('frameleaf_trash_retention_disabled')}
        action={!trashEnabled && authManager.user.isAdmin
          ? { label: $t('frameleaf_trash_hero_change'), onClick: () => void goto(commandCenterUrl('storage', 'trash')) }
          : undefined}
      />
    {/if}
  {/if}
{/snippet}

<Dialog title={inspect?.originalFileName ?? ''} closeLabel={$t('close')} bind:open={inspectOpen}>
  {#if inspect}
    {@const picture = pictureOf(inspect)}
    <div class="tm-dialog">
      {#if picture}
        <img
          class="tm-preview"
          src={getAssetMediaUrl({ id: picture, size: AssetMediaSize.Preview })}
          alt={inspect.originalFileName}
        />
      {/if}
      <p>{inspect.bookmark ? detailText(inspect) : sizeText(inspect)} · {ageText(inspect)}</p>
      {#if inspect.isOffline}
        <p>{$t('frameleaf_trash_offline')}</p>
      {/if}
      <div class="tm-dialog-actions">
        <Button onclick={() => (inspectOpen = false)}>{$t('close')}</Button>
        <Button
          variant="primary"
          disabled={busy || inspect.isOffline}
          onclick={() => inspect && void restore([inspect.id])}
        >
          {inspect.bookmark ? $t('frameleaf_trash_restore') : $t('frameleaf_trash_restore_to_library')}
        </Button>
      </div>
    </div>
  {/if}
</Dialog>

<Dialog
  title={review
    ? $t('frameleaf_trash_review_title', { values: { items: inWords(review.count, review.bookmarkCount ?? 0) } })
    : ''}
  closeLabel={$t('cancel')}
  bind:open={reviewOpen}
>
  {#if review}
    {@const links = review.bookmarkCount ?? 0}
    <div class="tm-dialog">
      {#if links < review.count}
        <p>
          <strong>
            {$t('frameleaf_trash_review_count', { values: { count: review.count, size: formatBytes(review.bytes) } })}
          </strong>
        </p>
      {/if}
      <Notice tone="warn" title={$t('frameleaf_trash_review_cannot_undo')}>
        {review.action === TrashReviewAction.Empty
          ? $t('frameleaf_trash_review_scope_all')
          : $t('frameleaf_trash_review_scope_selected')}
        {#if links > 0}
          {links === review.count
            ? $t('frameleaf_trash_review_links', { values: { count: links } })
            : $t('frameleaf_trash_review_links_too')}
        {/if}
      </Notice>
      <ul class="tm-delete-list">
        {#each review.names as name, index (index)}
          <li>{name}</li>
        {/each}
        {#if remainingNames(review) !== null}
          <li>{$t('frameleaf_trash_review_more', { values: { count: remainingNames(review) ?? 0 } })}</li>
        {/if}
      </ul>
      {#if review.retainedOriginals > 0}
        <p>
          {$t('frameleaf_trash_review_retained', {
            values: { count: review.retainedOriginals, size: formatBytes(review.retainedBytes) },
          })}
        </p>
      {/if}
      {#if typedConfirmation}
        <TypedConfirmation
          label={$t('frameleaf_trash_review_confirm', { values: { phrase: deleteConfirmationPhrase(review.count) } })}
          ariaLabel={$t('frameleaf_trash_review_confirm_label')}
          bind:value={confirmation}
        />
      {/if}
      {#if reviewError}
        <p role="alert" class="tm-error">{reviewError}</p>
      {/if}
      <div class="tm-dialog-actions">
        <Button
          onclick={() => {
            reviewOpen = false;
            reviewError = '';
          }}
        >
          {$t('frameleaf_trash_review_keep', { values: { count: review.count } })}
        </Button>
        <Button variant="danger" disabled={!canConfirm} onclick={() => void remove()}>
          {$t('delete_permanently')}
        </Button>
      </div>
    </div>
  {/if}
</Dialog>

<style>
  .trash-manager {
    min-width: 0;
    color: var(--fl-text);
  }
  .trash-manager p {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    line-height: 1.6;
  }
  /* The card's content: the toolbar under the heading's rule, then the items, with the card's air below. */
  .tm-body {
    padding-bottom: var(--fl-space-6);
  }
  .tm-toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-3);
    padding-top: var(--fl-space-4);
    border-top: 1px solid var(--fl-border);
  }
  .tm-toolbar > input {
    flex: 1 1 240px;
  }
  .tm-toolbar > select {
    flex: 0 1 220px;
  }
  .tm-count {
    margin-inline-start: auto;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    white-space: nowrap;
  }
  .trash-manager input:not([type='checkbox']),
  .trash-manager select {
    width: 100%;
    min-height: var(--fl-control-height);
    padding: 0 var(--fl-space-3);
    font-size: var(--fl-font-small);
    color: var(--fl-text);
    background: var(--fl-panel);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
  }
  input[type='checkbox'] {
    width: 16px;
    height: 16px;
    margin: 0;
    accent-color: var(--fl-accent);
  }
  .tm-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-2);
    padding: var(--fl-space-3) 0 var(--fl-space-4);
  }
  .tm-actions > label {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    margin-inline-end: auto;
    font-size: var(--fl-font-small);
  }
  .tm-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(190px, 1fr));
    gap: var(--fl-space-4);
  }
  .tm-grid.windowed {
    box-sizing: border-box;
    align-content: start;
  }
  .tm-grid article {
    min-width: 0;
    overflow: hidden;
    background: var(--fl-panel);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
  }
  .tm-grid article.selected {
    border-color: var(--fl-accent);
  }
  /* An item the library scan manages reads as set aside, so its missing actions look intended. */
  .tm-grid article.offline .tm-photo img {
    opacity: 0.45;
  }
  .tm-badge {
    align-self: flex-start;
    padding: var(--fl-space-half) var(--fl-space-2);
    color: var(--fl-warning);
    background: color-mix(in srgb, var(--fl-warning) 12%, var(--fl-panel));
    border-radius: var(--fl-radius-pill);
    font-size: var(--fl-font-micro);
    font-weight: 600;
  }
  .tm-placeholder {
    display: grid;
    gap: var(--fl-space-3);
    padding-bottom: var(--fl-space-3);
    overflow: hidden;
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
  }
  .tm-placeholder > :global(.fl-skeleton-text) {
    padding-inline: var(--fl-space-3);
  }
  .tm-photo {
    position: relative;
  }
  .tm-photo > button {
    display: block;
    width: 100%;
    padding: 0;
    aspect-ratio: 1.5;
    overflow: hidden;
    background: var(--fl-raised);
  }
  .tm-photo img {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  /* A white ring on a dim fill, filled with the accent and a check when chosen (asset-tile.css). */
  .tm-pick {
    position: absolute;
    top: 4px;
    inset-inline-start: 4px;
    display: grid;
    place-items: center;
    width: 36px;
    height: 36px;
    cursor: pointer;
  }
  .tm-pick input[type='checkbox'] {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    margin: 0;
    opacity: 0;
    cursor: pointer;
  }
  .tm-pick > span {
    display: grid;
    place-items: center;
    width: 22px;
    height: 22px;
    color: var(--fl-accent-text);
    background: rgb(0 0 0 / 0.28);
    border: 2px solid rgb(255 255 255 / 0.92);
    border-radius: 50%;
    box-shadow: 0 1px 3px rgb(0 0 0 / 0.45);
    pointer-events: none;
  }
  .tm-pick:hover > span {
    transform: scale(1.08);
  }
  .tm-pick input:checked + span {
    background: var(--fl-accent);
    border-color: var(--fl-accent);
  }
  .tm-pick input:focus-visible + span {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
  @media (hover: none) {
    /* A finger-sized target on touch screens. */
    .tm-pick {
      top: 0;
      inset-inline-start: 0;
      width: 44px;
      height: 44px;
    }
    .tm-pick > span {
      width: 24px;
      height: 24px;
    }
  }
  .tm-blank {
    display: grid;
    place-items: center;
    width: 100%;
    height: 100%;
    color: var(--fl-muted);
  }
  .tm-photo > span {
    position: absolute;
    right: 8px;
    bottom: 8px;
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
    padding: var(--fl-space-1) var(--fl-space-2);
    font-size: var(--fl-font-micro);
    color: var(--fl-viewer-text);
    background: color-mix(in srgb, var(--fl-viewer-canvas) 73%, transparent);
    border-radius: var(--fl-radius-control);
  }
  .tm-detail {
    display: flex;
    flex-direction: column;
    align-items: start;
    gap: var(--fl-space-2);
    padding: var(--fl-space-4);
  }
  .tm-detail strong {
    font-size: var(--fl-font-small);
    font-weight: 550;
    overflow-wrap: anywhere;
  }
  .tm-detail span,
  .tm-detail small {
    font-size: var(--fl-font-micro);
    color: var(--fl-muted);
  }
  .tm-more {
    display: flex;
    justify-content: center;
    padding: var(--fl-space-5) 0 0;
  }
  .tm-all {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-2);
    padding: var(--fl-space-4) 0 var(--fl-space-6);
    border-top: 1px solid var(--fl-border);
  }
  .tm-notice {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    padding: var(--fl-space-3);
    font-size: var(--fl-font-small);
    background: var(--fl-panel);
    border-inline-start: 2px solid var(--fl-accent);
  }
  .tm-notice span {
    flex: 1;
  }
  .tm-error {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    padding: var(--fl-space-3);
    background: var(--fl-panel);
    border-inline-start: 2px solid var(--fl-danger);
  }
  .tm-danger :global(button) {
    color: var(--fl-danger);
    border-color: color-mix(in srgb, var(--fl-danger) 35%, var(--fl-border));
  }
  .tm-dialog {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-3);
    min-width: min(32rem, 100%);
    margin-top: var(--fl-space-3);
    font-size: var(--fl-font-small);
  }
  .tm-dialog p {
    color: var(--fl-muted);
    line-height: 1.6;
  }
  .tm-dialog p strong {
    color: var(--fl-text);
  }
  .tm-preview {
    width: 100%;
    max-height: 60vh;
    object-fit: contain;
    background: var(--fl-canvas);
  }
  .tm-delete-list {
    padding: var(--fl-space-3) var(--fl-space-3) var(--fl-space-3) var(--fl-space-8);
    list-style: disc;
    line-height: 1.8;
    overflow-wrap: anywhere;
    background: var(--fl-canvas);
  }
  .tm-dialog-actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: var(--fl-space-2);
  }
  @media (max-width: 700px) {
    .tm-toolbar > input {
      flex-basis: 100%;
    }
    .tm-toolbar > select {
      flex: 1 1 0;
      min-width: 0;
    }
    .tm-count {
      flex-basis: 100%;
      margin-inline-start: 0;
    }
    .tm-grid {
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: var(--fl-space-3);
    }
    .tm-actions > label {
      flex-basis: 100%;
    }
    .tm-detail {
      padding: var(--fl-space-3);
    }
  }
</style>
