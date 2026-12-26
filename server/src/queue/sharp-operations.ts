/* Relative imports keep the isolated worker free of application alias loaders. */
/* eslint-disable no-restricted-imports */
import { createHash } from 'node:crypto';
import { open, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import sharp, { type Sharp, type Stats } from 'sharp';
import { compose, flipX, flipY, identity, rotate } from 'transformation-matrix';
// Standalone Node child has no application alias loader.

import { extractPalette } from '../utils/asset-palette.js';
import { applyDevelopCleanup } from '../utils/develop-cleanup.js';
import { perspectiveFor, warpPerspective } from '../utils/develop-perspective.js';
import {
  developRenderArtifacts,
  isActiveMask,
  planDevelopGeometry,
  softenLocalContrast,
} from '../utils/develop-recipe.js';
import { FONT_SPECIMEN } from '../utils/font-specimen.js';
import { JPEG_EOI, type JpegRepairResult, jpegRepairCandidates } from '../utils/jpeg-repair.js';
import { HASH_GRID } from '../utils/video-fingerprint.js';
import {
  applyHdrDevelopDetail,
  applyHdrDevelopMasks,
  applyHdrDevelopTone,
  linearizeDevelopFill,
  transformHdrGeometry,
} from './image-hdr-develop.js';
import { hdrHistogram } from './image-hdr-histogram.js';
import { hdrRenditionTarget, resizeHdrImage } from './image-hdr-pixels.js';
import { type LinearHdrImage, type PairedHdrImage, imageHdrInput, imageHdrOperation } from './image-hdr.js';
import { SharpDecodeError, SharpResourceLimitError, sharpPayloadBytes } from './sharp-protocol.js';

import type { KnownAssetDevelopRecipe } from 'src/dtos/asset-develop.dto.js';
import type { AssetEditActionItem } from 'src/dtos/editing.dto.js';
import type { ImageEncodingInfo } from 'src/dtos/image-encoding.dto.js';
import type { ImageFormat } from 'src/enum.js';
import type {
  DecodeToBufferOptions,
  GenerateThumbhashOptions,
  GenerateThumbnailOptions,
  ImageDimensions,
  RawImageInfo,
  StillRung,
} from 'src/types.js';
import type { DevelopBitmap, DevelopLinearFill } from 'src/utils/develop-cleanup.js';
import type { DevelopDetailPlan, DevelopGeometryPlan } from 'src/utils/develop-recipe.js';
import type { ScanCropRect } from 'src/utils/scan-split.js';

/** Recipe projection and owner-verified artifacts supplied by the existing Develop admission. */
export type HdrDevelopRender = {
  recipe: KnownAssetDevelopRecipe;
  seed: number;
  masks: Record<string, DevelopBitmap>;
  fills: Record<string, DevelopBitmap>;
};
export type HdrRenditionOutput = {
  path: string;
  size?: number;
  dynamicRange?: 'hdr' | 'sdr';
  format?: 'jpeg' | 'heic';
  histogram?: boolean;
  /** A library copy with no `size` shrinks to what the surface budget holds, instead of failing. */
  fit?: boolean;
};

export type ImageQualityStats = {
  mean: number;
  contrast: number;
  entropy: number;
  sharpness: number;
  thumbnailScore: number;
};

export type ThumbnailOutput = {
  path: string;
  options: Pick<GenerateThumbnailOptions, 'format' | 'quality' | 'progressive' | 'size'>;
};

export type PersonThumbnailOptions = {
  box: { x1: number; y1: number; x2: number; y2: number };
  oldWidth: number;
  oldHeight: number;
  format: ImageFormat;
  quality: number;
  size: number;
  zoom?: number;
};

export const computePersonThumbnailCrop = (
  dims: { old: ImageDimensions; new: ImageDimensions },
  box: { x1: number; y1: number; x2: number; y2: number },
  zoom = 1.1,
) => {
  // face bounding boxes can spill outside the image dimensions
  const clampedX1 = Math.min(Math.max(box.x1, 0), dims.old.width);
  const clampedY1 = Math.min(Math.max(box.y1, 0), dims.old.height);
  const clampedX2 = Math.min(Math.max(box.x2, 0), dims.old.width);
  const clampedY2 = Math.min(Math.max(box.y2, 0), dims.old.height);

  const widthScale = dims.new.width / dims.old.width;
  const heightScale = dims.new.height / dims.old.height;

  const halfWidth = (widthScale * (clampedX2 - clampedX1)) / 2;
  const halfHeight = (heightScale * (clampedY2 - clampedY1)) / 2;

  const middleX = Math.round(widthScale * clampedX1 + halfWidth);
  const middleY = Math.round(heightScale * clampedY1 + halfHeight);

  const targetHalfSize = Math.floor(Math.max(halfWidth, halfHeight) * zoom);

  // get the longest distance from the center of the image without overflowing
  const newHalfSize = Math.min(
    middleX - Math.max(0, middleX - targetHalfSize),
    middleY - Math.max(0, middleY - targetHalfSize),
    Math.min(dims.new.width - 1, middleX + targetHalfSize) - middleX,
    Math.min(dims.new.height - 1, middleY + targetHalfSize) - middleY,
  );

  return {
    x: middleX - newHalfSize,
    y: middleY - newHalfSize,
    width: newHalfSize * 2,
    height: newHalfSize * 2,
  };
};

// Kept local so the subprocess loads no application services, database or decorators.
const ORIENTATION_TO_SHARP_ROTATION: Record<number, { angle: number; flip?: boolean; flop?: boolean }> = {
  1: { angle: 0 },
  2: { angle: 0, flop: true },
  3: { angle: 180 },
  4: { angle: 180, flop: true },
  5: { angle: 270, flip: true },
  6: { angle: 90 },
  7: { angle: 90, flip: true },
  8: { angle: 270 },
};

// FL-1356: names a JPEG goes by. Kept local: the child loads no application modules.
const JPEG_NAME = /\.(?:jpe?g|jpe|jfif?|jif|pjpe?g|pjp|jps|mpo|insp)$/i;
const JPEG_START = Buffer.from([0xff, 0xd8, 0xff]);

/** Pure native image operations. Production callers execute these only in sharp-worker. */
/** FL-1359: the words on a font's specimen picture are fitted inside this margin. */
const FONT_SPECIMEN_MARGIN = 140;

export class SharpOperations {
  constructor(
    private readonly maxPixels = 200_000_000,
    private readonly progress: () => void = () => {},
    private readonly maxBytes = 1024 ** 3,
  ) {}

  getHdrCodecCapabilities() {
    return imageHdrOperation((codec) => {
      const capabilities = codec.capabilities();
      try {
        const pixels = new Float32Array(16 * 16 * 4).fill(1);
        const encoded = codec.encodeHeic(
          Buffer.from(pixels.buffer, pixels.byteOffset, pixels.byteLength),
          16,
          16,
          0,
          this.maxPixels,
          this.maxBytes,
        );
        const result = codec.inspect(encoded, this.maxPixels, this.maxBytes);
        capabilities.heicPqEncoder = result.bitDepth === 10 && result.transfer === 16 && result.codec === 'hevc';
      } catch {
        capabilities.heicPqEncoder = false;
      }
      return capabilities;
    });
  }

  async inspectImageEncoding(input: string | Buffer) {
    const bytes = await imageHdrInput(input, this.maxBytes);
    return imageHdrOperation((codec) => codec.inspect(bytes, this.maxPixels, this.maxBytes));
  }

  /** A checksum-bound still conversion within the existing isolated image worker. */
  async exportPhotoStill(
    input: string,
    output: string,
    format: 'sdr-jpeg' | 'hdr-jpeg' | 'hdr-heic',
    checksum: Buffer,
  ): Promise<void> {
    if (
      !['sdr-jpeg', 'hdr-jpeg', 'hdr-heic'].includes(format) ||
      !Buffer.isBuffer(checksum) ||
      ![20, 32].includes(checksum.length) ||
      resolve(input) === resolve(output)
    )
      throw new Error('INVALID_PHOTO_EXPORT');
    const bytes = await imageHdrInput(input, this.maxBytes);
    try {
      const digest = createHash(checksum.length === 32 ? 'sha256' : 'sha1')
        .update(bytes)
        .digest();
      if (!digest.equals(checksum)) throw new Error('IMAGE_SOURCE_CHANGED');
      const encoding = await this.inspectImageEncoding(bytes);
      if (
        encoding.dynamicRange === 'hdr' &&
        !encoding.reconstructionAvailable &&
        !(
          format === 'sdr-jpeg' &&
          encoding.container === 'jpeg' &&
          encoding.fallbackReason === 'hdr-profile-unsupported'
        )
      )
        throw new Error('HDR_RECONSTRUCTION_UNAVAILABLE');
      const metadata = await sharp(bytes, {
        limitInputPixels: this.maxPixels,
        failOn: 'error',
        animated: true,
      }).metadata();
      if ((metadata.pages ?? 1) !== 1) throw new Error('ANIMATED_IMAGE_UNSUPPORTED');
      if (!metadata.width || !metadata.height || metadata.width * metadata.height * 64 + bytes.length > this.maxBytes)
        throw new SharpResourceLimitError('still export exceeds the combined surface budget');
      this.progress();
      if (format !== 'sdr-jpeg' || (encoding.dynamicRange === 'hdr' && encoding.reconstructionAvailable)) {
        await this.generateHdrRenditions(bytes, [
          {
            path: output,
            dynamicRange: format === 'sdr-jpeg' ? 'sdr' : 'hdr',
            format: format === 'hdr-heic' ? 'heic' : 'jpeg',
          },
        ]);
      } else {
        await this.writeStrippedStill(bytes, output, 'jpeg', 'srgb');
      }
    } finally {
      bytes.fill(0);
    }
  }

  async decodeHdrImage(input: string | Buffer, preserveSdrBaseline = false) {
    const bytes = await imageHdrInput(input, this.maxBytes);
    return imageHdrOperation((codec) =>
      preserveSdrBaseline
        ? codec.decodePaired(bytes, this.maxPixels, this.maxBytes)
        : codec.decode(bytes, this.maxPixels, this.maxBytes),
    );
  }

  encodeHdrImage(image: LinearHdrImage | PairedHdrImage, format: 'jpeg' | 'heic' = 'jpeg') {
    // Advanced IPC may reconstruct a Buffer at an unaligned byte offset. Native float
    // access requires alignment; include the retained input in the temporary-copy budget.
    const copy = image.data.byteOffset % Float32Array.BYTES_PER_ELEMENT !== 0;
    if (copy && (image.data.length % 4 !== 0 || image.data.length * 5 > this.maxBytes)) {
      throw new SharpResourceLimitError('HDR alignment copy exceeds the image worker budget');
    }
    const data = copy ? Buffer.from(new ArrayBuffer(image.data.length)) : image.data;
    if (copy) image.data.copy(data);
    try {
      return imageHdrOperation((codec) =>
        format === 'heic'
          ? codec.encodeHeic(data, image.width, image.height, image.gamut, this.maxPixels, this.maxBytes)
          : 'sdr' in image
            ? codec.encodePaired(
                data,
                image.width,
                image.height,
                image.gamut,
                this.maxPixels,
                this.maxBytes,
                image.sdr,
                image.sdrGamut,
              )
            : codec.encode(data, image.width, image.height, image.gamut, this.maxPixels, this.maxBytes),
      );
    } finally {
      if (copy) data.fill(0);
    }
  }

  async generateHdrRenditions(
    input: string | Buffer,
    outputs: HdrRenditionOutput[],
    develop?: HdrDevelopRender,
    checksum?: Buffer,
  ) {
    if (
      outputs.length === 0 ||
      outputs.length > (develop ? 4 : 2) ||
      new Set(outputs.map(({ path }) => resolve(path))).size !== outputs.length
    ) {
      throw new Error('INVALID_HDR_OUTPUTS');
    }
    for (const { path, size, dynamicRange, format } of outputs) {
      if (typeof input === 'string' && resolve(path) === resolve(input))
        throw new Error('Cannot overwrite original media');
      if (size !== undefined && (!Number.isSafeInteger(size) || size < 1)) throw new Error('INVALID_HDR_OUTPUT_SIZE');
      if (dynamicRange !== undefined && dynamicRange !== 'hdr' && dynamicRange !== 'sdr')
        throw new Error('INVALID_HDR_DYNAMIC_RANGE');
      if (
        (format !== undefined && format !== 'jpeg' && format !== 'heic') ||
        (format === 'heic' && dynamicRange === 'sdr')
      )
        throw new Error('INVALID_HDR_OUTPUT_FORMAT');
    }
    let bytes = await imageHdrInput(input, this.maxBytes);
    if (checksum !== undefined) {
      // Bind the exact decoded snapshot, including replacements after the caller's file checks.
      if (!Buffer.isBuffer(checksum) || ![20, 32].includes(checksum.length))
        throw new Error('INVALID_HDR_SOURCE_CHECKSUM');
      if (
        !createHash(checksum.length === 32 ? 'sha256' : 'sha1')
          .update(bytes)
          .digest()
          .equals(checksum)
      )
        throw new Error('IMAGE_SOURCE_CHANGED');
    }
    const encoding = imageHdrOperation((codec) => codec.inspect(bytes, this.maxPixels, this.maxBytes));
    if (encoding.dynamicRange !== 'hdr' || !encoding.reconstructionAvailable)
      throw new Error('HDR_RECONSTRUCTION_UNAVAILABLE');
    const artifactBytes = develop
      ? [...Object.values(develop.masks), ...Object.values(develop.fills)].reduce(
          (total, bitmap) => total + bitmap.data.byteLength,
          0,
        )
      : 0;
    const decodeBudget = this.maxBytes - artifactBytes - bytes.length;
    if (decodeBudget <= 0) throw new SharpResourceLimitError('HDR artifacts exceed the combined surface budget');
    const authored = !develop && encoding.gainMap !== 'none' && outputs.some(({ format }) => format !== 'heic');
    let source = imageHdrOperation<LinearHdrImage | PairedHdrImage>((codec) =>
      authored
        ? codec.decodePaired(bytes, this.maxPixels, decodeBudget)
        : codec.decode(bytes, this.maxPixels, decodeBudget),
    );
    // Compressed input read from a path is not needed after decode; caller-owned Buffers stay retained.
    if (!Buffer.isBuffer(input)) bytes = Buffer.alloc(0);
    this.progress();
    let retainedEditBytes = 0;
    if (develop) {
      const { recipe } = develop;
      const needed = developRenderArtifacts(recipe);
      const masks = new Map(Object.entries(develop.masks));
      const fills = new Map<string, DevelopLinearFill>();
      if (needed.mask.some((id) => !masks.has(id)) || needed.fill.some((id) => !develop.fills[id])) {
        throw new Error('MISSING_DEVELOP_ARTIFACT');
      }
      const maskBytes = Object.values(develop.masks).reduce((total, bitmap) => total + bitmap.data.byteLength, 0);
      let fillBytes = 0;
      for (const id of needed.fill) {
        const fill = linearizeDevelopFill(
          develop.fills[id],
          source.gamut,
          this.maxBytes -
            bytes.length -
            artifactBytes -
            source.data.length -
            fillBytes +
            develop.fills[id].data.byteLength,
        );
        fills.set(id, fill);
        fillBytes += fill.data.byteLength;
      }
      const available = this.maxBytes - bytes.length - artifactBytes - fillBytes;
      const pixels = new Float32Array(source.data.buffer, source.data.byteOffset, source.data.length / 4);
      applyDevelopCleanup(
        pixels,
        { width: source.width, height: source.height, channels: 4 },
        recipe.cleanup,
        fills,
        available,
      );
      const plan = planDevelopGeometry(recipe, source.width, source.height);
      retainedEditBytes = source.data.length + artifactBytes + fillBytes;
      source = transformHdrGeometry(source, plan, available);
      this.progress();
      applyHdrDevelopTone(source, recipe, develop.seed);
      applyHdrDevelopMasks(
        source,
        recipe.masks,
        plan,
        this.maxBytes - bytes.length - retainedEditBytes + maskBytes,
        masks,
      );
      // Coverage caches remain reachable through the recipe while detail and encoding run.
      retainedEditBytes +=
        (pixels.byteLength / 4) *
        recipe.masks.filter((mask) => isActiveMask(mask) && (mask.kind === 'brush' || !!mask.strokes?.length)).length;
      applyHdrDevelopDetail(source, recipe, this.maxBytes - bytes.length - retainedEditBytes);
      this.progress();
    }
    const written: string[] = [];
    const results = [];
    try {
      for (const { path, size, dynamicRange = 'hdr', histogram, format = 'jpeg', fit } of outputs) {
        const longest = Math.max(source.width, source.height);
        const sourceBytes = source.data.length + ('sdr' in source ? source.sdr.length : 0);
        const target = hdrRenditionTarget({
          width: source.width,
          height: source.height,
          size,
          // an edit or an export keeps its exact size or fails
          fit: !!fit && !develop,
          retained: bytes.length + retainedEditBytes + sourceBytes,
          sourceBytes,
          perPixel: 'sdr' in source ? 68 : 64,
          maxBytes: this.maxBytes,
        });
        const image = resizeHdrImage(source, target, this.maxBytes);
        let encoded = this.encodeHdrImage(image, format);
        if (dynamicRange === 'sdr') {
          // The qualified encoder's paired tone mapper owns the SDR baseline. Re-encode its base
          // to remove gain-map metadata and embed an explicit compatible sRGB profile.
          encoded = await sharp(encoded, { limitInputPixels: this.maxPixels })
            .withIccProfile('srgb')
            .jpeg({ quality: 95, chromaSubsampling: '4:4:4' })
            .toBuffer();
        }
        const inspected = imageHdrOperation((codec) => codec.inspect(encoded, this.maxPixels, this.maxBytes));
        const dimensions =
          dynamicRange === 'sdr' ? await sharp(encoded, { limitInputPixels: this.maxPixels }).metadata() : inspected;
        const metadata: ImageEncodingInfo = { ...inspected, width: dimensions.width, height: dimensions.height };
        if (
          (dynamicRange === 'hdr' && (!metadata.reconstructionAvailable || metadata.dynamicRange !== 'hdr')) ||
          (dynamicRange === 'sdr' && metadata.dynamicRange !== 'sdr') ||
          (format === 'heic' && (metadata.bitDepth !== 10 || metadata.transfer !== 16 || metadata.codec !== 'hevc')) ||
          metadata.width !== image.width ||
          metadata.height !== image.height
        )
          throw new Error('INVALID_HDR_RENDITION');
        // Attempt paths belong to the existing lease. Never replace a previously published output.
        const file = await open(path, 'wx');
        written.push(path);
        try {
          await file.writeFile(encoded);
        } finally {
          await file.close();
        }
        results.push({
          path,
          width: image.width,
          height: image.height,
          gamut: dynamicRange === 'sdr' ? 0 : image.gamut,
          encoding: metadata,
          ...(target < longest && size === undefined && { fitted: true }),
          ...(histogram && { histogram: hdrHistogram(image) }),
        });
        this.progress();
      }
      return results;
    } catch (error) {
      await Promise.allSettled(written.map((path) => rm(path, { force: true })));
      throw error;
    }
  }

  /**
   * FL-1356: the libvips rungs of the still ladder. A strict decode first; when it complains, the same file
   * read leniently (`FRAMELEAF_PROCESS_INVALID_IMAGES` only skips the strict try); then, for a JPEG that
   * does not begin with its start marker, the picture behind the junk. `rung` says which one opened it.
   * The other decoders, which run as their own programs, are tried by the media repository.
   */
  async decodeImage(input: string | Buffer, options: DecodeToBufferOptions) {
    const decode = (source: string | Buffer, processInvalidImages: boolean) =>
      this.getImageDecodingPipeline(source, { ...options, processInvalidImages })
        .raw()
        .toBuffer({ resolveWithObject: true });
    const lenient = async () => ({ ...(await decode(input, true)), rung: 'lenient' as StillRung });
    if (options.processInvalidImages) {
      return lenient();
    }
    try {
      return { ...(await decode(input, false)), rung: 'strict' as StillRung };
    } catch (error) {
      // Raw pixels have no second reading, and a picture over the pixel limit is not a decoder complaint.
      if (
        options.ladder === 'strict' ||
        options.raw ||
        (error instanceof Error && error.message.includes('Input image exceeds pixel limit'))
      ) {
        throw error;
      }
      try {
        return await lenient();
      } catch {
        const picture =
          typeof input === 'string' && JPEG_NAME.test(input)
            ? await this.jpegBehindJunk(input).catch(() => null)
            : null;
        if (!picture) {
          throw error;
        }
        return { ...(await decode(picture, true)), rung: 'lenient' as StillRung };
      }
    }
  }

  /**
   * The JPEG that starts within the first mebibyte of a file whose first bytes are something else. Only
   * junk may come before it: when an Exif or JFIF-extension header does, the file's own start is damaged
   * and the marker found is the small preview inside that header, which is not the picture.
   */
  private async jpegBehindJunk(input: string): Promise<Buffer | null> {
    const bytes = await imageHdrInput(input, this.maxBytes);
    const start = bytes.subarray(0, 1024 * 1024).indexOf(JPEG_START);
    if (start <= 0) {
      return null;
    }
    const before = bytes.subarray(0, start);
    return before.includes('Exif\0') || before.includes('JFXX\0') ? null : bytes.subarray(start);
  }

  async extractAssetPalette(input: string | Buffer, options: DecodeToBufferOptions) {
    if (options.colorspace !== 'srgb') throw new Error('Palette output must be sRGB');
    const bytes = await imageHdrInput(input, this.maxBytes);
    const metadata =
      options.raw ?? (await sharp(bytes, { limitInputPixels: this.maxPixels, failOn: 'error' }).metadata());
    const { width, height } = metadata;
    if (!width || !height || width * height > this.maxPixels || width * height * 4 + bytes.length > this.maxBytes) {
      throw new SharpResourceLimitError('palette source exceeds the decoded surface budget');
    }
    this.progress();
    const decode = (processInvalidImages: boolean) =>
      this.getImageDecodingPipeline(bytes, { ...options, size: undefined, processInvalidImages })
        .resize(256, 256, { fit: 'inside', withoutEnlargement: true })
        .ensureAlpha()
        .toColourspace('srgb')
        .raw()
        .toBuffer({ resolveWithObject: true });
    // The thumbnail job reads a file leniently when the strict read complains (`decodeImage`), so a transparent
    // PNG that is cut short has a preview. Its colours are read the same way, not failed as "libpng read error".
    const { data, info } = await decode(false).catch(() => decode(true));
    this.progress();
    return {
      swatches: extractPalette(data, info.width, info.height),
      hasTransparency: data.some((alpha, index) => index % 4 === 3 && alpha < 255),
    };
  }

  async generateImageThumbnails(
    input: string | Buffer,
    decode: DecodeToBufferOptions,
    {
      outputs,
      edits,
      checkTransparency,
      qualityFrom,
    }: {
      outputs: ThumbnailOutput[];
      edits: AssetEditActionItem[];
      checkTransparency: boolean;
      /** The written output (the preview) whose optical quality is measured, as the Best Photos job would. */
      qualityFrom?: string;
    },
  ) {
    const decoded = await this.decodeImage(input, decode).catch((error: unknown) => {
      throw new SharpDecodeError(error instanceof Error ? error.message : String(error));
    });
    // Retain the previous decoded-buffer ceiling even though pixels no longer cross IPC.
    if (sharpPayloadBytes(decoded) > this.maxBytes) {
      throw new SharpResourceLimitError('decoded buffer is too large');
    }
    this.progress();
    const { data, info } = decoded;
    const isTransparent = checkTransparency ? info.channels === 2 || info.channels === 4 : false;
    const base = { colorspace: decode.colorspace, processInvalidImages: false, raw: info, edits };
    const thumbhash = await this.generateThumbhash(data, base);
    this.progress();
    // One child owns every output. No sibling can keep writing after failure or cancellation.
    for (const { path, options } of outputs) {
      await this.generateThumbnail(data, { ...options, ...base }, path);
      this.progress();
    }
    // The palette comes from the decoded buffer and saves AssetPaletteExtract its own decode. Only sRGB: a Display P3
    // buffer holds P3 numbers, and stored as sRGB they are the wrong colours for good (a ready palette is not redone).
    const canExtractInline =
      decode.colorspace === 'srgb' &&
      info.width > 0 &&
      info.height > 0 &&
      data.length >= info.width * info.height * info.channels;
    const palette = canExtractInline ? await this.extractPaletteFromDecoded(data, base).catch(() => {}) : undefined;
    // Quality is read from the preview just written: the size the score thresholds are set for, with the edits in it.
    const quality = qualityFrom ? await this.measureImageQuality(qualityFrom).catch(() => {}) : undefined;
    const result: {
      info: RawImageInfo;
      thumbhash: Buffer;
      isTransparent: boolean;
      rung: StillRung;
      palette?: { swatches: ReturnType<typeof extractPalette>; hasTransparency: boolean };
      quality?: ImageQualityStats;
    } = {
      info: this.toRawInfo(info),
      thumbhash,
      isTransparent,
      rung: decoded.rung,
    };
    if (palette) result.palette = palette;
    if (quality) result.quality = quality;
    return result;
  }

  private async extractPaletteFromDecoded(data: Buffer, options: DecodeToBufferOptions) {
    const { data: rgba, info } = await this.getImageDecodingPipeline(data, { ...options, size: undefined })
      .resize(256, 256, { fit: 'inside', withoutEnlargement: true })
      .ensureAlpha()
      .toColourspace('srgb')
      .raw()
      .toBuffer({ resolveWithObject: true });
    return {
      swatches: extractPalette(rgba, info.width, info.height),
      hasTransparency: rgba.some((alpha, index) => index % 4 === 3 && alpha < 255),
    };
  }

  async generatePersonThumbnail(
    input: string | Buffer,
    decode: DecodeToBufferOptions,
    options: PersonThumbnailOptions,
    output: string,
  ): Promise<{ rung: StillRung }> {
    const decoded = await this.decodeImage(input, decode).catch((error: unknown) => {
      throw new SharpDecodeError(error instanceof Error ? error.message : String(error));
    });
    if (sharpPayloadBytes(decoded) > this.maxBytes) {
      throw new SharpResourceLimitError('decoded buffer is too large');
    }
    this.progress();
    const { data, info } = decoded;
    const crop = computePersonThumbnailCrop(
      { old: { width: options.oldWidth, height: options.oldHeight }, new: { width: info.width, height: info.height } },
      options.box,
      options.zoom ?? 1.1,
    );
    await this.generateThumbnail(
      data,
      {
        colorspace: decode.colorspace,
        format: options.format,
        raw: info,
        quality: options.quality,
        progressive: false,
        processInvalidImages: false,
        size: options.size,
        edits: [{ action: 'crop' as Extract<AssetEditActionItem, { action: 'crop' }>['action'], parameters: crop }],
      },
      output,
    );
    this.progress();
    return { rung: decoded.rung };
  }

  applyEdits(pipeline: Sharp, edits: AssetEditActionItem[]): Sharp {
    const crop = edits.find((edit) => edit.action === 'crop');
    if (crop) {
      pipeline = pipeline.extract({
        left: Math.round(crop.parameters.x),
        top: Math.round(crop.parameters.y),
        width: Math.round(crop.parameters.width),
        height: Math.round(crop.parameters.height),
      });
    }

    const affineEditOperations = edits.filter((edit) => edit.action !== 'crop');
    if (affineEditOperations.length > 0) {
      const { a, b, c, d } = compose(
        identity(),
        ...affineEditOperations.map((edit) => {
          if (edit.action === 'rotate') {
            return rotate((-edit.parameters.angle * Math.PI) / 180);
          }
          if (edit.action === 'mirror') {
            return edit.parameters.axis === 'horizontal' ? flipY() : flipX();
          }
          return identity();
        }),
      );
      pipeline = pipeline.affine([
        [a, b],
        [c, d],
      ]);
    }

    return pipeline;
  }

  async generateThumbnail(input: string | Buffer, options: GenerateThumbnailOptions, output: string): Promise<void> {
    await this.getImageDecodingPipeline(input, options)
      .toFormat(options.format, {
        quality: options.quality,
        // this is default in libvips (except the threshold is 90), but we need to set it manually in sharp
        chromaSubsampling: options.quality >= 80 ? '4:4:4' : '4:2:0',
        progressive: options.progressive,
      })
      .toFile(output);
  }

  /**
   * FL-163: the copy of a photo that may leave this server for Frameleaf Cloud. The preview is decoded and
   * written again as a JPEG; sharp keeps no EXIF, XMP or IPTC unless asked to (`keepExif`,
   * `withMetadata`), so the capture location, camera, dates and every other tag stay here. Colours are
   * converted to sRGB and only the sRGB profile is embedded: the preview's own ICC profile is not kept,
   * because it could identify the device and a description model reads sRGB anyway.
   */
  async writeCloudUpload(input: string, output: string): Promise<void> {
    await sharp(input, { failOn: 'error', limitInputPixels: this.maxPixels })
      .rotate()
      .withIccProfile('srgb')
      .jpeg({ quality: 90, chromaSubsampling: '4:4:4', progressive: false })
      .toFile(output);
  }

  /**
   * Library Care: repair a damaged JPEG into `output`, with a small `preview` to show before it is used.
   *
   * Every candidate from `jpegRepairCandidates` is decoded strictly first, where its bytes are kept as
   * they are (`lossless`: the picture is untouched, only bytes around it changed); otherwise leniently,
   * where whatever decodes is written again as a JPEG with the original's metadata (`rebuilt`: a lost
   * part shows grey). A candidate that still fails is cut short before its damage and tried again.
   * The largest picture wins; at the same size a strict decode, then the earlier candidate. When only a
   * much smaller picture decodes, it is the embedded preview (`preview`). A file with no JPEG in it that
   * decodes as another format is converted (`converted`).
   */
  async repairJpeg(input: string, output: string, preview: string, metadataSource: string): Promise<JpegRepairResult> {
    const bytes = await imageHdrInput(input, this.maxBytes);
    const found = jpegRepairCandidates(bytes);
    // libvips stops reading a JPEG after a few hundred decoder warnings unless told not to. Old cameras
    // write files that warn at every restart marker and still show whole; stopped there, the picture
    // reads as damaged past repair and only a cut-down half of it "decodes".
    const whole = { limitInputPixels: this.maxPixels, unlimited: true };
    const decode = async (candidate: Buffer, strict: boolean) => {
      try {
        const image = sharp(candidate, { failOn: strict ? 'warning' : 'none', ...whole });
        const { width, height } = await image.metadata();
        // metadata reads the header only; the pixels must decode too (small, so memory stays low)
        await image.clone().resize(256, 256, { fit: 'inside' }).raw().toBuffer();
        return width && height ? { bytes: candidate, strict, width, height } : undefined;
      } catch {
        return;
      }
    };
    type Decoded = NonNullable<Awaited<ReturnType<typeof decode>>>;
    let best: Decoded | undefined;
    const consider = (decoded?: Decoded) => {
      const area = (item: Decoded) => item.width * item.height;
      if (
        decoded &&
        (!best || area(decoded) > area(best) || (area(decoded) === area(best) && decoded.strict && !best.strict))
      ) {
        best = decoded;
      }
      return !!decoded;
    };

    const failed: Buffer[] = [];
    for (const candidate of found.candidates) {
      if (!consider((await decode(candidate, true)) ?? (await decode(candidate, false)))) {
        failed.push(candidate);
      }
      this.progress();
    }
    const mainArea = found.width && found.height ? found.width * found.height : undefined;
    const small = (item?: Decoded) => !item || (mainArea !== undefined && item.width * item.height * 4 < mainArea);
    // damage the decoder cannot read past: cut the picture short before it and decode what is left
    for (const candidate of small(best) ? failed : []) {
      for (const share of [0.9, 0.75, 0.5, 0.25]) {
        const cut = Buffer.concat([candidate.subarray(0, Math.floor(candidate.length * share)), JPEG_EOI]);
        if (consider(await decode(cut, false))) {
          break;
        }
      }
      this.progress();
    }

    let converted = false;
    if (!best) {
      // no JPEG in it at all: it may be another format under a .jpg name
      best = await decode(bytes, false);
      converted = !!best;
    }
    if (!best) {
      throw new Error('JPEG_NOT_REPAIRABLE');
    }

    const lossless = best.strict && !converted;
    if (lossless) {
      await writeFile(output, best.bytes, { flag: 'wx' });
    } else {
      await sharp(best.bytes, { failOn: 'none', ...whole })
        .keepMetadata()
        .jpeg({ quality: 95, chromaSubsampling: '4:4:4' })
        .toFile(output);
    }
    await sharp(output, { failOn: 'none', ...whole })
      .rotate()
      .resize(1440, 1440, { fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 80 })
      .toFile(preview);
    const { exif, xmp, iptc } = await sharp(output).metadata();
    const kept = { EXIF: !!exif, XMP: !!xmp, IPTC: !!iptc };
    const metadataLost = found.metadata.filter((group) => !kept[group]);
    if (metadataLost.length > 0 && found.candidates.length > 0) {
      // the original's own header, readable by ExifTool, to copy the lost details from
      await writeFile(metadataSource, found.candidates[0], { flag: 'wx' });
    }
    const method = converted ? 'converted' : small(best) ? 'preview' : lossless ? 'lossless' : 'rebuilt';
    return {
      method,
      width: best.width,
      height: best.height,
      metadataLost,
      ...(method === 'rebuilt' && { percentSaved: await this.pictureSaved(best.bytes) }),
    };
  }

  /**
   * FL-1337: how much of a leniently decoded picture is really there. The decoder fills whatever comes
   * after a cut with flat mid-grey, so the rows above that fill are the part saved. Read small, row by
   * row in the file's own order, so a cut is always at the bottom.
   */
  async pictureSaved(bytes: string | Buffer): Promise<number> {
    const { data, info } = await sharp(bytes, { failOn: 'none', limitInputPixels: this.maxPixels, unlimited: true })
      .resize(64, 400, { fit: 'fill', kernel: 'nearest' })
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const row = info.width * info.channels;
    let filled = 0;
    while (filled < info.height) {
      const line = data.subarray((info.height - filled - 1) * row, (info.height - filled) * row);
      if (!line.every((value) => Math.abs(value - 128) <= 2)) {
        break;
      }
      filled++;
    }
    return Math.floor((100 * (info.height - filled)) / info.height);
  }

  /**
   * FL-162: a full-resolution copy of a still for work that runs on another machine (Frameleaf Cloud,
   * a restoration worker): the pixels as they are displayed (EXIF orientation applied) with the
   * original ICC colour profile kept, and no EXIF, XMP, IPTC or GPS at all. A JPEG stays a JPEG at
   * quality 98 without chroma subsampling; anything else is written as a lossless PNG.
   */
  /**
   * FL-826: a photo as a download JPEG: upright, in sRGB, flattened onto white (JPEG has no transparency),
   * at full size or fitted inside `maxEdge` without enlarging. Nothing of the source's metadata is kept;
   * the caller copies what the download may carry.
   */
  async renderDownloadJpeg(input: string, output: string, maxEdge: number | null): Promise<void> {
    if (resolve(input) === resolve(output) || (maxEdge !== null && (!Number.isSafeInteger(maxEdge) || maxEdge < 1)))
      throw new Error('INVALID_DOWNLOAD_RENDER');
    let image = sharp(input, { failOn: 'error', limitInputPixels: this.maxPixels }).rotate();
    if (maxEdge !== null) {
      image = image.resize(maxEdge, maxEdge, { fit: 'inside', withoutEnlargement: true });
    }
    await image
      .withIccProfile('srgb')
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: 92, chromaSubsampling: '4:4:4' })
      .toFile(output);
  }

  /**
   * FL-2415: decoded sRGB pixels as a photo at its best for a slide show. Flat ones get their full range of light
   * back and dark ones are lifted a little, both only part of the way, so candlelight stays candlelight; colours gain
   * a touch and edges are sharpened, not the noise in smooth areas.
   */
  async renderShowPhoto(input: Buffer, raw: RawImageInfo, output: string): Promise<void> {
    const { data: pixels, info } = await sharp(input, { raw, limitInputPixels: this.maxPixels })
      .flatten({ background: '#ffffff' })
      .raw()
      .toBuffer({ resolveWithObject: true });
    const { data: small } = await sharp(pixels, { raw: info, limitInputPixels: this.maxPixels })
      .resize(256, 256, { fit: 'inside' })
      .toColourspace('b-w')
      .raw()
      .toBuffer({ resolveWithObject: true });
    small.sort();
    const level = (part: number) => small[Math.floor(part * (small.length - 1))];
    const [darkest, middle, brightest] = [level(0.004), level(0.5), level(0.996)];
    const gain = 1 + (Math.min(1.5, 255 / Math.max(brightest - darkest, 1)) - 1) * 0.6;
    const stretch = (value: number) => Math.min(255, Math.max(0, (value - darkest * 0.6) * gain));
    const centre = Math.min(254, Math.max(1, stretch(middle))) / 255;
    const curve = centre < 0.35 ? Math.max(0.8, Math.log(0.35) / Math.log(centre)) : 1;
    const levels = Uint8Array.from({ length: 256 }, (_, value) => Math.round(255 * (stretch(value) / 255) ** curve));
    for (let index = 0; index < pixels.length; index++) {
      pixels[index] = levels[pixels[index]];
    }
    await sharp(pixels, { raw: info, limitInputPixels: this.maxPixels })
      .modulate({ saturation: 1.06 })
      .sharpen({ sigma: 0.9, m1: 0, m2: 1.6 })
      .withIccProfile('srgb')
      .jpeg({ quality: 88 })
      .toFile(output);
  }

  /**
   * FL-923: one print cut out of a flatbed scan at the scan's full resolution: the box around the turned
   * print is taken from the upright scan, turned straight (and by `rotation` quarter turns) with white where
   * the turn reaches past the scan, and its middle written as a JPEG (quality 95, no chroma subsampling) with
   * the scan's colour profile. Nothing else of the scan's metadata is kept. Returns the photo's size.
   */
  async renderScanCrop(input: string, output: string, rect: ScanCropRect, rotation: number): Promise<ImageDimensions> {
    const numbers = [rect.centerX, rect.centerY, rect.width, rect.height, rect.angle];
    if (
      resolve(input) === resolve(output) ||
      ![0, 90, 180, 270].includes(rotation) ||
      numbers.some((value) => !Number.isFinite(value)) ||
      rect.width < 1 ||
      rect.height < 1
    )
      throw new Error('INVALID_SCAN_CROP');
    const options = { failOn: 'error' as const, limitInputPixels: this.maxPixels };
    const scan = await this.getOrientedSize(input);
    const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));
    const radians = (rect.angle * Math.PI) / 180;
    const cos = Math.abs(Math.cos(radians));
    const sin = Math.abs(Math.sin(radians));
    // the upright box around the turned print, two pixels wider for the resampler, kept inside the scan
    const halfWidth = (rect.width * cos + rect.height * sin) / 2 + 2;
    const halfHeight = (rect.width * sin + rect.height * cos) / 2 + 2;
    const left = clamp(Math.floor(rect.centerX - halfWidth), 0, scan.width - 1);
    const top = clamp(Math.floor(rect.centerY - halfHeight), 0, scan.height - 1);
    const boxWidth = clamp(Math.ceil(rect.centerX + halfWidth), left + 1, scan.width) - left;
    const boxHeight = clamp(Math.ceil(rect.centerY + halfHeight), top + 1, scan.height) - top;
    // Each step is its own pipeline: sharp fixes the order of operations inside one, and an extract,
    // a turn and a second extract in one pipeline do not run in the order they are written.
    const box = await sharp(input, options)
      .rotate()
      .extract({ left, top, width: boxWidth, height: boxHeight })
      .keepIccProfile()
      .png({ compressionLevel: 0 })
      .toBuffer();
    this.progress();
    const turn = rotation - rect.angle;
    const turned = await sharp(box, options)
      .rotate(turn, { background: '#ffffff' })
      .keepIccProfile()
      .png({ compressionLevel: 0 })
      .toBuffer({ resolveWithObject: true });
    this.progress();
    // sharp turns about the middle of the box; the print's centre moves with it
    const turnRadians = (turn * Math.PI) / 180;
    const offsetX = rect.centerX - left - boxWidth / 2;
    const offsetY = rect.centerY - top - boxHeight / 2;
    const centerX = turned.info.width / 2 + offsetX * Math.cos(turnRadians) - offsetY * Math.sin(turnRadians);
    const centerY = turned.info.height / 2 + offsetX * Math.sin(turnRadians) + offsetY * Math.cos(turnRadians);
    const quarter = rotation === 90 || rotation === 270;
    const width = clamp(Math.round(quarter ? rect.height : rect.width), 1, turned.info.width);
    const height = clamp(Math.round(quarter ? rect.width : rect.height), 1, turned.info.height);
    await sharp(turned.data, options)
      .extract({
        left: clamp(Math.round(centerX - width / 2), 0, turned.info.width - width),
        top: clamp(Math.round(centerY - height / 2), 0, turned.info.height - height),
        width,
        height,
      })
      .flatten({ background: '#ffffff' })
      .keepIccProfile()
      .jpeg({ quality: 95, chromaSubsampling: '4:4:4' })
      .toFile(output);
    return { width, height };
  }

  async writeStrippedStill(
    input: string | Buffer,
    output: string,
    format: 'jpeg' | 'png',
    colorspace: 'preserve' | 'srgb' = 'preserve',
  ): Promise<void> {
    if (colorspace !== 'preserve' && colorspace !== 'srgb') throw new Error('INVALID_STILL_COLORSPACE');
    const decoded = sharp(input, { failOn: 'error', limitInputPixels: this.maxPixels }).rotate();
    const image = colorspace === 'srgb' ? decoded.withIccProfile('srgb') : decoded.keepIccProfile();
    const encoded = format === 'jpeg' ? image.jpeg({ quality: 98, chromaSubsampling: '4:4:4' }) : image.png();
    await encoded.toFile(output);
  }

  /**
   * Compose a set of input images into a single JPEG grid (left-to-right,
   * top-to-bottom). Cells are letterboxed to a fixed size on a black canvas
   * to keep aspect ratios intact. Used to feed multiple video frames through
   * the single-image describeImage() ML endpoint.
   */
  async composeImageGrid(
    inputs: string[],
    options: { cols: number; rows: number; cellSize: number; output: string },
  ): Promise<void> {
    const { cols, rows, cellSize, output } = options;
    const canvasWidth = cols * cellSize;
    const canvasHeight = rows * cellSize;

    const cells: Buffer[] = [];
    for (const path of inputs.slice(0, cols * rows)) {
      cells.push(
        await sharp(path, { limitInputPixels: this.maxPixels })
          .rotate()
          .resize(cellSize, cellSize, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 1 } })
          .toFormat('jpeg')
          .toBuffer(),
      );
      this.progress();
    }

    const composites = cells.map((buffer, index) => ({
      input: buffer,
      left: (index % cols) * cellSize,
      top: Math.floor(index / cols) * cellSize,
    }));

    await sharp({
      create: { width: canvasWidth, height: canvasHeight, channels: 3, background: { r: 0, g: 0, b: 0 } },
    })
      .composite(composites)
      .jpeg({ quality: 85, chromaSubsampling: '4:2:0', progressive: false })
      .toFile(output);
  }

  /**
   * Studio timeline filmstrip: lay frames of one video out left-to-right, top-to-bottom in equal
   * tiles of `tileWidth` x `tileHeight` (each frame cover-cropped to the tile) and encode the sheet
   * as JPEG or WebP. Inputs past `columns * rows` are ignored.
   */
  async composeFilmstrip(
    inputs: string[],
    options: {
      columns: number;
      rows: number;
      tileWidth: number;
      tileHeight: number;
      format: 'jpeg' | 'webp';
      quality: number;
      output: string;
    },
  ): Promise<void> {
    const { columns, rows, tileWidth, tileHeight, format, quality, output } = options;
    const composites = [];
    for (const [index, path] of inputs.slice(0, columns * rows).entries()) {
      const input = await sharp(path, { limitInputPixels: this.maxPixels })
        .resize(tileWidth, tileHeight, { fit: 'cover' })
        .removeAlpha()
        .raw()
        .toBuffer();
      composites.push({
        input,
        raw: { width: tileWidth, height: tileHeight, channels: 3 as const },
        left: (index % columns) * tileWidth,
        top: Math.floor(index / columns) * tileHeight,
      });
      this.progress();
    }

    const sheet = sharp({
      create: {
        width: columns * tileWidth,
        height: rows * tileHeight,
        channels: 3,
        background: { r: 0, g: 0, b: 0 },
      },
    }).composite(composites);
    await (
      format === 'webp'
        ? sheet.webp({ quality, effort: 2 })
        : sheet.jpeg({ quality, chromaSubsampling: '4:2:0', progressive: false })
    ).toFile(output);
  }

  /** FL-651: each filmstrip tile as the small grayscale grid its difference hash is made from. */
  async filmstripFrameGrids(
    input: string,
    tiles: Array<{ left: number; top: number; width: number; height: number }>,
  ): Promise<number[][]> {
    const sheet = await sharp(input, { limitInputPixels: this.maxPixels })
      .grayscale()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const raw = { width: sheet.info.width, height: sheet.info.height, channels: sheet.info.channels };
    const grids: number[][] = [];
    for (const tile of tiles) {
      const grid = await sharp(sheet.data, { raw })
        .extract(tile)
        .resize(HASH_GRID.width, HASH_GRID.height, { fit: 'fill' })
        .extractChannel(0)
        .raw()
        .toBuffer();
      grids.push([...grid]);
      this.progress();
    }
    return grids;
  }

  private getImageDecodingPipeline(input: string | Buffer, options: DecodeToBufferOptions) {
    let pipeline = sharp(input, {
      // some invalid images can still be processed by sharp, but we want to fail on them by default to avoid crashes
      failOn: options.processInvalidImages ? 'none' : 'error',
      limitInputChannels: false,
      limitInputPixels: this.maxPixels,
      raw: options.raw,
      unlimited: true,
      // FL-1358: a PDF or Illustrator page is drawn at twice screen resolution; its first page is the picture.
      density: typeof input === 'string' && /\.(pdf|ai)$/i.test(input) ? 144 : undefined,
    })
      .pipelineColorspace(options.colorspace === 'srgb' ? 'srgb' : 'rgb16')
      .withIccProfile(options.colorspace);

    if (!options.raw) {
      const { angle, flip, flop } = options.orientation ? ORIENTATION_TO_SHARP_ROTATION[options.orientation] : {};
      pipeline = pipeline.rotate(angle);
      if (flip) {
        pipeline = pipeline.flip();
      }

      if (flop) {
        pipeline = pipeline.flop();
      }
    }

    if (options.edits && options.edits.length > 0) {
      pipeline = this.applyEdits(pipeline, options.edits);
    }

    if (options.size !== undefined) {
      pipeline = pipeline.resize(options.size, options.size, {
        fit: options.fit ?? 'outside',
        withoutEnlargement: true,
      });
    }
    return pipeline;
  }

  /**
   * Still-image develop geometry (FL-113): quarter turns and flips, then an arbitrary
   * straighten with the frame scaled back to cover its own bounds, then the recipe crop.
   * Runs as staged pipelines because sharp allows one rotation and two extracts per pipeline.
   * Input and output are 8-bit interleaved raw buffers; the original file is only ever read.
   */
  async renderDevelopGeometry(
    input: Buffer,
    raw: RawImageInfo,
    plan: DevelopGeometryPlan,
  ): Promise<{ data: Buffer; info: RawImageInfo }> {
    // The recipe turns first and mirrors the turned frame (the editor's preview, the protocol and the
    // mask mapping all do). sharp mirrors before it rotates, whatever the call order, so after a
    // quarter turn the mirror axes swap: mirroring the turned frame left to right is mirroring the
    // original top to bottom.
    const quarter = plan.rotation === 90 || plan.rotation === 270;
    let current = await sharp(input, { raw, limitInputPixels: this.maxPixels, unlimited: true })
      .rotate(plan.rotation)
      .flop(quarter ? plan.flipVertical : plan.flipHorizontal)
      .flip(quarter ? plan.flipHorizontal : plan.flipVertical)
      .raw()
      .toBuffer({ resolveWithObject: true });

    this.progress();
    const { width, height } = plan.oriented;
    // Keystone correction of the oriented frame, before the straighten (renderer v4).
    const keystone = perspectiveFor(plan.perspective);
    if (keystone) {
      const warped = warpPerspective(
        new Uint8Array(current.data.buffer, current.data.byteOffset, current.data.length),
        {
          width: current.info.width,
          height: current.info.height,
          channels: current.info.channels,
        },
        keystone,
      );
      current = { data: Buffer.from(warped.buffer, warped.byteOffset, warped.length), info: current.info };
      this.progress();
    }
    if (plan.straighten !== 0) {
      const theta = (Math.abs(plan.straighten) * Math.PI) / 180;
      const cos = Math.cos(theta);
      const sin = Math.sin(theta);
      // The rotated bitmap grows to these bounds; the centre window of the original size divided
      // by the cover scale, resized back up, is the straightened frame the client previews.
      const scale = Math.max((width * cos + height * sin) / width, (width * sin + height * cos) / height);
      const windowWidth = Math.max(1, Math.round(width / scale));
      const windowHeight = Math.max(1, Math.round(height / scale));
      const rotated = await sharp(current.data, {
        raw: this.toRawInfo(current.info),
        limitInputPixels: this.maxPixels,
        unlimited: true,
      })
        .rotate(plan.straighten, { background: { r: 0, g: 0, b: 0, alpha: 1 } })
        .raw()
        .toBuffer({ resolveWithObject: true });
      this.progress();
      current = await sharp(rotated.data, {
        raw: this.toRawInfo(rotated.info),
        limitInputPixels: this.maxPixels * 2,
        unlimited: true,
      })
        .extract({
          left: Math.max(0, Math.round((rotated.info.width - windowWidth) / 2)),
          top: Math.max(0, Math.round((rotated.info.height - windowHeight) / 2)),
          width: Math.min(windowWidth, rotated.info.width),
          height: Math.min(windowHeight, rotated.info.height),
        })
        .resize(width, height, { fit: 'fill' })
        .raw()
        .toBuffer({ resolveWithObject: true });
      this.progress();
    }

    const { extract } = plan;
    if (extract.left !== 0 || extract.top !== 0 || extract.width !== width || extract.height !== height) {
      current = await sharp(current.data, {
        raw: this.toRawInfo(current.info),
        limitInputPixels: this.maxPixels,
        unlimited: true,
      })
        .extract({
          left: Math.min(extract.left, Math.max(0, current.info.width - 1)),
          top: Math.min(extract.top, Math.max(0, current.info.height - 1)),
          width: Math.min(extract.width, current.info.width - extract.left),
          height: Math.min(extract.height, current.info.height - extract.top),
        })
        .raw()
        .toBuffer({ resolveWithObject: true });
    }

    return { data: current.data, info: this.toRawInfo(current.info) };
  }

  /**
   * Detail stages after the tone pass (noise reduction, clarity, sharpening) and encoding of
   * one develop output. `size` bounds the longest edge for a preview and is omitted for the
   * edited master, which keeps the source resolution. Writes to `output` when given, otherwise
   * returns the encoded bytes.
   */
  async encodeDevelopOutput(
    input: Buffer,
    raw: RawImageInfo,
    options: {
      detail: DevelopDetailPlan;
      colorspace: string;
      format: ImageFormat;
      quality: number;
      progressive?: boolean;
      size?: number;
    },
    output?: string,
  ): Promise<Buffer | undefined> {
    let data = input;
    let info = raw;
    const open = () => sharp(data, { raw: info, limitInputPixels: this.maxPixels, unlimited: true });
    const { detail } = options;
    if (detail.median > 0 || detail.clarity || detail.soften) {
      let pipeline = open();
      if (detail.median > 0) {
        pipeline = pipeline.median(detail.median);
      }
      if (detail.clarity) {
        pipeline = pipeline.sharpen(detail.clarity);
      }
      const result = await pipeline.raw().toBuffer({ resolveWithObject: true });
      this.progress();
      data = result.data;
      info = this.toRawInfo(result.info);
    }
    if (detail.soften && info.channels >= 3) {
      const blurred = await open().blur(detail.soften.sigma).raw().toBuffer();
      // the caller encodes the same pixels again for the preview, so they are never changed in place
      data = Buffer.from(data);
      softenLocalContrast(data, blurred, info.channels, detail.soften.amount);
      this.progress();
    }
    let pipeline = open();
    if (detail.sharpen) {
      pipeline = pipeline.sharpen(detail.sharpen);
    }
    if (options.size !== undefined) {
      pipeline = pipeline.resize(options.size, options.size, { fit: 'inside', withoutEnlargement: true });
    }
    pipeline = pipeline.withIccProfile(options.colorspace).toFormat(options.format, {
      quality: options.quality,
      chromaSubsampling: options.quality >= 80 ? '4:4:4' : '4:2:0',
      progressive: options.progressive ?? false,
    });
    if (output) {
      await pipeline.toFile(output);
      return;
    }
    return pipeline.toBuffer();
  }

  private toRawInfo(info: { width: number; height: number; channels: number }): RawImageInfo {
    return { width: info.width, height: info.height, channels: info.channels as RawImageInfo['channels'] };
  }

  /**
   * FL-1359: the specimen picture of a font in Boards, written as its thumbnail and preview. The words
   * are set in the font file itself; with no file (it could not be opened) they are set in the standard
   * font, so a font always has a tile. The picture is a fixed size, whatever the font asks for.
   * Returns the thumbhash.
   */
  async renderFontSpecimen(
    fontPath: string | null,
    spec: { family: string; text: string },
    outputs: { path: string; size: number; format: 'jpeg' | 'webp'; quality: number }[],
  ): Promise<Buffer> {
    const escape = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    const words = sharp({
      text: {
        text: escape(spec.text.slice(0, 200)),
        ...(fontPath && {
          fontfile: fontPath,
          // The trailing comma ends the family name, so a name that ends in a number or a style word
          // ("Source Serif 4", "Inter Variable") is not read as a size or a style.
          font: `${spec.family.replaceAll(/[,\\@#:=]/g, ' ').slice(0, 200)},`,
        }),
        width: FONT_SPECIMEN.width - 2 * FONT_SPECIMEN_MARGIN,
        height: FONT_SPECIMEN.height - 2 * FONT_SPECIMEN_MARGIN,
        align: 'centre',
        rgba: true,
      },
    });
    const picture = await sharp({
      create: { width: FONT_SPECIMEN.width, height: FONT_SPECIMEN.height, channels: 3, background: '#ffffff' },
    })
      .composite([{ input: await words.png().toBuffer(), gravity: 'centre' }])
      .png()
      .toBuffer();
    this.progress();
    for (const { path, size, format, quality } of outputs) {
      await sharp(picture)
        .resize(size, size, { fit: 'inside', withoutEnlargement: true })
        .toFormat(format, { quality, chromaSubsampling: '4:4:4' })
        .toFile(path);
      this.progress();
    }
    const { rgbaToThumbHash } = await import('thumbhash');
    const { data, info } = await sharp(picture)
      .resize(100, 100, { fit: 'inside' })
      .raw()
      .ensureAlpha()
      .toBuffer({ resolveWithObject: true });
    return Buffer.from(rgbaToThumbHash(info.width, info.height, data));
  }

  async generateThumbhash(input: string | Buffer, options: GenerateThumbhashOptions): Promise<Buffer> {
    const { rgbaToThumbHash } = await import('thumbhash');

    const { data, info } = await this.getImageDecodingPipeline(input, {
      colorspace: options.colorspace,
      processInvalidImages: options.processInvalidImages,
      raw: options.raw,
      edits: options.edits,
    })
      .resize(100, 100, { fit: 'inside', withoutEnlargement: true })
      .raw()
      .ensureAlpha()
      .toBuffer({ resolveWithObject: true });

    return Buffer.from(rgbaToThumbHash(info.width, info.height, data));
  }

  /**
   * FL-233: a develop artifact stored the same way every time: EXIF orientation applied, metadata
   * dropped, 8-bit PNG, greyscale for a mask and RGBA for a fill. The PNG's SHA-256 is its id.
   */
  async normalizeDevelopArtifact(
    input: string,
    kind: 'mask' | 'fill',
  ): Promise<{ data: Buffer; width: number; height: number }> {
    let pipeline = sharp(input, { failOn: 'error', limitInputPixels: Math.min(200_000_000, this.maxPixels) }).rotate();
    pipeline = kind === 'mask' ? pipeline.greyscale().removeAlpha().toColourspace('b-w') : pipeline.ensureAlpha();
    const { data, info } = await pipeline
      .png({ compressionLevel: 9, adaptiveFiltering: false, palette: false })
      .toBuffer({ resolveWithObject: true });
    return { data, width: info.width, height: info.height };
  }

  /** FL-233: a stored develop artifact as raw pixels: 1 channel for a mask, 4 for a fill. */
  async decodeDevelopArtifact(
    input: string,
    kind: 'mask' | 'fill',
  ): Promise<{ data: Buffer; width: number; height: number; channels: 1 | 4 }> {
    let pipeline = sharp(input, { failOn: 'error', limitInputPixels: Math.min(200_000_000, this.maxPixels) });
    pipeline = kind === 'mask' ? pipeline.extractChannel(0) : pipeline.ensureAlpha();
    const { data, info } = await pipeline.raw().toBuffer({ resolveWithObject: true });
    return { data, width: info.width, height: info.height, channels: kind === 'mask' ? 1 : 4 };
  }

  async getImageMetadata(input: string | Buffer): Promise<ImageDimensions & { isTransparent: boolean }> {
    const {
      width = 0,
      height = 0,
      hasAlpha = false,
    } = await sharp(input, { unlimited: true, limitInputPixels: this.maxPixels }).metadata();
    return { width, height, isTransparent: hasAlpha };
  }

  /** Width and height as the image is displayed, after its EXIF orientation (FL-64 imported versions). */
  async getOrientedSize(input: string): Promise<ImageDimensions> {
    const {
      width = 0,
      height = 0,
      orientation,
    } = await sharp(input, { unlimited: true, limitInputPixels: this.maxPixels }).metadata();
    return orientation && orientation >= 5 ? { width: height, height: width } : { width, height };
  }

  /** Brightness (0-255 mean), contrast (mean channel stdev), greyscale entropy and Laplacian sharpness, plus
   * the thumbnail-candidate score built from them. Every value is finite: libvips reports a NaN stdev for a
   * 1x1 image, and a NaN Best Photos score sorts above every real score in Postgres. */
  async measureImageQuality(input: string): Promise<ImageQualityStats> {
    const stats = await sharp(input, { limitInputPixels: this.maxPixels }).stats();
    return this.statsToImageQuality(stats);
  }

  private statsToImageQuality(stats: Stats): ImageQualityStats {
    const channels = stats.channels.slice(0, 3);
    const finite = (value: number) => (Number.isFinite(value) ? value : 0);
    const mean = finite(channels.reduce((sum, channel) => sum + channel.mean, 0) / channels.length);
    const contrast = finite(channels.reduce((sum, channel) => sum + channel.stdev, 0) / channels.length);
    const entropy = finite(stats.entropy);
    const sharpness = finite(stats.sharpness);

    const exposureScore = 40 - Math.abs(mean - 128) / 4;
    const blackFramePenalty = mean < 18 ? (18 - mean) * 12 : 0;
    const blownFramePenalty = mean > 245 ? (mean - 245) * 6 : 0;
    const flatFramePenalty = contrast < 4 ? (4 - contrast) * 12 : 0;
    const logoLikePenalty = entropy < 1.2 && contrast < 12 ? 35 : 0;
    const thumbnailScore =
      exposureScore +
      contrast * 1.5 +
      entropy * 14 +
      sharpness * 0.1 -
      blackFramePenalty -
      blownFramePenalty -
      flatFramePenalty -
      logoLikePenalty;

    return { mean, contrast, entropy, sharpness, thumbnailScore };
  }

  async scoreThumbnailCandidate(input: string): Promise<number> {
    return (await this.measureImageQuality(input)).thumbnailScore;
  }
}
