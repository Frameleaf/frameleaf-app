/**
 * Create: Animate and Restyle (FL-1082, epic FL-764; approved mock 2026-12-10, prototype `Create.jsx` and
 * `create-data.mjs`). The rules the hub, the viewer and selection-bar menus and the flow share: what a
 * selection can be used for, how a job's state reads as a step of the flow, and every money line.
 *
 * Every price comes from the server: an estimate's `perResult`, or what a finished job says was taken. Nothing
 * here knows a figure. Strings are returned as translation keys with their values, so the rules stay testable
 * without the catalogue.
 */
import { isHttpError } from '@frameleaf/sdk';
import type { Translations } from 'svelte-i18n';

export type CreateKind = 'animate' | 'restyle';
export type CreateMovement = 'gentle' | 'zoom' | 'natural' | 'cinemagraph';
export type CreateStyle = 'watercolour' | 'film' | 'sketch' | 'oil' | 'comic' | 'vintage';
export type CreateLength = 5 | 10;

/** Owner decision 7: Restyle takes at most 20 photos at once; Animate is one photo at a time. */
export const CREATE_BATCH_LIMIT = 20;
/** Owner decision 12: the movement hint is optional and at most 80 characters. */
export const CREATE_HINT_LIMIT = 80;
export const CREATE_LENGTHS: readonly CreateLength[] = Object.freeze([5, 10]);
export const CREATE_MOVEMENTS: readonly CreateMovement[] = Object.freeze(['gentle', 'zoom', 'natural', 'cinemagraph']);
export const CREATE_STYLES: readonly CreateStyle[] = Object.freeze([
  'watercolour',
  'film',
  'sketch',
  'oil',
  'comic',
  'vintage',
]);
/** Owner decision 14: the strength slider starts at 70%. The slider runs 10% to 100% in steps of 5. */
export const CREATE_DEFAULT_STRENGTH = 70;
export const CREATE_DEFAULT_MOVEMENT: CreateMovement = 'natural';
export const CREATE_DEFAULT_STYLE: CreateStyle = 'watercolour';

/**
 * The look of each style on the person's own photo while they choose. A stand-in in CSS (and the SVG filters
 * in `CreateLooks.svelte`), there only to show roughly what the style does; the real result comes from Cloud.
 */
export const CREATE_STYLE_FILTERS: Readonly<Record<CreateStyle, string>> = Object.freeze({
  watercolour: 'url(#fl-create-look-watercolour) saturate(1.45) brightness(1.12)',
  film: 'sepia(0.35) contrast(1.18) saturate(0.8) brightness(1.04) hue-rotate(-8deg)',
  sketch: 'url(#fl-create-look-sketch)',
  oil: 'url(#fl-create-look-oil) saturate(1.6) contrast(1.12)',
  comic: 'url(#fl-create-look-comic) saturate(1.7) contrast(1.15)',
  vintage: 'sepia(0.8) contrast(0.88) brightness(1.08) saturate(0.75)',
});

export const movementNameKey = (movement: CreateMovement) => `frameleaf_create_movement_${movement}` as Translations;
export const movementLineKey = (movement: CreateMovement) =>
  `frameleaf_create_movement_${movement}_line` as Translations;
export const styleNameKey = (style: CreateStyle) => `frameleaf_create_style_${style}` as Translations;
export const styleLineKey = (style: CreateStyle) => `frameleaf_create_style_${style}_line` as Translations;

export const isMovement = (value: unknown): value is CreateMovement =>
  CREATE_MOVEMENTS.includes(value as CreateMovement);
export const isStyle = (value: unknown): value is CreateStyle => CREATE_STYLES.includes(value as CreateStyle);

/* ------------------------------------------------------------------ selection */

/** How many photos of a selection Restyle takes: at least one, at most the limit. */
export const batchCount = (count: number) => Math.max(1, Math.min(CREATE_BATCH_LIMIT, Math.round(count || 1)));

