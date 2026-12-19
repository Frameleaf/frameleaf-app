import type { AutoStackCandidate, AutoStackPairCandidate, AutoStackScores } from 'src/repositories/stack.repository.js';
import { groupBursts } from 'src/utils/assistant-action.js';
import { mimeTypes } from 'src/utils/mime-types.js';

/** FL-953: the pick rule recorded on each automatic burst stack (`stack.autoVersion`). */
export const AUTO_STACK_VERSION = 1;
/** Automatic RAW+JPEG and filename-suffix pair stacks (`stack.autoVersion`). */
export const AUTO_STACK_PAIR_VERSION = 2;
/** Frames of one chain whose CLIP embeddings are less alike than this are different shots. */
export const AUTO_STACK_SIMILARITY = 0.92;
/** Maximum capture-time difference when pairing same-stem files outside a shared external-library directory. */
export const AUTO_STACK_PAIR_GAP_MS = 5000;

export const AUTO_STACK_RAW_JPEG_PRIMARIES = ['jpeg', 'raw'] as const;
export type AutoStackRawJpegPrimary = (typeof AUTO_STACK_RAW_JPEG_PRIMARIES)[number];

export const DEFAULT_AUTO_STACK_SUFFIXES = ['_edited', '-Edit', '-Enhanced-NR', '_HDR', '_PANO'] as const;
export const MAX_AUTO_STACK_SUFFIXES = 20;
export const MAX_AUTO_STACK_SUFFIX_LENGTH = 40;

export interface AutoStackPairOptions {
  rawJpeg: boolean;
  rawJpegPrimary: AutoStackRawJpegPrimary;
  filenameSuffixes: readonly string[];
  preferSuffixOnTop: boolean;
}

export interface AutoStackPairMember {
  id: string;
  originalFileName: string;
  fileCreatedAt: Date;
}

export interface AutoStackPairGroup {
  primaryAssetId: string;
  assetIds: string[];
}

/** Trim, drop empty/invalid entries (path separators or null bytes), deduplicate case-insensitively, and cap count. */
export const normalizeAutoStackSuffixes = (suffixes: readonly string[]): string[] => {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of suffixes) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > MAX_AUTO_STACK_SUFFIX_LENGTH || /[/\\\0]/.test(trimmed)) {
      continue;
    }
    const key = trimmed.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(trimmed);
    if (result.length >= MAX_AUTO_STACK_SUFFIXES) {
      break;
    }
  }
  return result;
};

const splitStem = (fileName: string): string => {
  const base = fileName.split(/[/\\]/).pop() ?? fileName;
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(0, dot) : base;
};

/**
 * FL-2188: an Apple Photos edit copied off an iPhone or a Mac: `IMG_E1234.HEIC` is the edit of `IMG_1234.HEIC`, and
 * `FullSizeRender.heic` the edit of the photo taken at the same instant. Apple's own render is the version to show.
 */
const APPLE_E_EDIT = /^(img)_e(\d+)$/i;
const FULL_SIZE_RENDER = /^fullsizerender(?:[\s_-]*\d+)?$/i;
export const isAppleEditName = (fileName: string) => {
  const stem = splitStem(fileName);
  return APPLE_E_EDIT.test(stem) || FULL_SIZE_RENDER.test(stem);
};

/** FL-2188: how long a run for one file just added waits for the rest of its folder. */
export const AUTO_STACK_SOON_DELAY_MS = 2 * 60_000;

/**
 * FL-2188: what an Apple-named file pairs with, as ILIKE patterns on file names: `IMG_E1234` its original, `IMG_1234`
 * its edit; none for `FullSizeRender`, which pairs by capture instant. Null when the name is not Apple's.
 */
export const appleCounterpartPatterns = (fileName: string): string[] | null => {
  const stem = splitStem(fileName);
  if (FULL_SIZE_RENDER.test(stem)) {
    return [];
  }
  const match = /^img_(e?)(\d+)$/i.exec(stem);
  if (!match) {
    return null;
  }
  return [match[1] ? String.raw`IMG\_${match[2]}.%` : String.raw`IMG\_E${match[2]}.%`];
};

const parentDirOf = (filePath: string): string => {
  const normalized = filePath.replaceAll('\\', '/');
  const slash = normalized.lastIndexOf('/');
  return slash !== -1 ? normalized.slice(0, slash) : '';
};

interface SuffixMatch {
  baseStem: string;
  suffixIndex: number;
}

const matchSuffix = (
  stem: string,
  normalizedSuffixes: readonly { lower: string; index: number }[],
): SuffixMatch | null => {
  const lower = stem.toLowerCase();
  for (const entry of normalizedSuffixes) {
    if (lower.length > entry.lower.length && lower.endsWith(entry.lower)) {
      return { baseStem: stem.slice(0, stem.length - entry.lower.length), suffixIndex: entry.index };
    }
  }
  return null;
};

const prepareSuffixes = (suffixes: readonly string[]) =>
  normalizeAutoStackSuffixes(suffixes)
    .map((value, index) => ({ lower: value.toLowerCase(), index }))
    // Longest suffix first so e.g. `-Enhanced-NR` matches before `-NR`.
    .sort((a, b) => b.lower.length - a.lower.length || a.index - b.index);

