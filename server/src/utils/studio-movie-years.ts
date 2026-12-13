/**
 * Through the years (FL-1026, approved mock `ThroughTheYears` in the prototype's `QuickWinsJanMar.jsx`):
 * the pure parts. One photo of a person for each year of their life (each month while they are under
 * three, when their date of birth is known), every photo placed so the face sits at the same spot and
 * size, short clips with quick dissolves and the year on each, written as a Studio project graph in
 * normal form like Make a movie's (`studio-movie.ts`).
 *
 * Pure: no database, no Nest, no randomness.
 */
import {
  StudioCanvas,
  StudioGraphItem,
  studioGraphIds,
  studioProjectGraph,
  studioTrack,
  transitionFramesFor,
} from 'src/utils/studio-graph-build.js';
import { STUDIO_MOVIE_CANVAS, STUDIO_MOVIE_FPS, STUDIO_MOVIE_MUSIC_DB, TITLE_STYLE } from 'src/utils/studio-movie.js';

export const STUDIO_YEARS_TEMPLATE = 'through-the-years';
/** Fewer periods than this is not a movie worth making; the person is told so in plain words. */
export const STUDIO_YEARS_MIN_PERIODS = 8;
/** At most this many of a person's best photos are read to pick from. */
export const STUDIO_YEARS_MAX_CANDIDATES = 500;
/** A photo is picked for each month until the person is this many months old. */
export const STUDIO_YEARS_MONTHLY_YEARS = 3;
// ponytail: two tunable numbers. A face shorter than 8% of its photo's shorter side (someone far off in a
// group shot) is never picked, and no photo is enlarged past 3 times its own pixels; raise or lower them
// if movies come out soft or too many periods are skipped.
/** The smallest face that is picked: its height as a share of the photo's shorter side. */
export const STUDIO_YEARS_MIN_FACE = 0.08;
/** A photo is never enlarged past this many times its own pixels; a face that would need more stays smaller. */
export const STUDIO_YEARS_MAX_SCALE = 3;

const FPS = STUDIO_MOVIE_FPS;
/** Each photo holds for 0.4 to 0.8 seconds: longer when there are few, so a short story is not over in a blink. */
const MIN_CLIP_FRAMES = Math.round(0.4 * FPS);
const MAX_CLIP_FRAMES = Math.round(0.8 * FPS);
/** The movie aims for about this long before the clips reach their shortest. */
const TARGET_SECONDS = 24;
/** A quick dissolve at each cut: a fifth of a second. */
const DISSOLVE_FRAMES = 6;
/** The music fades out over at most this long at the end. */
const MUSIC_FADE_SECONDS = 2;

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const round3 = (value: number) => Math.round(value * 1000) / 1000;
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

/** A face box as shares of its image: the left and top edge, the width and the height, each 0..1. */
export type StudioYearsFace = { x: number; y: number; width: number; height: number };

/** One photo the person is in, with what picking uses. */
export type StudioYearsCandidate = {
  assetId: string;
  /** The original's file name, the clip's label in Studio. */
  fileName: string;
  /** The local day it was taken, `YYYY-MM-DD`. */
  day: string;
  face: StudioYearsFace;
  /** Width over height of the picture the face box was measured on: the photo as it is shown, turned upright. */
  aspect: number;
  /** Best Photos score 0..1, when it has been computed. */
  bestScore: number | null;
  /** Eyes open 0..1; null when the eyes cannot be seen or the face has not been scored. */
  eyesOpen: number | null;
  /** Eye sharpness 0..1; null when the eyes cannot be seen or the face has not been scored. */
  eyeSharpness: number | null;
};

export type StudioYearsPeriod = {
  /** `YYYY` for a year, `YYYY-MM` for a month. */
  key: string;
  monthly: boolean;
  photo: StudioYearsCandidate;
};

/**
 * How good a photo is for lining faces up, 0..1: a large face, seen from the front, sharp, in a photo
 * Best Photos rates well. A face cut off by the edge of the photo loses a third.
 */
