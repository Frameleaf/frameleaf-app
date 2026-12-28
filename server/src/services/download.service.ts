import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { parse } from 'node:path';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { DownloadRepository } from 'src/repositories/download.repository.js';
import type { SharedLinkVisitor } from 'src/utils/shared-link-activity.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { mapAsset } from 'src/dtos/asset-response.dto.js';
import {
  DownloadArchiveDto,
  DownloadArchiveInfo,
  DownloadInfoDto,
  DownloadResponseDto,
} from 'src/dtos/download.dto.js';
import { AssetVisibility, Permission } from 'src/enum.js';
import { ReadStreamResponse } from 'src/repositories/storage.repository.js';
import { BaseService } from 'src/services/base.service.js';
import { companionFileName } from 'src/utils/asset-companion.js';
import { AssetDetails, assetDetailsXmp } from 'src/utils/asset-details-xmp.js';
import { DecimalSize } from 'src/utils/bytes.js';
import { hasPublishedDevelopRendition } from 'src/utils/develop-envelope.js';
import {
  conversionSourcesOf,
  convertedFileName,
  downloadConversionFor,
  downloadFormatFor,
  estimateDownloadSize,
  renderDownloadFile,
  renderedDownloadStream,
} from 'src/utils/download-format.js';
import { lockedViewerOf, nextArchiveName } from 'src/utils/file.js';
import { getHiddenContentQueryOptions, getOthersRulesQueryOptions } from 'src/utils/hidden-content.js';
import { lockedArchiveInput } from 'src/utils/locked-read.js';
import { getLockedVisibilityOptions } from 'src/utils/locked-visibility.js';
import { OriginalLocationPolicy, getOriginalLocationPolicies } from 'src/utils/partner-location.js';
import { getPreferences } from 'src/utils/preferences.js';

const DEFAULT_ARCHIVE_SIZE_BYTES = DecimalSize.GB * 4;
const LIBRARY_MANIFEST_FILENAME = 'frameleaf-library.json';

type ConversionSourceRow = Awaited<ReturnType<DownloadRepository['getConversionSources']>>[number];
type SizedDownloadItem = Parameters<typeof estimateDownloadSize>[0] & { id: string };
type ArchivePathCandidate = { originalPath: string; editedPath?: string | null; asShown?: boolean };
type ArchiveNameCandidate = { originalFileName: string; editedPath?: string | null; asShown?: boolean };

const shouldUseEditedAsset = (asset: { editedPath?: string | null; asShown?: boolean }, dto: DownloadArchiveDto) =>
  Boolean((dto.edited || asset.asShown) && asset.editedPath);

const resolveArchiveEntryName = (asset: ArchiveNameCandidate, dto: DownloadArchiveDto): string => {
  if (shouldUseEditedAsset(asset, dto) && asset.editedPath) {
    return `${parse(asset.originalFileName).name}${parse(asset.editedPath).ext}`;
  }
  return asset.originalFileName;
};

const validateArchiveExportFlags = (auth: AuthDto, request: DownloadArchiveDto): void => {
  if (request.includeLibraryMetadata && (auth.sharedLink || auth.apiKey || auth.system)) {
    throw new ForbiddenException('Private library export requires a signed-in account');
  }
  const hasIncompatibleEdit = Boolean(request.includeLibraryMetadata && request.edited);
  const hasOrphanedExportOptions = Boolean(
    !request.includeLibraryMetadata && (request.includeSources || request.bookmarkIds?.length),
  );
  if (hasIncompatibleEdit || hasOrphanedExportOptions) {
    throw new BadRequestException('Portable library exports require a manifest and original files');
  }
};

