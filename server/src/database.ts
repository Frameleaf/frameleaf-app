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

export type AuthUser = {
  id: string;
  isAdmin: boolean;
  name: string;
  email: string;
  quotaUsageInBytes: number;
  quotaSizeInBytes: number | null;
  /** FL-538: new uploads are paused for this account (absent on an auth built without it). */
  uploadsPaused?: boolean;
  /** FL-814: `standard`, `child` or `guest` (absent on an auth built without it, which is a standard account). */
  accountKind?: string;
  /** FL-2100: an administrator asked for a new password (present on a session's auth only). */
  shouldChangePassword?: boolean;
};

export type AlbumUser = {
  user: ShallowDehydrateObject<User>;
  role: AlbumUserRole;
};

export type AssetFile = {
  renditionIdentity?: string | null;
  id: string;
  type: AssetFileType;
  path: string;
  physicalFileId?: string | null;
  isEdited: boolean;
};

export type Library = {
  readOnly: boolean;
  /** FL-838: the library keeps an album for each of its folders. */
  folderAlbums: boolean;
  /** FL-1837: which folders become albums; null or left out, an album for every folder. */
  folderAlbumOptions?: FolderAlbumOptions | null;
  /** FL-980: when the library's thumbnails are made; left out, ahead. */
  thumbnailMode?: LibraryThumbnailMode;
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
  /** Items in the library, counted as its statistics' total. */
  assetCount?: number;
};

export type AuthApiKey = {
  id: string;
  permissions: Permission[];
};

export type Activity = {
  id: string;
  createdAt: Date;
  updatedAt: Date;
  albumId: string;
  /** Null on a comment from another household (FL-1012): `user` then describes that person by name only. */
  userId: string | null;
  remoteAuthorId?: string | null;
  user: ShallowDehydrateObject<User>;
  assetId: string | null;
  comment: string | null;
  isLiked: boolean;
  updateId: string;
};

export type ApiKey = {
  id: string;
  name: string;
  userId: string;
  createdAt: Date;
  updatedAt: Date;
  permissions: Permission[];
};

export type Tag = {
  id: string;
  value: string;
  createdAt: Date;
  updatedAt: Date;
  color: string | null;
  parentId: string | null;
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
  /** FL-880: the occasion a person recap was made for, when it was */
  occasion?: string | null;
  /** FL-829: the shared space a memory of other members' items was made from */
  sourceSpaceId?: string | null;
  /** FL-829: that space, by its current name, as memory reads select it */
  sourceSpace?: { id: string; name: string } | null;
  /** each item with the city it was taken in, which names an "on this day" memory (FL-1394) */
  assets: (ShallowDehydrateObject<MapAsset> & { city?: string | null })[];
};

/** a private highlight export run (FL-62) */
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
  /** FL-417: the photo's own path while it shares a file kept elsewhere */
  libraryPath?: string | null;
  physicalOriginalFileId?: string | null;
  ownerId: string;
  type: AssetType;
};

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
  /** Private account-enrolment state; not part of public user status. */
  importClaimPending: boolean;
  /** FL-790: the account's sign-in name, when it has one. */
  username: string | null;
  /** FL-814: `standard`, `child` or `guest`. */
  accountKind: string;
  /** FL-814: when this account's access ends; null for no end. */
  accessEndsAt: Date | null;
  /** FL-814: a child's guardians, when they were read. */
  guardianIds?: string[];
  status: UserStatus;
  metadata: UserMetadataItem[];
  /** FL-721: whether the person has Locked encryption on (a `locked_encryption` row exists). */
  lockedEncryption?: boolean;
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
  /** FL-953: made by automatic burst stacking */
  isAutomatic?: boolean;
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
  /** FL-826: downloads through the link are web size only (`shared_link_option`; absent is off). */
  webSizeOnly?: boolean;
  /** Include all sub-albums and their media below the shared album or collection (`shared_link_option`; absent is off). */
  includeSubAlbums?: boolean;
  /** FL-887: the link only takes uploads; no read through it returns anything (absent is off). */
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
  /** `owner` is the album's owner, who can be someone other than the link's. */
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
  /** Only the link owner's display name is loaded; see `SharedLinkRepository.get`. */
  owner?: { name: string } | null;
  /** Loaded by `SharedLinkRepository.getAll`, which does not load a link's contents. */
  assetCount?: number | null;
  coverAssets?: { id: string }[];
  /** FL-826: downloads through the link are web size only (`shared_link_option`; absent is off). */
  webSizeOnly?: boolean;
  /** Include all sub-albums and their media below the shared album or collection (`shared_link_option`; absent is off). */
  includeSubAlbums?: boolean;
  /** Reachable sub-albums when `includeSubAlbums` is enabled on an album link. */
  subAlbums?: SharedLinkSubAlbum[];
  /** FL-887: upload-only links (absent is off) and how many items came in through the link. */
  uploadOnly?: boolean;
  askUploaderName?: boolean;
  uploadLimit?: number | null;
  uploadCount?: number;
};

