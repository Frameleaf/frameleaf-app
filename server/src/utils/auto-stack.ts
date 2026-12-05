import type { AutoStackCandidate, AutoStackScores } from 'src/repositories/stack.repository.js';
import { groupBursts } from 'src/utils/assistant-action.js';

/** FL-953: the pick rule recorded on each automatic stack (`stack.autoVersion`). */
export const AUTO_STACK_VERSION = 1;
/** Frames of one chain whose CLIP embeddings are less alike than this are different shots. */
export const AUTO_STACK_SIMILARITY = 0.92;

/**
 * FL-953: the automatic stacks to make from these candidates, as asset ids, earliest first. Within one
 * partition (same camera, library, visibility and lock) frames group as `groupBursts` groups them: by the
 * camera's burst id, else in chains of shots within 2 s. A chain is cut wherever a frame is not alike enough
 * to the one before it, or either has no CLIP embedding yet. A group of one is not a stack.
 */
export const groupAutoStacks = (candidates: readonly AutoStackCandidate[]): string[][] => {
  const partitions = new Map<string, AutoStackCandidate[]>();
  for (const candidate of candidates) {
    partitions.set(candidate.partitionKey, [...(partitions.get(candidate.partitionKey) ?? []), candidate]);
  }

  const stacks: string[][] = [];
  for (const frames of partitions.values()) {
    const byId = new Map(frames.map((frame) => [frame.id, frame]));
    const groups = groupBursts(
      frames.map(({ id, fileCreatedAt, autoStackId }) => ({
        id,
        takenAt: new Date(fileCreatedAt).getTime(),
        burstId: autoStackId,
        score: null,
        isFavorite: false,
        rating: null,
      })),
    );
    for (const group of groups) {
      if (group[0].burstId) {
        // the camera says these are one burst
        stacks.push(group.map(({ id }) => id));
        continue;
      }
      // ponytail: the similarity is to the frame before in the partition, which is the chain's previous frame
      // unless a camera burst frame falls between them; such a chain is cut there, never joined wrongly
      let run: string[] = [];
      for (const { id } of group) {
        const similarity = byId.get(id)!.prevSimilarity;
        if (run.length > 0 && (similarity === null || !(similarity > AUTO_STACK_SIMILARITY))) {
          stacks.push(run);
          run = [];
        }
        run.push(id);
      }
      stacks.push(run);
    }
  }
  return stacks.filter((stack) => stack.length > 1);
};

const WEIGHTS = [
  ['technicalScore', 0.4],
  ['eyeScore', 0.35],
  ['aestheticScore', 0.25],
] as const;

/**
 * 0.4 technical + 0.35 eyes (the worst eyes in the photo) + 0.25 aesthetic. A score not known yet (no faces,
 * not scored) is left out and the others weighed alone; null when none is known.
 */
export const autoStackScore = (frame: AutoStackScores): number | null => {
  let sum = 0;
  let weight = 0;
  for (const [key, value] of WEIGHTS) {
    const score = frame[key];
    if (score !== null && score !== undefined) {
      sum += value * score;
      weight += value;
    }
  }
  return weight > 0 ? sum / weight : null;
};

/** The best frame of a burst by `autoStackScore`; the earliest wins a tie, and when nothing is scored. */
export const pickBestFrame = (frames: readonly AutoStackScores[]): string => {
  const byTime = [...frames].sort(
    (a, b) => new Date(a.fileCreatedAt).getTime() - new Date(b.fileCreatedAt).getTime() || a.id.localeCompare(b.id),
  );
  let best = byTime[0];
  let bestScore = autoStackScore(best);
  for (const frame of byTime.slice(1)) {
    const score = autoStackScore(frame);
    if (score !== null && (bestScore === null || score > bestScore)) {
      best = frame;
      bestScore = score;
    }
  }
  return best.id;
};
