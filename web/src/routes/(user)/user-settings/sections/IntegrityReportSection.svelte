<script lang="ts">
  import {
    AssetMediaSize,
    getIntegrityCheckRuns,
    getIntegrityReport,
    getQueue,
    IntegrityReport,
    IntegrityReportFileKind,
    ManualJobName,
    QueueName,
    type IntegrityReportResponseDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiDownload,
    mdiFileDocumentEditOutline,
    mdiFileDocumentOutline,
    mdiFileOutline,
    mdiImageMultipleOutline,
    mdiImageOutline,
    mdiImageSizeSelectLarge,
    mdiLockOutline,
    mdiPlay,
    mdiRefresh,
    mdiVideoOutline,
  } from '@mdi/js';
  import { onDestroy, onMount } from 'svelte';
  import { t, type Translations } from 'svelte-i18n';
  import OnEvents from '$lib/components/OnEvents.svelte';
  import Notice from '$lib/components/frameleaf/settings/kit/Notice.svelte';
  import Pill from '$lib/components/frameleaf/settings/kit/Pill.svelte';
  import TextLink from '$lib/components/frameleaf/settings/kit/TextLink.svelte';
  import {
    filterMaintenanceReportItems,
    maintenanceReportFileName,
    maintenanceReportText,
    summarizeMaintenanceReportFilter,
  } from '$lib/frameleaf/maintenance-report';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import { Route } from '$lib/route';
  import {
    handleClearIntegrityReports,
    handleDismissIntegrityReport,
    handleRemoveIntegrityReportItem,
    integrityFindingActionKey,
  } from '$lib/services/integrity.service';
  import { handleCreateJob } from '$lib/services/job.service';
  import { asyncTimeout, downloadBlob, getAssetMediaUrl } from '$lib/utils';
  import { handleError } from '$lib/utils/handle-error';

  interface IntegrityReportSectionProps {
    type: IntegrityReport;
    pollMs?: number;
  }

  const REFRESH_JOB_BY_REPORT: Record<IntegrityReport, ManualJobName> = {
    [IntegrityReport.UntrackedFile]: ManualJobName.IntegrityUntrackedFilesRefresh,
    [IntegrityReport.MissingFile]: ManualJobName.IntegrityMissingFilesRefresh,
    [IntegrityReport.ChecksumMismatch]: ManualJobName.IntegrityChecksumMismatchRefresh,
  };

  const REPORT_LABEL_KEYS: Record<IntegrityReport, Translations> = {
    [IntegrityReport.MissingFile]: 'frameleaf_care_fc_missing_name',
    [IntegrityReport.ChecksumMismatch]: 'frameleaf_care_fc_damaged_name',
    [IntegrityReport.UntrackedFile]: 'frameleaf_care_fc_stray_name',
  };

  const KIND_LABEL_KEYS: Record<IntegrityReportFileKind, Translations> = {
    [IntegrityReportFileKind.Photo]: 'frameleaf_care_list_kind_photo',
    [IntegrityReportFileKind.Video]: 'frameleaf_care_list_kind_video',
    [IntegrityReportFileKind.Sidecar]: 'frameleaf_care_list_kind_sidecar',
    [IntegrityReportFileKind.Made]: 'frameleaf_care_list_kind_made',
    [IntegrityReportFileKind.Other]: 'frameleaf_care_list_kind_other',
  };

  const WEB_IMAGE_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'avif']);

  const previewUrl = (item: IntegrityReportResponseDto['items'][number]): string | undefined => {
    if (item.viewable === false) {
      return undefined;
    }
    if (item.assetId) {
      return getAssetMediaUrl({ id: item.assetId, size: AssetMediaSize.Thumbnail });
    }
    if (item.type === IntegrityReport.UntrackedFile) {
      const ext = item.path.split('.').pop()?.toLowerCase() ?? '';
      if (WEB_IMAGE_EXTS.has(ext)) {
        return Route.integrityReportFile(item.id);
      }
    }
    return undefined;
  };

  const fallbackIcon = (kind?: IntegrityReportFileKind) => {
    switch (kind) {
      case IntegrityReportFileKind.Photo: {
        return mdiImageOutline;
      }
      case IntegrityReportFileKind.Video: {
        return mdiVideoOutline;
      }
      case IntegrityReportFileKind.Sidecar: {
        return mdiFileDocumentEditOutline;
      }
      case IntegrityReportFileKind.Made: {
        return mdiImageSizeSelectLarge;
      }
      default: {
        return mdiFileOutline;
      }
    }
  };

  const hideBroken = (event: Event) => {
    (event.currentTarget as HTMLImageElement).hidden = true;
  };

  let { type, pollMs = 2000 }: IntegrityReportSectionProps = $props();

  /** FL-2465: the page that shows these files as pictures, with what was done and Undo. */
  const pictures = $derived(
    type === IntegrityReport.UntrackedFile
      ? {
          href: commandCenterUrl('care', 'found-files'),
          body: 'frameleaf_care_list_found_body' as const,
          open: 'frameleaf_care_list_found_open' as const,
        }
      : {
          href: commandCenterUrl('care', 'files'),
          body: 'frameleaf_care_list_files_body' as const,
          open: 'frameleaf_care_list_files_open' as const,
        },
  );

  let reportData = $state<IntegrityReportResponseDto>({ items: [] });
  let pendingRowDeletes = $state<Set<string>>(new Set());
  let exportingText = $state(false);
  let searchFilter = $state('');

  const supportsFileDownload = $derived(
    type === IntegrityReport.UntrackedFile || type === IntegrityReport.ChecksumMismatch,
  );
  const matchingFindings = $derived(filterMaintenanceReportItems(reportData.items, searchFilter));
  const filterMeta = $derived(summarizeMaintenanceReportFilter(matchingFindings.length, reportData.items.length));

  let pollingActive = true;
  let refreshAwaited = false;

  onDestroy(() => {
    pollingActive = false;
  });

  onMount(async () => {
    try {
      reportData = await getIntegrityReport({ $type: type });
    } catch (error) {
      handleError(error, $t('errors.something_went_wrong'));
    }

    while (pollingActive) {
      try {
        const { active, waiting, delayed } = (await getQueue({ name: QueueName.IntegrityCheck })).statistics;
        if (active + waiting + delayed > 0) {
          refreshAwaited = true;
        } else if (refreshAwaited) {
          reportData = await getIntegrityReport({ $type: type });
          refreshAwaited = false;
        }
      } catch {
        // Retry on the next polling cycle.
      }
      await asyncTimeout(pollMs);
    }
  });

  async function fetchNextCursorPage() {
    const response = await getIntegrityReport({
      $type: type,
      cursor: reportData.nextCursor,
    });
    reportData.items.push(...response.items);
    reportData.nextCursor = response.nextCursor;
  }

  async function exportFullReportFile() {
    exportingText = true;
    try {
      const collectedPaths: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await getIntegrityReport({ $type: type, cursor });
        collectedPaths.push(...page.items.map((item) => item.path));
        cursor = page.nextCursor;
      } while (cursor);

      const runs = await getIntegrityCheckRuns().catch(() => undefined);
      const body = maintenanceReportText({
        title: $t(REPORT_LABEL_KEYS[type]),
        lastRunAt: runs?.[type],
        paths: collectedPaths,
      });
      downloadBlob(new Blob([body], { type: 'text/plain;charset=utf-8' }), maintenanceReportFileName(type, new Date()));
    } catch (error) {
      handleError(error, $t('errors.something_went_wrong'));
    } finally {
      exportingText = false;
    }
  }

  async function triggerRecheck() {
    if (await handleCreateJob({ name: REFRESH_JOB_BY_REPORT[type] })) {
      refreshAwaited = true;
    }
  }

  function handleReportDeleted({ id, type: deletedKind }: { id?: string; type?: IntegrityReport }) {
    if (deletedKind === type) {
      reportData.items = [];
      reportData.nextCursor = undefined;
    } else {
      reportData.items = reportData.items.filter((entry) => entry.id !== id);
    }
  }

  function handleDeleteStatusChange({ id, isDeleting }: { id: string; isDeleting: boolean }) {
    const updated = new Set(pendingRowDeletes);
    if (isDeleting) {
      updated.add(id);
    } else {
      updated.delete(id);
    }
    pendingRowDeletes = updated;
  }
