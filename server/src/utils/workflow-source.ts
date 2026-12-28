import { CronTime } from 'cron';
import { createHash } from 'node:crypto';
import z from 'zod';
import { SearchFilterSchema } from 'src/dtos/search.dto.js';
import { ImageEnrichmentFilterSchema } from 'src/enum.js';

export const WorkflowSourceSchema = z
  .strictObject({
    filter: SearchFilterSchema,
    imageEnrichment: ImageEnrichmentFilterSchema.optional(),
    semantic: z
      .strictObject({
        query: z.string().trim().min(1).max(2000).optional(),
        queryAssetId: z.uuid().optional(),
        maxDistance: z.number().min(0).max(2).meta({ format: 'double' }),
      })
      .refine((value) => !!value.query !== !!value.queryAssetId, 'Choose text or a reference photo')
      .optional(),
    rollingDates: z
      .array(
        z.strictObject({
          field: z.enum(['takenAt', 'localDateTime', 'createdAt', 'updatedAt']),
          days: z.number().int().positive().max(36_500),
        }),
      )
      .max(4)
      .optional(),
  })
  .meta({ id: 'WorkflowSourceDto' });
// Paused imports retain invalid cron text; enabling and execution use the validator below.
export const WorkflowScheduleInputSchema = z
  .strictObject({ cron: z.string().trim().max(160) })
  .meta({ id: 'WorkflowScheduleDto' });
export const WorkflowScheduleSchema = z
  .strictObject({
    cron: z
      .string()
      .trim()
      .refine((cron) => {
        if (cron.split(/\s+/).length !== 5) return false;
        try {
          new CronTime(cron, 'UTC').getNextDateFrom(new Date(), 'UTC');
          return true;
        } catch {
          return false;
        }
      }, 'Choose a valid five-field cron schedule'),
  })
  .meta({ id: 'WorkflowScheduleDto' });
export type WorkflowSource = z.infer<typeof WorkflowSourceSchema>;
export type WorkflowSchedule = z.infer<typeof WorkflowScheduleSchema>;

export function resolveWorkflowSource(source: WorkflowSource, at: Date): WorkflowSource {
  const result = WorkflowSourceSchema.parse(JSON.parse(JSON.stringify(source)));
  for (const rolling of result.rollingDates ?? []) {
    result.filter[rolling.field] = { gte: new Date(at.getTime() - rolling.days * 86_400_000) };
  }
  delete result.rollingDates;
  return result;
}
export function nextWorkflowOccurrence(schedule: WorkflowSchedule, after: Date, timezone: string): Date {
  return new CronTime(schedule.cron, timezone).getNextDateFrom(after, timezone).toJSDate();
}

const hashDefinition = (definition: unknown, withLearnedAlbums: boolean): string =>
  createHash('sha256')
    .update(
      JSON.stringify(definition, (_key, value: unknown) => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
        const learned = !withLearnedAlbums && 'albumName' in value && !!value.albumName && 'albumIds' in value;
        return Object.fromEntries(
          Object.entries(learned ? { ...value, albumIds: [] } : value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        );
      }),
    )
    .digest('hex');

/**
 * What a workflow does, to tell whether it was edited. The album a step found or made by its name is left out:
 * the engine stores that id as the first photo runs, and the photos queued before it must still run.
 */
export const workflowDefinitionHash = (definition: unknown): string => hashDefinition(definition, false);

/** Whether `sha256` is this definition's hash, also one kept from before learned albums were left out of it. */
export const isWorkflowDefinition = (definition: unknown, sha256: string): boolean =>
  sha256 === workflowDefinitionHash(definition) || sha256 === hashDefinition(definition, true);

/**
 * What a source reads that Frameleaf works out some time after a photo arrives (FL-1970, FL-2025). `description`
 * and `sensitive` are the checks for sensitive content: no condition names them, but every photo waits for the one
 * that is on.
 */
export type WorkflowAnalysis =
  'description' | 'sensitive' | 'search' | 'faces' | 'text' | 'quality' | 'pets' | 'landmarks' | 'colors';

const ANALYSIS_FIELDS: Partial<Record<keyof WorkflowSource['filter'], WorkflowAnalysis>> = {
  personIds: 'faces',
  personCategoryIds: 'faces',
  hasPeople: 'faces',
  ocr: 'text',
  text: 'text',
  technicalScore: 'quality',
  petIds: 'pets',
  landmarkIds: 'landmarks',
  color: 'colors',
  hasTransparency: 'colors',
  descriptionStatus: 'description',
  sensitivity: 'sensitive',
};

/** The analyses the conditions of these sources wait for, "any of" branches included. */
export const workflowAnalyses = (sources: Array<WorkflowSource | null | undefined>): Set<WorkflowAnalysis> => {
  const analyses = new Set<WorkflowAnalysis>();
  for (const source of sources) {
    if (source?.semantic) analyses.add('search');
    for (const branch of [source?.filter ?? {}, ...(source?.filter?.or ?? [])]) {
      for (const [field, condition] of Object.entries(branch)) {
        const analysis = ANALYSIS_FIELDS[field as keyof typeof ANALYSIS_FIELDS];
        if (analysis && condition !== undefined) analyses.add(analysis);
      }
    }
  }
  return analyses;
};
