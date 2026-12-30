<script lang="ts" module>
  import type { PeopleGridSort } from '$lib/frameleaf/people';
  import type { PeopleShow } from '$lib/frameleaf/people-rows';
  import type {
    PeopleListItemDto,
    PersonMergeSuggestionDto,
    PersonMergeVerdict,
    PersonResponseDto,
    PersonSplitSuggestionDto,
    PersonSplitVerdict,
  } from '@frameleaf/sdk';
  import type { Snippet } from 'svelte';

  const SHOWS: PeopleShow[] = ['named', 'unnamed', 'look', 'hidden'];

  /** What the People page lends the 2.0 layout: who is on it, its choices and its commands. */
  export interface PeoplePageTools {
    people: PeopleListItemDto[];
    sort: PeopleGridSort;
    showHidden: boolean;
    hasNextPage: boolean;
    loading: boolean;
    loadNextPage: () => void;
    /** Everybody ticked, by row id. */
    selecting: boolean;
    checkedIds: string[];
    exitSelection: () => void;
    /** Face recognition is off, or a notice is up: nothing is asked. */
    asking: boolean;
    merges: PersonMergeSuggestionDto[];
    splits: PersonSplitSuggestionDto[];
    answering: boolean;
    acceptMerge: (entry: PersonMergeSuggestionDto) => Promise<void>;
    answerMerge: (entry: PersonMergeSuggestionDto, verdict: PersonMergeVerdict) => Promise<void>;
    answerSplit: (entry: PersonSplitSuggestionDto, verdict: PersonSplitVerdict) => Promise<void>;
    rename: (name: string, person: PeopleListItemDto) => Promise<void>;
    favorite: (person: PeopleListItemDto) => Promise<void>;
    /** Hides or shows people without saying so; answers who was changed. */
    saveHidden: (ids: string[], isHidden: boolean) => Promise<{ updated: string[]; failed: number }>;
    /** Everybody named, or nobody: a reset or merge of the people given. */
    askAbout: (type: 'merge' | 'reset', people: PeopleListItemDto[]) => void;
    mergeInto: (person: PeopleListItemDto) => void;
    dates: (person: PeopleListItemDto) => void;
    editCategories: () => void;
    changed: (person: PersonResponseDto) => void;
    /** Somebody was merged into another person: nothing is asked about them again, and the list is read anew. */
    mergedAway: (id: string) => void;
    /** Shown when nobody has been found, with why. */
    empty: Snippet;
    notice: Snippet;
  }
</script>

