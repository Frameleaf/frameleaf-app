import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import { HOLIDAY_PLACES } from 'src/utils/holiday-photos.js';
import { stringToBool } from 'src/validation.js';

// FL-2415: the once-a-year holiday message over the library.
const HolidayMessageQuerySchema = z
  .object({
    year: z.coerce
      .number()
      .int()
      .min(2026)
      .max(2100)
      .describe("The holiday year being celebrated, by the viewer's own calendar"),
    replay: stringToBool.optional().describe('Play it even if it was seen: the viewer opened the link that replays it'),
  })
  .meta({ id: 'HolidayMessageQueryDto' });

const HolidayMessageUpdateSchema = z
  .object({
    year: z.int().min(2026).max(2100).describe('The holiday year whose message was seen'),
    playAgain: z.boolean().describe('Whether to play the message each time the library opens this holiday'),
  })
  .meta({ id: 'HolidayMessageUpdateDto' });

const HolidayPhotoSchema = z
  .object({
    id: z.uuidv4().describe('Photo ID'),
    place: z.string().describe('Where in the message it appears; pass it to change the photo'),
    x: z
      .number()
      .meta({ format: 'double' })
      .describe('What to keep in view when the photo is cropped, from 0 at its left edge to 1 at its right'),
    y: z
      .number()
      .meta({ format: 'double' })
      .describe('What to keep in view when the photo is cropped, from 0 at its top edge to 1 at its bottom'),
  })
  .meta({ id: 'HolidayPhotoDto' });

const HolidayMessageResponseSchema = z
  .object({
    show: z.boolean().describe('Whether to play the message now'),
    preparing: z.boolean().describe('Whether it would play now, but its photos are still being prepared'),
    version: z.number().int().describe('When its photos were prepared, in milliseconds; pass it when loading them'),
    playAgain: z.boolean().describe('Whether the viewer asked to see it each time the library opens'),
    photos: z
      .array(HolidayPhotoSchema)
      .describe("The viewer's best photos of past holidays, best first; empty when there are too few"),
    lines: z
      .object({
        snowman: HolidayPhotoSchema.optional(),
        sleigh: HolidayPhotoSchema.optional(),
        cookies: HolidayPhotoSchema.optional(),
        pajamas: HolidayPhotoSchema.optional(),
        grandma: HolidayPhotoSchema.optional(),
        dad: HolidayPhotoSchema.optional(),
        moments: HolidayPhotoSchema.optional(),
      })
      .meta({ id: 'HolidayLinesDto' })
      .describe('Photos that show what a line of the message names, where there is a clear one'),
  })
  .meta({ id: 'HolidayMessageResponseDto' });

const HolidayPhotoChangeSchema = z
  .object({
    place: z
      .string()
      .refine((place) => HOLIDAY_PLACES.includes(place), 'Unknown place')
      .describe("Where the photo appears: a line of the message, or a photo's place"),
    assetId: z.uuidv4().describe('The photo to show there'),
  })
  .meta({ id: 'HolidayPhotoChangeDto' });

const HolidayPhotoQuerySchema = z
  .object({
    version: z
      .string()
      .optional()
      .describe('The version of the message, so that a newer photo is not mistaken for this one'),
  })
  .meta({ id: 'HolidayPhotoQueryDto' });

export class HolidayPhotoQueryDto extends createZodDto(HolidayPhotoQuerySchema) {}
export class HolidayPhotoDto extends createZodDto(HolidayPhotoSchema) {}
export class HolidayPhotoChangeDto extends createZodDto(HolidayPhotoChangeSchema) {}
export class HolidayMessageQueryDto extends createZodDto(HolidayMessageQuerySchema) {}
export class HolidayMessageUpdateDto extends createZodDto(HolidayMessageUpdateSchema) {}
export class HolidayMessageResponseDto extends createZodDto(HolidayMessageResponseSchema) {}
