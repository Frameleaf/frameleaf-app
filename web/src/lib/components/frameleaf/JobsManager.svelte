<script lang="ts">
  import EmptyRow from '$lib/components/frameleaf/EmptyRow.svelte';
  import EmptyState from '$lib/components/frameleaf/EmptyState.svelte';
  import { formatDateTime } from '$lib/frameleaf/date-format';
  import { formatCount } from '$lib/frameleaf/number-format';
  import DurableRuns from '$lib/components/frameleaf/jobs/DurableRuns.svelte';
  import { readingKey } from '$lib/frameleaf/reading-direction';
  import { motionScrollBehavior, reveal } from '$lib/frameleaf/motion';
  /**
   * The Job manager (FL-71): the design template's `JobsManager.jsx` (`jobs-manager.css`) in
   * Compute & jobs → Queues & jobs, on the server's real queues. It replaces Immich's queue cards
   * and queue page, keeping every command they had:
   *
   * - header: All queues (in a queue), Resume n paused, Concurrency (the template's concurrency
   *   dialog on the central settings draft, with its pending count), Enrichment tasks and the
   *   primary Create job (the template's maintenance job dialog);
   * - the four metrics, the search/category/status filters and the queue table with each queue's
   *   status, counts, workers and pause/resume;
   * - one queue (`?queue=<slug>`, `&tab=`): its pause/resume and start commands (run missing,
   *   reprocess all, refresh faces), the Active/Waiting/Failed/History job tabs listed from the
   *   server with each job's attempts and last error, Clear waiting jobs, Remove failed records,
   *   and the jobs-over-time graph;
   * - the template's "Queue action history": the commands sent from this device.
   *
   * Every queue command, from the page or the command palette, goes through the template's review
   * (what it does, scope, affected now); the destructive ones ask for an acknowledgement, which
   * also covers the face reset confirmation. The failed tab has "Retry failed" (`JobsManager.jsx`
   * 715-727) and each job names its Account and Worker (758-796, 941-948) from the server. The
   * Account filter (341-355, 398-401, 838-840) narrows the counts and the job list to one account's
   * items: the server counts up to 1,000 jobs of each state per queue, and the page says when a count
   * is a lower bound. Queue controls and concurrency still affect every account.
   */
  import { goto } from '$app/navigation';
  import { gotoWithFocusAndScroll } from '$lib/utils/navigation';
  import { page } from '$app/state';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import RunOneDialog from '$lib/components/frameleaf/RunOneDialog.svelte';
  import CloudBackgroundWork from '$lib/components/frameleaf/cloud/CloudBackgroundWork.svelte';
  import BackgroundWorkEveryday, {
    type FeatureAction,
    type FeatureParts,
  } from '$lib/components/frameleaf/jobs/BackgroundWorkEveryday.svelte';
  import SegmentedControl from '$lib/components/frameleaf/SegmentedControl.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import { featureOfQueue, workFeature, type WorkFeature, type WorkFeatureId } from '$lib/frameleaf/work-features';
  import type { OverviewTask } from '$lib/components/frameleaf/jobs/BackgroundWorkOverview.svelte';
  import KitPage from '$lib/components/frameleaf/settings/kit/KitPage.svelte';
  import JobsAdvancedList, { type AdvancedParts } from '$lib/components/frameleaf/jobs/JobsAdvancedList.svelte';
  import WorkBar from '$lib/components/frameleaf/look2/WorkBar.svelte';
  import { workPercent } from '$lib/frameleaf/look2-work';
  import { look } from '$lib/frameleaf/look.svelte';
  import type { WorkPageParts } from '$lib/frameleaf/work-page';
  import { setAllWorkPaused, setFeaturePaused } from '$lib/frameleaf/pause-work';
  import { runningJobsSession } from '$lib/frameleaf/running-jobs-session.svelte';
  import { buildWorkAnswer, SPOKEN_WORDS_FEATURE } from '$lib/frameleaf/work-answer';
  import JobsConcurrencyDialog from '$lib/components/frameleaf/jobs/JobsConcurrencyDialog.svelte';
  import JobsCreateDialog from '$lib/components/frameleaf/jobs/JobsCreateDialog.svelte';
  import JobsEnrichmentDialog from '$lib/components/frameleaf/jobs/JobsEnrichmentDialog.svelte';
  import QueueStorageMigrationDescription from '$lib/components/frameleaf/jobs/QueueStorageMigrationDescription.svelte';
  import { newRequestKey } from '$lib/frameleaf/request-key';
  import {
    historyFor,
    JOB_HISTORY_SHOWN,
    readJobHistory,
    recordJobHistory,
    type JobHistoryEntry,
  } from '$lib/frameleaf/job-history';
  import {
    FAILED_CLEAN_LIMIT,
    isFeatureOff,
    isJobTab,
    JOB_QUEUES,
    JOB_TAB_STATUSES,
    JOB_TABS,
    jobCounts,
    jobNameKey,
    jobQueue,
    jobQueueStatus,
    jobTabCount,
    searchTerms,
    startBlocked,
    sumJobCounts,
    manualJobKey,
    type JobQueueDefinition,
    type JobQueueStatus,
    type JobTab,
    MANUAL_JOBS,
    type ManualJobDefinition,
    PROBLEM_KEYS,
    PROBLEMS_AT_RISK,
  } from '$lib/frameleaf/job-queues';
  import type { EnrichmentTaskAction } from '$lib/frameleaf/enrichment-tasks';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import { getSystemConfigDraft } from '$lib/frameleaf/system-config-draft.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { queueManager } from '$lib/managers/queue-manager.svelte';
  import { fromQueueSlug, Route } from '$lib/route';
  import { eventManager } from '$lib/managers/event-manager.svelte';
  import {
    handleClearFailedJobs,
    handleClearWaitingJobs,
    handlePauseQueue,
    handleResumeQueue,
    handleRetryFailedJobs,
  } from '$lib/services/queue.service';
  import { locale } from '$lib/stores/preferences.store';
  import { OpenQueryParam } from '$lib/constants';
  import { getServerErrorMessage } from '$lib/utils/handle-error';
  import {
    createJob,
    deferImageDescriptionRequeue,
    getAssetInfo,
    getImageDescriptionRequeueEstimate,
    getAnalyticsScopes,
    getQueueInternalJobs,
    getQueueJobs,
    getQueueOverview,
    retryQueueJob,
    runQueueOnOne,
    startQueueJob,
    getQueueOwnerStatistics,
    QueueCommand,
    QueueJobWorkerKind,
    LookView,
    ManualJobName,
    QueueName,
    runQueueCommandLegacy,
    type QueueJobResponseDto,
    QueueJobStatus,
    type QueueOwnerStatisticsResponseDto,
    type QueueResponseDto,
    type QueueStatisticsDto,
    searchUsersAdmin,
    triggerImageDescriptionRequeue,
    triggerSmartAlbumReevaluate,
    type SmartAlbumBuiltInKind,
    type UserAdminResponseDto,
    type AssetResponseDto,
  } from '@frameleaf/sdk';
  import { CommandPaletteDefaultProvider, Icon, type ActionItem } from '@frameleaf/ui';
  import {
    mdiAccountMultipleOutline,
    mdiAlertCircleOutline,
    mdiArrowLeft,
    mdiCheckCircleOutline,
    mdiChevronRight,
    mdiClockOutline,
    mdiClose,
    mdiCloudOutline,
    mdiCogOutline,
    mdiDeleteSweepOutline,
    mdiDesktopTowerMonitor,
    mdiHistory,
    mdiImageSearchOutline,
    mdiMagnify,
    mdiPause,
    mdiPlay,
    mdiPlus,
    mdiAlertOutline,
    mdiRedo,
    mdiShieldCheckOutline,
    mdiTuneVariant,
  } from '@mdi/js';
  import { onDestroy, onMount, untrack, type Snippet } from 'svelte';
  import { json, type Translations } from 'svelte-i18n';
  import { t } from '$lib/frameleaf/american';

  /** 2.0's Computers and Work (FL-2542) is laid out by its section, from what this page knows. */
  let { page: workPage }: { page?: Snippet<[WorkPageParts]> } = $props();

  onMount(() => queueManager.listen());

  // ---- the template's Account filter (JobsManager.jsx 341-355) ----------------------------------

  // The account is chosen once, in the command center's "Viewing" picker (`?scope=`), which this
  // page reads; its own second Account select is gone (design review finding 65). A library scope
  // filters by the account that owns the library, since queues are tracked per account.
  const scopeParam = $derived(page.url.searchParams.get('scope') ?? 'all');
  let libraryOwners = $state<Record<string, string>>({});
  $effect(() => {
    const scope = scopeParam;
    if (!scope.startsWith('library:') || untrack(() => libraryOwners[scope])) {
      return;
    }
    let cancelled = false;
    void getAnalyticsScopes()
      .then(({ scopes }) => {
        const userId = scopes.find((option) => option.value === scope)?.userId;
        if (!cancelled && userId) {
          libraryOwners = { ...libraryOwners, [scope]: userId };
        }
      })
      .catch(() => {
        // Without the library's owner the page shows every account's work, and says so.
      });
    return () => {
      cancelled = true;
    };
  });
  const owner = $derived(
    scopeParam.startsWith('account:') ? scopeParam.slice('account:'.length) : (libraryOwners[scopeParam] ?? 'all'),
  );
  let accounts = $state<UserAdminResponseDto[]>([]);
  let ownerStats = $state(new Map<QueueName, QueueOwnerStatisticsResponseDto>());
  onMount(() => {
    searchUsersAdmin({})
      .then((users) => (accounts = [...users].sort((a, b) => a.name.localeCompare(b.name))))
      .catch(() => {
        // Without the account list the filter offers All accounts only.
      });
  });
  const ownerName = $derived(
    owner === 'all'
      ? $t('frameleaf_jobs_review_all_accounts')
      : (accounts.find(({ id }) => id === owner)?.name ?? $t('frameleaf_jobs_selected_account')),
  );
  /** A queue's statistics as the Account filter sees them; undefined while an account's are loading. */
  const statsOf = (queue: QueueResponseDto): QueueStatisticsDto | undefined =>
    owner === 'all' ? queue.statistics : ownerStats.get(queue.name);
  const NO_STATS: QueueStatisticsDto = { active: 0, completed: 0, delayed: 0, failed: 0, paused: 0, waiting: 0 };
  const isTruncated = (stats: Map<QueueName, QueueOwnerStatisticsResponseDto>) => {
    for (const { truncated } of stats.values()) {
      if (truncated) {
        return true;
      }
    }
    return false;
  };
  const truncated = $derived(owner !== 'all' && isTruncated(ownerStats));
  /** The account whose counts `ownerStats` holds; until it is the chosen one, counts are loading. */
  let statsOwner = $state<string>();
  const countsLoading = $derived(owner !== 'all' && statsOwner !== owner);
  /** A count as the page shows it: a dash while an account's counts load, never a false 0. */
  /** Queues whose counts for the chosen account could not be read: shown as unknown, never as 0. */
  let failedStats = $state(new Set<QueueName>());
  const countsUnknown = (name?: QueueName) =>
    countsLoading || (owner !== 'all' && (name ? failedStats.has(name) : failedStats.size > 0));
  const count = (value: number, name?: QueueName) => (countsUnknown(name) ? '—' : number(value));

  const flags = $derived(featureFlagsManager.value);
  const draft = getSystemConfigDraft();

  const queues = $derived(queueManager.queues);
  /**
   * The server has not answered yet, or its last answer failed. Neither is "no queue matches the
   * filters", so the table says which it is instead of offering to clear filters nobody set.
   */
  const queuesPending = $derived(queueManager.snapshots.length === 0);
  const queuesUnavailable = $derived(queueManager.failed);
  const byName = $derived(new Map(queues.map((queue) => [queue.name, queue])));
  /** The catalogue's queues the server reports, in the template's order. */
  const rows = $derived(
    JOB_QUEUES.flatMap((definition) => {
      const queue = byName.get(definition.name);
      return queue ? [{ definition, queue }] : [];
    }),
  );

  const selectedName = $derived(fromQueueSlug(page.url.searchParams.get('queue') ?? ''));
  const selected = $derived(rows.find((row) => row.definition.name === selectedName));
  const requestedTab = $derived(page.url.searchParams.get('tab'));
  const tab: JobTab = $derived(isJobTab(requestedTab) ? requestedTab : 'active');

  /**
   * Everyday or Advanced (approved design, 2026-11-04). Everyday is the pace, when heavy work runs and
   * the eight features; Advanced is the prototype's Jobs manager: every task in a table (optionally
   * one feature's), and one task's own screen (`?queue=`), which is always part of Advanced. In 2.0 the
   * app's own view switch decides, and the page has none (FL-2491).
   */
  const view = $derived(
    page.url.searchParams.has('queue') || look.isAdvanced || page.url.searchParams.get('view') === 'advanced'
      ? 'advanced'
      : 'everyday',
  );
  const featureFilter = $derived(workFeature(page.url.searchParams.get('feature')));
  const showView = (next: 'everyday' | 'advanced', feature?: WorkFeatureId) => {
    const url = new URL(page.url.href);
    url.searchParams.delete('queue');
    url.searchParams.delete('tab');
    if (next === 'advanced') {
      url.searchParams.set('view', 'advanced');
    } else {
      url.searchParams.delete('view');
    }
    if (feature) {
      url.searchParams.set('feature', feature);
    } else {
      url.searchParams.delete('feature');
    }
    if (look.isV2) {
      void look.set({ view: next === 'advanced' ? LookView.Advanced : LookView.Everyday });
    }
    void gotoWithFocusAndScroll(url.pathname + url.search, { keepFocus: true, noScroll: true });
  };

  // ---- 2.0 (FL-2491): the server's own summary, for the time left and for listening to videos ------

  $effect(() => runningJobsSession.watch());
  const summary = $derived(look.isV2 && owner === 'all' ? runningJobsSession.summary : null);
  /** Listening to videos has no queue: the server reports it, and pauses it, on its own. */
  const spokenWords = $derived(summary?.spokenWords ?? null);
  /** Pause all pauses it too, so both looks count it among what can be resumed, whichever account's counts show. */
  const spokenPaused = $derived(!!runningJobsSession.summary.spokenWords?.isPaused);
  const workAnswer = $derived(
    summary && !runningJobsSession.loading
      ? buildWorkAnswer(
          { summary, items: [], cloudWork: [], stale: runningJobsSession.unreachable, spokenWords },
          $t,
          $locale ?? undefined,
        )
      : undefined,
  );
  const overallPercent = $derived.by(() => {
    const features = workAnswer?.features ?? [];
    const done = features.reduce((sum, row) => sum + (row.done ?? 0), 0);
    return workPercent(
      done,
      features.reduce((sum, row) => sum + row.left, 0),
    );
  });
  /** Recent Work reads the runs only once it is opened. */
  let recentOpen = $state(false);
  let spokenBusy = $state(false);
  const pauseSpoken = async (isPaused: boolean) => {
    spokenBusy = true;
    error = '';
    try {
      await setFeaturePaused(SPOKEN_WORDS_FEATURE, isPaused);
    } catch (error_) {
      error = getServerErrorMessage(error_) ?? $t('errors.something_went_wrong');
    } finally {
      spokenBusy = false;
      await runningJobsSession.refreshAfterChange();
    }
  };
  /** In 2.0 pausing and starting work are one press, as in Activity; everything else is still reviewed. */
  const isOnePress = ({ command, error }: Review) =>
    look.isV2 && !error && ['pause', 'resume', 'pause-all', 'resume-all'].includes(command);

  const counts = $derived(
    selected
      ? jobCounts(statsOf(selected.queue) ?? NO_STATS)
      : owner === 'all'
        ? sumJobCounts(queues)
        : sumJobCounts(queues.map((queue) => ({ ...queue, statistics: statsOf(queue) ?? NO_STATS }))),
  );

  /**
   * FL-1272: of the waiting jobs, the later steps of items already started (Reading photo details queues one per
   * photo it reads). Shown apart so the first step's count visibly falls. Account counts don't split them.
   */
  const followUp = $derived(
    owner !== 'all'
      ? 0
      : selected
        ? (selected.queue.statistics.followUp ?? 0)
        : queues.reduce((sum, queue) => sum + (queue.statistics.followUp ?? 0), 0),
  );

  // Strings, so a stats tick (new row objects, same queues) doesn't refetch the counts below.
  const rowNames = $derived(rows.map((row) => row.definition.name).join(','));
  const selectedQueue = $derived(selected?.definition.name);
  // The open queue's counts as one string: the account's are read again when these change, not on every tick.
  const selectedCounts = $derived(selected ? JSON.stringify(selected.queue.statistics) : '');
  // One account-counts read at a time per account and queue list: a change while one is out asks for one more
  // read after it, so a slow read on a busy queue still lands instead of being dropped every poll. A different
  // account or list (a new generation) drops the older answer. Plain variables: bookkeeping, not page state.
  let statsGeneration = 0;
  let statsRunning: string | undefined;
  let statsAgain = false;
  const readOwnerStats = async (account: string, names: QueueName[], key: string, generation: number) => {
    statsRunning = key;
    do {
      statsAgain = false;
      const entries = await Promise.all(
        names.map((queueName) =>
          getQueueOwnerStatistics({ name: queueName, ownerId: account })
            .then((stats) => [queueName, stats] as const)
            .catch(() => undefined),
        ),
      );
      if (generation !== statsGeneration) {
        return;
      }
      ownerStats = new Map(entries.filter((entry) => entry !== undefined));
      failedStats = new Set(names.filter((_, index) => entries[index] === undefined));
      statsOwner = account;
    } while (statsAgain);
    statsRunning = undefined;
  };
  // An account's counts: the open queue's, or every listed queue's; again after each command.
  $effect(() => {
    const account = owner;
    const name = selectedQueue;
    void jobsReload;
    void selectedCounts;
    if (account === 'all') {
      statsGeneration++;
      statsRunning = undefined;
      ownerStats = new Map();
      failedStats = new Set();
      statsOwner = undefined;
      return;
    }
    if (untrack(() => statsOwner) !== account) {
      ownerStats = new Map();
    }
    // the listed queues' names, tracked as one string so stats ticks don't refetch
    const names = name ? [name] : rowNames ? (rowNames.split(',') as QueueName[]) : [];
    if (names.length === 0) {
      // queues not loaded yet: counts stay unknown until they are, rather than reading 0
      return;
    }
    const key = `${account}|${names.join(',')}`;
    if (statsRunning === key) {
      statsAgain = true;
      return;
    }
    void readOwnerStats(account, names, key, ++statsGeneration);
  });
  const metrics = $derived([
    { label: $t('frameleaf_jobs_metric_processing'), value: counts.active, icon: mdiPlay, warning: false },
    {
      label: $t('frameleaf_jobs_metric_waiting'),
      value: counts.pending - followUp,
      followUp,
      icon: mdiClockOutline,
      warning: false,
    },
    {
      label: $t('frameleaf_jobs_metric_failed'),
      value: counts.failed,
      icon: mdiAlertCircleOutline,
      warning: counts.failed > 0,
    },
    {
      label: $t('frameleaf_jobs_metric_completed'),
      value: counts.completed,
      icon: mdiCheckCircleOutline,
      warning: false,
    },
  ]);
  const pausedQueues = $derived(rows.filter(({ queue, definition }) => queue.isPaused && definition.canPause));
  const pausedCount = $derived(pausedQueues.length + (spokenPaused ? 1 : 0));
  /** What "Pause everything" pauses: every kind that can be paused and is not already. */
  const pausable = $derived(rows.filter(({ queue, definition }) => !queue.isPaused && definition.canPause));

  /**
   * FL-1486: when the Advanced list reads what went wrong and why tasks are not running again: after a command, and
   * when a task's failures, pause or last waiting job changes (the queue list is polled; the overview is not).
   */
  const overviewToken = $derived.by(() => {
    const states = rows.map(({ queue }) => {
      const { failed, waiting, paused, delayed, active } = queue.statistics;
      return `${failed}${queue.isPaused ? 'p' : ''}${waiting + paused + delayed > 0 ? 'w' : ''}${active > 0 ? 'a' : ''}`;
    });
    return `${jobsReload}|${states.join(',')}`;
  });

  /**
   * FL-2325: Everyday says how many items need a look as Advanced does (the overview's problems), not one per failed
   * job. Read again whenever Advanced would read it; unknown (not read yet, or it failed) falls back to the jobs.
   */
  let failedItems = $state<number>();
  let failedItemsGeneration = 0;
  $effect(() => {
    void overviewToken;
    // 2.0's list reads the overview itself, in both views
    if (view !== 'everyday' || look.isV2) {
      return;
    }
    const mine = ++failedItemsGeneration;
    untrack(() => {
      getQueueOverview()
        .then(({ problems }) => {
          if (mine === failedItemsGeneration) {
            failedItems = problems.reduce((sum, { count }) => sum + count, 0);
          }
        })
        .catch(() => {
          if (mine === failedItemsGeneration) {
            failedItems = undefined;
          }
        });
    });
  });

  let createOpen = $state(false);
  let enrichmentOpen = $state(false);
  const openEnrichmentTasks = () => (enrichmentOpen = true);
  /**
   * "Remind me later" on Regenerate descriptions (the template's `descriptionDeferred`, `JobsManager.jsx`
   * 402-408): the server keeps `pendingRequeueAt` until a regeneration is queued.
   */
  let reminderDeferred = $state<boolean | undefined>();
  const descriptionReminder = $derived(
    reminderDeferred ?? !!draft?.baseline.machineLearning?.imageDescription?.pendingRequeueAt,
  );

  /** Concurrency as the settings draft has it; a queue the settings do not list runs one job at a time. */
  type JobSettings = Record<string, { concurrency: number } | undefined>;
  const concurrencyOf = (name: QueueName, source: 'draft' | 'baseline' = 'draft') =>
    ((draft?.[source]?.job as JobSettings | undefined)?.[name]?.concurrency ?? null) as number | null;
  const isFixed = (name: QueueName) => draft !== undefined && concurrencyOf(name) === null;
  const workersOf = (name: QueueName) => concurrencyOf(name) ?? 1;
  const pendingConcurrency = $derived(
    draft ? draft.changes.filter((change) => change.path.startsWith('job.')).length : 0,
  );
  let concurrencyOpen = $state(false);

  /** The first page's "Run a task now": the tasks people reach for, each through the same review. */
  const manualJob = (name: ManualJobName) => MANUAL_JOBS.find((job) => job.name === name);
  const runTask = (task: OverviewTask) => {
    switch (task) {
      case 'descriptions': {
        openEnrichmentTasks();
        break;
      }
      case 'smart-albums': {
        requestEnrichment({ type: 'smart-album' });
        break;
      }
      case 'damage': {
        request('manual', undefined, manualJob(ManualJobName.IntegrityChecksumMismatch));
        break;
      }
      case 'count': {
        request('manual', undefined, manualJob(ManualJobName.AnalyticsCollect));
        break;
      }
      default: {
        createOpen = true;
      }
    }
  };
  /** The kinds of work with the counts the page is filtered to; an account's unread counts read as none. */
  const overviewRows = $derived(
    owner === 'all'
      ? rows
      : rows.map((row) => ({ ...row, queue: { ...row.queue, statistics: statsOf(row.queue) ?? NO_STATS } })),
  );

  /** Narrows one task's list of jobs. */
  let query = $state('');
  const featureName = (name: QueueName) => $t(`frameleaf_work_feature_${featureOfQueue(name).id}` as Translations);
  let notice = $state('');
  let error = $state('');
  const hasMessages = $derived(
    descriptionReminder ||
      !!error ||
      !!notice ||
      truncated ||
      (!countsLoading && owner !== 'all' && failedStats.size > 0),
  );

  // The household names of each kind of work (FL-364), shared with the area's landing page.
  const title = (definition: JobQueueDefinition) => $t(`frameleaf_work_${definition.key}` as Translations);
  const description = (definition: JobQueueDefinition) => $t(`frameleaf_work_${definition.key}_does` as Translations);
  const number = (value: number) => formatCount(value, $locale);
  const statusLabel = (value: JobQueueStatus | QueueJobStatus) => $t(`frameleaf_jobs_status_${value}` as Translations);

  /** A Job manager address that keeps the "Viewing" scope, which is this page's account filter. */
  const scoped = (href: string) =>
    scopeParam === 'all' ? href : `${href}${href.includes('?') ? '&' : '?'}scope=${encodeURIComponent(scopeParam)}`;
  const open = async (name?: QueueName, next?: JobTab) => {
    query = '';
    await gotoWithFocusAndScroll(scoped(name ? Route.viewQueue({ name, tab: next }) : ADVANCED), {
      keepFocus: true,
      noScroll: !name,
    });
    if (name) {
      main?.scrollIntoView({ block: 'start', behavior: motionScrollBehavior() });
    }
  };
  let main: HTMLElement | undefined = $state();
  const ADVANCED = commandCenterUrl('processing', 'queues', { view: 'advanced' });

  // ---- the template's "Queue action history": the commands sent from this device -----------------

  let history = $state<JobHistoryEntry[]>(readJobHistory());
  let submittedRunId = $state<string | null>(null);
  const shownHistory = $derived(historyFor(history, selected?.definition.name));
  const historyDetail = (entry: JobHistoryEntry) => {
    const definition = jobQueue(entry.queue);
    // The template's detail: `${queue title || "Server"} · N items · all accounts`.
    return [
      definition ? title(definition) : $t('frameleaf_jobs_history_server'),
      $t('frameleaf_jobs_review_affected_count', { values: { count: entry.affected } }),
      $t('frameleaf_jobs_history_all_accounts'),
    ].join(' · ');
  };

  // ---- the template's review of a queue command --------------------------------------------------

  type Command =
    | 'pause'
    | 'resume'
    | 'clear-waiting'
    | 'remove-failed'
    | 'retry-failed'
    | 'run'
    | 'force'
    | 'refresh'
    | 'resume-all'
    | 'pause-all'
    | 'manual'
    | 'description-requeue'
    | 'description-defer'
    | 'smart-album';
  /** The commands `request` reviews; the enrichment tasks are reviewed by `requestEnrichment` (CC-42). */
  type ReviewedCommand = Exclude<Command, 'description-requeue' | 'description-defer' | 'smart-album'>;
  type Review = {
    command: Command;
    name?: QueueName;
    /** A feature's command runs on each of these tasks (Everyday's feature menu). */
    names?: QueueName[];
    manual?: ManualJobDefinition;
    title: string;
    detail: string;
    /** A limit the server applies to this command, stated in the review. */
    note?: string;
    affected: number;
    dangerous: boolean;
    /** Why the command cannot run now (the template's review `error`); the confirm stays disabled. */
    error?: string;
    /** The smart-album category a re-evaluation is limited to. */
    kind?: SmartAlbumBuiltInKind;
  };
  let review = $state<Review | null>(null);
  let reviewOpen = $state(false);
  let acknowledged = $state(false);
  let working = $state(false);
  /** While a one-press command is on its way another would be lost, so their buttons wait. */
  const busy = $derived(look.isV2 && (working || spokenBusy));

  const RUN_LABELS: Record<NonNullable<JobQueueDefinition['run']>, Translations> = {
    missing: 'frameleaf_bgwork_catch_up',
    scan: 'frameleaf_bgwork_catch_up',
    rescan: 'frameleaf_bgwork_rescan',
    discover: 'frameleaf_bgwork_find_detail_files',
    task: 'frameleaf_bgwork_start_now',
  };
  const runLabel = (definition: JobQueueDefinition) => (definition.run ? $t(RUN_LABELS[definition.run]) : '');
  const forceLabel = (definition: JobQueueDefinition) =>
    $t(definition.force === 'reset' ? 'frameleaf_bgwork_redo_faces' : 'frameleaf_bgwork_redo_all');

  const ask = (next: Review) => {
    acknowledged = false;
    if (isOnePress(next)) {
      void confirm();
    } else {
      reviewOpen = true;
    }
  };
  const request = (
    command: ReviewedCommand,
    row?: { definition: JobQueueDefinition; queue: QueueResponseDto },
    manual?: ManualJobDefinition,
  ) => {
    const queueCounts = row ? jobCounts(row.queue.statistics) : undefined;
    const faces = row?.definition.force === 'reset';
    const failed = queueCounts?.failed ?? 0;
    const reviews: Record<ReviewedCommand, Omit<Review, 'command' | 'name' | 'manual'>> = {
      pause: {
        title: $t('frameleaf_jobs_pause_queue'),
        detail: $t('frameleaf_jobs_review_pause'),
        affected: row ? row.queue.statistics.waiting : 0,
        dangerous: false,
      },
      resume: {
        title: $t('frameleaf_jobs_resume_queue'),
        detail: $t('frameleaf_jobs_review_resume'),
        affected: queueCounts?.paused ?? 0,
        dangerous: false,
      },
      'clear-waiting': {
        title: $t('frameleaf_bgwork_clear_waiting'),
        detail: $t('frameleaf_jobs_review_clear_waiting'),
        affected: row ? row.queue.statistics.waiting + row.queue.statistics.paused : 0,
        dangerous: true,
      },
      'remove-failed': {
        title: $t('frameleaf_bgwork_stop_trying'),
        detail: $t('frameleaf_jobs_review_remove_failed'),
        // The server removes at most 1,000 failed records per request.
        affected: Math.min(failed, FAILED_CLEAN_LIMIT),
        note:
          failed > FAILED_CLEAN_LIMIT
            ? $t('frameleaf_jobs_review_remove_failed_limit', { values: { limit: FAILED_CLEAN_LIMIT, total: failed } })
            : undefined,
        dangerous: true,
      },
      // The template's retry review (`jobs-data.mjs` 906-919): not destructive, every failed job.
      'retry-failed': {
        title: $t('frameleaf_bgwork_try_again'),
        detail: $t('frameleaf_jobs_review_retry_failed'),
        affected: failed,
        dangerous: false,
      },
      run: {
        title: row ? runLabel(row.definition) : '',
        detail: $t('frameleaf_jobs_review_run'),
        affected: 1,
        dangerous: false,
      },
      force: {
        title: row ? forceLabel(row.definition) : '',
        detail: faces ? $t('frameleaf_jobs_review_force_faces') : $t('frameleaf_jobs_review_force'),
        affected: 1,
        dangerous: true,
      },
      refresh: {
        title: $t('frameleaf_jobs_review_refresh_title'),
        detail: $t('frameleaf_jobs_review_refresh'),
        affected: 1,
        dangerous: false,
      },
      'pause-all': {
        title: $t('frameleaf_bgwork_pause_all'),
        detail: $t('frameleaf_bgwork_pause_all_review'),
        affected: pausable.length,
        dangerous: false,
      },
      'resume-all': {
        title: $t('frameleaf_jobs_review_resume_all_title'),
        detail: $t('frameleaf_jobs_review_resume_all'),
        affected: pausedCount,
        dangerous: false,
      },
      manual: {
        title: manual ? $t(manualJobKey(manual.name) as Translations) : '',
        detail: manual ? $t(`${manualJobKey(manual.name)}_description` as Translations) : '',
        affected: 1,
        dangerous: manual?.dangerous ?? false,
      },
    };
    review = { command, name: manual?.queue ?? row?.definition.name, manual, ...reviews[command] };
    ask(review);
  };

  // The template's review of an enrichment task (`jobs-data.mjs` 819-864).
  const formatSeconds = (seconds: number) => {
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.max(1, Math.round((seconds % 3600) / 60));
    return hours > 0
      ? $t('frameleaf_jobs_review_duration_hours', { values: { hours, minutes } })
      : $t('frameleaf_jobs_review_duration_minutes', { values: { minutes } });
  };
  const requestEnrichment = (action: EnrichmentTaskAction) => {
    const description = byName.get(QueueName.ImageDescription)?.statistics;
    const busy = !!description && description.active + description.waiting + description.paused > 0;
    const disabled = draft?.baseline.machineLearning?.imageDescription?.enabled === false;
    switch (action.type) {
      case 'description-requeue': {
        review = {
          command: action.type,
          title: $t('frameleaf_jobs_review_descriptions_title'),
          detail: $t('frameleaf_jobs_review_descriptions'),
          affected: 1,
          dangerous: false,
          error: disabled
            ? $t('frameleaf_jobs_review_descriptions_disabled')
            : busy
              ? $t('frameleaf_jobs_review_descriptions_busy')
              : undefined,
        };
        // The saved model's estimate for every eligible item, read from the server.
        const current = review;
        getImageDescriptionRequeueEstimate()
          .then(({ totalAssets, estimatedTotalSeconds }) => {
            if (review === current) {
              review = {
                ...current,
                note: $t('frameleaf_jobs_review_descriptions_estimate', {
                  values: { count: totalAssets, duration: formatSeconds(estimatedTotalSeconds) },
                }),
              };
            }
          })
          .catch(() => {
            // The review still runs without an estimate.
          });
        break;
      }
      case 'description-defer': {
        review = {
          command: action.type,
          title: $t('frameleaf_jobs_review_descriptions_defer_title'),
          detail: $t('frameleaf_jobs_review_descriptions_defer'),
          affected: 0,
          dangerous: false,
          error: disabled ? $t('frameleaf_jobs_review_descriptions_disabled') : undefined,
        };
        break;
      }
      case 'smart-album': {
        review = {
          command: action.type,
          kind: action.kind,
          title: $t('frameleaf_jobs_review_smart_albums_title'),
          detail: action.kind
            ? $t('frameleaf_jobs_review_smart_albums_kind', {
                values: { kind: $t(`admin.smart_albums_kind_${action.kind}` as const) },
              })
            : $t('frameleaf_jobs_review_smart_albums_all'),
          affected: 1,
          dangerous: false,
        };
        break;
      }
    }
    acknowledged = false;
    reviewOpen = true;
  };

  /** Everyday's feature menu: one review, then the command on each of the feature's tasks it applies to. */
  const requestFeature = (feature: WorkFeature, action: FeatureAction, only?: QueueName[]) => {
    const names =
      only ??
      rows
        .filter((row) => {
          const { definition, queue } = row;
          if (!feature.queues.includes(definition.name)) {
            return false;
          }
          switch (action) {
            case 'pause': {
              return definition.canPause && !queue.isPaused;
            }
            case 'resume': {
              return queue.isPaused;
            }
            // a task that can't start now (its feature is off, or it is busy) is left out, as on its own row
            // catching up a feature starts only what has a missing-only run; a whole-library task (pet
            // recognition's "Start now") is started from its own row
            case 'run': {
              return definition.run === 'missing' && !blockedReason(row);
            }
            default: {
              return !!definition.force && !blockedReason(row);
            }
          }
        })
        .map(({ definition }) => definition.name);
    const name = $t(`frameleaf_work_feature_${feature.id}` as Translations);
    review = {
      command: action,
      names,
      title: $t(`frameleaf_bgwork_feature_review_${action}` as Translations, { values: { name } }),
      // as on one task's own redo: resetting face results gets the faces warning
      detail:
        action === 'force' &&
        rows.some(({ definition }) => names.includes(definition.name) && definition.force === 'reset')
          ? $t('frameleaf_jobs_review_force_faces')
          : $t(`frameleaf_bgwork_feature_review_${action}_detail` as Translations),
      affected: names.length,
      dangerous: action === 'force',
      error: names.length === 0 ? $t('frameleaf_bgwork_feature_review_nothing') : undefined,
    };
    ask(review);
  };

  /** Runs a reviewed command; a returned message replaces the done notice. */
  const perform = async (current: Review): Promise<string | undefined> => {
    if (current.names) {
      for (const name of current.names) {
        await performOne({ ...current, names: undefined, name });
      }
      return;
    }
    return performOne(current);
  };
  const performOne = async ({ command, name, manual, kind }: Review): Promise<string | undefined> => {
    if (command === 'resume-all' || command === 'pause-all') {
      await setAllWorkPaused(command === 'pause-all');
      return $t(command === 'pause-all' ? 'frameleaf_bgwork_all_paused' : 'frameleaf_jobs_notice_resumed_all');
    }
    if (command === 'manual') {
      if (manual) {
        const dto = { name: manual.name };
        await createJob({ jobCreateDto: dto });
        eventManager.emit('JobCreate', { dto });
      }
      return;
    }
    if (command === 'description-requeue') {
      const started = await triggerImageDescriptionRequeue();
      const { queued, cloudBatches } = started;
      submittedRunId = (started as typeof started & { runId?: string }).runId ?? null;
      reminderDeferred = false;
      // FL-163: descriptions routed to Frameleaf Cloud go through batches, estimate first
      if (cloudBatches) {
        return $t('frameleaf_jobs_notice_descriptions_cloud_batches');
      }
      return queued ? undefined : $t('frameleaf_jobs_notice_descriptions_already_queued');
    }
    if (command === 'description-defer') {
      await deferImageDescriptionRequeue();
      reminderDeferred = true;
      return;
    }
    if (command === 'smart-album') {
      const started = await triggerSmartAlbumReevaluate({ smartAlbumReevaluateRequestDto: kind ? { kind } : {} });
      const { queued } = started;
      submittedRunId = (started as typeof started & { runId?: string }).runId ?? null;
      return queued ? undefined : $t('frameleaf_jobs_notice_smart_albums_already_queued');
    }
    if (!name) {
      return;
    }
    switch (command) {
      case 'pause': {
        await handlePauseQueue({ name });
        return;
      }
      case 'resume': {
        await handleResumeQueue({ name });
        return;
      }
      case 'clear-waiting': {
        await handleClearWaitingJobs({ name });
        return;
      }
      case 'remove-failed': {
        await handleClearFailedJobs({ name });
        return;
      }
      case 'retry-failed': {
        await handleRetryFailedJobs({ name });
        return;
      }
      case 'run':
      case 'force':
      case 'refresh': {
        // Refresh faces starts face detection without `force`, as the old queue card did.
        const force = command === 'run' ? false : command === 'force' ? true : undefined;
        const started = await runQueueCommandLegacy({ name, queueCommandDto: { command: QueueCommand.Start, force } });
        submittedRunId = (started as (typeof started & { runId?: string }) | undefined)?.runId ?? null;
        return;
      }
    }
  };

  const confirm = async () => {
    if (!review || working || review.error || (review.dangerous && !acknowledged)) {
      return;
    }
    const current = review;
    working = true;
    error = '';
    try {
      const message = await perform(current);
      notice = message ?? $t('frameleaf_jobs_notice_done', { values: { title: current.title } });
      history = recordJobHistory({
        // not crypto.randomUUID: it is missing on a server opened over plain http, and the throw read as a failed command
        id: newRequestKey(),
        at: new Date().toISOString(),
        title: current.title,
        queue: current.command === 'resume-all' || current.command === 'pause-all' ? undefined : current.name,
        affected: current.affected,
      });
      reviewOpen = false;
    } catch (error_) {
      error = getServerErrorMessage(error_) ?? $t('errors.something_went_wrong');
      reviewOpen = false;
    } finally {
      working = false;
      await Promise.all([queueManager.refresh(), runningJobsSession.refreshAfterChange()]);
      jobsReload++;
    }
  };

  // ---- one queue's jobs ---------------------------------------------------------------------------

  /** `internal`: a job outside the public job names; the server gives neither its data nor its account. */
  type JobRow = Omit<QueueJobResponseDto, 'name'> & {
    name: string;
    status: QueueJobStatus;
    key: string;
    internal?: boolean;
  };
  const PAGE_SIZE = 12;
  let jobs = $state<JobRow[]>([]);
  let jobsLoaded = $state(false);
  let jobsFailed = $state(false);
  let shown = $state(PAGE_SIZE);
  let jobsReload = $state(0);
  /**
   * One job at a time (approved design, 2026-11-04): Start now for a job still to run, even while the
   * task is paused or busy, and Retry for one that failed; Run on one item for the tasks that work on
   * one photo or video.
   */
  const STARTABLE = new Set<string>([QueueJobStatus.Waiting, QueueJobStatus.Paused, QueueJobStatus.Delayed]);
  const RUN_ONE = new Set<QueueName>([
    QueueName.ThumbnailGeneration,
    QueueName.MetadataExtraction,
    QueueName.FaceDetection,
    QueueName.Ocr,
    QueueName.VideoConversion,
    QueueName.SmartSearch,
    QueueName.DuplicateDetection,
    QueueName.ImageDescription,
    QueueName.NsfwDetection,
  ]);
  /**
   * Tasks the prototype runs on one item (`SINGLE_ITEM` in `jobs-data.mjs`) that the server's run-one
   * endpoint does not take yet: the button shows, disabled, with the reason (a server gap).
   */
  const RUN_ONE_LATER = new Set<QueueName>([
    QueueName.Sidecar,
    QueueName.Editor,
    QueueName.VideoDuplicateDetection,
    QueueName.MediaHealth,
    QueueName.IntegrityCheck,
  ]);
  const oneJob = async (job: JobRow, action: 'start' | 'retry') => {
    if (!selected || !job.id) {
      return;
    }
    error = '';
    try {
      await (action === 'start' ? startQueueJob : retryQueueJob)({ name: selected.definition.name, id: job.id });
      notice = $t(action === 'start' ? 'frameleaf_jobs_started_one' : 'frameleaf_jobs_retried_one', {
        values: { name: jobTitle(job.name) },
      });
      detailOpen = false;
    } catch (error_) {
      error = getServerErrorMessage(error_) ?? $t('errors.something_went_wrong');
    } finally {
      await queueManager.refresh();
      jobsReload++;
    }
  };
  let runOneOpen = $state(false);
  /** Runs the selected task on one picked photo or video; errors show in the dialog. */
  const runOne = async (asset: AssetResponseDto) => {
    if (!selected) {
      return;
    }
    // the page can move to another task while this one runs
    const { definition } = selected;
    try {
      await runQueueOnOne({ name: definition.name, queueRunOneDto: { assetId: asset.id } });
      notice = $t('frameleaf_jobs_ran_one', { values: { name: runLabelFor(definition) } });
    } finally {
      await queueManager.refresh();
      jobsReload++;
    }
  };
  const runLabelFor = (definition: JobQueueDefinition) => $t(`frameleaf_work_${definition.key}` as Translations);

  let detail = $state<JobRow | null>(null);
  /** The jobs-over-time graph draws only while its disclosure is open. */
  let trendOpen = $state(false);
  let detailOpen = $state(false);
  /** The open problem of the failed job's photo, found when its details open (one lookup per dialog). */
  let detailProblem = $state<{ photo: string; findingId: string } | null>(null);
  $effect(() => {
    const current = detail;
    const photo = detailOpen && current?.status === 'failed' ? current.data?.id : undefined;
    detailProblem = null;
    if (typeof photo !== 'string') {
      return;
    }
    // a slow answer for an earlier dialog must not show on a later one
    let stale = false;
    void (async () => {
      try {
        const asset = await getAssetInfo({ id: photo });
        if (!stale && asset?.fileProblem) {
          detailProblem = { photo, findingId: asset.fileProblem.findingId };
        }
      } catch {
        // a photo that can't be read just shows nothing extra
      }
    })();
    return () => {
      stale = true;
    };
  });

  // A new queue or tab starts from its first page with its own list.
  $effect(() => {
    void selectedName;
    void tab;
    shown = PAGE_SIZE;
    jobsLoaded = false;
    lastLoad = 0;
    detailOpen = false;
  });

  // The tab's count changes as the queue works; the list follows it, at most every few seconds.
  const tabCount = $derived(selected ? jobTabCount(tab, jobCounts(statsOf(selected.queue) ?? NO_STATS)) : 0);
  let lastLoad = 0;
  // Plain bookkeeping. A count change must not drop a read already out: on a busy queue the count moves
  // every poll, so a slow list would never land. Another queue, tab, account or command does drop it.
  let jobsKey = '';
  let jobsRequest = 0;
  let jobsApplied = 0;
  $effect(() => {
    const name = selected?.definition.name;
    const statuses = JOB_TAB_STATUSES[tab];
    const ownerId = owner === 'all' ? undefined : owner;
    const key = name ? `${name}|${tab}|${ownerId ?? ''}|${jobsReload}` : '';
    jobsKey = key;
    void tabCount;
    if (!name) {
      jobs = [];
      return;
    }
    // The count says there is work the list does not show yet (just after Resume): load it now (FL-588).
    const behind = tabCount > 0 && untrack(() => jobs.length === 0);
    const wait = behind ? 0 : Math.max(0, lastLoad + 5000 - Date.now());
    const timer = setTimeout(() => {
      lastLoad = Date.now();
      const request = ++jobsRequest;
      void Promise.all(
        // The counts include internal jobs, so the list shows them too.
        statuses.flatMap((status): Promise<JobRow[]>[] => [
          getQueueJobs({ name, status: [status], ownerId }).then((list) =>
            list.map((job, index) => ({ ...job, status, key: `${status}:${job.id ?? index}` })),
          ),
          getQueueInternalJobs({ name, status: [status], ownerId }).then((list) =>
            list.map((job, index) => ({
              ...job,
              data: {},
              internal: true,
              status,
              key: `${status}:internal:${job.id ?? index}`,
            })),
          ),
        ]),
      )
        .then((lists) => {
          if (key !== jobsKey || request < jobsApplied) {
            return;
          }
          jobsApplied = request;
          jobs = lists.flat().sort((a, b) => b.timestamp - a.timestamp);
          jobsLoaded = true;
          jobsFailed = false;
        })
        .catch(() => {
          if (key === jobsKey && request > jobsApplied) {
            jobsFailed = true;
          }
        });
    }, wait);
    return () => clearTimeout(timer);
  });
  onDestroy(() => {
    jobsKey = '';
  });

  const SUBJECT_KEYS = ['id', 'assetId', 'personId', 'libraryId', 'ownerId', 'userId'];
  const hasJobTitle = (name: string) => !!$json(jobNameKey(name));
  const jobTitle = (name: string) =>
    $t(hasJobTitle(name) ? (jobNameKey(name) as Translations) : 'frameleaf_running_kind_queue');
  /** The template's `ownerName` / `destinationName` (`JobsManager.jsx` 37-40), from the server's job data. */
  /**
   * A job with no account either covers the whole server (a "find items…" pass, a backup) or names an item
   * no single account owns any more. The template calls the first "Server" (`jobs-data.mjs` JOB_OWNERS).
   * The keys are the ones the server resolves an owner from (`queue.service.ts` `subjectIdsOf`).
   */
  const accountName = (job: JobRow) =>
    job.internal
      ? '—'
      : (job.account?.name ??
        $t(
          SUBJECT_KEYS.some((key) => Object.hasOwn(job.data, key))
            ? 'frameleaf_jobs_account_none'
            : 'frameleaf_jobs_account_server',
        ));
  const WORKER_LABEL: Record<QueueJobWorkerKind, Translations> = {
    [QueueJobWorkerKind.Server]: 'frameleaf_jobs_worker_server',
    [QueueJobWorkerKind.Local]: 'frameleaf_jobs_worker_local',
    [QueueJobWorkerKind.Lan]: 'frameleaf_jobs_worker_local',
    [QueueJobWorkerKind.FrameleafCloud]: 'frameleaf_jobs_worker_frameleaf_cloud',
  };
  const workerLabel = (job: JobRow) => $t(WORKER_LABEL[job.worker.kind]);
  /** The line under a job's title: the item it works on, or the technical name of a job without a title. */
  const subject = (job: JobRow) => {
    if (!hasJobTitle(job.name)) {
      return job.name;
    }
    const id = job.data?.id;
    return typeof id === 'string' ? id : '';
  };
  const matchingJobs = $derived.by(() => {
    const terms = searchTerms(query);
    // No search (the usual case): no need to serialize every job's data on each list update.
    if (terms.length === 0) {
      return jobs;
    }
    return jobs.filter((job) => {
      const haystack =
        `${job.name} ${jobTitle(job.name)} ${job.id ?? ''} ${JSON.stringify(job.data ?? {})}`.toLowerCase();
      return terms.every((term) => haystack.includes(term));
    });
  });
  const shownJobs = $derived(matchingJobs.slice(0, shown));
  const timestamp = (value: number) =>
    formatDateTime(new Date(value), { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }, $locale);

  const selectTab = (next: JobTab) => {
    if (selected) {
      void goto(scoped(Route.viewQueue({ name: selected.definition.name, tab: next })), {
        reset: false,
      });
    }
  };
  const onTabKey = (event: KeyboardEvent) => {
    const index = JOB_TABS.indexOf(tab);
    const key = readingKey(event.key);
    const next =
      key === 'ArrowRight'
        ? JOB_TABS[(index + 1) % JOB_TABS.length]
        : key === 'ArrowLeft'
          ? JOB_TABS[(index + JOB_TABS.length - 1) % JOB_TABS.length]
          : event.key === 'Home'
            ? JOB_TABS[0]
            : event.key === 'End'
              ? JOB_TABS.at(-1)
              : undefined;
    if (next) {
      event.preventDefault();
      selectTab(next);
      document.querySelector<HTMLElement>(`#jm-tab-${next}`)?.focus();
    }
  };

  const blockedReason = (row: { definition: JobQueueDefinition; queue: QueueResponseDto }) => {
    const reason = startBlocked(row.queue, row.definition, flags);
    return reason === 'feature-off'
      ? $t('frameleaf_jobs_start_feature_off')
      : reason === 'busy'
        ? $t('frameleaf_jobs_start_busy')
        : '';
  };

  const selectManual = (job: ManualJobDefinition) => {
    // As in the template, physical deduplication is prepared and reviewed on its Storage page.
    if (job.opensDeduplication) {
      void goto(Route.physicalDeduplication());
      return;
    }
    request('manual', undefined, job);
  };

  // The command palette offers the page's own commands, with its labels, through the same review.
  const pageActions: ActionItem[] = $derived([
    {
      title: $t('frameleaf_jobs_create_job'),
      icon: mdiPlus,
      shortcuts: { shift: true, key: 'n' },
      onAction: () => (createOpen = true),
    },
    { title: $t('frameleaf_jobs_enrichment_tasks'), icon: mdiImageSearchOutline, onAction: openEnrichmentTasks },
    {
      title: $t('frameleaf_jobs_resume_paused', { values: { count: pausedCount } }),
      icon: mdiPlay,
      $if: () => pausedCount > 0,
      onAction: () => request('resume-all'),
    },
  ]);
  const queueActions: ActionItem[] = $derived(
    selected
      ? [
          {
            title: $t('frameleaf_jobs_pause_queue'),
            icon: mdiPause,
            $if: () => !!selected && selected.definition.canPause && !selected.queue.isPaused,
            onAction: () => selected && request('pause', selected),
          },
          {
            title: $t('frameleaf_jobs_resume_queue'),
            icon: mdiPlay,
            $if: () => !!selected?.queue.isPaused,
            onAction: () => selected && request('resume', selected),
          },
          {
            title: $t('frameleaf_bgwork_clear_waiting'),
            icon: mdiClose,
            $if: () => !!selected && selected.queue.statistics.waiting + selected.queue.statistics.paused > 0,
            onAction: () => selected && request('clear-waiting', selected),
          },
          {
            title: $t('frameleaf_bgwork_try_again'),
            icon: mdiRedo,
            $if: () => !!selected && selected.queue.statistics.failed > 0,
            onAction: () => selected && request('retry-failed', selected),
          },
          {
            title: $t('frameleaf_bgwork_stop_trying'),
            icon: mdiDeleteSweepOutline,
            $if: () => !!selected && selected.queue.statistics.failed > 0,
            onAction: () => selected && request('remove-failed', selected),
          },
        ]
      : [],
  );

  /**
   * Coming back to the window reads the queues, counts and job list again at once (a background
   * tab's timers are slowed, so what is on screen may be minutes old). At most every few seconds.
   */
  const RETURN_REFRESH_MS = 5000;
  let lastReturn = Date.now();
  const refreshOnReturn = () => {
    if (document.visibilityState !== 'visible' || Date.now() - lastReturn < RETURN_REFRESH_MS) {
      return;
    }
    lastReturn = Date.now();
    void queueManager.refresh();
    jobsReload++;
  };
