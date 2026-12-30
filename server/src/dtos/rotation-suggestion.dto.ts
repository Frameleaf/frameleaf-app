import { createZodDto } from 'nestjs-zod';
import z from 'zod';

const RotationDegreesSchema = z
  .number()
  .int()
  .refine((v) => v === 90 || v === 180 || v === 270, {
    error: 'Degrees must be 90, 180, or 270',
  })
  .describe('Clockwise rotation in degrees needed to make the photo upright');

const RotationSuggestionItemSchema = z
  .object({
    assetId: z.uuid().describe('Asset ID'),
    degrees: RotationDegreesSchema,
    confidence: z.number().min(0).max(1).meta({ format: 'double' }).describe('Detection confidence score (0 to 1)'),
    originalFileName: z.string().describe('Original file name of the photo'),
    thumbhash: z.string().nullable().describe('Thumbhash placeholder for the photo'),
    fileCreatedAt: z.iso.datetime().describe('When the photo was taken'),
    width: z.number().int().positive().nullable().describe('Displayed width in pixels'),
    height: z.number().int().positive().nullable().describe('Displayed height in pixels'),
    createdAt: z.iso.datetime().describe('When the rotation suggestion was detected'),
  })
  .meta({ id: 'RotationSuggestionItemDto' });

const RotationSuggestionListResponseSchema = z
  .object({
    items: z.array(RotationSuggestionItemSchema).describe('Pending sideways/upside-down photo suggestions'),
    total: z.number().int().min(0).describe('Total number of pending suggestions'),
    scanning: z.boolean().describe('Whether a rotation scan is currently queued or running'),
  })
  .meta({ id: 'RotationSuggestionListResponseDto' });

const AssetRotationSuggestionResponseSchema = z
  .object({
    suggestion: RotationSuggestionItemSchema.nullable().describe('Pending rotation suggestion for this photo, if any'),
  })
  .meta({ id: 'AssetRotationSuggestionResponseDto' });

const RotationSuggestionActionSchema = z
  .object({
    assetIds: z.array(z.uuid()).min(1).max(200).describe('Asset IDs to apply or dismiss'),
  })
  .meta({ id: 'RotationSuggestionActionDto' });

const RotationSuggestionApplyResponseSchema = z
  .object({
    applied: z.array(z.uuid()).describe('Asset IDs whose rotation edit was saved'),
    skipped: z.array(z.uuid()).describe('Asset IDs that could not be rotated or had no suggestion'),
  })
  .meta({ id: 'RotationSuggestionApplyResponseDto' });

const RotationSuggestionDismissResponseSchema = z
  .object({
    dismissed: z.number().int().min(0).describe('Number of suggestions dismissed'),
  })
  .meta({ id: 'RotationSuggestionDismissResponseDto' });

export class RotationSuggestionItemDto extends createZodDto(RotationSuggestionItemSchema) {}
export class RotationSuggestionListResponseDto extends createZodDto(RotationSuggestionListResponseSchema) {}
export class AssetRotationSuggestionResponseDto extends createZodDto(AssetRotationSuggestionResponseSchema) {}
export class RotationSuggestionActionDto extends createZodDto(RotationSuggestionActionSchema) {}
export class RotationSuggestionApplyResponseDto extends createZodDto(RotationSuggestionApplyResponseSchema) {}
export class RotationSuggestionDismissResponseDto extends createZodDto(RotationSuggestionDismissResponseSchema) {}
