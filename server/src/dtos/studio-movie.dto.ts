import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import { MediaOperationStatusSchema } from 'src/enum.js';
import { STUDIO_MOVIE_STYLE_TEMPLATES } from 'src/utils/memory-importance.js';
import { STUDIO_YEARS_TEMPLATE } from 'src/utils/studio-movie-years.js';
import { STUDIO_MOVIE_LENGTHS, STUDIO_MOVIE_MOODS } from 'src/utils/studio-movie.js';

export const StudioMovieMoodSchema = z
  .enum(STUDIO_MOVIE_MOODS)
  .describe('The mood of music made for the movie: Calm, Warm, Upbeat or Big moments')
  .meta({ id: 'StudioMovieMood' });

export const StudioMovieMusicKindSchema = z
  .enum(['generated', 'song'])
  .describe('`generated`: new music made for the movie; `song`: a song from the library')
  .meta({ id: 'StudioMovieMusicKind' });

export const StudioMovieSongKindSchema = z
  .enum(['audio', 'video'])
  .describe('An audio file, or a video whose soundtrack is used')
  .meta({ id: 'StudioMovieSongKind' });

export const StudioMovieStepSchema = z
  .enum(['moments', 'music', 'cuts', 'title', 'done'])
  .describe('What the job is doing: choosing moments, making or reading the music, cutting, adding the title')
  .meta({ id: 'StudioMovieStep' });

export const StudioMovieTemplateSchema = z
  .enum([STUDIO_YEARS_TEMPLATE])
  .describe('`through-the-years`: one photo of a person for each year of their life, faces lined up')
  .meta({ id: 'StudioMovieTemplate' });

export const StudioMovieStyleTemplateSchema = z
  .enum(STUDIO_MOVIE_STYLE_TEMPLATES)
  .describe('Editorial movie style template controlling pacing, title typography, transition, and soundtrack recipe')
  .meta({ id: 'StudioMovieStyleTemplate' });

export const StudioMovieMusicSourceSchema = z
  .enum(['musicgen', 'builtin', 'song'])
  .describe('Where the soundtrack came from: MusicGen worker, built-in fallback soundtrack, or a library song')
  .meta({ id: 'StudioMovieMusicSource' });

export class StudioMovieCreateDto extends createZodDto(
  z
    .object({
      albumId: z.uuid().optional().describe('Make the movie from this album'),
      memoryId: z.uuid().optional().describe('Make the movie from this memory'),
      assetIds: z.array(z.uuid()).min(1).max(2000).optional().describe('Make the movie from these photos and videos'),
      personId: z
        .uuid()
        .optional()
        .describe('Make the movie from photos of this person, one of your people; needs `template`'),
      template: StudioMovieTemplateSchema.optional().describe(
        'With `personId`. The number of photos sets the length, so `lengthSeconds` is not used, and `music` may be left out for a movie without music',
      ),
      yearLabels: z
        .boolean()
        .optional()
        .describe('For `through-the-years`: show the year on each photo. On when left out'),
      lengthSeconds: z
        .union(STUDIO_MOVIE_LENGTHS.map((length) => z.literal(length)))
        .optional()
        .describe(
          '30, 60, 180 or 300 seconds; a song shorter than this sets the length. Needed unless `template` is set',
        ),
      preferOutdoors: z
        .boolean()
        .optional()
        .describe(
          'Put moments taken outdoors first, as smart search sees them. Off when left out, and without effect while smart search is off. Not used with `template`',
        ),
      music: StudioMovieMusicKindSchema.optional().describe('Needed unless `template` is set'),
      mood: StudioMovieMoodSchema.optional().describe('For `generated` music'),
      styleTemplate: StudioMovieStyleTemplateSchema.optional().describe(
        'Optional visual and musical template controlling title typography, pacing, transitions, and soundtrack style',
      ),
      songAssetId: z.uuid().optional().describe('For `song`: an audio file, or a video whose soundtrack is used'),
      title: z.string().max(80).optional().describe('The title at the start; defaults to the source name'),
      sourceName: z
        .string()
        .max(120)
        .optional()
        .describe('What the movie is made from, as the person sees it (the album or memory name)'),
      previousId: z
        .uuidv7()
        .optional()
        .describe(
          'Try another version: the earlier job. Its project gets the new cut as a new revision, so the current one stays in its history.',
        ),
    })
    .refine((dto) => [dto.albumId, dto.memoryId, dto.assetIds, dto.personId].filter(Boolean).length === 1, {
      message: 'Name exactly one of albumId, memoryId, assetIds or personId',
    })
    .refine((dto) => !!dto.personId === !!dto.template, {
      message: 'personId and template go together',
    })
    .refine((dto) => !!dto.template || (dto.lengthSeconds !== undefined && dto.music !== undefined), {
      message: 'A movie needs lengthSeconds and music',
    })
    .refine((dto) => !dto.template || !dto.previousId, {
      message: 'Through the years has no other version; make it again instead',
    })
    .refine((dto) => !dto.music || (dto.music === 'generated' ? !!dto.mood : !!dto.songAssetId), {
      message: 'Generated music needs a mood; a song needs songAssetId',
    })
    .meta({ id: 'StudioMovieCreateDto' }),
) {}

