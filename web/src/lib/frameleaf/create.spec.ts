import { describe, expect, it } from 'vitest';
import {
  CREATE_BATCH_LIMIT,
  batchCount,
  batchTotal,
  estimateLabel,
  jobOutcome,
  leftAfter,
  menuChoices,
  payLabelKey,
  problemCopy,
  shortfall,
  splitSelection,
  stepForError,
  strengthValue,
  timeLeft,
  type CreateJobState,
} from './create';

const job = (overrides: Partial<CreateJobState> = {}): CreateJobState => ({
  activityStage: 'running',
  unitUsd: 0.1,
  chargedUsd: null,
  items: [{ status: 'waiting', resultAssetId: null }],
  error: null,
  ...overrides,
});

/** Stands in for the SDK's HTTP error (`@oazapfts/runtime` is not a web dependency). */
class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly data: unknown,
  ) {
    super(`HTTP ${status}`);
  }
}

vi.mock('@frameleaf/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@frameleaf/sdk')>()),
  isHttpError: (error: unknown) => error instanceof HttpError,
}));

const httpError = (status: number, data: unknown) => new HttpError(status, data);

describe('Create selection (FL-1082)', () => {
  it('leaves videos out and counts them, and takes at most 20 photos', () => {
    const items = [
      ...Array.from({ length: 22 }, (_, index) => ({ id: `photo-${index}` })),
      { id: 'video-1', isVideo: true },
      { id: 'video-2', isVideo: true },
    ];
    const split = splitSelection(items);
    expect(split.photos).toHaveLength(22);
    expect(split.used).toHaveLength(CREATE_BATCH_LIMIT);
    expect(split.used[0]).toBe('photo-0');
    expect(split.videos).toBe(2);
    expect(split.over).toBe(true);
    expect(splitSelection([{ id: 'a' }, { id: 'b', isVideo: true }])).toEqual({
      photos: ['a'],
      used: ['a'],
      videos: 1,
      over: false,
    });
  });

  it('leaves out Locked and trashed photos', () => {
    expect(splitSelection([{ id: 'a' }, { id: 'b', isLocked: true }, { id: 'c', isTrashed: true }])).toEqual({
      photos: ['a'],
      used: ['a'],
      videos: 2,
      over: false,
    });
  });

  it('offers both for one photo, only Restyle each for several, and nothing for videos alone', () => {
    expect(menuChoices(1)).toEqual({ animate: true, restyle: true, restyleEach: false });
    expect(menuChoices(5)).toEqual({ animate: false, restyle: true, restyleEach: true });
    expect(menuChoices(0)).toEqual({ animate: false, restyle: false, restyleEach: false });
  });

  it('counts a batch between 1 and 20', () => {
    expect(batchCount(0)).toBe(1);
    expect(batchCount(6)).toBe(6);
    expect(batchCount(31)).toBe(20);
  });
});

describe('Create prices and money lines', () => {
  it('works from the server unit price in whole cents', () => {
    expect(batchTotal(0.1, 6)).toBe(0.6);
    expect(batchTotal(0.1, 40)).toBe(2);
    expect(shortfall(0.4, 0.12)).toBe(0.28);
    expect(shortfall(0.4, 12.4)).toBe(0);
    expect(shortfall(0.4, null)).toBe(0);
    expect(leftAfter(12.4, 0.4)).toBe(12);
    expect(leftAfter(null, 0.4)).toBeNull();
  });

  it('labels the estimate and the confirm button by kind and count', () => {
    expect(estimateLabel('animate', 10, 1)).toEqual({ key: 'frameleaf_create_estimate_clip', values: { seconds: 10 } });
    expect(estimateLabel('restyle', 5, 1).key).toBe('frameleaf_create_estimate_photo');
    expect(estimateLabel('restyle', 5, 6)).toEqual({ key: 'frameleaf_create_estimate_photos', values: { count: 6 } });
    expect(payLabelKey('animate', 1).key).toBe('frameleaf_create_pay_animate');
    expect(payLabelKey('restyle', 1).key).toBe('frameleaf_create_pay_restyle');
    expect(payLabelKey('restyle', 6)).toEqual({ key: 'frameleaf_create_pay_restyle_many', values: { count: 6 } });
  });

  it('sends the strength as 0.1 to 1.0', () => {
    expect(strengthValue(70)).toBe(0.7);
    expect(strengthValue(5)).toBe(0.1);
    expect(strengthValue(140)).toBe(1);
  });
});

