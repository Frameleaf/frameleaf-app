import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import { JobRunResponseSchema, JobRunStateSchema } from 'src/dtos/job-run.dto.js';
import { MediaOperationSchema } from 'src/dtos/media-operation.dto.js';
import { MemoryExportResponseSchema } from 'src/dtos/memory.dto.js';
import { QueueNameSchema } from 'src/enum.js';

/**
 * One server job queue's current run, for the notifications panel (FL-72).
 *
 * A run starts when a queue gets work and ends once it has stayed empty for a short grace period,
 * so a queue that drains for a moment between two bursts keeps one bar. Within a run `total` grows
 * as work is added and holds steady as work finishes: it never goes backwards. Counts only: which
 * assets the jobs are for is never part of it.
 */
const QueueRunSchema = z
  .object({
    name: QueueNameSchema,
    unavailable: z.boolean().optional().describe('Status could not be read; zero counts are unknown, not idle'),
    state: JobRunStateSchema.optional(),
    noDispatchBacklog: z.boolean().optional(),
    lastProgressAt: z.iso.datetime().nullable().optional(),
    isPaused: z.boolean().describe('Whether the queue is paused'),
    heldForNight: z
      .boolean()
      .optional()
      .describe('Paused by quiet hours: the heavy work waits for the overnight window and starts again by itself'),
    resumesAt: z.iso
      .datetime()
      .nullable()
      .optional()
      .describe('When quiet hours start this queue again; null when the overnight schedule never starts'),
    canPause: z.boolean().describe('Whether this queue can be paused; background tasks cannot'),
    active: z.int().min(0).describe('Jobs running now'),
    waiting: z.int().min(0).describe('Jobs waiting to start, including those held by a paused queue'),
    processed: z.int().min(0).describe('Jobs finished, completed or failed, since this run started'),
    total: z.int().min(0).describe('processed + active + waiting'),
    items: z
      .object({
        done: z.int().min(0),
        total: z.int().min(0),
        startedAt: z.string().meta({ format: 'date-time' }).nullable().describe('When the oldest of them was queued'),
      })
      .optional()
      .describe(
        'Photos and videos this run has finished (completed or failed, as `processed` counts), of those it has: a queue that runs several jobs for each (thumbnails) counts more jobs than photos',
      ),
    startedAt: z.string().meta({ format: 'date-time' }).nullable().describe('When this run was first seen with work'),
  })
  .meta({ id: 'QueueRunDto' });

/** FL-2491: finding spoken words for everybody on this server. Counts only, never whose videos or what was said. */
const SpokenWordsWorkSchema = z
  .object({
    done: z.int().min(0).describe('Videos whose words can be searched'),
    waiting: z.int().min(0).describe('Videos being listened to or waiting for it'),
    failed: z.int().min(0).describe('Videos that could not be listened to; their owners see which ones'),
    perHour: z.int().min(0).describe('Videos finished in the last hour'),
    isPaused: z.boolean(),
    heldForNight: z.boolean().optional().describe('Waiting for the overnight window; it starts again by itself'),
    resumesAt: z.iso.datetime().nullable().optional().describe('When quiet hours let it start again'),
  })
  .meta({ id: 'SpokenWordsWorkDto' });

/**
 * Everything running in the background that the signed-in account may see, in one answer, so the
 * notifications panel polls one route instead of one per source (FL-104, FL-72).
 *
 * - `operations`: the account's own unfinished media operations, paused ones included.
 * - `memoryExports`: the account's own highlight exports still being written.
 * - `queues`: the server's job queues that have work. Administrators only; everybody else gets an
 *   empty list and `canManageQueues: false`, never a count of somebody else's work.
 */
const RunningJobsResponseSchema = z
  .object({
    operations: z.array(MediaOperationSchema),
    memoryExports: z.array(MemoryExportResponseSchema),
    queues: z.array(QueueRunSchema).describe('Server job queues with work; always empty for non-administrators'),
    allPaused: z
      .boolean()
      .optional()
      .describe(
        'Every job queue that can be paused is, and finding spoken words where somebody uses it; administrators only',
      ),
    spokenWords: SpokenWordsWorkSchema.optional().describe(
      'Finding spoken words, for everybody on this server; administrators only, absent while nobody uses it',
    ),
    durableRuns: z
      .array(JobRunResponseSchema)
      .optional()
      .describe('Operational summaries; JobRead administrators only'),
    canReadJobRuns: z.boolean().optional(),
    durableRunsUnavailable: z.boolean().optional(),
    canManageQueues: z.boolean().describe('Whether the viewer may see and pause the server job queues'),
  })
  .meta({ id: 'RunningJobsResponseDto' });

export class QueueRunDto extends createZodDto(QueueRunSchema) {}
export class SpokenWordsWorkDto extends createZodDto(SpokenWordsWorkSchema) {}
export class RunningJobsResponseDto extends createZodDto(RunningJobsResponseSchema) {}
