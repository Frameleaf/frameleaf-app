import { createHash } from 'node:crypto';
import type { MachineLearningConfig, SystemConfig } from 'src/config.js';
import type { DesktopModelAvailability, DesktopV3ModelAvailability } from 'src/dtos/desktop-model-inventory.dto.js';
import type { DesktopClipSpaces } from 'src/utils/desktop-clip-space.js';
import type {
  DesktopModelCatalogue,
  DesktopV3ModelCatalogue,
  DesktopV3ModelProfile,
} from 'src/utils/desktop-model-catalogue.js';
import { desktopInventoryWorkloads } from 'src/dtos/desktop-model-inventory.dto.js';
import { MlWorkload } from 'src/enum.js';
import { findDesktopClipSpace } from 'src/utils/desktop-clip-space.js';
import { descriptionEntries, desktopDescriptionModel } from 'src/utils/desktop-description.js';
import { faceEntries } from 'src/utils/desktop-face.js';
import {
  DESKTOP_V3_WORKLOAD_KEYS,
  type DesktopAffinityConfig,
  type DesktopCategorySwitches,
  type DesktopHardwareProfile,
  type DesktopV3WorkloadKey,
  PRO_GPU_WORKLOAD_KEYS,
  isDesktopWorkloadCategoryEnabled,
} from 'src/utils/desktop-gpu-policy.js';
import { desktopImageModelKey } from 'src/utils/desktop-model-catalogue.js';
import { ocrEntries } from 'src/utils/desktop-ocr.js';
import { canonicalJson } from 'src/utils/object.js';

/** What each enabled task asks of a desktop: the catalogue profile for the configured model, whatever the routing. */
export const selectDesktopModelInventory = ({
  config,
  catalogue,
  spaces,
  provider,
  runtimeSourceRevision,
}: {
  config: MachineLearningConfig;
  catalogue: DesktopModelCatalogue;
  spaces: DesktopClipSpaces;
  provider: string;
  runtimeSourceRevision: string;
}): DesktopModelAvailability[] =>
  desktopInventoryWorkloads.map((workload) => {
    const model =
      workload === MlWorkload.Clip
        ? config.clip
        : workload === MlWorkload.Ocr
          ? config.ocr
          : workload === MlWorkload.Face
            ? config.facialRecognition
            : undefined;
    const enrichment = [config.imageDescription, config.nsfwDetection].filter((item) => item.enabled);
    const modelNames = (model ? [model.modelName] : enrichment.map((item) => item.modelName)).filter(
      (name) => name.length > 0 && name.length <= 512,
    );
    const result = (state: DesktopModelAvailability['state'], modelKeys: string[] = []): DesktopModelAvailability => ({
      workload,
      state,
      modelNames,
      modelKeys,
    });
    if (!config.enabled || !(model ? model.enabled : enrichment.length > 0)) return result('disabled');
    if (!model) {
      // FD-31: of enrichment a desktop runs only descriptions, and only with a model the catalogue has for it.
      const name = config.imageDescription.enabled
        ? desktopDescriptionModel(config.imageDescription.modelName)
        : undefined;
      const keys = catalogue.profiles
        .filter(
          (item) =>
            item.workload === 'description' &&
            item.modelName === name &&
            item.spec.provider === provider &&
            item.runtimeSourceRevision === runtimeSourceRevision &&
            canonicalJson(item.spec.entries) === canonicalJson(descriptionEntries(item.modelName)),
        )
        .map((item) => item.modelKey);
      return keys.length === 1 ? result('eligible', keys) : result('unsupported');
    }
    const profiles = catalogue.profiles.filter(
      (item) =>
        item.workload === workload &&
        item.modelName === model.modelName &&
        item.spec.provider === provider &&
        item.runtimeSourceRevision === runtimeSourceRevision &&
        (workload !== MlWorkload.Face || item.modelKey === desktopImageModelKey('face', model.modelName)) &&
        (workload !== MlWorkload.Ocr || item.modelKey === desktopImageModelKey('ocr', model.modelName)) &&
        (workload === MlWorkload.Face
          ? canonicalJson(item.spec.entries) === canonicalJson(faceEntries(config.facialRecognition))
          : workload === MlWorkload.Ocr
            ? canonicalJson(item.spec.entries) === canonicalJson(ocrEntries(config.ocr))
            : true),
    );
    const keys = profiles.map((item) => item.modelKey);
    if (workload === MlWorkload.Clip) {
      const space = keys.length > 0 ? findDesktopClipSpace(spaces, keys[0]) : undefined;
      if (
        !space ||
        keys.length !== 3 ||
        [space.visualModelKey, ...space.textModelKeys].some((key) => !keys.includes(key))
      )
        return result('unsupported');
    } else if (keys.length !== 1) return result('unsupported');
    return result('eligible', keys);
  });

