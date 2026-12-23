/**
 * The local (white and green) stops of the model pickers (FL-189; prototype ModelSlider.jsx and
 * gpu-model-catalog.mjs `bandFor`). A local stop is a real choice: it writes the model setting of
 * that kind of work, and the ML container downloads the named model the first time
 * a job uses it. Only names the setting already accepts are offered, the same ones the Machine
 * learning settings list (`DESCRIPTION_MODEL_PROFILES` and `FALLBACK_MODEL_PROFILES`), so a stop
 * never names a model the container cannot fetch or load.
 *
 * Only descriptions has a local model setting (`machineLearning.imageDescription.modelName`).
 * Restoration and Smooth motion run on dedicated workers that bring their own pinned models: what the
 * connected ones report is shown read-only (`homeStops`), because no setting keeps a default for them.
 * Upscale and Studio AI report nothing to show here, so their pickers have the blue band only.
 *
 * Bands follow the stored Hardware & GPU check of the ML container: green when the model fits its
 * GPU, white when it runs on the processor, and unavailable otherwise. Without a check every stop is
 * white, since nothing says which fit. Which models load at all depends on the ML image, not the GPU
 * (FL-427): the processor image has torch but no OpenVINO GenAI, the OpenVINO image the reverse.
 */
import {
  AssetRestorationMode,
  CloudMlModelGroup,
  RestorationModelState,
  type HardwareCheckResponseDto,
  type MlRestorationModelsResponseDto,
} from '@frameleaf/sdk';
import { desktopFleetFromHardware, workerFromHardware, type RoutedWorkload } from '$lib/frameleaf/cloud-ml';
import {
  type DesktopGpuCandidate,
  type DesktopStopInfo,
  type DetectedGpu,
  type RouteMode,
} from '$lib/frameleaf/gpu-model-catalog';

export type LocalModel = {
  /** The name the setting takes; the ML container downloads it the first time a job uses it. */
  value: string;
  name: string;
  /** The stop's short label. */
  short: string;
  /** GPU memory it needs, about, in GB. */
  vramGb: number;
  /**
   * The ML images (`mlImage`) that load it, and where it runs in each: `gpu` only on the image's GPU,
   * `any` on the GPU when it fits and on the processor otherwise. An image left out cannot load it.
   */
  images: Readonly<Partial<Record<string, 'gpu' | 'cpu' | 'any'>>>;
  noteKey: string;
};

// Florence runs on torch: the processor image's on the CPU, the CUDA image's on the GPU (or the CPU
// when CUDA is unavailable). Qwen2.5-VL runs on CUDA through torch, or as a converted OpenVINO build.
// Qwen3.5 4B runs through the llama.cpp server the CUDA and OpenVINO images ship, on a GPU it reaches or
// the processor. The processor image has no llama.cpp server.
const FLORENCE = Object.freeze({ cpu: 'cpu', cuda: 'any' } as const);
const LLAMA = Object.freeze({ cuda: 'any', openvino: 'any' } as const);
const QWEN_CONVERTED = Object.freeze({ cuda: 'gpu', openvino: 'any' } as const);
const CUDA_ONLY = Object.freeze({ cuda: 'gpu' } as const);

/**
 * Description models, lightest first. The memory figures are the hints of the Machine learning
 * settings and the Image enrichment guide.
 */
