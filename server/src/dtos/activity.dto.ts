import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import { Activity } from 'src/database.js';
import { UserResponseSchema, mapMember } from 'src/dtos/user.dto.js';
import { isoDatetimeToDate } from 'src/validation.js';

// ============================================================================
// Enums & Shared Types
// ============================================================================

export enum ReactionLevel {
  ALBUM = 'album',
  ASSET = 'asset',
}

export enum ReactionType {
  COMMENT = 'comment',
  LIKE = 'like',
}

export type MaybeDuplicate<T> = {
  duplicate: boolean;
  value: T;
};

const ReactionLevelSchema = z.enum(ReactionLevel).describe('Reaction level').meta({ id: 'ReactionLevel' });
const ReactionTypeSchema = z.enum(ReactionType).describe('Reaction type').meta({ id: 'ReactionType' });

// ============================================================================
// Request Schemas
// ============================================================================

const ActivitySchema = z.object({
  albumId: z.uuidv4().describe('Album ID'),
  assetId: z.uuidv4().optional().describe('Asset ID (if activity is for an asset)'),
});

const ActivitySearchSchema = ActivitySchema.extend({
  type: ReactionTypeSchema.optional(),
  level: ReactionLevelSchema.optional(),
  userId: z.uuidv4().optional().describe('Filter by user ID'),
});

const hasCommentText = (comment: string | undefined): boolean => Boolean(comment && comment.trim() !== '');

const ActivityCreateSchema = ActivitySchema.extend({
  type: ReactionTypeSchema,
  comment: z.string().optional().describe('Comment text (required if type is comment)'),
})
  .refine((input) => input.type !== ReactionType.COMMENT || hasCommentText(input.comment), {
    error: 'Comment is required when type is COMMENT',
    path: ['comment'],
  })
  .refine((input) => input.type === ReactionType.COMMENT || !input.comment, {
    error: 'Comment must not be provided when type is not COMMENT',
    path: ['comment'],
  })
  .describe('Activity create');

// ============================================================================
// Response Schemas
// ============================================================================

const ActivityResponseSchema = z
  .object({
    id: z.uuidv4().describe('Activity ID'),
    createdAt: isoDatetimeToDate.describe('Creation date'),
    user: UserResponseSchema,
    assetId: z.uuidv4().nullable().describe('Asset ID (if activity is for an asset)'),
    type: ReactionTypeSchema,
    comment: z.string().nullish().describe('Comment text (for comment activities)'),
  })
  .meta({ id: 'ActivityResponseDto' });

const ActivityStatisticsResponseSchema = z
  .object({
    comments: z.int().min(0).describe('Number of comments'),
    likes: z.int().min(0).describe('Number of likes'),
  })
  .meta({ id: 'ActivityStatisticsResponseDto' });

// ============================================================================
// DTO Classes
// ============================================================================

export class ActivityResponseDto extends createZodDto(ActivityResponseSchema) {}
export class ActivityCreateDto extends createZodDto(ActivityCreateSchema) {}
export class ActivityDto extends createZodDto(ActivitySchema) {}
export class ActivitySearchDto extends createZodDto(ActivitySearchSchema) {}
export class ActivityStatisticsResponseDto extends createZodDto(ActivityStatisticsResponseSchema) {}

// ============================================================================
// Mappers
// ============================================================================

export const mapActivity = (activity: Activity): ActivityResponseDto => ({
  id: activity.id,
  assetId: activity.assetId,
  createdAt: activity.createdAt,
  comment: activity.comment,
  type: activity.isLiked ? ReactionType.LIKE : ReactionType.COMMENT,
  user: mapMember(activity.user),
});
