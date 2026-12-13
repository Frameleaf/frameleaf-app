/**
 * Finding each file an imported project uses in the library (FL-1543). Pure: the job gives it the
 * project's media references and the owner's candidate assets, and it says for each file whether it
 * was found, is a likely match (and how sure), or is not in the library.
 *
 * Tiers: exact bytes when the file came inside the archive (the job checks those by checksum before
 * calling this); then the file name with its length, size and picture dimensions; then the same name
 * with another extension (a re-encoded copy); then, for a video carried in the archive, the same
 * footage by its pictures ({@link matchByPictures}). Only "found" is used without asking.
 */
import type { InterchangeProject, MediaReference, Stack, Track } from 'src/utils/studio-interchange/model.js';
import { seconds } from 'src/utils/studio-interchange/model.js';

type External = Extract<MediaReference, { kind: 'external' }>;

export type InterchangeMediaFile = {
  key: string;
  name: string;
  kind?: 'video' | 'audio' | 'image';
  durationSeconds?: number;
  width?: number;
  height?: number;
  /** FL-1930: where the file's own timecode starts, in seconds, when the editor wrote it. */
  startSeconds?: number;
  /**
   * FL-1930: the earliest and latest source time its clips use, in seconds, for a format that writes
   * no media length (an EDL): the file's own timecode has to cover it.
   */
  usedRange?: { from: number; to: number };
  /** How many clips use it. */
  clips: number;
};

export type InterchangeCandidate = {
  id: string;
  name: string;
  kind: 'video' | 'audio' | 'image' | 'other';
  durationSeconds: number | null;
  width: number | null;
  height: number | null;
  /** FL-1930: where the item's own timecode starts, in seconds; null when the file carries none. */
  startSeconds?: number | null;
};

export type InterchangeMatchStatus = 'found' | 'very-likely' | 'likely' | 'possible' | 'missing';
export type InterchangeMatch = {
  status: InterchangeMatchStatus;
  assetId: string | null;
  /** The library item's own file name, so the person can see what is offered. */
  assetName: string | null;
  confidence: number;
};

/** Every file the project's clips use, once each, in the order they first appear. */
export const interchangeMediaFiles = (project: InterchangeProject): InterchangeMediaFile[] => {
  const files = new Map<string, InterchangeMediaFile>();
  const visit = (tracks: readonly Track[]) => {
    for (const track of tracks) {
      for (const item of track.children) {
        if (item.type === 'stack') {
          visit((item as Stack).tracks);
          continue;
        }
        if (item.type !== 'clip' || item.mediaReference.kind !== 'external') {
          continue;
        }
        const reference: External = item.mediaReference;
        const known = files.get(reference.key);
        const from = seconds(item.sourceRange.startTime);
        // the clip's length is its length on the timeline: at a speed it uses that times the speed
        const speed = item.frameleaf?.speed ?? 1;
        const to = from + seconds(item.sourceRange.duration) * speed;
        // only an EDL's source times are the file's own timecode; other formats count from its start.
        // A clip played backwards is left out: editors differ on which end its source times name.
        const used = project.source === 'edl' && from > 0 && speed >= 0 ? { from, to } : undefined;
        if (known) {
          known.clips++;
          if (used) {
            const range = known.usedRange ?? used;
            known.usedRange = { from: Math.min(range.from, used.from), to: Math.max(range.to, used.to) };
          }
          continue;
        }
        const duration = reference.availableRange ? seconds(reference.availableRange.duration) : undefined;
        const start = reference.availableRange ? seconds(reference.availableRange.startTime) : 0;
        files.set(reference.key, {
          key: reference.key,
          name: reference.name,
          kind: reference.facts?.kind ?? (track.kind === 'audio' ? 'audio' : undefined),
          ...(duration && duration > 0 && { durationSeconds: duration }),
          ...(reference.facts?.width && { width: reference.facts.width }),
          ...(reference.facts?.height && { height: reference.facts.height }),
          ...(start > 0 && { startSeconds: start }),
          ...(used && { usedRange: used }),
          clips: 1,
        });
      }
    }
  };
  for (const timeline of project.timelines) {
    visit(timeline.tracks);
  }
  return files.values().toArray();
};

const SOURCES = new Set<InterchangeProject['source']>([
  'premiere',
  'resolve',
  'finalcut',
  'imovie',
  'otio',
  'fcp7',
  'edl',
  'aaf',
]);

/** A project imported from another editor records `editor:<source>:<sha256>` as its lineage. */
export const studioEditorImportDigest = (source: InterchangeProject['source'], sha256: string) =>
  `editor:${source}:${sha256}`;
export const studioEditorImportSourceOf = (digest: string | null | undefined): InterchangeProject['source'] | null => {
  const source = digest?.startsWith('editor:') ? digest.split(':', 2)[1] : undefined;
  return source && SOURCES.has(source as InterchangeProject['source'])
    ? (source as InterchangeProject['source'])
    : null;
};

/** The app a person knows, for the album of added files; interchange formats say only "imported". */
export const STUDIO_EDITOR_APP_NAMES: Partial<Record<InterchangeProject['source'], string>> = {
  premiere: 'Premiere Pro',
  resolve: 'DaVinci Resolve',
  finalcut: 'Final Cut Pro',
  imovie: 'iMovie',
};

