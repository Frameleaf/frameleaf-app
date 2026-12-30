import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import { Library } from 'src/database.js';
import {
  LibraryImportPathReasonSchema,
  LibraryThumbnailMode,
  LibraryThumbnailModeSchema,
  MediaOperationStatusSchema,
} from 'src/enum.js';
import { resolveFolderAlbumOptions } from 'src/utils/folder-albums.js';
import { isoDatetimeToDate, stringToBool } from 'src/validation.js';

// ============================================================================
// Constants, Interfaces & Reusable Schema Builders
// ============================================================================

export const LIBRARY_NAME_MAX_LENGTH = 160;
export const LIBRARY_PATH_MAX_LENGTH = 1024;
export const FOLDER_ESTIMATE_FOLDERS = 2000;

export interface CrawlOptionsDto {
  pathsToCrawl: string[];
  includeHidden?: boolean;
  exclusionPatterns?: string[];
}

export interface WalkOptionsDto extends CrawlOptionsDto {
  take: number;
  /** FL-2468: include XMP sidecar files when scanning for untracked files. */
  includeSidecars?: boolean;
}

const nonNegativeIntField = () => z.int().min(0);

const uniquePathListSchema = z
  .array(z.string().max(LIBRARY_PATH_MAX_LENGTH))
  .max(128)
  .refine((items) => items.every((item) => item.trim() !== ''), 'Array items must not be empty')
  .refine((items) => new Set(items).size === items.length, 'Array must have unique items');

// ============================================================================
// Folder Album & Library Configuration Schemas
// ============================================================================

export const SubfolderRuleSchema = z.enum(['join', 'own', 'skip']).meta({ id: 'FolderAlbumSubfolderRule' });

const FolderAlbumOptionsSchema = z
  .object({
    shape: z
      .enum(['events', 'every', 'level'])
      .meta({ id: 'FolderAlbumShape' })
      .describe('One album for each event folder, an album for every folder, or albums starting at a chosen level'),
    level: z.int().min(1).max(3).describe('With shape level: how many folders down the albums start'),
    collectionsAbove: z.boolean().describe('With shape level above 1: the folders above the albums become collections'),
    subfolders: z
      .record(z.string().min(1).max(255), SubfolderRuleSchema)
      .refine((rules) => Object.keys(rules).length <= 200, 'At most 200 folder names')
      .describe(
        "Per name of a folder directly inside an album's folder, matched without regard to case: its photos join the album, get an album inside it, or none. A name left out joins (Export and Edits get an album inside)",
      ),
    skipEmpty: z.boolean().describe('No album for a folder holding nothing a folder album shows'),
    naming: z
      .enum(['folder', 'path'])
      .meta({ id: 'FolderAlbumNaming' })
      .describe("Album names: the folder's name, or the folders on the way joined with ›"),
  })
  .meta({ id: 'FolderAlbumOptionsDto' });

const CreateLibrarySchema = z
  .object({
    ownerId: z.uuidv4().describe('Owner user ID. Fixed once the library exists.'),
    readOnly: z.boolean().optional().describe('Keep source originals and sidecars read-only. Fixed once created.'),
    name: z.string().min(1).max(LIBRARY_NAME_MAX_LENGTH).optional().describe('Library name'),
    importPaths: uniquePathListSchema.optional().describe('Import paths (max 128)'),
    exclusionPatterns: uniquePathListSchema.optional().describe('Exclusion patterns (max 128)'),
    folderAlbums: z
      .boolean()
      .optional()
      .describe('Keep an album for each folder of the library, made after its first scan. Off when left out.'),
    folderAlbumOptions: FolderAlbumOptionsSchema.optional().describe(
      'Which folders become albums. Left out: an album for every folder.',
    ),
    thumbnailMode: LibraryThumbnailModeSchema.optional(),
    evictUnusedPreviews: z
      .boolean()
      .optional()
      .describe(
        'For on-demand libraries: remove thumbnails and previews not viewed for 90 days (made again on next view). Off when left out.',
      ),
  })
  .meta({ id: 'CreateLibraryDto' });

