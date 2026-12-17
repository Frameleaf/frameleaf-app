import type { OcrOptions } from 'src/repositories/machine-learning.repository.js';
import { DesktopOcrRuntimeOptionsSchema } from 'src/utils/desktop-gpu-policy.js';
import {
  type DesktopModelProfile,
  desktopImageModelKey,
  loadDesktopModelCatalogue,
} from 'src/utils/desktop-model-catalogue.js';
import { canonicalJson } from 'src/utils/object.js';

export const DESKTOP_OCR_SUPPORTED_MODELS = new Set([
  'PP-OCRv5_mobile',
  'PP-OCRv5_server',
  'CH__PP-OCRv5_mobile',
  'CH__PP-OCRv5_server',
  'EL__PP-OCRv5_mobile',
  'EN__PP-OCRv5_mobile',
  'ESLAV__PP-OCRv5_mobile',
  'KOREAN__PP-OCRv5_mobile',
  'LATIN__PP-OCRv5_mobile',
  'TH__PP-OCRv5_mobile',
  'PP-OCRv6_tiny',
  'PP-OCRv6_small',
  'PP-OCRv6_medium',
]);

export const ocrEntries = ({ modelName, minDetectionScore, minRecognitionScore, maxResolution }: OcrOptions) => ({
  ocr: {
    detection: { modelName, options: { minScore: minDetectionScore, maxResolution } },
    recognition: { modelName, options: { minScore: minRecognitionScore } },
  },
});

export const desktopOcrRuntimeOptions = ({
  modelName,
  minDetectionScore,
  minRecognitionScore,
  maxResolution,
}: OcrOptions) => {
  const languageMatch = /^(EL|EN|ESLAV|KOREAN|LATIN|TH)__/.exec(modelName);
  return DesktopOcrRuntimeOptionsSchema.parse({
    detection: {
      minScore: Math.max(0.1, Math.min(1, minDetectionScore)),
      maxResolution: Math.max(512, Math.min(8192, Math.trunc(maxResolution))),
    },
    recognition: {
      minScore: Math.max(0.1, Math.min(1, minRecognitionScore)),
    },
    ...(languageMatch ? { languageVariant: languageMatch[1] } : {}),
  });
};

export const desktopOcrProfile = (
  options: OcrOptions,
  explicitModelKey?: string,
  opts?: { preferV3?: boolean },
): DesktopModelProfile => {
  const catalogue = loadDesktopModelCatalogue();
  if (explicitModelKey !== undefined) {
    const byKey = catalogue.profiles.find(
      (profile) =>
        profile.workload === 'ocr' &&
        profile.modelKey === explicitModelKey &&
        profile.modelName === options.modelName &&
        (profile.spec.protocolVersion === 3 ||
          canonicalJson(profile.spec.entries) === canonicalJson(ocrEntries(options))),
    );
    if (!byKey) throw new Error('desktop_pool_model_unavailable');
    return byKey;
  }

  const v1Key = desktopImageModelKey('ocr', options.modelName);
  const exactV1 = v1Key
    ? catalogue.profiles.find(
        (profile) =>
          profile.workload === 'ocr' &&
          profile.spec.protocolVersion !== 3 &&
          profile.modelKey === v1Key &&
          profile.modelName === options.modelName &&
          canonicalJson(profile.spec.entries) === canonicalJson(ocrEntries(options)),
      )
    : undefined;
  const v3Profile = catalogue.profiles.find(
    (profile) =>
      profile.workload === 'ocr' && profile.spec.protocolVersion === 3 && profile.modelName === options.modelName,
  );
  const picked = opts?.preferV3 ? (v3Profile ?? exactV1) : (exactV1 ?? v3Profile);
  if (!picked) throw new Error('desktop_pool_model_unavailable');
  return picked;
};