/**
 * Profiles built from `deterministic_artifacts(...)` placeholders have a synthetic snapshot revision
 * (`sha256("frameleaf-mirror-snapshot:" + modelName).slice(0, 40)`). Code-only tasks like `scan-split`
 * carry only the local `refs/main` marker and require zero downloads; any placeholder profile that still
 * lists downloadable artifacts has not been mirrored to Hugging Face yet and must not be assigned to a
 * desktop worker.
 */
const isUnmirroredPlaceholderProfile = (profile: DesktopV3ModelProfile): boolean => {
  const placeholderRev = createHash('sha256')
    .update(`frameleaf-mirror-snapshot:${profile.modelName}`)
    .digest('hex')
    .slice(0, 40);
  if (profile.modelSnapshotRevision !== placeholderRev) return false;
  return Object.keys(profile.artifactBytes).some(
    (name) => !(name.startsWith('models--frameleaf--') && name.endsWith('/refs/main')),
  );
};

const matchingProfilesForV3Workload = (
  workload: DesktopV3WorkloadKey,
  config: SystemConfig,
  catalogue: DesktopV3ModelCatalogue | DesktopModelCatalogue,
  provider: string,
  runtimeSourceRevision: string,
): { enabled: boolean; modelNames: string[]; profiles: DesktopV3ModelProfile[] } => {
  const v3Catalogue = catalogue as DesktopV3ModelCatalogue;
  const ml = config.machineLearning;
  const byWorkload = (nameFilter?: string) =>
    v3Catalogue.profiles.filter(
      (item) =>
        item.workload === workload &&
        item.spec.provider === provider &&
        item.runtimeSourceRevision === runtimeSourceRevision &&
        (nameFilter === undefined || item.modelName === nameFilter) &&
        !isUnmirroredPlaceholderProfile(item),
    );

  switch (workload) {
    case 'clip': {
      const profiles = byWorkload(ml.clip.modelName);
      return { enabled: ml.enabled && ml.clip.enabled, modelNames: [ml.clip.modelName], profiles };
    }
    case 'ocr': {
      const profiles = byWorkload(ml.ocr.modelName);
      return { enabled: ml.enabled && ml.ocr.enabled, modelNames: [ml.ocr.modelName], profiles };
    }
    case 'face': {
      const profiles = byWorkload(ml.facialRecognition.modelName);
      return {
        enabled: ml.enabled && ml.facialRecognition.enabled,
        modelNames: [ml.facialRecognition.modelName],
        profiles,
      };
    }
    case 'description': {
      const mapped = desktopDescriptionModel(ml.imageDescription.modelName);
      const profiles = mapped ? byWorkload(mapped) : [];
      return {
        enabled: ml.enabled && ml.imageDescription.enabled,
        modelNames: [ml.imageDescription.modelName],
        profiles,
      };
    }
    case 'face-eye-score': {
      const profiles = byWorkload();
      return {
        enabled: ml.enabled && ml.facialRecognition.enabled && ml.eyeScores.enabled,
        modelNames: [...new Set(profiles.map((item) => item.modelName))],
        profiles,
      };
    }
    case 'animal-detect':
    case 'animal-embed': {
      const profiles = byWorkload();
      return {
        enabled: ml.enabled && (ml.petRecognition?.enabled ?? false),
        modelNames: [...new Set(profiles.map((item) => item.modelName))],
        profiles,
      };
    }
    case 'nsfw-detection': {
      const profiles = byWorkload();
      return {
        enabled: ml.enabled && ml.nsfwDetection.enabled,
        modelNames: [ml.nsfwDetection.modelName],
        profiles,
      };
    }
    case 'video-moment-captions': {
      const profiles = byWorkload();
      return {
        enabled: ml.enabled && ml.videoUnderstanding.enabled,
        modelNames: [...new Set(profiles.map((item) => item.modelName))],
        profiles,
      };
    }
    case 'speech-transcribe': {
      const configured = ml.speech?.modelName ?? 'whisper-small';
      const profiles = byWorkload(configured);
      const resolved = profiles.length > 0 ? profiles : byWorkload();
      return {
        enabled: ml.enabled,
        modelNames: resolved.length > 0 ? [...new Set(resolved.map((item) => item.modelName))] : [configured],
        profiles: resolved,
      };
    }
    case 'speech-translate': {
      const profiles = byWorkload();
      return {
        enabled: ml.enabled && (ml.studioAudio?.translateCaptions ?? false),
        modelNames: [...new Set(profiles.map((item) => item.modelName))],
        profiles,
      };
    }
    case 'voice-cleanup': {
      const profiles = byWorkload();
      return {
        enabled: ml.enabled && (ml.studioAudio?.voiceCleanup ?? false),
        modelNames: [...new Set(profiles.map((item) => item.modelName))],
        profiles,
      };
    }
    case 'music-gen': {
      const profiles = byWorkload();
      return {
        enabled: ml.enabled && (ml.studioAudio?.movieMusic ?? false),
        modelNames: [...new Set(profiles.map((item) => item.modelName))],
        profiles,
      };
    }
    default: {
      const profiles = byWorkload();
      return {
        enabled: true,
        modelNames: [...new Set(profiles.map((item) => item.modelName))],
        profiles,
      };
    }
  }
};

