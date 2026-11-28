import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseLock } from 'src/enum.js';
import { SCHEDULE_LOCK_INTERVAL_MS, ScheduleLock } from 'src/utils/schedule-lock.js';

describe(ScheduleLock.name, () => {
  const database = { tryLock: vi.fn(), holdsLock: vi.fn() };
  const logger = { error: vi.fn() };
  const setUp = vi.fn();
  const changed = vi.fn();
  const taken = vi.fn();
  const lost = vi.fn();
  const work = vi.fn();
  let sut: ScheduleLock<string>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetAllMocks();
    database.tryLock.mockResolvedValue(true);
    database.holdsLock.mockResolvedValue(true);
    work.mockResolvedValue(undefined);
    sut = new ScheduleLock<string>({
      database: database as never,
      logger: logger as never,
      lock: DatabaseLock.BackupSequence,
      setUp,
      changed,
      taken,
      lost,
    });
  });
  afterEach(async () => {
    await sut.stop();
    vi.useRealTimers();
  });
  const look = () => vi.advanceTimersByTimeAsync(SCHEDULE_LOCK_INTERVAL_MS);
  const tick = async () => {
    sut.tick(work);
    await vi.advanceTimersByTimeAsync(0);
  };

  it('sets the schedule up at once when the lock is free, and only once', async () => {
    await sut.start('config');
    expect(sut.held).toBe(true);
    await look();
    await look();
    expect(setUp).toHaveBeenCalledExactlyOnceWith('config');
    expect(taken).toHaveBeenCalledTimes(1);
    // the lock already held is never taken a second time, on another connection
    expect(database.tryLock).toHaveBeenCalledTimes(1);
  });

  it('asks again for a lock missed at start, and sets up with the configuration in force by then', async () => {
    database.tryLock.mockResolvedValue(false);
    await sut.start('old');
    expect(sut.update('new')).toBe(false);
    await look();
    expect(setUp).not.toHaveBeenCalled();
    await tick();
    expect(work).not.toHaveBeenCalled();

    database.tryLock.mockResolvedValue(true);
    await look();
    expect(setUp).toHaveBeenCalledExactlyOnceWith('new');
    expect(sut.update('newer')).toBe(true);
    await tick();
    expect(work).toHaveBeenCalledTimes(1);
  });

  it('does not work on a tick once another server took the lock, and does again when it is free', async () => {
    await sut.start('config');
    database.holdsLock.mockResolvedValue(false);
    database.tryLock.mockResolvedValue(false);
    await tick();
    expect(work).not.toHaveBeenCalled();
    expect(sut.held).toBe(false);
    expect(lost).toHaveBeenCalledTimes(1);

    database.tryLock.mockResolvedValue(true);
    await look();
    expect(setUp).toHaveBeenCalledTimes(1);
    expect(taken).toHaveBeenCalledTimes(2);
    await tick();
    expect(work).toHaveBeenCalledTimes(1);
  });

  it('takes the lock again on the tick when its connection was closed and nobody else has it', async () => {
    await sut.start('config');
    database.holdsLock.mockResolvedValue(false);
    await tick();
    expect(work).toHaveBeenCalledTimes(1);
    expect(lost).not.toHaveBeenCalled();
  });

  it('looks once when a tick and the timer come together', async () => {
    const answer = Promise.withResolvers<boolean>();
    database.tryLock.mockReturnValue(answer.promise);
    const started = sut.start('config');
    sut.tick(work);
    await look();
    answer.resolve(true);
    await started;
    expect(database.tryLock).toHaveBeenCalledTimes(1);
  });

  it('tries to set up again when that failed', async () => {
    database.tryLock.mockResolvedValueOnce(false);
    await sut.start('config');
    setUp.mockRejectedValueOnce(new Error('not yet'));
    await look();
    expect(logger.error).toHaveBeenCalled();
    expect(sut.ready).toBe(false);
    await look();
    expect(sut.ready).toBe(true);
    expect(taken).toHaveBeenCalledTimes(1);
  });

  it('runs the work of a taken lock again when that failed', async () => {
    database.tryLock.mockResolvedValueOnce(false);
    await sut.start('config');
    taken.mockRejectedValueOnce(new Error('not yet'));
    await look();
    expect(taken).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalled();
    await look();
    await look();
    expect(taken).toHaveBeenCalledTimes(2);
  });

  it('notices a lost lock while the work of the taken one has not finished', async () => {
    database.tryLock.mockResolvedValueOnce(false);
    await sut.start('config');
    const first = Promise.withResolvers<void>();
    taken.mockReturnValueOnce(first.promise);
    await look();
    await look();
    expect(taken).toHaveBeenCalledTimes(1);
    expect(sut.held).toBe(true);

    database.holdsLock.mockResolvedValue(false);
    database.tryLock.mockResolvedValue(false);
    const ending = Promise.withResolvers<void>();
    lost.mockReturnValueOnce(ending.promise);
    await look();
    expect(sut.held).toBe(false);
    expect(lost).toHaveBeenCalledTimes(1);
    await tick();
    expect(work).not.toHaveBeenCalled();

    // held again while the work of the loss has not ended: the looks and ticks go on, the new work waits
    database.tryLock.mockResolvedValue(true);
    await look();
    expect(sut.held).toBe(true);
    expect(sut.leaving).toBe(true);
    await tick();
    expect(work).toHaveBeenCalledTimes(1);
    expect(taken).toHaveBeenCalledTimes(1);
    ending.resolve();
    await look();
    expect(sut.leaving).toBe(false);
    expect(taken).toHaveBeenCalledTimes(2);

    // the earlier work ending late changes nothing
    first.resolve();
    await look();
    expect(taken).toHaveBeenCalledTimes(2);
  });

  it('follows a configuration saved while the schedule is being set up', async () => {
    const answer = Promise.withResolvers<void>();
    setUp.mockReturnValueOnce(answer.promise);
    const started = sut.start('old');
    await vi.advanceTimersByTimeAsync(0);
    expect(sut.update('new')).toBe(false);
    answer.resolve();
    await started;
    expect(setUp).toHaveBeenCalledExactlyOnceWith('old');
    expect(changed).toHaveBeenCalledExactlyOnceWith('new');
    expect(taken).toHaveBeenCalledExactlyOnceWith('new');
    expect(sut.update('newer')).toBe(true);
  });

  it('does nothing more after a shutdown, even for a lock that arrives late', async () => {
    const answer = Promise.withResolvers<boolean>();
    database.tryLock.mockResolvedValueOnce(false).mockReturnValue(answer.promise);
    await sut.start('config');
    await look();
    const stopped = sut.stop();
    answer.resolve(true);
    await stopped;
    await look();
    await tick();
    expect(setUp).not.toHaveBeenCalled();
    expect(work).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