describe('Create job state to flow step', () => {
  it('keeps making it while the job runs', () => {
    for (const activityStage of ['queued', 'starting', 'running', 'paused']) {
      expect(jobOutcome(job({ activityStage })).step).toBe('progress');
    }
  });

  it('shows the result and what was taken when every photo was made', () => {
    const outcome = jobOutcome(
      job({ activityStage: 'done', chargedUsd: 0.4, items: [{ status: 'done', resultAssetId: 'result-1' }] }),
    );
    expect(outcome).toEqual({ step: 'result', made: 1, declined: 0, paidUsd: 0.4, resultAssetIds: ['result-1'] });
  });

  it('pays only for what was made when part of a batch was declined', () => {
    const items = [
      { status: 'refused', resultAssetId: null },
      { status: 'refused', resultAssetId: null },
      ...Array.from({ length: 4 }, (_, index) => ({ status: 'done', resultAssetId: `r-${index}` })),
    ];
    const outcome = jobOutcome(job({ activityStage: 'done', items }));
    expect(outcome.step).toBe('refused');
    expect(outcome.made).toBe(4);
    expect(outcome.declined).toBe(2);
    expect(outcome.paidUsd).toBe(0.4);
    const copy = problemCopy('refused', { kind: 'restyle', count: 6, made: 4 });
    expect(copy.titleKey).toBe('frameleaf_create_refused_some_title');
    expect(copy.moneyKey).toBe('frameleaf_create_refused_some_money');
    expect(copy.charged).toBe('partial');
    expect(copy.actions).toEqual(['see-results']);
  });

  it('maps the error codes: declined, short of credit, failed, cancelled', () => {
    const failed = (code: string) => jobOutcome(job({ activityStage: 'failed', error: { code, message: 'x' } })).step;
    expect(failed('cloud_create_refused')).toBe('refused');
    expect(failed('cloud_ml_insufficient_credits')).toBe('short');
    expect(failed('cloud_ml_daily_cap')).toBe('short');
    expect(failed('something_else')).toBe('failed');
    expect(jobOutcome(job({ activityStage: 'cancelled' })).step).toBe('cancelled');
    expect(jobOutcome(job({ activityStage: 'failed' })).paidUsd).toBe(0);
  });

  it('reads a finished job with nothing made and nothing declined as failed, not declined', () => {
    const items = [{ status: 'failed', resultAssetId: null }];
    expect(jobOutcome(job({ activityStage: 'done', items })).step).toBe('failed');
  });

  it('shows no money line and no second try when the work was sent and then lost sight of', () => {
    expect(problemCopy('lost', { kind: 'animate' })).toMatchObject({
      moneyKey: null,
      charged: 'unknown',
      actions: ['close'],
    });
  });

  it('says plainly that no money was taken for each problem', () => {
    expect(problemCopy('refused', { kind: 'animate' }).moneyKey).toBe('frameleaf_create_no_money');
    expect(problemCopy('cancelled', { kind: 'animate' }).moneyKey).toBe('frameleaf_create_no_money');
    expect(problemCopy('failed', { kind: 'animate' })).toMatchObject({
      titleKey: 'frameleaf_create_failed_title_clip',
      moneyKey: 'frameleaf_create_failed_money',
      actions: ['try-again', 'close'],
    });
    expect(problemCopy('offline', { kind: 'restyle' }).moneyKey).toBe('frameleaf_create_offline_money');
    expect(problemCopy('short', { kind: 'restyle' })).toMatchObject({
      moneyKey: 'frameleaf_create_short_money',
      actions: ['add-credit', 'close'],
    });
    expect(problemCopy('failed', { kind: 'restyle', count: 6 }).titleKey).toBe('frameleaf_create_failed_title_photos');
  });

  it('reads an unanswered request as offline, a 402 as short of credit', () => {
    expect(stepForError(new TypeError('Failed to fetch'), true)).toBe('offline');
    expect(stepForError(new Error('x'), false)).toBe('offline');
    expect(stepForError(httpError(503, {}), true)).toBe('offline');
    expect(stepForError(httpError(402, {}), true)).toBe('short');
    expect(stepForError(httpError(400, { code: 'cloud_create_refused' }), true)).toBe('refused');
    expect(stepForError(httpError(500, {}), true)).toBe('failed');
  });

  it('says how long is left', () => {
    expect(timeLeft(null).key).toBe('frameleaf_create_progress_working');
    expect(timeLeft(20).key).toBe('frameleaf_create_progress_seconds');
    expect(timeLeft(70)).toEqual({ key: 'frameleaf_create_progress_minutes', values: { minutes: 1 } });
  });
});
