import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import { AssetResponseSchema } from 'src/dtos/asset-response.dto.js';

// ============================================================================
// Reusable Schema Builders
// ============================================================================

const doubleField = () => z.number().meta({ format: 'double' });
const nonNegativeIntField = () => z.int().nonnegative();

const parseNumericQueryList = (value: unknown): number[] =>
  (Array.isArray(value) ? value : String(value).split(',')).map(Number);

// ============================================================================
// Duplicate Group & Resolution Schemas
// ============================================================================

// Duplicate group IDs accept any UUID version (v4 for visual similarity, v5 for exact file matches).
const DuplicateResponseSchema = z
  .object({
    duplicateId: z.uuid().describe('Duplicate group ID'),
    assets: z.array(AssetResponseSchema).describe('Duplicate assets'),
    identical: z
      .boolean()
      .optional()
      .describe(
        'Every photo shown is the very same file: the same SHA-256 and size, read from disk. Left out otherwise (FL-2090)',
      ),
    reviewRequiredReasons: z
      .array(z.string())
      .optional()
      .describe('Safety reasons that prevent unattended disposal of the non-suggested copies'),
    suggestedKeepAssetIds: z
      .array(z.uuidv4())
      .describe(
        'Suggested asset IDs to keep based on format preference (RAW, HEIC/HEIF/HIF, then other formats), file size and EXIF data',
      ),
  })
  .meta({ id: 'DuplicateResponseDto' });

const DuplicateResolveGroupSchema = z
  .object({
    duplicateId: z.uuid(),
    keepAssetIds: z.array(z.uuidv4()).describe('Asset IDs to keep'),
    trashAssetIds: z.array(z.uuidv4()).describe('Asset IDs to trash or delete'),
  })
  .meta({ id: 'DuplicateResolveGroupDto' });

const DuplicateResolveSchema = z
  .object({
    groups: z.array(DuplicateResolveGroupSchema).min(1).describe('List of duplicate groups to resolve'),
  })
  .meta({ id: 'DuplicateResolveDto' });

// ============================================================================
// Threshold Estimation & Recomparison Schemas
// ============================================================================

const DuplicateEstimateQuerySchema = z
  .object({
    maxDistances: z
      .preprocess(parseNumericQueryList, z.array(doubleField().min(0.001).max(0.1)).min(1).max(5))
      .describe('The distances to estimate groups for, from 0.001 (nearly identical) to 0.1'),
  })
  .meta({ id: 'DuplicateEstimateQueryDto' });

const DuplicateEstimateChoiceSchema = z
  .object({
    maxDistance: doubleField(),
    groups: nonNegativeIntField().describe('About how many look-alike groups this choice makes in this library'),
  })
  .meta({ id: 'DuplicateEstimateChoiceDto' });

const DuplicateEstimateResponseSchema = z
  .object({
    comparable: nonNegativeIntField().describe('Photos and videos that are compared'),
    groups: nonNegativeIntField().describe('Look-alike groups found so far'),
    choices: z.array(DuplicateEstimateChoiceSchema).describe('An estimate for each distance asked for'),
    seconds: nonNegativeIntField().describe('About how long comparing every photo again takes'),
    sampled: nonNegativeIntField().describe('How many photos the estimate is based on'),
  })
  .meta({ id: 'DuplicateEstimateResponseDto' });

const DuplicateRecompareSchema = z
  .object({
    when: z
      .enum(['now', 'tonight'])
      .describe('now: start comparing every photo again; tonight: in the next overnight run')
      .meta({ id: 'DuplicateRecompareWhen' }),
  })
  .meta({ id: 'DuplicateRecompareDto' });

// ============================================================================
// DTO Classes
// ============================================================================

export class DuplicateEstimateQueryDto extends createZodDto(DuplicateEstimateQuerySchema) {}
export class DuplicateEstimateResponseDto extends createZodDto(DuplicateEstimateResponseSchema) {}
export class DuplicateRecompareDto extends createZodDto(DuplicateRecompareSchema) {}
export class DuplicateResponseDto extends createZodDto(DuplicateResponseSchema) {}
export class DuplicateResolveGroupDto extends createZodDto(DuplicateResolveGroupSchema) {}
export class DuplicateResolveDto extends createZodDto(DuplicateResolveSchema) {}
