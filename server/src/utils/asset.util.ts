import { BadRequestException } from '@nestjs/common';
import type { AssetRepository } from 'src/repositories/asset.repository.js';
import { AssetFile } from 'src/database.js';
import { BulkIdErrorReason, BulkIdResponseDto } from 'src/dtos/asset-ids.response.dto.js';
import { UploadFieldName } from 'src/dtos/asset-media.dto.js';
import { AuthDto } from 'src/dtos/auth.dto.js';
import { AssetFileType, AssetType, AssetVisibility, Permission } from 'src/enum.js';
import { AuthRequest } from 'src/middleware/auth.guard.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { FrameleafFile, IBulkAsset, UploadFile, UploadRequest } from 'src/types.js';
import { checkAccess } from 'src/utils/access.js';
import { VideoProjection, isStitchedVideoProjection } from 'src/utils/video-360.js';

export type LivePhotoLinkRepositories = {
  asset: Pick<AssetRepository, 'update'>;
  album: Pick<AlbumRepository, 'removeAssetsFromAll'>;
};

type AssetFileBuckets = {
  fullsizeFile: AssetFile | undefined;
  previewFile: AssetFile | undefined;
  thumbnailFile: AssetFile | undefined;
  sidecarFile: AssetFile | undefined;
  editedFullsizeFile: AssetFile | undefined;
  editedPreviewFile: AssetFile | undefined;
  editedThumbnailFile: AssetFile | undefined;
  encodedVideoFile: AssetFile | undefined;
};

const SLOT_COUNT = 8;
const ROTATED_ORIENTATIONS = new Set([5, 6, 7, 8, -90, 90]);

const resolveFileSlot = (file: AssetFile): keyof AssetFileBuckets | undefined => {
  if (typeof file.isEdited !== 'boolean') {
    return undefined;
  }

  switch (file.type) {
    case AssetFileType.FullSize: {
      return file.isEdited ? 'editedFullsizeFile' : 'fullsizeFile';
    }
    case AssetFileType.Preview: {
      return file.isEdited ? 'editedPreviewFile' : 'previewFile';
    }
    case AssetFileType.Thumbnail: {
      return file.isEdited ? 'editedThumbnailFile' : 'thumbnailFile';
    }
    case AssetFileType.Sidecar: {
      return file.isEdited ? undefined : 'sidecarFile';
    }
    case AssetFileType.EncodedVideo: {
      return file.isEdited ? undefined : 'encodedVideoFile';
    }
    default: {
      return undefined;
    }
  }
};

export const getAssetFile = (
  files: AssetFile[],
  type: AssetFileType,
  { isEdited }: { isEdited: boolean },
): AssetFile | undefined => files.find((entry) => entry.type === type && entry.isEdited === isEdited);

export const getAssetFiles = (files: AssetFile[]): AssetFileBuckets => {
  const buckets: AssetFileBuckets = {
    fullsizeFile: undefined,
    previewFile: undefined,
    thumbnailFile: undefined,
    sidecarFile: undefined,
    editedFullsizeFile: undefined,
    editedPreviewFile: undefined,
    editedThumbnailFile: undefined,
    encodedVideoFile: undefined,
  };

  let filled = 0;
  for (const file of files) {
    const slot = resolveFileSlot(file);
    if (!slot || buckets[slot]) {
      continue;
    }
    buckets[slot] = file;
    filled++;
    if (filled === SLOT_COUNT) {
      break;
    }
  }

  return buckets;
};

export const addAssets = async (
  auth: AuthDto,
  repositories: { access: AccessRepository; bulk: IBulkAsset },
  dto: { parentId: string; assetIds: string[]; permission: Permission },
): Promise<BulkIdResponseDto[]> => {
  const { access, bulk } = repositories;
  const presentIds = await bulk.getAssetIds(dto.parentId, dto.assetIds);
  const candidateIds = dto.assetIds.filter((id) => !presentIds.has(id));
  const permittedIds = await checkAccess(access, {
    auth,
    permission: dto.permission,
    ids: candidateIds,
  });

  const outcomes: BulkIdResponseDto[] = [];
  const toInsert: string[] = [];

  for (const id of dto.assetIds) {
    if (presentIds.has(id)) {
      outcomes.push({ id, success: false, error: BulkIdErrorReason.DUPLICATE });
      continue;
    }
    if (!permittedIds.has(id)) {
      outcomes.push({ id, success: false, error: BulkIdErrorReason.NO_PERMISSION });
      continue;
    }
    presentIds.add(id);
    toInsert.push(id);
    outcomes.push({ id, success: true });
  }

  if (toInsert.length > 0) {
    await bulk.addAssetIds(dto.parentId, toInsert);
  }

  return outcomes;
};

