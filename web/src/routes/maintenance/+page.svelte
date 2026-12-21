<script lang="ts">
  import AuthShell from '$lib/components/frameleaf/AuthShell.svelte';
  import { maintenancePageState, type MaintenanceTaskStatus } from '$lib/frameleaf/maintenance-page';
  import { handleSetMaintenanceMode } from '$lib/services/maintenance.service';
  import { maintenanceStore } from '$lib/stores/maintenance.store';
  import { websocketEvents } from '$lib/stores/websocket';
  import { loadMaintenanceStatus, maintenanceReturnUrl, maintenanceTokenOf } from '$lib/utils/maintenance';
  import { MaintenanceAction } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiAlertCircleOutline,
    mdiBackupRestore,
    mdiCheckCircle,
    mdiClockOutline,
    mdiCloseCircleOutline,
    mdiInformationOutline,
    mdiLockOpenVariantOutline,
    mdiProgressClock,
    mdiWrenchOutline,
  } from '@mdi/js';
  import { onMount } from 'svelte';
  import { t } from 'svelte-i18n';
  import type { PageData } from './$types';
  import MaintenanceRestoreFlow from './MaintenanceRestoreFlow.svelte';

  const POLL_COUNTDOWN_SECONDS = 30;
  const ACTIVE_POLL_INTERVAL_MS = 2000;

  const TASK_ICONS: Record<MaintenanceTaskStatus, string> = {
    done: mdiCheckCircle,
    running: mdiProgressClock,
    queued: mdiClockOutline,
    standby: mdiBackupRestore,
    failed: mdiCloseCircleOutline,
  };

  interface MaintenancePageProps {
    data: PageData;
  }

  let { data }: MaintenancePageProps = $props();

  const { auth, status } = maintenanceStore;

  const currentStatus = $derived($status);
  const pageView = $derived(maintenancePageState(currentStatus, { signedIn: Boolean($auth) }));
  const isWaiting = $derived(pageView.kind === 'maintenance' || pageView.kind === 'restoring');
  const needsRapidPoll = $derived(
    pageView.kind === 'restoring' || (currentStatus?.action === MaintenanceAction.End && currentStatus.active),
  );

  const badgeIcon = $derived.by(() => {
    if (pageView.kind === 'finished') {
      return mdiCheckCircle;
    }
    if (pageView.kind === 'restore-failed') {
      return mdiAlertCircleOutline;
    }
    return mdiWrenchOutline;
  });

  const headingCopy = $derived.by(() => {
    switch (pageView.kind) {
      case 'finished': {
        return {
          title: $t('frameleaf_maintenance_finished_title'),
          body: $t('frameleaf_maintenance_finished_body'),
        };
      }
      case 'restore-failed': {
        return {
          title: $t('frameleaf_maintenance_restore_failed_title'),
          body: $t('frameleaf_maintenance_restore_failed_body'),
        };
      }
      case 'restoring': {
        return {
          title: $t('frameleaf_maintenance_updating_title'),
          body: $t('frameleaf_maintenance_updating_body'),
        };
      }
      default: {
        return {
          title: $t('frameleaf_maintenance_page_title'),
          body: $t('frameleaf_maintenance_page_body'),
        };
      }
    }
  });

  let remainingSeconds = $state(POLL_COUNTDOWN_SECONDS);
  let fetchInFlight = false;

  const refreshStatus = () => {
    if (fetchInFlight) {
      return;
    }
    fetchInFlight = true;
    void loadMaintenanceStatus()
      .catch(() => undefined)
      .finally(() => {
        fetchInFlight = false;
      });
  };

  const triggerImmediateCheck = () => {
    remainingSeconds = POLL_COUNTDOWN_SECONDS;
    refreshStatus();
  };

  const endMaintenance = () =>
    handleSetMaintenanceMode({
      action: MaintenanceAction.End,
    });

  const returnToApp = () => {
    location.assign(maintenanceReturnUrl(new URL(location.href).searchParams));
  };

  // Strip any maintenance token from the browser address bar on entry.
  const currentUrl = new URL(location.href);
  if (maintenanceTokenOf(currentUrl)) {
    currentUrl.searchParams.delete('token');
    currentUrl.hash = '';
    history.replaceState({}, document.title, currentUrl);
  }

  onMount(() => {
    void loadMaintenanceStatus().catch(() => undefined);

    const unsubscribe = websocketEvents.on('MaintenanceStatusV1', (event) => {
      maintenanceStore.status.set(event);
    });

    return () => unsubscribe();
  });

  $effect(() => {
    if (!needsRapidPoll) {
      return;
    }
    const intervalId = setInterval(refreshStatus, ACTIVE_POLL_INTERVAL_MS);
    return () => clearInterval(intervalId);
  });

  $effect(() => {
    if (!isWaiting) {
      return;
    }
    remainingSeconds = POLL_COUNTDOWN_SECONDS;
    const intervalId = setInterval(() => {
      if (remainingSeconds <= 1) {
        remainingSeconds = POLL_COUNTDOWN_SECONDS;
        refreshStatus();
      } else {
        remainingSeconds -= 1;
      }
    }, 1000);
    return () => clearInterval(intervalId);
  });
