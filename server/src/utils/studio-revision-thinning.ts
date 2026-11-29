/** One stored revision, as much of it as thinning needs. */
export type StudioRevisionThinningRow = {
  revision: number;
  createdAt: Date;
  graphBytes: number;
  /** Named by something else (a restore, comment, export, job...), so it must stay. */
  referenced: boolean;
};

export type StudioRevisionThinningLimits = { maxCount: number; maxBytes: number };

/** The newest autosaves always kept, while they use no more than half of the byte budget. */
export const STUDIO_REVISION_KEEP_RECENT = 50;
/** How far below a crossed limit thinning goes, so a full history is not thinned on every save. */
const HEADROOM = 0.05;

/**
 * Which plain autosaves to drop so that one more revision of `addedBytes` fits a project's history.
 *
 * Nothing is dropped while the new revision fits. The first revision, the head, the newest
 * autosaves and every referenced revision always stay. The others go one at a time: the one whose
 * removal leaves the smallest hole for its age, so dense old bursts thin first and the history
 * stays spread over the project's whole life. Returns null when the room cannot be made, so that
 * nothing is dropped for a save that would be refused anyway.
 *
 * `rows` is in revision order, oldest first.
 */
export const planStudioRevisionThinning = (
  rows: readonly StudioRevisionThinningRow[],
  addedBytes: number,
  { maxCount, maxBytes }: StudioRevisionThinningLimits,
): number[] | null => {
  let count = rows.length + 1;
  let bytes = rows.reduce((sum, row) => sum + row.graphBytes, addedBytes);
  const countTarget = count > maxCount ? Math.floor(maxCount * (1 - HEADROOM)) : maxCount;
  const bytesTarget = bytes > maxBytes ? Math.floor(maxBytes * (1 - HEADROOM)) : maxBytes;

  const keep = new Set<number>();
  let recentBytes = 0;
  for (const row of rows.slice(-STUDIO_REVISION_KEEP_RECENT).toReversed()) {
    recentBytes += row.graphBytes;
    if (keep.size > 0 && recentBytes > maxBytes / 2) break;
    keep.add(row.revision);
  }
  if (rows.length > 0) keep.add(rows[0].revision);

  const head = rows.at(-1);
  const left = [...rows];
  const dropped: number[] = [];
  while (head && (count > countTarget || bytes > bytesTarget)) {
    let chosen = -1;
    let chosenHole = Infinity;
    let chosenGap = Infinity;
    for (let index = 1; index < left.length - 1; index++) {
      const row = left[index];
      if (row.referenced || keep.has(row.revision)) continue;
      const [before, after] = [left[index - 1], left[index + 1]];
      const age = Math.max(1, head.createdAt.getTime() - row.createdAt.getTime());
      const hole = Math.max(0, after.createdAt.getTime() - before.createdAt.getTime()) / age;
      // Saves at the same instant fall back to their distance in the history.
      const gap = (after.revision - before.revision) / Math.max(1, head.revision - row.revision);
      if (hole < chosenHole || (hole === chosenHole && gap < chosenGap)) {
        chosen = index;
        chosenHole = hole;
        chosenGap = gap;
      }
    }
    if (chosen === -1) break;
    const [row] = left.splice(chosen, 1);
    dropped.push(row.revision);
    count--;
    bytes -= row.graphBytes;
  }
  // Short of the headroom is fine; short of the limit is not.
  return count > maxCount || bytes > maxBytes ? null : dropped;
};
