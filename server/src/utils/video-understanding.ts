/**
 * FL-1022 / FL-1044: the rules of reading a video, kept free of I/O so they can be tested on their own.
 */

/** Changing any rule below reads every video again. */
export const VIDEO_UNDERSTANDING_VERSION = '1';

/** What a read looked for: `c` scene chapters, `d` their captions, `f` faces. */
export type ReadCoverage = { chapters: boolean; captions: boolean; faces: boolean };

const coverageLetters = ({ chapters, captions, faces }: ReadCoverage) =>
  [chapters && 'c', captions && 'd', faces && 'f'].filter(Boolean).join('');

/** The rules a video was read by and what was looked for (`1:cdf`), so a part switched on later is read too. */
export const readVersion = (coverage: ReadCoverage) => `${VIDEO_UNDERSTANDING_VERSION}:${coverageLetters(coverage)}`;

/** `like` patterns a read's version must all match to be up to date with what is wanted now. */
export const readVersionPatterns = (wanted: ReadCoverage) =>
  ['', ...coverageLetters(wanted)].map((letter) => `${VIDEO_UNDERSTANDING_VERSION}:%${letter}%`);

/** Whether a read already looked for everything wanted now, by today's rules. */
export const isReadCurrent = (version: string | null, wanted: ReadCoverage) => {
  const [rules, covered = ''] = (version ?? '').split(':', 2);
  return (
    rules === VIDEO_UNDERSTANDING_VERSION && [...coverageLetters(wanted)].every((letter) => covered.includes(letter))
  );
};

/** Owner decision 1: chapters are made for videos of 2 minutes or more. */
export const CHAPTER_MIN_VIDEO_MS = 2 * 60 * 1000;
/** About one scene frame this often, capped at `SCENE_MAX_FRAMES`. */
export const SCENE_FRAME_INTERVAL_MS = 3000;
export const SCENE_MAX_FRAMES = 120;
/** Scene frames are filmstrip-sized: CLIP needs no more. */
export const SCENE_FRAME_HEIGHT = 180;
export const CHAPTER_MIN_MS = 8000;
export const CHAPTER_MAX = 30;
/** A cut needs at least this CLIP distance between neighbouring frames, whatever the video's own spread. */
export const SCENE_MIN_JUMP = 0.1;
/** ...and this many (scaled) median absolute deviations above the video's median, robust to many cuts. */
export const SCENE_JUMP_MADS = 3;

/** Without chapters, faces are looked for this often, capped at `FACE_MAX_FRAMES`. */
export const FACE_FRAME_INTERVAL_MS = 10_000;
export const FACE_MAX_FRAMES = 60;
/** A person's appearances closer together than this are one. */
export const APPEARANCE_JOIN_MS = 5000;

export const CHAPTER_TITLE_MAX_WORDS = 8;

export type TimeRange = { startMs: number; endMs: number };

export const parseEmbedding = (value: string | { embedding: string }): number[] =>
  JSON.parse(typeof value === 'string' ? value : value.embedding) as number[];

export const cosineDistance = (a: number[], b: number[]): number => {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let index = 0; index < a.length; index++) {
    dot += a[index] * b[index];
    normA += a[index] * a[index];
    normB += b[index] * b[index];
  }
  const denominator = Math.sqrt(normA) * Math.sqrt(normB);
  return denominator === 0 ? 1 : 1 - dot / denominator;
};

/** `count` times at the centre of equal slices of the video, as the filmstrip samples. */
export const evenTimes = (durationMs: number, count: number): number[] =>
  Array.from({ length: count }, (_, index) => Math.round((durationMs * (index + 0.5)) / count));

export const sceneFrameCount = (durationMs: number) =>
  Math.max(1, Math.min(SCENE_MAX_FRAMES, Math.ceil(durationMs / SCENE_FRAME_INTERVAL_MS)));

/** Where faces are looked for in a video without chapters: every 10 seconds, at most 60 frames. */
export const faceSampleTimes = (durationMs: number): number[] => {
  if (!Number.isFinite(durationMs) || durationMs <= 0) {
    return [];
  }
  const count = Math.max(1, Math.min(FACE_MAX_FRAMES, Math.ceil(durationMs / FACE_FRAME_INTERVAL_MS)));
  return evenTimes(durationMs, count);
};

const median = (values: number[]) => {
  if (values.length === 0) {
    return 0;
  }
  const sorted = values.toSorted((a, b) => a - b);
  const half = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2;
};

/**
 * Scene chapters from neighbouring-frame distances. `distances[i]` is the distance between frame `i - 1` and
 * frame `i` (`distances[0]` is ignored). A cut falls halfway between two frames whose distance jumps; scenes
 * shorter than `CHAPTER_MIN_MS` lose their weaker edge, and the weakest cuts go until at most `CHAPTER_MAX`
 * remain. Chapters cover the whole video with no gaps.
 */
