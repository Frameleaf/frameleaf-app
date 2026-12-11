import type { FrameFeedResponseDto, FrameItemDto } from '@frameleaf/sdk';
import '$lib/__mocks__/sdk.mock';
import { DEFAULT_FRAME_OPTIONS } from '$lib/frameleaf/frame-options';
import {
  CONTROLS_TIMEOUT_MS,
  ControlsTimer,
  FrameQueue,
  WAKE_MS,
  backoffDelay,
  isNightTime,
  nightPhase,
} from './frame-mode';

const item = (id: string, isPortrait = false): FrameItemDto => ({
  assetId: id,
  width: isPortrait ? 3 : 4,
  height: isPortrait ? 4 : 3,
  takenAt: '2023-07-01T10:00:00',
  caption: 'Moraine Lake · 2023',
  isPortrait,
});

const at = (time: string) => {
  const [hours, minutes] = time.split(':').map(Number);
  const date = new Date(2026, 11, 10);
  date.setHours(hours, minutes, 0, 0);
  return date;
};

describe('FrameQueue', () => {
  const pages = (...contents: FrameItemDto[][]) => {
    const page = vi.fn((cursor?: string): Promise<FrameFeedResponseDto> => {
      const index = cursor ? Number(cursor) : 0;
      const items = contents[index] ?? [];
      return Promise.resolve({
        items,
        nextCursor: contents.length === 0 ? null : String((index + 1) % contents.length),
      });
    });
    return page;
  };

  it('reads pages until enough photos wait, passing the cursor along', async () => {
    const page = pages([item('a'), item('b')], [item('c'), item('d')], [item('e')]);
    const queue = new FrameQueue(page);
    await queue.fill(4);
    expect(page.mock.calls.map(([cursor]) => cursor)).toEqual([undefined, '1']);
    expect(queue.items.map(({ assetId }) => assetId)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('knows an empty feed', async () => {
    const queue = new FrameQueue(pages());
    await queue.fill(6);
    expect(queue.empty).toBe(true);
    expect(queue.current(true, true)).toEqual([]);
  });

  it('steps forward and back through slides', async () => {
    const queue = new FrameQueue(pages([item('a'), item('b'), item('c')]));
    await queue.fill(3);
    expect(queue.current(true, true).map(({ assetId }) => assetId)).toEqual(['a']);
    expect(queue.next(true, true)).toBe(true);
    expect(queue.next(true, true)).toBe(true);
    expect(queue.current(true, true)[0].assetId).toBe('c');
    expect(queue.next(true, true)).toBe(false);
    expect(queue.previous()).toBe(true);
    expect(queue.current(true, true)[0].assetId).toBe('b');
  });

  it('pairs two upright photos on a wide screen only', async () => {
    const queue = new FrameQueue(pages([item('p1', true), item('p2', true), item('l')]));
    await queue.fill(3);
    expect(queue.current(true, true).map(({ assetId }) => assetId)).toEqual(['p1', 'p2']);
    expect(queue.current(false, true).map(({ assetId }) => assetId)).toEqual(['p1']);
    expect(queue.current(true, false).map(({ assetId }) => assetId)).toEqual(['p1']);
    expect(queue.upcoming(3, true, true)).toEqual([[item('l')]]);
    queue.next(true, true);
    expect(queue.current(true, true)[0].assetId).toBe('l');
    queue.previous();
    expect(queue.position).toBe(0);
  });

  it('lists the next slides to preload', async () => {
    const queue = new FrameQueue(pages([item('a'), item('b'), item('c'), item('d'), item('e')]));
    await queue.fill(5);
    expect(queue.upcoming(3, true, true).map((slide) => slide[0].assetId)).toEqual(['b', 'c', 'd']);
  });

  it('shares one request between overlapping fills', async () => {
    const page = pages([item('a')], [item('b')]);
    const queue = new FrameQueue(page);
    await Promise.all([queue.fill(1), queue.fill(1)]);
    expect(page).toHaveBeenCalledTimes(1);
  });

  it('passes a failure on, so the frame can go offline', async () => {
    const queue = new FrameQueue(() => Promise.reject(new TypeError('Failed to fetch')));
    await expect(queue.fill(3)).rejects.toThrow('Failed to fetch');
    expect(queue.started).toBe(false);
  });
});

describe('night hours', () => {
  it('runs past midnight', () => {
    expect(isNightTime(at('23:30'), '23:00', '07:00')).toBe(true);
    expect(isNightTime(at('03:00'), '23:00', '07:00')).toBe(true);
    expect(isNightTime(at('07:00'), '23:00', '07:00')).toBe(false);
    expect(isNightTime(at('12:00'), '23:00', '07:00')).toBe(false);
  });

  it('works within one day, and not at all when the times match', () => {
    expect(isNightTime(at('14:00'), '13:00', '15:00')).toBe(true);
    expect(isNightTime(at('16:00'), '13:00', '15:00')).toBe(false);
    expect(isNightTime(at('13:00'), '13:00', '13:00')).toBe(false);
  });

  it('sleeps by default, wakes for a minute, or dims', () => {
    const night = at('01:00');
    expect(nightPhase(at('12:00'), DEFAULT_FRAME_OPTIONS)).toBe('day');
    expect(nightPhase(night, DEFAULT_FRAME_OPTIONS)).toBe('asleep');
    expect(nightPhase(night, DEFAULT_FRAME_OPTIONS, night.getTime() + WAKE_MS)).toBe('dim');
    expect(nightPhase(night, { ...DEFAULT_FRAME_OPTIONS, nightStyle: 'dim' })).toBe('dim');
    expect(nightPhase(night, { ...DEFAULT_FRAME_OPTIONS, night: false })).toBe('day');
  });
});

describe('ControlsTimer', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('shows the controls on activity and hides them after four seconds of none', () => {
    const onChange = vi.fn();
    const timer = new ControlsTimer(onChange);
    timer.poke();
    expect(onChange).toHaveBeenLastCalledWith(true);
    vi.advanceTimersByTime(CONTROLS_TIMEOUT_MS - 1000);
    timer.poke();
    vi.advanceTimersByTime(CONTROLS_TIMEOUT_MS - 1);
    expect(timer.visible).toBe(true);
    vi.advanceTimersByTime(1);
    expect(timer.visible).toBe(false);
    expect(onChange.mock.calls).toEqual([[true], [false]]);
  });
});

describe('backoffDelay', () => {
  it('doubles up to five minutes', () => {
    expect([1, 2, 3, 4].map((failures) => backoffDelay(failures))).toEqual([2000, 4000, 8000, 16_000]);
    expect(backoffDelay(20)).toBe(5 * 60 * 1000);
  });
});
