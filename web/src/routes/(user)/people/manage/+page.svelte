<script lang="ts">
  import { getAllPeople, updatePeople, type PeopleListItemDto } from '@frameleaf/sdk';
  import { Icon, Theme as UiTheme, themeManager, toastManager } from '@frameleaf/ui';
  import {
    mdiAccountOutline,
    mdiAccountSearchOutline,
    mdiAlertOutline,
    mdiArrowLeft,
    mdiCallMerge,
    mdiDotsVertical,
    mdiEyeOffOutline,
    mdiEyeOutline,
    mdiRestore,
    mdiUndo,
  } from '@mdi/js';
  import { onDestroy, onMount, untrack } from 'svelte';
  import { t } from 'svelte-i18n';
  import { SvelteSet } from 'svelte/reactivity';
  import { goto } from '$app/navigation';
  import OnEvents from '$lib/components/OnEvents.svelte';
  import FrameleafButton from '$lib/components/frameleaf/Button.svelte';
  import EmptyState from '$lib/components/frameleaf/EmptyState.svelte';
  import type { ManagePeopleTools } from '$lib/components/frameleaf/look2/ManagePeople.svelte';
  import Menu from '$lib/components/frameleaf/Menu.svelte';
  import MenuItem from '$lib/components/frameleaf/MenuItem.svelte';
  import PersonAvatar from '$lib/components/frameleaf/PersonAvatar.svelte';
  import Theme from '$lib/components/frameleaf/Theme.svelte';
  import MergeSelectedDialog from '$lib/components/frameleaf/people/MergeSelectedDialog.svelte';
  import ResetNotice from '$lib/components/frameleaf/people/ResetNotice.svelte';
  import ResetPeopleDialog from '$lib/components/frameleaf/people/ResetPeopleDialog.svelte';
  import UserPageLayout from '$lib/components/layouts/UserPageLayout.svelte';
  import { formatDate } from '$lib/frameleaf/date-format';
  import { look } from '$lib/frameleaf/look.svelte';
  import { filterPeopleByName, isUnnamedPerson, sortPeopleForGrid, type PeopleGridSort } from '$lib/frameleaf/people';
  import { personResets } from '$lib/frameleaf/person-resets.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { eventManager } from '$lib/managers/event-manager.svelte';
  import { Route } from '$lib/route';
  import { locale } from '$lib/stores/preferences.store';
  import { handleError } from '$lib/utils/handle-error';
  import PeopleInfiniteScroll from '$lib/components/frameleaf/people/PeopleInfiniteScroll.svelte';
  import type { PageData } from './$types';

  /**
   * Manage people (FL-2385), one list for bulk work: hide, show, merge and reset, each at once and with Undo in the
   * bar. It loads everyone, a page at a time, because its counts, filters and "select everyone" have to cover them all.
   */
  interface Props {
    data: PageData;
  }

  const { data }: Props = $props();

  type Filter = 'all' | 'named' | 'unnamed' | 'hidden' | 'check';

  const theme = $derived(themeManager.value === UiTheme.Dark ? 'dark' : 'light');
  const initialUserId = untrack(() => (authManager.authenticated ? authManager.user.id : undefined));

  let people = $state.raw<PeopleListItemDto[]>(untrack(() => data.people.people));
  let accessRevoked = $state(false);
  let loading = $state(false);
  let loadFailed = $state(false);
  let search = $state('');
  let sort = $state<PeopleGridSort>('count');
  let filter = $state<Filter>('all');
  const picked = new SvelteSet<string>();
  let anchor: string | undefined;
  let busy = $state(false);
  /** What the last action did, with how to put it back: true once everything is. */
  let last = $state.raw<{ message: string; undo?: () => Promise<boolean> }>();
  /** A new object each time, so its dialog starts afresh. */
  let dialog = $state.raw<{ type: 'reset' | 'merge'; people: PeopleListItemDto[] }>();
  let dialogOpen = $state(false);
  let loads: AbortController | undefined;
  /** Hidden or shown while a load runs, whose pages may be older. */
  let hiddenSince: Record<string, boolean | undefined> = {};

  /** Reads everyone and then shows them, so rows do not vanish and come back while a reload runs. */
  const load = async (known: PeopleListItemDto[], firstPage: number) => {
    loads?.abort();
    const controller = new AbortController();
    loads = controller;
    loading = true;
    loadFailed = false;
    hiddenSince = {};
    const everyone = new Map(known.map((person) => [person.id, person]));
    try {
      for (let page = firstPage, more = true; more; page++) {
        const result = await getAllPeople({ withHidden: true, page }, { signal: controller.signal });
        if (controller.signal.aborted) {
          return;
        }
        for (const person of result.people) {
          everyone.set(person.id, person);
        }
        more = result.hasNextPage ?? false;
      }
      people = [...everyone.values()].map((person) => ({
        ...person,
        isHidden: hiddenSince[person.id] ?? person.isHidden,
      }));
    } catch (error) {
      if (!controller.signal.aborted) {
        loadFailed = true;
        handleError(error, $t('errors.failed_to_load_people'));
      }
    } finally {
      if (loads === controller) {
        loading = false;
      }
    }
  };
  const reload = () => load([], 1);

  const lockDown = () => {
    accessRevoked = true;
    loads?.abort();
    people = [];
    picked.clear();
    last = undefined;
    dialog = undefined;
    dialogOpen = false;
  };

  const stopListening = eventManager.on({
    SessionLocked: lockDown,
    SessionAccessChanged: ({ isElevated }) => {
      if (!isElevated) {
        lockDown();
      }
    },
    UserPinCodeReset: lockDown,
    AuthLogout: lockDown,
    SessionDelete: lockDown,
    AuthUserLoaded: ({ id }) => {
      if (id !== initialUserId) {
        lockDown();
      }
    },
  });

  $effect(() => {
    const userId = authManager.authenticated ? authManager.user.id : undefined;
    if (initialUserId && userId !== initialUserId) {
      untrack(lockDown);
    }
  });

  onMount(() => {
    if (data.people.hasNextPage) {
      void load(people, 2);
    }
  });

  onDestroy(() => {
    lockDown();
    stopListening();
  });

  const nameOf = (person: { name: string }) => (isUnnamedPerson(person) ? $t('unnamed_person') : person.name);
  const FILTERS: Record<Filter, (person: PeopleListItemDto) => boolean> = {
    all: () => true,
    named: (person) => !isUnnamedPerson(person),
    unnamed: (person) => isUnnamedPerson(person),
    hidden: (person) => person.isHidden,
    check: (person) => personResets.needsCheck(person.id),
  };
  const filters = $derived(
    (
      [
        ['all', $t('all')],
        ['named', $t('frameleaf_people_filter_named')],
        ['unnamed', $t('frameleaf_people_filter_unnamed')],
        ['hidden', $t('frameleaf_people_hidden_badge')],
        ['check', $t(look.isV2 ? 'frameleaf_people_needs_look' : 'frameleaf_people_filter_check')],
      ] as const
    )
      .map(([id, label]) => ({ id, label, count: people.filter((person) => FILTERS[id](person)).length }))
      .filter(({ id, count }) => id !== 'check' || count > 0 || filter === 'check'),
  );
  const rows = $derived(
    sortPeopleForGrid(
      filterPeopleByName(
        people.filter((person) => FILTERS[filter](person)),
        search,
      ),
      sort,
    ),
  );
  // Only people in the list are acted on, so a filter never hides who a button will change.
  const chosen = $derived(rows.filter(({ id }) => picked.has(id)));
  const allPicked = $derived(rows.length > 0 && chosen.length === rows.length);
  const chosenHidden = $derived(chosen.length > 0 && chosen.every(({ isHidden }) => isHidden));

  /** `listed` is the order the rows are drawn in, which a range follows. */
  const pick = (id: string, range: boolean, listed: { id: string }[] = rows) => {
    const from = listed.findIndex((row) => row.id === anchor);
    const to = listed.findIndex((row) => row.id === id);
    if (range && from !== -1) {
      for (const row of listed.slice(Math.min(from, to), Math.max(from, to) + 1)) {
        picked.add(row.id);
      }
    } else if (!picked.delete(id)) {
      picked.add(id);
    }
    anchor = id;
  };

  const togglePickAll = () => {
    const all = allPicked;
    picked.clear();
    if (!all) {
      for (const { id } of rows) {
        picked.add(id);
      }
    }
  };

  /** Only those an action was about: more may have been ticked while it ran. */
  const unpick = (ids: string[]) => {
    for (const id of ids) {
      picked.delete(id);
    }
  };

  const openDialog = (type: 'reset' | 'merge', selection: PeopleListItemDto[]) => {
    dialog = { type, people: selection };
    dialogOpen = true;
  };

  const act = async (action: () => Promise<unknown>, message: string) => {
    if (busy) {
      return;
    }
    busy = true;
    try {
      await action();
    } catch (error) {
      if (!accessRevoked) {
        handleError(error, message);
      }
    } finally {
      busy = false;
    }
  };

  const saveHidden = async (ids: string[], isHidden: boolean) => {
    const results = await updatePeople({ peopleUpdateDto: { people: ids.map((id) => ({ id, isHidden })) } });
    const saved = new Set(results.filter(({ success }) => success).map(({ id }) => id));
    if (accessRevoked) {
      return [];
    }
    for (const id of saved) {
      hiddenSince[id] = isHidden;
    }
    people = people.map((person) => (saved.has(person.id) ? { ...person, isHidden } : person));
    const failed = ids.length - saved.size;
    if (failed > 0) {
      toastManager.warning(
        $t(isHidden ? 'frameleaf_people_bulk_hide_failed' : 'frameleaf_people_bulk_show_failed', {
          values: { count: failed },
        }),
      );
    }
    return [...saved];
  };

  const setHidden = (selection: PeopleListItemDto[], isHidden: boolean) => {
    const changing = selection.filter((person) => person.isHidden !== isHidden);
    return act(
      async () => {
        const saved = await saveHidden(
          changing.map(({ id }) => id),
          isHidden,
        );
        if (saved.length === 0) {
          return;
        }
        unpick(selection.map(({ id }) => id));
        let left = saved;
        const values = { name: nameOf(changing[0]), count: saved.length };
        const single = changing.length === 1;
        last = {
          message: isHidden
            ? $t(single ? 'frameleaf_people_hidden_status' : 'frameleaf_people_bulk_hidden_status', { values })
            : $t(single ? 'frameleaf_people_shown_status' : 'frameleaf_people_bulk_shown_status', { values }),
          undo: async () => {
            const back = await saveHidden(left, !isHidden);
            left = left.filter((id) => !back.includes(id));
            return left.length === 0;
          },
        };
      },
      $t('errors.unable_to_change_visibility', { values: { count: changing.length } }),
    );
  };

  const merged = (target: PeopleListItemDto, ids: string[], asked: PeopleListItemDto[]) => {
    people = people.filter(({ id }) => !ids.includes(id));
    unpick(asked.map(({ id }) => id));
    last = {
      message: $t('frameleaf_people_merged_count_status', { values: { count: ids.length, name: nameOf(target) } }),
      undo: async () => {
        await personResets.undoMerge(target.id, ids);
        return true;
      },
    };
    void reload();
  };

  const undoLast = () =>
    act(async () => {
      if (await last?.undo?.()) {
        last = undefined;
      }
    }, $t('errors.something_went_wrong'));

  const total = $derived(loading ? Math.max(data.people.total, people.length) : people.length);

  /** What the 2.0 page draws and does; the classic markup below reads the same state. */
  const tools: ManagePeopleTools<Filter> = {
    get rows() {
      return rows;
    },
    get total() {
      return total;
    },
    get filters() {
      return filters;
    },
    get filter() {
      return filter;
    },
    set filter(value) {
      filter = value;
    },
    get search() {
      return search;
    },
    set search(value) {
      search = value;
    },
    get sort() {
      return sort;
    },
    set sort(value) {
      sort = value;
    },
    get loading() {
      return loading;
    },
    get busy() {
      return busy;
    },
    get chosen() {
      return chosen;
    },
    get allPicked() {
      return allPicked;
    },
    get chosenHidden() {
      return chosenHidden;
    },
    get last() {
      return last;
    },
    isPicked: (id) => picked.has(id),
    pick,
    pickAll: togglePickAll,
    clear: () => picked.clear(),
    setHidden: (selection, isHidden) => void setHidden(selection, isHidden),
    openDialog,
    undoLast: () => void undoLast(),
    dismissLast: () => (last = undefined),
    notices,
    empty,
  };
