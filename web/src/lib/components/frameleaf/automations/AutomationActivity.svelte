<script lang="ts">
  /**
   * The Activity tab of a stored automation (FL-1969): the server's real run log with its filter and
   * manual retry, and runs on the whole library (always confirmed first). The behaviour of the old designer's History tab and library runs, with each step named by
   * its title.
   */
  import { headingName } from '$lib/components/frameleaf/settings/kit/heading-name';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import { automationHasPin, libraryRunConfirmation } from '$lib/frameleaf/automations';
  import { confirmFrameleaf } from '$lib/frameleaf/confirm';
  import { formatDateTime, formatLuxon } from '$lib/frameleaf/date-format';
  import { draftFromWorkflow, findMethod } from '$lib/frameleaf/workflows';
  import { pluginManager } from '$lib/managers/plugin-manager.svelte';
  import { Route } from '$lib/route';
  import { locale } from '$lib/stores/preferences.store';
  import { getAssetMediaUrl } from '$lib/utils';
  import { getServerErrorMessage } from '$lib/utils/handle-error';
  import {
    AssetMediaSize,
    cancelWorkflowBatch,
    getWorkflowBatches,
    getWorkflowCapabilities,
    getWorkflowLogs,
    retryWorkflowRun,
    runWorkflow,
    WorkflowResult,
    WorkflowRunErrorCode,
    type WorkflowBatchResponseDto,
    type WorkflowCapabilitiesDto,
    type WorkflowLogEntryDto,
    type WorkflowResponseDto,
  } from '@frameleaf/sdk';
  import { DateTime } from 'luxon';
  import { onMount } from 'svelte';
  import { t } from '$lib/frameleaf/american';
  import { type Translations } from 'svelte-i18n';

  let { workflow, dirty = false }: { workflow: WorkflowResponseDto; dirty?: boolean } = $props();

  const LOG_PAGE = 50;
  let logs = $state<WorkflowLogEntryDto[]>([]);
  let logFilter = $state<WorkflowResult | ''>('');
  let logsLoading = $state(false);
  let logsMore = $state(false);
  let notice = $state('');
  let error = $state('');
  let capabilities = $state<WorkflowCapabilitiesDto | null>(null);
  let batches = $state<WorkflowBatchResponseDto[]>([]);
  let busy = $state(false);
  let mounted = true;

  /** Only the newest request fills the list: a filter chosen while a page loads replaces that page. */
  let logsRequest = 0;
  const loadLogs = async (reset: boolean) => {
    if (!workflow.logging || (logsLoading && !reset)) {
      return;
    }
    const request = ++logsRequest;
    logsLoading = true;
    try {
      const before = reset ? undefined : logs.at(-1)?.at;
      const page = await getWorkflowLogs({ id: workflow.id, limit: LOG_PAGE, before, result: logFilter || undefined });
      if (request !== logsRequest || !mounted) {
        return;
      }
      logs = reset ? page : [...logs, ...page];
      logsMore = page.length === LOG_PAGE;
    } catch (error_) {
      if (request === logsRequest && mounted) {
        error = getServerErrorMessage(error_) ?? $t('errors.something_went_wrong');
      }
    } finally {
      if (request === logsRequest) {
        logsLoading = false;
      }
    }
  };

  /** FL-2119: while a run on the library goes on, the page follows it, and reads the log again when it ends. */
  const FOLLOW_MS = 2000;
  let follow: ReturnType<typeof setTimeout> | undefined;
  const isGoing = ({ status }: WorkflowBatchResponseDto) => status === 'pending' || status === 'running';
  /** The newest read wins, and a run that ended since the last one, however fast, is in the log by now. */
  let batchesRequest = 0;
  let batchesRead = false;
  const loadBatches = async () => {
    clearTimeout(follow);
    const request = ++batchesRequest;
    try {
      const list = (await getWorkflowBatches({ id: workflow.id })) ?? [];
      if (!mounted || request !== batchesRequest) {
        return;
      }
      const ended = new Set(batches.filter((batch) => !isGoing(batch)).map(({ id }) => id));
      const news = batchesRead && list.some((batch) => !isGoing(batch) && !ended.has(batch.id));
      batches = list;
      batchesRead = true;
      if (news) {
        void loadLogs(true);
      }
    } finally {
      if (mounted && request === batchesRequest && batches.some((batch) => isGoing(batch))) {
        // a read that fails is simply tried again
        follow = setTimeout(() => void loadBatches().catch(() => {}), FOLLOW_MS);
      }
    }
  };
  const perform = async (operation: () => Promise<unknown>) => {
    busy = true;
    error = '';
    try {
      await operation();
      await loadBatches();
    } catch (error_) {
      error = getServerErrorMessage(error_) ?? $t('errors.something_went_wrong');
    } finally {
      busy = false;
    }
  };

  onMount(() => {
    void loadLogs(true);
    void (async () => {
      try {
        const value = await getWorkflowCapabilities();
        if (mounted && value) {
          capabilities = value;
          await perform(async () => {});
        }
      } catch {
        // without the settings there are no library runs to list
      }
    })();
    return () => {
      mounted = false;
      clearTimeout(follow);
    };
  });

  /** Running an automation on the whole library is always confirmed first (FL-1970). */
  let asking = false;
  const runNow = async () => {
    // a second click while the question is open asks nothing more
    if (asking) {
      return;
    }
    asking = true;
    try {
      const draft = draftFromWorkflow(workflow);
      if (
        !(await automationHasPin(draft, pluginManager.methods)) ||
        !(await confirmFrameleaf(libraryRunConfirmation(draft, pluginManager.methods, $t)))
      ) {
        return;
      }
      await perform(() => runWorkflow({ id: workflow.id }));
    } finally {
      asking = false;
    }
  };

  const retry = async (entry: WorkflowLogEntryDto) => {
    try {
      await retryWorkflowRun({ id: workflow.id, runId: entry.runId });
      notice = $t('automation_activity_retry_queued');
    } catch (error_) {
      error = getServerErrorMessage(error_) ?? $t('errors.something_went_wrong');
    }
  };

  const attemptLabel = (attempt: number) =>
    attempt === 0
      ? $t('automation_activity_attempt_first')
      : attempt === 1
        ? $t('automation_activity_attempt_retry')
        : $t('automation_activity_attempt_manual', { values: { number: attempt } });

  /** A step is named by its title; one whose method is gone is named in plain words, never by its key. */
  const stepTitle = (method: string) =>
    findMethod(pluginManager.methods, method)?.title ?? $t('automation_action_unavailable');

  // FL-1975: each path of the tree, named for Activity; an unnamed one by its place
  type TreePath = { id: string; name?: string | null; source?: unknown; steps?: unknown[] };
  const pathNames = $derived.by(() => {
    const names = new Map<string, string>();
    const walk = (nodes: unknown[]) => {
      for (const node of nodes as Array<{ kind?: string; paths?: TreePath[] }>) {
        for (const [index, path] of (node.kind ? (node.paths ?? []) : []).entries()) {
          const otherwise = index === (node.paths?.length ?? 0) - 1 && !path.source;
          names.set(
            path.id,
            path.name ??
              (otherwise
                ? $t('automation_path_otherwise')
                : $t('automation_path_number', { values: { number: index + 1 } })),
          );
          walk(path.steps ?? []);
        }
      }
    };
    walk(workflow.tree ?? []);
    return names;
  });
  const pathLabel = (entry: WorkflowLogEntryDto) =>
    entry.path?.map(({ pathId }) => (pathId && pathNames.get(pathId)) || $t('automation_path_none')).join(' › ');

  const resultLabel = (entry: WorkflowLogEntryDto) => {
    if (entry.errorCode === WorkflowRunErrorCode.Unsupported) {
      return $t('automation_activity_not_run');
    }
    const label = {
      [WorkflowResult.Completed]: $t('automation_activity_result_completed'),
      [WorkflowResult.Halted]: $t('automation_activity_result_halted'),
      [WorkflowResult.Error]: $t('automation_activity_result_error'),
    }[entry.result];
    return entry.lastStep
      ? $t('automation_activity_result_at', { values: { result: label, step: stepTitle(entry.lastStep.method) } })
      : label;
  };
