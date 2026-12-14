import { createZodDto } from 'nestjs-zod';
import z from 'zod';

/**
 * Google Photos import contracts (FL-65, `IMP-001`).
 *
 * Server paths never appear in a response: sources are named by the file the owner chose or the
 * directory's own name, and files by their path inside the export. Items that would go into Locked
 * are left out of every listing for a session that has not unlocked Locked, and only counted.
 */

export const TakeoutStateSchema = z
  .enum([
    'sources',
    'queued',
    'scanning',
    'review',
    'importing',
    'paused',
    'cancelling',
    'cancelled',
    'failed',
    'completed',
  ])
  .describe('Where the import is: staging sources, a scan or import job at work, awaiting review, or done')
  .meta({ id: 'TakeoutState' });

export const TakeoutPhaseSchema = z
  .enum(['sources', 'scanning', 'review', 'importing', 'completed'])
  .describe('The step the import has reached')
  .meta({ id: 'TakeoutPhase' });

export const TakeoutItemStateSchema = z
  .enum(['ready', 'review', 'importing', 'imported', 'matched', 'skipped', 'failed'])
  .describe('What happened to one photo or video')
  .meta({ id: 'TakeoutItemState' });

export const TakeoutPairStateSchema = z
  .enum(['suggested', 'approved', 'skipped', 'linked', 'failed'])
  .describe('A possible Live Photo pair and the owner’s decision')
  .meta({ id: 'TakeoutPairState' });

export const TakeoutWarningSchema = z
  .enum(['ambiguous_sidecar', 'no_sidecar', 'invalid_sidecar', 'trashed', 'locked'])
  .describe('Why an item needs attention')
  .meta({ id: 'TakeoutWarning' });

export const TakeoutActionSchema = z
  .enum(['scan', 'import'])
  .describe('The step a job carries out')
  .meta({ id: 'TakeoutAction' });

export const TakeoutControlActionSchema = z
  .enum(['pause', 'resume', 'cancel'])
  .describe('What to do with the running job')
  .meta({ id: 'TakeoutControlAction' });

export const TakeoutSourceKindSchema = z
  .enum(['zip', 'directory'])
  .describe('An uploaded archive or a server directory')
  .meta({ id: 'TakeoutSourceKind' });

export const TakeoutItemKindSchema = z
  .enum(['image', 'video'])
  .describe('Photo or video')
  .meta({ id: 'TakeoutItemKind' });

/**
 * FL-1045: an input choice only. A response names the format as plain text (`options.format`), so a
 * format added later never breaks a client that decodes responses strictly.
 */
export const TakeoutFormatSchema = z
  .enum(['google', 'flickr', 'whatsapp', 'telegram'])
  .describe(
    'The kind of export the import reads: a Google Photos Takeout, a Flickr account export, a WhatsApp chat export or a Telegram Desktop export',
  )
  .meta({ id: 'TakeoutFormat' });

const TakeoutMetadataSchema = z
  .object({
    title: z.string().describe('File name Google Photos recorded'),
    description: z.string().optional().describe('Description'),
    takenAt: z.string().optional().describe('When the photo was taken (ISO 8601)'),
    createdAt: z.string().optional().describe('When Google Photos received the photo (ISO 8601)'),
    latitude: z.number().meta({ format: 'double' }).optional().describe('Latitude'),
    longitude: z.number().meta({ format: 'double' }).optional().describe('Longitude'),
    favorite: z.boolean().optional().describe('Favorite in Google Photos'),
    archived: z.boolean().optional().describe('Archived in Google Photos'),
    locked: z.boolean().optional().describe('In the Google Photos Locked Folder; imported into Locked'),
    trashed: z.boolean().optional().describe('In the Google Photos trash; not imported'),
    tags: z.array(z.string()).optional().describe('Tags the source recorded'),
    private: z
      .boolean()
      .optional()
      .describe('The source said the photo was not public; it goes into Locked only when `lockPrivate` is chosen'),
    sender: z
      .string()
      .optional()
      .describe(
        'Who sent the photo in a chat; written in front of the description only when `senderInDescription` is chosen',
      ),
  })
  .meta({ id: 'TakeoutMetadataDto' });

