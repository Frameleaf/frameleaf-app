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
import { NextFunction, Request, RequestHandler, Response } from 'express';
import multer from 'multer';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { pipeline } from 'node:stream';
import { Observable, catchError, of } from 'rxjs';
import type { FrameleafFile, UploadFile, UploadFiles } from 'src/types.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { AssetMediaResponseDto } from 'src/dtos/asset-media-response.dto.js';
import { UploadFieldName } from 'src/dtos/asset-media.dto.js';
import { AssetVisibility, RouteKey, StorageFolder } from 'src/enum.js';
import { AuthRequest } from 'src/middleware/auth.guard.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DiskUsage, StorageRepository } from 'src/repositories/storage.repository.js';
import { AssetMediaService } from 'src/services/asset-media.service.js';
import { asUploadRequest, mapToUploadFile } from 'src/utils/asset.util.js';

export interface DuplicateUploadRequest extends AuthRequest {
  duplicateUpload?: {
    checksum: string;
    answer: AssetMediaResponseDto;
    settle?: (error?: unknown) => void;
    head?: Buffer[];
  };
}

type TaggedMulterFile = Express.Multer.File & { uuid: string };

interface StorageCallback<T> {
  (error: Error): void;
  (error: null, result: T): void;
}

const MAX_FORM_PREFIX_BYTES = 1024 * 1024;
const BOUNDARY_HEADER_PATTERN = /boundary=(?:"([^"]+)"|([^;\s]+))/i;
const STORAGE_FULL_CODES = new Set(['ENOSPC', 'EDQUOT']);
const claimedFiles = new WeakSet<object>();

export function takeUploadedFiles(...files: (Express.Multer.File | undefined)[]): void {
  for (const file of files) {
    if (file) {
      claimedFiles.add(file);
    }
  }
}

export function getFile(files: UploadFiles, property: 'assetData' | 'sidecarData'): UploadFile | undefined {
  const entry = files[property]?.[0];
  return entry ? mapToUploadFile(entry) : entry;
}

export function getFiles(files: UploadFiles): { file: UploadFile; sidecarFile: UploadFile | undefined } {
  takeUploadedFiles(...Object.values(files).flat());
  return {
    file: getFile(files, 'assetData') as UploadFile,
    sidecarFile: getFile(files, 'sidecarData'),
  };
}

const createInsufficientStorageException = () => new HttpException('Insufficient upload storage', 507);

const normalizeUploadError = (error: NodeJS.ErrnoException) =>
  error.code && STORAGE_FULL_CODES.has(error.code) ? createInsufficientStorageException() : error;

const hasNoTrailingFields = (request: Request, prefix: Buffer, fileSize: number): boolean => {
  const contentLength = Number(request.headers['content-length']);
  const boundaryMatch = BOUNDARY_HEADER_PATTERN.exec(request.headers['content-type'] ?? '');
  if (!contentLength || !boundaryMatch) {
    return false;
  }

  const boundaryMarker = `--${boundaryMatch[1] ?? boundaryMatch[2]}`;
  const closingOverhead = `\r\n${boundaryMarker}--\r\n`.length;
  let cursor = prefix.indexOf(boundaryMarker);

  while (cursor !== -1) {
    const headerEnd = prefix.indexOf('\r\n\r\n', cursor);
    if (headerEnd === -1) {
      return false;
    }

    const partHeaders = prefix.subarray(cursor, headerEnd).toString();
    if (partHeaders.includes(`name="${UploadFieldName.ASSET_DATA}"`)) {
      const trailingBytes = contentLength - (headerEnd + 4) - fileSize;
      return trailingBytes > 0 && trailingBytes <= closingOverhead;
    }

    cursor = prefix.indexOf(boundaryMarker, headerEnd);
  }

  return false;
};

