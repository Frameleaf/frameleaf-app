import { Selectable, ShallowDehydrateObject } from 'kysely';
import type { AudioStreamInfo, VideoFormat, VideoStreamInfo } from 'src/types.js';
import { MapAsset } from 'src/dtos/asset-response.dto.js';
import { AssetEditActionItem } from 'src/dtos/editing.dto.js';
import { LibraryThumbnailMode } from 'src/enum.js';
import { FaceSearchResult } from 'src/repositories/search.repository.js';
import { ActivityTable } from 'src/schema/tables/activity.table.js';
import { AssetTable } from 'src/schema/tables/asset.table.js';
import { PartnerTable } from 'src/schema/tables/partner.table.js';
import { AlbumFactory } from 'test/factories/album.factory.js';
import { AssetFaceFactory } from 'test/factories/asset-face.factory.js';
import { AssetFactory } from 'test/factories/asset.factory.js';
import { MemoryFactory } from 'test/factories/memory.factory.js';
import { SharedLinkFactory } from 'test/factories/shared-link.factory.js';
import { StackFactory } from 'test/factories/stack.factory.js';
import { UserFactory } from 'test/factories/user.factory.js';
import { newUuid } from 'test/small.factory.js';

type BuiltAlbum = ReturnType<AlbumFactory['build']>;
type BuiltAsset = ReturnType<AssetFactory['build']>;
type BuiltAssetFace = ReturnType<AssetFaceFactory['build']>;
type BuiltMemory = ReturnType<MemoryFactory['build']>;
type BuiltSharedLink = ReturnType<SharedLinkFactory['build']>;
type BuiltStack = ReturnType<StackFactory['build']>;
type BuiltUser = ReturnType<UserFactory['build']>;

type FacialRecognitionAssetInput =
  (Pick<Selectable<AssetTable>, 'ownerId' | 'visibility' | 'fileCreatedAt'> & { clusterGroupId?: string }) | null;

const SYNTHETIC_FACE_EMBEDDING = '[1, 2, 3, 4]';
const SYNTHETIC_FACE_SCORE = 0.2;
const DEFAULT_DELETED_AT_ISO = '2024-01-01T00:00:00.000Z';

export const getDehydrated = <T extends Record<string, unknown>>(entity: T): ShallowDehydrateObject<T> => {
  const clone = structuredClone(entity);
  for (const key of Object.keys(clone)) {
    const field = clone[key];
    if (field instanceof Date) {
      clone[key as keyof T] = field.toISOString() as T[keyof T];
    }
  }
  return clone as ShallowDehydrateObject<T>;
};

const dehydrateFaceWithPerson = (face: BuiltAssetFace) => ({
  ...getDehydrated(face),
  person: face.person ? getDehydrated(face.person) : null,
});

const dehydrateFiles = (files: BuiltAsset['files']) => files.map((file) => getDehydrated(file));

const projectEditActions = (edits: BuiltAsset['edits']): AssetEditActionItem[] =>
  edits.map(({ action, parameters }) => ({ action, parameters })) as AssetEditActionItem[];

export const getForStorageTemplate = (asset: BuiltAsset) => ({
  id: asset.id,
  ownerId: asset.ownerId,
  livePhotoVideoId: asset.livePhotoVideoId,
  type: asset.type,
  isExternal: asset.isExternal,
  checksum: asset.checksum,
  timeZone: asset.exifInfo.timeZone,
  visibility: asset.visibility,
  fileCreatedAt: asset.fileCreatedAt,
  originalPath: asset.originalPath,
  libraryPath: asset.libraryPath ?? null,
  physicalOriginalFileId: asset.physicalOriginalFileId ?? null,
  originalFileName: asset.originalFileName,
  fileSizeInByte: asset.exifInfo.fileSizeInByte,
  files: asset.files,
  make: asset.exifInfo.make,
  model: asset.exifInfo.model,
  lensModel: asset.exifInfo.lensModel,
  isEdited: asset.isEdited,
});

