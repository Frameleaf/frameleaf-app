<script lang="ts">
  import { careAttention } from '$lib/frameleaf/care-attention.svelte';
  /**
   * Library care (FL-366, after the approved prototype `settings-v2/care/landing.jsx`): opens on the
   * answer to "is my library all right?", then the four pages with their own state, then the tools.
   *
   * An administrator sees the whole household: Library Care's findings across every account, and the
   * file checks' lists. A member sees their own library and no settings. FL-520: an administrator's
   * counts come from the server's one source of findings (`getIntegrityOverview`), where a photo both
   * checkers report is counted once; a member's from their own Library care queues.
   *
   * FL-416: after an Immich import, an administrator sees "Checking your Immich library" while the
   * identical-files check reads every imported file (`ImportCheck`). Duplicates says the space identical
   * files save. Unused files is among the tools only for the server owner (`unusedFilesAccess`).
   */
  import { goto } from '$app/navigation';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import ImportCheck from '$lib/components/frameleaf/settings/care/ImportCheck.svelte';
  import { showsImportCheck } from '$lib/components/frameleaf/settings/care/import-check';
  import Coverage from '$lib/components/frameleaf/settings/kit/Coverage.svelte';
  import Hero from '$lib/components/frameleaf/settings/kit/Hero.svelte';
  import Item from '$lib/components/frameleaf/settings/kit/Item.svelte';
  import ItemList from '$lib/components/frameleaf/settings/kit/ItemList.svelte';
  import KitPage from '$lib/components/frameleaf/settings/kit/KitPage.svelte';
  import type { KitTone } from '$lib/components/frameleaf/settings/kit/Pill.svelte';
  import Said from '$lib/components/frameleaf/settings/kit/Said.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import { backupWhen } from '$lib/frameleaf/backup-overview';
  import { wrongDatesCount } from '$lib/frameleaf/date-doctor';
  import { reviewGroupCount, reviewGroupsToReview } from '$lib/frameleaf/duplicate-group-count';
  import { processingFailureCounts } from '$lib/frameleaf/processing-failures';
  import {
    fileProblemCounts,
    livePairsWaiting,
    lookingForLivePairs,
    thingsToFixCounts,
  } from '$lib/frameleaf/library-care';
  import { isFeatureOff, jobQueue } from '$lib/frameleaf/job-queues';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import { queueFacts, queueLeft, workStatus } from '$lib/frameleaf/work-status';
  import { FEATURE_WORK } from '$lib/components/frameleaf/settings/intelligence/presets';
  import { formatBytes } from '$lib/frameleaf/format-bytes';
  import { getSystemConfigDraft } from '$lib/frameleaf/system-config-draft.svelte';
  import { unusedFilesAccess } from '$lib/frameleaf/unused-files.svelte';
  import { utilitiesUrl } from '$lib/frameleaf/utilities';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { Route } from '$lib/route';
  import { locale } from '$lib/stores/preferences.store';
  import { handleError } from '$lib/utils/handle-error';
  import {
    AlbumChangeRunKind,
    AnalyticsRange,
    createJob,
    FileProblemTab,
    getAlbumCleanupStatus,
    getLatestAlbumChangeRun,
    undoLatestAlbumChangeRun,
    getAnalyticsReport,
    getAssetStatistics,
    getDuplicateReviewSummary,
    getIdenticalFilesStatus,
    getIntegrityCheckRuns,
    getIntegrityOverview,
    getLivePhotoCandidates,
    getLocationScanStatus,
    getLedgerSummary,
    getRotationSuggestions,
    getSamePhotoSummary,
    getTidyUp,
    getUtilitiesSummary,
    getQueue,
    getQueues,
    getServerStatistics,
    getSummary,
    ManualJobName,
    QueueName,
    type QueueResponseDto,
    updateQueue,
    type AlbumChangeRunResponseDto,
    type AlbumCleanupStatusResponseDto,
    type DuplicateReviewSummaryDto,
    type IdenticalFilesStatusDto,
    type IntegrityCheckRunsResponseDto,
    type IntegrityOverviewResponseDto,
    type LivePhotoCandidatesResponseDto,
    type LocationScanStatusResponseDto,
    type AssetLedgerSummaryResponseDto,
    type TidyUpStatusDto,
    type MediaHealthSummaryResponseDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiAutoFix,
    mdiBroom,
    mdiClipboardCheckOutline,
    mdiChevronRight,
    mdiClockOutline,
    mdiContentCopy,
    mdiFileAlertOutline,
    mdiFileCheckOutline,
    mdiFileClockOutline,
    mdiFileQuestionOutline,
    mdiFileSearchOutline,
    mdiImageBrokenVariant,
    mdiImageSearchOutline,
    mdiFileImageOutline,
    mdiMapMarkerOutline,
    mdiMapMarkerPlusOutline,
    mdiRobotOutline,
    mdiPlayOutline,
    mdiScreenRotation,
    mdiShieldAlertOutline,
    mdiShieldCheckOutline,
    mdiTrashCanOutline,
    mdiWrenchOutline,
  } from '@mdi/js';
  import type { Translations } from 'svelte-i18n';
  import { t } from '$lib/frameleaf/american';

  const isAdmin = $derived(authManager.user.isAdmin);

  let summary = $state<MediaHealthSummaryResponseDto>();
  /** FL-2321: the review's two tabs, read once; `reviewGroups` is their sum. */
  let reviewLanes = $state<Pick<DuplicateReviewSummaryDto, 'same' | 'alike'>>();
  const reviewGroups = $derived(reviewLanes && reviewGroupCount(reviewLanes));
  /** FL-2235: whether the look-alike groups were read, or failed to be: Things to fix waits for it. */
  let reviewGroupsRead = $state(false);
  let integrity = $state<IntegrityOverviewResponseDto>();
  let runs = $state<IntegrityCheckRunsResponseDto>();
  let total = $state<number>();
  let loaded = $state(false);
  let said = $state('');
  let starting = $state(false);

  /** FL-416: the identical-files check after an Immich import, and whether its queue is paused. */
  let identical = $state<IdenticalFilesStatusDto>();
  let checkPaused = $state(false);
  let pausing = $state(false);
  /** The space identical files save (Library analytics), for the Duplicates row. */
  let savedBytes = $state<number>();

  const readIdentical = async () => {
    try {
      const [status, queue] = await Promise.all([
        getIdenticalFilesStatus(),
        getQueue({ name: QueueName.StorageTemplateMigration }).catch(() => undefined),
      ]);
      identical = status;
      checkPaused = queue?.isPaused ?? false;
    } catch {
      identical = undefined;
    }
  };

  // FL-1807: Fix locations says how many photos have no place, as the Tools directory did (FL-519).
  let withoutPlace = $state<number>();
  const readWithoutPlace = async () => {
    try {
      withoutPlace = (await getUtilitiesSummary()).withoutPlace;
    } catch {
      withoutPlace = undefined;
    }
  };
  $effect(() => {
    void readWithoutPlace();
  });

  $effect(() => {
    if (!isAdmin) {
      return;
    }
    void unusedFilesAccess.loadForCurrentUser();
    void readIdentical();
    void getAnalyticsReport({ scope: 'all', range: AnalyticsRange.Year })
      .then((report) => (savedBytes = report.summary.savedBytes))
      .catch(() => (savedBytes = undefined));
  });

  // While the check runs, read where it stands again every few seconds.
  $effect(() => {
    if (!isAdmin || identical?.status !== 'running') {
      return;
    }
    const timer = setInterval(() => void readIdentical(), 5000);
    return () => clearInterval(timer);
  });

  const setCheckPaused = async (isPaused: boolean) => {
    pausing = true;
    try {
      const queue = await updateQueue({ name: QueueName.StorageTemplateMigration, queueUpdateDto: { isPaused } });
      checkPaused = queue.isPaused;
      said = isPaused ? $t('frameleaf_import_check_paused_said') : $t('frameleaf_import_check_resumed_said');
    } catch (error) {
      handleError(error, $t('frameleaf_import_check_pause_failed'));
    } finally {
      pausing = false;
    }
  };

  /** FL-520: the one source of findings, or nothing when it cannot be read. */
  const overviewOf = async () => {
    try {
      return await getIntegrityOverview();
    } catch {
      return undefined;
    }
  };

  $effect(() => {
    void (async () => {
      try {
        reviewLanes = await getDuplicateReviewSummary();
      } catch {
        // the row says nothing about look-alikes
      } finally {
        reviewGroupsRead = true;
      }
    })();
  });

  $effect(() => {
    const admin = isAdmin;
    let current = true;
    loaded = false;
    void Promise.all([
      getSummary(admin ? { allAccounts: true } : {}).catch(() => undefined),
      admin ? overviewOf() : Promise.resolve(undefined),
      admin ? getIntegrityCheckRuns().catch(() => undefined) : Promise.resolve(undefined),
      admin
        ? getServerStatistics()
            .then((stats) => stats.photos + stats.videos)
            .catch(() => undefined)
        : getAssetStatistics({})
            .then((stats) => stats.total)
            .catch(() => undefined),
      admin ? getQueues().catch(() => undefined) : Promise.resolve(undefined),
    ]).then(([care, reports, checks, count, work]) => {
      if (!current) {
        return;
      }
      summary = care;
      integrity = reports;
      runs = checks;
      total = count;
      queueList = work;
      loaded = true;
    });
    return () => {
      current = false;
    };
  });

  /** FL-862: how many of the reader's files Frameleaf couldn't process. */
  let unprocessed = $state(0);
  $effect(() => {
    let current = true;
    void processingFailureCounts().then((counts) => {
      if (current) {
        unprocessed = counts?.count ?? 0;
      }
    });
    return () => {
      current = false;
    };
  });

  /**
   * FL-2235: the Live Photo pairs Things to fix lists, so the row counts what the page shows: while an administrator
   * edits the settings, whether pairs are looked for is the unsaved switch, as on that page.
   */
  let live = $state<LivePhotoCandidatesResponseDto>();
  let liveRead = $state(false);
  const savedSettings = getSystemConfigDraft();
  const careDraft = $derived(isAdmin ? savedSettings?.draft.libraryCare : undefined);
  $effect(() => {
    let current = true;
    void getLivePhotoCandidates()
      .catch(() => undefined)
      .then((pairs) => {
        if (current) {
          live = pairs;
          liveRead = true;
        }
      });
    return () => {
      current = false;
    };
  });

  /** FL-2053: the reader's photos the Date & Time Doctor found, which Things to fix also lists. */
  let wrongDates = $state(0);
  let wrongDatesRead = $state(false);
  $effect(() => {
    let current = true;
    void wrongDatesCount().then((count) => {
      if (current) {
        wrongDates = count ?? 0;
        wrongDatesRead = true;
      }
    });
    return () => {
      current = false;
    };
  });

  /** FL-2467: missing photos with a likely match among the found files, which Things to fix also lists. */
  let samePhotos = $state(0);
  let samePhotosRead = $state(false);
  $effect(() => {
    let current = true;
    void (async () => {
      let total = 0;
      try {
        total = (await getSamePhotoSummary())?.total ?? 0;
      } catch {
        // Unread counts as none, as on Things to fix.
      }
      if (current) {
        samePhotos = total;
        samePhotosRead = true;
      }
    })();
    return () => {
      current = false;
    };
  });

  /** FL-958: sideways or upside-down photos waiting for a one-tap rotation fix. */
  let sidewaysCount = $state<number>();
  let sidewaysRead = $state(false);
  $effect(() => {
    if (!authManager.authenticated || authManager.isSharedLink) {
      return;
    }
    let current = true;
    void getRotationSuggestions()
      .then((result) => {
        if (current) {
          sidewaysCount = result.total;
        }
      })
      .catch(() => {
        if (current) {
          sidewaysCount = undefined;
        }
      })
      .finally(() => {
        if (current) {
          sidewaysRead = true;
        }
      });
    return () => {
      current = false;
    };
  });

  /** FL-1300: Magic Albums cleanup lives here once the banner on Albums is gone. */
  let cleanup = $state<AlbumCleanupStatusResponseDto>();
  let lastRun = $state<AlbumChangeRunResponseDto | null>(null);
  let undoingCleanup = $state(false);

  /** FL-1404: while a scan runs the card says so, then reads the status again. Bounded, as the Albums banner is. */
  const CLEANUP_POLL_MS = 5000;
  const CLEANUP_POLLS = 12;
  let cleanupPolls = 0;
  $effect(() => {
    if (!cleanup?.checking || cleanupPolls >= CLEANUP_POLLS) {
      return;
    }
    const timer = setTimeout(() => {
      cleanupPolls += 1;
      void readCleanup();
    }, CLEANUP_POLL_MS);
    return () => clearTimeout(timer);
  });

  const readCleanup = async () => {
    try {
      const [status, latest] = await Promise.all([getAlbumCleanupStatus(), getLatestAlbumChangeRun()]);
      cleanup = status;
      lastRun = latest?.run ?? null;
    } catch {
      // A card that can't be worked out is just not filled in.
      cleanup = undefined;
      lastRun = null;
    }
  };
  $effect(() => {
    if (authManager.authenticated && !authManager.isSharedLink) {
      void readCleanup();
    }
  });
  const lastCleanup = $derived(lastRun?.kind === AlbumChangeRunKind.Cleanup ? lastRun : null);
  const undoCleanup = async () => {
    undoingCleanup = true;
    try {
      const { skipped } = await undoLatestAlbumChangeRun({ albumChangeUndoDto: { runId: lastCleanup?.id } });
      said =
        skipped.length > 0
          ? $t('frameleaf_album_cleanup_care_undone_skipped', { values: { count: skipped.length } })
          : $t('frameleaf_album_cleanup_care_undone');
      await readCleanup();
    } catch (error) {
      handleError(error, $t('frameleaf_album_cleanup_care_undo_failed'));
    } finally {
      undoingCleanup = false;
    }
  };

  const queues = $derived(summary?.queues);
  // FL-520: one count per kind, from one source, for an administrator; a member's own queues otherwise.
  const problemCounts = $derived(fileProblemCounts(integrity, queues));
  const { missing, damaged, unreadable } = $derived(problemCounts);
  // FL-2235: one count with the Things to fix page: file problems, Live Photo pairs, look-alike groups, wrong dates,
  // Same Photo? matches and sideways photos.
  /**
   * FL-2235: the row's answer waits for every count it adds up (each settles, read or not), so it never says "Nothing to
   * fix" first and then changes its mind.
   */
  const toFixRead = $derived(
    loaded && reviewGroupsRead && liveRead && wrongDatesRead && samePhotosRead && sidewaysRead,
  );
  const toFix = $derived(
    thingsToFixCounts({
      problems: problemCounts,
      pairs: livePairsWaiting(live, lookingForLivePairs(careDraft, live)),
      lookAlikes: reviewGroups,
      wrongDates,
      samePhotos,
      sideways: sidewaysCount,
    }).total,
  );
  const stray = $derived(integrity?.stray ?? 0);
  const attention = $derived(problemCounts.total + stray);
  /** FL-2465: XMP and other files are no problem count, but with some missing the row can't say nothing is wrong. */
  const toLookAt = $derived(attention || problemCounts.otherMissing);
  // FL-2069: the sidebar's count on Settings follows what this page just read.
  $effect(() => {
    if (loaded && (integrity || (summary && !isAdmin))) {
      careAttention.set(attention);
    }
  });
  /**
   * FL-2130: the groups the review lists; the care summary also counts photos already stacked. FL-2321: split as the
   * review splits them, so copies of one photo are not called look-alikes.
   */
  const lookAlikes = $derived(
    reviewLanes && (reviewGroupsToReview($t, reviewLanes) ?? $t('frameleaf_carehome_row_dupes_none')),
  );
  /** "Stored once" only after a finished check; a member can't read the check, so their row is about look-alikes. */
  const duplicatesRow = $derived.by((): { tone: KitTone; status?: string; note?: string } => {
    if (!isAdmin || !identical) {
      return { tone: reviewGroups === 0 ? 'good' : 'off', status: lookAlikes };
    }
    if (!identical.finishedAt) {
      return {
        tone: 'off',
        status: $t(identical.status === 'running' ? 'frameleaf_dupes_checking_now' : 'frameleaf_dupes_not_checked'),
        note: lookAlikes,
      };
    }
    return {
      tone: 'good',
      status:
        savedBytes === undefined
          ? $t('frameleaf_carehome_row_dupes_status')
          : $t('frameleaf_carehome_row_dupes_status_saved', { values: { size: formatBytes(savedBytes, $locale) } }),
      note: lookAlikes,
    };
  });
  const waiting = $derived(queues?.enrichmentPending ?? 0);

  /** When the files were last checked: the newest finished check this reader can see. */
  const lastChecked = $derived.by(() => {
    const times = [
      ...Object.values(runs ?? {}),
      summary?.runs.missing?.finishedAt ?? null,
      summary?.runs.corrupt?.finishedAt ?? null,
    ]
      .filter((value): value is string => typeof value === 'string')
      .map((value) => new Date(value).getTime())
      .filter((value) => Number.isFinite(value));
    return times.length > 0 ? new Date(Math.max(...times)) : undefined;
  });
  const when = (date: Date) => {
    const words = backupWhen(date, { locale: $locale, sentence: true });
    return $t(words.key, { values: words.values });
  };
  const whenShort = (date: Date) => {
    const words = backupWhen(date, { locale: $locale });
    return $t(words.key, { values: words.values });
  };

  const hero = $derived.by(() => {
    if (attention > 0) {
      return {
        tone: 'warn' as const,
        icon: mdiShieldAlertOutline,
        title: $t('frameleaf_carehome_hero_attention', { values: { count: attention } }),
        body: lastChecked
          ? $t('frameleaf_carehome_hero_attention_body', { values: { when: when(lastChecked) } })
          : $t('frameleaf_carehome_hero_attention_body_unchecked'),
      };
    }
    // FL-862: files Frameleaf couldn't process, when the checks found nothing else.
    if (unprocessed > 0) {
      return {
        tone: 'warn' as const,
        icon: mdiFileClockOutline,
        title: $t('frameleaf_processing_failure_hero', { values: { count: unprocessed } }),
        body: $t('frameleaf_care_fix_hero_process_body'),
      };
    }
    if (!lastChecked) {
      return {
        tone: 'good' as const,
        icon: mdiClockOutline,
        title: $t('frameleaf_carehome_hero_new'),
        body: $t('frameleaf_carehome_hero_new_body'),
      };
    }
    return {
      tone: 'good' as const,
      icon: mdiShieldCheckOutline,
      title: $t('frameleaf_carehome_hero_ok'),
      body:
        total === undefined
          ? $t('frameleaf_carehome_hero_ok_body_nocount', { values: { when: when(lastChecked) } })
          : $t(isAdmin ? 'frameleaf_carehome_hero_ok_body' : 'frameleaf_carehome_hero_ok_body_member', {
              values: { count: total, when: when(lastChecked) },
            }),
    };
  });

  const filesFact = $derived.by((): { tone: KitTone; value: string; note: string } => {
    if (attention > 0) {
      return {
        tone: 'warn',
        value: $t('frameleaf_carehome_files_attention', { values: { count: attention } }),
        note: lastChecked ? whenShort(lastChecked) : $t('frameleaf_carehome_first_check_tonight'),
      };
    }
    if (!lastChecked) {
      return {
        tone: 'off',
        value: $t('frameleaf_carehome_not_checked'),
        note: $t('frameleaf_carehome_first_check_tonight'),
      };
    }
    return { tone: 'good', value: $t('frameleaf_carehome_files_ok'), note: whenShort(lastChecked) };
  });
  /**
   * FL-1870: with search and recognition switched off nothing is being read, so "All read" in green
   * was not true. The saved switch is on the settings page's draft (administrators); it is said as
   * "Turned off", the way Overview and Search & intelligence say it.
   */
  const readingOff = $derived(savedSettings?.baseline?.machineLearning?.enabled === false);
  /** FL-2108: the recognition tasks' own queues, as Search & intelligence counts them; `waiting` is only photo details. */
  let queueList = $state<QueueResponseDto[]>();
  const recognition = $derived.by(() => {
    let flags: typeof featureFlagsManager.value | undefined;
    try {
      flags = featureFlagsManager.value;
    } catch {
      // not read yet: nothing is called off
    }
    const names = [
      ...Object.values(FEATURE_WORK).flat(),
      QueueName.MetadataExtraction,
      QueueName.DuplicateDetection,
      QueueName.VideoDuplicateDetection,
      QueueName.PetRecognition,
    ].filter((name) => {
      const queue = jobQueue(name);
      return queue && !(flags && isFeatureOff(queue, flags));
    });
    return workStatus(queueFacts(queueList ?? [], names));
  });
  const detailsQueue = $derived(queueList?.find((queue) => queue.name === QueueName.MetadataExtraction));
  /** Photos whose details wait for a paused task, queued or still to be picked up by the overnight schedule. */
  const pausedReading = $derived(
    recognition.pausedLeft + (detailsQueue?.isPaused ? Math.max(0, waiting - queueLeft(detailsQueue)) : 0),
  );
  const readingFact = $derived.by((): { tone: KitTone; value: string; note: string } =>
    readingOff
      ? { tone: 'off', value: $t('frameleaf_attention_state_off'), note: '' }
      : pausedReading > 0
        ? {
            tone: 'warn',
            value: $t('frameleaf_bgwork_state_left', {
              values: { state: $t('frameleaf_bgwork_state_paused'), count: pausedReading },
            }),
            note: '',
          }
        : recognition.left > 0
          ? {
              tone: 'good',
              value: $t('frameleaf_carehome_reading_waiting', { values: { count: recognition.left } }),
              note:
                recognition.state === 'running'
                  ? $t('frameleaf_intel_feature_waiting_note')
                  : $t('frameleaf_care_prog_waiting_turn'),
            }
          : waiting > 0
            ? {
                tone: 'good',
                value: $t('frameleaf_carehome_reading_waiting', { values: { count: waiting } }),
                // a member can't see whether that task is paused
                note: isAdmin ? $t('frameleaf_carehome_reading_waiting_note') : '',
              }
            : queueList
              ? {
                  tone: 'good',
                  value: $t('frameleaf_carehome_reading_done'),
                  note: $t('frameleaf_carehome_reading_none'),
                }
              : {
                  tone: 'off',
                  value: $t(isAdmin ? 'frameleaf_computers_cover_unknown' : 'frameleaf_carehome_reading_none'),
                  note: '',
                },
  );

  /**
   * FL-1338: a member's own damaged and missing files are on Damaged and missing files (Needs you). File checks is
   * an administrator's page, so a member never opens it; Things to fix is every account's (FL-2053).
   */
  const memberFiles = commandCenterUrl('care', 'files', { tab: FileProblemTab.Needs });

  /** What needs attention, one row per kind, each opening the place it is fixed. */
  const problems = $derived(
    [
      {
        id: 'missing',
        count: missing,
        icon: mdiFileQuestionOutline,
        name: $t('frameleaf_carehome_problem_missing', { values: { count: missing } }),
        status: $t('frameleaf_carehome_problem_missing_status'),
        button: $t('frameleaf_carehome_find_them'),
        href: isAdmin ? utilitiesUrl('missing-media', { from: 'care' }) : memberFiles,
      },
      {
        id: 'damaged',
        count: damaged,
        icon: mdiFileAlertOutline,
        name: $t('frameleaf_carehome_problem_damaged', { values: { count: damaged } }),
        status: $t('frameleaf_carehome_problem_damaged_status'),
        button: $t('frameleaf_carehome_review'),
        href: isAdmin ? commandCenterUrl('care', 'integrity-checks') : memberFiles,
      },
      {
        id: 'unreadable',
        count: unreadable,
        icon: mdiImageBrokenVariant,
        name: $t('frameleaf_care_files_unreadable_title', { values: { count: unreadable } }),
        status: $t('frameleaf_care_files_unreadable_detail', { values: { count: unreadable } }),
        button: $t('frameleaf_carehome_review'),
        href: memberFiles,
      },
      {
        id: 'stray',
        count: stray,
        icon: mdiFileSearchOutline,
        name: $t('frameleaf_carehome_problem_stray', { values: { count: stray } }),
        status: $t('frameleaf_carehome_problem_stray_status'),
        button: $t('frameleaf_carehome_review'),
        href: commandCenterUrl('care', 'integrity-checks'),
      },
      // FL-862: photos and videos Frameleaf couldn't finish; every account opens its own list.
      {
        id: 'process',
        count: unprocessed,
        icon: mdiFileClockOutline,
        name: $t('frameleaf_processing_failure_hero', { values: { count: unprocessed } }),
        status: $t('frameleaf_carehome_problem_process_status'),
        button: $t('frameleaf_carehome_review'),
        href: commandCenterUrl('care', 'couldnt-process'),
      },
    ].filter((problem) => problem.count > 0),
  );

  const checkNow = async () => {
    starting = true;
    try {
      for (const name of [
        ManualJobName.IntegrityMissingFiles,
        ManualJobName.IntegrityChecksumMismatch,
        ManualJobName.IntegrityUntrackedFiles,
      ]) {
        await createJob({ jobCreateDto: { name } });
      }
      said = $t('frameleaf_carehome_check_started');
    } catch (error) {
      handleError(error, $t('frameleaf_carehome_check_failed'));
    } finally {
      starting = false;
    }
  };

  const recoveredAlbumId = $derived(
    identical?.recovered.find((entry) => entry.ownerId === authManager.user.id)?.albumId ?? undefined,
  );

  const open = (key: string) => goto(commandCenterUrl('care', key));

  // FL-1470 Tidy up (prototype `care/landing.jsx`): how many photos wait for review across the kinds turned on.
  let tidy = $state<TidyUpStatusDto | null>();
  $effect(() => {
    if (!authManager.authenticated || authManager.isSharedLink) {
      return;
    }
    let current = true;
    tidy = undefined;
    void (async () => {
      try {
        const result = await getTidyUp();
        if (current) {
          tidy = result;
        }
      } catch {
        if (current) {
          tidy = null;
        }
      }
    })();
    return () => {
      current = false;
    };
  });
  const tidyOn = $derived(!!tidy?.kinds.some((kind) => kind.enabled));

  // FL-940 Nothing lost: the reader's own originals, and whether any can't be accounted for.
  let ledger = $state<AssetLedgerSummaryResponseDto | null>();
  $effect(() => {
    if (!authManager.authenticated || authManager.isSharedLink) {
      return;
    }
    let current = true;
    ledger = undefined;
    void (async () => {
      try {
        const result = await getLedgerSummary();
        if (current) {
          ledger = result;
        }
      } catch {
        if (current) {
          ledger = null;
        }
      }
    })();
    return () => {
      current = false;
    };
  });

  // Identify photo locations (prototype `care/landing.jsx`): one "Place names" row here, with the scan
  // on its own page. The row says where the last scan stands, as the prototype's `scanSummary` does.
  let placeScan = $state<LocationScanStatusResponseDto | null>();
  $effect(() => {
    if (!authManager.authenticated || authManager.isSharedLink) {
      return;
    }
    let current = true;
    placeScan = undefined;
    getLocationScanStatus()
      .then((result) => current && (placeScan = result))
      .catch(() => current && (placeScan = null));
    return () => {
      current = false;
    };
  });
  const places = $derived.by((): { tone: KitTone; status?: string; note?: string } => {
    if (placeScan === undefined) {
      return { tone: 'off' };
    }
    if (placeScan === null) {
      return {
        tone: 'warn',
        status: $t('frameleaf_carehome_places_failed'),
        note: $t('frameleaf_carehome_places_failed_note'),
      };
    }
    const scan = placeScan.scan;
    if (!scan) {
      return placeScan.available
        ? { tone: 'off', status: $t('frameleaf_carehome_places_never') }
        : {
            tone: 'off',
            status: $t('frameleaf_carehome_places_unavailable'),
            note: $t('frameleaf_carehome_places_unavailable_note'),
          };
    }
    const found = $t('frameleaf_carehome_places_found', { values: { count: scan.matched } });
    switch (scan.status) {
      case 'paused': {
        return {
          tone: 'warn',
          status: $t('frameleaf_carehome_places_paused'),
          note: $t('frameleaf_carehome_places_paused_note'),
        };
      }
      case 'completed': {
        return { tone: 'good', status: found };
      }
      case 'cancelled': {
        return {
          tone: 'off',
          status: $t('frameleaf_carehome_places_cancelled'),
          note: $t('frameleaf_carehome_places_cancelled_note', { values: { count: scan.matched } }),
        };
      }
      case 'failed': {
        return {
          tone: 'warn',
          status: $t('frameleaf_carehome_places_stopped'),
          note: $t('frameleaf_carehome_places_stopped_note'),
        };
      }
      default: {
        return {
          tone: 'good',
          status: $t('frameleaf_carehome_places_running', { values: { done: scan.processed, total: scan.total } }),
        };
      }
    }
  });
  const openLabel = (name: Translations) => $t('frameleaf_carehome_open_named', { values: { name: $t(name) } });
