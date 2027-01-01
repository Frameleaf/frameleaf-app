import { QueueName, type DurableQueueRun, type DurableRunningJobs } from '@frameleaf/sdk';
import { describe, expect, it } from 'vitest';
import { arrivalSteps, type Arrival } from '$lib/frameleaf/arrivals';
import {
  besideArrivals,
  buildWorkAnswer,
  featureEtaSeconds,
  spokenWordsRow,
  type SpokenWordsWork,
} from '$lib/frameleaf/work-answer';

const $t = ((key: string, { values }: { values?: object } = {}) =>
  values ? `${key} ${JSON.stringify(values)}` : key) as never;

const queue = (name: QueueName, patch: Partial<DurableQueueRun> = {}): DurableQueueRun => ({
  name,
  isPaused: false,
  canPause: true,
  active: 0,
  waiting: 0,
  processed: 0,
  total: 0,
  startedAt: null,
  ...patch,
});
const summary = (patch: Partial<DurableRunningJobs> = {}): DurableRunningJobs => ({
  operations: [],
  memoryExports: [],
  queues: [],
  canManageQueues: true,
  ...patch,
});
const spoken = (patch: Partial<SpokenWordsWork> = {}): SpokenWordsWork => ({
  done: 6,
  waiting: 4,
  failed: 0,
  perHour: 2,
  isPaused: false,
  ...patch,
});
const answer = (patch: Partial<Parameters<typeof buildWorkAnswer>[0]> = {}) =>
  buildWorkAnswer({ summary: summary(), items: [], cloudWork: [], stale: false, ...patch }, $t, 'en');

describe('the one answer about background work (FL-2491)', () => {
  it('is up to date only when everything was read', () => {
    expect(answer().tone).toBe('done');
    expect(answer({ stale: true })).toMatchObject({ status: 'unread', tone: 'look' });
  });

  it('counts listening to videos as work, with its own time left', () => {
    const result = answer({ spokenWords: spoken() });
    expect(result).toMatchObject({ tone: 'busy', status: 'working' });
    expect(result.title).toContain('"count":4');
    expect(result.body).toContain('frameleaf_activity_work_working_eta');
    const row = result.features.find(({ feature }) => feature.id === 'spoken')!;
    expect(featureEtaSeconds(row, summary(), spoken())).toBe(7200);
  });

  it('says no time left while part of the work stands still (FL-2543)', () => {
    const startedAt = new Date(Date.now() - 60_000).toISOString();
    const moving = queue(QueueName.ThumbnailGeneration, { active: 1, waiting: 1, processed: 60, startedAt });
    const held = queue(QueueName.FaceDetection, { heldForNight: true, waiting: 1192 });
    const body = (queues: DurableQueueRun[]) => answer({ summary: summary({ queues }) }).body;
    expect(body([moving])).toContain('frameleaf_activity_work_working_eta');
    expect(body([moving, held])).toBe('frameleaf_activity_work_working_body');
  });

  it('is not all paused while videos are still listened to', () => {
    const paused = summary({ allPaused: true, queues: [queue(QueueName.Ocr, { isPaused: true, waiting: 3 })] });
    expect(answer({ summary: paused, spokenWords: spoken() }).work.state).not.toBe('all-paused');
    expect(answer({ summary: paused, spokenWords: spoken({ isPaused: true }) }).work.state).toBe('all-paused');
  });

  it('names spoken words when only they are paused', () => {
    const result = answer({ spokenWords: spoken({ isPaused: true }) });
    expect(result).toMatchObject({ status: 'paused', tone: 'paused' });
    expect(result.body).toContain('"count":4');
  });

  it('says tonight, and gives no time left, while quiet hours hold it', () => {
    const held = spoken({ heldForNight: true, resumesAt: '2026-12-29T00:00:00.000Z' });
    expect(answer({ spokenWords: held }).status).toBe('tonight');
    expect(featureEtaSeconds(spokenWordsRow(held), summary(), held)).toBeNull();
  });

  it('offers Resume when only spoken words are paused', () => {
    expect(answer({ spokenWords: spoken({ isPaused: true }) }).canResume).toBe(true);
    expect(answer({ spokenWords: spoken() }).canResume).toBe(false);
  });

  it.each([
    ['all of it is what came in', { active: 1, waiting: 4 }, { active: 1, waiting: 4 }, false],
    ['more is waiting than came in', { active: 1, waiting: 5 }, { active: 1, waiting: 4 }, true],
    ['what came in may not even be in the queue', { active: 5 }, { blocked: 100 }, true],
    ['the queue could not be read', { active: 1, unavailable: true }, { active: 1 }, true],
  ])('gives a feature its own row beside what came in when %s', (_, inQueue, cameIn, shown) => {
    const zero = { completed: 0, failed: 0, needsAttention: 0, cancelled: 0, active: 0, retrying: 0 };
    const counts = { ...zero, delayed: 0, paused: 0, waiting: 0, blocked: 0, total: 105, ...cameIn };
    const arrival = { steps: arrivalSteps([{ queue: QueueName.Ocr, ...counts }]) } as Arrival;
    const { features } = answer({ summary: summary({ queues: [queue(QueueName.Ocr, inQueue)] }) });
    expect(besideArrivals(features, [arrival]).map(({ feature }) => feature.id)).toEqual(shown ? ['text'] : []);
  });

  it('counts videos that failed as one thing to look at', () => {
    expect(answer({ spokenLooks: 1 })).toMatchObject({ status: 'attention', look: 1 });
  });

  it('says nothing about the server to somebody who is told nothing about it', () => {
    const result = answer({ summary: summary({ canManageQueues: false }) });
    expect(result.serverWork).toEqual([]);
    expect(result.status).toBe('idle');
  });
});
