<script lang="ts">
  /**
   * Command center › Overview (FL-363, the approved prototype's `settings-v2/overnight/Overview.jsx`).
   * It opens on one answer with three levels ("Everything is working", "Working, with N things to look
   * at", "Something needs you now") and one sentence built from five checks (backup, free space, AI
   * features, background work, updates), with what needs the person directly under it, most urgent
   * first, each with the page that puts it right. Then one list of what was checked, the drive in
   * everyday units with the room left at the pace photos are added, and the library's growth.
   *
   * Every reading is the server's own: what needs attention (`getAttention`, FL-421: no backup away
   * from home, a nearly full drive, failed work, an update), plus the AI features' last answer, the
   * Frameleaf Cloud plan, Studio's computers, the restore test and the overnight schedule. "Dismiss"
   * is kept on the server for every administrator (`setAttentionDismissed`).
   *
   * Not on this page yet (FL-363 follow-up): the phones row, which needs a reading for all accounts.
   */
  import { studioWorkUnavailable } from '$lib/frameleaf/computers';
  import { formatDateTime, formatTime } from '$lib/frameleaf/date-format';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import Skeleton from '$lib/components/frameleaf/Skeleton.svelte';
  import Advanced from '$lib/components/frameleaf/settings/kit/Advanced.svelte';
  import AnalyticsChart from '$lib/components/frameleaf/analytics/AnalyticsChart.svelte';
  import Facts from '$lib/components/frameleaf/settings/kit/Facts.svelte';
  import { headingName } from '$lib/components/frameleaf/settings/kit/heading-name';
  import Hero from '$lib/components/frameleaf/settings/kit/Hero.svelte';
  import Item from '$lib/components/frameleaf/settings/kit/Item.svelte';
  import ItemList from '$lib/components/frameleaf/settings/kit/ItemList.svelte';
  import KitPage from '$lib/components/frameleaf/settings/kit/KitPage.svelte';
  import Meter from '$lib/components/frameleaf/settings/kit/Meter.svelte';
  import Notice from '$lib/components/frameleaf/settings/kit/Notice.svelte';
  import Pill, { type KitTone } from '$lib/components/frameleaf/settings/kit/Pill.svelte';
  import Said from '$lib/components/frameleaf/settings/kit/Said.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import HomePicture from '$lib/components/frameleaf/settings/overview/HomePicture.svelte';
  import {
    byUrgency,
    fileProblemsDismissalId,
    fileProblemsDismissed,
    fixedWhen,
    growthPerDay,
    olderFileProblemsDismissals,
    overviewLevel,
    roomLeft,
    sentence,
    spaceLow,
    spaceTight,
    statusPhrases,
    type NeedLevel,
  } from '$lib/components/frameleaf/settings/overview/overview';
  import { nightOutcome } from '$lib/components/frameleaf/settings/overnight/overnight';
  import LibraryMoveResumeDialog from '$lib/components/frameleaf/LibraryMoveResumeDialog.svelte';
  import {
    afterUpdateDismissalId,
    afterUpdateState,
    checkedRecently,
  } from '$lib/components/frameleaf/settings/server-settings/after-update';
  import { updateState } from '$lib/components/frameleaf/settings/server-settings/update-status';
  import { attentionView, type AttentionSayings, type Words } from '$lib/frameleaf/attention';
  import { CloudCheckin, checkinKey, lastHeard } from '$lib/frameleaf/cloud-checkin.svelte';
  import { libraryMove } from '$lib/frameleaf/library-move.svelte';
  import { look } from '$lib/frameleaf/look.svelte';
  import { motionScrollBehavior } from '$lib/frameleaf/motion';
  import { cloudGlance, gpuStudioState, mlEndpointState } from '$lib/frameleaf/overview-readiness';
  import { formatBytes } from '$lib/frameleaf/format-bytes';
  import { phonesBehind } from '$lib/components/frameleaf/settings/overview/overview';
  import { isTabHidden } from '$lib/frameleaf/quiet-poll';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import { fileProblemCounts } from '$lib/frameleaf/library-care';
  import { getSystemConfigDraft } from '$lib/frameleaf/system-config-draft.svelte';
  import { cloudManager } from '$lib/managers/cloud-manager.svelte';
  import { locale } from '$lib/stores/preferences.store';
  import {
    AttentionReason,
    AnalyticsRange,
    createJob,
    getAboutInfo,
    getAnalyticsReport,
    getAttention,
    getBackupRestoreVerification,
    getCloudBackupStatus,
    getIntegrityOverview,
    getMlWorkloadRoutes,
    getOvernight,
    getRenderWorkerCompatibility,
    getStorage,
    getUpgradeCheck,
    getVersionCheck,
    listAllBackupDevices,
    listMlDestinations,
    ManualJobName,
    setAttentionDismissed,
    type AnalyticsReportResponseDto,
    FileProblemTab,
    type AttentionResponseDto,
    type BackupDeviceDto,
    type BackupRestoreVerificationResponseDto,
    type CloudBackupStatusResponseDto,
    type IntegrityOverviewResponseDto,
    type MlDestinationResponseDto,
    type MlWorkloadRouteDto,
    type OvernightResponseDto,
    type RenderWorkerCompatibilityResponseDto,
    type ServerAboutResponseDto,
    type ServerStorageResponseDto,
    type UpgradeCheckResponseDto,
    type VersionCheckStateResponseDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiAlertCircleOutline,
    mdiAutoFix,
    mdiCellphone,
    mdiCheckCircleOutline,
    mdiChevronRight,
    mdiCloudAlertOutline,
    mdiCloudOutline,
    mdiFileCheckOutline,
    mdiFileClockOutline,
    mdiFileQuestionOutline,
    mdiHarddisk,
    mdiHarddiskRemove,
    mdiImageSearchOutline,
    mdiMovieOpenOutline,
    mdiProgressClock,
    mdiRefresh,
    mdiServerOutline,
    mdiTruckAlertOutline,
    mdiShieldCheckOutline,
    mdiWeatherNight,
  } from '@mdi/js';
  import { onMount, tick, type Snippet } from 'svelte';
  import type { Translations } from 'svelte-i18n';
  import { t } from '$lib/frameleaf/american';

  /** 2.0's Everyday view: the answer, what needs someone, the list of pages, then what was checked (FL-2492). */
  let { pages }: { pages?: Snippet<[Record<string, { tone: KitTone; words: string }>]> } = $props();

  let attention = $state<AttentionResponseDto | null>(null);
  let integrity = $state<IntegrityOverviewResponseDto | null>(null);
  let report = $state<AnalyticsReportResponseDto | null>(null);
  let storage = $state<ServerStorageResponseDto | null>(null);
  let about = $state<ServerAboutResponseDto | null>(null);
  /** FL-2125: when this server last looked for a newer version; null when that could not be read. */
  let versionCheck = $state<VersionCheckStateResponseDto | null>(null);
  let restore = $state<BackupRestoreVerificationResponseDto | null>(null);
  // FL-900: the restore drill (FL-879) is read first; the manual record (FL-71) stays the fallback
  let cloudBackup = $state<CloudBackupStatusResponseDto | null>(null);
  let compatibility = $state<RenderWorkerCompatibilityResponseDto | null>(null);
  let ml = $state<{ destinations: MlDestinationResponseDto[]; routes: MlWorkloadRouteDto[] } | null>(null);
  let overnight = $state<OvernightResponseDto | null>(null);
  /** FL-518: every account's phones that send photos here (the app's backup report). */
  let phones = $state<BackupDeviceDto[] | null>(null);
  /** FL-2032: what the check after the last update found; read only when it needs someone. */
  let upgrade = $state<UpgradeCheckResponseDto | null>(null);
  let resuming = $state(false);
  let loading = $state(true);
  /** Counts the readings that finished, so the picture reads its own answers again with "Check again". */
  let turn = $state(0);
  let failed = $state(false);
  let said = $state('');

  const settled = <T,>(result: PromiseSettledResult<T>) => (result.status === 'fulfilled' ? result.value : null);
  /**
   * The library report takes seconds on a large library, so the page never waits for it: the status and
   * the checks draw from the quick readings, and the library's size and growth fill in when it arrives.
   */
  let reportLoading = $state(true);
  /** The library is counted for the figures alone, so 2.0's Everyday view asks only once they are opened. */
  let reportDue = $state(false);
  $effect(() => {
    if (reportDue && (!pages || checkedOpen)) {
      reportDue = false;
      void loadReport();
    }
  });
  let loadRead = 0;
  let reportRead = 0;
  const loadReport = async () => {
    const read = ++reportRead;
    reportLoading = true;
    const result = await getAnalyticsReport({
      scope: 'all',
      range: AnalyticsRange.Year,
      summaryOnly: true,
    }).catch(() => null);
    // a "Check again" that started since has its own answer coming
    if (read === reportRead) {
      report = result;
      reportLoading = false;
    }
  };
  const load = async () => {
    const read = ++loadRead;
    ++reportRead;
    reportDue = false;
    loading = true;
    reportLoading = true;
    const results = await Promise.allSettled([
      getAttention(),
      getStorage(),
      getAboutInfo(),
      getBackupRestoreVerification(),
      getRenderWorkerCompatibility(),
      listMlDestinations(),
      getMlWorkloadRoutes(),
      getOvernight(),
      listAllBackupDevices({ limit: 200 }),
      getCloudBackupStatus(),
      getIntegrityOverview(),
      getVersionCheck(),
    ]);
    // an older load that answers late never replaces a newer one's readings
    if (read !== loadRead) {
      return;
    }
    attention = settled(results[0]);
    storage = settled(results[1]);
    about = settled(results[2]);
    restore = settled(results[3]);
    compatibility = settled(results[4]);
    const destinations = settled(results[5]);
    const routes = settled(results[6]);
    ml = destinations && routes ? { destinations, routes: routes.routes } : null;
    overnight = settled(results[7]);
    phones = settled(results[8])?.devices ?? null;
    cloudBackup = settled(results[9]);
    integrity = settled(results[10]);
    versionCheck = settled(results[11]);
    failed = !attention && !storage;
    upgrade =
      attention?.upgradeCheck?.state === 'attention' && !attention.upgradeCheck.checking
        ? await getUpgradeCheck().catch(() => null)
        : null;
    if (read !== loadRead) {
      return;
    }
    loading = false;
    turn++;
    // Defer the library summary/growth query until the critical checks have landed so it never
    // competes for browser sockets or Postgres pool connections during initial render.
    if (failed) {
      reportLoading = false;
    } else {
      reportDue = true;
    }
  };
  const UPGRADE_POLL_MS = 5000;
  let following = false;
  const followUpgradeCheck = async () => {
    if (following || loading || !attention?.upgradeCheck?.checking || isTabHidden()) {
      return;
    }
    following = true;
    const read = loadRead;
    const answer = await getUpgradeCheck().catch(() => null);
    following = false;
    if (answer && attention && read === loadRead) {
      attention.upgradeCheck = answer;
      upgrade = answer.state === 'attention' && !answer.checking ? answer : null;
    }
  };
  onMount(() => {
    const asked = look.isV2 && location.hash === `#${CHECKED}`;
    void load().then(() => (asked ? showChecked() : undefined));
    // FL-2032: the check after an update runs as the server starts, so this page may open before it is done
    const timer = setInterval(() => void followUpgradeCheck(), UPGRADE_POLL_MS);
    // Overview only reads status and licence state; skip unused product pricing and outbound backup-coverage calls.
    const stop = cloudManager.listen({ includeProducts: false, includeBackupCoverage: false });
    return () => {
      clearInterval(timer);
      stop();
    };
  });

  const words = ({ key, values }: Words) => $t(key, { values });
  const size = (bytes: number) => formatBytes(bytes);
  const say = $derived<AttentionSayings>({
    size,
    list: (names) => new Intl.ListFormat($locale, { style: 'long', type: 'conjunction' }).format(names),
    words,
    locale: $locale,
    now: attention ? new Date(attention.checkedAt) : undefined,
  });

  const dismissed = $derived(new Set<string>(attention?.dismissed));
  const cloud = $derived(cloudManager.status ? cloudGlance(cloudManager.status, cloudManager.license) : null);
  /** FL-2349: Frameleaf Cloud ended this server's link; the card says so and offers to link again. */
  const cloudEnded = $derived(!!cloud?.configured && cloud.link === 'revoked');
  /**
   * FL-1870: search and recognition switched off is a choice, not a fault. The computer that would run
   * them does not answer while they are off, so the saved switch is read first: off is said as
   * "Turned off", and "not answering" is kept for switched on and not reached.
   */
  const settings = getSystemConfigDraft();
  /** FL-2125: "Up to date" is said only when this server has looked and found nothing newer. */
  const updates = $derived(
    versionCheck
      ? updateState({
          looking: settings?.baseline?.newVersionCheck?.enabled !== false,
          installed: about?.version,
          newest: versionCheck.releaseVersion,
          checkedAt: versionCheck.checkedAt,
        })
      : null,
  );
  const warnAt = $derived(settings?.baseline?.storageWarning?.percent);
  /** FL-2125: too little room to say how long it lasts. */
  const low = $derived(!!storage && spaceLow(storage, warnAt));
  const aiOff = $derived(settings?.baseline?.machineLearning?.enabled === false);
  const aiState = $derived(aiOff ? 'off' : ml ? mlEndpointState(ml.destinations, ml.routes) : null);
  const studioReady = $derived(compatibility ? gpuStudioState(compatibility) : null);
  /** What nothing connected can do: exports, restoration or both. Only restoration needs a graphics card (FL-2511). */
  const studioMissing = $derived(studioWorkUnavailable(compatibility));
  const studioNeedsComputer = $derived(studioMissing.length > 0);
  // FL-2030: Frameleaf Cloud has stopped hearing from this server.
  const checkin = new CloudCheckin();
  /** "Jan 2026" for the server's "2026-01". */
  const monthOf = (key: string) =>
    formatDateTime(`${key.slice(0, 7)}-01T00:00:00Z`, { month: 'short', year: 'numeric', timeZone: 'UTC' }, $locale);
  const heard = $derived(lastHeard(cloudManager.status, { locale: $locale, sentence: true }));
  const heardWhen = $derived(heard ? $t(heard.key, { values: heard.values }) : '');
  const silent = $derived(!!checkin.state && checkin.state !== 'worked');
  // FL-2032: the library after the last update.
  const afterFound = $derived.by(() => {
    const summary = attention?.upgradeCheck;
    if (!summary) {
      return 'none';
    }
    if (summary.checking) {
      return 'checking';
    }
    if (summary.state === 'attention') {
      return upgrade ? afterUpdateState(upgrade) : 'different';
    }
    return summary.state === 'ok' && checkedRecently(summary.checkedAt) ? 'ok' : 'none';
  });
  const afterDifferent = $derived(afterFound === 'drive' || afterFound === 'different');
  // once dismissed it needs nobody, and only stays in "What was checked"
  const afterUpdate = $derived(
    afterDifferent && dismissed.has(afterUpdateDismissalId(attention?.upgradeCheck.toVersion ?? null))
      ? 'none'
      : afterFound,
  );
  // FL-2031: a library move that was left unfinished keeps uploads and changes paused.
  const moveStalled = $derived(libraryMove.state === 'stalled');
  const moveEnds = $derived(
    libraryMove.notice?.leaseExpiresAt
      ? formatTime(new Date(libraryMove.notice.leaseExpiresAt), { hour: 'numeric', minute: '2-digit' }, $locale)
      : '',
  );
  const checkOf = (kind: string) => attention?.checks.find((check) => check.kind === kind)?.state;
  /**
   * Neither Cloud Backup nor Buddy Backup is turned on. That is the person's choice, so the Overview
   * does not remind them: it speaks up about backups only once one is on and is behind or has failed.
   */
  const backupOff = $derived(checkOf('backup') === 'off');
  const itemOf = (kind: string) => attention?.items.find((item) => item.kind === kind);
  /** FL-2108: a pause is listed as work too, and it is not a failure. */
  const failedWork = $derived(
    attention?.items.find((item) => item.kind === 'work' && item.reason !== AttentionReason.WorkPaused),
  );
  const pausedWork = $derived(attention?.items.find((item) => item.reason === AttentionReason.WorkPaused));

  // FL-1338: what Frameleaf did to damaged and missing files, and what is left for the person.
  const files = $derived(attention?.fileProblems);
  /** FL-2105: the counts every file health page shows; none when they could not be read. */
  const problems = $derived(integrity ? fileProblemCounts(integrity) : undefined);
  const problemWords = $derived(
    problems
      ? [
          problems.missing && $t('frameleaf_overview_files_missing_status', { values: { count: problems.missing } }),
          problems.damaged && $t('frameleaf_overview_files_damaged_status', { values: { count: problems.damaged } }),
          problems.unreadable &&
            $t('frameleaf_overview_files_unreadable_status', { values: { count: problems.unreadable } }),
        ]
          .filter(Boolean)
          .join(' · ')
      : '',
  );
  const filesPage = (tab: FileProblemTab) => commandCenterUrl('care', 'files', { tab });
  /** Shown for the seven days the server counts, until dismissed; never a warning. */
  const done = $derived.by(() => {
    if (!files || files.fixed <= 0 || !files.since) {
      return null;
    }
    const latest = files.latest ?? files.since;
    if (fileProblemsDismissed(dismissed, latest)) {
      return null;
    }
    const when = fixedWhen(files.since, latest, overnight?.nights[0], say.now ?? new Date());
    return {
      id: fileProblemsDismissalId(latest),
      count: files.fixed,
      when: $t(`frameleaf_overview_files_when_${when}` as Translations),
    };
  });

  type Need = {
    id: string;
    icon: string;
    level: NeedLevel;
    title: string;
    body: string;
    /** Where it is put right, or what puts it right from here. */
    actions: { label: string; href?: string; onSelect?: () => void; disabled?: boolean }[];
    dismiss?: boolean;
  };

  const needs = $derived.by((): Need[] => {
    const found: Need[] = [];
    if (moveStalled) {
      found.push({
        id: 'library-move',
        icon: mdiTruckAlertOutline,
        level: 'now',
        title: $t('frameleaf_libmove_stalled_title'),
        body: $t('frameleaf_libmove_need_body', { values: { time: moveEnds } }),
        actions: [
          { label: $t('frameleaf_libmove_resume'), onSelect: () => (resuming = true) },
          { label: $t('frameleaf_libmove_see'), href: commandCenterUrl('storage', 'migration') },
        ],
      });
    }
    if (afterUpdate === 'drive' || afterUpdate === 'different') {
      const missing = afterUpdate === 'drive' ? upgrade?.findings[0] : undefined;
      found.push({
        id: afterUpdateDismissalId(attention?.upgradeCheck.toVersion ?? null),
        icon: missing ? mdiHarddiskRemove : mdiAlertCircleOutline,
        level: 'now',
        title: missing
          ? $t('frameleaf_overview_need_after_drive', {
              values: { name: missing.name ?? $t('frameleaf_after_update_own') },
            })
          : $t('frameleaf_after_update_different_title', {
              values: { version: (attention?.upgradeCheck.toVersion ?? '').replace(/^v/, '') },
            }),
        body: missing
          ? $t('frameleaf_overview_need_after_drive_body', { values: { count: missing.before ?? 0 } })
          : $t('frameleaf_after_update_different_body'),
        actions: [
          { label: $t('frameleaf_overview_need_after_report'), href: commandCenterUrl('server', 'after-update') },
        ],
        // a library that is meant to differ would otherwise say so until the next update
        dismiss: true,
      });
    }
    if (checkin.state && silent) {
      const fix =
        checkin.state === 'relink'
          ? $t('frameleaf_cloud_silent_relink_action')
          : checkin.state === 'twice'
            ? $t('frameleaf_cloud_silent_twice_action')
            : null;
      found.push({
        id: 'cloud-checkin',
        icon: mdiCloudAlertOutline,
        level: 'now',
        title: $t(checkinKey(checkin.state, 'title')),
        body: $t(checkinKey(checkin.state, 'body'), { values: { when: heardWhen } }),
        actions: fix
          ? [{ label: fix, href: commandCenterUrl('cloud', 'cloud-account') }]
          : [
              {
                label: $t(checkin.state === 'checking' ? 'frameleaf_cloud_silent_busy' : 'frameleaf_cloud_check_in'),
                onSelect: () => void checkin.checkIn(),
                disabled: checkin.state === 'checking',
              },
              { label: $t('frameleaf_cloud_silent_see'), href: commandCenterUrl('cloud') },
            ],
      });
    }
    for (const item of attention?.items ?? []) {
      const view = attentionView(item, say);
      // On the Overview itself, a full drive goes to Storage, where the space is looked after.
      const action =
        item.kind === 'storage'
          ? { label: $t('frameleaf_overview_see_space'), href: commandCenterUrl('storage') }
          : { label: words(view.action.label), href: view.action.href };
      found.push({
        id: item.id,
        icon: view.icon,
        level: item.level === 'now' ? 'now' : 'look',
        title: words(view.title),
        body: words(view.detail),
        actions: [action],
      });
    }
    // FL-900: the last restore drill failed: the backup could not be proven to restore.
    const drill = cloudBackup?.drillNeedsAttention ? cloudBackup.lastDrill : null;
    if (drill) {
      found.push({
        id: 'restore-drill',
        icon: mdiShieldCheckOutline,
        level: 'now',
        title: $t('frameleaf_overview_need_drill'),
        body: $t('frameleaf_overview_need_drill_body'),
        actions: [
          {
            label: $t('frameleaf_overview_see_drill_report'),
            href: commandCenterUrl('backups', 'restore', { drill: drill.id }),
          },
        ],
      });
    }
    // A backup that was never tried: only once there is one, and only when nothing else is wrong with it.
    // A passing drill records the test too, so this reads the drill first and the manual record after.
    if (!drill && restore && !restore.metadataVerifiedAt && checkOf('backup') === 'ok') {
      found.push({
        id: 'restore-test',
        icon: mdiShieldCheckOutline,
        level: 'look',
        title: $t('frameleaf_overview_need_restore'),
        body: $t('frameleaf_overview_need_restore_body'),
        actions: [{ label: $t('frameleaf_overview_open_backup'), href: commandCenterUrl('backups', 'restore') }],
      });
    }
    // FL-518: a phone that stopped sending photos (the app may be signed out, or waiting for Wi-Fi).
    for (const phone of phonesBehind(phones ?? [])) {
      found.push({
        id: `phone-${phone.id}`,
        icon: mdiCellphone,
        level: 'look',
        title: $t('frameleaf_overview_need_phone', {
          values: { name: phone.displayName, count: phone.quietForDays ?? 0 },
        }),
        body: $t('frameleaf_overview_need_phone_body'),
        actions: [{ label: $t('frameleaf_overview_open_phones'), href: commandCenterUrl('backup', 'devices-backup') }],
      });
    }
    if (problems && problems.total > 0) {
      found.push({
        id: 'files',
        icon: mdiFileQuestionOutline,
        level: 'look',
        title: $t('frameleaf_overview_files_need_title', { values: { count: problems.total } }),
        body: `${problemWords}. ${$t('frameleaf_overview_files_need_body')}`,
        actions: [{ label: $t('frameleaf_overview_files_see'), href: filesPage(FileProblemTab.Needs) }],
      });
    }
    // FL-862: photos and videos Frameleaf couldn't finish (FL-845); a field of its own, never a new kind.
    const unprocessed = attention?.processingFailures?.count ?? 0;
    if (unprocessed > 0) {
      found.push({
        id: 'processing',
        icon: mdiFileClockOutline,
        level: 'look',
        title: $t('frameleaf_processing_failure_hero', { values: { count: unprocessed } }),
        body: $t('frameleaf_overview_processing_body'),
        actions: [
          { label: $t('frameleaf_overview_processing_see'), href: commandCenterUrl('care', 'couldnt-process') },
        ],
      });
    }
    if (aiState === 'unreachable') {
      found.push({
        id: 'ai',
        icon: mdiImageSearchOutline,
        level: 'now',
        title: $t('frameleaf_overview_need_ai'),
        body: $t('frameleaf_overview_need_ai_body'),
        actions: [{ label: $t('frameleaf_overview_see_computers'), href: commandCenterUrl('processing', 'computers') }],
      });
    }
    if (cloud?.configured && (cloud.plan === 'grace' || cloud.plan === 'expired')) {
      found.push({
        id: 'plan',
        icon: mdiCloudOutline,
        level: 'now',
        title: $t(
          cloud.plan === 'grace' ? 'frameleaf_overview_need_plan_grace' : 'frameleaf_overview_need_plan_expired',
        ),
        body: $t(
          cloud.plan === 'grace'
            ? 'frameleaf_overview_need_plan_grace_body'
            : 'frameleaf_overview_need_plan_expired_body',
        ),
        actions: [{ label: $t('frameleaf_overview_open_plan'), href: commandCenterUrl('cloud', 'cloud-plan') }],
      });
    }
    if (studioNeedsComputer) {
      found.push({
        id: 'studio',
        icon: mdiMovieOpenOutline,
        level: 'optional',
        title: $t('frameleaf_computers_studio_note_title', {
          values: { work: studioMissing.length > 1 ? 'both' : studioMissing[0] },
        }),
        body: [
          studioMissing.includes('export') ? $t('frameleaf_computers_studio_cannot') : '',
          studioMissing.includes('restoration') ? $t('frameleaf_computers_studio_note_body') : '',
        ]
          .filter(Boolean)
          .join(' '),
        actions: [
          { label: $t('frameleaf_overview_add_computer'), href: commandCenterUrl('processing', 'computers') },
          // Exports are never made on Frameleaf Cloud, so it only helps with restoration.
          ...(studioMissing.includes('restoration')
            ? [{ label: $t('frameleaf_overview_use_cloud'), href: commandCenterUrl('cloud', 'cloud-processing') }]
            : []),
        ],
        dismiss: true,
      });
    }
    return byUrgency(found.filter((need) => !dismissed.has(need.id)));
  });

  const level = $derived(overviewLevel(needs.map((need) => need.level)));
  const heroTitle = $derived(
    level === 'urgent'
      ? $t('frameleaf_overview_hero_urgent')
      : level === 'attention'
        ? $t('frameleaf_overview_hero_attention', {
            values: { count: needs.filter((need) => need.level !== 'optional').length },
          })
        : $t('frameleaf_overview_hero_ok'),
  );

  /** The five checks the sentence is built from; while any is wrong, it says only those (#17). */
  const heroBody = $derived.by(() => {
    if (!attention) {
      return '';
    }
    const phrases: { wrong: boolean; text: string }[] = [];
    const backup = itemOf('backup');
    // With no backup turned on, the sentence says nothing about backups either way.
    if (!backupOff) {
      phrases.push(
        backup
          ? { wrong: true, text: $t('frameleaf_overview_says_backup_behind') }
          : checkOf('backup') === 'ok'
            ? { wrong: false, text: $t('frameleaf_overview_says_backed_up') }
            : { wrong: true, text: $t('frameleaf_overview_says_not_backed_up') },
      );
    }
    const disk = itemOf('storage');
    if (disk) {
      phrases.push({
        wrong: true,
        text: $t(disk.level === 'now' ? 'frameleaf_overview_says_out_of_space' : 'frameleaf_overview_says_nearly_full'),
      });
    } else if (!low) {
      phrases.push({ wrong: false, text: $t('frameleaf_overview_says_room') });
    }
    if (aiState === 'unreachable') {
      phrases.push({ wrong: true, text: $t('frameleaf_overview_says_ai_down') });
    } else if (aiState === 'reachable') {
      phrases.push({ wrong: false, text: $t('frameleaf_overview_says_ai_ready') });
    }
    const work = failedWork;
    phrases.push(
      work
        ? {
            wrong: true,
            text: $t('frameleaf_overview_says_work_failed', { values: { count: work.work?.count ?? 0 } }),
          }
        : { wrong: false, text: $t('frameleaf_overview_says_work_ok') },
    );
    if (pausedWork) {
      // said mid-sentence, so without the title's capital
      const title = words(attentionView(pausedWork, say).title);
      phrases.push({ wrong: true, text: title.charAt(0).toLocaleLowerCase() + title.slice(1) });
    }
    const version = itemOf('version');
    if (version) {
      phrases.push({ wrong: true, text: $t('frameleaf_overview_says_update') });
    } else if (updates === 'current') {
      phrases.push({ wrong: false, text: $t('frameleaf_overview_says_up_to_date') });
    }
    if (moveStalled) {
      phrases.push({ wrong: true, text: $t('frameleaf_libmove_says') });
    }
    if (afterUpdate === 'drive' || afterUpdate === 'different') {
      phrases.push({
        wrong: true,
        text: $t(
          afterUpdate === 'drive' ? 'frameleaf_overview_says_after_drive' : 'frameleaf_overview_says_after_different',
        ),
      });
    }
    if (checkin.state === 'relink' || checkin.state === 'twice') {
      // the cloud does hear from this server then; said mid-sentence, so without the title's capital
      const title = $t(checkinKey(checkin.state, 'title'));
      phrases.push({ wrong: true, text: title.charAt(0).toLocaleLowerCase() + title.slice(1) });
    } else if (silent) {
      phrases.push({ wrong: true, text: $t('frameleaf_cloud_silent_failing_title') });
    }
    // The other needs above the cards are said too, so the sentence never says all is well under a need.
    const behind = needs.filter((need) => need.id.startsWith('phone-')).length;
    if (behind > 0) {
      phrases.push({ wrong: true, text: $t('frameleaf_overview_says_phone_behind', { values: { count: behind } }) });
    }
    if (problems && problems.total > 0) {
      phrases.push({
        wrong: true,
        text: $t('frameleaf_overview_files_need_title', { values: { count: problems.total } }),
      });
    }
    // FL-862: files Frameleaf couldn't process are said too.
    const unprocessed = attention?.processingFailures?.count ?? 0;
    if (unprocessed > 0) {
      phrases.push({
        wrong: true,
        text: $t('frameleaf_processing_failure_hero', { values: { count: unprocessed } }),
      });
    }
    if (needs.some((need) => need.id === 'plan')) {
      phrases.push({ wrong: true, text: $t('frameleaf_overview_says_plan') });
    }
    if (needs.some((need) => need.id === 'restore-drill')) {
      phrases.push({ wrong: true, text: $t('frameleaf_overview_says_drill_failed') });
    }
    if (needs.some((need) => need.id === 'restore-test')) {
      phrases.push({ wrong: true, text: $t('frameleaf_overview_says_restore_untried') });
    }
    return sentence(say.list(statusPhrases(phrases)));
  });

  // ---- what was checked ----
  type Check = {
    id: string;
    icon: string;
    name: string;
    detail: string;
    tone: KitTone;
    status: string;
    note?: string;
    href: string;
    /** What the row's button says when it is more than "Open". */
    action?: string;
  };
  const unread = $derived($t('frameleaf_overview_unread'));
  /** Said for a library figure until the report arrives; `unread` only once it could not be read. */
  const unreadReport = $derived(reportLoading ? $t('loading') : unread);
  const lastNight = $derived(overnight?.nights[0]);
  const behind = $derived(phonesBehind(phones ?? []));
  const checks = $derived.by((): Check[] => {
    const backupItem = itemOf('backup');
    const disk = storage;
    const used = disk ? Math.round(disk.diskUsagePercentage) : 0;
    const workItem = failedWork;
    const versionItem = itemOf('version');
    const night = lastNight ? nightOutcome(lastNight.results) : null;
    const time = (iso: string) => formatTime(new Date(iso), { hour: 'numeric', minute: '2-digit' }, $locale);
    const all: (Check | false | undefined)[] = [
      {
        id: 'backup',
        icon: mdiShieldCheckOutline,
        name: $t('frameleaf_overview_check_backup'),
        detail: $t('frameleaf_overview_check_backup_detail'),
        tone: backupItem ? (backupItem.level === 'now' ? 'bad' : 'warn') : checkOf('backup') === 'ok' ? 'good' : 'off',
        status: backupItem
          ? $t('frameleaf_overview_backup_behind')
          : checkOf('backup') === 'ok'
            ? $t('frameleaf_overview_backed_up')
            : backupOff
              ? $t('frameleaf_overview_not_backed_up')
              : unread,
        note:
          restore && !restore.metadataVerifiedAt && !backupItem && !backupOff
            ? $t('frameleaf_overview_never_tested')
            : undefined,
        href: commandCenterUrl('backups'),
      },
      {
        id: 'storage',
        icon: mdiHarddisk,
        name: $t('frameleaf_overview_check_storage'),
        detail: $t('frameleaf_overview_check_storage_detail'),
        tone: moveStalled
          ? 'bad'
          : itemOf('storage')
            ? itemOf('storage')!.level === 'now'
              ? 'bad'
              : 'warn'
            : disk
              ? 'good'
              : 'off',
        status: moveStalled
          ? $t('frameleaf_libmove_status')
          : disk
            ? $t('frameleaf_overview_free', { values: { size: size(disk.diskAvailableRaw) } })
            : unread,
        note: moveStalled
          ? $t('frameleaf_libmove_member_title')
          : disk
            ? $t('frameleaf_overview_full', { values: { percent: used } })
            : undefined,
        href: commandCenterUrl('storage'),
      },
      problems && {
        id: 'files',
        icon: mdiFileCheckOutline,
        name: $t('frameleaf_overview_check_files'),
        detail: $t('frameleaf_overview_check_files_detail'),
        tone: problems.total > 0 ? 'warn' : 'good',
        status: problems.total > 0 ? problemWords : $t('frameleaf_overview_files_all_there'),
        note:
          files && files.fixed > 0 && files.since
            ? $t('frameleaf_overview_files_fixed_note', {
                values: {
                  count: files.fixed,
                  when: $t(
                    `frameleaf_overview_files_when_${fixedWhen(files.since, files.latest ?? files.since, lastNight, say.now ?? new Date())}` as Translations,
                  ),
                },
              })
            : undefined,
        href: filesPage(FileProblemTab.Needs),
      },
      {
        id: 'ai',
        icon: mdiImageSearchOutline,
        name: $t('frameleaf_overview_check_ai'),
        detail: $t('frameleaf_overview_check_ai_detail'),
        tone: aiState === 'reachable' ? 'good' : aiState === 'unreachable' ? 'bad' : 'off',
        status:
          aiState === 'off'
            ? $t('frameleaf_attention_state_off')
            : aiState
              ? $t(`frameleaf_overview_ai_${aiState}` as Translations)
              : unread,
        href: commandCenterUrl('intelligence'),
      },
      {
        id: 'work',
        icon: mdiProgressClock,
        name: $t('frameleaf_overview_check_work'),
        detail: $t('frameleaf_overview_check_work_detail'),
        tone: workItem || pausedWork ? 'warn' : checkOf('work') === 'ok' ? 'good' : 'off',
        status: workItem
          ? $t('frameleaf_overview_failed_count', { values: { count: workItem.work?.count ?? 0 } })
          : pausedWork
            ? $t('frameleaf_bgwork_state_left', {
                values: { state: $t('frameleaf_bgwork_state_paused'), count: pausedWork.work?.count ?? 0 },
              })
            : checkOf('work') === 'ok'
              ? $t('frameleaf_overview_nothing_failed')
              : unread,
        href: commandCenterUrl('processing', 'queues'),
      },
      {
        id: 'server',
        icon: mdiServerOutline,
        name: $t('frameleaf_overview_check_server'),
        detail: about ? $t('frameleaf_overview_version', { values: { version: about.version } }) : '',
        tone: afterDifferent && afterUpdate !== 'none' ? 'bad' : afterDifferent || versionItem ? 'warn' : 'good',
        status: $t('frameleaf_overview_running'),
        note:
          afterDifferent || (afterFound !== 'none' && !versionItem)
            ? $t(`frameleaf_overview_after_${afterFound}` as Translations)
            : versionItem
              ? $t('frameleaf_overview_update_ready', { values: { version: versionItem.version?.available ?? '' } })
              : updates === 'current'
                ? $t('frameleaf_overview_up_to_date')
                : updates === 'available'
                  ? $t('frameleaf_overview_update_ready', {
                      values: { version: (versionCheck?.releaseVersion ?? '').replace(/^v/, '') },
                    })
                  : updates === 'waiting'
                    ? $t('frameleaf_overview_updates_unchecked')
                    : updates === 'off'
                      ? $t('frameleaf_overview_updates_off')
                      : undefined,
        action:
          afterFound === 'none' && !versionItem && (updates === 'waiting' || updates === 'off')
            ? $t('frameleaf_overview_updates_check')
            : undefined,
        href:
          afterFound === 'none' || (versionItem && !afterDifferent)
            ? commandCenterUrl('server', 'version-check')
            : commandCenterUrl('server', 'after-update'),
      },
      {
        id: 'cloud',
        icon: mdiCloudOutline,
        name: $t('frameleaf_settings_area_cloud'),
        detail: $t('frameleaf_overview_check_cloud_detail'),
        tone: !cloud?.configured
          ? 'off'
          : silent || cloud.attention || cloud.link === 'revoked'
            ? 'bad'
            : cloud.link === 'linked'
              ? 'good'
              : 'off',
        // FL-2349: a link Frameleaf Cloud ended says so, as Create, Prints and the account menu do
        status: !cloud
          ? unread
          : !cloud.configured
            ? $t('frameleaf_cc_cloud_not_set_up')
            : cloud.link === 'revoked'
              ? $t('frameleaf_cloud_status_revoked')
              : checkin.state === 'worked'
                ? $t('frameleaf_cloud_silent_status_worked')
                : checkin.state === 'relink' || checkin.state === 'twice'
                  ? $t('frameleaf_cloud_silent_status_you')
                  : silent
                    ? $t('frameleaf_cloud_silent_status_failing')
                    : $t(`frameleaf_cc_cloud_link_${cloud.link}` as Translations),
        note: !cloud?.configured
          ? undefined
          : cloud.link === 'revoked'
            ? $t('frameleaf_cloud_revoked_title')
            : checkin.state === 'worked'
              ? $t('frameleaf_cloud_silent_note_now')
              : silent && heard
                ? $t('frameleaf_cloud_silent_note_last', { values: { when: heardWhen } })
                : $t(`frameleaf_cc_cloud_plan_${cloud.plan}` as Translations),
        href: cloudEnded ? commandCenterUrl('cloud', 'cloud-account') : commandCenterUrl('cloud'),
        action: cloudEnded ? $t('frameleaf_cloud_link_again') : undefined,
      },
      {
        id: 'phones',
        icon: mdiCellphone,
        name: $t('frameleaf_overview_check_phones'),
        detail: $t('frameleaf_overview_check_phones_detail'),
        tone: !phones || phones.length === 0 ? 'off' : behind.length > 0 ? 'warn' : 'good',
        status: !phones
          ? unread
          : phones.length === 0
            ? $t('frameleaf_overview_phones_none')
            : behind.length > 0
              ? $t('frameleaf_overview_phones_behind', { values: { count: behind.length } })
              : $t('frameleaf_overview_up_to_date'),
        note: !phones
          ? undefined
          : phones.length === 0
            ? $t('frameleaf_overview_phones_none_note')
            : behind.length > 0
              ? $t('frameleaf_overview_phones_behind_note', {
                  values: { name: behind[0].displayName, count: behind[0].quietForDays ?? 0 },
                })
              : $t('frameleaf_overview_phones_ok_note', { values: { count: phones.length } }),
        // FL-540: the phones list; with no phone yet, getting the app
        href:
          phones && phones.length > 0
            ? commandCenterUrl('backup', 'devices-backup')
            : commandCenterUrl('utilities', 'downloads'),
      },
      {
        id: 'night',
        icon: mdiWeatherNight,
        name: $t('frameleaf_overview_check_night'),
        detail: $t('frameleaf_overview_check_night_detail'),
        tone: night ? (night.problem ? 'warn' : 'good') : 'off',
        status: !overnight
          ? unread
          : overnight.run
            ? $t('frameleaf_overview_night_running')
            : lastNight && night
              ? night.problem
                ? $t('frameleaf_overview_night_not_finished', { values: { count: night.notFinished.length } })
                : $t('frameleaf_overnight_finished_at', { values: { time: time(lastNight.finishedAt) } })
              : $t('frameleaf_overview_night_first'),
        note: overnight?.nextRunAt
          ? $t('frameleaf_overview_night_next', { values: { time: time(overnight.nextRunAt) } })
          : undefined,
        href: commandCenterUrl('processing', 'nightly-tasks'),
      },
      {
        id: 'studio',
        icon: mdiMovieOpenOutline,
        name: $t('frameleaf_overview_check_studio'),
        detail: $t('frameleaf_overview_check_studio_detail'),
        tone: studioNeedsComputer ? 'off' : studioReady ? 'good' : 'off',
        status: !compatibility
          ? unread
          : studioNeedsComputer
            ? $t('frameleaf_overview_needs_computer')
            : $t('frameleaf_overview_ready'),
        href: commandCenterUrl('processing', 'computers'),
      },
    ];
    return all.filter((check): check is Check => !!check);
  });

  /** The page of 2.0's list that says each check's answer. */
  const ANSWERED_AT: Readonly<Record<string, string>> = {
    backup: 'backup',
    storage: 'storage',
    ai: 'search',
    cloud: 'cloud',
    phones: 'import',
  };
  const pageStatus = $derived(
    Object.fromEntries(
      checks
        // Nothing is said until the answers are in.
        .filter(({ id }) => ANSWERED_AT[id] && (attention || !loading) && (id !== 'cloud' || cloud))
        .map(({ id, tone, status }) => [ANSWERED_AT[id], { tone, words: status }] as const),
    ),
  );

  /** Checks that found something and have no page in Everyday's list to say it on: the closed group does. */
  const elsewhere = $derived(
    checks.filter(({ id, tone }) => ANSWERED_AT[id] === undefined && (tone === 'warn' || tone === 'bad')),
  );

  // ---- storage ----
  const breakdown = $derived(report?.host.breakdown ?? null);
  const perDay = $derived(report ? growthPerDay(report.series) : null);
  const room = $derived(storage ? roomLeft(storage.diskAvailableRaw, perDay) : null);
  const roomWords = $derived(
    !storage
      ? ''
      : low
        ? $t(spaceTight(storage, warnAt) ? 'frameleaf_storage_hero_tight' : 'frameleaf_storage_hero_free', {
            values: { free: size(storage.diskAvailableRaw) },
          })
        : room
          ? $t(`frameleaf_overview_room_${room.unit}` as Translations, { values: { count: room.count } })
          : reportLoading
            ? ''
            : $t('frameleaf_overview_room_unknown'),
  );
  const measured = $derived({
    photos: report?.summary.physicalBytes,
    previews:
      breakdown && breakdown.previewsBytes !== null && breakdown.encodedVideoBytes !== null
        ? breakdown.previewsBytes + breakdown.encodedVideoBytes
        : null,
  });
  const storageFacts = $derived.by(() => {
    if (!storage) {
      return [];
    }
    const previews =
      measured.previews === null
        ? $t(reportLoading ? 'loading' : 'frameleaf_overview_measured_tonight')
        : size(measured.previews);
    return [
      {
        label: $t('frameleaf_overview_your_photos'),
        value: report ? size(report.summary.physicalBytes) : unreadReport,
        detail: report ? $t('frameleaf_overview_items', { values: { count: report.summary.items } }) : undefined,
      },
      { label: $t('frameleaf_overview_previews'), value: previews, detail: $t('frameleaf_overview_previews_detail') },
      {
        label: $t('frameleaf_overview_everything_else'),
        value: breakdown ? size(breakdown.databaseBytes + breakdown.otherBytes) : unreadReport,
        detail: $t('frameleaf_overview_everything_else_detail'),
      },
      {
        label: $t('frameleaf_overview_free_label'),
        value: size(storage.diskAvailableRaw),
        detail: $t('frameleaf_overview_full', { values: { percent: Math.round(storage.diskUsagePercentage) } }),
      },
    ];
  });

  const hasGrowth = $derived(!!report?.series.some((row) => row.items !== null));

  /** The place of "What was checked" on the page, which `#what-was-checked` opens. */
  const CHECKED = 'what-was-checked';
  let checkedOpen = $state(false);
  const showChecked = async () => {
    checkedOpen = true;
    await tick();
    const heading = document.querySelector<HTMLElement>(`#${CHECKED} :is(h2, summary)`);
    if (heading?.matches('h2')) {
      heading.tabIndex = -1;
    }
    heading?.focus({ preventScroll: true });
    heading?.scrollIntoView?.({ behavior: motionScrollBehavior(), block: 'start' });
  };

  const dismiss = async (id: string) => {
    try {
      attention = await setAttentionDismissed({ attentionDismissDto: { id, dismissed: true } });
      said = $t(
        look.isV2 && !pages ? 'frameleaf_overview_said_dismissed_picture' : 'frameleaf_overview_said_dismissed',
      );
    } catch {
      said = $t('frameleaf_overview_said_not_dismissed');
      return;
    }
    // FL-1338: the Done-for-you row's older dismissals are covered by this one; taken back, they never push the
    // other dismissals out of the server's list
    for (const older of olderFileProblemsDismissals(attention.dismissed, id)) {
      try {
        attention = await setAttentionDismissed({ attentionDismissDto: { id: older, dismissed: false } });
      } catch {
        // harmless: the new dismissal still covers it, and the next one tries again
      }
    }
    if (look.isV2) {
      await showChecked();
    }
  };
  const checkAgain = async () => {
    await load();
    said = $t('frameleaf_overview_said_checked');
  };
  const countNow = async () => {
    try {
      await createJob({ jobCreateDto: { name: ManualJobName.AnalyticsCollect } });
      said = $t('frameleaf_overview_said_counting');
    } catch {
      said = $t('frameleaf_overview_said_not_counting');
    }
  };
