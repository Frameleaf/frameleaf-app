import type { FaceDetectionOptions } from 'src/repositories/machine-learning.repository.js';
import {
  type DesktopModelProfile,
  desktopImageModelKey,
  loadDesktopModelCatalogue,
} from 'src/utils/desktop-model-catalogue.js';
import { canonicalJson } from 'src/utils/object.js';

export const faceEntries = ({ modelName, minScore }: FaceDetectionOptions) => ({
  'facial-recognition': { detection: { modelName, options: { minScore } }, recognition: { modelName } },
});
export const desktopFaceProfile = (
  options: FaceDetectionOptions,
  modelKey: string | undefined = desktopImageModelKey('face', options.modelName),
): DesktopModelProfile => {
  const catalogue = loadDesktopModelCatalogue();
  // Provider-specific qualification shares one logical model identity.
  const profile = catalogue.profiles.find(
    (profile) =>
      profile.workload === 'face' &&
      profile.modelKey === modelKey &&
      profile.modelName === options.modelName &&
      canonicalJson(profile.spec.entries) === canonicalJson(faceEntries(options)),
  );
  if (!profile) throw new Error('desktop_pool_model_unavailable');
  return profile;
};
