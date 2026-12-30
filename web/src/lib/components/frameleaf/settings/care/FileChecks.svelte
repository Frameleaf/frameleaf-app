<script lang="ts">
  /**
   * File checks (FL-366, after the approved prototype `settings-v2/care/file-checks.jsx`): the one
   * place for "are my original files all there and undamaged?". It replaces Library care → Media
   * health & integrity (with its schedules) and Maintenance → Integrity checks.
   *
   * Three checks named for what they find, one switch each. A switch writes every setting that
   * check is made of today: Missing files is `integrityChecks.missingFiles.enabled` with
   * `libraryCare.healthScan`, Damaged files is `integrityChecks.checksumFiles.enabled` with
   * `libraryCare.checksumScan`, Stray files is `integrityChecks.untrackedFiles.enabled`, and
   * `libraryCare.integrityAudit` follows Missing or Stray. A switch reads on only when all of its
   * settings are on.
   *
   * What was found is listed with its fixes in order of safety: finding the file again or restoring
   * it, then "Clear this list" (forgets the findings, touches nothing). FL-2465: nothing here moves a
   * whole list to Trash; a photo goes there one at a time, from its own page. Missing files are counted
   * by kind: only originals are lost photos, so only they count as missing.
   *
   * FL-520: the counts and the "drive unplugged" signal come from the server's one source of findings
   * (`getIntegrityOverview`): a folder of originals whose drive or share cannot be reached is said as such,
   * instead of being guessed from many missing files in one folder. A running check shows its progress
   * and can be stopped; "Recent checks" lists what each past check found; "Restore from a backup" opens
   * Backup › Restore with the photos behind the missing or damaged findings.
   *
   * When the checks run is the overnight schedule's "Check files" step (FL-363): the start times the
   * server still keeps (`missingFiles.cronExpression`, `checksumFiles.cronExpression`,
   * `untrackedFiles.cronExpression`, `libraryCare.healthScanCronExpression`) no longer start
   * anything, so they are not shown. `?report=<type>` opens one check's
   * path-by-path list (Details for support).

   *
   * "When a check finds a problem" holds the `libraryCare.autoRepair` switch and opens Damaged and missing
   * files (FL-1338), where the same switch sits beside the one that asks phones for missing photos.
   */
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import OnEvents from '$lib/components/OnEvents.svelte';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import SegmentedControl from '$lib/components/frameleaf/SegmentedControl.svelte';
  import {
    checkSteps,
    restoreUrl,
    shareOf,
    SHARES,
    findingWhere,
    STOP_AFTER_MINUTES,
    stopAfterMinutes,
    stopAfterMs,
    unreachableFolder,
    type Share,
  } from '$lib/components/frameleaf/settings/care/file-checks';
  import { foundPicture } from '$lib/components/frameleaf/settings/care/found-files';
  import Advanced from '$lib/components/frameleaf/settings/kit/Advanced.svelte';
  import Hero from '$lib/components/frameleaf/settings/kit/Hero.svelte';
  import Item from '$lib/components/frameleaf/settings/kit/Item.svelte';
  import ItemList from '$lib/components/frameleaf/settings/kit/ItemList.svelte';
  import KitPage from '$lib/components/frameleaf/settings/kit/KitPage.svelte';
  import HistoryList from '$lib/components/frameleaf/settings/kit/HistoryList.svelte';
  import HistoryRow from '$lib/components/frameleaf/settings/kit/HistoryRow.svelte';
  import Notice from '$lib/components/frameleaf/settings/kit/Notice.svelte';
  import Pill, { type KitTone } from '$lib/components/frameleaf/settings/kit/Pill.svelte';
  import Row from '$lib/components/frameleaf/settings/kit/Row.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import Select from '$lib/components/frameleaf/settings/kit/Select.svelte';
  import Steps, { type Step } from '$lib/components/frameleaf/settings/kit/Steps.svelte';
  import Switch from '$lib/components/frameleaf/settings/kit/Switch.svelte';
  import TextLink from '$lib/components/frameleaf/settings/kit/TextLink.svelte';
  import { backupWhen } from '$lib/frameleaf/backup-overview';
  import { fileProblemCounts } from '$lib/frameleaf/library-care';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import { requireSystemConfigDraft } from '$lib/frameleaf/system-config-draft.svelte';
  import { utilitiesUrl } from '$lib/frameleaf/utilities';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { Route } from '$lib/route';
  import { handleClearIntegrityReports, handleDismissIntegrityReport } from '$lib/services/integrity.service';
  import { handleCreateJob } from '$lib/services/job.service';
  import { handleError } from '$lib/utils/handle-error';
  import { locale } from '$lib/stores/preferences.store';
  import {
    checkIntegrityOne,
    FileProblemTab,
    FoundFileOutcome,
    getFoundFiles,
    getFoundFilesSummary,
    getSamePhotoSummary,
    IntegrityCheckOneResult,
    getIntegrityCheckRuns,
    getIntegrityFindingAssets,
    getIntegrityOverview,
    getIntegrityReport,
    getIntegrityReportSummary,
    getQueue,
    QueueName,
    getSummary,
    IntegrityFindingKind,
    IntegrityCheckOutcome,
    IntegrityReport,
    ManualJobName,
    remakeMissingDerivedFiles,
    startCorruptAssetScan,
    startMissingAssetScan,
    stopIntegrityChecks,
    type FoundFileResponseDto,
    type FoundFilesSummaryResponseDto,
    type IntegrityCheckRunsResponseDto,
    type IntegrityOverviewResponseDto,
    type IntegrityReportResponseDto,
    type IntegrityReportSummaryResponseDto,
  } from '@frameleaf/sdk';
  import { Icon, toastManager } from '@frameleaf/ui';
  import RunOneDialog from '$lib/components/frameleaf/RunOneDialog.svelte';
  import {
    mdiAutoFix,
    mdiChevronRight,
    mdiClockOutline,
    mdiContentCopy,
    mdiDownload,
    mdiFileAlertOutline,
    mdiFileDocumentOutline,
    mdiFileHidden,
    mdiFileQuestionOutline,
    mdiFolderAlertOutline,
    mdiHarddiskRemove,
    mdiImageOffOutline,
    mdiImageSearchOutline,
    mdiImageSizeSelectLarge,
    mdiImageSyncOutline,
    mdiMagnify,
    mdiPlayOutline,
    mdiShieldAlertOutline,
    mdiShieldCheckOutline,
    mdiStop,
    mdiSync,
  } from '@mdi/js';
  import { onMount } from 'svelte';
  import { t, type Translations } from 'svelte-i18n';
  import IntegrityReportSection from '../../../../../routes/(user)/user-settings/sections/IntegrityReportSection.svelte';

  type Props = {
    /** How often a running check is followed; tests shorten it. */
    pollMs?: number;
  };
  let { pollMs = 3000 }: Props = $props();

  type CheckId = 'missing' | 'damaged' | 'stray';
  type Check = { id: CheckId; type: IntegrityReport; icon: string; job: ManualJobName };

  /** In the order they run. */
  const CHECKS: readonly Check[] = [
    {
      id: 'missing',
      type: IntegrityReport.MissingFile,
      icon: mdiFileQuestionOutline,
      job: ManualJobName.IntegrityMissingFiles,
    },
    {
      id: 'damaged',
      type: IntegrityReport.ChecksumMismatch,
      icon: mdiFileAlertOutline,
      job: ManualJobName.IntegrityChecksumMismatch,
    },
    {
      id: 'stray',
      type: IntegrityReport.UntrackedFile,
      icon: mdiFileHidden,
      job: ManualJobName.IntegrityUntrackedFiles,
    },
  ];
  const words = (id: CheckId, part: string) => $t(`frameleaf_care_fc_${id}_${part}` as Translations);

  /** How many findings of each list are shown here; the rest are in Details for support. */
  const SHOWN = 3;
  /** How many found photos the Files not in a library section shows. */
  const FOUND_STRIP = 6;

  // ---- the settings ----
  const settingsDraft = requireSystemConfigDraft();
  const held = $derived(featureFlagsManager.value.configFile);
  const checks = $derived(settingsDraft.draft.integrityChecks);
  const care = $derived(settingsDraft.draft.libraryCare);

  const isOn = (id: CheckId) => {
    switch (id) {
      case 'missing': {
        return checks.missingFiles.enabled && (care?.healthScan ?? true);
      }
      case 'damaged': {
        return checks.checksumFiles.enabled && (care?.checksumScan ?? true);
      }
      case 'stray': {
        return checks.untrackedFiles.enabled;
      }
    }
  };

  const setOn = (id: CheckId, value: boolean) => {
    const draft = settingsDraft.draft;
    switch (id) {
      case 'missing': {
        draft.integrityChecks.missingFiles.enabled = value;
        if (draft.libraryCare) {
          draft.libraryCare.healthScan = value;
        }
        break;
      }
      case 'damaged': {
        draft.integrityChecks.checksumFiles.enabled = value;
        if (draft.libraryCare) {
          draft.libraryCare.checksumScan = value;
        }
        break;
      }
      case 'stray': {
        draft.integrityChecks.untrackedFiles.enabled = value;
        break;
      }
    }
    if (draft.libraryCare) {
      draft.libraryCare.integrityAudit = isOn('missing') || isOn('stray');
    }
  };
  const allOff = $derived(CHECKS.every((check) => !isOn(check.id)));

  // ---- what the checks found ----
  let summary = $state<IntegrityReportSummaryResponseDto>();
  let runs = $state<IntegrityCheckRunsResponseDto>();
  let overview = $state<IntegrityOverviewResponseDto>();
  let stopping = $state(false);
  let found = $state<Partial<Record<IntegrityReport, IntegrityReportResponseDto>>>({});
  let recoveryAvailable = $state(false);
  /** FL-1533: what became of the files that were in nobody's library, and a few of the photos. */
  let foundFiles = $state<FoundFilesSummaryResponseDto>();
  let foundStrip = $state<FoundFileResponseDto[]>([]);
  /** FL-2467: how many of the signed-in person's missing photos have candidate matches on the drive. */
  let sameWaiting = $state(0);
  let loaded = $state(false);
  let running = $state(false);

  /** An answer, or nothing when the server could not give one. */
  const quietly = async <T,>(call: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await call();
    } catch {
      return undefined;
    }
  };

  /** Only the newest read lands: an older one would bring back a finding just dismissed. */
  let loadRun = 0;
  const load = async () => {
    const run = ++loadRun;
    const [counts, times, lists, findings, sorted, photos, same] = await Promise.all([
      getIntegrityReportSummary().catch(() => undefined),
      getIntegrityCheckRuns().catch(() => undefined),
      Promise.all(
        CHECKS.map((check) => getIntegrityReport({ $type: check.type, limit: SHOWN }).catch(() => undefined)),
      ),
      quietly(getIntegrityOverview),
      quietly(getFoundFilesSummary),
      quietly(() => getFoundFiles({ outcome: FoundFileOutcome.Added, size: FOUND_STRIP })),
      quietly(getSamePhotoSummary),
    ]);
    if (run !== loadRun) {
      return;
    }
    // A read that failed keeps what was known: no counts would make the page say every file is fine.
    foundFiles = sorted ?? foundFiles;
    foundStrip = photos ? photos.items.filter((file) => foundPicture(file)) : foundStrip;
    sameWaiting = same?.total ?? sameWaiting;
    summary = counts ?? summary;
    runs = times ?? runs;
    overview = findings ?? overview;
    found = Object.fromEntries(CHECKS.map((check, index) => [check.type, lists[index] ?? found[check.type]]));
    loaded = true;
  };

  onMount(() => {
    void load();
    // Only whether a backup copy can be searched for is needed: the damaged list offers "Restore" then.
    void getSummary({ allAccounts: true })
      .then((care) => (recoveryAvailable = care.recoveryAvailable))
      .catch(() => {});
  });

  // A check that is queued but not picked up yet is running too, or its results would be read early.
  $effect(() => {
    const interval = setInterval(() => {
      void getQueue({ name: QueueName.IntegrityCheck })
        .then(({ statistics: { active, waiting, delayed }, hasUnfinishedWork }) => {
          // a paused or not yet admitted check has no counts but is still to run
          const busy = hasUnfinishedWork || active + waiting + delayed > 0;
          if (!busy && running) {
            void load();
          } else if (busy) {
            // FL-520: how far the running check has got.
            void quietly(getIntegrityOverview).then((value) => (overview = value ?? overview));
          }
          running = busy;
        })
        .catch(() => {});
    }, pollMs);
    return () => clearInterval(interval);
  });

  const count = (type: IntegrityReport) => summary?.[type] ?? 0;
  // FL-2105: the same counts as every other page. These checks' own reports are only part of them, and all there is
  // when the shared counts can't be read.
  const problemCounts = $derived(
    fileProblemCounts(
      overview ?? {
        missing: count(IntegrityReport.MissingFile),
        damaged: count(IntegrityReport.ChecksumMismatch),
        unreadable: 0,
      },
    ),
  );
  const { missing, otherMissing, damaged, unreadable } = $derived(problemCounts);
  const stray = $derived(count(IntegrityReport.UntrackedFile));
  const problems = $derived(problemCounts.total);
  /** FL-520: a folder of originals the server cannot reach (a drive unplugged, a share not mounted). */
  const unreachable = $derived(unreachableFolder(overview?.unreachable ?? []));
  const unplugged = $derived(unreachable ? unreachable.name || unreachable.path : undefined);
  /** FL-2465: the missing files are told apart by kind, unless a drive that is away holds them all. */
  const split = $derived(otherMissing > 0 && !unplugged);
  const kinds = $derived(overview?.missingKinds ?? { sidecars: 0, remakeable: 0 });
  const allMissing = $derived(missing + otherMissing);
  const rawToMatch = $derived(overview?.rawToMatch ?? 0);

  const lastRun = (type: IntegrityReport) => runs?.[type] ?? null;
  const lastChecked = $derived.by(() => {
    const times = Object.values(runs ?? {})
      .filter((value): value is string => typeof value === 'string')
      .map((value) => new Date(value).getTime())
      .filter((value) => Number.isFinite(value));
    return times.length > 0 ? new Date(Math.max(...times)) : undefined;
  });
  // FL-1533 / FL-2468: the files not in a library that were photos or leftover XMP files, and what became of them
  const foundPhotos = $derived((foundFiles?.back ?? 0) + (foundFiles?.added ?? 0));
  const foundSpare = $derived(foundFiles?.spare ?? 0);
  const foundNeeds = $derived(foundFiles?.needs ?? 0);
  const foundLeftovers = $derived(foundFiles?.leftovers ?? 0);
  const foundTotal = $derived(foundPhotos + foundSpare + foundNeeds + foundLeftovers);
  const neverChecked = $derived(!lastChecked && problems + otherMissing + stray === 0);

  const when = (value: Date | string, sentence = false) => {
    const said = backupWhen(new Date(value), { locale: $locale, sentence });
    return $t(said.key, { values: said.values });
  };

  // ---- the answer ----
  const hero = $derived.by(
    (): { tone: Exclude<KitTone, 'off'> | 'quiet'; icon: string; title: string; body: string } => {
      if (running) {
        return {
          tone: 'good',
          icon: mdiSync,
          title: $t('frameleaf_care_fc_hero_running'),
          body: $t('frameleaf_care_fc_hero_running_body'),
        };
      }
      if (allOff) {
        return {
          tone: 'warn',
          icon: mdiShieldAlertOutline,
          title: $t('frameleaf_care_fc_hero_off'),
          body: $t('frameleaf_care_fc_hero_off_body'),
        };
      }
      if (unplugged) {
        return {
          tone: 'bad',
          icon: mdiHarddiskRemove,
          title: $t('frameleaf_care_fc_hero_unplugged', { values: { count: unreachable?.missing ?? allMissing } }),
          body: $t('frameleaf_care_fc_hero_unplugged_body', { values: { folder: unplugged } }),
        };
      }
      if (problems > 0) {
        const onlyMissing = split && missing === problems;
        return {
          tone: 'warn',
          icon: mdiShieldAlertOutline,
          title: onlyMissing
            ? $t('frameleaf_care_fc_hero_missing', { values: { count: missing } })
            : $t('frameleaf_care_fc_hero_attention', { values: { count: problems } }),
          body: [
            // beside other missing files "No file is missing" would be untrue; the title counts the damaged ones
            missing + damaged > 0 && !onlyMissing && !(split && missing === 0)
              ? $t('frameleaf_care_fc_hero_attention_body', { values: { missing, damaged } })
              : '',
            split
              ? $t(missing > 0 ? 'frameleaf_care_fc_hero_other_missing' : 'frameleaf_care_fc_hero_only_other_missing', {
                  values: { count: otherMissing },
                })
              : '',
            unreadable > 0 ? $t('frameleaf_care_files_unreadable_body', { values: { count: unreadable } }) : '',
            stray > 0 ? $t('frameleaf_care_fc_hero_attention_stray', { values: { count: stray } }) : '',
            $t('frameleaf_care_fc_hero_nothing_removed'),
          ]
            .filter(Boolean)
            .join(' '),
        };
      }
      if (neverChecked) {
        return {
          tone: 'good',
          icon: mdiClockOutline,
          title: $t('frameleaf_care_fc_hero_new'),
          body: $t('frameleaf_care_fc_hero_new_body'),
        };
      }
      return {
        tone: 'good',
        icon: mdiShieldCheckOutline,
        title: stray + otherMissing > 0 ? $t('frameleaf_care_fc_hero_ok_photos') : $t('frameleaf_care_fc_hero_ok'),
        body: split
          ? $t('frameleaf_care_fc_hero_only_other_missing', { values: { count: otherMissing } })
          : lastChecked
            ? $t('frameleaf_care_fc_hero_ok_body', { values: { when: when(lastChecked, true) } })
            : $t('frameleaf_care_fc_hero_ok_body_unknown'),
      };
    },
  );

  // ---- doing ----
  const checkNow = async (check?: Check) => {
    const chosen = check ? [check] : CHECKS.filter((item) => isOn(item.id));
    for (const item of chosen) {
      if (await handleCreateJob({ name: item.job })) {
        running = true;
      }
    }
  };

  /** "Check one…" (approved design, 2026-11-04): one file's presence and checksum, at once. */
  let checkingOne = $state<Check | null>(null);
  let checkOneOpen = $state(false);
  const ONE_RESULT: Record<IntegrityCheckOneResult, Translations> = {
    [IntegrityCheckOneResult.Passed]: 'frameleaf_care_fc_one_passed',
    [IntegrityCheckOneResult.Mismatched]: 'frameleaf_care_fc_one_mismatched',
    [IntegrityCheckOneResult.Missing]: 'frameleaf_care_fc_one_missing',
    [IntegrityCheckOneResult.Unreadable]: 'frameleaf_care_fc_one_unreadable',
    [IntegrityCheckOneResult.Encrypted]: 'frameleaf_care_fc_one_encrypted',
    [IntegrityCheckOneResult.Unverifiable]: 'frameleaf_care_fc_one_unverifiable',
  };
  const checkOne = async (asset: { id: string; originalFileName: string }) => {
    const { result } = await checkIntegrityOne({ id: asset.id });
    const message = $t(ONE_RESULT[result], { values: { name: asset.originalFileName } });
    if (result === IntegrityCheckOneResult.Passed) {
      toastManager.primary(message);
    } else {
      toastManager.warning(message);
    }
    await load();
  };

  /** FL-520: Stop. Findings so far stay; the damage check carries on next night. */
  const stop = async () => {
    stopping = true;
    try {
      overview = await stopIntegrityChecks();
      running = false;
      await load();
    } catch (error) {
      handleError(error, $t('frameleaf_care_fc_stop_failed'));
    } finally {
      stopping = false;
    }
  };

  /** The three checks as a run: done, now, waiting (in the order the page lists them). */
  const steps = $derived.by((): Step[] =>
    checkSteps(
      CHECKS.filter((check) => isOn(check.id)).map((check) => check.type),
      overview?.running ?? [],
      overview?.history ?? [],
    ).map(({ type, state, percent }) => {
      const check = CHECKS.find((item) => item.type === type)!;
      return {
        title: words(check.id, 'name'),
        state,
        detail:
          state === 'done'
            ? $t('frameleaf_care_fc_step_done')
            : state === 'now'
              ? percent === undefined
                ? $t('frameleaf_care_fc_step_now')
                : $t('frameleaf_care_fc_step_now_percent', { values: { percent } })
              : $t('frameleaf_care_fc_step_waiting'),
      };
    }),
  );

  // ---- Recent checks (FL-520) ----
  type HistoryEntry = IntegrityOverviewResponseDto['history'][number];
  const historyTone = (entry: HistoryEntry): KitTone =>
    entry.outcome === IntegrityCheckOutcome.Stopped ? 'off' : entry.found > 0 ? 'warn' : 'good';
  const historyDetail = (entry: HistoryEntry) => {
    const ms = new Date(entry.finishedAt).getTime() - new Date(entry.startedAt).getTime();
    // a check of a few seconds reads in seconds, never rounded up to a minute
    const took =
      ms < 60_000
        ? $t('frameleaf_care_fc_history_took_seconds', {
            values: { seconds: Math.min(59, Math.max(1, Math.round(ms / 1000))) },
          })
        : $t('frameleaf_care_fc_history_took', { values: { minutes: Math.round(ms / 60_000) } });
    switch (entry.outcome) {
      case IntegrityCheckOutcome.Stopped: {
        return $t('frameleaf_care_fc_history_stopped');
      }
      case IntegrityCheckOutcome.Paused: {
        return $t('frameleaf_care_fc_history_paused', { values: { count: entry.checked ?? 0, took } });
      }
      default: {
        return entry.checked === null
          ? took
          : $t('frameleaf_care_fc_history_read', { values: { count: entry.checked, took } });
      }
    }
  };
  const historyStatus = (entry: HistoryEntry) =>
    entry.outcome === IntegrityCheckOutcome.Stopped
      ? $t('frameleaf_care_fc_history_stopped_status')
      : entry.found > 0
        ? $t('frameleaf_care_fc_found', { values: { count: entry.found } })
        : $t('frameleaf_care_fc_history_nothing');
  const checkName = (type: IntegrityReport) => {
    const check = CHECKS.find((item) => item.type === type);
    return check ? words(check.id, 'name') : type;
  };

  let remaking = $state(false);
  let remade = $state(false);

  const remakeMissing = async () => {
    remaking = true;
    try {
      const result = await remakeMissingDerivedFiles();
      if (result.queued > 0) {
        remade = true;
        toastManager.primary(
          result.skipped > 0
            ? $t('frameleaf_care_fc_kinds_remakeable_said_skipped', { values: { count: result.skipped } })
            : $t('frameleaf_care_fc_kinds_remakeable_said'),
        );
        await load();
      } else {
        toastManager.warning($t('frameleaf_care_fc_kinds_remakeable_none'));
      }
    } catch (error) {
      handleError(error, $t('frameleaf_care_fc_kinds_remakeable_failed'));
    } finally {
      remaking = false;
    }
  };

  const clearList = async (type: IntegrityReport) => {
    if ((await handleClearIntegrityReports(type)) !== undefined) {
      await load();
    }
  };
  const removeOne = async (id: string) => {
    if (await handleDismissIntegrityReport(id)) {
      await load();
    }
  };
  /**
   * FL-737: Missing files and Damaged files open on what these checks found. Their scan starts for just
   * those photos, so the list fills in moments instead of reading "Not scanned yet" until Scan again.
   * The tool opens whatever happens; its own Scan again is still there.
   */
  const openTool = async (kind: IntegrityFindingKind) => {
    try {
      const { assetIds } = await getIntegrityFindingAssets({ kind });
      if (assetIds.length > 0) {
        const scan = kind === IntegrityFindingKind.Missing ? startMissingAssetScan : startCorruptAssetScan;
        await scan({ mediaHealthScanDto: { assetIds } });
      }
    } catch {
      // a scan already running, or no answer: the tool says where its scan is
    }
    await goto(
      utilitiesUrl(kind === IntegrityFindingKind.Missing ? 'missing-media' : 'corrupt-media', { from: 'care' }),
    );
  };
  const onIntegrityReportDeleted = () => void load();

  // ---- the check rows ----
  const checkStatus = (check: Check): { tone: KitTone; status: string; note: string } => {
    const listed =
      check.type === IntegrityReport.MissingFile
        ? unplugged
          ? allMissing
          : missing
        : check.type === IntegrityReport.ChecksumMismatch
          ? damaged + unreadable
          : count(check.type);
    const ran = lastRun(check.type);
    const others =
      split && check.type === IntegrityReport.MissingFile
        ? $t('frameleaf_care_fc_other_missing', { values: { count: otherMissing } })
        : undefined;
    if (!isOn(check.id)) {
      return { tone: 'off', status: $t('frameleaf_care_fc_off'), note: words(check.id, 'off') };
    }
    if (listed > 0) {
      return {
        tone: unplugged && check.type === IntegrityReport.MissingFile ? 'bad' : 'warn',
        status: $t('frameleaf_care_fc_found', { values: { count: listed } }),
        note: others ?? (ran ? $t('frameleaf_care_fc_checked', { values: { when: when(ran) } }) : ''),
      };
    }
    if (!ran) {
      return {
        tone: 'off',
        status: $t('frameleaf_care_fc_not_checked'),
        note: $t('frameleaf_care_fc_first_tonight'),
      };
    }
    return {
      tone: 'good',
      status: words(check.id, 'none'),
      note: others ?? $t('frameleaf_care_fc_checked', { values: { when: when(ran) } }),
    };
  };

  const problemFiles = commandCenterUrl('care', 'files', { tab: FileProblemTab.Needs });
  const shown = (type: IntegrityReport) => (found[type]?.items ?? []).slice(0, SHOWN);
  const more = (type: IntegrityReport) => Math.max(0, count(type) - shown(type).length);

  // ---- Advanced: stop after, how much each night (FL-363: the overnight schedule decides when) ----
  const stopAfter = $derived(stopAfterMinutes(checks.checksumFiles.timeLimit));
  const stopLabel = (minutes: number) =>
    minutes % 60 === 0
      ? $t('frameleaf_care_fc_hours', { values: { count: minutes / 60 } })
      : $t('frameleaf_care_fc_minutes', { values: { count: minutes } });
  const stopOptions = $derived(
    [...new Set([...STOP_AFTER_MINUTES, stopAfter])]
      .sort((a, b) => a - b)
      .map((minutes) => ({ value: String(minutes), label: stopLabel(minutes) })),
  );
  const setStopAfter = (value: string) => {
    settingsDraft.draft.integrityChecks.checksumFiles.timeLimit = stopAfterMs(Number(value));
  };

  const share = $derived(shareOf(checks.checksumFiles.percentageLimit));
  const percent = $derived(Math.round(checks.checksumFiles.percentageLimit * 100));
  const shareOptions = $derived([
    { value: 'whole', label: $t('frameleaf_care_fc_share_whole') },
    { value: 'half', label: $t('frameleaf_care_fc_share_half') },
    { value: 'quarter', label: $t('frameleaf_care_fc_share_quarter') },
    ...(share === 'other'
      ? [{ value: 'other', label: $t('frameleaf_care_fc_share_other', { values: { percent } }) }]
      : []),
  ]);
  const setShare = (value: string) => {
    const chosen = (Object.keys(SHARES) as Share[]).find((key) => key === value);
    if (chosen) {
      settingsDraft.draft.integrityChecks.checksumFiles.percentageLimit = SHARES[chosen];
    }
  };

  const report = $derived(Object.values(IntegrityReport).find((type) => type === page.url.searchParams.get('report')));
  // A list opens on the page it was asked for from (Library care, or Maintenance's address for the
  // same page), so its "‹ File checks" goes back to where the person came from (ADMIN-P9).
  const reportUrl = (type: IntegrityReport) =>
    page.url.searchParams.get('area') === 'maintenance'
      ? commandCenterUrl('maintenance', 'integrity', { report: type })
      : commandCenterUrl('care', 'integrity-checks', { report: type });
