<script lang="ts">
  /**
   * Editing & playback › Studio & Dolby Vision (FL-422, after the prototype's `studio` page and its
   * qualification checklist, settings-catalog.mjs:810-822 and CommandCenter.jsx `qualification`).
   *
   * Each row is a fact this server can answer. Studio exports come from what the connected computers
   * can take now (render-worker compatibility). HDR projects are automatic (FL-97). Dolby Vision
   * can't be made yet. Studio opens in browsers and in the tablet apps; the phone apps leave it out
   * in this version.
   *
   * The prototype's "Show Studio" switch is not built. Studio is on for everyone in v1 (FL-408), and
   * hiding it would need a server switch honoured by every Studio entry point and API.
   *
   * "Models" (approved design): the sliders of speech to text and voice-over.
   */
  import { goto } from '$app/navigation';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import ModelSlider from '$lib/components/frameleaf/cloud/ModelSlider.svelte';
  import { getCloudManager } from '$lib/managers/get-cloud-manager.svelte';
  import KitPage from '$lib/components/frameleaf/settings/kit/KitPage.svelte';
  import Pill, { type KitTone } from '$lib/components/frameleaf/settings/kit/Pill.svelte';
  import Row from '$lib/components/frameleaf/settings/kit/Row.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import Select from '$lib/components/frameleaf/settings/kit/Select.svelte';
  import Switch from '$lib/components/frameleaf/settings/kit/Switch.svelte';
  import {
    benchmarkFor,
    cloudConsentNeeded,
    desktopFleetFromHardware,
    workerFromHardware,
    workerGpu,
  } from '$lib/frameleaf/cloud-ml';
  import { liveCloudStops, loadCloudModelData } from '$lib/frameleaf/cloud-models';
  import { canRunStudioWork } from '$lib/frameleaf/computers';
  import { GENERIC_CLOUD_STOP, type RouteMode } from '$lib/frameleaf/gpu-model-catalog';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import { getSystemConfigDraft } from '$lib/frameleaf/system-config-draft.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import {
    CloudMlConnection,
    CloudMlModelGroup,
    CloudRouteMode,
    TranslateModel,
    getCloudMlStatus,
    getHardwareCheck,
    getRenderWorkerCompatibility,
    setCloudMlModelChoice,
    type CloudMlModelDto,
    type CloudMlStatusResponseDto,
    type HardwareCheckResponseDto,
    type RenderWorkerCompatibilityResponseDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiChevronRight } from '@mdi/js';
  import { onMount } from 'svelte';
  import { t } from 'svelte-i18n';

  let compatibility = $state<RenderWorkerCompatibilityResponseDto | null>(null);
  let hardware = $state<HardwareCheckResponseDto | null>(null);
  let cloudStatus = $state<CloudMlStatusResponseDto | null>(null);
  let cloudCatalog = $state<CloudMlModelDto[] | null>(null);
  let failed = $state(false);

  const disabled = $derived(featureFlagsManager.value.configFile);
  const settingsDraft = getSystemConfigDraft();
  type SpeechDraft = { modelName: string };
  type StudioAudioDraft = {
    translateCaptions: boolean;
    translateModel?: TranslateModel;
    voiceCleanup: boolean;
    movieMusic: boolean;
  };
  const mlDraft = $derived(
    settingsDraft?.draft.machineLearning as
      | (NonNullable<typeof settingsDraft>['draft']['machineLearning'] & {
          speech?: SpeechDraft;
          studioAudio?: StudioAudioDraft;
        })
      | undefined,
  );
  const cloudRouting = $derived(settingsDraft?.draft.frameleafCloud?.cloudMl?.routing);

  const speechModelName = $derived(mlDraft?.speech?.modelName ?? 'parakeet-auto');
  const setSpeechModel = (id: string) => {
    if (!mlDraft) {
      return;
    }
    const clean = id.replace(/@1$/, '');
    if (!mlDraft.speech) {
      mlDraft.speech = { modelName: clean };
    } else {
      mlDraft.speech.modelName = clean;
    }
  };
  const studioAudio = $derived(
    mlDraft?.studioAudio ?? {
      translateCaptions: true,
      translateModel: TranslateModel.M2M100418M,
      voiceCleanup: true,
      movieMusic: true,
    },
  );
  const translateModel = $derived<TranslateModel>(studioAudio.translateModel ?? TranslateModel.M2M100418M);
  const setStudioAudioField = (key: 'translateCaptions' | 'voiceCleanup' | 'movieMusic', value: boolean) => {
    if (!mlDraft) {
      return;
    }
    if (!mlDraft.studioAudio) {
      mlDraft.studioAudio = {
        translateCaptions: true,
        translateModel: TranslateModel.M2M100418M,
        voiceCleanup: true,
        movieMusic: true,
        [key]: value,
      };
    } else {
      mlDraft.studioAudio[key] = value;
    }
  };
  const setTranslateModel = (value: string) => {
    if (!mlDraft) {
      return;
    }
    const model: TranslateModel =
      value === TranslateModel.Translategemma4B ? TranslateModel.Translategemma4B : TranslateModel.M2M100418M;
    if (!mlDraft.studioAudio) {
      mlDraft.studioAudio = {
        translateCaptions: true,
        translateModel: model,
        voiceCleanup: true,
        movieMusic: true,
      };
    } else {
      mlDraft.studioAudio.translateModel = model;
    }
  };

  const readSafe = async <T,>(fn: () => Promise<T>): Promise<T | null> => {
    try {
      return (await fn()) ?? null;
    } catch {
      return null;
    }
  };
  const loadCloud = async () => {
    const nextStatus = await readSafe(getCloudMlStatus);
    cloudStatus = nextStatus;
    if (nextStatus) {
      const models = await loadCloudModelData(nextStatus);
      cloudCatalog = models.catalog;
    }
  };

  onMount(() => {
    void Promise.resolve(getRenderWorkerCompatibility())
      .then((answer) => {
        if (answer) {
          compatibility = answer;
        } else {
          failed = true;
        }
      })
      .catch(() => (failed = true));
    void Promise.resolve(getHardwareCheck())
      .then((answer) => {
        if (answer) {
          hardware = answer;
        }
      })
      .catch(() => {});
    void loadCloud();
  });

  let setupsSeen = getCloudManager.setups;
  $effect(() => {
    if (getCloudManager.setups !== setupsSeen) {
      setupsSeen = getCloudManager.setups;
      void loadCloud();
    }
  });

  const worker = $derived(workerFromHardware(hardware));
  const benchmark = $derived(benchmarkFor(hardware));
  const desktopFleet = $derived(desktopFleetFromHardware(hardware));
  const primaryDesktop = $derived(desktopFleet[0] ?? null);
  const hasGpuWorker = $derived(
    Boolean(workerGpu(worker, 'studio')) ||
      desktopFleet.some((device) => device.vramGb > 0 || (device.unifiedMemory && (device.totalMemoryGb ?? 0) > 0)),
  );
  const translateModelOptions = $derived([
    { value: TranslateModel.M2M100418M, label: $t('frameleaf_editing_studio_translate_model_m2m100') },
    {
      value: TranslateModel.Translategemma4B,
      label: $t('frameleaf_editing_studio_translate_model_translategemma'),
      disabled: !hasGpuWorker && translateModel !== TranslateModel.Translategemma4B,
    },
  ]);
  const cloudSetUp = $derived(
    cloudStatus?.connection === CloudMlConnection.Ready && cloudStatus.enabled && !cloudConsentNeeded(cloudStatus),
  );
  const speechCloudStops = $derived(
    liveCloudStops('studio', CloudMlModelGroup.Transcription, cloudCatalog, $t('frameleaf_enhance_model_cloud')),
  );

  const speechRoute = $derived<RouteMode>(
    cloudRouting?.studio === CloudRouteMode.Cloud
      ? 'cloud'
      : cloudRouting?.studio === CloudRouteMode.Local
        ? 'local'
        : 'both',
  );
  const setSpeechRoute = (next: 'local' | 'both' | 'cloud') => {
    if (!cloudRouting) {
      return;
    }
    cloudRouting.studio =
      next === 'cloud' ? CloudRouteMode.Cloud : next === 'local' ? CloudRouteMode.Local : CloudRouteMode.Both;
    if (next === 'cloud' && !cloudSetUp) {
      getCloudManager.open('processing');
    }
  };

  const exportState = $derived.by((): { tone: KitTone; text: string } => {
    const can = canRunStudioWork(compatibility, 'export');
    if (can === true) {
      if (primaryDesktop?.videoEngine) {
        return {
          tone: 'good',
          text: $t('frameleaf_editing_studio_ready_hw', {
            values: { engine: primaryDesktop.videoEngine, computer: primaryDesktop.name },
          }),
        };
      }
      return { tone: 'good', text: $t('frameleaf_editing_studio_ready') };
    }
    if (can === false) {
      return { tone: 'warn', text: $t('frameleaf_editing_studio_not_ready') };
    }
    return {
      tone: 'off',
      text: failed ? $t('frameleaf_editing_studio_unknown') : $t('frameleaf_editing_studio_checking'),
    };
  });
