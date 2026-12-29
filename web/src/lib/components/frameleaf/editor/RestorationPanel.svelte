<script lang="ts" module>
  import { formatDateTime } from '$lib/frameleaf/date-format';
  import { rovingFocus } from '$lib/frameleaf/roving-focus';
  /** What the panel asks the stage to show: two real files, before and after. */
  export type RestorationCompareRequest = {
    before: string;
    after: string;
    isVideo: boolean;
    beforeLabel: string;
    afterLabel: string;
  };
</script>

<script lang="ts">
  import { confirmFrameleaf } from '$lib/frameleaf/confirm';
  /**
   * The restoration panel of the quick editor (FL-115), ported from the prototype's `RestorePanel`.
   *
   * Preview first: the person picks a model family, an upscale, a preview area and — explicitly — a
   * destination, then asks for a small preview. Only after reviewing it before and after do they
   * accept it, which renders the full-resolution derivative on the same destination with the same
   * model and size, as a new version of the photo; the original is never touched.
   *
   * Everything shown comes from the server: which destinations would admit the work right now (a
   * refused one is listed with its reason, not hidden, and a cloud destination is never chosen for
   * anybody), the estimate from measured throughput (or an honest "not measured yet"), and each
   * restoration's state. Progress, cancel and retry are the durable job's (FL-104), read through the
   * same session the Activity page uses, so both always agree.
   *
   * Frameleaf Cloud (FL-162) is never a silent route: choosing it turns the preview and the accept into
   * an estimate the owner confirms in CloudJobDialog, one job at a time. Smooth motion (video only)
   * adds in-between frames on Frameleaf Cloud as its own confirmed job, preview first, and is saved as a
   * new version like a restoration.
   */
  import CloudJobDialog from '$lib/components/frameleaf/cloud/CloudJobDialog.svelte';
  import ModelSlider from '$lib/components/frameleaf/cloud/ModelSlider.svelte';
  import RepairColouriseCard from '$lib/components/frameleaf/editor/RepairColouriseCard.svelte';
  import RestorationModelSlider from '$lib/components/frameleaf/editor/RestorationModelSlider.svelte';
  import { ladderStates, liveStartStop, withLiveCloudStops, type DetectedGpu } from '$lib/frameleaf/gpu-model-catalog';
  import { cloudStopSku, liveCloudStops, loadCloudModelData } from '$lib/frameleaf/cloud-models';
  import { allowCloudFor } from '$lib/frameleaf/cloud-setup';
  import { estimateLive, estimateRange } from '$lib/frameleaf/cloud-jobs';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { activitySession } from '$lib/frameleaf/activity-session.svelte';
  import {
    CENTRE_REGION,
    RESTORATION_MODES,
    RESTORATION_POLL_MS,
    RESTORATION_UPSCALES,
    abandonedResultKeptUntil,
    anyRestorationBusy,
    canDecideRestoration,
    canDiscardRestoration,
    canSelectRestoration,
    cloudRefusalKind,
    compareKindFor,
    defaultDestinationId,
    destinationKindKey,
    enhanceStops,
    formatEstimateSeconds,
    initialEnhanceStop,
    isFaceModelStop,
    isFullCropRect,
    isOutputCapped,
    isRestorationBusy,
    orderedDestinations,
    regionFromCrop,
    reportedSmoothModel,
    restorationFileUrl,
    restorationModeHelpKey,
    restorationModeKey,
    restorationStatusKey,
    restorationStatusTone,
    retryOperationIdFor,
    type EnhanceStop,
    type RestorationRegion,
    type RestorationUpscale,
  } from '$lib/frameleaf/restoration';
  import { desktopFleetFromHardware } from '$lib/frameleaf/cloud-ml';
  import { readHardwareCheck } from '$lib/frameleaf/hardware-check';
  import { mlRefusalLabelKey } from '$lib/frameleaf/ml-destinations';
  import { isVideoAsset } from '$lib/frameleaf/viewer-media';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import { Route } from '$lib/route';
  import { getAssetMediaUrl, getAssetPlaybackUrl } from '$lib/utils';
  import { handleError } from '$lib/utils/handle-error';
  import {
    AssetMediaSize,
    AssetRestorationFileKind,
    AssetRestorationMode,
    AssetRestorationOperation,
    CloudMlJobPurpose,
    CloudMlJobStage,
    CloudMlModelGroup,
    MlDestinationKind,
    acceptAssetRestoration,
    createCloudMlJob,
    discardAssetRestoration,
    estimateCloudMlJob,
    getCloudMlStatus,
    getAssetRestorationOptions,
    getAssetRestorations,
    getUserConfig,
    rejectAssetRestoration,
    requestAssetRestoration,
    setCurrentAssetRestoration,
    type AssetResponseDto,
    type AssetRestorationListResponseDto,
    type AssetRestorationOptionsDto,
    type AssetRestorationResponseDto,
    type AssetRestorationDestinationDto,
    type CloudMlJobEstimateRequestDto,
    type CloudMlJobEstimateResponseDto,
    type CloudMlModelDto,
    type HardwareCheckResponseDto,
    MlAdmissionRefusal,
  } from '@frameleaf/sdk';
  import { Icon, toastManager } from '@frameleaf/ui';
  import {
    mdiAutoFix,
    mdiCheck,
    mdiChevronDown,
    mdiCloudOutline,
    mdiCompare,
    mdiDeleteOutline,
    mdiDownload,
    mdiImageSizeSelectLarge,
    mdiMagnify,
    mdiMovieOpenOutline,
    mdiPlayCircleOutline,
    mdiRefresh,
    mdiServerOutline,
    mdiStop,
  } from '@mdi/js';
  import { onDestroy, onMount, untrack, type Snippet } from 'svelte';
  import { locale } from 'svelte-i18n';
  import { t } from '$lib/frameleaf/american';
  import { getCloudManager } from '$lib/managers/get-cloud-manager.svelte';
  import { editingDefaults } from '$lib/frameleaf/editing-defaults.svelte';
  import { eventManager } from '$lib/managers/event-manager.svelte';

  type Props = {
    asset: AssetResponseDto;
    /** The quick editor's current crop, offered as the preview area when it is not the whole frame. */
    crop?: { x: number; y: number; w: number; h: number } | null;
    /** The comparison to show on the stage, or null to clear it. */
    onCompare: (compare: RestorationCompareRequest | null) => void;
    /** The chosen playback version changed, so the viewer should refresh when the editor closes. */
    onCurrentChanged?: () => void;
    /** Whether the stage's comparison shows the 100% loupe (prototype `Studio.jsx:1634`). */
    loupe?: boolean;
    onLoupeChange?: (loupe: boolean) => void;
    /** Video only: the stage's playhead, for "Use current frame" (prototype `Studio.jsx:1637`). */
    currentFrameSeconds?: () => number | null;
    /**
     * FL-115: inside Studio, Use in Studio puts the restored version in the open project's bin. Without
     * it the action opens Studio with that version, beside the original and never instead of it.
     */
    onUseInStudio?: (item: AssetRestorationResponseDto) => void;
    /**
     * FL-83 (E-9): the quick editor shows restoration under the prototype's Enhance tool
     * (`Editor.jsx:1826-1930`): a photo's Enhance panel is this panel, titled Enhance; a clip's
     * Enhance panel ends with it as its "Restore video" section (`subsection`).
     */
    title?: string;
    subsection?: boolean;
    /**
     * VIEWER-P6: the photo editor's Enhance tab in the template's form (Editor.jsx:1872-1924): one
     * "Enhance & upscale" card with a Lighter-to-Heavier model slider and one button. FL-423: the
     * slider chooses the model: a white or green stop is a model the computer at home runs (the request
     * names it, with the kind of restoration it does), a blue stop is Frameleaf Cloud, whose model is
     * chosen with its cost. It enlarges up to 4×, the centre of the photo first. The restorations list
     * below is unchanged.
     */
    enhance?: boolean;
    /** 2.0's Everyday view: each job is folded under its name, one open at a time. */
    folded?: boolean;
  };

  let {
    asset,
    crop = null,
    onCompare,
    onCurrentChanged,
    loupe = false,
    onLoupeChange,
    currentFrameSeconds,
    onUseInStudio,
    title,
    subsection = false,
    enhance = false,
    folded = false,
  }: Props = $props();
  // `asset` follows the viewer, also after this panel has gone; what runs later stays with this item.
  // svelte-ignore state_referenced_locally
  const { id: assetId } = asset;

  const isVideo = isVideoAsset(asset);
  /** How many frames each frame becomes with Smooth motion. */
  const SMOOTH_MOTION_FACTORS = [2, 4, 8] as const;
  type SmoothMotionFactor = (typeof SMOOTH_MOTION_FACTORS)[number];

  /* Choices ------------------------------------------------------------- */
  let mode = $state<AssetRestorationMode>(editingDefaults.restorationMode);
  let upscale = $state<RestorationUpscale>(2);
  let keepGrain = $state(false);
  let destinationId = $state<string | null>(null);
  let regionChoice = $state<'centre' | 'crop'>('centre');
  let startSeconds = $state<number | null>(null);
  let smoothFactor = $state<SmoothMotionFactor>(2);
  /** FL-162/FL-159: the Smooth motion model on its slider, and where that stop runs. */
  let smoothModelId = $state<string | null>(null);
  let smoothRunsOn = $state<'local' | 'cloud' | null>(null);
  let smoothOptions = $state<AssetRestorationOptionsDto | null>(null);
  let hardware = $state<HardwareCheckResponseDto | null>(null);
  let smoothMotionEnabled = $state(true);
  const desktopFleet = $derived(desktopFleetFromHardware(hardware));

  /* A Frameleaf Cloud job waiting for its estimate to be confirmed (FL-162). */
  type CloudJobRequest = {
    title: string;
    summary: string;
    request: Omit<CloudMlJobEstimateRequestDto, 'modelSku'>;
    /** The model the slider named, for Smooth motion. */
    modelSku?: string | null;
  };
  let cloudJob = $state<CloudJobRequest | null>(null);
  let cloudJobOpen = $state(false);

  /* Server state ---------------------------------------------------------- */
  let options = $state<AssetRestorationOptionsDto | null>(null);
  let list = $state<AssetRestorationListResponseDto | null>(null);
  let loadError = $state<string | null>(null);
  let optionsPending = $state(false);
  let submitting = $state(false);
  let busyId = $state<string | null>(null);
  let compareId = $state<string | null>(null);
  let announce = $state('');
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let stopActivity: (() => void) | undefined;
  let stopConfigWatch: (() => void) | undefined;

  const items = $derived(list?.items ?? []);
  const cropUsable = $derived(!!crop && !isFullCropRect(crop));
  const destinations = $derived(orderedDestinations(options?.destinations ?? []));
  const selected = $derived(destinations.find((item) => item.id === destinationId) ?? null);
  /**
   * FL-2419: the sizes the chosen destination's model can make of this video, when it makes less than 4K; null
   * leaves every upscale. A size it cannot make gives way to the largest it can, and comes back with the destination.
   */
  const outputSizes = $derived(selected?.outputSizes ?? null);
  const outputSize = $derived(outputSizes?.find((size) => size.upscale === upscale) ?? outputSizes?.at(-1) ?? null);
  const chosenUpscale = $derived((outputSize?.upscale ?? upscale) as RestorationUpscale);
  const offeredUpscales = $derived(
    RESTORATION_UPSCALES.filter((factor) => !outputSizes || outputSizes.some((size) => size.upscale === factor)),
  );
  /** The size of the finished version. */
  const output = $derived(
    outputSize ?? (options ? { width: options.outputWidth, height: options.outputHeight } : null),
  );
  const isSmaller = (size: { width: number } | null | undefined, sourceWidth: number | undefined) =>
    !!size && !!sourceWidth && size.width < sourceWidth - 1;
  const capped = $derived(options && !outputSize ? isOutputCapped(options) : false);
  /** Frameleaf Cloud, for a Smooth motion or restoration job confirmed in CloudJobDialog. */
  const cloudDestinationId = $derived(
    destinations.find((candidate) => candidate.kind === MlDestinationKind.FrameleafCloud)?.id ?? null,
  );
  /**
   * FL-162: the home worker that runs Smooth motion (RIFE) right now, this server's first. The server
   * decides availability with the interpolation row of Where each job runs; nothing moves elsewhere.
   */
  const smoothLocal = $derived(
    orderedDestinations(smoothOptions?.destinations ?? []).find(
      (candidate) => candidate.kind !== MlDestinationKind.FrameleafCloud && candidate.available,
    ) ?? null,
  );
  const smoothGpu = $derived.by((): DetectedGpu | null => {
    const gpu = smoothLocal?.gpu;
    return gpu ? { name: gpu.name, vramGb: gpu.memoryTotalBytes / 1024 ** 3, backend: 'CUDA', profile: null } : null;
  });
  const smoothRoute = $derived(smoothOptions?.route ?? 'local');
  /** Blue stops are always offered: Local only is a preference, and running one changes it. */
  const smoothSliderRoute = $derived(smoothRoute === 'cloud' ? ('cloud' as const) : ('both' as const));
  /** The live catalogue, read for administrators; everyone else gets a stop that names no model. */
  let cloudCatalog = $state<CloudMlModelDto[] | null>(null);
  let cloudCatalogRead = $state(false);
  const smoothCloudStops = $derived(
    liveCloudStops('interpolation', CloudMlModelGroup.Interpolation, cloudCatalog, $t('frameleaf_enhance_model_cloud')),
  );
  // The slider starts on the model that fits here, as Where work runs would choose it.
  $effect(() => {
    if (!smoothOptions || smoothModelId || !cloudCatalogRead) {
      return;
    }
    const states = smoothLocal ? ladderStates('interpolation', { gpu: smoothGpu, route: 'both' }) : [];
    const recommended = cloudCatalog?.find(
      (model) => model.group === CloudMlModelGroup.Interpolation && model.isDefault,
    );
    const start = liveStartStop(withLiveCloudStops(states, smoothCloudStops, smoothSliderRoute), recommended?.id);
    if (start) {
      smoothModelId = start.item.id;
      smoothRunsOn = start.runsOn;
    }
  });
  /*
   * VIEWER-P6 / FL-423: the Enhance card's slider. Its stops are the models the computer at home runs
   * (and Frameleaf Cloud); the chosen stop is the model the request names, the kind of restoration it
   * does, and where it runs.
   */
  let enhanceStopId = $state<string | null>(null);
  /** The computer at home that takes the work: one that would right now, this server first. */
  const enhanceLocal = $derived(
    destinations.find((candidate) => candidate.kind !== MlDestinationKind.FrameleafCloud && candidate.available) ??
      destinations.find(
        (candidate) => candidate.kind !== MlDestinationKind.FrameleafCloud && candidate.models.length > 0,
      ) ??
      null,
  );
  const enhanceGpu = $derived(
    enhanceLocal?.gpu
      ? { name: enhanceLocal.gpu.name, vramGb: Math.round(enhanceLocal.gpu.memoryTotalBytes / 1e9) }
      : null,
  );
  const enhanceRoute = $derived(options?.route ?? 'local');
  const enhanceSliderStops = $derived(enhanceStops({ home: enhanceLocal, mode, route: enhanceRoute }));
  const enhanceStop = $derived(enhanceSliderStops.find((stop) => stop.id === enhanceStopId) ?? null);
  const enhanceRunsOn = $derived(enhanceStop?.runsOn ?? null);
  /** Frameleaf Cloud's verdict on the work the Enhance card or Smooth motion would send. */
  const cloudRow = (current: AssetRestorationOptionsDto | null) =>
    current?.destinations.find((candidate) => candidate.kind === MlDestinationKind.FrameleafCloud) ?? null;
  const refusalOf = (destination: AssetRestorationDestinationDto | null) => {
    const kind = cloudRefusalKind(destination);
    return kind ? { kind, destination } : null;
  };
  const cloudRefusal = $derived(refusalOf(cloudRow(options)));

  /** On the Enhance card the slider decides; a blue stop stays one even before Cloud is set up. */
  const onCloud = $derived(enhance ? enhanceRunsOn === 'cloud' : selected?.kind === MlDestinationKind.FrameleafCloud);
  /**
   * Frameleaf Cloud restores at 2× or 4×; the same size is a job for this server or the network, unless its model
   * makes less than 4K (FL-2419).
   */
  const cloudUpscale = $derived(chosenUpscale === 1 && !outputSizes ? null : chosenUpscale);
  const canRequest = $derived(
    !!options &&
      !submitting &&
      !loadError &&
      (enhance && onCloud ? !!cloudUpscale && cloudRefusal?.kind !== 'other' : !!selected && selected.available) &&
      (!onCloud || !!cloudUpscale),
  );
  // The slider starts on a ready model of the kind the server starts on, else the first that can be chosen.
  $effect(() => {
    if (!enhance || !options || enhanceStopId) {
      return;
    }
    const start = initialEnhanceStop(
      enhanceSliderStops,
      untrack(() => mode),
    );
    if (start) {
      chooseEnhanceStop(start);
    }
  });
  /** A stop chooses its model, and the kind of restoration that model does. */
  const chooseEnhanceStop = (stop: EnhanceStop) => {
    enhanceStopId = stop.id;
    if (stop.mode && stop.mode !== mode) {
      mode = stop.mode;
    }
  };
  /*
   * FL-423: in the full form (videos), a model is chosen only when the chosen computer offers more than
   * one ready model for this kind of restoration; with one, the computer uses it anyway.
   */
  let formModelId = $state<string | null>(null);
  const formModels = $derived((selected?.models ?? []).filter((model) => model.mode === mode && model.available));
  const formModel = $derived(
    formModels.length > 1 ? (formModels.find((model) => model.id === formModelId) ?? formModels[0]) : null,
  );
  /** The model the request names, or null to leave the choice to the computer. */
  const requestedModel = $derived(enhance ? (enhanceStop?.model ?? null) : (formModel?.id ?? null));
  // The stop decides the destination: a blue stop is Frameleaf Cloud, any other the home destination.
  $effect(() => {
    if (!enhance) {
      return;
    }
    destinationId =
      enhanceRunsOn === 'cloud' ? cloudDestinationId : enhanceRunsOn === 'local' ? (enhanceLocal?.id ?? null) : null;
  });
  const canSmoothLocally = $derived(smoothRunsOn === 'local' && !!smoothLocal && !submitting);
  /** The model the computer at home is told to use for Smooth motion, as it reported it. */
  const smoothLocalModel = $derived(smoothLocal ? reportedSmoothModel(smoothModelId, smoothLocal.models) : null);
  const canSmoothOnCloud = $derived(smoothRunsOn === 'cloud' && !!options);
  const previewEstimate = $derived(selected ? formatEstimateSeconds(selected.estimate.previewSeconds, $locale) : null);
  const fullEstimate = $derived(selected ? formatEstimateSeconds(selected.estimate.fullSeconds, $locale) : null);

  const region = $derived.by((): RestorationRegion => {
    const base = regionChoice === 'crop' && crop && cropUsable ? regionFromCrop(crop) : { ...CENTRE_REGION };
    if (isVideo && startSeconds !== null) {
      return { ...base, startSeconds };
    }
    return base;
  });

  const maxStart = $derived(
    options?.durationSeconds && options.previewSeconds
      ? Math.max(0, options.durationSeconds - options.previewSeconds)
      : 0,
  );

  /* Loading --------------------------------------------------------------- */
  const loadList = async () => {
    list = await getAssetRestorations({ id: assetId });
    if (anyRestorationBusy(list.items)) {
      schedulePoll();
    }
  };

  /** Only the answer for the latest mode and upscale is shown, whatever order the answers arrive in. */
  let optionsRequest = 0;
  const loadOptions = async (nextMode: AssetRestorationMode, nextUpscale: RestorationUpscale) => {
    const request = ++optionsRequest;
    optionsPending = true;
    try {
      const next = await getAssetRestorationOptions({ id: assetId, mode: nextMode, upscale: nextUpscale });
      if (request !== optionsRequest) {
        return;
      }
      options = next;
      destinationId = defaultDestinationId(
        next.destinations,
        untrack(() => destinationId),
      );
    } finally {
      if (request === optionsRequest) {
        optionsPending = false;
      }
    }
  };

  /** Set on destroy: a list read still on its way must not start a new poll for a closed panel. */
  let destroyed = false;
  const schedulePoll = () => {
    clearTimeout(pollTimer);
    if (destroyed) {
      return;
    }
    pollTimer = setTimeout(
      () =>
        void (async () => {
          try {
            await loadList();
          } catch (error) {
            handleError(error, $t('frameleaf_restoration_load_error'));
          }
        })(),
      RESTORATION_POLL_MS,
    );
  };

  const loadSmoothOptions = async () => {
    if (isVideo) {
      smoothOptions = await getAssetRestorationOptions({ id: assetId, mode: AssetRestorationMode.SmoothMotion });
      await loadCloudCatalog();
    }
  };

  /** Administrators read Frameleaf Cloud's own list; it is what the blue Smooth motion stops offer. */
  const loadCloudCatalog = async () => {
    try {
      cloudCatalog = authManager.user.isAdmin ? (await loadCloudModelData(await getCloudMlStatus())).catalog : null;
    } catch {
      cloudCatalog = null;
    } finally {
      cloudCatalogRead = true;
    }
  };

  /**
   * What running a blue stop takes: whatever Frameleaf Cloud still needs opens the set-up sheet and the job
   * carries on after it; work kept at home under Where work runs moves to Both for an administrator.
   */
  const runOnCloud = async (
    kind: 'enhance' | 'smooth',
    start: (destinationId: string) => void,
    afterSetup = false,
    routeMoved = false,
  ): Promise<void> => {
    const current = kind === 'smooth' ? smoothOptions : options;
    const row: 'upscale' | 'restoration' | 'interpolation' =
      kind === 'smooth' ? 'interpolation' : isVideo ? 'restoration' : 'upscale';
    const refusal = refusalOf(cloudRow(current));
    if (refusal?.kind === 'setup' && !afterSetup) {
      getCloudManager.open('processing', {
        onDone: () => void reloadAfterSetup().then(() => runOnCloud(kind, start, true)),
      });
      return;
    }
    if (current?.route === 'local') {
      if (routeMoved) {
        // Moved once and still reads Local only (the options may not have loaded): stop here, don't write again.
        announce = $t('frameleaf_model_route_failed');
        toastManager.warning(announce);
        return;
      }
      if (!authManager.user.isAdmin) {
        announce = $t('frameleaf_cloud_route_admin_only');
        toastManager.warning(announce);
        return;
      }
      try {
        await allowCloudFor(row);
      } catch (error) {
        handleError(error, $t('frameleaf_model_route_failed'));
        return;
      }
      await reloadAfterSetup();
      return runOnCloud(kind, start, afterSetup, true);
    }
    const cloud = cloudRow(current);
    if (!cloud?.available) {
      if (cloud) {
        announce = refusalText(cloud);
        toastManager.warning(announce);
      }
      return;
    }
    start(cloud.id);
  };

  const reloadAfterSetup = async () => {
    try {
      await Promise.all([loadOptions(mode, upscale), loadSmoothOptions()]);
    } catch (error) {
      handleError(error, $t('frameleaf_restoration_load_error'));
    }
  };

  /** The real reason Frameleaf Cloud won't take this work, in the words of its refusal. */
  const refusalText = (destination: AssetRestorationDestinationDto) =>
    destination.refusal
      ? `${$t(mlRefusalLabelKey(destination.refusal))}${destination.refusalDetail ? ` ${destination.refusalDetail}` : ''}`
      : $t('frameleaf_enhance_cloud_unavailable');

  onMount(async () => {
    stopActivity = activitySession.watch();
    stopConfigWatch = eventManager.on({
      SystemConfigUpdate: (config) => {
        if (typeof config.editing?.restoration?.smoothMotionEnabled === 'boolean') {
          smoothMotionEnabled = config.editing.restoration.smoothMotionEnabled;
        }
      },
    });
    void Promise.resolve(getUserConfig())
      .then((config) => {
        if (typeof config?.editing?.restoration?.smoothMotionEnabled === 'boolean') {
          smoothMotionEnabled = config.editing.restoration.smoothMotionEnabled;
        }
      })
      .catch(() => {});
    // VIEWER-P6 (Editor.jsx:1904): Enhance & upscale enlarges up to 4×, capped at 4K by the server.
    if (enhance) {
      upscale = 4;
      optionsKey = `${mode}:${upscale}`;
    }
    try {
      const results = await Promise.all([
        loadList(),
        loadOptions(
          untrack(() => mode),
          untrack(() => upscale),
        ),
        loadSmoothOptions(),
        // FL-2239: the hardware check is an administrator's; a member's editor asks nothing
        readHardwareCheck(),
      ]);
      hardware = results[3];
    } catch (error) {
      loadError = $t('frameleaf_restoration_load_error');
      handleError(error, loadError);
    }
  });

  onDestroy(() => {
    destroyed = true;
    clearTimeout(pollTimer);
    stopActivity?.();
    stopConfigWatch?.();
    onCompare(null);
  });

  // The output size and each destination's admission depend on the mode's workload and the upscale.
  let optionsKey = `${mode}:${upscale}`;
  $effect(() => {
    const key = `${mode}:${upscale}`;
    if (key === optionsKey || !options) {
      return;
    }
    optionsKey = key;
    void loadOptions(mode, upscale).catch((error) => handleError(error, $t('frameleaf_restoration_load_error')));
  });

  /* Actions --------------------------------------------------------------- */
  const replace = (updated: AssetRestorationResponseDto) => {
    if (!list) {
      return;
    }
    list = { ...list, items: list.items.map((item) => (item.id === updated.id ? updated : item)) };
  };

  const openCloudJob = (next: CloudJobRequest) => {
    cloudJob = next;
    cloudJobOpen = true;
  };

  const cloudJobSubmitted = () => {
    announce = $t('frameleaf_cloud_job_sent');
    toastManager.primary(announce);
    void loadList().catch((error) => handleError(error, $t('frameleaf_restoration_load_error')));
    schedulePoll();
  };

  const openRestorationJob = (cloudDestination: string, factor: RestorationUpscale) =>
    openCloudJob({
      title: $t('frameleaf_cloud_job_title_restoration_preview'),
      summary: [
        $t(restorationModeKey(mode)),
        upscaleLabel(factor, outputSize, options?.sourceWidth),
        $t('frameleaf_cloud_job_preview'),
      ].join(' · '),
      request: {
        assetId,
        destinationId: cloudDestination,
        purpose: CloudMlJobPurpose.Restoration,
        stage: CloudMlJobStage.Preview,
        mode,
        upscale: factor,
        keepGrain,
        region,
      },
    });

  const requestPreview = async () => {
    if (!canRequest) {
      return;
    }
    if (onCloud && cloudUpscale) {
      const factor = cloudUpscale;
      await (enhance
        ? runOnCloud('enhance', (id) => openRestorationJob(id, factor))
        : destinationId
          ? openRestorationJob(destinationId, factor)
          : undefined);
      return;
    }
    if (!destinationId) {
      return;
    }
    submitting = true;
    try {
      const created = await requestAssetRestoration({
        id: assetId,
        assetRestorationRequestDto: {
          mode,
          ...(requestedModel && { model: requestedModel }),
          upscale,
          keepGrain,
          destinationId,
          region,
        },
      });
      list = {
        assetId,
        currentRestorationId: list?.currentRestorationId ?? null,
        items: [created, ...items],
      };
      announce = $t('frameleaf_restoration_preview_queued', { values: { revision: created.revision } });
      toastManager.primary(announce);
      void activitySession.refresh();
      schedulePoll();
    } catch (error) {
      handleError(error, $t('frameleaf_restoration_request_error'));
    } finally {
      submitting = false;
    }
  };

  const run = async (item: AssetRestorationResponseDto, action: () => Promise<unknown>, failure: string) => {
    busyId = item.id;
    try {
      await action();
    } catch (error) {
      handleError(error, failure);
    } finally {
      busyId = null;
    }
  };

  /** Smooth motion preview on this server or a home-network worker (FL-162), saved as a new version. */
  const requestLocalSmoothMotion = async () => {
    if (!canSmoothLocally || !smoothLocal) {
      return;
    }
    submitting = true;
    try {
      const created = await requestAssetRestoration({
        id: assetId,
        assetRestorationRequestDto: {
          mode: AssetRestorationMode.SmoothMotion,
          upscale: 1,
          smoothMotionFactor: smoothFactor,
          keepGrain: false,
          destinationId: smoothLocal.id,
          region,
          ...(smoothLocalModel && { model: smoothLocalModel }),
        },
      });
      list = {
        assetId,
        currentRestorationId: list?.currentRestorationId ?? null,
        items: [created, ...items],
      };
      announce = $t('frameleaf_restoration_preview_queued', { values: { revision: created.revision } });
      toastManager.primary(announce);
      void activitySession.refresh();
      schedulePoll();
    } catch (error) {
      handleError(error, $t('frameleaf_restoration_request_error'));
    } finally {
      submitting = false;
    }
  };

  /** Smooth motion preview on Frameleaf Cloud: the same clip a restoration preview would use. */
  const requestSmoothMotion = () =>
    runOnCloud('smooth', (cloudDestination) =>
      openCloudJob({
        title: $t('frameleaf_cloud_job_title_smooth_motion_preview'),
        summary: [
          $t('frameleaf_restoration_smooth_motion_factor', { values: { factor: smoothFactor } }),
          $t('frameleaf_cloud_job_preview'),
        ].join(' · '),
        modelSku: cloudStopSku(smoothModelId),
        request: {
          assetId,
          destinationId: cloudDestination,
          purpose: CloudMlJobPurpose.SmoothMotion,
          stage: CloudMlJobStage.Preview,
          factor: smoothFactor,
          region,
        },
      }),
    );

  const isCloudItem = (item: AssetRestorationResponseDto) => item.destinationKind === MlDestinationKind.FrameleafCloud;

  const fullJobRequest = (item: AssetRestorationResponseDto): CloudMlJobEstimateRequestDto => ({
    assetId,
    destinationId: item.destinationId!,
    purpose:
      item.mode === AssetRestorationMode.SmoothMotion ? CloudMlJobPurpose.SmoothMotion : CloudMlJobPurpose.Restoration,
    stage: CloudMlJobStage.Full,
    restorationId: item.id,
  });

  const openFullJob = (item: AssetRestorationResponseDto) =>
    openCloudJob({
      title: $t(
        item.mode === AssetRestorationMode.SmoothMotion
          ? 'frameleaf_cloud_job_title_smooth_motion_full'
          : 'frameleaf_cloud_job_title_restoration_full',
      ),
      summary: itemTitle(item),
      request: fullJobRequest(item),
    });

  /*
   * A reviewed Cloud preview shows the price of the whole job on its Accept button's row; pressing Accept
   * at that price is the one confirmation. A price that went up since asks again, and so does an upscale
   * the 64 MP output cap lowered or a version smaller than the original, which the row doesn't say.
   */
  let fullQuotes = $state<Record<string, CloudMlJobEstimateResponseDto>>({});
  const quotesAsked = new Set<string>();
  $effect(() => {
    for (const item of items) {
      if (canDecideRestoration(item.status) && isCloudItem(item) && item.destinationId && !quotesAsked.has(item.id)) {
        quotesAsked.add(item.id);
        void (async () => {
          try {
            const quote = await estimateCloudMlJob({ cloudMlJobEstimateRequestDto: fullJobRequest(item) });
            fullQuotes = { ...fullQuotes, [item.id]: quote };
          } catch {
            // no price to show: Accept opens the confirmation, which says why
          }
        })();
      }
    }
  });

  const accept = async (item: AssetRestorationResponseDto) => {
    if (!isCloudItem(item) || !item.destinationId) {
      await acceptLocal(item);
      return;
    }
    const seen = fullQuotes[item.id];
    if (!seen || seen.refusal || !seen.permission.canConfirm) {
      openFullJob(item);
      return;
    }
    await run(
      item,
      async () => {
        const quote = estimateLive(seen)
          ? seen
          : await estimateCloudMlJob({ cloudMlJobEstimateRequestDto: fullJobRequest(item) });
        if (
          quote.refusal ||
          !quote.permission.canConfirm ||
          quote.p90Usd > seen.p90Usd ||
          quote.upscale?.lowered ||
          quote.versionSize?.smaller
        ) {
          openFullJob(item);
          return;
        }
        try {
          await createCloudMlJob({
            cloudMlJobCreateDto: {
              estimateId: quote.estimateId,
              consentVersion: quote.consent.version,
              acknowledgeDataLeaves: true,
            },
          });
        } catch {
          // the confirmation estimates again and says what changed
          openFullJob(item);
          return;
        }
        cloudJobSubmitted();
        void activitySession.refresh();
      },
      $t('frameleaf_restoration_accept_error'),
    );
  };

  const acceptLocal = (item: AssetRestorationResponseDto) =>
    run(
      item,
      async () => {
        replace(await acceptAssetRestoration({ id: assetId, restorationId: item.id }));
        announce = $t('frameleaf_restoration_accepted', { values: { revision: item.revision } });
        toastManager.primary(announce);
        void activitySession.refresh();
        schedulePoll();
      },
      $t('frameleaf_restoration_accept_error'),
    );

  const reject = (item: AssetRestorationResponseDto) =>
    run(
      item,
      async () => {
        replace(await rejectAssetRestoration({ id: assetId, restorationId: item.id }));
        if (compareId === item.id) {
          clearCompare();
        }
        announce = $t('frameleaf_restoration_rejected', { values: { revision: item.revision } });
      },
      $t('frameleaf_restoration_reject_error'),
    );

  const discard = async (item: AssetRestorationResponseDto) => {
    const confirmed = await confirmFrameleaf({
      title: $t('frameleaf_restoration_discard_title'),
      prompt: $t('frameleaf_restoration_discard_prompt', { values: { revision: item.revision } }),
      confirmText: $t('frameleaf_restoration_discard_confirm'),
      danger: true,
    });
    if (!confirmed) {
      return;
    }
    await run(
      item,
      async () => {
        await discardAssetRestoration({ id: assetId, restorationId: item.id });
        if (compareId === item.id) {
          clearCompare();
        }
        if (item.isCurrent) {
          onCurrentChanged?.();
        }
        await loadList();
        void activitySession.refresh();
      },
      $t('frameleaf_restoration_discard_error'),
    );
  };

  const cancel = (item: AssetRestorationResponseDto) =>
    run(
      item,
      async () => {
        if (!item.activeOperationId) {
          return;
        }

        await activitySession.cancel(item.activeOperationId);
        schedulePoll();
      },
      $t('frameleaf_restoration_cancel_error'),
    );

  const retry = (item: AssetRestorationResponseDto) =>
    run(
      item,
      async () => {
        const operationId = retryOperationIdFor(item);
        if (operationId) {
          await activitySession.retry(operationId);
          announce = $t('frameleaf_restoration_retry_queued', { values: { revision: item.revision } });
          schedulePoll();
        }
      },
      $t('frameleaf_restoration_retry_error'),
    );

  const useAsCurrent = (item: AssetRestorationResponseDto | null) =>
    run(
      item ?? items[0],
      async () => {
        list = await setCurrentAssetRestoration({
          id: assetId,
          assetRestorationSelectDto: item ? { restorationId: item.id } : {},
        });
        onCurrentChanged?.();
        announce = item
          ? $t('frameleaf_restoration_now_current', { values: { revision: item.revision } })
          : $t('frameleaf_restoration_original_current');
        toastManager.primary(announce);
      },
      $t('frameleaf_restoration_select_error'),
    );

  /* Comparison ------------------------------------------------------------ */
  const clearCompare = () => {
    compareId = null;
    onCompare(null);
  };

  /** FL-955: a Repair or Suggested colours preview says which it is, and that colours are a guess. */
  const photoPreviewTag = (item: AssetRestorationResponseDto) => {
    if (item.operation === AssetRestorationOperation.Repair) {
      return $t('frameleaf_repair_tag_repair');
    }
    return item.operation === AssetRestorationOperation.Colourise ? $t('frameleaf_repair_tag_colourise') : null;
  };

  const compare = (item: AssetRestorationResponseDto) => {
    const kind = compareKindFor(item);
    if (!kind || compareId === item.id) {
      clearCompare();
      return;
    }
    compareId = item.id;
    const cacheKey = item.updatedAt;
    if (kind === 'preview') {
      onCompare({
        before: restorationFileUrl(assetId, item.id, AssetRestorationFileKind.Before, cacheKey),
        after: restorationFileUrl(assetId, item.id, AssetRestorationFileKind.After, cacheKey),
        isVideo,
        beforeLabel: item.operation ? $t('frameleaf_editor_version_original') : $t('frameleaf_editor_before'),
        afterLabel: photoPreviewTag(item) ?? $t('frameleaf_restoration_after_preview'),
      });
      return;
    }
    onCompare({
      before: isVideo
        ? getAssetPlaybackUrl({ id: assetId, cacheKey: asset.thumbhash })
        : getAssetMediaUrl({ id: assetId, size: AssetMediaSize.Preview, cacheKey: asset.thumbhash, edited: false }),
      after: restorationFileUrl(
        assetId,
        item.id,
        isVideo ? AssetRestorationFileKind.Result : AssetRestorationFileKind.ResultPreview,
        cacheKey,
      ),
      isVideo,
      beforeLabel: $t('frameleaf_editor_version_original'),
      afterLabel: $t('frameleaf_restoration_after_result'),
    });
  };

  /* Presentation ---------------------------------------------------------- */
  const progressFor = (item: AssetRestorationResponseDto): number | null => {
    if (!item.activeOperationId) {
      return null;
    }
    const operation = activitySession.operations.find((candidate) => candidate.id === item.activeOperationId);
    if (!operation || (Number(operation.totalUnits ?? 0) <= 0 && operation.progress <= 0)) {
      return null;
    }
    return Math.max(0, Math.min(100, Math.round(operation.progress)));
  };

  /** "Use current frame": the preview clip starts at the stage's playhead, kept inside the video. */
  const useCurrentFrame = () => {
    const seconds = currentFrameSeconds?.();
    if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) {
      announce = $t('frameleaf_restoration_no_current_frame');
      return;
    }
    startSeconds = Math.max(0, Math.min(maxStart, Math.round(seconds * 2) / 2));
    announce = $t('frameleaf_restoration_clip_from_frame', { values: { seconds: startSeconds } });
  };

  /** "2×" or "Same size"; a version made smaller than its original is named by its own size. */
  const upscaleLabel = (
    factor: RestorationUpscale,
    size?: { width: number; height: number } | null,
    sourceWidth?: number,
  ) =>
    size && isSmaller(size, sourceWidth)
      ? $t('frameleaf_restoration_output_dimensions', { values: { width: size.width, height: size.height } })
      : factor === 1
        ? $t('frameleaf_restoration_upscale_same')
        : $t('frameleaf_restoration_upscale_times', { values: { factor } });

  /** FL-955: "Repaired" or "Suggested colours", numbered from the second one on. */
  const photoVersionName = (item: AssetRestorationResponseDto) => {
    const name =
      item.operation === AssetRestorationOperation.Repair
        ? $t('frameleaf_repair_version_repair')
        : $t('frameleaf_repair_version_colourise');
    const number = items.filter(
      (other) => other.operation === item.operation && other.revision <= item.revision,
    ).length;
    return number > 1 ? `${name} ${number}` : name;
  };

  const isPhotoOperation = (item: AssetRestorationResponseDto) =>
    item.operation === AssetRestorationOperation.Repair || item.operation === AssetRestorationOperation.Colourise;

  const enhanceTitle = (item: AssetRestorationResponseDto) =>
    item.mode === AssetRestorationMode.SmoothMotion
      ? $t('frameleaf_restoration_item_title_smooth_motion', {
          values: { revision: item.revision, factor: item.smoothMotionFactor ?? item.upscale },
        })
      : $t('frameleaf_restoration_item_title', {
          values: {
            revision: item.revision,
            mode: $t(restorationModeKey(item.mode)),
            upscale: upscaleLabel(
              item.upscale as RestorationUpscale,
              isCloudItem(item) && item.outputWidth && item.outputHeight
                ? { width: item.outputWidth, height: item.outputHeight }
                : null,
              item.sourceWidth,
            ),
          },
        });

  const itemTitle = (item: AssetRestorationResponseDto) =>
    isPhotoOperation(item) ? photoVersionName(item) : enhanceTitle(item);

  const formatDate = (value: string | null) =>
    value
      ? formatDateTime(
          new Date(value),
          { year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' },
          $locale ?? 'default',
        )
      : '';
</script>

{#snippet job(icon: string, label: string, body: Snippet, open = false)}
  {#if folded}
    <details class="fl2-job" name="fl2-enhance-job" {open}>
      <summary>
        <Icon {icon} size="20" />
        <span>{label}</span>
        <Icon icon={mdiChevronDown} size="20" />
      </summary>
      {@render body()}
    </details>
  {:else}
    {@render body()}
  {/if}
{/snippet}

{#snippet upscaleCard()}
  <!-- VIEWER-P6 (Editor.jsx:1872-1924): one card, one slider, one button, in household words. -->
  <div class="ed-toggle ed-cloud" data-testid="restoration-enhance">
    <strong>
      <Icon icon={mdiImageSizeSelectLarge} size="16" />
      {$t('frameleaf_enhance_title')}
    </strong>
    <p class="rs-lead">{$t('frameleaf_enhance_lead')}</p>
    {#if loadError}
      <p class="ed-empty">{loadError}</p>
    {:else if !options}
      <p class="rs-help" aria-busy="true">{$t('loading')}</p>
    {:else}
      {@const desktopMatch = enhanceLocal
        ? (desktopFleet.find((item) => item.name === enhanceLocal.name) ?? null)
        : null}
      {@const proPackNeeded = !enhanceLocal && desktopFleet.some((item) => !item.proPack)}
      <RestorationModelSlider
        stops={enhanceSliderStops}
        value={enhanceStopId}
        label={$t('frameleaf_enhance_model')}
        computer={enhanceLocal && enhanceLocal.kind !== MlDestinationKind.Local ? enhanceLocal.name : null}
        gpu={enhanceGpu}
        desktopSleeping={!!desktopMatch?.sleeping}
        {proPackNeeded}
        noLocalReason={$t('frameleaf_enhance_no_local')}
        disabled={optionsPending}
        onChange={chooseEnhanceStop}
      />
    {/if}
    {#if isFaceModelStop(enhanceStop)}
      <!-- Owner, 2026-11-22: on the face model only, never on SeedVR2. -->
      <p class="rs-warning" role="status" data-testid="enhance-face-warning">
        {$t('frameleaf_enhance_face_warning')}
      </p>
    {/if}
    <div class="rs-actions">
      <button type="button" class="ed-button primary" disabled={!canRequest} onclick={requestPreview}>
        <Icon icon={onCloud ? mdiCloudOutline : mdiServerOutline} size="18" />
        {#if submitting}
          {$t('frameleaf_restoration_requesting')}
        {:else if onCloud}
          {$t('frameleaf_enhance_run_cloud')}
        {:else if selected && selected.kind !== MlDestinationKind.Local}
          {$t('frameleaf_enhance_run_on', { values: { name: selected.name } })}
        {:else}
          {$t('frameleaf_enhance_run_here')}
        {/if}
      </button>
      {#if onCloud && cloudRefusal?.kind === 'other' && cloudRefusal.destination}
        <p class="rs-warning" role="status">{refusalText(cloudRefusal.destination)}</p>
        {#if cloudRefusal.destination.refusal === MlAdmissionRefusal.BudgetExceeded || cloudRefusal.destination.refusal === MlAdmissionRefusal.WorkloadNotAllowed}
          <a class="rs-link" href={commandCenterUrl('cloud', 'cloud-processing')}
            >{$t('frameleaf_enhance_cloud_open_settings')}</a
          >
        {/if}
      {:else if onCloud && cloudRefusal?.kind === 'setup'}
        <p class="rs-help">{$t('frameleaf_enhance_cloud_setup')}</p>
      {:else if onCloud}
        <p class="rs-help">{$t('frameleaf_enhance_cloud_cost')}</p>
      {/if}
      <p class="rs-help">{$t('frameleaf_enhance_preview_help')}</p>
    </div>
  </div>
{/snippet}

{#snippet repairCard()}
  <RepairColouriseCard
    assetId={asset.id}
    {items}
    {busyId}
    {compareId}
    onCreated={(created) => {
      list = {
        assetId: asset.id,
        currentRestorationId: list?.currentRestorationId ?? null,
        items: [created, ...items],
      };
      void activitySession.refresh();
      schedulePoll();
    }}
    onSave={accept}
    onDiscard={reject}
    onCancel={cancel}
    onCompare={compare}
    onCloudPreview={(request) =>
      openCloudJob({
        title: $t('frameleaf_cloud_job_title_restoration_preview'),
        summary: $t('frameleaf_repair_title'),
        request,
      })}
  />
{/snippet}

<div class={subsection ? 'rs-subsection' : 'ed-panel-body'} data-testid="restoration-panel">
  {#if subsection}
    <h3 class="rs-subsection-title">{title ?? $t('frameleaf_restoration_title')}</h3>
  {:else}
    <div class="ed-panel-head">
      <h2>{title ?? $t('frameleaf_restoration_title')}</h2>
    </div>
  {/if}
  {#if enhance}
    {@render job(mdiImageSizeSelectLarge, $t('frameleaf_enhance_title'), upscaleCard, true)}
    {#if !isVideo}
      <!-- FL-955: under Enhance & upscale, photos only. -->
      {@render job(mdiAutoFix, $t('frameleaf_repair_title'), repairCard)}
    {/if}
  {:else}
    <p class="rs-lead">{$t('frameleaf_restoration_lead')}</p>

    <h3>{$t('frameleaf_restoration_mode')}</h3>
    <div class="ed-row" role="radiogroup" use:rovingFocus aria-label={$t('frameleaf_restoration_mode')}>
      {#each RESTORATION_MODES as candidate (candidate)}
        <button
          type="button"
          role="radio"
          class="ed-chip"
          aria-checked={mode === candidate}
          onclick={() => (mode = candidate)}
        >
          {$t(restorationModeKey(candidate))}
        </button>
      {/each}
    </div>
    <p class="rs-help">{$t(restorationModeHelpKey(mode))}</p>

    <h3>{$t('frameleaf_restoration_upscale')}</h3>
    <div class="ed-row" role="radiogroup" use:rovingFocus aria-label={$t('frameleaf_restoration_upscale')}>
      {#each offeredUpscales as factor (factor)}
        <button
          type="button"
          role="radio"
          class="ed-chip"
          aria-checked={chosenUpscale === factor}
          onclick={() => (upscale = factor)}
        >
          {upscaleLabel(
            factor,
            outputSizes?.find((size) => size.upscale === factor),
            options?.sourceWidth,
          )}
        </button>
      {/each}
    </div>
    {#if options && output}
      <p class="rs-help">
        {$t('frameleaf_restoration_output_size', { values: { width: output.width, height: output.height } })}
        {#if capped}
          · {$t('frameleaf_restoration_output_capped')}
        {/if}
      </p>
      {#if isSmaller(outputSize, options.sourceWidth)}
        <p class="rs-warning" role="status" data-testid="restoration-output-smaller">
          {$t('frameleaf_restoration_output_smaller', {
            values: { width: options.sourceWidth, height: options.sourceHeight },
          })}
        </p>
      {/if}
    {/if}
    <label class="rs-check">
      <input type="checkbox" bind:checked={keepGrain} />
      <span>{$t('frameleaf_restoration_keep_grain')}</span>
      <small>{$t('frameleaf_restoration_keep_grain_help')}</small>
    </label>

    <h3>{$t('frameleaf_restoration_preview_area')}</h3>
    <div class="ed-row" role="radiogroup" use:rovingFocus aria-label={$t('frameleaf_restoration_preview_area')}>
      <button
        type="button"
        role="radio"
        class="ed-chip"
        aria-checked={regionChoice === 'centre'}
        onclick={() => (regionChoice = 'centre')}
      >
        {$t('frameleaf_restoration_area_centre')}
      </button>
      <button
        type="button"
        role="radio"
        class="ed-chip"
        aria-checked={regionChoice === 'crop'}
        disabled={!cropUsable}
        title={cropUsable ? undefined : $t('frameleaf_restoration_area_crop_hint')}
        onclick={() => (regionChoice = 'crop')}
      >
        {$t('frameleaf_restoration_area_crop')}
      </button>
    </div>
    {#if isVideo && options}
      <label class="rs-field">
        <span>{$t('frameleaf_restoration_clip_start')}</span>
        <input
          type="number"
          min="0"
          max={maxStart}
          step="0.5"
          value={startSeconds ?? Math.round((maxStart / 2) * 2) / 2}
          oninput={(event) => {
            const value = Number(event.currentTarget.value);
            startSeconds = Number.isFinite(value) ? Math.max(0, Math.min(maxStart, value)) : null;
          }}
        />
      </label>
      <p class="rs-help">
        {$t('frameleaf_restoration_clip_help', { values: { seconds: options.previewSeconds ?? 5 } })}
      </p>
    {/if}

    <h3>{$t('frameleaf_restoration_destination')}</h3>
    {#if loadError}
      <p class="ed-empty">{loadError}</p>
    {:else if !options}
      <p class="rs-help" aria-busy="true">{$t('loading')}</p>
    {:else if destinations.length === 0}
      <p class="ed-empty">{$t('frameleaf_restoration_no_destinations')}</p>
    {:else}
      <label class="rs-field">
        <span>{$t('frameleaf_restoration_process_on')}</span>
        <select
          value={destinationId ?? ''}
          disabled={optionsPending}
          onchange={(event) => (destinationId = event.currentTarget.value || null)}
        >
          <option value="" disabled>{$t('frameleaf_restoration_choose_destination')}</option>
          {#each destinations as candidate (candidate.id)}
            <option value={candidate.id} disabled={!candidate.available}>
              {candidate.name} · {$t(destinationKindKey(candidate.kind))}{candidate.available
                ? ''
                : ` · ${$t('frameleaf_restoration_unavailable')}`}
            </option>
          {/each}
        </select>
      </label>
      {#if selected}
        {#if !selected.available && selected.refusal}
          <p class="rs-warning" role="status">
            {$t(mlRefusalLabelKey(selected.refusal))}{selected.refusalDetail ? ` ${selected.refusalDetail}` : ''}
          </p>
          {#if selected.refusal === MlAdmissionRefusal.EntitlementMissing || selected.refusal === MlAdmissionRefusal.WalletInsufficient}
            <button type="button" class="rs-button" onclick={() => getCloudManager.open('processing')}>
              {selected.refusal === MlAdmissionRefusal.WalletInsufficient
                ? $t('frameleaf_add_ai_credit')
                : $t('frameleaf_get_cloud')}
            </button>
          {/if}
        {:else if selected.leavesNetwork}
          <p class="rs-warning" role="status">
            <Icon icon={mdiCloudOutline} size="14" />
            {$t('frameleaf_restoration_leaves_network')}
          </p>
          <!-- FL-72: a cloud job's cost is only known once Frameleaf Cloud settles it. -->
          <p class="rs-help">{$t('frameleaf_restoration_cloud_cost_uncertain')}</p>
        {:else}
          <p class="rs-help">{$t('frameleaf_restoration_stays_on_network')}</p>
        {/if}
      {:else}
        <p class="rs-warning" role="status">{$t('frameleaf_restoration_pick_destination')}</p>
      {/if}
      {#if formModel}
        <h3>{$t('frameleaf_restoration_model')}</h3>
        <div class="ed-row" role="radiogroup" use:rovingFocus aria-label={$t('frameleaf_restoration_model')}>
          {#each formModels as candidate (candidate.id)}
            <button
              type="button"
              role="radio"
              class="ed-chip"
              aria-checked={formModel.id === candidate.id}
              onclick={() => (formModelId = candidate.id)}
            >
              {candidate.name}
            </button>
          {/each}
        </div>
      {/if}
      {#each destinations.filter((candidate) => !candidate.available && candidate.id !== destinationId) as refused (refused.id)}
        <p class="rs-help">
          {refused.name}: {refused.refusal
            ? $t(mlRefusalLabelKey(refused.refusal))
            : $t('frameleaf_restoration_unavailable')}
        </p>
      {/each}

      <h3>{$t('frameleaf_restoration_estimate')}</h3>
      {#if selected}
        <dl class="rs-facts">
          <dt>{$t('frameleaf_restoration_estimate_preview')}</dt>
          <dd>
            {previewEstimate
              ? $t('frameleaf_restoration_about', { values: { time: previewEstimate } })
              : $t('frameleaf_restoration_estimate_unmeasured')}
          </dd>
          <dt>{$t('frameleaf_restoration_estimate_full')}</dt>
          <dd>
            {fullEstimate
              ? $t('frameleaf_restoration_about', { values: { time: fullEstimate } })
              : $t('frameleaf_restoration_estimate_unmeasured')}
          </dd>
          <!-- Prototype Estimate (Studio.jsx:1619-1629): Output and Cloud cost. The output is the capped
             size the server will render; no charge is invented for a destination that leaves the network. -->
          {#if output}
            <dt>{$t('frameleaf_restoration_estimate_output')}</dt>
            <dd>
              {$t('frameleaf_restoration_output_dimensions', {
                values: { width: output.width, height: output.height },
              })}
            </dd>
          {/if}
          <dt>{$t('frameleaf_restoration_estimate_cloud_cost')}</dt>
          <dd>
            {onCloud
              ? $t('frameleaf_restoration_estimate_cost_on_confirm')
              : selected.leavesNetwork
                ? $t('frameleaf_restoration_estimate_unmeasured')
                : $t('frameleaf_restoration_estimate_cost_none')}
          </dd>
        </dl>
        <p class="rs-help">
          {selected.estimate.sampleCount > 0
            ? $t('frameleaf_restoration_estimate_basis', {
                values: { count: selected.estimate.sampleCount, days: selected.estimate.windowDays },
              })
            : $t('frameleaf_restoration_estimate_none_help')}
        </p>
      {:else}
        <p class="rs-help">{$t('frameleaf_restoration_estimate_pick')}</p>
      {/if}
    {/if}

    <!-- Prototype RestorePanel tools row (Studio.jsx:1632-1640): Loupe and, for video, Use current frame. -->
    <div class="ed-row">
      <button
        type="button"
        class="ed-chip"
        aria-pressed={loupe}
        data-testid="restoration-loupe-toggle"
        onclick={() => onLoupeChange?.(!loupe)}
      >
        <Icon icon={mdiMagnify} size="16" />
        {$t('frameleaf_restoration_loupe')}
      </button>
      {#if isVideo && currentFrameSeconds}
        <button type="button" class="ed-chip" disabled={!options} onclick={useCurrentFrame}>
          <Icon icon={mdiRefresh} size="16" />
          {$t('frameleaf_restoration_use_current_frame')}
        </button>
      {/if}
    </div>
    <div class="rs-actions">
      <button type="button" class="ed-button primary" disabled={!canRequest} onclick={requestPreview}>
        <Icon icon={onCloud ? mdiCloudOutline : isVideo ? mdiPlayCircleOutline : mdiAutoFix} size="18" />
        {#if submitting}
          {$t('frameleaf_restoration_requesting')}
        {:else if onCloud}
          {$t('frameleaf_restoration_estimate_on_cloud')}
        {:else if isVideo}
          {$t('frameleaf_restoration_preview_seconds', { values: { seconds: options?.previewSeconds ?? 5 } })}
        {:else}
          {$t('frameleaf_restoration_request_preview')}
        {/if}
      </button>
      {#if onCloud && !cloudUpscale}
        <p class="rs-warning" role="status">{$t('frameleaf_restoration_cloud_needs_upscale')}</p>
      {/if}
      <p class="rs-help">{$t('frameleaf_restoration_request_help')}</p>
    </div>
  {/if}

  {#if isVideo && smoothMotionEnabled}
    <!--
      FL-162 Smooth motion (prototype FrameMethod): in-between frames, preview first, saved as a new
      version. The model slider (FL-159) shows where each model runs here: this server or your GPU runs
      RIFE locally, a blue stop is its own Frameleaf Cloud job confirmed with its estimate.
    -->
    <h3>{$t('frameleaf_restoration_mode_smooth_motion')}</h3>
    <p class="rs-help">{$t('frameleaf_restoration_mode_smooth_motion_help')}</p>
    <div
      class="ed-row"
      role="radiogroup"
      use:rovingFocus
      aria-label={$t('frameleaf_restoration_smooth_motion_factor_label')}
    >
      {#each SMOOTH_MOTION_FACTORS as factor (factor)}
        <button
          type="button"
          role="radio"
          class="ed-chip"
          aria-checked={smoothFactor === factor}
          onclick={() => (smoothFactor = factor)}
        >
          {$t('frameleaf_restoration_smooth_motion_factor', { values: { factor } })}
        </button>
      {/each}
    </div>
    {#if smoothOptions}
      <ModelSlider
        workload="interpolation"
        value={smoothModelId}
        gpu={smoothGpu}
        {desktopFleet}
        route={smoothSliderRoute}
        cloudStops={smoothCloudStops}
        label={$t('frameleaf_restoration_smooth_motion_model')}
        hideLegend
        localDisabledReason={smoothLocal ? '' : $t('frameleaf_restoration_smooth_motion_no_local')}
        onChange={(id, state) => {
          smoothModelId = id;
          smoothRunsOn = state.runsOn;
        }}
      />
    {/if}
    <div class="rs-actions" data-testid="restoration-smooth-motion">
      {#if smoothRunsOn === 'cloud'}
        <button type="button" class="ed-button" disabled={!canSmoothOnCloud} onclick={() => void requestSmoothMotion()}>
          <Icon icon={mdiCloudOutline} size="18" />
          {$t('frameleaf_restoration_smooth_motion_estimate')}
        </button>
        <p class="rs-help">
          {cloudDestinationId
            ? $t('frameleaf_restoration_smooth_motion_cloud_only')
            : $t('frameleaf_enhance_cloud_setup')}
        </p>
      {:else}
        <button type="button" class="ed-button" disabled={!canSmoothLocally} onclick={requestLocalSmoothMotion}>
          <Icon icon={mdiPlayCircleOutline} size="18" />
          {$t('frameleaf_restoration_smooth_motion_preview', {
            values: { seconds: smoothOptions?.previewSeconds ?? 5 },
          })}
        </button>
        <p class="rs-help">
          {smoothLocal
            ? $t('frameleaf_restoration_smooth_motion_on', { values: { name: smoothLocal.name } })
            : $t('frameleaf_restoration_smooth_motion_no_local')}
        </p>
      {/if}
    </div>
  {/if}

  <h3>{$t('frameleaf_restoration_versions')}</h3>
  {#if list && list.currentRestorationId}
    <div class="ed-row">
      <button type="button" class="ed-chip" disabled={busyId !== null} onclick={() => useAsCurrent(null)}>
        {$t('frameleaf_restoration_use_original')}
      </button>
    </div>
  {/if}
  {#if items.length === 0 && list}
    <p class="ed-empty">{$t('frameleaf_restoration_none')}</p>
  {/if}
  {#each items as item (item.id)}
    {@const tone = restorationStatusTone(item.status)}
    {@const progress = progressFor(item)}
    {@const partialKeptUntil = abandonedResultKeptUntil(item)}
    <div class={['ed-version', item.isCurrent && 'current']}>
      <strong>{itemTitle(item)}</strong>
      <span
        class={['ed-status', tone === 'busy' && 'busy', tone === 'failed' && 'failed', tone === 'neutral' && 'muted']}
      >
        {item.isCurrent ? $t('frameleaf_restoration_playing_this') : $t(restorationStatusKey(item.status))}
      </span>
      <small>
        {item.destinationName}{item.modelName ? ` · ${item.modelName}` : ''}{item.outputWidth && item.outputHeight
          ? ` · ${item.outputWidth} × ${item.outputHeight}`
          : ''} · {formatDate(item.createdAt)}
      </small>
      {#if isRestorationBusy(item.status)}
        <progress
          class="rs-progress"
          max="100"
          value={progress ?? undefined}
          aria-label={$t('frameleaf_restoration_progress_for', { values: { revision: item.revision } })}
        ></progress>
      {/if}
      {#if item.error}
        <small class="rs-error">{item.error}</small>
      {/if}
      {#if item.status === 'preview_ready' && item.previewExpiresAt}
        <small
          >{$t('frameleaf_restoration_preview_kept_until', {
            values: { date: formatDate(item.previewExpiresAt) },
          })}</small
        >
      {/if}
      {#if partialKeptUntil}
        <!-- FL-115 result retention: a stopped full render keeps its finished chunks for a while. -->
        <small data-testid="restoration-result-kept-until"
          >{$t('frameleaf_restoration_partial_kept_until', {
            values: { date: formatDate(partialKeptUntil) },
          })}</small
        >
      {/if}
      {#if canDecideRestoration(item.status) && isCloudItem(item) && fullQuotes[item.id] && !fullQuotes[item.id].refusal}
        <small data-testid="restoration-full-price"
          >{$t('frameleaf_restoration_accept_price', {
            values: {
              range: estimateRange(fullQuotes[item.id].p50Usd, fullQuotes[item.id].p90Usd),
              kind: isVideo ? 'video' : 'photo',
            },
          })}</small
        >
      {/if}
      <div class="ed-row">
        {#if compareKindFor(item)}
          <button type="button" class="ed-chip" aria-pressed={compareId === item.id} onclick={() => compare(item)}>
            <Icon icon={mdiCompare} size="16" />
            {$t('frameleaf_restoration_compare')}
          </button>
        {/if}
        {#if canDecideRestoration(item.status)}
          <button type="button" class="ed-chip accent" disabled={busyId === item.id} onclick={() => accept(item)}>
            <Icon icon={mdiCheck} size="16" />
            {isVideo ? $t('frameleaf_restoration_restore_full_video') : $t('frameleaf_restoration_accept')}
          </button>
          <button type="button" class="ed-chip" disabled={busyId === item.id} onclick={() => reject(item)}>
            {$t('frameleaf_restoration_reject')}
          </button>
        {/if}
        {#if isRestorationBusy(item.status) && item.activeOperationId}
          <button type="button" class="ed-chip" disabled={busyId === item.id} onclick={() => cancel(item)}>
            <Icon icon={mdiStop} size="16" />
            {$t('cancel')}
          </button>
        {/if}
        {#if retryOperationIdFor(item) && !isCloudItem(item)}
          <button type="button" class="ed-chip" disabled={busyId === item.id} onclick={() => retry(item)}>
            <Icon icon={mdiRefresh} size="16" />
            {$t('retry')}
          </button>
        {/if}
        {#if canSelectRestoration(item) && !item.isCurrent}
          <button type="button" class="ed-chip accent" disabled={busyId !== null} onclick={() => useAsCurrent(item)}>
            <Icon icon={mdiCheck} size="16" />
            {$t('frameleaf_restoration_use_as_current')}
          </button>
        {/if}
        {#if item.hasResult}
          <!-- FL-115: an explicit choice; the playback version never becomes a Studio source by itself. -->
          {#if onUseInStudio}
            <button
              type="button"
              class="ed-chip"
              data-testid="restoration-use-in-studio"
              disabled={busyId !== null}
              onclick={() => onUseInStudio(item)}
            >
              <Icon icon={mdiMovieOpenOutline} size="16" />
              {$t('frameleaf_restoration_use_in_studio')}
            </button>
          {:else}
            <a
              class="ed-chip"
              data-testid="restoration-use-in-studio"
              href={Route.studio({ restorationIds: [item.id], returnTo: asset.id })}
            >
              <Icon icon={mdiMovieOpenOutline} size="16" />
              {$t('frameleaf_restoration_use_in_studio')}
            </a>
          {/if}
          <a
            class="ed-chip"
            href={restorationFileUrl(asset.id, item.id, AssetRestorationFileKind.Result, item.restoredAt)}
            download
          >
            <Icon icon={mdiDownload} size="16" />
            {$t('frameleaf_restoration_download_result')}
          </a>
        {/if}
        {#if canDiscardRestoration(item.status)}
          <button type="button" class="ed-chip" disabled={busyId === item.id} onclick={() => discard(item)}>
            <Icon icon={mdiDeleteOutline} size="16" />
            {$t('frameleaf_restoration_discard')}
          </button>
        {/if}
      </div>
    </div>
  {/each}
  <p class="ed-note">{$t('frameleaf_restoration_footnote')}</p>
  <div class="ed-live" role="status" aria-live="polite">{announce}</div>
</div>

{#if cloudJob}
  <!-- a new request is a new dialog: nothing of the previous job or estimate carries over -->
  {#key cloudJob}
    <CloudJobDialog
      bind:open={cloudJobOpen}
      title={cloudJob.title}
      summary={cloudJob.summary}
      request={cloudJob.request}
      initialModelSku={cloudJob.modelSku}
      onSubmitted={cloudJobSubmitted}
    />
  {/key}
{/if}
