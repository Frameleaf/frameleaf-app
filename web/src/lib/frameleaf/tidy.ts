/**
 * Tidy (FL-971 Rewind, FL-975 cleanup queues, FL-992 clutter lanes; approved mock `src/Tidy.jsx` and
 * `src/tidy-data.mjs`, 2026-12-10). Nothing here deletes: "Move to trash" keeps items 30 days and nothing is
 * removed from a phone. The Rewind rules are the mock's `rewindDecide`, `rewindStep`, `rewindUndo` and
 * `rewindSummary`, over the server's list.
 */
import {
  mdiBlur,
  mdiCellphoneScreenshot,
  mdiContentCopy,
  mdiEmoticonLolOutline,
  mdiImageMultipleOutline,
  mdiReceiptTextOutline,
  mdiVideoOutline,
} from '@mdi/js';
import type { Translations } from 'svelte-i18n';

/** The clutter lanes (FL-992) and the queues that open as lanes (FL-975), as the server names them. */
export const TIDY_LANES = ['screenshots', 'documents', 'memes', 'blurry', 'videos', 'bursts'] as const;
export type TidyLaneId = (typeof TIDY_LANES)[number];
export const isTidyLane = (value: string | undefined | null): value is TidyLaneId =>
  !!value && (TIDY_LANES as readonly string[]).includes(value);

/** The hub's "Make room" cards, in the mock's order. Duplicates opens the existing duplicate review. */
export const TIDY_QUEUES = ['duplicates', 'videos', 'blurry', 'screenshots', 'documents', 'memes', 'bursts'] as const;
export type TidyQueueId = (typeof TIDY_QUEUES)[number];

export const TIDY_ICONS: Record<TidyQueueId, string> = {
  duplicates: mdiContentCopy,
  screenshots: mdiCellphoneScreenshot,
  documents: mdiReceiptTextOutline,
  memes: mdiEmoticonLolOutline,
  blurry: mdiBlur,
  videos: mdiVideoOutline,
  bursts: mdiImageMultipleOutline,
};

export const pileName = (id: TidyQueueId) => `tidy_pile_${id}` as Translations;
export const pileWhat = (id: TidyQueueId) => `tidy_pile_${id}_what` as Translations;
/** "46 screenshots", "52 photos": the word each pile counts in, with `{count}`. */
export const pileNoun = (id: TidyLaneId) => `tidy_pile_${id}_count` as Translations;
export const pileLoading = (id: TidyLaneId) => `tidy_pile_${id}_loading` as Translations;
export const pileFailed = (id: TidyLaneId) => `tidy_pile_${id}_failed` as Translations;
export const pileEmpty = (id: TidyLaneId) => `tidy_pile_${id}_empty` as Translations;

/** Why a photo is in a lane, as the server says it. Videos show length and size instead. */
const REASONS: Record<string, Translations> = {
  screenshot: 'tidy_reason_screenshot',
  document: 'tidy_reason_document',
  meme: 'tidy_reason_meme',
  chat: 'tidy_reason_chat',
  download: 'tidy_reason_download',
  'out-of-focus': 'tidy_reason_out_of_focus',
  soft: 'tidy_reason_out_of_focus',
  motion: 'tidy_reason_motion_blur',
  'motion-blur': 'tidy_reason_motion_blur',
  burst: 'tidy_reason_burst',
};
export const reasonKey = (reason: string): Translations | undefined => REASONS[reason];

/** How many ids one trash, restore or Rewind decision takes. */
export const TIDY_BATCH = 1000;
export const batches = <T>(items: T[], size = TIDY_BATCH): T[][] =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, index) => items.slice(index * size, (index + 1) * size));

