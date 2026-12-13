import type { OcrOptions } from 'src/repositories/machine-learning.repository.js';
import {
  type DesktopModelProfile,
  desktopImageModelKey,
  loadDesktopModelCatalogue,
} from 'src/utils/desktop-model-catalogue.js';
import { canonicalJson } from 'src/utils/object.js';

export const ocrEntries = ({ modelName, minDetectionScore, minRecognitionScore, maxResolution }: OcrOptions) => ({
  ocr: {
    detection: { modelName, options: { minScore: minDetectionScore, maxResolution } },
    recognition: { modelName, options: { minScore: minRecognitionScore } },
  },
});
export const desktopOcrProfile = (
  options: OcrOptions,
  modelKey: string | undefined = desktopImageModelKey('ocr', options.modelName),
): DesktopModelProfile => {
  const catalogue = loadDesktopModelCatalogue();
  // Provider-specific qualification shares one logical model identity.
  const profile = catalogue.profiles.find(
    (profile) =>
      profile.workload === 'ocr' &&
      profile.modelKey === modelKey &&
      profile.modelName === options.modelName &&
      canonicalJson(profile.spec.entries) === canonicalJson(ocrEntries(options)),
  );
  if (!profile) throw new Error('desktop_pool_model_unavailable');
  return profile;
};
