import type { RequestOpts } from './runtime.js';
import { getJobRunItems, getJobRuns } from './generated/operations/jobs.js';
import type {
  JobRunItemResponseDto,
  JobRunPageDto,
  JobRunResponseDto,
  QueueRunDto,
  RunningJobsResponseDto,
} from './generated/types.js';

/** UI conveniences derive their fields and enum values from the generated API contract. */
export type DurableJobOutcome = `${JobRunItemResponseDto['outcome']}`;
export type DurableJobState = `${JobRunResponseDto['state']}`;
export type DurableJobReason = `${JobRunResponseDto['reasons'][number]}`;
export type DurableJobCounts = JobRunResponseDto['stageTotals'];
export type DurableJobProgress = Pick<
  JobRunResponseDto,
  'stageTotals' | 'lastProgressAt' | 'lastStage'
> & { reasons: DurableJobReason[] };
export type DurableJobRun = Omit<JobRunResponseDto, 'state' | 'reasons'> & {
  state: DurableJobState;
  reasons: DurableJobReason[];
};
export type DurableJobItem = Omit<
  JobRunItemResponseDto,
  'outcome' | 'reasons'
> & {
  outcome: DurableJobOutcome;
  reasons: DurableJobReason[];
};
export type DurableJobPage<T> = Omit<JobRunPageDto, 'items'> & { items: T[] };
export type DurableQueueRun = Omit<QueueRunDto, 'state'> & {
  state?: DurableJobState;
};
export type DurableRunningJobs = Omit<
  RunningJobsResponseDto,
  'queues' | 'durableRuns'
> & {
  queues: DurableQueueRun[];
  durableRuns?: DurableJobRun[];
};

/** `foldNightly` (Recent work): only the newest nightly run, carrying its earlier nights and left-over streak. */
export const listDurableJobRuns = (
  { take = 25, skip = 0, foldNightly }: Parameters<typeof getJobRuns>[0] = {},
  opts?: RequestOpts,
): Promise<DurableJobPage<DurableJobRun>> =>
  getJobRuns({ take, skip, ...(foldNightly === undefined ? {} : { foldNightly }) }, opts);

export const listDurableJobRunItems = (
  { id, take = 25, skip = 0 }: Parameters<typeof getJobRunItems>[0],
  opts?: RequestOpts,
): Promise<DurableJobPage<DurableJobItem>> =>
  getJobRunItems({ id, take, skip }, opts);