export const studioYearsFaceScore = ({ face, bestScore, eyesOpen, eyeSharpness }: StudioYearsCandidate): number => {
  const large = clamp(face.height / 0.4, 0, 1);
  // ponytail: no head pose is stored, so "frontal" is read from the eye scores (FL-863): eyes that can be
  // seen and are open mean the face is turned to the camera. A pose model would do better; none is added.
  const frontal = clamp(eyesOpen ?? 0.3, 0, 1);
  const sharp = clamp(eyeSharpness ?? 0.4, 0, 1);
  const whole = face.x > 0.005 && face.y > 0.005 && face.x + face.width < 0.995 && face.y + face.height < 0.995;
  return (large * 0.35 + frontal * 0.2 + sharp * 0.2 + clamp(bestScore ?? 0.5, 0, 1) * 0.25) * (whole ? 1 : 2 / 3);
};

/** Whether a face is large enough to line up: its height against the photo's shorter side. */
export const isStudioYearsFaceLargeEnough = (face: StudioYearsFace, aspect: number) =>
  face.height >= STUDIO_YEARS_MIN_FACE * Math.min(1, aspect > 0 ? aspect : 1);

/**
 * The period a day falls in: its month while the person is under three, otherwise its year. Whole dates
 * are compared (`YYYY-MM-DD` sorts as text), so the day before a third birthday is still monthly.
 */
export const studioYearsPeriodOf = (day: string, birthDate: string | null): { key: string; monthly: boolean } => {
  const third = birthDate
    ? `${String(Number(birthDate.slice(0, 4)) + STUDIO_YEARS_MONTHLY_YEARS).padStart(4, '0')}${birthDate.slice(4)}`
    : null;
  const monthly = !!birthDate && !!third && day >= birthDate && day < third;
  return { key: monthly ? day.slice(0, 7) : day.slice(0, 4), monthly };
};

/**
 * One photo per period, oldest first: the best face of each (`studioYearsFaceScore`). `birthDate` is
 * `YYYY-MM-DD` or null; without it every period is a year. A photo dated before the birth has a wrong date
 * or shows someone else, so it is left out, unless the birth itself is a guess (`birthIsGuess`).
 */
export const pickStudioYearsPeriods = (
  candidates: readonly StudioYearsCandidate[],
  birthDate: string | null,
  birthIsGuess = false,
): StudioYearsPeriod[] => {
  const born = birthDate && DAY.test(birthDate) ? birthDate : null;
  const best = new Map<string, StudioYearsPeriod & { score: number }>();
  for (const photo of candidates) {
    if (!DAY.test(photo.day) || !(photo.face.width > 0) || !isStudioYearsFaceLargeEnough(photo.face, photo.aspect)) {
      // A period whose only photos have a face too small to line up is left out.
      continue;
    }
    if (born && !birthIsGuess && photo.day < born) {
      continue;
    }
    const period = studioYearsPeriodOf(photo.day, born);
    const score = studioYearsFaceScore(photo);
    const held = best.get(period.key);
    if (!held || score > held.score || (score === held.score && photo.assetId < held.photo.assetId)) {
      best.set(period.key, { ...period, photo, score });
    }
  }
  return best
    .values()
    .toArray()
    .toSorted((a, b) => a.photo.day.localeCompare(b.photo.day) || a.key.localeCompare(b.key))
    .map(({ key, monthly, photo }) => ({ key, monthly, photo }));
};

/**
 * What the person is told when there are too few periods (approved mock). The mock's sentence counts
 * years; while some periods are months it says months, or months and years, so the count stays true.
 */
export const studioYearsTooFewMessage = (name: string, periods: readonly { monthly: boolean }[]) => {
  const who = name.trim() || 'this person';
  const count = periods.length;
  const months = periods.filter((period) => period.monthly).length;
  const one = count === 1;
  const what =
    months === 0
      ? one
        ? 'year has'
        : 'years have'
      : months === count
        ? one
          ? 'month has'
          : 'months have'
        : 'months and years have';
  return (
    `Only ${count} ${what} photos of ${who}. ` +
    `Through the years needs at least ${STUDIO_YEARS_MIN_PERIODS}. ` +
    `Name ${who} in more photos, or add older photos, and try again.`
  );
};