export const TakeoutOptionsSchema = z
  .object({
    descriptions: z.boolean().default(true).describe('Bring over descriptions'),
    dates: z.boolean().default(true).describe('Bring over the dates photos were taken'),
    locations: z.boolean().default(true).describe('Bring over locations'),
    favorites: z.boolean().default(true).describe('Bring over favorites'),
    archive: z.boolean().default(true).describe('Bring over archived photos as archived'),
    albums: z
      .boolean()
      .default(true)
      .describe('Recreate album memberships, including for photos already in the library'),
    sidecarReview: z
      .boolean()
      .default(false)
      .describe(
        'Let the owner choose for items whose metadata sidecars disagree; they wait while everything else imports. Off imports them with the most likely sidecar',
      ),
    updateMatchedMetadata: z
      .boolean()
      .default(false)
      .describe('Fill metadata missing from photos already in the library; values already there are never replaced'),
    includeTrashed: z
      .boolean()
      .default(false)
      .describe('Bring in photos that were in the Google Photos trash; otherwise they are skipped'),
    selectedAlbums: z
      .array(z.string().max(4096))
      .max(20_000)
      .optional()
      .describe('Album folders to recreate; omitted means every folder that is not a year folder'),
    lockPrivate: z
      .boolean()
      .optional()
      .describe(
        'Put photos the source marked as not public into Locked; omitted or false imports them as normal photos',
      ),
    albumPerChat: z
      .boolean()
      .optional()
      .describe('Chat exports: make an album for each chat, named after it; omitted means true'),
    senderInDescription: z
      .boolean()
      .optional()
      .describe(
        'Chat exports: start the description of each photo with who sent it (“Sent by Morgan”); omitted means false',
      ),
  })
  .meta({ id: 'TakeoutOptionsDto' });

export class TakeoutOptionsDto extends createZodDto(TakeoutOptionsSchema) {}

/** The choices as the import holds them; every switch is present. */
const TakeoutOptionsResponseSchema = z
  .object({
    descriptions: z.boolean(),
    dates: z.boolean(),
    locations: z.boolean(),
    favorites: z.boolean(),
    archive: z.boolean(),
    albums: z.boolean(),
    sidecarReview: z.boolean(),
    updateMatchedMetadata: z.boolean(),
    includeTrashed: z.boolean(),
    selectedAlbums: z.array(z.string()).optional(),
    format: z
      .string()
      .optional()
      .describe(
        'The kind of export the import reads, when it is not a Google Photos Takeout: `flickr`, `whatsapp` or `telegram`',
      ),
    lockPrivate: z.boolean().optional().describe('Photos the source marked as not public go into Locked'),
    albumPerChat: z.boolean().optional().describe('Present and false when albums per chat were turned off'),
    senderInDescription: z.boolean().optional().describe('The sender’s name is written to each photo’s description'),
  })
  .meta({ id: 'TakeoutOptionsResponseDto' });

export class TakeoutCreateDto extends createZodDto(
  z
    .object({
      name: z.string().trim().min(1).max(200).describe('A name for this import'),
      rootId: z
        .string()
        .max(32)
        .optional()
        .describe('Administrators only: the permitted import root to read a server directory from'),
      directory: z
        .string()
        .max(4096)
        .optional()
        .describe('Administrators only: the directory inside the root, relative to it; empty for the root itself'),
      format: TakeoutFormatSchema.optional().describe(
        'The kind of export to import; omitted means a Google Photos Takeout. It cannot be changed afterwards',
      ),
    })
    .meta({ id: 'TakeoutCreateDto' }),
) {}

export class TakeoutArchiveCreateDto extends createZodDto(
  z
    .object({
      name: z
        .string()
        .trim()
        .min(1)
        .max(255)
        .refine((name) => name.toLowerCase().endsWith('.zip'), 'Select a ZIP archive')
        .describe('The archive’s file name'),
      size: z
        .int()
        .min(22)
        .max(1024 ** 4)
        .describe('The archive’s size in bytes'),
    })
    .meta({ id: 'TakeoutArchiveCreateDto' }),
) {}

export class TakeoutParamsDto extends createZodDto(z.object({ id: z.uuid() })) {}
export class TakeoutArchiveParamsDto extends createZodDto(z.object({ id: z.uuid(), archiveId: z.uuid() })) {}
export class TakeoutItemParamsDto extends createZodDto(z.object({ id: z.uuid(), itemId: z.uuid() })) {}

export class TakeoutChunkQueryDto extends createZodDto(
  z.object({
    offset: z.coerce
      .number()
      .int()
      .min(0)
      .max(1024 ** 4)
      .describe('Byte offset of this chunk'),
  }),
) {}

export class TakeoutVerifyChunkDto extends createZodDto(
  z
    .object({
      offset: z.int().min(0).describe('Byte offset of the range'),
      size: z
        .int()
        .min(1)
        .max(8 * 1024 * 1024)
        .describe('Length of the range'),
      sha256: z
        .string()
        .regex(/^[a-f0-9]{64}$/u)
        .describe('SHA-256 of the range, hex'),
    })
    .meta({ id: 'TakeoutVerifyChunkDto' }),
) {}

