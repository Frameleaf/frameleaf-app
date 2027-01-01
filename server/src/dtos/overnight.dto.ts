import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import { LibraryRedoQueueSchema, OvernightTonightWorkSchema } from 'src/dtos/library-progress.dto.js';
import { OvernightStepTimingSchema } from 'src/enum.js';

/** FL-363: the overnight schedule's steps, in the order a night runs them. */
const OvernightStepSchema = z
  .enum(['cleanup', 'folders', 'icloud', 'fileChecks'])
  .describe('A step of the overnight schedule')
  .meta({ id: 'OvernightStep' });

const OvernightStepResultSchema = z
  .enum(['done', 'off', 'skipped', 'stopped', 'failed', 'unfinished'])
  .describe(
    'What a step did: done; off (switched off or not set up); skipped (not its night); stopped (the stop time came first); failed (it did not start); unfinished (still running when the run moved on)',
  )
  .meta({ id: 'OvernightStepResult' });

const OvernightResultsSchema = z
  .object({
    cleanup: OvernightStepResultSchema.optional(),
    folders: OvernightStepResultSchema.optional(),
    icloud: OvernightStepResultSchema.optional(),
    fileChecks: OvernightStepResultSchema.optional(),
  })
  .meta({ id: 'OvernightResultsDto' });

const OvernightResponseSchema = z
  .object({
    timezone: z.string().describe('The server time zone the schedule runs in'),
    nextRunAt: z.string().meta({ format: 'date-time' }).nullable().describe('When the next run starts'),
    due: z.boolean().describe('A run is asked for and waits for its turn'),
    steps: z
      .array(
        z
          .object({
            id: OvernightStepSchema,
            on: z.boolean().describe('Whether the step is set up and switched on'),
            timing: OvernightStepTimingSchema,
          })
          .meta({ id: 'OvernightStepStatusDto' }),
      )
      .describe('The steps, in the order a night runs them'),
    run: z
      .object({
        startedAt: z.string().meta({ format: 'date-time' }),
        manual: z.boolean().describe('Started with Run now'),
        step: OvernightStepSchema,
        results: OvernightResultsSchema,
        waitingForBackupSince: z
          .string()
          .meta({ format: 'date-time' })
          .nullable()
          .describe('FL-540: the step uses the disk or the internet and waits for a running backup, since then'),
      })
      .meta({ id: 'OvernightRunDto' })
      .nullable()
      .describe('The run in progress'),
    nights: z
      .array(
        z
          .object({
            startedAt: z.string().meta({ format: 'date-time' }),
            finishedAt: z.string().meta({ format: 'date-time' }),
            manual: z.boolean(),
            results: OvernightResultsSchema,
            removedFromTrash: z
              .int()
              .min(0)
              .nullable()
              .optional()
              .describe('Items that left Trash for good during the run; null or absent when not measured'),
            newFiles: z
              .int()
              .min(0)
              .nullable()
              .optional()
              .describe('Photos and videos that came in during the run; null or absent when not measured'),
          })
          .meta({ id: 'OvernightNightDto' }),
      )
      .describe('The most recent runs, newest first'),
    redo: z
      .array(LibraryRedoQueueSchema)
      .describe('FL-2290: features a "Save and … tonight" starts again over every photo in the next run'),
    tonight: z
      .array(OvernightTonightWorkSchema)
      .describe(
        'FL-2334: everything a "… tonight" button leaves for the next run: the redo features, Best Photos and Duplicates',
      ),
  })
  .meta({ id: 'OvernightResponseDto' });

export class OvernightResponseDto extends createZodDto(OvernightResponseSchema) {}
