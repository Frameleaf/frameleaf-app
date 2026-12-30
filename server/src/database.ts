import { Selectable, ShallowDehydrateObject, sql } from 'kysely';
import type { UserMetadataItem } from 'src/types.js';
import type { CaptureDetails } from 'src/utils/capture-details.js';
import type { FolderAlbumOptions } from 'src/utils/folder-albums.js';
import { MapAsset } from 'src/dtos/asset-response.dto.js';
import {
  AlbumKind,
  AlbumUserRole,
  AssetFileType,
  AssetOrder,
  AssetType,
  AssetVisibility,
  ChecksumAlgorithm,
  LibraryThumbnailMode,
  MemoryType,
  Permission,
  SharedLinkType,
  SourceType,
  UserAvatarColor,
  UserStatus,
} from 'src/enum.js';
import { AlbumTable } from 'src/schema/tables/album.table.js';
import { AssetExifTable } from 'src/schema/tables/asset-exif.table.js';
import { AssetTable } from 'src/schema/tables/asset.table.js';
import { PluginTable } from 'src/schema/tables/plugin.table.js';

// ---------------------------------------------------------------------------
// Identity, session & API key projections
// ---------------------------------------------------------------------------

export type User = {
  id: string;
  name: string;
  email: string;
  avatarColor: UserAvatarColor | null;
  profileImagePath: string;
  profileChangedAt: Date;
};

export type UserAdmin = User & {
  clusterGroupId: string;
  storageLabel: string | null;
  shouldChangePassword: boolean;
  isAdmin: boolean;
  createdAt: Date;
  updatedAt: Date;
  deletedAt: Date | null;
  oauthId: string | null;
  quotaSizeInBytes: number | null;
  quotaUsageInBytes: number;
  uploadsPaused: boolean;
  /** Internal enrollment flag excluded from public user responses. */
  importClaimPending: boolean;
  /** Account sign-in username when configured (FL-790). */
  username: string | null;
  /** Account classification: `standard`, `child`, or `guest` (FL-814). */
  accountKind: string;
  /** Optional expiration timestamp for guest/child accounts (FL-814). */
  accessEndsAt: Date | null;
  /** Guardian account IDs for child accounts when hydrated (FL-814). */
  guardianIds?: string[];
  status: UserStatus;
  metadata: UserMetadataItem[];
  /** Indicates whether the account has Locked-folder encryption enabled (FL-721). */
  lockedEncryption?: boolean;
};

export type AuthUser = {
  id: string;
  isAdmin: boolean;
  name: string;
  email: string;
  quotaUsageInBytes: number;
  quotaSizeInBytes: number | null;
  /** Pauses incoming uploads for the account when set (FL-538). */
  uploadsPaused?: boolean;
  /** Account classification (`standard`, `child`, or `guest`); omitted implies `standard` (FL-814). */
  accountKind?: string;
  /** Signals a pending admin-requested password change on session auth (FL-2100). */
  shouldChangePassword?: boolean;
};

export type AuthApiKey = {
  id: string;
  permissions: Permission[];
};

export type ApiKey = {
  id: string;
  name: string;
  userId: string;
  createdAt: Date;
  updatedAt: Date;
  permissions: Permission[];
};

export type AuthSession = {
  id: string;
  hasElevatedPermission: boolean;
  /** Unified sign-in metadata recorded at session creation, if present. */
  signIn?: {
    methods: string[];
    level: 'verified' | 'basic';
    source: 'local' | 'frameleaf';
    legacy: boolean;
    authTime?: Date | string;
  } | null;
};

export type Session = {
  id: string;
  createdAt: Date;
  updatedAt: Date;
  expiresAt: Date | null;
  deviceOS: string;
  deviceType: string;
  appVersion: string | null;
  pinExpiresAt: Date | null;
  isPendingSyncReset: boolean;
};

export type Partner = {
  sharedById: string;
  sharedBy: ShallowDehydrateObject<User>;
  sharedWithId: string;
  sharedWith: ShallowDehydrateObject<User>;
  createdAt: Date;
  createId: string;
  updatedAt: Date;
  updateId: string;
  inTimeline: boolean;
  shareLocation: boolean;
};

