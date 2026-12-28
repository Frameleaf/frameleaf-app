import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import { SharedLink } from 'src/database.js';
import { HistoryBuilder } from 'src/decorators.js';
import { AlbumResponseSchema, mapAlbum } from 'src/dtos/album.dto.js';
import { AssetResponseSchema, mapAsset } from 'src/dtos/asset-response.dto.js';
import {
  AlbumKindSchema,
  AssetOrderSchema,
  AssetType,
  AssetTypeSchema,
  SharedLinkType,
  SharedLinkTypeSchema,
} from 'src/enum.js';
import { isoDatetimeToDate } from 'src/validation.js';

// ============================================================================
// Constants & Reusable Field Builders
// ============================================================================

/** Placeholder mask returned in place of hashed shared-link passwords. */
export const SHARED_LINK_PASSWORD_MASK = '********';

const SHARED_LINK_COVER_ASSETS = 4;
const v3History = () => new HistoryBuilder().added('v3').getExtensions();

const uploadLimitField = (defaultNote: string) =>
  z
    .int()
    .min(1)
    .max(100_000)
    .nullable()
    .optional()
    .describe(`FL-887: how many items the link takes across every visitor; null for no limit. Left out: ${defaultNote}`)
    .meta(v3History());

// ============================================================================
// Shared Link Request Schemas
// ============================================================================

const SharedLinkSearchSchema = z
  .object({
    albumId: z.uuidv4().optional().describe('Filter by album ID'),
    id: z
      .uuidv4()
      .optional()
      .describe('Filter by shared link ID')
      .meta(new HistoryBuilder().added('v2.5.0').getExtensions()),
  })
  .meta({ id: 'SharedLinkSearchDto' });

const SharedLinkBaseMutationFields = {
  description: z.string().nullable().optional().describe('Link description'),
  password: z.string().nullable().optional().describe('Link password'),
  slug: z.string().nullable().optional().describe('Custom URL slug'),
};

const SharedLinkCreateSchema = z
  .object({
    type: SharedLinkTypeSchema,
    assetIds: z.array(z.uuidv4()).optional().describe('Asset IDs (for individual assets)'),
    albumId: z.uuidv4().optional().describe('Album ID (for album sharing)'),
    ...SharedLinkBaseMutationFields,
    expiresAt: isoDatetimeToDate.nullable().describe('Expiration date').default(null).optional(),
    useDefaultExpiry: z
      .boolean()
      .optional()
      .describe(
        "Without expiresAt, expire after the default number of days: the creator's preference, else the server's (none: never)",
      ),
    allowUpload: z.boolean().optional().describe('Allow uploads. Left out: off, unless the link is upload-only'),
    allowDownload: z.boolean().default(true).optional().describe('Allow downloads'),
    showMetadata: z.boolean().default(true).optional().describe('Show metadata'),
    webSizeOnly: z
      .boolean()
      .optional()
      .describe(
        'FL-826: downloads through the link are web size only (a 2048 px JPEG of each photo; videos stay original), whatever format a visitor asks for. Left out: off',
      )
      .meta(v3History()),
    includeSubAlbums: z
      .boolean()
      .optional()
      .describe(
        'Include all sub-albums and their media below the shared album or collection or, for a shared space, the albums the link owner put in it. Album links only. Left out: off',
      )
      .meta(v3History()),
    uploadOnly: z
      .boolean()
      .optional()
      .describe(
        'FL-887: visitors may only add items to the album; nothing in it can be listed, viewed or downloaded through the link. Album links only; turns uploads on and downloads off. Left out: off',
      )
      .meta(v3History()),
    askUploaderName: z
      .boolean()
      .optional()
      .describe('FL-887: the upload page asks visitors for their name, shown beside what they add. Left out: off')
      .meta(v3History()),
    uploadLimit: uploadLimitField('no limit'),
  })
  .superRefine(({ type, albumId, assetIds, uploadOnly, includeSubAlbums }, ctx) => {
    if (uploadOnly && type !== SharedLinkType.Album) {
      ctx.addIssue(`uploadOnly can only be used with type ${SharedLinkType.Album}`);
    }
    if (includeSubAlbums && type !== SharedLinkType.Album) {
      ctx.addIssue(`includeSubAlbums can only be used with type ${SharedLinkType.Album}`);
    }

    if (type === SharedLinkType.Album) {
      if (!albumId) {
        ctx.addIssue(`albumId is required for type ${SharedLinkType.Album}`);
      }
      if (assetIds && assetIds.length > 0) {
        ctx.addIssue(`assetIds can only be used with type ${SharedLinkType.Individual}`);
      }
    } else if (type === SharedLinkType.Individual) {
      if (!assetIds || assetIds.length === 0) {
        ctx.addIssue(`assetIds are required for type ${SharedLinkType.Individual}`);
      }
      if (albumId) {
        ctx.addIssue(`albumId can only be used with type ${SharedLinkType.Album}`);
      }
    }
  })
  .meta({ id: 'SharedLinkCreateDto' });