/** The label on a photo: the year, or the month and year while the person is under three. */
export const studioYearsLabel = ({ key, monthly }: { key: string; monthly: boolean }, locale = 'en'): string => {
  if (!monthly) {
    return key;
  }
  const date = new Date(`${key}-01T00:00:00.000Z`);
  const options = { month: 'short', year: 'numeric', timeZone: 'UTC' } as const;
  try {
    return new Intl.DateTimeFormat(locale, options).format(date);
  } catch {
    return new Intl.DateTimeFormat('en', options).format(date);
  }
};

/** Frames each photo holds: 0.8 seconds for a few photos, down to 0.4 for many. */
export const studioYearsClipFrames = (count: number) =>
  clamp(Math.round((TARGET_SECONDS / Math.max(1, count)) * FPS), MIN_CLIP_FRAMES, MAX_CLIP_FRAMES);

/** How long a movie of `count` photos runs, in seconds. */
export const studioYearsLength = (count: number) => round3((count * studioYearsClipFrames(count)) / FPS);

/**
 * Where every face goes on the canvas, as shares of it: the centre of the face box and its height. The
 * approved mock's dashed guide (`.qw-years-guide`, inset 22% 26% 30%).
 */
export const STUDIO_YEARS_FACE_FRAME = { centreX: 0.5, centreY: 0.46, height: 0.48 } as const;

/**
 * The transform that puts a photo's face on the frame every other photo's face is on: scaled so the
 * face box is as tall as the frame's, moved so the centre of the box is at the frame's centre. `x` and
 * `y` are the photo's centre from the canvas centre, as in the fitted transform (protocol 12.6.3).
 */
export const alignedFaceTransform = (
  canvas: StudioCanvas,
  media: { width: number; height: number },
  face: StudioYearsFace,
) => {
  // ponytail: eye landmarks are not stored (`asset_face` keeps the box and two eye scores), so faces are
  // lined up on the centre and the height of the face box, not on the eyes. Store the landmarks to do better.
  const scale = Math.min(
    STUDIO_YEARS_MAX_SCALE,
    (STUDIO_YEARS_FACE_FRAME.height * canvas.height) / (face.height * media.height),
  );
  const width = media.width * scale;
  const height = media.height * scale;
  return {
    x: round3((STUDIO_YEARS_FACE_FRAME.centreX - 0.5) * canvas.width + (0.5 - (face.x + face.width / 2)) * width),
    y: round3((STUDIO_YEARS_FACE_FRAME.centreY - 0.5) * canvas.height + (0.5 - (face.y + face.height / 2)) * height),
    width: round3(width),
    height: round3(height),
    rotation: 0,
  };
};

/**
 * A photo's size as it is shown. The stored size is the file's own, before a sideways photo is turned
 * upright, while the face box was measured on the upright picture (`aspect`): when the two disagree
 * about portrait or landscape, the stored sides are swapped.
 */
export const uprightSize = (media: { width: number; height: number }, aspect: number) =>
  aspect > 0 && aspect !== 1 && media.width !== media.height && media.width > media.height !== aspect > 1
    ? { width: media.height, height: media.width }
    : { width: media.width, height: media.height };

/** The year label: the title style without its animation, smaller, at the bottom centre (14.3). */
const LABEL_STYLE: Record<string, unknown> = {
  ...Object.fromEntries(Object.entries(TITLE_STYLE).filter(([key]) => key !== 'textMotion')),
  fontSize: 64,
  fontStyle: 'normal',
  verticalAlign: 'bottom',
  textPadding: 48,
};

export type StudioYearsGraphShot = {
  assetId: string;
  /** The year, or month and year, shown on the photo. */
  label: string;
  face: StudioYearsFace;
  media: { fileName: string; width: number; height: number };
};

export type StudioYearsGraphOptions = {
  name: string;
  /** Oldest first. */
  shots: readonly StudioYearsGraphShot[];
  /** Show the year on each photo. */
  labels: boolean;
  /** The music, kept with the project as an audio import, or null for a silent movie. */
  music: { importId: string; fileName: string; durationSeconds: number } | null;
  /** Seeds the ids, so the same request gives the same graph. */
  seed: string;
  /** Milliseconds; the project's own timestamps. */
  now: number;
};

