<script lang="ts">
  import { formatDateTime } from '$lib/frameleaf/date-format';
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
  import DriveEmpty from '$lib/components/frameleaf/settings/imports/drives/DriveEmpty.svelte';
  import Advanced from '$lib/components/frameleaf/settings/kit/Advanced.svelte';
  import KitPage from '$lib/components/frameleaf/settings/kit/KitPage.svelte';
  import Row from '$lib/components/frameleaf/settings/kit/Row.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import Switch from '$lib/components/frameleaf/settings/kit/Switch.svelte';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import {
    GB,
    ICLOUD_MAX_BANDWIDTH_MBPS,
    ICLOUD_MAX_CONCURRENCY,
    ICLOUD_MAX_CONNECTIONS,
    ICLOUD_MAX_FILE_SIZE_MB,
    formatTransferBytes,
    formatTransferEta,
    formatTransferRate,
    icloudAccountLocked,
    icloudAuthStep,
    icloudBlankDraft,
    icloudDraft,
    icloudDraftProblems,
    icloudDraftUpdate,
    icloudErrorKey,
    icloudLibraryTotals,
    icloudOutcomeKey,
    icloudRemovable,
    icloudReviewReasonKey,
    icloudRunControls,
    icloudRunProgress,
    icloudSharedKey,
    icloudStatus,
    icloudStatusKey,
    icloudStatusTone,
    icloudSummary,
    icloudTransferPercent,
    isActiveRun,
    isLibrarySelected,
    toggleAlbum,
    toggleLibrary,
    type ICloudDraft,
    type ICloudDraftProblem,
  } from '$lib/frameleaf/icloud-sync';
  import { localHttpsPage } from '$lib/frameleaf/local-https';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { serverConfigManager } from '$lib/managers/server-config-manager.svelte';
  import { Route } from '$lib/route';
  import { getServerErrorMessage } from '$lib/utils/handle-error';
  import {
    ICloudAuthAction,
    ICloudControlAction,
    ICloudMediaTypesFilter,
    ICloudQuietHoursMode,
    ICloudSyncOrder,
    ICloudLibraryArea,
    ICloudQueueItemStatus,
    ICloudReviewKind,
    MediaHealthStatus,
    MediaOperationStatus,
    authenticateICloudConnection,
    controlICloudConnection,
    createICloudConnection,
    disconnectICloudConnection,
    getICloudBridgeStats,
    getICloudInventory,
    listICloudConnections,
    listICloudQueueItems,
    removeICloudConnection,
    retryICloudQueueItem,
    skipICloudQueueItem,
    updateICloudConnection,
    type ICloudAuthDto,
    type ICloudBridgeStatsResponseDto,
    type ICloudConnectionResponseDto,
    type ICloudConnectionsResponseDto,
    type ICloudInventoryResponseDto,
    type ICloudQueueItemsResponseDto,
    type ICloudTwoFactorPhoneDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiCheckCircleOutline, mdiChevronRight, mdiClose, mdiCloudOutline } from '@mdi/js';
  import { onMount } from 'svelte';
  import { guardUnsavedChanges } from '$lib/components/frameleaf/settings/unsaved-guard.svelte';
  import type { Translations } from 'svelte-i18n';
  import { t } from '$lib/frameleaf/american';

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
  let filtersOpen = $state(false);
  let limitsOpen = $state(false);
  /** Monotonic mutation counter so in-flight 5s polls never overwrite fresher auth/save/control responses. */
  let mutationEpoch = 0;
  /** Monotonic inventory load counter so overlapping reloads for the same connection never apply stale responses. */
  let inventoryEpoch = 0;
  let destroyed = false;

  // Secrets: this component's memory only, for the one request that sends them.
  let appleId = $state('');
  let password = $state('');
  let code = $state('');
  let authOpen = $state(false);
  let authError = $state('');
  // FL-2371: this page at the server's secure home address, when it is open at the plain one
  const securePage = (() => {
    try {
      return localHttpsPage(serverConfigManager.value.frameleaf.localHttps, location);
    } catch {
      // the server's public settings are not loaded: nothing to offer
      return null;
    }
  })();
  /** Start the sign-in again from a verification or approval step. */
  let signInAgain = $state(false);
  /** The owner says they unlocked an account Apple had locked; only then is another sign-in sent. */
  let unlocked = $state(false);
  /** Transient masked trusted phone numbers returned for SMS 2FA fallback; never persisted. */
  let smsPhones = $state<ICloudTwoFactorPhoneDto[]>([]);
  let smsPhoneId = $state<number | null>(null);
  let smsSent = $state(false);
  let smsUnavailable = $state(false);
  const selectedSmsPhone = $derived(smsPhones.find((phone) => phone.id === smsPhoneId) ?? smsPhones[0]);
  let bridgeStats = $state<ICloudBridgeStatsResponseDto>();
  let bridgeStatsLoading = $state(false);
  let bridgeStatsLoaded = $state(false);
  let diagnosticsOpen = $state(false);
  let queueItems = $state<ICloudQueueItemsResponseDto>();
  let queueStatusFilter = $state<ICloudQueueItemStatus | ''>('');
  let queueLoading = $state(false);
  let queueLoadedFor = $state('');
  let queueOpen = $state(false);

  const selected = $derived(connections.find(({ id }) => id === selectedId));
  const savedDraft = $derived(selected ? icloudDraft(selected) : icloudBlankDraft());
  const unsaved = $derived(
    JSON.stringify(draft) !== JSON.stringify(savedDraft) ||
      appleId.trim() !== '' ||
      password.length > 0 ||
      code.trim() !== '',
  );
  guardUnsavedChanges(() => unsaved, {
    onDiscard: () => {
      draft = selected ? icloudDraft(selected) : icloudBlankDraft();
      clearSecrets();
    },
  });
  const status = $derived(selected ? icloudStatus(selected) : undefined);
  const controls = $derived(selected ? icloudRunControls(selected) : undefined);
  const step = $derived(selected ? (signInAgain ? 'sign-in' : icloudAuthStep(selected)) : 'sign-in');
  const locked = $derived(!!selected && icloudAccountLocked(selected));
  const signedIn = $derived(
    !!selected && selected.authenticated && ['connected', 'paused', 'error'].includes(selected.state),
  );
  const run = $derived(selected?.run ?? null);
  const totals = $derived(icloudLibraryTotals(selected?.counts ?? {}, run));
  const progress = $derived(icloudRunProgress(run, totals));
  const problems = $derived(icloudDraftProblems(draft));
  const problemMessage = (problem: ICloudDraftProblem): string => {
    switch (problem) {
      case 'label': {
        return $t('frameleaf_icloud_problem_label');
      }
      case 'libraries': {
        return $t('frameleaf_icloud_problem_libraries');
      }
      case 'interval': {
        return $t('frameleaf_icloud_problem_interval');
      }
      case 'concurrency': {
        return $t('frameleaf_icloud_problem_concurrency', { values: { max: ICLOUD_MAX_CONCURRENCY } });
      }
      case 'staging': {
        return $t('frameleaf_icloud_problem_staging');
      }
      case 'bandwidth': {
        return $t('frameleaf_icloud_problem_bandwidth', { values: { max: ICLOUD_MAX_BANDWIDTH_MBPS } });
      }
      case 'dateRange': {
        return $t('frameleaf_icloud_error_invalid_date_range');
      }
      case 'maxFileSize': {
        return $t('frameleaf_icloud_problem_max_file_size', { values: { max: ICLOUD_MAX_FILE_SIZE_MB } });
      }
      case 'quietHours': {
        return $t('frameleaf_icloud_problem_quiet_hours', { values: { max: ICLOUD_MAX_BANDWIDTH_MBPS } });
      }
    }
  };
  const hiddenProblems = $derived(
    problems.filter(
      (problem) =>
        problem === 'interval' ||
        (!filtersOpen && ['dateRange', 'maxFileSize', 'quietHours'].includes(problem)) ||
        (!limitsOpen && ['concurrency', 'staging', 'bandwidth'].includes(problem)),
    ),
  );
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

  const resetSmsState = () => {
    smsPhones = [];
    smsPhoneId = null;
    smsSent = false;
    smsUnavailable = false;
  };

  const act = async (action: () => Promise<void>) => {
    mutationEpoch += 1;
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
    const wasActive = connection.id === selectedId && isActiveRun(selected?.run);
    connections = connections.some(({ id }) => id === connection.id)
      ? connections.map((item) => (item.id === connection.id ? connection : item))
      : [...connections, connection];
    if (wasActive && !isActiveRun(connection.run)) {
      void loadInventory();
    }
  };

  const loadInventory = async () => {
    const id = selectedId;
    if (!id) {
      return;
    }
    const epoch = ++inventoryEpoch;
    try {
      const loaded = await getICloudInventory({ id });
      if (!destroyed && id === selectedId && epoch === inventoryEpoch) {
        inventory = loaded;
      }
    } catch (error_) {
      if (!destroyed && id === selectedId && epoch === inventoryEpoch) {
        error = failure(error_);
      }
    }
  };

  const loadBridgeStats = async () => {
    bridgeStatsLoaded = true;
    bridgeStatsLoading = true;
    try {
      bridgeStats = await getICloudBridgeStats();
    } catch (error_) {
      error = failure(error_);
    } finally {
      bridgeStatsLoading = false;
    }
  };

  const loadQueueItems = async (status: ICloudQueueItemStatus | '' = queueStatusFilter) => {
    const id = selectedId;
    if (!id) {
      return;
    }
    queueLoadedFor = id;
    queueLoading = true;
    try {
      const loaded = await listICloudQueueItems({ id, ...(status && { status }), page: 1, size: 25 });
      if (id === selectedId) {
        queueItems = loaded;
      }
    } catch (error_) {
      if (id === selectedId) {
        error = failure(error_);
      }
    } finally {
      queueLoading = false;
    }
  };

  $effect(() => {
    if (queueOpen && selectedId && queueLoadedFor !== selectedId && !queueLoading) {
      void loadQueueItems();
    }
  });

  $effect(() => {
    if (diagnosticsOpen && authManager.user.isAdmin && !bridgeStatsLoaded && !bridgeStatsLoading) {
      void loadBridgeStats();
    }
  });

  const queueStatusLabel = (itemStatus: ICloudQueueItemStatus): Translations => {
    switch (itemStatus) {
      case ICloudQueueItemStatus.Failed: {
        return 'frameleaf_icloud_queue_status_failed';
      }
      case ICloudQueueItemStatus.Retry: {
        return 'frameleaf_icloud_queue_status_retry';
      }
      case ICloudQueueItemStatus.Unsupported: {
        return 'frameleaf_icloud_queue_status_skipped';
      }
      case ICloudQueueItemStatus.Pending: {
        return 'frameleaf_icloud_queue_status_pending';
      }
      default: {
        return 'frameleaf_icloud_queue_status_all';
      }
    }
  };

  const retryItem = (itemId: string) =>
    act(async () => {
      if (!selected) {
        return;
      }
      await retryICloudQueueItem({ id: selected.id, itemId });
      await Promise.all([refresh(), loadQueueItems()]);
    });

  const skipItem = (itemId: string) =>
    act(async () => {
      if (!selected) {
        return;
      }
      await skipICloudQueueItem({ id: selected.id, itemId });
      await Promise.all([refresh(), loadQueueItems()]);
    });

  const select = (id: string) => {
    const connection = connections.find((item) => item.id === id);
    selectedId = connection?.id ?? '';
    draft = connection ? icloudDraft(connection) : icloudBlankDraft();
    inventory = undefined;
    queueItems = undefined;
    queueLoadedFor = '';
    queueStatusFilter = '';
    queueOpen = false;
    albumSearch = '';
    authOpen = false;
    signInAgain = false;
    unlocked = false;
    authError = '';
    resetSmsState();
    clearSecrets();
    void loadInventory();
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
    if (busy || polling || destroyed) {
      return;
    }
    const epoch = mutationEpoch;
    polling = true;
    try {
      const response = await listICloudConnections();
      if (epoch !== mutationEpoch || busy || destroyed) {
        return;
      }
      const wasActive = isActiveRun(selected?.run);
      connections = response.connections;
      enabled = response.enabled;
      const after = connections.find(({ id }) => id === selectedId)?.run;
      if (wasActive && !isActiveRun(after)) {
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
    return () => {
      destroyed = true;
    };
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
    unlocked = false;
    resetSmsState();
    clearSecrets();
    authOpen = true;
  };

  const authenticate = async (action: ICloudAuthDto['action']) => {
    const id = selectedId;
    const chosenPhone = selectedSmsPhone;
    let request: ICloudAuthDto;
    switch (action) {
      case ICloudAuthAction.Login: {
        request = { action, appleId: appleId.trim(), password, ...(locked && unlocked && { accountUnlocked: true }) };
        break;
      }
      case ICloudAuthAction.TwoFactor: {
        request = { action, code };
        break;
      }
      case ICloudAuthAction.SmsRequest: {
        if (!chosenPhone) {
          return;
        }
        request = { action, phoneId: chosenPhone.id, mode: chosenPhone.mode };
        break;
      }
      case ICloudAuthAction.SmsVerify: {
        if (!chosenPhone) {
          return;
        }
        request = { action, code, phoneId: chosenPhone.id, mode: chosenPhone.mode };
        break;
      }
      default: {
        request = { action };
      }
    }
    // Sent once; nothing of it stays behind, whatever the answer.
    password = '';
    code = '';
    mutationEpoch += 1;
    busy = true;
    authError = '';
    try {
      const connection = await authenticateICloudConnection({ id, iCloudAuthDto: request });
      accept(connection);
      signInAgain = false;
      unlocked = false;
      if (action === ICloudAuthAction.SmsOptions) {
        const phones = connection.twoFactorPhones ?? [];
        smsPhones = phones;
        smsPhoneId = phones[0]?.id ?? null;
        smsSent = false;
        smsUnavailable = phones.length === 0;
      } else if (action === ICloudAuthAction.SmsRequest && !connection.lastError) {
        smsSent = true;
      }
      const next = icloudAuthStep(connection);
      if (next === 'connected' && connection.state === 'connected') {
        appleId = '';
        resetSmsState();
        authOpen = false;
        notice = $t('frameleaf_icloud_notice_connected');
      } else if (connection.lastError && !icloudAccountLocked(connection)) {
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
    resetSmsState();
    signInAgain = false;
    unlocked = false;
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
    <KitPage>
      <Section title={$t('frameleaf_icloud_connection')}>
        <div role="status">
          <DriveEmpty
            icon={mdiCloudOutline}
            title={$t('frameleaf_icloud_disabled_title')}
            body={$t('frameleaf_icloud_disabled')}
          />
        </div>
      </Section>
    </KitPage>
  {:else if !selected}
    <!-- FL-2125: the same empty state as the other import pages, icon over its text and button -->
    <KitPage>
      <Section title={$t('frameleaf_icloud_connection')}>
        <DriveEmpty
          icon={mdiCloudOutline}
          title={$t('frameleaf_icloud_empty_title')}
          body={$t('frameleaf_icloud_empty')}
        >
          {#snippet actions()}
            <Button variant="primary" disabled={busy} onclick={() => void addConnection()}>
              {$t('frameleaf_icloud_add_connection')}
            </Button>
          {/snippet}
        </DriveEmpty>
      </Section>
    </KitPage>
  {:else}
    {#if hiddenProblems.length > 0}
      <div class="ic-save-problems" role="alert">
        {#each hiddenProblems as problem (problem)}
          <p class="ic-problem">{problemMessage(problem)}</p>
        {/each}
      </div>
    {/if}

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

    {#if (selected.state === 'error' || locked) && selected.lastError}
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
        {#if isActiveRun(run) && ((run.totalBytesPerSec ?? 0) > 0 || (run.etaSeconds ?? 0) > 0)}
          <p class="ic-run-totals">
            {#if (run.totalBytesPerSec ?? 0) > 0 && run.etaSeconds}
              {$t('frameleaf_icloud_run_rate_eta', {
                values: {
                  rate: formatTransferRate(run.totalBytesPerSec ?? 0),
                  eta: formatTransferEta(run.etaSeconds),
                },
              })}
            {:else if (run.totalBytesPerSec ?? 0) > 0}
              {$t('frameleaf_icloud_run_rate', {
                values: { rate: formatTransferRate(run.totalBytesPerSec ?? 0) },
              })}
            {:else if run.etaSeconds}
              {$t('frameleaf_icloud_run_eta', {
                values: { eta: formatTransferEta(run.etaSeconds) },
              })}
            {/if}
          </p>
        {/if}
        {#if isActiveRun(run) && (run.activeTransfers?.length ?? 0) > 0}
          <div class="ic-transfers" aria-label={$t('frameleaf_icloud_active_transfers')}>
            {#each run.activeTransfers ?? [] as transfer, index (`${transfer.fileName ?? 'file'}-${index}`)}
              {@const percent = icloudTransferPercent(transfer)}
              <div class="ic-transfer">
                <div class="ic-transfer-head">
                  <span class="ic-transfer-name">{transfer.fileName ?? $t('frameleaf_icloud_untitled')}</span>
                  <span class="ic-transfer-meta">
                    {#if transfer.bytesPerSec > 0 && transfer.etaSeconds}
                      {$t('frameleaf_icloud_transfer_progress_rate_eta', {
                        values: {
                          received: formatTransferBytes(transfer.bytesReceived),
                          total: formatTransferBytes(transfer.expectedSize),
                          rate: formatTransferRate(transfer.bytesPerSec),
                          eta: formatTransferEta(transfer.etaSeconds),
                        },
                      })}
                    {:else if transfer.bytesPerSec > 0}
                      {$t('frameleaf_icloud_transfer_progress_rate', {
                        values: {
                          received: formatTransferBytes(transfer.bytesReceived),
                          total: formatTransferBytes(transfer.expectedSize),
                          rate: formatTransferRate(transfer.bytesPerSec),
                        },
                      })}
                    {:else}
                      {$t('frameleaf_icloud_transfer_progress', {
                        values: {
                          received: formatTransferBytes(transfer.bytesReceived),
                          total: formatTransferBytes(transfer.expectedSize),
                        },
                      })}
                    {/if}
                  </span>
                </div>
                {#if percent !== null}
                  <div
                    class="ic-bar ic-bar-transfer"
                    role="progressbar"
                    aria-label={transfer.fileName ?? $t('frameleaf_icloud_active_transfers')}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={percent}
                  >
                    <span style:width="{percent}%"></span>
                  </div>
                {/if}
              </div>
            {/each}
          </div>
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
        {#if signedIn && inventory && !inventory.complete && inventory.libraries.length > 0}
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
        <p class="ic-hint">{$t('frameleaf_icloud_details_come_in')}</p>
        <Row label={$t('frameleaf_icloud_edited')} help={$t('frameleaf_icloud_edited_help')}>
          <Switch
            label={$t('frameleaf_icloud_edited')}
            checked={draft.includeEdits}
            held={busy}
            onChange={(value) => (draft.includeEdits = value)}
          />
        </Row>
        <Row label={$t('frameleaf_icloud_import_people_names')} help={$t('frameleaf_icloud_import_people_names_help')}>
          <Switch
            label={$t('frameleaf_icloud_import_people_names')}
            checked={draft.importPeopleNames}
            held={busy}
            onChange={(value) => (draft.importPeopleNames = value)}
          />
        </Row>
        <p class="ic-hint">{$t('frameleaf_icloud_hidden_always_locked')}</p>
        <p class="ic-hint">{$t('frameleaf_icloud_external_managed')}</p>
      </section>

      <section>
        <h3>{$t('frameleaf_icloud_sync_limits')}</h3>
        <label>
          {$t('frameleaf_icloud_connection_name')}
          <input
            bind:value={draft.label}
            maxlength={100}
            disabled={busy}
            aria-invalid={problems.includes('label')}
            aria-describedby={problems.includes('label') ? 'ic-problem-label' : undefined}
          />
        </label>
        {#if problems.includes('label')}
          <p id="ic-problem-label" class="ic-problem" role="alert">{problemMessage('label')}</p>
        {/if}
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
        <Advanced summary={$t('frameleaf_icloud_filters_schedule')} bind:open={filtersOpen}>
          <Row label={$t('frameleaf_icloud_sync_order')} help={$t('frameleaf_icloud_sync_order_help')}>
            <select
              aria-label={$t('frameleaf_icloud_sync_order')}
              value={draft.syncOrder}
              onchange={(event) => (draft.syncOrder = event.currentTarget.value as ICloudSyncOrder)}
              disabled={busy}
            >
              <option value={ICloudSyncOrder.OldestFirst}>{$t('frameleaf_icloud_sync_order_oldest')}</option>
              <option value={ICloudSyncOrder.NewestFirst}>{$t('frameleaf_icloud_sync_order_newest')}</option>
            </select>
          </Row>
          <Row label={$t('frameleaf_icloud_media_types')} help={$t('frameleaf_icloud_media_types_help')}>
            <select
              aria-label={$t('frameleaf_icloud_media_types')}
              value={draft.mediaTypes}
              onchange={(event) => (draft.mediaTypes = event.currentTarget.value as ICloudMediaTypesFilter)}
              disabled={busy}
            >
              <option value={ICloudMediaTypesFilter.All}>{$t('frameleaf_icloud_media_types_all')}</option>
              <option value={ICloudMediaTypesFilter.Photos}>{$t('frameleaf_icloud_media_types_photos')}</option>
              <option value={ICloudMediaTypesFilter.Videos}>{$t('frameleaf_icloud_media_types_videos')}</option>
            </select>
          </Row>
          <Row label={$t('frameleaf_icloud_date_range')} help={$t('frameleaf_icloud_date_range_help')}>
            <div class="ic-inline-inputs">
              <label class="ic-inline-field">
                <span>{$t('frameleaf_icloud_start_date')}</span>
                <input
                  type="date"
                  value={draft.startDate}
                  oninput={(event) => (draft.startDate = event.currentTarget.value)}
                  disabled={busy}
                  aria-invalid={problems.includes('dateRange')}
                  aria-describedby={problems.includes('dateRange') ? 'ic-problem-date-range' : undefined}
                />
              </label>
              <span class="ic-range-sep" aria-hidden="true">–</span>
              <label class="ic-inline-field">
                <span>{$t('frameleaf_icloud_end_date')}</span>
                <input
                  type="date"
                  value={draft.endDate}
                  oninput={(event) => (draft.endDate = event.currentTarget.value)}
                  disabled={busy}
                  aria-invalid={problems.includes('dateRange')}
                  aria-describedby={problems.includes('dateRange') ? 'ic-problem-date-range' : undefined}
                />
              </label>
            </div>
          </Row>
          {#if problems.includes('dateRange')}
            <p id="ic-problem-date-range" class="ic-problem" role="alert">{problemMessage('dateRange')}</p>
          {/if}
          <Row label={$t('frameleaf_icloud_max_file_size')} help={$t('frameleaf_icloud_max_file_size_help')}>
            <input
              class="ic-amount"
              type="number"
              aria-label={$t('frameleaf_icloud_max_file_size')}
              placeholder={$t('frameleaf_icloud_bandwidth_limit_placeholder')}
              min={1}
              max={ICLOUD_MAX_FILE_SIZE_MB}
              step={1}
              value={draft.maxFileSizeMb}
              oninput={(event) => (draft.maxFileSizeMb = event.currentTarget.value)}
              disabled={busy}
              aria-invalid={problems.includes('maxFileSize')}
              aria-describedby={problems.includes('maxFileSize') ? 'ic-problem-max-file-size' : undefined}
            />
          </Row>
          {#if problems.includes('maxFileSize')}
            <p id="ic-problem-max-file-size" class="ic-problem" role="alert">{problemMessage('maxFileSize')}</p>
          {/if}
          <Row label={$t('frameleaf_icloud_quiet_hours')} help={$t('frameleaf_icloud_quiet_hours_help')}>
            <Switch
              label={$t('frameleaf_icloud_quiet_hours')}
              checked={draft.quietHoursEnabled}
              held={busy}
              onChange={(value) => (draft.quietHoursEnabled = value)}
            />
          </Row>
          {#if draft.quietHoursEnabled}
            <Row label={$t('frameleaf_icloud_quiet_hours_mode')}>
              <select
                aria-label={$t('frameleaf_icloud_quiet_hours_mode')}
                value={draft.quietHoursMode}
                onchange={(event) => (draft.quietHoursMode = event.currentTarget.value as ICloudQuietHoursMode)}
                disabled={busy}
              >
                <option value={ICloudQuietHoursMode.Throttle}>{$t('frameleaf_icloud_quiet_hours_mode_throttle')}</option
                >
                <option value={ICloudQuietHoursMode.Pause}>{$t('frameleaf_icloud_quiet_hours_mode_pause')}</option>
              </select>
            </Row>
            <Row
              label={$t('frameleaf_icloud_quiet_hours_window')}
              help={$t('frameleaf_icloud_quiet_hours_window_help')}
            >
              <div class="ic-inline-inputs">
                <label class="ic-inline-field">
                  <span>{$t('frameleaf_icloud_quiet_hours_start')}</span>
                  <input
                    class="ic-amount"
                    type="number"
                    min={0}
                    max={23}
                    step={1}
                    value={draft.quietHoursStartHour}
                    oninput={(event) => (draft.quietHoursStartHour = event.currentTarget.value)}
                    disabled={busy}
                    aria-invalid={problems.includes('quietHours')}
                    aria-describedby={problems.includes('quietHours') ? 'ic-problem-quiet-hours' : undefined}
                  />
                </label>
                <span class="ic-range-sep" aria-hidden="true">–</span>
                <label class="ic-inline-field">
                  <span>{$t('frameleaf_icloud_quiet_hours_end')}</span>
                  <input
                    class="ic-amount"
                    type="number"
                    min={0}
                    max={23}
                    step={1}
                    value={draft.quietHoursEndHour}
                    oninput={(event) => (draft.quietHoursEndHour = event.currentTarget.value)}
                    disabled={busy}
                    aria-invalid={problems.includes('quietHours')}
                    aria-describedby={problems.includes('quietHours') ? 'ic-problem-quiet-hours' : undefined}
                  />
                </label>
              </div>
            </Row>
            <Row label={$t('frameleaf_icloud_quiet_hours_timezone')}>
              <input
                type="text"
                aria-label={$t('frameleaf_icloud_quiet_hours_timezone')}
                value={draft.quietHoursTimezone}
                oninput={(event) => (draft.quietHoursTimezone = event.currentTarget.value)}
                disabled={busy}
                aria-invalid={problems.includes('quietHours')}
                aria-describedby={problems.includes('quietHours') ? 'ic-problem-quiet-hours' : undefined}
              />
            </Row>
            {#if draft.quietHoursMode === ICloudQuietHoursMode.Throttle}
              <Row label={$t('frameleaf_icloud_quiet_hours_speed')}>
                <input
                  class="ic-amount"
                  type="number"
                  aria-label={$t('frameleaf_icloud_quiet_hours_speed')}
                  placeholder={$t('frameleaf_icloud_quiet_hours_speed_placeholder')}
                  min={1}
                  max={ICLOUD_MAX_BANDWIDTH_MBPS}
                  step={1}
                  value={draft.quietHoursThrottleMbps}
                  oninput={(event) => (draft.quietHoursThrottleMbps = event.currentTarget.value)}
                  disabled={busy}
                  aria-invalid={problems.includes('quietHours')}
                  aria-describedby={problems.includes('quietHours') ? 'ic-problem-quiet-hours' : undefined}
                />
              </Row>
            {/if}
            {#if problems.includes('quietHours')}
              <p id="ic-problem-quiet-hours" class="ic-problem" role="alert">{problemMessage('quietHours')}</p>
            {/if}
          {/if}
        </Advanced>
        <Advanced summary={$t('frameleaf_icloud_download_limits')} bind:open={limitsOpen}>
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
              aria-describedby={problems.includes('concurrency') ? 'ic-problem-concurrency' : undefined}
            />
          </Row>
          {#if problems.includes('concurrency')}
            <p id="ic-problem-concurrency" class="ic-problem" role="alert">{problemMessage('concurrency')}</p>
          {/if}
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
              aria-describedby={problems.includes('staging') ? 'ic-problem-staging' : undefined}
            />
          </Row>
          {#if problems.includes('staging')}
            <p id="ic-problem-staging" class="ic-problem" role="alert">{problemMessage('staging')}</p>
          {/if}
          <Row label={$t('frameleaf_icloud_bandwidth_limit')} help={$t('frameleaf_icloud_bandwidth_limit_help')}>
            <input
              class="ic-amount"
              type="number"
              aria-label={$t('frameleaf_icloud_bandwidth_limit')}
              placeholder={$t('frameleaf_icloud_bandwidth_limit_placeholder')}
              min={1}
              max={ICLOUD_MAX_BANDWIDTH_MBPS}
              step={1}
              value={draft.maxBandwidthMbps}
              oninput={(event) => (draft.maxBandwidthMbps = event.currentTarget.value)}
              disabled={busy}
              aria-invalid={problems.includes('bandwidth')}
              aria-describedby={problems.includes('bandwidth') ? 'ic-problem-bandwidth' : undefined}
            />
          </Row>
          {#if problems.includes('bandwidth')}
            <p id="ic-problem-bandwidth" class="ic-problem" role="alert">{problemMessage('bandwidth')}</p>
          {/if}
          <p class="ic-hint">{$t('frameleaf_icloud_limits_hint')}</p>
          {#if controls?.rescan}
            <div class="ic-toolbar">
              <Button disabled={busy} onclick={() => void control(ICloudControlAction.Rescan)}>
                {$t('frameleaf_icloud_rescan')}
              </Button>
            </div>
          {/if}
        </Advanced>
      </section>
    </div>

    {#if hiddenProblems.length > 0}
      <div class="ic-save-problems" role="alert">
        {#each hiddenProblems as problem (problem)}
          <p class="ic-problem">{problemMessage(problem)}</p>
        {/each}
      </div>
    {/if}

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
      {:else if controls?.pause}
        <Button disabled={busy} onclick={() => void control(ICloudControlAction.Pause)}>
          {$t('frameleaf_icloud_pause')}
        </Button>
      {/if}
    </div>
    {#if controls?.cancel || controls?.retry}
      <div class="ic-toolbar ic-toolbar-more">
        {#if controls?.cancel}
          <Button disabled={busy} onclick={() => void control(ICloudControlAction.Cancel)}>
            {$t('frameleaf_icloud_cancel')}
          </Button>
        {/if}
        {#if controls?.retry}
          <Button disabled={busy} onclick={() => void control(ICloudControlAction.Retry)}>
            {$t('frameleaf_icloud_retry')}
          </Button>
        {/if}
      </div>
    {/if}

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
      <Advanced summary={$t('frameleaf_icloud_queue_items')} bind:open={queueOpen}>
        <div class="ic-inline-inputs">
          <select
            aria-label={$t('frameleaf_icloud_queue_filter')}
            value={queueStatusFilter}
            disabled={busy || queueLoading}
            onchange={(event) => {
              queueStatusFilter = event.currentTarget.value as ICloudQueueItemStatus | '';
              void loadQueueItems(queueStatusFilter);
            }}
          >
            <option value="">{$t('frameleaf_icloud_queue_status_all')}</option>
            <option value={ICloudQueueItemStatus.Failed}>{$t('frameleaf_icloud_queue_status_failed')}</option>
            <option value={ICloudQueueItemStatus.Retry}>{$t('frameleaf_icloud_queue_status_retry')}</option>
            <option value={ICloudQueueItemStatus.Unsupported}>{$t('frameleaf_icloud_queue_status_skipped')}</option>
            <option value={ICloudQueueItemStatus.Pending}>{$t('frameleaf_icloud_queue_status_pending')}</option>
          </select>
          <Button disabled={busy || queueLoading} onclick={() => void loadQueueItems()}>
            {$t('frameleaf_icloud_queue_refresh')}
          </Button>
        </div>
        {#if queueItems}
          {#if queueItems.items.length === 0}
            <p class="ic-hint">{$t('frameleaf_icloud_queue_empty')}</p>
          {:else}
            {#each queueItems.items as item (item.id)}
              <div class="ic-result-row">
                <span>
                  {item.fileName ?? $t('frameleaf_icloud_untitled')} · {formatTransferBytes(item.expectedSize)}
                </span>
                <span>{item.lastError ?? $t(queueStatusLabel(item.status))}</span>
                <div class="ic-inline-inputs">
                  {#if item.status !== ICloudQueueItemStatus.Pending}
                    <Button disabled={busy} onclick={() => void retryItem(item.id)}>
                      {$t('frameleaf_icloud_queue_item_retry')}
                    </Button>
                  {/if}
                  {#if item.status !== ICloudQueueItemStatus.Unsupported}
                    <Button disabled={busy} onclick={() => void skipItem(item.id)}>
                      {$t('frameleaf_icloud_queue_item_skip')}
                    </Button>
                  {/if}
                </div>
              </div>
            {/each}
          {/if}
        {/if}
      </Advanced>
      {#if authManager.user.isAdmin}
        <Advanced summary={$t('frameleaf_icloud_bridge_diagnostics')} bind:open={diagnosticsOpen}>
          <div class="ic-inline-inputs">
            <Button disabled={bridgeStatsLoading} onclick={() => void loadBridgeStats()}>
              {$t('frameleaf_icloud_bridge_diagnostics_refresh')}
            </Button>
          </div>
          {#if bridgeStats}
            {#if bridgeStats.available && bridgeStats.stats}
              {@const stats = bridgeStats.stats}
              {@const cacheTotal = stats.urlCacheHits + stats.urlCacheMisses}
              {@const cacheHitPct = cacheTotal > 0 ? Math.round((stats.urlCacheHits / cacheTotal) * 100) : 0}
              <p class="ic-hint">
                {$t('frameleaf_icloud_bridge_diagnostics_summary', {
                  values: {
                    active: stats.activeDownloads,
                    completed: stats.completedDownloads,
                    aborted: stats.abortedDownloads,
                    streamed: formatTransferBytes(stats.bytesStreamed),
                    cachePct: cacheHitPct,
                    rateLimits: stats.rateLimits,
                    uptime: formatTransferEta(stats.uptimeSeconds) || '< 1m',
                  },
                })}
              </p>
            {:else}
              <p class="ic-hint">{$t('frameleaf_icloud_bridge_diagnostics_unavailable')}</p>
            {/if}
          {/if}
        </Advanced>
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
      {#if securePage}
        <!-- FL-2371: Apple sign-in is refused over plain http; the same page at the secure home address works. -->
        <p class="ic-message"><a href={securePage}>{$t('frameleaf_local_https_open')}</a></p>
      {/if}
      {#if step === 'code'}
        <form
          autocomplete="off"
          onsubmit={(event) => {
            event.preventDefault();
            if (/^\d{6}$/.test(code)) {
              void authenticate(smsSent && selectedSmsPhone ? ICloudAuthAction.SmsVerify : ICloudAuthAction.TwoFactor);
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
          {#if smsPhones.length > 0}
            <div class="ic-sms-box">
              {#if smsPhones.length > 1}
                <label>
                  {$t('frameleaf_icloud_sms_phone')}
                  <select
                    value={String(selectedSmsPhone?.id ?? '')}
                    disabled={busy}
                    onchange={(event) => {
                      smsPhoneId = Number(event.currentTarget.value);
                      smsSent = false;
                    }}
                  >
                    {#each smsPhones as phone (phone.id)}
                      <option value={String(phone.id)}>{phone.maskedNumber}</option>
                    {/each}
                  </select>
                </label>
              {:else if selectedSmsPhone}
                <p class="ic-hint">{$t('frameleaf_icloud_sms_phone')}: {selectedSmsPhone.maskedNumber}</p>
              {/if}
              {#if smsSent && selectedSmsPhone}
                <p class="ic-hint">
                  {$t('frameleaf_icloud_sms_sent', { values: { phone: selectedSmsPhone.maskedNumber } })}
                </p>
              {/if}
              <Button
                disabled={busy || !selectedSmsPhone}
                onclick={() => void authenticate(ICloudAuthAction.SmsRequest)}
              >
                {$t('frameleaf_icloud_sms_send')}
              </Button>
            </div>
          {:else if smsUnavailable}
            <p class="ic-hint">{$t('frameleaf_icloud_sms_unavailable')}</p>
          {:else}
            <div>
              <Button variant="quiet" disabled={busy} onclick={() => void authenticate(ICloudAuthAction.SmsOptions)}>
                {$t('frameleaf_icloud_sms_fallback')}
              </Button>
            </div>
          {/if}
          <div class="ic-dialog-actions">
            <Button
              variant="quiet"
              onclick={() => {
                resetSmsState();
                signInAgain = true;
              }}
            >
              {$t('frameleaf_icloud_start_over')}
            </Button>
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
      {:else if locked && !unlocked}
        <p role="alert" class="ic-message error">{$t('frameleaf_icloud_error_account_locked')}</p>
        <p class="ic-hint">{$t('frameleaf_icloud_locked_help')}</p>
        <p class="ic-links">
          <a href="https://iforgot.apple.com" target="_blank" rel="noopener noreferrer">
            {$t('frameleaf_icloud_locked_unlock')}
          </a>
        </p>
        <div class="ic-dialog-actions">
          <Button onclick={() => (authOpen = false)}>{$t('cancel')}</Button>
          <Button variant="primary" onclick={() => (unlocked = true)}>{$t('frameleaf_icloud_locked_confirm')}</Button>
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
            {#if icloudRemovable(selected)}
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
  .ic-toolbar-more {
    padding-top: 0;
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
    margin: var(--fl-space-3) 0;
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
    color: var(--fl-warning);
  }
  .ic-badge.danger {
    color: var(--fl-danger);
  }
  .ic-badge.neutral {
    color: var(--fl-muted);
  }
  .ic-badge.info {
    color: var(--fl-blue);
  }
  .ic-badge.success {
    color: var(--fl-teal);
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
  .ic-transfers {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-3);
    margin-top: var(--fl-space-4);
  }
  .ic-transfer {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-1);
  }
  .ic-transfer-head {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    gap: var(--fl-space-2);
    font-size: var(--fl-font-micro);
  }
  .ic-transfer-name {
    overflow-wrap: anywhere;
    color: var(--fl-text);
  }
  .ic-transfer-meta {
    color: var(--fl-muted);
    font-variant-numeric: tabular-nums;
  }
  .ic-bar-transfer {
    height: 3px;
  }
  .ic-inline-inputs {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-2);
    align-items: end;
  }
  .ic-inline-field {
    flex: 1 1 8rem;
    min-width: 0;
  }
  .ic-range-sep {
    padding-bottom: var(--fl-space-3);
    color: var(--fl-muted);
  }
  .ic-save-problems {
    margin-top: var(--fl-space-3);
  }
  .ic-sms-box {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: var(--fl-space-2);
    padding: var(--fl-space-3);
    background: var(--fl-canvas);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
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
    color: var(--fl-danger);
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