export const getAsDetectedFace = (face: BuiltAssetFace) => ({
  faces: [
    {
      boundingBox: {
        x1: face.boundingBoxX1,
        y1: face.boundingBoxY1,
        x2: face.boundingBoxX2,
        y2: face.boundingBoxY2,
      },
      embedding: SYNTHETIC_FACE_EMBEDDING,
      score: SYNTHETIC_FACE_SCORE,
    },
  ],
  imageHeight: face.imageHeight,
  imageWidth: face.imageWidth,
});

export const getForFacialRecognitionJob = (face: BuiltAssetFace, asset: FacialRecognitionAssetInput) => ({
  ...face,
  asset: asset
    ? {
        ownerId: asset.ownerId,
        clusterGroupId: asset.clusterGroupId ?? newUuid(),
        visibility: asset.visibility,
        fileCreatedAt: asset.fileCreatedAt.toISOString(),
      }
    : null,
  faceSearch: {
    faceId: face.id,
    embedding: SYNTHETIC_FACE_EMBEDDING,
  },
});

export const getForFaceSearch = (face: BuiltAssetFace, distance: number): FaceSearchResult => ({
  id: face.id,
  personGroupId: face.personGroupId,
  distance,
});

export const getForAsset = (asset: BuiltAsset) => ({
  ...asset,
  faces: asset.faces.map((face) => dehydrateFaceWithPerson(face)),
  owner: getDehydrated(asset.owner),
  stack: asset.stack
    ? {
        ...getDehydrated(asset.stack),
        assets: asset.stack.assets.map((member) => getDehydrated(member)),
      }
    : null,
  files: dehydrateFiles(asset.files),
  exifInfo: asset.exifInfo ? getDehydrated(asset.exifInfo) : null,
  edits: projectEditActions(asset.edits),
});

export const getForAlbum = (album: BuiltAlbum) => ({
  ...album,
  assets: album.assets.map((asset) =>
    getDehydrated({
      ...getForAsset(asset),
      exifInfo: getDehydrated(asset.exifInfo),
    }),
  ),
  albumUsers: album.albumUsers.map((membership) => ({
    ...membership,
    createdAt: membership.createdAt.toISOString(),
    user: getDehydrated(membership.user),
  })),
  sharedLinks: album.sharedLinks.map((link) => getDehydrated(link)),
});

export const getForActivity = (activity: Selectable<ActivityTable> & { user: BuiltUser }) => ({
  ...activity,
  user: getDehydrated(activity.user),
});

export const getForPartner = (partner: Selectable<PartnerTable> & Record<'sharedWith' | 'sharedBy', BuiltUser>) => ({
  ...partner,
  sharedBy: getDehydrated(partner.sharedBy),
  sharedWith: getDehydrated(partner.sharedWith),
});

export const getForMemory = (memory: BuiltMemory) => ({
  ...memory,
  // Memory queries project each item's resolved city alongside the asset row.
  assets: memory.assets.map((asset) => ({
    ...getDehydrated(asset),
    city: null as string | null,
  })),
});

export const getForMetadataExtraction = (asset: BuiltAsset, { clusterGroupId }: { clusterGroupId?: string } = {}) => ({
  id: asset.id,
  clusterGroupId: clusterGroupId ?? newUuid(),
  checksum: asset.checksum,
  checksumAlgorithm: asset.checksumAlgorithm,
  fileCreatedAt: asset.fileCreatedAt,
  fileModifiedAt: asset.fileModifiedAt,
  isExternal: asset.isExternal,
  visibility: asset.visibility,
  isLocked: asset.isLocked,
  libraryId: asset.libraryId,
  libraryScope: asset.libraryScope,
  livePhotoVideoId: asset.livePhotoVideoId,
  localDateTime: asset.localDateTime,
  dateAccuracy: asset.dateAccuracy,
  originalFileName: asset.originalFileName,
  originalPath: asset.originalPath,
  libraryPath: asset.libraryPath ?? null,
  physicalOriginalFileId: asset.physicalOriginalFileId ?? null,
  ownerId: asset.ownerId,
  type: asset.type,
  isEdited: asset.isEdited,
  width: asset.width,
  height: asset.height,
  faces: asset.faces.map((face) => dehydrateFaceWithPerson(face)),
  files: dehydrateFiles(asset.files),
});

