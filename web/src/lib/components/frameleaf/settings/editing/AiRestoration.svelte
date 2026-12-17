<script lang="ts">
  /**
   * Editing & playback › AI restoration (FL-422, after the prototype's `restoration` page,
   * settings-catalog.mjs:775-808): cleaning up and sharpening old videos.
   *
   * "Restoration style" (`editing.restoration.style`) is the style a video restoration starts on, in
   * the editor and in Studio's Restore tab; each restoration can still pick the other one. The rest
   * of the prototype's page is not a setting here:
   * - "Enlarge by" is chosen for each restoration, beside its preview.
   * - "Largest output size" is fixed at 4K by the server and the worker, so it is a promise.
   * - "Offer Smooth motion" is the Smooth motion row of Where work runs, whose "Nowhere" turns it off.
   *
   * "Models" (approved design): the sliders of Enhance & upscale, restoration and Smooth motion.
   */
  import { goto } from '$app/navigation';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import ModelSlider from '$lib/components/frameleaf/cloud/ModelSlider.svelte';
  import { getCloudManager } from '$lib/managers/get-cloud-manager.svelte';
  import SegmentedControl from '$lib/components/frameleaf/SegmentedControl.svelte';
  import KitPage from '$lib/components/frameleaf/settings/kit/KitPage.svelte';
  import Notice from '$lib/components/frameleaf/settings/kit/Notice.svelte';
  import Promises from '$lib/components/frameleaf/settings/kit/Promises.svelte';
  import Row from '$lib/components/frameleaf/settings/kit/Row.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import Switch from '$lib/components/frameleaf/settings/kit/Switch.svelte';
  import {
    benchmarkFor,
    cloudConsentNeeded,
    desktopFleetFromHardware,
    workerFromHardware,
    workerGpu,
    type RoutedWorkload,
  } from '$lib/frameleaf/cloud-ml';
  import { catalogModelsFor, liveCloudStops, loadCloudModelData } from '$lib/frameleaf/cloud-models';
  import {
    catalogCloudStop,
    GENERIC_CLOUD_STOP,
    genericCloudStop,
    type PositionState,
    type RouteMode,
  } from '$lib/frameleaf/gpu-model-catalog';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import { requireSystemConfigDraft } from '$lib/frameleaf/system-config-draft.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import {
    CloudMlConnection,
    CloudMlModelGroup,
    CloudRouteMode,
    getCloudMlStatus,
    getHardwareCheck,
    RestorationStyle,
    setCloudMlModelChoice,
    type CloudMlModelDto,
    type CloudMlStatusResponseDto,
    type HardwareCheckResponseDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiArrowExpandAll, mdiChevronRight, mdiContentSaveOutline, mdiPlayCircleOutline } from '@mdi/js';
  import { onMount } from 'svelte';
  import { t } from 'svelte-i18n';

  const disabled = $derived(featureFlagsManager.value.configFile);
  const settingsDraft = requireSystemConfigDraft();
  // The server always returns `editing`; the DTO marks it optional only because it has a default.
  const restoration = $derived(settingsDraft.draft.editing!.restoration);
  const cloudRouting = $derived(settingsDraft.draft.frameleafCloud?.cloudMl?.routing);

  const creative = $derived(restoration.style === RestorationStyle.Creative);

  let hardware = $state<HardwareCheckResponseDto | null>(null);
  let cloudStatus = $state<CloudMlStatusResponseDto | null>(null);
  let cloudCatalog = $state<CloudMlModelDto[] | null>(null);
  const readSafe = async <T,>(fn: () => Promise<T>): Promise<T | null> => {
    try {
      return (await fn()) ?? null;
    } catch {
      return null;
    }
  };
  const loadCloudAndHardware = async () => {
    const [nextHardware, nextStatus] = await Promise.all([readSafe(getHardwareCheck), readSafe(getCloudMlStatus)]);
    if (nextHardware) {
      hardware = nextHardware;
    }
    cloudStatus = nextStatus;
    if (nextStatus) {
      const models = await loadCloudModelData(nextStatus);
      cloudCatalog = models.catalog;
    }
  };
  onMount(() => {
    void loadCloudAndHardware();
  });
  let setupsSeen = getCloudManager.setups;
  $effect(() => {
    if (getCloudManager.setups !== setupsSeen) {
      setupsSeen = getCloudManager.setups;
      void loadCloudAndHardware();
    }
  });
  const worker = $derived(workerFromHardware(hardware));
  const benchmark = $derived(benchmarkFor(hardware));
  const desktopFleet = $derived(desktopFleetFromHardware(hardware));
  const missingProPackDesktop = $derived(desktopFleet.find((item) => !item.proPack) ?? null);
  const cloudSetUp = $derived(
    cloudStatus?.connection === CloudMlConnection.Ready && cloudStatus.enabled && !cloudConsentNeeded(cloudStatus),
  );
  const upscaleCloudStops = $derived(
    liveCloudStops('upscale', CloudMlModelGroup.Upscale, cloudCatalog, $t('frameleaf_enhance_model_cloud')),
  );
  const restorationCloudStops = $derived.by((): PositionState[] => {
    if (!cloudCatalog) {
      return [genericCloudStop('restoration', $t('frameleaf_enhance_model_cloud'))];
    }
    const seen = new Set<string>();
    const combined = [
      ...catalogModelsFor(cloudCatalog, CloudMlModelGroup.RestorationFaithful),
      ...catalogModelsFor(cloudCatalog, CloudMlModelGroup.RestorationCreative),
    ].filter((model) => !seen.has(model.id) && !!seen.add(model.id));
    return combined.length > 0
      ? combined.map((model) => catalogCloudStop('restoration', model))
      : [genericCloudStop('restoration', $t('frameleaf_enhance_model_cloud'))];
  });
  const interpolationCloudStops = $derived(
    liveCloudStops('interpolation', CloudMlModelGroup.Interpolation, cloudCatalog, $t('frameleaf_enhance_model_cloud')),
  );

  const routeFor = (row: RoutedWorkload): RouteMode => {
    const mode = cloudRouting?.[row];
    if (mode === CloudRouteMode.Cloud) {
      return 'cloud';
    }
    if (mode === CloudRouteMode.Local) {
      return 'local';
    }
    return 'both';
  };
  const setRouteFor = (row: RoutedWorkload, next: 'local' | 'both' | 'cloud') => {
    if (!cloudRouting) {
      return;
    }
    cloudRouting[row] =
      next === 'cloud' ? CloudRouteMode.Cloud : next === 'local' ? CloudRouteMode.Local : CloudRouteMode.Both;
    if (next === 'cloud' && !cloudSetUp) {
      getCloudManager.open('processing');
    }
  };
  const pickCloudOrLocal = (
    row: RoutedWorkload,
    group: CloudMlModelGroup,
    id: string,
    state: PositionState,
    assignLocal: (modelId: string) => void,
  ) => {
    if (id === GENERIC_CLOUD_STOP) {
      setRouteFor(row, 'cloud');
      return;
    }
    if (state.runsOn === 'cloud') {
      setRouteFor(row, 'cloud');
      if (state.twin && cloudSetUp) {
        void Promise.resolve(setCloudMlModelChoice({ group, cloudMlModelChoiceUpdateDto: { modelId: id } })).catch(
          () => {},
        );
      }
      return;
    }
    assignLocal(fromCatalogId(id));
  };

  const toCatalogId = (value: string | undefined, fallback: string) =>
    value ? (value.includes('@') ? value : `${value}@1`) : fallback;
  const fromCatalogId = (id: string) => id.replace(/@1$/, '');
