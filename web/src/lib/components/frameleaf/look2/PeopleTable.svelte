<script lang="ts">
  import PeopleFace from '$lib/components/frameleaf/look2/PeopleFace.svelte';
  import { formatDate } from '$lib/frameleaf/date-format';
  import type { PeopleGridSort } from '$lib/frameleaf/people';
  import { naturalOrder, type PeopleRow } from '$lib/frameleaf/people-rows';
  import { categoryColour, personCategories } from '$lib/frameleaf/person-categories.svelte';
  import { personResets } from '$lib/frameleaf/person-resets.svelte';
  import { Route } from '$lib/route';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiAlertOutline,
    mdiArrowDown,
    mdiArrowUp,
    mdiCheck,
    mdiDotsHorizontal,
    mdiHeart,
    mdiPawOutline,
  } from '@mdi/js';
  import type { Snippet } from 'svelte';
  import { locale, t } from 'svelte-i18n';
  import PeopleInfiniteScroll from '$lib/components/frameleaf/people/PeopleInfiniteScroll.svelte';

  /**
   * People and pets as rows (FL-2486): the Advanced view of People and Pets, and Manage People in both views. Only the
   * rows near the window are drawn, so thousands of people scroll like a few. The page owns every choice and change.
   */
  interface Props {
    rows: PeopleRow[];
    label: string;
    /** Manage People: who was merged in, with the way back, in place of the category. */
    managing?: boolean;
    sort: PeopleGridSort;
    order: 'asc' | 'desc';
    onSort: (sort: PeopleGridSort, order: 'asc' | 'desc') => void;
    picked: (id: string) => boolean;
    onPick: (id: string, range: boolean) => void;
    allPicked: boolean;
    onPickAll: () => void;
    /** Not everybody is loaded yet, so nobody can be chosen at once. */
    pickAllDisabled?: boolean;
    /** The row a page's Info is about. */
    currentId?: string;
    editingId?: string;
    nameField?: Snippet<[PeopleRow]>;
    onPress?: (event: MouseEvent, row: PeopleRow) => void;
    onOpen?: (row: PeopleRow) => void;
    onMenu: (event: MouseEvent | KeyboardEvent, row: PeopleRow) => void;
    onShow: (row: PeopleRow, shown: boolean) => void;
    onUndoMerges?: (row: PeopleRow) => void;
    /** Links lead back here. */
    previousRoute: string;
    busy?: boolean;
    hasNextPage?: boolean;
    loadNextPage?: () => void;
  }

  let {
    rows,
    label,
    managing = false,
    sort,
    order,
    onSort,
    picked,
    onPick,
    allPicked,
    onPickAll,
    pickAllDisabled = false,
    currentId,
    editingId,
    nameField,
    onPress,
    onOpen,
    onMenu,
    onShow,
    onUndoMerges,
    previousRoute,
    busy = false,
    hasNextPage = false,
    loadNextPage = () => {},
  }: Props = $props();

  const nameOf = (row: PeopleRow) =>
    row.unnamed ? $t(row.pet ? 'frameleaf_pets_unnamed' : 'unnamed_person') : row.name;
  const hrefOf = (row: PeopleRow) =>
    row.pet ? Route.viewPet({ id: row.pet.id }) : Route.viewPerson({ id: row.id }, { previousRoute });
  const categoriesOf = (row: PeopleRow) =>
    personCategories.list
      .map((category, index) => ({ ...category, colour: categoryColour(category, index) }))
      .filter(({ id }) => row.categoryIds.includes(id));
</script>

