import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import type { MaybeDehydrated } from 'src/types.js';
import { Tag } from 'src/database.js';
import { asDateTimeString } from 'src/utils/date.js';
import { hexColor } from 'src/validation.js';

// ============================================================================
// Reusable Field Builders
// ============================================================================

const TAG_NAME_NO_SLASH = /^[^/]*$/;
const TAG_NAME_ERROR = `Tag name cannot contain slash characters ("/")`;

const tagNameField = () => z.string().regex(TAG_NAME_NO_SLASH, TAG_NAME_ERROR);
const dateTimeField = (description: string) => z.string().meta({ format: 'date-time' }).describe(description);
const nonNegativeCount = (description: string) => z.int().min(0).describe(description);

// ============================================================================
// Tag Request Schemas
// ============================================================================

const TagSearchSchema = z
  .object({
    search: z
      .string()
      .trim()
      .max(100)
      .optional()
      .describe('Only tags whose full value contains this text, ignoring case'),
    take: z.coerce.number().int().min(1).max(100).default(20).describe('At most this many tags'),
  })
  .meta({ id: 'TagSearchDto' });

const TagCreateSchema = z
  .object({
    name: tagNameField().describe('Tag name'),
    parentId: z.uuidv4().nullish().describe('Parent tag ID'),
    color: hexColor.nullable().optional().describe('Tag color (hex)'),
  })
  .meta({ id: 'TagCreateDto' });

export const TagUpdateSchema = z
  .object({
    name: tagNameField().optional().describe('Tag name'),
    color: hexColor.nullable().optional().describe('Tag color (hex)'),
    parentId: z
      .uuidv4()
      .nullable()
      .optional()
      .describe(
        'Move the tag under this parent tag; null moves it to the top level. The tag and all its descendants take the new path',
      ),
  })
  .meta({ id: 'TagUpdateDto' });

const TagMergeSchema = z
  .object({
    targetId: z
      .uuidv4()
      .describe(
        'The tag to merge into. It keeps its name, colour and place and gains every item and nested tag of the merged tag',
      ),
  })
  .meta({ id: 'TagMergeDto' });

const TagUpsertSchema = z
  .object({
    tags: z.array(z.string()).describe('Tag names to upsert'),
  })
  .meta({ id: 'TagUpsertDto' });

const TagBulkAssetsSchema = z
  .object({
    tagIds: z.array(z.uuidv4()).describe('Tag IDs'),
    assetIds: z.array(z.uuidv4()).describe('Asset IDs'),
  })
  .meta({ id: 'TagBulkAssetsDto' });

// ============================================================================
// Tag Response Schemas
// ============================================================================

const TagBulkAssetsResponseSchema = z
  .object({
    count: z.int().describe('Number of assets tagged'),
  })
  .meta({ id: 'TagBulkAssetsResponseDto' });

export const TagResponseSchema = z
  .object({
    id: z.uuidv4().describe('Tag ID'),
    parentId: z.string().optional().describe('Parent tag ID'),
    name: z.string().describe('Tag name'),
    value: z.string().describe('Tag value (full path)'),
    createdAt: dateTimeField('Creation date'),
    updatedAt: dateTimeField('Last update date'),
    color: z.string().optional().describe('Tag color (hex)'),
  })
  .meta({ id: 'TagResponseDto' });

const TagStatisticsResponseSchema = z
  .object({
    id: z.uuidv4().describe('Tag ID'),
    count: nonNegativeCount('Timeline items tagged with exactly this tag'),
    total: nonNegativeCount('Timeline items tagged with this tag or any tag nested under it'),
    coverAssetIds: z
      .array(z.uuidv4())
      .describe('Up to four assets for a cover: the newest captures tagged with this tag or any tag nested under it'),
    startDate: dateTimeField('Start date (earliest of the `total` items)'),
    endDate: dateTimeField('End date (latest of the `total` items)'),
  })
  .meta({ id: 'TagStatisticsResponseDto' });

// ============================================================================
// DTO Classes
// ============================================================================

export class TagSearchDto extends createZodDto(TagSearchSchema) {}
export class TagCreateDto extends createZodDto(TagCreateSchema) {}
export class TagUpdateDto extends createZodDto(TagUpdateSchema) {}
export class TagMergeDto extends createZodDto(TagMergeSchema) {}
export class TagUpsertDto extends createZodDto(TagUpsertSchema) {}
export class TagBulkAssetsDto extends createZodDto(TagBulkAssetsSchema) {}
export class TagBulkAssetsResponseDto extends createZodDto(TagBulkAssetsResponseSchema) {}
export class TagResponseDto extends createZodDto(TagResponseSchema) {}
export class TagStatisticsResponseDto extends createZodDto(TagStatisticsResponseSchema) {}

// ============================================================================
// Mappers
// ============================================================================

export function mapTag(entity: MaybeDehydrated<Tag>): TagResponseDto {
  const leafName = entity.value.split('/').at(-1) as string;
  return {
    id: entity.id,
    parentId: entity.parentId ?? undefined,
    name: leafName,
    value: entity.value,
    createdAt: asDateTimeString(entity.createdAt),
    updatedAt: asDateTimeString(entity.updatedAt),
    color: entity.color ?? undefined,
  };
}
