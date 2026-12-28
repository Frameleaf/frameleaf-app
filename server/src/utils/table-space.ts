/**
 * FL-2475: the tables whose rows come and go fastest. Deleted rows leave space that autovacuum keeps reusable but
 * never returns to the disk: on a 900,000 photo library `job` took 23 GB for 270 MB of rows. The overnight tidy-up
 * rebuilds one of these once it is both large and mostly empty (`DatabaseService.reclaimTableSpace`). Media and
 * search tables are never rebuilt.
 */
export const RECLAIMABLE_TABLES = ['system_metadata', 'job_attempt', 'job'] as const;

export type TableSpace = {
  table: string;
  /** The table with its indexes and oversized values, as it sits on disk. */
  diskBytes: number;
  /** An estimate of its rows from the last ANALYZE; null when it was never analyzed. */
  liveBytes: number | null;
  /** An index build that failed partway; PostgreSQL refuses to rebuild such a table. */
  invalidIndex: boolean;
};

export type ReclaimLimits = {
  minBytes: number;
  emptyRatio: number;
  /** How long a statement waits for a lock before the rebuild gives up for the night. */
  lockTimeoutMs: number;
  /** How long to wait for a moment at which no other session holds a view of the database. */
  snapshotWaitMs: number;
};

/**
 * A healthy table with all its indexes sits near 2 to 5 times its rows, so ten times is space worth returning.
 * The lock timeout is above PostgreSQL's one second, after which a waiting session makes autovacuum step aside, and
 * short enough that the table's own traffic barely waits.
 */
export const RECLAIM_LIMITS: ReclaimLimits = {
  minBytes: 1024 ** 3,
  emptyRatio: 10,
  lockTimeoutMs: 5000,
  snapshotWaitMs: 5000,
};

/** How often that moment is looked for. */
export const RECLAIM_SNAPSHOT_POLL_MS = 250;

/** More jobs than this on the queues new photos pass through is an import, not a night's housekeeping. */
export const RECLAIM_IMPORT_BUSY_JOBS = 1000;

export const isMostlyEmpty = (
  { diskBytes, liveBytes }: TableSpace,
  limits: Pick<ReclaimLimits, 'minBytes' | 'emptyRatio'>,
): boolean => diskBytes >= limits.minBytes && liveBytes !== null && diskBytes >= liveBytes * limits.emptyRatio;
