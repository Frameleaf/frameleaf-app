import { BadRequestException, Injectable } from '@nestjs/common';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { AssetFileResponseDto, AssetFileSearchDto, mapAssetFile } from 'src/dtos/asset-file.dto.js';
import { AssetFileType, CacheControl, JobName, Permission } from 'src/enum.js';
import { BaseService } from 'src/services/base.service.js';
import { FileDownloadResponse, getFileNameWithoutExtension, getFilenameExtension } from 'src/utils/file.js';
import { mimeTypes } from 'src/utils/mime-types.js';
import { findOrFail } from 'src/utils/misc.js';

const buildDerivativeDownload = (filePath: string): FileDownloadResponse => {
  const fileName = `${getFileNameWithoutExtension(filePath)}${getFilenameExtension(filePath)}`;
  return new FileDownloadResponse({
    path: filePath,
    fileName,
    contentType: mimeTypes.lookup(filePath),
    cacheControl: CacheControl.PrivateWithCache,
  });
};

@Injectable()
export class AssetFileService extends BaseService {
  async search(auth: AuthDto, dto: AssetFileSearchDto): Promise<AssetFileResponseDto[]> {
    await this.requireAccess({ auth, permission: Permission.AssetRead, ids: [dto.assetId] });
    const records = await this.assetFileRepository.search(dto);
    return records.map((record) => mapAssetFile(record));
  }

  async get(auth: AuthDto, id: string): Promise<AssetFileResponseDto> {
    const record = await this.authorizeAndLoad(auth, Permission.AssetFileRead, id);
    return mapAssetFile(record);
  }

  async download(auth: AuthDto, id: string): Promise<FileDownloadResponse> {
    const record = await this.authorizeAndLoad(auth, Permission.AssetFileDownload, id);
    return buildDerivativeDownload(record.path);
  }

  async delete(auth: AuthDto, id: string): Promise<void> {
    const record = await this.authorizeAndLoad(auth, Permission.AssetFileDelete, id);
    if (record.type === AssetFileType.Sidecar) {
      throw new BadRequestException('Sidecar files cannot be deleted');
    }

    await this.assetFileRepository.delete(id);
    await this.jobRepository.queue({ name: JobName.FileDelete, data: { files: [record.path] } });
  }

  private async authorizeAndLoad(auth: AuthDto, permission: Permission, id: string) {
    await this.requireAccess({ auth, permission, ids: [id] });
    return findOrFail(() => this.assetFileRepository.get(id), 'Asset file');
  }
}