</script>

<KitPage>
  <Section
    title={$t('frameleaf_editing_restore_section')}
    description={$t('frameleaf_editing_restore_section_description')}
  >
    <Row
      label={$t('frameleaf_editing_restore_style')}
      help={creative
        ? $t('frameleaf_editing_restore_style_creative_help')
        : $t('frameleaf_editing_restore_style_faithful_help')}
      lead={creative ? $t('frameleaf_restoration_mode_creative') : $t('frameleaf_restoration_mode_faithful')}
    >
      <SegmentedControl
        label={$t('frameleaf_editing_restore_style')}
        value={restoration.style}
        {disabled}
        options={[
          { value: RestorationStyle.Faithful, label: $t('frameleaf_restoration_mode_faithful') },
          { value: RestorationStyle.Creative, label: $t('frameleaf_restoration_mode_creative') },
        ]}
        onChange={(value) => (restoration.style = value as RestorationStyle)}
      />
    </Row>
    <Promises
      rows={[
        {
          icon: mdiPlayCircleOutline,
          text: $t('frameleaf_editing_restore_preview'),
          detail: $t('frameleaf_editing_restore_preview_detail'),
        },
        {
          icon: mdiContentSaveOutline,
          text: $t('frameleaf_editing_restore_original'),
          detail: $t('frameleaf_editing_restore_original_detail'),
        },
        {
          icon: mdiArrowExpandAll,
          text: $t('frameleaf_editing_restore_cap'),
          detail: $t('frameleaf_editing_restore_cap_detail'),
        },
      ]}
    />
  </Section>

  <Section title={$t('frameleaf_editing_restore_runs')} description={$t('frameleaf_editing_restore_runs_help')}>
    {#snippet action()}
      <Button onclick={() => goto(commandCenterUrl('processing', 'computers'))}
        >{$t('frameleaf_editing_restore_runs_button')}<Icon icon={mdiChevronRight} size="1em" aria-hidden /></Button
      >
    {/snippet}
  </Section>

  <Section title={$t('frameleaf_editing_models')} description={$t('frameleaf_editing_models_help')}>
    {#if missingProPackDesktop}
      <Notice
        tone="info"
        title={$t('frameleaf_editing_pro_pack_title', { values: { name: missingProPackDesktop.name } })}
      >
        {$t('frameleaf_editing_pro_pack_body', {
          values: { name: missingProPackDesktop.name, chip: missingProPackDesktop.chip },
        })}
        {#snippet action()}
          <Button onclick={() => goto(commandCenterUrl('processing', 'computers'))}>
            {$t('frameleaf_editing_pro_pack_open')}<Icon icon={mdiChevronRight} size="1em" aria-hidden />
          </Button>
        {/snippet}
      </Notice>
    {/if}
    <Row label={$t('frameleaf_editing_smooth_motion_toggle')} help={$t('frameleaf_editing_smooth_motion_toggle_help')}>
      <Switch
        label={$t('frameleaf_editing_smooth_motion_toggle')}
        checked={restoration.smoothMotionEnabled ?? true}
        held={disabled}
        onChange={(value) => (restoration.smoothMotionEnabled = value)}
      />
    </Row>
    <ModelSlider
      workload="upscale"
      value={toCatalogId(restoration.upscaleModel ?? undefined, 'realesrgan-x4plus@1')}
      gpu={workerGpu(worker, 'upscale')}
      {desktopFleet}
      {benchmark}
      cpuProfile={worker.cpuProfile}
      route={routeFor('upscale')}
      cloudStops={upscaleCloudStops}
      routeToggle={cloudRouting ? { onChange: (next) => setRouteFor('upscale', next) } : null}
      label={$t('admin.frameleaf_routing_upscale_name')}
      tiered
      {disabled}
      onChange={(id, state) =>
        pickCloudOrLocal('upscale', CloudMlModelGroup.Upscale, id, state, (model) => {
          restoration.upscaleModel = model;
        })}
    />
    <ModelSlider
      workload="restoration"
      value={toCatalogId(restoration.restorationModel ?? undefined, 'realbasicvsr@1')}
      gpu={workerGpu(worker, 'restoration')}
      {desktopFleet}
      {benchmark}
      cpuProfile={worker.cpuProfile}
      route={routeFor('restoration')}
      cloudStops={restorationCloudStops}
      routeToggle={cloudRouting ? { onChange: (next) => setRouteFor('restoration', next) } : null}
      label={$t('admin.frameleaf_routing_restoration_name')}
      tiered
      {disabled}
      onChange={(id, state) =>
        pickCloudOrLocal(
          'restoration',
          creative ? CloudMlModelGroup.RestorationCreative : CloudMlModelGroup.RestorationFaithful,
          id,
          state,
          (model) => {
            restoration.restorationModel = model;
          },
        )}
    />
    <ModelSlider
      workload="interpolation"
      value={toCatalogId(restoration.interpolationModel ?? undefined, 'rife-4.25@1')}
      gpu={workerGpu(worker, 'interpolation')}
      {desktopFleet}
      {benchmark}
      cpuProfile={worker.cpuProfile}
      route={routeFor('interpolation')}
      cloudStops={interpolationCloudStops}
      routeToggle={cloudRouting ? { onChange: (next) => setRouteFor('interpolation', next) } : null}
      label={$t('admin.frameleaf_routing_interpolation_name')}
      tiered
      {disabled}
      onChange={(id, state) =>
        pickCloudOrLocal('interpolation', CloudMlModelGroup.Interpolation, id, state, (model) => {
          restoration.interpolationModel = model;
        })}
    />
  </Section>
</KitPage>
