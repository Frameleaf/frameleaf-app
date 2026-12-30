import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import { IntegrityReport, IntegrityReportSchema } from 'src/enum.js';

// ============================================================================
// Reusable Schema Builders
// ============================================================================

const nonNegativeIntField = () => z.int().nonnegative();
const dateTimeStringField = () => z.string().meta({ format: 'date-time' });
const nullableDateTimeField = (description: string) => dateTimeStringField().nullable().describe(description);

// ============================================================================
// Request & Parameter Schemas
// ============================================================================

const IntegrityGetReportSchema = z
  .object({
    type: IntegrityReportSchema,
    cursor: z.string().optional().describe('Cursor for pagination'),
    limit: z.coerce.number().int().positive().default(500).optional().describe('Number of items per page'),
  })
  .meta({ id: 'IntegrityGetReportDto' });

const IntegrityDeleteReportSchema = z
  .object({
    type: IntegrityReportSchema,
  })
  .meta({ id: 'IntegrityDeleteReportDto' });

const IntegrityReportParamSchema = z
  .object({
    type: IntegrityReportSchema,
  })
  .meta({ id: 'IntegrityReportDto' });

const IntegrityFindingAssetsSchema = z
  .object({
    kind: z.enum(['missing', 'damaged']).describe('Which findings').meta({ id: 'IntegrityFindingKind' }),
  })
  .meta({ id: 'IntegrityFindingAssetsDto' });

// ============================================================================
// Summary, Report & Overview Response Schemas
// ============================================================================

const IntegrityReportSummaryResponseSchema = z
  .object({
    [IntegrityReport.ChecksumFail]: nonNegativeIntField(),
    [IntegrityReport.MissingFile]: nonNegativeIntField(),
    [IntegrityReport.UntrackedFile]: nonNegativeIntField(),
  })
  .meta({ id: 'IntegrityReportSummaryResponseDto' });

const IntegrityCheckRunsResponseSchema = z
  .object({
    [IntegrityReport.ChecksumFail]: nullableDateTimeField('When the checksum check last completed a full pass'),
    [IntegrityReport.MissingFile]: nullableDateTimeField('When the missing-file check last completed'),
    [IntegrityReport.UntrackedFile]: nullableDateTimeField('When the untracked-file check last completed'),
  })
  .meta({ id: 'IntegrityCheckRunsResponseDto' });

const IntegrityReportFileKindSchema = z
  .enum(['photo', 'video', 'sidecar', 'made', 'other'])
  .describe(
    'What kind of file the finding is about: a photo, a video, an XMP file, a file made by Frameleaf, or another file',
  )
  .meta({ id: 'IntegrityReportFileKind' });

const IntegrityReportResponseItemSchema = z.object({
  id: z.uuidv4().describe('Integrity report item id'),
  type: IntegrityReportSchema,
  path: z.string().describe('Integrity report item path'),
  assetId: z.uuidv4().nullable().describe('The photo id when the finding is about an indexed photo; null otherwise'),
  originalFileName: z
    .string()
    .nullable()
    .describe(
      "The photo's own file name (FL-737) when the finding is about its original; null for a thumbnail or other derived file, and for a file that belongs to no photo",
    ),
  fileKind: IntegrityReportFileKindSchema,
  ownerId: z
    .uuidv4()
    .nullable()
    .describe('The account the file belongs to, when known; null when it belongs to no account'),
  ownerName: z.string().nullable().describe('The name of the account the file belongs to, when known'),
  viewable: z
    .boolean()
    .describe(
      'Whether the signed-in person may download or delete this file: it is their own, or it belongs to no account',
    ),
});

const IntegrityReportResponseSchema = z
  .object({
    items: z.array(IntegrityReportResponseItemSchema),
    nextCursor: z.string().optional(),
  })
  .meta({ id: 'IntegrityReportResponseDto' });

const IntegrityReportClearResponseSchema = z
  .object({
    cleared: nonNegativeIntField().describe('Findings removed from the list; no file or photo was changed'),
  })
  .meta({ id: 'IntegrityReportClearResponseDto' });

const IntegrityRemakeMissingResponseSchema = z
  .object({
    queued: nonNegativeIntField().describe('Missing preview and playback files queued to be made again'),
    previews: nonNegativeIntField().describe('Photos and videos queued for preview generation'),
    videos: nonNegativeIntField().describe('Videos queued for playback copy transcoding'),
    skipped: nonNegativeIntField().describe(
      'Missing files skipped because their original is missing or damaged, or their folder cannot be reached',
    ),
  })
  .meta({ id: 'IntegrityRemakeMissingResponseDto' });

const IntegrityUnreachableFolderSchema = z
  .object({
    kind: z
      .enum(['storage', 'library'])
      .describe("storage: Frameleaf's own folders; library: an external library's folder")
      .meta({ id: 'IntegrityUnreachableFolderKind' }),
    name: z.string().describe('The external library’s name; empty for Frameleaf’s own folders'),
    path: z.string().describe('The folder on the server'),
    missing: nonNegativeIntField().describe('Missing-file findings inside this folder'),
  })
  .meta({ id: 'IntegrityUnreachableFolderDto' });