</script>

<KitPage>
  <Section title={$t('frameleaf_editing_studio_section')}>
    {#snippet action()}
      <Button onclick={() => goto(commandCenterUrl('processing', 'hardware'))}
        >{$t('frameleaf_editing_studio_hardware')}<Icon icon={mdiChevronRight} size="1em" aria-hidden /></Button
      >
    {/snippet}
    <Row label={$t('frameleaf_editing_studio_export')} help={$t('frameleaf_editing_studio_export_help')}>
      <Pill tone={exportState.tone}>{exportState.text}</Pill>
    </Row>
    <Row label={$t('frameleaf_editing_studio_hdr')} help={$t('frameleaf_editing_studio_hdr_help')}>
      <Pill tone="good">{$t('frameleaf_editing_studio_hdr_value')}</Pill>
    </Row>
    <Row label={$t('frameleaf_editing_studio_dolby')} help={$t('frameleaf_editing_studio_dolby_help')}>
      <Pill tone="off">{$t('frameleaf_editing_studio_dolby_value')}</Pill>
    </Row>
    <Row label={$t('frameleaf_editing_studio_where')} help={$t('frameleaf_editing_studio_where_help')}>
      <Pill tone="good">{$t('frameleaf_editing_studio_where_value')}</Pill>
    </Row>
  </Section>

  <Section title={$t('frameleaf_editing_models')} description={$t('frameleaf_editing_models_help')}>
    {#if mlDraft}
      <ModelSlider
        workload="studio"
        value={speechModelName.includes('@') ? speechModelName : `${speechModelName}@1`}
        gpu={workerGpu(worker, 'studio')}
        {desktopFleet}
        {benchmark}
        cpuProfile={worker.cpuProfile}
        route={speechRoute}
        cloudStops={speechCloudStops}
        routeToggle={cloudRouting ? { onChange: setSpeechRoute } : null}
        label={$t('frameleaf_editing_studio_speech_model')}
        tiered
        {disabled}
        onChange={(id, state) => {
          if (id === GENERIC_CLOUD_STOP) {
            setSpeechRoute('cloud');
            return;
          }
          if (state.runsOn === 'cloud') {
            setSpeechRoute('cloud');
            if (state.twin && cloudSetUp) {
              void Promise.resolve(
                setCloudMlModelChoice({
                  group: CloudMlModelGroup.Transcription,
                  cloudMlModelChoiceUpdateDto: { modelId: id },
                }),
              ).catch(() => {});
            }
            return;
          }
          setSpeechModel(id);
        }}
      />
      <Row label={$t('frameleaf_editing_studio_translate')} help={$t('frameleaf_editing_studio_translate_help')}>
        <Switch
          label={$t('frameleaf_editing_studio_translate')}
          checked={studioAudio.translateCaptions}
          held={disabled}
          onChange={(value) => setStudioAudioField('translateCaptions', value)}
        />
      </Row>
      {#if studioAudio.translateCaptions}
        <Row
          label={$t('frameleaf_editing_studio_translate_model')}
          help={$t(
            hasGpuWorker
              ? 'frameleaf_editing_studio_translate_model_help'
              : 'frameleaf_editing_studio_translate_model_gpu_required',
          )}
        >
          <Select
            label={$t('frameleaf_editing_studio_translate_model')}
            value={translateModel}
            options={translateModelOptions}
            {disabled}
            onChange={setTranslateModel}
          />
        </Row>
      {/if}
      <Row label={$t('frameleaf_editing_studio_cleanup')} help={$t('frameleaf_editing_studio_cleanup_help')}>
        <Switch
          label={$t('frameleaf_editing_studio_cleanup')}
          checked={studioAudio.voiceCleanup}
          held={disabled}
          onChange={(value) => setStudioAudioField('voiceCleanup', value)}
        />
      </Row>
      <Row label={$t('frameleaf_editing_studio_music')} help={$t('frameleaf_editing_studio_music_help')}>
        <Switch
          label={$t('frameleaf_editing_studio_music')}
          checked={studioAudio.movieMusic}
          held={disabled}
          onChange={(value) => setStudioAudioField('movieMusic', value)}
        />
      </Row>
    {/if}
  </Section>
</KitPage>
