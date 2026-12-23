import { createZodDto } from 'nestjs-zod';
import z from 'zod';

const dateTimeString = () => z.string().meta({ format: 'date-time' });

const timeZone = z
  .string()
  .refine((value) => {
    // Postgres reads a bare offset the other way round (+01:00 is west of UTC), so only names are taken
    if (/^[+-]/.test(value)) {
      return false;
    }
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: value });
      return true;
    } catch {
      return false;
    }
  }, 'Unknown time zone')
  .default('UTC')
  .describe('IANA time zone the days are counted in');

const PersonResetModeSchema = z
  .enum(['merges', 'faces'])
  .describe('`merges` puts back the people merged in; `faces` takes the faces off and lets recognition sort them again')
  .meta({ id: 'PersonResetMode' });

const PersonResetStatusSchema = z
  .enum(['running', 'done', 'failed', 'undoing', 'undone'])
  .describe('How far a reset is')
  .meta({ id: 'PersonResetStatus' });

const PersonResetCreateSchema = z
  .object({
    ids: z.array(z.uuidv4()).min(1).max(1000).describe('People to reset'),
    mode: PersonResetModeSchema,
    days: z
      .array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/))
      .min(1)
      .max(1000)
      .optional()
      .describe('Only merges made on these days (YYYY-MM-DD), with `merges`; every merge without it'),
    mergedIds: z
      .array(z.uuidv4())
      .min(1)
      .max(1000)
      .optional()
      .describe('Only these merged people, with `merges`: the Undo of a merge just made'),
    timeZone,
    keepTagged: z.boolean().default(true).describe('Keep the faces the owner put on the person by hand, with `faces`'),
  })
  .meta({ id: 'PersonResetCreateDto' });

const PersonResetSchema = z
  .object({
    id: z.uuid().describe('Reset ID'),
    personId: z.uuidv4().describe('Person ID'),
    mode: PersonResetModeSchema,
    status: PersonResetStatusSchema,
    total: z.int().min(0).describe('Merges to undo, or faces to sort again'),
    done: z.int().min(0).describe('How many of them are done'),
    skipped: z.int().min(0).describe('Merged people who had no faces left to put back'),
    createdAt: dateTimeString().describe('When the reset was asked for'),
  })
  .meta({ id: 'PersonResetDto' });

const PersonMergedCountSchema = z
  .object({
    personId: z.uuidv4().describe('Person ID'),
    count: z.int().min(0).describe('People merged into this person that still stand'),
    needsCheck: z
      .boolean()
      .describe('More were merged in than the limit, and the owner has not said they are all this person'),
  })
  .meta({ id: 'PersonMergedCountDto' });

const PersonResetOverviewSchema = z
  .object({
    mergeLimit: z.int().describe('How many people may be merged before a merge has to be confirmed'),
    merged: z.array(PersonMergedCountSchema).describe('Everyone with people merged into them'),
    resets: z.array(PersonResetSchema).describe("Each person's latest reset, newest first"),
  })
  .meta({ id: 'PersonResetOverviewDto' });

const PersonMergeDaySchema = z
  .object({
    day: z.string().describe('The day, YYYY-MM-DD'),
    count: z.int().min(1).describe('People merged in that day'),
  })
  .meta({ id: 'PersonMergeDayDto' });

const PersonMergeDaysResponseSchema = z
  .object({ days: z.array(PersonMergeDaySchema).describe('Days with merges that still stand, newest first') })
  .meta({ id: 'PersonMergeDaysResponseDto' });

const PersonAlikeSchema = z
  .object({ ids: z.array(z.uuidv4()).min(2).max(20).describe('People to compare') })
  .meta({ id: 'PersonAlikeDto' });

const PersonAlikeResponseSchema = z
  .object({
    pairs: z
      .array(z.object({ first: z.uuidv4(), second: z.uuidv4() }).meta({ id: 'PersonAlikePairDto' }))
      .describe('Pairs whose faces look alike, by the measure merge suggestions use'),
  })
  .meta({ id: 'PersonAlikeResponseDto' });

export class PersonResetCreateDto extends createZodDto(PersonResetCreateSchema) {}
export class PersonResetDto extends createZodDto(PersonResetSchema) {}
export class PersonResetOverviewDto extends createZodDto(PersonResetOverviewSchema) {}
export class PersonMergeDaysQueryDto extends createZodDto(
  z.object({ timeZone }).meta({ id: 'PersonMergeDaysQueryDto' }),
) {}
export class PersonMergeDaysResponseDto extends createZodDto(PersonMergeDaysResponseSchema) {}
export class PersonAlikeDto extends createZodDto(PersonAlikeSchema) {}
export class PersonAlikeResponseDto extends createZodDto(PersonAlikeResponseSchema) {}
