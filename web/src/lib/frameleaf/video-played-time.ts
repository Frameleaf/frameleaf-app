/**
 * A video is read from its original, but an edited one plays a trimmed or sped-up file (FL-2192). This maps the
 * original's times to that file's, as the renderer lays it out (`getSpeedIntervals` in media.service).
 */
import {
  AssetEditAction,
  VideoTrimMode,
  type AssetEditActionItemDto,
  type SpeedParameters,
  type TrimParameters,
  type VideoUnderstandingResponseDto,
} from '@frameleaf/sdk';

/** A part of the original that plays at one speed; the parts follow each other in the edited file. */
export type PlayedPart = { startMs: number; endMs: number; rate: number };

/** How far the file's length may be from what its edits add up to. */
const TOLERANCE_MS = 1000;

/** The parts an edited file plays. Without a trim the last one ends with the original, or has no end. */
export const playedParts = (edits: AssetEditActionItemDto[], originalMs = Infinity): PlayedPart[] => {
  const trim = edits.find(({ action }) => action === AssetEditAction.Trim)?.parameters as TrimParameters | undefined;
  const { startMs, endMs } = trim ?? { startMs: 0, endMs: originalMs };
  const speeds = edits
    .filter(({ action }) => action === AssetEditAction.Speed)
    .map(({ parameters }) => parameters as SpeedParameters);
  const isRange = (speed: SpeedParameters) => speed.startMs !== undefined && speed.endMs !== undefined;
  const rate = speeds.find((speed) => !isRange(speed))?.rate ?? 1;

  const parts: PlayedPart[] = [];
  let cursor = startMs;
  for (const range of speeds.filter((speed) => isRange(speed)).sort((a, b) => a.startMs! - b.startMs!)) {
    const from = Math.min(endMs, Math.max(cursor, range.startMs!));
    const to = Math.min(endMs, range.endMs!);
    if (to <= from) {
      continue;
    }
    if (from > cursor) {
      parts.push({ startMs: cursor, endMs: from, rate });
    }
    parts.push({ startMs: from, endMs: to, rate: range.rate });
    cursor = to;
  }
  if (cursor < endMs) {
    parts.push({ startMs: cursor, endMs, rate });
  }
  return parts;
};

/** Whether the file may start at the keyframe before its trim: a fast trim on its own copies the video as it is. */
export const mayStartAtKeyframe = (edits: AssetEditActionItemDto[]) =>
  edits.length === 1 &&
  edits[0].action === AssetEditAction.Trim &&
  (edits[0].parameters as TrimParameters).mode === VideoTrimMode.Fast;

/** The parts as they play when the file starts at the last keyframe at or before its trim. */
export const fromKeyframe = (parts: PlayedPart[], keyframesMs: number[]): PlayedPart[] =>
  parts.map((part) => ({ ...part, startMs: keyframesMs.findLast((ms) => ms <= part.startMs) ?? 0 }));

/** Where a moment of the original plays; one that was cut away goes to the nearest moment kept. */
export const playedMs = (parts: PlayedPart[], ms: number): number => {
  let elapsed = 0;
  for (const part of parts) {
    if (ms <= part.endMs) {
      return Math.round(elapsed + Math.max(0, ms - part.startMs) / part.rate);
    }
    elapsed += (part.endMs - part.startMs) / part.rate;
  }
  return Math.round(elapsed);
};

/** Where a moment of the original plays; null when it was cut away. */
export const keptMs = (parts: PlayedPart[], ms: number): number | null =>
  parts.some(({ startMs, endMs }) => startMs <= ms && ms <= endMs) ? playedMs(parts, ms) : null;

/** Of the ways the file may be laid out, the one its real length fits; null when none does. */
export const partsForDuration = (layouts: PlayedPart[][], durationMs: number): PlayedPart[] | null => {
  const off = (parts: PlayedPart[]) => Math.abs(playedMs(parts, Infinity) - durationMs);
  const best = [...layouts].sort((a, b) => off(a) - off(b))[0];
  return best && off(best) <= TOLERANCE_MS ? best : null;
};

/** What was read in a video, at the times its edited file plays it, without what was cut away. */
export const inPlayedTime = (
  data: VideoUnderstandingResponseDto,
  parts: PlayedPart[],
): VideoUnderstandingResponseDto => {
  const from = parts[0]?.startMs ?? 0;
  const to = parts.at(-1)?.endMs ?? 0;
  const at = <T extends { startMs: number; endMs: number }>(span: T): T => ({
    ...span,
    startMs: playedMs(parts, span.startMs),
    endMs: playedMs(parts, span.endMs),
  });
  return {
    ...data,
    durationMs: playedMs(parts, data.durationMs),
    readUpToMs: data.readUpToMs === null ? null : playedMs(parts, data.readUpToMs),
    chapters: data.chapters.filter(({ startMs, endMs }) => startMs < to && endMs > from).map((item) => at(item)),
    people: data.people
      .map((person) => ({
        ...person,
        appearances: person.appearances
          .filter(({ startMs, endMs }) => startMs <= to && endMs >= from)
          .map((item) => at(item)),
      }))
      .filter(({ appearances }) => appearances.length > 0),
  };
};
