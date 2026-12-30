import { NotFoundException, StreamableFile } from '@nestjs/common';
import { NextFunction, Request, Response } from 'express';
import { access, constants } from 'node:fs/promises';
import { basename, extname, parse } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import sanitize from 'sanitize-filename';
import { CacheControl } from 'src/enum.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { ReadStreamResponse } from 'src/repositories/storage.repository.js';
import {
  LockedKeyUnavailableError,
  RangeNotSatisfiableError,
  assertLockedReadable,
  isLockedPath,
  isPlainCopyPath,
  lockedKeyHttpException,
  openLockedRead,
} from 'src/utils/locked-read.js';
import { onRouteError } from 'src/utils/logger.js';

export const DOCUMENT_CONTENT_SECURITY_POLICY =
  "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:";

const CACHE_HEADERS: Record<CacheControl, string | null> = {
  [CacheControl.PrivateWithCache]:
    'private, max-age=86400, no-transform, stale-while-revalidate=2592000, stale-if-error=2592000',
  [CacheControl.PrivateWithoutCache]: 'private, no-cache, no-transform',
  [CacheControl.PrivateImmutable]: 'private, max-age=31536000, immutable, no-transform',
  [CacheControl.None]: null,
};

const ACTIVE_DOC_MIME_PATTERN = /svg|xml|html/i;
const ACTIVE_DOC_EXTENSIONS = new Set(['.svg', '.xmp', '.xml', '.html', '.htm', '.xhtml']);
const LOCKED_ERROR_STRIP_HEADERS = [
  'Content-Type',
  'Content-Disposition',
  'Cache-Control',
  'Accept-Ranges',
  'Content-Length',
] as const;
const SINGLE_BYTE_RANGE_PATTERN = /^bytes=(\d*)-(\d*)$/;

type AnnotatedRequest = Request & {
  frameleafTrustedTls?: boolean;
  frameleafForwarded?: { proto?: string | null } | null;
  user?: {
    user?: { id?: string };
    sharedLink?: unknown;
    desktopOfflineGrant?: true;
    session?: { hasElevatedPermission?: boolean };
  };
};

type SendFileOptions = Parameters<Response['sendFile']>[1];

export class FileDownloadResponse {
  public readonly path!: string;
  public readonly contentType!: string;
  public readonly cacheControl!: CacheControl;
  public readonly fileName?: string;
  public readonly attachment?: boolean;
  public readonly release?: () => void | Promise<void>;
  public readonly deliveryTimeout?: number;
  public readonly viewerId?: string | null;
  public readonly vary?: string;

  constructor(response: FileDownloadResponse) {
    Object.assign(this, response);
  }
}

export const nextArchiveName = (paths: Map<string, number>, originalFileName: string): string => {
  const sanitized = sanitize(originalFileName) || 'unnamed';
  let candidate = sanitized;
  let suffixCounter = paths.get(sanitized) ?? 0;

  if (paths.has(candidate)) {
    const { name, ext } = parse(sanitized);
    do {
      suffixCounter += 1;
      candidate = `${name}+${suffixCounter}${ext}`;
    } while (paths.has(candidate));
  }

  paths.set(sanitized, suffixCounter);
  paths.set(candidate, 0);
  return candidate;
};

export function getFilenameExtension(path: string): string {
  const ext = extname(path);
  if (!ext && path.startsWith('.') && !path.includes('.', 1)) {
    return path;
  }
  return ext;
}

export function getFileNameWithoutExtension(path: string): string {
  return basename(path, getFilenameExtension(path));
}

export function getLivePhotoMotionFilename(stillName: string, motionName: string): string {
  return `${getFileNameWithoutExtension(stillName)}${getFilenameExtension(motionName)}`;
}

export const effectiveCacheControl = (cacheControl: CacheControl, req: Request | undefined): CacheControl => {
  if (cacheControl !== CacheControl.PrivateWithCache && cacheControl !== CacheControl.PrivateImmutable) {
    return cacheControl;
  }

  const annotated = req as AnnotatedRequest | undefined;
  const isSecureTransport = Boolean(
    annotated &&
    (annotated.secure || annotated.frameleafTrustedTls === true || annotated.frameleafForwarded?.proto === 'https'),
  );
  const isElevatedSession = annotated?.user?.session?.hasElevatedPermission === true;

  return isSecureTransport && !isElevatedSession ? cacheControl : CacheControl.PrivateWithoutCache;
};

export const lockedViewerOf = (auth: {
  user: { id: string };
  sharedLink?: unknown;
  desktopOfflineGrant?: true;
}): string | undefined => (auth.sharedLink || auth.desktopOfflineGrant ? undefined : auth.user.id);

export const parseSingleRange = (header: string | undefined, size: number): { start: number; end: number } | null => {
  const matched = header ? SINGLE_BYTE_RANGE_PATTERN.exec(header.trim()) : null;
  if (!matched || (matched[1] === '' && matched[2] === '')) {
    return null;
  }

  const [, rawStart, rawEnd] = matched;
  let start: number;
  let end: number;

  if (rawStart === '') {
    const suffixLength = Number(rawEnd);
    if (suffixLength === 0) {
      throw new RangeNotSatisfiableError(size);
    }
    start = Math.max(0, size - suffixLength);
    end = size - 1;
  } else {
    start = Number(rawStart);
    if (rawEnd !== '' && Number(rawEnd) < start) {
      return null;
    }
    end = rawEnd === '' ? size - 1 : Math.min(Number(rawEnd), size - 1);
  }

  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= size || start > end) {
    throw new RangeNotSatisfiableError(size);
  }

  return { start, end };
};