{#snippet column(id: PeopleGridSort, text: string, className: string)}
  <span
    role="columnheader"
    class={className}
    aria-sort={sort === id ? (order === 'asc' ? 'ascending' : 'descending') : undefined}
  >
    <button
      type="button"
      onclick={() => onSort(id, sort === id ? (order === 'asc' ? 'desc' : 'asc') : naturalOrder(id))}
    >
      {text}
      {#if sort === id}<Icon icon={order === 'asc' ? mdiArrowUp : mdiArrowDown} size="14" aria-hidden={true} />{/if}
    </button>
  </span>
{/snippet}

<div class="fl2-pp-table" class:is-managing={managing} role="table" aria-label={label} aria-rowcount={rows.length + 1}>
  <div class="fl2-pp-tr fl2-pp-thead" role="row" aria-rowindex={1}>
    <span role="columnheader">
      <label class="fl2-pp-check">
        <input
          type="checkbox"
          checked={allPicked}
          disabled={pickAllDisabled}
          aria-label={$t('select_all')}
          onclick={onPickAll}
        />
        <Icon icon={mdiCheck} size="14" aria-hidden={true} />
      </label>
    </span>
    {@render column('name', $t('name'), 'fl2-pp-td-name')}
    {@render column('count', $t('frameleaf_libraries_column_items'), 'fl2-pp-td-items')}
    {@render column('recent', $t('frameleaf_people_column_last_seen'), 'fl2-pp-td-seen')}
    <span role="columnheader" class="fl2-pp-td-more">
      {$t(managing ? 'frameleaf_people_column_merged' : 'frameleaf_analytics_col_category')}
    </span>
    <span role="columnheader" class="fl2-pp-td-shown"><span>{$t('frameleaf_people_column_shown')}</span></span>
    <span role="columnheader" class="sr-only">{$t('actions')}</span>
  </div>
  <PeopleInfiniteScroll people={rows} rows {hasNextPage} {loadNextPage}>
    {#snippet children({ person: row, index })}
      {@const name = nameOf(row)}
      {@const merged = row.person ? personResets.merged(row.id) : 0}
      {@const mine = categoriesOf(row)}
      <div
        class="fl2-pp-tr"
        role="row"
        tabindex="-1"
        aria-rowindex={index + 2}
        data-people-id={row.id}
        data-picked={picked(row.id) ? '' : undefined}
        data-current={currentId === row.id ? '' : undefined}
        data-hidden={row.isHidden ? '' : undefined}
        oncontextmenu={(event) => onMenu(event, row)}
        onkeydown={(event) => onMenu(event, row)}
      >
        <span role="cell">
          <label class="fl2-pp-check">
            <input
              type="checkbox"
              checked={picked(row.id)}
              aria-label={$t('frameleaf_people_select_person', { values: { name } })}
              onclick={(event) => onPick(row.id, event.shiftKey)}
            />
            <Icon icon={mdiCheck} size="14" aria-hidden={true} />
          </label>
        </span>
        <span role="cell" class="fl2-pp-td-name">
          {#if editingId === row.id && nameField}
            <span class="fl2-pp-thumb"><PeopleFace {row} /></span>
            {@render nameField(row)}
          {:else}
            <a
              href={hrefOf(row)}
              draggable="false"
              aria-label={$t('frameleaf_people_open_person', { values: { name } })}
              onclick={(event) => onPress?.(event, row)}
              ondblclick={() => onOpen?.(row)}
            >
              <span class="fl2-pp-thumb"><PeopleFace {row} /></span>
              <span class="fl2-pp-who-is">
                <strong class:is-unnamed={row.unnamed}>
                  <span>{name}</span>
                  {#if row.isFavorite}<Icon icon={mdiHeart} size="15" title={$t('favorite')} />{/if}
                </strong>
                {#if merged > 0}
                  <small class:is-narrow={managing} class:is-warning={personResets.needsCheck(row.id)}>
                    {$t('frameleaf_people_merged_in', { values: { count: merged } })}
                  </small>
                {/if}
                <small class="is-phone">{$t('frameleaf_people_items_count', { values: { count: row.items } })}</small>
              </span>
            </a>
          {/if}
        </span>
        <span role="cell" class="fl2-pp-td-items">{row.items.toLocaleString($locale ?? undefined)}</span>
        <span role="cell" class="fl2-pp-td-seen">{row.seen ? formatDate(row.seen) : ''}</span>
        <span role="cell" class="fl2-pp-td-more">
          {#if managing}
            {#if merged > 0}
              <span class:is-warning={personResets.needsCheck(row.id)}>
                {#if personResets.needsCheck(row.id)}<Icon icon={mdiAlertOutline} size="16" aria-hidden={true} />{/if}
                {$t('frameleaf_people_count', { values: { count: merged } })}
              </span>
              <button
                type="button"
                disabled={personResets.isActive(row.id)}
                aria-label="{$t('frameleaf_people_reset_merges')}: {name}"
                onclick={() => onUndoMerges?.(row)}>{$t('undo')}…</button
              >
            {/if}
          {:else if row.pet}
            <Icon icon={mdiPawOutline} size="14" aria-hidden={true} />{$t('frameleaf_pet_tagger_pet')}
          {:else if mine.length > 0}
            <!-- The first one, and how many more there are: the cell stays one line. -->
            <span title={mine.map(({ name }) => name).join(', ')}>
              <i class="fl2-pp-dot" style:background={mine[0].colour}></i>{mine[0].name}{mine.length > 1
                ? ` +${mine.length - 1}`
                : ''}
            </span>
          {/if}
        </span>
        <span role="cell" class="fl2-pp-td-shown">
          <input
            type="checkbox"
            role="switch"
            class="fl2-pp-switch"
            checked={!row.isHidden}
            disabled={busy}
            aria-label={$t('frameleaf_people_show_person', { values: { name } })}
            onclick={(event) => {
              // The page draws it changed once it is saved.
              event.preventDefault();
              onShow(row, row.isHidden);
            }}
          />
        </span>
        <span role="cell">
          <button
            type="button"
            class="fl2-pp-more"
            aria-haspopup="menu"
            aria-label={$t('frameleaf_people_more_actions_for', { values: { name } })}
            onclick={(event) => onMenu(event, row)}
          >
            <Icon icon={mdiDotsHorizontal} size="20" aria-hidden={true} />
          </button>
        </span>
      </div>
    {/snippet}
  </PeopleInfiniteScroll>
</div>