</script>

{#snippet checkList()}
  <ItemList noMeasure>
    {#each checks as check (check.id)}
      <Item
        icon={check.icon}
        quiet={check.tone === 'off'}
        name={check.name}
        feature
        detail={check.detail}
        tone={check.tone}
        status={check.status}
        note={check.note}
      >
        {#snippet action()}
          <a
            class="fl-control button"
            href={check.href}
            aria-label={check.action ?? $t('frameleaf_overview_open_named', { values: { name: check.name } })}
            >{check.action ?? $t('frameleaf_overview_open')}<Icon icon={mdiChevronRight} size="1em" aria-hidden /></a
          >
        {/snippet}
      </Item>
    {/each}
  </ItemList>
{/snippet}

{#snippet space()}
  {#if storage}
    <Section title={$t('frameleaf_overview_storage_title')} description={roomWords}>
      {#snippet action()}
        <a class="fl-control button" href={commandCenterUrl('storage')}>{$t('frameleaf_overview_manage_storage')}</a>
      {/snippet}
      <Meter
        label={$t('frameleaf_overview_storage_meter')}
        value={$t('frameleaf_overview_used', { values: { size: size(storage.diskUseRaw) } })}
        max={$t('frameleaf_overview_of_free', {
          values: { total: size(storage.diskSizeRaw), free: size(storage.diskAvailableRaw) },
        })}
        fraction={storage.diskSizeRaw > 0 ? storage.diskUseRaw / storage.diskSizeRaw : undefined}
      />
      <Facts rows={storageFacts} />
      <p class="hint">{$t('frameleaf_overview_storage_hint')}</p>
    </Section>
  {/if}
{/snippet}

{#snippet growth()}
  <Section
    title={$t('frameleaf_overview_library_title')}
    description={report
      ? $t('frameleaf_overview_library_description', { values: { count: report.summary.items } })
      : ''}
  >
    {#snippet action()}
      <a class="fl-control button" href={commandCenterUrl('analytics')}
        >{$headingName($t('frameleaf_overview_open_analytics'))}</a
      >
    {/snippet}
    {#if reportLoading && !report}
      <div class="pad" role="status" aria-busy="true">
        <span class="sr-only">{$t('loading')}</span>
        <Skeleton variant="block" height="10rem" />
      </div>
    {:else if report && hasGrowth}
      <div class="chart">
        <AnalyticsChart
          compact
          kind="line"
          title={$t('frameleaf_overview_library_title')}
          labels={report.series.map(({ key }) => (look.isV2 ? monthOf(key) : key))}
          datasets={[{ label: $t('frameleaf_overview_items_label'), values: report.series.map((row) => row.items) }]}
          unit=""
        />
      </div>
    {:else}
      <div class="pad">
        <Notice title={$t('frameleaf_overview_growth_tomorrow')}>
          {#snippet action()}
            <Button onclick={countNow}>{$t('frameleaf_overview_count_now')}</Button>
          {/snippet}
          {$t('frameleaf_overview_growth_tomorrow_body')}
        </Notice>
      </div>
    {/if}
  </Section>
{/snippet}

<KitPage>
  <!-- Always in the page, so a message that appears in it is announced (FL-1248). -->
  <Said message={said} onDismiss={() => (said = '')} />

  {#if failed}
    <InlineError message={$t('frameleaf_cc_section_load_failed')} onRetry={load} />
  {:else if !attention && loading}
    <div role="status" aria-busy="true">
      <span class="sr-only">{$t('loading')}</span>
      <Skeleton variant="block" height="12rem" />
    </div>
  {:else}
    <Hero
      tone={level === 'urgent' ? 'bad' : level === 'attention' ? 'warn' : 'good'}
      icon={level === 'ok' ? mdiCheckCircleOutline : mdiAlertCircleOutline}
      title={heroTitle}
      body={heroBody}
      label={$t('frameleaf_overview_status')}
    >
      {#snippet actions()}
        <Button disabled={loading} onclick={checkAgain}
          ><Icon icon={mdiRefresh} size="1em" aria-hidden />{$t('frameleaf_overview_check_again')}</Button
        >
      {/snippet}
      {#if needs.length > 0 || done}
        <ul class="needs" aria-label={$t('frameleaf_overview_needs_label')}>
          {#if done}
            <li class="need is-done">
              <span class="need-icon"><Icon icon={mdiAutoFix} size="1.375rem" aria-hidden /></span>
              <div class="need-words">
                <strong
                  >{$t('frameleaf_overview_files_done_title', {
                    values: { count: done.count, when: done.when },
                  })}</strong
                >
                <span>{$t('frameleaf_overview_files_done_body')}</span>
              </div>
              <Pill tone="good">{$t('frameleaf_overview_files_done_pill')}</Pill>
              <div class="need-buttons">
                <a class="fl-control button" href={filesPage(FileProblemTab.Fixed)}
                  >{$t('frameleaf_overview_files_review')}</a
                >
                <Button onclick={() => dismiss(done.id)}>{$t('frameleaf_overview_dismiss')}</Button>
              </div>
            </li>
          {/if}
          {#each needs as need, index (need.id)}
            <li class="need" class:is-now={need.level === 'now'} class:is-look={need.level === 'look'}>
              <span class="need-icon"><Icon icon={need.icon} size="1.375rem" aria-hidden /></span>
              <div class="need-words">
                <strong>{need.title}</strong>
                <span>{need.body}</span>
              </div>
              <Pill tone={need.level === 'now' ? 'bad' : need.level === 'look' ? 'warn' : 'off'}
                >{$t(
                  need.level === 'now'
                    ? 'frameleaf_attention_level_now'
                    : need.level === 'look'
                      ? 'frameleaf_attention_level_soon'
                      : 'frameleaf_overview_level_optional',
                )}</Pill
              >
              <div class="need-buttons">
                {#each need.actions as action, actionIndex (actionIndex)}
                  {#if action.href}
                    <a class="fl-control button" class:primary={index === 0 && actionIndex === 0} href={action.href}
                      >{action.label}</a
                    >
                  {:else}
                    <Button
                      variant={index === 0 && actionIndex === 0 ? 'primary' : 'default'}
                      disabled={action.disabled}
                      onclick={action.onSelect}>{action.label}</Button
                    >
                  {/if}
                {/each}
                <!-- UI review 2026-10-30 #17: one "Check again", on the status above, not one per row too. -->
                {#if need.dismiss}
                  <Button onclick={() => dismiss(need.id)}>{$t('frameleaf_overview_dismiss')}</Button>
                {/if}
              </div>
            </li>
          {/each}
        </ul>
      {/if}
    </Hero>

    {#if !pages && look.isV2}
      <div id={CHECKED}>
        <h2 class="sr-only">{$headingName($t('frameleaf_overview_checked_title'))}</h2>
        <HomePicture
          {checks}
          {storage}
          {cloudBackup}
          facts={storageFacts}
          known={measured}
          items={report ? report.summary.items.toLocaleString($locale) : ''}
          room={roomWords}
          {turn}
        />
      </div>
      {@render growth()}
    {:else if !pages}
      <Section
        id={CHECKED}
        title={$t('frameleaf_overview_checked_title')}
        description={$t('frameleaf_overview_checked_description')}
      >
        {@render checkList()}
      </Section>
      {@render space()}
      {@render growth()}
    {/if}
  {/if}
  <!-- The list of pages is there whatever could not be read. -->
  {@render pages?.(pageStatus)}
  <!-- 2.0's Everyday view keeps the same answers, closed until somebody asks for them. -->
  {#if pages && !failed && (attention || !loading)}
    <div id={CHECKED} class="fl2-checked">
      <Advanced summary={$headingName($t('frameleaf_overview_checked_title'))} bind:open={checkedOpen}>
        {#snippet beside()}
          {#each elsewhere as { id, tone, name, status } (id)}<Pill {tone}>{$headingName(name)} · {status}</Pill>{/each}
        {/snippet}
        <p>{$t('frameleaf_overview_checked_description')}</p>
        {@render checkList()}
        {@render space()}
        {@render growth()}
      </Advanced>
    </div>
  {/if}
</KitPage>

<LibraryMoveResumeDialog bind:open={resuming} />

<style>
  .needs {
    display: grid;
    margin: 0;
    padding: 0 var(--fl-space-6);
    list-style: none;
    border-top: 1px solid var(--fl-border);
  }
  .need {
    display: grid;
    grid-template-columns: 44px minmax(0, 1fr) auto auto;
    align-items: center;
    gap: var(--fl-space-3) var(--fl-space-4);
    padding: var(--fl-space-4) 0;
    border-top: 1px solid var(--fl-border);
  }
  .need:first-child {
    border-top: 0;
  }
  .need-icon {
    display: grid;
    place-items: center;
    width: 44px;
    height: 44px;
    border-radius: var(--fl-radius-control);
  }
  .is-now .need-icon {
    color: var(--fl-danger);
    background: color-mix(in srgb, var(--fl-danger) 14%, transparent);
  }
  .is-done .need-icon {
    color: var(--fl-accent);
    background: color-mix(in srgb, var(--fl-accent) 14%, transparent);
  }
  .is-look .need-icon {
    color: var(--fl-warning);
    background: color-mix(in srgb, var(--fl-warning) 16%, transparent);
  }
  .need-words {
    display: grid;
    gap: var(--fl-space-1);
    min-width: 0;
  }
  .need-words span {
    max-width: 600px;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    line-height: 1.5;
  }
  .need-buttons {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: var(--fl-space-2);
  }
  .button {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-1);
    min-height: var(--fl-control-height);
    padding: 0 var(--fl-space-4);
    color: var(--fl-text);
    font-size: var(--fl-font-callout);
    font-weight: 500;
    text-decoration: none;
    white-space: nowrap;
    background: var(--fl-raised);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
  }
  .button:hover {
    background: var(--fl-hover, var(--fl-raised));
  }
  .button.primary {
    color: var(--fl-accent-text);
    background: var(--fl-accent);
    border-color: var(--fl-accent);
  }
  .button:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
  .hint {
    margin: 0;
    padding: var(--fl-space-3) 0 var(--fl-space-5);
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    line-height: 1.5;
  }
  .chart,
  .pad {
    padding-bottom: var(--fl-space-5);
  }
  @container kit (max-width: 860px) {
    .need {
      grid-template-columns: 44px minmax(0, 1fr);
    }
    .need > :global(.kit-pill),
    .need-buttons {
      grid-column: 2;
      justify-content: flex-start;
    }
  }
  @container kit (max-width: 620px) {
    .needs {
      padding: 0 var(--fl-space-4);
    }
  }
</style>
