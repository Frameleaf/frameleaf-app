<script lang="ts">
  /** How often helpers are checked, how long a check waits, and the optional key for faster model downloads. */
  import ModelDownloadKey from '$lib/components/frameleaf/computers/ModelDownloadKey.svelte';
  import Figure from '$lib/components/frameleaf/settings/intelligence/Figure.svelte';
  import Row from '$lib/components/frameleaf/settings/kit/Row.svelte';
  import Switch from '$lib/components/frameleaf/settings/kit/Switch.svelte';
  import { t } from '$lib/frameleaf/american';
  import { getSystemConfigDraft } from '$lib/frameleaf/system-config-draft.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';

  /** The server settings draft; absent when the page is drawn on its own. */
  const settingsDraft = getSystemConfigDraft();
  const configFile = $derived(featureFlagsManager.value.configFile);
  const seconds = (milliseconds: number) => Math.round(milliseconds / 100) / 10;
</script>

{#if settingsDraft}
  {@const checks = settingsDraft.draft.machineLearning.availabilityChecks}
  <Row label={$t('frameleaf_computers_checks_keep')} help={$t('frameleaf_computers_checks_keep_help')}>
    <Switch
      label={$t('frameleaf_computers_checks_keep')}
      checked={checks.enabled}
      held={configFile}
      onChange={(value) => (checks.enabled = value)}
    />
  </Row>
  <Row label={$t('frameleaf_computers_checks_every')} help={$t('frameleaf_computers_checks_every_help')}>
    <Figure
      label={$t('frameleaf_computers_checks_every_label')}
      unit={$t('frameleaf_intel_unit_seconds')}
      min={1}
      max={3600}
      step={1}
      value={seconds(checks.interval)}
      disabled={configFile || !checks.enabled}
      onChange={(value) => (checks.interval = Math.round(value * 1000))}
    />
  </Row>
  <Row label={$t('frameleaf_computers_checks_wait')} help={$t('frameleaf_computers_checks_wait_help')}>
    <Figure
      label={$t('frameleaf_computers_checks_wait_label')}
      unit={$t('frameleaf_intel_unit_seconds')}
      min={0.1}
      max={600}
      step={0.5}
      value={seconds(checks.timeout)}
      disabled={configFile || !checks.enabled}
      onChange={(value) => (checks.timeout = Math.round(value * 1000))}
    />
  </Row>
  <ModelDownloadKey />
{/if}