const IntegrityCheckProgressSchema = z
  .object({
    type: IntegrityReportSchema,
    startedAt: dateTimeStringField(),
    done: nonNegativeIntField().describe('Parts finished: batches of files, or files read by the damage check'),
    total: nonNegativeIntField().nullable().describe('Parts in this run; null until they are all counted'),
  })
  .meta({ id: 'IntegrityCheckProgressDto' });

const IntegrityCheckHistoryEntrySchema = z
  .object({
    type: IntegrityReportSchema,
    startedAt: dateTimeStringField(),
    finishedAt: dateTimeStringField(),
    outcome: z
      .enum(['completed', 'paused', 'stopped'])
      .describe(
        'completed: it looked at everything; paused: the damage check reached its nightly limit and carries on next night; stopped: an administrator stopped it',
      )
      .meta({ id: 'IntegrityCheckOutcome' }),
    found: nonNegativeIntField().describe('Findings in its list when it ended'),
    checked: nonNegativeIntField().nullable().describe('Files it looked at, when counted'),
    encrypted: nonNegativeIntField()
      .optional()
      .describe('Encrypted Locked files the damage check passed over: encrypted, not checked (not counted in checked)'),
  })
  .meta({ id: 'IntegrityCheckHistoryEntryDto' });

const IntegrityMissingKindsSchema = z
  .object({
    originals: nonNegativeIntField().describe('Original photos and videos'),
    sidecars: nonNegativeIntField().describe('XMP files'),
    remakeable: nonNegativeIntField().describe('Files Frameleaf can make again, such as previews'),
  })
  .meta({ id: 'IntegrityMissingKindsDto' });

const IntegrityOverviewResponseSchema = z
  .object({
    missing: nonNegativeIntField().describe('Missing files, each counted once across both checkers'),
    missingKinds: IntegrityMissingKindsSchema.describe('The missing files by kind; together they equal missing'),
    damaged: nonNegativeIntField().describe('Damaged files, each counted once across both checkers'),
    unreadable: nonNegativeIntField().describe(
      'How many of the damaged files won’t open but have not changed since they were stored',
    ),
    stray: nonNegativeIntField().describe('Files on the drive that are in no library'),
    rawToMatch: nonNegativeIntField().describe('Missing photos whose original is a RAW file'),
    unreachable: z.array(IntegrityUnreachableFolderSchema).describe('Folders of originals that cannot be reached'),
    running: z.array(IntegrityCheckProgressSchema).describe('Checks in progress'),
    history: z.array(IntegrityCheckHistoryEntrySchema).describe('The most recent checks, newest first'),
  })
  .meta({ id: 'IntegrityOverviewResponseDto' });

const IntegrityFindingAssetsResponseSchema = z
  .object({
    assetIds: z.array(z.uuidv4()).describe('Photos behind the findings, at most 10,000'),
  })
  .meta({ id: 'IntegrityFindingAssetsResponseDto' });

const IntegrityCheckOneResponseSchema = z
  .object({
    result: z
      .enum(['passed', 'mismatched', 'missing', 'unreadable', 'encrypted', 'unverifiable'])
      .describe(
        'passed: matches its checksum; mismatched: damaged; missing or unreadable: the file could not be read; encrypted: a Locked file, intact by its own seal; unverifiable: no checksum to compare',
      )
      .meta({ id: 'IntegrityCheckOneResult' }),
  })
  .meta({ id: 'IntegrityCheckOneResponseDto' });

// ============================================================================
// DTO Classes & Exported Types
// ============================================================================

export type IntegrityUnreachableFolder = z.infer<typeof IntegrityUnreachableFolderSchema>;

export class IntegrityOverviewResponseDto extends createZodDto(IntegrityOverviewResponseSchema) {}
export class IntegrityFindingAssetsDto extends createZodDto(IntegrityFindingAssetsSchema) {}
export class IntegrityFindingAssetsResponseDto extends createZodDto(IntegrityFindingAssetsResponseSchema) {}
export class IntegrityReportClearResponseDto extends createZodDto(IntegrityReportClearResponseSchema) {}
export class IntegrityRemakeMissingResponseDto extends createZodDto(IntegrityRemakeMissingResponseSchema) {}
export class IntegrityCheckOneResponseDto extends createZodDto(IntegrityCheckOneResponseSchema) {}
export class IntegrityReportSummaryResponseDto extends createZodDto(IntegrityReportSummaryResponseSchema) {}
export class IntegrityCheckRunsResponseDto extends createZodDto(IntegrityCheckRunsResponseSchema) {}
export class IntegrityGetReportDto extends createZodDto(IntegrityGetReportSchema) {}
export class IntegrityDeleteReportDto extends createZodDto(IntegrityDeleteReportSchema) {}
export class IntegrityReportResponseDto extends createZodDto(IntegrityReportResponseSchema) {}
export class IntegrityReportTypeParamDto extends createZodDto(IntegrityReportParamSchema) {}
