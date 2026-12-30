import type { StudioGraphItem } from 'src/utils/studio-graph-build.js';

/** Items that put pictures on screen; sound and effects say nothing about a picture match. */
const VISUAL = new Set(['video', 'image', 'text', 'composition', 'shape']);
/** A clip at or above this percentage matches closely. */
export const MATCH_CLOSE = 95;
/** The size and rate both movies are compared at: enough to see a grade or a wrong clip, and fast. */
export const MATCH_FRAME = { width: 160, height: 90, rate: 5 } as const;
/** Pictures this near a cut are left out: the two movies may round it to neighbouring frames. */
const CUT_MARGIN_SECONDS = 0.05;

export type MatchTimeline = {
  fps: number;
  width: number;
  height: number;
  items: readonly StudioGraphItem[];
  /** The lowest order is drawn on top. */
  tracks: readonly { id: string; order: number }[];
};
type ScoredClip = { clip: string; atSeconds: number; score: number };

/** Whether a video fills the frame, so nothing under it is seen. Anything less certain says no. */
const fillsFrame = ({ type, transform }: StudioGraphItem, { width, height }: MatchTimeline) => {
  const box = transform as { x: number; y: number; width: number; height: number; rotation: number; opacity?: number };
  return (
    type === 'video' &&
    !!box &&
    box.rotation === 0 &&
    (box.opacity ?? 1) === 1 &&
    box.width - 2 * Math.abs(box.x) >= width - 1 &&
    box.height - 2 * Math.abs(box.y) >= height - 1
  );
};

/**
 * FL-2043: how closely an imported timeline matches a movie of the original. `frames` holds the
 * similarity (0 to 1) of the two pictures at each 1/`rate` second; a clip on the main timeline scores
 * the mean of those it is seen in. A clip no picture falls in, or one behind others all along, is not
 * counted; one that starts after the movie has ended does not match at all.
 */
export const scoreMatch = (timeline: MatchTimeline, frames: readonly number[], rate: number = MATCH_FRAME.rate) => {
  const { fps, items, tracks } = timeline;
  const order = new Map(tracks.map((track) => [track.id, track.order]));
  const orderOf = (item: StudioGraphItem) => order.get(String(item.trackId)) ?? 0;
  const stretch = (item: StudioGraphItem) => [item.from / fps, (item.from + item.durationInFrames) / fps] as const;
  const covers = items.filter((item) => fillsFrame(item, timeline));
  const scored: ScoredClip[] = [];
  for (const item of items) {
    if (!VISUAL.has(item.type)) {
      continue;
    }
    const [from, to] = stretch(item);
    const above = covers.filter((cover) => orderOf(cover) < orderOf(item)).map((cover) => stretch(cover));
    const hidden = (at: number) =>
      above.some(([start, end]) => at >= start - CUT_MARGIN_SECONDS && at <= end + CUT_MARGIN_SECONDS);
    let seen = 0;
    let compared = 0;
    let sum = 0;
    const last = Math.floor((to - CUT_MARGIN_SECONDS) * rate);
    for (let index = Math.ceil((from + CUT_MARGIN_SECONDS) * rate); index <= last; index++) {
      if (hidden(index / rate)) {
        continue;
      }
      seen++;
      if (index < frames.length) {
        compared++;
        sum += frames[index];
      }
    }
    if (seen === 0) {
      continue;
    }
    const mean = compared === 0 ? 0 : sum / compared;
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
