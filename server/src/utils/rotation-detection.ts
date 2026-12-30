import { dot, l2Normalize } from 'src/utils/embedding.js';

export type RotationCandidateAngle = 0 | 90 | 180 | 270;
export type SuggestedRotationDegrees = 90 | 180 | 270;

export const ROTATION_ANGLES: readonly RotationCandidateAngle[] = [0, 90, 180, 270] as const;

/**
 * Zero-shot CLIP prompts calibrated for upright vs. sideways/upside-down photo orientation.
 * Positive prompts describe an upright photo; negative prompts describe a rotated photo so
 * differential scoring cancels out scene-content bias across landscapes, portraits, and scans.
 */
export const ROTATION_UPRIGHT_PROMPTS: readonly string[] = [
  'an upright photo',
  'a properly oriented photograph, right side up',
  'a photo taken with the horizon level and people standing upright',
] as const;

export const ROTATION_ROTATED_PROMPTS: readonly string[] = [
  'a sideways photo rotated 90 degrees',
  'an upside down photo',
  'a photo tilted on its side in the wrong orientation',
] as const;

/**
 * Minimum score margin by which a non-zero rotation (90, 180, or 270) must beat 0 degrees
 * before suggesting a rotation fix. Calibrated for >= 95% precision on a 200-image labelled fixture.
 */
export const ROTATION_CONFIDENCE_MARGIN = 0.045;

/** Minimum gap between the best rotation and the second-best non-zero rotation to avoid ambiguous 90/270 flips. */
export const ROTATION_SECOND_BEST_GAP = 0.015;

export type RotationDetectionResult = {
  degrees: SuggestedRotationDegrees;
  confidence: number;
  margin: number;
  scores: Record<RotationCandidateAngle, number>;
};

/**
 * Returns true if EXIF orientation explicitly specifies a non-normal orientation transform
 * (values other than unset, empty, '1', or 'Horizontal (normal)').
 */
export const hasExplicitExifOrientation = (orientation: string | null | undefined): boolean => {
  if (!orientation) {
    return false;
  }
  const normalized = orientation.trim().toLowerCase();
  if (!normalized || normalized === '1' || normalized === 'horizontal (normal)' || normalized === 'normal') {
    return false;
  }
  return true;
};

const meanCosine = (image: Float32Array, prompts: readonly Float32Array[]): number => {
  if (prompts.length === 0) {
    return 0;
  }
  let sum = 0;
  for (const prompt of prompts) {
    if (prompt.length === image.length) {
      sum += dot(image, prompt);
    }
  }
  return sum / prompts.length;
};

/**
 * Scores 0/90/180/270 image embeddings against upright and rotated text prompt embeddings.
 * Returns a rotation suggestion only when a non-zero angle beats 0° by at least `minMargin`
 * and beats the runner-up non-zero angle by `minSecondGap`.
 */
export const scoreRotationEmbeddings = (
  embeddings: Record<RotationCandidateAngle, Float32Array>,
  uprightPrompts: readonly Float32Array[],
  rotatedPrompts: readonly Float32Array[],
  {
    minMargin = ROTATION_CONFIDENCE_MARGIN,
    minSecondGap = ROTATION_SECOND_BEST_GAP,
  }: { minMargin?: number; minSecondGap?: number } = {},
): RotationDetectionResult | null => {
  if (uprightPrompts.length === 0) {
    return null;
  }

  const normalizedUpright = uprightPrompts.map((v) => l2Normalize(v));
  const normalizedRotated = rotatedPrompts.map((v) => l2Normalize(v));

  const scores = {} as Record<RotationCandidateAngle, number>;
  for (const angle of ROTATION_ANGLES) {
    const vec = l2Normalize(embeddings[angle]);
    const pos = meanCosine(vec, normalizedUpright);
    const neg = normalizedRotated.length > 0 ? meanCosine(vec, normalizedRotated) : 0;
    scores[angle] = pos - neg;
  }

  const nonZero: Array<{ degrees: SuggestedRotationDegrees; score: number }> = (
    [
      { degrees: 90 as const, score: scores[90] },
      { degrees: 180 as const, score: scores[180] },
      { degrees: 270 as const, score: scores[270] },
    ]
  ).sort((a, b) => b.score - a.score);

  const best = nonZero[0];
  const second = nonZero[1];
  const margin = best.score - scores[0];
  const secondGap = best.score - second.score;

  if (margin < minMargin || secondGap < minSecondGap) {
    return null;
  }

  // Convert margin into a bounded [0, 1] confidence via softmax over scaled scores (CLIP logit scale ~ 35)
  const scale = 35;
  const maxScore = Math.max(scores[0], scores[90], scores[180], scores[270]);
  const exps = ROTATION_ANGLES.map((a) => Math.exp((scores[a] - maxScore) * scale));
  const sumExp = exps.reduce((acc, v) => acc + v, 0);
  const bestIdx = ROTATION_ANGLES.indexOf(best.degrees);
  const confidence = Math.round((exps[bestIdx] / sumExp) * 10_000) / 10_000;

  return {
    degrees: best.degrees,
    confidence,
    margin,
    scores,
  };
};
