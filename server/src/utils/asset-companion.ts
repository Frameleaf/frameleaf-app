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

export type AssetCompanionFile = { kind: AssetCompanionKind; path: string; checksum: Buffer; size: number };

/** "IMG_1.AAE" and "IMG_1_original.heic" beside "IMG_1.HEIC". */
export const companionFileName = (assetFileName: string, kind: string, path: string) => {
  const base = parse(assetFileName).name || 'photo';
  return kind === 'ios-adjustment' ? `${base}.AAE` : `${base}_original${extname(path)}`;
};