const SharedLinkEditSchema = z
  .object({
    ...SharedLinkBaseMutationFields,
    expiresAt: isoDatetimeToDate.nullish().describe('Expiration date'),
    allowUpload: z.boolean().optional().describe('Allow uploads'),
    allowDownload: z.boolean().optional().describe('Allow downloads'),
    showMetadata: z.boolean().optional().describe('Show metadata'),
    webSizeOnly: z
      .boolean()
      .optional()
      .describe(
        'FL-826: downloads through the link are web size only (a 2048 px JPEG of each photo; videos stay original), whatever format a visitor asks for. Left out: unchanged',
      )
      .meta(v3History()),
    includeSubAlbums: z
      .boolean()
      .optional()
      .describe(
        'Include all sub-albums and their media below the shared album or collection or, for a shared space, the albums the link owner put in it. Album links only. Left out: unchanged',
      )
      .meta(v3History()),
    uploadOnly: z
      .boolean()
      .optional()
      .describe(
        'FL-887: visitors may only add items to the album; nothing in it can be listed, viewed or downloaded through the link. Album links only; turns uploads on and downloads off. Left out: unchanged',
      )
      .meta(v3History()),
    askUploaderName: z
      .boolean()
      .optional()
      .describe('FL-887: the upload page asks visitors for their name, shown beside what they add. Left out: unchanged')
      .meta(v3History()),
    uploadLimit: uploadLimitField('unchanged'),
  })
  .meta({ id: 'SharedLinkEditDto' });

const SharedLinkDirectImageSchema = z
  .object({
    size: z
      .enum(['preview', 'fullsize'])
      .optional()
      .describe('Image size: preview (default) or fullsize')
      .meta({ id: 'SharedLinkDirectImageSize' }),
  })
  .meta({ id: 'SharedLinkDirectImageDto' });

const SharedLinkLoginSchema = z
  .object({
    password: z.string().describe('Shared link password').meta({ example: 'password' }),
  })
  .meta({ id: 'SharedLinkLoginDto' });

const SharedLinkPageSchema = z
  .object({
    take: z.coerce.number().int().min(1).max(200).default(60).describe('Most links to return'),
    cursor: z.string().max(200).optional().describe('nextCursor of the page before; omitted for the first page'),
  })
  .meta({ id: 'SharedLinkPageDto' });

// ============================================================================
// Shared Link Response Schemas
// ============================================================================

const SharedLinkOwnerResponseSchema = z
  .object({
    name: z.string().describe('Display name of the user who created the link'),
  })
  .describe('Public details of the shared link owner')
  .meta({ id: 'SharedLinkOwnerResponseDto' });

const SharedLinkSubAlbumResponseSchema = z
  .object({
    id: z.uuidv4().describe('Sub-album ID'),
    parentId: z.uuidv4().nullable().describe('Parent album ID'),
    albumName: z.string().describe('Sub-album name'),
    description: z.string().nullable().describe('Sub-album description'),
    kind: AlbumKindSchema.describe('Album or collection'),
    albumThumbnailAssetId: z.uuidv4().nullable().describe('Thumbnail asset ID'),
    assetCount: z.int().min(0).describe('Total visible items in this sub-album and its descendants'),
    order: AssetOrderSchema.describe('Asset sort order'),
    isCustomOrder: z.boolean().describe('Custom order enabled'),
    icon: z.string().nullable().optional().describe('Album icon'),
    color: z.string().nullable().optional().describe('Album color'),
  })
  .describe('A sub-album reachable through a shared link')
  .meta({ id: 'SharedLinkSubAlbumResponseDto' });