</script>

<div class="activity">
  <h2>{$headingName($t('automation_activity_title'))}</h2>
  <p class="muted">{$t('automation_activity_help')}</p>

  {#if capabilities}
    <section class="batches" aria-label={$t('automation_activity_batches')}>
      <h3>{$headingName($t('automation_activity_batches'))}</h3>
      <!-- FL-1970: an automation that is off runs once, and stays off -->
      <p class="muted">
        {workflow.enabled ? $t('automation_activity_run_now_help') : $t('automation_activity_run_once_help')}
      </p>
      {#if dirty}<p class="muted">{$t('automation_activity_save_before_run')}</p>{/if}
      <div class="row">
        <Button disabled={busy || dirty || workflow.issues.length > 0} onclick={() => void runNow()}
          >{workflow.enabled ? $t('automation_activity_run_now') : $t('automation_run_once')}</Button
        >
        <Button disabled={busy} onclick={() => void perform(async () => {})}>{$t('refresh')}</Button>
      </div>
      <ul aria-busy={busy}>
        {#each batches as batch (batch.id)}
          <li>
            <!-- only the run's state is announced, not its counts as they change -->
            <span aria-live="polite"
              >{formatDateTime(
                new Date(batch.createdAt),
                {
                  year: 'numeric',
                  month: 'numeric',
                  day: 'numeric',
                  hour: 'numeric',
                  minute: 'numeric',
                  second: 'numeric',
                },
                $locale,
              )} · {$t(`automation_activity_batch_${batch.status}` as Translations)}</span
            >
            <p class="muted">
              {$t('automation_activity_batch_progress', {
                values: {
                  total: batch.total,
                  completed: batch.completed,
                  skipped: batch.skipped,
                  failed: batch.failed,
                },
              })}
            </p>
            {#if batch.error}<p class="muted">{batch.error}</p>{/if}
            {#if batch.status === 'pending' || batch.status === 'running'}
              <Button
                disabled={busy}
                onclick={() => void perform(() => cancelWorkflowBatch({ id: workflow.id, batchId: batch.id }))}
                >{$t('cancel')}</Button
              >
            {/if}
          </li>
        {/each}
      </ul>
    </section>
  {/if}

  {#if error}<p role="alert" class="problem">{error}</p>{/if}
  {#if notice}<p role="status">{notice}</p>{/if}

  {#if !workflow.logging}
    <p class="muted">{$t('automation_activity_off')}</p>
  {:else}
    <label class="field">
      {$t('automation_activity_filter_label')}
      <select bind:value={logFilter} onchange={() => void loadLogs(true)}>
        <option value="">{$t('automation_activity_filter_all')}</option>
        <option value={WorkflowResult.Completed}>{$t('automation_activity_result_completed')}</option>
        <option value={WorkflowResult.Halted}>{$t('automation_activity_result_halted')}</option>
        <option value={WorkflowResult.Error}>{$t('automation_activity_result_error')}</option>
      </select>
    </label>
    {#if logs.length === 0 && !logsLoading}
      <p class="muted">{$t('automation_activity_empty')}</p>
    {:else}
      <table>
        <tbody>
          {#each logs as entry (entry.id)}
            <tr>
              <td>
                {formatLuxon(DateTime.fromISO(entry.at), DateTime.DATETIME_MED)}
                <small>{attemptLabel(entry.attempt)}</small>
              </td>
              <td>
                <strong>{resultLabel(entry)}</strong>
                {#if entry.path?.length}<small
                    >{$t('automation_activity_path', { values: { path: pathLabel(entry) } })}</small
                  >{/if}
                {#if entry.error}<small class="problem">{entry.error}</small>{/if}
              </td>
              <td>
                <div class="row">
                  {#if entry.triggerDataId}
                    <a
                      class="photo"
                      href={Route.viewAsset({ id: entry.triggerDataId })}
                      aria-label={$t('automation_activity_open_photo')}
                    >
                      <img
                        src={getAssetMediaUrl({ id: entry.triggerDataId, size: AssetMediaSize.Thumbnail })}
                        alt=""
                        loading="lazy"
                      />
                    </a>
                  {/if}
                  {#if entry.errorCode === WorkflowRunErrorCode.StepFailed && entry.triggerDataId && workflow.enabled}
                    <Button onclick={() => void retry(entry)}>{$t('automation_activity_retry')}</Button>
                  {/if}
                </div>
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
      {#if logsMore}
        <div>
          <Button disabled={logsLoading} onclick={() => void loadLogs(false)}
            >{$t('automation_activity_load_more')}</Button
          >
        </div>
      {/if}
    {/if}
  {/if}
</div>

<style>
  .activity {
    display: grid;
    gap: var(--fl-space-6);
    align-content: start;
  }
  h2,
  h3,
  p {
    margin: 0;
  }
  h2 {
    font-size: var(--fl-font-headline);
  }
  h3 {
    font-size: var(--fl-font-size);
  }
  .muted {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .problem {
    color: var(--fl-danger);
  }
  .batches {
    display: grid;
    gap: var(--fl-space-3);
    padding: var(--fl-space-4) var(--fl-space-5);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
    background: var(--fl-panel);
  }
  .batches ul {
    display: grid;
    gap: var(--fl-space-3);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-2);
  }
  .field {
    display: grid;
    gap: var(--fl-space-2);
    max-width: 320px;
    font-size: var(--fl-font-small);
  }
  select {
    min-height: var(--fl-control-target);
    padding: 0 var(--fl-space-3);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    background: var(--fl-canvas);
    color: var(--fl-text);
    font: inherit;
  }
  table {
    width: 100%;
    border-collapse: collapse;
    font-size: var(--fl-font-small);
  }
  td {
    padding: var(--fl-space-3) var(--fl-space-2);
    border-bottom: 1px solid var(--fl-border);
    text-align: start;
    vertical-align: top;
  }
  td small {
    display: block;
  }
  .photo,
  .photo img {
    display: block;
    border-radius: 8px;
  }
  .photo img {
    width: 40px;
    height: 40px;
    object-fit: cover;
    background: var(--fl-raised);
  }
  select:focus-visible,
  .photo:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
  /* on a phone the date sits above what happened, instead of squeezing into a narrow column */
  @media (max-width: 640px) {
    table,
    tbody {
      display: block;
    }
    tr {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      gap: var(--fl-space-2) var(--fl-space-3);
      padding: var(--fl-space-3) 0;
      border-bottom: 1px solid var(--fl-border);
    }
    td {
      padding: 0;
      border-bottom: 0;
    }
    td:first-child {
      grid-column: 1 / -1;
    }
  }
</style>
