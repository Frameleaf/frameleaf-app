import { omit } from 'lodash-es';
import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import { UserResponseSchema } from 'src/dtos/user.dto.js';
import { NotificationLevel, NotificationLevelSchema, NotificationType, NotificationTypeSchema } from 'src/enum.js';
import { isoDatetimeToDate, stringToBool } from 'src/validation.js';

// ============================================================================
// Shared Field Builders
// ============================================================================

// Any UUID version is accepted so deterministic v5 notification IDs remain idempotent.
const NotificationIdSchema = z.uuid();

const notificationDataField = () =>
  z.record(z.string(), z.unknown()).optional().describe('Additional notification data');
const readAtNullishField = (description: string) => isoDatetimeToDate.nullish().describe(description);

// ============================================================================
// Email & Template Schemas
// ============================================================================

const TestEmailResponseSchema = z
  .object({
    messageId: z.string().describe('Email message ID'),
  })
  .meta({ id: 'TestEmailResponseDto' });

const TemplateResponseSchema = z
  .object({
    name: z.string().describe('Template name'),
    html: z.string().describe('Template HTML content'),
  })
  .meta({ id: 'TemplateResponseDto' });

const TemplateSchema = z
  .object({
    template: z.string().describe('Template name'),
  })
  .meta({ id: 'TemplateDto' });

// ============================================================================
// Notification Request & Response Schemas
// ============================================================================

const NotificationIdParamSchema = z.object({
  id: NotificationIdSchema,
});

const NotificationSchema = z
  .object({
    id: NotificationIdSchema.describe('Notification ID'),
    createdAt: isoDatetimeToDate.describe('Creation date'),
    level: NotificationLevelSchema,
    type: NotificationTypeSchema,
    title: z.string().describe('Notification title'),
    description: z.string().optional().describe('Notification description'),
    data: notificationDataField(),
    readAt: isoDatetimeToDate.optional().describe('Date when notification was read'),
    from: UserResponseSchema.optional().describe(
      'The person it is from. Absent when nobody in particular sent it, the account is gone, or the API key may not read users',
    ),
    assetIds: z
      .array(z.uuid())
      .optional()
      .describe(
        'Up to four of the photos it is about, only ones the receiver may see now. Never Locked or hidden ones, even in an unlocked session',
      ),
    comment: z
      .string()
      .optional()
      .describe('The words of the mention or reply it is about, while the comment and its photo can still be seen'),
  })
  .meta({ id: 'NotificationDto' });

const NotificationSearchSchema = z
  .object({
    id: NotificationIdSchema.optional().describe('Filter by notification ID'),
    level: NotificationLevelSchema.optional(),
    type: NotificationTypeSchema.optional(),
    unread: stringToBool.optional().describe('Filter by unread status'),
  })
  .meta({ id: 'NotificationSearchDto' });

const NotificationCreateSchema = z
  .object({
    level: NotificationLevelSchema.optional(),
    type: NotificationTypeSchema.optional(),
    title: z.string().describe('Notification title'),
    description: z.string().nullish().describe('Notification description'),
    data: notificationDataField(),
    readAt: readAtNullishField('Date when notification was read'),
    userId: z.uuidv4().describe('User ID to send notification to'),
  })
  .meta({ id: 'NotificationCreateDto' });

const NotificationUpdateSchema = z
  .object({
    readAt: readAtNullishField('Date when notification was read'),
  })
  .meta({ id: 'NotificationUpdateDto' });

const NotificationUpdateAllSchema = z
  .object({
    ids: z.array(NotificationIdSchema).min(1).describe('Notification IDs to update'),
    readAt: readAtNullishField('Date when notifications were read'),
  })
  .meta({ id: 'NotificationUpdateAllDto' });

const NotificationDeleteAllSchema = z
  .object({
    ids: z.array(NotificationIdSchema).min(1).describe('Notification IDs to delete'),
  })
  .meta({ id: 'NotificationDeleteAllDto' });

const NotificationRestoreSchema = z
  .object({
    ids: z.array(NotificationIdSchema).min(1).max(1000).describe('Notification IDs to bring back'),
  })
  .meta({ id: 'NotificationRestoreDto' });

// ============================================================================
// DTO Classes
// ============================================================================

export class TestEmailResponseDto extends createZodDto(TestEmailResponseSchema) {}
export class TemplateResponseDto extends createZodDto(TemplateResponseSchema) {}
export class TemplateDto extends createZodDto(TemplateSchema) {}
export class NotificationIdParamDto extends createZodDto(NotificationIdParamSchema) {}
export class NotificationDto extends createZodDto(NotificationSchema) {}
export class NotificationSearchDto extends createZodDto(NotificationSearchSchema) {}
export class NotificationCreateDto extends createZodDto(NotificationCreateSchema) {}
export class NotificationUpdateDto extends createZodDto(NotificationUpdateSchema) {}
export class NotificationUpdateAllDto extends createZodDto(NotificationUpdateAllSchema) {}
export class NotificationDeleteAllDto extends createZodDto(NotificationDeleteAllSchema) {}
export class NotificationRestoreDto extends createZodDto(NotificationRestoreSchema) {}

// ============================================================================
// Mappers
// ============================================================================

type NotificationRecord = {
  id: string;
  createdAt: Date;
  updateId?: string;
  level: NotificationLevel;
  type: NotificationType;
  data: any | null;
  title: string;
  description: string | null;
  readAt: Date | null;
};

export const mapNotification = (entity: NotificationRecord): NotificationDto => ({
  id: entity.id,
  createdAt: entity.createdAt,
  level: entity.level,
  type: entity.type,
  title: entity.title,
  description: entity.description ?? undefined,
  data: entity.data ?? undefined,
  readAt: entity.readAt ?? undefined,
});

/**
 * Strips heavy item lists from list/summary payloads while preserving the full record for
 * single-notification reads (`GET /notifications/:id`).
 */
export const mapNotificationSummary = (entity: NotificationRecord): NotificationDto => {
  if (entity.data?.kind !== 'immich-import-lost-originals') {
    return mapNotification(entity);
  }
  return mapNotification({ ...entity, data: omit(entity.data, 'items') });
};