</script>

<OnEvents onIntegrityReportDeleted={handleReportDeleted} onIntegrityReportDeleteStatus={handleDeleteStatusChange} />

<section class="report" aria-labelledby="fl-integrity-report-title">
  <div class="report-head">
    <div>
      <h2 class="sr-only" id="fl-integrity-report-title">
        {$t('admin.frameleaf_maintenance_report_title', {
          values: { title: $t(REPORT_LABEL_KEYS[type]) },
        })}
      </h2>
      <p class="summary">
        {$t('admin.frameleaf_maintenance_report_summary', {
          values: { count: reportData.items.length, more: reportData.nextCursor ? 1 : 0 },
        })}
      </p>
    </div>

    <div class="actions">
      <button type="button" class="button" onclick={() => void triggerRecheck()}>
        <Icon icon={mdiRefresh} size="16" aria-hidden={true} />
        {$t('admin.frameleaf_maintenance_report_recheck')}
      </button>

      <a class="button" href={Route.integrityReportCsv(type)}>
        <Icon icon={mdiDownload} size="16" aria-hidden={true} />
        {$t('admin.download_csv')}
      </a>

      <button type="button" class="button" disabled={exportingText} onclick={() => void exportFullReportFile()}>
        <Icon icon={mdiFileDocumentOutline} size="16" aria-hidden={true} />
        {$t('admin.frameleaf_maintenance_report_download_file')}
      </button>

      <button
        type="button"
        class="button"
        disabled={reportData.items.length === 0}
        onclick={() => void handleClearIntegrityReports(type)}
      >
        {$t('frameleaf_care_fc_clear')}
      </button>
    </div>
  </div>

  <div class="pictures">
    <Notice tone="info" icon={mdiImageMultipleOutline} title={$t('frameleaf_care_list_pictures_title')}>
      {$t(pictures.body)}
      {#snippet action()}<TextLink href={pictures.href}>{$t(pictures.open)}</TextLink>{/snippet}
    </Notice>
  </div>

  <div class="toolbar">
    <input
      type="search"
      aria-label={$t('admin.frameleaf_maintenance_report_search_label')}
      placeholder={$t('admin.frameleaf_maintenance_report_search_placeholder')}
      bind:value={searchFilter}
    />
    <span aria-live="polite" class="count">
      {#if filterMeta.isFiltered}
        {$t('admin.frameleaf_maintenance_report_search_count', {
          values: { filtered: filterMeta.filtered, total: filterMeta.total },
        })}
      {/if}
    </span>
  </div>

  <div class="table-wrap">
    <table>
      <thead>
        <tr>
          <th scope="col">{$t('frameleaf_care_list_kind_heading')}</th>
          <th scope="col"><span class="sr-only">{$t('actions')}</span></th>
        </tr>
      </thead>
      <tbody>
        {#each matchingFindings as item (item.id)}
          {@const { id, path, fileKind, ownerName, viewable } = item}
          {@const src = previewUrl(item)}
          {@const kind = fileKind ?? IntegrityReportFileKind.Other}
          <tr>
            <td>
              <div class="media-cell">
                <span class="thumb" class:is-locked={viewable === false} aria-hidden="true">
                  {#if viewable === false}
                    <Icon icon={mdiLockOutline} size="20" />
                  {:else}
                    <Icon icon={fallbackIcon(kind)} size="20" />
                    {#if src}
                      <img {src} alt="" loading="lazy" onerror={hideBroken} />
                    {/if}
                    {#if kind === IntegrityReportFileKind.Video}
                      <span class="play-badge"><Icon icon={mdiPlay} size="12" /></span>
                    {/if}
                  {/if}
                </span>
                <div class="media-meta">
                  <div class="media-title">
                    <Pill tone="off">{$t(KIND_LABEL_KEYS[kind])}</Pill>
                  </div>
                  <code class="raw-path" title={path}>{path}</code>
                </div>
              </div>
            </td>
            <td class="row-actions">
              {#if viewable === false}
                <span class="locked-owner">
                  <Icon icon={mdiLockOutline} size="16" aria-hidden={true} />
                  {ownerName
                    ? $t('frameleaf_care_list_owner_locked', { values: { owner: ownerName } })
                    : $t('frameleaf_care_list_owner_locked_unnamed')}
                </span>
              {:else if supportsFileDownload}
                <a class="button" href={Route.integrityReportFile(id)} aria-label="{$t('download')} {path}">
                  {$t('download')}
                </a>
              {/if}
              <button
                type="button"
                class="button"
                disabled={pendingRowDeletes.has(id)}
                aria-label="{$t('frameleaf_care_fc_remove')} {path}"
                onclick={() => void handleDismissIntegrityReport(id)}
              >
                {$t('frameleaf_care_fc_remove')}
              </button>
              {#if viewable !== false}
                <button
                  type="button"
                  class="button danger"
                  disabled={pendingRowDeletes.has(id)}
                  aria-label="{$t(integrityFindingActionKey(type))} {path}"
                  onclick={() => void handleRemoveIntegrityReportItem(id, type)}
                >
                  {$t(integrityFindingActionKey(type))}
                </button>
              {/if}
            </td>
          </tr>
        {/each}
        {#if matchingFindings.length === 0}
          <tr>
            <td colspan="2" class="empty">
              {filterMeta.isFiltered
                ? $t('admin.frameleaf_maintenance_report_search_empty')
                : $t('admin.frameleaf_maintenance_report_empty')}
            </td>
          </tr>
        {/if}
      </tbody>
    </table>
  </div>

  {#if reportData.nextCursor && !filterMeta.isFiltered}
    <div class="pager">
      <button type="button" class="button" onclick={() => void fetchNextCursorPage()}>{$t('load_more')}</button>
    </div>
  {/if}
</section>

<style>
  .report {
    padding: var(--fl-space-2) 0;
    min-width: 0;
    max-width: 1120px;
  }

  .report-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-4);
    flex-wrap: wrap;
    padding-bottom: var(--fl-space-4);
    margin-bottom: var(--fl-space-4);
    border-bottom: 1px solid var(--fl-border);
  }

  h2 {
    margin: 0 0 var(--fl-space-2);
    font-size: 16px;
    font-weight: 600;
  }

  .summary {
    margin: 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }

  .actions,
  .row-actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-2);
    align-items: center;
  }

  .row-actions {
    justify-content: flex-end;
  }

  .button {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
    text-decoration: none;
  }

  .actions .button {
    min-height: var(--fl-control-height);
  }

  .row-actions .button {
    padding: var(--fl-space-2) var(--fl-space-3);
    font-size: var(--fl-font-small);
  }

  .button.danger {
    color: var(--fl-danger);
  }

  .pictures {
    margin-bottom: var(--fl-space-4);
  }

  .toolbar {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    margin-bottom: var(--fl-space-3);
  }

  .toolbar input {
    flex: 1;
    min-width: 160px;
    background: var(--fl-raised);
    color: var(--fl-text);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    padding: var(--fl-space-2) var(--fl-space-3);
    font: inherit;
  }

  .count {
    flex-shrink: 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }

  .table-wrap {
    overflow-x: auto;
  }

  table {
    width: 100%;
    border-collapse: collapse;
    font-size: var(--fl-font-small);
  }

  th {
    text-align: start;
    color: var(--fl-muted);
    font-weight: 500;
    padding: var(--fl-space-2);
    border-bottom: 1px solid var(--fl-border);
  }

  td {
    padding: var(--fl-space-2);
    border-bottom: 1px solid var(--fl-border);
    vertical-align: middle;
  }

  .media-cell {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    min-width: 0;
  }

  .thumb {
    position: relative;
    flex-shrink: 0;
    display: grid;
    place-items: center;
    width: 52px;
    height: 52px;
    overflow: hidden;
    border-radius: var(--fl-radius-control);
    background: var(--fl-raised);
    color: var(--fl-muted);
  }

  .thumb img {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: cover;
  }

  .play-badge {
    position: absolute;
    right: 4px;
    bottom: 4px;
    display: grid;
    place-items: center;
    width: 20px;
    height: 20px;
    border-radius: var(--fl-radius-pill);
    background: color-mix(in srgb, var(--fl-canvas) 82%, transparent);
    color: var(--fl-text);
  }

  .media-meta {
    display: grid;
    gap: var(--fl-space-1);
    min-width: 0;
  }

  .media-title {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
  }

  .raw-path {
    color: var(--fl-muted);
    font-size: var(--fl-font-micro);
    word-break: break-all;
  }

  .locked-owner {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-1);
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    white-space: nowrap;
  }

  .empty {
    padding: var(--fl-space-4);
    text-align: center;
    color: var(--fl-muted);
  }

  .pager {
    display: flex;
    justify-content: center;
    margin-top: var(--fl-space-3);
  }

  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px; /* fl-tokens-allow: hairline under the 2px step */
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
    border: 0;
  }

  @media (max-width: 620px) {
    .report {
      padding: var(--fl-space-1) 0;
    }
  }
</style>