</script>

<KitPage>
  <!-- Always in the page, so a message that appears in it is announced (FL-1248). -->
  <Said message={said} onDismiss={() => (said = '')} />

  <Hero
    tone={loaded ? hero.tone : 'quiet'}
    icon={hero.icon}
    title={loaded ? hero.title : $t('frameleaf_carehome_loading')}
    body={loaded ? hero.body : undefined}
    label={$t('frameleaf_carehome_hero_label')}
  >
    {#snippet actions()}
      {#if loaded && problems.length > 0}
        <Button
          variant="primary"
          onclick={() =>
            goto(isAdmin && attention > 0 ? commandCenterUrl('care', 'integrity-checks') : problems[0].href)}
        >
          {isAdmin && attention > 0 ? $t('frameleaf_carehome_see_found') : $t('frameleaf_carehome_review_it')}
        </Button>
      {:else if loaded && isAdmin}
        <Button variant="primary" disabled={starting} onclick={checkNow}>
          <Icon icon={mdiPlayOutline} size="1em" aria-hidden />
          {$t('frameleaf_carehome_check_now')}
        </Button>
      {/if}
    {/snippet}
    {#if loaded}
      <Coverage
        rows={[
          {
            icon: mdiFileCheckOutline,
            name: $t('frameleaf_carehome_fact_files'),
            detail:
              total === undefined
                ? undefined
                : $t('frameleaf_carehome_fact_files_detail', { values: { count: total } }),
            tone: filesFact.tone,
            value: filesFact.value,
            note: filesFact.note,
          },
          {
            icon: mdiImageSearchOutline,
            name: $t('frameleaf_carehome_fact_reading'),
            detail: $t('frameleaf_carehome_fact_reading_detail'),
            tone: readingFact.tone,
            value: readingFact.value,
            note: readingFact.note,
          },
        ]}
      />
    {/if}
  </Hero>

  {#if isAdmin && identical && showsImportCheck(identical)}
    <ImportCheck
      status={identical}
      paused={checkPaused}
      busy={pausing}
      {recoveredAlbumId}
      onPause={() => setCheckPaused(true)}
      onResume={() => setCheckPaused(false)}
    />
  {/if}

  {#if problems.length > 0}
    <Section
      title={$t('frameleaf_carehome_attention_title')}
      description={$t('frameleaf_carehome_attention_description')}
    >
      <ItemList>
        {#each problems as problem (problem.id)}
          <Item icon={problem.icon} name={problem.name} tone="warn" status={problem.status}>
            {#snippet action()}
              <Button onclick={() => goto(problem.href)}>{problem.button}</Button>
            {/snippet}
          </Item>
        {/each}
      </ItemList>
    </Section>
  {/if}

  <!-- FL-1807 (approved 2026-11-26, prototype care/landing.jsx): one Library care page. Every tool
       has one home here, in four groups, and the Tools directory is gone. Live Photo pairing and
       missing and damaged files are reached through Things to fix. -->
  <Section title={$t('frameleaf_carehome_group_fix')} description={$t('frameleaf_carehome_group_fix_description')}>
    <ItemList>
      {#if isAdmin}
        <Item
          icon={mdiFileSearchOutline}
          name={$t('frameleaf_carehome_row_checks')}
          feature
          detail={$t('frameleaf_carehome_row_checks_detail')}
          tone={loaded && toLookAt === attention ? filesFact.tone : 'off'}
          status={loaded
            ? toLookAt > 0
              ? $t('frameleaf_carehome_row_checks_found', { values: { count: toLookAt } })
              : lastChecked
                ? $t('frameleaf_carehome_row_checks_ok')
                : $t('frameleaf_carehome_not_checked')
            : undefined}
          note={loaded ? filesFact.note : undefined}
        >
          {#snippet action()}
            <Button label={openLabel('frameleaf_carehome_row_checks')} onclick={() => open('integrity-checks')}>
              {$t('frameleaf_carehome_open')}<Icon icon={mdiChevronRight} size="1em" aria-hidden />
            </Button>
          {/snippet}
        </Item>
      {/if}
      <Item
        icon={mdiWrenchOutline}
        name={$t('frameleaf_carehome_row_fix')}
        feature
        detail={$t('frameleaf_carehome_row_fix_detail')}
        status={toFixRead
          ? toFix > 0
            ? $t('frameleaf_carehome_row_fix_waiting', { values: { count: toFix } })
            : $t('frameleaf_carehome_row_fix_none')
          : undefined}
        tone={toFix > 0 ? 'warn' : 'good'}
        note={$t('frameleaf_carehome_row_fix_note')}
      >
        {#snippet action()}
          <Button label={openLabel('frameleaf_carehome_row_fix')} onclick={() => open('repair')}>
            {$t('frameleaf_carehome_open')}<Icon icon={mdiChevronRight} size="1em" aria-hidden />
          </Button>
        {/snippet}
      </Item>
      <Item
        icon={mdiScreenRotation}
        name={$t('frameleaf_rotation_title')}
        feature
        detail={$t('frameleaf_rotation_row_detail')}
        tone={sidewaysCount && sidewaysCount > 0 ? 'warn' : sidewaysCount === 0 ? 'good' : 'off'}
        status={sidewaysCount === undefined
          ? undefined
          : sidewaysCount > 0
            ? $t('frameleaf_carehome_row_rotation_waiting', { values: { count: sidewaysCount } })
            : $t('frameleaf_carehome_row_rotation_none')}
      >
        {#snippet action()}
          <Button label={openLabel('frameleaf_rotation_title')} onclick={() => open('rotation')}>
            {$t('frameleaf_carehome_open')}<Icon icon={mdiChevronRight} size="1em" aria-hidden />
          </Button>
        {/snippet}
      </Item>
      <Item
        icon={mdiMapMarkerPlusOutline}
        name={$t('library_care_tool_geolocation')}
        feature
        detail={$t('library_care_tool_geolocation_description')}
        status={withoutPlace === undefined
          ? undefined
          : $t('frameleaf_utilities_state_no_place', { values: { count: withoutPlace } })}
      >
        {#snippet action()}
          <Button
            label={openLabel('library_care_tool_geolocation')}
            onclick={() => goto(utilitiesUrl('geolocation', { from: 'care' }))}
          >
            {$t('frameleaf_carehome_open')}<Icon icon={mdiChevronRight} size="1em" aria-hidden />
          </Button>
        {/snippet}
      </Item>
      <Item
        icon={mdiMapMarkerOutline}
        name={$t('frameleaf_carehome_row_places')}
        feature
        detail={$t(isAdmin ? 'frameleaf_carehome_row_places_detail_admin' : 'frameleaf_carehome_row_places_detail')}
        tone={places.tone}
        status={places.status}
        note={places.note}
      >
        {#snippet action()}
          <Button label={$t('frameleaf_carehome_places_open')} onclick={() => open('location-scan')}>
            {$t('frameleaf_carehome_open')}<Icon icon={mdiChevronRight} size="1em" aria-hidden />
          </Button>
        {/snippet}
      </Item>
    </ItemList>
  </Section>

  <Section title={$t('frameleaf_carehome_group_tidy')} description={$t('frameleaf_carehome_group_tidy_description')}>
    <ItemList>
      <Item
        icon={mdiContentCopy}
        name={$t('frameleaf_carehome_row_dupes')}
        feature
        detail={$t('frameleaf_carehome_row_dupes_detail')}
        tone={duplicatesRow.tone}
        status={duplicatesRow.status}
        note={duplicatesRow.note}
      >
        {#snippet action()}
          <!-- A member has no duplicate settings: their row opens the review of their own look-alikes. -->
          <Button
            label={openLabel('frameleaf_carehome_row_dupes')}
            onclick={() => (isAdmin ? open('duplicates') : goto(utilitiesUrl('duplicates', { from: 'care' })))}
          >
            {$t('frameleaf_carehome_open')}<Icon icon={mdiChevronRight} size="1em" aria-hidden />
          </Button>
        {/snippet}
      </Item>
      <Item
        icon={mdiBroom}
        name={$t('frameleaf_tidy_title')}
        feature
        detail={$t('frameleaf_tidy_row_detail')}
        tone={tidy && tidy.waiting > 0 ? 'warn' : tidyOn ? 'good' : 'off'}
        status={tidy
          ? tidy.waiting > 0
            ? $t('frameleaf_tidy_to_review', { values: { count: tidy.waiting } })
            : tidyOn
              ? $t('frameleaf_tidy_nothing_waiting')
              : $t('frameleaf_tidy_row_off')
          : undefined}
        note={$t('frameleaf_tidy_row_note')}
      >
        {#snippet action()}
          <Button label={openLabel('frameleaf_tidy_title')} onclick={() => open('tidy-up')}>
            {$t('frameleaf_carehome_open')}<Icon icon={mdiChevronRight} size="1em" aria-hidden />
          </Button>
        {/snippet}
      </Item>
      <Item
        icon={mdiAutoFix}
        name={$t('frameleaf_album_cleanup_care_name')}
        feature
        detail={lastCleanup
          ? $t('frameleaf_album_cleanup_care_detail_done', {
              values: { when: when(new Date(lastCleanup.createdAt)) },
            })
          : $t('frameleaf_album_cleanup_care_detail')}
        tone={cleanup?.ready && !cleanup.checking && cleanup.suggestionCount > 0 ? 'good' : 'off'}
        status={cleanup
          ? cleanup.ready && !cleanup.checking
            ? cleanup.suggestionCount > 0
              ? $t('frameleaf_album_cleanup_care_suggestions', { values: { count: cleanup.suggestionCount } })
              : $t('frameleaf_album_cleanup_care_no_suggestions')
            : $t('frameleaf_album_cleanup_care_scanning')
          : undefined}
      >
        {#snippet action()}
          <span class="cleanup-actions">
            {#if lastCleanup?.canUndo}
              <Button disabled={undoingCleanup} onclick={undoCleanup}>{$t('frameleaf_album_cleanup_care_undo')}</Button>
            {/if}
            <Button label={openLabel('frameleaf_album_cleanup_care_name')} onclick={() => goto(Route.albumCleanup())}>
              {$t('frameleaf_carehome_open')}<Icon icon={mdiChevronRight} size="1em" aria-hidden />
            </Button>
          </span>
        {/snippet}
      </Item>
      <Item
        icon={mdiFileImageOutline}
        name={$t('library_care_tool_large_files')}
        feature
        detail={$t('library_care_tool_large_files_description')}
      >
        {#snippet action()}
          <Button
            label={openLabel('library_care_tool_large_files')}
            onclick={() => goto(utilitiesUrl('large-files', { from: 'care' }))}
          >
            {$t('frameleaf_carehome_open')}<Icon icon={mdiChevronRight} size="1em" aria-hidden />
          </Button>
        {/snippet}
      </Item>
      {#if isAdmin && unusedFilesAccess.isOwner}
        <Item
          icon={mdiTrashCanOutline}
          name={$t('frameleaf_unused_title')}
          feature
          detail={$t('frameleaf_unused_tool_description')}
        >
          {#snippet action()}
            <Button
              label={openLabel('frameleaf_unused_title')}
              onclick={() => goto(commandCenterUrl('care', 'unused-files'))}
            >
              {$t('frameleaf_carehome_open')}<Icon icon={mdiChevronRight} size="1em" aria-hidden />
            </Button>
          {/snippet}
        </Item>
      {/if}
    </ItemList>
  </Section>

  <Section title={$t('frameleaf_carehome_group_check')} description={$t('frameleaf_carehome_group_check_description')}>
    <ItemList>
      <Item
        icon={mdiClipboardCheckOutline}
        name={$t('frameleaf_ledger_title')}
        feature
        detail={$t('frameleaf_ledger_row_detail')}
        tone={ledger && ledger.states.missing > 0 ? 'warn' : ledger ? 'good' : 'off'}
        status={ledger
          ? ledger.states.missing > 0
            ? $t('frameleaf_ledger_count_missing', {
                values: { count: ledger.states.missing.toLocaleString($locale) },
              })
            : $t('frameleaf_ledger_row_all', { values: { count: ledger.total.toLocaleString($locale) } })
          : undefined}
        note={ledger && ledger.states.missing > 0
          ? $t('frameleaf_ledger_row_note_missing')
          : $t('frameleaf_ledger_row_note_ok')}
      >
        {#snippet action()}
          <Button label={openLabel('frameleaf_ledger_title')} onclick={() => open('nothing-lost')}>
            {$t('frameleaf_carehome_open')}<Icon icon={mdiChevronRight} size="1em" aria-hidden />
          </Button>
        {/snippet}
      </Item>
      {#if isAdmin}
        <Item
          icon={mdiImageSearchOutline}
          name={$t('frameleaf_carehome_row_progress')}
          feature
          detail={$t('frameleaf_carehome_row_progress_detail')}
          tone={readingFact.tone}
          status={loaded ? readingFact.value : undefined}
          note={loaded ? readingFact.note : undefined}
        >
          {#snippet action()}
            <Button label={openLabel('frameleaf_carehome_row_progress')} onclick={() => open('enrichment-care')}>
              {$t('frameleaf_carehome_open')}<Icon icon={mdiChevronRight} size="1em" aria-hidden />
            </Button>
          {/snippet}
        </Item>
      {/if}
    </ItemList>
  </Section>

  <Section
    title={$t('frameleaf_carehome_group_automate')}
    description={$t('frameleaf_carehome_group_automate_description')}
  >
    <ItemList>
      <Item
        icon={mdiRobotOutline}
        name={$t('library_care_tool_workflows')}
        feature
        detail={$t('library_care_tool_workflows_description')}
      >
        {#snippet action()}
          <Button label={openLabel('library_care_tool_workflows')} onclick={() => goto(Route.automations())}>
            {$t('frameleaf_carehome_open')}<Icon icon={mdiChevronRight} size="1em" aria-hidden />
          </Button>
        {/snippet}
      </Item>
    </ItemList>
  </Section>
</KitPage>

<style>
  .cleanup-actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-2);
    justify-content: flex-end;
  }
</style>