const UpdateLibrarySchema = z
  .object({
    name: z.string().min(1).max(LIBRARY_NAME_MAX_LENGTH).optional().describe('Library name'),
    importPaths: uniquePathListSchema.optional().describe('Import paths (max 128)'),
    exclusionPatterns: uniquePathListSchema.optional().describe('Exclusion patterns (max 128)'),
    folderAlbums: z
      .boolean()
      .optional()
      .describe(
        "Keep an album for each folder of the library, in sync after every scan. Albums belong to the library's owner.",
      ),
    removeFolderAlbums: z
      .boolean()
      .optional()
      .describe(
        'When folderAlbums is turned off: true deletes the folder albums (their photos stay in the library); left out or false keeps them as ordinary albums.',
      ),
    folderAlbumOptions: FolderAlbumOptionsSchema.optional().describe('Which folders become albums'),
    folderAlbumExisting: z
      .enum(['match', 'newOnly'])
      .meta({ id: 'FolderAlbumExisting' })
      .optional()
      .describe(
        'When folderAlbumOptions changes: match (the default) changes the albums made so far to match, keeping those the owner renamed, added photos to or shared, moved inside their new album; newOnly leaves them as they are. Photos are never deleted.',
      ),
    thumbnailMode: LibraryThumbnailModeSchema.optional(),
    evictUnusedPreviews: z
      .boolean()
      .optional()
      .describe(
        'For on-demand libraries: remove thumbnails and previews not viewed for 90 days (made again on next view).',
      ),
  })
  .meta({ id: 'UpdateLibraryDto' });

const ValidateLibrarySchema = z
  .object({
    importPaths: uniquePathListSchema.optional().describe('Import paths to validate (max 128)'),
    exclusionPatterns: uniquePathListSchema.optional().describe('Exclusion patterns (max 128)'),
  })
  .meta({ id: 'ValidateLibraryDto' });

const ValidateLibraryImportPathResponseSchema = z
  .object({
    importPath: z.string().describe('Import path'),
    isValid: z.boolean().describe('Is valid'),
    reason: LibraryImportPathReasonSchema,
    message: z.string().optional().describe('Validation message'),
  })
  .meta({ id: 'ValidateLibraryImportPathResponseDto' });

const ValidateLibraryResponseSchema = z
  .object({
    importPaths: z
      .array(ValidateLibraryImportPathResponseSchema)
      .optional()
      .describe('Validation results for import paths'),
  })
  .meta({ id: 'ValidateLibraryResponseDto' });

const LibrarySearchSchema = z
  .object({
    withDeleted: stringToBool.optional().describe('Include libraries whose removal is still in progress'),
  })
  .meta({ id: 'LibrarySearchDto' });

// ============================================================================
// Scan Status, Library Response, Statistics & Removal Schemas
// ============================================================================

const LibraryScanPhaseSchema = z
  .enum(['crawl', 'check', 'done'])
  .describe('Scan phase')
  .meta({ id: 'LibraryScanPhase' });

const LibraryScanStopReasonSchema = z
  .enum(['paths_changed', 'library_removed', 'owner_deleted'])
  .describe('Why the server stopped a scan on its own')
  .meta({ id: 'LibraryScanStopReason' });

const LibraryScanResponseSchema = z
  .object({
    operationId: z.uuidv4().describe('The scan job, a media operation of kind library_scan'),
    status: MediaOperationStatusSchema,
    phase: LibraryScanPhaseSchema,
    progress: z.number().min(0).max(100).meta({ format: 'double' }).describe('Progress, 0 to 100'),
    processedUnits: nonNegativeIntField().describe('Files and items handled so far'),
    totalUnits: nonNegativeIntField().describe('Files and items known so far; grows while the folders are read'),
    added: nonNegativeIntField().describe('New items indexed'),
    checked: nonNegativeIntField().describe('Indexed items checked against their folder'),
    updated: nonNegativeIntField().describe('Items whose file changed and are read again'),
    offlined: nonNegativeIntField().describe('Items whose file is missing, marked offline'),
    onlined: nonNegativeIntField().describe('Offline items whose file is back'),
    pauseRequested: z.boolean().describe('A pause was asked for and the scan has not reached it yet'),
    retrying: z.boolean().describe('The scan failed once and waits for its automatic retry'),
    stopReason: LibraryScanStopReasonSchema.nullable(),
    errorCode: z.string().nullable().describe('Stable failure code'),
    error: z.string().nullable().describe('Failure detail for the administrator'),
    createdAt: isoDatetimeToDate.describe('When the scan was asked for'),
    startedAt: isoDatetimeToDate.nullable().describe('When the scan first started'),
    finishedAt: isoDatetimeToDate.nullable().describe('When the scan ended'),
  })
  .meta({ id: 'LibraryScanResponseDto' });

const LibraryResponseSchema = z
  .object({
    id: z.uuidv4().describe('Library ID'),
    ownerId: z.uuidv4().describe('Owner user ID'),
    readOnly: z.boolean().describe('Source originals and sidecars are read-only; generated metadata is managed.'),
    folderAlbums: z.boolean().describe('The library keeps an album for each of its folders, in sync after every scan'),
    folderAlbumOptions: FolderAlbumOptionsSchema.describe('Which folders become albums'),
    thumbnailMode: LibraryThumbnailModeSchema.optional(),
    evictUnusedPreviews: z
      .boolean()
      .optional()
      .describe('Whether unviewed on-demand previews are removed after 90 days'),
    name: z.string().describe('Library name'),
    assetCount: z.int().describe('Number of assets'),
    importPaths: z.array(z.string()).describe('Import paths'),
    exclusionPatterns: z.array(z.string()).describe('Exclusion patterns'),
    createdAt: isoDatetimeToDate.describe('Creation date'),
    updatedAt: isoDatetimeToDate.describe('Last update date'),
    refreshedAt: isoDatetimeToDate.nullable().describe('Last refresh date'),
    deletedAt: isoDatetimeToDate.nullable().describe('When removal was confirmed; set while removal is in progress'),
    scan: LibraryScanResponseSchema.nullable().describe('The latest scan, or null if the library was never scanned'),
  })
  .meta({ id: 'LibraryResponseDto' });