export const getForGenerateThumbnail = (asset: BuiltAsset) => ({
  id: asset.id,
  visibility: asset.visibility,
  originalFileName: asset.originalFileName,
  originalPath: asset.originalPath,
  ownerId: asset.ownerId,
  thumbhash: asset.thumbhash,
  type: asset.type,
  checksum: asset.checksum,
  checksumAlgorithm: asset.checksumAlgorithm,
  isPrintBack: false,
  files: dehydrateFiles(asset.files),
  exifInfo: getDehydrated(asset.exifInfo),
  edits: projectEditActions(asset.edits),
  videoStream: null as (VideoStreamInfo & { timeBase: number }) | null,
  audioStream: null as AudioStreamInfo | null,
  format: null as VideoFormat | null,
  coverTimestampMs: null as number | null,
  libraryThumbnailMode: null as LibraryThumbnailMode | null,
});

export const getForAssetFace = (face: BuiltAssetFace) => ({
  ...face,
  person: face.person ? getDehydrated(face.person) : null,
});

export const getForDetectedFaces = (asset: BuiltAsset) => ({
  id: asset.id,
  visibility: asset.visibility,
  checksum: asset.checksum,
  isFaceFolderExcluded: false,
  exifInfo: getDehydrated(asset.exifInfo),
  faces: asset.faces.map((face) => getDehydrated(face)),
  // Face detection reads unedited preview files only.
  files: dehydrateFiles(asset.files.filter((file) => !file.isEdited)),
  edits: asset.edits,
});

export const getForSidecarWrite = (asset: BuiltAsset) => ({
  libraryReadOnly: null,
  id: asset.id,
  localDateTime: asset.localDateTime,
  ownerId: asset.ownerId,
  originalPath: asset.originalPath,
  libraryPath: asset.libraryPath ?? null,
  physicalOriginalFileId: asset.physicalOriginalFileId ?? null,
  files: dehydrateFiles(asset.files),
  exifInfo: getDehydrated(asset.exifInfo),
});

export const getForAssetDeletion = (asset: BuiltAsset) => ({
  id: asset.id,
  type: asset.type,
  visibility: asset.visibility,
  libraryId: asset.libraryId,
  ownerId: asset.ownerId,
  livePhotoVideoId: asset.livePhotoVideoId,
  originalPath: asset.originalPath,
  libraryPath: asset.libraryPath ?? null,
  physicalOriginalFileId: asset.physicalOriginalFileId ?? null,
  checksum: asset.checksum,
  originalFileName: asset.originalFileName,
  isOffline: asset.isOffline,
  deletedAt: asset.deletedAt ?? new Date(DEFAULT_DELETED_AT_ISO),
  exifInfo: asset.exifInfo ? getDehydrated(asset.exifInfo) : null,
  files: dehydrateFiles(asset.files),
  stack: asset.stack
    ? {
        ...getDehydrated(asset.stack),
        assets: asset.stack.assets.filter(({ id }) => id !== asset.stack?.primaryAssetId).map(({ id }) => ({ id })),
      }
    : null,
});

export const getForStack = (stack: BuiltStack) => ({
  ...stack,
  assets: stack.assets.map((asset) => ({
    ...getDehydrated(asset),
    exifInfo: getDehydrated(asset.exifInfo),
  })),
});

export const getForDuplicate = (asset: BuiltAsset) =>
  ({
    ...getDehydrated(asset),
    exifInfo: getDehydrated(asset.exifInfo),
  }) as unknown as MapAsset;

export const getForSharedLink = (sharedLink: BuiltSharedLink) => ({
  ...sharedLink,
  assets: sharedLink.assets.map((asset) => ({
    ...getDehydrated({ ...getForAsset(asset) }),
    exifInfo: getDehydrated(asset.exifInfo),
  })),
  album: sharedLink.album
    ? {
        ...getDehydrated(sharedLink.album),
        assets: sharedLink.album.assets.map((asset) => getDehydrated(asset)),
      }
    : null,
});