export type CreateSelectable = { id: string; isVideo?: boolean; isTrashed?: boolean; isLocked?: boolean };

/**
 * What Create can use of a selection: photos only (videos, and anything trashed or Locked, are left out and
 * counted), and Restyle takes the first 20. `over` says more photos were chosen than one Restyle takes.
 */
export const splitSelection = (items: readonly CreateSelectable[]) => {
  const photos = items.filter((item) => !item.isVideo && !item.isTrashed && !item.isLocked).map((item) => item.id);
  return {
    photos,
    used: photos.slice(0, CREATE_BATCH_LIMIT),
    videos: items.length - photos.length,
    over: photos.length > CREATE_BATCH_LIMIT,
  };
};

/** Which choices the Create menu offers for this many photos: one offers both, several only "Restyle each". */
export const menuChoices = (photos: number) => ({
  animate: photos === 1,
  restyle: photos >= 1,
  restyleEach: photos > 1,
});

/* ------------------------------------------------------------------ prices */

/** The server's price for one piece of work (`CloudMlJobPerResultDto`). */
export type CreatePrice = { unitUsd: number; items: number; totalUsd: number; sample: boolean };

/** Cents, so sums of prices don't drift. */
export const roundUsd = (value: number) => Math.round(value * 100) / 100;

/** How much more the AI Wallet needs for this; 0 when it has enough. */
export const shortfall = (priceUsd: number, availableUsd: number | null | undefined) =>
  availableUsd === null || availableUsd === undefined ? 0 : Math.max(0, roundUsd(priceUsd - availableUsd));

/** What is left in the AI Wallet after a price, never below nothing. */
export const leftAfter = (availableUsd: number | null | undefined, priceUsd: number) =>
  availableUsd === null || availableUsd === undefined ? null : Math.max(0, roundUsd(availableUsd - priceUsd));

/** The total for several photos at a known unit price. */
export const batchTotal = (unitUsd: number, count: number) => roundUsd(unitUsd * batchCount(count));

/** The line above the price in the flow's footer: "5 second clip" · "This photo" · "6 photos, $0.10 each". */
export const estimateLabel = (kind: CreateKind, seconds: CreateLength, count: number) =>
  kind === 'animate'
    ? { key: 'frameleaf_create_estimate_clip' as Translations, values: { seconds } }
    : count > 1
      ? { key: 'frameleaf_create_estimate_photos' as Translations, values: { count } }
      : { key: 'frameleaf_create_estimate_photo' as Translations, values: {} };

/** What the button on the confirmation says, before its price: "Make the clip", "Restyle", "Restyle 6 photos". */
export const payLabelKey = (kind: CreateKind, count: number): { key: Translations; values: Record<string, number> } =>
  kind === 'animate'
    ? { key: 'frameleaf_create_pay_animate', values: {} }
    : count > 1
      ? { key: 'frameleaf_create_pay_restyle_many', values: { count } }
      : { key: 'frameleaf_create_pay_restyle', values: {} };

/* ------------------------------------------------------------------ jobs */

export type CreateFlowStep =
  | 'choose'
  | 'confirm'
  | 'progress'
  | 'result'
  | 'saved'
  | 'discarded'
  | 'short'
  | 'refused'
  | 'failed'
  | 'cancelled'
  | 'offline'
  | 'lost';

/** The ways a flow can end without a result; each says plainly whether money was taken. */
export type CreateProblemStep = 'short' | 'refused' | 'failed' | 'cancelled' | 'offline' | 'lost';

/** The parts of `CloudCreationJobDto` the flow reads, so the rules don't depend on the generated type. */
export type CreateJobState = {
  activityStage: string;
  unitUsd: number;
  chargedUsd: number | null;
  items: { status: string; resultAssetId: string | null }[];
  error: { code: string; message: string } | null;
};

