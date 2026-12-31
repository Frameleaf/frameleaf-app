/**
 * The neutral timeline (model.ts) to a Studio project graph in normal form, plus the list of what came
 * over differently or could not (FL-1541). One Studio project per timeline; the caller loops over the
 * timelines the person picked. Nests become compositions.
 *
 * Pure: media is looked up through `resolveMedia`, which the import job answers (FL-1543). A clip whose
 * media is not found keeps its place with an id that resolves to nothing, which the editor shows as
 * missing and offers to relink. Paths, user names and machine names never enter the graph: a clip's
 * label is the file name alone.
 */
import {
  StudioCanvas,
  StudioFrameRate,
  StudioGraphItem,
  fittedTransform,
  secondsToFrames,
  studioFps,
  studioGraphIds,
  studioGraphUuid,
  studioProjectGraph,
  studioTrack,
  timelineToSource,
  transitionFramesFor,
} from 'src/utils/studio-graph-build.js';
import {
  Cdl,
  Clip,
  InterchangeProject,
  Marker,
  MediaReference,
  Stack,
  Timeline,
  Track,
  seconds,
} from 'src/utils/studio-interchange/model.js';
import { detectClosedEngine } from 'src/utils/studio-interchange/readers/common.js';
import { MARKER_COLOURS, studioTransitionFor } from 'src/utils/studio-interchange/tables.js';

/** What the library holds for a clip's media, as `GET /studio/assets/{id}/media-facts` gives it. */
export type InterchangeMedia = {
  assetId: string;
  kind: 'video' | 'audio' | 'image';
  width: number;
  height: number;
  /** Exact frame rate as a float; 0 for a photo. */
  fps: number;
  /** Source frames when known; otherwise worked out from the length. */
  frameCount: number | null;
  durationSeconds: number;
  /** The file's own start timecode, in seconds. */
  startSeconds?: number;
};

export type InterchangeLossCode =
  | 'frame-rate'
  | 'media-missing'
  | 'media-shorter'
  | 'transition-unmatched'
  | 'transition-shortened'
  | 'transition-dropped'
  | 'transition-recentred'
  | 'audio-crossfade'
  | 'speed-out-of-range'
  | 'speed-ramp'
  | 'font-missing'
  | 'effect-dropped'
  | 'generator-dropped'
  | 'closed-engine'
  | 'stand-in'
  | 'marker-range'
  | 'grade-approximated';

/** FL-1565: a clip computed by a closed engine that can receive a stand-in stretch from the original movie. */
export type InterchangeStandInCandidate = {
  itemId: string | null;
  clip: string;
  what: string;
  from: number;
  durationInFrames: number;
  atSeconds: number;
  durationSeconds: number;
};

/** FL-1565: a cut-out stretch of the original movie ready to place over a closed-engine clip. */
export type InterchangeStandInPlacement = {
  candidate: InterchangeStandInCandidate;
  assetId: string;
  width: number;
  height: number;
};

/** One line of the import report and of the notes in the editor. */
export type InterchangeLoss = {
  code: InterchangeLossCode;
  /** The clip, transition or marker it is about, by the name the person knows. */
  clip: string;
  /** What it was in the other editor. */
  what: string;
  /** What it became in Studio. */
  became: string;
  /** Where on the timeline, in project frames. */
  at: number;
};

export type InterchangeMapOptions = {
  source: InterchangeProject['source'];
  /** Seeds the ids, so importing the same file twice gives the same graph. */
  seed: string;
  /** Milliseconds; the project's own timestamps. */
  now: number;
  resolveMedia: (reference: Extract<MediaReference, { kind: 'external' }>) => InterchangeMedia | null;
  /** Font families the editor can draw. */
  fonts: ReadonlySet<string>;
};

const DEFAULT_FONT = 'Inter';
const MIN_SPEED = 0.1;
const MAX_SPEED = 10;
const round3 = (value: number) => Math.round(value * 1000) / 1000;
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
/** The file name alone: no folder of the other machine reaches the graph. */
const baseName = (name: string) => name.split(/[/\\]/).at(-1)?.trim() || 'Clip';

/** Rates the engine reads exactly (protocol 3.2): whole numbers and the five n/1001 rates. */
const DROP_FRAME = [24_000, 30_000, 48_000, 60_000, 120_000];
const studioRate = (rate: StudioFrameRate): StudioFrameRate | null => {
  const fps = rate.num / rate.den;
  if (!(fps > 0) || fps > 120) {
    return null;
  }
  if (Number.isSafeInteger(fps)) {
    return { num: fps, den: 1 };
  }
  const n = DROP_FRAME.find((value) => Math.abs(value / 1001 - fps) < 1e-6);
  return n === undefined ? null : { num: n, den: 1001 };
};

