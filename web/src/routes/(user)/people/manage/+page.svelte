<script lang="ts">
  import { getAllPeople, updatePeople, type PersonResponseDto } from '@frameleaf/sdk';
  import { Icon, Theme as UiTheme, themeManager, toastManager } from '@frameleaf/ui';
  import {
    mdiAccountOffOutline,
    mdiAccountOutline,
    mdiAccountSearchOutline,
    mdiArrowLeft,
    mdiCheck,
    mdiEyeOffOutline,
    mdiEyeOutline,
    mdiRestore,
  } from '@mdi/js';
  import { onDestroy, untrack } from 'svelte';
  import { t } from 'svelte-i18n';
  import { SvelteMap } from 'svelte/reactivity';
  import { goto } from '$app/navigation';
  import FrameleafButton from '$lib/components/frameleaf/Button.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import EmptyState from '$lib/components/frameleaf/EmptyState.svelte';
  import Theme from '$lib/components/frameleaf/Theme.svelte';
  import ManagePersonCard from '$lib/components/frameleaf/people/ManagePersonCard.svelte';
  import UserPageLayout from '$lib/components/layouts/UserPageLayout.svelte';
  import { filterPeopleByName, isUnnamedPerson, sortPeopleForManage } from '$lib/frameleaf/people';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { eventManager } from '$lib/managers/event-manager.svelte';
  import { Route } from '$lib/route';
  import { handleError } from '$lib/utils/handle-error';
  import PeopleInfiniteScroll from '../PeopleInfiniteScroll.svelte';
  import type { PageData } from './$types';

  interface ManagePeopleProps {
    data: PageData;
  }

  const { data }: ManagePeopleProps = $props();

  const resolvedTheme = $derived(themeManager.value === UiTheme.Dark ? 'dark' : 'light');
  const initialUserId = untrack(() => (authManager.authenticated ? authManager.user.id : undefined));

  let accessRevoked = $state(false);
  let loadedPeople = $derived(accessRevoked ? [] : data.people.people);
  let upcomingPage = $state<number | null>(untrack(() => (data.people.hasNextPage ? 2 : null)));
  const draftVisibility = new SvelteMap<string, boolean>();

  let isSaving = $state(false);
  let isLoadingRemaining = $state(false);
  let pageLoadFailed = $state(false);
  let persistedHiddenOffset = $state(0);
  let unconfirmedErrors = $state(0);
  let filterText = $state('');
  let showDiscardDialog = $state(false);
  let liveAnnouncement = $state('');

  let destroyed = false;
  let activePageAbort: AbortController | undefined;
  let activeSaveAbort: AbortController | undefined;
  let inFlightPageLoad: Promise<void> | undefined;
  let inFlightFullLoad: Promise<boolean> | undefined;

  function lockDownView() {
    accessRevoked = true;
    activePageAbort?.abort();
    activeSaveAbort?.abort();
    loadedPeople = [];
    upcomingPage = null;
    draftVisibility.clear();
    unconfirmedErrors = 0;
    pageLoadFailed = false;
    isLoadingRemaining = false;
    showDiscardDialog = false;
    liveAnnouncement = '';
  }

  const detachAccessListeners = eventManager.on({
    SessionLocked: lockDownView,
    SessionAccessChanged: ({ isElevated }) => {
      if (!isElevated) {
        lockDownView();
      }
    },
    UserPinCodeReset: lockDownView,
    AuthLogout: lockDownView,
    SessionDelete: lockDownView,
    AuthUserLoaded: (account) => {
      if (account.id !== initialUserId) {
        lockDownView();
      }
    },
  });

  $effect(() => {
    const activeUserId = authManager.authenticated ? authManager.user.id : undefined;
    if (initialUserId && activeUserId !== initialUserId) {
      lockDownView();
    }
  });

  onDestroy(() => {
    destroyed = true;
    lockDownView();
    detachAccessListeners();
  });

  const sortedRows = $derived(sortPeopleForManage(filterPeopleByName(loadedPeople, filterText)));
  const pendingCount = $derived(draftVisibility.size);
  const isBusy = $derived(isSaving || isLoadingRemaining);

  const pendingHiddenDelta = $derived.by(() => {
    let shift = 0;
    for (const hidden of draftVisibility.values()) {
      shift += hidden ? 1 : -1;
    }
    return shift;
  });

  const totalPeopleCount = $derived(
    upcomingPage === null ? loadedPeople.length : Math.max(data.people.total, loadedPeople.length),
  );

  const hiddenPeopleCount = $derived(
    upcomingPage === null
      ? loadedPeople.filter((item) => draftVisibility.get(item.id) ?? item.isHidden).length
      : Math.min(totalPeopleCount, Math.max(0, data.people.hidden + persistedHiddenOffset + pendingHiddenDelta)),
  );

  function requestExit() {
    if (isSaving) {
      return;
    }
    if (pendingCount > 0) {
      showDiscardDialog = true;
    } else {
      void goto(Route.people());
    }
  }

  function applyDraftVisibility(person: PersonResponseDto, nextHidden: boolean) {
    if (accessRevoked || isBusy) {
      return;
    }
    if (nextHidden === person.isHidden) {
      draftVisibility.delete(person.id);
    } else {
      draftVisibility.set(person.id, nextHidden);
    }
  }

  function togglePersonCard(person: PersonResponseDto, currentlyHidden: boolean) {
    if (accessRevoked || isBusy) {
      return;
    }
    applyDraftVisibility(person, !currentlyHidden);
    const displayName = isUnnamedPerson(person) ? $t('unnamed_person') : person.name;
    liveAnnouncement = $t(currentlyHidden ? 'frameleaf_people_will_be_shown' : 'frameleaf_people_will_be_hidden', {
      values: { name: displayName },
    });
  }

  async function applyBulkShortcut(mode: 'hide' | 'unnamed' | 'show') {
    if (accessRevoked || isBusy) {
      return;
    }
    if (!(await ensureAllPagesLoaded())) {
      return;
    }
    for (const person of loadedPeople) {
      if (mode !== 'unnamed' || isUnnamedPerson(person)) {
        applyDraftVisibility(person, mode !== 'show');
      }
    }
    liveAnnouncement = $t(
      mode === 'show'
        ? 'frameleaf_people_shown_draft'
        : mode === 'unnamed'
          ? 'frameleaf_people_unnamed_draft'
          : 'frameleaf_people_hidden_draft',
    );
  }

  function clearDrafts() {
    if (accessRevoked || isBusy) {
      return;
    }
    draftVisibility.clear();
    unconfirmedErrors = 0;
    liveAnnouncement = $t('frameleaf_people_changes_reverted');
  }

  async function commitVisibilityChanges() {
    if (accessRevoked || destroyed || isBusy || pendingCount === 0) {
      return;
    }

    isSaving = true;
    unconfirmedErrors = 0;
    const controller = new AbortController();
    activeSaveAbort = controller;
    const updates = Array.from(draftVisibility, ([id, isHidden]) => ({ id, isHidden }));

    try {
      const outcomes = await updatePeople({ peopleUpdateDto: { people: updates } }, { signal: controller.signal });
      if (controller.signal.aborted || destroyed) {
        return;
      }

      const succeededIds = new Set(outcomes.filter(({ success }) => success).map(({ id }) => id));
      const applied = updates.filter(({ id }) => succeededIds.has(id));

      for (const { id, isHidden } of applied) {
        const match = loadedPeople.find((item) => item.id === id);
        if (match) {
          match.isHidden = isHidden;
        }
        draftVisibility.delete(id);
        persistedHiddenOffset += isHidden ? 1 : -1;
      }

      unconfirmedErrors = updates.length - applied.length;
      if (applied.length > 0) {
        toastManager.primary($t('visibility_changed', { values: { count: applied.length } }));
      }
      if (unconfirmedErrors === 0) {
        await goto(Route.people());
      }
    } catch (error) {
      if (!controller.signal.aborted && !destroyed) {
        unconfirmedErrors = updates.length;
        handleError(error, $t('errors.unable_to_change_visibility', { values: { count: updates.length } }));
      }
    } finally {
      if (activeSaveAbort === controller) {
        isSaving = false;
        activeSaveAbort = undefined;
      }
    }
  }

  async function fetchSinglePage(pageNumber: number) {
    const controller = new AbortController();
    activePageAbort = controller;
    pageLoadFailed = false;

    try {
      const response = await getAllPeople({ withHidden: true, page: pageNumber }, { signal: controller.signal });
      if (controller.signal.aborted || destroyed) {
        return;
      }

      const knownIds = new Set(loadedPeople.map(({ id }) => id));
      const newRecords = response.people.filter(({ id }) => {
        if (knownIds.has(id)) {
          return false;
        }
        knownIds.add(id);
        return true;
      });

      loadedPeople = [...loadedPeople, ...newRecords];
      upcomingPage = response.hasNextPage ? pageNumber + 1 : null;
    } catch (error) {
      if (!controller.signal.aborted && !destroyed) {
        pageLoadFailed = true;
        handleError(error, $t('errors.failed_to_load_people'));
      }
    } finally {
      if (activePageAbort === controller) {
        activePageAbort = undefined;
      }
    }
  }

  function loadNextPage(): Promise<void> {
    if (inFlightPageLoad) {
      return inFlightPageLoad;
    }
    if (!upcomingPage || accessRevoked || destroyed) {
      return Promise.resolve();
    }
    const task = fetchSinglePage(upcomingPage);
    inFlightPageLoad = task;
    void task.finally(() => {
      if (inFlightPageLoad === task) {
        inFlightPageLoad = undefined;
      }
    });
    return task;
  }

  function ensureAllPagesLoaded(): Promise<boolean> {
    if (upcomingPage === null) {
      return Promise.resolve(!accessRevoked && !destroyed);
    }
    inFlightFullLoad ??= (async () => {
      isLoadingRemaining = true;
      pageLoadFailed = false;
      try {
        while (upcomingPage !== null && !pageLoadFailed && !accessRevoked && !destroyed) {
          await loadNextPage();
        }
        return upcomingPage === null && !pageLoadFailed && !accessRevoked && !destroyed;
      } finally {
        isLoadingRemaining = false;
        inFlightFullLoad = undefined;
      }
    })();
    return inFlightFullLoad;
  }

  $effect(() => {
    if (filterText.trim() && upcomingPage !== null && !pageLoadFailed && !accessRevoked) {
      untrack(() => void ensureAllPagesLoaded());
    }
  });
