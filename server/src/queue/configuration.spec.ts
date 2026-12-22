import {
  JOB_CAPACITY_LIMIT,
  automaticDatabasePoolSize,
  automaticFfmpegConcurrency,
  automaticJobCapacity,
  readDatabasePoolSize,
  readFfmpegConcurrency,
  readQueueDeadlineProfiles,
} from 'src/queue/configuration.js';

describe('queue deadline profiles', () => {
  it('uses the agreed execution, inference, progress and cancellation defaults', () => {
    expect(readQueueDeadlineProfiles({})).toEqual({
      opaqueDeadline: 600_000,
      mlDeadline: 1_800_000,
      noProgressDeadline: 600_000,
      cancelGrace: 10_000,
      lease: 300_000,
    });
  });

  it('accepts explicit bounded millisecond settings independently', () => {
    expect(
      readQueueDeadlineProfiles({
        FRAMELEAF_JOB_DEADLINE_MS: '900000',
        FRAMELEAF_ML_DEADLINE_MS: '2400000',
        FRAMELEAF_JOB_IDLE_DEADLINE_MS: '1200000',
        FRAMELEAF_JOB_CANCEL_GRACE_MS: '20000',
        FRAMELEAF_JOB_LEASE_MS: '900000',
      }),
    ).toEqual({
      opaqueDeadline: 900_000,
      mlDeadline: 2_400_000,
      noProgressDeadline: 1_200_000,
      cancelGrace: 20_000,
      lease: 900_000,
    });
  });

  it.each(['', '0', '-1', '999', '1.5', 'Infinity', 'NaN', '1e6', '86400001', ' 1000 '])(
    'rejects invalid or unbounded values: %s',
    (value) => {
      for (const name of ['FRAMELEAF_JOB_DEADLINE_MS', 'FRAMELEAF_ML_DEADLINE_MS', 'FRAMELEAF_JOB_IDLE_DEADLINE_MS']) {
        expect(() => readQueueDeadlineProfiles({ [name]: value })).toThrow(name);
      }
    },
  );

  it.each(['59999', '3600001'])('refuses a lease too short to outlast slow renewals or unbounded: %s', (value) => {
    expect(() => readQueueDeadlineProfiles({ FRAMELEAF_JOB_LEASE_MS: value })).toThrow('FRAMELEAF_JOB_LEASE_MS');
  });

  it('refuses cancellation grace long enough to outlive the claim safety window', () => {
    expect(() => readQueueDeadlineProfiles({ FRAMELEAF_JOB_CANCEL_GRACE_MS: '30001' })).toThrow(
      'FRAMELEAF_JOB_CANCEL_GRACE_MS',
    );
  });
});

describe('memory-aware capacity and pool scaling', () => {
  const gib = 1024 ** 3;

  it.each([
    [2, 1.5, 1],
    [4, 2, 2],
    [8, 4, 4],
    [16, 8, 8],
    [16, 32, 16],
    [32, 64, 16],
  ])('bounds automaticJobCapacity(%i cores, %i GiB) to %i', (cpus, memoryGiB, expected) => {
    expect(automaticJobCapacity(cpus, memoryGiB * gib)).toBe(expected);
  });

  it.each([
    [4, 2, 1],
    [8, 3.5, 1],
    [4, 4, 1],
    [8, 8, 2],
    [16, 16, 4],
    [32, 64, 4],
  ])('bounds automaticFfmpegConcurrency(%i cores, %i GiB) to %i', (cpus, memoryGiB, expected) => {
    expect(automaticFfmpegConcurrency(cpus, memoryGiB * gib)).toBe(expected);
  });

  it('validates FRAMELEAF_FFMPEG_CONCURRENCY overrides', () => {
    expect(readFfmpegConcurrency({})).toBeUndefined();
    expect(readFfmpegConcurrency({ FRAMELEAF_FFMPEG_CONCURRENCY: '3' })).toBe(3);
    for (const invalid of ['0', '-1', '17', 'abc']) {
      expect(() => readFfmpegConcurrency({ FRAMELEAF_FFMPEG_CONCURRENCY: invalid })).toThrow(
        'FRAMELEAF_FFMPEG_CONCURRENCY',
      );
    }
  });

  it('sizes database pools by worker role and memory budget', () => {
    expect(automaticDatabasePoolSize('maintenance', 32 * gib)).toBe(6);
    expect(automaticDatabasePoolSize('admin', 32 * gib)).toBe(6);
    // FL-2212: Settings can raise job capacity to the limit without a restart, so every size gets the full pool
    expect(automaticDatabasePoolSize('microservices', 2 * gib)).toBe(JOB_CAPACITY_LIMIT + 4);
    expect(automaticDatabasePoolSize('api', 2 * gib)).toBe(10);
    expect(automaticDatabasePoolSize('api', 8 * gib)).toBe(16);
    expect(automaticDatabasePoolSize('api', 32 * gib)).toBe(24);
  });

  it('validates FRAMELEAF_DB_POOL_SIZE overrides', () => {
    expect(readDatabasePoolSize({})).toBeUndefined();
    expect(readDatabasePoolSize({ FRAMELEAF_DB_POOL_SIZE: '18' })).toBe(18);
    for (const invalid of ['0', '1', '65', 'nan']) {
      expect(() => readDatabasePoolSize({ FRAMELEAF_DB_POOL_SIZE: invalid })).toThrow('FRAMELEAF_DB_POOL_SIZE');
    }
  });
});
