<script lang="ts">
  /**
   * Confirmation for one Frameleaf Cloud restoration or Smooth motion job (FL-162; prototype
   * CloudJobDialog.jsx and cloud-job.css): the model on its slider, the server's estimate as a p50–p90
   * range with how it is billed (metered GPU time × rate + a start fee per worker, never a fixed
   * price), and the amount held from AI credit. There is one confirmation per job: the terms were agreed
   * when Cloud was set up, so what leaves this server is said here as a plain line. A refusal replaces
   * the submit button and opens the set-up sheet, and the job is estimated again when that is done.
   * Routed GPU pricing changes require a separate approval. Once confirmed, the dialog
   * follows the same durable job Activity shows, so the two always agree; closing it leaves the job
   * running.
   *
   * FL-1082: `fixedPrice` is work sold at a set price per result (Create's Animate and Restyle) instead of by
   * processing time: no model, no range and no hold. The estimate's `perResult` is the price, it is taken from the
   * AI Wallet when the result is ready, and the button carries it. Once confirmed the dialog closes and hands the
   * job to its caller, which follows it itself. The metered path is unchanged.
   *
   * An estimate is sealed for a short while. When it lapses, the model is withdrawn, or the terms
   * change before the job is confirmed, the dialog estimates again and asks for a fresh confirmation.
   */
  import './cloud-job.css';
  import { formatTime } from '$lib/frameleaf/date-format';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import CloudGpuUpgrade from '$lib/components/frameleaf/cloud/CloudGpuUpgrade.svelte';
  import CloudMlModelSlider from '$lib/components/frameleaf/cloud/CloudMlModelSlider.svelte';
  import { activityCloudJob, mediaOperationStage } from '$lib/frameleaf/activity';
  import { activitySession } from '$lib/frameleaf/activity-session.svelte';
  import {
    billingValues,
    upscaleFact,
    cloudCostFacts,
    cloudJobLimitReason,
    cloudJobNeedsSetUp,
    cloudJobRefusal,
    cloudJobRequestReason,
    estimateLive,
    estimateRange,
    isEndedStage,
    preparingRetryMs,
    runHeadKey,
  } from '$lib/frameleaf/cloud-jobs';
  import { pausedRefusalMessage } from '$lib/frameleaf/cloud-paused';
  import { formatUsd } from '$lib/frameleaf/cloud-ml';
  import { handleError } from '$lib/utils/handle-error';
  import {
    CloudMlJobPurpose,
    CloudMlJobStage,
    createCloudMlJob,
    estimateCloudMlJob,
    isHttpError,
    type CloudMlJobEstimateRequestDto,
    type CloudMlJobEstimateResponseDto,
    type CloudMlJobPerResultDto,
    type CloudMlJobResponseDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiAlertCircleOutline, mdiCloudOutline, mdiCloudUploadOutline, mdiPlusCircleOutline } from '@mdi/js';
  import { onDestroy, untrack } from 'svelte';
  import { locale } from 'svelte-i18n';
  import { t } from '$lib/frameleaf/american';
  import { getCloudManager } from '$lib/managers/get-cloud-manager.svelte';

  type Props = {
    open?: boolean;
    title: string;
    /** What to estimate; the model is chosen here. */
    request?: Omit<CloudMlJobEstimateRequestDto, 'modelSku'>;
    /** Prices work that has its own estimate endpoint (Studio captions, FL-1304), in place of `request`. */
    estimateWith?: (modelSku: string | null) => Promise<CloudMlJobEstimateResponseDto>;
    /** What the work is called in the summary line, when `request` doesn't say. */
    workName?: string;
    /** A short description of the work ("Preview · centre of the frame"). */
    summary?: string;
    /** The catalogue model the slider it was opened from named; left out, the chosen or recommended one. */
    initialModelSku?: string | null;
    canSubmit?: () => boolean;
    onSubmitted?: (job: CloudMlJobResponseDto) => void;
    /** The dialog closed with nothing sent. */
    onDismissed?: () => void;
    /**
     * FL-945: a dialog removed without a job (its page or editor closed) counts as dismissed, once nothing it sent is
     * still on its way. Off by default, so callers that only expect a dismissal from the person keep that.
     */
    dismissOnDestroy?: boolean;
    /**
     * FL-1429: this job is one of several (Studio captions for selected clips). The list shows each
     * one's estimate or what became of it; this job is still confirmed on its own.
     */
    steps?: Array<{ label: string; value: string; current: boolean }>;
    /** Moves on to the next job of the batch, sending nothing for this one. */
    onSkip?: () => void;
    /** What Cancel says when it ends a batch ("Stop here"). */
    cancelLabel?: string;
    /**
     * FL-1082: a set price per result in place of the metered estimate (Animate, Restyle). The figures are the
     * estimate's `perResult`; the caller supplies the words around them.
     */
    fixedPrice?: FixedPrice;
  };

  export type FixedPrice = {
    /** The price's note under it ("Sample price. One 5 second clip."), from the server's price. */
    priceNote: (perResult: CloudMlJobPerResultDto) => string;
    /** The confirm button, carrying the price ("Make the clip · $0.40"). */
    payLabel: (amount: string) => string;
    /** What leaves this server, and when it is paid for. */
    note: string;
  };

  let {
    open = $bindable(false),
    title,
    request,
    estimateWith,
    workName,
    summary = '',
    initialModelSku = null,
    canSubmit,
    onSubmitted,
    onDismissed,
    dismissOnDestroy = false,
    steps,
    onSkip,
    cancelLabel,
    fixedPrice,
  }: Props = $props();

  let estimate = $state<CloudMlJobEstimateResponseDto | null>(null);
  let modelSku = $state<string | null>(null);
  let estimating = $state(false);
  let estimateError = $state(false);
  /** FL-2353: the estimate was refused for want of Frameleaf Cloud (not linked, off, no consent): set it up. */
  let needsSetUp = $state(false);
  /** FL-2357: why the server could not take the request (400), shown under the error. */
  let errorReason = $state<string | null>(null);
  /**
   * FC-62: Frameleaf Cloud paused new jobs in this region, or (FL-2419) the job is over the model's limits; its own
   * message is shown in place of the error, with nothing to try again.
   */
  let pausedMessage = $state<string | null>(null);
  let submitting = $state(false);
  let notice = $state('');
  /** FL-1082: the server refused this work outright (403); only Close is offered, never another try. */
  let forbidden = $state<string | null>(null);
  let job = $state<CloudMlJobResponseDto | null>(null);
  /** A whole video is being prepared for its estimate on the server; the dialog asks again shortly. */
  let preparing = $state(false);
  let stopWatching: (() => void) | undefined;
  let destroyed = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  /** Only the latest estimate request may answer: a slower earlier one never overwrites it. */
  let estimateTurn = 0;

  const runEstimate = async (sku: string | null) => {
    const turn = ++estimateTurn;
    clearTimeout(retryTimer);
    estimating = true;
    estimateError = false;
    needsSetUp = false;
    errorReason = null;
    pausedMessage = null;
    try {
      const next = estimateWith
        ? await estimateWith(sku)
        : await estimateCloudMlJob({
            cloudMlJobEstimateRequestDto: {
              ...(request as CloudMlJobEstimateRequestDto),
              ...(sku && { modelSku: sku }),
            },
          });
      if (turn !== estimateTurn) {
        return;
      }
      estimate = next;
      modelSku = next.model.sku;
      preparing = false;
    } catch (error) {
      if (turn !== estimateTurn) {
        return;
      }
      estimate = null;
      if (cloudJobRefusal(error) === 'preparing') {
        // not an error: the estimate follows once the video is ready
        preparing = true;
        retryTimer = setTimeout(() => {
          if (open && turn === estimateTurn) {
            void runEstimate(sku);
          }
        }, preparingRetryMs(error));
        return;
      }
      preparing = false;
      estimateError = true;
      needsSetUp = cloudJobNeedsSetUp(error);
      errorReason = cloudJobRequestReason(error);
      pausedMessage = pausedRefusalMessage(error) ?? cloudJobLimitReason(error);
      if (!pausedMessage) {
        handleError(error, $t('frameleaf_cloud_job_estimate_error'));
      }
    } finally {
      if (turn === estimateTurn) {
        estimating = false;
      }
    }
  };

  /** Forget the previous opening: its estimate, its consent and the job it followed. */
  const reset = () => {
    estimateTurn++;
    clearTimeout(retryTimer);
    stopWatching?.();
    stopWatching = undefined;
    forbidden = null;
    job = null;
    estimate = null;
    modelSku = null;
    notice = '';
    preparing = false;
    estimateError = false;
    needsSetUp = false;
    errorReason = null;
    estimating = false;
  };

  // Every opening starts afresh, from a new estimate on the recommended model; closing stops asking.
  let wasOpen = false;
  $effect(() => {
    const isOpen = open;
    untrack(() => {
      if (isOpen && !wasOpen) {
        reset();
        void runEstimate(initialModelSku);
      } else if (!isOpen && wasOpen) {
        estimateTurn++;
        clearTimeout(retryTimer);
        // A confirmation still on its way may yet become a job; `submit` settles it.
        if (!job && !submitting) {
          onDismissed?.();
        }
      }
      wasOpen = isOpen;
    });
  });

  const chooseModel = (sku: string) => {
    if (sku === modelSku) {
      return;
    }
    modelSku = sku;
    notice = '';
    void runEstimate(sku);
  };

  const submit = async () => {
    if (!estimate || estimate.refusal || !estimate.permission.canConfirm || submitting || canSubmit?.() === false) {
      return;
    }
    if (!estimateLive(estimate)) {
      notice = $t('frameleaf_cloud_job_estimate_expired');
      await runEstimate(modelSku);
      return;
    }
    submitting = true;
    try {
      job = await createCloudMlJob({
        cloudMlJobCreateDto: {
          estimateId: estimate.estimateId,
          consentVersion: estimate.consent.version,
          acknowledgeDataLeaves: true,
          // FL-1082: Create's choices are echoed with the confirmation
          ...(request?.create && { create: request.create }),
        },
      });
      if (fixedPrice) {
        // a set-price job is followed by the screen that asked for it; the confirmation is done
        onSubmitted?.(job);
        open = false;
        return;
      }
      // watching reads the job list at once and then keeps it current, as Activity does
      if (!destroyed) {
        stopWatching = activitySession.watch();
      }
      onSubmitted?.(job);
    } catch (error) {
      switch (cloudJobRefusal(error)) {
        case 'model': {
          notice = $t('frameleaf_cloud_job_model_mismatch');
          await runEstimate(null);
          break;
        }
        case 'estimate': {
          notice = $t('frameleaf_cloud_job_estimate_expired');
          await runEstimate(modelSku);
          break;
        }
        case 'paused': {
          notice = pausedRefusalMessage(error) ?? '';
          break;
        }
        default: {
          if (isHttpError(error) && error.status === 403) {
            forbidden = (error.data as { message?: unknown } | undefined)?.message?.toString() ?? '';
            break;
          }
          if (isHttpError(error) && error.status === 402) {
            // short of credit since the estimate: priced again, it offers Add credit
            await runEstimate(modelSku);
            break;
          }
          handleError(error, $t('frameleaf_cloud_job_submit_error'));
        }
      }
    } finally {
      submitting = false;
      if ((!open || (destroyed && dismissOnDestroy)) && !job) {
        onDismissed?.();
      }
    }
  };

  onDestroy(() => {
    destroyed = true;
    estimateTurn++;
    clearTimeout(retryTimer);
    stopWatching?.();
    // a confirmation still on its way settles in `submit`
    if (dismissOnDestroy && wasOpen && !job && !submitting) {
      onDismissed?.();
    }
  });

  /* The running job, as Activity has it ---------------------------------- */
  const operation = $derived(
    job ? (activitySession.operations.find((candidate) => candidate.id === job?.operationId) ?? null) : null,
  );
  const stage = $derived(operation ? mediaOperationStage(operation) : 'queued');
  const cloud = $derived(operation?.cloudJob ? activityCloudJob(operation.cloudJob) : null);
  const ended = $derived(isEndedStage(stage));
  const measured = $derived(
    (stage === 'running' || stage === 'paused') && !!operation && Number(operation.totalUnits ?? 0) > 0,
  );
  const progress = $derived(
    stage === 'done' ? 100 : measured && operation ? Math.max(0, Math.min(100, Math.round(operation.progress))) : null,
  );

  const workLabel = $derived(
    workName ??
      (request?.purpose === CloudMlJobPurpose.SmoothMotion
        ? $t('frameleaf_cloud_job_work_smooth_motion')
        : $t('frameleaf_cloud_job_work_restoration')),
  );
  const upscale = $derived(estimate ? upscaleFact(estimate) : null);
  const expiresAt = $derived(
    estimate ? formatTime(new Date(estimate.expiresAt), { timeStyle: 'short' }, $locale ?? 'default') : '',
  );

  const close = () => {
    open = false;
  };

  /* FL-1082: a set price per result ----------------------------------------- */
  const fixedTotal = $derived(estimate ? (estimate.perResult?.totalUsd ?? estimate.p50Usd) : 0);
  const creditShort = $derived(estimate?.refusal?.code === 'insufficient-credits');
  const shortBy = $derived(estimate ? Math.max(0, Math.round((fixedTotal - estimate.availableUsd) * 100) / 100) : 0);
