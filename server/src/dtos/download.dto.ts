import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import { HistoryBuilder } from 'src/decorators.js';
import { DownloadFormatSchema } from 'src/enum.js';

// ============================================================================
// Form Input Normalization Helpers
// ============================================================================

const PORTABLE_EXPORT_MAX_ITEMS = 10_000;

const coerceFormBoolean = (value: unknown): unknown => {
  if (value === 'true') {
    return true;
  }
  if (value === 'false') {
    return false;
  }
  return value;
};

const formBooleanSchema = z.preprocess(coerceFormBoolean, z.boolean());

const splitCsvOrPassThrough = (value: unknown): unknown => (typeof value === 'string' ? value.split(',') : value);

// ============================================================================
// Request & Response Schemas
// ============================================================================

const DownloadInfoSchema = z
  .object({
    assetIds: z.array(z.uuidv4()).optional().describe('Asset IDs to download'),
    albumId: z.uuidv4().optional().describe('Album ID to download'),
    albumIds: z
      .array(z.uuidv4())
      .min(1)
      .max(1000)
      .optional()
      .describe('Several albums to download together. An item in more than one of them is included once')
      .meta(new HistoryBuilder().added('v3').getExtensions()),
    userId: z.uuidv4().optional().describe('User ID to download assets from'),
    archiveSize: z.int().min(1).optional().describe('Archive size limit in bytes'),
    format: DownloadFormatSchema.optional().describe(
      "FL-826: the format the sizes are for. Left out: the account's download.defaultFormat (shared links: original). A link limited to web size always gets web",
    ),
  })
  .meta({ id: 'DownloadInfoDto' });

const DownloadArchiveInfoSchema = z
  .object({
    size: z.int().describe('Archive size in bytes'),
    assetIds: z.array(z.uuidv4()).describe('Asset IDs in this archive'),
  })
  .meta({ id: 'DownloadArchiveInfo' });

const DownloadResponseSchema = z
  .object({
    totalSize: z.int().describe('Total size in bytes'),
    archives: z.array(DownloadArchiveInfoSchema).describe('Archive information'),
  })
  .meta({ id: 'DownloadResponseDto' });

const DownloadArchiveSchema = z
  .object({
    // Accepts comma-separated UUIDs to support POST form submissions beyond field-count limits.
    assetIds: z.preprocess(splitCsvOrPassThrough, z.array(z.uuidv4())).nonoptional().describe('Asset IDs'),
    edited: formBooleanSchema
      .optional()
      .describe(
        "Download each asset as it is shown: the owner's current develop version or the edited file when there is one, otherwise the original. Left out: the originals",
      ),
    includeSidecar: formBooleanSchema
      .optional()
      .describe(
        "Put each photo's details file beside it as <file name>.xmp: its XMP sidecar, or one made from what the asset response shows the requester when it has none. Left out, the account's download.includeSidecar preference decides (shared links: no)",
      ),
    includeLibraryMetadata: formBooleanSchema
      .optional()
      .describe(
        'Include frameleaf-library.json with owned albums, tags, bookmarks and Boards annotations alongside originals; signed-in accounts only',
      ),
    includeSources: formBooleanSchema
      .optional()
      .describe('Explicitly include private capture attribution in the portable manifest'),
    bookmarkIds: z
      .preprocess(splitCsvOrPassThrough, z.array(z.uuidv4()).max(PORTABLE_EXPORT_MAX_ITEMS))
      .optional()
      .describe('Owned bookmarks to include in the portable manifest'),
    archiveName: z.string().optional().describe('The name of the archive to download, without extension'),
    format: DownloadFormatSchema.optional().describe(
      "FL-826: photos as the original, a full-size JPEG or a web-size JPEG (converted files end in .jpg); videos stay original. Left out: the account's download.defaultFormat (shared links: original). A link limited to web size always gets web",
    ),
  })
  .refine(
    ({ includeLibraryMetadata, includeSources, bookmarkIds }) =>
      includeLibraryMetadata || (!includeSources && !bookmarkIds?.length),
    'Bookmarks and sources require a portable manifest',
  )
  .refine(
    ({ includeLibraryMetadata, edited, format }) =>
      !includeLibraryMetadata || (!edited && (format ?? 'original') === 'original'),
    'Portable library exports use originals',
  )
  .refine(
    ({ includeLibraryMetadata, assetIds, bookmarkIds }) =>
      !includeLibraryMetadata ||
      (assetIds.length <= PORTABLE_EXPORT_MAX_ITEMS &&
        new Set(assetIds).size === assetIds.length &&
        new Set(bookmarkIds).size === (bookmarkIds?.length ?? 0)),
    'Portable exports require at most 10000 unique assets and bookmarks',
  )
  .meta({ id: 'DownloadArchiveDto' });

// ============================================================================
// DTO Classes
// ============================================================================

export class DownloadInfoDto extends createZodDto(DownloadInfoSchema) {}
export class DownloadResponseDto extends createZodDto(DownloadResponseSchema) {}
export class DownloadArchiveInfo extends createZodDto(DownloadArchiveInfoSchema) {}
export class DownloadArchiveDto extends createZodDto(DownloadArchiveSchema) {}