@Injectable()
export class DownloadService extends BaseService {
  async getDownloadInfo(auth: AuthDto, dto: DownloadInfoDto): Promise<DownloadResponseDto> {
    const nsfwFilter = this.getNsfwFilter(auth);
    const primaryStream = await this.openDownloadInfoStream(auth, dto, nsfwFilter);

    const maxChunkSize = dto.archiveSize || DEFAULT_ARCHIVE_SIZE_BYTES;
    const userMetadata = await this.userRepository.getMetadata(auth.user.id);
    const preferences = getPreferences(userMetadata);
    const targetFormat = downloadFormatFor(auth, dto.format, preferences.download.defaultFormat);

    const motionVideoIds = new Set<string>();
    const archives: DownloadArchiveInfo[] = [];
    let currentBucket: DownloadArchiveInfo | undefined;

    const appendItem = (item: SizedDownloadItem) => {
      if (!currentBucket || currentBucket.size > maxChunkSize) {
        currentBucket = { size: 0, assetIds: [] };
        archives.push(currentBucket);
      }
      currentBucket.assetIds.push(item.id);
      currentBucket.size += estimateDownloadSize(item, targetFormat);
    };

    for await (const asset of primaryStream) {
      if (asset.livePhotoVideoId) {
        motionVideoIds.add(asset.livePhotoVideoId);
      }
      appendItem(asset);
    }

    if (motionVideoIds.size > 0) {
      const motionIdList = [...motionVideoIds];
      const motionStream = nsfwFilter
        ? this.downloadRepository.downloadMotionAssetIds(motionIdList, nsfwFilter)
        : this.downloadRepository.downloadMotionAssetIds(motionIdList);

      for await (const motionAsset of motionStream) {
        const isEmbeddedAndroidVideo = StorageCore.isAndroidMotionPath(motionAsset.originalPath);
        if (isEmbeddedAndroidVideo && !preferences.download.includeEmbeddedVideos) {
          continue;
        }
        appendItem(motionAsset);
      }
    }

    const totalSize = archives.reduce((sum, bucket) => sum + bucket.size, 0);
    return { totalSize, archives };
  }

  async downloadArchive(
    auth: AuthDto,
    request: DownloadArchiveDto,
    visitor?: SharedLinkVisitor,
  ): Promise<ReadStreamResponse> {
    const response = await this.buildArchive(auth, request);
    void this.recordSharedLinkActivity(auth, 'download', visitor);
    return response;
  }

  private async openDownloadInfoStream(
    auth: AuthDto,
    dto: DownloadInfoDto,
    nsfwFilter: ReturnType<typeof getHiddenContentQueryOptions> | undefined,
  ) {
    if (dto.assetIds) {
      await this.requireAccess({ auth, permission: Permission.AssetDownload, ids: dto.assetIds });
      return nsfwFilter
        ? this.downloadRepository.downloadAssetIds(dto.assetIds, nsfwFilter)
        : this.downloadRepository.downloadAssetIds(dto.assetIds);
    }

    const albumIds = [...new Set([...(dto.albumId ? [dto.albumId] : []), ...(dto.albumIds ?? [])])];
    if (albumIds.length > 0) {
      await this.requireAccess({ auth, permission: Permission.AlbumDownload, ids: albumIds });
      const albumScope = {
        ...nsfwFilter,
        ...getLockedVisibilityOptions(auth),
        ...getOthersRulesQueryOptions(auth),
        ...(auth.sharedLink?.includeSubAlbums && {
          subAlbumsOf: auth.user.id,
          linkAlbumId: auth.sharedLink.albumId ?? undefined,
        }),
        // FL-2279: a member downloads the albums linked into a shared space too; a shared link what it was made to show
        withSpaceContent: !auth.sharedLink,
      };
      return this.downloadRepository.downloadAlbumIds(albumIds, albumScope);
    }

    if (dto.userId) {
      await this.requireAccess({ auth, permission: Permission.TimelineDownload, ids: [dto.userId] });
      const userScope = { ...nsfwFilter, ...getLockedVisibilityOptions(auth) };
      return Object.keys(userScope).length > 0
        ? this.downloadRepository.downloadUserId(dto.userId, userScope)
        : this.downloadRepository.downloadUserId(dto.userId);
    }

    throw new BadRequestException('assetIds, albumId, albumIds, or userId is required');
  }

