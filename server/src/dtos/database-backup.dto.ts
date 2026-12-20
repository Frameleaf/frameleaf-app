import { createZodDto } from 'nestjs-zod';
import z from 'zod';

// ============================================================================
// Reusable Schema Builders
// ============================================================================

const dateTimeStringField = () => z.string().meta({ format: 'date-time' });

const BackupSequencePlaceSchema = z.enum(['local', 'buddy', 'cloud']).meta({ id: 'BackupSequencePlace' });

// ============================================================================
// Database Backup Archive Schemas
// ============================================================================

const DatabaseBackupSchema = z
  .object({
    filename: z.string().describe('Backup filename'),
    filesize: z.int().describe('Backup file size'),
    timezone: z.string().describe('Backup timezone'),
  })
  .meta({ id: 'DatabaseBackupDto' });

const DatabaseBackupListResponseSchema = z
  .object({
    backups: z.array(DatabaseBackupSchema).describe('List of backups'),
  })
  .meta({ id: 'DatabaseBackupListResponseDto' });

const DatabaseBackupUploadSchema = z
  .object({
    file: z.file().optional().describe('Database backup file'),
  })
  .meta({ id: 'DatabaseBackupUploadDto' });

const DatabaseBackupDeleteSchema = z
  .object({
    backups: z.array(z.string()).describe('Backup filenames to delete'),
  })
  .meta({ id: 'DatabaseBackupDeleteDto' });

// ============================================================================
// Backup Schedule & Restore Verification Schemas
// ============================================================================

const BackupScheduleResponseSchema = z
  .object({
    cronExpression: z.string().describe('The schedule in force, in the server time zone'),
    chosen: z
      .boolean()
      .describe('Whether the schedule was chosen in Backup settings; false while it is the one stored before'),
    timezone: z.string().describe('The server time zone the schedule runs in'),
    nextRunAt: dateTimeStringField().nullable().describe('When the next run starts'),
    places: z
      .array(
        z.object({
          id: BackupSequencePlaceSchema,
          on: z.boolean().describe('Whether a run backs up to this place'),
        }),
      )
      .describe('The places a run visits, in order'),
    run: z
      .object({
        startedAt: dateTimeStringField(),
        place: BackupSequencePlaceSchema,
      })
      .nullable()
      .describe('The run in progress'),
    lastFinishedAt: dateTimeStringField().nullable().describe('When the last run ended'),
  })
  .meta({ id: 'BackupScheduleResponseDto' });

const BackupRestoreVerificationResponseSchema = z
  .object({
    metadataVerifiedAt: dateTimeStringField().nullable().describe('When restoring the database was last proved'),
    originalsVerifiedAt: dateTimeStringField().nullable().describe('When restoring the original files was last proved'),
    verifiedBy: z
      .object({ id: z.uuidv4(), name: z.string() })
      .nullable()
      .describe('The administrator who recorded the last test; null once that account is gone'),
    overdue: z.boolean().describe('Whether a restore test is due'),
    dueAt: dateTimeStringField()
      .nullable()
      .describe('When the next test is due; null when a part has never been proved'),
    intervalDays: z.int().describe('How often a restore test is due'),
    drillReportId: z
      .uuid()
      .nullable()
      .describe('FL-879: the restore drill that recorded the last test; null when an administrator recorded it'),
  })
  .meta({ id: 'BackupRestoreVerificationResponseDto' });

const BackupRestoreVerificationRecordSchema = z
  .object({
    metadata: z.boolean().describe('The database restored and was checked'),
    originals: z.boolean().describe('Original files restored and their checksums were verified'),
  })
  .refine(({ metadata, originals }) => metadata || originals, {
    message: 'Record at least one restored part',
  })
  .meta({ id: 'BackupRestoreVerificationRecordDto' });

// ============================================================================
// DTO Classes
// ============================================================================

export class BackupScheduleResponseDto extends createZodDto(BackupScheduleResponseSchema) {}
export class BackupRestoreVerificationResponseDto extends createZodDto(BackupRestoreVerificationResponseSchema) {}
export class BackupRestoreVerificationRecordDto extends createZodDto(BackupRestoreVerificationRecordSchema) {}
export class DatabaseBackupListResponseDto extends createZodDto(DatabaseBackupListResponseSchema) {}
export class DatabaseBackupUploadDto extends createZodDto(DatabaseBackupUploadSchema) {}
export class DatabaseBackupDeleteDto extends createZodDto(DatabaseBackupDeleteSchema) {}
