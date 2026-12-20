import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { AssetMediaStatus } from 'src/dtos/asset-media-response.dto.js';
import { RequestHeader } from 'src/enum.js';
import { AuthenticatedRequest } from 'src/middleware/auth.guard.js';
import { DuplicateUploadRequest } from 'src/middleware/file-upload.interceptor.js';
import { AssetMediaService } from 'src/services/asset-media.service.js';
import { fromChecksum, fromMaybeArray } from 'src/utils/request.js';

@Injectable()
export class AssetUploadInterceptor implements NestInterceptor {
  constructor(private service: AssetMediaService) {}

  async intercept(context: ExecutionContext, next: CallHandler<any>) {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const checksumHeader = fromMaybeArray(request.headers[RequestHeader.Checksum]);

    const existing = await this.service.getUploadAssetIdByChecksum(request.user, checksumHeader);
    if (existing && checksumHeader) {
      (request as DuplicateUploadRequest).duplicateUpload = {
        checksum: checksumHeader,
        answer: { status: AssetMediaStatus.DUPLICATE, id: existing.id },
      };
      return next.handle();
    }

    if (checksumHeader) {
      await this.service.refuseDeletedByOwner(request.user, [fromChecksum(checksumHeader)]);
    }

    return next.handle();
  }
}
