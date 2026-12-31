import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { rename, rm, stat } from 'node:fs/promises';
import { extname } from 'node:path';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { executionSignal } from 'src/utils/execution-signal.js';

/** Format key stored in `asset_file_variant.format` for JPEG XL siblings (FL-1031). */
export const JXL_VARIANT_FORMAT = 'jxl';
export const JXL_MIME_TYPE = 'image/jxl';

const run = promisify(execFile);
const CJXL_TIMEOUT_MS = 60_000;
const CJXL_DIRECT_EXTENSIONS = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.gif',
  '.ppm',
  '.pnm',
  '.pfm',
  '.pam',
  '.pgx',
  '.exr',
]);

/** Sibling JXL path next to a generated preview or thumbnail (`<path>.jxl`). */
export const jxlVariantPath = (sourcePath: string): string => `${sourcePath}.jxl`;

/**
 * Returns true when an HTTP `Accept` header explicitly advertises `image/jxl` with `q > 0`.
 * Wildcard entries do not imply JPEG XL decoder support.
 */
export const acceptsJxl = (acceptHeader: string | string[] | undefined): boolean => {
  if (!acceptHeader) {
    return false;
  }
  const combined = Array.isArray(acceptHeader) ? acceptHeader.join(',') : acceptHeader;
  for (const rawEntry of combined.split(',')) {
    const [rawMediaType, ...rawParams] = rawEntry.split(';');
    if (rawMediaType.trim().toLowerCase() !== JXL_MIME_TYPE) {
      continue;
    }
    let quality = 1;
    for (const rawParam of rawParams) {
      const [key, value] = rawParam.split('=', 2);
      if (key?.trim().toLowerCase() === 'q' && value !== undefined) {
        const parsed = Number(value.trim());
        quality = Number.isFinite(parsed) ? parsed : 0;
      }
    }
    if (quality > 0) {
      return true;
    }
  }
  return false;
};

const clampQuality = (quality: number): number => Math.max(1, Math.min(100, Math.round(quality)));

const sharpSupportsJxlOutput = (): boolean => {
  const { format } = sharp as unknown as { format?: Record<string, { output?: { file?: boolean } }> };
  return Boolean(format?.jxl?.output?.file);
};

export type EncodedJxlVariant = {
  path: string;
  size: number;
  sourceSize: number;
};

/**
 * Generates a sibling JPEG XL variant at `<sourcePath>.jxl` (atomically via a temp file).
 * Uses libvips/sharp when compiled with libjxl output support, falling back to `cjxl` (converting
 * WebP inputs through a temporary PNG). Discards the variant and returns null if encoding fails or
 * if the JXL file is not strictly smaller than the source preview/thumbnail.
 */
export const encodeJxlVariant = async (
  sourcePath: string,
  options: { quality: number; targetPath?: string },
): Promise<EncodedJxlVariant | null> => {
  const targetPath = options.targetPath ?? jxlVariantPath(sourcePath);
  const quality = clampQuality(options.quality);
  const token = randomUUID().slice(0, 8);
  const tempJxl = `${targetPath}.${token}.tmp.jxl`;
  let tempInput: string | undefined;

  try {
    const sourceStat = await stat(sourcePath);
    const sourceSize = sourceStat.size;
    if (sourceSize <= 0) {
      return null;
    }

    if (sharpSupportsJxlOutput()) {
      const pipeline = sharp(sourcePath) as ReturnType<typeof sharp> & {
        jxl: (opts: { quality: number; effort: number }) => ReturnType<typeof sharp>;
      };
      await pipeline.jxl({ quality, effort: 5 }).toFile(tempJxl);
    } else {
      const ext = extname(sourcePath).toLowerCase();
      let cjxlInput = sourcePath;
      if (!CJXL_DIRECT_EXTENSIONS.has(ext)) {
        tempInput = `${targetPath}.${token}.tmp.png`;
        await sharp(sourcePath).png({ compressionLevel: 1 }).toFile(tempInput);
        cjxlInput = tempInput;
      }

      const args = [cjxlInput, tempJxl, '-q', String(quality), '-e', '5', '--num_threads=2', '--quiet'];
      if (ext === '.jpg' || ext === '.jpeg') {
        args.push('--lossless_jpeg=0');
      }
      await run('cjxl', args, {
        timeout: CJXL_TIMEOUT_MS,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
        signal: executionSignal(),
      });
    }

    const encodedStat = await stat(tempJxl);
    if (encodedStat.size === 0 || encodedStat.size >= sourceSize) {
      await rm(tempJxl, { force: true }).catch(() => {});
      return null;
    }

    await rename(tempJxl, targetPath);
    return { path: targetPath, size: encodedStat.size, sourceSize };
  } catch {
    await rm(tempJxl, { force: true }).catch(() => {});
    return null;
  } finally {
    if (tempInput) {
      await rm(tempInput, { force: true }).catch(() => {});
    }
  }
};