/**
 * Pick the top photo of an automatic RAW+JPEG or filename-suffix pair stack.
 * When `preferSuffixOnTop` is enabled, suffix-matched derived copies beat base copies; otherwise (or among
 * base copies) `rawJpegPrimary` chooses between RAW and non-RAW. Ties break by earliest capture time, then id.
 */
export const pickPairPrimary = (
  members: readonly AutoStackPairMember[],
  options: Pick<AutoStackPairOptions, 'rawJpegPrimary' | 'filenameSuffixes' | 'preferSuffixOnTop'>,
): string => {
  const prepared = prepareSuffixes(options.filenameSuffixes);
  const ranked = members.map((member) => {
    const stem = splitStem(member.originalFileName);
    const suffix = prepared.length > 0 ? matchSuffix(stem, prepared) : null;
    const isRaw = mimeTypes.isRaw(member.originalFileName);
    const isDerived = suffix !== null;
    const derivedRank = options.preferSuffixOnTop ? (isDerived ? 0 : 1) : isDerived ? 1 : 0;
    const formatRank = options.rawJpegPrimary === 'raw' ? (isRaw ? 0 : 1) : isRaw ? 1 : 0;
    const suffixOrder = suffix ? suffix.suffixIndex : Number.MAX_SAFE_INTEGER;
    return {
      id: member.id,
      appleRank: isAppleEditName(member.originalFileName) ? 0 : 1,
      takenAt: new Date(member.fileCreatedAt).getTime(),
      derivedRank,
      formatRank,
      suffixOrder,
    };
  });

  ranked.sort(
    (a, b) =>
      a.appleRank - b.appleRank ||
      a.derivedRank - b.derivedRank ||
      a.formatRank - b.formatRank ||
      a.suffixOrder - b.suffixOrder ||
      a.takenAt - b.takenAt ||
      a.id.localeCompare(b.id),
  );
  return ranked[0].id;
};

/**
 * Pair photos into automatic stacks, or into the automatic stack one of them is in, by:
 * 1. RAW + non-RAW files sharing the same filename stem (`rawJpeg`), and/or
 * 2. Filename-suffix variants (e.g. `IMG_1234_edited.jpg` paired with `IMG_1234.jpg` / `IMG_1234.CR3`).
 *
 * Candidates only pair within the same `partitionKey` (same library, visibility and lock state) and only
 * when taken within `AUTO_STACK_PAIR_GAP_MS` of another member, or (for external libraries) stored in the
 * exact same parent directory. Never groups plain duplicate non-RAW files with identical stems and no suffix.
 */
