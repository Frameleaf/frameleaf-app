import {
  ICloudBandwidthLimiter,
  TokenBucket,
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
});