export const LOCAL_DESCRIPTION_MODELS: readonly LocalModel[] = Object.freeze([
  {
    value: 'microsoft/Florence-2-base-ft',
    name: 'Florence-2 base',
    short: 'Florence-2 base',
    vramGb: 1,
    images: FLORENCE,
    noteKey: 'admin.frameleaf_model_local_note_florence',
  },
  {
    value: 'microsoft/Florence-2-large-ft',
    name: 'Florence-2 large',
    short: 'Florence-2 large',
    vramGb: 3,
    images: FLORENCE,
    noteKey: 'admin.frameleaf_model_local_note_florence',
  },
  {
    value: 'Qwen/Qwen2.5-VL-3B-Instruct',
    name: 'Qwen2.5-VL 3B',
    short: 'Qwen2.5 3B',
    vramGb: 6,
    images: QWEN_CONVERTED,
    noteKey: 'admin.frameleaf_model_local_note_qwen2_5_vl_3b',
  },
  {
    value: 'Qwen/Qwen3.5-4B',
    name: 'Qwen3.5 4B',
    short: 'Qwen3.5 4B',
    vramGb: 6,
    images: LLAMA,
    noteKey: 'admin.frameleaf_model_local_note_qwen3_5_4b',
  },
  {
    value: 'Qwen/Qwen2.5-VL-7B-Instruct',
    name: 'Qwen2.5-VL 7B',
    short: 'Qwen2.5 7B',
    vramGb: 16,
    images: QWEN_CONVERTED,
    noteKey: 'admin.frameleaf_model_local_note_qwen2_5_vl_7b',
  },
  {
    value: 'Qwen/Qwen3-VL-30B-A3B-Instruct',
    name: 'Qwen3-VL 30B-A3B',
    short: 'Qwen3 30B',
    vramGb: 60,
    images: CUDA_ONLY,
    noteKey: 'admin.frameleaf_model_local_note_qwen3_vl_30b_a3b',
  },
  {
    value: 'Qwen/Qwen2.5-VL-32B-Instruct',
    name: 'Qwen2.5-VL 32B',
    short: 'Qwen2.5 32B',
    vramGb: 64,
    images: CUDA_ONLY,
    noteKey: 'admin.frameleaf_model_local_note_qwen2_5_vl_32b',
  },
  {
    value: 'Qwen/Qwen2.5-VL-72B-Instruct',
    name: 'Qwen2.5-VL 72B',
    short: 'Qwen2.5 72B',
    vramGb: 144,
    images: CUDA_ONLY,
    noteKey: 'admin.frameleaf_model_local_note_qwen2_5_vl_72b',
  },
]);

/**
 * Expanded description models offered when an enrolled Frameleaf Desktop GPU is connected
 * (Desktop GPU expansion §3.1: Qwen3.5 4B..35B-A3B, Gemma 4 E4B/12B alongside Florence-2 & Qwen2.5-VL).
 */
export const DESKTOP_DESCRIPTION_MODELS: readonly LocalModel[] = Object.freeze([
  {
    value: 'microsoft/Florence-2-large-ft',
    name: 'Florence-2 large',
    short: 'Florence-2',
    vramGb: 2,
    images: FLORENCE,
    noteKey: 'admin.frameleaf_model_local_note_florence',
  },
  {
    value: 'Qwen/Qwen2.5-VL-3B-Instruct',
    name: 'Qwen2.5-VL 3B',
    short: 'Qwen2.5 3B',
    vramGb: 6,
    images: QWEN_CONVERTED,
    noteKey: 'admin.frameleaf_model_local_note_qwen2_5_vl_3b',
  },
  {
    value: 'Qwen/Qwen3.5-4B',
    name: 'Qwen3.5 4B',
    short: 'Qwen3.5 4B',
    vramGb: 6,
    images: CUDA_ONLY,
    noteKey: 'frameleaf_model_note_qwen3_5_4b',
  },
  {
    value: 'google/gemma-4-E4B',
    name: 'Gemma 4 E4B',
    short: 'Gemma 4 E4B',
    vramGb: 8,
    images: CUDA_ONLY,
    noteKey: 'frameleaf_model_note_gemma4_e4b',
  },
  {
    value: 'Qwen/Qwen2.5-VL-7B-Instruct',
    name: 'Qwen2.5-VL 7B',
    short: 'Qwen2.5 7B',
    vramGb: 10,
    images: QWEN_CONVERTED,
    noteKey: 'admin.frameleaf_model_local_note_qwen2_5_vl_7b',
  },
  {
    value: 'Qwen/Qwen3.5-9B',
    name: 'Qwen3.5 9B',
    short: 'Qwen3.5 9B',
    vramGb: 12,
    images: CUDA_ONLY,
    noteKey: 'frameleaf_model_note_qwen3_5_9b',
  },
  {
    value: 'google/gemma-4-12B',
    name: 'Gemma 4 12B',
    short: 'Gemma 4 12B',
    vramGb: 16,
    images: CUDA_ONLY,
    noteKey: 'frameleaf_model_note_gemma4_12b',
  },
  {
    value: 'Qwen/Qwen3.5-27B',
    name: 'Qwen3.5 27B',
    short: 'Qwen3.5 27B',
    vramGb: 20,
    images: CUDA_ONLY,
    noteKey: 'frameleaf_model_note_qwen3_5_27b',
  },
  {
    value: 'Qwen/Qwen2.5-VL-32B-Instruct',
    name: 'Qwen2.5-VL 32B',
    short: 'Qwen2.5 32B',
    vramGb: 24,
    images: CUDA_ONLY,
    noteKey: 'admin.frameleaf_model_local_note_qwen2_5_vl_32b',
  },
  {
    value: 'Qwen/Qwen3.5-35B-A3B',
    name: 'Qwen3.5 35B-A3B',
    short: 'Qwen3.5 35B',
    vramGb: 24,
    images: CUDA_ONLY,
    noteKey: 'frameleaf_model_note_qwen3_5_35b_a3b',
  },
]);