</script>

<UserPageLayout>
  <Theme theme={resolvedTheme}>
    <section class="pm-page" aria-label={$t('frameleaf_people_choose_who_appears')}>
      <header class="pm-header">
        <div class="pm-title">
          <FrameleafButton label={$t('frameleaf_people_back')} onclick={requestExit} disabled={isSaving}>
            <Icon icon={mdiArrowLeft} size="18" />
          </FrameleafButton>
          <div>
            <h1>{$t('frameleaf_people_choose_who_appears')}</h1>
            <p>{$t('frameleaf_people_manage_description')}</p>
          </div>
        </div>

        {#if !accessRevoked}
          <div class="pm-toolbar">
            <input
              type="search"
              aria-label={$t('frameleaf_people_find_a_person')}
              placeholder={$t('frameleaf_people_find_a_person')}
              bind:value={filterText}
            />
            <div class="pm-batches" role="group" aria-label={$t('frameleaf_people_visibility_shortcuts')}>
              <FrameleafButton
                disabled={isBusy || totalPeopleCount === 0}
                onclick={() => void applyBulkShortcut('hide')}
              >
                <Icon icon={mdiEyeOffOutline} size="18" />{$t('frameleaf_people_hide_all')}
              </FrameleafButton>
              <FrameleafButton
                disabled={isBusy || totalPeopleCount === 0}
                onclick={() => void applyBulkShortcut('unnamed')}
              >
                <Icon icon={mdiAccountOffOutline} size="18" />{$t('frameleaf_people_hide_unnamed')}
              </FrameleafButton>
              <FrameleafButton
                disabled={isBusy || totalPeopleCount === 0}
                onclick={() => void applyBulkShortcut('show')}
              >
                <Icon icon={mdiEyeOutline} size="18" />{$t('frameleaf_people_show_all')}
              </FrameleafButton>
              <FrameleafButton
                disabled={isBusy || pendingCount === 0}
                label={$t('reset_people_visibility')}
                onclick={clearDrafts}
              >
                <Icon icon={mdiRestore} size="18" />{$t('reset')}
              </FrameleafButton>
            </div>
          </div>
        {/if}
      </header>

      {#if accessRevoked}
        <p role="status">{$t('frameleaf_people_access_changed')}</p>
        <FrameleafButton onclick={() => location.reload()}>{$t('reload')}</FrameleafButton>
      {:else}
        <p class="pm-summary">
          {$t('frameleaf_people_manage_summary', {
            values: { shown: totalPeopleCount - hiddenPeopleCount, hidden: hiddenPeopleCount },
          })}
        </p>

        <div class="pm-grid">
          <PeopleInfiniteScroll
            people={sortedRows}
            hasNextPage={upcomingPage !== null && !filterText.trim() && !pageLoadFailed}
            {loadNextPage}
            managed
          >
            {#snippet children({ person })}
              {@const isHidden = draftVisibility.get(person.id) ?? person.isHidden}
              {@const isModified = isHidden !== person.isHidden}
              <ManagePersonCard
                {person}
                hidden={isHidden}
                changed={isModified}
                disabled={isBusy}
                onToggle={() => togglePersonCard(person, isHidden)}
              />
            {/snippet}
          </PeopleInfiniteScroll>
        </div>

        {#if sortedRows.length === 0}
          <EmptyState
            icon={filterText.trim() ? mdiAccountSearchOutline : mdiAccountOutline}
            message={$t(filterText.trim() ? 'frameleaf_people_no_match' : 'frameleaf_people_none_to_manage')}
          />
        {/if}

        {#if pageLoadFailed}
          <div role="alert">
            <p>{$t('errors.failed_to_load_people')}</p>
            <FrameleafButton onclick={loadNextPage}>{$t('retry')}</FrameleafButton>
          </div>
        {/if}

        <footer class="pm-footer">
          <div>
            {#if unconfirmedErrors > 0}
              <p role="alert">
                {$t('errors.unable_to_change_visibility', { values: { count: unconfirmedErrors } })}
              </p>
            {/if}
            <span class="pm-pending" role="status" aria-live="polite">
              {(isLoadingRemaining && $t('frameleaf_people_loading_everyone')) ||
                liveAnnouncement ||
                $t(pendingCount > 0 ? 'frameleaf_people_pending_changes' : 'frameleaf_people_no_pending_changes', {
                  values: { count: pendingCount },
                })}
            </span>
          </div>

          <div class="pm-footer-actions">
            <FrameleafButton disabled={isSaving} onclick={requestExit}>{$t('cancel')}</FrameleafButton>
            <FrameleafButton
              variant="primary"
              disabled={isBusy || pendingCount === 0}
              onclick={commitVisibilityChanges}
            >
              <Icon icon={mdiCheck} size="18" />
              {$t(
                isSaving
                  ? 'frameleaf_settings_draft_saving'
                  : unconfirmedErrors > 0
                    ? 'retry'
                    : pendingCount > 0
                      ? 'frameleaf_people_save_changes_count'
                      : 'frameleaf_settings_draft_save',
                { values: { count: pendingCount } },
              )}
            </FrameleafButton>
          </div>
        </footer>
      {/if}
    </section>

    <Dialog title={$t('frameleaf_people_discard_title')} closeLabel={$t('close')} bind:open={showDiscardDialog}>
      <p class="pm-dialog-hint">{$t('frameleaf_people_discard_description', { values: { count: pendingCount } })}</p>
      <div class="pm-footer-actions">
        <FrameleafButton onclick={() => (showDiscardDialog = false)}>
          {$t('frameleaf_settings_draft_keep_editing')}
        </FrameleafButton>
        <FrameleafButton
          variant="primary"
          onclick={() => {
            showDiscardDialog = false;
            void goto(Route.people());
          }}
        >
          {$t('frameleaf_settings_draft_discard')}
        </FrameleafButton>
      </div>
    </Dialog>
  </Theme>
</UserPageLayout>

<style>
  .pm-page {
    display: flex;
    flex-direction: column;
    min-height: calc(100dvh - var(--fl-topbar-height) - var(--fl-space-4));
    padding: var(--fl-space-6) var(--fl-space-6) 0;
  }

  .pm-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-5);
    flex-wrap: wrap;
    padding-bottom: var(--fl-space-8);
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

  .pm-toolbar input {
    min-width: 0;
    min-height: var(--fl-control-height);
    padding: var(--fl-space-2) var(--fl-space-3);
    color: var(--fl-text);
    background: var(--fl-raised);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
  }

  .pm-batches {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-3) var(--fl-space-2);
  }

  .pm-summary {
    margin: var(--fl-space-5) 0 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }

  .pm-dialog-hint {
    color: var(--fl-muted);
  }

  .pm-grid {
    padding: var(--fl-space-5) 0 110px; /* fl-tokens-allow: layout offset larger than the spacing scale */
  }

  .pm-footer {
    position: sticky;
    bottom: -8px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-3);
    margin: auto calc(-1 * var(--fl-space-6)) 0;
    padding: var(--fl-space-4) var(--fl-space-6);
    background: color-mix(in srgb, var(--fl-canvas), transparent 8%);
    backdrop-filter: blur(12px);
    border-top: 1px solid var(--fl-border);
    z-index: 5;
  }

  .pm-pending {
    color: var(--fl-muted);
  }

  .pm-footer-actions {
    display: flex;
    gap: var(--fl-space-2);
  }

  @media (max-width: 700px) {
    .pm-page {
      padding: var(--fl-space-6) var(--fl-space-2) 0;
    }

    .pm-header {
      gap: var(--fl-space-5);
      padding-bottom: var(--fl-space-5);
    }

    .pm-title {
      gap: var(--fl-space-3);
    }

    .pm-toolbar,
    .pm-batches {
      width: 100%;
    }

    .pm-toolbar input {
      flex: 1 1 100%;
    }

    .pm-batches :global(button) {
      flex: 1 1 calc(50% - 4px);
      min-height: 44px;
    }

    .pm-grid {
      padding-bottom: 120px; /* fl-tokens-allow: layout offset larger than the spacing scale */
    }

    .pm-footer {
      flex-direction: column;
      align-items: stretch;
      margin-inline: calc(-1 * var(--fl-space-2));
      padding: var(--fl-space-3) var(--fl-space-2);
    }

    .pm-footer-actions :global(button) {
      flex: 1;
      min-height: 44px;
    }
  }
</style>
