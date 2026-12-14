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

/** Whether the archive holds the edited file rather than the original. */
const usesEditedFile = (asset: { editedPath?: string | null; asShown?: boolean }, dto: DownloadArchiveDto) =>
  (!!dto.edited || !!asset.asShown) && !!asset.editedPath;

type ConversionSourceRow = Awaited<ReturnType<DownloadRepository['getConversionSources']>>[number];

const archiveFileName = (
  asset: { originalFileName: string; editedPath?: string | null; asShown?: boolean },
  dto: DownloadArchiveDto,
) =>
  usesEditedFile(asset, dto) && asset.editedPath
    ? `${parse(asset.originalFileName).name}${parse(asset.editedPath).ext}`
    : asset.originalFileName;

@Injectable()
export class DownloadService extends BaseService {
  async getDownloadInfo(auth: AuthDto, dto: DownloadInfoDto): Promise<DownloadResponseDto> {
    let assets;
    const nsfwOptions = this.nsfwOptions(auth);

    if (dto.assetIds) {
      const assetIds = dto.assetIds;
      await this.requireAccess({ auth, permission: Permission.AssetDownload, ids: assetIds });
      assets = nsfwOptions
        ? this.downloadRepository.downloadAssetIds(assetIds, nsfwOptions)
        : this.downloadRepository.downloadAssetIds(assetIds);
    } else if (dto.albumId) {
      const albumId = dto.albumId;
      await this.requireAccess({ auth, permission: Permission.AlbumDownload, ids: [albumId] });
      // The archive holds what the album shows this viewer: their own Locked members only when elevated,
      // and never another member's item that matches its owner's Locked rules (FL-446).
      const albumOptions = {
        ...nsfwOptions,
        ...getLockedVisibilityOptions(auth),
        ...getOthersRulesQueryOptions(auth),
        ...(auth.sharedLink?.includeSubAlbums && { subAlbumsOf: auth.user.id }),
      };
      assets = this.downloadRepository.downloadAlbumId(albumId, albumOptions);
    } else if (dto.userId) {
      const userId = dto.userId;
      await this.requireAccess({ auth, permission: Permission.TimelineDownload, ids: [userId] });
      // the caller's own library: their Locked media only once they have unlocked it (FL-34)
      const userOptions = { ...nsfwOptions, ...getLockedVisibilityOptions(auth) };
      assets =
        Object.keys(userOptions).length > 0
          ? this.downloadRepository.downloadUserId(userId, userOptions)
          : this.downloadRepository.downloadUserId(userId);
    } else {
      throw new BadRequestException('assetIds, albumId, or userId is required');
    }

    const targetSize = dto.archiveSize || DecimalSize.GB * 4;
    const metadata = await this.userRepository.getMetadata(auth.user.id);
    const preferences = getPreferences(metadata);
    // FL-826: sizes are those of the files the chosen format downloads (estimates for converted photos)
    const format = downloadFormatFor(auth, dto.format, preferences.download.defaultFormat);
    const motionIds = new Set<string>();
    const archives: DownloadArchiveInfo[] = [];
    let archive: DownloadArchiveInfo | undefined;

    const addToArchive = (item: Parameters<typeof estimateDownloadSize>[0] & { id: string }) => {
      if (!archive || archive.size > targetSize) {
        archive = { size: 0, assetIds: [] };
        archives.push(archive);
      }
      archive.assetIds.push(item.id);
      archive.size += estimateDownloadSize(item, format);
    };

    for await (const asset of assets) {
      // motion part of live photos
      if (asset.livePhotoVideoId) {
        motionIds.add(asset.livePhotoVideoId);
      }

      addToArchive(asset);
    }

    if (motionIds.size > 0) {
      const motionAssets = nsfwOptions
        ? this.downloadRepository.downloadMotionAssetIds([...motionIds], nsfwOptions)
        : this.downloadRepository.downloadMotionAssetIds([...motionIds]);
      for await (const motionAsset of motionAssets) {
        if (StorageCore.isAndroidMotionPath(motionAsset.originalPath) && !preferences.download.includeEmbeddedVideos) {
          continue;
        }

        addToArchive(motionAsset);
      }
    }

    let totalSize = 0;
    for (const archive of archives) {
      totalSize += archive.size;
    }

    return { totalSize, archives };
  }