  private async buildArchive(auth: AuthDto, request: DownloadArchiveDto): Promise<ReadStreamResponse> {
    validateArchiveExportFlags(auth, request);
    await this.requireAccess({ auth, permission: Permission.AssetDownload, ids: request.assetIds });

    const effectiveRequest = auth.sharedLink ? { ...request, edited: true } : request;
    const dto = await this.applyDownloadPreferences(auth, effectiveRequest);
    const format = dto.format ?? 'original';

    const rawAssets =
      dto.assetIds.length === 0 ? [] : await this.assetRepository.getForOriginals(dto.assetIds, dto.edited ?? false);
    const developCandidates = dto.edited ? rawAssets : rawAssets.filter((item) => item.ownerId !== auth.user.id);
    const developMasters = await this.loadPublishedDevelopMasters(auth, developCandidates);

    const assets = rawAssets.map((item) => {
      const masterPath = developMasters.get(item.id);
      return masterPath ? { ...item, editedPath: masterPath, asShown: true } : item;
    });

    const conversionSources = await this.loadConversionSources(assets, format);
    const conversions = this.resolveAssetConversions(assets, conversionSources, dto, format);

    const locationPolicy = getOriginalLocationPolicies({ auth, assets, purpose: 'download' });
    const blockedByLocationPolicy = assets.some(
      (asset) => !conversions.has(asset.id) && locationPolicy(asset) === OriginalLocationPolicy.Refuse,
    );
    if (blockedByLocationPolicy) {
      throw new ForbiddenException('Downloads are turned off while metadata is hidden');
    }

    const assetById = new Map(assets.map((asset) => [asset.id, asset]));
    const loadedAssetIds = assetById.keys().toArray();

    if (
      dto.includeLibraryMetadata &&
      assets.length > 0 &&
      (await this.downloadRepository.hasAdditionalOriginals(loadedAssetIds))
    ) {
      throw new BadRequestException('Portable library export cannot yet preserve photos with multiple originals');
    }

    const disposition = dto.archiveName
      ? `attachment; filename*=UTF-8''${encodeURIComponent(dto.archiveName)}.zip`
      : undefined;

    const sidecarPaths = dto.includeSidecar ? await this.loadSidecarPaths(loadedAssetIds) : new Map<string, string>();
    const generatedDetails = dto.includeSidecar
      ? await this.buildGeneratedDetails(
          auth,
          loadedAssetIds.filter((id) => !sidecarPaths.has(id)),
        )
      : new Map<string, AssetDetails>();

    const usedNames = new Map<string, number>();
    const manifestEntryNames = new Map<string, string>();
    const writtenArchiveNames = new Map<string, string>();

    if (dto.includeLibraryMetadata) {
      nextArchiveName(usedNames, LIBRARY_MANIFEST_FILENAME);
      for (const id of dto.assetIds) {
        const asset = assetById.get(id);
        if (asset) {
          manifestEntryNames.set(id, nextArchiveName(usedNames, resolveArchiveEntryName(asset, dto)));
        }
      }
    }

    const manifestPayload = dto.includeLibraryMetadata
      ? await this.downloadRepository.getLibraryManifest(
          auth,
          [...manifestEntryNames].map(([id, file]) => ({ id, file })),
          dto.bookmarkIds ?? [],
          dto.includeSources ?? false,
        )
      : undefined;

    const zip = this.storageRepository.createZipStream();
    const viewerId = lockedViewerOf(auth);

    try {
      for (const assetId of dto.assetIds) {
        const asset = assetById.get(assetId);
        if (!asset) {
          continue;
        }

        const conversion = conversions.get(assetId);
        const baseName = resolveArchiveEntryName(asset, dto);
        const entryName =
          manifestEntryNames.get(assetId) ??
          nextArchiveName(usedNames, conversion ? convertedFileName(baseName) : baseName);
        writtenArchiveNames.set(assetId, entryName);

        if (conversion) {
          const sourceRow = conversionSources.get(assetId)!;
          const shownEditedPath = shouldUseEditedAsset(asset, dto) ? asset.editedPath : null;
          zip.addFile(
            renderedDownloadStream(() =>
              renderDownloadFile(this.mediaRepository, {
                sources: conversionSourcesOf({ ...sourceRow, originalPath: asset.originalPath, shownEditedPath }),
                metadataSource: asset.originalPath,
                maxEdge: conversion.maxEdge,
                removeLocation: Boolean(auth.sharedLink && !auth.sharedLink.showExif),
                viewerId,
                asIs: shownEditedPath ?? asset.originalPath,
              }),
            ),
            entryName,
          );
        } else {
          const resolvedPath = await this.resolveFilePath(asset, dto);
          zip.addFile(await lockedArchiveInput(resolvedPath, viewerId), entryName);
        }

        const existingSidecar = sidecarPaths.get(assetId);
        const generated = generatedDetails.get(assetId);
        if (existingSidecar) {
          zip.addFile(
            await lockedArchiveInput(existingSidecar, viewerId),
            nextArchiveName(usedNames, `${entryName}.xmp`),
          );
        } else if (generated) {
          const includeOrientation = !shouldUseEditedAsset(asset, dto) && !conversion;
          const xmpText = assetDetailsXmp(generated, { orientation: includeOrientation });
          zip.addFile(Buffer.from(xmpText, 'utf8'), nextArchiveName(usedNames, `${entryName}.xmp`));
        }
      }

      if (!dto.edited && format === 'original' && assets.length > 0) {
        for await (const extraOriginal of this.downloadRepository.getAdditionalOriginals(loadedAssetIds)) {
          const resolvedPath = await this.resolveFilePath(extraOriginal, dto);
          zip.addFile(
            await lockedArchiveInput(resolvedPath, viewerId),
            nextArchiveName(usedNames, extraOriginal.originalFileName),
          );
        }

        if (!auth.sharedLink && !dto.includeLibraryMetadata) {
          const companions = await this.downloadRepository.getCompanionFiles(loadedAssetIds, auth.user.id);
          for (const companion of companions) {
            if (!(await this.storageRepository.checkFileExists(companion.path))) {
              this.logger.warn(`Companion file of ${companion.assetId} is missing: ${companion.path}`);
              continue;
            }
            const baseEntry = writtenArchiveNames.get(companion.assetId) ?? '';
            const companionEntry = companionFileName(baseEntry, companion.kind, companion.path);
            zip.addFile(await lockedArchiveInput(companion.path, viewerId), nextArchiveName(usedNames, companionEntry));
          }
        }
      }

      if (manifestPayload) {
        zip.addFile(Buffer.from(JSON.stringify(manifestPayload), 'utf8'), LIBRARY_MANIFEST_FILENAME);
      }
      void zip.finalize();

      return { stream: zip.stream, disposition };
    } catch (error) {
      zip.stream.destroy();
      throw error;
    }
  }

