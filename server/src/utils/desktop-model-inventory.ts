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
  computeDesktopMemoryBudget,
  getMlWorkloadForDesktopKey,
  isDesktopWorkloadCategoryEnabled,
} from 'src/utils/desktop-gpu-policy.js';
import { desktopImageModelKey } from 'src/utils/desktop-model-catalogue.js';
import { ocrEntries } from 'src/utils/desktop-ocr.js';
import { canonicalJson } from 'src/utils/object.js';
import { desktopSpeechModel } from 'src/utils/speech.js';

/**
 * What each enabled task asks of a desktop: the catalogue profile for the configured model,
 * filtered by server workload routing (`routedWorkloads`) and static hardware memory specs
 * (`hardwareProfile`) when provided.
 */
export const selectDesktopModelInventory = ({
  config,
  catalogue,
  spaces,
  provider,
  runtimeSourceRevision,
  routedWorkloads,
  hardwareProfile,
}: {
  config: MachineLearningConfig;
  catalogue: DesktopModelCatalogue;
  spaces: DesktopClipSpaces;
  provider: string;
  runtimeSourceRevision: string;
  routedWorkloads?: ReadonlySet<MlWorkload>;
  hardwareProfile?: DesktopHardwareProfile | null;
}): DesktopModelAvailability[] => {
  const memoryBudget = computeDesktopMemoryBudget(hardwareProfile, provider);
  return desktopInventoryWorkloads.map((workload) => {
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
    if (routedWorkloads && !routedWorkloads.has(workload)) return result('pinned');
    if (!model) {
      // FD-31: of enrichment a desktop runs only descriptions, and only with a model the catalogue has for it.
      const name = config.imageDescription.enabled
        ? desktopDescriptionModel(config.imageDescription.modelName)
        : undefined;
      const matchedProfiles = catalogue.profiles.filter(
        (item) =>
          item.workload === 'description' &&
          item.modelName === name &&
          item.spec.provider === provider &&
          item.runtimeSourceRevision === runtimeSourceRevision &&
          canonicalJson(item.spec.entries) === canonicalJson(descriptionEntries(item.modelName)),
      );
      if (matchedProfiles.length !== 1) return result('unsupported');
      if (memoryBudget && matchedProfiles[0].spec.minMemoryBytes > memoryBudget.usableBytes) {
        return result('unsupported');
      }
      return result('eligible', [matchedProfiles[0].modelKey]);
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
    const maxMinMemory = Math.max(0, ...profiles.map((item) => item.spec.minMemoryBytes));
    if (memoryBudget && maxMinMemory > memoryBudget.usableBytes) {
      return result('unsupported');
    }
    return result('eligible', keys);
  });
};

/**
 * Profiles built from `deterministic_artifacts(...)` placeholders have a synthetic snapshot revision
 * (`sha256("frameleaf-mirror-snapshot:" + modelName).slice(0, 40)`). Code-only tasks like `scan-split`
 * carry only the local `refs/main` marker and require zero downloads; any placeholder profile that still
 * lists downloadable artifacts has not been mirrored to Hugging Face yet and must not be assigned to a
 * desktop worker.
 */
const unmirroredPlaceholderCache = new WeakMap<DesktopV3ModelProfile, boolean>();
export const isUnmirroredPlaceholderProfile = (profile: DesktopV3ModelProfile): boolean => {
  // The catalogue is loaded once and its profile objects live as long as it does: hash each one once.
  const cached = unmirroredPlaceholderCache.get(profile);
  if (cached !== undefined) return cached;
  const unmirrored = computeUnmirroredPlaceholder(profile);
  unmirroredPlaceholderCache.set(profile, unmirrored);
  return unmirrored;
};

const computeUnmirroredPlaceholder = (profile: DesktopV3ModelProfile): boolean => {
  const placeholderRev = createHash('sha256')
    .update(`frameleaf-mirror-snapshot:${profile.modelName}`)
    .digest('hex')
    .slice(0, 40);
  if (profile.modelSnapshotRevision !== placeholderRev) return false;
  return Object.keys(profile.artifactBytes).some(
    (name) => !(name.startsWith('models--frameleaf--') && name.endsWith('/refs/main')),
  );
};

/**
 * Picks the single configured model profile (or the lightest default profile when no explicit model
 * name is configured) so a single workload never assigns multiple competing models to a desktop.
 */
const pickSingleProfile = (
  profiles: DesktopV3ModelProfile[],
  preferredName?: string | null,
): DesktopV3ModelProfile[] => {
  if (profiles.length <= 1) return profiles;
  if (preferredName) {
    const exact = profiles.filter((item) => item.modelName === preferredName);
    if (exact.length > 0) return [exact[0]];
  }
  const sorted = [...profiles].sort(
    (a, b) => a.spec.minMemoryBytes - b.spec.minMemoryBytes || a.modelName.localeCompare(b.modelName),
  );
  return [sorted[0]];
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
  const restoration = config.editing?.restoration;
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
      const profiles = pickSingleProfile(byWorkload(ml.ocr.modelName), ml.ocr.modelName);
      return { enabled: ml.enabled && ml.ocr.enabled, modelNames: [ml.ocr.modelName], profiles };
    }
    case 'face': {
      const profiles = pickSingleProfile(byWorkload(ml.facialRecognition.modelName), ml.facialRecognition.modelName);
      return {
        enabled: ml.enabled && ml.facialRecognition.enabled,
        modelNames: [ml.facialRecognition.modelName],
        profiles,
      };
    }
    case 'description': {
      const mapped = desktopDescriptionModel(ml.imageDescription.modelName);
      const profiles = mapped ? pickSingleProfile(byWorkload(mapped), mapped) : [];
      return {
        enabled: ml.enabled && ml.imageDescription.enabled,
        modelNames: [ml.imageDescription.modelName],
        profiles,
      };
    }
    case 'face-eye-score': {
      const profiles = pickSingleProfile(byWorkload());
      return {
        enabled: ml.enabled && ml.facialRecognition.enabled && ml.eyeScores.enabled,
        modelNames: [...new Set(profiles.map((item) => item.modelName))],
        profiles,
      };
    }
    case 'animal-detect':
    case 'animal-embed': {
      const profiles = pickSingleProfile(byWorkload());
      return {
        enabled: ml.enabled && (ml.petRecognition?.enabled ?? false),
        modelNames: [...new Set(profiles.map((item) => item.modelName))],
        profiles,
      };
    }
    case 'nsfw-detection': {
      const profiles = pickSingleProfile(byWorkload(), ml.nsfwDetection.modelName);
      return {
        enabled: ml.enabled && ml.nsfwDetection.enabled,
        modelNames: [ml.nsfwDetection.modelName],
        profiles,
      };
    }
    case 'video-moment-captions': {
      const profiles = pickSingleProfile(byWorkload());
      return {
        enabled: ml.enabled && ml.videoUnderstanding.enabled,
        modelNames: [...new Set(profiles.map((item) => item.modelName))],
        profiles,
      };
    }
    case 'speech-transcribe': {
      const configured = desktopSpeechModel(ml.speech?.modelName);
      const profiles = pickSingleProfile(byWorkload(), configured);
      return {
        enabled: ml.enabled,
        modelNames: profiles.length > 0 ? [...new Set(profiles.map((item) => item.modelName))] : [configured],
        profiles,
      };
    }
    case 'speech-translate': {
      const profiles = pickSingleProfile(byWorkload());
      return {
        enabled: ml.enabled && (ml.studioAudio?.translateCaptions ?? false),
        modelNames: [...new Set(profiles.map((item) => item.modelName))],
        profiles,
      };
    }
    case 'voice-cleanup': {
      const profiles = pickSingleProfile(byWorkload());
      return {
        enabled: ml.enabled && (ml.studioAudio?.voiceCleanup ?? false),
        modelNames: [...new Set(profiles.map((item) => item.modelName))],
        profiles,
      };
    }
    case 'music-gen': {
      const profiles = pickSingleProfile(byWorkload());
      return {
        enabled: ml.enabled && (ml.studioAudio?.movieMusic ?? false),
        modelNames: [...new Set(profiles.map((item) => item.modelName))],
        profiles,
      };
    }
    case 'inpaint':
    case 'object-removal':
    case 'scan-split':
    case 'subject-matte':
    case 'assistant-plan': {
      const profiles = pickSingleProfile(byWorkload());
      return {
        enabled: ml.enabled,
        modelNames: [...new Set(profiles.map((item) => item.modelName))],
        profiles,
      };
    }
    case 'restoration-faithful':
    case 'photo-repair':
    case 'colourise':
    case 'semantic-mask': {
      const profiles = pickSingleProfile(byWorkload(), restoration?.restorationModel);
      return {
        enabled: ml.enabled,
        modelNames: [...new Set(profiles.map((item) => item.modelName))],
        profiles,
      };
    }
    case 'restoration-creative':
    case 'generative-edit': {
      const profiles = pickSingleProfile(byWorkload(), restoration?.restorationModel);
      return {
        enabled: ml.enabled,
        modelNames: [...new Set(profiles.map((item) => item.modelName))],
        profiles,
      };
    }
    case 'interpolation': {
      const profiles = pickSingleProfile(byWorkload(), restoration?.interpolationModel);
      return {
        enabled: ml.enabled && (restoration?.smoothMotionEnabled ?? true),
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
  routedWorkloads,
}: {
  config: SystemConfig;
  catalogue: DesktopV3ModelCatalogue | DesktopModelCatalogue;
  spaces: DesktopClipSpaces;
  provider: string;
  runtimeSourceRevision: string;
  categorySwitches?: DesktopCategorySwitches;
  affinity?: DesktopAffinityConfig;
  hardwareProfile?: DesktopHardwareProfile | null;
  /**
   * Server AI routing filter: workloads whose resolved route selects Desktop/Computers.
   * When provided, any enabled workload outside this set returns `state: 'pinned'` so Desktop
   * shows it in the UI without downloading, loading, or reserving memory for it.
   */
  routedWorkloads?: ReadonlySet<MlWorkload>;
}): DesktopV3ModelAvailability[] => {
  const hasProGpuPack = hardwareProfile?.proGpuPack.installed ?? false;
  const memoryBudget = computeDesktopMemoryBudget(hardwareProfile, provider);
  // A desktop refuses the whole list over a workload it does not know, and its runtime revision is what says which it
  // knows: the first 24 have been there since protocol v3, a later one is named only where a profile lists it.
  const workloads = DESKTOP_V3_WORKLOAD_KEYS.filter(
    (workload) =>
      workload !== 'object-removal' ||
      (catalogue as DesktopV3ModelCatalogue).profiles.some(
        (item) => item.workload === workload && item.runtimeSourceRevision === runtimeSourceRevision,
      ),
  );
  return workloads.map((workload) => {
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

    const routeWorkload = getMlWorkloadForDesktopKey(workload);
    const explicitlyDesktopOnly = affinityMode === 'desktop-gpu-only-wait';
    if (routedWorkloads !== undefined && !routedWorkloads.has(routeWorkload) && !explicitlyDesktopOnly) {
      return {
        workload,
        state: 'pinned',
        modelNames,
        modelKeys: [],
        ...(affinityMode ? { affinityMode } : {}),
        proGpuPackRequired,
        reason: 'not-routed-to-desktop',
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
        reason: 'pro-gpu-required',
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
        reason: 'model-unsupported',
      };
    }

    const requiredMemoryBytes = Math.max(0, ...profiles.map((item) => item.spec.minMemoryBytes));
    if (memoryBudget && requiredMemoryBytes > memoryBudget.usableBytes) {
      return {
        workload,
        state: 'unsupported',
        modelNames,
        modelKeys: [],
        ...(affinityMode ? { affinityMode } : {}),
        proGpuPackRequired,
        reason: 'insufficient-memory',
        requiredMemoryBytes,
        deviceMemoryBytes: memoryBudget.usableBytes,
        deviceTotalMemoryBytes: memoryBudget.totalBytes,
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
      requiredMemoryBytes,
      ...(memoryBudget
        ? { deviceMemoryBytes: memoryBudget.usableBytes, deviceTotalMemoryBytes: memoryBudget.totalBytes }
        : {}),
    };
  });
};
