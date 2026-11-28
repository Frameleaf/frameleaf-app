import {
  BadRequestException,
  CallHandler,
  ExecutionContext,
  HttpException,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { PATH_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { transformException } from '@nestjs/platform-express/multer/multer/multer.utils';
import { NextFunction, Request, RequestHandler } from 'express';
import multer from 'multer';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { pipeline } from 'node:stream';
import { Observable, catchError } from 'rxjs';
import type { FrameleafFile, UploadFile, UploadFiles } from 'src/types.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { UploadFieldName } from 'src/dtos/asset-media.dto.js';
import { RouteKey, StorageFolder } from 'src/enum.js';
import { AuthRequest } from 'src/middleware/auth.guard.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DiskUsage, StorageRepository } from 'src/repositories/storage.repository.js';
import { AssetMediaService } from 'src/services/asset-media.service.js';
import { asUploadRequest, mapToUploadFile } from 'src/utils/asset.util.js';

/** Uploaded files a route handler took: from then on, the service it passes them to removes what it does not keep. */
const takenFiles = new WeakSet<object>();

export function takeUploadedFiles(...files: (Express.Multer.File | undefined)[]) {
  for (const file of files) {
    if (file) {
      takenFiles.add(file);
    }
  }
}

export function getFile(files: UploadFiles, property: 'assetData' | 'sidecarData') {
  const file = files[property]?.[0];
  return file ? mapToUploadFile(file) : file;
}

export function getFiles(files: UploadFiles) {
  takeUploadedFiles(...Object.values(files).flat());
  return {
    file: getFile(files, 'assetData') as UploadFile,
    sidecarFile: getFile(files, 'sidecarData'),
  };
}

type UploadMulterFile = Express.Multer.File & { uuid: string };

interface Callback<T> {
  (error: Error): void;
  (error: null, result: T): void;
}

const insufficientStorage = () => new HttpException('Insufficient upload storage', 507);

const asUploadError = (error: NodeJS.ErrnoException) =>
  error.code === 'ENOSPC' || error.code === 'EDQUOT' ? insufficientStorage() : error;

@Injectable()
export class FileUploadInterceptor implements NestInterceptor {
  private handlers: {
    userProfile: RequestHandler;
    assetUpload: RequestHandler;
  };

  constructor(
    private reflect: Reflector,
    private assetService: AssetMediaService,
    private storageRepository: StorageRepository,
    private logger: LoggingRepository,
  ) {
    this.logger.setContext(FileUploadInterceptor.name);

    const instance = multer({
      fileFilter: this.fileFilter.bind(this),
      storage: {
        _handleFile: this.handleFile.bind(this),
        _removeFile: this.removeFile.bind(this),
      },
    });

    this.handlers = {
      userProfile: instance.single(UploadFieldName.PROFILE_DATA),
      assetUpload: instance.fields([
        { name: UploadFieldName.ASSET_DATA, maxCount: 1 },
        { name: UploadFieldName.SIDECAR_DATA, maxCount: 1 },
      ]),
    };
  }

  async intercept(context: ExecutionContext, next: CallHandler<any>): Promise<Observable<any>> {
    const context_ = context.switchToHttp();
    const route = this.reflect.get<string>(PATH_METADATA, context.getClass());

    const handler: RequestHandler | null = this.getHandler(route as RouteKey);
    if (handler) {
      if ((route as RouteKey) === RouteKey.Asset) {
        await this.requireFreeSpace(context_.getRequest());
      }
      await new Promise<void>((resolve, reject) => {
        const next: NextFunction = (error) => (error ? reject(transformException(asUploadError(error))) : resolve());
        const maybePromise = handler(context_.getRequest(), context_.getResponse(), next);
        Promise.resolve(maybePromise).catch((error) => reject(error));
      });
    } else {
      this.logger.warn(`Skipping invalid file upload route: ${route}`);
    }

    // the request is checked after its files are stored: those of a refused one are removed
    return next.handle().pipe(
      catchError(async (error) => {
        await this.discardUntakenFiles(context_.getRequest());
        throw error;
      }),
    );
  }

  /** Refuses an upload the drive has no room for before its bytes are read, as a resumable upload is. */
  private async requireFreeSpace(request: Request) {
    const length = Number(request.headers['content-length']);
    if (!length) {
      return;
    }
    let usage: DiskUsage;
    try {
      usage = await this.storageRepository.checkDiskUsage(StorageCore.getBaseFolder(StorageFolder.Upload));
    } catch (error) {
      this.logger.debug(`Unable to read the free space for an upload: ${error}`);
      return;
    }
    // a mount that does not report its size reports zeros
    if (usage.total > 0 && length > usage.available) {
      throw insufficientStorage();
    }
  }

  private async discardUntakenFiles(request: Request) {
    const files = [request.file, ...Object.values(request.files ?? {}).flat()];
    for (const file of files) {
      if (file && !takenFiles.has(file)) {
        await this.discard(file.path);
      }
    }
  }

  private async discard(path: string) {
    try {
      await this.storageRepository.unlinkIfExists(path);
    } catch (error) {
      this.logger.warn(`Unable to remove ${path}, left by an upload that failed: ${error}`);
    }
  }

  private fileFilter(request: AuthRequest, file: Express.Multer.File, callback: multer.FileFilterCallback) {
    try {
      callback(null, this.assetService.canUploadFile(asUploadRequest(request, file)));
    } catch (error: any) {
      callback(error);
    }
  }

  private handleFile(request: AuthRequest, file: Express.Multer.File, callback: Callback<Partial<FrameleafFile>>) {
    request.on('error', (error) => {
      if ('code' in error && error.code === 'ECONNRESET') {
        this.logger.debug('Upload was cancelled');
      } else {
        this.logger.error(`Upload failed with: ${error}`);
      }
      this.assetService.onUploadError(request, file).catch(this.logger.error);
    });

    try {
      (file as UploadMulterFile).uuid = randomUUID();

      const uploadRequest = asUploadRequest(request, file);

      const path = join(
        this.assetService.getUploadFolder(uploadRequest),
        this.assetService.getUploadFilename(uploadRequest),
      );

      // opened now, with the folder `getUploadFolder` just made; made again if a tidy removed it meanwhile
      const writeStream = this.storageRepository.createWriteStreamInFolder(path);
      // SHA-256 over SHA-1 (CWE-327, SHAttered):
      // - The persisted digest is 32 bytes; the column is `bytea` so length is
      //   variable and pre-existing 20-byte SHA-1 rows are unaffected.
      // - Deduplication keys on `(checksum, fileSizeInByte)`. Mixed-algorithm
      //   rows never collide (different byte content), so a re-upload of an
      //   existing SHA-1 asset by the same user simply becomes a separate
      //   master rather than linking — the conservative outcome — until the
      //   nightly checksum check verifies that asset's file and moves it to
      //   SHA-256 (IntegrityService), after which the re-upload links.
      // - The corresponding `checksumAlgorithm` column is set to
      //   `ChecksumAlgorithm.sha256File` by the upload service so consumers
      //   can disambiguate by length AND by algorithm tag.
      // - Clients that send a precomputed checksum via the
      //   `x-immich-checksum` header may still send SHA-1 (legacy detection)
      //   OR SHA-256 (new path); `fromChecksum` (utils/request.ts) decodes
      //   based on the encoded string length.
      const hash = file.fieldname === UploadFieldName.ASSET_DATA ? createHash('sha256') : null;
      // Frameleaf's apps send SHA-256, but upstream Immich clients pre-check
      // for duplicates with SHA-1 (`bulk-upload-check`), which never matches
      // the SHA-256 this fork persists, so every file would be re-uploaded only
      // to be rejected at the unique constraint. Hash both while the bytes are
      // already streaming; the SHA-1 is recorded alongside the asset so the
      // pre-check can translate.
      const legacyHash = hash ? createHash('sha1') : null;

      let size = 0;

      file.stream.on('data', (chunk) => {
        hash?.update(chunk);
        legacyHash?.update(chunk);
        size += chunk.length;
      });

      // multer removes only files it was told are stored, so one that failed is removed here
      pipeline(file.stream, writeStream, (error) => {
        if (error) {
          hash?.destroy();
          legacyHash?.destroy();
          return void this.discard(path).then(() => callback(error));
        }
        if (size === 0) {
          return void this.discard(path).then(() => callback(new BadRequestException('File is empty')));
        }
        callback(null, {
          path,
          size,
          checksum: hash?.digest(),
          legacyChecksum: legacyHash?.digest(),
        });
      });
    } catch (error: any) {
      callback(error);
    }
  }

  private removeFile(_request: AuthRequest, file: Express.Multer.File, callback: (error: Error | null) => void) {
    this.storageRepository
      .unlink(file.path)
      .then(() => callback(null))
      .catch(callback);
  }

  private getHandler(route: RouteKey) {
    switch (route) {
      case RouteKey.Asset: {
        return this.handlers.assetUpload;
      }

      case RouteKey.User: {
        return this.handlers.userProfile;
      }

      default: {
        return null;
      }
    }
  }
}