  async downloadArchive(
    auth: AuthDto,
    request: DownloadArchiveDto,
    visitor?: SharedLinkVisitor,
  ): Promise<ReadStreamResponse> {
    const archive = await this.buildArchive(auth, request);
    // FL-915: an archive made through a shared link is one download of that link; not waited for
    void this.recordSharedLinkActivity(auth, 'download', visitor);
    return archive;
  }

  private async buildArchive(auth: AuthDto, request: DownloadArchiveDto): Promise<ReadStreamResponse> {
    if (request.includeLibraryMetadata && (auth.sharedLink || auth.apiKey || auth.system)) {
      throw new ForbiddenException('Private library export requires a signed-in account');
    }
    if (
      (request.includeLibraryMetadata && request.edited) ||
      (!request.includeLibraryMetadata && (request.includeSources || request.bookmarkIds?.length))
    ) {
      throw new BadRequestException('Portable library exports require a manifest and original files');
    }
    await this.requireAccess({ auth, permission: Permission.AssetDownload, ids: request.assetIds });
    // A shared link's visitor is always given what the owner published, never the owner's working copy:
    // the same rule as a single original download (`AssetMediaService.downloadOriginal`)
    if (auth.sharedLink) {
      request = { ...request, edited: true };
    }

    const dto = await this.withDownloadPreferences(auth, request);
    const format = dto.format ?? 'original';
    const found =
      dto.assetIds.length === 0 ? [] : await this.assetRepository.getForOriginals(dto.assetIds, dto.edited ?? false);
    // FL-2099: what someone else shared is given as its saved version whatever is asked: the original is the owner's
    const developed = await this.getShownDevelopMasters(
      auth,
      dto.edited ? found : found.filter(({ ownerId }) => ownerId !== auth.user.id),
    );
    const assets = found.map((asset) => {
      const editedPath = developed.get(asset.id);
      return editedPath ? { ...asset, editedPath, asShown: true } : asset;
    });
    // FL-826: which photos go as a JPEG or web-size JPEG instead of their file, and what each renders from
    const sources =
      format === 'original' || assets.length === 0
        ? new Map<string, ConversionSourceRow>()
        : new Map(
            (await this.downloadRepository.getConversionSources(assets.map(({ id }) => id))).map((row) => [
              row.id,
              row,
            ]),
          );
    const conversions = new Map<string, { maxEdge: number | null }>();
    for (const asset of assets) {
      const source = sources.get(asset.id);
      const shownPath = usesEditedFile(asset, dto) && asset.editedPath ? asset.editedPath : asset.originalPath;
      const conversion = source && downloadConversionFor(source, shownPath, format);
      if (conversion) {
        conversions.set(asset.id, conversion);
      }
    }
    // FL-54: the archive holds each file's bytes, embedded location included, so apply the same policy
    // as a single original download before anything is streamed. A converted photo is a new file whose
    // metadata is copied in, without location for a link that hides metadata.
    const policyFor = getOriginalLocationPolicies({ auth, assets, purpose: 'download' });
    if (assets.some((asset) => !conversions.has(asset.id) && policyFor(asset) === OriginalLocationPolicy.Refuse)) {
      throw new ForbiddenException('Downloads are turned off while metadata is hidden');
    }

    const assetMap = new Map(assets.map((asset) => [asset.id, asset]));
    // shortcut: portable v1 cannot retain additional-original relationships; lift after versioned export/restore supports them.
    if (
      dto.includeLibraryMetadata &&
      assets.length > 0 &&
      (await this.downloadRepository.hasAdditionalOriginals(assetMap.keys().toArray()))
    ) {
      throw new BadRequestException('Portable library export cannot yet preserve photos with multiple originals');
    }
    const disposition = dto.archiveName && `attachment; filename*=UTF-8''${encodeURIComponent(dto.archiveName)}.zip`;

    const sidecars = dto.includeSidecar ? await this.getSidecarPaths(assets.map(({ id }) => id)) : new Map();
    const details = dto.includeSidecar
      ? await this.getGeneratedDetails(
          auth,
          assets.filter(({ id }) => !sidecars.has(id)).map(({ id }) => id),
        )
      : new Map<string, AssetDetails>();
    const paths = new Map<string, number>();
    const manifestNames = new Map<string, string>();
    const archiveNames = new Map<string, string>();
    if (dto.includeLibraryMetadata) {
      nextArchiveName(paths, 'frameleaf-library.json');
      for (const id of dto.assetIds) {
        const asset = assetMap.get(id);
        if (asset) manifestNames.set(id, nextArchiveName(paths, archiveFileName(asset, dto)));
      }
    }
    const manifest = dto.includeLibraryMetadata
      ? await this.downloadRepository.getLibraryManifest(
          auth,
          [...manifestNames].map(([id, file]) => ({ id, file })),
          dto.bookmarkIds ?? [],
          dto.includeSources ?? false,
        )
      : undefined;
    const zip = this.storageRepository.createZipStream();

    try {
      for (const assetId of dto.assetIds) {
        const asset = assetMap.get(assetId);
        if (!asset) {
          continue;
        }

        const conversion = conversions.get(assetId);
        const name =
          manifestNames.get(assetId) ??
          nextArchiveName(
            paths,
            conversion ? convertedFileName(archiveFileName(asset, dto)) : archiveFileName(asset, dto),
          );
        archiveNames.set(assetId, name);
        if (conversion) {
          const source = sources.get(assetId)!;
          const shownEditedPath = usesEditedFile(asset, dto) ? asset.editedPath : null;
          zip.addFile(
            renderedDownloadStream(() =>
              renderDownloadFile(this.mediaRepository, {
                sources: conversionSourcesOf({ ...source, originalPath: asset.originalPath, shownEditedPath }),
                metadataSource: asset.originalPath,
                maxEdge: conversion.maxEdge,
                removeLocation: !!auth.sharedLink && !auth.sharedLink.showExif,
                viewerId: lockedViewerOf(auth),
              }),
            ),
            name,
          );
        } else {
          // FL-721 (spec §8.1): an encrypted file goes in decrypted, as a stream for this viewer
          zip.addFile(await lockedArchiveInput(await this.resolveArchivePath(asset, dto), lockedViewerOf(auth)), name);
        }

        // ACCOUNT-P5: "IMG_1.HEIC.xmp" beside "IMG_1.HEIC", so a RAW and a JPEG of one shot never share one
        const sidecar = sidecars.get(assetId);
        const generated = details.get(assetId);
        if (sidecar) {
          zip.addFile(await lockedArchiveInput(sidecar, lockedViewerOf(auth)), nextArchiveName(paths, `${name}.xmp`));
        } else if (generated) {
          // FL-423: a photo without a sidecar gets one made from what this person's asset response shows
          // a converted photo is already upright, like an edited file
          const xmp = assetDetailsXmp(generated, { orientation: !usesEditedFile(asset, dto) && !conversion });
          zip.addFile(Buffer.from(xmp, 'utf8'), nextArchiveName(paths, `${name}.xmp`));
        }
      }

      // additional originals are originals: a JPEG or web-size download leaves them out
      if (!dto.edited && format === 'original' && assets.length > 0) {
        for await (const original of this.downloadRepository.getAdditionalOriginals(assetMap.keys().toArray())) {
          zip.addFile(
            await lockedArchiveInput(await this.resolveArchivePath(original, dto), lockedViewerOf(auth)),
            nextArchiveName(paths, original.originalFileName),
          );
        }
        // FL-1036: an iPhone photo's edit history and unedited original, for its owner only
        // (a portable library export holds only what its manifest lists)
        if (!auth.sharedLink && !dto.includeLibraryMetadata) {
          const ids = assetMap.keys().toArray();
          for (const companion of await this.downloadRepository.getCompanionFiles(ids, auth.user.id)) {
            // one missing from disk never costs the person the photos
            if (!(await this.storageRepository.checkFileExists(companion.path))) {
              this.logger.warn(`Companion file of ${companion.assetId} is missing: ${companion.path}`);
              continue;
            }
            const name = companionFileName(archiveNames.get(companion.assetId) ?? '', companion.kind, companion.path);
            zip.addFile(await lockedArchiveInput(companion.path, lockedViewerOf(auth)), nextArchiveName(paths, name));
          }
        }
      }

      if (manifest) zip.addFile(Buffer.from(JSON.stringify(manifest), 'utf8'), 'frameleaf-library.json');
      void zip.finalize();

      return { stream: zip.stream, disposition };
    } catch (error) {
      zip.stream.destroy();
      throw error;
    }
  }

