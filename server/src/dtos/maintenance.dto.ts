import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import { confirmationField } from 'src/dtos/auth.dto.js';
import { MaintenanceAction, MaintenanceActionSchema, StorageFolderSchema } from 'src/enum.js';

// ============================================================================
// Normalization Helpers
// ============================================================================

const CONTROL_AND_FORMAT_CHARS_REGEX = /[\p{Cc}\p{Cf}\u{2028}\u{2029}]+/gu;
const MULTIPLE_SPACES_REGEX = / {2,}/g;

/** Normalizes public maintenance notices by collapsing control characters and redundant whitespace. */
const normalizeMaintenanceReason = (raw: string): string | null =>
  raw.replaceAll(CONTROL_AND_FORMAT_CHARS_REGEX, ' ').replaceAll(MULTIPLE_SPACES_REGEX, ' ').trim() || null;

const maintenanceReasonField = z
  .string()
  .max(200)
  .transform(normalizeMaintenanceReason)
  .nullable()
  .optional()
  .describe(
    'Why the server is in maintenance, shown to everyone on the maintenance screen (max 200 characters). Omit to keep the current reason; null or an empty string clears it',
  );

// ============================================================================
// Request & Response Schemas
// ============================================================================

const SetMaintenanceModeSchema = z
  .object({
    action: MaintenanceActionSchema,
    reason: maintenanceReasonField,
    restoreBackupFilename: z.string().optional().describe('Restore backup filename'),
    buddyRecoveryId: z.uuid().optional().describe('A verified, locally staged Buddy recovery'),
    confirmation: confirmationField,
    keepSafetyBackup: z
      .boolean()
      .optional()
      .describe(
        'Keep the safety backup of the current database that a restore makes first (default true); it is always kept when the restore fails',
      ),
  })
  .refine(
    ({ action, restoreBackupFilename, buddyRecoveryId }) =>
      action !== MaintenanceAction.RestoreDatabase ||
      (restoreBackupFilename?.length ?? 0) > 0 ||
      Boolean(buddyRecoveryId),
    {
      error: 'Backup filename is required when action is restore_database',
      path: ['restoreBackupFilename'],
    },
  )
  .meta({ id: 'SetMaintenanceModeDto' });

const MaintenanceLoginSchema = z
  .object({
    token: z.string().optional().describe('Maintenance token'),
  })
  .meta({ id: 'MaintenanceLoginDto' });

const MaintenanceAuthSchema = z
  .object({
    username: z.string().describe('Maintenance username'),
  })
  .meta({ id: 'MaintenanceAuthDto' });

const MaintenanceStatusResponseSchema = z
  .object({
    active: z.boolean(),
    action: MaintenanceActionSchema,
    progress: z.int().optional(),
    task: z.string().optional(),
    error: z.string().optional(),
    reason: z.string().optional().describe('Why the server is in maintenance, as set by the administrator (public)'),
  })
  .meta({ id: 'MaintenanceStatusResponseDto' });

const MaintenanceDetectInstallStorageFolderSchema = z
  .object({
    folder: StorageFolderSchema,
    readable: z.boolean().describe('Whether the folder is readable'),
    writable: z.boolean().describe('Whether the folder is writable'),
    files: z.int().describe('Number of files in the folder'),
  })
  .meta({ id: 'MaintenanceDetectInstallStorageFolderDto' });

const MaintenanceDetectInstallResponseSchema = z
  .object({
    storage: z.array(MaintenanceDetectInstallStorageFolderSchema),
  })
  .meta({ id: 'MaintenanceDetectInstallResponseDto' });

// ============================================================================
// DTO Classes
// ============================================================================

export class SetMaintenanceModeDto extends createZodDto(SetMaintenanceModeSchema) {}
export class MaintenanceLoginDto extends createZodDto(MaintenanceLoginSchema) {}
export class MaintenanceAuthDto extends createZodDto(MaintenanceAuthSchema) {}
export class MaintenanceStatusResponseDto extends createZodDto(MaintenanceStatusResponseSchema) {}
export class MaintenanceDetectInstallResponseDto extends createZodDto(MaintenanceDetectInstallResponseSchema) {}