/** The local models a routed kind of work offers; empty where this server has no model setting for it. */
export const localModelsFor = (row: RoutedWorkload): readonly LocalModel[] =>
  row === 'descriptions' ? LOCAL_DESCRIPTION_MODELS : [];

/** Description models for the detected hardware (includes Frameleaf Desktop GPU models when enrolled). */
export const descriptionModelsForHardware = (
  check: HardwareCheckResponseDto | null | undefined,
): readonly LocalModel[] =>
  desktopFleetFromHardware(check).length > 0 ? DESKTOP_DESCRIPTION_MODELS : LOCAL_DESCRIPTION_MODELS;

/** What the stored Hardware & GPU check says about the ML container. */
export type LocalHardware = {
  /** A check reached the ML container and it reported its image; without both nothing says which fit. */
  known: boolean;
  gpu: DetectedGpu | null;
  /** The ML image flavour (cpu, cuda, openvino, rocm, …). */
  image: string | null;
  desktopFleet?: readonly DesktopGpuCandidate[];
};

export const localHardware = (check: HardwareCheckResponseDto | null | undefined): LocalHardware => {
  const desktopFleet = desktopFleetFromHardware(check);
  return {
    known: !!check?.ml.reachable && !!check.mlImage,
    gpu: workerFromHardware(check).gpu,
    image: check?.mlImage ?? null,
    ...(desktopFleet.length > 0 && { desktopFleet }),
  };
};

export type LocalBand = 'cpu' | 'gpu' | 'none';

export type LocalReason =
  | { kind: 'memory'; needs: number; gpu: string; has: number }
  | { kind: 'memory-no-gpu'; needs: number }
  | { kind: 'image'; image: string }
  | { kind: 'cloud-only' };

export type LocalStop = {
  model: LocalModel;
  band: LocalBand;
  /** Why the stop cannot be chosen; null when it can. */
  reason: LocalReason | null;
  desktop?: DesktopStopInfo | null;
};

const pickDesktopForLocal = (
  model: LocalModel,
  desktopFleet: readonly DesktopGpuCandidate[] = [],
): DesktopGpuCandidate | null => {
  if (desktopFleet.length === 0) {
    return null;
  }
  const sorted = [...desktopFleet].sort((a, b) => Number(a.sleeping) - Number(b.sleeping) || b.vramGb - a.vramGb);
  return sorted.find((desktop) => desktop.vramGb >= model.vramGb) ?? null;
};