  /**
   * ACCOUNT-P5: whether an archive puts a details file beside each photo follows the account's
   * `download.includeSidecar` preference when the request leaves it out. A shared-link visitor's
   * download never follows the link owner's: it holds no details files unless the request asks.
   * Which version of each item it holds is the request's `edited` (as shown), never a preference.
   */
  private async withDownloadPreferences(auth: AuthDto, dto: DownloadArchiveDto): Promise<DownloadArchiveDto> {
    // FL-826: the format follows the request, then the account's download.defaultFormat; a portable
    // library export is always originals, and a link limited to web size always web
    const requested = dto.includeLibraryMetadata ? 'original' : dto.format;
    if (auth.sharedLink || (dto.includeSidecar !== undefined && requested !== undefined)) {
      return { ...dto, format: downloadFormatFor(auth, requested) };
    }
    const { download } = getPreferences((await this.userRepository.getMetadata(auth.user.id)) ?? []);
    return {
      ...dto,
      includeSidecar: dto.includeSidecar ?? download.includeSidecar,
      format: downloadFormatFor(auth, requested, download.defaultFormat),
    };
  }

  /**
   * The rendered master of the develop version of each asset the requester is shown, so what an archive of them as
   * shown holds: the owner's working version for the owner, the saved one for everyone else (FL-2099).
   */
  private async getShownDevelopMasters(
    auth: AuthDto,
    assets: { id: string; ownerId: string }[],
  ): Promise<Map<string, string>> {
    const masters = new Map<string, string>();
    const isOwn = ({ ownerId }: { ownerId: string }) => !auth.sharedLink && ownerId === auth.user.id;
    const owned = assets.filter((asset) => isOwn(asset)).map(({ id }) => id);
    const shared = assets.filter((asset) => !isOwn(asset)).map(({ id }) => id);
    for (const current of [
      ...(owned.length > 0 ? await this.assetRepository.getCurrentDevelops(owned) : []),
      ...(shared.length > 0 ? await this.assetRepository.getSavedDevelops(shared) : []),
    ]) {
      if (current.masterPath && hasPublishedDevelopRendition(current)) {
        masters.set(current.assetId, current.masterPath);
      }
    }
    return masters;
  }