</script>

<svelte:window onfocus={refreshOnReturn} />
<svelte:document onvisibilitychange={refreshOnReturn} />

<CommandPaletteDefaultProvider name={$t('frameleaf_jobs_title')} actions={pageActions} />
{#if selected}
  <CommandPaletteDefaultProvider name={title(selected.definition)} actions={queueActions} />
{/if}

{#snippet messages()}
  {#if descriptionReminder}
    <div class="jm-message">
      <Icon icon={mdiClockOutline} size="16px" aria-hidden={true} />
      {$t('frameleaf_jobs_description_reminder')}
      <Button onclick={openEnrichmentTasks}>{$t('frameleaf_jobs_description_reminder_review')}</Button>
    </div>
  {/if}
  {#if error}
    <div class="jm-message jm-error" role="alert">
      <Icon icon={mdiAlertCircleOutline} size="16px" aria-hidden={true} />
      {error}
      <Button variant="quiet" label={$t('frameleaf_jobs_dismiss_error')} onclick={() => (error = '')}>
        <Icon icon={mdiClose} size="1rem" aria-hidden={true} />
      </Button>
    </div>
  {/if}
  {#if notice}
    <div class="jm-message" role="status">
      <Icon icon={mdiCheckCircleOutline} size="16px" aria-hidden={true} />
      {notice}
      <Button variant="quiet" label={$t('frameleaf_jobs_dismiss_notice')} onclick={() => (notice = '')}>
        <Icon icon={mdiClose} size="1rem" aria-hidden={true} />
      </Button>
    </div>
  {/if}
  {#if truncated}
    <p class="jm-scope">{$t('frameleaf_jobs_account_truncated')}</p>
  {/if}
  {#if !countsLoading && owner !== 'all' && failedStats.size > 0}
    <div class="jm-message jm-error" role="alert">
      <Icon icon={mdiAlertCircleOutline} size="16px" aria-hidden={true} />
      {$t('frameleaf_jobs_account_counts_failed', { values: { name: ownerName } })}
      <Button onclick={() => jobsReload++}>{$t('retry')}</Button>
    </div>
  {/if}
{/snippet}

{#snippet earlier()}
  <details class="jm-history">
    <summary>
      <Icon icon={mdiHistory} size="16px" aria-hidden={true} />
      {$t('frameleaf_jobs_history')} <span>{shownHistory.length}</span>
    </summary>
    <p>{$t('frameleaf_jobs_history_help')}</p>
    {#if shownHistory.length === 0}
      <EmptyRow icon={mdiHistory} title={$t('frameleaf_jobs_history_empty')} />
    {:else}
      <ol>
        {#each shownHistory.slice(0, JOB_HISTORY_SHOWN) as entry (entry.id)}
          <li>
            <div>
              <strong>{entry.title}</strong>
              <span>{historyDetail(entry)}</span>
            </div>
            <time datetime={entry.at}>{timestamp(Date.parse(entry.at))}</time>
          </li>
        {/each}
      </ol>
    {/if}
  </details>

  <DurableRuns refreshToken={jobsReload} focusRunId={submittedRunId} />
{/snippet}

{#snippet overall()}
  {#if summary}
    <div class="jm-overall">
      <WorkBar label={$t('frameleaf_bgwork_all')} value={overallPercent} />
    </div>
  {/if}
{/snippet}

{#snippet account()}
  {#if owner !== 'all'}
    <p class="jm-scope">
      <Icon icon={mdiAccountMultipleOutline} size="15px" aria-hidden={true} />
      {$t('frameleaf_jobs_account_scope', { values: { name: ownerName } })}
    </p>
  {/if}
{/snippet}

{#snippet everydayPage(parts?: AdvancedParts, list?: Snippet<[FeatureParts]>)}
  <BackgroundWorkEveryday
    rows={overviewRows}
    unknown={owner === 'all' ? undefined : failedStats}
    failedItems={owner === 'all' ? (parts ? parts.failed : failedItems) : undefined}
    pending={queuesPending || countsLoading}
    unavailable={queuesUnavailable}
    store={draft}
    locked={flags.configFile}
    href={(name, next) => scoped(Route.viewQueue({ name, tab: next }))}
    computersHref={commandCenterUrl('processing', 'computers')}
    overnightHref={commandCenterUrl('processing', 'nightly-tasks')}
    {busy}
    onPauseAll={() => request('pause-all')}
    onResumeAll={() => request('resume-all')}
    onFeature={requestFeature}
    onTask={runTask}
    onAdvanced={(feature) => showView('advanced', feature)}
    onRetry={() => void queueManager.refresh()}
    simple={view === 'everyday'}
    answer={parts ? workAnswer : undefined}
    spokenPaused={look.isV2 && spokenWords ? spokenWords.isPaused : spokenPaused || undefined}
    onAtOnce={() => (concurrencyOpen = true)}
    bar={parts && workAnswer?.tone === 'busy' ? overall : undefined}
    {list}
  />
{/snippet}

{#snippet advancedPage(layout?: Snippet<[AdvancedParts]>)}
  {#if queuesUnavailable}
    <InlineError message={$t('frameleaf_jobs_queues_load_failed')} onRetry={() => void queueManager.refresh()} />
  {:else}
    {#key featureFilter?.id}
      <JobsAdvancedList
        rows={overviewRows}
        unknown={countsLoading ? 'all' : owner === 'all' ? undefined : failedStats}
        refreshToken={overviewToken}
        initialQuery={featureFilter && !layout ? $t(`frameleaf_work_feature_${featureFilter.id}` as Translations) : ''}
        {pendingConcurrency}
        canChangeWorkers={!!draft}
        {title}
        {featureName}
        {workersOf}
        careHref={commandCenterUrl('care')}
        activityHref={Route.activity()}
        onOpen={(name, next) => void open(name, next)}
        onCommand={(command, row) => request(command, row)}
        {busy}
        onPauseAll={() => request('pause-all')}
        onResumeAll={() => request('resume-all')}
        {spokenPaused}
        onConcurrency={() => (concurrencyOpen = true)}
        onEnrichment={openEnrichmentTasks}
        onCreate={() => (createOpen = true)}
        simple={view === 'everyday'}
        page={layout}
        onChanged={() => {
          jobsReload++;
          void queueManager.refresh();
        }}
      />
    {/key}
  {/if}
{/snippet}

{#snippet recent()}
  <details class="fl2-bw-recent" bind:open={recentOpen}>
    <summary>{$t('frameleaf_bgwork_recent_work')}</summary>
    {#if recentOpen}
      {@render earlier()}
    {/if}
  </details>
{/snippet}

{#if look.isV2 && !selectedName}
  <!-- 2.0 (FL-2491): one list in both views; Advanced opens each feature to its tasks. -->
  <KitPage>
    {#if hasMessages}
      <div class="jm-first">{@render messages()}</div>
    {/if}
    {@render account()}
    {#await import('$lib/components/frameleaf/look2/BackgroundWorkList.svelte')}
      <div aria-busy="true"></div>
    {:then { default: BackgroundWorkList }}
      {#key `${view}${featureFilter?.id}`}
        {#snippet layout(parts: AdvancedParts)}
          {#snippet list(kit: FeatureParts)}
            {#snippet every(placeOf?: (feature: WorkFeature) => string)}
              <BackgroundWorkList
                {parts}
                kit={placeOf ? { ...kit, placeOf } : kit}
                everyday={view === 'everyday'}
                {summary}
                {spokenWords}
                {busy}
                start={featureFilter?.id}
                computersHref={commandCenterUrl('processing', 'computers')}
                onFeature={requestFeature}
                onSpoken={(isPaused) => void pauseSpoken(isPaused)}
                {recent}
              />
            {/snippet}
            {#if workPage}
              {@render workPage({
                parts,
                kit,
                everyday: view === 'everyday',
                summary,
                spokenWords,
                busy,
                start: featureFilter?.id,
                onFeature: requestFeature,
                onTask: runTask,
                onSpoken: (isPaused) => void pauseSpoken(isPaused),
                every,
              })}
            {:else}
              {@render kit.paces()}
              {@render every()}
            {/if}
          {/snippet}
          <div class="kit-rhythm">{@render everydayPage(parts, list)}</div>
        {/snippet}
        {@render advancedPage(layout)}
      {/key}
      {#if view === 'advanced'}
        <CloudBackgroundWork />
      {/if}
    {:catch}
      <InlineError message={$t('frameleaf_jobs_queues_load_failed')} onRetry={() => location.reload()} />
    {/await}
  </KitPage>
{:else if view === 'everyday'}
  <!-- Everyday (approved design, 2026-11-04): pace, when heavy work runs, and each feature. -->
  <KitPage>
    {#if hasMessages}
      <div class="jm-first">{@render messages()}</div>
    {/if}
    {@render views()}
    {@render everydayPage()}
  </KitPage>
{:else if !selectedName}
  <!--
    Advanced, the list (approved design, 2026-11-12, FL-1486): what went wrong first, then each task with
    why it is not running, the tools at the foot. Recent work is in Activity. A page of data: it uses the whole
    pane (FL-1785).
  -->
  <KitPage wide>
    {@render views()}
    <section class="jobs-manager" aria-label={$t('frameleaf_jobs_label')} bind:this={main}>
      {@render messages()}
      {@render account()}
      {@render advancedPage()}
      <!-- FL-164: Frameleaf Cloud backup and restore work, with pause, resume and cancel -->
      <CloudBackgroundWork />
    </section>
  </KitPage>
{:else}
  <!-- Advanced: one task's screen with its Active, Waiting, Failed and History jobs. A table of jobs: the whole pane (FL-1829). -->
  <KitPage wide>
    {@render views()}
    <section class="jobs-manager" aria-label={$t('frameleaf_jobs_label')} bind:this={main}>
      <header class="jm-header">
        <div>
          <p class="jm-eyebrow">
            {selectedName
              ? $t('frameleaf_bgwork_adv_part_of', { values: { name: featureName(selectedName) } })
              : $t('frameleaf_bgwork_adv_overline')}
          </p>
          <h2>{selected ? title(selected.definition) : $t('frameleaf_bgwork_adv_title')}</h2>
          <p>{selected ? description(selected.definition) : $t('frameleaf_bgwork_adv_description')}</p>
        </div>
        <div class="jm-header-actions">
          {#if selectedName}
            <Button onclick={() => void open()}>
              <Icon icon={mdiArrowLeft} size="1rem" aria-hidden={true} />
              {$t('frameleaf_bgwork_all_tasks')}
            </Button>
          {/if}
          {#if selected && RUN_ONE.has(selected.definition.name)}
            <Button onclick={() => (runOneOpen = true)}>
              <Icon icon={mdiPlay} size="1rem" aria-hidden={true} />
              {$t('frameleaf_jobs_run_one')}
            </Button>
          {:else if selected && RUN_ONE_LATER.has(selected.definition.name)}
            <span title={$t('frameleaf_bgwork_run_one_unavailable')}>
              <Button disabled>
                <Icon icon={mdiPlay} size="1rem" aria-hidden={true} />
                {$t('frameleaf_jobs_run_one')}
              </Button>
            </span>
          {/if}
          {#if pausedCount > 0}
            <Button disabled={busy} onclick={() => request('resume-all')}>
              <Icon icon={mdiPlay} size="1rem" aria-hidden={true} />
              {$t('frameleaf_jobs_resume_paused', { values: { count: pausedCount } })}
            </Button>
          {/if}
          {#if draft}
            <Button onclick={() => (concurrencyOpen = true)}>
              <Icon icon={mdiTuneVariant} size="1rem" aria-hidden={true} />
              {pendingConcurrency > 0
                ? $t('frameleaf_jobs_concurrency_pending', { values: { count: pendingConcurrency } })
                : $t('frameleaf_jobs_concurrency')}
            </Button>
          {/if}
          <Button onclick={openEnrichmentTasks}>
            <Icon icon={mdiImageSearchOutline} size="1rem" aria-hidden={true} />
            {$t('frameleaf_jobs_enrichment_tasks')}
          </Button>
          <Button variant="primary" onclick={() => (createOpen = true)}>
            <Icon icon={mdiPlus} size="1rem" aria-hidden={true} />
            {$t('frameleaf_jobs_create_job')}
          </Button>
        </div>
      </header>

      <div class="jm-metrics" aria-busy={countsLoading}>
        {#each metrics as metric (metric.label)}
          <div class="jm-metric" class:warning={metric.warning}>
            <Icon icon={metric.icon} size="22px" aria-hidden={true} />
            <div>
              <span>{metric.label}</span>
              <strong>{@render changing(count(metric.value))}</strong>
              {#if 'followUp' in metric && metric.followUp}
                {@render followUpCount(metric.followUp)}
              {/if}
            </div>
          </div>
        {/each}
      </div>
      {@render messages()}

      <div class="jm-filterbar">
        <label class="jm-search">
          <Icon icon={mdiMagnify} size="16px" aria-hidden={true} />
          <span class="jm-sr"
            >{selectedName ? $t('frameleaf_jobs_search_jobs') : $t('frameleaf_jobs_search_queues')}</span
          >
          <input
            type="search"
            maxlength="200"
            placeholder={selectedName ? $t('frameleaf_jobs_search_jobs_placeholder') : $t('frameleaf_bgwork_find_task')}
            bind:value={query}
          />
        </label>
      </div>
      <p class="jm-scope">
        <Icon icon={mdiAccountMultipleOutline} size="15px" aria-hidden={true} />
        {$t('frameleaf_jobs_account_scope', { values: { name: ownerName } })}
      </p>

      {#if selected}
        {@const { definition, queue } = selected}
        {@const queueCounts = jobCounts(statsOf(queue) ?? NO_STATS)}
        {@const blocked = blockedReason(selected)}
        <div class="jm-queue-actions">
          <div>
            {@render queueStatus(jobQueueStatus(queue))}
            <span>
              {$t('frameleaf_jobs_active_across', {
                values: { count: number(queueCounts.active), workers: workersOf(definition.name) },
              })}{isFixed(definition.name) ? ` · ${$t('frameleaf_jobs_fixed')}` : ''}{definition.canPause
                ? ''
                : ` · ${$t('frameleaf_jobs_pause_unavailable')}`}
            </span>
          </div>
          <div>
            <Button
              disabled={!definition.canPause || busy}
              onclick={() => request(queue.isPaused ? 'resume' : 'pause', selected)}
            >
              <Icon icon={queue.isPaused ? mdiPlay : mdiPause} size="1rem" aria-hidden={true} />
              {queue.isPaused ? $t('frameleaf_jobs_resume') : $t('frameleaf_jobs_pause')}
            </Button>
            {#if definition.run}
              <span title={blocked || undefined}>
                <Button variant="primary" disabled={!!blocked} onclick={() => request('run', selected)}>
                  <Icon icon={mdiPlay} size="1rem" aria-hidden={true} />
                  {runLabel(definition)}
                </Button>
              </span>
            {/if}
            {#if definition.refresh}
              <span title={blocked || undefined}>
                <Button disabled={!!blocked} onclick={() => request('refresh', selected)}>
                  {$t('frameleaf_jobs_refresh_faces')}
                </Button>
              </span>
            {/if}
            {#if definition.force}
              <span title={blocked || undefined}>
                <Button disabled={!!blocked} onclick={() => request('force', selected)}>{forceLabel(definition)}</Button
                >
              </span>
            {/if}
          </div>
        </div>
        {#if isFeatureOff(definition, flags)}
          <div class="jm-message">
            <Icon icon={mdiCogOutline} size="16px" aria-hidden={true} />
            {$t('frameleaf_jobs_feature_off')}
            <Button onclick={() => void goto(commandCenterUrl('intelligence', definition.feature?.section))}>
              {$t('frameleaf_jobs_feature_settings')}
            </Button>
          </div>
        {/if}
        {#if definition.name === QueueName.StorageTemplateMigration}
          <div class="jm-message">
            <Icon icon={mdiCogOutline} size="16px" aria-hidden={true} />
            <span><QueueStorageMigrationDescription /></span>
          </div>
        {/if}

        <div class="jm-tabs" role="tablist" aria-label={$t('frameleaf_jobs_state_label')}>
          {#each JOB_TABS as item (item)}
            <button
              type="button"
              id="jm-tab-{item}"
              role="tab"
              aria-selected={tab === item}
              aria-controls="jm-jobs-panel"
              tabindex={tab === item ? 0 : -1}
              onkeydown={onTabKey}
              onclick={() => selectTab(item)}
            >
              {$t(`frameleaf_jobs_tab_${item}` as Translations)}
              <span>{count(jobTabCount(item, queueCounts), definition.name)}</span>
            </button>
          {/each}
        </div>
        <div class="jm-tab-actions">
          <p>{$t(`frameleaf_jobs_tab_help_${tab}` as Translations)}</p>
          {#if tab === 'failed'}
            <div>
              <Button disabled={!queueCounts.failed} onclick={() => request('retry-failed', selected)}>
                <Icon icon={mdiRedo} size="1rem" aria-hidden={true} />
                {$t('frameleaf_bgwork_try_again')}
              </Button>
              <Button disabled={!queueCounts.failed} onclick={() => request('remove-failed', selected)}>
                {$t('frameleaf_bgwork_stop_trying')}
              </Button>
            </div>
          {:else if tab === 'waiting'}
            <Button
              disabled={!queue.statistics.waiting && !queue.statistics.paused}
              onclick={() => request('clear-waiting', selected)}
            >
              {$t('frameleaf_bgwork_clear_waiting')}
            </Button>
          {/if}
        </div>
        <div
          id="jm-jobs-panel"
          role="tabpanel"
          aria-labelledby="jm-tab-{tab}"
          tabindex="0"
          class="jm-table-wrap"
          aria-busy={!jobsLoaded}
        >
          <table class="jm-jobs">
            <thead>
              <tr>
                <th scope="col">{$t('frameleaf_jobs_column_job')}</th>
                <th scope="col">{$t('frameleaf_jobs_column_account')}</th>
                <th scope="col">{$t('frameleaf_jobs_column_worker')}</th>
                <th scope="col">{$t('frameleaf_jobs_column_status')}</th>
                <th scope="col">{$t('frameleaf_jobs_column_created')}</th>
                <th scope="col"><span class="jm-sr">{$t('frameleaf_jobs_column_details')}</span></th>
              </tr>
            </thead>
            <tbody>
              {#each shownJobs as job (job.key)}
                <tr>
                  <th scope="row">
                    <button
                      type="button"
                      class="jm-job-name"
                      onclick={() => {
                        detail = job;
                        detailOpen = true;
                      }}
                    >
                      {jobTitle(job.name)}
                      {#if subject(job)}
                        <small>{subject(job)}</small>
                      {/if}
                      {#if job.status === 'failed' && job.cause}
                        <!-- FL-1785: what went wrong in plain words; the server's own are in the details -->
                        <span class="jm-job-plain">
                          <b>{$t(`frameleaf_jobs_adv_cause_${PROBLEM_KEYS[job.cause]}` as Translations)}</b>
                          {$t(`frameleaf_jobs_adv_cause_${PROBLEM_KEYS[job.cause]}_safe_one` as Translations)}
                        </span>
                      {:else if job.status === 'failed' && job.failedReason}
                        <span class="jm-job-error">{job.failedReason}</span>
                      {/if}
                    </button>
                  </th>
                  <td>{accountName(job)}</td>
                  <td>{@render worker(job)}</td>
                  <td>{@render queueStatus(job.status)}</td>
                  <td><time datetime={new Date(job.timestamp).toISOString()}>{timestamp(job.timestamp)}</time></td>
                  <td class="jm-row-actions">
                    {#if job.id && STARTABLE.has(job.status)}
                      <Button variant="quiet" onclick={() => void oneJob(job, 'start')}
                        >{$t('frameleaf_bgwork_start_now')}</Button
                      >
                    {:else if job.id && job.status === QueueJobStatus.Failed}
                      <Button variant="quiet" onclick={() => void oneJob(job, 'retry')}
                        >{$t('frameleaf_jobs_retry_one')}</Button
                      >
                    {/if}
                    <button
                      type="button"
                      class="jm-icon-button"
                      aria-label={$t('frameleaf_jobs_details_for', { values: { name: jobTitle(job.name) } })}
                      onclick={() => {
                        detail = job;
                        detailOpen = true;
                      }}
                    >
                      <Icon icon={mdiChevronRight} size="1rem" aria-hidden={true} />
                    </button>
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
          {#if jobsFailed}
            <InlineError
              message={$t('frameleaf_jobs_jobs_load_failed')}
              onRetry={() => {
                lastLoad = 0;
                jobsReload++;
              }}
            />
          {:else if jobsLoaded && matchingJobs.length === 0}
            <EmptyState
              compact
              icon={tab === 'failed' ? mdiCheckCircleOutline : mdiClockOutline}
              title={tab === 'failed'
                ? $t('frameleaf_jobs_empty_failed')
                : $t('frameleaf_jobs_empty_state', {
                    values: { state: $t(`frameleaf_jobs_empty_state_${tab}` as Translations) },
                  })}
              message={owner === 'all'
                ? $t('frameleaf_jobs_empty_help')
                : $t('frameleaf_jobs_empty_help_account', { values: { name: ownerName } })}
            />
          {/if}
        </div>
        {#if matchingJobs.length > shownJobs.length}
          <div class="jm-load-more">
            <Button onclick={() => (shown += PAGE_SIZE)}>
              {$t('frameleaf_jobs_show_more', { values: { count: matchingJobs.length - shownJobs.length } })}
            </Button>
          </div>
        {/if}

        <details class="jm-history" bind:open={trendOpen}>
          <summary>
            <Icon icon={mdiClockOutline} size="16px" aria-hidden={true} />
            {$t('frameleaf_jobs_trend')}
          </summary>
          <p>{$t('frameleaf_jobs_trend_help')}</p>
          {#if trendOpen}
            {#await import('$lib/components/frameleaf/jobs/QueueGraph.svelte') then { default: QueueGraph }}
              <QueueGraph {queue} class="h-[300px]" />
            {/await}
          {/if}
        </details>
      {/if}

      {@render earlier()}
    </section>
  </KitPage>
{/if}

{#snippet views()}
  <!-- 2.0 has one view switch for the whole app -->
  {#if !look.isV2}
    <div class="jm-views">
      <SegmentedControl
        label={$t('frameleaf_bgwork_view_label')}
        options={[
          { value: 'everyday', label: $t('frameleaf_bgwork_view_everyday') },
          { value: 'advanced', label: $t('frameleaf_bgwork_view_advanced') },
        ]}
        value={view}
        onChange={(next) => showView(next as 'everyday' | 'advanced')}
      />
      <span
        >{view === 'advanced'
          ? $t('frameleaf_bgwork_view_advanced_hint')
          : $t('frameleaf_bgwork_view_everyday_hint')}</span
      >
    </div>
  {/if}
{/snippet}

{#snippet worker(job: JobRow)}
  <span class="jm-destination" title={job.worker.name ?? undefined}>
    <Icon
      icon={job.worker.kind === QueueJobWorkerKind.FrameleafCloud ? mdiCloudOutline : mdiDesktopTowerMonitor}
      size="15px"
      aria-hidden={true}
    />
    {workerLabel(job)}
  </span>
{/snippet}

{#snippet queueStatus(value: JobQueueStatus | QueueJobStatus)}
  <!-- Keyed, so a status that changes while the page is open (a queue starting work) fades in. -->
  {#key value}
    <span class="jm-status" data-status={value} in:reveal><i></i>{statusLabel(value)}</span>
  {/key}
{/snippet}

<!-- A live figure: when it changes, the new value fades in so the change is seen (finding 78). -->
{#snippet changing(value: string)}
  {#key value}<span class="jm-changing" in:reveal>{value}</span>{/key}
{/snippet}

{#snippet followUpCount(value: number)}
  <small class="jm-follow-up" title={$t('frameleaf_jobs_follow_up_hint')}>
    {$t('frameleaf_jobs_follow_up_waiting', { values: { count: number(value) } })}
  </small>
{/snippet}

<Dialog title={review?.title ?? ''} closeLabel={$t('close')} bind:open={reviewOpen}>
  {#if review}
    <div class="jm-review">
      <p>{review.detail}</p>
      <dl>
        <div>
          <dt>{$t('frameleaf_jobs_review_scope')}</dt>
          <dd>
            {owner === 'all'
              ? $t('frameleaf_jobs_review_all_accounts')
              : $t('frameleaf_jobs_review_every_account', { values: { name: ownerName } })}
          </dd>
        </div>
        <div>
          <dt>{$t('frameleaf_jobs_review_affected')}</dt>
          <dd>{$t('frameleaf_jobs_review_affected_count', { values: { count: review.affected } })}</dd>
        </div>
      </dl>
      {#if review.note}
        <p class="jm-muted">{review.note}</p>
      {/if}
      {#if review.error}
        <p class="jm-review-error" role="alert">{review.error}</p>
      {/if}
      {#if owner !== 'all'}
        <p class="jm-muted">{$t('frameleaf_jobs_review_filter_note')}</p>
      {/if}
      {#if review.dangerous}
        <label class="jm-confirm">
          <input type="checkbox" bind:checked={acknowledged} />
          {$t('frameleaf_jobs_review_acknowledge')}
        </label>
      {/if}
      <footer>
        <Button variant="quiet" onclick={() => (reviewOpen = false)}>{$t('frameleaf_jobs_review_keep')}</Button>
        <!-- A destructive command takes the danger button, as every other one does (finding 74). -->
        <Button
          variant={review.dangerous ? 'danger' : 'primary'}
          disabled={working || !!review.error || (review.dangerous && !acknowledged)}
          onclick={() => void confirm()}
        >
          {review.title}
        </Button>
      </footer>
    </div>
  {/if}
</Dialog>

{#if selected && RUN_ONE.has(selected.definition.name)}
  <RunOneDialog
    bind:open={runOneOpen}
    title={$t('frameleaf_jobs_run_one_title')}
    verb={$t('frameleaf_bgwork_start_now')}
    note={`${$t(
      selected.definition.name === QueueName.VideoConversion
        ? 'frameleaf_jobs_run_one_body_video'
        : 'frameleaf_jobs_run_one_body',
      { values: { name: runLabelFor(selected.definition) } },
    )}${selected.queue.isPaused ? ` ${$t('frameleaf_jobs_run_one_paused')}` : ''}`}
    videosOnly={selected.definition.name === QueueName.VideoConversion}
    photosOnly={selected.definition.name === QueueName.NsfwDetection}
    onStart={runOne}
  />
{/if}

<!-- FL-1829: wide enough for what went wrong, the server's words and the job's data without wrapping every line -->
<Dialog title={detail ? jobTitle(detail.name) : ''} closeLabel={$t('close')} size="medium" bind:open={detailOpen}>
  {#if detail}
    <div class="jm-job-detail">
      {@render queueStatus(detail.status)}
      <dl>
        <div>
          <dt>{$t('frameleaf_jobs_detail_job')}</dt>
          <dd>{jobTitle(detail.name)}</dd>
        </div>
        <div>
          <dt>{$t('frameleaf_jobs_detail_account')}</dt>
          <dd>{accountName(detail)}</dd>
        </div>
        <div>
          <dt>{$t('frameleaf_jobs_detail_worker')}</dt>
          <dd>{workerLabel(detail)}{detail.worker.name ? ` · ${detail.worker.name}` : ''}</dd>
        </div>
        {#if detail.attemptsMade !== undefined}
          <div>
            <dt>{$t('frameleaf_jobs_detail_attempt')}</dt>
            <dd>{number(detail.attemptsMade)}</dd>
          </div>
        {/if}
        <div>
          <dt>{$t('frameleaf_jobs_detail_created')}</dt>
          <dd>{timestamp(detail.timestamp)}</dd>
        </div>
      </dl>
      {#if detail.status === 'failed'}
        <div class="jm-failure" class:jm-plain={!!detail.cause}>
          {#if detail.cause}
            {@const key = PROBLEM_KEYS[detail.cause]}
            {@const risk = PROBLEMS_AT_RISK.has(detail.cause)}
            <h3>{$t(`frameleaf_jobs_adv_cause_${key}` as Translations)}</h3>
            <p class="jm-plain-safe" class:jm-plain-risk={risk}>
              <Icon icon={risk ? mdiAlertOutline : mdiShieldCheckOutline} size="17px" aria-hidden={true} />
              <span>{$t(`frameleaf_jobs_adv_cause_${key}_safe_one` as Translations)}</span>
            </p>
            <p>{$t(`frameleaf_jobs_adv_cause_${key}_todo` as Translations)}</p>
            {#if detail.failedReason}
              <details class="jm-said">
                <summary>{$t('frameleaf_jobs_adv_said')}</summary>
                <code>{detail.failedReason}</code>
              </details>
            {/if}
          {:else}
            <h3>{$t('frameleaf_jobs_detail_error')}</h3>
            <p>{detail.failedReason || $t('frameleaf_jobs_detail_error_none')}</p>
          {/if}
          <div class="jm-failure-actions">
            <Button onclick={() => void goto(Route.systemWorkers())}>{$t('frameleaf_jobs_check_workers')}</Button>
            {#if detailProblem}
              <a class="button" href={commandCenterUrl('care', 'files', { file: detailProblem.findingId })}>
                {$t('frameleaf_jobs_in_library_care')}
              </a>
            {/if}
            {#if detail.id}
              <Button variant="primary" onclick={() => detail && void oneJob(detail, 'retry')}>
                {$t('frameleaf_jobs_retry_one')}
              </Button>
            {/if}
          </div>
        </div>
      {:else if detail.id && STARTABLE.has(detail.status)}
        <div class="jm-detail-actions">
          <Button variant="primary" onclick={() => detail && void oneJob(detail, 'start')}>
            {$t('frameleaf_bgwork_start_now')}
          </Button>
        </div>
      {/if}
      <details>
        <summary>{$t('frameleaf_jobs_detail_technical')}</summary>
        <dl>
          <div>
            <dt>{$t('frameleaf_jobs_detail_id')}</dt>
            <dd><code>{detail.id ?? '—'}</code></dd>
          </div>
          <div>
            <dt>{$t('frameleaf_jobs_detail_handler')}</dt>
            <dd><code>{detail.name}</code></dd>
          </div>
        </dl>
        <pre>{JSON.stringify(detail.data ?? {}, null, 2)}</pre>
      </details>
      <footer>
        <Button variant="primary" onclick={() => (detailOpen = false)}>{$t('frameleaf_jobs_detail_done')}</Button>
      </footer>
    </div>
  {/if}
</Dialog>

{#if draft}
  <JobsConcurrencyDialog
    bind:open={concurrencyOpen}
    store={draft}
    disabled={flags.configFile}
    capacity={flags.jobCapacity}
    {title}
  />
{/if}
<JobsCreateDialog
  bind:open={createOpen}
  queueTitle={(name) => {
    const definition = jobQueue(name);
    return definition ? title(definition) : name;
  }}
  onSelect={selectManual}
/>
<JobsEnrichmentDialog
  bind:open={enrichmentOpen}
  store={draft}
  onReview={requestEnrichment}
  onReviewSettings={() => void goto(Route.systemSettings({ isOpen: OpenQueryParam.IMAGE_DESCRIPTION }))}
/>

<style>
  /* The template's `jobs-manager.css`, on the Frameleaf tokens. */
  .jobs-manager {
    --jm-green: var(--fl-accent);
    --jm-red: var(--fl-danger);
    --jm-amber: var(--fl-warning);
    color: var(--fl-text);
    min-width: 0;
    padding: 0 0 var(--fl-space-5);
    font-size: 13px;
    line-height: 1.5;
  }
  .jobs-manager button,
  .jobs-manager input {
    font: inherit;
  }
  /* The first page's own messages, above the kit's sections. */
  .jm-first {
    --jm-red: var(--fl-danger);
    display: grid;
    gap: var(--fl-space-2);
    font-size: var(--fl-font-callout);
  }
  /* 2.0: the parts of the one list keep the page's rhythm between them */
  .kit-rhythm {
    container: kit / inline-size;
    display: grid;
    gap: var(--fl-space-6);
    min-width: 0;
  }
  .jm-overall {
    padding: 0 var(--fl-space-6) var(--fl-space-6);
  }
  .fl2-bw-recent {
    margin-top: var(--fl-space-8);
  }
  .fl2-bw-recent > summary {
    font-size: 20px;
    font-weight: 650;
    letter-spacing: -0.02em;
    cursor: pointer;
  }
  .jm-sr {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip: rect(0 0 0 0);
    white-space: nowrap;
  }
  .jm-header {
    display: flex;
    gap: var(--fl-space-5);
    justify-content: space-between;
    align-items: flex-start;
    margin-bottom: var(--fl-space-6);
  }
  .jm-header h2 {
    font-size: var(--fl-font-title);
    font-weight: 600;
    letter-spacing: -0.6px;
    margin: var(--fl-space-half) 0 var(--fl-space-2);
  }
  /* The title column keeps room for its overline and name; the actions wrap beside it, as in the prototype. */
  .jm-header > div:first-child {
    flex: 1 1 22rem;
    min-width: 0;
  }
  .jm-header p {
    margin: 0;
    color: var(--fl-muted);
    max-width: 610px;
  }
  /* The prototype's `.jm-eyebrow`: smaller than the page's own overline, which sits above the page title. */
  .jm-header .jm-eyebrow {
    font-size: var(--fl-font-micro);
    letter-spacing: 1.3px;
    text-transform: uppercase;
  }
  .jm-header-actions {
    flex: 0 1 auto;
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-2);
    justify-content: flex-end;
  }
  a.button {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
    text-decoration: none;
    white-space: nowrap;
  }
  .jm-metrics {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
    overflow: hidden;
    margin-bottom: var(--fl-space-6);
    background: var(--fl-panel);
  }
  .jm-metric {
    display: flex;
    align-items: center;
    gap: var(--fl-space-4);
    padding: var(--fl-space-5);
    color: var(--fl-muted);
  }
  .jm-changing {
    display: inline-block;
  }
  .jm-metric + .jm-metric {
    border-inline-start: 1px solid var(--fl-border);
  }
  .jm-metric.warning,
  .jm-metric.warning strong {
    color: var(--jm-red);
  }
  .jm-metric div > span {
    display: block;
    color: var(--fl-muted);
    font-size: 11px;
  }
  .jm-metric strong {
    display: block;
    color: var(--fl-text);
    font-size: 25px;
    font-weight: 600;
    line-height: 1.4;
    font-variant-numeric: var(--fl-numeric);
  }
  .jm-filterbar {
    display: flex;
    gap: var(--fl-space-3);
    align-items: end;
    margin: var(--fl-space-6) 0 var(--fl-space-3);
    flex-wrap: wrap;
  }
  .jobs-manager input:not([type='checkbox']) {
    color: var(--fl-text);
    background: var(--fl-panel);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    min-height: var(--fl-control-height);
    padding: 0 var(--fl-space-3);
    outline-offset: var(--fl-focus-offset);
  }
  .jm-search {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
    background: var(--fl-panel);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    padding: 0 var(--fl-space-3);
    min-width: 200px;
    flex: 1;
    color: var(--fl-muted);
  }
  .jobs-manager .jm-search input {
    border: 0;
    background: transparent;
    min-width: 0;
    width: 100%;
    min-height: calc(var(--fl-control-height) - 2px);
    padding: 0;
  }
  .jm-search:focus-within {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
  /* The ring is drawn on the field's frame (:focus-within above), not on the bare input. */
  .jm-search input:focus-visible {
    outline: 0;
  }
  .jm-scope {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
    font-size: 11px;
    color: var(--fl-muted);
    margin: var(--fl-space-3) 0 var(--fl-space-5);
  }
  .jm-table-wrap {
    overflow-x: auto;
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
  }
  .jobs-manager table {
    border-collapse: collapse;
    width: 100%;
    text-align: start;
    min-width: 640px;
  }
  .jobs-manager th,
  .jobs-manager td {
    padding: var(--fl-space-3) var(--fl-space-4);
    border-bottom: 1px solid var(--fl-border);
    vertical-align: middle;
  }
  .jobs-manager th {
    font-weight: 500;
    text-align: start;
  }
  .jobs-manager thead th {
    font-size: 11px;
    font-weight: 650;
    letter-spacing: 0.4px;
    color: var(--fl-muted);
    background: var(--fl-panel);
    white-space: nowrap;
  }
  .jobs-manager tbody tr:last-child > * {
    border-bottom: 0;
  }
  .jobs-manager tbody tr:hover {
    background: color-mix(in srgb, var(--fl-muted) 5%, transparent);
  }
  .jm-row-actions {
    white-space: nowrap;
    text-align: end;
  }
  .jm-row-actions > :global(* + *) {
    margin-inline-start: var(--fl-space-2);
  }
  .jm-icon-button,
  .jm-job-name {
    appearance: none;
    color: inherit;
    background: none;
    border: 0;
    text-align: start;
    padding: 0;
    cursor: pointer;
  }
  .jm-icon-button {
    display: inline-grid;
    place-items: center;
    min-width: var(--fl-control-height);
    min-height: var(--fl-control-height);
    border-radius: var(--fl-radius-control);
  }
  .jm-follow-up {
    display: block;
    font-size: 11px;
    font-weight: 400;
    color: var(--fl-muted);
    margin-top: var(--fl-space-half);
  }
  .jm-icon-button:hover:not(:disabled) {
    background: var(--fl-raised);
  }
  .jm-icon-button:disabled {
    color: var(--fl-muted);
    cursor: not-allowed;
  }
  .jm-job-name small {
    display: block;
    font-size: 11px;
    color: var(--fl-muted);
    font-weight: 400;
    margin-top: var(--fl-space-half);
  }
  .jm-status {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
    white-space: nowrap;
    font-size: 11px;
    color: var(--fl-muted);
  }
  .jm-status i {
    display: block;
    width: 5px;
    height: 5px;
    border-radius: 50%;
    background: currentColor;
  }
  .jm-status:is([data-status='active'], [data-status='completed']) {
    color: var(--jm-green);
  }
  .jm-status[data-status='failed'] {
    color: var(--jm-red);
  }
  .jm-status:is([data-status='paused'], [data-status='delayed']) {
    color: var(--jm-amber);
  }
  .jm-queue-actions {
    display: flex;
    justify-content: space-between;
    gap: var(--fl-space-4);
    padding: var(--fl-space-4) 0;
    border-top: 1px solid var(--fl-border);
  }
  .jm-queue-actions > div {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    flex-wrap: wrap;
  }
  /* The status line's summary only: the buttons' wrappers on the right keep the button's own size. */
  .jm-queue-actions > div:first-child > span:not(.jm-status) {
    color: var(--fl-muted);
    font-size: 11px;
  }
  .jm-tabs {
    display: flex;
    gap: var(--fl-space-5);
    border-bottom: 1px solid var(--fl-border);
    margin-top: var(--fl-space-1);
  }
  .jm-tabs button {
    background: none;
    color: var(--fl-muted);
    border: 0;
    border-bottom: 2px solid transparent;
    padding: var(--fl-space-3) 1px; /* fl-tokens-allow: hairline under the 2px step */
    cursor: pointer;
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
  }
  .jm-tabs button[aria-selected='true'] {
    border-bottom-color: var(--jm-green);
    color: var(--fl-text);
  }
  .jm-tabs button span {
    font-size: 11px;
    background: var(--fl-panel);
    border-radius: var(--fl-radius-pill);
    padding: 1px var(--fl-space-2); /* fl-tokens-allow: hairline under the 2px step */
    font-variant-numeric: var(--fl-numeric);
  }
  .jm-tab-actions {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    justify-content: space-between;
    min-height: 64px;
    padding: var(--fl-space-3) 0;
  }
  .jm-tab-actions p {
    font-size: 11px;
    color: var(--fl-muted);
    margin: 0;
  }
  .jm-tab-actions > div {
    display: flex;
    gap: var(--fl-space-2);
  }
  .jm-job-name {
    max-width: 360px;
    overflow-wrap: anywhere;
  }
  .jm-job-name small {
    max-width: 320px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .jm-jobs td {
    font-size: 12px;
  }
  /* jobs-manager.css `.jm-destination` (the Worker column). */
  .jm-destination {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
    white-space: nowrap;
  }
  .jm-destination :global(svg) {
    color: var(--fl-muted);
  }
  .jm-load-more {
    display: flex;
    justify-content: center;
    margin: var(--fl-space-4) auto;
  }
  .jm-message {
    display: flex;
    gap: var(--fl-space-2);
    align-items: center;
    padding: var(--fl-space-3) var(--fl-space-4);
    margin: var(--fl-space-3) 0;
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
    font-size: 12px;
    background: var(--fl-panel);
    color: var(--fl-muted);
  }
  .jm-message > :global(:first-child) {
    flex: none;
    color: var(--jm-green);
  }
  .jm-message > :global(:last-child:is(button)) {
    margin-inline-start: auto;
  }
  .jm-message.jm-error {
    color: var(--jm-red);
    border-color: color-mix(in srgb, var(--jm-red) 40%, transparent);
  }
  .jm-message.jm-error > :global(:first-child) {
    color: inherit;
  }
  .jm-history {
    border-top: 1px solid var(--fl-border);
    margin-top: var(--fl-space-6);
    padding-top: var(--fl-space-4);
  }
  .jm-history summary > span {
    font-size: 11px;
    background: var(--fl-panel);
    padding: 1px var(--fl-space-2); /* fl-tokens-allow: hairline under the 2px step */
    border-radius: var(--fl-radius-pill);
  }
  .jm-history ol {
    padding: 0;
    list-style: none;
  }
  .jm-history li {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-4);
    padding: var(--fl-space-3) 0;
    border-bottom: 1px solid var(--fl-border);
  }
  .jm-history li strong {
    display: block;
    font-size: 12px;
    font-weight: 500;
  }
  .jm-history li span,
  .jm-history time {
    font-size: 11px;
    color: var(--fl-muted);
  }
  .jm-history time {
    white-space: nowrap;
  }
  .jm-job-error {
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
    color: var(--jm-red);
    font-size: 11px;
    margin-top: var(--fl-space-2);
    max-width: 350px;
    line-height: 1.5;
  }
  .jm-failure {
    margin: var(--fl-space-4) 0;
    padding: var(--fl-space-4);
    border: 1px solid color-mix(in srgb, var(--jm-red) 40%, transparent);
    border-radius: var(--fl-radius-card);
  }
  .jm-failure h3 {
    margin: 0 0 var(--fl-space-1);
    font-size: 13px;
    color: var(--jm-red);
  }
  /* FL-1785: a failure in plain words is information, not an alarm */
  .jm-job-plain {
    display: block;
    margin-top: var(--fl-space-2);
    max-width: 420px;
    color: var(--fl-muted);
    font-size: 12px;
    font-weight: 400;
    line-height: 1.5;
  }
  .jm-job-plain b {
    display: block;
    color: var(--fl-text);
    font-weight: 500;
  }
  .jm-failure.jm-plain {
    padding: var(--fl-space-4);
    border-color: var(--fl-border);
    background: var(--fl-panel);
  }
  .jm-failure.jm-plain h3 {
    margin-bottom: var(--fl-space-3);
    font-size: 15px;
    color: var(--fl-text);
  }
  .jm-plain-safe {
    display: flex;
    align-items: flex-start;
    gap: var(--fl-space-2);
  }
  .jm-plain-safe :global(svg) {
    flex: none;
    margin-top: var(--fl-space-1);
    color: var(--fl-accent);
  }
  .jm-plain-risk :global(svg) {
    color: var(--fl-warning);
  }
  .jm-said {
    margin-bottom: var(--fl-space-3);
  }
  .jm-said summary {
    color: var(--fl-accent);
    cursor: pointer;
  }
  .jm-said code {
    display: block;
    margin-top: var(--fl-space-2);
    padding: var(--fl-space-3);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-sm);
    background: var(--fl-canvas);
    font-size: 12px;
    overflow-wrap: anywhere;
  }
  .jm-failure-actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-2);
  }
  .jm-failure p {
    margin: 0 0 var(--fl-space-3);
    overflow-wrap: anywhere;
  }
  .jm-history summary {
    cursor: pointer;
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
    font-weight: 550;
  }
  .jm-history > p {
    font-size: 11px;
    color: var(--fl-muted);
  }
  .jm-review,
  .jm-job-detail {
    font-size: 13px;
    line-height: 1.6;
    min-width: min(28rem, 100%);
  }
  .jm-review dl,
  .jm-job-detail dl {
    margin: var(--fl-space-5) 0;
  }
  .jm-review dl > div,
  .jm-job-detail dl > div {
    display: flex;
    justify-content: space-between;
    gap: var(--fl-space-5);
    padding: var(--fl-space-2) 0;
    border-bottom: 1px solid var(--fl-border);
  }
  .jm-review dt,
  .jm-job-detail dt {
    color: var(--fl-muted);
  }
  .jm-review dd,
  .jm-job-detail dd {
    margin: 0;
    text-align: end;
    overflow-wrap: anywhere;
    min-width: 0;
  }
  .jm-job-detail pre {
    max-height: 16rem;
    overflow: auto;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    font-size: 12px;
    padding: var(--fl-space-3);
    background: var(--fl-canvas);
    border-radius: var(--fl-radius-control);
  }
  .jm-muted {
    color: var(--fl-muted);
    font-size: 12px;
  }
  .jm-confirm {
    display: flex;
    align-items: flex-start;
    gap: var(--fl-space-3);
    padding: var(--fl-space-4);
    background: color-mix(in srgb, var(--jm-red) 8%, transparent);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
    font-size: 12px;
  }
  .jm-confirm input {
    /*
     * Centre the box on the first line of text, not below it. The app-wide control height would
     * make it 36px tall and draw the box in the middle of that; the label is the target here.
     */
    flex-shrink: 0;
    min-height: auto;
    margin: calc((1lh - 13px) / 2) 0 0;
    accent-color: var(--jm-green);
  }
  .jm-review-error {
    color: var(--fl-danger);
  }
  .jm-review footer,
  .jm-job-detail footer {
    display: flex;
    justify-content: flex-end;
    gap: var(--fl-space-2);
    margin-top: var(--fl-space-5);
  }
  @media (max-width: 1150px) {
    .jm-header {
      flex-wrap: wrap;
      gap: var(--fl-space-4);
    }
    .jm-header-actions {
      justify-content: flex-start;
    }
    .jm-metric {
      padding: var(--fl-space-4) var(--fl-space-3);
      gap: var(--fl-space-3);
    }
    .jm-metric strong {
      font-size: 23px;
    }
    .jm-queue-actions {
      flex-direction: column;
      gap: var(--fl-space-3);
    }
  }
  @media (max-width: 700px) {
    .jm-metrics {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
    .jm-metric:nth-child(3) {
      border-inline-start: 0;
      border-top: 1px solid var(--fl-border);
    }
    .jm-metric:nth-child(4) {
      border-top: 1px solid var(--fl-border);
    }
    .jm-filterbar .jm-search {
      flex-basis: 100%;
    }
    .jm-tabs {
      gap: var(--fl-space-4);
      overflow: auto;
    }
    .jm-tab-actions {
      align-items: flex-start;
      flex-direction: column;
    }
    .jm-header h2 {
      font-size: var(--fl-font-headline);
    }
  }
  /* Everyday | Advanced (approved design, 2026-11-04). */
  .jm-views {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-3);
    margin-block-end: var(--fl-space-4);
  }
  .jm-views > span {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .jm-detail-actions {
    display: flex;
    justify-content: flex-end;
  }
</style>