const bandOf = (
  model: LocalModel,
  hardware: LocalHardware,
): { band: LocalBand; reason: LocalReason | null; desktop?: DesktopStopInfo | null } => {
  const desktopMatch = pickDesktopForLocal(model, hardware.desktopFleet);
  if (!hardware.known || !hardware.image) {
    if (desktopMatch) {
      return { band: 'gpu', reason: null, desktop: { computer: desktopMatch, sleeping: desktopMatch.sleeping } };
    }
    return { band: 'cpu', reason: null };
  }
  const { gpu, image } = hardware;
  const where = model.images[image];
  if (where && where !== 'cpu' && gpu && gpu.vramGb >= model.vramGb) {
    return { band: 'gpu', reason: null };
  }
  if (desktopMatch) {
    return { band: 'gpu', reason: null, desktop: { computer: desktopMatch, sleeping: desktopMatch.sleeping } };
  }
  if (!where) {
    return { band: 'none', reason: { kind: 'image', image } };
  }
  if (where !== 'gpu') {
    return { band: 'cpu', reason: null };
  }
  return gpu
    ? { band: 'none', reason: { kind: 'memory', needs: model.vramGb, gpu: gpu.name, has: gpu.vramGb } }
    : { band: 'none', reason: { kind: 'memory-no-gpu', needs: model.vramGb } };
};

/** The local side of one picker: its stops and the setting they write. */
export type LocalSide = {
  stops: LocalStop[];
  /** The model name in the settings draft. */
  value: string;
  /** The saved model name; a different draft value waits for the settings bar. */
  saved: string;
  hardware: LocalHardware;
  /** Settings come from a configuration file, so they cannot be changed here. */
  disabled: boolean;
  /**
   * What connected computers report they can run, shown but not chosen here: no setting keeps a default
   * model for that work, so the model is picked when a job starts.
   */
  readOnly?: boolean;
  onChoose: (value: string) => void;
};

/**
 * Every local stop with its band. Work set to Cloud only never uses this server's model, so its
 * local stops cannot be chosen there (the prototype's `positionState`).
 */
export const localStops = (models: readonly LocalModel[], hardware: LocalHardware, route: RouteMode): LocalStop[] =>
  models.map((model) => {
    const { band, reason, desktop } = bandOf(model, hardware);
    return {
      model,
      band,
      reason: reason ?? (route === 'cloud' ? { kind: 'cloud-only' } : null),
      ...(desktop && { desktop }),
    };
  });

/** Which reported kind of model a model group is. Upscaling has none: computers report only these. */
const HOME_MODE: Partial<Record<CloudMlModelGroup, AssetRestorationMode>> = {
  [CloudMlModelGroup.RestorationFaithful]: AssetRestorationMode.Faithful,
  [CloudMlModelGroup.RestorationCreative]: AssetRestorationMode.Creative,
  [CloudMlModelGroup.Interpolation]: AssetRestorationMode.SmoothMotion,
};

/**
 * The green stops of a restoration or Smooth motion group: the models connected computers answered that
 * they can run now, once each, in the order they listed them. A computer that didn't answer, and a model
 * not ready, adds nothing, because green must mean it can really run here.
 */
export const homeStops = (
  reports: readonly Pick<MlRestorationModelsResponseDto, 'reachable' | 'models'>[],
  group: CloudMlModelGroup,
): LocalStop[] => {
  const mode = HOME_MODE[group];
  if (!mode) {
    return [];
  }
  const ready = reports
    .filter((report) => report.reachable)
    .flatMap((report) => report.models)
    .filter((model) => model.mode === mode && model.state === RestorationModelState.Available);
  return [...new Map(ready.map((model) => [model.id, model])).values()].map((model) => ({
    model: {
      value: model.id,
      name: model.displayName,
      short: model.displayName,
      vramGb: 0,
      images: {},
      noteKey: '',
    },
    band: 'gpu' as const,
    reason: null,
  }));
};
