/**
 * Culling comparison in the library (FL-61), the prototype's `compare` view (`App.jsx`): the first
 * selected item stays pinned on the left and the rest of the selection comes up beside it, one at a
 * time. Keep and Reject write the item's rating — keep is five stars, reject is the rejected mark —
 * so a cull is the same rating every other view and search reads, and every decision can be undone.
 */

/** The rating a Keep writes: the prototype's five stars. */
export const COMPARE_KEEP_RATING = 5;
/** The rating a Reject writes: the rejected mark. */
export const COMPARE_REJECT_RATING = -1;

export type CompareDecision = 'keep' | 'reject';
export type CompareMode = '2up' | '4up' | 'wipe';
export type ProofingMatte = 'black' | 'gray' | 'paper';

/** One reversible rating change: what the item was before. */
export type CompareUndo = { assetId: string; previous: number | null };

type FaceLike = {
  boundingBoxX1: number;
  boundingBoxX2: number;
  boundingBoxY1: number;
  boundingBoxY2: number;
  imageWidth: number;
  imageHeight: number;
};

type AssetWithFaces = {
  people?: ReadonlyArray<object | { faces?: readonly FaceLike[] }>;
};

const isFaceLike = (value: unknown): value is FaceLike =>
  typeof value === 'object' &&
  value !== null &&
  'boundingBoxX1' in value &&
  'boundingBoxX2' in value &&
  'boundingBoxY1' in value &&
  'boundingBoxY2' in value &&
  'imageWidth' in value &&
  'imageHeight' in value;

/**
 * Computes the eye-level zoom focal point (0..100%) from the primary detected face bounding box,
 * falling back to upper-centre framing when no face coordinates are recorded.
 */
export const eyeFocusOrigin = (asset: AssetWithFaces | undefined): { x: number; y: number } => {
  const faces: FaceLike[] = [];
  for (const person of asset?.people ?? []) {
    if ('faces' in person && Array.isArray(person.faces)) {
      for (const face of person.faces) {
        if (isFaceLike(face)) {
          faces.push(face);
        }
      }
    }
  }
  const face = faces[0];
  if (face && face.imageWidth > 0 && face.imageHeight > 0) {
    const cx = ((face.boundingBoxX1 + face.boundingBoxX2) / 2 / face.imageWidth) * 100;
    const eyeY = ((face.boundingBoxY1 + (face.boundingBoxY2 - face.boundingBoxY1) * 0.38) / face.imageHeight) * 100;
    return {
      x: Math.min(95, Math.max(5, Math.round(cx))),
      y: Math.min(95, Math.max(5, Math.round(eyeY))),
    };
  }
  return { x: 50, y: 36 };
};

/** Moves the chosen asset id to index 0 so it becomes the pinned reference frame. */
export const pinCompareAsset = (selection: readonly string[], assetId: string): string[] => {
  if (!selection.includes(assetId)) {
    return [...selection];
  }
  return [assetId, ...selection.filter((id) => id !== assetId)];
};

/** The rating a decision writes. Choosing the decision the item already has clears it again. */
export const compareRating = (decision: CompareDecision, current: number | null | undefined): number | null => {
  const target = decision === 'keep' ? COMPARE_KEEP_RATING : COMPARE_REJECT_RATING;
  return current === target ? null : target;
};

/** Which decision an item's rating reads as, if any. */
export const compareDecisionOf = (rating: number | null | undefined): CompareDecision | null =>
  rating === COMPARE_KEEP_RATING ? 'keep' : rating === COMPARE_REJECT_RATING ? 'reject' : null;

/**
 * The pinned item and the challenger at `index` (1-based within the rest of the selection). The
 * challenger index is clamped, so a selection that shrank never points past its end.
 */
export const comparePair = (
  selection: readonly string[],
  index: number,
): { pinned: string; challenger: string } | null => {
  if (selection.length < 2) {
    return null;
  }
  const at = Math.min(Math.max(1, index), selection.length - 1);
  return { pinned: selection[0], challenger: selection[at] };
};

/**
 * Where the challenger goes after a decision on it: the next selected item, or it stays on the last
 * one. One click decides and moves on; nothing asks for confirmation, because every decision undoes.
 */
export const nextChallenger = (selection: readonly string[], index: number): number =>
  Math.min(Math.max(1, index + 1), Math.max(1, selection.length - 1));

/** Keep at most this many decisions to undo, newest last. */
export const COMPARE_UNDO_LIMIT = 50;

export const pushUndo = (stack: readonly CompareUndo[], entry: CompareUndo): CompareUndo[] =>
  [...stack, entry].slice(-COMPARE_UNDO_LIMIT);
