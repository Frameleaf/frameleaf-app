<script lang="ts" module>
  import { rovingFocus } from '$lib/frameleaf/roving-focus';
  export type StudioExportChoice = {
    /** FL-1622: target sequence id (`main` or a top-level sequence id). */
    sequenceId?: string;
    format: StudioExportFormat;
    color: StudioExportColor;
    resolution: StudioExportResolution;
    quality: StudioExportQuality;
    mastering?: StudioExportMastering;
    subtitleMode?: StudioExportSubtitleMode;
    range?: { inPoint: number; outPoint: number };
    destination: MediaOperationDestination;
    /**
     * FL-162 Smooth motion of the exported video, as its own job once it is in the library. The export
     * still renders at home; a Frameleaf Cloud Smooth motion is confirmed and billed separately.
     */
    smoothMotion?: { factor: 2 | 4 | 8; destinationId: string; model?: string };
    /** FL-563: a vertical or square picture; absent keeps the project's own shape. */
    shape?: StudioExportRequestShape;
    /** FL-563: the crop path of each shot as shown, for a vertical or square export. */
    framing?: StudioExportFramingDto[];
    /** Reviewed independent deliveries; absent retains the existing single export. */
    deliveries?: StudioDeliveryChoice[];
    reviewedRevision?: number;
    /** FL-913: embed C2PA Content Credentials on AI exports (default on for AI output). */
    addContentCredentials?: boolean;
  };
  export type StudioDeliveryChoice = Pick<
    StudioExportChoice,
    | 'format'
    | 'color'
    | 'resolution'
    | 'quality'
    | 'mastering'
    | 'subtitleMode'
    | 'range'
    | 'framing'
    | 'addContentCredentials'
  > & {
    shape: StudioExportRequestShape;
  };
</script>