// ---------------------------------------------------------------------------
// Media, storage, EXIF & library projections
// ---------------------------------------------------------------------------

export type AssetFile = {
  renditionIdentity?: string | null;
  id: string;
  type: AssetFileType;
  path: string;
  physicalFileId?: string | null;
  isEdited: boolean;
};

export type Asset = {
  id: string;
  checksum: Buffer<ArrayBufferLike>;
  checksumAlgorithm: ChecksumAlgorithm;
  fileCreatedAt: Date;
  fileModifiedAt: Date;
  isExternal: boolean;
  visibility: AssetVisibility;
  libraryId: string | null;
  livePhotoVideoId: string | null;
  localDateTime: Date;
  dateAccuracy?: string | null;
  originalFileName: string;
  originalPath: string;
  /** Logical library path when the asset shares a deduplicated physical file (FL-417). */
  libraryPath?: string | null;
  physicalOriginalFileId?: string | null;
  ownerId: string;
  type: AssetType;
};

export type StorageAsset = {
  id: string;
  ownerId: string;
  files: AssetFile[];
};

export type Stack = {
  id: string;
  primaryAssetId: string;
  owner?: ShallowDehydrateObject<User>;
  ownerId: string;
  assets: ShallowDehydrateObject<MapAsset>[];
  assetCount?: number;
  /** True when created by automatic burst stacking (FL-953). */
  isAutomatic?: boolean;
};

/**
 * Public EXIF projection omitting sync bookkeeping, lock arrays, Date Doctor offsets (FL-912),
 * and library-report-only capture details (FL-1196).
 */
export type Exif = Omit<
  Selectable<AssetExifTable>,
  'updatedAt' | 'updateId' | 'lockedProperties' | 'offsetTimeOriginal' | 'offsetTime' | keyof CaptureDetails
> &
  Partial<Pick<Selectable<AssetExifTable>, 'title' | 'artist' | 'copyright' | 'altitude' | 'imageDirection'>>;

export type Library = {
  readOnly: boolean;
  /** Synchronizes folder-backed albums for this library (FL-838). */
  folderAlbums: boolean;
  /** Optional filter selecting which library folders map to albums (FL-1837). */
  folderAlbumOptions?: FolderAlbumOptions | null;
  /** Thumbnail generation strategy for this library (FL-980). */
  thumbnailMode?: LibraryThumbnailMode;
  /** Evicts unviewed on-demand thumbnails and previews after 90 days when enabled (FL-2034). */
  evictUnusedPreviews?: boolean;
  id: string;
  ownerId: string;
  createdAt: Date;
  updatedAt: Date;
  updateId: string;
  name: string;
  importPaths: string[];
  exclusionPatterns: string[];
  deletedAt: Date | null;
  refreshedAt: Date | null;
  assets?: MapAsset[];
  /** Total asset count matching library statistics when included. */
  assetCount?: number;
};

// ---------------------------------------------------------------------------
// Albums, shared links, activity & plugins
// ---------------------------------------------------------------------------

export type Album = Selectable<AlbumTable> & {
  assets: ShallowDehydrateObject<Selectable<AssetTable>>[];
};

export type AlbumUser = {
  user: ShallowDehydrateObject<User>;
  role: AlbumUserRole;
};

export type Activity = {
  id: string;
  createdAt: Date;
  updatedAt: Date;
  albumId: string;
  /** Null for cross-household comments where `user` carries only the remote author name (FL-1012). */
  userId: string | null;
  remoteAuthorId?: string | null;
  user: ShallowDehydrateObject<User>;
  assetId: string | null;
  comment: string | null;
  isLiked: boolean;
  editedAt?: Date | null;
  updateId: string;
};

export type AuthSharedLink = {
  id: string;
  expiresAt: Date | null;
  userId: string;
  albumId: string | null;
  showExif: boolean;
  allowUpload: boolean;
  allowDownload: boolean;
  password: string | null;
  /** Restricts downloads to web-sized renditions when enabled (FL-826). */
  webSizeOnly?: boolean;
  /** Exposes descendant sub-albums and their assets when enabled. */
  includeSubAlbums?: boolean;
  /** Restricts the link to uploads only with no read access (FL-887). */
  uploadOnly?: boolean;
  askUploaderName?: boolean;
  uploadLimit?: number | null;
};

