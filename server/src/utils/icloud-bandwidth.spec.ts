import {
  ICloudBandwidthLimiter,
  TokenBucket,
  allowsParallelSegmentsForBandwidth,
  effectiveBandwidthConcurrencyCap,
  parseBandwidthLimitBytesPerSec,
  resolveGlobalBandwidthLimitBytesPerSec,
} from 'src/utils/icloud-bandwidth.js';

describe('icloud-bandwidth', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it('parses valid positive bandwidth caps and ignores invalid or zero values', () => {
    expect(parseBandwidthLimitBytesPerSec(undefined)).toBeUndefined();
    expect(parseBandwidthLimitBytesPerSec('')).toBeUndefined();
    expect(parseBandwidthLimitBytesPerSec('0')).toBeUndefined();
    expect(parseBandwidthLimitBytesPerSec('-100')).toBeUndefined();
    expect(parseBandwidthLimitBytesPerSec('not-a-number')).toBeUndefined();
    expect(parseBandwidthLimitBytesPerSec('1048576.9')).toBe(1_048_576);
    expect(parseBandwidthLimitBytesPerSec(512_000)).toBe(512_000);
  });

  it('throttles bursts past bucket capacity and cancels cleanly on abort', async () => {
    vi.useFakeTimers();
    const bucket = new TokenBucket(100_000, () => Date.now());
    // Initial capacity for 100 KB/s is 100 KB; first 100 KB passes immediately.
    await bucket.acquire(100_000);
    // Next 50 KB requires 500 ms refill.
    let resolved = false;
    const pending = bucket.acquire(50_000).then(() => {
      resolved = true;
    });
    await vi.advanceTimersByTimeAsync(499);
    expect(resolved).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(resolved).toBe(true);

    // An aborted acquire rejects immediately and refunds its tokens.
    const controller = new AbortController();
    const aborted = bucket.acquire(100_000, controller.signal);
    controller.abort(new Error('cancelled'));
    await expect(aborted).rejects.toThrow('cancelled');
  });

  it('applies both env-wide and per-connection caps via ICloudBandwidthLimiter', async () => {
    vi.useFakeTimers();
    vi.stubEnv('FRAMELEAF_ICLOUD_MAX_BYTES_PER_SEC', '200000');
    const limiter = new ICloudBandwidthLimiter(() => Date.now());
    // Burst up to capacity passes immediately.
    await limiter.acquire(100_000, undefined, { key: 'conn-1', bytesPerSec: 100_000 });
    // Another 50 KB hits the 100 KB/s per-connection cap (500 ms wait).
    let done = false;
    const wait = limiter.acquire(50_000, undefined, { key: 'conn-1', bytesPerSec: 100_000 }).then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(499);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await wait;
    expect(done).toBe(true);
  });

  it('resolves FRAMELEAF_ICLOUD_MAX_BANDWIDTH_MBPS and picks the stricter cap when both env vars are set', () => {
    expect(resolveGlobalBandwidthLimitBytesPerSec({})).toBeUndefined();
    expect(resolveGlobalBandwidthLimitBytesPerSec({ FRAMELEAF_ICLOUD_MAX_BANDWIDTH_MBPS: '80' })).toBe(10_000_000);
    expect(resolveGlobalBandwidthLimitBytesPerSec({ FRAMELEAF_ICLOUD_MAX_BANDWIDTH_MBPS: '0' })).toBeUndefined();
    expect(
      resolveGlobalBandwidthLimitBytesPerSec({
        FRAMELEAF_ICLOUD_MAX_BYTES_PER_SEC: '5000000',
        FRAMELEAF_ICLOUD_MAX_BANDWIDTH_MBPS: '80',
      }),
    ).toBe(5_000_000);
    expect(
      resolveGlobalBandwidthLimitBytesPerSec({
        FRAMELEAF_ICLOUD_MAX_BYTES_PER_SEC: '20000000',
        FRAMELEAF_ICLOUD_MAX_BANDWIDTH_MBPS: '80',
      }),
    ).toBe(10_000_000);
  });

  it('refunds global tokens when the scoped bucket wait is aborted', async () => {
    vi.useFakeTimers();
    vi.stubEnv('FRAMELEAF_ICLOUD_MAX_BYTES_PER_SEC', '200000');
    const limiter = new ICloudBandwidthLimiter(() => Date.now());
    // Consume the scoped bucket's initial burst capacity (64 KiB) while leaving global tokens plentiful.
    await limiter.acquire(64 * 1024, undefined, { key: 'conn-1', bytesPerSec: 10_000 });
    // Now request 64 KiB on conn-1: global passes immediately, scoped sleeps and gets aborted.
    const controller = new AbortController();
    const pending = limiter.acquire(64 * 1024, controller.signal, { key: 'conn-1', bytesPerSec: 10_000 });
    controller.abort(new Error('scoped-aborted'));
    await expect(pending).rejects.toThrow('scoped-aborted');

    // Sibling connection should still have the full remaining global burst (200_000 - 65_536 = 134_464 bytes)
    // immediately without waiting, proving the aborted scoped wait refunded global tokens.
    let siblingDone = false;
    const sibling = limiter.acquire(130_000, undefined, { key: 'conn-2', bytesPerSec: 200_000 }).then(() => {
      siblingDone = true;
    });
    await Promise.resolve();
    await sibling;
    expect(siblingDone).toBe(true);
  });

  it('caps effective concurrency and disables parallel segments under low bandwidth limits', () => {
    expect(allowsParallelSegmentsForBandwidth(undefined)).toBe(true);
    expect(allowsParallelSegmentsForBandwidth(1_250_000)).toBe(true); // 10 Mbps
    expect(allowsParallelSegmentsForBandwidth(1_000_000)).toBe(false); // 8 Mbps
    expect(allowsParallelSegmentsForBandwidth(125_000)).toBe(false); // 1 Mbps

    expect(effectiveBandwidthConcurrencyCap(undefined, 100)).toBe(100);
    expect(effectiveBandwidthConcurrencyCap(125_000, 100)).toBe(1); // 1 Mbps -> 1 stream
    expect(effectiveBandwidthConcurrencyCap(625_000, 100)).toBe(4); // 5 Mbps -> 4 streams
    expect(effectiveBandwidthConcurrencyCap(12_500_000, 10)).toBe(10); // respects lower requested concurrency
  });
});
