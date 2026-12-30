import { createZodDto } from 'nestjs-zod';
import z from 'zod';

const count = z.int().nonnegative();
const dateTime = z.string().meta({ format: 'date-time' });

const SamePhotoGroupSchema = z
  .enum(['strong', 'likely', 'possible'])
  .describe('Match confidence tier: strong, likely, or possible')
  .meta({ id: 'SamePhotoGroup' });

const SamePhotoDecisionKindSchema = z
  .enum(['confirmed', 'rejected'])
  .describe('What the person answered: confirmed (same photo) or rejected (not the same)')
  .meta({ id: 'SamePhotoDecisionKind' });

const SamePhotoBlockedReasonSchema = z
  .enum(['edited', 'favorited', 'in-album'])
  .describe('Why an already-added photo cannot be confirmed as the missing photo')
  .meta({ id: 'SamePhotoBlockedReason' });

const SamePhotoOtherPeopleSchema = z
  .object({
    peopleCount: count.describe('How many other people have waiting pairs'),
    pairCount: count.describe('How many total pairs are waiting across other people'),
  })
  .meta({ id: 'SamePhotoOtherPeopleDto' });

const SamePhotoSummaryResponseSchema = z
  .object({
    strong: count.describe('Waiting strong matches for the signed-in person'),
    together: count.describe('Strong matches where one file fits one photo and can be confirmed together'),
    likely: count.describe('Waiting likely matches for the signed-in person'),
    possible: count.describe('Waiting possible matches for the signed-in person'),
    total: count.describe('Total waiting matches for the signed-in person'),
    answered: count.describe('Active answers recorded by the signed-in person'),
    previewAssetIds: z
      .array(z.uuidv4())
      .describe('Up to 5 of the signed-in person’s own missing photo IDs with saved previews'),
    otherPeople: SamePhotoOtherPeopleSchema.nullable().describe(
      'Administrator-only anonymized count of other people with waiting pairs; null for non-administrators',
    ),
  })
  .meta({ id: 'SamePhotoSummaryResponseDto' });

const SamePhotoEvidenceSchema = z
  .object({
    time: z.boolean().optional(),
    camera: z.boolean().optional(),
    pixels: z.boolean().optional(),
    name: z.boolean().optional(),
    size: z.boolean().optional(),
  })
  .meta({ id: 'SamePhotoEvidenceDto' });

const SamePhotoFactsSchema = z
  .object({
    takenAt: dateTime.nullable(),
    camera: z.string().nullable(),
    width: z.int().positive().nullable(),
    height: z.int().positive().nullable(),
    sizeInBytes: count.nullable(),
  })
  .meta({ id: 'SamePhotoFactsDto' });

const SamePhotoKeepsSchema = z
  .object({
    albumCount: count,
    personCount: count,
    isEdited: z.boolean(),
    isFavorite: z.boolean(),
  })
  .meta({ id: 'SamePhotoKeepsDto' });

const SamePhotoCandidateFileSchema = z
  .object({
    foundFileId: z.uuidv7(),
    fileName: z.string(),
    displayPath: z.string(),
    added: z.boolean().describe('Whether Frameleaf already added this file as a photo of its own'),
    addedAssetId: z.uuidv4().nullable().describe('Asset ID when already added as a photo of its own'),
    addedAt: dateTime.nullable().describe('When Frameleaf added this file as a photo of its own'),
    blockedReason: SamePhotoBlockedReasonSchema.nullable(),
    blockedAlbumName: z.string().nullable(),
    group: SamePhotoGroupSchema,
    same: SamePhotoEvidenceSchema,
    facts: SamePhotoFactsSchema,
  })
  .meta({ id: 'SamePhotoCandidateFileDto' });

const SamePhotoPairSchema = z
  .object({
    assetId: z.uuidv4(),
    fileName: z.string(),
    hasPreview: z.boolean(),
    group: SamePhotoGroupSchema,
    together: z.boolean().describe('Whether this pair is eligible for Confirm all strong matches'),
    keeps: SamePhotoKeepsSchema,
    facts: SamePhotoFactsSchema,
    files: z.array(SamePhotoCandidateFileSchema),
  })
  .meta({ id: 'SamePhotoPairDto' });

