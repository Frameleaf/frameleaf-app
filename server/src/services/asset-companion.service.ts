import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { AssetCompanionFileResponseDto } from 'src/dtos/asset-companion.dto.js';
import { CacheControl, Permission } from 'src/enum.js';
import { BaseService } from 'src/services/base.service.js';
import { companionFileName, keepAdjustmentCompanion } from 'src/utils/asset-companion.js';
import { FileDownloadResponse, lockedViewerOf } from 'src/utils/file.js';
import { isLockedRow } from 'src/utils/locked.js';
import { mimeTypes } from 'src/utils/mime-types.js';

/**
 * FL-1036: an iPhone photo's Photos adjustment data and unedited original. They are its owner's alone: a
 * partner, an album member and a shared link all get 404, as for an asset they cannot see.
 */
@Injectable()
export class AssetCompanionService extends BaseService {
  async getAll(auth: AuthDto, id: string): Promise<AssetCompanionFileResponseDto[]> {
    const files = await this.owned(auth, id);
    return files.map((file) => ({
      kind: file.kind,
      fileName: companionFileName(file.originalFileName, file.kind, file.path),
      size: Number(file.size),
      checksum: file.checksum.toString('base64'),
      createdAt: new Date(file.createdAt).toISOString(),
    }));
  }

  async download(auth: AuthDto, id: string, kind: string): Promise<FileDownloadResponse> {
    const file = (await this.owned(auth, id)).find((companion) => companion.kind === kind);
    if (!file) {
      throw new NotFoundException('Companion file not found');
    }
    return new FileDownloadResponse({
      path: file.path,
      fileName: companionFileName(file.originalFileName, file.kind, file.path),
      contentType: kind === 'ios-adjustment' ? 'application/xml' : mimeTypes.lookup(file.path),
      cacheControl: CacheControl.PrivateWithCache,
      // a Locked photo's companions are sealed with it, and `sendFile` decrypts them for the owner
      viewerId: lockedViewerOf(auth),
    });
  }

  /**
   * FL-2188: the AAE a folder upload found beside a photo, kept as its `ios-adjustment` companion. A Locked photo's
   * companions are sealed with it, so a plain one is never added to it.
   */
  async attachAdjustment(auth: AuthDto, id: string, data: Buffer): Promise<void> {
    await this.owned(auth, id);
    if (data.length === 0) {
      throw new BadRequestException('The adjustment data is empty');
    }
    const asset = await this.assetRepository.getById(id);
    if (!asset || isLockedRow(asset)) {
      throw new BadRequestException('A Locked asset keeps no adjustment data');
    }
    await keepAdjustmentCompanion(
      { storage: this.storageRepository, asset: this.assetRepository },
      auth.user.id,
      id,
      data,
    );
  }

  private async owned(auth: AuthDto, id: string) {
    // AssetUpdate access is owner access: never a partner's, an album member's or a shared link's
    const owner = auth.sharedLink
      ? new Set<string>()
      : await this.checkAccess({ auth, permission: Permission.AssetUpdate, ids: [id] });
    if (!owner.has(id)) {
      throw new NotFoundException('Asset not found');
    }
    return this.downloadRepository.getCompanionFiles([id], auth.user.id);
  }
}
