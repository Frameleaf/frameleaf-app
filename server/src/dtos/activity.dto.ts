import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import { Activity } from 'src/database.js';
import { UserResponseDto, UserResponseSchema, mapMember } from 'src/dtos/user.dto.js';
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
  comment: z
    .string()
    .optional()
    .describe(
      'Comment text (required if type is comment). Mention a member with @{userId}; every mention must name a current member.',
    ),
  parentId: z
    .uuidv4()
    .optional()
    .describe(
      'Reply to this comment. Replying to a reply joins the same thread, under its top-level comment. A reply is on the same item as the comment it answers.',
    ),
})
  .refine((input) => input.type !== ReactionType.COMMENT || hasCommentText(input.comment), {
    error: 'Comment is required when type is COMMENT',
    path: ['comment'],
  })
  .refine((input) => input.type === ReactionType.COMMENT || !input.comment, {
    error: 'Comment must not be provided when type is not COMMENT',
    path: ['comment'],
  })
  .refine((input) => input.type === ReactionType.COMMENT || !input.parentId, {
    error: 'Only a comment can be a reply',
    path: ['parentId'],
  })
  .describe('Activity create');

const ActivityUpdateSchema = z
  .object({
    comment: z
      .string()
      .trim()
      .min(1)
      .max(4000)
      .describe('The new text. Mention a member with @{userId}; every mention must name a current member.'),
  })
  .meta({ id: 'ActivityUpdateDto' });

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
    comment: z.string().nullish().describe('Comment text (for comment activities), with @{userId} mention tokens'),
    editedAt: isoDatetimeToDate.optional().describe('When the author last changed the comment. Absent when never'),
    parentId: z.uuidv4().optional().describe('The top-level comment this reply answers. Absent when it is no reply'),
    mentions: z.array(UserResponseSchema).optional().describe('Comments only: the members named in the text'),
    likes: z.array(UserResponseSchema).optional().describe('Comments only: who likes the comment, the first one first'),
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
export class ActivityUpdateDto extends createZodDto(ActivityUpdateSchema) {}
export class ActivityDto extends createZodDto(ActivitySchema) {}
export class ActivitySearchDto extends createZodDto(ActivitySearchSchema) {}
export class ActivityStatisticsResponseDto extends createZodDto(ActivityStatisticsResponseSchema) {}

// ============================================================================
// Mappers
// ============================================================================

export type CommentDetails = { parentId?: string; mentions: UserResponseDto[]; likes: UserResponseDto[] };

export const mapActivity = (activity: Activity, details?: CommentDetails): ActivityResponseDto => ({
  id: activity.id,
  assetId: activity.assetId,
  createdAt: activity.createdAt,
  comment: activity.comment,
  type: activity.isLiked ? ReactionType.LIKE : ReactionType.COMMENT,
  user: mapMember(activity.user),
  ...(activity.editedAt && { editedAt: activity.editedAt }),
  ...details,
});