type Context = {
  options: InterchangeMapOptions;
  nextId: () => string;
  fps: number;
  canvas: StudioCanvas;
  losses: InterchangeLoss[];
  compositions: unknown[];
  markers: unknown[];
  standInCandidates: InterchangeStandInCandidate[];
};

type Built = {
  tracks: ReturnType<typeof studioTrack>[];
  items: StudioGraphItem[];
  transitions: unknown[];
  lengthFrames: number;
};

const lose = (context: Context, loss: InterchangeLoss) => {
  context.losses.push(loss);
};

const markerColour = (colour: string | undefined) =>
  colour && /^#[\da-f]{6}$/i.test(colour)
    ? colour.toUpperCase()
    : (MARKER_COLOURS[colour?.toUpperCase() ?? ''] ?? '#3B82F6');

const addMarkers = (context: Context, markers: readonly Marker[] | undefined, offsetSeconds: number) => {
  for (const marker of markers ?? []) {
    const frame = secondsToFrames(offsetSeconds + seconds(marker.markedRange.startTime), context.fps);
    const name = marker.name.trim();
    context.markers.push({
      id: context.nextId(),
      frame: Math.max(0, frame),
      color: markerColour(marker.color),
      ...(name && { label: name.slice(0, 200) }),
    });
    if (seconds(marker.markedRange.duration) > 0 || marker.note) {
      lose(context, {
        code: 'marker-range',
        clip: name || 'Marker',
        what: marker.note ? 'A marker with a note' : 'A marker over a range',
        became: 'A marker at its start',
        at: frame,
      });
    }
  }
};

/** The picture move on top of the fitted picture. */
const transformOf = (context: Context, clip: Clip, width: number, height: number) => {
  const base = fittedTransform(context.canvas, width, height);
  const move = clip.frameleaf?.transform;
  if (!move) {
    return base;
  }
  const scale = move.scale ?? 1;
  return {
    x: move.x ?? 0,
    y: move.y ?? 0,
    width: base.width * scale,
    height: base.height * scale,
    rotation: (((move.rotation ?? 0) % 360) + 360) % 360,
    ...(move.opacity !== undefined && move.opacity < 1 && { opacity: clamp(move.opacity, 0, 1) }),
  };
};

const soundOf = (clip: Clip) => {
  const sound = clip.frameleaf ?? {};
  return {
    ...(sound.volumeDb !== undefined && sound.volumeDb !== 0 && { volume: clamp(sound.volumeDb, -60, 12) }),
    ...(sound.fadeInSeconds && { audioFadeIn: round3(sound.fadeInSeconds) }),
    ...(sound.fadeOutSeconds && { audioFadeOut: round3(sound.fadeOutSeconds) }),
    ...(sound.muted && { muted: true }),
  };
};

type StudioGeneratorKind = 'bars-and-tone' | 'gradient' | 'countdown' | 'slug';

const classifyStudioGenerator = (
  reference: Extract<MediaReference, { kind: 'generator' }>,
): StudioGeneratorKind | null => {
  if (
    reference.generator &&
    (['bars-and-tone', 'gradient', 'countdown', 'slug'] as const).includes(reference.generator as StudioGeneratorKind)
  ) {
    return reference.generator as StudioGeneratorKind;
  }
  const name = reference.name.toLowerCase();
  if (/bars|smpte|color\s*bars|colour\s*bars|tone/.test(name)) {
    return 'bars-and-tone';
  }
  if (/countdown|leader/.test(name)) {
    return 'countdown';
  }
  if (/gradient|ramp/.test(name)) {
    return 'gradient';
  }
  if (reference.generator === 'solid' || /\b(slug|black|matte)\b/.test(name)) {
    return 'slug';
  }
  return null;
};

const generatorItem = (
  context: Context,
  clip: Clip,
  kind: StudioGeneratorKind,
  base: { id: string; trackId: string; from: number; durationInFrames: number },
): StudioGraphItem => ({
  ...base,
  type: 'shape',
  shapeType: 'rectangle',
  generator: kind,
  label: clip.name || kind,
  fillColor: kind === 'gradient' ? '#3b82f6' : kind === 'countdown' ? '#333333' : '#000000',
  fillType: kind === 'gradient' ? 'linear' : 'solid',
  ...(kind === 'gradient' && {
    gradientStartColor: '#3b82f6',
    gradientEndColor: '#8b5cf6',
    gradientAngle: 0,
  }),
  strokeEnabled: false,
  transform: {
    x: 0,
    y: 0,
    width: context.canvas.width,
    height: context.canvas.height,
    rotation: 0,
    opacity: 1,
    aspectRatioLocked: true,
  },
});

