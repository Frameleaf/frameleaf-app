<script lang="ts" module>
  import type { PeopleGridSort } from '$lib/frameleaf/people';
  import type { PeopleListItemDto } from '@frameleaf/sdk';
  import type { Snippet } from 'svelte';

  /** What Manage People lends its 2.0 layout (FL-2486): the same list, choices and commands as the classic page. */
  export interface ManagePeopleTools<Filter extends string = string> {
    rows: PeopleListItemDto[];
    total: number;
    filters: { id: Filter; label: string; count: number }[];
    filter: Filter;
    search: string;
    sort: PeopleGridSort;
    loading: boolean;
    busy: boolean;
    chosen: PeopleListItemDto[];
    allPicked: boolean;
    chosenHidden: boolean;
    last?: { message: string; undo?: unknown };
    isPicked: (id: string) => boolean;
    pick: (id: string, range: boolean, rows: { id: string }[]) => void;
    pickAll: () => void;
    clear: () => void;
    setHidden: (people: PeopleListItemDto[], isHidden: boolean) => void;
    openDialog: (type: 'reset' | 'merge', people: PeopleListItemDto[]) => void;
    undoLast: () => void;
    dismissLast: () => void;
    /** What goes wrong and what is under way, above the list. */
    notices: Snippet;
    empty: Snippet;
  }
</script>

