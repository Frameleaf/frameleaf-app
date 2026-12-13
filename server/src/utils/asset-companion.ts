import { BadRequestException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { createWriteStream, unlink } from 'node:fs';
import { extname, join, parse } from 'node:path';
import { pipeline } from 'node:stream';

/**
 * FL-1036: files an iPhone sends with a photo, kept beside it (`asset_companion_file`): the Photos adjustment
 * data (AAE plist) and the unedited original when the photo uploaded is the rendered edit.
 */
export const ASSET_COMPANION_KINDS = ['ios-adjustment', 'ios-unadjusted'] as const;
export type AssetCompanionKind = (typeof ASSET_COMPANION_KINDS)[number];

export const MAX_ADJUSTMENT_DATA_BYTES = 1024 * 1024;
export const MAX_UNADJUSTED_ORIGINAL_BYTES = 512 * 1024 * 1024;

/**
 * Multer storage that streams each companion to a scratch file in the upload's own folder and refuses one past its
 * own cap as it arrives (multer's `fileSize` limit is one for every field). The folder's sweep clears what a stopped
 * request leaves.
 */
export const companionUploadStorage = (folder: string) => ({
  _handleFile(
    _request: unknown,
    file: Express.Multer.File,
    callback: (error: Error | null, info?: Partial<Express.Multer.File>) => void,
  ) {
    const limit = file.fieldname === 'adjustmentData' ? MAX_ADJUSTMENT_DATA_BYTES : MAX_UNADJUSTED_ORIGINAL_BYTES;
    const path = join(folder, `${randomUUID()}.partial`);
    let size = 0;
    pipeline(
      file.stream,
      async function* (source: AsyncIterable<Buffer>) {
        for await (const chunk of source) {
          size += chunk.length;
          if (size > limit) {
            throw new BadRequestException(`${file.fieldname} is larger than ${limit / 1024 / 1024} MB`);
          }
          yield chunk;
        }
      },
      createWriteStream(path, { flags: 'wx', mode: 0o600, flush: true }),
      (error) => {
        if (error) {
          unlink(path, () => callback(error));
        } else {
          callback(null, { path, size });
        }
      },
    );
  },
  _removeFile(_request: unknown, file: Express.Multer.File, callback: (error: Error | null) => void) {
    unlink(file.path, (error) => callback(error?.code === 'ENOENT' ? null : error));
  },
});

/** One companion as received: a scratch file the upload takes over or removes. */
export type ReceivedCompanion = { path: string; size: number; originalname?: string };

export type AssetCompanionFile = { kind: AssetCompanionKind; path: string; checksum: Buffer; size: number };

/** "IMG_1.AAE" and "IMG_1_original.heic" beside "IMG_1.HEIC". */
export const companionFileName = (assetFileName: string, kind: string, path: string) => {
  const base = parse(assetFileName).name || 'photo';
  return kind === 'ios-adjustment' ? `${base}.AAE` : `${base}_original${extname(path)}`;
};
