<script lang="ts">
  /**
   * Settings → Frameleaf Cloud → Cloud processing (FL-159, handoff §3.1; prototype FrameleafCloud.jsx
   * `Processing`, effd05ffb7). Your own computers stay the default and nothing goes to the cloud
   * without asking (§2.2):
   *
   * - the enable toggle, gated by versioned consent (CloudMlConsentDialog);
   * - the AI Wallet (CloudMlWalletCard): balance, held, available, spent today against the daily cap,
   *   add credit and automatic top-up;
   * - how cloud jobs are billed (GPU time per second by GPU class plus a start fee per worker) with the
   *   GPU rate list, links to the feature pages that choose each model, and a job estimate with its
   *   admission;
   * - automatic descriptions of new photos with a daily budget;
   * - describing the library in batches, estimate first (FL-163, CloudDescriptionBackfill);
   * - recent cloud jobs with their GPU time and settled cost.
   *
   * Every figure comes from the server; amounts are USD for everyone. Turning Cloud on is saved at once,
   * with the terms it needs; turning it off and automatic descriptions are saved with the settings bar.
   */
  import EmptyState from '$lib/components/frameleaf/EmptyState.svelte';
  import './frameleaf-cloud.css';
  import { goto } from '$app/navigation';
  import { formatTime } from '$lib/frameleaf/date-format';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import CloudDescriptionBackfill from '$lib/components/frameleaf/cloud/CloudDescriptionBackfill.svelte';
  import CloudMlConsentDialog from '$lib/components/frameleaf/cloud/CloudMlConsentDialog.svelte';
  import CloudMlSpendersCard from '$lib/components/frameleaf/cloud/CloudMlSpendersCard.svelte';
  import CloudMlWalletCard from '$lib/components/frameleaf/cloud/CloudMlWalletCard.svelte';
  import SettingActions from '$lib/components/frameleaf/settings/SettingActions.svelte';
  import Coverage from '$lib/components/frameleaf/settings/kit/Coverage.svelte';
  import Hero from '$lib/components/frameleaf/settings/kit/Hero.svelte';
  import Advanced from '$lib/components/frameleaf/settings/kit/Advanced.svelte';
  import Facts, { type Fact } from '$lib/components/frameleaf/settings/kit/Facts.svelte';
  import HistoryList from '$lib/components/frameleaf/settings/kit/HistoryList.svelte';
  import HistoryRow from '$lib/components/frameleaf/settings/kit/HistoryRow.svelte';
  import Pill from '$lib/components/frameleaf/settings/kit/Pill.svelte';
  import KitPage from '$lib/components/frameleaf/settings/kit/KitPage.svelte';
  import Row from '$lib/components/frameleaf/settings/kit/Row.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import Switch from '$lib/components/frameleaf/settings/kit/Switch.svelte';
  import Notice from '$lib/components/frameleaf/settings/kit/Notice.svelte';
  import {
    cloudAdmission,
    cloudConsentNeeded,
    estimateCloudJob,
    formatDateTime,
    formatDuration,
    formatRatePerMinute,
    formatUsd,
    ROUTED_WORKLOADS,
    walletAvailable,
    workloadNameKey,
    workloadRoute,
  } from '$lib/frameleaf/cloud-ml';
  import {
    CLOUD_DEFAULT_MODELS,
    cloudPositions,
    gpuClasses,
    gpuClassLabelKey,
    positionById,
    startFeeRange,
    workloadUnitKey,
    type CostEstimate,
  } from '$lib/frameleaf/gpu-model-catalog';
  import { motionScrollBehavior } from '$lib/frameleaf/motion';
  import { mlWorkloadLabelKey } from '$lib/frameleaf/ml-destinations';
  import { getSystemConfigDraft } from '$lib/frameleaf/system-config-draft.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { Route } from '$lib/route';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import { gateButtonKey, type CloudLack } from '$lib/frameleaf/cloud-rules';
  import { isFirstCloudTurnOn, turnOnCloudProcessing } from '$lib/frameleaf/cloud-setup';
  import { getCloudManager } from '$lib/managers/get-cloud-manager.svelte';
  import { handleError } from '$lib/utils/handle-error';
  import {
    CloudMlConnection,
    CloudMlSettlementOutcome,
    getCloudMlSettlements,
    getCloudMlStatus,
    getMlWorkloadRoutes,
    MlWorkload,
    reconcileCloudMlUsage,
    type CloudMlSettlementDto,
    type CloudMlStatusResponseDto,
    type MlWorkloadRouteDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiAlertCircleOutline,
    mdiCalendarTodayOutline,
    mdiChevronRight,
    mdiCreationOutline,
    mdiLinkVariant,
    mdiWalletOutline,
  } from '@mdi/js';
  import { onMount } from 'svelte';
  import { locale, type Translations } from 'svelte-i18n';
  import { t } from '$lib/frameleaf/american';

  let status = $state<CloudMlStatusResponseDto | null>(null);
  let settlements = $state<CloudMlSettlementDto[]>([]);
  /** FL-2356: where search and faces run now; they go to Frameleaf Cloud through their own route. */
  let routes = $state<MlWorkloadRouteDto[]>([]);
  let loadError = $state(false);
  let notice = $state('');
  let consentOpen = $state(false);
  let topUpOpen = $state(false);

  const settingsDraft = getSystemConfigDraft();
  const cloudMl = $derived(settingsDraft?.draft.frameleafCloud?.cloudMl);
  const baseline = $derived(settingsDraft?.baseline.frameleafCloud?.cloudMl);
  const configDisabled = $derived(featureFlagsManager.value.configFile);

  const load = async () => {
    try {
      const nextStatus = await getCloudMlStatus();
      // Apply what Frameleaf Cloud has settled before listing it; the list still shows when this fails.
      if (nextStatus.connection === CloudMlConnection.Ready && nextStatus.destination) {
        await reconcileCloudMlUsage().catch(() => {});
      }
      const [nextSettlements, nextRoutes] = await Promise.all([
        getCloudMlSettlements(),
        getMlWorkloadRoutes().catch(() => null),
      ]);
      status = nextStatus;
      settlements = nextSettlements.items;
      routes = nextRoutes?.routes ?? [];
      loadError = false;
    } catch (error) {
      loadError = true;
      handleError(error, $t('admin.frameleaf_cloud_ml_error_load'));
    }
  };

  onMount(() => {
    void load();
  });

  const linked = $derived(
    !!status &&
      status.connection !== CloudMlConnection.NotLinked &&
      status.connection !== CloudMlConnection.NotConfigured,
  );
  const ready = $derived(status?.connection === CloudMlConnection.Ready);
  const consentCurrent = $derived(!!status && !cloudConsentNeeded(status));
  const enabled = $derived(!!cloudMl?.enabled);
  const refusal = $derived(cloudAdmission(status, enabled, null));
  // FL-544: what the Get Frameleaf Cloud sheet would have to add before cloud work can start
  const lacks = $derived<CloudLack[]>([
    ...(linked ? [] : (['link'] as const)),
    ...(status?.wallet && status.wallet.availableUsd <= 0 ? (['credit'] as const) : []),
  ]);
  const statusFor = () => {
    if (!linked) {
      return { key: 'admin.frameleaf_cloud_ml_status_not_linked', tone: 'muted' };
    }
    if (!enabled) {
      return { key: 'admin.frameleaf_cloud_ml_status_off', tone: 'muted' };
    }
    return consentCurrent
      ? { key: 'admin.frameleaf_cloud_ml_status_on', tone: 'ok' }
      : { key: 'admin.frameleaf_cloud_ml_status_review', tone: 'warning' };
  };
  const headerStatus = $derived(statusFor());
  // FL-163: the saved settings, not the draft, decide what the server accepts for a backfill
  const backfillAvailable = $derived(
    ready &&
      consentCurrent &&
      !!status?.destination &&
      !!baseline?.enabled &&
      baseline.routing.descriptions !== 'local',
  );

  /** Saved at once, then this page's settings follow what was saved. True once it is on. */
  const turnOn = async () => {
    try {
      await turnOnCloudProcessing({ firstTime: isFirstCloudTurnOn(status) });
      await settingsDraft?.refresh();
      await load();
      return true;
    } catch (error) {
      handleError(error, $t('admin.frameleaf_cloud_ml_error_turn_on'));
      return false;
    }
  };

  /** Turning on needs the current terms first, and is saved at once; turning off needs nothing. */
  const setEnabled = (value: boolean) => {
    if (!cloudMl) {
      return;
    }
    if (value && !consentCurrent) {
      if (status?.consent) {
        consentOpen = true;
      } else {
        notice = $t('admin.frameleaf_cloud_ml_consent_needs_cloud');
      }
      return;
    }
    if (value) {
      void turnOn();
      return;
    }
    cloudMl.enabled = false;
    if (cloudMl.autoDescribe.enabled) {
      cloudMl.autoDescribe.enabled = false;
    }
  };

  /**
   * FL-2360: what a recent job cost, as it ended. A job that didn't finish and was settled at nothing says it
   * wasn't charged; one Frameleaf Cloud hasn't settled yet says how it ended, or that its cost is still to come.
   */
  const jobCharge = (job: CloudMlSettlementDto): { tone: 'good' | 'warn' | 'off'; label: string } => {
    const succeeded = job.outcome === CloudMlSettlementOutcome.Succeeded;
    if (job.settled) {
      if (!succeeded && job.costUsd === 0) {
        return { tone: 'off', label: $t('frameleaf_cp_recent_not_charged') };
      }
      return { tone: succeeded ? 'good' : 'warn', label: formatUsd(job.costUsd) };
    }
    if (job.outcome === CloudMlSettlementOutcome.Cancelled) {
      return { tone: 'off', label: $t('frameleaf_activity_status_cancelled') };
    }
    return succeeded
      ? { tone: 'off', label: $t('frameleaf_cp_recent_unsettled') }
      : { tone: 'warn', label: $t('admin.frameleaf_cloud_ml_jobs_failed') };
  };

  /* Waiting for Frameleaf Cloud: work that hasn't started yet, and why. Rows appear only when non-zero. */
  const nextBatchSentence = (photos: number, at: string | null) => {
    const soon = !at || Date.parse(at) - Date.now() < 60_000;
    return soon
      ? $t('frameleaf_cp_waiting_batch_soon', { values: { count: photos } })
      : $t('frameleaf_cp_waiting_batch', {
          values: {
            count: photos,
            time: formatTime(new Date(at), { timeStyle: 'short' }, $locale ?? 'default'),
          },
        });
  };
  type WaitingRow = {
    id: string;
    label: string;
    help: string;
    action?: { label: string; href: string } | { label: string; run: () => void };
  };
  const describeLibrary = () =>
    document.querySelector('#describe-library')?.scrollIntoView({ behavior: motionScrollBehavior(), block: 'start' });
  const waitingRows = $derived.by((): WaitingRow[] => {
    const waiting = status?.waiting;
    if (!waiting) {
      return [];
    }
    const noMatch = (id: string, name: string, count: number, section: string): WaitingRow[] =>
      count > 0
        ? [
            {
              id,
              label: name,
              help: $t('frameleaf_cp_waiting_no_model', { values: { count } }),
              action: {
                label: $t('frameleaf_cp_waiting_choose_model'),
                href: commandCenterUrl('intelligence', section),
              },
            },
          ]
        : [];
    const search = $t('frameleaf_cp_waiting_search');
    const faces = $t('frameleaf_cp_waiting_faces');
    return [
      ...(waiting.smartSearch.photos > 0
        ? [
            {
              id: 'search',
              label: search,
              help: nextBatchSentence(waiting.smartSearch.photos, waiting.smartSearch.nextBatchAt),
            },
          ]
        : []),
      ...(waiting.faces.photos > 0
        ? [{ id: 'faces', label: faces, help: nextBatchSentence(waiting.faces.photos, waiting.faces.nextBatchAt) }]
        : []),
      ...noMatch('search-model', search, waiting.smartSearch.noMatchingModel, 'smart-search'),
      ...noMatch('faces-model', faces, waiting.faces.noMatchingModel, 'faces'),
      ...(waiting.queuedWhileOff > 0
        ? [
            {
              id: 'off',
              label: $t('frameleaf_cp_waiting_off_label'),
              help: $t('frameleaf_cp_waiting_off', { values: { count: waiting.queuedWhileOff } }),
              ...(cloudMl &&
                !configDisabled && {
                  action: { label: $t('frameleaf_cp_turn_on'), run: () => setEnabled(true) },
                }),
            },
          ]
        : []),
      ...(waiting.descriptionsForBackfill > 0
        ? [
            {
              id: 'descriptions',
              label: $t('frameleaf_cp_waiting_descriptions'),
              help: $t('frameleaf_cp_waiting_descriptions_help', {
                values: { count: waiting.descriptionsForBackfill },
              }),
              ...(backfillAvailable && {
                action: { label: $t('frameleaf_cp_waiting_see_price'), run: describeLibrary },
              }),
            },
          ]
        : []),
    ];
  });

  // FL-541: the answer first (the prototype's Processing hero): on, off, credit almost gone, terms to
  // review, or a server still to link; with the credit and today's spending under it.
  const wallet = $derived(status?.wallet ?? null);
  const available = $derived(walletAvailable(wallet));
  const lowCredit = $derived(!!wallet && available < 1);
  const hero = $derived.by(() => {
    if (status && !linked) {
      return { tone: 'quiet' as const, title: $t('frameleaf_cp_hero_link'), body: $t('frameleaf_cp_hero_link_body') };
    }
    if (!enabled) {
      return { tone: 'quiet' as const, title: $t('frameleaf_cp_hero_off'), body: $t('frameleaf_cp_hero_off_body') };
    }
    if (status?.consent && !consentCurrent) {
      return {
        tone: 'warn' as const,
        title: $t('admin.frameleaf_cloud_ml_terms_changed'),
        body: $t('frameleaf_cp_hero_terms_body'),
      };
    }
    if (lowCredit) {
      return {
        tone: 'warn' as const,
        title: $t('frameleaf_cp_hero_low'),
        body: $t('frameleaf_cp_hero_low_body', { values: { amount: formatUsd(available) } }),
      };
    }
    return {
      tone: 'good' as const,
      title: $t('frameleaf_cp_hero_on'),
      body: wallet
        ? $t('frameleaf_cp_hero_on_body', {
            values: { amount: formatUsd(available), today: formatUsd(wallet.spentTodayUsd) },
          })
        : $t('frameleaf_cp_hero_on_body_unread'),
    };
  });

  /** "What these add up to": the limits said back as one sentence. */
  const limitsSaidBack = $derived.by(() => {
    if (!wallet) {
      return '';
    }
    const daily =
      wallet.dailyCapUsd === null
        ? $t('frameleaf_cp_limits_no_daily')
        : $t('frameleaf_cp_limits_daily', { values: { amount: formatUsd(wallet.dailyCapUsd) } });
    const auto =
      cloudMl?.autoDescribe.enabled && cloudMl.autoDescribe.dailyBudgetUsd
        ? ' ' +
          $t('frameleaf_cp_limits_auto', {
            values: {
              amount: formatUsd(
                wallet.dailyCapUsd === null
                  ? cloudMl.autoDescribe.dailyBudgetUsd
                  : Math.min(cloudMl.autoDescribe.dailyBudgetUsd, wallet.dailyCapUsd),
              ),
            },
          })
        : '';
    return wallet.autoTopUp ? `${daily}${auto}` : `${daily}${auto} ${$t('frameleaf_cp_limits_never_automatic')}`;
  });

  /**
   * "What may use the cloud": the routes chosen on Computers & background work, said back. Search and faces
   * go to Frameleaf Cloud through their own route once their own consent is given (FL-455, FL-2356); only
   * text in photos always stays on this server.
   */
  const mayUse = $derived.by((): Fact[] => {
    const names = (ids: readonly string[]) => ids.map((id) => $t(workloadNameKey(id as never))).join(', ');
    const indexWork = [
      { id: 'search', workload: MlWorkload.Clip },
      { id: 'faces', workload: MlWorkload.Face },
    ] as const;
    const cloudId = status?.destination?.id;
    const indexOnCloud = (workload: MlWorkload) =>
      !!cloudId && routes.some((route) => route.workload === workload && route.destinationId === cloudId);
    const inCloud = [
      ...indexWork.filter(({ workload }) => indexOnCloud(workload)).map(({ id }) => id),
      ...ROUTED_WORKLOADS.filter((id) => workloadRoute(cloudMl?.routing, id) !== 'local'),
    ];
    const atHome = [
      ...indexWork.filter(({ workload }) => !indexOnCloud(workload)).map(({ id }) => id),
      ...ROUTED_WORKLOADS.filter((id) => workloadRoute(cloudMl?.routing, id) === 'local'),
    ];
    return [
      {
        label: $t('frameleaf_cp_may_use_cloud'),
        value: $t('frameleaf_cp_kinds', { values: { count: inCloud.length } }),
        detail: inCloud.length > 0 ? names(inCloud) : undefined,
      },
      {
        label: $t('frameleaf_cp_may_use_home'),
        value: $t('frameleaf_cp_kinds', { values: { count: atHome.length } }),
        detail: atHome.length > 0 ? names(atHome) : undefined,
      },
      {
        label: $t('frameleaf_cp_may_use_always'),
        value: $t('frameleaf_cp_kinds', { values: { count: 1 } }),
        detail: $t(workloadNameKey('ocr')),
      },
    ];
  });

  /** Each kind of work chooses its model on its own page. */
  const modelPages = [
    { key: 'search', area: 'intelligence', section: 'smart-search' },
    { key: 'descriptions', area: 'intelligence', section: 'descriptions' },
    { key: 'restoration', area: 'editing', section: 'restoration' },
    { key: 'studio', area: 'editing', section: 'studio' },
  ] as const;

  const fees = startFeeRange();

  // Estimate a job: any cloud model, any quantity.
  const estimateModels = cloudPositions();
  let trialModel = $state(CLOUD_DEFAULT_MODELS.descriptions ?? estimateModels[0].id);
  let trialQuantity = $state('500');
  const trialItem = $derived(positionById(trialModel));
  const estimate = $derived<CostEstimate | null>(estimateCloudJob(trialModel, Number(trialQuantity)));
  const trialRefusal = $derived(estimate ? cloudAdmission(status, enabled, estimate) : null);

  const unit = (workload: string, count: number) =>
    $t(workloadUnitKey(workload as never) as Translations, { values: { count } });

  const billingSentence = (value: CostEstimate) =>
    $t(
      value.workers > 1
        ? 'admin.frameleaf_cloud_ml_billing_sentence_workers'
        : 'admin.frameleaf_cloud_ml_billing_sentence',
      {
        values: {
          rate: formatRatePerMinute(value.rate),
          gpu: $t(gpuClassLabelKey(value.gpuClass.id)),
          fee: formatUsd(value.startFee),
          seconds: value.chunkSeconds ?? 0,
          workers: value.workers,
        },
      },
    );
