import { TIDY_UP_STRICTNESS } from 'src/dtos/tidy-up.dto.js';
import {
  TIDY_UP_THRESHOLDS,
  calibrateVisualThreshold,
  strictnessOf,
  tidyUpThreshold,
  visualModelFamily,
} from 'src/utils/tidy-up-thresholds.js';

const SIGLIP = 'ViT-B-16-SigLIP-384__webli';
const CLIP = 'ViT-B-32__openai';
const finds = (score: number, strictness: (typeof TIDY_UP_STRICTNESS)[number], model: string) =>
  score >= tidyUpThreshold(strictness, model);

describe('Tidy up thresholds', () => {
  it('tells SigLIP models from CLIP ones by name', () => {
    for (const name of [SIGLIP, 'ViT-SO400M-16-SigLIP2-384__webli', 'nllb-clip-base-siglip__v1']) {
      expect(visualModelFamily(name)).toBe('siglip');
    }
    for (const name of [CLIP, 'ViT-L-14-quickgelu__dfn2b', 'XLM-Roberta-Large-Vit-B-16Plus']) {
      expect(visualModelFamily(name)).toBe('clip');
    }
  });

  it('finds a clear receipt on a SigLIP model at Balanced and More photos', () => {
    // measured on the demo server: clear photographed receipts score 0.107 to 0.127 against "a paper receipt"
    for (const score of [0.107, 0.127]) {
      expect(finds(score, 'balanced', SIGLIP)).toBe(true);
      expect(finds(score, 'more', SIGLIP)).toBe(true);
    }
    expect(finds(0.127, 'surer', SIGLIP)).toBe(true);
    // the CLIP numbers found nothing there
    expect(finds(0.127, 'more', CLIP)).toBe(false);
  });

  it('keeps the CLIP numbers for a CLIP model, where a SigLIP number would take nearly everything', () => {
    expect(finds(0.26, 'balanced', CLIP)).toBe(true);
    expect(finds(0.26, 'surer', CLIP)).toBe(false);
    expect(finds(0.2, 'more', CLIP)).toBe(false);
  });

  it('keeps Fewer, surer stricter than Balanced, and Balanced stricter than More photos, on either family', () => {
    for (const model of [SIGLIP, CLIP]) {
      const [surer, balanced, more] = TIDY_UP_STRICTNESS.map((strictness) => tidyUpThreshold(strictness, model));
      expect(surer).toBeGreaterThan(balanced);
      expect(balanced).toBeGreaterThan(more);
    }
  });

  it('reads back the strictness a rule saved, whichever model runs', () => {
    for (const strictness of TIDY_UP_STRICTNESS) {
      expect(strictnessOf(TIDY_UP_THRESHOLDS[strictness])).toBe(strictness);
    }
  });

  it('calibrates arbitrary CLIP-scale thresholds for SigLIP while keeping CLIP thresholds unchanged', () => {
    expect(calibrateVisualThreshold(0.22, SIGLIP)).toBe(0.07);
    expect(calibrateVisualThreshold(0.25, SIGLIP)).toBe(0.09);
    expect(calibrateVisualThreshold(0.28, SIGLIP)).toBe(0.11);
    expect(calibrateVisualThreshold(0, SIGLIP)).toBe(0);
    expect(calibrateVisualThreshold(0.25, CLIP)).toBe(0.25);
    expect(calibrateVisualThreshold(0.35, CLIP)).toBe(0.35);
  });

  it('never scales a score down into noise on SigLIP (FL-2507)', () => {
    // "More tags" stops at the loosest measured score; 1.4.1 took it on down to 0.057
    expect(calibrateVisualThreshold(0.18, SIGLIP)).toBe(0.07);
    // hand-set on a SigLIP model before 1.4.1, which then compared 0.10 as 0.032
    expect(calibrateVisualThreshold(0.1, SIGLIP)).toBe(0.07);
    expect(calibrateVisualThreshold(0.05, SIGLIP)).toBe(0.05);
  });

  it('keeps "Fewer, surer" within what a SigLIP model can score, and 1 as nothing at all (FL-2507)', () => {
    expect(calibrateVisualThreshold(0.35, SIGLIP)).toBe(0.11);
    expect(calibrateVisualThreshold(1, SIGLIP)).toBe(1);
  });

  it('never gets looser as the saved score goes up', () => {
    const scores = Array.from({ length: 101 }, (_, step) => calibrateVisualThreshold(step / 100, SIGLIP));
    expect(scores).toEqual(scores.toSorted((a, b) => a - b));
  });
});
