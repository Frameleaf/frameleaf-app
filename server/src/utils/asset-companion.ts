import { BadRequestException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream, unlink } from 'node:fs';
import { dirname, extname, join, parse, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream';
import type { AssetRepository } from 'src/repositories/asset.repository.js';
import type { StorageRepository } from 'src/repositories/storage.repository.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { StorageFolder } from 'src/enum.js';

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
export const companionUploadStorage = (folder: string) => {
  const safeRoot = resolve(folder);
  return {
    _handleFile(
      _request: unknown,
      file: Express.Multer.File,
      callback: (error: Error | null, info?: Partial<Express.Multer.File>) => void,
    ) {
      const limit = file.fieldname === 'adjustmentData' ? MAX_ADJUSTMENT_DATA_BYTES : MAX_UNADJUSTED_ORIGINAL_BYTES;
      const path = resolve(safeRoot, `${randomUUID()}.partial`);
      if (!path.startsWith(`${safeRoot}${sep}`)) {
        callback(new BadRequestException('Invalid upload folder'));
        return;
      }
      let size = 0;
      const output = createWriteStream(path, { flags: 'wx', mode: 0o600, flush: true });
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
        output,
        (error) => {
          if (error) {
            // a file still opening when the cap is hit is created after this: remove it once the stream has closed
            const remove = () => unlink(path, () => callback(error));
            if (output.closed) remove();
            else output.once('close', remove);
          } else {
            callback(null, { path, size });
          }
        },
      );
    },
    _removeFile(_request: unknown, file: Express.Multer.File, callback: (error: Error | null) => void) {
      unlink(file.path, (error) => callback(error?.code === 'ENOENT' ? null : error));
    },
  };
};

/** One companion as received: a scratch file the upload takes over or removes. */
export type ReceivedCompanion = { path: string; size: number; originalname?: string };

export type AssetCompanionFile = { kind: AssetCompanionKind; path: string; checksum: Buffer; size: number };

/** "IMG_1.AAE" and "IMG_1_original.heic" beside "IMG_1.HEIC". */
export const companionFileName = (assetFileName: string, kind: string, path: string) => {
  const base = parse(assetFileName).name || 'photo';
  return kind === 'ios-adjustment' ? `${base}.AAE` : `${base}_original${extname(path)}`;
};

/**
 * FL-2188: keeps Photos adjustment data (AAE) as the asset's `ios-adjustment` companion. It is written to the upload
 * folder's `.companions/<owner>/`, never left where it came from, so deleting the photo deletes only this copy. One
 * already there is kept, and false returned.
 */
export const keepAdjustmentCompanion = async (
  repositories: { storage: StorageRepository; asset: AssetRepository },
  ownerId: string,
  assetId: string,
  bytes: Buffer,
): Promise<boolean> => {
  const target = join(StorageCore.getBaseFolder(StorageFolder.Upload), '.companions', ownerId, `${randomUUID()}.aae`);
  repositories.storage.mkdirSync(dirname(target));
  let kept = false;
  try {
    // a fresh uuid name, so a partial file left by a failed write is this attempt's own
    await repositories.storage.createFile(target, bytes);
    kept = await repositories.asset.addAdjustmentCompanion(
      ownerId,
      assetId,
      target,
      createHash('sha256').update(bytes).digest(),
      bytes.length,
    );
    return kept;
  } finally {
    if (!kept) await repositories.storage.unlink(target).catch(() => {});
  }
};
