import type { FrameFeedResponseDto, FrameItemDto } from '@frameleaf/sdk';
import '$lib/__mocks__/sdk.mock';
import { DEFAULT_FRAME_OPTIONS } from '$lib/frameleaf/frame-options';
import { clearPrivateBrowserState } from '$lib/frameleaf/private-browser-state';
import {
  CONTROLS_TIMEOUT_MS,
  ControlsTimer,
  FeedError,
  FrameImageCache,
  FrameQueue,
  WAKE_MS,
  backoffDelay,
  frameFavorites,
  frameStorageKeys,
  isNightTime,
  isRefused,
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

  it('passes a failure on as a feed failure, keeping the status', async () => {
    const queue = new FrameQueue(() => Promise.reject(new TypeError('Failed to fetch')));
    await expect(queue.fill(3)).rejects.toBeInstanceOf(FeedError);
    expect(queue.started).toBe(false);
    const refused = new FrameQueue(() => Promise.reject(Object.assign(new Error('Forbidden'), { status: 403 })));
    const error = await refused.fill(3).catch((error: unknown) => error);
    expect(error).toMatchObject({ status: 403 });
    expect(isRefused(error)).toBe(true);
  });

  it('starts over with no cursor', async () => {
    const page = pages([item('a')], [item('b')]);
    const queue = new FrameQueue(page);
    await queue.fill(2);
    queue.next(true, true);
    queue.restart();
    expect(queue.started).toBe(false);
    expect(queue.items).toEqual([]);
    await queue.fill(1);
    expect(page).toHaveBeenLastCalledWith(undefined);
    expect(queue.current(true, true)[0].assetId).toBe('a');
  });

  it('never pairs a photo with itself', async () => {
    const queue = new FrameQueue(pages([item('p', true), item('p', true), item('q', true)]));
    await queue.fill(3);
    expect(queue.current(true, true).map(({ assetId }) => assetId)).toEqual(['p']);
  });

  it('reads one page at a time, so a probe during a fill never adds the same page twice', async () => {
    let answer!: (page: FrameFeedResponseDto) => void;
    const after: Record<string, string | null> = { '': 'c', d: 'e', e: null };
    const page = vi.fn((cursor?: string) =>
      cursor === 'c'
        ? new Promise<FrameFeedResponseDto>((resolve) => (answer = resolve))
        : Promise.resolve({ items: [item(cursor ?? 'a')], nextCursor: after[cursor ?? ''] }),
    );
    const queue = new FrameQueue(page);
    await queue.fill(1);
    const filling = queue.fill(5);
    const probing = queue.probe();
    await vi.waitFor(() => expect(page).toHaveBeenCalledWith('c'));
    answer({ items: [item('c')], nextCursor: 'd' });
    await Promise.all([filling, probing]);
    expect(page.mock.calls.map(([cursor]) => cursor).filter((cursor) => cursor === 'c')).toHaveLength(1);
    expect(queue.items.map(({ assetId }) => assetId)).toEqual(['a', 'c', 'd', 'e']);
  });

  it('starts the feed over when the place to resume from is past its end', async () => {
    const read = vi.fn((cursor?: string) =>
      Promise.resolve({ items: cursor ? [] : [{ assetId: 'a' } as FrameItemDto], nextCursor: null }),
    );
    const queue = new FrameQueue(read, { cursor: 'old', current: ['z'], seen: [] });
    await queue.fill(1);
    expect(read.mock.calls).toEqual([['old'], [undefined]]);
    expect(queue.items.map(({ assetId }) => assetId)).toEqual(['a']);
  });

  it('drops a page that arrives after a restart', async () => {
    let answer!: (page: FrameFeedResponseDto) => void;
    const queue = new FrameQueue(() => new Promise((resolve) => (answer = resolve)));
    const reading = queue.read();
    await vi.waitFor(() => expect(answer).toBeDefined());
    queue.restart();
    answer({ items: [item('a')], nextCursor: 'b' });
    await reading;
    expect(queue.items).toEqual([]);
    expect(queue.started).toBe(false);
  });

  it('probes with a real request once the feed ran out', async () => {
    const page = pages([item('a')]);
    const queue = new FrameQueue(vi.fn(() => Promise.resolve({ items: [item('a')], nextCursor: null })));
    await queue.fill(3);
    await queue.probe();
    expect(page).not.toHaveBeenCalled();
    const ended = new FrameQueue(page);
    ended.cursor = null;
    await ended.probe();
    expect(page).toHaveBeenCalledWith(undefined);
  });
});

describe('isRefused', () => {
  it('is any 4xx but 429; never a network failure or a 5xx', () => {
    expect([400, 403, 404, 410, 429, 500, 503].map((status) => isRefused({ status }))).toEqual([
      true,
      true,
      true,
      true,
      false,
      false,
      false,
    ]);
    expect(isRefused(new TypeError('Failed to fetch'))).toBe(false);
  });
});

