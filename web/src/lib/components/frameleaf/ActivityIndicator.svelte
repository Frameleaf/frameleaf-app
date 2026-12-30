<script lang="ts">
  import {
    activityInProgressCount,
    activityIndicatorState,
    buildActivityList,
    isShownAsCloudWork,
  } from '$lib/frameleaf/activity';
  import { activitySession } from '$lib/frameleaf/activity-session.svelte';
  import { libraryBulkOperations } from '$lib/frameleaf/library-bulk-operations.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { downloadManager } from '$lib/managers/download-manager.svelte';
  import { Route } from '$lib/route';
  import { uploadAssetsStore } from '$lib/stores/upload';
  import { DURATION } from '$lib/frameleaf/tokens';
  import { clickOutside } from '$lib/actions/click-outside';
  import { Icon } from '@frameleaf/ui';
  import { mdiChevronRight, mdiCreation } from '@mdi/js';
  import { onDestroy, onMount, untrack } from 'svelte';
  import { t } from '$lib/frameleaf/american';

  /**
   * Top bar activity indicator (FL-30, completed by FL-104).
   *
   * It now counts the durable jobs the server is running as well as the transfers this tab is
   * running, and it is a link: the Activity page exists, so the shell offers the destination it
   * was always meant to. It stays hidden while nothing is happening.
   *
   * The count comes from the server, not from a local timer, which is why closing this tab and
   * opening another one shows the same number. As in the prototype (`Activity.jsx`
   * `ActivityIndicator`) the pill shows a ring and the count, and speaks of jobs.
   *
   * It is the only "work in progress" mark in the top bar, at every width (the bell is for
   * notifications). The ring is determinate when the work reports progress and closes into a tick
   * for a moment when the last job ends.
   */

  const pendingDownloads = $derived(
    [...downloadManager.assets.entries()].filter(([, download]) => download.status === 'preparing'),
  );

  const items = $derived(
    buildActivityList({
      operations: activitySession.operations,
      uploads: $uploadAssetsStore,
      downloads: pendingDownloads,
      bulk: libraryBulkOperations.operations,
    }),
  );
  const isAiWork = (item: (typeof items)[number]) =>
    /ai|caption|restor|upscal|speech|moment/i.test(`${item.kindKey} ${item.title}`);
  /** The server sends its background work to administrators only. */
  const isAdmin = $derived(authManager.authenticated && authManager.user.isAdmin);
  /** How long to wait before loading the administrator's part again after it failed to load. */
  const ADMIN_RETRY_MS = 30_000;
  /** Loaded for administrators only, so the bar costs nobody else anything. */
  let admin = $state<typeof import('$lib/frameleaf/activity-indicator-admin') | null>(null);
  /** What is in progress: background work counts too, paused work does not (FL-2108). */
  const indicator = $derived.by(() => {
    // As Activity: an administrator's background cards and cloud rows, and a cloud operation the
    // cloud rows already show counted once, as its row.
    const background = isAdmin && admin ? admin.adminBackgroundWork() : [];
    const shown = isAdmin && admin ? admin.adminCloudOperationIds() : new Set<string>();
    const own = items.filter((item) => !isShownAsCloudWork(item, shown));
    const { count: running, progress } = activityIndicatorState(own, background);
    const count = activityInProgressCount(own, background);
    // The panel lists what the count counts.
    const shownItems = [
      ...own.filter((item) => item.running).map((item) => ({ ...item, ai: isAiWork(item) })),
      ...background.filter(({ stage }) => stage !== 'paused').map((card) => ({ ...card, title: '', ai: false })),
    ].slice(0, 3);
    const held = own.filter((item) => item.paused).length + background.filter(({ stage }) => stage === 'paused').length;
    return { count, running, progress, shownItems, held };
  });

  // Watching keeps the count current; it polls only while work is in flight and stops with the bar.
  onMount(() => activitySession.watch());
  $effect(() => {
    if (!isAdmin) {
      return;
    }
    // Only the role decides; what loading and watching read and write must not re-run this effect.
    let stop: (() => void) | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let left = false;
    const load = () =>
      import('$lib/frameleaf/activity-indicator-admin')
        .then((module) => {
          if (!left) {
            admin = module;
            stop = untrack(() => module.watchAdminWork());
          }
        })
        // A chunk that failed to load (offline, or replaced by an update) is tried again; until then
        // the bar counts the admin's own work, as it does for everyone.
        .catch(() => {
          if (!left) {
            retry = setTimeout(() => void load(), ADMIN_RETRY_MS);
          }
        });
    void load();
    return () => {
      left = true;
      clearTimeout(retry);
      stop?.();
    };
  });

  /** How long the tick stays after the last job ends. */
  const DONE_MS = 1200;
  /** The ring's circumference for r = 6 in a 16px box. */
  const RING = 2 * Math.PI * 6;

  // When the last job ends the ring closes into a tick for a moment, then the pill fades away.
  let done = $state(false);
  let wasRunning = false;
  let wasHeld = 0;
  let doneTimer: ReturnType<typeof setTimeout> | undefined;
  $effect(() => {
    const running = indicator.count > 0;
    if (running) {
      clearTimeout(doneTimer);
      done = false;
    } else if (wasRunning && indicator.held <= wasHeld) {
      // FL-2108: work somebody just paused is not finished, so the pill just goes
      done = true;
      doneTimer = setTimeout(() => (done = false), DONE_MS + DURATION.fade);
    }
    wasRunning = running;
    wasHeld = indicator.held;
  });
  onDestroy(() => clearTimeout(doneTimer));

  let popoverOpen = $state(false);

  const label = $derived(
    done
      ? $t('frameleaf_activity_indicator_done')
      : indicator.running < indicator.count
        ? // Some of the work is waiting: "in progress", as Activity's section says.
          $t('frameleaf_activity_indicator_in_progress', { values: { count: indicator.count } })
        : indicator.progress === null
          ? $t('frameleaf_activity_indicator', { values: { count: indicator.count } })
          : $t('frameleaf_activity_indicator_progress', {
              values: { count: indicator.count, progress: indicator.progress },
            }),
  );