export type SharedLinkSubAlbum = {
  id: string;
  parentId: string | null;
  albumName: string;
  description: string | null;
  kind: AlbumKind;
  albumThumbnailAssetId: string | null;
  assetCount: number;
  order: AssetOrder;
  isCustomOrder: boolean;
  icon: string | null;
  color: string | null;
};

export type SharedLink = {
  id: string;
  /** Album record including the album's own owner (which may differ from the link creator). */
  album?: (ShallowDehydrateObject<Album> & { owner?: { id: string } }) | null;
  albumId: string | null;
  allowDownload: boolean;
  allowUpload: boolean;
  assets: ShallowDehydrateObject<MapAsset>[];
  createdAt: Date;
  description: string | null;
  expiresAt: Date | null;
  key: Buffer;
  password: string | null;
  showExif: boolean;
  type: SharedLinkType;
  userId: string;
  slug: string | null;
  /** Link owner's display name when hydrated by `SharedLinkRepository.get`. */
  owner?: { name: string } | null;
  /** Summary asset count populated by `SharedLinkRepository.getAll`. */
  assetCount?: number | null;
  coverAssets?: { id: string }[];
  webSizeOnly?: boolean;
  includeSubAlbums?: boolean;
  subAlbums?: SharedLinkSubAlbum[];
  uploadOnly?: boolean;
  askUploaderName?: boolean;
  uploadLimit?: number | null;
  uploadCount?: number;
};

export type Plugin = Selectable<PluginTable>;

// ---------------------------------------------------------------------------
// People, faces, tags, places & memories
// ---------------------------------------------------------------------------

export type Person = {
  createdAt: Date;
  personGroupId: string;
  ownerId: string;
  updatedAt: Date;
  updateId: string;
  isFavorite: boolean;
  name: string;
  birthDate: Date | null;
  color: string | null;
  faceAssetId: string | null;
  isFeaturedFaceManual: boolean;
  isHidden: boolean;
  thumbnailPath: string;
  /** Linked user account ID when associated (FL-856). */
  linkedUserId?: string | null;
};

export type AssetFace = {
  id: string;
  deletedAt: Date | null;
  assetId: string;
  boundingBoxX1: number;
  boundingBoxX2: number;
  boundingBoxY1: number;
  boundingBoxY2: number;
  imageHeight: number;
  imageWidth: number;
  personGroupId: string | null;
  sourceType: SourceType;
  person?: ShallowDehydrateObject<Person> | null;
  updatedAt: Date;
  updateId: string;
  isVisible: boolean;
  /** Face correction timestamp when selected (FL-57). */
  correctedAt?: Date | null;
  /** Eye-quality metrics when selected (FL-863). */
  eyesOpen?: number | null;
  eyeSharpness?: number | null;
  eyeScoreVersion?: number | null;
};

export type Tag = {
  id: string;
  value: string;
  createdAt: Date;
  updatedAt: Date;
  color: string | null;
  parentId: string | null;
};

export type Place = {
  admin1Code: string | null;
  admin1Name: string | null;
  admin2Code: string | null;
  admin2Name: string | null;
  alternateNames: string | null;
  countryCode: string;
  id: number;
  latitude: number;
  longitude: number;
  modificationDate: Date;
  name: string;
};

export type Memory = {
  id: string;
  createdAt: Date;
  updatedAt: Date;
  deletedAt: Date | null;
  memoryAt: Date;
  seenAt: Date | null;
  showAt: Date | null;
  hideAt: Date | null;
  type: MemoryType;
  data: Record<string, unknown>;
  ownerId: string;
  isSaved: boolean;
  /** Occasion label for person recap memories (FL-880). */
  occasion?: string | null;
  /** Shared space ID when a memory draws from space members' items (FL-829). */
  sourceSpaceId?: string | null;
  /** Current space identity hydrated on memory reads (FL-829). */
  sourceSpace?: { id: string; name: string } | null;
  /** Memory assets with optional capture city for "on this day" titles (FL-1394). */
  assets: (ShallowDehydrateObject<MapAsset> & { city?: string | null })[];
};