export const groupAutoStackPairs = (
  candidates: readonly AutoStackPairCandidate[],
  options: AutoStackPairOptions,
): AutoStackPairGroup[] => {
  const prepared = prepareSuffixes(options.filenameSuffixes);
  // FL-2188: an Apple edit names its original: `IMG_E1234` → `IMG_1234`; `FullSizeRender` → the one other photo
  // taken at that exact instant (Apple keeps the capture time), else it stays alone
  const instants = new Map<string, AutoStackPairCandidate[]>();
  for (const candidate of candidates) {
    const key = `${candidate.partitionKey}\0${new Date(candidate.fileCreatedAt).getTime()}`;
    instants.set(key, [...(instants.get(key) ?? []), candidate]);
  }
  const appleBase = (candidate: AutoStackPairCandidate): string | null => {
    const stem = splitStem(candidate.originalFileName);
    const edit = APPLE_E_EDIT.exec(stem);
    if (edit) {
      return `${edit[1]}_${edit[2]}`;
    }
    if (!FULL_SIZE_RENDER.test(stem)) {
      return null;
    }
    const others = (
      instants.get(`${candidate.partitionKey}\0${new Date(candidate.fileCreatedAt).getTime()}`) ?? []
    ).filter((other) => !isAppleEditName(other.originalFileName));
    const stems = new Set(others.map((other) => splitStem(other.originalFileName).toLowerCase()));
    return stems.size === 1 ? splitStem(others[0].originalFileName) : null;
  };
  if (!options.rawJpeg && prepared.length === 0 && candidates.every((c) => !isAppleEditName(c.originalFileName))) {
    return [];
  }

  type Annotated = {
    candidate: AutoStackPairCandidate;
    takenAt: number;
    parentDir: string;
    isExternal: boolean;
    fullStem: string;
    isRaw: boolean;
    hasSuffix: boolean;
    bucketKey: string;
  };

  const buckets = new Map<string, Annotated[]>();
  for (const candidate of candidates) {
    const stem = splitStem(candidate.originalFileName);
    if (!stem) {
      continue;
    }
    const apple = appleBase(candidate);
    const suffix = apple
      ? { baseStem: apple, suffixIndex: -1 }
      : prepared.length > 0
        ? matchSuffix(stem, prepared)
        : null;
    const baseStem = (suffix ? suffix.baseStem : stem).toLowerCase();
    const bucketKey = `${candidate.partitionKey}\0${baseStem}`;
    const entry: Annotated = {
      candidate,
      takenAt: new Date(candidate.fileCreatedAt).getTime(),
      parentDir: parentDirOf(candidate.originalPath),
      isExternal: candidate.libraryId !== null,
      fullStem: stem.toLowerCase(),
      isRaw: mimeTypes.isRaw(candidate.originalFileName),
      hasSuffix: suffix !== null,
      bucketKey,
    };
    const list = buckets.get(bucketKey);
    if (list) list.push(entry);
    else buckets.set(bucketKey, [entry]);
  }

  const results: AutoStackPairGroup[] = [];
  for (const entries of buckets.values()) {
    if (entries.length < 2) {
      continue;
    }

    // Union-Find clustering within the same (partitionKey, baseStem) bucket:
    // connect items within AUTO_STACK_PAIR_GAP_MS or sharing the exact same external-library directory.
    const parent = entries.map((_, index) => index);
    const find = (index: number): number => {
      while (parent[index] !== index) {
        parent[index] = parent[parent[index]];
        index = parent[index];
      }
      return index;
    };
    const union = (a: number, b: number) => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parent[rb] = ra;
    };

    const byTime = entries
      .map((entry, index) => ({ entry, index }))
      .sort((a, b) => a.entry.takenAt - b.entry.takenAt || a.entry.candidate.id.localeCompare(b.entry.candidate.id));
    for (let i = 1; i < byTime.length; i++) {
      if (byTime[i].entry.takenAt - byTime[i - 1].entry.takenAt <= AUTO_STACK_PAIR_GAP_MS) {
        union(byTime[i - 1].index, byTime[i].index);
      }
    }

    const byDir = new Map<string, number>();
    for (let i = 0; i < entries.length; i++) {
      if (!entries[i].isExternal || !entries[i].parentDir) continue;
      const first = byDir.get(entries[i].parentDir);
      if (first === undefined) byDir.set(entries[i].parentDir, i);
      else union(first, i);
    }

    const clusters = new Map<number, Annotated[]>();
    for (let i = 0; i < entries.length; i++) {
      const root = find(i);
      const cluster = clusters.get(root);
      if (cluster) cluster.push(entries[i]);
      else clusters.set(root, [entries[i]]);
    }

    for (const cluster of clusters.values()) {
      if (cluster.length < 2) continue;

      const hasBase = cluster.some((item) => !item.hasSuffix);
      const hasSuffix = cluster.some((item) => item.hasSuffix);
      // Evaluate same-stem RAW+JPEG eligibility independently of `hasBase` so e.g. `IMG_HDR.CR3` + `IMG_HDR.JPG`
      // still pair when `_HDR` is in `filenameSuffixes`, while suffix-only grouping still requires a base photo.
      let hasSameStemRawJpeg = false;
      if (options.rawJpeg) {
        const stemKinds = new Map<string, { raw: boolean; nonRaw: boolean }>();
        for (const item of cluster) {
          const entry = stemKinds.get(item.fullStem) ?? { raw: false, nonRaw: false };
          if (item.isRaw) entry.raw = true;
          else entry.nonRaw = true;
          if (entry.raw && entry.nonRaw) {
            hasSameStemRawJpeg = true;
            break;
          }
          stemKinds.set(item.fullStem, entry);
        }
      }

      const qualifiesByRawJpeg = hasSameStemRawJpeg;
      const qualifiesBySuffix = hasBase && hasSuffix;
      if (!qualifiesByRawJpeg && !qualifiesBySuffix) {
        continue;
      }

      // If RAW+JPEG pairing is off, keep only the suffix variants and base items (don't pair base RAW+JPEG alone,
      // already enforced above since qualifiesBySuffix requires hasSuffix).
      const sorted = [...cluster].sort((a, b) => a.takenAt - b.takenAt || a.candidate.id.localeCompare(b.candidate.id));
      const members = sorted.map(({ candidate }) => candidate);
      const primaryAssetId = pickPairPrimary(members, options);
      results.push({
        primaryAssetId,
        assetIds: [primaryAssetId, ...members.filter((m) => m.id !== primaryAssetId).map((m) => m.id)],
      });
    }
  }

  return results;
};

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

/**
 * The top photo of an automatic burst: its best frame, as the version of it the owner's pair settings put on top when
 * the burst also holds that frame's RAW, JPEG or edits (FL-2194).
 */
export const pickBurstPrimary = (frames: readonly AutoStackScores[], options: AutoStackPairOptions): string => {
  const prepared = prepareSuffixes(options.filenameSuffixes);
  const baseStem = ({ originalFileName }: AutoStackScores) => {
    const stem = splitStem(originalFileName).replace(APPLE_E_EDIT, '$1_$2');
    return (matchSuffix(stem, prepared)?.baseStem ?? stem).toLowerCase();
  };
  const best = pickBestFrame(frames);
  const base = baseStem(frames.find(({ id }) => id === best)!);
  return pickPairPrimary(
    frames.filter((frame) => baseStem(frame) === base),
    options,
  );
};
