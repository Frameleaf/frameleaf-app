import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import { QueueResponseDto, QueueStatisticsSchema } from 'src/dtos/queue.dto.js';
import { QueueName } from 'src/enum.js';

// ============================================================================
// Shared Field Helpers
// ============================================================================

const nonNegativeCount = () => z.int().nonnegative();

// ============================================================================
// Legacy Queue Schemas
// ============================================================================

const QueueStatusLegacySchema = z
  .object({
    isActive: z.boolean().describe('Whether the queue is currently active (has running jobs)'),
    isPaused: z.boolean().describe('Whether the queue is paused'),
  })
  .meta({ id: 'QueueStatusLegacyDto' });

const ProcessingReconcileSummarySchema = z
  .object({
    completedAt: z.iso.datetime(),
    metadata: nonNegativeCount(),
    thumbnails: nonNegativeCount(),
    video: nonNegativeCount(),
    search: nonNegativeCount(),
    faces: nonNegativeCount(),
    text: nonNegativeCount(),
  })
  .meta({ id: 'ProcessingReconcileSummary' });

export type ProcessingReconcileSummary = z.infer<typeof ProcessingReconcileSummarySchema>;

const QueueResponseLegacySchema = z
  .object({
    runId: z.uuid().optional().describe('Durable run created by a batch start'),
    queueStatus: QueueStatusLegacySchema,
    jobCounts: QueueStatisticsSchema,
    processingReconcileLastRun: ProcessingReconcileSummarySchema.optional(),
  })
  .meta({ id: 'QueueResponseLegacyDto' });

const QueuesResponseLegacySchema = z
  .object({
    [QueueName.ThumbnailGeneration]: QueueResponseLegacySchema,
    [QueueName.MetadataExtraction]: QueueResponseLegacySchema,
    [QueueName.VideoConversion]: QueueResponseLegacySchema,
    [QueueName.SmartSearch]: QueueResponseLegacySchema,
    [QueueName.StorageTemplateMigration]: QueueResponseLegacySchema,
    [QueueName.Migration]: QueueResponseLegacySchema,
    [QueueName.BackgroundTask]: QueueResponseLegacySchema,
    [QueueName.Search]: QueueResponseLegacySchema,
    [QueueName.DuplicateDetection]: QueueResponseLegacySchema,
    [QueueName.VideoDuplicateDetection]: QueueResponseLegacySchema,
    [QueueName.MediaHealth]: QueueResponseLegacySchema,
    [QueueName.FaceDetection]: QueueResponseLegacySchema,
    [QueueName.FacialRecognition]: QueueResponseLegacySchema,
    [QueueName.Sidecar]: QueueResponseLegacySchema,
    [QueueName.Library]: QueueResponseLegacySchema,
    [QueueName.Notification]: QueueResponseLegacySchema,
    [QueueName.BackupDatabase]: QueueResponseLegacySchema,
    [QueueName.Ocr]: QueueResponseLegacySchema,
    [QueueName.ImageEnrichment]: QueueResponseLegacySchema,
    [QueueName.ImageDescription]: QueueResponseLegacySchema,
    [QueueName.NsfwDetection]: QueueResponseLegacySchema,
    [QueueName.Workflow]: QueueResponseLegacySchema,
    [QueueName.Editor]: QueueResponseLegacySchema,
    [QueueName.IntegrityCheck]: QueueResponseLegacySchema,
    [QueueName.PetRecognition]: QueueResponseLegacySchema,
  })
  .meta({ id: 'QueuesResponseLegacyDto' });

// ============================================================================
// DTO Classes
// ============================================================================

export class QueueResponseLegacyDto extends createZodDto(QueueResponseLegacySchema) {}
export class QueuesResponseLegacyDto extends createZodDto(QueuesResponseLegacySchema) {}

// ============================================================================
// Mappers
// ============================================================================

export const mapQueueLegacy = (response: QueueResponseDto): QueueResponseLegacyDto => ({
  queueStatus: {
    isPaused: response.isPaused,
    isActive: response.statistics.active > 0,
  },
  jobCounts: response.statistics,
});

export const mapQueuesLegacy = (responses: QueueResponseDto[]): QueuesResponseLegacyDto => {
  const result = new QueuesResponseLegacyDto();
  for (const entry of responses) {
    result[entry.name] = mapQueueLegacy(entry);
  }
  return result;
};
