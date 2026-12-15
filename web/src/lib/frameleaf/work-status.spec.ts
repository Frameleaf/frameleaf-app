import { QueueName, type QueueResponseDto } from '@frameleaf/sdk';
import { describe, expect, it } from 'vitest';
import { JOB_QUEUES } from '$lib/frameleaf/job-queues';
import { isAllPaused, pausedTitle, queueFacts, workStatus } from '$lib/frameleaf/work-status';

const queues = (changes: Partial<Record<QueueName, { isPaused?: boolean; active?: number; waiting?: number }>> = {}) =>
  JOB_QUEUES.map(({ name }) => {
    const { isPaused = false, active = 0, waiting = 0 } = changes[name] ?? {};
    const statistics = { active, waiting, completed: 0, failed: 0, delayed: 0, paused: 0 };
    return { name, isPaused, hasUnfinishedWork: false, statistics } as QueueResponseDto;
  });
const of = (list: QueueResponseDto[]) => workStatus(queueFacts(list), isAllPaused(list));
const say = { words: ({ key }: { key: string }) => key, list: (names: string[]) => names.join(' + ') };

describe('workStatus (FL-2108)', () => {
  it('is idle with nothing to do, even when a task is paused', () => {
    expect(of(queues())).toEqual({ state: 'idle', paused: [], pausedLeft: 0, left: 0 });
    expect(of(queues({ [QueueName.Ocr]: { isPaused: true } })).state).toBe('idle');
  });

  it('runs while an unpaused task does, and counts paused items apart', () => {
    expect(
      of(
        queues({
          [QueueName.ThumbnailGeneration]: { active: 2, waiting: 8 },
          [QueueName.SmartSearch]: { isPaused: true, waiting: 122 },
        }),
      ),
    ).toEqual({ state: 'running', paused: [QueueName.SmartSearch], pausedLeft: 122, left: 10 });
    expect(of(queues({ [QueueName.Ocr]: { waiting: 3 } })).state).toBe('waiting');
  });

  it('with some paused, is paused but never all paused, and names them', () => {
    const status = of(
      queues({
        [QueueName.SmartSearch]: { isPaused: true, waiting: 122 },
        [QueueName.DuplicateDetection]: { isPaused: true, waiting: 4 },
      }),
    );
    expect(status).toMatchObject({ state: 'paused', pausedLeft: 126, left: 0 });
    expect(pausedTitle({ ...status, allPaused: false }, say)).toEqual({
      key: 'frameleaf_bgwork_some_paused',
      values: { count: 2, names: 'frameleaf_work_feature_search + frameleaf_work_duplicate_detection' },
    });
  });

  it('counts them when there are too many to name', () => {
    const paused = [QueueName.Ocr, QueueName.FaceDetection, QueueName.Sidecar, QueueName.Library];
    expect(pausedTitle({ paused, allPaused: false }, say)).toMatchObject({
      key: 'frameleaf_bgwork_paused',
      values: { count: 4 },
    });
  });

  it('is all paused once every task that can be paused is', () => {
    const all = queues().map((queue) => ({ ...queue, isPaused: queue.name !== QueueName.BackgroundTask }));
    expect(of(all).state).toBe('all-paused');
    expect(pausedTitle({ paused: [], allPaused: true }, say)).toEqual({ key: 'frameleaf_bgwork_all_paused' });
    all[0].isPaused = false;
    expect(of(all).state).toBe('idle');
  });

  it('treats a queue only the server pauses as still going', () => {
    const list = queues({ [QueueName.BackgroundTask]: { isPaused: true, waiting: 5 } });
    expect(of(list)).toMatchObject({ state: 'waiting', left: 5, pausedLeft: 0 });
  });
});
