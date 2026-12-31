/**
 * Image-sequence clips (FL-1624): DPX, OpenEXR and TIFF numbered frame sequences treated as one
 * clip at an exact rational frame rate for preview, export and the bundled render worker.
 *
 * Pure and framework-free so both the server and the bundled worker share the same sniffing,
 * filename parsing, grouping, manifest validation and FFmpeg decode argument builders.
 */

export type ImageSequenceFormat = 'dpx' | 'exr' | 'tiff';

export type ImageSequenceFrameRate = {
  num: number;
  den: number;
};

export type ImageSequenceSniffedFrame = {
  format: ImageSequenceFormat;
  contentType: 'image/x-dpx' | 'image/x-exr' | 'image/tiff';
  extension: '.dpx' | '.exr' | '.tiff';
};

export type ParsedImageSequenceFileName = {
  prefix: string;
  frameNumber: number;
  padding: number;
  extension: string;
  format: ImageSequenceFormat;
};

export type ImageSequenceFrameInput = {
  id: string;
  fileName: string;
  checksum?: string;
};

export type ImageSequenceFrameEntry = {
  id: string;
  fileName: string;
  frameNumber: number;
  checksum?: string;
};

export type ImageSequenceGroup = {
  key: string;
  prefix: string;
  format: ImageSequenceFormat;
  extension: string;
  padding: number;
  startFrame: number;
  endFrame: number;
  frameCount: number;
  frameRate: ImageSequenceFrameRate;
  durationSeconds: number;
  frames: ImageSequenceFrameEntry[];
  missingFrames: number[];
};

export type StudioImageSequenceManifest = {
  version: 1;
  format: ImageSequenceFormat;
  frameRate: ImageSequenceFrameRate;
  startFrame: number;
  frameCount: number;
  frames: Array<{ frameNumber: number; importId: string; fileName?: string }>;
};

export const STUDIO_IMAGE_SEQUENCE_MAX_FRAMES = 250_000;
export const STUDIO_IMAGE_SEQUENCE_DEFAULT_FPS: ImageSequenceFrameRate = { num: 24, den: 1 };

const FORMAT_BY_EXTENSION: Readonly<Record<string, ImageSequenceFormat>> = {
  '.dpx': 'dpx',
  '.exr': 'exr',
  '.tif': 'tiff',
  '.tiff': 'tiff',
};

const startsWith = (bytes: Uint8Array, signature: readonly number[], offset = 0): boolean =>
  bytes.length >= offset + signature.length && signature.every((value, index) => bytes[offset + index] === value);

/**
 * Identify a DPX, OpenEXR or TIFF frame from its leading magic bytes (at least 4 bytes).
 * Returns null for any other file format.
 */
export function sniffImageSequenceFrame(head: Uint8Array): ImageSequenceSniffedFrame | null {
  if (head.length < 4) return null;
  // DPX: big-endian 'SDPX' (0x53 0x44 0x50 0x58) or little-endian 'XPDS' (0x58 0x50 0x44 0x53).
  if (startsWith(head, [0x53, 0x44, 0x50, 0x58]) || startsWith(head, [0x58, 0x50, 0x44, 0x53])) {
    return { format: 'dpx', contentType: 'image/x-dpx', extension: '.dpx' };
  }
  // OpenEXR: 0x76 0x2f 0x31 0x01 (little-endian 20000630).
  if (startsWith(head, [0x76, 0x2f, 0x31, 0x01])) {
    return { format: 'exr', contentType: 'image/x-exr', extension: '.exr' };
  }
  // Classic TIFF: II*\0 (LE) or MM\0* (BE); BigTIFF: II+\0 (LE) or MM\0+ (BE).
  if (
    startsWith(head, [0x49, 0x49, 0x2a, 0x00]) ||
    startsWith(head, [0x4d, 0x4d, 0x00, 0x2a]) ||
    startsWith(head, [0x49, 0x49, 0x2b, 0x00]) ||
    startsWith(head, [0x4d, 0x4d, 0x00, 0x2b])
  ) {
    return { format: 'tiff', contentType: 'image/tiff', extension: '.tiff' };
  }
  return null;
}

/** Validate a rational frame rate (positive safe integers, up to 240 fps). */
export function isValidImageSequenceFrameRate(rate: unknown): rate is ImageSequenceFrameRate {
  if (!rate || typeof rate !== 'object') return false;
  const { num, den } = rate as { num?: unknown; den?: unknown };
  if (
    typeof num !== 'number' ||
    typeof den !== 'number' ||
    !Number.isSafeInteger(num) ||
    !Number.isSafeInteger(den) ||
    num <= 0 ||
    den <= 0
  ) {
    return false;
  }
  const fps = num / den;
  return Number.isFinite(fps) && fps > 0 && fps <= 240;
}

