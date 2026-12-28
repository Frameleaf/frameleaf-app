/**
 * FL-2475: the tables whose rows come and go fastest. Deleted rows leave space that autovacuum keeps reusable but
 * never returns to the disk: on a 900,000 photo library `job` took 23 GB for 270 MB of rows. The overnight tidy-up
 * rebuilds one of these once it is both large and mostly empty (`DatabaseService.reclaimTableSpace`). Smallest
 * first, so each rebuild frees room for the next. Media and search tables are never rebuilt.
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

export type ReclaimLimits = { minBytes: number; emptyRatio: number };

/** A healthy table with all its indexes sits near 2 to 5 times its rows, so ten times is space worth returning. */
export const RECLAIM_LIMITS: ReclaimLimits = { minBytes: 1024 ** 3, emptyRatio: 10 };

/** How long a rebuild waits for a lock before it gives up for the night. Above PostgreSQL's one second, after
 * which a waiting session makes autovacuum step aside; short enough that the table's own traffic barely waits. */
export const RECLAIM_LOCK_TIMEOUT_MS = 5000;

/** More jobs than this on the queues new photos pass through is an import, not a night's housekeeping. */
export const RECLAIM_IMPORT_BUSY_JOBS = 1000;

export const isMostlyEmpty = ({ diskBytes, liveBytes }: TableSpace, limits: ReclaimLimits): boolean =>
  diskBytes >= limits.minBytes && liveBytes !== null && diskBytes >= liveBytes * limits.emptyRatio;
