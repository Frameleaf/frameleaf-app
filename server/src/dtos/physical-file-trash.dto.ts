import { createZodDto } from 'nestjs-zod';
import z from 'zod';

/**
 * Library Care → Unused files (universal storage, spec §3.5; "file trash" until FL-416): originals nothing
 * references any more wait here until the server owner restores them or deletes them permanently. Nothing
 * is deleted automatically.
 */

const FileTrashListQuerySchema = z
  .object({
    page: z.coerce.number().int().min(1).default(1).describe('Page number, from 1'),
    size: z.coerce.number().int().min(1).max(500).default(100).describe('Entries per page'),
  })
  .meta({ id: 'FileTrashListQueryDto' });

const FileTrashItemResponseSchema = z
  .object({
    id: z.string().describe('File trash entry id'),
    originalFileName: z.string().describe('Name of the file when it was last in a library'),
    sizeInBytes: z.int().nonnegative().describe('Size of the file in bytes'),
    checksum: z.string().describe('Hex-encoded SHA-256 checksum of the file'),
    lastOwnerId: z.string().nullable().describe('Account whose library held the file last, when known'),
    lastOwnerName: z.string().nullable().describe('Name of that account, while it exists'),
    lastAssetId: z.string().nullable().describe('Asset that held the file last, when known'),
    trashedAt: z.string().meta({ format: 'date-time' }).describe('When the file was moved to the file trash'),
  })
  .meta({ id: 'FileTrashItemResponseDto' });

const FileTrashResponseSchema = z
  .object({
    items: z.array(FileTrashItemResponseSchema),
    total: z.int().nonnegative().describe('Entries in the file trash'),
    totalBytes: z.int().nonnegative().describe('Disk space the file trash holds, in bytes'),
  })
  .meta({ id: 'FileTrashResponseDto' });

const FileTrashRestoreResponseSchema = z
  .object({
    assetId: z
      .string()
      .describe(
        'The photo that holds the file again, in its last owner’s library: a new one, or the one whose merge was undone',
      ),
  })
  .meta({ id: 'FileTrashRestoreResponseDto' });

const FileTrashEmptyResponseSchema = z
  .object({
    files: z.int().nonnegative().describe('Files deleted from the drive for good'),
    bytes: z.int().nonnegative().describe('Space that came back, in bytes'),
    kept: z.int().nonnegative().describe('Files that could not be deleted and are still waiting'),
  })
  .meta({ id: 'FileTrashEmptyResponseDto' });

export class FileTrashListQueryDto extends createZodDto(FileTrashListQuerySchema) {}
export class FileTrashItemResponseDto extends createZodDto(FileTrashItemResponseSchema) {}
export class FileTrashResponseDto extends createZodDto(FileTrashResponseSchema) {}
export class FileTrashRestoreResponseDto extends createZodDto(FileTrashRestoreResponseSchema) {}
export class FileTrashEmptyResponseDto extends createZodDto(FileTrashEmptyResponseSchema) {}