</script>

<KitPage>
  <div class="frameleaf-cloud is-wide">
    <Hero
      label={$t('frameleaf_cp_status')}
      tone={hero.tone}
      icon={mdiCreationOutline}
      title={hero.title}
      body={hero.body}
    >
      {#snippet actions()}
        {#if status && !linked}
          <Button variant="primary" onclick={() => goto(commandCenterUrl('cloud', 'cloud-account'))}
            >{$t('frameleaf_cp_link_server')}</Button
          >
        {:else if linked && !enabled && cloudMl && !configDisabled}
          <Button variant="primary" onclick={() => setEnabled(true)}>{$t('frameleaf_cp_turn_on')}</Button>
        {:else if linked && enabled && wallet}
          <Button
            variant={lowCredit ? 'primary' : 'default'}
            disabled={!ready || !wallet.topUpUrl}
            onclick={() => (topUpOpen = true)}>{$t('admin.frameleaf_cloud_ml_wallet_add_credit')}</Button
          >
          {#if backfillAvailable}
            <Button
              onclick={() =>
                document
                  .querySelector('#describe-library')
                  ?.scrollIntoView({ behavior: motionScrollBehavior(), block: 'start' })}
              >{$t('frameleaf_cp_describe_library')}</Button
            >
          {/if}
        {/if}
      {/snippet}
      {#if linked && enabled && wallet}
        <Coverage
          rows={[
            {
              icon: mdiWalletOutline,
              name: $t('frameleaf_cp_credit'),
              detail: $t('frameleaf_cp_credit_held', { values: { amount: formatUsd(wallet.heldUsd) } }),
              tone: lowCredit ? 'warn' : 'good',
              value: $t('frameleaf_cp_to_spend', { values: { amount: formatUsd(available) } }),
            },
            {
              icon: mdiCalendarTodayOutline,
              name: $t('frameleaf_cp_spent_today'),
              detail:
                wallet.dailyCapUsd === null
                  ? $t('frameleaf_cp_no_daily_limit')
                  : $t('frameleaf_cp_daily_limit', { values: { amount: formatUsd(wallet.dailyCapUsd) } }),
              tone: 'good',
              value: formatUsd(wallet.spentTodayUsd),
            },
          ]}
        />
      {/if}
    </Hero>

    {#if notice}
      <p class="fc-banner" role="status">{notice}</p>
    {/if}

    <!-- Unlinked, the hero's "Link this server" is the one way on: it says no plan is needed, so a second
         card offering "Get Frameleaf Cloud" (the plan) would contradict it. Only a server that cannot
         reach Frameleaf Cloud at all is told why. -->
    {#if status && !linked && status.connection === CloudMlConnection.NotConfigured}
      <Notice icon={mdiLinkVariant} title={$t('frameleaf_gate_processing')}>
        {$t('admin.frameleaf_cloud_ml_connection_not_configured_help')}
      </Notice>
    {/if}

    <Section
      title={$t('frameleaf_cc_section_cloud_processing')}
      description={$t('admin.frameleaf_cloud_ml_description')}
    >
      {#snippet action()}
        <span
          class="fc-status"
          class:is-ok={headerStatus.tone === 'ok'}
          class:is-warning={headerStatus.tone === 'warning'}>{$t(headerStatus.key as Translations)}</span
        >
      {/snippet}
      {#if loadError && !status}
        <p class="fc-refusal" role="alert">
          <Icon icon={mdiAlertCircleOutline} size="16" aria-hidden={true} />
          {$t('admin.frameleaf_cloud_ml_error_load')}
        </p>
      {/if}
      {#if linked && enabled && status?.consent && !consentCurrent}
        <Notice tone="warn" title={$t('admin.frameleaf_cloud_ml_terms_changed')}>
          {$t('admin.frameleaf_cloud_ml_terms_changed_body', { values: { version: status.consent.requiredVersion } })}
          {#snippet action()}
            <Button onclick={() => (consentOpen = true)}>{$t('admin.frameleaf_cloud_ml_review_terms')}</Button>
          {/snippet}
        </Notice>
      {/if}
      {#if cloudMl}
        <Row
          label={$t('admin.frameleaf_cloud_ml_setting_enabled')}
          help={linked
            ? $t('admin.frameleaf_cloud_ml_setting_enabled_description')
            : `${$t('admin.frameleaf_cloud_ml_setting_enabled_description')} ${$t('admin.frameleaf_cloud_ml_link_first')}`}
        >
          <Switch
            label={$t('admin.frameleaf_cloud_ml_setting_enabled')}
            checked={cloudMl.enabled}
            held={configDisabled || !linked}
            onChange={setEnabled}
          />
        </Row>
      {/if}
      <div class="leaves">
        <Notice title={$t('frameleaf_cp_leaves')}>{$t('frameleaf_cp_leaves_body')}</Notice>
      </div>
      {#if refusal && linked && enabled}
        <p class="fc-refusal cannot-start" role="status">
          <Icon icon={mdiAlertCircleOutline} size="16" aria-hidden={true} />
          {$t('admin.frameleaf_cloud_ml_cannot_start', {
            values: { reason: $t(refusal.key, { values: refusal.values }) },
          })}
        </p>
        {#if lacks.length > 0}
          <div class="fc-actions">
            <Button onclick={() => getCloudManager.open('processing', { onDone: () => void load() })}
              >{$t(gateButtonKey(lacks))}</Button
            >
          </div>
        {/if}
      {/if}
      <Advanced summary={$t('frameleaf_cp_what_is_sent')}>
        <dl class="fc-facts">
          <dt>{$t('admin.frameleaf_cloud_ml_fact_terms')}</dt>
          <dd>
            {status?.consent?.acceptedVersion
              ? $t('admin.frameleaf_cloud_ml_fact_terms_accepted', {
                  values: { version: status.consent.acceptedVersion },
                })
              : $t('admin.frameleaf_cloud_ml_fact_terms_none')}
          </dd>
          <dt>{$t('admin.frameleaf_cloud_ml_fact_names')}</dt>
          <dd>
            {status?.consent?.features.identityNames
              ? $t('admin.frameleaf_cloud_ml_fact_names_sent')
              : $t('admin.frameleaf_cloud_ml_fact_names_never')}
          </dd>
          <dt>{$t('admin.frameleaf_cloud_ml_fact_medical')}</dt>
          <dd>
            {status?.consent?.features.medicalSignals
              ? $t('admin.frameleaf_cloud_ml_fact_medical_allowed')
              : $t('admin.frameleaf_cloud_ml_fact_medical_never')}
          </dd>
          <dt>{$t('admin.frameleaf_cloud_ml_smart_search_label')}</dt>
          <dd>
            {status?.consent?.features.smartSearch
              ? $t('admin.frameleaf_cloud_ml_smart_search_sent')
              : $t('admin.frameleaf_cloud_ml_smart_search_stays_home')}
          </dd>
          <dt>{$t('admin.frameleaf_cloud_ml_faces_label')}</dt>
          <dd>
            {status?.consent?.features.faceRecognition
              ? $t('admin.frameleaf_cloud_ml_faces_sent')
              : $t('admin.frameleaf_cloud_ml_faces_stay_home')}
          </dd>
        </dl>
        {#if linked && consentCurrent && status?.consent}
          <div class="fc-actions">
            <Button onclick={() => (consentOpen = true)}>{$t('admin.frameleaf_cloud_ml_review_terms_features')}</Button>
          </div>
        {/if}
      </Advanced>
    </Section>

    {#if linked && enabled}
      <Section title={$t('frameleaf_cp_may_use')} description={$t('frameleaf_cp_may_use_description')}>
        {#snippet action()}
          <a class="fl-control button" href={commandCenterUrl('processing', 'computers')}
            >{$t('frameleaf_cp_change_where')}<Icon icon={mdiChevronRight} size="16" aria-hidden /></a
          >
        {/snippet}
        <Facts rows={mayUse} />
      </Section>

      <Section title={$t('frameleaf_cp_quality')} description={$t('frameleaf_cp_quality_description')}>
        {#each modelPages as page (page.key)}
          <Row label={$t(`frameleaf_cp_model_row_${page.key}`)} help={$t(`frameleaf_cp_model_row_${page.key}_help`)}>
            <a class="fl-control button" href={commandCenterUrl(page.area, page.section)}
              >{$t(`frameleaf_cp_model_row_${page.key}_open`)}<Icon icon={mdiChevronRight} size="16" aria-hidden /></a
            >
          </Row>
        {/each}
        <Row
          label={$t('frameleaf_cp_estimate')}
          help={estimate
            ? `${$t('admin.frameleaf_cloud_ml_estimate_range', {
                values: { p50: formatUsd(estimate.p50), p90: formatUsd(estimate.p90), hold: formatUsd(estimate.hold) },
              })} ${$t('admin.frameleaf_cloud_ml_estimate_per_unit', {
                values: { price: formatUsd(estimate.perUnit.p50), unit: unit(estimate.item.workload, 1) },
              })} ${
                trialRefusal
                  ? $t('admin.frameleaf_cloud_ml_estimate_refused', {
                      values: { reason: $t(trialRefusal.key, { values: trialRefusal.values }) },
                    })
                  : $t('admin.frameleaf_cloud_ml_estimate_could_start')
              }`
            : $t('admin.frameleaf_cloud_ml_estimate_enter')}
        >
          <select
            class="fl-control estimate-model"
            aria-label={$t('admin.frameleaf_cloud_ml_estimate_model')}
            bind:value={trialModel}
          >
            {#each estimateModels as model (model.id)}
              <option value={model.id}>{model.name}{model.params ? ` · ${model.params}` : ''}</option>
            {/each}
          </select>
          <span class="fc-input-unit">
            <input
              class="fc-kit-number"
              type="number"
              min="1"
              max="100000"
              aria-label={$t('admin.frameleaf_cloud_ml_estimate_quantity')}
              bind:value={trialQuantity}
            />
            {#if trialItem}<span>{unit(trialItem.workload, Number(trialQuantity) || 0)}</span>{/if}
          </span>
        </Row>
        <Advanced summary={$t('frameleaf_cp_models_prices')}>
          <p class="hint">
            {$t('admin.frameleaf_cloud_ml_billing_body', {
              values: { min: formatUsd(fees.min), max: formatUsd(fees.max) },
            })}
            {#if estimate}{billingSentence(estimate)}{/if}
          </p>
          <p class="hint">{$t('admin.frameleaf_cloud_ml_models_description')}</p>
          <Facts
            rows={gpuClasses.map((gpu) => ({
              label: $t(gpuClassLabelKey(gpu.id)),
              value: $t('admin.frameleaf_cloud_ml_rate_per_minute', {
                values: { rate: formatRatePerMinute(gpu.customerUsdPerSec) },
              }),
            }))}
          />
        </Advanced>
      </Section>
    {/if}

    {#if linked && waitingRows.length > 0}
      <Section title={$t('frameleaf_cp_waiting')} description={$t('frameleaf_cp_waiting_description')}>
        {#each waitingRows as row (row.id)}
          <Row label={row.label} help={row.help}>
            {#if row.action && 'href' in row.action}
              <a class="fl-control button" href={row.action.href}
                >{row.action.label}<Icon icon={mdiChevronRight} size="16" aria-hidden /></a
              >
            {:else if row.action}
              <Button onclick={row.action.run}>{row.action.label}</Button>
            {/if}
          </Row>
        {/each}
      </Section>
    {/if}

    {#if linked}
      <Section title={$t('frameleaf_cp_spending')} description={$t('frameleaf_cp_spending_description')}>
        <CloudMlWalletCard
          wallet={status?.wallet ?? null}
          {ready}
          bind:topUpOpen
          onChanged={(wallet) => {
            if (status) {
              status = { ...status, wallet };
            }
          }}
        />
        {#if cloudMl}
          <Row
            label={$t('admin.frameleaf_cloud_ml_setting_auto_describe')}
            help={cloudMl.enabled && consentCurrent
              ? $t('admin.frameleaf_cloud_ml_setting_auto_describe_description')
              : `${$t('admin.frameleaf_cloud_ml_setting_auto_describe_description')} ${$t('admin.frameleaf_cloud_ml_auto_needs_on')}`}
          >
            <Switch
              label={$t('admin.frameleaf_cloud_ml_setting_auto_describe')}
              checked={cloudMl.autoDescribe.enabled}
              held={configDisabled || !cloudMl.enabled || !consentCurrent}
              onChange={(value) => {
                if (cloudMl) {
                  cloudMl.autoDescribe.enabled = value;
                }
              }}
            />
          </Row>
          {#if cloudMl.autoDescribe.enabled}
            <Row
              label={$t('admin.frameleaf_cloud_ml_setting_daily_budget')}
              help={$t('admin.frameleaf_cloud_ml_setting_daily_budget_description')}
            >
              <span class="fc-input-unit">
                <input
                  class="fc-kit-number"
                  type="number"
                  min="0.5"
                  max="100"
                  step="0.5"
                  bind:value={cloudMl.autoDescribe.dailyBudgetUsd}
                  aria-label={$t('admin.frameleaf_cloud_ml_setting_daily_budget')}
                  disabled={configDisabled || !cloudMl.autoDescribe.enabled}
                />
                <span>{$t('frameleaf_cp_usd_day')}</span>
              </span>
            </Row>
          {/if}
        {/if}
        <CloudMlSpendersCard disabled={configDisabled} />
        {#if enabled && limitsSaidBack}
          <div class="said">
            <Notice title={$t('frameleaf_cp_limits')}>{limitsSaidBack}</Notice>
          </div>
        {/if}
      </Section>
    {/if}

    {#if linked && enabled}
      <CloudDescriptionBackfill available={backfillAvailable} />
    {/if}

    {#if linked}
      <Section title={$t('frameleaf_cp_recent')} description={$t('admin.frameleaf_cloud_ml_jobs_description')}>
        {#snippet action()}
          <!-- FL-2360: cloud jobs are listed in Activity, not in Background work -->
          <a class="fl-control button" href={Route.activity()}
            >{$t('frameleaf_activity_open')}<Icon icon={mdiChevronRight} size="16" aria-hidden /></a
          >
        {/snippet}
        {#if settlements.length === 0}
          <EmptyState compact message={$t('admin.frameleaf_cloud_ml_jobs_empty')} />
        {:else}
          <HistoryList>
            {#each settlements as job (job.cloudJobId)}
              {@const charge = jobCharge(job)}
              <HistoryRow
                when={formatDateTime(job.finishedAt, $locale)}
                datetime={job.finishedAt}
                what={$t(mlWorkloadLabelKey(job.workload))}
                detail={[
                  job.modelName ?? positionById(job.modelSku)?.name ?? job.modelSku,
                  $t('frameleaf_cp_recent_estimate', { values: { amount: formatUsd(job.estimateUsd) } }),
                  job.gpuSeconds === null
                    ? ''
                    : $t(
                        (job.workers ?? 1) > 1
                          ? 'admin.frameleaf_cloud_ml_jobs_gpu_time_workers'
                          : 'admin.frameleaf_cloud_ml_jobs_gpu_time',
                        { values: { time: formatDuration(job.gpuSeconds, $locale), workers: job.workers ?? 1 } },
                      ),
                ]
                  .filter(Boolean)
                  .join(' · ')}
              >
                <Pill tone={charge.tone}>{charge.label}</Pill>
              </HistoryRow>
            {/each}
          </HistoryList>
        {/if}
      </Section>
    {/if}

    {#if linked}
      <!-- Nothing here can change until the server is linked, so there is nothing to reset before then. -->
      <SettingActions keys={['frameleafCloud.cloudMl']} disabled={configDisabled} />
    {/if}
  </div>
</KitPage>

{#if status?.consent}
  <CloudMlConsentDialog
    bind:open={consentOpen}
    destinationId={status.destination?.id ?? null}
    consent={status.consent}
    region={status.region}
    matchedWorkloads={status.matchedModelWorkloads ?? []}
    onRecorded={async () => {
      const version = status?.consent?.requiredVersion ?? '';
      // FL-2354: turning on is saved straight away, so the notice says so once it has been
      if (await turnOn()) {
        notice = $t('admin.frameleaf_cloud_ml_consent_recorded', { values: { version } });
      }
    }}
  />
{/if}

<style>
  /* In the kit's column: the cards below keep the page's width, as the plain-words pages do. */
  .frameleaf-cloud.is-wide {
    max-width: none;
    gap: var(--fl-space-6);
  }
  .leaves {
    padding-bottom: var(--fl-space-4);
  }
  .frameleaf-cloud :global(.kit-advanced .fc-facts) {
    margin-bottom: var(--fl-space-4);
  }
  a.button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: var(--fl-space-1);
    text-decoration: none;
    white-space: nowrap;
  }
  .estimate-model {
    max-width: 280px;
  }
  .hint {
    max-width: 720px;
    margin: 0 0 var(--fl-space-4);
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    line-height: 1.5;
  }
  .cannot-start {
    margin: 0;
    padding-bottom: var(--fl-space-4);
  }
  .said {
    padding: var(--fl-space-2) 0 var(--fl-space-5);
  }
</style>