const SharedLinkStatsResponseSchema = z
  .object({
    viewCount: z.int().min(0).describe('How many times the link was opened, not counting its owner'),
    downloadCount: z.int().min(0).describe('How many downloads were made through the link, not counting its owner'),
    lastViewedAt: isoDatetimeToDate.nullable().describe('When the link was last opened; null when it never was'),
    lastDownloadedAt: isoDatetimeToDate
      .nullable()
      .describe('When something was last downloaded through the link; null when nothing was'),
  })
  .describe('Shared link view and download totals')
  .meta({ id: 'SharedLinkStatsResponseDto' });

export type SharedLinkStats = z.infer<typeof SharedLinkStatsResponseSchema>;

export const emptySharedLinkStats = (): SharedLinkStats => ({
  viewCount: 0,
  downloadCount: 0,
  lastViewedAt: null,
  lastDownloadedAt: null,
});

const SharedLinkResponseSchema = z
  .object({
    id: z.uuidv4().describe('Shared link ID'),
    description: z.string().nullable().describe('Link description'),
    password: z
      .string()
      .nullable()
      .describe('Has password: a fixed mask when the link has one, never the password itself'),
    userId: z.uuidv4().describe('Owner user ID'),
    key: z.string().describe('Encryption key (base64url)'),
    type: SharedLinkTypeSchema,
    createdAt: isoDatetimeToDate.describe('Creation date'),
    expiresAt: isoDatetimeToDate.nullable().describe('Expiration date'),
    assets: z.array(AssetResponseSchema),
    assetCount: z
      .int()
      .min(0)
      .describe("Number of assets the link shares: its own for an individual link, the album's for an album link"),
    coverAssetIds: z
      .array(z.uuidv4())
      .describe(
        "Up to four assets for a cover: an album's chosen cover and then its newest, or an individual link's first",
      ),
    album: AlbumResponseSchema.optional(),
    allowUpload: z.boolean().describe('Allow uploads'),
    allowDownload: z.boolean().describe('Allow downloads'),
    showMetadata: z.boolean().describe('Show metadata'),
    webSizeOnly: z
      .boolean()
      .optional()
      .describe(
        'FL-826: downloads through the link are web size only (a 2048 px JPEG of each photo; videos stay original), whatever format a visitor asks for. Always sent',
      )
      .meta(v3History()),
    includeSubAlbums: z
      .boolean()
      .optional()
      .describe(
        'Include all sub-albums and their media below the shared album or collection or, for a shared space, the albums the link owner put in it. Always sent',
      )
      .meta(v3History()),
    subAlbums: z
      .array(SharedLinkSubAlbumResponseSchema)
      .optional()
      .describe(
        'Sub-albums, or albums in the shared space, reachable through this link when includeSubAlbums is enabled',
      )
      .meta(v3History()),
    uploadOnly: z
      .boolean()
      .optional()
      .describe(
        'FL-887: the link only takes uploads; visitors are sent the album name and owner name and nothing else. Always sent',
      )
      .meta(v3History()),
    askUploaderName: z
      .boolean()
      .optional()
      .describe('FL-887: the upload page asks visitors for their name. Always sent')
      .meta(v3History()),
    uploadLimit: z
      .int()
      .nullable()
      .optional()
      .describe('FL-887: how many items the link takes across every visitor; null for no limit. Always sent')
      .meta(v3History()),
    albumName: z
      .string()
      .optional()
      .describe("FL-887: the album's name, sent in place of the album to visitors of an upload-only link")
      .meta(v3History()),
    uploadCount: z
      .int()
      .min(0)
      .optional()
      .describe('FL-887: how many items have come in through the link')
      .meta(v3History()),
    slug: z.string().nullable().describe('Custom URL slug'),
    url: z
      .string()
      .nullable()
      .describe(
        "The link's public address: the server's external domain, then /s/<slug> (URL-encoded) or /share/<key>. Null when no external domain is set; a client then puts the same path after the address it uses.",
      ),
    owner: SharedLinkOwnerResponseSchema.optional().describe(
      'Display name of the user who created the link, for "Shared by" on the public page',
    ),
    directUrl: z
      .string()
      .nullable()
      .describe(
        "FL-788: an address that serves the link's photo as an image file, for embedding in forums and websites. Set only for a link to exactly one photo with downloads allowed, no password and no expiry passed; null otherwise. On the server's external domain when one is set, otherwise a path from the server's root: /api/shared-links/direct/s/<slug>.jpg for a link with a slug, /api/shared-links/direct/key/<key>.jpg otherwise.",
      )
      .meta(new HistoryBuilder().added('v3.4.0').getExtensions()),
    stats: SharedLinkStatsResponseSchema.nullable()
      .optional()
      .describe(
        "FL-915: how many times the link was opened and downloaded from, and when it last was, not counting its owner's own visits. Sent only to the link's owner; left out of what the link's visitors receive.",
      )
      .meta(new HistoryBuilder().added('v3.5.0').getExtensions()),
  })
  .describe('Shared link response')
  .meta({ id: 'SharedLinkResponseDto' });