const titleItem = (
  context: Context,
  clip: Clip,
  base: { id: string; trackId: string; from: number; durationInFrames: number },
) => {
  const title = clip.frameleaf?.title ?? { text: clip.name };
  let font = title.font?.trim() || DEFAULT_FONT;
  if (!context.options.fonts.has(font)) {
    lose(context, {
      code: 'font-missing',
      clip: clip.name,
      what: `Set in ${font}`,
      became: `Set in ${DEFAULT_FONT} until you choose another font`,
      at: base.from,
    });
    font = DEFAULT_FONT;
  }
  for (const effect of clip.frameleaf?.effects ?? []) {
    lose(context, {
      code: 'effect-dropped',
      clip: clip.name,
      what: effect.fromPlugin ? `${effect.name}, from a plug-in` : effect.name,
      became: 'The clip comes over without it',
      at: base.from,
    });
  }
  const text = title.text.trim() || clip.name;
  return {
    ...base,
    type: 'text',
    label: text.slice(0, 64),
    text,
    color: title.color && /^#[\da-f]{6}$/i.test(title.color) ? title.color : '#FFFFFF',
    fontFamily: font,
    fontSize: title.size ?? Math.round(context.canvas.height * 0.085),
    textAlign: title.align ?? 'center',
    ...(clip.frameleaf?.transform && {
      transform: transformOf(context, clip, context.canvas.width, context.canvas.height),
    }),
  } satisfies StudioGraphItem;
};