</script>

{#if indicator.count > 0 || done}
  <div
    class="fl-activity-wrap"
    use:clickOutside={{
      onOutclick: () => (popoverOpen = false),
      onEscape: () => (popoverOpen = false),
    }}
  >
    <button
      type="button"
      class="fl-activity"
      class:is-done={done}
      class:is-open={popoverOpen}
      title={$t('frameleaf_activity_open')}
      aria-label={label}
      aria-haspopup="dialog"
      aria-expanded={popoverOpen}
      data-testid="frameleaf-activity-indicator"
      style:--fl-activity-hold="{DONE_MS}ms"
      onclick={() => (popoverOpen = !popoverOpen)}
    >
      <svg class="fl-activity-ring" viewBox="0 0 16 16" aria-hidden="true">
        <circle class="fl-activity-track" cx="8" cy="8" r="6" />
        <!-- Determinate when the work reports progress; a turning quarter arc while something runs
             without a figure; a still quarter arc when nothing counted is running. -->
        <circle
          class="fl-activity-arc"
          class:is-indeterminate={!done && indicator.progress === null && indicator.running > 0}
          cx="8"
          cy="8"
          r="6"
          stroke-dasharray={RING}
          stroke-dashoffset={done ? 0 : RING * (1 - (indicator.progress ?? 25) / 100)}
        />
        {#if done}
          <path class="fl-activity-tick" d="M5 8.2 7.2 10.4 11 6" />
        {/if}
      </svg>
      {#if !done}
        <!-- Prototype `ActivityIndicator`: the ring and the number of running jobs; the label says the rest. -->
        <span class="fl-activity-count" aria-hidden="true">{indicator.count}</span>
      {/if}
    </button>

    {#if popoverOpen}
      <div class="fl-status-popover" role="dialog" aria-label={$t('frameleaf_status_popover_title')}>
        <div class="fl-status-head">
          <h3>{$t('frameleaf_status_popover_title')}</h3>
          <span class="fl-status-sub">{label}</span>
        </div>

        {#if indicator.shownItems.length > 0}
          {#each indicator.shownItems as item (item.id)}
            {@const ai = item.ai}
            {@const pct = Math.max(8, Math.min(100, Math.round(item.progress ?? 25)))}
            <div class="fl-status-task">
              <div class="fl-status-task-row">
                <div class="fl-status-task-title">
                  {#if ai}
                    <span class="fl-status-ai-badge" aria-hidden="true">
                      <Icon icon={mdiCreation} size="12" aria-hidden />
                    </span>
                  {/if}
                  <div class="fl-status-task-copy">
                    <strong>{item.titleKey ? $t(item.titleKey) : item.title}</strong>
                    <span>{$t(item.statusKey)}</span>
                  </div>
                </div>
                {#if item.progress !== null && item.progress !== undefined}
                  <span class="fl-status-pct">{pct}%</span>
                {/if}
              </div>
              <div class="fl-status-bar" class:is-ai={ai}>
                <i style:width="{pct}%"></i>
              </div>
            </div>
          {/each}
        {:else}
          <p class="fl-status-empty">{$t('frameleaf_status_no_tasks')}</p>
        {/if}

        <div class="fl-status-health">
          <div class="fl-status-safe">
            <i class="fl-status-dot" aria-hidden="true"></i>
            <div class="fl-status-safe-copy">
              <strong>{$t('frameleaf_status_safe_title')}</strong>
              <span>{$t('frameleaf_status_safe_sub')}</span>
            </div>
          </div>
          <a class="fl-status-link" href={Route.activity()} onclick={() => (popoverOpen = false)}>
            <span>{$t('frameleaf_status_open_activity')}</span>
            <Icon icon={mdiChevronRight} size="16" aria-hidden />
          </a>
        </div>
      </div>
    {/if}
  </div>
{/if}

<style>
  .fl-activity-wrap {
    position: relative;
    display: inline-flex;
    align-items: center;
  }
  .fl-activity {
    display: inline-flex;
    flex-shrink: 0;
    align-items: center;
    gap: var(--fl-space-2);
    height: 36px;
    min-height: 0;
    padding: 0 var(--fl-space-3);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-pill);
    background: var(--fl-raised);
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    line-height: 1;
    white-space: nowrap;
    cursor: pointer;
  }
  .fl-activity.is-open {
    border-color: var(--fl-accent);
    background: var(--fl-accent-soft);
    color: var(--fl-text);
  }
  .fl-status-popover {
    position: absolute;
    top: calc(100% + var(--fl-space-2));
    inset-inline-end: 0;
    z-index: var(--fl-z-menu);
    width: 368px;
    max-width: calc(100vw - var(--fl-space-6));
    padding: var(--fl-space-4);
    border: 1px solid var(--fl-border-strong);
    border-radius: var(--fl-radius-capsule);
    background: var(--fl-panel);
    color: var(--fl-text);
    box-shadow: var(--fl-shadow-3);
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-3);
  }
  .fl-status-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: var(--fl-space-2);
  }
  .fl-status-head h3 {
    margin: 0;
    font-size: var(--fl-font-size);
    font-weight: 600;
  }
  .fl-status-sub {
    font-size: var(--fl-font-micro);
    font-variant-numeric: tabular-nums;
    color: var(--fl-muted);
  }
  .fl-status-task {
    padding: var(--fl-space-3);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    background: var(--fl-raised);
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-2);
  }
  .fl-status-task-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-2);
  }
  .fl-status-task-title {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
    min-width: 0;
  }
  .fl-status-task-copy {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }
  .fl-status-task-copy strong {
    font-size: var(--fl-font-small);
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .fl-status-task-copy span {
    font-size: var(--fl-font-micro);
    color: var(--fl-muted);
    font-variant-numeric: tabular-nums;
  }
  .fl-status-pct {
    font-size: var(--fl-font-micro);
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    color: var(--fl-muted);
    flex-shrink: 0;
  }
  .fl-status-ai-badge {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 20px;
    height: 20px;
    border-radius: var(--fl-radius-sm);
    background: var(--fl-ai);
    color: var(--fl-ai-text);
    flex-shrink: 0;
  }
  .fl-status-bar {
    height: 4px;
    border-radius: var(--fl-radius-pill);
    background: var(--fl-canvas);
    overflow: hidden;
  }
  .fl-status-bar > i {
    display: block;
    height: 100%;
    border-radius: var(--fl-radius-pill);
    background: var(--fl-accent);
  }
  .fl-status-bar.is-ai > i {
    background: var(--fl-ai);
  }
  .fl-status-empty {
    margin: 0;
    font-size: var(--fl-font-small);
    color: var(--fl-muted);
  }
  .fl-status-health {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-3);
    padding-top: var(--fl-space-3);
    border-top: 1px solid var(--fl-border);
  }
  .fl-status-safe {
    display: flex;
    align-items: flex-start;
    gap: var(--fl-space-2);
    min-width: 0;
  }
  .fl-status-safe-copy {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-half);
    line-height: 1.3;
  }
  .fl-status-safe-copy strong {
    font-size: var(--fl-font-small);
    font-weight: 500;
    color: var(--fl-text);
  }
  .fl-status-safe-copy span {
    font-size: var(--fl-font-micro);
    color: var(--fl-muted);
  }
  .fl-status-dot {
    width: 7px;
    height: 7px;
    margin-top: var(--fl-space-1);
    border-radius: var(--fl-radius-pill);
    background: var(--fl-accent);
    flex-shrink: 0;
  }
  .fl-status-link {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-half);
    flex-shrink: 0;
    white-space: nowrap;
    padding: var(--fl-space-1) var(--fl-space-2);
    border-radius: var(--fl-radius-control-compact);
    color: var(--fl-accent);
    font-size: var(--fl-font-small);
    font-weight: 600;
    text-decoration: none;
  }
  .fl-status-link:hover {
    background: var(--fl-accent-soft);
  }
  .fl-activity:hover,
  .fl-activity:focus-visible {
    color: var(--fl-text);
    background: color-mix(in srgb, var(--fl-raised), var(--fl-text) 8%);
  }
  .fl-activity-count {
    font-variant-numeric: tabular-nums;
    font-weight: 600;
  }
  /* Finished: hold the tick, then fade the pill away. */
  .fl-activity.is-done {
    animation: fl-fade-out var(--fl-duration-fade) var(--fl-ease) both;
    animation-delay: var(--fl-activity-hold);
  }
  .fl-activity-ring {
    width: var(--fl-icon-md);
    height: var(--fl-icon-md);
    fill: none;
    stroke-width: 2;
    stroke-linecap: round;
  }
  .fl-activity-track {
    stroke: var(--fl-border);
  }
  .fl-activity-arc {
    stroke: var(--fl-accent);
    /* The arc starts at twelve o'clock; `rotate` leaves `transform` free for the turning animation. */
    rotate: -90deg;
    transform-origin: center;
    transition: stroke-dashoffset var(--fl-duration) linear;
  }
  .fl-activity-arc.is-indeterminate {
    animation: fl-spin var(--fl-duration-spin) linear infinite;
  }
  .fl-activity-tick {
    stroke: var(--fl-accent);
    stroke-linejoin: round;
    animation: fl-fade-in var(--fl-motion) var(--fl-ease) both;
  }
  /* Phones: the ring alone, so the bar keeps to its fixed grid. */
  @media (max-width: 47.99rem) {
    .fl-activity {
      justify-content: center;
      min-width: var(--fl-control-height-compact);
      padding: 0;
      border-color: transparent;
      background: transparent;
    }
    .fl-activity-count {
      display: none;
    }
  }
  /* Reduce Motion: the ring updates without easing and does not turn; the tick simply appears. */
  @media (prefers-reduced-motion: reduce) {
    .fl-activity-arc,
    .fl-activity-arc.is-indeterminate,
    .fl-activity-tick {
      transition: none;
      animation: none;
    }
  }
</style>