<script lang="ts">
  /**
   * Export the project as a video (FL-88 header, FL-106 server), ported from `ExportDialog` in
   * `design/frameleaf/template/src/Studio.jsx:1661-1739`: Format, Colour, Resolution and Render on,
   * with the prototype's notes. The render runs as a durable job on the server and is followed in
   * Activity; nothing renders in the browser.
   *
   * Exports render on this server or another computer on the home network, never on Frameleaf Cloud
   * (FL-159 §2.7). Each format, colour and resolution is judged against what the qualified render
   * workers verified (FL-42, `studio.render` evidence, `studioRenderChoices`). A format, colour or
   * preset can be chosen when some combination with it works; choosing it moves the others along to
   * one that does, and says so (FL-2511). Submission still requires the full combination.
   * The time, size and cost rows are not shown, because nothing on the server measures them for a Studio export yet and the prototype's figures are simulated.
   */
  import { tick, untrack } from 'svelte';
  import { t } from '$lib/frameleaf/american';
  import { look } from '$lib/frameleaf/look.svelte';
  import {
    MediaOperationDestination,
    MlDestinationKind,
    MlWorkload,
    Primaries,
    StudioExportColor,
    StudioExportFormat,
    StudioExportResolution,
    StudioExportQuality,
    StudioExportShape,
    type StudioExportRequestShape,
    StudioExportSubtitleMode,
    CloudMlModelGroup,
    RestorationModelState,
    getCloudMlStatus,
    getMlCapabilities,
    getMlDestinationRestorationModels,
    type CloudMlModelDto,
    getStudioFraming,
    type MlCapabilityDestinationDto,
    type StudioExportFramingDto,
    type StudioExportMastering,
    type StudioReframeResponseDto,
  } from '@frameleaf/sdk';
  import StudioExportReframe from '$lib/components/frameleaf/StudioExportReframe.svelte';
  import { cropPath, cropShare, isReshaped, shapedSize, sizeLabel } from '$lib/frameleaf/studio/reframe';
  import ModelSlider from '$lib/components/frameleaf/cloud/ModelSlider.svelte';
  import { catalogModelsFor, loadCloudModelData } from '$lib/frameleaf/cloud-models';
  import {
    genericCloudStop,
    ladderStates,
    liveStartStop,
    withLiveCloudStops,
    type DetectedGpu,
  } from '$lib/frameleaf/gpu-model-catalog';
  import { reportedSmoothModel } from '$lib/frameleaf/restoration';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { getCloudManager } from '$lib/managers/get-cloud-manager.svelte';
  import { Icon } from '@frameleaf/ui';
  import { mdiAlertOutline, mdiExportVariant, mdiFileExportOutline, mdiShieldCheckOutline } from '@mdi/js';
  import type { Translations } from 'svelte-i18n';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import { locale } from '$lib/stores/preferences.store';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import type { StudioRenderEvidence } from '$lib/frameleaf/studio/host-contract';
  import { isBeyondOutdatedWorker, isSlowHdr } from '$lib/frameleaf/studio/outdated-worker';
  import { studioGraphUsesAi } from '$lib/frameleaf/studio/ai-features';
  import {
    STUDIO_AUDIO_FORMATS,
    STUDIO_SHORT_SIDES,
    STUDIO_STILL_FORMATS,
    evaluateStudioRender,
    makesHdrVideo,
    studioRenderChoices,
    studioRenderRefusalKey,
    type StudioRenderRefusal,
    type StudioRenderSettings,
    type StudioRenderVerdict,
  } from '$lib/frameleaf/studio/render-output';

  let {
    open = $bindable(false),
    sequenceName,
    sequences = [],
    selectedSequenceId = $bindable('main'),
    busy = false,
    deliveryResults = [],
    retryPending = false,
    renderEvidence = [],
    outputIntent = 'sdr',
    projectId = null,
    revision = null,
    captionLanguages = [],
    empty = false,
    graph = null,
    projectSize = null,
    hdrPicture = false,
    mixedHdr = false,
    onExport,
    onSendBack,
  }: {
    /**
     * FL-674: an export that keeps the source colour keeps an HDR picture (every placed video is an
     * HDR original). Otherwise it is SDR, whatever the working range, and a 10-bit format needs a
     * render worker that writes 10-bit SDR.
     */
    hdrPicture?: boolean;
    /** FL-1120: the film mixes PQ and HLG video, so Preserve source exports in standard colour. */
    mixedHdr?: boolean;
    /** FL-677: nothing is placed on the timeline, so there is nothing to export yet. */
    empty?: boolean;
    /** The film itself, to see whether a worker with older Studio code can draw it (FL-2511). */
    graph?: unknown;
    /** FL-2117: the project's own canvas, which the starting size and the presets never go above. */
    projectSize?: { width: number; height: number } | null;
    /** FL-641: other caption languages that go with the export as subtitle files, already named. */
    captionLanguages?: readonly string[];
    open?: boolean;
    sequenceName: string;
    /** FL-1622: all top-level sequences available to export in this project. */
    sequences?: readonly { id: string; name: string }[];
    selectedSequenceId?: string;
    /**
     * FL-563: the saved project, which offers Vertical 9:16 and Square 1:1 with automatic framing.
     * Without one the export keeps the project's own shape.
     */
    projectId?: string | null;
    revision?: number | null;
    outputIntent?: 'sdr' | 'hdr';
    busy?: boolean;
    /** Preserve reviewed choices when a batch response was lost or only partly admitted. */
    retryPending?: boolean;
    deliveryResults?: readonly { shape: string; queued: boolean; error: string | null }[];
    /** What the qualified render workers verified, per destination (FL-42). */
    renderEvidence?: readonly StudioRenderEvidence[];
    onExport: (choice: StudioExportChoice) => void;
    /** FL-1566: offers "Send to another editor…"; the route opens that dialog. Absent hides it. */
    onSendBack?: () => void;
  } = $props();

  // A film is exported as a video far more often than as one frame of it, so video comes first.
  const videoFormats: { value: StudioExportFormat; label: Translations }[] = [
    { value: StudioExportFormat.Mp4HevcMain10, label: 'frameleaf_studio_export_format_hevc' },
    { value: StudioExportFormat.Mp4H264, label: 'frameleaf_studio_export_format_h264' },
    { value: StudioExportFormat.WebmAv1, label: 'frameleaf_studio_export_format_av1' },
    { value: StudioExportFormat.Prores422Hq, label: 'frameleaf_studio_export_format_prores' },
  ];
  // FL-105: every other container and codec the render workers can write, by container.
  const moreVideoFormats: { value: StudioExportFormat; label: Translations }[] = [
    { value: StudioExportFormat.Mp4Hevc, label: 'frameleaf_studio_export_format_mp4_hevc' },
    { value: StudioExportFormat.Mp4Av1, label: 'frameleaf_studio_export_format_mp4_av1' },
    { value: StudioExportFormat.MovH264, label: 'frameleaf_studio_export_format_mov_h264' },
    { value: StudioExportFormat.MovHevc, label: 'frameleaf_studio_export_format_mov_hevc' },
    { value: StudioExportFormat.MovProres422, label: 'frameleaf_studio_export_format_mov_prores_422' },
    { value: StudioExportFormat.WebmVp9, label: 'frameleaf_studio_export_format_webm_vp9' },
    { value: StudioExportFormat.WebmVp8, label: 'frameleaf_studio_export_format_webm_vp8' },
    { value: StudioExportFormat.WebmAv1Sdr, label: 'frameleaf_studio_export_format_webm_av1_sdr' },
    { value: StudioExportFormat.MkvH264, label: 'frameleaf_studio_export_format_mkv_h264' },
    { value: StudioExportFormat.MkvHevc, label: 'frameleaf_studio_export_format_mkv_hevc' },
    { value: StudioExportFormat.MkvVp9, label: 'frameleaf_studio_export_format_mkv_vp9' },
    { value: StudioExportFormat.MkvVp8, label: 'frameleaf_studio_export_format_mkv_vp8' },
    { value: StudioExportFormat.MkvAv1, label: 'frameleaf_studio_export_format_mkv_av1' },
  ];
  const audioFormats: { value: StudioExportFormat; label: Translations }[] = [
    { value: StudioExportFormat.AudioAac, label: 'frameleaf_studio_export_format_audio_aac' },
    { value: StudioExportFormat.AudioMp3, label: 'frameleaf_studio_export_format_audio_mp3' },
    { value: StudioExportFormat.AudioWav, label: 'frameleaf_studio_export_format_audio_wav' },
  ];
  const stillFormats: { value: StudioExportFormat; label: Translations }[] = [
    { value: StudioExportFormat.SdrJpeg, label: 'frameleaf_studio_export_format_sdr_jpeg' },
    { value: StudioExportFormat.HdrJpeg, label: 'frameleaf_studio_export_format_hdr_jpeg' },
    { value: StudioExportFormat.HdrHeic, label: 'frameleaf_studio_export_format_hdr_heic' },
  ];
  const formatGroups: { label: Translations; items: typeof videoFormats }[] = [
    { label: 'frameleaf_studio_export_video_group', items: videoFormats },
    { label: 'frameleaf_studio_export_more_video_group', items: moreVideoFormats },
    { label: 'frameleaf_studio_export_audio_group', items: audioFormats },
    { label: 'frameleaf_studio_export_stills_group', items: stillFormats },
  ];
  /** Three places to start from; every choice below can still be changed afterwards. */
  const presets: {
    id: string;
    label: Translations;
    format: StudioExportFormat;
    resolution: StudioExportResolution;
    quality: StudioExportQuality;
  }[] = [
    {
      id: 'share',
      label: 'frameleaf_studio_export_preset_share',
      format: StudioExportFormat.Mp4H264,
      resolution: StudioExportResolution.$1080P,
      quality: StudioExportQuality.High,
    },
    {
      id: 'best',
      label: 'frameleaf_studio_export_preset_best',
      format: StudioExportFormat.Mp4HevcMain10,
      resolution: StudioExportResolution.$2160P,
      quality: StudioExportQuality.High,
    },
    {
      id: 'archive',
      label: 'frameleaf_studio_export_preset_archive',
      format: StudioExportFormat.Prores422Hq,
      resolution: StudioExportResolution.$2160P,
      quality: StudioExportQuality.Ultra,
    },
  ];
  const colors: { value: StudioExportColor; label: Translations }[] = [
    { value: StudioExportColor.Preserve, label: 'frameleaf_studio_export_color_preserve' },
    { value: StudioExportColor.Hdr10, label: 'frameleaf_studio_export_color_hdr10' },
    { value: StudioExportColor.DolbyVision, label: 'frameleaf_studio_export_color_dolby' },
  ];
  // Largest first, as in the prototype. A still keeps the size of its frame; a video is given one.
  const stillResolutions: { value: StudioExportResolution; label: Translations }[] = [
    { value: StudioExportResolution.Original, label: 'original' },
  ];
  const videoResolutions: { value: StudioExportResolution; label: Translations }[] = [
    { value: StudioExportResolution.$2160P, label: 'frameleaf_studio_export_resolution_2160' },
    { value: StudioExportResolution.$1440P, label: 'frameleaf_studio_export_resolution_1440' },
    { value: StudioExportResolution.$1080P, label: 'frameleaf_studio_export_resolution_1080' },
    { value: StudioExportResolution.$720P, label: 'frameleaf_studio_export_resolution_720' },
  ];
  const destinations: { value: MediaOperationDestination; label: Translations }[] = [
    { value: MediaOperationDestination.Local, label: 'frameleaf_activity_destination_local' },
    { value: MediaOperationDestination.Lan, label: 'frameleaf_activity_destination_lan' },
  ];
  const qualities: { value: StudioExportQuality; label: Translations }[] = [
    { value: StudioExportQuality.Low, label: 'frameleaf_studio_export_quality_low' },
    { value: StudioExportQuality.Medium, label: 'frameleaf_studio_export_quality_medium' },
    { value: StudioExportQuality.High, label: 'frameleaf_studio_export_quality_high' },
    { value: StudioExportQuality.Ultra, label: 'frameleaf_studio_export_quality_ultra' },
  ];

  let format = $state(StudioExportFormat.Mp4HevcMain10);

  const photo = $derived(STUDIO_STILL_FORMATS.includes(format));
  /** FL-105: the project's sound alone; it has no picture settings and no captions. */
  const audioOnly = $derived(STUDIO_AUDIO_FORMATS.includes(format));
  /** The video size to return to after trying sound alone, which has none. */
  let sizeBeforeAudio: StudioExportResolution | null = null;
  $effect(() => {
    if (photo) {
      sizeBeforeAudio = null;
      color = StudioExportColor.Preserve;
      resolution = StudioExportResolution.Original;
      quality = StudioExportQuality.High;
      declarePqMastering = false;
      smoothFactor = null;
    } else if (audioOnly) {
      color = StudioExportColor.Preserve;
      sizeBeforeAudio ??= untrack(() => resolution);
      resolution = StudioExportResolution.$720P;
      declarePqMastering = false;
      smoothFactor = null;
    } else {
      if (sizeBeforeAudio) {
        resolution = sizeBeforeAudio;
        sizeBeforeAudio = null;
      }
      if (resolution === StudioExportResolution.Original) {
        resolution = fittingSizes[0];
      }
    }
  });
  let color = $state<StudioExportColor>(StudioExportColor.Preserve);
  let resolution = $state(StudioExportResolution.$2160P);
  let quality = $state(StudioExportQuality.High);
  let declarePqMastering = $state(false);
  let maxNits = $state<number | undefined>();
  let minNits = $state<number | undefined>();
  let subtitleMode = $state(StudioExportSubtitleMode.Burn);
  let rangeMode = $state('all');
  let inPoint = $state<number | undefined>(0);
  let outPoint = $state<number | undefined>(1);
  let destination = $state(MediaOperationDestination.Local);
  const graphUsesAi = $derived(studioGraphUsesAi(graph));
  let addContentCredentials = $state(true);
  let advancedOpen = $state(false);
  const fieldId = $props.id();
  const resolutions = $derived(photo ? stillResolutions : videoResolutions);

  /* Smooth motion after export (FL-162; prototype ExportDialog frame-rate conversion and FrameMethod). */
  const SMOOTH_FACTORS = [2, 4, 8] as const;
  let smoothFactor = $state<2 | 4 | 8 | null>(null);
  let smoothModelId = $state<string | null>(null);
  let smoothRunsOn = $state<'local' | 'cloud' | null>(null);
  let interpolationDestinations = $state<MlCapabilityDestinationDto[] | null>(null);
  let capabilitiesFailed = $state(false);
  /** Where work runs says Frameleaf Cloud only: the server would refuse a home stop after the export. */
  let smoothCloudOnly = $state(false);
  const smoothSliderRoute = $derived(smoothCloudOnly ? ('cloud' as const) : ('both' as const));

  const smoothLocal = $derived(
    interpolationDestinations?.find(
      (candidate) => candidate.kind !== MlDestinationKind.FrameleafCloud && candidate.available,
    ) ?? null,
  );
  const smoothCloud = $derived(
    interpolationDestinations?.find(
      (candidate) => candidate.kind === MlDestinationKind.FrameleafCloud && candidate.available,
    ) ?? null,
  );
  const smoothGpu = $derived<DetectedGpu | null>(
    smoothLocal?.gpuMemoryBytes
      ? { name: smoothLocal.name, vramGb: smoothLocal.gpuMemoryBytes / 1024 ** 3, backend: 'CUDA', profile: null }
      : null,
  );
  /** The live catalogue determines availability. Cloud model choice happens with the estimate in Library. */
  let cloudCatalog = $state<CloudMlModelDto[] | null>(null);
  let cloudCatalogRead = $state(false);
  const smoothCloudStops = $derived(
    cloudCatalog === null || catalogModelsFor(cloudCatalog, CloudMlModelGroup.Interpolation).length > 0
      ? [genericCloudStop('interpolation', $t('frameleaf_enhance_model_cloud'))]
      : [],
  );
  /** What the computer at home reports it runs, so the export names one it has. */
  let smoothReported = $state<Parameters<typeof reportedSmoothModel>[1]>([]);
  const smoothLocalModel = $derived(reportedSmoothModel(smoothModelId, smoothReported));
  const smoothDestination = $derived(
    smoothRunsOn === 'cloud' && smoothCloudStops.length > 0
      ? smoothCloud
      : smoothRunsOn === 'local'
        ? smoothLocal
        : null,
  );

  // The destinations are read once Smooth motion is asked for, and the slider starts where it fits.
  $effect(() => {
    if (smoothFactor === null || interpolationDestinations !== null || capabilitiesFailed) {
      return;
    }
    void readInterpolation();
  });
  const readInterpolation = async () => {
    try {
      const capabilities = await getMlCapabilities();
      const interpolation = capabilities.workloads.find((row) => row.workload === MlWorkload.Interpolation);
      smoothCloudOnly = !!interpolation?.cloudOnly;
      interpolationDestinations = interpolation?.destinations ?? [];
    } catch {
      capabilitiesFailed = true;
    }
    try {
      cloudCatalog = authManager.user.isAdmin ? (await loadCloudModelData(await getCloudMlStatus())).catalog : null;
    } catch {
      cloudCatalog = null;
    }
    cloudCatalogRead = true;
  };
  $effect(() => {
    if (!interpolationDestinations || smoothModelId || !cloudCatalogRead) {
      return;
    }
    const states = smoothLocal ? ladderStates('interpolation', { gpu: smoothGpu, route: 'both' }) : [];
    const start = liveStartStop(withLiveCloudStops(states, smoothCloudStops, smoothSliderRoute));
    if (start) {
      smoothModelId = start.item.id;
      smoothRunsOn = start.runsOn;
    }
  });
  $effect(() => {
    const id = smoothLocal?.id;
    smoothReported = [];
    if (!id) {
      return;
    }
    void (async () => {
      try {
        const report = await getMlDestinationRestorationModels({ id });
        if (smoothLocal?.id === id) {
          smoothReported = report.models.map((model) => ({
            id: model.id,
            mode: model.mode,
            available: model.state === RestorationModelState.Available,
          }));
        }
      } catch {
        // left to the computer, which runs its usual model
      }
    })();
  });
  /** A blue stop with Cloud not set up yet: the sheet opens, and the choice stands once it's done. */
  const chooseSmoothStop = (id: string, runsOn: 'local' | 'cloud' | null) => {
    smoothModelId = id;
    smoothRunsOn = runsOn;
    if (runsOn === 'cloud' && !smoothCloud) {
      getCloudManager.open('processing', {
        onDone: () => {
          interpolationDestinations = null;
        },
      });
    }
  };

  /**
   * FL-2117: the sizes worth offering first, largest first: the project's own size (the smallest one
   * that holds its short side) and below. Anything larger makes a bigger file without more detail.
   */
  const fittingSizes = $derived.by(() => {
    const sizes = videoResolutions.map(({ value }) => value);
    const shortSide = projectSize ? Math.min(projectSize.width, projectSize.height) : NaN;
    const own = sizes.findLastIndex((size) => STUDIO_SHORT_SIDES[size]! >= shortSide);
    return own === -1 ? sizes : sizes.slice(own);
  });
  const presetResolution = (preset: (typeof presets)[number]) =>
    fittingSizes.includes(preset.resolution) ? preset.resolution : fittingSizes[0];

  /** FL-674: the export's picture, which decides whether a 10-bit format is an HDR master or SDR. */
  const picture = $derived({ hdrPicture, projectSize });

  /**
   * FL-674: where an opening starts. HEVC Main10 at the project's size when the render
   * workers can produce them; otherwise the first video format in the list they can produce, at the
   * project's own size or the largest below it they can produce (FL-2117), so the dialog never opens on a choice that is refused.
   * With nothing supported it keeps the prototype's defaults and says why.
   */
  const startingChoice = (): { format: StudioExportFormat; resolution: StudioExportResolution } => {
    const fallback = { format: StudioExportFormat.Mp4HevcMain10, resolution: untrack(() => fittingSizes[0]) };
    const evidence = untrack(() => renderEvidence);
    const kept = untrack(() => picture);
    for (const { value: candidate } of [...videoFormats, ...moreVideoFormats]) {
      for (const size of untrack(() => fittingSizes)) {
        const supported = evaluateStudioRender(evidence, MediaOperationDestination.Local, {
          format: candidate,
          color: StudioExportColor.Preserve,
          resolution: size,
          quality: StudioExportQuality.High,
          subtitleMode: StudioExportSubtitleMode.Burn,
          ...kept,
        }).supported;
        if (supported) {
          return { format: candidate, resolution: size };
        }
      }
    }
    return fallback;
  };

  /** The person picked a format, resolution, preset or shape in this opening. */
  let chosen = $state(false);

  /**
   * FL-2511: no choice is a dead end. A format, colour or preset is offered when some combination with it
   * works, and picking it moves the other choices to the first one that does: what is chosen now, then the
   * source's own colour before HDR10, at the size chosen before the project's own.
   */
  type Combination = { format: StudioExportFormat; color: StudioExportColor; resolution: StudioExportResolution };
  const findCombination = (
    formats: readonly StudioExportFormat[],
    colorOrder: readonly StudioExportColor[],
    size: StudioExportResolution,
  ): Combination | null => {
    const sizes = [size, ...fittingSizes, ...videoResolutions.map(({ value }) => value)];
    for (const format of formats) {
      for (const color of colorOrder) {
        for (const resolution of sizes) {
          const combination = { format, color, resolution };
          if (
            resolution !== StudioExportResolution.Original &&
            evaluateStudioRender(renderEvidence, destination, {
              ...combination,
              ...picture,
              ...(reshaped && { shape }),
            }).supported
          ) {
            return combination;
          }
        }
      }
    }
    return null;
  };
  const isVideo = (value: StudioExportFormat) =>
    !STUDIO_STILL_FORMATS.includes(value) && !STUDIO_AUDIO_FORMATS.includes(value);
  const allVideoFormats = [...videoFormats, ...moreVideoFormats].map(({ value }) => value);
  /** The size to keep if it can be: the one before sound alone was tried, which has none of its own. */
  const wantedSize = () => sizeBeforeAudio ?? resolution;
  const forFormat = (value: StudioExportFormat) =>
    findCombination([value], [color, StudioExportColor.Preserve, StudioExportColor.Hdr10], wantedSize());
  const forColor = (value: StudioExportColor) => findCombination([format, ...allVideoFormats], [value], wantedSize());
  const forPreset = (preset: (typeof presets)[number]) =>
    findCombination([preset.format], [StudioExportColor.Preserve, StudioExportColor.Hdr10], presetResolution(preset));

  /** What changed along with the last pick, shown beside the control that was used. */
  type AdjustedAt = 'format' | 'color' | 'shape';
  let adjusted = $state<{ at: AdjustedAt; changes: string } | null>(null);
  const formatLabel = (value: StudioExportFormat): Translations =>
    formatGroups.flatMap((group) => group.items).find((item) => item.value === value)?.label ?? 'unknown';
  const line = (name: Translations, value: Translations) => `${$t(name)}: ${$t(value)}`;
  /** Says what is no longer as it was `before`, apart from the pick itself; nothing when all of it stayed. */
  const sayAdjusted = (at: AdjustedAt, before: Partial<Combination>, more: string[] = []) => {
    const changes = [
      ...(before.format && before.format !== format
        ? [line('frameleaf_studio_export_format', formatLabel(format))]
        : []),
      ...(before.color && before.color !== color
        ? [line('frameleaf_studio_export_color', colors.find((item) => item.value === color)!.label)]
        : []),
      ...(before.resolution && before.resolution !== resolution
        ? [
            line(
              'frameleaf_studio_export_resolution',
              videoResolutions.find((item) => item.value === resolution)!.label,
            ),
          ]
        : []),
      ...more,
    ];
    adjusted = changes.length > 0 ? { at, changes: changes.join(' · ') } : null;
  };
  const apply = (next: Combination, at: AdjustedAt, before: Partial<Combination>) => {
    chosen = true;
    sizeBeforeAudio = null;
    ({ format, color, resolution } = next);
    // A caption file or track goes with standard colour only.
    const captions =
      subtitleMode !== StudioExportSubtitleMode.Burn &&
      subtitleMode !== StudioExportSubtitleMode.Off &&
      !verdict.supported;
    if (captions) {
      subtitleMode = StudioExportSubtitleMode.Burn;
    }
    sayAdjusted(
      at,
      before,
      captions ? [line('frameleaf_studio_export_subtitles', 'frameleaf_studio_export_subtitles_burn')] : [],
    );
  };
  const pickFormat = (value: StudioExportFormat) => {
    chosen = true;
    adjusted = null;
    if (!isVideo(value)) {
      // A photo and sound alone take the source's colour and have no smooth motion (the effect above).
      const before = color;
      format = value;
      color = StudioExportColor.Preserve;
      sayAdjusted(
        'format',
        { color: before },
        smoothFactor === null
          ? []
          : [line('frameleaf_studio_export_smooth_motion', 'frameleaf_studio_export_smooth_motion_off')],
      );
      return;
    }
    const wasVideo = isVideo(format);
    const size = wantedSize();
    apply(
      forFormat(value) ?? { format: value, color, resolution: size },
      'format',
      wasVideo ? { color, resolution: size } : { color },
    );
  };
  const pickColor = (value: StudioExportColor) =>
    apply(forColor(value) ?? { format, color: value, resolution }, 'color', { format, resolution });

  // Fresh openings use supported defaults; a pending batch must retain its identical reviewed payload.
  $effect(() => {
    if (!open || untrack(() => retryPending)) {
      return;
    }

    chosen = false;
    adjusted = null;
    pressed = false;
    const start = startingChoice();
    sizeBeforeAudio = null;
    format = start.format;
    color = StudioExportColor.Preserve;
    resolution = start.resolution;
    quality = StudioExportQuality.High;
    declarePqMastering = false;
    maxNits = undefined;
    minNits = undefined;
    subtitleMode = StudioExportSubtitleMode.Burn;
    rangeMode = 'all';
    inPoint = 0;
    outPoint = 1;
    destination = MediaOperationDestination.Local;
    addContentCredentials = true;
    smoothFactor = null;
    // A failed read is asked again in a new opening, not remembered until the page reloads.
    capabilitiesFailed = false;
    advancedOpen = false;
    shape = StudioExportShape.Original;
    multiDelivery = false;
    selectedShapes = [StudioExportShape.Original];
    reviewed = {};
    shapeNudges = {};
    nudges = {};
    framing = null;
    framingState = 'idle';
  });

  // FL-674: the render evidence (or which sources are HDR) can arrive after the dialog opens. Until the
  // person picks something, the starting choice follows it rather than staying on a refused default.
  $effect(() => {
    void renderEvidence;
    void hdrPicture;
    void fittingSizes;
    if (!untrack(() => open) || untrack(() => chosen)) {
      return;
    }
    const start = startingChoice();
    format = start.format;
    resolution = start.resolution;
  });

  /* Shape (FL-563): Original, Vertical 9:16 or Square 1:1, chosen per export; the project is not changed. */
  const shapes: { value: StudioExportRequestShape; label: Translations }[] = [
    { value: StudioExportShape.Original, label: 'frameleaf_studio_export_shape_original' },
    { value: StudioExportShape.Vertical, label: 'frameleaf_studio_export_shape_vertical' },
    { value: StudioExportShape.Square, label: 'frameleaf_studio_export_shape_square' },
  ];
  let multiDelivery = $state(false);
  let selectedShapes = $state<StudioExportRequestShape[]>([StudioExportShape.Original]);
  let reviewed = $state<Partial<Record<StudioExportRequestShape, string>>>({});
  let shapeNudges = $state<Partial<Record<StudioExportRequestShape, Record<string, number>>>>({});
  /** Exporting more than one shape always keeps Original; each shape is its own export in Activity. */
  const deliveryShapes = shapes;
  /** "Vertical 9:16 and Square 1:1", in the person's language. */
  const joinShapeNames = (values: readonly string[]) => {
    const names = values.map((value) => shapeName(value));
    try {
      return new Intl.ListFormat($locale === 'default' ? undefined : $locale, {
        style: 'long',
        type: 'conjunction',
      }).format(names);
    } catch {
      return names.join(', ');
    }
  };
  const shapeName = (value: string) =>
    $t(
      deliveryShapes.find((item) => item.value === value)?.label ??
        (value === 'landscape' ? 'frameleaf_studio_export_shape_landscape' : 'unknown'),
    );
  let shape = $state<StudioExportRequestShape>(StudioExportShape.Original);
  const reshaped = $derived(isReshaped(shape));
  /** The person's move of each shot, as a share of the frame width; applied to the whole shot. */
  let nudges = $state<Record<string, number>>({});
  let framing = $state<StudioReframeResponseDto | null>(null);
  let framingState = $state<'idle' | 'loading' | 'ready' | 'failed'>('idle');
  /** A shaped picture is SDR video; the 10-bit masters, stills and sound alone keep the project's shape. */
  const shapeable = (value: StudioExportFormat) =>
    !STUDIO_STILL_FORMATS.includes(value) &&
    !STUDIO_AUDIO_FORMATS.includes(value) &&
    ![StudioExportFormat.Mp4HevcMain10, StudioExportFormat.WebmAv1, StudioExportFormat.Prores422Hq].includes(value);
  const chooseShape = (value: StudioExportRequestShape) => {
    chosen = true;
    shapeNudges = { ...shapeNudges, [shape]: nudges };
    shape = value;
    nudges = shapeNudges[value] ?? {};
    const before = { format, color };
    if (isReshaped(value)) {
      // Vertical and square films are for sharing: an SDR video format, the colour kept as it is.
      if (!shapeable(format)) {
        format = StudioExportFormat.Mp4H264;
      }
      color = StudioExportColor.Preserve;
      declarePqMastering = false;
    }
    sayAdjusted('shape', before);
  };
  let framingRequest = 0;
  // The framing is worked out once a shape is chosen, and kept for this opening of the dialog.
  $effect(() => {
    if (!open) {
      framingRequest += 1;
      if (framingState === 'loading') {
        framingState = 'idle';
      }
      return;
    }
    if (!reshaped || !projectId || framingState !== 'idle') {
      return;
    }
    framingState = 'loading';
    const id = projectId;
    const request = ++framingRequest;
    void (async () => {
      try {
        const result = await getStudioFraming({ id });
        if (open && projectId === id && framingRequest === request) {
          framing = result;
          framingState = 'ready';
        }
      } catch {
        if (open && projectId === id && framingRequest === request) {
          framingState = 'failed';
        }
      }
    })();
  });
  const variantFraming = (value: StudioExportRequestShape) =>
    framing?.shots.map((item) => ({
      clipId: item.clipId,
      path: cropPath(
        item.path,
        (value === shape ? nudges : shapeNudges[value])?.[item.clipId] ?? 0,
        cropShare(value, framing!),
      ),
    })) ?? [];
  const reviewSignature = (value: StudioExportRequestShape) =>
    JSON.stringify({
      revision: framing?.revision,
      format,
      color,
      resolution,
      quality,
      subtitleMode,
      destination,
      range: selectedRange,
      framing: variantFraming(value),
    });
  const deliverySettings = (value: StudioExportRequestShape): StudioRenderSettings => ({
    format,
    color,
    resolution,
    quality,
    ...(!audioOnly && { subtitleMode }),
    ...picture,
    shape: value,
  });
  const deliveryVerdict = (value: StudioExportRequestShape) =>
    evaluateStudioRender(renderEvidence, destination, deliverySettings(value));
  /** Original keeps the whole picture; every other shape needs its framing checked against these settings. */
  const framingChecked = (value: StudioExportRequestShape) =>
    !isReshaped(value) ||
    (framingState === 'ready' && framing?.revision === revision && reviewed[value] === reviewSignature(value));
  const deliveryStatus = (value: StudioExportRequestShape) => {
    if (!isReshaped(value)) {
      return 'ready';
    }
    if (reviewed[value] === undefined) {
      return 'needs';
    }
    return framingChecked(value) ? 'checked' : 'again';
  };
  const deliveryStatusText = {
    ready: 'frameleaf_studio_export_shape_ready',
    needs: 'frameleaf_studio_export_review_required',
    checked: 'frameleaf_studio_export_reviewed',
    again: 'frameleaf_studio_export_review_again',
  } as const;
  const uncheckedShapes = $derived(selectedShapes.filter((value) => !framingChecked(value)));
  const batchReady = $derived(
    !multiDelivery ||
      (selectedShapes.length > 0 &&
        selectedShapes.every((value) => framingChecked(value) && deliveryVerdict(value).supported)),
  );
  /** The visible reason Export is off in multi-shape mode. */
  const batchBlocker = $derived(
    !multiDelivery
      ? null
      : selectedShapes.length === 0
        ? $t('frameleaf_studio_export_choose_shape')
        : uncheckedShapes.length > 0
          ? $t('frameleaf_studio_export_check_before', {
              values: { shapes: joinShapeNames(uncheckedShapes) },
            })
          : null,
  );
  const projectFrame = $derived(framing ? { width: framing.width, height: framing.height } : undefined);
  const shapedOutput = $derived(reshaped ? shapedSize(shape, resolution, projectFrame) : null);
  const framingPayload = $derived<StudioExportFramingDto[]>(
    framing && reshaped
      ? framing.shots.map((item) => ({
          clipId: item.clipId,
          path: cropPath(item.path, nudges[item.clipId] ?? 0, cropShare(shape, framing!)),
        }))
      : [],
  );

  const choices = $derived(
    studioRenderChoices(renderEvidence, destination, {
      format,
      color,
      resolution,
      ...picture,
      ...(reshaped && { shape }),
    }),
  );
  /** Why nothing with this colour works: too little memory for the project's own size, or the colour itself. */
  const refusedColor = (value: StudioExportColor, candidates = allVideoFormats): StudioRenderRefusal => {
    const refusals = new Set(
      candidates.map((candidate) => {
        const result = evaluateStudioRender(renderEvidence, destination, {
          format: candidate,
          color: value,
          resolution: fittingSizes[0],
          ...picture,
        });
        return result.supported ? null : result.refusal;
      }),
    );
    return (
      (
        ['no-qualified-worker', 'hdr-project-size', 'hdr-size', 'insufficient-memory', 'incompatible-color'] as const
      ).find((refusal) => refusals.has(refusal)) ?? 'codec-unavailable'
    );
  };
  /** Each format and colour, judged by the best combination it can be part of (FL-2511). */
  const availableChoices = $derived.by(() => {
    // Stills and sound alone have one size and the source's colour, which the shared rule fills in.
    const fixed = studioRenderChoices(renderEvidence, destination, {
      format,
      color: StudioExportColor.Preserve,
      resolution: hdrPicture ? fittingSizes[0] : StudioExportResolution.$720P,
      ...picture,
    });
    return {
      formats: fixed.formats.map((entry) => {
        if (entry.verdict.supported || !isVideo(entry.value)) {
          return entry;
        }
        if (forFormat(entry.value)) {
          return { ...entry, verdict: { supported: true } as const };
        }
        // Not in the source's colour, and not in HDR10 either: name what stands in the way of HDR10.
        const refusal =
          entry.verdict.refusal === 'incompatible-color'
            ? refusedColor(StudioExportColor.Hdr10, [entry.value])
            : entry.verdict.refusal;
        return {
          ...entry,
          verdict: {
            supported: false,
            refusal: refusal === 'incompatible-color' && !hdrPicture ? 'codec-unavailable' : refusal,
          } as const,
        };
      }),
      colors: colors.map(({ value }) => ({
        value,
        verdict: (photo || audioOnly || reshaped ? value === StudioExportColor.Preserve : forColor(value))
          ? ({ supported: true } as const)
          : ({ supported: false, refusal: refusedColor(value) } as const),
      })),
    };
  });
  const outputSettings = $derived<StudioRenderSettings>({
    format,
    color,
    resolution,
    ...(!photo && { quality }),
    ...(!photo && !audioOnly && { subtitleMode }),
    ...picture,
    ...(reshaped && { shape }),
  });
  const verdict = $derived(evaluateStudioRender(renderEvidence, destination, outputSettings));
  const sidecarAvailable = $derived(
    evaluateStudioRender(renderEvidence, destination, {
      format,
      color,
      resolution,
      subtitleMode: StudioExportSubtitleMode.Sidecar,
      quality,
      ...picture,
      ...(reshaped && { shape }),
    }).supported,
  );
  const embeddedAvailable = $derived(
    evaluateStudioRender(renderEvidence, destination, {
      format,
      color,
      resolution,
      subtitleMode: StudioExportSubtitleMode.Embedded,
      quality,
      ...picture,
      ...(reshaped && { shape }),
    }).supported,
  );
  const needsMastering = $derived(
    color === StudioExportColor.Hdr10 || (color === StudioExportColor.Preserve && declarePqMastering),
  );
  const mastering = $derived<StudioExportMastering | null>(
    needsMastering &&
      typeof maxNits === 'number' &&
      typeof minNits === 'number' &&
      [maxNits, minNits].every((nits) => Number.isFinite(nits) && Number(nits.toFixed(4)) === nits) &&
      maxNits <= 10_000 &&
      minNits >= 0 &&
      maxNits > minNits
      ? { primaries: Primaries.Bt2020, maxNits, minNits }
      : null,
  );
  // A still is the one frame at Start; its End field is hidden, so only video reads outPoint.
  const selectedRange = $derived.by(() => {
    if (rangeMode !== 'frames' || typeof inPoint !== 'number' || !Number.isSafeInteger(inPoint) || inPoint < 0) {
      return null;
    }
    if (photo) {
      return { inPoint, outPoint: inPoint + 1 };
    }
    return typeof outPoint === 'number' && Number.isSafeInteger(outPoint) && outPoint > inPoint
      ? { inPoint, outPoint }
      : null;
  });
  const deliveries = $derived(
    multiDelivery ? selectedShapes.map((value) => deliverySettings(value)) : [outputSettings],
  );
  const outdatedWorker = $derived(
    deliveries.some((settings) => isBeyondOutdatedWorker(graph, renderEvidence, destination, settings)),
  );
  /** Said before Export is pressed, not found out hours later. */
  const slowHdr = $derived(deliveries.some((settings) => isSlowHdr(renderEvidence, destination, settings)));
  const canExport = $derived(
    !busy &&
      !empty &&
      !outdatedWorker &&
      batchReady &&
      (multiDelivery || verdict.supported) &&
      (!reshaped || framingState === 'ready' || framingState === 'failed') &&
      (smoothFactor === null || !!smoothDestination),
  );
  /** The person pressed Export with something left to fill in: it is marked from then on. */
  let pressed = $state(false);
  const usableNits = (value: unknown): value is number =>
    typeof value === 'number' && value >= 0 && value <= 10_000 && Number(value.toFixed(4)) === value;
  /** The fields that keep Export from starting, in the order they are on screen. */
  const missing = $derived.by(() => {
    const fields: ('in-point' | 'out-point' | 'mastering-max' | 'mastering-min')[] = [];
    if (rangeMode === 'frames' && selectedRange === null) {
      const start = typeof inPoint === 'number' && Number.isSafeInteger(inPoint) && inPoint >= 0;
      fields.push(start ? 'out-point' : 'in-point');
    }
    if (!photo && !audioOnly && needsMastering && mastering === null) {
      const min = usableNits(minNits);
      if (!usableNits(maxNits) || min) {
        fields.push('mastering-max');
      }
      if (!min) {
        fields.push('mastering-min');
      }
    }
    return fields;
  });
  /** Empty numbers are asked for once Export is pressed; numbers that can't be right are named at once. */
  const masteringEmpty = $derived(typeof maxNits !== 'number' || typeof minNits !== 'number');
  const isMarked = (field: (typeof missing)[number]) =>
    missing.includes(field) && (pressed || !(field.startsWith('mastering') && masteringEmpty));
  const rangeError = `${fieldId}-range-error`;
  const masteringError = `${fieldId}-mastering-error`;
  const showField = async (field: (typeof missing)[number]) => {
    pressed = true;
    advancedOpen = true;
    await tick();
    const input = document.querySelector<HTMLElement>(`#${CSS.escape(`${fieldId}-${field}`)}`);
    input?.focus({ preventScroll: true });
    // Both by the shortest way: anything more also moves the sheet itself, buttons and all.
    const error = document.querySelector(`#${CSS.escape(field.startsWith('mastering') ? masteringError : rangeError)}`);
    error?.scrollIntoView({ block: 'nearest' });
    input?.scrollIntoView({ block: 'nearest' });
  };
  const unsupported = (list: { value: string; verdict: StudioRenderVerdict }[], value: string) =>
    list.find((entry) => entry.value === value)?.verdict.supported === false;
  const isStill = (value: string) => (STUDIO_STILL_FORMATS as readonly string[]).includes(value);
  const noStills = $derived(
    availableChoices.formats
      .filter(({ value }) => isStill(value))
      .every(({ verdict }) => !verdict.supported && verdict.refusal === 'codec-unavailable'),
  );
  /**
   * A refusal in words. A colour refusal while keeping the source colour of a standard-colour or
   * mixed-HDR film says which, as the prototype does (`studio-delivery.mjs` unavailableReasons).
   */
  const refusalText = (refusal: StudioRenderRefusal, forColor = color, forFormat: StudioExportFormat = format) => {
    if (refusal === 'incompatible-color' && forColor === StudioExportColor.Preserve && !hdrPicture) {
      return $t(mixedHdr ? 'frameleaf_studio_render_refusal_mixed_hdr' : 'frameleaf_studio_render_refusal_sdr_source');
    }
    if (forColor === StudioExportColor.DolbyVision && refusal !== 'no-qualified-worker') {
      return $t('frameleaf_studio_export_dolby_note');
    }
    // An HDR video has one size, so a smaller one is no advice.
    if (refusal === 'insufficient-memory' && makesHdrVideo({ format: forFormat, color: forColor, hdrPicture })) {
      return $t('frameleaf_studio_render_refusal_hdr_memory');
    }
    if (isStill(forFormat)) {
      // FL-2117: "no still images" only when no still format can be written at all
      if (refusal === 'codec-unavailable' && noStills) {
        return $t('frameleaf_studio_render_refusal_still');
      }
      // a still is always the project's size, so a smaller one is no advice
      if (refusal === 'insufficient-memory') {
        return $t('frameleaf_studio_render_refusal_still_memory');
      }
    }
    return $t(studioRenderRefusalKey(refusal));
  };
  /** Why a format cannot be part of any export. Too little memory, for a format that works in HDR only, is HDR's. */
  const formatRefusal = (value: StudioExportFormat, refusal: StudioRenderRefusal) =>
    refusalText(
      refusal,
      refusal === 'insufficient-memory' &&
        isVideo(value) &&
        !evaluateStudioRender(renderEvidence, destination, {
          format: value,
          color: StudioExportColor.Preserve,
          resolution: StudioExportResolution.$720P,
          ...picture,
        }).supported &&
        refusedColor(StudioExportColor.Hdr10, [value]) === refusal
        ? StudioExportColor.Hdr10
        : StudioExportColor.Preserve,
      value,
    );
  /**
   * "Not available for this export": every format and colour this export can't use, grouped by
   * reason, as visible text (an option's title isn't shown on touch or to most screen readers).
   */
  const unavailable = $derived.by(() => {
    // Nothing can be made at all: the warning under the choices already says why.
    if (photo || audioOnly || availableChoices.formats.every((entry) => !entry.verdict.supported)) {
      return [];
    }
    const groups = new Map<string, string[]>();
    const add = (text: string, name: string) => groups.set(text, [...(groups.get(text) ?? []), name]);
    const formatNames = formatGroups.flatMap((group) => group.items);
    for (const entry of availableChoices.formats) {
      const item = formatNames.find((candidate) => candidate.value === entry.value);
      if (item && !entry.verdict.supported) {
        add(formatRefusal(entry.value, entry.verdict.refusal), $t(item.label));
      }
    }
    for (const entry of availableChoices.colors) {
      const item = colors.find((candidate) => candidate.value === entry.value);
      if (item && !entry.verdict.supported) {
        add(refusalText(entry.verdict.refusal, entry.value, StudioExportFormat.Mp4HevcMain10), $t(item.label));
      }
    }
    return [...groups].map(([text, names]) => ({ text, names: names.join(', ') }));
  });
  /** Why a format is unavailable, shown on the disabled option so it is explained before any job. */
  const refusalTitle = (value: StudioExportFormat) => {
    const verdict = availableChoices.formats.find((entry) => entry.value === value)?.verdict;
    return verdict && !verdict.supported ? formatRefusal(value, verdict.refusal) : undefined;
  };
  /** Smaller sizes are off because the picture is HDR, whatever the format says. */
  const hdrSizesOff = $derived(
    choices.resolutions.some((entry) => !entry.verdict.supported && entry.verdict.refusal === 'hdr-size'),
  );

  const activePreset = $derived(
    presets.find((preset) => {
      const wanted = forPreset(preset) ?? {
        color: StudioExportColor.Preserve,
        resolution: presetResolution(preset),
      };
      return (
        preset.format === format &&
        preset.quality === quality &&
        wanted.color === color &&
        wanted.resolution === resolution
      );
    })?.id ?? null,
  );
  const applyPreset = (preset: (typeof presets)[number]) => {
    quality = preset.quality;
    const wanted = { color: StudioExportColor.Preserve, resolution: presetResolution(preset) };
    // The preset names its own format and size; the colour is the one the person had.
    apply(forPreset(preset) ?? { format: preset.format, ...wanted }, 'format', { ...wanted, color });
  };

  // Something under Advanced that stops the export must not stay folded away with its reason.
  $effect(() => {
    if (missing.length > 0) {
      advancedOpen = true;
    }
  });

  /** One line of what the person will get, in the same words as the choices above it. */
  const summary = $derived(
    $t('frameleaf_studio_export_summary', {
      values: {
        format: $t(formatLabel(format)),
        resolution: audioOnly
          ? $t('frameleaf_studio_export_audio_group')
          : reshaped && shapedOutput
            ? $t('frameleaf_studio_export_shaped_summary', {
                values: {
                  shape: $t(shapes.find((item) => item.value === shape)?.label ?? 'unknown'),
                  ...shapedOutput,
                },
              })
            : $t(
                [...stillResolutions, ...videoResolutions].find((item) => item.value === resolution)?.label ??
                  'unknown',
              ),
        destination: $t(destinations.find((item) => item.value === destination)?.label ?? 'unknown'),
      },
    }),
  );

  const failedResults = $derived(deliveryResults.filter((result) => !result.queued).map((result) => result.shape));
  const batchSummary = $derived(
    selectedShapes
      .map((value) => {
        const output = isReshaped(value) ? shapedSize(value, resolution) : null;
        const label = shapeName(value);
        return `${label}${output ? ` ${sizeLabel(output)}` : ''}`;
      })
      .join(' · ') + ` · ${$t(destinations.find((item) => item.value === destination)?.label ?? 'unknown')}`,
  );

  const submit = () => {
    if (canExport && missing.length > 0) {
      void showField(missing[0]);
      return;
    }
    if (canExport) {
      onExport({
        ...(selectedSequenceId && selectedSequenceId !== 'main' && { sequenceId: selectedSequenceId }),
        format,
        color,
        resolution,
        quality,
        ...(mastering && { mastering }),
        ...(!photo && !audioOnly && { subtitleMode }),
        ...(selectedRange && { range: selectedRange }),
        destination,
        ...(graphUsesAi && { addContentCredentials }),
        ...(smoothFactor !== null &&
          smoothDestination && {
            smoothMotion: {
              factor: smoothFactor,
              destinationId: smoothDestination.id,
              ...(smoothRunsOn === 'local' && smoothLocalModel && { model: smoothLocalModel }),
            },
          }),
        ...(reshaped && { shape, ...(framingPayload.length > 0 && { framing: framingPayload }) }),
        ...(multiDelivery &&
          revision !== null && {
            reviewedRevision: revision,
            deliveries: selectedShapes.map((value) => ({
              format,
              color,
              resolution,
              quality,
              ...(mastering && { mastering }),
              ...(!photo && !audioOnly && { subtitleMode }),
              shape: value,
              ...(selectedRange && { range: selectedRange }),
              ...(graphUsesAi && { addContentCredentials }),
              ...(isReshaped(value) && { framing: variantFraming(value) }),
            })),
          }),
      });
    }
  };
