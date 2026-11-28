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
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();

    const checksum = fromMaybeArray(req.headers[RequestHeader.Checksum]);
    const response = await this.service.getUploadAssetIdByChecksum(req.user, checksum);
    if (response && checksum) {
      // FL-1852: answered when the form has said where the upload goes, before the file's bytes whenever it can be
      (req as DuplicateUploadRequest).duplicateUpload = {
        checksum,
        answer: { status: AssetMediaStatus.DUPLICATE, id: response.id },
      };
      return next.handle();
    }
    // FL-813: an item the account deleted and asked not to have uploaded again is refused before its bytes are read
    if (checksum) {
      await this.service.refuseDeletedByOwner(req.user, [fromChecksum(checksum)]);
    }

    return next.handle();
  }
}
