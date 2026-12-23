import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import { UserResponseSchema } from 'src/dtos/user.dto.js';
import { PartnerDirection } from 'src/repositories/partner.repository.js';
import { PARTNER_SCOPE_MAX_ITEMS } from 'src/utils/partner-scope.js';
import { stringToBool } from 'src/validation.js';

// ============================================================================
// Reusable Schema Builders & Enums
// ============================================================================

const nonNegativeInt = (description: string) => z.int().min(0).describe(description);
const scopeIdListField = (description: string) =>
  z.array(z.uuidv4()).max(PARTNER_SCOPE_MAX_ITEMS).optional().describe(description);

const lockedCountField = () =>
  z.int().min(0).optional().describe('How many of those items are Locked; only for a session unlocked with the PIN');

const PartnerDirectionSchema = z.enum(PartnerDirection).describe('Partner direction').meta({ id: 'PartnerDirection' });

const PartnerScopeModeSchema = z
  .enum(['everything', 'chosen'])
  .describe('What the partner receives: everything, or only what the owner chose')
  .meta({ id: 'PartnerScopeMode' });

// ============================================================================
// Partner Scope Schemas
// ============================================================================

const PartnerScopeUpdateSchema = z
  .object({
    mode: PartnerScopeModeSchema,
    sinceDate: z.iso
      .date()
      .nullable()
      .optional()
      .describe('Only items taken on or after this day (YYYY-MM-DD); with mode chosen'),
    albumIds: scopeIdListField('Albums the owner owns whose items are shared; with mode chosen'),
    personIds: scopeIdListField("The owner's people whose photos are shared; with mode chosen"),
    folders: z
      .array(z.string().min(1).max(4096))
      .max(PARTNER_SCOPE_MAX_ITEMS)
      .optional()
      .describe('Folders (and the folders inside them) whose items are shared; with mode chosen'),
  })
  .describe('What a partner receives')
  .meta({ id: 'PartnerScopeUpdateDto' });

const PartnerScopeLabelSchema = z
  .object({
    id: z.uuidv4(),
    name: z.string(),
  })
  .meta({ id: 'PartnerScopeLabelDto' });

const PartnerScopeSchema = z
  .object({
    mode: PartnerScopeModeSchema,
    sinceDate: z.iso.date().nullable().describe('Only items taken on or after this day'),
    albums: z.array(PartnerScopeLabelSchema).describe('Albums whose items are shared'),
    people: z.array(PartnerScopeLabelSchema).describe('People whose photos are shared'),
    folders: z.array(z.string()).describe('Folders whose items are shared'),
  })
  .describe('What a partner receives')
  .meta({ id: 'PartnerScopeDto' });

const PartnerScopeResponseSchema = PartnerScopeSchema.extend({
  count: nonNegativeInt('How many items this sends now'),
  lockedCount: lockedCountField(),
})
  .describe('What a partner receives, and how many items that is')
  .meta({ id: 'PartnerScopeResponseDto' });

const PartnerScopeEstimateSchema = z
  .object({
    count: nonNegativeInt('How many items this would send now'),
    lockedCount: lockedCountField(),
  })
  .meta({ id: 'PartnerScopeEstimateResponseDto' });

// ============================================================================
// Partner Request & Response Schemas
// ============================================================================

const PartnerCreateSchema = z
  .object({
    sharedWithId: z.uuidv4().describe('User ID to share with'),
    scope: PartnerScopeUpdateSchema.optional().describe('What the partner receives; everything when left out'),
  })
  .meta({ id: 'PartnerCreateDto' });

// Kept as an empty object contract for clients that still issue partner update requests.
const PartnerUpdateSchema = z.object({}).meta({ id: 'PartnerUpdateDto' });

const PartnerSearchSchema = z
  .object({
    direction: PartnerDirectionSchema,
    withReceivedCount: stringToBool
      .optional()
      .describe('With direction shared-with: include how many items in your own library are copies from each partner'),
  })
  .meta({ id: 'PartnerSearchDto' });

const PartnerBackfillSchema = z
  .object({
    state: z.enum(['pending', 'running', 'done', 'stopped']).describe('Where the first copy stands'),
    total: nonNegativeInt('Items to copy'),
    done: nonNegativeInt('Items copied so far'),
  })
  .meta({ id: 'PartnerBackfillDto' });

const PartnerResponseSchema = UserResponseSchema.extend({
  backfill: PartnerBackfillSchema.nullable()
    .optional()
    .describe('Copy progress of the library shared this way; null when it was never copied'),
  scope: PartnerScopeSchema.optional().describe('What the library shared this way sends'),
  receivedCount: z
    .int()
    .min(0)
    .optional()
    .describe('How many items in your own library are copies from this partner; only when asked for'),
})
  .describe('Partner response')
  .meta({ id: 'PartnerResponseDto' });

const PartnerCopyCleanupSchema = z
  .object({
    state: z.enum(['pending', 'running', 'done', 'failed']).describe('Where the copy removal job stands'),
    total: nonNegativeInt('Copied items to remove'),
    done: nonNegativeInt('Copied items removed so far'),
  })
  .meta({ id: 'PartnerCopyCleanupDto' });

const PartnerCopySummaryResponseSchema = z
  .object({
    assetCount: nonNegativeInt('Photos and videos in your library copied from this partner'),
    albumCount: nonNegativeInt('Albums in your library copied from this partner'),
    lockedCount: nonNegativeInt('Locked copies received from this partner'),
    editedCount: nonNegativeInt('Copies whose metadata you have edited'),
    cleanup: PartnerCopyCleanupSchema.nullable().describe('Current or most recent removal progress, if any'),
  })
  .meta({ id: 'PartnerCopySummaryResponseDto' });

const FormerPartnerCopiesResponseSchema = PartnerCopySummaryResponseSchema.extend({
  partnerId: z.uuidv4().describe('Former partner user ID'),
  name: z.string().describe('Former partner name, if the account still exists'),
  email: z.string().describe('Former partner email, if the account still exists'),
}).meta({ id: 'FormerPartnerCopiesResponseDto' });

// ============================================================================
// DTO Classes
// ============================================================================

export class PartnerCreateDto extends createZodDto(PartnerCreateSchema) {}
export class PartnerUpdateDto extends createZodDto(PartnerUpdateSchema) {}
export class PartnerSearchDto extends createZodDto(PartnerSearchSchema) {}
export class PartnerResponseDto extends createZodDto(PartnerResponseSchema) {}
export class PartnerScopeUpdateDto extends createZodDto(PartnerScopeUpdateSchema) {}
export class PartnerScopeDto extends createZodDto(PartnerScopeSchema) {}
export class PartnerScopeResponseDto extends createZodDto(PartnerScopeResponseSchema) {}
export class PartnerScopeEstimateResponseDto extends createZodDto(PartnerScopeEstimateSchema) {}
export class PartnerCopySummaryResponseDto extends createZodDto(PartnerCopySummaryResponseSchema) {}
export class FormerPartnerCopiesResponseDto extends createZodDto(FormerPartnerCopiesResponseSchema) {}
