import { TIDY_UP_STRICTNESS, TidyUpStrictness } from 'src/dtos/tidy-up.dto.js';

/**
 * FL-2226: how Tidy up's visual kinds (and the sidebar Tidy piles that reuse them) decide that a photo shows one of their
 * phrases: the cosine similarity between the photo and the phrase in the server's visual search model.
 *
 * What that number means depends on how the model was trained. CLIP models (contrastive softmax) put a photo
 * that shows the phrase at about 0.25 to 0.33. SigLIP models (sigmoid loss; Frameleaf's default
 * ViT-B-16-SigLIP-384__webli, SigLIP 2 and the NLLB SigLIP models) score everything far lower: clear photographed
 * receipts reach only 0.107 to 0.127 against "a paper receipt", so a CLIP number finds nothing there at all.
 *
 * Rules store the CLIP number of their strictness (`TIDY_UP_THRESHOLDS`), whichever model runs, so a saved
 * strictness keeps its meaning when the owner changes the model. The comparison uses `tidyUpThreshold`.
 *
 * ponytail: the SigLIP values put Balanced just under the weakest clear receipt measured on the demo server
 * (ViT-B-16-SigLIP-384), with Fewer, surer and More photos a step either side; measure on the messy review
 * library (FL-1469) and adjust.
 */
export const TIDY_UP_THRESHOLDS: Record<TidyUpStrictness, number> = { surer: 0.28, balanced: 0.25, more: 0.22 };
const SIGLIP_THRESHOLDS: Record<TidyUpStrictness, number> = { surer: 0.11, balanced: 0.09, more: 0.07 };

export type VisualModelFamily = 'clip' | 'siglip';

/** The family of a visual search model, by its name (`machineLearning.clip.modelName`). */
export const visualModelFamily = (modelName: string): VisualModelFamily =>
  /siglip/i.test(modelName) ? 'siglip' : 'clip';

/** The score a phrase must reach for this strictness with this model. */
export const tidyUpThreshold = (strictness: TidyUpStrictness, modelName: string): number =>
  (visualModelFamily(modelName) === 'siglip' ? SIGLIP_THRESHOLDS : TIDY_UP_THRESHOLDS)[strictness];

/** The strictness a rule was saved with; every kind stores it in `threshold`, phrases or not. */
export const strictnessOf = (threshold: number): TidyUpStrictness => {
  const distance = (strictness: TidyUpStrictness) => Math.abs(TIDY_UP_THRESHOLDS[strictness] - threshold);
  return TIDY_UP_STRICTNESS.toSorted((a, b) => distance(a) - distance(b))[0];
};