export const fileStem = (name: string) => name.replace(/\.[^./\\]+$/, '').toLowerCase();

/**
 * FL-1930: how far apart two timecode times are, judged. Within a few frames they agree; more than a
 * second apart they disagree; between (a 30-based label on a 60p file), nothing is said. `at` allows
 * 0.11% of that time for an EDL, which may count a 23.976 label at 24 when it names no rate: that
 * drifts 0.1% from the start of the day.
 */
const timecodeVerdict = (off: number, at: number) => {
  const drift = Math.abs(at) * 0.0011;
  return off <= 0.1 + drift ? 0.2 : off > 1 + drift ? -0.2 : 0;
};

/** How sure a candidate is the file, from 0 to 1. */
export const scoreCandidate = (file: InterchangeMediaFile, candidate: InterchangeCandidate) => {
  let score: number;
  // a proxy or a converted copy keeps the original's timecode: never "found", so never used unasked
  let copy = false;
  if (candidate.name.toLowerCase() === file.name.toLowerCase()) {
    score = 0.6;
  } else if (fileStem(candidate.name) === fileStem(file.name)) {
    // Same name, another extension: a re-encoded or converted copy.
    score = 0.35;
    copy = true;
  } else {
    return 0;
  }
  if (
    file.kind &&
    candidate.kind !== 'other' &&
    file.kind !== candidate.kind &&
    !(file.kind === 'audio' && candidate.kind === 'video')
  ) {
    score -= 0.5;
  }
  if (file.durationSeconds && candidate.durationSeconds) {
    const off = Math.abs(file.durationSeconds - candidate.durationSeconds);
    score += off <= 0.05 ? 0.25 : off <= 1 ? 0.1 : -0.3;
  }
  if (file.width && file.height && candidate.width && candidate.height) {
    const same =
      (file.width === candidate.width && file.height === candidate.height) ||
      (file.width === candidate.height && file.height === candidate.width);
    score += same ? 0.15 : -0.1;
    copy ||= !same;
  }
  // FL-1930: the file's own timecode. A library item with none (a re-encoded copy) says nothing.
  if (typeof candidate.startSeconds === 'number') {
    if (file.startSeconds) {
      // both are real seconds (Final Cut reads the timecode track), so no rate drift is allowed
      score += timecodeVerdict(Math.abs(file.startSeconds - candidate.startSeconds), 0);
    } else if (file.usedRange) {
      // how far the source times the clips use fall outside the item's own timecode
      const end = candidate.startSeconds + (candidate.durationSeconds ?? Infinity);
      const off = Math.max(0, candidate.startSeconds - file.usedRange.from, file.usedRange.to - end);
      score += timecodeVerdict(off, file.usedRange.to);
    }
  }
  return Math.max(0, Math.min(copy ? 0.94 : 1, Math.round(score * 100) / 100));
};

const statusFor = (score: number): InterchangeMatchStatus =>
  score >= 0.95
    ? 'found'
    : score >= 0.8
      ? 'very-likely'
      : score >= 0.6
        ? 'likely'
        : score >= 0.3
          ? 'possible'
          : 'missing';

/**
 * The best candidate for a file. Two candidates nearly as good as each other are never used without
 * asking: the match is offered as "likely" at most.
 */
export const matchInterchangeFile = (
  file: InterchangeMediaFile,
  candidates: readonly InterchangeCandidate[],
): InterchangeMatch => {
  const ranked = candidates
    .map((candidate) => ({ candidate, score: scoreCandidate(file, candidate) }))
    .filter((item) => item.score > 0)
    .toSorted((a, b) => b.score - a.score || a.candidate.id.localeCompare(b.candidate.id));
  const best = ranked[0];
  if (!best) {
    return { status: 'missing', assetId: null, assetName: null, confidence: 0 };
  }
  let status = statusFor(best.score);
  if (ranked[1] && best.score - ranked[1].score < 0.05 && (status === 'found' || status === 'very-likely')) {
    status = 'likely';
  }
  return status === 'missing'
    ? { status, assetId: null, assetName: null, confidence: best.score }
    : { status, assetId: best.candidate.id, assetName: best.candidate.name, confidence: best.score };
};

/**
 * Tier 3: a carried video found in the library by its pictures (FL-651 fingerprints), renamed or
 * re-encoded. `hits` are the confirmed look-alikes with the share of frames that line up; `usable`
 * the ones the owner may be offered. Never "found": the person confirms it. Two look-alikes nearly
 * as good as each other are offered as "likely" at most.
 */
export const matchByPictures = (
  hits: ReadonlyArray<{ assetId: string; matchFraction: number }>,
  usable: ReadonlyMap<string, InterchangeCandidate>,
): InterchangeMatch | null => {
  const ranked = hits
    .filter((hit) => usable.has(hit.assetId))
    .toSorted((a, b) => b.matchFraction - a.matchFraction || a.assetId.localeCompare(b.assetId));
  const best = ranked[0];
  if (!best) {
    return null;
  }
  const confidence = Math.min(0.94, Math.round((0.5 + 0.45 * best.matchFraction) * 100) / 100);
  let status = statusFor(confidence);
  if (ranked[1] && best.matchFraction - ranked[1].matchFraction < 0.05 && status === 'very-likely') {
    status = 'likely';
  }
  return { status, assetId: best.assetId, assetName: usable.get(best.assetId)!.name, confidence };
};
