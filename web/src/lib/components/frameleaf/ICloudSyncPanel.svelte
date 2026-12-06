<script lang="ts">
  import { formatDateTime } from '$lib/frameleaf/date-format';
  import { newRequestKey } from '$lib/frameleaf/request-key';
  import { locale } from '$lib/stores/preferences.store';
  /**
   * iCloud Photos (FL-68), ported from the `ICloudPanel` of the design template's
   * `UtilitiesManager.jsx`: independent connections, a sign-in dialog that asks only for the step the
   * server says is next, source libraries and albums, what to include, sync limits, the run controls
   * and the reconciliation results.
   *
   * Everything shown is the server's. A run is a durable media operation — the same row Activity and
   * the notifications panel show — so progress survives closing this page, and the controls act on
   * that row. The Apple password and verification code live only in this component's memory for the
   * one request that uses them, are cleared as soon as it is sent, and are never put in a URL, in
   * storage or in the page's history. Nothing here deletes a photo: disconnecting and removing a
   * connection leave everything it imported in the library.
   */
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import SegmentedControl from '$lib/components/frameleaf/SegmentedControl.svelte';
  import Advanced from '$lib/components/frameleaf/settings/kit/Advanced.svelte';
  import Row from '$lib/components/frameleaf/settings/kit/Row.svelte';
  import Switch from '$lib/components/frameleaf/settings/kit/Switch.svelte';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import {
    GB,
    ICLOUD_MAX_CONCURRENCY,
    ICLOUD_MAX_CONNECTIONS,
    icloudAuthStep,
    icloudBlankDraft,
    icloudDraft,
    icloudDraftProblems,
    icloudDraftUpdate,
    icloudErrorKey,
    icloudLibraryTotals,
    icloudOutcomeKey,
    icloudReviewReasonKey,
    icloudRunControls,
    icloudRunProgress,
    icloudSharedKey,
    icloudStatus,
    icloudStatusKey,
    icloudStatusTone,
    icloudSummary,
    icloudWeeklyConsentIsCurrent,
    isActiveRun,
    isLibrarySelected,
    toggleAlbum,
    toggleLibrary,
    type ICloudDraft,
  } from '$lib/frameleaf/icloud-sync';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { Route } from '$lib/route';
  import { getServerErrorMessage } from '$lib/utils/handle-error';
  import {
    ICloudAuthAction,
    ICloudControlAction,
    ICloudLibraryArea,
    ICloudReviewKind,
    MediaHealthStatus,
    MediaOperationStatus,
    authenticateICloudConnection,
    controlICloudConnection,
    createICloudConnection,
    disconnectICloudConnection,
    getAuthStatus,
    getICloudInventory,
    listICloudConnections,
    removeICloudConnection,
    updateICloudConnection,
    updateICloudIdentityReuseAuthority,
    type ICloudAuthDto,
    type ICloudConnectionResponseDto,
    type ICloudConnectionsResponseDto,
    type ICloudInventoryResponseDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiCheckCircleOutline, mdiChevronRight, mdiClose, mdiCloudOutline } from '@mdi/js';
  import { onDestroy, onMount, untrack } from 'svelte';
  import { t, type Translations } from 'svelte-i18n';

  let { initial }: { initial: ICloudConnectionsResponseDto } = $props();

  // svelte-ignore state_referenced_locally
  let connections = $state<ICloudConnectionResponseDto[]>(initial.connections);
  // svelte-ignore state_referenced_locally
  let enabled = $state(initial.enabled);
  // svelte-ignore state_referenced_locally
  let selectedId = $state(initial.connections[0]?.id ?? '');
  // svelte-ignore state_referenced_locally
  let draft = $state<ICloudDraft>(initial.connections[0] ? icloudDraft(initial.connections[0]) : icloudBlankDraft());
  let inventory = $state<ICloudInventoryResponseDto>();
  let albumSearch = $state('');
  let busy = $state(false);
  let notice = $state('');
  let error = $state('');
  let weeklyEnabled = $state(false);
  let weeklyProtected = $state(false);
  let weeklyGeneration = 0;
  let weeklyMounted = true;

  // Secrets: this component's memory only, for the one request that sends them.
  let appleId = $state('');
  let password = $state('');
  let code = $state('');
  let authOpen = $state(false);
  let authError = $state('');
  /** Start the sign-in again from a verification or approval step. */
  let signInAgain = $state(false);

  const selected = $derived(connections.find(({ id }) => id === selectedId));
  $effect(() => {
    // Replacing the same account's user/session presentation also retires a pending choice.
    const owner = authManager.user;
    const id = selectedId;
    weeklyGeneration++;
    untrack(() => {
      const current = owner && connections.find((item) => item.id === id)?.identityReuseAuthority;
      weeklyEnabled = current?.enabled ?? false;
      weeklyProtected = current?.includeProtected ?? false;
    });
  });
  onDestroy(() => {
    weeklyMounted = false;
    weeklyGeneration++;
  });
  const status = $derived(selected ? icloudStatus(selected) : undefined);
  const controls = $derived(selected ? icloudRunControls(selected) : undefined);
  const step = $derived(selected ? (signInAgain ? 'sign-in' : icloudAuthStep(selected)) : 'sign-in');
  const signedIn = $derived(
    !!selected && selected.authenticated && ['connected', 'paused', 'error'].includes(selected.state),
  );
  const run = $derived(selected?.run ?? null);
  const progress = $derived(icloudRunProgress(run));
  const totals = $derived(icloudLibraryTotals(selected?.counts ?? {}, run));
  const problems = $derived(icloudDraftProblems(draft));
  const summary = $derived(icloudSummary(selected?.counts ?? {}));
  // What the review page handles is reached through its button; failures and the like stay listed here.
  const otherFindings = $derived((inventory?.review ?? []).filter(({ kind }) => kind !== ICloudReviewKind.Review));
  const libraryIds = $derived(inventory?.libraries.map(({ id }) => id) ?? []);
  const visibleAlbums = $derived(
    (inventory?.albums ?? [])
      .filter(
        (album) =>
          // FL-1956: a Shared Album is no library's, so a choice of libraries never hides it
          (draft.albums.includes(album.id) || !!album.shared || isLibrarySelected(draft, album.libraryId)) &&
          album.name.toLocaleLowerCase().includes(albumSearch.trim().toLocaleLowerCase()),
      )
      .slice(0, 200),
  );
  const anyActive = $derived(
    connections.some((connection) => isActiveRun(connection.run) || connection.state === 'authenticating'),
  );

  const failure = (cause: unknown) => $t(icloudErrorKey(getServerErrorMessage(cause)));

  const libraryLabel = (library: ICloudInventoryResponseDto['libraries'][number]) => {
    const base =
      library.area === ICloudLibraryArea.Shared
        ? $t('frameleaf_icloud_library_shared')
        : $t('frameleaf_icloud_library_personal');
    const sameArea = inventory?.libraries.filter(({ area }) => area === library.area).length ?? 0;
    return sameArea > 1 ? `${base} · ${library.name}` : base;
  };

  const subtitle = $derived.by(() => {
    if (!selected) {
      return '';
    }
    const libraries = selected.config.libraries.length;
    const albums = selected.config.albums.length;
    const scope =
      libraries === 0
        ? $t('frameleaf_icloud_scope_all_libraries')
        : $t('frameleaf_icloud_scope_libraries', { values: { count: libraries } });
    const parts = [authManager.user.name, scope];
    if (albums > 0) {
      parts.push($t('frameleaf_icloud_scope_albums', { values: { count: albums } }));
    }
    return parts.join(' · ');
  });

  const clearSecrets = () => {
    appleId = '';
    password = '';
    code = '';
  };

  const act = async (action: () => Promise<void>) => {
    busy = true;
    error = '';
    try {
      await action();
    } catch (error_) {
      error = failure(error_);
    } finally {
      busy = false;
    }
  };

  const accept = (connection: ICloudConnectionResponseDto) => {
    connections = connections.some(({ id }) => id === connection.id)
      ? connections.map((item) => (item.id === connection.id ? connection : item))
      : [...connections, connection];
  };

  const loadInventory = async () => {
    const id = selectedId;
    if (!id) {
      return;
    }
    try {
      const loaded = await getICloudInventory({ id });
      if (id === selectedId) {
        inventory = loaded;
      }
    } catch (error_) {
      if (id === selectedId) {
        error = failure(error_);
      }
    }
  };

  const select = (id: string) => {
    const connection = connections.find((item) => item.id === id);
    selectedId = connection?.id ?? '';
    draft = connection ? icloudDraft(connection) : icloudBlankDraft();
    inventory = undefined;
    albumSearch = '';
    authOpen = false;
    signInAgain = false;
    authError = '';
    clearSecrets();
    void loadInventory();
  };

  const saveWeeklyAuthority = async () => {
    if (!selected || busy) {
      return;
    }
    const user = authManager.user;
    const origin = { ownerId: user.id, connectionId: selectedId, generation: weeklyGeneration };
    const choice = {
      enabled: weeklyEnabled,
      includeProtected: weeklyEnabled && weeklyProtected,
      requestKey: newRequestKey(),
    };
    const current = () =>
      weeklyMounted &&
      authManager.user === user &&
      icloudWeeklyConsentIsCurrent(origin, {
        ownerId: authManager.user.id,
        connectionId: selectedId,
        generation: weeklyGeneration,
      });
    busy = true;
    error = '';
    try {
      if (choice.includeProtected) {
        const status = await getAuthStatus();
        if (!current()) {
          return;
        }
        if (!status.isElevated) {
          weeklyEnabled = false;
          weeklyProtected = false;
          // Consent is not stored for the PIN detour. Returning requires another explicit choice.
          await goto(Route.pinPrompt({ continue: page.url.pathname + page.url.search }));
          return;
        }
      }
      if (!current()) {
        return;
      }
      const authority = await updateICloudIdentityReuseAuthority({
        id: origin.connectionId,
        iCloudIdentityReuseAuthorityDto: choice,
      });
      if (!current()) {
        return;
      }
      const identityReuseAuthority: NonNullable<ICloudConnectionResponseDto['identityReuseAuthority']> = {
        ...authority,
        executionAvailable: false,
      };
      connections = connections.map((item) =>
        item.id === origin.connectionId ? { ...item, identityReuseAuthority } : item,
      );
      weeklyEnabled = authority.enabled;
      weeklyProtected = authority.includeProtected;
      notice = $t('frameleaf_icloud_weekly_unavailable');
    } catch (error_) {
      if (current()) {
        error = failure(error_);
      }
    } finally {
      if (weeklyMounted) {
        busy = false;
      }
    }
  };

  const refresh = () =>
    act(async () => {
      const response = await listICloudConnections();
      connections = response.connections;
      enabled = response.enabled;
      if (connections.every(({ id }) => id !== selectedId)) {
        select(connections[0]?.id ?? '');
        return;
      }
      await loadInventory();
    });

  /** Follow a running sync without a reload; the drafts being edited are left alone. */
  let polling = false;
  const poll = async () => {
    // a reply slower than the interval must not stack a second request behind it
    if (busy || polling) {
      return;
    }
    polling = true;
    try {
      const before = selected?.run;
      const response = await listICloudConnections();
      connections = response.connections;
      enabled = response.enabled;
      const after = connections.find(({ id }) => id === selectedId)?.run;
      if (isActiveRun(before) && !isActiveRun(after)) {
        void loadInventory();
      }
    } catch {
      // The next poll tries again; an explicit action reports its own failure.
    } finally {
      polling = false;
    }
  };

  $effect(() => {
    if (!enabled || !anyActive) {
      return;
    }
    const handle = setInterval(() => void poll(), 5000);
    return () => clearInterval(handle);
  });

  onMount(() => {
    if (selectedId) {
      void loadInventory();
    }
  });

  const addConnection = () =>
    act(async () => {
      const connection = await createICloudConnection({
        iCloudConnectionCreateDto: {
          label: $t('frameleaf_icloud_default_name', { values: { number: connections.length + 1 } }),
        },
      });
      connections = [...connections, connection];
      select(connection.id);
      notice = $t('frameleaf_icloud_notice_added');
    });

  const openAuth = () => {
    authError = '';
    signInAgain = false;
    clearSecrets();
    authOpen = true;
  };

  const authenticate = async (action: ICloudAuthDto['action']) => {
    const id = selectedId;
    const request: ICloudAuthDto =
      action === ICloudAuthAction.Login
        ? { action, appleId: appleId.trim(), password }
        : action === ICloudAuthAction.TwoFactor
          ? { action, code }
          : { action };
    // Sent once; nothing of it stays behind, whatever the answer.
    password = '';
    code = '';
    busy = true;
    authError = '';
    try {
      const connection = await authenticateICloudConnection({ id, iCloudAuthDto: request });
      accept(connection);
      signInAgain = false;
      const next = icloudAuthStep(connection);
      if (next === 'connected' && connection.state === 'connected') {
        appleId = '';
        authOpen = false;
        notice = $t('frameleaf_icloud_notice_connected');
      } else if (connection.lastError) {
        authError = $t(icloudErrorKey(connection.lastError));
      }
    } catch (error_) {
      authError = failure(error_);
    } finally {
      busy = false;
    }
  };

  const disconnect = () =>
    act(async () => {
      await disconnectICloudConnection({ id: selectedId });
      authOpen = false;
      clearSecrets();
      const response = await listICloudConnections();
      connections = response.connections;
      notice = $t('frameleaf_icloud_notice_disconnected');
    });

  const remove = () =>
    act(async () => {
      await removeICloudConnection({ id: selectedId });
      authOpen = false;
      clearSecrets();
      const response = await listICloudConnections();
      connections = response.connections;
      select(connections[0]?.id ?? '');
      notice = $t('frameleaf_icloud_notice_removed');
    });

  const persist = () =>
    act(async () => {
      if (!selected) {
        return;
      }
      const connection = await updateICloudConnection({
        id: selected.id,
        iCloudConnectionUpdateDto: icloudDraftUpdate(draft, selected, inventory),
      });
      accept(connection);
      draft = icloudDraft(connection);
      notice = $t('frameleaf_icloud_notice_saved');
    });

  const save = () => {
    if (!selected || problems.length > 0) {
      return;
    }
    void persist();
  };

  const NOTICES: Record<ICloudControlAction, Translations> = {
    [ICloudControlAction.Run]: 'frameleaf_icloud_notice_run',
    [ICloudControlAction.Pause]: 'frameleaf_icloud_notice_pause',
    [ICloudControlAction.Resume]: 'frameleaf_icloud_notice_resume',
    [ICloudControlAction.Cancel]: 'frameleaf_icloud_notice_cancel',
    [ICloudControlAction.Retry]: 'frameleaf_icloud_notice_retry',
    [ICloudControlAction.Rescan]: 'frameleaf_icloud_notice_rescan',
  };

  const control = (action: ICloudControlAction) =>
    act(async () => {
      accept(await controlICloudConnection({ id: selectedId, iCloudControlDto: { action } }));
      notice = $t(NOTICES[action]);
    });

  const openReview = () => {
    const url = new URL(page.url.href);
    url.searchParams.set('review', selectedId);
    return goto(url);
  };

  const updateDraft = (next: ICloudDraft) => {
    draft = next;
  };

  // Closing the sign-in dialog, however it closes, forgets what was typed into it.
  $effect(() => {
    if (authOpen) {
      return;
    }

    clearSecrets();
    signInAgain = false;
    authError = '';
  });
