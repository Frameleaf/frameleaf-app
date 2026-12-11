import { BadRequestException } from '@nestjs/common';
import { extname, parse } from 'node:path';

/**
 * FL-1036: files an iPhone sends with a photo, kept beside it (`asset_companion_file`): the Photos adjustment
 * data (AAE plist) and the unedited original when the photo uploaded is the rendered edit.
 */
export const ASSET_COMPANION_KINDS = ['ios-adjustment', 'ios-unadjusted'] as const;
export type AssetCompanionKind = (typeof ASSET_COMPANION_KINDS)[number];

export const MAX_ADJUSTMENT_DATA_BYTES = 1024 * 1024;
/**
 * ponytail: the unedited original is buffered in memory like the XMP sidecar, so it is capped; a disk-backed
 * upload is needed if long edited videos send their unedited original too.
 */
export const MAX_UNADJUSTED_ORIGINAL_BYTES = 512 * 1024 * 1024;

/**
 * Multer storage that buffers each companion in memory and refuses one past its own cap as it arrives, so an
 * oversize adjustment data part is never buffered whole (multer's `fileSize` limit is one for every field).
 */
export const companionUploadStorage = {
  _handleFile(
    _request: unknown,
    file: Express.Multer.File,
    callback: (error: Error | null, info?: Partial<Express.Multer.File>) => void,
  ) {
    const limit = file.fieldname === 'adjustmentData' ? MAX_ADJUSTMENT_DATA_BYTES : MAX_UNADJUSTED_ORIGINAL_BYTES;
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (error: Error | null) => {
      if (done) return;
      done = true;
      callback(error, error ? undefined : { buffer: Buffer.concat(chunks), size });
    };
    file.stream.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        chunks.length = 0;
        file.stream.resume();
        finish(new BadRequestException(`${file.fieldname} is larger than ${limit / 1024 / 1024} MB`));
      } else if (!done) {
        chunks.push(chunk);
      }
    });
    file.stream.once('error', finish);
    file.stream.once('end', () => finish(null));
  },
  _removeFile(_request: unknown, file: Express.Multer.File, callback: (error: Error | null) => void) {
    (file as { buffer?: Buffer }).buffer = undefined;
    callback(null);
  },
};

export type AssetCompanionFile = { kind: AssetCompanionKind; path: string; checksum: Buffer; size: number };

/** "IMG_1.AAE" and "IMG_1_original.heic" beside "IMG_1.HEIC". */
export const companionFileName = (assetFileName: string, kind: string, path: string) => {
  const base = parse(assetFileName).name || 'photo';
  return kind === 'ios-adjustment' ? `${base}.AAE` : `${base}_original${extname(path)}`;
};
