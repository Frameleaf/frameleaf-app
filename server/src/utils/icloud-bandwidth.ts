const sleepWithAbort = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('Aborted'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('Aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });

/**
 * Parses `FRAMELEAF_ICLOUD_MAX_BYTES_PER_SEC` (or a configured byte-rate limit) into a positive integer
 * bytes/sec cap, returning undefined when unset, zero, or invalid.
 */
export const parseBandwidthLimitBytesPerSec = (raw: string | number | undefined): number | undefined => {
  if (raw === undefined || raw === '') {
    return undefined;
  }
  const value = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return Math.max(1, Math.floor(value));
};

/**
 * Resolves the process-wide iCloud download bandwidth cap from `FRAMELEAF_ICLOUD_MAX_BYTES_PER_SEC`
 * and/or `FRAMELEAF_ICLOUD_MAX_BANDWIDTH_MBPS` (megabits/sec). When both are set, the stricter cap wins.
 */
export const resolveGlobalBandwidthLimitBytesPerSec = (env: NodeJS.ProcessEnv = process.env): number | undefined => {
  const rawBytes = parseBandwidthLimitBytesPerSec(env.FRAMELEAF_ICLOUD_MAX_BYTES_PER_SEC);
  const rawMbps =
    env.FRAMELEAF_ICLOUD_MAX_BANDWIDTH_MBPS !== undefined && env.FRAMELEAF_ICLOUD_MAX_BANDWIDTH_MBPS !== ''
      ? Number(env.FRAMELEAF_ICLOUD_MAX_BANDWIDTH_MBPS)
      : undefined;
  const mbpsBytes =
    rawMbps !== undefined && Number.isFinite(rawMbps) && rawMbps > 0
      ? Math.max(1, Math.floor((rawMbps * 1_000_000) / 8))
      : undefined;
  if (rawBytes !== undefined && mbpsBytes !== undefined) {
    return Math.min(rawBytes, mbpsBytes);
  }
  return rawBytes ?? mbpsBytes;
};

const bucketCapacity = (rateBytesPerSec: number): number =>
  Math.max(64 * 1024, Math.min(rateBytesPerSec, 4 * 1024 * 1024));

/**
 * Abort-aware token bucket for throttling byte throughput across concurrent transfers.
 * Callers reserve tokens synchronously before awaiting any required pacing delay, so concurrent
 * downloads share a single cap smoothly without overshooting or starving one another.
 */
export class TokenBucket {
  private rate: number;
  private capacity: number;
  private tokens: number;
  private lastRefillAt: number;

  constructor(
    rateBytesPerSec: number,
    private readonly now: () => number = () => performance.now(),
  ) {
    this.rate = Math.max(1, Math.floor(rateBytesPerSec));
    this.capacity = bucketCapacity(this.rate);
    this.tokens = this.capacity;
    this.lastRefillAt = this.now();
  }

  setRate(rateBytesPerSec: number): void {
    const next = Math.max(1, Math.floor(rateBytesPerSec));
    if (next === this.rate) {
      return;
    }
    this.refill();
    this.rate = next;
    this.capacity = bucketCapacity(next);
    this.tokens = Math.min(this.tokens, this.capacity);
  }

  private refill(): void {
    const current = this.now();
    const elapsedSeconds = Math.max(0, (current - this.lastRefillAt) / 1000);
    if (elapsedSeconds > 0) {
      this.tokens = Math.min(this.capacity, this.tokens + elapsedSeconds * this.rate);
      this.lastRefillAt = current;
    }
  }

  async acquire(bytes: number, signal?: AbortSignal): Promise<void> {
    if (bytes <= 0) {
      return;
    }
    if (signal?.aborted) {
      throw signal.reason ?? new Error('Aborted');
    }
    this.refill();
    this.tokens -= bytes;
    if (this.tokens >= 0) {
      return;
    }
    const waitMs = Math.ceil((-this.tokens / this.rate) * 1000);
    try {
      await sleepWithAbort(waitMs, signal);
    } catch (error) {
      // Refund the unspent reservation on abort so sibling transfers are not penalized.
      this.refill();
      this.tokens = Math.min(this.capacity, this.tokens + bytes);
      throw error;
    }
  }
}

/**
 * Coordinates process-wide (`FRAMELEAF_ICLOUD_MAX_BYTES_PER_SEC`) and optional per-connection
 * bandwidth caps for iCloud staging downloads.
 */
export class ICloudBandwidthLimiter {
  private globalBucket?: TokenBucket;
  private readonly scopedBuckets = new Map<string, TokenBucket>();

  constructor(private readonly now: () => number = () => performance.now()) {}

  async acquire(bytes: number, signal?: AbortSignal, scoped?: { key: string; bytesPerSec: number }): Promise<void> {
    if (bytes <= 0) {
      return;
    }
    const envRate = resolveGlobalBandwidthLimitBytesPerSec();
    if (envRate !== undefined) {
      if (this.globalBucket) {
        this.globalBucket.setRate(envRate);
      } else {
        this.globalBucket = new TokenBucket(envRate, this.now);
      }
      await this.globalBucket.acquire(bytes, signal);
    } else {
      this.globalBucket = undefined;
    }

    const scopedRate = scoped ? parseBandwidthLimitBytesPerSec(scoped.bytesPerSec) : undefined;
    if (scoped && scopedRate !== undefined) {
      let bucket = this.scopedBuckets.get(scoped.key);
      if (bucket) {
        bucket.setRate(scopedRate);
      } else {
        if (this.scopedBuckets.size >= 256) {
          const oldest = this.scopedBuckets.keys().next().value;
          if (oldest !== undefined) {
            this.scopedBuckets.delete(oldest);
          }
        }
        bucket = new TokenBucket(scopedRate, this.now);
        this.scopedBuckets.set(scoped.key, bucket);
      }
      await bucket.acquire(bytes, signal);
    } else if (scoped) {
      this.scopedBuckets.delete(scoped.key);
    }
  }
}