export const planChapters = (times: number[], distances: number[], durationMs: number): TimeRange[] => {
  const jumps = distances.slice(1);
  const middle = median(jumps);
  const spread = 1.4826 * median(jumps.map((value) => Math.abs(value - middle)));
  const threshold = Math.max(SCENE_MIN_JUMP, middle + SCENE_JUMP_MADS * spread);

  let cuts: Array<{ atMs: number; strength: number }> = [];
  for (let index = 1; index < times.length; index++) {
    if (distances[index] >= threshold) {
      cuts.push({ atMs: Math.round((times[index - 1] + times[index]) / 2), strength: distances[index] });
    }
  }

  const removeWeakestShort = () => {
    const edges = [0, ...cuts.map(({ atMs }) => atMs), durationMs];
    for (let index = 0; index < edges.length - 1; index++) {
      if (edges[index + 1] - edges[index] >= CHAPTER_MIN_MS) {
        continue;
      }
      // the scene's own cuts are cuts[index - 1] (start) and cuts[index] (end)
      const candidates = [index - 1, index].filter((cut) => cut >= 0 && cut < cuts.length);
      if (candidates.length === 0) {
        return false;
      }
      const [first, second] = candidates;
      const weakest = second !== undefined && cuts[second].strength < cuts[first].strength ? second : first;
      cuts = cuts.filter((_, cut) => cut !== weakest);
      return true;
    }
    return false;
  };
  while (removeWeakestShort()) {
    // keep merging until every scene is long enough
  }

  while (cuts.length > CHAPTER_MAX - 1) {
    let weakest = 0;
    for (const [index, cut] of cuts.entries()) {
      if (cut.strength < cuts[weakest].strength) {
        weakest = index;
      }
    }
    cuts = cuts.filter((_, index) => index !== weakest);
  }

  const edges = [0, ...cuts.map(({ atMs }) => atMs), durationMs];
  return edges.slice(0, -1).map((startMs, index) => ({ startMs, endMs: edges[index + 1] }));
};

/**
 * A person's sampled hits as ranges: hits on neighbouring samples are one range, and ranges closer together
 * than `APPEARANCE_JOIN_MS` are joined, so the time chips stay few.
 */
export const collapseAppearances = (hitTimes: number[], sampleTimes: number[]): TimeRange[] => {
  const position = new Map(sampleTimes.map((time, index) => [time, index]));
  const sorted = [...new Set(hitTimes)].toSorted((a, b) => a - b);
  const ranges: Array<TimeRange & { lastIndex: number }> = [];
  for (const time of sorted) {
    const index = position.get(time) ?? -2;
    const last = ranges.at(-1);
    if (last && (index === last.lastIndex + 1 || time - last.endMs < APPEARANCE_JOIN_MS)) {
      last.endMs = time;
      last.lastIndex = index;
    } else {
      ranges.push({ startMs: time, endMs: time, lastIndex: index });
    }
  }
  return ranges.map(({ startMs, endMs }) => ({ startMs, endMs }));
};

/**
 * Groups the faces of one video that are the same person, as they are found: a face joins the nearest group
 * whose centre is within `maxDistance`, or starts a new one. Returns the group's key.
 */
export const createFaceClusterer = (maxDistance: number) => {
  const groups: Array<{ sum: number[]; count: number }> = [];
  return (embedding: number[]): string => {
    let best = -1;
    let bestDistance = Infinity;
    for (const [index, group] of groups.entries()) {
      const distance = cosineDistance(
        embedding,
        group.sum.map((value) => value / group.count),
      );
      if (distance <= maxDistance && distance < bestDistance) {
        best = index;
        bestDistance = distance;
      }
    }
    if (best === -1) {
      groups.push({ sum: [...embedding], count: 1 });
      return `u${groups.length}`;
    }
    const group = groups[best];
    group.sum = group.sum.map((value, index) => value + embedding[index]);
    group.count++;
    return `u${best + 1}`;
  };
};

const TRAILING_WORDS = new Set(['a', 'an', 'the', 'and', 'or', 'of', 'in', 'on', 'at', 'to', 'with', 'by', 'for']);

/**
 * A short title from a caption: its first clause, at most eight words, without a dangling article or
 * preposition. The caption model is asked for one sentence only; the title is never a second request.
 */
export const titleFromCaption = (caption: string): string => {
  const clause = caption.trim().split(/[.;:!?,–—]|\s-\s/, 1)[0] ?? '';
  const words = clause.split(/\s+/).filter(Boolean).slice(0, CHAPTER_TITLE_MAX_WORDS);
  while (words.length > 1 && TRAILING_WORDS.has(words.at(-1)!.toLowerCase())) {
    words.pop();
  }
  const title = words.join(' ');
  return title ? title[0].toUpperCase() + title.slice(1) : '';
};

const overlap = (a: TimeRange, b: TimeRange) =>
  Math.max(0, Math.min(a.endMs, b.endMs) - Math.max(a.startMs, b.startMs));

/**
 * A renamed title survives a new read when a new chapter still covers at least half of the renamed one (and
 * the renamed one at least half of it); otherwise it goes with the stale chapter. Returns the title per new
 * chapter index.
 */
export const carryRenamedTitles = (
  renamed: Array<TimeRange & { title: string }>,
  chapters: TimeRange[],
): Map<number, string> => {
  const titles = new Map<number, string>();
  for (const old of renamed) {
    let best = -1;
    let bestOverlap = 0;
    for (const [index, chapter] of chapters.entries()) {
      const shared = overlap(old, chapter);
      if (shared > bestOverlap) {
        best = index;
        bestOverlap = shared;
      }
    }
    if (
      best !== -1 &&
      !titles.has(best) &&
      bestOverlap * 2 >= old.endMs - old.startMs &&
      bestOverlap * 2 >= chapters[best].endMs - chapters[best].startMs
    ) {
      titles.set(best, old.title);
    }
  }
  return titles;
};

/** The mean of the vectors; cosine distance does not care about its length. */
export const centroid = (embeddings: number[][]): number[] => {
  const sum = embeddings[0].map(() => 0);
  for (const embedding of embeddings) {
    for (const [index, value] of embedding.entries()) {
      sum[index] += value;
    }
  }
  return sum.map((value) => value / embeddings.length);
};

/** The smallest v7 uuid of the millisecond `at`: every row id made from then on sorts at or after it. */
export const uuidV7Floor = (at: Date): string => {
  const hex = Math.floor(at.getTime()).toString(16).padStart(12, '0');
  return `${hex.slice(0, 8)}-${hex.slice(8)}-0000-0000-000000000000`;
};