  /**
   * FL-423: what a details file says about each photo that has no sidecar, read exactly as this person's
   * asset response shows it (their own names for the people in it, a shared link's response without
   * people). A link that hides metadata gets none; its downloads are refused before this anyway. The
   * motion part of a Live Photo gets none either: the photo beside it carries the details.
   */
  private async getGeneratedDetails(auth: AuthDto, assetIds: string[]): Promise<Map<string, AssetDetails>> {
    const details = new Map<string, AssetDetails>();
    if (assetIds.length === 0 || (auth.sharedLink && !auth.sharedLink.showExif)) {
      return details;
    }
    for (const asset of await this.assetRepository.getByIdsWithAllRelationsButStacks(assetIds, auth.user.id)) {
      const response = mapAsset(asset, { auth });
      if (response.visibility === AssetVisibility.Hidden) {
        continue;
      }
      details.set(asset.id, {
        exifInfo: response.exifInfo,
        tags: response.tags,
        people: auth.sharedLink ? [] : response.people,
        localDateTime: response.localDateTime,
      });
    }
    return details;
  }

  /** The details file on disk for each asset that has one; a missing file is left out, not an error. */
  private async getSidecarPaths(assetIds: string[]): Promise<Map<string, string>> {
    const sidecars = new Map<string, string>();
    if (assetIds.length === 0) {
      return sidecars;
    }
    for (const { assetId, path } of await this.downloadRepository.getSidecars(assetIds)) {
      if (!sidecars.has(assetId) && (await this.storageRepository.checkFileExists(path))) {
        sidecars.set(assetId, path);
      }
    }
    return sidecars;
  }

  private async resolveArchivePath(
    asset: { originalPath: string; editedPath?: string | null; asShown?: boolean },
    dto: DownloadArchiveDto,
  ) {
    const { originalPath, editedPath } = asset;
    let realpath = usesEditedFile(asset, dto) && editedPath ? editedPath : originalPath;

    try {
      realpath = await this.storageRepository.realpath(realpath);
    } catch {
      this.logger.warn('Unable to resolve realpath', { originalPath });
    }

    return realpath;
  }

  private nsfwOptions(auth: AuthDto) {
    return auth.hideNsfwAssets ? getHiddenContentQueryOptions(auth) : undefined;
  }
}