export type Album = Selectable<AlbumTable> & {
  assets: ShallowDehydrateObject<Selectable<AssetTable>>[];
};

export type AuthSession = {
  id: string;
  hasElevatedPermission: boolean;
  /** How the session was made (unified sign-in); none for a session older than the record. */
  signIn?: {
    methods: string[];
    level: 'verified' | 'basic';
    source: 'local' | 'frameleaf';
    legacy: boolean;
    authTime?: Date | string;
  } | null;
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

/**
 * FL-1196's capture details stay out: only the library's own reports read them. So do FL-912's two EXIF offsets,
 * which only the Date & Time Doctor reads.
 */
export type Exif = Omit<
  Selectable<AssetExifTable>,
  'updatedAt' | 'updateId' | 'lockedProperties' | 'offsetTimeOriginal' | 'offsetTime' | keyof CaptureDetails
> &
  Partial<Pick<Selectable<AssetExifTable>, 'title' | 'artist' | 'copyright'>>;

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
  /** FL-856: the account this person is linked to, if any */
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
  /** FL-57 correction stamp; optional because not every face query selects it. */
  correctedAt?: Date | null;
  /** FL-863 eye scores; optional because not every face query selects them. */
  eyesOpen?: number | null;
  eyeSharpness?: number | null;
  eyeScoreVersion?: number | null;
};

export type Plugin = Selectable<PluginTable>;

/**
 * FL-790: an account may have no email (it signs in with a username). Every user read sends an empty string
 * then, because responses and the native apps treat `email` as a string that is always there.
 */
const userEmail = sql<string>`coalesce("email", '')`.as('email');
const userColumns = ['id', 'name', userEmail, 'avatarColor', 'profileImagePath', 'profileChangedAt'] as const;
const userWithPrefixColumns = [
  'user2.id',
  'user2.name',
  sql<string>`coalesce("user2"."email", '')`.as('email'),
  'user2.avatarColor',
  'user2.profileImagePath',
  'user2.profileChangedAt',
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
  assetFiles: [
    'asset_file.id',
    'asset_file.path',
    'asset_file.type',
    'asset_file.physicalFileId',
    'asset_file.renditionIdentity',
    'asset_file.isEdited',
  ],
  assetFilesForThumbnail: [
    'asset_file.id',
    'asset_file.path',
    'asset_file.type',
    'asset_file.physicalFileId',
    'asset_file.renditionIdentity',
    'asset_file.isEdited',
    'asset_file.isProgressive',
    'asset_file.isTransparent',
  ],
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
  user: userColumns,
  userWithPrefix: userWithPrefixColumns,
  userAdmin: [
    ...userColumns,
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
  syncUser: ['id', 'name', userEmail, 'avatarColor', 'deletedAt', 'updateId', 'profileImagePath', 'profileChangedAt'],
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

export type LockableProperty = (typeof lockableProperties)[number];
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
  // FL-36 (V-24): a place name the owner typed; reverse geocoding never overwrites it.
  'city',
  'state',
  'country',
] as const;

/**
 * FL-36: the place names the owner can set (V-24). The sidecar has no field for them, so unlike the
 * other locks they are kept after the sidecar is written; they are released when the owner moves the
 * item without naming its place, so geocoding names the new spot.
 */
export const placeProperties = ['city', 'state', 'country'] as const satisfies readonly LockableProperty[];
