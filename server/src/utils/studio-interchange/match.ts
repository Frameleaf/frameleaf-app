import type { StudioGraphItem } from 'src/utils/studio-graph-build.js';

/** Items that put pictures on screen; sound and effects say nothing about a picture match. */
const VISUAL = new Set(['video', 'image', 'text', 'composition', 'shape']);
/** A clip at or above this percentage matches closely. */
export const MATCH_CLOSE = 95;
/** The size and rate both movies are compared at: enough to see a grade or a wrong clip, and fast. */
export const MATCH_FRAME = { width: 160, height: 90, rate: 5 } as const;
/** Pictures this near a cut are left out: the two movies may round it to neighbouring frames. */
const CUT_MARGIN_SECONDS = 0.05;

type ScoredClip = { clip: string; atSeconds: number; score: number };

/**
 * FL-2043: how closely an imported timeline matches a movie of the original. `frames` holds the
 * similarity (0 to 1) of the two pictures at each 1/`rate` second; a clip on the main timeline scores
 * the mean of those its stretch covers. A clip no picture falls in is not counted.
 */
export const scoreMatch = (
  items: readonly StudioGraphItem[],
  fps: number,
  frames: readonly number[],
  rate: number = MATCH_FRAME.rate,
) => {
  const scored: ScoredClip[] = [];
  for (const item of items) {
    if (!VISUAL.has(item.type)) {
      continue;
    }
    const from = item.from / fps;
    const to = (item.from + item.durationInFrames) / fps;
    const covered = frames.slice(
      Math.ceil((from + CUT_MARGIN_SECONDS) * rate),
      Math.max(0, Math.floor((to - CUT_MARGIN_SECONDS) * rate) + 1),
    );
    if (covered.length === 0) {
      continue;
    }
    let sum = 0;
    for (const value of covered) {
      sum += value;
    }
    const mean = sum / covered.length;
    const label = typeof item.label === 'string' && item.label ? item.label : item.text;
    scored.push({
      clip: typeof label === 'string' ? label : '',
      atSeconds: Math.round(from * 1000) / 1000,
      score: Math.round(Math.min(1, Math.max(0, mean)) * 100),
    });
  }
  const low = scored
    .filter(({ score }) => score < MATCH_CLOSE)
    .toSorted((a, b) => a.score - b.score || a.atSeconds - b.atSeconds);
  return { clips: scored.length, close: scored.length - low.length, low: low.slice(0, 200) };
};
