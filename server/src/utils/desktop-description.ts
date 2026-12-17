import { DESCRIPTION_TASK } from 'src/utils/description-result.js';
import { sanitizeDesktopDescriptionRuntimeOptions } from 'src/utils/desktop-gpu-policy.js';
import { type DesktopModelProfile, loadDesktopModelCatalogue } from 'src/utils/desktop-model-catalogue.js';
import { canonicalJson } from 'src/utils/object.js';

/**
 * FD-31 + Desktop GPU Expansion: description VLM ladder that a desktop runs via llama.cpp
 * (CPU on v1, Metal/CUDA/Vulkan/CPU on v3), keyed by the model name the settings use.
 */
const DESKTOP_DESCRIPTION_MODELS: Readonly<Record<string, string>> = Object.freeze({
  'Qwen/Qwen2.5-VL-3B-Instruct': 'Qwen2.5-VL-3B-Instruct',
  'Qwen/Qwen3.5-4B': 'Qwen3.5-4B',
  'google/gemma-4-E4B': 'gemma-4-E4B',
  'google/gemma-4-e4b-it': 'gemma-4-E4B',
  'Qwen/Qwen2.5-VL-7B-Instruct': 'Qwen2.5-VL-7B-Instruct',
  'Qwen/Qwen3.5-9B': 'Qwen3.5-9B',
  'google/gemma-4-12B': 'gemma-4-12B',
  'google/gemma-4-12b-it': 'gemma-4-12B',
  'Qwen/Qwen3.5-27B': 'Qwen3.5-27B',
  'Qwen/Qwen3.5-35B-A3B': 'Qwen3.5-35B-A3B',
  'Qwen/Qwen3-VL-30B-A3B-Instruct': 'Qwen3.5-35B-A3B',
  'Qwen/Qwen2.5-VL-32B-Instruct': 'Qwen2.5-VL-32B-Instruct',
});

/** The catalogue model a configured description model runs as on a desktop, or undefined when none does. */
export const desktopDescriptionModel = (configured: string): string | undefined =>
  Object.hasOwn(DESKTOP_DESCRIPTION_MODELS, configured) ? DESKTOP_DESCRIPTION_MODELS[configured] : undefined;

/** The binding entry carried by the catalogue profile. */
export const descriptionEntries = (modelName: string) => ({
  [DESCRIPTION_TASK]: { visual: { modelName, options: {} } },
});

export const desktopDescriptionRuntimeOptions = (options: Record<string, unknown>) =>
  sanitizeDesktopDescriptionRuntimeOptions(options);

/** The catalogue profile `modelKey` names for the configured description model; throws when there is none. */
export const desktopDescriptionProfile = (
  configured: string,
  explicitModelKey?: string,
  opts?: { preferV3?: boolean },
): DesktopModelProfile => {
  const modelName = desktopDescriptionModel(configured);
  if (!modelName) throw new Error('desktop_pool_model_unavailable');
  const catalogue = loadDesktopModelCatalogue();
  if (explicitModelKey !== undefined) {
    const byKey = catalogue.profiles.find(
      (item) =>
        item.workload === 'description' &&
        item.modelName === modelName &&
        item.modelKey === explicitModelKey &&
        canonicalJson(item.spec.entries) === canonicalJson(descriptionEntries(item.modelName)),
    );
    if (!byKey) throw new Error('desktop_pool_model_unavailable');
    return byKey;
  }
  const v1Profile = catalogue.profiles.find(
    (item) =>
      item.workload === 'description' &&
      item.spec.protocolVersion !== 3 &&
      item.modelName === modelName &&
      canonicalJson(item.spec.entries) === canonicalJson(descriptionEntries(item.modelName)),
  );
  const v3Profile = catalogue.profiles.find(
    (item) =>
      item.workload === 'description' &&
      item.spec.protocolVersion === 3 &&
      item.modelName === modelName &&
      canonicalJson(item.spec.entries) === canonicalJson(descriptionEntries(item.modelName)),
  );
  const picked = opts?.preferV3 ? (v3Profile ?? v1Profile) : (v1Profile ?? v3Profile);
  if (!picked) throw new Error('desktop_pool_model_unavailable');
  return picked;
};