export const selectDesktopV3ModelInventory = ({
  config,
  catalogue,
  spaces,
  provider,
  runtimeSourceRevision,
  categorySwitches,
  affinity,
  hardwareProfile,
}: {
  config: SystemConfig;
  catalogue: DesktopV3ModelCatalogue | DesktopModelCatalogue;
  spaces: DesktopClipSpaces;
  provider: string;
  runtimeSourceRevision: string;
  categorySwitches?: DesktopCategorySwitches;
  affinity?: DesktopAffinityConfig;
  hardwareProfile?: DesktopHardwareProfile | null;
}): DesktopV3ModelAvailability[] => {
  const hasProGpuPack = hardwareProfile?.proGpuPack.installed ?? false;
  return DESKTOP_V3_WORKLOAD_KEYS.map((workload) => {
    const affinityMode = affinity?.workloads?.[workload];
    const proGpuPackRequired = PRO_GPU_WORKLOAD_KEYS.has(workload);
    const matched = matchingProfilesForV3Workload(workload, config, catalogue, provider, runtimeSourceRevision);
    const modelNames = matched.modelNames.filter((name) => name.length > 0 && name.length <= 512).slice(0, 32);

    if (!matched.enabled || !isDesktopWorkloadCategoryEnabled(categorySwitches, workload)) {
      return {
        workload,
        state: 'disabled',
        modelNames,
        modelKeys: [],
        ...(affinityMode ? { affinityMode } : {}),
        proGpuPackRequired,
      };
    }

    if (affinityMode === 'server-only' || affinityMode === 'cloud') {
      return {
        workload,
        state: 'disabled',
        modelNames,
        modelKeys: [],
        affinityMode,
        proGpuPackRequired,
      };
    }

    if (proGpuPackRequired && !hasProGpuPack) {
      return {
        workload,
        state: 'pro-gpu-required',
        modelNames,
        modelKeys: [],
        ...(affinityMode ? { affinityMode } : {}),
        proGpuPackRequired: true,
      };
    }

    let profiles = matched.profiles;
    if (workload === 'clip' && profiles.length > 0) {
      const space = findDesktopClipSpace(spaces, profiles[0].modelKey);
      if (space) {
        const wantedKeys = new Set([space.visualModelKey, ...space.textModelKeys]);
        profiles = profiles.filter((item) => wantedKeys.has(item.modelKey));
      }
    }

    const modelKeys = profiles.map((item) => item.modelKey).slice(0, 32);
    if (modelKeys.length === 0) {
      return {
        workload,
        state: 'unsupported',
        modelNames,
        modelKeys: [],
        ...(affinityMode ? { affinityMode } : {}),
        proGpuPackRequired,
      };
    }

    return {
      workload,
      state: 'eligible',
      modelNames,
      modelKeys,
      profiles: profiles.slice(0, 32) as unknown as Record<string, unknown>[],
      ...(affinityMode ? { affinityMode } : {}),
      proGpuPackRequired,
    };
  });
};