/**
 * Parse a numbered image-sequence filename such as `shot_01.0001.dpx`, `render_0042.exr`,
 * `plate-100.tiff`, or `0001.tif`. Returns null if the filename does not end in a supported
 * image-sequence extension with a trailing frame number.
 */
export function parseImageSequenceFileName(fileName: string): ParsedImageSequenceFileName | null {
  const base = fileName.split(/[/\\]/).at(-1)?.trim() ?? '';
  const match = /^(.*?)(\d{1,10})(\.(?:dpx|exr|tiff|tif))$/i.exec(base);
  if (!match) return null;
  const [, prefix, digits, rawExt] = match;
  const extension = rawExt.toLowerCase();
  const format = FORMAT_BY_EXTENSION[extension];
  if (!format) return null;
  const frameNumber = Number(digits);
  if (!Number.isSafeInteger(frameNumber) || frameNumber < 0) return null;
  // Padding width is the digit count when zero-padded or >= 2 digits starting with '0'.
  const padding = digits.length > 1 && digits.startsWith('0') ? digits.length : 0;
  return { prefix, frameNumber, padding, extension, format };
}

/**
 * Group numbered DPX/EXR/TIFF files into sorted image-sequence clips at `frameRate`.
 * Duplicate frame numbers in the same sequence are rejected.
 */