const mean = (values: readonly number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;

/**
 * A grade as Studio effects (FL-1547): a LUT is exact; an ASC CDL comes over as the colour wheels'
 * gain, offset, gamma and saturation, the nearest Studio has until it grades with CDL itself (FL-1559).
 */
const gradeEffects = (context: Context, clip: Clip, label: string, from: number) => {
  const grade = clip.frameleaf?.grade;
  const effects: unknown[] = [];
  if (grade?.cdl) {
    const cdl: Cdl = grade.cdl;
    const power = mean(cdl.power);
    effects.push({
      id: context.nextId(),
      effect: {
        type: 'gpu-effect',
        gpuEffectType: 'gpu-color-wheels',
        params: {
          gain: round3(clamp(mean(cdl.slope), 0, 16)),
          offset: round3(clamp(mean(cdl.offset), -2, 2)),
          gamma: round3(clamp(power > 0 ? 1 / power : 1, 0, 4)),
          saturation: Math.round(clamp((cdl.saturation - 1) * 100, -100, 100)),
        },
      },
      enabled: true,
    });
    lose(context, {
      code: 'grade-approximated',
      clip: label,
      what: 'An ASC CDL grade',
      became: 'The nearest colour wheels grade',
      at: from,
    });
  }
  if (grade?.lut) {
    effects.push({
      id: context.nextId(),
      effect: {
        type: 'gpu-effect',
        gpuEffectType: 'gpu-lut',
        params: { intensity: 1, lutName: grade.lut.name, lutSize: String(grade.lut.size), lutData: grade.lut.data },
      },
      enabled: true,
    });
  }
  return effects;
};

/** A clip with media: video, sound or a still. */
const mediaItem = (
  context: Context,
  clip: Clip,
  track: Track,
  base: { id: string; trackId: string; from: number; durationInFrames: number },
): StudioGraphItem => {
  const reference = clip.mediaReference as Exclude<MediaReference, { kind: 'generator' }>;
  const media = reference.kind === 'external' ? context.options.resolveMedia(reference) : null;
  const facts = reference.kind === 'external' ? reference.facts : undefined;
  const label = baseName(reference.name || clip.name);
  const kind = media?.kind ?? facts?.kind ?? (track.kind === 'audio' ? 'audio' : 'video');
  const type = track.kind === 'audio' ? 'audio' : kind === 'image' ? 'image' : 'video';
  const missingKey = reference.kind === 'external' ? reference.key : `${reference.name}:${clip.name}`;
  const mediaId = media?.assetId ?? studioGraphUuid(`${context.options.seed}:missing:${missingKey}`);
  if (!media) {
    lose(context, {
      code: 'media-missing',
      clip: label,
      what: 'A clip whose file is not in your library',
      became: 'A placeholder that keeps its place; choose the file to put it back',
      at: base.from,
    });
  }
  for (const effect of clip.frameleaf?.effects ?? []) {
    lose(context, {
      code: 'effect-dropped',
      clip: label,
      what: effect.fromPlugin ? `${effect.name}, from a plug-in` : effect.name,
      became: 'The clip comes over without it',
      at: base.from,
    });
  }
  const effects = track.kind === 'audio' ? [] : gradeEffects(context, clip, label, base.from);
  const common = {
    ...base,
    label,
    mediaId,
    originId: context.nextId(),
    ...(effects.length > 0 && { effects }),
  };
  const width = media?.width || facts?.width || context.canvas.width;
  const height = media?.height || facts?.height || context.canvas.height;

  if (type === 'image') {
    return {
      ...common,
      type,
      src: '',
      sourceStart: 0,
      sourceEnd: base.durationInFrames,
      sourceDuration: base.durationInFrames,
      sourceFps: context.fps,
      trimStart: 0,
      trimEnd: 0,
      sourceWidth: width,
      sourceHeight: height,
      transform: transformOf(context, clip, width, height),
    };
  }

  // Speed: steady only. A ramp comes over at its average speed until Studio draws curves (FL-1560).
  let speed = clip.frameleaf?.speed ?? 1;
  const isReversed = speed < 0;
  speed = Math.abs(speed) || 1;
  if (speed < MIN_SPEED || speed > MAX_SPEED) {
    lose(context, {
      code: 'speed-out-of-range',
      clip: label,
      what: `Played at ${round3(speed * 100)} %`,
      became: `Played at ${round3(clamp(speed, MIN_SPEED, MAX_SPEED) * 100)} %, the nearest Studio allows`,
      at: base.from,
    });
    speed = clamp(speed, MIN_SPEED, MAX_SPEED);
  }
  if (clip.frameleaf?.speedRamp) {
    lose(context, {
      code: 'speed-ramp',
      clip: label,
      what: 'Speed that changes over the clip',
      became: 'One steady speed for the whole clip',
      at: base.from,
    });
  }
  const sourceFps = round3(media?.fps || clip.sourceRange.startTime.rate || context.fps);
  const known = media
    ? (media.frameCount ?? Math.floor(media.durationSeconds * sourceFps))
    : reference.kind === 'external' && reference.availableRange
      ? Math.floor(seconds(reference.availableRange.duration) * sourceFps)
      : 0;
  const span = Math.max(1, Math.round(timelineToSource(base.durationInFrames, context.fps, sourceFps) * speed));
  let startSeconds = seconds(clip.sourceRange.startTime);
  // a list written without the file's timecode (one Frameleaf sent out) counts from its first frame, below its start
  if (reference.kind === 'external' && reference.sourceIsTimecode && startSeconds >= (media?.startSeconds ?? 0)) {
    startSeconds -= media?.startSeconds ?? 0;
  }
  let sourceStart = Math.max(0, Math.round(startSeconds * sourceFps));
  // A placeholder is as long as it needs to be; a found file may be a little shorter than the original.
  const sourceDuration = media ? Math.max(1, known) : Math.max(known, sourceStart + span);
  if (sourceStart + span > sourceDuration) {
    lose(context, {
      code: 'media-shorter',
      clip: label,
      what: 'A clip that uses more of the file than your library’s copy has',
      became: 'The clip uses the end of the copy it found',
      at: base.from,
    });
    sourceStart = Math.max(0, sourceDuration - span);
  }
  const sourceEnd = Math.min(sourceDuration, sourceStart + span);
  return {
    ...common,
    type,
    src: '',
    sourceStart,
    sourceEnd,
    sourceDuration,
    sourceFps,
    trimStart: 0,
    trimEnd: 0,
    ...(speed !== 1 && { speed: round3(speed) }),
    ...(isReversed && { isReversed: true }),
    ...(type === 'video' && {
      sourceWidth: width,
      sourceHeight: height,
      transform: transformOf(context, clip, width, height),
    }),
    ...soundOf(clip),
  };
};

/** FL-1617: A one-sided transition at a clip's edge with nothing beside it (blends against transparency). */
const edgeTransition = (
  context: Context,
  track: Track,
  pending: { name: string; inSeconds: number; outSeconds: number } | null,
  side: 'in' | 'out',
  clip: StudioGraphItem | null,
  at: number,
): unknown[] => {
  if (!pending || !clip) {
    return [];
  }
  const total = pending.inSeconds + pending.outSeconds;
  const requested = secondsToFrames(total, context.fps);
  if (requested < 1) {
    return [];
  }
  if (track.kind === 'audio') {
    if (side === 'in') {
      clip.audioFadeIn = round3(total);
    } else {
      clip.audioFadeOut = round3(total);
    }
    return [];
  }
  const maxFrames = clip.durationInFrames - 1;
  if (maxFrames < 1) {
    lose(context, {
      code: 'transition-dropped',
      clip: String(clip.label),
      what: `${pending.name} at the edge of a clip too short to blend`,
      became: 'A cut',
      at,
    });
    return [];
  }
  let presentation = studioTransitionFor(context.options.source, pending.name);
  if (!presentation) {
    lose(context, {
      code: 'transition-unmatched',
      clip: String(clip.label),
      what: pending.name,
      became: 'A cross dissolve of the same length',
      at,
    });
    presentation = 'dissolve';
  }
  const frames = Math.min(requested, maxFrames);
  if (frames < requested) {
    lose(context, {
      code: 'transition-shortened',
      clip: String(clip.label),
      what: `${pending.name}, ${requested} frames`,
      became: `${frames} frames, as long as the clip allows`,
      at,
    });
  }
  return [
    {
      id: context.nextId(),
      type: 'crossfade',
      ...(side === 'out' ? { leftClipId: clip.id } : { rightClipId: clip.id }),
      trackId: clip.trackId,
      durationInFrames: frames,
      presentation,
      timing: 'linear',
      alignment: side === 'out' ? 1 : 0,
    },
  ];
};

/** The tracks of a timeline or a nest, Studio's way up: video top first, then sound. */
const buildTracks = (context: Context, tracks: readonly Track[], offsetSeconds: number): Built => {
  const video = tracks.filter((track) => track.kind === 'video').toReversed();
  const audio = tracks.filter((track) => track.kind === 'audio');
  const studioTracks: Built['tracks'] = [];
  const soundTracks: Built['tracks'] = [];
  const items: StudioGraphItem[] = [];
  const transitions: unknown[] = [];
  let lengthFrames = 0;

  const ordered = [
    ...video.map((track, index) => ({ track, name: track.name || `V${index + 1}` })),
    ...audio.map((track, index) => ({ track, name: track.name || `A${index + 1}` })),
  ];
  for (const { track, name } of ordered) {
    const trackId = context.nextId();
    const studio = studioTrack(trackId, name, track.kind, 0);
    if (track.muted) {
      studio.muted = true;
    }
    studioTracks.push(studio);
    let soundTrackId: string | null = null;
    let position = 0;
    let previous: StudioGraphItem | null = null;
    let pending: { name: string; inSeconds: number; outSeconds: number } | null = null;

    for (const child of track.children) {
      if (child.type === 'transition') {
        pending = { name: child.name, inSeconds: seconds(child.inOffset), outSeconds: seconds(child.outOffset) };
        continue;
      }
      const length = child.type === 'stack' && !child.sourceRange ? null : seconds(child.sourceRange!.duration);
      if (child.type === 'gap') {
        transitions.push(
          ...edgeTransition(context, track, pending, 'out', previous, secondsToFrames(position, context.fps)),
        );
        position += length ?? 0;
        previous = null;
        pending = null;
        continue;
      }
      const from = secondsToFrames(position, context.fps);
      let placed: StudioGraphItem | null = null;
      let advance = length ?? 0;

      if (child.type === 'stack') {
        const nest = nestItem(context, child, trackId, from, offsetSeconds + position);
        if (nest?.sound && track.kind === 'audio') {
          // the sound of a nest on a sound track: no picture, and nothing to link it to
          const { linkedGroupId: _, ...sound } = nest.sound;
          placed = { ...sound, trackId } as StudioGraphItem;
          advance = nest.item.durationInFrames / context.fps;
          items.push(placed);
        } else if (nest) {
          placed = nest.item;
          advance = nest.item.durationInFrames / context.fps;
          items.push(nest.item);
          if (nest.sound) {
            if (!soundTrackId) {
              soundTrackId = context.nextId();
              soundTracks.push(studioTrack(soundTrackId, `${name} sound`, 'audio', 0));
            }
            items.push({ ...nest.sound, trackId: soundTrackId });
          }
        }
      } else {
        const durationInFrames = Math.max(1, secondsToFrames(position + advance, context.fps) - from);
        const base = { id: context.nextId(), trackId, from, durationInFrames };
        const reference = child.mediaReference;
        if (reference.kind === 'generator' && reference.generator === 'title') {
          placed = titleItem(context, child, base);
        } else if (reference.kind === 'generator') {
          const studioGenerator = classifyStudioGenerator(reference);
          if (studioGenerator) {
            placed = generatorItem(context, child, studioGenerator, base);
          } else {
            const closedEngine =
              child.frameleaf?.closedEngine ??
              detectClosedEngine({ name: child.name, generator: reference.name, effects: child.frameleaf?.effects });
            if (track.kind === 'video' && closedEngine) {
              context.standInCandidates.push({
                itemId: null,
                clip: baseName(child.name || reference.name),
                what: closedEngine,
                from,
                durationInFrames,
                atSeconds: round3(from / context.fps),
                durationSeconds: round3(durationInFrames / context.fps),
              });
            }
            lose(context, {
              code: 'generator-dropped',
              clip: child.name,
              what: `${reference.name}, drawn by the other editor`,
              became: 'Left out; the space is kept',
              at: from,
            });
          }
        } else {
          placed = mediaItem(context, child, track, base);
          if (track.kind === 'video') {
            const closedEngine =
              child.frameleaf?.closedEngine ??
              detectClosedEngine({
                name: child.name,
                key: reference.kind === 'external' ? reference.key : undefined,
                effects: child.frameleaf?.effects,
              });
            if (closedEngine) {
              context.standInCandidates.push({
                itemId: placed.id,
                clip: String(placed.label ?? baseName(child.name)),
                what: closedEngine,
                from,
                durationInFrames,
                atSeconds: round3(from / context.fps),
                durationSeconds: round3(durationInFrames / context.fps),
              });
            }
          }
        }
        if (placed) {
          items.push(placed);
        }
        addMarkers(context, child.markers, offsetSeconds + position - seconds(child.sourceRange.startTime));
      }

      if (placed && previous && pending && previous.from + previous.durationInFrames === placed.from) {
        transitions.push(...transitionBetween(context, track, previous, placed, pending));
      } else if (pending) {
        if (placed) {
          transitions.push(...edgeTransition(context, track, pending, 'in', placed, from));
        } else if (previous) {
          transitions.push(...edgeTransition(context, track, pending, 'out', previous, from));
        }
      }
      pending = null;
      previous = placed;
      position += advance;
      if (placed) {
        lengthFrames = Math.max(lengthFrames, placed.from + placed.durationInFrames);
      }
    }
    transitions.push(
      ...edgeTransition(context, track, pending, 'out', previous, secondsToFrames(position, context.fps)),
    );
  }

  const allTracks = [...studioTracks, ...soundTracks];
  for (const [order, track] of allTracks.entries()) {
    track.order = order;
  }
  return { tracks: allTracks, items, transitions, lengthFrames };
};

/** A transition, or for sound a fade out and a fade in of the same length. */
const transitionBetween = (
  context: Context,
  track: Track,
  left: StudioGraphItem,
  right: StudioGraphItem,
  transition: { name: string; inSeconds: number; outSeconds: number },
): unknown[] => {
  const total = transition.inSeconds + transition.outSeconds;
  const requested = secondsToFrames(total, context.fps);
  const label = `${String(left.label)} → ${String(right.label)}`;
  if (requested < 2) {
    return [];
  }
  if (track.kind === 'audio') {
    left.audioFadeOut = round3(total);
    right.audioFadeIn = round3(total);
    lose(context, {
      code: 'audio-crossfade',
      clip: label,
      what: 'A crossfade between sound clips',
      became: 'A fade out and a fade in of the same length',
      at: right.from,
    });
    return [];
  }
  const alignment = total > 0 ? transition.inSeconds / total : 0.5;
  if (Math.abs(alignment - 0.5) > 0.1) {
    lose(context, {
      code: 'transition-recentred',
      clip: label,
      what: `${transition.name} placed off the cut`,
      became: 'Centred on the cut',
      at: right.from,
    });
  }
  let presentation = studioTransitionFor(context.options.source, transition.name);
  if (!presentation) {
    lose(context, {
      code: 'transition-unmatched',
      clip: label,
      what: transition.name,
      became: 'A cross dissolve of the same length',
      at: right.from,
    });
    presentation = 'dissolve';
  }
  const frames = transitionFramesFor(left, right, context.fps, requested);
  if (frames === 0) {
    lose(context, {
      code: 'transition-dropped',
      clip: label,
      what: transition.name,
      became: 'A cut: the clips have no spare frames to blend',
      at: right.from,
    });
    return [];
  }
  if (frames < requested) {
    lose(context, {
      code: 'transition-shortened',
      clip: label,
      what: `${transition.name}, ${requested} frames`,
      became: `${frames} frames, as long as the clips' spare frames allow`,
      at: right.from,
    });
  }
  return [
    {
      id: context.nextId(),
      type: 'crossfade',
      leftClipId: left.id,
      rightClipId: right.id,
      trackId: left.trackId,
      durationInFrames: frames,
      presentation,
      timing: 'linear',
      alignment: 0.5,
    },
  ];
};

/** A nest as a composition (protocol 14.2.1) and the clip that shows it, with its sound clip when it has sound. */
const nestItem = (context: Context, stack: Stack, trackId: string, from: number, offsetSeconds: number) => {
  const lossesBefore = context.losses.length;
  const inner = buildTracks(
    context,
    stack.tracks,
    offsetSeconds - (stack.sourceRange ? seconds(stack.sourceRange.startTime) : 0),
  );
  if (inner.lengthFrames < 1) {
    return null;
  }
  const compositionId = context.nextId();
  const tracks = inner.tracks.map((track) => ({
    ...track,
    items: inner.items.filter((item) => item.trackId === track.id),
  }));
  context.compositions.push({
    id: compositionId,
    name: stack.name || 'Nest',
    editorKind: 'sequence',
    items: inner.items,
    tracks,
    ...(inner.transitions.length > 0 && { transitions: inner.transitions }),
    fps: context.fps,
    width: context.canvas.width,
    height: context.canvas.height,
    durationInFrames: inner.lengthFrames,
  });
  const sourceStart = stack.sourceRange
    ? clamp(secondsToFrames(seconds(stack.sourceRange.startTime), context.fps), 0, inner.lengthFrames - 1)
    : 0;
  const used = stack.sourceRange
    ? secondsToFrames(seconds(stack.sourceRange.duration), context.fps)
    : inner.lengthFrames;
  const durationInFrames = Math.max(1, Math.min(used, inner.lengthFrames - sourceStart));
  // Losses inside the nest were counted from its own start; the notes need the main timeline's frame.
  for (const loss of context.losses.slice(lossesBefore)) {
    loss.at = clamp(from + loss.at - sourceStart, from, from + durationInFrames - 1);
  }
  const window = {
    from,
    durationInFrames,
    label: stack.name || 'Nest',
    compositionId,
    sourceStart,
    sourceEnd: sourceStart + durationInFrames,
    sourceDuration: inner.lengthFrames,
    sourceFps: context.fps,
    trimStart: 0,
    trimEnd: 0,
  };
  const hasSound = stack.tracks.some((track) => track.kind === 'audio');
  const linkedGroupId = hasSound ? context.nextId() : undefined;
  const item: StudioGraphItem = {
    id: context.nextId(),
    trackId,
    type: 'composition',
    ...window,
    ...(linkedGroupId && { linkedGroupId }),
    compositionWidth: context.canvas.width,
    compositionHeight: context.canvas.height,
    transform: fittedTransform(context.canvas, context.canvas.width, context.canvas.height),
  };
  addMarkers(context, stack.markers, offsetSeconds);
  const sound: StudioGraphItem | null = linkedGroupId
    ? { id: context.nextId(), trackId: '', type: 'audio', ...window, linkedGroupId, src: '' }
    : null;
  return { item, sound };
};

/** 29.97 and 59.94, the rates drop-frame timecode exists for. */
const isDropFrameRate = (rate: StudioFrameRate) => rate.den === 1001 && (rate.num === 30_000 || rate.num === 60_000);

/**
 * The sequence's timecode (FL-1560, protocol 14.3.7): its start in project frames, within a day, and
 * drop-frame labels where the rate has them. Nothing when it starts at zero without drop-frame.
 */
const sequenceTimecode = (timeline: Timeline, rate: StudioFrameRate) => {
  const start = timeline.startTimecode;
  if (!start || !Number.isFinite(start.seconds)) {
    return null;
  }
  const nominal = Math.round(rate.num / rate.den);
  const dropFrame = start.dropFrame === true && isDropFrameRate(rate);
  const day = nominal * 86_400 - (dropFrame ? (nominal / 15) * (1440 - 144) : 0);
  const startFrame = ((Math.round((start.seconds * rate.num) / rate.den) % day) + day) % day;
  return startFrame > 0 || dropFrame ? { startFrame, ...(dropFrame && { dropFrame: true }) } : null;
};

/** One timeline as a Studio project, and what changed on the way. */
export const mapInterchangeTimeline = (timeline: Timeline, options: InterchangeMapOptions) => {
  const losses: InterchangeLoss[] = [];
  let rate = studioRate(timeline.rate);
  if (!rate) {
    const nearest = clamp(Math.round(timeline.rate.num / timeline.rate.den) || 30, 1, 120);
    losses.push({
      code: 'frame-rate',
      clip: timeline.name,
      what: `${round3(timeline.rate.num / timeline.rate.den)} frames a second`,
      became: `${nearest} frames a second`,
      at: 0,
    });
    rate = { num: nearest, den: 1 };
  }
  const context: Context = {
    options,
    nextId: studioGraphIds(options.seed),
    fps: studioFps(rate),
    canvas: {
      width: Math.max(1, Math.round(timeline.canvas.width)),
      height: Math.max(1, Math.round(timeline.canvas.height)),
    },
    losses,
    compositions: [],
    markers: [],
    standInCandidates: [],
  };
  const built = buildTracks(context, timeline.tracks, 0);
  addMarkers(context, timeline.markers, 0);
  const graph = studioProjectGraph({
    id: context.nextId(),
    name: timeline.name.trim() || 'Imported project',
    now: options.now,
    canvas: context.canvas,
    rate,
    lengthFrames: Math.max(1, built.lengthFrames),
    tracks: built.tracks,
    items: built.items,
    markers: context.markers.toSorted((a, b) => (a as { frame: number }).frame - (b as { frame: number }).frame),
    transitions: built.transitions,
    compositions: context.compositions,
    timecode: sequenceTimecode(timeline, rate),
  });
  return {
    graph,
    losses: losses.toSorted((a, b) => a.at - b.at),
    standInCandidates: context.standInCandidates,
  };
};

/**
 * FL-1565: place cut-out movie stand-ins on a top video track over each closed-engine clip,
 * switching off the original clip underneath (opacity 0, muted) and updating the import notes.
 */
export const applyStandInsToGraph = (
  graph: ReturnType<typeof studioProjectGraph>,
  losses: readonly InterchangeLoss[],
  placements: readonly InterchangeStandInPlacement[],
  seed: string,
): { graph: ReturnType<typeof studioProjectGraph>; losses: InterchangeLoss[] } => {
  if (placements.length === 0) {
    return { graph, losses: [...losses] };
  }
  const nextId = studioGraphIds(`${seed}:stand-ins`);
  const standInTrackId = nextId();
  const fps = graph.metadata.fps;
  const canvas = { width: graph.metadata.width, height: graph.metadata.height };

  const tracks = [
    studioTrack(standInTrackId, 'Stand-ins', 'video', 0),
    ...graph.timeline.tracks.map((track) => ({ ...track, order: track.order + 1 })),
  ];

  const switchedOffIds = new Set(placements.map((p) => p.candidate.itemId).filter((id): id is string => Boolean(id)));
  const items: StudioGraphItem[] = graph.timeline.items.map((item) => {
    if (!switchedOffIds.has(item.id)) {
      return item;
    }
    const existingTransform =
      (item.transform as Record<string, unknown> | undefined) ?? fittedTransform(canvas, canvas.width, canvas.height);
    return {
      ...item,
      muted: true,
      transform: { ...existingTransform, opacity: 0 },
    };
  });

  const replacedKeys = new Set<string>();
  const standInLosses: InterchangeLoss[] = [];

  for (const { candidate, assetId, width, height } of placements) {
    const durationInFrames = Math.max(1, candidate.durationInFrames);
    items.push({
      id: nextId(),
      trackId: standInTrackId,
      from: candidate.from,
      durationInFrames,
      type: 'video',
      label: candidate.clip,
      mediaId: assetId,
      originId: nextId(),
      src: '',
      sourceStart: 0,
      sourceEnd: durationInFrames,
      sourceDuration: durationInFrames,
      sourceFps: fps,
      trimStart: 0,
      trimEnd: 0,
      sourceWidth: width || canvas.width,
      sourceHeight: height || canvas.height,
      transform: fittedTransform(canvas, width || canvas.width, height || canvas.height),
    });
    replacedKeys.add(`${candidate.clip}:${candidate.from}`);
    standInLosses.push({
      code: 'stand-in',
      clip: candidate.clip,
      what: candidate.what,
      became: 'The matching part of your movie stands in for it; the original clip is underneath, switched off.',
      at: candidate.from,
    });
  }

  const nextLosses = [
    ...losses.filter((loss) => {
      const key = `${loss.clip}:${loss.at}`;
      if (!replacedKeys.has(key)) {
        return true;
      }
      return (
        loss.code !== 'effect-dropped' &&
        loss.code !== 'generator-dropped' &&
        loss.code !== 'closed-engine' &&
        loss.code !== 'media-missing'
      );
    }),
    ...standInLosses,
  ].toSorted((a, b) => a.at - b.at);

  return {
    graph: {
      ...graph,
      timeline: {
        ...graph.timeline,
        tracks,
        items,
      },
    },
    losses: nextLosses,
  };
};
