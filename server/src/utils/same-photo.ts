import { basename } from 'node:path';

export type SamePhotoGroup = 'strong' | 'likely' | 'possible';

export type SamePhotoEvidence = {
  time?: boolean;
  camera?: boolean;
  pixels?: boolean;
  name?: boolean;
  size?: boolean;
};

export type SamePhotoComparable = {
  fileName: string;
  takenAt: Date | null;
  cameraMake: string | null;
  cameraModel: string | null;
  width: number | null;
  height: number | null;
  sizeInBytes: number | null;
};

const CAPTURE_TOLERANCE_MS = 2000;

/**
 * Normalizes a photo filename for Same Photo? comparison: takes the basename, strips common
 * collision suffixes like `+1` or ` (1)` right before the extension, and lowercases.
 */
export function normalizePhotoFileName(filePathOrName: string): string {
  const name = basename(filePathOrName.replaceAll('\\', '/'));
  return name.replace(/(?:\+\d+|\s*\(\d+\))(\.[^.]+)$/, '$1').toLowerCase();
}

/** Formats camera make + model cleanly without repeating the make when model already starts with it. */
export function formatCameraName(make?: string | null, model?: string | null): string | null {
  const cleanMake = make?.trim() || '';
  const cleanModel = model?.trim() || '';
  if (cleanMake && cleanModel) {
    if (cleanModel.toLowerCase().startsWith(cleanMake.toLowerCase())) {
      return cleanModel;
    }
    return `${cleanMake} ${cleanModel}`;
  }
  return cleanModel || cleanMake || null;
}

export function compareCaptureTime(a?: Date | null, b?: Date | null): boolean | undefined {
  if (!a || !b) {
    return undefined;
  }
  return Math.abs(a.getTime() - b.getTime()) <= CAPTURE_TOLERANCE_MS;
}

export function compareCamera(
  aMake?: string | null,
  aModel?: string | null,
  bMake?: string | null,
  bModel?: string | null,
): boolean | undefined {
  const left = formatCameraName(aMake, aModel);
  const right = formatCameraName(bMake, bModel);
  if (!left || !right) {
    return undefined;
  }
  return left.toLowerCase() === right.toLowerCase();
}

export function compareDimensions(
  aWidth?: number | null,
  aHeight?: number | null,
  bWidth?: number | null,
  bHeight?: number | null,
): boolean | undefined {
  if (!aWidth || !aHeight || !bWidth || !bHeight) {
    return undefined;
  }
  return (aWidth === bWidth && aHeight === bHeight) || (aWidth === bHeight && aHeight === bWidth);
}

export function compareFileName(aName: string, bName: string): boolean {
  return normalizePhotoFileName(aName) === normalizePhotoFileName(bName);
}

export function compareFileSize(aSize?: number | null, bSize?: number | null): boolean | undefined {
  if (!aSize || !bSize) {
    return undefined;
  }
  return aSize === bSize ? true : undefined;
}

/** Computes what matched and what differed between a missing photo and a found file. */
export function buildSamePhotoEvidence(missing: SamePhotoComparable, found: SamePhotoComparable): SamePhotoEvidence {
  const evidence: SamePhotoEvidence = {};
  const time = compareCaptureTime(missing.takenAt, found.takenAt);
  if (time !== undefined) {
    evidence.time = time;
  }
  const camera = compareCamera(missing.cameraMake, missing.cameraModel, found.cameraMake, found.cameraModel);
  if (camera !== undefined) {
    evidence.camera = camera;
  }
  const pixels = compareDimensions(missing.width, missing.height, found.width, found.height);
  if (pixels !== undefined) {
    evidence.pixels = pixels;
  }
  evidence.name = compareFileName(missing.fileName, found.fileName);
  const size = compareFileSize(missing.sizeInBytes, found.sizeInBytes);
  if (size === true) {
    evidence.size = true;
  }
  return evidence;
}

/**
 * Classifies a candidate pair into Strong, Likely, or Possible match (or null if not a match):
 * - Strong: same capture time, camera, dimensions, and normalized name.
 * - Likely: same capture time, camera, and dimensions; name differs.
 * - Possible: same normalized name AND (same capture time OR same file size when time is unknown).
 */
export function classifySamePhotoMatch(evidence: SamePhotoEvidence): SamePhotoGroup | null {
  if (evidence.time === true && evidence.camera === true && evidence.pixels === true) {
    return evidence.name === true ? 'strong' : 'likely';
  }
  if (evidence.name === true && (evidence.time === true || (evidence.time === undefined && evidence.size === true))) {
    return 'possible';
  }
  return null;
}

/**
 * Formats a clean folder breadcrumb for display (e.g., `Library › 2023 › 07` or `Uploads › 3f › 9a`)
 * without exposing host filesystem prefixes.
 */
export function formatDisplayPath(fullPath: string): string {
  const normalized = fullPath.replaceAll('\\', '/');
  const parts = normalized.split('/').filter(Boolean);
  if (parts.length <= 1) {
    return '';
  }
  // Drop the filename itself
  const dirParts = parts.slice(0, -1);
  const libraryIdx = dirParts.lastIndexOf('library');
  if (libraryIdx !== -1) {
    // Skip the owner segment immediately after `library`
    const rest = dirParts.slice(libraryIdx + 2);
    return ['Library', ...rest].join(' › ');
  }
  const uploadIdx = dirParts.lastIndexOf('upload');
  if (uploadIdx !== -1) {
    const rest = dirParts.slice(uploadIdx + 2);
    return ['Uploads', ...rest].join(' › ');
  }
  return dirParts.slice(-3).join(' › ');
}

/**
 * Given all matched pairs for one account, computes which strong matches are eligible for
 * "Confirm all strong matches": strictly 1 missing photo <-> 1 found file, strong match, and unblocked.
 */
export function markTogetherEligible<
  T extends {
    assetId: string;
    group: SamePhotoGroup;
    files: Array<{ foundFileId: string; group: SamePhotoGroup; blockedReason: string | null }>;
  },
>(pairs: T[]): Set<string> {
  const fileUseCount = new Map<string, number>();
  for (const pair of pairs) {
    for (const file of pair.files) {
      fileUseCount.set(file.foundFileId, (fileUseCount.get(file.foundFileId) ?? 0) + 1);
    }
  }
  const eligible = new Set<string>();
  for (const pair of pairs) {
    if (pair.group !== 'strong' || pair.files.length !== 1) {
      continue;
    }
    const [only] = pair.files;
    if (only.group === 'strong' && !only.blockedReason && fileUseCount.get(only.foundFileId) === 1) {
      eligible.add(pair.assetId);
    }
  }
  return eligible;
}