  private async loadConversionSources(
    assets: { id: string }[],
    format: string,
  ): Promise<Map<string, ConversionSourceRow>> {
    if (format === 'original' || assets.length === 0) {
      return new Map();
    }
    const rows = await this.downloadRepository.getConversionSources(assets.map((asset) => asset.id));
    return new Map(rows.map((row) => [row.id, row]));
  }

  private resolveAssetConversions(
    assets: ({ id: string } & ArchivePathCandidate)[],
    sources: Map<string, ConversionSourceRow>,
    dto: DownloadArchiveDto,
    format: ReturnType<typeof downloadFormatFor>,
  ): Map<string, { maxEdge: number | null }> {
    const conversions = new Map<string, { maxEdge: number | null }>();
    for (const asset of assets) {
      const source = sources.get(asset.id);
      const shownPath = shouldUseEditedAsset(asset, dto) && asset.editedPath ? asset.editedPath : asset.originalPath;
      const conversion = source && downloadConversionFor(source, shownPath, format);
      if (conversion) {
        conversions.set(asset.id, conversion);
      }
    }
    return conversions;
  }

  private async applyDownloadPreferences(auth: AuthDto, dto: DownloadArchiveDto): Promise<DownloadArchiveDto> {
    const requestedFormat = dto.includeLibraryMetadata ? 'original' : dto.format;
    if (auth.sharedLink || (dto.includeSidecar !== undefined && requestedFormat !== undefined)) {
      return { ...dto, format: downloadFormatFor(auth, requestedFormat) };
    }

    const userMetadata = (await this.userRepository.getMetadata(auth.user.id)) ?? [];
    const { download } = getPreferences(userMetadata);
    return {
      ...dto,
      includeSidecar: dto.includeSidecar ?? download.includeSidecar,
      format: downloadFormatFor(auth, requestedFormat, download.defaultFormat),
    };
  }