<script lang="ts">
  import { goto } from '$app/navigation';
  import PageFilter from '$lib/components/frameleaf/look2/PageFilter.svelte';
  import { pageFinder } from '$lib/frameleaf/page-finder.svelte';
  import { page as route } from '$app/state';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import EmptyState from '$lib/components/frameleaf/EmptyState.svelte';
  import PeopleFace from '$lib/components/frameleaf/look2/PeopleFace.svelte';
  import PeopleSortMenu from '$lib/components/frameleaf/look2/PeopleSortMenu.svelte';
  import PeopleTable from '$lib/components/frameleaf/look2/PeopleTable.svelte';
  import PersonCategoriesDialog from '$lib/components/frameleaf/look2/PersonCategoriesDialog.svelte';
  import ListSkeleton from '$lib/components/frameleaf/ListSkeleton.svelte';
  import PersonTabs, { PANEL, tabId, type PersonTab } from '$lib/components/frameleaf/look2/PersonTabs.svelte';
  import Menu from '$lib/components/frameleaf/Menu.svelte';
  import MenuItem from '$lib/components/frameleaf/MenuItem.svelte';
  import FeaturedPhotoDialog from '$lib/components/frameleaf/people/FeaturedPhotoDialog.svelte';
  import MergeSuggestionBanner from '$lib/components/frameleaf/people/MergeSuggestionBanner.svelte';
  import MixedPersonBanner from '$lib/components/frameleaf/people/MixedPersonBanner.svelte';
  import PeopleInfiniteScroll from '$lib/components/frameleaf/people/PeopleInfiniteScroll.svelte';
  import PersonNameField from '$lib/components/frameleaf/people/PersonNameField.svelte';
  import PetDialogs from '$lib/components/frameleaf/pets/PetDialogs.svelte';
  import PetRecognitionPanel from '$lib/components/frameleaf/pets/PetRecognitionPanel.svelte';
  import PetReviewPanel from '$lib/components/frameleaf/pets/PetReviewPanel.svelte';
  import WildlifeChips from '$lib/components/frameleaf/wildlife/WildlifeChips.svelte';
  import { isUnnamedPerson } from '$lib/frameleaf/people';
  import { look } from '$lib/frameleaf/look.svelte';
  import { menuName } from '$lib/frameleaf/menu-name';
  import {
    leadRows,
    naturalOrder,
    personRow,
    petRow,
    pickRows,
    sortRows,
    type PeopleRow,
  } from '$lib/frameleaf/people-rows';
  import { PetsPage } from '$lib/frameleaf/pets-page.svelte';
  import { personCategories } from '$lib/frameleaf/person-categories.svelte';
  import { personResets } from '$lib/frameleaf/person-resets.svelte';
  import { toastUndo } from '$lib/frameleaf/toast';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { eventManager } from '$lib/managers/event-manager.svelte';
  import { Route } from '$lib/route';
  import { withBase } from '$lib/utils/base-path';
  import { handleError } from '$lib/utils/handle-error';
  import { PersonMergeVerdict as Merge, PersonSplitVerdict as Split, setPersonCategories } from '@frameleaf/sdk';
  import { Icon, toastManager } from '@frameleaf/ui';
  import {
    mdiAccountCogOutline,
    mdiAccountOffOutline,
    mdiCakeVariantOutline,
    mdiCallMerge,
    mdiCheck,
    mdiCheckboxMultipleMarkedOutline,
    mdiClockOutline,
    mdiClose,
    mdiDotsHorizontal,
    mdiEyeOffOutline,
    mdiEyeOutline,
    mdiFamilyTree,
    mdiHeart,
    mdiHeartOffOutline,
    mdiHeartOutline,
    mdiImageMultipleOutline,
    mdiImageOutline,
    mdiInformationOutline,
    mdiMagnify,
    mdiPawOutline,
    mdiPencilOutline,
    mdiPlus,
    mdiRestore,
    mdiTagOutline,
    mdiTrashCanOutline,
  } from '@mdi/js';
  import { onDestroy, onMount, untrack } from 'svelte';
  import { t } from 'svelte-i18n';

  /**
   * People and Pets in Frameleaf 2.0 (FL-2486, prototype `src/look2/PeoplePage.jsx`): today's People and Pets pages in
   * one place. Everyday shows portraits and asks who the rest are; Advanced shows the same people and pets as a table
   * with Info beside it. What the page knows and does about people is the People page's own, and about pets PetsPage's.
   * Without `page` (somebody who turned People off) it is their pets alone.
   */
  let { page, search = $bindable('') }: { page?: PeoplePageTools; search?: string } = $props();

  const pets = new PetsPage();
  onMount(() => void pets.load());
  onDestroy(() => pets.stop());

  const everyday = $derived(!look.isAdvanced);
  // The tab and the categories are in the address, so a link opens them and Back returns to them.
  const inAddress = $derived(route.url.searchParams.get('show'));
  const show = $derived<PeopleShow>(
    !page || inAddress === 'pets'
      ? 'pets'
      : // Everyday has no Named, Hidden and the like: coming from Advanced it opens on everyone.
        (!everyday && SHOWS.find((id) => id === inAddress)) || 'all',
  );
  const categoryIds = $derived(route.url.searchParams.get('category')?.split(',') ?? []);
  const turnTo = (next: PeopleShow, categories: string[]) => {
    const url = new URL(route.url.href);
    for (const [key, value] of [
      ['show', next === 'all' ? '' : next],
      ['category', categories.join(',')],
    ]) {
      if (value) {
        url.searchParams.set(key, value);
      } else {
        url.searchParams.delete(key);
      }
    }
    editingId = undefined;
    if (url.search !== route.url.search) {
      void goto(url, { replaceState: true, reset: false });
    }
  };
  let order = $state<'asc' | 'desc'>();
  let everyQuestion = $state(false);
  let editingId = $state<string>();
  let menuId = $state<string>();
  let menuAt = $state<{ x: number; y: number } | null>(null);
  /** The row Info is about, "" while it is open and empty. Advanced only. */
  let infoId = $state<string>();
  let dialog = $state.raw<{ type: 'categories' | 'featured'; people: PeopleListItemDto[] }>();
  let dialogOpen = $state(false);
  let comparing = $state(false);
  let anchor: string | undefined;
  // Without People there is no page to keep them: pets are then picked and sorted here.
  let own = $state({ sort: 'name' as PeopleGridSort, selecting: false, checkedIds: [] as string[], showHidden: false });
  const list = $derived(page ?? own);

  const sort = $derived(list.sort);
  const way = $derived(everyday ? naturalOrder(sort) : (order ?? naturalOrder(sort)));
  const chosenCategories = $derived(
    categoryIds.filter((id) => personCategories.list.some((category) => category.id === id)),
  );

  const nameOf = (row: PeopleRow) =>
    row.unnamed ? $t(row.pet ? 'frameleaf_pets_unnamed' : 'unnamed_person') : row.name;
  const here = $derived(`${Route.people()}${route.url.search}`);
  const itemsOf = (row: PeopleRow) => $t('frameleaf_people_items_count', { values: { count: row.items } });
  const hrefOf = (row: PeopleRow) =>
    row.pet ? Route.viewPet({ id: row.pet.id }) : Route.viewPerson({ id: row.id }, { previousRoute: here });

  /* ---- who is here ---- */
  const rows = $derived([
    ...(page?.people ?? []).map((person) => personRow(person)),
    ...pets.pets.map((pet) => petRow(pet)),
  ]);
  const byId = $derived(new Map(rows.map((row) => [row.id, row])));
  const merges = $derived(page?.asking ? page.merges : []);
  const splits = $derived(page?.asking ? page.splits : []);
  const asking = $derived(
    new Set([
      ...merges.flatMap(({ person, suggestion }) => [person.id, suggestion.id]),
      ...splits.map(({ person }) => person.id),
      ...personResets.toCheck.map(({ personId }) => personId),
      ...pets.candidates.map(({ petId }) => `pet:${petId}`),
    ]),
  );
  const shown = $derived(
    sortRows(
      pickRows(everyday && !list.showHidden ? rows.filter(({ isHidden }) => !isHidden) : rows, {
        show,
        categoryIds: show === 'pets' ? [] : chosenCategories,
        search,
        asking,
      }),
      sort,
      way,
    ),
  );
  /** Everyday keeps people without a name apart, under "Who Is This?". */
  const apart = $derived(everyday && show === 'all' && chosenCategories.length === 0 && !search.trim());
  const portraits = $derived(everyday ? shown.filter((row) => !apart || !row.unnamed || row.pet) : []);
  const leadIds = $derived(everyday && !search.trim() ? leadRows(portraits) : new Set<string>());
  const leads = $derived(portraits.filter(({ id }) => leadIds.has(id)));
  const rest = $derived(portraits.filter(({ id }) => !leadIds.has(id)));
  const strangers = $derived(apart ? shown.filter((row) => row.unnamed && !row.pet) : []);
  const questions = $derived(merges.length + splits.length);
  const shownStrangers = $derived(everyQuestion ? strangers : strangers.slice(0, 3));
  const onPage = $derived(everyday ? [...leads, ...rest, ...shownStrangers] : shown);
  // The top bar's search box finds people and pets while this page is open.
  $effect(() =>
    pageFinder.offer({
      kind: 'people',
      narrows: true,
      get text() {
        return search;
      },
      set text(value) {
        search = value;
      },
      get found() {
        return shown.map((row) => ({
          id: row.id,
          label: nameOf(row),
          note: itemsOf(row),
          person: row.person,
          icon: mdiPawOutline,
          run: () => void goto(hrefOf(row)),
        }));
      },
    }),
  );
  const hiddenCount = $derived(rows.filter(({ isHidden }) => isHidden).length);
  const summary = $derived(
    [
      page && $t('frameleaf_people_count', { values: { count: page.people.length } }),
      $t('frameleaf_pets_count', { values: { count: pets.pets.length } }),
      hiddenCount > 0 && $t('frameleaf_people_hidden_total', { values: { count: hiddenCount } }),
    ]
      .filter(Boolean)
      .join(' · '),
  );

  const noPeople = $derived(
    !!page && page.people.length === 0 && !page.hasNextPage && show !== 'pets' && !search.trim(),
  );

  // Somebody further down the list may still fit the tab; and a list turned round starts from its last page.
  $effect(() => {
    // Large portraits alone draw no list that asks for more as it scrolls.
    const nobodyAsks = everyday ? rest.length === 0 && !(everyQuestion && strangers.length > 0) : onPage.length === 0;
    if (page?.hasNextPage && !page.loading && show !== 'pets' && (nobodyAsks || way !== naturalOrder(sort))) {
      page.loadNextPage();
    }
  });

  /* ---- picking several ---- */
  const checked = $derived(new Set(list.checkedIds));
  const chosen = $derived(onPage.filter(({ id }) => checked.has(id)));
  const chosenPeople = $derived(chosen.flatMap(({ person }) => person ?? []));
  const onlyPeople = $derived(chosen.length > 0 && chosenPeople.length === chosen.length);
  /** Two pets and nobody else: pets merge one into another, as from a pet's own menu (FL-2513). */
  const petPair = $derived.by(() => {
    const [first, second] = chosen.map(({ pet }) => pet);
    return chosen.length === 2 && first && second ? ([first, second] as const) : undefined;
  });
  const allPicked = $derived(onPage.length > 0 && chosen.length === onPage.length);
  const allHidden = $derived(chosen.length > 0 && chosen.every(({ isHidden }) => isHidden));

  /** Everybody was asked for before everybody was loaded: chosen once they are. */
  let pickingAll = $state(false);
  let hiding = $state(false);
  const clear = () => {
    pickingAll = false;
    if (page) {
      page.exitSelection();
    } else {
      own.selecting = false;
      own.checkedIds = [];
    }
    anchor = undefined;
  };
  /** Only those an action was about: more may have been chosen while it ran, or on another tab. */
  const unpick = (ids: string[]) => {
    const settled = new Set(ids);
    const left = list.checkedIds.filter((id) => !settled.has(id));
    if (left.length > 0) {
      list.checkedIds = left;
    } else {
      clear();
    }
  };
  const pick = (id: string, range: boolean) => {
    pickingAll = false;
    const ids = onPage.map((row) => row.id);
    const [from, to] = [anchor === undefined ? -1 : ids.indexOf(anchor), ids.indexOf(id)];
    const before = list.selecting ? list.checkedIds : [];
    list.selecting = true;
    if (range && from !== -1) {
      list.checkedIds = [...new Set([...before, ...ids.slice(Math.min(from, to), Math.max(from, to) + 1)])];
    } else {
      list.checkedIds = before.includes(id) ? before.filter((other) => other !== id) : [...before, id];
    }
    anchor = id;
  };
  const pickAll = () => {
    list.selecting = true;
    if (allPicked) {
      list.checkedIds = [];
    } else if (page?.hasNextPage && show !== 'pets') {
      pickingAll = true;
    } else {
      everyQuestion = true;
      list.checkedIds = onPage.map(({ id }) => id);
    }
  };
  $effect(() => {
    if (!pickingAll || page?.loading) {
      return;
    }
    if (page?.hasNextPage && show !== 'pets') {
      page.loadNextPage();
    } else {
      pickingAll = false;
      untrack(pickAll);
    }
  });
  const hideChosen = async () => {
    if (hiding) {
      return;
    }
    hiding = true;
    try {
      unpick(await setShown(chosen, allHidden));
    } finally {
      hiding = false;
    }
  };
  const pickUnnamed = () => {
    pickingAll = false;
    turnTo(everyday ? 'all' : 'unnamed', []);
    search = '';
    everyQuestion = true;
    list.selecting = true;
    list.checkedIds = rows.filter((row) => row.person && row.unnamed && !row.isHidden).map(({ id }) => id);
  };

  /**
   * Pressing somebody twice opens them. The first press opens Info, which can move a button under the pointer: the
   * second is taken before it gets there.
   */
  let pressed: PeopleRow | undefined;
  const twice = (event: MouseEvent) => {
    const row = pressed;
    pressed = undefined;
    if (row && event.detail === 2) {
      event.preventDefault();
      event.stopPropagation();
      open(row);
    }
  };
  const press = (event: MouseEvent, row: PeopleRow) => {
    if (list.selecting || event.metaKey || event.ctrlKey || event.shiftKey) {
      event.preventDefault();
      pick(row.id, event.shiftKey);
    } else if (!everyday) {
      event.preventDefault();
      infoId = row.id;
      pressed = row;
    }
  };
  const open = (row: PeopleRow) => void goto(hrefOf(row));

  const onkeydown = (event: KeyboardEvent) => {
    const target = event.target instanceof Element ? event.target : undefined;
    if (
      event.defaultPrevented ||
      target?.closest('input:not([type=checkbox]), textarea, select, dialog, [role=menu]') ||
      document.querySelector('dialog[open]')
    ) {
      return;
    }
    if (event.key === 'Escape' && list.selecting) {
      clear();
    } else if (event.key.toLowerCase() === 'a' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      pickAll();
    }
  };

  /* ---- changes ---- */
  /** Answers who of `set` is now as asked. */
  const setShown = async (set: PeopleRow[], visible: boolean, undoable = true): Promise<string[]> => {
    const changing = set.filter(({ isHidden }) => isHidden === visible);
    const settled = set.filter(({ isHidden }) => isHidden !== visible).map(({ id }) => id);
    const people = changing.filter(({ person }) => person);
    try {
      const saved =
        people.length > 0
          ? await page!.saveHidden(
              people.map(({ id }) => id),
              !visible,
            )
          : undefined;
      const done = people.filter(({ id }) => saved?.updated.includes(id));
      for (const row of changing) {
        if (row.pet && (await pets.update(row.pet, { isHidden: !visible }))) {
          done.push(row);
        }
      }
      if (saved?.failed) {
        toastManager.warning(
          $t(visible ? 'frameleaf_people_bulk_show_failed' : 'frameleaf_people_bulk_hide_failed', {
            values: { count: saved.failed },
          }),
        );
      }
      settled.push(...done.map(({ id }) => id));
      if (done.length === 0) {
        return settled;
      }
      const values = { count: done.length, name: nameOf(done[0]) };
      const message =
        done.length === 1
          ? $t(visible ? 'frameleaf_people_shown_status' : 'frameleaf_people_hidden_status', { values })
          : done.every(({ person }) => person)
            ? $t(visible ? 'frameleaf_people_bulk_shown_status' : 'frameleaf_people_bulk_hidden_status', { values })
            : $t(visible ? 'frameleaf_people_pets_shown_status' : 'frameleaf_people_hidden_total', { values });
      if (undoable) {
        toastUndo(
          message,
          () =>
            void setShown(
              done.map((row) => ({ ...row, isHidden: !visible })),
              !visible,
              false,
            ),
        );
      } else {
        toastManager.primary(message);
      }
    } catch (error) {
      handleError(error, $t('errors.unable_to_change_visibility', { values: { count: changing.length } }));
    }
    return settled;
  };
  const rename = (row: PeopleRow, name: string) => {
    editingId = undefined;
    void (row.pet ? pets.rename(row.pet, name) : page?.rename(name, row.person!));
  };
  const favorite = (row: PeopleRow) =>
    void (row.pet ? pets.toggle(row.pet, { isFavorite: !row.isFavorite }) : page?.favorite(row.person!));
  const ask = (type: 'categories' | 'featured', people: PeopleListItemDto[]) => {
    dialog = { type, people };
    dialogOpen = true;
  };
  const saveCategories = async (people: PeopleListItemDto[], categoriesOf: (person: PeopleListItemDto) => string[]) => {
    try {
      for (const person of people) {
        const { categoryIds } = await setPersonCategories({
          id: person.id,
          personCategoriesSetDto: { categoryIds: categoriesOf(person) },
        });
        // Renamed or made a favorite while this was being saved: only the categories are from here.
        page?.changed({ ...(byId.get(person.id)?.person ?? person), categoryIds });
      }
      toastManager.primary($t('frameleaf_person_categories_saved'));
      unpick(people.map(({ id }) => id));
      return true;
    } catch (error) {
      handleError(error, $t('frameleaf_person_categories_error'));
      return false;
    }
  };

  /* ---- the menu ---- */
  const target = $derived(menuId === undefined ? undefined : byId.get(menuId));
  const openMenu = (event: MouseEvent | KeyboardEvent, row: PeopleRow) => {
    if (event instanceof KeyboardEvent && !(event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))) {
      return;
    }
    // Text being typed keeps the browser's own menu.
    if (event.target instanceof Element && event.target.closest('input[type=text], input[role=combobox]')) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
    const atPointer = event.type === 'contextmenu' && (event as MouseEvent).clientX > 0;
    menuId = row.id;
    menuAt = atPointer
      ? { x: (event as MouseEvent).clientX, y: (event as MouseEvent).clientY }
      : { x: box.left, y: box.bottom + 4 };
  };

  /* ---- tabs ---- */
  const tabs = $derived<PersonTab[]>(
    everyday
      ? [
          { id: 'all', label: $t('all') },
          ...personCategories.list.map(({ id, name }) => ({ id: `category:${id}`, label: name })),
          { id: 'pets', label: $t('frameleaf_pets_title') },
        ]
      : [
          { id: 'all', label: $t('all') },
          { id: 'named', label: $t('frameleaf_people_filter_named') },
          { id: 'unnamed', label: $t('frameleaf_people_filter_unnamed') },
          { id: 'look', label: $t('frameleaf_people_needs_look') },
          { id: 'hidden', label: $t('frameleaf_people_hidden_badge') },
          { id: 'pets', label: $t('frameleaf_pets_title') },
        ],
  );
  const tab = $derived(
    everyday && show !== 'pets' ? (chosenCategories.length === 1 ? `category:${chosenCategories[0]}` : 'all') : show,
  );
  const choose = (id: string) => {
    const category = id.startsWith('category:') ? id.slice('category:'.length) : undefined;
    pickingAll = false;
    turnTo(category ? 'all' : (id as PeopleShow), everyday ? (category ? [category] : []) : chosenCategories);
  };
  const title = $derived($t(page ? 'frameleaf_look_name_people_pets' : 'frameleaf_pets_title'));
  const toggleCategory = (id: string) => {
    turnTo(
      show,
      chosenCategories.includes(id) ? chosenCategories.filter((other) => other !== id) : [...chosenCategories, id],
    );
  };