describe('FrameImageCache', () => {
  const stores = new Map<string, Map<string, Response>>();
  const fakeCaches = {
    open: (name: string) => {
      const store = stores.get(name) ?? new Map<string, Response>();
      stores.set(name, store);
      return Promise.resolve({
        put: (url: string, response: Response) => Promise.resolve(void store.set(url, response)),
        match: (url: string) => Promise.resolve(store.get(url)?.clone()),
        delete: (url: string) => Promise.resolve(store.delete(url)),
      });
    },
    keys: () => Promise.resolve([...stores.keys()]),
    delete: (name: string) => Promise.resolve(stores.delete(name)),
  };
  let next = 0;
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    stores.clear();
    localStorage.clear();
    fetchMock.mockReset();
    vi.stubGlobal('caches', fakeCaches);
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:${next++}`);
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const ok = () => Promise.resolve(new Response(new Blob(['x']), { status: 200 }));
  const answer = (status: number) => Promise.resolve(new Response(null, { status }));

  it('keeps saved photos per account and tells when the network answered', async () => {
    const onNetwork = vi.fn();
    fetchMock.mockImplementation(ok);
    await new FrameImageCache('anna', { onNetwork }).load(item('a'), '/a');
    expect(onNetwork).toHaveBeenCalledOnce();
    expect([...stores.keys()]).toEqual([frameStorageKeys('anna').cache]);
    expect(new FrameImageCache('anna').saved.map(({ assetId }) => assetId)).toEqual(['a']);
    expect(new FrameImageCache('ben').saved).toEqual([]);
  });

  it('uses the saved copy when the server can’t be reached or fails, never when it refuses', async () => {
    fetchMock.mockImplementation(ok);
    await new FrameImageCache('anna').load(item('a'), '/a');

    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    const onOffline = vi.fn();
    await expect(new FrameImageCache('anna', { onOffline }).load(item('a'), '/a')).resolves.toMatch(/^blob:/);
    expect(onOffline).toHaveBeenCalledOnce();
    fetchMock.mockImplementation(() => answer(503));
    await expect(new FrameImageCache('anna').load(item('a'), '/a')).resolves.toMatch(/^blob:/);
    for (const status of [403, 404, 410]) {
      fetchMock.mockImplementation(() => answer(status));
      await expect(new FrameImageCache('anna').load(item('a'), '/a')).rejects.toMatchObject({ status });
    }
  });

  it('holds object URLs only for the photos it is told to keep, and none after release', async () => {
    fetchMock.mockImplementation(ok);
    const cache = new FrameImageCache('anna');
    for (const id of ['a', 'b', 'c']) {
      await cache.load(item(id), `/${id}`);
    }
    cache.keep(['c']);
    expect(cache.held).toBe(1);
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2);

    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    await expect(cache.load(item('a'), '/a', true)).resolves.toMatch(/^blob:/);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await expect(cache.loadSaved(item('b'))).resolves.toMatch(/^blob:/);

    cache.release();
    expect(cache.held).toBe(0);
    await expect(cache.loadSaved(item('a'))).rejects.toMatchObject({ name: 'AbortError' });
    expect(cache.held).toBe(0);
  });

  it('forgets an account, and a photo still loading can’t save it back', async () => {
    fetchMock.mockImplementation(ok);
    const cache = new FrameImageCache('anna');
    await cache.load(item('a'), '/a');
    await new FrameImageCache('ben').load(item('b'), '/b');

    let answer!: (response: Response) => void;
    fetchMock.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    const late = cache.load(item('c'), '/c');
    cache.forget();
    answer(new Response(new Blob(['x']), { status: 200 }));
    await expect(late).rejects.toMatchObject({ name: 'AbortError' });
    await Promise.resolve();
    expect(new FrameImageCache('anna').saved).toEqual([]);
    expect([...stores.keys()]).toEqual([frameStorageKeys('ben').cache]);
  });

  it('is cleared, favourites and all, by what a sign-out clears', async () => {
    fetchMock.mockImplementation(ok);
    await new FrameImageCache('anna').load(item('a'), '/a');
    await new FrameImageCache('ben').load(item('b'), '/b');
    frameFavorites.write('anna', ['a']);
    clearPrivateBrowserState();
    await vi.waitFor(() => expect(stores.size).toBe(0));
    expect(new FrameImageCache('anna').saved).toEqual([]);
    expect(new FrameImageCache('ben').saved).toEqual([]);
    expect(frameFavorites.read('anna')).toEqual([]);
  });
});

describe('frameFavorites', () => {
  it('keeps favourites per account', () => {
    frameFavorites.write('anna', new Set(['a', 'b']));
    expect(frameFavorites.read('anna')).toEqual(['a', 'b']);
    expect(frameFavorites.read('ben')).toEqual([]);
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
