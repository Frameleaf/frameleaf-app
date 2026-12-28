import { EventEmitter } from 'node:events';
import { performance } from 'node:perf_hooks';
import { QUEUE_CHANNEL, pgChannelNotifications, queueNotifications } from 'src/queue/notifications.js';

type FakeClient = EventEmitter & {
  query: ReturnType<typeof vi.fn>;
  release: ReturnType<typeof vi.fn>;
};

const makeClient = (queryImpl?: (sql: string) => Promise<unknown>): FakeClient =>
  Object.assign(new EventEmitter(), {
    query: vi.fn(queryImpl ?? (() => Promise.resolve())),
    release: vi.fn(),
  });

describe('pgChannelNotifications', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('tracks live LISTEN health, clears subscribed on socket error/end, and reconnects on retry', async () => {
    vi.useFakeTimers();
    vi.spyOn(performance, 'now').mockImplementation(() => Date.now());

    const first = makeClient();
    const second = makeClient();
    const pool = {
      connect: vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second),
      end: vi.fn().mockResolvedValue(undefined),
    };
    const wake = vi.fn();
    const subscribedEvents: boolean[] = [];

    const handle = pgChannelNotifications(pool as never, 'frameleaf_test', wake, {
      retryMs: 10_000,
      onSubscribed: (value) => {
        subscribedEvents.push(value);
      },
    });

    expect(handle.isSubscribed()).toBe(false);
    handle.connect();
    await vi.advanceTimersByTimeAsync(0);

    expect(handle.isSubscribed()).toBe(true);
    expect(first.query).toHaveBeenCalledWith('LISTEN "frameleaf_test"');
    expect(subscribedEvents).toEqual([true]);
    expect(wake).toHaveBeenCalledTimes(1);

    // Incoming notification wakes the caller immediately.
    first.emit('notification', { channel: 'frameleaf_test', payload: '' });
    expect(wake).toHaveBeenCalledTimes(2);

    // Socket drop immediately clears `isSubscribed()` and notifies callers to restore short fallback polling.
    first.emit('error', new Error('connection terminated'));
    first.emit('end');
    expect(handle.isSubscribed()).toBe(false);
    expect(subscribedEvents).toEqual([true, false]);
    expect(first.release).toHaveBeenCalledExactlyOnceWith(true);

    // Before retry window elapses, connect() stays rate-limited.
    handle.connect();
    await vi.advanceTimersByTimeAsync(0);
    expect(pool.connect).toHaveBeenCalledTimes(1);

    // After retry window elapses, connect() acquires a fresh client, re-LISTENs, and wakes again.
    await vi.advanceTimersByTimeAsync(10_000);
    handle.connect();
    await vi.advanceTimersByTimeAsync(0);
    expect(pool.connect).toHaveBeenCalledTimes(2);
    expect(handle.isSubscribed()).toBe(true);
    expect(subscribedEvents).toEqual([true, false, true]);
    expect(wake).toHaveBeenCalledTimes(3);

    await handle.close();
    expect(handle.isSubscribed()).toBe(false);
    expect(subscribedEvents).toEqual([true, false, true, false]);
    expect(second.release).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('keeps isSubscribed false when LISTEN fails and retries cleanly after the retry window', async () => {
    vi.useFakeTimers();
    vi.spyOn(performance, 'now').mockImplementation(() => Date.now());

    const failing = makeClient(() => Promise.reject(new Error('listen failed')));
    const healthy = makeClient();
    const pool = {
      connect: vi.fn().mockResolvedValueOnce(failing).mockResolvedValueOnce(healthy),
      end: vi.fn().mockResolvedValue(undefined),
    };
    const wake = vi.fn();
    const onSubscribed = vi.fn();

    const handle = pgChannelNotifications(pool as never, QUEUE_CHANNEL, wake, { retryMs: 5000, onSubscribed });
    handle.connect();
    await vi.advanceTimersByTimeAsync(0);

    expect(handle.isSubscribed()).toBe(false);
    expect(onSubscribed).not.toHaveBeenCalled();
    expect(failing.release).toHaveBeenCalledExactlyOnceWith(true);

    await vi.advanceTimersByTimeAsync(5000);
    handle.connect();
    await vi.advanceTimersByTimeAsync(0);

    expect(handle.isSubscribed()).toBe(true);
    expect(onSubscribed).toHaveBeenCalledExactlyOnceWith(true);
    expect(wake).toHaveBeenCalledTimes(1);

    await handle.close();
  });

  it('keeps isSubscribed conservatively false for legacy postgres.js function clients while still delivering wakes', async () => {
    let onMessage: (() => void) | undefined;
    // postgres.js returns a callable tagged-template function with `.listen` and `.end` attached.
    const legacyClient = Object.assign(() => Promise.resolve([]), {
      listen: vi.fn((_channel: string, cb: () => void, onConnected: () => void) => {
        onMessage = cb;
        onConnected();
        return Promise.resolve();
      }),
      end: vi.fn().mockResolvedValue(undefined),
    });
    const wake = vi.fn();
    const handle = queueNotifications(legacyClient, wake);
    handle.connect();
    await Promise.resolve();

    expect(handle.isSubscribed()).toBe(false);
    expect(wake).toHaveBeenCalledTimes(1);
    onMessage?.();
    expect(wake).toHaveBeenCalledTimes(2);

    await handle.close();
    expect(legacyClient.end).toHaveBeenCalledWith({ timeout: 1 });
  });
});
