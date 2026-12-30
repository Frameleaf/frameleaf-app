/**
 * A highlight video of a memory as a Studio project graph (FL-194, `REC-105`).
 *
 * A memory's highlight is not rendered by a renderer of its own. It is an ordinary Studio project
 * whose graph is built here, so it goes through the same resolver, admission, render workers and
 * publication as any Studio export (FL-90, FL-95, FL-106, FL-42). The graph is the one Make a movie
 * writes (`buildStudioMovieGraph`, FL-2522), without music: a title, the memory's photos with a Ken
 * Burns move and its videos with their own sound, in the memory's order.
 *
 * Pure: no database, no Nest.
 */
import { MemoryHighlightAudio } from 'src/enum.js';
import {
  STUDIO_MOVIE_FPS,
  StudioMovieAsset,
  StudioMovieGraphShot,
  StudioMovieMedia,
  buildStudioMovieGraph,
} from 'src/utils/studio-movie.js';

export { MemoryHighlightAudio } from 'src/enum.js';

/** The lengths the memory player offers, in seconds, and the one it starts from. */
export const MEMORY_HIGHLIGHT_LENGTHS = [30, 60, 120] as const;
export const MEMORY_HIGHLIGHT_DEFAULT_LENGTH = 60;

/** A photo holds for this long when there is room (the prototype's photos run 4-6 s). */
export const MEMORY_HIGHLIGHT_MAX_SLOT_SECONDS = 5;
/** No item is shorter than this; beyond it, items are dropped evenly rather than rushed. */
export const MEMORY_HIGHLIGHT_MIN_SLOT_SECONDS = 2;

/** The project's own size. An export never enlarges it, and an HDR one is made at exactly this size. */
const CANVAS: Readonly<Record<string, { width: number; height: number }>> = {
  '720p': { width: 1280, height: 720 },
  '1080p': { width: 1920, height: 1080 },
  '1440p': { width: 2560, height: 1440 },
  '2160p': { width: 3840, height: 2160 },
};

/** `count` indexes spread evenly over `total`, first and last included. */
const evenly = (total: number, count: number): number[] => {
  if (count >= total) {
    return Array.from({ length: total }, (_, index) => index);
  }
  if (count === 1) {
    return [0];
  }
  return Array.from({ length: count }, (_, index) => Math.round((index * (total - 1)) / (count - 1)));
};

/** The items that fit the chosen length, in the order given, and how many seconds each one gets. */
export const pickMemoryHighlight = <T>(assets: readonly T[], lengthSeconds: number): { slot: number; picked: T[] } => {
  if (assets.length === 0) {
    throw new Error('A highlight needs at least one item');
  }
  const length = Math.max(MEMORY_HIGHLIGHT_MIN_SLOT_SECONDS, Math.floor(lengthSeconds));
  const slot = Math.min(
    MEMORY_HIGHLIGHT_MAX_SLOT_SECONDS,
    Math.max(MEMORY_HIGHLIGHT_MIN_SLOT_SECONDS, Math.floor(length / assets.length)),
  );
  return { slot, picked: evenly(assets.length, Math.floor(length / slot)).map((index) => assets[index]) };
};

export type MemoryHighlightItem = { asset: StudioMovieAsset; media: StudioMovieMedia };

export type MemoryHighlightOptions = {
  title: string;
  /** What {@link pickMemoryHighlight} picked, with what placing each one needs. */
  items: readonly MemoryHighlightItem[];
  slot: number;
  resolution: string;
  audio: MemoryHighlightAudio;
  /** Seeds the ids, so the same run gives the same graph. */
  seed: string;
  /** Milliseconds; the project's own timestamps. */
  now: number;
};

/** A video plays from its start for at most its slot, and never longer than it is. */
const shotSeconds = ({ asset, media }: MemoryHighlightItem, slot: number) => {
  if (asset.type !== 'VIDEO') {
    return slot;
  }
  const { durationSeconds } = media;
  return durationSeconds >= 1
    ? Math.min(slot, Math.floor(durationSeconds))
    : Math.max(1, Math.floor(durationSeconds * STUDIO_MOVIE_FPS)) / STUDIO_MOVIE_FPS;
};

export const buildMemoryHighlightGraph = ({
  title,
  items,
  slot,
  resolution,
  audio,
  seed,
  now,
}: MemoryHighlightOptions) => {
  let cursor = 0;
  const shots = items.map((item): StudioMovieGraphShot => {
    const start = cursor;
    cursor += shotSeconds(item, slot);
    return {
      moment: {
        asset: item.asset,
        kind: item.asset.type === 'VIDEO' ? 'video' : 'photo',
        anchorSeconds: 0,
        score: 0,
      },
      start,
      end: cursor,
      media: item.media,
    };
  });
  return buildStudioMovieGraph({
    name: title,
    title,
    shots,
    music: null,
    canvas: CANVAS[resolution] ?? CANVAS['1080p'],
    cameraDb: audio === MemoryHighlightAudio.Silent ? null : 0,
    length: cursor,
    fadeOutSeconds: 0,
    transition: 'Cross dissolve',
    bars: [],
    seed,
    now,
  });
};