/** Highlight video export job projection (FL-62). */
export type MemoryExport = {
  id: string;
  ownerId: string;
  memoryId: string;
  title: string;
  format: string;
  status: string;
  assetIds: string[];
  assetCount: number;
  processedAssets: number;
  path: string | null;
  sizeInBytes: number | string | null;
  error: string | null;
  cancelRequestedAt: Date | null;
  startedAt: Date | null;
  finishedAt: Date | null;
  expiresAt: Date | null;
  settings: Record<string, unknown> | null;
  studioProjectId: string | null;
  studioExportVersionId: string | null;
  createdAt: Date;
  updatedAt: Date;
};

// ---------------------------------------------------------------------------
// Reusable Kysely column projections
// ---------------------------------------------------------------------------

/**
 * Username-only accounts may store a null email; coalesce to an empty string so API responses
 * and client contracts always receive a non-null string (FL-790).
 */
const coalescedEmail = sql<string>`coalesce("email", '')`.as('email');
const baseUserProjection = [
  'id',
  'name',
  coalescedEmail,
  'avatarColor',
  'profileImagePath',
  'profileChangedAt',
] as const;
const aliasedUser2Projection = [
  'user2.id',
  'user2.name',
  sql<string>`coalesce("user2"."email", '')`.as('email'),
  'user2.avatarColor',
  'user2.profileImagePath',
  'user2.profileChangedAt',
] as const;

const baseAssetFileProjection = [
  'asset_file.id',
  'asset_file.path',
  'asset_file.type',
  'asset_file.physicalFileId',
  'asset_file.renditionIdentity',
  'asset_file.isEdited',
] as const;

