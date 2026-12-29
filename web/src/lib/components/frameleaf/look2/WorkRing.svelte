<script lang="ts">
  import WorkBar from '$lib/components/frameleaf/look2/WorkBar.svelte';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import {
    ACTIVITY_STAGE_KEYS,
    buildActivityList,
    formatActivityDuration,
    isShownAsCloudWork,
    activityEtaSeconds,
    activityIndicatorState,
  } from '$lib/frameleaf/activity';
  import { activitySession } from '$lib/frameleaf/activity-session.svelte';
  import { arrivalProgress, arrivalTitle, buildArrivals } from '$lib/frameleaf/arrivals';
  import { cloudWorkSession } from '$lib/frameleaf/cloud-work-session.svelte';
  import { libraryBulkOperations } from '$lib/frameleaf/library-bulk-operations.svelte';
  import { setAllWorkPaused } from '$lib/frameleaf/pause-work';
  import { runningJobsSession } from '$lib/frameleaf/running-jobs-session.svelte';
  import { spokenWordsSession } from '$lib/frameleaf/spoken-words-session.svelte';
  import { arrivalLine, besideArrivals, buildWorkAnswer, featureEtaSeconds } from '$lib/frameleaf/work-answer';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { downloadManager } from '$lib/managers/download-manager.svelte';
  import { Route } from '$lib/route';
  import { uploadAssetsStore } from '$lib/stores/upload';
  import { handleError } from '$lib/utils/handle-error';
  import { Icon } from '@frameleaf/ui';
  import { mdiAlertCircleOutline, mdiPause, mdiPlay, mdiProgressClock } from '@mdi/js';
  import { DateTime } from 'luxon';
  import { onMount, untrack } from 'svelte';
  import { locale, type Translations } from 'svelte-i18n';
  import { t } from '$lib/frameleaf/american';

  /**
   * The ring beside the bell (FL-2491, prototype `WorkRing`): always there, so Activity is always in the same place.
   * It says what Activity says. Only an administrator's is about the server's work; everybody else's is about their
   * own jobs, uploads and videos.
   */
  let open = $state(false);
  let root = $state<HTMLElement>();
  let button = $state<HTMLButtonElement>();
  let panel = $state<HTMLElement>();
  let pausing = $state(false);
  const titleId = $props.id();

  const isAdmin = $derived(authManager.authenticated && authManager.user.isAdmin);
  $effect(() => {
    if (isAdmin) {
      return untrack(() => {
        const stops = [runningJobsSession.watch(), cloudWorkSession.watch()];
        return () => {
          for (const stop of stops) {
            stop();
          }
        };
      });
    }
  });
  onMount(() => activitySession.watch());
  onMount(() => spokenWordsSession.watch());

  const cloudWork = $derived(isAdmin ? cloudWorkSession.rows : []);
  const cloudIds = $derived(new Set(cloudWork.map((row) => row.operationId)));
  const items = $derived(
    buildActivityList({
      operations: activitySession.operations,
      uploads: $uploadAssetsStore,
      downloads: [...downloadManager.assets.entries()],
      bulk: libraryBulkOperations.operations,
    }).filter((item) => !isShownAsCloudWork(item, cloudIds)),
  );
  const summary = $derived(runningJobsSession.summary);
  const spokenWords = $derived(summary.spokenWords ?? spokenWordsSession.own);
  const settling = $derived(activitySession.loading || (isAdmin && runningJobsSession.loading));
  const answer = $derived(
    buildWorkAnswer(
      {
        summary,
        items,
        cloudWork,
        stale:
          activitySession.unreachable ||
          spokenWordsSession.unread ||
          (isAdmin && (runningJobsSession.unreachable || cloudWorkSession.unreachable)),
        spokenWords,
        spokenLooks: spokenWordsSession.looks,
      },
      $t,
      $locale ?? undefined,
    ),
  );
  const title = $derived(settling && answer.status === 'idle' ? $t('frameleaf_activity_title') : answer.title);
  const label = $derived(
    [
      `${$t('frameleaf_activity_title')}: ${title}`,
      ...(answer.look > 0 && answer.status !== 'attention'
        ? [$t('frameleaf_activity_work_attention', { values: { count: answer.look } })]
        : []),
    ].join('. '),
  );
  const timeLeft = (seconds: number | null) =>
    seconds === null
      ? ''
      : $t('frameleaf_activity_time_left', { values: { time: formatActivityDuration(seconds, $locale ?? undefined) } });

  /** What is moving, the viewer's own first. */
  const rows = $derived.by(() => {
    const arrivals = buildArrivals(summary);
    return [
      ...items
        .filter((item) => item.running)
        .map((item) => ({
          id: item.id,
          title: item.titleKey ? $t(item.titleKey) : item.title,
          line: timeLeft(activityEtaSeconds(item, Date.now())) || $t(item.statusKey),
          progress: item.progress,
        })),
      ...arrivals.map((arrival) => ({
        id: arrival.run.id,
        title: arrivalTitle(arrival, $t),
        line: arrivalLine(arrival, summary, $t, $locale ?? undefined),
        progress: arrivalProgress(arrival),
      })),
      ...cloudWork
        .filter((row) => row.stage === 'running')
        .map((row) => ({
          id: row.id,
          title: $t(row.titleKey),
          line: $t(ACTIVITY_STAGE_KEYS.running),
          progress: row.progress,
        })),
      ...besideArrivals(answer.features, arrivals)
        .filter((row) => row.state === 'running')
        .map((row) => ({
          id: row.feature.id as string,
          title: $t(`frameleaf_work_feature_${row.feature.id}` as Translations),
          line:
            timeLeft(featureEtaSeconds(row, summary, spokenWords)) ||
            $t('frameleaf_bgwork_left', { values: { count: row.left } }),
          progress: row.total ? Math.floor(((row.done ?? 0) / row.total) * 100) : null,
        })),
    ].slice(0, 3);
  });
  const ring = $derived(
    activityIndicatorState(items, [...answer.serverWork, ...cloudWork]).progress ??
      rows.find(({ progress }) => progress !== null)?.progress,
  );

  const backedUp = $derived(isAdmin ? cloudWorkSession.status?.lastSuccessAt : null);
  const pauseAll = async (isPaused: boolean) => {
    pausing = true;
    try {
      await setAllWorkPaused(isPaused);
    } catch (error) {
      handleError(error, $t('errors.something_went_wrong'));
    } finally {
      pausing = false;
      await runningJobsSession.refreshAfterChange();
    }
  };

  const close = (returnFocus = false) => {
    open = false;
    if (returnFocus) {
      button?.focus();
    }
  };
  $effect(() => {
    if (!open) {
      return;
    }
    panel?.focus();
    const onDown = ({ target }: MouseEvent) => {
      if (target instanceof Node && !root?.contains(target)) {
        close();
      }
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  });
</script>

<!-- svelte-ignore a11y_no_static_element_interactions (Escape closes it from anywhere inside) -->
<div
  bind:this={root}
  class="fl2-ring-wrap"
  onkeydown={(event) => {
    if (open && event.key === 'Escape') {
      event.stopPropagation();
      close(true);
    }
  }}
>
  <button
    bind:this={button}
    type="button"
    class="fl2-ring"
    class:is-open={open}
    {title}
    aria-label={label}
    aria-haspopup="dialog"
    aria-expanded={open}
    data-testid="frameleaf-work-ring"
    onclick={() => (open = !open)}
  >
    {#if answer.tone === 'busy' || answer.tone === 'look'}
      <svg viewBox="0 0 22 22" width="22" height="22" aria-hidden="true">
        <circle cx="11" cy="11" r="8" />
        <circle
          cx="11"
          cy="11"
          r="8"
          pathLength="100"
          stroke-dasharray="{ring ?? 25} 100"
          transform="rotate(-90 11 11)"
        />
      </svg>
    {:else}
      <Icon icon={settling ? mdiProgressClock : answer.icon} size="22" aria-hidden="true" />
    {/if}
    {#if answer.look > 0}<i></i>{/if}
  </button>
  {#if open}
    <div bind:this={panel} class="fl2-ring-pop" role="dialog" aria-labelledby={titleId} tabindex="-1">
      <h2 id={titleId}>{title}</h2>
      <!-- what needs a look is on the page, not in here -->
      {#if !settling && answer.status !== 'attention'}<p>{answer.body}</p>{/if}
      {#if rows.length > 0}
        <ul>
          {#each rows as row (row.id)}
            <li>
              <strong>{row.title}</strong>
              <small>{row.line}</small>
              {#if row.progress !== null}
                <WorkBar
                  label={$t('frameleaf_activity_progress_for', { values: { name: row.title } })}
                  value={row.progress}
                />
              {/if}
            </li>
          {/each}
        </ul>
      {/if}
      {#if answer.look > 0 && answer.status !== 'attention'}
        <p class="fl2-ring-look">
          <Icon icon={mdiAlertCircleOutline} size="18" aria-hidden />
          {$t('frameleaf_activity_work_attention', { values: { count: answer.look } })}
        </p>
      {/if}
      <p>
        {backedUp
          ? $t('frameleaf_ring_backed_up', {
              values: { when: DateTime.fromISO(backedUp, { locale: $locale ?? undefined }).toRelative() ?? '' },
            })
          : $t('frameleaf_status_safe_sub')}
      </p>
      <footer>
        {#if summary.canManageQueues && answer.canResume}
          <Button variant="primary" disabled={pausing} onclick={() => void pauseAll(false)}>
            <Icon icon={mdiPlay} size="18" aria-hidden />{$t('frameleaf_bgwork_resume_everything')}
          </Button>
        {:else if summary.canManageQueues && (answer.serverWork.length > 0 || (summary.spokenWords?.waiting ?? 0) > 0)}
          <Button disabled={pausing} onclick={() => void pauseAll(true)}>
            <Icon icon={mdiPause} size="18" aria-hidden />{$t('frameleaf_activity_work_pause_all')}
          </Button>
        {/if}
        <a class="fl2-ring-go" href={Route.activity()} onclick={() => close()}>{$t('frameleaf_activity_open')}</a>
      </footer>
    </div>
  {/if}
</div>

<style>
  .fl2-ring-wrap {
    position: relative;
    flex: none;
  }
  .fl2-ring {
    position: relative;
    display: grid;
    place-items: center;
    width: 44px;
    height: 44px;
    padding: 0;
    border: 0;
    border-radius: 14px;
    background: none;
    color: var(--fl-text);
    cursor: pointer;
  }
  .fl2-ring:is(:hover, .is-open) {
    background: var(--fl-raised);
  }
  circle {
    fill: none;
    stroke: color-mix(in srgb, var(--fl-text) 32%, transparent);
    stroke-width: 2.5;
  }
  circle + circle {
    stroke: var(--fl-accent);
    stroke-linecap: round;
    transition: stroke-dasharray var(--fl-duration) linear;
  }
  .fl2-ring > i {
    position: absolute;
    top: var(--fl-space-2);
    right: var(--fl-space-2);
    width: 9px;
    height: 9px;
    border-radius: 50%;
    background: var(--fl-warning);
  }
  .fl2-ring-pop {
    position: absolute;
    inset: calc(100% + var(--fl-space-2)) 0 auto auto;
    z-index: var(--fl-z-menu);
    box-sizing: border-box;
    width: 360px;
    max-width: calc(100vw - var(--fl-space-6));
    padding: var(--fl-space-4) var(--fl-space-5) var(--fl-space-3h);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-shape-card);
    background: var(--fl-overlay);
    color: var(--fl-text);
    box-shadow: var(--fl-shadow-3);
    outline: none;
  }
  h2 {
    margin: 0;
    font-size: var(--fl-font-headline);
    font-weight: 650;
    letter-spacing: -0.015em;
  }
  p {
    margin: var(--fl-space-1) 0 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
    line-height: 1.45;
  }
  ul {
    margin: var(--fl-space-3h) 0 0;
    padding: 0;
    list-style: none;
  }
  li {
    padding: var(--fl-space-2) 0;
    font-size: var(--fl-font-callout);
  }
  li strong {
    display: block;
    font-weight: 600;
  }
  li small {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .fl2-ring-look {
    display: flex;
    gap: var(--fl-space-2);
    margin-top: var(--fl-space-2h);
    color: var(--fl-text);
  }
  .fl2-ring-look :global(svg) {
    flex: none;
    color: var(--fl-warning);
  }
  footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-top: var(--fl-space-3);
  }
  footer :global(.fl-control:not(.primary)) {
    border: 0;
    border-radius: var(--fl-shape-chip);
    background: var(--fl-raised);
    font-size: var(--fl-font-callout);
  }
  .fl2-ring-go {
    display: inline-flex;
    align-items: center;
    min-height: 40px;
    margin-inline-start: auto;
    padding: 0 var(--fl-space-3h);
    border-radius: var(--fl-shape-chip);
    background: var(--fl-raised);
    color: var(--fl-text);
    font-size: var(--fl-font-callout);
    font-weight: 600;
    text-decoration: none;
  }
  .fl2-ring-go:hover {
    background: var(--fl-hover);
  }
  /* A phone's menu lists Activity at the top already, and the bell says what is running. */
  @media (max-width: 700px) {
    .fl2-ring-wrap {
      display: none;
    }
  }
</style>
