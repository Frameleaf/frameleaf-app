<script lang="ts" module>
  const CELEBRATED = 'frameleaf-setup-celebrated';
  const POLL_MS = 15_000;
  /** FL-1794: while the server's queues move and no setup is known, how often to ask whether one started. */
  const STARTED_CHECK_MS = 60_000;

  const readCelebrated = () => {
    try {
      return localStorage.getItem(CELEBRATED);
    } catch {
      return null;
    }
  };
</script>

<script lang="ts">
  import { confirmFrameleaf } from '$lib/frameleaf/confirm';
  /*
   * Setup bar (FL-1146, owner 2026-11-02; prototype SetupBar.jsx): an Immich import opens the library as soon as its
   * rows are in. Until the work behind it is done, administrators see this row above the top bar on every page:
   * the file check reads every original and compares it with Immich's checksum, thumbnails are made alongside it,
   * and smart search, faces and videos wait for the check. Quiet hours (FL-577) save those for the night, and the bar
   * says when they start. When everything has finished, the completion window opens once.
   */
  import { clickOutside } from '$lib/actions/click-outside';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { tonightLabel } from '$lib/frameleaf/background-work';
  import { isTabHidden } from '$lib/frameleaf/quiet-poll';
  import { eventManager } from '$lib/managers/event-manager.svelte';
  import { Route } from '$lib/route';
  import { locale } from '$lib/stores/preferences.store';
  import { setupProgress } from '$lib/stores/setup-progress.svelte';
  import { handleError } from '$lib/utils/handle-error';
  import {
    beginLibrarySetup,
    dismissLibrarySetup,
    getLibrarySetupProgress,
    pauseLibrarySetup,
    Phase,
    type LibrarySetupProgressDto,
    LibrarySetupStageId,
    LibrarySetupStageStatus,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiAlertCircleOutline,
    mdiCheckCircle,
    mdiChevronDown,
    mdiChevronRight,
    mdiChevronUp,
    mdiClockOutline,
    mdiPause,
    mdiPauseCircleOutline,
    mdiPlay,
    mdiProgressClock,
    mdiRefresh,
  } from '@mdi/js';
  import { onDestroy, untrack } from 'svelte';
  import { t } from 'svelte-i18n';

  type Stage = LibrarySetupProgressDto['stages'][number];

  const progress = $derived(setupProgress.progress);
  let open = $state(false);
  let celebrating = $state(false);
  let busy = $state(false);
  let timer: ReturnType<typeof setInterval> | undefined;
  let loading = false;

  // The kept answer belongs to an administrator; another account never sees it.
  const visible = $derived(!!authManager.user?.isAdmin && !!progress?.active && !progress.completedAt);
  // FL-1265: only an import that cannot be verified needs attention; a file check or scan that ended early is a notice.
  const attention = $derived(progress?.phase === Phase.NeedsAttention);
  const checkProblem = $derived(!attention && !!progress?.checkProblem);
  /** A stage with AI processing off still has work while videos are left in it. */
  const hasWork = (stage: Stage) => !stage.disabled || stage.done < stage.total;
  const current = $derived(
    progress?.stages.find(
      (stage) =>
        hasWork(stage) &&
        (stage.status === LibrarySetupStageStatus.Running || stage.status === LibrarySetupStageStatus.Paused),
    ) ?? progress?.stages.find((stage) => hasWork(stage) && stage.status === LibrarySetupStageStatus.Waiting),
  );
  const part = $derived(current && current.total > 0 ? Math.min(1, current.done / current.total) : 0);
  const percent = $derived(Math.floor(part * 100));
  const secondsLeft = $derived.by(() => {
    const since = setupProgress.since;
    if (!current || !since || since.id !== current.id || progress?.paused) {
      return null;
    }
    const elapsed = (Date.now() - since.at) / 1000;
    const rate = (current.done - since.done) / elapsed;
    return elapsed >= 60 && rate > 0 ? (current.total - current.done) / rate : null;
  });

  const stageTitle = (id: LibrarySetupStageId) => $t(`setup_bar_stage_${id}`);
  const tonight = (stage: Stage) => tonightLabel(stage.resumesAt ?? null, $t, $locale);
  // Work quiet hours saved for the night says when it starts, AI processing off or on.
  const stageDetail = (stage: Stage) =>
    stage.heldForNight
      ? tonight(stage)
      : stage.disabled
        ? $t(hasWork(stage) ? 'setup_bar_stage_videos_detail' : 'setup_bar_stage_search_disabled')
        : stage.id === LibrarySetupStageId.Search && stage.status === LibrarySetupStageStatus.Waiting
          ? $t('setup_bar_stage_search_waiting')
          : $t(`setup_bar_stage_${stage.id}_detail`);
  // The stage status has no failed value (native clients decode it strictly): a check that ended early is a notice.
  const endedEarly = (stage: Stage) => checkProblem && stage.id === LibrarySetupStageId.Check;
  const statusIcon = {
    [LibrarySetupStageStatus.Done]: mdiCheckCircle,
    [LibrarySetupStageStatus.Running]: mdiProgressClock,
    [LibrarySetupStageStatus.Paused]: mdiPauseCircleOutline,
    [LibrarySetupStageStatus.Waiting]: mdiClockOutline,
  };
  const timeLeft = (seconds: number) => {
    const minutes = Math.max(1, Math.round(seconds / 60));
    if (minutes < 90) {
      return $t('setup_bar_left_minutes', { values: { count: minutes } });
    }
    const hours = Math.round(minutes / 60);
    return hours < 48
      ? $t('setup_bar_left_hours', { values: { count: hours } })
      : $t('setup_bar_left_days', { values: { count: Math.round(hours / 24) } });
  };

  const stopPolling = () => {
    clearInterval(timer);
    timer = undefined;
  };

  const show = (next: LibrarySetupProgressDto) => {
    const stage = next.stages.find((item) => item.status === LibrarySetupStageStatus.Running);
    if (!stage) {
      setupProgress.since = null;
    } else if (setupProgress.since?.id !== stage.id) {
      setupProgress.since = { id: stage.id, at: Date.now(), done: stage.done };
    }
    setupProgress.progress = next;
    if (next.completedAt && readCelebrated() !== next.completedAt) {
      celebrating = true;
    }
    // FL-1800: a finished setup, or a server with none running, ends the polling. An inactive answer can come
    // before Manager starts setup, so that one is asked again when the socket reconnects or the tab is shown.
    if (next.completedAt || !next.active) {
      stopPolling();
    }
  };

  /**
   * Only the newest answer is shown, across pages: a slow poll, or one from a page that has gone, must not undo a later
   * answer or a pause. Returns whether this answer was shown.
   */
  const latest = async (request: Promise<LibrarySetupProgressDto>) => {
    const id = ++setupProgress.requested;
    const next = await request;
    if (id <= setupProgress.applied) {
      return false;
    }
    setupProgress.applied = id;
    show(next);
    return true;
  };
  /** An action's answer that lost to a newer one (asked before the action took effect) asks again. */
  const afterAction = async (request: Promise<LibrarySetupProgressDto>) => {
    if (!(await latest(request))) {
      await latest(getLibrarySetupProgress());
    }
  };

  let lastAsked = 0;
  const load = async () => {
    if (loading) {
      return;
    }
    loading = true;
    lastAsked = Date.now();
    try {
      await latest(getLibrarySetupProgress());
    } catch {
      // A restart or a dropped connection: the next poll asks again.
    } finally {
      loading = false;
    }
  };

  const act = async (work: () => Promise<unknown>) => {
    if (!progress || busy) {
      return;
    }
    busy = true;
    try {
      await work();
    } catch (error) {
      handleError(error, $t('setup_bar_action_error'));
    } finally {
      busy = false;
    }
  };
  const togglePause = () =>
    act(() => afterAction(pauseLibrarySetup({ librarySetupPauseDto: { paused: !progress!.paused } })));
  // A file check or scan that ended early can be run again; setup carries on meanwhile (Library Care says why).
  const retry = () =>
    act(async () => {
      await beginLibrarySetup();
      await latest(getLibrarySetupProgress());
    });

  // The owner would rather let the server run: held work starts, and this bar and the phone step stop asking.
  const dismiss = () =>
    act(async () => {
      const confirmed = await confirmFrameleaf({
        title: $t('setup_bar_dismiss_title'),
        prompt: $t('setup_bar_dismiss_prompt'),
        confirmText: $t('setup_bar_dismiss'),
      });
      if (!confirmed) {
        return;
      }
      await dismissLibrarySetup();
      open = false;
      await latest(getLibrarySetupProgress());
    });

  const closeCelebration = () => {
    celebrating = false;
    try {
      localStorage.setItem(CELEBRATED, progress?.completedAt ?? '');
    } catch {
      // Without storage the window may open again on the next visit; nothing else depends on it.
    }
  };

  $effect(() => {
    if (!authManager.authenticated || !authManager.user?.isAdmin) {
      return;
    }
    // FL-1800: a hidden tab asks nothing, and asks at once when it is shown again
    const start = () => {
      stopPolling();
      if (isTabHidden()) {
        return;
      }
      void load();
      timer = setInterval(() => void load(), POLL_MS);
    };
    // a finished setup stays finished for this page; one not running yet may have been started since
    const resume = () => {
      if (!untrack(() => setupProgress.progress?.completedAt)) {
        start();
      }
    };
    const onVisibility = () => (isTabHidden() ? stopPolling() : resume());
    start();
    document.addEventListener('visibilitychange', onVisibility);
    // subscribing reads and writes the event manager's own state, which must not re-run this effect
    // FL-1794: setup starting puts work in the queues, which the server announces; ask then, but rarely
    const onQueues = () => {
      if (timer === undefined && !isTabHidden() && Date.now() - lastAsked >= STARTED_CHECK_MS) {
        resume();
      }
    };
    const unsubscribe = untrack(() => eventManager.on({ WebsocketConnect: resume, QueueProgress: onQueues }));
    return () => {
      stopPolling();
      unsubscribe();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  });

  // Pages size themselves from --fl-topbar-height, which adds this bar's height (app.css).
  $effect(() => {
    document.documentElement.style.setProperty('--fl-setup-bar-height', visible ? `${setupProgress.height}px` : '0px');
  });
  onDestroy(() => document.documentElement.style.removeProperty('--fl-setup-bar-height'));
</script>

{#if visible && progress}
  <div
    class="fl-setup-bar"
    class:is-paused={progress.paused}
    class:is-attention={attention}
    bind:clientHeight={setupProgress.height}
    use:clickOutside={{ onOutclick: () => (open = false), onEscape: () => (open = false) }}
  >
    <Icon
      icon={attention ? mdiAlertCircleOutline : progress.paused ? mdiPauseCircleOutline : mdiProgressClock}
      size="18"
      class="fl-setup-bar-icon"
      aria-hidden={true}
    />
    <p class="fl-setup-bar-text" role="status">
      <strong>
        {attention
          ? $t('setup_bar_attention_title')
          : progress.paused
            ? $t('setup_bar_paused_title')
            : $t('setup_bar_title')}
      </strong>
      <span class="fl-setup-bar-detail">
        {#if attention}
          {$t('setup_bar_identity_attention_detail')}
        {:else if current && current.total > 0}
          {$t('setup_bar_progress', {
            values: {
              stage: stageTitle(current.id),
              done: current.done.toLocaleString($locale),
              total: current.total.toLocaleString($locale),
            },
          })}
        {:else if current}
          {stageTitle(current.id)}
        {/if}
        {#if attention}
          <!-- The attention line says it all. -->
        {:else if current?.heldForNight}
          · {tonight(current)}
        {:else if secondsLeft !== null}
          · {timeLeft(secondsLeft)}
        {/if}
      </span>
      {#if current && !attention}
        <span class="fl-setup-bar-percent">{percent}%</span>
      {/if}
    </p>
    {#if checkProblem}
      <a class="fl-setup-bar-flag" href={Route.libraryCare()}>
        <Icon icon={mdiAlertCircleOutline} size="16" aria-hidden={true} />
        {$t('setup_bar_check_problem')}
      </a>
    {:else if progress.flagged > 0}
      <a class="fl-setup-bar-flag" href={Route.libraryCare()}>
        <Icon icon={mdiAlertCircleOutline} size="16" aria-hidden={true} />
        {$t('setup_bar_flagged', { values: { count: progress.flagged } })}
      </a>
    {/if}
    {#if current}
      <div
        class="fl-setup-bar-progress"
        role="progressbar"
        aria-label={stageTitle(current.id)}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
      >
        <span style:width="{part * 100}%"></span>
      </div>
    {/if}
    <div class="fl-setup-bar-actions">
      {#if checkProblem}
        <button type="button" class="button" disabled={busy} onclick={retry}>
          {$t('setup_bar_check_again')}
        </button>
      {/if}
      {#if !attention}
        <button type="button" class="button fl-setup-bar-pause" disabled={busy} onclick={togglePause}>
          <Icon icon={progress.paused ? mdiPlay : mdiPause} size="18" aria-hidden={true} />
          {progress.paused ? $t('resume') : $t('pause')}
        </button>
      {/if}
      <button
        type="button"
        class="button"
        aria-expanded={open}
        aria-controls="fl-setup-bar-panel"
        onclick={() => (open = !open)}
      >
        {$t('details')}
        <Icon icon={open ? mdiChevronUp : mdiChevronDown} size="18" aria-hidden={true} />
      </button>
    </div>

    {#if open}
      <section class="fl-setup-bar-panel" id="fl-setup-bar-panel" aria-label={$t('setup_bar_title')}>
        {#if attention}
          <p>{$t('setup_bar_identity_attention_detail')}</p>
        {/if}
        {#if progress.stages.length > 0}
          <ol>
            <li class="is-done">
              <Icon icon={mdiCheckCircle} size="18" class="fl-setup-stage-icon" aria-hidden={true} />
              <div>
                <div class="fl-setup-stage-head">
                  <strong>{$t('setup_bar_stage_import')}</strong>
                  <span>{$t('setup_bar_status_done')}</span>
                </div>
                <p>
                  {$t('setup_bar_stage_import_detail', { values: { count: progress.items.toLocaleString($locale) } })}
                </p>
              </div>
            </li>
            {#each progress.stages as stage (stage.id)}
              {@const share = stage.total > 0 ? stage.done / stage.total : 0}
              {@const partial =
                hasWork(stage) && share > 0 && share < 1 && stage.status !== LibrarySetupStageStatus.Done}
              <li
                class:is-done={stage.status === LibrarySetupStageStatus.Done}
                class:is-running={stage.status === LibrarySetupStageStatus.Running}
                class:is-waiting={stage.status === LibrarySetupStageStatus.Waiting}
                class:is-early={endedEarly(stage)}
              >
                <Icon
                  icon={!hasWork(stage)
                    ? mdiPauseCircleOutline
                    : endedEarly(stage)
                      ? mdiAlertCircleOutline
                      : statusIcon[stage.status]}
                  size="18"
                  class="fl-setup-stage-icon"
                  aria-hidden={true}
                />
                <div>
                  <div class="fl-setup-stage-head">
                    <strong>{stageTitle(stage.id)}</strong>
                    <span
                      >{endedEarly(stage)
                        ? $t('setup_bar_status_ended_early')
                        : partial
                          ? `${Math.floor(share * 100)}%`
                          : !hasWork(stage)
                            ? $t('setup_bar_status_disabled')
                            : $t(`setup_bar_status_${stage.status}`)}</span
                    >
                  </div>
                  <!-- FL-1265: a check that ended early never stops setup; Library care lists the files it missed. -->
                  <p>
                    {endedEarly(stage) ? $t('setup_bar_stage_check_ended_early') : stageDetail(stage)}
                  </p>
                  {#if endedEarly(stage)}
                    <a class="fl-setup-stage-link" href={Route.libraryCare()}>{$t('setup_bar_check_problem_link')}</a>
                  {/if}
                  {#if stage.heldForNight && stage.disabled}
                    <!-- Only videos are saved for the night; AI processing stays off. -->
                    <p>{$t('setup_bar_stage_search_disabled')}</p>
                  {/if}
                  {#if partial}
                    <div class="fl-setup-bar-progress is-stage" aria-hidden="true">
                      <span style:width="{share * 100}%"></span>
                    </div>
                  {/if}
                </div>
              </li>
            {/each}
          </ol>
        {/if}
        <footer>
          <p>
            {attention
              ? $t('setup_bar_footer_stopped')
              : progress.paused
                ? $t('setup_bar_footer_paused')
                : $t('setup_bar_footer')}
          </p>
          <!-- Check again, and Pause or Resume, again where the details are. -->
          {#if checkProblem}
            <button type="button" class="button fl-setup-bar-panel-pause" disabled={busy} onclick={retry}>
              <Icon icon={mdiRefresh} size="18" aria-hidden={true} />
              {$t('setup_bar_check_again')}
            </button>
          {/if}
          {#if !attention}
            <button type="button" class="button fl-setup-bar-panel-pause" disabled={busy} onclick={togglePause}>
              <Icon icon={progress.paused ? mdiPlay : mdiPause} size="18" aria-hidden={true} />
              {progress.paused ? $t('resume') : $t('pause')}
            </button>
          {/if}
          <a class="button" href={Route.libraryCare()}>
            {$t('setup_bar_library_care')}
            <Icon icon={mdiChevronRight} size="18" aria-hidden={true} />
          </a>
        </footer>
        <!-- For an owner who would rather let the server run than follow setup. -->
        <div class="fl-setup-bar-dismiss">
          <button type="button" class="button" disabled={busy} onclick={dismiss}>{$t('setup_bar_dismiss')}</button>
        </div>
      </section>
    {/if}
  </div>
{/if}

{#if celebrating && progress}
  <!-- Loaded only when it opens: it shows once per library. -->
  {#await import('$lib/components/frameleaf/SetupComplete.svelte') then { default: SetupComplete }}
    <SetupComplete {progress} onClose={closeCelebration} />
  {/await}
{/if}

<style>
  /* One row above the top bar, on the bar's own gutters (TopBar.svelte .fl-topbar-grid). */
  .fl-setup-bar {
    position: relative;
    z-index: 30;
    display: flex;
    align-items: center;
    gap: var(--fl-space-4);
    min-height: 52px;
    padding: var(--fl-space-2) max(1.5rem, var(--fl-safe-right)) var(--fl-space-2) max(1.125rem, var(--fl-safe-left));
    border-bottom: 1px solid var(--fl-border);
    background: color-mix(in srgb, var(--fl-accent), var(--fl-panel) 92%);
    color: var(--fl-text);
  }
  .fl-setup-bar :global(.fl-setup-bar-icon) {
    flex-shrink: 0;
    color: var(--fl-accent);
  }
  .fl-setup-bar.is-paused :global(.fl-setup-bar-icon) {
    color: var(--fl-muted);
  }
  .fl-setup-bar.is-attention {
    background: color-mix(in srgb, var(--fl-warning), var(--fl-panel) 88%);
  }
  .fl-setup-bar.is-attention :global(.fl-setup-bar-icon) {
    color: var(--fl-warning);
  }
  .fl-setup-bar-text {
    display: flex;
    align-items: baseline;
    gap: var(--fl-space-3);
    min-width: 0;
    margin: 0;
  }
  .fl-setup-bar-text strong {
    font-weight: 600;
    white-space: nowrap;
  }
  .fl-setup-bar-detail {
    overflow: hidden;
    color: var(--fl-muted);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .fl-setup-bar-percent {
    display: none;
    color: var(--fl-muted);
    font-variant-numeric: tabular-nums;
  }
  .fl-setup-bar-flag {
    display: inline-flex;
    flex-shrink: 0;
    align-items: center;
    gap: var(--fl-space-2);
    min-height: 34px;
    padding: 0 var(--fl-space-1);
    color: var(--fl-warning);
    white-space: nowrap;
  }
  .fl-setup-bar-flag:hover {
    text-decoration: underline;
  }
  .fl-setup-bar-progress {
    flex: 1;
    min-width: 120px;
    height: 6px;
    overflow: hidden;
    border-radius: 999px;
    background: color-mix(in srgb, var(--fl-text), transparent 88%);
  }
  .fl-setup-bar-progress span {
    display: block;
    height: 100%;
    border-radius: inherit;
    background: var(--fl-accent);
    transition: width 240ms cubic-bezier(0.2, 0.7, 0.2, 1);
  }
  .fl-setup-bar.is-attention .fl-setup-bar-progress span {
    background: var(--fl-warning);
  }
  .fl-setup-bar.is-paused .fl-setup-bar-progress span {
    background: var(--fl-muted);
  }
  .fl-setup-bar-actions {
    display: flex;
    flex-shrink: 0;
    align-items: center;
    gap: var(--fl-space-2);
    margin-inline-start: auto;
  }

  /* Details: a panel under the bar, aligned with its right gutter. */
  .fl-setup-bar-panel {
    position: absolute;
    top: calc(100% + 8px);
    inset-inline-end: 24px;
    width: min(440px, calc(100vw - 32px));
    padding: var(--fl-space-5);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
    background: var(--fl-panel);
    box-shadow: var(--fl-shadow-2);
  }
  .fl-setup-bar-panel ol {
    display: grid;
    gap: var(--fl-space-4);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .fl-setup-bar-panel li {
    display: grid;
    grid-template-columns: 18px 1fr;
    gap: var(--fl-space-3);
  }
  .fl-setup-bar-panel :global(.fl-setup-stage-icon) {
    margin-top: 1px; /* fl-tokens-allow: hairline under the 2px step */
    color: var(--fl-muted);
  }
  .fl-setup-bar-panel li.is-done :global(.fl-setup-stage-icon),
  .fl-setup-bar-panel li.is-running :global(.fl-setup-stage-icon) {
    color: var(--fl-accent);
  }
  /* The check that ended early: amber, like other things that need a look. */
  .fl-setup-bar-panel li.is-early :global(.fl-setup-stage-icon),
  .fl-setup-bar-panel li.is-early .fl-setup-stage-head span {
    color: var(--fl-warning);
  }
  .fl-setup-stage-link {
    display: inline-block;
    margin-top: var(--fl-space-2);
    color: var(--fl-accent);
    font-size: 12px;
    font-weight: 500;
  }
  .fl-setup-stage-head {
    display: flex;
    justify-content: space-between;
    gap: var(--fl-space-3);
  }
  .fl-setup-stage-head span {
    color: var(--fl-muted);
    font-variant-numeric: tabular-nums;
  }
  .fl-setup-bar-panel li p {
    margin: var(--fl-space-1) 0 0;
    color: var(--fl-muted);
    font-size: 12px;
  }
  .fl-setup-bar-progress.is-stage {
    height: 4px;
    margin-top: var(--fl-space-2);
  }
  .fl-setup-bar-panel li.is-waiting strong {
    color: var(--fl-muted);
    font-weight: 500;
  }
  .fl-setup-bar-panel footer {
    display: flex;
    align-items: center;
    gap: var(--fl-space-4);
    margin-top: var(--fl-space-5);
    padding-top: var(--fl-space-4);
    border-top: 1px solid var(--fl-border);
  }
  .fl-setup-bar-panel footer p {
    flex: 1;
    margin: 0;
    color: var(--fl-muted);
    font-size: 12px;
  }
  .fl-setup-bar-dismiss {
    display: flex;
    justify-content: flex-end;
    margin-top: var(--fl-space-3);
  }
  .fl-setup-bar-dismiss .button {
    color: var(--fl-muted);
  }
  /* Pause and Resume, or Retry, again where the details are (approved design, 2026-11-04). */
  .fl-setup-bar-panel .fl-setup-bar-panel-pause {
    display: inline-flex;
  }

  /* Narrow windows: the stage moves into Details; the percent and a thin line along the bottom stay. */
  @media (max-width: 1000px) {
    .fl-setup-bar-detail {
      display: none;
    }
    .fl-setup-bar-percent {
      display: inline;
    }
  }
  @media (max-width: 700px) {
    .fl-setup-bar {
      gap: var(--fl-space-3);
      padding: var(--fl-space-2) max(1rem, var(--fl-safe-right)) var(--fl-space-2) max(1rem, var(--fl-safe-left));
    }
    .fl-setup-bar-flag,
    .fl-setup-bar-actions .fl-setup-bar-pause {
      display: none;
    }
    .fl-setup-bar-progress:not(.is-stage) {
      position: absolute;
      inset-inline: 0;
      bottom: -1px;
      height: 3px;
      border-radius: 0;
    }
    .fl-setup-bar-panel {
      inset-inline-end: 16px;
    }
    .fl-setup-bar-panel footer {
      flex-wrap: wrap;
    }
    .fl-setup-bar-panel footer p {
      flex-basis: 100%;
    }
  }
</style>