export const columns = {
  asset: [
    'asset.id',
    'asset.checksum',
    'asset.checksumAlgorithm',
    'asset.fileCreatedAt',
    'asset.fileModifiedAt',
    'asset.isExternal',
    'asset.visibility',
    'asset.libraryId',
    'asset.libraryScope',
    'asset.livePhotoVideoId',
    'asset.localDateTime',
    'asset.dateAccuracy',
    'asset.originalFileName',
    'asset.originalPath',
    'asset.libraryPath',
    'asset.physicalOriginalFileId',
    'asset.ownerId',
    'asset.type',
    'asset.width',
    'asset.height',
    'asset.isEdited',
  ],
  searchAsset: [
    'asset.id',
    'asset.updateId',
    'asset.createdAt',
    'asset.updatedAt',
    'asset.deletedAt',
    'asset.status',
    'asset.checksum',
    'asset.checksumAlgorithm',
    'asset.duplicateId',
    'asset.duration',
    'asset.fileCreatedAt',
    'asset.fileModifiedAt',
    'asset.isExternal',
    'asset.isFavorite',
    'asset.isOffline',
    'asset.isEdited',
    'asset.visibility',
    'asset.libraryId',
    'asset.libraryScope',
    'asset.livePhotoVideoId',
    'asset.localDateTime',
    'asset.dateAccuracy',
    'asset.originalFileName',
    'asset.originalPath',
    'asset.libraryPath',
    'asset.ownerId',
    'asset.stackId',
    'asset.thumbhash',
    'asset.type',
    'asset.width',
    'asset.height',
  ],
  workflowAssetV1: [
    'asset.id',
    'asset.ownerId',
    'asset.stackId',
    'asset.livePhotoVideoId',
    'asset.libraryId',
    'asset.libraryScope',
    'asset.duplicateId',
    'asset.createdAt',
    'asset.updatedAt',
    'asset.deletedAt',
    'asset.fileCreatedAt',
    'asset.fileModifiedAt',
    'asset.localDateTime',
    'asset.type',
    'asset.status',
    'asset.visibility',
    'asset.duration',
    'asset.checksum',
    'asset.originalPath',
    'asset.originalFileName',
    'asset.isOffline',
    'asset.isFavorite',
    'asset.isExternal',
    'asset.isEdited',
  ],
  assetFiles: [...baseAssetFileProjection],
  assetFilesForThumbnail: [...baseAssetFileProjection, 'asset_file.isProgressive', 'asset_file.isTransparent'],
  authUser: [
    'user.id',
    'user.name',
    sql<string>`coalesce("user"."email", '')`.as('email'),
    'user.isAdmin',
    'user.quotaUsageInBytes',
    'user.quotaSizeInBytes',
    'user.uploadsPaused',
    'user.accountKind',
  ],
  authApiKey: ['api_key.id', 'api_key.permissions'],
  authSession: ['session.id', 'session.updatedAt', 'session.pinExpiresAt', 'session.appVersion'],
  user: baseUserProjection,
  userWithPrefix: aliasedUser2Projection,
  userAdmin: [
    ...baseUserProjection,
    'clusterGroupId',
    'createdAt',
    'updatedAt',
    'deletedAt',
    'isAdmin',
    'status',
    'oauthId',
    'profileImagePath',
    'shouldChangePassword',
    'storageLabel',
    'quotaSizeInBytes',
    'quotaUsageInBytes',
    'uploadsPaused',
    'importClaimPending',
    'username',
    'accountKind',
    'accessEndsAt',
  ],
  tag: ['tag.id', 'tag.value', 'tag.createdAt', 'tag.updatedAt', 'tag.color', 'tag.parentId'],
  apiKey: ['id', 'name', 'userId', 'createdAt', 'updatedAt', 'permissions'],
  notification: ['id', 'createdAt', 'level', 'type', 'title', 'description', 'data', 'readAt'],
  pluginMethod: [
    'plugin_method.name',
    'plugin_method.title',
    'plugin_method.description',
    'plugin_method.types',
    'plugin_method.schema',
    'plugin_method.hostFunctions',
    'plugin_method.allowedHosts',
    'plugin_method.uiHints',
  ],
  syncAsset: [
    'asset.id',
    'asset.ownerId',
    'asset.originalFileName',
    'asset.thumbhash',
    'asset.checksum',
    'asset.fileCreatedAt',
    'asset.fileModifiedAt',
    'asset.createdAt',
    'asset.localDateTime',
    'asset.type',
    'asset.deletedAt',
    'asset.isFavorite',
    'asset.visibility',
    'asset.duration',
    'asset.livePhotoVideoId',
    'asset.stackId',
    'asset.libraryId',
    'asset.width',
    'asset.height',
    'asset.isEdited',
  ],
  syncAlbumAsset: [
    'asset.id',
    'asset.ownerId',
    'asset.originalFileName',
    'asset.thumbhash',
    'asset.checksum',
    'asset.fileCreatedAt',
    'asset.fileModifiedAt',
    'asset.createdAt',
    'asset.localDateTime',
    'asset.type',
    'asset.deletedAt',
    'asset.visibility',
    'asset.duration',
    'asset.livePhotoVideoId',
    'asset.stackId',
    'asset.libraryId',
    'asset.width',
    'asset.height',
    'asset.isEdited',
  ],
  syncPartnerAsset: [
    'asset.id',
    'asset.ownerId',
    'asset.originalFileName',
    'asset.thumbhash',
    'asset.checksum',
    'asset.fileCreatedAt',
    'asset.fileModifiedAt',
    'asset.localDateTime',
    'asset.createdAt',
    'asset.type',
    'asset.deletedAt',
    'asset.visibility',
    'asset.duration',
    'asset.livePhotoVideoId',
    'asset.stackId',
    'asset.libraryId',
    'asset.width',
    'asset.height',
    'asset.isEdited',
  ],
  syncAlbumUser: ['album_user.albumId as albumId', 'album_user.userId as userId', 'album_user.role'],
  syncStack: ['stack.id', 'stack.createdAt', 'stack.updatedAt', 'stack.primaryAssetId', 'stack.ownerId'],
  syncUser: [
    'id',
    'name',
    coalescedEmail,
    'avatarColor',
    'deletedAt',
    'updateId',
    'profileImagePath',
    'profileChangedAt',
  ],
  stack: ['stack.id', 'stack.primaryAssetId', 'ownerId'],
  syncAssetFace: [
    'asset_face.id',
    'asset_face.assetId',
    'asset_face.personGroupId as personId',
    'asset_face.imageWidth',
    'asset_face.imageHeight',
    'asset_face.boundingBoxX1',
    'asset_face.boundingBoxY1',
    'asset_face.boundingBoxX2',
    'asset_face.boundingBoxY2',
    'asset_face.sourceType',
    'asset_face.isVisible',
    'asset_face.deletedAt',
  ],
  syncAssetExif: [
    'asset_exif.assetId',
    'asset_exif.description',
    'asset_exif.exifImageWidth',
    'asset_exif.exifImageHeight',
    'asset_exif.fileSizeInByte',
    'asset_exif.orientation',
    'asset_exif.dateTimeOriginal',
    'asset_exif.modifyDate',
    'asset_exif.timeZone',
    'asset_exif.latitude',
    'asset_exif.longitude',
    'asset_exif.projectionType',
    'asset_exif.city',
    'asset_exif.state',
    'asset_exif.country',
    'asset_exif.make',
    'asset_exif.model',
    'asset_exif.lensModel',
    'asset_exif.fNumber',
    'asset_exif.focalLength',
    'asset_exif.imageEncoding',
    'asset_exif.iso',
    'asset_exif.exposureTime',
    'asset_exif.profileDescription',
    'asset_exif.rating',
    'asset_exif.fps',
  ],
  syncAssetOcr: [
    'asset_ocr.id',
    'asset_ocr.assetId',
    'asset_ocr.x1',
    'asset_ocr.y1',
    'asset_ocr.x2',
    'asset_ocr.y2',
    'asset_ocr.x3',
    'asset_ocr.y3',
    'asset_ocr.x4',
    'asset_ocr.y4',
    'asset_ocr.text',
    'asset_ocr.boxScore',
    'asset_ocr.textScore',
    'asset_ocr.updateId',
    'asset_ocr.isVisible',
  ],
  syncAssetEdit: [
    'asset_edit.id',
    'asset_edit.assetId',
    'asset_edit.sequence',
    'asset_edit.action',
    'asset_edit.parameters',
  ],
  exif: [
    'asset_exif.assetId',
    'asset_exif.autoStackId',
    'asset_exif.bitsPerSample',
    'asset_exif.city',
    'asset_exif.colorspace',
    'asset_exif.country',
    'asset_exif.dateTimeOriginal',
    'asset_exif.description',
    'asset_exif.title',
    'asset_exif.artist',
    'asset_exif.copyright',
    'asset_exif.estimatedDateTimeOriginal',
    'asset_exif.exifImageHeight',
    'asset_exif.exifImageWidth',
    'asset_exif.exposureTime',
    'asset_exif.fileSizeInByte',
    'asset_exif.fNumber',
    'asset_exif.focalLength',
    'asset_exif.fps',
    'asset_exif.imageEncoding',
    'asset_exif.iso',
    'asset_exif.latitude',
    'asset_exif.lensModel',
    'asset_exif.livePhotoCID',
    'asset_exif.longitude',
    'asset_exif.gpsAccuracyM',
    'asset_exif.altitude',
    'asset_exif.imageDirection',
    'asset_exif.make',
    'asset_exif.mediaKinds',
    'asset_exif.model',
    'asset_exif.modifyDate',
    'asset_exif.orientation',
    'asset_exif.profileDescription',
    'asset_exif.projectionType',
    'asset_exif.rating',
    'asset_exif.state',
    'asset_exif.tags',
    'asset_exif.timeZone',
  ],
} as const;

// ---------------------------------------------------------------------------
// Owner-locked EXIF metadata properties
// ---------------------------------------------------------------------------

export const lockableProperties = [
  'description',
  'title',
  'artist',
  'copyright',
  'dateTimeOriginal',
  'latitude',
  'longitude',
  'rating',
  'timeZone',
  'tags',
  'city',
  'state',
  'country',
] as const;

export type LockableProperty = (typeof lockableProperties)[number];

/**
 * Place-name locks kept across sidecar writes and released when coordinates move without an explicit place (FL-36).
 */
export const placeProperties = ['city', 'state', 'country'] as const satisfies readonly LockableProperty[];