export class StudioMovieQueuedDto extends createZodDto(
  z
    .object({
      id: z.uuidv7().describe('The job id; it also shows in Activity (`/media-operations/{id}`)'),
      status: MediaOperationStatusSchema,
    })
    .meta({ id: 'StudioMovieQueuedDto' }),
) {}

const ShotSchema = z
  .object({
    assetId: z.uuid(),
    start: z.number().min(0).meta({ format: 'double' }).describe('Seconds into the movie'),
    end: z.number().min(0).meta({ format: 'double' }),
  })
  .meta({ id: 'StudioMovieShot' });

export const StudioMovieResultSchema = z
  .object({
    projectId: z.uuidv7().describe('The Studio project the movie is saved in'),
    revision: z.int().min(1).describe('The project revision this version is'),
    version: z.int().min(1),
    title: z.string(),
    sourceName: z.string(),
    lengthSeconds: z.number().min(0).meta({ format: 'double' }),
    bpm: z.number().min(0).meta({ format: 'double' }),
    bars: z.array(z.number().meta({ format: 'double' })).describe('Bar starts, in seconds'),
    beats: z.array(z.number().meta({ format: 'double' })).describe('Every beat, in seconds'),
    downbeat: z.int().min(0).max(3).describe('Which of the first four beats starts a bar'),
    shots: z.array(ShotSchema),
    music: StudioMovieMusicKindSchema.nullable().describe('Null for a movie without music'),
    mood: StudioMovieMoodSchema.nullable(),
    styleTemplate: StudioMovieStyleTemplateSchema.optional().describe(
      'Editorial movie template used when creating the movie',
    ),
    musicSource: StudioMovieMusicSourceSchema.optional().describe('How the movie soundtrack was produced'),
    musicName: z.string().describe('The song name, or empty for music made for the movie'),
    musicImportId: z.uuid().nullable().describe('The music, kept with the project; null for a movie without music'),
    musicSeconds: z.number().min(0).meta({ format: 'double' }),
  })
  .meta({ id: 'StudioMovieResultDto' });
export type StudioMovieResult = z.infer<typeof StudioMovieResultSchema>;

export class StudioMovieDto extends createZodDto(
  z
    .object({
      id: z.uuidv7(),
      status: MediaOperationStatusSchema,
      step: StudioMovieStepSchema,
      progress: z.number().min(0).max(100).meta({ format: 'double' }),
      error: z.string().nullable(),
      result: StudioMovieResultSchema.nullable().describe('Present once the job has completed'),
    })
    .meta({ id: 'StudioMovieDto' }),
) {}

export class StudioMovieSongQueryDto extends createZodDto(
  z.object({ query: z.string().max(100).optional().describe('Part of the file name') }),
) {}

export class StudioMovieSongDto extends createZodDto(
  z
    .object({
      id: z.uuid(),
      kind: StudioMovieSongKindSchema,
      name: z.string(),
      durationSeconds: z.number().min(0).meta({ format: 'double' }),
    })
    .meta({ id: 'StudioMovieSongDto' }),
) {}

export class StudioMovieYearsQueryDto extends createZodDto(
  z.object({ personId: z.uuid().describe('One of your people') }),
) {}

const YearsFaceSchema = z
  .object({
    x: z.number().min(0).max(1).meta({ format: 'double' }).describe('Left edge, as a share of the photo’s width'),
    y: z.number().min(0).max(1).meta({ format: 'double' }).describe('Top edge, as a share of the photo’s height'),
    width: z.number().min(0).max(1).meta({ format: 'double' }),
    height: z.number().min(0).max(1).meta({ format: 'double' }),
  })
  .meta({ id: 'StudioMovieYearsFace' });

const YearsPeriodSchema = z
  .object({
    key: z.string().describe('`YYYY` for a year; `YYYY-MM` for a month, while the person is under three'),
    monthly: z.boolean(),
    assetId: z.uuid().describe('The photo picked for the period'),
    face: YearsFaceSchema,
  })
  .meta({ id: 'StudioMovieYearsPeriod' });

export class StudioMovieYearsDto extends createZodDto(
  z
    .object({
      periods: z.array(YearsPeriodSchema).describe('The photo picked for each period, oldest first'),
      minimumPeriods: z.int().min(1).describe('A movie needs at least this many periods'),
      lengthSeconds: z.number().min(0).meta({ format: 'double' }).describe('How long the movie would run'),
    })
    .meta({ id: 'StudioMovieYearsDto' }),
) {}