const SharedLinkPageResponseSchema = z
  .object({
    links: z.array(SharedLinkResponseSchema).describe('Newest first'),
    nextCursor: z.string().nullable().describe('Pass as cursor for the next page; null when there are no more'),
    albumCount: z.int().min(0).describe('All your album links, on every page'),
    individualCount: z.int().min(0).describe('All your links to chosen items, on every page'),
  })
  .meta({ id: 'SharedLinkPageResponseDto' });

const SharedLinkUploadResponseSchema = z
  .object({
    assetId: z.uuidv4().describe('The item added'),
    uploaderName: z.string().nullable().describe('The name the visitor gave; null when none was asked for or given'),
    createdAt: isoDatetimeToDate.describe('When it was added'),
    type: AssetTypeSchema,
  })
  .describe('An item a visitor added through a shared link')
  .meta({ id: 'SharedLinkUploadResponseDto' });

// ============================================================================
// DTO Classes
// ============================================================================

export class SharedLinkSearchDto extends createZodDto(SharedLinkSearchSchema) {}
export class SharedLinkCreateDto extends createZodDto(SharedLinkCreateSchema) {}
export class SharedLinkEditDto extends createZodDto(SharedLinkEditSchema) {}
export class SharedLinkDirectImageDto extends createZodDto(SharedLinkDirectImageSchema) {}
export class SharedLinkLoginDto extends createZodDto(SharedLinkLoginSchema) {}
export class SharedLinkResponseDto extends createZodDto(SharedLinkResponseSchema) {}
export class SharedLinkUploadResponseDto extends createZodDto(SharedLinkUploadResponseSchema) {}
export class SharedLinkPageDto extends createZodDto(SharedLinkPageSchema) {}
export class SharedLinkPageResponseDto extends createZodDto(SharedLinkPageResponseSchema) {}

// ============================================================================
// URL Helpers & Mappers
// ============================================================================

const normalizeExternalBase = (externalDomain: string | undefined) => externalDomain?.trim().replace(/\/+$/, '') ?? '';

/** Builds an absolute public share URL using only the configured external domain. */
export const sharedLinkUrl = (
  sharedLink: Pick<SharedLink, 'key' | 'slug'>,
  externalDomain: string | undefined,
): string | null => {
  const base = normalizeExternalBase(externalDomain);
  if (!base) {
    return null;
  }
  const segment = sharedLink.slug
    ? `/s/${encodeURIComponent(sharedLink.slug)}`
    : `/share/${sharedLink.key.toString('base64url')}`;
  return `${base}${segment}`;
};

/** Checks whether a shared link is eligible for direct-image embedding (single downloadable public photo). */
export const isDirectImageLink = (
  sharedLink: Pick<SharedLink, 'type' | 'password' | 'allowDownload' | 'expiresAt' | 'assets' | 'assetCount'>,
  now = new Date(),
): boolean => {
  if (
    sharedLink.type !== SharedLinkType.Individual ||
    sharedLink.password ||
    !sharedLink.allowDownload ||
    (sharedLink.expiresAt && new Date(sharedLink.expiresAt) <= now)
  ) {
    return false;
  }

  const assets = sharedLink.assets ?? [];
  const totalCount = sharedLink.assetCount ?? assets.length;
  return totalCount === 1 && assets.length === 1 && assets[0].type === AssetType.Image;
};