</script>

<AuthShell withHeader={false}>
  {#if pageView.kind === 'select-restore'}
    <MaintenanceRestoreFlow end={endMaintenance} expectedVersion={data.expectedVersion} />
  {:else}
    <div class="auth-card">
      <span class="pin-mark">
        <Icon icon={badgeIcon} size="26" aria-hidden={true} />
      </span>

      <div class="auth-heading">
        <h1>{headingCopy.title}</h1>
        <p>{headingCopy.body}</p>
      </div>

      {#if currentStatus?.reason && pageView.kind !== 'finished'}
        <p class="maint-reason">
          <strong>{$t('frameleaf_maintenance_reason')}</strong>
          {currentStatus.reason}
        </p>
      {/if}

      {#if pageView.kind === 'restoring'}
        <div
          class="fl-bar"
          role="progressbar"
          aria-label={$t('frameleaf_maintenance_progress')}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={pageView.percent}
        >
          <span style:width={`${pageView.percent}%`}></span>
        </div>

        <ul class="maint-tasks">
          {#each pageView.tasks as task (task.id)}
            <li data-status={task.status}>
              <span class="maint-icon">
                <Icon icon={TASK_ICONS[task.status]} size="20" aria-hidden={true} />
              </span>
              <div>
                <strong>{$t(`frameleaf_maintenance_task_${task.id}`)}</strong>
                <span>{$t(`frameleaf_maintenance_task_${task.id}_detail`)}</span>
              </div>
              <span class="maint-pct">{$t(`frameleaf_maintenance_status_${task.status}`)}</span>
            </li>
          {/each}
        </ul>
      {/if}

      {#if pageView.kind === 'restore-failed'}
        <pre class="maint-error"><code>{pageView.error}</code></pre>
      {/if}

      {#if isWaiting}
        <div class="maint-status">
          <span role="status" aria-live="polite">
            {pageView.kind === 'restoring' && pageView.current
              ? $t('frameleaf_maintenance_in_progress', {
                  values: { task: $t(`frameleaf_maintenance_task_${pageView.current}`) },
                })
              : $t('frameleaf_maintenance_waiting')}
          </span>
          <span>
            {$t('frameleaf_maintenance_checking_again', { values: { seconds: remainingSeconds } })} ·
            <button type="button" class="auth-link" onclick={triggerImmediateCheck}>
              {$t('frameleaf_maintenance_check_now')}
            </button>
          </span>
        </div>
      {/if}

      {#if data.signInLinkRejected && !$auth && pageView.kind !== 'finished'}
        <p class="auth-error" role="alert">
          <Icon icon={mdiAlertCircleOutline} size="16" aria-hidden={true} />
          <span>{$t('frameleaf_maintenance_link_rejected')}</span>
        </p>
      {/if}

      {#if pageView.kind === 'maintenance' && $auth}
        <p class="admin-identity">{$t('maintenance_logged_in_as', { values: { user: $auth.username } })}</p>
      {/if}

      <div class="maint-actions">
        {#if pageView.kind === 'finished'}
          <button type="button" class="button primary" onclick={returnToApp}>
            {$t('frameleaf_maintenance_open')}
          </button>
        {:else if pageView.kind === 'restore-failed' || (pageView.kind === 'maintenance' && $auth)}
          <button type="button" class="button" onclick={endMaintenance}>
            <Icon icon={mdiLockOpenVariantOutline} size="18" aria-hidden={true} />
            {$t('frameleaf_maintenance_end')}
          </button>
        {/if}
      </div>

      {#if pageView.kind === 'maintenance' && $auth}
        <p class="auth-info">
          <Icon icon={mdiInformationOutline} size="16" aria-hidden={true} />
          <span>{$t('frameleaf_maintenance_end_note')}</span>
        </p>
      {/if}
    </div>
  {/if}
</AuthShell>

<style>
  .admin-identity {
    margin: 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }

  .maint-actions .button {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
  }
</style>