/** The person's own date today, YYYY-MM-DD, as the server's `date` wants it. */
export const localDate = (now = new Date()) =>
  [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-');

/** Size in plain words: MB under a gigabyte, GB with one decimal above (the mock's `sizeLabel`). */
export const sizeLabel = (bytes: number, locale?: string) => {
  const megabytes = bytes / 1_000_000;
  if (megabytes < 1000) {
    const whole = bytes <= 0 ? 0 : Math.max(1, Math.round(megabytes));
    return `${whole.toLocaleString(locale)} MB`;
  }
  return `${(megabytes / 1000).toLocaleString(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} GB`;
};

/** Burst frames numbered by run, in the order the runs first appear ("Run 1", "Run 2"). */
export const burstRuns = (items: { id: string; stackId: string | null }[]) => {
  const runs = new Map<string, number>();
  const byItem = new Map<string, number>();
  for (const item of items) {
    const key = item.stackId ?? item.id;
    if (!runs.has(key)) {
      runs.set(key, runs.size + 1);
    }
    byItem.set(item.id, runs.get(key)!);
  }
  return byItem;
};

// ---------------------------------------------------------------- Rewind decisions

export const REWIND_DECISIONS = ['keep', 'favourite', 'trash'] as const;
export type RewindDecision = (typeof REWIND_DECISIONS)[number];
export const isRewindDecision = (value: unknown): value is RewindDecision =>
  (REWIND_DECISIONS as readonly unknown[]).includes(value);

/** `log` is the order decisions were made in, for Undo. */
export type RewindRun = {
  index: number;
  decided: Record<string, RewindDecision>;
  log: string[];
  finished: boolean;
};

type Item = { id: string };

/** A fresh run: nothing decided, on the first photo. */
export const rewindStart = (index = 0): RewindRun => ({ index, decided: {}, log: [], finished: false });

/**
 * Where a run picks up from the server's list: what was decided today stays decided (in list order, so Z can
 * undo it), on the first photo not decided yet; finished when every photo was.
 */
export const rewindResume = (items: (Item & { decision?: string | null })[]): RewindRun => {
  const decided: Record<string, RewindDecision> = {};
  const log: string[] = [];
  for (const item of items) {
    if (isRewindDecision(item.decision)) {
      decided[item.id] = item.decision;
      log.push(item.id);
    }
  }
  const next = items.findIndex((item) => !Object.hasOwn(decided, item.id));
  return next === -1
    ? { index: 0, decided, log, finished: items.length > 0 }
    : { index: next, decided, log, finished: false };
};

/**
 * Decide on the current photo and move to the next undecided one; skipped photos come round again at the end.
 * Deciding the last undecided photo finishes the run.
 */
export const rewindDecide = (run: RewindRun, decision: RewindDecision, items: Item[]): RewindRun => {
  if (run.finished || !isRewindDecision(decision)) {
    return run;
  }
  const item = items[run.index];
  if (!item) {
    return run;
  }
  const decided = { ...run.decided, [item.id]: decision };
  const log = [...run.log.filter((id) => id !== item.id), item.id];
  const order = [...items.keys()];
  const next = [...order.slice(run.index + 1), ...order.slice(0, run.index)].find(
    (i) => !Object.hasOwn(decided, items[i].id),
  );
  return next === undefined
    ? { index: run.index, decided, log, finished: true }
    : { index: next, decided, log, finished: false };
};

/** Arrow keys: step without deciding, stopping at either end. */
export const rewindStep = (run: RewindRun, step: number, items: Item[]): RewindRun => {
  if (run.finished) {
    return run;
  }
  const index = Math.min(items.length - 1, Math.max(0, run.index + step));
  return { ...run, index };
};

/** Undo the latest decision and go back to that photo. */
export const rewindUndo = (run: RewindRun, items: Item[]): RewindRun => {
  const last = run.log.at(-1);
  if (!last) {
    return run;
  }
  const decided = { ...run.decided };
  delete decided[last];
  return {
    index: Math.max(
      0,
      items.findIndex((item) => item.id === last),
    ),
    decided,
    log: run.log.slice(0, -1),
    finished: false,
  };
};

/** Counts for the done screen and the progress line. */
export const rewindSummary = (run: RewindRun, items: (Item & { bytes?: number })[]) => {
  const count = (decision: RewindDecision) => items.filter((item) => run.decided[item.id] === decision).length;
  const trashed = items.filter((item) => run.decided[item.id] === 'trash');
  const done = items.filter((item) => run.decided[item.id]).length;
  return {
    total: items.length,
    done,
    keep: count('keep'),
    favourite: count('favourite'),
    trash: trashed.length,
    bytes: trashed.reduce((sum, item) => sum + (item.bytes ?? 0), 0),
    left: items.length - done,
  };
};

/** Per-year progress for the year strip, newest year first as the list is. */
export const rewindByYear = <T extends Item & { year: number }>(run: RewindRun, items: T[]) => {
  const years = [...new Set(items.map((item) => item.year))];
  return years.map((year) => {
    const group = items.filter((item) => item.year === year);
    return {
      year,
      count: group.length,
      done: group.filter((item) => run.decided[item.id]).length,
      first: items.findIndex((item) => item.year === year),
      cover: group[0],
      current: items[run.index]?.year === year,
    };
  });
};

/** The person's language for dates and numbers; the preference reads `default` until they choose one. */
export const tidyLocale = (locale: string | undefined | null) => (locale && locale !== 'default' ? locale : undefined);