export function groupImageSequenceFiles(
  files: readonly ImageSequenceFrameInput[],
  frameRate: ImageSequenceFrameRate = STUDIO_IMAGE_SEQUENCE_DEFAULT_FPS,
): { sequences: ImageSequenceGroup[]; unmatched: ImageSequenceFrameInput[] } {
  if (!isValidImageSequenceFrameRate(frameRate)) {
    throw new Error('Invalid image-sequence frame rate');
  }
  const buckets = new Map<
    string,
    {
      prefix: string;
      format: ImageSequenceFormat;
      extension: string;
      padding: number;
      frames: ImageSequenceFrameEntry[];
      seenNumbers: Set<number>;
    }
  >();
  const unmatched: ImageSequenceFrameInput[] = [];

  for (const file of files) {
    const parsed = parseImageSequenceFileName(file.fileName);
    if (!parsed) {
      unmatched.push(file);
      continue;
    }
    const key = `${parsed.prefix}|${parsed.format}|${parsed.extension}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        prefix: parsed.prefix,
        format: parsed.format,
        extension: parsed.extension,
        padding: parsed.padding,
        frames: [],
        seenNumbers: new Set(),
      };
      buckets.set(key, bucket);
    }
    if (bucket.seenNumbers.has(parsed.frameNumber)) {
      throw new Error(
        `Duplicate frame number ${parsed.frameNumber} in image sequence "${parsed.prefix || parsed.format}"`,
      );
    }
    bucket.seenNumbers.add(parsed.frameNumber);
    if (parsed.padding > bucket.padding) {
      bucket.padding = parsed.padding;
    }
    bucket.frames.push({
      id: file.id,
      fileName: file.fileName,
      frameNumber: parsed.frameNumber,
      ...(file.checksum !== undefined && { checksum: file.checksum }),
    });
  }

  const sequences: ImageSequenceGroup[] = [];
  for (const [key, bucket] of buckets) {
    bucket.frames.sort((a, b) => a.frameNumber - b.frameNumber);
    const startFrame = bucket.frames[0].frameNumber;
    const endFrame = bucket.frames.at(-1)?.frameNumber ?? startFrame;
    const missingFrames: number[] = [];
    // Cap gap scanning so pathological sparse numbering cannot allocate huge arrays.
    if (endFrame - startFrame <= STUDIO_IMAGE_SEQUENCE_MAX_FRAMES) {
      for (let frame = startFrame; frame <= endFrame; frame++) {
        if (!bucket.seenNumbers.has(frame)) {
          missingFrames.push(frame);
        }
      }
    }
    const frameCount = bucket.frames.length;
    const durationSeconds = (frameCount * frameRate.den) / frameRate.num;
    sequences.push({
      key,
      prefix: bucket.prefix,
      format: bucket.format,
      extension: bucket.extension,
      padding: bucket.padding,
      startFrame,
      endFrame,
      frameCount,
      frameRate,
      durationSeconds,
      frames: bucket.frames,
      missingFrames,
    });
  }

  return { sequences, unmatched };
}

/**
 * Build deterministic FFmpeg arguments to decode a numbered DPX, EXR or TIFF image sequence
 * (staged as sequential files matching `inputPattern`, e.g. `/tmp/seq/frame_%06d.dpx`) into a
 * frame-accurate intra-coded video stream at exact `frameRate` for preview, export and the
 * bundled worker.
 */
export function buildImageSequenceFfmpegArgs(options: {
  inputPattern: string;
  outputPath: string;
  format: ImageSequenceFormat;
  frameRate: ImageSequenceFrameRate;
  startNumber?: number;
  highBitDepth?: boolean;
  exrGamma?: number;
}): string[] {
  if (!isValidImageSequenceFrameRate(options.frameRate)) {
    throw new Error('Invalid image-sequence frame rate');
  }
  const rate = `${options.frameRate.num}/${options.frameRate.den}`;
  const startNumber = options.startNumber ?? 0;
  // DPX and EXR are commonly 10/12/16-bit cinema formats; preserve 10-bit unless explicitly 8-bit.
  const use10Bit = options.highBitDepth ?? (options.format === 'dpx' || options.format === 'exr');
  const pixFmt = use10Bit ? 'yuv420p10le' : 'yuv420p';
  const inputArgs: string[] = ['-nostdin', '-v', 'error', '-y', '-xerror'];
  if (options.format === 'exr') {
    // OpenEXR frames are scene-linear; apply display gamma on decode so SDR preview/export is not crushed.
    inputArgs.push('-apply_trc', options.exrGamma ? 'gamma' : 'iec61966_2_1');
  }
  inputArgs.push('-framerate', rate, '-start_number', String(startNumber), '-i', options.inputPattern);
  return [
    ...inputArgs,
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '12',
    '-bf',
    '0',
    '-g',
    '1',
    '-pix_fmt',
    pixFmt,
    '-r',
    rate,
    '-movflags',
    '+faststart',
    options.outputPath,
  ];
}

/**
 * Build deterministic FFmpeg arguments to decode a single DPX, EXR or TIFF frame to PNG for
 * exact-frame preview.
 */
export function buildImageSequencePreviewFrameArgs(options: {
  framePath: string;
  outputPath: string;
  format: ImageSequenceFormat;
  width?: number;
  height?: number;
}): string[] {
  const args: string[] = ['-nostdin', '-v', 'error', '-y', '-xerror'];
  if (options.format === 'exr') {
    args.push('-apply_trc', 'iec61966_2_1');
  }
  args.push('-i', options.framePath);
  if (options.width && options.height) {
    args.push(
      '-vf',
      `scale=${Math.max(2, Math.round(options.width))}:${Math.max(2, Math.round(options.height))}:force_original_aspect_ratio=decrease`,
    );
  }
  args.push('-frames:v', '1', '-pix_fmt', 'rgb24', options.outputPath);
  return args;
}

/** Validate a serialized Studio image-sequence manifest object. */
export function parseImageSequenceManifest(value: unknown): StudioImageSequenceManifest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Image-sequence manifest must be an object');
  }
  const candidate = value as Partial<StudioImageSequenceManifest>;
  if (candidate.version !== 1) {
    throw new Error('Unsupported image-sequence manifest version');
  }
  if (candidate.format !== 'dpx' && candidate.format !== 'exr' && candidate.format !== 'tiff') {
    throw new Error('Image-sequence format must be dpx, exr or tiff');
  }
  if (!isValidImageSequenceFrameRate(candidate.frameRate)) {
    throw new Error('Image-sequence frameRate must be a valid positive rational');
  }
  if (!Array.isArray(candidate.frames) || candidate.frames.length === 0) {
    throw new Error('Image-sequence manifest must list at least one frame');
  }
  if (candidate.frames.length > STUDIO_IMAGE_SEQUENCE_MAX_FRAMES) {
    throw new Error(`Image-sequence manifest exceeds ${STUDIO_IMAGE_SEQUENCE_MAX_FRAMES} frames`);
  }
  const seenNumbers = new Set<number>();
  const frames: StudioImageSequenceManifest['frames'] = [];
  for (const frame of candidate.frames) {
    if (
      !frame ||
      typeof frame !== 'object' ||
      typeof frame.importId !== 'string' ||
      frame.importId.length === 0 ||
      typeof frame.frameNumber !== 'number' ||
      !Number.isSafeInteger(frame.frameNumber) ||
      frame.frameNumber < 0
    ) {
      throw new Error('Image-sequence frame entry is invalid');
    }
    if (seenNumbers.has(frame.frameNumber)) {
      throw new Error(`Duplicate frame number ${frame.frameNumber}`);
    }
    seenNumbers.add(frame.frameNumber);
    frames.push({
      frameNumber: frame.frameNumber,
      importId: frame.importId,
      ...(typeof frame.fileName === 'string' && frame.fileName.length > 0 && { fileName: frame.fileName }),
    });
  }
  frames.sort((a, b) => a.frameNumber - b.frameNumber);
  return {
    version: 1,
    format: candidate.format,
    frameRate: { num: candidate.frameRate.num, den: candidate.frameRate.den },
    startFrame: frames[0].frameNumber,
    frameCount: frames.length,
    frames,
  };
}
