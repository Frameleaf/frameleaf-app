<script lang="ts">
  import {
    getIntegrityCheckRuns,
    getIntegrityReportSummary,
    getQueue,
    IntegrityReport,
    ManualJobName,
    QueueName,
    type IntegrityCheckRunsResponseDto,
    type IntegrityReportSummaryResponseDto,
    type JobCreateDto,
  } from '@frameleaf/sdk';
  import { onMount } from 'svelte';
  import { t, type Translations } from 'svelte-i18n';
  import { SvelteSet } from 'svelte/reactivity';
  import { page } from '$app/state';
  import OnEvents from '$lib/components/OnEvents.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import MaintenanceIntegrityPanel from '$lib/components/frameleaf/MaintenanceIntegrityPanel.svelte';
  import MaintenanceModeCard from '$lib/components/frameleaf/MaintenanceModeCard.svelte';
  import Skeleton from '$lib/components/frameleaf/Skeleton.svelte';
  import { Route } from '$lib/route';
  import { handleCreateJob } from '$lib/services/job.service';
  import IntegrityReportSection from './IntegrityReportSection.svelte';

  interface MaintenanceSectionProps {
    section: 'mode' | 'integrity';
  }

  const INTEGRITY_TYPES: IntegrityReport[] = [
    IntegrityReport.UntrackedFile,
    IntegrityReport.MissingFile,
    IntegrityReport.ChecksumMismatch,
  ];

  const CHECK_JOB_MAP: Record<IntegrityReport, ManualJobName> = {
    [IntegrityReport.UntrackedFile]: ManualJobName.IntegrityUntrackedFiles,
    [IntegrityReport.MissingFile]: ManualJobName.IntegrityMissingFiles,
    [IntegrityReport.ChecksumMismatch]: ManualJobName.IntegrityChecksumMismatch,
  };

  const REFRESH_JOB_MAP: Record<IntegrityReport, ManualJobName> = {
    [IntegrityReport.UntrackedFile]: ManualJobName.IntegrityUntrackedFilesRefresh,
    [IntegrityReport.MissingFile]: ManualJobName.IntegrityMissingFilesRefresh,
    [IntegrityReport.ChecksumMismatch]: ManualJobName.IntegrityChecksumMismatchRefresh,
  };

  const REPORT_TITLE_KEYS: Record<IntegrityReport, Translations> = {
    [IntegrityReport.UntrackedFile]: 'admin.maintenance_integrity_untracked_file',
    [IntegrityReport.MissingFile]: 'admin.maintenance_integrity_missing_file',
    [IntegrityReport.ChecksumMismatch]: 'admin.maintenance_integrity_checksum_mismatch',
  };

  const REPORT_DESC_KEYS: Record<IntegrityReport, Translations> = {
    [IntegrityReport.UntrackedFile]: 'admin.maintenance_integrity_untracked_file_description',
    [IntegrityReport.MissingFile]: 'admin.maintenance_integrity_missing_file_description',
    [IntegrityReport.ChecksumMismatch]: 'admin.maintenance_integrity_checksum_mismatch_description',
  };

  const { section }: MaintenanceSectionProps = $props();

  const selectedReport = $derived(
    Object.values(IntegrityReport).find((kind) => kind === page.url.searchParams.get('report')),
  );

  let reportSummary = $state<IntegrityReportSummaryResponseDto | undefined>();
  let lastCheckRuns = $state<IntegrityCheckRunsResponseDto | undefined>();
  let summaryLoadError = $state(false);
  const runningJobs = new SvelteSet<ManualJobName>();

  const showError = $derived(section === 'integrity' && summaryLoadError);

  const fetchCheckRuns = () =>
    getIntegrityCheckRuns()
      .then((res) => {
        lastCheckRuns = res;
      })
      .catch(() => {});

  const fetchSummary = () => {
    summaryLoadError = false;
    void getIntegrityReportSummary()
      .then((res) => {
        reportSummary = res;
      })
      .catch(() => {
        summaryLoadError = true;
      });
  };

  onMount(() => {
    fetchSummary();
    void fetchCheckRuns();
  });

  const titleKeyForReport = (kind: IntegrityReport): Translations => REPORT_TITLE_KEYS[kind];
  const descriptionKeyForReport = (kind: IntegrityReport): Translations => REPORT_DESC_KEYS[kind];

  async function pollIntegrityQueue() {
    const { active, waiting, delayed } = (await getQueue({ name: QueueName.IntegrityCheck })).statistics;
    if (active + waiting + delayed > 0) {
      runningJobs.add(ManualJobName.IntegrityUntrackedFilesRefresh);
    } else if (runningJobs.size > 0) {
      runningJobs.clear();
      reportSummary = await getIntegrityReportSummary();
      void fetchCheckRuns();
    }
  }

  $effect(() => {
    if (section !== 'integrity') {
      return;
    }
    const timer = setInterval(() => void pollIntegrityQueue(), 2000);
    return () => clearInterval(timer);
  });

  const handleJobCreated = ({ dto }: { dto: JobCreateDto }) => {
    const isIntegrityJob =
      Object.values(CHECK_JOB_MAP).includes(dto.name) || Object.values(REFRESH_JOB_MAP).includes(dto.name);
    if (isIntegrityJob) {
      runningJobs.add(dto.name);
    }
  };
</script>

<OnEvents onJobCreate={handleJobCreated} onIntegrityReportDeleted={fetchSummary} />

{#if section === 'mode'}
  <MaintenanceModeCard
    backupsHref={Route.systemMaintenance({ section: 'backups' })}
    integrityHref={Route.systemMaintenance({ section: 'integrity' })}
  />
{:else if showError}
  <InlineError message={$t('frameleaf_cc_section_load_failed')} onRetry={fetchSummary} />
{:else if section === 'integrity' && selectedReport}
  <IntegrityReportSection type={selectedReport} />
{:else if section === 'integrity' && reportSummary}
  <MaintenanceIntegrityPanel
    reportTypes={INTEGRITY_TYPES}
    integrityReport={reportSummary}
    runs={lastCheckRuns}
    jobNames={CHECK_JOB_MAP}
    activeJobs={runningJobs}
    getReportTypeTranslation={titleKeyForReport}
    getReportTypeDescriptionKey={descriptionKeyForReport}
    onCheck={(kind) => void handleCreateJob({ name: CHECK_JOB_MAP[kind] })}
    onCheckAll={() => {
      for (const job of Object.values(CHECK_JOB_MAP)) {
        void handleCreateJob({ name: job });
      }
    }}
  />
{:else}
  <div class="maintenance-loading" role="status" aria-busy="true">
    <span class="sr-only">{$t('loading')}</span>
    <Skeleton variant="block" height="5rem" />
    <Skeleton variant="block" height="5rem" />
    <Skeleton variant="block" height="5rem" />
  </div>
{/if}

<style>
  .maintenance-loading {
    display: grid;
    gap: var(--fl-space-3);
  }
</style>
