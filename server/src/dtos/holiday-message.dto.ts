import { createZodDto } from 'nestjs-zod';
import z from 'zod';

// FL-2415: the once-a-year holiday message over the library.
const HolidayMessageQuerySchema = z
  .object({
    year: z.coerce
      .number()
      .int()
      .min(2026)
      .max(2100)
      .describe("The holiday year being celebrated, by the viewer's own calendar"),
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
    takenOn: z.string().meta({ format: 'date' }).describe('The day the photo was taken, where it was taken'),
  })
  .meta({ id: 'HolidayPhotoDto' });

const HolidayMessageResponseSchema = z
  .object({
    show: z.boolean().describe('Whether to play the message now'),
    playAgain: z.boolean().describe('Whether the viewer asked to see it each time the library opens'),
    photos: z
      .array(HolidayPhotoSchema)
      .describe("The viewer's best photos of past holidays, oldest first; empty when there are too few"),
  })
  .meta({ id: 'HolidayMessageResponseDto' });

export class HolidayMessageQueryDto extends createZodDto(HolidayMessageQuerySchema) {}
export class HolidayMessageUpdateDto extends createZodDto(HolidayMessageUpdateSchema) {}
export class HolidayMessageResponseDto extends createZodDto(HolidayMessageResponseSchema) {}