@Injectable()
export class FileUploadInterceptor implements NestInterceptor {
  private readonly handlers: {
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

    const uploader = multer({
      fileFilter: (req, file, cb) => this.filterIncomingFile(req as AuthRequest, file, cb),
      storage: {
        _handleFile: (req, file, cb) => this.streamIncomingFile(req as AuthRequest, file, cb),
        _removeFile: (req, file, cb) => this.removeIncomingFile(req as AuthRequest, file, cb),
      },
    });

    this.handlers = {
      userProfile: uploader.single(UploadFieldName.PROFILE_DATA),
      assetUpload: uploader.fields([
        { name: UploadFieldName.ASSET_DATA, maxCount: 1 },
        { name: UploadFieldName.SIDECAR_DATA, maxCount: 1 },
      ]),
    };
  }

  async intercept(context: ExecutionContext, next: CallHandler<any>): Promise<Observable<any>> {
    const http = context.switchToHttp();
    const request = http.getRequest<DuplicateUploadRequest>();
    const response = http.getResponse<Response>();
    const route = this.reflect.get<string>(PATH_METADATA, context.getClass()) as RouteKey;
    const handler = this.resolveRouteHandler(route);

    if (handler) {
      const duplicate = request.duplicateUpload;
      if (route === RouteKey.Asset && !duplicate) {
        await this.ensureUploadDiskSpace(request);
      }

      const settledAsDuplicate = await this.executeMulterHandler(handler, request, response, duplicate);
      if (duplicate && settledAsDuplicate) {
        response.status(200);
        return of(duplicate.answer);
      }
    } else {
      this.logger.warn(`Skipping invalid file upload route: ${route}`);
    }

    return next.handle().pipe(
      catchError(async (error) => {
        await this.cleanupUnclaimedFiles(request);
        throw error;
      }),
    );
  }

  private executeMulterHandler(
    handler: RequestHandler,
    request: DuplicateUploadRequest,
    response: Response,
    duplicate: DuplicateUploadRequest['duplicateUpload'],
  ): Promise<boolean> {
    let earlyAnswered = false;

    return new Promise<boolean>((resolve, reject) => {
      const onComplete: NextFunction = (error) => {
        if (error) {
          reject(transformException(normalizeUploadError(error)));
        } else {
          resolve(earlyAnswered);
        }
      };

      if (duplicate) {
        duplicate.settle = (error) => {
          earlyAnswered = true;
          if (error) {
            reject(error as Error);
          } else {
            resolve(true);
          }
        };
        this.bufferFormPrefix(request);
      }

      const result = handler(request, response, onComplete);
      Promise.resolve(result).catch((error) => reject(error));
    });
  }

  private async ensureUploadDiskSpace(request: Request): Promise<void> {
    const contentLength = Number(request.headers['content-length']);
    if (!contentLength) {
      return;
    }

    let diskUsage: DiskUsage;
    try {
      diskUsage = await this.storageRepository.checkDiskUsage(StorageCore.getBaseFolder(StorageFolder.Upload));
    } catch (error) {
      this.logger.debug(`Unable to read the free space for an upload: ${error}`);
      return;
    }

    if (diskUsage.total > 0 && contentLength > diskUsage.available) {
      throw createInsufficientStorageException();
    }
  }

  private async cleanupUnclaimedFiles(request: Request): Promise<void> {
    const uploaded = [request.file, ...Object.values(request.files ?? {}).flat()];
    for (const file of uploaded) {
      if (file && !claimedFiles.has(file)) {
        await this.removeFileSafely(file.path);
      }
    }
  }

  private async removeFileSafely(filePath: string): Promise<void> {
    try {
      await this.storageRepository.unlinkIfExists(filePath);
    } catch (error) {
      this.logger.warn(`Unable to remove ${filePath}, left by an upload that failed: ${error}`);
    }
  }

  private bufferFormPrefix(request: DuplicateUploadRequest): void {
    const duplicate = request.duplicateUpload!;
    const chunks: Buffer[] = [];
    let bufferedBytes = 0;
    duplicate.head = chunks;

    const handleChunk = (chunk: Buffer) => {
      bufferedBytes += chunk.length;
      if (bufferedBytes > MAX_FORM_PREFIX_BYTES) {
        duplicate.head = undefined;
      }
      if (duplicate.head) {
        chunks.push(chunk);
      } else {
        request.off('data', handleChunk);
      }
    };

    request.on('data', handleChunk);
  }

