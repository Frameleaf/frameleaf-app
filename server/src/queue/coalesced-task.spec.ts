import { coalescedTask, costReusedRead } from 'src/queue/coalesced-task.js';

describe('coalesced queue ticks', () => {
  it('remembers a settlement received during a running tick without overlapping dispatch', async () => {
    let release!: () => void;
    const first = new Promise<void>((resolve) => (release = resolve));
    let visits = 0;
    let active = 0;
    let maximumActive = 0;
    const request = coalescedTask(async () => {
      active++;
      maximumActive = Math.max(maximumActive, active);
      visits++;
      if (visits === 1) await first;
      active--;
    });
    const pending = request();
    void request();
    void request();
    release();
    await pending;
    expect(visits).toBe(2);
    expect(maximumActive).toBe(1);
    await request();
    expect(visits).toBe(3);
  });

  it('stops after useful work and can run again after a failed visit', async () => {
    let visits = 0;
    const request = coalescedTask(() =>
      ++visits === 1 ? Promise.reject(new Error('database unavailable')) : Promise.resolve(),
    );
    await expect(request()).rejects.toThrow('database unavailable');
    await request();
    expect(visits).toBe(2);
    await Promise.resolve();
    expect(visits).toBe(2);
  });
});

describe('cost-reused reads', () => {
  it('shares a read in flight, reuses it for ten times its cost, then reads again', async () => {
    let clock = 0;
    let release!: (value: string) => void;
    const load = vi.fn((key: { take: number }) =>
      key.take === 25 && load.mock.calls.length === 1
        ? new Promise<string>((resolve) => (release = resolve))
        : Promise.resolve('fresh'),
    );
    const read = costReusedRead(load, { now: () => clock });

    const first = read({ take: 25 });
    const second = read({ take: 25 });
    clock = 12_000; // the recount took 12 s
    release('counted');
    await expect(first).resolves.toBe('counted');
    await expect(second).resolves.toBe('counted');
    expect(load).toHaveBeenCalledTimes(1);

    clock = 12_000 + 119_000; // still inside 10 × 12 s
    await expect(read({ take: 25 })).resolves.toBe('counted');
    expect(load).toHaveBeenCalledTimes(1);

    clock = 12_000 + 120_000;
    await expect(read({ take: 25 })).resolves.toBe('fresh');
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('never reuses a result that `reusable` turns down, however slow', async () => {
    let clock = 0;
    const load = vi.fn(() => {
      clock += 5000;
      return Promise.resolve({ active: 0, waiting: 0 });
    });
    const read = costReusedRead(load, { now: () => clock, reusable: (run) => run.active + run.waiting > 0 });
    await read('metadata');
    await read('metadata');
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('keeps reads for different keys apart and never reuses a failed read', async () => {
    const load = vi.fn().mockRejectedValueOnce(new Error('lock timeout')).mockResolvedValue('ok');
    const read = costReusedRead(load, { now: () => 0 });
    await expect(read({ take: 25, skip: 0 })).rejects.toThrow('lock timeout');
    await expect(read({ take: 25, skip: 0 })).resolves.toBe('ok');
    await expect(read({ take: 25, skip: 25 })).resolves.toBe('ok');
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('forgets every reuse on clear, including a read still in flight', async () => {
    let clock = 0;
    let release!: (value: string) => void;
    const load = vi
      .fn()
      .mockImplementationOnce(() => new Promise<string>((resolve) => (release = resolve)))
      .mockResolvedValue('after the change');
    const read = costReusedRead(load, { now: () => clock });
    const inFlight = read({ take: 25 });
    read.clear(); // a cancel lands while the slow count is running
    clock = 12_000;
    release('before the change');
    await expect(inFlight).resolves.toBe('before the change');
    await expect(read({ take: 25 })).resolves.toBe('after the change');
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('gives a result that no longer holds to nobody, and those waiting share one new read', async () => {
    let clock = 0;
    let state = 'before';
    const releases: (() => void)[] = [];
    const load = vi.fn(async () => {
      const value = state;
      await new Promise<void>((resolve) => {
        releases.push(resolve);
      });
      clock += 5000;
      return value;
    });
    const read = costReusedRead(load, { now: () => clock, current: (value) => Promise.resolve(value === state) });

    const first = read({});
    state = 'after'; // changed while the slow read runs
    const waiting = [read({}), read({})];
    releases[0]();
    await expect(first).resolves.toBe('before'); // asked before the change
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    releases[1]();
    await expect(Promise.all(waiting)).resolves.toEqual(['after', 'after']);
    expect(load).toHaveBeenCalledTimes(2);

    await expect(read({})).resolves.toBe('after'); // still holds, so reused
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('never reuses a cheap read, so a change made just before shows at once', async () => {
    let clock = 0;
    const load = vi.fn(() => {
      clock += 20;
      return Promise.resolve(clock);
    });
    const read = costReusedRead(load, { now: () => clock });
    await expect(read({})).resolves.toBe(20);
    await expect(read({})).resolves.toBe(40);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('does not keep a reread that was cheap', async () => {
    let time = 0;
    let cost = 1000;
    let version = 0;
    const read = costReusedRead(
      () => {
        time += cost;
        return Promise.resolve(++version);
      },
      {
        minCostMs: 100,
        factor: 0,
        now: () => time,
        current: () => Promise.resolve(false),
        presentable: () => Promise.resolve(true),
      },
    );
    await expect(read('all')).resolves.toBe(1);
    cost = 1;
    await expect(read('all')).resolves.toBe(1); // shown, and read again behind it
    await new Promise((resolve) => setImmediate(resolve));
    await expect(read('all')).resolves.toBe(3);
  });

  it('starts no reread for a result that was replaced while it was being checked', async () => {
    const checks: PromiseWithResolvers<void>[] = [];
    let loads = 0;
    const read = costReusedRead(() => Promise.resolve(++loads), {
      minCostMs: 0,
      factor: 0,
      current: () => Promise.resolve(false),
      presentable: async () => {
        const check = Promise.withResolvers<void>();
        checks.push(check);
        await check.promise;
        return true;
      },
    });
    await read('all');
    const early = read('all');
    const late = read('all');
    await vi.waitFor(() => expect(checks).toHaveLength(2));
    checks[0].resolve();
    await early;
    await new Promise((resolve) => setImmediate(resolve));
    expect(loads).toBe(2);
    checks[1].resolve();
    await late;
    expect(loads).toBe(2);
  });

  it('never answers with a reread begun before the caller asked, when what it asks about was hidden since', async () => {
    let shown = ['private', 'holiday'];
    const gates: PromiseWithResolvers<void>[] = [];
    const checks: PromiseWithResolvers<void>[] = [];
    let holdChecks = false;
    const read = costReusedRead(
      async () => {
        const rows = [...shown];
        const gate = Promise.withResolvers<void>();
        gates.push(gate);
        await gate.promise;
        return { rows };
      },
      {
        minCostMs: 0,
        factor: 0,
        current: () => Promise.resolve(false),
        presentable: async ({ rows }) => {
          if (holdChecks) {
            const check = Promise.withResolvers<void>();
            checks.push(check);
            await check.promise;
          }
          return rows.every((row) => shown.includes(row));
        },
      },
    );
    const first = read('all');
    gates[0].resolve();
    await first;
    await read('all'); // shown, and read again behind it
    await vi.waitFor(() => expect(gates).toHaveLength(2));

    shown = ['holiday'];
    holdChecks = true;
    const asked = read('all');
    await vi.waitFor(() => expect(checks).toHaveLength(1));
    gates[1].resolve(); // the reread from before the change lands while this caller is being checked
    await new Promise((resolve) => setImmediate(resolve));
    holdChecks = false;
    checks[0].resolve();
    await vi.waitFor(() => expect(gates).toHaveLength(3));
    gates[2].resolve();

    await expect(asked).resolves.toEqual({ rows: ['holiday'] });
  });

  it('shows a result that is out of date but presentable, and reads it again behind it', async () => {
    let clock = 0;
    let state = 'before';
    let hidden = false;
    const load = vi.fn(() => {
      clock += 5000;
      return Promise.resolve(state);
    });
    const read = costReusedRead(load, {
      now: () => clock,
      current: (value) => Promise.resolve(value === state),
      presentable: () => Promise.resolve(!hidden),
    });
    await read({});
    state = 'after';
    await expect(read({})).resolves.toBe('before');
    expect(load).toHaveBeenCalledTimes(1); // just counted: not again within ten times its cost

    clock += 50_000;
    await expect(read({})).resolves.toBe('before');
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    await expect(read({})).resolves.toBe('after');

    state = 'without the locked photo';
    hidden = true;
    await expect(read({})).resolves.toBe('without the locked photo');
    expect(load).toHaveBeenCalledTimes(3);
  });
});