export type CreateOutcome = {
  step: CreateFlowStep;
  /** Results made. */
  made: number;
  /** Photos Frameleaf Cloud declined. */
  declined: number;
  /** What was taken from the AI Wallet: what the server says, else the price of each result made. */
  paidUsd: number;
  resultAssetIds: string[];
};

const RUNNING_STAGES = new Set(['queued', 'starting', 'running', 'paused']);
const SHORT_CODES = new Set(['cloud_ml_insufficient_credits', 'cloud_ml_daily_cap']);

/** Where a job leaves the flow: still making it, a result, part of a batch declined, or one of the problems. */
export const jobOutcome = (job: CreateJobState): CreateOutcome => {
  const done = job.items.filter((item) => item.status === 'done' && item.resultAssetId);
  const made = done.length;
  const declined = job.items.filter((item) => item.status === 'refused').length;
  const paidUsd = roundUsd(job.chargedUsd ?? job.unitUsd * made);
  const resultAssetIds = done.map((item) => item.resultAssetId as string);
  const outcome = (step: CreateFlowStep): CreateOutcome => ({ step, made, declined, paidUsd, resultAssetIds });

  if (RUNNING_STAGES.has(job.activityStage)) {
    return outcome('progress');
  }
  if (job.activityStage === 'cancelled') {
    return outcome('cancelled');
  }
  if (job.activityStage === 'done') {
    // a batch with some photos declined is paid for the ones that were made (owner decision 11); none made and none
    // declined is a failure, not a refusal
    return outcome(made > 0 && declined === 0 ? 'result' : declined > 0 ? 'refused' : 'failed');
  }
  const code = job.error?.code ?? '';
  if (code === 'cloud_create_refused') {
    return outcome('refused');
  }
  if (SHORT_CODES.has(code)) {
    return outcome('short');
  }
  return outcome('failed');
};

/** A request that did not get an answer: offline when the server or Frameleaf Cloud can't be reached. */
export const stepForError = (
  error: unknown,
  online = typeof navigator === 'undefined' || navigator.onLine,
): CreateProblemStep => {
  if (!online) {
    return 'offline';
  }
  if (!isHttpError(error)) {
    // fetch itself failed: no answer at all
    return error instanceof TypeError ? 'offline' : 'failed';
  }
  const code = (error.data as { code?: unknown } | undefined)?.code;
  if (error.status === 402 || (typeof code === 'string' && SHORT_CODES.has(code))) {
    return 'short';
  }
  if (code === 'cloud_create_refused') {
    return 'refused';
  }
  if ([502, 503, 504].includes(error.status)) {
    return 'offline';
  }
  return 'failed';
};

/** "62% · About 1 minute left": the time left, when the job said. */
export const timeLeft = (
  etaSeconds: number | null | undefined,
): { key: Translations; values: Record<string, number> } => {
  if (etaSeconds === null || etaSeconds === undefined || !Number.isFinite(etaSeconds)) {
    return { key: 'frameleaf_create_progress_working', values: {} };
  }
  if (etaSeconds < 45) {
    return { key: 'frameleaf_create_progress_seconds', values: {} };
  }
  return { key: 'frameleaf_create_progress_minutes', values: { minutes: Math.max(1, Math.round(etaSeconds / 60)) } };
};

export type CreateProblemAction =
  'add-credit' | 'close' | 'see-results' | 'choose-another' | 'try-again' | 'start-again';

export type CreateProblem = {
  tone: 'warning' | 'danger' | 'neutral';
  titleKey: Translations;
  bodyKey: Translations;
  /** Null when this screen cannot know what was taken. */
  moneyKey: Translations | null;
  /** none: nothing was taken; partial: only what was made in a batch; unknown: the work was sent and then lost sight of. */
  charged: 'none' | 'partial' | 'unknown';
  actions: readonly CreateProblemAction[];
};

/**
 * Each problem's copy and its money line (the mock's "When there is no result" table). `count` is how many
 * photos the work was for; `made` matters only for a batch partly declined.
 */
