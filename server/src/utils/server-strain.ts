import { isLockContention } from 'src/queue/catalogue.js';

/**
 * Whether this server is keeping up with its own media work. A check or a conversion that ran out of time, a media
 * process killed from outside (usually for memory) and a database lock nobody got in time all say it is not, and the
 * iCloud sync then downloads less at once.
 */
// ponytail: one value per process. The sync and the media jobs share the worker process; a server that splits
// them over containers only sees the sync's own checks here. Put it in the database if that becomes common.
let strainedAt = 0;

export const noteServerStrain = () => {
  strainedAt = Date.now();
};

/** Notes a failure that says the server is behind, and no other: a photo over the size limit is not one. */
export const noteIfServerStrain = (error: unknown) => {
  if (isServerStrain(error)) noteServerStrain();
};

export const serverStrainedSince = (time: number) => strainedAt > time;

/** The messages are our own (the process and job deadlines, the image workers, ffprobe) and fluent-ffmpeg's. */
export const isServerStrain = (error: unknown) =>
  isLockContention(error) ||
  (error instanceof Error &&
    (error.name === 'TimeoutError' ||
      /deadline (exceeded|or lease expired)|stopped making progress|(killed with signal |child closed \()SIGKILL|exited with code null/.test(
        error.message,
      )));
