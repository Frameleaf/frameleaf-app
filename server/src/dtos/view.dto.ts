import { createZodDto } from 'nestjs-zod';
import z from 'zod';

/**
 * FL-46: one folder's own originals, as the Folders browser lists them (the owner's Timeline items
 * that the session may see). A folder's total and size are these added up over it and every folder
 * under it. The cover and the dates describe the same originals, and the dates read like an album's.
 */
const FolderSummaryResponseSchema = z
  .object({
    path: z.string().describe('Folder path, without a trailing slash'),
    count: z.int().min(0).describe('Originals directly in this folder'),
    size: z.int().min(0).describe('Bytes of the originals directly in this folder'),
    coverAssetIds: z
      .array(z.uuidv4())
      .describe('Up to four assets for a cover: the newest captures directly in this folder'),
    // TODO: use `isoDatetimeToDate` when using `ZodSerializerDto` on the controllers.
    startDate: z.string().meta({ format: 'date-time' }).describe('Start date (earliest original in this folder)'),
    // TODO: use `isoDatetimeToDate` when using `ZodSerializerDto` on the controllers.
    endDate: z.string().meta({ format: 'date-time' }).describe('End date (latest original in this folder)'),
    datesToCheck: z
      .int()
      .min(0)
      .optional()
      .describe(
        'Originals directly in this folder whose date cannot be right (not happened yet, or a camera reset date nobody set by hand). They are left out of startDate and endDate unless every original is one.',
      ),
  })
  .meta({ id: 'FolderSummaryResponseDto' });

// FL-1795
const FolderAssetsSchema = z
  .object({
    path: z.string().describe('Folder path'),
    take: z.coerce
      .number()
      .int()
      .min(1)
      .max(1000)
      .optional()
      .describe(
        'Most assets to return. With it the folder is read a page at a time, in file name order (numbers by value, then asset ID): a page shorter than this is the last one. Without it every asset is returned, in file name order.',
      ),
    after: z.uuid().optional().describe('ID of the last asset of the page before; only with take'),
  })
  .meta({ id: 'FolderAssetsDto' });

export class FolderSummaryResponseDto extends createZodDto(FolderSummaryResponseSchema) {}
export class FolderAssetsDto extends createZodDto(FolderAssetsSchema) {}