</script>

<Dialog {title} closeLabel={$t('close')} bind:open>
  <div class="fcj">
    {#if steps && !job}
      <ol class="fcj-batch">
        {#each steps as step, index (index)}
          <li class:is-current={step.current} aria-current={step.current ? 'step' : undefined}>
            <span>{step.label}</span>
            <span>{step.value}</span>
          </li>
        {/each}
      </ol>
    {/if}
    <p class="fcj-summary">
      <Icon icon={mdiCloudOutline} size="16" aria-hidden={true} />
      <span>{[workLabel, summary].filter(Boolean).join(' · ')}</span>
    </p>

    {#if !job}
      {#if notice}
        <p class="fcj-note" role="status">{notice}</p>
      {/if}
      {#if forbidden !== null}
        <p class="fcj-refusal" role="alert" data-testid="cloud-job-forbidden">
          <Icon icon={mdiAlertCircleOutline} size="16" aria-hidden={true} />
          <span>{forbidden || $t('frameleaf_cloud_job_forbidden')}</span>
        </p>
      {/if}
      {#if fixedPrice}
        {#if estimating && !estimate}
          <p class="fcj-note" aria-busy="true">{$t('frameleaf_cloud_job_estimating')}</p>
        {:else if estimateError && !estimate}
          <p class="fcj-refusal" role="alert">
            <Icon icon={mdiAlertCircleOutline} size="16" aria-hidden={true} />
            <span>{pausedMessage ?? $t('frameleaf_cloud_job_estimate_error')}</span>
          </p>
          {#if errorReason && !pausedMessage}
            <p class="fcj-note" data-testid="cloud-job-error-reason">{errorReason}</p>
          {/if}
        {:else if estimate}
          <dl class="fcj-facts" aria-busy={estimating} data-testid="cloud-job-fixed-price">
            <dt>{$t('frameleaf_cloud_job_fixed_price')}</dt>
            <dd>
              <strong>{formatUsd(fixedTotal)}</strong>
              {#if estimate.perResult}<small>{fixedPrice.priceNote(estimate.perResult)}</small>{/if}
            </dd>
            <dt>{$t('frameleaf_cloud_job_fixed_paid_from')}</dt>
            <dd>
              <strong>{$t('frameleaf_cloud_job_fixed_wallet')}</strong>
              <small>{$t('frameleaf_cloud_job_fixed_paid_when')}</small>
            </dd>
            <dt>{$t('frameleaf_cloud_job_fixed_balance')}</dt>
            <dd class:fcj-short={creditShort}>
              {formatUsd(estimate.availableUsd, 2)}
              {#if creditShort}
                <small>{$t('frameleaf_cloud_job_fixed_short', { values: { amount: formatUsd(shortBy, 2) } })}</small>
              {:else if !estimate.refusal}
                <small
                  >{$t('frameleaf_cloud_job_fixed_left', {
                    values: { amount: formatUsd(Math.max(0, estimate.availableUsd - fixedTotal), 2) },
                  })}</small
                >
              {/if}
            </dd>
          </dl>
          {#if !estimate.permission.canConfirm}
            <p class="fcj-refusal" role="alert">
              <Icon icon={mdiAlertCircleOutline} size="16" aria-hidden={true} />
              <span>
                {estimate.permission.reason === 'monthly-cap'
                  ? $t('frameleaf_cloud_job_monthly_cap', {
                      values: {
                        cap: formatUsd(estimate.permission.monthlyCapUsd),
                        spent: formatUsd(estimate.permission.spentThisMonthUsd),
                      },
                    })
                  : $t('frameleaf_cloud_job_not_allowed')}
              </span>
            </p>
          {:else if estimate.refusal}
            <p class="fcj-refusal" role="alert">
              <Icon icon={mdiAlertCircleOutline} size="16" aria-hidden={true} />
              <span>
                {creditShort
                  ? $t('frameleaf_cloud_job_fixed_short_refusal', { values: { amount: formatUsd(shortBy, 2) } })
                  : $t('frameleaf_cloud_job_fixed_refusal', { values: { message: estimate.refusal.message } })}
              </span>
            </p>
          {/if}
          <p class="fcj-fixed-note">{fixedPrice.note}</p>
        {/if}
      {:else if estimate && estimate.models.length > 1}
        <CloudMlModelSlider
          models={estimate.models}
          value={modelSku}
          label={$t('frameleaf_cloud_job_model_label')}
          disabled={estimating || submitting}
          onChange={chooseModel}
        />
      {/if}

      {#if fixedPrice}
        <!-- the set price is above -->
      {:else if preparing && !estimate}
        <p class="fcj-note" role="status" aria-busy="true">{$t('frameleaf_cloud_job_preparing')}</p>
      {:else if estimating && !estimate}
        <p class="fcj-note" aria-busy="true">{$t('frameleaf_cloud_job_estimating')}</p>
      {:else if estimateError && !estimate}
        <p class="fcj-refusal" role="alert">
          <Icon icon={mdiAlertCircleOutline} size="16" aria-hidden={true} />
          <span>{pausedMessage ?? $t('frameleaf_cloud_job_estimate_error')}</span>
        </p>
        {#if errorReason && !pausedMessage}
          <p class="fcj-note" data-testid="cloud-job-error-reason">{errorReason}</p>
        {/if}
      {:else if estimate}
        <dl class="fcj-facts" aria-busy={estimating}>
          {#if estimate.models.length <= 1}
            <!-- one model on offer (a full render runs the model its preview was reviewed with) -->
            <dt>{$t('frameleaf_cloud_job_fact_model')}</dt>
            <dd>
              {estimate.model.label}
              {#if request?.stage === CloudMlJobStage.Full}
                <small>{$t('frameleaf_cloud_job_fact_model_help')}</small>
              {/if}
            </dd>
          {/if}
          {#if upscale}
            <!-- FC-46: the 64 MP output cap may lower a photo's factor; shown before confirming, since it is what is paid for -->
            <dt>{$t('frameleaf_cloud_job_fact_upscale')}</dt>
            <dd class:fcj-lowered={!!upscale.helpKey} data-testid="cloud-job-upscale">
              {$t(upscale.valueKey, { values: upscale.values })}
              {#if upscale.helpKey}
                <small role="note">{$t(upscale.helpKey, { values: upscale.values })}</small>
              {/if}
            </dd>
          {/if}
          {#if estimate.versionSize}
            <!-- FL-2419: the finished version's size, a preview's too; a smaller one is said before confirming -->
            {@const size = estimate.versionSize}
            <dt>{$t('frameleaf_restoration_estimate_output')}</dt>
            <dd class:fcj-lowered={size.smaller} data-testid="cloud-job-version-size">
              {$t('frameleaf_restoration_output_dimensions', { values: { width: size.width, height: size.height } })}
              {#if size.smaller}
                <small role="note"
                  >{$t('frameleaf_restoration_output_smaller', {
                    values: { width: size.sourceWidth, height: size.sourceHeight },
                  })}</small
                >
              {/if}
            </dd>
          {/if}
          <dt>{$t('frameleaf_cloud_job_fact_estimate')}</dt>
          <dd>
            <strong>{estimateRange(estimate.p50Usd, estimate.p90Usd)}</strong>
            <small>{$t('frameleaf_cloud_job_fact_estimate_help')}</small>
          </dd>
          <dt>{$t('frameleaf_cloud_job_fact_billed')}</dt>
          <dd>
            {$t('frameleaf_cloud_job_billing', { values: billingValues(estimate) })}
            <small>
              {estimate.model.gpu}{estimate.plannedWorkers > 1
                ? ` · ${$t('frameleaf_cloud_job_billing_workers', { values: { workers: estimate.plannedWorkers } })}`
                : ''}
            </small>
          </dd>
          <dt>{$t('frameleaf_cloud_job_fact_per_unit', { values: { unit: estimate.perUnit.unit } })}</dt>
          <dd>
            {$t('frameleaf_cloud_job_per_unit', {
              values: {
                range: estimateRange(estimate.perUnit.p50Usd, estimate.perUnit.p90Usd),
                unit: estimate.perUnit.unit,
              },
            })}
            <small>{$t('frameleaf_cloud_job_per_unit_help')}</small>
          </dd>
          <dt>{$t('frameleaf_cloud_job_fact_held')}</dt>
          <dd>
            {formatUsd(estimate.holdUsd)}
            <small>{$t('frameleaf_cloud_job_fact_held_help')}</small>
          </dd>
          {#if estimate.approvedMaximumUsd !== undefined}
            <dt>{$t('frameleaf_cloud_job_authorized_maximum')}</dt>
            <dd>
              {formatUsd(estimate.approvedMaximumUsd)}<small>{$t('frameleaf_cloud_job_authorized_maximum_help')}</small>
            </dd>
          {/if}
          <dt>{$t('frameleaf_cloud_job_fact_available')}</dt>
          <dd class:fcj-short={estimate.refusal?.code === 'insufficient-credits'}>
            {formatUsd(estimate.availableUsd)}
          </dd>
        </dl>
        <p class="fcj-note">{$t('frameleaf_cloud_job_expires', { values: { time: expiresAt } })}</p>

        {#if !estimate.permission.canConfirm}
          <!-- FL-162 owner decision: only administrators and people they allow may spend the AI Wallet -->
          <p class="fcj-refusal" role="alert">
            <Icon icon={mdiAlertCircleOutline} size="16" aria-hidden={true} />
            <span>
              {estimate.permission.reason === 'monthly-cap'
                ? $t('frameleaf_cloud_job_monthly_cap', {
                    values: {
                      cap: formatUsd(estimate.permission.monthlyCapUsd),
                      spent: formatUsd(estimate.permission.spentThisMonthUsd),
                    },
                  })
                : $t('frameleaf_cloud_job_not_allowed')}
            </span>
          </p>
        {:else if estimate.refusal}
          <p class="fcj-refusal" role="alert">
            <Icon icon={mdiAlertCircleOutline} size="16" aria-hidden={true} />
            <span>{$t('frameleaf_cloud_job_refusal', { values: { message: estimate.refusal.message } })}</span>
          </p>
        {:else}
          <p class="fcj-note">{$t('frameleaf_cloud_job_disclosure')}</p>
        {/if}
      {/if}
      {#if !fixedPrice}
        <p class="fcj-note">
          {$t(
            estimate?.approvedMaximumUsd !== undefined
              ? 'frameleaf_cloud_job_never_fallback'
              : 'frameleaf_cloud_job_legacy_price_tolerance',
          )}
        </p>
      {/if}
    {:else}
      <div class="fcj-run" aria-live="polite">
        <div class="fcj-run-head">
          <strong>{$t(runHeadKey(stage))}</strong>
          {#if cloud}<span>{cloud.model}</span>{/if}
        </div>
        {#if progress === null}
          {#if !ended}
            <div
              class="fcj-progress is-indeterminate"
              role="progressbar"
              aria-label={$t('frameleaf_cloud_job_progress')}
            >
              <span></span>
            </div>
          {/if}
        {:else}
          <div
            class="fcj-progress"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={progress}
            aria-label={$t('frameleaf_cloud_job_progress')}
          >
            <span style:width="{progress}%"></span>
          </div>
        {/if}
        {#if operation?.error && stage === 'failed'}
          <p class="fcj-note">{operation.error}</p>
        {/if}
        {#if cloud && stage === 'starting'}
          <p class="fcj-note">
            {$t('frameleaf_activity_cloud_start_note', { values: { workers: cloud.plannedWorkers } })}
          </p>
        {/if}
        {#if cloud}
          <dl class="fcj-facts">
            {#each cloudCostFacts(cloud, stage) as fact (fact.labelKey)}
              <dt>{$t(fact.labelKey)}</dt>
              <dd>{fact.valueKey ? $t(fact.valueKey) : fact.value}</dd>
            {/each}
          </dl>
        {/if}
        <p class="fcj-note">
          {#if !ended}
            {$t('frameleaf_cloud_job_keeps_going')}
          {:else if stage === 'done'}
            {$t('frameleaf_cloud_job_deleted_done')}
          {:else}
            {$t('frameleaf_cloud_job_ended_note')}
          {/if}
        </p>
      </div>
    {/if}
  </div>

  {#snippet actions()}
    {#if !job && forbidden !== null}
      <Button variant="primary" initialFocus onclick={close}>{$t('close')}</Button>
    {:else if !job}
      <Button onclick={close}>{cancelLabel ?? $t('cancel')}</Button>
      {#if onSkip}
        <Button disabled={submitting} onclick={onSkip}>{$t('frameleaf_studio_cloud_captions_batch_skip')}</Button>
      {/if}
      {#if fixedPrice && creditShort}
        <!-- FL-1082: short of credit for a set price: Add credit is the main button -->
        <Button
          variant="primary"
          initialFocus
          onclick={() =>
            getCloudManager.open('processing', {
              topUpUrl: estimate?.refusal?.topUpUrl ?? null,
              creditNeeded: fixedTotal || null,
              onDone: () => void runEstimate(modelSku),
            })}
        >
          <Icon icon={mdiPlusCircleOutline} size="1.125rem" aria-hidden={true} />
          {$t('frameleaf_create_add_credit')}
        </Button>
      {:else if estimate?.refusal?.code === 'insufficient-credits'}
        <!-- FL-544: one button that fixes it, instead of a sentence; the job is estimated again after -->
        <Button
          variant="primary"
          onclick={() =>
            getCloudManager.open('processing', {
              topUpUrl: estimate?.refusal?.topUpUrl ?? null,
              creditNeeded: estimate?.holdUsd ?? null,
              onDone: () => void runEstimate(modelSku),
            })}
        >
          {$t('frameleaf_add_ai_credit')}
        </Button>
      {:else if estimate?.refusal}
        <!-- The limit or budget may have changed since: the same model is priced again here -->
        <Button variant="primary" disabled={estimating} onclick={() => void runEstimate(modelSku)}>
          {$t('frameleaf_cloud_job_check_again')}
        </Button>
      {:else if estimateError && needsSetUp && !pausedMessage}
        <Button
          variant="primary"
          onclick={() =>
            getCloudManager.open('processing', { onDone: () => void runEstimate(modelSku ?? initialModelSku) })}
        >
          {$t('frameleaf_model_cloud_set_up')}
        </Button>
      {:else if estimateError && !pausedMessage}
        <!-- FL-2353: Cloud is set up and the estimate itself failed, so it is asked for again -->
        <Button variant="primary" disabled={estimating} onclick={() => void runEstimate(modelSku ?? initialModelSku)}>
          {$t('frameleaf_cloud_job_check_again')}
        </Button>
      {/if}
      <!-- nothing to confirm once the estimate failed: its retry or set-up button is the way on -->
      {#if !(estimateError && !estimate) && !estimate?.refusal && estimate?.permission.canConfirm !== false}
        <Button
          variant="primary"
          disabled={!estimate || estimating || submitting || canSubmit?.() === false}
          initialFocus={!!fixedPrice}
          onclick={() => void submit()}
        >
          <Icon icon={mdiCloudUploadOutline} size="1.125rem" aria-hidden={true} />
          {submitting
            ? $t('frameleaf_cloud_job_submitting')
            : fixedPrice
              ? fixedPrice.payLabel(formatUsd(fixedTotal))
              : $t('frameleaf_cloud_job_submit', { values: { amount: formatUsd(estimate?.holdUsd ?? 0) } })}
        </Button>
      {/if}
    {:else if !ended}
      {#if cloud?.routing?.upgradeAvailable && job}
        <CloudGpuUpgrade operationId={job.operationId} />
      {/if}
      <Button onclick={close}>{$t('frameleaf_cloud_job_continue_in_activity')}</Button>
    {:else}
      <Button variant="primary" onclick={close}>{$t('done')}</Button>
    {/if}
  {/snippet}
</Dialog>