const LibraryStatsResponseSchema = z
  .object({
    photos: z.int().describe('Number of photos'),
    videos: z.int().describe('Number of videos'),
    total: z.int().describe('Total number of assets'),
    usage: z.int().describe('Storage usage in bytes'),
    usagePhysical: z.int().describe('Storage usage in bytes, counting each distinct original file once'),
  })
  .meta({ id: 'LibraryStatsResponseDto' });

const ManagedUploadsStatsResponseSchema = z
  .object({
    ownerId: z.uuidv4().describe('Account whose uploads these are'),
    photos: z.int().describe('Number of photos'),
    videos: z.int().describe('Number of videos'),
    total: z.int().describe('Total number of assets'),
    usage: z.int().describe('Storage usage in bytes'),
    usagePhysical: z.int().describe('Storage usage in bytes, counting each distinct original file once'),
    lastAddedAt: isoDatetimeToDate
      .nullable()
      .describe('When the newest of these photos and videos was added (Locked and hidden excluded); null when none')
      .optional(),
  })
  .meta({ id: 'ManagedUploadsStatsResponseDto' });

const LibraryRemovalReviewSchema = z
  .object({
    libraryId: z.uuidv4().describe('Library ID'),
    name: z.string().describe('Library name, to be typed to confirm'),
    ownerId: z.uuidv4().describe('Owner user ID'),
    photos: z.int().describe('Indexed photos that will be removed'),
    videos: z.int().describe('Indexed videos that will be removed'),
    total: z.int().describe('Indexed items that will be removed'),
    usage: z.int().describe('Original bytes those items reference'),
    offline: z.int().describe('Items already offline'),
    albums: z.int().describe('Albums that lose items'),
    sharedLinks: z.int().describe('Shared links that lose items'),
    faces: z.int().describe('Detected faces that will be removed with their items'),
    scanActive: z.boolean().describe('A scan is running and will be stopped'),
    originalsKept: z.boolean().describe('Source files in the import folders are never deleted'),
    reviewToken: z.string().describe('Present this to confirm the removal'),
  })
  .meta({ id: 'LibraryRemovalReviewDto' });

const LibraryRemovalSchema = z
  .object({
    reviewToken: z.string().min(1).max(128).describe('The token from the removal review'),
    confirmName: z.string().min(1).max(LIBRARY_NAME_MAX_LENGTH).describe('The library name, typed to confirm'),
  })
  .meta({ id: 'LibraryRemovalDto' });

const FolderAlbumSuggestionSchema = z
  .object({
    libraryId: z.uuidv4().describe('Library ID'),
    name: z.string().describe('Library name'),
    albums: nonNegativeIntField().describe('Albums and collections made from its folders so far'),
    empty: nonNegativeIntField().describe('How many of those albums show nothing'),
    suggestedAlbums: nonNegativeIntField().describe('How many one album for each event folder would keep'),
    options: FolderAlbumOptionsSchema.describe('The library rules now, for Undo'),
  })
  .meta({ id: 'FolderAlbumSuggestionDto' });

// ============================================================================
// Server Folder Browsing & Estimation Schemas
// ============================================================================

const LibraryFolderBrowseSchema = z
  .object({
    path: z.string().max(4096).optional().describe('An absolute folder; defaults to the top of the disk'),
  })
  .meta({ id: 'LibraryFolderBrowseDto' });

const LibraryFolderEntrySchema = z
  .object({
    name: z.string(),
    path: z.string(),
  })
  .meta({ id: 'LibraryFolderEntryDto' });

const LibraryFolderBrowseResponseSchema = z
  .object({
    path: z.string().describe('The folder that was listed'),
    parent: z.string().nullable().describe('The folder above it; null at the top'),
    folders: z
      .array(LibraryFolderEntrySchema)
      .describe('Its folders, sorted by name; hidden, system and NAS folders are left out'),
    truncated: z.boolean().describe('Whether there were more folders than listed'),
    readable: z.boolean().describe('Whether the folder could be read'),
    nothingConnected: z
      .boolean()
      .describe('Whether nothing is connected here: the folder holds nothing at all and is on the server’s own disk'),
    defaultExclusionPatterns: z
      .array(z.string())
      .describe('What a new folder skips by default: NAS thumbnails, recycle bins, snapshots and the like'),
  })
  .meta({ id: 'LibraryFolderBrowseResponseDto' });

