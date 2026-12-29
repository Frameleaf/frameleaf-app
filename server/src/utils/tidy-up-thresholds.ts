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

/** "Fewer, surer" automatic tags, the highest score any preset saves. */
const STRICTEST_PRESET = 0.35;

export type VisualModelFamily = 'clip' | 'siglip';

/** The family of a visual search model, by its name (`machineLearning.clip.modelName`). */
export const visualModelFamily = (modelName: string): VisualModelFamily =>
  /siglip/i.test(modelName) ? 'siglip' : 'clip';

/**
 * Translates a CLIP-scale cosine similarity threshold (e.g. 0.25) to the equivalent score for
 * the configured visual search model. CLIP models keep the score as-is; SigLIP models map
 * piecewise-linearly through the calibrated anchor points (0.22 -> 0.07, 0.25 -> 0.09, 0.28 -> 0.11)
 * so default zero-shot tagging and visual Smart Album rules keep their meaning across model families.
 *
 * FL-2507: it never goes below the loosest measured score. Under about 0.07 a SigLIP model puts almost any phrase
 * on almost any photo, and a number that low was set by hand for a SigLIP model, so it is not scaled down again. It
 * also stays at the strictest measured score up to the strictest preset (0.35), as few photos score higher.
 */
export const calibrateVisualThreshold = (threshold: number, modelName: string): number => {
  if (visualModelFamily(modelName) === 'clip') {
    return threshold;
  }
  const { more: lowClip, surer: highClip } = TIDY_UP_THRESHOLDS;
  const { more: low, surer: high } = SIGLIP_THRESHOLDS;
  if (threshold <= lowClip) {
    return Math.min(threshold, low);
  }
  const between = (from: number, to: number, start: number, end: number) =>
    Math.round((start + ((threshold - from) / (to - from)) * (end - start)) * 10_000) / 10_000;
  if (threshold <= highClip) {
    return between(lowClip, highClip, low, high);
  }
  return threshold <= STRICTEST_PRESET ? high : between(STRICTEST_PRESET, 1, high, 1);
};

/** The score a phrase must reach for this strictness with this model. */
export const tidyUpThreshold = (strictness: TidyUpStrictness, modelName: string): number =>
  (visualModelFamily(modelName) === 'siglip' ? SIGLIP_THRESHOLDS : TIDY_UP_THRESHOLDS)[strictness];

/** The strictness a rule was saved with; every kind stores it in `threshold`, phrases or not. */
export const strictnessOf = (threshold: number): TidyUpStrictness => {
  const distance = (strictness: TidyUpStrictness) => Math.abs(TIDY_UP_THRESHOLDS[strictness] - threshold);
  return TIDY_UP_STRICTNESS.toSorted((a, b) => distance(a) - distance(b))[0];
};
