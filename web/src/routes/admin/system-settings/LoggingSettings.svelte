<script lang="ts">
  import {
    getAboutInfo,
    getConfig,
    getQueues,
    getServerFeatures,
    getServerVersion,
    getStorage,
    LogLevel,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiChevronRight, mdiDownload, mdiLifebuoy } from '@mdi/js';
  import { t, type Translations } from 'svelte-i18n';
  import { goto } from '$app/navigation';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import SegmentedControl from '$lib/components/frameleaf/SegmentedControl.svelte';
  import Advanced from '$lib/components/frameleaf/settings/kit/Advanced.svelte';
  import Hero from '$lib/components/frameleaf/settings/kit/Hero.svelte';
  import KitPage from '$lib/components/frameleaf/settings/kit/KitPage.svelte';
  import Notice from '$lib/components/frameleaf/settings/kit/Notice.svelte';
  import Points from '$lib/components/frameleaf/settings/kit/Points.svelte';
  import Row from '$lib/components/frameleaf/settings/kit/Row.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import Select from '$lib/components/frameleaf/settings/kit/Select.svelte';
  import Switch from '$lib/components/frameleaf/settings/kit/Switch.svelte';
  import SettingActions from '$lib/components/frameleaf/settings/SettingActions.svelte';
  import { buildDiagnostics, diagnosticsFileName } from '$lib/frameleaf/diagnostics';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import { requireSystemConfigDraft } from '$lib/frameleaf/system-config-draft.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { downloadBlob } from '$lib/utils';
  import { handleError } from '$lib/utils/handle-error';

  const FALLBACK_ANALYTICS = { enabled: true, historyDays: 730 } as const;
  const ORDERED_LOG_LEVELS: readonly LogLevel[] = [
    LogLevel.Fatal,
    LogLevel.Error,
    LogLevel.Warn,
    LogLevel.Log,
    LogLevel.Debug,
    LogLevel.Verbose,
  ];
  const RETENTION_PRESETS = [
    { value: '90', labelKey: 'frameleaf_diagnostics_history_90_days' },
    { value: '365', labelKey: 'frameleaf_diagnostics_history_12_months' },
    { value: '730', labelKey: 'frameleaf_diagnostics_history_24_months' },
  ] as const;

  const draftStore = requireSystemConfigDraft();
  const isLocked = $derived(featureFlagsManager.value.configFile);
  const logDraft = $derived(draftStore.draft.logging);
  const analyticsDraft = $derived(draftStore.draft.analytics ?? FALLBACK_ANALYTICS);

  let isExportingReport = $state(false);

  function translateLogLevel(level: LogLevel): string {
    return $t(`frameleaf_srvadv_trouble_level_${level}` as Translations);
  }

  const verbosityMode = $derived.by(() => {
    if (logDraft.level === LogLevel.Log) {
      return 'normal';
    }
    if (logDraft.level === LogLevel.Debug) {
      return 'detailed';
    }
    return 'exact';
  });

  const verbosityOptions = $derived.by(() => {
    const base = [
      { value: 'normal', label: $t('frameleaf_srvadv_trouble_normal') },
      { value: 'detailed', label: $t('frameleaf_srvadv_trouble_detailed') },
    ];
    if (verbosityMode === 'exact') {
      return [...base, { value: 'exact', label: translateLogLevel(logDraft.level) }];
    }
    return base;
  });

  const verbosityHelpText = $derived.by(() => {
    if (verbosityMode === 'detailed') {
      return $t('frameleaf_srvadv_trouble_amount_detailed');
    }
    if (verbosityMode === 'normal') {
      return $t('frameleaf_srvadv_trouble_amount_normal');
    }
    return $t('frameleaf_srvadv_trouble_amount_exact', {
      values: { level: translateLogLevel(logDraft.level) },
    });
  });

  const exactLevelOptions = $derived(
    ORDERED_LOG_LEVELS.map((level) => ({
      value: level,
      label: translateLogLevel(level),
    })),
  );

  const retentionOptions = $derived.by(() => {
    const currentValue = String(analyticsDraft.historyDays);
    const items = RETENTION_PRESETS.map((preset) => ({
      value: preset.value,
      label: $t(preset.labelKey),
    }));
    const matchesPreset = RETENTION_PRESETS.some((preset) => preset.value === currentValue);
    if (matchesPreset) {
      return items;
    }
    return [
      ...items,
      {
        value: currentValue,
        label: $t('frameleaf_srvadv_trouble_analytics_days', {
          values: { count: analyticsDraft.historyDays },
        }),
      },
    ];
  });

  const reportSummaryPoints = $derived([
    { text: $t('frameleaf_srvadv_trouble_in_version') },
    { text: $t('frameleaf_srvadv_trouble_in_storage') },
    { text: $t('frameleaf_srvadv_trouble_in_work') },
    { text: $t('frameleaf_srvadv_trouble_in_settings') },
    { text: $t('frameleaf_srvadv_trouble_out_photos'), not: true },
    { text: $t('frameleaf_srvadv_trouble_out_secrets'), not: true },
  ]);

  function selectVerbosity(choice: string) {
    if (choice === 'exact') {
      return;
    }
    draftStore.draft.logging.level = choice === 'normal' ? LogLevel.Log : LogLevel.Debug;
  }

  function setAnalyticsEnabled(enabled: boolean) {
    if (draftStore.draft.analytics) {
      draftStore.draft.analytics.enabled = enabled;
    } else {
      draftStore.draft.analytics = { ...FALLBACK_ANALYTICS, enabled };
    }
  }

  function setAnalyticsRetentionDays(rawDays: string) {
    const historyDays = Number(rawDays);
    if (draftStore.draft.analytics) {
      draftStore.draft.analytics.historyDays = historyDays;
    } else {
      draftStore.draft.analytics = { ...FALLBACK_ANALYTICS, historyDays };
    }
  }

  async function handleExportDiagnostics() {
    isExportingReport = true;
    try {
      const timestamp = new Date();
      const [about, version, features, storage, queues, configSnapshot] = await Promise.all([
        getAboutInfo(),
        getServerVersion(),
        getServerFeatures(),
        getStorage(),
        getQueues(),
        getConfig(),
      ]);
      const payload = buildDiagnostics({
        generatedAt: timestamp,
        about,
        version,
        features,
        storage,
        queues,
        config: configSnapshot,
      });
      const jsonBlob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      downloadBlob(jsonBlob, diagnosticsFileName(timestamp));
    } catch (error) {
      handleError(error, $t('frameleaf_diagnostics_download_failed'));
    } finally {
      isExportingReport = false;
    }
  }