const LibraryFolderEstimateSchema = z
  .object({
    path: z.string().min(1).max(4096).describe('An absolute folder'),
    exclusionPatterns: z
      .union([z.string(), z.array(z.string())])
      .optional()
      .transform((value) => (value === undefined ? [] : Array.isArray(value) ? value : [value]))
      .describe('What the folder would skip'),
  })
  .meta({ id: 'LibraryFolderEstimateDto' });

const LibraryFolderEstimateFolderSchema = z
  .object({
    path: z.string().describe('A folder holding photos or videos, without a trailing slash'),
    count: nonNegativeIntField().describe('Photos and videos directly in it'),
    skipped: nonNegativeIntField().describe(
      'Photos and videos directly in it that the exclusion patterns skip (FL-1837); count may then be 0',
    ),
  })
  .meta({ id: 'LibraryFolderEstimateFolderDto' });

const LibraryFolderEstimateResponseSchema = z
  .object({
    readable: z.boolean().describe('Whether the folder could be read'),
    found: z
      .boolean()
      .describe('False when this server cannot see the folder at all, rather than being refused access'),
    count: nonNegativeIntField().describe('Photos and videos found'),
    bytes: nonNegativeIntField().describe('Their combined size, in bytes'),
    complete: z
      .boolean()
      .describe('False when the count stopped early (a very large or slow folder), so it is a lower bound'),
    folders: z
      .array(LibraryFolderEstimateFolderSchema)
      .describe(
        `The folders holding photos or videos, for the folder albums preview (FL-838); at most ${FOLDER_ESTIMATE_FOLDERS}`,
      ),
  })
  .meta({ id: 'LibraryFolderEstimateResponseDto' });

// ============================================================================
// DTO Classes & Mappers
// ============================================================================

export class FolderAlbumOptionsDto extends createZodDto(FolderAlbumOptionsSchema) {}
export class FolderAlbumSuggestionDto extends createZodDto(FolderAlbumSuggestionSchema) {}
export class CreateLibraryDto extends createZodDto(CreateLibrarySchema) {}
export class UpdateLibraryDto extends createZodDto(UpdateLibrarySchema) {}
export class ValidateLibraryDto extends createZodDto(ValidateLibrarySchema) {}
export class ValidateLibraryResponseDto extends createZodDto(ValidateLibraryResponseSchema) {}
export class ValidateLibraryImportPathResponseDto extends createZodDto(ValidateLibraryImportPathResponseSchema) {}
export class LibraryResponseDto extends createZodDto(LibraryResponseSchema) {}
export class LibraryStatsResponseDto extends createZodDto(LibraryStatsResponseSchema) {}
export class LibrarySearchDto extends createZodDto(LibrarySearchSchema) {}
export class LibraryScanResponseDto extends createZodDto(LibraryScanResponseSchema) {}
export class ManagedUploadsStatsResponseDto extends createZodDto(ManagedUploadsStatsResponseSchema) {}
export class LibraryRemovalReviewDto extends createZodDto(LibraryRemovalReviewSchema) {}
export class LibraryRemovalDto extends createZodDto(LibraryRemovalSchema) {}
export class LibraryFolderEstimateDto extends createZodDto(LibraryFolderEstimateSchema) {}
export class LibraryFolderEstimateResponseDto extends createZodDto(LibraryFolderEstimateResponseSchema) {}
export class LibraryFolderBrowseDto extends createZodDto(LibraryFolderBrowseSchema) {}
export class LibraryFolderBrowseResponseDto extends createZodDto(LibraryFolderBrowseResponseSchema) {}

export function mapLibrary(entity: Library, scan: LibraryScanResponseDto | null = null): LibraryResponseDto {
  return {
    id: entity.id,
    ownerId: entity.ownerId,
    readOnly: entity.readOnly,
    folderAlbums: entity.folderAlbums ?? false,
    folderAlbumOptions: resolveFolderAlbumOptions(entity.folderAlbumOptions),
    thumbnailMode: entity.thumbnailMode ?? LibraryThumbnailMode.Ahead,
    evictUnusedPreviews: entity.evictUnusedPreviews ?? false,
    name: entity.name,
    createdAt: entity.createdAt,
    updatedAt: entity.updatedAt,
    refreshedAt: entity.refreshedAt,
    assetCount: entity.assetCount ?? entity.assets?.length ?? 0,
    importPaths: entity.importPaths,
    exclusionPatterns: entity.exclusionPatterns,
    deletedAt: entity.deletedAt ?? null,
    scan,
  };
}