  private async canShortCircuitDuplicate(request: DuplicateUploadRequest): Promise<boolean> {
    const duplicate = request.duplicateUpload;
    if (!duplicate || !request.user) {
      return false;
    }

    const prefixChunks = duplicate.head;
    duplicate.head = undefined;

    const { visibility } = request.body ?? {};
    if (visibility !== undefined) {
      return visibility !== AssetVisibility.Locked;
    }

    const existingSize =
      prefixChunks && (await this.assetService.getUploadDuplicateSize(request.user, duplicate.checksum));
    return Boolean(existingSize) && hasNoTrailingFields(request, Buffer.concat(prefixChunks!), existingSize!);
  }

  private filterIncomingFile(
    request: AuthRequest,
    file: Express.Multer.File,
    callback: multer.FileFilterCallback,
  ): void {
    const duplicate = (request as DuplicateUploadRequest).duplicateUpload;
    if (file.fieldname !== UploadFieldName.ASSET_DATA || !duplicate) {
      this.validateFileAllowance(request, file, callback);
      return;
    }

    this.canShortCircuitDuplicate(request)
      .then(async (shortCircuit) => {
        if (shortCircuit) {
          duplicate.settle!();
          callback(new Error('Duplicate upload'));
          return;
        }
        await this.ensureUploadDiskSpace(request);
        this.validateFileAllowance(request, file, callback);
      })
      .catch((error) => {
        duplicate.settle!(error);
        callback(error);
      });
  }

  private validateFileAllowance(
    request: AuthRequest,
    file: Express.Multer.File,
    callback: multer.FileFilterCallback,
  ): void {
    try {
      callback(null, this.assetService.canUploadFile(asUploadRequest(request, file)));
    } catch (error: any) {
      callback(error);
    }
  }

  private streamIncomingFile(
    request: AuthRequest,
    file: Express.Multer.File,
    callback: StorageCallback<Partial<FrameleafFile>>,
  ): void {
    request.on('error', (error) => {
      if ('code' in error && error.code === 'ECONNRESET') {
        this.logger.debug('Upload was cancelled');
      } else {
        this.logger.error(`Upload failed with: ${error}`);
      }
      this.assetService.onUploadError(request, file).catch(this.logger.error);
    });

    try {
      (file as TaggedMulterFile).uuid = randomUUID();
      const uploadReq = asUploadRequest(request, file);
      const destination = join(
        this.assetService.getUploadFolder(uploadReq),
        this.assetService.getUploadFilename(uploadReq),
      );

      const sink = this.storageRepository.createWriteStreamInFolder(destination);
      const isAssetPayload = file.fieldname === UploadFieldName.ASSET_DATA;
      const sha256Hash = isAssetPayload ? createHash('sha256') : null;
      const sha1Hash = isAssetPayload ? createHash('sha1') : null;

      let totalBytes = 0;
      file.stream.on('data', (chunk: Buffer) => {
        sha256Hash?.update(chunk);
        sha1Hash?.update(chunk);
        totalBytes += chunk.length;
      });

      pipeline(file.stream, sink, (error) => {
        if (error) {
          sha256Hash?.destroy();
          sha1Hash?.destroy();
          void this.removeFileSafely(destination).then(() => callback(error));
          return;
        }
        if (totalBytes === 0) {
          void this.removeFileSafely(destination).then(() => callback(new BadRequestException('File is empty')));
          return;
        }
        callback(null, {
          path: destination,
          size: totalBytes,
          checksum: sha256Hash?.digest(),
          legacyChecksum: sha1Hash?.digest(),
        });
      });
    } catch (error: any) {
      callback(error);
    }
  }

  private removeIncomingFile(
    _request: AuthRequest,
    file: Express.Multer.File,
    callback: (error: Error | null) => void,
  ): void {
    this.storageRepository
      .unlink(file.path)
      .then(() => callback(null))
      .catch(callback);
  }

  private resolveRouteHandler(route: RouteKey): RequestHandler | null {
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
