/**
 * Overnight schedule (FL-363) in plain words: the pieces of the page that are not drawing, kept apart
 * so they can be tested on their own.
 */
import type { OvernightResultsDto } from '@frameleaf/sdk';

/** The steps in the order a night runs them (the server's `OVERNIGHT_STEPS`). */
export const OVERNIGHT_STEP_IDS = ['cleanup', 'folders', 'icloud', 'fileChecks'] as const;
export type OvernightStepId = (typeof OVERNIGHT_STEP_IDS)[number];

const NOT_FINISHED: ReadonlySet<string> = new Set(['stopped', 'failed', 'unfinished']);

/**
 * How one night went: the steps that ran to the end, and the ones that did not (stopped by the stop
 * time, failed to start, or still running when the night moved on). Steps that were off or not due
 * are neither.
 */
export const nightOutcome = (results: OvernightResultsDto) => {
  const ran = OVERNIGHT_STEP_IDS.filter((id) => results[id] === 'done');
  const notFinished = OVERNIGHT_STEP_IDS.filter((id) => NOT_FINISHED.has(results[id] ?? 'off'));
  return { ran, notFinished, problem: notFinished.length > 0 };
};

/** The sentence that says the schedule back: which message, by whether it runs some days and stops. */
export const overnightWords = ({ someDays, stop }: { someDays: boolean; stop: boolean }) =>
  someDays
    ? stop
      ? 'frameleaf_overnight_words_days_stop'
      : 'frameleaf_overnight_words_days'
    : stop
      ? 'frameleaf_overnight_words_night_stop'
      : 'frameleaf_overnight_words_night';

const minutes = (time: string) => {
  const [hour, minute] = time.split(':').map(Number);
  return hour * 60 + minute;
};

/**
 * Whether the night's work starts within an hour either side of the backups. The two schedules are
 * independent, so starting together means both read the disk at once.
 */
export const startsNearBackups = (start: string, backup: string) => {
  const gap = Math.abs(minutes(start) - minutes(backup));
  return Math.min(gap, 1440 - gap) < 60;
};

/* ---- The night as a line (FL-2541). Minutes are counted from noon, so an evening sorts before the morning after it. */
export const fromNoon = (time: string) => (minutes(time) + 720) % 1440;
export const asTime = (sinceNoon: number) => {
  const total = (sinceNoon + 720 + 1440) % 1440;
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
};

export type NightWindow = { from: number; span: number };
/** 8 PM to 8 AM, or the whole day when a time falls outside that. */
export const nightWindow = (times: readonly string[]): NightWindow =>
  times.every((time) => fromNoon(time) >= 480 && fromNoon(time) <= 1200)
    ? { from: 480, span: 720 }
    : { from: 0, span: 1440 };

/** The stretches of the line that lie between two times; two when the work runs past the line's end. */
export const nightStretches = ({ from, span }: NightWindow, start: string, stop: string) => {
  const end = from + span;
  const [a, b] = [fromNoon(start), stop ? fromNoon(stop) : end];
  const parts =
    a < b
      ? [[a, b]]
      : [
          [a, end],
          [from, b],
        ];
  return parts.filter(([left, right]) => right > left).map(([left, right]) => ({ at: left, length: right - left }));
};

/** A handle moves in quarter hours, stays on the line, and never meets or passes the other one. */
export const moveHandle = (
  which: 'start' | 'stop',
  to: number,
  { from, span }: NightWindow,
  start: string,
  stop: string,
) => {
  const [a, b] = [fromNoon(start), stop ? fromNoon(stop) : Infinity];
  const inOrder = a < b;
  const low = which === 'stop' && inOrder ? a + 15 : from;
  const high = which === 'start' && inOrder && stop ? b - 15 : from + span;
  const at = Math.max(low, Math.min(high, Math.round(to / 15) * 15));
  const next = asTime(at);
  return next === (which === 'start' ? stop : start) ? undefined : next;
};

/**
 * How long a night usually takes, in minutes: the middle one of up to seven recent nights that finished. Nothing
 * when there is none, so the page never makes a length up.
 */
export const usualMinutes = (
  nights: readonly { startedAt: string; finishedAt: string; manual: boolean; results: OvernightResultsDto }[],
) => {
  const lengths = nights
    .filter((night) => !night.manual && !nightOutcome(night.results).problem)
    .slice(0, 7)
    .map((night) => (Date.parse(night.finishedAt) - Date.parse(night.startedAt)) / 60_000)
    .filter((length) => length > 0 && length < 1440)
    .sort((a, b) => a - b);
  return lengths.length > 0 ? Math.ceil(lengths[Math.floor(lengths.length / 2)]) : null;
};