export const problemCopy = (
  step: CreateProblemStep,
  { kind, count = 1, made = 0 }: { kind: CreateKind; count?: number; made?: number },
): CreateProblem => {
  const many = kind === 'restyle' && count > 1;
  const thing = kind === 'animate' ? 'clip' : many ? 'photos' : 'photo';
  switch (step) {
    case 'short': {
      return {
        tone: 'warning',
        titleKey: 'frameleaf_create_short_title' as Translations,
        bodyKey: 'frameleaf_create_short_body' as Translations,
        moneyKey: 'frameleaf_create_short_money' as Translations,
        charged: 'none',
        actions: ['add-credit', 'close'],
      };
    }
    case 'refused': {
      const partial = many && made > 0;
      return {
        tone: 'warning',
        titleKey: (partial ? 'frameleaf_create_refused_some_title' : 'frameleaf_create_refused_title') as Translations,
        bodyKey: (partial
          ? 'frameleaf_create_refused_some_body'
          : `frameleaf_create_refused_body_${kind}`) as Translations,
        moneyKey: (partial ? 'frameleaf_create_refused_some_money' : 'frameleaf_create_no_money') as Translations,
        charged: partial ? 'partial' : 'none',
        actions: partial ? ['see-results'] : ['choose-another', 'close'],
      };
    }
    case 'failed': {
      return {
        tone: 'danger',
        titleKey: `frameleaf_create_failed_title_${thing}` as Translations,
        bodyKey: 'frameleaf_create_failed_body' as Translations,
        moneyKey: 'frameleaf_create_failed_money' as Translations,
        charged: 'none',
        actions: ['try-again', 'close'],
      };
    }
    case 'cancelled': {
      return {
        tone: 'neutral',
        titleKey: 'frameleaf_create_cancelled_title' as Translations,
        bodyKey: `frameleaf_create_cancelled_body_${thing}` as Translations,
        moneyKey: 'frameleaf_create_no_money' as Translations,
        charged: 'none',
        actions: ['start-again', 'close'],
      };
    }
    case 'offline': {
      return {
        tone: 'warning',
        titleKey: 'frameleaf_create_offline_title' as Translations,
        bodyKey: 'frameleaf_create_offline_body' as Translations,
        moneyKey: 'frameleaf_create_offline_money' as Translations,
        charged: 'none',
        actions: ['try-again', 'close'],
      };
    }
    case 'lost': {
      // The work was sent and may still be made and paid for: no money line, and never a second try from here.
      return {
        tone: 'warning',
        titleKey: 'frameleaf_create_lost_title' as Translations,
        bodyKey: 'frameleaf_create_lost_body' as Translations,
        moneyKey: null,
        charged: 'unknown',
        actions: ['close'],
      };
    }
  }
};

export const isProblemStep = (step: CreateFlowStep): step is CreateProblemStep =>
  (['short', 'refused', 'failed', 'cancelled', 'offline', 'lost'] as CreateFlowStep[]).includes(step);

/** The confirmation's note on what leaves the server and when it is paid for. */
export const confirmNoteKey = (kind: CreateKind, count: number) =>
  (kind === 'animate'
    ? 'frameleaf_create_confirm_note_animate'
    : count > 1
      ? 'frameleaf_create_confirm_note_restyle_many'
      : 'frameleaf_create_confirm_note_restyle') as Translations;

/** The confirmation's price note: "One 5 second clip." · "One restyled photo." · "6 photos at $0.10 each." */
export const priceNoteKey = (kind: CreateKind, count: number) =>
  (kind === 'animate'
    ? 'frameleaf_create_price_note_clip'
    : count > 1
      ? 'frameleaf_create_price_note_photos'
      : 'frameleaf_create_price_note_photo') as Translations;

/** The strength as the server takes it (0.1 to 1.0) from the slider's percent. */
export const strengthValue = (percent: number) => Math.round(Math.max(10, Math.min(100, percent))) / 100;