export class TakeoutItemQueryDto extends createZodDto(
  z.object({
    offset: z.coerce.number().int().min(0).default(0).describe('Items to skip'),
    limit: z.coerce.number().int().min(1).max(200).default(100).describe('Items to return'),
    state: TakeoutItemStateSchema.optional(),
  }),
) {}

export class TakeoutPairQueryDto extends createZodDto(
  z.object({
    offset: z.coerce.number().int().min(0).default(0).describe('Pairs to skip'),
    limit: z.coerce.number().int().min(1).max(200).default(100).describe('Pairs to return'),
    state: TakeoutPairStateSchema.optional(),
  }),
) {}

export class TakeoutControlDto extends createZodDto(
  z.object({ action: TakeoutControlActionSchema }).meta({ id: 'TakeoutControlDto' }),
) {}

export class TakeoutResolveDto extends createZodDto(
  z
    .object({
      sidecarId: z.uuid().nullable().optional().describe('The sidecar to use; null imports without one'),
      skip: z.boolean().optional().describe('True leaves the item out of the import; false brings it back'),
    })
    .refine((value) => value.sidecarId !== undefined || value.skip !== undefined, 'Choose a sidecar or a skip decision')
    .meta({ id: 'TakeoutResolveDto' }),
) {}

export class TakeoutPairDecisionDto extends createZodDto(
  z
    .object({
      photoItemId: z.uuid().describe('The still photo'),
      videoItemId: z.uuid().describe('The motion video'),
      approve: z.boolean().describe('True links them as one Live Photo; false keeps them separate'),
    })
    .meta({ id: 'TakeoutPairDecisionDto' }),
) {}

export const TakeoutSourceSchema = z
  .object({
    id: z.uuid(),
    name: z.string().describe('The archive’s file name, or the directory’s name'),
    kind: TakeoutSourceKindSchema,
    size: z.int().describe('Declared archive size in bytes; zero for a directory'),
    received: z.int().describe('Bytes staged so far; an upload resumes here'),
    scanned: z.boolean().describe('Every entry has been read'),
    rejected: z.int().describe('Entries refused: unsafe names, links or encryption'),
  })
  .meta({ id: 'TakeoutSourceResponseDto' });
export class TakeoutSourceResponseDto extends createZodDto(TakeoutSourceSchema) {}

const TakeoutAlbumSchema = z
  .object({
    folder: z.string().describe('The export folder'),
    name: z.string().describe('The album name it becomes'),
    count: z.int().describe('Items in the folder'),
    selected: z.boolean().describe('Recreated by the next import'),
    year: z.boolean().describe('One of Google’s automatic year folders'),
  })
  .meta({ id: 'TakeoutAlbumDto' });

const TakeoutCountsSchema = z
  .object({
    files: z.int().describe('Files found in the sources'),
    items: z.int().describe('Photos and videos'),
    ready: z.int(),
    review: z.int(),
    importing: z.int(),
    imported: z.int(),
    matched: z.int(),
    skipped: z.int(),
    failed: z.int(),
    newAssets: z.int().describe('Items still to import that are not in the library yet'),
    matchedOriginals: z.int().describe('Items already in the library, whose album memberships are restored'),
    inTrash: z
      .int()
      .describe(
        'Items still to import whose only copy in the library is in the trash; they are not added until restored',
      ),
    suggestedPairs: z.int().describe('Possible Live Photo pairs awaiting a decision'),
    unresolvedPairs: z.int().describe('Live Photo pairs that could not be linked'),
    hiddenLocked: z.int().describe('Items going into Locked, not listed until Locked is unlocked'),
    rejected: z.int().describe('Archive entries refused'),
  })
  .meta({ id: 'TakeoutCountsDto' });

const TakeoutReportSchema = z
  .object({
    missingMetadata: z.int().describe('Photos and videos imported without the details the source kept for them'),
    skippedStickers: z.int().optional().describe('Chat exports: stickers left out'),
    skippedVoiceNotes: z.int().optional().describe('Chat exports: voice notes left out'),
    skippedAudio: z.int().optional().describe('Chat exports: audio files left out'),
    skippedDocuments: z.int().optional().describe('Chat exports: documents left out'),
    skippedOther: z.int().optional().describe('Chat exports: other attachments left out'),
    notIncluded: z
      .int()
      .optional()
      .describe('Chat exports: photos and videos a chat mentions that the export does not contain'),
  })
  .meta({ id: 'TakeoutReportDto' });

