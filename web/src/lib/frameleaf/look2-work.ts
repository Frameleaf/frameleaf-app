/** Which part of 2.0's Background Work a feature belongs in (FL-2491, prototype `jobs2.mjs` `features2`). */
export type WorkGroup = 'now' | 'waiting' | 'done';

export const workGroup = ({
  running,
  left,
  paused,
  unknown,
}: {
  running: boolean;
  left: number;
  paused: boolean;
  /** Counts that could not be read are never filed under "Up to Date". */
  unknown: boolean;
}): WorkGroup => (running ? 'now' : left > 0 || paused || unknown ? 'waiting' : 'done');

/** Never a full bar while there is work left. */
export const workPercent = (done: number, left: number) =>
  left === 0 ? 100 : Math.min(99, Math.floor((done / (done + left)) * 100));