</script>

<OnEvents
  onPersonResetFinish={() => {
    if (!accessRevoked) {
      void reload();
    }
  }}
/>

{#snippet loadError()}
  {#if loadFailed}
    <div class="pm-error" role="alert">
      <p>{$t('errors.failed_to_load_people')}</p>
      <FrameleafButton onclick={() => void reload()}>{$t('retry')}</FrameleafButton>
    </div>
  {/if}
{/snippet}

{#snippet notices()}
  <ResetNotice />
  {@render loadError()}
{/snippet}

{#snippet empty()}
  <EmptyState
    icon={people.length === 0 ? mdiAccountOutline : mdiAccountSearchOutline}
    message={$t(
      people.length === 0
        ? 'frameleaf_people_none_to_manage'
        : search.trim()
          ? 'frameleaf_people_no_match'
          : 'frameleaf_people_filter_empty',
    )}
  />
{/snippet}

<UserPageLayout>
  <Theme {theme}>
    {#if look.isV2 && !accessRevoked}
      {#await import('$lib/components/frameleaf/look2/ManagePeople.svelte') then { default: ManagePeople }}
        <ManagePeople page={tools as unknown as ManagePeopleTools} />
      {/await}
    {:else}
      {@render classic()}
    {/if}

    {#if dialog}
      {#key dialog}
        {#if dialog.type === 'reset'}
          <ResetPeopleDialog
            people={dialog.people}
            bind:open={dialogOpen}
            onStarted={(asked) => {
              unpick(asked.map(({ id }) => id));
              last = undefined;
            }}
          />
        {:else}
          <MergeSelectedDialog
            people={dialog.people}
            bind:open={dialogOpen}
            onMerged={merged}
            onHide={() => void setHidden(dialog?.people ?? [], true)}
          />
        {/if}
      {/key}
    {/if}
  </Theme>
</UserPageLayout>

{#snippet classic()}
  <section class="pm-page" class:has-bar={chosen.length > 0 || last} aria-label={$t('frameleaf_people_manage')}>
    <header class="pm-header">
      <div class="pm-title">
        <FrameleafButton label={$t('frameleaf_people_back')} onclick={() => void goto(Route.people())}>
          <Icon icon={mdiArrowLeft} size="18" />
        </FrameleafButton>
        <div>
          <h1>{$t('frameleaf_people_manage')}</h1>
          {#if !accessRevoked}
            <p>
              {$t('frameleaf_people_manage_intro', { values: { count: total } })}
            </p>
          {/if}
        </div>
      </div>
      {#if !accessRevoked}
        <div class="pm-toolbar">
          <input
            type="search"
            aria-label={$t('frameleaf_people_find_a_person')}
            placeholder={$t('frameleaf_people_find_a_person')}
            bind:value={search}
          />
          <select aria-label={$t('frameleaf_people_sort')} bind:value={sort}>
            <option value="count">{$t('frameleaf_people_sort_count')}</option>
            <option value="name">{$t('name')}</option>
            <option value="recent">{$t('frameleaf_people_sort_recent')}</option>
          </select>
        </div>
      {/if}
    </header>

    {#if accessRevoked}
      <p role="status">{$t('frameleaf_people_access_changed')}</p>
      <FrameleafButton onclick={() => location.reload()}>{$t('reload')}</FrameleafButton>
    {:else}
      <ResetNotice />

      <div class="pm-filters" role="group" aria-label={$t('frameleaf_photography_show')}>
        {#each filters as { id, label, count } (id)}
          <button type="button" aria-pressed={filter === id} onclick={() => (filter = id)}>
            {label} <span>{count.toLocaleString($locale)}</span>
          </button>
        {/each}
        {#if loading}<span class="pm-loading" role="status">{$t('frameleaf_people_loading_everyone')}</span>{/if}
      </div>

      {@render loadError()}

      {#if rows.length > 0}
        <div class="pm-table" role="table" aria-label={$t('people')} aria-rowcount={rows.length + 1}>
          <div class="pm-row pm-head" role="row" aria-rowindex={1}>
            <span role="columnheader">
              <input
                type="checkbox"
                aria-label={$t('frameleaf_people_select_everyone')}
                checked={allPicked}
                indeterminate={chosen.length > 0 && !allPicked}
                disabled={loading}
                onchange={togglePickAll}
              />
            </span>
            <span role="columnheader">{$t('person')}</span>
            <span role="columnheader" class="pm-items">{$t('frameleaf_libraries_column_items')}</span>
            <span role="columnheader" class="pm-seen">{$t('frameleaf_people_column_last_seen')}</span>
            <span role="columnheader" class="pm-shown">{$t('frameleaf_people_column_shown')}</span>
            <span role="columnheader" class="sr-only">{$t('actions')}</span>
          </div>
          <PeopleInfiniteScroll people={rows} rows hasNextPage={false} loadNextPage={() => {}}>
            {#snippet children({ person, index })}
              {@const name = nameOf(person)}
              {@const mergedIn = personResets.merged(person.id)}
              {@const warns = personResets.needsCheck(person.id)}
              {@const selected = picked.has(person.id)}
              <div
                class="pm-row"
                class:is-selected={selected}
                class:is-hidden={person.isHidden}
                role="row"
                aria-rowindex={index + 2}
              >
                <span role="cell">
                  <input
                    type="checkbox"
                    aria-label={$t('frameleaf_people_select_person', { values: { name } })}
                    checked={selected}
                    onclick={(event) => pick(person.id, event.shiftKey)}
                  />
                </span>
                <span role="cell">
                  <a
                    class="pm-person"
                    href={Route.viewPerson(person, { previousRoute: '/people/manage' })}
                    aria-label={$t('frameleaf_people_open_person', { values: { name } })}
                  >
                    <PersonAvatar {person} size={44} />
                    <span>
                      <span class="pm-name" class:is-unnamed={isUnnamedPerson(person)}>{name}</span>
                      {#if mergedIn > 0}
                        <span class="pm-merged" class:is-warning={warns}>
                          {#if warns}<Icon icon={mdiAlertOutline} size="14" aria-hidden="true" />{/if}
                          {$t('frameleaf_people_merged_in', { values: { count: mergedIn } })}
                        </span>
                      {/if}
                      <span class="pm-phone-items">
                        {$t('frameleaf_people_items_count', { values: { count: person.assetCount } })}
                      </span>
                    </span>
                  </a>
                </span>
                <span role="cell" class="pm-items">{person.assetCount.toLocaleString($locale)}</span>
                <span role="cell" class="pm-seen">{person.lastSeenAt ? formatDate(person.lastSeenAt) : ''}</span>
                <span role="cell">
                  <button
                    type="button"
                    class="pm-eye"
                    aria-pressed={!person.isHidden}
                    aria-label={$t('frameleaf_people_show_person', { values: { name } })}
                    disabled={busy}
                    onclick={() => void setHidden([person], !person.isHidden)}
                  >
                    <Icon icon={person.isHidden ? mdiEyeOffOutline : mdiEyeOutline} size="18" aria-hidden="true" />
                    <span>{person.isHidden ? $t('frameleaf_people_hidden_badge') : $t('frameleaf_people_shown')}</span>
                  </button>
                </span>
                <span role="cell">
                  <Menu label={$t('frameleaf_people_more_actions_for', { values: { name } })} align="end">
                    {#snippet trigger()}
                      <Icon icon={mdiDotsVertical} size="18" aria-hidden="true" />
                    {/snippet}
                    <MenuItem onSelect={() => void goto(Route.viewPerson(person, { previousRoute: '/people/manage' }))}>
                      <Icon icon={mdiAccountOutline} size="16" aria-hidden="true" />
                      <span>{$t('open')}</span>
                    </MenuItem>
                    <MenuItem
                      disabled={personResets.isActive(person.id)}
                      onSelect={() => openDialog('reset', [person])}
                    >
                      <Icon icon={mdiRestore} size="16" aria-hidden="true" />
                      <span>{$t('frameleaf_people_reset')}</span>
                    </MenuItem>
                  </Menu>
                </span>
              </div>
            {/snippet}
          </PeopleInfiniteScroll>
        </div>
      {:else if !loading}
        {@render empty()}
      {/if}

      {#if chosen.length > 0 || last}
        <footer class="pm-bar" aria-label={$t('frameleaf_people_selection_label')}>
          <span class="pm-status" role="status" aria-live="polite">
            {chosen.length > 0
              ? $t('frameleaf_people_selected_count', { values: { count: chosen.length } })
              : last?.message}
          </span>
          <div class="pm-actions">
            {#if chosen.length > 0}
              <FrameleafButton onclick={() => picked.clear()}>{$t('clear')}</FrameleafButton>
              <FrameleafButton disabled={busy} onclick={() => void setHidden(chosen, !chosenHidden)}>
                <Icon icon={chosenHidden ? mdiEyeOutline : mdiEyeOffOutline} size="18" aria-hidden="true" />
                {chosenHidden ? $t('frameleaf_people_unhide') : $t('frameleaf_people_hide')}
              </FrameleafButton>
              <FrameleafButton onclick={() => openDialog('reset', chosen)}>
                <Icon icon={mdiRestore} size="18" aria-hidden="true" />
                {$t('frameleaf_people_reset')}
              </FrameleafButton>
              <FrameleafButton
                variant="primary"
                disabled={chosen.length < 2}
                onclick={() => openDialog('merge', chosen)}
              >
                <Icon icon={mdiCallMerge} size="18" aria-hidden="true" />
                {$t('frameleaf_people_merge_selected')}
              </FrameleafButton>
            {:else if last}
              <FrameleafButton disabled={busy} onclick={() => void undoLast()}>
                <Icon icon={mdiUndo} size="18" aria-hidden="true" />
                {$t('undo')}
              </FrameleafButton>
              <FrameleafButton variant="primary" onclick={() => (last = undefined)}>{$t('done')}</FrameleafButton>
            {/if}
          </div>
        </footer>
      {/if}
    {/if}
  </section>
{/snippet}

<style>
  .pm-page {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-5);
    min-height: calc(100dvh - var(--fl-topbar-height) - var(--fl-space-4));
    padding: var(--fl-space-6);
  }
  .pm-page.has-bar {
    padding-bottom: 0;
  }
  .pm-header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-5);
    padding-bottom: var(--fl-space-6);
    border-bottom: 1px solid var(--fl-border);
  }
  .pm-title {
    display: flex;
    align-items: flex-start;
    gap: var(--fl-space-4);
  }
  h1 {
    margin: 0;
    font-size: 24px;
    font-weight: 600;
  }
  .pm-title p {
    margin: var(--fl-space-2) 0 0;
    color: var(--fl-muted);
  }
  .pm-toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-3);
  }
  .pm-toolbar input,
  .pm-toolbar select {
    min-width: 0;
    min-height: var(--fl-control-height);
    padding: var(--fl-space-2) var(--fl-space-3);
    color: var(--fl-text);
    background: var(--fl-raised);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
  }
  .pm-filters {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-2);
  }
  .pm-filters button {
    min-height: 34px;
    padding: 0 var(--fl-space-3);
    color: var(--fl-text);
    background: none;
    border: 1px solid var(--fl-border);
    border-radius: 999px;
  }
  .pm-filters button span {
    margin-inline-start: var(--fl-space-1);
    color: var(--fl-muted);
    font-variant-numeric: tabular-nums;
  }
  .pm-filters button[aria-pressed='true'] {
    background: color-mix(in srgb, var(--fl-accent), transparent 80%);
    border-color: var(--fl-accent);
  }
  .pm-loading {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .pm-error {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-3);
  }
  .pm-row {
    display: grid;
    grid-template-columns: 24px minmax(0, 1fr) 90px 130px 130px 40px;
    align-items: center;
    gap: var(--fl-space-4);
    min-height: 64px;
    padding: 0 var(--fl-space-3);
    border-bottom: 1px solid var(--fl-border);
  }
  .pm-row:not(.pm-head):hover {
    background: var(--fl-panel);
  }
  .pm-row.is-selected,
  .pm-row.is-selected:hover {
    background: color-mix(in srgb, var(--fl-accent), transparent 86%);
  }
  .pm-head {
    min-height: 40px;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .pm-row input {
    display: block;
    width: 18px;
    height: 18px;
    margin: 0;
    accent-color: var(--fl-accent);
  }
  .pm-items {
    text-align: end;
    font-variant-numeric: tabular-nums;
  }
  .pm-seen {
    color: var(--fl-muted);
  }
  .pm-person {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    max-width: 100%;
    padding: var(--fl-space-1) 0;
    color: var(--fl-text);
  }
  .pm-person > span:last-child {
    display: grid;
    gap: var(--fl-space-half);
    min-width: 0;
  }
  .pm-name {
    overflow: hidden;
    font-weight: 500;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .pm-person:hover .pm-name {
    text-decoration: underline;
    text-underline-offset: 3px;
  }
  .pm-name.is-unnamed {
    color: var(--fl-muted);
    font-weight: 400;
  }
  .pm-merged,
  .pm-phone-items {
    display: flex;
    align-items: center;
    gap: var(--fl-space-1);
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .pm-merged.is-warning {
    color: var(--fl-warning);
  }
  .pm-phone-items {
    display: none;
  }
  .pm-row.is-hidden .pm-person > :global(:first-child) {
    opacity: 0.45;
  }
  .pm-eye {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
    min-height: 34px;
    margin-inline-start: calc(-1 * var(--fl-space-2));
    padding: 0 var(--fl-space-2);
    color: var(--fl-text);
    background: none;
    border: 0;
    border-radius: var(--fl-radius-control);
  }
  .pm-eye[aria-pressed='false'] {
    color: var(--fl-muted);
  }
  .pm-eye:hover {
    background: var(--fl-raised);
  }
  .pm-bar {
    position: sticky;
    bottom: -8px;
    z-index: 5;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-3);
    margin: auto calc(-1 * var(--fl-space-6)) 0;
    padding: var(--fl-space-4) var(--fl-space-6);
    background: color-mix(in srgb, var(--fl-canvas), transparent 8%);
    border-top: 1px solid var(--fl-border);
    backdrop-filter: blur(12px);
  }
  .pm-status {
    color: var(--fl-muted);
  }
  .pm-actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-2);
  }

  @media (max-width: 700px) {
    .pm-page {
      gap: var(--fl-space-4);
      padding: var(--fl-space-6) var(--fl-space-2);
    }
    .pm-header {
      padding-bottom: var(--fl-space-5);
    }
    .pm-title {
      gap: var(--fl-space-3);
    }
    .pm-toolbar {
      width: 100%;
    }
    .pm-toolbar input {
      flex: 1 1 100%;
      min-height: 44px;
    }
    .pm-toolbar select {
      min-height: 44px;
    }
    .pm-filters {
      flex-wrap: nowrap;
      margin-inline: calc(-1 * var(--fl-space-2));
      padding-inline: var(--fl-space-2);
      overflow-x: auto;
      scrollbar-width: none;
    }
    .pm-filters button,
    .pm-loading {
      flex: none;
      min-height: 44px;
    }
    .pm-loading {
      align-content: center;
    }
    .pm-row {
      grid-template-columns: 24px minmax(0, 1fr) 44px 48px;
      gap: var(--fl-space-3);
      min-height: 72px;
      padding: 0;
    }
    .pm-head {
      min-height: 44px;
    }
    .pm-items,
    .pm-seen,
    .pm-shown,
    .pm-eye > span {
      display: none;
    }
    .pm-phone-items {
      display: block;
    }
    .pm-eye {
      justify-content: center;
      width: 44px;
      height: 44px;
      margin: 0;
      padding: 0;
    }
    .pm-bar {
      margin-inline: calc(-1 * var(--fl-space-2));
      padding: var(--fl-space-3) var(--fl-space-2);
    }
    .pm-actions {
      width: 100%;
    }
    .pm-actions :global(button) {
      flex: 1 1 auto;
      min-height: 44px;
    }
    /* four words fit across a phone; four words with icons do not */
    .pm-actions :global(svg) {
      display: none;
    }
  }
</style>