export const TakeoutResponseSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    state: TakeoutStateSchema,
    phase: TakeoutPhaseSchema,
    action: TakeoutActionSchema.nullable().describe('What the latest job did or is doing'),
    operationId: z.uuid().nullable().describe('The latest job, as Activity lists it'),
    processed: z.int().describe('Units the latest job has finished'),
    total: z.int().nullable().describe('Units the latest job knows of so far; grows while a scan reads its sources'),
    error: z.string().nullable(),
    errorCode: z.string().nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
    counts: TakeoutCountsSchema,
    sources: z.array(TakeoutSourceSchema),
    options: TakeoutOptionsResponseSchema,
    albums: z.array(TakeoutAlbumSchema),
    report: TakeoutReportSchema.optional().describe(
      'What could not be brought over as the source had it; only for an import that is not a Google Photos Takeout, and only when one import is read',
    ),
  })
  .meta({ id: 'TakeoutResponseDto' });
export class TakeoutResponseDto extends createZodDto(TakeoutResponseSchema) {}

const TakeoutCandidateSchema = z
  .object({ id: z.uuid(), path: z.string(), metadata: TakeoutMetadataSchema })
  .meta({ id: 'TakeoutSidecarCandidateDto' });

const TakeoutItemSchema = z
  .object({
    id: z.uuid(),
    path: z.string().describe('Path inside the export'),
    folder: z.string(),
    source: z.string().describe('The archive or directory the file came from'),
    kind: TakeoutItemKindSchema,
    size: z.int(),
    state: TakeoutItemStateSchema,
    assetId: z.uuid().nullable().describe('The library item it became or matched, when this session may open it'),
    metadata: TakeoutMetadataSchema,
    candidates: z.array(TakeoutCandidateSchema),
    sidecarId: z.uuid().nullable(),
    albums: z.array(z.string()),
    warnings: z.array(TakeoutWarningSchema),
    locked: z.boolean(),
    error: z.string().nullable(),
  })
  .meta({ id: 'TakeoutItemResponseDto' });

export class TakeoutItemsResponseDto extends createZodDto(
  z
    .object({ items: z.array(TakeoutItemSchema), total: z.int(), hiddenLocked: z.int() })
    .meta({ id: 'TakeoutItemsResponseDto' }),
) {}

const TakeoutPairSchema = z
  .object({
    photoItemId: z.uuid(),
    videoItemId: z.uuid(),
    photoPath: z.string(),
    videoPath: z.string(),
    state: TakeoutPairStateSchema,
    error: z.string().nullable(),
  })
  .meta({ id: 'TakeoutPairResponseDto' });

export class TakeoutPairsResponseDto extends createZodDto(
  z.object({ pairs: z.array(TakeoutPairSchema), total: z.int() }).meta({ id: 'TakeoutPairsResponseDto' }),
) {}

export class TakeoutRootParamsDto extends createZodDto(
  z.object({
    rootId: z
      .string()
      .regex(/^(?:\d{1,4}|imports)$/u)
      .describe('The permitted import location, as listed'),
  }),
) {}

export class TakeoutFolderQueryDto extends createZodDto(
  z.object({
    path: z
      .string()
      .max(4096)
      .default('')
      .describe('The folder inside the location, relative to it; empty for the location itself'),
  }),
) {}

const TakeoutFolderContentsSchema = z
  .object({
    zip: z.int().describe('ZIP archives directly inside it'),
    tgz: z.int().describe('.tgz and .tar.gz archives directly inside it'),
    bytes: z.int().describe('Size of those archives in bytes'),
    unpacked: z.boolean().describe('It is, or directly holds, an unpacked Takeout or Google Photos folder'),
  })
  .meta({ id: 'TakeoutFolderContentsDto' });

export class TakeoutFoldersResponseDto extends createZodDto(
  z
    .object({
      here: TakeoutFolderContentsSchema.describe('What the folder itself holds'),
      folders: z
        .array(
          TakeoutFolderContentsSchema.extend({ name: z.string().describe('The folder’s name') }).meta({
            id: 'TakeoutFolderDto',
          }),
        )
        .describe('The folders directly inside it, with what each holds'),
    })
    .meta({ id: 'TakeoutFoldersResponseDto' }),
) {}

export class TakeoutRootsResponseDto extends createZodDto(
  z
    .object({
      roots: z.array(
        z
          .object({
            id: z.string().describe('`imports` for the built-in Imports folder, otherwise its position'),
            path: z.string().describe('The directory imports may read, as the server sees it'),
            builtIn: z.boolean().describe('The Imports folder every server has, beside the library'),
            hostPath: z
              .string()
              .nullable()
              .describe('Where the built-in Imports folder is on the computer, when Manager says so'),
          })
          .meta({ id: 'TakeoutRootDto' }),
      ),
    })
    .meta({ id: 'TakeoutRootsResponseDto' }),
) {}