</script>

<OnEvents {onIntegrityReportDeleted} />

{#if report}
  <IntegrityReportSection type={report} />
{:else}
  <KitPage>
    <Hero
      tone={loaded ? hero.tone : 'quiet'}
      icon={hero.icon}
      title={loaded ? hero.title : $t('frameleaf_care_fc_loading')}
      body={loaded ? hero.body : undefined}
      label={$t('frameleaf_care_fc_hero_label')}
    >
      {#snippet actions()}
        {#if running}
          <Button disabled={stopping} onclick={stop}>
            <Icon icon={mdiStop} size="1em" aria-hidden />
            {$t('frameleaf_care_fc_stop')}
          </Button>
        {:else if loaded && !allOff}
          <Button variant={problems === 0 || unplugged ? 'primary' : 'default'} onclick={() => checkNow()}>
            <Icon icon={mdiPlayOutline} size="1em" aria-hidden />
            {problems > 0 ? $t('frameleaf_care_fc_check_again') : $t('frameleaf_care_fc_check_now')}
          </Button>
        {/if}
      {/snippet}
      {#if running && steps.length > 0}
        <div class="steps">
          <Steps {steps} label={$t('frameleaf_care_fc_steps_label')} />
        </div>
      {/if}
    </Hero>

    {#if split}
      <Section
        title={$t('frameleaf_care_fc_kinds_title')}
        description={missing > 0
          ? $t('frameleaf_care_fc_kinds_description')
          : $t('frameleaf_care_fc_kinds_description_none')}
      >
        <ItemList>
          {#if missing > 0}
            <Item
              icon={mdiImageOffOutline}
              name={$t('frameleaf_care_fc_folder_count', { values: { count: missing } })}
              detail={$t('frameleaf_care_fc_kinds_originals_detail')}
              tone="warn"
              status={$t('frameleaf_care_fc_kinds_originals_status')}
              note={sameWaiting > 0
                ? $t('frameleaf_same_photo_may_be_here', { values: { count: sameWaiting } })
                : undefined}
            >
              {#snippet action()}
                {#if sameWaiting > 0}
                  <Button variant="primary" onclick={() => goto(commandCenterUrl('care', 'same-photo'))}>
                    {$t('frameleaf_same_photo_compare_them')}
                  </Button>
                {:else}
                  <Button variant="primary" onclick={() => openTool(IntegrityFindingKind.Missing)}>
                    {$t('frameleaf_care_fc_find_again', { values: { count: missing } })}
                  </Button>
                {/if}
              {/snippet}
            </Item>
          {/if}
          {#if kinds.sidecars > 0}
            <Item
              icon={mdiFileDocumentOutline}
              quiet
              name={$t('frameleaf_care_fc_kinds_sidecars', { values: { count: kinds.sidecars } })}
              detail={$t('frameleaf_care_fc_kinds_sidecars_detail')}
              tone="off"
              status={$t('frameleaf_care_fc_kinds_sidecars_status')}
            />
          {/if}
          {#if kinds.remakeable > 0}
            <Item
              icon={mdiImageSizeSelectLarge}
              quiet
              name={$t('frameleaf_care_fc_kinds_remakeable', { values: { count: kinds.remakeable } })}
              detail={$t('frameleaf_care_fc_kinds_remakeable_detail')}
              tone={remade ? 'good' : 'off'}
              status={remade
                ? $t('frameleaf_care_fc_kinds_remakeable_making')
                : $t('frameleaf_care_fc_kinds_remakeable_status')}
            >
              {#snippet action()}
                {#if !remade}
                  <Button disabled={remaking} onclick={() => void remakeMissing()}>
                    {$t('frameleaf_care_fc_kinds_remakeable_action')}
                  </Button>
                {/if}
              {/snippet}
            </Item>
          {/if}
        </ItemList>
        {#if rawToMatch > 0}
          <p class="hint raw">{$t('frameleaf_care_fc_raw_to_match', { values: { count: rawToMatch } })}</p>
        {/if}
        <div class="actions">
          {#if missing > 0}
            <Button onclick={() => goto(problemFiles)}>{$t('frameleaf_care_fc_kinds_see')}</Button>
            <Button onclick={() => goto(restoreUrl('missing'))}>{$t('frameleaf_care_fc_restore')}</Button>
          {/if}
          {@render clearButton(IntegrityReport.MissingFile)}
        </div>
      </Section>
    {:else if allMissing > 0}
      <Section
        title={$t('frameleaf_care_fc_missing_title', { values: { count: allMissing } })}
        description={unplugged
          ? $t('frameleaf_care_fc_missing_unplugged_description')
          : $t('frameleaf_care_fc_missing_description', { values: { count: allMissing } })}
      >
        {#if unplugged}
          <Notice tone="warn" title={$t('frameleaf_care_fc_unplugged_notice')}>
            {$t('frameleaf_care_fc_unplugged_notice_body')}
            {#snippet action()}
              <Button onclick={() => checkNow(CHECKS[0])}>{$t('frameleaf_care_fc_check_again')}</Button>
            {/snippet}
          </Notice>
          <ItemList>
            <Item
              icon={mdiFolderAlertOutline}
              name={unplugged}
              detail={missing > 0 ? $t('frameleaf_care_fc_folder_count', { values: { count: missing } }) : undefined}
              tone="bad"
              status={$t('frameleaf_care_fc_folder_unreachable')}
            />
          </ItemList>
        {:else}
          {@render findings(IntegrityReport.MissingFile, mdiFileQuestionOutline, $t('frameleaf_care_fc_not_on_drive'))}
        {/if}
        {#if rawToMatch > 0}
          <p class="hint raw">{$t('frameleaf_care_fc_raw_to_match', { values: { count: rawToMatch } })}</p>
        {/if}
        <div class="actions">
          {#if sameWaiting > 0}
            <Button variant="primary" onclick={() => goto(commandCenterUrl('care', 'same-photo'))}>
              {$t('frameleaf_same_photo_compare_them')}
            </Button>
          {/if}
          <Button
            variant={sameWaiting > 0 ? undefined : 'primary'}
            onclick={() => openTool(IntegrityFindingKind.Missing)}
          >
            {$t('frameleaf_care_fc_find_again', { values: { count: allMissing } })}
          </Button>
          <Button onclick={() => goto(restoreUrl('missing'))}>{$t('frameleaf_care_fc_restore')}</Button>
          {@render listActions(IntegrityReport.MissingFile, allMissing)}
        </div>
      </Section>
    {/if}

    {#if damaged > 0}
      <Section
        title={$t('frameleaf_care_fc_damaged_title', { values: { count: damaged } })}
        description={$t('frameleaf_care_fc_damaged_description', { values: { count: damaged } })}
      >
        {@render findings(IntegrityReport.ChecksumMismatch, mdiFileAlertOutline, $t('frameleaf_care_fc_changed'))}
        <div class="actions">
          <Button variant="primary" onclick={() => goto(restoreUrl('damaged'))}
            >{$t('frameleaf_care_fc_restore')}</Button
          >
          <Button onclick={() => openTool(IntegrityFindingKind.Damaged)}>
            {recoveryAvailable ? $t('frameleaf_care_fc_look_copies') : $t('frameleaf_care_fc_look')}
          </Button>
          {@render listActions(IntegrityReport.ChecksumMismatch, damaged)}
        </div>
      </Section>
    {/if}

    {#if unreadable > 0}
      <Section
        title={$t('frameleaf_care_files_unreadable_title', { values: { count: unreadable } })}
        description={$t('frameleaf_care_files_unreadable_detail', { values: { count: unreadable } })}
      >
        <div class="actions">
          <Button variant="primary" onclick={() => goto(problemFiles)}>{$t('frameleaf_care_fc_look')}</Button>
        </div>
      </Section>
    {/if}

    {#if foundTotal > 0}
      <!-- FL-1533: the pictures and what was done with them, in place of a list of paths. -->
      <Section
        title={$t('frameleaf_care_fc_stray_title', { values: { count: foundTotal } })}
        description={$t('frameleaf_care_fc_stray_description')}
      >
        <ItemList>
          {#if foundPhotos > 0}
            <Item
              icon={mdiImageSyncOutline}
              name={$t('frameleaf_care_fc_found_photos', { values: { count: foundPhotos } })}
              detail={$t('frameleaf_care_fc_found_photos_detail', {
                values: { back: foundFiles?.back ?? 0, added: foundFiles?.added ?? 0 },
              })}
              tone="good"
              status={$t('frameleaf_found_now_back')}
              note={$t('frameleaf_care_fc_found_photos_note')}
            />
          {/if}
          {#if foundSpare > 0}
            <Item
              icon={mdiContentCopy}
              quiet
              name={$t('frameleaf_care_fc_found_spare', { values: { count: foundSpare } })}
              detail={$t('frameleaf_care_fc_found_spare_detail')}
              tone="off"
              status={$t('frameleaf_care_fc_found_spare_status')}
            />
          {/if}
          {#if foundNeeds > 0}
            <Item
              icon={mdiImageSearchOutline}
              name={$t('frameleaf_care_fc_found_needs', { values: { count: foundNeeds } })}
              detail={$t('frameleaf_care_fc_found_needs_detail')}
              tone="warn"
              status={$t('frameleaf_found_now_needs')}
            />
          {/if}
          {#if foundLeftovers > 0}
            <Item
              icon={mdiFileDocumentOutline}
              quiet
              name={$t('frameleaf_care_fc_found_leftovers', { values: { count: foundLeftovers } })}
              detail={$t('frameleaf_care_fc_found_leftovers_detail')}
              tone="off"
              status={$t('frameleaf_care_fc_found_leftovers_status')}
            />
          {/if}
        </ItemList>
        {#if foundStrip.length > 0}
          <div class="found-strip" aria-hidden="true">
            {#each foundStrip as file (file.id)}
              <img src={foundPicture(file)} alt="" loading="lazy" />
            {/each}
            {#if foundPhotos > foundStrip.length}<span>+{foundPhotos - foundStrip.length}</span>{/if}
          </div>
        {/if}
        <div class="actions">
          <Button variant="primary" onclick={() => goto(commandCenterUrl('care', 'found-files'))}>
            {$t('frameleaf_care_fc_found_see')}
          </Button>
        </div>
      </Section>
    {/if}

    <Section title={$t('frameleaf_care_fc_checks_title')} description={$t('frameleaf_care_fc_checks_description')}>
      <ItemList>
        {#each CHECKS as check (check.id)}
          {@const state = checkStatus(check)}
          {@const name = words(check.id, 'name')}
          <Item
            icon={check.icon}
            off={!isOn(check.id)}
            {name}
            detail={words(check.id, 'detail')}
            tone={loaded ? state.tone : 'off'}
            status={loaded ? state.status : undefined}
            note={loaded ? state.note : undefined}
          >
            {#snippet measure()}
              <Switch
                label={$t('frameleaf_care_fc_look_for', { values: { name } })}
                checked={isOn(check.id)}
                {held}
                onChange={(value) => setOn(check.id, value)}
              />
            {/snippet}
            {#snippet action()}
              {#if isOn(check.id)}
                <div class="row-buttons">
                  {#if check.id !== 'stray'}<Button
                      label={$t('frameleaf_care_fc_check_one_named', { values: { name } })}
                      onclick={() => {
                        checkingOne = check;
                        checkOneOpen = true;
                      }}>{$t('frameleaf_care_check_one')}</Button
                    >{/if}
                  <Button
                    label={$t('frameleaf_care_fc_check_named', { values: { name } })}
                    disabled={running}
                    onclick={() => checkNow(check)}
                  >
                    {$t('frameleaf_care_fc_check_now')}
                  </Button>
                </div>
              {/if}
            {/snippet}
          </Item>
        {/each}
      </ItemList>
    </Section>

    <Section
      title={$t('frameleaf_care_fc_when_problem_title')}
      description={$t('frameleaf_care_fc_when_problem_description')}
    >
      {#snippet action()}
        <Button onclick={() => goto(commandCenterUrl('care', 'files'))}>
          {$t('frameleaf_care_fc_when_problem_see_files')}
        </Button>
      {/snippet}
      <ItemList>
        <Item
          icon={mdiAutoFix}
          name={$t('frameleaf_care_fc_when_problem_repair_name')}
          detail={(care?.autoRepair ?? true)
            ? $t('frameleaf_care_fc_when_problem_repair_on')
            : $t('frameleaf_care_fc_when_problem_repair_off')}
        >
          {#snippet measure()}
            <Switch
              label={$t('frameleaf_care_fc_when_problem_repair_name')}
              checked={care?.autoRepair ?? true}
              {held}
              onChange={(value) => {
                if (settingsDraft.draft.libraryCare) {
                  settingsDraft.draft.libraryCare.autoRepair = value;
                }
              }}
            />
          {/snippet}
        </Item>
        <Item
          icon={mdiMagnify}
          name={$t('frameleaf_care_fc_when_problem_look_name')}
          detail={$t('frameleaf_care_fc_when_problem_look_detail')}
        >
          {#snippet measure()}
            <Switch label={$t('frameleaf_care_fc_when_problem_look_name')} checked always />
          {/snippet}
        </Item>
        <!-- FL-1533: the same switch as on Photos found on the drive. -->
        <Item
          icon={mdiImageSyncOutline}
          name={$t('frameleaf_found_auto_put_back_name')}
          detail={(care?.putBackFoundFiles ?? true)
            ? $t('frameleaf_found_auto_put_back_on')
            : $t('frameleaf_found_auto_put_back_off')}
        >
          {#snippet measure()}
            <Switch
              label={$t('frameleaf_found_auto_put_back_name')}
              checked={care?.putBackFoundFiles ?? true}
              {held}
              onChange={(value) => {
                if (settingsDraft.draft.libraryCare) {
                  settingsDraft.draft.libraryCare.putBackFoundFiles = value;
                }
              }}
            />
          {/snippet}
          {#snippet action()}
            <Button onclick={() => goto(commandCenterUrl('care', 'found-files'))}>
              {$t('frameleaf_care_fc_found_see_found')}
            </Button>
          {/snippet}
        </Item>
      </ItemList>
    </Section>

    {#if checkingOne}<RunOneDialog
        bind:open={checkOneOpen}
        title={$t('frameleaf_care_fc_check_one_title', { values: { name: words(checkingOne.id, 'name') } })}
        verb={$t('frameleaf_care_check')}
        note={$t('frameleaf_care_fc_check_one_note')}
        onStart={checkOne}
      />{/if}

    <Section title={$t('frameleaf_care_fc_when_title')}>
      <Row label={$t('frameleaf_care_overnight')} help={$t('frameleaf_care_fc_overnight_help')}>
        <Button onclick={() => goto(commandCenterUrl('processing', 'nightly-tasks'))}>
          {$t('frameleaf_care_overnight_open')}<Icon icon={mdiChevronRight} size="1em" aria-hidden />
        </Button>
      </Row>
      <Advanced summary={$t('frameleaf_care_fc_advanced')}>
        <p class="hint">{$t('frameleaf_care_fc_advanced_hint')}</p>
        <Row label={$t('frameleaf_care_fc_stop_after')} help={$t('frameleaf_care_fc_stop_after_help')}>
          <Select
            label={$t('frameleaf_care_fc_stop_after')}
            value={String(stopAfter)}
            options={stopOptions}
            disabled={held}
            onChange={setStopAfter}
          />
        </Row>
        <Row
          label={$t('frameleaf_care_fc_share')}
          help={share === 'other'
            ? $t('frameleaf_care_fc_share_other_help', { values: { percent } })
            : $t(`frameleaf_care_fc_share_${share}_help` as Translations)}
        >
          <SegmentedControl
            label={$t('frameleaf_care_fc_share_label')}
            options={shareOptions}
            value={share}
            disabled={held}
            onChange={setShare}
          />
        </Row>
      </Advanced>
      <Advanced summary={$t('frameleaf_care_fc_support')}>
        <p class="hint">{$t('frameleaf_care_fc_support_hint')}</p>
        {#if CHECKS.every((check) => count(check.type) === 0)}
          <p class="hint">{$t('frameleaf_care_fc_support_empty')}</p>
        {:else}
          <ul class="support">
            {#each CHECKS.filter((check) => count(check.type) > 0) as check (check.id)}
              {@const name = words(check.id, 'name')}
              <li>
                <strong>{name}</strong>
                <span>{$t('frameleaf_care_fc_found', { values: { count: count(check.type) } })}</span>
                <TextLink href={reportUrl(check.type)}>{$t('frameleaf_care_fc_support_paths')}</TextLink>
                <a class="download" href={Route.integrityReportCsv(check.type)} download>
                  <Icon icon={mdiDownload} size="1em" aria-hidden />
                  {$t('frameleaf_care_fc_support_csv', { values: { name } })}
                </a>
              </li>
            {/each}
          </ul>
        {/if}
      </Advanced>
    </Section>

    <Section title={$t('frameleaf_care_fc_history_title')}>
      {#if (overview?.history ?? []).length === 0}
        <Notice tone="info" title={$t('frameleaf_care_fc_history_none')}>
          {$t('frameleaf_care_fc_history_none_body')}
        </Notice>
      {:else}
        <HistoryList>
          {#each overview?.history ?? [] as entry (entry.type + entry.finishedAt)}
            <HistoryRow
              when={when(entry.finishedAt)}
              datetime={entry.finishedAt}
              what={checkName(entry.type)}
              detail={historyDetail(entry)}
            >
              <Pill tone={historyTone(entry)}>{historyStatus(entry)}</Pill>
            </HistoryRow>
          {/each}
        </HistoryList>
      {/if}
    </Section>
  </KitPage>
{/if}

<!-- Clearing acts on these checks' own list; what Library care found is on Damaged and missing files. -->
{#snippet listActions(type: IntegrityReport, total: number)}
  {#if count(type) < total}
    <Button onclick={() => goto(problemFiles)}>{$t('frameleaf_care_fc_when_problem_see_files')}</Button>
  {/if}
  {@render clearButton(type)}
{/snippet}

{#snippet clearButton(type: IntegrityReport)}
  {#if count(type) > 0}
    <Button onclick={() => clearList(type)}>{$t('frameleaf_care_fc_clear')}</Button>
  {/if}
{/snippet}

{#snippet findings(type: IntegrityReport, icon: string, status: string)}
  <ItemList>
    {#each shown(type) as finding (finding.id)}
      {@const where = findingWhere(finding)}
      <Item {icon} name={where.name} detail={where.folder} tone="warn" {status}>
        {#snippet action()}
          <Button
            variant="quiet"
            label={$t('frameleaf_care_fc_remove_named', { values: { name: where.name } })}
            onclick={() => removeOne(finding.id)}
          >
            {$t('frameleaf_care_fc_remove')}
          </Button>
        {/snippet}
      </Item>
    {/each}
  </ItemList>
  {#if more(type) > 0}
    <p class="hint">
      <TextLink href={reportUrl(type)}>{$t('frameleaf_care_fc_more', { values: { count: more(type) } })}</TextLink>
    </p>
  {/if}
{/snippet}

<style>
  .row-buttons {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: var(--fl-space-2);
  }
  .steps {
    padding: 0 var(--fl-space-6) var(--fl-space-6);
  }
  @container kit (max-width: 620px) {
    .steps {
      padding: 0 var(--fl-space-4) var(--fl-space-4);
    }
  }
  .raw {
    margin-top: var(--fl-space-3);
  }
  /* care.css `.care-found-strip`: a few of the photos that were found. */
  .found-strip {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-2);
    align-items: center;
    margin-top: var(--fl-space-4);
  }
  .found-strip img {
    width: 56px;
    height: 56px;
    object-fit: cover;
    background: var(--fl-border);
    border-radius: var(--fl-radius-control);
  }
  .found-strip span {
    padding: 0 var(--fl-space-2);
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-2);
    margin: var(--fl-space-3) 0 var(--fl-space-5);
  }
  .hint {
    margin: 0 0 var(--fl-space-3);
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    line-height: 1.5;
  }
  .support {
    display: grid;
    gap: var(--fl-space-3);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .support li {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: var(--fl-space-2) var(--fl-space-3);
    font-size: var(--fl-font-small);
  }
  .support span {
    color: var(--fl-muted);
  }
  .download {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-1);
    color: var(--fl-accent);
  }
</style>