  private async loadPublishedDevelopMasters(
    auth: AuthDto,
    assets: { id: string; ownerId: string }[],
  ): Promise<Map<string, string>> {
    const isOwnerRequest = (ownerId: string) => !auth.sharedLink && ownerId === auth.user.id;
    const ownedIds: string[] = [];
    const sharedIds: string[] = [];

    for (const asset of assets) {
      if (isOwnerRequest(asset.ownerId)) {
        ownedIds.push(asset.id);
      } else {
        sharedIds.push(asset.id);
      }
    }

    const [ownedDevelops, sharedDevelops] = await Promise.all([
      ownedIds.length > 0 ? this.assetRepository.getCurrentDevelops(ownedIds) : [],
      sharedIds.length > 0 ? this.assetRepository.getSavedDevelops(sharedIds) : [],
    ]);

    const masters = new Map<string, string>();
    for (const develop of [...ownedDevelops, ...sharedDevelops]) {
      if (develop.masterPath && hasPublishedDevelopRendition(develop)) {
        masters.set(develop.assetId, develop.masterPath);
      }
    }
    return masters;
  }

  private async buildGeneratedDetails(auth: AuthDto, assetIds: string[]): Promise<Map<string, AssetDetails>> {
    const details = new Map<string, AssetDetails>();
    if (assetIds.length === 0 || (auth.sharedLink && !auth.sharedLink.showExif)) {
      return details;
    }

    const loaded = await this.assetRepository.getByIdsWithAllRelationsButStacks(assetIds, auth.user.id);
    for (const asset of loaded) {
      const mapped = mapAsset(asset, { auth });
      if (mapped.visibility === AssetVisibility.Hidden) {
        continue;
      }
      details.set(asset.id, {
        exifInfo: mapped.exifInfo,
        tags: mapped.tags,
        people: auth.sharedLink ? [] : mapped.people,
        localDateTime: mapped.localDateTime,
      });
    }
    return details;
  }

  private async loadSidecarPaths(assetIds: string[]): Promise<Map<string, string>> {
    const sidecars = new Map<string, string>();
    if (assetIds.length === 0) {
      return sidecars;
    }

    const records = await this.downloadRepository.getSidecars(assetIds);
    for (const { assetId, path } of records) {
      if (!sidecars.has(assetId) && (await this.storageRepository.checkFileExists(path))) {
        sidecars.set(assetId, path);
      }
    }
    return sidecars;
  }

  private async resolveFilePath(asset: ArchivePathCandidate, dto: DownloadArchiveDto): Promise<string> {
    const targetPath = shouldUseEditedAsset(asset, dto) && asset.editedPath ? asset.editedPath : asset.originalPath;
    try {
      return await this.storageRepository.realpath(targetPath);
    } catch {
      this.logger.warn('Unable to resolve realpath', { originalPath: asset.originalPath });
      return targetPath;
    }
  }

  private getNsfwFilter(auth: AuthDto) {
    return auth.hideNsfwAssets ? getHiddenContentQueryOptions(auth) : undefined;
  }
}