const SamePhotoListQuerySchema = z
  .object({
    group: SamePhotoGroupSchema,
    skip: z.coerce.number().int().nonnegative().default(0).optional(),
    take: z.coerce.number().int().positive().max(200).default(50).optional(),
  })
  .meta({ id: 'SamePhotoListQueryDto' });

const SamePhotoPairListResponseSchema = z
  .object({
    items: z.array(SamePhotoPairSchema),
    total: count,
  })
  .meta({ id: 'SamePhotoPairListResponseDto' });

const SamePhotoAnswerSchema = z
  .object({
    assetId: z.uuidv4(),
    foundFileId: z.uuidv7(),
  })
  .meta({ id: 'SamePhotoAnswerDto' });

const SamePhotoDecisionSchema = z
  .object({
    id: z.uuidv7(),
    assetId: z.uuidv4(),
    assetFileName: z.string(),
    foundFileId: z.uuidv7(),
    foundFileName: z.string(),
    addedAssetId: z.uuidv4().nullable(),
    decision: SamePhotoDecisionKindSchema,
    decidedAt: dateTime,
  })
  .meta({ id: 'SamePhotoDecisionDto' });

const SamePhotoBatchSummarySchema = z
  .object({
    batchId: z.uuidv4(),
    count,
    decidedAt: dateTime,
  })
  .meta({ id: 'SamePhotoBatchSummaryDto' });

const SamePhotoAnsweredQuerySchema = z
  .object({
    skip: z.coerce.number().int().nonnegative().default(0).optional(),
    take: z.coerce.number().int().positive().max(200).default(50).optional(),
  })
  .meta({ id: 'SamePhotoAnsweredQueryDto' });

const SamePhotoAnsweredListResponseSchema = z
  .object({
    batches: z.array(SamePhotoBatchSummarySchema),
    items: z.array(SamePhotoDecisionSchema),
    total: count,
  })
  .meta({ id: 'SamePhotoAnsweredListResponseDto' });

const SamePhotoConfirmStrongResponseSchema = z
  .object({
    confirmed: count,
    skipped: count,
    batchId: z.uuidv4().nullable(),
  })
  .meta({ id: 'SamePhotoConfirmStrongResponseDto' });

const SamePhotoUndoResponseSchema = z
  .object({
    undone: z.boolean(),
    decision: SamePhotoDecisionKindSchema,
  })
  .meta({ id: 'SamePhotoUndoResponseDto' });

const SamePhotoUndoBatchResponseSchema = z
  .object({
    undone: count,
    skipped: count,
  })
  .meta({ id: 'SamePhotoUndoBatchResponseDto' });

export class SamePhotoSummaryResponseDto extends createZodDto(SamePhotoSummaryResponseSchema) {}
export class SamePhotoListQueryDto extends createZodDto(SamePhotoListQuerySchema) {}
export class SamePhotoPairDto extends createZodDto(SamePhotoPairSchema) {}
export class SamePhotoPairListResponseDto extends createZodDto(SamePhotoPairListResponseSchema) {}
export class SamePhotoAnswerDto extends createZodDto(SamePhotoAnswerSchema) {}
export class SamePhotoDecisionDto extends createZodDto(SamePhotoDecisionSchema) {}
export class SamePhotoAnsweredQueryDto extends createZodDto(SamePhotoAnsweredQuerySchema) {}
export class SamePhotoAnsweredListResponseDto extends createZodDto(SamePhotoAnsweredListResponseSchema) {}
export class SamePhotoConfirmStrongResponseDto extends createZodDto(SamePhotoConfirmStrongResponseSchema) {}
export class SamePhotoUndoResponseDto extends createZodDto(SamePhotoUndoResponseSchema) {}
export class SamePhotoUndoBatchResponseDto extends createZodDto(SamePhotoUndoBatchResponseSchema) {}
