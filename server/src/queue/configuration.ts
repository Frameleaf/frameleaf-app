import { availableParallelism } from 'node:os';
// eslint-disable-next-line no-restricted-imports -- Manager's tests load this file under plain Node, without the server's aliases.
import { containerMemory } from './sharp-configuration.js';
/** Deadlines are process-wide so the executor and independent coordinator agree. */
export const readQueueDeadlineProfiles = (env: NodeJS.ProcessEnv = process.env) => {
  const finiteMilliseconds = (name: string, fallback: number, maximum = 86_400_000): number => {
    const raw = env[name];
    if (raw === undefined) return fallback;
    const value = Number(raw);
    if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(value) || value < 1000 || value > maximum) {
      // Name the setting, never log arbitrary environment contents.
      throw new Error(`${name} must be an integer number of milliseconds between 1000 and ${maximum}`);
    }
    return value;
  };
  return Object.freeze({
    opaqueDeadline: finiteMilliseconds('FRAMELEAF_JOB_DEADLINE_MS', 600_000),
    mlDeadline: finiteMilliseconds('FRAMELEAF_ML_DEADLINE_MS', 1_800_000),
    noProgressDeadline: finiteMilliseconds('FRAMELEAF_JOB_IDLE_DEADLINE_MS', 600_000),
    // Keep cancellation below the lease so fencing precedes possible recovery.
    cancelGrace: finiteMilliseconds('FRAMELEAF_JOB_CANCEL_GRACE_MS', 10_000, 30_000),
    // How long a job survives without a successful renewal. A database backup on spinning NAS disks can starve
    // renewals for over a minute, and that must not abort the backup; a crashed worker's jobs wait this long to rerun.
    lease: leaseMilliseconds(),
  });

  function leaseMilliseconds() {
    const lease = finiteMilliseconds('FRAMELEAF_JOB_LEASE_MS', 300_000, 3_600_000);
    if (lease < 60_000) throw new Error('FRAMELEAF_JOB_LEASE_MS must be at least 60000 milliseconds');
    return lease;
  }
};

export const JOB_CAPACITY_LIMIT = 32;
/** Automatic job capacity: bounded by both CPU cores and container RAM (1 GiB per slot), between 1 and 16. */
export const automaticJobCapacity = (cpus = availableParallelism(), memory = containerMemory()) =>
  Math.max(1, Math.min(cpus, Math.floor(memory / 1024 ** 3), 16));
export const clampJobCapacity = (value: number) => Math.min(JOB_CAPACITY_LIMIT, Math.max(1, Math.trunc(value)));

/** FL-1265: `FRAMELEAF_JOB_CAPACITY` sets how many jobs run at once and overrides the Settings value. */
export const readJobCapacity = (env: NodeJS.ProcessEnv = process.env): number | undefined => {
  const raw = env.FRAMELEAF_JOB_CAPACITY;
  if (raw === undefined || raw === '') return undefined;
  const value = Number(raw);
  if (!/^[1-9]\d*$/.test(raw) || value > JOB_CAPACITY_LIMIT) {
    throw new Error(`FRAMELEAF_JOB_CAPACITY must be an integer between 1 and ${JOB_CAPACITY_LIMIT}`);
  }
  return value;
};

export const FFMPEG_CONCURRENCY_LIMIT = 16;
/** Concurrent FFmpeg transcodes bounded by both CPU and container RAM so encodes do not OOM small servers. */
export const automaticFfmpegConcurrency = (cpus = availableParallelism(), memory = containerMemory()): number => {
  if (memory < 4 * 1024 ** 3) return 1;
  return Math.min(4, Math.max(1, Math.min(Math.floor(cpus / 2), Math.floor(memory / (4 * 1024 ** 3)))));
};

export const readFfmpegConcurrency = (env: NodeJS.ProcessEnv = process.env): number | undefined => {
  const raw = env.FRAMELEAF_FFMPEG_CONCURRENCY;
  if (raw === undefined || raw === '') return undefined;
  const value = Number(raw);
  if (!/^[1-9]\d*$/.test(raw) || value > FFMPEG_CONCURRENCY_LIMIT) {
    throw new Error(`FRAMELEAF_FFMPEG_CONCURRENCY must be an integer between 1 and ${FFMPEG_CONCURRENCY_LIMIT}`);
  }
  return value;
};

export type DatabasePoolRole = 'api' | 'microservices' | 'maintenance' | 'admin';
export const DATABASE_POOL_SIZE_MIN = 2;
export const DATABASE_POOL_SIZE_MAX = 64;

/** Role- and memory-aware PostgreSQL pool sizing so multi-worker setups stay well within max_connections. */
export const automaticDatabasePoolSize = (role: DatabasePoolRole, memory: number = containerMemory()): number => {
  switch (role) {
    case 'maintenance':
    case 'admin': {
      return 6;
    }
    case 'microservices': {
      // The job.capacity setting is applied live, up to the limit, so the pool is sized for the limit and not for the
      // capacity at startup (FL-2212). postgres.js opens a connection only when one is needed.
      return JOB_CAPACITY_LIMIT + 4;
    }
    case 'api': {
      return Math.min(24, Math.max(10, Math.floor(memory / (512 * 1024 ** 2))));
    }
  }
};

export const readDatabasePoolSize = (env: NodeJS.ProcessEnv = process.env): number | undefined => {
  const raw = env.FRAMELEAF_DB_POOL_SIZE;
  if (raw === undefined || raw === '') return undefined;
  const value = Number(raw);
  if (!/^[1-9]\d*$/.test(raw) || value < DATABASE_POOL_SIZE_MIN || value > DATABASE_POOL_SIZE_MAX) {
    throw new Error(
      `FRAMELEAF_DB_POOL_SIZE must be an integer between ${DATABASE_POOL_SIZE_MIN} and ${DATABASE_POOL_SIZE_MAX}`,
    );
  }
  return value;
};
