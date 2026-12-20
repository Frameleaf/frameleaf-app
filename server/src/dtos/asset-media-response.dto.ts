import { createZodDto } from 'nestjs-zod';
import z from 'zod';

// ============================================================================
// Upload Status & Action Enums
// ============================================================================

export enum AssetMediaStatus {
  CREATED = 'created',
  DUPLICATE = 'duplicate',
}

export enum AssetUploadAction {
  ACCEPT = 'accept',
  REJECT = 'reject',
}

export enum AssetRejectReason {
  DUPLICATE = 'duplicate',
  UNSUPPORTED_FORMAT = 'unsupported-format',
}

export const AssetMediaStatusSchema = z
  .enum(AssetMediaStatus)
  .describe('Upload status')
  .meta({ id: 'AssetMediaStatus' });

const AssetUploadActionSchema = z.enum(AssetUploadAction).describe('Upload action').meta({ id: 'AssetUploadAction' });

const AssetRejectReasonSchema = z
  .enum(AssetRejectReason)
  .describe('Rejection reason if rejected')
  .meta({ id: 'AssetRejectReason' });

// ============================================================================
// Response Schemas
// ============================================================================

const AssetMediaResponseSchema = z
  .object({
    status: AssetMediaStatusSchema,
    id: z.uuidv4().describe('Asset media ID'),
  })
  .meta({ id: 'AssetMediaResponseDto' });

const AssetBulkUploadCheckResultSchema = z
  .object({
    id: z.string().describe('Client-side identifier echoed from the request to match results to inputs'),
    action: AssetUploadActionSchema,
    reason: AssetRejectReasonSchema.optional(),
    assetId: z.uuidv4().optional().describe('Existing asset ID if duplicate'),
    isTrashed: z.boolean().optional().describe('Whether existing asset is trashed'),
    deletedByOwner: z
      .boolean()
      .optional()
      .describe(
        'True when the account permanently deleted this item and asked for deleted items not to be uploaded again: an upload would be refused with 409 deleted_by_owner. Sent with action reject and no reason',
      ),
  })
  .meta({ id: 'AssetBulkUploadCheckResult' });

const AssetBulkUploadCheckResponseSchema = z
  .object({
    results: z.array(AssetBulkUploadCheckResultSchema).describe('Upload check results'),
  })
  .meta({ id: 'AssetBulkUploadCheckResponseDto' });

// ============================================================================
// DTO Classes
// ============================================================================

export class AssetMediaResponseDto extends createZodDto(AssetMediaResponseSchema) {}
export class AssetBulkUploadCheckResponseDto extends createZodDto(AssetBulkUploadCheckResponseSchema) {}
