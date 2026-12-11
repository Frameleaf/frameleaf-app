import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import {
  CloudCreateKindSchema,
  CloudCreateMovementSchema,
  CloudCreateStyleSchema,
  CloudMlJobActivityStageSchema,
} from 'src/dtos/cloud-ml-job.dto.js';
import { CLOUD_CREATE_ITEM_STATUSES } from 'src/utils/cloud-create.js';

/**
 * FL-1080: what Create made. A result is a new item of the person who asked for it, beside its original, with the
 * same date and place; the original is never changed.
 */

const usd = (description: string) => z.number().meta({ format: 'double' }).describe(description);

const AssetCreationSchema = z
  .object({
    assetId: z.string().describe('The result: a new photo (Restyle) or video (Animate)'),
    sourceAssetId: z
      .string()
      .nullable()
      .describe('The original it was made from; null when the caller cannot see the original'),
    sourceFileName: z
      .string()
      .optional()
      .describe('The original’s file name, only when the caller can see the original'),
    kind: CloudCreateKindSchema,
    label: z.string().describe('What the result is called, for example "Natural clip" or "Watercolour"'),
    modelSku: z.string().describe('The Frameleaf Cloud model that made it'),
    operationId: z.string().describe('The job that made it'),
    createdAt: z.string().meta({ format: 'date-time' }).describe('When the job was confirmed'),
    chargedUsd: z
      .number()
      .meta({ format: 'double' })
      .nullable()
      .optional()
      .describe(
        'What the AI Wallet was charged for this result, USD; null when not known yet, or for anyone but the requester',
      ),
  })
  .meta({ id: 'AssetCreationDto' });

const AssetCreationsSchema = z
  .object({
    madeFrom: AssetCreationSchema.nullable().describe('When this item is a result: what it was made from'),
    results: z.array(AssetCreationSchema).describe('Results made from this item that the caller can see, newest first'),
  })
  .meta({ id: 'AssetCreationsDto' });

const CloudCreationItemSchema = z
  .object({
    sourceAssetId: z.string().nullable().describe('null when the caller cannot see the original now'),
    status: z.enum(CLOUD_CREATE_ITEM_STATUSES).meta({ id: 'CloudCreateItemStatus' }),
    resultAssetId: z.string().nullable().describe('The new item, once made, when the caller can see it now'),
    refusal: z
      .object({ reason: z.string(), message: z.string() })
      .meta({ id: 'CloudCreationRefusalDto' })
      .nullable()
      .describe('Why Frameleaf Cloud declined this photo; never charged'),
  })
  .meta({ id: 'CloudCreationItemDto' });

const CloudCreationJobSchema = z
  .object({
    operationId: z.string().describe('The job; cancel it with cancelMediaOperation'),
    kind: CloudCreateKindSchema,
    activityStage: CloudMlJobActivityStageSchema,
    progress: z.number().meta({ format: 'double' }).describe('0 to 100'),
    etaSeconds: z.int().nullable().describe('Time left, when Frameleaf Cloud says'),
    createdAt: z.string().meta({ format: 'date-time' }),
    sourceAssetIds: z.array(z.string()).describe('The originals the caller can see now'),
    sourceFileName: z.string().optional().describe('The first original’s file name'),
    settings: z
      .object({
        movement: CloudCreateMovementSchema.optional(),
        lengthSeconds: z.int().optional(),
        hint: z.string().optional(),
        style: CloudCreateStyleSchema.optional(),
        strength: z.number().meta({ format: 'double' }).optional(),
      })
      .meta({ id: 'CloudCreationSettingsDto' }),
    unitUsd: usd('The fixed price of one result, USD'),
    quotedTotalUsd: usd('The price if every result is made, USD'),
    sample: z.boolean().describe('The prices are samples until they are set'),
    chargedUsd: z
      .number()
      .meta({ format: 'double' })
      .nullable()
      .describe('What the AI Wallet was charged once settled, USD; null until then'),
    items: z.array(CloudCreationItemSchema),
    error: z
      .object({ code: z.string(), message: z.string() })
      .meta({ id: 'CloudCreationErrorDto' })
      .nullable()
      .describe(
        'Why nothing was made: cloud_create_refused (every photo declined), cloud_ml_insufficient_credits, cloud_ml_daily_cap, or another failure',
      ),
  })
  .meta({ id: 'CloudCreationJobDto' });

const CloudCreatePricesSchema = z
  .object({
    animate5Usd: usd('A 5 second clip, USD'),
    animate10Usd: usd('A 10 second clip, USD'),
    restyleUsd: usd('One restyled photo, USD'),
    sample: z.boolean(),
  })
  .meta({ id: 'CloudCreatePricesDto' });

const CloudCreationsSchema = z
  .object({
    destinationId: z.string().nullable().describe('The Frameleaf Cloud destination to estimate with'),
    available: z.boolean().describe('Whether Create can go to Frameleaf Cloud now, from the last check'),
    reason: z
      .string()
      .nullable()
      .describe('not-set-up, turned-off, kept-on-this-server or an admission refusal, when not available'),
    availableUsd: z
      .number()
      .meta({ format: 'double' })
      .nullable()
      .describe('AI Wallet balance minus holds, USD, from the last check'),
    prices: CloudCreatePricesSchema.nullable()
      .optional()
      .describe('The fixed prices Frameleaf Cloud quotes now; null when not linked or not known'),
    inProgress: z.array(CloudCreationJobSchema),
    recent: z.array(AssetCreationSchema).describe('Results made, newest first'),
  })
  .meta({ id: 'CloudCreationsDto' });

export class AssetCreationDto extends createZodDto(AssetCreationSchema) {}
export class AssetCreationsDto extends createZodDto(AssetCreationsSchema) {}
export class CloudCreationJobDto extends createZodDto(CloudCreationJobSchema) {}
export class CloudCreationsDto extends createZodDto(CloudCreationsSchema) {}
export type CloudCreatePrices = z.infer<typeof CloudCreatePricesSchema>;