<script lang="ts">
  import { goto } from '$app/navigation';
  import PageFilter from '$lib/components/frameleaf/look2/PageFilter.svelte';
  import { pageFinder } from '$lib/frameleaf/page-finder.svelte';
  import PeopleTable from '$lib/components/frameleaf/look2/PeopleTable.svelte';
  import PeopleSortMenu from '$lib/components/frameleaf/look2/PeopleSortMenu.svelte';
  import PersonTabs, { PANEL, tabId } from '$lib/components/frameleaf/look2/PersonTabs.svelte';
  import Menu from '$lib/components/frameleaf/Menu.svelte';
  import MenuItem from '$lib/components/frameleaf/MenuItem.svelte';
  import { menuName } from '$lib/frameleaf/menu-name';
  import { naturalOrder, personRow, sortRows, type PeopleRow } from '$lib/frameleaf/people-rows';
  import { personResets } from '$lib/frameleaf/person-resets.svelte';
  import { Route } from '$lib/route';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiAccountOutline,
    mdiArrowLeft,
    mdiCallMerge,
    mdiClose,
    mdiEyeOffOutline,
    mdiEyeOutline,
    mdiRestore,
    mdiUndo,
  } from '@mdi/js';
  import { locale, t } from 'svelte-i18n';

  let { page }: { page: ManagePeopleTools } = $props();

  const HERE = '/people/manage';
  let order = $state<'asc' | 'desc'>();
  const way = $derived(order ?? naturalOrder(page.sort));
  const rows = $derived(
    sortRows(
      page.rows.map((person) => personRow(person)),
      page.sort,
      way,
    ),
  );
  // The top bar's search box finds people while this page is open.
  $effect(() =>
    pageFinder.offer({
      kind: 'people',
      narrows: true,
      get text() {
        return page.search;
      },
      set text(value) {
        page.search = value;
      },
      get found() {
        return rows.map((row) => ({
          id: row.id,
          label: row.unnamed ? $t('unnamed_person') : row.name,
          note: $t('frameleaf_people_items_count', { values: { count: row.items } }),
          person: row.person,
          run: () => void goto(Route.viewPerson({ id: row.id }, { previousRoute: HERE })),
        }));
      },
    }),
  );

  let menuId = $state<string>();
  let menuAt = $state<{ x: number; y: number } | null>(null);
  const target = $derived(page.rows.find(({ id }) => id === menuId));
  const openMenu = (event: MouseEvent | KeyboardEvent, row: PeopleRow) => {
    if (event instanceof KeyboardEvent && !(event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))) {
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
</script>

<section
  class="fl2-people is-advanced"
  class:is-selecting={page.chosen.length > 0}
  aria-label={$t('frameleaf_look_name_manage_people')}
>
  <a class="fl2-pp-back" href={Route.people()}>
    <Icon icon={mdiArrowLeft} size="18" aria-hidden={true} />{$t('frameleaf_look_name_people_pets')}
  </a>
  <header class="fl2-pp-head">
    <div>
      <h1>{$t('frameleaf_look_name_manage_people')}</h1>
      <p>{$t('frameleaf_people_manage_intro', { values: { count: page.total } })}</p>
    </div>
  </header>

  {@render page.notices()}

  <div class="fl2-pp-bar">
    <PersonTabs
      tabs={page.filters.map((filter) => ({ ...filter, count: filter.count.toLocaleString($locale ?? undefined) }))}
      bind:tab={page.filter}
      panel={PANEL}
    />
    {#if page.loading}<span role="status">{$t('frameleaf_people_loading_everyone')}</span>{/if}
    <div class="fl2-pp-tools">
      <PageFilter bind:text={page.search} />
      <PeopleSortMenu
        sort={page.sort}
        onSort={(sort) => {
          page.sort = sort;
          order = undefined;
        }}
      />
    </div>
  </div>

  <div id={PANEL} role="tabpanel" aria-labelledby={tabId(page.filter)}>
    {#if rows.length > 0}
      <PeopleTable
        {rows}
        managing
        label={$t('people')}
        sort={page.sort}
        order={way}
        onSort={(sort, next) => {
          page.sort = sort;
          order = next;
        }}
        picked={page.isPicked}
        onPick={(id, range) => page.pick(id, range, rows)}
        allPicked={page.allPicked}
        onPickAll={page.pickAll}
        pickAllDisabled={page.loading}
        onPress={(event, row) => {
          if (page.chosen.length > 0 || event.metaKey || event.ctrlKey || event.shiftKey) {
            event.preventDefault();
            page.pick(row.id, event.shiftKey, rows);
          }
        }}
        onMenu={openMenu}
        onShow={(row, shown) => page.setHidden([row.person!], !shown)}
        onUndoMerges={(row) => page.openDialog('reset', [row.person!])}
        previousRoute={HERE}
        busy={page.busy}
      />
    {:else if !page.loading}
      {@render page.empty()}
    {/if}
  </div>

  {#if page.chosen.length > 0 || page.last}
    <div class="fl2-pp-picked" role="toolbar" aria-label={$t('frameleaf_people_selection_label')}>
      <strong role="status">
        {page.chosen.length > 0 ? $t('selected_count', { values: { count: page.chosen.length } }) : page.last?.message}
      </strong>
      {#if page.chosen.length > 0}
        <button type="button" disabled={page.loading} onclick={page.pickAll}>
          {$t(page.allPicked ? 'frameleaf_albums_select_none' : 'select_all')}
        </button>
        <button type="button" disabled={page.chosen.length < 2} onclick={() => page.openDialog('merge', page.chosen)}>
          <Icon icon={mdiCallMerge} size="18" aria-hidden={true} />{$t('frameleaf_people_merge_selected')}
        </button>
        <button type="button" disabled={page.busy} onclick={() => page.setHidden(page.chosen, !page.chosenHidden)}>
          <Icon icon={page.chosenHidden ? mdiEyeOutline : mdiEyeOffOutline} size="18" aria-hidden={true} />
          {$t(page.chosenHidden ? 'frameleaf_people_unhide' : 'frameleaf_people_hide')}
        </button>
        <button type="button" onclick={() => page.openDialog('reset', page.chosen)}>
          <Icon icon={mdiRestore} size="18" aria-hidden={true} />{$t('frameleaf_people_reset')}
        </button>
        <button type="button" aria-label={$t('clear')} title={$t('clear')} onclick={page.clear}>
          <Icon icon={mdiClose} size="18" aria-hidden={true} />
        </button>
      {:else}
        {#if page.last?.undo}
          <button type="button" disabled={page.busy} onclick={page.undoLast}>
            <Icon icon={mdiUndo} size="18" aria-hidden={true} />{$t('undo')}
          </button>
        {/if}
        <button type="button" onclick={page.dismissLast}>{$t('done')}</button>
      {/if}
    </div>
  {/if}
</section>

{#if target}
  {@const person = target}
  <Menu
    label={$t('frameleaf_people_more_actions_for', { values: { name: person.name || $t('unnamed_person') } })}
    hideTrigger
    bind:at={menuAt}
  >
    <MenuItem onSelect={() => void goto(Route.viewPerson(person, { previousRoute: HERE }))}>
      <Icon icon={mdiAccountOutline} size="18" aria-hidden={true} />{$menuName('open')}
    </MenuItem>
    <MenuItem onSelect={() => page.setHidden([person], !person.isHidden)}>
      <Icon icon={person.isHidden ? mdiEyeOutline : mdiEyeOffOutline} size="18" aria-hidden={true} />
      {$menuName(person.isHidden ? 'frameleaf_people_show_on_people' : 'frameleaf_people_hide')}
    </MenuItem>
    <MenuItem disabled={personResets.isActive(person.id)} onSelect={() => page.openDialog('reset', [person])}>
      <Icon icon={mdiRestore} size="18" aria-hidden={true} />{$menuName('frameleaf_people_reset')}
    </MenuItem>
  </Menu>
{/if}
