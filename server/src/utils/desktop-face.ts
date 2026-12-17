import type { FaceDetectionOptions } from 'src/repositories/machine-learning.repository.js';
import { DesktopFaceRuntimeOptionsSchema } from 'src/utils/desktop-gpu-policy.js';
import {
  type DesktopModelProfile,
  desktopImageModelKey,
  loadDesktopModelCatalogue,
} from 'src/utils/desktop-model-catalogue.js';
import { canonicalJson } from 'src/utils/object.js';

export const faceEntries = ({ modelName, minScore }: FaceDetectionOptions) => ({
  'facial-recognition': { detection: { modelName, options: { minScore } }, recognition: { modelName } },
});

export const desktopFaceRuntimeOptions = ({
  minScore,
  computeEyeScore,
}: {
  minScore: number;
  computeEyeScore?: boolean;
}) =>
  DesktopFaceRuntimeOptionsSchema.parse({
    detection: { minScore: Math.max(0.1, Math.min(1, minScore)) },
    ...(computeEyeScore !== undefined ? { recognition: { eyeScores: computeEyeScore } } : {}),
  });

export const desktopFaceProfile = (
  options: FaceDetectionOptions,
  explicitModelKey?: string,
  opts?: { preferV3?: boolean },
): DesktopModelProfile => {
  const catalogue = loadDesktopModelCatalogue();
  if (explicitModelKey !== undefined) {
    const byKey = catalogue.profiles.find(
      (profile) =>
        profile.workload === 'face' &&
        profile.modelKey === explicitModelKey &&
        profile.modelName === options.modelName &&
        (profile.spec.protocolVersion === 3 ||
          canonicalJson(profile.spec.entries) === canonicalJson(faceEntries(options))),
    );
    if (!byKey) throw new Error('desktop_pool_model_unavailable');
    return byKey;
  }

  const v1Key = desktopImageModelKey('face', options.modelName);
  const exactV1 = v1Key
    ? catalogue.profiles.find(
        (profile) =>
          profile.workload === 'face' &&
          profile.spec.protocolVersion !== 3 &&
          profile.modelKey === v1Key &&
          profile.modelName === options.modelName &&
          canonicalJson(profile.spec.entries) === canonicalJson(faceEntries(options)),
      )
    : undefined;
  const v3Profile = catalogue.profiles.find(
    (profile) =>
      profile.workload === 'face' && profile.spec.protocolVersion === 3 && profile.modelName === options.modelName,
  );
  const picked = opts?.preferV3 ? (v3Profile ?? exactV1) : (exactV1 ?? v3Profile);
  if (!picked) throw new Error('desktop_pool_model_unavailable');
  return picked;
};
