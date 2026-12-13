import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import { VideoUnderstandingStateSchema } from 'src/enum.js';

/**
 * FL-1022 / FL-1044: what Frameleaf found reading a video (people and the times they appear, and scene
 * chapters for videos of two minutes or more), renaming chapters, naming unknown faces, a person's videos
 * and scene search.
 */

const VideoAppearanceSchema = z
  .object({
    startMs: z.int().min(0),
    endMs: z.int().min(0),
  })
  .meta({ id: 'VideoAppearanceDto' });

const VideoPersonSchema = z
  .object({
    personId: z.uuidv4().nullable().describe('The viewer’s own person; null for someone not named (yet)'),
    clusterKey: z
      .string()
      .nullable()
      .describe('Groups the faces of one unknown person in this video; name them with PUT video-faces/name'),
    name: z.string().nullable(),
    appearances: z.array(VideoAppearanceSchema).describe('Where they are in the video, earliest first'),
  })
  .meta({ id: 'VideoPersonDto' });

const VideoChapterSchema = z
  .object({
    id: z.uuidv7(),
    startMs: z.int().min(0),
    endMs: z.int().min(0),
    title: z.string().describe('The renamed title, or Frameleaf’s'),
    generatedTitle: z.string(),
    caption: z.string().nullable(),
    renamed: z.boolean(),
  })
  .meta({ id: 'VideoChapterDto' });

const VideoUnderstandingResponseSchema = z
  .object({
    enabled: z.boolean().describe('Whether this server reads videos'),
    state: VideoUnderstandingStateSchema,
    progress: z.number().min(0).max(1).meta({ format: 'double' }),
    readUpToMs: z.int().nullable().describe('How far the read has got; null before it starts'),
    durationMs: z.int(),
    people: z.array(VideoPersonSchema),
    chapters: z.array(VideoChapterSchema).describe('Cover the part read so far with no gaps; empty for short videos'),
  })
  .meta({ id: 'VideoUnderstandingResponseDto' });

const VideoChapterParamSchema = z.object({
  id: z.uuidv4().describe('Asset ID'),
  chapterId: z.uuidv7(),
});

const VideoChapterUpdateSchema = z
  .object({
    title: z.string().trim().min(1).max(200).nullable().describe('Null puts Frameleaf’s title back'),
  })
  .meta({ id: 'VideoChapterUpdateDto' });

const VideoFaceNameSchema = z
  .object({
    clusterKey: z.string().min(1).max(64),
    personId: z.uuidv4().optional().describe('One of your people'),
    name: z.string().trim().min(1).max(200).optional().describe('A new person with this name'),
  })
  .refine((dto) => (dto.personId === undefined) !== (dto.name === undefined), {
    message: 'Give either personId or name',
  })
  .meta({ id: 'VideoFaceNameDto' });

const VideoFaceNameResponseSchema = z
  .object({
    personId: z.uuidv4(),
    name: z.string(),
    created: z.boolean().describe('A new person was made'),
  })
  .meta({ id: 'VideoFaceNameResponseDto' });

const PersonVideoAppearancesQuerySchema = z
  .object({
    page: z.coerce.number().int().min(1).default(1).optional(),
    size: z.coerce.number().int().min(1).max(100).default(24).optional(),
  })
  .meta({ id: 'PersonVideoAppearancesQueryDto' });

const PersonVideoSchema = z
  .object({
    assetId: z.uuidv4(),
    originalFileName: z.string(),
    durationMs: z.int(),
    fileCreatedAt: z.string().meta({ format: 'date-time' }),
    city: z.string().nullable(),
    appearances: z.array(VideoAppearanceSchema),
  })
  .meta({ id: 'PersonVideoDto' });

const PersonVideoAppearancesResponseSchema = z
  .object({
    items: z.array(PersonVideoSchema),
    hasNextPage: z.boolean(),
    total: z.int().min(0).describe('Videos this person is found in'),
    remaining: z.int().min(0).describe('Videos of your library Frameleaf has still to read'),
    libraryVideoCount: z.int().min(0).describe('Videos in your library'),
  })
  .meta({ id: 'PersonVideoAppearancesResponseDto' });

const VideoSceneSearchQuerySchema = z
  .object({
    query: z.string().trim().min(1).max(500),
    limit: z.coerce.number().int().min(1).max(100).default(24).optional(),
  })
  .meta({ id: 'VideoSceneSearchQueryDto' });

const VideoSceneHitSchema = z
  .object({
    assetId: z.uuidv4(),
    chapterId: z.uuidv7(),
    startMs: z.int().min(0),
    title: z.string(),
    caption: z.string().nullable(),
    originalFileName: z.string(),
    fileCreatedAt: z.string().meta({ format: 'date-time' }),
    city: z.string().nullable(),
  })
  .meta({ id: 'VideoSceneHitDto' });

const VideoSceneSearchResponseSchema = z
  .object({
    items: z.array(VideoSceneHitSchema),
    remaining: z.int().min(0).describe('Videos of your library Frameleaf has still to read'),
  })
  .meta({ id: 'VideoSceneSearchResponseDto' });

export class VideoUnderstandingResponseDto extends createZodDto(VideoUnderstandingResponseSchema) {}
export class VideoChapterDto extends createZodDto(VideoChapterSchema) {}
export class VideoChapterParamDto extends createZodDto(VideoChapterParamSchema) {}
export class VideoChapterUpdateDto extends createZodDto(VideoChapterUpdateSchema) {}
export class VideoFaceNameDto extends createZodDto(VideoFaceNameSchema) {}
export class VideoFaceNameResponseDto extends createZodDto(VideoFaceNameResponseSchema) {}
export class PersonVideoAppearancesQueryDto extends createZodDto(PersonVideoAppearancesQuerySchema) {}
export class PersonVideoAppearancesResponseDto extends createZodDto(PersonVideoAppearancesResponseSchema) {}
export class VideoSceneSearchQueryDto extends createZodDto(VideoSceneSearchQuerySchema) {}
export class VideoSceneSearchResponseDto extends createZodDto(VideoSceneSearchResponseSchema) {}