</script>

<svelte:document {onkeydown} />

{#snippet nameField(row: PeopleRow)}
  {#if row.pet}
    <PersonNameField
      person={row.pet}
      suggest={false}
      maxLength={100}
      placeholder={$t('frameleaf_pets_add_a_name')}
      onCommit={(name) => rename(row, name)}
      onCancel={() => (editingId = undefined)}
    />
  {:else if row.person}
    <PersonNameField
      person={row.person}
      placeholder={$t(row.unnamed ? 'add_a_name' : 'name')}
      onCommit={(name) => rename(row, name)}
      onCancel={() => (editingId = undefined)}
    />
  {/if}
{/snippet}

{#snippet check(row: PeopleRow)}
  <label class="fl2-pp-check">
    <input
      type="checkbox"
      checked={checked.has(row.id)}
      aria-label={$t('frameleaf_people_select_person', { values: { name: nameOf(row) } })}
      onclick={(event) => pick(row.id, event.shiftKey)}
    />
    <Icon icon={mdiCheck} size="14" aria-hidden={true} />
  </label>
{/snippet}

{#snippet more(row: PeopleRow)}
  <button
    type="button"
    class="fl2-pp-more"
    aria-haspopup="menu"
    aria-label={$t('frameleaf_people_more_actions_for', { values: { name: nameOf(row) } })}
    onclick={(event) => openMenu(event, row)}
  >
    <Icon icon={mdiDotsHorizontal} size="20" aria-hidden={true} />
  </button>
{/snippet}

{#snippet marks(row: PeopleRow)}
  {#if row.isFavorite}<Icon icon={mdiHeart} size="16" title={$t('favorite')} />{/if}
  {#if row.isHidden}<Icon icon={mdiEyeOffOutline} size="16" title={$t('frameleaf_people_hidden_badge')} />{/if}
{/snippet}

{#snippet card(row: PeopleRow, kind: 'lead' | 'tile' | 'who')}
  {@const name = nameOf(row)}
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <article
    class={{ 'fl2-pp-lead': kind === 'lead', 'fl2-pp-tile': kind === 'tile', 'fl2-pp-who': kind === 'who' }}
    data-people-id={row.id}
    data-picked={checked.has(row.id) ? '' : undefined}
    data-hidden={row.isHidden ? '' : undefined}
    oncontextmenu={(event) => openMenu(event, row)}
    onkeydown={(event) => openMenu(event, row)}
  >
    <a
      class="fl2-pp-photo"
      href={hrefOf(row)}
      draggable="false"
      aria-label={$t('frameleaf_people_open_person', { values: { name } })}
      onclick={(event) => press(event, row)}
    >
      <PeopleFace {row} large={kind === 'lead'} />
      {#if kind === 'lead' && editingId !== row.id}
        <span class="fl2-pp-over">
          <strong><span>{name}</span>{@render marks(row)}</strong>
          <span>{itemsOf(row)}</span>
        </span>
      {/if}
    </a>
    {@render check(row)}
    {#if kind === 'lead'}
      {@render more(row)}
      {#if editingId === row.id}{@render nameField(row)}{/if}
    {:else if kind === 'tile'}
      <div class="fl2-pp-line">
        {#if editingId === row.id}
          {@render nameField(row)}
        {:else}
          <a href={hrefOf(row)} draggable="false" tabindex="-1" title={name} onclick={(event) => press(event, row)}>
            <strong>{name}</strong>
            {@render marks(row)}
          </a>
          {@render more(row)}
        {/if}
      </div>
      <p>{itemsOf(row)}</p>
    {:else}
      <div>
        <p><span>{itemsOf(row)}</span>{@render more(row)}</p>
        {#if editingId === row.id}
          {@render nameField(row)}
        {:else}
          <button type="button" class="fl2-pp-add" onclick={() => (editingId = row.id)}>{$t('add_a_name')}</button>
        {/if}
      </div>
    {/if}
  </article>
{/snippet}

<!-- One question at a time, as on the classic page; "Compare the photos" opens the same question with its evidence. -->
{#snippet question()}
  {@const merge = merges[0]}
  {@const split = merge ? undefined : splits[0]}
  {@const about = merge ? [merge.person, merge.suggestion] : split ? [split.person] : []}
  {#if about.length > 0}
    <article class="fl2-pp-ask">
      <button
        type="button"
        class="fl2-pp-pair"
        aria-label={$t('frameleaf_people_compare_photos')}
        title={$t('frameleaf_people_compare_photos')}
        onclick={() => (comparing = true)}
      >
        {#each about as person (person.id)}
          <span><PeopleFace row={personRow({ ...person, assetCount: 0, lastSeenAt: null })} /></span>
        {/each}
      </button>
      <div>
        <h3>
          {#if merge}
            {$t('frameleaf_people_merge_suggestion_question')}
          {:else if split && !isUnnamedPerson(split.person)}
            {$t('frameleaf_people_split_suggestion_question', { values: { name: split.person.name } })}
          {:else}
            {$t('frameleaf_people_split_suggestion_question_unnamed')}
          {/if}
        </h3>
        <p>
          {about.map((person) => (isUnnamedPerson(person) ? $t('unnamed_person') : person.name)).join(' · ')}
          {#if questions > 1}
            <small>{$t('frameleaf_people_merge_suggestion_more', { values: { count: questions - 1 } })}</small>
          {/if}
        </p>
        <div class="fl2-pp-answers">
          {#if merge}
            <Button disabled={page?.answering} onclick={() => void page?.acceptMerge(merge)}>
              {$t('frameleaf_people_merge_suggestion_accept')}
            </Button>
            <Button disabled={page?.answering} onclick={() => void page?.answerMerge(merge, Merge.Different)}>
              {$t('frameleaf_people_merge_suggestion_reject')}
            </Button>
          {:else if split}
            <Button disabled={page?.answering} onclick={() => void page?.answerSplit(split, Split.Same)}>
              {isUnnamedPerson(split.person)
                ? $t('frameleaf_people_split_suggestion_same_unnamed')
                : $t('frameleaf_people_split_suggestion_same', {
                    values: { name: split.person.name.trim().split(/\s+/, 1)[0] },
                  })}
            </Button>
            <Button disabled={page?.answering} onclick={() => void page?.answerSplit(split, Split.Split)}>
              {$t('frameleaf_people_split_suggestion_split')}
            </Button>
          {/if}
          <Menu label={$t('frameleaf_people_merge_suggestion_more_answers')} align="end">
            {#snippet trigger()}<Icon icon={mdiDotsHorizontal} size="20" aria-hidden={true} />{/snippet}
            <MenuItem onSelect={() => (comparing = true)}>
              <Icon icon={mdiImageMultipleOutline} size="18" aria-hidden={true} />{$menuName(
                'frameleaf_people_compare_photos',
              )}
            </MenuItem>
            <MenuItem
              onSelect={() =>
                void (merge ? page?.answerMerge(merge, Merge.Later) : split && page?.answerSplit(split, Split.Later))}
            >
              <Icon icon={mdiClockOutline} size="18" aria-hidden={true} />{$menuName(
                'frameleaf_people_merge_suggestion_skip',
              )}
            </MenuItem>
            {#if merge}
              <MenuItem onSelect={() => void page?.answerMerge(merge, Merge.Ignore)}>
                <Icon icon={mdiEyeOffOutline} size="18" aria-hidden={true} />
                {isUnnamedPerson(merge.person)
                  ? $menuName('frameleaf_people_merge_suggestion_ignore_unnamed')
                  : $menuName('frameleaf_people_merge_suggestion_ignore', { values: { name: merge.person.name } })}
              </MenuItem>
            {/if}
          </Menu>
        </div>
      </div>
    </article>
  {/if}
{/snippet}

{#snippet sortMenu()}
  <PeopleSortMenu
    {sort}
    onSort={(id) => {
      list.sort = id;
      order = undefined;
    }}
  />
{/snippet}

<div class="fl2-pp-split" onclickcapture={twice}>
  <section class="fl2-people" class:is-advanced={!everyday} class:is-selecting={list.selecting} aria-label={title}>
    <header class="fl2-pp-head">
      <div>
        <h1>{title}</h1>
        {#if !everyday}<p>{summary}</p>{/if}
      </div>
      <div class="fl2-pp-tools">
        {#if page}
          <a href={withBase('/people/manage')} aria-label={$t('frameleaf_look_name_manage_people')}>
            <Icon icon={mdiAccountCogOutline} size="18" aria-hidden={true} />
            <span class="fl2-pp-word">{$t('frameleaf_look_name_manage_people')}</span>
          </a>
          <a href={Route.familyTree()} aria-label={$t('frameleaf_look_name_family_tree')}>
            <Icon icon={mdiFamilyTree} size="18" aria-hidden={true} />
            <span class="fl2-pp-word">{$t('frameleaf_look_name_family_tree')}</span>
          </a>
          {#if !everyday}
            <button type="button" aria-label={$t('frameleaf_person_categories_edit')} onclick={page.editCategories}>
              <Icon icon={mdiPencilOutline} size="18" aria-hidden={true} />
              <span class="fl2-pp-word">{$t('frameleaf_person_categories_edit')}</span>
            </button>
          {/if}
        {/if}
        {#if everyday}{@render sortMenu()}{/if}
        <Menu label={$t(page ? 'frameleaf_people_more_label' : 'more')} align="end">
          {#snippet trigger()}<Icon icon={mdiDotsHorizontal} size="20" aria-hidden={true} />{/snippet}
          {#if everyday}
            <MenuItem checked={list.showHidden} onSelect={() => (list.showHidden = !list.showHidden)}>
              <Icon icon={mdiEyeOutline} size="18" aria-hidden={true} />{$menuName('frameleaf_people_show_hidden')}
            </MenuItem>
          {/if}
          {#if page && everyday}
            <MenuItem onSelect={page.editCategories}>
              <Icon icon={mdiPencilOutline} size="18" aria-hidden={true} />{$menuName(
                'frameleaf_person_categories_edit_more',
              )}
            </MenuItem>
          {/if}
          <div class="fl2-menu-separator" role="separator"></div>
          <MenuItem onSelect={() => (list.selecting = true)}>
            <Icon icon={mdiCheckboxMultipleMarkedOutline} size="18" aria-hidden={true} />{$menuName('select')}
          </MenuItem>
          {#if rows.some((row) => row.person && row.unnamed && !row.isHidden)}
            <MenuItem onSelect={pickUnnamed}>
              <Icon icon={mdiAccountOffOutline} size="18" aria-hidden={true} />
              {$menuName('frameleaf_people_select_unnamed', {
                values: { count: rows.filter((row) => row.person && row.unnamed && !row.isHidden).length },
              })}
            </MenuItem>
          {/if}
          <div class="fl2-menu-separator" role="separator"></div>
          <MenuItem onSelect={() => pets.ask({ type: 'create' })}>
            <Icon icon={mdiPawOutline} size="18" aria-hidden={true} />{$menuName('frameleaf_pets_create')}
          </MenuItem>
        </Menu>
      </div>
    </header>

    <div class="fl2-pp-bar">
      {#if page}
        <PersonTabs {tabs} bind:tab={() => tab, choose} panel={PANEL} />
        {#if everyday}
          <button
            type="button"
            class="fl2-pp-more"
            aria-label={$t('frameleaf_person_categories_edit')}
            title={$t('frameleaf_person_categories_edit')}
            onclick={page.editCategories}
          >
            <Icon icon={mdiPencilOutline} size="18" aria-hidden={true} />
          </button>
        {/if}
      {/if}
      <div class="fl2-pp-tools">
        <PageFilter bind:text={search} />
        {#if !everyday}
          {#if page && personCategories.list.length > 0 && show !== 'pets'}
            <Menu label={$t('frameleaf_analytics_col_category')} align="end">
              {#snippet trigger()}
                <Icon icon={mdiTagOutline} size="18" aria-hidden={true} />
                <span class="fl2-pp-word">
                  {chosenCategories.length > 0
                    ? personCategories.list
                        .filter(({ id }) => chosenCategories.includes(id))
                        .map(({ name }) => name)
                        .join(', ')
                    : $menuName('frameleaf_analytics_col_category')}
                </span>
              {/snippet}
              <MenuItem checked={chosenCategories.length === 0} onSelect={() => turnTo(show, [])}>
                {$menuName('frameleaf_person_categories_everyone')}
              </MenuItem>
              <div class="fl2-menu-separator" role="separator"></div>
              {#each personCategories.list as category (category.id)}
                <MenuItem checked={chosenCategories.includes(category.id)} onSelect={() => toggleCategory(category.id)}>
                  {category.name}
                </MenuItem>
              {/each}
            </Menu>
          {/if}
          {@render sortMenu()}
          <button
            type="button"
            aria-pressed={infoId !== undefined}
            onclick={() => (infoId = infoId === undefined ? (chosen[0]?.id ?? shown[0]?.id ?? '') : undefined)}
          >
            <Icon icon={mdiInformationOutline} size="18" aria-hidden={true} />
            <span class="fl2-pp-word">{$t('info')}</span>
          </button>
        {/if}
      </div>
    </div>

    {@render page?.notice()}

    <div {...page && { id: PANEL, role: 'tabpanel', 'aria-labelledby': tabId(tab) }}>
      {#if show === 'pets' && !search.trim()}
        <WildlifeChips placement="pets" />
        {#if pets.candidates.length > 0}{@render review()}{/if}
      {/if}
      {#if !everyday && show === 'look' && questions > 0}
        <div class="fl2-pp-questions">{@render question()}</div>
      {/if}

      {#if everyday}
        {#if leads.length > 0}
          <div class="fl2-pp-leads">
            {#each leads as row (row.id)}{@render card(row, 'lead')}{/each}
          </div>
        {/if}
        {#if rest.length > 0}
          <div class="fl2-pp-grid">
            <PeopleInfiniteScroll
              people={rest}
              hasNextPage={page?.hasNextPage && show !== 'pets'}
              loadNextPage={() => page?.loadNextPage()}
            >
              {#snippet children({ person: row })}{@render card(row, 'tile')}{/snippet}
            </PeopleInfiniteScroll>
          </div>
        {/if}
        {#if apart && questions + strangers.length > 0}
          <section class="fl2-pp-section" aria-labelledby="fl2-pp-who">
            <header>
              <h2 id="fl2-pp-who">{$t('frameleaf_people_who_is_this')}</h2>
              {#if strangers.length > 3}
                <button type="button" aria-expanded={everyQuestion} onclick={() => (everyQuestion = !everyQuestion)}>
                  {everyQuestion
                    ? $t('frameleaf_albums_show_less')
                    : $t('frameleaf_albums_show_all', { values: { count: strangers.length } })}
                </button>
              {/if}
            </header>
            {#if everyQuestion}
              {#if questions > 0}<div class="fl2-pp-questions">{@render question()}</div>{/if}
              <div class="fl2-pp-strangers">
                <PeopleInfiniteScroll
                  people={strangers}
                  hasNextPage={page?.hasNextPage}
                  loadNextPage={() => page?.loadNextPage()}
                >
                  {#snippet children({ person: row })}{@render card(row, 'who')}{/snippet}
                </PeopleInfiniteScroll>
              </div>
            {:else}
              <div class="fl2-pp-row" class:has-question={questions > 0}>
                {@render question()}
                {#each shownStrangers as row (row.id)}{@render card(row, 'who')}{/each}
              </div>
            {/if}
          </section>
        {/if}
      {:else if shown.length > 0}
        <PeopleTable
          rows={shown}
          label={title}
          {sort}
          order={way}
          onSort={(id, next) => {
            list.sort = id;
            order = next;
          }}
          picked={(id) => checked.has(id)}
          onPick={pick}
          {allPicked}
          onPickAll={pickAll}
          pickAllDisabled={pickingAll}
          currentId={infoId}
          {editingId}
          {nameField}
          onPress={press}
          onMenu={openMenu}
          onShow={(row, visible) => void setShown([row], visible)}
          previousRoute={here}
          hasNextPage={page?.hasNextPage && show !== 'pets'}
          loadNextPage={() => page?.loadNextPage()}
        />
      {/if}

      {#if noPeople && !(everyday && apart && questions > 0)}
        <!-- Why nobody was found, also below a pet or two. -->
        {@render page?.empty()}
      {:else if onPage.length === 0 && (!page?.hasNextPage || show === 'pets') && !(everyday && apart && questions > 0)}
        {#if search.trim()}
          <EmptyState
            icon={mdiMagnify}
            message={$t(page ? 'frameleaf_people_no_match' : 'frameleaf_pets_no_matches')}
          />
        {:else if show === 'pets' && !pets.loaded}
          <ListSkeleton rows={3} />
        {:else if show === 'pets'}
          <EmptyState
            icon={mdiPawOutline}
            message={$t(pets.pets.length === 0 ? 'frameleaf_pets_empty' : 'frameleaf_pets_all_hidden')}
          />
        {:else if chosenCategories.length > 0}
          <EmptyState icon={mdiTagOutline} message={$t('frameleaf_person_categories_nobody')} />
        {:else if show === 'all'}
          <EmptyState icon={mdiEyeOffOutline} message={$t('frameleaf_people_everyone_hidden')} />
        {:else}
          <EmptyState icon={mdiCheck} message={$t('frameleaf_people_filter_empty')} />
        {/if}
      {/if}

      {#if show === 'pets' && !search.trim()}
        {#if !everyday}
          <div class="fl2-pp-new">
            <Button onclick={() => pets.ask({ type: 'create' })}>
              <Icon icon={mdiPlus} size="18" aria-hidden={true} />{$t('frameleaf_pets_create')}
            </Button>
          </div>
        {/if}
        <div class="fl2-pp-recognition">
          {#if pets.recognition}
            <PetRecognitionPanel
              recognition={pets.recognition}
              isAdmin={authManager.user.isAdmin}
              busy={pets.recognitionBusy}
              onStart={() => void pets.startRecognition()}
              onCancel={() => void pets.cancelRecognition()}
            />
          {/if}
          {#if pets.candidates.length === 0 && pets.recognitionAvailable}{@render review()}{/if}
        </div>
      {/if}
    </div>

    {#if list.selecting}
      <div class="fl2-pp-picked" role="toolbar" aria-label={$t('frameleaf_people_selection_label')}>
        <strong role="status">
          {chosen.length > 0
            ? $t('selected_count', { values: { count: chosen.length } })
            : $t('frameleaf_people_select_hint')}
        </strong>
        <button type="button" disabled={pickingAll} onclick={pickAll}>
          {$t(
            pickingAll
              ? 'frameleaf_people_loading_everyone'
              : allPicked
                ? 'frameleaf_albums_select_none'
                : 'select_all',
          )}
        </button>
        {#if page}
          <button
            type="button"
            disabled={!(onlyPeople && chosen.length > 1) && !petPair}
            onclick={() =>
              petPair
                ? pets.ask({ type: 'merge', pet: petPair[1], into: petPair[0] })
                : page.askAbout('merge', chosenPeople)}
          >
            <Icon icon={mdiCallMerge} size="18" aria-hidden={true} />{$t('frameleaf_people_merge_selected')}
          </button>
          <button type="button" disabled={!onlyPeople} onclick={() => ask('categories', chosenPeople)}>
            <Icon icon={mdiTagOutline} size="18" aria-hidden={true} />{$t('frameleaf_people_set_category')}
          </button>
        {/if}
        <button type="button" disabled={chosen.length === 0 || hiding} onclick={() => void hideChosen()}>
          <Icon icon={allHidden ? mdiEyeOutline : mdiEyeOffOutline} size="18" aria-hidden={true} />
          {allHidden
            ? $t('frameleaf_people_unhide')
            : $t('frameleaf_people_hide_selected', {
                values: { count: chosen.filter(({ isHidden }) => !isHidden).length },
              })}
        </button>
        {#if page}
          <button type="button" disabled={!onlyPeople} onclick={() => page.askAbout('reset', chosenPeople)}>
            <Icon icon={mdiRestore} size="18" aria-hidden={true} />{$t('frameleaf_people_reset')}
          </button>
        {/if}
        <button type="button" aria-label={$t('done')} title={$t('done')} onclick={clear}>
          <Icon icon={mdiClose} size="18" aria-hidden={true} />
        </button>
      </div>
    {/if}
  </section>

  {#if !everyday && infoId !== undefined}
    {@const row = byId.get(infoId)}
    <aside class="fl2-pp-info" aria-label={$t('info')}>
      <header>
        <h2>{$t('info')}</h2>
        {#if row}
          <Button onclick={() => open(row)}>
            <Icon icon={mdiImageMultipleOutline} size="18" aria-hidden={true} />{$t('open')}
          </Button>
        {/if}
        <button type="button" class="fl2-pp-more" aria-label={$t('close')} onclick={() => (infoId = undefined)}>
          <Icon icon={mdiClose} size="20" aria-hidden={true} />
        </button>
      </header>
      {#if row}
        {#await import('$lib/components/frameleaf/look2/PeopleInfo.svelte') then { default: PeopleInfo }}
          {#key row.id}
            <PeopleInfo
              {row}
              {pets}
              onPersonChange={(person) => page?.changed(person)}
              onMergedAway={(id) => {
                if (row.person) {
                  page?.mergedAway(row.id);
                }
                infoId = id;
              }}
            />
          {/key}
        {/await}
      {:else}
        <p>{$t('frameleaf_people_info_empty')}</p>
      {/if}
    </aside>
  {/if}
</div>

{#snippet review()}
  <PetReviewPanel
    candidates={pets.candidates}
    pets={pets.pets}
    recognitionAvailable={pets.recognitionAvailable}
    busyCandidateId={pets.busyCandidateId}
    showModel={authManager.user.isAdmin}
    onAccept={(candidate) => void pets.accept(candidate)}
    onReassign={(candidate, petId) => void pets.accept(candidate, petId)}
    onReject={(candidate) => void pets.reject(candidate)}
  />
{/snippet}

{#if target}
  {@const row = target}
  {@const { person, pet } = row}
  <Menu label={$t('frameleaf_people_more_actions_for', { values: { name: nameOf(row) } })} hideTrigger bind:at={menuAt}>
    <MenuItem onSelect={() => open(row)}>
      <Icon icon={mdiImageMultipleOutline} size="18" aria-hidden={true} />{$menuName('open')}
    </MenuItem>
    {#if !everyday}
      <MenuItem onSelect={() => (infoId = row.id)}>
        <Icon icon={mdiInformationOutline} size="18" aria-hidden={true} />{$menuName('info')}
      </MenuItem>
    {/if}
    <MenuItem onSelect={() => pick(row.id, false)}>
      <Icon icon={mdiCheckboxMultipleMarkedOutline} size="18" aria-hidden={true} />
      {$menuName(checked.has(row.id) ? 'frameleaf_selection_deselect' : 'select')}
    </MenuItem>
    <div class="fl2-menu-separator" role="separator"></div>
    <MenuItem onSelect={() => (editingId = row.id)}>
      <Icon icon={mdiPencilOutline} size="18" aria-hidden={true} />
      {$menuName(row.unnamed ? 'add_a_name' : 'frameleaf_people_rename')}
    </MenuItem>
    <MenuItem onSelect={() => favorite(row)}>
      <Icon icon={row.isFavorite ? mdiHeartOffOutline : mdiHeartOutline} size="18" aria-hidden={true} />
      {$menuName(row.isFavorite ? 'frameleaf_people_remove_favorite' : 'favorite')}
    </MenuItem>
    <MenuItem onSelect={() => void setShown([row], row.isHidden)}>
      <Icon icon={row.isHidden ? mdiEyeOutline : mdiEyeOffOutline} size="18" aria-hidden={true} />
      {$menuName(row.isHidden ? 'frameleaf_people_show_on_people' : 'frameleaf_people_hide')}
    </MenuItem>
    <div class="fl2-menu-separator" role="separator"></div>
    {#if person && page}
      {#if personCategories.loaded && person.categoryIds}
        <MenuItem onSelect={() => ask('categories', [person])}>
          <Icon icon={mdiTagOutline} size="18" aria-hidden={true} />{$menuName('frameleaf_people_set_category')}…
        </MenuItem>
      {/if}
      <MenuItem onSelect={() => page.dates(person)}>
        <Icon icon={mdiCakeVariantOutline} size="18" aria-hidden={true} />
        {$menuName(
          person.birthDate || person.deathDate ? 'frameleaf_people_dates_change' : 'frameleaf_people_dates_add',
        )}
      </MenuItem>
      <MenuItem disabled={row.items === 0} onSelect={() => ask('featured', [person])}>
        <Icon icon={mdiImageOutline} size="18" aria-hidden={true} />{$menuName('frameleaf_people_select_featured_for', {
          values: { name: nameOf(row) },
        })}
      </MenuItem>
      <div class="fl2-menu-separator" role="separator"></div>
      <MenuItem onSelect={() => page.mergeInto(person)}>
        <Icon icon={mdiCallMerge} size="18" aria-hidden={true} />{$menuName('frameleaf_people_merge_into')}
      </MenuItem>
      <MenuItem disabled={personResets.isActive(person.id)} onSelect={() => page.askAbout('reset', [person])}>
        <Icon icon={mdiRestore} size="18" aria-hidden={true} />{$menuName('frameleaf_people_reset')}
      </MenuItem>
    {:else if pet}
      <MenuItem onSelect={() => pets.ask({ type: 'details', pet })}>
        <Icon icon={mdiCakeVariantOutline} size="18" aria-hidden={true} />{$menuName('frameleaf_pets_edit_details')}
      </MenuItem>
      <MenuItem disabled={pets.pets.length < 2} onSelect={() => pets.ask({ type: 'merge', pet })}>
        <Icon icon={mdiCallMerge} size="18" aria-hidden={true} />{$menuName('frameleaf_pets_merge_into')}
      </MenuItem>
      <MenuItem onSelect={() => void pets.remove(pet)}>
        <Icon icon={mdiTrashCanOutline} size="18" aria-hidden={true} />{$menuName('frameleaf_pets_delete')}
      </MenuItem>
    {/if}
  </Menu>
{/if}

<PetDialogs
  page={pets}
  onMerged={(id) => {
    // Info was about the pet that went away: it follows it into the other one.
    if (infoId && !byId.has(infoId)) {
      infoId = `pet:${id}`;
    }
  }}
/>

{#if dialog && page}
  {#key dialog}
    {#if dialog.type === 'categories'}
      {@const { people } = dialog}
      <PersonCategoriesDialog
        {people}
        bind:open={dialogOpen}
        onEdit={page.editCategories}
        onSave={(categoriesOf) => saveCategories(people, categoriesOf)}
      />
    {:else}
      {@const person = dialog.people[0]}
      <FeaturedPhotoDialog
        {person}
        bind:open={dialogOpen}
        onSelected={(updated) => {
          page.changed({ ...person, ...updated });
          eventManager.emit('PersonUpdate', updated);
          toastManager.primary($t('frameleaf_people_featured_updated'));
        }}
      />
    {/if}
  {/key}
{/if}

{#if page && questions > 0}
  {@const merge = merges[0]}
  {@const split = merge ? undefined : splits[0]}
  <Dialog title={$t('frameleaf_people_compare_photos')} closeLabel={$t('close')} size="medium" bind:open={comparing}>
    {#if merge}
      <MergeSuggestionBanner
        suggestion={merge}
        remaining={questions - 1}
        busy={page.answering}
        onAccept={() => void page.acceptMerge(merge)}
        onReject={() => void page.answerMerge(merge, Merge.Different)}
        onSkip={() => void page.answerMerge(merge, Merge.Later)}
        onIgnore={() => void page.answerMerge(merge, Merge.Ignore)}
      />
    {:else if split}
      <MixedPersonBanner
        suggestion={split}
        remaining={questions - 1}
        busy={page.answering}
        onSplit={() => void page.answerSplit(split, Split.Split)}
        onSame={() => void page.answerSplit(split, Split.Same)}
        onSkip={() => void page.answerSplit(split, Split.Later)}
      />
    {/if}
  </Dialog>
{/if}