</script>

<div class="icloud">
  {#if error}
    <p role="alert" class="ic-message error">{error}</p>
  {/if}
  {#if notice}
    <div role="status" class="ic-message">
      <Icon icon={mdiCheckCircleOutline} size="1rem" aria-hidden={true} />
      <span>{notice}</span>
      <Button variant="quiet" label={$t('frameleaf_icloud_dismiss')} onclick={() => (notice = '')}>
        <Icon icon={mdiClose} size="1rem" aria-hidden={true} />
      </Button>
    </div>
  {/if}

  {#if !enabled}
    <div class="ic-empty" role="status">
      <Icon icon={mdiCloudOutline} size="2rem" aria-hidden={true} />
      <h3>{$t('frameleaf_icloud_disabled_title')}</h3>
      <p>{$t('frameleaf_icloud_disabled')}</p>
    </div>
  {:else if !selected}
    <div class="ic-empty">
      <Icon icon={mdiCloudOutline} size="2rem" aria-hidden={true} />
      <h3>{$t('frameleaf_icloud_empty_title')}</h3>
      <p>{$t('frameleaf_icloud_empty')}</p>
      <Button variant="primary" disabled={busy} onclick={() => void addConnection()}>
        {$t('frameleaf_icloud_add_connection')}
      </Button>
    </div>
  {:else}
    <div class="ic-toolbar">
      <label>
        {$t('frameleaf_icloud_connection')}
        <select value={selectedId} disabled={busy} onchange={(event) => select(event.currentTarget.value)}>
          {#each connections as connection (connection.id)}
            <option value={connection.id}>{connection.label}</option>
          {/each}
        </select>
      </label>
      <Button disabled={busy || connections.length >= ICLOUD_MAX_CONNECTIONS} onclick={() => void addConnection()}>
        {$t('frameleaf_icloud_add_connection')}
      </Button>
      <Button variant="quiet" disabled={busy} onclick={() => void refresh()}>{$t('frameleaf_icloud_refresh')}</Button>
    </div>

    <div class="ic-connection">
      <Icon icon={mdiCloudOutline} size="2rem" aria-hidden={true} />
      <div>
        <h2>{selected.label}</h2>
        <p>{subtitle}</p>
        {#if status}
          <span class="ic-badge {icloudStatusTone(status)}" role="status">{$t(icloudStatusKey(status))}</span>
        {/if}
      </div>
      <Button onclick={openAuth}>
        {signedIn ? $t('frameleaf_icloud_review_connection') : $t('frameleaf_icloud_connect_account')}
      </Button>
    </div>

    {#if selected.state === 'error' && selected.lastError}
      <p class="ic-message error" role="alert">{$t(icloudErrorKey(selected.lastError))}</p>
    {/if}

    {#if run}
      <section class="ic-run" aria-label={$t('frameleaf_icloud_run')}>
        <div class="ic-run-head">
          <strong>{status ? $t(icloudStatusKey(status)) : ''}</strong>
          {#if totals}
            <span>
              {$t(totals.found ? 'frameleaf_icloud_run_library_found' : 'frameleaf_icloud_run_library_here', {
                values: { done: totals.done, total: totals.total },
              })}
            </span>
          {:else if run.totalUnits}
            <span>
              {$t('frameleaf_icloud_run_counts', {
                values: { done: run.processedUnits, total: run.totalUnits },
              })}
            </span>
          {:else if isActiveRun(run)}
            <span>{$t('frameleaf_icloud_run_counting')}</span>
          {/if}
          <a href={Route.activity()}>{$t('frameleaf_icloud_open_activity')}</a>
        </div>
        {#if progress !== null}
          <div
            class="ic-bar"
            role="progressbar"
            aria-label={$t('frameleaf_icloud_run')}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={progress}
          >
            <span style:width="{progress}%"></span>
          </div>
        {/if}
        {#if totals}
          <p class="ic-run-totals">
            <Icon icon={mdiCloudOutline} size="1rem" aria-hidden={true} />
            {$t('frameleaf_icloud_library_totals', {
              values: { photos: totals.photos, videos: totals.videos, hidden: totals.hidden },
            })}
          </p>
        {/if}
        {#if run.errorCode && (run.retrying || run.status === MediaOperationStatus.Failed)}
          <p class="ic-run-note">{$t(icloudErrorKey(run.errorCode))}</p>
        {/if}
        {#if selected.nextRunAt && !isActiveRun(run)}
          <p class="ic-run-note">
            {$t('frameleaf_icloud_next_run', {
              values: {
                date: formatDateTime(
                  new Date(selected.nextRunAt),
                  {
                    year: 'numeric',
                    month: 'numeric',
                    day: 'numeric',
                    hour: 'numeric',
                    minute: 'numeric',
                    second: 'numeric',
                  },
                  $locale,
                ),
              },
            })}
          </p>
        {/if}
      </section>
    {/if}

    <div class="ic-work-grid">
      <section>
        <h3>{$t('frameleaf_icloud_photo_libraries')}</h3>
        {#if inventory && inventory.libraries.length > 0}
          {#each inventory.libraries as library (library.id)}
            <label class="ic-check">
              <input
                type="checkbox"
                checked={isLibrarySelected(draft, library.id)}
                disabled={busy || (!library.supported && !isLibrarySelected(draft, library.id))}
                onchange={() => updateDraft(toggleLibrary(draft, library.id, libraryIds))}
              />
              {libraryLabel(library)}
            </label>
          {/each}
          {#if problems.includes('libraries')}
            <p class="ic-problem">{$t('frameleaf_icloud_problem_libraries')}</p>
          {/if}
        {:else}
          <p class="ic-hint">{$t('frameleaf_icloud_libraries_pending')}</p>
        {/if}
        {#if inventory && !inventory.complete}
          <p class="ic-hint">{$t('frameleaf_icloud_inventory_partial')}</p>
        {/if}

        <h3>{$t('frameleaf_icloud_source_albums')}</h3>
        <p class="ic-hint">{$t('frameleaf_icloud_albums_hint')}</p>
        <label>
          {$t('frameleaf_icloud_find_albums')}
          <input type="search" bind:value={albumSearch} disabled={!inventory} />
        </label>
        <div class="ic-albums">
          {#each visibleAlbums as album (album.id)}
            <label class="ic-check">
              <input
                type="checkbox"
                checked={draft.albums.includes(album.id)}
                disabled={busy ||
                  (!draft.albums.includes(album.id) &&
                    (album.shared
                      ? album.shared === 'ended'
                      : !inventory?.libraries.find(({ id }) => id === album.libraryId)?.supported))}
                onchange={() => updateDraft(toggleAlbum(draft, album.id))}
              />
              <span>
                {album.name}
                {#if album.parentId}
                  <small>{inventory?.albums.find(({ id }) => id === album.parentId)?.name ?? ''}</small>
                {/if}
                {#if album.shared && album.shared !== 'ended'}
                  <span class="ic-shared-label">{$t('frameleaf_album_icloud_shared')}</span>
                {/if}
                {#if icloudSharedKey(album.shared)}
                  <small>{$t(icloudSharedKey(album.shared)!)}</small>
                {/if}
              </span>
            </label>
          {/each}
        </div>
        {#if (inventory?.albums.length ?? 0) > 200}
          <p class="ic-hint">{$t('frameleaf_icloud_albums_limit')}</p>
        {/if}

        <!-- FL-539: "What comes in" as switches, each saying what it does (prototype importing.jsx) -->
        <h3>{$t('frameleaf_icloud_what_comes_in')}</h3>
        <p class="ic-hint">{$t('frameleaf_icloud_what_comes_in_help')}</p>
        <Row label={$t('frameleaf_icloud_edited')} help={$t('frameleaf_icloud_edited_help')}>
          <Switch
            label={$t('frameleaf_icloud_edited')}
            checked={draft.includeEdits}
            held={busy}
            onChange={(value) => (draft.includeEdits = value)}
          />
        </Row>
        <p class="ic-hint">{$t('frameleaf_icloud_hidden_always_locked')}</p>
        <p class="ic-hint">{$t('frameleaf_icloud_external_managed')}</p>
      </section>

      <section>
        <h3>{$t('frameleaf_icloud_weekly_title')}</h3>
        <label class="ic-check">
          <input type="checkbox" bind:checked={weeklyEnabled} disabled={busy} />
          {$t('frameleaf_icloud_weekly_consent')}
        </label>
        <label class="ic-check">
          <input type="checkbox" bind:checked={weeklyProtected} disabled={busy || !weeklyEnabled} />
          {$t('frameleaf_icloud_weekly_protected')}
        </label>
        <p class="ic-hint">{$t('frameleaf_icloud_weekly_scope')}</p>
        <p class="ic-hint">{$t('frameleaf_icloud_weekly_unavailable')}</p>
        <Button disabled={busy} onclick={saveWeeklyAuthority}>{$t('frameleaf_icloud_weekly_save')}</Button>
      </section>

      <section>
        <h3>{$t('frameleaf_icloud_sync_limits')}</h3>
        <label>
          {$t('frameleaf_icloud_connection_name')}
          <input bind:value={draft.label} maxlength={100} disabled={busy} aria-invalid={problems.includes('label')} />
        </label>
        <!-- FL-539: "By itself" checks in the overnight run (FL-518); "Only when I ask" waits for Check now -->
        <Row
          label={$t('frameleaf_icloud_check_when')}
          help={draft.automatic ? $t('frameleaf_icloud_check_auto_help') : $t('frameleaf_icloud_check_manual_help')}
        >
          <SegmentedControl
            label={$t('frameleaf_icloud_check_when')}
            value={draft.automatic ? 'auto' : 'manual'}
            disabled={busy}
            options={[
              { value: 'auto', label: $t('frameleaf_icloud_check_auto') },
              { value: 'manual', label: $t('frameleaf_icloud_check_manual') },
            ]}
            onChange={(value) => (draft.automatic = value === 'auto')}
          />
        </Row>
        {#if draft.automatic}
          <Row label={$t('frameleaf_icloud_overnight')} help={$t('frameleaf_icloud_overnight_help')}>
            <Button onclick={() => goto(commandCenterUrl('processing', 'nightly-tasks'))}>
              {$t('frameleaf_icloud_overnight_open')}<Icon icon={mdiChevronRight} size="1em" aria-hidden />
            </Button>
          </Row>
        {/if}
        <Advanced summary={$t('frameleaf_icloud_download_limits')}>
          <Row label={$t('frameleaf_icloud_concurrency')} help={$t('frameleaf_icloud_at_once_help')}>
            <input
              class="ic-amount"
              type="number"
              aria-label={$t('frameleaf_icloud_concurrency')}
              min={1}
              max={ICLOUD_MAX_CONCURRENCY}
              step={1}
              value={draft.concurrency}
              oninput={(event) => (draft.concurrency = event.currentTarget.value)}
              disabled={busy}
              aria-invalid={problems.includes('concurrency')}
            />
          </Row>
          <Row
            label={$t('frameleaf_icloud_staging')}
            help={$t('frameleaf_icloud_staging_help', { values: { size: draft.stagingGb } })}
          >
            <input
              class="ic-amount"
              type="number"
              aria-label={$t('frameleaf_icloud_staging')}
              min={1024 ** 2 / GB}
              max={Number.MAX_SAFE_INTEGER / GB}
              step="any"
              value={draft.stagingGb}
              oninput={(event) => (draft.stagingGb = event.currentTarget.value)}
              disabled={busy}
              aria-invalid={problems.includes('staging')}
            />
          </Row>
          <p class="ic-hint">{$t('frameleaf_icloud_limits_hint')}</p>
        </Advanced>
      </section>
    </div>

    <div class="ic-toolbar">
      <Button variant="primary" disabled={busy || problems.length > 0} onclick={save}>
        {$t('frameleaf_icloud_save')}
      </Button>
      <Button disabled={busy || !controls?.syncNow} onclick={() => void control(ICloudControlAction.Run)}>
        {$t('frameleaf_icloud_sync_now')}
      </Button>
      {#if controls?.resume}
        <Button disabled={busy} onclick={() => void control(ICloudControlAction.Resume)}>
          {$t('frameleaf_icloud_resume')}
        </Button>
      {:else}
        <Button disabled={busy || !controls?.pause} onclick={() => void control(ICloudControlAction.Pause)}>
          {$t('frameleaf_icloud_pause')}
        </Button>
      {/if}
      <Button disabled={busy || !controls?.cancel} onclick={() => void control(ICloudControlAction.Cancel)}>
        {$t('frameleaf_icloud_cancel')}
      </Button>
      <Button disabled={busy || !controls?.retry} onclick={() => void control(ICloudControlAction.Retry)}>
        {$t('frameleaf_icloud_retry')}
      </Button>
      <Button disabled={busy || !controls?.rescan} onclick={() => void control(ICloudControlAction.Rescan)}>
        {$t('frameleaf_icloud_rescan')}
      </Button>
    </div>

    <section class="ic-result-panel" aria-labelledby="ic-reconciliation">
      <h3 id="ic-reconciliation">{$t('frameleaf_icloud_reconciliation')}</h3>
      <p>
        {$t('frameleaf_icloud_summary', {
          values: {
            imported: summary.imported,
            matched: summary.matched,
            review: summary.review,
            skipped: summary.skipped,
          },
        })}
      </p>
      {#if summary.repaired > 0 || summary.failed > 0 || summary.sourceRemoved > 0}
        <p class="ic-hint">
          {$t('frameleaf_icloud_summary_more', {
            values: { repaired: summary.repaired, failed: summary.failed, removed: summary.sourceRemoved },
          })}
        </p>
      {/if}
      {#if summary.review > 0}
        <div class="ic-result-row">
          <span><strong>{$t('frameleaf_icloud_review_waiting', { values: { count: summary.review } })}</strong></span>
          <span>{$t('frameleaf_icloud_review_waiting_help')}</span>
          <Button variant="primary" onclick={() => void openReview()}>{$t('frameleaf_icloud_review_cta')}</Button>
        </div>
      {/if}
      {#each otherFindings as item (item.resourceId)}
        <div class="ic-result-row">
          <span>{item.fileName ?? $t('frameleaf_icloud_untitled')}</span>
          <span>{$t(icloudReviewReasonKey(item))}</span>
          {#if item.assetId}
            <a href={Route.viewAsset({ id: item.assetId })}>{$t('frameleaf_icloud_open_photo')}</a>
          {/if}
        </div>
      {/each}
      {#each inventory?.recent ?? [] as receipt (receipt.resourceId)}
        <div class="ic-result-row">
          <span>{receipt.fileName}</span>
          <span>{$t(icloudOutcomeKey(receipt.outcome))}</span>
          <a href={Route.viewAsset({ id: receipt.assetId })}>{$t('frameleaf_icloud_open_photo')}</a>
        </div>
      {/each}
      {#if inventory && summary.review === 0 && otherFindings.length === 0 && (inventory.recent?.length ?? 0) === 0}
        <p class="ic-hint">{$t('frameleaf_icloud_reconciliation_empty')}</p>
      {/if}
      {#if authManager.user.isAdmin && summary.repaired > 0}
        <p class="ic-links">
          <a href={Route.missingMediaUtility({ status: MediaHealthStatus.Resolved })}>
            {$t('frameleaf_icloud_resolved_missing')}
          </a>
          <a href={Route.corruptMediaUtility({ status: MediaHealthStatus.Resolved })}>
            {$t('frameleaf_icloud_resolved_corrupt')}
          </a>
        </p>
      {/if}
      <p class="ic-policy">{$t('frameleaf_icloud_policy')}</p>
    </section>
  {/if}
</div>

<Dialog title={$t('frameleaf_icloud_auth_title')} closeLabel={$t('cancel')} bind:open={authOpen}>
  {#if selected}
    <div class="ic-dialog">
      <p>{selected.label}{status ? ` · ${$t(icloudStatusKey(status))}` : ''}</p>
      {#if authError}
        <p role="alert" class="ic-message error">{authError}</p>
      {/if}
      {#if step === 'code'}
        <form
          autocomplete="off"
          onsubmit={(event) => {
            event.preventDefault();
            if (/^\d{6}$/.test(code)) {
              void authenticate(ICloudAuthAction.TwoFactor);
            }
          }}
        >
          <label>
            {$t('frameleaf_icloud_code')}
            <input
              bind:value={code}
              autocomplete="off"
              inputmode="numeric"
              pattern={'[0-9]{6}'}
              maxlength={6}
              required
              disabled={busy}
            />
          </label>
          <p class="ic-hint">{$t('frameleaf_icloud_code_hint')}</p>
          <div class="ic-dialog-actions">
            <Button variant="quiet" onclick={() => (signInAgain = true)}>{$t('frameleaf_icloud_start_over')}</Button>
            <Button onclick={() => (authOpen = false)}>{$t('cancel')}</Button>
            <Button type="submit" variant="primary" disabled={busy || !/^\d{6}$/.test(code)}>
              {$t('frameleaf_icloud_verify')}
            </Button>
          </div>
        </form>
      {:else if step === 'approval'}
        <p>{$t('frameleaf_icloud_approval_notice')}</p>
        <div class="ic-dialog-actions">
          <Button variant="quiet" onclick={() => (signInAgain = true)}>{$t('frameleaf_icloud_start_over')}</Button>
          <Button onclick={() => (authOpen = false)}>{$t('cancel')}</Button>
          <Button variant="primary" disabled={busy} onclick={() => void authenticate(ICloudAuthAction.DeviceApproval)}>
            {$t('frameleaf_icloud_check_approval')}
          </Button>
        </div>
      {:else if step === 'connected'}
        <p>{$t('frameleaf_icloud_disconnect_notice')}</p>
        <div class="ic-dialog-actions">
          <Button onclick={() => (authOpen = false)}>{$t('cancel')}</Button>
          <Button disabled={busy} onclick={() => void authenticate(ICloudAuthAction.Validate)}>
            {$t('frameleaf_icloud_check_session')}
          </Button>
          <Button disabled={busy} onclick={() => void disconnect()}>{$t('frameleaf_icloud_disconnect')}</Button>
        </div>
      {:else}
        <form
          autocomplete="off"
          onsubmit={(event) => {
            event.preventDefault();
            if (appleId.trim() && password) {
              void authenticate(ICloudAuthAction.Login);
            }
          }}
        >
          <p>{$t('frameleaf_icloud_sign_in_notice')}</p>
          <p class="ic-hint">{$t('frameleaf_icloud_adp_notice')}</p>
          <label>
            {$t('frameleaf_icloud_apple_id')}
            <input type="email" bind:value={appleId} autocomplete="off" required disabled={busy} />
          </label>
          <label>
            {$t('frameleaf_icloud_password')}
            <input type="password" bind:value={password} autocomplete="off" required disabled={busy} />
          </label>
          <div class="ic-dialog-actions">
            {#if selected.state === 'disconnected'}
              <Button disabled={busy} onclick={() => void remove()}>{$t('frameleaf_icloud_remove')}</Button>
            {:else if selected.authenticated}
              {#if selected.state === 'error'}
                <Button disabled={busy} onclick={() => void authenticate(ICloudAuthAction.Validate)}>
                  {$t('frameleaf_icloud_check_session')}
                </Button>
              {/if}
              <Button disabled={busy} onclick={() => void disconnect()}>{$t('frameleaf_icloud_disconnect')}</Button>
            {/if}
            <Button onclick={() => (authOpen = false)}>{$t('cancel')}</Button>
            <Button type="submit" variant="primary" disabled={busy || !appleId.trim() || !password}>
              {$t('frameleaf_icloud_connect_account')}
            </Button>
          </div>
        </form>
      {/if}
    </div>
  {/if}
</Dialog>

<style>
  .icloud {
    min-width: 0;
    color: var(--fl-text);
    font-size: var(--fl-font-small);
  }
  .ic-toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: end;
    gap: var(--fl-space-3);
    padding: var(--fl-space-4) 0;
  }
  .ic-toolbar > label {
    flex: 1;
    min-width: 140px;
    max-width: 280px;
  }
  label {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-2);
    font-size: var(--fl-font-micro);
    color: var(--fl-muted);
  }
  input:not([type='checkbox']),
  select {
    width: 100%;
    padding: var(--fl-space-3);
    font-size: var(--fl-font-small);
    color: var(--fl-text);
    background: var(--fl-panel);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
  }
  input[aria-invalid='true'] {
    border-color: var(--fl-danger);
  }
  input[type='checkbox'] {
    flex-shrink: 0;
    width: 15px;
    height: 15px;
    margin: 0;
    accent-color: var(--fl-accent);
  }
  .ic-check {
    flex-direction: row;
    align-items: center;
    gap: var(--fl-space-3);
    margin: var(--fl-space-2) 0;
    font-size: var(--fl-font-small);
    color: var(--fl-text);
  }
  .ic-check small {
    display: block;
    font-size: var(--fl-font-micro);
    color: var(--fl-muted);
  }
  .ic-message {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    margin: 0 0 var(--fl-space-3);
    padding: var(--fl-space-3) var(--fl-space-4);
    background: var(--fl-panel);
    border-inline-start: 2px solid var(--fl-accent);
  }
  .ic-message > span {
    flex: 1;
  }
  .ic-message.error {
    border-color: var(--fl-warning);
  }
  .ic-empty {
    padding: var(--fl-space-12) var(--fl-space-5);
    text-align: center;
    color: var(--fl-muted);
  }
  .ic-empty h3 {
    margin: var(--fl-space-4) 0 var(--fl-space-2);
    color: var(--fl-text);
  }
  .ic-empty p {
    margin-bottom: var(--fl-space-4);
  }
  .ic-connection {
    display: flex;
    align-items: center;
    gap: var(--fl-space-5);
    margin-bottom: var(--fl-space-6);
    padding: var(--fl-space-5) 0;
    border-block: 1px solid var(--fl-border);
  }
  .ic-connection > div {
    flex: 1;
    min-width: 0;
  }
  .ic-connection h2 {
    font-size: 1.125rem;
    font-weight: 550;
  }
  .ic-connection p {
    margin: var(--fl-space-2) 0 var(--fl-space-3);
    color: var(--fl-muted);
  }
  .ic-connection > :global(svg) {
    color: var(--fl-muted);
  }
  .ic-badge {
    display: inline-flex;
    padding: var(--fl-space-2);
    font-size: var(--fl-font-micro);
    color: var(--fl-accent);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-xs);
  }
  .ic-badge.warning {
    color: var(--fl-warning-text);
  }
  .ic-badge.danger {
    color: var(--fl-danger-text);
  }
  .ic-badge.neutral {
    color: var(--fl-muted);
  }
  .ic-badge.info {
    color: var(--fl-blue-text);
  }
  .ic-badge.success {
    color: var(--fl-teal-text);
  }
  .ic-run {
    margin-bottom: var(--fl-space-6);
  }
  .ic-run-head {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: var(--fl-space-2) var(--fl-space-4);
    margin-bottom: var(--fl-space-3);
  }
  .ic-run-head > span {
    flex: 1;
    color: var(--fl-muted);
  }
  .ic-run-head a,
  .ic-result-row a,
  .ic-links a {
    color: var(--fl-accent);
    text-decoration: underline;
  }
  .ic-bar {
    height: 4px;
    overflow: hidden;
    background: var(--fl-raised);
    border-radius: var(--fl-radius-pill);
  }
  .ic-bar > span {
    display: block;
    height: 100%;
    background: var(--fl-accent);
    transition: width var(--fl-motion) var(--fl-ease);
  }
  .ic-run-totals {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
    margin-top: var(--fl-space-4);
    font-size: var(--fl-font-small);
    color: var(--fl-muted);
  }
  .ic-run-note {
    margin-top: var(--fl-space-2);
    font-size: var(--fl-font-micro);
    color: var(--fl-muted);
  }
  .ic-work-grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: var(--fl-space-5);
  }
  .ic-work-grid > section {
    min-width: 0;
    padding: var(--fl-space-6);
    background: var(--fl-panel);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
  }
  .ic-work-grid h3 {
    margin: var(--fl-space-5) 0 var(--fl-space-2);
    font-size: var(--fl-font-small);
    font-weight: 600;
  }
  .ic-work-grid h3:first-child {
    margin-top: 0;
  }
  .ic-work-grid > section > label {
    margin: var(--fl-space-4) 0;
  }
  .ic-shared-label {
    margin-inline-start: var(--fl-space-2);
    padding: 0 var(--fl-space-2);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-xs);
    color: var(--fl-muted);
    font-size: var(--fl-font-micro);
    font-weight: 500;
    line-height: 18px;
  }
  .ic-albums {
    max-height: 16rem;
    overflow-y: auto;
  }
  .ic-hint {
    margin: var(--fl-space-2) 0;
    font-size: var(--fl-font-micro);
    line-height: 1.6;
    color: var(--fl-muted);
  }
  .ic-problem {
    margin: var(--fl-space-2) 0;
    font-size: var(--fl-font-micro);
    color: var(--fl-danger-text);
  }
  .ic-result-panel {
    margin: var(--fl-space-5) 0;
    padding: var(--fl-space-6);
    background: var(--fl-panel);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
  }
  .ic-result-panel h3 {
    margin-bottom: var(--fl-space-2);
    font-weight: 600;
  }
  .ic-result-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-4);
    padding: var(--fl-space-4) 0;
    border-top: 1px solid var(--fl-border);
  }
  .ic-result-row > span:first-child {
    overflow-wrap: anywhere;
  }
  .ic-result-row > span:nth-child(2) {
    flex: 1;
    font-size: var(--fl-font-micro);
    color: var(--fl-muted);
  }
  .ic-links {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-4);
    margin-top: var(--fl-space-3);
    font-size: var(--fl-font-micro);
  }
  .ic-policy {
    margin: var(--fl-space-4) 0 0;
    padding: var(--fl-space-4);
    font-size: var(--fl-font-micro);
    line-height: 1.7;
    color: var(--fl-muted);
    background: var(--fl-canvas);
    border-inline-start: 2px solid var(--fl-muted);
  }
  .ic-dialog {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-4);
    min-width: min(28rem, 100%);
  }
  .ic-dialog form {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-4);
  }
  .ic-dialog-actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: var(--fl-space-2);
  }
  @media (max-width: 700px) {
    .ic-work-grid {
      grid-template-columns: 1fr;
    }
    .ic-work-grid > section {
      padding: var(--fl-space-5);
    }
    .ic-toolbar > label {
      max-width: none;
    }
    .ic-connection {
      flex-wrap: wrap;
    }
  }
</style>