</script>

<KitPage>
  <Hero
    tone="good"
    icon={mdiLifebuoy}
    title={$t('frameleaf_srvadv_trouble_hero')}
    body={$t('frameleaf_srvadv_trouble_hero_body')}
    label={$t('frameleaf_srvadv_trouble_hero_label')}
  >
    {#snippet actions()}
      <Button variant="primary" disabled={isExportingReport} onclick={handleExportDiagnostics}>
        <Icon icon={mdiDownload} size="1em" aria-hidden={true} />
        {$t('frameleaf_srvadv_trouble_download')}
      </Button>
    {/snippet}
  </Hero>

  {#if logDraft.enabled && verbosityMode !== 'normal'}
    <Notice
      tone="warn"
      title={verbosityMode === 'detailed'
        ? $t('frameleaf_srvadv_trouble_detailed_on')
        : $t('frameleaf_srvadv_trouble_exact_on', {
            values: { level: translateLogLevel(logDraft.level) },
          })}
    >
      {$t('frameleaf_srvadv_trouble_detailed_on_body')}
      {#snippet action()}
        <Button
          disabled={isLocked}
          onclick={() => {
            draftStore.draft.logging.level = LogLevel.Log;
          }}
        >
          {$t('frameleaf_srvadv_trouble_back_to_normal')}
        </Button>
      {/snippet}
    </Notice>
  {/if}

  <Section
    title={$t('frameleaf_srvadv_trouble_report_includes')}
    description={$t('frameleaf_srvadv_trouble_report_includes_description')}
  >
    <Points label={$t('frameleaf_srvadv_trouble_includes')} rows={reportSummaryPoints} />
  </Section>

  <Section
    title={$t('frameleaf_srvadv_trouble_records')}
    description={$t('frameleaf_srvadv_trouble_records_description')}
  >
    <Row
      label={$t('frameleaf_srvadv_trouble_keep')}
      help={logDraft.enabled ? $t('frameleaf_srvadv_trouble_keep_on') : $t('frameleaf_srvadv_trouble_keep_off')}
    >
      <Switch
        label={$t('frameleaf_srvadv_trouble_keep')}
        checked={logDraft.enabled}
        held={isLocked}
        onChange={(enabled) => {
          draftStore.draft.logging.enabled = enabled;
        }}
      />
    </Row>

    {#if logDraft.enabled}
      <Row label={$t('frameleaf_srvadv_trouble_amount')} help={verbosityHelpText}>
        <SegmentedControl
          label={$t('frameleaf_srvadv_trouble_amount')}
          options={verbosityOptions}
          value={verbosityMode}
          disabled={isLocked || !logDraft.enabled}
          onChange={selectVerbosity}
        />
      </Row>

      <Advanced>
        <Row label={$t('frameleaf_srvadv_trouble_exact')} help={$t('frameleaf_srvadv_trouble_exact_help')}>
          <Select
            label={$t('frameleaf_srvadv_trouble_exact')}
            value={logDraft.level}
            options={exactLevelOptions}
            disabled={isLocked || !logDraft.enabled}
            onChange={(levelValue) => {
              draftStore.draft.logging.level = levelValue as LogLevel;
            }}
          />
        </Row>
      </Advanced>
    {/if}
  </Section>

  <Section title={$t('frameleaf_logs_read_yourself')} description={$t('frameleaf_logs_read_yourself_description')}>
    {#snippet action()}
      <Button onclick={() => goto(commandCenterUrl('server', 'logs'))}>
        {$t('frameleaf_cc_section_logs')}
        <Icon icon={mdiChevronRight} size="18" aria-hidden />
      </Button>
    {/snippet}
  </Section>

  <Section
    title={$t('frameleaf_srvadv_trouble_analytics')}
    description={$t('frameleaf_srvadv_trouble_analytics_description')}
  >
    <Row
      label={$t('frameleaf_srvadv_trouble_analytics_keep')}
      help={analyticsDraft.enabled
        ? $t('frameleaf_srvadv_trouble_analytics_keep_on')
        : $t('frameleaf_srvadv_trouble_analytics_keep_help')}
    >
      <Switch
        label={$t('frameleaf_srvadv_trouble_analytics_keep')}
        checked={analyticsDraft.enabled}
        held={isLocked}
        onChange={setAnalyticsEnabled}
      />
    </Row>

    <Row label={$t('frameleaf_srvadv_trouble_analytics_for')}>
      <Select
        label={$t('frameleaf_srvadv_trouble_analytics_for')}
        value={String(analyticsDraft.historyDays)}
        options={retentionOptions}
        disabled={isLocked || !analyticsDraft.enabled}
        onChange={setAnalyticsRetentionDays}
      />
    </Row>
  </Section>

  <SettingActions keys={['logging', 'analytics']} disabled={isLocked} />
</KitPage>