/** Returns the relative direct-image endpoint path for a slugged or keyed shared link. */
export const sharedLinkDirectPath = (sharedLink: Pick<SharedLink, 'key' | 'slug'>): string =>
  sharedLink.slug
    ? `/api/shared-links/direct/s/${encodeURIComponent(sharedLink.slug)}.jpg`
    : `/api/shared-links/direct/key/${sharedLink.key.toString('base64url')}.jpg`;

const resolveDirectImageUrl = (sharedLink: SharedLink, externalDomain: string | undefined): string | null => {
  if (!isDirectImageLink(sharedLink)) {
    return null;
  }
  return `${normalizeExternalBase(externalDomain)}${sharedLinkDirectPath(sharedLink)}`;
};

function selectAlbumCoverAssets(album: SharedLink['album']): { id: string }[] {
  const newestFirst = (album?.assets ?? []).toReversed();
  const chosenCover = newestFirst.find(({ id }) => id === album?.albumThumbnailAssetId);
  return chosenCover ? [chosenCover, ...newestFirst.filter((asset) => asset !== chosenCover)] : newestFirst;
}

export function mapSharedLink(
  sharedLink: SharedLink,
  options: { stripAssetMetadata: boolean; externalDomain?: string; visitor?: boolean; stats?: SharedLinkStats },
): SharedLinkResponseDto {
  // Upload-only links disclose only the album title and owner name to anonymous visitors.
  if (options.visitor && sharedLink.uploadOnly) {
    const redactedLink: SharedLink = {
      ...sharedLink,
      uploadOnly: false,
      includeSubAlbums: false,
      subAlbums: undefined,
      album: null,
      assets: [],
      assetCount: 0,
      coverAssets: [],
    };
    return {
      ...mapSharedLink(redactedLink, options),
      uploadOnly: true,
      albumName: sharedLink.album?.albumName,
    };
  }

  const linkAssets = sharedLink.assets || [];
  const isAlbumLink = sharedLink.type === SharedLinkType.Album;
  const assetCount =
    sharedLink.assetCount ?? (isAlbumLink ? (sharedLink.album?.assets.length ?? 0) : linkAssets.length);
  const coverSource = isAlbumLink ? (sharedLink.coverAssets ?? selectAlbumCoverAssets(sharedLink.album)) : linkAssets;

  const mappedAssets = linkAssets.map((asset) => {
    const dto = mapAsset(asset, { stripMetadata: options.stripAssetMetadata });
    if (options.visitor && dto.exifInfo) {
      delete dto.exifInfo.artist;
    }
    return dto;
  });

  const mappedAlbum = sharedLink.album ? mapAlbum(sharedLink.album) : undefined;
  if (mappedAlbum) {
    mappedAlbum.hasSharedLink = true;
    mappedAlbum.shared = true;
    mappedAlbum.assetCount = assetCount;
  }

  return {
    id: sharedLink.id,
    description: sharedLink.description,
    password: sharedLink.password ? SHARED_LINK_PASSWORD_MASK : null,
    userId: sharedLink.userId,
    key: sharedLink.key.toString('base64url'),
    type: sharedLink.type,
    createdAt: sharedLink.createdAt,
    expiresAt: sharedLink.expiresAt,
    assets: mappedAssets,
    assetCount,
    coverAssetIds: coverSource.slice(0, SHARED_LINK_COVER_ASSETS).map(({ id }) => id),
    album: mappedAlbum,
    allowUpload: sharedLink.allowUpload,
    allowDownload: sharedLink.allowDownload,
    showMetadata: sharedLink.showExif,
    webSizeOnly: sharedLink.webSizeOnly ?? false,
    includeSubAlbums: sharedLink.includeSubAlbums ?? false,
    ...(sharedLink.subAlbums !== undefined && { subAlbums: sharedLink.subAlbums }),
    uploadOnly: sharedLink.uploadOnly ?? false,
    askUploaderName: sharedLink.askUploaderName ?? false,
    uploadLimit: sharedLink.uploadLimit ?? null,
    uploadCount: sharedLink.uploadCount ?? 0,
    slug: sharedLink.slug,
    url: sharedLinkUrl(sharedLink, options.externalDomain),
    directUrl: resolveDirectImageUrl(sharedLink, options.externalDomain),
    owner: sharedLink.owner ? { name: sharedLink.owner.name } : undefined,
    ...(options.stats && !options.visitor ? { stats: options.stats } : {}),
  };
}
