import { createZodDto } from 'nestjs-zod';
import z from 'zod';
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
      })
      .meta({ id: 'HolidayLinesDto' })
      .describe('Photos that show what a line of the message names, where there is a clear one'),
  })
  .meta({ id: 'HolidayMessageResponseDto' });

const HolidayPhotoQuerySchema = z
  .object({
    version: z
      .string()
      .optional()
      .describe('The version of the message, so that a newer photo is not mistaken for this one'),
  })
  .meta({ id: 'HolidayPhotoQueryDto' });

export class HolidayPhotoQueryDto extends createZodDto(HolidayPhotoQuerySchema) {}
export class HolidayMessageQueryDto extends createZodDto(HolidayMessageQuerySchema) {}
export class HolidayMessageUpdateDto extends createZodDto(HolidayMessageUpdateSchema) {}
export class HolidayMessageResponseDto extends createZodDto(HolidayMessageResponseSchema) {}
