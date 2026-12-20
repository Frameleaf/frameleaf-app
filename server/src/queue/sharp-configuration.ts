import { availableParallelism, totalmem } from 'node:os';

/**
 * Default image children: one per two cores and per 4 GiB of the container's memory (its cgroup limit when it has
 * one), between 2 and 8 on 4 GiB+ hosts, or 1 on sub-4 GiB servers where two 1 GiB image children risk OOMing
 * alongside Postgres, ML, and FFmpeg during an initial library import.
 */
export const automaticSharpWorkers = (cpus = availableParallelism(), memory = containerMemory()) => {
  const floor = memory < 4 * 1024 ** 3 ? 1 : 2;
  return Math.min(8, Math.max(floor, Math.min(Math.floor(cpus / 2), Math.floor(memory / (4 * 1024 ** 3)))));
};

/**
 * Default surface budget of one image child: 3 GiB, which holds a 24-megapixel gain-map photo for an HDR edit or an
 * exact-size export, on a server with 8 GB or more; 1 GiB on a smaller one, where two children at 3 GiB could
 * exhaust it. An 8 GB machine reports a little under 8 GiB, so the line is drawn at 7.
 */
export const automaticSharpMaxBytes = (memory = containerMemory()) => (memory >= 7 * 1024 ** 3 ? 3 : 1) * 1024 ** 3;

export const containerMemory = () => {
  const limit = process.constrainedMemory?.() ?? 0;
  return limit > 0 && limit < totalmem() ? limit : totalmem();
};

export function sharpConfiguration(env: NodeJS.ProcessEnv = process.env) {
  const integer = (name: string, fallback: number, minimum: number, maximum: number) => {
    const value = env[name] === undefined ? fallback : Number(env[name]);
    if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
      throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
    }
    return value;
  };
  return {
    workers: integer('FRAMELEAF_SHARP_WORKERS', automaticSharpWorkers(), 1, 8),
    pending: integer('FRAMELEAF_SHARP_PENDING', 8, 0, 64),
    maxBytes: integer('FRAMELEAF_SHARP_MAX_BUFFER_BYTES', automaticSharpMaxBytes(), 64 * 1024 ** 2, 8 * 1024 ** 3),
    pendingBytes: integer('FRAMELEAF_SHARP_PENDING_BYTES', 1024 ** 3, 64 * 1024 ** 2, 4 * 1024 ** 3),
    maxPixels: integer('FRAMELEAF_SHARP_MAX_PIXELS', 200_000_000, 1_000_000, 1_000_000_000),
  };
}