</script>

<Dialog
  bind:open
  title={$t('frameleaf_studio_export_title', {
    values: { name: sequences.find((s) => s.id === selectedSequenceId)?.name ?? sequenceName },
  })}
  closeLabel={$t('close')}
  wide={reshaped}
>
  <div class="export" data-testid="studio-export-dialog">
    {#if sequences.length > 1}
      <label class="field" data-testid="studio-export-sequence-field">
        <span>{$t('frameleaf_studio_export_sequence_label')}</span>
        <select bind:value={selectedSequenceId} aria-label={$t('frameleaf_studio_export_sequence_label')}>
          {#each sequences as seq (seq.id)}
            <option value={seq.id}>{seq.name}</option>
          {/each}
        </select>
      </label>
    {/if}
    {#if projectId}
      {#if revision !== null}
        <label class="note">
          <input
            type="checkbox"
            checked={multiDelivery}
            onchange={(event) => {
              multiDelivery = event.currentTarget.checked;
              reviewed = {};
              smoothFactor = null;
              selectedShapes = [StudioExportShape.Original];
              chooseShape(StudioExportShape.Original);
            }}
          />
          {$t('frameleaf_studio_export_multiple')}
        </label>
      {/if}
      {#if multiDelivery}
        <fieldset class="smooth">
          <legend>{$t('frameleaf_studio_export_deliveries')}</legend>
          <p class="note">{$t('frameleaf_studio_export_batch_hint')}</p>
          {#each deliveryShapes as item (item.value)}
            {@const included = selectedShapes.includes(item.value)}
            {@const status = deliveryStatus(item.value)}
            <div class="delivery-row" class:off={!included} data-testid="studio-export-delivery-{item.value}">
              <label class="delivery-pick"
                ><input
                  type="checkbox"
                  checked={included}
                  onchange={(event) => {
                    selectedShapes = event.currentTarget.checked
                      ? deliveryShapes
                          .map((entry) => entry.value)
                          .filter((value) => value === item.value || selectedShapes.includes(value))
                      : selectedShapes.filter((value) => value !== item.value);
                    // The framing check below follows the shapes still chosen.
                    if (!event.currentTarget.checked && shape === item.value) {
                      chooseShape(selectedShapes.find((value) => isReshaped(value)) ?? StudioExportShape.Original);
                    }
                  }}
                />
                <span class="shape-icon {item.value}" aria-hidden="true"></span>
                {$t(item.label)}</label
              >
              {#if included}
                <span class="delivery-status {status}">{$t(deliveryStatusText[status])}</span>
                {#if isReshaped(item.value)}
                  {#if shape === item.value}
                    <span class="delivery-here">{$t('frameleaf_studio_export_checking_below')}</span>
                  {:else}
                    <Button
                      label={$t('frameleaf_studio_export_review_shape', { values: { shape: $t(item.label) } })}
                      onclick={() => chooseShape(item.value)}
                      >{status === 'checked'
                        ? $t('frameleaf_studio_export_review_look_again')
                        : $t('frameleaf_studio_export_review')}</Button
                    >
                  {/if}
                {/if}
              {:else}
                <span class="delivery-status">{$t('frameleaf_studio_export_shape_not_included')}</span>
              {/if}
            </div>
          {/each}
        </fieldset>
      {/if}
      <div class="shape-choice" hidden={multiDelivery}>
        <span id="{fieldId}-shape">{$t('frameleaf_studio_export_shape')}</span>
        <div class="shapes" role="radiogroup" use:rovingFocus aria-labelledby="{fieldId}-shape">
          {#each shapes as item (item.value)}
            <button
              type="button"
              role="radio"
              class="shape"
              aria-checked={shape === item.value}
              onclick={() => chooseShape(item.value)}
            >
              <span class="shape-icon {item.value}" aria-hidden="true"></span>
              <span>{$t(item.label)}</span>
            </button>
          {/each}
        </div>
        {@render adjustedNote('shape')}
      </div>
      {#if reshaped}
        {#if framingState === 'ready' && framing}
          <StudioExportReframe {framing} {shape} size={shapedOutput} bind:nudges />
        {:else if framingState === 'failed'}
          <p class="note warning reframe-status" role="status">{$t('frameleaf_studio_reframe_failed')}</p>
        {:else}
          <p class="note reframe-status" aria-busy="true">{$t('frameleaf_studio_reframe_loading')}</p>
        {/if}
      {/if}
      {#if multiDelivery && reshaped}
        <label class="note">
          <input
            type="checkbox"
            checked={reviewed[shape] === reviewSignature(shape)}
            disabled={framingState !== 'ready' || framing?.revision !== revision || !verdict.supported}
            onchange={(event) => {
              reviewed = { ...reviewed, [shape]: event.currentTarget.checked ? reviewSignature(shape) : undefined };
            }}
          />
          {$t('frameleaf_studio_export_review_confirm', { values: { shape: shapeName(shape) } })}
        </label>
      {/if}
      {#if multiDelivery}
        {#if framing && framing.revision !== revision}
          <p class="note warning" role="status">{$t('frameleaf_studio_export_revision_changed')}</p>
        {/if}
      {/if}
    {/if}

    <div class="presets">
      <span id="{fieldId}-preset">{$t('frameleaf_studio_export_preset')}</span>
      <div class="segmented" role="radiogroup" use:rovingFocus aria-labelledby="{fieldId}-preset">
        {#each presets as preset (preset.id)}
          <button
            type="button"
            role="radio"
            aria-checked={activePreset === preset.id}
            disabled={!forPreset(preset) || (reshaped && !shapeable(preset.format))}
            onclick={() => applyPreset(preset)}
          >
            {$t(preset.label)}
          </button>
        {/each}
      </div>
    </div>

    {#snippet adjustedNote(at: AdjustedAt)}
      {#if adjusted?.at === at}
        <p class="note wide adjusted" role="status" data-testid="studio-export-adjusted">
          {$t('frameleaf_studio_export_adjusted', { values: { changes: adjusted.changes } })}
        </p>
      {/if}
    {/snippet}
    <div class="grid">
      <label class="field wide" for="{fieldId}-format">
        <span>{$t('frameleaf_studio_export_format')}</span>
        <select id="{fieldId}-format" bind:value={() => format, pickFormat}>
          {#each formatGroups as group (group.label)}
            <optgroup label={$t(group.label)}>
              {#each group.items as item (item.value)}
                <option
                  value={item.value}
                  title={refusalTitle(item.value)}
                  disabled={unsupported(availableChoices.formats, item.value) ||
                    (reshaped && !shapeable(item.value)) ||
                    (outputIntent !== 'hdr' &&
                      [StudioExportFormat.HdrJpeg, StudioExportFormat.HdrHeic].includes(item.value))}
                  >{$t(item.label)}</option
                >
              {/each}
            </optgroup>
          {/each}
        </select>
      </label>
      {@render adjustedNote('format')}
      <label class="field" for="{fieldId}-resolution">
        <span>{$t('frameleaf_studio_export_resolution')}</span>
        <select
          id="{fieldId}-resolution"
          bind:value={resolution}
          disabled={photo || audioOnly}
          onchange={() => {
            chosen = true;
            adjusted = null;
          }}
        >
          {#each resolutions as item (item.value)}
            <option value={item.value} disabled={unsupported(choices.resolutions, item.value)}
              >{reshaped && shapedSize(shape, item.value)
                ? sizeLabel(shapedSize(shape, item.value)!)
                : $t(item.label)}</option
            >
          {/each}
        </select>
      </label>
      <label class="field" for="{fieldId}-destination">
        <span>{$t('frameleaf_studio_export_destination')}</span>
        <select id="{fieldId}-destination" bind:value={destination}>
          {#each destinations as item (item.value)}
            <option value={item.value}>{$t(item.label)}</option>
          {/each}
        </select>
      </label>
      {#if hdrSizesOff}
        <p class="note wide" data-testid="studio-export-hdr-size">{$t('frameleaf_studio_render_refusal_hdr_size')}</p>
      {/if}
      {#if !photo && !audioOnly}
        <label class="field" for="{fieldId}-subtitles">
          <span>{$t('frameleaf_studio_export_subtitles')}</span>
          <select id="{fieldId}-subtitles" bind:value={subtitleMode}>
            <option value={StudioExportSubtitleMode.Burn}>{$t('frameleaf_studio_export_subtitles_burn')}</option>
            <option value={StudioExportSubtitleMode.Off}>{$t('frameleaf_studio_export_subtitles_off')}</option>
            <option value={StudioExportSubtitleMode.Embedded} disabled={!embeddedAvailable}
              >{$t('frameleaf_studio_export_subtitles_embedded')}</option
            >
            <option value={StudioExportSubtitleMode.Sidecar} disabled={!sidecarAvailable}
              >{$t('frameleaf_studio_export_subtitles_sidecar')}</option
            >
          </select>
        </label>
        {#if captionLanguages.length > 0 && subtitleMode !== StudioExportSubtitleMode.Off}
          <!-- FL-641: the languages ticked "Subtitle track in the export" are saved as their own files. -->
          <p class="note" data-testid="studio-export-caption-languages">
            {$t('frameleaf_studio_export_caption_languages', { values: { languages: captionLanguages.join(', ') } })}
          </p>
        {/if}
      {/if}
    </div>

    {#if graphUsesAi}
      <div class="credentials-row" data-testid="studio-export-content-credentials">
        <label class="credentials-toggle" for="{fieldId}-content-credentials">
          <input
            id="{fieldId}-content-credentials"
            type="checkbox"
            bind:checked={addContentCredentials}
            data-testid="studio-export-content-credentials-toggle"
          />
          <span class="credentials-copy">
            <span class="credentials-title">
              <Icon icon={mdiShieldCheckOutline} size="16" aria-hidden={true} />
              {$t('frameleaf_studio_export_add_content_credentials')}
            </span>
            <span class="credentials-hint">
              {addContentCredentials
                ? $t('frameleaf_studio_export_add_content_credentials_hint')
                : $t('frameleaf_studio_export_add_content_credentials_off_hint')}
            </span>
          </span>
        </label>
      </div>
    {/if}

    {#snippet unavailableList()}
      <ul>
        {#each unavailable as group (group.text)}
          <li><strong>{group.names}</strong>: {group.text}</li>
        {/each}
      </ul>
    {/snippet}
    {#if unavailable.length > 0 && look.isV2}
      <details class="unavailable" data-testid="studio-export-unavailable">
        <summary class="unavailable-title">{$t('frameleaf_studio_export_unavailable_title')}</summary>
        {@render unavailableList()}
      </details>
    {:else if unavailable.length > 0}
      <div class="unavailable" role="note" data-testid="studio-export-unavailable">
        <p class="unavailable-title">{$t('frameleaf_studio_export_unavailable_title')}</p>
        {@render unavailableList()}
      </div>
    {/if}

    <!-- Colour, quality and a partial range are for the occasional export; most never open this. -->
    <details class="advanced" bind:open={advancedOpen}>
      <summary>{$t('frameleaf_studio_export_advanced')}</summary>
      <div class="advanced-body">
        <div class="grid">
          <label class="field" for="{fieldId}-color">
            <span>{$t('frameleaf_studio_export_color')}</span>
            <select id="{fieldId}-color" bind:value={() => color, pickColor} disabled={photo || audioOnly || reshaped}>
              {#each colors as item (item.value)}
                <option value={item.value} disabled={unsupported(availableChoices.colors, item.value)}
                  >{$t(item.label)}</option
                >
              {/each}
            </select>
          </label>
          <label class="field" for="{fieldId}-quality">
            <span>{$t('frameleaf_studio_export_quality')}</span>
            <select id="{fieldId}-quality" bind:value={quality} disabled={photo}>
              {#each qualities as item (item.value)}
                <option value={item.value}>{$t(item.label)}</option>
              {/each}
            </select>
          </label>
          <label class="field" for="{fieldId}-range">
            <span>{$t('frameleaf_studio_export_range')}</span>
            <select id="{fieldId}-range" bind:value={rangeMode}>
              <option value="all">{$t('frameleaf_studio_export_range_all')}</option>
              <option value="frames">{$t('frameleaf_studio_export_range_frames')}</option>
            </select>
          </label>
          {#if rangeMode === 'frames'}
            <label class="field" for="{fieldId}-in-point">
              <span>{$t('frameleaf_studio_export_range_start')}</span>
              <input
                id="{fieldId}-in-point"
                type="number"
                aria-invalid={isMarked('in-point')}
                aria-describedby={isMarked('in-point') ? rangeError : undefined}
                min="0"
                step="1"
                bind:value={inPoint}
              />
            </label>
            {#if !photo}
              <label class="field" for="{fieldId}-out-point">
                <span>{$t('frameleaf_studio_export_range_end')}</span>
                <input
                  id="{fieldId}-out-point"
                  type="number"
                  aria-invalid={isMarked('out-point')}
                  aria-describedby={isMarked('out-point') ? rangeError : undefined}
                  min="1"
                  step="1"
                  bind:value={outPoint}
                />
              </label>
            {/if}
          {/if}
        </div>
        {@render adjustedNote('color')}
        {#if rangeMode === 'frames' && selectedRange === null}
          <p class="note error" role="status" id={rangeError}>
            {$t('frameleaf_studio_export_range_invalid')}
          </p>
        {/if}

        {#if !photo && !audioOnly && !reshaped && color === StudioExportColor.Preserve}
          <label class="note">
            <input type="checkbox" bind:checked={declarePqMastering} />
            {$t('frameleaf_studio_export_mastering_preserve')}
          </label>
        {/if}
        {#if !photo && !audioOnly && needsMastering}
          <fieldset class="smooth">
            <legend>{$t('frameleaf_studio_export_mastering_title')}</legend>
            <p class="note">{$t('frameleaf_studio_export_mastering_hint')}</p>
            <p class="note" id="{fieldId}-mastering-usual">
              {$t('frameleaf_studio_export_mastering_usual', { values: { max: '1000', min: '0.005' } })}
            </p>
            <div class="grid">
              <label class="field" for="{fieldId}-mastering-max">
                <span>{$t('frameleaf_studio_export_mastering_max')}</span>
                <input
                  id="{fieldId}-mastering-max"
                  aria-invalid={isMarked('mastering-max')}
                  aria-describedby="{fieldId}-mastering-usual{isMarked('mastering-max') ? ` ${masteringError}` : ''}"
                  type="number"
                  min="0"
                  max="10000"
                  step="0.0001"
                  required
                  bind:value={maxNits}
                />
              </label>
              <label class="field" for="{fieldId}-mastering-min">
                <span>{$t('frameleaf_studio_export_mastering_min')}</span>
                <input
                  id="{fieldId}-mastering-min"
                  aria-invalid={isMarked('mastering-min')}
                  aria-describedby="{fieldId}-mastering-usual{isMarked('mastering-min') ? ` ${masteringError}` : ''}"
                  type="number"
                  min="0"
                  max="10000"
                  step="0.0001"
                  required
                  bind:value={minNits}
                />
              </label>
            </div>
            {#if isMarked('mastering-max') || isMarked('mastering-min')}
              <p class="note error" role="status" id={masteringError}>
                <Icon icon={mdiAlertOutline} size="14" aria-hidden={true} />
                {$t(
                  masteringEmpty
                    ? 'frameleaf_studio_export_mastering_missing'
                    : 'frameleaf_studio_export_mastering_invalid',
                )}
              </p>
            {/if}
          </fieldset>
        {/if}
      </div>
    </details>

    <p class="note">{$t('frameleaf_studio_export_on_network')}</p>

    <!-- FL-162: Smooth motion is its own job on the exported video; the export itself renders at home. -->
    {#if !photo && !audioOnly && !multiDelivery}
      <fieldset class="smooth" data-testid="studio-export-smooth-motion">
        <legend>{$t('frameleaf_studio_export_smooth_motion')}</legend>
        <div
          class="segmented"
          role="radiogroup"
          use:rovingFocus
          aria-label={$t('frameleaf_studio_export_smooth_motion')}
        >
          <button type="button" role="radio" aria-checked={smoothFactor === null} onclick={() => (smoothFactor = null)}>
            {$t('frameleaf_studio_export_smooth_motion_off')}
          </button>
          {#each SMOOTH_FACTORS as factor (factor)}
            <button
              type="button"
              role="radio"
              aria-checked={smoothFactor === factor}
              onclick={() => (smoothFactor = factor)}
            >
              {$t('frameleaf_restoration_smooth_motion_factor', { values: { factor } })}
            </button>
          {/each}
        </div>
        {#if smoothFactor !== null}
          {#if interpolationDestinations}
            <ModelSlider
              workload="interpolation"
              value={smoothModelId}
              gpu={smoothGpu}
              route={smoothSliderRoute}
              cloudStops={smoothCloudStops}
              label={$t('frameleaf_restoration_smooth_motion_model')}
              hideLegend
              localDisabledReason={smoothLocal ? '' : $t('frameleaf_restoration_smooth_motion_no_local')}
              onChange={(id, state) => chooseSmoothStop(id, state.runsOn)}
            />
            <p class="note" role="status">
              {#if smoothRunsOn === 'cloud' && smoothDestination}
                {$t('frameleaf_studio_export_smooth_motion_cloud')}
              {:else if smoothRunsOn === 'local' && smoothLocal}
                {$t('frameleaf_studio_export_smooth_motion_local', { values: { name: smoothLocal.name } })}
              {:else}
                {$t('frameleaf_studio_export_smooth_motion_unavailable')}
              {/if}
            </p>
          {:else if capabilitiesFailed}
            <p class="note warning">{$t('frameleaf_studio_export_smooth_motion_unavailable')}</p>
          {:else}
            <p class="note" aria-busy="true">{$t('loading')}</p>
          {/if}
        {/if}
      </fieldset>
    {/if}

    {#if deliveryResults.length > 0}
      <ul class="delivery-results" aria-label={$t('frameleaf_studio_export_deliveries')}>
        {#each deliveryResults as result (result.shape)}
          <li class="delivery-result" class:failed={!result.queued} data-testid="studio-export-result-{result.shape}">
            <span class="shape-icon {result.shape}" aria-hidden="true"></span>
            <strong>{shapeName(result.shape)}</strong>
            <span class="delivery-status {result.queued ? 'checked' : 'failed'}"
              >{result.queued
                ? $t('frameleaf_studio_export_review_queued')
                : $t('frameleaf_studio_export_result_failed')}</span
            >
            {#if !result.queued && result.error}
              <p class="delivery-error">{result.error}</p>
            {/if}
          </li>
        {/each}
      </ul>
      {#if failedResults.length > 0 && failedResults.length < deliveryResults.length}
        <p class="note">
          {$t('frameleaf_studio_export_retry_hint', { values: { shapes: joinShapeNames(failedResults) } })}
        </p>
      {/if}
    {/if}
    <p class="summary" data-testid="studio-export-summary">
      <span class="sr-only">{$t('frameleaf_studio_export_summary_label')}:</span>
      {multiDelivery ? batchSummary : summary}
    </p>
  </div>
  {#snippet actions()}
    <!-- Why Export is off stays beside it, however long the form is (FL-2511). -->
    {#if empty}
      <p class="note warning reason" role="status" data-testid="studio-export-empty">
        <Icon icon={mdiAlertOutline} size="14" aria-hidden={true} />
        {$t('frameleaf_studio_export_empty')}
      </p>
    {/if}
    {#if outdatedWorker}
      <p class="note warning reason" role="status" data-testid="studio-export-outdated-worker">
        <Icon icon={mdiAlertOutline} size="14" aria-hidden={true} />
        {$t(
          authManager.authenticated && authManager.user.isAdmin
            ? 'frameleaf_studio_export_outdated_worker_admin'
            : 'frameleaf_studio_export_outdated_worker',
        )}
      </p>
    {/if}
    {#if !verdict.supported}
      <p class="note warning reason" role="status">
        <Icon icon={mdiAlertOutline} size="14" aria-hidden={true} />
        {refusalText(verdict.refusal)}
      </p>
    {/if}
    {#if slowHdr}
      <p class="note warning reason" role="status" data-testid="studio-export-slow-hdr">
        <Icon icon={mdiAlertOutline} size="14" aria-hidden={true} />
        {$t('frameleaf_studio_export_slow_hdr')}
      </p>
    {/if}
    {#if reshaped && (framingState === 'idle' || framingState === 'loading')}
      <p class="note reason" role="status" data-testid="studio-export-framing-wait">
        {$t('frameleaf_studio_reframe_loading')}
      </p>
    {/if}
    {#if smoothFactor !== null && !smoothDestination}
      {@const looked = interpolationDestinations !== null || capabilitiesFailed}
      <p class="note reason" class:warning={looked} role="status" data-testid="studio-export-smooth-blocker">
        {#if looked}
          <Icon icon={mdiAlertOutline} size="14" aria-hidden={true} />
          {$t('frameleaf_studio_export_smooth_motion_unavailable')}
        {:else}
          {$t('loading')}
        {/if}
      </p>
    {/if}
    {#if batchBlocker && !busy}
      <p class="note blocker" role="status" data-testid="studio-export-blocker">{batchBlocker}</p>
    {/if}
    {#if onSendBack}
      <!-- FL-1566: another editor's file, from the same place as a movie. -->
      <Button
        disabled={busy}
        onclick={() => {
          open = false;
          onSendBack();
        }}
      >
        <Icon icon={mdiFileExportOutline} size="16" aria-hidden={true} />
        {$t('frameleaf_studio_send_back_action')}
      </Button>
      <span class="spacer"></span>
    {/if}
    <Button onclick={() => (open = false)}>{$t('cancel')}</Button>
    <Button variant="primary" disabled={!canExport} onclick={submit}>
      <Icon icon={mdiExportVariant} size="16" aria-hidden={true} />
      {failedResults.length > 0 && retryPending
        ? $t('frameleaf_studio_export_retry', { values: { shapes: joinShapeNames(failedResults) } })
        : $t('frameleaf_studio_export_start')}
    </Button>
  {/snippet}
</Dialog>

<style>
  /* studio.css `.fls-dialog-grid`, `.fls-field`, `.fls-note`. */
  .export {
    display: grid;
    /* 16px between the blocks of a long form; 12px ran them together. */
    gap: var(--fl-space-4);
    margin-top: var(--fl-space-3);
    min-width: min(30rem, 100%);
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 0.75rem;
  }
  .field {
    display: grid;
    gap: 0.3rem;
    font-size: var(--fl-font-small);
    color: var(--fl-muted);
  }
  /* The names of the formats are long: on a line of their own they are not cut off (FL-2511). */
  .grid > .wide {
    grid-column: 1 / -1;
  }
  .field select,
  .field input {
    /* The control height: 36px with a mouse, the touch size on a tablet. */
    min-height: var(--fl-control-height);
    padding: 0 var(--fl-space-3);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    background: var(--fl-panel);
    color: var(--fl-text);
    font: inherit;
  }
  .credentials-row {
    padding-top: var(--fl-space-3);
    border-top: 1px solid var(--fl-border);
  }
  .credentials-toggle {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    align-items: start;
    gap: var(--fl-space-3);
    cursor: pointer;
  }
  .credentials-toggle input[type='checkbox'] {
    margin-top: 0.15rem;
    width: 1rem;
    height: 1rem;
    accent-color: var(--fl-accent);
    cursor: pointer;
  }
  .credentials-copy {
    display: grid;
    gap: var(--fl-space-1);
  }
  .credentials-title {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
    color: var(--fl-text);
    font-size: var(--fl-font-small);
    font-weight: 600;
  }
  .credentials-title :global(svg) {
    color: var(--fl-accent);
  }
  .credentials-hint {
    color: var(--fl-muted);
    font-size: var(--fl-font-micro);
    line-height: 1.45;
  }
  .note {
    display: flex;
    align-items: center;
    gap: 0.35rem;
    margin: 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .note.warning {
    color: var(--fl-warning);
  }
  .note.error {
    color: var(--fl-danger);
  }
  .note.adjusted {
    color: var(--fl-text);
  }
  .field input[aria-invalid='true'] {
    border-color: var(--fl-danger);
  }
  /* Which of the two is being asked for now. */
  .field input[aria-invalid='true']:focus {
    box-shadow: 0 0 0 2px var(--fl-danger);
  }
  /* studio-upgrades.css `.flu-export-shape`, `.flu-shapes`, `.flu-shape` */
  /* studio-delivery.css `.flx-unavailable` (FL-1116 UI audit). */
  .unavailable {
    display: grid;
    gap: var(--fl-space-2);
    padding: var(--fl-space-2) var(--fl-space-3);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  details.unavailable > ul {
    padding-top: var(--fl-space-2);
  }
  summary.unavailable-title {
    cursor: pointer;
  }
  .unavailable-title {
    margin: 0;
    color: var(--fl-text);
    font-weight: 600;
  }
  .unavailable ul {
    display: grid;
    gap: var(--fl-space-2);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  /* studio-delivery.css `.flx-shape`, `.flx-status`, `.flx-result` (FL-1116 UI audit). */
  .delivery-row,
  .delivery-result {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto auto;
    align-items: center;
    gap: var(--fl-space-2) var(--fl-space-3);
    min-height: 48px;
    padding: var(--fl-space-2) var(--fl-space-3);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    font-size: 13px;
    color: var(--fl-text);
  }
  .delivery-row.off {
    color: var(--fl-muted);
  }
  .delivery-pick {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
  }
  .delivery-status,
  .delivery-here {
    font-size: var(--fl-font-small);
    color: var(--fl-muted);
  }
  .delivery-status.checked,
  .delivery-status.ready {
    color: var(--fl-success);
  }
  .delivery-status.needs,
  .delivery-status.again {
    color: var(--fl-warning);
  }
  .delivery-status.failed {
    color: var(--fl-danger);
  }
  .delivery-results {
    display: grid;
    gap: var(--fl-space-2);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .delivery-result {
    grid-template-columns: auto minmax(0, 1fr) auto;
  }
  .delivery-result.failed {
    border-color: color-mix(in srgb, var(--fl-danger) 55%, var(--fl-border));
  }
  .delivery-error {
    grid-column: 1 / -1;
    margin: 0;
    color: var(--fl-text);
    font-size: var(--fl-font-small);
  }
  .blocker {
    flex: 1 1 12rem;
    justify-content: flex-end;
  }
  .shape-choice {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-3);
    font-size: var(--fl-font-small);
    color: var(--fl-muted);
  }
  .shapes {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: var(--fl-space-2);
  }
  .shape {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    min-height: 48px;
    padding: var(--fl-space-3);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    background: var(--fl-raised);
    color: var(--fl-text);
    font: inherit;
    font-size: 13px;
    text-align: start;
    cursor: pointer;
  }
  .shape[aria-checked='true'] {
    border-color: var(--fl-accent);
    box-shadow: 0 0 0 1px var(--fl-accent);
  }
  .shape-icon {
    flex-shrink: 0;
    border: 2px solid currentColor;
    border-radius: 3px;
    opacity: 0.8;
  }
  .shape-icon.landscape,
  .shape-icon.original {
    width: 24px;
    height: 14px;
  }
  .shape-icon.vertical {
    width: 12px;
    height: 22px;
  }
  .shape-icon.square {
    width: 18px;
    height: 18px;
  }
  .reframe-status {
    padding-bottom: var(--fl-space-6);
    border-bottom: 1px solid var(--fl-border);
  }
  .presets {
    display: grid;
    gap: var(--fl-space-1);
    font-size: var(--fl-font-small);
    color: var(--fl-muted);
  }
  .advanced summary {
    display: inline-flex;
    align-items: center;
    padding-inline: var(--fl-space-2);
    margin-inline-start: calc(var(--fl-space-2) * -1);
    gap: var(--fl-space-2);
    border-radius: var(--fl-radius-control);
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    cursor: pointer;
  }
  /* `display: inline-flex` drops the native disclosure marker; a chevron keeps "Advanced" reading as something that opens. */
  .advanced summary::after {
    content: '';
    width: 0.4rem;
    height: 0.4rem;
    border-inline-end: 1.5px solid currentColor;
    border-bottom: 1.5px solid currentColor;
    transform: translateY(-0.1rem) rotate(45deg);
  }
  @media (hover: hover) {
    .advanced summary:hover {
      color: var(--fl-text);
      background: var(--fl-raised);
    }
  }
  .advanced[open] summary {
    color: var(--fl-text);
  }
  .advanced[open] summary::after {
    transform: translateY(0.1rem) rotate(-135deg);
  }
  .advanced-body {
    display: grid;
    gap: var(--fl-space-3);
    padding-top: var(--fl-space-2);
  }
  /* What the person will get, in one line, just above the button that makes it. */
  .summary {
    margin: 0;
    padding-top: var(--fl-space-3);
    border-top: 1px solid var(--fl-border);
    color: var(--fl-text);
    font-size: var(--fl-font-callout);
    font-weight: 600;
  }
  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip: rect(0 0 0 0);
    white-space: nowrap;
  }
  .smooth {
    display: grid;
    gap: 0.5rem;
    margin: 0;
    padding: 0;
    border: 0;
  }
  .smooth legend {
    margin-bottom: 0.3rem;
    font-size: var(--fl-font-small);
    color: var(--fl-muted);
  }
  /* studio.css `.fls-segmented` */
  .segmented {
    display: inline-flex;
    flex-wrap: wrap;
    gap: var(--fl-space-half);
    padding: var(--fl-space-half);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-pill);
    background: var(--fl-canvas);
    justify-self: start;
  }
  .segmented button {
    /* With the track's padding and border, the control height of the fields around it. */
    min-height: calc(var(--fl-control-height) - 6px);
    padding: 0 var(--fl-space-4);
    border: 0;
    border-radius: var(--fl-radius-pill);
    background: transparent;
    color: var(--fl-muted);
    font: inherit;
    font-size: var(--fl-font-small);
    cursor: pointer;
  }
  .segmented button:disabled {
    opacity: 0.45;
  }
  .segmented button[aria-checked='true'] {
    background: var(--fl-panel);
    color: var(--fl-text);
    box-shadow: var(--fl-shadow-1);
  }
  /* In the dialog's own footer, which stays in view: a reason has a line of its own above the buttons. */
  .reason {
    flex: 1 1 100%;
  }
  .spacer {
    flex: 1;
  }
  @media (max-width: 520px) {
    .grid,
    .shapes {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