/**
 * The movie as a Studio project graph in normal form (protocol 2.6). Tracks, top first: the year
 * labels, the photos, the music. Each photo carries its face alignment as transform keyframes
 * (`x`, `y`, `width`, `height`, held from its first frame to its last), so it opens in Studio like any
 * keyframed clip and can be nudged there.
 */
export const buildStudioYearsGraph = (options: StudioYearsGraphOptions) => {
  const nextId = studioGraphIds(options.seed);
  const clipFrames = studioYearsClipFrames(options.shots.length);
  const lengthFrames = Math.max(1, options.shots.length * clipFrames);
  const [labelTrack, shotTrack, musicTrack] = ['v1', 'v2', 'a1'];
  const labelItems: StudioGraphItem[] = [];
  const shotItems: StudioGraphItem[] = [];
  const keyframes: unknown[] = [];

  for (const [index, shot] of options.shots.entries()) {
    const from = index * clipFrames;
    const originId = nextId();
    const id = nextId();
    const transform = alignedFaceTransform(STUDIO_MOVIE_CANVAS, shot.media, shot.face);
    keyframes.push({
      itemId: id,
      animationVersion: 2,
      properties: (['x', 'y', 'width', 'height'] as const).map((property) => ({
        property,
        keyframes: [
          { id: nextId(), frame: 0, value: transform[property], easing: 'linear' },
          { id: nextId(), frame: clipFrames - 1, value: transform[property], easing: 'linear' },
        ],
      })),
    });
    shotItems.push({
      id,
      trackId: shotTrack,
      from,
      durationInFrames: clipFrames,
      label: shot.media.fileName,
      mediaId: shot.assetId,
      originId,
      sourceStart: 0,
      sourceEnd: clipFrames,
      sourceDuration: clipFrames,
      sourceFps: FPS,
      trimStart: 0,
      trimEnd: 0,
      type: 'image',
      src: '',
      sourceWidth: shot.media.width,
      sourceHeight: shot.media.height,
      transform,
    });
    if (options.labels) {
      labelItems.push({
        ...LABEL_STYLE,
        id: nextId(),
        type: 'text',
        trackId: labelTrack,
        from,
        durationInFrames: clipFrames,
        label: shot.label.slice(0, 64),
        text: shot.label,
      });
    }
  }

  const transitions: unknown[] = [];
  for (let index = 1; index < shotItems.length; index++) {
    const [left, right] = [shotItems[index - 1], shotItems[index]];
    const frames = transitionFramesFor(left, right, FPS, DISSOLVE_FRAMES);
    if (frames > 0) {
      transitions.push({
        id: nextId(),
        leftClipId: left.id,
        rightClipId: right.id,
        trackId: shotTrack,
        type: 'crossfade',
        durationInFrames: frames,
        presentation: 'dissolve',
        timing: 'linear',
        alignment: 0.5,
      });
    }
  }

  const items = [...labelItems, ...shotItems];
  if (options.music) {
    const musicFrames = Math.max(1, Math.floor(options.music.durationSeconds * FPS));
    const fadeOut = round3(Math.min(MUSIC_FADE_SECONDS, lengthFrames / FPS / 4));
    items.push({
      id: nextId(),
      trackId: musicTrack,
      from: 0,
      durationInFrames: Math.min(lengthFrames, musicFrames),
      label: options.music.fileName,
      mediaId: options.music.importId,
      originId: nextId(),
      sourceStart: 0,
      sourceEnd: Math.min(lengthFrames, musicFrames),
      sourceDuration: musicFrames,
      sourceFps: FPS,
      trimStart: 0,
      trimEnd: 0,
      type: 'audio',
      src: '',
      volume: STUDIO_MOVIE_MUSIC_DB,
      ...(fadeOut > 0 && { audioFadeOut: fadeOut }),
    });
  }

  return studioProjectGraph({
    id: nextId(),
    name: options.name,
    now: options.now,
    canvas: STUDIO_MOVIE_CANVAS,
    rate: { num: FPS, den: 1 },
    lengthFrames,
    tracks: [
      studioTrack(labelTrack, 'V1', 'video', 0),
      studioTrack(shotTrack, 'V2', 'video', 1),
      studioTrack(musicTrack, 'A1', 'audio', 2),
    ],
    items,
    transitions,
    keyframes,
  });
};