export const removeAssets = async (
  auth: AuthDto,
  repositories: { access: AccessRepository; bulk: IBulkAsset },
  dto: { parentId: string; assetIds: string[]; canAlwaysRemove: Permission },
): Promise<BulkIdResponseDto[]> => {
  const { access, bulk } = repositories;
  const parentAccess = await checkAccess(access, {
    auth,
    permission: dto.canAlwaysRemove,
    ids: [dto.parentId],
  });
  const presentIds = await bulk.getAssetIds(dto.parentId, dto.assetIds);
  const privacyFilter = auth.hiddenContent ?? auth.hideNsfwAssets;

  const removableIds =
    parentAccess.has(dto.parentId) && !privacyFilter
      ? presentIds
      : await checkAccess(access, {
          auth,
          permission: privacyFilter ? Permission.AssetRead : Permission.AssetShare,
          ids: presentIds,
        });

  const outcomes: BulkIdResponseDto[] = [];
  const toDelete: string[] = [];

  for (const id of dto.assetIds) {
    if (!presentIds.has(id)) {
      outcomes.push({ id, success: false, error: BulkIdErrorReason.NOT_FOUND });
      continue;
    }
    if (!removableIds.has(id)) {
      outcomes.push({ id, success: false, error: BulkIdErrorReason.NO_PERMISSION });
      continue;
    }
    presentIds.delete(id);
    toDelete.push(id);
    outcomes.push({ id, success: true });
  }

  if (toDelete.length > 0) {
    await bulk.removeAssetIds(dto.parentId, toDelete);
  }

  return outcomes;
};

export const getLivePhotoMotion = async (
  assetRepository: AssetRepository,
  userId: string,
  livePhotoVideoId: string,
) => {
  const motion = await assetRepository.getById(livePhotoVideoId);
  if (!motion) {
    throw new BadRequestException('Live photo video not found');
  }
  if (motion.type !== AssetType.Video) {
    throw new BadRequestException('Live photo video must be a video');
  }
  if (motion.ownerId !== userId) {
    throw new BadRequestException('Live photo video does not belong to the user');
  }
  return motion;
};

export const linkLivePhotoAssets = async (
  { asset: assetRepository, album: albumRepository }: LivePhotoLinkRepositories,
  { photoAssetId, motionAssetId }: { photoAssetId: string; motionAssetId: string },
): Promise<void> => {
  await assetRepository.update({ id: photoAssetId, livePhotoVideoId: motionAssetId });
  await assetRepository.update({ id: motionAssetId, visibility: AssetVisibility.Hidden });
  await albumRepository.removeAssetsFromAll([motionAssetId]);
};

export function mapToUploadFile(file: FrameleafFile): UploadFile {
  return {
    uuid: file.uuid,
    checksum: file.checksum,
    legacyChecksum: file.legacyChecksum,
    originalPath: file.path,
    originalName: Buffer.from(file.originalname, 'latin1').toString('utf8'),
    size: file.size,
  };
}

export const asUploadRequest = (request: AuthRequest, file: Express.Multer.File): UploadRequest => ({
  auth: request.user || null,
  body: request.body,
  fieldName: file.fieldname as UploadFieldName,
  file: mapToUploadFile(file as FrameleafFile),
});

export const getDimensions = ({
  exifImageHeight: height,
  exifImageWidth: width,
  orientation,
}: {
  exifImageHeight: number | null;
  exifImageWidth: number | null;
  orientation: string | null;
}): { width: number; height: number } => {
  if (!width || !height) {
    return { width: 0, height: 0 };
  }

  const numericOrientation = Number(orientation);
  if (numericOrientation && ROTATED_ORIENTATIONS.has(numericOrientation)) {
    return { width: height, height: width };
  }

  return { width, height };
};

export const isPanorama = (asset: { projectionType: string | null; originalFileName: string }): boolean =>
  asset.projectionType === VideoProjection.Equirectangular ||
  isStitchedVideoProjection(asset.projectionType) ||
  asset.originalFileName.toLowerCase().endsWith('.insp');