const resolveRequestViewer = (res: Response): string | null | undefined => {
  const auth = (res.req as AnnotatedRequest | undefined)?.user;
  return auth?.sharedLink || auth?.desktopOfflineGrant ? undefined : auth?.user?.id;
};

const applyDownloadHeaders = (res: Response, file: FileDownloadResponse): void => {
  const cacheHeader = CACHE_HEADERS[effectiveCacheControl(file.cacheControl, res.req)];
  if (cacheHeader) {
    res.header('Cache-Control', cacheHeader);
  }

  res.header('Content-Type', file.contentType);
  res.header('X-Content-Type-Options', 'nosniff');
  if (file.vary) {
    res.vary(file.vary);
  }

  const needsDocumentCsp =
    Boolean(file.attachment) ||
    ACTIVE_DOC_MIME_PATTERN.test(file.contentType) ||
    ACTIVE_DOC_EXTENSIONS.has(extname(file.path).toLowerCase());
  if (needsDocumentCsp) {
    res.append('Content-Security-Policy', DOCUMENT_CONTENT_SECURITY_POLICY);
  }

  if (file.fileName) {
    const disposition = file.attachment ? 'attachment' : 'inline';
    res.header('Content-Disposition', `${disposition}; filename*=UTF-8''${encodeURIComponent(file.fileName)}`);
  }
};

const streamLockedFile = async (
  res: Response,
  filePath: string,
  viewerId: string | null | undefined,
): Promise<void> => {
  if (viewerId === undefined) {
    throw new LockedKeyUnavailableError([], 'No signed-in person to read an encrypted Locked file for');
  }

  const { plaintextLength: totalSize } = await assertLockedReadable(filePath, viewerId);
  const rangeHeader = res.req?.headers.range;
  const byteRange = totalSize > 0 ? parseSingleRange(rangeHeader, totalSize) : null;

  if (!byteRange && rangeHeader && totalSize === 0 && rangeHeader.startsWith('bytes=')) {
    throw new RangeNotSatisfiableError(totalSize);
  }

  const { stream } = await openLockedRead(filePath, viewerId, byteRange ?? undefined);
  if (byteRange) {
    res.status(206);
    res.header('Content-Range', `bytes ${byteRange.start}-${byteRange.end}/${totalSize}`);
  }

  const contentLength = byteRange ? byteRange.end - byteRange.start + 1 : totalSize;
  res.header('Accept-Ranges', 'bytes');
  res.header('Content-Length', String(contentLength));

  if (res.req?.method === 'HEAD') {
    (stream as Readable).destroy();
    res.end();
    return;
  }

  await pipeline(stream as Readable, res);
};

export const sendFile = async (
  res: Response,
  next: NextFunction,
  handler: () => Promise<FileDownloadResponse> | FileDownloadResponse,
  logger: LoggingRepository,
): Promise<void> => {
  let download: FileDownloadResponse | undefined;
  let timeoutHandle: NodeJS.Timeout | undefined;

  try {
    download = await handler();
    if (download.deliveryTimeout) {
      timeoutHandle = setTimeout(() => res.destroy(), download.deliveryTimeout);
      timeoutHandle.unref();
    }

    await access(download.path, constants.R_OK);
    applyDownloadHeaders(res, download);

    const targetPath = download.path;
    const isEncrypted = await isLockedPath(targetPath);
    const isPlainCopy = isPlainCopyPath(targetPath);
    if (isEncrypted || isPlainCopy) {
      res.header('Cache-Control', 'private, no-store');
    }

    const isOfflineGrant = (res.req as AnnotatedRequest | undefined)?.user?.desktopOfflineGrant === true;
    if (isEncrypted || (isOfflineGrant && isPlainCopy)) {
      if (isOfflineGrant) {
        throw new LockedKeyUnavailableError([], 'Offline grants cannot read Locked files');
      }
      const viewerId = download.viewerId === undefined ? resolveRequestViewer(res) : download.viewerId;
      return await streamLockedFile(res, targetPath, viewerId);
    }

    const options: SendFileOptions = { dotfiles: 'allow' };
    return await promisify<string, SendFileOptions>(res.sendFile).call(res, targetPath, options);
  } catch (error: Error | any) {
    if (error instanceof RangeNotSatisfiableError && !res.headersSent) {
      res.status(416).header('Content-Range', `bytes */${error.plaintextLength}`).end();
      return;
    }

    if (error instanceof LockedKeyUnavailableError && !res.headersSent) {
      for (const headerName of LOCKED_ERROR_STRIP_HEADERS) {
        res.removeHeader(headerName);
      }
      logger.debug('Locked key unavailable for an encrypted file');
      next(lockedKeyHttpException(error));
      return;
    }

    const { canWrite } = onRouteError(undefined, res, error, logger);
    if (canWrite) {
      next(new NotFoundException());
    }
  } finally {
    clearTimeout(timeoutHandle);
    await download?.release?.();
  }
};

export const asStreamableFile = ({ stream, type, disposition, length }: ReadStreamResponse): StreamableFile =>
  new StreamableFile(stream, { type, disposition, length });
